import { HarnessError, type Simulation } from "../core/simulation.ts";
import { sha256Of } from "./files.ts";

/**
 * A delivery is given up after five attempts, within half a minute of the first (#664): an archive
 * that is out for longer fails the deliveries of the moment, which a person must then replay.
 */
const LONGEST_OUTAGE_MS = 500;

const diskError = () => Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });

/**
 * The shared archive, for the three services that use it: files under their SHA-256, written once.
 * A file appears whole (it is renamed into place), or not at all.
 */
export class SimArchive {
  readonly objects = new Map<string, Uint8Array>();
  readonly #simulation: Simulation;

  constructor(simulation: Simulation) {
    this.#simulation = simulation;
  }

  #call<T>(what: string, run: () => T): Promise<T> {
    return this.#simulation.call({
      to: "archive",
      what,
      faults: ["crash", "crash-after", "lost-answer", "slow", "pause"],
      lost: diskError,
      refusal: diskError,
      longestOutageMs: LONGEST_OUTAGE_MS,
      run,
    });
  }

  /** As the worker stores a file. */
  store(bytes: Uint8Array): Promise<string> {
    return this.#call("put", () => {
      const sha256 = sha256Of(bytes);
      this.objects.set(sha256, bytes);
      return sha256;
    });
  }

  read(sha256: string): Promise<Uint8Array> {
    return this.#call("get", () => {
      const bytes = this.objects.get(sha256);
      if (bytes === undefined) throw new Error(`the archive has no object ${sha256}`);
      return bytes;
    });
  }

  sizeOf(sha256: string): Promise<number | undefined> {
    return this.#call("stat", () => this.objects.get(sha256)?.byteLength);
  }

  /** What the simulation itself reads, at once and without a fault. */
  peek(sha256: string): Uint8Array {
    const bytes = this.objects.get(sha256);
    if (bytes === undefined) throw new HarnessError(`the archive has no object ${sha256}`);
    return bytes;
  }
}
