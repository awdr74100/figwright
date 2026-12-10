import type { UpdateCollectionResult } from '@figwright/shared';

import type { SandboxToolHandler } from '../dispatcher.js';
import { putBackOnFailure } from './put-back.js';

/** One validated mode rename: the id is known to exist on the collection it came with. */
interface ModeRename {
  modeId: string;
  name: string;
}

/**
 * Validate the `modes` argument against the collection it targets, before anything is written.
 *
 * Renaming is one `renameMode` call per mode, so an id that turns out not to exist partway through
 * would leave the collection half renamed — and the caller could not tell which half landed, since
 * the error names only the id that failed. Checking every id up front against `collection.modes` is
 * what keeps the failure atomic, the same reason a batch validates its whole op list before
 * mutating anything.
 *
 * A repeated id is refused rather than resolved: "last one wins" is a rule the caller never asked
 * for, and a duplicate means the two entries disagree about what that mode should be called.
 */
const parseModes = (raw: unknown, collection: VariableCollection): ModeRename[] => {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new TypeError('update_variable_collection: modes must be an array');
  }
  const seen = new Set<string>();
  return raw.map((entry, i) => {
    const m = (entry ?? {}) as { modeId?: unknown; name?: unknown };
    if (typeof m.modeId !== 'string') {
      throw new TypeError(`update_variable_collection: modes[${i}].modeId must be a string`);
    }
    if (typeof m.name !== 'string' || m.name.length === 0) {
      throw new TypeError(
        `update_variable_collection: modes[${i}].name must be a non-empty string`,
      );
    }
    if (!collection.modes.some(mode => mode.modeId === m.modeId)) {
      throw new Error(
        `update_variable_collection: collection "${collection.name}" has no mode ${m.modeId}`,
      );
    }
    if (seen.has(m.modeId)) {
      throw new Error(`update_variable_collection: modes names ${m.modeId} more than once`);
    }
    seen.add(m.modeId);
    return { modeId: m.modeId, name: m.name };
  });
};

/** Run one put-back step; a failure is reported afterwards as what still differs. */
const attempt = (step: () => void): void => {
  try {
    step();
  } catch {
    // Reported as what still differs.
  }
};

/**
 * Rename a collection without the side effect Figma attaches to the write: setting
 * `collection.name` — even to the name it already has — resets `hiddenFromPublishing` to true
 * (measured 2026-11-20; no other collection or variable write touches it). Renaming through
 * Figwright used to take a published collection out of the library without a word. The flag is put
 * back as it was, and a name the collection already has is not written at all.
 */
export const renameCollection = (collection: VariableCollection, name: string): void => {
  if (collection.name === name) return;
  const hidden = collection.hiddenFromPublishing;
  collection.name = name;
  if (collection.hiddenFromPublishing !== hidden) collection.hiddenFromPublishing = hidden;
};

/**
 * Rename a variable collection and/or its modes.
 *
 * Renaming changes no id, which is the whole point: a mis-named collection can be corrected in
 * place, where deleting and recreating it would mint a new id and take its variables and modes with
 * it. Both arguments are optional and an empty call is a no-op that reports the current state, the
 * same shape the style update handlers use.
 *
 * Whether two modes may end up sharing a name is Figma's call, not this handler's: `renameMode`
 * accepts a name already in use (measured 2026-09-24), so refusing it here would be stricter than
 * the editor itself. A repeated mode _id_ is a different matter — see {@link parseModes}.
 */
export const createUpdateVariableCollectionHandler =
  (figmaCtx: typeof figma): SandboxToolHandler =>
  async params => {
    const p = (params ?? {}) as {
      collectionId?: unknown;
      name?: unknown;
      modes?: unknown;
      hiddenFromPublishing?: unknown;
    };
    if (typeof p.collectionId !== 'string') {
      throw new TypeError('update_variable_collection: collectionId must be a string');
    }
    if (p.name !== undefined && (typeof p.name !== 'string' || p.name.length === 0)) {
      throw new TypeError('update_variable_collection: name must be a non-empty string');
    }
    if (p.hiddenFromPublishing !== undefined && typeof p.hiddenFromPublishing !== 'boolean') {
      throw new TypeError('update_variable_collection: hiddenFromPublishing must be a boolean');
    }

    const collection = await figmaCtx.variables.getVariableCollectionByIdAsync(p.collectionId);
    if (collection === null) {
      throw new Error(`update_variable_collection: collection ${p.collectionId} not found`);
    }

    const renames = parseModes(p.modes, collection);

    // Figma can refuse a mode name after the collection and the modes before it were renamed
    // (measured: 41 ASCII characters, 40 CJK characters and 20 emoji were each refused as "cannot
    // exceed 40 characters", where 40 ASCII characters were taken). A refusal puts back every name
    // and the publishing flag as they were, and rethrows.
    const before = {
      name: collection.name,
      hidden: collection.hiddenFromPublishing,
      modes: collection.modes.map(mode => ({ modeId: mode.modeId, name: mode.name })),
    };
    await putBackOnFailure(
      () => {
        if (typeof p.name === 'string') renameCollection(collection, p.name);
        for (const rename of renames) collection.renameMode(rename.modeId, rename.name);
        // Last, so a name Figma refuses above leaves it unwritten.
        if (
          typeof p.hiddenFromPublishing === 'boolean' &&
          collection.hiddenFromPublishing !== p.hiddenFromPublishing
        ) {
          collection.hiddenFromPublishing = p.hiddenFromPublishing;
        }
      },
      () => {
        // Each step on its own, so one Figma refuses cannot keep the rest from going back; what
        // still differs is named below.
        attempt(() => renameCollection(collection, before.name));
        for (const mode of before.modes) {
          const now = collection.modes.find(m => m.modeId === mode.modeId);
          if (now !== undefined && now.name !== mode.name) {
            attempt(() => collection.renameMode(mode.modeId, mode.name));
          }
        }
        if (collection.hiddenFromPublishing !== before.hidden) {
          attempt(() => {
            collection.hiddenFromPublishing = before.hidden;
          });
        }
        const left = [
          ...(collection.name === before.name ? [] : ['its name']),
          ...before.modes
            .filter(
              mode => collection.modes.find(m => m.modeId === mode.modeId)?.name !== mode.name,
            )
            .map(mode => `mode ${mode.modeId}'s name`),
          ...(collection.hiddenFromPublishing === before.hidden ? [] : ['hiddenFromPublishing']),
        ];
        return left.length === 0
          ? undefined
          : `${left.join(', ')} ${left.length === 1 ? 'still differs' : 'still differ'}`;
      },
      'collection',
    );

    const result: UpdateCollectionResult = {
      ok: true,
      collectionId: collection.id,
      name: collection.name,
      modes: collection.modes.map(mode => ({ modeId: mode.modeId, name: mode.name })),
    };
    if (typeof p.hiddenFromPublishing === 'boolean') {
      result.hiddenFromPublishing = collection.hiddenFromPublishing;
    }
    return result;
  };
