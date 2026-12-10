import type { BatchNodeResult } from '@figwright/shared';
import { describe, expect, it } from 'vitest';

import { createMoveNodesHandler } from '../../src/handlers/move-nodes.js';

const fakeFigma = (lookup: Record<string, unknown>): typeof figma =>
  ({ getNodeByIdAsync: async (id: string) => lookup[id] ?? null }) as unknown as typeof figma;

describe('move_nodes handler', () => {
  it('translates positioned nodes by (dx, dy) and skips the rest', async () => {
    const a = { id: '1:1', x: 10, y: 20 };
    const noPos = { id: '1:2' };
    const handler = createMoveNodesHandler(fakeFigma({ '1:1': a, '1:2': noPos }));
    const result = (await handler({
      nodeIds: ['1:1', '1:2', '9:9'],
      dx: 5,
      dy: -3,
    })) as BatchNodeResult;

    expect([a.x, a.y]).toEqual([15, 17]);
    expect(result).toEqual({ ok: true, affected: ['1:1'] });
  });

  it('defaults dx/dy to 0 and throws on bad input', async () => {
    const a = { id: '1:1', x: 1, y: 1 };
    const handler = createMoveNodesHandler(fakeFigma({ '1:1': a }));
    await handler({ nodeIds: ['1:1'] });
    expect([a.x, a.y]).toEqual([1, 1]);
    await expect(handler({ nodeIds: 'x' })).rejects.toThrow(/nodeIds/);
  });

  // Measured on main: a layer inside an instance refused its x after the nodes before it had moved.
  it('puts back every node already moved when Figma refuses one, and rethrows', async () => {
    const a = { id: '1:1', x: 10, y: 20 };
    const refusal = new Error('in set_x: This property cannot be overridden in an instance');
    let y = 5;
    const halfway = {
      id: '1:2',
      x: 0,
      get y() {
        return y;
      },
      set y(_: number) {
        throw refusal;
      },
    };
    const handler = createMoveNodesHandler(fakeFigma({ '1:1': a, '1:2': halfway }));
    await expect(handler({ nodeIds: ['1:1', '1:2'], dx: 5, dy: 5 })).rejects.toBe(refusal);
    expect([a.x, a.y]).toEqual([10, 20]);
    expect([halfway.x, y]).toEqual([0, 5]); // its x had landed before its y threw
  });

  it('keeps putting back the rest when one node refuses to go back', async () => {
    const a = { id: '1:1', x: 10, y: 20 };
    let bx = 0;
    let moves = 0;
    const stuck = {
      id: '1:2',
      get x() {
        return bx;
      },
      set x(v: number) {
        moves += 1;
        if (moves > 1) throw new Error('refuses to go back');
        bx = v;
      },
      y: 0,
    };
    const refusal = new Error('refused');
    const c = {
      id: '1:3',
      get x() {
        return 0;
      },
      set x(_: number) {
        throw refusal;
      },
      y: 0,
    };
    const handler = createMoveNodesHandler(fakeFigma({ '1:1': a, '1:2': stuck, '1:3': c }));
    await expect(handler({ nodeIds: ['1:1', '1:2', '1:3'], dx: 5, dy: 0 })).rejects.toBe(refusal);
    expect(a.x).toBe(10);
  });
});
