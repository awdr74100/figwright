import { describe, expect, it, vi } from 'vitest';

import { createCreateShapeWithTextHandler } from '../../src/handlers/create-shape-with-text.js';

const fake = () => {
  const remove = vi.fn<() => void>();
  const shape = {
    id: '1:1',
    type: 'SHAPE_WITH_TEXT',
    name: 'Shape',
    width: 176,
    height: 176,
    x: 0,
    y: 0,
    shapeType: 'SQUARE',
    text: { characters: '' },
    resize(w: number, h: number) {
      Object.assign(this, { width: w, height: h });
    },
    remove,
  };
  const page = { id: '0:1', name: 'Page', appendChild: vi.fn<() => void>() };
  const createShapeWithText = vi.fn<() => typeof shape>(() => shape);
  const figmaCtx = {
    currentPage: page,
    createShapeWithText,
    loadFontAsync: vi.fn<() => Promise<void>>(async () => {}),
    getNodeByIdAsync: async () => null,
  } as unknown as typeof figma;
  return { shape, remove, createShapeWithText, figmaCtx };
};

describe('create_shape_with_text', () => {
  it('creates the asked shape with its words, size and place', async () => {
    const { shape, figmaCtx } = fake();
    const handler = createCreateShapeWithTextHandler(figmaCtx);
    expect(await handler({ shapeType: 'DIAMOND', text: 'OK?', x: 5, width: 300 })).toMatchObject({
      ok: true,
      nodeId: '1:1',
      page: { id: '0:1' },
    });
    expect(shape).toMatchObject({ shapeType: 'DIAMOND', x: 5, width: 300, height: 176 });
    expect(shape.text.characters).toBe('OK?');
  });

  it('refuses a bad size before creating anything', async () => {
    const { createShapeWithText, figmaCtx } = fake();
    const handler = createCreateShapeWithTextHandler(figmaCtx);
    await expect(handler({ shapeType: 'SQUARE', width: -1 })).rejects.toThrow(/width/);
    expect(createShapeWithText).not.toHaveBeenCalled();
  });

  it('removes the shape when its parent is missing', async () => {
    const { remove, figmaCtx } = fake();
    const handler = createCreateShapeWithTextHandler(figmaCtx);
    await expect(handler({ shapeType: 'SQUARE', parentId: '9:9' })).rejects.toThrow(/parent 9:9/);
    expect(remove).toHaveBeenCalled();
  });

  it('says it is FigJam only elsewhere', async () => {
    const handler = createCreateShapeWithTextHandler({} as typeof figma);
    await expect(handler({ shapeType: 'SQUARE' })).rejects.toThrow(/not a FigJam board/);
  });
});
