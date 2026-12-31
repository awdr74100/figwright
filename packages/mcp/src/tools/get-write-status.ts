import { z } from 'zod';

import type { ToolSpec } from './spec.js';

export const getWriteStatusTool: ToolSpec = {
  name: 'get_write_status',
  description:
    'Recover a write after a timeout without repeating it. On the SAME file (use_file when needed), ' +
    'pass the writeId from the timeout or ping.runningWrites. Returns running, succeeded, failed, ' +
    'or unknown. Set includeResult: true to retrieve the original result, including created node ' +
    'IDs and batch outcomes. Completed records last 60 seconds in the current plugin session; ' +
    'failures are also capped at 256 records. Unknown is NOT proof that nothing was applied ' +
    '(wrong file, expired record, or plugin restart). Failed writes may have partial effects. ' +
    'Read affected nodes before deciding whether to retry. Never repeats or cancels a write. ' +
    'Older plugins return METHOD_NOT_FOUND: use ping.runningWrites, then read the file.',
  inputSchema: z.object({
    writeId: z.string().min(1).describe('The requestId identifying the original write.'),
    includeResult: z
      .boolean()
      .optional()
      .describe('Include the original successful result; default false.'),
  }),
  kind: 'read',
};
