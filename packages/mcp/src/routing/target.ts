import { AsyncLocalStorage } from 'node:async_hooks';

import { describeSessions, type PluginSessionInfo, sessionsMatchingFile } from './sessions.js';

/**
 * Which Figma file _this_ server process sends its tool calls to.
 *
 * Routing is otherwise a property of the leader: it picks the most-recently-active plugin, which is
 * the file the user is looking at. That is the right answer for one agent — switch tabs and the
 * agent follows — and the wrong one for two, because "the foreground file" is a single global fact
 * while "the file I am working on" is per agent. Two agents on two files therefore both track
 * whichever tab is in front, and the one that isn't gets served another file's nodes with no error
 * at all (a node id from the wrong file spends ten seconds inside Figma and comes back as a network
 * failure).
 *
 * A target is per process, and there is one server process per MCP client, so binding one is how an
 * agent says "this one is mine" without taking the choice away from anyone else. Nothing is bound
 * by default: with a single plugin there is nothing to disambiguate, and follow-the-foreground
 * stays exactly as it was. The one refinement is a host that names the conversation on every call
 * and serves several conversations from one process: there the target is per conversation (see
 * extractTargetScope).
 */
export interface FileTarget {
  /**
   * The exact session bound. Preferred over the name on every lookup, because it cannot be
   * ambiguous — two files really can share a name, and `x (Copy)` is the common way it happens.
   */
  sessionId: string;
  /**
   * The file that session was in when it was bound. Not the identity — the recovery path. A plugin
   * panel closed and reopened comes back as a _new_ session id, and without a second handle the
   * binding would break every time a user reopened the panel. The name is what survives that.
   *
   * It is deliberately not `figma.fileKey`: that is the one true file identity, and public plugins
   * cannot read it (`fileKey` is gated behind `enablePrivatePluginApi`, and comes back null here —
   * verified live). Writing our own id into the file's plugin data was the other candidate and is
   * worse: a duplicated file inherits the id, so the two copies a user is most likely to have open
   * at once are exactly the two it cannot tell apart.
   */
  fileName: string | null;
}

/**
 * Where the list of connected sessions comes from. Two of these are passed around, and the
 * difference between them is the whole cost model:
 *
 * - A _connected_ source is free — the relay's own records, read locally or over one `/ping` — but
 *   its `fileName`s can be null, because a session only reports its file once its tab has been in
 *   the foreground _and_ the user has done something in it (see probeSessions).
 * - A _probing_ source asks each plugin directly, so every name is real, at the cost of one
 *   round-trip per session.
 *
 * Anything that has to match a name needs the probing one. Anything that only has to recognise an
 * id can use the free one, which is why the common path costs nothing.
 */
export type SessionSource = () => Promise<readonly PluginSessionInfo[]>;

/**
 * Resolution failed in a way that has to reach the agent instead of falling back to live routing.
 *
 * Falling back is what this whole module exists to prevent: an agent that asked for one file and
 * silently got another produces work that looks right and is built on the wrong design. Every
 * message below therefore names what was bound, what is connected now, and the call that fixes it.
 */
export class FileTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileTargetError';
  }
}

/** The part of the SDK's per-call context this module reads. */
interface TargetScopeContext {
  mcpReq?: {
    _meta?: Record<string, unknown>;
  };
}

/**
 * The top-level conversation a tool call belongs to, as Antigravity names it on every `tools/call`
 * (agy 1.4.4+). Antigravity can serve several conversations from one server process, and a
 * module-level target would let one conversation's use_file redirect another's calls.
 *
 * It is the _root_ id and deliberately not `antigravity.google/conversation_id`: a subagent's calls
 * carry the subagent's own conversation id, so keying on that would strip the claim from every
 * subagent its parent delegates to and send their calls back to the foreground file — the failure
 * use_file exists to prevent, and a regression for exactly the calls that are routed correctly when
 * the claim is per process. The root id keeps the documented rule (everything inside one agent,
 * subagents included, shares a claim) while two conversations stay apart. A host or version that
 * sends no root id keeps the per-process claim it had before.
 *
 * Nothing transport-level is read: the stdio transport has no session id, and stdio is the only
 * transport this server speaks.
 */
const ROOT_CONVERSATION_ID_META = 'antigravity.google/root_conversation_id';

/**
 * The claim of every call that names no conversation — the per-process claim, held exactly as it
 * was before conversations were told apart. Kept out of the map below rather than under a reserved
 * key, so no conversation id, whatever a host sends, can ever read or overwrite it.
 */
let processTarget: FileTarget | null = null;

/**
 * Claims of named conversations, least recently used first: a Map iterates in insertion order and
 * every read re-inserts. A conversation never announces that it ended, so a host that stays up
 * while conversation after conversation claims a file would otherwise grow this without bound. The
 * cap only has to stay far above how many conversations can be live at once — a dropped claim sends
 * that conversation back to the foreground file, with the ambiguity notice when more than one file
 * is open — and each entry is two short strings, so a generous one costs nothing.
 */
const MAX_CONVERSATION_TARGETS = 512;
const conversationTargets = new Map<string, FileTarget>();

/** The conversation the current tool call belongs to; undefined when the host names none. */
const conversationScope = new AsyncLocalStorage<string>();

const readTarget = (conversation: string | undefined): FileTarget | null => {
  if (conversation === undefined) return processTarget;
  const existing = conversationTargets.get(conversation);
  if (existing === undefined) return null;
  conversationTargets.delete(conversation);
  conversationTargets.set(conversation, existing);
  return existing;
};

const writeTarget = (conversation: string | undefined, next: FileTarget | null): void => {
  if (conversation === undefined) {
    processTarget = next;
    return;
  }
  conversationTargets.delete(conversation);
  if (next === null) return;
  conversationTargets.set(conversation, next);
  for (const oldest of conversationTargets.keys()) {
    if (conversationTargets.size <= MAX_CONVERSATION_TARGETS) break;
    conversationTargets.delete(oldest);
  }
};

const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

/** The conversation a tool call names, or undefined to use the per-process claim. */
export const extractTargetScope = (ctx: TargetScopeContext | undefined): string | undefined =>
  // eslint-disable-next-line no-underscore-dangle -- `_meta` is the MCP protocol's own field name
  nonEmptyString(ctx?.mcpReq?._meta?.[ROOT_CONVERSATION_ID_META]);

/**
 * Run one tool call as the given conversation, so every read and write of the target inside it —
 * across awaits — reaches that conversation's claim. A call that names none is run explicitly
 * outside every conversation, against the per-process claim, rather than as it is: whatever context
 * it was dispatched from, it must not inherit another call's conversation.
 */
export const runWithTargetScope = <T>(conversation: string | undefined, fn: () => T): T => {
  const named = nonEmptyString(conversation);
  return named === undefined ? conversationScope.exit(fn) : conversationScope.run(named, fn);
};

export const getFileTarget = (): FileTarget | null => readTarget(conversationScope.getStore());

/**
 * The connected session the claim stands for, or null when there is none: the claimed session
 * itself or, once its panel was reopened under a new id, the only one with the claimed file name.
 * That is the session resolveFileTarget would adopt on the next call. Reading it changes nothing.
 */
export const claimedSessionId = (sessions: readonly PluginSessionInfo[]): string | null => {
  const claim = getFileTarget();
  if (claim === null) return null;
  if (sessions.some(s => s.id === claim.sessionId)) return claim.sessionId;
  if (claim.fileName === null) return null;
  const matches = sessionsMatchingFile(sessions, claim.fileName);
  return matches.length === 1 ? (matches[0]?.id ?? null) : null;
};

export const clearFileTarget = (): void => {
  writeTarget(conversationScope.getStore(), null);
};

/** Test seam: restore module state between cases. */
export const setFileTarget = (next: FileTarget | null): void => {
  writeTarget(conversationScope.getStore(), next);
};

export interface BindOutcome {
  target: FileTarget;
  sessions: readonly PluginSessionInfo[];
}

/**
 * Bind this process to one plugin session, by session id or by file name.
 *
 * An ambiguous name is refused rather than resolved. The alternative — take the most recently
 * active of the matches — would be a coin flip dressed as a decision, and the case it decides
 * wrongly (two copies of one file, both open) is the case a user is most likely to be in.
 */
export const bindFileTarget = async (
  probeSessions: SessionSource,
  request: { sessionId?: string; fileName?: string },
): Promise<BindOutcome> => {
  // Always the probing source, even for a bind by session id, so the name recorded alongside it is
  // real — that name is the only thing that can recover the binding when the panel is reopened.
  const sessions = await probeSessions();
  if (sessions.length === 0) {
    throw new FileTargetError(
      'no Figma file is connected — open the Figwright plugin in the file you want to work on, ' +
        'then call use_file again',
    );
  }

  if (request.sessionId !== undefined) {
    const match = sessions.find(s => s.id === request.sessionId);
    if (match === undefined) {
      throw new FileTargetError(
        `no connected session ${request.sessionId}. Connected now: ${describeSessions(sessions)}`,
      );
    }
    const target = { sessionId: match.id, fileName: match.fileName };
    writeTarget(conversationScope.getStore(), target);
    return { target, sessions };
  }

  if (request.fileName !== undefined) {
    const matches = sessionsMatchingFile(sessions, request.fileName);
    if (matches.length === 0) {
      throw new FileTargetError(
        `no connected file named "${request.fileName}". Connected now: ${describeSessions(sessions)}`,
      );
    }
    if (matches.length > 1) {
      throw new FileTargetError(
        `"${request.fileName}" matches ${matches.length} open files — Figma allows duplicate names, ` +
          `so the name alone cannot pick one. Call use_file again with one of these sessionIds: ` +
          `${matches.map(m => `${m.id} (page ${m.pageName ?? '?'})`).join(', ')}`,
      );
    }
    const only = matches[0] as PluginSessionInfo;
    const target = { sessionId: only.id, fileName: only.fileName };
    writeTarget(conversationScope.getStore(), target);
    return { target, sessions };
  }

  throw new FileTargetError('use_file needs either fileName or sessionId');
};

/**
 * The session id every call from this process should be pinned to, or undefined for live
 * (most-recently-active) routing.
 *
 * The ladder, in order:
 *
 * 1. Nothing bound — undefined. Untouched follow-the-foreground behaviour.
 * 2. The bound session is still connected — use it. The normal path, and exact.
 * 3. It is gone, and exactly one connected session carries the bound file name — the panel was
 *    reopened, so adopt the new session id. Safe to do silently _because_ it is unique among what
 *    is connected: there is no other file it could have meant.
 * 4. Anything else — throw. Zero matches means the file is not open; two or more means the name cannot
 *    choose, and guessing is the failure this exists to prevent.
 */
export const resolveFileTarget = async (
  connectedSessions: SessionSource,
  probeSessions: SessionSource,
): Promise<string | undefined> => {
  // The claim is read again after every await, never carried across one: a use_file in the same
  // conversation can land while this call waits, and the recovery below must not overwrite the
  // claim it made with this call's stale copy.
  const conversation = conversationScope.getStore();
  if (readTarget(conversation) === null) return undefined;

  // Recognising the bound id needs no names, so the free source answers the common case.
  const connected = await connectedSessions();
  const claimed = readTarget(conversation);
  if (claimed === null) return undefined;
  if (connected.some(s => s.id === claimed.sessionId)) return claimed.sessionId;

  // Past here a name has to be matched, and the relay's cached names are unreliable — a session
  // that reconnected moments ago has none at all. Ask the plugins.
  const sessions = await probeSessions();
  const current = readTarget(conversation);
  if (current === null) return undefined;
  if (sessions.some(s => s.id === current.sessionId)) return current.sessionId;

  const bound = current.fileName;
  if (bound === null) {
    throw new FileTargetError(
      `the bound plugin session (${current.sessionId}) is gone and it never reported a file name, ` +
        `so it cannot be recovered. Connected now: ${describeSessions(sessions)}. ` +
        `Call use_file to pick one, or use_file({ release: true }) to follow the foreground file.`,
    );
  }

  const matches = sessionsMatchingFile(sessions, bound);
  if (matches.length === 1) {
    const only = matches[0] as PluginSessionInfo;
    writeTarget(conversation, { sessionId: only.id, fileName: only.fileName });
    return only.id;
  }

  throw new FileTargetError(
    matches.length === 0
      ? `"${bound}" is no longer connected — its Figwright panel was closed, or Figma was. ` +
          `Connected now: ${describeSessions(sessions)}. Reopen the plugin in "${bound}", ` +
          `or call use_file to switch, or use_file({ release: true }) to follow the foreground file.`
      : `"${bound}" now matches ${matches.length} open files, so the reopened panel cannot be ` +
          `identified by name. Call use_file with one of these sessionIds: ` +
          `${matches.map(m => `${m.id} (page ${m.pageName ?? '?'})`).join(', ')}`,
  );
};
