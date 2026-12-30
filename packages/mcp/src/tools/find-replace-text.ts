import { z } from 'zod';

import type { ToolSpec } from './spec.js';

export const FIND_REPLACE_TEXT_TOOL_NAME = 'find_replace_text';

export const findReplaceTextTool: ToolSpec = {
  name: FIND_REPLACE_TEXT_TOOL_NAME,
  description:
    'Replace a substring across all TEXT nodes under a scope (text set along a path is not ' +
    'searched — scan_text_nodes lists those, and set_text edits one). Without root the whole current ' +
    'page is searched; matching is case-insensitive unless caseSensitive is true. Only the matched ' +
    'text changes: every other run keeps its styling, and each replacement takes the style of the ' +
    'text it replaces. Fonts are loaded before each edit. Returns { ok, affected, page? } — the ' +
    'text node ids changed and, without root, the page searched.',
  inputSchema: z.object({
    find: z.string().describe('Substring to find (non-empty)'),
    replace: z.string().describe('Replacement string'),
    root: z
      .string()
      .optional()
      .describe(
        'Optional node id to scope the search (default: current page, named in the result)',
      ),
    caseSensitive: z.boolean().optional().describe('Match case (default false)'),
  }),
  kind: 'write',
};
