import type { MutateResult } from '@figwright/shared';
import { describe, expect, it } from 'vitest';

import { createSetAutoLayoutHandler } from '../../src/handlers/set-auto-layout.js';

const fakeFigma = (lookup: Record<string, unknown>): typeof figma =>
  ({ getNodeByIdAsync: async (id: string) => lookup[id] ?? null }) as unknown as typeof figma;

const makeFrame = () => ({
  id: '1:1',
  layoutMode: 'NONE',
  paddingTop: 0,
  paddingRight: 0,
  paddingBottom: 0,
  paddingLeft: 0,
  itemSpacing: 0,
  primaryAxisAlignItems: 'MIN',
  counterAxisAlignItems: 'MIN',
  layoutWrap: 'NO_WRAP',
  counterAxisSpacing: null as number | null,
  counterAxisAlignContent: 'AUTO',
  itemReverseZIndex: false,
  strokesIncludedInLayout: false,
  gridRowCount: 0,
  gridColumnCount: 0,
  gridRowGap: 0,
  gridColumnGap: 0,
});

describe('set_auto_layout handler', () => {
  it('enables auto layout and applies padding / spacing / alignment', async () => {
    const node = makeFrame();
    const handler = createSetAutoLayoutHandler(fakeFigma({ '1:1': node }));
    const result = (await handler({
      nodeId: '1:1',
      layoutMode: 'HORIZONTAL',
      paddingTop: 8,
      itemSpacing: 4,
      primaryAxisAlignItems: 'CENTER',
    })) as MutateResult;

    expect(node.layoutMode).toBe('HORIZONTAL');
    expect(node.paddingTop).toBe(8);
    expect(node.itemSpacing).toBe(4);
    expect(node.primaryAxisAlignItems).toBe('CENTER');
    expect(result).toEqual({ ok: true, nodeId: '1:1' });
  });

  it('ignores layout sub-props when mode is NONE', async () => {
    const node = makeFrame();
    node.layoutMode = 'HORIZONTAL';
    const handler = createSetAutoLayoutHandler(fakeFigma({ '1:1': node }));
    await handler({ nodeId: '1:1', layoutMode: 'NONE', paddingTop: 99 });
    expect(node.layoutMode).toBe('NONE');
    expect(node.paddingTop).toBe(0);
  });

  it('enables GRID layout with counts / gaps, skips H/V-only flex props', async () => {
    const node = makeFrame();
    const handler = createSetAutoLayoutHandler(fakeFigma({ '1:1': node }));
    const result = (await handler({
      nodeId: '1:1',
      layoutMode: 'GRID',
      paddingTop: 16,
      gridRowCount: 2,
      gridColumnCount: 3,
      gridRowGap: 8,
      gridColumnGap: 12,
      itemSpacing: 99, // H/V-only — must be ignored in GRID mode
    })) as MutateResult;

    expect(node.layoutMode).toBe('GRID');
    expect(node.paddingTop).toBe(16);
    expect(node.gridRowCount).toBe(2);
    expect(node.gridColumnCount).toBe(3);
    expect(node.gridRowGap).toBe(8);
    expect(node.gridColumnGap).toBe(12);
    expect(node.itemSpacing).toBe(0); // unchanged — itemSpacing is flex-only
    expect(result).toEqual({ ok: true, nodeId: '1:1' });
  });

  it('sets the wrap cross-axis (row gap + align-content) when enabling WRAP in the same call', async () => {
    const node = makeFrame();
    const handler = createSetAutoLayoutHandler(fakeFigma({ '1:1': node }));
    await handler({
      nodeId: '1:1',
      layoutMode: 'HORIZONTAL',
      itemSpacing: 8,
      layoutWrap: 'WRAP',
      counterAxisSpacing: 16,
      counterAxisAlignContent: 'SPACE_BETWEEN',
    });
    expect(node.layoutWrap).toBe('WRAP');
    expect(node.counterAxisSpacing).toBe(16);
    expect(node.counterAxisAlignContent).toBe('SPACE_BETWEEN');
  });

  it('sets the row gap on an already-wrapping frame without re-passing layoutWrap', async () => {
    const node = makeFrame();
    node.layoutWrap = 'WRAP';
    const handler = createSetAutoLayoutHandler(fakeFigma({ '1:1': node }));
    await handler({ nodeId: '1:1', layoutMode: 'HORIZONTAL', counterAxisSpacing: 24 });
    expect(node.counterAxisSpacing).toBe(24);
  });

  it('rejects cross-axis fields on a non-wrapping flex instead of a silent no-op', async () => {
    const handler = createSetAutoLayoutHandler(fakeFigma({ '1:1': makeFrame() }));
    await expect(
      handler({ nodeId: '1:1', layoutMode: 'HORIZONTAL', counterAxisSpacing: 16 }),
    ).rejects.toThrow(/apply only to a wrapping flex/);
    await expect(
      handler({ nodeId: '1:1', layoutMode: 'VERTICAL', counterAxisAlignContent: 'SPACE_BETWEEN' }),
    ).rejects.toThrow(/layoutWrap/);
  });

  it('rejects the contradiction before mutating anything (no partial change left behind)', async () => {
    // NO_WRAP + counterAxisSpacing is contradictory input. Caught live: the first cut applied
    // layoutWrap (and layoutMode/itemSpacing) before throwing, leaving a partial change.
    const node = makeFrame();
    node.layoutMode = 'HORIZONTAL';
    node.layoutWrap = 'WRAP';
    node.itemSpacing = 8;
    const handler = createSetAutoLayoutHandler(fakeFigma({ '1:1': node }));
    await expect(
      handler({
        nodeId: '1:1',
        layoutMode: 'HORIZONTAL',
        itemSpacing: 99,
        layoutWrap: 'NO_WRAP',
        counterAxisSpacing: 20,
      }),
    ).rejects.toThrow(/apply only to a wrapping flex/);
    // Every field untouched — the reject happened before the first mutation.
    expect(node).toMatchObject({ layoutMode: 'HORIZONTAL', layoutWrap: 'WRAP', itemSpacing: 8 });
  });

  it('throws on bad layoutMode or a node without auto layout', async () => {
    const handler = createSetAutoLayoutHandler(fakeFigma({ '1:1': makeFrame() }));
    await expect(handler({ nodeId: '1:1', layoutMode: 'DIAGONAL' })).rejects.toThrow(/layoutMode/);
    await expect(handler({ nodeId: '9:9', layoutMode: 'VERTICAL' })).rejects.toThrow(/not found/);
  });

  it('sets reversed paint order and stroke-in-layout on a flex frame', async () => {
    const node = makeFrame();
    const handler = createSetAutoLayoutHandler(fakeFigma({ '1:1': node }));
    await handler({
      nodeId: '1:1',
      layoutMode: 'HORIZONTAL',
      itemSpacing: -8,
      itemReverseZIndex: true,
      strokesIncludedInLayout: true,
    });
    expect(node.itemReverseZIndex).toBe(true);
    expect(node.strokesIncludedInLayout).toBe(true);
    expect(node.itemSpacing).toBe(-8);
  });
});

/**
 * A GRID frame that behaves the way Figma was measured to: assigning GRID to a grid resets it to
 * the default two columns, the row count refuses every write under ROWS, and leaving ROW_AUTO_FLOW
 * returns each child to the cell it last held under MANUAL — or to no cell (-1) when it never had
 * one.
 */
const makeGrid = (init: {
  positioning: 'MANUAL' | 'ROW_AUTO_FLOW';
  autoTracks: 'NONE' | 'ROWS';
  remembered?: ([number, number] | undefined)[];
}) => {
  const log: string[] = [];
  const children = (init.remembered ?? [undefined, undefined, undefined]).map((_, i) => ({
    id: `c${i}`,
    gridRowAnchorIndex: 0,
    gridColumnAnchorIndex: i,
  }));
  let layoutMode = 'GRID';
  let positioning: string = init.positioning;
  let autoTracks: string = init.autoTracks;
  let rows = 1;
  let columns = 3;
  const node = {
    ...makeFrame(),
    children,
    log,
    get layoutMode() {
      return layoutMode;
    },
    set layoutMode(v: string) {
      log.push(`layoutMode=${v}`);
      if (v === 'GRID') columns = 2;
      layoutMode = v;
    },
    get gridRowCount() {
      return rows;
    },
    set gridRowCount(v: number) {
      if (autoTracks === 'ROWS') throw new Error('cannot set grid row count manually');
      log.push(`gridRowCount=${v}`);
      rows = v;
    },
    get gridColumnCount() {
      return columns;
    },
    set gridColumnCount(v: number) {
      log.push(`gridColumnCount=${v}`);
      columns = v;
    },
    get gridAutoTracks() {
      return autoTracks;
    },
    set gridAutoTracks(v: string) {
      log.push(`gridAutoTracks=${v}`);
      autoTracks = v;
    },
    get gridItemsPositioning() {
      return positioning;
    },
    set gridItemsPositioning(v: string) {
      log.push(`gridItemsPositioning=${v}`);
      positioning = v;
      children.forEach((c, i) => {
        const cell = v === 'MANUAL' ? init.remembered?.[i] : [0, i];
        c.gridRowAnchorIndex = cell?.[0] ?? -1;
        c.gridColumnAnchorIndex = cell?.[1] ?? -1;
      });
    },
  };
  return node;
};

describe('set_auto_layout — GRID placement modes', () => {
  it('leaves the mode of a frame that is already a GRID alone, so its tracks survive', async () => {
    const node = makeGrid({ positioning: 'MANUAL', autoTracks: 'NONE' });
    await createSetAutoLayoutHandler(fakeFigma({ '1:1': node }))({
      nodeId: '1:1',
      layoutMode: 'GRID',
      gridRowGap: 16,
    });
    expect(node.log).not.toContain('layoutMode=GRID');
    expect(node.gridColumnCount).toBe(3);
    expect(node.gridRowGap).toBe(16);
  });

  it('refuses gridRowCount under ROWS before writing anything', async () => {
    const node = makeGrid({ positioning: 'MANUAL', autoTracks: 'ROWS' });
    const handler = createSetAutoLayoutHandler(fakeFigma({ '1:1': node }));
    await expect(
      handler({ nodeId: '1:1', layoutMode: 'GRID', paddingTop: 9, gridRowCount: 4 }),
    ).rejects.toThrow(/managed by Figma while gridAutoTracks is ROWS/);
    // ROWS asked for in the same call is the same contradiction, on a frame not yet a grid too.
    await expect(
      createSetAutoLayoutHandler(fakeFigma({ '1:1': makeFrame() }))({
        nodeId: '1:1',
        layoutMode: 'GRID',
        gridAutoTracks: 'ROWS',
        gridRowCount: 4,
      }),
    ).rejects.toThrow(/gridAutoTracks is ROWS/);
    expect(node.paddingTop).toBe(0);
    expect(node.log).toEqual([]);
  });

  it('writes NONE and ROW_AUTO_FLOW before the counts, ROWS after them', async () => {
    const rows = makeGrid({ positioning: 'MANUAL', autoTracks: 'ROWS' });
    await createSetAutoLayoutHandler(fakeFigma({ '1:1': rows }))({
      nodeId: '1:1',
      layoutMode: 'GRID',
      gridAutoTracks: 'NONE',
      gridRowCount: 4,
    });
    expect(rows.log).toEqual(['gridAutoTracks=NONE', 'gridRowCount=4']);

    const manual = makeGrid({ positioning: 'MANUAL', autoTracks: 'NONE' });
    await createSetAutoLayoutHandler(fakeFigma({ '1:1': manual }))({
      nodeId: '1:1',
      layoutMode: 'GRID',
      gridItemsPositioning: 'ROW_AUTO_FLOW',
      gridAutoTracks: 'ROWS',
      gridColumnCount: 2,
    });
    expect(manual.log).toEqual([
      'gridItemsPositioning=ROW_AUTO_FLOW',
      'gridColumnCount=2',
      'gridAutoTracks=ROWS',
    ]);
  });

  it('switches a flowing grid to MANUAL when Figma gives every child its cell back', async () => {
    const node = makeGrid({
      positioning: 'ROW_AUTO_FLOW',
      autoTracks: 'NONE',
      remembered: [
        [0, 1],
        [0, 0],
        [0, 2],
      ],
    });
    await createSetAutoLayoutHandler(fakeFigma({ '1:1': node }))({
      nodeId: '1:1',
      layoutMode: 'GRID',
      gridItemsPositioning: 'MANUAL',
    });
    expect(node.gridItemsPositioning).toBe('MANUAL');
    expect(node.children.map(c => c.gridColumnAnchorIndex)).toEqual([1, 0, 2]);
  });

  it('leaves the placement mode alone when the call is not for a GRID', async () => {
    const node = makeGrid({ positioning: 'ROW_AUTO_FLOW', autoTracks: 'NONE' });
    await createSetAutoLayoutHandler(fakeFigma({ '1:1': node }))({
      nodeId: '1:1',
      layoutMode: 'VERTICAL',
      gridItemsPositioning: 'MANUAL',
    });
    expect(node.log).toEqual(['layoutMode=VERTICAL']);
  });

  it('refuses MANUAL and goes back to ROW_AUTO_FLOW when a child would be left without a cell', async () => {
    const node = makeGrid({
      positioning: 'ROW_AUTO_FLOW',
      autoTracks: 'NONE',
      remembered: [[0, 0], undefined, [0, 1]],
    });
    await expect(
      createSetAutoLayoutHandler(fakeFigma({ '1:1': node }))({
        nodeId: '1:1',
        layoutMode: 'GRID',
        gridItemsPositioning: 'MANUAL',
        paddingTop: 9,
        gridColumnCount: 4,
      }),
    ).rejects.toThrow(/leave 1 of its 3 children without a cell/);
    expect(node.gridItemsPositioning).toBe('ROW_AUTO_FLOW');
    expect(node.children.map(c => c.gridColumnAnchorIndex)).toEqual([0, 1, 2]);
    // Tried before anything else: nothing but the round trip was written.
    expect(node.log).toEqual(['gridItemsPositioning=MANUAL', 'gridItemsPositioning=ROW_AUTO_FLOW']);
    expect(node.paddingTop).toBe(0);
  });

  describe('a write Figma refuses part-way', () => {
    // A frame complete enough for the put-back's snapshot: a box, and children to record.
    const fullFrame = () =>
      Object.assign(makeFrame(), {
        type: 'FRAME',
        width: 100,
        height: 80,
        relativeTransform: [
          [1, 0, 0],
          [0, 1, 0],
        ],
        children: [] as unknown[],
        parent: null,
      });

    // Measured on main: each was refused after layoutMode (and what came before) had landed.
    it.each([
      [
        'BASELINE on a VERTICAL layout',
        { layoutMode: 'VERTICAL', itemSpacing: 9, counterAxisAlignItems: 'BASELINE' },
        /BASELINE lines children up by their text baselines along a row, so it needs layoutMode HORIZONTAL/,
      ],
      [
        'a negative padding',
        { layoutMode: 'HORIZONTAL', paddingTop: -5 },
        'set_auto_layout: paddingTop must be 0 or more',
      ],
      [
        'a negative grid gap',
        { layoutMode: 'GRID', gridColumnGap: -3 },
        'set_auto_layout: gridColumnGap must be 0 or more',
      ],
    ])('refuses %s before anything is written', async (_, args, message) => {
      const node = makeFrame();
      const before = JSON.stringify(node);
      await expect(
        createSetAutoLayoutHandler(fakeFigma({ '1:1': node }))({ nodeId: '1:1', ...args }),
      ).rejects.toThrow(message);
      expect(JSON.stringify(node)).toBe(before);
    });

    it.each([
      [
        'BASELINE on a HORIZONTAL layout',
        { layoutMode: 'HORIZONTAL', counterAxisAlignItems: 'BASELINE' },
      ],
      [
        'BASELINE where it is not written (GRID)',
        { layoutMode: 'GRID', counterAxisAlignItems: 'BASELINE' },
      ],
      ['a negative padding where it is not written (NONE)', { layoutMode: 'NONE', paddingTop: -5 }],
      [
        'a negative gap where it is not written (HORIZONTAL)',
        { layoutMode: 'HORIZONTAL', gridRowGap: -2 },
      ],
      ['a negative itemSpacing, which Figma takes', { layoutMode: 'HORIZONTAL', itemSpacing: -10 }],
    ])('still takes %s', async (_, args) => {
      const node = makeFrame();
      expect(
        await createSetAutoLayoutHandler(fakeFigma({ '1:1': node }))({ nodeId: '1:1', ...args }),
      ).toEqual({ ok: true, nodeId: '1:1' });
    });

    it('puts back the mode and padding when Figma refuses a row cut it could not foresee', async () => {
      const node = fullFrame();
      Object.defineProperty(node, 'gridRowCount', {
        get: () => 3,
        set: () => {
          throw new Error(
            'in set_gridRowCount: Cannot set grid row count: Cannot delete occupied row/column',
          );
        },
      });
      await expect(
        createSetAutoLayoutHandler(fakeFigma({ '1:1': node }))({
          nodeId: '1:1',
          layoutMode: 'GRID',
          paddingTop: 7,
          gridRowCount: 1,
        }),
      ).rejects.toThrow(
        /^in set_gridRowCount: Cannot set grid row count: Cannot delete occupied row\/column$/,
      );
      expect(node.layoutMode).toBe('NONE');
      expect(node.paddingTop).toBe(0);
    });

    it('puts back a padding bound to a value Figma refuses as a literal, through its binding', async () => {
      // Figma takes a padding below 0 only through a variable (measured); the literal is refused.
      const variable = { id: 'V:neg', value: -5 };
      const node = fullFrame();
      let paddingTop = -5;
      const bound: Record<string, { type: string; id: string }> = {
        paddingTop: { type: 'VARIABLE_ALIAS', id: variable.id },
      };
      Object.defineProperty(node, 'paddingTop', {
        get: () => paddingTop,
        set: (v: number) => {
          if (v < 0) throw new Error('in set_paddingTop: Property "paddingTop" failed validation');
          paddingTop = v;
          delete bound.paddingTop;
        },
      });
      Object.defineProperty(node, 'gridRowCount', {
        get: () => 3,
        set: () => {
          throw new Error(
            'in set_gridRowCount: Cannot set grid row count: Cannot delete occupied row/column',
          );
        },
      });
      Object.assign(node, {
        boundVariables: bound,
        setBoundVariable: (field: string, v: typeof variable | null) => {
          if (v === null) delete bound[field];
          else {
            bound[field] = { type: 'VARIABLE_ALIAS', id: v.id };
            if (field === 'paddingTop') paddingTop = v.value;
          }
        },
      });
      const figmaCtx = {
        getNodeByIdAsync: async (id: string) => (id === '1:1' ? node : null),
        variables: {
          getVariableByIdAsync: async (id: string) => (id === variable.id ? variable : null),
        },
      } as unknown as typeof figma;
      await expect(
        createSetAutoLayoutHandler(figmaCtx)({
          nodeId: '1:1',
          layoutMode: 'GRID',
          paddingTop: 7,
          gridRowCount: 1,
        }),
      ).rejects.toThrow(
        /^in set_gridRowCount: Cannot set grid row count: Cannot delete occupied row\/column$/,
      );
      expect(paddingTop).toBe(-5);
      expect(bound.paddingTop?.id).toBe(variable.id);
    });

    /** A grid whose track lists count their reads (each spends the session's callback ids). */
    const gridFrame = (failingRead = false) => {
      const node = Object.assign(fullFrame(), {
        layoutMode: 'GRID',
        gridItemsPositioning: 'MANUAL',
        gridAutoTracks: 'NONE',
        reads: 0,
      });
      for (const key of ['gridRowSizes', 'gridColumnSizes']) {
        Object.defineProperty(node, key, {
          get: () => {
            node.reads += 1;
            if (failingRead)
              throw new Error('in <unknown>: Attempted to invoke callback with invalid id -32761');
            return [{ type: 'FLEX', value: 1 }];
          },
          set: () => {},
        });
      }
      return node;
    };

    it('reads no grid track for a write that cannot change them', async () => {
      const node = gridFrame();
      await createSetAutoLayoutHandler(fakeFigma({ '1:1': node }))({
        nodeId: '1:1',
        layoutMode: 'GRID',
        paddingTop: 4,
        gridRowGap: 2,
      });
      expect(node.reads).toBe(0);
    });

    it('reads each axis once, for its snapshot, before a write that changes the grid', async () => {
      const node = gridFrame();
      await createSetAutoLayoutHandler(fakeFigma({ '1:1': node }))({
        nodeId: '1:1',
        layoutMode: 'GRID',
        gridColumnCount: 2,
      });
      expect(node.reads).toBe(2); // rows and columns, once each — as batch's snapshot reads them
    });

    it('says the tracks went unchecked when this session could not read them', async () => {
      const { resetGridTrackReadsForTests } = await import('../../src/grid-tracks.js');
      resetGridTrackReadsForTests();
      const node = gridFrame(true);
      Object.defineProperty(node, 'gridColumnCount', {
        get: () => 1,
        set: () => {
          throw new Error('refused');
        },
      });
      await expect(
        createSetAutoLayoutHandler(fakeFigma({ '1:1': node }))({
          nodeId: '1:1',
          layoutMode: 'GRID',
          gridColumnCount: 2,
        }),
      ).rejects.toThrow(
        /^refused — the frame was put back, except: the track sizes of grid 1:1 could not be read beforehand/,
      );
      resetGridTrackReadsForTests();
    });

    /** A child whose box reads are counted: recording it reads its width. */
    const child = (id: string, layoutPositioning: string) => {
      const c = {
        id,
        type: 'FRAME',
        layoutPositioning,
        height: 10,
        relativeTransform: [
          [1, 0, 5],
          [0, 1, 5],
        ],
        widthReads: 0,
        parent: null as unknown,
      };
      Object.defineProperty(c, 'width', {
        get: () => {
          c.widthReads += 1;
          return 10;
        },
      });
      return c;
    };

    it('records only the children placed by constraints when the mode stays', async () => {
      const node = Object.assign(fullFrame(), { layoutMode: 'HORIZONTAL' });
      const inFlow = child('2:1', 'AUTO');
      const absolute = child('2:2', 'ABSOLUTE');
      node.children = [inFlow, absolute];
      await createSetAutoLayoutHandler(fakeFigma({ '1:1': node }))({
        nodeId: '1:1',
        layoutMode: 'HORIZONTAL',
        itemSpacing: 8,
      });
      expect(inFlow.widthReads).toBe(0); // the layout puts it back by itself (measured)
      expect(absolute.widthReads).toBeGreaterThan(0);
    });

    it('records every child when the mode changes, since the new layout re-places them', async () => {
      const node = fullFrame();
      const inFlow = child('2:1', 'AUTO');
      node.children = [inFlow];
      await createSetAutoLayoutHandler(fakeFigma({ '1:1': node }))({
        nodeId: '1:1',
        layoutMode: 'HORIZONTAL',
      });
      expect(inFlow.widthReads).toBeGreaterThan(0);
    });

    it('puts a child placed by constraints back where it was', async () => {
      const node = Object.assign(fullFrame(), { layoutMode: 'HORIZONTAL' });
      const absolute = Object.assign(child('2:2', 'ABSOLUTE'), { parent: node });
      node.children = [absolute];
      Object.defineProperty(node, 'strokesIncludedInLayout', {
        get: () => false,
        set: () => {
          // Stands in for a refusal no check foresaw, after the layout had pushed the child.
          absolute.relativeTransform = [
            [1, 0, 40],
            [0, 1, 5],
          ];
          throw new Error('refused');
        },
      });
      await expect(
        createSetAutoLayoutHandler(fakeFigma({ '1:1': node, '2:2': absolute }))({
          nodeId: '1:1',
          layoutMode: 'HORIZONTAL',
          itemSpacing: 8,
          strokesIncludedInLayout: true,
        }),
      ).rejects.toThrow(/^refused$/);
      expect(absolute.relativeTransform).toEqual([
        [1, 0, 5],
        [0, 1, 5],
      ]);
      expect(node.itemSpacing).toBe(0);
    });

    it('fails as before, without a put-back, when the snapshot cannot be taken', async () => {
      const node = makeFrame(); // no children to record: the snapshot cannot be taken
      Object.defineProperty(node, 'gridRowCount', {
        get: () => 3,
        set: () => {
          throw new Error('refused');
        },
      });
      await expect(
        createSetAutoLayoutHandler(fakeFigma({ '1:1': node }))({
          nodeId: '1:1',
          layoutMode: 'GRID',
          gridRowCount: 1,
        }),
      ).rejects.toThrow(/^refused$/);
      expect(node.layoutMode).toBe('GRID');
    });
  });
});
