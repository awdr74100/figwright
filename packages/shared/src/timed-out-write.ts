/**
 * Whether a tool call writes. The server gives every write a requestId, for the plugin to dedupe
 * retries by, and gives reads none — so the call itself says, with no list of tools to keep.
 */
export const isWriteCall = (params: unknown): boolean =>
  typeof (params as { requestId?: unknown } | null | undefined)?.requestId === 'string';

/**
 * What a caller has to know when a write times out. Nothing cancels the write, so "timeout" alone
 * reads as "it failed": an agent then does it again, and the file ends up with both. Shared by the
 * two timers that can report it, the plugin's and the relay's. A write can also never finish (a
 * library fetch that never answers), so waiting needs an end as well.
 */
export const TIMED_OUT_WRITE_NOTE =
  'The write was not cancelled: it may still be running, and may finish after this error. Do not ' +
  'repeat it or fill in what looks missing yet — call ping, on this same file, until ' +
  'plugin.runningWrites no longer lists it, then read the file to see what it left. If it stays ' +
  'listed for minutes while the file no longer changes, it is stuck: ask the user to close the ' +
  'Figwright plugin in Figma and open it again, which ends it and keeps what it had applied.';

/** The stable id survives transport retries; a status query is a read, never a replay. */
export const timedOutWriteNote = (params: unknown): string => {
  const requestId = (params as { requestId?: unknown } | null)?.requestId;
  return typeof requestId === 'string'
    ? `The write was not cancelled. Recover its outcome on this same file with get_write_status(${JSON.stringify({ writeId: requestId, includeResult: true })}). ` +
        'While running, wait and query again; do not repeat the write. A failed write may have partial effects. ' +
        'Completed records last 60 seconds in this plugin session. Unknown does not mean nothing was applied: read the affected nodes. ' +
        'If the plugin does not support get_write_status, use ping.runningWrites then read the file. ' +
        'If it stays running for minutes without progress, closing and reopening the plugin ends it and keeps changes already applied.'
    : TIMED_OUT_WRITE_NOTE;
};
