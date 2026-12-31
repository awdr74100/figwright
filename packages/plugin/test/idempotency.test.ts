import { describe, expect, it, vi } from 'vitest';

import { createIdempotencyCache, idempotent } from '../src/idempotency.js';

describe('createIdempotencyCache', () => {
  it('runs once per requestId and replays the cached result', async () => {
    const cache = createIdempotencyCache();
    const fn = vi.fn<() => Promise<{ token: number }>>(async () => ({ token: Math.random() }));
    const first = await cache.run('req-1', fn);
    const second = await cache.run('req-1', fn);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it('runs separately for different requestIds', async () => {
    const cache = createIdempotencyCache();
    const fn = vi.fn<() => Promise<number>>(async () => 1);
    await cache.run('a', fn);
    await cache.run('b', fn);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('never dedupes when requestId is undefined', async () => {
    const cache = createIdempotencyCache();
    const fn = vi.fn<() => Promise<number>>(async () => 1);
    await cache.run(undefined, fn);
    await cache.run(undefined, fn);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  // Measured: a call sent again while its batch was still running applied the whole batch twice.
  it('joins a run still in progress instead of starting another', async () => {
    const cache = createIdempotencyCache();
    let finish!: (value: string) => void;
    const fn = vi.fn<() => Promise<string>>(() => new Promise(resolve => (finish = resolve)));
    const first = cache.run('r', fn);
    const again = cache.run('r', fn);
    await Promise.resolve();
    finish('done');
    expect(await Promise.all([first, again])).toEqual(['done', 'done']);
    expect(await cache.run('r', fn)).toBe('done');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('gives a joined run’s failure to both callers, and tries again after it', async () => {
    const cache = createIdempotencyCache();
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('refused'))
      .mockResolvedValue('ok');
    const both = await Promise.allSettled([cache.run('r', fn), cache.run('r', fn)]);
    expect(both.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(await cache.run('r', fn)).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('re-runs after the TTL expires and prunes stale entries', async () => {
    let clock = 1000;
    const cache = createIdempotencyCache(100, () => clock);
    const fn = vi.fn<() => Promise<number>>(async () => 1);
    await cache.run('x', fn);
    clock += 50;
    await cache.run('x', fn); // within TTL → cached
    expect(fn).toHaveBeenCalledTimes(1);
    clock += 100; // past TTL
    await cache.run('x', fn); // expired → re-run
    expect(fn).toHaveBeenCalledTimes(2);
    expect(cache.size()).toBe(1);
  });
});

describe('idempotent wrapper', () => {
  it('applies a write once across 5 repeated calls with the same requestId', async () => {
    const cache = createIdempotencyCache();
    const applied = vi.fn<() => Promise<{ ok: boolean }>>(async () => ({ ok: true }));
    const handler = idempotent(cache, applied);
    const results: unknown[] = [];
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- sequential by design (simulating retries)
      results.push(await handler({ requestId: 'w-1', nodeId: '1:2' }));
    }
    expect(applied).toHaveBeenCalledTimes(1);
    expect(results.every(r => r === results[0])).toBe(true);
  });

  it('runs every call when no requestId is present', async () => {
    const cache = createIdempotencyCache();
    const applied = vi.fn<() => Promise<number>>(async () => 1);
    const handler = idempotent(cache, applied);
    await handler({ nodeId: '1:2' });
    await handler({ nodeId: '1:2' });
    expect(applied).toHaveBeenCalledTimes(2);
  });
});

describe('write status', () => {
  it('keeps an active write past the TTL, then returns its exact result until expiry', async () => {
    let clock = 0;
    const cache = createIdempotencyCache(100, () => clock);
    let finish!: (value: unknown) => void;
    const result = { results: [{ nodeId: '1:2' }], partial: false };
    const run = cache.run(
      'w',
      () =>
        new Promise(resolve => {
          finish = resolve;
        }),
      'batch',
    );
    clock = 1000;
    expect(cache.status('w')).toMatchObject({ status: 'running', runningMs: 1000 });
    finish(result);
    await run;
    expect(cache.status('w')).not.toHaveProperty('result');
    expect(cache.status('w', true)).toMatchObject({
      status: 'succeeded',
      result,
      durationMs: 1000,
      expiresAt: 1100,
    });
    clock = 1099;
    expect(cache.status('w', true)).toHaveProperty('result', result);
    clock = 1100;
    expect(cache.status('w')).toMatchObject({
      status: 'unknown',
      note: expect.stringContaining('does not prove'),
    });
    expect(cache.size()).toBe(0);
  });

  it('records failure without blocking the existing retry behavior', async () => {
    const cache = createIdempotencyCache();
    const write = vi
      .fn<() => Promise<{ ok: boolean }>>()
      .mockRejectedValueOnce(new Error('partially applied'))
      .mockResolvedValue({ ok: true });
    await expect(cache.run('w', write, 'batch')).rejects.toThrow('partially applied');
    expect(cache.status('w')).toMatchObject({
      status: 'failed',
      error: 'partially applied',
      note: expect.stringContaining('partial'),
    });
    await cache.run('w', write, 'batch');
    expect(cache.status('w', true)).toMatchObject({ status: 'succeeded', result: { ok: true } });
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('bounds failure diagnostics and expires them on reads even without subsequent writes', async () => {
    let clock = 0;
    const cache = createIdempotencyCache(100, () => clock);
    await Promise.allSettled(
      Array.from({ length: 257 }, (_, i) =>
        cache.run(String(i), () => {
          throw new Error('no');
        }),
      ),
    );
    expect(cache.status('0')).toHaveProperty('status', 'unknown');
    expect(cache.status('256')).toHaveProperty('status', 'failed');
    clock = 100;
    expect(cache.status('256')).toHaveProperty('status', 'unknown');
  });

  it('does not mistake another plugin session for proof of nonexecution', () => {
    expect(createIdempotencyCache().status('w')).toMatchObject({
      status: 'unknown',
      note: expect.stringContaining('different file'),
    });
  });
});
