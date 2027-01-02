import { type DeadLetter, deadLetterQueue, redrive } from "@libredi/queue";
import { DELIVER_QUEUE } from "@libredi/worker/pipeline";
import { SimProcess, type Simulation } from "./core/simulation.ts";
import { SimClient } from "./postgres/client.ts";
import { flows, type MessageRow, messages, versions } from "./postgres/schema.ts";
import type { IntakeAnswer } from "./world/api.ts";
import { dropKey, uploadKeys } from "./world/connectors.ts";
import {
  confirmationFile,
  mixed,
  ordersFile,
  partnerContrl,
  readInterchange,
  rewritten,
  sha256Of,
} from "./world/files.ts";
import type { Arrival, IncomingFolder } from "./world/outside.ts";
import type { Partner, World } from "./world/world.ts";

/*
 * What happens outside during a run: partners send orders, sometimes twice, sometimes damaged; the
 * ERP confirms orders; each takes the files it receives, and the partners acknowledge the
 * interchanges. What each file must become is kept beside it, for the checks.
 */

/** A file given to Libredi, and the keys its message may be recorded under. */
export interface Sent {
  readonly name: string;
  readonly folder: IncomingFolder;
  readonly sha256: string;
  /** Once the folder took it: its own key, then the one a sweep of the folder would give it. */
  keys: readonly string[];
  /** When the folder took it, in ms of the run. */
  at: number;
}

/** An interchange or an ERP file, however many times it is sent. */
export interface Business {
  readonly kind:
    | "orders"
    | "damaged orders"
    | "stopped orders"
    | "strange orders"
    | "confirmation"
    | "contrl"
    | "mixed";
  readonly partner: Partner;
  /** The control reference; for a confirmation, its number. */
  readonly reference: string;
  /** The orders it holds. */
  readonly numbers: readonly string[];
  /** The partner asks for a CONTRL. */
  readonly acknowledge: boolean;
  readonly sent: Sent[];
  /** The replays a person asked for, by the key of each request. */
  readonly replays: Replay[];
  /** A CONTRL: the interchange it answers (also in `numbers`), and what it says. */
  readonly answer?: Answer;
}

export type Answer = "accepted" | "rejected";

/** A message sent through again by a person, and the mapping versions they chose. */
export interface Replay {
  readonly key: string;
  readonly versions: readonly string[];
}

/** What the connectors say of a server that refuses or closes their connections. */
const SERVER_DOWN = /connection (refused|reset by peer)$/;
/** The states a person can send a message through again from. */
const ENDED = new Set(["failed", "delivered", "acknowledged"]);

/** What a partner sends besides orders that are right, by the draw each comes from. */
const KINDS = [
  [0.96, "strange orders"],
  [0.9, "damaged orders"],
  [0.84, "stopped orders"],
] as const;

/** The attempts of a step of a message, 16, are over within an hour (PIPELINE_RETRY). */
const GIVEN_UP_WITHIN_MS = 4_000_000;

/** A worker keeps a flow for a minute at most, and a step of a message is short of ten seconds. */
export const PROMOTION_HEARD_MS = 70_000;
/** With no fault, each is told of a promotion at once, and a step of a message is over by then. */
export const PROMOTION_TOLD_MS = 15_000;

export class Workload {
  readonly businesses: Business[] = [];
  /** Who asks for replays, in a browser: it never dies. */
  readonly #person = new SimProcess("person", 1, true);
  readonly #world: World;
  readonly #simulation: Simulation;
  /** The interchanges each partner has read, so that it answers each once. */
  readonly #answered = new Set<string>();

  constructor(world: World, simulation: Simulation) {
    this.#world = world;
    this.#simulation = simulation;
  }

  /** Plans the files of the run, in its first seconds, and how they are received. */
  start(files: readonly number[], withinMs: number): void {
    const { dice } = this.#simulation;
    const promotion = dice.chance("promotion", 0.4)
      ? dice.roll("promotion at") * withinMs * 1.5
      : undefined;
    if (promotion !== undefined) {
      this.#later(promotion, () => this.#waitFor(this.#world.promoteOrders()));
    }
    // Some partners give every file the same name, which they may use again once it is free (#661).
    const one = new Set(
      this.#world.partners.filter(({ id }) => dice.chance(`one name for partner ${id}`, 0.3)),
    );
    for (const i of files) {
      const item = `file ${i}`;
      const partner = dice.pick(`${item} partner`, this.#world.partners);
      // Some come once every worker must have heard of the promotion, by the news or by itself.
      const late = promotion !== undefined && dice.chance(`${item} late`, 0.5);
      const after = dice.chance(`${item} very late`, 0.5) ? PROMOTION_HEARD_MS : PROMOTION_TOLD_MS;
      const from = late ? promotion + after : 0;
      const at = from + dice.roll(`${item} at`) * withinMs;
      const business = this.#plan(i, partner);
      this.businesses.push(business);
      const bytes = this.#bytesOf(business);
      const confirmation = business.kind === "confirmation";
      const folder = confirmation ? partner.drop : partner.gateway;
      const extension = confirmation ? "csv" : "edi";
      const nameOf = (more: string) =>
        one.has(partner) ? `file.${extension}` : `${item.replace(" ", "-")}${more}.${extension}`;
      this.#send(business, folder, nameOf(""), bytes, at);
      const stopped = business.kind === "stopped orders";
      if (stopped) {
        // One that ends the worker takes the jobs of its other consumers with it (#903).
        const { workerConcurrency, workerBatch } = this.#world.options;
        const alone = workerConcurrency === 1 && workerBatch === 1;
        const how = alone && dice.chance(`${item} ends the worker`, 0.5) ? "end" : "error";
        this.#world.stopsOn.set(business.numbers[0] as string, how);
      }
      if (dice.chance(`${item} replayed`, stopped ? 0.7 : 0.3)) {
        const given = stopped ? GIVEN_UP_WITHIN_MS : 0;
        this.#later(given + at + dice.roll(`${item} replayed at`) * withinMs * 2, () =>
          this.#replay(business, item),
        );
      }
      // Sent again: the same file, its bytes under another name, or the same interchange in others.
      const again = (what: string, name: string, other: Uint8Array) => {
        const soon = dice.chance(`${item} ${what} soon`, 0.5) ? 50 : withinMs * 2;
        const later = at + dice.roll(`${item} ${what} at`) * soon;
        this.#send(business, folder, name, other, later);
      };
      if (dice.chance(`${item} twice`, 0.2)) again("twice", nameOf(""), bytes);
      if (confirmation) continue;
      if (dice.chance(`${item} copied`, 0.25)) again("copy", nameOf("-copy"), bytes);
      if (dice.chance(`${item} rewritten`, 0.2)) {
        again("rewritten", nameOf("-rewritten"), rewritten(bytes));
      }
    }
    this.#watchLetters();
    for (const partner of this.#world.partners) {
      partner.server.onArrival = (arrival) => this.#taken(partner, arrival);
    }
    this.#world.erp.onArrival = (arrival) => this.#taken(undefined, arrival);
  }

  #plan(i: number, partner: Partner): Business {
    const { dice } = this.#simulation;
    const draw = dice.roll(`file ${i} kind`);
    const number = String(i).padStart(4, "0");
    if (draw < 0.35) {
      const reference = `ORS-${number}`;
      const business = { partner, reference, numbers: [reference], acknowledge: true };
      return { kind: "confirmation", ...business, sent: [], replays: [] };
    }
    const orders = dice.between(`file ${i} orders`, 1, 3);
    return {
      kind: KINDS.find(([from]) => draw > from)?.[1] ?? "orders",
      partner,
      reference: `R${partner.id}${number}`,
      numbers: Array.from({ length: orders }, (_, n) => `PO-${number}-${n + 1}`),
      acknowledge: dice.chance(`file ${i} asks`, 0.7),
      sent: [],
      replays: [],
    };
  }

  #bytesOf(business: Business): Uint8Array {
    const { partner, reference, numbers, acknowledge } = business;
    if (business.kind === "confirmation") return confirmationFile(reference, partner.gln);
    return ordersFile({
      // A file that says it is another partner's: of one that took the wrong account, or worse.
      sender:
        business.kind === "strange orders"
          ? (this.#world.partners.find((other) => other !== partner) as Partner).gln
          : partner.gln,
      reference,
      numbers,
      acknowledge,
      damaged: business.kind === "damaged orders",
    });
  }

  #send(
    business: Business,
    folder: IncomingFolder,
    name: string,
    bytes: Uint8Array,
    at: number,
  ): void {
    const sent: Sent = { name, folder, sha256: sha256Of(bytes), keys: [], at: 0 };
    business.sent.push(sent);
    const put = () => {
      const file = folder.put(name, bytes);
      if (file === undefined) {
        // One of that name is still there: its sender is told so, and tries again.
        this.#simulation.count("files refused for their name");
        this.#later(30_000, put);
        return;
      }
      const drop = business.kind === "confirmation";
      sent.keys = drop ? [dropKey(folder.name, file)] : uploadKeys(folder.name, file);
      sent.at = file.at;
    };
    this.#later(at - this.#simulation.now, put);
  }

  /** Something outside happens in `ms`: the run does not end before. */
  #later(ms: number, act: () => void): void {
    this.#world.pending++;
    this.#simulation.after(ms, () => {
      this.#world.pending--;
      act();
    });
  }

  /** Something outside goes on for a while: the run does not end before it. */
  #waitFor(work: Promise<void>): void {
    this.#world.pending++;
    work.then(
      () => this.#world.pending--,
      (error: unknown) => this.#simulation.break(error),
    );
  }

  /** The message of a business that is no duplicate, if it is recorded. */
  #original(business: Business): MessageRow | undefined {
    const keys = new Set(business.sent.flatMap((sent) => sent.keys));
    return [...this.#world.database.committed(messages).values()].find(
      (message) => message.state !== "duplicate" && keys.has(message.idempotencyKey ?? ""),
    );
  }

  /**
   * A person sends a message through again, sometimes before it has ended, which is refused, and
   * sometimes with two clicks: requests with the same key until one is answered.
   */
  #replay(business: Business, item: string): void {
    const { dice } = this.#simulation;
    const ask = async (click: number): Promise<void> => {
      for (let n = 1; n <= 200; n++) {
        const message = this.#original(business);
        const early = dice.chance(`${item} replay ${click} ${n} early`, 0.3);
        if (message?.flowId != null && (early || ENDED.has(message.state))) {
          // A person looked at the reason, and mended what stopped it.
          if (business.kind === "stopped orders" && message.state === "failed") {
            this.#world.stopsOn.delete(business.numbers[0] as string);
          }
          const replay = replays.get(message.id) ?? this.#chosen(message, `replay-${item}`);
          replays.set(message.id, replay);
          const mappings = replay.versions.map((id) => this.#mappingOf(id));
          // Someone who does not want a second delivery is told that it would be one (#868).
          const deliverAgain = dice.chance(`${item} delivered again`, 0.7);
          const answer = await this.#world
            .askApi("POST replay", (api) =>
              api.replay({
                ...{ deliverAgain },
                environment: this.#world.environment,
                messageId: message.id,
                mappings,
                idempotencyKey: replay.key,
                tokenId: "person",
              }),
            )
            .catch((): IntakeAnswer => ({ status: 503 }));
          if (answer.code === "WOULD_DELIVER_AGAIN" && !deliverAgain) {
            this.#simulation.count("replays that would deliver again");
            return;
          }
          if (answer.status === 200 || answer.status === 201) {
            if (!business.replays.includes(replay)) business.replays.push(replay);
            return;
          }
          // Not ended yet, or the api unavailable: any other answer is not one to this request.
          if ((answer.status !== 409 || answer.code !== undefined) && answer.status < 500) {
            const { status, code = "" } = answer;
            this.#world.onError("person", `a replay is answered ${status} ${code}`);
          }
        }
        await this.#simulation.sleep(1_000 + dice.roll(`${item} replay ${click} ${n}`) * 20_000);
      }
      // A message that never ends cannot be replayed, and breaks a promise of its own.
      if (ENDED.has(this.#original(business)?.state ?? "")) {
        this.#world.onError("person", "a replay is never taken");
      }
    };
    const replays = new Map<string, Replay>();
    const clicks = dice.chance(`${item} clicked twice`, 0.4) ? 2 : 1;
    this.#simulation.as(this.#person, () => {
      for (let click = 1; click <= clicks; click++) this.#waitFor(ask(click));
    });
  }

  /**
   * Told by an alert that a delivery was given up because its server was down, a person sends it
   * again from the dead-letter queue (docs/operations.md), until the letter is gone. Not a replay:
   * the file may have arrived, and would come again under another reference. A letter for any other
   * reason stays, and breaks a promise.
   */
  #watchLetters(): void {
    const handled = new Set<number>();
    const queue = deadLetterQueue(DELIVER_QUEUE);
    this.#world.onLetter = (id, letter) => {
      if (handled.has(id) || !SERVER_DOWN.test(letter.reason)) return;
      handled.add(id);
      this.#simulation.count("deliveries sent again by a person");
      const wait = 30_000 + this.#simulation.dice.roll(`letter ${handled.size}`) * 600_000;
      const there = () => this.#world.jobs(queue).some((row) => row.id === id);
      this.#later(wait, () => {
        this.#simulation.as(this.#person, () => {
          this.#waitFor(
            (async () => {
              const select = (one: DeadLetter) => one.id === letter.id;
              while (there()) {
                const client = new SimClient(this.#world.database, this.#person);
                await redrive(client, DELIVER_QUEUE, { select }).catch((error: unknown) =>
                  this.#world.onError("person", String(error)),
                );
                await client.end();
                if (there()) await this.#simulation.sleep(61_000);
              }
            })(),
          );
        });
      });
    };
  }

  /** The versions of a replay: those the flow runs now, or those the message ran first. */
  #chosen(message: MessageRow, key: string): Replay {
    const flow = this.#world.database.committed(flows).get(message.flowId ?? "");
    const first = flow?.messageType === "ORDERS" && this.#simulation.dice.chance(key, 0.5);
    return { key, versions: first ? ["1"] : (flow?.versionIds ?? []) };
  }

  #mappingOf(versionId: string): { mappingId: string; version: number } {
    const row = this.#world.database.committed(versions).get(versionId);
    if (row === undefined) throw new Error(`no mapping version ${versionId}`);
    return { mappingId: row.mappingId, version: row.version };
  }

  /** The receiver takes a file away, some at once, others later, then reads it. */
  #taken(partner: Partner | undefined, arrival: Arrival): void {
    const { dice } = this.#simulation;
    const who = `${partner?.server.name ?? "erp"} ${arrival.name} ${arrival.at}`;
    const wait = dice.chance(`${who} at once`, 0.4) ? 20 : 20_000;
    this.#later(dice.roll(`${who} takes`) * wait, () => {
      (partner?.server ?? this.#world.erp).take(arrival);
      if (partner === undefined) return;
      const received = readInterchange(arrival.bytes);
      if (received.type === "ORDRSP" && !this.#answered.has(received.reference)) {
        this.#answered.add(received.reference);
        this.#acknowledge(partner, received.reference, arrival);
      }
    });
  }

  /**
   * The partner answers an interchange, as soon as it has it or later: once, or twice, in the same
   * file, in another one, or to say the contrary; or also in a file that holds orders, which Libredi
   * refuses whole, and which says the contrary so that it shows if its answer is taken.
   */
  #acknowledge(partner: Partner, reference: string, arrival: Arrival): void {
    const { dice } = this.#simulation;
    const way = dice.roll(`answer ${reference}`);
    const answer: Answer = dice.chance(`answer ${reference} no`, 0.2) ? "rejected" : "accepted";
    const contrary: Answer = answer === "accepted" ? "rejected" : "accepted";
    const send = (kind: "contrl" | "mixed", own: string, says: Answer, copies = 1) => {
      const business: Business = {
        kind,
        partner,
        reference: own,
        numbers: [reference],
        acknowledge: false,
        sent: [],
        replays: [],
        answer: says,
      };
      this.businesses.push(business);
      const contrl = partnerContrl(arrival.bytes, own, says === "rejected");
      const bytes = kind === "contrl" ? contrl : mixed(contrl, partner.gln, `M${own}`);
      for (let copy = 1; copy <= copies; copy++) {
        const name = `contrl-${own}-${copy}.edi`;
        const soon = dice.chance(`${name} at once`, 0.5) ? 20 : 10_000;
        const at = this.#simulation.now + dice.roll(`${name} at`) * soon;
        this.#send(business, partner.gateway, name, bytes, at);
      }
    };
    if (way > 0.9) send("mixed", `C${reference}`, contrary);
    else send("contrl", `C${reference}`, answer, way < 0.15 ? 2 : 1);
    if (way > 0.9 || (way > 0.15 && way < 0.25)) send("contrl", `D${reference}`, answer);
    if (way > 0.25 && way < 0.35) send("contrl", `D${reference}`, contrary);
  }
}
