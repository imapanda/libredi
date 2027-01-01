import type { Simulation } from "../core/simulation.ts";
import { sha256Of } from "./files.ts";

/*
 * What Libredi does not control: the folders where files come in and go out. They do not crash,
 * and the connectors reach them by calls that can fail.
 */

export interface FileIn {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  /** When it was put there, in ms of the run. */
  readonly at: number;
}

const connectionLost = () => new Error("connection reset by peer");
const connectionRefused = () => new Error("connection refused");

/** A folder files are put in from outside, and taken from by the connectors. */
export class IncomingFolder {
  readonly name: string;
  readonly files = new Map<string, FileIn>();
  /** The files the connectors put aside once recorded: what their sender sees as received. */
  readonly processed: FileIn[] = [];
  readonly rejected: FileIn[] = [];
  /** Told of each file put in. */
  onFile: (file: FileIn) => void = () => {};
  readonly #simulation: Simulation;
  readonly #waiting = new Set<() => void>();

  constructor(simulation: Simulation, name: string) {
    this.#simulation = simulation;
    this.name = name;
  }

  /** A file put in whole, from outside. */
  put(name: string, bytes: Uint8Array): void {
    const file = { name, bytes, sha256: sha256Of(bytes), at: this.#simulation.now };
    this.files.set(name, file);
    this.#simulation.note(this.name, () => `receives ${name}`);
    for (const wake of [...this.#waiting]) wake();
    this.#waiting.clear();
    this.onFile(file);
  }

  /** Waits until the folder holds a file: what looking at it again and again would come to. */
  async notEmpty(): Promise<void> {
    while (this.files.size === 0) {
      await new Promise<void>((resolve) => this.#waiting.add(resolve));
    }
  }

  call<T>(what: string, run: () => T): Promise<T> {
    return this.#simulation.call({
      to: this.name,
      what,
      faults: ["crash", "crash-after", "lost-call", "lost-answer", "slow", "pause", "stop"],
      lost: connectionLost,
      run,
    });
  }

  list(): Promise<FileIn[]> {
    return this.call("list", () => [...this.files.values()]);
  }

  /** Moves a file out of the way; one already gone counts as moved. */
  move(name: string, to: "processed" | "rejected"): Promise<void> {
    return this.call(`move to ${to}`, () => {
      const file = this.files.get(name);
      if (file === undefined) return;
      this.files.delete(name);
      this[to].push(file);
      this.#simulation.note(this.name, () => `${name} is ${to}`);
    });
  }
}

/** A file under its final name in a folder of a receiver. */
export interface Arrival extends FileIn {
  /** Taken away by the receiver, so that the sender no longer sees it. */
  taken: boolean;
}

/** A folder of a partner or of the ERP, where the connectors deliver. */
export class OutgoingFolder {
  readonly name: string;
  /** What the folder holds now, by name. */
  readonly files = new Map<string, Arrival>();
  /** Every file that arrived, in order. */
  readonly arrivals: Arrival[] = [];
  onArrival: (arrival: Arrival) => void = () => {};
  readonly #simulation: Simulation;

  constructor(simulation: Simulation, name: string) {
    this.#simulation = simulation;
    this.name = name;
  }

  call<T>(what: string, run: () => T): Promise<T> {
    return this.#simulation.call({
      to: this.name,
      what,
      faults: ["crash", "crash-after", "lost-call", "lost-answer", "slow", "pause", "stop"],
      lost: connectionLost,
      // The server is down, for longer than the connectors try (#664).
      refusal: connectionRefused,
      run,
    });
  }

  /** The SHA-256 of the file under a name, or undefined: a look, then a reading back. */
  look(name: string): Promise<string | undefined> {
    return this.call("look", () => this.files.get(name)?.sha256);
  }

  /** The bytes under a temporary name, which the receiver does not take. */
  upload(): Promise<void> {
    return this.call("upload", () => {});
  }

  /** The rename that makes the file visible: it does not replace one that is there. */
  rename(name: string, bytes: Uint8Array): Promise<void> {
    return this.call("rename", () => {
      if (this.files.has(name)) throw new Error("rename: the file exists");
      const arrival: Arrival = {
        name,
        bytes,
        sha256: sha256Of(bytes),
        at: this.#simulation.now,
        taken: false,
      };
      this.files.set(name, arrival);
      this.arrivals.push(arrival);
      this.#simulation.note(this.name, () => `gets ${name}`);
      this.onArrival(arrival);
    });
  }

  /** The receiver takes the file away. */
  take(arrival: Arrival): void {
    arrival.taken = true;
    if (this.files.get(arrival.name) === arrival) this.files.delete(arrival.name);
  }
}
