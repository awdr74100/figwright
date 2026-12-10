import type { BatchNodeResult } from '@figwright/shared';
import { describe, expect, it, vi } from 'vitest';

import { createReorderNodesHandler } from '../../src/handlers/reorder-nodes.js';

describe('reorder_nodes handler', () => {
  it('inserts each node at the index within its parent', async () => {
    const insertChild = vi.fn<() => void>();
    const parent = { id: '1:0', insertChild };
    const a = { id: '1:1', parent };
    const f = {
      getNodeByIdAsync: async (id: string) => (id === '1:1' ? a : null),
    } as unknown as typeof figma;

    const result = (await createReorderNodesHandler(f)({
      nodeIds: ['1:1'],
      index: 2,
    })) as BatchNodeResult;
    expect(insertChild).toHaveBeenCalledWith(2, a);
    expect(result).toEqual({ ok: true, affected: ['1:1'] });
  });

  it('skips detached nodes and throws on bad input', async () => {
    const detached = { id: '1:1', parent: null };
    const f = {
      getNodeByIdAsync: async () => detached,
    } as unknown as typeof figma;
    const result = (await createReorderNodesHandler(f)({
      nodeIds: ['1:1'],
      index: 0,
    })) as BatchNodeResult;
    expect(result).toEqual({ ok: true, affected: [] });

    await expect(createReorderNodesHandler(f)({ nodeIds: ['1:1'] })).rejects.toThrow(/index/);
  });

  // A container whose insertChild counts the index before removing the node, as Figma's does
  // (measured); `refuse` names the nodes it refuses to move.
  const container = (id: string, refuse: readonly string[] = []) => {
    const self = {
      id,
      children: [] as { id: string; parent: unknown }[],
      insertChild(index: number, node: { id: string; parent: unknown }) {
        if (refuse.includes(node.id)) {
          throw new Error('in insertChild: Cannot move node. New parent is an instance');
        }
        const old = self.children.indexOf(node);
        self.children.splice(index, 0, node);
        if (old !== -1) self.children.splice(index <= old ? old + 1 : old, 1);
        node.parent = self;
      },
    };
    return self;
  };
  const kid = (id: string, parent: ReturnType<typeof container>) => {
    const node = { id, parent: parent as unknown };
    parent.children.push(node);
    return node;
  };

  // Measured on main: a layer inside an instance refused the move after earlier nodes had moved.
  it('puts every order back when Figma refuses a move part-way, and rethrows', async () => {
    const p = container('P');
    const [a, b, c] = [kid('a', p), kid('b', p), kid('c', p)];
    const q = container('Q');
    const q1 = kid('q1', q);
    const q2 = kid('q2', q);
    const instance = container('I', ['s']);
    const s = kid('s', instance);
    const lookup: Record<string, unknown> = { a, b, c, q1, q2, s, P: p, Q: q, I: instance };
    const f = {
      getNodeByIdAsync: async (id: string) => lookup[id] ?? null,
    } as unknown as typeof figma;

    await expect(
      createReorderNodesHandler(f)({ nodeIds: ['a', 'q2', 's'], index: 0 }),
    ).rejects.toThrow(/New parent is an instance/);
    expect(p.children.map(n => n.id)).toEqual(['a', 'b', 'c']);
    expect(q.children.map(n => n.id)).toEqual(['q1', 'q2']);
  });
});
