import { JobTypes } from "../src/jobs.ts";

export const CHAOS_QUEUE = "chaos";

/** The lease of a job, in seconds: short, so that the jobs of a killed replica come back soon. */
export const LEASE_SECONDS = 2;

/** Attempts of a job: enough that a job killed by chance is never given up, few enough to end. */
export const MAX_ATTEMPTS = 10;

/**
 * What a job does to its replica: `touch` records its effect; `poison` kills it, each time; `fails`
 * throws, each time; `refused` cannot ever work. The last three are cured once the table
 * `chaos_fixed` exists, and then record their effect as the first.
 */
export const KINDS = ["touch", "poison", "fails", "refused"] as const;
export type Kind = (typeof KINDS)[number];

/**
 * How the letter of each kind that is given up may begin. The last attempt of a job that fails can
 * be one in which its replica was killed: it is then given up for having been read too often.
 */
export const CAUSES: Readonly<Record<Exclude<Kind, "touch">, readonly string[]>> = {
  poison: ["poison: read"],
  fails: ["Error: always fails", "poison: read"],
  refused: ["PermanentError: refused"],
};

export const chaosTypes = new JobTypes([
  {
    type: "chaos.touch",
    version: 1,
    payloadSchema: {
      type: "object",
      required: ["kind"],
      properties: { kind: { enum: KINDS } },
      additionalProperties: false,
    },
  },
]);
