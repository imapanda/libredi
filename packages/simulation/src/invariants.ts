import { canMove, replay } from "@libredi/lifecycle";
import { deadLetterQueue, type Job } from "@libredi/queue";
import { DELIVER_QUEUE, EVENTS_QUEUE, MESSAGES_QUEUE } from "@libredi/worker/pipeline";
import type { Simulation } from "./core/simulation.ts";
import type { Change } from "./postgres/engine.ts";
import {
  counters,
  type JobRow,
  type MessageRow,
  messages,
  outputs,
  type TransitionRow,
  transitions,
} from "./postgres/schema.ts";
import type { Business, Workload } from "./workload.ts";
import { ordersOfCsv, type Received, readInterchange } from "./world/files.ts";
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
  "processed-once",
  "erp-gets-each-order",
  "partner-gets-each-interchange",
  "numbering",
  "acknowledgements",
  "no-dead-letter",
  "history-explains",
  "no-unexplained-repeat",
] as const;
export type Invariant = (typeof INVARIANTS)[number];

/** The states where something is still to be done by a job. */
const IN_PROGRESS = new Set(["received", "parsed", "validated", "mapped"]);

export class Invariants {
  readonly #simulation: Simulation;
  readonly #world: World;
  readonly #workload: Workload;

  constructor(simulation: Simulation, world: World, workload: Workload) {
    this.#simulation = simulation;
    this.#world = world;
    this.#workload = workload;
    world.onCommit = (changes) => this.#atCommit(changes);
  }

  #violate(invariant: Invariant, message: string): void {
    this.#simulation.violate(invariant, message);
  }

  // At every commit.

  #atCommit(changes: readonly Change[]): void {
    const touched = new Set<string>();
    for (const change of changes) {
      if (change.table === messages.name) touched.add(change.key);
      if (change.table.startsWith("pgmq.q_")) {
        const job = ((change.after ?? change.before) as JobRow).message as Partial<Job>;
        // A job read or put off is still there: only one that came or went counts.
        const moved = change.after === undefined || change.before === undefined;
        if (moved && job.messageId !== undefined) touched.add(job.messageId);
      }
      if (change.table === transitions.name) this.#checkMove(change.after as TransitionRow);
    }
    for (const id of touched) this.#checkOrphan(id);
  }

  #checkMove(move: TransitionRow): void {
    if (!canMove(move.from, move.to)) {
      this.#violate("lifecycle", `message ${move.messageId} moved from ${move.from} to ${move.to}`);
    }
    if (move.to !== "delivered") return;
    const message = this.#world.message(move.messageId);
    const files = this.#world.database.committed(outputs).get(move.messageId)?.files ?? [];
    const folder = this.#destinationOf(message);
    const missing = files.filter(
      (file) =>
        !folder.arrivals.some((got) => got.name === file.fileName && got.sha256 === file.sha256),
    );
    if (files.length === 0 || missing.length > 0) {
      this.#violate(
        "delivered-means-arrived",
        `message ${move.messageId} is delivered, and ${missing.length || "no"} file of it is not at ${folder.name}`,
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
    const keys = new Set(business.sent.map((sent) => sent.key));
    return [...this.#world.database.committed(messages).values()].filter((message) =>
      keys.has(message.idempotencyKey ?? ""),
    );
  }

  #oneMessagePerFile(): void {
    const recorded = new Map<string, string[]>();
    for (const message of this.#world.database.committed(messages).values()) {
      const key = message.idempotencyKey ?? "";
      recorded.set(key, [...(recorded.get(key) ?? []), message.id]);
    }
    for (const sent of this.#workload.businesses.flatMap((business) => business.sent)) {
      const own = recorded.get(sent.key) ?? [];
      recorded.delete(sent.key);
      if (own.length !== 1) {
        this.#violate(
          "one-message-per-file",
          `${sent.folder.name}/${sent.name} was taken, and is ${own.length} messages`,
        );
      }
      if (sent.folder.rejected.some((file) => file.name === sent.name)) {
        this.#violate("one-message-per-file", `${sent.folder.name}/${sent.name} was rejected`);
      }
    }
    for (const ids of recorded.values()) {
      this.#violate("one-message-per-file", `message ${ids.join(", ")} comes from no file`);
    }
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
    for (const queue of [MESSAGES_QUEUE, DELIVER_QUEUE, EVENTS_QUEUE].map(deadLetterQueue)) {
      for (const row of this.#world.jobs(queue)) {
        const { reason, message } = row.message as { reason: string; message: Job };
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
    const originals = all.filter((message) => message.state !== "duplicate");
    const damaged = business.kind === "damaged orders";
    // Bytes that differ are two originals when none of them claims its interchange: a damaged file.
    const contents = new Set(business.sent.map((sent) => sent.sha256)).size;
    if (originals.length !== (damaged ? contents : 1)) {
      this.#violate("processed-once", say(`${originals.length} messages are not duplicates`));
    }
    const ids = new Set(all.map((message) => message.id));
    if (all.some((one) => one.duplicateOf !== null && !ids.has(one.duplicateOf))) {
      this.#violate("processed-once", say("a duplicate is not one of this file"));
    }
    const ends = {
      orders: "delivered",
      "damaged orders": "failed",
      confirmation: "acknowledged",
      contrl: "acknowledged",
    }[business.kind];
    for (const message of originals) {
      if (message.state !== ends) this.#violate("processed-once", say(`it must end ${ends}`));
    }
    if (business.kind === "contrl") return;
    if (business.kind === "confirmation") this.#checkConfirmation(business, originals, say);
    else this.#checkOrders(business, originals, all, say);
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
    const expected = business.kind === "orders" ? [business.numbers.join(" ")] : [];
    if (given.join("; ") !== expected.join("; ")) {
      this.#violate("erp-gets-each-order", say(`the ERP got ${given.join("; ") || "nothing"}`));
    }
    const answers = this.#received(business.partner.server)
      .filter((one) => one.type === "CONTRL" && one.answers?.reference === business.reference)
      .map((one) => (one.answers?.accepted === true ? "accepted" : "rejected"))
      .sort();
    // One for each message that was read: a duplicate by content never is.
    const read = all.filter(
      (message) =>
        originals.includes(message) ||
        [...this.#world.database.committed(transitions).values()].some(
          (move) => move.messageId === message.id,
        ),
    ).length;
    const accepted = business.kind === "orders" ? 1 : 0;
    const due = business.acknowledge
      ? [...Array(accepted).fill("accepted"), ...Array(read - accepted).fill("rejected")]
      : [];
    if (answers.join() !== due.join()) {
      this.#violate(
        "acknowledgements",
        say(
          `the partner got ${answers.join(", ") || "no CONTRL"}, not ${due.join(", ") || "none"}`,
        ),
      );
    }
  }

  /** The partner gets one interchange for the file of the ERP. */
  #checkConfirmation(
    business: Business,
    originals: readonly MessageRow[],
    say: (text: string) => string,
  ): void {
    const interchanges = this.#received(business.partner.server).filter((one) =>
      one.documents.includes(business.reference),
    );
    if (originals.length === 1 && interchanges.length !== 1) {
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
   * A file is sent a second time only after a fault, and only if its receiver had taken the first:
   * then under the same name, with the same bytes, so that the receiver can tell. No transfer over
   * SFTP can do better (services/connectors/internal/remote/push.go).
   */
  #repeats(): void {
    for (const folder of this.#world.destinations.values()) {
      const first = new Map<string, Arrival>();
      for (const arrival of folder.arrivals) {
        const before = first.get(arrival.name);
        if (before === undefined) {
          first.set(arrival.name, arrival);
          continue;
        }
        this.#simulation.count("files that arrived twice");
        if (before.sha256 !== arrival.sha256) {
          this.#violate(
            "no-unexplained-repeat",
            `${folder.name} got two files named ${arrival.name}, which differ`,
          );
        } else if (this.#simulation.faults.struck.length === 0) {
          this.#violate(
            "no-unexplained-repeat",
            `${folder.name} got ${arrival.name} twice, in a run without a fault`,
          );
        }
      }
    }
  }
}
