import { describe, expect, it, vi } from 'vitest';

import { getWriteStatusTool } from '../packages/mcp/src/tools/get-write-status.js';
import { dispatchSandboxMessage } from '../packages/plugin/src/dispatcher.js';
import { createSandboxHandlers } from '../packages/plugin/src/handlers/registry.js';
import { createToolBridge } from '../packages/plugin/ui/sandbox/tool-bridge.js';
import { isWriteCall } from '../packages/shared/src/timed-out-write.js';

describe('write recovery across the sandbox bridge', () => {
  it.each(['figma', 'figjam', 'dev'])(
    'recovers a late result without replaying a write (%s)',
    async editorType => {
      vi.useFakeTimers();
      let release!: () => void;
      const held = new Promise<void>(resolve => {
        release = resolve;
      });
      const page = { id: '0:1', name: 'Scratch', type: 'PAGE', children: [] };
      const node = { id: '1:2', type: 'RECTANGLE', name: 'Before', parent: page };
      const lookup = vi.fn<() => Promise<typeof node>>(async () => {
        await held;
        return node;
      });
      const handlers = createSandboxHandlers({
        commitUndo: vi.fn<() => void>(),
        mixed: Symbol('mixed'),
        apiVersion: '1.0.0',
        editorType,
        currentPage: page,
        root: { name: 'Synthetic fixture', children: [page] },
        getNodeByIdAsync: lookup,
      } as unknown as typeof figma);
      let receive: (raw: unknown) => void = () => {};
      const late = vi.fn<(reply: unknown) => void>();
      let settled!: Promise<void>;
      const bridge = createToolBridge({
        timeoutMs: 10,
        onLateWrite: late,
        subscribe: cb => {
          receive = cb;
          return () => {};
        },
        postMessage: raw => {
          settled = dispatchSandboxMessage({ raw, handlers, editorType }).then(outcome => {
            if (outcome.kind === 'reply') receive(outcome.reply);
            return;
          });
        },
      });
      try {
        const response = bridge
          .handler('rename_node', { nodeId: node.id, name: 'After', requestId: 'recovery-probe' })
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(11);
        expect(await response).toMatchObject({
          writePending: true,
          message: expect.stringContaining('"writeId":"recovery-probe"'),
        });
        expect(node.name).toBe('Before');
        expect(await handlers.get_write_status!({ writeId: 'recovery-probe' })).toMatchObject({
          status: 'running',
          tool: 'rename_node',
        });
        expect(await handlers.ping!({})).toMatchObject({
          runningWrites: [{ writeId: 'recovery-probe' }],
        });
        release();
        await settled;
        expect(node.name).toBe('After');
        const status = await handlers.get_write_status!({
          writeId: 'recovery-probe',
          includeResult: true,
        });
        expect(status).toMatchObject({ status: 'succeeded', result: { ok: true } });
        expect(late).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ kind: 'tool-result', writeRequestId: 'recovery-probe' }),
        );
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(await handlers.ping!({})).toMatchObject({ runningWrites: [] });
      } finally {
        release();
        bridge.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('advertises a read that is not mistaken for another write by either timeout layer', () => {
    const params = getWriteStatusTool.inputSchema.parse({
      writeId: 'original',
      includeResult: true,
    });
    expect(getWriteStatusTool.kind).toBe('read');
    expect(isWriteCall(params)).toBe(false);
  });
});
