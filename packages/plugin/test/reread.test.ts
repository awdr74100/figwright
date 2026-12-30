import { describe, expect, it } from 'vitest';

import type { SandboxToolHandler } from '../src/dispatcher.js';
import { createGetDocumentHandler } from '../src/handlers/get-document.js';
import { createGetNodeHandler } from '../src/handlers/get-node.js';
import { createGetNodesInfoHandler } from '../src/handlers/get-nodes-info.js';
import { createGetReactionsHandler } from '../src/handlers/get-reactions.js';
import { createGetSelectionHandler } from '../src/handlers/get-selection.js';
import { createScanNodesByTypesHandler } from '../src/handlers/scan-nodes-by-types.js';
import { createScanTextNodesHandler } from '../src/handlers/scan-text-nodes.js';
import { createSearchNodesHandler } from '../src/handlers/search-nodes.js';

interface FakeNode {
  id: string;
  type: string;
  removed: boolean;
  parent: FakeNode | null;
  children?: FakeNode[];
}

/**
 * A page 0:1 > frame 1:1 > [text 2:1, group 2:2 > text 2:3, text 2:4]. `onRead` runs each time a
 * node is about to be serialized, which is where another edit can get in; reading a node that is
 * gone throws as Figma does.
 */
const makeFile = (onRead: (id: string) => void) => {
  const nodes = new Map<string, BaseNode>();
  const add = (id: string, type: string, parent: FakeNode | null, leaf = false): FakeNode => {
    let owner = parent;
    const node = {
      id,
      type,
      name: id,
      visible: true,
      locked: false,
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      removed: false,
      get parent() {
        if (type !== 'PAGE') onRead(id);
        if (node.removed) {
          throw new Error(`in get_parent: The node with id "${id}" does not exist`);
        }
        return owner;
      },
      set parent(next: FakeNode | null) {
        owner = next;
      },
      ...(leaf ? {} : { children: [] as FakeNode[] }),
    } as FakeNode;
    parent?.children!.push(node);
    nodes.set(id, node as unknown as BaseNode);
    return node;
  };
  const page = add('0:1', 'PAGE', null);
  const frame = add('1:1', 'FRAME', page);
  add('2:1', 'TEXT', frame, true);
  const group = add('2:2', 'GROUP', frame);
  add('2:3', 'TEXT', group, true);
  const last = add('2:4', 'TEXT', frame, true);

  const remove = (node: FakeNode): void => {
    node.removed = true;
    frame.children = frame.children!.filter(child => child !== node);
    nodes.delete(node.id);
  };
  const figmaCtx = {
    currentPage: Object.assign(page, { selection: frame.children }),
    getNodeByIdAsync: async (id: string) => nodes.get(id) ?? null,
  };
  return {
    figmaCtx: figmaCtx as unknown as typeof figma,
    page,
    removeLast: () => remove(last),
    ungroup: () => {
      const kept = group.children!;
      frame.children = frame.children!.flatMap(child => (child === group ? kept : [child]));
      for (const child of kept) child.parent = frame;
      remove(group);
    },
    select: () => Object.assign(page, { selection: frame.children }),
  };
};

/** Every id in a result, in the order it lists them. */
const idsIn = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.flatMap(idsIn);
  if (typeof value !== 'object' || value === null) return [];
  const { id, nodes, node, children } = value as Record<string, unknown>;
  return [...(typeof id === 'string' ? [id] : []), ...idsIn(nodes ?? node), ...idsIn(children)];
};

const TYPES = ['FRAME', 'GROUP', 'TEXT'];
type Read = [
  tool: string,
  create: (figmaCtx: typeof figma) => SandboxToolHandler,
  params: unknown,
  deleted: string[],
  ungrouped: string[],
];
const READS: Read[] = [
  [
    'get_node',
    createGetNodeHandler,
    { nodeId: '1:1' },
    ['1:1', '2:1', '2:2', '2:3'],
    ['1:1', '2:1', '2:3', '2:4'],
  ],
  [
    'get_nodes_info',
    createGetNodesInfoHandler,
    { nodeIds: ['1:1'] },
    ['1:1', '2:1', '2:2', '2:3'],
    ['1:1', '2:1', '2:3', '2:4'],
  ],
  [
    'get_document',
    createGetDocumentHandler,
    {},
    ['1:1', '2:1', '2:2', '2:3'],
    ['1:1', '2:1', '2:3', '2:4'],
  ],
  ['get_selection', createGetSelectionHandler, {}, ['2:1', '2:2'], ['2:1', '2:3', '2:4']],
  [
    'scan_nodes_by_types',
    createScanNodesByTypesHandler,
    { types: TYPES },
    ['1:1', '2:1', '2:2', '2:3'],
    ['1:1', '2:1', '2:3', '2:4'],
  ],
  ['scan_text_nodes', createScanTextNodesHandler, {}, ['2:1', '2:3'], ['2:1', '2:3', '2:4']],
  [
    'search_nodes',
    createSearchNodesHandler,
    { name: '2:' },
    ['2:1', '2:2', '2:3'],
    ['2:1', '2:3', '2:4'],
  ],
];

describe('a layer that goes missing while it is being read', () => {
  it.each(READS)('%s answers without a deleted one', async (_, create, params, deleted) => {
    let edit: (() => void) | null = null;
    const file = makeFile(id => {
      if (id !== '2:1') return;
      edit?.();
      edit = null;
    });
    edit = () => {
      file.removeLast();
      file.select();
    };
    expect(idsIn(await create(file.figmaCtx)(params))).toEqual(deleted);
  });

  it.each(READS)(
    '%s keeps what was in an ungrouped one',
    async (_, create, params, __, ungrouped) => {
      let edit: (() => void) | null = null;
      const file = makeFile(id => {
        if (id !== '2:1') return;
        edit?.();
        edit = null;
      });
      edit = () => {
        file.ungroup();
        file.select();
      };
      expect(idsIn(await create(file.figmaCtx)(params))).toEqual(ungrouped);
    },
  );

  it('get_node answers null once the node itself is gone', async () => {
    let gone = (): void => undefined;
    const file = makeFile(id => {
      if (id === '2:4') gone();
    });
    gone = file.removeLast;
    expect(await createGetNodeHandler(file.figmaCtx)({ nodeId: '2:4' })).toEqual({ node: null });
  });

  it('stays on the page the call started on', async () => {
    let edit: (() => void) | null = null;
    const file = makeFile(() => {
      edit?.();
      edit = null;
    });
    edit = () => {
      file.removeLast();
      Object.assign(file.figmaCtx, { currentPage: { id: '0:9', name: 'Other', children: [] } });
    };
    expect(await createGetDocumentHandler(file.figmaCtx)({})).toMatchObject({ pageId: '0:1' });
  });

  it('reads again when it goes missing before its children are listed', async () => {
    const file = makeFile(() => undefined);
    const frame = file.page.children![0]!;
    const group = frame.children![1]!;
    const kept = group.children!;
    let edit: (() => void) | null = () => {
      group.removed = true;
      for (const child of kept) child.parent = frame;
      frame.children = frame.children!.flatMap(child => (child === group ? kept : [child]));
    };
    Object.defineProperty(group, 'children', {
      get: () => {
        edit?.();
        edit = null;
        if (group.removed) throw new Error('in get_children: The node does not exist');
        return kept;
      },
    });
    expect(idsIn(await createGetNodeHandler(file.figmaCtx)({ nodeId: '1:1' }))).toEqual([
      '1:1',
      '2:1',
      '2:3',
      '2:4',
    ]);
  });

  describe('while the scan is still looking for matches', () => {
    /** The file, with `edit` run as the walk reaches the group and before it reads anything of it. */
    const editedAtGroup = (edit: (file: ReturnType<typeof makeFile>) => void) => {
      const file = makeFile(() => undefined);
      const group = file.page.children![0]!.children![1]!;
      Object.assign(group.children![0]!, { reactions: [{ trigger: null, actions: [] }] });
      let edited = false;
      for (const key of ['type', 'name', 'children'] as const) {
        const value = (group as unknown as Record<string, unknown>)[key];
        Object.defineProperty(group, key, {
          get: () => {
            if (!edited) {
              edited = true;
              edit(file);
            }
            if (group.removed) throw new Error(`in get_${key}: The node does not exist`);
            return value;
          },
        });
      }
      return { file, group };
    };
    const SCANS = READS.filter(([tool]) => /^(scan|search)_/.test(tool));

    it.each(SCANS)('%s keeps what was in an ungrouped one', async (_, create, params, __, all) => {
      const { file } = editedAtGroup(f => f.ungroup());
      expect(idsIn(await create(file.figmaCtx)(params))).toEqual(all);
    });

    it('get_reactions keeps what was in an ungrouped one, once', async () => {
      const { file } = editedAtGroup(f => f.ungroup());
      const result = await createGetReactionsHandler(file.figmaCtx)({});
      expect(result).toEqual({ nodes: [expect.objectContaining({ nodeId: '2:3' })] });
    });

    it('get_reactions still answers when it happens every time', async () => {
      const { file, group } = editedAtGroup(() => undefined);
      const wired = file.page.children![0]!.children![0]!;
      Object.assign(wired, { reactions: [{ trigger: null, actions: [] }] });
      group.removed = true;
      const result = await createGetReactionsHandler(file.figmaCtx)({});
      expect(result).toEqual({ nodes: [expect.objectContaining({ nodeId: wired.id })] });
    });

    it.each(SCANS)('%s still answers when it happens every time', async (_, create, params) => {
      // Listed by its parent, but gone each time it is reached.
      const { file, group } = editedAtGroup(() => undefined);
      group.removed = true;
      const found = idsIn(await create(file.figmaCtx)(params));
      expect(found).toEqual(expect.arrayContaining(['2:1', '2:4']));
      expect(found).not.toContain('2:2');
    });
  });

  it('gives up with what to do when it happens on every attempt', async () => {
    let reads = 0;
    const file = makeFile(id => {
      if (id === '2:4') reads += 1;
    });
    // Still listed by its parent, but gone each time it is reached.
    const last = file.page.children![0]!.children![2]!;
    last.removed = true;
    await expect(createGetNodeHandler(file.figmaCtx)({ nodeId: '1:1' })).rejects.toThrow(
      /3 times in a row.*make it again/,
    );
    expect(reads).toBe(3);
  });

  it('does not read again for any other error', async () => {
    let reads = 0;
    const file = makeFile(id => {
      if (id !== '2:4') return;
      reads += 1;
      throw new Error('something else');
    });
    await expect(createGetNodeHandler(file.figmaCtx)({ nodeId: '1:1' })).rejects.toThrow(
      'something else',
    );
    expect(reads).toBe(1);
  });
});
