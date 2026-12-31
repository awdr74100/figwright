import { ErrorCode } from '@figwright/shared';

import {
  createToolError,
  createToolResult,
  isPluginBridgeMessage,
  type PluginToolError,
  type PluginToolResult,
} from '../protocol/bridge.js';
import { withEditorContext } from '../protocol/editor-context.js';
import { ownValue } from './own-value.js';
import { noteRuntimeError, RUNTIME_SPENT_NOTE } from './runtime-ids.js';

export type SandboxToolHandler = (params: unknown) => unknown | Promise<unknown>;
export type SandboxHandlers = Record<string, SandboxToolHandler>;

const WRITE_HANDLERS = new WeakSet<SandboxToolHandler>();

/**
 * Mark a handler as one that writes, so an error it raises in an editor that refuses every write
 * names that editor. The registry marks the handlers it wraps as writes, so the split is the one it
 * already keeps rather than a second list.
 */
export const markWriteHandler = (handler: SandboxToolHandler): SandboxToolHandler => {
  WRITE_HANDLERS.add(handler);
  return handler;
};

/** Whether the registry marked this handler as a write. */
export const isWriteHandler = (handler: SandboxToolHandler): boolean => WRITE_HANDLERS.has(handler);

const DEV_MODE_WRITES = new WeakSet<SandboxToolHandler>();

/**
 * Mark a write as one Dev Mode allows — annotations and their categories (measured: everything else
 * is refused there). Its errors in Dev Mode then name the editor only when Figma's own read-only
 * refusal is behind them, as a read's do: an annotation refused for its own arguments is not the
 * editor's doing, and blaming it would send the agent off to switch editors for nothing.
 */
export const markDevModeWrite = (handler: SandboxToolHandler): SandboxToolHandler => {
  DEV_MODE_WRITES.add(handler);
  return handler;
};

/** Whether the registry marked this write as one Dev Mode allows. */
export const isDevModeWrite = (handler: SandboxToolHandler): boolean =>
  DEV_MODE_WRITES.has(handler);

export interface DispatchInput {
  raw: unknown;
  handlers: SandboxHandlers;
  /**
   * `figma.editorType`, so a handler error can name the editor it was raised in. Required rather
   * than optional on purpose: an optional field is exactly the kind of claim that gets silently
   * dropped at one call site and never noticed (see `editor-context.ts`).
   */
  editorType: string;
  log?: (msg: string) => void;
}

export type DispatchOutcome =
  | { kind: 'reply'; reply: PluginToolResult | PluginToolError }
  | { kind: 'ignore' };

/**
 * Figma's own wording when a call it answers from its server gets no answer. It says to check the
 * internet connection, which sends an agent off to diagnose a network that was fine: measured, it
 * came and went while other calls in the same file kept working, in Figma Design and FigJam,
 * foreground or background, and only on calls Figma answers from its server — a lookup of an id the
 * file does not have loaded (a deleted one took 10 s to fail where it took 0.2–0.7 s to answer
 * null), a style by id, a reactions write.
 */
const FIGMA_SERVER_SILENT = /Unable to establish connection to Figma\b/;

const FIGMA_SERVER_SILENT_NOTE =
  "Figma's server did not answer. Despite the wording, this was measured to come and go with the " +
  'network fine; it hits ids this file does not have loaded, such as a deleted or mistyped one. ' +
  'Check the id, then retry; bringing the file to the front can help.';

/**
 * A handler error as the reply carries it: Figma's "check your internet connection" gets what it
 * means appended and is a TIMEOUT — Figma's own 10 s ran out — rather than an INTERNAL_ERROR that
 * reads as a fault in the plugin. Spent callback ids get the one step that recovers them. Anything
 * else is INTERNAL_ERROR, as before.
 */
const toolErrorOf = (message: string): { code: ErrorCode; message: string } => {
  if (FIGMA_SERVER_SILENT.test(message)) {
    return { code: ErrorCode.Timeout, message: `${message} (${FIGMA_SERVER_SILENT_NOTE})` };
  }
  // Whichever handler meets the overflow first marks the session, so later calls stop making the
  // objects that would fail (runtime-ids.ts).
  if (noteRuntimeError(message)) {
    return { code: ErrorCode.Internal, message: `${message} (${RUNTIME_SPENT_NOTE})` };
  }
  return { code: ErrorCode.Internal, message };
};

export const dispatchSandboxMessage = async (input: DispatchInput): Promise<DispatchOutcome> => {
  if (!isPluginBridgeMessage(input.raw)) return { kind: 'ignore' };
  if (input.raw.kind !== 'tool-call') return { kind: 'ignore' };

  const { id, method, params } = input.raw;
  // `method` arrives over the relay: an inherited name must not resolve to Object.prototype, where
  // `constructor` would run `Object(params)` and answer ok for a method that does not exist.
  const handler = ownValue(input.handlers, method);
  const log = input.log ?? ((): void => {});

  if (handler === undefined) {
    log(`[sandbox] no handler for ${method}`);
    return {
      kind: 'reply',
      reply: createToolError({
        id,
        code: ErrorCode.MethodNotFound,
        message: `no sandbox handler (method=${method})`,
      }),
    };
  }

  const requestId = (params as { requestId?: unknown } | null)?.requestId;
  const receipt =
    isWriteHandler(handler) && typeof requestId === 'string' ? { writeRequestId: requestId } : {};
  try {
    const result = await handler(params);
    return { kind: 'reply', reply: createToolResult({ id, result, ...receipt }) };
  } catch (err) {
    const raised = err instanceof Error ? err.message : String(err);
    log(`[sandbox] handler ${method} threw: ${raised}`);
    // FigJam and Dev Mode reject whole classes of call that Figma Design accepts, and the API's own
    // error rarely says which editor it came from. Naming it here is what lets an agent re-plan
    // instead of retrying the same call.
    return {
      kind: 'reply',
      reply: createToolError({
        id,
        ...receipt,
        ...toolErrorOf(
          withEditorContext(
            err,
            input.editorType,
            isWriteHandler(handler) && !isDevModeWrite(handler),
          ),
        ),
      }),
    };
  }
};
