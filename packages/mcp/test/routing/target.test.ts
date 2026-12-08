import { afterEach, describe, expect, it } from 'vitest';

import type { PluginSessionInfo } from '../../src/routing/sessions.js';
import {
  bindFileTarget,
  clearFileTarget,
  extractTargetScope,
  FileTargetError,
  getFileTarget,
  resolveFileTarget,
  runWithTargetScope,
} from '../../src/routing/target.js';

const session = (id: string, fileName: string | null, pageName = 'Page 1'): PluginSessionInfo => ({
  id,
  fileName,
  pageName,
  lastActivityAt: 1,
  pluginVersion: '0.5.0',
});

const source =
  (...sessions: PluginSessionInfo[]) =>
  async (): Promise<readonly PluginSessionInfo[]> =>
    sessions;

/**
 * ResolveFileTarget takes a free source and a probing one. Here they are the same fixture: these
 * cases are about the resolution ladder, and the split between the two sources is exercised where
 * it matters (dispatch.test.ts asserts the free path costs no dispatch).
 */
const resolveFileTargetWith = (src: ReturnType<typeof source>): Promise<string | undefined> =>
  resolveFileTarget(src, src);

afterEach(() => {
  clearFileTarget();
});

describe('bindFileTarget', () => {
  it('binds by file name, case- and whitespace-insensitively', async () => {
    const { target } = await bindFileTarget(source(session('s-1', 'Design System')), {
      fileName: '  design system ',
    });
    expect(target).toEqual({ sessionId: 's-1', fileName: 'Design System' });
    expect(getFileTarget()).toEqual(target);
  });

  it('binds by session id even when the file has no name yet', async () => {
    // A panel opened while its tab was in the background has sent no $activity, so the server has
    // no name for it — and it is exactly the session a second agent needs to claim.
    const { target } = await bindFileTarget(source(session('s-2', null)), { sessionId: 's-2' });
    expect(target).toEqual({ sessionId: 's-2', fileName: null });
  });

  it('refuses a name two open files answer to, and names the sessions instead', async () => {
    // The case the whole two-handle design exists for: duplicate names are legal in Figma and
    // "x (Copy)" is how users make them. Guessing here would silently pick the wrong file.
    await expect(
      bindFileTarget(source(session('s-1', 'Brand'), session('s-2', 'Brand')), {
        fileName: 'Brand',
      }),
    ).rejects.toThrow(/matches 2 open files/);
    expect(getFileTarget()).toBeNull();
  });

  it('refuses a name nothing is open under, listing what is', async () => {
    await expect(
      bindFileTarget(source(session('s-1', 'Brand')), { fileName: 'Nope' }),
    ).rejects.toThrow(/no connected file named "Nope".*Brand \[s-1]/s);
  });

  it('refuses a session id that is not connected', async () => {
    await expect(
      bindFileTarget(source(session('s-1', 'Brand')), { sessionId: 's-9' }),
    ).rejects.toThrow(/no connected session s-9/);
  });

  it('refuses when nothing is connected at all', async () => {
    await expect(bindFileTarget(source(), { fileName: 'Brand' })).rejects.toThrow(
      /no Figma file is connected/,
    );
  });

  it('refuses with neither handle', async () => {
    await expect(bindFileTarget(source(session('s-1', 'Brand')), {})).rejects.toThrow(
      /needs either fileName or sessionId/,
    );
  });
});

describe('resolveFileTarget', () => {
  it('is undefined when nothing is bound, so routing stays as it was', async () => {
    // The single-agent default. Follow-the-foreground must be untouched by this module existing.
    expect(await resolveFileTargetWith(source(session('s-1', 'Brand')))).toBeUndefined();
  });

  it('returns the bound session while it is still connected', async () => {
    await bindFileTarget(source(session('s-1', 'Brand'), session('s-2', 'Other')), {
      fileName: 'Brand',
    });
    expect(
      await resolveFileTargetWith(source(session('s-1', 'Brand'), session('s-2', 'Other'))),
    ).toBe('s-1');
  });

  it('adopts the new session when the panel was reopened under the same name', async () => {
    await bindFileTarget(source(session('s-1', 'Brand')), { fileName: 'Brand' });
    // Same file, new panel: the plugin generates a fresh session id, so the id alone would break.
    expect(await resolveFileTargetWith(source(session('s-9', 'Brand')))).toBe('s-9');
    expect(getFileTarget()).toEqual({ sessionId: 's-9', fileName: 'Brand' });
  });

  it('throws rather than falling back when the bound file is gone', async () => {
    await bindFileTarget(source(session('s-1', 'Brand')), { fileName: 'Brand' });
    // The whole point: another file is connected and is NOT an acceptable substitute.
    await expect(resolveFileTargetWith(source(session('s-2', 'Other')))).rejects.toThrow(
      /"Brand" is no longer connected.*Other \[s-2]/s,
    );
    await expect(resolveFileTargetWith(source(session('s-2', 'Other')))).rejects.toBeInstanceOf(
      FileTargetError,
    );
  });

  it('throws when a reopened panel is no longer identifiable by name', async () => {
    await bindFileTarget(source(session('s-1', 'Brand')), { fileName: 'Brand' });
    await expect(
      resolveFileTargetWith(source(session('s-2', 'Brand'), session('s-3', 'Brand'))),
    ).rejects.toThrow(/matches 2 open files/);
  });

  it('throws when a bound-by-id session vanishes with no name to recover by', async () => {
    await bindFileTarget(source(session('s-2', null)), { sessionId: 's-2' });
    await expect(resolveFileTargetWith(source(session('s-1', 'Brand')))).rejects.toThrow(
      /never reported a file name/,
    );
  });

  // Recovery reads the claim, waits on the plugins, then writes. A use_file that lands during that
  // wait is the newer decision, so the claim is read again after the wait, never carried across it.
  describe.each([
    ['for a caller that names no conversation', (fn: () => Promise<void>) => fn()],
    [
      'inside a conversation',
      // The file's afterEach clears only the per-process claim, so this one cleans up its own.
      (fn: () => Promise<void>) =>
        runWithTargetScope('conv-a', async () => {
          try {
            await fn();
          } finally {
            clearFileTarget();
          }
        }),
    ],
  ])('when use_file runs while a recovery waits, %s', (_label, within) => {
    const reopened = [session('s-3', 'Brand'), session('s-2', 'Other')];

    it('keeps the newer claim instead of restoring the stale one', () =>
      within(async () => {
        await bindFileTarget(source(session('s-1', 'Brand')), { fileName: 'Brand' });
        const claimingMidway = async (): Promise<readonly PluginSessionInfo[]> => {
          await bindFileTarget(source(...reopened), { fileName: 'Other' });
          return reopened;
        };
        expect(await resolveFileTarget(source(...reopened), claimingMidway)).toBe('s-2');
        expect(getFileTarget()).toEqual({ sessionId: 's-2', fileName: 'Other' });
      }));

    it('honours a release instead of restoring the released claim', () =>
      within(async () => {
        await bindFileTarget(source(session('s-1', 'Brand')), { fileName: 'Brand' });
        const releasingMidway = async (): Promise<readonly PluginSessionInfo[]> => {
          clearFileTarget();
          return reopened;
        };
        expect(await resolveFileTarget(source(...reopened), releasingMidway)).toBeUndefined();
        expect(getFileTarget()).toBeNull();
      }));
  });
});

describe('extractTargetScope', () => {
  const ROOT = 'antigravity.google/root_conversation_id';
  const CONVERSATION = 'antigravity.google/conversation_id';

  it('scopes by the root conversation id, trimmed', () => {
    expect(extractTargetScope({ mcpReq: { _meta: { [ROOT]: '  conv-123  ' } } })).toBe('conv-123');
  });

  it('gives a subagent its parent conversation scope, not its own conversation id', () => {
    const parent = { mcpReq: { _meta: { [CONVERSATION]: 'conv-1', [ROOT]: 'conv-1' } } };
    const subagent = { mcpReq: { _meta: { [CONVERSATION]: 'conv-1-sub', [ROOT]: 'conv-1' } } };
    expect(extractTargetScope(subagent)).toBe(extractTargetScope(parent));
  });

  it('never scopes by the conversation id alone, so a host without a root id keeps the per-process claim', () => {
    // A subagent's conversation id differs from its parent's; scoping by it would strip the claim.
    expect(extractTargetScope({ mcpReq: { _meta: { [CONVERSATION]: 'conv-1' } } })).toBeUndefined();
  });

  it('returns undefined for a missing, blank or non-string root id', () => {
    expect(extractTargetScope(undefined)).toBeUndefined();
    expect(extractTargetScope({ mcpReq: {} })).toBeUndefined();
    expect(extractTargetScope({ mcpReq: { _meta: { [ROOT]: '   ' } } })).toBeUndefined();
    expect(extractTargetScope({ mcpReq: { _meta: { [ROOT]: 42 } } })).toBeUndefined();
  });
});

describe('runWithTargetScope', () => {
  it('isolates concurrent async conversations without cross-talk', async () => {
    const delayed =
      (delayMs: number, ...sessions: PluginSessionInfo[]) =>
      async (): Promise<readonly PluginSessionInfo[]> => {
        await new Promise(resolve => setTimeout(resolve, delayMs));
        return sessions;
      };

    const all = [session('s-1', 'Alpha'), session('s-2', 'Beta')];

    const [boundA, boundB] = await Promise.all([
      runWithTargetScope('conv-a', async () => {
        await bindFileTarget(delayed(25, ...all), { fileName: 'Alpha' });
        const resolved = await resolveFileTarget(delayed(10, ...all), delayed(10, ...all));
        return { target: getFileTarget(), resolved };
      }),
      runWithTargetScope('conv-b', async () => {
        await bindFileTarget(delayed(5, ...all), { fileName: 'Beta' });
        const resolved = await resolveFileTarget(delayed(15, ...all), delayed(15, ...all));
        return { target: getFileTarget(), resolved };
      }),
    ]);

    expect(boundA.target).toEqual({ sessionId: 's-1', fileName: 'Alpha' });
    expect(boundA.resolved).toBe('s-1');
    expect(boundB.target).toEqual({ sessionId: 's-2', fileName: 'Beta' });
    expect(boundB.resolved).toBe('s-2');
    // Unscoped default caller must stay untouched by scoped runs.
    expect(getFileTarget()).toBeNull();

    await runWithTargetScope('conv-a', () => {
      clearFileTarget();
      expect(getFileTarget()).toBeNull();
    });
    await runWithTargetScope('conv-b', () => {
      expect(getFileTarget()).toEqual({ sessionId: 's-2', fileName: 'Beta' });
      clearFileTarget();
    });
  });

  it('falls back to the shared default scope when scope is undefined or blank', async () => {
    await runWithTargetScope(undefined, () =>
      bindFileTarget(source(session('s-1', 'Alpha')), { fileName: 'Alpha' }),
    );
    expect(getFileTarget()).toEqual({ sessionId: 's-1', fileName: 'Alpha' });
    await runWithTargetScope('   ', () => {
      expect(getFileTarget()).toEqual({ sessionId: 's-1', fileName: 'Alpha' });
    });
  });

  it('runs a call that names no conversation as none, even when dispatched from inside one', async () => {
    await bindFileTarget(source(session('s-1', 'Alpha')), { fileName: 'Alpha' });
    await runWithTargetScope('conv-a', async () => {
      await bindFileTarget(source(session('s-2', 'Beta')), { fileName: 'Beta' });
      expect(runWithTargetScope(undefined, () => getFileTarget())).toEqual({
        sessionId: 's-1',
        fileName: 'Alpha',
      });
      clearFileTarget();
    });
  });

  it('keeps the per-process claim out of reach of any conversation id', async () => {
    await bindFileTarget(source(session('s-1', 'Alpha')), { fileName: 'Alpha' });
    // Whatever a host sends — including what a reserved key for the default would have been.
    for (const id of ['__default__', 'default', 'undefined', 'null']) {
      await runWithTargetScope(id, async () => {
        expect(getFileTarget()).toBeNull();
        await bindFileTarget(source(session('s-2', 'Beta')), { fileName: 'Beta' });
        clearFileTarget();
      });
    }
    expect(getFileTarget()).toEqual({ sessionId: 's-1', fileName: 'Alpha' });
  });

  it('evicts the least-recently-used non-default scopes beyond 512 while preserving active and default', async () => {
    await bindFileTarget(source(session('s-default', 'Default')), { fileName: 'Default' });

    const s1 = source(session('s-scope', 'Scoped'));
    for (let i = 0; i < 513; i += 1) {
      await runWithTargetScope(`evict-test-${i}`, async () => {
        await bindFileTarget(s1, { sessionId: 's-scope' });
      });
      // Touch evict-test-0 partway through so evict-test-1 becomes the true LRU entry.
      if (i === 10) {
        runWithTargetScope('evict-test-0', () => getFileTarget());
      }
    }

    expect(getFileTarget()).toEqual({ sessionId: 's-default', fileName: 'Default' });
    runWithTargetScope('evict-test-0', () => {
      expect(getFileTarget()).toEqual({ sessionId: 's-scope', fileName: 'Scoped' });
    });
    runWithTargetScope('evict-test-1', () => {
      expect(getFileTarget()).toBeNull();
    });

    for (let i = 0; i < 513; i += 1) {
      runWithTargetScope(`evict-test-${i}`, () => clearFileTarget());
    }
  });
});
