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

/** A file of an incoming folder, as the connectors list it. */
export interface Listed extends FileIn {
  /** Where it is: the folder itself, or the one of the uploads whose hook call failed. */
  readonly dir: "in" | "waiting";
}

const connectionLost = () => new Error("connection reset by peer");
const connectionRefused = () => new Error("connection refused");

/** A folder files are put in from outside, and taken from by the connectors. */
export class IncomingFolder {
  readonly name: string;
  readonly files = new Map<string, FileIn>();
  /** `in/.waiting` of the SFTP gateway: the uploads whose hook call failed, under their new names. */
  readonly waiting = new Map<string, FileIn>();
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

  /**
   * A file put in whole, from outside. Refused when one of its name is still there: a partner has
   * no right to replace a file (#661), and an ERP that does has lost it itself.
   */
  put(name: string, bytes: Uint8Array): FileIn | undefined {
    if (this.files.has(name)) return undefined;
    const file = { name, bytes, sha256: sha256Of(bytes), at: this.#simulation.now };
    this.files.set(name, file);
    this.#simulation.note(this.name, () => `receives ${name}`);
    for (const wake of [...this.#waiting]) wake();
    this.#waiting.clear();
    this.onFile(file);
    return file;
  }

  get empty(): boolean {
    return this.files.size + this.waiting.size === 0;
  }

  /** Waits until the folder holds a file: what looking at it again and again would come to. */
  async notEmpty(): Promise<void> {
    while (this.empty) {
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

  list(): Promise<Listed[]> {
    return this.call("list", () => [
      ...[...this.files.values()].map((file) => ({ ...file, dir: "in" as const })),
      ...[...this.waiting].map(([name, file]) => ({ ...file, name, dir: "waiting" as const })),
    ]);
  }

  /** The bytes under a name, as they are now; undefined when the file is gone. */
  open({ dir, name }: Pick<Listed, "dir" | "name">): Promise<Uint8Array | undefined> {
    return this.call("open", () => this.#at(dir).get(name)?.bytes);
  }

  /** Moves the file of a name out of the way; one already gone counts as moved. */
  move({ dir, name }: Pick<Listed, "dir" | "name">, to: "processed" | "rejected"): Promise<void> {
    return this.call(`move to ${to}`, () => {
      const file = this.#at(dir).get(name);
      if (file === undefined) return;
      this.#at(dir).delete(name);
      this[to].push(file);
      this.#simulation.note(this.name, () => `${name} is ${to}`);
    });
  }

  /** What the gateway's rule does when the hook did not take a file: the next one may come. */
  setWaiting(name: string, eventAt: string): Promise<void> {
    return this.call("move to waiting", () => {
      const file = this.files.get(name);
      if (file === undefined) return;
      this.files.delete(name);
      this.waiting.set(`${eventAt}-${name}`, file);
      this.#simulation.note(this.name, () => `${name} waits as ${eventAt}-${name}`);
    });
  }

  #at(dir: Listed["dir"]): Map<string, FileIn> {
    return dir === "in" ? this.files : this.waiting;
  }
}

/** The name is taken, by this file. */
export class FileExists extends Error {
  readonly sha256: string;
  constructor(sha256: string) {
    super("rename: the file exists");
    this.sha256 = sha256;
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
      const there = this.files.get(name);
      if (there !== undefined) throw new FileExists(there.sha256);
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
