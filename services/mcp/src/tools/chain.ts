import type { LibrediApi } from "@libredi/api-client";
import { ifThere, type Said, say } from "../tool.ts";
import type { Step } from "./review.ts";

/** A mapping version, as a flow or a call names it. */
export interface Chained {
  readonly mappingId: string;
  readonly version: number;
}
export type Reader = Pick<LibrediApi, "getMappingVersion">;

/**
 * The versions of a chain with what is compared of their documents; undefined for one that does not
 * exist. One after the other: a document can take 5 MiB, most of it fixtures, which are not kept.
 */
export async function chainOf(
  mappings: readonly Chained[],
  api: Reader,
): Promise<(Step | undefined)[]> {
  const steps: (Step | undefined)[] = [];
  for (const { mappingId, version } of mappings) {
    const params = { id: mappingId, version: String(version) };
    const found = await ifThere(api.getMappingVersion({ params }));
    const { fields, lookups } = found?.document ?? {};
    steps.push(
      found === undefined
        ? undefined
        : { mappingId, version, status: found.status, document: { fields, lookups } },
    );
  }
  return steps;
}

export const present = (steps: readonly (Step | undefined)[]): Step[] =>
  steps.filter((step) => step !== undefined);

/** The versions of a chain that do not exist. */
export const missingVersions = (
  mappings: readonly Chained[],
  steps: readonly (Step | undefined)[],
): Said[] =>
  mappings.flatMap(({ mappingId, version }, at) =>
    steps[at] === undefined ? [say`mapping ${mappingId} has no version ${version}`] : [],
  );
