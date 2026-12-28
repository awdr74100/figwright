import type { CreateResult } from '@figwright/shared';
import { describe, expect, it, vi } from 'vitest';

import { createCloneNodeHandler } from '../../src/handlers/clone-node.js';

const fakeFigma = (
  lookup: Record<string, unknown>,
  currentPage = { appendChild: vi.fn<(n: unknown) => void>() },
): typeof figma =>
  ({
    currentPage,
    getNodeByIdAsync: async (id: string) => lookup[id] ?? null,
  }) as unknown as typeof figma;

describe('clone_node handler', () => {
  it('clones a node and places the copy right after the original', async () => {
    const copy = { id: '1:9', name: 'Box', type: 'RECTANGLE' };
    const children: unknown[] = [];
    const parent = {
      id: '1:0',
      children,
      insertChild: (index: number, n: unknown) => children.splice(index, 0, n),
    };
    const node = { id: '1:2', parent, clone: () => copy };
    const before = { id: '1:1' };
    const after = { id: '1:3' };
    children.push(before, node, after);
    const handler = createCloneNodeHandler(fakeFigma({ '1:2': node }));
    const result = (await handler({ nodeId: '1:2' })) as CreateResult;

    expect(children).toEqual([before, node, copy, after]);
    expect(result).toEqual({ ok: true, nodeId: '1:9', name: 'Box', type: 'RECTANGLE' });
  });

  it('puts the copy of a detached node on the current page', async () => {
    const copy = { id: '1:9', name: 'Box', type: 'RECTANGLE' };
    const currentPage = { appendChild: vi.fn<(n: unknown) => void>() };
    const node = { id: '1:1', parent: null, clone: () => copy };
    const handler = createCloneNodeHandler(fakeFigma({ '1:1': node }, currentPage));
    await handler({ nodeId: '1:1' });

    expect(currentPage.appendChild).toHaveBeenCalledWith(copy);
  });

  it('throws when the node is missing or not cloneable', async () => {
    const handler = createCloneNodeHandler(fakeFigma({ '1:1': { id: '1:1' } }));
    await expect(handler({ nodeId: '1:1' })).rejects.toThrow(/cannot be cloned/);
    await expect(handler({ nodeId: '9:9' })).rejects.toThrow(/not found/);
    await expect(handler({})).rejects.toThrow(/nodeId/);
  });

  // Measured on main: cloning a layer inside an instance left the copy on the current page.
  it('removes the copy when Figma refuses to place it, and rethrows', async () => {
    const copy = { id: '1:9', name: 'Box', type: 'RECTANGLE', remove: vi.fn<() => void>() };
    const parent = {
      id: 'I1',
      children: [],
      insertChild: vi.fn<(index: number, n: unknown) => void>(() => {
        throw new Error(
          'in insertChild: Cannot move node. New parent is an instance or is inside of an instance',
        );
      }),
    };
    const node = { id: 'I1;1:1', parent, clone: () => copy };
    const handler = createCloneNodeHandler(fakeFigma({ 'I1;1:1': node }));
    await expect(handler({ nodeId: 'I1;1:1' })).rejects.toThrow(/New parent is an instance/);
    expect(copy.remove).toHaveBeenCalled();
  });
});
