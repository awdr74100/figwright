import { z } from 'zod';

import {
  PageRefSchema,
  SerializedAnnotationSchema,
  SerializedFontNameSchema,
  type SerializedPaint,
} from './serialized-node.js';

// ── list_files ───────────────────────────────────────────────────────────────
/**
 * A plugin only sees its host document, so this returns a single-element list describing the
 * current file (kept as an array for parity with multi-file backends).
 */
export const FileInfoSchema = z.object({
  fileKey: z.string().nullable(),
  fileName: z.string(),
  currentPage: PageRefSchema,
});
export type FileInfo = z.infer<typeof FileInfoSchema>;

export const ListFilesResultSchema = z.object({ files: z.array(FileInfoSchema) });
export type ListFilesResult = z.infer<typeof ListFilesResultSchema>;

// ── get_screenshot ───────────────────────────────────────────────────────────
export const SCREENSHOT_FORMATS = ['PNG', 'JPG', 'SVG'] as const;
export type ScreenshotFormat = (typeof SCREENSHOT_FORMATS)[number];

/**
 * Raw export bytes, carried in place of `base64` on the paths that land on disk. msgpack encodes a
 * Uint8Array as a native `bin`, so base64's 33% inflation buys nothing here — the server used to
 * decode straight back to bytes anyway, making it a pure round trip.
 *
 * Both fields exist because the server asks for bytes with a `binary: true` request flag that a
 * plugin predating this simply drops, answering with `base64` as before. So every consumer reads
 * the payload as "`bytes`, else `base64`" (see `binaryPayload` server-side); neither present means
 * nothing was exported.
 */
// Typed against ArrayBufferLike rather than z.instanceof's ArrayBuffer: Figma's exportAsync and
// getBytesAsync both hand back Uint8Array<ArrayBufferLike>.
export const ExportBytesSchema = z
  .custom<Uint8Array<ArrayBufferLike>>(value => value instanceof Uint8Array)
  .optional();

/**
 * Per-node export; base64 is null when the node is missing or not exportable.
 *
 * A node that renders nothing in place (absoluteRenderBounds === null — fully clipped / off-canvas,
 * as in a carousel, mask, or off-screen state) is automatically re-exported at its own bounding box
 * (useAbsoluteBounds) so its intrinsic art is recovered instead of shipping a blank;
 * `recovered:true` marks those. `empty:true` now means the node genuinely has nothing to render
 * even unclipped (hidden or no content) — the file is blank. At most one of `recovered` / `empty`
 * is set.
 */
export const ScreenshotImageSchema = z.object({
  nodeId: z.string(),
  format: z.string(),
  base64: z.string().nullable(),
  empty: z.boolean().optional(),
  recovered: z.boolean().optional(),
  /**
   * Raster export size (px) + the effective export scale — the anchor for mapping raster px back to
   * design px, essential when the scale was auto-fitted (omitted `scale` fits the long edge to a
   * legible window) or the node was recovered at intrinsic bounds. Computed from bounds × scale
   * (±1px of Figma's own rounding). Absent for SVG and when the node's bounds are unknown.
   */
  width: z.number().optional(),
  height: z.number().optional(),
  scale: z.number().optional(),
  bytes: ExportBytesSchema,
});
export type ScreenshotImage = z.infer<typeof ScreenshotImageSchema>;

export const GetScreenshotResultSchema = z.object({ images: z.array(ScreenshotImageSchema) });
export type GetScreenshotResult = z.infer<typeof GetScreenshotResultSchema>;

// ── save_screenshots ───────────────────────────────────────────────────────
/**
 * Per-node write result; path is null when the node is missing or not exportable. `recovered` and
 * `empty` mirror ScreenshotImage — `recovered:true` means a clipped/off-canvas node was rescued via
 * its intrinsic bounds, `empty:true` means the written file is genuinely blank.
 */
export const SavedScreenshotSchema = z.object({
  nodeId: z.string(),
  format: z.string(),
  path: z.string().nullable(),
  empty: z.boolean().optional(),
  recovered: z.boolean().optional(),
});
export type SavedScreenshot = z.infer<typeof SavedScreenshotSchema>;

export const SaveScreenshotsResultSchema = z.object({ saved: z.array(SavedScreenshotSchema) });
export type SaveScreenshotsResult = z.infer<typeof SaveScreenshotsResultSchema>;

// ── export_pdf ───────────────────────────────────────────────────────────────
/**
 * Plugin-side PDF export — one PDF page per node. The plugin `exportAsync` API renders a node (or a
 * whole page) as a single page; it can't paginate a page into one-frame-per-page (a Figma UI-only
 * feature) or combine nodes. base64 is null when the target is missing or not exportable; `empty`
 * is set when the node rendered nothing (absoluteRenderBounds === null); a PAGE has no such
 * property so it's never flagged empty.
 */
export const PdfExportSchema = z.object({
  nodeId: z.string(),
  base64: z.string().nullable(),
  empty: z.boolean().optional(),
  bytes: ExportBytesSchema,
});
export type PdfExport = z.infer<typeof PdfExportSchema>;

/** Result of export_pdf: the written file path (null when nothing was exported). */
export const ExportPdfResultSchema = z.object({
  nodeId: z.string(),
  path: z.string().nullable(),
  empty: z.boolean().optional(),
});
export type ExportPdfResult = z.infer<typeof ExportPdfResultSchema>;

// ── export_video (an animated top-level frame → MP4 / GIF / WebM) ────────────
export const VIDEO_FORMATS = ['MP4', 'GIF', 'WEBM'] as const;
export type VideoFormat = (typeof VIDEO_FORMATS)[number];

/**
 * Why a video export produced no bytes. The first three are cheap pre-checks: `wrong-editor` (not
 * the Figma Design editor), `not-found` (missing node), `no-top-level-frame` (nothing resolves to a
 * top-level frame). `failed` is any exportAsync rejection — Figma's own message rides in `error`,
 * so the caller sees the real cause (a static frame with no animation, an unsupported setting, or
 * an export that raced another plugin call) instead of a single guessed label.
 */
export const VIDEO_EXPORT_MISS_REASONS = [
  'not-found',
  'no-top-level-frame',
  'wrong-editor',
  'failed',
] as const;
export type VideoExportMissReason = (typeof VIDEO_EXPORT_MISS_REASONS)[number];

/** Plugin-side video export: base64 bytes of the encoded frame, or null + a reason when it couldn't. */
export const VideoExportSchema = z.object({
  nodeId: z.string(),
  format: z.enum(VIDEO_FORMATS),
  base64: z.string().nullable(),
  reason: z.enum(VIDEO_EXPORT_MISS_REASONS).optional(),
  /** Figma's own rejection message, present when reason is `failed`. */
  error: z.string().optional(),
  bytes: ExportBytesSchema,
});
export type VideoExport = z.infer<typeof VideoExportSchema>;

/** Result of export_video: the written file path (null + reason when nothing was exported). */
export const ExportVideoResultSchema = z.object({
  nodeId: z.string(),
  format: z.enum(VIDEO_FORMATS),
  path: z.string().nullable(),
  reason: z.enum(VIDEO_EXPORT_MISS_REASONS).optional(),
  error: z.string().optional(),
});
export type ExportVideoResult = z.infer<typeof ExportVideoResultSchema>;

// ── save_image_fills ─────────────────────────────────────────────────────────
/**
 * One IMAGE fill's ORIGINAL bytes, as uploaded — no mask, clip, crop, scale, or effects applied
 * (unlike get_screenshot / save_screenshots, which re-render the composited node). `index` is the
 * paint's position in node.fills; `imageHash` identifies the shared asset (the same hash reused
 * across nodes points at one file). `base64` is null when the hash can't be resolved to an image.
 * `width`/`height` are the image's intrinsic pixel size; `scaleMode` is how the fill is displayed.
 */
export const ImageFillBytesSchema = z.object({
  index: z.number(),
  imageHash: z.string().nullable(),
  base64: z.string().nullable(),
  width: z.number().optional(),
  height: z.number().optional(),
  scaleMode: z.string().optional(),
  bytes: ExportBytesSchema,
});
export type ImageFillBytes = z.infer<typeof ImageFillBytesSchema>;

/**
 * A node's extractable image fills. `images` is empty when the node is missing, has no `fills`
 * property, or carries no IMAGE paint; `mixed:true` marks a node whose `fills` are mixed
 * (per-text-range) and so weren't enumerable.
 */
export const NodeImageFillsSchema = z.object({
  nodeId: z.string(),
  images: z.array(ImageFillBytesSchema),
  mixed: z.boolean().optional(),
});
export type NodeImageFills = z.infer<typeof NodeImageFillsSchema>;

/** Plugin-side result: raw image-fill bytes per node, before the server lands them on disk. */
export const ImageFillsResultSchema = z.object({ nodes: z.array(NodeImageFillsSchema) });
export type ImageFillsResult = z.infer<typeof ImageFillsResultSchema>;

/**
 * Per-fill write result. `path` is the written file (named by imageHash so identical images share
 * one file) or null when the fill's image couldn't be resolved. `format` is sniffed from the bytes
 * (PNG / JPG / GIF / WEBP, or BIN for an unrecognized container) and absent when path is null.
 */
export const SavedImageFillSchema = z.object({
  index: z.number(),
  imageHash: z.string().nullable(),
  format: z.string().optional(),
  path: z.string().nullable(),
  width: z.number().optional(),
  height: z.number().optional(),
  scaleMode: z.string().optional(),
});
export type SavedImageFill = z.infer<typeof SavedImageFillSchema>;

export const SavedNodeImageFillsSchema = z.object({
  nodeId: z.string(),
  images: z.array(SavedImageFillSchema),
  mixed: z.boolean().optional(),
});
export type SavedNodeImageFills = z.infer<typeof SavedNodeImageFillsSchema>;

export const SaveImageFillsResultSchema = z.object({ nodes: z.array(SavedNodeImageFillsSchema) });
export type SaveImageFillsResult = z.infer<typeof SaveImageFillsResultSchema>;

// ── get_viewport ───────────────────────────────────────────────────────────
export const GetViewportResultSchema = z.object({
  center: z.object({ x: z.number(), y: z.number() }),
  zoom: z.number(),
  bounds: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
});
export type GetViewportResult = z.infer<typeof GetViewportResultSchema>;

// ── get_fonts ──────────────────────────────────────────────────────────────
export const FontUsageSchema = z.object({
  fontName: SerializedFontNameSchema,
  count: z.number(),
});
export type FontUsage = z.infer<typeof FontUsageSchema>;

/**
 * `variationAxes` is family-wide, not per (family, style) — so it sits beside `fonts` rather than
 * repeating on every row of the same family. A family appears only when it is a variable font; its
 * absence means static (or an editor too old to report axes). The tags are what
 * `fontName.variationSettings` accepts on the write tools.
 */
export const GetFontsResultSchema = z.object({
  fonts: z.array(FontUsageSchema),
  variationAxes: z.record(z.string(), z.array(z.string())).optional(),
});
export type GetFontsResult = z.infer<typeof GetFontsResultSchema>;

// ── get_annotations ──────────────────────────────────────────────────────────
// SerializedAnnotationSchema lives in serialized-node.ts (this module imports from it), shared by
// the standalone tool result here and the per-node embedding on SerializedNode.
export const NodeAnnotationsSchema = z.object({
  nodeId: z.string(),
  nodeName: z.string(),
  annotations: z.array(SerializedAnnotationSchema),
});
export type NodeAnnotations = z.infer<typeof NodeAnnotationsSchema>;

/** One annotation category the file offers — what an annotation's categoryId names. */
export const AnnotationCategoryInfoSchema = z.object({
  id: z.string(),
  label: z.string(),
  color: z.string(),
  /** One of the four Figma starts every file with, never edited. */
  isPreset: z.boolean(),
});
export type AnnotationCategoryInfo = z.infer<typeof AnnotationCategoryInfoSchema>;

/** One end of a measurement: a node, and the edge the measurement is drawn from. */
export const MeasurementEndSchema = z.object({
  nodeId: z.string(),
  side: z.enum(['TOP', 'RIGHT', 'BOTTOM', 'LEFT']),
});

/**
 * A Dev Mode measurement: a dimension line the designer drew between two node edges (or across one
 * node). Figma draws the distance and keeps no value for it — compute it from the nodes' geometry.
 */
export const SerializedMeasurementSchema = z.object({
  id: z.string(),
  start: MeasurementEndSchema,
  end: MeasurementEndSchema,
  /** INNER: along the span, relative -1…1 (0 is the middle); OUTER: a fixed distance outside it. */
  offset: z.union([
    z.object({ type: z.literal('INNER'), relative: z.number() }),
    z.object({ type: z.literal('OUTER'), fixed: z.number() }),
  ]),
  /** The text the designer put on it — only when there is some. */
  freeText: z.string().optional(),
});
export type SerializedMeasurement = z.infer<typeof SerializedMeasurementSchema>;

export const GetAnnotationsResultSchema = z.object({
  annotations: z.array(NodeAnnotationsSchema),
  /**
   * Every category in the file, so a categoryId resolves to its label and a write can name one. An
   * id that is not here was deleted after the annotation was made. Omitted where the editor has no
   * annotations API (FigJam), so a read there returns what it always did.
   */
  categories: z.array(AnnotationCategoryInfoSchema).optional(),
  /**
   * The page's measurements (with nodeId, the ones touching that node) — with measurements: true,
   * and only when there are any.
   */
  measurements: z.array(SerializedMeasurementSchema).optional(),
});
export type GetAnnotationsResult = z.infer<typeof GetAnnotationsResultSchema>;

// ── get_reactions ────────────────────────────────────────────────────────────
/**
 * Prototype triggers and actions, as they travel between the sandbox and the agent.
 *
 * These formats are lossless on purpose, and both mappers (`get-reactions.ts` serializing out,
 * `convert.ts` converting back) copy every key rather than picking known ones. The pair is a
 * round-trip — `get_reactions` output is what `set_reactions` takes back — so a field this format
 * drops is a field written back as missing, silently rewriting the interaction.
 *
 * A picked subset cannot express these unions at all. Figma's `Trigger` has 7 variants and `Action`
 * 9, and the fields that separate them are _required_ per variant and shared with no other:
 * ON_KEY_DOWN's `keyCodes`, SET_VARIABLE's `variableId`, SET_VARIABLE_MODE's collection/mode pair,
 * UPDATE_MEDIA_RUNTIME's `mediaAction`, CONDITIONAL's whole `conditionalBlocks` body, and a
 * directional transition's `direction`/`matchLayers`. Naming a field below documents it for the
 * agent; it is the looseness, not the list, that carries it.
 *
 * The typings are the source for the names, but not the last word on which of them a write accepts:
 * a few are emitted by Figma and refused back. Those are called out where they sit.
 */
export const SerializedTriggerSchema = z.looseObject({
  type: z.string(),
  timeout: z.number().optional(),
  delay: z.number().optional(),
  // Marks a legacy hover trigger. Read-only in practice: setReactionsAsync refuses a trigger
  // carrying it as an unrecognized key, and Figma does not put it on an ordinary MOUSE_ENTER it
  // hands back — so it is described for what a read may contain, not offered as one to author.
  deprecatedVersion: z.boolean().optional(),
  device: z.string().optional(),
  keyCodes: z.array(z.number()).optional(),
  mediaHitTime: z.number().optional(),
});
export type SerializedTrigger = z.infer<typeof SerializedTriggerSchema>;

/**
 * Figma's Easing — a named curve, plus the control points when it is a custom bezier or spring.
 *
 * Every control point is optional, including the ones the typings declare as required. Figma is the
 * authority on what a curve needs and this format only carries it, so a requirement stated here can
 * only ever be wrong in the expensive direction: rejecting a call Figma would have accepted. That
 * is not hypothetical — the typings give EasingFunctionSpring an `initialVelocity`, and
 * setReactionsAsync rejects a spring carrying one as an unrecognized key.
 */
export const SerializedEasingSchema = z.looseObject({
  type: z.string(),
  easingFunctionCubicBezier: z
    .looseObject({
      x1: z.number().optional(),
      y1: z.number().optional(),
      x2: z.number().optional(),
      y2: z.number().optional(),
    })
    .optional(),
  easingFunctionSpring: z
    .looseObject({
      mass: z.number().optional(),
      stiffness: z.number().optional(),
      damping: z.number().optional(),
      initialVelocity: z.number().optional(),
    })
    .optional(),
});
export type SerializedEasing = z.infer<typeof SerializedEasingSchema>;

/** SimpleTransition (DISSOLVE / SMART_ANIMATE / SCROLL_ANIMATE) plus the directional variants. */
export const SerializedTransitionSchema = z.looseObject({
  type: z.string(),
  duration: z.number().optional(),
  easing: SerializedEasingSchema.optional(),
  direction: z.string().optional(),
  matchLayers: z.boolean().optional(),
});
export type SerializedTransition = z.infer<typeof SerializedTransitionSchema>;

/**
 * Figma's VariableData — a typed value, or an expression tree over further VariableData.
 *
 * `value` is a union of the primitives and one open object rather than `unknown`: an untyped
 * property is the shape that once let set_variable_value's value be coerced to a string in transit,
 * and a registry test refuses one anywhere in a published schema. The object member is where a
 * color, an alias, an easing curve or an expression lands — described no further because an
 * expression nests into itself, and carried intact because it is loose.
 */
export const SerializedVariableDataSchema = z.looseObject({
  type: z.string().optional(),
  resolvedType: z.string().optional(),
  value: z.union([z.boolean(), z.number(), z.string(), z.looseObject({})]).optional(),
});
export type SerializedVariableData = z.infer<typeof SerializedVariableDataSchema>;

export const SerializedActionSchema = z.looseObject({
  type: z.string(),
  // NODE
  destinationId: z.string().nullable().optional(),
  navigation: z.string().optional(),
  transition: SerializedTransitionSchema.nullable().optional(),
  /**
   * Where an overlay opens relative to its default position. Figma only honours it when the
   * destination frame's own `overlayPositionType` is MANUAL — and that property is readonly on
   * FramePrototypingMixin, so no plugin can set it; it is chosen on the overlay frame in Figma.
   */
  overlayRelativePosition: z
    .looseObject({ x: z.number().optional(), y: z.number().optional() })
    .optional(),
  preserveScrollPosition: z.boolean().optional(),
  resetVideoPosition: z.boolean().optional(),
  resetScrollPosition: z.boolean().optional(),
  resetInteractiveComponents: z.boolean().optional(),
  // URL
  url: z.string().optional(),
  openInNewTab: z.boolean().optional(),
  // UPDATE_MEDIA_RUNTIME
  mediaAction: z.string().optional(),
  amountToSkip: z.number().optional(),
  newTimestamp: z.number().optional(),
  // SET_VARIABLE / SET_VARIABLE_MODE
  variableId: z.string().nullable().optional(),
  variableValue: SerializedVariableDataSchema.optional(),
  variableCollectionId: z.string().nullable().optional(),
  variableModeId: z.string().nullable().optional(),
  /**
   * CONDITIONAL's blocks: a condition and the actions to run when it holds.
   *
   * Those nested actions are described one level deep and left open, rather than pointed back at
   * this schema. A self-reference would be published to MCP clients as a JSON Schema `$ref`, which
   * this server has never emitted, and buying a fuller description of a rarely-written action with
   * a new shape of client-compatibility risk is a bad trade. Looseness carries the rest.
   */
  conditionalBlocks: z
    .array(
      z.looseObject({
        condition: SerializedVariableDataSchema.optional(),
        actions: z.array(z.looseObject({ type: z.string().optional() })).optional(),
      }),
    )
    .optional(),
});
export type SerializedAction = z.infer<typeof SerializedActionSchema>;

export const SerializedReactionSchema = z.looseObject({
  trigger: SerializedTriggerSchema.nullable(),
  actions: z.array(SerializedActionSchema),
});
export type SerializedReaction = z.infer<typeof SerializedReactionSchema>;

export const GetReactionsResultSchema = z.object({
  nodeId: z.string(),
  reactions: z.array(SerializedReactionSchema),
});
export type GetReactionsResult = z.infer<typeof GetReactionsResultSchema>;

/**
 * The same read over a subtree: the nodes that have reactions, in document order. `note` and
 * `matchCount` as in NodeListResultSchema: only when they do not all fit in one result.
 */
export const ScanReactionsResultSchema = z.object({
  note: z.string().optional(),
  matchCount: z.number().int().nonnegative().optional(),
  nodes: z.array(
    z.object({
      nodeId: z.string(),
      name: z.string(),
      reactions: z.array(SerializedReactionSchema),
    }),
  ),
});
export type ScanReactionsResult = z.infer<typeof ScanReactionsResultSchema>;

// ── Motion (beta): get_motion_styles / get_node_motion ───────────────────────
export const MotionStyleSchema = z.object({
  styleId: z.string(),
  name: z.string(),
  description: z.string().optional(),
  props: z.record(z.string(), z.string()).optional(),
});
export type MotionStyle = z.infer<typeof MotionStyleSchema>;

export const GetMotionStylesResultSchema = z.object({ styles: z.array(MotionStyleSchema) });
export type GetMotionStylesResult = z.infer<typeof GetMotionStylesResultSchema>;

// Loose: a field Figma adds to Timeline later (a loop mode, say) is carried through, not stripped.
export const TimelineSchema = z.looseObject({ id: z.string(), duration: z.number() });
export type Timeline = z.infer<typeof TimelineSchema>;

/**
 * A node's Motion state, mirrored from the plugin API. The keyframe structures (`animations`,
 * `manualKeyframeTracks`) are deep but plain JSON keyed by field name, so they pass through as
 * `unknown` rather than re-modeling every KeyframeBinding — the grounded write schema
 * (motion-schemas) is where authoring shape is enforced. `null` when the node supports no Motion.
 */
export const NodeMotionSchema = z.object({
  animationStyles: z.array(z.unknown()),
  animations: z.record(z.string(), z.unknown()),
  manualKeyframeTracks: z.record(z.string(), z.unknown()),
  timelines: z.array(TimelineSchema),
});
export type NodeMotion = z.infer<typeof NodeMotionSchema>;

export const GetNodeMotionResultSchema = z.object({
  nodeId: z.string(),
  motion: NodeMotionSchema.nullable(),
  /**
   * The Motion timeline playhead, in seconds — editor-wide state, not a property of this node,
   * hence a sibling of `motion` rather than a field inside it. Absent in FigJam, in an editor whose
   * plugin API does not expose Motion, or when no Motion timeline is active — so Dev Mode reads it
   * too when its plugin API carries Motion (not yet seen live). Useful as the `timelinePosition`
   * for a keyframe the user means to land "here".
   */
  playheadPosition: z.number().optional(),
});
export type GetNodeMotionResult = z.infer<typeof GetNodeMotionResultSchema>;

// ── get_motion_context: every Motion source under a node ─────────────────────
/** One animated node of the inventory; `motion` is exactly get_node_motion's raw read. */
export const MotionContextNodeSchema = z.object({
  nodeId: z.string(),
  parentId: z.string().nullable(),
  name: z.string(),
  type: z.string(),
  motion: NodeMotionSchema,
});
export type MotionContextNode = z.infer<typeof MotionContextNodeSchema>;

export const MotionDiagnosticSchema = z.object({
  nodeId: z.string(),
  code: z.enum(['read-error', 'node-over-budget']),
  message: z.string(),
});
export type MotionDiagnostic = z.infer<typeof MotionDiagnosticSchema>;

/**
 * What the read actually covered. `complete` with no nodes is the only statement that the subtree
 * does not animate; `partial` says why and which subtree roots were not read.
 */
export const MotionCoverageSchema = z.object({
  status: z.enum(['complete', 'partial']),
  visitedNodes: z.number(),
  animatedNodes: z.number(),
  reasons: z.array(z.enum(['node-limit', 'payload-limit', 'read-error'])).optional(),
  /** Roots of the subtrees this call did not read — disjoint, each a nodeId to call again with. */
  pendingNodeIds: z.array(z.string()).optional(),
  pendingOmitted: z.number().optional(),
});
export type MotionCoverage = z.infer<typeof MotionCoverageSchema>;

export const GetMotionContextResultSchema = z.object({
  rootNodeId: z.string(),
  coverage: MotionCoverageSchema,
  diagnostics: z.array(MotionDiagnosticSchema).optional(),
  diagnosticsOmitted: z.number().optional(),
  nodes: z.array(MotionContextNodeSchema),
});
export type GetMotionContextResult = z.infer<typeof GetMotionContextResultSchema>;

/** Get_vector: a VECTOR's (or text path's) geometry, in the shape create_vector / set_vector take. */
export interface GetVectorResult {
  nodeId: string;
  type: string;
  width: number;
  height: number;
  vectorPaths: { windingRule: string; data: string }[];
  vectorNetwork: {
    vertices: {
      x: number;
      y: number;
      strokeCap?: string;
      strokeJoin?: string;
      cornerRadius?: number;
      handleMirroring?: string;
    }[];
    segments: {
      start: number;
      end: number;
      tangentStart?: { x: number; y: number };
      tangentEnd?: { x: number; y: number };
    }[];
    regions?: {
      windingRule: string;
      loops: number[][];
      fills?: SerializedPaint[];
      fillStyleId?: string;
    }[];
  };
  /** The node-wide handle mirroring, or 'mixed' when its vertices differ. */
  handleMirroring: string;
}
