import type pg from "pg";
import type {
  As2Certificate,
  As2CertificateRepository,
  As2CertificateState,
  As2Conflict,
  As2Removal,
  NewAs2Certificate,
} from "../configuration/as2.ts";
import { EnvironmentMissing, isRowId } from "./configuration.ts";
import { sharedPool } from "./transaction.ts";

/*
 * The certificates of the AS2 gateway on api.as2_certificates (migration as2). The api's role writes
 * through the three functions of that migration (add, promote, delete), and reads every column but the sealed
 * private key: no query here can read one, and the database refuses one that tries.
 */

/** What the database refuses, by the name of the constraint. */
const CONFLICTS: Readonly<Record<string, As2Conflict>> = {
  as2_certificates_once: "same-certificate",
  as2_certificates_one_other: "two-already",
  as2_certificates_one_owner: "other-owner",
  as2_certificates_room: "too-many",
};
const FOREIGN_KEY_VIOLATION = "23503";

interface Row {
  id: string;
  environment: string;
  as2_id: string;
  ours: boolean;
  state: As2CertificateState;
  certificate: string;
  fingerprint: string;
  subject: string;
  issuer: string;
  serial_number: string;
  not_before: Date;
  not_after: Date;
  key_id: string | null;
  created_at: Date;
  updated_at: Date;
}

const SELECT = `SELECT c.id::text AS id, e.key AS environment, c.as2_id, c.ours, c.state, c.certificate,
    c.fingerprint, c.subject, c.issuer, c.serial_number, c.not_before, c.not_after, c.key_id,
    c.created_at, c.updated_at
  FROM api.as2_certificates c JOIN api.environments e ON e.id = c.environment_id`;

const info = (row: Row): As2Certificate => ({
  id: row.id,
  environment: row.environment,
  as2Id: row.as2_id,
  ours: row.ours,
  state: row.state,
  certificate: row.certificate,
  fingerprint: row.fingerprint,
  subject: row.subject,
  issuer: row.issuer,
  serialNumber: row.serial_number,
  notBefore: new Date(row.not_before),
  notAfter: new Date(row.not_after),
  keyId: row.key_id,
  createdAt: new Date(row.created_at),
  updatedAt: new Date(row.updated_at),
});

export class PgAs2CertificateRepository implements As2CertificateRepository {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = sharedPool(pool);
  }

  async list(environment: string): Promise<As2Certificate[]> {
    const { rows } = await this.#pool.query<Row>(
      `${SELECT} WHERE e.key = $1 ORDER BY c.as2_id COLLATE "C", c.id`,
      [environment],
    );
    return rows.map(info);
  }

  async get(environment: string, id: string): Promise<As2Certificate | undefined> {
    if (!isRowId(id)) return undefined;
    const { rows } = await this.#pool.query<Row>(
      `${SELECT} WHERE e.key = $1 AND c.id = $2::bigint`,
      [environment, id],
    );
    return rows[0] === undefined ? undefined : info(rows[0]);
  }

  async add(input: NewAs2Certificate): Promise<As2Certificate | As2Conflict> {
    let id: string | undefined;
    try {
      const { rows } = await this.#pool.query<{ id: string }>(
        "SELECT api.add_as2_certificate($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)::text AS id",
        [
          input.environment,
          input.as2Id,
          input.certificate,
          input.fingerprint,
          input.subject,
          input.issuer,
          input.serialNumber,
          input.notBefore,
          input.notAfter,
          input.sealedKey,
        ],
      );
      id = rows[0]?.id;
    } catch (error) {
      const { code, constraint } = error as { code?: string; constraint?: string };
      const conflict = CONFLICTS[constraint ?? ""];
      if (conflict !== undefined) return conflict;
      if (code === FOREIGN_KEY_VIOLATION) throw new EnvironmentMissing(input.environment);
      throw error;
    }
    const added = id === undefined ? undefined : await this.get(input.environment, id);
    if (added === undefined) throw new Error("the certificate that was added is not there");
    return added;
  }

  async promote(environment: string, id: string): Promise<boolean> {
    if (!isRowId(id)) return false;
    const { rows } = await this.#pool.query<{ done: boolean }>(
      "SELECT api.promote_as2_certificate($1, $2::bigint) AS done",
      [environment, id],
    );
    return rows[0]?.done === true;
  }

  async delete(environment: string, id: string): Promise<As2Removal> {
    if (!isRowId(id)) return "missing";
    const { rows } = await this.#pool.query<{ done: As2Removal }>(
      "SELECT api.delete_as2_certificate($1, $2::bigint) AS done",
      [environment, id],
    );
    return rows[0]?.done ?? "missing";
  }
}
