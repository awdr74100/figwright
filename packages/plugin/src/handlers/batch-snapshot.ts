/**
 * Snapshot / restore primitives for the batch inverses.
 *
 * Every rule here exists because the naive inverse — assign the old value back — was measured
 * against a live file and left the document different from how the op found it:
 *
 * - A raw write to a variable-bound node field drops the binding, and assigning the old number back
 *   does not bring it back (opacity, width via resize, itemSpacing, visible, a corner radius under
 *   a uniform write all came back unbound).
 * - Writing fills / strokes / effects / layoutGrids detaches the style that supplied them, even
 *   when the value written is identical; so does a typography write on text. Only the style setter
 *   re-attaches.
 * - Setting `characters` on mixed-style text flattens every run to the first run's style.
 * - `resize()` flips HUG and FILL to FIXED, turns a text node's auto-resize off, and applies
 *   constraints to the children — lossily, once a STRETCH child is squeezed past its margins.
 *   `resizeWithoutConstraints` touches neither the sizing mode nor the children.
 * - Leaving auto-layout (or ABSOLUTE → AUTO → ABSOLUTE) loses the node's position; a min/max clamp
 *   does not undo itself when the bound is cleared.
 *
 * So each snapshot takes what the op writes plus what the write disturbs, and each restore writes
 * only what differs from the snapshot, in an order that keeps every write valid.
 */

import { writePaints } from './paints.js';
import { sameSize } from './size.js';
import { isAutoSized, writeTextBox } from './text-box.js';
import type { TextLike } from './text-like.js';
import { facesToLoad } from './text-sublayer.js';

type Bag = Record<string, unknown>;

const bagOf = (node: unknown): Bag => node as Bag;

/** Restoring a `figma.mixed` (symbol) value would throw, so those are skipped. */
export const restorable = (value: unknown): boolean => typeof value !== 'symbol';

/** Structural equality over the plain data Figma hands out (frozen objects, arrays, primitives). */
export const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a === 'symbol' || typeof b === 'symbol') return false;
  return JSON.stringify(a) === JSON.stringify(b);
};

/** Assign `value` to `key` unless it already holds it — every restore is write-if-different. */
export const writeIfDifferent = (node: unknown, key: string, value: unknown): void => {
  const bag = bagOf(node);
  if (!(key in bag) || !restorable(value) || same(bag[key], value)) return;
  bag[key] = value;
};

/**
 * Run a write of a recorded value, and let Figma refuse it only for a field the restore binds again
 * right after. A variable can hold a value Figma takes through a binding but refuses as a literal,
 * and the bound field then reads that value: a padding or counter-axis gap below 0, a run's size
 * below 1, a paragraph spacing or indent below 0 (all measured). Written back as a literal it is
 * refused, which used to stop the restore part-way; the binding that follows brings the field back
 * to exactly that value (measured), so for such a field the refusal changes nothing that stays.
 */
export const writeUnlessRebound = (write: () => void, rebound: boolean): void => {
  try {
    write();
  } catch (error) {
    if (!rebound) throw error;
  }
};

/**
 * The bindable fields each literal field carries: a run's or a text style's font name is the face
 * its family, style and weight bindings resolve to, and the rest bind under their own name.
 */
export const BINDINGS_OF_FIELD: Readonly<Record<string, readonly string[]>> = {
  fontName: ['fontFamily', 'fontStyle', 'fontWeight'],
  fontSize: ['fontSize'],
  lineHeight: ['lineHeight'],
  letterSpacing: ['letterSpacing'],
  paragraphSpacing: ['paragraphSpacing'],
  paragraphIndent: ['paragraphIndent'],
};

/**
 * An effect list made writable: a bound radius below 0 is refused as a literal even with its
 * binding beside it, so it goes back as 0 and the binding resolves it to the variable's value again
 * (measured). Every other effect, and a list with none of those, goes back exactly as recorded.
 */
const unwritableEffect = (e: unknown): boolean => {
  const effect = e as { radius?: unknown; boundVariables?: Record<string, unknown> } | null;
  return (
    typeof effect?.radius === 'number' &&
    effect.radius < 0 &&
    effect.boundVariables?.radius !== undefined
  );
};

const writableEffects = (effects: unknown): unknown =>
  Array.isArray(effects) && effects.some(unwritableEffect)
    ? effects.map(e => (unwritableEffect(e) ? { ...(e as object), radius: 0 } : e))
    : effects;

/** `writeIfDifferent` for a recorded value that may be an effect list (see writableEffects). */
export const writeBackIfDifferent = (node: unknown, key: string, value: unknown): void => {
  const bag = bagOf(node);
  if (!(key in bag) || !restorable(value) || same(bag[key], value)) return;
  bag[key] = key === 'effects' ? writableEffects(value) : value;
};

const nodeOrThrow = async (figmaCtx: typeof figma, id: string, what: string): Promise<BaseNode> => {
  const node = await figmaCtx.getNodeByIdAsync(id);
  if (node === null) throw new Error(`${what}: node ${id} no longer exists`);
  return node;
};

// ── Variable bindings ────────────────────────────────────────────────────────

/** The node fields Figma binds on the node itself (`VariableBindableNodeField`). */
export const NODE_BINDABLE_FIELDS = [
  'height',
  'width',
  'characters',
  'itemSpacing',
  'paddingLeft',
  'paddingRight',
  'paddingTop',
  'paddingBottom',
  'visible',
  'cornerRadius',
  'topLeftRadius',
  'topRightRadius',
  'bottomLeftRadius',
  'bottomRightRadius',
  'minWidth',
  'maxWidth',
  'minHeight',
  'maxHeight',
  'counterAxisSpacing',
  'strokeWeight',
  'strokeTopWeight',
  'strokeRightWeight',
  'strokeBottomWeight',
  'strokeLeftWeight',
  'opacity',
  'gridRowGap',
  'gridColumnGap',
] as const;
const NODE_BINDABLE = new Set<string>(NODE_BINDABLE_FIELDS);

/**
 * Field → the Variable bound to it, or null when the field was unbound. Resolved at capture, not at
 * undo: resolving is an async Figma call that fails for reasons outside the document (measured in a
 * live rollback: "Unable to establish connection to Figma after 10 seconds"), and capture is where
 * a failure costs nothing — no op has run yet. The undo then only assigns.
 */
export type BindingSnapshot = Record<string, Variable | null>;

/** Resolve a bound variable's id, failing loudly when it resolves to nothing. */
export const resolveVariable = async (figmaCtx: typeof figma, id: string): Promise<Variable> => {
  const variable = await figmaCtx.variables.getVariableByIdAsync(id);
  if (variable === null) throw new Error(`bound variable ${id} not found`);
  return variable;
};

const aliasOf = (node: BaseNode, field: string): string | null => {
  const bound = (node as { boundVariables?: Record<string, unknown> }).boundVariables;
  const alias = bound?.[field] as { id?: unknown } | undefined;
  return typeof alias?.id === 'string' ? alias.id : null;
};

export const captureBindings = async (
  figmaCtx: typeof figma,
  node: BaseNode,
  fields: readonly string[],
): Promise<BindingSnapshot> => {
  const bound = fields.filter(field => NODE_BINDABLE.has(field) && field in node);
  const variables = await Promise.all(
    bound.map(async field => {
      const id = aliasOf(node, field);
      return id === null ? null : resolveVariable(figmaCtx, id);
    }),
  );
  const out: BindingSnapshot = {};
  bound.forEach((field, i) => {
    out[field] = variables[i] ?? null;
  });
  return out;
};

type Bindable = { setBoundVariable(field: VariableBindableNodeField, v: Variable | null): void };

/**
 * Unbind what the op bound. Runs BEFORE the raw values go back: unbinding keeps the resolved value,
 * which the raw restore then overwrites.
 */
export const unbindAdded = (node: BaseNode, snapshot: BindingSnapshot): void => {
  for (const [field, variable] of Object.entries(snapshot)) {
    if (variable === null && aliasOf(node, field) !== null) {
      (node as unknown as Bindable).setBoundVariable(field as VariableBindableNodeField, null);
    }
  }
};

/** Re-bind what the op unbound. Runs AFTER the raw values, so the binding wins. */
export const rebind = (node: BaseNode, snapshot: BindingSnapshot): void => {
  for (const [field, variable] of Object.entries(snapshot)) {
    if (variable === null || aliasOf(node, field) === variable.id) continue;
    (node as unknown as Bindable).setBoundVariable(field as VariableBindableNodeField, variable);
  }
};

// ── Style links ──────────────────────────────────────────────────────────────

/** Value property → [style id property, async setter]. The sync setters throw under dynamic-page. */
const STYLE_LINKS: Readonly<Record<string, readonly [string, string]>> = {
  fills: ['fillStyleId', 'setFillStyleIdAsync'],
  strokes: ['strokeStyleId', 'setStrokeStyleIdAsync'],
  effects: ['effectStyleId', 'setEffectStyleIdAsync'],
  layoutGrids: ['gridStyleId', 'setGridStyleIdAsync'],
};

/** Re-attach (or detach) each style to what the snapshot recorded. */
const restoreStyleLinks = async (node: BaseNode, styles: Record<string, string>): Promise<void> => {
  const bag = bagOf(node);
  for (const [idProp, setter] of Object.values(STYLE_LINKS)) {
    const id = styles[idProp];
    if (id === undefined || bag[idProp] === id) continue;
    const fn = bag[setter];
    if (typeof fn !== 'function') continue;
    // eslint-disable-next-line no-await-in-loop -- at most four links; keeps write order stable
    await (fn as (id: string) => Promise<void>).call(node, id);
  }
};

// ── Plain properties (+ the style links and bindings they drag along) ────────

export interface PropsSnapshot {
  values: Bag;
  styles: Record<string, string>;
  bindings: BindingSnapshot;
}

/**
 * Snapshot `props` in order (restore replays that order — e.g. a uniform stroke weight before the
 * per-side weights it would otherwise overwrite), the style id behind any style-backed prop, and
 * the node-level variable bindings of `bindingFields` (defaults to `props`).
 */
export const captureProps = async (
  figmaCtx: typeof figma,
  node: BaseNode,
  props: readonly string[],
  bindingFields: readonly string[] = props,
): Promise<PropsSnapshot> => {
  const bag = bagOf(node);
  const values: Bag = {};
  const styles: Record<string, string> = {};
  for (const prop of props) {
    if (!(prop in node)) continue;
    values[prop] = bag[prop];
    const link = STYLE_LINKS[prop];
    if (link !== undefined && typeof bag[link[0]] === 'string')
      styles[link[0]] = bag[link[0]] as string;
  }
  return { values, styles, bindings: await captureBindings(figmaCtx, node, bindingFields) };
};

export const restoreProps = async (node: BaseNode, snapshot: PropsSnapshot): Promise<void> => {
  unbindAdded(node, snapshot.bindings);
  for (const [prop, value] of Object.entries(snapshot.values)) {
    // A paint list holding a PATTERN can only go back through the async setter (see writePaints).
    if ((prop === 'fills' || prop === 'strokes') && hasPattern(value)) {
      // eslint-disable-next-line no-await-in-loop -- at most the two paint lists, in snapshot order
      if (!same(bagOf(node)[prop], value)) await writePaints(node, prop, value as Paint[]);
    } else {
      writeUnlessRebound(
        () => writeBackIfDifferent(node, prop, value),
        (snapshot.bindings[prop] ?? null) !== null,
      );
    }
  }
  await restoreStyleLinks(node, snapshot.styles);
  rebind(node, snapshot.bindings);
};

// ── Text ─────────────────────────────────────────────────────────────────────

/** Every per-run field `getStyledTextSegments` reports and a `setRange*` setter can write back. */
export const SEGMENT_FIELDS = [
  'fontName',
  'fontSize',
  'textCase',
  'textDecoration',
  'textDecorationStyle',
  'textDecorationOffset',
  'textDecorationThickness',
  'textDecorationColor',
  'textDecorationSkipInk',
  'lineHeight',
  'letterSpacing',
  'fills',
  'listOptions',
  'listSpacing',
  'indentation',
  'paragraphIndent',
  'paragraphSpacing',
  'textWrapStyle',
  'hyperlink',
  'textStyleId',
  'fillStyleId',
  'boundVariables',
  'openTypeFeatures',
] as const;

/** Node-level text settings outside the box, restored field by field. */
const TEXT_NODE_PROPS = [
  'textAlignHorizontal',
  'textAlignVertical',
  'leadingTrim',
  'hangingPunctuation',
  'hangingList',
] as const;

/** The box's own settings, captured alongside its size and restored as one by writeTextBox. */
const TEXT_BOX_PROPS = ['textAutoResize', 'textTruncation', 'maxLines'] as const;

/** Typography an EMPTY text node still carries at node level (it has no runs to hold it). */
const EMPTY_TEXT_PROPS = [
  'fontName',
  'fontSize',
  'lineHeight',
  'letterSpacing',
  'textCase',
  'textDecoration',
  'paragraphSpacing',
  'paragraphIndent',
  'fills',
] as const;

/** Typography Figma binds per run (`VariableBindableTextField`). */
const TEXT_BINDABLE_FIELDS: readonly VariableBindableTextField[] = [
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'letterSpacing',
  'lineHeight',
  'paragraphSpacing',
  'paragraphIndent',
];

const nodeBoundText = (text: TextLike): string[] => {
  const bound = (text as { boundVariables?: Record<string, unknown> }).boundVariables ?? {};
  return TEXT_BINDABLE_FIELDS.filter(f => bound[f] !== undefined);
};

/** Every text field a text snapshot puts back — what a text-writing op may touch must be in here. */
export const TEXT_RESTORED_FIELDS: ReadonlySet<string> = new Set([
  'characters',
  ...SEGMENT_FIELDS,
  ...TEXT_NODE_PROPS,
]);

type Segment = Record<string, unknown> & { start: number; end: number };

export interface TextSnapshot {
  characters: string;
  segments: Segment[];
  node: Bag;
  empty: Bag;
  width: number;
  height: number;
  fonts: FontName[];
  /** Text fields the node itself lists as bound (kept apart from its runs' bindings, measured). */
  nodeBound: string[];
  /** The node-level `characters` binding, which a raw characters write drops. */
  characters_binding: BindingSnapshot;
  /** Every variable a run is bound to, by id — resolved at capture (see {@link BindingSnapshot}). */
  variables: Record<string, Variable>;
  /**
   * The character spans `segments` covers, in order, when only part of the text was recorded;
   * absent when it covers the whole text. Characters outside them are neither recorded nor put
   * back, so a write that may reach them cannot be undone with this snapshot.
   */
  spans?: readonly TextSpan[];
  /** Whether the node read no link at all (its hyperlink null, rather than a link or mixed). */
  unlinked: boolean;
}

/** A run of characters, start inclusive and end exclusive, as Figma's range setters take them. */
export interface TextSpan {
  start: number;
  end: number;
}

export const fontsOf = (figmaCtx: typeof figma, text: TextLike): FontName[] =>
  facesToLoad(figmaCtx.mixed, text);

export const loadFonts = async (
  figmaCtx: typeof figma,
  fonts: readonly FontName[],
): Promise<void> => {
  const seen = new Map<string, FontName>();
  for (const f of fonts) seen.set(`${f.family}\u0000${f.style}`, f);
  await Promise.all([...seen.values()].map(async f => figmaCtx.loadFontAsync(f)));
};

const segmentsOf = (text: TextLike, span?: TextSpan): Segment[] =>
  (span === undefined
    ? (text as TextNode).getStyledTextSegments([...SEGMENT_FIELDS])
    : (text as TextNode).getStyledTextSegments(
        [...SEGMENT_FIELDS],
        span.start,
        span.end,
      )) as unknown as Segment[];

/**
 * Record a text node for {@link restoreText}. With `spans`, only the runs inside them are recorded
 * (the node's own settings, box, fonts and bindings always are): reading every run's fields costs
 * time in proportion to the runs read — about 22 ms for 2,000 characters in 50 runs (measured) — so
 * a write confined to a few characters records only those. The caller must pass spans that cover
 * every character its write can reach. A span holding a pattern fill makes it record the whole
 * text, since a pattern goes back as the node's fill, over runs outside the spans too.
 */
export const captureText = async (
  figmaCtx: typeof figma,
  text: TextLike,
  spans?: readonly TextSpan[],
): Promise<TextSnapshot> => {
  const bag = bagOf(text);
  const node: Bag = {};
  for (const k of [...TEXT_NODE_PROPS, ...TEXT_BOX_PROPS]) if (k in text) node[k] = bag[k];
  const empty: Bag = {};
  if (text.characters.length === 0) for (const k of EMPTY_TEXT_PROPS) empty[k] = bag[k];
  let segments: Segment[] = [];
  let recorded: readonly TextSpan[] | undefined;
  if (text.characters.length > 0) {
    if (spans !== undefined) {
      segments = spans.flatMap(span => segmentsOf(text, span));
      recorded = spans;
    }
    if (spans === undefined || segments.some(seg => hasPattern(seg.fills))) {
      segments = segmentsOf(text);
      recorded = undefined;
    }
  }
  // The runs' variables are resolved and their faces loaded HERE, so the restore needs neither
  // call: both are async Figma work that can stall or fail long after the ops have been applied.
  const ids = [
    ...new Set(
      segments.flatMap(seg =>
        Object.values((seg.boundVariables ?? {}) as Bag).map(
          alias => (alias as { id?: unknown }).id,
        ),
      ),
    ),
  ].filter((id): id is string => typeof id === 'string');
  const fonts = fontsOf(figmaCtx, text);
  const [resolved, bindings] = await Promise.all([
    Promise.all(ids.map(async id => resolveVariable(figmaCtx, id))),
    captureBindings(figmaCtx, text, ['characters']),
    loadFonts(figmaCtx, fonts),
  ]);
  return {
    characters: text.characters,
    segments,
    node,
    empty,
    width: text.width,
    height: text.height,
    fonts,
    nodeBound: nodeBoundText(text),
    characters_binding: bindings,
    variables: Object.fromEntries(resolved.map(variable => [variable.id, variable])),
    ...(recorded !== undefined && { spans: recorded }),
    unlinked: (text as { hyperlink?: unknown }).hyperlink === null,
  };
};

/**
 * Per-run fields and the setter that writes each, in the order they are replayed. Called by name:
 * text on a path lacks some of them, and a setter it lacks is a field it never draws.
 */
const RANGE_WRITERS: readonly (readonly [string, string])[] = [
  ['fontName', 'setRangeFontName'],
  ['fontSize', 'setRangeFontSize'],
  ['textCase', 'setRangeTextCase'],
  ['textDecoration', 'setRangeTextDecoration'],
  ['textDecorationStyle', 'setRangeTextDecorationStyle'],
  ['textDecorationOffset', 'setRangeTextDecorationOffset'],
  ['textDecorationThickness', 'setRangeTextDecorationThickness'],
  ['textDecorationColor', 'setRangeTextDecorationColor'],
  ['textDecorationSkipInk', 'setRangeTextDecorationSkipInk'],
  ['lineHeight', 'setRangeLineHeight'],
  ['letterSpacing', 'setRangeLetterSpacing'],
  ['fills', 'setRangeFills'],
  ['listOptions', 'setRangeListOptions'],
  ['listSpacing', 'setRangeListSpacing'],
  ['indentation', 'setRangeIndentation'],
  ['paragraphIndent', 'setRangeParagraphIndent'],
  ['paragraphSpacing', 'setRangeParagraphSpacing'],
  ['textWrapStyle', 'setRangeTextWrapStyle'],
  ['hyperlink', 'setRangeHyperlink'],
];

const hasPattern = (paints: unknown): boolean =>
  Array.isArray(paints) && paints.some(p => (p as { type?: unknown } | null)?.type === 'PATTERN');

/** Decoration details that read null while the run has no decoration — nothing to write then. */
const NULLABLE_DETAILS = new Set([
  'textDecorationStyle',
  'textDecorationOffset',
  'textDecorationThickness',
  'textDecorationColor',
  'textDecorationSkipInk',
]);

/** One entry per character: its run's OpenType features, however the runs happen to be grouped. */
const perChar = (
  segs: readonly { start: number; end: number; openTypeFeatures?: unknown }[],
): string[] =>
  segs.flatMap(seg =>
    Array.from({ length: seg.end - seg.start }, () => JSON.stringify(seg.openTypeFeatures)),
  );

/**
 * Paragraph-scoped fields whose write reaches past the paragraph: over a range that holds a
 * paragraph's "\n" — ending on it, only it, or an empty paragraph — Figma applies the value to the
 * next paragraph as well; stopping short of the "\n" applies it to the whole paragraph and no
 * further (all measured on the raw setters and on the bindings). listOptions and indentation are
 * paragraph-scoped too but stay inside (measured).
 */
const SPILLS_PAST_PARAGRAPH: ReadonlySet<string> = new Set([
  'listSpacing',
  'paragraphIndent',
  'paragraphSpacing',
  'textWrapStyle',
]);

/**
 * The range a paragraph-scoped write covers for a run without reaching the next paragraph: the run
 * short of its closing "\n". Null for a run that is only the "\n" of a paragraph whose other
 * characters are runs of their own, which already carry its value; an empty paragraph has nothing
 * else, so it is written as it is and reaches the next one, which is written after it.
 */
const paragraphRange = (
  characters: string,
  start: number,
  end: number,
): readonly [number, number] | null => {
  if (characters[end - 1] !== '\n') return [start, end];
  if (end - 1 > start) return [start, end - 1];
  const empty = start === 0 || characters[start - 1] === '\n';
  return empty ? [start, end] : null;
};

/** The bindable text fields Figma applies to whole paragraphs, not to the run they are set on. */
const PARAGRAPH_BINDABLE: ReadonlySet<string> = new Set(['paragraphSpacing', 'paragraphIndent']);

const boundIdOf = (seg: Segment, field: string): string | null => {
  const id = ((seg.boundVariables ?? {}) as Record<string, { id?: unknown } | undefined>)[field]
    ?.id;
  return typeof id === 'string' ? id : null;
};

const capturedVariable = (snapshot: TextSnapshot, id: string, field: string): Variable => {
  const variable = snapshot.variables[id];
  if (variable === undefined) throw new Error(`variable ${id} bound to ${field} was not captured`);
  return variable;
};

/**
 * Put back the paragraph spacing and indent bindings, run by run in text order, over the ranges
 * paragraphRange gives. Bound over the run itself, a binding on a run that ended on its paragraph's
 * "\n" also bound the next paragraph (measured, with a valid value as much as an invalid one), and
 * nothing undid it. An empty paragraph still reaches the next one, so in text order each run
 * settles what the one before it spread: a bound run is bound again, and an unbound run a binding
 * reached gets its value back, which takes the binding off.
 */
const restoreParagraphBindings = (text: TextNode, snapshot: TextSnapshot): void => {
  const fields = [...PARAGRAPH_BINDABLE].filter(f =>
    snapshot.segments.some(seg => boundIdOf(seg, f) !== null),
  ) as VariableBindableTextField[];
  for (const seg of snapshot.segments) {
    const range = paragraphRange(snapshot.characters, seg.start, seg.end);
    if (range === null) continue;
    const [start, end] = range;
    for (const field of fields) {
      const id = boundIdOf(seg, field);
      if (id !== null) {
        text.setRangeBoundVariable(start, end, field, capturedVariable(snapshot, id, field));
        continue;
      }
      // Reached by an empty paragraph's binding just before it. A null binding does not take a
      // paragraph binding off (measured); the literal does.
      if (text.getRangeBoundVariable(start, end, field) === null) continue;
      const value = seg[field];
      if (typeof value !== 'number') continue;
      if (field === 'paragraphSpacing') text.setRangeParagraphSpacing(start, end, value);
      else text.setRangeParagraphIndent(start, end, value);
    }
  }
};

/**
 * "No link" written over part of a text leaves the node reading its hyperlink as mixed though no
 * run holds a link; only the same write over the whole text reads null again (both measured). A
 * restore writes it over the runs it recorded — part of the text, under a paragraph snapshot — so
 * when the node read null before and no run holds a link now, it goes over the whole text once
 * more, which changes no run.
 */
const settleNoLink = (figmaCtx: typeof figma, text: TextLike, snapshot: TextSnapshot): void => {
  if (text.type !== 'TEXT' || !snapshot.unlinked || text.characters.length === 0) return;
  if ((text as TextNode).hyperlink !== figmaCtx.mixed) return;
  const runs = (text as TextNode).getStyledTextSegments(['hyperlink']);
  if (runs.every(run => run.hyperlink === null)) {
    (text as TextNode).setRangeHyperlink(0, text.characters.length, null);
  }
};

/**
 * Put a text node back exactly: characters, then every run's raw values, then the styles and
 * variable bindings those runs carried (a style or binding applied last wins over the raw value,
 * which is what they were doing before), then the node-level settings and the box.
 *
 * Returns a note when a run's `openTypeFeatures` could not be put back — that field has no setter,
 * so if rewriting the characters reset it, nothing can restore it.
 */
export const restoreText = async (
  figmaCtx: typeof figma,
  text: TextLike,
  snapshot: TextSnapshot,
): Promise<string | undefined> => {
  // The snapshot's faces were loaded at capture; the node's current ones may be faces the op
  // introduced, and Figma refuses a characters write while any face on the node is unloaded.
  await loadFonts(figmaCtx, fontsOf(figmaCtx, text));
  unbindAdded(text, snapshot.characters_binding);
  if (text.characters !== snapshot.characters) text.characters = snapshot.characters;

  if (snapshot.segments.length === 0) {
    for (const [k, v] of Object.entries(snapshot.empty)) writeIfDifferent(text, k, v);
  }
  // No per-run setter takes a PATTERN paint (measured — setRangeFills refuses it), so patterned
  // runs go back as the node's fill first, and every other run's own fills then overwrite theirs.
  // Figma only ever lays a pattern on text node-wide, so patterned runs share one paint list unless
  // the text was restyled run by run since; then only the first can be put back.
  const patterned = snapshot.segments.filter(seg => hasPattern(seg.fills));
  let patternNote: string | undefined;
  if (patterned.length > 0) {
    await text.setFillsAsync(patterned[0]!.fills as Paint[]);
    if (patterned.some(seg => !same(seg.fills, patterned[0]!.fills))) {
      patternNote = `text ${text.id} had runs with different pattern fills; only the first was put back`;
    }
  }
  const bag = text as unknown as Bag;
  // Text on a path draws no paragraph spacing or indent, so only a TEXT node needs the in-order pass.
  const inOrder =
    text.type === 'TEXT' &&
    snapshot.segments.some(seg => [...PARAGRAPH_BINDABLE].some(f => boundIdOf(seg, f) !== null));
  for (const seg of snapshot.segments) {
    for (const [field, setter] of RANGE_WRITERS) {
      const value = seg[field];
      // A decoration detail reads null while it does not apply; a null hyperlink is "no link" and
      // must be written — rewriting the characters spreads the first run's link to every run.
      if (value === undefined || (value === null && NULLABLE_DETAILS.has(field))) continue;
      if (field === 'fills' && hasPattern(value)) continue;
      const write = bag[setter];
      if (typeof write !== 'function') continue;
      // On a path, a run field written back unchanged becomes an override of its own — an instance
      // sublayer gained a `hyperlink` mark from a null written over null (measured) — where on TEXT
      // it is part of the run styling the restore is reproducing. So a path skips what is already
      // so, read the way the snapshot was (getRangeHyperlink reads a path's link unreliably).
      if (text.type === 'TEXT_PATH') {
        const current = (text as unknown as TextNode).getStyledTextSegments(
          [field as (typeof SEGMENT_FIELDS)[number]],
          seg.start,
          seg.end,
        ) as unknown as Bag[];
        if (current.length === 1 && same(current[0]![field], value)) continue;
      }
      const range =
        text.type === 'TEXT' && SPILLS_PAST_PARAGRAPH.has(field)
          ? paragraphRange(snapshot.characters, seg.start, seg.end)
          : ([seg.start, seg.end] as const);
      if (range === null) continue;
      // A field this run binds goes back through the binding below, so a literal Figma refuses
      // for it is skipped (see writeUnlessRebound).
      const runBindings = (seg.boundVariables ?? {}) as Bag;
      writeUnlessRebound(
        () =>
          (write as (start: number, end: number, value: unknown) => void).call(
            text,
            range[0],
            range[1],
            value,
          ),
        (BINDINGS_OF_FIELD[field] ?? []).some(
          f => typeof (runBindings[f] as { id?: unknown } | undefined)?.id === 'string',
        ),
      );
    }
  }
  // A node-level text binding is recorded apart from the runs it drives: writing every run's raw
  // value back leaves the node still listing it (measured). Drop what the snapshot did not list,
  // before the runs' own bindings go back.
  const stale = nodeBoundText(text).filter(f => !snapshot.nodeBound.includes(f));
  for (const field of stale) text.setBoundVariable(field as VariableBindableTextField, null);
  /* eslint-disable no-await-in-loop -- style setters and bindings resolve in run order */
  for (const seg of snapshot.segments) {
    // The async style setters are slow in a live file (seconds, not milliseconds), so each is only
    // called where the replay above actually left the run's style different from the snapshot.
    const textStyleId = seg.textStyleId as string;
    if (text.getRangeTextStyleId(seg.start, seg.end) !== textStyleId) {
      await text.setRangeTextStyleIdAsync(seg.start, seg.end, textStyleId);
    }
    const fillStyleId = seg.fillStyleId as string;
    if (text.getRangeFillStyleId(seg.start, seg.end) !== fillStyleId) {
      await text.setRangeFillStyleIdAsync(seg.start, seg.end, fillStyleId);
    }
    for (const [field, alias] of Object.entries((seg.boundVariables ?? {}) as Bag)) {
      const id = (alias as { id?: unknown }).id;
      if (typeof id !== 'string' || (inOrder && PARAGRAPH_BINDABLE.has(field))) continue;
      text.setRangeBoundVariable(
        seg.start,
        seg.end,
        field as VariableBindableTextField,
        capturedVariable(snapshot, id, field),
      );
    }
  }
  /* eslint-enable no-await-in-loop */
  if (inOrder) restoreParagraphBindings(text as TextNode, snapshot);

  rebind(text, snapshot.characters_binding);
  settleNoLink(figmaCtx, text, snapshot);

  for (const k of TEXT_NODE_PROPS) writeIfDifferent(text, k, snapshot.node[k]);
  // The box — size, auto-resize and line clamp — is coupled, so it is restored as one: written a
  // field at a time, a mode written back cleared the clamp before it, and a same-size resize left
  // auto height on. Text on a path has no box, and so no snapshot of one.
  const notes = patternNote === undefined ? [] : [patternNote];
  const autoResize = snapshot.node.textAutoResize as TextNode['textAutoResize'] | undefined;
  if (text.type === 'TEXT' && autoResize !== undefined) {
    const maxLines = snapshot.node.maxLines as number | null;
    writeTextBox(
      text,
      {
        autoResize: isAutoSized(autoResize)
          ? (autoResize as 'HEIGHT' | 'WIDTH_AND_HEIGHT')
          : 'NONE',
        width: snapshot.width,
        height: snapshot.height,
        truncation: snapshot.node.textTruncation as TextNode['textTruncation'],
        maxLines,
      },
      (w, h) => text.resizeWithoutConstraints(w, h),
    );
    // A fixed box shows a maxLines only as the one its fixing resize carried over, which no write
    // brings back (measured) — so a snapshot with one says so rather than claim it.
    if (text.maxLines !== maxLines) {
      notes.push(
        `text ${text.id} is back as a fixed box without its maxLines ${String(maxLines)} — Figma ` +
          'shows a line count only on auto-sized text, and no write brings one back on a fixed box',
      );
    }
    // The sides the box holds — both of a fixed one, the width of auto height — come back only by a
    // resize, which Figma ignores on most layers inside an instance (measured): said, not claimed.
    const fixed = !isAutoSized(autoResize);
    if (
      autoResize !== 'WIDTH_AND_HEIGHT' &&
      !(sameSize(text.width, snapshot.width) && (!fixed || sameSize(text.height, snapshot.height)))
    ) {
      const was = fixed ? `${snapshot.width} × ${snapshot.height}` : `${snapshot.width} wide`;
      const is = fixed ? `${text.width} × ${text.height}` : `${text.width} wide`;
      notes.push(
        `text ${text.id} is back at ${is}, not the ${was} it had — Figma did not apply the resize ` +
          'that would put it back',
      );
    }
  }

  if (snapshot.segments.length > 0) {
    // Compared per character: the snapshot's runs split on every field, a fresh read on one, so
    // run boundaries alone would differ even when every character's features match.
    const now =
      snapshot.spans === undefined
        ? text.getStyledTextSegments(['openTypeFeatures'])
        : snapshot.spans.flatMap(span =>
            text.getStyledTextSegments(['openTypeFeatures'], span.start, span.end),
          );
    const drifted = !same(perChar(now), perChar(snapshot.segments));
    if (drifted) {
      notes.push(
        `text ${text.id} keeps changed OpenType features (Figma exposes no setter to restore them)`,
      );
    }
  }
  return notes.length > 0 ? notes.join('; ') : undefined;
};

// ── Geometry & placement ─────────────────────────────────────────────────────

const inFlow = (node: SceneNode): boolean => {
  const parent = node.parent as (BaseNode & { layoutMode?: string }) | null;
  return (
    parent !== null &&
    typeof parent.layoutMode === 'string' &&
    parent.layoutMode !== 'NONE' &&
    (node as { layoutPositioning?: string }).layoutPositioning !== 'ABSOLUTE'
  );
};

/**
 * A GROUP / BOOLEAN_OPERATION / repeat group's box is derived from its children; it is never
 * written directly. Resizing a repeat group rescales its content, and resizing it back does not
 * (measured: 20 → 100 → 33.3 px), so its children are what goes back.
 */
const derivedBox = (node: BaseNode): boolean =>
  node.type === 'GROUP' || node.type === 'BOOLEAN_OPERATION' || node.type === 'TRANSFORM_GROUP';

const MIN_MAX = ['minWidth', 'maxWidth', 'minHeight', 'maxHeight'] as const;
/** The primitives `layoutSizingHorizontal/Vertical` are shorthand for — written directly. */
const SIZING = [
  'layoutGrow',
  'layoutAlign',
  'primaryAxisSizingMode',
  'counterAxisSizingMode',
] as const;
const GRID_CHILD = [
  'gridRowSpan',
  'gridColumnSpan',
  'gridChildHorizontalAlign',
  'gridChildVerticalAlign',
] as const;

export interface GeometrySnapshot {
  id: string;
  width: number;
  height: number;
  transform: Transform;
  layout: Bag;
  grid: { row: number; column: number } | null;
}

/**
 * A child of a ROW_AUTO_FLOW grid sits in the cell its layer order gives it, and Figma refuses to
 * place it directly (measured). Its cell is the order's to restore, not its own: it is neither
 * captured nor written while the grid flows — every op snapshots before the first one runs, so an
 * earlier reorder leaves a later snapshot's cell stale, and writing it failed the rollback.
 */
const flowsIntoCells = (node: SceneNode): boolean =>
  (node.parent as { gridItemsPositioning?: unknown } | null)?.gridItemsPositioning ===
  'ROW_AUTO_FLOW';

export const captureGeometry = (node: SceneNode): GeometrySnapshot => {
  const bag = bagOf(node);
  const layout: Bag = {};
  for (const k of [
    ...MIN_MAX,
    'layoutPositioning',
    ...SIZING,
    'textAutoResize',
    'constraints',
    ...GRID_CHILD,
  ]) {
    if (k in node) layout[k] = bag[k];
  }
  // A text box's clamp goes with its mode: a mode written back alone cleared it (measured).
  if (node.type === 'TEXT') {
    layout.textTruncation = node.textTruncation;
    layout.maxLines = node.maxLines;
  }
  const parent = node.parent as (BaseNode & { layoutMode?: string }) | null;
  const grid =
    parent?.layoutMode === 'GRID' && !flowsIntoCells(node) && 'gridRowAnchorIndex' in node
      ? { row: bag.gridRowAnchorIndex as number, column: bag.gridColumnAnchorIndex as number }
      : null;
  return {
    id: node.id,
    width: node.width,
    height: node.height,
    transform: node.relativeTransform,
    layout,
    grid,
  };
};

/**
 * Put a node's box back. Bounds first, so they cannot clamp the size; positioning next, since a
 * position only means anything once the node is ABSOLUTE again. Then the sizing primitives, BEFORE
 * the size: a size written while the node is still FILL/STRETCH is overridden by the layout
 * (measured — a node stretched to 100 kept 100 when 40 was written first and its stretch undone
 * after). Writing a size turns auto-sizing off (a text node's auto-resize, measured), so the
 * primitives go back once more after it. The transform last, and only where the position is the
 * node's own rather than the layout's.
 */
export const restoreGeometry = (node: SceneNode, snapshot: GeometrySnapshot): void => {
  const L = snapshot.layout;
  const restoreSizing = (): void => {
    for (const k of SIZING) if (k in L) writeIfDifferent(node, k, L[k]);
    if ('textAutoResize' in L) writeIfDifferent(node, 'textAutoResize', L.textAutoResize);
  };
  for (const k of MIN_MAX) if (k in L) writeIfDifferent(node, k, L[k]);
  if ('layoutPositioning' in L) writeIfDifferent(node, 'layoutPositioning', L.layoutPositioning);
  if (node.type === 'TEXT' && 'textTruncation' in L) {
    // A text box's size, mode and clamp are coupled, so they go back as one; the sizing modes
    // around it go back first, and again after, in case the box's resizes moved them.
    for (const k of SIZING) if (k in L) writeIfDifferent(node, k, L[k]);
    const autoResize = L.textAutoResize as TextNode['textAutoResize'];
    writeTextBox(
      node,
      {
        autoResize: isAutoSized(autoResize)
          ? (autoResize as 'HEIGHT' | 'WIDTH_AND_HEIGHT')
          : 'NONE',
        width: snapshot.width,
        height: snapshot.height,
        truncation: L.textTruncation as TextNode['textTruncation'],
        maxLines: L.maxLines as number | null,
      },
      (w, h) => node.resizeWithoutConstraints(w, h),
    );
    for (const k of SIZING) if (k in L) writeIfDifferent(node, k, L[k]);
  } else {
    restoreSizing();
    if (!derivedBox(node) && (node.width !== snapshot.width || node.height !== snapshot.height)) {
      (node as LayoutMixin).resizeWithoutConstraints(snapshot.width, snapshot.height);
      restoreSizing();
    }
  }
  if (!inFlow(node) && !derivedBox(node) && !same(node.relativeTransform, snapshot.transform)) {
    (node as LayoutMixin).relativeTransform = snapshot.transform;
  }
  if ('constraints' in L) writeIfDifferent(node, 'constraints', L.constraints);
  const bag = bagOf(node);
  if (
    snapshot.grid !== null &&
    !flowsIntoCells(node) &&
    (bag.gridRowAnchorIndex !== snapshot.grid.row ||
      bag.gridColumnAnchorIndex !== snapshot.grid.column)
  ) {
    (node as unknown as GridChildrenMixin).setGridChildPosition(
      snapshot.grid.row,
      snapshot.grid.column,
    );
  }
  for (const k of GRID_CHILD) if (k in L) writeIfDifferent(node, k, L[k]);
};

// ── Layout drift ─────────────────────────────────────────────────────────────

/** Snapshot of every box a size change can move by constraints, within the affected region. */
export type LayoutScope = GeometrySnapshot[];

/**
 * The regions already walked, by their top node, for ops that capture together: nothing is written
 * between them, so each would read the same boxes. 300 text ops on one list walked that list 300
 * times, 2.4–5 s of the batch (measured). Never kept past the first write.
 */
export type LayoutWalks = Map<
  string,
  { node: SceneNode; id: string; owned?: boolean; geometry?: GeometrySnapshot }[]
>;

const isAutoLayout = (node: BaseNode | null | undefined): boolean =>
  node !== null &&
  node !== undefined &&
  typeof (node as { layoutMode?: unknown }).layoutMode === 'string' &&
  (node as { layoutMode: string }).layoutMode !== 'NONE';

/** A node Figma sizes/places from its parent by constraints — or whose box is not derived at all. */
const ownsBox = (node: SceneNode): boolean =>
  !inFlow(node) && !derivedBox(node) && !node.id.startsWith('I') && 'relativeTransform' in node;

/** A child its auto-layout parent places: shown, and not taken out of the flow. */
const inLayoutFlow = (c: SceneNode): boolean =>
  c.visible && !('layoutPositioning' in c && c.layoutPositioning === 'ABSOLUTE');

/**
 * An auto-layout frame that hugs keeps the size it last had wherever the layout has nothing to
 * derive that size from, so its size is the snapshot's to put back, in the flow or not. Two cases,
 * measured on frames resized and set to hug again:
 *
 * - Nothing visible in its flow: an empty row 100 wide that a 50-wide node moved through stayed 50,
 *   and so did a row whose only layer was hidden or absolute; a row with a layer in its flow went
 *   back to fit it.
 * - A layer in its flow that FILLs the axis it hugs along: a row resized to 200 stayed 200 and its
 *   FILL child took the rest, where a row whose children were fixed, or filled only across, went
 *   back to fit them (a column the same, along its height; a grid went back too). This is how a
 *   FILL child moved out and back came back 1 wide: the row shrank while it was away, kept that
 *   size, and the child filled what was left — the row's size put back gave the child its 50
 *   again.
 */
export const keepsLastSize = (node: BaseNode): boolean => {
  if (!isAutoLayout(node) || node.id.startsWith('I')) return false;
  const frame = node as FrameNode;
  const hugsAcross = frame.layoutSizingHorizontal === 'HUG';
  const hugsDown = frame.layoutSizingVertical === 'HUG';
  if (!hugsAcross && !hugsDown) return false;
  const along =
    frame.layoutMode === 'HORIZONTAL' && hugsAcross
      ? 'layoutSizingHorizontal'
      : frame.layoutMode === 'VERTICAL' && hugsDown
        ? 'layoutSizingVertical'
        : null;
  // One pass, each child read as little as it takes: these frames sit on every op's climb.
  let flowSeen = false;
  for (const c of frame.children) {
    if (along !== null && (c as Partial<LayoutMixin>)[along] === 'FILL') {
      if (inLayoutFlow(c)) return true;
    } else if (!flowSeen && inLayoutFlow(c)) {
      if (along === null) return false;
      flowSeen = true;
    }
  }
  return !flowSeen;
};

/**
 * An op that changes one box can move others: a HUG frame grows with its content, its FILL siblings
 * give way, and constrained children of every resized frame are pushed — lossily once squeezed. The
 * region that can move is the node's layout-coupled ancestry (climb while the parent is
 * auto-layout) and everything below its top; snapshot each box in it that is placed by constraints.
 * In-flow boxes are re-derived by the layout, and instance sublayers by their main, so neither is
 * recorded — except a hugging frame whose size the layout cannot re-derive (see keepsLastSize).
 * That size moves only when what is inside the frame does, so such a frame is one the op reaches or
 * one above it, and only the climb is looked at for them: across a whole tree the check cost a
 * rollback three times its time (measured — 55 ms to 174 ms on 1,000 cells, half of them empty
 * frames).
 */
export const captureLayoutScope = async (
  figmaCtx: typeof figma,
  ids: readonly string[],
  walks: LayoutWalks = new Map(),
): Promise<LayoutScope> => {
  const roots = new Map<string, SceneNode>();
  // The climb itself: each node the op reaches and the coupled frames above it.
  const climbed = new Set<string>();
  const nodes = await Promise.all(ids.map(async id => figmaCtx.getNodeByIdAsync(id)));
  for (const node of nodes) {
    if (node === null || !('parent' in node) || node.type === 'PAGE' || node.type === 'DOCUMENT')
      continue;
    let top = node as SceneNode;
    climbed.add(top.id);
    while (isAutoLayout(top.parent) && top.parent!.type !== 'PAGE') {
      top = top.parent as SceneNode;
      climbed.add(top.id);
    }
    roots.set(top.id, top);
  }
  const scope: LayoutScope = [];
  const seen = new Set<string>();
  for (const root of roots.values()) {
    let walk = walks.get(root.id);
    if (walk === undefined) {
      const all: SceneNode[] = [root];
      if ('findAll' in root) all.push(...(root as ChildrenMixin).findAll(() => true));
      walk = all.map(node => ({ node, id: node.id }));
      walks.set(root.id, walk);
    }
    for (const box of walk) {
      if (seen.has(box.id)) continue;
      box.owned ??= ownsBox(box.node);
      if (!box.owned && !(climbed.has(box.id) && keepsLastSize(box.node))) continue;
      seen.add(box.id);
      box.geometry ??= captureGeometry(box.node);
      scope.push(box.geometry);
    }
  }
  return scope;
};

/**
 * Put back every recorded box that drifted. Two passes: restoring one box can re-derive a HUG
 * ancestor and push an already-restored constrained sibling again; the second pass settles it.
 */
export const restoreLayoutDrift = async (
  figmaCtx: typeof figma,
  scope: LayoutScope,
): Promise<void> => {
  if (scope.length === 0) return;
  const nodes = await Promise.all(scope.map(async s => figmaCtx.getNodeByIdAsync(s.id)));
  for (let pass = 0; pass < 2; pass += 1) {
    scope.forEach((snap, i) => {
      const node = nodes[i] as SceneNode | null;
      if (node === null || node.removed) return;
      if (
        node.width !== snap.width ||
        node.height !== snap.height ||
        !same(node.relativeTransform, snap.transform)
      ) {
        restoreGeometry(node, snap);
      }
    });
  }
};

// ── Placement in the tree ────────────────────────────────────────────────────

export interface Placement {
  parentId: string;
  geometry: GeometrySnapshot;
  name: string;
}

export const capturePlacement = (node: SceneNode): Placement => {
  if (node.parent === null) throw new Error(`node ${node.id} has no parent`);
  return { parentId: node.parent.id, geometry: captureGeometry(node), name: node.name };
};

/** A container's child order, by id. */
export const captureOrder = (parent: BaseNode & ChildrenMixin): string[] =>
  parent.children.map(c => c.id);

/**
 * Rebuild `ids` as the leading children of `parentId`, in order. Placing ascending is what makes
 * `insertChild` unambiguous: each node moves to an index at or before where it sits, so its own
 * removal never shifts the target (measured: insertChild counts the index before removing the
 * node). Nodes that are not in `ids` — e.g. one a later op created and whose own undo removes it —
 * end up after them.
 */
export const restoreOrder = async (
  figmaCtx: typeof figma,
  parentId: string,
  ids: readonly string[],
): Promise<void> => {
  const parent = (await nodeOrThrow(figmaCtx, parentId, 'restore order')) as BaseNode &
    ChildrenMixin;
  const nodes = await Promise.all(ids.map(async id => nodeOrThrow(figmaCtx, id, 'restore order')));
  nodes.forEach((node, pos) => {
    if (parent.children[pos]?.id !== node.id) parent.insertChild(pos, node as SceneNode);
  });
};
