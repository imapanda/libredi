import { Worker } from "node:worker_threads";
import type { ValidationReport } from "@libredi/edifact";
import type { SampleLibrary } from "./library.ts";
import { MAX_SAMPLE_ISSUES, UnknownOverrides } from "./validate.ts";

/** A sample that took too long or too much memory to validate (HTTP 422): the file is the cause. */
export class SampleTooHeavy extends Error {
  override readonly name = "SampleTooHeavy";
  readonly statusCode = 422;
}

/** More samples waiting than the validator takes (HTTP 503): try again in a moment. */
export class SamplesBusy extends Error {
  override readonly name = "SamplesBusy";
  readonly statusCode = 503;
  /** Its message is for the caller (problem.ts). */
  readonly expose = true;
  readonly retryAfterSeconds = 5;
  constructor() {
    super("Too many samples are being validated: try again in a moment.");
  }
}

/** The registries or the overrides of the deployment cannot be used (HTTP 503): a person must look. */
export class SampleLibraryUnusable extends Error {
  override readonly name = "SampleLibraryUnusable";
  readonly statusCode = 503;
  readonly expose = true;
  constructor(problem: string) {
    super(
      `No sample can be checked: the registries of this installation cannot be used (${problem}). Build them again, or remove the file, then restart the api.`,
    );
  }
}

export interface SampleValidatorOptions {
  /** The worker's module; the bundle of the image places it next to main.js. */
  readonly workerUrl?: URL;
  /** Longest a validation may take, in milliseconds. Default 5 000. */
  readonly timeoutMs?: number;
  /**
   * Most heap of the worker, in MiB. Default 192: two registries of whole directories take about 20,
   * and the heaviest sample about 100. With the api's own memory it stays under the limit of the
   * container (768 MiB in compose.yaml), so that a sample ends its worker, never the api.
   */
  readonly memoryMb?: number;
  /** How long the worker waits for another sample before it is stopped, in ms. Default a minute. */
  readonly idleMs?: number;
  /** Samples that may wait for the worker. Default 2. */
  readonly maxPending?: number;
}

interface Pending {
  readonly id: number;
  readonly bytes: Uint8Array;
  readonly named: readonly string[];
  readonly resolve: (report: ValidationReport) => void;
  readonly reject: (error: Error) => void;
}

/**
 * Validates samples one at a time in a worker thread, so that a heavy file never holds the event
 * loop of the api: past the time limit the worker is stopped, past its memory limit it dies, and
 * the next sample starts a new one.
 */
export class SampleValidator {
  readonly library: SampleLibrary;
  readonly #options: SampleValidatorOptions;
  #worker: Worker | undefined;
  #running: { job: Pending; timer: NodeJS.Timeout } | undefined;
  #idle: NodeJS.Timeout | undefined;
  readonly #queue: Pending[] = [];
  #nextId = 1;

  constructor(library: SampleLibrary, options: SampleValidatorOptions = {}) {
    this.library = library;
    this.#options = options;
  }

  validate(bytes: Uint8Array, named: readonly string[]): Promise<ValidationReport> {
    if (this.library.problem !== undefined) {
      return Promise.reject(new SampleLibraryUnusable(this.library.problem));
    }
    const missing = named.filter((name) => !this.library.overrides.has(name));
    if (missing.length > 0) {
      // The names the deployment has are not listed: GET …/samples/library gives them to operators.
      return Promise.reject(
        new UnknownOverrides(`No partner overrides are named ${missing.join(", ")}.`),
      );
    }
    if (this.#queue.length >= (this.#options.maxPending ?? 2)) {
      return Promise.reject(new SamplesBusy());
    }
    return new Promise((resolve, reject) => {
      this.#queue.push({ id: this.#nextId++, bytes, named, resolve, reject });
      this.#next();
    });
  }

  #start(): Worker {
    const worker = new Worker(this.#options.workerUrl ?? new URL("./worker.ts", import.meta.url), {
      workerData: {
        registries: this.library.registries,
        overrides: [...this.library.overrides],
        maxIssues: MAX_SAMPLE_ISSUES,
      },
      resourceLimits: {
        maxOldGenerationSizeMb: this.#options.memoryMb ?? 192,
        // V8's default takes 100 MiB more for a large sample, and gives none of it back.
        maxYoungGenerationSizeMb: 16,
      },
    });
    worker.unref();
    worker.on("message", (message: { id: number; report?: ValidationReport; error?: string }) => {
      const running = this.#running;
      if (running === undefined || running.job.id !== message.id) return;
      this.#finish();
      if (message.report !== undefined) running.job.resolve(message.report);
      else running.job.reject(new Error(message.error ?? "the sample could not be validated"));
    });
    // Only for the sample this worker was given: one that is stopped ends after the next sample has
    // started on another worker, which must not fail for it.
    const failed = (reason: string) => {
      if (this.#worker !== worker) return;
      this.#worker = undefined;
      this.#fail(reason);
    };
    worker.on("error", () => failed("The sample needed more memory than a sample may use."));
    worker.on("exit", () => failed("The sample could not be validated: the validator stopped."));
    return worker;
  }

  #next(): void {
    if (this.#running !== undefined) return;
    const job = this.#queue.shift();
    if (job === undefined) {
      this.#rest();
      return;
    }
    clearTimeout(this.#idle);
    this.#worker ??= this.#start();
    const timer = setTimeout(() => {
      const worker = this.#worker;
      this.#worker = undefined;
      this.#fail(
        `The sample took more than ${(this.#options.timeoutMs ?? 5000) / 1000} seconds to validate.`,
      );
      void worker?.terminate();
    }, this.#options.timeoutMs ?? 5000);
    this.#running = { job, timer };
    this.#worker.postMessage({ id: job.id, bytes: job.bytes, named: job.named });
  }

  /** Stops the worker once it has had nothing to do for a while: it holds the registries. */
  #rest(): void {
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => {
      const worker = this.#worker;
      this.#worker = undefined;
      void worker?.terminate();
    }, this.#options.idleMs ?? 60_000);
    this.#idle.unref();
  }

  #finish(): void {
    if (this.#running !== undefined) clearTimeout(this.#running.timer);
    this.#running = undefined;
    queueMicrotask(() => this.#next());
  }

  #fail(reason: string): void {
    const running = this.#running;
    if (running === undefined) return;
    this.#finish();
    running.job.reject(new SampleTooHeavy(reason));
  }

  async close(): Promise<void> {
    clearTimeout(this.#idle);
    const worker = this.#worker;
    this.#worker = undefined;
    for (const job of this.#queue.splice(0)) job.reject(new SamplesBusy());
    await worker?.terminate();
  }
}
