import type { GetReactionsResult, ScanReactionsResult } from '@figwright/shared';
import { describe, expect, it } from 'vitest';

import { createGetReactionsHandler } from '../../src/handlers/get-reactions.js';

const fakeFigma = (lookup: Record<string, BaseNode | null>): typeof figma =>
  ({ getNodeByIdAsync: async (id: string) => lookup[id] ?? null }) as unknown as typeof figma;

describe('get_reactions handler', () => {
  it('serializes trigger + actions (NODE navigate with transition)', async () => {
    const node = {
      id: '1:1',
      reactions: [
        {
          trigger: { type: 'ON_CLICK' },
          actions: [
            {
              type: 'NODE',
              destinationId: '4:1539',
              navigation: 'NAVIGATE',
              transition: { type: 'SMART_ANIMATE', duration: 0.2 },
            },
          ],
        },
      ],
    } as unknown as BaseNode;
    const result = (await createGetReactionsHandler(fakeFigma({ '1:1': node }))({
      nodeId: '1:1',
    })) as GetReactionsResult;
    expect(result.nodeId).toBe('1:1');
    expect(result.reactions[0]?.trigger).toEqual({ type: 'ON_CLICK' });
    expect(result.reactions[0]?.actions[0]).toEqual({
      type: 'NODE',
      destinationId: '4:1539',
      navigation: 'NAVIGATE',
      transition: { type: 'SMART_ANIMATE', duration: 0.2 },
    });
  });

  it('captures timeout triggers, URL actions, and falls back to the deprecated single action', async () => {
    const node = {
      id: '1:2',
      reactions: [
        {
          trigger: { type: 'AFTER_TIMEOUT', timeout: 3 },
          action: { type: 'URL', url: 'https://x.dev' },
        },
        { trigger: null, actions: [{ type: 'BACK' }] },
      ],
    } as unknown as BaseNode;
    const result = (await createGetReactionsHandler(fakeFigma({ '1:2': node }))({
      nodeId: '1:2',
    })) as GetReactionsResult;
    expect(result.reactions[0]?.trigger).toEqual({ type: 'AFTER_TIMEOUT', timeout: 3 });
    expect(result.reactions[0]?.actions).toEqual([{ type: 'URL', url: 'https://x.dev' }]);
    expect(result.reactions[1]?.trigger).toBeNull();
    expect(result.reactions[1]?.actions).toEqual([{ type: 'BACK' }]);
  });

  it('returns empty reactions for a missing node or a node without reactions', async () => {
    const handler = createGetReactionsHandler(
      fakeFigma({ '1:3': { id: '1:3' } as unknown as BaseNode, missing: null }),
    );
    expect(((await handler({ nodeId: '1:3' })) as GetReactionsResult).reactions).toEqual([]);
    expect(((await handler({ nodeId: 'missing' })) as GetReactionsResult).reactions).toEqual([]);
  });

  it('throws when nodeId is not a string', async () => {
    const handler = createGetReactionsHandler(fakeFigma({}));
    await expect(handler({ nodeId: 1 })).rejects.toThrow(/nodeId/);
    await expect(handler({ nodeId: null })).rejects.toThrow(/nodeId/);
  });
});

describe('get_reactions handler over a subtree', () => {
  const click = (destinationId: string) => ({
    trigger: { type: 'ON_CLICK' },
    actions: [{ type: 'NODE', destinationId, navigation: 'NAVIGATE', transition: null }],
  });
  const button = { id: '1:2', type: 'INSTANCE', name: 'Join', reactions: [click('2:1')] };
  const label = { id: '1:3', type: 'TEXT', name: 'Label', reactions: [] };
  const row = { id: '1:4', type: 'FRAME', name: 'Row', reactions: [], children: [button, label] };
  const home = {
    id: '1:1',
    type: 'FRAME',
    name: 'Home',
    reactions: [click('2:2')],
    children: [row],
  };
  const back = { id: '2:3', type: 'FRAME', name: 'Back', reactions: [click('1:1')] };
  const list = { id: '2:1', type: 'FRAME', name: 'List', reactions: [], children: [back] };
  // A section holds no reactions of its own, and has no `reactions` at all.
  const section = { id: '3:1', type: 'SECTION', name: 'Notes', children: [] };
  const byId: Record<string, unknown> = { '1:4': row, '2:1': list };
  const handler = createGetReactionsHandler({
    currentPage: { children: [home, list, section] },
    getNodeByIdAsync: async (id: string) => byId[id] ?? null,
  } as unknown as typeof figma);

  it('returns every node on the page that has reactions, nested ones included, in order', async () => {
    const result = (await handler({})) as ScanReactionsResult;
    expect(result).toEqual({
      nodes: [
        { nodeId: '1:1', name: 'Home', reactions: [click('2:2')] },
        { nodeId: '1:2', name: 'Join', reactions: [click('2:1')] },
        { nodeId: '2:3', name: 'Back', reactions: [click('1:1')] },
      ],
    });
    expect(await handler(undefined)).toEqual(result);
  });

  it('reads each node exactly as asking for it by id does', async () => {
    const { nodes } = (await handler({ root: '1:4' })) as ScanReactionsResult;
    const single = (await createGetReactionsHandler(
      fakeFigma({ '1:2': button as unknown as BaseNode }),
    )({ nodeId: '1:2' })) as GetReactionsResult;
    expect(nodes).toEqual([{ ...single, name: 'Join' }]);
  });

  it('answers an empty list for a root that is missing', async () => {
    expect(await handler({ root: '9:9' })).toEqual({ nodes: [] });
  });

  // Reading a deleted node throws, so nothing may be read again once the walk has passed it.
  it('reads each node’s reactions once, as the walk reaches it', async () => {
    let reads = 0;
    const counted = {
      id: '5:1',
      type: 'FRAME',
      name: 'Counted',
      get reactions() {
        reads += 1;
        return [click('2:1')];
      },
    };
    const scan = createGetReactionsHandler({
      currentPage: { children: [counted] },
    } as unknown as typeof figma);
    expect(((await scan({})) as ScanReactionsResult).nodes).toHaveLength(1);
    expect(reads).toBe(1);
  });

  it('stops reading past what one result can carry, and still counts every match', async () => {
    const url = `https://e.dev/${'x'.repeat(1_000_000)}`;
    const heavy = Array.from({ length: 14 }, (_, i) => ({
      id: `6:${i}`,
      type: 'FRAME',
      name: 'Heavy',
      reactions: [{ trigger: { type: 'ON_CLICK' }, actions: [{ type: 'URL', url }] }],
    }));
    const scan = createGetReactionsHandler({
      currentPage: { children: heavy },
    } as unknown as typeof figma);
    const { matchCount, nodes } = (await scan({})) as ScanReactionsResult;
    expect(matchCount).toBe(14);
    expect(nodes.map(n => n.nodeId)).toEqual(heavy.slice(0, nodes.length).map(n => n.id));
    expect(nodes.length).toBeGreaterThan(9);
    expect(nodes.length).toBeLessThan(14);
  });

  it('refuses nodeId together with root', async () => {
    await expect(handler({ nodeId: '1:2', root: '1:4' })).rejects.toThrow(/not both/);
  });
});
