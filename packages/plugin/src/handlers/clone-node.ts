import type { CreateResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';

export const createCloneNodeHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as { nodeId?: unknown };
    if (typeof p.nodeId !== 'string') throw new TypeError('clone_node: nodeId must be a string');
    const node = await figmaCtx.getNodeByIdAsync(p.nodeId);
    if (node === null || typeof (node as { clone?: unknown }).clone !== 'function') {
      throw new Error(`clone_node: node ${p.nodeId} not found or cannot be cloned`);
    }
    const copy = (node as SceneNode).clone();

    // Place the copy right after the original (or on the current page if the original is detached), as
    // Figma's own duplicate does: in auto layout the child order is the visual order. Figma makes the
    // copy on the current page; when it refuses the move (a layer inside an instance:
    // "New parent is an instance or is inside of an instance", measured) the copy is removed, so a
    // refused clone leaves nothing behind.
    const parent = (node as SceneNode).parent;
    try {
      if (parent !== null && 'insertChild' in parent) {
        const container = parent as ChildrenMixin;
        container.insertChild(container.children.indexOf(node as SceneNode) + 1, copy);
      } else {
        figmaCtx.currentPage.appendChild(copy);
      }
    } catch (error) {
      copy.remove();
      throw error;
    }

    const result: CreateResult = { ok: true, nodeId: copy.id, name: copy.name, type: copy.type };
    return result;
  };
