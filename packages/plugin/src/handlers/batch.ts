import { type BatchResult, batchRefOrderError, type FlowStartingPoint } from '@figwright/shared';

import { isAnnotatable, restoreAnnotations } from '../annotations.js';
import type { SandboxHandlers, SandboxToolHandler } from '../dispatcher.js';
import {
  type DocumentationSnapshot,
  restoreDocumentation,
  snapshotDocumentation,
} from '../documentation.js';
import { GRID_TRACKS_OF, readTracks, TRACKS_UNREAD } from '../grid-tracks.js';
import { findMeasurement } from '../measurements.js';
import { ownValue } from '../own-value.js';
import { isRuntimeSpent } from '../runtime-ids.js';
import {
  captureOverrideGuard,
  type InstanceGuard,
  restoreOverrideGuard,
} from './batch-overrides.js';
import {
  copiedLayersWanted,
  mapCopiedLayers,
  opNeedsEarlierResults,
  resolveOpRefs,
} from './batch-refs.js';
import {
  type BindingSnapshot,
  captureBindings,
  captureGeometry,
  captureLayoutScope,
  captureOrder,
  capturePlacement,
  captureProps,
  captureText,
  type GeometrySnapshot,
  type LayoutScope,
  type LayoutWalks,
  type Placement,
  type PropsSnapshot,
  rebind,
  restoreGeometry,
  restoreLayoutDrift,
  restoreOrder,
  restoreProps,
  restoreText,
  same,
  type TextSnapshot,
  unbindAdded,
  writeIfDifferent,
  writeUnlessRebound,
} from './batch-snapshot.js';
import { resolveSharedParent } from './boolean-nodes.js';
import { propertyDisplayName, resolveComponentOwner } from './component-property.js';
import { findReplacePlan } from './find-replace-text.js';
import {
  assertFigmaEditor,
  assertKeyframeField,
  assertMotionAliases,
  isMotionNode,
  toPlainJson,
} from './motion-shared.js';
import { resolveDocumentedComponent } from './set-component-documentation.js';
import {
  keyframeDepthOf,
  assertKeyframeDepthTarget,
  transform3dTracksOf,
} from './set-transform-3d.js';
import {
  restoreStyle,
  restoreTextStyle,
  snapshotStyle,
  snapshotTextStyle,
  textStyleWriteScope,
  type TextStyleSnapshot,
} from './style-snapshot.js';
import { isTextLike, type TextLike } from './text-like.js';
import { captionHint, textHostOf } from './text-sublayer.js';
import { readFlows, sameFlows } from './update-flows.js';
import { renameCollection } from './update-variable-collection.js';
import {
  parseVariableFields,
  snapshotVariableFields,
  type VariableFields,
  variableFieldsResidue,
  writeVariableFields,
} from './variable-fields.js';

/**
 * Atomic batch: apply several invertible write ops as a unit. Two phases —
 *
 * 1. Capture (read-only): resolve every op's target and snapshot what undo needs. Any failure here
 *    aborts before a single mutation, so a bad op id never leaves the document half-changed.
 * 2. Apply: run the real write handlers in order; if one throws, undo the already-applied ops in
 *    reverse and reject. Reuses the existing handlers for apply so there is no second copy of the
 *    mutation logic — this module only adds the inverse (undo) for each invertible op.
 *
 * An op joins only if it has a faithful inverse — one that puts the document back as it was, not
 * merely the values the op wrote (see batch-snapshot.ts for what "as it was" was measured to take).
 * Ops that cannot be undone that way — anything that deletes a node, style, variable or property,
 * whose id cannot come back — are rejected at validate time with the reason (NON_BATCHABLE), and op
 * shapes that would lose an id (emptying a group Figma then deletes, a variant leaving its set) are
 * rejected at capture, before anything runs.
 */

/** Per-op inverse. `capture` runs before any mutation; `undo` restores the pre-op state on rollback. */
interface BatchInverse {
  /**
   * Read-only: validate the target and snapshot whatever `undo` will need. Throw to abort the
   * batch.
   */
  capture(figmaCtx: typeof figma, params: unknown): Promise<unknown>;
  /**
   * Restore the pre-op state. Receives the capture snapshot and the op's apply result. Resolves to
   * a note (a string) when something could not be put back exactly; anything else means it was.
   */
  undo(
    figmaCtx: typeof figma,
    params: unknown,
    captured: unknown,
    result: unknown,
  ): Promise<unknown>;
  /** Nodes the op writes: any instance containing one has its override list guarded. */
  touches?(params: unknown, captured: unknown): readonly string[];
  /**
   * The op writes a field `instance.overrides` never lists (batch-hidden.ts), so writing it back
   * leaves no mark to reset: the instance holding it is reset on undo regardless.
   */
  hidden?: true;
  /** Nodes whose box the op can change: the layout region around each is guarded against drift. */
  resizes?(params: unknown, captured: unknown): readonly string[];
  /** For ops that move nodes between containers: which nodes, and where to (null = a new one). */
  moves?(figmaCtx: typeof figma, params: unknown): Promise<Move>;
}

interface Move {
  nodeIds: readonly string[];
  destinationId: string | null;
}

type Bag = Record<string, unknown>;

const paramsOf = (params: unknown): Bag => (params ?? {}) as Bag;

const stringParam = (params: unknown, key: string, tool: string): string => {
  const value = paramsOf(params)[key];
  if (typeof value !== 'string') throw new TypeError(`batch/${tool}: ${key} must be a string`);
  return value;
};

const stringsParam = (params: unknown, key: string, tool: string): string[] => {
  const value = paramsOf(params)[key];
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) {
    throw new TypeError(`batch/${tool}: ${key} must be a string[]`);
  }
  return value as string[];
};

const nodeOf = async (figmaCtx: typeof figma, id: string, tool: string): Promise<BaseNode> => {
  const node = await figmaCtx.getNodeByIdAsync(id);
  if (node === null) throw new Error(`batch/${tool}: node ${id} not found`);
  return node;
};

/** The node, unless it is gone — an undo whose target vanished has nothing left to restore. */
const live = async (figmaCtx: typeof figma, id: string): Promise<BaseNode | null> => {
  const node = await figmaCtx.getNodeByIdAsync(id);
  return node === null || (node as { removed?: boolean }).removed === true ? null : node;
};

const notesOf = (notes: readonly unknown[]): string | undefined => {
  const text = notes.filter((n): n is string => typeof n === 'string');
  return text.length === 0 ? undefined : text.join('; ');
};

// ── Single-node properties ───────────────────────────────────────────────────

interface PropsState {
  id: string;
  props: PropsSnapshot;
  text: TextSnapshot | null;
}

interface PropsOptions {
  /** The params key naming the node (default `nodeId`). */
  idKey?: string;
  /** Node fields whose variable bindings the write can drop (default: `props` themselves). */
  bindings?: readonly string[];
  /** Whether the write can change the node's box (and so move its neighbours). */
  resizes?: boolean;
  /** Whether the props are fields `instance.overrides` never lists (BatchInverse.hidden). */
  hidden?: boolean;
}

/**
 * Single-node op: snapshot `props` (plus the styles and bindings they carry) and restore them on
 * undo. props[0] is required. A TEXT node's fills live per run, so a fills write on text also
 * snapshots the runs.
 */
const propsInverse = (
  tool: string,
  props: readonly string[],
  opts: PropsOptions = {},
): BatchInverse => ({
  async capture(figmaCtx, params) {
    const id = stringParam(params, opts.idKey ?? 'nodeId', tool);
    const node = await nodeOf(figmaCtx, id, tool);
    const required = props[0]!;
    if (!(required in node)) throw new Error(`batch/${tool}: node ${id} has no ${required}`);
    const state: PropsState = {
      id,
      props: await captureProps(figmaCtx, node, props, opts.bindings ?? props),
      text: isTextLike(node) && props.includes('fills') ? await captureText(figmaCtx, node) : null,
    };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    const { id, props: snapshot, text } = captured as PropsState;
    const node = await live(figmaCtx, id);
    if (node === null) return undefined;
    await restoreProps(node, snapshot);
    return text === null ? undefined : restoreText(figmaCtx, node as TextLike, text);
  },
  touches: (_params, captured) => [(captured as PropsState).id],
  ...(opts.resizes === true && {
    resizes: (_params: unknown, captured: unknown) => [(captured as PropsState).id],
  }),
  ...(opts.hidden === true && { hidden: true as const }),
});

const STROKE_WEIGHTS = [
  'strokeWeight',
  'strokeTopWeight',
  'strokeRightWeight',
  'strokeBottomWeight',
  'strokeLeftWeight',
];
const CORNERS = [
  'cornerRadius',
  'cornerSmoothing',
  'topLeftRadius',
  'topRightRadius',
  'bottomRightRadius',
  'bottomLeftRadius',
];

// ── Text ─────────────────────────────────────────────────────────────────────

interface TextState {
  id: string;
  text: TextSnapshot;
}

/** Text op: snapshot the node's characters, every run and its node-level settings. */
/**
 * The text a text op edits: the node, or a FigJam sticky / shape / table cell / connector's
 * sublayer. The sublayer carries every run field and setter the snapshot reads and writes, and
 * lacks only what the snapshot already takes as optional — a box and node-level bindings
 * (measured).
 */
const editedText = (node: BaseNode | null, sublayers: boolean): TextLike | null => {
  if (node === null) return null;
  if (isTextLike(node)) return node;
  return sublayers ? (textHostOf(node) as unknown as TextLike | null) : null;
};

/** `sublayers`: the tool edits a FigJam caption too (set_text does; the range tools do not). */
const textInverse = (tool: string, sublayers = false): BatchInverse => ({
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'nodeId', tool);
    const node = await nodeOf(figmaCtx, id, tool);
    const text = editedText(node, sublayers);
    if (text === null) {
      throw new Error(
        sublayers
          ? `batch/${tool}: node ${id} is not a TEXT node, text on a path, or a FigJam sticky, ` +
              'shape with text, table cell or connector'
          : `batch/${tool}: node ${id} is not a TEXT node or text on a path${captionHint(node)}`,
      );
    }
    const state: TextState = { id, text: await captureText(figmaCtx, text) };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    const { id, text } = captured as TextState;
    const edited = editedText(await live(figmaCtx, id), sublayers);
    return edited === null ? undefined : restoreText(figmaCtx, edited, text);
  },
  touches: (_params, captured) => [(captured as TextState).id],
  resizes: (_params, captured) => [(captured as TextState).id],
});

interface TextPropertiesState extends TextState {
  /** Present when the op can resize the box: what a resize disturbs beyond the text itself. */
  box: { geometry: GeometrySnapshot; bindings: BindingSnapshot } | null;
}

const BOX_PARAMS = ['width', 'height', 'textAutoResize', 'textTruncation', 'maxLines'] as const;

/**
 * Set_text_properties: a text op that can also resize the box — and a resize turns a FILL / HUG
 * axis FIXED and drops a width / height variable binding (measured), neither of which the text
 * snapshot holds. So a box-touching op also takes the geometry and those bindings, as resize_nodes
 * does. A box the rollback cannot put back at its size — inside an instance Figma ignores the
 * resize (auto height on a fixed box, say, whose undo would need one) — is reported by the restore,
 * not refused up front: the op itself lands as it would outside a batch.
 */
const textPropertiesInverse: BatchInverse = {
  ...textInverse('set_text_properties'),
  async capture(figmaCtx, params) {
    const captured = (await textInverse('set_text_properties').capture(
      figmaCtx,
      params,
    )) as TextState;
    const node = await figmaCtx.getNodeByIdAsync(captured.id);
    const touchesBox = BOX_PARAMS.some(k => paramsOf(params)[k] !== undefined);
    const state: TextPropertiesState = {
      ...captured,
      box:
        node?.type === 'TEXT' && touchesBox
          ? {
              geometry: captureGeometry(node),
              bindings: await captureBindings(figmaCtx, node, ['width', 'height']),
            }
          : null,
    };
    return state;
  },
  async undo(figmaCtx, params, captured, result) {
    const { box } = captured as TextPropertiesState;
    const node = box === null ? null : await live(figmaCtx, box.geometry.id);
    if (box !== null && node !== null) {
      unbindAdded(node, box.bindings);
      restoreGeometry(node as SceneNode, box.geometry);
    }
    const note = await textInverse('set_text_properties').undo(figmaCtx, params, captured, result);
    if (box !== null && node !== null) rebind(node, box.bindings);
    return note;
  },
};

/** Find_replace_text rewrites every matching TEXT node under a scope; snapshot exactly those. */
const findReplaceInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const { matches } = await findReplacePlan(figmaCtx, params, 'batch/find_replace_text');
    return Promise.all(
      matches.map(async t => ({ id: t.id, text: await captureText(figmaCtx, t) })),
    );
  },
  async undo(figmaCtx, _params, captured) {
    const notes: unknown[] = [];
    /* eslint-disable no-await-in-loop -- font loads and style setters are awaited per node */
    for (const { id, text } of captured as TextState[]) {
      const node = await live(figmaCtx, id);
      if (isTextLike(node)) notes.push(await restoreText(figmaCtx, node, text));
    }
    /* eslint-enable no-await-in-loop */
    return notesOf(notes);
  },
  touches: (_params, captured) => (captured as TextState[]).map(t => t.id),
  resizes: (_params, captured) => (captured as TextState[]).map(t => t.id),
};

// ── Multi-node ops ───────────────────────────────────────────────────────────

const snapshotIds = (captured: unknown): string[] => (captured as { id: string }[]).map(s => s.id);

/** Multi-node op: snapshot per applicable node via `read`, restore via `write` on undo. */
const nodesSnapshot = (
  tool: string,
  read: (node: SceneNode) => Record<string, unknown> | null,
  write: (node: SceneNode, snap: Record<string, unknown>) => void,
  opts: { resizes?: boolean } = {},
): BatchInverse => {
  return {
    async capture(figmaCtx, params) {
      const nodeIds = stringsParam(params, 'nodeIds', tool);
      const nodes = await Promise.all(nodeIds.map(async id => figmaCtx.getNodeByIdAsync(id)));
      const snaps: { id: string; snap: Record<string, unknown> }[] = [];
      nodes.forEach((node, i) => {
        if (node === null) return;
        const snap = read(node as SceneNode);
        if (snap !== null) snaps.push({ id: nodeIds[i]!, snap });
      });
      return snaps;
    },
    async undo(figmaCtx, _params, captured) {
      const snaps = captured as { id: string; snap: Record<string, unknown> }[];
      const nodes = await Promise.all(snaps.map(async s => live(figmaCtx, s.id)));
      nodes.forEach((node, i) => {
        if (node !== null) write(node as SceneNode, snaps[i]!.snap);
      });
      return undefined;
    },
    touches: (_params, captured) => snapshotIds(captured),
    ...(opts.resizes === true && {
      resizes: (_params: unknown, captured: unknown) => snapshotIds(captured),
    }),
  };
};

interface ResizeState {
  geometry: GeometrySnapshot;
  bindings: BindingSnapshot;
}

/**
 * Resize_nodes: `resize()` flips HUG/FILL to FIXED and pushes constrained children. Put the box
 * back through the geometry snapshot (which never re-applies constraints), re-bind width/height;
 * the layout guard puts back whatever the constraints pushed.
 */
const resizeNodesInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const nodeIds = stringsParam(params, 'nodeIds', 'resize_nodes');
    const nodes = await Promise.all(nodeIds.map(async id => figmaCtx.getNodeByIdAsync(id)));
    const resizable = nodes.filter(
      (node): node is SceneNode =>
        node !== null && typeof (node as { resize?: unknown }).resize === 'function',
    );
    return Promise.all(
      resizable.map(async (node): Promise<ResizeState> => ({
        geometry: captureGeometry(node),
        bindings: await captureBindings(figmaCtx, node, ['width', 'height']),
      })),
    );
  },
  async undo(figmaCtx, _params, captured) {
    /* eslint-disable no-await-in-loop -- re-binding resolves variables one node at a time */
    for (const { geometry, bindings } of captured as ResizeState[]) {
      const node = await live(figmaCtx, geometry.id);
      if (node === null) continue;
      unbindAdded(node, bindings);
      restoreGeometry(node as SceneNode, geometry);
      rebind(node, bindings);
    }
    /* eslint-enable no-await-in-loop */
    return undefined;
  },
  touches: (_params, captured) => (captured as ResizeState[]).map(s => s.geometry.id),
  resizes: (_params, captured) => (captured as ResizeState[]).map(s => s.geometry.id),
};

/** Batch_rename_nodes: the names of the nodes it will rename (the handler's own filter). */
const batchRenameInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const renames = paramsOf(params).renames;
    if (!Array.isArray(renames)) {
      throw new TypeError('batch/batch_rename_nodes: renames must be an array');
    }
    const ids = (renames as { nodeId?: unknown; name?: unknown }[])
      .filter(r => typeof r?.nodeId === 'string' && typeof r.name === 'string')
      .map(r => r.nodeId as string);
    const nodes = await Promise.all(ids.map(async id => figmaCtx.getNodeByIdAsync(id)));
    return nodes.flatMap(n => (n === null ? [] : [{ id: n.id, name: n.name }]));
  },
  async undo(figmaCtx, _params, captured) {
    const snaps = captured as { id: string; name: string }[];
    const nodes = await Promise.all(snaps.map(async s => live(figmaCtx, s.id)));
    nodes.forEach((node, i) => {
      if (node !== null) writeIfDifferent(node, 'name', snaps[i]!.name);
    });
    return undefined;
  },
  touches: (_params, captured) => (captured as { id: string }[]).map(s => s.id),
};

// ── Tree structure ───────────────────────────────────────────────────────────

interface Rehome {
  placements: Placement[];
  orders: { parentId: string; order: string[] }[];
}

/**
 * Snapshot every moved node's placement and the child order of every container involved — each
 * node's current parent, then `also` (the destination) — so undo can rebuild each container.
 */
const captureRehome = (
  nodes: readonly SceneNode[],
  also: readonly (BaseNode & ChildrenMixin)[],
): Rehome => {
  const containers = new Map<string, BaseNode & ChildrenMixin>();
  for (const n of nodes) {
    if (n.parent !== null) containers.set(n.parent.id, n.parent as BaseNode & ChildrenMixin);
  }
  for (const c of also) containers.set(c.id, c);
  return {
    placements: nodes.map(capturePlacement),
    orders: [...containers.values()].map(c => ({ parentId: c.id, order: captureOrder(c) })),
  };
};

/**
 * Put every moved node back: rebuild each container's order (which re-inserts a node into the
 * container it left), then each node's box and name — leaving a container resets both (leaving
 * auto-layout drops the position; leaving a variant set renames the component).
 */
const undoRehome = async (figmaCtx: typeof figma, rehome: Rehome): Promise<void> => {
  /* eslint-disable no-await-in-loop -- containers are rebuilt one after another */
  for (const { parentId, order } of rehome.orders) await restoreOrder(figmaCtx, parentId, order);
  /* eslint-enable no-await-in-loop */
  const nodes = await Promise.all(rehome.placements.map(async p => live(figmaCtx, p.geometry.id)));
  rehome.placements.forEach((p, i) => {
    const node = nodes[i];
    if (node === null || node === undefined) {
      throw new Error(`node ${p.geometry.id} no longer exists to be put back`);
    }
    restoreGeometry(node as SceneNode, p.geometry);
    writeIfDifferent(node, 'name', p.name);
  });
};

/**
 * A variant leaving its set is renamed and changes the set's variant properties; the rename was
 * measured to be undoable, the rest was not, so it is refused rather than guessed at.
 */
const refuseVariantLeaving = (
  tool: string,
  nodes: readonly SceneNode[],
  destinationId: string | null,
): void => {
  for (const n of nodes) {
    if (n.parent?.type === 'COMPONENT_SET' && n.parent.id !== destinationId) {
      throw new Error(
        `batch/${tool}: ${n.id} is a variant of ${n.parent.id} — taking it out of its set rewrites ` +
          'its name and the variant properties of the set, which has no faithful inverse',
      );
    }
  }
};

const parentIds = (rehome: Rehome): string[] => rehome.orders.map(o => o.parentId);

interface ReparentState {
  rehome: Rehome;
}

const reparentInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const destinationId = stringParam(params, 'newParentId', 'reparent_nodes');
    const destination = await nodeOf(figmaCtx, destinationId, 'reparent_nodes');
    if (!('appendChild' in destination)) {
      throw new Error(`batch/reparent_nodes: ${destinationId} cannot contain children`);
    }
    const ids = stringsParam(params, 'nodeIds', 'reparent_nodes');
    const nodes = (await Promise.all(ids.map(async id => figmaCtx.getNodeByIdAsync(id)))).filter(
      (n): n is SceneNode => n !== null && 'parent' in n && n.parent !== null,
    );
    refuseVariantLeaving('reparent_nodes', nodes, destinationId);
    const state: ReparentState = {
      rehome: captureRehome(nodes, [destination as BaseNode & ChildrenMixin]),
    };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    await undoRehome(figmaCtx, (captured as ReparentState).rehome);
    return undefined;
  },
  resizes: (_params, captured) => {
    const { rehome } = captured as ReparentState;
    return [...parentIds(rehome), ...rehome.placements.map(p => p.geometry.id)];
  },
  moves: async (_figmaCtx, params) => ({
    nodeIds: stringsParam(params, 'nodeIds', 'reparent_nodes'),
    destinationId: stringParam(params, 'newParentId', 'reparent_nodes'),
  }),
};

/** The nodes group_nodes will group — the handler's own filter — and the parent it groups under. */
const groupTargets = async (
  figmaCtx: typeof figma,
  params: unknown,
): Promise<{ nodes: SceneNode[]; parent: BaseNode & ChildrenMixin }> => {
  const ids = stringsParam(params, 'nodeIds', 'group_nodes');
  const nodes = (await Promise.all(ids.map(async id => figmaCtx.getNodeByIdAsync(id)))).filter(
    (n): n is SceneNode => n !== null && 'parent' in n,
  );
  const parent = nodes[0]?.parent;
  if (parent === null || parent === undefined || !('appendChild' in parent)) {
    throw new Error('batch/group_nodes: no valid nodes to group, or no groupable parent');
  }
  return { nodes, parent: parent as BaseNode & ChildrenMixin };
};

/** The node an op created (its result's `nodeId`), or null when it reports none or is gone. */
const createdBy = async (figmaCtx: typeof figma, result: unknown): Promise<BaseNode | null> => {
  const id = (result as { nodeId?: unknown } | null)?.nodeId;
  return typeof id === 'string' ? live(figmaCtx, id) : null;
};

/**
 * Remove the container an op created once its rollback has emptied it. Figma deletes a group or a
 * repeat group itself when its last child leaves; one emptied some other way may linger.
 *
 * Takes the node, looked up by the caller before the rollback moved its children out, rather than
 * its id: looking up a deleted node's id goes to Figma's server (measured 0.2–0.7 s), and in a file
 * in a background tab that lookup can hang for 10 s and throw "Unable to establish connection to
 * Figma" instead of answering null (measured, in Figma Design and FigJam alike) — which failed the
 * whole rollback. The reference reads `removed` at once.
 */
const removeIfEmptied = (node: BaseNode | null): void => {
  if (node === null || node.removed) return;
  if ('children' in node && (node as ChildrenMixin).children.length === 0) node.remove();
};

const groupInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const { nodes, parent } = await groupTargets(figmaCtx, params);
    refuseVariantLeaving('group_nodes', nodes, parent.id);
    const state: ReparentState = { rehome: captureRehome(nodes, [parent]) };
    return state;
  },
  async undo(figmaCtx, _params, captured, result) {
    const container = await createdBy(figmaCtx, result);
    await undoRehome(figmaCtx, (captured as ReparentState).rehome);
    removeIfEmptied(container);
    return undefined;
  },
  resizes: (_params, captured) => parentIds((captured as ReparentState).rehome),
  moves: async (figmaCtx, params) => {
    const { nodes, parent } = await groupTargets(figmaCtx, params);
    return { nodeIds: nodes.map(n => n.id), destinationId: parent.id };
  },
};

/** The nodes repeat_nodes would wrap, resolved exactly as its handler resolves them. */
const repeatTargets = async (
  figmaCtx: typeof figma,
  params: unknown,
): Promise<{ nodes: SceneNode[]; parent: BaseNode & ChildrenMixin }> => {
  const ids = [...new Set(stringsParam(params, 'nodeIds', 'repeat_nodes'))];
  const { nodes, parent } = await resolveSharedParent(figmaCtx, ids, 'batch/repeat_nodes');
  return { nodes, parent };
};

/**
 * Repeat_nodes, undone like group_nodes: the content goes back where it was and the emptied repeat
 * group is removed. Ungrouping keeps every child's id and place (measured), so nothing else moves.
 */
const repeatInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const { nodes, parent } = await repeatTargets(figmaCtx, params);
    refuseVariantLeaving('repeat_nodes', nodes, parent.id);
    const state: ReparentState = { rehome: captureRehome(nodes, [parent]) };
    return state;
  },
  async undo(figmaCtx, _params, captured, result) {
    const container = await createdBy(figmaCtx, result);
    await undoRehome(figmaCtx, (captured as ReparentState).rehome);
    removeIfEmptied(container);
    return undefined;
  },
  resizes: (_params, captured) => parentIds((captured as ReparentState).rehome),
  moves: async (figmaCtx, params) => {
    const { nodes, parent } = await repeatTargets(figmaCtx, params);
    return { nodeIds: nodes.map(n => n.id), destinationId: parent.id };
  },
};

interface ComplexStrokeState {
  id: string;
  complex: ComplexStrokeProperties;
  widths: VariableWidthStrokeProperties;
}

/** A width profile as the setter takes it back: a preset by name alone, CUSTOM with its points. */
const writableWidths = (w: VariableWidthStrokeProperties): VariableWidthStrokeProperties =>
  w.widthProfile === 'CUSTOM'
    ? { widthProfile: 'CUSTOM', variableWidthPoints: w.variableWidthPoints }
    : { widthProfile: w.widthProfile };

/**
 * Set_complex_stroke: put both stroke properties back. A brush can only be set once its kind is
 * loaded, so that happens at capture; a CUSTOM brush cannot be set through the API at all, so a
 * node carrying one is refused rather than left changed.
 */
const complexStrokeInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const tool = 'set_complex_stroke';
    const id = stringParam(params, 'nodeId', tool);
    const node = await nodeOf(figmaCtx, id, tool);
    if (!('complexStrokeProperties' in node)) {
      throw new Error(`batch/${tool}: node ${id} has no stroke to restyle`);
    }
    const target = node as BaseNode & ComplexStrokesMixin;
    const complex = target.complexStrokeProperties;
    if (complex.type === 'BRUSH') {
      if (complex.brushName === 'CUSTOM') {
        throw new Error(
          `batch/${tool}: node ${id} has a custom brush, which the plugin API cannot set back — ` +
            'run this outside the batch',
        );
      }
      await figmaCtx.loadBrushesAsync(complex.brushType);
    }
    const state: ComplexStrokeState = {
      id,
      complex,
      widths: target.variableWidthStrokeProperties ?? { widthProfile: 'UNIFORM' },
    };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    const { id, complex, widths } = captured as ComplexStrokeState;
    const node = (await live(figmaCtx, id)) as (BaseNode & ComplexStrokesMixin) | null;
    if (node === null) return undefined;
    // Width first, then the brush — the order the handler writes them in.
    if (!same(node.variableWidthStrokeProperties, widths)) {
      node.variableWidthStrokeProperties = writableWidths(widths);
    }
    if (!same(node.complexStrokeProperties, complex)) node.complexStrokeProperties = complex;
    return undefined;
  },
  touches: (_params, captured) => [(captured as ComplexStrokeState).id],
  hidden: true,
};

interface VectorState {
  id: string;
  network: VectorNetwork;
  widths: VariableWidthStrokeProperties | null;
}

/**
 * Set_vector: the network goes back whole — it is the one form that keeps per-vertex caps, joins
 * and corner radii and the regions' own fills — and so does a width profile, which a redraw drops
 * when the new network branches.
 */
const vectorInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const tool = 'set_vector';
    const id = stringParam(params, 'nodeId', tool);
    const node = await nodeOf(figmaCtx, id, tool);
    if (node.type !== 'VECTOR') throw new Error(`batch/${tool}: node ${id} is not a VECTOR`);
    const state: VectorState = {
      id,
      network: node.vectorNetwork,
      widths: node.variableWidthStrokeProperties ?? null,
    };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    const { id, network, widths } = captured as VectorState;
    const node = (await live(figmaCtx, id)) as VectorNode | null;
    if (node === null) return undefined;
    await node.setVectorNetworkAsync(network);
    if (widths !== null && !same(node.variableWidthStrokeProperties, widths)) {
      node.variableWidthStrokeProperties = writableWidths(widths);
    }
    return undefined;
  },
  touches: (_params, captured) => [(captured as VectorState).id],
  resizes: (_params, captured) => [(captured as VectorState).id],
};

/** Outline_stroke adds a vector beside its source and leaves the source alone: undo removes it. */
const outlineInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const tool = 'outline_stroke';
    const id = stringParam(params, 'nodeId', tool);
    const node = await nodeOf(figmaCtx, id, tool);
    if (!('outlineStroke' in node)) throw new Error(`batch/${tool}: node ${id} has no stroke`);
    return { parentId: node.parent?.id ?? null };
  },
  async undo(figmaCtx, _params, _captured, result) {
    (await createdBy(figmaCtx, result))?.remove();
    return undefined;
  },
  // A vector added to an auto-layout parent takes a place in its flow.
  resizes: (_params, captured) => {
    const parentId = (captured as { parentId: string | null }).parentId;
    return parentId === null ? [] : [parentId];
  },
};

const strokeProps = propsInverse(
  'set_strokes',
  [
    'strokes',
    ...STROKE_WEIGHTS.slice(0, 1),
    'strokeAlign',
    'dashPattern',
    'strokeCap',
    'strokeJoin',
    'strokeMiterLimit',
    ...STROKE_WEIGHTS.slice(1),
  ],
  { bindings: STROKE_WEIGHTS, resizes: true },
);

interface StrokesState {
  props: unknown;
  /** A vector's network, when its caps or joins differ by vertex: one value overwrites them all. */
  network: { id: string; value: VectorNetwork } | null;
}

/**
 * Set_strokes: the node's stroke fields — and, when the write sets one cap or join on a vector
 * whose vertices differ (Figma reports `mixed`, which cannot be written back), its network, the
 * only place those per-vertex values live.
 */
const strokesInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const props = await strokeProps.capture(figmaCtx, params);
    const p = params as { nodeId: string; strokeCap?: unknown; strokeJoin?: unknown };
    let network: StrokesState['network'] = null;
    if (p.strokeCap !== undefined || p.strokeJoin !== undefined) {
      const node = await figmaCtx.getNodeByIdAsync(p.nodeId);
      if (
        node?.type === 'VECTOR' &&
        (typeof node.strokeCap === 'symbol' || typeof node.strokeJoin === 'symbol')
      ) {
        network = { id: node.id, value: node.vectorNetwork };
      }
    }
    const state: StrokesState = { props, network };
    return state;
  },
  async undo(figmaCtx, params, captured, result) {
    const { props, network } = captured as StrokesState;
    if (network !== null) {
      const node = (await live(figmaCtx, network.id)) as VectorNode | null;
      if (node !== null) await node.setVectorNetworkAsync(network.value);
    }
    return strokeProps.undo(figmaCtx, params, props, result);
  },
  touches: (params, captured) => strokeProps.touches!(params, (captured as StrokesState).props),
  resizes: (params, captured) => strokeProps.resizes!(params, (captured as StrokesState).props),
};

interface CombineState extends ReparentState {
  /** Each component's own property ids before it joined the set. */
  properties: { id: string; keys: string[] }[];
}

/**
 * Combine_as_variants. Taking the components back out of the set restores their names and their own
 * property ids (measured), but hands every component a copy of the set's shared properties — one
 * that never had a property comes back with its sibling's (measured). Those extras go.
 */
const combineInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const ids = stringsParam(params, 'nodeIds', 'combine_as_variants');
    const nodes = await Promise.all(
      ids.map(async id => nodeOf(figmaCtx, id, 'combine_as_variants')),
    );
    for (const n of nodes) {
      if (n.type !== 'COMPONENT') {
        throw new Error(`batch/combine_as_variants: node ${n.id} is a ${n.type}, not a COMPONENT`);
      }
    }
    const components = nodes as ComponentNode[];
    refuseVariantLeaving('combine_as_variants', components, null);
    const parentId = paramsOf(params).parentId;
    const also =
      typeof parentId === 'string'
        ? [(await nodeOf(figmaCtx, parentId, 'combine_as_variants')) as BaseNode & ChildrenMixin]
        : [];
    const state: CombineState = {
      rehome: captureRehome(components, also),
      properties: components.map(c => ({
        id: c.id,
        keys: Object.keys(c.componentPropertyDefinitions),
      })),
    };
    return state;
  },
  async undo(figmaCtx, _params, captured, result) {
    const s = captured as CombineState;
    const set = await createdBy(figmaCtx, result);
    await undoRehome(figmaCtx, s.rehome);
    removeIfEmptied(set);
    const components = await Promise.all(s.properties.map(async p => live(figmaCtx, p.id)));
    s.properties.forEach((p, i) => {
      const component = components[i] as ComponentNode | null | undefined;
      if (component === null || component === undefined) return;
      for (const key of Object.keys(component.componentPropertyDefinitions)) {
        if (!p.keys.includes(key)) component.deleteComponentProperty(key);
      }
    });
    return undefined;
  },
  resizes: (_params, captured) => parentIds((captured as CombineState).rehome),
  moves: async (_figmaCtx, params) => ({
    nodeIds: stringsParam(params, 'nodeIds', 'combine_as_variants'),
    destinationId: null,
  }),
};

interface OrderState {
  ids: string[];
  orders: { parentId: string; order: string[] }[];
}

const reorderInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const ids = stringsParam(params, 'nodeIds', 'reorder_nodes');
    const nodes = await Promise.all(ids.map(async id => figmaCtx.getNodeByIdAsync(id)));
    const parents = new Map<string, BaseNode & ChildrenMixin>();
    for (const n of nodes) {
      const parent = n !== null && 'parent' in n ? n.parent : null;
      if (parent !== null && 'insertChild' in parent) {
        parents.set(parent.id, parent as BaseNode & ChildrenMixin);
      }
    }
    const state: OrderState = {
      ids,
      orders: [...parents.values()].map(p => ({ parentId: p.id, order: captureOrder(p) })),
    };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    /* eslint-disable no-await-in-loop -- containers are rebuilt one after another */
    for (const { parentId, order } of (captured as OrderState).orders) {
      await restoreOrder(figmaCtx, parentId, order);
    }
    /* eslint-enable no-await-in-loop */
    return undefined;
  },
  touches: (_params, captured) => (captured as OrderState).ids,
};

// ── Layout ───────────────────────────────────────────────────────────────────

/**
 * What set_auto_layout can write, in restore order: counts before the track arrays they size, wrap
 * before the wrap-only cross-axis fields. Grid tracks go back as whole arrays — measured: shrinking
 * the column count and growing it back turns a FIXED track FLEX, and assigning the array restores
 * it.
 */
const AUTO_LAYOUT_PROPS = [
  'layoutWrap',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'itemSpacing',
  'counterAxisSpacing',
  'primaryAxisAlignItems',
  'counterAxisAlignItems',
  'counterAxisAlignContent',
  'itemReverseZIndex',
  'strokesIncludedInLayout',
];
const GRID_PROPS = [
  'gridRowCount',
  'gridColumnCount',
  'gridRowSizes',
  'gridColumnSizes',
  'gridRowGap',
  'gridColumnGap',
];
const isTrackSizes = (key: string): boolean => key === 'gridRowSizes' || key === 'gridColumnSizes';

const GRID_TRACKS_REOPEN =
  "Figma's plugin runtime has run out of callback ids for this plugin session, which every grid " +
  'track read spends; ask the user to close and reopen the Figwright plugin, then retry.';

/**
 * Tracks as Figma will take them back. A HUG track reads with `value: 1`, but a written track that
 * carries a value is taken as FIXED — `{ type: 'HUG', value: 1 }` reads back FIXED 1, on rows and
 * columns alike (measured) — so a HUG goes back without one. FIXED and FLEX keep theirs: a FLEX
 * written without a value reads back FLEX 1.
 */
const writableTracks = (tracks: unknown): unknown =>
  Array.isArray(tracks)
    ? tracks.map(t =>
        typeof t === 'object' && t !== null && (t as { type?: unknown }).type === 'HUG'
          ? { type: 'HUG' }
          : t,
      )
    : tracks;

/**
 * A grid field back to its captured value, write-if-different. Comparing track sizes reads the live
 * tracks; if the runtime has run out of callback ids to make them (grid-tracks.ts), the sizes are
 * left as they are and the key is added to `unchecked`, which the undo reports as residue once
 * everything else is back. They are not written unread: that would write tracks the comparison may
 * well have left alone, and what writing a grid's unchanged tracks does to it is not measured.
 */
const writeGridProp = (
  frame: FrameNode,
  key: string,
  value: unknown,
  unchecked: string[],
): void => {
  if (!isTrackSizes(key)) {
    writeIfDifferent(frame, key, value);
    return;
  }
  const bag = frame as unknown as Bag;
  const current = readTracks(() => toPlainJson(bag[key]));
  if (current === TRACKS_UNREAD) {
    unchecked.push(key);
    return;
  }
  if (!same(current, value)) bag[key] = writableTracks(value);
};

/** How children take cells and whether rows follow them — restored around GRID_PROPS, not in it. */
const GRID_MODES = ['gridItemsPositioning', 'gridAutoTracks'];
const AUTO_LAYOUT_BINDINGS = [
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'itemSpacing',
  'counterAxisSpacing',
  'gridRowGap',
  'gridColumnGap',
];

/**
 * Put a grid's columns back, and enough rows to hold every child where it is — before the children
 * go back to their cells. Figma refuses any row-count write while gridAutoTracks is ROWS (measured,
 * even of the current value), so a ROWS grid drops to NONE here and gets ROWS back in finishGrid;
 * switching NONE → ROWS trims the rows to what the children need, at least one (measured, empty
 * grid included), which is the state a ROWS grid is always in. A column cut on a MANUAL ROWS grid
 * re-flows the children into new rows and putting the columns back does not return them (measured),
 * so the rows can only shrink once the children have moved back up. ROW_AUTO_FLOW goes back first
 * so the columns re-flow the children rather than hit an occupied cell.
 */
const restoreGridTracks = (frame: FrameNode, grid: Bag, unchecked: string[]): void => {
  const bag = frame as unknown as Bag;
  if (bag.gridAutoTracks === 'ROWS' && 'gridAutoTracks' in grid) {
    writeIfDifferent(frame, 'gridAutoTracks', 'NONE');
  }
  if (grid.gridItemsPositioning === 'ROW_AUTO_FLOW') {
    writeIfDifferent(frame, 'gridItemsPositioning', 'ROW_AUTO_FLOW');
  }
  for (const k of ['gridColumnCount', 'gridColumnSizes', 'gridRowGap', 'gridColumnGap']) {
    if (k in grid) writeGridProp(frame, k, grid[k], unchecked);
  }
  if (bag.gridAutoTracks !== 'ROWS' && (grid.gridRowCount as number) > (bag.gridRowCount as number))
    writeIfDifferent(frame, 'gridRowCount', grid.gridRowCount);
};

/**
 * After the children are back: the row count (now free to shrink) and row sizes, then the placement
 * modes. MANUAL comes back after ROW_AUTO_FLOW's re-flow; Figma then returns each child to the cell
 * it held under MANUAL while that cell survived (measured, through a swap of two children).
 */
const finishGrid = (frame: FrameNode, grid: Bag, unchecked: string[]): void => {
  const bag = frame as unknown as Bag;
  if (bag.gridAutoTracks !== 'ROWS') {
    for (const k of ['gridRowCount', 'gridRowSizes'])
      if (k in grid) writeGridProp(frame, k, grid[k], unchecked);
  }
  for (const k of GRID_MODES) if (k in grid) writeIfDifferent(frame, k, grid[k]);
};

/**
 * Children of a MANUAL grid go back cell by cell, and one can be headed for a cell another still
 * holds. Retry the ones that fail while any pass makes progress; a cycle with no free cell between
 * them still fails, and that error is the one reported.
 */
const restoreChildren = (children: (SceneNode | null)[], snapshots: GeometrySnapshot[]): void => {
  let pending = children.flatMap((child, i) => (child === null ? [] : [i]));
  let lastError: unknown;
  while (pending.length > 0) {
    const failed: number[] = [];
    for (const i of pending) {
      try {
        restoreGeometry(children[i]!, snapshots[i]!);
      } catch (err) {
        failed.push(i);
        lastError = err;
      }
    }
    if (failed.length === pending.length) throw lastError;
    pending = failed;
  }
};

export interface AutoLayoutState {
  id: string;
  mode: string;
  values: Bag;
  grid: Bag;
  bindings: BindingSnapshot;
  frame: GeometrySnapshot;
  children: GeometrySnapshot[];
}

/**
 * Set_auto_layout's snapshot, shared with its handler, which puts it back when Figma refuses a
 * write part-way. With `tracks` false a grid's track sizes are left unread — each read spends the
 * plugin session's callback ids (grid-tracks.ts) — for a write that cannot change them; the undo
 * then leaves them as they are. `unread` is true when they were wanted and could not be read. With
 * `children` 'absolute' only the children placed by constraints are recorded: for a write that
 * keeps the layout mode, the layout re-derives every in-flow child exactly once its fields are back
 * (measured), and recording each box costs about 0.2 ms a child.
 */
export const captureAutoLayout = async (
  figmaCtx: typeof figma,
  id: string,
  frame: FrameNode,
  tracks: boolean,
  children: 'all' | 'absolute' = 'all',
): Promise<{ state: AutoLayoutState; unread: boolean }> => {
  const bag = frame as unknown as Bag;
  const values: Bag = {};
  for (const k of AUTO_LAYOUT_PROPS) if (k in frame) values[k] = bag[k];
  const grid: Bag = {};
  let unread = false;
  if (frame.layoutMode === 'GRID') {
    for (const k of GRID_PROPS) if (!isTrackSizes(k)) grid[k] = toPlainJson(bag[k]);
    // Track sizes are objects with setters; keep plain copies.
    if (tracks) {
      const sizes = readTracks(() => ({
        rows: toPlainJson(bag.gridRowSizes),
        columns: toPlainJson(bag.gridColumnSizes),
      }));
      if (sizes === TRACKS_UNREAD) {
        unread = true;
      } else {
        grid.gridRowSizes = sizes.rows;
        grid.gridColumnSizes = sizes.columns;
      }
    }
    for (const k of GRID_MODES) if (k in frame) grid[k] = bag[k];
  }
  const state: AutoLayoutState = {
    id,
    mode: frame.layoutMode,
    values,
    grid,
    bindings: await captureBindings(figmaCtx, frame, AUTO_LAYOUT_BINDINGS),
    frame: captureGeometry(frame),
    children: (children === 'all'
      ? frame.children
      : frame.children.filter(
          child => (child as { layoutPositioning?: unknown }).layoutPositioning === 'ABSOLUTE',
        )
    ).map(captureGeometry),
  };
  return { state, unread };
};

/** Put a set_auto_layout snapshot back; resolves to a note on what could not be checked, if any. */
export const undoAutoLayout = async (
  figmaCtx: typeof figma,
  s: AutoLayoutState,
): Promise<string | undefined> => {
  const node = await live(figmaCtx, s.id);
  if (node === null) return undefined;
  const frame = node as FrameNode;
  unbindAdded(frame, s.bindings);
  // A layout field is only writable while the frame is in a mode that has it: back into a mode
  // that uses them, set the mode first; back to NONE, write them while the mode still allows it.
  if (s.mode !== 'NONE') writeIfDifferent(frame, 'layoutMode', s.mode);
  // A padding or gap bound to a value Figma refuses as a literal goes back through rebind below.
  for (const [k, v] of Object.entries(s.values)) {
    writeUnlessRebound(() => writeIfDifferent(frame, k, v), (s.bindings[k] ?? null) !== null);
  }
  const unchecked: string[] = [];
  restoreGridTracks(frame, s.grid, unchecked);
  if (s.mode === 'NONE') writeIfDifferent(frame, 'layoutMode', 'NONE');
  restoreGeometry(frame, s.frame);
  const children = await Promise.all(s.children.map(async c => live(figmaCtx, c.id)));
  restoreChildren(children as (SceneNode | null)[], s.children);
  finishGrid(frame, s.grid, unchecked);
  // Back under MANUAL, the cells Figma remembered are not all there: a column cut while the grid
  // flowed drops the memory of every child it displaced (measured: such a child came back with
  // no cell). The snapshot holds each one's cell, so place the children once more.
  if (s.grid.gridItemsPositioning === 'MANUAL') {
    restoreChildren(children as (SceneNode | null)[], s.children);
  }
  rebind(frame, s.bindings);
  if (unchecked.length > 0) {
    return (
      `${unchecked.join(' / ')} of grid ${s.id} not checked — this plugin session can no ` +
      `longer read grid tracks, so they were left as they are. ${GRID_TRACKS_REOPEN}`
    );
  }
  return undefined;
};

/**
 * Set_auto_layout. Turning auto-layout on re-sizes the frame (an axis goes HUG) and re-places every
 * child; turning it off leaves both where the layout put them. So besides the frame's own layout
 * fields, snapshot its box and every child's.
 */
const autoLayoutInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'nodeId', 'set_auto_layout');
    const node = await nodeOf(figmaCtx, id, 'set_auto_layout');
    if (!('layoutMode' in node)) {
      throw new Error(`batch/set_auto_layout: node ${id} has no auto layout`);
    }
    const { state, unread } = await captureAutoLayout(figmaCtx, id, node as FrameNode, true);
    // A grid whose tracks this session can no longer read (grid-tracks.ts) could not be put back,
    // so the batch is refused before anything runs.
    if (unread) {
      throw new Error(
        `batch/set_auto_layout: node ${id} is a grid whose track sizes this plugin session can no ` +
          'longer read, so the batch could not be undone exactly and was not applied. ' +
          GRID_TRACKS_REOPEN,
      );
    }
    return state;
  },
  undo: async (figmaCtx, _params, captured) =>
    undoAutoLayout(figmaCtx, captured as AutoLayoutState),
  touches: (_params, captured) => [(captured as AutoLayoutState).id],
  resizes: (_params, captured) => [(captured as AutoLayoutState).id],
};

export interface GeometryState {
  id: string;
  geometry: GeometrySnapshot;
  bindings: BindingSnapshot;
  props: PropsSnapshot;
  /** A grid's tracks this op's HUG can rewrite, by key; null where they could not be read. */
  tracks?: Record<string, unknown>;
}

/**
 * The tracks of each axis this op sets HUG on a grid: Figma turns that axis's FLEX tracks into HUG,
 * and putting the sizing back does not turn them back (set-layout-props.ts), so the undo has to.
 * Nothing is read for any other write, which leaves the tracks alone. Tracks this plugin session
 * can no longer read are kept as null, and the undo reports them rather than the batch refusing a
 * write that may never need undoing.
 */
const hugTracks = (node: BaseNode, params: unknown): Record<string, unknown> | undefined => {
  if ((node as { layoutMode?: unknown }).layoutMode !== 'GRID') return undefined;
  const tracks: Record<string, unknown> = {};
  for (const axis of ['layoutSizingHorizontal', 'layoutSizingVertical'] as const) {
    if ((params as Record<string, unknown> | null)?.[axis] !== 'HUG') continue;
    const key = GRID_TRACKS_OF[axis];
    // Any failure leaves them unread: the write itself never needed them.
    let read: unknown = TRACKS_UNREAD;
    try {
      read = readTracks(() => toPlainJson((node as unknown as Bag)[key]));
    } catch {
      /* unread */
    }
    tracks[key] = read === TRACKS_UNREAD ? null : read;
  }
  return Object.keys(tracks).length > 0 ? tracks : undefined;
};

/** Set_layout_props writes sizing, grow/align, positioning and min/max — the box, whole. */
/**
 * Set_layout_props's snapshot, shared with its handler, which puts it back when Figma refuses a
 * write part-way: the node's box, clipsContent, the variables bound to its bounds and size, and the
 * grid tracks its HUG can rewrite (hugTracks).
 */
export const captureLayoutProps = async (
  figmaCtx: typeof figma,
  id: string,
  node: BaseNode,
  params: unknown,
): Promise<GeometryState> => {
  const tracks = hugTracks(node, params);
  return {
    id,
    ...(tracks !== undefined && { tracks }),
    geometry: captureGeometry(node as SceneNode),
    props: await captureProps(figmaCtx, node, ['clipsContent']),
    bindings: await captureBindings(figmaCtx, node, [
      'minWidth',
      'maxWidth',
      'minHeight',
      'maxHeight',
      'width',
      'height',
    ]),
  };
};

/** Put a set_layout_props snapshot back; resolves to a note on what went unchecked, if any. */
export const undoLayoutProps = async (
  figmaCtx: typeof figma,
  state: GeometryState,
): Promise<string | undefined> => {
  const { id, geometry, bindings, props, tracks } = state;
  const node = await live(figmaCtx, id);
  if (node === null) return undefined;
  unbindAdded(node, bindings);
  restoreGeometry(node as SceneNode, geometry);
  await restoreProps(node, props);
  // Once the sizing is back. Either order lands the same (measured): putting the sizing back
  // turns no track, and Figma keeps a FLEX track written to an axis that still hugs.
  const unchecked: string[] = [];
  for (const [key, value] of Object.entries(tracks ?? {})) {
    if (value === null) unchecked.push(key);
    else writeGridProp(node as FrameNode, key, value, unchecked);
  }
  rebind(node, bindings);
  if (unchecked.length > 0) {
    return isRuntimeSpent()
      ? `${unchecked.join(' / ')} of grid ${id} not checked — this plugin session can no ` +
          `longer read grid tracks, so they were left as they are. ${GRID_TRACKS_REOPEN}`
      : `${unchecked.join(' / ')} of grid ${id} not checked — they could not be read, so ` +
          'they were left as they are';
  }
  return undefined;
};

const layoutPropsInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'nodeId', 'set_layout_props');
    const node = await nodeOf(figmaCtx, id, 'set_layout_props');
    if (!('layoutAlign' in node)) {
      throw new Error(`batch/set_layout_props: node ${id} has no auto-layout child properties`);
    }
    return captureLayoutProps(figmaCtx, id, node, params);
  },
  undo: async (figmaCtx, _params, captured) => undoLayoutProps(figmaCtx, captured as GeometryState),
  touches: (_params, captured) => [(captured as GeometryState).id],
  resizes: (_params, captured) => [(captured as GeometryState).id],
};

// ── Styles and bindings on nodes ─────────────────────────────────────────────

const STYLE_FIELD_PROP: Readonly<Record<string, string>> = {
  fill: 'fills',
  stroke: 'strokes',
  effect: 'effects',
  grid: 'layoutGrids',
};

interface MixedState {
  id: string;
  props: PropsSnapshot | null;
  text: TextSnapshot | null;
  geometry: GeometrySnapshot | null;
  bindings: BindingSnapshot;
}

const restoreMixed = async (figmaCtx: typeof figma, s: MixedState): Promise<unknown> => {
  const node = await live(figmaCtx, s.id);
  if (node === null) return undefined;
  unbindAdded(node, s.bindings);
  if (s.props !== null) await restoreProps(node, s.props);
  if (s.geometry !== null) restoreGeometry(node as SceneNode, s.geometry);
  const note = s.text === null ? undefined : await restoreText(figmaCtx, node as TextLike, s.text);
  rebind(node, s.bindings);
  return note;
};

const mixedTouches = (_params: unknown, captured: unknown): string[] => [
  (captured as MixedState).id,
];

/**
 * Apply_style_to_node: applying a style overwrites the value it styles; the value and the prior
 * style link (none, or another style) both go back. A text style styles the runs.
 */
const applyStyleInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'nodeId', 'apply_style_to_node');
    const field = stringParam(params, 'field', 'apply_style_to_node');
    const node = await nodeOf(figmaCtx, id, 'apply_style_to_node');
    if (field === 'text') {
      if (node.type !== 'TEXT') {
        throw new Error(`batch/apply_style_to_node: node ${id} cannot take a text style`);
      }
      const state: MixedState = {
        id,
        props: null,
        text: await captureText(figmaCtx, node),
        geometry: null,
        bindings: {},
      };
      return state;
    }
    const prop = STYLE_FIELD_PROP[field];
    if (prop === undefined || !(prop in node)) {
      throw new Error(`batch/apply_style_to_node: node ${id} cannot take a ${field} style`);
    }
    const state: MixedState = {
      id,
      props: await captureProps(figmaCtx, node, [prop]),
      text: isTextLike(node) && prop === 'fills' ? await captureText(figmaCtx, node) : null,
      geometry: null,
      bindings: {},
    };
    return state;
  },
  undo: async (figmaCtx, _params, captured) => restoreMixed(figmaCtx, captured as MixedState),
  touches: mixedTouches,
  resizes: mixedTouches,
};

/** Text fields a node-level binding reaches into every run of. */
const TEXT_BINDABLE = new Set([
  'characters',
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'letterSpacing',
  'lineHeight',
  'paragraphSpacing',
  'paragraphIndent',
]);

/**
 * Bind_variable_to_node: binding replaces the field's value with the variable's (and a width or
 * height binding turns HUG to FIXED, measured); unbinding keeps the resolved value. Snapshot the
 * binding and the value, by what the field is.
 */
const bindToNodeInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'nodeId', 'bind_variable_to_node');
    const field = stringParam(params, 'field', 'bind_variable_to_node');
    const node = await nodeOf(figmaCtx, id, 'bind_variable_to_node');
    const text = node.type === 'TEXT' && TEXT_BINDABLE.has(field);
    const box = !text && (field === 'width' || field === 'height');
    const state: MixedState = {
      id,
      props: !text && !box && field in node ? await captureProps(figmaCtx, node, [field]) : null,
      text: text ? await captureText(figmaCtx, node) : null,
      geometry: box ? captureGeometry(node as SceneNode) : null,
      bindings: await captureBindings(figmaCtx, node, [field]),
    };
    return state;
  },
  undo: async (figmaCtx, _params, captured) => restoreMixed(figmaCtx, captured as MixedState),
  touches: mixedTouches,
  resizes: mixedTouches,
};

/** Bind_variable_to_paint writes the whole fills/strokes array back (detaching its style). */
const bindToPaintInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'nodeId', 'bind_variable_to_paint');
    const target = paramsOf(params).target === 'strokes' ? 'strokes' : 'fills';
    const node = await nodeOf(figmaCtx, id, 'bind_variable_to_paint');
    if (!(target in node))
      throw new Error(`batch/bind_variable_to_paint: node ${id} has no ${target}`);
    const state: MixedState = {
      id,
      props: await captureProps(figmaCtx, node, [target]),
      text: isTextLike(node) && target === 'fills' ? await captureText(figmaCtx, node) : null,
      geometry: null,
      bindings: {},
    };
    return state;
  },
  undo: async (figmaCtx, _params, captured) => restoreMixed(figmaCtx, captured as MixedState),
  touches: mixedTouches,
};

// ── Instances ────────────────────────────────────────────────────────────────

type PropertyValue = string | boolean | VariableAlias;

const instanceOf = async (
  figmaCtx: typeof figma,
  params: unknown,
  tool: string,
): Promise<InstanceNode> => {
  const id = stringParam(params, 'instanceId', tool);
  const node = await nodeOf(figmaCtx, id, tool);
  if (node.type !== 'INSTANCE') throw new Error(`batch/${tool}: node ${id} is not an INSTANCE`);
  return node;
};

const swapBack = async (
  figmaCtx: typeof figma,
  instance: InstanceNode,
  mainId: string,
): Promise<void> => {
  const main = await instance.getMainComponentAsync();
  if (main?.id === mainId) return;
  const component = await figmaCtx.getNodeByIdAsync(mainId);
  if (component?.type !== 'COMPONENT') throw new Error(`component ${mainId} no longer exists`);
  instance.swapComponent(component);
};

interface InstanceState {
  id: string;
  mainId: string;
  properties: Record<string, PropertyValue>;
}

/**
 * Set_instance_properties: put the touched properties back (a bound one as its alias — measured to
 * round-trip). A VARIANT property swaps the main component; setting it back swaps back, and the
 * main is checked after in case it did not.
 */
const instancePropsInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const instance = await instanceOf(figmaCtx, params, 'set_instance_properties');
    const properties = paramsOf(params).properties;
    const keys =
      typeof properties === 'object' && properties !== null ? Object.keys(properties) : [];
    const current = instance.componentProperties;
    const previous: Record<string, PropertyValue> = {};
    for (const key of keys) {
      const prop = current[key];
      if (prop !== undefined) previous[key] = prop.boundVariables?.value ?? prop.value;
    }
    const main = await instance.getMainComponentAsync();
    if (main === null) {
      throw new Error(
        `batch/set_instance_properties: ${instance.id} has no main component to return to`,
      );
    }
    const state: InstanceState = { id: instance.id, mainId: main.id, properties: previous };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    const s = captured as InstanceState;
    const node = await live(figmaCtx, s.id);
    if (node?.type !== 'INSTANCE') return undefined;
    const now = node.componentProperties;
    const changed = Object.fromEntries(
      Object.entries(s.properties).filter(
        ([key, value]) => !same(now[key]?.boundVariables?.value ?? now[key]?.value, value),
      ),
    );
    if (Object.keys(changed).length > 0) node.setProperties(changed);
    await swapBack(figmaCtx, node, s.mainId);
    return undefined;
  },
  touches: (_params, captured) => [(captured as InstanceState).id],
  resizes: (_params, captured) => [(captured as InstanceState).id],
};

/** Swap_component: swap back to the main it had (overrides survive a round trip, measured). */
const swapInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const instance = await instanceOf(figmaCtx, params, 'swap_component');
    const main = await instance.getMainComponentAsync();
    if (main === null) {
      throw new Error(`batch/swap_component: ${instance.id} has no main component to swap back to`);
    }
    const state: InstanceState = { id: instance.id, mainId: main.id, properties: {} };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    const s = captured as InstanceState;
    const node = await live(figmaCtx, s.id);
    if (node?.type === 'INSTANCE') await swapBack(figmaCtx, node, s.mainId);
    return undefined;
  },
  touches: (_params, captured) => [(captured as InstanceState).id],
  resizes: (_params, captured) => [(captured as InstanceState).id],
};

// ── Creates ──────────────────────────────────────────────────────────────────

/** Create op: validate parentId (if any) up front; undo removes the node the op created. */
const createInverse = (tool: string, hasParent = true): BatchInverse => ({
  async capture(figmaCtx, params) {
    if (!hasParent) return null;
    const parentId = paramsOf(params).parentId;
    if (typeof parentId !== 'string') return null;
    const parent = await figmaCtx.getNodeByIdAsync(parentId);
    if (parent === null || !('appendChild' in parent)) {
      throw new Error(`batch/${tool}: parent ${parentId} not found or cannot contain children`);
    }
    return null;
  },
  async undo(figmaCtx, _params, _captured, result) {
    const id = (result as { nodeId?: unknown } | null)?.nodeId;
    if (typeof id !== 'string') return undefined;
    const node = await figmaCtx.getNodeByIdAsync(id);
    if (node !== null && 'remove' in node) (node as { remove(): void }).remove();
    return undefined;
  },
  // A child added to a HUG parent grows it — and pushes whatever the parent constrains.
  ...(hasParent && {
    resizes: (params: unknown) => {
      const parentId = paramsOf(params).parentId;
      return typeof parentId === 'string' ? [parentId] : [];
    },
  }),
});

/**
 * Create_component is invertible as an empty create (undo removes the new node), but `fromNodeId`
 * componentizes — and consumes — an existing node, which has no faithful inverse (removing the
 * component would destroy the original). Reject that variant up front, like other non-invertible
 * ops.
 */
const componentCreateInverse = createInverse('create_component');
const createComponentInverse: BatchInverse = {
  ...componentCreateInverse,
  async capture(figmaCtx, params) {
    if (typeof paramsOf(params).fromNodeId === 'string') {
      throw new Error(
        'batch/create_component: fromNodeId is not batchable — componentizing a node consumes it and has no faithful inverse; convert it outside the batch and use its returned nodeId, or create the component empty and build into it',
      );
    }
    return componentCreateInverse.capture(figmaCtx, params);
  },
};

/** A create whose result names what it made by `key`; undo deletes that thing via `remove`. */
const createdInverse = (
  key: string,
  remove: (figmaCtx: typeof figma, id: string, params: unknown) => Promise<void>,
): BatchInverse => ({
  capture: async () => null,
  async undo(figmaCtx, params, _captured, result) {
    const id = (result as Bag | null)?.[key];
    if (typeof id === 'string') await remove(figmaCtx, id, params);
    return undefined;
  },
});

const removeStyle = async (figmaCtx: typeof figma, id: string): Promise<void> => {
  (await figmaCtx.getStyleByIdAsync(id))?.remove();
};

// ── Styles ───────────────────────────────────────────────────────────────────

interface StyleState {
  id: string;
  values: Bag;
}

/**
 * Update_paint_style / update_effect_style / update_grid_style: name, description, documentation
 * link and the value array (bindings ride on its items, and a grid's colour on its grid, both
 * measured to round-trip; a link written back from a snapshot lands as it was, measured). A style
 * has no `descriptionMarkdown` at runtime, despite the typings — measured — so `description` is the
 * whole of it. What is recorded and how it goes back is style-snapshot.ts's, shared with the update
 * handlers' own rollback.
 */
const styleInverse = (tool: string, type: StyleType, valueProp: string): BatchInverse => ({
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'styleId', tool);
    const style = await figmaCtx.getStyleByIdAsync(id);
    if (style?.type !== type)
      throw new Error(`batch/${tool}: ${type.toLowerCase()} style ${id} not found`);
    const state: StyleState = {
      id,
      values: snapshotStyle(style, ['name', 'description', 'documentationLinks', valueProp]),
    };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    const { id, values } = captured as StyleState;
    const style = await figmaCtx.getStyleByIdAsync(id);
    if (style !== null) restoreStyle(style, values);
    return undefined;
  },
});

interface TextStyleState extends TextStyleSnapshot {
  id: string;
  consumers: string[];
}

/**
 * Update_text_style: unbind what the op bound, put the raw typography back, then re-bind what it
 * unbound (style-snapshot.ts). Its consumers re-lay out, so their layout regions are guarded.
 */
const textStyleInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'styleId', 'update_text_style');
    const style = await figmaCtx.getStyleByIdAsync(id);
    if (style?.type !== 'TEXT')
      throw new Error(`batch/update_text_style: text style ${id} not found`);
    const text = style as TextStyle;
    // What the op can move, by the handler's own rule: a full record used to be taken for every op,
    // so undoing a rename or a new description loaded the style's face to write typography back
    // unchanged — and failed, leaving the batch half undone, on a style whose font is not installed.
    const scope = textStyleWriteScope(params);
    const snapshot = snapshotTextStyle(text, scope.fields, scope.withBindings);
    const consumers = (await text.getStyleConsumersAsync()).map(c => c.node.id);
    const state: TextStyleState = { id, ...snapshot, consumers };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    const s = captured as TextStyleState;
    const style = (await figmaCtx.getStyleByIdAsync(s.id)) as TextStyle | null;
    if (style === null) return undefined;
    await restoreTextStyle(figmaCtx, style, s);
    return undefined;
  },
  resizes: (_params, captured) => (captured as TextStyleState).consumers,
};

// ── Variables ────────────────────────────────────────────────────────────────

interface VariableValueState {
  id: string;
  modeId: string;
  previous: VariableValue;
}

/**
 * Set_variable_value on a mode of the variable's own collection. A mode of an extended collection
 * writes an override, whose inverse (removeOverrideForMode) needs an Enterprise file to verify —
 * refused until it has been.
 */
const variableValueInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'variableId', 'set_variable_value');
    const modeId = stringParam(params, 'modeId', 'set_variable_value');
    const variable = await figmaCtx.variables.getVariableByIdAsync(id);
    if (variable === null) throw new Error(`batch/set_variable_value: variable ${id} not found`);
    const collection = await figmaCtx.variables.getVariableCollectionByIdAsync(
      variable.variableCollectionId,
    );
    const previous = variable.valuesByMode[modeId];
    if (
      collection === null ||
      !collection.modes.some(m => m.modeId === modeId) ||
      previous === undefined
    ) {
      throw new Error(
        `batch/set_variable_value: mode ${modeId} is not a mode of ${variable.name}'s own collection — ` +
          'a value written through an extended collection is an override with no verified inverse',
      );
    }
    const state: VariableValueState = {
      id,
      modeId,
      previous: toPlainJson(previous) as VariableValue,
    };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    const s = captured as VariableValueState;
    const variable = await figmaCtx.variables.getVariableByIdAsync(s.id);
    if (variable !== null && !same(variable.valuesByMode[s.modeId], s.previous)) {
      variable.setValueForMode(s.modeId, s.previous);
    }
    return undefined;
  },
};

type Platform = 'WEB' | 'ANDROID' | 'iOS';

interface CodeSyntaxState {
  id: string;
  previous: Partial<Record<Platform, string>>;
  platforms: Platform[];
}

const codeSyntaxInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'variableId', 'set_variable_code_syntax');
    const variable = await figmaCtx.variables.getVariableByIdAsync(id);
    if (variable === null)
      throw new Error(`batch/set_variable_code_syntax: variable ${id} not found`);
    const codeSyntax = paramsOf(params).codeSyntax;
    const state: CodeSyntaxState = {
      id,
      previous: { ...variable.codeSyntax },
      platforms: (typeof codeSyntax === 'object' && codeSyntax !== null
        ? Object.keys(codeSyntax)
        : []) as Platform[],
    };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    const s = captured as CodeSyntaxState;
    const variable = await figmaCtx.variables.getVariableByIdAsync(s.id);
    if (variable === null) return undefined;
    for (const platform of s.platforms) {
      const was = s.previous[platform];
      const now = variable.codeSyntax[platform];
      if (was === now) continue;
      if (was === undefined) variable.removeVariableCodeSyntax(platform);
      else variable.setVariableCodeSyntax(platform, was);
    }
    return undefined;
  },
};

const renameVariableInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'variableId', 'rename_variable');
    const variable = await figmaCtx.variables.getVariableByIdAsync(id);
    if (variable === null) throw new Error(`batch/rename_variable: variable ${id} not found`);
    return { id, name: variable.name };
  },
  async undo(figmaCtx, _params, captured) {
    const { id, name } = captured as { id: string; name: string };
    const variable = await figmaCtx.variables.getVariableByIdAsync(id);
    if (variable !== null && variable.name !== name) variable.name = name;
    return undefined;
  },
};

interface VariableFieldsState {
  id: string;
  before: VariableFields;
}

/**
 * Undo for update_variable: the fields the op names, as they were — the handler's own rule
 * (variable-fields.ts), so a rollback and the handler's own put back the same thing.
 */
const updateVariableInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'variableId', 'update_variable');
    const variable = await figmaCtx.variables.getVariableByIdAsync(id);
    if (variable === null) throw new Error(`batch/update_variable: variable ${id} not found`);
    const fields = parseVariableFields(params, 'batch/update_variable');
    return { id, before: snapshotVariableFields(variable, fields) } satisfies VariableFieldsState;
  },
  async undo(figmaCtx, _params, captured) {
    const was = captured as VariableFieldsState;
    const variable = await figmaCtx.variables.getVariableByIdAsync(was.id);
    if (variable === null) return undefined;
    writeVariableFields(variable, was.before);
    const left = variableFieldsResidue(variable, was.before);
    return left.length === 0 ? undefined : `variable ${was.id}: ${left.join(', ')} still differ`;
  },
};

interface CollectionNames {
  id: string;
  name: string;
  modes: { modeId: string; name: string }[];
  hiddenFromPublishing: boolean;
}

/**
 * Undo for a collection rename. Both halves are captured whatever this op intends to change: the
 * arguments say what it means to write, but undo has to put back what was actually there.
 *
 * Renaming touches no id, so the capture stays addressable and the restore is exact — unlike the
 * removals in NON_BATCHABLE, where a new id is minted and the old values have nowhere to go back
 * to.
 */
const updateVariableCollectionInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'collectionId', 'update_variable_collection');
    const collection = await figmaCtx.variables.getVariableCollectionByIdAsync(id);
    if (collection === null) {
      throw new Error(`batch/update_variable_collection: collection ${id} not found`);
    }
    return {
      id,
      name: collection.name,
      modes: collection.modes.map(mode => ({ modeId: mode.modeId, name: mode.name })),
      hiddenFromPublishing: collection.hiddenFromPublishing,
    } satisfies CollectionNames;
  },
  async undo(figmaCtx, _params, captured) {
    const was = captured as CollectionNames;
    const collection = await figmaCtx.variables.getVariableCollectionByIdAsync(was.id);
    if (collection === null) return undefined;
    renameCollection(collection, was.name);
    for (const mode of was.modes) {
      if (collection.modes.some(m => m.modeId === mode.modeId && m.name !== mode.name)) {
        collection.renameMode(mode.modeId, mode.name);
      }
    }
    if (collection.hiddenFromPublishing !== was.hiddenFromPublishing) {
      collection.hiddenFromPublishing = was.hiddenFromPublishing;
    }
    return undefined;
  },
};

// ── Annotations ──────────────────────────────────────────────────────────────

/**
 * Undo for set_annotations: the node's annotations as they were, written back by the side each was
 * written with (annotations.ts) — writing every one back as markdown, or every one as plain text,
 * changes some (measured). A list that still differs is reported, not claimed restored.
 */
const annotationsInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'nodeId', 'set_annotations');
    const node = await figmaCtx.getNodeByIdAsync(id);
    // A node that is missing or keeps no annotations is left to the op, whose refusal says which —
    // nothing can have been written to it, so there is nothing to undo.
    if (node === null || !isAnnotatable(node)) return null;
    return { id, annotations: JSON.parse(JSON.stringify(node.annotations)) as Annotation[] };
  },
  async undo(figmaCtx, _params, captured) {
    if (captured === null) return undefined;
    const was = captured as { id: string; annotations: Annotation[] };
    const node = await figmaCtx.getNodeByIdAsync(was.id);
    if (node === null || !isAnnotatable(node)) return undefined;
    const off = restoreAnnotations(node, was.annotations);
    return off === undefined ? undefined : `node ${was.id}: ${off}`;
  },
};

interface CategoryState {
  id: string;
  label: string;
  color: AnnotationCategoryColor;
  isPreset: boolean;
}

/**
 * Undo for update_annotation_category: its label and colour back. A preset that the op renamed or
 * recoloured stays a custom category — Figma has nothing that makes one a preset again — and that
 * is reported.
 */
const annotationCategoryInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'categoryId', 'update_annotation_category');
    const category = await figmaCtx.annotations.getAnnotationCategoryByIdAsync(id);
    if (category === null) {
      throw new Error(`batch/update_annotation_category: annotation category ${id} not found`);
    }
    return {
      id,
      label: category.label,
      color: category.color,
      isPreset: category.isPreset,
    } satisfies CategoryState;
  },
  async undo(figmaCtx, _params, captured) {
    const was = captured as CategoryState;
    const category = await figmaCtx.annotations.getAnnotationCategoryByIdAsync(was.id);
    if (category === null) return undefined;
    if (category.color !== was.color) category.setColor(was.color);
    if (category.label !== was.label) category.setLabel(was.label);
    return was.isPreset && !category.isPreset
      ? `annotation category ${was.id} "${was.label}" is no longer one of Figma's presets, and nothing makes it one again`
      : undefined;
  },
};

// ── Measurements ─────────────────────────────────────────────────────────────

/** Undo for update_measurement: its offset and text as they were. */
const measurementInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'measurementId', 'update_measurement');
    // One no page has is left to the op, whose refusal says so — it can have changed nothing.
    const found = await findMeasurement(figmaCtx, id, 'batch/update_measurement').catch(() => null);
    if (found === null) return null;
    return { id, offset: { ...found.measurement.offset }, freeText: found.measurement.freeText };
  },
  async undo(figmaCtx, _params, captured) {
    if (captured === null) return undefined;
    const was = captured as { id: string; offset: MeasurementOffset; freeText: string };
    const { page } = await findMeasurement(figmaCtx, was.id, 'batch/update_measurement');
    page.editMeasurement(was.id, { offset: was.offset, freeText: was.freeText });
    return undefined;
  },
};

// ── Component documentation ──────────────────────────────────────────────────

interface DocumentationState extends DocumentationSnapshot {
  id: string;
}

/**
 * Undo for set_component_documentation: the description (both forms) and the link, whatever the op
 * names — a plain description rewrites the markdown too. Writing the old plain text back would lose
 * the old formatting, and writing the old markdown back would turn plain text such as `[x](y)` into
 * a link (both measured), so restoreDocumentation writes whichever reproduces the snapshot and
 * checks that it did; a description it cannot put back exactly is reported, not claimed restored.
 */
const componentDocumentationInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'nodeId', 'set_component_documentation');
    const node = await resolveDocumentedComponent(
      figmaCtx,
      id,
      'batch/set_component_documentation',
    );
    return { id, ...snapshotDocumentation(node) } satisfies DocumentationState;
  },
  async undo(figmaCtx, _params, captured) {
    const was = captured as DocumentationState;
    const node = await figmaCtx.getNodeByIdAsync(was.id);
    if (node?.type !== 'COMPONENT' && node?.type !== 'COMPONENT_SET') return undefined;
    const off = restoreDocumentation(node, was);
    return off === undefined
      ? undefined
      : `${node.type === 'COMPONENT' ? 'component' : 'component set'} ${was.id}: ${off}`;
  },
};

// ── Prototype flows ──────────────────────────────────────────────────────────

/** Every page's flow list, keyed by page id, as the batch found it. */
type FlowsSnapshot = ReadonlyMap<string, readonly FlowStartingPoint[]>;

/**
 * Snapshot every page's flows before the first op runs. A rolled-back batch hands each list back as
 * it was ({@link restoreFlows}), whichever op changed it — and more ops than update_flows do.
 *
 * Figma makes a frame a flow named "Flow 1" on its own when a connection lands on a page with no
 * flows, and putting the reactions back does not take it away: a batch whose set_reactions was
 * rolled back reported a clean rollback and left the flow behind (measured 2026-10-01). When Figma
 * does this depends on the page's history in ways three hypotheses failed to pin down, and the flow
 * lands on the connection's top-level frame rather than the node written — so no op's inverse could
 * predict it, and any that tried would miss the cases it guessed wrong. Guarding the lists needs no
 * prediction.
 *
 * Every page rather than the ones the ops name, for the same reason: which page gains a flow is
 * Figma's choice. It is cheap — reading a page's flows does not load it, and costs a few
 * microseconds (measured) — and a list the batch left alone is never written. The cost is that a
 * flow the user edits by hand on another page, inside the moment a failing batch unwinds, is put
 * back too.
 */
const captureFlows = (figmaCtx: typeof figma): FlowsSnapshot =>
  new Map(figmaCtx.root.children.map(page => [page.id, readFlows(page)]));

/**
 * Write back every flow list that differs from the snapshot. Runs after the whole unwind, which is
 * the only point it can be exact: until an op that hid, grouped or nested a flow's frame is undone,
 * Figma keeps that flow out of sight and refuses a list naming a nested frame, and a write made
 * while a flow is out of sight moves where it comes back — restoring at update_flows' own turn in
 * the unwind returned two flows swapped (measured). Resolves to a note per list not put back.
 */
const restoreFlows = (figmaCtx: typeof figma, before: FlowsSnapshot): string[] => {
  const notes: string[] = [];
  for (const page of figmaCtx.root.children) {
    const was = before.get(page.id);
    // A page the batch added is gone once its add_page is undone; one still here was not undone,
    // and that failure is reported where it happened.
    if (was === undefined || sameFlows(readFlows(page), was)) continue;
    try {
      page.flowStartingPoints = was;
    } catch (e) {
      notes.push(
        `page ${page.id} flows not restored: ${e instanceof Error ? e.message : String(e)}`,
      );
      continue;
    }
    const landed = readFlows(page);
    if (!sameFlows(landed, was)) {
      notes.push(`page ${page.id} flows read back as ${JSON.stringify(landed)}`);
    }
  }
  return notes;
};

/** Update_flows has no undo of its own: the flows it changes come back with every page's. */
const updateFlowsInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const pageId = stringParam(params, 'pageId', 'update_flows');
    const page = await nodeOf(figmaCtx, pageId, 'update_flows');
    if (page.type !== 'PAGE') throw new Error(`batch/update_flows: ${pageId} is not a page`);
    return null;
  },
  undo: async () => undefined,
};

// ── Component properties ─────────────────────────────────────────────────────

interface EditPropertyState {
  ownerId: string;
  previous: {
    name?: string;
    defaultValue?: PropertyValue;
    preferredValues?: InstanceSwapPreferredValue[];
  };
}

/**
 * Edit_component_property: edit back the fields the op edited. Renaming mints a new id — renaming
 * back restores the original one (measured) — so the undo addresses the property by the id the op
 * returned. A default bound to a variable goes back as its alias.
 */
const editPropertyInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const componentId = stringParam(params, 'componentId', 'edit_component_property');
    const propertyId = stringParam(params, 'propertyId', 'edit_component_property');
    const node = await nodeOf(figmaCtx, componentId, 'edit_component_property');
    const owner = resolveComponentOwner('batch/edit_component_property', node);
    const def = owner.componentPropertyDefinitions[propertyId];
    if (def === undefined) {
      throw new Error(
        `batch/edit_component_property: property ${propertyId} not found on ${owner.id}`,
      );
    }
    const p = paramsOf(params);
    const previous: EditPropertyState['previous'] = {};
    if (typeof p.name === 'string') previous.name = propertyDisplayName(propertyId);
    if (p.defaultValue !== undefined)
      previous.defaultValue = def.boundVariables?.defaultValue ?? def.defaultValue;
    if (p.preferredValues !== undefined)
      previous.preferredValues = [...(def.preferredValues ?? [])];
    const state: EditPropertyState = { ownerId: owner.id, previous };
    return state;
  },
  async undo(figmaCtx, _params, captured, result) {
    const s = captured as EditPropertyState;
    const propertyId = (result as { propertyId?: unknown } | null)?.propertyId;
    const owner = await live(figmaCtx, s.ownerId);
    if (owner === null || typeof propertyId !== 'string') return undefined;
    (owner as ComponentNode | ComponentSetNode).editComponentProperty(propertyId, s.previous);
    return undefined;
  },
};

const removeProperty = async (
  figmaCtx: typeof figma,
  propertyId: string,
  result: unknown,
): Promise<void> => {
  const ownerId = (result as { componentId?: unknown } | null)?.componentId;
  if (typeof ownerId !== 'string') return;
  const owner = (await live(figmaCtx, ownerId)) as ComponentNode | ComponentSetNode | null;
  if (owner !== null && propertyId in owner.componentPropertyDefinitions) {
    owner.deleteComponentProperty(propertyId);
  }
};

const addPropertyInverse: BatchInverse = {
  capture: async () => null,
  async undo(figmaCtx, _params, _captured, result) {
    const propertyId = (result as { propertyId?: unknown } | null)?.propertyId;
    if (typeof propertyId === 'string') await removeProperty(figmaCtx, propertyId, result);
    return undefined;
  },
};

interface BindPropertyState {
  id: string;
  field: string;
  refs: Record<string, string>;
  visible: boolean | null;
  text: TextSnapshot | null;
  mainId: string | null;
}

type Referencing = SceneNode & { componentPropertyReferences: Record<string, string> | null };

/**
 * Bind_component_property: binding also writes the property's default into the layer (measured:
 * characters and visible both jump to the default) and unbinding leaves it there. So the undo puts
 * the references back, then the layer's own value.
 */
const bindPropertyInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'nodeId', 'bind_component_property');
    const field = stringParam(params, 'field', 'bind_component_property');
    const node = (await nodeOf(figmaCtx, id, 'bind_component_property')) as Referencing;
    const main = node.type === 'INSTANCE' ? await node.getMainComponentAsync() : null;
    const state: BindPropertyState = {
      id,
      field,
      refs: { ...node.componentPropertyReferences },
      visible: field === 'visible' ? node.visible : null,
      text:
        field === 'characters' && node.type === 'TEXT' ? await captureText(figmaCtx, node) : null,
      mainId: field === 'mainComponent' ? (main?.id ?? null) : null,
    };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    const s = captured as BindPropertyState;
    const node = (await live(figmaCtx, s.id)) as Referencing | null;
    if (node === null) return undefined;
    if (!same(node.componentPropertyReferences ?? {}, s.refs))
      node.componentPropertyReferences = s.refs;
    if (s.visible !== null && node.visible !== s.visible) node.visible = s.visible;
    if (s.mainId !== null && node.type === 'INSTANCE') await swapBack(figmaCtx, node, s.mainId);
    return s.text === null || node.type !== 'TEXT'
      ? undefined
      : restoreText(figmaCtx, node, s.text);
  },
  touches: (_params, captured) => [(captured as BindPropertyState).id],
  resizes: (_params, captured) => [(captured as BindPropertyState).id],
};

// ── Prototype, pages ─────────────────────────────────────────────────────────

/** Set_reactions / remove_reactions: the reactions as read go back as-is (measured to round-trip). */
const reactionsInverse = (tool: string): BatchInverse => ({
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'nodeId', tool);
    const node = await nodeOf(figmaCtx, id, tool);
    if (typeof (node as { setReactionsAsync?: unknown }).setReactionsAsync !== 'function') {
      throw new Error(`batch/${tool}: node ${id} cannot have reactions`);
    }
    return { id, reactions: (node as ReactionMixin).reactions };
  },
  async undo(figmaCtx, _params, captured) {
    const { id, reactions } = captured as { id: string; reactions: readonly Reaction[] };
    const node = (await live(figmaCtx, id)) as (BaseNode & ReactionMixin) | null;
    if (node !== null && !same(node.reactions, reactions))
      await node.setReactionsAsync([...reactions]);
    return undefined;
  },
  touches: (_params, captured) => [(captured as { id: string }).id],
});

/** Navigate_to_page: creates without a parentId land on the current page, so it is batch state. */
const navigateInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const id = stringParam(params, 'pageId', 'navigate_to_page');
    const page = await nodeOf(figmaCtx, id, 'navigate_to_page');
    if (page.type !== 'PAGE') throw new Error(`batch/navigate_to_page: page ${id} not found`);
    return { previous: figmaCtx.currentPage.id };
  },
  async undo(figmaCtx, _params, captured) {
    const { previous } = captured as { previous: string };
    if (figmaCtx.currentPage.id === previous) return undefined;
    const page = await figmaCtx.getNodeByIdAsync(previous);
    if (page?.type === 'PAGE') await figmaCtx.setCurrentPageAsync(page);
    return undefined;
  },
};

// ── Motion (beta) inverses ───────────────────────────────────────────────────
// Motion authoring joins the batch only where the pre-op state snapshots faithfully — the stagger
// hot-path. apply_animation_style undoes via the appliedStyleId the apply returns; a PROPERTY
// keyframe track round-trips through a deep-cloned snapshot. Indexed
// fills/strokes/effects tracks have no faithful snapshot yet, so they're rejected up front (same
// honesty stance as create_component's fromNodeId) to keep all-or-nothing real. All gate on the
// Figma editor.

const applyAnimationStyleInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    assertFigmaEditor(figmaCtx, 'batch/apply_animation_style');
    const id = stringParam(params, 'nodeId', 'apply_animation_style');
    await assertMotionAliases(figmaCtx, 'batch/apply_animation_style', {
      config: paramsOf(params).config,
    });
    const node = await figmaCtx.getNodeByIdAsync(id);
    if (node === null || !isMotionNode(node)) {
      throw new Error(
        `batch/apply_animation_style: node ${id} not found or does not support Motion`,
      );
    }
    return { id }; // undo relies on the appliedStyleId in the apply result
  },
  async undo(figmaCtx, _params, _captured, result) {
    const r = result as { nodeId?: unknown; appliedStyleId?: unknown } | null;
    if (typeof r?.nodeId !== 'string' || typeof r.appliedStyleId !== 'string') return undefined;
    const node = await figmaCtx.getNodeByIdAsync(r.nodeId);
    if (node !== null && isMotionNode(node)) node.removeAnimationStyle(r.appliedStyleId);
    return undefined;
  },
  touches: (_params, captured) => [(captured as { id: string }).id],
};

/**
 * Apply_manual_keyframe_track: snapshot the field's prior track; undo removes the applied one, or
 * applies the prior one over it — which keeps the prior track's ids (measured in #78). Applying a
 * track that was REMOVED mints new ids instead, which is why remove_manual_keyframe_track is
 * refused.
 */
const keyframeTrackInverse = (tool: string): BatchInverse => ({
  async capture(figmaCtx, params) {
    assertFigmaEditor(figmaCtx, `batch/${tool}`);
    const p = paramsOf(params);
    const id = stringParam(params, 'nodeId', tool);
    assertKeyframeField(p.field, `batch/${tool}`);
    const field = p.field as { type?: unknown; name?: unknown };
    if (field.type !== 'PROPERTY' || typeof field.name !== 'string') {
      throw new Error(
        `batch/${tool}: only PROPERTY fields are batchable — indexed fills/strokes/effects tracks have no faithful snapshot`,
      );
    }
    await assertMotionAliases(figmaCtx, `batch/${tool}`, { track: p.track });
    const node = await figmaCtx.getNodeByIdAsync(id);
    if (node === null || !isMotionNode(node)) {
      throw new Error(`batch/${tool}: node ${id} not found or does not support Motion`);
    }
    assertKeyframeDepthTarget(node, p.field, `batch/${tool}`);
    const tracks = node.manualKeyframeTracks as Record<string, unknown>;
    const previous = tracks[field.name];
    // A 3D track's baseValue is the transform's (or the scene's) own value, and applying one can
    // turn a transform on or make a scene (measured) — so that goes back too.
    const drives = keyframeDepthOf(p.field);
    const depth =
      drives === null
        ? undefined
        : toPlainJson((node as unknown as Record<string, unknown>)[drives] ?? null);
    // Deep-clone so the snapshot can't be mutated by the apply that follows.
    return {
      id,
      field: p.field,
      previous: previous === undefined ? null : toPlainJson(previous),
      ...(drives !== null && { drives, depth }),
    };
  },
  async undo(figmaCtx, _params, captured) {
    const { id, field, previous, drives, depth } = captured as {
      id: string;
      field: KeyframeField;
      previous: ManualKeyframeTrackInput | null;
      drives?: 'transform3d' | 'scene3d';
      depth?: unknown;
    };
    const node = await figmaCtx.getNodeByIdAsync(id);
    if (node === null || !isMotionNode(node)) return undefined;
    const now = (node.manualKeyframeTracks as Record<string, unknown>)[
      (field as { name: string }).name
    ];
    if (previous === null) {
      if (now !== undefined) node.removeManualKeyframeTrack(field);
    } else if (now === undefined || !same(toPlainJson(now), previous)) {
      node.applyManualKeyframeTrack(field, previous);
    }
    if (drives !== undefined) {
      const bag = node as unknown as Record<string, unknown>;
      if (!same(toPlainJson(bag[drives] ?? null), depth)) bag[drives] = depth;
    }
    return undefined;
  },
  touches: (_params, captured) => [(captured as { id: string }).id],
});

interface Transform3dState {
  id: string;
  transform3d?: unknown;
  transformOrigin?: unknown;
  scene3d?: unknown;
}

/**
 * Set_transform_3d: put the transform, its origin and the scene back. Two writes are refused, since
 * a rollback could not undo them: removing a transform deletes the node's 3D keyframe tracks (put
 * back, a track gets new ids — measured in #78), and an imported FREEFORM transform cannot be
 * assigned at all. Writing the old values back also puts back the baseValue of a 3D track, which is
 * the same value (measured).
 */
const transform3dInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const tool = 'set_transform_3d';
    const id = stringParam(params, 'nodeId', tool);
    const node = await nodeOf(figmaCtx, id, tool);
    const asked = paramsOf(params).transform3d as { type?: unknown } | undefined;
    const bag = node as unknown as Bag;
    const current = bag.transform3d as Transform3d | undefined;
    if (asked !== undefined && current?.type === 'FREEFORM') {
      throw new Error(
        `batch/${tool}: node ${id} has an imported FREEFORM transform, which the plugin API cannot ` +
          'set back — run this outside the batch',
      );
    }
    const tracks = transform3dTracksOf(node);
    if (asked?.type === 'NONE' && tracks.length > 0) {
      throw new Error(
        `batch/${tool}: removing node ${id}'s 3D transform also deletes its keyframe tracks ` +
          `${tracks.join(', ')}, which a rollback cannot bring back as they were — run this ` +
          'outside the batch',
      );
    }
    const state: Transform3dState = { id };
    for (const key of ['transform3d', 'transformOrigin', 'scene3d'] as const) {
      if (key in node) state[key] = toPlainJson(bag[key] ?? null);
    }
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    const state = captured as Transform3dState;
    const node = await live(figmaCtx, state.id);
    if (node === null) return undefined;
    const bag = node as unknown as Bag;
    // The origin first, the scene last: the order the handler writes them in.
    for (const key of ['transformOrigin', 'transform3d', 'scene3d'] as const) {
      if (key in state && !same(toPlainJson(bag[key] ?? null), state[key])) bag[key] = state[key];
    }
    return undefined;
  },
  touches: (_params, captured) => [(captured as Transform3dState).id],
  hidden: true,
};

const setTimelineDurationInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    assertFigmaEditor(figmaCtx, 'batch/set_timeline_duration');
    const id = stringParam(params, 'nodeId', 'set_timeline_duration');
    const timelineId = stringParam(params, 'timelineId', 'set_timeline_duration');
    const node = await figmaCtx.getNodeByIdAsync(id);
    if (node === null || !isMotionNode(node)) {
      throw new Error(
        `batch/set_timeline_duration: node ${id} not found or does not support Motion`,
      );
    }
    const timeline = node.timelines.find(t => t.id === timelineId);
    if (timeline === undefined) {
      throw new Error(
        `batch/set_timeline_duration: timeline ${timelineId} not found on node ${id}`,
      );
    }
    return { id, timelineId, duration: timeline.duration };
  },
  async undo(figmaCtx, _params, captured) {
    const { id, timelineId, duration } = captured as {
      id: string;
      timelineId: string;
      duration: number;
    };
    const node = await figmaCtx.getNodeByIdAsync(id);
    if (node === null || !isMotionNode(node)) return undefined;
    node.setTimelineDuration(timelineId, duration);
    return undefined;
  },
};

/** Tool name → inverse. Membership here is the allowlist: only these ops may appear in a batch. */
// ── Variable modes ──────────────────────────────────────────────────────────

interface VariableModeState {
  id: string;
  collectionId: string;
  /** The mode set explicitly on the node before, or null when it inherited. */
  previous: string | null;
}

type ModeBearer = BaseNode & {
  explicitVariableModes: Readonly<Record<string, string>>;
  setExplicitVariableModeForCollection(collection: VariableCollection, modeId: string): void;
  clearExplicitVariableModeForCollection(collection: VariableCollection): void;
};

/** Set_node_variable_mode: put back the node's own setting for that collection, or clear it. */
const variableModeInverse: BatchInverse = {
  async capture(figmaCtx, params) {
    const tool = 'set_node_variable_mode';
    const id = stringParam(params, 'nodeId', tool);
    const collectionId = stringParam(params, 'collectionId', tool);
    const node = await nodeOf(figmaCtx, id, tool);
    if (!('explicitVariableModes' in node)) {
      throw new Error(`batch/${tool}: node ${id} (${node.type}) cannot take a variable mode`);
    }
    const state: VariableModeState = {
      id,
      collectionId,
      previous: (node as ModeBearer).explicitVariableModes[collectionId] ?? null,
    };
    return state;
  },
  async undo(figmaCtx, _params, captured) {
    const { id, collectionId, previous } = captured as VariableModeState;
    const node = await live(figmaCtx, id);
    if (node === null) return undefined;
    const collection = await figmaCtx.variables.getVariableCollectionByIdAsync(collectionId);
    if (collection === null) {
      return `variable collection ${collectionId} is gone, so ${id}'s mode for it was not put back`;
    }
    // A previous mode deleted from the collection since (Figma keeps it on the node, rendered as
    // unset) cannot be set again; clearing renders the same.
    if (previous === null || !collection.modes.some(m => m.modeId === previous)) {
      (node as ModeBearer).clearExplicitVariableModeForCollection(collection);
    } else {
      (node as ModeBearer).setExplicitVariableModeForCollection(collection, previous);
    }
    return undefined;
  },
  touches: (_params, captured) => [(captured as VariableModeState).id],
};

const INVERSES: Readonly<Record<string, BatchInverse>> = {
  // Single-node properties. Snapshot every field the handler can write, not just the headline one,
  // plus the bindings a write drops. Order matters where a uniform value precedes per-side/corner
  // values it would otherwise overwrite (mirrors the handlers).
  set_fills: propsInverse('set_fills', ['fills']),
  set_image_fill: propsInverse('set_image_fill', ['fills']),
  set_strokes: strokesInverse,
  set_opacity: propsInverse('set_opacity', ['opacity']),
  set_visible: propsInverse('set_visible', ['visible'], { resizes: true }),
  set_corner_radius: propsInverse('set_corner_radius', CORNERS),
  set_arc: propsInverse('set_arc', ['arcData']),
  set_blend_mode: propsInverse('set_blend_mode', ['blendMode']),
  set_effects: propsInverse('set_effects', ['effects']),
  set_constraints: propsInverse('set_constraints', ['constraints']),
  set_position: propsInverse('set_position', ['x', 'y']),
  set_mask: propsInverse('set_mask', ['isMask', 'maskType']),
  set_layout_grids: propsInverse('set_layout_grids', ['layoutGrids']),
  rename_node: propsInverse('rename_node', ['name']),
  // Text.
  set_text: textInverse('set_text', true),
  set_text_properties: textPropertiesInverse,
  set_text_range: textInverse('set_text_range'),
  find_replace_text: findReplaceInverse,
  // Layout.
  set_auto_layout: autoLayoutInverse,
  set_layout_props: layoutPropsInverse,
  // Styles and bindings on nodes.
  apply_style_to_node: applyStyleInverse,
  bind_variable_to_node: bindToNodeInverse,
  set_node_variable_mode: variableModeInverse,
  bind_variable_to_paint: bindToPaintInverse,
  // Multi-node.
  move_nodes: nodesSnapshot(
    'move_nodes',
    node => ('x' in node && 'y' in node ? { x: node.x, y: node.y } : null),
    (node, s) => {
      writeIfDifferent(node, 'x', s.x);
      writeIfDifferent(node, 'y', s.y);
    },
  ),
  // Align / distribute only translate: undo restores each node's x/y, exactly like move_nodes.
  align_nodes: nodesSnapshot(
    'align_nodes',
    node => ('x' in node && 'y' in node ? { x: node.x, y: node.y } : null),
    (node, s) => {
      writeIfDifferent(node, 'x', s.x);
      writeIfDifferent(node, 'y', s.y);
    },
  ),
  resize_nodes: resizeNodesInverse,
  rotate_nodes: nodesSnapshot(
    'rotate_nodes',
    node => ('rotation' in node ? { rotation: (node as { rotation: number }).rotation } : null),
    (node, s) => writeIfDifferent(node, 'rotation', s.rotation),
    { resizes: true },
  ),
  flip_nodes: nodesSnapshot(
    'flip_nodes',
    node =>
      'relativeTransform' in node
        ? { relativeTransform: (node as SceneNode).relativeTransform }
        : null,
    (node, s) => writeIfDifferent(node, 'relativeTransform', s.relativeTransform),
    { resizes: true },
  ),
  lock_nodes: nodesSnapshot(
    'lock_nodes',
    node => ('locked' in node ? { locked: node.locked } : null),
    (node, s) => writeIfDifferent(node, 'locked', s.locked),
  ),
  unlock_nodes: nodesSnapshot(
    'unlock_nodes',
    node => ('locked' in node ? { locked: node.locked } : null),
    (node, s) => writeIfDifferent(node, 'locked', s.locked),
  ),
  batch_rename_nodes: batchRenameInverse,
  // Tree structure.
  reorder_nodes: reorderInverse,
  reparent_nodes: reparentInverse,
  group_nodes: groupInverse,
  // Figma Draw.
  repeat_nodes: repeatInverse,
  // The group's box follows its copies, so the layout around it is guarded.
  set_repeat: propsInverse('set_repeat', ['transformModifiers'], { resizes: true }),
  set_text_path: propsInverse('set_text_path', ['textPathStartData'], { hidden: true }),
  set_complex_stroke: complexStrokeInverse,
  set_transform_3d: transform3dInverse,
  set_vector: vectorInverse,
  outline_stroke: outlineInverse,
  combine_as_variants: combineInverse,
  // Instances.
  set_instance_properties: instancePropsInverse,
  swap_component: swapInverse,
  // Creates — undo removes whatever the op produced.
  create_frame: createInverse('create_frame'),
  create_rectangle: createInverse('create_rectangle'),
  create_text: createInverse('create_text'),
  create_ellipse: createInverse('create_ellipse'),
  create_shape: createInverse('create_shape'),
  create_component: createComponentInverse,
  create_section: createInverse('create_section'),
  create_connector: createInverse('create_connector'),
  create_shape_with_text: createInverse('create_shape_with_text'),
  set_shape_type: propsInverse('set_shape_type', ['shapeType'], { resizes: true }),
  import_image: createInverse('import_image'),
  import_svg: createInverse('import_svg'),
  create_vector: createInverse('create_vector'),
  create_instance: createInverse('create_instance'),
  clone_node: createInverse('clone_node', false),
  add_page: createInverse('add_page', false),
  create_paint_style: createdInverse('styleId', removeStyle),
  create_effect_style: createdInverse('styleId', removeStyle),
  create_grid_style: createdInverse('styleId', removeStyle),
  create_text_style: createdInverse('styleId', removeStyle),
  create_variable_collection: createdInverse('collectionId', async (figmaCtx, id) => {
    (await figmaCtx.variables.getVariableCollectionByIdAsync(id))?.remove();
  }),
  create_variable: createdInverse('variableId', async (figmaCtx, id) => {
    (await figmaCtx.variables.getVariableByIdAsync(id))?.remove();
  }),
  add_variable_mode: createdInverse('modeId', async (figmaCtx, modeId, params) => {
    const collectionId = paramsOf(params).collectionId;
    if (typeof collectionId !== 'string') return;
    const collection = await figmaCtx.variables.getVariableCollectionByIdAsync(collectionId);
    if (collection?.modes.some(m => m.modeId === modeId) === true) collection.removeMode(modeId);
  }),
  add_component_property: addPropertyInverse,
  // Styles.
  update_paint_style: styleInverse('update_paint_style', 'PAINT', 'paints'),
  update_effect_style: styleInverse('update_effect_style', 'EFFECT', 'effects'),
  update_grid_style: styleInverse('update_grid_style', 'GRID', 'layoutGrids'),
  update_text_style: textStyleInverse,
  // Variables.
  set_variable_value: variableValueInverse,
  set_variable_code_syntax: codeSyntaxInverse,
  rename_variable: renameVariableInverse,
  update_variable: updateVariableInverse,
  // Annotations.
  set_annotations: annotationsInverse,
  create_annotation_category: createdInverse('categoryId', async (figmaCtx, id) => {
    (await figmaCtx.annotations.getAnnotationCategoryByIdAsync(id))?.remove();
  }),
  update_annotation_category: annotationCategoryInverse,
  // Measurements.
  add_measurement: createdInverse('measurementId', async (figmaCtx, id) => {
    const { page } = await findMeasurement(figmaCtx, id, 'batch/add_measurement');
    page.deleteMeasurement(id);
  }),
  update_measurement: measurementInverse,
  update_variable_collection: updateVariableCollectionInverse,
  // Component properties.
  set_component_documentation: componentDocumentationInverse,
  edit_component_property: editPropertyInverse,
  bind_component_property: bindPropertyInverse,
  // Prototype and pages.
  set_reactions: reactionsInverse('set_reactions'),
  remove_reactions: reactionsInverse('remove_reactions'),
  update_flows: updateFlowsInverse,
  rename_page: propsInverse('rename_page', ['name'], { idKey: 'pageId' }),
  navigate_to_page: navigateInverse,
  // Motion (beta) — staggered authoring in one atomic, undoable call.
  apply_animation_style: applyAnimationStyleInverse,
  apply_manual_keyframe_track: keyframeTrackInverse('apply_manual_keyframe_track'),
  set_timeline_duration: setTimelineDurationInverse,
};

/**
 * The write tools a batch refuses, each with why no faithful inverse exists. Every write tool is in
 * exactly one of INVERSES and this map — a registry test holds that — so a new tool cannot join
 * either side without someone deciding which, and saying why when it is this one.
 */
export const NON_BATCHABLE: Readonly<Record<string, string>> = {
  import_variable:
    'a library import has no faithful inverse; import the variable before the batch and use its returned variableId',
  import_style:
    'a library import has no faithful inverse; import the style before the batch and use its returned styleId',
  delete_nodes: 'a deleted node cannot be brought back under its id',
  delete_page: 'a deleted page cannot be brought back under its id',
  delete_style:
    'a deleted style cannot be brought back under its id, and its consumers lose the link',
  delete_variable:
    'a deleted variable cannot be brought back under its id, and its bindings revert',
  delete_variable_mode:
    'adding a mode back mints a new mode id, so the value every variable held for the removed one does not return',
  delete_measurement: 'adding a measurement back mints a new id',
  delete_annotation_category:
    'a deleted category cannot be brought back under its id, and the annotations that used it keep the old one',
  delete_variable_collection:
    'a deleted collection cannot be brought back under its id, nor its variables and modes',
  delete_component_property:
    're-adding a property mints a new id, and the layers bound to the old one lose the binding',
  detach_instance: 'a detached instance is a plain frame that nothing can re-link to its component',
  boolean_nodes:
    'a boolean group takes its operands in as children, so undoing it means re-homing each one at its old index; run it outside the batch, then batch the edits around it',
  flatten_nodes:
    'flattening outlines the operands into a new vector and discards them, so there is nothing to restore; run it outside the batch',
  create_text_path:
    'the source shape is consumed and the text takes a new id, so the shape cannot come back under its own; run it outside the batch',
  ungroup_nodes: 'ungrouping deletes the group; grouping again makes a new group under a new id',
  remove_animation_style: 're-applying the preset mints a new applied-style id',
  remove_manual_keyframe_track:
    're-applying a removed track mints new track and keyframe ids (measured), so it cannot come back as it was',
};

interface ParsedOp {
  tool: string;
  params: unknown;
  /**
   * The op names an earlier op's result (`"$0"`, batch-refs.ts), so it is resolved and captured
   * just before it applies rather than up front, when what it names does not exist yet.
   */
  deferred: boolean;
}

/**
 * The tools an op may name, derived from the inverse map rather than listed again — membership in
 * INVERSES _is_ the allowlist, so the two can never disagree. Exported for the cross-package
 * registry gate: the server refuses a batch op whose tool has no wire schema, so a tool that
 * becomes batchable without being plugin-dispatched would be refused before it ever reached this
 * handler.
 */
export const BATCHABLE_TOOLS: readonly string[] = Object.keys(INVERSES);

const parseOps = (params: unknown): ParsedOp[] => {
  const ops = (params as { ops?: unknown } | null)?.ops;
  if (!Array.isArray(ops)) throw new TypeError('batch: ops must be an array');
  if (ops.length === 0) throw new TypeError('batch: ops must not be empty');
  const parsed = ops.map((op, i) => {
    const o = op as { tool?: unknown; params?: unknown } | null;
    if (typeof o?.tool !== 'string') throw new TypeError(`batch: ops[${i}].tool must be a string`);
    // Own keys only, in both tables: an inherited name (`constructor`, `__proto__`) is neither
    // undefined nor an inverse, and would otherwise pass here and fail later, mid-capture. Every
    // later INVERSES[op.tool] lookup relies on this having admitted only the table's own names.
    if (ownValue(INVERSES, o.tool) === undefined) {
      const why = ownValue(NON_BATCHABLE, o.tool) ?? 'only write tools can be batched';
      throw new Error(`batch: op '${o.tool}' (index ${i}) is not batchable — ${why}`);
    }
    const parsedOp: ParsedOp = { tool: o.tool, params: o.params ?? {}, deferred: false };
    parsedOp.deferred = opNeedsEarlierResults(parsedOp, i);
    return parsedOp;
  });
  // Checked here as well as on the server: a call can reach this handler without passing a server
  // that knows references (an older leader forwards a newer follower's batch as it came).
  const misordered = batchRefOrderError(parsed);
  if (misordered !== null) throw new Error(misordered);
  return parsed;
};

/** Containers Figma deletes once their last child leaves — and a deleted node's id is gone. */
const SELF_DELETING = new Set(['GROUP', 'BOOLEAN_OPERATION', 'TRANSFORM_GROUP', 'COMPONENT_SET']);

/**
 * Refuse a batch whose moves, taken together, would empty a container Figma then deletes. Each op's
 * capture sees the document as the batch found it, so no single capture can see two ops emptying a
 * group between them; this counts across the whole batch before anything runs.
 */
const refuseEmptiedContainers = async (
  figmaCtx: typeof figma,
  ops: readonly (readonly [index: number, op: ParsedOp])[],
): Promise<void> => {
  const leaving = new Map<
    string,
    { container: BaseNode & ChildrenMixin; ids: Set<string>; ops: Set<string> }
  >();
  /* eslint-disable no-await-in-loop -- few structural ops per batch; read-only */
  for (const [i, op] of ops) {
    const moves = INVERSES[op.tool]!.moves;
    if (moves === undefined) continue;
    const { nodeIds, destinationId } = await moves(figmaCtx, op.params);
    for (const id of nodeIds) {
      const node = await figmaCtx.getNodeByIdAsync(id);
      const parent = node !== null && 'parent' in node ? node.parent : null;
      if (parent === null || !SELF_DELETING.has(parent.type) || parent.id === destinationId)
        continue;
      const entry = leaving.get(parent.id) ?? {
        container: parent as BaseNode & ChildrenMixin,
        ids: new Set<string>(),
        ops: new Set<string>(),
      };
      entry.ids.add(id);
      entry.ops.add(`op ${i} (${op.tool})`);
      leaving.set(parent.id, entry);
    }
  }
  /* eslint-enable no-await-in-loop */
  for (const { container, ids, ops: by } of leaving.values()) {
    if (ids.size >= container.children.length) {
      throw new Error(
        `batch: ${[...by].join(', ')} would empty ${container.type} ${container.id}, which Figma ` +
          'then deletes — a deleted node cannot come back under its id, so this batch has no ' +
          'faithful rollback (move the container itself, or keep one child in it)',
      );
    }
  }
};

interface Captured {
  state: unknown;
  guard: InstanceGuard[];
  layout: LayoutScope;
}

const captureOp = async (
  figmaCtx: typeof figma,
  op: ParsedOp,
  walks?: LayoutWalks,
): Promise<Captured> => {
  const inverse = INVERSES[op.tool]!;
  const state = await inverse.capture(figmaCtx, op.params);
  const touched = inverse.touches?.(op.params, state) ?? [];
  const resized = inverse.resizes?.(op.params, state) ?? [];
  const [guard, layout] = await Promise.all([
    touched.length > 0 ? captureOverrideGuard(figmaCtx, touched, inverse.hidden === true) : [],
    resized.length > 0 ? captureLayoutScope(figmaCtx, resized, walks) : [],
  ]);
  return { state, guard, layout };
};

/**
 * Undo one op: its own inverse, then the instance overrides it disturbed (a reset can resize an
 * instance), then any box the layout pushed. Resolves to the residue notes, if any.
 */
const undoOp = async (
  figmaCtx: typeof figma,
  op: ParsedOp,
  captured: Captured,
  result: unknown,
): Promise<string | undefined> => {
  const own = await INVERSES[op.tool]!.undo(figmaCtx, op.params, captured.state, result);
  const overrides =
    captured.guard.length > 0 ? await restoreOverrideGuard(figmaCtx, captured.guard) : undefined;
  await restoreLayoutDrift(figmaCtx, captured.layout);
  return notesOf([own, overrides]);
};

/**
 * A failure met before any op ran, saying so: "node … not found" alone left the caller to guess
 * whether the ops before it had landed. Figma can reject with a bare string (measured: "Unable to
 * establish connection to Figma after 10 seconds"), which becomes an Error here too.
 */
const failedBeforeApply = (err: unknown, which = ''): Error =>
  new Error(
    `batch: ${which}nothing was applied: ${err instanceof Error ? err.message : String(err)}`,
    { cause: err },
  );

/**
 * Build the batch handler. `apply` is the map of raw write handlers (un-idempotent — the whole
 * batch carries one requestId and is wrapped once at the top level, so each op runs exactly once on
 * replay).
 */
export const createBatchHandler =
  (figmaCtx: typeof figma, apply: SandboxHandlers): SandboxToolHandler =>
  async params => {
    const ops = parseOps(params);
    for (const op of ops) {
      if (ownValue(apply, op.tool) === undefined) {
        throw new Error(`batch: no handler for op '${op.tool}'`);
      }
    }
    // A deferred op's moves cannot be known before what it names exists, so the batch-wide count
    // covers the others — with none deferred, exactly the count it always was. From the first
    // deferred op on, each op is checked again against the file as it stands when it is about to
    // run (below), which is exact without any counting across ops.
    try {
      await refuseEmptiedContainers(
        figmaCtx,
        [...ops.entries()].filter(([, op]) => !op.deferred),
      );
    } catch (err) {
      throw failedBeforeApply(err);
    }
    const firstDeferred = ops.findIndex(op => op.deferred);

    // Phase 1 — capture (read-only). Reads are independent, so resolve them together.
    // A deferred op is captured in phase 2, just before it applies: the earlier ops are what make
    // its target exist, and undo runs in reverse, so the state right before it is the state its
    // undo has to put back.
    const walks: LayoutWalks = new Map();
    const captured = await Promise.all(
      ops.map(async (op, i) => {
        if (op.deferred) return undefined;
        try {
          return await captureOp(figmaCtx, op, walks);
        } catch (err) {
          throw failedBeforeApply(err, `op ${i} (${op.tool}) failed, `);
        }
      }),
    );
    const flowsBefore = captureFlows(figmaCtx);

    // Phase 2 — apply in order; roll back already-applied ops on the first failure.
    const results: unknown[] = [];
    const tools = ops.map(op => op.tool);
    const layersWanted = copiedLayersWanted(ops);
    const copies: (ReadonlyMap<string, string> | undefined)[] = [];
    /* eslint-disable no-await-in-loop -- apply order is significant and rollback needs partial results */
    for (let i = 0; i < ops.length; i += 1) {
      let op = ops[i]!;
      try {
        // Here rather than right after the clone, so a failure to read it still rolls the clone back.
        const layers = layersWanted.get(i - 1);
        if (layers !== undefined) {
          const { nodeId } = ops[i - 1]!.params as { nodeId: string };
          copies[i - 1] = await mapCopiedLayers(figmaCtx, layers, nodeId, i - 1, results, copies);
        }
        if (op.deferred) {
          // Undo is handed the arguments the op actually ran with, never the references.
          op = { ...op, params: await resolveOpRefs(figmaCtx, op, i, results, tools, copies) };
          ops[i] = op;
        }
        if (firstDeferred !== -1 && i >= firstDeferred)
          await refuseEmptiedContainers(figmaCtx, [[i, op]]);
        if (op.deferred) captured[i] = await captureOp(figmaCtx, op);
        results.push(await apply[op.tool]!(op.params));
      } catch (err) {
        // Unwind applied ops in reverse. Keep going even if one undo throws, but record which ones
        // failed — and which restored with residue — so the error never claims a clean rollback
        // that didn't happen.
        const undoFailures: string[] = [];
        const residue: string[] = [];
        for (let j = i - 1; j >= 0; j -= 1) {
          try {
            const note = await undoOp(figmaCtx, ops[j]!, captured[j]!, results[j]);
            if (note !== undefined) residue.push(`op ${j} (${ops[j]!.tool}): ${note}`);
          } catch (undoErr) {
            const m = undoErr instanceof Error ? undoErr.message : String(undoErr);
            undoFailures.push(`op ${j} (${ops[j]!.tool}): ${m}`);
          }
        }
        for (const note of restoreFlows(figmaCtx, flowsBefore)) residue.push(`flows: ${note}`);
        const message = err instanceof Error ? err.message : String(err);
        const rollback =
          undoFailures.length === 0
            ? `rolled back ${i} applied op(s)`
            : `rolled back ${i - undoFailures.length}/${i} op(s); ${undoFailures.length} undo(s) FAILED [${undoFailures.join('; ')}] — document may be partially changed`;
        const leftover =
          residue.length === 0 ? '' : ` (restored with residue: ${residue.join('; ')})`;
        throw new Error(`batch: op ${i} (${op.tool}) failed, ${rollback}${leftover}: ${message}`, {
          cause: err,
        });
      }
    }
    /* eslint-enable no-await-in-loop */

    const result: BatchResult = { ok: true, results };
    return result;
  };
