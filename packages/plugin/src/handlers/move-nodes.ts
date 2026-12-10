import type { BatchNodeResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';

/** Translate nodes by (dx, dy). Nodes without x/y (e.g. the page) are skipped. */
export const createMoveNodesHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as { nodeIds?: unknown; dx?: unknown; dy?: unknown };
    if (!Array.isArray(p.nodeIds) || p.nodeIds.some(id => typeof id !== 'string')) {
      throw new TypeError('move_nodes: nodeIds must be a string[]');
    }
    const dx = typeof p.dx === 'number' ? p.dx : 0;
    const dy = typeof p.dy === 'number' ? p.dy : 0;
    const ids = p.nodeIds as readonly string[];
    const nodes = await Promise.all(ids.map(id => figmaCtx.getNodeByIdAsync(id)));

    // A write Figma refuses part-way (a layer inside an instance: "This property cannot be
    // overridden in an instance", measured) puts back every node already moved — the one that threw
    // included, whose x may have landed before its y — and rethrows, so a failed call leaves nothing
    // moved. Each restore writes only what changed and is attempted on its own.
    const affected: string[] = [];
    const touched: { node: { x: number; y: number }; x: number; y: number }[] = [];
    try {
      nodes.forEach((node, i) => {
        if (node === null || !('x' in node) || !('y' in node)) return;
        const target = node as { x: number; y: number };
        const { x, y } = target;
        touched.push({ node: target, x, y });
        target.x = x + dx;
        target.y = y + dy;
        affected.push(ids[i]!);
      });
    } catch (error) {
      for (const prev of touched.toReversed()) {
        try {
          if (prev.node.x !== prev.x) prev.node.x = prev.x;
          if (prev.node.y !== prev.y) prev.node.y = prev.y;
        } catch {
          // Best effort: the original error below is the one worth reporting.
        }
      }
      throw error;
    }

    const result: BatchNodeResult = { ok: true, affected };
    return result;
  };
