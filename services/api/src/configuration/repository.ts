import {
  contrlEndpointOf,
  type Endpoint,
  type Flow,
  flowKey,
  type InterchangeNumbering,
  type ListedMapping,
  type Mapping,
  type MappingVersion,
  type MappingVersionInfo,
  nextReference,
  type Partner,
  type RoutedMessage,
} from "./model.ts";
import type { ListQuery, Position } from "./pages.ts";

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
   * moment are taken one after the other. Hold it for reads and writes only, never for work whose
   * length someone else decides (#655); one that waits too long for it is refused (503).
   */
  lockPartners(environment: string): Promise<void>;
  nextId(): Promise<string>;

  /** The lists are by name, then by id; `query` narrows them, and gives a page of them (#702). */
  listPartners(
    environment: string,
    query?: Pick<ListQuery, "name" | "after" | "limit">,
  ): Promise<Partner[]>;
  /** The partners of an environment that have an identifier of one of these values. */
  partnersIdentifiedBy(environment: string, values: readonly string[]): Promise<Partner[]>;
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

  listEndpoints(environment: string, query?: Omit<ListQuery, "endpointId">): Promise<Endpoint[]>;
  getEndpoint(environment: string, id: string): Promise<Endpoint | undefined>;
  /** The endpoint of an environment with this id or, when there is none, this name. */
  findEndpoint(environment: string, idOrName: string): Promise<Endpoint | undefined>;
  /** Inside a transaction: another change of the endpoint waits until it ends (#699). */
  lockEndpoint(id: string): Promise<void>;
  /** Whether a file came through an endpoint, or left by it. */
  endpointUsed(id: string): Promise<boolean>;
  saveEndpoint(endpoint: Endpoint): Promise<void>;

  /** Every mapping, each with its newest version's number: no version is read for it (#581). */
  listMappings(query?: Pick<ListQuery, "name" | "after" | "limit">): Promise<ListedMapping[]>;
  getMapping(id: string): Promise<ListedMapping | undefined>;
  /** Inside a transaction: the versions of the mapping are added one after the other until it ends. */
  lockMapping(id: string): Promise<void>;
  saveMapping(mapping: Mapping): Promise<void>;
  /** At most `limit` versions older than `before`, newest first, without their documents. */
  listVersions(
    mappingId: string,
    page: { readonly limit: number; readonly before?: number | undefined },
  ): Promise<MappingVersionInfo[]>;
  /** One version without its document: whether there is one, and its status. */
  getVersionInfo(mappingId: string, version: number): Promise<MappingVersionInfo | undefined>;
  getVersion(mappingId: string, version: number): Promise<MappingVersion | undefined>;
  /** Adds a version: its number is taken by no other, or it is refused. */
  addVersion(version: MappingVersion): Promise<void>;
  /** Freezes a draft: production may run it from `at` on. A version that is no draft stays as it is. */
  promoteVersion(mappingId: string, version: number, at: Date): Promise<void>;

  listFlows(environment: string, query?: ListQuery): Promise<Flow[]>;
  getFlow(environment: string, id: string): Promise<Flow | undefined>;
  /** The enabled flows that could handle a message, by id: see `ConfigurationService.flowsFor`. */
  flowsFor(message: RoutedMessage): Promise<Flow[]>;
  /** Inside a transaction: another change of the flow waits until it ends (#699). */
  lockFlow(id: string): Promise<void>;
  saveFlow(flow: Flow): Promise<void>;
}

/** A version without its document. */
const infoOf = ({ document: _document, ...info }: MappingVersion): MappingVersionInfo => info;

const byName = (a: Position, b: Position) =>
  a.name.localeCompare(b.name) || Number(a.id) - Number(b.id);

/** The rows of a page, as PostgreSQL gives them. */
function page<T extends Position>(rows: Iterable<T>, query: ListQuery): T[] {
  const { name, after, limit } = query;
  return [...rows]
    .filter((row) => name === undefined || row.name === name)
    .filter((row) => after === undefined || byName(row, after) > 0)
    .sort(byName)
    .slice(0, limit);
}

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

  async listPartners(environment: string, query: ListQuery = {}) {
    return page(
      [...this.#partners.values()].filter((p) => p.environment === environment),
      query,
    );
  }
  async partnersIdentifiedBy(environment: string, values: readonly string[]) {
    return (await this.listPartners(environment)).filter((partner) =>
      partner.identifiers.some(({ value }) => values.includes(value)),
    );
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

  async listEndpoints(environment: string, query: ListQuery = {}) {
    return page(
      [...this.#endpoints.values()].filter(
        (e) =>
          e.environment === environment &&
          (query.partnerId === undefined || e.partnerId === query.partnerId),
      ),
      query,
    );
  }
  async getEndpoint(environment: string, id: string) {
    const endpoint = this.#endpoints.get(id);
    return endpoint?.environment === environment ? endpoint : undefined;
  }
  async findEndpoint(environment: string, idOrName: string) {
    return (
      (await this.getEndpoint(environment, idOrName)) ??
      (await this.listEndpoints(environment)).find((endpoint) => endpoint.name === idOrName)
    );
  }
  /** Nothing to take, as for the mappings. */
  async lockEndpoint(_id: string): Promise<void> {}
  /** The messages are kept elsewhere: a test says which endpoints were used. */
  readonly usedEndpoints = new Set<string>();
  async endpointUsed(id: string): Promise<boolean> {
    return this.usedEndpoints.has(id);
  }
  async saveEndpoint(endpoint: Endpoint) {
    this.#endpoints.set(endpoint.id, endpoint);
  }

  #listed(mapping: Mapping): ListedMapping {
    const numbers = [...this.#versions.values()].flatMap((v) =>
      v.mappingId === mapping.id ? [v.version] : [],
    );
    return { ...mapping, latestVersion: numbers.length === 0 ? null : Math.max(...numbers) };
  }

  async listMappings(query: ListQuery = {}) {
    return page(this.#mappings.values(), query).map((mapping) => this.#listed(mapping));
  }
  async getMapping(id: string) {
    const mapping = this.#mappings.get(id);
    return mapping === undefined ? undefined : this.#listed(mapping);
  }
  /** Nothing to take: transactions already run one at a time here. */
  async lockMapping(_id: string): Promise<void> {}
  async saveMapping(mapping: Mapping) {
    this.#mappings.set(mapping.id, mapping);
  }
  async listVersions(mappingId: string, page: { limit: number; before?: number | undefined }) {
    return [...this.#versions.values()]
      .filter((v) => v.mappingId === mappingId && v.version < (page.before ?? Infinity))
      .sort((a, b) => b.version - a.version)
      .slice(0, page.limit)
      .map(infoOf);
  }
  async getVersionInfo(mappingId: string, version: number) {
    const found = await this.getVersion(mappingId, version);
    return found === undefined ? undefined : infoOf(found);
  }
  async getVersion(mappingId: string, version: number) {
    return this.#versions.get(JSON.stringify([mappingId, version]));
  }
  async addVersion(version: MappingVersion) {
    this.#versions.set(JSON.stringify([version.mappingId, version.version]), version);
  }

  async promoteVersion(mappingId: string, version: number, at: Date) {
    const found = await this.getVersion(mappingId, version);
    if (found?.status !== "draft") return;
    await this.addVersion({ ...found, status: "promoted", promotedAt: at });
  }

  async listFlows(environment: string, query: ListQuery = {}) {
    const { partnerId, endpointId } = query;
    const contrl =
      endpointId === undefined
        ? undefined
        : (await this.getEndpoint(environment, endpointId))?.name;
    return page(
      [...this.#flows.values()].filter(
        (f) =>
          f.environment === environment &&
          (partnerId === undefined || f.partnerId === partnerId) &&
          (endpointId === undefined ||
            [f.sourceEndpointId, f.destinationEndpointId].includes(endpointId) ||
            (contrlEndpointOf(f) !== undefined && contrlEndpointOf(f) === contrl)),
      ),
      query,
    );
  }
  async flowsFor({ environment, direction, partnerId, endpointId }: RoutedMessage) {
    return [...this.#flows.values()]
      .filter(
        (flow) =>
          flow.environment === environment &&
          flow.enabled &&
          flow.direction === direction &&
          (flow.partnerId === partnerId ||
            (partnerId === null && endpointId !== null && flow.sourceEndpointId === endpointId)),
      )
      .sort((a, b) => Number(a.id) - Number(b.id));
  }
  async getFlow(environment: string, id: string) {
    const flow = this.#flows.get(id);
    return flow?.environment === environment ? flow : undefined;
  }
  /** Nothing to take, as for the mappings. */
  async lockFlow(_id: string): Promise<void> {}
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
