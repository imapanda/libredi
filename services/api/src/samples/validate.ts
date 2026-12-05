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
