import type { BatchNodeResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';

/** Set absolute rotation (degrees) on each node. Nodes without rotation are skipped. */
export const createRotateNodesHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as { nodeIds?: unknown; rotation?: unknown };
    if (!Array.isArray(p.nodeIds) || p.nodeIds.some(id => typeof id !== 'string')) {
      throw new TypeError('rotate_nodes: nodeIds must be a string[]');
    }
    if (typeof p.rotation !== 'number')
      throw new TypeError('rotate_nodes: rotation must be a number');
    const { rotation } = p;
    const ids = p.nodeIds as readonly string[];
    const nodes = await Promise.all(ids.map(id => figmaCtx.getNodeByIdAsync(id)));

    // A write Figma refuses part-way (a layer inside an instance, measured) puts back every node
    // already turned and rethrows, so a failed call leaves nothing turned. Writing the old rotation
    // back restores the transform exactly — measured on a plain, a tilted and a flipped node, an
    // auto-layout child and a group's child, with the auto-layout frame and the group back as before.
    const affected: string[] = [];
    const touched: { node: { rotation: number }; rotation: number }[] = [];
    try {
      nodes.forEach((node, i) => {
        if (node === null || !('rotation' in node)) return;
        const target = node as { rotation: number };
        touched.push({ node: target, rotation: target.rotation });
        target.rotation = rotation;
        affected.push(ids[i]!);
      });
    } catch (error) {
      for (const prev of touched.toReversed()) {
        try {
          if (prev.node.rotation !== prev.rotation) prev.node.rotation = prev.rotation;
        } catch {
          // Best effort: the original error below is the one worth reporting.
        }
      }
      throw error;
    }

    const result: BatchNodeResult = { ok: true, affected };
    return result;
  };
