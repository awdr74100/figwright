import { type ChildProcess, spawn } from 'node:child_process';
import { once as onExit } from 'node:events';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';

import { leaderLockPath } from '../../src/election/leader-lock.js';
import { closeSocket, connectFakePlugin, freePort, onText } from './_helpers.js';

const DIST_ENTRY = join(import.meta.dirname, '..', '..', 'dist', 'index.mjs');

interface JsonRpcResponse {
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class StdioMcpClient {
  private child!: ChildProcess;
  private buffer = '';
  private readonly pending = new Map<number, (res: JsonRpcResponse) => void>();
  private nextId = 1;
  stderr = '';
  port = 0;

  async start(): Promise<void> {
    this.port = await freePort();
    const child = spawn(process.execPath, [DIST_ENTRY], {
      env: { ...process.env, FIGWRIGHT_PORT: String(this.port) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    onText(child.stderr, text => {
      this.stderr += text;
    });
    onText(child.stdout, text => {
      this.buffer += text;
      for (let nl = this.buffer.indexOf('\n'); nl !== -1; nl = this.buffer.indexOf('\n')) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line === '') continue;
        const msg = JSON.parse(line) as JsonRpcResponse;
        const resolve = this.pending.get(msg.id);
        if (resolve !== undefined) {
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const wait = new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timed out waiting for ${method}\nstderr:\n${this.stderr}`));
      }, 15_000);
      timer.unref();
      this.pending.set(id, r => {
        clearTimeout(timer);
        resolve(r);
      });
    });
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return wait;
  }

  async handshake(): Promise<void> {
    const res = await this.send('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'multi-conversation-test', version: '0' },
    });
    if (res.result === undefined) {
      throw new Error(`initialize failed: ${JSON.stringify(res.error)}`);
    }
    this.child.stdin?.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    );
  }

  /** `meta`: the per-call `_meta` a multi-conversation host such as Antigravity sends. */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    meta?: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = {
      name,
      arguments: args,
      ...(meta === undefined ? {} : { _meta: meta }),
    };
    const res = await this.send('tools/call', params);
    if (res.error !== undefined) {
      throw new Error(`tools/call(${name}) RPC error: ${JSON.stringify(res.error)}`);
    }
    if (res.result?.isError === true) {
      throw new Error(`tools/call(${name}) tool error: ${JSON.stringify(res.result)}`);
    }
    const content = res.result?.content as { type: string; text: string }[] | undefined;
    return JSON.parse(content?.[0]?.text ?? '{}') as Record<string, unknown>;
  }

  async stop(): Promise<void> {
    rmSync(leaderLockPath(this.port), { force: true });
    if (this.child.exitCode !== null) return;
    const exited = onExit(this.child, 'exit');
    this.child.stdin?.end();
    const escalate = setTimeout(() => {
      this.child.kill('SIGKILL');
    }, 5_000);
    escalate.unref();
    try {
      await exited;
    } finally {
      clearTimeout(escalate);
    }
  }
}

/** What Antigravity puts on a tools/call: the caller's own conversation, and the top-level one. */
const antigravity = (conversation: string, root: string): Record<string, string> => ({
  'antigravity.google/conversation_id': conversation,
  'antigravity.google/root_conversation_id': root,
});

describe.skipIf(!existsSync(DIST_ENTRY))('e2e per-conversation use_file isolation', () => {
  const sockets: WebSocket[] = [];
  const clients: StdioMcpClient[] = [];

  afterEach(async () => {
    for (const ws of sockets) closeSocket(ws);
    sockets.length = 0;
    await Promise.all(clients.map(c => c.stop()));
    clients.length = 0;
  });

  it('keeps concurrent use_file claims isolated per conversation inside one MCP server process', async () => {
    const server = new StdioMcpClient();
    clients.push(server);
    await server.start();
    await server.handshake();

    const makeHandlers = (fileName: string, pages: string[]) => ({
      list_files: () => ({
        files: [
          { fileKey: null, fileName, currentPage: { id: '0:1', name: pages[0] ?? 'Page 1' } },
        ],
      }),
      get_pages: () => ({ pages: pages.map((name, idx) => ({ id: `0:${idx + 1}`, name })) }),
    });

    sockets.push(
      await connectFakePlugin({
        port: server.port,
        sessionId: 'sess-alpha',
        handlers: makeHandlers('Alpha Design', ['Alpha Cover', 'Alpha Screens']),
      }),
      await connectFakePlugin({
        port: server.port,
        sessionId: 'sess-beta',
        handlers: makeHandlers('Beta Design', ['Beta Cover', 'Beta Tokens']),
      }),
    );

    const [bindAlpha, bindBeta] = await Promise.all([
      server.callTool(
        'use_file',
        { fileName: 'Alpha Design' },
        antigravity('conv-alpha', 'conv-alpha'),
      ),
      server.callTool(
        'use_file',
        { fileName: 'Beta Design' },
        antigravity('conv-beta', 'conv-beta'),
      ),
    ]);

    expect(bindAlpha.bound).toEqual({ sessionId: 'sess-alpha', fileName: 'Alpha Design' });
    expect(bindBeta.bound).toEqual({ sessionId: 'sess-beta', fileName: 'Beta Design' });

    const [pagesAlpha, pagesBeta, pagesAlphaSub, listAlpha, listBeta, listAlphaSub, listDefault] =
      await Promise.all([
        server.callTool('get_pages', {}, antigravity('conv-alpha', 'conv-alpha')),
        server.callTool('get_pages', {}, antigravity('conv-beta', 'conv-beta')),
        // A subagent calls with its own conversation id under its parent's root.
        server.callTool('get_pages', {}, antigravity('conv-alpha-sub', 'conv-alpha')),
        server.callTool('list_files', {}, antigravity('conv-alpha', 'conv-alpha')),
        server.callTool('list_files', {}, antigravity('conv-beta', 'conv-beta')),
        server.callTool('list_files', {}, antigravity('conv-alpha-sub', 'conv-alpha')),
        server.callTool('list_files', {}),
      ]);

    expect((pagesAlpha.pages as { name: string }[]).map(p => p.name)).toEqual([
      'Alpha Cover',
      'Alpha Screens',
    ]);
    expect((pagesBeta.pages as { name: string }[]).map(p => p.name)).toEqual([
      'Beta Cover',
      'Beta Tokens',
    ]);
    expect((pagesAlphaSub.pages as { name: string }[]).map(p => p.name)).toEqual([
      'Alpha Cover',
      'Alpha Screens',
    ]);

    const boundIds = (listRes: Record<string, unknown>): string[] =>
      (listRes.files as { sessionId: string; bound: boolean }[])
        .filter(f => f.bound)
        .map(f => f.sessionId);

    expect(boundIds(listAlpha)).toEqual(['sess-alpha']);
    expect(boundIds(listBeta)).toEqual(['sess-beta']);
    expect(boundIds(listAlphaSub)).toEqual(['sess-alpha']);
    expect(boundIds(listDefault)).toEqual([]);
  }, 30_000);
});
