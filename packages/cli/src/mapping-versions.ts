import { ApiError, type LibrediApi } from "@libredi/api-client";

type Page = Awaited<ReturnType<LibrediApi["listMappingVersions"]>>;

/** Versions asked for at a time: the most the api gives. */
const PAGE = "100";

/**
 * The versions of a mapping, newest first, page after page, without their documents: read the one
 * you need with `getMappingVersion`. An instance from before the pages gives them all at once.
 */
export async function* mappingVersions(
  api: Pick<LibrediApi, "listMappingVersions">,
  mappingId: string,
): AsyncGenerator<Page["items"][number]> {
  let cursor: string | undefined;
  do {
    const page: Partial<Page> = await api.listMappingVersions({
      params: { id: mappingId },
      query: { limit: PAGE, ...(cursor === undefined ? {} : { cursor }) },
    });
    yield* page.items ?? [];
    const next = page.nextCursor ?? undefined;
    // Each page starts lower than the one before: another answer would never end.
    if (next !== undefined && cursor !== undefined && !(Number(next) < Number(cursor))) {
      throw new ApiError(
        "The versions of the mapping cannot be read: the pages do not move on.",
        502,
      );
    }
    cursor = next;
  } while (cursor !== undefined);
}
