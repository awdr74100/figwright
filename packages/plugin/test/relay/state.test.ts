import { describe, expect, it } from 'vitest';

import type { ActivityPayload } from '../../ui/relay/payload.js';
import {
  ACTIVITY_LIMIT,
  type ActivityEntry,
  initialRelayState,
  recordCallEnd,
  recordCallStart,
  type RelayClientState,
} from '../../ui/relay/state.js';

const payload = (over: Partial<ActivityPayload> = {}): ActivityPayload => ({
  preview: '{"ok":true}',
  bytes: 11,
  truncated: false,
  ...over,
});

/** Apply a transition the way the client does: merge the returned partial onto the state. */
const apply = (state: RelayClientState, partial: Partial<RelayClientState>): RelayClientState => ({
  ...state,
  ...partial,
});

const started = (
  state: RelayClientState,
  over: Partial<Parameters<typeof recordCallStart>[1]> = {},
): RelayClientState =>
  apply(
    state,
    recordCallStart(state, { id: 'req-1', method: 'get_node', startedAt: 1000, ...over }),
  );

const entryOf = (state: RelayClientState, id: string): ActivityEntry | undefined =>
  state.activity.find(e => e.id === id);

describe('recordCallStart', () => {
  it('puts the new call at the front, pending', () => {
    const state = started(started(initialRelayState()), { id: 'req-2', method: 'set_fills' });

    expect(state.activity.map(e => e.id)).toEqual(['req-2', 'req-1']);
    expect(state.activity[0]).toMatchObject({ method: 'set_fills', status: 'pending' });
  });

  // Totals are counted here rather than derived from the list, so they stay honest once the list
  // has rolled over.
  it('counts every call against the lifetime total', () => {
    let state = initialRelayState();
    for (let i = 0; i < ACTIVITY_LIMIT + 5; i++) state = started(state, { id: `req-${i}` });

    expect(state.totalCalls).toBe(ACTIVITY_LIMIT + 5);
    expect(state.activity).toHaveLength(ACTIVITY_LIMIT + 5);
  });

  it('keeps unresolved calls while limiting completed history', () => {
    let state = initialRelayState();
    state = started(state, { id: 'slow-write' });
    for (let i = 0; i < ACTIVITY_LIMIT + 1; i++) {
      state = started(state, { id: `req-${i}` });
      state = apply(state, recordCallEnd(state, { id: `req-${i}`, status: 'ok', settledAt: 2000 }));
    }
    expect(entryOf(state, 'slow-write')?.status).toBe('pending');
    expect(state.activity).toHaveLength(ACTIVITY_LIMIT + 1);

    expect(entryOf(state, 'req-0')).toBeUndefined();
    expect(entryOf(state, `req-${ACTIVITY_LIMIT}`)).toBeDefined();
  });

  // Absent rather than empty: the row treats "no ids" as "nothing to reveal", and an empty array
  // would make the reveal control appear for a call that named nothing.
  it('omits an empty node list rather than storing it', () => {
    const state = started(initialRelayState(), { nodeIds: [] });

    expect(entryOf(state, 'req-1')).not.toHaveProperty('nodeIds');
  });

  it('keeps the request snapshot and the ids the params named', () => {
    const state = started(initialRelayState(), {
      request: payload({ preview: '{"nodeId":"1:2"}' }),
      nodeIds: ['1:2'],
    });

    expect(entryOf(state, 'req-1')).toMatchObject({
      request: { preview: '{"nodeId":"1:2"}' },
      nodeIds: ['1:2'],
    });
  });
});

describe('recordCallEnd', () => {
  const settle = (
    state: RelayClientState,
    over: Partial<Parameters<typeof recordCallEnd>[1]> = {},
  ): RelayClientState =>
    apply(state, recordCallEnd(state, { id: 'req-1', status: 'ok', settledAt: 1250, ...over }));

  it('stamps the outcome and how long the call took', () => {
    const state = settle(started(initialRelayState()), { payload: payload() });

    expect(entryOf(state, 'req-1')).toMatchObject({
      status: 'ok',
      durationMs: 250,
      payload: { bytes: 11 },
    });
  });

  it('leaves other calls untouched', () => {
    const state = settle(started(started(initialRelayState()), { id: 'req-2' }));

    expect(entryOf(state, 'req-2')?.status).toBe('pending');
  });

  it('counts a failure and records its message', () => {
    const state = settle(started(initialRelayState()), { status: 'error', error: 'no node' });

    expect(state.failedCalls).toBe(1);
    expect(entryOf(state, 'req-1')).toMatchObject({ status: 'error', error: 'no node' });
  });

  it('leaves the failure count alone on success', () => {
    expect(settle(started(initialRelayState())).failedCalls).toBe(0);
  });

  describe('node ids', () => {
    // A create call only names the node it made in its result, so those have to be folded in.
    it('adds ids the result named to those the params carried', () => {
      const state = settle(started(initialRelayState(), { nodeIds: ['1:2'] }), {
        nodeIds: ['3:4'],
      });

      expect(entryOf(state, 'req-1')?.nodeIds).toEqual(['1:2', '3:4']);
    });

    it('lists a node once when a call both targets and returns it', () => {
      const state = settle(started(initialRelayState(), { nodeIds: ['1:2'] }), {
        nodeIds: ['1:2', '3:4'],
      });

      expect(entryOf(state, 'req-1')?.nodeIds).toEqual(['1:2', '3:4']);
    });

    it('keeps params first, so the call leads with what was asked about', () => {
      const state = settle(started(initialRelayState(), { nodeIds: ['9:9'] }), {
        nodeIds: ['1:1'],
      });

      expect(entryOf(state, 'req-1')?.nodeIds).toEqual(['9:9', '1:1']);
    });
  });

  // The failure counter is about the session, not about what is still on screen — so a call whose
  // row has already rolled off still moves it.
  it('still counts a failure whose row has been dropped', () => {
    let state = initialRelayState();
    state = started(state, { id: 'old' });
    state = { ...state, activity: [] };

    const settled = apply(
      state,
      recordCallEnd(state, { id: 'old', status: 'error', settledAt: 2000, error: 'gone' }),
    );

    expect(entryOf(settled, 'old')).toBeUndefined();
    expect(settled.failedCalls).toBe(1);
  });
});

describe('late write outcomes', () => {
  it('keeps waiting writes visible, clears the timeout on success, and settles only once', () => {
    let state = started(initialRelayState(), { writeId: 'stable-write' });
    state = apply(
      state,
      recordCallEnd(state, { id: 'req-1', status: 'waiting', settledAt: 2000, error: 'timeout' }),
    );
    for (let i = 0; i < ACTIVITY_LIMIT + 1; i++) {
      state = started(state, { id: `read-${i}` });
      state = apply(
        state,
        recordCallEnd(state, { id: `read-${i}`, status: 'ok', settledAt: 3000 }),
      );
    }
    expect(entryOf(state, 'req-1')).toMatchObject({ status: 'waiting', writeId: 'stable-write' });
    expect(state.failedCalls).toBe(0);
    state = apply(
      state,
      recordCallEnd(state, {
        id: 'req-1',
        status: 'ok',
        settledAt: 4000,
        recovered: true,
        payload: payload(),
      }),
    );
    // The completed entry is now subject to the completed history limit.
    expect(state.activity).toHaveLength(ACTIVITY_LIMIT);
    expect(state.failedCalls).toBe(0);
  });

  it('does not overwrite a recovered success or count a terminal failure twice', () => {
    let state = started(initialRelayState());
    state = apply(
      state,
      recordCallEnd(state, { id: 'req-1', status: 'waiting', settledAt: 2000, error: 'timeout' }),
    );
    state = apply(
      state,
      recordCallEnd(state, { id: 'req-1', status: 'ok', settledAt: 3000, recovered: true }),
    );
    expect(entryOf(state, 'req-1')).not.toHaveProperty('error');
    state = apply(
      state,
      recordCallEnd(state, { id: 'req-1', status: 'waiting', settledAt: 2000, error: 'timeout' }),
    );
    expect(entryOf(state, 'req-1')).toMatchObject({
      status: 'ok',
      recovered: true,
      durationMs: 2000,
    });
    state = started(state, { id: 'bad' });
    const failure = { id: 'bad', status: 'error' as const, settledAt: 4000 };
    state = apply(state, recordCallEnd(state, failure));
    state = apply(state, recordCallEnd(state, failure));
    expect(state.failedCalls).toBe(1);
  });
});
