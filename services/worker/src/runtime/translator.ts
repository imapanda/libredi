import { setTimeout as sleep } from "node:timers/promises";
import { canonicalSide } from "@libredi/contracts/canonical-check";
import type { Mapping } from "@libredi/mapping";
import { PermanentError } from "@libredi/queue";
import { unlessAborted } from "../pipeline/in-parallel.ts";
import { MappingFailed, type Translator } from "../pipeline/ports.ts";

/**
 * How long a call waits in all for a translator that is too busy to take it, in milliseconds:
 * then it fails, and the job is retried. Well within the time limit of a job (5 minutes).
 */
const PATIENCE_MS = 60_000;
/** The longest wait the translator is given before such a call, in seconds. */
const MOST_WAIT_SECONDS = 5;

/**
 * How long a translator that is too busy asks to be left alone, in milliseconds (its
 * `Retry-After`), with as much again at random, so that those it refused together do not come back
 * together. Undefined for any other answer.
 */
function busyFor(answer: Response, type: unknown): number | undefined {
  const busy =
    answer.status === 429 || (answer.status === 503 && type === "urn:libredi:problem:overloaded");
  const asked = answer.headers.get("retry-after");
  if (!busy || asked === null || !/^\d{1,5}$/.test(asked)) return undefined;
  return Math.min(Number(asked), MOST_WAIT_SECONDS) * 1000 * (1 + Math.random());
}

/**
 * The translator service over HTTP (contracts/openapi/translator.yaml, #254): POST
 * /v1/mappings/run with the mapping and the reference of the input, the reference of the output in
 * the answer. A 422 is a mapping that fails on the document; another 4xx but 408 and 429 is given
 * up (PermanentError); anything else (503, a network failure, a timeout) is thrown to be retried.
 * So is an answer that does not say the canonical document was checked (#638): a translator of an
 * earlier release, during a rolling upgrade, which the next try may not meet.
 * A translator that has all the calls it takes at once is not a failure: the call waits as it asks,
 * then is made again, for {@link PATIENCE_MS} at most. The other calls of the worker wait with it:
 * if they went on, each place would be taken again at once by the next of them, and the call that
 * waits could find none for ever.
 */
export class HttpTranslator implements Translator {
  readonly #url: URL;
  readonly #timeoutMs: number;
  readonly #pause: (ms: number) => Promise<unknown>;
  /** While the translator asked to be left alone. */
  #rest: Promise<unknown> | undefined;

  constructor(
    baseUrl: string,
    timeoutMs = 30_000,
    pause: (ms: number) => Promise<unknown> = sleep,
  ) {
    this.#url = new URL("/v1/mappings/run", baseUrl);
    this.#timeoutMs = timeoutMs;
    this.#pause = pause;
  }

  /** Each mapping as JSON, written once: the worker keeps its flows, and sends them for each document. */
  readonly #json = new WeakMap<Mapping, string>();

  async runMapping(mapping: Mapping, inputSha256: string, signal?: AbortSignal): Promise<string> {
    let waited = 0;
    for (;;) {
      while (this.#rest !== undefined) await unlessAborted(this.#rest, signal);
      const given = await this.#ask(mapping, inputSha256, waited < PATIENCE_MS, signal);
      if (typeof given === "string") return given;
      waited += given.busyFor;
      this.#rest ??= this.#pause(given.busyFor).finally(() => {
        this.#rest = undefined;
      });
    }
  }

  /** The output of one call, or how long to wait before the next when `again` is allowed. */
  async #ask(
    mapping: Mapping,
    inputSha256: string,
    again: boolean,
    signal: AbortSignal | undefined,
  ): Promise<string | { readonly busyFor: number }> {
    let json = this.#json.get(mapping);
    if (json === undefined) {
      json = JSON.stringify(mapping);
      this.#json.set(mapping, json);
    }
    const answer = await fetch(this.#url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: `{"mapping":${json},"input":${JSON.stringify({ sha256: inputSha256 })}}`,
      signal:
        signal === undefined
          ? AbortSignal.timeout(this.#timeoutMs)
          : AbortSignal.any([AbortSignal.timeout(this.#timeoutMs), signal]),
    });
    const body = (await answer.json().catch(() => ({}))) as {
      output?: { sha256?: string };
      canonical?: { documentType?: unknown; schemaVersion?: unknown };
      type?: string;
      code?: string;
      field?: string | null;
      detail?: string;
      title?: string;
    };
    if (answer.status === 200 && typeof body.output?.sha256 === "string") {
      const canonical = canonicalSide(mapping);
      if (
        canonical?.side === "output" &&
        (body.canonical?.documentType !== canonical.documentType ||
          body.canonical.schemaVersion !== canonical.schemaVersion)
      ) {
        throw new Error(
          "the translator did not check the canonical document it gave: it is of an earlier release than the worker, upgrade it",
        );
      }
      return body.output.sha256;
    }
    if (answer.status === 422) {
      throw new MappingFailed(
        body.code ?? "MAPPING_FAILED",
        body.field ?? null,
        body.detail ?? body.title ?? "The mapping failed.",
      );
    }
    const wait = busyFor(answer, body.type);
    if (again && wait !== undefined) return { busyFor: wait };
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
