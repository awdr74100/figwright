import type { MutateResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';
import { type AutoLayoutState, captureAutoLayout, undoAutoLayout } from './batch.js';
import { putBackOnFailure } from './put-back.js';

const LAYOUT_MODES = new Set(['NONE', 'HORIZONTAL', 'VERTICAL', 'GRID']);

type AutoLayoutTarget = {
  layoutMode: string;
  paddingTop: number;
  paddingRight: number;
  paddingBottom: number;
  paddingLeft: number;
  itemSpacing: number;
  primaryAxisAlignItems: string;
  counterAxisAlignItems: string;
  layoutWrap: string;
  counterAxisSpacing: number | null;
  counterAxisAlignContent: string;
  itemReverseZIndex: boolean;
  strokesIncludedInLayout: boolean;
  gridRowCount: number;
  gridColumnCount: number;
  gridRowGap: number;
  gridColumnGap: number;
  gridItemsPositioning: string;
  gridAutoTracks: string;
  children: readonly SceneNode[];
};

/** A child Figma left without a cell: anchor -1 on either axis, outside an absolute escape. */
const withoutCell = (child: SceneNode): boolean => {
  const c = child as SceneNode & {
    gridRowAnchorIndex?: number;
    gridColumnAnchorIndex?: number;
    layoutPositioning?: string;
  };
  return (
    c.layoutPositioning !== 'ABSOLUTE' &&
    ((c.gridRowAnchorIndex ?? 0) < 0 || (c.gridColumnAnchorIndex ?? 0) < 0)
  );
};

export const createSetAutoLayoutHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as Record<string, unknown>;
    if (typeof p.nodeId !== 'string')
      throw new TypeError('set_auto_layout: nodeId must be a string');
    if (typeof p.layoutMode !== 'string' || !LAYOUT_MODES.has(p.layoutMode)) {
      throw new TypeError(
        'set_auto_layout: layoutMode must be NONE / HORIZONTAL / VERTICAL / GRID',
      );
    }
    const node = await figmaCtx.getNodeByIdAsync(p.nodeId);
    if (node === null || !('layoutMode' in node)) {
      throw new Error(`set_auto_layout: node ${p.nodeId} not found or has no auto layout`);
    }
    const target = node as unknown as AutoLayoutTarget;

    // Wrap cross-axis (counterAxisSpacing / counterAxisAlignContent → CSS row-gap, column-gap on a
    // vertical wrap / align-content) is only meaningful on a wrapping flex. Validate BEFORE any
    // mutation — this is a contradiction in the inputs, and rejecting it after layoutWrap was
    // already applied would leave a partial change behind (caught live). Rejected loudly rather
    // than deferred to Figma, whose silent ignore is the worst failure mode for an authoring tool.
    const wantsCrossAxis =
      p.counterAxisSpacing !== undefined || p.counterAxisAlignContent !== undefined;
    if (wantsCrossAxis && (p.layoutMode === 'HORIZONTAL' || p.layoutMode === 'VERTICAL')) {
      const effectiveWrap = typeof p.layoutWrap === 'string' ? p.layoutWrap : target.layoutWrap;
      if (effectiveWrap !== 'WRAP') {
        throw new Error(
          'set_auto_layout: counterAxisSpacing / counterAxisAlignContent apply only to a ' +
            'wrapping flex — pass layoutWrap: "WRAP" (in this call or before)',
        );
      }
    }

    // While gridAutoTracks is ROWS, Figma owns the row count and throws on any write to it — even
    // of the value it already has (measured). A fresh GRID starts at NONE (measured).
    if (p.layoutMode === 'GRID' && typeof p.gridRowCount === 'number') {
      const currentAutoTracks = target.layoutMode === 'GRID' ? target.gridAutoTracks : 'NONE';
      if ((p.gridAutoTracks ?? currentAutoTracks) === 'ROWS') {
        throw new Error(
          'set_auto_layout: gridRowCount is managed by Figma while gridAutoTracks is ROWS — ' +
            'omit it, or pass gridAutoTracks: "NONE" to set the row count yourself',
        );
      }
    }

    // Values Figma refuses (measured), checked before anything is written: refused part-way, the
    // call used to leave the frame switched to auto-layout and its children re-placed. Each is
    // checked only where it is written — BASELINE on a VERTICAL layout (NONE and GRID never write
    // the cross-axis alignment), padding under any layout, gaps on a grid.
    if (p.layoutMode === 'VERTICAL' && p.counterAxisAlignItems === 'BASELINE') {
      throw new Error(
        'set_auto_layout: counterAxisAlignItems BASELINE lines children up by their text ' +
          'baselines along a row, so it needs layoutMode HORIZONTAL',
      );
    }
    const atLeastZero =
      p.layoutMode === 'NONE'
        ? []
        : [
            'paddingTop',
            'paddingRight',
            'paddingBottom',
            'paddingLeft',
            ...(p.layoutMode === 'GRID' ? ['gridRowGap', 'gridColumnGap'] : []),
          ];
    for (const key of atLeastZero) {
      if (typeof p[key] === 'number' && (p[key] as number) < 0) {
        throw new Error(`set_auto_layout: ${key} must be 0 or more`);
      }
    }

    // A refusal none of the checks foresaw (a grid row cut that would delete an occupied row,
    // measured) puts back what this call already wrote: batch's own snapshot for the tool — the
    // frame's layout fields, its box and its children's. A grid's track sizes are read only when
    // this call can change them, since each read spends the plugin session's callback ids. If the
    // snapshot cannot be taken the call goes ahead as before, without the put-back.
    const changesGrid = [
      'gridRowCount',
      'gridColumnCount',
      'gridItemsPositioning',
      'gridAutoTracks',
    ].some(key => p[key] !== undefined);
    const changesTracks = target.layoutMode === 'GRID' && (p.layoutMode !== 'GRID' || changesGrid);
    // A new mode, or a grid's cells, re-place every child; under the same mode the layout puts the
    // in-flow children back by itself, and only those placed by constraints need recording.
    const rePlacesChildren =
      target.layoutMode !== p.layoutMode || (p.layoutMode === 'GRID' && changesGrid);
    let before: { state: AutoLayoutState; unread: boolean } | null = null;
    try {
      before = await captureAutoLayout(
        figmaCtx,
        node.id,
        node as FrameNode,
        changesTracks,
        rePlacesChildren ? 'all' : 'absolute',
      );
    } catch {
      before = null;
    }
    const putBack =
      before === null
        ? null
        : async (): Promise<string | undefined> => {
            const notes = [
              await undoAutoLayout(figmaCtx, before!.state),
              before!.unread
                ? `the track sizes of grid ${node.id} could not be read beforehand — this plugin ` +
                  'session can no longer read grid tracks — so they were not checked'
                : undefined,
            ].filter((note): note is string => note !== undefined);
            return notes.length > 0 ? notes.join('; ') : undefined;
          };

    await putBackOnFailure(
      () => {
        // A flowing grid back to MANUAL: Figma returns each child to the cell it held the last time
        // the grid was MANUAL — and leaves a child that never held one, or whose cell no longer
        // exists, with no cell at all (measured: a grid that was born flowing lost every child's
        // cell and collapsed to one row; children overlapped). That cannot be checked beforehand,
        // so it is tried before anything else is written, and undone exactly when it fails: under
        // ROW_AUTO_FLOW the cells are a function of layer order alone.
        if (
          p.layoutMode === 'GRID' &&
          p.gridItemsPositioning === 'MANUAL' &&
          target.layoutMode === 'GRID' &&
          target.gridItemsPositioning === 'ROW_AUTO_FLOW'
        ) {
          target.gridItemsPositioning = 'MANUAL';
          const lost = target.children.filter(withoutCell).length;
          if (lost > 0) {
            target.gridItemsPositioning = 'ROW_AUTO_FLOW';
            throw new Error(
              `set_auto_layout: switching ${node.id} to MANUAL would leave ${lost} of its ` +
                `${target.children.length} children without a cell — Figma only puts a child ` +
                'back in a cell it held before the grid flowed, and only while that cell still ' +
                'exists. Nothing was changed; keep ROW_AUTO_FLOW',
            );
          }
        }

        // Set the mode first: grid counts / gaps only become writable once layoutMode is GRID. Only
        // when it changes — assigning GRID to a frame that is already GRID resets it to Figma's
        // default grid (measured: a 3-column grid came back with 2 columns and every child
        // re-placed, no error).
        if (target.layoutMode !== p.layoutMode) target.layoutMode = p.layoutMode as string;

        if (p.layoutMode !== 'NONE') {
          // padding is common to HORIZONTAL / VERTICAL / GRID
          for (const key of [
            'paddingTop',
            'paddingRight',
            'paddingBottom',
            'paddingLeft',
          ] as const) {
            if (typeof p[key] === 'number') target[key] = p[key] as number;
          }
          if (p.layoutMode === 'GRID') {
            // The modes go around the counts: NONE and ROW_AUTO_FLOW before them, so the row count
            // is writable and a column cut re-flows the children (measured) instead of hitting an
            // occupied cell; ROWS after them. MANUAL was settled above, before anything else.
            if (p.gridAutoTracks === 'NONE') target.gridAutoTracks = 'NONE';
            if (p.gridItemsPositioning === 'ROW_AUTO_FLOW')
              target.gridItemsPositioning = 'ROW_AUTO_FLOW';
            for (const key of [
              'gridRowCount',
              'gridColumnCount',
              'gridRowGap',
              'gridColumnGap',
            ] as const) {
              if (typeof p[key] === 'number') target[key] = p[key] as number;
            }
            if (p.gridAutoTracks === 'ROWS') target.gridAutoTracks = 'ROWS';
          } else {
            if (typeof p.itemSpacing === 'number') target.itemSpacing = p.itemSpacing;
            if (typeof p.primaryAxisAlignItems === 'string')
              target.primaryAxisAlignItems = p.primaryAxisAlignItems;
            if (typeof p.counterAxisAlignItems === 'string')
              target.counterAxisAlignItems = p.counterAxisAlignItems;
            if (typeof p.layoutWrap === 'string') target.layoutWrap = p.layoutWrap;
            // Wrap cross-axis, validated up front; applied after layoutWrap so enabling wrap and
            // setting its track gap works in one call.
            if (typeof p.counterAxisSpacing === 'number')
              target.counterAxisSpacing = p.counterAxisSpacing;
            if (typeof p.counterAxisAlignContent === 'string')
              target.counterAxisAlignContent = p.counterAxisAlignContent;
            // Paint order / stroke-in-layout — the write mirrors of the serializer's new reads.
            if (typeof p.itemReverseZIndex === 'boolean')
              target.itemReverseZIndex = p.itemReverseZIndex;
            if (typeof p.strokesIncludedInLayout === 'boolean')
              target.strokesIncludedInLayout = p.strokesIncludedInLayout;
          }
        }
      },
      putBack,
      'frame',
    );

    const result: MutateResult = { ok: true, nodeId: node.id };
    return result;
  };
