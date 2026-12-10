import type { MutateResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';

/** The mask types Figma takes (its MaskType; measured: each taken, GEOMETRY refused). */
const MASK_TYPES: ReadonlySet<string> = new Set(['ALPHA', 'VECTOR', 'LUMINANCE']);

export const createSetMaskHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as { nodeId?: unknown; isMask?: unknown; maskType?: unknown };
    if (typeof p.nodeId !== 'string') throw new TypeError('set_mask: nodeId must be a string');
    if (typeof p.isMask !== 'boolean') throw new TypeError('set_mask: isMask must be a boolean');
    const node = await figmaCtx.getNodeByIdAsync(p.nodeId);
    if (node === null || !('isMask' in node)) {
      throw new Error(`set_mask: node ${p.nodeId} not found or cannot be a mask`);
    }
    // maskType only matters while masking; set it when enabling and the node exposes it. Figma takes
    // only these three, so anything else is refused before isMask is written — refused after it,
    // the node was left a mask (measured on main, where the schema offered a GEOMETRY Figma has
    // never had).
    const setsType = p.isMask && typeof p.maskType === 'string' && 'maskType' in node;
    if (setsType && !MASK_TYPES.has(p.maskType as string)) {
      throw new TypeError('set_mask: maskType must be ALPHA, VECTOR or LUMINANCE');
    }
    (node as { isMask: boolean }).isMask = p.isMask;
    if (setsType) (node as { maskType: MaskType }).maskType = p.maskType as MaskType;
    const result: MutateResult = { ok: true, nodeId: node.id };
    return result;
  };
