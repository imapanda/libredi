import type { LibrediApi } from "@libredi/api-client";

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
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
}
