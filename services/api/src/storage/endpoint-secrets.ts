import type pg from "pg";
import {
  type EndpointSecretInfo,
  EndpointSecretNotFound,
  type EndpointSecretRepository,
} from "../configuration/secrets.ts";

import { sharedPool } from "./transaction.ts";

const FOREIGN_KEY_VIOLATION = "23503";

/*
 * The sealed secrets of the endpoints on api.endpoint_secrets (migration endpoint_secrets). The api's role writes through
 * api.put_endpoint_secret and reads only which fields are set, under which key and since when: no
 * query here can read a sealed value, and the database refuses one that tries.
 */

interface Row {
  field: string;
  key_id: string;
  updated_at: Date;
}

const info = (row: Row): EndpointSecretInfo => ({
  field: row.field,
  keyId: row.key_id,
  updatedAt: row.updated_at,
});

export class PgEndpointSecretRepository implements EndpointSecretRepository {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = sharedPool(pool);
  }

  async list(endpointId: string): Promise<EndpointSecretInfo[]> {
    const { rows } = await this.#pool.query<Row>(
      `SELECT field, key_id, updated_at FROM api.endpoint_secrets
        WHERE endpoint_id = $1::bigint ORDER BY field`,
      [endpointId],
    );
    return rows.map(info);
  }

  async put(endpointId: string, field: string, sealed: string): Promise<EndpointSecretInfo> {
    const { rows } = await this.#pool
      .query<Omit<Row, "field">>(
        "SELECT key_id, updated_at FROM api.put_endpoint_secret($1::bigint, $2, $3)",
        [endpointId, field, sealed],
      )
      .catch((error: unknown) => {
        // The endpoint went away since it was read.
        if ((error as { code?: string }).code === FOREIGN_KEY_VIOLATION) {
          throw new EndpointSecretNotFound("The endpoint no longer exists.");
        }
        throw error;
      });
    const row = rows[0];
    if (row === undefined) throw new Error("api.put_endpoint_secret returned no row");
    return info({ field, ...row });
  }

  async delete(endpointId: string, field: string): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      "DELETE FROM api.endpoint_secrets WHERE endpoint_id = $1::bigint AND field = $2",
      [endpointId, field],
    );
    return (rowCount ?? 0) > 0;
  }
}
