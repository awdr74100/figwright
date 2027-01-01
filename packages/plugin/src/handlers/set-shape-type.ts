import type { MutateResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';

const TOOL = 'set_shape_type';

export const createSetShapeTypeHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as { nodeId?: unknown; shapeType?: unknown };
    if (typeof p.nodeId !== 'string') throw new TypeError(`${TOOL}: nodeId must be a string`);
    if (typeof p.shapeType !== 'string') throw new TypeError(`${TOOL}: shapeType is required`);
    const node = await figmaCtx.getNodeByIdAsync(p.nodeId);
    if (node === null || node.type !== 'SHAPE_WITH_TEXT') {
      throw new Error(`${TOOL}: node ${p.nodeId} not found or is not a FigJam shape with text`);
    }
    node.shapeType = p.shapeType as ShapeWithTextNode['shapeType'];
    const result: MutateResult & { adjusted?: string } = {
      ok: true,
      nodeId: node.id,
      // Read back, so a type Figma takes without applying is not reported as done.
      ...(node.shapeType !== p.shapeType && {
        adjusted: `shapeType ${p.shapeType} was not applied, Figma left ${node.shapeType}`,
      }),
    };
    return result;
  };
