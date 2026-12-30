import { readFileSync } from 'node:fs';

import type { BatchResult } from '@figwright/shared';
import { describe, expect, it, vi } from 'vitest';

import type { SandboxHandlers } from '../../src/dispatcher.js';
import { snapshotDocumentation } from '../../src/documentation.js';
import { readTracks, resetGridTrackReadsForTests } from '../../src/grid-tracks.js';
import { createAddComponentPropertyHandler } from '../../src/handlers/add-component-property.js';
import { createAddVariableModeHandler } from '../../src/handlers/add-variable-mode.js';
import {
  createCreateAnnotationCategoryHandler,
  createUpdateAnnotationCategoryHandler,
} from '../../src/handlers/annotation-categories.js';
import { createApplyAnimationStyleHandler } from '../../src/handlers/apply-animation-style.js';
import { createApplyManualKeyframeTrackHandler } from '../../src/handlers/apply-manual-keyframe-track.js';
import { createBatchRenameNodesHandler } from '../../src/handlers/batch-rename-nodes.js';
import { SEGMENT_FIELDS, TEXT_RESTORED_FIELDS } from '../../src/handlers/batch-snapshot.js';
import { createBatchHandler } from '../../src/handlers/batch.js';
import { createBindVariableToNodeHandler } from '../../src/handlers/bind-variable-to-node.js';
import { createCloneNodeHandler } from '../../src/handlers/clone-node.js';
import { createCombineAsVariantsHandler } from '../../src/handlers/combine-as-variants.js';
import { createSetComplexStrokeHandler } from '../../src/handlers/complex-stroke.js';
import { createCreateComponentHandler } from '../../src/handlers/create-component.js';
import { createCreateFrameHandler } from '../../src/handlers/create-frame.js';
import { createCreatePaintStyleHandler } from '../../src/handlers/create-paint-style.js';
import { createDeleteNodesHandler } from '../../src/handlers/delete-nodes.js';
import { createEditComponentPropertyHandler } from '../../src/handlers/edit-component-property.js';
import { createFlipNodesHandler } from '../../src/handlers/flip-nodes.js';
import { createGroupNodesHandler } from '../../src/handlers/group-nodes.js';
import {
  createAddMeasurementHandler,
  createUpdateMeasurementHandler,
} from '../../src/handlers/measurements.js';
import { createMoveNodesHandler } from '../../src/handlers/move-nodes.js';
import { createNavigateToPageHandler } from '../../src/handlers/navigate-to-page.js';
import { createRemoveReactionsHandler } from '../../src/handlers/remove-reactions.js';
import { createRenameNodeHandler } from '../../src/handlers/rename-node.js';
import { createRenameVariableHandler } from '../../src/handlers/rename-variable.js';
import { createReorderNodesHandler } from '../../src/handlers/reorder-nodes.js';
import { createReparentNodesHandler } from '../../src/handlers/reparent-nodes.js';
import { createRepeatNodesHandler, createSetRepeatHandler } from '../../src/handlers/repeat.js';
import { createSetAnnotationsHandler } from '../../src/handlers/set-annotations.js';
import { createSetAutoLayoutHandler } from '../../src/handlers/set-auto-layout.js';
import { createSetComponentDocumentationHandler } from '../../src/handlers/set-component-documentation.js';
import { createSetCornerRadiusHandler } from '../../src/handlers/set-corner-radius.js';
import { createSetFillsHandler } from '../../src/handlers/set-fills.js';
import { createSetInstancePropertiesHandler } from '../../src/handlers/set-instance-properties.js';
import { createSetLayoutPropsHandler } from '../../src/handlers/set-layout-props.js';
import { createSetOpacityHandler } from '../../src/handlers/set-opacity.js';
import { createSetPositionHandler } from '../../src/handlers/set-position.js';
import { createSetReactionsHandler } from '../../src/handlers/set-reactions.js';
import { createSetStrokesHandler } from '../../src/handlers/set-strokes.js';
import { createSetTextPropertiesHandler } from '../../src/handlers/set-text-properties.js';
import { createSetTextRangeHandler } from '../../src/handlers/set-text-range.js';
import { createSetTextHandler } from '../../src/handlers/set-text.js';
import { createSetTimelineDurationHandler } from '../../src/handlers/set-timeline-duration.js';
import { createSetTransform3dHandler } from '../../src/handlers/set-transform-3d.js';
import { createSetVariableCodeSyntaxHandler } from '../../src/handlers/set-variable-code-syntax.js';
import { createSetVariableValueHandler } from '../../src/handlers/set-variable-value.js';
import { createSetVisibleHandler } from '../../src/handlers/set-visible.js';
import { createSwapComponentHandler } from '../../src/handlers/swap-component.js';
import { createSetTextPathHandler } from '../../src/handlers/text-path.js';
import { createUpdateFlowsHandler } from '../../src/handlers/update-flows.js';
import { createUpdateGridStyleHandler } from '../../src/handlers/update-grid-style.js';
import { createUpdatePaintStyleHandler } from '../../src/handlers/update-paint-style.js';
import { createUpdateTextStyleHandler } from '../../src/handlers/update-text-style.js';
import { createUpdateVariableCollectionHandler } from '../../src/handlers/update-variable-collection.js';
import { createUpdateVariableHandler } from '../../src/handlers/update-variable.js';
import {
  createCreateVectorHandler,
  createOutlineStrokeHandler,
  createSetVectorHandler,
} from '../../src/handlers/vector.js';
import { createIdempotencyCache, idempotent } from '../../src/idempotency.js';
import { annotatedNode } from '../annotations-fake.js';
import { fakeDocumented } from '../documentation-fake.js';
import { measuredPages } from '../measurements-fake.js';
import { makeFlowsFigma } from './flows-fake.js';

/** A mutable node store backing a fake figma whose getNodeByIdAsync / createFrame share one map. */
const MIXED = Symbol('mixed');

const makeFigma = (initial: Record<string, Record<string, unknown>>) => {
  const store = new Map<string, Record<string, unknown>>(Object.entries(initial));
  let seq = 100;
  const currentPage = { appendChild: vi.fn<(n: unknown) => void>() };
  const loadFontAsync = vi.fn<(font: unknown) => Promise<void>>(async () => {});
  const figmaCtx = {
    mixed: MIXED,
    root: { children: [] },
    currentPage,
    loadFontAsync,
    variables: { getVariableByIdAsync: async (id: string) => ({ id }) },
    getNodeByIdAsync: async (id: string) => store.get(id) ?? null,
    createFrame: () => {
      const id = `9:${(seq += 1)}`;
      const node: Record<string, unknown> = {
        id,
        name: 'Frame',
        type: 'FRAME',
        x: 0,
        y: 0,
        resize: vi.fn<(w: number, h: number) => void>(),
        remove: vi.fn<() => void>(() => {
          store.delete(id);
        }),
      };
      store.set(id, node);
      return node;
    },
  } as unknown as typeof figma;
  return { figmaCtx, store, loadFontAsync };
};

const realWrites = (figmaCtx: typeof figma): SandboxHandlers => ({
  rename_node: createRenameNodeHandler(figmaCtx),
  set_opacity: createSetOpacityHandler(figmaCtx),
  set_fills: createSetFillsHandler(figmaCtx),
  set_strokes: createSetStrokesHandler(figmaCtx),
  set_corner_radius: createSetCornerRadiusHandler(figmaCtx),
  set_text_properties: createSetTextPropertiesHandler(figmaCtx),
  move_nodes: createMoveNodesHandler(figmaCtx),
  set_position: createSetPositionHandler(figmaCtx),
  reparent_nodes: createReparentNodesHandler(figmaCtx),
  create_frame: createCreateFrameHandler(figmaCtx),
  create_component: createCreateComponentHandler(figmaCtx),
  delete_nodes: createDeleteNodesHandler(figmaCtx),
});

const SOLID = (r: number): unknown => ({ type: 'SOLID', color: { r, g: 0, b: 0 } });

type Fn = (...args: never[]) => unknown;
type Run = Record<string, unknown>;

const RUN_DEFAULTS: Run = {
  fontName: { family: 'Inter', style: 'Regular' },
  fontSize: 12,
  textCase: 'ORIGINAL',
  textDecoration: 'NONE',
  textDecorationStyle: null,
  textDecorationOffset: null,
  textDecorationThickness: null,
  textDecorationColor: null,
  textDecorationSkipInk: null,
  lineHeight: { unit: 'AUTO' },
  letterSpacing: { unit: 'PIXELS', value: 0 },
  fills: [SOLID(0)],
  listOptions: { type: 'NONE' },
  listSpacing: 0,
  indentation: 0,
  paragraphIndent: 0,
  paragraphSpacing: 0,
  textWrapStyle: 'AUTO',
  hyperlink: null,
  textStyleId: '',
  fillStyleId: '',
  boundVariables: {},
  openTypeFeatures: {},
};

/** The run fields a text style supplies — a raw write to one detaches the run's style (measured). */
const TEXT_STYLED = new Set([
  'fontName',
  'fontSize',
  'textCase',
  'textDecoration',
  'lineHeight',
  'letterSpacing',
  'paragraphIndent',
  'paragraphSpacing',
]);
const NO_RAW_SETTER = new Set(['textStyleId', 'fillStyleId', 'boundVariables', 'openTypeFeatures']);
const capital = (s: string): string => s[0]!.toUpperCase() + s.slice(1);

/**
 * A TEXT node that behaves like Figma's wherever the text inverse depends on it — each rule was
 * measured against a live file: rewriting `characters` gives every run the first run's style, while
 * insertCharacters / deleteCharacters leave the other runs alone (both drop a `characters`
 * binding); a raw run write detaches the run's text style (or fill style) and drops the binding on
 * that field; a node-level getter reads figma.mixed when the runs differ; resizing turns
 * auto-resize off.
 */
const fakeText = (id: string, characters: string, base: Run = {}): Record<string, unknown> => {
  let chars = characters;
  let runs: Run[] = [...chars].map(() => Object.assign({}, RUN_DEFAULTS, base));
  const writeRun = (s: number, e: number, field: string, value: unknown): void => {
    for (let i = s; i < e; i += 1) {
      const run: Run = { ...runs[i]!, [field]: value };
      if (TEXT_STYLED.has(field)) run.textStyleId = '';
      if (field === 'fills') run.fillStyleId = '';
      const bound = { ...(run.boundVariables as Run) };
      delete bound[field];
      run.boundVariables = bound;
      runs[i] = run;
    }
  };
  const uniform = (field: string): unknown => {
    if (runs.length === 0) return { ...RUN_DEFAULTS, ...base }[field];
    const first = JSON.stringify(runs[0]![field]);
    return runs.every(r => JSON.stringify(r[field]) === first) ? runs[0]![field] : MIXED;
  };
  let nodeBound: Run = {};
  const node: Record<string, unknown> = {
    id,
    type: 'TEXT',
    parent: null,
    width: 100,
    height: 20,
    textAutoResize: 'WIDTH_AND_HEIGHT',
    textTruncation: 'DISABLED',
    maxLines: null,
    textAlignHorizontal: 'LEFT',
    textAlignVertical: 'TOP',
    leadingTrim: 'NONE',
    hangingPunctuation: false,
    hangingList: false,
    getRangeAllFontNames: (s: number, e: number) => {
      const seen = new Map<string, unknown>();
      for (const r of runs.slice(s, e)) seen.set(JSON.stringify(r.fontName), r.fontName);
      return [...seen.values()];
    },
    getStyledTextSegments: (fields: string[]) => {
      const out: Run[] = [];
      runs.forEach((run, i) => {
        const pick = Object.fromEntries(fields.map(f => [f, run[f]]));
        const last = out.at(-1);
        if (
          last !== undefined &&
          JSON.stringify(fields.map(f => last[f])) === JSON.stringify(fields.map(f => pick[f]))
        ) {
          last.end = i + 1;
          last.characters = chars.slice(last.start as number, i + 1);
        } else {
          out.push({ characters: chars[i], start: i, end: i + 1, ...pick });
        }
      });
      return out;
    },
    resizeWithoutConstraints: (w: number, h: number) => {
      node.width = w;
      node.height = h;
      node.textAutoResize = 'NONE';
    },
    resize: (w: number, h: number) => {
      node.width = w;
      node.height = h;
      node.textAutoResize = 'NONE';
    },
    getRangeTextStyleId: (s: number, e: number) => {
      const ids = new Set(runs.slice(s, e).map(r => r.textStyleId));
      return ids.size === 1 ? [...ids][0] : MIXED;
    },
    getRangeFillStyleId: (s: number, e: number) => {
      const ids = new Set(runs.slice(s, e).map(r => r.fillStyleId));
      return ids.size === 1 ? [...ids][0] : MIXED;
    },
    getRangeBoundVariable: (s: number, e: number, field: string) => {
      const ids = new Set(
        runs
          .slice(s, e)
          .map(r => JSON.stringify((r.boundVariables as Run | undefined)?.[field] ?? null)),
      );
      return ids.size === 1 ? (JSON.parse([...ids][0]!) as unknown) : MIXED;
    },
    setRangeTextStyleIdAsync: async (s: number, e: number, styleId: string) => {
      for (let i = s; i < e; i += 1) runs[i] = { ...runs[i]!, textStyleId: styleId };
    },
    setRangeFillStyleIdAsync: async (s: number, e: number, styleId: string) => {
      for (let i = s; i < e; i += 1) runs[i] = { ...runs[i]!, fillStyleId: styleId };
    },
    setRangeBoundVariable: (
      s: number,
      e: number,
      field: string,
      variable: { id: string } | null,
    ) => {
      for (let i = s; i < e; i += 1) {
        const bound = { ...(runs[i]!.boundVariables as Run) };
        if (variable === null) delete bound[field];
        else bound[field] = { type: 'VARIABLE_ALIAS', id: variable.id };
        runs[i] = { ...runs[i]!, boundVariables: bound };
      }
    },
  };
  /**
   * A node-level binding: drives every run, and is recorded on the node apart from them — a run's
   * raw write drops the run's binding but leaves the node's record (measured).
   */
  node.setBoundVariable = (field: string, variable: { id: string } | null) => {
    if (variable === null) {
      const { [field]: _gone, ...rest } = nodeBound;
      nodeBound = rest;
      for (let i = 0; i < runs.length; i += 1) {
        const bound = { ...(runs[i]!.boundVariables as Run) };
        delete bound[field];
        runs[i] = { ...runs[i]!, boundVariables: bound };
      }
      return;
    }
    // `characters` is a node field — one alias, driving no run. Typography is per run, and the node
    // lists it as an array (the typings' VariableBindableTextField shape).
    if (field === 'characters') {
      nodeBound = { ...nodeBound, characters: { type: 'VARIABLE_ALIAS', id: variable.id } };
      return;
    }
    nodeBound = { ...nodeBound, [field]: [{ type: 'VARIABLE_ALIAS', id: variable.id }] };
    for (let i = 0; i < runs.length; i += 1) {
      const bound = {
        ...(runs[i]!.boundVariables as Run),
        [field]: { type: 'VARIABLE_ALIAS', id: variable.id },
      };
      runs[i] = { ...runs[i]!, boundVariables: bound };
    }
  };
  /** Test hook: write one run field directly — for a field Figma offers no setter for. */
  node.patchRun = (i: number, patch: Run) => {
    runs[i] = { ...runs[i]!, ...patch };
  };
  Object.defineProperty(node, 'characters', {
    enumerable: true,
    get: () => chars,
    set: (value: string) => {
      const { characters: _dropped, ...rest } = nodeBound; // a raw write drops the binding
      nodeBound = rest;
      const first = runs[0] ?? { ...RUN_DEFAULTS, ...base };
      chars = value;
      runs = [...value].map(() => Object.assign({}, first));
    },
  });
  // In-place edits keep every other run's style, but drop a `characters` binding just as
  // assignment does (both measured).
  node.insertCharacters = (start: number, inserted: string, useStyle = 'BEFORE') => {
    const { characters: _dropped, ...rest } = nodeBound;
    nodeBound = rest;
    const from = useStyle === 'BEFORE' ? start - 1 : start;
    const style = runs[from] ?? runs[start] ?? runs[start - 1] ?? { ...RUN_DEFAULTS, ...base };
    chars = chars.slice(0, start) + inserted + chars.slice(start);
    runs.splice(start, 0, ...[...inserted].map(() => Object.assign({}, style)));
  };
  node.deleteCharacters = (start: number, end: number) => {
    const { characters: _dropped, ...rest } = nodeBound;
    nodeBound = rest;
    chars = chars.slice(0, start) + chars.slice(end);
    runs.splice(start, end - start);
  };
  Object.defineProperty(node, 'boundVariables', { enumerable: true, get: () => nodeBound });
  for (const field of Object.keys(RUN_DEFAULTS).filter(f => f !== 'boundVariables')) {
    if (!NO_RAW_SETTER.has(field)) {
      node[`setRange${capital(field)}`] = (s: number, e: number, v: unknown) =>
        writeRun(s, e, field, v);
    }
    Object.defineProperty(node, field, {
      enumerable: true,
      configurable: true,
      get: () => uniform(field),
      set: (value: unknown) => {
        writeRun(0, chars.length, field, value);
      },
    });
  }
  return node;
};

const segmentsOf = (text: Record<string, unknown>): unknown =>
  (text.getStyledTextSegments as (f: string[]) => unknown)([...SEGMENT_FIELDS]);

const INTER_BOLD = { family: 'Inter', style: 'Bold' };
const FAIL = { tool: 'set_fills', params: { nodeId: 'F', fills: [{ type: 'GRADIENT_LINEAR' }] } };

describe('batch handler', () => {
  it('applies ops in order and returns one result per op', async () => {
    const { figmaCtx, store } = makeFigma({
      '1:1': { id: '1:1', name: 'A', opacity: 1 },
      '1:2': { id: '1:2', name: 'B', x: 10, y: 20 },
    });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    const result = (await handler({
      ops: [
        { tool: 'rename_node', params: { nodeId: '1:1', name: 'renamed' } },
        { tool: 'set_opacity', params: { nodeId: '1:1', opacity: 0.5 } },
        { tool: 'move_nodes', params: { nodeIds: ['1:2'], dx: 5, dy: -5 } },
      ],
    })) as BatchResult;

    expect(result.ok).toBe(true);
    expect(result.results).toHaveLength(3);
    expect(store.get('1:1')).toMatchObject({ name: 'renamed', opacity: 0.5 });
    expect(store.get('1:2')).toMatchObject({ x: 15, y: 15 });
  });

  it('rejects a non-invertible op at validate time without mutating anything', async () => {
    const { figmaCtx, store } = makeFigma({ '1:1': { id: '1:1', name: 'A' } });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'rename_node', params: { nodeId: '1:1', name: 'renamed' } },
          { tool: 'delete_nodes', params: { nodeIds: ['1:1'] } },
        ],
      }),
    ).rejects.toThrow(/not batchable/);
    expect(store.get('1:1')).toMatchObject({ name: 'A' }); // untouched
  });

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])(
    'rejects the inherited property name %s as an op tool at validate time, mutating nothing',
    async tool => {
      // The op table is a plain object: indexed by a name it does not own, it reaches
      // Object.prototype, which is neither undefined nor an inverse.
      const { figmaCtx, store } = makeFigma({ '1:1': { id: '1:1', name: 'A' } });
      const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

      await expect(
        handler({
          ops: [
            { tool: 'rename_node', params: { nodeId: '1:1', name: 'renamed' } },
            { tool, params: {} },
          ],
        }),
      ).rejects.toThrow(
        `batch: op '${tool}' (index 1) is not batchable — only write tools can be batched`,
      );
      expect(store.get('1:1')).toMatchObject({ name: 'A' }); // first op never applied
    },
  );

  it('rejects create_component with fromNodeId (no faithful inverse) at validate time', async () => {
    const { figmaCtx, store } = makeFigma({ '1:1': { id: '1:1', type: 'FRAME', name: 'A' } });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'rename_node', params: { nodeId: '1:1', name: 'renamed' } },
          { tool: 'create_component', params: { fromNodeId: '1:1' } },
        ],
      }),
    ).rejects.toThrow(/fromNodeId is not batchable.*outside the batch.*create the component empty/);
    expect(store.get('1:1')).toMatchObject({ name: 'A' }); // first op never applied
  });

  it('walks the list its ops share once, however many there are', async () => {
    const box = {
      width: 10,
      height: 10,
      relativeTransform: [
        [1, 0, 0],
        [0, 1, 0],
      ],
    };
    const list: Record<string, unknown> = {
      id: 'L',
      type: 'FRAME',
      layoutMode: 'VERTICAL',
      parent: { id: 'P', type: 'PAGE' },
      ...box,
    };
    const row = (id: string) => ({
      id,
      type: 'RECTANGLE',
      parent: list,
      resize: () => undefined,
      ...box,
    });
    const rows = [row('1:1'), row('1:2'), row('1:3')];
    const findAll = vi.fn<() => unknown[]>(() => rows);
    Object.assign(list, { children: rows, findAll });
    const { figmaCtx } = makeFigma(Object.fromEntries([list, ...rows].map(n => [n.id, n])));
    const handler = createBatchHandler(figmaCtx, { resize_nodes: async () => ({ ok: true }) });

    await handler({
      ops: rows.map(({ id }) => ({
        tool: 'resize_nodes',
        params: { nodeIds: [id], width: 20, height: 20 },
      })),
    });
    expect(findAll).toHaveBeenCalledTimes(1);
  });

  it('aborts in the capture phase (bad node id) before any op is applied', async () => {
    const { figmaCtx, store } = makeFigma({ '1:1': { id: '1:1', name: 'A' } });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'rename_node', params: { nodeId: '1:1', name: 'renamed' } },
          { tool: 'rename_node', params: { nodeId: 'missing', name: 'x' } },
        ],
      }),
    ).rejects.toThrow(/op 1 \(rename_node\) failed, nothing was applied: .*node missing not found/);
    expect(store.get('1:1')).toMatchObject({ name: 'A' }); // first op never applied
  });

  it('rolls back already-applied mutations when a later op fails mid-apply', async () => {
    const { figmaCtx, store } = makeFigma({
      '1:1': { id: '1:1', name: 'A', opacity: 1 },
      '1:2': { id: '1:2', name: 'B', fills: [] },
    });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'rename_node', params: { nodeId: '1:1', name: 'renamed' } },
          { tool: 'set_opacity', params: { nodeId: '1:1', opacity: 0.3 } },
          // GRADIENT is rejected by set_fills at apply time → triggers rollback of the two above.
          { tool: 'set_fills', params: { nodeId: '1:2', fills: [{ type: 'GRADIENT_LINEAR' }] } },
        ],
      }),
    ).rejects.toThrow(/op 2 \(set_fills\) failed, rolled back 2/);

    expect(store.get('1:1')).toMatchObject({ name: 'A', opacity: 1 }); // both restored
  });

  it('rolls back a create by removing the node it produced', async () => {
    const { figmaCtx, store } = makeFigma({ '1:2': { id: '1:2', fills: [] } });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'create_frame', params: { name: 'New' } },
          { tool: 'set_fills', params: { nodeId: '1:2', fills: [{ type: 'GRADIENT_LINEAR' }] } },
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    // The frame created by op 0 was the only 9:x node; rollback removed it.
    const created = [...store.keys()].filter(k => k.startsWith('9:'));
    expect(created).toHaveLength(0);
  });

  it('restores the previous x/y on rollback of a set_position op', async () => {
    // set_position writes absolute coordinates, so its undo has to restore both axes even when the
    // op only set one of them — a node placed by x alone must not keep the new x on rollback.
    const { figmaCtx, store } = makeFigma({
      '1:1': { id: '1:1', x: 10, y: 20 },
      '1:2': { id: '1:2', fills: [] },
    });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'set_position', params: { nodeId: '1:1', x: 400 } },
          { tool: 'set_fills', params: { nodeId: '1:2', fills: [{ type: 'GRADIENT_LINEAR' }] } },
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(store.get('1:1')).toMatchObject({ x: 10, y: 20 });
  });

  it('rolls back when the set_position op is itself the one that fails', async () => {
    // Its refusal of an in-flow auto-layout child is the one failure capture cannot pre-empt — that
    // phase only proves the node has an x — so it lands mid-apply and the earlier op has to come
    // back. The other direction (set_position applied, a later op failing) is covered above.
    const { figmaCtx, store } = makeFigma({
      '1:1': { id: '1:1', name: 'A' },
      '1:2': {
        id: '1:2',
        x: 0,
        y: 0,
        layoutPositioning: 'AUTO',
        parent: { layoutMode: 'VERTICAL' },
      },
    });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'rename_node', params: { nodeId: '1:1', name: 'renamed' } },
          { tool: 'set_position', params: { nodeId: '1:2', x: 400 } },
        ],
      }),
    ).rejects.toThrow(/op 1 \(set_position\) failed, rolled back 1/);

    expect(store.get('1:1')).toMatchObject({ name: 'A' }); // rename undone
    expect(store.get('1:2')).toMatchObject({ x: 0, y: 0 }); // never moved
  });

  it('applies a set_position op alongside other writes', async () => {
    const { figmaCtx, store } = makeFigma({ '1:1': { id: '1:1', name: 'A', x: 0, y: 0 } });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    const result = (await handler({
      ops: [
        { tool: 'set_position', params: { nodeId: '1:1', x: 120, y: 40 } },
        { tool: 'rename_node', params: { nodeId: '1:1', name: 'placed' } },
      ],
    })) as BatchResult;

    expect(result.results).toHaveLength(2);
    expect(store.get('1:1')).toMatchObject({ x: 120, y: 40, name: 'placed' });
  });

  it('restores a fill on rollback', async () => {
    const { figmaCtx, store } = makeFigma({
      '1:1': { id: '1:1', fills: [SOLID(0.2)] },
      '1:2': { id: '1:2', fills: [] },
    });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'set_fills', params: { nodeId: '1:1', fills: [SOLID(0.9)] } },
          { tool: 'set_fills', params: { nodeId: '1:2', fills: [{ type: 'GRADIENT_LINEAR' }] } },
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(store.get('1:1')!.fills).toEqual([SOLID(0.2)]); // original fill restored
  });

  it('reports undo failures instead of claiming a clean rollback', async () => {
    // op 0 creates a frame whose remove() throws → its rollback fails; op 1 throws to trigger rollback.
    const store = new Map<string, Record<string, unknown>>([['1:2', { id: '1:2', fills: [] }]]);
    const figmaCtx = {
      root: { children: [] },
      currentPage: { appendChild: vi.fn<(n: unknown) => void>() },
      getNodeByIdAsync: async (id: string) => store.get(id) ?? null,
      createFrame: () => {
        const node = {
          id: '9:1',
          name: 'F',
          type: 'FRAME',
          resize: vi.fn<(w: number, h: number) => void>(),
          remove: () => {
            throw new Error('cannot remove');
          },
        };
        store.set('9:1', node);
        return node;
      },
    } as unknown as typeof figma;
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'create_frame', params: {} },
          { tool: 'set_fills', params: { nodeId: '1:2', fills: [{ type: 'GRADIENT_LINEAR' }] } },
        ],
      }),
    ).rejects.toThrow(/undo\(s\) FAILED.*cannot remove.*partially changed/);
  });

  it('restores per-corner radii on rollback when cornerRadius reads mixed', async () => {
    // Corners differ → the uniform cornerRadius getter is figma.mixed (a symbol the undo must
    // skip); the per-corner snapshot is what actually restores the node.
    const { figmaCtx, store } = makeFigma({
      '1:1': {
        id: '1:1',
        cornerRadius: Symbol('mixed'),
        topLeftRadius: 8,
        topRightRadius: 0,
        bottomRightRadius: 4,
        bottomLeftRadius: 0,
      },
      '1:2': { id: '1:2', fills: [] },
    });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'set_corner_radius', params: { nodeId: '1:1', radius: 12 } },
          { tool: 'set_fills', params: { nodeId: '1:2', fills: [{ type: 'GRADIENT_LINEAR' }] } },
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(store.get('1:1')).toMatchObject({
      topLeftRadius: 8,
      topRightRadius: 0,
      bottomRightRadius: 4,
      bottomLeftRadius: 0,
    });
  });

  it('restores strokeAlign / dashPattern / per-side weights on rollback', async () => {
    const { figmaCtx, store } = makeFigma({
      '1:1': {
        id: '1:1',
        strokes: [SOLID(0.2)],
        strokeWeight: Symbol('mixed'), // per-side weights differ
        strokeAlign: 'INSIDE',
        dashPattern: [4, 2],
        strokeTopWeight: 1,
        strokeRightWeight: 0,
        strokeBottomWeight: 2,
        strokeLeftWeight: 0,
      },
      '1:2': { id: '1:2', fills: [] },
    });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          {
            tool: 'set_strokes',
            params: {
              nodeId: '1:1',
              strokes: [SOLID(0.9)],
              strokeWeight: 3,
              strokeAlign: 'CENTER',
              dashPattern: [],
            },
          },
          { tool: 'set_fills', params: { nodeId: '1:2', fills: [{ type: 'GRADIENT_LINEAR' }] } },
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(store.get('1:1')).toMatchObject({
      strokes: [SOLID(0.2)],
      strokeAlign: 'INSIDE',
      dashPattern: [4, 2],
      strokeTopWeight: 1,
      strokeRightWeight: 0,
      strokeBottomWeight: 2,
      strokeLeftWeight: 0,
    });
  });

  it('restores every run of a text node on set_text_properties rollback, reloading its fonts', async () => {
    const text = fakeText('1:1', 'Hello World');
    (text.setRangeFontName as Fn as (s: number, e: number, v: unknown) => void)(6, 11, INTER_BOLD);
    (text.setRangeFontSize as Fn as (s: number, e: number, v: unknown) => void)(6, 11, 24);
    const before = segmentsOf(text);
    const { figmaCtx, store, loadFontAsync } = makeFigma({ F: { id: 'F', fills: [] } });
    store.set('1:1', text);
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          {
            tool: 'set_text_properties',
            params: {
              nodeId: '1:1',
              fontName: { family: 'Arial', style: 'Bold' },
              fontSize: 30,
              textCase: 'UPPER',
              textAutoResize: 'HEIGHT',
            },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(segmentsOf(text)).toEqual(before); // both runs, not a node-level flattening
    expect(text.textAutoResize).toBe('WIDTH_AND_HEIGHT');
    // A captured face — the bold run's — is loaded again before its runs are written back.
    expect(loadFontAsync).toHaveBeenCalledWith(INTER_BOLD);
  });

  it('puts a text box back — size, auto-resize and line clamp — after a box write', async () => {
    const text = fakeText('1:1', 'Hello World');
    Object.assign(text, { textAutoResize: 'HEIGHT', textTruncation: 'ENDING', maxLines: 2 });
    const { figmaCtx, store } = makeFigma({ F: { id: 'F', fills: [] } });
    store.set('1:1', text);
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          {
            tool: 'set_text_properties',
            params: { nodeId: '1:1', width: 300, height: 90, maxLines: null },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(text).toMatchObject({
      width: 100,
      textAutoResize: 'HEIGHT',
      textTruncation: 'ENDING',
      maxLines: 2,
    });
  });

  it('puts back the FILL a width write turned FIXED', async () => {
    // A width goes through resize(), which turns a FILL axis FIXED (measured); the text snapshot
    // alone held no sizing, so the rollback left the text FIXED.
    // In a vertical auto layout the horizontal sizing is read off the layoutAlign primitive.
    const text = fakeText('1:1', 'Hello World');
    Object.assign(text, {
      textAutoResize: 'HEIGHT',
      layoutAlign: 'STRETCH',
      resize: (w: number, h: number) => {
        Object.assign(text, {
          width: w,
          height: h,
          textAutoResize: 'NONE',
          layoutAlign: 'INHERIT',
        });
      },
    });
    Object.defineProperty(text, 'layoutSizingHorizontal', {
      get: () => (text.layoutAlign === 'STRETCH' ? 'FILL' : 'FIXED'),
    });
    const { figmaCtx, store } = makeFigma({ F: { id: 'F', fills: [] } });
    store.set('1:1', text);
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [{ tool: 'set_text_properties', params: { nodeId: '1:1', width: 90 } }, FAIL],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(text).toMatchObject({ layoutSizingHorizontal: 'FILL', layoutAlign: 'STRETCH' });
  });

  it('runs a box change inside an instance, and says what its rollback could not resize back', async () => {
    // Auto height needs no resize, but fixing the box again at its old height does — and the
    // instance ignores resize() (measured). The op still runs, as it does outside a batch; the
    // rollback puts the mode back and names the size it could not.
    const text = fakeText('I9:9;1:1', 'Hello World');
    let mode = 'NONE';
    Object.assign(text, {
      parent: {
        type: 'INSTANCE',
        id: '9:9',
        name: 'Card',
        parent: null,
        removed: false,
        overrides: [],
        componentProperties: {},
        findAllWithCriteria: () => [],
      },
      resize: () => {},
      resizeWithoutConstraints: () => {},
    });
    Object.defineProperty(text, 'textAutoResize', {
      get: () => mode,
      set: (value: string) => {
        mode = value;
        if (value === 'HEIGHT') text.height = 40; // re-fitted to its text
      },
    });
    const { figmaCtx, store } = makeFigma({ F: { id: 'F', fills: [] } });
    store.set('I9:9;1:1', text);
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'set_text_properties', params: { nodeId: 'I9:9;1:1', textAutoResize: 'HEIGHT' } },
          FAIL,
        ],
      }),
    ).rejects.toThrow(
      /rolled back 1 applied op\(s\) \(restored with residue: op 0 \(set_text_properties\): text I9:9;1:1 is back at 100 × 40, not the 100 × 20 it had/,
    );
    expect(mode).toBe('NONE');
  });

  /**
   * A FigJam sticky whose words live in a sublayer shaped as measured: every run field and range
   * setter of a TEXT node, but no type, no box (width / height / auto-resize, alignment) and no
   * node-level bindings.
   */
  const sticky = (id: string, characters: string) => {
    const hidden = new Set<PropertyKey>([
      'type',
      'parent',
      'width',
      'height',
      'textAutoResize',
      'textTruncation',
      'maxLines',
      'textAlignHorizontal',
      'textAlignVertical',
      'boundVariables',
      'setBoundVariable',
    ]);
    const text = fakeText(`${id}-text`, characters);
    const host = new Proxy(text, {
      has: (target, key) => !hidden.has(key) && key in target,
      get: (target, key) => (hidden.has(key) ? undefined : Reflect.get(target, key)),
    });
    return { node: { id, type: 'STICKY', parent: null, text: host }, host };
  };

  it('brings back the words and runs a rolled-back set_text wrote on a FigJam sticky', async () => {
    const { node, host } = sticky('8:1', 'Hello World');
    (host.setRangeFontName as (s: number, e: number, v: unknown) => void)(6, 11, INTER_BOLD);
    const before = segmentsOf(host);
    const { figmaCtx, store } = makeFigma({ F: { id: 'F', fills: [] } });
    store.set('8:1', node);
    const handler = createBatchHandler(figmaCtx, {
      set_text: createSetTextHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({ ops: [{ tool: 'set_text', params: { nodeId: '8:1', characters: 'Bye' } }, FAIL] }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\): GRADIENT_LINEAR/);

    expect(host.characters).toBe('Hello World');
    expect(segmentsOf(host)).toEqual(before);
  });

  it('refuses a range tool on a FigJam sticky in a batch, and says set_text reaches it', async () => {
    const { node } = sticky('8:2', 'Hello');
    const { figmaCtx, store } = makeFigma({ F: { id: 'F', fills: [] } });
    store.set('8:2', node);
    const handler = createBatchHandler(figmaCtx, {
      set_text_range: createSetTextRangeHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          {
            tool: 'set_text_range',
            params: { nodeId: '8:2', ranges: [{ start: 0, end: 1, fontSize: 30 }] },
          },
        ],
      }),
    ).rejects.toThrow(
      /batch\/set_text_range: node 8:2 is not a TEXT node or text on a path — a FigJam STICKY's words are rewritten with set_text/,
    );
  });

  it('brings back the runs a set_text restyled', async () => {
    // Only the shared trailing "d" keeps its run; everything set_text rewrote takes the first run's
    // style, so putting the old string back alone would not bring the bold "World" or the coloured
    // "Hello" back. The runs are replayed from the snapshot.
    const text = fakeText('1:1', 'Hello World');
    (text.setRangeFontName as (s: number, e: number, v: unknown) => void)(6, 11, INTER_BOLD);
    (text.setRangeFills as (s: number, e: number, v: unknown) => void)(0, 5, [SOLID(0.9)]);
    const before = segmentsOf(text);
    const { figmaCtx, store } = makeFigma({ F: { id: 'F', fills: [] } });
    store.set('1:1', text);
    const handler = createBatchHandler(figmaCtx, {
      ...realWrites(figmaCtx),
      set_text: createSetTextHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [{ tool: 'set_text', params: { nodeId: '1:1', characters: 'Changed' } }, FAIL],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(text.characters).toBe('Hello World');
    expect(segmentsOf(text)).toEqual(before);
  });

  it('re-attaches a run text style and re-binds a run variable after replaying raw values', async () => {
    const text = fakeText('1:1', 'Aaaa Bbbb');
    await (text.setRangeTextStyleIdAsync as (s: number, e: number, id: string) => Promise<void>)(
      0,
      4,
      'S:text',
    );
    (text.setRangeBoundVariable as (s: number, e: number, f: string, v: { id: string }) => void)(
      5,
      9,
      'fontSize',
      { id: 'V:size' },
    );
    const before = segmentsOf(text);
    const { figmaCtx, store } = makeFigma({ F: { id: 'F', fills: [] } });
    store.set('1:1', text);
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [{ tool: 'set_text_properties', params: { nodeId: '1:1', fontSize: 40 } }, FAIL],
      }),
    ).rejects.toThrow(/rolled back 1/);

    // The raw replay detaches the style and drops the binding again; both come back after it.
    expect(segmentsOf(text)).toEqual(before);
  });

  it('drops a node-level text binding the op added, which replaying the runs leaves behind', async () => {
    const text = fakeText('1:1', 'Hello World');
    (text.setRangeFontName as (s: number, e: number, v: unknown) => void)(6, 11, INTER_BOLD);
    const before = segmentsOf(text);
    const { figmaCtx, store } = makeFigma({ F: { id: 'F', fills: [] } });
    store.set('1:1', text);
    const handler = createBatchHandler(figmaCtx, {
      ...realWrites(figmaCtx),
      bind_variable_to_node: createBindVariableToNodeHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          {
            tool: 'bind_variable_to_node',
            params: { nodeId: '1:1', field: 'fontSize', variableId: 'V:24' },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(text.boundVariables).toEqual({});
    expect(segmentsOf(text)).toEqual(before);
  });

  it('re-binds text characters that set_text wrote over', async () => {
    const text = fakeText('1:1', 'from-var');
    (text.setBoundVariable as (f: string, v: { id: string }) => void)('characters', {
      id: 'V:str',
    });
    const { figmaCtx, store } = makeFigma({ F: { id: 'F', fills: [] } });
    store.set('1:1', text);
    const handler = createBatchHandler(figmaCtx, {
      ...realWrites(figmaCtx),
      set_text: createSetTextHandler(figmaCtx),
    });

    await expect(
      handler({ ops: [{ tool: 'set_text', params: { nodeId: '1:1', characters: 'raw' } }, FAIL] }),
    ).rejects.toThrow(/rolled back 1/);

    expect(text.characters).toBe('from-var');
    expect(text.boundVariables).toEqual({ characters: { type: 'VARIABLE_ALIAS', id: 'V:str' } });
  });

  it('restores every text field the text-writing handlers can touch (derived from their source)', () => {
    // The restore list and the handlers are two copies of one fact, and drift is silent: a rollback
    // would restore everything except the newest field and still report success. Read the fields
    // off the handlers' own writes, so adding one fails here until the snapshot learns about it.
    const source = (file: string): string =>
      readFileSync(new URL(`../../src/handlers/${file}`, import.meta.url), 'utf8');
    const assigned = [...source('set-text-properties.ts').matchAll(/\btext\.([A-Za-z]+) = /g)].map(
      m => m[1]!,
    );
    const ranged = [
      ...source('set-text-range.ts').matchAll(/\btext\.setRange([A-Za-z]+?)(?:Async)?\(/g),
    ].map(m => {
      const field = m[1]![0]!.toLowerCase() + m[1]!.slice(1);
      return field === 'boundVariable' ? 'boundVariables' : field;
    });
    expect(assigned.length).toBeGreaterThan(10); // the regexes still match something
    expect(ranged.length).toBeGreaterThan(10);
    expect([...assigned, ...ranged].filter(f => !TEXT_RESTORED_FIELDS.has(f))).toEqual([]);
  });

  it('refuses a non-batchable op with the reason, before anything runs', async () => {
    const { figmaCtx, store } = makeFigma({ '1:1': { id: '1:1', name: 'A' } });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'rename_node', params: { nodeId: '1:1', name: 'renamed' } },
          { tool: 'delete_nodes', params: { nodeIds: ['1:1'] } },
        ],
      }),
    ).rejects.toThrow(/'delete_nodes' \(index 1\) is not batchable — a deleted node cannot/);
    expect(store.get('1:1')).toMatchObject({ name: 'A' });
  });

  it('refuses two ops that between them would empty a group Figma then deletes', async () => {
    // Each op alone leaves the group a child; only counting across the batch sees both leaving.
    const group: Record<string, unknown> = { id: 'G', type: 'GROUP', name: 'G' };
    const a = { id: 'a', type: 'RECTANGLE', name: 'a', parent: group };
    const b = { id: 'b', type: 'RECTANGLE', name: 'b', parent: group };
    group.children = [a, b];
    const target = {
      id: 'T',
      type: 'FRAME',
      parent: null,
      children: [],
      appendChild: vi.fn<(child: unknown) => void>(),
    };
    const { figmaCtx, store } = makeFigma({ G: group, a, b, T: target });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'reparent_nodes', params: { nodeIds: ['a'], newParentId: 'T' } },
          { tool: 'reparent_nodes', params: { nodeIds: ['b'], newParentId: 'T' } },
        ],
      }),
    ).rejects.toThrow(
      /nothing was applied: .*op 0 \(reparent_nodes\), op 1 \(reparent_nodes\) would empty GROUP G/,
    );
    expect(target.appendChild).not.toHaveBeenCalled();
    expect(store.get('a')).toMatchObject({ parent: group });
  });

  it('refuses taking a variant out of its set at capture', async () => {
    const set: Record<string, unknown> = { id: 'S', type: 'COMPONENT_SET' };
    const variant = { id: 'v', type: 'COMPONENT', name: 'State=A', parent: set };
    const other = { id: 'w', type: 'COMPONENT', name: 'State=B', parent: set };
    set.children = [variant, other];
    const target = {
      id: 'T',
      type: 'FRAME',
      parent: null,
      children: [],
      appendChild: vi.fn<(child: unknown) => void>(),
    };
    const { figmaCtx } = makeFigma({ S: set, v: variant, w: other, T: target });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({ ops: [{ tool: 'reparent_nodes', params: { nodeIds: ['v'], newParentId: 'T' } }] }),
    ).rejects.toThrow(/v is a variant of S/);
    expect(target.appendChild).not.toHaveBeenCalled();
  });

  it('names what a rollback could not put back instead of claiming a clean one', async () => {
    // OpenType features have no setter: when rewriting the characters resets a run's features, the
    // text restore can bring back everything else but must say that much stayed changed.
    const text = fakeText('1:1', 'Hello World');
    for (let i = 6; i < 11; i += 1) {
      (text.patchRun as (i: number, p: Run) => void)(i, { openTypeFeatures: { SUPS: true } });
    }
    const { figmaCtx, store } = makeFigma({ F: { id: 'F', fills: [] } });
    store.set('1:1', text);
    const handler = createBatchHandler(figmaCtx, {
      ...realWrites(figmaCtx),
      set_text: createSetTextHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [{ tool: 'set_text', params: { nodeId: '1:1', characters: 'Changed' } }, FAIL],
      }),
    ).rejects.toThrow(
      /rolled back 1 applied op\(s\) \(restored with residue: op 0 \(set_text\): text 1:1 keeps changed OpenType features/,
    );
    expect(text.characters).toBe('Hello World');
  });

  it('replays as a unit under idempotency: same requestId applies its ops once', async () => {
    const { figmaCtx, store } = makeFigma({ '1:2': { id: '1:2', x: 0, y: 0 } });
    const batch = idempotent(
      createIdempotencyCache(),
      createBatchHandler(figmaCtx, realWrites(figmaCtx)),
    );
    const call = {
      requestId: 'r1',
      ops: [{ tool: 'move_nodes', params: { nodeIds: ['1:2'], dx: 10, dy: 0 } }],
    };

    const first = (await batch(call)) as BatchResult;
    const replay = (await batch(call)) as BatchResult;

    expect(replay).toEqual(first); // cached result returned, not re-run
    expect(store.get('1:2')).toMatchObject({ x: 10, y: 0 }); // moved once, not twice
  });

  it('turns a bare-string rejection during capture into an Error saying nothing was applied', async () => {
    // Figma can reject with a plain string (measured: a connection failure); it must not escape raw.
    const { figmaCtx, store } = makeFigma({ '1:1': { id: '1:1', name: 'A' } });
    const handler = createBatchHandler(
      {
        ...figmaCtx,
        getNodeByIdAsync: async (id: string) => {
          if (id === 'offline') throw 'Unable to establish connection to Figma after 10 seconds'; // eslint-disable-line no-throw-literal
          return store.get(id) ?? null;
        },
      } as unknown as typeof figma,
      realWrites(figmaCtx),
    );

    const failure = handler({
      ops: [
        { tool: 'rename_node', params: { nodeId: '1:1', name: 'renamed' } },
        { tool: 'rename_node', params: { nodeId: 'offline', name: 'x' } },
      ],
    });
    await expect(failure).rejects.toBeInstanceOf(Error);
    await expect(failure).rejects.toThrow(
      /op 1 \(rename_node\) failed, nothing was applied: Unable to establish connection/,
    );
    // What it wraps is where the editor's own refusal is looked for (withEditorContext).
    await expect(failure).rejects.toMatchObject({
      cause: 'Unable to establish connection to Figma after 10 seconds',
    });
    expect(store.get('1:1')).toMatchObject({ name: 'A' });
  });

  it('resolves bound variables at capture, so no undo has to ask Figma for one', async () => {
    // A live rollback was measured failing on exactly this call ("Unable to establish connection to
    // Figma after 10 seconds"), which leaves the document changed. Capture is where such a failure
    // costs nothing, so the resolve moved there and the undo only assigns.
    const { figmaCtx } = makeFigma({
      '1:1': {
        id: '1:1',
        opacity: 0.5,
        boundVariables: { opacity: { type: 'VARIABLE_ALIAS', id: 'V:half' } },
        setBoundVariable: vi.fn<(f: string, v: unknown) => void>(),
      },
      F: { id: 'F', fills: [] },
    });
    const getVariableByIdAsync = vi.fn<(id: string) => Promise<unknown>>(async id => ({ id }));
    let applying = false;
    const ctx = {
      ...figmaCtx,
      variables: {
        getVariableByIdAsync: async (id: string) => {
          if (applying) throw new Error('an undo must not resolve a variable');
          return getVariableByIdAsync(id);
        },
      },
    } as unknown as typeof figma;
    const handler = createBatchHandler(ctx, {
      ...realWrites(ctx),
      set_fills: async (params: unknown) => {
        applying = true; // everything from the failing op onward, rollback included
        return createSetFillsHandler(ctx)(params);
      },
    });

    await expect(
      handler({ ops: [{ tool: 'set_opacity', params: { nodeId: '1:1', opacity: 0.2 } }, FAIL] }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\)/); // no "undo(s) FAILED"
    expect(getVariableByIdAsync).toHaveBeenCalledWith('V:half'); // resolved, but during capture
  });

  it('validates the ops envelope', async () => {
    const { figmaCtx } = makeFigma({});
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));
    await expect(handler({})).rejects.toThrow(/ops must be an array/);
    await expect(handler({ ops: [] })).rejects.toThrow(/must not be empty/);
    await expect(handler({ ops: [{ params: {} }] })).rejects.toThrow(/tool must be a string/);
  });
});

// ── Motion (beta) batch inverses ─────────────────────────────────────────────

const makeMotionFigma = (editorType = 'figma') => {
  const store = new Map<string, Record<string, unknown>>();

  const addMotionNode = (
    id: string,
    init: { tracks?: Record<string, unknown>; timelines?: { id: string; duration: number }[] } = {},
  ) => {
    const applied: { id: string; styleId: string }[] = [];
    const tracks: Record<string, unknown> = { ...init.tracks };
    const timelines = init.timelines ?? [];
    let seq = 0;
    const node = {
      id,
      get animationStyles() {
        return applied.slice();
      },
      get manualKeyframeTracks() {
        return tracks;
      },
      get timelines() {
        return timelines;
      },
      applyAnimationStyle: vi.fn<(styleId: string) => string>((styleId: string) => {
        const appliedId = `${id}:as:${(seq += 1)}`;
        applied.push({ id: appliedId, styleId });
        return appliedId;
      }),
      removeAnimationStyle: vi.fn<(appliedId: string) => void>((appliedId: string) => {
        const i = applied.findIndex(a => a.id === appliedId);
        if (i >= 0) applied.splice(i, 1);
      }),
      applyManualKeyframeTrack: vi.fn<
        (field: { type: string; name?: string }, track: unknown) => void
      >((field: { type: string; name?: string }, track: unknown) => {
        if (field.type === 'PROPERTY' && field.name !== undefined) tracks[field.name] = track;
      }),
      removeManualKeyframeTrack: vi.fn<(field: { type: string; name?: string }) => void>(
        (field: { type: string; name?: string }) => {
          if (field.type === 'PROPERTY' && field.name !== undefined) delete tracks[field.name];
        },
      ),
      setTimelineDuration: vi.fn<(tid: string, d: number) => void>((tid: string, d: number) => {
        const t = timelines.find(x => x.id === tid);
        if (t !== undefined) t.duration = d;
      }),
    };
    store.set(id, node as unknown as Record<string, unknown>);
    return node;
  };

  const figmaCtx = {
    editorType,
    root: { children: [] },
    getNodeByIdAsync: async (id: string) => store.get(id) ?? null,
  } as unknown as typeof figma;

  return { figmaCtx, store, addMotionNode };
};

const motionWrites = (figmaCtx: typeof figma): SandboxHandlers => ({
  apply_animation_style: createApplyAnimationStyleHandler(figmaCtx),
  apply_manual_keyframe_track: createApplyManualKeyframeTrackHandler(figmaCtx),
  set_timeline_duration: createSetTimelineDurationHandler(figmaCtx),
  set_fills: createSetFillsHandler(figmaCtx),
});

/** A trailing op that always fails at apply time, forcing rollback of the preceding Motion op. */
const FAILING_FILL = {
  tool: 'set_fills',
  params: { nodeId: 'F', fills: [{ type: 'GRADIENT_LINEAR' }] },
};

describe('batch Motion inverses', () => {
  it('rolls back apply_animation_style by removing the applied style instance', async () => {
    const { figmaCtx, store, addMotionNode } = makeMotionFigma();
    const a = addMotionNode('1:1');
    store.set('F', { id: 'F', fills: [] });
    const handler = createBatchHandler(figmaCtx, motionWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'apply_animation_style', params: { nodeId: '1:1', styleId: 's1' } },
          FAILING_FILL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(a.removeAnimationStyle).toHaveBeenCalledWith('1:1:as:1');
    expect(a.animationStyles).toHaveLength(0);
  });

  it('restores a prior PROPERTY keyframe track on rollback', async () => {
    const OLD = {
      baseValue: { type: 'FLOAT', value: 0 },
      keyframes: [{ timelinePosition: 0, value: { type: 'FLOAT', value: 0 } }],
    };
    const { figmaCtx, store, addMotionNode } = makeMotionFigma();
    const a = addMotionNode('1:1', { tracks: { TRANSLATION_X: OLD } });
    store.set('F', { id: 'F', fills: [] });
    const handler = createBatchHandler(figmaCtx, motionWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          {
            tool: 'apply_manual_keyframe_track',
            params: {
              nodeId: '1:1',
              field: { type: 'PROPERTY', name: 'TRANSLATION_X' },
              track: {
                keyframes: [{ timelinePosition: 0.3, value: { type: 'FLOAT', value: 120 } }],
              },
            },
          },
          FAILING_FILL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(a.manualKeyframeTracks.TRANSLATION_X).toEqual(OLD); // deep-equal, from the cloned snapshot
  });

  it('removes a PROPERTY keyframe track on rollback when there was none before', async () => {
    const { figmaCtx, store, addMotionNode } = makeMotionFigma();
    const a = addMotionNode('1:1');
    store.set('F', { id: 'F', fills: [] });
    const handler = createBatchHandler(figmaCtx, motionWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          {
            tool: 'apply_manual_keyframe_track',
            params: {
              nodeId: '1:1',
              field: { type: 'PROPERTY', name: 'OPACITY' },
              track: { keyframes: [{ timelinePosition: 0, value: { type: 'FLOAT', value: 1 } }] },
            },
          },
          FAILING_FILL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(a.removeManualKeyframeTrack).toHaveBeenCalledWith({ type: 'PROPERTY', name: 'OPACITY' });
    expect(a.manualKeyframeTracks.OPACITY).toBeUndefined();
  });

  it('rejects an indexed (effects) keyframe track as not batchable, before any op runs', async () => {
    const { figmaCtx, addMotionNode } = makeMotionFigma();
    addMotionNode('1:1');
    const handler = createBatchHandler(figmaCtx, motionWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          {
            tool: 'apply_manual_keyframe_track',
            params: {
              nodeId: '1:1',
              field: { type: 'INDEXED_ITEM', collection: 'effects', index: 0, field: 'RADIUS' },
              track: { keyframes: [{ timelinePosition: 0, value: { type: 'FLOAT', value: 1 } }] },
            },
          },
        ],
      }),
    ).rejects.toThrow(/only PROPERTY fields are batchable/);
  });

  it('restores a timeline duration on rollback', async () => {
    const { figmaCtx, store, addMotionNode } = makeMotionFigma();
    const a = addMotionNode('1:1', { timelines: [{ id: 't1', duration: 1 }] });
    store.set('F', { id: 'F', fills: [] });
    const handler = createBatchHandler(figmaCtx, motionWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          {
            tool: 'set_timeline_duration',
            params: { nodeId: '1:1', timelineId: 't1', duration: 5 },
          },
          FAILING_FILL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(a.timelines[0]!.duration).toBe(1);
  });

  it('rejects Motion ops outside the Figma Design editor at capture time', async () => {
    const { figmaCtx, addMotionNode } = makeMotionFigma('figjam');
    addMotionNode('1:1');
    const handler = createBatchHandler(figmaCtx, motionWrites(figmaCtx));

    await expect(
      handler({
        ops: [{ tool: 'apply_animation_style', params: { nodeId: '1:1', styleId: 's1' } }],
      }),
    ).rejects.toThrow(/Figma Design editor/);
  });

  it.each([
    { tool: 'apply_animation_style', params: { nodeId: '1:1', styleId: 's1' } },
    {
      tool: 'apply_manual_keyframe_track',
      params: {
        nodeId: '1:1',
        field: { type: 'PROPERTY', name: 'OPACITY' },
        track: { keyframes: [{ timelinePosition: 0, value: { type: 'FLOAT', value: 1 } }] },
      },
    },
    { tool: 'set_timeline_duration', params: { nodeId: '1:1', timelineId: 't1', duration: 5 } },
  ])('rejects $tool in Dev Mode before any mutation', async op => {
    const { figmaCtx, addMotionNode } = makeMotionFigma('dev');
    const a = addMotionNode('1:1', { timelines: [{ id: 't1', duration: 1 }] });
    const handler = createBatchHandler(figmaCtx, motionWrites(figmaCtx));

    await expect(handler({ ops: [op] })).rejects.toThrow(/Figma Design editor/);

    expect(a.applyAnimationStyle).not.toHaveBeenCalled();
    expect(a.removeAnimationStyle).not.toHaveBeenCalled();
    expect(a.applyManualKeyframeTrack).not.toHaveBeenCalled();
    expect(a.removeManualKeyframeTrack).not.toHaveBeenCalled();
    expect(a.setTimelineDuration).not.toHaveBeenCalled();
  });
});

// ── Newly batchable writes ───────────────────────────────────────────────────

/** A figma stand-in wide enough for the style / variable / page / component writes. */
const makeWide = () => {
  const store = new Map<string, Record<string, unknown>>();
  const styles = new Map<string, Record<string, unknown>>();
  const variables = new Map<string, Record<string, unknown>>();
  const collections = new Map<string, Record<string, unknown>>();
  const pages = { current: 'P:1' };
  let seq = 0;
  const figmaCtx = {
    mixed: MIXED,
    root: { children: [] },
    get currentPage() {
      return store.get(pages.current);
    },
    setCurrentPageAsync: vi.fn<(p: { id: string }) => Promise<void>>(async p => {
      pages.current = p.id;
    }),
    getNodeByIdAsync: async (id: string) => store.get(id) ?? null,
    getStyleByIdAsync: async (id: string) => styles.get(id) ?? null,
    createPaintStyle: () => {
      const style: Record<string, unknown> = {
        id: `S:${(seq += 1)}`,
        type: 'PAINT',
        name: '',
        description: '',
        paints: [],
        remove: vi.fn<() => void>(() => styles.delete(style.id as string)),
      };
      styles.set(style.id as string, style);
      return style;
    },
    variables: {
      getVariableByIdAsync: async (id: string) => variables.get(id) ?? null,
      getVariableCollectionByIdAsync: async (id: string) => collections.get(id) ?? null,
    },
  } as unknown as typeof figma;
  return { figmaCtx, store, styles, variables, collections, pages };
};

const failingFrame = (store: Map<string, Record<string, unknown>>): void => {
  store.set('F', { id: 'F', fills: [] });
};

describe('batch inverses for the newly batchable writes', () => {
  it('puts reactions back after set_reactions and after remove_reactions', async () => {
    const { figmaCtx, store } = makeWide();
    failingFrame(store);
    const node = (id: string, reactions: unknown[]) => {
      const n: Record<string, unknown> = {
        id,
        reactions,
        setReactionsAsync: vi.fn<(r: unknown[]) => Promise<void>>(async r => {
          n.reactions = r;
        }),
      };
      store.set(id, n);
      return n;
    };
    const had = [{ trigger: { type: 'ON_CLICK' }, actions: [{ type: 'BACK' }] }];
    const a = node('1:1', []);
    const b = node('1:2', had);
    const handler = createBatchHandler(figmaCtx, {
      set_reactions: createSetReactionsHandler(figmaCtx),
      remove_reactions: createRemoveReactionsHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          { tool: 'set_reactions', params: { nodeId: '1:1', reactions: had } },
          { tool: 'remove_reactions', params: { nodeId: '1:2' } },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 2/);
    expect(a.reactions).toEqual([]);
    expect(b.reactions).toEqual(had);
  });

  it('navigates back to the page it started on', async () => {
    const { figmaCtx, store, pages } = makeWide();
    failingFrame(store);
    store.set('P:1', { id: 'P:1', type: 'PAGE' });
    store.set('P:2', { id: 'P:2', type: 'PAGE' });
    const handler = createBatchHandler(figmaCtx, {
      navigate_to_page: createNavigateToPageHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({ ops: [{ tool: 'navigate_to_page', params: { pageId: 'P:2' } }, FAIL] }),
    ).rejects.toThrow(/rolled back 1/);
    expect(pages.current).toBe('P:1');
  });

  it('restores a variable value, name and code syntax', async () => {
    const { figmaCtx, store, variables, collections } = makeWide();
    failingFrame(store);
    collections.set('C:1', { id: 'C:1', modes: [{ modeId: 'm1', name: 'Mode 1' }] });
    const variable: Record<string, unknown> = {
      id: 'V:1',
      name: 'size',
      resolvedType: 'FLOAT',
      variableCollectionId: 'C:1',
      valuesByMode: { m1: 8 },
      codeSyntax: { WEB: '--size' },
      setValueForMode(mode: string, value: unknown) {
        variable.valuesByMode = { ...(variable.valuesByMode as object), [mode]: value };
      },
      setVariableCodeSyntax(platform: string, value: string) {
        variable.codeSyntax = { ...(variable.codeSyntax as object), [platform]: value };
      },
      removeVariableCodeSyntax(platform: string) {
        const { [platform]: _gone, ...rest } = variable.codeSyntax as Record<string, string>;
        variable.codeSyntax = rest;
      },
    };
    variables.set('V:1', variable);
    const handler = createBatchHandler(figmaCtx, {
      set_variable_value: createSetVariableValueHandler(figmaCtx),
      set_variable_code_syntax: createSetVariableCodeSyntaxHandler(figmaCtx),
      rename_variable: createRenameVariableHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          { tool: 'set_variable_value', params: { variableId: 'V:1', modeId: 'm1', value: 16 } },
          {
            tool: 'set_variable_code_syntax',
            params: { variableId: 'V:1', codeSyntax: { WEB: '--big', ANDROID: 'big' } },
          },
          { tool: 'rename_variable', params: { variableId: 'V:1', name: 'big' } },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 3/);
    expect(variable).toMatchObject({
      name: 'size',
      valuesByMode: { m1: 8 },
      codeSyntax: { WEB: '--size' },
    });
  });

  // A composed colour (plugin-typings 1.139) is the first variable value carrying structure
  // *inside* it, so the write-if-different check has to compare it by content. Measured: replacing
  // that compare with one that calls any two objects equal makes this test fail, because the
  // restore is then skipped and the green the op wrote survives the rollback.
  it('restores a composed colour value with both alias halves intact', async () => {
    const { figmaCtx, store, variables, collections } = makeWide();
    failingFrame(store);
    collections.set('C:1', { id: 'C:1', modes: [{ modeId: 'm1', name: 'Mode 1' }] });
    const composed = {
      color: { type: 'VARIABLE_ALIAS', id: 'V:base' },
      opacity: { type: 'VARIABLE_ALIAS', id: 'V:op' },
    };
    const variable: Record<string, unknown> = {
      id: 'V:1',
      name: 'overlay',
      resolvedType: 'COLOR',
      variableCollectionId: 'C:1',
      valuesByMode: { m1: composed },
      setValueForMode(mode: string, value: unknown) {
        variable.valuesByMode = { ...(variable.valuesByMode as object), [mode]: value };
      },
    };
    variables.set('V:1', variable);
    const handler = createBatchHandler(figmaCtx, {
      set_variable_value: createSetVariableValueHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          {
            tool: 'set_variable_value',
            params: { variableId: 'V:1', modeId: 'm1', value: { r: 0, g: 1, b: 0, a: 1 } },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);
    expect((variable.valuesByMode as Record<string, unknown>).m1).toEqual(composed);
  });

  it('restores a collection name and every mode name it renamed', async () => {
    const { figmaCtx, store, collections } = makeWide();
    failingFrame(store);
    const collection: Record<string, unknown> = {
      id: 'C:1',
      name: 'Colour',
      modes: [
        { modeId: 'm1', name: 'Light' },
        { modeId: 'm2', name: 'Dark' },
      ],
      renameMode(modeId: string, name: string) {
        const modes = collection.modes as { modeId: string; name: string }[];
        const mode = modes.find(m => m.modeId === modeId);
        if (mode !== undefined) mode.name = name;
      },
    };
    collections.set('C:1', collection);
    const handler = createBatchHandler(figmaCtx, {
      update_variable_collection: createUpdateVariableCollectionHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          {
            tool: 'update_variable_collection',
            params: {
              collectionId: 'C:1',
              name: 'Color',
              modes: [
                { modeId: 'm1', name: 'Day' },
                { modeId: 'm2', name: 'Night' },
              ],
            },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);
    // Renaming mints no id, so the capture stays addressable and both halves go back exactly.
    expect(collection).toMatchObject({ name: 'Colour' });
    expect(collection.modes).toEqual([
      { modeId: 'm1', name: 'Light' },
      { modeId: 'm2', name: 'Dark' },
    ]);
  });

  it('undoes a referring op with the ids it ran with, not the references', async () => {
    // add_variable_mode's undo finds its collection through its own arguments. A reference left in
    // them ("$0.collectionId") would look up nothing, and the mode would stay in a collection the
    // batch did not create.
    const { figmaCtx, store, collections } = makeWide();
    failingFrame(store);
    const collection: Record<string, unknown> = {
      id: 'C:1',
      name: 'Colour',
      modes: [{ modeId: 'm1', name: 'Light' }],
      renameMode: vi.fn<(modeId: string, name: string) => void>(),
      addMode(name: string) {
        (collection.modes as unknown[]).push({ modeId: 'm2', name });
        return 'm2';
      },
      removeMode: vi.fn<(id: string) => void>(id => {
        collection.modes = (collection.modes as { modeId: string }[]).filter(m => m.modeId !== id);
      }),
    };
    collections.set('C:1', collection);
    const handler = createBatchHandler(figmaCtx, {
      update_variable_collection: createUpdateVariableCollectionHandler(figmaCtx),
      add_variable_mode: createAddVariableModeHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          { tool: 'update_variable_collection', params: { collectionId: 'C:1', name: 'Color' } },
          { tool: 'add_variable_mode', params: { collectionId: '$0.collectionId', name: 'Dark' } },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/op 2 \(set_fills\) failed, rolled back 2 applied op\(s\): /);
    expect(collection.removeMode).toHaveBeenCalledWith('m2');
    expect(collection).toMatchObject({ name: 'Colour', modes: [{ modeId: 'm1', name: 'Light' }] });
  });

  // No collection is registered on purpose: the refusal comes from the inverse map, before any
  // lookup, so a batch naming this tool never reaches the document at all.
  it('refuses delete_variable_mode, whose mode id cannot be minted again', async () => {
    const { figmaCtx, store } = makeFigma({ '1:1': { id: '1:1', name: 'A' } });
    const handler = createBatchHandler(figmaCtx, realWrites(figmaCtx));

    await expect(
      handler({
        ops: [
          { tool: 'rename_node', params: { nodeId: '1:1', name: 'renamed' } },
          { tool: 'delete_variable_mode', params: { collectionId: 'C:1', modeId: 'm1' } },
        ],
      }),
    ).rejects.toThrow(
      /'delete_variable_mode' \(index 1\) is not batchable — adding a mode back mints/,
    );
    expect(store.get('1:1')).toMatchObject({ name: 'A' });
  });

  it("refuses a value written to a mode outside the variable's own collection", async () => {
    // An extended collection's mode writes an override — an inverse not verified yet.
    const { figmaCtx, variables, collections } = makeWide();
    collections.set('C:1', { id: 'C:1', modes: [{ modeId: 'm1', name: 'Mode 1' }] });
    variables.set('V:1', {
      id: 'V:1',
      name: 'size',
      variableCollectionId: 'C:1',
      valuesByMode: { m1: 8 },
    });
    const handler = createBatchHandler(figmaCtx, {
      set_variable_value: createSetVariableValueHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          { tool: 'set_variable_value', params: { variableId: 'V:1', modeId: 'ext', value: 1 } },
        ],
      }),
    ).rejects.toThrow(/mode ext is not a mode of size's own collection/);
  });

  it('removes what a create made — a style, a mode, a component property', async () => {
    const { figmaCtx, store, styles, collections } = makeWide();
    failingFrame(store);
    const collection: Record<string, unknown> = {
      id: 'C:1',
      name: 'c',
      modes: [{ modeId: 'm1', name: 'Mode 1' }],
      addMode(name: string) {
        (collection.modes as unknown[]).push({ modeId: 'm2', name });
        return 'm2';
      },
      removeMode: vi.fn<(id: string) => void>(id => {
        collection.modes = (collection.modes as { modeId: string }[]).filter(m => m.modeId !== id);
      }),
    };
    collections.set('C:1', collection);
    const definitions: Record<string, unknown> = {};
    const component = {
      id: '1:1',
      type: 'COMPONENT',
      parent: null,
      componentPropertyDefinitions: definitions,
      addComponentProperty: (name: string, type: string, defaultValue: unknown) => {
        definitions[`${name}#9:9`] = { type, defaultValue };
        return `${name}#9:9`;
      },
      deleteComponentProperty: vi.fn<(id: string) => void>(id => {
        delete definitions[id];
      }),
    };
    store.set('1:1', component);
    const handler = createBatchHandler(figmaCtx, {
      create_paint_style: createCreatePaintStyleHandler(figmaCtx),
      add_variable_mode: createAddVariableModeHandler(figmaCtx),
      add_component_property: createAddComponentPropertyHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          { tool: 'create_paint_style', params: { name: 'new', paints: [] } },
          { tool: 'add_variable_mode', params: { collectionId: 'C:1', name: 'Dark' } },
          {
            tool: 'add_component_property',
            params: { componentId: '1:1', name: 'Show', type: 'BOOLEAN', defaultValue: true },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 3/);
    expect(styles.size).toBe(0);
    expect(collection.modes).toEqual([{ modeId: 'm1', name: 'Mode 1' }]);
    expect(definitions).toEqual({});
  });

  it('edits a component property back through the id the rename minted', async () => {
    const { figmaCtx, store } = makeWide();
    failingFrame(store);
    const definitions: Record<string, Record<string, unknown>> = {
      'Title#1:0': { type: 'TEXT', defaultValue: 'Hello' },
    };
    const edits: [string, unknown][] = [];
    const component = {
      id: '1:1',
      type: 'COMPONENT',
      parent: null,
      componentPropertyDefinitions: definitions,
      editComponentProperty: (id: string, value: { name?: string; defaultValue?: unknown }) => {
        edits.push([id, value]);
        const def = {
          ...definitions[id]!,
          ...('defaultValue' in value && { defaultValue: value.defaultValue }),
        };
        delete definitions[id];
        const next = `${value.name ?? id.split('#')[0]}#1:0`;
        definitions[next] = def;
        return next;
      },
    };
    store.set('1:1', component);
    const handler = createBatchHandler(figmaCtx, {
      edit_component_property: createEditComponentPropertyHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          {
            tool: 'edit_component_property',
            params: {
              componentId: '1:1',
              propertyId: 'Title#1:0',
              name: 'Heading',
              defaultValue: 'Hi',
            },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);
    expect(edits.at(-1)).toEqual(['Heading#1:0', { name: 'Title', defaultValue: 'Hello' }]);
    expect(definitions).toEqual({ 'Title#1:0': { type: 'TEXT', defaultValue: 'Hello' } });
  });

  it('restores a paint style it updated', async () => {
    const { figmaCtx, store, styles } = makeWide();
    failingFrame(store);
    const style = {
      id: 'S:1',
      type: 'PAINT',
      name: 'brand',
      description: 'd',
      paints: [SOLID(0.2)],
    };
    styles.set('S:1', style);
    const handler = createBatchHandler(figmaCtx, {
      update_paint_style: createUpdatePaintStyleHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          {
            tool: 'update_paint_style',
            params: { styleId: 'S:1', name: 'x', description: 'y', paints: [SOLID(0.9)] },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);
    expect(style).toEqual({
      id: 'S:1',
      type: 'PAINT',
      name: 'brand',
      description: 'd',
      paints: [SOLID(0.2)],
    });
  });

  it('restores names after batch_rename_nodes and the order after reorder_nodes', async () => {
    const { figmaCtx, store } = makeFigma({ F: { id: 'F', fills: [] } });
    const parent: Record<string, unknown> & { children: Record<string, unknown>[] } = {
      id: 'P',
      children: [],
      insertChild(index: number, child: Record<string, unknown>) {
        const at = parent.children.indexOf(child);
        parent.children.splice(index, 0, child);
        if (at !== -1) parent.children.splice(at < index ? at : at + 1, 1);
      },
    };
    const kids = ['a', 'b', 'c'].map(id => ({ id, name: id.toUpperCase(), parent }));
    parent.children = [...kids];
    store.set('P', parent);
    for (const k of kids) store.set(k.id, k);
    const handler = createBatchHandler(figmaCtx, {
      batch_rename_nodes: createBatchRenameNodesHandler(figmaCtx),
      reorder_nodes: createReorderNodesHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          { tool: 'batch_rename_nodes', params: { renames: [{ nodeId: 'a', name: 'x' }] } },
          { tool: 'reorder_nodes', params: { nodeIds: ['c'], index: 0 } },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 2/);
    expect(kids[0]!.name).toBe('A');
    expect(parent.children.map(c => c.id)).toEqual(['a', 'b', 'c']);
  });
});

// ── Tree structure ───────────────────────────────────────────────────────────

type TreeNode = Record<string, unknown> & {
  id: string;
  children?: TreeNode[];
  parent?: TreeNode | null;
};

const T0 = [
  [1, 0, 0],
  [0, 1, 0],
];

/**
 * A node tree that behaves like Figma's where the structural inverses depend on it (measured): a
 * GROUP / COMPONENT_SET deletes itself once emptied; a node placed into auto-layout loses its own
 * position to the layout; combining renames the components and hands each one every component's
 * properties, and leaving a set renames a component again.
 */
const makeTree = () => {
  const store = new Map<string, TreeNode>();
  let seq = 0;
  const detach = (child: TreeNode): void => {
    const parent = child.parent;
    if (parent === null || parent === undefined) return;
    parent.children!.splice(parent.children!.indexOf(child), 1);
    if (parent.type === 'COMPONENT_SET')
      child.name = `Component/${String(child.name).split('=')[1]}`;
    if (
      (parent.type === 'GROUP' ||
        parent.type === 'TRANSFORM_GROUP' ||
        parent.type === 'COMPONENT_SET') &&
      parent.children!.length === 0
    ) {
      parent.removed = true;
      detach(parent);
      store.delete(parent.id);
    }
  };
  const place = (parent: TreeNode, child: TreeNode, index: number): void => {
    detach(child);
    parent.children!.splice(Math.min(index, parent.children!.length), 0, child);
    child.parent = parent;
    if (typeof parent.layoutMode === 'string' && parent.layoutMode !== 'NONE') {
      child.relativeTransform = T0; // the layout places it
    }
  };
  const node = (
    id: string,
    type: string,
    parent: TreeNode | null,
    extra: Record<string, unknown> = {},
  ): TreeNode => {
    const n: TreeNode = {
      id,
      type,
      name: id,
      parent: null,
      width: 10,
      height: 10,
      relativeTransform: T0,
      removed: false,
      resizeWithoutConstraints(this: TreeNode, w: number, h: number) {
        this.width = w;
        this.height = h;
      },
      remove(this: TreeNode) {
        detach(this);
        this.removed = true;
        store.delete(this.id);
      },
      ...extra,
    };
    if (['FRAME', 'GROUP', 'TRANSFORM_GROUP', 'PAGE', 'COMPONENT_SET'].includes(type)) {
      n.children = [];
      n.layoutMode ??= 'NONE';
      n.insertChild = (i: number, c: TreeNode) => place(n, c, i);
      n.appendChild = (c: TreeNode) => place(n, c, n.children!.length);
    }
    store.set(id, n);
    if (parent !== null) place(parent, n, parent.children!.length);
    return n;
  };
  const figmaCtx = {
    mixed: MIXED,
    root: { children: [] },
    getNodeByIdAsync: async (id: string) => store.get(id) ?? null,
    variables: { getVariableByIdAsync: async (id: string) => ({ id }) },
    group: (nodes: TreeNode[], parent: TreeNode) => {
      const g = node(`G:${(seq += 1)}`, 'GROUP', parent);
      for (const n of nodes) place(g, n, g.children!.length);
      return g;
    },
    transformGroup: (nodes: TreeNode[], parent: TreeNode, index: number, modifiers: unknown) => {
      const g = node(`R:${(seq += 1)}`, 'TRANSFORM_GROUP', null, { transformModifiers: modifiers });
      place(parent, g, index);
      for (const n of nodes) place(g, n, g.children!.length);
      return g;
    },
    combineAsVariants: (components: TreeNode[], parent: TreeNode) => {
      const set = node(`S:${(seq += 1)}`, 'COMPONENT_SET', parent);
      const shared = Object.assign({}, ...components.map(c => c.componentPropertyDefinitions));
      for (const c of components) {
        place(set, c, set.children!.length);
        c.name = `Property 1=${String(c.name)}`;
        c.componentPropertyDefinitions = { ...shared };
      }
      return set;
    },
  } as unknown as typeof figma;
  return { store, node, figmaCtx };
};

const ids = (n: TreeNode): string[] => n.children!.map(c => c.id);

describe('batch inverses for tree structure', () => {
  it('puts a node taken into auto-layout back where it was, position included', async () => {
    const { node, figmaCtx } = makeTree();
    const page = node('P0', 'PAGE', null);
    const plain = node('P1', 'FRAME', page);
    node('x', 'RECTANGLE', plain);
    const moved = node('n', 'RECTANGLE', plain, {});
    moved.relativeTransform = [
      [1, 0, 5],
      [0, 1, 6],
    ];
    node('y', 'RECTANGLE', plain);
    const flow = node('P2', 'FRAME', page, { layoutMode: 'HORIZONTAL' });
    node('z', 'RECTANGLE', flow);
    node('F', 'RECTANGLE', page, { fills: [] });
    const handler = createBatchHandler(figmaCtx, {
      reparent_nodes: createReparentNodesHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [{ tool: 'reparent_nodes', params: { nodeIds: ['n'], newParentId: 'P2' } }, FAIL],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(ids(plain)).toEqual(['x', 'n', 'y']);
    expect(ids(flow)).toEqual(['z']);
    expect(moved.relativeTransform).toEqual([
      [1, 0, 5],
      [0, 1, 6],
    ]);
  });

  it('ungroups nodes gathered from two parents back into both, and the group goes', async () => {
    const { node, store, figmaCtx } = makeTree();
    const page = node('P0', 'PAGE', null);
    const p = node('P', 'FRAME', page);
    node('a', 'RECTANGLE', p);
    node('b', 'RECTANGLE', p);
    const q = node('Q', 'FRAME', page);
    node('c', 'RECTANGLE', q);
    node('F', 'RECTANGLE', page, { fills: [] });
    const handler = createBatchHandler(figmaCtx, {
      group_nodes: createGroupNodesHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({ ops: [{ tool: 'group_nodes', params: { nodeIds: ['a', 'c'] } }, FAIL] }),
    ).rejects.toThrow(/rolled back 1/);

    expect(ids(p)).toEqual(['a', 'b']);
    expect(ids(q)).toEqual(['c']);
    expect([...store.keys()].filter(k => k.startsWith('G:'))).toEqual([]);
  });

  it('un-combines components: order, names, and the properties the set handed out', async () => {
    const { node, store, figmaCtx } = makeTree();
    const page = node('P0', 'PAGE', null);
    const component = (id: string, defs: Record<string, unknown>) =>
      node(id, 'COMPONENT', page, {
        componentPropertyDefinitions: defs,
        deleteComponentProperty(this: TreeNode, key: string) {
          const { [key]: _gone, ...rest } = this.componentPropertyDefinitions as Record<
            string,
            unknown
          >;
          this.componentPropertyDefinitions = rest;
        },
      });
    const k1 = component('k1', { 'Txt#1:0': { type: 'TEXT', defaultValue: 'hi' } });
    k1.name = 'Alpha';
    const k2 = component('k2', {});
    k2.name = 'Beta';
    node('F', 'RECTANGLE', page, { fills: [] });
    const handler = createBatchHandler(figmaCtx, {
      combine_as_variants: createCombineAsVariantsHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({ ops: [{ tool: 'combine_as_variants', params: { nodeIds: ['k1', 'k2'] } }, FAIL] }),
    ).rejects.toThrow(/rolled back 1/);

    expect(ids(page)).toEqual(['k1', 'k2', 'F']);
    expect([k1.name, k2.name]).toEqual(['Alpha', 'Beta']);
    expect(k1.componentPropertyDefinitions).toEqual({
      'Txt#1:0': { type: 'TEXT', defaultValue: 'hi' },
    });
    expect(k2.componentPropertyDefinitions).toEqual({}); // the copy it was handed is gone
    expect([...store.keys()].filter(k => k.startsWith('S:'))).toEqual([]);
  });

  // Measured in Figma Design and FigJam: in a file in a background tab, looking up the id of a node
  // that is gone — the container a rollback just emptied, which Figma deletes itself — can hang
  // for 10 s and throw instead of answering null, and that failed the whole rollback.
  it.each(['group_nodes', 'repeat_nodes', 'combine_as_variants'] as const)(
    'rolls back %s without looking up the container it deleted',
    async tool => {
      const { node, store, figmaCtx } = makeTree();
      const lookup = figmaCtx.getNodeByIdAsync;
      Object.assign(figmaCtx, {
        getNodeByIdAsync: async (id: string) => {
          if (!store.has(id)) {
            throw new Error('Unable to establish connection to Figma after 10 seconds.');
          }
          return lookup(id);
        },
      });
      const page = node('P0', 'PAGE', null);
      const p = node('P', 'FRAME', page);
      const kind = tool === 'combine_as_variants' ? 'COMPONENT' : 'RECTANGLE';
      node('a', kind, p, { componentPropertyDefinitions: {} });
      node('b', kind, p, { componentPropertyDefinitions: {} });
      node('F', 'RECTANGLE', page, { fills: [] });
      const handler = createBatchHandler(figmaCtx, {
        group_nodes: createGroupNodesHandler(figmaCtx),
        repeat_nodes: createRepeatNodesHandler(figmaCtx),
        combine_as_variants: createCombineAsVariantsHandler(figmaCtx),
        set_fills: createSetFillsHandler(figmaCtx),
      });
      const params =
        tool === 'repeat_nodes'
          ? { nodeIds: ['a'], modifiers: [{ repeatType: 'RADIAL', count: 8, offset: 50 }] }
          : { nodeIds: ['a', 'b'] };

      await expect(handler({ ops: [{ tool, params }, FAIL] })).rejects.toThrow(
        /rolled back 1 applied op\(s\): /,
      );
      expect(ids(p)).toEqual(['a', 'b']);
      expect([...store.keys()].filter(k => /^[GRS]:/.test(k))).toEqual([]);
    },
  );

  it('turns auto-layout back off last, after the fields only a layout mode can take', async () => {
    const { node, figmaCtx } = makeTree();
    const page = node('P0', 'PAGE', null);
    const writes: string[] = [];
    const state: Record<string, unknown> = { layoutMode: 'NONE', paddingLeft: 0, itemSpacing: 0 };
    const frame = node('A', 'FRAME', page);
    for (const k of Object.keys(state)) {
      Object.defineProperty(frame, k, {
        enumerable: true,
        get: () => state[k],
        set: (v: unknown) => {
          writes.push(`${k}=${String(v)}`);
          state[k] = v;
        },
      });
    }
    node('F', 'RECTANGLE', page, { fills: [] });
    const handler = createBatchHandler(figmaCtx, {
      set_auto_layout: createSetAutoLayoutHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          {
            tool: 'set_auto_layout',
            params: { nodeId: 'A', layoutMode: 'HORIZONTAL', paddingLeft: 16, itemSpacing: 8 },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(state).toEqual({ layoutMode: 'NONE', paddingLeft: 0, itemSpacing: 0 });
    const undo = writes.slice(writes.indexOf('itemSpacing=8') + 1);
    expect(undo.at(-1)).toBe('layoutMode=NONE');
    expect(undo).toContain('paddingLeft=0');
  });
});

// ── GRID placement modes ─────────────────────────────────────────────────────

/**
 * A GRID frame and its children, behaving the way Figma was measured to: the row count refuses any
 * write under ROWS; a column cut on a MANUAL grid throws on an occupied cell unless rows are ROWS,
 * where it re-flows the children; ROW_AUTO_FLOW places children by layer order and refuses direct
 * placement; going back to MANUAL returns each child to the cell it last held there — and a column
 * cut while flowing makes Figma forget the cells of the children it displaced; NONE → ROWS drops
 * empty rows; assigning GRID to a grid resets it to two columns.
 */
const makeGrid = (init: {
  positioning: 'MANUAL' | 'ROW_AUTO_FLOW';
  autoTracks: 'NONE' | 'ROWS';
  cells?: [number, number][];
}) => {
  const { node, figmaCtx } = makeTree();
  const page = node('P0', 'PAGE', null);
  node('F', 'RECTANGLE', page, { fills: [] });
  const grid = node('G', 'FRAME', page);
  const st = {
    positioning: init.positioning,
    autoTracks: init.autoTracks,
    rows: 2,
    columns: 3,
    sizeWrites: 0,
    applied: false,
  };
  const cell = new Map<TreeNode, [number, number]>();
  const memory = new Map<TreeNode, [number, number]>();
  const kids = ['c0', 'c1', 'c2', 'c3', 'c4'].map(id => node(id, 'RECTANGLE', grid));
  const needed = (): number => Math.max(1, ...[...cell.values()].map(([r]) => r + 1));
  const flow = (): void => {
    grid.children!.forEach((c, i) => cell.set(c, [Math.floor(i / st.columns), i % st.columns]));
    st.rows = st.autoTracks === 'ROWS' ? needed() : Math.max(st.rows, needed());
  };
  const occupied = (r: number, c: number, except: TreeNode): boolean =>
    [...cell].some(([k, [kr, kc]]) => k !== except && kr === r && kc === c);
  kids.forEach((k, i) => {
    const at = init.cells?.[i] ?? [Math.floor(i / 3), i % 3];
    cell.set(k, at);
    if (init.positioning === 'MANUAL') memory.set(k, at);
    Object.defineProperty(k, 'gridRowAnchorIndex', { get: () => cell.get(k)![0] });
    Object.defineProperty(k, 'gridColumnAnchorIndex', { get: () => cell.get(k)![1] });
    k.setGridChildPosition = (r: number, c: number) => {
      if (st.positioning === 'ROW_AUTO_FLOW') throw new Error('cannot set grid child position');
      if (r >= st.rows || c >= st.columns) throw new Error('out of bounds of the grid');
      if (occupied(r, c, k)) throw new Error('cell is occupied');
      cell.set(k, [r, c]);
      memory.set(k, [r, c]);
    };
  });
  const tracks = (n: number) => Array.from({ length: n }, () => ({ type: 'FLEX', value: 1 }));
  // Set by a test: the column tracks the grid holds until the first write lands on it, after which
  // it reads Figma's defaults — enough to make an undo find them different and write them back.
  let columnTracks: { type: string; value: number }[] | null = null;
  let lastSizeWrite: unknown = undefined;
  // Figma's runtime once its callback ids are spent: reads after the first `spendAfter` throw.
  let spendAfter = Infinity;
  const trackRead = (n: number) => {
    if (spendAfter-- <= 0)
      throw new Error('in <unknown>: Attempted to invoke callback with invalid id -32761');
    return tracks(n);
  };
  const props: Record<string, { get: () => unknown; set: (v: never) => void }> = {
    layoutMode: {
      get: () => 'GRID',
      set: (v: string) => {
        if (v !== 'GRID') throw new Error('this stand-in stays a GRID');
        st.columns = 2;
        flow();
      },
    },
    gridItemsPositioning: {
      get: () => st.positioning,
      set: (v: 'MANUAL' | 'ROW_AUTO_FLOW') => {
        st.positioning = v;
        if (v === 'ROW_AUTO_FLOW') return flow();
        for (const k of kids) cell.set(k, memory.get(k) ?? [-1, -1]);
        if (st.autoTracks === 'ROWS') st.rows = needed();
      },
    },
    gridAutoTracks: {
      get: () => st.autoTracks,
      set: (v: 'NONE' | 'ROWS') => {
        st.autoTracks = v;
        if (v === 'ROWS') st.rows = needed();
      },
    },
    gridRowCount: {
      get: () => st.rows,
      set: (v: number) => {
        if (st.autoTracks === 'ROWS') throw new Error('cannot set grid row count manually');
        if (v < needed()) throw new Error('Cannot delete occupied row/column');
        st.rows = v;
      },
    },
    gridColumnCount: {
      get: () => st.columns,
      set: (v: number) => {
        const cut = [...cell].filter(([, [, c]]) => c >= v).map(([k]) => k);
        if (st.positioning === 'MANUAL') {
          if (cut.length > 0 && st.autoTracks !== 'ROWS')
            throw new Error('Cannot delete occupied row/column');
          st.columns = v;
          if (cut.length > 0) {
            flow();
            for (const k of kids) memory.set(k, cell.get(k)!);
          }
          return;
        }
        for (const k of kids) if ((memory.get(k)?.[1] ?? -1) >= v) memory.delete(k);
        st.columns = v;
        flow();
      },
    },
    gridRowSizes: { get: () => trackRead(st.rows), set: () => void st.sizeWrites++ },
    gridColumnSizes: {
      get: () => (columnTracks !== null && !st.applied ? columnTracks : trackRead(st.columns)),
      set: (v: never) => {
        st.sizeWrites++;
        lastSizeWrite = v;
      },
    },
  };
  for (const [k, d] of Object.entries(props))
    Object.defineProperty(grid, k, { ...d, enumerable: true });
  Object.assign(grid, { paddingTop: 0, gridRowGap: 0 });
  let columnGap = 0;
  Object.defineProperty(grid, 'gridColumnGap', {
    enumerable: true,
    get: () => columnGap,
    set: (v: number) => {
      columnGap = v;
      st.applied = true;
    },
  });
  const handler = createBatchHandler(figmaCtx, {
    set_auto_layout: createSetAutoLayoutHandler(figmaCtx),
    set_fills: createSetFillsHandler(figmaCtx),
  });
  const state = () => ({
    positioning: st.positioning,
    autoTracks: st.autoTracks,
    rows: st.rows,
    columns: st.columns,
    cells: kids.map(k => cell.get(k)),
  });
  return {
    handler,
    state,
    sizeWrites: () => st.sizeWrites,
    spendOnNextTrackRead: (after: number) => {
      spendAfter = after;
    },
    setColumnTracks: (t: { type: string; value: number }[]) => {
      columnTracks = t;
    },
    lastSizeWrite: () => lastSizeWrite,
  };
};

describe('batch inverse for GRID placement modes', () => {
  const layout = (params: Record<string, unknown>) => ({
    tool: 'set_auto_layout',
    params: { nodeId: 'G', layoutMode: 'GRID', ...params },
  });

  it('puts the columns of a MANUAL ROWS grid back without writing the row count Figma owns', async () => {
    const { handler, state } = makeGrid({ positioning: 'MANUAL', autoTracks: 'ROWS' });
    const before = state();
    await expect(handler({ ops: [layout({ gridColumnCount: 2 }), FAIL] })).rejects.toThrow(
      /rolled back 1 applied op\(s\)/,
    );
    expect(state()).toEqual(before);
  });

  it('restores MANUAL cells after a flowing column cut made Figma forget one of them', async () => {
    const cells: [number, number][] = [
      [0, 1],
      [0, 0],
      [0, 2],
      [1, 0],
      [1, 1],
    ];
    const { handler, state } = makeGrid({ positioning: 'MANUAL', autoTracks: 'NONE', cells });
    const before = state();
    await expect(
      handler({
        ops: [layout({ gridItemsPositioning: 'ROW_AUTO_FLOW', gridColumnCount: 2 }), FAIL],
      }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\)/);
    expect(state()).toEqual(before);
  });

  it('turns ROWS back on after a row count written under NONE', async () => {
    const { handler, state } = makeGrid({ positioning: 'ROW_AUTO_FLOW', autoTracks: 'ROWS' });
    const before = state();
    await expect(
      handler({ ops: [layout({ gridAutoTracks: 'NONE', gridRowCount: 4 }), FAIL] }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\)/);
    expect(state()).toEqual(before);
  });

  it('turns NONE back on and keeps its rows after ROWS dropped the empty ones', async () => {
    const { handler, state } = makeGrid({ positioning: 'ROW_AUTO_FLOW', autoTracks: 'NONE' });
    await handler({ ops: [layout({ gridRowCount: 4 })] });
    const before = state();
    await expect(handler({ ops: [layout({ gridAutoTracks: 'ROWS' }), FAIL] })).rejects.toThrow(
      /rolled back 1 applied op\(s\)/,
    );
    expect(state()).toEqual(before);
    expect(before.rows).toBe(4);
  });

  // Each grid track Figma hands out spends callback ids that only reopening the plugin returns
  // (grid-tracks.ts): once they are spent, a capture cannot read the tracks to promise an undo.
  const spendRuntime = (): void => {
    readTracks(() => {
      throw new Error('in <unknown>: Attempted to invoke callback with invalid id -32761');
    });
  };

  it('refuses, before applying anything, a grid op once the runtime has run out', async () => {
    resetGridTrackReadsForTests();
    try {
      const { handler, state } = makeGrid({ positioning: 'MANUAL', autoTracks: 'NONE' });
      spendRuntime();
      const before = state();
      await expect(handler({ ops: [layout({ gridColumnGap: 8 })] })).rejects.toThrow(
        /can no longer read, so the batch could not be undone exactly and was not applied.*reopen/,
      );
      expect(state()).toEqual(before);
    } finally {
      resetGridTrackReadsForTests();
    }
  });

  it('leaves equal track sizes alone on undo, as write-if-different always did', async () => {
    resetGridTrackReadsForTests();
    const { handler, state, sizeWrites } = makeGrid({ positioning: 'MANUAL', autoTracks: 'NONE' });
    const before = state();
    await expect(handler({ ops: [layout({ gridColumnGap: 8 }), FAIL] })).rejects.toThrow(
      /rolled back 1 applied op\(s\)/,
    );
    expect(state()).toEqual(before);
    expect(sizeWrites()).toBe(0);
  });

  it('leaves the sizes alone and says so when the runtime runs out during the undo', async () => {
    resetGridTrackReadsForTests();
    try {
      const { handler, state, sizeWrites, spendOnNextTrackRead } = makeGrid({
        positioning: 'MANUAL',
        autoTracks: 'NONE',
      });
      const before = state();
      // The capture reads both axes; the undo's comparison is the first read to find it spent.
      spendOnNextTrackRead(2);
      const error = await Promise.resolve(
        handler({ ops: [layout({ gridColumnGap: 8 }), FAIL] }),
      ).catch((e: unknown) => e);
      // Everything else is put back, and the error says which sizes went unchecked and why.
      expect(String(error)).toMatch(/rolled back 1 applied op\(s\) \(restored with residue: /);
      expect(String(error)).toMatch(/gridColumnSizes \/ gridRowSizes of grid G not checked/);
      expect(String(error)).toMatch(/reopen the Figwright plugin/);
      expect(state()).toEqual(before);
      expect(sizeWrites()).toBe(0);
    } finally {
      resetGridTrackReadsForTests();
    }
  });

  // Figma reads a HUG track with value 1 but takes a written track that has a value as FIXED
  // (measured on rows and columns alike), so a rollback must hand HUG back without one.
  it('puts a HUG track back as HUG, without the value Figma would read as FIXED', async () => {
    resetGridTrackReadsForTests();
    const { handler, lastSizeWrite, setColumnTracks } = makeGrid({
      positioning: 'MANUAL',
      autoTracks: 'NONE',
    });
    setColumnTracks([
      { type: 'FIXED', value: 64 },
      { type: 'HUG', value: 1 },
      { type: 'FLEX', value: 2.5 },
    ]);
    await expect(handler({ ops: [layout({ gridColumnGap: 8 }), FAIL] })).rejects.toThrow(
      /rolled back 1 applied op\(s\)/,
    );
    // The op left the live tracks reading as Figma's defaults, so the undo writes them back.
    expect(lastSizeWrite()).toEqual([
      { type: 'FIXED', value: 64 },
      { type: 'HUG' },
      { type: 'FLEX', value: 2.5 },
    ]);
  });
});

// ── Instances and text styles ────────────────────────────────────────────────

// ── set_layout_props on a GRID ───────────────────────────────────────────────

/**
 * A GRID frame that sizes itself the way Figma was measured to: its width is primaryAxisSizingMode
 * and its height counterAxisSizingMode; going AUTO (HUG) on an axis turns that axis's FLEX tracks
 * into HUG and leaves FIXED / HUG ones and the other axis alone, and going back to FIXED turns no
 * track back. Every track read and write is counted.
 */
const makeSizedGrid = (columns: string[], rows: string[]) => {
  const { node, figmaCtx } = makeTree();
  const page = node('P0', 'PAGE', null);
  node('F', 'RECTANGLE', page, { fills: [] });
  const grid = node('G', 'FRAME', page, {
    layoutAlign: 'INHERIT',
    layoutGrow: 0,
    layoutPositioning: 'AUTO',
    clipsContent: true,
  });
  const tracks = { gridColumnSizes: columns, gridRowSizes: rows };
  const io = { reads: [] as string[], writes: [] as string[] };
  const sizing = { pa: 'FIXED', ca: 'FIXED' };
  let spent = false;
  let broken = false;
  const hug = (key: 'gridColumnSizes' | 'gridRowSizes') => {
    tracks[key] = tracks[key].map(t => (t === 'FLEX' ? 'HUG' : t));
  };
  const modes = [
    ['primaryAxisSizingMode', 'pa', 'gridColumnSizes'],
    ['counterAxisSizingMode', 'ca', 'gridRowSizes'],
  ] as const;
  const props: Record<string, PropertyDescriptor> = {
    layoutMode: { get: () => 'GRID', configurable: true },
  };
  for (const [mode, k, key] of modes) {
    props[mode] = {
      get: () => sizing[k],
      set: (v: string) => {
        sizing[k] = v;
        if (v === 'AUTO') hug(key);
      },
    };
  }
  for (const [axis, mode] of [
    ['layoutSizingHorizontal', 'primaryAxisSizingMode'],
    ['layoutSizingVertical', 'counterAxisSizingMode'],
  ] as const) {
    props[axis] = {
      get: () => (props[mode]!.get!() === 'AUTO' ? 'HUG' : 'FIXED'),
      set: (v: string) => props[mode]!.set!(v === 'HUG' ? 'AUTO' : 'FIXED'),
    };
  }
  for (const key of ['gridColumnSizes', 'gridRowSizes'] as const) {
    props[key] = {
      get: () => {
        io.reads.push(key);
        if (spent)
          throw new Error('in <unknown>: Attempted to invoke callback with invalid id -32761');
        if (broken) throw new Error('some other read failure');
        return tracks[key].map(type => (type === 'HUG' ? { type, value: 1 } : { type, value: 40 }));
      },
      set: (v: { type: string; value?: number }[]) => {
        io.writes.push(key);
        // A written track that carries a value is taken as FIXED (measured), so a HUG goes back bare.
        tracks[key] = v.map(t => (t.type === 'HUG' && t.value !== undefined ? 'FIXED' : t.type));
      },
    };
  }
  for (const [k, d] of Object.entries(props))
    Object.defineProperty(grid, k, { ...d, enumerable: true });
  const handler = createBatchHandler(figmaCtx, {
    set_layout_props: createSetLayoutPropsHandler(figmaCtx),
    set_fills: createSetFillsHandler(figmaCtx),
  });
  const state = () => ({ sizing: { ...sizing }, tracks: structuredClone(tracks) });
  return {
    handler,
    state,
    io,
    node: grid,
    spend: () => void (spent = true),
    break: () => void (broken = true),
  };
};

describe('batch inverse for set_layout_props on a GRID', () => {
  const props = (params: Record<string, unknown>) => ({
    tool: 'set_layout_props',
    params: { nodeId: 'G', ...params },
  });

  // Measured live: on main the rollback put the sizing back and left the FLEX tracks HUG.
  it('turns back the FLEX tracks a HUG turned into HUG', async () => {
    resetGridTrackReadsForTests();
    const grid = makeSizedGrid(['FIXED', 'FLEX', 'HUG'], ['FIXED', 'FLEX']);
    const before = grid.state();
    await expect(
      grid.handler({ ops: [props({ layoutSizingHorizontal: 'HUG' }), FAIL] }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\): /);
    expect(grid.state()).toEqual(before);
    // Only the axis set to HUG is read, and only its tracks go back.
    expect(new Set(grid.io.reads)).toEqual(new Set(['gridColumnSizes']));
    expect(grid.io.writes).toEqual(['gridColumnSizes']);
  });

  it('turns back the tracks of both axes', async () => {
    resetGridTrackReadsForTests();
    const grid = makeSizedGrid(['FLEX', 'FLEX'], ['FLEX', 'FIXED']);
    const before = grid.state();
    await expect(
      grid.handler({
        ops: [props({ layoutSizingHorizontal: 'HUG', layoutSizingVertical: 'HUG' }), FAIL],
      }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\): /);
    expect(grid.state()).toEqual(before);
  });

  it('reads and writes no track for a sizing that turns none', async () => {
    resetGridTrackReadsForTests();
    const grid = makeSizedGrid(['FLEX'], ['FLEX']);
    const before = grid.state();
    await expect(
      grid.handler({ ops: [props({ layoutSizingHorizontal: 'FIXED', layoutGrow: 1 }), FAIL] }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\): /);
    expect(grid.state()).toEqual(before);
    expect(grid.io).toEqual({ reads: [], writes: [] });
  });

  it('reads and writes no track on an auto-layout frame that is not a grid', async () => {
    resetGridTrackReadsForTests();
    const grid = makeSizedGrid(['FLEX'], ['FLEX']);
    const before = grid.state();
    Object.defineProperty(grid.node, 'layoutMode', { get: () => 'HORIZONTAL' });
    await expect(
      grid.handler({ ops: [props({ layoutSizingHorizontal: 'HUG' }), FAIL] }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\): /);
    expect(grid.state().sizing).toEqual(before.sizing);
    expect(grid.io).toEqual({ reads: [], writes: [] });
  });

  it('applies, and names the tracks Figma turned, when nothing fails', async () => {
    resetGridTrackReadsForTests();
    const grid = makeSizedGrid(['FLEX', 'FIXED'], ['FLEX']);
    const result = (await grid.handler({
      ops: [props({ layoutSizingHorizontal: 'HUG' })],
    })) as BatchResult;
    expect(grid.state().tracks.gridColumnSizes).toEqual(['HUG', 'FIXED']);
    expect((result.results[0] as { adjusted?: string }).adjusted).toMatch(
      /FLEX column 0 \(from 0\) into HUG/,
    );
  });

  it('still applies when a track read fails otherwise, and says so without blaming the runtime', async () => {
    resetGridTrackReadsForTests();
    const grid = makeSizedGrid(['FLEX'], ['FLEX']);
    grid.break();
    const error = await Promise.resolve(
      grid.handler({ ops: [props({ layoutSizingHorizontal: 'HUG' }), FAIL] }),
    ).catch((e: unknown) => e);
    expect(String(error)).toMatch(/rolled back 1 applied op\(s\) \(restored with residue: /);
    expect(String(error)).toMatch(/gridColumnSizes of grid G not checked — they could not be read/);
    expect(String(error)).not.toMatch(/reopen/);
    expect(grid.state().sizing).toEqual({ pa: 'FIXED', ca: 'FIXED' });
  });

  it('still applies once the runtime has run out, and says the tracks went unchecked', async () => {
    resetGridTrackReadsForTests();
    try {
      const grid = makeSizedGrid(['FLEX'], ['FLEX']);
      grid.spend();
      const error = await Promise.resolve(
        grid.handler({ ops: [props({ layoutSizingHorizontal: 'HUG' }), FAIL] }),
      ).catch((e: unknown) => e);
      expect(String(error)).toMatch(/rolled back 1 applied op\(s\) \(restored with residue: /);
      expect(String(error)).toMatch(/gridColumnSizes of grid G not checked/);
      expect(String(error)).toMatch(/reopen the Figwright plugin/);
      expect(grid.state().sizing).toEqual({ pa: 'FIXED', ca: 'FIXED' });
      expect(grid.io.writes).toEqual([]);
    } finally {
      resetGridTrackReadsForTests();
    }
  });
});

describe('batch inverses for instances and text styles', () => {
  /**
   * An instance whose VARIANT property picks its main component, and whose TEXT property can be
   * bound.
   */
  const makeInstance = () => {
    const mains: Record<string, { id: string; type: string }> = {
      A: { id: 'M:A', type: 'COMPONENT' },
      B: { id: 'M:B', type: 'COMPONENT' },
    };
    let main = mains.A!;
    let props: Record<string, Record<string, unknown>> = {
      State: { type: 'VARIANT', value: 'A' },
      'Title#1:0': {
        type: 'TEXT',
        value: 'from-var',
        boundVariables: { value: { type: 'VARIABLE_ALIAS', id: 'V:s' } },
      },
    };
    const instance: Record<string, unknown> = {
      id: 'I:1',
      type: 'INSTANCE',
      parent: null,
      removed: false,
      overrides: [],
      findAllWithCriteria: () => [],
      get componentProperties() {
        return props;
      },
      getMainComponentAsync: async () => main,
      swapComponent: vi.fn<(c: { id: string; type: string }) => void>(c => {
        main = c;
      }),
      setProperties: vi.fn<(p: Record<string, unknown>) => void>(p => {
        const next = { ...props };
        for (const [key, value] of Object.entries(p)) {
          const alias = typeof value === 'object' && value !== null ? value : undefined;
          next[key] = {
            type: props[key]!.type,
            value: alias === undefined ? value : 'from-var',
            ...(alias !== undefined && { boundVariables: { value: alias } }),
          };
          if (key === 'State') main = mains[value as string]!;
        }
        props = next;
      }),
    };
    const { figmaCtx, store } = makeFigma({ F: { id: 'F', fills: [] } });
    store.set('I:1', instance);
    store.set('M:A', mains.A!);
    store.set('M:B', mains.B!);
    return { instance, figmaCtx, mains, current: () => ({ main, props }) };
  };

  it('puts instance properties back — a bound one as its alias — and the main they chose', async () => {
    const { instance, figmaCtx, mains, current } = makeInstance();
    const before = current().props;
    const handler = createBatchHandler(figmaCtx, {
      set_instance_properties: createSetInstancePropertiesHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          {
            tool: 'set_instance_properties',
            params: { instanceId: 'I:1', properties: { State: 'B', 'Title#1:0': 'plain' } },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(instance.setProperties).toHaveBeenLastCalledWith({
      State: 'A',
      'Title#1:0': { type: 'VARIABLE_ALIAS', id: 'V:s' },
    });
    expect(current().props).toEqual(before);
    expect(current().main).toBe(mains.A);
  });

  it('swaps an instance back to the main it had', async () => {
    const { figmaCtx, mains, current } = makeInstance();
    const handler = createBatchHandler(figmaCtx, {
      swap_component: createSwapComponentHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [{ tool: 'swap_component', params: { instanceId: 'I:1', componentId: 'M:B' } }, FAIL],
      }),
    ).rejects.toThrow(/rolled back 1/);
    expect(current().main).toBe(mains.A);
  });

  it('restores a text style: unbinds what the op bound, reloads the old face, writes the old values', async () => {
    const log: string[] = [];
    let bound: Record<string, { type: string; id: string }> = {};
    const style: Record<string, unknown> = {
      id: 'S:t',
      type: 'TEXT',
      name: 'body',
      description: '',
      fontName: { family: 'Inter', style: 'Regular' },
      fontSize: 14,
      lineHeight: { unit: 'AUTO' },
      letterSpacing: { unit: 'PIXELS', value: 0 },
      paragraphSpacing: 0,
      paragraphIndent: 0,
      textWrapStyle: 'AUTO',
      get boundVariables() {
        return bound;
      },
      setBoundVariable: (field: string, v: { id: string } | null) => {
        log.push(`bind ${field}=${v === null ? 'null' : v.id}`);
        const { [field]: _old, ...rest } = bound;
        bound = v === null ? rest : { ...rest, [field]: { type: 'VARIABLE_ALIAS', id: v.id } };
      },
      getStyleConsumersAsync: async () => [],
    };
    const loadFontAsync = vi.fn<(f: unknown) => Promise<void>>(async () => {});
    const { figmaCtx } = makeFigma({ F: { id: 'F', fills: [] } });
    Object.assign(figmaCtx, {
      loadFontAsync,
      getStyleByIdAsync: async (id: string) => (id === 'S:t' ? style : null),
      variables: {
        getVariableByIdAsync: async (id: string) => ({
          id,
          resolvedType: 'FLOAT',
          valuesByMode: { m: 24 },
        }),
      },
    });
    const handler = createBatchHandler(figmaCtx, {
      update_text_style: createUpdateTextStyleHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          {
            tool: 'update_text_style',
            params: {
              styleId: 'S:t',
              fontName: { family: 'Inter', style: 'Bold' },
              fontSize: 32,
              boundVariables: { fontSize: 'V:24' },
            },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(style).toMatchObject({ fontName: { family: 'Inter', style: 'Regular' }, fontSize: 14 });
    expect(bound).toEqual({});
    expect(log.at(-1)).toBe('bind fontSize=null');
    expect(loadFontAsync).toHaveBeenCalledWith({ family: 'Inter', style: 'Regular' });
  });
});

describe('batch inverse for update_flows', () => {
  /** A page with flows on A, B and C, a frame D that is not a flow, and the batch's failing op. */
  const setup = () => {
    const fake = makeFlowsFigma();
    const page = fake.makePage('P', 'Screens');
    for (const id of ['A', 'B', 'C', 'D']) fake.add({ id, type: 'FRAME', parent: page });
    fake.add({ id: 'F', type: 'FRAME', parent: page, fills: [] });
    page.flowStartingPoints = [
      { nodeId: 'A', name: 'Sign up' },
      { nodeId: 'B', name: 'Checkout' },
      { nodeId: 'C', name: 'Checkout' },
    ];
    const before = page.flowStartingPoints;
    const handler = createBatchHandler(fake.figmaCtx, {
      update_flows: createUpdateFlowsHandler(fake.figmaCtx),
      set_visible: createSetVisibleHandler(fake.figmaCtx),
      set_fills: createSetFillsHandler(fake.figmaCtx),
    });
    return { ...fake, page, before, handler };
  };

  it('puts back every rename, addition, removal and move', async () => {
    const { page, before, handler } = setup();
    await expect(
      handler({
        ops: [
          {
            tool: 'update_flows',
            params: {
              pageId: 'P',
              flows: [
                { nodeId: 'A', name: 'Onboarding' },
                { nodeId: 'D', name: 'Settings' },
              ],
              remove: ['B'],
              order: ['D', 'C'],
            },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\): /);
    expect(page.flowStartingPoints).toEqual(before);
    // D was added and taken back while visible, so nothing of it is kept out of sight either.
    expect(page.stored).toEqual(before);
  });

  it('restores two update_flows ops on the same page to the list the batch found', async () => {
    const { page, before, handler } = setup();
    await expect(
      handler({
        ops: [
          { tool: 'update_flows', params: { pageId: 'P', flows: [{ nodeId: 'D', name: 'x' }] } },
          {
            tool: 'update_flows',
            params: { pageId: 'P', flows: [{ nodeId: 'D', name: 'y' }], order: ['D'] },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 2 applied op\(s\): /);
    expect(page.flowStartingPoints).toEqual(before);
  });

  // Measured live: with a flow's frame hidden by an earlier op, restoring the visible list at this
  // op's turn and letting the earlier undo show the frame again brought two flows back swapped — a
  // flow out of sight loses its place to any write made meanwhile. The restore has to wait for the
  // whole unwind, when every frame the capture names is back.
  it('restores the order when an earlier op hid one of the flows', async () => {
    const { page, before, handler } = setup();
    await expect(
      handler({
        ops: [
          { tool: 'set_visible', params: { nodeId: 'B', visible: false } },
          {
            tool: 'update_flows',
            params: { pageId: 'P', flows: [{ nodeId: 'C', name: 'Guest' }], order: ['C'] },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 2 applied op\(s\): /);
    expect(page.flowStartingPoints).toEqual(before);
  });

  it('reports a restore Figma refuses as residue instead of a clean rollback', async () => {
    const { page, nodes, handler } = setup();
    const store = Object.getOwnPropertyDescriptor(page, 'flowStartingPoints')!;
    let writes = 0;
    Object.defineProperty(page, 'flowStartingPoints', {
      get: store.get!,
      set: (next: unknown) => {
        writes += 1;
        if (writes > 1) throw new Error('in set_flowStartingPoints: refused');
        store.set!(next);
      },
    });
    nodes.get('D')!.visible = true;

    await expect(
      handler({
        ops: [{ tool: 'update_flows', params: { pageId: 'P', remove: ['A'] } }, FAIL],
      }),
    ).rejects.toThrow(
      /rolled back 1 applied op\(s\) \(restored with residue: flows: page P flows not restored: in set_flowStartingPoints: refused\)/,
    );
  });

  // Measured: through set_reactions, Figma made the connection's top-level frame "Flow 1" on a page
  // that had none, and a rolled-back batch put the reactions back yet left the flow — reporting a
  // clean rollback. No op in the batch named the flow or the frame it landed on.
  it('takes back a flow Figma added on its own when the connection that caused it is rolled back', async () => {
    const fake = makeFlowsFigma();
    const page = fake.makePage('P', 'Screens');
    const card = fake.add({ id: 'CARD', type: 'FRAME', parent: page });
    fake.add({ id: 'BUTTON', type: 'FRAME', parent: card });
    fake.add({ id: 'NEXT', type: 'FRAME', parent: page });
    fake.add({ id: 'F', type: 'FRAME', parent: page, fills: [] });
    const handler = createBatchHandler(fake.figmaCtx, {
      set_reactions: createSetReactionsHandler(fake.figmaCtx),
      set_fills: createSetFillsHandler(fake.figmaCtx),
    });
    const reaction = {
      trigger: { type: 'ON_CLICK' },
      actions: [{ type: 'NODE', destinationId: 'NEXT', navigation: 'NAVIGATE', transition: null }],
    };

    const error = await Promise.resolve(
      handler({
        ops: [{ tool: 'set_reactions', params: { nodeId: 'BUTTON', reactions: [reaction] } }, FAIL],
      }),
    ).then(
      () => 'resolved',
      (e: unknown) => (e as Error).message,
    );

    expect(error).toMatch(/rolled back 1 applied op\(s\): /);
    expect(error).not.toMatch(/residue/);
    expect(fake.nodes.get('BUTTON')!.reactions).toEqual([]);
    expect(page.flowStartingPoints).toEqual([]);
    expect(page.stored).toEqual([]);
  });

  it('leaves a flow Figma added on its own when the batch succeeds', async () => {
    const fake = makeFlowsFigma();
    const page = fake.makePage('P', 'Screens');
    fake.add({ id: 'CARD', type: 'FRAME', parent: page });
    fake.add({ id: 'NEXT', type: 'FRAME', parent: page });
    const handler = createBatchHandler(fake.figmaCtx, {
      set_reactions: createSetReactionsHandler(fake.figmaCtx),
    });
    await handler({
      ops: [
        {
          tool: 'set_reactions',
          params: {
            nodeId: 'CARD',
            reactions: [
              {
                trigger: { type: 'ON_CLICK' },
                actions: [
                  { type: 'NODE', destinationId: 'NEXT', navigation: 'NAVIGATE', transition: null },
                ],
              },
            ],
          },
        },
      ],
    });
    // Figma's own behaviour for a new connection, as in the editor; the batch only undoes on failure.
    expect(page.flowStartingPoints).toEqual([{ nodeId: 'CARD', name: 'Flow 1' }]);
  });

  it('refuses at capture a pageId that is not a page, before anything runs', async () => {
    const { page, before, handler } = setup();
    await expect(
      handler({
        ops: [
          { tool: 'update_flows', params: { pageId: 'P', remove: ['A'] } },
          { tool: 'update_flows', params: { pageId: 'A' } },
        ],
      }),
    ).rejects.toThrow(/batch\/update_flows: A is not a page/);
    expect(page.flowStartingPoints).toEqual(before);
  });
});

describe('batch inverses for Figma Draw', () => {
  it('undoes repeat_nodes like group_nodes: content back in place, the repeat group gone', async () => {
    const { node, store, figmaCtx } = makeTree();
    const page = node('P0', 'PAGE', null);
    const p = node('P', 'FRAME', page);
    node('a', 'RECTANGLE', p);
    node('b', 'RECTANGLE', p);
    node('F', 'RECTANGLE', page, { fills: [] });
    const handler = createBatchHandler(figmaCtx, {
      repeat_nodes: createRepeatNodesHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });

    await expect(
      handler({
        ops: [
          {
            tool: 'repeat_nodes',
            params: { nodeIds: ['a'], modifiers: [{ repeatType: 'RADIAL', count: 8, offset: 50 }] },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);

    expect(ids(p)).toEqual(['a', 'b']);
    expect([...store.keys()].filter(k => k.startsWith('R:'))).toEqual([]);
  });

  it('refuses moving the last child out of a repeat group, which Figma then deletes', async () => {
    const { node, figmaCtx } = makeTree();
    const page = node('P0', 'PAGE', null);
    const repeat = node('R', 'TRANSFORM_GROUP', page);
    node('only', 'RECTANGLE', repeat);
    node('T', 'FRAME', page);
    const handler = createBatchHandler(figmaCtx, {
      reparent_nodes: createReparentNodesHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [{ tool: 'reparent_nodes', params: { nodeIds: ['only'], newParentId: 'T' } }],
      }),
    ).rejects.toThrow(/would empty TRANSFORM_GROUP R/);
    expect(ids(repeat)).toEqual(['only']);
  });

  it('puts back a repeat group’s modifiers and a text path’s start', async () => {
    const modifiers = [
      {
        type: 'REPEAT',
        repeatType: 'LINEAR',
        axis: 'HORIZONTAL',
        unitType: 'PIXELS',
        offset: 4,
        count: 3,
      },
    ];
    const { figmaCtx, store } = makeFigma({
      R: { id: 'R', type: 'TRANSFORM_GROUP', transformModifiers: modifiers },
      T: {
        id: 'T',
        type: 'TEXT_PATH',
        textPathStartData: { segment: 1, position: 0.25 },
        vectorNetwork: { segments: [{}, {}, {}, {}] },
      },
      F: { id: 'F', fills: [] },
    });
    const handler = createBatchHandler(figmaCtx, {
      set_repeat: createSetRepeatHandler(figmaCtx),
      set_text_path: createSetTextPathHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          { tool: 'set_repeat', params: { nodeId: 'R', modifiers: [] } },
          { tool: 'set_text_path', params: { nodeId: 'T', startSegment: 3, startPosition: 0 } },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 2/);
    expect(store.get('R')!.transformModifiers).toEqual(modifiers);
    expect(store.get('T')!.textPathStartData).toEqual({ segment: 1, position: 0.25 });
  });

  const stroked = (complex: unknown, widths: unknown) => {
    const { figmaCtx, store } = makeFigma({
      V: {
        id: 'V',
        type: 'VECTOR',
        strokes: [{ type: 'SOLID', visible: true, color: { r: 0, g: 0, b: 0 } }],
        complexStrokeProperties: complex,
        variableWidthStrokeProperties: widths,
      },
      F: { id: 'F', fills: [] },
    });
    const loadBrushesAsync = vi.fn<(kind: string) => Promise<void>>(async () => {});
    (figmaCtx as unknown as { loadBrushesAsync: unknown }).loadBrushesAsync = loadBrushesAsync;
    const handler = createBatchHandler(figmaCtx, {
      set_complex_stroke: createSetComplexStrokeHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    return { store, handler, loadBrushesAsync };
  };

  it('puts a brush and a preset width profile back — the brush loaded at capture, the preset by name', async () => {
    const brush = { type: 'BRUSH', brushType: 'STRETCH', brushName: 'NOIR', direction: 'FORWARD' };
    const taper = {
      widthProfile: 'TAPER',
      variableWidthPoints: [
        { position: 0, width: 0.5 },
        { position: 1, width: 0.1875 },
      ],
    };
    const t = stroked(brush, taper);
    await expect(
      t.handler({
        ops: [
          {
            tool: 'set_complex_stroke',
            params: {
              nodeId: 'V',
              complexStrokeProperties: { type: 'DYNAMIC', frequency: 3 },
              variableWidthStrokeProperties: { widthProfile: 'EYE' },
            },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);
    expect(t.loadBrushesAsync).toHaveBeenCalledWith('STRETCH');
    expect(t.store.get('V')!.complexStrokeProperties).toEqual(brush);
    // Written back as the preset alone: the setter refuses a preset handed its own points.
    expect(t.store.get('V')!.variableWidthStrokeProperties).toEqual({ widthProfile: 'TAPER' });
  });

  it('refuses a node with a custom brush, which the plugin API cannot set back', async () => {
    const t = stroked(
      { type: 'BRUSH', brushType: 'SCATTER', brushName: 'CUSTOM' },
      { widthProfile: 'UNIFORM', variableWidthPoints: [] },
    );
    await expect(
      t.handler({
        ops: [
          {
            tool: 'set_complex_stroke',
            params: { nodeId: 'V', complexStrokeProperties: { type: 'BASIC' } },
          },
        ],
      }),
    ).rejects.toThrow(/has a custom brush, which the plugin API cannot set back/);
    expect(t.store.get('V')!.complexStrokeProperties).toEqual({
      type: 'BRUSH',
      brushType: 'SCATTER',
      brushName: 'CUSTOM',
    });
  });

  /**
   * An instance whose layer `I9:9;1:1` is `layer`, its main component's layer `1:1` the same. A
   * stroke or a text path's start written on such a layer is never listed in the instance's
   * overrides (measured), so writing the old value back leaves no mark — and leaves it the
   * instance's own, no longer following the main. The rollback resets the instance to undo that.
   */
  const insideInstance = (layer: Record<string, unknown>) => {
    const instance: Record<string, unknown> = {
      type: 'INSTANCE',
      id: '9:9',
      name: 'Card',
      parent: null,
      removed: false,
      overrides: [],
      componentProperties: {},
      findAllWithCriteria: () => [],
      removeOverrides: vi.fn<() => void>(),
    };
    const node = { ...layer, id: 'I9:9;1:1', parent: instance };
    instance.findAll = () => [node];
    const { figmaCtx, store } = makeFigma({ F: { id: 'F', fills: [] } });
    store.set('9:9', instance);
    store.set('I9:9;1:1', node);
    store.set('1:1', { ...layer, id: '1:1' });
    (figmaCtx as unknown as { loadBrushesAsync: unknown }).loadBrushesAsync = async () => {};
    return { figmaCtx, store, instance };
  };

  it('resets the instance a rolled-back set_complex_stroke wrote into, though it left no override mark', async () => {
    const { figmaCtx, store, instance } = insideInstance({
      type: 'VECTOR',
      strokes: [{ type: 'SOLID', visible: true, color: { r: 0, g: 0, b: 0 } }],
      complexStrokeProperties: { type: 'BASIC' },
      variableWidthStrokeProperties: { widthProfile: 'UNIFORM' },
    });
    const handler = createBatchHandler(figmaCtx, {
      set_complex_stroke: createSetComplexStrokeHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          {
            tool: 'set_complex_stroke',
            params: { nodeId: 'I9:9;1:1', complexStrokeProperties: { type: 'DYNAMIC' } },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\): GRADIENT_LINEAR/);
    expect(instance.removeOverrides).toHaveBeenCalledOnce();
    expect(store.get('I9:9;1:1')!.complexStrokeProperties).toEqual({ type: 'BASIC' });
  });

  it('resets the instance a rolled-back set_text_path wrote into, though it left no override mark', async () => {
    const { figmaCtx, instance } = insideInstance({
      type: 'TEXT_PATH',
      textPathStartData: { segment: 1, position: 0.25 },
      vectorNetwork: { segments: [{}, {}, {}, {}] },
    });
    const handler = createBatchHandler(figmaCtx, {
      set_text_path: createSetTextPathHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [{ tool: 'set_text_path', params: { nodeId: 'I9:9;1:1', startSegment: 3 } }, FAIL],
      }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\): GRADIENT_LINEAR/);
    expect(instance.removeOverrides).toHaveBeenCalledOnce();
  });

  it('resets the instance a rolled-back set_transform_3d wrote into, though it left no override mark', async () => {
    const { figmaCtx, instance } = insideInstance({
      type: 'RECTANGLE',
      transform3d: { type: 'NONE' },
      transformOrigin: { x: { unit: 'PERCENT', value: 50 }, y: { unit: 'PERCENT', value: 50 } },
    });
    const handler = createBatchHandler(figmaCtx, {
      set_transform_3d: createSetTransform3dHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          {
            tool: 'set_transform_3d',
            params: { nodeId: 'I9:9;1:1', transform3d: { rotateY: 30 } },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\): GRADIENT_LINEAR/);
    expect(instance.removeOverrides).toHaveBeenCalledOnce();
  });

  it('leaves the instance unreset after an ordinary op that left no override mark', async () => {
    const { figmaCtx, instance } = insideInstance({ type: 'RECTANGLE', opacity: 1 });
    const handler = createBatchHandler(figmaCtx, {
      set_opacity: createSetOpacityHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [{ tool: 'set_opacity', params: { nodeId: 'I9:9;1:1', opacity: 0.5 } }, FAIL],
      }),
    ).rejects.toThrow(/rolled back 1/);
    expect(instance.removeOverrides).not.toHaveBeenCalled();
  });

  it('puts a pattern fill back through the async setter, the only one Figma lets take it', async () => {
    const pattern = {
      type: 'PATTERN',
      sourceNodeId: 'S',
      tileType: 'RECTANGULAR',
      scalingFactor: 1,
    };
    let fills: unknown[] = [pattern, SOLID(1)];
    const node: Record<string, unknown> = { id: 'N', type: 'RECTANGLE' };
    Object.defineProperty(node, 'fills', {
      get: () => fills,
      set: (v: unknown[]) => {
        // Figma's synchronous setter refuses a PATTERN paint, even one read back unchanged.
        if (v.some(p => (p as { type?: unknown }).type === 'PATTERN')) {
          throw new Error('in set_fills: Expected [0].type to be one of SOLID, …');
        }
        fills = v;
      },
      enumerable: true,
    });
    node.setFillsAsync = vi.fn<(v: unknown[]) => Promise<void>>(async v => {
      fills = v;
    });
    const { figmaCtx } = makeFigma({ N: node, F: { id: 'F', fills: [] } });
    const handler = createBatchHandler(figmaCtx, { set_fills: createSetFillsHandler(figmaCtx) });
    await expect(
      handler({ ops: [{ tool: 'set_fills', params: { nodeId: 'N', fills: [SOLID(0)] } }, FAIL] }),
    ).rejects.toThrow(/rolled back 1/);
    expect(fills).toEqual([pattern, SOLID(1)]);
  });

  it('refuses create_text_path, whose source cannot come back under its id', async () => {
    const { figmaCtx } = makeFigma({});
    await expect(
      createBatchHandler(
        figmaCtx,
        {},
      )({
        ops: [{ tool: 'create_text_path', params: { nodeId: 'E', characters: 'x' } }],
      }),
    ).rejects.toThrow(
      /'create_text_path' \(index 0\) is not batchable — the source shape is consumed/,
    );
  });
});

describe('batch inverses for vectors', () => {
  const at = (x: number, y: number) => [
    [1, 0, x],
    [0, 1, y],
  ];

  it('puts a redrawn vector back whole: its network, the width profile a branch dropped, its place', async () => {
    const { node, figmaCtx } = makeTree();
    const page = node('P0', 'PAGE', null);
    const frame = node('P', 'FRAME', page);
    const network = {
      vertices: [
        { x: 0, y: 0, strokeCap: 'ROUND' },
        { x: 80, y: 0, cornerRadius: 12 },
      ],
      segments: [{ start: 0, end: 1, tangentStart: { x: 20, y: -20 } }],
      regions: [],
    };
    const taper = {
      widthProfile: 'TAPER',
      variableWidthPoints: [
        { position: 0, width: 0.5 },
        { position: 1, width: 0.1875 },
      ],
    };
    const v = node('V', 'VECTOR', frame, {
      relativeTransform: at(60, 500),
      vectorNetwork: network,
      variableWidthStrokeProperties: taper,
    });
    v.setVectorNetworkAsync = async (next: { segments: unknown[]; vertices: { x: number }[] }) => {
      v.vectorNetwork = next;
      // Figma fits the box to the drawing where it lies — moving the layer by the drawing's own
      // offset — and allows no width profile on a branching network.
      const [row0, row1] = v.relativeTransform as [number[], number[]];
      v.relativeTransform = at(row0[2]! + Math.min(...next.vertices.map(p => p.x)), row1[2]!);
      if (next.segments.length > next.vertices.length - 1) {
        v.variableWidthStrokeProperties = { widthProfile: 'UNIFORM', variableWidthPoints: [] };
      }
    };
    node('F', 'RECTANGLE', page, { fills: [] });
    const handler = createBatchHandler(figmaCtx, {
      set_vector: createSetVectorHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          {
            tool: 'set_vector',
            params: {
              nodeId: 'V',
              vectorNetwork: {
                vertices: [
                  { x: -20, y: 0 },
                  { x: 50, y: 50 },
                  { x: 100, y: 0 },
                ],
                segments: [
                  { start: 0, end: 1 },
                  { start: 1, end: 2 },
                  { start: 2, end: 0 },
                ],
              },
            },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);
    expect(v.vectorNetwork).toEqual(network);
    // The preset goes back by name: the setter refuses a preset handed its own points.
    expect(v.variableWidthStrokeProperties).toEqual({ widthProfile: 'TAPER' });
    expect(v.relativeTransform).toEqual(at(60, 500));
  });

  it('puts back per-vertex caps that one set_strokes cap overwrote, through the network', async () => {
    const { node, figmaCtx } = makeTree();
    const page = node('P0', 'PAGE', null);
    const network = {
      vertices: [
        { x: 0, y: 0, strokeCap: 'ROUND' },
        { x: 10, y: 0, strokeCap: 'ARROW_LINES' },
      ],
      segments: [{ start: 0, end: 1 }],
      regions: [],
    };
    const v = node('V', 'VECTOR', page, {
      strokes: [],
      strokeJoin: 'MITER',
      vectorNetwork: network,
    });
    v.setVectorNetworkAsync = async (next: typeof network) => {
      v.vectorNetwork = next;
    };
    // One cap for the whole network, as Figma does.
    Object.defineProperty(v, 'strokeCap', {
      get: () => {
        const caps = new Set((v.vectorNetwork as typeof network).vertices.map(p => p.strokeCap));
        return caps.size === 1 ? [...caps][0] : MIXED;
      },
      set: (cap: string) => {
        const n = v.vectorNetwork as typeof network;
        v.vectorNetwork = {
          ...n,
          vertices: n.vertices.map(p => Object.assign({}, p, { strokeCap: cap })),
        };
      },
      configurable: true,
    });
    node('F', 'RECTANGLE', page, { fills: [] });
    const handler = createBatchHandler(figmaCtx, {
      set_strokes: createSetStrokesHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          { tool: 'set_strokes', params: { nodeId: 'V', strokes: [], strokeCap: 'ROUND' } },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1/);
    expect(v.vectorNetwork).toEqual(network);
  });

  it('removes what outline_stroke and create_vector added', async () => {
    const { node, store, figmaCtx } = makeTree();
    const page = node('P0', 'PAGE', null, { absoluteTransform: at(0, 0) });
    const frame = node('P', 'FRAME', page, { absoluteTransform: at(0, 0) });
    const source = node('S', 'VECTOR', frame, {
      strokes: [{ type: 'SOLID', visible: true }],
      strokeWeight: 2,
      absoluteTransform: at(0, 0),
    });
    source.outlineStroke = () => {
      const outline = node('O', 'VECTOR', page, { absoluteTransform: at(0, 0) });
      return outline;
    };
    (figmaCtx as unknown as { createVector: unknown }).createVector = () => {
      const v = node('NV', 'VECTOR', null, { x: 0, y: 0 });
      v.vectorPaths = [];
      return v;
    };
    (figmaCtx as unknown as { currentPage: unknown }).currentPage = page;
    node('F', 'RECTANGLE', page, { fills: [] });
    const handler = createBatchHandler(figmaCtx, {
      outline_stroke: createOutlineStrokeHandler(figmaCtx),
      create_vector: createCreateVectorHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          { tool: 'outline_stroke', params: { nodeId: 'S' } },
          {
            tool: 'create_vector',
            params: { parentId: 'P', vectorPaths: [{ windingRule: 'NONE', data: 'M 0 0 L 4 4' }] },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 2/);
    expect(ids(frame)).toEqual(['S']);
    expect(store.has('O')).toBe(false);
    expect(store.has('NV')).toBe(false);
  });
});

describe('batch inverse for flip_nodes', () => {
  it('puts each flipped node’s transform back', async () => {
    const { figmaCtx, store } = makeFigma({
      A: {
        id: 'A',
        width: 100,
        height: 40,
        relativeTransform: [
          [1, 0, 10],
          [0, 1, 20],
        ],
      },
      B: {
        id: 'B',
        width: 30,
        height: 30,
        relativeTransform: [
          [0, 1, 50],
          [-1, 0, 80],
        ],
      },
      F: { id: 'F', fills: [] },
    });
    const handler = createBatchHandler(figmaCtx, {
      flip_nodes: createFlipNodesHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [{ tool: 'flip_nodes', params: { nodeIds: ['A', 'B'], axis: 'VERTICAL' } }, FAIL],
      }),
    ).rejects.toThrow(/rolled back 1/);
    expect(store.get('A')!.relativeTransform).toEqual([
      [1, 0, 10],
      [0, 1, 20],
    ]);
    expect(store.get('B')!.relativeTransform).toEqual([
      [0, 1, 50],
      [-1, 0, 80],
    ]);
  });
});

describe('batch references to earlier ops ("$N")', () => {
  /** MakeTree plus createFrame, so a create can make a real container later ops move nodes into. */
  const makeBuildTree = () => {
    const tree = makeTree();
    const page = tree.node('P0', 'PAGE', null);
    let seq = 0;
    Object.assign(tree.figmaCtx, {
      currentPage: page,
      createFrame: () => tree.node(`N:${(seq += 1)}`, 'FRAME', null, { x: 0, y: 0 }),
    });
    const handler = createBatchHandler(tree.figmaCtx, {
      create_frame: createCreateFrameHandler(tree.figmaCtx),
      reparent_nodes: createReparentNodesHandler(tree.figmaCtx),
      group_nodes: createGroupNodesHandler(tree.figmaCtx),
      rename_node: createRenameNodeHandler(tree.figmaCtx),
      set_position: createSetPositionHandler(tree.figmaCtx),
      set_fills: createSetFillsHandler(tree.figmaCtx),
    });
    return { ...tree, page, handler };
  };

  it('builds a nested tree in one batch, each op landing in what an earlier one made', async () => {
    const { page, store, handler } = makeBuildTree();

    const result = (await handler({
      ops: [
        { tool: 'create_frame', params: { name: 'Card', parentId: 'P0' } },
        { tool: 'create_frame', params: { name: 'Row', parentId: '$0' } },
        { tool: 'create_frame', params: { name: 'Cell', parentId: '$1' } },
        { tool: 'rename_node', params: { nodeId: '$2', name: 'Cell 1' } },
        { tool: 'set_position', params: { nodeId: '$1.nodeId', x: 8, y: 4 } },
      ],
    })) as BatchResult;

    expect(result.ok).toBe(true);
    const card = store.get('N:1')!;
    expect(ids(page)).toEqual(['N:1']);
    expect(ids(card)).toEqual(['N:2']);
    expect(ids(store.get('N:2')!)).toEqual(['N:3']);
    expect(store.get('N:3')!.name).toBe('Cell 1');
    expect(store.get('N:2')!).toMatchObject({ x: 8, y: 4 });
  });

  it('rolls the whole tree back when a later op fails, through the ids the references named', async () => {
    const { page, store, node, handler } = makeBuildTree();
    node('F', 'RECTANGLE', page, { fills: [] });
    const a = node('a', 'RECTANGLE', page);

    await expect(
      handler({
        ops: [
          { tool: 'create_frame', params: { name: 'Card', parentId: 'P0' } },
          { tool: 'create_frame', params: { name: 'Row', parentId: '$0' } },
          { tool: 'reparent_nodes', params: { nodeIds: ['a'], newParentId: '$1' } },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/op 3 \(set_fills\) failed, rolled back 3 applied op\(s\)/);

    expect(ids(page)).toEqual(['F', 'a']);
    expect(a.parent).toBe(page);
    expect([...store.keys()].filter(k => k.startsWith('N:'))).toEqual([]);
  });

  it('rolls back what ran when a reference names an id its op did not produce', async () => {
    const { page, store, handler } = makeBuildTree();

    await expect(
      handler({
        ops: [
          { tool: 'create_frame', params: { name: 'Card', parentId: 'P0' } },
          { tool: 'rename_node', params: { nodeId: '$0.styleId', name: 'x' } },
        ],
      }),
    ).rejects.toThrow(
      'batch: op 1 (rename_node) failed, rolled back 1 applied op(s): batch ops[1]: ' +
        'params.nodeId is "$0.styleId", but op 0 (create_frame) returned no styleId — name one ' +
        'of its ids instead: "$0.nodeId"',
    );
    expect(ids(page)).toEqual([]);
    expect([...store.keys()].filter(k => k.startsWith('N:'))).toEqual([]);
  });

  it('refuses a reference to its own or a later op before anything runs', async () => {
    const { page, handler } = makeBuildTree();

    await expect(
      handler({
        ops: [
          { tool: 'create_frame', params: { name: 'Card', parentId: '$1' } },
          { tool: 'create_frame', params: { name: 'Row', parentId: 'P0' } },
        ],
      }),
    ).rejects.toThrow('batch ops[0]: params.parentId is "$1", which names op 1');
    expect(ids(page)).toEqual([]);
  });

  it('checks a container against the file as it is when the op runs, naming the real op', async () => {
    // op 1 alone leaves G a child, and op 2 would take the last one: only the file as it stands
    // when op 2 is about to run shows that — op 1's destination did not exist before the batch.
    const { page, store, node, handler } = makeBuildTree();
    const group = node('G', 'GROUP', page);
    node('a', 'RECTANGLE', group);
    node('b', 'RECTANGLE', group);
    const target = node('T', 'FRAME', page);

    await expect(
      handler({
        ops: [
          { tool: 'create_frame', params: { name: 'Holder', parentId: 'P0' } },
          { tool: 'reparent_nodes', params: { nodeIds: ['a'], newParentId: '$0' } },
          { tool: 'reparent_nodes', params: { nodeIds: ['b'], newParentId: 'T' } },
        ],
      }),
    ).rejects.toThrow(
      'batch: op 2 (reparent_nodes) failed, rolled back 2 applied op(s): batch: op 2 ' +
        '(reparent_nodes) would empty GROUP G, which Figma then deletes',
    );

    expect(ids(group)).toEqual(['a', 'b']);
    expect(ids(target)).toEqual([]);
    expect(store.has('G')).toBe(true);
    expect([...store.keys()].filter(k => k.startsWith('N:'))).toEqual([]);
  });

  it('captures a deferred op just before it runs, so the undos unwind in order', async () => {
    // op 1 (captured up front) moves `a`; op 2 (deferred) takes it into a frame op 0 made. Undoing
    // op 2 has to put `a` back where op 1 left it, then op 1's undo restores the original x / y.
    const { page, store, node, handler } = makeBuildTree();
    node('F', 'RECTANGLE', page, { fills: [] });
    const a = node('a', 'RECTANGLE', page, { x: 1, y: 2 });
    node('b', 'RECTANGLE', page);

    await expect(
      handler({
        ops: [
          { tool: 'create_frame', params: { name: 'Holder', parentId: 'P0' } },
          { tool: 'set_position', params: { nodeId: 'a', x: 30, y: 40 } },
          { tool: 'reparent_nodes', params: { nodeIds: ['a'], newParentId: '$0' } },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/op 3 \(set_fills\) failed, rolled back 3 applied op\(s\)/);

    expect(ids(page)).toEqual(['F', 'a', 'b']);
    expect(a).toMatchObject({ x: 1, y: 2 });
    expect([...store.keys()].filter(k => k.startsWith('N:'))).toEqual([]);
  });

  it('leaves "$N" in text and names as the text it is', async () => {
    const { store, handler } = makeBuildTree();

    await handler({
      ops: [
        { tool: 'create_frame', params: { name: '$0', parentId: 'P0' } },
        { tool: 'rename_node', params: { nodeId: '$0', name: '$5' } },
      ],
    });
    expect(store.get('N:1')!.name).toBe('$5');
  });
});

describe('set_component_documentation in a batch', () => {
  const setUp = (init: Parameters<typeof fakeDocumented>[0]) => {
    const { figmaCtx, store } = makeWide();
    failingFrame(store);
    const node = fakeDocumented({ id: 'C:1', ...init });
    store.set('C:1', node as unknown as Record<string, unknown>);
    const handler = createBatchHandler(figmaCtx, {
      set_component_documentation: createSetComponentDocumentationHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    return { node, handler };
  };

  // Writing the old plain text back would lose the formatting; writing the old markdown back would
  // turn the literal "[x](y)" into a link. Each case needs a different one of the two.
  it.each([
    ['formatted', { descriptionMarkdown: '**Use** for [primary](https://a.com)\n\n- one\n- two' }],
    ['plain text that reads as markdown', { description: '[x](y)\n\n1. not a list' }],
    ['plain with underscores', { description: 'kbq-arrow_16\n\npt-icons_16' }],
  ])('rolls a %s description and its link back exactly', async (_, init) => {
    const { node, handler } = setUp({ ...init, documentationLinks: [{ uri: 'https://old.com' }] });
    const before = snapshotDocumentation(node);
    await expect(
      handler({
        ops: [
          {
            tool: 'set_component_documentation',
            params: {
              nodeId: 'C:1',
              description: 'replaced',
              documentationLinks: [{ uri: 'https://new.com' }],
              replaceFormatting: true,
            },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\)/);
    expect(snapshotDocumentation(node)).toEqual(before);
  });

  // The issue's flow over descriptions typed in Figma: read the plain text, edit it, write it back.
  // Sent as read, every paragraph would gain a blank line; the whole batch is refused instead.
  it('refuses a batch that would add blank lines to typed paragraphs, and leaves every one as it was', async () => {
    const { figmaCtx, store } = makeWide();
    const typed = (id: string) => {
      const node = fakeDocumented({ id, descriptionMarkdown: `${id}\\_16\n\ntags\n\npt\\_16` });
      store.set(id, node as unknown as Record<string, unknown>);
      return node;
    };
    const nodes = [typed('C:1'), typed('C:2')];
    const before = nodes.map(snapshotDocumentation);
    const handler = createBatchHandler(figmaCtx, {
      set_component_documentation: createSetComponentDocumentationHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: nodes.map(node => ({
          tool: 'set_component_documentation',
          params: {
            nodeId: node.id,
            description: node.description.replace('tags', 'sorted, tags'),
          },
        })),
      }),
    ).rejects.toThrow(
      /op 0 \(set_component_documentation\) failed, rolled back 0 applied op\(s\): .*paragraph breaks/,
    );
    expect(nodes.map(snapshotDocumentation)).toEqual(before);
  });

  it('refuses a node it cannot document before anything runs', async () => {
    const { handler } = setUp({});
    await expect(
      handler({
        ops: [
          { tool: 'set_component_documentation', params: { nodeId: 'X:404', description: 'x' } },
        ],
      }),
    ).rejects.toThrow(/node X:404 not found/);
  });
});

describe('style documentation links in a batch', () => {
  // The batch inverse records every field a style update can write, the link included, so a
  // rollback puts the link, the grids (colour and binding on them) and the labels back as they were.
  it('rolls update_grid_style and update_paint_style back, links and grids included', async () => {
    const { figmaCtx, store, styles } = makeWide();
    failingFrame(store);
    const grids = [
      { pattern: 'GRID', visible: true, sectionSize: 4, color: { r: 0, g: 1, b: 0, a: 0.5 } },
    ];
    const grid: Record<string, unknown> = {
      id: 'S:g',
      type: 'GRID',
      name: 'Layout',
      description: 'grid',
      documentationLinks: [{ uri: 'https://old.com/grid' }],
      layoutGrids: grids,
    };
    const paint: Record<string, unknown> = {
      id: 'S:p',
      type: 'PAINT',
      name: 'Brand',
      description: 'paint',
      documentationLinks: [],
      paints: [],
    };
    styles.set('S:g', grid);
    styles.set('S:p', paint);
    const handler = createBatchHandler(figmaCtx, {
      update_grid_style: createUpdateGridStyleHandler(figmaCtx),
      update_paint_style: createUpdatePaintStyleHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          {
            tool: 'update_grid_style',
            params: {
              styleId: 'S:g',
              name: 'Layout/2',
              description: 'changed',
              documentationLinks: [],
              grids: [{ pattern: 'GRID', visible: true, sectionSize: 16 }],
            },
          },
          {
            tool: 'update_paint_style',
            params: { styleId: 'S:p', documentationLinks: [{ uri: 'https://new.com' }] },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 2 applied op\(s\)/);
    expect(grid).toEqual({
      id: 'S:g',
      type: 'GRID',
      name: 'Layout',
      description: 'grid',
      documentationLinks: [{ uri: 'https://old.com/grid' }],
      layoutGrids: grids,
    });
    expect(paint.documentationLinks).toEqual([]);
  });

  it('rolls an update_text_style link back', async () => {
    const { figmaCtx, store, styles } = makeWide();
    failingFrame(store);
    const text: Record<string, unknown> = {
      id: 'S:t',
      type: 'TEXT',
      name: 'Body',
      description: '',
      documentationLinks: [{ uri: 'https://old.com/text' }],
      fontName: { family: 'Inter', style: 'Regular' },
      boundVariables: {},
      getStyleConsumersAsync: async () => [],
    };
    styles.set('S:t', text);
    // The text-style inverse loads the face before writing typography back.
    Object.assign(figmaCtx, { loadFontAsync: async () => undefined });
    const handler = createBatchHandler(figmaCtx, {
      update_text_style: createUpdateTextStyleHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          { tool: 'update_text_style', params: { styleId: 'S:t', documentationLinks: [] } },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\)/);
    expect(text.documentationLinks).toEqual([{ uri: 'https://old.com/text' }]);
  });

  // A face that cannot be loaded — a font that is not installed on this machine — must not stop a
  // batch from undoing a rename, a new description or a link: none of them is typography, so the
  // way back writes no typography and loads no face. On main the inverse recorded every field and
  // loaded the face to write them back, so the undo failed and the batch stayed half applied.
  it('undoes an update_text_style that wrote only labels without loading the font', async () => {
    const { figmaCtx, store, styles } = makeWide();
    failingFrame(store);
    const text: Record<string, unknown> = {
      id: 'S:t',
      type: 'TEXT',
      name: 'Body',
      description: 'orig',
      documentationLinks: [{ uri: 'https://old.com' }],
      fontName: { family: 'Not Installed', style: 'Regular' },
      fontSize: 18,
      boundVariables: {},
      getStyleConsumersAsync: async () => [],
    };
    styles.set('S:t', text);
    const loaded: unknown[] = [];
    Object.assign(figmaCtx, {
      loadFontAsync: async (f: unknown) => {
        loaded.push(f);
        throw new Error('font not available');
      },
    });
    const handler = createBatchHandler(figmaCtx, {
      update_text_style: createUpdateTextStyleHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          {
            tool: 'update_text_style',
            params: { styleId: 'S:t', name: 'Heading', description: 'new', documentationLinks: [] },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/^batch: op 1 \(set_fills\) failed, rolled back 1 applied op\(s\): /);
    expect([text.name, text.description, text.documentationLinks]).toEqual([
      'Body',
      'orig',
      [{ uri: 'https://old.com' }],
    ]);
    expect(loaded).toEqual([]);
  });

  // A literal is typography: its way back still loads the face, as the handler's own rollback does.
  it('still loads the font to undo a literal', async () => {
    const { figmaCtx, store, styles } = makeWide();
    failingFrame(store);
    const text: Record<string, unknown> = {
      id: 'S:t',
      type: 'TEXT',
      name: 'Body',
      fontName: { family: 'Inter', style: 'Regular' },
      fontSize: 18,
      boundVariables: {},
      setBoundVariable: () => undefined,
      getStyleConsumersAsync: async () => [],
    };
    styles.set('S:t', text);
    const loaded: unknown[] = [];
    Object.assign(figmaCtx, {
      loadFontAsync: async (f: unknown) => {
        loaded.push(f);
      },
    });
    const handler = createBatchHandler(figmaCtx, {
      update_text_style: createUpdateTextStyleHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [{ tool: 'update_text_style', params: { styleId: 'S:t', fontSize: 30 } }, FAIL],
      }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\)/);
    expect(text.fontSize).toBe(18);
    expect(loaded.length).toBeGreaterThan(0);
  });

  it('rolls back update_variable and a collection publishing flag', async () => {
    const { figmaCtx, store, variables, collections } = makeWide();
    failingFrame(store);
    const collection: Record<string, unknown> = {
      id: 'C:1',
      name: 'Colour',
      modes: [{ modeId: 'm1', name: 'Light' }],
      hiddenFromPublishing: true,
      renameMode: () => undefined,
    };
    collections.set('C:1', collection);
    const variable: Record<string, unknown> = {
      id: 'V:1',
      name: 'color/brand',
      description: 'orig',
      scopes: ['ALL_SCOPES'],
      hiddenFromPublishing: false,
      resolvedType: 'COLOR',
      remote: false,
    };
    variables.set('V:1', variable);
    const handler = createBatchHandler(figmaCtx, {
      update_variable: createUpdateVariableHandler(figmaCtx),
      update_variable_collection: createUpdateVariableCollectionHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          {
            tool: 'update_variable',
            params: {
              variableId: 'V:1',
              name: 'color/primary',
              description: 'new',
              scopes: ['FRAME_FILL'],
              hiddenFromPublishing: true,
            },
          },
          {
            tool: 'update_variable_collection',
            params: { collectionId: 'C:1', hiddenFromPublishing: false },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 2 applied op\(s\)/);
    expect(variable).toMatchObject({
      name: 'color/brand',
      description: 'orig',
      scopes: ['ALL_SCOPES'],
      hiddenFromPublishing: false,
    });
    expect(collection.hiddenFromPublishing).toBe(true);
  });

  // A rollback writes the old name back, and a name write resets hiddenFromPublishing to true in
  // Figma (measured): the rename and its undo both keep a published collection published.
  it('rolls a collection rename back without taking it out of the published library', async () => {
    const { figmaCtx, store, collections } = makeWide();
    failingFrame(store);
    let name = 'Colour';
    const collection: Record<string, unknown> = {
      id: 'C:1',
      modes: [{ modeId: 'm1', name: 'Light' }],
      hiddenFromPublishing: false,
      renameMode: () => undefined,
    };
    Object.defineProperty(collection, 'name', {
      get: () => name,
      set: (v: string) => {
        name = v;
        collection.hiddenFromPublishing = true;
      },
    });
    collections.set('C:1', collection);
    const handler = createBatchHandler(figmaCtx, {
      update_variable_collection: createUpdateVariableCollectionHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          { tool: 'update_variable_collection', params: { collectionId: 'C:1', name: 'Color' } },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\)/);
    expect([name, collection.hiddenFromPublishing]).toEqual(['Colour', false]);
  });

  it('rolls back set_annotations, a new category and a category edit', async () => {
    const { figmaCtx, store } = makeWide();
    failingFrame(store);
    const node = annotatedNode();
    node.annotations = [
      { label: 'p1\n\n\np2' },
      { labelMarkdown: 'p1\n\np2' },
      { label: 'kept', categoryId: '127:0' },
    ] as Annotation[];
    const before = JSON.stringify(node.annotations);
    const categories = new Map<
      string,
      {
        id: string;
        label: string;
        color: string;
        isPreset: boolean;
        setLabel: (l: string) => void;
        setColor: (c: string) => void;
        remove: () => void;
      }
    >();
    const makeCategory = (id: string, label: string, color: string, isPreset: boolean) => {
      const c = {
        id,
        label,
        color,
        isPreset,
        setLabel(l: string) {
          c.label = l;
          c.isPreset = false;
        },
        setColor(col: string) {
          c.color = col;
          c.isPreset = false;
        },
        remove() {
          categories.delete(id);
        },
      };
      categories.set(id, c);
      return c;
    };
    const custom = makeCategory('134:1', 'Analytics', 'teal', false);
    Object.assign(figmaCtx, {
      getNodeByIdAsync: async (id: string) => (id === '1:1' ? node : (store.get(id) ?? null)),
      annotations: {
        getAnnotationCategoryByIdAsync: async (id: string) => categories.get(id) ?? null,
        getAnnotationCategoriesAsync: async () => [...categories.values()],
        addAnnotationCategoryAsync: async ({ label, color }: { label: string; color: string }) =>
          makeCategory('134:9', label, color, false),
      },
    });
    makeCategory('127:0', 'Development', 'green', true);
    const handler = createBatchHandler(figmaCtx, {
      set_annotations: createSetAnnotationsHandler(figmaCtx),
      create_annotation_category: createCreateAnnotationCategoryHandler(figmaCtx),
      update_annotation_category: createUpdateAnnotationCategoryHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          { tool: 'create_annotation_category', params: { label: 'New', color: 'red' } },
          {
            tool: 'set_annotations',
            params: { nodeId: '1:1', annotations: [{ label: 'filed', categoryId: '$0' }] },
          },
          {
            tool: 'update_annotation_category',
            params: { categoryId: '134:1', label: 'Metrics', color: 'blue' },
          },
          FAIL,
        ],
      }),
    ).rejects.toThrow(/rolled back 3 applied op\(s\)/);
    expect(JSON.stringify(node.annotations)).toBe(before);
    expect(categories.has('134:9')).toBe(false);
    expect([custom.label, custom.color]).toEqual(['Analytics', 'teal']);
  });

  it("says a preset it renamed stays a custom category, and refuses to batch a category's deletion", async () => {
    const { figmaCtx, store } = makeWide();
    failingFrame(store);
    const preset = {
      id: '127:0',
      label: 'Development',
      color: 'green',
      isPreset: true,
      setLabel(l: string) {
        preset.label = l;
        preset.isPreset = false;
      },
      setColor(c: string) {
        preset.color = c;
        preset.isPreset = false;
      },
    };
    Object.assign(figmaCtx, {
      annotations: {
        getAnnotationCategoryByIdAsync: async (id: string) => (id === '127:0' ? preset : null),
      },
    });
    const handler = createBatchHandler(figmaCtx, {
      update_annotation_category: createUpdateAnnotationCategoryHandler(figmaCtx),
      set_fills: createSetFillsHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          { tool: 'update_annotation_category', params: { categoryId: '127:0', label: 'Dev' } },
          FAIL,
        ],
      }),
    ).rejects.toThrow(
      /annotation category 127:0 "Development" is no longer one of Figma's presets, and nothing makes it one again/,
    );
    expect(preset.label).toBe('Development');
    await expect(
      handler({ ops: [{ tool: 'delete_annotation_category', params: { categoryId: '127:0' } }] }),
    ).rejects.toThrow(/not batchable — a deleted category cannot be brought back under its id/);
  });

  it('rolls back add_measurement and update_measurement, and refuses to batch a deletion', async () => {
    const { figmaCtx } = makeWide();
    const pages = measuredPages();
    const { home, nodes } = pages;
    Object.defineProperty(figmaCtx, 'currentPage', { get: () => home, configurable: true });
    Object.assign(figmaCtx, {
      root: pages.figmaCtx.root,
      getNodeByIdAsync: pages.figmaCtx.getNodeByIdAsync,
    });
    home.addMeasurement(
      { node: nodes.get('1:1')!, side: 'TOP' },
      { node: nodes.get('1:2')!, side: 'TOP' },
      { freeText: 'kept' },
    );
    const shape = () =>
      JSON.stringify(
        home.list.map(x => [
          x.id,
          x.start.node.id,
          x.start.side,
          x.end.node.id,
          x.end.side,
          x.offset,
          x.freeText,
        ]),
      );
    const before = shape();
    const handler = createBatchHandler(figmaCtx, {
      add_measurement: createAddMeasurementHandler(figmaCtx),
      update_measurement: createUpdateMeasurementHandler(figmaCtx),
    });
    await expect(
      handler({
        ops: [
          {
            tool: 'add_measurement',
            params: { startNodeId: '1:1', startSide: 'LEFT', endNodeId: '1:2', endSide: 'LEFT' },
          },
          { tool: 'update_measurement', params: { measurementId: '$0', freeText: 'via ref' } },
          {
            tool: 'update_measurement',
            params: {
              measurementId: '9:0',
              offset: { type: 'OUTER', fixed: 8 },
              freeText: 'changed',
            },
          },
          // Refused by Figma only when it applies.
          {
            tool: 'add_measurement',
            params: { startNodeId: '1:1', startSide: 'RIGHT', endNodeId: '1:2', endSide: 'TOP' },
          },
        ],
      }),
    ).rejects.toThrow(
      /^batch: op 3 \(add_measurement\) failed, rolled back 3 applied op\(s\): .*must be on the same axis/,
    );
    expect(shape()).toBe(before);
    // An id no page has: the op's own refusal, not the inverse's.
    await expect(
      handler({
        ops: [{ tool: 'update_measurement', params: { measurementId: '9:99', freeText: 'x' } }],
      }),
    ).rejects.toThrow(
      /^batch: op 0 \(update_measurement\) failed, rolled back 0 applied op\(s\): update_measurement: no measurement 9:99 in this file$/,
    );
    await expect(
      handler({ ops: [{ tool: 'delete_measurement', params: { measurementId: '9:0' } }] }),
    ).rejects.toThrow(/not batchable — adding a measurement back mints a new id/);
  });
});

describe('batch references to a layer inside a clone ("$N[id]")', () => {
  /** A row (1:1) holding a label (1:2) and a cell (1:3) with a value (1:4), on page P0. */
  const makeRow = () => {
    const tree = makeTree();
    const page = tree.node('P0', 'PAGE', null);
    let seq = 0;
    const copyOf = (source: TreeNode, parent: TreeNode | null): TreeNode => {
      const copy = tree.node(`9:${(seq += 1)}`, String(source.type), parent, {
        clone: source.clone,
      });
      copy.name = source.name;
      for (const child of source.children ?? []) copyOf(child, copy);
      return copy;
    };
    function clone(this: TreeNode): TreeNode {
      return copyOf(this, page);
    }
    const row = tree.node('1:1', 'FRAME', page, { clone });
    tree.node('1:2', 'RECTANGLE', row, { fills: [] });
    const cell = tree.node('1:3', 'FRAME', row, { clone });
    tree.node('1:4', 'RECTANGLE', cell);
    Object.assign(tree.figmaCtx, {
      currentPage: page,
      createFrame: () => tree.node(`5:${(seq += 1)}`, 'FRAME', null, { x: 0, y: 0, clone }),
    });
    const handler = createBatchHandler(tree.figmaCtx, {
      clone_node: createCloneNodeHandler(tree.figmaCtx),
      create_frame: createCreateFrameHandler(tree.figmaCtx),
      reparent_nodes: createReparentNodesHandler(tree.figmaCtx),
      rename_node: createRenameNodeHandler(tree.figmaCtx),
      set_fills: createSetFillsHandler(tree.figmaCtx),
    });
    return { ...tree, page, row, handler };
  };
  const names = (n: TreeNode): unknown =>
    n.children === undefined ? n.name : [n.name, ...n.children.map(names)];

  it('edits the copy and leaves the original alone', async () => {
    const { page, handler } = makeRow();
    await handler({
      ops: [
        { tool: 'clone_node', params: { nodeId: '1:1' } },
        { tool: 'rename_node', params: { nodeId: '$0[1:2]', name: 'Label 2' } },
        { tool: 'rename_node', params: { nodeId: '$0[1:4]', name: 'Value 2' } },
        { tool: 'rename_node', params: { nodeId: '$0[1:1]', name: 'Row 2' } },
      ],
    });
    expect(page.children!.map(names)).toEqual([
      ['1:1', '1:2', ['1:3', '1:4']],
      ['Row 2', 'Label 2', ['1:3', 'Value 2']],
    ]);
  });

  it('finds the layers as they were when cloned, whatever a later op moves', async () => {
    const { page, handler } = makeRow();
    await handler({
      ops: [
        { tool: 'clone_node', params: { nodeId: '1:1' } },
        { tool: 'reparent_nodes', params: { nodeIds: ['1:2'], newParentId: 'P0' } },
        { tool: 'rename_node', params: { nodeId: '$0[1:2]', name: 'Label 2' } },
        { tool: 'rename_node', params: { nodeId: '$0[1:4]', name: 'Value 2' } },
      ],
    });
    expect(names(page.children![1]!)).toEqual(['1:1', 'Label 2', ['1:3', 'Value 2']]);
  });

  it('names a layer an earlier op in the batch made', async () => {
    const { page, handler } = makeRow();
    await handler({
      ops: [
        { tool: 'create_frame', params: { name: 'Card', parentId: 'P0' } },
        { tool: 'create_frame', params: { name: 'Title', parentId: '$0' } },
        { tool: 'clone_node', params: { nodeId: '$0' } },
        { tool: 'rename_node', params: { nodeId: '$2[$1]', name: 'Title 2' } },
      ],
    });
    expect(page.children!.slice(1).map(names)).toEqual([
      ['Card', ['Title']],
      ['Card', ['Title 2']],
    ]);
  });

  it('follows a layer through a copy of a copy, by the id it had first', async () => {
    const { page, handler } = makeRow();
    await handler({
      ops: [
        { tool: 'clone_node', params: { nodeId: '1:1' } },
        { tool: 'clone_node', params: { nodeId: '$0' } },
        { tool: 'clone_node', params: { nodeId: '$1' } },
        { tool: 'rename_node', params: { nodeId: '$2[1:4]', name: 'Value 4' } },
      ],
    });
    expect(page.children!.map(names)).toEqual([
      ['1:1', '1:2', ['1:3', '1:4']],
      ['1:1', '1:2', ['1:3', '1:4']],
      ['1:1', '1:2', ['1:3', '1:4']],
      ['1:1', '1:2', ['1:3', 'Value 4']],
    ]);
  });

  it('follows a layer through a copy of part of a copy', async () => {
    const { page, handler } = makeRow();
    const { results } = (await handler({
      ops: [
        { tool: 'clone_node', params: { nodeId: '1:1' } },
        { tool: 'clone_node', params: { nodeId: '$0[1:3]' } },
        { tool: 'rename_node', params: { nodeId: '$1[1:4]', name: 'Value 3' } },
      ],
    })) as { results: { nodeId: string }[] };
    const find = (n: TreeNode): TreeNode | undefined =>
      n.id === results[1]!.nodeId ? n : n.children?.map(find).find(Boolean);
    expect(names(find(page)!)).toEqual(['1:3', 'Value 3']);
  });

  it('refuses a layer reference it cannot read before anything runs', async () => {
    const { page, handler } = makeRow();
    await expect(
      handler({
        ops: [
          { tool: 'clone_node', params: { nodeId: '1:1' } },
          { tool: 'reparent_nodes', params: { nodeIds: ['$0[Label]'], newParentId: 'P0' } },
        ],
      }),
    ).rejects.toThrow(/nodeIds\[0\] is "\$0\[Label\]", which is not a reference/);
    expect(ids(page)).toEqual(['1:1']);
  });

  it('rolls the clone back when the layer is not inside the original', async () => {
    const { page, node, handler } = makeRow();
    node('1:9', 'RECTANGLE', page);
    await expect(
      handler({
        ops: [
          { tool: 'clone_node', params: { nodeId: '1:1' } },
          { tool: 'rename_node', params: { nodeId: '$0[1:9]', name: 'x' } },
        ],
      }),
    ).rejects.toThrow(/rolled back 1 applied op\(s\).*1:9 is not inside the node op 0 cloned/);
    expect(ids(page)).toEqual(['1:1', '1:9']);
  });
});
