import type { SandboxToolHandler } from '../dispatcher.js';
import type { RunningWrite } from '../running-writes.js';

export const createPingHandler =
  (figmaCtx: typeof figma, runningWrites: () => RunningWrite[]): SandboxToolHandler =>
  () => ({
    apiVersion: figmaCtx.apiVersion,
    editorType: figmaCtx.editorType,
    currentPageId: figmaCtx.currentPage.id,
    currentPageName: figmaCtx.currentPage.name,
    fileKey: figmaCtx.fileKey ?? null,
    // Which file the writes below are running in: with several open, a ping can reach another one.
    fileName: figmaCtx.root.name,
    // Always there, empty included, so its absence means a plugin too old to say.
    runningWrites: runningWrites(),
    ts: Date.now(),
  });
