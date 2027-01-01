import type { Mapping } from "@libredi/mapping";
import { PermanentError, UnavailableError } from "@libredi/queue";
import { Circuit, CircuitOpenError, type CircuitOptions } from "@libredi/service-kit";
import { MappingFailed, MappingInputUnreadable, type Translator } from "../pipeline/ports.ts";

/**
 * The translator does not answer, or says that it cannot work now: the document is not the cause,
 * and the job waits for the translator without spending its attempts.
 */
export class TranslatorUnavailable extends UnavailableError {
  override readonly name = "TranslatorUnavailable";
  readonly code = "TRANSLATOR_UNAVAILABLE";
}

/** The answers of a service, or of what stands in front of it, that is not able to answer now. */
const NOT_NOW = new Set([408, 429, 502, 503, 504]);

const SHA256 = /^[0-9a-f]{64}$/;

interface Answer {
  readonly output?: { readonly sha256?: unknown };
  readonly type?: string;
  readonly code?: string;
  readonly field?: string | null;
  readonly detail?: string;
  readonly title?: string;
}

/**
 * The translator service over HTTP (contracts/openapi/translator.yaml, #254): POST
 * /v1/mappings/run with the mapping and the reference of the input, the reference of the output in
 * the answer.
 *
 * - A 422 is a mapping that fails on the document (MappingFailed).
 * - No answer within `timeoutMs`, a connection refused or cut, and the statuses of {@link NOT_NOW}:
 *   TranslatorUnavailable. After a few in a row, the translator is left alone for a while and the
 *   calls fail at once (service-kit, Circuit): a translator that hangs would otherwise hold every
 *   consumer of the worker for the whole time limit of each call, and the files that do not need it
 *   would wait behind.
 * - A file that the translator cannot read: MappingInputUnreadable.
 * - Another 4xx is given up (PermanentError); anything else (a 500, a worker of the translator that
 *   the document brought down, an answer that is not the contract's) may be the document's doing:
 *   thrown to be retried, each time counted.
 */
export class HttpTranslator implements Translator {
  readonly #url: URL;
  readonly #timeoutMs: number;
  readonly #circuit: Circuit;

  constructor(
    baseUrl: string,
    timeoutMs = 30_000,
    circuit: Omit<CircuitOptions, "dependency" | "isFailure"> = {},
  ) {
    this.#url = new URL("/v1/mappings/run", baseUrl);
    this.#timeoutMs = timeoutMs;
    this.#circuit = new Circuit({
      ...circuit,
      dependency: "translator",
      isFailure: (error) =>
        !(
          error instanceof MappingFailed ||
          error instanceof MappingInputUnreadable ||
          error instanceof PermanentError
        ),
    });
  }

  /** Each mapping as JSON, written once: the worker keeps its flows, and sends them for each document. */
  readonly #json = new WeakMap<Mapping, string>();

  async runMapping(mapping: Mapping, inputSha256: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    let json = this.#json.get(mapping);
    if (json === undefined) {
      json = JSON.stringify(mapping);
      this.#json.set(mapping, json);
    }
    const body = `{"mapping":${json},"input":${JSON.stringify({ sha256: inputSha256 })}}`;
    try {
      return await this.#circuit.run(() => this.#ask(body, signal));
    } catch (error) {
      if (!(error instanceof CircuitOpenError)) throw error;
      throw new TranslatorUnavailable(error.message, { cause: error });
    }
  }

  async #ask(request: string, signal: AbortSignal | undefined): Promise<string> {
    const limit = AbortSignal.timeout(this.#timeoutMs);
    let status: number;
    let text: string;
    try {
      const answer = await fetch(this.#url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: request,
        signal: signal === undefined ? limit : AbortSignal.any([limit, signal]),
      });
      status = answer.status;
      text = await answer.text();
    } catch (error) {
      // The job must stop: that is its own failure, whatever the translator was doing.
      signal?.throwIfAborted();
      throw new TranslatorUnavailable(
        limit.aborted
          ? `the translator did not answer within ${this.#timeoutMs} ms`
          : "the translator cannot be reached, or cut its answer short",
        { cause: error },
      );
    }
    const body = objectIn(text);
    const sha256 = body.output?.sha256;
    if (status === 200 && typeof sha256 === "string" && SHA256.test(sha256)) return sha256;
    if (status === 422) {
      throw new MappingFailed(
        body.code ?? "MAPPING_FAILED",
        body.field ?? null,
        body.detail ?? body.title ?? "The mapping failed.",
      );
    }
    const said = `the translator answered ${status}: ${body.detail ?? body.title ?? "no detail"}`;
    if (status === 404 || body.type?.endsWith("archive-corrupted") === true) {
      throw new MappingInputUnreadable(said);
    }
    if (NOT_NOW.has(status) && body.type?.endsWith("worker-failed") !== true) {
      throw new TranslatorUnavailable(said);
    }
    // A request the translator refuses (400, 413...) is refused the same way next time: given up
    // at once.
    if (status >= 400 && status < 500) throw new PermanentError(said);
    throw new Error(said);
  }
}

/** The JSON object of an answer, or an empty one when it is something else. */
function objectIn(text: string): Answer {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Answer) : {};
  } catch {
    return {};
  }
}
