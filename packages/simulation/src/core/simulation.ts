import { AsyncLocalStorage } from "node:async_hooks";
import { Dice } from "./dice.ts";
import type { Fault, FaultKind, FaultPlan } from "./faults.ts";
import { installGlobals, realSetImmediate } from "./globals.ts";

/*
 * The scheduler. A run has one thread of events, ordered by virtual time: a call that arrives, an
 * answer, a timer. Each event wakes the code that waits for it, which runs until it waits for
 * something else; only then does the next event happen. So the interleaving of every process of
 * the run is the order of the events, which comes from the seed, and a run is the same each time.
 *
 * A process is a replica of a service. The code it runs knows nothing of the simulation: what it
 * awaits from outside is a `call`, its timers are events it owns, and its clock is the process's.
 * When it dies, its events are dropped: its code stops where it waits, and never goes on, as the
 * code of a process that was killed.
 */

/** When every run starts: a fixed moment, in the years of the repository's fictitious data. */
export const EPOCH = Date.UTC(2030, 9, 16, 8, 0, 0);

/** Something is wrong with the simulation itself: not a finding about the code under test. */
export class HarnessError extends Error {
  override readonly name = "HarnessError";
}

/** A promise of the run that does not hold: what the run is for. */
export interface Violation {
  /** The invariant, by its short name. */
  readonly invariant: string;
  readonly message: string;
}

export interface TraceLine {
  readonly at: number;
  readonly process: string;
  readonly text: string;
}

interface SimEvent {
  at: number;
  order: number;
  /** Dropped when this process is dead, and put off while it is paused. */
  readonly owner: SimProcess | undefined;
  readonly run: () => void;
  cancelled: boolean;
}

/** How long calls take in a run, in ms each way. */
export interface Latency {
  readonly usual: number;
  /** Now and then, a call takes up to this long. */
  readonly tail: number;
  readonly tailChance: number;
}

export interface Call<T> {
  /** The other side: `database`, `archive`, `intake`... */
  readonly to: string;
  readonly what: string;
  /** The faults that can strike such a call. */
  readonly faults: readonly FaultKind[];
  /** What the call does, on the other side, at the moment it arrives. */
  readonly run: () => T | Promise<T>;
  /** The process that answers, when it is one that can die. */
  readonly server?: () => SimProcess | undefined;
  /** How long the caller waits for the answer. */
  readonly timeoutMs?: number;
  /** The error of a connection that fails. */
  readonly lost: () => Error;
  /** The error of the faults `refused` and `outage`; without it, neither strikes the call. */
  readonly refusal?: () => Error;
  /** Told that the call was refused, on the other side. */
  readonly onRefused?: () => void;
  /** What `to` is a part of: it is out while that is. */
  readonly partOf?: string;
  /** The longest the other side is out, when the services do not promise to outlast more. */
  readonly longestOutageMs?: number;
  /** Told that the connection failed (`lost-call`, `lost-answer`), on the other side. */
  readonly onLost?: () => void;
  /** What the faults of the other side do, as the call arrives. */
  readonly effects?: Partial<Record<FaultKind, (ms: number) => void>>;
}

export class SimProcess {
  readonly name: string;
  /** 1 for the first start, 2 for the first restart... */
  readonly incarnation: number;
  /** Aborted when the process is asked to stop. */
  readonly stopping = new AbortController();
  /** A process outside Libredi, a person's: its network fails, and nothing else of it does. */
  readonly outside: boolean;
  alive = true;
  pausedUntil = 0;
  readonly #onExit = new Set<() => void>();

  constructor(name: string, incarnation: number, outside = false) {
    this.name = name;
    this.incarnation = incarnation;
    this.outside = outside;
  }

  /** Runs `then` when the process dies; gives back what cancels it. */
  onExit(then: () => void): () => void {
    this.#onExit.add(then);
    return () => this.#onExit.delete(then);
  }

  /** The process is gone: nothing of it runs any more. */
  kill(): void {
    if (!this.alive) return;
    this.alive = false;
    for (const then of [...this.#onExit]) then();
    this.#onExit.clear();
  }
}

export interface SimulationOptions {
  readonly seed: number;
  readonly faults: FaultPlan;
  readonly latency?: Latency;
  /** Keeps the lines of `note`, for a report: off when thousands of runs only need a verdict. */
  readonly tracing?: boolean;
}

/** How a run ended, before its last checks. */
export type Ending = "settled" | "out of time" | "violation";

const OF_A_REFUSAL: readonly FaultKind[] = ["refused", "outage"];
/** The faults that strike the process that calls. */
const OF_THE_CALLER = new Set<FaultKind>(["crash", "crash-after", "pause", "stop", "clock"]);

/** The faults that go on for a while. */
const LASTING = new Set<FaultKind>(["slow", "pause", "outage"]);

/** How long after a fault its consequences may go on: the retries of a push, a lease, a restart. */
const AFTERMATH_MS = 60_000;

/** Events a run may have: far more than any needs, so that a loop without end is a failure. */
const MOST_EVENTS = 2_000_000;

export class Simulation {
  readonly dice: Dice;
  readonly seed: number;
  readonly faults: FaultPlan;
  readonly trace: TraceLine[] = [];
  /** Counted for the report of an exploration. */
  readonly counts = new Map<string, number>();
  violation: Violation | undefined;
  /** Told of the error that ends a process. */
  onExit: (process: string, error: unknown) => void = () => {};
  /** Milliseconds since the start of the run. */
  now = 0;
  readonly #tracing: boolean;
  readonly #latency: Latency;
  readonly #context = new AsyncLocalStorage<SimProcess | undefined>();
  readonly #calls = new Map<string, number>();
  readonly #clocks = new Map<string, number>();
  /** Until when each of the other sides refuses everything. */
  readonly #outages = new Map<string, number>();
  #disturbedUntil = 0;
  readonly #random: () => number;
  /** The errors the faults of the run gave to the code under test. */
  readonly #injected = new Set<string>();
  /** Until when a process may still be about something that a fault put off. */
  #quietFrom = 0;
  #events: SimEvent[] = [];
  #order = 0;
  #broken: unknown;

  constructor(options: SimulationOptions) {
    this.seed = options.seed;
    this.dice = new Dice(options.seed);
    this.faults = options.faults;
    this.#latency = options.latency ?? { usual: 2, tail: 50, tailChance: 0.05 };
    this.#tracing = options.tracing ?? false;
    this.#random = this.dice.stream("Math.random");
  }

  /** The process whose code is running. */
  get current(): SimProcess {
    const process = this.#context.getStore();
    if (process !== undefined) return process;
    // The code under test may catch it: the run stops all the same.
    const error = new HarnessError("no process is running this code");
    this.break(error);
    throw error;
  }

  /** When the last fault so far ended, or will, in ms of the run; 0 before any. */
  get disturbedUntil(): number {
    return this.#disturbedUntil;
  }

  count(what: string, by = 1): void {
    this.counts.set(what, (this.counts.get(what) ?? 0) + by);
  }

  /** A line of the trace, written only when the run keeps one. */
  note(process: string, text: () => string): void {
    if (this.#tracing) this.trace.push({ at: this.now, process, text: text() });
  }

  /** An error that a fault gives to the code under test: known again when that code reports it. */
  inject(error: Error): Error {
    this.#injected.add(error.message);
    return error;
  }

  /** Whether an error, in the words the code under test reports it, is one the faults gave. */
  injected(text: string): boolean {
    return [...this.#injected].some((message) => text.includes(message));
  }

  /** The first broken promise ends the run. */
  violate(invariant: string, message: string): void {
    if (this.violation !== undefined) return;
    this.violation = { invariant, message };
    this.note("-", () => `VIOLATION of ${invariant}: ${message}`);
  }

  /** The simulation itself is at fault: the run stops and throws. */
  break(error: unknown): void {
    this.#broken ??= error;
  }

  /** The time of the clock of a process, which a fault may have moved. */
  clockOf(name: string): number {
    return Math.floor(EPOCH + this.now + (this.#clocks.get(name) ?? 0));
  }

  moveClock(name: string, ms: number): void {
    this.#clocks.set(name, (this.#clocks.get(name) ?? 0) + ms);
  }

  // Events.

  /** Plans `run` in `delay` ms, as the process it belongs to, if any. */
  after(delay: number, run: () => void, owner?: SimProcess): SimEvent {
    const event: SimEvent = {
      at: this.now + Math.max(0, delay),
      order: this.#order++,
      owner,
      run,
      cancelled: false,
    };
    this.#push(event);
    return event;
  }

  /** Waits `ms`, in the code of a process. */
  sleep(ms: number): Promise<void> {
    const owner = this.current;
    return new Promise((resolve) => this.after(ms, resolve, owner));
  }

  /** Runs code as a process. */
  as<T>(process: SimProcess | undefined, run: () => T): T {
    return this.#context.run(process, run);
  }

  /**
   * A service that runs as long as the run does: `main` is its code, started again a while after
   * the process dies, and after `main` fails or ends, as Docker restarts a container.
   */
  service(name: string, main: (process: SimProcess) => Promise<void>): { current: SimProcess } {
    const holder = { current: new SimProcess(name, 1) };
    const start = (process: SimProcess) => {
      holder.current = process;
      process.onExit(() => {
        const pause = this.dice.between(`restart ${name} ${process.incarnation}`, 300, 8_000);
        this.note(name, () => `is gone, starts again in ${pause} ms`);
        this.after(pause, () => start(new SimProcess(name, process.incarnation + 1)));
      });
      this.as(process, () => {
        main(process).then(
          () => process.kill(),
          (error: unknown) => {
            if (error instanceof HarnessError) this.break(error);
            this.note(name, () => `exits: ${String(error)}`);
            this.onExit(name, error);
            process.kill();
          },
        );
      });
    };
    this.after(0, () => start(holder.current));
    return holder;
  }

  /** Asks a process to stop (SIGTERM), and kills it if it has not ended 10 s later, as Docker. */
  stop(process: SimProcess): void {
    if (process.stopping.signal.aborted) return;
    this.as(process, () => process.stopping.abort());
    this.after(10_000, () => process.kill());
  }

  // Calls.

  /** An answer's delay one way, drawn from the address. */
  #delay(address: string): number {
    const { usual, tail, tailChance } = this.#latency;
    const most = this.dice.chance(`tail ${address}`, tailChance) ? tail : usual;
    return 0.01 + this.dice.roll(`delay ${address}`) * most;
  }

  /**
   * A call from the current process to something outside it. It arrives after a delay, does what it
   * does, and its answer comes back after another; one fault at most strikes it. A call that has
   * left arrives even if its caller dies meanwhile.
   */
  call<T>(call: Call<T>): Promise<T> {
    const caller = this.current;
    const key = `${caller.name} ${call.to} ${call.what}`;
    const n = (this.#calls.get(key) ?? 0) + 1;
    this.#calls.set(key, n);
    const address = `${key} #${n}`;
    const possible = [...call.faults, ...(call.refusal === undefined ? [] : OF_A_REFUSAL)].filter(
      (kind) => !caller.outside || !OF_THE_CALLER.has(kind),
    );
    const fault = this.faults.strike(address, possible, this.now);
    if (fault !== undefined) this.#announce(fault);
    const there = this.#delay(`${address} there`);
    const back = this.#delay(`${address} back`);
    this.count("calls");

    if (fault?.kind === "pause") {
      caller.pausedUntil = Math.max(caller.pausedUntil, this.now + fault.ms);
    }
    if (fault?.kind === "clock") this.moveClock(caller.name, fault.ms);
    if (fault?.kind === "stop") this.stop(caller);
    if (fault !== undefined) {
      // What a fault puts off happens later, and has consequences of its own.
      this.#quietFrom = Math.max(this.#quietFrom, this.now + Math.max(0, fault.ms) + AFTERMATH_MS);
      const lasts = LASTING.has(fault.kind) ? fault.ms : 0;
      this.#disturbedUntil = Math.max(this.#disturbedUntil, this.now + lasts);
    }
    if (fault?.kind === "crash") {
      this.after(0, () => caller.kill());
      return new Promise<never>(() => {});
    }
    // A slow call is late on its way there, or its answer on the way back.
    const slow = fault?.kind === "slow" ? fault.ms : 0;
    const slowThere = slow > 0 && this.dice.chance(`slow there ${address}`, 0.5);

    const lost = () => this.inject(call.lost());
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const settle = (delay: number, act: () => void) => {
        if (settled) return;
        settled = true;
        this.after(delay, act, caller);
      };
      if (call.timeoutMs !== undefined) {
        this.after(
          call.timeoutMs,
          () => {
            if (settled) return;
            settled = true;
            reject(this.inject(new Error(`${call.to}: no answer within ${call.timeoutMs} ms`)));
          },
          caller,
        );
      }
      if (fault?.kind === "lost-call") {
        call.onLost?.();
        settle(there, () => reject(lost()));
        return;
      }
      const arrive = () => {
        const paused = (call.server?.()?.pausedUntil ?? 0) - this.now;
        if (paused > 0) {
          // Nobody reads it yet: it waits with the process it is for.
          this.after(paused, arrive);
          return;
        }
        if (fault !== undefined) call.effects?.[fault.kind]?.(fault.ms);
        const server = call.server?.();
        if (call.server !== undefined && server?.alive !== true) {
          settle(back, () => reject(lost()));
          return;
        }
        if (fault?.kind === "outage") {
          const lasts = Math.min(fault.ms, call.longestOutageMs ?? fault.ms);
          this.#outages.set(call.to, this.now + lasts);
        }
        const out = [call.to, call.partOf ?? call.to].some(
          (to) => (this.#outages.get(to) ?? 0) > this.now,
        );
        if (call.refusal !== undefined && (fault?.kind === "refused" || out)) {
          const error = this.inject(call.refusal());
          call.onRefused?.();
          settle(back, () => reject(error));
          return;
        }
        const unwatch = server?.onExit(() => settle(back, () => reject(lost())));
        const done = (act: () => void) => {
          unwatch?.();
          // The caller gave up, or lost who answers: it has its error, and no fault is added to it.
          if (settled) return;
          if (fault?.kind === "crash-after") {
            this.after(0, () => caller.kill());
          } else if (fault?.kind === "lost-answer") {
            call.onLost?.();
            settle(back, () => reject(lost()));
          } else {
            settle(back + (slowThere ? 0 : slow), act);
          }
        };
        this.as(server, async () => call.run()).then(
          (value) => done(() => resolve(value)),
          (error: unknown) => {
            if (error instanceof HarnessError) this.break(error);
            done(() => reject(error));
          },
        );
      };
      this.after(there + (slowThere ? slow : 0), arrive);
    });
  }

  #announce(fault: Fault): void {
    this.count(`fault ${fault.kind}`);
    this.note(
      "fault",
      () => `${fault.kind}${fault.ms === 0 ? "" : ` ${Math.round(fault.ms)} ms`}: ${fault.at}`,
    );
  }

  // The run.

  /**
   * Runs the events until `settled` says that all is done and the last fault has had its
   * consequences, a promise is broken, or `limitMs` of the run have passed.
   */
  async run(options: {
    readonly setUp: () => void;
    readonly settled: () => boolean;
    readonly limitMs: number;
  }): Promise<Ending> {
    const remove = installGlobals({
      now: () => this.clockOf(this.#context.getStore()?.name ?? "database"),
      elapsed: () => this.now,
      random: () => this.#random(),
      setTimer: (callback, delay, repeat) => this.#timer(callback, delay, repeat),
      clearTimer: (timer) => {
        if (!(timer instanceof SimTimer)) return false;
        timer.clear();
        return true;
      },
    });
    try {
      options.setUp();
      for (let n = 0; ; n++) {
        if (n > MOST_EVENTS) {
          this.violate(
            "settles",
            `no end after ${MOST_EVENTS} events, at ${this.now} ms of the run`,
          );
          return "violation";
        }
        const event = this.#pop();
        if (event === undefined) return options.settled() ? "settled" : "out of time";
        if (event.at > options.limitMs) return "out of time";
        this.now = Math.max(this.now, event.at);
        this.#happen(event);
        // The code this woke runs to its next wait: its microtasks end before the next immediate.
        await new Promise<void>((resolve) => realSetImmediate(() => resolve()));
        if (this.#broken !== undefined) throw this.#broken;
        if (this.violation !== undefined) return "violation";
        if (this.now >= this.#quietFrom && options.settled()) return "settled";
      }
    } finally {
      remove();
    }
  }

  /** An event happens to its process; an error nothing catches ends the process, as Node.js does. */
  #happen(event: SimEvent): void {
    const { owner, run } = event;
    if (owner === undefined) {
      run();
      return;
    }
    try {
      this.as(owner, run);
    } catch (error) {
      if (error instanceof HarnessError) throw error;
      this.note(owner.name, () => `uncaught: ${String(error)}`);
      this.onExit(owner.name, error);
      owner.kill();
    }
  }

  #timer(callback: () => void, delay: number, repeat: boolean): SimTimer {
    const owner = this.#context.getStore();
    const inContext = AsyncLocalStorage.snapshot();
    const timer = new SimTimer();
    const arm = () => {
      timer.event = this.after(
        Math.max(1, delay),
        () => {
          if (repeat) arm();
          inContext(callback);
        },
        owner,
      );
    };
    arm();
    return timer;
  }

  // The queue of events: a binary heap by time, then by order of planning.

  #before(a: SimEvent, b: SimEvent): boolean {
    return a.at < b.at || (a.at === b.at && a.order < b.order);
  }

  #push(event: SimEvent): void {
    const heap = this.#events;
    let i = heap.push(event) - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.#before(event, heap[parent] as SimEvent)) break;
      heap[i] = heap[parent] as SimEvent;
      i = parent;
    }
    heap[i] = event;
  }

  #pop(): SimEvent | undefined {
    for (;;) {
      const heap = this.#events;
      const top = heap[0];
      const last = heap.pop();
      if (top === undefined || last === undefined) return undefined;
      if (heap.length > 0) {
        let i = 0;
        for (;;) {
          let child = 2 * i + 1;
          if (child >= heap.length) break;
          if (
            child + 1 < heap.length &&
            this.#before(heap[child + 1] as SimEvent, heap[child] as SimEvent)
          ) {
            child++;
          }
          if (!this.#before(heap[child] as SimEvent, last)) break;
          heap[i] = heap[child] as SimEvent;
          i = child;
        }
        heap[i] = last;
      }
      if (top.cancelled || top.owner?.alive === false) continue;
      if (top.owner !== undefined && top.owner.pausedUntil > top.at) {
        // The process is paused: what was to happen to it happens when it goes on, in order.
        top.at = top.owner.pausedUntil;
        top.order = this.#order++;
        this.#push(top);
        continue;
      }
      return top;
    }
  }
}

/** What `setTimeout` gives in a run. */
class SimTimer {
  event: SimEvent | undefined;

  clear(): void {
    if (this.event !== undefined) this.event.cancelled = true;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }
}
