import { z } from 'zod';

import {
  initialFrameShape,
  initialRadiusShape,
  initialStyleShape,
} from './initial-props-schema.js';
import type { ToolSpec } from './spec.js';

export const CREATE_FRAME_TOOL_NAME = 'create_frame';

export const createFrameTool: ToolSpec = {
  name: CREATE_FRAME_TOOL_NAME,
  description:
    'Create a frame — the primary container for UI and the only node that hosts auto-layout — ' +
    'optionally sized/positioned and appended to a parent (default: current page). Pass ' +
    'fills, strokes, cornerRadius, autoLayout and layoutSizing* to style and lay it out in this ' +
    'same call (each means what it does on its set_* tool) instead of a chain of follow-ups. With ' +
    'autoLayout, a side you leave out is sized the way Figma sizes a new auto-layout frame: the ' +
    'axis that HORIZONTAL / VERTICAL lays children along hugs them, while the other axis — and both ' +
    'axes of a GRID — stays FIXED at 100. So a HORIZONTAL row given no height stays 100 tall ' +
    'whatever its children: pass layoutSizingVertical HUG to fit it to them (layoutSizingHorizontal ' +
    'HUG for the width of a VERTICAL stack). A width or height you pass stays FIXED on its axis ' +
    'unless that axis’s layoutSizing* says otherwise. For a canvas-level grouping container use ' +
    'create_section instead. Returns { ok, nodeId, name, type, page?, adjusted? } — adjusted names what ' +
    'Figma changed beyond the call (a GRID made to hug turns its FLEX tracks into HUG).',
  inputSchema: z.object({
    parentId: z
      .string()
      .optional()
      .describe('Container node id to append into; omit for current page (named in the result)'),
    name: z.string().optional().describe('Frame name'),
    x: z.number().optional(),
    y: z.number().optional(),
    width: z
      .number()
      .min(0)
      .optional()
      .describe(
        'Frame width in px; alone, the height stays at 100 (a VERTICAL autoLayout hugs it instead)',
      ),
    height: z
      .number()
      .min(0)
      .optional()
      .describe(
        'Frame height in px; alone, the width stays at 100 (a HORIZONTAL autoLayout hugs it instead)',
      ),
    ...initialStyleShape,
    ...initialRadiusShape,
    ...initialFrameShape,
  }),
  kind: 'write',
};
