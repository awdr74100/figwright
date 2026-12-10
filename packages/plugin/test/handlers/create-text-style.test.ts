import type { StyleResult } from '@figwright/shared';
import { describe, expect, it, vi } from 'vitest';

import { createCreateTextStyleHandler } from '../../src/handlers/create-text-style.js';

/**
 * `missingFont` makes loadFontAsync reject for that family, the way Figma does for a font the user
 * has not installed — the one failure in this handler that caller input can cause.
 */
const fakeFigma = (
  { missingFont }: { missingFont?: string } = {},
  variables: Record<string, unknown> = {},
): {
  figma: typeof figma;
  loaded: FontName[];
  style: Record<string, unknown>;
  createTextStyle: ReturnType<typeof vi.fn<() => Record<string, unknown>>>;
  bound: [string, unknown][];
  removed: () => number;
} => {
  const loaded: FontName[] = [];
  const bound: [string, unknown][] = [];
  let removed = 0;
  const style: Record<string, unknown> = {
    id: 'S:0',
    name: '',
    setBoundVariable: (field: string, variable: unknown) => bound.push([field, variable]),
    remove: () => {
      removed += 1;
    },
  };
  const createTextStyle = vi.fn<() => Record<string, unknown>>(() => style);
  const figmaCtx = {
    createTextStyle,
    variables: { getVariableByIdAsync: async (id: string) => variables[id] ?? null },
    loadFontAsync: vi.fn<(fn: FontName) => Promise<void>>(async (fn: FontName) => {
      if (fn.family === missingFont) throw new Error(`Cannot find font ${fn.family}`);
      loaded.push(fn);
    }),
  } as unknown as typeof figma;
  return { figma: figmaCtx, loaded, style, createTextStyle, bound, removed: () => removed };
};

/** A style whose link setter stores something other than what it was sent, as Figma might. */
const normalizingLinks = (target: Record<string, unknown>): void => {
  let stored: { uri: string }[] = [];
  Object.defineProperty(target, 'documentationLinks', {
    enumerable: true,
    get: () => stored,
    set: (v: { uri: string }[]) => {
      stored = v.map(l => ({ uri: l.uri.toLowerCase() }));
    },
  });
};

describe('create_text_style handler', () => {
  it('creates a text style, loading the font before assigning it', async () => {
    const { figma: f, loaded, style } = fakeFigma();
    const handler = createCreateTextStyleHandler(f);
    const result = (await handler({
      name: 'Heading/H1',
      fontName: { family: 'Inter', style: 'Bold' },
      fontSize: 32,
      lineHeight: { unit: 'PERCENT', value: 120 },
      letterSpacing: { unit: 'PIXELS', value: 0 },
    })) as StyleResult;

    // Twice: hoisted before creation (a font the user may not have is the one caller-input
    // failure here), then again as the style's own face, which every typography write below needs
    // loaded. loadFontAsync is cached, so the repeat costs nothing.
    expect(loaded).toEqual([
      { family: 'Inter', style: 'Bold' },
      { family: 'Inter', style: 'Bold' },
    ]);
    expect(style.fontName).toEqual({ family: 'Inter', style: 'Bold' });
    expect(style.fontSize).toBe(32);
    expect(style.lineHeight).toEqual({ unit: 'PERCENT', value: 120 });
    expect(style.letterSpacing).toEqual({ unit: 'PIXELS', value: 0 });
    expect(result).toEqual({ ok: true, styleId: 'S:0', name: 'Heading/H1' });
  });

  it("assigns a variable font's axis values onto the style and loads that exact font", async () => {
    const { figma: f, loaded, style } = fakeFigma();
    await createCreateTextStyleHandler(f)({
      name: 'Heading/H1',
      fontName: { family: 'Inter', style: 'Regular', variationSettings: { wght: 750 } },
    });
    expect(style.fontName).toEqual({
      family: 'Inter',
      style: 'Regular',
      variationSettings: { wght: 750 },
    });
    expect(loaded[0]).toEqual({
      family: 'Inter',
      style: 'Regular',
      variationSettings: { wght: 750 },
    });
  });

  it('rejects a malformed fontName before creating anything (no orphan style)', async () => {
    const { figma: f, createTextStyle } = fakeFigma();
    await expect(
      createCreateTextStyleHandler(f)({
        name: 'Heading/H1',
        fontName: { family: 'Inter', variationSettings: { wght: null } },
      }),
    ).rejects.toThrow(/variationSettings\.wght must be a number/);
    expect(createTextStyle).not.toHaveBeenCalled();
  });

  it("loads the style's own font before setting textWrapStyle (Figma rejects it otherwise)", async () => {
    // Live Figma answers `Cannot write to node with unloaded font "Inter Regular"` here: unlike
    // fontSize / lineHeight / letterSpacing, this writes through to the style's text runs. With
    // fontName omitted the face is Figma's default on a fresh style, which nothing has loaded yet.
    const { figma: f, loaded, style } = fakeFigma();
    style.fontName = { family: 'Inter', style: 'Regular' };
    await createCreateTextStyleHandler(f)({ name: 'Heading/H1', textWrapStyle: 'BALANCE' });
    expect(style.textWrapStyle).toBe('BALANCE');
    expect(loaded).toEqual([{ family: 'Inter', style: 'Regular' }]);
  });

  it('loads the requested font before creating anything, so a bad font strands no style', async () => {
    // The failure mode this guards: createTextStyle() first, loadFontAsync() after, means an
    // unavailable font leaves an orphan style sitting in the document's style panel that the failed
    // call can no longer reach. Every sibling create_* handler validates before it mutates.
    const { figma: f, createTextStyle } = fakeFigma({ missingFont: 'Nonexistent Sans' });
    await expect(
      createCreateTextStyleHandler(f)({
        name: 'Heading/H1',
        fontName: { family: 'Nonexistent Sans', style: 'Bold' },
      }),
    ).rejects.toThrow(/Nonexistent Sans/);
    expect(createTextStyle).not.toHaveBeenCalled();
  });

  it('throws when name is missing', async () => {
    const { figma: f } = fakeFigma();
    const handler = createCreateTextStyleHandler(f);
    await expect(handler({ fontSize: 12 })).rejects.toThrow(/name/);
  });

  // Typography values are scalars, so a text style is the only place its bindings can live — there
  // is no per-paint level like a fill has (issue #164).
  it('binds typography fields on the created style', async () => {
    const variable = { id: 'V:1', name: 'size/lg', resolvedType: 'FLOAT', valuesByMode: {} };
    const { figma: f, bound } = fakeFigma({}, { 'V:1': variable });
    await createCreateTextStyleHandler(f)({
      name: 'Heading/H1',
      fontName: { family: 'Inter', style: 'Bold' },
      boundVariables: { fontSize: 'V:1' },
    });
    expect(bound).toEqual([['fontSize', variable]]);
  });

  // The one failure that cannot be hoisted ahead of creation: a binding's target face is only
  // computable once the style's base face is, which is after creation when fontName is omitted.
  // So the orphan gets undone rather than prevented — a style left in the panel would still be
  // published to the library from there.
  it('creates nothing when a binding cannot be resolved', async () => {
    const { figma: f, createTextStyle } = fakeFigma();
    await expect(
      createCreateTextStyleHandler(f)({
        name: 'Heading/H1',
        boundVariables: { fontSize: 'V:gone' },
      }),
    ).rejects.toThrow('create_text_style: variable V:gone not found');
    expect(createTextStyle).not.toHaveBeenCalled();
  });

  // What the resolution hoist above cannot cover: the face a binding lands on is only computable
  // once the style's base face is, i.e. after creation when fontName was omitted. A style left in
  // the panel would still be published to the library from there, so it gets undone.
  it('removes the style it created when the binding itself fails', async () => {
    const variable = { id: 'V:1', name: 'size/lg', resolvedType: 'FLOAT', valuesByMode: {} };
    const { figma: f, style, removed } = fakeFigma({}, { 'V:1': variable });
    style.fontName = { family: 'Inter', style: 'Regular' };
    style.setBoundVariable = () => {
      throw new Error('in setBoundVariable: unloaded font "Roboto Bold"');
    };
    await expect(
      createCreateTextStyleHandler(f)({ name: 'Heading/H1', boundVariables: { fontSize: 'V:1' } }),
    ).rejects.toThrow('unloaded font');
    expect(removed()).toBe(1);
  });

  // The removal used to be a bare remove(): had it thrown, its error replaced the call's own, and
  // the agent learned neither why the create failed nor that a style was left behind.
  it("keeps the call's own error, and says so, when the style it created cannot be removed", async () => {
    const variable = { id: 'V:1', name: 'size/lg', resolvedType: 'FLOAT', valuesByMode: {} };
    const { figma: f, style } = fakeFigma({}, { 'V:1': variable });
    style.fontName = { family: 'Inter', style: 'Regular' };
    style.setBoundVariable = () => {
      throw new Error('in setBoundVariable: unloaded font "Roboto Bold"');
    };
    style.remove = () => {
      throw new Error('in remove: refused');
    };
    await expect(
      createCreateTextStyleHandler(f)({ name: 'Heading/H1', boundVariables: { fontSize: 'V:1' } }),
    ).rejects.toThrow(
      'in setBoundVariable: unloaded font "Roboto Bold" — and the new style S:0 could not be ' +
        'removed: in remove: refused',
    );
  });

  it('loads the face a fontFamily binding will resolve to before binding it', async () => {
    const variable = {
      id: 'V:f',
      name: 'font/family',
      resolvedType: 'STRING',
      valuesByMode: { m1: 'Roboto' },
    };
    const { figma: f, loaded, style } = fakeFigma({}, { 'V:f': variable });
    style.fontName = { family: 'Inter', style: 'Regular' };
    await createCreateTextStyleHandler(f)({
      name: 'Heading/H1',
      boundVariables: { fontFamily: 'V:f' },
    });
    // Live Figma answers `unloaded font "Roboto Regular"` without this.
    expect(loaded).toContainEqual({ family: 'Roboto', style: 'Regular' });
  });

  // Measured on a multi-mode collection: only the face the style RESOLVES to must be loadable — a
  // non-default mode naming a font nobody has still binds. Every mode's face is loaded anyway
  // (which mode resolves is the collection's business, not the variable's), and a face that cannot
  // load is skipped rather than failing the write.
  it('loads every mode of a bound family, not just the first', async () => {
    const variable = {
      id: 'V:f',
      name: 'font/family',
      resolvedType: 'STRING',
      valuesByMode: { m1: 'Roboto', m2: 'Lato' },
    };
    const { figma: f, loaded, style } = fakeFigma({}, { 'V:f': variable });
    style.fontName = { family: 'Inter', style: 'Regular' };
    await createCreateTextStyleHandler(f)({
      name: 'Heading/H1',
      boundVariables: { fontFamily: 'V:f' },
    });
    expect(loaded).toContainEqual({ family: 'Roboto', style: 'Regular' });
    expect(loaded).toContainEqual({ family: 'Lato', style: 'Regular' });
  });

  it('binds anyway when a mode names a font that cannot load', async () => {
    const variable = {
      id: 'V:f',
      name: 'font/family',
      resolvedType: 'STRING',
      valuesByMode: { m1: 'Roboto', m2: 'NoSuchFontFamilyXYZ' },
    };
    const {
      figma: f,
      loaded,
      style,
      bound,
    } = fakeFigma({ missingFont: 'NoSuchFontFamilyXYZ' }, { 'V:f': variable });
    style.fontName = { family: 'Inter', style: 'Regular' };
    await createCreateTextStyleHandler(f)({
      name: 'Heading/H1',
      boundVariables: { fontFamily: 'V:f' },
    });
    expect(loaded).toContainEqual({ family: 'Roboto', style: 'Regular' });
    expect(loaded).not.toContainEqual({ family: 'NoSuchFontFamilyXYZ', style: 'Regular' });
    // Live Figma binds this: only the face the style resolves to has to exist. Letting the failed
    // load through would reject a binding Figma accepts.
    expect(bound).toEqual([['fontFamily', variable]]);
  });

  it('asks for each face once when the family swap and the final face coincide', async () => {
    const variable = {
      id: 'V:f',
      name: 'font/family',
      resolvedType: 'STRING',
      valuesByMode: { m1: 'Roboto' },
    };
    const { figma: f, loaded, style } = fakeFigma({}, { 'V:f': variable });
    style.fontName = { family: 'Inter', style: 'Regular' };
    await createCreateTextStyleHandler(f)({
      name: 'Heading/H1',
      boundVariables: { fontFamily: 'V:f' },
    });
    // The style's own face (before creation writes) plus Roboto Regular — not Roboto twice.
    expect(loaded.filter(fn => fn.family === 'Roboto')).toEqual([
      { family: 'Roboto', style: 'Regular' },
    ]);
  });

  it('walks family then style as a chain, loading the face each step lands on', async () => {
    const family = {
      id: 'V:f',
      name: 'font/family',
      resolvedType: 'STRING',
      valuesByMode: { m1: 'Roboto' },
    };
    const weight = {
      id: 'V:s',
      name: 'font/style',
      resolvedType: 'STRING',
      valuesByMode: { m1: 'Bold' },
    };
    const { figma: f, loaded, style } = fakeFigma({}, { 'V:f': family, 'V:s': weight });
    style.fontName = { family: 'Inter', style: 'Regular' };
    await createCreateTextStyleHandler(f)({
      name: 'Heading/H1',
      boundVariables: { fontFamily: 'V:f', fontStyle: 'V:s' },
    });
    // Live Figma composes these into Roboto Bold; the intermediate face has to load for the family
    // swap to land before the style swap runs.
    expect(loaded).toContainEqual({ family: 'Roboto', style: 'Regular' });
    expect(loaded).toContainEqual({ family: 'Roboto', style: 'Bold' });
  });

  it('creates the style with its documentation link, and removes it when Figma refuses the link', async () => {
    const { figma: f, style, removed } = fakeFigma();
    style.fontName = { family: 'Inter', style: 'Regular' };
    style.documentationLinks = [];
    await createCreateTextStyleHandler(f)({
      name: 'Body',
      documentationLinks: [{ uri: 'https://a.com' }],
    });
    expect(style.documentationLinks).toEqual([{ uri: 'https://a.com' }]);

    Object.defineProperty(style, 'documentationLinks', {
      get: () => [],
      set: () => {
        throw new Error('in set_documentationLinks: Documentation link must be a URL');
      },
    });
    await expect(
      createCreateTextStyleHandler(f)({ name: 'Body', documentationLinks: [{ uri: 'www.a.com' }] }),
    ).rejects.toThrow('Documentation link must be a URL');
    expect(removed()).toBe(1);
  });

  it('says in adjusted when the link was stored differently from what was sent', async () => {
    const { figma: f, style } = fakeFigma();
    style.fontName = { family: 'Inter', style: 'Regular' };
    normalizingLinks(style);
    const result = (await createCreateTextStyleHandler(f)({
      name: 'Body',
      documentationLinks: [{ uri: 'HTTPS://A.COM' }],
    })) as { adjusted?: string };
    expect(result.adjusted).toBe('documentationLinks were stored as ["https://a.com"]');
  });
});

describe('create_text_style with bindings that are not variable ids', () => {
  // Measured on main: Figma failed inside setBoundVariable with "Expected node, got undefined".
  it('refuses one before creating anything', async () => {
    const f = fakeFigma();
    await expect(
      createCreateTextStyleHandler(f.figma)({
        name: 'Heading/H1',
        boundVariables: { fontSize: { type: 'VARIABLE_ALIAS', id: 'V:1' } },
      }),
    ).rejects.toThrow(
      'create_text_style: boundVariables.fontSize must be a variable id such as "VariableID:5:12"',
    );
    expect(f.createTextStyle).not.toHaveBeenCalled();
  });

  // Main failed on it as "cannot convert to object".
  it('takes boundVariables null as no binding', async () => {
    const f = fakeFigma();
    await createCreateTextStyleHandler(f.figma)({
      name: 'Heading/H1',
      fontName: { family: 'Inter', style: 'Bold' },
      boundVariables: null,
    });
    expect(f.createTextStyle).toHaveBeenCalledOnce();
    expect(f.bound).toEqual([]);
  });
});
