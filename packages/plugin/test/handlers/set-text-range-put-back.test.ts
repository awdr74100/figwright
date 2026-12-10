import { beforeEach, describe, expect, it, vi } from 'vitest';

// The text snapshot and its restore are batch's, tested there; this checks how set_text_range uses
// them — when it snapshots, when it puts back, and what its error then says.
const snapshot = { characters: 'abcdefghij' };
const captureText = vi.fn<(...a: unknown[]) => Promise<unknown>>(async () => snapshot);
const restoreText = vi.fn<(...a: unknown[]) => Promise<string | undefined>>(async () => undefined);
vi.mock('../../src/handlers/batch-snapshot.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  captureText: async (...a: unknown[]) => captureText(...a),
  restoreText: async (...a: unknown[]) => restoreText(...a),
}));

const { createSetTextRangeHandler } = await import('../../src/handlers/set-text-range.js');

const makeText = () => ({
  id: 'T:1',
  type: 'TEXT',
  characters: 'abcdefghij',
  fontName: { family: 'Inter', style: 'Regular' },
  getRangeAllFontNames: () => [{ family: 'Inter', style: 'Regular' }],
  setRangeFontSize: vi.fn<(...a: unknown[]) => void>(),
  setRangeTextStyleIdAsync: vi.fn<(...a: unknown[]) => Promise<void>>(async () => {
    throw new Error('Cannot set style successfully: Cannot find style');
  }),
});
const figmaFor = (text: ReturnType<typeof makeText>): typeof figma =>
  ({
    getNodeByIdAsync: async () => text,
    loadFontAsync: async () => {},
    variables: { getVariableByIdAsync: async () => null },
  }) as unknown as typeof figma;
// A first range Figma takes, then one it refuses (measured on main: the first stayed applied).
const refusedPartWay = {
  nodeId: 'T:1',
  ranges: [
    { start: 0, end: 3, fontSize: 20 },
    { start: 3, end: 6, textStyleId: 'S:missing,1:1' },
  ],
};

describe('set_text_range, refused part-way', () => {
  beforeEach(() => {
    captureText.mockClear();
    restoreText.mockClear();
  });

  it('puts the text back from its snapshot and rethrows the same error', async () => {
    const text = makeText();
    await expect(createSetTextRangeHandler(figmaFor(text))(refusedPartWay)).rejects.toThrow(
      /^Cannot set style successfully: Cannot find style$/,
    );
    expect(text.setRangeFontSize).toHaveBeenCalledWith(0, 3, 20);
    expect(restoreText).toHaveBeenCalledWith(expect.anything(), text, snapshot);
  });

  it('snapshots but never puts back a call that lands', async () => {
    const text = makeText();
    await createSetTextRangeHandler(figmaFor(text))({
      nodeId: 'T:1',
      ranges: [{ start: 0, end: 3, fontSize: 20 }],
    });
    expect(captureText).toHaveBeenCalledOnce();
    expect(restoreText).not.toHaveBeenCalled();
  });

  it('says which run it could not restore', async () => {
    restoreText.mockResolvedValueOnce('run 3–6 could not be restored');
    await expect(createSetTextRangeHandler(figmaFor(makeText()))(refusedPartWay)).rejects.toThrow(
      'Cannot find style — the text was put back, except: run 3–6 could not be restored',
    );
  });

  it('fails as before, without a put-back, when the snapshot cannot be taken', async () => {
    captureText.mockRejectedValueOnce(new Error('unreadable'));
    await expect(createSetTextRangeHandler(figmaFor(makeText()))(refusedPartWay)).rejects.toThrow(
      /^Cannot set style successfully: Cannot find style$/,
    );
    expect(restoreText).not.toHaveBeenCalled();
  });
});
