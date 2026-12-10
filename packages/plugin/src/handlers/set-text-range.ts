import type { MutateResult, SerializedLineHeight, SerializedPaint } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';
import { captureText, restoreText, type TextSnapshot, type TextSpan } from './batch-snapshot.js';
import { checkedBindings, toFigmaPaintsBound } from './bindings.js';
import { toFigmaFontName, toFigmaLineHeight } from './convert.js';
import { putBackOnFailure } from './put-back.js';
import { isTextLike, NOT_ON_A_PATH, unsupportedOnPath } from './text-like.js';
import { captionHint } from './text-sublayer.js';

interface RangeInput {
  start: number;
  end: number;
  fontName?: Record<string, unknown>;
  fontSize?: number;
  fills?: SerializedPaint[];
  textDecoration?: string;
  textCase?: string;
  lineHeight?: SerializedLineHeight;
  letterSpacing?: { unit: string; value: number };
  hyperlink?: { type: string; value: string } | null;
  listOptions?: string;
  indentation?: number;
  textWrapStyle?: string;
  textStyleId?: string;
  fillStyleId?: string;
  boundVariables?: Record<string, string | null>;
}

/**
 * The characters a set of ranges can restyle: each range widened to the whole paragraphs it
 * touches, then merged. Most run fields stay inside their range, but the paragraph-scoped ones —
 * listOptions, indentation, textWrapStyle, and a paragraphSpacing or paragraphIndent binding —
 * restyle every paragraph the range touches. A paragraph ends with its "\n", and a range that ends
 * on that "\n" restyles the paragraph after it as well; a range that starts a paragraph does not
 * reach back. Nothing reaches further (measured for every field and binding this tool writes, on
 * ranges inside, across and at the edges of paragraphs, and around empty and leading paragraphs).
 */
export const paragraphsOf = (
  characters: string,
  ranges: readonly { start: number; end: number }[],
): TextSpan[] => {
  const widened = ranges
    .map(({ start, end }) => {
      // lastIndexOf clamps a negative fromIndex to 0, which would find a "\n" at 0 for start 0.
      const from = start === 0 ? 0 : characters.lastIndexOf('\n', start - 1) + 1;
      let to = characters.indexOf('\n', end) + 1 || characters.length;
      // An empty paragraph's restore reaches the paragraph after it (see restoreText), so a span
      // that would end on one takes in what follows, up to a paragraph with characters of its own.
      while (to < characters.length && characters[to - 2] === '\n') {
        to = characters.indexOf('\n', to) + 1 || characters.length;
      }
      return { start: from, end: to };
    })
    .toSorted((a, b) => a.start - b.start);
  const merged: TextSpan[] = [];
  for (const span of widened) {
    const last = merged.at(-1);
    if (last !== undefined && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
};

/**
 * Style character ranges of a TEXT node — the write-side mirror of a read segment. Every per-run
 * property maps to its setRange* method; ranges apply in array order so a later range overrides an
 * earlier one where they overlap. Fonts are loaded up front (all fonts already on the node plus any
 * target fontName), since every range mutation requires the affected fonts loaded — exactly like
 * set_text_properties, but per range. Style-id / variable bindings use the async setters and
 * resolve the variable id to a Variable (like bind_variable_to_node); binding is applied last so it
 * wins over a direct value on the same field.
 */
export const createSetTextRangeHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as { nodeId?: unknown; ranges?: unknown };
    if (typeof p.nodeId !== 'string') {
      throw new TypeError('set_text_range: nodeId must be a string');
    }
    if (!Array.isArray(p.ranges)) {
      throw new TypeError('set_text_range: ranges must be an array');
    }

    const node = await figmaCtx.getNodeByIdAsync(p.nodeId);
    if (!isTextLike(node)) {
      throw new Error(
        `set_text_range: node ${p.nodeId} is not a TEXT node or text on a path${captionHint(node)}`,
      );
    }
    const len = node.characters.length;

    const ranges = p.ranges as RangeInput[];
    // Text on a path accepts these per run and never draws them (measured), so they are refused up
    // front instead of answering ok for a change nobody will see.
    if (node.type === 'TEXT_PATH') {
      const missing = new Set<string>();
      for (const r of ranges) {
        for (const field of unsupportedOnPath(r as unknown as Record<string, unknown>)) {
          missing.add(field);
        }
        for (const field of Object.keys(r.boundVariables ?? {})) {
          if (NOT_ON_A_PATH.has(field)) missing.add(field);
        }
      }
      if (missing.size > 0) {
        throw new Error(
          `set_text_range: ${p.nodeId} is text on a path, which does not draw ` +
            `${[...missing].join(', ')}`,
        );
      }
    }
    // Every per-run setter used below exists on both node types; the ones a path lacks were
    // refused above.
    const text = node as TextNode;
    // Validate every range up front so a bad range fails before any partial mutation.
    for (const r of ranges) {
      if (typeof r.start !== 'number' || typeof r.end !== 'number') {
        throw new TypeError('set_text_range: each range needs numeric start and end');
      }
      if (r.start < 0 || r.end > len || r.start >= r.end) {
        throw new RangeError(
          `set_text_range: range ${r.start}–${r.end} is out of bounds or empty (text length ${len})`,
        );
      }
      // Each id a string, or null to unbind: anything else used to be taken as null, unbinding
      // the run while answering ok (measured on main).
      checkedBindings(r.boundVariables, `range ${r.start}–${r.end}'s `, 'set_text_range', true);
    }

    // Every range mutation needs the fonts it touches loaded. Load all fonts currently on the node
    // plus any target fontName a range assigns, deduped, before mutating. getRangeAllFontNames
    // returns a non-extensible (frozen) array in Figma's runtime, so copy into a fresh array before
    // pushing the target fonts (a plain push throws "object is not extensible").
    const fonts: FontNameInput[] = [
      ...(len > 0 ? text.getRangeAllFontNames(0, len) : [text.fontName as FontName]),
    ];
    // Rebuilt once here, then reused for both the preload and the write below, so a malformed
    // fontName is rejected before any range mutates rather than partway through the loop.
    const rangeFonts = new Map<RangeInput, FontNameInput>();
    for (const r of ranges) {
      if (r.fontName === undefined) continue;
      const font = toFigmaFontName(r.fontName);
      rangeFonts.set(r, font);
      fonts.push(font);
    }
    const seen = new Set<string>();
    // Deduped on family + style alone, deliberately: loading is per face, and variation values
    // affect what gets rendered rather than what gets loaded. A style-less input loads the whole
    // family, so it gets its own key rather than colliding with a named instance of it.
    const uniqueFonts = fonts.filter(f => {
      const key = `${f.family} ${f.style ?? '*'}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    await Promise.all(uniqueFonts.map(f => figmaCtx.loadFontAsync(f)));

    // Ranges apply one after another, and Figma can refuse one after the earlier ones have landed —
    // a style or variable that does not exist, a variable of the wrong type for its field, a size
    // below 1, a link to a missing node (all measured). The text is snapshot first — batch's own
    // snapshot for a text (every run's style, its variables and fonts) — and put back on a refusal.
    // If the snapshot cannot be taken the call goes ahead as before, without the put-back.
    let before: TextSnapshot | null = null;
    try {
      before = await captureText(figmaCtx, text, paragraphsOf(text.characters, ranges));
    } catch {
      before = null;
    }

    await putBackOnFailure(
      async () => {
        /* eslint-disable no-await-in-loop -- ranges apply in order (a later range overrides an
           earlier one on overlap), and within a range the async style/variable bindings must land
           after the direct values, so these awaits are intentionally sequential. */
        for (const r of ranges) {
          const { start, end } = r;
          // Direct values first.
          const font = rangeFonts.get(r);
          if (font !== undefined) text.setRangeFontName(start, end, font);
          if (r.fontSize !== undefined) text.setRangeFontSize(start, end, r.fontSize);
          // A run's paints carry their own bindings, exactly like a node's — distinct from the
          // range-level `boundVariables` applied below, which binds a field on the run itself.
          if (r.fills !== undefined) {
            text.setRangeFills(
              start,
              end,
              await toFigmaPaintsBound(figmaCtx, r.fills, 'set_text_range'),
            );
          }
          if (r.textDecoration !== undefined) {
            text.setRangeTextDecoration(start, end, r.textDecoration as TextDecoration);
          }
          if (r.textCase !== undefined) text.setRangeTextCase(start, end, r.textCase as TextCase);
          if (r.lineHeight !== undefined) {
            text.setRangeLineHeight(start, end, toFigmaLineHeight(r.lineHeight));
          }
          if (r.letterSpacing !== undefined) {
            text.setRangeLetterSpacing(start, end, r.letterSpacing as LetterSpacing);
          }
          if (r.hyperlink !== undefined) {
            text.setRangeHyperlink(start, end, r.hyperlink as HyperlinkTarget | null);
          }
          if (r.listOptions !== undefined) {
            text.setRangeListOptions(start, end, {
              type: r.listOptions as TextListOptions['type'],
            });
          }
          if (r.indentation !== undefined) text.setRangeIndentation(start, end, r.indentation);
          // Paragraph-scoped, unlike every other field here: Figma applies it to whole paragraphs
          // the range touches, so a range covering one character still restyles that character's
          // paragraph.
          if (r.textWrapStyle !== undefined) {
            text.setRangeTextWrapStyle(start, end, r.textWrapStyle as TextWrapStyle);
          }
          // Design-system bindings: shared styles (async setters), then variable bindings last so a
          // bound variable wins over a direct value set on the same field above. The face this
          // style carries is not preloaded above, and does not need to be — the async style-id
          // setters load what they need themselves (see apply-style-to-node.ts, where the same
          // thing was checked against a real file with nothing loaded at all).
          if (r.textStyleId !== undefined)
            await text.setRangeTextStyleIdAsync(start, end, r.textStyleId);
          if (r.fillStyleId !== undefined)
            await text.setRangeFillStyleIdAsync(start, end, r.fillStyleId);
          if (r.boundVariables !== undefined && r.boundVariables !== null) {
            for (const [field, variableId] of Object.entries(r.boundVariables)) {
              let variable: Variable | null = null;
              if (typeof variableId === 'string') {
                variable = await figmaCtx.variables.getVariableByIdAsync(variableId);
                if (variable === null) {
                  throw new Error(`set_text_range: variable ${variableId} not found`);
                }
              }
              if (field === 'fills') {
                // A colour binding lives on the paint, not the node/run — setRangeBoundVariable
                // rejects `fills`. Bind the variable onto the run's current fill via
                // setBoundVariableForPaint (the range analogue of bind_variable_to_paint),
                // preserving its colour, and write it back.
                const current = text.getRangeFills(start, end);
                const base: SolidPaint =
                  Array.isArray(current) && current[0]?.type === 'SOLID'
                    ? current[0]
                    : { type: 'SOLID', color: { r: 0, g: 0, b: 0 } };
                const bound = figmaCtx.variables.setBoundVariableForPaint(base, 'color', variable);
                text.setRangeFills(start, end, [bound]);
              } else {
                text.setRangeBoundVariable(
                  start,
                  end,
                  field as VariableBindableTextField,
                  variable,
                );
              }
            }
          }
        }
        /* eslint-enable no-await-in-loop */
      },
      before === null ? null : async () => restoreText(figmaCtx, text, before!),
      'text',
    );

    const result: MutateResult = { ok: true, nodeId: text.id };
    return result;
  };
