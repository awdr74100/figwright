/**
 * Tool RPC across the plugin's own iframe boundary: the panel hands a tool call down to the
 * sandbox, which executes it against the Figma API and answers with a result or an error. Plus the
 * one-way context event the sandbox pushes back up so the panel can show what the plugin sees.
 *
 * This binds the panel and the sandbox — the same two parties as `panel-control.ts`, which is why
 * both live here rather than in `@figwright/shared`. The relay carries these calls, but the MCP
 * server never constructs or reads one: it addresses tools by name over the wire protocol in
 * `shared`, and what crosses this boundary afterwards is the plugin's own business.
 *
 * Zod, unlike the panel-control channel next door, is warranted here: `params` and `result` are
 * `unknown` by construction — they carry whatever the agent asked for and whatever the Figma API
 * returned — so the tag and envelope are the only things a receiver can check before trusting the
 * message at all.
 */

import { z } from 'zod';

export const PLUGIN_BRIDGE_TAG = '@figwright/bridge';

const baseFields = {
  tag: z.literal(PLUGIN_BRIDGE_TAG),
  id: z.string(),
};

export const PluginToolCallSchema = z.object({
  ...baseFields,
  kind: z.literal('tool-call'),
  method: z.string(),
  params: z.unknown().optional(),
});

export const PluginToolResultSchema = z.object({
  ...baseFields,
  kind: z.literal('tool-result'),
  writeRequestId: z.string().optional(),
  result: z.unknown().optional(),
});

export const PluginToolErrorSchema = z.object({
  ...baseFields,
  kind: z.literal('tool-error'),
  writeRequestId: z.string().optional(),
  code: z.string(),
  message: z.string(),
});

export const PluginBridgeMessageSchema = z.discriminatedUnion('kind', [
  PluginToolCallSchema,
  PluginToolResultSchema,
  PluginToolErrorSchema,
]);

export type PluginToolCall = z.infer<typeof PluginToolCallSchema>;
export type PluginToolResult = z.infer<typeof PluginToolResultSchema>;
export type PluginToolError = z.infer<typeof PluginToolErrorSchema>;
export type PluginBridgeMessage = z.infer<typeof PluginBridgeMessageSchema>;

/**
 * A `tool-error` reply carried across the iframe boundary as an Error, with its `code` still a
 * field.
 *
 * A rejected promise can only carry one value, so the UI used to fold the code into the message
 * (`${code}: ${message}`). The relay client then could not tell the two apart again: it read
 * `err.message` — which already named the code — and sent it alongside a hardcoded
 * `INTERNAL_ERROR`, so the real code never reached the server and the server's own `${code}:
 * ${message}` produced a second prefix. Keeping the code addressable is what makes both of those go
 * away.
 */
export class PluginToolFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly writePending = false,
  ) {
    super(message);
    this.name = 'PluginToolFailure';
  }
}

export const createToolCall = (input: {
  id: string;
  method: string;
  params?: unknown;
}): PluginToolCall => ({
  tag: PLUGIN_BRIDGE_TAG,
  kind: 'tool-call',
  id: input.id,
  method: input.method,
  ...(input.params === undefined ? {} : { params: input.params }),
});

export const createToolResult = (input: {
  id: string;
  result?: unknown;
  writeRequestId?: string;
}): PluginToolResult => ({
  tag: PLUGIN_BRIDGE_TAG,
  kind: 'tool-result',
  id: input.id,
  ...(input.writeRequestId === undefined ? {} : { writeRequestId: input.writeRequestId }),
  ...(input.result === undefined ? {} : { result: input.result }),
});

export const createToolError = (input: {
  id: string;
  code: string;
  message: string;
  writeRequestId?: string;
}): PluginToolError => ({
  tag: PLUGIN_BRIDGE_TAG,
  kind: 'tool-error',
  id: input.id,
  ...(input.writeRequestId === undefined ? {} : { writeRequestId: input.writeRequestId }),
  code: input.code,
  message: input.message,
});

export const isPluginBridgeMessage = (raw: unknown): raw is PluginBridgeMessage => {
  if (typeof raw !== 'object' || raw === null) return false;
  if (!('tag' in raw) || (raw as { tag: unknown }).tag !== PLUGIN_BRIDGE_TAG) return false;
  return PluginBridgeMessageSchema.safeParse(raw).success;
};

// ── sandbox → UI context push ────────────────────────────────────────────────
// A one-way event the sandbox emits (on init / page change / selection change) so the UI can show
// what the plugin currently sees. Kept out of the tool-call request/response variant on purpose.

/**
 * Cap on per-node selection detail carried in a context event (selectionCount keeps the true
 * total).
 */
export const SELECTION_DETAIL_LIMIT = 25;

export const SelectionItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  width: z.number(),
  height: z.number(),
});

export const PluginContextEventSchema = z.object({
  tag: z.literal(PLUGIN_BRIDGE_TAG),
  kind: z.literal('context'),
  fileName: z.string(),
  pageId: z.string(),
  pageName: z.string(),
  selectionCount: z.number(),
  /** Per-node detail for the first SELECTION_DETAIL_LIMIT selected nodes. */
  selection: z.array(SelectionItemSchema),
  editorType: z.string(),
  /**
   * `figma.mode` — how the plugin was launched, not which editor it is in. The two are independent
   * and the panel needs both: `editorType` says what the document allows, while `mode` says whether
   * our UI is a floating window (`default`) or an iframe filling Dev Mode's Inspect panel
   * (`inspect`), where the window chrome we draw ourselves has nothing to act on.
   */
  mode: z.string(),
  apiVersion: z.string(),
});
export type PluginContextEvent = z.infer<typeof PluginContextEventSchema>;

export const createPluginContextEvent = (
  input: Omit<PluginContextEvent, 'tag' | 'kind'>,
): PluginContextEvent => ({ tag: PLUGIN_BRIDGE_TAG, kind: 'context', ...input });

export const isPluginContextEvent = (raw: unknown): raw is PluginContextEvent => {
  if (typeof raw !== 'object' || raw === null) return false;
  if (!('tag' in raw) || (raw as { tag: unknown }).tag !== PLUGIN_BRIDGE_TAG) return false;
  return PluginContextEventSchema.safeParse(raw).success;
};
