import type { Simulation } from "./core/simulation.ts";
import { messages } from "./postgres/schema.ts";
import { uploadKey } from "./world/connectors.ts";
import {
  confirmationFile,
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

/** A file given to Libredi, and the key its message is recorded under. */
export interface Sent {
  readonly name: string;
  readonly folder: IncomingFolder;
  readonly key: string;
  readonly sha256: string;
}

/** An interchange or an ERP file, however many times it is sent. */
export interface Business {
  readonly kind: "orders" | "damaged orders" | "confirmation" | "contrl";
  readonly partner: Partner;
  /** The control reference; for a confirmation, its number. */
  readonly reference: string;
  /** The orders it holds. */
  readonly numbers: readonly string[];
  /** The partner asks for a CONTRL. */
  readonly acknowledge: boolean;
  readonly sent: Sent[];
}

export class Workload {
  readonly businesses: Business[] = [];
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
    for (const i of files) {
      const item = `file ${i}`;
      const partner = dice.pick(`${item} partner`, this.#world.partners);
      const at = dice.roll(`${item} at`) * withinMs;
      const business = this.#plan(i, partner);
      this.businesses.push(business);
      const bytes = this.#bytesOf(business);
      const confirmation = business.kind === "confirmation";
      const folder = confirmation ? partner.drop : partner.gateway;
      const extension = confirmation ? "csv" : "edi";
      this.#send(business, folder, `${item.replace(" ", "-")}.${extension}`, bytes, at);
      if (confirmation) continue;
      // Sent again: the same bytes under another name, or the same interchange in other bytes.
      const again = (name: string, other: Uint8Array) => {
        const soon = dice.chance(`${item} ${name} soon`, 0.5) ? 50 : withinMs * 2;
        const later = at + dice.roll(`${item} ${name} at`) * soon;
        this.#send(business, folder, `${item.replace(" ", "-")}-${name}.edi`, other, later);
      };
      if (dice.chance(`${item} copied`, 0.25)) again("copy", bytes);
      if (dice.chance(`${item} rewritten`, 0.2)) again("rewritten", rewritten(bytes));
    }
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
      const business = { partner, reference, numbers: [reference], acknowledge: true, sent: [] };
      return { kind: "confirmation", ...business };
    }
    const orders = dice.between(`file ${i} orders`, 1, 3);
    return {
      kind: draw > 0.9 ? "damaged orders" : "orders",
      partner,
      reference: `R${partner.id}${number}`,
      numbers: Array.from({ length: orders }, (_, n) => `PO-${number}-${n + 1}`),
      acknowledge: dice.chance(`file ${i} asks`, 0.7),
      sent: [],
    };
  }

  #bytesOf(business: Business): Uint8Array {
    const { partner, reference, numbers, acknowledge } = business;
    if (business.kind === "confirmation") return confirmationFile(reference, partner.gln);
    return ordersFile({
      sender: partner.gln,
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
    const sha256 = sha256Of(bytes);
    const key =
      business.kind === "confirmation"
        ? `connectors:${folder.name}:${sha256}`
        : uploadKey(folder.name, `/in/${name}`, sha256);
    business.sent.push({ name, folder, key, sha256 });
    this.#later(at - this.#simulation.now, () => folder.put(name, bytes));
  }

  /** Something outside happens in `ms`: the run does not end before. */
  #later(ms: number, act: () => void): void {
    this.#world.pending++;
    this.#simulation.after(ms, () => {
      this.#world.pending--;
      act();
    });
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
   * The partner's CONTRL for an interchange, sent once Libredi knows that the interchange was
   * delivered: one that comes sooner is not matched (#607), and is not part of the model yet.
   */
  #acknowledge(partner: Partner, reference: string, arrival: Arrival): void {
    const known = [...this.#world.database.committed(messages).values()].find((message) =>
      this.#world.sentAs(message.id, arrival.sha256),
    );
    if (known?.state !== "delivered") {
      if (known?.state === "failed") return;
      this.#later(1_000, () => this.#acknowledge(partner, reference, arrival));
      return;
    }
    const business: Business = {
      kind: "contrl",
      partner,
      reference: `C${reference}`,
      numbers: [reference],
      acknowledge: false,
      sent: [],
    };
    this.businesses.push(business);
    const bytes = partnerContrl(arrival.bytes, business.reference);
    this.#send(
      business,
      partner.gateway,
      `contrl-${reference}.edi`,
      bytes,
      this.#simulation.now + this.#simulation.dice.roll(`contrl ${reference}`) * 5_000,
    );
  }
}
