import type { CreateComponentResult, CreateResult } from '@figwright/shared';
import { describe, expect, it, vi } from 'vitest';

import { createCreateComponentHandler } from '../../src/handlers/create-component.js';

const makeComponent = (id = '2:1') => {
  const node = {
    id,
    name: 'Component',
    type: 'COMPONENT',
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    resize(w: number, h: number) {
      node.width = w;
      node.height = h;
    },
    remove: vi.fn<() => void>(),
  };
  return node;
};

const fakeFigma = (opts: {
  component?: ReturnType<typeof makeComponent>;
  fromComponent?: ReturnType<typeof makeComponent>;
  createComponentFromNode?: ReturnType<typeof vi.fn>;
  lookup?: Record<string, unknown>;
  page?: { id?: string; name?: string; appendChild: (n: unknown) => void };
}): typeof figma =>
  ({
    createComponent: () => opts.component ?? makeComponent(),
    createComponentFromNode:
      opts.createComponentFromNode ?? vi.fn<(n: unknown) => unknown>(() => opts.fromComponent),
    currentPage: opts.page ?? { appendChild: vi.fn<(n: unknown) => void>() },
    getNodeByIdAsync: async (id: string) => opts.lookup?.[id] ?? null,
  }) as unknown as typeof figma;

describe('create_component handler', () => {
  it('creates an empty component, sizes/names it, and appends to the current page by default', async () => {
    const node = makeComponent();
    const appendChild = vi.fn<(n: unknown) => void>();
    const handler = createCreateComponentHandler(
      fakeFigma({ component: node, page: { id: '0:1', name: 'Page 1', appendChild } }),
    );
    const result = (await handler({
      name: 'Button',
      width: 120,
      height: 40,
      x: 10,
      y: 5,
    })) as CreateResult;

    expect(node.name).toBe('Button');
    expect([node.width, node.height, node.x, node.y]).toEqual([120, 40, 10, 5]);
    expect(appendChild).toHaveBeenCalledWith(node);
    expect(result).toEqual({
      ok: true,
      nodeId: '2:1',
      name: 'Button',
      type: 'COMPONENT',
      page: { id: '0:1', name: 'Page 1' },
    });
  });

  it('componentizes an existing node via fromNodeId and leaves it in place (no reparent)', async () => {
    const source = { id: 'SRC:1', type: 'FRAME' };
    const made = makeComponent('C:9');
    const createComponentFromNode = vi.fn<(n: unknown) => unknown>(() => made);
    const appendChild = vi.fn<(n: unknown) => void>();
    const handler = createCreateComponentHandler(
      fakeFigma({
        createComponentFromNode,
        lookup: { 'SRC:1': source },
        page: { id: '0:1', name: 'Page 1', appendChild },
      }),
    );

    const result = (await handler({ fromNodeId: 'SRC:1', name: 'Logo' })) as CreateResult;

    expect(createComponentFromNode).toHaveBeenCalledWith(source);
    expect(appendChild).not.toHaveBeenCalled(); // stays where the source node was
    expect(result).toEqual({ ok: true, nodeId: 'C:9', name: 'Logo', type: 'COMPONENT' });
  });

  it('throws when fromNodeId is missing or not componentizable', async () => {
    await expect(
      createCreateComponentHandler(fakeFigma({}))({ fromNodeId: 'GONE:1' }),
    ).rejects.toThrow(/not found/);
    await expect(
      createCreateComponentHandler(fakeFigma({ lookup: { 'P:1': { id: 'P:1', type: 'PAGE' } } }))({
        fromNodeId: 'P:1',
      }),
    ).rejects.toThrow(/can't be turned into a component/);
  });

  describe('fromNodeId with a parentId', () => {
    // A tree: page P holds the source S (with child K), an instance I (with layer L), a component C
    // (with frame CF), a component set SET, and a plain frame F.
    const tree = () => {
      const page = {
        id: 'P',
        type: 'PAGE',
        parent: null,
        appendChild: vi.fn<(n: unknown) => void>(),
      };
      const at = (id: string, type: string, parent: unknown, container = true) => ({
        id,
        type,
        parent,
        ...(container && { appendChild: vi.fn<(n: unknown) => void>() }),
      });
      const S = at('S', 'FRAME', page);
      const K = at('K', 'FRAME', S);
      const I = at('I', 'INSTANCE', page);
      const L = at('L', 'FRAME', I);
      const C = at('C', 'COMPONENT', page);
      const CF = at('CF', 'FRAME', C);
      const SET = at('SET', 'COMPONENT_SET', page);
      const F = at('F', 'FRAME', page);
      const T = at('T', 'TEXT', page, false);
      return { page, S, K, I, L, C, CF, SET, F, T };
    };
    const run = (lookup: Record<string, unknown>, parentId: string) => {
      const made = makeComponent('NEW');
      const createComponentFromNode = vi.fn<(n: unknown) => unknown>(() => made);
      const handler = createCreateComponentHandler(fakeFigma({ createComponentFromNode, lookup }));
      return { made, createComponentFromNode, call: handler({ fromNodeId: 'S', parentId }) };
    };

    // Measured on main: each of these deleted the user's node (the converted component was removed).
    it.each([
      ['missing', '999:999', /parent 999:999 not found or cannot contain children/],
      ['a text', 'T', /parent T not found or cannot contain children/],
      ['the node itself', 'S', /is S itself or inside it.*nothing was changed/],
      ['inside the node', 'K', /is S itself or inside it.*nothing was changed/],
      ['an instance', 'I', /an instance or inside one.*nothing was changed/],
      ['inside an instance', 'L', /an instance or inside one.*nothing was changed/],
      ['a component', 'C', /a component or inside one.*nothing was changed/],
      ['inside a component', 'CF', /a component or inside one.*nothing was changed/],
    ])('refuses a parent that is %s before converting the node', async (_, parentId, message) => {
      const t = tree();
      const { made, createComponentFromNode, call } = run(t, parentId);
      await expect(call).rejects.toThrow(message);
      expect(createComponentFromNode).not.toHaveBeenCalled();
      expect(made.remove).not.toHaveBeenCalled();
    });

    it.each([
      ['a component set', 'SET'],
      ['a plain frame', 'F'],
    ])('moves the component into %s', async (_, parentId) => {
      const t = tree();
      const { made, call } = run(t, parentId);
      const result = (await call) as CreateComponentResult;
      expect(
        (t as unknown as Record<string, { appendChild: unknown }>)[parentId]!.appendChild,
      ).toHaveBeenCalledWith(made);
      expect(result).toEqual({ ok: true, nodeId: 'NEW', name: 'Component', type: 'COMPONENT' });
    });

    it('keeps the converted node, and says so, when Figma still refuses the move', async () => {
      const t = tree();
      t.F.appendChild!.mockImplementation(() => {
        throw new Error('in appendChild: something new');
      });
      const { made, call } = run(t, 'F');
      const result = (await call) as CreateComponentResult;
      expect(made.remove).not.toHaveBeenCalled();
      expect(result.adjusted).toBe(
        'Figma refused to move the component into F (in appendChild: something new), so it stays ' +
          'where the node was',
      );
      expect(result).toMatchObject({ ok: true, nodeId: 'NEW' });
    });
  });

  it('still removes an empty component it could not place', async () => {
    const node = makeComponent();
    const handler = createCreateComponentHandler(fakeFigma({ component: node }));
    await expect(handler({ parentId: '999:999' })).rejects.toThrow(/not found/);
    expect(node.remove).toHaveBeenCalled();
  });
});
