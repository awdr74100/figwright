import {
  createError,
  createRequest,
  createResponse,
  decodeEnvelope,
  encodeEnvelope,
  type Envelope,
  ErrorCode,
  type HelloParams,
  type HelloResult,
  newId,
  PROTOCOL_VERSION,
  type RequestEnvelope,
  type ResponseEnvelope,
  SystemMethod,
} from '@figwright/shared';
import { describe, expect, it, vi } from 'vitest';

import { createToolResult, createToolError, PluginToolFailure } from '../../protocol/bridge.js';
import { RelayClient, type WebSocketCtor } from '../../ui/relay/client.js';
import { ACTIVITY_LIMIT } from '../../ui/relay/state.js';

interface FakeSocket {
  url: string;
  binaryType: BinaryType;
  readyState: number;
  onopen: ((ev: Event) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  send(data: ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

interface FakeSocketControl extends FakeSocket {
  sent: Uint8Array[];
  fireOpen(): void;
  fireReceive(env: Envelope): void;
  fireServerClose(code?: number, reason?: string): void;
}

const buildFakeFactory = (
  behavior: (sock: FakeSocketControl, port: number) => void,
): { WS: WebSocketCtor; sockets: FakeSocketControl[] } => {
  const sockets: FakeSocketControl[] = [];

  class FakeWS implements FakeSocket {
    binaryType: BinaryType = 'blob';
    readyState = 0;
    onopen: ((ev: Event) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;
    sent: Uint8Array[] = [];

    constructor(public url: string) {
      const port = Number(new URL(url).port);
      const control: FakeSocketControl = Object.assign(this, {
        sent: this.sent,
        fireOpen: () => {
          this.readyState = 1;
          this.onopen?.(new Event('open'));
        },
        fireReceive: (env: Envelope) => {
          const bytes = encodeEnvelope(env);
          const ab = bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength,
          ) as ArrayBuffer;
          this.onmessage?.({ data: ab } as MessageEvent);
        },
        fireServerClose: (code = 1000, reason = '') => {
          this.readyState = 3;
          this.onclose?.({ code, reason, wasClean: true } as CloseEvent);
        },
      });
      sockets.push(control);
      queueMicrotask(() => behavior(control, port));
    }

    send(data: ArrayBuffer | ArrayBufferView): void {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
      this.sent.push(bytes);
    }

    close(code = 1000, reason = ''): void {
      this.readyState = 3;
      this.onclose?.({ code, reason, wasClean: true } as CloseEvent);
    }
  }

  return { WS: FakeWS as unknown as WebSocketCtor, sockets };
};

const helloResult = (overrides: Partial<HelloResult> = {}): HelloResult => ({
  serverVersion: '1.0.0',
  protocolVersion: PROTOCOL_VERSION,
  sessionResumed: false,
  ...overrides,
});

describe('RelayClient', () => {
  it('connects, sends hello, and reaches connected state', async () => {
    const { WS, sockets } = buildFakeFactory(sock => {
      sock.fireOpen();
      const helloReq = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({ id: helloReq.id, sessionId: helloReq.sessionId, result: helloResult() }),
      );
    });

    const client = new RelayClient({ ports: [3055], clientVersion: '0.0.0', WS });
    const seen: string[] = [];
    client.subscribe(s => seen.push(s.status));

    await client.connect();

    expect(client.getState().status).toBe('connected');
    expect(client.getState().port).toBe(3055);
    expect(client.getState().sessionResumed).toBe(false);
    expect(seen).toContain('connecting');
    expect(seen).toContain('connected');

    const helloReq = decodeEnvelope(sockets[0]!.sent[0]!) as RequestEnvelope;
    const params = helloReq.params as HelloParams;
    expect(helloReq.method).toBe('$hello');
    expect(params.clientType).toBe('plugin');
    expect(params.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it('falls back to next port when first port refuses', async () => {
    const { WS, sockets } = buildFakeFactory((sock, port) => {
      if (port === 3055) {
        sock.fireServerClose(1006, 'connection refused');
        return;
      }
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
      );
    });

    const client = new RelayClient({ ports: [3055, 3056], clientVersion: '0.0.0', WS });
    await client.connect();
    expect(client.getState().port).toBe(3056);
    expect(sockets).toHaveLength(2);
  });

  it('enters the retry loop (not a terminal throw) when no server is up yet', async () => {
    const { WS } = buildFakeFactory(sock => sock.fireServerClose(1006, 'refused'));
    const client = new RelayClient({
      ports: [3055, 3056],
      clientVersion: '0.0.0',
      WS,
      reconnectInitialDelayMs: 5,
      log: vi.fn<(msg: string) => void>(),
    });
    // The initial probe failing is not fatal: connect() resolves and keeps retrying in the
    // background (status flips to 'reconnecting') rather than rejecting.
    await expect(client.connect()).resolves.toBeUndefined();
    expect(client.getState().status).toBe('reconnecting');
    expect(client.getState().lastError).toMatch(/no Figwright server on :3055/);
    await client.disconnect();
  });

  it('auto-connects when a plugin opened before the server, once the server appears', async () => {
    let attempt = 0;
    const { WS, sockets } = buildFakeFactory(sock => {
      attempt += 1;
      if (attempt === 1) {
        // First sweep: server not up yet (plugin opened before the MCP client launched it).
        sock.fireServerClose(1006, 'refused');
        return;
      }
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
      );
    });

    const client = new RelayClient({
      ports: [3055],
      clientVersion: '0.0.0',
      WS,
      reconnectInitialDelayMs: 5,
    });
    const seen: string[] = [];
    client.subscribe(s => seen.push(s.status));

    await client.connect();
    expect(client.getState().status).toBe('reconnecting');

    await new Promise(resolve => setTimeout(resolve, 50));

    expect(client.getState().status).toBe('connected');
    // A cold-start retry is a first connection, not a reconnect — the diagnostic count stays at 0.
    expect(client.getState().reconnectCount).toBe(0);
    expect(seen).toContain('reconnecting');
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    await client.disconnect();
  });

  it('wake() cuts the cold-start back-off short and connects immediately', async () => {
    let attempt = 0;
    const { WS } = buildFakeFactory(sock => {
      attempt += 1;
      if (attempt === 1) {
        // Plugin opened before the server: the first probe finds nothing.
        sock.fireServerClose(1006, 'refused');
        return;
      }
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
      );
    });

    const client = new RelayClient({
      ports: [3055],
      clientVersion: '0.0.0',
      WS,
      // A one-second floor means the natural back-off can't fire inside the 50ms window below — only
      // wake() (a tab refocus) can pull the retry forward.
      reconnectInitialDelayMs: 1_000,
    });

    await client.connect();
    expect(client.getState().status).toBe('reconnecting');

    // Server came up while the tab was hidden; the user refocuses Figma. wake() must probe now rather
    // than sitting out the 1s sleep.
    client.wake();
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(client.getState().status).toBe('connected');
    // A woken cold-start retry is still a first connection, not a reconnect.
    expect(client.getState().reconnectCount).toBe(0);
    await client.disconnect();
  });

  it('wake() is a no-op while connected (no extra probe socket)', async () => {
    const { WS, sockets } = buildFakeFactory(sock => {
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
      );
    });

    const client = new RelayClient({ ports: [3055], clientVersion: '0.0.0', WS });
    await client.connect();
    expect(client.getState().status).toBe('connected');

    client.wake();
    await new Promise(resolve => setTimeout(resolve, 20));

    // Still on the one live socket — a foreground nudge must not churn an already-healthy connection.
    expect(client.getState().status).toBe('connected');
    expect(sockets).toHaveLength(1);
    await client.disconnect();
  });

  it('treats err envelope to hello as port failure and tries next', async () => {
    const { WS, sockets } = buildFakeFactory((sock, port) => {
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      if (port === 3055) {
        sock.fireReceive(
          createError({
            id: req.id,
            sessionId: req.sessionId,
            code: ErrorCode.InvalidParams,
            message: 'bad params',
          }),
        );
        return;
      }
      sock.fireReceive(
        createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
      );
    });

    const client = new RelayClient({ ports: [3055, 3056], clientVersion: '0.0.0', WS });
    await client.connect();
    expect(client.getState().port).toBe(3056);
    expect(sockets).toHaveLength(2);
  });

  it('surfaces a hello rejection reason (e.g. protocol mismatch) in lastError', async () => {
    const { WS } = buildFakeFactory(sock => {
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createError({
          id: req.id,
          sessionId: req.sessionId,
          code: ErrorCode.ProtocolMismatch,
          message: 'protocol mismatch: server speaks 0.1.0, plugin speaks 9.9.9 — update …',
        }),
      );
    });
    const client = new RelayClient({
      ports: [3055],
      clientVersion: '0.0.0',
      WS,
      reconnectInitialDelayMs: 5,
    });
    await client.connect();
    expect(client.getState().lastError).toMatch(/protocol mismatch/i);
    await client.disconnect();
  });

  it('stops retrying once a server refuses this build, instead of re-offering it forever', async () => {
    // The refusal is terminal — the plugin has to be replaced — and a refused client never sets
    // hasConnected, so the back-off loop would take the 150ms cold-start ceiling and re-offer the
    // same rejected handshake ~7x a second for as long as the panel is open, writing a rejection
    // into the server's log every time. Counting sockets is the point of this test: the banner
    // looked correct while that was happening.
    const { WS, sockets } = buildFakeFactory(sock => {
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createError({
          id: req.id,
          sessionId: req.sessionId,
          code: ErrorCode.ProtocolMismatch,
          message: 'plugin too old: this server (v0.4.0) needs the Figwright plugin at v0.4.0',
        }),
      );
    });
    const client = new RelayClient({
      ports: [3055],
      clientVersion: '0.3.0',
      WS,
      reconnectInitialDelayMs: 1,
    });

    await client.connect();
    const afterConnect = sockets.length;
    // Well past several cold-start intervals: an unbounded loop would have opened many more.
    await new Promise(resolve => setTimeout(resolve, 250));

    expect(sockets.length).toBe(afterConnect);
    expect(client.getState().versionNotice).toMatch(/plugin too old/i);
    expect(client.getState().status).toBe('disconnected');
    await client.disconnect();
  });

  it('shows the skew warning from a successful hello without treating it as a failure', async () => {
    // The plugin is served — status must reach connected — but the panel has to say the results
    // coming back may be incomplete. Carried on the hello so it is visible before any call is made.
    const { WS } = buildFakeFactory(sock => {
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({
          id: req.id,
          sessionId: req.sessionId,
          result: helloResult({
            skewNotice: 'Figwright plugin v0.3.0 is older than this server (v0.4.0).',
          }),
        }),
      );
    });
    const client = new RelayClient({ ports: [3055], clientVersion: '0.3.0', WS });

    await client.connect();

    expect(client.getState().status).toBe('connected');
    expect(client.getState().versionNotice).toMatch(/older than this server/i);
    expect(client.getState().lastError).toBeNull();
    await client.disconnect();
  });

  it('leaves the banner clear when the server reports no skew', async () => {
    const { WS } = buildFakeFactory(sock => {
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
      );
    });
    const client = new RelayClient({ ports: [3055], clientVersion: '0.4.0', WS });

    await client.connect();

    expect(client.getState().versionNotice).toBeNull();
    await client.disconnect();
  });

  it('keeps retrying when the server is merely absent', async () => {
    // The counterpart the fix must not break: no server yet is the ordinary cold start, and it has
    // to keep probing so the plugin connects on its own once the MCP server launches.
    const { WS, sockets } = buildFakeFactory(sock => {
      sock.fireServerClose(1006);
    });
    const client = new RelayClient({
      ports: [3055],
      clientVersion: '0.4.0',
      WS,
      reconnectInitialDelayMs: 1,
    });

    await client.connect();
    const afterConnect = sockets.length;
    await new Promise(resolve => setTimeout(resolve, 250));

    expect(sockets.length).toBeGreaterThan(afterConnect);
    expect(client.getState().versionNotice).toBeNull();
    await client.disconnect();
  });

  it('responds to server-initiated $ping with ok result', async () => {
    let liveSock: FakeSocketControl | undefined;
    const { WS } = buildFakeFactory(sock => {
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
      );
      liveSock = sock;
    });

    const client = new RelayClient({ ports: [3055], clientVersion: '0.0.0', WS });
    await client.connect();

    const sentBeforePing = liveSock!.sent.length;
    liveSock!.fireReceive(
      createRequest({
        id: 'srv-ping-1',
        sessionId: client.sessionId,
        method: SystemMethod.Ping,
      }),
    );

    expect(liveSock!.sent.length).toBe(sentBeforePing + 1);
    const reply = decodeEnvelope(liveSock!.sent.at(-1)!) as ResponseEnvelope;
    expect(reply.kind).toBe('res');
    expect(reply.id).toBe('srv-ping-1');
    expect(reply.result).toEqual({ ok: true });
  });

  it('reconnects automatically after server closes the live socket', async () => {
    let attempt = 0;
    const { WS, sockets } = buildFakeFactory(sock => {
      attempt += 1;
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({
          id: req.id,
          sessionId: req.sessionId,
          result: helloResult({ sessionResumed: attempt > 1 }),
        }),
      );
    });

    const client = new RelayClient({
      ports: [3055],
      clientVersion: '0.0.0',
      WS,
      reconnectInitialDelayMs: 5,
    });
    const seen: string[] = [];
    client.subscribe(s => seen.push(s.status));

    await client.connect();
    expect(client.getState().status).toBe('connected');

    sockets[0]!.fireServerClose(1001, 'leader gone');

    await new Promise(resolve => setTimeout(resolve, 50));

    expect(client.getState().status).toBe('connected');
    expect(client.getState().sessionResumed).toBe(true);
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(seen).toContain('reconnecting');

    await client.disconnect();
  });

  it('does not reconnect after explicit disconnect()', async () => {
    let attempt = 0;
    const { WS } = buildFakeFactory(sock => {
      attempt += 1;
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
      );
    });

    const client = new RelayClient({
      ports: [3055],
      clientVersion: '0.0.0',
      WS,
      reconnectInitialDelayMs: 5,
    });
    await client.connect();
    await client.disconnect();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(attempt).toBe(1);
    expect(client.getState().status).toBe('disconnected');
  });

  it('dispatches non-system req to registered tool handler and replies with res', async () => {
    let liveSock: FakeSocketControl | undefined;
    const { WS } = buildFakeFactory(sock => {
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
      );
      liveSock = sock;
    });

    const handler = vi.fn<(method: string, params: unknown) => Promise<unknown>>(
      async (method, params) => ({ received: { method, params } }),
    );
    const client = new RelayClient({ ports: [3055], clientVersion: '0.0.0', WS });
    client.setToolHandler(handler);
    await client.connect();

    const sentBefore = liveSock!.sent.length;
    liveSock!.fireReceive(
      createRequest({
        id: 'tool-1',
        sessionId: client.sessionId,
        method: 'ping',
        params: { hello: 'world' },
      }),
    );

    await new Promise(resolve => setTimeout(resolve, 5));
    expect(handler).toHaveBeenCalledWith('ping', { hello: 'world' });
    expect(liveSock!.sent.length).toBe(sentBefore + 1);
    const reply = decodeEnvelope(liveSock!.sent.at(-1)!);
    expect(reply).toMatchObject({
      kind: 'res',
      id: 'tool-1',
      result: { received: { method: 'ping', params: { hello: 'world' } } },
    });
  });

  it('replies METHOD_NOT_FOUND when no tool handler is registered', async () => {
    let liveSock: FakeSocketControl | undefined;
    const { WS } = buildFakeFactory(sock => {
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
      );
      liveSock = sock;
    });

    const client = new RelayClient({ ports: [3055], clientVersion: '0.0.0', WS });
    await client.connect();

    liveSock!.fireReceive(
      createRequest({ id: 'tool-2', sessionId: client.sessionId, method: 'ping' }),
    );

    await new Promise(resolve => setTimeout(resolve, 5));
    const reply = decodeEnvelope(liveSock!.sent.at(-1)!);
    expect(reply).toMatchObject({
      kind: 'err',
      id: 'tool-2',
      error: { code: ErrorCode.MethodNotFound },
    });
  });

  it('replies INTERNAL_ERROR when the tool handler throws', async () => {
    let liveSock: FakeSocketControl | undefined;
    const { WS } = buildFakeFactory(sock => {
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
      );
      liveSock = sock;
    });

    const client = new RelayClient({ ports: [3055], clientVersion: '0.0.0', WS });
    client.setToolHandler(async () => {
      throw new Error('sandbox blew up');
    });
    await client.connect();

    liveSock!.fireReceive(
      createRequest({ id: 'tool-3', sessionId: client.sessionId, method: 'ping' }),
    );

    await new Promise(resolve => setTimeout(resolve, 5));
    const reply = decodeEnvelope(liveSock!.sent.at(-1)!);
    expect(reply).toMatchObject({
      kind: 'err',
      error: {
        code: ErrorCode.Internal,
        message: expect.stringContaining('sandbox blew up'),
      },
    });
  });

  // The sandbox's own code has to survive the trip. It used to be discarded here in favour of a
  // hardcoded Internal while the message still spelled the real one out, so the server prefixed a
  // code that was already in the text — and METHOD_NOT_FOUND, the signal an out-of-date plugin
  // gives for a tool it predates, arrived as Internal.
  it("carries the sandbox's own error code instead of relabelling it Internal", async () => {
    let liveSock: FakeSocketControl | undefined;
    const { WS } = buildFakeFactory(sock => {
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
      );
      liveSock = sock;
    });

    const client = new RelayClient({ ports: [3055], clientVersion: '0.0.0', WS });
    client.setToolHandler(async () => {
      throw new PluginToolFailure(ErrorCode.MethodNotFound, 'no sandbox handler (method=ping)');
    });
    await client.connect();

    liveSock!.fireReceive(
      createRequest({ id: 'tool-4', sessionId: client.sessionId, method: 'ping' }),
    );

    await new Promise(resolve => setTimeout(resolve, 5));
    expect(decodeEnvelope(liveSock!.sent.at(-1)!)).toMatchObject({
      kind: 'err',
      error: {
        code: ErrorCode.MethodNotFound,
        // The message carries no code of its own — the server adds exactly one prefix.
        message: 'no sandbox handler (method=ping)',
      },
    });
  });

  const connectWithLiveSocket = async (
    handler?: (method: string, params: unknown) => Promise<unknown>,
  ): Promise<{ client: RelayClient; live: FakeSocketControl }> => {
    let liveSock: FakeSocketControl | undefined;
    const { WS } = buildFakeFactory(sock => {
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
      );
      liveSock = sock;
    });
    const client = new RelayClient({ ports: [3055], clientVersion: '0.0.0', WS });
    if (handler !== undefined) client.setToolHandler(handler);
    await client.connect();
    return { client, live: liveSock! };
  };

  it('records a successful tool call in activity with ok status and duration', async () => {
    const { client, live } = await connectWithLiveSocket(async () => ({ ok: true }));
    live.fireReceive(
      createRequest({ id: 't-1', sessionId: client.sessionId, method: 'get_pages' }),
    );
    await new Promise(resolve => setTimeout(resolve, 5));

    const s = client.getState();
    expect(s.totalCalls).toBe(1);
    expect(s.activity).toHaveLength(1);
    expect(s.activity[0]).toMatchObject({ id: 't-1', method: 'get_pages', status: 'ok' });
    expect(s.activity[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('captures the result payload (what the LLM receives) on a successful call', async () => {
    const result = { pages: [{ id: '0:1', name: 'Page 1' }] };
    const { client, live } = await connectWithLiveSocket(async () => result);
    live.fireReceive(
      createRequest({ id: 't-p', sessionId: client.sessionId, method: 'get_pages' }),
    );
    await new Promise(resolve => setTimeout(resolve, 5));

    const payload = client.getState().activity[0]?.payload;
    expect(payload).toBeDefined();
    expect(payload?.preview).toContain('"name": "Page 1"');
    expect(payload?.bytes).toBe(JSON.stringify(result).length);
    expect(payload?.truncated).toBe(false);
  });

  it('captures the request params at call start', async () => {
    const { client, live } = await connectWithLiveSocket(async () => ({ ok: true }));
    live.fireReceive(
      createRequest({
        id: 't-r',
        sessionId: client.sessionId,
        method: 'get_design_context',
        params: { nodeId: '3:21', detail: 'full' },
      }),
    );
    await new Promise(resolve => setTimeout(resolve, 5));

    const request = client.getState().activity[0]?.request;
    expect(request).toBeDefined();
    expect(request?.preview).toContain('"nodeId": "3:21"');
    expect(request?.preview).toContain('"detail": "full"');
  });

  it('records the server version from the hello handshake', async () => {
    const { client } = await connectWithLiveSocket();
    expect(client.getState().serverVersion).toBe('1.0.0');
  });

  it('attaches no payload to a failed call', async () => {
    const { client, live } = await connectWithLiveSocket(async () => {
      throw new Error('nope');
    });
    live.fireReceive(
      createRequest({ id: 't-e', sessionId: client.sessionId, method: 'get_pages' }),
    );
    await new Promise(resolve => setTimeout(resolve, 5));

    expect(client.getState().activity[0]?.status).toBe('error');
    expect(client.getState().activity[0]?.payload).toBeUndefined();
  });

  it.each(['ok', 'error'] as const)(
    'records a late %s without sending a second wire response',
    async outcome => {
      const { client, live } = await connectWithLiveSocket(async () => {
        throw new PluginToolFailure(ErrorCode.Timeout, 'wait ended', true);
      });
      live.fireReceive(
        createRequest({
          id: 'late',
          sessionId: client.sessionId,
          method: 'batch',
          params: { requestId: 'stable' },
        }),
      );
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(client.getState().activity[0]).toMatchObject({ status: 'waiting', writeId: 'stable' });
      expect(client.getState().failedCalls).toBe(0);
      const responses = live.sent.length;
      const reply =
        outcome === 'ok'
          ? createToolResult({
              id: 'bridge-id',
              writeRequestId: 'stable',
              result: { nodeId: '1:2' },
            })
          : createToolError({
              id: 'bridge-id',
              writeRequestId: 'stable',
              code: ErrorCode.Internal,
              message: 'partly applied',
            });
      client.recordLateWrite(reply);
      client.recordLateWrite(reply);
      expect(live.sent).toHaveLength(responses);
      expect(client.getState().activity[0]).toMatchObject({ status: outcome, recovered: true });
      expect(client.getState().failedCalls).toBe(outcome === 'error' ? 1 : 0);
      expect(client.getState().activity[0]?.nodeIds).toEqual(
        outcome === 'ok' ? ['1:2'] : undefined,
      );
    },
  );

  it('records a throwing tool call as an error with its message', async () => {
    const { client, live } = await connectWithLiveSocket(async () => {
      throw new Error('boom');
    });
    live.fireReceive(createRequest({ id: 't-2', sessionId: client.sessionId, method: 'get_node' }));
    await new Promise(resolve => setTimeout(resolve, 5));

    expect(client.getState().activity[0]).toMatchObject({
      id: 't-2',
      method: 'get_node',
      status: 'error',
      error: expect.stringContaining('boom'),
    });
  });

  it('records an error entry when no tool handler is registered', async () => {
    const { client, live } = await connectWithLiveSocket();
    live.fireReceive(
      createRequest({ id: 't-3', sessionId: client.sessionId, method: 'get_pages' }),
    );
    await new Promise(resolve => setTimeout(resolve, 5));

    expect(client.getState().activity[0]).toMatchObject({ id: 't-3', status: 'error' });
  });

  it('keeps activity most-recent-first and capped at ACTIVITY_LIMIT', async () => {
    const { client, live } = await connectWithLiveSocket(async () => ({ ok: true }));
    const total = ACTIVITY_LIMIT + 5;
    for (let i = 0; i < total; i += 1) {
      live.fireReceive(
        createRequest({ id: `t-${i}`, sessionId: client.sessionId, method: `m_${i}` }),
      );
    }
    await new Promise(resolve => setTimeout(resolve, 20));

    const s = client.getState();
    expect(s.totalCalls).toBe(total);
    expect(s.activity).toHaveLength(ACTIVITY_LIMIT);
    expect(s.activity[0]?.method).toBe(`m_${total - 1}`);
  });

  it('tracks connectedAt and bumps reconnectCount on auto-reconnect', async () => {
    let attempt = 0;
    const { WS, sockets } = buildFakeFactory(sock => {
      attempt += 1;
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({
          id: req.id,
          sessionId: req.sessionId,
          result: helloResult({ sessionResumed: attempt > 1 }),
        }),
      );
    });
    const client = new RelayClient({
      ports: [3055],
      clientVersion: '0.0.0',
      WS,
      reconnectInitialDelayMs: 5,
    });
    await client.connect();
    expect(client.getState().connectedAt).toBeTypeOf('number');
    expect(client.getState().reconnectCount).toBe(0);

    sockets[0]!.fireServerClose(1001, 'leader gone');
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(client.getState().status).toBe('connected');
    expect(client.getState().reconnectCount).toBe(1);
    expect(client.getState().connectedAt).toBeTypeOf('number');
    await client.disconnect();
    expect(client.getState().connectedAt).toBeNull();
  });

  it('reuses sessionId across reconnect attempts', async () => {
    const sessionId = newId();
    const { WS, sockets } = buildFakeFactory(sock => {
      sock.fireOpen();
      const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
      sock.fireReceive(
        createResponse({
          id: req.id,
          sessionId: req.sessionId,
          result: helloResult({ sessionResumed: true }),
        }),
      );
    });

    const client = new RelayClient({
      ports: [3055],
      clientVersion: '0.0.0',
      sessionId,
      WS,
    });
    await client.connect();
    const helloReq = decodeEnvelope(sockets[0]!.sent[0]!) as RequestEnvelope;
    expect(helloReq.sessionId).toBe(sessionId);
    expect(client.getState().sessionResumed).toBe(true);
  });
  /**
   * The connect phase and the hello phase are two budgets with two owners, and this is the pair
   * that keeps them apart.
   *
   * Chromium rate-limits repeated failed WebSocket handshakes to one address, so after a cold start
   * has polled an unbound port for a while it delays each retried handshake by seconds. While both
   * phases shared the 1s hello budget, the client killed every one of those handshakes before it
   * could open — and each kill was another failure feeding the throttle, so "open the plugin, then
   * start the MCP client" never recovered at all. Measured in a real browser: 168 attempts, none
   * connected, 120s after a server was already listening; the same loop with room to wait got in
   * 1.7s.
   */
  it('connects on a handshake the browser delays past the hello budget', async () => {
    vi.useFakeTimers();
    try {
      const { WS } = buildFakeFactory(sock => {
        // Opens late, not never — a throttled handshake, not a dead port.
        setTimeout(() => {
          sock.fireOpen();
          const req = decodeEnvelope(sock.sent[0]!) as RequestEnvelope;
          sock.fireReceive(
            createResponse({ id: req.id, sessionId: req.sessionId, result: helloResult() }),
          );
        }, 3_000);
      });

      const client = new RelayClient({ ports: [3055], clientVersion: '0.0.0', WS });
      const connecting = client.connect();
      await vi.advanceTimersByTimeAsync(4_000);
      await connecting;

      expect(client.getState().status).toBe('connected');
      await client.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still abandons a socket that opens and never answers hello', async () => {
    vi.useFakeTimers();
    try {
      const logged: string[] = [];
      // Opens, then says nothing: the port owner mid-handoff the hello budget was written for.
      const { WS } = buildFakeFactory(sock => sock.fireOpen());

      const client = new RelayClient({
        ports: [3055],
        clientVersion: '0.0.0',
        WS,
        log: msg => logged.push(msg),
      });
      const connecting = client.connect();
      // The hello budget, an order of magnitude under the connect one: whichever timer fires here
      // names itself in the log, so this distinguishes them rather than merely observing a failure.
      await vi.advanceTimersByTimeAsync(1_000);
      await connecting;

      expect(logged.some(m => m.includes('hello timeout on port 3055'))).toBe(true);
      await client.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a handshake that never opens at all', async () => {
    vi.useFakeTimers();
    try {
      const logged: string[] = [];
      // Accepts the connection and leaves it hanging — a foreign process on :3055, not a leader.
      const { WS } = buildFakeFactory(() => {});

      const client = new RelayClient({
        ports: [3055],
        clientVersion: '0.0.0',
        WS,
        log: msg => logged.push(msg),
      });
      const connecting = client.connect();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(logged.some(m => m.includes('timeout'))).toBe(false);

      await vi.advanceTimersByTimeAsync(15_000);
      await connecting;

      expect(logged.some(m => m.includes('connect timeout on port 3055'))).toBe(true);
      await client.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });
});
