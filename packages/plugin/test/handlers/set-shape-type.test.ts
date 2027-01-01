import { describe, expect, it } from 'vitest';

import { createSetShapeTypeHandler } from '../../src/handlers/set-shape-type.js';

const figmaWith = (node: unknown) =>
  ({ getNodeByIdAsync: async () => node }) as unknown as typeof figma;

describe('set_shape_type', () => {
  it('changes the outline', async () => {
    const node = { id: '1:1', type: 'SHAPE_WITH_TEXT', shapeType: 'SQUARE' };
    const result = await createSetShapeTypeHandler(figmaWith(node))({
      nodeId: '1:1',
      shapeType: 'DIAMOND',
    });
    expect(result).toEqual({ ok: true, nodeId: '1:1' });
    expect(node.shapeType).toBe('DIAMOND');
  });

  it('says when Figma ignores the type', async () => {
    const node = {
      id: '1:1',
      type: 'SHAPE_WITH_TEXT',
      get shapeType() {
        return 'SQUARE';
      },
      set shapeType(_value: string) {},
    };
    await expect(
      createSetShapeTypeHandler(figmaWith(node))({ nodeId: '1:1', shapeType: 'OR' }),
    ).resolves.toMatchObject({ adjusted: expect.stringContaining('OR') });
  });

  it('refuses a layer that is not a shape with text', async () => {
    const handler = createSetShapeTypeHandler(figmaWith({ id: '1:1', type: 'STICKY' }));
    await expect(handler({ nodeId: '1:1', shapeType: 'OR' })).rejects.toThrow(/not a FigJam shape/);
  });
});
