import { describe, expect, it } from 'vitest';

import {
  captureProps,
  captureText,
  restoreProps,
  restoreText,
  type TextSnapshot,
} from '../../src/handlers/batch-snapshot.js';
import { restoreStyle, restoreTextStyle } from '../../src/handlers/style-snapshot.js';

/**
 * A TEXT node that follows the rules measured on Figma for what restoreText depends on. The
 * paragraph fields that spread (list spacing, paragraph indent and spacing, wrap style, and a
 * paragraph spacing or indent binding) apply to every paragraph a range touches, and to the next
 * paragraph too when the range holds a "\n": ending on one, being only one, or an empty paragraph.
 * A literal takes a run's binding of the same field off, while a null binding does not take a
 * paragraph binding off. A size below 1 and a paragraph spacing or indent below 0 are refused as
 * literals, though a variable can hold them. "No link" written over part of a never-linked text
 * makes the node read its hyperlink as mixed; written over the whole text, null.
 */
const MIXED = Symbol('mixed');
const SPILLING = new Set(['listSpacing', 'paragraphIndent', 'paragraphSpacing', 'textWrapStyle']);
const PARAGRAPH_BINDABLE = new Set(['paragraphSpacing', 'paragraphIndent']);
type Char = Record<string, unknown> & { bound: Record<string, { type: string; id: string }> };
type Variable = { id: string; value: number };

const simulate = (characters: string, init: (i: number) => Partial<Char> = () => ({})) => {
  const chars: Char[] = [...characters].map((_, i) =>
    Object.assign(
      {
        fontName: { family: 'Inter', style: 'Regular' },
        fontSize: 12,
        textWrapStyle: 'AUTO',
        listSpacing: 0,
        paragraphSpacing: 0,
        paragraphIndent: 0,
        hyperlink: null,
        link: 'unset',
        textStyleId: '',
        fillStyleId: '',
        bound: {},
      },
      init(i),
    ),
  );
  const writes: string[] = [];
  // Paragraph of each character: a "\n" belongs to the paragraph it ends.
  const para: number[] = [];
  let p = 0;
  for (const c of characters) {
    para.push(p);
    if (c === '\n') p += 1;
  }
  const reach = (s: number, e: number, spills: boolean): number[] => {
    const paras = new Set(para.slice(s, e));
    if (spills) for (let i = s; i < e; i += 1) if (characters[i] === '\n') paras.add(para[i]! + 1);
    return chars.map((_, i) => i).filter(i => paras.has(para[i]!));
  };
  const setLiteral = (field: string, s: number, e: number, value: unknown) => {
    writes.push(`${field} ${s}-${e}`);
    if (field === 'fontSize' && (value as number) < 1) throw new Error('fontSize: too small');
    if ((field === 'paragraphSpacing' || field === 'paragraphIndent') && (value as number) < 0) {
      throw new Error(`${field}: too small`);
    }
    const at = SPILLING.has(field) ? reach(s, e, true) : chars.map((_, i) => i).slice(s, e);
    for (const i of at) {
      chars[i]![field] = value;
      delete chars[i]!.bound[field];
    }
  };
  const node: Record<string, unknown> = {
    id: 'T',
    type: 'TEXT',
    characters,
    width: 100,
    height: 40,
    fontName: { family: 'Inter', style: 'Regular' },
    boundVariables: {},
    get hyperlink() {
      if (chars.some(c => c.hyperlink !== null)) return MIXED;
      return new Set(chars.map(c => c.link)).size === 1 ? null : MIXED;
    },
    getRangeAllFontNames: () => [{ family: 'Inter', style: 'Regular' }],
    getStyledTextSegments: (fields: string[], s = 0, e = characters.length) => {
      const out: Record<string, unknown>[] = [];
      for (let i = s; i < e; i += 1) {
        const c = chars[i]!;
        const pick = Object.fromEntries(
          fields.map(f => [
            f,
            f === 'boundVariables' ? { ...c.bound } : f === 'openTypeFeatures' ? {} : c[f],
          ]),
        );
        const last = out.at(-1);
        if (
          last !== undefined &&
          fields.every(f => JSON.stringify(last[f]) === JSON.stringify(pick[f]))
        ) {
          last.end = i + 1;
        } else {
          out.push({ ...pick, start: i, end: i + 1 });
        }
      }
      return out;
    },
    getRangeTextStyleId: () => '',
    getRangeFillStyleId: () => '',
    getRangeBoundVariable: (s: number, e: number, field: string) => {
      const ids = new Set(chars.slice(s, e).map(c => c.bound[field]?.id ?? null));
      if (ids.size !== 1) return MIXED;
      const id = [...ids][0];
      return id === null ? null : { type: 'VARIABLE_ALIAS', id };
    },
    setRangeBoundVariable: (s: number, e: number, field: string, v: Variable | null) => {
      writes.push(`bind ${field} ${s}-${e} ${v?.id ?? 'null'}`);
      if (v === null) {
        if (PARAGRAPH_BINDABLE.has(field)) return;
        for (const c of chars.slice(s, e)) delete c.bound[field];
        return;
      }
      const at = PARAGRAPH_BINDABLE.has(field)
        ? reach(s, e, true)
        : chars.map((_, i) => i).slice(s, e);
      for (const i of at) {
        chars[i]!.bound[field] = { type: 'VARIABLE_ALIAS', id: v.id };
        chars[i]![field] = v.value;
      }
    },
    setRangeHyperlink: (s: number, e: number, value: unknown) => {
      writes.push(`hyperlink ${s}-${e}`);
      for (const c of chars.slice(s, e)) {
        c.hyperlink = value;
        c.link = value === null ? 'null' : 'link';
      }
    },
    resizeWithoutConstraints: () => {},
  };
  for (const [field, setter] of [
    ['fontName', 'setRangeFontName'],
    ['fontSize', 'setRangeFontSize'],
    ['textWrapStyle', 'setRangeTextWrapStyle'],
    ['listSpacing', 'setRangeListSpacing'],
    ['paragraphSpacing', 'setRangeParagraphSpacing'],
    ['paragraphIndent', 'setRangeParagraphIndent'],
  ] as const) {
    node[setter] = (s: number, e: number, v: unknown) => setLiteral(field, s, e, v);
  }
  const variables = new Map<string, Variable>();
  const figmaCtx = {
    mixed: MIXED,
    loadFontAsync: async () => {},
    variables: { getVariableByIdAsync: async (id: string) => variables.get(id) ?? null },
  } as unknown as typeof figma;
  const per = (field: string) => chars.map(c => c[field]);
  const boundOf = (field: string) => chars.map(c => c.bound[field]?.id ?? null);
  return { node: node as unknown as TextNode, chars, writes, variables, figmaCtx, per, boundOf };
};

const bind = (t: ReturnType<typeof simulate>, field: string, s: number, e: number, v: Variable) => {
  t.variables.set(v.id, v);
  (t.node as unknown as { setRangeBoundVariable: (...a: unknown[]) => void }).setRangeBoundVariable(
    s,
    e,
    field,
    v,
  );
};

describe('restoreText, paragraph-scoped fields', () => {
  it('does not reach the paragraph after a partial snapshot when it writes a paragraph field back', async () => {
    // "ab\ncd": the snapshot covers the first paragraph; the second wraps differently.
    const t = simulate('ab\ncd', i => ({ textWrapStyle: i >= 3 ? 'BALANCE' : 'AUTO' }));
    const snap = await captureText(t.figmaCtx, t.node, [{ start: 0, end: 3 }]);
    t.writes.length = 0;
    await restoreText(t.figmaCtx, t.node, snap);
    expect(t.per('textWrapStyle')).toEqual(['AUTO', 'AUTO', 'AUTO', 'BALANCE', 'BALANCE']);
    // Short of the "\n", which still restyles its whole paragraph.
    expect(t.writes).toContain('textWrapStyle 0-2');
  });

  it('skips a run that is only the "\\n" of a paragraph with characters of its own', async () => {
    // The "\n" is a run of its own (a different size), and a paragraph field covers its paragraph.
    const t = simulate('ab\ncd', i => ({ fontSize: i === 2 ? 20 : 12 }));
    const snap = await captureText(t.figmaCtx, t.node);
    t.writes.length = 0;
    await restoreText(t.figmaCtx, t.node, snap);
    expect(t.writes.filter(w => w.startsWith('textWrapStyle'))).toEqual([
      'textWrapStyle 0-2',
      'textWrapStyle 3-5',
    ]);
  });

  it('writes an empty paragraph as it is, and the paragraph after it settles what it reached', async () => {
    const t = simulate('ab\n\ncd', i => ({ textWrapStyle: i === 3 ? 'BALANCE' : 'AUTO' }));
    const snap = await captureText(t.figmaCtx, t.node);
    for (const c of t.chars) c.textWrapStyle = 'PRETTY';
    await restoreText(t.figmaCtx, t.node, snap);
    expect(t.per('textWrapStyle')).toEqual(['AUTO', 'AUTO', 'AUTO', 'BALANCE', 'AUTO', 'AUTO']);
  });
});

describe('restoreText, a text that opens with an empty paragraph', () => {
  it('writes that paragraph as it is, and the next one settles what it reached', async () => {
    const t = simulate('\nab', i => ({ textWrapStyle: i === 0 ? 'BALANCE' : 'AUTO' }));
    const snap = await captureText(t.figmaCtx, t.node);
    for (const c of t.chars) c.textWrapStyle = 'PRETTY';
    await restoreText(t.figmaCtx, t.node, snap);
    expect(t.per('textWrapStyle')).toEqual(['BALANCE', 'AUTO', 'AUTO']);
  });
});

describe('restoreText, paragraph bindings', () => {
  const V: Variable = { id: 'V:8', value: 8 };

  it('binds a paragraph back without binding the one after it', async () => {
    const t = simulate('ab\ncd');
    bind(t, 'paragraphSpacing', 0, 2, V);
    const snap = await captureText(t.figmaCtx, t.node);
    // The op writes a literal over the first paragraph, which takes its binding off.
    (
      t.node as unknown as { setRangeParagraphSpacing: (...a: unknown[]) => void }
    ).setRangeParagraphSpacing(0, 2, 4);
    await restoreText(t.figmaCtx, t.node, snap);
    expect(t.boundOf('paragraphSpacing')).toEqual(['V:8', 'V:8', 'V:8', null, null]);
    expect(t.per('paragraphSpacing')).toEqual([8, 8, 8, 0, 0]);
  });

  it('gives back its value to an unbound paragraph an empty bound paragraph reached', async () => {
    const t = simulate('ab\n\ncd');
    bind(t, 'paragraphSpacing', 3, 4, V); // the empty paragraph, which reaches "cd" too
    for (const i of [4, 5]) {
      delete t.chars[i]!.bound.paragraphSpacing;
      t.chars[i]!.paragraphSpacing = 0;
    }
    const snap = await captureText(t.figmaCtx, t.node);
    for (const c of t.chars) {
      c.paragraphSpacing = 4;
      delete c.bound.paragraphSpacing;
    }
    await restoreText(t.figmaCtx, t.node, snap);
    expect(t.boundOf('paragraphSpacing')).toEqual([null, null, null, 'V:8', null, null]);
    expect(t.per('paragraphSpacing')).toEqual([0, 0, 0, 8, 0, 0]);
  });

  it('gives back its indent to an unbound paragraph an empty bound paragraph reached', async () => {
    const t = simulate('ab\n\ncd');
    bind(t, 'paragraphIndent', 3, 4, V);
    for (const i of [4, 5]) {
      delete t.chars[i]!.bound.paragraphIndent;
      t.chars[i]!.paragraphIndent = 0;
    }
    const snap = await captureText(t.figmaCtx, t.node);
    for (const c of t.chars) {
      c.paragraphIndent = 4;
      delete c.bound.paragraphIndent;
    }
    await restoreText(t.figmaCtx, t.node, snap);
    expect(t.boundOf('paragraphIndent')).toEqual([null, null, null, 'V:8', null, null]);
    expect(t.per('paragraphIndent')).toEqual([0, 0, 0, 8, 0, 0]);
    expect(t.per('paragraphSpacing')).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('leaves the paragraph after a partial snapshot alone when it binds a paragraph back', async () => {
    const t = simulate('ab\ncd', i => ({ paragraphSpacing: i >= 3 ? 3 : 0 }));
    bind(t, 'paragraphSpacing', 0, 2, V);
    const snap = await captureText(t.figmaCtx, t.node, [{ start: 0, end: 3 }]);
    (
      t.node as unknown as { setRangeParagraphSpacing: (...a: unknown[]) => void }
    ).setRangeParagraphSpacing(0, 2, 4);
    await restoreText(t.figmaCtx, t.node, snap);
    expect(t.boundOf('paragraphSpacing')).toEqual(['V:8', 'V:8', 'V:8', null, null]);
    expect(t.per('paragraphSpacing')).toEqual([8, 8, 8, 3, 3]);
  });

  it('leaves a paragraph still bound to its variable alone', async () => {
    const t = simulate('ab\ncd');
    bind(t, 'paragraphSpacing', 0, 2, V);
    const snap = await captureText(t.figmaCtx, t.node);
    t.writes.length = 0;
    await restoreText(t.figmaCtx, t.node, snap);
    expect(t.boundOf('paragraphSpacing')).toEqual(['V:8', 'V:8', 'V:8', null, null]);
  });
});

describe('restoreText, a bound value Figma refuses as a literal', () => {
  it('skips the refused literal and puts the run back through its binding', async () => {
    const zero: Variable = { id: 'V:0', value: 0 };
    const t = simulate('abcd');
    bind(t, 'fontSize', 0, 2, zero);
    const snap = await captureText(t.figmaCtx, t.node);
    (t.node as unknown as { setRangeFontSize: (...a: unknown[]) => void }).setRangeFontSize(
      0,
      2,
      20,
    );
    await restoreText(t.figmaCtx, t.node, snap);
    expect(t.per('fontSize')).toEqual([0, 0, 12, 12]);
    expect(t.boundOf('fontSize')).toEqual(['V:0', 'V:0', null, null]);
  });

  it('still fails on a refused literal the run does not bind', async () => {
    const t = simulate('abcd');
    const snap = await captureText(t.figmaCtx, t.node);
    const broken: TextSnapshot = {
      ...snap,
      segments: snap.segments.map(seg => Object.assign({}, seg, { fontSize: 0 })),
    };
    await expect(restoreText(t.figmaCtx, t.node, broken)).rejects.toThrow('fontSize: too small');
  });

  it('skips a refused paragraph spacing below 0 that the paragraph binds', async () => {
    const neg: Variable = { id: 'V:-5', value: -5 };
    const t = simulate('ab\ncd');
    bind(t, 'paragraphSpacing', 0, 2, neg);
    const snap = await captureText(t.figmaCtx, t.node);
    (
      t.node as unknown as { setRangeParagraphSpacing: (...a: unknown[]) => void }
    ).setRangeParagraphSpacing(0, 2, 4);
    await restoreText(t.figmaCtx, t.node, snap);
    expect(t.per('paragraphSpacing')).toEqual([-5, -5, -5, 0, 0]);
    expect(t.boundOf('paragraphSpacing')).toEqual(['V:-5', 'V:-5', 'V:-5', null, null]);
  });
});

describe('restoreText, no link', () => {
  it('writes "no link" over the whole text only when the node reads mixed', async () => {
    const t = simulate('abcd');
    const snap = await captureText(t.figmaCtx, t.node);
    t.writes.length = 0;
    await restoreText(t.figmaCtx, t.node, snap);
    // The run's own "no link" covers the whole text, and the node reads null after it.
    expect(t.writes.filter(w => w.startsWith('hyperlink'))).toEqual(['hyperlink 0-4']);
  });

  it('leaves the node reading mixed when it read mixed before', async () => {
    const t = simulate('ab\ncd');
    // "No link" over part of it already: the node reads mixed though nothing is linked.
    (t.node as unknown as { setRangeHyperlink: (...a: unknown[]) => void }).setRangeHyperlink(
      0,
      2,
      null,
    );
    const snap = await captureText(t.figmaCtx, t.node, [{ start: 0, end: 3 }]);
    (t.node as unknown as { setRangeHyperlink: (...a: unknown[]) => void }).setRangeHyperlink(
      0,
      2,
      {
        type: 'URL',
        value: 'https://example.com',
      },
    );
    await restoreText(t.figmaCtx, t.node, snap);
    expect((t.node as unknown as { hyperlink: unknown }).hyperlink).toBe(MIXED);
  });

  it('reads null again after "no link" went over part of a text that read null', async () => {
    const t = simulate('ab\ncd');
    const snap = await captureText(t.figmaCtx, t.node, [{ start: 0, end: 3 }]);
    (t.node as unknown as { setRangeHyperlink: (...a: unknown[]) => void }).setRangeHyperlink(
      0,
      2,
      {
        type: 'URL',
        value: 'https://example.com',
      },
    );
    await restoreText(t.figmaCtx, t.node, snap);
    expect((t.node as unknown as { hyperlink: unknown }).hyperlink).toBeNull();
    expect(t.per('hyperlink')).toEqual([null, null, null, null, null]);
  });
});

describe('restoreProps, a bound value Figma refuses as a literal', () => {
  /** A frame whose padding takes a value below 0 only through a binding (measured). */
  const frame = () => {
    let paddingLeft = -5;
    let opacity = 1;
    let effects: unknown[] = [];
    const bound: Record<string, { type: string; id: string }> = {
      paddingLeft: { type: 'VARIABLE_ALIAS', id: 'V:neg' },
    };
    const vars: Record<string, { id: string; value: number }> = {
      'V:neg': { id: 'V:neg', value: -5 },
    };
    const node = {
      id: 'F',
      get paddingLeft() {
        return paddingLeft;
      },
      set paddingLeft(v: number) {
        if (v < 0) throw new Error('paddingLeft: too small');
        paddingLeft = v;
        delete bound.paddingLeft;
      },
      get opacity() {
        return opacity;
      },
      set opacity(v: number) {
        if (v > 1) throw new Error('opacity: too big');
        opacity = v;
      },
      get effects() {
        return effects;
      },
      set effects(v: unknown[]) {
        if (v.some(e => ((e as { radius?: number }).radius ?? 0) < 0))
          throw new Error('effects: radius');
        effects = v;
      },
      get boundVariables() {
        return bound;
      },
      setBoundVariable: (field: string, v: { id: string; value: number } | null) => {
        if (v === null) {
          delete bound[field];
          return;
        }
        bound[field] = { type: 'VARIABLE_ALIAS', id: v.id };
        if (field === 'paddingLeft') paddingLeft = v.value;
      },
    };
    const figmaCtx = {
      variables: { getVariableByIdAsync: async (id: string) => vars[id] ?? null },
    } as unknown as typeof figma;
    return { node, figmaCtx };
  };

  it('skips a refused literal for a field it binds again, which brings the value back', async () => {
    const { node, figmaCtx } = frame();
    const snap = await captureProps(figmaCtx, node as unknown as BaseNode, ['paddingLeft']);
    node.paddingLeft = 12; // the op: a literal, which takes the binding off
    await restoreProps(node as unknown as BaseNode, snap);
    expect(node.paddingLeft).toBe(-5);
    expect(node.boundVariables.paddingLeft?.id).toBe('V:neg');
  });

  it('still fails on a refused literal for a field it does not bind', async () => {
    const { node, figmaCtx } = frame();
    const snap = await captureProps(figmaCtx, node as unknown as BaseNode, ['opacity']);
    await expect(
      restoreProps(node as unknown as BaseNode, { ...snap, values: { opacity: 5 } }),
    ).rejects.toThrow('opacity: too big');
  });

  it('writes a bound radius below 0 as 0 with its binding, and every other effect as recorded', async () => {
    const { node, figmaCtx } = frame();
    const alias = { type: 'VARIABLE_ALIAS', id: 'V:neg' };
    const recorded = [
      { type: 'DROP_SHADOW', radius: -5, spread: -2, boundVariables: { radius: alias } },
      { type: 'INNER_SHADOW', radius: 3, spread: -1, boundVariables: {} },
    ];
    const snap = await captureProps(figmaCtx, node as unknown as BaseNode, ['effects']);
    await restoreProps(node as unknown as BaseNode, { ...snap, values: { effects: recorded } });
    expect(node.effects).toEqual([{ ...recorded[0], radius: 0 }, recorded[1]]);
  });

  it('leaves an effect list alone when it already holds what was recorded', async () => {
    const { node, figmaCtx } = frame();
    const alias = { type: 'VARIABLE_ALIAS', id: 'V:neg' };
    const recorded = [{ type: 'DROP_SHADOW', radius: -5, boundVariables: { radius: alias } }];
    Object.defineProperty(node, 'effects', {
      get: () => recorded,
      set: () => {
        throw new Error('written');
      },
    });
    const snap = await captureProps(figmaCtx, node as unknown as BaseNode, ['effects']);
    await expect(restoreProps(node as unknown as BaseNode, snap)).resolves.toBeUndefined();
  });

  it('writes an unbound radius below 0 as recorded, so Figma says what is wrong', async () => {
    const { node, figmaCtx } = frame();
    const snap = await captureProps(figmaCtx, node as unknown as BaseNode, ['effects']);
    await expect(
      restoreProps(node as unknown as BaseNode, {
        ...snap,
        values: { effects: [{ type: 'DROP_SHADOW', radius: -5, boundVariables: {} }] },
      }),
    ).rejects.toThrow('effects: radius');
  });

  it('writes a style’s bound radius below 0 as 0 with its binding', () => {
    const written: unknown[] = [];
    const style = { effects: [] as unknown[] };
    Object.defineProperty(style, 'effects', {
      get: () => [],
      set: (v: unknown) => {
        written.push(v);
      },
    });
    const alias = { type: 'VARIABLE_ALIAS', id: 'V:neg' };
    restoreStyle(style as unknown as BaseStyle, {
      effects: [{ type: 'DROP_SHADOW', radius: -5, boundVariables: { radius: alias } }],
    });
    expect(written).toEqual([
      [{ type: 'DROP_SHADOW', radius: 0, boundVariables: { radius: alias } }],
    ]);
  });
});

describe('restoreTextStyle, a bound value Figma refuses as a literal', () => {
  const textStyle = () => {
    let paragraphSpacing = 8;
    const bound: Record<string, { type: string; id: string }> = {
      paragraphSpacing: { type: 'VARIABLE_ALIAS', id: 'V:8' },
    };
    const vars: Record<string, { id: string; value: number }> = {
      'V:neg': { id: 'V:neg', value: -5 },
      'V:8': { id: 'V:8', value: 8 },
    };
    const style = {
      fontName: { family: 'Inter', style: 'Regular' },
      get paragraphSpacing() {
        return paragraphSpacing;
      },
      set paragraphSpacing(v: number) {
        if (v < 0) throw new Error('paragraphSpacing: too small');
        paragraphSpacing = v;
        delete bound.paragraphSpacing;
      },
      get boundVariables() {
        return bound;
      },
      setBoundVariable: (field: string, v: { id: string; value: number } | null) => {
        if (v === null) {
          delete bound[field];
          return;
        }
        bound[field] = { type: 'VARIABLE_ALIAS', id: v.id };
        if (field === 'paragraphSpacing') paragraphSpacing = v.value;
      },
    };
    const figmaCtx = {
      loadFontAsync: async () => {},
      variables: { getVariableByIdAsync: async (id: string) => vars[id] ?? null },
    } as unknown as typeof figma;
    return { style, figmaCtx };
  };
  const none = {
    fontFamily: null,
    fontSize: null,
    fontStyle: null,
    fontWeight: null,
    letterSpacing: null,
    lineHeight: null,
    paragraphIndent: null,
  };

  it('skips a refused literal for a field it binds again, which brings the value back', async () => {
    const { style, figmaCtx } = textStyle();
    await restoreTextStyle(figmaCtx, style as unknown as TextStyle, {
      values: { paragraphSpacing: -5 },
      bindings: { ...none, paragraphSpacing: 'V:neg' },
    });
    expect(style.paragraphSpacing).toBe(-5);
    expect(style.boundVariables.paragraphSpacing?.id).toBe('V:neg');
  });

  it('still fails on a refused literal for a field it does not bind', async () => {
    const { style, figmaCtx } = textStyle();
    await expect(
      restoreTextStyle(figmaCtx, style as unknown as TextStyle, {
        values: { paragraphSpacing: -5 },
        bindings: { ...none, paragraphSpacing: null },
      }),
    ).rejects.toThrow('paragraphSpacing: too small');
  });
});
