import type { SandboxToolHandler } from './dispatcher.js';

/** A write the sandbox has started and not finished. */
export interface RunningWrite {
  tool: string;
  writeId?: string;
  /** How long it has been running, in ms. */
  runningMs: number;
}

export interface RunningWrites {
  /** Wrap a write handler so it is listed for as long as it runs, however it ends. */
  track: (tool: string, handler: SandboxToolHandler) => SandboxToolHandler;
  /** The writes running now, oldest first. */
  list: () => RunningWrite[];
}

/**
 * The writes in progress, for ping to report. A caller's timeout abandons the reply, not the write:
 * a `batch` that outlived its budget kept applying ops after the caller had been told it timed out,
 * so a file read in between looked settled and was not. This is what tells the two apart.
 */
export const createRunningWrites = (now: () => number = Date.now): RunningWrites => {
  const running = new Map<symbol, { tool: string; startedAt: number; writeId?: string }>();
  return {
    track: (tool, handler) => async params => {
      const write = Symbol(tool);
      const requestId = (params as { requestId?: unknown } | null)?.requestId;
      running.set(write, {
        tool,
        startedAt: now(),
        ...(typeof requestId === 'string' ? { writeId: requestId } : {}),
      });
      try {
        return await handler(params);
      } finally {
        running.delete(write);
      }
    },
    list: () =>
      [...running.values()].map(({ tool, startedAt, writeId }) => {
        const entry: RunningWrite = { tool, runningMs: now() - startedAt };
        if (writeId !== undefined) entry.writeId = writeId;
        return entry;
      }),
  };
};
