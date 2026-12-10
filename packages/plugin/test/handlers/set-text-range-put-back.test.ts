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

const { createSetTextRangeHandler, paragraphsOf } =
  await import('../../src/handlers/set-text-range.js');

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

  it('snapshots only the paragraphs its ranges touch', async () => {
    const text = { ...makeText(), characters: 'abc\ndef\nghi\n' };
    await createSetTextRangeHandler(figmaFor(text))({
      nodeId: 'T:1',
      ranges: [{ start: 5, end: 6, fontSize: 20 }],
    });
    expect(captureText).toHaveBeenCalledWith(expect.anything(), text, [{ start: 4, end: 8 }]);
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

describe('paragraphsOf', () => {
  const T = 'ab\ncd\nef';
  const of = (text: string, ...ranges: [number, number][]) =>
    paragraphsOf(
      text,
      ranges.map(([start, end]) => ({ start, end })),
    ).map(s => [s.start, s.end]);

  it('widens a range to its paragraph, "\\n" included', () => {
    expect(of(T, [4, 5])).toEqual([[3, 6]]);
  });

  it('ends at the text’s end for a last paragraph without a break', () => {
    expect(of(T, [7, 8])).toEqual([[6, 8]]);
  });

  it('starts at 0 for the first paragraph, even when the text opens with a break', () => {
    expect(of(T, [0, 1])).toEqual([[0, 3]]);
    // lastIndexOf clamps -1 to 0 and would find this "\n" — widening to [1, …) and missing it.
    expect(of('\nab\ncd', [0, 1])).toEqual([[0, 4]]);
  });

  it('takes in the next paragraph when a range ends on a break (measured: Figma restyles it)', () => {
    expect(of(T, [1, 3])).toEqual([[0, 6]]);
    expect(of(T, [2, 3])).toEqual([[0, 6]]);
  });

  it('does not reach back from a range that starts a paragraph', () => {
    expect(of(T, [3, 4])).toEqual([[3, 6]]);
  });

  it('covers an empty paragraph and the one a range on it reaches', () => {
    expect(of('ab\n\ncd', [3, 4])).toEqual([[3, 6]]);
  });

  it('takes in what follows a span that would end on an empty paragraph', () => {
    // Restoring an empty paragraph reaches the next one (measured), which then has to be recorded.
    expect(of('ab\n\ncd', [0, 3])).toEqual([[0, 6]]);
    expect(of('ab\n\n\ncd\nef', [0, 3])).toEqual([[0, 8]]);
    expect(of('ab\n\n', [0, 3])).toEqual([[0, 4]]);
  });

  it('stops at the first paragraph after the span that has characters of its own', () => {
    expect(of('ab\n\ncd\nef', [0, 3])).toEqual([[0, 7]]);
  });

  it('merges overlapping and touching spans, in order, and keeps apart ones that are not', () => {
    expect(of(T, [7, 8], [0, 1])).toEqual([
      [0, 3],
      [6, 8],
    ]);
    expect(of(T, [0, 1], [4, 5])).toEqual([[0, 6]]);
    expect(of(T, [0, 1], [1, 2])).toEqual([[0, 3]]);
    // A span inside an earlier, longer one keeps the longer one's end.
    expect(of(T, [0, 7], [4, 5])).toEqual([[0, 8]]);
  });

  it('is the whole text for a text with no breaks', () => {
    expect(of('abcdef', [2, 3])).toEqual([[0, 6]]);
  });
});
