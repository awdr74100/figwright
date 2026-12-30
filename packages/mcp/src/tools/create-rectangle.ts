import { z } from 'zod';

import { initialRadiusShape, initialStyleShape } from './initial-props-schema.js';
import type { ToolSpec } from './spec.js';

export const CREATE_RECTANGLE_TOOL_NAME = 'create_rectangle';

export const createRectangleTool: ToolSpec = {
  name: CREATE_RECTANGLE_TOOL_NAME,
  description:
    'Create a rectangle, optionally sized/positioned and appended to a parent (default: current ' +
    'page). Useful for solid shapes, dividers, and color blocks; for a container that holds other ' +
    'layers use create_frame; for a bitmap, import_image places one, or set_image_fill puts it ' +
    'into this rectangle (a rounded thumbnail, an avatar). fills, strokes, cornerRadius and ' +
    'layoutSizing* style it in the same call. Returns ' +
    '{ ok, nodeId, name, type, page? }.',
  inputSchema: z.object({
    parentId: z
      .string()
      .optional()
      .describe('Container node id; omit for current page (named in the result)'),
    name: z.string().optional().describe('Layer name'),
    x: z.number().optional().describe('X position in the parent'),
    y: z.number().optional().describe('Y position in the parent'),
    width: z.number().min(0).optional().describe('Width in px; alone, the height stays at 100'),
    height: z.number().min(0).optional().describe('Height in px; alone, the width stays at 100'),
    ...initialStyleShape,
    ...initialRadiusShape,
  }),
  kind: 'write',
};
