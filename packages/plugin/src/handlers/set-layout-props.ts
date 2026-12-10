import type { LayoutPropsResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';
import { GRID_TRACKS_OF, readTracks, TRACKS_UNREAD } from '../grid-tracks.js';
import { captureLayoutProps, type GeometryState, undoLayoutProps } from './batch.js';
import { putBackOnFailure } from './put-back.js';
import { clearedMaxLines } from './text-limit.js';

type SizingAxis = 'layoutSizingHorizontal' | 'layoutSizingVertical';

/**
 * One axis's track types, or undefined when they could not be read — this plugin session out of
 * callback ids, or any other error. The read only feeds `adjusted`, so it can never fail a write
 * that applies without it.
 */
const trackTypes = (grid: object, axis: SizingAxis): string[] | undefined => {
  try {
    const read = readTracks(() =>
      ((grid as Record<string, unknown>)[GRID_TRACKS_OF[axis]] as readonly { type: string }[]).map(
        track => track.type,
      ),
    );
    return read === TRACKS_UNREAD ? undefined : read;
  } catch {
    return undefined;
  }
};

/**
 * A grid that hugs an axis has no free space to share out, so Figma turns that axis's FLEX tracks
 * (fractions, `1fr`) into HUG ones (`auto`) the moment the axis goes HUG — the other axis, and
 * FIXED and HUG tracks, are left as they were — and putting the axis back to FIXED or FILL does not
 * turn them back (all measured). The write asked only for the sizing, so name the tracks it
 * changed. Read only on a grid set to HUG, and only the tracks of that axis: each read spends this
 * plugin session's callback ids (grid-tracks.ts).
 */
const flexTracksBefore = (
  node: object,
  p: Partial<Record<SizingAxis, unknown>>,
  captured: Record<string, unknown> | undefined,
): Map<SizingAxis, number[]> => {
  const flex = new Map<SizingAxis, number[]>();
  if ((node as { layoutMode?: unknown }).layoutMode !== 'GRID') return flex;
  for (const axis of ['layoutSizingHorizontal', 'layoutSizingVertical'] as const) {
    if (p[axis] !== 'HUG') continue;
    // The put-back's snapshot already read these tracks (captureLayoutProps): reading them again
    // would spend the callback ids twice. Without a snapshot, read them here as before.
    const types =
      captured === undefined
        ? trackTypes(node, axis)
        : (captured[GRID_TRACKS_OF[axis]] as readonly { type: string }[] | null)?.map(t => t.type);
    const indexes = (types ?? []).flatMap((type, i) => (type === 'FLEX' ? [i] : []));
    if (indexes.length > 0) flex.set(axis, indexes);
  }
  return flex;
};

/** What became of the FLEX tracks `flexTracksBefore` found, once the sizing is written. */
const hugConvertedTracks = (node: object, flex: Map<SizingAxis, number[]>): string[] =>
  [...flex].flatMap(([axis, before]) => {
    const after = trackTypes(node, axis);
    const converted = after === undefined ? before : before.filter(i => after[i] === 'HUG');
    if (converted.length === 0) return [];
    const kind = axis === 'layoutSizingHorizontal' ? 'column' : 'row';
    const tracks = `FLEX ${kind}${converted.length === 1 ? '' : 's'} ${converted.join(', ')} (from 0)`;
    const why = 'a grid that hugs its content has no free space to share out';
    return [
      after === undefined
        ? `the grid's ${tracks}, which Figma turns into HUG when the grid hugs (fr → auto), could ` +
          'not be read back to confirm it'
        : `Figma turned the grid's ${tracks} into HUG (fr → auto): ${why}, and setting FIXED or ` +
          'FILL again does not turn them back',
    ];
  });

const SIZE_BOUNDS = ['minWidth', 'maxWidth', 'minHeight', 'maxHeight'] as const;
type SizeBound = (typeof SIZE_BOUNDS)[number];

/**
 * Apply a HUG / FILL / FIXED sizing value to one axis. Figma throws when the context is wrong (HUG
 * needs an auto-layout frame or text node; FILL needs an auto-layout parent) — turn that into an
 * actionable message instead of a raw plugin exception.
 */
const setSizing = (
  node: Partial<Record<SizingAxis, string>>,
  axis: SizingAxis,
  value: unknown,
  nodeId: string,
): void => {
  if (typeof value !== 'string') return;
  try {
    node[axis] = value;
  } catch (err) {
    throw new Error(sizingRefusal(axis, value, nodeId), { cause: err });
  }
};

const sizingRefusal = (axis: SizingAxis, value: string, nodeId: string): string =>
  `set_layout_props: cannot set ${axis}=${value} on node ${nodeId} — HUG needs an auto-layout ` +
  `frame or text node, FILL needs an auto-layout parent`;

const boundRefusal = (bound: SizeBound, nodeId: string): string =>
  `set_layout_props: cannot set ${bound} on node ${nodeId} — min/max bounds apply to ` +
  `auto-layout frames and their direct children`;

const isAutoLayout = (node: BaseNode | null): boolean => {
  const mode = (node as { layoutMode?: unknown } | null)?.layoutMode;
  return typeof mode === 'string' && mode !== 'NONE';
};

/**
 * Refuse, before anything is written, what Figma is known to refuse — in the order the writes go,
 * so a call with several problems names the same one it always did. Refused part-way, a call used
 * to leave the writes before the refusal behind (measured on main: a FILL refused after layoutGrow
 * landed; a HUG refused after the other axis went FILL and widened the node 120 → 600). Each rule
 * is Figma's, measured: ABSOLUTE and FILL need an auto-layout parent (a plain frame, group,
 * section, component set or the page refused both; a grid took both), and FILL is refused on an
 * ABSOLUTE child; HUG is taken by an auto-layout frame, or a text whose parent is auto-layout (a
 * text on the page or in a plain frame, a rectangle, ellipse, group, plain frame, and a component
 * or instance without auto-layout all refused it); min/max need the node or its parent to be
 * auto-layout. Anything these do not cover is still Figma's to refuse, and put back.
 */
const refuseBeforeWriting = (
  node: SceneNode,
  p: Partial<Record<SizingAxis | SizeBound | 'layoutPositioning', unknown>>,
  nodeId: string,
): void => {
  const inAutoLayout = isAutoLayout(node.parent);
  const ownAutoLayout = isAutoLayout(node);
  if (p.layoutPositioning === 'ABSOLUTE' && !inAutoLayout) {
    throw new Error(
      `set_layout_props: cannot set layoutPositioning=ABSOLUTE on node ${nodeId} — ABSOLUTE ` +
        'needs an auto-layout parent',
    );
  }
  const positioning =
    typeof p.layoutPositioning === 'string'
      ? p.layoutPositioning
      : (node as { layoutPositioning?: unknown }).layoutPositioning;
  for (const axis of ['layoutSizingHorizontal', 'layoutSizingVertical'] as const) {
    const value = p[axis];
    if (typeof value !== 'string') continue;
    if (!(axis in node))
      throw new Error(`set_layout_props: node ${nodeId} does not support ${axis}`);
    const refused =
      value === 'FILL'
        ? !inAutoLayout || positioning === 'ABSOLUTE'
        : value === 'HUG' && !ownAutoLayout && !(node.type === 'TEXT' && inAutoLayout);
    if (refused) throw new Error(sizingRefusal(axis, value, nodeId));
  }
  for (const bound of SIZE_BOUNDS) {
    if (p[bound] === undefined) continue;
    if (!(bound in node))
      throw new Error(`set_layout_props: node ${nodeId} does not support ${bound}`);
    if (!ownAutoLayout && !inAutoLayout) throw new Error(boundRefusal(bound, nodeId));
  }
};

/**
 * Set a node's auto-layout sizing and child properties. layoutSizingHorizontal/Vertical (HUG / FILL
 * / FIXED) size a frame to its content or make a child fill its parent; layoutAlign / layoutGrow /
 * layoutPositioning are the older per-axis child properties. Figma exposes layoutAlign on any
 * SceneNode, so we set whatever is provided and leave the rest unchanged. Sizing is applied last so
 * it wins over layoutAlign/layoutGrow when both are given.
 */
export const createSetLayoutPropsHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as {
      nodeId?: unknown;
      clipsContent?: unknown;
      layoutSizingHorizontal?: unknown;
      layoutSizingVertical?: unknown;
      layoutAlign?: unknown;
      layoutGrow?: unknown;
      layoutPositioning?: unknown;
      minWidth?: unknown;
      maxWidth?: unknown;
      minHeight?: unknown;
      maxHeight?: unknown;
    };
    if (typeof p.nodeId !== 'string')
      throw new TypeError('set_layout_props: nodeId must be a string');
    if (p.clipsContent !== undefined && typeof p.clipsContent !== 'boolean') {
      throw new TypeError('set_layout_props: clipsContent must be a boolean');
    }
    if (p.layoutGrow !== undefined && (typeof p.layoutGrow !== 'number' || p.layoutGrow < 0)) {
      throw new TypeError('set_layout_props: layoutGrow must be a non-negative number');
    }
    for (const bound of SIZE_BOUNDS) {
      const v = p[bound];
      if (v !== undefined && v !== null && (typeof v !== 'number' || v <= 0)) {
        throw new TypeError(`set_layout_props: ${bound} must be a positive number or null`);
      }
    }

    const node = await figmaCtx.getNodeByIdAsync(p.nodeId);
    if (node === null) throw new Error(`set_layout_props: node ${p.nodeId} not found`);
    if (p.clipsContent !== undefined && !('clipsContent' in node)) {
      throw new Error(`set_layout_props: node ${p.nodeId} does not support clipsContent`);
    }
    if (!('layoutAlign' in node)) {
      throw new Error(`set_layout_props: node ${p.nodeId} has no auto-layout child properties`);
    }
    // A text's line count, to tell whether this call cleared it (see clearedMaxLines).
    const maxLinesBefore = node.type === 'TEXT' ? node.maxLines : null;
    const n = node as SceneNode & {
      layoutAlign: string;
      layoutGrow: number;
      layoutPositioning: string;
      layoutSizingHorizontal?: string;
      layoutSizingVertical?: string;
    };

    // Figma dropped per-child alignment: MIN / CENTER / MAX are deprecated and a write is reset to
    // INHERIT, so it would report ok and change nothing (measured).
    if (
      typeof p.layoutAlign === 'string' &&
      p.layoutAlign !== 'STRETCH' &&
      p.layoutAlign !== 'INHERIT'
    ) {
      throw new TypeError(
        `set_layout_props: layoutAlign ${p.layoutAlign} no longer does anything in Figma — every ` +
          `child of an auto-layout frame shares its counterAxisAlignItems. To align one child ` +
          `alone, wrap it in its own auto-layout frame, or set layoutPositioning ABSOLUTE and ` +
          `use align_nodes.`,
      );
    }
    refuseBeforeWriting(n, p, p.nodeId);

    // A refusal none of the checks above foresaw puts back what this call already wrote — batch's
    // own snapshot for the tool, without the region around the node: Figma re-derives the layout
    // around a box once the box is back. If the snapshot cannot be taken the call goes ahead as
    // before, without the put-back, rather than failing a write that would have worked.
    let before: GeometryState | null = null;
    try {
      before = await captureLayoutProps(figmaCtx, node.id, node, p);
    } catch {
      before = null;
    }
    const nodeId = p.nodeId;
    let converted: string[] = [];
    await putBackOnFailure(
      () => {
        if (typeof p.layoutAlign === 'string') n.layoutAlign = p.layoutAlign;
        if (typeof p.layoutGrow === 'number') n.layoutGrow = p.layoutGrow;
        if (typeof p.layoutPositioning === 'string') n.layoutPositioning = p.layoutPositioning;
        const flex = flexTracksBefore(node, p, before?.tracks);
        setSizing(n, 'layoutSizingHorizontal', p.layoutSizingHorizontal, nodeId);
        setSizing(n, 'layoutSizingVertical', p.layoutSizingVertical, nodeId);
        converted = hugConvertedTracks(node, flex);

        // Min/max size bounds (null clears).
        const bounds = node as Partial<Record<SizeBound, number | null>>;
        for (const bound of SIZE_BOUNDS) {
          const v = p[bound];
          if (v === undefined) continue;
          try {
            bounds[bound] = v as number | null;
          } catch (err) {
            throw new Error(boundRefusal(bound, nodeId), { cause: err });
          }
        }

        if (typeof p.clipsContent === 'boolean') {
          (node as { clipsContent: boolean }).clipsContent = p.clipsContent;
        }
      },
      before === null ? null : () => undoLayoutProps(figmaCtx, before!),
      'node',
    );
    const cleared = node.type === 'TEXT' ? clearedMaxLines(node, maxLinesBefore) : undefined;
    const adjusted = [...(cleared === undefined ? [] : [cleared]), ...converted].join('; ');
    const result: LayoutPropsResult = {
      ok: true,
      nodeId: node.id,
      ...(adjusted !== '' && { adjusted }),
    };
    return result;
  };
