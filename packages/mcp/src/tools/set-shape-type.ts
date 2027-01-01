import { z } from 'zod';

import { shapeType } from './create-shape-with-text.js';
import type { ToolSpec } from './spec.js';

export const setShapeTypeTool: ToolSpec = {
  name: 'set_shape_type',
  description:
    'Change the outline of an existing FigJam shape with text — a box into a DIAMOND decision, ' +
    'say — keeping its words and connectors. FigJam only. Returns { ok, nodeId, adjusted? }.',
  inputSchema: z.object({
    nodeId: z.string().describe('The shape with text'),
    shapeType: shapeType.describe('New outline; SQUARE is the plain rectangle'),
  }),
  kind: 'write',
};
