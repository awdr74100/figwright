import { ErrorCode, type RpcResponse } from '@figwright/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DispatchError,
  dispatchTargeted,
  dispatchTool,
  resetRoutingNoticeCache,
  resolveRoutingSession,
} from '../src/dispatch.js';
import type { Follower } from '../src/election/follower.js';
import { portConflictMessage } from '../src/election/leader-lock.js';
import { type Node, NodeRole } from '../src/election/node.js';
import type { PluginSessionInfo } from '../src/routing/sessions.js';
import { clearFileTarget, setFileTarget } from '../src/routing/target.js';
import { captureNotices, withRoutingNotice } from '../src/tools/notices.js';

const makeNode = (overrides: Partial<Node>): Node =>
  ({
    isConflicted: () => false,
    port: 3055,
    conflictMessage: portConflictMessage(3055),
    // dispatch subscribes to role changes so a conflict declared mid-call can cut it short.
    onRoleChange: () => () => {},
    ...overrides,
  }) as unknown as Node;
const makeFollower = (overrides: Partial<Follower>): Follower => overrides as unknown as Follower;

describe('dispatchTool', () => {
  it('routes to Relay.sendRequest when local node is leader', async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const node = makeNode({
      isLeader: () => true,
      getLeader: () =>
        ({
          relay: {
            skewNotice: () => null,
            sendRequest: async (name: string, args: unknown) => {
              calls.push({ name, args });
              return { from: 'leader-relay', echoed: args };
            },
          },
          http: undefined as never,
          port: 0,
        }) as unknown as ReturnType<Node['getLeader']>,
    });
    const follower = makeFollower({});

    const result = await dispatchTool({ node, follower }, 'my_tool', { x: 1 });
    expect(result).toEqual({ from: 'leader-relay', echoed: { x: 1 } });
    expect(calls).toEqual([{ name: 'my_tool', args: { x: 1 } }]);
  });

  it('fails fast with an actionable error when the node is port-conflicted', async () => {
    const node = makeNode({
      isConflicted: () => true,
      port: 3055,
      isLeader: () => false,
      conflictMessage: portConflictMessage(3055, {
        pid: 4242,
        buildId: 1,
        serverVersion: '0.4.0',
        stopped: true,
        resumed: true,
      }),
    });
    let forwarded = false;
    const follower = makeFollower({
      sendRpc: async (): Promise<RpcResponse> => {
        forwarded = true;
        return { kind: 'ok', requestId: 'r', result: null };
      },
    });

    // The election's own diagnosis is what the caller gets — dispatch never writes its own, so the
    // pid of a wedged leader reaches the agent instead of a bare timeout minutes later.
    await expect(dispatchTool({ node, follower }, 'get_document', {})).rejects.toThrow(
      /port 3055 is held by a Figwright server \(pid 4242/,
    );
    // Must NOT forward to whoever is holding the port.
    expect(forwarded).toBe(false);
  });

  it('cuts an in-flight follower call short when the election declares the port wedged', async () => {
    // The case fail-fast alone does not cover, and the common one in practice: the call is already
    // blocked on a leader that has stopped answering when the election works out why. Measured
    // before the abort existed — 123s of budget and retries, then a timeout naming nothing.
    let announce: ((role: NodeRole) => void) | undefined;
    let conflicted = false;
    const node = makeNode({
      isLeader: () => false,
      isConflicted: () => conflicted,
      conflictMessage: portConflictMessage(3055, {
        pid: 4242,
        buildId: 1,
        serverVersion: '0.4.0',
        stopped: true,
        resumed: true,
      }),
      onRoleChange: (listener: (role: NodeRole) => void) => {
        announce = listener;
        return () => {};
      },
    });
    let aborted = false;
    const follower = makeFollower({
      sendRpc: async (
        _tool: string,
        _args?: unknown,
        _requestId?: string,
        _sessionId?: string,
        _timeoutMs?: number,
        abort?: AbortSignal,
      ): Promise<RpcResponse> => {
        // A wedged leader answers nothing; only the abort can end this wait.
        await new Promise<void>(resolve => {
          abort?.addEventListener('abort', () => resolve(), { once: true });
        });
        aborted = true;
        return {
          kind: 'err',
          requestId: 'r',
          code: ErrorCode.Internal,
          message: 'follower rpc transport: This operation was aborted',
        };
      },
    });

    const call = dispatchTool({ node, follower }, 'get_document', {}, { retryDelayMs: 1 });
    await new Promise<void>(resolve => setTimeout(resolve, 10));
    conflicted = true;
    announce?.(NodeRole.Conflicted);

    await expect(call).rejects.toThrow(/pid 4242/);
    expect(aborted).toBe(true);
  });

  it('retries normally once the conflict clears, instead of reusing a spent abort', async () => {
    // The good ending, and the one the abort can silently destroy: the holder was only suspended,
    // the election woke it, and by the retry there is a working leader again. Before the controller
    // was made per-attempt, this exact sequence answered "This operation was aborted" — worse than
    // the 11s success it produced before the abort existed at all.
    let announce: ((role: NodeRole) => void) | undefined;
    let conflicted = false;
    const node = makeNode({
      isLeader: () => false,
      isConflicted: () => conflicted,
      onRoleChange: (listener: (role: NodeRole) => void) => {
        announce = listener;
        return () => {};
      },
    });

    const seen: Array<boolean | undefined> = [];
    let attempt = 0;
    const follower = makeFollower({
      sendRpc: async (
        _tool: string,
        _args?: unknown,
        _requestId?: string,
        _sessionId?: string,
        _timeoutMs?: number,
        abort?: AbortSignal,
      ): Promise<RpcResponse> => {
        attempt += 1;
        if (attempt === 1) {
          // Driven from inside the call rather than by racing timers outside it: the election
          // declares the wedge while this very request is in flight, the abort lands, and by the
          // time the retry runs the holder is answering again. Causal ordering, so a loaded
          // machine cannot reorder it.
          conflicted = true;
          announce?.(NodeRole.Conflicted);
          await new Promise<void>(resolve => {
            if (abort?.aborted === true) resolve();
            else abort?.addEventListener('abort', () => resolve(), { once: true });
          });
          seen.push(abort?.aborted);
          // SIGCONT worked: a working leader exists again before the retry is made.
          conflicted = false;
          return {
            kind: 'err',
            requestId: 'r',
            code: ErrorCode.Internal,
            message: 'follower rpc transport: This operation was aborted',
          };
        }
        // The retry must arrive with a live signal, not the spent one.
        seen.push(abort?.aborted);
        return { kind: 'ok', requestId: 'r', result: { recovered: true } };
      },
    });

    const call = dispatchTool({ node, follower }, 'get_document', {}, { retryDelayMs: 1 });

    await expect(call).resolves.toEqual({ recovered: true });
    // The retry must have arrived with a live signal, not the spent one.
    expect(seen).toEqual([true, false]);
  });

  it('routes to Follower.sendRpc when local node is not leader', async () => {
    const node = makeNode({ isLeader: () => false, getLeader: () => null });
    let received: { tool: string; args: unknown } | null = null;
    const follower = makeFollower({
      sendRpc: async (tool: string, args?: unknown): Promise<RpcResponse> => {
        received = { tool, args };
        return { kind: 'ok', requestId: 'r', result: { from: 'follower' } };
      },
    });

    const result = await dispatchTool({ node, follower }, 'remote_tool', { y: 2 });
    expect(result).toEqual({ from: 'follower' });
    expect(received).toEqual({ tool: 'remote_tool', args: { y: 2 } });
  });

  it('warns on the leader path, attributed to the session that served the call', async () => {
    // Not the session that is most-active *now*: with two files open on different plugin builds
    // those differ, and a warning pinned to the wrong plugin is worse than no warning.
    const asked: (string | undefined)[] = [];
    const node = makeNode({
      isLeader: () => true,
      getLeader: () =>
        ({
          relay: {
            // Models the real relay's timing: the answer arrives on a socket event (a macrotask
            // away), and onServed fires only after that await — inside sendRequest's own async
            // context. A fake that called onServed synchronously hid a live bug where the callback
            // ran in the socket's context and reached nobody.
            sendRequest: async (
              _tool: string,
              _args: unknown,
              _timeout?: number,
              _sessionId?: string,
              onServed?: (served: string | undefined) => void,
            ): Promise<unknown> => {
              await new Promise(resolve => setTimeout(resolve, 0));
              onServed?.('sess-that-served');
              return { ok: true };
            },
            skewNotice: (id?: string) => {
              asked.push(id);
              return id === 'sess-that-served' ? 'plugin v0.3.0 is older than this server' : null;
            },
          },
          http: undefined as never,
          port: 0,
        }) as unknown as ReturnType<Node['getLeader']>,
    });
    let seen: string | null = null;

    await captureNotices(
      async () => {
        await dispatchTool({ node, follower: makeFollower({}) }, 'set_fills', {});
        return { content: [] };
      },
      (result, notices) => {
        seen = notices.skew;
        return result;
      },
    );

    expect(asked).toEqual(['sess-that-served']);
    expect(seen).toMatch(/older than this server/);
  });

  it('carries the leader’s skew warning back to a follower', async () => {
    // Only the leader holds the relay, so a follower has no way of its own to know which plugin
    // build served the call. Without this the warning would reach some users and not others,
    // depending on which process happened to win the election.
    const node = makeNode({ isLeader: () => false, getLeader: () => null });
    const follower = makeFollower({
      sendRpc: async (): Promise<RpcResponse> => ({
        kind: 'ok',
        requestId: 'r',
        result: { ok: true },
        notice: 'Figwright plugin v0.3.0 is older than this server (v0.4.0).',
      }),
    });
    let seen: string | null = null;

    await captureNotices(
      async () => {
        await dispatchTool({ node, follower }, 'set_fills', {});
        return { content: [] };
      },
      (result, notices) => {
        seen = notices.skew;
        return result;
      },
    );

    expect(seen).toMatch(/older than this server/);
  });

  it('reports no skew when the leader attaches none', async () => {
    const node = makeNode({ isLeader: () => false, getLeader: () => null });
    const follower = makeFollower({
      sendRpc: async (): Promise<RpcResponse> => ({ kind: 'ok', requestId: 'r', result: {} }),
    });
    let seen: string | null = 'unset';

    await captureNotices(
      async () => {
        await dispatchTool({ node, follower }, 'set_fills', {});
        return { content: [] };
      },
      (result, notices) => {
        seen = notices.skew;
        return result;
      },
    );

    expect(seen).toBeNull();
  });

  it('throws DispatchError immediately on non-transient follower error', async () => {
    const node = makeNode({ isLeader: () => false, getLeader: () => null });
    const follower = makeFollower({
      sendRpc: async (): Promise<RpcResponse> => ({
        kind: 'err',
        requestId: 'r',
        code: ErrorCode.InvalidParams,
        message: 'bad input',
      }),
    });

    await expect(dispatchTool({ node, follower }, 'x', undefined)).rejects.toMatchObject({
      name: 'DispatchError',
      code: ErrorCode.InvalidParams,
      message: 'bad input',
    });
  });

  it('retries transient follower transport error and eventually succeeds', async () => {
    const node = makeNode({ isLeader: () => false, getLeader: () => null });
    let attempts = 0;
    const follower = makeFollower({
      sendRpc: async (): Promise<RpcResponse> => {
        attempts += 1;
        if (attempts < 2) {
          return {
            kind: 'err',
            requestId: 'r',
            code: ErrorCode.Internal,
            message: 'follower rpc transport: ECONNREFUSED',
          };
        }
        return { kind: 'ok', requestId: 'r', result: { ok: 'after-retry' } };
      },
    });

    const result = await dispatchTool({ node, follower }, 'x', {}, { retryDelayMs: 5 });
    expect(result).toEqual({ ok: 'after-retry' });
    expect(attempts).toBe(2);
  });

  it('retries a "relay stopping" rejection (leader shutting down / abdicating) and recovers', async () => {
    const node = makeNode({ isLeader: () => false, getLeader: () => null });
    let attempts = 0;
    const follower = makeFollower({
      sendRpc: async (): Promise<RpcResponse> => {
        attempts += 1;
        if (attempts < 2) {
          return {
            kind: 'err',
            requestId: 'r',
            code: ErrorCode.Internal,
            message: 'relay stopping (pending get_document)',
          };
        }
        // By the retry the new leader owns the port and serves the call.
        return { kind: 'ok', requestId: 'r', result: { from: 'new-leader' } };
      },
    });

    const result = await dispatchTool({ node, follower }, 'get_document', {}, { retryDelayMs: 5 });
    expect(result).toEqual({ from: 'new-leader' });
    expect(attempts).toBe(2);
  });

  it('switches from follower to leader path when role changes mid-retry', async () => {
    let attempts = 0;
    const leaderResult = { from: 'new-leader' };
    const node = makeNode({
      isLeader: () => attempts >= 1,
      getLeader: () =>
        attempts >= 1
          ? ({
              relay: {
                skewNotice: () => null,
                sendRequest: async (): Promise<unknown> => leaderResult,
              },
              http: undefined as never,
              port: 0,
            } as unknown as ReturnType<Node['getLeader']>)
          : null,
    });
    const follower = makeFollower({
      sendRpc: async (): Promise<RpcResponse> => {
        attempts += 1;
        return {
          kind: 'err',
          requestId: 'r',
          code: ErrorCode.Internal,
          message: 'follower rpc transport: fetch failed',
        };
      },
    });

    const result = await dispatchTool({ node, follower }, 'x', {}, { retryDelayMs: 5 });
    expect(result).toBe(leaderResult);
    expect(attempts).toBe(1);
  });

  it('exhausts retries and throws when transient persists', async () => {
    const node = makeNode({ isLeader: () => false, getLeader: () => null });
    let attempts = 0;
    const follower = makeFollower({
      sendRpc: async (): Promise<RpcResponse> => {
        attempts += 1;
        return {
          kind: 'err',
          requestId: 'r',
          code: ErrorCode.Internal,
          message: 'follower rpc transport: ECONNREFUSED',
        };
      },
    });

    await expect(
      dispatchTool({ node, follower }, 'x', {}, { retryDelayMs: 1, maxAttempts: 2 }),
    ).rejects.toBeInstanceOf(DispatchError);
    expect(attempts).toBe(2);
  });

  it('threads opts.sessionId into Relay.sendRequest on the leader path', async () => {
    let pinned: string | undefined = 'unset';
    const node = makeNode({
      isLeader: () => true,
      getLeader: () =>
        ({
          relay: {
            skewNotice: () => null,
            sendRequest: async (_n: string, _a: unknown, _t?: number, sessionId?: string) => {
              pinned = sessionId;
              return { ok: true };
            },
          },
          http: undefined as never,
          port: 0,
        }) as unknown as ReturnType<Node['getLeader']>,
    });
    await dispatchTool({ node, follower: makeFollower({}) }, 'x', {}, { sessionId: 'sess-7' });
    expect(pinned).toBe('sess-7');
  });

  it('threads opts.sessionId into Follower.sendRpc on the follower path', async () => {
    let pinned: string | undefined = 'unset';
    const node = makeNode({ isLeader: () => false, getLeader: () => null });
    const follower = makeFollower({
      sendRpc: async (
        _t: string,
        _a?: unknown,
        _r?: string,
        sessionId?: string,
      ): Promise<RpcResponse> => {
        pinned = sessionId;
        return { kind: 'ok', requestId: 'r', result: {} };
      },
    });
    await dispatchTool({ node, follower }, 'x', {}, { sessionId: 'sess-9' });
    expect(pinned).toBe('sess-9');
  });
});

describe('resolveRoutingSession', () => {
  it('resolves locally from the relay when leader', async () => {
    const node = makeNode({
      isLeader: () => true,
      getLeader: () =>
        ({
          relay: { pickActiveSessionId: () => 'leader-sess' },
          http: undefined as never,
          port: 0,
        }) as unknown as ReturnType<Node['getLeader']>,
    });
    expect(await resolveRoutingSession({ node, follower: makeFollower({}) })).toBe('leader-sess');
  });

  it('asks the leader over the follower when not leader', async () => {
    const node = makeNode({ isLeader: () => false, getLeader: () => null });
    const follower = makeFollower({ resolveActiveSession: async () => 'remote-sess' });
    expect(await resolveRoutingSession({ node, follower })).toBe('remote-sess');
  });
});

describe('dispatchTargeted', () => {
  const info = (id: string, fileName: string): PluginSessionInfo => ({
    id,
    fileName,
    pageName: 'Page 1',
    lastActivityAt: 1,
    pluginVersion: '0.5.0',
  });

  /** A leader whose relay refuses any session id but `live`, the way the real one does. */
  const leaderServing = (
    live: string,
    sessions: readonly PluginSessionInfo[],
    seen: string[],
  ): Node =>
    makeNode({
      isLeader: () => true,
      getLeader: () =>
        ({
          relay: {
            skewNotice: () => null,
            listSessionInfo: () => sessions,
            sendRequest: async (
              name: string,
              _args: unknown,
              _timeout: number,
              sessionId?: string,
            ) => {
              seen.push(`${name}:${sessionId ?? '(unpinned)'}`);
              if (sessionId !== undefined && sessionId !== live) {
                throw new Error(`pinned session not connected (sessionId=${sessionId}, method=t)`);
              }
              // The probing source asks each session which file it is in.
              if (name === 'list_files') {
                return {
                  files: [
                    {
                      fileKey: null,
                      fileName: sessions.find(x => x.id === sessionId)?.fileName ?? null,
                      currentPage: { id: 'p', name: 'Page 1' },
                    },
                  ],
                };
              }
              return { served: sessionId };
            },
          },
          http: undefined as never,
          port: 0,
        }) as unknown as ReturnType<Node['getLeader']>,
    });

  afterEach(() => {
    clearFileTarget();
  });

  it('dispatches unpinned when no file is claimed', async () => {
    // The single-agent default: this wrapper must be invisible until someone claims a file.
    const seen: string[] = [];
    const node = leaderServing('s-1', [info('s-1', 'Brand')], seen);
    await dispatchTargeted({ node, follower: makeFollower({}) }, 't', {});
    expect(seen).toEqual(['t:(unpinned)']);
  });

  it('pins straight to the claimed session without a liveness round-trip first', async () => {
    // Checking up front would cost every call an extra /ping on the follower path; the relay
    // already refuses a dead pin for free, so the check happens only when it fires.
    const seen: string[] = [];
    const node = leaderServing('s-2', [info('s-2', 'Marketing')], seen);
    setFileTarget({ sessionId: 's-2', fileName: 'Marketing' });
    await dispatchTargeted({ node, follower: makeFollower({}) }, 't', {});
    // Exactly one dispatch: no liveness check, no list_files fan-out.
    expect(seen).toEqual(['t:s-2']);
  });

  it('recovers the claim by file name when the panel was reopened, then retries', async () => {
    const seen: string[] = [];
    // The old session is gone; the same file is back under a new id.
    const node = leaderServing('s-9', [info('s-9', 'Marketing')], seen);
    setFileTarget({ sessionId: 's-2', fileName: 'Marketing' });
    const result = await dispatchTargeted({ node, follower: makeFollower({}) }, 't', {});
    // The refusal is what triggers the probe: the plugins are asked their names only then, because
    // the relay's cached names are empty for a session that has just reconnected.
    expect(seen).toEqual(['t:s-2', 'list_files:s-9', 't:s-9']);
    expect(result).toEqual({ served: 's-9' });
  });

  it('fails rather than falling back to another file when the claim cannot be recovered', async () => {
    // The bug this whole feature exists to prevent: answering with somebody else's nodes.
    const seen: string[] = [];
    const node = leaderServing('s-3', [info('s-3', 'Brand')], seen);
    setFileTarget({ sessionId: 's-2', fileName: 'Marketing' });
    await expect(dispatchTargeted({ node, follower: makeFollower({}) }, 't', {})).rejects.toThrow(
      /"Marketing" is no longer connected/,
    );
    // It probed, found only another file, and refused rather than serving that one.
    expect(seen).toEqual(['t:s-2', 'list_files:s-3']);
  });
});

describe('ambiguous-routing notice', () => {
  const info = (id: string, fileName: string): PluginSessionInfo => ({
    id,
    fileName,
    pageName: 'Page 1',
    lastActivityAt: 1,
    pluginVersion: '0.5.0',
  });

  const leaderWith = (sessions: readonly PluginSessionInfo[]): Node =>
    makeNode({
      isLeader: () => true,
      getLeader: () =>
        ({
          relay: {
            skewNotice: () => null,
            listSessionInfo: () => sessions,
            pickActiveSessionId: () => sessions[0]?.id,
            sendRequest: async () => ({ ok: true }),
          },
          http: undefined as never,
          port: 0,
        }) as unknown as ReturnType<Node['getLeader']>,
    });

  /** Run one dispatch with notice capture armed and return the text appended to the result. */
  const noticeFrom = async (run: () => Promise<unknown>): Promise<string> => {
    const result = await captureNotices(
      async () => {
        await run();
        return { content: [{ type: 'text' as const, text: '{}' }] };
      },
      // The same composition index.ts applies, so what this reads is what an agent would.
      (r, notices) => withRoutingNotice(r, notices.routing),
    );
    return result.content.map(c => (c.type === 'text' ? c.text : '')).join('');
  };

  beforeEach(() => {
    resetRoutingNoticeCache();
    clearFileTarget();
  });

  afterEach(() => {
    clearFileTarget();
  });

  it('warns when two files are open and nothing is claimed', async () => {
    const node = leaderWith([info('s-1', 'Brand'), info('s-2', 'Marketing')]);
    const text = await noticeFrom(() =>
      dispatchTargeted({ node, follower: makeFollower({}) }, 't', {}),
    );
    expect(text).toContain('MORE THAN ONE FIGMA FILE IS OPEN');
    expect(text).toContain('Brand');
    expect(text).toContain('Marketing');
    expect(text).toContain('use_file');
  });

  it('says nothing when only one file is open', async () => {
    // The common case, and the one that must stay free of noise.
    const node = leaderWith([info('s-1', 'Brand')]);
    const text = await noticeFrom(() =>
      dispatchTargeted({ node, follower: makeFollower({}) }, 't', {}),
    );
    expect(text).not.toContain('MORE THAN ONE');
  });

  it('says nothing once a file is claimed', async () => {
    const node = leaderWith([info('s-1', 'Brand'), info('s-2', 'Marketing')]);
    setFileTarget({ sessionId: 's-2', fileName: 'Marketing' });
    const text = await noticeFrom(() =>
      dispatchTargeted({ node, follower: makeFollower({}) }, 't', {}),
    );
    expect(text).not.toContain('MORE THAN ONE');
  });

  it('warns on the multi-call path too, which pins even when unclaimed', async () => {
    // component_map and icon_map resolve one session up front so their sub-calls stay together, so
    // they never reach the unclaimed branch of dispatchTargeted — and they are the tools whose
    // output is most expensive to have built on the wrong file.
    const node = leaderWith([info('s-1', 'Brand'), info('s-2', 'Marketing')]);
    const text = await noticeFrom(() =>
      resolveRoutingSession({ node, follower: makeFollower({}) }),
    );
    expect(text).toContain('MORE THAN ONE FIGMA FILE IS OPEN');
  });

  it('names a session that has not reported its file yet', async () => {
    const node = leaderWith([
      info('s-1', 'Brand'),
      { ...info('s-2', 'x'), fileName: null } as PluginSessionInfo,
    ]);
    const text = await noticeFrom(() =>
      dispatchTargeted({ node, follower: makeFollower({}) }, 't', {}),
    );
    expect(text).toContain('(unnamed, session s-2)');
  });
});

describe('dispatchTool — a batch with references, forwarded by a follower', () => {
  const REFS = {
    ops: [
      { tool: 'create_frame', params: { name: 'Card' } },
      { tool: 'group_nodes', params: { nodeIds: ['$0', '1:2'] } },
    ],
  };
  const session = (id: string, pluginVersion: string): PluginSessionInfo => ({
    id,
    fileName: `file ${id}`,
    pageName: null,
    lastActivityAt: 0,
    pluginVersion,
  });

  /** A follower on 1.0.0 whose leader reports `leaderVersion` and these sessions. */
  const setup = (leaderVersion: string | undefined, sessions: PluginSessionInfo[]) => {
    const seen = { forwarded: 0, pings: 0 };
    const node = makeNode({ isLeader: () => false, serverVersion: '1.0.0' } as Partial<Node>);
    const follower = makeFollower({
      leaderInfo: async () => {
        seen.pings += 1;
        return leaderVersion === undefined
          ? undefined
          : { serverVersion: leaderVersion, buildId: 1 };
      },
      listSessions: async () => sessions,
      sendRpc: async (): Promise<RpcResponse> => {
        seen.forwarded += 1;
        return { kind: 'ok', requestId: 'r', result: { ok: true } };
      },
    });
    return { ctx: { node, follower }, seen };
  };

  it('leaves the check to a leader that handles references', async () => {
    const { ctx, seen } = setup('1.0.0', [session('a', '0.1.0')]);
    await expect(dispatchTool(ctx, 'batch', REFS)).resolves.toEqual({ ok: true });
    expect(seen.forwarded).toBe(1);
  });

  it('refuses for an older leader when the pinned plugin cannot resolve them', async () => {
    const { ctx, seen } = setup('0.7.0', [session('a', '1.0.0'), session('b', '0.7.0')]);
    await expect(dispatchTool(ctx, 'batch', REFS, { sessionId: 'b' })).rejects.toThrow(
      /refers to earlier ops' results.*the Figwright plugin in "file b" \(v0\.7\.0\) cannot resolve them.*Nothing was applied/,
    );
    expect(seen.forwarded).toBe(0);
  });

  it('refuses for an older leader when any plugin it could route to cannot resolve them', async () => {
    const { ctx, seen } = setup('0.7.0', [session('a', '1.0.0'), session('b', '0.7.0')]);
    await expect(dispatchTool(ctx, 'batch', REFS)).rejects.toThrow(/"file b" \(v0\.7\.0\)/);
    expect(seen.forwarded).toBe(0);
  });

  it('holds a reference to a layer inside a clone to the release that added it', async () => {
    const layer = {
      ops: [
        { tool: 'clone_node', params: { nodeId: '1:1' } },
        { tool: 'group_nodes', params: { nodeIds: ['$0[1:2]', '1:3'] } },
      ],
    };
    const { ctx, seen } = setup('0.8.1', [session('a', '0.8.1')]);
    await expect(dispatchTool(ctx, 'batch', layer)).rejects.toThrow(/"file a" \(v0\.8\.1\)/);
    expect(seen.forwarded).toBe(0);
    // The other references still go through that pair.
    await expect(dispatchTool(ctx, 'batch', REFS)).resolves.toEqual({ ok: true });
  });

  it('forwards through an older leader when every plugin resolves them', async () => {
    const { ctx, seen } = setup('0.7.0', [session('a', '1.0.0')]);
    await expect(dispatchTool(ctx, 'batch', REFS)).resolves.toEqual({ ok: true });
    expect(seen.forwarded).toBe(1);
  });

  it('refuses for an older leader with no plugin connected to check', async () => {
    const { ctx, seen } = setup('0.7.0', []);
    await expect(dispatchTool(ctx, 'batch', REFS)).rejects.toThrow(
      /an older Figwright server \(v0\.7\.0\) holds the connection to Figma/,
    );
    expect(seen.forwarded).toBe(0);
  });

  it('names a plugin that reported no version without dressing it up as one', async () => {
    const { ctx, seen } = setup('0.7.0', [session('a', 'unknown')]);
    const refused = dispatchTool(ctx, 'batch', REFS);
    await expect(refused).rejects.toThrow(/"file a" \("unknown"\) cannot resolve them/);
    await expect(refused).rejects.not.toThrow(/vunknown/);
    expect(seen.forwarded).toBe(0);
  });

  it('refuses for a leader too old to list its plugins, without claiming none are connected', async () => {
    // Leaders before 0.6.0 report no `sessions` in /ping, which reads as an empty list here.
    const { ctx } = setup('0.5.0', []);
    const refused = dispatchTool(ctx, 'batch', REFS);
    await expect(refused).rejects.toThrow(
      /older Figwright server \(v0\.5\.0\).*lists no connected plugin whose version could be checked/,
    );
  });

  it('does not judge a leader it cannot reach — the forward reports that', async () => {
    const { ctx, seen } = setup(undefined, []);
    await expect(dispatchTool(ctx, 'batch', REFS)).resolves.toEqual({ ok: true });
    expect(seen.forwarded).toBe(1);
  });

  it('costs nothing for a batch without references, or any other tool', async () => {
    const { ctx, seen } = setup('0.7.0', []);
    await dispatchTool(ctx, 'batch', {
      ops: [{ tool: 'create_text', params: { characters: '$0' } }],
    });
    await dispatchTool(ctx, 'set_fills', { nodeId: '$0' });
    expect(seen.pings).toBe(0);
    expect(seen.forwarded).toBe(2);
  });
});
