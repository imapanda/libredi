import type { Archive } from "@libredi/archive";

/**
 * Whether a replica can do its work now: map a document, which takes an archive that answers and a
 * worker that starts. `/healthz` says that the process runs, which is not the same: a replica whose
 * volume is gone answers it, and a 503 to every document.
 */

export type CheckResult = "ok" | "failed";

/** The body of `/readyz`: the same as that of the api. */
export interface ReadinessReport {
  readonly status: "ready" | "not_ready";
  readonly service: string;
  readonly checks: Readonly<Record<string, CheckResult>>;
}

/** No file has this address: what is asked is an answer, not a file. */
const NOWHERE = "0".repeat(64);

/** How long a check may take, under the 3 s that Docker and Kubernetes give a probe. */
const PROBE_MS = 2_000;
/** How long an answer holds: probes come from several places, and cost the archive a call each. */
const FRESH_MS = 1_000;
/** Workers that end by themselves one after the other, with no document mapped between them. */
const TOO_MANY_FAILURES = 3;

/**
 * A check that is run once at a time, for the time it is given. One that hangs fails, and is not
 * started again until it has ended: probes that came every few seconds would pile up behind it.
 */
export class Probe {
  readonly #run: () => Promise<unknown>;
  readonly #limitMs: number;
  readonly #freshMs: number;
  #running: Promise<boolean> | undefined;
  #last: { readonly at: number; readonly ok: boolean } | undefined;

  constructor(run: () => Promise<unknown>, limitMs = PROBE_MS, freshMs = FRESH_MS) {
    this.#run = run;
    this.#limitMs = limitMs;
    this.#freshMs = freshMs;
  }

  async ok(): Promise<boolean> {
    if (this.#last !== undefined && performance.now() - this.#last.at < this.#freshMs) {
      return this.#last.ok;
    }
    this.#running ??= this.#run()
      .then(
        () => true,
        () => false,
      )
      .then((ok) => {
        this.#running = undefined;
        this.#last = { at: performance.now(), ok };
        return ok;
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), this.#limitMs);
    });
    try {
      return await Promise.race([this.#running, late]);
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface ReadinessOptions {
  readonly service: string;
  readonly archive: Archive | undefined;
  /** Maps a document that cannot fail, to see that a worker starts and answers. */
  readonly mapOne: () => Promise<unknown>;
  /** See {@link Probe}; shorter in the tests. */
  readonly limitMs?: number;
  readonly freshMs?: number;
}

export class Readiness {
  readonly #service: string;
  readonly #archive: Probe;
  readonly #workers: Probe;
  #closing = false;
  /** No worker has answered yet, or the last ones ended by themselves: a document is mapped to see. */
  #doubt = true;
  #failures = 0;

  constructor({ service, archive, mapOne, limitMs, freshMs }: ReadinessOptions) {
    this.#service = service;
    this.#archive = new Probe(
      async () => {
        if (archive === undefined) throw new Error("no archive");
        await archive.stat(NOWHERE);
      },
      limitMs,
      freshMs,
    );
    this.#workers = new Probe(mapOne, limitMs, freshMs);
  }

  get closing(): boolean {
    return this.#closing;
  }

  /** The replica is stopping: it is not ready any more, whatever it can still do. */
  close(): void {
    this.#closing = true;
  }

  /** A worker has answered: workers start and work. */
  workerAnswered(): void {
    this.#failures = 0;
    this.#doubt = false;
  }

  /** A worker has ended by itself. One document can do that, or two: not one after the other. */
  workerFailed(): void {
    this.#failures += 1;
    if (this.#failures >= TOO_MANY_FAILURES) this.#doubt = true;
  }

  async report(): Promise<ReadinessReport> {
    if (this.#closing) return { status: "not_ready", service: this.#service, checks: {} };
    // Workers that are known to work are not asked: an idle replica stops them to hold no memory,
    // and a probe every few seconds would keep one for ever.
    const [archive, workers] = await Promise.all([
      this.#archive.ok(),
      this.#doubt ? this.#workers.ok() : true,
    ]);
    const result = (ok: boolean): CheckResult => (ok ? "ok" : "failed");
    return {
      status: archive && workers ? "ready" : "not_ready",
      service: this.#service,
      checks: { archive: result(archive), workers: result(workers) },
    };
  }
}

/** Whether the replica at `url` says it is ready, in time for the 3 s of a container's probe. */
export async function isReady(url: string, timeoutMs = 2_500): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}
