import { z } from 'zod';

import type { ToolSpec } from './spec.js';

export const SET_AUTO_LAYOUT_TOOL_NAME = 'set_auto_layout';

export const setAutoLayoutTool: ToolSpec = {
  name: SET_AUTO_LAYOUT_TOOL_NAME,
  description:
    "Configure a frame's auto layout. layoutMode NONE disables it; HORIZONTAL/VERTICAL enable flex " +
    '(padding / itemSpacing / alignment / wrap, plus counterAxisSpacing / counterAxisAlignContent ' +
    'for the wrapped cross axis — the CSS row-gap (column-gap when VERTICAL) / align-content — and ' +
    'itemReverseZIndex / ' +
    'strokesIncludedInLayout for paint order and stroke-in-layout); GRID enables CSS-Grid-style ' +
    'layout (padding / gridRowCount / gridColumnCount / gridRowGap / gridColumnGap, plus ' +
    'gridItemsPositioning / gridAutoTracks for children that flow into cells by order and rows ' +
    'that grow with them). Setting GRID on a frame that is already a grid keeps its tracks and ' +
    'placements. ' +
    'Returns { ok, nodeId }.',
  inputSchema: z.object({
    nodeId: z.string(),
    layoutMode: z.enum(['NONE', 'HORIZONTAL', 'VERTICAL', 'GRID']),
    paddingTop: z.number().min(0).optional(),
    paddingRight: z.number().min(0).optional(),
    paddingBottom: z.number().min(0).optional(),
    paddingLeft: z.number().min(0).optional(),
    // HORIZONTAL / VERTICAL
    itemSpacing: z.number().optional(),
    primaryAxisAlignItems: z
      .enum(['MIN', 'CENTER', 'MAX', 'SPACE_BETWEEN', 'SPACE_EVENLY', 'SPACE_AROUND'])
      .optional()
      .describe(
        'Main-axis distribution (CSS justify-content). MIN / CENTER / MAX pack the children; ' +
          'the SPACE_* values spread them — SPACE_BETWEEN puts the extra space only between ' +
          'children (first and last flush with the edges), SPACE_EVENLY makes every gap equal ' +
          'including the two edge gaps, SPACE_AROUND gives each child equal space on both sides ' +
          'so the edge gaps are half the gaps between children',
      ),
    counterAxisAlignItems: z.enum(['MIN', 'CENTER', 'MAX', 'BASELINE']).optional(),
    layoutWrap: z.enum(['NO_WRAP', 'WRAP']).optional(),
    counterAxisSpacing: z
      .number()
      .min(0)
      .optional()
      .describe(
        'Cross-axis gap between wrapped tracks (px): rows of a HORIZONTAL wrap (CSS row-gap), ' +
          'columns of a VERTICAL one (CSS column-gap). Requires layoutWrap WRAP (settable in the ' +
          'same call); ignored under counterAxisAlignContent SPACE_BETWEEN',
      ),
    counterAxisAlignContent: z
      .enum(['AUTO', 'SPACE_BETWEEN'])
      .optional()
      .describe(
        'How wrapped tracks distribute along the cross axis: AUTO packs them at ' +
          'counterAxisSpacing, SPACE_BETWEEN spreads them (align-content). Requires layoutWrap WRAP',
      ),
    itemReverseZIndex: z
      .boolean()
      .optional()
      .describe(
        'Paint later siblings UNDER earlier ones (reversed canvas order) — the stacked-avatars / ' +
          'overlapping-cards pattern, usually with negative itemSpacing. HORIZONTAL/VERTICAL only',
      ),
    strokesIncludedInLayout: z
      .boolean()
      .optional()
      .describe(
        'Make strokes take up layout space (gaps/padding grow by the stroke weight); Figma ' +
          'defaults to excluding them. HORIZONTAL/VERTICAL only',
      ),
    // GRID
    gridRowCount: z.number().int().positive().optional(),
    gridColumnCount: z.number().int().positive().optional(),
    gridRowGap: z.number().min(0).optional(),
    gridColumnGap: z.number().min(0).optional(),
    gridItemsPositioning: z
      .enum(['MANUAL', 'ROW_AUTO_FLOW'])
      .optional()
      .describe(
        'How children take cells: MANUAL (the default) pins each child to its own cell; ' +
          'ROW_AUTO_FLOW places them by layer order, left to right then top to bottom ' +
          '(CSS grid-auto-flow: row) — a list rendered from data. GRID only',
      ),
    gridAutoTracks: z
      .enum(['NONE', 'ROWS'])
      .optional()
      .describe(
        'NONE (the default) keeps gridRowCount; ROWS adds and removes rows as children come and ' +
          'go (CSS grid-auto-rows), and Figma then owns the row count, so gridRowCount is refused ' +
          'unless this call sets NONE. GRID only',
      ),
  }),
  kind: 'write',
};
