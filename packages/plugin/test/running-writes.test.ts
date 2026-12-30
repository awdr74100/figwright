import { describe, expect, it, vi } from 'vitest';

import { createSandboxHandlers } from '../src/handlers/registry.js';
import { createRunningWrites } from '../src/running-writes.js';

/** A promise and the hand that settles it, so a test decides when a write finishes. */
const deferred = () => {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('createRunningWrites', () => {
  it('lists a write for as long as it runs, oldest first', async () => {
    let clock = 1_000;
    const writes = createRunningWrites(() => clock);
    const a = deferred();
    const b = deferred();
    const first = writes.track('batch', () => a.promise)({});
    clock += 500;
    const second = writes.track('set_text', () => b.promise)({});
    clock += 100;
    expect(writes.list()).toEqual([
      { tool: 'batch', runningMs: 600 },
      { tool: 'set_text', runningMs: 100 },
    ]);
    a.resolve('done');
    expect(await first).toBe('done');
    expect(writes.list()).toEqual([{ tool: 'set_text', runningMs: 100 }]);
    b.resolve(undefined);
    await second;
    expect(writes.list()).toEqual([]);
  });

  it('drops a write that throws and passes its error on', async () => {
    const writes = createRunningWrites();
    await expect(
      writes.track('set_text', () => {
        throw new Error('refused');
      })({}),
    ).rejects.toThrow('refused');
    expect(writes.list()).toEqual([]);
  });
});

describe('ping reports the writes still running', () => {
  it('lists a batch stuck on Figma until its last op has been applied', async () => {
    const held = deferred();
    const page = { id: '0:1', name: 'Page', type: 'PAGE', flowStartingPoints: [], children: [] };
    const node = { id: '1:2', type: 'RECTANGLE', name: 'Before', parent: page };
    let lookups = 0;
    const handlers = createSandboxHandlers({
      commitUndo: vi.fn<() => void>(),
      mixed: Symbol('mixed'),
      apiVersion: '1.0.0',
      editorType: 'figma',
      currentPage: page,
      root: { name: 'Design', children: [page] },
      getNodeByIdAsync: async (id: string) => {
        if (id !== '1:2') return null;
        lookups += 1;
        // Capture has read the node; hold the write that comes after it.
        if (lookups > 1) await held.promise;
        return node;
      },
    } as unknown as typeof figma);
    const running = async () =>
      ((await handlers.ping!({})) as { runningWrites: { tool: string }[] }).runningWrites.map(
        w => w.tool,
      );

    expect(await running()).toEqual([]);
    // Named, so a caller with several files open knows whose writes these are.
    expect(await handlers.ping!({})).toMatchObject({ fileName: 'Design' });
    const batch = handlers.batch!({
      requestId: 'r1',
      ops: [{ tool: 'rename_node', params: { nodeId: '1:2', name: 'After' } }],
    });
    await vi.waitFor(() => expect(lookups).toBeGreaterThan(1));
    // What a caller whose timer ran out would read here is a file that looks untouched.
    expect(node.name).toBe('Before');
    expect(await running()).toEqual(['batch']);

    held.resolve(undefined);
    await batch;
    expect(node.name).toBe('After');
    expect(await running()).toEqual([]);
  });
});
