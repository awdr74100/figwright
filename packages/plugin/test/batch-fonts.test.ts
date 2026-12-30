import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBatchFonts } from '../src/batch-fonts.js';
import { createSandboxHandlers } from '../src/handlers/registry.js';

const BOLD = { family: 'Inter', style: 'Bold' };
const REGULAR = { family: 'Inter', style: 'Regular' };

const fontsWith = (load: (font: FontName) => Promise<void> = async () => undefined) => {
  const loadFontAsync = vi.fn<(font: FontName) => Promise<void>>(load);
  return { loadFontAsync, fonts: createBatchFonts({ loadFontAsync }) };
};

describe('createBatchFonts', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('asks Figma once per face while a batch runs', async () => {
    const { loadFontAsync, fonts } = fontsWith();
    await fonts.during(async () => {
      await fonts.loadFontAsync(BOLD);
      await fonts.loadFontAsync({ ...BOLD });
      await fonts.loadFontAsync(REGULAR);
      await fonts.loadFontAsync(BOLD);
    });
    expect(loadFontAsync.mock.calls.map(([font]) => font)).toEqual([BOLD, REGULAR]);
  });

  it('asks every time outside a batch, and again after one', async () => {
    const { loadFontAsync, fonts } = fontsWith();
    await fonts.loadFontAsync(BOLD);
    await fonts.loadFontAsync(BOLD);
    await fonts.during(() => fonts.loadFontAsync(BOLD));
    await fonts.loadFontAsync(BOLD);
    expect(loadFontAsync).toHaveBeenCalledTimes(4);
  });

  it('forgets what a failed batch loaded', async () => {
    const { loadFontAsync, fonts } = fontsWith();
    const failed = fonts.during(async () => {
      await fonts.loadFontAsync(BOLD);
      throw new Error('op failed');
    });
    await expect(failed).rejects.toThrow('op failed');
    await fonts.loadFontAsync(BOLD);
    expect(loadFontAsync).toHaveBeenCalledTimes(2);
  });

  it('keeps the faces while another batch is still running', async () => {
    const { loadFontAsync, fonts } = fontsWith();
    await fonts.during(async () => {
      await fonts.during(() => fonts.loadFontAsync(BOLD));
      await fonts.loadFontAsync(BOLD);
    });
    expect(loadFontAsync).toHaveBeenCalledTimes(1);
  });

  it("passes a failure on and asks again, so a missing font reads as Figma's own error", async () => {
    let missing = true;
    const { loadFontAsync, fonts } = fontsWith(async () => {
      if (missing) throw new Error('The font "Inter Bold" could not be loaded');
    });
    await fonts.during(async () => {
      await expect(fonts.loadFontAsync(BOLD)).rejects.toThrow('could not be loaded');
      missing = false;
      await fonts.loadFontAsync(BOLD);
    });
    expect(loadFontAsync).toHaveBeenCalledTimes(2);
  });

  it('does not wait on a load that never answers', async () => {
    let calls = 0;
    const { fonts } = fontsWith(() => {
      calls += 1;
      return calls === 1 ? new Promise<void>(() => undefined) : Promise.resolve();
    });
    await fonts.during(async () => {
      void fonts.loadFontAsync(BOLD);
      await fonts.loadFontAsync(BOLD);
    });
    expect(calls).toBe(2);
  });

  it('gives Figma the thread between skipped loads once a slice is used up', async () => {
    const { fonts } = fontsWith();
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    await fonts.during(async () => {
      await fonts.loadFontAsync(BOLD);
      let turns = 0;
      const turn = () => {
        turns += 1;
      };
      setTimeout(turn, 0);
      await fonts.loadFontAsync(BOLD);
      expect(turns).toBe(0); // within the slice: no wait
      now += 1000;
      await Promise.all([fonts.loadFontAsync(BOLD), fonts.loadFontAsync(BOLD)]);
      expect(turns).toBe(1);
      // And again when the next slice is used up.
      setTimeout(turn, 0);
      now += 1000;
      await fonts.loadFontAsync(BOLD);
      expect(turns).toBe(2);
    });
  });
});

describe('sandbox handler registry — batch fonts', () => {
  it('loads a face once for a whole batch, and for every call outside one', async () => {
    const loadFontAsync = vi.fn<(font: FontName) => Promise<void>>(async () => undefined);
    const page = { id: '0:1', type: 'PAGE', children: [], flowStartingPoints: [] };
    const handlers = createSandboxHandlers({
      loadFontAsync,
      createTextStyle: () => ({ id: 'S:1', name: '', fontName: BOLD, remove: () => undefined }),
      commitUndo: () => undefined,
      mixed: Symbol('mixed'),
      currentPage: page,
      root: { children: [page] },
    } as unknown as typeof figma);
    const params = { name: 'Title', fontName: BOLD };
    const op = { tool: 'create_text_style', params };

    await handlers.create_text_style!({ ...params, requestId: 'r1' });
    const alone = loadFontAsync.mock.calls.length;
    expect(alone).toBeGreaterThan(0);
    await handlers.batch!({ requestId: 'r2', ops: [op, op, op] });
    expect(loadFontAsync).toHaveBeenCalledTimes(alone + 1);
    await handlers.create_text_style!({ ...params, requestId: 'r3' });
    expect(loadFontAsync).toHaveBeenCalledTimes(alone * 2 + 1);
  });
});
