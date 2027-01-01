import { z } from 'zod';

import type { SimplifiedPaint } from './design-context-dedupe.js';
import {
  DisplayP3MarkerSchema,
  MIXED,
  SerializedAnnotationSchema,
  SerializedAutoLayoutSchema,
  SerializedBoundsSchema,
  SerializedComplexStrokeSchema,
  SerializedComponentPropertySchema,
  SerializedConstraintsSchema,
  SerializedEffectSchema,
  SerializedFontNameSchema,
  SerializedGridChildSchema,
  SerializedHyperlinkSchema,
  DesignContextLayoutGridSchema,
  SerializedLetterSpacingSchema,
  SerializedLineHeightSchema,
  SerializedMainComponentSchema,
  SerializedPaintSchema,
  SerializedConnectorEndpointSchema,
  SerializedScene3dSchema,
  SerializedStyleIdsSchema,
  SerializedTextPathStartSchema,
  SerializedTransform3dSchema,
  SerializedTransformModifierSchema,
  SerializedTransformOriginSchema,
  SerializedVariableWidthStrokeSchema,
} from './serialized-node.js';
import type {
  DesignContextLayoutGrid,
  SerializedAnnotation,
  SerializedAutoLayout,
  SerializedBounds,
  SerializedComplexStroke,
  SerializedComponentProperty,
  SerializedConstraints,
  SerializedEffect,
  SerializedGridChild,
  SerializedHyperlink,
  SerializedLetterSpacing,
  SerializedLineHeight,
  SerializedMainComponent,
  SerializedConnectorEndpoint,
  SerializedScene3d,
  SerializedTransform3d,
  SerializedTransformOrigin,
  SerializedPaint,
  SerializedStyleIds,
  SerializedTextPathStart,
  SerializedTransformModifier,
  SerializedVariableWidthStroke,
} from './serialized-node.js';

export const DETAIL_LEVELS = ['minimal', 'compact', 'full'] as const;
export type DetailLevel = (typeof DETAIL_LEVELS)[number];

/**
 * One run of uniform styling inside a mixed-style TEXT node (full detail only). Without this a node
 * with inline variation reads as `fontSize: "mixed"` / `textDecoration: "mixed"` with no way to
 * tell _which_ characters are the bold word, the underlined link, the coloured span — so codegen
 * flattens the whole string to one style (the classic "Terms and Privacy Policy" link with no
 * underline). `fills` are simplified to hex like every other paint in this view; `start`/`end` are
 * char offsets into the node's `characters`.
 */
export interface DesignContextTextSegment {
  characters: string;
  start: number;
  end: number;
  fontName: z.infer<typeof SerializedFontNameSchema>;
  fontSize: number;
  fills: readonly SimplifiedPaint[];
  textDecoration: string;
  textCase: string;
  // Per-run structural bits the node-level `mixed` markers flag but can't locate: an inline link
  // (→ `<a>`), a list item (→ `<ol>`/`<ul>`) at some indentation, or per-run leading/tracking.
  // Each omitted at its no-op default so a plain run stays lean.
  lineHeight?: SerializedLineHeight | typeof MIXED;
  letterSpacing?: SerializedLetterSpacing | typeof MIXED;
  hyperlink?: SerializedHyperlink;
  listOptions?: string;
  indentation?: number;
  // Wrap balancing is paragraph-scoped, so it only reaches a run when the node's paragraphs
  // disagree — the node-level value is `mixed` there and these are the real values.
  textWrapStyle?: string;
  // Per-run design-system bindings (ids resolved to names in the top-level `styles` / `variables`
  // maps, like a node's own). A run's shared text/fill style + variable bindings — the only place a
  // token survives on a mixed TEXT node, whose node-level fills read `mixed`.
  styleIds?: SerializedStyleIds;
  boundVariables?: Readonly<Record<string, readonly string[]>>;
}

/**
 * Token-efficient, depth-limited tree node for LLM exploration. Fields populate by detail level:
 *
 * No-op defaults are omitted at every level (absent visible = true, rotation = 0, opacity = 1,
 * cornerRadius = 0).
 *
 * - Minimal: id / name / type
 * - Compact: + x / y / width / height (+ visible only when hidden)
 * - Full: + rotation / opacity / cornerRadius / fills / text mixin `truncated` marks children
 *   dropped at the depth limit; `deduped` marks an instance whose main component was already
 *   expanded (its children are omitted), with `mainComponentId` for cross-ref. A deduped instance
 *   keeps its own `textOverrides` — the visible text it actually renders — and `propertyOverrides`
 *   — the visual fields it renders differently from the main component (recoloured title, hidden
 *   badge) — so codegen gets per-instance content _and_ per-instance styling without re-expanding
 *   the collapsed subtree (every card title / list item / form label differs).
 *
 * Grounding fields (M3): `styleIds` / `boundVariables` link a node to design-system styles and
 * variables (id → token name, resolved downstream); `componentProperties` carries an INSTANCE's
 * resolved variant/boolean/text/swap values (component_map's variant/size source); `mainComponent`
 * names the library component an INSTANCE points to. These survive dedup on the instance itself —
 * only the expanded child subtree is collapsed.
 */
export interface DesignContextNode {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotation?: number;
  /** Mirrored (Flip horizontal / vertical); `rotation` reads the same either way. */
  flipped?: boolean;
  /** CSS transform placing a rotated or flipped node: transform-origin 0 0 at its x / y. */
  cssTransform?: string;
  /** With cssTransform: the turned box's bounding box, as offsets from x / y. */
  boundingBox?: SerializedBounds;
  /** A 3D transform (beta), as Figma holds it; omitted when there is none. */
  transform3d?: SerializedTransform3d;
  /** Where transform3d turns about, when not the centre. */
  transformOrigin?: SerializedTransformOrigin;
  /**
   * CSS drawing transform3d: with transform-origin 0 0 at x / y, `transform: <cssTransform>
   * <cssTransform3d>`. On a GROUP, applied to its unturned wrapper.
   */
  cssTransform3d?: string;
  /** A container's 3D scene (beta): perspective and preserve-3d. */
  scene3d?: SerializedScene3d;
  connectorStart?: SerializedConnectorEndpoint;
  connectorEnd?: SerializedConnectorEndpoint;
  connectorLineType?: string;
  connectorStartStrokeCap?: string;
  connectorEndStrokeCap?: string;
  isWideWidth?: boolean;
  authorVisible?: boolean;
  opacity?: number;
  cornerRadius?: number | typeof MIXED;
  /** Figma corner smoothing, 0–1; omitted when 0 (circular). */
  cornerSmoothing?: number;
  /**
   * Per-corner radii when cornerRadius is `mixed` → border-top-left-radius / …
   * (cards/tabs/bubbles).
   */
  cornerRadii?: { topLeft: number; topRight: number; bottomRight: number; bottomLeft: number };
  /** Layer blend mode (MULTIPLY / SCREEN / OVERLAY …); omitted when normal (PASS_THROUGH). */
  blendMode?: string;
  /** True when this node masks (clips) its later siblings. */
  isMask?: boolean;
  /** Mask clipping mode: ALPHA / VECTOR / LUMINANCE (only when isMask). */
  maskType?: string;
  /**
   * Ellipse arc geometry (EllipseNode only): a partial sweep → pie slice / gauge, or a non-zero
   * innerRadius → ring / donut. Omitted for a plain full disc. Angles in radians; innerRadius 0–1.
   * Codegen renders these as an SVG arc / conic-gradient, not a solid circle.
   */
  arcData?: { startingAngle: number; endingAngle: number; innerRadius: number };
  fills?: readonly z.infer<typeof SerializedPaintSchema>[] | typeof MIXED;
  strokes?: readonly SerializedPaint[];
  strokeWeight?: number | typeof MIXED;
  /**
   * Per-side stroke weights when strokeWeight is `mixed`; 0 = no border on that side, non-zero →
   * border-t / border-r / border-b / border-l.
   */
  strokeWeights?: { top: number; right: number; bottom: number; left: number };
  strokeAlign?: string;
  /** Dash pattern (px on/off) → `border-style: dashed`/`dotted`; omitted for a solid stroke. */
  dashPattern?: readonly number[];
  /** Stroke line cap (ROUND / SQUARE / arrows); omitted when NONE. */
  strokeCap?: string;
  /** Stroke line join (ROUND / BEVEL); omitted at the MITER default. */
  strokeJoin?: string;
  /** A Figma Draw brush or dynamic stroke — no CSS border draws it; export the node instead. */
  complexStrokeProperties?: SerializedComplexStroke;
  /** A stroke whose width varies along its path — likewise export-only. */
  variableWidthStrokeProperties?: SerializedVariableWidthStroke;
  /**
   * The box a Draw stroke, text on a path or a repeat group actually paints into, from its own
   * top-left (x / y are offsets) — past the node's box, or short of it where a clipping parent cuts
   * it off. An export of the node covers exactly this box, so the exported asset goes here.
   */
  renderBounds?: SerializedBounds;
  effects?: readonly SerializedEffect[];
  // auto-layout / positioning — surfaced to the main grounding tool (not just get_node) so codegen
  // reads exact padding / gap / justify / align instead of inferring them from geometry. H/V carry
  // itemSpacing + align on `layout`; GRID carries grid counts/gaps on `layout` + per-child placement
  // on `gridChild`. layoutSizing* is a child's sizing in its auto-layout parent, and an
  // auto-layout frame's own (HUG / FIXED) where its parent has no auto layout.
  layout?: SerializedAutoLayout;
  layoutSizingHorizontal?: string;
  layoutSizingVertical?: string;
  layoutGrow?: number;
  layoutAlign?: string;
  layoutPositioning?: string;
  /**
   * Min/max size bounds (auto-layout frames and their direct children) — explicit responsive
   * constraints (→ min-w / max-w / min-h / max-h); only set bounds surface.
   */
  minWidth?: number;
  maxWidth?: number;
  minHeight?: number;
  maxHeight?: number;
  gridChild?: SerializedGridChild;
  constraints?: SerializedConstraints;
  clipsContent?: boolean;
  /**
   * A frame's own layout grids (COLUMNS / ROWS / GRID) — the explicit responsive column scaffold a
   * designer defines (12-col, baseline). Ground-truth breakpoint structure codegen otherwise
   * infers; present only on frames that define grids. Distinct from `layout` (auto-layout of
   * children).
   */
  layoutGrids?: readonly DesignContextLayoutGrid[];
  /**
   * Scroll behaviour of a clipping frame (HORIZONTAL / VERTICAL / BOTH) → overflow; omitted when
   * NONE.
   */
  overflowDirection?: string;
  /** Leading children pinned while the rest scroll → `position: sticky`; omitted at 0. */
  numberOfFixedChildren?: number;
  /** Locked width:height resize ratio → CSS `aspect-ratio: x / y`; omitted when unlocked. */
  targetAspectRatio?: { x: number; y: number };
  /**
   * Dev Mode annotations pinned to this node — designer notes written FOR the developer; ground
   * truth that outranks any inference. Omitted when none.
   */
  annotations?: readonly SerializedAnnotation[];
  characters?: string;
  fontSize?: number | typeof MIXED;
  fontName?: z.infer<typeof SerializedFontNameSchema> | typeof MIXED;
  // Typography that a Figma *text style* captures — folded into the `textStyle` bundle by dedup
  // (like fontSize/fontName) so a style shared by N nodes costs one entry. Surfaced because codegen
  // otherwise eyeballs casing/leading/tracking/underlines off the raster (wrong-case buttons, missing
  // link underlines, off vertical rhythm are the classic misses). `mixed` = per-segment styling.
  lineHeight?: SerializedLineHeight | typeof MIXED;
  letterSpacing?: SerializedLetterSpacing | typeof MIXED;
  textCase?: string | typeof MIXED;
  textDecoration?: string | typeof MIXED;
  /**
   * Space between paragraphs (px) and first-line indent (px) — without them multi-paragraph text
   * (article bodies, FAQs) renders with the paragraphs butted together / unindented. Style-level
   * like lineHeight (a Figma text style carries both), so dedup folds them into the textStyle
   * bundle. Omitted at the 0 default.
   */
  paragraphSpacing?: number;
  paragraphIndent?: number;
  /**
   * Line-break balancing per paragraph: BALANCE (even line lengths — headings, pull quotes) or
   * PRETTY (no orphan last word). Figma's values are CSS `text-wrap`'s verbatim, so this maps
   * straight through instead of being eyeballed off the raster. Style-level (a Figma text style
   * carries it), so dedup folds it into the textStyle bundle. Omitted at the AUTO default.
   */
  textWrapStyle?: string;
  // Per-node text behaviour (not part of the shared style) — stays inline: the same heading style is
  // centered here, left there; truncation/maxLines vary per instance. → text-align / line-clamp.
  textAlignHorizontal?: string;
  textAlignVertical?: string;
  textTruncation?: string;
  maxLines?: number | null;
  /**
   * How the text box sizes: NONE = fixed box, HEIGHT = fixed width + auto height (the width is a
   * real wrap constraint), TRUNCATE = legacy ellipsis. Omitted at the WIDTH_AND_HEIGHT (hug)
   * default. Outside auto-layout this is the only signal whether width/height are constraints to
   * emit or just the text's own rendered size.
   */
  textAutoResize?: string;
  /**
   * Node-level hyperlink (the whole text is one link → `<a href>`); partial links live in
   * `segments`.
   */
  hyperlink?: SerializedHyperlink;
  // Per-run styling of a *mixed* TEXT node — the only way to recover which characters carry the
  // inline bold / link / coloured span that the node-level `mixed` markers flag but can't locate.
  // Present only when the node is actually mixed (so uniform text stays clean).
  segments?: readonly DesignContextTextSegment[];
  /** TEXT_PATH: where along the path the text starts; omitted at the path's very start. */
  textPathStartData?: SerializedTextPathStart;
  /** TRANSFORM_GROUP: how a Figma Draw repeat group repeats its content. */
  transformModifiers?: readonly SerializedTransformModifier[];
  /** TRANSFORM_GROUP: the CSS transform of each extra copy, in the group's own coordinates. */
  repeatTransforms?: readonly string[];
  styleIds?: SerializedStyleIds;
  boundVariables?: Readonly<Record<string, readonly string[]>>;
  /**
   * The variable modes this node renders in, as collection name → mode name (`{ color: "Dark" }`):
   * every variable bound in its subtree takes that mode's value. On a root it is every non-default
   * mode in effect, wherever it was set (the node, an ancestor outside this read, or the page);
   * below a root, only a mode set on that node itself. Token names do not change with the mode —
   * this is what says a subtree is the dark (or other) variant. Omitted when nothing differs.
   */
  variableModes?: Readonly<Record<string, string>>;
  componentProperties?: Readonly<Record<string, SerializedComponentProperty>>;
  /**
   * Figma's reason for withholding the component properties of a node whose component set has
   * errors — "Component set for node has existing errors" (measured: two variants with the same
   * property values, or variants whose properties differ). Figma throws on reading them there, so
   * they are left out of this node alone and the rest of the read goes on. Omitted when they read.
   */
  componentSetError?: string;
  /**
   * For a sublayer inside a COMPONENT or an INSTANCE: which component property drives which field,
   * as the property name `bind_component_property` and `get_component_api` both use. Tells codegen
   * that a layer is prop-driven rather than static — without it the text a TEXT property fills in
   * reads as a hardcoded string and a BOOLEAN-gated layer reads as always-present.
   */
  componentPropertyReferences?: {
    readonly visible?: string;
    readonly characters?: string;
    readonly mainComponent?: string;
  };
  /**
   * Motion (beta) summary — attached at full detail to nodes that carry animation, so codegen sees
   * that a layer animates (and how) without a separate get_node_motion call. Compact by design: the
   * applied preset names, the animated property fields, and the containing timeline's duration —
   * never the full keyframe data (get_node_motion has that).
   */
  motion?: MotionSummary;
  mainComponent?: SerializedMainComponent;
  mainComponentId?: string;
  /**
   * GlobalVars refs (P3): when style dedup runs (full detail), inline `fills` / `strokes` /
   * `effects` / (`fontSize` + `fontName`) are replaced by these refs into `globalVars.styles` — a
   * style shared by N nodes costs one entry + N refs. `fill` / `stroke` point at paint arrays,
   * `effect` at a shadow/blur array, `textStyle` at a typography bundle.
   */
  fill?: string;
  stroke?: string;
  effect?: string;
  textStyle?: string;
  deduped?: boolean;
  /**
   * Per-instance text content of a deduped instance: every visible TEXT descendant's actual
   * `characters` ({ name, characters }, DFS order). Only emitted on deduped instances (the
   * non-deduped first instance still carries its text inline in the expanded subtree). Text-only by
   * design — structure/style stay collapsed, so the codegen "un-deduped vs N-drill" tradeoff goes
   * away while the output stays small.
   */
  textOverrides?: readonly { name: string; characters: string }[];
  /**
   * Per-instance NON-text overrides of a deduped instance — the visual counterpart to
   * `textOverrides`. The fields a child renders that differ from the main component: fill colour,
   * stroke, effect, radius and corner smoothing, opacity, blend, and visibility (hiding an optional
   * element). Without this a deduped instance that recolours its title or hides a badge would
   * silently collapse to the main component's defaults (the "every card looks identical" miss).
   * Derived from Figma's native `instance.overrides`, so only genuinely-changed nodes appear;
   * paints are simplified to hex like `globalVars` values. Text content stays in `textOverrides`.
   * Only emitted on deduped instances that actually carry such overrides. `variableModes` is a
   * layer switched to another variable mode inside this instance (named like a node's own; `{}`
   * when the override clears a mode the main component sets) — its colours resolve in that mode
   * though its token names don't change.
   */
  propertyOverrides?: readonly {
    name: string;
    visible?: boolean;
    opacity?: number;
    cornerRadius?: number;
    cornerRadii?: unknown;
    cornerSmoothing?: number;
    fills?: readonly unknown[];
    strokes?: readonly unknown[];
    strokeWeight?: number;
    strokeAlign?: string;
    effects?: readonly unknown[];
    blendMode?: string;
    variableModes?: Readonly<Record<string, string>>;
  }[];
  truncated?: boolean;
  children?: readonly DesignContextNode[];
}

/** Compact Motion (beta) summary for a node — see {@link DesignContextNode.motion}. */
export interface MotionSummary {
  /** Applied animation-style preset names. */
  animationStyles?: readonly string[];
  /**
   * Field names that carry keyframes (PROPERTY names like TRANSLATION_X, plus
   * fills/strokes/effects).
   */
  animatedProperties?: readonly string[];
  /** Duration in seconds of the timeline this node participates in. */
  timelineDuration?: number;
}

// Cast through unknown: zod's .optional() outputs `T | undefined`, while DesignContextNode uses
// bare optionals under exactOptionalPropertyTypes. Functionally identical at runtime.
export const DesignContextNodeSchema = z.lazy(() =>
  z.object({
    id: z.string(),
    name: z.string(),
    type: z.string(),
    visible: z.boolean().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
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
      .object({ top: z.number(), right: z.number(), bottom: z.number(), left: z.number() })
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
    layoutGrids: z.array(DesignContextLayoutGridSchema).optional(),
    overflowDirection: z.string().optional(),
    numberOfFixedChildren: z.number().optional(),
    targetAspectRatio: z.object({ x: z.number(), y: z.number() }).optional(),
    annotations: z.array(SerializedAnnotationSchema).optional(),
    characters: z.string().optional(),
    fontSize: z.union([z.number(), z.literal(MIXED)]).optional(),
    fontName: z.union([SerializedFontNameSchema, z.literal(MIXED)]).optional(),
    lineHeight: z.union([SerializedLineHeightSchema, z.literal(MIXED)]).optional(),
    letterSpacing: z.union([SerializedLetterSpacingSchema, z.literal(MIXED)]).optional(),
    textCase: z.union([z.string(), z.literal(MIXED)]).optional(),
    textDecoration: z.union([z.string(), z.literal(MIXED)]).optional(),
    paragraphSpacing: z.number().optional(),
    paragraphIndent: z.number().optional(),
    textWrapStyle: z.string().optional(),
    textAlignHorizontal: z.string().optional(),
    textAlignVertical: z.string().optional(),
    textTruncation: z.string().optional(),
    maxLines: z.number().nullable().optional(),
    textAutoResize: z.string().optional(),
    hyperlink: SerializedHyperlinkSchema.optional(),
    // Simplified paints are opaque here (hex lives in `color`), mirroring globalVars' z.unknown().
    segments: z
      .array(
        z.object({
          characters: z.string(),
          start: z.number(),
          end: z.number(),
          fontName: SerializedFontNameSchema,
          fontSize: z.number(),
          fills: z.array(z.unknown()),
          textDecoration: z.string(),
          textCase: z.string(),
          lineHeight: z.union([SerializedLineHeightSchema, z.literal(MIXED)]).optional(),
          letterSpacing: z.union([SerializedLetterSpacingSchema, z.literal(MIXED)]).optional(),
          hyperlink: SerializedHyperlinkSchema.optional(),
          listOptions: z.string().optional(),
          indentation: z.number().optional(),
          textWrapStyle: z.string().optional(),
          styleIds: SerializedStyleIdsSchema.optional(),
          boundVariables: z.record(z.string(), z.array(z.string())).optional(),
        }),
      )
      .optional(),
    textPathStartData: SerializedTextPathStartSchema.optional(),
    transformModifiers: z.array(SerializedTransformModifierSchema).optional(),
    repeatTransforms: z.array(z.string()).optional(),
    styleIds: SerializedStyleIdsSchema.optional(),
    boundVariables: z.record(z.string(), z.array(z.string())).optional(),
    variableModes: z.record(z.string(), z.string()).optional(),
    componentProperties: z.record(z.string(), SerializedComponentPropertySchema).optional(),
    componentSetError: z.string().optional(),
    componentPropertyReferences: z
      .object({
        visible: z.string().optional(),
        characters: z.string().optional(),
        mainComponent: z.string().optional(),
      })
      .optional(),
    motion: z
      .object({
        animationStyles: z.array(z.string()).optional(),
        animatedProperties: z.array(z.string()).optional(),
        timelineDuration: z.number().optional(),
      })
      .optional(),
    mainComponent: SerializedMainComponentSchema.optional(),
    mainComponentId: z.string().optional(),
    fill: z.string().optional(),
    stroke: z.string().optional(),
    effect: z.string().optional(),
    textStyle: z.string().optional(),
    deduped: z.boolean().optional(),
    textOverrides: z.array(z.object({ name: z.string(), characters: z.string() })).optional(),
    // Visual fields are opaque here (simplified paints carry hex in `color`), mirroring segments /
    // globalVars' z.unknown().
    propertyOverrides: z
      .array(
        z.object({
          name: z.string(),
          visible: z.boolean().optional(),
          opacity: z.number().optional(),
          cornerRadius: z.number().optional(),
          cornerRadii: z.unknown().optional(),
          cornerSmoothing: z.number().optional(),
          fills: z.array(z.unknown()).optional(),
          strokes: z.array(z.unknown()).optional(),
          strokeWeight: z.number().optional(),
          strokeAlign: z.string().optional(),
          effects: z.array(z.unknown()).optional(),
          blendMode: z.string().optional(),
          variableModes: z.record(z.string(), z.string()).optional(),
        }),
      )
      .optional(),
    truncated: z.boolean().optional(),
    children: z.array(DesignContextNodeSchema).optional(),
  }),
) as unknown as z.ZodType<DesignContextNode>;

/**
 * A resolved design-system token: the human name a node's `styleIds` / `boundVariables` id points
 * to (e.g. `Primary/500`, `size/sm`, `Body/Bold`) plus its kind. Resolution is deduped into the
 * top-level `variables` / `styles` maps so a token referenced by 100 nodes costs one entry — nodes
 * keep the id, the consumer joins id → name. The node's own inline value (fill color, fontSize, …)
 * remains the fallback when a ref is unresolved (e.g. a library var not subscribed).
 *
 * `codeSyntax` (variables only) is the code-side name the designer declared per platform (WEB /
 * ANDROID / iOS → e.g. `--color-primary`) — authoritative naming intent when present, skipping the
 * heuristic name join; verify it against the project's actual tokens before emitting (it can go
 * stale after a codebase migration). Omitted when the variable declares none.
 */
export const ResolvedTokenSchema = z.object({
  name: z.string(),
  type: z.string(),
  codeSyntax: z.record(z.string(), z.string()).optional(),
});
export type ResolvedToken = z.infer<typeof ResolvedTokenSchema>;

/**
 * Deduplicated style table (P3). Keys are content-hash ids (`fill_AB12CD`, `text_9F3K2L`) so the
 * same style always maps to the same id — output is stable across runs and diffable (unlike
 * Framelink's random ids). Values are opaque style bundles (paint arrays / typography); the
 * consumer renders them per profile (Tailwind class / CSS var / …) via an adapter.
 */
export const GlobalVarsSchema = z.object({
  styles: z.record(z.string(), z.unknown()),
});
export type GlobalVars = z.infer<typeof GlobalVarsSchema>;

/** Quantifies the simplification — chiefly the dedup win (inline vs deduped byte size). */
export const DesignContextMetricsSchema = z.object({
  nodeCount: z.number(),
  maxDepth: z.number(),
  styleCount: z.number(),
  tokenCount: z.number(),
  inlineSizeKb: z.number(),
  dedupedSizeKb: z.number(),
});
export type DesignContextMetrics = z.infer<typeof DesignContextMetricsSchema>;

// Guardrail budgets for get_design_context (the hot grounding read). Two nets, outer coarse + inner
// precise, both firing ONLY on the public tool path (the mcp layer marks it with budget: true);
// internal consumers (design_diff snapshots, component/icon map walks) read the payload in-process —
// it never enters an LLM context — so they always get the raw tree.
//
// - DESIGN_CONTEXT_BAIL_NODES gates plugin-side, BEFORE serialization: a cheap sync count walk so a
//   hopeless tree skips the heavy main-thread work entirely. The count can't model dedupeComponents
//   (it shrinks the payload, not the visit count), so the threshold is deliberately high — real
//   whole-page groundings of several hundred nodes succeed today and must keep working; only
//   pathological sizes bail.
// - DESIGN_CONTEXT_TOKEN_BUDGET gates mcp-side, AFTER serialization: the precise net. A result past
//   the client's cap errors out and delivers nothing, so replacing it with a smaller shape is
//   strictly an upgrade.
//
// This used to be a 100k CHARACTER budget, derived on paper from "25k tokens ≈ 100k chars". That
// derivation was wrong by roughly 2x, and the error was invisible because nothing ever measured it:
// results between the real cap and 100k chars were simply dead ends. Measured against a live client
// (Claude Code, MAX_MCP_OUTPUT_TOKENS = 25,000) on real design payloads:
//
//     46,503 chars  accepted        62,980 chars  REJECTED
//     49,468 chars  accepted        70,521 chars  REJECTED
//     54,209 chars  REJECTED        84,896 chars  REJECTED
//
// So the cap lands between 49,468 and 54,209 chars for that content — about half the old budget.
// Counting characters cannot be fixed by picking a smaller number, because the chars-per-token
// ratio is content-dependent: the same 50k chars is ~25k tokens of ASCII-ish JSON but ~50k tokens
// of CJK text. Hence a token ESTIMATE instead, calibrated from the measurements above.
export const DESIGN_CONTEXT_BAIL_NODES = 1500;

/**
 * Non-CJK characters per token in a minified JSON payload. The measurements above bracket the true
 * value at [2.02, 2.20); 2 is used deliberately — the low end over-estimates the token count, and
 * over-estimating is the safe direction (see DESIGN_CONTEXT_TOKEN_BUDGET).
 */
const CHARS_PER_TOKEN = 2;

/** CJK ideographs and fullwidth forms, which tokenize at roughly one token per character. */
const CJK = /[\u3000-\u9fff\uff00-\uffef]/u;

/**
 * Conservative token estimate for a serialized tool result. Deliberately an over-estimate: the two
 * failure directions are not symmetric. Estimating too HIGH degrades a result that would have fit —
 * the caller gets a smaller shape or a section plan, both of which still carry complete data, just
 * over more calls. Estimating too LOW ships a payload the client refuses, and the caller gets
 * nothing at all. So this leans high, and the budget leans low.
 */
export const estimateResultTokens = (serialized: string): number => {
  let cjk = 0;
  for (const ch of serialized) {
    if (CJK.test(ch)) cjk += 1;
  }
  return cjk + Math.ceil((serialized.length - cjk) / CHARS_PER_TOKEN);
};

/**
 * The mcp-side net, in estimated tokens. Set below the measured 25,000-token client cap on purpose:
 * the cascade below this budget degrades gracefully (a section plan still grounds every section at
 * full fidelity), while a payload above the client's real cap is an outright failure. A little
 * early sectioning costs round trips; overshooting costs the whole result.
 */
export const DESIGN_CONTEXT_TOKEN_BUDGET = 24_000;

/**
 * The box model and the flow: everything that decides how a node is sized, placed and spaced. This
 * is the half whose absence makes a caller rebuild spacing out of coordinates, so it is the last
 * thing shed — it survives even when the content below has to go.
 */
export const LAYOUT_FIELDS = [
  // Auto-layout / grid: the container's own flex or grid system.
  'layout',
  'layoutGrids',
  // How this node sizes and places itself inside its parent's layout (the sizing, too, for an
  // auto-layout frame outside one).
  'layoutSizingHorizontal',
  'layoutSizingVertical',
  'layoutGrow',
  'layoutAlign',
  'layoutPositioning',
  'gridChild',
  'minWidth',
  'maxWidth',
  'minHeight',
  'maxHeight',
  'targetAspectRatio',
  // Placement of a child of a NON-auto-layout frame: the resize anchor, not just x/y.
  'constraints',
  // Clipping / scrolling / sticky children — overflow behaviour is layout, not paint.
  'clipsContent',
  'overflowDirection',
  'numberOfFixedChildren',
  // How many times a repeat group draws its content, and where — without them a 12-tick dial
  // reads as one tick, so the element count itself would be wrong, not just its look.
  'transformModifiers',
  'repeatTransforms',
  // The box a Draw stroke or a text path actually paints into: where an exported asset goes.
  'renderBounds',
  // Which way the box faces: a mirrored element drawn unmirrored, or a turned one placed by its
  // bounding box, is in the wrong place and the wrong shape.
  'flipped',
  'cssTransform',
  'boundingBox',
  // Which way it faces in depth, and the scene it is seen in: tiny, present only on 3D nodes, and
  // without them a card drawn turned in perspective comes out flat.
  'transform3d',
  'transformOrigin',
  'cssTransform3d',
  'scene3d',
  // Which two nodes a FigJam connector joins, and where on each: the diagram's structure — without
  // them a flowchart reads as boxes and loose lines.
  'connectorStart',
  'connectorEnd',
] as const satisfies readonly (keyof DesignContextNode)[];

/**
 * What the element says and which variant it renders — content, not appearance. Kept alongside the
 * layout whenever it fits, but shed one rung earlier: text is ~15% of a tier payload, and letting
 * that 15% push the result off the layout rung would trade the entire box model for some strings.
 */
const CONTENT_FIELDS = [
  'characters',
  'textAutoResize',
  'textAlignHorizontal',
  'textAlignVertical',
  'textTruncation',
  'maxLines',
  'textOverrides',
  // Which variant an instance renders — an INSTANCE without its props is not buildable.
  'componentProperties',
  // Why an instance carries no props, when its component set has errors: kept wherever the props
  // would have been, or a downgrade would make the missing props look like none.
  'componentSetError',
  // The mirror of the above on the definition side: which property drives a sublayer. A downgrade
  // still generates component structure, and without this the generated component has no props at
  // all — a prop-driven string becomes a literal and a BOOLEAN-gated layer becomes unconditional.
  // That is a structural contract, not appearance, so it rides with layout rather than being shed.
  'componentPropertyReferences',
  // The designer's Dev Mode notes: explicit instructions that outrank inference, so dropping them
  // while keeping geometry would be backwards.
  'annotations',
] as const satisfies readonly (keyof DesignContextNode)[];

/**
 * Everything a downgrade may keep beyond the compact base — the union of the two groups above, and
 * the surface the drift ratchet checks.
 *
 * Hand-listed on purpose, and ratcheted by a test against DesignContextNodeSchema: this repo's most
 * recurring bug class is a new dimension landing in the serializer and silently missing from a
 * hand-copied projection. The test forces every new schema field to be either listed here or
 * explicitly classified as appearance, so the tier can never quietly stop carrying a layout field.
 */
export const LAYOUT_TIER_FIELDS = [
  ...LAYOUT_FIELDS,
  ...CONTENT_FIELDS,
] as const satisfies readonly (keyof DesignContextNode)[];

/**
 * The roots of a section plan, projected to identity + geometry + LAYOUT and stripped of children.
 *
 * A plan says "here are the sections, ground each one" — but the caller still has to build the
 * container those sections go into, and the root's own `layout` is what says whether they stack, in
 * which direction, with how much gap and how much page padding. Dropping it re-creates, at the top
 * level, the exact failure the layout tier exists to prevent: the caller cannot read the page shell
 * off the plan, so it invents one and spaces the sections by hand. It costs a few hundred bytes
 * against a plan that is otherwise ~1 KB.
 */
export const planRootFrom = (node: DesignContextNode): DesignContextNode => {
  const out: DesignContextNode = { id: node.id, name: node.name, type: node.type };
  if (node.x !== undefined) out.x = node.x;
  if (node.y !== undefined) out.y = node.y;
  if (node.width !== undefined) out.width = node.width;
  if (node.height !== undefined) out.height = node.height;
  const src = node as unknown as Record<string, unknown>;
  const dst = out as unknown as Record<string, unknown>;
  for (const key of LAYOUT_FIELDS) {
    if (src[key] !== undefined) dst[key] = src[key];
  }
  return out;
};

/** One entry of a section plan: a subtree the caller should ground individually. */
export const DesignContextSectionSchema = z.object({
  nodeId: z.string(),
  name: z.string(),
  type: z.string(),
  /** Direct children of the section (0 = a leaf). */
  childCount: z.number(),
  /** Total nodes in the section's subtree — the size signal for splitting further. */
  nodes: z.number(),
});
export type DesignContextSection = z.infer<typeof DesignContextSectionSchema>;

export const DesignContextSectionPlanSchema = z.object({
  /** Which net fired: the plugin's pre-serialization node count, or the mcp payload-size net. */
  reason: z.enum(['node-count', 'payload-size']),
  /** Nodes the full call would have serialized (node-count reason). */
  totalNodes: z.number().optional(),
  /** Serialized size in chars of the payload that was withheld (payload-size reason). */
  payloadChars: z.number().optional(),
  sections: z.array(DesignContextSectionSchema),
  /** How many sections were dropped when the plan itself had to be capped (very wide flat trees). */
  sectionsOmitted: z.number().optional(),
});
export type DesignContextSectionPlan = z.infer<typeof DesignContextSectionPlanSchema>;

/** One project design token a raw color value maps to: the literal to emit + the property name. */
export const ProjectTokenMatchSchema = z.object({
  /**
   * The reference codegen should emit: a utility base on a project whose framework generates one, a
   * SCSS `$variable`, else var(--name).
   */
  ref: z.string(),
  /** Custom property name without the leading `--`. */
  name: z.string(),
  /**
   * Present only for a SCSS variable: the repo-relative file declaring it. The ref does not resolve
   * on its own — the consuming file must `@use` this file, and how that import is written decides
   * the ref's final form (`@use '…' as *` keeps `$name`; a plain `@use './tokens'` makes it
   * `tokens.$name`). Emitting the ref without the import is a compile error.
   */
  from: z.string().optional(),
});
export type ProjectTokenMatch = z.infer<typeof ProjectTokenMatchSchema>;

/**
 * The value-reverse join annotation for one raw color: a single entry when exactly one project
 * token carries that value, or an unordered candidates list when several share it (the caller picks
 * by meaning, never blindly). Every entry carries `matchedBy: ['value']` — the same weak-evidence
 * vocabulary token_map uses — so it self-documents as a name-blind hypothesis to verify, never a
 * resolved binding: a bound Figma variable or a token_map name match always outranks it, and when
 * the token doesn't fit the context semantically the raw value is the right emit.
 */
export const ProjectTokenAnnotationSchema = z.union([
  ProjectTokenMatchSchema.extend({ matchedBy: z.tuple([z.literal('value')]) }),
  z.object({
    matchedBy: z.tuple([z.literal('value')]),
    candidates: z.array(ProjectTokenMatchSchema),
  }),
]);
export type ProjectTokenAnnotation = z.infer<typeof ProjectTokenAnnotationSchema>;

export const GetDesignContextResultSchema = z.object({
  nodes: z.array(DesignContextNodeSchema),
  /**
   * Server-side guidance attached only when the call shape risks a known failure mode — currently a
   * selection of several top-level frames spanning different width buckets (a breakpoint set),
   * which is what tempts a caller to size one breakpoint by eye off another. Surfaced on the result
   * so even a caller that bypassed the figma-codegen skill gets the don't-merge-breakpoints rule.
   * Omitted when there's nothing to warn about.
   */
  hint: z.string().optional(),
  /**
   * Set when the requested tree was too large to return whole (see the budget constants above):
   * `nodes` then holds only the roots' identity (minimal projection) and `sections` lists the
   * subtrees to ground individually — call get_design_context per section nodeId at full detail.
   */
  sectionPlan: DesignContextSectionPlanSchema.optional(),
  /**
   * One-line, deterministic guidance attached by the mcp layer: on a below-full detail it points
   * codegen callers at detail 'full'; on a section plan it spells out the per-section next step.
   */
  note: z.string().optional(),
  /** Deduplicated style table; nodes carry `fill` / `textStyle` refs into it. Full detail only. */
  globalVars: GlobalVarsSchema.optional(),
  /** Id → token, for variable ids referenced by any node's `boundVariables`. Omitted when empty. */
  variables: z.record(z.string(), ResolvedTokenSchema).optional(),
  /** Id → token, for shared-style ids referenced by any node's `styleIds`. Omitted when empty. */
  styles: z.record(z.string(), ResolvedTokenSchema).optional(),
  /**
   * Raw color → project design token(s) with that exact value (the value-reverse join), keyed by
   * the color string exactly as it appears in this payload — so a caller about to emit a raw hex
   * can look it up verbatim. Attached by the mcp layer on public full-detail results when the
   * project's CSS defines matching tokens; omitted when empty. Value-equality evidence only: prefer
   * a semantically fitting entry (or keep the raw value) over blind use, and let a bound Figma
   * variable win over a raw-value match.
   */
  projectTokens: z.record(z.string(), ProjectTokenAnnotationSchema).optional(),
  /** Simplification metrics; full detail only. */
  metrics: DesignContextMetricsSchema.optional(),
  /** See {@link DisplayP3MarkerSchema}; the first key when present. */
  colorProfile: DisplayP3MarkerSchema.optional(),
});
export type GetDesignContextResult = z.infer<typeof GetDesignContextResultSchema>;
