import type { MutateResult } from '@figwright/shared';
import { describe, expect, it } from 'vitest';

import { createSetStrokesHandler } from '../../src/handlers/set-strokes.js';

const fakeFigma = (
  lookup: Record<string, unknown>,
  variables: Record<string, unknown> = {},
): typeof figma =>
  ({
    getNodeByIdAsync: async (id: string) => lookup[id] ?? null,
    variables: {
      getVariableByIdAsync: async (id: string) => variables[id] ?? null,
      setBoundVariableForPaint: (paint: object, field: string, v: { id: string }) => ({
        ...paint,
        boundVariables: { [field]: { type: 'VARIABLE_ALIAS', id: v.id } },
      }),
    },
  }) as unknown as typeof figma;

describe('set_strokes handler', () => {
  it('applies SOLID strokes and strokeWeight', async () => {
    const node = { id: '1:1', strokes: [] as unknown, strokeWeight: 0 };
    const handler = createSetStrokesHandler(fakeFigma({ '1:1': node }));
    const result = (await handler({
      nodeId: '1:1',
      strokes: [{ type: 'SOLID', visible: true, opacity: 1, color: { r: 0, g: 0, b: 0 } }],
      strokeWeight: 2,
    })) as MutateResult;

    expect(node.strokes).toEqual([
      { type: 'SOLID', color: { r: 0, g: 0, b: 0 }, opacity: 1, visible: true },
    ]);
    expect(node.strokeWeight).toBe(2);
    expect(result).toEqual({ ok: true, nodeId: '1:1' });
  });

  it('applies strokeAlign, dashPattern, and per-side weights', async () => {
    const node = {
      id: '1:1',
      strokes: [] as unknown,
      strokeWeight: 0,
      strokeAlign: 'CENTER',
      dashPattern: [] as readonly number[],
      strokeTopWeight: 0,
      strokeRightWeight: 0,
      strokeBottomWeight: 0,
      strokeLeftWeight: 0,
    };
    await createSetStrokesHandler(fakeFigma({ '1:1': node }))({
      nodeId: '1:1',
      strokes: [{ type: 'SOLID', visible: true, opacity: 1, color: { r: 0, g: 0, b: 0 } }],
      strokeWeight: 1,
      strokeAlign: 'INSIDE',
      dashPattern: [4, 2],
      strokeBottomWeight: 2,
    });

    expect(node.strokeAlign).toBe('INSIDE');
    expect(node.dashPattern).toEqual([4, 2]);
    // uniform weight applied, then the per-side override wins for the bottom edge
    expect(node.strokeBottomWeight).toBe(2);
    expect(node.strokeTopWeight).toBe(0);
  });

  it('throws when per-side weights target a node that lacks them', async () => {
    const handler = createSetStrokesHandler(fakeFigma({ '1:1': { id: '1:1', strokes: [] } }));
    await expect(handler({ nodeId: '1:1', strokes: [], strokeBottomWeight: 2 })).rejects.toThrow(
      /per-side/,
    );
  });

  it('rejects non-array strokes, non-SOLID paint, bad weight, and missing nodes', async () => {
    const handler = createSetStrokesHandler(fakeFigma({ '1:1': { id: '1:1', strokes: [] } }));
    await expect(handler({ nodeId: '1:1', strokes: 'x' })).rejects.toThrow(/strokes/);
    await expect(
      handler({ nodeId: '1:1', strokes: [{ type: 'IMAGE', visible: true, opacity: 1 }] }),
    ).rejects.toThrow(/SOLID/);
    await expect(handler({ nodeId: '1:1', strokes: [], strokeWeight: -1 })).rejects.toThrow(
      /strokeWeight/,
    );
    await expect(handler({ nodeId: '9:9', strokes: [] })).rejects.toThrow(/not found/);
  });

  it('applies a paint binding to a stroke', async () => {
    const node = { id: '1:1', strokes: [] as unknown, strokeWeight: 0 };
    const handler = createSetStrokesHandler(
      fakeFigma({ '1:1': node }, { 'V:1': { id: 'V:1', name: 'token', resolvedType: 'COLOR' } }),
    );
    await handler({
      nodeId: '1:1',
      strokes: [
        {
          type: 'SOLID',
          visible: true,
          opacity: 1,
          color: { r: 0, g: 0, b: 0 },
          boundVariables: { color: 'V:1' },
        },
      ],
    });
    expect(node.strokes).toEqual([
      expect.objectContaining({ boundVariables: { color: { type: 'VARIABLE_ALIAS', id: 'V:1' } } }),
    ]);
  });

  it('sets line caps, joins and the miter limit — an arrowhead is a cap', async () => {
    const node = {
      id: '1:1',
      strokes: [] as unknown,
      strokeCap: 'NONE',
      strokeJoin: 'MITER',
      strokeMiterLimit: 4,
    };
    await createSetStrokesHandler(fakeFigma({ '1:1': node }))({
      nodeId: '1:1',
      strokes: [],
      strokeCap: 'ARROW_EQUILATERAL',
      strokeJoin: 'ROUND',
      strokeMiterLimit: 10,
    });
    expect(node).toMatchObject({
      strokeCap: 'ARROW_EQUILATERAL',
      strokeJoin: 'ROUND',
      strokeMiterLimit: 10,
    });
  });

  it('refuses a cap on a node with no line ends, before writing anything', async () => {
    const node = {
      id: '1:1',
      type: 'SHAPE_WITH_TEXT',
      strokes: [] as unknown,
      strokeJoin: 'MITER',
    };
    await expect(
      createSetStrokesHandler(fakeFigma({ '1:1': node }))({
        nodeId: '1:1',
        strokes: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 } }],
        strokeCap: 'ROUND',
      }),
    ).rejects.toThrow('a SHAPE_WITH_TEXT has no strokeCap');
    expect(node.strokes).toEqual([]);
  });

  it.each([
    [{ strokeCap: 'ARROW' }, 'strokeCap must be one of'],
    [{ strokeJoin: 'SHARP' }, 'strokeJoin must be MITER, BEVEL or ROUND'],
    [{ strokeMiterLimit: 0.5 }, 'between 1 and 16'],
    [{ strokeMiterLimit: 17 }, 'between 1 and 16'],
  ])('refuses %j before the paints are written', async (extra, message) => {
    const node = { id: '1:1', strokes: [] as unknown, strokeCap: 'NONE', strokeMiterLimit: 4 };
    await expect(
      createSetStrokesHandler(fakeFigma({ '1:1': node }))({
        nodeId: '1:1',
        strokes: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 } }],
        ...extra,
      }),
    ).rejects.toThrow(message);
    expect(node.strokes).toEqual([]);
  });

  // Measured on main: each was refused with the strokes already replaced.
  describe('refused before any write', () => {
    const paint = [{ type: 'SOLID', visible: true, opacity: 1, color: { r: 1, g: 0, b: 0 } }];
    it.each([
      [
        'per-side weights on a node without them',
        { id: '1:1', type: 'ELLIPSE', strokes: [] as unknown, strokeWeight: 1 },
        { strokeTopWeight: 3 },
        'set_strokes: node 1:1 does not support per-side stroke weights',
      ],
      [
        'a negative per-side weight',
        { id: '1:1', type: 'RECTANGLE', strokes: [] as unknown, strokeTopWeight: 0 },
        { strokeTopWeight: -1 },
        'set_strokes: strokeTopWeight must be a non-negative number',
      ],
      [
        'a negative dash length',
        { id: '1:1', type: 'RECTANGLE', strokes: [] as unknown, dashPattern: [] as number[] },
        { dashPattern: [-2, 3] },
        'set_strokes: dashPattern lengths must be 0 or more',
      ],
    ])('%s', async (_, node, args, message) => {
      const before = JSON.stringify(node);
      await expect(
        createSetStrokesHandler(fakeFigma({ '1:1': node }))({
          nodeId: '1:1',
          strokes: paint,
          ...args,
        }),
      ).rejects.toThrow(message);
      expect(JSON.stringify(node)).toBe(before);
    });
  });
});
