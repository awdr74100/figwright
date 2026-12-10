import type {
  SerializedBindings,
  SerializedEffect,
  SerializedLayoutGrid,
  SerializedPaint,
} from '@figwright/shared';

import { toFigmaEffect, toFigmaLayoutGrid } from './convert.js';
import { toFigmaPaint } from './set-fills.js';

// Write side of the variable bindings serializePaint / serializeEffect / serializeLayoutGrid read
// (issue #164). Without this a read → edit → write round trip replaces a token reference with the
// frozen literal sitting next to it, and the style silently stops tracking its variable.
//
// Figma will happily accept a binding embedded in a plain object literal — that is the only way to
// bind a gradient stop, which has no setter — but measured against a live file, that path validates
// almost nothing: an id matching no variable, and a variable of the wrong resolved type, are both
// taken without complaint and then render as white. So bindings go through the official
// `setBoundVariableFor*` setters wherever one exists, which reject both, and the one case with no
// setter (a gradient stop) is checked here instead.
//
// Each function resolves every id first and only then builds the result, so a bad id throws before
// anything reaches the document rather than leaving a half-written node or a half-built style.

/** A serialized object's bindings, or undefined when it carries none. */
const bindingsOf = (src: unknown): SerializedBindings | undefined => {
  const raw = (src as { boundVariables?: unknown }).boundVariables;
  return typeof raw === 'object' && raw !== null ? (raw as SerializedBindings) : undefined;
};

/** A value as an error shows it: as JSON, so an object reads as itself, not "[object Object]". */
const shown = (value: unknown): string => {
  if (value === undefined) return 'nothing';
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

/**
 * Check one binding's variable id before anything is looked up or written: a non-empty string, as
 * the schema has it (`{ field: variableId }`) and as every read reports it. Anything else used to
 * be looked up as it was (measured on main): Figma's own `{ type: 'VARIABLE_ALIAS', id }` failed as
 * "variable [object Object] not found", a number as "variable 5", an empty id as "variable not
 * found"; set_text_range took any of them as null and unbound the run while answering ok; a text
 * style failed inside Figma with "Expected node, got undefined"; and a one-element array was looked
 * up as its string and bound — by accident of coercion, which no other shape survives. `unbind`
 * admits null, which set_text_range and the text styles take as "unbind this field".
 */
export const checkVariableId = (
  value: unknown,
  at: string,
  where: string,
  unbind = false,
): void => {
  if (typeof value === 'string' && value !== '') return;
  if (unbind && value === null) return;
  const alias =
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'VARIABLE_ALIAS';
  throw new TypeError(
    `${where}: ${at} must be a variable id such as "VariableID:5:12"` +
      `${unbind ? ', or null to unbind' : ''} — got ${shown(value)}` +
      `${alias ? ' (pass the alias’s id on its own)' : ''}`,
  );
};

/**
 * A `boundVariables` record as given, checked. Absent or null means no binding — what an effect's
 * and a layout grid's always meant; a paint's and a text run's used to fail on null as "cannot
 * convert to object". Anything else must be an object of variable ids: a number used to be taken as
 * no binding while answering ok, and a string was walked character by character as fields.
 */
export const checkedBindings = (
  raw: unknown,
  at: string,
  where: string,
  unbind = false,
): Record<string, unknown> | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(
      `${where}: ${at}boundVariables must be an object of { field: variableId } — got ${shown(raw)}`,
    );
  }
  for (const [field, id] of Object.entries(raw)) {
    checkVariableId(id, `${at}boundVariables.${field}`, where, unbind);
  }
  return raw as Record<string, unknown>;
};

/**
 * Every variable id a serialized array references, in the order encountered, each checked first.
 * Read defensively because only some members of the paint union declare `boundVariables` at all —
 * an IMAGE or PATTERN paint has no bindable field. `label` names an item in the error.
 */
const idsIn = (
  sources: readonly unknown[],
  where: string,
  label: (i: number) => string,
): string[] =>
  sources.flatMap((src, i) =>
    Object.values(
      checkedBindings((src as { boundVariables?: unknown }).boundVariables, label(i), where) ?? {},
    ),
  ) as string[];

/**
 * Resolve ids → Variables, failing loudly on the first that resolves to nothing. Figma does not do
 * this for us on the literal path: an unknown id is stored as-is and the value renders white, which
 * is exactly the silent breakage this turns into an error.
 */
export const resolveVariables = async (
  figmaCtx: typeof figma,
  ids: readonly string[],
  where: string,
): Promise<Map<string, Variable>> => {
  const unique = [...new Set(ids)];
  const resolved = await Promise.all(
    unique.map(async id => figmaCtx.variables.getVariableByIdAsync(id)),
  );
  const table = new Map<string, Variable>();
  for (const [i, variable] of resolved.entries()) {
    const id = unique[i] as string;
    if (variable === null) throw new Error(`${where}: variable ${id} not found`);
    table.set(id, variable);
  }
  return table;
};

export const variableFor = (table: ReadonlyMap<string, Variable>, id: string): Variable =>
  table.get(id) as Variable;

/**
 * Bind a gradient stop's colour by embedding the alias, the only route Figma offers —
 * `setBoundVariableForPaint` takes a SolidPaint. That skips its type check, so make the same one
 * here: a non-COLOR variable bound to a stop is accepted silently and paints the stop white.
 * Unknown field names need no check; Figma rejects those on assignment even on this path.
 */
const boundStop = (
  stop: ColorStop,
  bindings: SerializedBindings,
  table: ReadonlyMap<string, Variable>,
  where: string,
): ColorStop => {
  const aliases: Record<string, VariableAlias> = {};
  for (const [field, id] of Object.entries(bindings)) {
    const variable = variableFor(table, id);
    if (field === 'color' && variable.resolvedType !== 'COLOR') {
      throw new Error(
        `${where}: a gradient stop colour takes a COLOR variable; ${variable.name} is ${variable.resolvedType}`,
      );
    }
    aliases[field] = { type: 'VARIABLE_ALIAS', id };
  }
  return { ...stop, boundVariables: aliases } as ColorStop;
};

/** Serialized paints → Figma paints, with each paint's (and each gradient stop's) bindings applied. */
export const toFigmaPaintsBound = async (
  figmaCtx: typeof figma,
  paints: readonly SerializedPaint[],
  where: string,
): Promise<Paint[]> => {
  const stopBindings = paints.flatMap((src, i) =>
    'gradientStops' in src
      ? idsIn(src.gradientStops, where, j => `paint ${i}'s gradient stop ${j}'s `)
      : [],
  );
  const table = await resolveVariables(
    figmaCtx,
    [...idsIn(paints, where, i => `paint ${i}'s `), ...stopBindings],
    where,
  );

  return paints.map(src => {
    const paint = toFigmaPaint(src, figmaCtx);
    const own = bindingsOf(src);
    if (src.type === 'SOLID' && own !== undefined) {
      let bound = paint as SolidPaint;
      for (const [field, id] of Object.entries(own)) {
        bound = figmaCtx.variables.setBoundVariableForPaint(
          bound,
          field as VariableBindablePaintField,
          variableFor(table, id),
        );
      }
      return bound;
    }
    if ('gradientStops' in src && 'gradientStops' in paint) {
      const stops = paint.gradientStops.map((stop, i) => {
        const bindings = bindingsOf(src.gradientStops[i]);
        return bindings === undefined ? stop : boundStop(stop, bindings, table, where);
      });
      return { ...paint, gradientStops: stops } as GradientPaint;
    }
    return paint;
  });
};

/** Serialized effects → Figma effects, with each effect's per-field bindings applied. */
export const toFigmaEffectsBound = async (
  figmaCtx: typeof figma,
  effects: readonly SerializedEffect[],
  where: string,
): Promise<Effect[]> => {
  const table = await resolveVariables(
    figmaCtx,
    idsIn(effects, where, i => `effect ${i}'s `),
    where,
  );
  return effects.map(src => {
    let effect = toFigmaEffect(src, figmaCtx);
    for (const [field, id] of Object.entries(src.boundVariables ?? {})) {
      effect = figmaCtx.variables.setBoundVariableForEffect(
        effect,
        field as VariableBindableEffectField,
        variableFor(table, id),
      );
    }
    return effect;
  });
};

/** Serialized layout grids → Figma layout grids, with each grid's per-field bindings applied. */
export const toFigmaLayoutGridsBound = async (
  figmaCtx: typeof figma,
  grids: readonly SerializedLayoutGrid[],
  where: string,
  /** Receives one note per colour that could not be written as given. */
  adjusted?: string[],
): Promise<LayoutGrid[]> => {
  const table = await resolveVariables(
    figmaCtx,
    idsIn(grids, where, i => `grid ${i}'s `),
    where,
  );
  return grids.map((src, i) => {
    let grid = toFigmaLayoutGrid(src, figmaCtx, where, reason =>
      adjusted?.push(
        `grids[${i}].color was not written (${reason}), so that grid has Figma's default red at 10%`,
      ),
    );
    for (const [field, id] of Object.entries(src.boundVariables ?? {})) {
      grid = figmaCtx.variables.setBoundVariableForLayoutGrid(
        grid,
        field as VariableBindableLayoutGridField,
        variableFor(table, id),
      );
    }
    return grid;
  });
};

/**
 * A text style's bindings on the way IN. Unlike paints and effects — whole arrays that Figma
 * replaces, so omitting a binding clears it — a text style write is a patch: fields left out stay
 * as they were. Unbinding therefore needs to be sayable, and `null` says it, the same shape
 * set_text_range already uses for a run's bindings.
 */
export type TextStyleBindings = Record<string, string | null>;

/**
 * Resolve a text style's bindings without touching a style. Split out so create_text_style can do
 * it BEFORE `createTextStyle()` — an id that matches nothing then fails with no style to clean up.
 */
export const resolveTextStyleBindings = async (
  figmaCtx: typeof figma,
  bindings: TextStyleBindings,
  where: string,
): Promise<ReadonlyMap<string, Variable>> => {
  checkedBindings(bindings, '', where, true);
  return resolveVariables(
    figmaCtx,
    Object.values(bindings).filter((id): id is string => typeof id === 'string'),
    where,
  );
};

/** Fields whose binding changes which font face the style resolves to. */
const FONT_FIELDS = new Set(['fontFamily', 'fontStyle', 'fontWeight']);

/**
 * Sort key that orders a style's bindings family → style → the remaining font-affecting fields →
 * everything else, so each font-affecting swap lands on a face the preload already asked for.
 */
const fieldRank = (field: string): number =>
  field === 'fontFamily' ? 0 : field === 'fontStyle' ? 1 : FONT_FIELDS.has(field) ? 2 : 3;

/** Every string a variable can resolve to, across its modes — the font names a binding may need. */
const stringValues = (variable: Variable): string[] => {
  const out = new Set<string>();
  for (const value of Object.values(variable.valuesByMode)) {
    if (typeof value === 'string') out.add(value);
  }
  return [...out];
};

/**
 * Load every face a set of bindings could resolve to, best effort.
 *
 * Binding `fontFamily` throws `unloaded font "<family> <style>"` unless that face is already loaded
 * — measured; the numeric fields (fontSize / lineHeight / letterSpacing / paragraph*) need no load
 * at all. The set is walked as a chain in the order the bindings are applied below, so a family
 * swap followed by a style swap loads the face each step lands on.
 *
 * Swallowing the failures is load-bearing, not defensive. Measured on a multi-mode collection: only
 * the face the style actually RESOLVES to has to be loadable — a variable whose non-default mode
 * names a font nobody has installed still binds fine. So a face that fails to load here is usually
 * one no mode will ever resolve (a family from one mode paired with a style from another), and
 * treating that as an error would reject a binding Figma accepts. Anything genuinely missing still
 * surfaces from `setBoundVariable`, naming the exact face — a better error than one this could
 * invent.
 *
 * Every mode's value is loaded rather than just the resolved one: which mode resolves is a property
 * of the collection, not of the variable this can see, and the extra loads are parallel,
 * deduplicated and cached.
 */
const preloadFaces = async (
  figmaCtx: typeof figma,
  current: FontName,
  bindings: TextStyleBindings,
  table: ReadonlyMap<string, Variable>,
): Promise<void> => {
  const familyId = bindings.fontFamily;
  const styleId = bindings.fontStyle;
  const families =
    typeof familyId === 'string' ? stringValues(variableFor(table, familyId)) : [current.family];
  const styles =
    typeof styleId === 'string' ? stringValues(variableFor(table, styleId)) : [current.style];
  // Keyed so the common case — a family binding with no style binding, where the intermediate and
  // final faces are the same — asks for each face once.
  const faces = new Map<string, FontName>();
  for (const family of families) {
    // The face the family swap lands on before the style swap runs, then the final one.
    for (const style of [current.style, ...styles]) {
      faces.set(`${family}\u0000${style}`, { family, style });
    }
  }
  await Promise.all(
    [...faces.values()].map(async face => figmaCtx.loadFontAsync(face).catch(() => undefined)),
  );
};

/**
 * Apply a text style's variable bindings. Typography values are scalars, so unlike a paint or an
 * effect there is no per-object level to hang these on — the style itself is where they live.
 *
 * Ordered family → style → weight → everything else so the font-affecting swaps happen against a
 * face that was preloaded for exactly that step. The variable table is resolved separately (see
 * {@link resolveTextStyleBindings}) so a caller can fail on an unknown id before it creates anything
 * — the resolution needs no style, only the font preload does.
 */
export const applyTextStyleBindings = async (
  figmaCtx: typeof figma,
  style: TextStyle,
  bindings: TextStyleBindings,
  table: ReadonlyMap<string, Variable>,
): Promise<void> => {
  await preloadFaces(figmaCtx, style.fontName, bindings, table);

  const ordered = Object.entries(bindings).toSorted(([a], [b]) => fieldRank(a) - fieldRank(b));
  for (const [field, id] of ordered) {
    style.setBoundVariable(
      field as VariableBindableTextField,
      id === null ? null : variableFor(table, id),
    );
  }
};
