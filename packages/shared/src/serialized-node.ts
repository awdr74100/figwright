import { z } from 'zod';

export const MIXED = 'mixed' as const;
export type Mixed = typeof MIXED;

/**
 * Leads a colour-carrying read from a Display P3 document, and is absent otherwise. Every colour in
 * such a document — fills, strokes, gradient stops, effects, text runs and variable values, as
 * r/g/b or as hex — is a P3 colour, not sRGB: `#CC6633` there paints what CSS writes as
 * `color(display-p3 0.8 0.4 0.2)`, and emitted as a plain hex it renders visibly duller (measured
 * up to 102/255 off on a saturated green). An sRGB or unmanaged document's hex is the plain hex it
 * reads as, so it carries no marker. Writes take the same channels back; a colour taken from code
 * names `space: 'SRGB'` instead.
 */
export const DisplayP3MarkerSchema = z.literal('DISPLAY_P3');

export const SerializedColorSchema = z.object({
  r: z.number(),
  g: z.number(),
  b: z.number(),
});
export type SerializedColor = z.infer<typeof SerializedColorSchema>;

/** RGBA color (effects / variable color values carry alpha). RGB inputs are normalised to a=1. */
export const SerializedRGBASchema = z.object({
  r: z.number(),
  g: z.number(),
  b: z.number(),
  a: z.number(),
});
export type SerializedRGBA = z.infer<typeof SerializedRGBASchema>;

/**
 * Variable bindings carried _on_ a paint / effect / layout grid / gradient stop — `field` → the
 * bound variable's id (e.g. `{ color: "VariableID:5:12" }`). Figma keeps these bindings on the
 * object itself, not in the owning node's `boundVariables`, which is why a bound shadow colour or
 * fill colour is invisible unless it is read from here (issue #164). Field names are passed through
 * as Figma reports them rather than filtered against a hard-coded list, so a newly bindable field
 * is never silently dropped. Each field binds exactly one variable (unlike a node's own
 * `boundVariables`, where a field maps to a list). Ids resolve to names via the result's
 * `variables` table (get_styles / get_design_context) or get_variable_defs.
 *
 * Read-only: the write tools (set_fills / set_effects / set_layout_grids / create_* / update_*)
 * ignore this field — binding a variable goes through bind_variable_to_paint.
 */
export const SerializedBindingsSchema = z.record(z.string(), z.string());
export type SerializedBindings = z.infer<typeof SerializedBindingsSchema>;

/** A value that stands in for a variable — Figma's own `{ type: 'VARIABLE_ALIAS', id }` form. */
export const SerializedVariableAliasSchema = z.object({
  type: z.literal('VARIABLE_ALIAS'),
  id: z.string(),
});
export type SerializedVariableAlias = z.infer<typeof SerializedVariableAliasSchema>;

/** A shader colour: RGB or RGBA (0–1), or a variable alias. */
const ShaderColorSchema = z.union([
  z.strictObject({ r: z.number(), g: z.number(), b: z.number(), a: z.number().optional() }),
  SerializedVariableAliasSchema,
]);

/**
 * One shader property value. Which shape is valid follows the property's declared `type`: BOOLEAN /
 * TEXT / NUMBER are primitives, COLOR an RGB(A), POINT `{x,y}`, LINE `{x,y,x2,y2}`, CIRCLE
 * `{x,y,radius}`, CIRCLE_POINT `{x,y,radius,angle}`, COLOR_POINT `{x,y,color}`, GRADIENT `{stops}`.
 * Any value — or a colour nested inside one — can instead be a variable alias. The object members
 * are strict because they share keys: a loose `{x,y}` would accept a LINE and strip its `x2/y2`.
 */
export const SerializedShaderValueSchema = z.union([
  z.boolean(),
  z.string(),
  z.number(),
  SerializedVariableAliasSchema,
  z.strictObject({ r: z.number(), g: z.number(), b: z.number(), a: z.number().optional() }),
  z.strictObject({ x: z.number(), y: z.number() }),
  z.strictObject({ x: z.number(), y: z.number(), x2: z.number(), y2: z.number() }),
  z.strictObject({ x: z.number(), y: z.number(), radius: z.number() }),
  z.strictObject({ x: z.number(), y: z.number(), radius: z.number(), angle: z.number() }),
  z.strictObject({ x: z.number(), y: z.number(), color: ShaderColorSchema }),
  z.strictObject({
    stops: z.array(z.strictObject({ position: z.number(), color: ShaderColorSchema })),
  }),
]);
export type SerializedShaderValue = z.infer<typeof SerializedShaderValueSchema>;

/**
 * One property of an applied shader: its current value, plus — when Figma supplies the shader's
 * property metadata (plugin-typings 1.141) — its name, declared type and description, which is what
 * turns an opaque definition id into something a reader can act on. `id` is the property-definition
 * id Figma keys the values by. A value bound to a variable arrives as an alias, and Figma lists
 * that variable in the owning node's own `boundVariables` too (measured, nested gradient stops
 * included).
 */
export const SerializedShaderPropertySchema = z.object({
  id: z.string(),
  /**
   * The parameter's identifier as the shader declares it — not necessarily the label Figma's panel
   * shows (measured: `warp` is shown as "Flow", `rotationSpeed` as "Speed"). A dropdown parameter
   * arrives as its NUMBER index, with no option labels.
   */
  name: z.string().optional(),
  /**
   * BOOLEAN / TEXT / NUMBER / COLOR / POINT / LINE / CIRCLE / … — passed through as Figma reports
   * it.
   */
  type: z.string().optional(),
  value: SerializedShaderValueSchema,
  description: z.string().optional(),
});
export type SerializedShaderProperty = z.infer<typeof SerializedShaderPropertySchema>;

const SolidPaintSchema = z.object({
  type: z.literal('SOLID'),
  visible: z.boolean(),
  opacity: z.number(),
  color: SerializedColorSchema,
  /** `{ color: variableId }` when the designer bound the paint's colour to a variable. */
  boundVariables: SerializedBindingsSchema.optional(),
});

/** A gradient color stop: position 0–1 along the gradient + its RGBA color. */
export const SerializedColorStopSchema = z.object({
  position: z.number(),
  color: SerializedRGBASchema,
  /** `{ color: variableId }` — a gradient stop binds its colour independently of its siblings. */
  boundVariables: SerializedBindingsSchema.optional(),
});
export type SerializedColorStop = z.infer<typeof SerializedColorStopSchema>;

/**
 * Gradient paint. `gradientTransform` is the Figma Plugin API's 2×3 affine matrix (rows of 3) that
 * positions the gradient — it round-trips directly into write tools (unlike the REST API's
 * gradientHandlePositions, which we don't use plugin-side).
 */
const GradientPaintSchema = z.object({
  type: z.enum(['GRADIENT_LINEAR', 'GRADIENT_RADIAL', 'GRADIENT_ANGULAR', 'GRADIENT_DIAMOND']),
  visible: z.boolean(),
  opacity: z.number(),
  gradientStops: z.array(SerializedColorStopSchema),
  gradientTransform: z.array(z.array(z.number())),
  /**
   * The ready-to-emit CSS angle in degrees for `linear-gradient(<deg>, …)`, derived from
   * `gradientTransform` AND the owning node's aspect ratio — the same matrix is a different angle
   * on a differently shaped node, so it cannot be read off the matrix alone.
   *
   * Present only on `GRADIENT_LINEAR` paints serialized as part of a node. Absent on a paint style
   * (a style belongs to no node, so it has no aspect ratio and no derivable angle) and on the
   * radial / angular / diamond types, whose CSS mapping is a centre and radii rather than an
   * angle.
   */
  cssAngle: z.number().optional(),
});

/**
 * IMAGE / VIDEO. scaleMode (the object-fit equivalent: FILL=cover, FIT=contain, CROP, TILE=repeat)
 * is carried so an exported image gets the right fit; the raster bytes themselves stay out of scope
 * (exported separately via get_screenshot). (PATTERN and SHADER have their own schemas below.)
 */
const OtherPaintSchema = z.object({
  type: z.enum(['IMAGE', 'VIDEO']),
  visible: z.boolean(),
  opacity: z.number(),
  scaleMode: z.enum(['FILL', 'FIT', 'CROP', 'TILE']).optional(),
  /**
   * CROP only: the 2×3 matrix mapping the layer's 0–1 box into the image's 0–1 space — which part
   * of the image shows. Without it a crop is indistinguishable from a centred cover.
   */
  imageTransform: z.array(z.array(z.number())).optional(),
  /**
   * CROP only: the CSS transform that reproduces the crop on an `<img>` filling an overflow-hidden
   * box from its top-left (`transform-origin: 0 0`). Absent when the matrix cannot be inverted, or
   * when it rotates the image and the owner's size (which the rotation depends on) is unknown.
   */
  cssTransform: z.string().optional(),
  /**
   * True when the fill carries non-zero image adjustments (exposure / contrast / saturation /
   * temperature / tint / highlights / shadows). The original bytes (save_image_fills) do NOT
   * include them, so an adjusted image must ship as the composited render (get_screenshot), or the
   * colour grading is silently lost. Omitted when untouched.
   */
  filtersApplied: z.boolean().optional(),
});

/**
 * PATTERN — a source node tiled across the fill (a newer Figma feature). The tile artwork itself
 * lives at `sourceNodeId` and is exported separately (like a raster) via get_screenshot; we carry
 * the geometry needed to reconstruct the tiling in code. `spacing` (0,0) and the two alignments
 * 'START' are the no-op defaults, omitted by the serializer to keep the payload lean.
 * `verticalAlignment` is real but missing from the plugin typings (measured: every pattern paint
 * reports it, and setFillsAsync honours it).
 */
const PatternPaintSchema = z.object({
  type: z.literal('PATTERN'),
  visible: z.boolean(),
  opacity: z.number(),
  sourceNodeId: z.string(),
  tileType: z.enum(['RECTANGULAR', 'HORIZONTAL_HEXAGONAL', 'VERTICAL_HEXAGONAL']),
  scalingFactor: z.number(),
  spacing: z.object({ x: z.number(), y: z.number() }).optional(),
  horizontalAlignment: z.enum(['START', 'CENTER', 'END']).optional(),
  verticalAlignment: z.enum(['START', 'CENTER', 'END']).optional(),
});

/**
 * SHADER — a procedural fill with no CSS translation; its pixels ship as the composited render
 * (get_screenshot). What is carried is its identity and parameters, so a reader can tell which
 * shader it is, what it is set to, and which of those settings are driven by variables.
 */
const ShaderPaintSchema = z.object({
  type: z.literal('SHADER'),
  visible: z.boolean(),
  opacity: z.number(),
  /** The shader's id — the same one `listAvailableShaders` / `importShaderById` use. */
  shaderId: z.string(),
  /** Its property values, in the order Figma reports them; omitted when there are none. */
  shaderProperties: z.array(SerializedShaderPropertySchema).optional(),
});

export const SerializedPaintSchema = z.discriminatedUnion('type', [
  SolidPaintSchema,
  GradientPaintSchema,
  OtherPaintSchema,
  PatternPaintSchema,
  ShaderPaintSchema,
]);
export type SerializedPaint = z.infer<typeof SerializedPaintSchema>;

export const SerializedFontNameSchema = z.object({
  family: z.string(),
  style: z.string(),
  /**
   * Variable-font axis values keyed by OpenType axis tag — `{ wght: 650, slnt: -5 }`, the same
   * shape as CSS `font-variation-settings`. Figma reports every axis the family defines, not just
   * the ones overridden, so a static family carries none and the field is absent. Two runs sharing
   * a family + style but disagreeing here are genuinely different type: this is the dimension that
   * makes them distinguishable.
   */
  variationSettings: z.record(z.string(), z.number()).optional(),
});
export type SerializedFontName = z.infer<typeof SerializedFontNameSchema>;

/**
 * Bounded effect wire-format: shadows carry color / offset / spread; blurs & textures carry radius;
 * a shader carries its id + property values; noise carries its kind, grain, density and colours;
 * glass carries only type + visible. `type` is the Figma effect type literal. (Lives here, not in
 * styles.ts, so both node serialization and style serialization can share it.)
 */
export const SerializedEffectSchema = z.object({
  type: z.string(),
  visible: z.boolean(),
  radius: z.number().optional(),
  color: SerializedRGBASchema.optional(),
  offset: z.object({ x: z.number(), y: z.number() }).optional(),
  spread: z.number().optional(),
  /**
   * Per-field bindings on this shadow — Figma allows `color`, `radius`, `spread`, `offsetX` and
   * `offsetY`. Present only when at least one is bound.
   */
  boundVariables: SerializedBindingsSchema.optional(),
  /** SHADER effects only — see the SHADER paint; the same two fields, with the same meaning. */
  shaderId: z.string().optional(),
  shaderProperties: z.array(SerializedShaderPropertySchema).optional(),
  /**
   * NOISE effects only. MONOTONE grains in `color`; DUOTONE in `color` and `secondaryColor`;
   * MULTITONE has no colour setting, so it carries no `color` — only `opacity`.
   */
  noiseType: z.enum(['MONOTONE', 'DUOTONE', 'MULTITONE']).optional(),
  /** NOISE only: grain size on each axis, the panel's Noise size X / Y. */
  noiseSizeVector: z.object({ x: z.number(), y: z.number() }).optional(),
  /**
   * NOISE only: grain density, 0–1 for the panel's 0–100%. A value above 1 can only come from a
   * number variable bound to it, and renders as a solid tint of the grain colour.
   */
  density: z.number().optional(),
  /** DUOTONE noise only: the second grain colour. */
  secondaryColor: SerializedRGBASchema.optional(),
  /** MULTITONE noise only: the grains' opacity, 0–1. */
  opacity: z.number().optional(),
  /**
   * DROP_SHADOW only, present only when true: the shadow also shows through the node's translucent
   * areas. A plain CSS `box-shadow` draws only outside the box (measured identical to Figma's
   * `false`); this needs the shadow as a box underneath the node instead.
   */
  showShadowBehindNode: z.literal(true).optional(),
  /** Shadows only, present only when not NORMAL: the blend mode the shadow is composited with. */
  blendMode: z.string().optional(),
  /**
   * TEXTURE only: whether the roughened edges stay inside the node's shape. Its grain is
   * `noiseSizeVector` and its displacement `radius`.
   */
  clipToShape: z.boolean().optional(),
  /**
   * GLASS only, as its panel shows them: Light intensity (0–1) and angle (degrees), Refraction,
   * Dispersion and Splay (0–1), Depth (≥ 1). Its Frost is `radius`.
   */
  lightIntensity: z.number().optional(),
  lightAngle: z.number().optional(),
  refraction: z.number().optional(),
  depth: z.number().optional(),
  dispersion: z.number().optional(),
  splay: z.number().optional(),
  /**
   * LAYER_BLUR / BACKGROUND_BLUR, present only for a progressive blur: the blur ramps from
   * `startRadius` at `startOffset` to `radius` at `endOffset`, offsets in fractions of the node. A
   * normal blur carries none of these.
   */
  blurType: z.literal('PROGRESSIVE').optional(),
  startRadius: z.number().optional(),
  startOffset: z.object({ x: z.number(), y: z.number() }).optional(),
  endOffset: z.object({ x: z.number(), y: z.number() }).optional(),
  /**
   * A progressive blur's ready-to-emit CSS, bottom layer first, each a declaration list — derived
   * from the node's size, so absent on an effect style. BACKGROUND_BLUR: overlay boxes covering the
   * node, stacked in this order over its background. LAYER_BLUR: the first styles the node's
   * content, every later one a copy of that content stacked over it. Read-only: writing ignores
   * it.
   */
  cssLayers: z.array(z.string()).optional(),
  /**
   * BACKGROUND_BLUR on a node, present only as `false`: Figma draws nothing for it, because the
   * node has no visible fill with any opacity (none, hidden, or fully transparent — measured; one
   * at 1% blurs the whole shape). A CSS backdrop-filter would still blur, so emit none.
   */
  drawn: z.literal(false).optional(),
});
export type SerializedEffect = z.infer<typeof SerializedEffectSchema>;

/**
 * One Dev Mode annotation: the designer's note written for the developer. Lives here (not in
 * queries.ts, which imports from this module) so node serialization can embed annotations on
 * SerializedNode while get_annotations keeps returning the same shape.
 */
export const SerializedAnnotationSchema = z.object({
  label: z.string().optional(),
  labelMarkdown: z.string().optional(),
  categoryId: z.string().optional(),
  /** The annotation's pinned property names, e.g. ["fills", "cornerRadius"]. */
  properties: z.array(z.string()).optional(),
});
export type SerializedAnnotation = z.infer<typeof SerializedAnnotationSchema>;

/**
 * `pattern` is ROWS / COLUMNS / GRID; column/row grids add count / gutterSize / alignment / offset.
 * `offset` is the margin between the grid and the frame edge — the responsive container's
 * horizontal page margin (→ container padding); omitted when 0 or when alignment is CENTER (which
 * ignores it).
 */
export const SerializedLayoutGridSchema = z.object({
  pattern: z.string(),
  visible: z.boolean(),
  sectionSize: z.number().optional(),
  count: z.number().optional(),
  gutterSize: z.number().optional(),
  alignment: z.string().optional(),
  offset: z.number().optional(),
  /**
   * The grid's colour in the editor, r / g / b / a in 0–1, in the document's colour space — how the
   * overlay is drawn on the canvas, not anything rendered, so get_design_context leaves it out.
   * Figma's default, which a grid written without one gets, is red at 10%.
   */
  color: z.object({ r: z.number(), g: z.number(), b: z.number(), a: z.number() }).optional(),
  /** Per-field bindings — Figma allows `sectionSize`, `count`, `offset` and `gutterSize`. */
  boundVariables: SerializedBindingsSchema.optional(),
});
export type SerializedLayoutGrid = z.infer<typeof SerializedLayoutGridSchema>;

/**
 * A layout grid as get_design_context carries it: without `color`, which is how the editor draws
 * the overlay and nothing the code renders. Kept out of the schema as well as the output, so
 * design_diff baselines keep the shape they were captured in.
 */
export const DesignContextLayoutGridSchema = SerializedLayoutGridSchema.omit({ color: true });
export type DesignContextLayoutGrid = z.infer<typeof DesignContextLayoutGridSchema>;

/** One grid track (a row or column) in a GRID auto-layout: FLEX (fr fraction) or FIXED (px). */
export const SerializedGridTrackSchema = z.object({
  type: z.string(), // FLEX | FIXED
  value: z.number(),
});
export type SerializedGridTrack = z.infer<typeof SerializedGridTrackSchema>;

/**
 * Auto Layout summary (present when layoutMode is HORIZONTAL / VERTICAL / GRID). padding is common
 * to all three. H/V carry itemSpacing + primary/counterAxisAlignItems (→ flex gap + justify/align);
 * GRID carries gridRow/ColumnCount + gridRow/ColumnGap + track sizes instead (→ CSS Grid).
 */
export const SerializedAutoLayoutSchema = z.object({
  mode: z.enum(['HORIZONTAL', 'VERTICAL', 'GRID']),
  paddingTop: z.number(),
  paddingRight: z.number(),
  paddingBottom: z.number(),
  paddingLeft: z.number(),
  // HORIZONTAL / VERTICAL only
  itemSpacing: z.number().optional(),
  primaryAxisAlignItems: z.string().optional(),
  counterAxisAlignItems: z.string().optional(),
  layoutWrap: z.string().optional(),
  // WRAP only: gap between wrapped tracks (cross-axis: rows of a horizontal wrap, columns of a
  // vertical one) + how those tracks distribute. Without these a wrapping flex (tag cloud / chip
  // group / gallery) keeps its primary `itemSpacing` but loses the track gap entirely → codegen
  // guesses it. Omitted unless layoutWrap is WRAP and the value is non-default; the spacing is also
  // omitted under SPACE_BETWEEN, where Figma ignores it.
  counterAxisSpacing: z.number().optional(),
  counterAxisAlignContent: z.string().optional(),
  /**
   * True when later siblings paint UNDER earlier ones (Figma's canvas order reversed) — the stacked
   * avatars / overlapping cards pattern (usually with negative itemSpacing). CSS paints later DOM
   * elements on top, so codegen must reverse z-index (or reverse the DOM + flex-direction), or the
   * stack overlaps the wrong way. Omitted when false (the default painting order).
   */
  itemReverseZIndex: z.boolean().optional(),
  /**
   * True when strokes take up layout space (Figma's default excludes them): every gap/padding
   * around a bordered child effectively grows by the stroke weight — the CSS analogue of a border
   * inside box-sizing. Omitted when false (the default).
   */
  strokesIncludedInLayout: z.boolean().optional(),
  // GRID only
  gridRowCount: z.number().optional(),
  gridColumnCount: z.number().optional(),
  // Present only when non-default: absent = MANUAL placement / a fixed row count.
  gridItemsPositioning: z.enum(['MANUAL', 'ROW_AUTO_FLOW']).optional(),
  gridAutoTracks: z.enum(['NONE', 'ROWS']).optional(),
  gridRowGap: z.number().optional(),
  gridColumnGap: z.number().optional(),
  gridRowSizes: z.array(SerializedGridTrackSchema).optional(),
  gridColumnSizes: z.array(SerializedGridTrackSchema).optional(),
  /**
   * True when gridRowSizes / gridColumnSizes were left out: Figma's plugin runtime spends callback
   * ids on every grid track it hands out and never returns them, and this plugin session has run
   * out (after about 4,400 track reads). Counts, gaps and modes are still exact; reopening the
   * Figwright plugin restores the sizes. Never treat the missing sizes as equal tracks.
   */
  gridTrackSizesUnavailable: z.literal(true).optional(),
});
export type SerializedAutoLayout = z.infer<typeof SerializedAutoLayoutSchema>;

/**
 * A child's placement inside a GRID auto-layout parent (only emitted when the parent's layoutMode
 * is GRID and the child carries non-default placement). anchor index is 0-based and present only
 * when the child is pinned to a specific cell (auto-flowed children have anchor -1 → omitted); span
 * is present only when > 1; align only when not AUTO. The whole object is omitted for a plain
 * auto-flowed cell. Maps to CSS Grid `grid-row` / `grid-column` (anchor+1 / span) + `justify-self`
 * / `align-self`.
 */
export const SerializedGridChildSchema = z.object({
  rowAnchorIndex: z.number().optional(),
  columnAnchorIndex: z.number().optional(),
  rowSpan: z.number().optional(),
  columnSpan: z.number().optional(),
  horizontalAlign: z.string().optional(),
  verticalAlign: z.string().optional(),
});
export type SerializedGridChild = z.infer<typeof SerializedGridChildSchema>;

/**
 * Non-auto-layout positioning constraints (horizontal / vertical), e.g. MIN / CENTER / STRETCH /
 * SCALE.
 */
export const SerializedConstraintsSchema = z.object({
  horizontal: z.string(),
  vertical: z.string(),
});
export type SerializedConstraints = z.infer<typeof SerializedConstraintsSchema>;

/** Unit is PIXELS / PERCENT / AUTO; AUTO omits value. (Shared by node + text-style serialization.) */
export const SerializedLineHeightSchema = z.object({
  unit: z.string(),
  value: z.number().optional(),
});
export type SerializedLineHeight = z.infer<typeof SerializedLineHeightSchema>;

export const SerializedLetterSpacingSchema = z.object({
  unit: z.string(),
  value: z.number(),
});
export type SerializedLetterSpacing = z.infer<typeof SerializedLetterSpacingSchema>;

/** Bound shared-style ids (link a node to design-system styles → tokens for codegen). */
export const SerializedStyleIdsSchema = z.object({
  fill: z.string().optional(),
  stroke: z.string().optional(),
  effect: z.string().optional(),
  grid: z.string().optional(),
  text: z.string().optional(),
});
export type SerializedStyleIds = z.infer<typeof SerializedStyleIdsSchema>;

/** One instance component property (variant / boolean / text / instance-swap). */
export const SerializedComponentPropertySchema = z.object({
  type: z.string(),
  value: z.union([z.string(), z.boolean()]),
});
export type SerializedComponentProperty = z.infer<typeof SerializedComponentPropertySchema>;

/** The main component an INSTANCE points to (lets codegen map the instance to a library component). */
export const SerializedMainComponentSchema = z.object({
  id: z.string(),
  name: z.string(),
  key: z.string(),
  // When the main component is a variant (child of a COMPONENT_SET), `name` is the variant signature
  // ("Size=Large, State=Hover") — useless for reuse. These carry the owning set's identity so a
  // consumer can group/name by the set ("Button") without a doc-wide scan. Absent for standalone
  // components (no set parent).
  componentSetId: z.string().optional(),
  componentSetName: z.string().optional(),
});
export type SerializedMainComponent = z.infer<typeof SerializedMainComponentSchema>;

/** A hyperlink target on a text run or node: a URL, or an in-file NODE link (`value` is the id). */
export const SerializedHyperlinkSchema = z.object({
  type: z.string(),
  value: z.string(),
});
export type SerializedHyperlink = z.infer<typeof SerializedHyperlinkSchema>;

/**
 * A run of uniformly-styled characters within a mixed-style TEXT node (→ inline spans / links).
 * `lineHeight` / `letterSpacing` are per-run overrides (omitted at their no-op default so a plain
 * run stays lean); `hyperlink` makes the run an `<a>`; `listOptions` (ORDERED / UNORDERED) makes it
 * a list item (`<ol>` / `<ul>`); `indentation` is the list/blockquote nesting depth. The last three
 * are the structural bits the node-level `mixed` markers flag but can't locate.
 */
export const SerializedTextSegmentSchema = z.object({
  characters: z.string(),
  start: z.number(),
  end: z.number(),
  fontName: SerializedFontNameSchema,
  fontSize: z.number(),
  fills: z.array(SerializedPaintSchema),
  textDecoration: z.string(),
  textCase: z.string(),
  lineHeight: z.union([SerializedLineHeightSchema, z.literal(MIXED)]).optional(),
  letterSpacing: z.union([SerializedLetterSpacingSchema, z.literal(MIXED)]).optional(),
  hyperlink: SerializedHyperlinkSchema.optional(),
  listOptions: z.string().optional(),
  indentation: z.number().optional(),
  // Paragraph-level wrap balancing (AUTO | BALANCE | PRETTY). Per-run because a node whose
  // paragraphs disagree reports `mixed` at node level, and the runs are the only place the real
  // per-paragraph values survive. Omitted at the AUTO default so an ordinary run stays lean.
  textWrapStyle: z.string().optional(),
  // Per-run design-system bindings: a run may link a shared text style (`text`) / fill style
  // (`fill`) or bind variables (a colour token on `fills`, a size token on `fontSize`). A mixed TEXT
  // node's node-level fills are `mixed`, so this is the only place a run's token binding survives —
  // without it an inline link bound to Primary/500 + Body/Bold collapses to a bare hex.
  styleIds: SerializedStyleIdsSchema.optional(),
  boundVariables: z.record(z.string(), z.array(z.string())).optional(),
});
export type SerializedTextSegment = z.infer<typeof SerializedTextSegmentSchema>;

/**
 * One modifier of a Figma Draw repeat group (TRANSFORM_GROUP). Its content — the union of the
 * group's children — is drawn `count` times in total. LINEAR steps every copy `offset` px along
 * `axis` (RELATIVE: `offset` × the content's width or height). RADIAL turns each copy a further
 * 360°/count clockwise about a centre directly below the content: the content's centre sits on a
 * circle whose diameter is `offset` px (RELATIVE: `offset` × the content's height). Measured — the
 * typings call RADIAL's offset the distance from the centre, which is half of what Figma draws. A
 * second modifier repeats everything the first produced.
 */
export const SerializedTransformModifierSchema = z.object({
  type: z.string(),
  repeatType: z.enum(['LINEAR', 'RADIAL']).optional(),
  axis: z.enum(['HORIZONTAL', 'VERTICAL']).optional(),
  unitType: z.enum(['RELATIVE', 'PIXELS']).optional(),
  offset: z.number().optional(),
  count: z.number().optional(),
});
export type SerializedTransformModifier = z.infer<typeof SerializedTransformModifierSchema>;

/**
 * A Figma Draw stroke that CSS cannot draw: a STRETCH brush (one textured stroke along the path), a
 * SCATTER brush (stamps repeated along it) or a DYNAMIC stroke (a hand-drawn wobble). Present only
 * when the node has a visible stroke and it is not the plain BASIC kind. The fields are Figma's
 * own, so the value round-trips into set_complex_stroke.
 */
export const SerializedComplexStrokeSchema = z.object({
  type: z.enum(['BRUSH', 'DYNAMIC']),
  brushType: z.enum(['STRETCH', 'SCATTER']).optional(),
  brushName: z.string().optional(),
  direction: z.enum(['FORWARD', 'BACKWARD']).optional(),
  gap: z.number().optional(),
  wiggle: z.number().optional(),
  sizeJitter: z.number().optional(),
  angularJitter: z.number().optional(),
  rotation: z.number().optional(),
  frequency: z.number().optional(),
  smoothen: z.number().optional(),
});
export type SerializedComplexStroke = z.infer<typeof SerializedComplexStrokeSchema>;

/**
 * A stroke whose width varies along its path. `variableWidthPoints` are always present: each is a
 * `position` 0–1 along the stroke and a `width` there, where the stroke is 2 × width × strokeWeight
 * thick — 0.5 is its normal weight, 1 twice it (measured; the typings' "fraction of the weight"
 * reads as half that). A named preset (TAPER, EYE, …) reports the points it stands for. Omitted for
 * the uniform default.
 */
export const SerializedVariableWidthStrokeSchema = z.object({
  widthProfile: z.string(),
  variableWidthPoints: z.array(z.object({ position: z.number(), width: z.number() })),
});
export type SerializedVariableWidthStroke = z.infer<typeof SerializedVariableWidthStrokeSchema>;

/** Where text on a path starts: a segment of the path's vector network, and 0–1 along it. */
export const SerializedTextPathStartSchema = z.object({
  segment: z.number(),
  position: z.number(),
});
export type SerializedTextPathStart = z.infer<typeof SerializedTextPathStartSchema>;

/**
 * A node's 3D transform (beta), as Figma holds it; omitted when there is none. `FIXED_ORDER` is
 * translateZ (px) → rotateX → rotateY → rotateZ (degrees, CSS signs) about `transformOrigin`, in
 * the node's own axes. `FREEFORM` is an imported transform whose matrix the plugin API does not
 * expose. `backfaceVisible: false` → `backface-visibility: hidden`; `visible: false` is a transform
 * the designer switched off, which Figma does not draw. Both are omitted at their default (true).
 * The shape round-trips into set_transform_3d.
 */
export const SerializedTransform3dSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('FIXED_ORDER'),
    translateZ: z.number(),
    rotateX: z.number(),
    rotateY: z.number(),
    rotateZ: z.number(),
    backfaceVisible: z.literal(false).optional(),
    visible: z.literal(false).optional(),
  }),
  z.object({
    type: z.literal('FREEFORM'),
    backfaceVisible: z.literal(false).optional(),
    visible: z.literal(false).optional(),
  }),
]);
export type SerializedTransform3d = z.infer<typeof SerializedTransform3dSchema>;

const transformOriginAxisSchema = z.object({
  unit: z.enum(['PERCENT', 'PIXELS']),
  value: z.number(),
});

/**
 * The point a 3D transform turns about — CSS `transform-origin`. PERCENT is of the node's own width
 * (x) / height (y); PIXELS is from its top-left. Only beside a transform3d, and only when it is not
 * the 50% / 50% default.
 */
export const SerializedTransformOriginSchema = z.object({
  x: transformOriginAxisSchema,
  y: transformOriginAxisSchema,
});
export type SerializedTransformOrigin = z.infer<typeof SerializedTransformOriginSchema>;

/**
 * A frame / component / instance's 3D scene (beta) — what its children's 3D transforms render in.
 * `perspective` px → CSS `perspective` (below 0 = none, 0…1 draws as 1px); `preserve3d` → CSS
 * `transform-style: preserve-3d`, under which Figma ignores the container's own opacity, blend
 * mode, effects and clipping; `visible: false` switches the perspective off (`preserve3d` still
 * applies). An instance reads its main component's scene unless it overrides it.
 */
export const SerializedScene3dSchema = z.object({
  perspective: z.number(),
  preserve3d: z.boolean(),
  visible: z.literal(false).optional(),
});
export type SerializedScene3d = z.infer<typeof SerializedScene3dSchema>;

/**
 * One end of a FigJam connector, as create_connector takes it: `endpointNodeId` + `magnet` attached
 * to a side of that node, `endpointNodeId` + `position` attached at a point on it (px from its
 * top-left), or `position` alone, floating (px in the connector's parent's coordinates).
 */
export const SerializedConnectorEndpointSchema = z.object({
  endpointNodeId: z.string().optional(),
  magnet: z.enum(['NONE', 'AUTO', 'TOP', 'LEFT', 'BOTTOM', 'RIGHT', 'CENTER']).optional(),
  position: z.object({ x: z.number(), y: z.number() }).optional(),
});
export type SerializedConnectorEndpoint = z.infer<typeof SerializedConnectorEndpointSchema>;

/** A box measured from a node's own top-left corner: x / y are offsets (negative = up / left). */
export const SerializedBoundsSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type SerializedBounds = z.infer<typeof SerializedBoundsSchema>;

export interface SerializedNode {
  id: string;
  name: string;
  type: string;
  visible: boolean;
  locked: boolean;
  parentId: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
  /** Mirrored (Flip horizontal / vertical): `rotation` alone reads the same with or without it. */
  flipped?: boolean;
  /**
   * The CSS transform that turns the node into place with transform-origin 0 0 at its x / y — set
   * only on a node that is rotated or flipped.
   */
  cssTransform?: string;
  /**
   * With cssTransform: the turned box's bounding box in the parent's axes, as offsets from x / y —
   * the room an auto-layout parent gives it.
   */
  boundingBox?: SerializedBounds;
  /** A 3D transform — see SerializedTransform3dSchema. */
  transform3d?: SerializedTransform3d;
  /** Where transform3d turns about, when not the centre — see SerializedTransformOriginSchema. */
  transformOrigin?: SerializedTransformOrigin;
  /**
   * The CSS that draws transform3d: with `transform-origin: 0 0` at the node's x / y, emit
   * `transform: <cssTransform> <cssTransform3d>` (cssTransform only when present). Only for a
   * FIXED_ORDER transform that is switched on. On a GROUP, apply it to the group's unturned
   * wrapper: a turned group's turn is folded in.
   */
  cssTransform3d?: string;
  /** The 3D scene a frame / component / instance gives its children — see SerializedScene3dSchema. */
  scene3d?: SerializedScene3d;
  /** A FigJam connector's two ends, its path shape and its end caps. */
  connectorStart?: SerializedConnectorEndpoint;
  connectorEnd?: SerializedConnectorEndpoint;
  connectorLineType?: string;
  connectorStartStrokeCap?: string;
  connectorEndStrokeCap?: string;
  /** A FigJam sticky note: the wide rectangle rather than the square. */
  isWideWidth?: boolean;
  /** Whether a sticky note shows its author's name; the name itself is not read. */
  authorVisible?: boolean;
  opacity?: number;
  cornerRadius?: number | Mixed;
  /** Figma corner smoothing, 0–1 (0 = circular). */
  cornerSmoothing?: number;
  /**
   * Per-corner radii, only when cornerRadius is `mixed` (the corners differ). Maps to
   * border-top-left-radius / …; cards rounded on one side, tabs, chat bubbles and segmented
   * controls all use uneven corners, and collapsing to a single `mixed` loses which corners round.
   */
  cornerRadii?: { topLeft: number; topRight: number; bottomRight: number; bottomLeft: number };
  /** Layer blend mode (e.g. MULTIPLY / SCREEN / OVERLAY); omitted/`PASS_THROUGH` when normal. */
  blendMode?: string;
  /** True when this node clips its later siblings (a mask) — its fill defines the visible shape. */
  isMask?: boolean;
  /** How the mask clips: ALPHA / VECTOR / LUMINANCE (only meaningful when isMask). */
  maskType?: string;
  /**
   * Ellipse arc geometry (EllipseNode only) → a pie slice / gauge (partial sweep) or a ring / donut
   * (non-zero innerRadius). Omitted for a plain full disc, so a solid circle stays clean. Angles
   * are in radians; innerRadius is 0–1 of the outer radius. Round-trips with set_arc.
   */
  arcData?: { startingAngle: number; endingAngle: number; innerRadius: number };
  fills?: readonly SerializedPaint[] | Mixed;
  strokes?: readonly SerializedPaint[];
  strokeWeight?: number | Mixed;
  /**
   * Per-side stroke weights, only when strokeWeight is `mixed` (the sides differ). A side with 0
   * has no border; non-zero sides map to border-t / border-r / border-b / border-l.
   */
  strokeWeights?: { top: number; right: number; bottom: number; left: number };
  strokeAlign?: string;
  /**
   * Dash pattern (px on/off run lengths) → `border-style: dashed` / `dotted` and SVG
   * `stroke-dasharray`. Omitted when empty (a solid stroke), so only genuinely dashed/dotted
   * borders carry it.
   */
  dashPattern?: readonly number[];
  /** Stroke line cap (ROUND / SQUARE / arrow heads); omitted when NONE. Matters for LINE / VECTOR. */
  strokeCap?: string;
  /** Stroke line join (ROUND / BEVEL); omitted at the MITER default. */
  strokeJoin?: string;
  /** A brush or dynamic stroke (Figma Draw) — see SerializedComplexStrokeSchema. */
  complexStrokeProperties?: SerializedComplexStroke;
  /** A width profile that varies along the stroke — see SerializedVariableWidthStrokeSchema. */
  variableWidthStrokeProperties?: SerializedVariableWidthStroke;
  /**
   * The box a Draw node — a brush, dynamic or variable-width stroke, glyphs set along a path, a
   * repeat group's copies — actually paints into, measured from its own top-left (x / y are
   * offsets). It usually reaches past the node's box; it falls short where a clipping parent cuts
   * the paint off. An export of the node (get_screenshot / save_screenshots) covers exactly this
   * box, so this is where the exported asset goes; width / height alone would squash it. Only on
   * those Draw nodes, and only when it differs from the box.
   */
  renderBounds?: SerializedBounds;
  effects?: readonly SerializedEffect[];
  layout?: SerializedAutoLayout;
  // how this node sizes/positions itself inside an auto-layout parent; the two sizing fields also
  // on an auto-layout frame outside one (HUG or FIXED: a component, a frame on the page)
  layoutSizingHorizontal?: string;
  layoutSizingVertical?: string;
  layoutGrow?: number;
  layoutAlign?: string;
  layoutPositioning?: string;
  /**
   * Min/max size bounds (auto-layout frames and their direct children) — the designer's explicit
   * responsive constraints (→ min-w / max-w / min-h / max-h). Unset bounds are null in Figma and
   * omitted here, so only real constraints surface.
   */
  minWidth?: number;
  maxWidth?: number;
  minHeight?: number;
  maxHeight?: number;
  /** Placement inside a GRID auto-layout parent (only when the parent's layoutMode is GRID). */
  gridChild?: SerializedGridChild;
  // non-auto-layout positioning
  constraints?: SerializedConstraints;
  clipsContent?: boolean;
  /**
   * A frame's own layout grids (COLUMNS / ROWS / GRID) — the explicit responsive column system a
   * designer sets up (12-col, 8px baseline). This is the ground-truth breakpoint scaffold codegen
   * otherwise has to infer; present only on frames that actually define grids. Distinct from
   * `layout` (auto-layout flex/grid of children).
   */
  layoutGrids?: readonly SerializedLayoutGrid[];
  /**
   * Scroll behaviour of a clipping frame (HORIZONTAL / VERTICAL / BOTH) → overflow; omitted when
   * NONE.
   */
  overflowDirection?: string;
  /**
   * How many of a scrolling frame's leading children stay pinned while the rest scroll — the
   * `position: sticky` half of overflowDirection (a table header, a pinned toolbar). Omitted at 0.
   */
  numberOfFixedChildren?: number;
  /**
   * The locked width:height ratio the node resizes toward (→ CSS `aspect-ratio: x / y`) — the
   * responsive contract of media boxes and hero images. Omitted when no ratio is locked.
   */
  targetAspectRatio?: { x: number; y: number };
  /**
   * Dev Mode annotations pinned to this node — the designer's notes written FOR the developer ("use
   * brand colour here", "hover only"). Ground truth that outranks any inference; omitted when the
   * node has none.
   */
  annotations?: readonly SerializedAnnotation[];
  // design-system links (→ tokens / shared styles for codegen)
  styleIds?: SerializedStyleIds;
  boundVariables?: Readonly<Record<string, readonly string[]>>;
  /**
   * The variable modes set explicitly on this node — collection id → mode id — as Figma reports
   * them (a frame switched to a collection's Dark mode). Its subtree inherits them; ancestors' and
   * the page's settings are not repeated here. Omitted when none is set.
   */
  explicitVariableModes?: Readonly<Record<string, string>>;
  // instance variant / props + which component it instantiates
  componentProperties?: Readonly<Record<string, SerializedComponentProperty>>;
  /**
   * Figma's reason for withholding the component properties of a node whose component set has
   * errors — "Component set for node has existing errors" (measured: two variants with the same
   * property values, or variants whose properties differ). Figma throws on reading them there, so
   * they are left out of this node alone and the rest of the read goes on. Omitted when they read.
   */
  componentSetError?: string;
  mainComponent?: SerializedMainComponent;
  /**
   * Which component property drives this layer — present only on a sublayer inside a COMPONENT or
   * an INSTANCE, keyed by the field the property controls. The value is the property name carrying
   * Figma's `#id` suffix, exactly as `get_component_api` reports it and as
   * `bind_component_property` takes it, so a read feeds straight back into a write.
   *
   * This is the read half of a binding the write side could already author. Without it a generated
   * component silently turns a prop-driven layer into a static one: the text a TEXT property fills
   * in reads as a literal, and a layer whose visibility is a BOOLEAN property reads as
   * always-present — the structure looks right and the component has no props.
   */
  componentPropertyReferences?: {
    readonly visible?: string;
    readonly characters?: string;
    readonly mainComponent?: string;
  };
  // text typography
  characters?: string;
  fontSize?: number | Mixed;
  fontName?: SerializedFontName | Mixed;
  textAlignHorizontal?: string;
  textAlignVertical?: string;
  lineHeight?: SerializedLineHeight | Mixed;
  letterSpacing?: SerializedLetterSpacing | Mixed;
  textCase?: string | Mixed;
  textDecoration?: string | Mixed;
  textAutoResize?: string;
  textTruncation?: string;
  maxLines?: number | null;
  paragraphSpacing?: number;
  paragraphIndent?: number;
  /**
   * How each paragraph balances its line breaks: AUTO | BALANCE | PRETTY — Figma's values are CSS
   * `text-wrap`'s verbatim. Omitted when the node's paragraphs disagree (`mixed`), in which case
   * the real per-paragraph values ride in `segments`.
   */
  textWrapStyle?: string;
  /**
   * A node-level hyperlink (the whole text is a link → `<a href>`). Present only when the entire
   * node carries one uniform link; a link on only part of the text surfaces per-run in `segments`
   * instead.
   */
  hyperlink?: SerializedHyperlink;
  /** Present only for mixed-style TEXT: per-run styling so rich text isn't flattened. */
  segments?: readonly SerializedTextSegment[];
  /** TEXT_PATH: where along the path the text starts; omitted at the path's very start. */
  textPathStartData?: SerializedTextPathStart;
  /** TRANSFORM_GROUP (a Figma Draw repeat group): how its content is repeated. */
  transformModifiers?: readonly SerializedTransformModifier[];
  /**
   * TRANSFORM_GROUP: one CSS transform per extra copy Figma draws (the original is not listed), in
   * the group's own coordinates — origin at its top-left, `transform-origin: 0 0` — applied to the
   * content as it sits in the group. Ready to emit; omitted past 100 copies.
   */
  repeatTransforms?: readonly string[];
  children?: readonly SerializedNode[];
}

// Cast through unknown: zod's .optional() outputs `T | undefined`, while SerializedNode uses bare
// optional (`rotation?: number`) under exactOptionalPropertyTypes. Functionally identical at runtime.
export const SerializedNodeSchema = z.lazy(() =>
  z.object({
    id: z.string(),
    name: z.string(),
    type: z.string(),
    visible: z.boolean(),
    locked: z.boolean(),
    parentId: z.string().nullable(),
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
    rotation: z.number().optional(),
    flipped: z.boolean().optional(),
    cssTransform: z.string().optional(),
    boundingBox: SerializedBoundsSchema.optional(),
    transform3d: SerializedTransform3dSchema.optional(),
    transformOrigin: SerializedTransformOriginSchema.optional(),
    cssTransform3d: z.string().optional(),
    scene3d: SerializedScene3dSchema.optional(),
    connectorStart: SerializedConnectorEndpointSchema.optional(),
    connectorEnd: SerializedConnectorEndpointSchema.optional(),
    connectorLineType: z.string().optional(),
    connectorStartStrokeCap: z.string().optional(),
    connectorEndStrokeCap: z.string().optional(),
    isWideWidth: z.boolean().optional(),
    authorVisible: z.boolean().optional(),
    opacity: z.number().optional(),
    cornerRadius: z.union([z.number(), z.literal(MIXED)]).optional(),
    cornerSmoothing: z.number().min(0).max(1).optional(),
    cornerRadii: z
      .object({
        topLeft: z.number(),
        topRight: z.number(),
        bottomRight: z.number(),
        bottomLeft: z.number(),
      })
      .optional(),
    blendMode: z.string().optional(),
    isMask: z.boolean().optional(),
    maskType: z.string().optional(),
    arcData: z
      .object({
        startingAngle: z.number(),
        endingAngle: z.number(),
        innerRadius: z.number(),
      })
      .optional(),
    fills: z.union([z.array(SerializedPaintSchema), z.literal(MIXED)]).optional(),
    strokes: z.array(SerializedPaintSchema).optional(),
    strokeWeight: z.union([z.number(), z.literal(MIXED)]).optional(),
    strokeWeights: z
      .object({
        top: z.number(),
        right: z.number(),
        bottom: z.number(),
        left: z.number(),
      })
      .optional(),
    strokeAlign: z.string().optional(),
    dashPattern: z.array(z.number()).optional(),
    strokeCap: z.string().optional(),
    strokeJoin: z.string().optional(),
    complexStrokeProperties: SerializedComplexStrokeSchema.optional(),
    variableWidthStrokeProperties: SerializedVariableWidthStrokeSchema.optional(),
    renderBounds: SerializedBoundsSchema.optional(),
    effects: z.array(SerializedEffectSchema).optional(),
    layout: SerializedAutoLayoutSchema.optional(),
    layoutSizingHorizontal: z.string().optional(),
    layoutSizingVertical: z.string().optional(),
    layoutGrow: z.number().optional(),
    layoutAlign: z.string().optional(),
    layoutPositioning: z.string().optional(),
    minWidth: z.number().optional(),
    maxWidth: z.number().optional(),
    minHeight: z.number().optional(),
    maxHeight: z.number().optional(),
    gridChild: SerializedGridChildSchema.optional(),
    constraints: SerializedConstraintsSchema.optional(),
    clipsContent: z.boolean().optional(),
    layoutGrids: z.array(SerializedLayoutGridSchema).optional(),
    overflowDirection: z.string().optional(),
    numberOfFixedChildren: z.number().optional(),
    targetAspectRatio: z.object({ x: z.number(), y: z.number() }).optional(),
    annotations: z.array(SerializedAnnotationSchema).optional(),
    styleIds: SerializedStyleIdsSchema.optional(),
    boundVariables: z.record(z.string(), z.array(z.string())).optional(),
    explicitVariableModes: z.record(z.string(), z.string()).optional(),
    componentProperties: z.record(z.string(), SerializedComponentPropertySchema).optional(),
    componentSetError: z.string().optional(),
    mainComponent: SerializedMainComponentSchema.optional(),
    componentPropertyReferences: z
      .object({
        visible: z.string().optional(),
        characters: z.string().optional(),
        mainComponent: z.string().optional(),
      })
      .optional(),
    characters: z.string().optional(),
    fontSize: z.union([z.number(), z.literal(MIXED)]).optional(),
    fontName: z.union([SerializedFontNameSchema, z.literal(MIXED)]).optional(),
    textAlignHorizontal: z.string().optional(),
    textAlignVertical: z.string().optional(),
    lineHeight: z.union([SerializedLineHeightSchema, z.literal(MIXED)]).optional(),
    letterSpacing: z.union([SerializedLetterSpacingSchema, z.literal(MIXED)]).optional(),
    textCase: z.union([z.string(), z.literal(MIXED)]).optional(),
    textDecoration: z.union([z.string(), z.literal(MIXED)]).optional(),
    textAutoResize: z.string().optional(),
    textTruncation: z.string().optional(),
    maxLines: z.number().nullable().optional(),
    paragraphSpacing: z.number().optional(),
    paragraphIndent: z.number().optional(),
    textWrapStyle: z.string().optional(),
    hyperlink: SerializedHyperlinkSchema.optional(),
    segments: z.array(SerializedTextSegmentSchema).optional(),
    textPathStartData: SerializedTextPathStartSchema.optional(),
    transformModifiers: z.array(SerializedTransformModifierSchema).optional(),
    repeatTransforms: z.array(z.string()).optional(),
    children: z.array(SerializedNodeSchema).optional(),
  }),
) as unknown as z.ZodType<SerializedNode>;

export interface SceneNodeLike {
  id: string;
  name: string;
  type: string;
  visible: boolean;
  locked: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  parent: { id: string } | null;
}

export const serializeNode = (node: SceneNodeLike): SerializedNode => ({
  id: node.id,
  name: node.name,
  type: node.type,
  visible: node.visible,
  locked: node.locked,
  x: node.x,
  y: node.y,
  width: node.width,
  height: node.height,
  parentId: node.parent === null ? null : node.parent.id,
});

export const GetSelectionResultSchema = z.object({
  pageId: z.string(),
  pageName: z.string(),
  nodes: z.array(SerializedNodeSchema),
});
export type GetSelectionResult = z.infer<typeof GetSelectionResultSchema>;

export const GetDocumentResultSchema = z.object({
  pageId: z.string(),
  pageName: z.string(),
  children: z.array(SerializedNodeSchema),
});
export type GetDocumentResult = z.infer<typeof GetDocumentResultSchema>;

export const PageRefSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type PageRef = z.infer<typeof PageRefSchema>;

export const GetNodeResultSchema = z.object({
  node: SerializedNodeSchema.nullable(),
});
export type GetNodeResult = z.infer<typeof GetNodeResultSchema>;

export const GetNodesInfoResultSchema = z.object({
  nodes: z.array(SerializedNodeSchema.nullable()),
});
export type GetNodesInfoResult = z.infer<typeof GetNodesInfoResultSchema>;

export const GetMetadataResultSchema = z.object({
  fileName: z.string(),
  currentPage: PageRefSchema,
  pages: z.array(PageRefSchema),
  /**
   * `figma.editorType` — which editor the connected file is open in. Reported here because this is
   * the call an agent already makes to orient itself, and the editor decides which half of the
   * toolset is even available: FigJam has no components/variables/styles, and Dev Mode rejects
   * every write. Previously it was reachable only through `ping`, a health check nothing calls on
   * the way into a task.
   */
  editorType: z.string(),
  /**
   * `figma.root.documentColorProfile` — the space every colour in the file is stored in: `SRGB`,
   * `DISPLAY_P3`, or `LEGACY` (a file from before colour management, whose colours read as sRGB).
   * In a `DISPLAY_P3` file a colour's r/g/b and hex are P3 channels, so CSS needs `color(display-p3
   * …)` for them, and a colour written from code names `space: 'SRGB'`. Absent where the editor
   * does not report one.
   */
  colorProfile: z.string().optional(),
  /** `figma.mode` — `default` for a normal run, `inspect` inside Dev Mode's Inspect panel. */
  mode: z.string(),
});
export type GetMetadataResult = z.infer<typeof GetMetadataResultSchema>;

/**
 * One prototype flow: a starting frame and the name Presentation view lists it under. Keyed by the
 * frame's id, never the name — Figma lets several flows share a name.
 */
export const FlowStartingPointSchema = z.object({
  nodeId: z.string(),
  name: z.string(),
});
export type FlowStartingPoint = z.infer<typeof FlowStartingPointSchema>;

export const GetPagesResultSchema = z.object({
  pages: z.array(
    PageRefSchema.extend({
      /**
       * `PageNode.flowStartingPoints`, in Figma's order; the first is the flow Presentation view
       * opens by default. Readable without loading the page, so listing it costs get_pages nothing
       * under `documentAccess: "dynamic-page"`.
       */
      flows: z.array(FlowStartingPointSchema),
    }),
  ),
});
export type GetPagesResult = z.infer<typeof GetPagesResultSchema>;

/**
 * Shared shape for the tree-traversal tools: a flat array of matching nodes, in document order.
 *
 * When every match will not fit in one tool result (NODE_LIST_BUDGET_BYTES), `nodes` is the leading
 * part that does, `matchCount` says how many matched in all, and `note` (first, so it is read
 * before the data) says how to reach the rest. Absent both, `nodes` is every match.
 */
export const NodeListResultSchema = z.object({
  note: z.string().optional(),
  matchCount: z.number().int().nonnegative().optional(),
  nodes: z.array(SerializedNodeSchema),
});
export type SearchNodesResult = z.infer<typeof NodeListResultSchema>;
export type ScanTextNodesResult = z.infer<typeof NodeListResultSchema>;
export type ScanNodesByTypesResult = z.infer<typeof NodeListResultSchema>;
