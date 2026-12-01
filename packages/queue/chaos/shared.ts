import { JobTypes } from "../src/jobs.ts";

export const CHAOS_QUEUE = "chaos";

/** The lease of a job, in seconds: short, so that the jobs of a killed replica come back soon. */
export const LEASE_SECONDS = 2;

export const chaosTypes = new JobTypes([
  {
    type: "chaos.touch",
    version: 1,
    payloadSchema: { type: "object", additionalProperties: false },
  },
]);
