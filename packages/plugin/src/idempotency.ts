import type { SandboxToolHandler } from './dispatcher.js';

export const DEFAULT_IDEMPOTENCY_TTL_MS = 60_000;

interface Entry {
  result: unknown;
  ts: number;
  startedAt: number;
  tool?: string;
}

interface FailedEntry {
  error: string;
  ts: number;
  startedAt: number;
  tool?: string;
}

const UNKNOWN_WRITE_NOTE =
  'No retained record in this plugin session. It may have expired, the plugin may have restarted, ' +
  'or this may be a different file. This does not prove the write was never applied. Read the file before deciding what to do.';

export interface IdempotencyCache {
  /**
   * Run fn unless this requestId already produced a result within the TTL; then replay it. While fn
   * is still running, the same requestId waits for that run instead of starting another.
   */
  run(
    requestId: string | undefined,
    fn: () => unknown | Promise<unknown>,
    tool?: string,
  ): Promise<unknown>;
  /** Read an outcome without running or retrying the write. Results expire after completion. */
  status(writeId: string, includeResult?: boolean): unknown;
  size(): number;
}

/**
 * Dedupe write side-effects across retries. The server reuses one requestId for all retries of a
 * logical tool call (our resilience layer retries on transport errors), so a replayed write must
 * not apply twice — it returns the original result instead. That holds for one still running too: a
 * leader handing over the port makes a follower send its call again within a second, and a batch
 * mid-way then (measured) was applied twice over.
 */
export const createIdempotencyCache = (
  ttlMs: number = DEFAULT_IDEMPOTENCY_TTL_MS,
  now: () => number = Date.now,
): IdempotencyCache => {
  const map = new Map<string, Entry>();
  const running = new Map<
    string,
    { promise: Promise<unknown>; startedAt: number; tool?: string }
  >();
  // Failures are queryable, but never dedupe a retry. Bound their small diagnostic records too.
  const failed = new Map<string, FailedEntry>();

  const prune = (): void => {
    const cutoff = now() - ttlMs;
    for (const [key, entry] of map) {
      if (entry.ts <= cutoff) map.delete(key);
    }
    for (const [key, entry] of failed) if (entry.ts <= cutoff) failed.delete(key);
  };

  return {
    async run(requestId, fn, tool) {
      if (requestId === undefined) return fn(); // no key → no dedup
      const hit = map.get(requestId);
      if (hit !== undefined && now() - hit.ts < ttlMs) return hit.result;
      const inFlight = running.get(requestId);
      if (inFlight !== undefined) return inFlight.promise;
      const metadata = { startedAt: now(), ...(tool === undefined ? {} : { tool }) };
      failed.delete(requestId);
      const run = (async () => fn())();
      running.set(requestId, { promise: run, ...metadata });
      try {
        const result = await run;
        map.set(requestId, { result, ts: now(), ...metadata });
        prune();
        return result;
      } catch (error) {
        failed.set(requestId, {
          ...metadata,
          ts: now(),
          error: error instanceof Error ? error.message : String(error),
        });
        prune();
        if (failed.size > 256) failed.delete(failed.keys().next().value!);
        throw error;
      } finally {
        // A failed run remains queryable, but the next call with its requestId still tries again.
        running.delete(requestId);
      }
    },
    status(writeId, includeResult = false) {
      prune();
      const active = running.get(writeId);
      if (active !== undefined)
        return {
          writeId,
          status: 'running',
          tool: active.tool,
          startedAt: active.startedAt,
          runningMs: now() - active.startedAt,
        };
      const done = map.get(writeId);
      const failure = failed.get(writeId);
      const entry = done ?? failure;
      if (entry === undefined) return { writeId, status: 'unknown', note: UNKNOWN_WRITE_NOTE };
      return {
        writeId,
        status: done === undefined ? 'failed' : 'succeeded',
        tool: entry.tool,
        startedAt: entry.startedAt,
        durationMs: entry.ts - entry.startedAt,
        expiresAt: entry.ts + ttlMs,
        ...(done === undefined
          ? {
              error: failure!.error,
              note: 'A failed write may have applied partial changes. Read the affected nodes before retrying.',
            }
          : includeResult
            ? { result: done.result }
            : {}),
      };
    },
    size: () => map.size,
  };
};

/**
 * Wrap a write handler so repeated calls carrying the same `requestId` apply the effect once. Calls
 * without a requestId run normally (reads, or writes invoked without idempotency).
 */
export const idempotent =
  (cache: IdempotencyCache, handler: SandboxToolHandler, tool?: string): SandboxToolHandler =>
  params => {
    const requestId = (params as { requestId?: unknown } | null)?.requestId;
    return cache.run(
      typeof requestId === 'string' ? requestId : undefined,
      () => handler(params),
      tool,
    );
  };
