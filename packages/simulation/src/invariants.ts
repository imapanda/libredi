import { canMove, replay, type State } from "@libredi/lifecycle";
import { deadLetterQueue, type Job } from "@libredi/queue";
import { DELIVER_QUEUE, EVENTS_QUEUE, MESSAGES_QUEUE } from "@libredi/worker/pipeline";
import { EPOCH, type Simulation } from "./core/simulation.ts";
import type { Change } from "./postgres/engine.ts";
import {
  acknowledgements,
  counters,
  documents,
  type JobRow,
  jobsOf,
  type MessageRow,
  messages,
  outputs,
  type TransitionRow,
  transitions,
} from "./postgres/schema.ts";
import {
  type Business,
  PROMOTION_HEARD_MS,
  PROMOTION_TOLD_MS,
  type Sent,
  type Workload,
} from "./workload.ts";
import {
  DAMAGE,
  ordersOfCsv,
  type Received,
  readInterchange,
  secondOrdersVersion,
  versionOfCsv,
} from "./world/files.ts";
import type { Arrival, OutgoingFolder } from "./world/outside.ts";
import type { World } from "./world/world.ts";

/*
 * What Libredi promises (docs/pilot-exit-criteria.md, ADR 12), checked on a run. Some promises hold
 * at every moment and are checked at each commit; the others, once nothing more can happen.
 *
 * Nothing here asks the code under test what it did: the checks read the tables, the folders of
 * the partners and of the ERP, and what was sent.
 */

/** The names of the promises, as a violation gives them. README.md says what each means. */
export const INVARIANTS = [
  "no-orphan",
  "lifecycle",
  "delivered-means-arrived",
  "one-message-per-file",
  "settles",
  "recovers",
  "processed-once",
  "erp-gets-each-order",
  "partner-gets-each-interchange",
  "numbering",
  "acknowledgements",
  "right-version",
  "no-dead-letter",
  "history-explains",
  "no-unexplained-repeat",
  "no-unexpected-error",
] as const;
export type Invariant = (typeof INVARIANTS)[number];

/** What PostgreSQL may answer to two transactions that meet. */
const OF_CONCURRENCY = /deadlock detected|due to lock timeout|current transaction is aborted/;
/** A connection ends by a fault only: every statement after it says so. */
const OF_CONNECTIONS = /Connection terminated|the connection is closed/;
/** What `@libredi/queue` says of a job that outlasted its lease or its time. */
const OF_LEASES = /^(JobTimeoutError|JobTooLongError|LeaseLostError)\b/;
/** What the worker says of a translator that was too long with the documents of a job. */
const OF_THE_TRANSLATOR = /^TimeoutError\b/;

/**
 * How long a message takes with no fault, or the lease of a worker that died: 60 s, a retry, and the
 * lease of the connectors.
 */
const RECOVERS_WITHIN_MS = 120_000;

/** The code of a message whose step failed at each of its attempts. */
const STOPPED = "PROCESSING_STOPPED";
/** The attempts it has before, as the runbook says (docs/operations.md). */
const STOPPED_AFTER = 16;

/** The states where something is still to be done by a job. */
const IN_PROGRESS = new Set(["received", "parsed", "validated", "mapped"]);

export class Invariants {
  readonly #simulation: Simulation;
  readonly #world: World;
  readonly #workload: Workload;
  /** When each message was recorded, in ms of the run. */
  readonly #recorded = new Map<string, number>();
  /** The messages with a delivery that was given up: a person sends it again, when they can. */
  readonly #givenUp = new Set<string>();
  /** The files the worker handed to the connectors. */
  readonly #handed = new Set<string>();

  constructor(simulation: Simulation, world: World, workload: Workload) {
    this.#simulation = simulation;
    this.#world = world;
    this.#workload = workload;
    world.onCommit = (changes, session) => this.#atCommit(changes, session);
    world.onError = (process, error) => this.#atError(process, error);
  }

  #violate(invariant: Invariant, message: string): void {
    this.#simulation.violate(invariant, message);
  }

  /**
   * An error a service met must come from the faults of the run, or from two transactions that met.
   * Any other is a bug, even when a retry or a restart hides it.
   */
  #atError(process: string, error: string): void {
    if (this.#simulation.injected(error)) return;
    const known = [OF_CONCURRENCY, OF_CONNECTIONS, OF_LEASES, OF_THE_TRANSLATOR];
    if (known.some((one) => one.test(error))) return;
    this.#violate("no-unexpected-error", `${process}: ${error}`);
  }

  // At every commit.

  #atCommit(changes: readonly Change[], session: string): void {
    const touched = new Set<string>();
    const moves = changes
      .filter((change) => change.table === transitions.name)
      .map((change) => change.after as TransitionRow);
    for (const change of changes) {
      if (change.table === messages.name) {
        touched.add(change.key);
        const before = change.before as MessageRow | undefined;
        if (before === undefined) this.#recorded.set(change.key, this.#simulation.now);
        this.#checkTime(before, change.after as MessageRow);
        this.#checkMoves(before?.state, change.after as MessageRow, moves);
      }
      if (change.table.startsWith("pgmq.q_")) {
        const job = ((change.after ?? change.before) as JobRow).message as Partial<Job>;
        // A job read or put off is still there: only one that came or went counts.
        const moved = change.after === undefined || change.before === undefined;
        if (moved && job.messageId !== undefined) touched.add(job.messageId);
        if (change.table === jobsOf(deadLetterQueue(DELIVER_QUEUE)).name) {
          const { message } = (change.after ?? change.before) as { message: { message: Job } };
          this.#givenUp.add(message.message.messageId ?? "");
        }
        const sent = change.before === undefined && session.startsWith("worker-");
        if (sent && change.table === jobsOf(DELIVER_QUEUE).name) this.#checkHandedOnce(job);
      }
    }
    for (const move of moves) {
      if (canMove(move.from, move.to)) continue;
      this.#violate("lifecycle", `message ${move.messageId} moved from ${move.from} to ${move.to}`);
    }
    for (const id of touched) this.#checkOrphan(id);
  }

  /**
   * A message goes on by itself: it ends two minutes after its receipt at most; or after the last
   * fault, and as long again as it had waited by then, since each retry waits twice as long as the
   * one before. A job waits as long as the clock of the database went back.
   */
  #checkTime(before: MessageRow | undefined, message: MessageRow): void {
    const started = before === undefined || IN_PROGRESS.has(before.state);
    if (!started || IN_PROGRESS.has(message.state) || this.#givenUp.has(message.id)) return;
    // Given up after all its attempts: `settles` says that it is, and the checks at the end why.
    if (message.error?.code === STOPPED) return;
    const { now, disturbedUntil, faults } = this.#simulation;
    const recorded = this.#recorded.get(message.id) ?? now;
    const disturbed = Math.max(0, Math.min(now, disturbedUntil) - recorded);
    const back = faults.struck
      .filter(({ kind }) => kind === "database-clock")
      .reduce((sum, { ms }) => sum + Math.abs(ms), 0);
    const waited = now - recorded - disturbed;
    if (waited <= RECOVERS_WITHIN_MS + disturbed + back) return;
    const after = disturbed > 0 ? "the last fault" : "its receipt";
    const text = `message ${message.id} is ${message.state} ${Math.round(waited / 1000)} s after ${after}`;
    this.#violate("recovers", text);
  }

  /** The worker hands each file to the connectors once. A person may send a dead letter again. */
  #checkHandedOnce(job: Partial<Job>): void {
    const key = `${job.messageId} ${job.payload?.["fileName"]}`;
    if (this.#handed.has(key)) {
      this.#violate("no-unexplained-repeat", `${key} is handed to the connectors twice`);
    }
    this.#handed.add(key);
  }

  /** The state of a message changes by the moves recorded in the same commit, and no other way. */
  #checkMoves(before: State | undefined, message: MessageRow, moves: TransitionRow[]): void {
    const own = moves.filter((move) => move.messageId === message.id).sort((a, b) => a.id - b.id);
    if (own.every((move) => canMove(move.from, move.to))) {
      const start = before ?? (own.length === 0 ? message.state : "received");
      const born = before !== undefined || start === "received" || start === "duplicate";
      try {
        if (!born) throw new Error("a new message is received, or a duplicate");
        const ends = replay(start, own);
        if (ends !== message.state) throw new Error(`the moves recorded end at ${ends}`);
      } catch (error) {
        const text = `message ${message.id} went from ${before ?? "nothing"} to ${message.state}`;
        this.#violate("history-explains", `${text}: ${String(error)}`);
      }
    }
    if (message.state === "delivered" && before !== "delivered") this.#checkArrived(message);
  }

  #checkArrived(message: MessageRow): void {
    const files = this.#world.database.committed(outputs).get(message.id)?.files ?? [];
    const folder = this.#destinationOf(message);
    const missing = files.filter(
      (file) =>
        !folder.arrivals.some((got) => got.name === file.fileName && got.sha256 === file.sha256),
    );
    if (files.length === 0 || missing.length > 0) {
      this.#violate(
        "delivered-means-arrived",
        `message ${message.id} is delivered, and ${missing.length || "no"} file of it is not at ${folder.name}`,
      );
    }
  }

  #destinationOf(message: MessageRow | undefined): OutgoingFolder {
    if (message?.direction !== "outbound") return this.#world.erp;
    const partner = this.#world.partners.find((one) => one.id === message.partnerId);
    return partner?.server ?? this.#world.erp;
  }

  /** A message in progress has a job that moves it on, or nothing ever will: it is lost. */
  #checkOrphan(id: string): void {
    const message = this.#world.message(id);
    if (message === undefined || !IN_PROGRESS.has(message.state)) return;
    const about = (queue: string) =>
      this.#world
        .jobs(queue)
        .map((row) => row.message as Job)
        .filter((job) => job.messageId === id);
    const steps = about(MESSAGES_QUEUE).map((job) => job.type);
    if (message.state !== "mapped") {
      const waited = {
        received: ["message.parse", "contrl.receive"],
        parsed: ["message.parse"],
        validated: ["message.map"],
      }[message.state as "received" | "parsed" | "validated"];
      if (!steps.some((type) => waited.includes(type))) {
        this.#violate(
          "no-orphan",
          `message ${id} is ${message.state}, and no job moves it on (its jobs: ${steps.join(", ") || "none"})`,
        );
      }
      return;
    }
    const output = this.#world.database.committed(outputs).get(id);
    if (output === undefined) {
      if (!steps.includes("message.render")) {
        this.#violate("no-orphan", `message ${id} is mapped, without an output or a job for it`);
      }
      return;
    }
    const underWay = [...about(DELIVER_QUEUE), ...about(EVENTS_QUEUE)].map(
      (job) => job.payload["archiveSha256"],
    );
    const due = output.files.filter((file) => file.deliveredAt === null);
    const forgotten = due.filter((file) => !underWay.includes(file.sha256));
    if (due.length === 0 || forgotten.length > 0) {
      this.#violate(
        "no-orphan",
        `message ${id} is mapped, and ${due.length === 0 ? "all its files are delivered" : `no job delivers ${forgotten.map((file) => file.fileName).join(", ")}`}`,
      );
    }
  }

  // At the end.

  /** The promises of a run where nothing more can happen. */
  atTheEnd(): void {
    this.#oneMessagePerFile();
    this.#history();
    this.#deadLetters();
    for (const business of this.#workload.businesses) this.#checkBusiness(business);
    this.#numbering();
    this.#strangers();
    this.#repeats();
  }

  /** The run did not come to an end: what is left, and where the messages are. */
  stuck(left: readonly string[]): void {
    const inProgress = [...this.#world.database.committed(messages).values()]
      .filter((message) => IN_PROGRESS.has(message.state))
      .map((message) => `${message.id} ${message.state}`);
    this.#violate(
      "settles",
      `still to do after a day: ${left.join(", ")}; messages in progress: ${inProgress.join(", ") || "none"}`,
    );
  }

  #messagesOf(business: Business): MessageRow[] {
    const keys = new Set(business.sent.flatMap((sent) => sent.keys));
    return [...this.#world.database.committed(messages).values()].filter((message) =>
      keys.has(message.idempotencyKey ?? ""),
    );
  }

  /** The replays a person asked for, of the message of a business. */
  #replaysOf(business: Business): MessageRow[] {
    const keys = new Set(business.replays.map((replay) => replay.key));
    return [...this.#world.database.committed(messages).values()].filter(
      (message) => message.replayOf !== null && keys.has(message.idempotencyKey ?? ""),
    );
  }

  #oneMessagePerFile(): void {
    const recorded = new Map<string, string[]>();
    for (const message of this.#world.database.committed(messages).values()) {
      const key = message.idempotencyKey ?? "";
      recorded.set(key, [...(recorded.get(key) ?? []), message.id]);
    }
    const take = (key: string | undefined) => {
      const own = recorded.get(key ?? "") ?? [];
      recorded.delete(key ?? "");
      return own;
    };
    const files = this.#workload.businesses.flatMap((business) => business.sent);
    // By the key of its own, then by the one a sweep gives: that of the second it was written.
    const made = new Map(files.map((sent) => [sent, take(sent.keys[0])]));
    for (const sent of files) {
      const own = made.get(sent) as string[];
      if (own.length === 0) own.push(...take(sent.keys[1]));
      if (own.length > 1 || (own.length === 0 && !this.#absorbed(sent))) {
        this.#violate(
          "one-message-per-file",
          `${sent.folder.name}/${sent.name} was taken, and is ${own.length} messages`,
        );
      }
      if (sent.folder.rejected.some((file) => file.sha256 === sent.sha256)) {
        this.#violate("one-message-per-file", `${sent.folder.name}/${sent.name} was rejected`);
      }
    }
    // A sweep that had no answer records the file again, as a duplicate; or one that compared the
    // time of the file with a time of receipt taken from a clock that was behind.
    const behind = this.#simulation.faults.struck.some(
      ({ at, kind }) => kind === "clock" && /^(connectors|api)-/.test(at),
    );
    for (const sent of files) {
      const again = take(sent.keys[1]);
      const blind = behind || this.#world.unanswered.has(`${sent.folder.name} ${sent.keys[1]}`);
      const duplicates = again.every((id) => this.#world.message(id)?.state === "duplicate");
      if (again.length === 0 || (again.length === 1 && blind && duplicates)) continue;
      const text = `${sent.folder.name}/${sent.name} was recorded again by a sweep`;
      this.#violate("one-message-per-file", text);
    }
    for (const replay of this.#workload.businesses.flatMap((business) => business.replays)) {
      const own = recorded.get(replay.key) ?? [];
      recorded.delete(replay.key);
      if (own.length !== 1) {
        this.#violate("one-message-per-file", `${replay.key} is ${own.length} messages`);
      }
    }
    for (const ids of recorded.values()) {
      this.#violate("one-message-per-file", `message ${ids.join(", ")} comes from no file`);
    }
  }

  /**
   * A file that the gateway left in the folder is asked for first, by its name, its content and
   * the time it was written: the message of the same file sent before it, recorded since by a
   * sweep, passes for its own. It is then put away with no message, and nothing is lost but the
   * trace of a duplicate.
   */
  #absorbed(sent: Sent): boolean {
    if (!sent.folder.processed.some((file) => file.at === sent.at)) return false;
    const others = this.#workload.businesses
      .flatMap((business) => business.sent)
      .filter((one) => one.folder === sent.folder && one.name === sent.name && one.at < sent.at)
      .filter((one) => one.sha256 === sent.sha256);
    const keys = new Set(others.flatMap((one) => one.keys));
    return [...this.#world.database.committed(messages).values()].some(
      (row) => keys.has(row.idempotencyKey ?? "") && (this.#recorded.get(row.id) ?? 0) >= sent.at,
    );
  }

  /** The moves of a message lead from its receipt to its state; a failure says why. */
  #history(): void {
    const moves = new Map<string, TransitionRow[]>();
    for (const move of this.#world.database.committed(transitions).values()) {
      moves.set(move.messageId, [...(moves.get(move.messageId) ?? []), move]);
    }
    for (const message of this.#world.database.committed(messages).values()) {
      const own = (moves.get(message.id) ?? []).sort((a, b) => a.id - b.id);
      try {
        // A duplicate by content is recorded as one: nothing moved it.
        const start = own.length === 0 && message.state === "duplicate" ? "duplicate" : "received";
        const ends = replay(start, own);
        if (ends !== message.state) throw new Error(`its moves end at ${ends}`);
        if (message.state === "failed" && message.error === null)
          throw new Error("it has no error");
        if ((message.state === "duplicate") !== (message.duplicateOf !== null)) {
          throw new Error("a duplicate names its original, and only a duplicate does");
        }
      } catch (error) {
        this.#violate(
          "history-explains",
          `message ${message.id} is ${message.state}: ${String(error)}`,
        );
      }
    }
  }

  #deadLetters(): void {
    const stopped = new Set(
      this.#workload.businesses
        .filter((business) => business.kind === "stopped orders")
        .flatMap((business) => this.#messagesOf(business))
        .filter((message) => message.state !== "duplicate")
        .map((message) => message.id),
    );
    for (const queue of [MESSAGES_QUEUE, DELIVER_QUEUE, EVENTS_QUEUE].map(deadLetterQueue)) {
      for (const row of this.#world.jobs(queue)) {
        const { reason, message } = row.message as { reason: string; message: Job };
        // A document that stops its step each time is given up, and no other one with it.
        const own =
          queue === deadLetterQueue(MESSAGES_QUEUE) && stopped.has(message.messageId ?? "");
        if (own) continue;
        this.#violate(
          "no-dead-letter",
          `${queue}: ${message.type} of ${message.messageId}: ${reason}`,
        );
      }
    }
  }

  #checkBusiness(business: Business): void {
    const all = this.#messagesOf(business);
    const say = (text: string) =>
      `${business.kind} ${business.reference}: ${text} (${all.map((m) => `${m.state}${m.error === null ? "" : ` ${m.error.code}`}`).join(", ")})`;
    const firsts = all.filter((message) => message.state !== "duplicate");
    const replays = this.#replaysOf(business);
    // Refused before its interchange is claimed: the next file that holds it is refused too.
    const damaged = business.kind === "damaged orders" || business.kind === "strange orders";
    // Bytes that differ are two originals when none of them claims its interchange: a damaged file.
    const contents = new Set(business.sent.map((sent) => sent.sha256)).size;
    const stopped = business.kind === "stopped orders";
    // One given up before its interchange was claimed leaves it to the next file that holds it.
    if (firsts.length !== (damaged || this.#unread(business, firsts) ? contents : 1)) {
      this.#violate("processed-once", say(`${firsts.length} messages are not duplicates`));
    }
    const strays = replays.filter((one) => !firsts.some((first) => first.id === one.replayOf));
    if (strays.length > 0) this.#violate("processed-once", say("a replay is of another message"));
    // A replay is a message of its own, which ends as the one it repeats.
    const originals = [...firsts, ...replays];
    const ids = new Set(all.map((message) => message.id));
    if (all.some((one) => one.duplicateOf !== null && !ids.has(one.duplicateOf))) {
      this.#violate("processed-once", say("a duplicate is not one of this file"));
    }
    for (const message of originals) {
      const end = [message.state, ...(message.error === null ? [] : [message.error.code])].join(
        " ",
      );
      const ends = this.#endsOf(business, message);
      this.#simulation.count(`${business.kind} ${end}`);
      if (!ends.includes(end)) {
        this.#violate("processed-once", say(`it ends ${end}, not ${ends.join(" or ")}`));
      }
    }
    if (stopped) this.#checkLetters(firsts);
    for (const message of originals) this.#checkDocuments(business, message, say);
    if (business.kind === "contrl" || business.kind === "mixed") {
      for (const message of originals) this.#checkAnswer(business, message, say);
      return;
    }
    if (business.kind === "confirmation") this.#checkConfirmation(business, originals, say);
    else this.#checkOrders(business, originals, all, say);
    this.#checkVersions(business, originals, say);
  }

  /** How a message may end: for a failure, its code too, as it must fail for its own fault. */
  #endsOf(business: Business, message: MessageRow): readonly string[] {
    switch (business.kind) {
      case "orders":
        return ["delivered"];
      case "damaged orders":
        return [`failed ${DAMAGE}`];
      case "stopped orders":
        // Once mended, and sent through again, it goes to its end.
        return message.replayOf === null ? [`failed ${STOPPED}`] : ["delivered"];
      case "strange orders":
        return ["failed SENDER_NOT_PARTNER"];
      case "mixed":
        return ["failed CONTRL_MIXED"];
      case "confirmation": {
        // What its partner answered, to this message and not to the one it repeats.
        const applied = this.#answersTo(this.#referenceOf(message.id))
          .filter((answer) => this.#stateOf(answer) === "acknowledged")
          .map((answer) => answer.answer);
        const said = new Set(applied);
        if (said.size > 1) return ["one answer only"];
        if (said.has("accepted")) return ["acknowledged"];
        return said.has("rejected") ? ["failed CONTRL_REJECTED"] : ["an answer"];
      }
      case "contrl": {
        const [reference = ""] = business.numbers;
        const answers = this.#answersTo(reference);
        const contrary = answers.filter((other) => other.answer !== business.answer);
        if (contrary.length === 0) return ["acknowledged"];
        // Two that say the contrary: one is taken, whichever was read first, and the other fails.
        const taken = contrary.some((other) => this.#stateOf(other) === "acknowledged");
        return [taken ? "failed CONTRL_NOT_MATCHED" : "acknowledged"];
      }
    }
  }

  /** What is recorded of a CONTRL of a partner: what it says, and whether it was taken. */
  #checkAnswer(business: Business, message: MessageRow, say: (text: string) => string): void {
    const own = [...this.#world.database.committed(acknowledgements).values()]
      .filter((row) => row.contrlMessageId === message.id)
      .map((row) => {
        const taken = row.applied === true ? "taken" : "not taken";
        return `${row.outcome} ${this.#referenceOf(row.messageId)} ${taken}`;
      });
    const taken = message.state === "acknowledged" ? "taken" : "not taken";
    const due =
      business.kind === "mixed" ? "" : `${business.answer} ${business.numbers[0]} ${taken}`;
    if (own.join("; ") === due) return;
    this.#violate("processed-once", say(`its answer is recorded as ${own.join("; ") || "none"}`));
  }

  /** The CONTRLs of the run that answer an interchange, but those in a file refused whole. */
  #answersTo(reference: string): Business[] {
    return this.#workload.businesses.filter(
      (business) => business.kind === "contrl" && business.numbers[0] === reference,
    );
  }

  #referenceOf(messageId: string): string {
    const output = this.#world.database.committed(outputs).get(messageId);
    const sha256 = output?.files[0]?.sha256 ?? "";
    for (const partner of this.#world.partners) {
      const arrival = partner.server.arrivals.find((got) => got.sha256 === sha256);
      if (arrival !== undefined) return readInterchange(arrival.bytes).reference;
    }
    return "";
  }

  #stateOf(business: Business): string | undefined {
    return this.#messagesOf(business).find((message) => message.state !== "duplicate")?.state;
  }

  /** What a person reads of a message that went to its end: each of its documents, in both forms. */
  #checkDocuments(business: Business, message: MessageRow, say: (text: string) => string): void {
    if (!["delivered", "acknowledged"].includes(message.state) || business.kind === "contrl")
      return;
    const own = this.#world.database.committed(documents);
    const whole = [...own.values()].filter(
      ({ messageId, edifact, canonical }) =>
        messageId === message.id &&
        [edifact, canonical].every((sha256) => this.#world.archive.objects.has(sha256 ?? "")),
    );
    if (whole.length === business.numbers.length) return;
    this.#violate("history-explains", say(`${whole.length} documents can be read`));
  }

  /** A document that ended the worker before its file was said to be read, each time. */
  #unread(business: Business, given: readonly MessageRow[]): boolean {
    if (business.kind !== "stopped orders") return false;
    const moves = [...this.#world.database.committed(transitions).values()];
    return !moves.some(
      ({ messageId, to }) => to === "validated" && given.some(({ id }) => id === messageId),
    );
  }

  /** A message that was given up has one dead letter, which holds the job that failed. */
  #checkLetters(stopped: readonly MessageRow[]): void {
    const letters = this.#world
      .jobs(deadLetterQueue(MESSAGES_QUEUE))
      .map((row) => row.message as { message: Job; attempts: number });
    for (const { id } of stopped) {
      const own = letters.filter((letter) => letter.message.messageId === id);
      const attempts = own.map((letter) => letter.attempts);
      if (own.length === 1 && attempts.every((n) => n >= STOPPED_AFTER)) continue;
      const text = `message ${id} was given up, and has letters of ${attempts.join(", ") || "no"} attempts`;
      this.#violate("processed-once", text);
    }
  }

  /** The orders reach the ERP in one file, and the partner gets the CONTRL it asked for. */
  #checkOrders(
    business: Business,
    originals: readonly MessageRow[],
    all: readonly MessageRow[],
    say: (text: string) => string,
  ): void {
    const files = new Map<string, Arrival>();
    for (const arrival of this.#world.erp.arrivals) {
      const orders = ordersOfCsv(arrival.bytes);
      if (orders.some((order) => business.numbers.includes(order))) {
        files.set(arrival.name, arrival);
      }
    }
    const given = [...files.values()].map((file) => ordersOfCsv(file.bytes).join(" "));
    // One file for the message, and one for each of its replays.
    const expected = originals
      .filter((message) => message.state === "delivered")
      .map(() => business.numbers.join(" "));
    if (given.join("; ") !== expected.join("; ")) {
      this.#violate("erp-gets-each-order", say(`the ERP got ${given.join("; ") || "nothing"}`));
    }
    const answers = this.#received(business.partner.server)
      .filter((one) => one.type === "CONTRL" && one.answers?.reference === business.reference)
      .map((one) => (one.answers?.accepted === true ? "accepted" : "rejected"))
      .sort();
    // One for each message that was read: a duplicate by content never is, and a replay is read for
    // the ERP alone.
    const moved = new Set(
      [...this.#world.database.committed(transitions).values()].map((move) => move.messageId),
    );
    const read = all.filter((message) =>
      message.state === "duplicate" ? moved.has(message.id) : !this.#unread(business, [message]),
    ).length;
    const accepted = business.kind === "damaged orders" ? 0 : 1;
    const due =
      business.acknowledge &&
      business.kind !== "strange orders" &&
      !this.#unread(business, originals)
        ? [
            ...Array(accepted).fill("accepted"),
            ...Array(Math.max(0, read - accepted)).fill("rejected"),
          ]
        : [];
    if (answers.join() !== due.join()) {
      this.#violate(
        "acknowledgements",
        say(
          `the partner got ${answers.join(", ") || "no CONTRL"}, not ${due.join(", ") || "none"}`,
        ),
      );
    }
    // The records say the same, and that each arrived: a replay has one if its original has none.
    const ids = new Set([...all, ...originals].map((message) => message.id));
    const records = [...this.#world.database.committed(acknowledgements).values()]
      .filter((row) => row.role === "acknowledgement-sent" && ids.has(row.messageId))
      .map(
        (row) =>
          `${row.outcome === "accepted" ? "accepted" : "rejected"}${row.delivered === true ? "" : ", not delivered"}`,
      )
      .sort();
    if (records.join() !== due.join()) {
      const text = say(`its CONTRLs are recorded as ${records.join("; ") || "none"}`);
      this.#violate("acknowledgements", text);
    }
  }

  /**
   * What a message gave was made by the versions its history names; a replay's are those chosen;
   * and a promotion is heard within a minute, a minute after it at the latest.
   */
  #checkVersions(
    business: Business,
    originals: readonly MessageRow[],
    say: (text: string) => string,
  ): void {
    const moves = [...this.#world.database.committed(transitions).values()];
    for (const message of originals) {
      const mapped = moves.find((move) => move.messageId === message.id && move.to === "mapped");
      if (mapped === undefined) continue;
      const named = mapped.versions?.join() ?? "none";
      const replay = business.replays.find((one) => one.key === message.idempotencyKey);
      if (message.replayOf !== null && named !== replay?.versions.join()) {
        this.#violate("right-version", say(`the replay ran ${named}, not ${replay?.versions}`));
      }
      const output = this.#world.database.committed(outputs).get(message.id);
      if (output?.versions.join() !== named) {
        this.#violate("right-version", say(`its output says ${output?.versions}, not ${named}`));
      }
      if (business.kind !== "orders") continue;
      const files = this.#world.erp.arrivals.filter((got) =>
        output?.files.some((file) => file.fileName === got.name),
      );
      const made = files.map((file) => versionOfCsv(file.bytes));
      if (made.some((version) => version !== named)) {
        this.#violate("right-version", say(`version ${made} made what ${named} is said to`));
      }
      if (message.replayOf === null) this.#checkPromotion(mapped, named, say);
    }
  }

  #checkPromotion(mapped: TransitionRow, named: string, say: (text: string) => string): void {
    const { promotedAt } = this.#world;
    if (promotedAt === undefined) return;
    // A fault may make a step long between the reading of its flow and its end, or move the clock
    // that says how old a flow is, or when the message was mapped.
    const { struck } = this.#simulation.faults;
    const heard = struck
      .filter(({ at, kind }) => kind !== "clock" || at.startsWith("worker-"))
      .reduce((sum, { ms }) => sum + Math.abs(ms), PROMOTION_HEARD_MS);
    // When nothing happened to the workers nor to the database, the news is enough: it does not wait
    // for the flows a worker keeps to expire.
    const disturbed = struck.some(
      ({ at }) => at.startsWith("worker-") || at.includes(" database "),
    );
    const within = disturbed ? heard : PROMOTION_TOLD_MS;
    const after = mapped.at - EPOCH - promotedAt;
    if (after <= within) return;
    this.#simulation.count(
      after <= PROMOTION_HEARD_MS
        ? "messages mapped seconds after a promotion"
        : "messages mapped a minute after a promotion",
    );
    if (named !== secondOrdersVersion.id) {
      const seconds = Math.round(after / 1000);
      this.#violate("right-version", say(`an old version ran ${seconds} s after the promotion`));
    }
  }

  /** The partner gets one interchange for the file of the ERP, and one for each replay. */
  #checkConfirmation(
    business: Business,
    originals: readonly MessageRow[],
    say: (text: string) => string,
  ): void {
    const interchanges = this.#received(business.partner.server).filter((one) =>
      one.documents.includes(business.reference),
    );
    if (interchanges.length !== originals.length) {
      const got = interchanges.map((one) => one.reference).join(", ");
      this.#violate("partner-gets-each-interchange", say(`the partner got ${got || "nothing"}`));
    }
  }

  /** What a partner received, a file that came twice counted once. */
  #received(server: OutgoingFolder): Received[] {
    const byName = new Map(server.arrivals.map((arrival) => [arrival.name, arrival]));
    return [...byName.values()].map((arrival) => readInterchange(arrival.bytes));
  }

  /** The references a partner received are 1, 2, 3... with no gap and no repeat. */
  #numbering(): void {
    for (const partner of this.#world.partners) {
      const key = `${this.#world.environment} ${partner.id} interchange`;
      const counter = this.#world.database.committed(counters).get(key);
      const expected = Array.from(
        { length: (counter?.next ?? 1) - 1 },
        (_, i) => `P${partner.id}${String(i + 1).padStart(6, "0")}`,
      );
      const got = this.#received(partner.server)
        .map((one) => one.reference)
        .sort();
      if (got.join() !== expected.join()) {
        this.#violate(
          "numbering",
          `partner ${partner.id} received ${got.join(", ") || "nothing"}, and ${expected.length} references were given`,
        );
      }
    }
  }

  /** Nothing reached the ERP or a partner that is not in the work of the run. */
  #strangers(): void {
    const names = new Set(
      [...this.#world.database.committed(outputs).values()].flatMap((output) =>
        output.files.map((file) => file.fileName),
      ),
    );
    for (const arrival of this.#world.erp.arrivals) {
      if (!names.has(arrival.name)) {
        this.#violate("erp-gets-each-order", `${arrival.name} is the output of no message`);
      }
    }
  }

  /**
   * A file is written a second time only once its receiver has taken the first, because a fault
   * struck the connectors or the database: with the same name and the same bytes, so that the
   * receiver can tell. No transfer over SFTP can do better
   * (services/connectors/internal/remote/push.go). That the worker hands it once is checked at
   * each commit.
   */
  #repeats(): void {
    const excuse = this.#simulation.faults.struck.some(
      (fault) => fault.at.startsWith("connectors-") || / database /.test(fault.at),
    );
    for (const folder of this.#world.destinations.values()) {
      const first = new Map<string, Arrival>();
      for (const arrival of folder.arrivals) {
        const before = first.get(arrival.name);
        if (before === undefined) {
          first.set(arrival.name, arrival);
          continue;
        }
        this.#simulation.count("files that arrived twice");
        const wrong =
          before.sha256 !== arrival.sha256
            ? "with other bytes"
            : excuse
              ? undefined
              : "and no fault struck the connectors or the database";
        if (wrong !== undefined) {
          const text = `${folder.name} got ${arrival.name} twice, ${wrong}`;
          this.#violate("no-unexplained-repeat", text);
        }
      }
    }
  }
}
