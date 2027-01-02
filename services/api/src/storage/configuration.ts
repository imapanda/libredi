import { AsyncLocalStorage } from "node:async_hooks";
import type pg from "pg";
import type {
  Endpoint,
  Flow,
  ListedMapping,
  Mapping,
  MappingVersion,
  MappingVersionInfo,
  Partner,
  PartnerIdentifier,
} from "../configuration/model.ts";
import type { ConfigurationRepository } from "../configuration/repository.ts";
import { inTransaction } from "./transaction.ts";

/*
 * The configuration of #288 (partners, endpoints, mappings and their versions, flows) on the tables
 * of 0002_configuration.sql. `transaction` runs its work on one connection, in one transaction:
 * every method called inside it, through AsyncLocalStorage, uses that connection, so a promotion
 * reads and writes as one step. Environments are named by their key, as the api names them.
 */

const hex = (bytes: Buffer) => bytes.toString("hex");

/**
 * A write for an environment the database does not have (#419). Every row of configuration and
 * every message selects its environment by key, so without the row it writes nothing, and the
 * caller would be told it was stored. The migrate service creates `test` and `production`; until
 * it has run, the api refuses (503) rather than answer 201 for nothing.
 */
export class EnvironmentMissing extends Error {
  override readonly name = "EnvironmentMissing";
  readonly statusCode = 503;
  /** The message is for the caller (see problem.ts): it says what the operator must do. */
  readonly expose = true;

  constructor(environment: string) {
    super(
      `The database has no environment "${environment}": nothing was stored. Run the migrations (the migrate service of compose.yaml), which create it.`,
    );
  }
}

/**
 * Whether an id can be one of a bigint column: digits without a leading zero, at most 2^63 - 1.
 * Another one names no row, and is answered without a query: a cast would fail (a 500), and "007"
 * would name partner 7 under another string (#480).
 */
export const isRowId = (id: string): boolean =>
  /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9_223_372_036_854_775_807n;

/** How PostgreSQL refuses a change for another made at the same moment. */
const CONCURRENT = new Set([
  "23505", // unique_violation
  "40001", // serialization_failure
  "40P01", // deadlock_detected
]);
/** Times a change is tried while others are made at the same moment. */
const TRANSACTION_ATTEMPTS = 5;

/** lock_not_available: a lock waited for longer than lock_timeout. */
const LOCK_NOT_AVAILABLE = "55P03";
/** Longest a change of the partners of an environment waits for the others. */
export const PARTNERS_LOCK_TIMEOUT_MS = 5_000;

/** The partners of an environment are being changed by others, for longer than a caller waits. */
export class PartnersBusy extends Error {
  override readonly name = "PartnersBusy";
  readonly statusCode = 503;
  readonly expose = true;
  readonly retryAfterSeconds = 5;
  constructor(environment: string) {
    super(`The partners of ${environment} are being changed by others: try again in a moment.`);
  }
}

/**
 * A change refused by the database each time it was tried: by others made at the same moment, or by
 * a constraint that the service does not check first, which the log tells by its name.
 */
export class ConcurrentChange extends Error {
  override readonly name = "ConcurrentChange";
  readonly statusCode = 503;
  readonly expose = true;
  readonly retryAfterSeconds = 1;
  /** What PostgreSQL said: its code, and the constraint. */
  readonly code: string;
  constructor(cause: unknown) {
    super("The configuration is being changed by others at the same moment: try again.", { cause });
    const { code, constraint } = cause as { code?: unknown; constraint?: unknown };
    this.code = [code, constraint].filter((part) => typeof part === "string").join(" ");
  }
}

/** Whether a number can be one of a version, an integer column: another one names none (#580). */
const isVersionNumber = (version: number): boolean =>
  Number.isSafeInteger(version) && version >= 1 && version <= 2_147_483_647;

/** Throws EnvironmentMissing when a write that selects its environment wrote no row. */
export function wroteRow(result: { rowCount: number | null }, environment: string): void {
  if (result.rowCount === 0) throw new EnvironmentMissing(environment);
}

/** What is known of a version without its document, which is read on its own (#581). */
const VERSION_COLUMNS =
  "mapping_id::text AS mapping_id, version, status, sha256, created_at, promoted_at";

interface VersionRow {
  mapping_id: string;
  version: number;
  status: MappingVersionInfo["status"];
  sha256: Buffer;
  created_at: Date;
  promoted_at: Date | null;
}

const versionInfo = (row: VersionRow): MappingVersionInfo => ({
  mappingId: row.mapping_id,
  version: row.version,
  status: row.status,
  sha256: hex(row.sha256),
  createdAt: new Date(row.created_at),
  promotedAt: row.promoted_at === null ? null : new Date(row.promoted_at),
});

export class PgConfigurationRepository implements ConfigurationRepository {
  readonly #pool: pg.Pool;
  readonly #lockTimeoutMs: number;
  readonly #current = new AsyncLocalStorage<pg.PoolClient>();

  constructor(pool: pg.Pool, options: { readonly lockTimeoutMs?: number } = {}) {
    this.#pool = pool;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? PARTNERS_LOCK_TIMEOUT_MS;
  }

  #db(): pg.Pool | pg.PoolClient {
    return this.#current.getStore() ?? this.#pool;
  }

  /**
   * Two changes at the same moment may each find that nothing stands in the way, such as two
   * mappings of one name: the database takes the first and refuses the second. The second is then
   * done again, and finds what the first one wrote: it answers as it would have a moment later.
   * `work` may so run several times: it reads and writes through this repository only.
   */
  async transaction<T>(work: () => Promise<T>): Promise<T> {
    if (this.#current.getStore() !== undefined) return work();
    for (let attempt = 1; ; attempt++) {
      try {
        return await inTransaction(this.#pool, (client) => this.#current.run(client, work));
      } catch (error) {
        if (!CONCURRENT.has(String((error as { code?: unknown }).code))) throw error;
        if (attempt === TRANSACTION_ATTEMPTS) throw new ConcurrentChange(error);
      }
      // A little apart, so that those refused together do not meet again.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * attempt));
    }
  }

  /**
   * A lock of the transaction on the partners of an environment (an advisory lock, released at
   * COMMIT or ROLLBACK): a second registration waits, then reads what the first wrote. Outside a
   * transaction it would end at once, so it is refused there, as an environment that does not
   * exist is: nothing would be locked. Each waits with a connection of the pool: past
   * PARTNERS_LOCK_TIMEOUT_MS, it gives it back and says so (PartnersBusy, #655).
   */
  async lockPartners(environment: string): Promise<void> {
    const client = this.#current.getStore();
    if (client === undefined) throw new Error("the partners are locked inside a transaction only");
    await client.query("SELECT set_config('lock_timeout', $1, true)", [`${this.#lockTimeoutMs}ms`]);
    let found: { rowCount: number | null };
    try {
      found = await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('api.partners'), e.id) FROM api.environments e WHERE e.key = $1",
        [environment],
      );
    } catch (error) {
      if ((error as { code?: unknown }).code !== LOCK_NOT_AVAILABLE) throw error;
      throw new PartnersBusy(environment);
    }
    await client.query("SET LOCAL lock_timeout = DEFAULT");
    if (found.rowCount === 0) throw new EnvironmentMissing(environment);
  }

  async nextId(): Promise<string> {
    return (
      await this.#db().query<{ id: string }>("SELECT nextval('api.configuration_ids')::text AS id")
    ).rows[0]?.id as string;
  }

  // Partners, with their identifiers: each in one environment (#237, #389).

  async #partners(where: string, values: unknown[]): Promise<Partner[]> {
    const { rows } = await this.#db().query<{
      id: string;
      environment: string;
      name: string;
      active: boolean;
      created_at: Date;
      updated_at: Date;
      identifiers: PartnerIdentifier[] | null;
    }>(
      `SELECT p.id::text AS id, e.key AS environment, p.name, p.active, p.created_at, p.updated_at,
          (SELECT json_agg(json_build_object('scheme', i.scheme, 'qualifier', i.qualifier, 'value', i.value) ORDER BY i.id)
          FROM api.partner_identifiers i WHERE i.partner_id = p.id) AS identifiers
        FROM api.partners p JOIN api.environments e ON e.id = p.environment_id ${where} ORDER BY p.name`,
      values,
    );
    return rows.map((row) => ({
      id: row.id,
      environment: row.environment,
      name: row.name,
      active: row.active,
      identifiers: row.identifiers ?? [],
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    }));
  }

  listPartners(environment: string) {
    return this.#partners("WHERE e.key = $1", [environment]);
  }

  async getPartner(environment: string, id: string) {
    if (!isRowId(id)) return undefined;
    return (await this.#partners("WHERE e.key = $1 AND p.id = $2::bigint", [environment, id]))[0];
  }

  async savePartner(partner: Partner) {
    await this.transaction(async () => {
      const db = this.#db();
      const saved = await db.query(
        `INSERT INTO api.partners (id, environment_id, name, active, created_at, updated_at)
          OVERRIDING SYSTEM VALUE
          SELECT $1::bigint, e.id, $3, $4, $5, $6 FROM api.environments e WHERE e.key = $2
          ON CONFLICT (id) DO UPDATE SET name = $3, active = $4, updated_at = $6`,
        [
          partner.id,
          partner.environment,
          partner.name,
          partner.active,
          partner.createdAt,
          partner.updatedAt,
        ],
      );
      wroteRow(saved, partner.environment);
      await db.query("DELETE FROM api.partner_identifiers WHERE partner_id = $1::bigint", [
        partner.id,
      ]);
      for (const identifier of partner.identifiers) {
        await db.query(
          `INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value)
            SELECT p.environment_id, p.id, $2, $3, $4 FROM api.partners p WHERE p.id = $1::bigint`,
          [partner.id, identifier.scheme, identifier.qualifier, identifier.value],
        );
      }
    });
  }

  // Endpoints.

  async #endpoints(where: string, values: unknown[]): Promise<Endpoint[]> {
    const { rows } = await this.#db().query<{
      id: string;
      environment: string;
      partner_id: string | null;
      name: string;
      kind: Endpoint["kind"];
      settings: Record<string, unknown>;
      enabled: boolean;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT en.id::text AS id, e.key AS environment, en.partner_id::text AS partner_id, en.name,
          en.kind, en.settings, en.enabled, en.created_at, en.updated_at
        FROM api.endpoints en JOIN api.environments e ON e.id = en.environment_id
        ${where} ORDER BY en.name`,
      values,
    );
    return rows.map((row) => ({
      id: row.id,
      environment: row.environment,
      partnerId: row.partner_id,
      name: row.name,
      kind: row.kind,
      settings: row.settings,
      enabled: row.enabled,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    }));
  }

  listEndpoints(environment: string) {
    return this.#endpoints("WHERE e.key = $1", [environment]);
  }

  async getEndpoint(environment: string, id: string) {
    if (!isRowId(id)) return undefined;
    return (await this.#endpoints("WHERE e.key = $1 AND en.id = $2::bigint", [environment, id]))[0];
  }

  /** One row by the primary key or by the name, which is unique in an environment. */
  async findEndpoint(environment: string, idOrName: string) {
    return (
      await this.#endpoints("WHERE e.key = $1 AND (en.id = $2::bigint OR en.name = $3)", [
        environment,
        isRowId(idOrName) ? idOrName : null,
        idOrName,
      ])
    ).sort((a, b) => Number(b.id === idOrName) - Number(a.id === idOrName))[0];
  }

  async saveEndpoint(endpoint: Endpoint) {
    const saved = await this.#db().query(
      `INSERT INTO api.endpoints (id, environment_id, partner_id, name, kind, settings, enabled, created_at, updated_at)
        OVERRIDING SYSTEM VALUE
        SELECT $1::bigint, e.id, $3::bigint, $4, $5, $6::jsonb, $7, $8, $9 FROM api.environments e WHERE e.key = $2
        ON CONFLICT (id) DO UPDATE SET partner_id = $3::bigint, name = $4, kind = $5, settings = $6::jsonb,
          enabled = $7, updated_at = $9`,
      [
        endpoint.id,
        endpoint.environment,
        endpoint.partnerId,
        endpoint.name,
        endpoint.kind,
        JSON.stringify(endpoint.settings),
        endpoint.enabled,
        endpoint.createdAt,
        endpoint.updatedAt,
      ],
    );
    wroteRow(saved, endpoint.environment);
  }

  // Mappings and their versions, newest version first as in memory.

  /** With the newest version's number, from the index of (mapping_id, version): no row is read. */
  async #mappings(where: string, values: unknown[]): Promise<ListedMapping[]> {
    const { rows } = await this.#db().query<{
      id: string;
      name: string;
      created_at: Date;
      latest_version: number | null;
    }>(
      `SELECT m.id::text AS id, m.name, m.created_at,
          (SELECT max(v.version) FROM api.mapping_versions v WHERE v.mapping_id = m.id) AS latest_version
        FROM api.mappings m ${where} ORDER BY m.name`,
      values,
    );
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      latestVersion: row.latest_version,
      createdAt: new Date(row.created_at),
    }));
  }

  listMappings() {
    return this.#mappings("", []);
  }

  async getMapping(id: string) {
    if (!isRowId(id)) return undefined;
    return (await this.#mappings("WHERE m.id = $1::bigint", [id]))[0];
  }

  /**
   * Inside a transaction: takes the mapping until it ends, so that the versions added at the same
   * moment are numbered one after the other.
   */
  async lockMapping(id: string): Promise<void> {
    if (!isRowId(id)) return;
    await this.#db().query("SELECT FROM api.mappings WHERE id = $1::bigint FOR UPDATE", [id]);
  }

  async saveMapping(mapping: Mapping) {
    await this.#db().query(
      `INSERT INTO api.mappings (id, name, created_at) OVERRIDING SYSTEM VALUE VALUES ($1::bigint, $2, $3)
        ON CONFLICT (id) DO UPDATE SET name = $2`,
      [mapping.id, mapping.name, mapping.createdAt],
    );
  }

  async listVersions(mappingId: string, page: { limit: number; before?: number | undefined }) {
    if (!isRowId(mappingId)) return [];
    const { rows } = await this.#db().query<VersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM api.mapping_versions
        WHERE mapping_id = $1::bigint AND ($2::bigint IS NULL OR version < $2::bigint)
        ORDER BY version DESC LIMIT $3`,
      [mappingId, page.before ?? null, page.limit],
    );
    return rows.map(versionInfo);
  }

  async getVersionInfo(mappingId: string, version: number) {
    if (!isRowId(mappingId) || !isVersionNumber(version)) return undefined;
    const [row] = (
      await this.#db().query<VersionRow>(
        `SELECT ${VERSION_COLUMNS} FROM api.mapping_versions
          WHERE mapping_id = $1::bigint AND version = $2`,
        [mappingId, version],
      )
    ).rows;
    return row === undefined ? undefined : versionInfo(row);
  }

  async getVersion(mappingId: string, version: number): Promise<MappingVersion | undefined> {
    if (!isRowId(mappingId) || !isVersionNumber(version)) return undefined;
    const [row] = (
      await this.#db().query<VersionRow & { document: Record<string, unknown> }>(
        // As written (migration 0033): the order of the fields is the order of the output, which
        // the jsonb of `document` does not keep.
        `SELECT ${VERSION_COLUMNS}, written_document AS document FROM api.mapping_versions
          WHERE mapping_id = $1::bigint AND version = $2`,
        [mappingId, version],
      )
    ).rows;
    return row === undefined ? undefined : { ...versionInfo(row), document: row.document };
  }

  async addVersion(version: MappingVersion) {
    // An insertion alone: a version never takes the place of another one. The document as
    // written goes in as text, cast to json, which keeps it (migration 0033): a parameter takes
    // the type of its first use, and a jsonb one would come in jsonb's order.
    await this.#db().query(
      `INSERT INTO api.mapping_versions (mapping_id, version, document, written_document, sha256, status, created_at, promoted_at)
        VALUES ($1::bigint, $2, $3::text::jsonb, $3::text::json, decode($4, 'hex'), $5, $6, $7)`,
      [
        version.mappingId,
        version.version,
        JSON.stringify(version.document),
        version.sha256,
        version.status,
        version.createdAt,
        version.promotedAt,
      ],
    );
  }

  async promoteVersion(mappingId: string, version: number, at: Date) {
    await this.#db().query(
      `UPDATE api.mapping_versions SET status = 'promoted', promoted_at = $3
        WHERE mapping_id = $1::bigint AND version = $2 AND status = 'draft'`,
      [mappingId, version, at],
    );
  }

  // Flows, with the chain of their mapping versions.

  async #flows(where: string, values: unknown[]): Promise<Flow[]> {
    const { rows } = await this.#db().query<Record<string, unknown>>(
      `SELECT f.id::text AS id, e.key AS environment, f.partner_id::text AS partner_id, f.name,
          f.direction, f.syntax, f.message_type, f.message_version, f.association_code,
          f.source_endpoint_id::text AS source_endpoint_id,
          f.destination_endpoint_id::text AS destination_endpoint_id, f.validation, f.acknowledgement,
          f.settings, f.enabled, f.created_at, f.updated_at,
          (SELECT json_agg(json_build_object('mappingId', v.mapping_id::text, 'version', v.version) ORDER BY fm.position)
          FROM api.flow_mappings fm JOIN api.mapping_versions v ON v.id = fm.mapping_version_id
          WHERE fm.flow_id = f.id) AS mappings
        FROM api.flows f JOIN api.environments e ON e.id = f.environment_id
        ${where} ORDER BY f.name`,
      values,
    );
    return rows.map(
      (row) =>
        ({
          id: row["id"],
          environment: row["environment"],
          partnerId: row["partner_id"],
          name: row["name"],
          direction: row["direction"],
          syntax: row["syntax"],
          messageType: row["message_type"],
          messageVersion: row["message_version"],
          associationCode: row["association_code"],
          sourceEndpointId: row["source_endpoint_id"],
          destinationEndpointId: row["destination_endpoint_id"],
          validation: row["validation"],
          acknowledgement: row["acknowledgement"],
          settings: row["settings"],
          enabled: row["enabled"],
          mappings: (row["mappings"] as Flow["mappings"] | null) ?? [],
          createdAt: new Date(row["created_at"] as Date),
          updatedAt: new Date(row["updated_at"] as Date),
        }) as Flow,
    );
  }

  listFlows(environment: string) {
    return this.#flows("WHERE e.key = $1", [environment]);
  }

  async getFlow(environment: string, id: string) {
    if (!isRowId(id)) return undefined;
    return (await this.#flows("WHERE e.key = $1 AND f.id = $2::bigint", [environment, id]))[0];
  }

  async saveFlow(flow: Flow) {
    await this.transaction(async () => {
      const db = this.#db();
      const saved = await db.query(
        `INSERT INTO api.flows (id, environment_id, partner_id, name, direction, syntax, message_type,
            message_version, association_code, source_endpoint_id, destination_endpoint_id, validation,
            acknowledgement, settings, enabled, created_at, updated_at)
          OVERRIDING SYSTEM VALUE
          SELECT $1::bigint, e.id, $3::bigint, $4, $5, $6, $7, $8, $9, $10::bigint, $11::bigint, $12, $13,
            $14::jsonb, $15, $16, $17 FROM api.environments e WHERE e.key = $2
          ON CONFLICT (id) DO UPDATE SET partner_id = $3::bigint, name = $4, direction = $5, syntax = $6,
            message_type = $7, message_version = $8, association_code = $9,
            source_endpoint_id = $10::bigint, destination_endpoint_id = $11::bigint, validation = $12,
            acknowledgement = $13, settings = $14::jsonb, enabled = $15, updated_at = $17`,
        [
          flow.id,
          flow.environment,
          flow.partnerId,
          flow.name,
          flow.direction,
          flow.syntax,
          flow.messageType,
          flow.messageVersion,
          flow.associationCode,
          flow.sourceEndpointId,
          flow.destinationEndpointId,
          flow.validation,
          flow.acknowledgement,
          JSON.stringify(flow.settings),
          flow.enabled,
          flow.createdAt,
          flow.updatedAt,
        ],
      );
      wroteRow(saved, flow.environment);
      await db.query("DELETE FROM api.flow_mappings WHERE flow_id = $1::bigint", [flow.id]);
      for (const [index, link] of flow.mappings.entries()) {
        await db.query(
          `INSERT INTO api.flow_mappings (flow_id, position, mapping_version_id)
            SELECT $1::bigint, $2, v.id FROM api.mapping_versions v
            WHERE v.mapping_id = $3::bigint AND v.version = $4`,
          [flow.id, index + 1, link.mappingId, link.version],
        );
      }
    });
  }
}
