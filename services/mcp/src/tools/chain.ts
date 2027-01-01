import type { LibrediApi } from "@libredi/api-client";
import { ifThere, type Said, say } from "../tool.ts";
import type { Step } from "./review.ts";

/** A mapping version, as a flow or a call names it. */
export interface Chained {
  readonly mappingId: string;
  readonly version: number;
}
export type Reader = Pick<LibrediApi, "getMappingVersion">;

/** The versions of a chain with their documents; undefined for one that does not exist. */
export const chainOf = (mappings: readonly Chained[], api: Reader): Promise<(Step | undefined)[]> =>
  Promise.all(
    mappings.map(({ mappingId, version }) =>
      ifThere(api.getMappingVersion({ params: { id: mappingId, version: String(version) } })),
    ),
  );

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
