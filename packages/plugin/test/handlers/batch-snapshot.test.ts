import { describe, expect, it, vi } from 'vitest';

import {
  captureGeometry,
  captureLayoutScope,
  captureProps,
  captureText,
  keepsLastSize,
  restoreGeometry,
  restoreLayoutDrift,
  restoreOrder,
  restoreProps,
  restoreText,
  same,
  type TextSnapshot,
  writeIfDifferent,
} from '../../src/handlers/batch-snapshot.js';

type Node = Record<string, unknown> & { id: string };

/** A figma stand-in whose variables resolve to `{ id }` and whose nodes come from `store`. */
const ctxFor = (store: Map<string, Node>): typeof figma =>
  ({
    getNodeByIdAsync: async (id: string) => store.get(id) ?? null,
    variables: { getVariableByIdAsync: async (id: string) => ({ id }) },
  }) as unknown as typeof figma;

describe('same / writeIfDifferent', () => {
  it('never treats figma.mixed as equal to a value, and never writes it', () => {
    const mixed = Symbol('mixed');
    expect(same(mixed, 1)).toBe(false);
    expect(same({ a: [1] }, { a: [1] })).toBe(true);
    const node = { fills: 'x', opacity: 1 };
    writeIfDifferent(node, 'fills', mixed);
    writeIfDifferent(node, 'missing', 2);
    expect(node).toEqual({ fills: 'x', opacity: 1 });
  });

  it('skips a write whose value is already there', () => {
    const writes: unknown[] = [];
    const node = {
      get opacity() {
        return 0.5;
      },
      set opacity(v: unknown) {
        writes.push(v);
      },
    };
    writeIfDifferent(node, 'opacity', 0.5);
    writeIfDifferent(node, 'opacity', 0.2);
    expect(writes).toEqual([0.2]);
  });
});

describe('restoreProps', () => {
  /**
   * A node that behaves like Figma's where restoreProps depends on it (measured): writing `fills`
   * detaches the fill style even when the value is identical; a raw write to a bound field drops
   * the binding. Every mutation is logged in order.
   */
  const fakeNode = (): { node: Node; log: string[] } => {
    const log: string[] = [];
    let fills: unknown = ['red'];
    let fillStyleId = 'S:red';
    let opacity = 0.5;
    let bound: Record<string, { type: string; id: string }> = {
      opacity: { type: 'VARIABLE_ALIAS', id: 'V:half' },
    };
    const node: Node = {
      id: '1:1',
      get fills() {
        return fills;
      },
      set fills(v: unknown) {
        log.push('fills');
        fills = v;
        fillStyleId = '';
      },
      get fillStyleId() {
        return fillStyleId;
      },
      setFillStyleIdAsync: async (id: string) => {
        log.push(`style ${id}`);
        fillStyleId = id;
      },
      get opacity() {
        return opacity;
      },
      set opacity(v: number) {
        log.push('opacity');
        opacity = v;
        const { opacity: _dropped, ...rest } = bound;
        bound = rest;
      },
      get boundVariables() {
        return bound;
      },
      setBoundVariable: (field: string, v: { id: string } | null) => {
        log.push(`bind ${field}=${v === null ? 'null' : v.id}`);
        const { [field]: _old, ...rest } = bound;
        bound = v === null ? rest : { ...rest, [field]: { type: 'VARIABLE_ALIAS', id: v.id } };
      },
    };
    return { node, log };
  };

  it('puts the value back, then the style link the write detached, then the binding it dropped', async () => {
    const { node, log } = fakeNode();
    const ctx = ctxFor(new Map([[node.id, node]]));
    const snapshot = await captureProps(ctx, node as unknown as BaseNode, ['fills', 'opacity']);
    // The op: new fills (detaches the style), a raw opacity (drops the binding).
    node.fills = ['blue'];
    node.opacity = 0.2;
    log.length = 0;

    await restoreProps(node as unknown as BaseNode, snapshot);

    expect(node.fills).toEqual(['red']);
    expect(node.fillStyleId).toBe('S:red');
    expect(node.boundVariables).toEqual({ opacity: { type: 'VARIABLE_ALIAS', id: 'V:half' } });
    // Raw value first (it detaches), then the style; the binding last so it wins over the raw value.
    expect(log).toEqual(['fills', 'opacity', 'style S:red', 'bind opacity=V:half']);
  });

  it('re-attaches the style even when the op wrote back an identical value', async () => {
    const { node } = fakeNode();
    const ctx = ctxFor(new Map([[node.id, node]]));
    const snapshot = await captureProps(ctx, node as unknown as BaseNode, ['fills']);
    node.fills = ['red']; // same paints, style detached anyway (measured)
    await restoreProps(node as unknown as BaseNode, snapshot);
    expect(node.fillStyleId).toBe('S:red');
  });

  it('unbinds what the op bound before the raw value goes back', async () => {
    const { node, log } = fakeNode();
    const ctx = ctxFor(new Map([[node.id, node]]));
    (node.setBoundVariable as (f: string, v: null) => void)('opacity', null);
    const snapshot = await captureProps(ctx, node as unknown as BaseNode, ['opacity']);
    (node.setBoundVariable as (f: string, v: { id: string }) => void)('opacity', { id: 'V:new' });
    log.length = 0;

    await restoreProps(node as unknown as BaseNode, snapshot);

    expect(node.boundVariables).toEqual({});
    expect(log[0]).toBe('bind opacity=null');
  });
});

describe('restoreOrder', () => {
  /**
   * A container whose insertChild counts the index before removing the node, as Figma's does
   * (measured).
   */
  const container = (ids: string[]): Node & { children: Node[] } => {
    const parent = {
      id: 'P',
      children: [] as Node[],
      insertChild(index: number, child: Node) {
        const at = parent.children.indexOf(child);
        parent.children.splice(index, 0, child);
        if (at !== -1) parent.children.splice(at < index ? at : at + 1, 1);
      },
    };
    parent.children = ids.map(id => ({ id }));
    return parent as unknown as Node & { children: Node[] };
  };

  it('rebuilds a shuffled child order exactly', async () => {
    const parent = container(['a', 'b', 'c', 'd']);
    const store = new Map<string, Node>([
      ['P', parent],
      ...parent.children.map(c => [c.id, c] as [string, Node]),
    ]);
    const insert = parent.insertChild as unknown as (i: number, c: Node) => void;
    insert.call(parent, 3, parent.children[0]!); // b c a d
    insert.call(parent, 0, parent.children[3]!); // d b c a
    expect(parent.children.map(c => c.id).join('')).not.toBe('abcd');

    await restoreOrder(ctxFor(store), 'P', ['a', 'b', 'c', 'd']);

    expect(parent.children.map(c => c.id).join('')).toBe('abcd');
  });

  it('leaves a child that was not in the snapshot after the ones that were', async () => {
    const parent = container(['x', 'a', 'b']);
    const store = new Map<string, Node>([
      ['P', parent],
      ...parent.children.map(c => [c.id, c] as [string, Node]),
    ]);
    await restoreOrder(ctxFor(store), 'P', ['a', 'b']);
    expect(parent.children.map(c => c.id)).toEqual(['a', 'b', 'x']);
  });
});

describe('restoreGeometry on a text box', () => {
  /**
   * A text node with the box rules measured in a real file: a resize that changes the height fixes
   * the box (a same-size one does nothing), a mode write that moves the mode turns the ellipsis
   * off, maxLines reads only on auto-sized text with the ellipsis on, and auto height sizes the
   * text — one 400px line at 15px a line.
   */
  const clampedText = () => {
    let mode = 'HEIGHT';
    let [width, height] = [120, 30];
    let truncation = 'ENDING';
    let lines: number | null = 2;
    const fit = () => {
      if (mode === 'HEIGHT') height = 15 * Math.min(Math.ceil(400 / width), lines ?? 99);
    };
    const resize = (w: number, h: number) => {
      if (w === width && h === height) return;
      if (h !== height) mode = 'NONE';
      [width, height] = [w, h];
      fit();
    };
    return {
      id: 't',
      type: 'TEXT',
      parent: null,
      relativeTransform: [
        [1, 0, 0],
        [0, 1, 0],
      ],
      get width() {
        return width;
      },
      get height() {
        return height;
      },
      resize,
      resizeWithoutConstraints: resize,
      get textAutoResize() {
        return mode === 'NONE' && truncation === 'ENDING' ? 'TRUNCATE' : mode;
      },
      set textAutoResize(value: string) {
        if (value !== this.textAutoResize) [truncation, lines] = ['DISABLED', null];
        mode = value === 'TRUNCATE' ? 'NONE' : value;
        if (value === 'TRUNCATE') truncation = 'ENDING';
        fit();
      },
      get textTruncation() {
        return truncation;
      },
      set textTruncation(value: string) {
        if (value === 'DISABLED') lines = null;
        truncation = value;
        fit();
      },
      get maxLines() {
        return mode === 'NONE' ? null : lines;
      },
      set maxLines(value: number | null) {
        if (mode !== 'NONE' && truncation === 'ENDING') lines = value;
        fit();
      },
    };
  };

  it('puts a resized clamped text back with its clamp, which a mode written back alone cleared', () => {
    // resize_nodes' rollback wrote textAutoResize HEIGHT over the fixed box, which turned the
    // ellipsis off and cleared maxLines (measured).
    const text = clampedText();
    const snapshot = captureGeometry(text as unknown as SceneNode);
    text.resize(77, 33);
    expect(text).toMatchObject({ textAutoResize: 'TRUNCATE', maxLines: null });
    restoreGeometry(text as unknown as SceneNode, snapshot);
    expect(text).toMatchObject({
      textAutoResize: 'HEIGHT',
      textTruncation: 'ENDING',
      maxLines: 2,
      width: 120,
      height: 30,
    });
  });
});

describe('restoreGeometry', () => {
  /** A grid child whose direct placement Figma refuses while its grid flows (measured). */
  const gridChild = (parent: Record<string, unknown>) => {
    const placed: [number, number][] = [];
    const child = {
      id: 'c',
      type: 'RECTANGLE',
      parent,
      width: 40,
      height: 40,
      relativeTransform: [
        [1, 0, 0],
        [0, 1, 0],
      ],
      gridRowAnchorIndex: 0,
      gridColumnAnchorIndex: 1,
      setGridChildPosition(row: number, column: number) {
        if (parent.gridItemsPositioning === 'ROW_AUTO_FLOW')
          throw new Error('cannot place directly');
        placed.push([row, column]);
      },
    };
    return { child: child as unknown as SceneNode & typeof child, placed };
  };

  it("leaves a flowing grid child's cell to its layer order, captured and restored alike", () => {
    const flowing = { layoutMode: 'GRID', gridItemsPositioning: 'ROW_AUTO_FLOW' };
    const { child, placed } = gridChild(flowing);
    // Every op snapshots before the first one runs: an earlier reorder leaves this cell stale.
    const snapshot = captureGeometry(child);
    expect(snapshot.grid).toBeNull();
    child.gridColumnAnchorIndex = 2;
    expect(() => restoreGeometry(child, snapshot)).not.toThrow();

    // Captured under MANUAL, restored while the grid flows (an op switched it): still not written.
    const parent: Record<string, unknown> = { layoutMode: 'GRID', gridItemsPositioning: 'MANUAL' };
    const pinned = gridChild(parent);
    const manual = captureGeometry(pinned.child);
    expect(manual.grid).toEqual({ row: 0, column: 1 });
    parent.gridItemsPositioning = 'ROW_AUTO_FLOW';
    pinned.child.gridColumnAnchorIndex = 2;
    expect(() => restoreGeometry(pinned.child, manual)).not.toThrow();
    // Back under MANUAL, the cell is written.
    parent.gridItemsPositioning = 'MANUAL';
    restoreGeometry(pinned.child, manual);
    expect(pinned.placed).toEqual([[0, 1]]);
    expect(placed).toEqual([]);
  });

  it('writes bounds, positioning, the sizing primitives, then the size and transform', () => {
    const log: string[] = [];
    const state: Record<string, unknown> = {
      maxWidth: null,
      layoutPositioning: 'ABSOLUTE',
      layoutGrow: 0,
      layoutAlign: 'INHERIT',
      constraints: { horizontal: 'MIN', vertical: 'MIN' },
    };
    const node = new Proxy(
      {
        id: '1:1',
        type: 'RECTANGLE',
        parent: { layoutMode: 'HORIZONTAL' },
        width: 100,
        height: 50,
        relativeTransform: [
          [1, 0, 10],
          [0, 1, 20],
        ],
        resizeWithoutConstraints(w: number, h: number) {
          log.push('size');
          (node as unknown as Record<string, unknown>).width = w;
          (node as unknown as Record<string, unknown>).height = h;
        },
      } as Record<string, unknown>,
      {
        has: (t, k) => k in t || k in state,
        get: (t, k: string) => (k in state ? state[k] : t[k]),
        set: (t, k: string, v) => {
          if (k === 'relativeTransform') log.push('transform');
          if (k in state) {
            log.push(k);
            state[k] = v;
          } else t[k] = v;
          return true;
        },
      },
    ) as unknown as SceneNode & Record<string, unknown>;
    const snapshot = captureGeometry(node);

    // The op: clamp, pull into the flow, stretch, move.
    state.maxWidth = 60;
    state.layoutPositioning = 'AUTO';
    state.layoutGrow = 1;
    (node as unknown as Record<string, unknown>).width = 60;
    node.relativeTransform = [
      [1, 0, 0],
      [0, 1, 0],
    ];
    log.length = 0;

    restoreGeometry(node, snapshot);

    // Sizing goes back before the size: a size written under STRETCH is overridden by the layout.
    expect(log).toEqual(['maxWidth', 'layoutPositioning', 'layoutGrow', 'size', 'transform']);
    expect(node.relativeTransform).toEqual(snapshot.transform);
  });
});

describe('layout scope', () => {
  it('records the constrained boxes of the region, not in-flow children or instance sublayers', async () => {
    const t = [
      [1, 0, 0],
      [0, 1, 0],
    ];
    const al: Node = {
      id: 'AL',
      type: 'FRAME',
      layoutMode: 'HORIZONTAL',
      width: 10,
      height: 10,
      relativeTransform: t,
    };
    const inflow: Node = {
      id: 'IN',
      type: 'RECTANGLE',
      parent: al,
      layoutPositioning: 'AUTO',
      width: 1,
      height: 1,
      relativeTransform: t,
    };
    const absolute: Node = {
      id: 'ABS',
      type: 'RECTANGLE',
      parent: al,
      layoutPositioning: 'ABSOLUTE',
      width: 5,
      height: 5,
      relativeTransform: t,
    };
    const sublayer: Node = {
      id: 'I1;2',
      type: 'RECTANGLE',
      parent: al,
      layoutPositioning: 'ABSOLUTE',
      width: 5,
      height: 5,
      relativeTransform: t,
    };
    al.parent = { id: 'PAGE', type: 'PAGE' };
    al.findAll = () => [inflow, absolute, sublayer];
    const store = new Map<string, Node>([al, inflow, absolute, sublayer].map(n => [n.id, n]));

    const scope = await captureLayoutScope(ctxFor(store), ['IN']);

    expect(scope.map(s => s.id)).toEqual(['AL', 'ABS']);
  });

  it('walks a region once for ops that capture together, and records the same boxes', async () => {
    const t = [
      [1, 0, 0],
      [0, 1, 0],
    ];
    const box = { width: 5, height: 5, relativeTransform: t };
    const al: Node = { id: 'AL', type: 'FRAME', layoutMode: 'VERTICAL', ...box };
    al.parent = { id: 'PAGE', type: 'PAGE' };
    // Empty hugging rows: each is recorded only for the op that climbs through it.
    const row = (id: string): Node => ({
      id,
      type: 'FRAME',
      parent: al,
      layoutMode: 'HORIZONTAL',
      layoutSizingHorizontal: 'HUG',
      visible: true,
      children: [],
      ...box,
    });
    const rows = [row('R1'), row('R2')];
    const pinned: Node = {
      id: 'ABS',
      type: 'RECTANGLE',
      parent: al,
      layoutPositioning: 'ABSOLUTE',
      ...box,
    };
    let walked = 0;
    al.findAll = () => {
      walked += 1;
      return [...rows, pinned];
    };
    al.children = [...rows, pinned];
    const ctx = ctxFor(new Map<string, Node>([al, ...rows, pinned].map(n => [n.id, n])));

    const alone = [await captureLayoutScope(ctx, ['R1']), await captureLayoutScope(ctx, ['R2'])];
    expect(walked).toBe(2);
    const walks = new Map();
    const together = await Promise.all(
      ['R1', 'R2'].map(async id => captureLayoutScope(ctx, [id], walks)),
    );
    expect(walked).toBe(3);
    expect(together).toEqual(alone);
    expect(together.map(scope => scope.map(s => s.id))).toEqual([
      ['AL', 'R1', 'ABS'],
      ['AL', 'R2', 'ABS'],
    ]);
  });

  it('records a hugging frame the layout cannot size back, in the flow or not', async () => {
    const t = [
      [1, 0, 0],
      [0, 1, 0],
    ];
    const frame = (id: string, extra: Record<string, unknown>): Node => ({
      id,
      type: 'FRAME',
      layoutMode: 'HORIZONTAL',
      layoutPositioning: 'AUTO',
      layoutSizingHorizontal: 'HUG',
      layoutSizingVertical: 'FIXED',
      width: 50,
      height: 100,
      relativeTransform: t,
      children: [],
      ...extra,
    });
    const top: Node = { ...frame('TOP', {}), layoutSizingHorizontal: 'FIXED' };
    const hidden = { id: 'H', type: 'RECTANGLE', visible: false, layoutPositioning: 'AUTO' };
    const absolute = { id: 'A', type: 'RECTANGLE', visible: true, layoutPositioning: 'ABSOLUTE' };
    const shown = { id: 'S', type: 'RECTANGLE', visible: true, layoutPositioning: 'AUTO' };
    const filling = (along: string, extra: Record<string, unknown> = {}): Node => ({
      ...shown,
      [along]: 'FILL',
      ...extra,
    });
    const kids = [
      frame('EMPTY', { parent: top }),
      frame('HIDDEN', { parent: top, children: [hidden] }),
      frame('ABSONLY', { parent: top, children: [absolute] }),
      frame('FULL', { parent: top, children: [shown] }),
      frame('COLUMN', {
        parent: top,
        layoutSizingHorizontal: 'FIXED',
        layoutSizingVertical: 'HUG',
      }),
      frame('FIXED', { parent: top, layoutSizingHorizontal: 'FIXED' }),
      frame('PLAIN', { parent: top, layoutMode: 'NONE' }),
      frame('I1;3', { parent: top }),
      // A child that FILLs the axis the frame hugs along; then the cases that do not count.
      frame('ROWFILL', { parent: top, children: [filling('layoutSizingHorizontal')] }),
      frame('COLFILL', {
        parent: top,
        layoutMode: 'VERTICAL',
        layoutSizingHorizontal: 'FIXED',
        layoutSizingVertical: 'HUG',
        children: [filling('layoutSizingVertical')],
      }),
      frame('ACROSS', { parent: top, children: [filling('layoutSizingVertical')] }),
      frame('HUGACROSS', {
        parent: top,
        layoutSizingHorizontal: 'FIXED',
        layoutSizingVertical: 'HUG',
        children: [filling('layoutSizingHorizontal')],
      }),
      frame('COLHUGACROSS', {
        parent: top,
        layoutMode: 'VERTICAL',
        children: [filling('layoutSizingVertical')],
      }),
      frame('FILLLATER', {
        parent: top,
        children: [shown, filling('layoutSizingHorizontal')],
      }),
      frame('FILLHIDDEN', {
        parent: top,
        children: [filling('layoutSizingHorizontal', { visible: false }), shown],
      }),
      frame('FILLABS', {
        parent: top,
        children: [filling('layoutSizingHorizontal', { layoutPositioning: 'ABSOLUTE' }), shown],
      }),
      frame('GRIDFILL', {
        parent: top,
        layoutMode: 'GRID',
        children: [filling('layoutSizingHorizontal')],
      }),
    ];
    top.parent = { id: 'PAGE', type: 'PAGE' };
    top.findAll = () => kids;
    const store = new Map<string, Node>([top, ...kids].map(n => [n.id as string, n]));

    // Each frame is one an op reaches.
    const scope = await captureLayoutScope(
      ctxFor(store),
      kids.map(k => k.id as string),
    );

    expect(scope.map(s => s.id)).toEqual([
      'TOP',
      'EMPTY',
      'HIDDEN',
      'ABSONLY',
      'COLUMN',
      'ROWFILL',
      'COLFILL',
      'FILLLATER',
    ]);
  });

  it('reads whether a child is in the flow only until one is', () => {
    let reads = 0;
    const cell = (id: string) => ({
      id,
      type: 'RECTANGLE',
      layoutPositioning: 'AUTO',
      layoutSizingHorizontal: 'FIXED',
      get visible() {
        reads += 1;
        return true;
      },
    });
    const row = {
      id: 'ROW',
      type: 'FRAME',
      layoutMode: 'HORIZONTAL',
      layoutSizingHorizontal: 'HUG',
      layoutSizingVertical: 'FIXED',
      children: Array.from({ length: 25 }, (_, i) => cell(`C${i}`)),
    };

    expect(keepsLastSize(row as unknown as BaseNode)).toBe(false);
    expect(reads).toBe(1);
  });

  it('looks for a hugging frame that keeps its size only on the climb', async () => {
    const frame = (id: string, extra: Record<string, unknown>): Node => ({
      id,
      type: 'FRAME',
      layoutMode: 'HORIZONTAL',
      layoutPositioning: 'AUTO',
      layoutSizingHorizontal: 'HUG',
      layoutSizingVertical: 'FIXED',
      width: 50,
      height: 100,
      relativeTransform: [
        [1, 0, 0],
        [0, 1, 0],
      ],
      children: [],
      ...extra,
    });
    const top: Node = { ...frame('TOP', {}), layoutSizingHorizontal: 'FIXED' };
    const row = frame('ROW', { parent: top });
    const cell = { id: 'CELL', type: 'RECTANGLE', visible: true, layoutPositioning: 'AUTO' };
    const fill = { ...cell, id: 'FILL', parent: row, layoutSizingHorizontal: 'FILL' };
    Object.assign(cell, { parent: row });
    row.children = [fill, cell];
    // Off the climb: an empty hugging frame and a row that hugs around a FILL child.
    const away = frame('AWAY', { parent: top });
    const otherRow = frame('OTHER', { parent: top, children: [{ ...fill, id: 'FILL2' }] });
    top.parent = { id: 'PAGE', type: 'PAGE' };
    top.findAll = () => [row, fill, cell, away, otherRow];
    const store = new Map<string, Node>(
      [top, row, fill, cell, away, otherRow].map(n => [n.id as string, n]),
    );

    const scope = await captureLayoutScope(ctxFor(store), ['CELL']);

    expect(scope.map(s => s.id)).toEqual(['TOP', 'ROW']);
  });

  it('puts a drifted constrained box back and leaves an undrifted one alone', async () => {
    const writes: string[] = [];
    const box = (id: string): Node => ({
      id,
      type: 'RECTANGLE',
      parent: { layoutMode: 'NONE' },
      width: 100,
      height: 20,
      relativeTransform: [
        [1, 0, 50],
        [0, 1, 0],
      ],
      resizeWithoutConstraints(this: Node, w: number, h: number) {
        writes.push(`${id} size`);
        this.width = w;
        this.height = h;
      },
    });
    const drifted = box('D');
    const steady = box('S');
    const store = new Map<string, Node>([drifted, steady].map(n => [n.id, n]));
    const scope = [
      captureGeometry(drifted as unknown as SceneNode),
      captureGeometry(steady as unknown as SceneNode),
    ];
    drifted.width = 0.01; // squeezed past its margins by a constraint

    await restoreLayoutDrift(ctxFor(store), scope);

    expect(drifted.width).toBe(100);
    expect(writes).toEqual(['D size']);
  });
});

describe('restoreText on text set along a path', () => {
  const run = {
    start: 0,
    end: 5,
    fontName: { family: 'Inter', style: 'Regular' },
    hyperlink: null,
  };
  const fake = (type: 'TEXT' | 'TEXT_PATH', linkNow: unknown = null) => {
    const setRangeHyperlink = vi.fn<(...args: unknown[]) => void>();
    const setRangeFontName = vi.fn<(...args: unknown[]) => void>();
    const node = {
      id: 'P',
      type,
      characters: 'Round',
      fontName: { family: 'Inter', style: 'Regular' },
      width: 100,
      height: 100,
      boundVariables: {},
      // The runs as they read now: already what the snapshot holds.
      getStyledTextSegments: (fields: string[]) => [
        Object.fromEntries([
          ['start', 0],
          ['end', 5],
          ...fields.map(f => [
            f,
            f === 'hyperlink' ? linkNow : f in run ? (run as Record<string, unknown>)[f] : {},
          ]),
        ]),
      ],
      getRangeTextStyleId: () => '',
      getRangeFillStyleId: () => '',
      setRangeHyperlink,
      setRangeFontName,
      resizeWithoutConstraints: vi.fn<(w: number, h: number) => void>(),
    };
    const snapshot: TextSnapshot = {
      characters: 'Round',
      segments: [{ ...run, textStyleId: '', fillStyleId: '' }],
      node: {},
      empty: {},
      width: 100,
      height: 100,
      fonts: [],
      nodeBound: [],
      characters_binding: {},
      variables: {},
      unlinked: true,
    };
    const figmaCtx = {
      mixed: Symbol('mixed'),
      loadFontAsync: async () => {},
    } as unknown as typeof figma;
    return { node, snapshot, figmaCtx, setRangeHyperlink, setRangeFontName };
  };

  it('leaves a path’s runs alone where they already match — a write there becomes an override', async () => {
    const t = fake('TEXT_PATH');
    await restoreText(t.figmaCtx, t.node as unknown as TextPathNode, t.snapshot);
    expect(t.setRangeHyperlink).not.toHaveBeenCalled();
    expect(t.setRangeFontName).not.toHaveBeenCalled();
  });

  it('still writes every run back on TEXT, where that is the restore', async () => {
    const t = fake('TEXT');
    await restoreText(t.figmaCtx, t.node as unknown as TextNode, t.snapshot);
    expect(t.setRangeHyperlink).toHaveBeenCalledWith(0, 5, null);
    expect(t.setRangeFontName).toHaveBeenCalled();
  });

  it('writes "no link" over the whole text when the node read null before and reads mixed now', async () => {
    const t = fake('TEXT');
    Object.assign(t.node, { hyperlink: (t.figmaCtx as { mixed: symbol }).mixed });
    await restoreText(t.figmaCtx, t.node as unknown as TextNode, t.snapshot);
    expect(t.setRangeHyperlink).toHaveBeenLastCalledWith(0, 'Round'.length, null);
    expect(t.setRangeHyperlink).toHaveBeenCalledTimes(2);
  });

  it('leaves a mixed hyperlink alone when a run still holds a link, or the node was not unlinked', async () => {
    const linked = fake('TEXT', { type: 'URL', value: 'https://example.com' });
    Object.assign(linked.node, { hyperlink: (linked.figmaCtx as { mixed: symbol }).mixed });
    await restoreText(linked.figmaCtx, linked.node as unknown as TextNode, linked.snapshot);
    expect(linked.setRangeHyperlink).toHaveBeenCalledOnce();
    const before = fake('TEXT');
    Object.assign(before.node, { hyperlink: (before.figmaCtx as { mixed: symbol }).mixed });
    await restoreText(before.figmaCtx, before.node as unknown as TextNode, {
      ...before.snapshot,
      unlinked: false,
    });
    expect(before.setRangeHyperlink).toHaveBeenCalledOnce();
  });
});

describe('captureText over part of a text', () => {
  const PATTERN = [{ type: 'PATTERN' }];
  const SOLID = [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }];
  // Runs of 'aaaa\nbbbb\ncccc', each paragraph one run; `fills` gives the middle one its paints.
  const fake = (middle: unknown = SOLID) => {
    const runs = [
      { start: 0, end: 5, fills: SOLID },
      { start: 5, end: 10, fills: middle },
      { start: 10, end: 14, fills: SOLID },
    ];
    const reads: (readonly [number, number] | 'all')[] = [];
    const node = {
      id: 'T',
      type: 'TEXT',
      characters: 'aaaa\nbbbb\ncccc',
      fontName: { family: 'Inter', style: 'Regular' },
      width: 100,
      height: 40,
      boundVariables: {},
      getStyledTextSegments: (fields: string[], start?: number, end?: number) => {
        reads.push(start === undefined ? 'all' : [start, end!]);
        const from = start ?? 0;
        const to = end ?? 14;
        return runs
          .filter(r => r.end > from && r.start < to)
          .map(r =>
            Object.fromEntries([
              ...fields.map(f => [f, f === 'fills' ? r.fills : null]),
              ['start', Math.max(r.start, from)],
              ['end', Math.min(r.end, to)],
            ]),
          );
      },
    };
    const figmaCtx = {
      mixed: Symbol('mixed'),
      loadFontAsync: async () => {},
      variables: { getVariableByIdAsync: async (id: string) => ({ id }) },
    } as unknown as typeof figma;
    return { node: node as unknown as TextNode, figmaCtx, reads };
  };

  it('reads only the runs inside the spans, and records the spans', async () => {
    const t = fake();
    const snap = await captureText(t.figmaCtx, t.node, [{ start: 5, end: 10 }]);
    expect(t.reads).toEqual([[5, 10]]);
    expect(snap.segments.map(s => [s.start, s.end])).toEqual([[5, 10]]);
    expect(snap.spans).toEqual([{ start: 5, end: 10 }]);
    expect(snap.characters).toBe('aaaa\nbbbb\ncccc');
  });

  it('reads each span in order', async () => {
    const t = fake();
    const snap = await captureText(t.figmaCtx, t.node, [
      { start: 0, end: 5 },
      { start: 10, end: 14 },
    ]);
    expect(snap.segments.map(s => [s.start, s.end])).toEqual([
      [0, 5],
      [10, 14],
    ]);
  });

  it('records the whole text, as batch does, without spans', async () => {
    const t = fake();
    const snap = await captureText(t.figmaCtx, t.node);
    expect(t.reads).toEqual(['all']);
    expect(snap.segments).toHaveLength(3);
    expect(snap).not.toHaveProperty('spans');
  });

  it('records the whole text when a span holds a pattern fill, which goes back node-wide', async () => {
    const t = fake(PATTERN);
    const snap = await captureText(t.figmaCtx, t.node, [{ start: 5, end: 10 }]);
    expect(t.reads).toEqual([[5, 10], 'all']);
    expect(snap.segments).toHaveLength(3);
    expect(snap).not.toHaveProperty('spans');
  });

  it('compares OpenType features over the spans alone on restore', async () => {
    const t = fake();
    const snap = await captureText(t.figmaCtx, t.node, [{ start: 5, end: 10 }]);
    const node = Object.assign(t.node, {
      getRangeTextStyleId: () => null,
      getRangeFillStyleId: () => null,
      setRangeFills: vi.fn<(...a: unknown[]) => void>(),
    });
    t.reads.length = 0;
    const note = await restoreText(t.figmaCtx, node, snap);
    expect(note).toBeUndefined();
    expect(t.reads).toEqual([[5, 10]]);
    expect(node.setRangeFills).toHaveBeenCalledExactlyOnceWith(5, 10, SOLID);
  });

  it('compares every span, not only the first', async () => {
    const t = fake();
    const spans = [
      { start: 0, end: 5 },
      { start: 10, end: 14 },
    ];
    const snap = await captureText(t.figmaCtx, t.node, spans);
    const node = Object.assign(t.node, {
      getRangeTextStyleId: () => null,
      getRangeFillStyleId: () => null,
      setRangeFills: vi.fn<(...a: unknown[]) => void>(),
    });
    t.reads.length = 0;
    expect(await restoreText(t.figmaCtx, node, snap)).toBeUndefined();
    expect(t.reads).toEqual([
      [0, 5],
      [10, 14],
    ]);
  });
});
