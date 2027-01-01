import { describe, expect, it, vi } from 'vitest';

import { createCreateStickyHandler } from '../../src/handlers/create-sticky.js';

const fake = () => {
  const remove = vi.fn<() => void>();
  const sticky = {
    id: '1:1',
    type: 'STICKY',
    name: 'Sticky',
    x: 0,
    y: 0,
    isWideWidth: false,
    authorVisible: true,
    text: { characters: '', fontName: { family: 'Inter', style: 'Medium' } },
    remove,
  };
  const page = { id: '0:1', name: 'Page', appendChild: vi.fn<() => void>() };
  const createSticky = vi.fn<() => typeof sticky>(() => sticky);
  const loadFontAsync = vi.fn<() => Promise<void>>(async () => {});
  const figmaCtx = {
    mixed: Symbol('mixed'),
    currentPage: page,
    createSticky,
    loadFontAsync,
    getNodeByIdAsync: async () => null,
  } as unknown as typeof figma;
  return { sticky, remove, createSticky, loadFontAsync, figmaCtx };
};

describe('create_sticky', () => {
  it('creates a note with its words, shape, author switch and place', async () => {
    const { sticky, loadFontAsync, figmaCtx } = fake();
    const handler = createCreateStickyHandler(figmaCtx);
    expect(
      await handler({ text: 'Idea', x: 5, isWideWidth: true, authorVisible: false }),
    ).toMatchObject({ ok: true, nodeId: '1:1', page: { id: '0:1' } });
    expect(sticky).toMatchObject({ x: 5, isWideWidth: true, authorVisible: false });
    expect(sticky.text.characters).toBe('Idea');
    expect(loadFontAsync).toHaveBeenCalledWith({ family: 'Inter', style: 'Medium' });
  });

  it('leaves no note behind when its font cannot load', async () => {
    const { remove, loadFontAsync, figmaCtx } = fake();
    loadFontAsync.mockRejectedValueOnce(new Error('no font'));
    const handler = createCreateStickyHandler(figmaCtx);
    await expect(handler({ text: 'Idea' })).rejects.toThrow('no font');
    expect(remove).toHaveBeenCalled();
  });

  it('removes the note when its parent is missing', async () => {
    const { remove, figmaCtx } = fake();
    const handler = createCreateStickyHandler(figmaCtx);
    await expect(handler({ parentId: '9:9' })).rejects.toThrow(/parent 9:9/);
    expect(remove).toHaveBeenCalled();
  });

  it('says it is FigJam only elsewhere', async () => {
    const handler = createCreateStickyHandler({} as typeof figma);
    await expect(handler({})).rejects.toThrow(/not a FigJam board/);
  });
});
