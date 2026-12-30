import type {
  GetReactionsResult,
  ScanReactionsResult,
  SerializedAction,
  SerializedReaction,
  SerializedTrigger,
} from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';
import { rereadIfChanged } from '../reread.js';
import { resultCharBudget } from '../serializer.js';
import { collectMatches, resolveScope } from '../traverse.js';

// Reactions are copied whole, not field by field. `get_reactions` output is exactly what
// `set_reactions` takes back, and Figma's Trigger/Action unions carry required per-variant fields
// (ON_KEY_DOWN's keyCodes, SET_VARIABLE's variableId, a directional transition's direction and
// matchLayers, an overlay's overlayRelativePosition) that a picked subset drops — writing the
// reaction back incomplete. See SerializedActionSchema for the full surface.
//
// The casts are structural noise, not looseness: Figma types `keyCodes` as `readonly number[]`,
// which will not widen to the wire format's mutable array, and `Action.navigation` resolves to the
// DOM's `Navigation` interface rather than the plugin typings' string union — lib.dom declares that
// name too, and it wins the global collision. (The `String(navigation)` this replaces was working
// around the same thing.)
const serializeTrigger = (trigger: Trigger | null): SerializedTrigger | null =>
  trigger === null ? null : ({ ...trigger } as SerializedTrigger);

const serializeAction = (action: Action): SerializedAction => ({ ...action }) as SerializedAction;

const serializeReaction = (reaction: Reaction): SerializedReaction => {
  const actions = reaction.actions ?? (reaction.action === undefined ? [] : [reaction.action]);
  return {
    trigger: serializeTrigger(reaction.trigger),
    actions: actions.map(serializeAction),
  };
};

/** Read once: the getter is native and builds a fresh array each time. */
const reactionsOf = (node: BaseNode): readonly Reaction[] => {
  const reactions = 'reactions' in node ? (node as { reactions?: unknown }).reactions : undefined;
  return Array.isArray(reactions) ? (reactions as readonly Reaction[]) : [];
};

/**
 * Every node in scope that has reactions, in document order. Each is read as the walk reaches it:
 * the walk hands the thread back between slices, and a node deleted meanwhile throws when read.
 * Past the size one result can carry, the rest are only counted.
 */
const scanReactions = async (
  figmaCtx: typeof figma,
  root: unknown,
  last: boolean,
): Promise<ScanReactionsResult> => {
  const budget = resultCharBudget();
  const nodes: ScanReactionsResult['nodes'] = [];
  const matches = await collectMatches(
    await resolveScope(figmaCtx, root),
    node => {
      const reactions = reactionsOf(node);
      if (reactions.length === 0) return false;
      if (budget.used <= budget.limit) {
        const entry = {
          nodeId: node.id,
          name: node.name,
          reactions: reactions.map(serializeReaction),
        };
        nodes.push(entry);
        budget.used += JSON.stringify(entry).length + 1;
      }
      return true;
    },
    last,
  );
  return nodes.length === matches.length ? { nodes } : { matchCount: matches.length, nodes };
};

export const createGetReactionsHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const { nodeId, root } = (params ?? {}) as { nodeId?: unknown; root?: unknown };
    if (nodeId === undefined) {
      return rereadIfChanged(last => scanReactions(figmaCtx, root, last));
    }
    if (root !== undefined) {
      throw new TypeError('get_reactions: pass nodeId (one node) or root (its subtree), not both');
    }
    if (typeof nodeId !== 'string') {
      throw new TypeError('get_reactions: nodeId must be a string');
    }
    const node = await figmaCtx.getNodeByIdAsync(nodeId);
    const reactions = node === null ? [] : reactionsOf(node).map(serializeReaction);
    const result: GetReactionsResult = { nodeId, reactions };
    return result;
  };
