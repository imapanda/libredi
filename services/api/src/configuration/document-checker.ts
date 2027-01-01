import { type ChildProcess, fork } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { DocumentJob, DocumentReply } from "./document-worker.ts";
import { checkNesting, InvalidMappingDocument } from "./mappings.ts";

/** More mapping documents waiting than the api checks (HTTP 503): try again in a moment. */
export class MappingChecksBusy extends Error {
  override readonly name = "MappingChecksBusy";
  readonly statusCode = 503;
  /** The problem document shows the message: it tells the caller what to do. */
  readonly expose = true;
  constructor() {
    super("Too many mappings are being checked: try again in a moment.");
  }
}

/** A mapping that took too long or too much memory to check (HTTP 422): the document is the cause. */
export class MappingTooHeavy extends Error {
  override readonly name = "MappingTooHeavy";
  readonly statusCode = 422;
}

export interface MappingCheckerOptions {
  /** The script of the process; the bundle of the image places it next to main.js. */
  readonly processUrl?: URL;
  /** Longest a check may take, in milliseconds, once the process has started. Default 10 000. */
  readonly timeoutMs?: number;
  /** Most heap of the process, in MiB. Default 256: it is in the container of the api. */
  readonly memoryMb?: number;
  /** Documents that may wait for the process, where a small one takes milliseconds. Default 20. */
  readonly maxPending?: number;
  /** How long the process is kept without work, in milliseconds. Default 10 000. */
  readonly idleMs?: number;
}

type Work = { readonly yaml: string } | { readonly document: Readonly<Record<string, unknown>> };

interface Pending {
  readonly job: DocumentJob;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

/** How long the process may take to load its code: then it is given up. */
const START_MS = 30_000;

/**
 * Reads and checks mapping documents one at a time in a process of their own: what that costs is
 * not in proportion to the size of the document, and no other request waits for it. Past its time
 * or its memory, the process ends, and the next document starts another.
 */
export class MappingChecker {
  readonly #options: MappingCheckerOptions;
  readonly #queue: Pending[] = [];
  #child: ChildProcess | undefined;
  #ready = false;
  #running: Pending | undefined;
  #timer: NodeJS.Timeout | undefined;
  #nextId = 1;

  constructor(options: MappingCheckerOptions = {}) {
    this.#options = options;
  }

  /** The value of a mapping file in YAML, or an error of status 400 that says where it is wrong. */
  readYaml(yaml: string): Promise<unknown> {
    return this.#run({ yaml });
  }

  /** Checks a mapping document before it is stored: `checkMappingDocument`, in the process. */
  async check(document: Readonly<Record<string, unknown>>): Promise<void> {
    checkNesting(document);
    await this.#run({ document });
  }

  /** Stops the process; a later document starts another. */
  async close(): Promise<void> {
    for (const pending of this.#queue.splice(0)) pending.reject(new MappingChecksBusy());
    const child = this.#child;
    if (child === undefined) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    // Held, so that the event loop waits for the exit of an idle (unreferenced) process.
    child.ref();
    this.#stop();
    this.#settle()?.reject(new MappingChecksBusy());
    await exited;
  }

  #run(work: Work): Promise<unknown> {
    if (this.#queue.length >= (this.#options.maxPending ?? 20)) {
      return Promise.reject(new MappingChecksBusy());
    }
    return new Promise((resolve, reject) => {
      this.#queue.push({ job: { id: this.#nextId++, ...work }, resolve, reject });
      this.#next();
    });
  }

  #next(): void {
    if (this.#running !== undefined) return;
    const pending = this.#queue.shift();
    if (pending === undefined) return;
    clearTimeout(this.#timer);
    this.#child ??= this.#start();
    const child = this.#child;
    this.#running = pending;
    child.ref();
    child.channel?.ref();
    this.#arm();
    try {
      child.send(pending.job, (error) => {
        if (error && this.#child === child) this.#give();
      });
    } catch (error) {
      // What cannot be sent: the process is fine, and waits for the next one.
      this.#settle()?.reject(error as Error);
      this.#rest();
      this.#next();
    }
  }

  /** Counts the time of the document at work from when the process has loaded its code. */
  #arm(): void {
    clearTimeout(this.#timer);
    const limit = this.#options.timeoutMs ?? 10_000;
    this.#timer = this.#ready
      ? setTimeout(() => this.#give(`it took more than ${limit / 1000} seconds`), limit)
      : setTimeout(() => this.#give(), START_MS);
  }

  #start(): ChildProcess {
    this.#ready = false;
    const { processUrl, memoryMb = 256 } = this.#options;
    const script = fileURLToPath(processUrl ?? new URL("./document-worker.ts", import.meta.url));
    const own = existsSync(script) ? realpathSync(script) : script;
    const child = fork(script, [], {
      execArgv: [
        `--max-old-space-size=${memoryMb}`,
        // It reads its own code, and starts nothing. The bundle is one file; the sources, of which
        // the packages are in several folders, are read in development only.
        "--permission",
        `--allow-fs-read=${processUrl === undefined ? "*" : own}`,
      ],
      // Nothing of the environment of the api, which has secrets.
      env: {},
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    child.on("message", (message: DocumentReply | "ready") => {
      if (this.#child !== child) return;
      if (message === "ready") {
        this.#ready = true;
        if (this.#running !== undefined) this.#arm();
        return;
      }
      if (this.#running?.job.id !== message.id) return;
      const pending = this.#settle();
      if (message.ok) pending?.resolve(message.value);
      else if ("refused" in message) pending?.reject(new InvalidMappingDocument(message.refused));
      else pending?.reject(new Error(`the mapping could not be checked: ${message.failed}`));
      this.#rest();
      this.#next();
    });
    child.on("error", () => {
      if (this.#child === child) this.#give();
    });
    // Node.js ends a process that runs out of its heap.
    child.on("exit", () => {
      if (this.#child !== child) return;
      this.#give(this.#ready ? "it needed more memory than a mapping may take" : undefined);
    });
    return child;
  }

  /** Without work: the process does not keep the api alive, and ends after a while. */
  #rest(): void {
    this.#child?.unref();
    this.#child?.channel?.unref();
    this.#timer = setTimeout(() => this.#stop(), this.#options.idleMs ?? 10_000);
    this.#timer.unref();
  }

  #settle(): Pending | undefined {
    clearTimeout(this.#timer);
    const pending = this.#running;
    this.#running = undefined;
    return pending;
  }

  #stop(): void {
    const child = this.#child;
    this.#child = undefined;
    child?.kill("SIGKILL");
  }

  /** Gives up the process and the document it had: for that document, or when it does not work. */
  #give(reason?: string): void {
    this.#stop();
    this.#settle()?.reject(
      reason === undefined
        ? new Error("the process that checks mappings does not start")
        : new MappingTooHeavy(`The mapping cannot be checked: ${reason}.`),
    );
    this.#next();
  }
}
