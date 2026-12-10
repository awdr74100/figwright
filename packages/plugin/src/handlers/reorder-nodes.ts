import type { BatchNodeResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';
import { captureOrder, restoreOrder } from './batch-snapshot.js';

/** Reorder nodes within their current parent by inserting each at `index`. Detached nodes skipped. */
export const createReorderNodesHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as { nodeIds?: unknown; index?: unknown };
    if (!Array.isArray(p.nodeIds) || p.nodeIds.some(id => typeof id !== 'string')) {
      throw new TypeError('reorder_nodes: nodeIds must be a string[]');
    }
    if (typeof p.index !== 'number') throw new TypeError('reorder_nodes: index must be a number');
    const ids = p.nodeIds as readonly string[];
    const nodes = await Promise.all(ids.map(id => figmaCtx.getNodeByIdAsync(id)));

    // Every parent's child order, so a move Figma refuses part-way (a layer inside an instance:
    // "New parent is an instance or is inside of an instance", measured) can put back the nodes
    // already moved and rethrow — a failed call leaves every order as it was. If a read fails the
    // call goes ahead as before, without the put-back, rather than failing a move that would work.
    const orders = new Map<string, { parent: BaseNode & ChildrenMixin; order: string[] }>();
    try {
      for (const node of nodes) {
        const parent = node !== null && 'parent' in node ? node.parent : null;
        if (parent !== null && 'insertChild' in parent && !orders.has(parent.id)) {
          const container = parent as BaseNode & ChildrenMixin;
          orders.set(parent.id, { parent: container, order: captureOrder(container) });
        }
      }
    } catch {
      orders.clear();
    }

    const affected: string[] = [];
    try {
      nodes.forEach((node, i) => {
        if (node === null || !('parent' in node)) return;
        const child = node as SceneNode;
        const parent = child.parent;
        if (parent === null || !('insertChild' in parent)) return;
        (parent as ChildrenMixin).insertChild(p.index as number, child);
        affected.push(ids[i]!);
      });
    } catch (error) {
      /* eslint-disable no-await-in-loop -- containers are rebuilt one after another */
      for (const { parent, order } of orders.values()) {
        try {
          await restoreOrder(figmaCtx, parent.id, order);
        } catch {
          // Best effort: the original error below is the one worth reporting.
        }
      }
      /* eslint-enable no-await-in-loop */
      throw error;
    }

    const result: BatchNodeResult = { ok: true, affected };
    return result;
  };
