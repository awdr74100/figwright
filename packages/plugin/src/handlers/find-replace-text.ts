import type { FindReplaceTextResult, PageRef } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';
import { pageRefOf } from './place.js';
import { replaceRange } from './text-edit.js';
import type { TextLike } from './text-like.js';

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Load every font used by a (possibly mixed) text node so its characters can be mutated. */
const loadAllFonts = async (figmaCtx: typeof figma, text: TextLike): Promise<void> => {
  const fonts =
    text.fontName === figmaCtx.mixed && text.characters.length > 0
      ? text.getRangeAllFontNames(0, text.characters.length)
      : [text.fontName as FontName];
  await Promise.all(fonts.map(font => figmaCtx.loadFontAsync(font)));
};

export interface FindReplacePlan {
  matches: TextLike[];
  find: string;
  replace: string;
  caseSensitive: boolean;
  /** The page searched, when the call named no root. */
  page: PageRef | undefined;
}

/**
 * The TEXT nodes a find/replace would rewrite. Shared with the batch inverse so the nodes it
 * snapshots are exactly the nodes this handler changes — two copies of the match rule would drift.
 * `where` prefixes the errors (the tool name, or the batch op naming it).
 */
export const findReplacePlan = async (
  figmaCtx: typeof figma,
  params: unknown,
  where: string,
): Promise<FindReplacePlan> => {
  const p = (params ?? {}) as {
    find?: unknown;
    replace?: unknown;
    root?: unknown;
    caseSensitive?: unknown;
  };
  if (typeof p.find !== 'string' || p.find === '') {
    throw new TypeError(`${where}: find must be a non-empty string`);
  }
  if (typeof p.replace !== 'string') throw new TypeError(`${where}: replace must be a string`);

  let root: BaseNode;
  let page: PageRef | undefined;
  if (typeof p.root === 'string') {
    const node = await figmaCtx.getNodeByIdAsync(p.root);
    if (node === null || !('findAllWithCriteria' in node)) {
      throw new Error(`${where}: root ${p.root} not found or cannot be searched`);
    }
    root = node;
  } else {
    root = figmaCtx.currentPage;
    page = pageRefOf(figmaCtx.currentPage);
  }

  const caseSensitive = p.caseSensitive === true;
  const needle = caseSensitive ? p.find : p.find.toLowerCase();
  // TEXT only. Text set along a path is not searched: findAllWithCriteria refuses TEXT_PATH as a
  // type, and finding one any other way is a walk of the whole scope — measured several times the
  // native search even on a small page, and seconds on a large one, paid by every call for a rare
  // node. scan_text_nodes lists them (it walks anyway); set_text edits one.
  const textNodes = (
    root as unknown as { findAllWithCriteria: (c: { types: ['TEXT'] }) => TextNode[] }
  ).findAllWithCriteria({ types: ['TEXT'] });

  const matches = textNodes.filter(text => {
    const haystack = caseSensitive ? text.characters : text.characters.toLowerCase();
    return haystack.includes(needle);
  });
  return { matches, find: p.find, replace: p.replace, caseSensitive, page };
};

/** Replace a substring across all TEXT nodes under a scope (default current page). */
export const createFindReplaceTextHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const { matches, find, replace, caseSensitive, page } = await findReplacePlan(
      figmaCtx,
      params,
      'find_replace_text',
    );
    // Load every match's fonts up front so the mutation pass stays synchronous.
    await Promise.all(matches.map(text => loadAllFonts(figmaCtx, text)));

    // Each occurrence is replaced in place rather than the whole string reassigned, which would
    // restyle every run in the node. Offsets are taken from the text as it reads now, after the
    // font await, and applied last to first so the earlier ones stay valid.
    const pattern = new RegExp(escapeRegExp(find), caseSensitive ? 'g' : 'gi');
    const affected: string[] = [];
    for (const text of matches) {
      const hits = [...text.characters.matchAll(pattern)];
      if (hits.length === 0) continue;
      for (const hit of hits.toReversed()) {
        replaceRange(text, hit.index, hit.index + hit[0].length, replace);
      }
      affected.push(text.id);
    }

    const result: FindReplaceTextResult = {
      ok: true,
      affected,
      ...(page !== undefined && { page }),
    };
    return result;
  };
