import type { CreateResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';
import { applyInitialProps } from './initial-props.js';
import { placeNode } from './place.js';
import { facesToLoad } from './text-sublayer.js';

const TOOL = 'create_sticky';

export const createCreateStickyHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as {
      text?: unknown;
      parentId?: unknown;
      name?: unknown;
      x?: unknown;
      y?: unknown;
      isWideWidth?: unknown;
      authorVisible?: unknown;
      fills?: unknown;
    };
    // Figma Design and Dev Mode lack the API, and its bare "not a function" says nothing about why.
    if (typeof (figmaCtx as { createSticky?: unknown }).createSticky !== 'function') {
      throw new Error(
        `${TOOL}: sticky notes are FigJam layers, and this file is not a FigJam board — in ` +
          'Figma Design use create_frame with a create_text inside it',
      );
    }
    if (p.text !== undefined && typeof p.text !== 'string') {
      throw new TypeError(`${TOOL}: text must be a string`);
    }

    const sticky = figmaCtx.createSticky();
    try {
      if (typeof p.isWideWidth === 'boolean') sticky.isWideWidth = p.isWideWidth;
      if (typeof p.authorVisible === 'boolean') sticky.authorVisible = p.authorVisible;
      if (typeof p.x === 'number') sticky.x = p.x;
      if (typeof p.y === 'number') sticky.y = p.y;
      if (typeof p.text === 'string') {
        // The new note names its own face, which can only be asked once it exists.
        for (const face of facesToLoad(figmaCtx.mixed, sticky.text)) {
          // eslint-disable-next-line no-await-in-loop -- one face on a new note
          await figmaCtx.loadFontAsync(face);
        }
        sticky.text.characters = p.text;
      }
      if (typeof p.name === 'string') sticky.name = p.name;
    } catch (error) {
      sticky.remove();
      throw error;
    }
    const placed = await placeNode(figmaCtx, sticky, p.parentId, TOOL);
    await applyInitialProps(figmaCtx, sticky, { fills: p.fills }, TOOL);

    const result: CreateResult = {
      ok: true,
      nodeId: sticky.id,
      name: sticky.name,
      type: sticky.type,
      ...placed,
    };
    return result;
  };
