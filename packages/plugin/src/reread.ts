/**
 * A long read hands the thread back to Figma between slices (cooperative.ts), so the file can be
 * edited under it, and a layer that is gone by the time it is read throws "The node with id … does
 * not exist" — one deletion failed the whole read (measured, 12 of 12 on a 4,000-layer page).
 *
 * Leaving the layer out would be right for a deletion only. Ungrouping removes the group but keeps
 * what was in it, and swapping an instance's component replaces its sublayers, so a read that
 * skipped what it could not find would answer without layers that are still there. Reading again
 * from the start gives the file as it now is.
 */
export class LayersChangedError extends Error {
  constructor() {
    super(
      `layers were deleted, ungrouped or swapped while they were being read, ${ATTEMPTS} times in a ` +
        'row. Nothing is wrong with the call: make it again once those edits are done',
    );
    this.name = 'LayersChangedError';
  }
}

const ATTEMPTS = 3;

/** `error` as raised by reading `node`: a {@link LayersChangedError} when the node is gone. */
export const readErrorOf = (node: SceneNode, error: unknown): unknown =>
  node.removed ? new LayersChangedError() : error;

/**
 * Run `read`, and again from the start when layers went missing under it. `read` is told when no
 * attempt is left after this one, for a step that can still answer without the missing layer.
 */
export const rereadIfChanged = async <T>(read: (last: boolean) => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop -- each attempt starts once the last one failed
      return await read(attempt === ATTEMPTS);
    } catch (error) {
      if (!(error instanceof LayersChangedError) || attempt === ATTEMPTS) throw error;
    }
  }
};
