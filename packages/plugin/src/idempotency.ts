import type { SandboxToolHandler } from './dispatcher.js';

export const DEFAULT_IDEMPOTENCY_TTL_MS = 60_000;

interface Entry {
  result: unknown;
  ts: number;
}

export interface IdempotencyCache {
  /**
   * Run fn unless this requestId already produced a result within the TTL; then replay it. While fn
   * is still running, the same requestId waits for that run instead of starting another.
   */
  run(requestId: string | undefined, fn: () => unknown | Promise<unknown>): Promise<unknown>;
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
  const running = new Map<string, Promise<unknown>>();

  const prune = (): void => {
    const cutoff = now() - ttlMs;
    for (const [key, entry] of map) {
      if (entry.ts < cutoff) map.delete(key);
    }
  };

  return {
    async run(requestId, fn) {
      if (requestId === undefined) return fn(); // no key → no dedup
      const hit = map.get(requestId);
      if (hit !== undefined && now() - hit.ts < ttlMs) return hit.result;
      const inFlight = running.get(requestId);
      if (inFlight !== undefined) return inFlight;
      const run = (async () => fn())();
      running.set(requestId, run);
      try {
        const result = await run;
        map.set(requestId, { result, ts: now() });
        prune();
        return result;
      } finally {
        // A run that failed is not remembered: the next call with its requestId tries again.
        running.delete(requestId);
      }
    },
    size: () => map.size,
  };
};

/**
 * Wrap a write handler so repeated calls carrying the same `requestId` apply the effect once. Calls
 * without a requestId run normally (reads, or writes invoked without idempotency).
 */
export const idempotent =
  (cache: IdempotencyCache, handler: SandboxToolHandler): SandboxToolHandler =>
  params => {
    const requestId = (params as { requestId?: unknown } | null)?.requestId;
    return cache.run(typeof requestId === 'string' ? requestId : undefined, () => handler(params));
  };
