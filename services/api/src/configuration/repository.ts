import {
  type Endpoint,
  type Flow,
  flowKey,
  type InterchangeNumbering,
  type Mapping,
  type MappingVersion,
  nextReference,
  type Partner,
} from "./model.ts";

export interface NewNumbering {
  readonly prefix: string;
  readonly width: number;
  readonly next?: number | undefined;
}

/** Nobody set the numbers yet, and the next one is not given: 1 is a choice too. */
export class NumberingUnchosen extends Error {
  override readonly name = "NumberingUnchosen";
}

/** Going back would give a reference that an interchange has already. */
export class NumberingGoesBack extends Error {
  override readonly name = "NumberingGoesBack";
}

/** The number does not fit the width, or the 14 characters of a reference. */
export class NumberingTooLong extends Error {
  override readonly name = "NumberingTooLong";
}

/**
 * Where the configuration is kept. The in-memory implementation serves tests and the first
 * releases; the PostgreSQL one writes the tables of PR #237, and runs `transaction` as one
 * database transaction, so that a promotion is all or nothing.
 */
export interface ConfigurationRepository {
  transaction<T>(work: () => Promise<T>): Promise<T>;
  /**
   * Inside a transaction: takes the partners of an environment until it ends, so that what it
   * checks of them (names, identifiers) still holds when it writes. Two registrations at the same
   * moment are taken one after the other.
   */
  lockPartners(environment: string): Promise<void>;
  nextId(): Promise<string>;

  listPartners(environment: string): Promise<Partner[]>;
  getPartner(environment: string, id: string): Promise<Partner | undefined>;
  savePartner(partner: Partner): Promise<void>;
  /** The numbering of the interchanges to a partner that exists; `unset` when it has no counter. */
  getNumbering(partnerId: string): Promise<InterchangeNumbering>;
  /**
   * Sets it, as one step: without `next`, the next number stays. Throws NumberingUnchosen without
   * `next` when it is `unset`, NumberingGoesBack for a number before the next one of a counter that
   * gave some, and NumberingTooLong for one that does not fit.
   */
  setNumbering(partnerId: string, numbering: NewNumbering): Promise<InterchangeNumbering>;

  listEndpoints(environment: string): Promise<Endpoint[]>;
  getEndpoint(environment: string, id: string): Promise<Endpoint | undefined>;
  saveEndpoint(endpoint: Endpoint): Promise<void>;

  listMappings(): Promise<Mapping[]>;
  getMapping(id: string): Promise<Mapping | undefined>;
  saveMapping(mapping: Mapping): Promise<void>;
  listVersions(mappingId: string): Promise<MappingVersion[]>;
  getVersion(mappingId: string, version: number): Promise<MappingVersion | undefined>;
  saveVersion(version: MappingVersion): Promise<void>;

  listFlows(environment: string): Promise<Flow[]>;
  getFlow(environment: string, id: string): Promise<Flow | undefined>;
  saveFlow(flow: Flow): Promise<void>;
}

const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name);

export class InMemoryConfigurationRepository implements ConfigurationRepository {
  #counter = 0;
  readonly #partners = new Map<string, Partner>();
  readonly #endpoints = new Map<string, Endpoint>();
  readonly #mappings = new Map<string, Mapping>();
  readonly #versions = new Map<string, MappingVersion>();
  readonly #flows = new Map<string, Flow>();
  readonly #numbering = new Map<string, InterchangeNumbering>();
  #queue: Promise<unknown> = Promise.resolve();

  /** One at a time: what a transaction reads cannot change before it writes. */
  transaction<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(work);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  /** Nothing to take: transactions already run one at a time here. */
  async lockPartners(_environment: string): Promise<void> {}

  async nextId(): Promise<string> {
    this.#counter += 1;
    return String(this.#counter);
  }

  async listPartners(environment: string) {
    return [...this.#partners.values()].filter((p) => p.environment === environment).sort(byName);
  }
  async getPartner(environment: string, id: string) {
    const partner = this.#partners.get(id);
    return partner?.environment === environment ? partner : undefined;
  }
  async savePartner(partner: Partner) {
    this.#partners.set(partner.id, partner);
  }

  /** Never used here: the worker numbers in PostgreSQL. */
  async getNumbering(partnerId: string): Promise<InterchangeNumbering> {
    return this.#numbering.get(partnerId) ?? { prefix: "", width: 0, next: 1, state: "unset" };
  }
  async setNumbering(partnerId: string, { prefix, width, ...input }: NewNumbering) {
    const next = input.next ?? this.#numbering.get(partnerId)?.next;
    if (next === undefined) throw new NumberingUnchosen();
    const numbering: InterchangeNumbering = { prefix, width, next, state: "set" };
    if (nextReference(numbering) === null) throw new NumberingTooLong();
    this.#numbering.set(partnerId, numbering);
    return numbering;
  }

  async listEndpoints(environment: string) {
    return [...this.#endpoints.values()].filter((e) => e.environment === environment).sort(byName);
  }
  async getEndpoint(environment: string, id: string) {
    const endpoint = this.#endpoints.get(id);
    return endpoint?.environment === environment ? endpoint : undefined;
  }
  async saveEndpoint(endpoint: Endpoint) {
    this.#endpoints.set(endpoint.id, endpoint);
  }

  async listMappings() {
    return [...this.#mappings.values()].sort(byName);
  }
  async getMapping(id: string) {
    return this.#mappings.get(id);
  }
  async saveMapping(mapping: Mapping) {
    this.#mappings.set(mapping.id, mapping);
  }
  async listVersions(mappingId: string) {
    return [...this.#versions.values()]
      .filter((v) => v.mappingId === mappingId)
      .sort((a, b) => b.version - a.version);
  }
  async getVersion(mappingId: string, version: number) {
    return this.#versions.get(JSON.stringify([mappingId, version]));
  }
  async saveVersion(version: MappingVersion) {
    this.#versions.set(JSON.stringify([version.mappingId, version.version]), version);
  }

  async listFlows(environment: string) {
    return [...this.#flows.values()].filter((f) => f.environment === environment).sort(byName);
  }
  async getFlow(environment: string, id: string) {
    const flow = this.#flows.get(id);
    return flow?.environment === environment ? flow : undefined;
  }
  async saveFlow(flow: Flow) {
    const same = [...this.#flows.values()].find(
      (other) =>
        other.id !== flow.id &&
        other.environment === flow.environment &&
        flowKey(other) === flowKey(flow),
    );
    if (same !== undefined) throw new Error(`flow ${same.id} already handles this message`);
    this.#flows.set(flow.id, flow);
  }
}
