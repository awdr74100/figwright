import type { LayoutPropsResult, MutateResult } from '@figwright/shared';
import { describe, expect, it } from 'vitest';

import { resetGridTrackReadsForTests } from '../../src/grid-tracks.js';
import { createSetLayoutPropsHandler } from '../../src/handlers/set-layout-props.js';

const fakeFigma = (lookup: Record<string, unknown>): typeof figma =>
  ({ getNodeByIdAsync: async (id: string) => lookup[id] ?? null }) as unknown as typeof figma;

/** An auto-layout parent: the context Figma takes FILL, ABSOLUTE and min/max in. */
const AL_PARENT = { id: '0:9', type: 'FRAME', layoutMode: 'HORIZONTAL', parent: null };

describe('set_layout_props handler', () => {
  it('sets layoutAlign / layoutGrow / layoutPositioning', async () => {
    const node = {
      id: '1:1',
      parent: AL_PARENT,
      layoutAlign: 'INHERIT',
      layoutGrow: 0,
      layoutPositioning: 'AUTO',
    };
    const result = (await createSetLayoutPropsHandler(fakeFigma({ '1:1': node }))({
      nodeId: '1:1',
      layoutAlign: 'STRETCH',
      layoutGrow: 1,
      layoutPositioning: 'ABSOLUTE',
    })) as MutateResult;

    expect(node).toMatchObject({
      layoutAlign: 'STRETCH',
      layoutGrow: 1,
      layoutPositioning: 'ABSOLUTE',
    });
    expect(result).toEqual({ ok: true, nodeId: '1:1' });
  });

  it.each(['MIN', 'CENTER', 'MAX'])(
    'refuses the deprecated layoutAlign %s, which Figma resets and would report as done',
    async value => {
      const node = { id: '1:1', layoutAlign: 'INHERIT', layoutGrow: 0, layoutPositioning: 'AUTO' };
      await expect(
        createSetLayoutPropsHandler(fakeFigma({ '1:1': node }))({
          nodeId: '1:1',
          layoutAlign: value,
        }),
      ).rejects.toThrow(/no longer does anything.*align_nodes/s);
      expect(node.layoutAlign).toBe('INHERIT');
    },
  );

  it('leaves omitted fields untouched (partial update)', async () => {
    const node = { id: '1:1', layoutAlign: 'STRETCH', layoutGrow: 1, layoutPositioning: 'AUTO' };
    await createSetLayoutPropsHandler(fakeFigma({ '1:1': node }))({
      nodeId: '1:1',
      layoutGrow: 0,
    });
    expect(node).toMatchObject({
      layoutAlign: 'STRETCH',
      layoutGrow: 0,
      layoutPositioning: 'AUTO',
    });
  });

  it('throws on missing node, a node without layout child props, or bad input', async () => {
    await expect(createSetLayoutPropsHandler(fakeFigma({}))({ nodeId: '9:9' })).rejects.toThrow(
      /not found/,
    );
    await expect(
      createSetLayoutPropsHandler(fakeFigma({ '1:1': { id: '1:1' } }))({ nodeId: '1:1' }),
    ).rejects.toThrow(/no auto-layout child properties/);
    await expect(
      createSetLayoutPropsHandler(fakeFigma({ '1:1': { id: '1:1', layoutAlign: 'INHERIT' } }))({
        nodeId: '1:1',
        layoutGrow: -1,
      }),
    ).rejects.toThrow(/layoutGrow/);
    await expect(createSetLayoutPropsHandler(fakeFigma({}))({})).rejects.toThrow(/nodeId/);
  });

  it('sets layoutSizingHorizontal / layoutSizingVertical', async () => {
    const node = {
      id: '1:1',
      parent: AL_PARENT,
      layoutMode: 'VERTICAL',
      layoutAlign: 'INHERIT',
      layoutSizingHorizontal: 'FIXED',
      layoutSizingVertical: 'FIXED',
    };
    await createSetLayoutPropsHandler(fakeFigma({ '1:1': node }))({
      nodeId: '1:1',
      layoutSizingHorizontal: 'HUG',
      layoutSizingVertical: 'FILL',
    });
    expect(node).toMatchObject({ layoutSizingHorizontal: 'HUG', layoutSizingVertical: 'FILL' });
  });

  it('throws when the node lacks the sizing property', async () => {
    await expect(
      createSetLayoutPropsHandler(fakeFigma({ '1:1': { id: '1:1', layoutAlign: 'INHERIT' } }))({
        nodeId: '1:1',
        layoutSizingVertical: 'HUG',
      }),
    ).rejects.toThrow(/does not support/);
  });

  it('sets and clears min/max size bounds', async () => {
    const node = {
      id: '1:1',
      parent: AL_PARENT,
      layoutAlign: 'INHERIT',
      minWidth: null,
      maxWidth: 800,
      minHeight: null,
      maxHeight: null,
    };
    await createSetLayoutPropsHandler(fakeFigma({ '1:1': node }))({
      nodeId: '1:1',
      minWidth: 120,
      maxWidth: null, // clears the existing bound
      maxHeight: 300,
    });
    expect(node).toMatchObject({ minWidth: 120, maxWidth: null, minHeight: null, maxHeight: 300 });
  });

  it('rejects a non-positive bound and a node without bounds', async () => {
    await expect(
      createSetLayoutPropsHandler(fakeFigma({ '1:1': { id: '1:1', layoutAlign: 'INHERIT' } }))({
        nodeId: '1:1',
        minWidth: 0,
      }),
    ).rejects.toThrow(/minWidth must be a positive number or null/);
    await expect(
      createSetLayoutPropsHandler(fakeFigma({ '1:1': { id: '1:1', layoutAlign: 'INHERIT' } }))({
        nodeId: '1:1',
        maxHeight: 100,
      }),
    ).rejects.toThrow(/does not support maxHeight/);
  });

  it('surfaces an actionable error when Figma rejects a bound', async () => {
    const node = {
      id: '1:1',
      parent: AL_PARENT,
      layoutAlign: 'INHERIT',
      set minWidth(_v: number | null) {
        throw new Error('node must be an auto layout frame or child');
      },
    };
    await expect(
      createSetLayoutPropsHandler(fakeFigma({ '1:1': node }))({ nodeId: '1:1', minWidth: 50 }),
    ).rejects.toThrow(/bounds apply to auto-layout frames/);
  });

  it('surfaces an actionable error when Figma rejects a sizing value', async () => {
    const node = {
      id: '1:1',
      layoutMode: 'HORIZONTAL',
      layoutAlign: 'INHERIT',
      set layoutSizingHorizontal(_v: string) {
        throw new Error('not an auto layout frame');
      },
    };
    await expect(
      createSetLayoutPropsHandler(fakeFigma({ '1:1': node }))({
        nodeId: '1:1',
        layoutSizingHorizontal: 'HUG',
      }),
    ).rejects.toThrow(/HUG needs an auto-layout frame/);
  });

  // Measured: Figma keeps one truncation limit on a text — setting maxHeight clears maxLines — and a
  // FIXED / FILL height makes it a fixed box, which shows no line count. The write lands as asked;
  // the line count it cost is named instead of answering a bare ok.
  describe('on a text clamped to a line count', () => {
    const clampedText = () => {
      const state = {
        maxLines: 2 as number | null,
        maxHeight: null as number | null,
        textAutoResize: 'HEIGHT',
        layoutSizingVertical: 'HUG',
      };
      const text = {
        id: '1:5',
        type: 'TEXT',
        parent: AL_PARENT,
        layoutAlign: 'INHERIT',
        layoutGrow: 0,
        layoutPositioning: 'AUTO',
        layoutSizingHorizontal: 'FIXED',
        minWidth: null,
        maxWidth: null,
        minHeight: null,
        get maxLines() {
          return state.maxLines;
        },
        get maxHeight() {
          return state.maxHeight;
        },
        set maxHeight(v: number | null) {
          state.maxHeight = v;
          if (v !== null) state.maxLines = null;
        },
        get textAutoResize() {
          return state.textAutoResize;
        },
        get layoutSizingVertical() {
          return state.layoutSizingVertical;
        },
        set layoutSizingVertical(v: string) {
          state.layoutSizingVertical = v;
          if (v !== 'HUG') {
            state.textAutoResize = 'TRUNCATE';
            state.maxLines = null;
          }
        },
      };
      return text;
    };
    const run = async (args: Record<string, unknown>) => {
      const text = clampedText();
      const result = (await createSetLayoutPropsHandler(fakeFigma({ '1:5': text }))({
        nodeId: '1:5',
        ...args,
      })) as LayoutPropsResult;
      return { text, result };
    };

    it('sets maxHeight and names the line count it replaced', async () => {
      const { text, result } = await run({ maxHeight: 40 });
      expect(text.maxHeight).toBe(40);
      expect(result.adjusted).toBe(
        'maxLines 2 was cleared — a text truncates at one limit, a line count or a maxHeight, and ' +
          'maxHeight 40 replaced it',
      );
    });

    it.each(['FIXED', 'FILL'])(
      'sets a %s height and names the line count a fixed box does not show',
      async value => {
        const { text, result } = await run({ layoutSizingVertical: value });
        expect(text.layoutSizingVertical).toBe(value);
        expect(result.adjusted).toMatch(/^maxLines 2 was cleared — the box is now a fixed height/);
      },
    );

    it.each([
      { minHeight: 20 },
      { maxWidth: 200 },
      { layoutSizingVertical: 'HUG' },
      { maxHeight: null },
    ])('reports nothing when %o leaves the line count', async args => {
      const { text, result } = await run(args);
      expect(text.maxLines).toBe(2);
      expect(result).toEqual({ ok: true, nodeId: '1:5' });
    });
  });

  /**
   * A grid as Figma behaves (measured): HUG on an axis turns that axis's FLEX tracks into HUG and
   * leaves FIXED / HUG ones and the other axis alone; FIXED / FILL change no track. Each read of a
   * track list is counted, since every read spends the plugin session's callback ids.
   */
  const fakeGrid = (columns: string[], rows: string[] = ['FLEX', 'FLEX']) => {
    const reads = { gridColumnSizes: 0, gridRowSizes: 0 };
    const tracks = { gridColumnSizes: columns, gridRowSizes: rows };
    const grid = {
      id: '2:1',
      parent: AL_PARENT,
      layoutMode: 'GRID',
      layoutAlign: 'INHERIT',
      layoutGrow: 0,
      layoutPositioning: 'AUTO',
      sizing: { layoutSizingHorizontal: 'FIXED', layoutSizingVertical: 'FIXED' },
      reads,
      tracks,
      /** Which reads, counted from 1 across both axes, fail as the spent runtime does. */
      failingReads: [] as number[],
      /** Which reads fail with an error that is not the spent runtime's. */
      brokenReads: [] as number[],
    };
    let readCount = 0;
    for (const key of ['gridColumnSizes', 'gridRowSizes'] as const) {
      Object.defineProperty(grid, key, {
        get: () => {
          reads[key] += 1;
          readCount += 1;
          if (grid.failingReads.includes(readCount)) {
            throw new Error('in <unknown>: Attempted to invoke callback with invalid id -32761');
          }
          if (grid.brokenReads.includes(readCount)) throw new Error('some other read failure');
          return tracks[key].map(type => ({ type, value: type === 'FIXED' ? 40 : 1 }));
        },
        set: (value: readonly { type: string }[]) => {
          tracks[key] = value.map(t => t.type);
        },
      });
    }
    for (const [axis, key] of [
      ['layoutSizingHorizontal', 'gridColumnSizes'],
      ['layoutSizingVertical', 'gridRowSizes'],
    ] as const) {
      Object.defineProperty(grid, axis, {
        configurable: true,
        get: () => grid.sizing[axis],
        set: (value: string) => {
          grid.sizing[axis] = value;
          if (value === 'HUG') tracks[key] = tracks[key].map(t => (t === 'FLEX' ? 'HUG' : t));
        },
      });
    }
    return grid;
  };

  describe('a grid set to HUG', () => {
    it('names the FLEX tracks of that axis Figma turned into HUG, and reads no other axis', async () => {
      resetGridTrackReadsForTests();
      const grid = fakeGrid(['FIXED', 'FLEX', 'HUG', 'FLEX']);
      const result = (await createSetLayoutPropsHandler(fakeFigma({ '2:1': grid }))({
        nodeId: '2:1',
        layoutSizingHorizontal: 'HUG',
      })) as LayoutPropsResult;

      expect(grid.tracks.gridColumnSizes).toEqual(['FIXED', 'HUG', 'HUG', 'HUG']);
      expect(result.adjusted).toMatch(/FLEX columns 1, 3 \(from 0\) into HUG \(fr → auto\)/);
      expect(result.adjusted).toMatch(/FIXED or FILL again does not turn them back/);
      expect(grid.reads).toEqual({ gridColumnSizes: 2, gridRowSizes: 0 });
    });

    it('names each axis set to HUG', async () => {
      resetGridTrackReadsForTests();
      const grid = fakeGrid(['FLEX'], ['FIXED', 'FLEX']);
      const result = (await createSetLayoutPropsHandler(fakeFigma({ '2:1': grid }))({
        nodeId: '2:1',
        layoutSizingHorizontal: 'HUG',
        layoutSizingVertical: 'HUG',
      })) as LayoutPropsResult;

      expect(result.adjusted).toBe(
        "Figma turned the grid's FLEX column 0 (from 0) into HUG (fr → auto): a grid that hugs " +
          'its content has no free space to share out, and setting FIXED or FILL again does not ' +
          "turn them back; Figma turned the grid's FLEX row 1 (from 0) into HUG (fr → auto): a " +
          'grid that hugs its content has no free space to share out, and setting FIXED or FILL ' +
          'again does not turn them back',
      );
    });

    it('says nothing, and reads that axis once, when it has no FLEX track to turn', async () => {
      resetGridTrackReadsForTests();
      const grid = fakeGrid(['FIXED', 'HUG']);
      const result = await createSetLayoutPropsHandler(fakeFigma({ '2:1': grid }))({
        nodeId: '2:1',
        layoutSizingHorizontal: 'HUG',
      });
      expect(result).toEqual({ ok: true, nodeId: '2:1' });
      expect(grid.reads).toEqual({ gridColumnSizes: 1, gridRowSizes: 0 });
    });

    it('names only the tracks Figma did turn, should a FLEX track survive the HUG', async () => {
      resetGridTrackReadsForTests();
      const grid = fakeGrid(['FLEX', 'FLEX']);
      const sizing = Object.getOwnPropertyDescriptor(grid, 'layoutSizingHorizontal')!;
      Object.defineProperty(grid, 'layoutSizingHorizontal', {
        get: () => sizing.get!.call(grid),
        set: (value: string) => {
          sizing.set!.call(grid, value);
          grid.tracks.gridColumnSizes = ['HUG', 'FLEX'];
        },
      });
      const result = (await createSetLayoutPropsHandler(fakeFigma({ '2:1': grid }))({
        nodeId: '2:1',
        layoutSizingHorizontal: 'HUG',
      })) as LayoutPropsResult;
      expect(result.adjusted).toMatch(/FLEX column 0 \(from 0\) into HUG/);
    });

    it.each(['FIXED', 'FILL'])('reads no track for %s, which turns none', async value => {
      resetGridTrackReadsForTests();
      const grid = fakeGrid(['FLEX', 'FLEX']);
      const result = await createSetLayoutPropsHandler(fakeFigma({ '2:1': grid }))({
        nodeId: '2:1',
        layoutSizingHorizontal: value,
        layoutSizingVertical: value,
      });
      expect(result).toEqual({ ok: true, nodeId: '2:1' });
      expect(grid.reads).toEqual({ gridColumnSizes: 0, gridRowSizes: 0 });
    });

    it('reads no track on a frame that is not a grid', async () => {
      resetGridTrackReadsForTests();
      const grid = fakeGrid(['FLEX']);
      grid.layoutMode = 'HORIZONTAL';
      const result = await createSetLayoutPropsHandler(fakeFigma({ '2:1': grid }))({
        nodeId: '2:1',
        layoutSizingHorizontal: 'HUG',
      });
      expect(result).toEqual({ ok: true, nodeId: '2:1' });
      expect(grid.reads).toEqual({ gridColumnSizes: 0, gridRowSizes: 0 });
    });

    it('still applies the sizing, as before, where the session can no longer read tracks', async () => {
      resetGridTrackReadsForTests();
      const grid = fakeGrid(['FLEX']);
      grid.failingReads = [1];
      const result = await createSetLayoutPropsHandler(fakeFigma({ '2:1': grid }))({
        nodeId: '2:1',
        layoutSizingHorizontal: 'HUG',
      });
      expect(result).toEqual({ ok: true, nodeId: '2:1' });
      expect(grid.sizing.layoutSizingHorizontal).toBe('HUG');
      resetGridTrackReadsForTests();
    });

    it('says the FLEX tracks it found were not read back when the session runs out between', async () => {
      resetGridTrackReadsForTests();
      const grid = fakeGrid(['FLEX', 'FIXED']);
      grid.failingReads = [2];
      const result = (await createSetLayoutPropsHandler(fakeFigma({ '2:1': grid }))({
        nodeId: '2:1',
        layoutSizingHorizontal: 'HUG',
      })) as LayoutPropsResult;
      expect(result.adjusted).toBe(
        "the grid's FLEX column 0 (from 0), which Figma turns into HUG when the grid hugs " +
          '(fr → auto), could not be read back to confirm it',
      );
      resetGridTrackReadsForTests();
    });

    // main read no track, so no read may turn a write that applies into a failure.
    it.each([
      [1, undefined],
      [
        2,
        "the grid's FLEX column 0 (from 0), which Figma turns into HUG when the grid hugs (fr → auto), could not be read back to confirm it",
      ],
    ])('applies the sizing whatever error read %i meets', async (broken, adjusted) => {
      resetGridTrackReadsForTests();
      const grid = fakeGrid(['FLEX']);
      grid.brokenReads = [broken];
      const result = await createSetLayoutPropsHandler(fakeFigma({ '2:1': grid }))({
        nodeId: '2:1',
        layoutSizingHorizontal: 'HUG',
      });
      expect(result).toEqual({
        ok: true,
        nodeId: '2:1',
        ...(adjusted !== undefined && { adjusted }),
      });
      expect(grid.sizing.layoutSizingHorizontal).toBe('HUG');
    });
  });

  describe('a write Figma refuses part-way', () => {
    const PLAIN_PARENT = { id: '0:8', type: 'FRAME', layoutMode: 'NONE', parent: null };
    const frameIn = (parent: unknown, extra: Record<string, unknown> = {}) => ({
      id: '1:1',
      type: 'FRAME',
      parent,
      layoutMode: 'NONE',
      layoutAlign: 'INHERIT',
      layoutGrow: 0,
      layoutPositioning: 'AUTO',
      layoutSizingHorizontal: 'FIXED',
      layoutSizingVertical: 'FIXED',
      minWidth: null,
      maxWidth: null,
      minHeight: null,
      maxHeight: null,
      ...extra,
    });
    const handlerFor = (node: object) =>
      createSetLayoutPropsHandler(fakeFigma({ [(node as { id: string }).id]: node }));

    // Measured on main: each of these was refused after the writes before it had landed.
    it.each([
      [
        'F1: HUG on a plain frame, after layoutGrow',
        frameIn(AL_PARENT),
        { layoutGrow: 1, layoutSizingHorizontal: 'HUG' },
        /cannot set layoutSizingHorizontal=HUG on node 1:1 — HUG needs/,
      ],
      [
        'F3c: ABSOLUTE outside auto-layout, after layoutAlign',
        frameIn(PLAIN_PARENT),
        { layoutAlign: 'STRETCH', layoutPositioning: 'ABSOLUTE' },
        'set_layout_props: cannot set layoutPositioning=ABSOLUTE on node 1:1 — ABSOLUTE needs an ' +
          'auto-layout parent',
      ],
      [
        'F4: HUG on a plain frame, after the other axis went FILL',
        frameIn(AL_PARENT),
        { layoutSizingHorizontal: 'FILL', layoutSizingVertical: 'HUG' },
        /cannot set layoutSizingVertical=HUG on node 1:1/,
      ],
      [
        'F5: min/max outside auto-layout, after layoutGrow',
        frameIn(PLAIN_PARENT, { type: 'TEXT' }),
        { layoutGrow: 1, maxWidth: 300 },
        /cannot set maxWidth on node 1:1 — min\/max bounds apply/,
      ],
      [
        'F7: FILL outside auto-layout, after layoutGrow',
        frameIn(PLAIN_PARENT, { type: 'TEXT' }),
        { layoutGrow: 1, layoutSizingHorizontal: 'FILL' },
        /cannot set layoutSizingHorizontal=FILL on node 1:1/,
      ],
      [
        'FILL on an ABSOLUTE child',
        frameIn(AL_PARENT, { layoutPositioning: 'ABSOLUTE' }),
        { layoutGrow: 1, layoutSizingHorizontal: 'FILL' },
        /cannot set layoutSizingHorizontal=FILL on node 1:1/,
      ],
      [
        'HUG on a text outside auto-layout',
        frameIn(PLAIN_PARENT, { type: 'TEXT' }),
        { layoutGrow: 1, layoutSizingVertical: 'HUG' },
        /cannot set layoutSizingVertical=HUG on node 1:1/,
      ],
    ])('%s is refused before anything is written', async (_, node, args, message) => {
      const before = JSON.stringify(node);
      await expect(handlerFor(node)({ nodeId: '1:1', ...args })).rejects.toThrow(message);
      expect(JSON.stringify(node)).toBe(before);
    });

    it.each([
      [
        'FILL on an ABSOLUTE child the same call puts back in the flow',
        frameIn(AL_PARENT, { layoutPositioning: 'ABSOLUTE' }),
        { layoutPositioning: 'AUTO', layoutSizingHorizontal: 'FILL' },
      ],
      [
        'HUG on a text whose parent is auto-layout',
        frameIn(AL_PARENT, { type: 'TEXT' }),
        { layoutSizingHorizontal: 'HUG' },
      ],
      [
        'min/max on an auto-layout frame whose parent is not',
        frameIn(PLAIN_PARENT, { layoutMode: 'VERTICAL' }),
        { maxWidth: 80 },
      ],
      [
        'ABSOLUTE and FILL in a grid',
        frameIn({ id: '0:7', type: 'FRAME', layoutMode: 'GRID', parent: null }),
        { layoutSizingHorizontal: 'FILL', layoutSizingVertical: 'FILL' },
      ],
    ])('takes %s, as Figma does', async (_, node, args) => {
      expect(await handlerFor(node)({ nodeId: '1:1', ...args })).toEqual({
        ok: true,
        nodeId: '1:1',
      });
      expect(node).toMatchObject(args);
    });

    it("refuses a grid's FILL outside auto-layout before reading a track (F6)", async () => {
      resetGridTrackReadsForTests();
      const grid = fakeGrid(['FLEX', 'FLEX']);
      (grid as { parent: unknown }).parent = PLAIN_PARENT;
      await expect(
        handlerFor(grid)({
          nodeId: '2:1',
          layoutSizingHorizontal: 'HUG',
          layoutSizingVertical: 'FILL',
        }),
      ).rejects.toThrow(/cannot set layoutSizingVertical=FILL on node 2:1/);
      expect(grid.sizing.layoutSizingHorizontal).toBe('FIXED');
      expect(grid.tracks.gridColumnSizes).toEqual(['FLEX', 'FLEX']);
      expect(grid.reads).toEqual({ gridColumnSizes: 0, gridRowSizes: 0 });
    });

    const refusingMaxWidth = (node: Record<string, unknown>) =>
      Object.defineProperty(node, 'maxWidth', {
        get: () => null,
        set: () => {
          throw new Error('a refusal no check foresaw');
        },
      });

    it('puts back what it wrote when Figma refuses a write the checks did not foresee', async () => {
      const node = refusingMaxWidth(frameIn(AL_PARENT, { layoutMode: 'VERTICAL' }));
      await expect(
        handlerFor(node)({
          nodeId: '1:1',
          layoutAlign: 'STRETCH',
          layoutGrow: 1,
          layoutPositioning: 'ABSOLUTE',
          maxWidth: 50,
        }),
      ).rejects.toThrow('set_layout_props: cannot set maxWidth on node 1:1 — min/max bounds apply');
      expect(node).toMatchObject({
        layoutAlign: 'INHERIT',
        layoutGrow: 0,
        layoutPositioning: 'AUTO',
      });
    });

    it('puts back the grid tracks a HUG turned, from the one read its snapshot made', async () => {
      resetGridTrackReadsForTests();
      const grid = refusingMaxWidth(fakeGrid(['FIXED', 'FLEX']));
      await expect(
        handlerFor(grid)({ nodeId: '2:1', layoutSizingHorizontal: 'HUG', maxWidth: 50 }),
      ).rejects.toThrow(/cannot set maxWidth on node 2:1/);
      expect((grid as unknown as ReturnType<typeof fakeGrid>).tracks.gridColumnSizes).toEqual([
        'FIXED',
        'FLEX',
      ]);
      // One read before the write (the snapshot's, which the FLEX check reuses instead of its own),
      // one after it — the same two main made on this path — and one by the put-back, to compare
      // before it writes the tracks back. A write that lands makes only the first two (above).
      expect((grid as unknown as ReturnType<typeof fakeGrid>).reads).toEqual({
        gridColumnSizes: 3,
        gridRowSizes: 0,
      });
    });

    it('says which tracks it could not check when this session could not read them', async () => {
      resetGridTrackReadsForTests();
      const grid = refusingMaxWidth(fakeGrid(['FLEX']));
      (grid as unknown as ReturnType<typeof fakeGrid>).failingReads = [1];
      await expect(
        handlerFor(grid)({ nodeId: '2:1', layoutSizingHorizontal: 'HUG', maxWidth: 50 }),
      ).rejects.toThrow(
        /cannot set maxWidth on node 2:1 .* — the node was put back, except: gridColumnSizes of grid 2:1 not checked — this plugin session can no longer read grid tracks/,
      );
      resetGridTrackReadsForTests();
    });

    it('fails as before, without a put-back, when the snapshot cannot be taken', async () => {
      const node = refusingMaxWidth(frameIn(AL_PARENT, { layoutMode: 'VERTICAL' }));
      Object.defineProperty(node, 'boundVariables', {
        get: () => {
          throw new Error('unreadable');
        },
      });
      await expect(
        handlerFor(node)({ nodeId: '1:1', layoutGrow: 1, maxWidth: 50 }),
      ).rejects.toThrow(/cannot set maxWidth on node 1:1/);
      expect(node.layoutGrow).toBe(1);
    });
  });
});
