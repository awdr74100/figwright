import type { CreateResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';

export const createCloneNodeHandler = (figmaCtx: typeof figma): SandboxToolHandler => {
  /** Each copy made this session, by id, with the id of the node it was cloned from. */
  const clonedFrom = new Map<string, string>();
  const descendsFrom = (id: string, original: string): boolean => {
    for (let from = clonedFrom.get(id); from !== undefined; from = clonedFrom.get(from)) {
      if (from === original) return true;
    }
    return false;
  };

  /**
   * Right after the original, past the copies of it already standing there: the order Figma's own
   * Cmd+D leaves when pressed again and again (measured). Next to the original every time, each
   * copy would push the earlier ones down, and a list cloned from one row would come out reversed.
   */
  const placeAfter = (container: ChildrenMixin, original: SceneNode, copy: SceneNode): void => {
    const siblings = container.children;
    let index = siblings.indexOf(original) + 1;
    while (index < siblings.length && descendsFrom(siblings[index]!.id, original.id)) index += 1;
    container.insertChild(index, copy);
  };

  return async params => {
    const p = (params ?? {}) as { nodeId?: unknown };
    if (typeof p.nodeId !== 'string') throw new TypeError('clone_node: nodeId must be a string');
    const node = await figmaCtx.getNodeByIdAsync(p.nodeId);
    if (node === null || typeof (node as { clone?: unknown }).clone !== 'function') {
      throw new Error(`clone_node: node ${p.nodeId} not found or cannot be cloned`);
    }
    const copy = (node as SceneNode).clone();

    // The copy goes beside the original (or on the current page if the original is detached): in auto
    // layout the child order is the visual order. Figma makes the copy on the current page; when it
    // refuses the move (a layer inside an instance: "New parent is an instance or is inside of an
    // instance", measured) the copy is removed, so a refused clone leaves nothing behind.
    const parent = (node as SceneNode).parent;
    try {
      if (parent !== null && 'insertChild' in parent) {
        placeAfter(parent as ChildrenMixin, node as SceneNode, copy);
      } else {
        figmaCtx.currentPage.appendChild(copy);
      }
    } catch (error) {
      copy.remove();
      throw error;
    }

    clonedFrom.set(copy.id, node.id);
    const result: CreateResult = { ok: true, nodeId: copy.id, name: copy.name, type: copy.type };
    return result;
  };
};
