import { z } from 'zod';

import { dispatchTargeted } from '../dispatch.js';
import type { Follower } from '../election/follower.js';
import { type Node, NodeRole } from '../election/node.js';
import { isAccessGateLifted } from '../local-access.js';
import { type RefusedUpgrades, userAgentRefusalNotice } from '../relay/refused-upgrades.js';
import { getFileTarget } from '../routing/target.js';
import type { ToolSpec } from './spec.js';

export const PING_TOOL_NAME = 'ping';

export const pingTool: ToolSpec = {
  name: PING_TOOL_NAME,
  description:
    'Health check. Returns server info plus, when a plugin is connected, end-to-end info from the ' +
    'Figma sandbox. On a follower it also reports the leader’s version and build, and warns ' +
    '(versionSkew / buildSkew) when a stale older server still owns the plugin. sessions.all names ' +
    'each connected file as of its last activity, so a file whose tab has not been in front since ' +
    'it connected shows fileName: null — use list_files, which asks each plugin directly, when you ' +
    'need the names (and use_file to claim one). plugin.runningWrites lists the writes still ' +
    'running in the file this ping reached (plugin.fileName), as { tool, runningMs, writeId? }. ' +
    'A timed-out write is not cancelled. Use get_write_status with its writeId on this same file ' +
    'to recover its outcome without repeating it. Older plugins omit writeId: wait until the ' +
    'write is gone from runningWrites, then read what it left before deciding what to do.',
  inputSchema: z.object({}),
  kind: 'read',
};
export type PingHop = 'server-only' | 'e2e';

export interface PingServerInfo {
  version: string;
  role: NodeRole;
  port: number | null;
  ts: number;
  /** This process's build stamp (epoch ms; 0 when running unbundled). See build-id.ts. */
  buildId: number;
  /**
   * Follower path only: the version of the leader process that actually owns the plugin and runs
   * the work. Usually equal to `version`; differs when a stale older server still holds the port.
   */
  leaderVersion?: string;
  /** Follower path only: the leader's build stamp (0 for pre-buildId leaders). */
  leaderBuildId?: number;
  /**
   * Present when the leader runs an older build than this client (same or different version).
   * Normally transient — the election challenges stale leaders automatically (newest build wins) —
   * so a persistent warning means the leader predates abdication support and must be killed by
   * hand.
   */
  buildSkew?: string;
  /**
   * Present only when `leaderVersion` differs from `version` — a human-readable warning that a
   * stale server process is serving the plugin, so this client's newer build isn't actually in
   * effect.
   */
  versionSkew?: string;
  /**
   * Present only in the `conflicted` role: :port is held by something that isn't answering as a
   * Figwright leader, so Figwright can neither lead nor reach the plugin. Human-readable and
   * actionable — it names the holding process's pid when that could be proved (a wedged Figwright
   * leader), and how to free the port when it could not.
   */
  portConflict?: string;
}

/**
 * Multi-plugin observability. `connectedCount` lets a user see when more than one Figma file has
 * the plugin open; `routedSessionId` names the session that handled this call (most-recently-active
 * wins). `routedFileName` / `routedPageName` come from the routed session's last `$activity` event
 * — null until that session has pushed at least one context update, which is the state every plugin
 * is in immediately after a reconnect (a leader handover, a server restart). `list_files` asks the
 * plugins themselves and so always has the names; this stays cheap on purpose.
 */
export interface PingSessionInfo {
  id: string;
  fileName: string | null;
  pageName: string | null;
  lastActivityAt: number;
  /**
   * The plugin build on the other end. Nothing is refused for being old, so this is how "which
   * halves is this session actually made of" becomes answerable outside Figma's own panel. The
   * prose warning rides on the tool result itself; this is the fact behind it.
   */
  pluginVersion: string;
}

export interface PingSessionsInfo {
  connectedCount: number;
  routedSessionId: string | null;
  routedFileName: string | null;
  routedPageName: string | null;
  /**
   * The file this server process has claimed with `use_file`, or null while it follows the
   * foreground. Reported next to the routed one because the two differing is the normal state for a
   * second agent, and telling them apart is the first thing anyone debugging this needs.
   */
  boundSessionId: string | null;
  boundFileName: string | null;
  /** All connected sessions, newest activity first — quick `who's connected and where` table. */
  all: readonly PingSessionInfo[];
}

export interface PingResult {
  ok: true;
  hop: PingHop;
  server: PingServerInfo;
  sessions?: PingSessionsInfo;
  plugin: unknown | null;
  dispatchError?: string;
  /**
   * Plugin connections the leader refused since it started, by reason with the latest. Absent when
   * there were none, so a clean ping is unchanged.
   */
  refusedConnections?: RefusedUpgrades;
  /**
   * Present when some of those were refused for not coming from the Figma desktop app — the one
   * reason that could be a real plugin — saying what, if anything, to do about it.
   */
  refusedConnectionsNotice?: string;
  /**
   * True when the process enforcing the checks — the leader — runs with them lifted
   * (FIGWRIGHT_ALLOW_ANY_ORIGIN=1). Absent otherwise, so a normal ping is unchanged.
   */
  accessChecksLifted?: true;
  /** Present with `accessChecksLifted`: what that means and when to undo it. */
  accessChecksNotice?: string;
}

const ACCESS_CHECKS_LIFTED_NOTICE =
  'FIGWRIGHT_ALLOW_ANY_ORIGIN=1 is set on the server holding port 3055, so its origin and ' +
  'User-Agent checks are off and a web page can pose as the Figma plugin. If it was set because ' +
  'the plugin was being refused, remove it once the plugin connects without it.';

/**
 * Marks the result when the checks are lifted. `lifted` is the enforcing process's state — the
 * leader's own setting on the leader path, the leader's report on a follower — never a follower's
 * own variable, which enforces nothing.
 */
const withAccessState = (result: PingResult, lifted: boolean): PingResult =>
  lifted
    ? { ...result, accessChecksLifted: true, accessChecksNotice: ACCESS_CHECKS_LIFTED_NOTICE }
    : result;

/**
 * Adds the leader's refusals, and the guidance when they could be a real plugin, when there are
 * any.
 */
const withRefusals = (
  result: PingResult,
  refused: RefusedUpgrades | null | undefined,
): PingResult => {
  if (refused === null || refused === undefined) return result;
  const notice = userAgentRefusalNotice(refused);
  return {
    ...result,
    refusedConnections: refused,
    ...(notice === null ? {} : { refusedConnectionsNotice: notice }),
  };
};

export interface PingContext {
  node: Node;
  follower: Follower;
  serverVersion: string;
  /** This process's build stamp (see build-id.ts); defaults to 0 (unbundled). */
  buildId?: number;
  log?: (msg: string) => void;
}

const serverInfo = (ctx: PingContext): PingServerInfo => ({
  version: ctx.serverVersion,
  role: ctx.node.role,
  port: ctx.node.isLeader() ? (ctx.node.getLeader()?.port ?? null) : null,
  ts: Date.now(),
  buildId: ctx.buildId ?? 0,
});

export const handlePing = async (ctx: PingContext): Promise<PingResult> => {
  const server = serverInfo(ctx);
  const target = getFileTarget();

  // Port conflict: :port is held by something that isn't answering as a Figwright leader. There's no
  // relay and no leader to reach, so report the clash directly instead of trying (and failing) to
  // dispatch to the plugin. The text is the election's own diagnosis, shared with dispatch so the
  // two can't drift.
  if (ctx.node.isConflicted()) {
    return {
      ok: true,
      hop: 'server-only',
      server: { ...server, portConflict: ctx.node.conflictMessage },
      plugin: null,
    };
  }

  const relay = ctx.node.isLeader() ? ctx.node.getLeader()?.relay : undefined;

  if (relay !== undefined) {
    const refused = relay.refusedUpgrades();
    // This process is the leader, so its own setting is the one in force.
    const finish = (result: PingResult): PingResult =>
      withAccessState(withRefusals(result, refused), isAccessGateLifted());
    const connected = relay.sessions.connected();
    if (connected.length === 0) {
      return finish({
        ok: true,
        hop: 'server-only',
        server,
        sessions: {
          connectedCount: 0,
          routedSessionId: null,
          routedFileName: null,
          routedPageName: null,
          boundSessionId: target?.sessionId ?? null,
          boundFileName: target?.fileName ?? null,
          all: [],
        },
        plugin: null,
      });
    }
    const routed = relay.pickActiveSession();
    const all: PingSessionInfo[] = connected
      .toSorted((a, b) => b.lastActivityAt - a.lastActivityAt)
      .map(s => ({
        id: s.id,
        fileName: s.fileName,
        pageName: s.pageName,
        lastActivityAt: s.lastActivityAt,
        pluginVersion: s.clientVersion,
      }));
    const sessions: PingSessionsInfo = {
      connectedCount: connected.length,
      routedSessionId: routed?.id ?? null,
      routedFileName: routed?.fileName ?? null,
      routedPageName: routed?.pageName ?? null,
      boundSessionId: target?.sessionId ?? null,
      boundFileName: target?.fileName ?? null,
      all,
    };

    try {
      const plugin = await dispatchTargeted(
        {
          node: ctx.node,
          follower: ctx.follower,
          ...(ctx.log === undefined ? {} : { log: ctx.log }),
        },
        'ping',
        {},
      );
      // No skew warning in here on purpose: every tool result already carries one when it applies,
      // ping included, and repeating the same paragraph inside the payload it is appended to reads
      // as two separate problems. `pluginVersion` above is the fact; the warning is the prose.
      return finish({ ok: true, hop: 'e2e', server, sessions, plugin });
    } catch (err) {
      const dispatchError = err instanceof Error ? err.message : String(err);
      ctx.log?.(`[ping] dispatch failed, falling back to server-only: ${dispatchError}`);
      return finish({
        ok: true,
        hop: 'server-only',
        server,
        sessions,
        plugin: null,
        dispatchError,
      });
    }
  }

  // Follower path — no direct relay visibility, so no sessions info. Surface the leader's version
  // and build so a stale leader still owning the plugin (this client's new build never took effect)
  // is visible instead of silent — the zombie-leader trap. Best-effort, never gates routing.
  const leader = await ctx.follower.leaderInfo();
  const buildSkew =
    leader !== undefined && server.buildId > (leader.buildId ?? 0)
      ? `leader runs an older build than this client (leader ${leader.buildId ?? 0} < ours ` +
        `${server.buildId}). The election challenges stale leaders automatically, so this normally ` +
        `clears within seconds; if it persists, the leader predates abdication support — kill it ` +
        `(lsof -iTCP:${ctx.node.port} -sTCP:LISTEN) so election promotes this build.`
      : undefined;
  const followerServer: PingServerInfo =
    leader === undefined
      ? server
      : {
          ...server,
          leaderVersion: leader.serverVersion,
          leaderBuildId: leader.buildId ?? 0,
          ...(buildSkew === undefined ? {} : { buildSkew }),
          ...(leader.serverVersion === server.version
            ? {}
            : {
                versionSkew:
                  `leader is v${leader.serverVersion} but this client's server is v${server.version} — a ` +
                  `stale server process still owns the plugin, so your newer build isn't in effect. ` +
                  `Kill the leader (lsof -iTCP:${ctx.node.port} -sTCP:LISTEN) so election promotes this version.`,
              }),
        };

  // The leader enforces, so its report is the state in force; this process's own variable is not.
  const finish = (result: PingResult): PingResult =>
    withAccessState(
      withRefusals(result, leader?.refusedConnections),
      leader?.accessChecksLifted === true,
    );

  try {
    const plugin = await dispatchTargeted(
      {
        node: ctx.node,
        follower: ctx.follower,
        ...(ctx.log === undefined ? {} : { log: ctx.log }),
      },
      'ping',
      {},
    );
    return finish({ ok: true, hop: 'e2e', server: followerServer, plugin });
  } catch (err) {
    const dispatchError = err instanceof Error ? err.message : String(err);
    ctx.log?.(`[ping] dispatch failed, falling back to server-only: ${dispatchError}`);
    return finish({
      ok: true,
      hop: 'server-only',
      server: followerServer,
      plugin: null,
      dispatchError,
    });
  }
};

export const formatPingResult = (result: PingResult): string => JSON.stringify(result, null, 2);

// re-export to keep call-sites stable; NodeRole is the canonical role enum from election/node
export { NodeRole };
