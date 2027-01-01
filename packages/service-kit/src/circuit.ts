import { type Counter, defaultRegistry, type Gauge, type Registry } from "./metrics.ts";

/*
 * A circuit breaker for the calls to one dependency (docs/failure-modes.md). A dependency that hangs
 * makes each call take its whole time limit: the callers wait, and the work that does not need the
 * dependency waits behind them. After a few failures in a row the circuit opens, and the calls fail
 * at once; now and then one call goes through to see whether the dependency is back.
 */

/** The call was not made: the dependency kept failing, and is left alone for a while. */
export class CircuitOpenError extends Error {
  override readonly name = "CircuitOpenError";
  readonly code = "CIRCUIT_OPEN";
  /** Until the next call may go through, in milliseconds. */
  readonly retryAfterMs: number;

  constructor(dependency: string, retryAfterMs: number) {
    super(`${dependency} keeps failing: it is not called for another ${retryAfterMs} ms`);
    this.retryAfterMs = retryAfterMs;
  }
}

export type CircuitState = "closed" | "open" | "half-open";

/**
 * What an error says of the dependency: that it is in trouble (`failure`), that it works and refused
 * this call (`answer`), or nothing (`unknown`: the caller gave up for a reason of its own).
 */
export type Verdict = "failure" | "answer" | "unknown";

export interface CircuitOptions {
  /** The dependency, such as `translator`: a name of the code, the label of the metrics. */
  readonly dependency: string;
  /** Failures in a row that open the circuit. Default 5. */
  readonly failures?: number;
  /** How long it stays open the first time, in milliseconds; twice as long after each failed try. Default 5 s. */
  readonly openMs?: number;
  /** Longest it stays open. Default 1 minute. */
  readonly maxOpenMs?: number;
  /**
   * What an error of a call says of the dependency; `failure` by default. An error that one document,
   * or one caller, can cause must not be a `failure`: it would stop the calls of all the others.
   */
  readonly judge?: (error: unknown) => Verdict;
  /** Told of each change of state, to log it. */
  readonly onChange?: (state: CircuitState, openMs: number) => void;
  readonly registry?: Registry;
  /** For the tests. */
  readonly now?: () => number;
}

/**
 * How long after the last call a circuit that is not closed is still told as open: one that nothing
 * asks any more cannot find that its dependency is back, and its alert must not last for ever.
 */
export const FORGOTTEN_AFTER_MS = 10 * 60_000;

/** The circuits of each registry, which set the gauge when it is read. */
const circuits = new WeakMap<Registry, Set<Circuit>>();

function circuitMetrics(registry: Registry): { open: Gauge; failures: Counter } {
  return {
    open: registry.gauge(
      "libredi_circuit_open",
      "1 while the calls to a dependency that keeps failing are refused, 0 otherwise, by dependency.",
      ["dependency"],
      (gauge) => {
        for (const circuit of circuits.get(registry) ?? []) {
          gauge.set({ dependency: circuit.dependency }, circuit.refusing ? 1 : 0);
        }
      },
    ),
    failures: registry.counter(
      "libredi_dependency_failures_total",
      "Calls to a dependency that it failed (no answer, or an answer that says it is in trouble), by dependency.",
      ["dependency"],
    ),
  };
}

export class Circuit {
  readonly #options: CircuitOptions;
  readonly #failures: number;
  readonly #openMs: number;
  readonly #maxOpenMs: number;
  readonly #judge: (error: unknown) => Verdict;
  readonly #now: () => number;
  readonly #metrics: { open: Gauge; failures: Counter };
  #state: CircuitState = "closed";
  #lastAsked = Number.NEGATIVE_INFINITY;
  /** Failures in a row, while closed. */
  #inARow = 0;
  /** Times in a row that it opened without closing. */
  #openings = 0;
  #openUntil = 0;
  /** The last change of state a call was started under: one started before it decides nothing. */
  #generation = 0;

  constructor(options: CircuitOptions) {
    this.#options = options;
    this.#failures = options.failures ?? 5;
    this.#openMs = options.openMs ?? 5_000;
    this.#maxOpenMs = options.maxOpenMs ?? 60_000;
    this.#judge = options.judge ?? (() => "failure");
    this.#now = options.now ?? (() => performance.now());
    const registry = options.registry ?? defaultRegistry;
    this.#metrics = circuitMetrics(registry);
    const known = circuits.get(registry) ?? new Set();
    circuits.set(registry, known.add(this));
  }

  get dependency(): string {
    return this.#options.dependency;
  }

  /** Whether it refuses calls, and was asked for one lately. */
  get refusing(): boolean {
    return this.#state !== "closed" && this.#now() - this.#lastAsked <= FORGOTTEN_AFTER_MS;
  }

  get state(): CircuitState {
    return this.#state;
  }

  /**
   * Makes the call, or throws a {@link CircuitOpenError} without making it. The call must end by
   * itself (a time limit of its own): while the circuit is half open, the others are refused until
   * the one that tries the dependency has ended.
   */
  async run<T>(call: () => Promise<T>): Promise<T> {
    this.#lastAsked = this.#now();
    if (this.#state !== "closed") {
      const left = this.#openUntil - this.#now();
      if (this.#state === "half-open" || left > 0) {
        throw new CircuitOpenError(
          this.#options.dependency,
          Math.max(1, Math.ceil(this.#state === "half-open" ? this.#openMs : left)),
        );
      }
      // The first call past the delay tries the dependency; the others wait for what it finds.
      this.#become("half-open", 0);
    }
    const generation = this.#generation;
    try {
      const result = await call();
      this.#worked(generation);
      return result;
    } catch (error) {
      const verdict = this.#judge(error);
      if (verdict === "failure") this.#failed(generation);
      else if (verdict === "answer") this.#worked(generation);
      else this.#learnedNothing(generation);
      throw error;
    }
  }

  #worked(generation: number): void {
    if (generation !== this.#generation) return;
    this.#inARow = 0;
    if (this.#state === "half-open") {
      this.#openings = 0;
      this.#become("closed", 0);
    }
  }

  /** The call that tried the dependency ended without telling: another one tries, as soon. */
  #learnedNothing(generation: number): void {
    if (generation !== this.#generation || this.#state !== "half-open") return;
    this.#openUntil = this.#now();
    this.#become("open", 0);
  }

  #failed(generation: number): void {
    this.#metrics.failures.inc({ dependency: this.#options.dependency });
    // A call made before the circuit opened, that ends after: it says nothing new.
    if (generation !== this.#generation) return;
    this.#inARow += 1;
    if (this.#state === "closed" && this.#inARow < this.#failures) return;
    const openMs = Math.min(this.#maxOpenMs, this.#openMs * 2 ** this.#openings);
    this.#openings = Math.min(this.#openings + 1, 30);
    this.#openUntil = this.#now() + openMs;
    this.#become("open", openMs);
  }

  #become(state: CircuitState, openMs: number): void {
    this.#state = state;
    this.#generation += 1;
    this.#inARow = 0;
    this.#options.onChange?.(state, openMs);
  }
}
