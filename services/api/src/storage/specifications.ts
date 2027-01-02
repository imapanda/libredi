import type pg from "pg";
import {
  LIMITS_MESSAGE,
  overLimits,
  SpecificationError,
  type SpecificationInfo,
  type SpecificationKind,
  type SpecificationRepository,
} from "../specifications/service.ts";
import { inTransaction, sharedPool } from "./transaction.ts";

/** The first key of the advisory lock an ingest takes per environment (the issue, #143). */
const SPECIFICATIONS_LOCK = 143;

const UNIQUE_VIOLATION = "23505";
/** An id that cannot be a uuid names nothing: it never reaches a query that would refuse it. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOREIGN_KEY_VIOLATION = "23503";
const CHECK_VIOLATION = "23514";

/*
 * A partner's specifications and samples (#143) on api.specifications (migration specifications):
 * the content is kept as given, and only the api's role reads the table.
 */

interface Row {
  id: string;
  environment: string;
  name: string;
  kind: SpecificationKind;
  partner_id: string | null;
  size: number;
  sha256: Buffer;
  created_at: Date;
}

const COLUMNS = `s.id, e.key AS environment, s.name, s.kind, s.partner_id::text AS partner_id, s.size,
  s.sha256, s.created_at`;

const info = (row: Row): SpecificationInfo => ({
  id: row.id,
  environment: row.environment,
  name: row.name,
  kind: row.kind,
  partnerId: row.partner_id,
  size: row.size,
  sha256: row.sha256.toString("hex"),
  createdAt: row.created_at,
});

export class PgSpecificationRepository implements SpecificationRepository {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = sharedPool(pool);
  }

  async list(environment: string, partnerId?: string): Promise<SpecificationInfo[]> {
    const { rows } = await this.#pool.query<Row>(
      `SELECT ${COLUMNS} FROM api.specifications s JOIN api.environments e ON e.id = s.environment_id
        WHERE e.key = $1 AND ($2::text IS NULL OR s.partner_id::text = $2)
        ORDER BY s.created_at DESC, s.id DESC`,
      [environment, partnerId ?? null],
    );
    return rows.map(info);
  }

  async usage(environment: string) {
    const { rows } = await this.#pool.query<{ n: string; bytes: string }>(
      `SELECT count(*) AS n, coalesce(sum(s.size), 0) AS bytes
        FROM api.specifications s JOIN api.environments e ON e.id = s.environment_id
        WHERE e.key = $1`,
      [environment],
    );
    return { count: Number(rows[0]?.n ?? 0), bytes: Number(rows[0]?.bytes ?? 0) };
  }

  async find(environment: string, kind: SpecificationKind, name: string) {
    const { rows } = await this.#pool.query<Row>(
      `SELECT ${COLUMNS} FROM api.specifications s JOIN api.environments e ON e.id = s.environment_id
        WHERE e.key = $1 AND s.kind = $2 AND s.name = $3`,
      [environment, kind, name],
    );
    return rows[0] === undefined ? undefined : info(rows[0]);
  }

  async get(environment: string, id: string) {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.#pool.query<Row & { content: Buffer }>(
      `SELECT ${COLUMNS}, s.content FROM api.specifications s
        JOIN api.environments e ON e.id = s.environment_id
        WHERE e.key = $1 AND s.id = $2::uuid`,
      [environment, id],
    );
    const row = rows[0];
    return row === undefined
      ? undefined
      : { info: info(row), content: new Uint8Array(row.content) };
  }

  async insert(spec: SpecificationInfo, content: Uint8Array): Promise<void> {
    try {
      await inTransaction(this.#pool, async (client) => {
        const environment = (
          await client.query<{ id: number }>("SELECT id FROM api.environments WHERE key = $1", [
            spec.environment,
          ])
        ).rows[0];
        // No such environment in the database: nothing can be kept, which is not a success.
        if (environment === undefined) {
          throw new SpecificationError(404, "There is no such environment.");
        }
        // One ingest at a time per environment, until it commits: the limits hold for requests
        // that arrive together, which would otherwise each see room for one more.
        await client.query("SELECT pg_advisory_xact_lock($1, $2)", [
          SPECIFICATIONS_LOCK,
          environment.id,
        ]);
        const usage = (
          await client.query<{ n: string; bytes: string }>(
            `SELECT count(*) AS n, coalesce(sum(size), 0) AS bytes FROM api.specifications
            WHERE environment_id = $1`,
            [environment.id],
          )
        ).rows[0];
        if (
          overLimits({ count: Number(usage?.n ?? 0), bytes: Number(usage?.bytes ?? 0) }, spec.size)
        ) {
          throw new SpecificationError(409, LIMITS_MESSAGE);
        }
        await client.query(
          `INSERT INTO api.specifications
            (id, environment_id, partner_id, kind, name, size, sha256, content, created_at)
          VALUES ($1::uuid, $2, $3::bigint, $4, $5, $6, decode($7, 'hex'), $8, $9)`,
          [
            spec.id,
            environment.id,
            spec.partnerId,
            spec.kind,
            spec.name,
            spec.size,
            spec.sha256,
            Buffer.from(content),
            spec.createdAt,
          ],
        );
      });
    } catch (error) {
      if (error instanceof SpecificationError) throw error;
      const code = (error as { code?: string }).code;
      // Another request took the name first, or the partner went away since it was read.
      if (code === UNIQUE_VIOLATION) {
        throw new SpecificationError(409, `A ${spec.kind} named "${spec.name}" is already kept.`);
      }
      if (code === FOREIGN_KEY_VIOLATION) {
        throw new SpecificationError(404, "There is no such partner in this environment.");
      }
      // The trigger of the table: a production environment, past the check of the routes. A
      // check of a column (the size or the SHA-256 of the content) is a bug, not the caller's.
      if (code === CHECK_VIOLATION && (error as { constraint?: string }).constraint === undefined) {
        throw new SpecificationError(409, "Specifications are kept in a test environment only.");
      }
      throw error;
    }
  }

  async delete(environment: string, id: string): Promise<SpecificationInfo | undefined> {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.#pool.query<Row>(
      `DELETE FROM api.specifications s USING api.environments e
        WHERE e.id = s.environment_id AND e.key = $1 AND s.id = $2::uuid
        RETURNING ${COLUMNS}`,
      [environment, id],
    );
    return rows[0] === undefined ? undefined : info(rows[0]);
  }
}
