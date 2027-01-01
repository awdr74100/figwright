import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { GetDesignContextResult } from '@figwright/shared';
import { z } from 'zod';

import { type DesignDiffChanges, diffDesignContext } from '../diff/design-diff.js';
import { GET_DESIGN_CONTEXT_TOOL_NAME } from './get-design-context.js';
import { hasCutStyleIds, withLegacyStyleIds } from './legacy-style-ids.js';
import type { ToolSpec } from './spec.js';

export const DESIGN_DIFF_TOOL_NAME = 'design_diff';

// design_diff turns the one-shot Figma→code flow into an incremental one: snapshot a node's
// get_design_context now, and on a later run report exactly what changed in the design (per node,
// per property) so an agent edits the affected code instead of regenerating the screen. The baseline
// is written to a file under the project (.figwright/snapshots/) — the tool never mutates Figma and
// never touches an existing code path; it's a local consumer of get_design_context, like token_map.

/**
 * Bumped only when the on-disk snapshot shape changes; an older file is re-baselined, never
 * mis-diffed — unless READABLE_OLDER_FORMATS can cut a fresh capture back to its shape. v2: the
 * read-dimension batch (itemReverseZIndex / strokesIncludedInLayout / targetAspectRatio /
 * numberOfFixedChildren / annotations / filtersApplied) — a v1 baseline lacking those fields would
 * report them as spurious "changes" against a fresh capture. v3: every field added since without a
 * bump — textWrapStyle, the motion summary, component-property references, gradient cssAngle, font
 * variationSettings, shader identity, cornerSmoothing, variableModes.
 * test/design-diff-format.test.ts now fails when the captured shape changes, so the next one is a
 * decision rather than an oversight. v4: a grid's gridItemsPositioning / gridAutoTracks, and no
 * cell anchors on the children of a ROW_AUTO_FLOW grid — a v3 baseline would report every flowing
 * child's anchors as removed. v5: a CROP fill's imageTransform / cssTransform, and a gradient's
 * stops with the paint's own opacity folded into their hex — a v4 baseline would report every crop,
 * and every gradient whose paint isn't fully opaque, as changed. v6: a noise effect's noiseType /
 * noiseSizeVector / density / color / secondaryColor / opacity — a v5 baseline holds every noise as
 * bare type + visible, and would report each one as changed. v7: a glass effect's light,
 * refraction, depth, dispersion and splay, a texture's grain and clipping, a progressive blur's
 * ramp and cssLayers, a background blur's drawn: false, and a shadow's showShadowBehindNode /
 * blendMode — a v6 baseline holds those effects without them. v8: Figma Draw — a repeat group's
 * transformModifiers / repeatTransforms, a brush / dynamic stroke's complexStrokeProperties, a
 * width profile, a text path's text, typography and textPathStartData, the renderBounds of those
 * nodes, and a pattern's verticalAlignment — a v7 baseline reads a dial as one tick and a text path
 * as an empty shape. v9: a mirrored or turned node's flipped / boundingBox / cssTransform. v10: a
 * frame's grid style (styleIds.grid) — a v9 baseline is still diffed, against a capture without it.
 * v11: a local style id keeps its trailing comma and resolves to a name — a v9 or v10 baseline is
 * still diffed, against a capture in the shape those were saved in (withLegacyStyleIds). v12: a
 * node's 3D transform (transform3d / transformOrigin / cssTransform3d) and a container's scene3d —
 * a v9 to v11 baseline is still diffed, against a capture without them (withoutDepth), unless it
 * holds them itself (saved through a newer plugin, which sends them to any server). One thing that
 * cut cannot undo: an instance that turns a layer in 3D differently from its main component is now
 * expanded rather than deduped, so against such a baseline it reads as changed. v13: the words of a
 * FigJam sticky, shape with text, table cell or connector (characters, read off its sublayer), and
 * a connector's ends, path shape and caps — a v9 to v12 baseline is still diffed, against a capture
 * without them, unless it holds them itself, as with 3D (PLUGIN_FIELDS). v14: the sizing
 * (layoutSizingHorizontal / Vertical) of an auto-layout frame whose parent has no auto layout — a
 * component, a frame on the page — where it used to be read for an auto-layout parent's children
 * only; a v9 to v13 baseline is still diffed, against a capture without it (PLUGIN_FIELDS). v15:
 * the typography of a FigJam caption, folded into a textStyle like a TEXT node's — a v9 to v14
 * baseline is still diffed, against a capture without it (PLUGIN_FIELDS).
 */
export const SNAPSHOT_FORMAT_VERSION = 15;

interface StyledNode {
  styleIds?: Record<string, string>;
  children?: readonly unknown[];
}

/** A capture with every node's grid style left out: the shape a v9 baseline was recorded in. */
const withoutGridStyleIds = (context: GetDesignContextResult): GetDesignContextResult => {
  const copy = structuredClone(context);
  const visit = (node: StyledNode): void => {
    if (node.styleIds?.grid !== undefined) {
      delete node.styleIds.grid;
      if (Object.keys(node.styleIds).length === 0) delete node.styleIds;
    }
    for (const child of node.children ?? []) visit(child as StyledNode);
  };
  for (const node of copy.nodes) visit(node as StyledNode);
  return copy;
};

interface DepthNode {
  transform3d?: unknown;
  transformOrigin?: unknown;
  cssTransform3d?: unknown;
  scene3d?: unknown;
  children?: readonly unknown[];
}

/**
 * Whether a capture holds any 3D field — so a baseline in an older format holding one was captured
 * through a plugin newer than its server, which sends them whatever the server's format number.
 */
const hasDepth = (context: GetDesignContextResult): boolean => {
  const visit = (node: DepthNode): boolean =>
    node.transform3d !== undefined ||
    node.scene3d !== undefined ||
    (node.children ?? []).some(child => visit(child as DepthNode));
  return context.nodes.some(node => visit(node as DepthNode));
};

/** A capture with every 3D field left out: the shape a v11 (or older) baseline was recorded in. */
const withoutDepth = (context: GetDesignContextResult): GetDesignContextResult => {
  const copy = structuredClone(context);
  const visit = (node: DepthNode): void => {
    delete node.transform3d;
    delete node.transformOrigin;
    delete node.cssTransform3d;
    delete node.scene3d;
    for (const child of node.children ?? []) visit(child as DepthNode);
  };
  for (const node of copy.nodes) visit(node as DepthNode);
  return copy;
};

type Cut = (context: GetDesignContextResult) => GetDesignContextResult;

interface FigJamNode {
  type?: string;
  characters?: unknown;
  connectorStart?: unknown;
  connectorEnd?: unknown;
  connectorLineType?: unknown;
  connectorStartStrokeCap?: unknown;
  connectorEndStrokeCap?: unknown;
  children?: readonly unknown[];
}

/** The FigJam nodes whose words v13 reads off a sublayer; a TEXT node's words were always read. */
const CAPTIONED = new Set(['STICKY', 'SHAPE_WITH_TEXT', 'TABLE_CELL', 'CONNECTOR']);

/** Whether a capture holds what v13 added: a FigJam caption's words, or a connector's ends. */
const hasFigJamFields = (context: GetDesignContextResult): boolean => {
  const visit = (node: FigJamNode): boolean =>
    (CAPTIONED.has(node.type ?? '') && node.characters !== undefined) ||
    node.connectorStart !== undefined ||
    (node.children ?? []).some(child => visit(child as FigJamNode));
  return context.nodes.some(node => visit(node as FigJamNode));
};

/** A capture without what v13 added: the shape a v12 (or older) baseline was recorded in. */
const withoutFigJamFields = (context: GetDesignContextResult): GetDesignContextResult => {
  const copy = structuredClone(context);
  const visit = (node: FigJamNode): void => {
    if (CAPTIONED.has(node.type ?? '')) delete node.characters;
    delete node.connectorStart;
    delete node.connectorEnd;
    delete node.connectorLineType;
    delete node.connectorStartStrokeCap;
    delete node.connectorEndStrokeCap;
    for (const child of node.children ?? []) visit(child as FigJamNode);
  };
  for (const node of copy.nodes) visit(node as FigJamNode);
  return copy;
};

interface SizedNode {
  constraints?: unknown;
  layoutSizingHorizontal?: unknown;
  layoutSizingVertical?: unknown;
  children?: readonly unknown[];
}

/**
 * Whether a capture holds what v14 added: the sizing of an auto-layout frame whose parent has no
 * auto layout. Sizing was read only inside an auto-layout parent and constraints only outside one,
 * so before v14 no node carried both.
 */
const hasOwnSizing = (context: GetDesignContextResult): boolean => {
  const visit = (node: SizedNode): boolean =>
    (node.constraints !== undefined &&
      (node.layoutSizingHorizontal !== undefined || node.layoutSizingVertical !== undefined)) ||
    (node.children ?? []).some(child => visit(child as SizedNode));
  return context.nodes.some(node => visit(node as SizedNode));
};

/** A capture without what v14 added: the shape a v13 (or older) baseline was recorded in. */
const withoutOwnSizing = (context: GetDesignContextResult): GetDesignContextResult => {
  const copy = structuredClone(context);
  const visit = (node: SizedNode): void => {
    if (node.constraints !== undefined) {
      delete node.layoutSizingHorizontal;
      delete node.layoutSizingVertical;
    }
    for (const child of node.children ?? []) visit(child as SizedNode);
  };
  for (const node of copy.nodes) visit(node as SizedNode);
  return copy;
};

/** What v15 added to a caption, both as read and as dedupe folds it (textStyle). */
const CAPTION_TYPOGRAPHY = [
  'textStyle',
  'fontName',
  'fontSize',
  'lineHeight',
  'letterSpacing',
  'textCase',
  'textDecoration',
  'paragraphSpacing',
  'paragraphIndent',
  'segments',
  'hyperlink',
] as const;

type CaptionNode = Record<string, unknown> & { type?: string; children?: readonly unknown[] };

const hasCaptionTypography = (context: GetDesignContextResult): boolean => {
  const visit = (node: CaptionNode): boolean =>
    (CAPTIONED.has(node.type ?? '') && CAPTION_TYPOGRAPHY.some(k => node[k] !== undefined)) ||
    (node.children ?? []).some(child => visit(child as CaptionNode));
  return context.nodes.some(node => visit(node as unknown as CaptionNode));
};

/** A capture without what v15 added: the shape a v14 (or older) baseline was recorded in. */
const withoutCaptionTypography = (context: GetDesignContextResult): GetDesignContextResult => {
  const copy = structuredClone(context);
  const visit = (node: CaptionNode): void => {
    if (CAPTIONED.has(node.type ?? '')) for (const k of CAPTION_TYPOGRAPHY) delete node[k];
    for (const child of node.children ?? []) visit(child as CaptionNode);
  };
  for (const node of copy.nodes) visit(node as unknown as CaptionNode);
  return copy;
};

/**
 * Fields the plugin sends whatever format the server records — so a baseline in a format older than
 * `since` lacks them unless it was captured through a newer plugin, which `has` tells. Against one
 * that lacks them, a fresh capture is cut with `without` before the compare.
 */
const PLUGIN_FIELDS: readonly {
  since: number;
  has: (c: GetDesignContextResult) => boolean;
  without: Cut;
}[] = [
  { since: 12, has: hasDepth, without: withoutDepth },
  { since: 13, has: hasFigJamFields, without: withoutFigJamFields },
  { since: 14, has: hasOwnSizing, without: withoutOwnSizing },
  { since: 15, has: hasCaptionTypography, without: withoutCaptionTypography },
];

/**
 * Older formats still diffed: each holds everything the current one does but a field it predates,
 * so a fresh capture is cut back to that shape before the compare. Re-baselining one instead would
 * overwrite the user's baseline and lose every change made since it was taken. Every one of them
 * predates the plugin-sent fields of PLUGIN_FIELDS, whose cuts are applied apart (cutFor).
 */
const READABLE_OLDER_FORMATS: Readonly<Record<number, Cut>> = {
  9: context => withoutGridStyleIds(withLegacyStyleIds(context)),
  10: withLegacyStyleIds,
  11: context => context,
  12: context => context,
  13: context => context,
  14: context => context,
};

/**
 * The cut that turns a fresh capture into the shape this baseline was saved in, if it needs one.
 * The plugin, not the server, decides whether the PLUGIN_FIELDS are sent, so an older-format
 * baseline captured through a newer plugin holds them: then they are diffed like any other field.
 */
const cutFor = (baseline: SnapshotFile): Cut | undefined => {
  const older = READABLE_OLDER_FORMATS[baseline.figwrightSnapshot];
  if (older === undefined) {
    // A current-format baseline captured through an older plugin holds the cut style ids too.
    return hasCutStyleIds(baseline.context) ? withLegacyStyleIds : undefined;
  }
  const cuts = PLUGIN_FIELDS.filter(
    field => field.since > baseline.figwrightSnapshot && !field.has(baseline.context),
  );
  return context => older(cuts.reduce((cut, field) => field.without(cut), context));
};
const SNAPSHOT_SUBDIR = join('.figwright', 'snapshots');

const inputSchema = z.object({
  nodeId: z
    .string()
    .describe('Node to snapshot / diff (a pasted Figma URL also works); omit to use the selection')
    .optional(),
  rootDir: z.string().describe('Project root; defaults to the server cwd').optional(),
  update: z
    .boolean()
    .describe('After diffing, overwrite the baseline with the current design (accept the changes)')
    .optional(),
});

export const designDiffTool: ToolSpec = {
  name: DESIGN_DIFF_TOOL_NAME,
  description:
    'Diff a Figma node against a saved baseline of itself, so after a design changes you edit only ' +
    'the affected code instead of regenerating. First call on a node saves a baseline (its ' +
    'get_design_context, full detail) under .figwright/snapshots/ and returns status ' +
    "'baseline-created'; a later call returns status 'diff' with the per-node, per-property changes " +
    '(added / removed / changed nodes; fills, layout/padding, text, token bindings — resolved to ' +
    "readable values, not opaque ids) or 'no-changes'. Pass update:true to accept the current design " +
    'as the new baseline (re-snapshot). nodeId defaults to the selection; rootDir defaults to the ' +
    'server cwd. The baseline is a plain file the tool writes under the project — committing it (so ' +
    'teammates share the baseline) or gitignoring it is your call; the tool never changes git. It ' +
    'never mutates Figma. Scope by a component / section nodeId, the same unit codegen works on.',
  inputSchema,
  kind: 'local',
  // No sandbox handler of its own; its plugin arguments are recorded under the tool it reuses.
  serverOnlyArgs: null,
};

export type ToolDispatcher = (toolName: string, args: unknown) => Promise<unknown>;

/**
 * The on-disk snapshot: a format tag + provenance + the raw get_design_context result
 * (re-diffable).
 */
interface SnapshotFile {
  figwrightSnapshot: number;
  nodeId: string;
  capturedAt: string;
  context: GetDesignContextResult;
}

export interface DesignDiffResult {
  status: 'baseline-created' | 'diff' | 'no-changes';
  /** The node id the baseline is keyed by (the requested nodeId, or the resolved root). */
  nodeId: string;
  /** Repo-relative path of the baseline file. */
  snapshotPath: string;
  /** When the compared-against baseline was captured (absent on baseline-created). */
  baselineCapturedAt?: string;
  summary?: { added: number; removed: number; changed: number };
  changes?: DesignDiffChanges;
  /** True when update:true rewrote the baseline to the current design. */
  baselineUpdated?: boolean;
  note?: string;
}

const sanitize = (id: string): string => id.replace(/[^a-zA-Z0-9._-]/g, '-');

/**
 * Root-identity sanity check: warn (don't refuse) when the baseline root looks like a different
 * node.
 */
const identityNote = (
  baseline: GetDesignContextResult,
  current: GetDesignContextResult,
): string | undefined => {
  const b = baseline.nodes[0];
  const c = current.nodes[0];
  if (b === undefined || c === undefined) return undefined;
  if (b.name === c.name && b.type === c.type) return undefined;
  return (
    `baseline root was "${b.name}" [${b.type}] but the current root is "${c.name}" [${c.type}] — ` +
    'a different node or a renamed root. If this is intentional, re-baseline with update:true.'
  );
};

const writeSnapshot = async (
  absPath: string,
  nodeId: string,
  context: GetDesignContextResult,
): Promise<SnapshotFile> => {
  await mkdir(dirname(absPath), { recursive: true });
  const snap: SnapshotFile = {
    figwrightSnapshot: SNAPSHOT_FORMAT_VERSION,
    nodeId,
    capturedAt: new Date().toISOString(),
    context,
  };
  await writeFile(absPath, JSON.stringify(snap, null, 2), 'utf8');
  return snap;
};

/** Read + validate a baseline; returns null when absent, unreadable, unparseable, or a stale format. */
const readSnapshot = async (absPath: string): Promise<SnapshotFile | null> => {
  let raw: string;
  try {
    raw = await readFile(absPath, 'utf8');
  } catch {
    return null; // ENOENT (no baseline) or unreadable — treat as "no baseline".
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SnapshotFile>;
    if (
      (parsed.figwrightSnapshot !== SNAPSHOT_FORMAT_VERSION &&
        !Object.hasOwn(READABLE_OLDER_FORMATS, parsed.figwrightSnapshot ?? '')) ||
      typeof parsed.context !== 'object' ||
      parsed.context === null
    ) {
      return null; // Stale format or corrupt → re-baseline rather than mis-diff.
    }
    return parsed as SnapshotFile;
  } catch {
    return null;
  }
};

/**
 * Snapshot-or-diff a node's design. Fetches the current get_design_context once (the only plugin
 * round-trip — reading the baseline and computing the diff are local + synchronous), then either
 * writes the first baseline or diffs against the saved one. Pure diff logic lives in
 * diff/design-diff.
 */
export const handleDesignDiff = async (
  dispatch: ToolDispatcher,
  rawArgs: unknown,
): Promise<DesignDiffResult> => {
  const args = inputSchema.parse(rawArgs);
  const rootDir = args.rootDir ?? process.cwd();

  const current = (await dispatch(GET_DESIGN_CONTEXT_TOOL_NAME, {
    ...(args.nodeId === undefined ? {} : { nodeId: args.nodeId }),
    detail: 'full',
    dedupeComponents: true,
  })) as GetDesignContextResult;

  // Key the baseline by the requested nodeId, or the resolved root when the selection was used.
  const key = args.nodeId ?? current.nodes[0]?.id;
  if (key === undefined) {
    throw new Error('design_diff: no node to diff (empty selection and no nodeId)');
  }
  const relPath = join(SNAPSHOT_SUBDIR, `${sanitize(key)}.json`);
  const absPath = join(rootDir, relPath);
  const multiRootNote =
    args.nodeId === undefined && current.nodes.length > 1
      ? `selection has ${current.nodes.length} root nodes; the baseline is keyed by the first ("${current.nodes[0]?.name}"). Pass an explicit nodeId for a stable per-node baseline.`
      : undefined;

  const existing = await readSnapshot(absPath);

  if (existing === null) {
    await writeSnapshot(absPath, key, current);
    return {
      status: 'baseline-created',
      nodeId: key,
      snapshotPath: relPath,
      ...(multiRootNote === undefined ? {} : { note: multiRootNote }),
    };
  }

  const asRecorded = cutFor(existing);
  const changes = diffDesignContext(
    existing.context,
    asRecorded === undefined ? current : asRecorded(current),
  );
  const summary = {
    added: changes.added.length,
    removed: changes.removed.length,
    changed: changes.changed.length,
  };
  const hasChanges = summary.added + summary.removed + summary.changed > 0;

  if (args.update === true) await writeSnapshot(absPath, key, current);

  const notes = [identityNote(existing.context, current), multiRootNote].filter(
    (n): n is string => n !== undefined,
  );

  return {
    status: hasChanges ? 'diff' : 'no-changes',
    nodeId: key,
    snapshotPath: relPath,
    baselineCapturedAt: existing.capturedAt,
    summary,
    changes,
    ...(args.update === true ? { baselineUpdated: true } : {}),
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
  };
};
