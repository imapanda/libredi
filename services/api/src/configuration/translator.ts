import { FilesystemArchive } from "@libredi/archive";
import { diffJson, type Mapping } from "@libredi/mapping";
import { propagationHeaders } from "@libredi/service-kit";
import {
  describeDifference,
  type Fixture,
  type FixtureResult,
  type FixtureRunner,
  FixturesBusy,
} from "./mappings.ts";

/**
 * Runs the fixtures of a mapping in the translator, over its REST interface
 * (`contracts/openapi/translator.yaml`), instead of in the api's own process. The api and the
 * translator exchange files through the archive they share: the input of a fixture is put there by
 * the api, named by its SHA-256, and the translator answers with the reference of the output, which
 * the api reads back and compares with the expected document.
 */

/** The part of the archive that the runner needs; `@libredi/archive`'s `Archive` is one. */
export interface FixtureArchive {
  put(content: Uint8Array): Promise<{ sha256: string }>;
  get(sha256: string): Promise<Uint8Array>;
}

/**
 * The translator cannot say whether the fixtures pass: it does not answer, is busy, or the api and
 * it do not see the same archive. Promotion is refused with a 503 (never passed), and the message
 * says why, to the person who promotes.
 */
export class TranslatorUnavailable extends Error {
  override readonly name = "TranslatorUnavailable";
  readonly statusCode = 503;
  /** The message is written for the person who promotes: the problem document shows it. */
  readonly expose = true;
  constructor(reason: string, options?: ErrorOptions) {
    super(`The translator cannot run the fixtures, so nothing is promoted: ${reason}`, options);
  }
}

/**
 * The archive in a directory (`FilesystemArchive`), opened at the first call and again at the next
 * one after a failure to open it: an api whose volume is not there yet starts and answers, and
 * refuses the promotions, with a message that says why, until it is.
 */
export function directoryArchive(root: string): FixtureArchive {
  let opened: Promise<FilesystemArchive> | undefined;
  const open = (): Promise<FilesystemArchive> => {
    opened ??= FilesystemArchive.open(root).catch((error: unknown) => {
      opened = undefined;
      throw error;
    });
    return opened;
  };
  return {
    put: async (content) => (await open()).put(content),
    get: async (sha256) => (await open()).get(sha256),
  };
}

export interface TranslatorFixtureRunnerOptions {
  /** Where the translator listens, such as `http://translator:8080`. */
  readonly url: string;
  /** The archive that the translator reads and writes. */
  readonly archive: FixtureArchive;
  /** Time for one call to the translator, in milliseconds. Default 10 000. */
  readonly timeoutMs?: number;
  /** Tries for a call that fails for a reason that may pass (a 503, a network error). Default 3. */
  readonly attempts?: number;
  /** Pause between two tries, in milliseconds, when the translator does not say. Default 250. */
  readonly retryDelayMs?: number;
  /** Mapping documents whose fixtures may run or wait at once; more get FixturesBusy. Default 4. */
  readonly maxPending?: number;
  /** For the tests. */
  readonly fetch?: typeof fetch;
}

/** The answer of the translator to a call that did not succeed, as far as the runner reads it. */
interface Problem {
  readonly type?: string;
  readonly detail?: string;
  readonly code?: string;
  readonly field?: string | null;
}

type Outcome =
  | { readonly kind: "output"; readonly sha256: string }
  | { readonly kind: "mapping-failed"; readonly message: string }
  | { readonly kind: "retry"; readonly reason: string; readonly afterMs: number | undefined };

const SHA256 = /^[0-9a-f]{64}$/;

export class TranslatorFixtureRunner implements FixtureRunner {
  readonly #url: string;
  readonly #archive: FixtureArchive;
  readonly #timeoutMs: number;
  readonly #attempts: number;
  readonly #retryDelayMs: number;
  readonly #maxPending: number;
  readonly #fetch: typeof fetch;
  #pending = 0;

  constructor(options: TranslatorFixtureRunnerOptions) {
    this.#url = options.url.replace(/\/+$/, "");
    this.#archive = options.archive;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#attempts = Math.max(1, options.attempts ?? 3);
    this.#retryDelayMs = options.retryDelayMs ?? 250;
    this.#maxPending = options.maxPending ?? 4;
    this.#fetch = options.fetch ?? fetch;
  }

  async run(document: Readonly<Record<string, unknown>>): Promise<FixtureResult[]> {
    if (this.#pending >= this.#maxPending) throw new FixturesBusy();
    this.#pending += 1;
    try {
      // The fixtures stay in the api: the translator reads `lookups` and `fields`, and the request
      // is limited to 1 MiB.
      const { fixtures: _fixtures, ...mapping } = document;
      const fixtures = (document["fixtures"] ?? []) as readonly Fixture[];
      const results: FixtureResult[] = [];
      for (const fixture of fixtures) {
        results.push(await this.#runFixture(mapping as unknown as Mapping, fixture));
      }
      return results;
    } finally {
      this.#pending -= 1;
    }
  }

  async #runFixture(mapping: Mapping, fixture: Fixture): Promise<FixtureResult> {
    const input = await this.#store(JSON.stringify(fixture.input));
    const outcome = await this.#call(mapping, input);
    if (outcome.kind === "mapping-failed") {
      return { name: fixture.name, passed: false, differences: [], error: outcome.message };
    }
    const output = JSON.parse(
      new TextDecoder().decode(await this.#read(outcome.sha256)),
    ) as unknown;
    const differences = diffJson(fixture.expected, output).slice(0, 20).map(describeDifference);
    return { name: fixture.name, passed: differences.length === 0, differences, error: null };
  }

  async #store(text: string): Promise<string> {
    try {
      return (await this.#archive.put(new TextEncoder().encode(text))).sha256;
    } catch (error) {
      throw new TranslatorUnavailable(
        "the archive it shares with the api does not take the fixture.",
        {
          cause: error,
        },
      );
    }
  }

  async #read(sha256: string): Promise<Uint8Array> {
    try {
      return await this.#archive.get(sha256);
    } catch (error) {
      throw new TranslatorUnavailable(
        "the output it wrote is not in the archive the api reads: the api and the translator must share one archive (ARCHIVE_DIR).",
        { cause: error },
      );
    }
  }

  /** One call, tried again while the translator says that trying again may work. */
  async #call(
    mapping: Mapping,
    input: string,
  ): Promise<Outcome & { kind: "output" | "mapping-failed" }> {
    let last = "it does not answer";
    for (let attempt = 1; attempt <= this.#attempts; attempt++) {
      const outcome = await this.#once(mapping, input);
      if (outcome.kind !== "retry") return outcome;
      last = outcome.reason;
      if (attempt < this.#attempts) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(outcome.afterMs ?? this.#retryDelayMs, 2_000)),
        );
      }
    }
    throw new TranslatorUnavailable(`${last}.`);
  }

  async #once(mapping: Mapping, input: string): Promise<Outcome> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#url}/v1/mappings/run`, {
        method: "POST",
        headers: { "content-type": "application/json", ...propagationHeaders() },
        body: JSON.stringify({ mapping, input: { sha256: input } }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return {
        kind: "retry",
        reason: timedOut
          ? `it did not answer within ${this.#timeoutMs} ms`
          : `it cannot be reached at ${this.#url}`,
        afterMs: undefined,
      };
    }
    const body: unknown = await response.json().catch(() => undefined);
    if (response.status === 200) {
      const sha256 = (body as { output?: { sha256?: unknown } } | undefined)?.output?.sha256;
      if (typeof sha256 !== "string" || !SHA256.test(sha256)) {
        throw new TranslatorUnavailable("it answered without the reference of an output.");
      }
      return { kind: "output", sha256 };
    }
    const problem = (body ?? {}) as Problem;
    if (response.status === 422) {
      // The mapping failed on this fixture (or the input is not what a mapping reads): a result of
      // the fixture, as with the local pool, and the same answer every time.
      const code = problem.code ?? problem.type?.replace(/^.*:/, "") ?? "failed";
      const where =
        problem.field === undefined || problem.field === null ? "" : ` in ${problem.field}`;
      return {
        kind: "mapping-failed",
        message: `${code}${where}: ${problem.detail ?? "the mapping failed"}`,
      };
    }
    if (response.status === 503) {
      const retryAfter = Number(response.headers.get("retry-after"));
      return {
        kind: "retry",
        reason: `it is not available now (${problem.type?.replace(/^.*:/, "") ?? "503"})`,
        afterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : undefined,
      };
    }
    if (response.status === 404) {
      throw new TranslatorUnavailable(
        "it does not find the fixture in its archive: the api and the translator must share one archive (ARCHIVE_DIR).",
      );
    }
    throw new TranslatorUnavailable(
      `it answered ${response.status} to a request that the contract allows.`,
    );
  }

  /** Nothing is held: each call opens its own connection. */
  async close(): Promise<void> {}
}
