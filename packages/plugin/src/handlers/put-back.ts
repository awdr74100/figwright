const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Run a call's writes so a refusal part-way leaves nothing behind: on a failure, put back what the
 * call already changed and rethrow the same error. `putBack` is null when the snapshot it needs
 * could not be taken — the call then fails as it always did, never on account of the snapshot.
 *
 * When the put-back resolves to a note (a grid's tracks this session could no longer read, a text
 * run it could not restore), or itself fails, the error says so after Figma's own words — never a
 * clean refusal over a half-written node. The original error stays the `cause`, so an editor's own
 * refusal (Dev Mode's "read-only mode") is still recognised under it.
 */
export const putBackOnFailure = async (
  writes: () => Promise<void> | void,
  putBack: (() => Promise<string | undefined> | string | undefined) | null,
  what: string,
): Promise<void> => {
  try {
    await writes();
  } catch (error) {
    if (putBack === null) throw error;
    let note: string | undefined;
    try {
      note = await putBack();
    } catch (putBackError) {
      // The call's own failure is the cause — it is what the agent has to act on.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(
        `${messageOf(error)} — and the ${what} could not be put back: ${messageOf(putBackError)}`,
        { cause: error },
      );
    }
    if (note !== undefined) {
      throw new Error(`${messageOf(error)} — the ${what} was put back, except: ${note}`, {
        cause: error,
      });
    }
    throw error;
  }
};
