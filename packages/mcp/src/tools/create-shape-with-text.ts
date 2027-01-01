import { z } from 'zod';

import { initialStyleShape } from './initial-props-schema.js';
import type { ToolSpec } from './spec.js';

export const CREATE_SHAPE_WITH_TEXT_TOOL_NAME = 'create_shape_with_text';

// Figma's ShapeWithTextNode['shapeType'].
export const shapeType = z.enum([
  'SQUARE',
  'ELLIPSE',
  'ROUNDED_RECTANGLE',
  'DIAMOND',
  'TRIANGLE_UP',
  'TRIANGLE_DOWN',
  'PARALLELOGRAM_RIGHT',
  'PARALLELOGRAM_LEFT',
  'ENG_DATABASE',
  'ENG_QUEUE',
  'ENG_FILE',
  'ENG_FOLDER',
  'TRAPEZOID',
  'PREDEFINED_PROCESS',
  'SHIELD',
  'DOCUMENT_SINGLE',
  'DOCUMENT_MULTIPLE',
  'MANUAL_INPUT',
  'HEXAGON',
  'CHEVRON',
  'PENTAGON',
  'OCTAGON',
  'STAR',
  'PLUS',
  'ARROW_LEFT',
  'ARROW_RIGHT',
  'SUMMING_JUNCTION',
  'OR',
  'SPEECH_BUBBLE',
  'INTERNAL_STORAGE',
]);

export const createShapeWithTextTool: ToolSpec = {
  name: CREATE_SHAPE_WITH_TEXT_TOOL_NAME,
  description:
    'Create a FigJam shape with text — a flowchart box, diamond (decision), ellipse, database and ' +
    'so on. text goes on the shape in FigJam’s caption face (Inter Medium); set_text rewrites it ' +
    'later. Join shapes with create_connector, both in one batch with endpointNodeId "$N". FigJam ' +
    'only: Figma Design and Dev Mode have no such layer. Returns { ok, nodeId, name, type, page? }.',
  inputSchema: z.object({
    shapeType: shapeType.describe('Outline of the shape; SQUARE is the plain rectangle'),
    text: z.string().optional().describe('Words on the shape'),
    parentId: z
      .string()
      .optional()
      .describe('Parent node id (default: current page, named in the result)'),
    name: z.string().optional().describe('Layer name'),
    x: z.number().optional().describe('X position in the parent'),
    y: z.number().optional().describe('Y position in the parent'),
    width: z.number().min(0).optional().describe('Width in px'),
    height: z.number().min(0).optional().describe('Height in px'),
    fills: initialStyleShape.fills,
    strokes: initialStyleShape.strokes,
    strokeWeight: initialStyleShape.strokeWeight,
    strokeAlign: initialStyleShape.strokeAlign,
  }),
  kind: 'write',
};
