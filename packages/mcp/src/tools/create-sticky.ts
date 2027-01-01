import { z } from 'zod';

import { initialStyleShape } from './initial-props-schema.js';
import type { ToolSpec } from './spec.js';

export const CREATE_STICKY_TOOL_NAME = 'create_sticky';

export const createStickyTool: ToolSpec = {
  name: CREATE_STICKY_TOOL_NAME,
  description:
    'Create a FigJam sticky note. set_text rewrites its words later, set_fills recolors it, and ' +
    'create_connector joins it to other layers (both in one batch with endpointNodeId "$N"). A ' +
    'sticky has no free size: it is square, or wide with isWideWidth, and grows with its text. ' +
    'FigJam only: Figma Design and Dev Mode have no such layer. Returns { ok, nodeId, name, ' +
    'type, page? }.',
  inputSchema: z.object({
    text: z.string().optional().describe('Words on the note'),
    parentId: z
      .string()
      .optional()
      .describe('Parent node id (default: current page, named in the result)'),
    name: z.string().optional().describe('Layer name'),
    x: z.number().optional().describe('X position in the parent'),
    y: z.number().optional().describe('Y position in the parent'),
    isWideWidth: z.boolean().optional().describe('Wide rectangle instead of a square'),
    authorVisible: z.boolean().optional().describe('Show the author’s name on the note'),
    fills: initialStyleShape.fills,
  }),
  kind: 'write',
};
