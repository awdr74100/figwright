import { TimeSlice } from './cooperative.js';

export interface BatchFonts {
  /** Figma's `loadFontAsync`, not asked again for a face a running batch has already loaded. */
  loadFontAsync: (font: FontName) => Promise<void>;
  /** Run a batch; the faces it loads are remembered until no batch is running. */
  during: <T>(run: () => Promise<T>) => Promise<T>;
}

/**
 * Figma takes about 40 ms to answer `loadFontAsync` even for a face that is already loaded, and
 * every text op waits for it: 300 set_text ops in one batch spent 10–13 s of their 11–17 s there
 * (measured). So while a batch runs, a face it has loaded is not asked for again.
 *
 * Only for that long, and only once Figma has said yes: a face that failed is asked for again, and
 * one still loading is not waited on by anyone else, so a load that never answers holds back only
 * the op that asked.
 *
 * Waiting for the font also gave Figma the thread between ops. A skipped load gives it back when
 * the slice is used up, so a long batch does not freeze the editor instead.
 */
export const createBatchFonts = (figmaApi: Pick<PluginAPI, 'loadFontAsync'>): BatchFonts => {
  const loaded = new Set<string>();
  let running = 0;
  let slice = new TimeSlice();
  let pause: Promise<void> | undefined;

  const givePause = async (): Promise<void> => {
    if (pause === undefined && !slice.due()) return;
    // Loads skipped together share one pause.
    pause ??= slice.yield().finally(() => {
      pause = undefined;
    });
    await pause;
  };

  return {
    loadFontAsync: async font => {
      const face = JSON.stringify(font);
      if (loaded.has(face)) return givePause();
      await figmaApi.loadFontAsync(font);
      if (running > 0) loaded.add(face);
    },
    during: async run => {
      if (running === 0) slice = new TimeSlice();
      running += 1;
      try {
        return await run();
      } finally {
        running -= 1;
        if (running === 0) loaded.clear();
      }
    },
  };
};
