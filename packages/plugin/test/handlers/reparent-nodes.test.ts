import type { BatchNodeResult } from '@figwright/shared';
import { describe, expect, it, vi } from 'vitest';

import { createReparentNodesHandler } from '../../src/handlers/reparent-nodes.js';

const makeFigma = (parent: unknown, children: Record<string, unknown>): typeof figma => {
  const lookup: Record<string, unknown> = { '2:0': parent, ...children };
  return { getNodeByIdAsync: async (id: string) => lookup[id] ?? null } as unknown as typeof figma;
};

describe('reparent_nodes handler', () => {
  it('appends nodes to the new parent and returns affected ids', async () => {
    const appendChild = vi.fn<() => void>();
    const parent = { id: '2:0', appendChild };
    const a = { id: '1:1', parent: { id: '1:0' } };
    const handler = createReparentNodesHandler(makeFigma(parent, { '1:1': a }));
    const result = (await handler({ nodeIds: ['1:1'], newParentId: '2:0' })) as BatchNodeResult;

    expect(appendChild).toHaveBeenCalledWith(a);
    expect(result).toEqual({ ok: true, affected: ['1:1'] });
  });

  it('inserts at index when provided', async () => {
    const insertChild = vi.fn<() => void>();
    const parent = { id: '2:0', appendChild: vi.fn<() => void>(), insertChild };
    const a = { id: '1:1', parent: { id: '1:0' } };
    const handler = createReparentNodesHandler(makeFigma(parent, { '1:1': a }));
    await handler({ nodeIds: ['1:1'], newParentId: '2:0', index: 0 });
    expect(insertChild).toHaveBeenCalledWith(0, a);
  });

  it('throws on bad input or invalid parent', async () => {
    const f = makeFigma(null, {});
    await expect(
      createReparentNodesHandler(f)({ nodeIds: 'x', newParentId: '2:0' }),
    ).rejects.toThrow(/nodeIds/);
    await expect(createReparentNodesHandler(f)({ nodeIds: ['1:1'] })).rejects.toThrow(
      /newParentId/,
    );
    await expect(
      createReparentNodesHandler(f)({ nodeIds: ['1:1'], newParentId: '9:9' }),
    ).rejects.toThrow(/not found or cannot contain/);
  });

  describe('a move Figma refuses part-way', () => {
    // A tiny tree. insertChild counts the index before removing the node, as Figma's does (measured);
    // a node leaving a component set is renamed and one leaving auto-layout loses its stretch, as in
    // Figma (measured); a container left empty is deleted when it is a GROUP, as in Figma (measured).
    interface Fake {
      id: string;
      type: string;
      name: string;
      parent: Box | null;
      removed: boolean;
      width: number;
      height: number;
      relativeTransform: number[][];
      layoutAlign?: string;
    }
    interface Box extends Fake {
      children: Fake[];
      layoutMode?: string;
      insertChild: (index: number, node: Fake) => void;
      appendChild: (node: Fake) => void;
    }
    const leaf = (id: string, type = 'FRAME'): Fake => ({
      id,
      type,
      name: id,
      parent: null,
      removed: false,
      width: 10,
      height: 10,
      relativeTransform: [
        [1, 0, 0],
        [0, 1, 0],
      ],
    });
    const box = (id: string, type = 'FRAME', refuse: readonly string[] = []): Box => {
      const self = {
        ...leaf(id, type),
        children: [] as Fake[],
        insertChild(index: number, node: Fake) {
          if (refuse.includes(node.id)) {
            throw new Error('in appendChild: Cannot move node. Node is inside of an instance');
          }
          const from = node.parent;
          if (from !== null && from !== self) {
            from.children.splice(from.children.indexOf(node), 1);
            if (from.type === 'COMPONENT_SET') node.name = `Component 1/${node.name}`;
            if (from.layoutMode === 'VERTICAL') node.layoutAlign = 'INHERIT';
            if (from.type === 'GROUP' && from.children.length === 0) from.removed = true;
            self.children.splice(index, 0, node);
          } else {
            const old = self.children.indexOf(node);
            self.children.splice(index, 0, node);
            if (old !== -1) self.children.splice(index <= old ? old + 1 : old, 1);
          }
          node.parent = self;
        },
        appendChild(node: Fake) {
          self.insertChild(self.children.length, node);
        },
      };
      return self as Box;
    };
    const put = (parent: Box, node: Fake): Fake => {
      parent.children.push(node);
      node.parent = parent;
      return node;
    };
    const figmaOf = (...nodes: Fake[]): typeof figma => {
      const lookup = new Map(nodes.map(n => [n.id, n]));
      return {
        getNodeByIdAsync: async (id: string) => lookup.get(id) ?? null,
      } as unknown as typeof figma;
    };

    it('puts every moved node back where it was, with its sizing and name, and rethrows', async () => {
      const page = box('page', 'PAGE');
      const a = put(page, leaf('a'));
      const stack = put(page, Object.assign(box('stack'), { layoutMode: 'VERTICAL' })) as Box;
      const filled = put(stack, { ...leaf('filled'), layoutAlign: 'STRETCH' });
      put(stack, leaf('other'));
      const set = put(page, box('set', 'COMPONENT_SET')) as Box;
      put(set, leaf('Size=S', 'COMPONENT'));
      const variant = put(set, leaf('Size=L', 'COMPONENT'));
      const instance = put(page, box('inst', 'INSTANCE')) as Box;
      const sub = put(instance, leaf('sub'));
      const dest = put(page, box('dest', 'FRAME', ['sub'])) as Box;
      const handler = createReparentNodesHandler(
        figmaOf(page, a, stack, filled, set, variant, instance, sub, dest),
      );

      await expect(
        handler({ nodeIds: ['a', 'filled', 'Size=L', 'sub'], newParentId: 'dest' }),
      ).rejects.toThrow('in appendChild: Cannot move node. Node is inside of an instance');
      expect(page.children.map(n => n.id)).toEqual(['a', 'stack', 'set', 'inst', 'dest']);
      expect(stack.children.map(n => n.id)).toEqual(['filled', 'other']);
      expect(set.children.map(n => n.name)).toEqual(['Size=S', 'Size=L']);
      expect(filled.layoutAlign).toBe('STRETCH');
      expect(dest.children).toEqual([]);
    });

    it('gives an empty hugging destination back the size the moved node gave it', async () => {
      const page = box('page', 'PAGE');
      const a = put(page, Object.assign(leaf('a'), { width: 50, height: 30 }));
      const b = put(page, leaf('b'));
      // A row that hugs with nothing in it keeps whatever size it last had (measured): a node passing
      // through leaves it at the node's width.
      const dest = Object.assign(box('dest', 'FRAME', ['b']), {
        layoutMode: 'HORIZONTAL',
        layoutSizingHorizontal: 'HUG',
        layoutSizingVertical: 'FIXED',
        width: 100,
        height: 100,
        resizeWithoutConstraints(w: number, h: number) {
          dest.width = w;
          dest.height = h;
        },
      });
      const insert = dest.insertChild.bind(dest);
      dest.insertChild = (index: number, node: Fake) => {
        insert(index, node);
        dest.width = node.width;
      };
      put(page, dest);
      const handler = createReparentNodesHandler(figmaOf(page, a, b, dest));

      await expect(handler({ nodeIds: ['a', 'b'], newParentId: 'dest' })).rejects.toThrow(
        /Cannot move node/,
      );
      expect(a.parent).toBe(page);
      expect([dest.width, dest.height]).toEqual([100, 100]);
    });

    it('gives a hugging row its size back when its FILL child left and came back', async () => {
      const page = box('page', 'PAGE');
      // A row that hugs keeps its width while a child FILLs it, and the child fills what is left
      // (measured): without the child it shrinks to 40, and the child comes back 1 wide.
      const row = Object.assign(box('row'), {
        layoutMode: 'HORIZONTAL',
        layoutSizingHorizontal: 'HUG',
        layoutSizingVertical: 'FIXED',
        width: 96,
        height: 40,
        // Without its FILL child the row fits its other child again, whatever it is given.
        resizeWithoutConstraints(w: number, h: number) {
          row.width = a.parent === row ? w : 40;
          row.height = h;
        },
      });
      put(page, row);
      const a = put(
        row,
        Object.assign(leaf('a'), {
          visible: true,
          layoutPositioning: 'AUTO',
          layoutSizingHorizontal: 'FILL',
          resizeWithoutConstraints() {},
        }),
      );
      Object.defineProperty(a, 'width', {
        get: () => (a.parent === row ? Math.max(1, row.width - 46) : 50),
      });
      put(row, Object.assign(leaf('s'), { visible: true, width: 40 }));
      const b = put(page, leaf('b'));
      const dest = put(page, box('dest', 'FRAME', ['b'])) as Box;
      const insert = dest.insertChild.bind(dest);
      dest.insertChild = (index: number, node: Fake) => {
        insert(index, node);
        if (node === a) row.width = 40;
      };
      const handler = createReparentNodesHandler(figmaOf(page, a, b, dest, row));

      await expect(handler({ nodeIds: ['a', 'b'], newParentId: 'dest' })).rejects.toThrow(
        /Cannot move node/,
      );
      expect(a.parent).toBe(row);
      expect([row.width, a.width]).toEqual([96, 50]);
    });

    it('leaves the size of a container its layout sizes to its children alone', async () => {
      const page = box('page', 'PAGE');
      const a = put(page, Object.assign(leaf('a'), { visible: true, layoutPositioning: 'AUTO' }));
      const b = put(page, leaf('b'));
      const resized: string[] = [];
      const dest = Object.assign(box('dest', 'FRAME', ['b']), {
        layoutMode: 'HORIZONTAL',
        layoutSizingHorizontal: 'HUG',
        layoutSizingVertical: 'HUG',
        width: 10,
        resizeWithoutConstraints: (w: number, h: number) => resized.push(`${w}x${h}`),
      });
      put(dest, Object.assign(leaf('c'), { visible: true, layoutPositioning: 'AUTO' }));
      // A hugging row with a layer in its flow fits its children again by itself: the node passing
      // through leaves its width as it was.
      const insert = dest.insertChild.bind(dest);
      dest.insertChild = (index: number, node: Fake) => {
        insert(index, node);
        dest.width = 20;
      };
      put(page, dest);
      const handler = createReparentNodesHandler(figmaOf(page, a, b, dest));

      await expect(handler({ nodeIds: ['a', 'b'], newParentId: 'dest' })).rejects.toThrow(
        /Cannot move node/,
      );
      expect(a.parent).toBe(page);
      expect(resized).toEqual([]);
    });

    it('names what could not go back because Figma deleted the group it left', async () => {
      const page = box('page', 'PAGE');
      const a = put(page, leaf('a'));
      const group = put(page, box('grp', 'GROUP')) as Box;
      const only = put(group, leaf('only'));
      const dest = put(page, box('dest', 'FRAME', ['b'])) as Box;
      const b = put(page, leaf('b'));
      const handler = createReparentNodesHandler(figmaOf(page, a, group, only, dest, b));

      await expect(handler({ nodeIds: ['a', 'only', 'b'], newParentId: 'dest' })).rejects.toThrow(
        'in appendChild: Cannot move node. Node is inside of an instance — not put back: only, ' +
          'whose container grp Figma deleted when its last layer left',
      );
      expect(a.parent).toBe(page); // the rest still went back
      expect(dest.children.map(n => n.id)).toEqual(['only']);
    });

    it('keeps the layers already in the destination in place when a node cannot go back', async () => {
      const page = box('page', 'PAGE');
      const group = put(page, box('grp', 'GROUP')) as Box;
      const only = put(group, leaf('only'));
      const dest = put(page, box('dest', 'FRAME', ['b'])) as Box;
      const d1 = put(dest, leaf('d1'));
      const d2 = put(dest, leaf('d2'));
      const b = put(page, leaf('b'));
      const handler = createReparentNodesHandler(figmaOf(page, group, only, dest, d1, d2, b));

      await expect(
        handler({ nodeIds: ['only', 'b'], newParentId: 'dest', index: 0 }),
      ).rejects.toThrow(/not put back: only/);
      expect(dest.children.map(n => n.id)).toEqual(['d1', 'd2', 'only']);
    });

    it('puts back the rest, and names the node, when a container will not take one back', async () => {
      const page = box('page', 'PAGE');
      const stubborn = put(page, box('W', 'FRAME', ['w'])) as Box;
      const w = put(stubborn, leaf('w'));
      const a = put(page, leaf('a'));
      const dest = put(page, box('dest', 'FRAME', ['b'])) as Box;
      const b = put(page, leaf('b'));
      const handler = createReparentNodesHandler(figmaOf(page, stubborn, w, a, dest, b));

      await expect(handler({ nodeIds: ['w', 'a', 'b'], newParentId: 'dest' })).rejects.toThrow(
        'in appendChild: Cannot move node. Node is inside of an instance — not put back: w, which ' +
          'Figma would not put back into W',
      );
      expect(a.parent).toBe(page);
      expect(page.children.map(n => n.id)).toEqual(['W', 'a', 'dest', 'b']);
    });

    it('goes ahead without the put-back when the nodes cannot be read beforehand', async () => {
      const appendChild = vi.fn<() => void>();
      const parent = { id: '2:0', appendChild };
      const unreadable = {
        id: '1:1',
        get parent(): unknown {
          return { id: '1:0', children: null };
        },
      };
      const handler = createReparentNodesHandler(makeFigma(parent, { '1:1': unreadable }));
      expect(await handler({ nodeIds: ['1:1'], newParentId: '2:0' })).toEqual({
        ok: true,
        affected: ['1:1'],
      });
    });
  });
});
