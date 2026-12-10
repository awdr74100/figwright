import type { BatchNodeResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';

/**
 * Ungroup GROUP nodes and Figma Draw repeat groups (TRANSFORM_GROUP — ungrouping one removes the
 * repeat and keeps the original content where it was, under the same ids); anything else is
 * skipped. Returns the ids of the children promoted out.
 */
export const createUngroupNodesHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as { nodeIds?: unknown };
    if (!Array.isArray(p.nodeIds) || p.nodeIds.some(id => typeof id !== 'string')) {
      throw new TypeError('ungroup_nodes: nodeIds must be a string[]');
    }
    // Ungrouping deletes the group, so it cannot be put back: everything Figma is known to refuse is
    // checked before any group goes. A repeated id is ungrouped once — the second ungroup found the
    // group gone and threw after the first had run (measured).
    const ids = [...new Set(p.nodeIds as readonly string[])];
    const nodes = await Promise.all(ids.map(id => figmaCtx.getNodeByIdAsync(id)));
    const groups = nodes.filter(
      (node): node is GroupNode | TransformGroupNode =>
        node !== null && (node.type === 'GROUP' || node.type === 'TRANSFORM_GROUP'),
    );
    // A group inside an instance: Figma refuses with "Instances cannot be ungrouped" (measured),
    // which used to come after the groups before it in the list had already been ungrouped.
    for (const group of groups) {
      for (let up: BaseNode | null = group.parent; up; up = up.parent) {
        if (up.type === 'INSTANCE') {
          throw new Error(
            `ungroup_nodes: ${group.id} is inside instance ${up.id}, whose layers cannot be ` +
              'ungrouped — edit its main component instead; nothing was ungrouped',
          );
        }
      }
    }

    const affected: string[] = [];
    for (const group of groups) {
      const children = figmaCtx.ungroup(group);
      for (const child of children) affected.push(child.id);
    }

    const result: BatchNodeResult = { ok: true, affected };
    return result;
  };
