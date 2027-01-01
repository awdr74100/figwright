import {
  MIXED,
  type SearchNodesResult,
  type SerializedAnnotation,
  type SerializedAutoLayout,
  type SerializedBindings,
  type SerializedColorStop,
  type SerializedComponentProperty,
  type SerializedEffect,
  type SerializedFontName,
  type SerializedGridChild,
  type SerializedLayoutGrid,
  type SerializedLetterSpacing,
  type SerializedLineHeight,
  type SerializedNode,
  type SerializedPaint,
  type SerializedShaderProperty,
  type SerializedShaderValue,
  type SerializedStyleIds,
  type SerializedTextSegment,
  serializeNode as serializeBase,
  TOOL_RESULT_LIMIT_BYTES,
} from '@figwright/shared';

import { readConnector } from './connector.js';
import { TimeSlice } from './cooperative.js';
import {
  applyRepeat,
  renderBoundsOf,
  type RepeatFields,
  serializeComplexStroke,
  serializeVariableWidthStroke,
} from './draw.js';
import { cssAngleFromGradientTransform } from './gradient-angle.js';
import { readGridTrackSizes } from './grid-tracks.js';
import { textHostOf } from './handlers/text-sublayer.js';
import { boundingBoxOf, orientationOf } from './orientation.js';
import { cssProgressiveBlurLayers } from './progressive-blur.js';
import { readErrorOf } from './reread.js';
import { readScene3d, readTransform3d } from './transform3d.js';
import { flattenForest } from './traverse.js';

const isGradient = (paint: Paint): paint is GradientPaint =>
  paint.type === 'GRADIENT_LINEAR' ||
  paint.type === 'GRADIENT_RADIAL' ||
  paint.type === 'GRADIENT_ANGULAR' ||
  paint.type === 'GRADIENT_DIAMOND';

/**
 * One Dev Mode annotation — shared by the get_annotations tool and the per-node embedding in
 * serializeFlatSync, so both surfaces return the same shape.
 */
export const serializeAnnotation = (a: Annotation): SerializedAnnotation => {
  const out: SerializedAnnotation = {};
  if (a.label !== undefined) out.label = a.label;
  if (a.labelMarkdown !== undefined) out.labelMarkdown = a.labelMarkdown;
  if (a.categoryId !== undefined) out.categoryId = a.categoryId;
  if (a.properties !== undefined) out.properties = a.properties.map(p => p.type);
  return out;
};

/** Non-zero image adjustments (exposure / contrast / …) — the original bytes don't carry them. */
const hasImageAdjustments = (filters: unknown): boolean =>
  typeof filters === 'object' &&
  filters !== null &&
  Object.values(filters).some(v => typeof v === 'number' && v !== 0);

/**
 * A paint / effect / layout-grid / gradient-stop `boundVariables` record → `field` → variable id.
 * Figma keeps these bindings on the object itself (not in the owning node's `boundVariables`), and
 * each field binds exactly one variable — so this is the single-alias counterpart to
 * `collectBoundVariables` below. Field names pass through as Figma reports them, so a newly
 * bindable field is carried rather than silently dropped. Returns undefined when nothing is bound,
 * keeping unbound paints/effects byte-identical to before.
 */
export const collectBindings = (raw: unknown): SerializedBindings | undefined => {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const out: SerializedBindings = {};
  for (const [field, alias] of Object.entries(raw)) {
    if (typeof alias === 'object' && alias !== null && 'id' in alias) {
      const id = (alias as { id: unknown }).id;
      if (typeof id === 'string') out[field] = id;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

/**
 * A SHADER paint's or effect's identity and parameters. Figma keys the values by
 * property-definition id; `propertyMetadata` (plugin-typings 1.141) is what names and types those
 * ids. The metadata is optional, so a value that arrives without it still ships under its bare id
 * rather than being dropped. Values are copied as plain data — a variable-driven one stays Figma's
 * own alias form.
 */
const serializeShader = (
  shader: ShaderPaint | ShaderEffect,
): { shaderId: string; shaderProperties?: SerializedShaderProperty[] } => {
  const metadata = shader.propertyMetadata ?? {};
  const properties: SerializedShaderProperty[] = [];
  for (const [id, value] of Object.entries(shader.properties ?? {})) {
    const def = metadata[id];
    const property: SerializedShaderProperty = {
      id,
      ...(def === undefined ? {} : { name: def.name, type: def.type }),
      value: JSON.parse(JSON.stringify(value)) as SerializedShaderValue,
    };
    if (def?.description !== undefined && def.description !== '') {
      property.description = def.description;
    }
    properties.push(property);
  }
  return {
    shaderId: shader.id,
    ...(properties.length > 0 ? { shaderProperties: properties } : {}),
  };
};

/**
 * The owning node's rendered size, needed to turn a gradient's axis matrix into a CSS angle. `null`
 * means the paint has no owning node (a paint style), where the angle genuinely does not exist
 * rather than merely being unknown.
 */
export interface PaintOwnerSize {
  width: number;
  height: number;
}

/**
 * `ownerSize` is required rather than optional on purpose: a caller that forgot to pass it would
 * silently emit gradients with no angle, and nothing would fail. Making the "no owner" case an
 * explicit `null` turns that omission into a type error instead.
 */
export const serializePaint = (paint: Paint, ownerSize: PaintOwnerSize | null): SerializedPaint => {
  const visible = paint.visible ?? true;
  const opacity = paint.opacity ?? 1;
  if (paint.type === 'SOLID') {
    // A bound colour lives on the paint, not on the owning node — carry it, or a variable-driven
    // fill is indistinguishable from a hard-coded one downstream (issue #164).
    const bound = collectBindings(paint.boundVariables);
    return {
      type: 'SOLID',
      visible,
      opacity,
      color: { r: paint.color.r, g: paint.color.g, b: paint.color.b },
      ...(bound === undefined ? {} : { boundVariables: bound }),
    };
  }
  if (isGradient(paint)) {
    // Real Figma gradients always carry these; default defensively so we never throw or emit a
    // gradient that violates the (stops + transform) schema.
    const stops = paint.gradientStops ?? [];
    const transform = paint.gradientTransform ?? [
      [1, 0, 0],
      [0, 1, 0],
    ];
    // Only GRADIENT_LINEAR maps onto a CSS angle; the other three are a centre plus radii, so
    // reporting an "angle" for them would be a confident lie rather than a missing field.
    const cssAngle =
      paint.type === 'GRADIENT_LINEAR' && ownerSize !== null
        ? cssAngleFromGradientTransform(transform, ownerSize.width, ownerSize.height)
        : undefined;
    return {
      type: paint.type,
      visible,
      opacity,
      ...(cssAngle === undefined ? {} : { cssAngle }),
      gradientStops: stops.map(s => {
        const stop: SerializedColorStop = {
          position: s.position,
          color: { r: s.color.r, g: s.color.g, b: s.color.b, a: s.color.a },
        };
        // Each stop binds its own colour, so the binding has to ride on the stop, not the paint.
        const bound = collectBindings(s.boundVariables);
        if (bound !== undefined) stop.boundVariables = bound;
        return stop;
      }),
      gradientTransform: transform.map(row => row.slice()),
    };
  }
  if (paint.type === 'PATTERN') {
    // A source node tiled across the fill. Carry the geometry to reconstruct the tiling; the tile
    // artwork itself is exported separately (like a raster) via get_screenshot on sourceNodeId.
    // Omit the no-op defaults (spacing 0,0 / alignment START) to keep the payload lean.
    const spacing =
      paint.spacing.x !== 0 || paint.spacing.y !== 0
        ? { spacing: { x: paint.spacing.x, y: paint.spacing.y } }
        : undefined;
    const alignment =
      paint.horizontalAlignment !== 'START'
        ? { horizontalAlignment: paint.horizontalAlignment }
        : undefined;
    // Missing from the typings, present on every pattern paint (measured).
    const vertical = (paint as { verticalAlignment?: 'START' | 'CENTER' | 'END' })
      .verticalAlignment;
    const verticalAlignment =
      vertical === 'CENTER' || vertical === 'END' ? { verticalAlignment: vertical } : undefined;
    return {
      type: 'PATTERN',
      visible,
      opacity,
      sourceNodeId: paint.sourceNodeId,
      tileType: paint.tileType,
      scalingFactor: paint.scalingFactor,
      ...spacing,
      ...alignment,
      ...verticalAlignment,
    };
  }
  if (paint.type === 'SHADER') {
    return { type: 'SHADER', visible, opacity, ...serializeShader(paint) };
  }
  // IMAGE / VIDEO paints carry a scaleMode (FILL/FIT/CROP/TILE) — the object-fit equivalent, needed
  // so exported images get the right fit instead of being stretched. filtersApplied
  // flags in-fill colour grading, which the original bytes (save_image_fills) do NOT include — the
  // signal to export the composited render instead.
  const media = paint as { scaleMode?: string; filters?: unknown; imageTransform?: Transform };
  const scaleMode = media.scaleMode;
  const filtered = 'filters' in paint && hasImageAdjustments(media.filters);
  // A CROP says which part of the image the layer shows, and only its imageTransform says which:
  // without it a crop reads as a centred cover, measured 97–100% of pixels off. The matrix means
  // nothing in the other modes, so it stays out of them.
  const crop =
    scaleMode === 'CROP' && Array.isArray(media.imageTransform) ? media.imageTransform : undefined;
  const cssTransform = crop === undefined ? undefined : cssCropTransform(crop, ownerSize);
  return {
    type: paint.type,
    visible,
    opacity,
    ...(scaleMode === undefined
      ? {}
      : { scaleMode: scaleMode as 'FILL' | 'FIT' | 'CROP' | 'TILE' }),
    ...(crop === undefined ? {} : { imageTransform: crop.map(row => row.map(round6)) }),
    ...(cssTransform === undefined ? {} : { cssTransform }),
    ...(filtered ? { filtersApplied: true } : {}),
  };
};

/** Six decimals: exact past what a render can show, and rid of Figma's float32 noise (0.6000000238). */
const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;
const round4 = (v: number): number => Math.round(v * 1e4) / 1e4;

/**
 * A CROP fill's imageTransform as the CSS that reproduces it. The matrix maps the layer's 0–1 box
 * into the image's 0–1 space (u = a·x + b·y + c, v = d·x + e·y + f), so the image is drawn through
 * its inverse: an `<img>` filling the box, `transform-origin: 0 0`, then this transform. Without a
 * rotation that is a translate and a scale, and needs no size; with one, the off-diagonal terms
 * scale by the box's aspect ratio, so it needs the owner. Measured against Figma's render with a
 * pixel-aligned crop, zoomed in, zoomed out (part of the box empty) and offset: 0 pixels differ.
 */
const cssCropTransform = (
  transform: Transform,
  ownerSize: PaintOwnerSize | null,
): string | undefined => {
  const [[a, b, c], [d, e, f]] = transform;
  const det = a * e - b * d;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return undefined;
  const [i11, i12, i21, i22] = [e / det, -b / det, -d / det, a / det];
  const tx = round4(-(i11 * c + i12 * f) * 100);
  const ty = round4(-(i21 * c + i22 * f) * 100);
  const translate = `translate(${tx}%, ${ty}%)`;
  if (b === 0 && d === 0) return `${translate} scale(${round4(i11)}, ${round4(i22)})`;
  if (ownerSize === null || ownerSize.width <= 0 || ownerSize.height <= 0) return undefined;
  const ratio = ownerSize.width / ownerSize.height;
  const m = [i11, i21 / ratio, i12 * ratio, i22].map(round4).join(', ');
  return `${translate} matrix(${m}, 0, 0)`;
};

const serializeAutoLayout = (
  node: SceneNode,
  mode: 'HORIZONTAL' | 'VERTICAL' | 'GRID',
): SerializedAutoLayout => {
  const n = node as SceneNode & {
    layoutMode: 'HORIZONTAL' | 'VERTICAL' | 'GRID';
    paddingTop: number;
    paddingRight: number;
    paddingBottom: number;
    paddingLeft: number;
    itemSpacing: number;
    primaryAxisAlignItems: string;
    counterAxisAlignItems: string;
    layoutWrap?: string;
    counterAxisSpacing?: number | null;
    counterAxisAlignContent?: string;
    itemReverseZIndex?: boolean;
    strokesIncludedInLayout?: boolean;
    gridRowCount?: number;
    gridColumnCount?: number;
    gridRowGap?: number;
    gridColumnGap?: number;
    gridItemsPositioning?: string;
    gridAutoTracks?: string;
    gridRowSizes?: unknown;
    gridColumnSizes?: unknown;
  };
  const padding = {
    paddingTop: n.paddingTop,
    paddingRight: n.paddingRight,
    paddingBottom: n.paddingBottom,
    paddingLeft: n.paddingLeft,
  };
  // GRID auto-layout: no itemSpacing / primary-counter align — it carries row/col counts + gaps +
  // track sizes instead (→ CSS Grid). padding is common.
  if (mode === 'GRID') {
    const out: SerializedAutoLayout = { mode: 'GRID', ...padding };
    const { gridRowCount, gridColumnCount, gridRowGap, gridColumnGap } = n;
    if (typeof gridRowCount === 'number') out.gridRowCount = gridRowCount;
    if (typeof gridColumnCount === 'number') out.gridColumnCount = gridColumnCount;
    // Only the non-default modes carry signal: children that flow into cells by layer order, and
    // rows that come and go with them. Absent = MANUAL placement and a fixed row count.
    if (n.gridItemsPositioning === 'ROW_AUTO_FLOW') out.gridItemsPositioning = 'ROW_AUTO_FLOW';
    if (n.gridAutoTracks === 'ROWS') out.gridAutoTracks = 'ROWS';
    if (typeof gridRowGap === 'number') out.gridRowGap = gridRowGap;
    if (typeof gridColumnGap === 'number') out.gridColumnGap = gridColumnGap;
    const sizes = readGridTrackSizes(n);
    if ('unavailable' in sizes) {
      out.gridTrackSizesUnavailable = true;
    } else {
      if (sizes.rows !== undefined) out.gridRowSizes = sizes.rows;
      if (sizes.columns !== undefined) out.gridColumnSizes = sizes.columns;
    }
    return out;
  }
  const out: SerializedAutoLayout = {
    mode,
    ...padding,
    itemSpacing: n.itemSpacing,
    primaryAxisAlignItems: n.primaryAxisAlignItems,
    counterAxisAlignItems: n.counterAxisAlignItems,
  };
  const wrap = n.layoutWrap;
  if (typeof wrap === 'string') out.layoutWrap = wrap;
  // WRAP cross-axis: the gap between wrapped tracks (counterAxisSpacing — rows of a horizontal wrap,
  // columns of a vertical one) and how the tracks distribute (counterAxisAlignContent). Only
  // meaningful when wrapping; emit non-default values so a non-wrapping flex stays clean. Under
  // SPACE_BETWEEN Figma still reports the spacing but ignores it (measured: 30 → 100 moved no track),
  // so it is left out there rather than handed to codegen as a gap that does not render.
  if (wrap === 'WRAP') {
    const alignContent = n.counterAxisAlignContent;
    const distributed = alignContent === 'SPACE_BETWEEN';
    if (!distributed) {
      const spacing = n.counterAxisSpacing;
      if (typeof spacing === 'number' && spacing !== 0) out.counterAxisSpacing = spacing;
    }
    if (typeof alignContent === 'string' && alignContent !== 'AUTO') {
      out.counterAxisAlignContent = alignContent;
    }
  }
  // Non-default paint order / stroke-in-layout: later children normally paint on top (CSS agrees),
  // and strokes normally take no layout space — only the reversed/inclusive cases carry signal.
  if (n.itemReverseZIndex === true) out.itemReverseZIndex = true;
  if (n.strokesIncludedInLayout === true) out.strokesIncludedInLayout = true;
  return out;
};

/**
 * A node's placement inside a GRID parent → `gridChild` (anchor / span / per-cell align). Under
 * ROW_AUTO_FLOW the anchors are left out: Figma still reports the cell each child landed in
 * (measured: 0,0 / 0,1 / 0,2 / 1,0 …, never -1), but layer order put it there, and handing it on
 * would read as a pinned placement — codegen would freeze every item of a flowing list to its
 * cell.
 */
const serializeGridChild = (node: SceneNode, flowed: boolean): SerializedGridChild | undefined => {
  const n = node as SceneNode & {
    gridRowAnchorIndex?: number;
    gridColumnAnchorIndex?: number;
    gridRowSpan?: number;
    gridColumnSpan?: number;
    gridChildHorizontalAlign?: string;
    gridChildVerticalAlign?: string;
  };
  const out: SerializedGridChild = {};
  // anchor -1 = no cell → omit; >= 0 under MANUAL = pinned to a specific row/column.
  if (!flowed && typeof n.gridRowAnchorIndex === 'number' && n.gridRowAnchorIndex >= 0) {
    out.rowAnchorIndex = n.gridRowAnchorIndex;
  }
  if (!flowed && typeof n.gridColumnAnchorIndex === 'number' && n.gridColumnAnchorIndex >= 0) {
    out.columnAnchorIndex = n.gridColumnAnchorIndex;
  }
  if (typeof n.gridRowSpan === 'number' && n.gridRowSpan !== 1) out.rowSpan = n.gridRowSpan;
  if (typeof n.gridColumnSpan === 'number' && n.gridColumnSpan !== 1) {
    out.columnSpan = n.gridColumnSpan;
  }
  if (typeof n.gridChildHorizontalAlign === 'string' && n.gridChildHorizontalAlign !== 'AUTO') {
    out.horizontalAlign = n.gridChildHorizontalAlign;
  }
  if (typeof n.gridChildVerticalAlign === 'string' && n.gridChildVerticalAlign !== 'AUTO') {
    out.verticalAlign = n.gridChildVerticalAlign;
  }
  // A plain flowed cell (no anchor, span 1, align AUTO) carries no placement → omit entirely.
  return Object.keys(out).length > 0 ? out : undefined;
};

const serializeLineHeight = (lh: unknown): SerializedLineHeight | typeof MIXED => {
  if (typeof lh !== 'object' || lh === null) return MIXED;
  const o = lh as { unit?: unknown; value?: unknown };
  if (o.unit === 'AUTO') return { unit: 'AUTO' };
  if ((o.unit === 'PIXELS' || o.unit === 'PERCENT') && typeof o.value === 'number') {
    return { value: o.value, unit: o.unit };
  }
  return MIXED;
};

const serializeLetterSpacing = (ls: unknown): SerializedLetterSpacing | typeof MIXED => {
  if (typeof ls !== 'object' || ls === null) return MIXED;
  const o = ls as { unit?: unknown; value?: unknown };
  if ((o.unit === 'PIXELS' || o.unit === 'PERCENT') && typeof o.value === 'number') {
    return { value: o.value, unit: o.unit };
  }
  return MIXED;
};

/** Variable alias(es) → flat list of variable ids (names are resolved later, async). */
const aliasIds = (val: unknown): string[] => {
  const aliases = Array.isArray(val) ? val : [val];
  return aliases
    .filter((a): a is { id: string } => typeof a === 'object' && a !== null && 'id' in a)
    .map(a => a.id);
};

/**
 * Collapse a Figma `boundVariables` record (per field, an alias or alias[]) to flat id lists per
 * field, dropping fields with none. Shared by node-level and per-run (mixed TEXT segment) bindings.
 * Returns undefined when nothing is bound, so the caller only sets the field when it's meaningful.
 */
const collectBoundVariables = (raw: unknown): Record<string, string[]> | undefined => {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const result: Record<string, string[]> = {};
  for (const [field, val] of Object.entries(raw)) {
    const ids = aliasIds(val);
    if (ids.length > 0) result[field] = ids;
  }
  return Object.keys(result).length > 0 ? result : undefined;
};

const collectStyleLinks = (node: SceneNode, out: SerializedNode): void => {
  const styleIds: SerializedStyleIds = {};
  const pick = (
    key: 'fillStyleId' | 'strokeStyleId' | 'effectStyleId' | 'gridStyleId' | 'textStyleId',
  ): string | undefined => {
    const value = (node as unknown as Record<string, unknown>)[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const fill = pick('fillStyleId');
  if (fill !== undefined) styleIds.fill = fill;
  const stroke = pick('strokeStyleId');
  if (stroke !== undefined) styleIds.stroke = stroke;
  const effect = pick('effectStyleId');
  if (effect !== undefined) styleIds.effect = effect;
  const grid = pick('gridStyleId');
  if (grid !== undefined) styleIds.grid = grid;
  const text = pick('textStyleId');
  if (text !== undefined) styleIds.text = text;
  if (Object.keys(styleIds).length > 0) out.styleIds = styleIds;

  const bound = collectBoundVariables((node as { boundVariables?: unknown }).boundVariables);
  if (bound !== undefined) out.boundVariables = bound;

  // A mode set on this node (a frame switched to Dark): every variable bound below it resolves in
  // that mode. Bindings alone cannot show it — the token names are the same in every mode.
  const modes = explicitModesOf(node);
  if (modes !== undefined) out.explicitVariableModes = modes;
};

/** A node's explicitly set variable modes (collection id → mode id), or undefined when none. */
export const explicitModesOf = (node: BaseNode): Record<string, string> | undefined => {
  const raw = (node as { explicitVariableModes?: unknown }).explicitVariableModes;
  if (typeof raw !== 'object' || raw === null) return undefined;
  const modes: Record<string, string> = {};
  for (const [collectionId, modeId] of Object.entries(raw)) {
    if (typeof modeId === 'string') modes[collectionId] = modeId;
  }
  return Object.keys(modes).length > 0 ? modes : undefined;
};

// Per-run fields we break a mixed TEXT node on. Beyond the 5 style basics we ask for the structural
// runs — hyperlink (→ <a>), listOptions (→ <ol>/<ul>), indentation (list nesting) — plus per-run
// lineHeight/letterSpacing, so inline links / list items / leading changes survive instead of
// collapsing to a single `mixed` marker.
const SEGMENT_FIELDS = [
  'fontName',
  'fontSize',
  'fills',
  'textDecoration',
  'textCase',
  'lineHeight',
  'letterSpacing',
  'hyperlink',
  'listOptions',
  'indentation',
  // Paragraph-level, but requested per run for the same reason as listOptions/indentation: a node
  // whose paragraphs disagree reports `mixed` at node level, and only the runs carry the real values.
  'textWrapStyle',
  // Per-run design-system bindings — the token grounding that a mixed node's node-level `mixed` fills
  // would otherwise lose (an inline link bound to Primary/500 + Body/Bold).
  'textStyleId',
  'fillStyleId',
  'boundVariables',
] as const;

/**
 * The runs text on a path actually draws. It reports — and accepts — every TEXT run field, but
 * draws only these (measured: an underline, a line height or a list set on its runs reads back and
 * never renders), so asking for the rest would both split runs on invisible values and hand codegen
 * an underline that is not there.
 */
const TEXT_PATH_SEGMENT_FIELDS = [
  'fontName',
  'fontSize',
  'fills',
  'textCase',
  'letterSpacing',
  'hyperlink',
  'textStyleId',
  'fillStyleId',
  'boundVariables',
] as const satisfies readonly (typeof SEGMENT_FIELDS)[number][];

/** Break a mixed-style TEXT node into runs of uniform styling (so inline bold/links/colors survive). */
const serializeTextSegments = (
  text: TextNode | TextPathNode,
  // A FigJam caption has no box of its own, so its caller passes the container's.
  box: { width: number; height: number } = text,
): SerializedTextSegment[] => {
  const segments = text.getStyledTextSegments([
    ...(text.type === 'TEXT_PATH' ? TEXT_PATH_SEGMENT_FIELDS : SEGMENT_FIELDS),
  ]) as StyledTextSegment[];
  // A gradient on a text run is positioned across the whole TEXT node's box, not the run's, so the
  // node's own size is what turns its axis matrix into a CSS angle — same as for a node fill.
  const ownerSize = { width: box.width, height: box.height };
  return segments.map(s => {
    const out: SerializedTextSegment = {
      characters: s.characters,
      start: s.start,
      end: s.end,
      fontName: serializeFontName(s.fontName),
      fontSize: s.fontSize,
      fills: Array.isArray(s.fills) ? s.fills.map(p => serializePaint(p as Paint, ownerSize)) : [],
      // Never drawn on a path, so never requested there — the run is undecorated.
      textDecoration: s.textDecoration ?? 'NONE',
      textCase: s.textCase,
    };
    // Per-run leading / tracking, only when they carry a concrete non-default value (AUTO leading /
    // 0 tracking are the no-ops). A segment is a uniform run, so these are never `mixed` on a real
    // node — skip the MIXED fallback so a run stays lean rather than emitting a meaningless marker.
    const lh = serializeLineHeight(s.lineHeight);
    if (lh !== MIXED && lh.unit !== 'AUTO') out.lineHeight = lh;
    const ls = serializeLetterSpacing(s.letterSpacing);
    if (ls !== MIXED && ls.value !== 0) out.letterSpacing = ls;
    // Structural runs: an inline link, a list item (ORDERED/UNORDERED) at some indentation depth.
    if (s.hyperlink != null) out.hyperlink = { type: s.hyperlink.type, value: s.hyperlink.value };
    if (s.listOptions != null && s.listOptions.type !== 'NONE')
      out.listOptions = s.listOptions.type;
    if (typeof s.indentation === 'number' && s.indentation > 0) out.indentation = s.indentation;
    if (typeof s.textWrapStyle === 'string' && s.textWrapStyle !== 'AUTO') {
      out.textWrapStyle = s.textWrapStyle;
    }
    // Per-run design-system bindings (mirrors collectStyleLinks for a node): a run's shared fill/text
    // style ids + variable bindings. Ids are carried raw here and resolved to token names downstream
    // (get_design_context's resolveTokens), exactly like a node's own styleIds / boundVariables.
    const styleIds: SerializedStyleIds = {};
    if (typeof s.fillStyleId === 'string' && s.fillStyleId !== '') styleIds.fill = s.fillStyleId;
    if (typeof s.textStyleId === 'string' && s.textStyleId !== '') styleIds.text = s.textStyleId;
    if (Object.keys(styleIds).length > 0) out.styleIds = styleIds;
    const bound = collectBoundVariables(s.boundVariables);
    if (bound !== undefined) out.boundVariables = bound;
    return out;
  });
};

/**
 * Read a component getter that Figma refuses to answer while the node's component set has errors —
 * "Component set for node has existing errors" (measured: two variants with the same property
 * values, or variants whose properties differ; the getter throws, and one such node used to fail
 * the whole read it sat in). The error, without Figma's "in get_x: " prefix, is returned in place
 * of the value.
 */
export const readComponentGetter = <T>(read: () => T): { value: T } | { error: string } => {
  try {
    return { value: read() };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: message.replace(/^in get_\w+: /, '') };
  }
};

const collectComponentProperties = (node: SceneNode, out: SerializedNode): void => {
  const read = readComponentGetter(
    () => (node as { componentProperties?: unknown }).componentProperties,
  );
  if ('error' in read) {
    out.componentSetError = read.error;
    return;
  }
  const raw = read.value;
  if (typeof raw !== 'object' || raw === null) return;
  const props: Record<string, SerializedComponentProperty> = {};
  for (const [name, def] of Object.entries(raw)) {
    const d = def as { type?: unknown; value?: unknown };
    if (
      typeof d.type === 'string' &&
      (typeof d.value === 'string' || typeof d.value === 'boolean')
    ) {
      props[name] = { type: d.type, value: d.value };
    }
  }
  if (Object.keys(props).length > 0) out.componentProperties = props;
};

/**
 * Which component property drives this layer. Figma sets `componentPropertyReferences` only on a
 * sublayer inside a COMPONENT or an INSTANCE and leaves it null everywhere else, so the field is
 * emitted only where it carries meaning.
 *
 * Deliberately not folded into {@link collectComponentProperties}: the two sit on different nodes —
 * an INSTANCE carries the property _values_, its sublayers carry _which_ property drives them — and
 * that function returns early when a node has no `componentProperties`. A COMPONENT's own sublayer
 * has none, so folding them would have made this unreadable on exactly the nodes that define the
 * bindings.
 */
const collectPropertyReferences = (node: SceneNode, out: SerializedNode): void => {
  const raw = (node as { componentPropertyReferences?: unknown }).componentPropertyReferences;
  if (typeof raw !== 'object' || raw === null) return;
  const refs: { visible?: string; characters?: string; mainComponent?: string } = {};
  for (const field of ['visible', 'characters', 'mainComponent'] as const) {
    const value = (raw as Record<string, unknown>)[field];
    if (typeof value === 'string' && value !== '') refs[field] = value;
  }
  if (Object.keys(refs).length > 0) out.componentPropertyReferences = refs;
};

const enrichWithMixins = (
  node: SceneNode,
  base: SerializedNode,
  parent: BaseNode | null,
): SerializedNode => {
  const out: SerializedNode = { ...base };

  if ('rotation' in node) {
    const rotation = node.rotation;
    if (typeof rotation === 'number') out.rotation = rotation;
  }
  const transform = (node as { relativeTransform?: Transform }).relativeTransform;
  // A group is no coordinate space of its own: its children's transforms already include its turn
  // or flip (a flipped group's children read flipped too), so the group reporting one as well
  // would have code that wraps the children apply it twice — and a flip twice is no flip.
  if (transform !== undefined && node.type !== 'GROUP' && node.type !== 'TRANSFORM_GROUP') {
    const { flipped, cssTransform } = orientationOf(transform);
    if (flipped) out.flipped = true;
    if (cssTransform !== undefined) {
      out.cssTransform = cssTransform;
      out.boundingBox = boundingBoxOf(transform, node.width, node.height);
    }
  }
  const t3d = readTransform3d(node);
  if (t3d.transform3d !== undefined) out.transform3d = t3d.transform3d;
  if (t3d.transformOrigin !== undefined) out.transformOrigin = t3d.transformOrigin;
  if (t3d.cssTransform3d !== undefined) out.cssTransform3d = t3d.cssTransform3d;
  const scene3d = readScene3d(node);
  if (scene3d !== undefined) out.scene3d = scene3d;
  if (node.type === 'CONNECTOR') Object.assign(out, readConnector(node));
  if ('opacity' in node) {
    const opacity = node.opacity;
    if (typeof opacity === 'number') out.opacity = opacity;
  }
  // A text path inherits its source shape's corner fields — undeclared in the typings, `mixed` with
  // no per-corner values at runtime (measured) — a radius it never draws, so it is not carried.
  if (node.type !== 'TEXT_PATH' && 'cornerRadius' in node) {
    const cr = (node as { cornerRadius: unknown }).cornerRadius;
    if (typeof cr === 'number') {
      out.cornerRadius = cr;
    } else {
      // cornerRadius is figma.mixed → the corners differ. Surface each per-corner radius so codegen
      // can emit individual radii (rounded-t / rounded-tl / …) instead of a uniform radius — cards
      // rounded on one edge, tabs and chat bubbles are all per-corner, and collapsing to a single
      // "mixed" loses which corners actually round. (Same fidelity fix as per-side strokeWeights.)
      out.cornerRadius = MIXED;
      const n = node as {
        topLeftRadius?: unknown;
        topRightRadius?: unknown;
        bottomRightRadius?: unknown;
        bottomLeftRadius?: unknown;
      };
      const corners = {
        topLeft: n.topLeftRadius,
        topRight: n.topRightRadius,
        bottomRight: n.bottomRightRadius,
        bottomLeft: n.bottomLeftRadius,
      };
      if (Object.values(corners).every(v => typeof v === 'number')) {
        out.cornerRadii = corners as {
          topLeft: number;
          topRight: number;
          bottomRight: number;
          bottomLeft: number;
        };
      }
    }
  }
  // Corner smoothing (the iOS-style squircle curve). Omit Figma's default 0 — a circular corner, and
  // nearly every node's value — so the field only appears when the curve actually differs.
  if ('cornerSmoothing' in node) {
    const smoothing = (node as { cornerSmoothing: unknown }).cornerSmoothing;
    if (typeof smoothing === 'number' && smoothing !== 0) out.cornerSmoothing = smoothing;
  }
  // Blend mode (overlays / multiply / screen). Omit the no-op PASS_THROUGH (the common case) so the
  // field only appears when it actually changes compositing.
  if ('blendMode' in node) {
    const bm = (node as { blendMode: unknown }).blendMode;
    if (typeof bm === 'string' && bm !== 'PASS_THROUGH') out.blendMode = bm;
  }
  // Mask layers clip their later siblings; codegen must know not to render them as ordinary images.
  if ('isMask' in node && (node as { isMask: unknown }).isMask === true) {
    out.isMask = true;
    const mt = (node as { maskType?: unknown }).maskType;
    if (typeof mt === 'string') out.maskType = mt;
  }
  // Ellipse arc data (pie slices, gauges, rings / donuts). Only an EllipseNode exposes arcData; emit
  // it only when the ellipse isn't a plain full disc — a partial sweep or a non-zero innerRadius — so
  // a solid circle stays clean. Otherwise codegen would render a progress ring or pie as a flat
  // circle. startingAngle / endingAngle are radians; innerRadius is 0–1 of the outer radius.
  if ('arcData' in node) {
    const arc = (
      node as { arcData: { startingAngle: number; endingAngle: number; innerRadius: number } }
    ).arcData;
    const sweep = arc.endingAngle - arc.startingAngle;
    const isFullDisc = arc.innerRadius === 0 && sweep >= Math.PI * 2 - 1e-4;
    if (!isFullDisc) {
      out.arcData = {
        startingAngle: arc.startingAngle,
        endingAngle: arc.endingAngle,
        innerRadius: arc.innerRadius,
      };
    }
  }
  // A linear gradient's CSS angle depends on the node's proportions, not just its axis matrix, so
  // the paints of this node get its size threaded in. Paint styles serialize with no size and
  // correctly report no angle.
  const ownerSize =
    typeof out.width === 'number' && typeof out.height === 'number'
      ? { width: out.width, height: out.height }
      : null;
  if ('fills' in node) {
    const fills = (node as { fills: unknown }).fills;
    out.fills = Array.isArray(fills)
      ? fills.map(p => serializePaint(p as Paint, ownerSize))
      : MIXED;
  }
  if ('strokes' in node) {
    const strokes = (node as { strokes: unknown }).strokes;
    if (Array.isArray(strokes) && strokes.length > 0) {
      out.strokes = strokes.map(p => serializePaint(p as Paint, ownerSize));
      const weight = (node as { strokeWeight?: unknown }).strokeWeight;
      if (typeof weight === 'number') {
        out.strokeWeight = weight;
      } else {
        // strokeWeight is figma.mixed → the sides differ. Surface each per-side weight so codegen
        // can emit individual borders (border-t / border-b / …) instead of a uniform border —
        // table row dividers, underline inputs and top-accent rules are all per-side, and
        // collapsing to a single "mixed" loses which edges actually have a stroke.
        out.strokeWeight = MIXED;
        // Per-property cast (matching this file's idiom) rather than `as Record<string, unknown>`:
        // newer plugin-typings include nodes (e.g. SlotNode) without an index signature, so the
        // record cast no longer type-checks.
        const n = node as {
          strokeTopWeight?: unknown;
          strokeRightWeight?: unknown;
          strokeBottomWeight?: unknown;
          strokeLeftWeight?: unknown;
        };
        const sides = {
          top: n.strokeTopWeight,
          right: n.strokeRightWeight,
          bottom: n.strokeBottomWeight,
          left: n.strokeLeftWeight,
        };
        if (Object.values(sides).every(v => typeof v === 'number')) {
          out.strokeWeights = sides as { top: number; right: number; bottom: number; left: number };
        }
      }
      const align = (node as { strokeAlign?: unknown }).strokeAlign;
      if (typeof align === 'string') out.strokeAlign = align;
      // Dash pattern (px on/off runs) → dashed/dotted borders and SVG stroke-dasharray. Empty = solid
      // (the common case) → omit. strokeCap (line ends / arrowheads) omitted at NONE; strokeJoin
      // omitted at the MITER default. These matter for dividers, LINE and VECTOR strokes.
      const dash = (node as { dashPattern?: unknown }).dashPattern;
      if (Array.isArray(dash) && dash.length > 0 && dash.every(d => typeof d === 'number')) {
        out.dashPattern = dash as number[];
      }
      const cap = (node as { strokeCap?: unknown }).strokeCap;
      if (typeof cap === 'string' && cap !== 'NONE') out.strokeCap = cap;
      const join = (node as { strokeJoin?: unknown }).strokeJoin;
      if (typeof join === 'string' && join !== 'MITER') out.strokeJoin = join;
      // Figma Draw strokes. Both outlive `strokes = []` on the node (measured), so they are read
      // only here, where there is a stroke for them to shape.
      const complex = serializeComplexStroke(
        (node as { complexStrokeProperties?: unknown }).complexStrokeProperties,
      );
      if (complex !== undefined) out.complexStrokeProperties = complex;
      const widths = serializeVariableWidthStroke(
        (node as { variableWidthStrokeProperties?: unknown }).variableWidthStrokeProperties,
      );
      if (widths !== undefined) out.variableWidthStrokeProperties = widths;
      // Neither kind draws dashes: a brush, a dynamic stroke and a width profile each draw the
      // stroke solid with the dash pattern still set (measured), so the pattern is not reported.
      if (complex !== undefined || widths !== undefined) delete out.dashPattern;
    }
  }
  if ('effects' in node) {
    const effects = (node as { effects: unknown }).effects;
    if (Array.isArray(effects) && effects.length > 0) {
      out.effects = effects.map(e => serializeEffect(e as Effect, ownerSize));
      // Figma draws a background blur only behind a node with some visible fill: with none, or
      // only fully transparent ones, it draws nothing at all (measured; its own CSS export still
      // writes the backdrop-filter). Mark that here, where the node's fills are in hand.
      if (out.fills !== undefined && out.fills !== MIXED && !out.fills.some(paintIsDrawn)) {
        for (const effect of out.effects) {
          if (effect.type === 'BACKGROUND_BLUR' && effect.visible) effect.drawn = false;
        }
      }
    }
  }
  const ownLayoutMode =
    'layoutMode' in node
      ? (node as { layoutMode: 'NONE' | 'HORIZONTAL' | 'VERTICAL' | 'GRID' }).layoutMode
      : 'NONE';
  if (ownLayoutMode !== 'NONE') out.layout = serializeAutoLayout(node, ownLayoutMode);

  // How the node sizes/positions in its parent (only valid for auto-layout children); otherwise
  // fall back to absolute-positioning constraints. An auto-layout frame outside an auto-layout
  // parent — a component, a frame on the page or in a plain frame, group or section — still sizes
  // itself, HUG or FIXED on each axis (Figma's own "applicable on auto-layout frames, their
  // children"; measured). Without it a hugging component (a button sized by its label) reads the
  // same as one pinned to its width.
  const hasParentLayout = parent !== null && 'layoutMode' in parent;
  const parentLayoutMode = hasParentLayout
    ? (parent as { layoutMode: unknown }).layoutMode
    : undefined;
  const copySizing = (): void => {
    const sizingH = (node as { layoutSizingHorizontal?: unknown }).layoutSizingHorizontal;
    if (typeof sizingH === 'string') out.layoutSizingHorizontal = sizingH;
    const sizingV = (node as { layoutSizingVertical?: unknown }).layoutSizingVertical;
    if (typeof sizingV === 'string') out.layoutSizingVertical = sizingV;
  };
  if (hasParentLayout && parentLayoutMode !== 'NONE') {
    copySizing();
    const grow = (node as { layoutGrow?: unknown }).layoutGrow;
    if (typeof grow === 'number' && grow !== 0) out.layoutGrow = grow;
    const align = (node as { layoutAlign?: unknown }).layoutAlign;
    if (typeof align === 'string' && align !== 'INHERIT') out.layoutAlign = align;
    if ((node as { layoutPositioning?: unknown }).layoutPositioning === 'ABSOLUTE') {
      out.layoutPositioning = 'ABSOLUTE';
    }
    // Inside a GRID parent the child also carries grid placement (anchor / span / per-cell align).
    if (parentLayoutMode === 'GRID') {
      const flowed =
        (parent as { gridItemsPositioning?: unknown }).gridItemsPositioning === 'ROW_AUTO_FLOW';
      const gc = serializeGridChild(node, flowed);
      if (gc !== undefined) out.gridChild = gc;
    }
  } else {
    if (ownLayoutMode !== 'NONE') copySizing();
    if ('constraints' in node) {
      const c = (node as { constraints?: unknown }).constraints;
      if (typeof c === 'object' && c !== null && 'horizontal' in c && 'vertical' in c) {
        out.constraints = {
          horizontal: String((c as { horizontal: unknown }).horizontal),
          vertical: String((c as { vertical: unknown }).vertical),
        };
      }
    }
  }

  // Min/max size bounds — the designer's explicit responsive constraints (→ min-w / max-w /
  // min-h / max-h). They apply to auto-layout frames AND their direct children, so this sits
  // outside the parent-layout branch above (a top-level auto-layout frame carries its own
  // maxWidth). Unset bounds read null and are omitted, so plain nodes stay lean.
  if ('minWidth' in node) {
    const n = node as {
      minWidth?: number | null;
      maxWidth?: number | null;
      minHeight?: number | null;
      maxHeight?: number | null;
    };
    const { minWidth, maxWidth, minHeight, maxHeight } = n;
    if (typeof minWidth === 'number') out.minWidth = minWidth;
    if (typeof maxWidth === 'number') out.maxWidth = maxWidth;
    if (typeof minHeight === 'number') out.minHeight = minHeight;
    if (typeof maxHeight === 'number') out.maxHeight = maxHeight;
  }

  if ('clipsContent' in node) {
    const clipsContent = (node as { clipsContent: unknown }).clipsContent;
    if (typeof clipsContent === 'boolean') out.clipsContent = clipsContent;
  }
  // A frame's own layout grids — the explicit responsive column system (12-col, baseline) a designer
  // sets up. This is ground-truth breakpoint structure codegen otherwise infers; emit only when the
  // frame actually defines grids. overflowDirection is the scroll axis of a clipping frame (→
  // overflow-x/y), omitted at NONE.
  if ('layoutGrids' in node) {
    const grids = (node as { layoutGrids?: unknown }).layoutGrids;
    if (Array.isArray(grids) && grids.length > 0) {
      out.layoutGrids = grids.map(g => serializeLayoutGrid(g as LayoutGrid));
    }
  }
  if ('overflowDirection' in node) {
    const dir = (node as { overflowDirection?: unknown }).overflowDirection;
    if (typeof dir === 'string' && dir !== 'NONE') out.overflowDirection = dir;
  }
  // The sticky half of scrolling: how many leading children stay pinned (→ position: sticky).
  if ('numberOfFixedChildren' in node) {
    const fixed = (node as { numberOfFixedChildren?: unknown }).numberOfFixedChildren;
    if (typeof fixed === 'number' && fixed > 0) out.numberOfFixedChildren = fixed;
  }
  // A locked resize ratio (→ CSS aspect-ratio) — the responsive contract of media boxes.
  if ('targetAspectRatio' in node) {
    const ratio = (node as { targetAspectRatio?: { x?: unknown; y?: unknown } | null })
      .targetAspectRatio;
    // Both axes must be positive: a zero/negative side would emit an invalid `aspect-ratio: x / y`
    // (aspect-[0/9] or a div-by-zero). A locked ratio is always positive, so this only guards the
    // degenerate case — symmetric on x and y rather than checking one side.
    if (
      ratio != null &&
      typeof ratio.x === 'number' &&
      typeof ratio.y === 'number' &&
      ratio.x > 0 &&
      ratio.y > 0
    ) {
      out.targetAspectRatio = { x: ratio.x, y: ratio.y };
    }
  }
  // Dev Mode annotations — the designer's notes written FOR the developer; ground truth.
  if ('annotations' in node) {
    const anns = (node as { annotations?: unknown }).annotations;
    if (Array.isArray(anns) && anns.length > 0) {
      out.annotations = (anns as Annotation[]).map(serializeAnnotation);
    }
  }

  collectStyleLinks(node, out);
  collectComponentProperties(node, out);
  collectPropertyReferences(node, out);

  if (node.type === 'TRANSFORM_GROUP') {
    applyRepeat(node as TransformGroupNode, (node as TransformGroupNode).transformModifiers, out);
  }
  if (node.type === 'TEXT_PATH') serializeTextPath(node as TextPathNode, out);
  // The painted box, for the Draw nodes whose paint can leave their own: a brush / dynamic /
  // variable-width stroke, glyphs set along a path, a repeat group's copies. Read on those alone —
  // a render-bounds read on every node would be a cost (and a field) the rest never need.
  if (
    out.complexStrokeProperties !== undefined ||
    out.variableWidthStrokeProperties !== undefined ||
    node.type === 'TEXT_PATH' ||
    node.type === 'TRANSFORM_GROUP'
  ) {
    const at = (node as { absoluteTransform?: Transform }).absoluteTransform;
    const bounds = renderBoundsOf(
      (node as { absoluteRenderBounds?: Rect | null }).absoluteRenderBounds,
      node.absoluteBoundingBox,
      at === undefined ? undefined : { x: at[0][2], y: at[1][2] },
    );
    if (bounds !== undefined) out.renderBounds = bounds;
  }

  if (node.type === 'TEXT') {
    const text = node as TextNode;
    out.characters = text.characters;
    out.fontSize = typeof text.fontSize === 'number' ? text.fontSize : MIXED;
    out.fontName = isFontName(text.fontName) ? serializeFontName(text.fontName) : MIXED;
    out.textAlignHorizontal = text.textAlignHorizontal;
    out.textAlignVertical = text.textAlignVertical;
    out.lineHeight = serializeLineHeight(text.lineHeight);
    out.letterSpacing = serializeLetterSpacing(text.letterSpacing);
    out.textCase = typeof text.textCase === 'string' ? text.textCase : MIXED;
    out.textDecoration = typeof text.textDecoration === 'string' ? text.textDecoration : MIXED;
    // Node-level layout/overflow props (not per-run) — needed for codegen (ellipsis / line-clamp).
    out.textAutoResize = text.textAutoResize;
    out.textTruncation = text.textTruncation;
    out.maxLines = text.maxLines;
    if (typeof text.paragraphSpacing === 'number') out.paragraphSpacing = text.paragraphSpacing;
    if (typeof text.paragraphIndent === 'number') out.paragraphIndent = text.paragraphIndent;
    // Wrap balancing is per paragraph, so it is `mixed` (a symbol) as soon as two paragraphs
    // disagree. Emit the uniform case node-level; the mixed case drives needsSegments below so the
    // per-paragraph values survive in `segments` rather than vanishing.
    const wrapMixed = typeof text.textWrapStyle === 'symbol';
    if (typeof text.textWrapStyle === 'string') out.textWrapStyle = text.textWrapStyle;
    // Node-level hyperlink: a uniform link over the whole node → <a href>. `hyperlink` is an object
    // when uniform, figma.mixed (a symbol) when only part of the text links (surfaced per-run in
    // segments), null when none. Emit only the uniform-object case; mixed drives needsSegments below.
    // Detect mixed via `typeof === 'symbol'` (the file's type-guard idiom, no figma.mixed ref).
    const link = text.hyperlink;
    const linkMixed = typeof link === 'symbol';
    if (link !== null && !linkMixed && typeof link === 'object') {
      out.hyperlink = { type: link.type, value: link.value };
    }
    // A list carries no node-level accessor, so probe (a cheap range read) to know whether the text is
    // bulleted/numbered — a uniform list has uniform style and wouldn't trip the style-mix test, yet
    // its <ol>/<ul> structure must survive; segments (split on listOptions/indentation) recover it.
    // Gate the probe on a hard line break: a list is inherently multi-line (one paragraph per item),
    // so single-line text (the bulk of nodes — labels, buttons, headings) can't be a meaningful list
    // and skips the probe entirely. This keeps the hot path free of a per-text-node call while still
    // catching every real list. (A one-item single-line list is missed, as it already was on main.)
    const chars = typeof text.characters === 'string' ? text.characters : '';
    let hasList = false;
    if (chars.includes('\n') && typeof text.getRangeListOptions === 'function') {
      const lo = text.getRangeListOptions(0, chars.length);
      hasList =
        typeof lo === 'symbol' || (typeof lo === 'object' && lo !== null && lo.type !== 'NONE');
    }
    // Expand per-run styling when the node varies in style, carries a partial link, or is a list —
    // uniform plain text needs no segments.
    const needsSegments =
      out.fontSize === MIXED ||
      out.fontName === MIXED ||
      out.fills === MIXED ||
      out.textCase === MIXED ||
      out.textDecoration === MIXED ||
      linkMixed ||
      wrapMixed ||
      hasList;
    if (needsSegments && typeof text.getStyledTextSegments === 'function') {
      out.segments = serializeTextSegments(text);
    }
  } else {
    // A FigJam sticky, shape with text, table cell or connector keeps its words in a sublayer no
    // tool can address (text-sublayer.ts): they are read off the container.
    const host = textHostOf(node);
    if (host !== null) {
      out.characters = host.characters;
      // The typography set_text_properties writes. An empty caption names no face and keeps none.
      if (host.characters.length > 0) {
        out.fontSize = typeof host.fontSize === 'number' ? host.fontSize : MIXED;
        out.fontName = isFontName(host.fontName) ? serializeFontName(host.fontName) : MIXED;
        out.lineHeight = serializeLineHeight(host.lineHeight);
        out.letterSpacing = serializeLetterSpacing(host.letterSpacing);
        out.textCase = typeof host.textCase === 'string' ? host.textCase : MIXED;
        out.textDecoration = typeof host.textDecoration === 'string' ? host.textDecoration : MIXED;
        if (typeof host.paragraphSpacing === 'number') out.paragraphSpacing = host.paragraphSpacing;
        if (typeof host.paragraphIndent === 'number') out.paragraphIndent = host.paragraphIndent;
        const link = host.hyperlink;
        if (link !== null && typeof link === 'object') {
          out.hyperlink = { type: link.type, value: link.value };
        }
        // A uniform list varies in no style, so it is probed as a TEXT node's is.
        let hasList = false;
        if (host.characters.includes('\n') && typeof host.getRangeListOptions === 'function') {
          const list = host.getRangeListOptions(0, host.characters.length);
          hasList = typeof list === 'symbol' || list.type !== 'NONE';
        }
        // Mixed runs (one bold word) and lists expand like a TEXT node's.
        const varies = [
          host.fontName,
          host.fontSize,
          host.fills,
          host.textCase,
          host.textDecoration,
          host.hyperlink,
        ].some(value => typeof value === 'symbol');
        if (varies || hasList) {
          out.segments = serializeTextSegments(
            host as unknown as TextNode,
            node as unknown as { width: number; height: number },
          );
        }
      }
    }
  }

  return out;
};

/**
 * Text set along a path (Figma Draw). It carries the run-level half of a TEXT node's typography —
 * font, size, case, tracking, links, fills — but none of the box-level half: no line height,
 * decoration, auto-resize, truncation or paragraphs (measured: the properties do not exist, and
 * per-run values for them are accepted and never drawn). Mixed runs expand into segments exactly as
 * a TEXT node's do.
 */
const serializeTextPath = (text: TextPathNode, out: SerializedNode): void => {
  out.characters = text.characters;
  out.fontSize = typeof text.fontSize === 'number' ? text.fontSize : MIXED;
  out.fontName = isFontName(text.fontName) ? serializeFontName(text.fontName) : MIXED;
  out.letterSpacing = serializeLetterSpacing(text.letterSpacing);
  out.textCase = typeof text.textCase === 'string' ? text.textCase : MIXED;
  out.textAlignHorizontal = text.textAlignHorizontal;
  out.textAlignVertical = text.textAlignVertical;
  const link = text.hyperlink;
  const linkMixed = typeof link === 'symbol';
  if (link !== null && !linkMixed && typeof link === 'object') {
    out.hyperlink = { type: link.type, value: link.value };
  }
  const start = text.textPathStartData;
  if (start.segment !== 0 || start.position !== 0) {
    out.textPathStartData = { segment: start.segment, position: start.position };
  }
  const needsSegments =
    out.fontSize === MIXED ||
    out.fontName === MIXED ||
    out.fills === MIXED ||
    out.textCase === MIXED ||
    out.letterSpacing === MIXED ||
    linkMixed;
  if (needsSegments && text.characters.length > 0) {
    out.segments = serializeTextSegments(text);
  }
};

const isFontName = (value: unknown): value is FontName =>
  typeof value === 'object' && value !== null && 'family' in value && 'style' in value;

/**
 * Copy a Figma `FontName` onto the wire. `variationSettings` is what makes a variable font's weight
 * / slant / optical size visible at all — hand-picking `{ family, style }` (as every one of these
 * call sites used to) reports "Inter Regular" for text that is actually rendering at wght 650.
 * Absent on a static family and on editors predating the API, so it is copied conditionally:
 * `exactOptionalPropertyTypes` forbids writing the key as `undefined`.
 */
export const serializeFontName = (font: FontName): SerializedFontName => {
  const out: SerializedFontName = { family: font.family, style: font.style };
  if (font.variationSettings !== undefined) out.variationSettings = { ...font.variationSettings };
  return out;
};

const toBase = (node: SceneNode, parent: BaseNode | null): SerializedNode =>
  serializeBase({
    id: node.id,
    name: node.name,
    type: node.type,
    visible: node.visible,
    locked: node.locked,
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
    parent: parent === null ? null : { id: parent.id },
  });

/**
 * A repeat group inside an instance reports no modifiers, though its copies are drawn: Figma keeps
 * them on the main component's node, and an instance cannot override them. That node is the last
 * segment of the sublayer's id; its modifiers, applied to this group's own children (which an
 * instance can move), give the copies drawn here. Async, so the synchronous read cannot do it.
 */
export const inheritRepeat = async (
  node: SceneNode,
  out: RepeatFields,
  lookup: (id: string) => Promise<BaseNode | null> = id => figma.getNodeByIdAsync(id),
): Promise<void> => {
  if (node.type !== 'TRANSFORM_GROUP' || out.transformModifiers !== undefined) return;
  if (!node.id.startsWith('I')) return;
  try {
    const source = await lookup(node.id.slice(node.id.lastIndexOf(';') + 1));
    if (source?.type === 'TRANSFORM_GROUP') applyRepeat(node, source.transformModifiers, out);
  } catch {
    // The main component is out of reach (a library not loaded): the group reads as before.
  }
};

/**
 * Synchronous serialization (no mainComponent). Used where async resolution isn't wanted, e.g. the
 * depth/detail-gated get_design_context view.
 */
export const serializeFlatSync = (node: SceneNode): SerializedNode => {
  // Figma properties are native getters, not plain fields. Re-read neither a node's parent nor
  // its scalar/layout values during one snapshot; keep this local so later calls still see edits.
  const parent = node.parent;
  return enrichWithMixins(node, toBase(node, parent), parent);
};

/** Resolve the main component of an INSTANCE (async; tolerates unavailable/missing components). */
const resolveMainComponent = async (
  node: SceneNode,
): Promise<void | SerializedNode['mainComponent']> => {
  if (node.type !== 'INSTANCE') return undefined;
  try {
    const main = await (node as InstanceNode).getMainComponentAsync();
    if (main === null) return undefined;
    const out: NonNullable<SerializedNode['mainComponent']> = {
      id: main.id,
      name: main.name,
      key: main.key,
    };
    // Carry the owning COMPONENT_SET (already loaded as the main component's parent) so consumers can
    // name a variant instance by its set without a doc-wide scan.
    const parent = main.parent;
    if (parent != null && parent.type === 'COMPONENT_SET') {
      out.componentSetId = parent.id;
      out.componentSetName = parent.name;
    }
    return out;
  } catch {
    return undefined;
  }
};

export const serializeFlat = async (node: SceneNode): Promise<SerializedNode> => {
  try {
    const out = serializeFlatSync(node);
    const mainComponent = await resolveMainComponent(node);
    if (mainComponent !== undefined) out.mainComponent = mainComponent;
    await inheritRepeat(node, out);
    return out;
  } catch (error) {
    throw readErrorOf(node, error);
  }
};

/** Main-component lookups allowed in flight at once; past this the oldest is awaited first. */
const MAX_IN_FLIGHT = 512;

/**
 * A size allowance for serialized output, in JSON characters. Passed by reference, so several runs
 * can draw on one allowance — get_nodes_info's trees end up in one result, so they share one.
 */
export interface CharBudget {
  readonly limit: number;
  used: number;
}

/**
 * The allowance for one tool result: its JSON passing {@linkcode TOOL_RESULT_LIMIT_BYTES} means the
 * result cannot be sent at all. Characters are a lower bound on the bytes the result will occupy on
 * the wire (escaping and multi-byte text only add), so a run stopped here was certain not to fit —
 * nothing that would have arrived is ever stopped.
 */
export const resultCharBudget = (): CharBudget => ({ limit: TOOL_RESULT_LIMIT_BYTES, used: 0 });

/** "10.0 MB" — the limit as the refusals below name it. */
export const RESULT_LIMIT_LABEL = `${(TOOL_RESULT_LIMIT_BYTES / 1024 / 1024).toFixed(1)} MB`;

/**
 * Nodes serialized in their input order, and whether that is all of them. `complete` is false when
 * the budget ran out — `nodes` is then a prefix that, with whatever else drew on the same budget,
 * already passes it.
 */
export interface SerializedRun {
  nodes: SerializedNode[];
  complete: boolean;
}

/**
 * Serialize many nodes without holding Figma's thread for the whole run: the synchronous reads are
 * time-sliced (see cooperative.ts), and main-component lookups keep resolving across slices rather
 * than being awaited batch by batch, so a slow lookup overlaps with later reads instead of stalling
 * them. Output order is input order.
 *
 * `budget` stops the run once the JSON of everything drawn against it passes its limit.
 */
const serializeInOrder = async (
  nodes: readonly SceneNode[],
  budget: CharBudget | null,
): Promise<SerializedRun> => {
  const done: SerializedNode[] = [];
  const inFlight: Array<Promise<SerializedNode>> = [];
  const settleOldest = async (): Promise<void> => {
    const out = await inFlight.shift()!;
    done.push(out);
    // +1 for the separating comma.
    if (budget !== null) budget.used += JSON.stringify(out).length + 1;
  };
  const spent = (): boolean => budget !== null && budget.used > budget.limit;
  const abandon = (): SerializedRun => ({ nodes: done, complete: false });
  const slice = new TimeSlice();
  for (const node of nodes) {
    const pending = serializeFlat(node);
    // Marked handled up front: when the run stops early or an earlier node fails, the ones still in
    // flight are dropped, and a rejection among them must not surface as unhandled. Awaiting
    // `pending` itself still throws.
    pending.catch(() => undefined);
    inFlight.push(pending);
    // eslint-disable-next-line no-await-in-loop -- bound outstanding main-component lookups
    if (inFlight.length >= MAX_IN_FLIGHT) await settleOldest();
    if (spent()) return abandon();
    // eslint-disable-next-line no-await-in-loop -- hand the thread back between slices
    if (slice.due()) await slice.yield();
  }
  while (inFlight.length > 0) {
    // eslint-disable-next-line no-await-in-loop -- settle in order so the budget sees a prefix
    await settleOldest();
    if (spent()) return abandon();
  }
  return { nodes: done, complete: true };
};

/** Flat reads (search / scans / selection): every node, in order, unless `budget` runs out. */
export const serializeFlatNodes = (
  nodes: readonly SceneNode[],
  budget: CharBudget | null = null,
): Promise<SerializedRun> => serializeInOrder(nodes, budget);

/**
 * A search / scan reply: every match, or — when the budget stopped the run — the leading matches
 * plus how many there were in all, so the server can say what was left out.
 */
export const toNodeListResult = (
  matches: readonly SceneNode[],
  run: SerializedRun,
): SearchNodesResult =>
  run.complete ? { nodes: run.nodes } : { matchCount: matches.length, nodes: run.nodes };

/**
 * Full recursive serialization of a forest. The tree is flattened (cooperatively), serialized as
 * one ordered run, and rebuilt — so a wide or deep tree gets the same slicing as a flat scan. When
 * `budget` runs out, the partial tree is meaningless and `nodes` is empty.
 */
export const serializeTrees = async (
  roots: readonly SceneNode[],
  budget: CharBudget | null = null,
): Promise<SerializedRun & { total: number }> => {
  const forest = await flattenForest(roots);
  const total = forest.nodes.length;
  const run = await serializeInOrder(forest.nodes, budget);
  if (!run.complete) return { nodes: [], complete: false, total };
  const out: SerializedNode[] = [];
  const childLists: Array<SerializedNode[] | undefined> = [];
  run.nodes.forEach((node, i) => {
    if (forest.hasChildren[i]) {
      // Assigned last, after mainComponent, so `children` stays the final key as it always was.
      const list: SerializedNode[] = [];
      node.children = list;
      childLists[i] = list;
    }
    const parent = forest.parents[i]!;
    (parent < 0 ? out : childLists[parent]!).push(node);
  });
  return { nodes: out, complete: true, total };
};

/**
 * Why a full-tree read stopped: its JSON passed what one tool result can carry. Refused rather than
 * cut, because a tree missing an arbitrary tail reads as complete; the message names the reads that
 * do fit.
 */
export const treeTooLargeError = (tool: string, total: number, subject = 'tree'): Error =>
  new Error(
    `${tool}: this ${subject} has ${total} nodes and serializes past ${RESULT_LIMIT_LABEL} — more ` +
      'than one tool result can carry. Read it in parts: get_node on one of its children, or ' +
      'get_design_context, which splits a large tree into sections.',
  );

/**
 * Whether a serialized fill puts any colour on the node: visible, with some opacity, and — for a
 * gradient — some stop that is not fully transparent. An image, video, pattern or shader fill
 * counts as drawn.
 */
const paintIsDrawn = (paint: SerializedPaint): boolean => {
  if (!paint.visible || paint.opacity <= 0) return false;
  if ('gradientStops' in paint && Array.isArray(paint.gradientStops)) {
    return paint.gradientStops.some(stop => stop.color.a > 0);
  }
  return true;
};

/**
 * `ownerSize` is the node's size, which a progressive blur needs for its ready-made CSS (its ramp
 * is in fractions of the node); an effect style has no node and passes `null`, as a paint style
 * does.
 */
export const serializeEffect = (
  effect: Effect,
  ownerSize: PaintOwnerSize | null,
): SerializedEffect => {
  // Shadow bindings (colour / radius / spread / offsetX / offsetY) live on the effect itself; a
  // shadow whose colour is a variable otherwise reads as a hard-coded RGBA (issue #164).
  const bound = collectBindings((effect as { boundVariables?: unknown }).boundVariables);
  if (effect.type === 'DROP_SHADOW' || effect.type === 'INNER_SHADOW') {
    const shadow: SerializedEffect = {
      type: effect.type,
      visible: effect.visible,
      radius: effect.radius,
      color: { r: effect.color.r, g: effect.color.g, b: effect.color.b, a: effect.color.a },
      offset: { x: effect.offset.x, y: effect.offset.y },
      spread: effect.spread ?? 0,
      ...(bound === undefined ? {} : { boundVariables: bound }),
    };
    // Only the departures from what a plain box-shadow already draws: a drop shadow that shows
    // through the node's translucent areas, and a blend other than normal.
    if (effect.type === 'DROP_SHADOW' && effect.showShadowBehindNode === true) {
      shadow.showShadowBehindNode = true;
    }
    if (typeof effect.blendMode === 'string' && effect.blendMode !== 'NORMAL') {
      shadow.blendMode = effect.blendMode;
    }
    return shadow;
  }
  // Blurs / textures / glass carry radius; a shader carries its id + values; noise, texture, glass
  // and a progressive blur carry their own fields.
  const out: SerializedEffect = { type: effect.type, visible: effect.visible };
  if ('radius' in effect && typeof effect.radius === 'number') out.radius = effect.radius;
  if (effect.type === 'SHADER') Object.assign(out, serializeShader(effect));
  if (effect.type === 'NOISE') Object.assign(out, serializeNoise(effect));
  if (effect.type === 'TEXTURE') Object.assign(out, serializeTexture(effect));
  if (effect.type === 'GLASS') Object.assign(out, serializeGlass(effect));
  if (effect.type === 'LAYER_BLUR' || effect.type === 'BACKGROUND_BLUR') {
    Object.assign(out, serializeProgressiveBlur(effect, ownerSize));
  }
  if (bound !== undefined) out.boundVariables = bound;
  return out;
};

/** A noise-style size: the vector is the size; the scalar (its X) stands in only without one. */
const sizeVector = (size: number, vector: Vector | undefined): { x: number; y: number } =>
  vector === undefined ? { x: size, y: size } : { x: vector.x, y: vector.y };

const rgbaOf = (c: RGBA): NonNullable<SerializedEffect['color']> => ({
  r: c.r,
  g: c.g,
  b: c.b,
  a: c.a,
});

/**
 * A noise effect's settings, read the way the Noise panel shows them. Four readings of the live
 * object depart from the typings:
 *
 * - `noiseSize` is the X alone; the Y is only in `noiseSizeVector`, so with X 5 / Y 10 the scalar
 *   reads 5. The vector is the size; the scalar stands in only where no vector is reported.
 * - A MULTITONE effect still reports a `color`, but the panel has no colour row for it and the
 *   value does not move when the panel's opacity does — a leftover, not a setting, so it is left
 *   out rather than handed on as if the designer had chosen it.
 * - `blendMode` is declared, but no noise object carries it, not even after a blend mode is picked
 *   from the panel, and Figma rejects the key when an effect is written. It cannot be read, so it
 *   is not emitted.
 * - A variable the panel binds to a noise field leaves the effect's own `boundVariables` empty;
 *   only the node's `boundVariables.effects` names it, so which field it drives cannot be told
 *   here.
 */
const serializeNoise = (noise: NoiseEffect): Partial<SerializedEffect> => {
  const out: Partial<SerializedEffect> = {
    noiseType: noise.noiseType,
    noiseSizeVector: sizeVector(
      noise.noiseSize,
      (noise as { noiseSizeVector?: Vector }).noiseSizeVector,
    ),
    density: noise.density,
  };
  if (noise.noiseType === 'MULTITONE') out.opacity = noise.opacity;
  else out.color = rgbaOf(noise.color);
  if (noise.noiseType === 'DUOTONE') out.secondaryColor = rgbaOf(noise.secondaryColor);
  return out;
};

/**
 * A texture roughens the edges of everything it covers: `noiseSizeVector` is the grain, `radius`
 * how far it displaces, and `clipToShape` whether the roughening stays inside the node's shape —
 * clipped, a plain solid shape shows no change at all (measured).
 */
const serializeTexture = (texture: TextureEffect): Partial<SerializedEffect> => ({
  noiseSizeVector: sizeVector(
    texture.noiseSize,
    (texture as { noiseSizeVector?: Vector }).noiseSizeVector,
  ),
  clipToShape: texture.clipToShape,
});

/**
 * Glass, as its panel shows it: Light (angle in degrees, intensity 0–1), Refraction, Depth,
 * Dispersion and Splay (0–1 for the panel's 0–100, Depth as is); its Frost is `radius`. `splay` is
 * on the live object though the typings leave it out. It reads `null` on a glass never given one
 * (an API write without it), and a number once the panel has set it, 0 included, so it is carried
 * only as a number.
 */
const serializeGlass = (glass: GlassEffect): Partial<SerializedEffect> => {
  const out: Partial<SerializedEffect> = {
    lightIntensity: glass.lightIntensity,
    lightAngle: glass.lightAngle,
    refraction: glass.refraction,
    depth: glass.depth,
    dispersion: glass.dispersion,
  };
  const splay = (glass as { splay?: unknown }).splay;
  if (typeof splay === 'number') out.splay = splay;
  return out;
};

/**
 * A progressive blur ramps from `startRadius` at `startOffset` to `radius` at `endOffset` (offsets
 * in fractions of the node). A normal blur — every blur written before progressive blurs existed
 * reads `blurType: 'NORMAL'` — adds nothing, so its output is what it always was.
 */
const serializeProgressiveBlur = (
  blur: BlurEffect,
  ownerSize: PaintOwnerSize | null,
): Partial<SerializedEffect> => {
  if ((blur as { blurType?: unknown }).blurType !== 'PROGRESSIVE') return {};
  const p = blur as BlurEffectProgressive;
  const out: Partial<SerializedEffect> = {
    blurType: 'PROGRESSIVE',
    startRadius: p.startRadius,
    startOffset: { x: p.startOffset.x, y: p.startOffset.y },
    endOffset: { x: p.endOffset.x, y: p.endOffset.y },
  };
  const layers = cssProgressiveBlurLayers(p, ownerSize);
  if (layers !== undefined) out.cssLayers = layers;
  return out;
};

/**
 * A variable's designer-declared code-side names ({ WEB / ANDROID / iOS → string }), dropping empty
 * strings (a cleared declaration). Returns undefined when nothing meaningful is declared, so
 * callers only emit the field when it carries real intent. Shared by get_variable_defs and
 * get_design_context's resolveTokens.
 */
export const serializeCodeSyntax = (raw: unknown): Record<string, string> | undefined => {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const out: Record<string, string> = {};
  for (const [platform, name] of Object.entries(raw)) {
    if (typeof name === 'string' && name !== '') out[platform] = name;
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

export const serializeLayoutGrid = (grid: LayoutGrid): SerializedLayoutGrid => {
  // sectionSize / count / offset / gutterSize can each be variable-bound, on the grid object.
  const bound = collectBindings((grid as { boundVariables?: unknown }).boundVariables);
  // The overlay's colour, so a grid read here writes back as it was: set_layout_grids and the grid
  // styles used to drop it, and every write reset it to Figma's red at 10%. Copied as Figma holds
  // it, like a paint's colour (document space, no rounding), and absent only where Figma gives none.
  const color = gridColor(grid);
  if (grid.pattern === 'GRID') {
    return {
      pattern: 'GRID',
      visible: grid.visible ?? true,
      sectionSize: grid.sectionSize,
      ...(color === undefined ? {} : { color }),
      ...(bound === undefined ? {} : { boundVariables: bound }),
    };
  }
  const out: SerializedLayoutGrid = {
    pattern: grid.pattern,
    visible: grid.visible ?? true,
    count: grid.count,
    gutterSize: grid.gutterSize,
    alignment: grid.alignment,
  };
  if (typeof grid.sectionSize === 'number') out.sectionSize = grid.sectionSize;
  // offset = the page margin between the grid and the frame edge (→ container horizontal padding).
  // Omit the no-op (0) and the CENTER case (which ignores offset) so only a real margin surfaces.
  if (typeof grid.offset === 'number' && grid.offset !== 0 && grid.alignment !== 'CENTER') {
    out.offset = grid.offset;
  }
  if (color !== undefined) out.color = color;
  // Last, so a bound grid reads as "the grid, then what it binds" — the order every other
  // serializer here emits.
  if (bound !== undefined) out.boundVariables = bound;
  return out;
};

/** A layout grid's colour as plain RGBA, or undefined when the object carries none. */
const gridColor = (
  grid: LayoutGrid,
): { r: number; g: number; b: number; a: number } | undefined => {
  const c = (grid as { color?: Partial<RGBA> }).color;
  if (
    c === undefined ||
    typeof c.r !== 'number' ||
    typeof c.g !== 'number' ||
    typeof c.b !== 'number' ||
    typeof c.a !== 'number'
  ) {
    return undefined;
  }
  return { r: c.r, g: c.g, b: c.b, a: c.a };
};
