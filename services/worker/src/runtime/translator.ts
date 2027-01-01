import { setTimeout as sleep } from "node:timers/promises";
import type { Mapping } from "@libredi/mapping";
import { Outage, PermanentError, UnavailableError } from "@libredi/queue";
import { Circuit, CircuitOpenError, type CircuitOptions, type Verdict } from "@libredi/service-kit";
import { MappingFailed, MappingInputUnreadable, type Translator } from "../pipeline/ports.ts";

/**
 * The translator does not answer, or says that it cannot work now: the document is not the cause,
 * and the job waits for the translator without spending its attempts.
 */
export class TranslatorUnavailable extends UnavailableError {
  override readonly name = "TranslatorUnavailable";
}

/**
 * The translator has as many calls as it takes, and says so: it works, at its capacity. The worker
 * waits a little for a place; a job that finds none comes back in seconds, whatever its age, so that
 * the translator never runs out of work while a backlog waits.
 */
export class TranslatorBusy extends UnavailableError {
  override readonly name = "TranslatorBusy";

  constructor(message: string) {
    super(message, { downForSeconds: 0 });
  }
}

/** How long a call waits for a place in all, in milliseconds, and before its first new try. */
const PLACE_MS = { all: 5_000, first: 100 };

/**
 * The call was accepted and never answered: the translator stopped, was cut off or is stuck, which
 * the document itself may have caused. The job is tried again, and its attempts count.
 */
export class TranslatorInterrupted extends Error {
  override readonly name = "TranslatorInterrupted";
}

/** The answers of a service, or of what stands in front of it, that is not able to answer now. */
const NOT_NOW = new Set([408, 429, 502, 503, 504]);

/** Errors of a call that never reached the translator: whatever the document, it is not the cause. */
const NEVER_SENT = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EHOSTDOWN",
  "ENETDOWN",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const SHA256 = /^[0-9a-f]{64}$/;
/** The problems of the contract, as the translator itself writes them. */
const PROBLEM = "urn:libredi:problem:";

/** How long the translator has at most to answer its health check, after a call it did not answer. */
const HEALTH_MS = 2_000;

interface Answer {
  readonly output?: { readonly sha256?: unknown };
  readonly type?: unknown;
  readonly code?: string;
  readonly field?: string | null;
  readonly detail?: string;
  readonly title?: string;
}

export interface TranslatorOptions extends Omit<CircuitOptions, "dependency" | "judge"> {
  /** For the tests: how long a call waits for a place. */
  readonly place?: typeof PLACE_MS;
}

/**
 * The translator service over HTTP (contracts/openapi/translator.yaml, #254): POST
 * /v1/mappings/run with the mapping and the reference of the input, the reference of the output in
 * the answer.
 *
 * - A 422 is a mapping that fails on the document (MappingFailed).
 * - A 503 `overloaded` is a translator at its capacity: the call is made again a few times, a little
 *   later each time, then the job comes back in seconds (TranslatorBusy). It works, so it is never
 *   left alone for that.
 * - **No document can be the cause** (TranslatorUnavailable): a connection refused, the statuses of
 *   {@link NOT_NOW}, a refusal that is not the translator's own (a proxy, another service), no
 *   answer within `timeoutMs` from a translator that does not answer its health check either. After
 *   a few in a row, the translator is left alone for a while and the calls fail at once
 *   (service-kit, Circuit): a translator that hangs would otherwise hold every consumer of the worker
 *   for the whole time limit of each call, and the files that do not need it would wait behind.
 * - **The document may be the cause**, and each attempt counts, so that it cannot come back for days:
 *   a connection cut before the answer, no answer from a translator that answers its health check
 *   (TranslatorInterrupted, which also leaves the translator alone when several calls in a row end
 *   so); a 500, a mapping worker that stopped, an answer that is not the contract's (no reason to
 *   stop the calls of the other documents).
 * - A file that the translator cannot read: MappingInputUnreadable.
 * - A refusal of the request by the translator (400, 413...) is given up (PermanentError).
 */
export class HttpTranslator implements Translator {
  readonly #url: URL;
  readonly #health: URL;
  readonly #timeoutMs: number;
  readonly #circuit: Circuit;
  readonly #outage: Outage;
  readonly #place: typeof PLACE_MS;

  constructor(baseUrl: string, timeoutMs = 30_000, { place, ...circuit }: TranslatorOptions = {}) {
    this.#place = place ?? PLACE_MS;
    this.#outage = new Outage(circuit.now);
    this.#url = new URL("/v1/mappings/run", baseUrl);
    this.#health = new URL("/healthz", baseUrl);
    this.#timeoutMs = timeoutMs;
    this.#circuit = new Circuit({ ...circuit, dependency: "translator", judge });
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
    const until = performance.now() + this.#place.all;
    for (let wait = this.#place.first; ; wait *= 2) {
      try {
        const sha256 = await this.#circuit.run(() => this.#ask(body, signal));
        this.#outage.over();
        return sha256;
      } catch (error) {
        if (error instanceof Stopped) throw error.reason;
        // With some chance in it: those refused together do not come back together.
        const pause = wait * (0.5 + Math.random());
        if (!(error instanceof TranslatorBusy) || performance.now() + pause > until) {
          throw this.#told(error);
        }
        await sleep(pause, undefined, signal === undefined ? {} : { signal }).catch(() => {});
        signal?.throwIfAborted();
      }
    }
  }

  /** The error of a call as the job gets it: an outage says how long it has lasted. */
  #told(error: unknown): unknown {
    if (error instanceof CircuitOpenError || error instanceof TranslatorUnavailable) {
      return new TranslatorUnavailable(error.message, {
        cause: error instanceof CircuitOpenError ? error : error.cause,
        downForSeconds: this.#outage.lasts(),
      });
    }
    if (error instanceof TranslatorInterrupted) this.#outage.lasts();
    else this.#outage.over();
    return error;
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
      if (signal?.aborted === true) throw new Stopped(signal.reason);
      throw await this.#unanswered(error, limit.aborted);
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
    const problem =
      typeof body.type === "string" && body.type.startsWith(PROBLEM)
        ? body.type.slice(PROBLEM.length)
        : undefined;
    if (problem === "archive-object-not-found" || problem === "archive-corrupted") {
      throw new MappingInputUnreadable(said);
    }
    if (problem === "overloaded") throw new TranslatorBusy(said);
    if (NOT_NOW.has(status) && problem !== "worker-failed") throw new TranslatorUnavailable(said);
    if (status >= 400 && status < 500) {
      // A request the translator refuses is refused the same way next time. A refusal of something
      // else (a proxy, another service at its address) is met by every document.
      throw problem === undefined ? new TranslatorUnavailable(said) : new PermanentError(said);
    }
    throw new Error(said);
  }

  /** What a call that got no answer says: whether the document can be the cause. */
  async #unanswered(cause: unknown, timedOut: boolean): Promise<Error> {
    if (timedOut) {
      const waited = `the translator did not answer within ${this.#timeoutMs} ms`;
      return (await this.#isWell())
        ? new TranslatorInterrupted(`${waited}, though it answers its health check`, { cause })
        : new TranslatorUnavailable(waited, { cause });
    }
    const code = (cause as { cause?: { code?: unknown } }).cause?.code;
    return typeof code === "string" && NEVER_SENT.has(code)
      ? new TranslatorUnavailable(`the translator cannot be reached (${code})`, { cause })
      : new TranslatorInterrupted("the translator cut the call before its answer", { cause });
  }

  async #isWell(): Promise<boolean> {
    try {
      const limit = AbortSignal.timeout(Math.min(HEALTH_MS, this.#timeoutMs));
      const answer = await fetch(this.#health, { signal: limit });
      await answer.body?.cancel();
      return answer.ok;
    } catch {
      return false;
    }
  }
}

/** The job must stop: its own reason, whatever the translator was doing. */
class Stopped extends Error {
  readonly reason: unknown;

  constructor(reason: unknown) {
    super("the job must stop");
    this.reason = reason;
  }
}

/** What an error of a call says of the translator, for its circuit. */
function judge(error: unknown): Verdict {
  if (error instanceof Stopped) return "unknown";
  return error instanceof TranslatorUnavailable || error instanceof TranslatorInterrupted
    ? "failure"
    : "answer";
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
