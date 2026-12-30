import type { ListFilesResult } from '@figwright/shared';
import { afterEach, describe, expect, it } from 'vitest';

import type { PluginSessionInfo } from '../../src/routing/sessions.js';
import { clearFileTarget, getFileTarget, setFileTarget } from '../../src/routing/target.js';
import { handleListFiles, type SessionDispatch } from '../../src/tools/list-files.js';

const session = (
  id: string,
  fileName: string | null,
  pageName: string | null = 'Page 1',
): PluginSessionInfo => ({ id, fileName, pageName, lastActivityAt: 1, pluginVersion: '0.5.0' });

/** Answers each session with the file name it is keyed by; anything not listed throws. */
const replying =
  (byId: Record<string, string>): SessionDispatch =>
  async (sessionId): Promise<ListFilesResult> => {
    const fileName = byId[sessionId];
    if (fileName === undefined) throw new Error(`plugin request timeout (session=${sessionId})`);
    return { files: [{ fileKey: null, fileName, currentPage: { id: 'p1', name: 'Page 1' } }] };
  };

afterEach(() => {
  clearFileTarget();
});

describe('handleListFiles', () => {
  it('asks every connected session, marking the routed one', async () => {
    // Sessions arrive newest-activity-first, so the head is where an unbound call would land.
    const { files } = await handleListFiles(
      [session('s-1', 'Brand'), session('s-2', 'Marketing')],
      replying({ 's-1': 'Brand', 's-2': 'Marketing' }),
    );
    expect(files.map(f => [f.sessionId, f.fileName, f.routed, f.bound])).toEqual([
      ['s-1', 'Brand', true, false],
      ['s-2', 'Marketing', false, false],
    ]);
  });

  it('marks the claimed file', async () => {
    setFileTarget({ sessionId: 's-2', fileName: 'Marketing' });
    const { files } = await handleListFiles(
      [session('s-1', 'Brand'), session('s-2', 'Marketing')],
      replying({ 's-1': 'Brand', 's-2': 'Marketing' }),
    );
    // Claimed and routed are different facts, and the whole feature is the case where they differ.
    expect(files.map(f => [f.sessionId, f.routed, f.bound])).toEqual([
      ['s-1', true, false],
      ['s-2', false, true],
    ]);
  });

  it('still marks the claimed file after its panel was reopened under a new session', async () => {
    const claim = { sessionId: 's-old', fileName: 'Marketing' };
    setFileTarget(claim);
    const { files } = await handleListFiles(
      // A session that just connected has not told the server its file name yet.
      [session('s-new', null), session('s-1', 'Brand')],
      replying({ 's-new': 'Marketing', 's-1': 'Brand' }),
    );
    expect(files.map(f => [f.sessionId, f.bound])).toEqual([
      ['s-new', true],
      ['s-1', false],
    ]);
    // Listing is a read: adopting the new session stays with the next call that needs it.
    expect(getFileTarget()).toEqual(claim);
  });

  it('marks the claimed session itself while it is connected, whatever the names say', async () => {
    // Two copies of one file: the name fits both, and the claim is still exactly one of them.
    setFileTarget({ sessionId: 's-1', fileName: 'Brand' });
    const twins = await handleListFiles(
      [session('s-2', 'Brand'), session('s-1', 'Brand')],
      replying({ 's-1': 'Brand', 's-2': 'Brand' }),
    );
    expect(twins.files.map(f => [f.sessionId, f.bound])).toEqual([
      ['s-2', false],
      ['s-1', true],
    ]);

    // The claimed file was renamed, and another open file now has its old name.
    const renamed = await handleListFiles(
      [session('s-2', 'Brand'), session('s-1', 'Brand v2')],
      replying({ 's-1': 'Brand v2', 's-2': 'Brand' }),
    );
    expect(renamed.files.map(f => [f.sessionId, f.bound])).toEqual([
      ['s-2', false],
      ['s-1', true],
    ]);
  });

  it('marks nothing when the claimed session is gone and its name cannot pick one', async () => {
    setFileTarget({ sessionId: 's-old', fileName: 'Brand' });
    const twice = await handleListFiles(
      [session('s-1', 'Brand'), session('s-2', 'Brand')],
      replying({ 's-1': 'Brand', 's-2': 'Brand' }),
    );
    expect(twice.files.map(f => f.bound)).toEqual([false, false]);

    const closed = await handleListFiles(
      [session('s-3', 'Marketing')],
      replying({ 's-3': 'Marketing' }),
    );
    expect(closed.files.map(f => f.bound)).toEqual([false]);

    setFileTarget({ sessionId: 's-old', fileName: null });
    const unnamed = await handleListFiles([session('s-1', 'Brand')], replying({ 's-1': 'Brand' }));
    expect(unnamed.files.map(f => f.bound)).toEqual([false]);
  });

  it('fills in a name the server never learned by asking the plugin', async () => {
    // A panel opened in a background tab has emitted no $activity, so the relay's cached name is
    // null — and that is precisely the session a second agent is looking for.
    const { files } = await handleListFiles(
      [session('s-2', null, null)],
      replying({ 's-2': 'Hidden' }),
    );
    expect(files[0]?.fileName).toBe('Hidden');
    expect(files[0]?.error).toBeUndefined();
  });

  it('flags duplicate names, ignoring case', async () => {
    const { files } = await handleListFiles(
      [session('s-1', 'Brand'), session('s-2', 'brand'), session('s-3', 'Other')],
      replying({ 's-1': 'Brand', 's-2': 'brand', 's-3': 'Other' }),
    );
    expect(files.map(f => f.duplicateName)).toEqual([true, true, undefined]);
  });

  it('keeps listing the other files when one plugin does not answer', async () => {
    // One wedged panel must not hide the file the agent is trying to find.
    const { files } = await handleListFiles(
      [session('s-1', 'Brand'), session('s-2', 'Marketing')],
      replying({ 's-1': 'Brand' }),
    );
    expect(files[0]).toMatchObject({ fileName: 'Brand' });
    // Falls back to what the relay last heard, and says why it is second-hand.
    expect(files[1]).toMatchObject({ fileName: 'Marketing' });
    expect(files[1]?.error).toMatch(/timeout/);
  });

  it('is an empty list when no plugin is connected', async () => {
    expect(await handleListFiles([], replying({}))).toEqual({ files: [] });
  });
});
