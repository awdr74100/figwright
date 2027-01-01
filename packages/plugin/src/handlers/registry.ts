import { createBatchFonts } from '../batch-fonts.js';
import { markDevModeWrite, markWriteHandler, type SandboxHandlers } from '../dispatcher.js';
import { createIdempotencyCache, idempotent } from '../idempotency.js';
import { withInstanceIdLookup } from '../node-lookup.js';
import { createRunningWrites } from '../running-writes.js';
import { createUndoSteps } from '../undo-steps.js';
import { createAddComponentPropertyHandler } from './add-component-property.js';
import { createAddPageHandler } from './add-page.js';
import { createAddVariableModeHandler } from './add-variable-mode.js';
import { createAlignNodesHandler } from './align-nodes.js';
import {
  createCreateAnnotationCategoryHandler,
  createDeleteAnnotationCategoryHandler,
  createUpdateAnnotationCategoryHandler,
} from './annotation-categories.js';
import { createApplyAnimationStyleHandler } from './apply-animation-style.js';
import { createApplyManualKeyframeTrackHandler } from './apply-manual-keyframe-track.js';
import { createApplyStyleToNodeHandler } from './apply-style-to-node.js';
import { createBatchRenameNodesHandler } from './batch-rename-nodes.js';
import { createBatchHandler } from './batch.js';
import { createBindComponentPropertyHandler } from './bind-component-property.js';
import { createBindVariableToNodeHandler } from './bind-variable-to-node.js';
import { createBindVariableToPaintHandler } from './bind-variable-to-paint.js';
import { createBooleanNodesHandler } from './boolean-nodes.js';
import { createCloneNodeHandler } from './clone-node.js';
import { createCombineAsVariantsHandler } from './combine-as-variants.js';
import { createSetComplexStrokeHandler } from './complex-stroke.js';
import { createCreateComponentHandler } from './create-component.js';
import { createCreateConnectorHandler } from './create-connector.js';
import { createCreateEffectStyleHandler } from './create-effect-style.js';
import { createCreateEllipseHandler } from './create-ellipse.js';
import { createCreateFrameHandler } from './create-frame.js';
import { createCreateGridStyleHandler } from './create-grid-style.js';
import { createCreateInstanceHandler } from './create-instance.js';
import { createCreatePaintStyleHandler } from './create-paint-style.js';
import { createCreateRectangleHandler } from './create-rectangle.js';
import { createCreateSectionHandler } from './create-section.js';
import { createCreateShapeWithTextHandler } from './create-shape-with-text.js';
import { createCreateShapeHandler } from './create-shape.js';
import { createCreateTextStyleHandler } from './create-text-style.js';
import { createCreateTextHandler } from './create-text.js';
import { createCreateVariableCollectionHandler } from './create-variable-collection.js';
import { createCreateVariableHandler } from './create-variable.js';
import { createDeleteComponentPropertyHandler } from './delete-component-property.js';
import { createDeleteNodesHandler } from './delete-nodes.js';
import { createDeletePageHandler } from './delete-page.js';
import { createDeleteStyleHandler } from './delete-style.js';
import { createDeleteVariableCollectionHandler } from './delete-variable-collection.js';
import { createDeleteVariableModeHandler } from './delete-variable-mode.js';
import { createDeleteVariableHandler } from './delete-variable.js';
import { createDetachInstanceHandler } from './detach-instance.js';
import { createEditComponentPropertyHandler } from './edit-component-property.js';
import { createExportPdfHandler } from './export-pdf.js';
import { createExportVideoHandler } from './export-video.js';
import { createFindReplaceTextHandler } from './find-replace-text.js';
import { createFlattenNodesHandler } from './flatten-nodes.js';
import { createFlipNodesHandler } from './flip-nodes.js';
import { createGetAnnotationsHandler } from './get-annotations.js';
import { createGetComponentApiHandler } from './get-component-api.js';
import { createGetDesignContextHandler } from './get-design-context.js';
import { createGetDocumentHandler } from './get-document.js';
import { createGetFontsHandler } from './get-fonts.js';
import { createGetLocalComponentsHandler } from './get-local-components.js';
import { createGetMetadataHandler } from './get-metadata.js';
import { createGetMotionContextHandler } from './get-motion-context.js';
import { createGetMotionStylesHandler } from './get-motion-styles.js';
import { createGetNodeMotionHandler } from './get-node-motion.js';
import { createGetNodeHandler } from './get-node.js';
import { createGetNodesInfoHandler } from './get-nodes-info.js';
import { createGetPagesHandler } from './get-pages.js';
import { createGetReactionsHandler } from './get-reactions.js';
import { createGetScreenshotHandler } from './get-screenshot.js';
import { createGetSelectionHandler } from './get-selection.js';
import { createGetStylesHandler } from './get-styles.js';
import { createGetVariableDefsHandler } from './get-variable-defs.js';
import { createGetViewportHandler } from './get-viewport.js';
import { createGroupNodesHandler } from './group-nodes.js';
import { createImportImageHandler } from './import-image.js';
import { createImportStyleHandler } from './import-style.js';
import { createImportSvgHandler } from './import-svg.js';
import { createImportVariableHandler } from './import-variable.js';
import { createListFilesHandler } from './list-files.js';
import { createSetLockedHandler } from './lock-nodes.js';
import {
  createAddMeasurementHandler,
  createDeleteMeasurementHandler,
  createUpdateMeasurementHandler,
} from './measurements.js';
import { createMoveNodesHandler } from './move-nodes.js';
import { createNavigateToPageHandler } from './navigate-to-page.js';
import { createPingHandler } from './ping.js';
import { createRemoveAnimationStyleHandler } from './remove-animation-style.js';
import { createRemoveManualKeyframeTrackHandler } from './remove-manual-keyframe-track.js';
import { createRemoveReactionsHandler } from './remove-reactions.js';
import { createRenameNodeHandler } from './rename-node.js';
import { createRenamePageHandler } from './rename-page.js';
import { createRenameVariableHandler } from './rename-variable.js';
import { createReorderNodesHandler } from './reorder-nodes.js';
import { createReparentNodesHandler } from './reparent-nodes.js';
import { createRepeatNodesHandler, createSetRepeatHandler } from './repeat.js';
import { createResizeNodesHandler } from './resize-nodes.js';
import { createRotateNodesHandler } from './rotate-nodes.js';
import { createSaveImageFillsHandler } from './save-image-fills.js';
import { createScanNodesByTypesHandler } from './scan-nodes-by-types.js';
import { createScanTextNodesHandler } from './scan-text-nodes.js';
import { createSearchNodesHandler } from './search-nodes.js';
import { createSetAnnotationsHandler } from './set-annotations.js';
import { createSetArcHandler } from './set-arc.js';
import { createSetAutoLayoutHandler } from './set-auto-layout.js';
import { createSetBlendModeHandler } from './set-blend-mode.js';
import { createSetComponentDocumentationHandler } from './set-component-documentation.js';
import { createSetConstraintsHandler } from './set-constraints.js';
import { createSetCornerRadiusHandler } from './set-corner-radius.js';
import { createSetEffectsHandler } from './set-effects.js';
import { createSetFillsHandler } from './set-fills.js';
import { createSetImageFillHandler } from './set-image-fill.js';
import { createSetInstancePropertiesHandler } from './set-instance-properties.js';
import { createSetLayoutGridsHandler } from './set-layout-grids.js';
import { createSetLayoutPropsHandler } from './set-layout-props.js';
import { createSetMaskHandler } from './set-mask.js';
import { createSetNodeVariableModeHandler } from './set-node-variable-mode.js';
import { createSetOpacityHandler } from './set-opacity.js';
import { createSetPositionHandler } from './set-position.js';
import { createSetReactionsHandler } from './set-reactions.js';
import { createSetShapeTypeHandler } from './set-shape-type.js';
import { createSetStrokesHandler } from './set-strokes.js';
import { createSetTextPropertiesHandler } from './set-text-properties.js';
import { createSetTextRangeHandler } from './set-text-range.js';
import { createSetTextHandler } from './set-text.js';
import { createSetTimelineDurationHandler } from './set-timeline-duration.js';
import { createSetTransform3dHandler } from './set-transform-3d.js';
import { createSetVariableCodeSyntaxHandler } from './set-variable-code-syntax.js';
import { createSetVariableValueHandler } from './set-variable-value.js';
import { createSetVisibleHandler } from './set-visible.js';
import { createSwapComponentHandler } from './swap-component.js';
import { createCreateTextPathHandler, createSetTextPathHandler } from './text-path.js';
import { createUngroupNodesHandler } from './ungroup-nodes.js';
import { createUpdateEffectStyleHandler } from './update-effect-style.js';
import { createUpdateFlowsHandler } from './update-flows.js';
import { createUpdateGridStyleHandler } from './update-grid-style.js';
import { createUpdatePaintStyleHandler } from './update-paint-style.js';
import { createUpdateTextStyleHandler } from './update-text-style.js';
import { createUpdateVariableCollectionHandler } from './update-variable-collection.js';
import { createUpdateVariableHandler } from './update-variable.js';
import {
  createCreateVectorHandler,
  createGetVectorHandler,
  createOutlineStrokeHandler,
  createSetVectorHandler,
} from './vector.js';

/**
 * Build the full sandbox handler map. Read handlers run as-is; write handlers are wrapped with
 * idempotency (same requestId applies once) and close an undo step when no write is left running
 * (see undo-steps.ts). `batch` calls the un-wrapped writes directly — it carries one requestId and
 * is itself idempotent, so per-op deduping would double-count.
 *
 * Wiring lives here (not in code.ts) so a registry test can enumerate the keys and assert they
 * match the server's advertised tools — a new tool can't be half-wired without a test failing.
 */
/**
 * The writes Dev Mode allows: annotations, their categories and measurements, measured; it refuses
 * the rest.
 */
const DEV_MODE_WRITES = [
  'set_annotations',
  'create_annotation_category',
  'update_annotation_category',
  'delete_annotation_category',
  'add_measurement',
  'update_measurement',
  'delete_measurement',
] as const;

export const createSandboxHandlers = (figmaApi: typeof figma): SandboxHandlers => {
  const fonts = createBatchFonts(figmaApi);
  const figmaCtx = withInstanceIdLookup(figmaApi, fonts.loadFontAsync);
  const cache = createIdempotencyCache();

  const rawWrites: SandboxHandlers = {
    set_fills: createSetFillsHandler(figmaCtx),
    set_text: createSetTextHandler(figmaCtx),
    set_text_properties: createSetTextPropertiesHandler(figmaCtx),
    set_text_range: createSetTextRangeHandler(figmaCtx),
    create_frame: createCreateFrameHandler(figmaCtx),
    set_opacity: createSetOpacityHandler(figmaCtx),
    set_visible: createSetVisibleHandler(figmaCtx),
    rename_node: createRenameNodeHandler(figmaCtx),
    delete_nodes: createDeleteNodesHandler(figmaCtx),
    create_text: createCreateTextHandler(figmaCtx),
    create_rectangle: createCreateRectangleHandler(figmaCtx),
    set_corner_radius: createSetCornerRadiusHandler(figmaCtx),
    set_strokes: createSetStrokesHandler(figmaCtx),
    move_nodes: createMoveNodesHandler(figmaCtx),
    align_nodes: createAlignNodesHandler(figmaCtx),
    create_shape: createCreateShapeHandler(figmaCtx),
    boolean_nodes: createBooleanNodesHandler(figmaCtx),
    flatten_nodes: createFlattenNodesHandler(figmaCtx),
    resize_nodes: createResizeNodesHandler(figmaCtx),
    set_auto_layout: createSetAutoLayoutHandler(figmaCtx),
    set_layout_props: createSetLayoutPropsHandler(figmaCtx),
    set_layout_grids: createSetLayoutGridsHandler(figmaCtx),
    set_position: createSetPositionHandler(figmaCtx),
    set_blend_mode: createSetBlendModeHandler(figmaCtx),
    set_mask: createSetMaskHandler(figmaCtx),
    set_arc: createSetArcHandler(figmaCtx),
    // Figma Draw
    repeat_nodes: createRepeatNodesHandler(figmaCtx),
    set_repeat: createSetRepeatHandler(figmaCtx),
    create_text_path: createCreateTextPathHandler(figmaCtx),
    set_text_path: createSetTextPathHandler(figmaCtx),
    set_complex_stroke: createSetComplexStrokeHandler(figmaCtx),
    set_transform_3d: createSetTransform3dHandler(figmaCtx),
    create_vector: createCreateVectorHandler(figmaCtx),
    set_vector: createSetVectorHandler(figmaCtx),
    outline_stroke: createOutlineStrokeHandler(figmaCtx),
    set_constraints: createSetConstraintsHandler(figmaCtx),
    rotate_nodes: createRotateNodesHandler(figmaCtx),
    flip_nodes: createFlipNodesHandler(figmaCtx),
    lock_nodes: createSetLockedHandler(figmaCtx, true),
    unlock_nodes: createSetLockedHandler(figmaCtx, false),
    clone_node: createCloneNodeHandler(figmaCtx),
    // Styles
    set_effects: createSetEffectsHandler(figmaCtx),
    create_paint_style: createCreatePaintStyleHandler(figmaCtx),
    create_text_style: createCreateTextStyleHandler(figmaCtx),
    create_effect_style: createCreateEffectStyleHandler(figmaCtx),
    create_grid_style: createCreateGridStyleHandler(figmaCtx),
    update_paint_style: createUpdatePaintStyleHandler(figmaCtx),
    update_text_style: createUpdateTextStyleHandler(figmaCtx),
    update_effect_style: createUpdateEffectStyleHandler(figmaCtx),
    update_grid_style: createUpdateGridStyleHandler(figmaCtx),
    apply_style_to_node: createApplyStyleToNodeHandler(figmaCtx),
    import_style: createImportStyleHandler(figmaCtx),
    delete_style: createDeleteStyleHandler(figmaCtx),
    // Variables
    create_variable_collection: createCreateVariableCollectionHandler(figmaCtx),
    update_variable_collection: createUpdateVariableCollectionHandler(figmaCtx),
    add_variable_mode: createAddVariableModeHandler(figmaCtx),
    create_variable: createCreateVariableHandler(figmaCtx),
    set_variable_value: createSetVariableValueHandler(figmaCtx),
    bind_variable_to_node: createBindVariableToNodeHandler(figmaCtx),
    bind_variable_to_paint: createBindVariableToPaintHandler(figmaCtx),
    import_variable: createImportVariableHandler(figmaCtx),
    set_node_variable_mode: createSetNodeVariableModeHandler(figmaCtx),
    rename_variable: createRenameVariableHandler(figmaCtx),
    update_variable: createUpdateVariableHandler(figmaCtx),
    set_annotations: createSetAnnotationsHandler(figmaCtx),
    create_annotation_category: createCreateAnnotationCategoryHandler(figmaCtx),
    update_annotation_category: createUpdateAnnotationCategoryHandler(figmaCtx),
    delete_annotation_category: createDeleteAnnotationCategoryHandler(figmaCtx),
    add_measurement: createAddMeasurementHandler(figmaCtx),
    update_measurement: createUpdateMeasurementHandler(figmaCtx),
    delete_measurement: createDeleteMeasurementHandler(figmaCtx),
    set_variable_code_syntax: createSetVariableCodeSyntaxHandler(figmaCtx),
    delete_variable: createDeleteVariableHandler(figmaCtx),
    delete_variable_mode: createDeleteVariableModeHandler(figmaCtx),
    delete_variable_collection: createDeleteVariableCollectionHandler(figmaCtx),
    // Structure + bulk text
    group_nodes: createGroupNodesHandler(figmaCtx),
    ungroup_nodes: createUngroupNodesHandler(figmaCtx),
    reparent_nodes: createReparentNodesHandler(figmaCtx),
    reorder_nodes: createReorderNodesHandler(figmaCtx),
    find_replace_text: createFindReplaceTextHandler(figmaCtx),
    batch_rename_nodes: createBatchRenameNodesHandler(figmaCtx),
    // Pages
    add_page: createAddPageHandler(figmaCtx),
    delete_page: createDeletePageHandler(figmaCtx),
    rename_page: createRenamePageHandler(figmaCtx),
    navigate_to_page: createNavigateToPageHandler(figmaCtx),
    // Prototype + components
    set_reactions: createSetReactionsHandler(figmaCtx),
    remove_reactions: createRemoveReactionsHandler(figmaCtx),
    update_flows: createUpdateFlowsHandler(figmaCtx),
    swap_component: createSwapComponentHandler(figmaCtx),
    set_instance_properties: createSetInstancePropertiesHandler(figmaCtx),
    add_component_property: createAddComponentPropertyHandler(figmaCtx),
    bind_component_property: createBindComponentPropertyHandler(figmaCtx),
    edit_component_property: createEditComponentPropertyHandler(figmaCtx),
    delete_component_property: createDeleteComponentPropertyHandler(figmaCtx),
    detach_instance: createDetachInstanceHandler(figmaCtx),
    import_image: createImportImageHandler(figmaCtx),
    set_image_fill: createSetImageFillHandler(figmaCtx),
    import_svg: createImportSvgHandler(figmaCtx),
    create_ellipse: createCreateEllipseHandler(figmaCtx),
    create_component: createCreateComponentHandler(figmaCtx),
    create_section: createCreateSectionHandler(figmaCtx),
    create_connector: createCreateConnectorHandler(figmaCtx),
    create_shape_with_text: createCreateShapeWithTextHandler(figmaCtx),
    set_shape_type: createSetShapeTypeHandler(figmaCtx),
    create_instance: createCreateInstanceHandler(figmaCtx),
    combine_as_variants: createCombineAsVariantsHandler(figmaCtx),
    set_component_documentation: createSetComponentDocumentationHandler(figmaCtx),
    // Motion (beta) — Figma Design only
    apply_animation_style: createApplyAnimationStyleHandler(figmaCtx),
    remove_animation_style: createRemoveAnimationStyleHandler(figmaCtx),
    apply_manual_keyframe_track: createApplyManualKeyframeTrackHandler(figmaCtx),
    remove_manual_keyframe_track: createRemoveManualKeyframeTrackHandler(figmaCtx),
    set_timeline_duration: createSetTimelineDurationHandler(figmaCtx),
  };

  const runningWrites = createRunningWrites();
  const handlers: SandboxHandlers = {
    ping: createPingHandler(figmaCtx, runningWrites.list),
    get_selection: createGetSelectionHandler(figmaCtx),
    get_document: createGetDocumentHandler(figmaCtx),
    get_node: createGetNodeHandler(figmaCtx),
    get_vector: createGetVectorHandler(figmaCtx),
    get_nodes_info: createGetNodesInfoHandler(figmaCtx),
    get_metadata: createGetMetadataHandler(figmaCtx),
    get_pages: createGetPagesHandler(figmaCtx),
    search_nodes: createSearchNodesHandler(figmaCtx),
    scan_text_nodes: createScanTextNodesHandler(figmaCtx),
    scan_nodes_by_types: createScanNodesByTypesHandler(figmaCtx),
    get_styles: createGetStylesHandler(figmaCtx),
    get_variable_defs: createGetVariableDefsHandler(figmaCtx),
    get_local_components: createGetLocalComponentsHandler(figmaCtx),
    get_component_api: createGetComponentApiHandler(figmaCtx),
    get_viewport: createGetViewportHandler(figmaCtx),
    get_fonts: createGetFontsHandler(figmaCtx),
    get_annotations: createGetAnnotationsHandler(figmaCtx),
    get_reactions: createGetReactionsHandler(figmaCtx),
    get_motion_styles: createGetMotionStylesHandler(figmaCtx),
    get_node_motion: createGetNodeMotionHandler(figmaCtx),
    get_motion_context: createGetMotionContextHandler(figmaCtx),
    list_files: createListFilesHandler(figmaCtx),
    get_design_context: createGetDesignContextHandler(figmaCtx),
    get_screenshot: createGetScreenshotHandler(figmaCtx),
    save_image_fills: createSaveImageFillsHandler(figmaCtx),
    export_pdf: createExportPdfHandler(figmaCtx),
    export_video: createExportVideoHandler(figmaCtx),
  };

  // Inside the idempotency wrapper: a retried call replayed from the cache changed nothing, so it
  // neither waits its turn nor closes a step.
  const undoStep = createUndoSteps(figmaApi);
  for (const name of Object.keys(rawWrites)) {
    handlers[name] = markWriteHandler(
      idempotent(cache, runningWrites.track(name, undoStep(rawWrites[name]!))),
    );
  }
  // The writes Dev Mode allows (measured 2026-11-20; it refuses every other one).
  for (const name of DEV_MODE_WRITES) markDevModeWrite(handlers[name]!);
  const batch = createBatchHandler(figmaCtx, rawWrites);
  handlers.batch = markWriteHandler(
    idempotent(
      cache,
      runningWrites.track(
        'batch',
        undoStep(params => fonts.during(async () => batch(params))),
      ),
    ),
  );

  return handlers;
};
