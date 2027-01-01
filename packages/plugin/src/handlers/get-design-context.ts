import {
  computeMetrics,
  dedupeStyles,
  DESIGN_CONTEXT_BAIL_NODES,
  type DesignContextNode,
  type DesignContextSection,
  DETAIL_LEVELS,
  type DetailLevel,
  type GetDesignContextResult,
  MIXED,
  type MotionSummary,
  planRootFrom,
  type ResolvedToken,
  type SerializedPaint,
  simplifyPaint,
} from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';
import { createNameLoss, type NameLoss, namesLostHint, noteNameLoss } from '../names-lost.js';
import { inheritRepeat, serializeCodeSyntax, serializeFlatSync } from '../serializer.js';
import { displayP3Marker } from './color-profile.js';

const isSceneNode = (node: BaseNode): node is SceneNode =>
  node.type !== 'DOCUMENT' && node.type !== 'PAGE';

const isDetailLevel = (value: unknown): value is DetailLevel =>
  typeof value === 'string' && (DETAIL_LEVELS as readonly string[]).includes(value);

/**
 * Project a node down to the fields a given detail level exposes. Detail-gated on purpose:
 * get_design_context is the hot read path and defaults to `compact`, so minimal/compact read their
 * few values straight off the node and skip the full serializeFlatSync — which maps every
 * paint/effect and calls getStyledTextSegments on mixed TEXT, work that compact/minimal then
 * discard. serializeNode is a pure passthrough for id/name/type/visible/x/y/w/h and
 * enrichWithMixins never touches those, so the direct reads match projecting the serialized form.
 * The full branch is one serializeFlatSync, every field from flat — so no detail level does more
 * work than it used to. Across all branches, no-op defaults (visible=true / rotation=0 / opacity=1)
 * are omitted.
 *
 * Exported for the projection-coverage guard test: the full branch below is a hand-copied field
 * list, historically this codebase's most recurring bug (serializer emits a dimension, this
 * projection silently drops it). The guard diffs these fields against SerializedNodeSchema so a new
 * serializer dimension fails a test instead of silently missing from codegen grounding.
 */
export const project = (node: SceneNode, detail: DetailLevel): DesignContextNode => {
  if (detail === 'minimal') return { id: node.id, name: node.name, type: node.type };
  if (detail === 'compact') {
    const out: DesignContextNode = {
      id: node.id,
      name: node.name,
      type: node.type,
      x: node.x,
      y: node.y,
      width: node.width,
      height: node.height,
    };
    // Omit the no-op default (visible defaults to true); only a hidden node is worth a field.
    if (node.visible === false) out.visible = false;
    return out;
  }

  // full — unchanged from the original projection: serializeFlatSync once, every field from flat.
  const flat = serializeFlatSync(node);
  const out: DesignContextNode = { id: flat.id, name: flat.name, type: flat.type };
  // No-op defaults are omitted (consistent with every other field here): absent visible = true,
  // absent rotation = 0, absent opacity = 1, absent cornerRadius = 0 (unrounded). Strict equality so
  // a 0.0001-rad rotation or a 0.99 opacity still surfaces; `mixed` corners (the MIXED symbol) are
  // never 0 so they stay. The generated code is identical; the payload is just smaller. cornerRadius=0
  // is the highest-volume of these — it sits on every frame/shape — so omitting it matters most.
  if (flat.visible === false) out.visible = false;
  out.x = flat.x;
  out.y = flat.y;
  out.width = flat.width;
  out.height = flat.height;

  if (flat.rotation !== undefined && flat.rotation !== 0) out.rotation = flat.rotation;
  if (flat.flipped === true) out.flipped = true;
  if (flat.cssTransform !== undefined) out.cssTransform = flat.cssTransform;
  if (flat.boundingBox !== undefined) out.boundingBox = flat.boundingBox;
  if (flat.transform3d !== undefined) out.transform3d = flat.transform3d;
  if (flat.transformOrigin !== undefined) out.transformOrigin = flat.transformOrigin;
  if (flat.cssTransform3d !== undefined) out.cssTransform3d = flat.cssTransform3d;
  if (flat.scene3d !== undefined) out.scene3d = flat.scene3d;
  if (flat.connectorStart !== undefined) out.connectorStart = flat.connectorStart;
  if (flat.connectorEnd !== undefined) out.connectorEnd = flat.connectorEnd;
  if (flat.connectorLineType !== undefined) out.connectorLineType = flat.connectorLineType;
  if (flat.isWideWidth !== undefined) out.isWideWidth = flat.isWideWidth;
  if (flat.authorVisible !== undefined) out.authorVisible = flat.authorVisible;
  if (flat.connectorStartStrokeCap !== undefined) {
    out.connectorStartStrokeCap = flat.connectorStartStrokeCap;
  }
  if (flat.connectorEndStrokeCap !== undefined)
    out.connectorEndStrokeCap = flat.connectorEndStrokeCap;
  if (flat.opacity !== undefined && flat.opacity !== 1) out.opacity = flat.opacity;
  if (flat.cornerRadius !== undefined && flat.cornerRadius !== 0)
    out.cornerRadius = flat.cornerRadius;
  if (flat.cornerRadii !== undefined) out.cornerRadii = flat.cornerRadii;
  if (flat.cornerSmoothing !== undefined && flat.cornerSmoothing !== 0)
    out.cornerSmoothing = flat.cornerSmoothing;
  if (flat.blendMode !== undefined) out.blendMode = flat.blendMode;
  if (flat.isMask !== undefined) out.isMask = flat.isMask;
  if (flat.maskType !== undefined) out.maskType = flat.maskType;
  if (flat.arcData !== undefined) out.arcData = flat.arcData;
  if (flat.fills !== undefined) out.fills = flat.fills;
  if (flat.strokes !== undefined) out.strokes = flat.strokes;
  if (flat.strokeWeight !== undefined) out.strokeWeight = flat.strokeWeight;
  if (flat.strokeWeights !== undefined) out.strokeWeights = flat.strokeWeights;
  if (flat.strokeAlign !== undefined) out.strokeAlign = flat.strokeAlign;
  if (flat.dashPattern !== undefined) out.dashPattern = flat.dashPattern;
  if (flat.strokeCap !== undefined) out.strokeCap = flat.strokeCap;
  if (flat.strokeJoin !== undefined) out.strokeJoin = flat.strokeJoin;
  // Figma Draw strokes CSS cannot draw, and the box they actually paint into.
  if (flat.complexStrokeProperties !== undefined) {
    out.complexStrokeProperties = flat.complexStrokeProperties;
  }
  if (flat.variableWidthStrokeProperties !== undefined) {
    out.variableWidthStrokeProperties = flat.variableWidthStrokeProperties;
  }
  if (flat.renderBounds !== undefined) out.renderBounds = flat.renderBounds;
  if (flat.effects !== undefined) out.effects = flat.effects;
  // Auto-layout / positioning — surfaced here (not just get_node) so codegen reads exact padding /
  // gap / justify / align / grid placement instead of inferring them from x/y/w/h geometry.
  if (flat.layout !== undefined) out.layout = flat.layout;
  if (flat.layoutSizingHorizontal !== undefined) {
    out.layoutSizingHorizontal = flat.layoutSizingHorizontal;
  }
  if (flat.layoutSizingVertical !== undefined) out.layoutSizingVertical = flat.layoutSizingVertical;
  if (flat.layoutGrow !== undefined) out.layoutGrow = flat.layoutGrow;
  if (flat.layoutAlign !== undefined) out.layoutAlign = flat.layoutAlign;
  if (flat.layoutPositioning !== undefined) out.layoutPositioning = flat.layoutPositioning;
  // Min/max size bounds — explicit responsive constraints (→ min-w / max-w / min-h / max-h).
  if (flat.minWidth !== undefined) out.minWidth = flat.minWidth;
  if (flat.maxWidth !== undefined) out.maxWidth = flat.maxWidth;
  if (flat.minHeight !== undefined) out.minHeight = flat.minHeight;
  if (flat.maxHeight !== undefined) out.maxHeight = flat.maxHeight;
  if (flat.gridChild !== undefined) out.gridChild = flat.gridChild;
  if (flat.constraints !== undefined) out.constraints = flat.constraints;
  if (flat.clipsContent !== undefined) out.clipsContent = flat.clipsContent;
  // A frame's own layout grids (the explicit responsive column system) + scroll overflow — ground
  // truth for breakpoints that codegen otherwise infers from geometry.
  // Without their colour: it is how the editor draws the overlay, nothing the code renders, and
  // design_diff compares these snapshots — so they read exactly as they did before it was read.
  if (flat.layoutGrids !== undefined) {
    out.layoutGrids = flat.layoutGrids.map(({ color: _color, ...grid }) => grid);
  }
  if (flat.overflowDirection !== undefined) out.overflowDirection = flat.overflowDirection;
  if (flat.numberOfFixedChildren !== undefined) {
    out.numberOfFixedChildren = flat.numberOfFixedChildren;
  }
  if (flat.targetAspectRatio !== undefined) out.targetAspectRatio = flat.targetAspectRatio;
  // Dev Mode annotations: the designer's notes written FOR the developer — ground truth that
  // outranks inference, embedded so grounding carries them without a second tool call.
  if (flat.annotations !== undefined) out.annotations = flat.annotations;
  if (flat.characters !== undefined) out.characters = flat.characters;
  if (flat.fontSize !== undefined) out.fontSize = flat.fontSize;
  if (flat.fontName !== undefined) out.fontName = flat.fontName;
  // Typography the serializer already computes but get_design_context used to drop — without these
  // codegen eyeballs casing / leading / tracking / underlines / alignment / clamping off the raster.
  // Surfaced only when it differs from the no-op default, so a plain left-aligned body paragraph
  // stays clean and only the meaningful values show (a centered UPPERCASE tracked heading, an
  // underlined link, a 2-line clamp). `mixed` (per-segment styling) is always meaningful → kept.
  // Style-level ones (lineHeight/letterSpacing/textCase/textDecoration) fold into the textStyle
  // bundle in dedupeStyles; align/truncation stay inline (they vary per instance, not per style).
  const lh = flat.lineHeight;
  if (lh !== undefined && (lh === MIXED || lh.unit !== 'AUTO')) out.lineHeight = lh;
  const ls = flat.letterSpacing;
  if (ls !== undefined && (ls === MIXED || ls.value !== 0)) out.letterSpacing = ls;
  if (flat.textCase !== undefined && flat.textCase !== 'ORIGINAL') out.textCase = flat.textCase;
  if (flat.textDecoration !== undefined && flat.textDecoration !== 'NONE') {
    out.textDecoration = flat.textDecoration;
  }
  if (flat.textAlignHorizontal !== undefined && flat.textAlignHorizontal !== 'LEFT') {
    out.textAlignHorizontal = flat.textAlignHorizontal;
  }
  if (flat.textAlignVertical !== undefined && flat.textAlignVertical !== 'TOP') {
    out.textAlignVertical = flat.textAlignVertical;
  }
  if (flat.textTruncation !== undefined && flat.textTruncation !== 'DISABLED') {
    out.textTruncation = flat.textTruncation;
  }
  if (typeof flat.maxLines === 'number') out.maxLines = flat.maxLines;
  // Paragraph structure + box sizing the serializer computes but this view used to drop (same miss
  // class as the typography above). paragraphSpacing/Indent are style-level → dedupeStyles folds
  // them into the textStyle bundle; textAutoResize is per-node behaviour → stays inline. Each is
  // omitted at its no-op default (0 / WIDTH_AND_HEIGHT hug) so plain text stays clean.
  if (typeof flat.paragraphSpacing === 'number' && flat.paragraphSpacing !== 0) {
    out.paragraphSpacing = flat.paragraphSpacing;
  }
  if (typeof flat.paragraphIndent === 'number' && flat.paragraphIndent !== 0) {
    out.paragraphIndent = flat.paragraphIndent;
  }
  // Wrap balancing — style-level like the paragraph fields, omitted at the AUTO default so only a
  // deliberately balanced heading / pretty-wrapped paragraph shows. Figma's three values are CSS
  // `text-wrap`'s, so this reaches codegen as a value to emit, not one to infer.
  if (typeof flat.textWrapStyle === 'string' && flat.textWrapStyle !== 'AUTO') {
    out.textWrapStyle = flat.textWrapStyle;
  }
  if (flat.textAutoResize !== undefined && flat.textAutoResize !== 'WIDTH_AND_HEIGHT') {
    out.textAutoResize = flat.textAutoResize;
  }
  // A node-level hyperlink (whole text is one link → <a href>); partial links ride in segments below.
  if (flat.hyperlink !== undefined) out.hyperlink = flat.hyperlink;
  // Per-run styling of a mixed TEXT node — serializeFlatSync already computed this (only set when the
  // node is genuinely mixed, carries a partial link, or is a list), get_design_context just used to
  // drop it. Carry it so inline bold / links / list items survive instead of collapsing to a single
  // `mixed` marker. fills are simplified to hex like every other paint in this view; the structural
  // per-run fields (hyperlink / listOptions / indentation) and leading/tracking pass through as-is.
  if (flat.segments !== undefined) {
    out.segments = flat.segments.map(s => {
      const seg: NonNullable<DesignContextNode['segments']>[number] = {
        characters: s.characters,
        start: s.start,
        end: s.end,
        fontName: s.fontName,
        fontSize: s.fontSize,
        fills: s.fills.map(simplifyPaint),
        textDecoration: s.textDecoration,
        textCase: s.textCase,
      };
      if (s.lineHeight !== undefined) seg.lineHeight = s.lineHeight;
      if (s.letterSpacing !== undefined) seg.letterSpacing = s.letterSpacing;
      if (s.hyperlink !== undefined) seg.hyperlink = s.hyperlink;
      if (s.listOptions !== undefined) seg.listOptions = s.listOptions;
      if (s.indentation !== undefined) seg.indentation = s.indentation;
      if (s.textWrapStyle !== undefined) seg.textWrapStyle = s.textWrapStyle;
      // Per-run token bindings — same shape as a node's own, so collectRefs / resolveTokens resolve
      // them to names alongside the node-level ones.
      if (s.styleIds !== undefined) seg.styleIds = s.styleIds;
      if (s.boundVariables !== undefined) seg.boundVariables = s.boundVariables;
      return seg;
    });
  }
  // Figma Draw: where text on a path starts, and how a repeat group repeats its content.
  if (flat.textPathStartData !== undefined) out.textPathStartData = flat.textPathStartData;
  if (flat.transformModifiers !== undefined) out.transformModifiers = flat.transformModifiers;
  if (flat.repeatTransforms !== undefined) out.repeatTransforms = flat.repeatTransforms;
  // Grounding fields (M3 P1): surface what serializeFlatSync already captured but
  // get_design_context used to drop. id→token-name resolution lands in P2 (top-level maps below);
  // globalVars dedup in P3.
  // Style ids exactly as Figma gives them — a local one ends in a comma ("S:abc,"). That is the only
  // form getStyleByIdAsync finds (measured: without the comma it answers null), so it is what the
  // `styles` map is keyed by, and what get_styles and the style write tools take.
  if (flat.styleIds !== undefined) out.styleIds = flat.styleIds;
  if (flat.boundVariables !== undefined) out.boundVariables = flat.boundVariables;
  // Ids for now (collection id → mode id); resolveVariableModes names them once the tree is built,
  // and adds to each root the modes it inherits from outside the read.
  if (flat.explicitVariableModes !== undefined) out.variableModes = flat.explicitVariableModes;
  if (flat.componentProperties !== undefined) out.componentProperties = flat.componentProperties;
  if (flat.componentSetError !== undefined) out.componentSetError = flat.componentSetError;
  if (flat.componentPropertyReferences !== undefined)
    out.componentPropertyReferences = flat.componentPropertyReferences;
  return out;
};

/** Gather every variable id (boundVariables) and shared-style id (styleIds) referenced in a tree. */
const collectRefs = (
  nodes: readonly DesignContextNode[],
): { varIds: Set<string>; styleIds: Set<string> } => {
  const varIds = new Set<string>();
  const styleIds = new Set<string>();
  // A node and a mixed-TEXT run carry the same binding shape; collect from either.
  const collectFrom = (bearer: {
    boundVariables?: Readonly<Record<string, readonly string[]>>;
    styleIds?: unknown;
  }): void => {
    if (bearer.boundVariables) {
      for (const ids of Object.values(bearer.boundVariables)) for (const id of ids) varIds.add(id);
    }
    if (bearer.styleIds) {
      for (const id of Object.values(bearer.styleIds as Record<string, string>)) {
        if (id !== '') styleIds.add(id);
      }
    }
  };
  const visit = (n: DesignContextNode): void => {
    collectFrom(n);
    // Per-run token bindings on a mixed TEXT node resolve alongside the node-level ones.
    if (n.segments) for (const seg of n.segments) collectFrom(seg);
    if (n.children) for (const c of n.children) visit(c);
  };
  for (const n of nodes) visit(n);
  return { varIds, styleIds };
};

const NAMES_LOST_HINT = namesLostHint('variable, style or variable-mode');

/**
 * Resolve referenced variable + style ids to names (deduped, top-level). Handles both local and
 * library/published refs via the per-id async lookups. Unresolvable refs (e.g. a library variable
 * not subscribed in this file) are silently skipped — the node's inline value stays the fallback.
 */
const resolveTokens = async (
  figmaCtx: typeof figma,
  nodes: readonly DesignContextNode[],
  loss: NameLoss,
): Promise<Pick<GetDesignContextResult, 'variables' | 'styles'>> => {
  const { varIds, styleIds } = collectRefs(nodes);
  const out: Pick<GetDesignContextResult, 'variables' | 'styles'> = {};

  const getVar = figmaCtx.variables?.getVariableByIdAsync;
  if (varIds.size > 0 && typeof getVar === 'function') {
    const variables: Record<string, ResolvedToken> = {};
    await Promise.all(
      [...varIds].map(async id => {
        try {
          const v = await getVar.call(figmaCtx.variables, id);
          if (v !== null) {
            const token: ResolvedToken = { name: v.name, type: v.resolvedType };
            // Designer-declared code-side name (e.g. WEB → `--color-primary`) — carried when
            // declared so the consumer can skip the heuristic name join.
            const codeSyntax = serializeCodeSyntax((v as { codeSyntax?: unknown }).codeSyntax);
            if (codeSyntax !== undefined) token.codeSyntax = codeSyntax;
            variables[id] = token;
          }
        } catch (error) {
          noteNameLoss(loss, error);
          /* unresolved ref — skip, inline value remains the fallback */
        }
      }),
    );
    if (Object.keys(variables).length > 0) out.variables = variables;
  }

  const getStyle = figmaCtx.getStyleByIdAsync;
  if (styleIds.size > 0 && typeof getStyle === 'function') {
    const styles: Record<string, ResolvedToken> = {};
    await Promise.all(
      [...styleIds].map(async id => {
        try {
          const s = await getStyle.call(figmaCtx, id);
          if (s !== null) styles[id] = { name: s.name, type: s.type };
        } catch (error) {
          noteNameLoss(loss, error);
          /* unresolved ref — skip */
        }
      }),
    );
    if (Object.keys(styles).length > 0) out.styles = styles;
  }

  return out;
};

/**
 * Name every node's variable modes (collection name → mode name), and give each root the modes it
 * renders in from outside the read.
 *
 * A mode is inherited: a frame switched to Dark makes its whole subtree dark, and so does a Dark
 * page. Below a root, the tree carries each setting where it was made; a root would carry only its
 * own, so a read that starts inside a Dark frame — or on a Dark page — would show no mode at all
 * and look exactly like the light variant (the token names are identical). So a root takes every
 * mode in effect on it that is not its collection's default, plus anything set on it explicitly (an
 * explicit default inside a Dark ancestor is a real switch back).
 *
 * A mode set on a node in the read whose collection the plugin cannot read keeps its ids rather
 * than vanish; one inherited from such a collection is left out, since its default is unknown.
 */
const resolveVariableModes = async (
  figmaCtx: typeof figma,
  roots: readonly SceneNode[],
  nodes: DesignContextNode[],
  loss: NameLoss,
): Promise<void> => {
  const getCollection = figmaCtx.variables?.getVariableCollectionByIdAsync;
  const collections = new Map<string, VariableCollection | null>();
  const load = async (id: string): Promise<VariableCollection | null> => {
    if (!collections.has(id)) {
      let collection: VariableCollection | null = null;
      try {
        collection =
          typeof getCollection === 'function'
            ? await getCollection.call(figmaCtx.variables, id)
            : null;
      } catch (error) {
        noteNameLoss(loss, error);
        /* unreadable — the ids stand in for the names */
      }
      collections.set(id, collection);
    }
    return collections.get(id) ?? null;
  };
  // Figma keeps a node's explicit mode after that mode is deleted from its collection (seen live),
  // and renders the node as if it were not set. Such a mode is not what the node shows; only a
  // readable collection can tell, so an unreadable one's ids still stand.
  const stale = (collectionId: string, modeId: string): boolean => {
    const collection = collections.get(collectionId);
    return collection != null && !collection.modes.some(m => m.modeId === modeId);
  };

  // Roots first: what each one inherits, merged under what it sets itself.
  for (let i = 0; i < roots.length; i += 1) {
    const resolved = (roots[i] as { resolvedVariableModes?: unknown }).resolvedVariableModes;
    if (typeof resolved !== 'object' || resolved === null) continue;
    const own: Record<string, string> = {};
    for (const [collectionId, modeId] of Object.entries(nodes[i]!.variableModes ?? {})) {
      // eslint-disable-next-line no-await-in-loop -- cached per collection, few per read
      await load(collectionId);
      if (!stale(collectionId, modeId)) own[collectionId] = modeId;
    }
    const effective: Record<string, string> = {};
    for (const [collectionId, modeId] of Object.entries(resolved)) {
      if (typeof modeId !== 'string' || collectionId in own) continue;
      // eslint-disable-next-line no-await-in-loop -- cached per collection, few per read
      const collection = await load(collectionId);
      // Only a mode known not to be the default is worth saying; an unreadable collection's default
      // is unknown, so its ids would be a guess on every root.
      // (A deleted mode reported here is dropped with the rest when the modes are named below.)
      if (collection === null || modeId === collection.defaultModeId) continue;
      effective[collectionId] = modeId;
    }
    const modes = { ...effective, ...own };
    if (Object.keys(modes).length > 0) nodes[i]!.variableModes = modes;
    else delete nodes[i]!.variableModes;
  }

  // Nodes, and the override entries of deduped instances, that carry modes still keyed by id.
  const carriers: { variableModes?: Readonly<Record<string, string>> }[] = [];
  const overrideEntries = new Set<object>();
  const visit = (n: DesignContextNode): void => {
    if (n.variableModes !== undefined) carriers.push(n);
    for (const o of n.propertyOverrides ?? []) {
      if (o.variableModes === undefined) continue;
      carriers.push(o);
      overrideEntries.add(o);
    }
    if (n.children) for (const c of n.children) visit(c);
  };
  for (const n of nodes) visit(n);
  if (carriers.length === 0) return;

  const ids = new Set(carriers.flatMap(n => Object.keys(n.variableModes!)));
  await Promise.all([...ids].map(load));
  // Two collections can share a name (a local `color` and a library's); qualify those with the id.
  const byName = new Map<string, number>();
  for (const id of ids) {
    const name = collections.get(id)?.name;
    if (name !== undefined) byName.set(name, (byName.get(name) ?? 0) + 1);
  }
  const keyOf = (id: string): string => {
    const name = collections.get(id)?.name;
    if (name === undefined) return id;
    return (byName.get(name) ?? 0) > 1 ? `${name} (${id})` : name;
  };
  const modeName = (collectionId: string, modeId: string): string =>
    collections.get(collectionId)?.modes.find(m => m.modeId === modeId)?.name ?? modeId;
  for (const n of carriers) {
    const named: Record<string, string> = {};
    for (const [collectionId, modeId] of Object.entries(n.variableModes!)) {
      if (!stale(collectionId, modeId)) named[keyOf(collectionId)] = modeName(collectionId, modeId);
    }
    // A node left with no live mode says nothing; an override entry keeps `{}` — "inherits".
    if (Object.keys(named).length === 0 && !overrideEntries.has(n)) delete n.variableModes;
    else n.variableModes = named;
  }
};

/** Width buckets mirror responsive.md: ~≥1280 desktop · 600–1280 tablet · <600 mobile. */
const widthBucket = (w: number): string => (w >= 1280 ? 'desktop' : w >= 600 ? 'tablet' : 'mobile');

/**
 * When the selection holds several top-level FRAMEs whose widths fall in _different_ buckets it's a
 * breakpoint set — the exact shape that tempts a caller to size one breakpoint by eye off another
 * (the failure mode behind "mixed desktop+mobile codegen is inaccurate"). Return the don't-merge
 * rule so even a caller that skipped the figma-codegen skill (or used the grounding-free `compact`
 * default) still gets it. Same-bucket siblings get nothing — two 375 frames are a screen + its menu
 * state, two desktop frames are two screens; neither is a breakpoint diff to ground separately.
 *
 * Screen-count aware: more frames than buckets means at least one bucket holds >1 frame, i.e.
 * several screens each with their own breakpoints are selected (A-desktop/A-mobile + B-desktop/
 * B-mobile). Then the extra risk is mis-pairing across screens, so the hint leads with the pairing
 * rule before the per-frame grounding rule.
 */
const breakpointHint = (roots: readonly SceneNode[]): string | undefined => {
  const frames = roots.filter((r): r is FrameNode => r.type === 'FRAME');
  if (frames.length < 2) return undefined;
  const buckets = new Set(frames.map(f => widthBucket(f.width)));
  if (buckets.size < 2) return undefined;

  // Distinct widths, widest first — avoids "1440 / 375 / 1440 / 375" when several screens share buckets.
  const widths = [...new Set(frames.map(f => Math.round(f.width)))]
    .toSorted((a, b) => b - a)
    .join(' / ');
  const multipleScreens = frames.length > buckets.size;
  const acrossScreens = multipleScreens ? ' or screens' : '';
  const action =
    `get_design_context on EACH frame by its own nodeId and take every size (font, line-height, ` +
    `padding, gap) from that frame's own data — never carry sizes across breakpoints${acrossScreens}, ` +
    `never pick one as canonical and scale the others by eye, and never read sizes off the screenshot ` +
    `raster. The output stays responsive: emit these as mobile-first breakpoint variants (e.g. ` +
    `px-4 lg:px-20), keep the container fluid (w-full / max-w), and never hardcode a frame's own ` +
    `width — no w-[375px] root and no fixed-width mobile menu (a full-bleed menu is fixed inset-0 w-full).`;
  const lead =
    `Selection holds ${frames.length} top-level frames spanning widths ${widths}px — these are ` +
    `breakpoints, not one combined screen. `;
  return multipleScreens
    ? lead +
        `More than one screen is present: first pair each screen to its own breakpoint frames (by ` +
        `normalized name / matching content), then run ${action}`
    : lead + `Run ${action}`;
};

interface BuildCtx {
  detail: DetailLevel;
  dedupe: boolean;
  seen: Set<string>;
  /**
   * A main component's 3D state, read once per component per call; null in a Figma without 3D,
   * where there is nothing to compare.
   */
  depthShape: (main: ComponentNode) => DepthShape | null;
  /**
   * Per main component, whether its first instance — the one expanded — came out with anything 3D
   * in it: settled once that instance is built (full detail only), null when its output cannot tell
   * (cut off by the depth limit).
   */
  firstDepth: Map<string, Promise<boolean | null>>;
  /** Whether a deduped instance's collapsed layers are in 3D: known from the dedupe decision. */
  dedupedDepth: WeakMap<DesignContextNode, boolean>;
  /** Node lookup, for what a node inside an instance keeps on its main component's node. */
  lookup: (id: string) => Promise<BaseNode | null>;
}

/**
 * The visible text a deduped instance actually renders — every visible TEXT descendant's
 * `characters` in DFS order. Text-only on purpose: the structure/style subtree stays collapsed
 * (that's the dedup win), but per-instance content (card titles, list items, form labels) survives
 * so codegen needn't re-expand the tree. Hidden nodes are skipped (whole subtree) since they don't
 * render; empty strings are dropped as noise.
 */
const collectTextOverrides = (instance: SceneNode): { name: string; characters: string }[] => {
  const out: { name: string; characters: string }[] = [];
  const visit = (n: SceneNode): void => {
    if (n.visible === false) return;
    // Text set along a path is per-instance copy too (a badge's wording overrides like a label's).
    if (n.type === 'TEXT' || n.type === 'TEXT_PATH') {
      const chars = (n as TextNode | TextPathNode).characters;
      if (chars !== '') out.push({ name: n.name, characters: chars });
      return;
    }
    if ('children' in n) {
      for (const c of (n as SceneNode & { children: readonly SceneNode[] }).children) visit(c);
    }
  };
  if ('children' in instance) {
    for (const c of (instance as SceneNode & { children: readonly SceneNode[] }).children) visit(c);
  }
  return out;
};

/** Visual (non-text) fields a deduped instance may override; text lives in textOverrides. */
export const VISUAL_OVERRIDE_FIELDS = [
  'fills',
  'strokes',
  'strokeWeight',
  'strokeAlign',
  'effects',
  'cornerRadius',
  'cornerRadii',
  'cornerSmoothing',
  'opacity',
  'blendMode',
] as const;

/**
 * The non-text overrides a deduped instance actually renders — the visual counterpart to
 * `collectTextOverrides`. Without it a deduped instance that recolours its title or hides an
 * optional element collapses to the main component's defaults (the "every card looks identical"
 * miss). Uses Figma's native `instance.overrides` to find exactly which nodes changed, then
 * projects each one's visual fields (paints simplified to hex like globalVars). `characters` / font
 * fields stay with textOverrides; visibility is carried since hiding an element is a common
 * override. Hidden state and each field are only emitted when present, so an instance with only
 * text changes yields nothing.
 */
const collectPropertyOverrides = (instance: InstanceNode): Record<string, unknown>[] => {
  // Which descendant nodes Figma reports a non-text visual override on (id → changed fields). We
  // read instance.overrides for the *what changed*, then walk the subtree (like collectTextOverrides)
  // for the actual values — no figma.getNodeById, so this stays sync and dependency-free.
  const overridden = new Map<string, readonly string[]>();
  // overrides is always present on a real InstanceNode; guard so a node lacking it (tests, an
  // unexpected node) is a no-op rather than a throw.
  const ovs =
    (instance as { overrides?: readonly { id: string; overriddenFields: readonly string[] }[] })
      .overrides ?? [];
  for (const ov of ovs) {
    if (ov.id === instance.id) continue; // instance-level (componentProperties), not a child's visual
    const fields = ov.overriddenFields as readonly string[];
    // `explicitVariableModes` is missing from the typings' NodeChangeProperty, but Figma reports it
    // for a layer switched to another mode inside the instance (seen live).
    if (
      fields.includes('visible') ||
      fields.includes('explicitVariableModes') ||
      fields.some(f => (VISUAL_OVERRIDE_FIELDS as readonly string[]).includes(f))
    ) {
      overridden.set(ov.id, fields);
    }
  }
  if (overridden.size === 0) return [];

  const out: Record<string, unknown>[] = [];
  const visit = (n: SceneNode): void => {
    if (overridden.has(n.id)) {
      const proj = project(n, 'full') as unknown as Record<string, unknown>;
      const entry: Record<string, unknown> = { name: n.name };
      if (n.visible === false) entry.visible = false;
      for (const f of VISUAL_OVERRIDE_FIELDS) {
        const v = proj[f];
        if (v === undefined) continue;
        entry[f] =
          f === 'fills' || f === 'strokes' ? (v as SerializedPaint[]).map(simplifyPaint) : v;
      }
      // A circular corner can override a smoothed main-component corner. project() omits the
      // default 0, so an override *to* 0 is added back here — or a deduped instance would inherit
      // the main's curve. Only when smoothing is what was overridden: every other entry stays as it
      // was, without a 0 that says nothing.
      if (
        entry.cornerSmoothing === undefined &&
        overridden.get(n.id)?.includes('cornerSmoothing') === true &&
        'cornerSmoothing' in n &&
        typeof n.cornerSmoothing === 'number'
      ) {
        entry.cornerSmoothing = n.cornerSmoothing;
      }
      // Ids here, named by resolveVariableModes with the rest. An override that clears a mode the
      // main component sets leaves none on the node: `{}` says so, where omitting it would read as
      // "same as the main component".
      if (overridden.get(n.id)?.includes('explicitVariableModes') === true) {
        entry.variableModes = proj.variableModes ?? {};
      }
      // Only a node that actually carries a visual override (beyond its name) is worth an entry.
      if (Object.keys(entry).length > 1) out.push(entry);
    }
    if ('children' in n) {
      for (const c of (n as SceneNode & { children: readonly SceneNode[] }).children) visit(c);
    }
  };
  if ('children' in instance) {
    for (const c of (instance as SceneNode & { children: readonly SceneNode[] }).children) visit(c);
  }
  return out;
};

/**
 * Compact Motion (beta) summary for a node that actually animates — applied preset names, the
 * animated field names, and the containing timeline's duration. Read straight off the Motion mixin
 * (sync); a node without the mixin, or a non-Figma editor where the read throws, yields undefined.
 * Only produced when the node carries its own animation, so plain layers stay clean. Surfaced by
 * buildNode (not project) at full detail — Motion is a Motion-API dimension, not a serializer one.
 */
export const motionSummary = (node: SceneNode): MotionSummary | undefined => {
  if (!('animationStyles' in node)) return undefined;
  const mn = node as SceneNode & MotionNodeMixin;
  let styles: string[];
  let props: string[];
  let duration: number | undefined;
  try {
    styles = mn.animationStyles.map(s => s.name);
    props = Object.keys(mn.animations);
    duration = mn.timelines.length > 0 ? mn.timelines[0]!.duration : undefined;
  } catch {
    return undefined; // Motion unavailable in this editor — stay silent
  }
  if (styles.length === 0 && props.length === 0) return undefined;
  const out: MotionSummary = {};
  if (styles.length > 0) out.animationStyles = styles;
  if (props.length > 0) out.animatedProperties = props;
  if (duration !== undefined) out.timelineDuration = duration;
  return out;
};

/** Frames, components and instances: the nodes that can hold a 3D scene. */
const SCENE_TYPES = new Set(['FRAME', 'COMPONENT', 'INSTANCE']);

/**
 * A layer's own 3D state as one comparable string — its transform, the origin it turns about and
 * its scene — or null for none. The origin is read only beside a transform (it draws nothing
 * without one), and the scene only on a type that can hold one, to keep the read count down.
 */
const depthOf = (node: SceneNode): string | null => {
  const t = (node as { transform3d?: Transform3d }).transform3d;
  const turned = t !== undefined && t.type !== 'NONE';
  const scene = SCENE_TYPES.has(node.type) ? (node as { scene3d?: unknown }).scene3d : undefined;
  if (!turned && (scene === undefined || scene === null)) return null;
  const origin = turned ? (node as { transformOrigin?: unknown }).transformOrigin : null;
  return JSON.stringify([turned ? t : null, origin, scene ?? null]);
};

/** A main component's layers' 3D state, in the shape of its tree: read once per component. */
interface DepthShape {
  depth: string | null;
  kids: readonly DepthShape[] | null;
  /** Whether this layer or any below it is in 3D. */
  any: boolean;
}

const depthShapeOf = (node: SceneNode): DepthShape => {
  const depth = depthOf(node);
  const kids = 'children' in node ? (node as ChildrenMixin).children.map(depthShapeOf) : null;
  return { depth, kids, any: depth !== null || (kids?.some(k => k.any) ?? false) };
};

/**
 * Whether an instance draws something of its own that its overrides do not list, so deduping it
 * would draw the main component's instead. Such an instance is expanded. One walk over its visible
 * layers looks for two such things:
 *
 * - A brush, wobble or width profile. A changed brush is not in an instance's overrides, and every
 *   custom brush reads the same ('CUSTOM') — measured on a published brush kit, where ten cards of
 *   one component, each with its own brush, collapsed into the first.
 * - A layer turned in 3D, or a 3D scene, unlike the main component's. Figma's `instance.overrides`
 *   lists none of these (measured: a sublayer's transform3d and transformOrigin overridden, and a
 *   nested scene, left `overrides` empty). The instance's own fields are projected on it anyway, so
 *   only its layers are compared, by position in the main component's tree (`main`); a branch whose
 *   shape differs (a swapped nested instance) is not compared. Pass null to skip the comparison.
 */
const drawsItsOwn = (root: SceneNode, main: DepthShape | null): boolean => {
  const stack: [SceneNode, DepthShape | null][] = [[root, null]];
  while (stack.length > 0) {
    const [node, shape] = stack.pop()!;
    if (node.visible === false) continue;
    const complex = (node as { complexStrokeProperties?: { type?: unknown } })
      .complexStrokeProperties;
    if (complex !== undefined && complex.type !== 'BASIC') return true;
    const width = (node as { variableWidthStrokeProperties?: { widthProfile?: unknown } | null })
      .variableWidthStrokeProperties;
    if (width != null && width.widthProfile !== 'UNIFORM') return true;
    if (shape !== null && depthOf(node) !== shape.depth) return true;
    if (!('children' in node)) continue;
    const children = (node as ChildrenMixin).children;
    // The root's layers line up with the main component's; below that, with the shape they sit in.
    const kids = node === root ? (main?.kids ?? null) : (shape?.kids ?? null);
    const aligned = kids !== null && kids.length === children.length ? kids : null;
    for (let i = 0; i < children.length; i++) stack.push([children[i]!, aligned?.[i] ?? null]);
  }
  return false;
};

/**
 * Whether a built subtree carries anything 3D, or null when its output cannot tell: a branch cut
 * off by the depth limit. A deduped instance's layers are not in it, but whether they are in 3D was
 * settled when it was deduped (`dedupedDepth`).
 */
const depthIn = (out: DesignContextNode, ctx: BuildCtx): boolean | null => {
  let unknown = false;
  const stack: DesignContextNode[] = [out];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.transform3d !== undefined || n.scene3d !== undefined) return true;
    if (n.truncated === true) unknown = true;
    if (n.deduped === true) {
      const collapsed = ctx.dedupedDepth.get(n);
      if (collapsed === true) return true;
      if (collapsed === undefined) unknown = true;
    }
    if (n.children !== undefined) stack.push(...n.children);
  }
  return unknown ? null : false;
};

/**
 * The main component's 3D shape to compare an instance's layers against, or null to skip that.
 * Reading a layer's transform3d costs about 14 µs, so neither tree is read unless 3D is in play:
 * the component's first instance (expanded, so its output is already in hand) came out with 3D in
 * it, or cannot tell, or the instance itself is turned or holds a scene. Measured on 60 components
 * of 37 layers each used twice, reading every main component regardless cost 4% of the read. What
 * that leaves deduped is an instance turned in 3D only on an inner layer, of a component whose
 * first instance has no 3D at all. Below full detail nothing 3D is reported: nothing to compare.
 */
const depthToCompare = async (
  out: DesignContextNode,
  ctx: BuildCtx,
  main: ComponentNode,
): Promise<{ shape: DepthShape | null; layersIn3d: boolean }> => {
  const skip = { shape: null, layersIn3d: false };
  if (ctx.detail !== 'full') return skip;
  const own = out.transform3d !== undefined || out.scene3d !== undefined;
  if (!own && (await ctx.firstDepth.get(main.id)) === false) return skip;
  const shape = ctx.depthShape(main);
  if (shape === null) return skip;
  // Deduped, the instance's layers match the main component's, so they are in 3D exactly when its.
  const layersIn3d = shape.kids?.some(k => k.any) ?? false;
  return { shape: layersIn3d || own ? shape : null, layersIn3d };
};

/** RemainingDepth: -1 = unlimited; otherwise levels of children still allowed below this node. */
const buildNode = async (
  node: SceneNode,
  remainingDepth: number,
  ctx: BuildCtx,
): Promise<DesignContextNode> => {
  const out = project(node, ctx.detail);
  if (ctx.detail === 'full') await inheritRepeat(node, out, ctx.lookup);

  // Motion is a Motion-API dimension (not a serializer field), so it's attached here rather than in
  // project(). Full detail only — the compact hot path stays untouched.
  if (ctx.detail === 'full') {
    const motion = motionSummary(node);
    if (motion !== undefined) out.motion = motion;
  }

  let expandChildren = true;
  // Set when this is the first instance of its main component: its output, once built, says
  // whether the component's later instances need their 3D compared (depthToCompare).
  let settleFirst: ((depth: boolean | null) => void) | undefined;
  // Resolve the main component when deduping (needs the id) or at full detail (needs name/key for
  // component_map). componentProperties on the instance itself are surfaced in project() and survive
  // dedup — only the expanded child subtree below is collapsed.
  if (node.type === 'INSTANCE' && (ctx.dedupe || ctx.detail === 'full')) {
    const main = await (node as InstanceNode).getMainComponentAsync();
    if (main !== null) {
      out.mainComponentId = main.id;
      if (ctx.detail === 'full') {
        const mc: NonNullable<DesignContextNode['mainComponent']> = {
          id: main.id,
          name: main.name,
          key: main.key,
        };
        // A variant component's parent is the COMPONENT_SET. Carry its identity so component_map can
        // group/name by the set ("Button") instead of the variant signature ("Size=…, State=…") —
        // resolving it here (the parent is already loaded) avoids a doc-wide get_local_components scan.
        const parent = main.parent;
        if (parent != null && parent.type === 'COMPONENT_SET') {
          mc.componentSetId = parent.id;
          mc.componentSetName = parent.name;
        }
        out.mainComponent = mc;
      }
      if (ctx.dedupe) {
        const depth = ctx.seen.has(main.id) ? await depthToCompare(out, ctx, main) : null;
        if (depth !== null && !drawsItsOwn(node, depth.shape)) {
          out.deduped = true;
          ctx.dedupedDepth.set(out, depth.layersIn3d);
          expandChildren = false;
          const overrides = collectTextOverrides(node);
          if (overrides.length > 0) out.textOverrides = overrides;
          const propOverrides = collectPropertyOverrides(node as InstanceNode);
          if (propOverrides.length > 0) {
            out.propertyOverrides = propOverrides as unknown as NonNullable<
              DesignContextNode['propertyOverrides']
            >;
          }
        } else {
          ctx.seen.add(main.id);
          if (ctx.detail === 'full' && !ctx.firstDepth.has(main.id)) {
            ctx.firstDepth.set(main.id, new Promise(resolve => (settleFirst = resolve)));
          }
        }
      }
    }
  }

  if (expandChildren && 'children' in node) {
    const children = (node as SceneNode & { children: readonly SceneNode[] }).children;
    if (children.length > 0) {
      if (remainingDepth === 0) {
        out.truncated = true;
      } else {
        const next = remainingDepth < 0 ? -1 : remainingDepth - 1;
        out.children = await Promise.all(children.map(child => buildNode(child, next, ctx)));
      }
    }
  }
  // A build that throws fails the whole read, so an instance left waiting on this one has no
  // result to give anyway.
  settleFirst?.(depthIn(out, ctx));

  return out;
};

/**
 * Count the nodes a buildNode walk would visit, honoring the same depth cap — pure and sync (no
 * serialization, no async main-component resolves), so bailing on a hopeless tree costs
 * milliseconds instead of the full serialization it avoids. Deliberately ignores dedupeComponents
 * (dedupe shrinks the payload, not the visit count), which is one reason the bail threshold is set
 * high.
 */
const countNodes = (nodes: readonly SceneNode[], remainingDepth: number): number => {
  let total = 0;
  for (const node of nodes) {
    total += 1;
    if (remainingDepth !== 0 && 'children' in node) {
      const next = remainingDepth < 0 ? -1 : remainingDepth - 1;
      total += countNodes((node as SceneNode & { children: readonly SceneNode[] }).children, next);
    }
  }
  return total;
};

// A very wide flat tree (hundreds of direct children) would otherwise produce a plan as unwieldy as
// the payload it replaces; keep the head and report how many were dropped.
const MAX_PLAN_SECTIONS = 60;

/**
 * The bail response for a tree too large to serialize whole: the roots' identity plus a section
 * plan (one entry per top-level subtree, with sizes) the caller grounds one at a time. Sections
 * come from the single root's children (its grandchildren when it only has one child — a page-like
 * wrapper); a multi-root selection sections at the roots themselves.
 */
const sectionPlanResult = (
  roots: readonly SceneNode[],
  totalNodes: number,
): GetDesignContextResult => {
  let sectionNodes: readonly SceneNode[] = roots;
  for (let hops = 0; hops < 2 && sectionNodes.length === 1; hops += 1) {
    const only = sectionNodes[0] as SceneNode;
    if (!('children' in only)) break;
    const children = (only as SceneNode & { children: readonly SceneNode[] }).children;
    if (children.length === 0) break;
    sectionNodes = children;
  }
  const sections: DesignContextSection[] = sectionNodes.slice(0, MAX_PLAN_SECTIONS).map(node => ({
    nodeId: node.id,
    name: node.name,
    type: node.type,
    childCount:
      'children' in node
        ? (node as SceneNode & { children: readonly SceneNode[] }).children.length
        : 0,
    nodes: countNodes([node], -1),
  }));
  const omitted = sectionNodes.length - sections.length;
  return {
    // Note first: the consumer is a model reading top to bottom, and a caveat placed after the
    // payload is read after every value it is warning about (see withLeadingNote in the mcp guard).
    note:
      `This tree is ${totalNodes} nodes — too large to serialize whole. Ground it section by ` +
      'section: call get_design_context per section nodeId (detail: full, dedupeComponents: true) ' +
      'and build each before moving on. Do not retry this call unscoped and do not depth-cap the ' +
      'whole page.',
    // The roots keep their own layout: a plan tells the caller which sections to ground, but it is
    // the root's layout that says how to build the container they go into (see planRootFrom).
    nodes: roots.map(node => planRootFrom(project(node, 'full'))),
    sectionPlan: {
      reason: 'node-count',
      totalNodes,
      sections,
      ...(omitted > 0 ? { sectionsOmitted: omitted } : {}),
    },
  };
};

export const createGetDesignContextHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as {
      nodeId?: unknown;
      depth?: unknown;
      detail?: unknown;
      dedupeComponents?: unknown;
      budget?: unknown;
    };

    if (p.nodeId !== undefined && typeof p.nodeId !== 'string') {
      throw new TypeError('get_design_context: nodeId must be a string');
    }
    if (p.depth !== undefined && (typeof p.depth !== 'number' || p.depth < 0)) {
      throw new TypeError('get_design_context: depth must be a non-negative number');
    }
    if (p.detail !== undefined && !isDetailLevel(p.detail)) {
      throw new TypeError(`get_design_context: detail must be one of ${DETAIL_LEVELS.join(' / ')}`);
    }
    if (p.dedupeComponents !== undefined && typeof p.dedupeComponents !== 'boolean') {
      throw new TypeError('get_design_context: dedupeComponents must be a boolean');
    }

    // depth omitted or 0 → unlimited (-1); positive → that many levels of children.
    const remainingDepth = typeof p.depth === 'number' && p.depth > 0 ? p.depth : -1;
    const depthShapes = new Map<string, DepthShape>();
    const ctx: BuildCtx = {
      detail: isDetailLevel(p.detail) ? p.detail : 'compact',
      dedupe: p.dedupeComponents === true,
      seen: new Set<string>(),
      firstDepth: new Map(),
      dedupedDepth: new WeakMap(),
      depthShape: main => {
        if (!('transform3d' in main)) return null;
        let shape = depthShapes.get(main.id);
        if (shape === undefined) {
          shape = depthShapeOf(main);
          depthShapes.set(main.id, shape);
        }
        return shape;
      },
      lookup: id => figmaCtx.getNodeByIdAsync(id),
    };

    let roots: readonly SceneNode[];
    if (typeof p.nodeId === 'string') {
      const node = await figmaCtx.getNodeByIdAsync(p.nodeId);
      // A miss used to return { nodes: [] } — indistinguishable from an empty design, so the caller
      // (an LLM, or component_map/icon_map reusing this handler) walked on with nothing and produced
      // silently-wrong output. Refuse loudly with the id instead, like the empty-selection case.
      if (node === null) {
        throw new Error(
          `get_design_context: node "${p.nodeId}" not found in this file. Check the id (a pasted ` +
            'Figma URL works too), or select the target in Figma and call without nodeId.',
        );
      }
      if (!isSceneNode(node)) {
        throw new Error(
          `get_design_context: "${p.nodeId}" is a ${node.type}, not a frame/layer. Pass a frame or ` +
            'layer id, or select nodes on that page and call without nodeId — grounding a whole ' +
            'page is too large and ambiguous.',
        );
      }
      roots = [node];
    } else if (figmaCtx.currentPage.selection.length > 0) {
      roots = figmaCtx.currentPage.selection;
    } else {
      // No nodeId and nothing selected: refuse rather than fall back to the whole page. A bare
      // currentPage.children scan times out on large pages, and the selection is also the signal
      // that tells the user which frame they actually want generated. Ask for one explicitly.
      throw new Error(
        'Nothing selected. Select one or more frames/layers in Figma (or pass an explicit nodeId). ' +
          'get_design_context no longer scans the whole page — it is too large and ambiguous.',
      );
    }

    // Pre-serialization bail, public tool path only (budget is injected by the mcp tool handler and
    // never by internal consumers — design_diff / component_map / icon_map read the payload
    // in-process, where size is harmless, so they always get the raw tree). Full detail only:
    // that's the branch whose per-node serialization + per-TEXT segment calls are worth skipping.
    if (p.budget === true && ctx.detail === 'full') {
      const total = countNodes(roots, remainingDepth);
      if (total > DESIGN_CONTEXT_BAIL_NODES) return sectionPlanResult(roots, total);
    }

    const nodes = await Promise.all(roots.map(root => buildNode(root, remainingDepth, ctx)));
    // Only P3 changes what a colour means; an sRGB or unmanaged file's hex is already what CSS reads.
    const result: GetDesignContextResult = { ...displayP3Marker(figmaCtx), nodes };

    // Multi-breakpoint selection → attach the ground-each-frame rule (any detail level; the
    // grounding-free `compact` default is exactly where this is most needed).
    const hint = breakpointHint(roots);
    if (hint !== undefined) result.hint = hint;

    // Full detail only: resolve token ids → names (P2), then dedupe styles into globalVars and
    // measure the simplification (P3). Below full, styleIds/boundVariables/fills aren't surfaced.
    if (ctx.detail === 'full') {
      const loss = createNameLoss();
      await resolveVariableModes(figmaCtx, roots, nodes, loss);
      Object.assign(result, await resolveTokens(figmaCtx, nodes, loss));
      if (loss.spent) {
        result.hint =
          result.hint === undefined ? NAMES_LOST_HINT : `${result.hint} ${NAMES_LOST_HINT}`;
      }
      const { nodes: deduped, globalVars } = dedupeStyles(nodes);
      result.nodes = deduped;
      if (Object.keys(globalVars.styles).length > 0) result.globalVars = globalVars;
      result.metrics = computeMetrics(nodes, result);
    }
    return result;
  };
