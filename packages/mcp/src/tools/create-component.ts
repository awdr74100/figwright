import { z } from 'zod';

import type { ToolSpec } from './spec.js';

export const CREATE_COMPONENT_TOOL_NAME = 'create_component';

export const createComponentTool: ToolSpec = {
  name: CREATE_COMPONENT_TOOL_NAME,
  description:
    'Create a reusable main component. Pass fromNodeId to convert an existing node into a component ' +
    "(e.g. a frame of vectors from import_svg, or a built layout) — it keeps the node's position and " +
    'parent unless parentId is given; omit fromNodeId to create an empty component to build into. ' +
    'Then create_instance the result to reuse it. Optionally sized / named / positioned and placed ' +
    'under a parent (default: current page). With fromNodeId and parentId, a parent the component ' +
    'cannot move into (the node itself or a layer inside it, an instance or a layer inside one, a ' +
    'component or a layer inside one — a component set is fine) is refused before the node is ' +
    'converted. fromNodeId is refused inside a batch, which could not undo the conversion: convert ' +
    'outside it and use the returned nodeId, or, for a new component, create it empty in the ' +
    'batch and build into it with "$N". Returns { ok, nodeId, name, type, page?, adjusted? }.',
  inputSchema: z.object({
    fromNodeId: z
      .string()
      .optional()
      .describe('Convert this existing node into a component (default: create an empty component)'),
    parentId: z
      .string()
      .optional()
      .describe('Parent node id (default: current page, named in the result)'),
    name: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    width: z
      .number()
      .min(0)
      .optional()
      .describe('Width in px; alone, the height stays at 100 (or that of the node converted)'),
    height: z
      .number()
      .min(0)
      .optional()
      .describe('Height in px; alone, the width stays at 100 (or that of the node converted)'),
  }),
  kind: 'write',
};
