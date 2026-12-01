import { type ValidationReport, validate } from "@libredi/edifact";
import type { SampleLibrary } from "./library.ts";

/** Largest sample, in bytes once decoded: a sample is a file to try, not a production batch. */
export const MAX_SAMPLE_BYTES = 1024 * 1024;
/** Issues given back; all are counted. */
export const MAX_SAMPLE_ISSUES = 100;

/** Overrides named that the deployment does not have (HTTP 422). */
export class UnknownOverrides extends Error {
  override readonly name = "UnknownOverrides";
  readonly statusCode = 422;
}

/** A sample that is not base64, or too large (HTTP 422). */
export class InvalidSample extends Error {
  override readonly name = "InvalidSample";
  readonly statusCode = 422;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function decodeSample(content: string): Uint8Array {
  if (!BASE64.test(content) || content.length % 4 !== 0) {
    throw new InvalidSample("The sample is not base64.");
  }
  const bytes = Buffer.from(content, "base64");
  if (bytes.byteLength > MAX_SAMPLE_BYTES) {
    throw new InvalidSample(`A sample is at most ${MAX_SAMPLE_BYTES} bytes.`);
  }
  return new Uint8Array(bytes);
}

export interface SampleValidation {
  readonly report: ValidationReport;
  /** The directories the deployment has a registry of, such as `D.96A (UN)`. */
  readonly registries: readonly string[];
  readonly overrides: readonly string[];
}

/** Validates a sample with @libredi/edifact, against the library and the overrides it names. */
export function validateSample(
  library: SampleLibrary,
  bytes: Uint8Array,
  named: readonly string[],
): SampleValidation {
  const missing = named.filter((name) => !library.overrides.has(name));
  if (missing.length > 0) {
    throw new UnknownOverrides(
      `No partner overrides are named ${missing.join(", ")}. Known: ${[...library.overrides.keys()].join(", ") || "none"}.`,
    );
  }
  const report = validate(bytes, {
    maxIssues: MAX_SAMPLE_ISSUES,
    registries: library.registries,
    overrides: named.map(
      (name) =>
        library.overrides.get(name) as NonNullable<ReturnType<typeof library.overrides.get>>,
    ),
  });
  return {
    report,
    registries: library.registries.map(
      ({ directory }) => `${directory.version}.${directory.release} (${directory.agency})`,
    ),
    overrides: [...named],
  };
}
