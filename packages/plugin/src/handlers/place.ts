import type { CreateResult, PageRef } from '@figwright/shared';

/** How a result names a page the call did not choose. */
export const pageRefOf = (page: PageNode): PageRef => ({ id: page.id, name: page.name });

/**
 * Append a freshly-created node to the given parent (or the current page when parentId is omitted).
 * A failed create never litters the document: on a parent that is missing, holds no children or
 * cannot be looked up, and on one that refuses this child — a component set takes only components,
 * an instance takes no new layers (measured: `appendChild` throws "Cannot move node") — the new
 * node is removed. Figma puts a created node on the current page before it is placed, so a refused
 * move used to leave it there.
 *
 * Resolves to what the create reports about the place: the page, when the caller named no parent.
 * The current page is not always the one the caller expects — a navigate_to_page that timed out
 * leaves it where it was, and a create queued behind it lands there and answers ok.
 */
export const placeNode = async (
  figmaCtx: typeof figma,
  node: SceneNode,
  parentId: unknown,
  tool: string,
): Promise<Pick<CreateResult, 'page'>> => {
  const page = figmaCtx.currentPage;
  let parent: BaseNode | null = page;
  if (typeof parentId === 'string') {
    try {
      parent = await figmaCtx.getNodeByIdAsync(parentId);
    } catch (error) {
      // The lookup itself can fail: FigJam timed out on an id the file does not have (measured).
      node.remove();
      throw error;
    }
    if (parent === null || !('appendChild' in parent)) {
      node.remove();
      throw new Error(`${tool}: parent ${parentId} not found or cannot contain children`);
    }
  }
  try {
    (parent as BaseNode & ChildrenMixin).appendChild(node);
  } catch (error) {
    node.remove();
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${tool}: ${reason} (the new layer was removed)`, { cause: error });
  }
  return typeof parentId === 'string' ? {} : { page: pageRefOf(page) };
};
