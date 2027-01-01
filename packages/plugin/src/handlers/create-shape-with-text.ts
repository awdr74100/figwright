import type { CreateResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';
import { applyCreateSize, readCreateSize } from './create-size.js';
import { applyInitialProps } from './initial-props.js';
import { placeNode } from './place.js';
import { CAPTION_FONT } from './text-sublayer.js';

const TOOL = 'create_shape_with_text';

export const createCreateShapeWithTextHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as {
      shapeType?: unknown;
      text?: unknown;
      parentId?: unknown;
      name?: unknown;
      x?: unknown;
      y?: unknown;
      width?: unknown;
      height?: unknown;
    };
    // Figma Design and Dev Mode lack the API, and its bare "not a function" says nothing about why.
    if (typeof (figmaCtx as { createShapeWithText?: unknown }).createShapeWithText !== 'function') {
      throw new Error(
        `${TOOL}: shapes with text are FigJam layers, and this file is not a FigJam board — in ` +
          'Figma Design use create_frame with a create_text inside it',
      );
    }
    if (typeof p.shapeType !== 'string') throw new TypeError(`${TOOL}: shapeType is required`);
    if (p.text !== undefined && typeof p.text !== 'string') {
      throw new TypeError(`${TOOL}: text must be a string`);
    }
    const size = readCreateSize(p, TOOL);
    // Loaded before the shape exists, so a failed load leaves nothing behind.
    if (typeof p.text === 'string') await figmaCtx.loadFontAsync(CAPTION_FONT);

    const shape = figmaCtx.createShapeWithText();
    try {
      shape.shapeType = p.shapeType as ShapeWithTextNode['shapeType'];
      applyCreateSize(shape, size, (w, h) => shape.resize(w, h));
      if (typeof p.x === 'number') shape.x = p.x;
      if (typeof p.y === 'number') shape.y = p.y;
      if (typeof p.text === 'string') shape.text.characters = p.text;
      if (typeof p.name === 'string') shape.name = p.name;
    } catch (error) {
      shape.remove();
      throw error;
    }
    const placed = await placeNode(figmaCtx, shape, p.parentId, TOOL);
    await applyInitialProps(figmaCtx, shape, params as Record<string, unknown>, TOOL);

    const result: CreateResult = {
      ok: true,
      nodeId: shape.id,
      name: shape.name,
      type: shape.type,
      ...placed,
    };
    return result;
  };
