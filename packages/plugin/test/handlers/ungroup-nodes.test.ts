import type { BatchNodeResult } from '@figwright/shared';
import { describe, expect, it, vi } from 'vitest';

import { createUngroupNodesHandler } from '../../src/handlers/ungroup-nodes.js';

describe('ungroup_nodes handler', () => {
  it('ungroups GROUP nodes and returns the promoted children ids; skips non-groups', async () => {
    const ungroup = vi.fn<() => { id: string }[]>(() => [{ id: '1:1' }, { id: '1:2' }]);
    const lookup: Record<string, unknown> = {
      'G:1': { id: 'G:1', type: 'GROUP' },
      '5:5': { id: '5:5', type: 'FRAME' },
    };
    const f = {
      getNodeByIdAsync: async (id: string) => lookup[id] ?? null,
      ungroup,
    } as unknown as typeof figma;

    const result = (await createUngroupNodesHandler(f)({
      nodeIds: ['G:1', '5:5', '9:9'],
    })) as BatchNodeResult;
    expect(ungroup).toHaveBeenCalledOnce();
    expect(result).toEqual({ ok: true, affected: ['1:1', '1:2'] });
  });

  it('ungroups a repeat group (TRANSFORM_GROUP), which drops the repeat', async () => {
    const ungroup = vi.fn<() => { id: string }[]>(() => [{ id: '1:1' }]);
    const f = {
      getNodeByIdAsync: async () => ({ id: 'R:1', type: 'TRANSFORM_GROUP' }),
      ungroup,
    } as unknown as typeof figma;
    const result = (await createUngroupNodesHandler(f)({ nodeIds: ['R:1'] })) as BatchNodeResult;
    expect(result).toEqual({ ok: true, affected: ['1:1'] });
  });

  it('throws on bad input', async () => {
    const f = { getNodeByIdAsync: async () => null } as unknown as typeof figma;
    await expect(createUngroupNodesHandler(f)({ nodeIds: 'x' })).rejects.toThrow(/nodeIds/);
  });

  // Measured on main: the second ungroup of a repeated id found the group gone and threw after the
  // first had run.
  it('ungroups a repeated id once', async () => {
    const ungroup = vi.fn<() => { id: string }[]>(() => [{ id: '1:1' }]);
    const f = {
      getNodeByIdAsync: async () => ({ id: 'G:1', type: 'GROUP', parent: null }),
      ungroup,
    } as unknown as typeof figma;
    const result = (await createUngroupNodesHandler(f)({
      nodeIds: ['G:1', 'G:1'],
    })) as BatchNodeResult;
    expect(ungroup).toHaveBeenCalledOnce();
    expect(result).toEqual({ ok: true, affected: ['1:1'] });
  });

  // Measured on main: Figma refuses a group or a repeat group anywhere inside an instance ("Instances
  // cannot be ungrouped"), after the groups before it in the list had been ungrouped for good.
  it.each([
    ['a group directly inside an instance', 'GROUP', 1],
    ['a group in a frame inside an instance', 'GROUP', 2],
    ['a repeat group inside an instance', 'TRANSFORM_GROUP', 1],
  ])('refuses %s before ungrouping anything', async (_, type, depth) => {
    const ungroup = vi.fn<() => { id: string }[]>(() => []);
    const instance = { id: 'I:1', type: 'INSTANCE', parent: null };
    const frame = { id: 'F:1', type: 'FRAME', parent: instance };
    const lookup: Record<string, unknown> = {
      'G:1': { id: 'G:1', type: 'GROUP', parent: null },
      'G:2': { id: 'G:2', type, parent: depth === 1 ? instance : frame },
    };
    const f = {
      getNodeByIdAsync: async (id: string) => lookup[id] ?? null,
      ungroup,
    } as unknown as typeof figma;
    await expect(createUngroupNodesHandler(f)({ nodeIds: ['G:1', 'G:2'] })).rejects.toThrow(
      'ungroup_nodes: G:2 is inside instance I:1, whose layers cannot be ungrouped — edit its ' +
        'main component instead; nothing was ungrouped',
    );
    expect(ungroup).not.toHaveBeenCalled();
  });
});
