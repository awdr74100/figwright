import type { CreateComponentResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';
import { applyCreateSize, readCreateSize } from './create-size.js';
import { placeNode } from './place.js';

/** Whether `node`, or any node above it, is of `type`. */
const within = (node: BaseNode, type: NodeType): boolean => {
  for (let n: BaseNode | null = node; n !== null; n = n.parent) if (n.type === type) return true;
  return false;
};

/**
 * The parent a node being componentized is to move into, checked before it is converted. The
 * conversion cannot be undone, and a move refused after it used to remove the new component — that
 * is, the user's own node, gone from the canvas (measured for every case refused here). Figma
 * refuses the move into the node itself or anything inside it (a parenting cycle), into an instance
 * or anything inside one, and into a component or anything inside one — a component set takes it
 * (all measured, with the Figma message each case gave).
 */
const destinationFor = async (
  figmaCtx: typeof figma,
  source: BaseNode,
  parentId: string,
): Promise<BaseNode & ChildrenMixin> => {
  const parent = await figmaCtx.getNodeByIdAsync(parentId);
  if (parent === null || !('appendChild' in parent)) {
    throw new Error(`create_component: parent ${parentId} not found or cannot contain children`);
  }
  const nothing = `nothing was changed`;
  for (let n: BaseNode | null = parent; n !== null; n = n.parent) {
    if (n.id === source.id) {
      throw new Error(
        `create_component: parent ${parentId} is ${source.id} itself or inside it, which would put ` +
          `the component inside itself — ${nothing}`,
      );
    }
  }
  if (within(parent, 'INSTANCE')) {
    throw new Error(
      `create_component: parent ${parentId} is an instance or inside one, and Figma does not let a ` +
        `layer move into an instance — ${nothing}`,
    );
  }
  if (within(parent, 'COMPONENT')) {
    throw new Error(
      `create_component: parent ${parentId} is a component or inside one, and Figma does not put ` +
        `a component inside a component (a component set takes one) — ${nothing}`,
    );
  }
  return parent as BaseNode & ChildrenMixin;
};

export const createCreateComponentHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as {
      fromNodeId?: unknown;
      parentId?: unknown;
      name?: unknown;
      x?: unknown;
      y?: unknown;
      width?: unknown;
      height?: unknown;
    };

    // fromNodeId → componentize an existing node (createComponentFromNode replaces it in place,
    // keeping its parent + position); otherwise create an empty component to build into.
    const size = readCreateSize(p, 'create_component');
    let component: ComponentNode;
    let alreadyPlaced = false;
    let destination: (BaseNode & ChildrenMixin) | undefined;
    if (typeof p.fromNodeId === 'string') {
      const source = await figmaCtx.getNodeByIdAsync(p.fromNodeId);
      if (source === null) {
        throw new Error(`create_component: node ${p.fromNodeId} not found`);
      }
      if (
        source.type === 'PAGE' ||
        source.type === 'DOCUMENT' ||
        source.type === 'COMPONENT' ||
        source.type === 'COMPONENT_SET'
      ) {
        throw new Error(
          `create_component: node ${p.fromNodeId} (${source.type}) can't be turned into a component`,
        );
      }
      if (typeof p.parentId === 'string') {
        destination = await destinationFor(figmaCtx, source, p.parentId);
      }
      component = figmaCtx.createComponentFromNode(source as SceneNode);
      alreadyPlaced = true;
    } else {
      component = figmaCtx.createComponent();
    }

    if (typeof p.name === 'string') component.name = p.name;
    applyCreateSize(component, size, (w, h) => component.resize(w, h));
    if (typeof p.x === 'number') component.x = p.x;
    if (typeof p.y === 'number') component.y = p.y;

    // An empty component must be placed, and is removed when it cannot be; a componentized node is
    // already in the tree — only reparent it when an explicit parentId is given (else it stays where
    // the source node was), and never remove it: it is the user's node, converted for good. A move
    // Figma still refuses past the checks above leaves it where it stood, and says so.
    let adjusted: string | undefined;
    let placed: Pick<CreateComponentResult, 'page'> = {};
    if (!alreadyPlaced) {
      placed = await placeNode(figmaCtx, component, p.parentId, 'create_component');
    } else if (destination !== undefined) {
      try {
        destination.appendChild(component);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        adjusted =
          `Figma refused to move the component into ${destination.id} (${reason}), so it stays ` +
          'where the node was';
      }
    }

    const result: CreateComponentResult = {
      ok: true,
      nodeId: component.id,
      name: component.name,
      type: component.type,
      ...placed,
      ...(adjusted !== undefined && { adjusted }),
    };
    return result;
  };
