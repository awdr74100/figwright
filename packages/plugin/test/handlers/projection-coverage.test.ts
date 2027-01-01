import { readFileSync } from 'node:fs';

import {
  DesignContextNodeSchema,
  SerializedNodeSchema,
  SerializedTextSegmentSchema,
} from '@figwright/shared';
import { describe, expect, it } from 'vitest';

import { project, VISUAL_OVERRIDE_FIELDS } from '../../src/handlers/get-design-context.js';

// Projection-coverage guard. The `full` branch of project() is a hand-copied field list mapping
// serializeFlatSync's output (SerializedNode) into the design-context view — historically this
// repo's most recurring bug class: the serializer emits a dimension and the projection silently
// drops it (textCase/lineHeight, paragraphSpacing, layoutGrids, segments were all found live, one
// by one). This test turns that class into a CI failure: every SerializedNodeSchema key must
// either survive projection at full detail or be explicitly allowlisted below with a reason.
//
// The fixtures are the second half of the ratchet: they must make the serializer emit every
// schema field (each field set to a non-default so the projection's no-op-omission rules don't
// hide it). A new schema field therefore fails this test until the author (a) extends a fixture
// to produce it AND projects it, or (b) records it in an allowlist — a conscious decision either
// way, instead of a silent drop.

/** Deliberately not projected — no codegen meaning, would only bloat the LLM payload. */
const DROPPED = new Map<string, string>([
  ['locked', 'editor lock state — irrelevant to generated code'],
  ['parentId', 'structural; the projected tree shape already encodes parentage'],
]);

/** Carried by buildNode (not project()) at full detail — present in results, out of scope here. */
const HANDLED_ELSEWHERE = new Map<string, string>([
  ['mainComponent', 'resolved async per INSTANCE in buildNode'],
  ['children', 'recursed per node in buildNode'],
  [
    'explicitVariableModes',
    'carried as variableModes; resolveVariableModes names it and adds the modes a root inherits',
  ],
]);

/**
 * Emitted by project() under a name the serialized schema does not use, on purpose — each maps the
 * serialized field it stands for. The typo guard accepts these and nothing else.
 */
const RENAMED = new Map<string, string>([
  ['variableModes', 'explicitVariableModes — named per collection/mode for the design context'],
]);

const SOLID = { type: 'SOLID', color: { r: 1, g: 0, b: 0 } };

const base = (over: Record<string, unknown>): SceneNode =>
  ({
    id: 'x',
    name: 'x',
    type: 'FRAME',
    visible: true,
    locked: false,
    x: 1,
    y: 2,
    width: 10,
    height: 20,
    parent: null,
    ...over,
  }) as unknown as SceneNode;

// A child of a GRID auto-layout parent: visuals (mixed corners/strokes, effects, mask, blend),
// its own auto-layout, sizing/grow/align/positioning, grid placement, grids, overflow, tokens.
const frameInGrid = base({
  id: 'a',
  visible: false,
  parent: { id: 'gp', layoutMode: 'GRID' },
  rotation: 45,
  // Turned 45° and mirrored, as Figma writes it: rotate(θ), then the y axis reversed.
  relativeTransform: [
    [Math.SQRT1_2, -Math.SQRT1_2, 0],
    [-Math.SQRT1_2, -Math.SQRT1_2, 0],
  ],
  // Turned in depth about its left edge, inside a scene of its own.
  transform3d: {
    type: 'FIXED_ORDER',
    translateZ: 10,
    rotateX: 0,
    rotateY: 30,
    rotateZ: 0,
    backfaceVisible: false,
    visible: true,
  },
  transformOrigin: { x: { unit: 'PIXELS', value: 0 }, y: { unit: 'PERCENT', value: 50 } },
  scene3d: { perspective: 800, preserve3d: true, visible: true },
  opacity: 0.5,
  cornerRadius: Symbol('mixed'),
  cornerSmoothing: 0.6,
  topLeftRadius: 8,
  topRightRadius: 0,
  bottomRightRadius: 4,
  bottomLeftRadius: 0,
  blendMode: 'MULTIPLY',
  isMask: true,
  maskType: 'LUMINANCE',
  fills: [SOLID],
  strokes: [SOLID],
  strokeWeight: Symbol('mixed'),
  strokeTopWeight: 1,
  strokeRightWeight: 0,
  strokeBottomWeight: 2,
  strokeLeftWeight: 0,
  strokeAlign: 'CENTER',
  dashPattern: [4, 2],
  strokeCap: 'ROUND',
  strokeJoin: 'BEVEL',
  effects: [
    {
      type: 'DROP_SHADOW',
      visible: true,
      radius: 4,
      color: { r: 0, g: 0, b: 0, a: 0.5 },
      offset: { x: 0, y: 2 },
      spread: 1,
    },
  ],
  layoutMode: 'HORIZONTAL',
  paddingTop: 1,
  paddingRight: 2,
  paddingBottom: 3,
  paddingLeft: 4,
  itemSpacing: 8,
  primaryAxisAlignItems: 'CENTER',
  counterAxisAlignItems: 'MIN',
  layoutWrap: 'WRAP',
  counterAxisSpacing: 12,
  counterAxisAlignContent: 'SPACE_BETWEEN',
  layoutSizingHorizontal: 'FILL',
  layoutSizingVertical: 'HUG',
  layoutGrow: 1,
  layoutAlign: 'STRETCH',
  layoutPositioning: 'ABSOLUTE',
  minWidth: 100,
  maxWidth: 400,
  minHeight: 40,
  maxHeight: 200,
  gridRowAnchorIndex: 1,
  gridColumnAnchorIndex: 2,
  gridRowSpan: 2,
  gridColumnSpan: 3,
  gridChildHorizontalAlign: 'CENTER',
  gridChildVerticalAlign: 'MAX',
  clipsContent: true,
  layoutGrids: [
    { pattern: 'COLUMNS', visible: true, count: 12, gutterSize: 16, alignment: 'MIN', offset: 24 },
  ],
  overflowDirection: 'VERTICAL',
  numberOfFixedChildren: 2,
  targetAspectRatio: { x: 16, y: 9 },
  annotations: [
    {
      label: 'Use brand colour',
      labelMarkdown: '**brand**',
      categoryId: 'c1',
      properties: [{ type: 'fills' }],
    },
  ],
  fillStyleId: 'S:fill',
  strokeStyleId: 'S:stroke',
  effectStyleId: 'S:effect',
  boundVariables: { fills: [{ type: 'VARIABLE_ALIAS', id: 'V:1' }] },
  explicitVariableModes: { 'VariableCollectionId:1:2': '1:1' },
  componentProperties: { Size: { type: 'VARIANT', value: 'lg' } },
});

// Outside auto-layout (parent null) → absolute-positioning constraints; partial-sweep arc.
const arcWithConstraints = base({
  id: 'b',
  type: 'ELLIPSE',
  arcData: { startingAngle: 0, endingAngle: Math.PI, innerRadius: 0.5 },
  constraints: { horizontal: 'MAX', vertical: 'CENTER' },
});

// One run carrying every SerializedTextSegment field, so the segment projection is ratcheted too.
const fullSegment = {
  characters: 'Link',
  start: 0,
  end: 4,
  fontName: { family: 'Inter', style: 'Bold' },
  fontSize: 16,
  fills: [SOLID],
  textDecoration: 'UNDERLINE',
  textCase: 'UPPER',
  lineHeight: { value: 20, unit: 'PIXELS' },
  letterSpacing: { value: 0.5, unit: 'PIXELS' },
  hyperlink: { type: 'URL', value: 'https://example.com' },
  listOptions: { type: 'ORDERED' },
  indentation: 2,
  textWrapStyle: 'PRETTY',
  textStyleId: 'S:seg-text',
  fillStyleId: 'S:seg-fill',
  boundVariables: { fills: [{ type: 'VARIABLE_ALIAS', id: 'V:2' }] },
};

// Mixed-style TEXT (fontSize = symbol → segments) with every node-level text field non-default.
const richText = base({
  id: 'c',
  type: 'TEXT',
  characters: 'Link text',
  // A TEXT sublayer whose content comes from a TEXT component property — the case codegen gets
  // wrong by emitting the rendered string as a literal instead of a prop.
  componentPropertyReferences: { characters: 'Caption#79:0' },
  fontSize: Symbol('mixed'),
  fontName: { family: 'Inter', style: 'Bold' },
  textAlignHorizontal: 'CENTER',
  textAlignVertical: 'BOTTOM',
  lineHeight: { value: 24, unit: 'PIXELS' },
  letterSpacing: { value: 2, unit: 'PERCENT' },
  textCase: 'UPPER',
  textDecoration: 'UNDERLINE',
  textAutoResize: 'HEIGHT',
  textTruncation: 'ENDING',
  maxLines: 2,
  paragraphSpacing: 8,
  paragraphIndent: 4,
  textWrapStyle: 'BALANCE',
  hyperlink: { type: 'URL', value: 'https://example.com' },
  textStyleId: 'S:text',
  getStyledTextSegments: () => [fullSegment],
});

// Figma Draw: a stroke that wobbles and tapers, painting past its own box.
const drawnStroke = base({
  id: 'd',
  type: 'VECTOR',
  strokes: [SOLID],
  strokeWeight: 6,
  complexStrokeProperties: { type: 'DYNAMIC', frequency: 5, wiggle: 4, smoothen: 0.5 },
  variableWidthStrokeProperties: {
    widthProfile: 'TAPER',
    variableWidthPoints: [
      { position: 0, width: 0.5 },
      { position: 1, width: 0.1875 },
    ],
  },
  absoluteBoundingBox: { x: 1, y: 2, width: 10, height: 20 },
  absoluteRenderBounds: { x: -1, y: -3, width: 14, height: 30 },
});

// A repeat group drawing its one child three times.
const repeatGroup = base({
  id: 'e',
  type: 'TRANSFORM_GROUP',
  transformModifiers: [
    {
      type: 'REPEAT',
      repeatType: 'LINEAR',
      axis: 'HORIZONTAL',
      unitType: 'PIXELS',
      offset: 12,
      count: 3,
    },
  ],
  absoluteTransform: [
    [1, 0, 1],
    [0, 1, 2],
  ],
  children: [
    {
      width: 10,
      height: 20,
      absoluteTransform: [
        [1, 0, 1],
        [0, 1, 2],
      ],
    },
  ],
});

// Text set along a path, starting partway along its second segment.
const textOnPath = base({
  id: 'f',
  type: 'TEXT_PATH',
  characters: 'Round and round',
  fontSize: 14,
  fontName: { family: 'Inter', style: 'Regular' },
  letterSpacing: { value: 0, unit: 'PERCENT' },
  textCase: 'ORIGINAL',
  textAlignHorizontal: 'CENTER',
  textAlignVertical: 'TOP',
  hyperlink: null,
  textPathStartData: { segment: 1, position: 0.5 },
});

// An instance of a component set Figma flags with errors: reading its properties throws (measured).
const brokenSetInstance = base({ id: 'g', type: 'INSTANCE' });
Object.defineProperty(brokenSetInstance, 'componentProperties', {
  get: () => {
    throw new Error('in get_componentProperties: Component set for node has existing errors');
  },
});

// A FigJam connector: its ends, path shape, caps — and its label, read off its text sublayer.
const connector = base({
  id: 'h',
  type: 'CONNECTOR',
  connectorStart: { endpointNodeId: '1:1', magnet: 'AUTO' },
  connectorEnd: { endpointNodeId: '1:2', position: { x: 0, y: 40 } },
  connectorLineType: 'ELBOWED',
  connectorStartStrokeCap: 'NONE',
  connectorEndStrokeCap: 'ARROW_LINES',
  text: { characters: 'flows to' },
});

const sticky = base({
  id: 'j',
  type: 'STICKY',
  isWideWidth: true,
  authorVisible: false,
  text: { characters: 'x' },
});

const FIXTURES = [
  sticky,
  frameInGrid,
  connector,
  arcWithConstraints,
  richText,
  drawnStroke,
  repeatGroup,
  textOnPath,
  brokenSetInstance,
];

// SerializedNodeSchema is exported as a recursive z.lazy — unwrap to the inner object for keys.
const schemaKeys = Object.keys(
  (SerializedNodeSchema as unknown as { unwrap(): { shape: Record<string, unknown> } }).unwrap()
    .shape,
);
const segmentSchemaKeys = Object.keys(SerializedTextSegmentSchema.shape);

const projected = FIXTURES.map(n => project(n, 'full'));
const projectedKeys = new Set(projected.flatMap(p => Object.keys(p)));
const projectedSegmentKeys = new Set(
  projected.flatMap(p => (p.segments ?? []).flatMap(s => Object.keys(s))),
);

describe('get_design_context projection coverage (full detail)', () => {
  it('projects every serialized node dimension, or allowlists it with a reason', () => {
    const missing = schemaKeys.filter(
      k => !DROPPED.has(k) && !HANDLED_ELSEWHERE.has(k) && !projectedKeys.has(k),
    );
    expect(missing).toEqual([]);
  });

  it('projects every serialized text-segment dimension', () => {
    const missing = segmentSchemaKeys.filter(k => !projectedSegmentKeys.has(k));
    expect(missing).toEqual([]);
  });

  it('never emits a field the serialized schema does not define (typo guard)', () => {
    const unknown = [...projectedKeys].filter(k => !schemaKeys.includes(k) && !RENAMED.has(k));
    const unknownSeg = [...projectedSegmentKeys].filter(k => !segmentSchemaKeys.includes(k));
    expect({ unknown, unknownSeg }).toEqual({ unknown: [], unknownSeg: [] });
  });

  it('keeps the allowlists honest: real schema keys that truly do not project', () => {
    const allowlisted = [...DROPPED.keys(), ...HANDLED_ELSEWHERE.keys()];
    const notInSchema = allowlisted.filter(k => !schemaKeys.includes(k));
    const actuallyProjected = allowlisted.filter(k => projectedKeys.has(k));
    expect({ notInSchema, actuallyProjected }).toEqual({
      notInSchema: [],
      actuallyProjected: [],
    });
  });
});

describe('deduped-instance override entries', () => {
  // A deduped stub's propertyOverrides entries are assembled field by field outside project(), so
  // nothing above sees them — cornerSmoothing went out in them undeclared. The schema is what
  // documents the result and what design_diff's format gate records, so every field an entry can
  // carry must be on it. Read the fields off the handler's own source, so a new one fails here.
  it('declares every field an entry can carry', () => {
    const source = readFileSync(
      new URL('../../src/handlers/get-design-context.ts', import.meta.url),
      'utf8',
    );
    const assigned = [...source.matchAll(/\bentry\.([A-Za-z]+) =/g)].map(m => m[1]!);
    const initial = [
      ...(/const entry: Record<string, unknown> = \{ ([A-Za-z]+):/.exec(source) ?? []),
    ];
    expect(assigned.length).toBeGreaterThan(1); // the regexes still match something
    expect(initial).toHaveLength(2);
    const emitted = new Set([initial[1]!, ...assigned, ...VISUAL_OVERRIDE_FIELDS]);

    const node = (
      DesignContextNodeSchema as unknown as { unwrap(): { shape: Record<string, unknown> } }
    ).unwrap().shape;
    const entry = (
      node.propertyOverrides as { unwrap(): { element: { shape: Record<string, unknown> } } }
    ).unwrap().element.shape;
    expect([...emitted].filter(f => !(f in entry))).toEqual([]);
  });
});
