import type { Mapping } from "@libredi/mapping";
import { PermanentError } from "@libredi/queue";
import { propagationHeaders } from "@libredi/service-kit";
import { MappingFailed, type Translator } from "../pipeline/ports.ts";

/**
 * The translator service over HTTP (contracts/openapi/translator.yaml, #254): POST
 * /v1/mappings/run with the mapping and the reference of the input, the reference of the output in
 * the answer. A 422 is a mapping that fails on the document; another 4xx but 408 and 429 is given
 * up (PermanentError); anything else (503, a network failure, a timeout) is thrown to be retried.
 */
export class HttpTranslator implements Translator {
  readonly #url: URL;
  readonly #timeoutMs: number;

  constructor(baseUrl: string, timeoutMs = 30_000) {
    this.#url = new URL("/v1/mappings/run", baseUrl);
    this.#timeoutMs = timeoutMs;
  }

  /** Each mapping as JSON, written once: the worker keeps its flows, and sends them for each document. */
  readonly #json = new WeakMap<Mapping, string>();

  async runMapping(mapping: Mapping, inputSha256: string): Promise<string> {
    let json = this.#json.get(mapping);
    if (json === undefined) {
      json = JSON.stringify(mapping);
      this.#json.set(mapping, json);
    }
    const answer = await fetch(this.#url, {
      method: "POST",
      // With the trace and the message of the job, which the translator's log lines then carry.
      headers: { "content-type": "application/json", ...propagationHeaders() },
      body: `{"mapping":${json},"input":${JSON.stringify({ sha256: inputSha256 })}}`,
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    const body = (await answer.json().catch(() => ({}))) as {
      output?: { sha256?: string };
      code?: string;
      field?: string | null;
      detail?: string;
      title?: string;
    };
    if (answer.status === 200 && typeof body.output?.sha256 === "string") return body.output.sha256;
    if (answer.status === 422) {
      throw new MappingFailed(
        body.code ?? "MAPPING_FAILED",
        body.field ?? null,
        body.detail ?? body.title ?? "The mapping failed.",
      );
    }
    const text = `the translator answered ${answer.status}: ${body.detail ?? body.title ?? "no detail"}`;
    // A request the translator refuses (400, 413...) is refused the same way next time: given up
    // at once. A timeout (408), a limit (429) and a failure of the service (5xx) are retried.
    if (
      answer.status >= 400 &&
      answer.status < 500 &&
      answer.status !== 408 &&
      answer.status !== 429
    ) {
      throw new PermanentError(text);
    }
    throw new Error(text);
  }
}
