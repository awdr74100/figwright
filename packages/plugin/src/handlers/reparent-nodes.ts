import type { BatchNodeResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';
import {
  captureGeometry,
  type GeometrySnapshot,
  keepsLastSize,
  restoreGeometry,
  writeIfDifferent,
} from './batch-snapshot.js';

type Container = BaseNode & ChildrenMixin;

/** Where the nodes about to move sit, held by reference: a deleted node's id is never looked up. */
interface Before {
  /** Each container involved — every node's parent, then the destination — with its child order. */
  orders: { container: Container; order: SceneNode[] }[];
  placements: { node: SceneNode; from: Container; geometry: GeometrySnapshot; name: string }[];
  /** Each container whose size its layout cannot put back once a node has passed through it. */
  boxes: { frame: SceneNode; geometry: GeometrySnapshot }[];
}

const captureBefore = (nodes: readonly SceneNode[], destination: Container): Before => {
  const containers = new Map<string, Container>();
  for (const n of nodes) containers.set(n.parent!.id, n.parent as Container);
  containers.set(destination.id, destination);
  return {
    orders: [...containers.values()].map(container => ({
      container,
      order: [...container.children],
    })),
    placements: nodes.map(node => ({
      node,
      from: node.parent as Container,
      geometry: captureGeometry(node),
      name: node.name,
    })),
    boxes: [...containers.values()]
      .filter(keepsLastSize)
      .map(c => ({ frame: c as SceneNode, geometry: captureGeometry(c as SceneNode) })),
  };
};

/**
 * Put back what a refused move already did: rebuild each container's order — which re-inserts a
 * node into the container it left — then each node's box and name, since leaving a container resets
 * them (leaving auto-layout drops a FILL; leaving a variant set renames the component — measured).
 * Each order is placed ascending, so a node's own removal never shifts its target (insertChild
 * counts the index before removing the node — measured for batch's undo, which this mirrors). Every
 * step is attempted on its own, so one that fails cannot strand the rest.
 *
 * Last, a container that hugs where its layout cannot re-derive its size gets that size back (see
 * keepsLastSize): an empty one keeps the size a node moved through it gave it, and one whose FILL
 * child left shrank and keeps that, so the child came back filling what was left.
 *
 * Figma deletes a group when its last layer leaves (measured), so a node that left one has nowhere
 * to go back to: it stays where it was moved. Every node not back in the container it left is named
 * in what this returns, with why.
 */
const putBack = (before: Before): string[] => {
  for (const { container, order } of before.orders) {
    if (container.removed) continue;
    order
      .filter(node => !node.removed)
      .forEach((node, pos) => {
        try {
          if (container.children[pos]?.id !== node.id) container.insertChild(pos, node);
        } catch {
          // Best effort: what could not go back is reported below.
        }
      });
  }
  const stranded: string[] = [];
  for (const { node, from, geometry, name } of before.placements) {
    if (node.removed) continue;
    if (from.removed) {
      stranded.push(
        `${node.id}, whose container ${from.id} Figma deleted when its last layer left`,
      );
      continue;
    }
    if (node.parent?.id !== from.id) {
      stranded.push(`${node.id}, which Figma would not put back into ${from.id}`);
      continue;
    }
    try {
      restoreGeometry(node, geometry);
      writeIfDifferent(node, 'name', name);
    } catch {
      // Best effort: the original error is the one worth reporting.
    }
  }
  // A container that kept the size the move left it at; with the nodes back, put its own back.
  for (const { frame, geometry } of before.boxes) {
    if (frame.removed) continue;
    try {
      restoreGeometry(frame, geometry);
    } catch {
      // Best effort, as above.
    }
  }
  return stranded;
};

/** Move nodes into a new parent (optionally at a given index). Invalid nodes are skipped. */
export const createReparentNodesHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as { nodeIds?: unknown; newParentId?: unknown; index?: unknown };
    if (!Array.isArray(p.nodeIds) || p.nodeIds.some(id => typeof id !== 'string')) {
      throw new TypeError('reparent_nodes: nodeIds must be a string[]');
    }
    if (typeof p.newParentId !== 'string') {
      throw new TypeError('reparent_nodes: newParentId must be a string');
    }
    const parent = await figmaCtx.getNodeByIdAsync(p.newParentId);
    if (parent === null || !('appendChild' in parent)) {
      throw new Error(
        `reparent_nodes: parent ${p.newParentId} not found or cannot contain children`,
      );
    }
    const pm = parent as ChildrenMixin;
    const ids = p.nodeIds as readonly string[];
    const nodes = await Promise.all(ids.map(id => figmaCtx.getNodeByIdAsync(id)));
    const index = typeof p.index === 'number' ? p.index : undefined;

    // Where every node sits, so a move Figma refuses part-way (a parenting cycle, a layer inside an
    // instance, a component inside a component — measured) puts back the nodes already moved and
    // rethrows. This reads more than the move needs, so if a read fails the call goes ahead as
    // before, without the put-back, rather than failing a move that would have worked.
    let before: Before | null = null;
    try {
      before = captureBefore(
        nodes.filter((n): n is SceneNode => n !== null && 'parent' in n && n.parent !== null),
        parent as Container,
      );
    } catch {
      before = null;
    }

    const affected: string[] = [];
    try {
      nodes.forEach((node, i) => {
        if (node === null || !('parent' in node)) return;
        const child = node as SceneNode;
        if (index === undefined) pm.appendChild(child);
        else pm.insertChild(index, child);
        affected.push(ids[i]!);
      });
    } catch (error) {
      const stranded = before === null ? [] : putBack(before);
      if (stranded.length === 0) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message} — not put back: ${stranded.join(', ')}`, { cause: error });
    }

    const result: BatchNodeResult = { ok: true, affected };
    return result;
  };
