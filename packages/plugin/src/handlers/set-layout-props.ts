import type { LayoutPropsResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';
import { readTracks, TRACKS_UNREAD } from '../grid-tracks.js';
import { clearedMaxLines } from './text-limit.js';

type SizingAxis = 'layoutSizingHorizontal' | 'layoutSizingVertical';

/** The tracks a grid's sizing on each axis governs: its width the columns, its height the rows. */
export const GRID_TRACKS_OF = {
  layoutSizingHorizontal: 'gridColumnSizes',
  layoutSizingVertical: 'gridRowSizes',
} as const;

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
): Map<SizingAxis, number[]> => {
  const flex = new Map<SizingAxis, number[]>();
  if ((node as { layoutMode?: unknown }).layoutMode !== 'GRID') return flex;
  for (const axis of ['layoutSizingHorizontal', 'layoutSizingVertical'] as const) {
    if (p[axis] !== 'HUG') continue;
    const indexes = (trackTypes(node, axis) ?? []).flatMap((type, i) =>
      type === 'FLEX' ? [i] : [],
    );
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
  if (!(axis in node)) throw new Error(`set_layout_props: node ${nodeId} does not support ${axis}`);
  try {
    node[axis] = value;
  } catch (err) {
    throw new Error(
      `set_layout_props: cannot set ${axis}=${value} on node ${nodeId} — HUG needs an auto-layout ` +
        `frame or text node, FILL needs an auto-layout parent`,
      { cause: err },
    );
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

    if (typeof p.layoutAlign === 'string') {
      // Figma dropped per-child alignment: MIN / CENTER / MAX are deprecated and a write is reset to
      // INHERIT, so it would report ok and change nothing (measured).
      if (p.layoutAlign !== 'STRETCH' && p.layoutAlign !== 'INHERIT') {
        throw new TypeError(
          `set_layout_props: layoutAlign ${p.layoutAlign} no longer does anything in Figma — every ` +
            `child of an auto-layout frame shares its counterAxisAlignItems. To align one child ` +
            `alone, wrap it in its own auto-layout frame, or set layoutPositioning ABSOLUTE and ` +
            `use align_nodes.`,
        );
      }
      n.layoutAlign = p.layoutAlign;
    }
    if (typeof p.layoutGrow === 'number') n.layoutGrow = p.layoutGrow;
    if (typeof p.layoutPositioning === 'string') n.layoutPositioning = p.layoutPositioning;
    const flex = flexTracksBefore(node, p);
    setSizing(n, 'layoutSizingHorizontal', p.layoutSizingHorizontal, p.nodeId);
    setSizing(n, 'layoutSizingVertical', p.layoutSizingVertical, p.nodeId);
    const converted = hugConvertedTracks(node, flex);

    // Min/max size bounds (null clears). Figma throws outside the supported context (an
    // auto-layout frame or its direct child) — translate to an actionable message.
    const bounds = node as Partial<Record<SizeBound, number | null>>;
    for (const bound of SIZE_BOUNDS) {
      const v = p[bound];
      if (v === undefined) continue;
      if (!(bound in node)) {
        throw new Error(`set_layout_props: node ${p.nodeId} does not support ${bound}`);
      }
      try {
        bounds[bound] = v as number | null;
      } catch (err) {
        throw new Error(
          `set_layout_props: cannot set ${bound} on node ${p.nodeId} — min/max bounds apply to ` +
            `auto-layout frames and their direct children`,
          { cause: err },
        );
      }
    }

    if (typeof p.clipsContent === 'boolean') {
      (node as { clipsContent: boolean }).clipsContent = p.clipsContent;
    }
    const cleared = node.type === 'TEXT' ? clearedMaxLines(node, maxLinesBefore) : undefined;
    const adjusted = [...(cleared === undefined ? [] : [cleared]), ...converted].join('; ');
    const result: LayoutPropsResult = {
      ok: true,
      nodeId: node.id,
      ...(adjusted !== '' && { adjusted }),
    };
    return result;
  };
