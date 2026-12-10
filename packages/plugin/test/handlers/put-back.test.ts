import { describe, expect, it, vi } from 'vitest';

import { putBackOnFailure } from '../../src/handlers/put-back.js';

describe('putBackOnFailure', () => {
  it('runs the writes and never the put-back when they land', async () => {
    const putBack = vi.fn<() => undefined>();
    await putBackOnFailure(() => {}, putBack, 'node');
    expect(putBack).not.toHaveBeenCalled();
  });

  it('puts back and rethrows the very same error', async () => {
    const refusal = new Error('in set_x: refused');
    const putBack = vi.fn<() => undefined>();
    await expect(
      putBackOnFailure(
        () => {
          throw refusal;
        },
        putBack,
        'node',
      ),
    ).rejects.toBe(refusal);
    expect(putBack).toHaveBeenCalledOnce();
  });

  it('rethrows as it always did when there is no snapshot to put back', async () => {
    const refusal = new Error('refused');
    await expect(
      putBackOnFailure(
        () => {
          throw refusal;
        },
        null,
        'node',
      ),
    ).rejects.toBe(refusal);
  });

  it('says what the put-back could not check, after the error', async () => {
    const refusal = new Error('refused');
    const failure = putBackOnFailure(
      () => {
        throw refusal;
      },
      async () => 'gridRowSizes of grid 1:1 not checked',
      'frame',
    );
    await expect(failure).rejects.toThrow(
      'refused — the frame was put back, except: gridRowSizes of grid 1:1 not checked',
    );
    await expect(failure).rejects.toHaveProperty('cause', refusal);
  });

  it('says the put-back failed, and keeps the error as the cause', async () => {
    const refusal = new Error('refused');
    const failure = putBackOnFailure(
      () => {
        throw refusal;
      },
      () => {
        throw new Error('gone');
      },
      'text',
    );
    await expect(failure).rejects.toThrow('refused — and the text could not be put back: gone');
    await expect(failure).rejects.toHaveProperty('cause', refusal);
  });
});
