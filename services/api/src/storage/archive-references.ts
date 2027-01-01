import type { Reference, Sha256, Standing } from "@libredi/archive";
import pg from "pg";

/** A message that needs a file of the archive, and what the file is to it. */
export interface Referrer {
  readonly message: string;
  readonly environment: string;
  readonly as: "received file" | "document" | "interchange" | "output" | "file";
}

/** References read at a time: a page of the check, and a statement of a few milliseconds. */
const PAGE = 5_000;
/** The messages named for a file that is missing or damaged: enough to act on it. */
const REFERRERS = 5;

/**
 * What the database says of the files of the archive, for the check of the archive: read only, page
 * by page on the primary key, each in a statement of its own, so that a check of hours holds no
 * transaction open. Its connection is the owner's: the login of no service reads both the files
 * (api) and the removals that retention has planned (worker).
 */
export class ArchiveReferences {
  readonly #client: pg.Client;

  private constructor(client: pg.Client) {
    this.#client = client;
  }

  /** Connects to the database of `url`, or to another one of its server. */
  static async connect(url: string, database?: string): Promise<ArchiveReferences> {
    const target = new URL(url);
    if (database !== undefined) target.pathname = `/${encodeURIComponent(database)}`;
    const client = new pg.Client({
      connectionString: target.href,
      application_name: "libredi-check-archive",
      connectionTimeoutMillis: 10_000,
      statement_timeout: 60_000,
      options: "-c default_transaction_read_only=on",
    });
    // An idle connection that breaks is told by the next statement.
    client.on("error", () => undefined);
    await client.connect();
    return new ArchiveReferences(client);
  }

  close(): Promise<void> {
    return this.#client.end();
  }

  /** Every file the database refers to, by address, after `after`. */
  async *list(after: Sha256 = ""): AsyncIterable<Reference> {
    for (let last = after; ; ) {
      const { rows } = await this.#client.query<{ sha256: string; size: string }>(
        `SELECT encode(sha256, 'hex') AS sha256, size FROM api.archive_objects
          WHERE sha256 > decode($1, 'hex') ORDER BY sha256 LIMIT $2`,
        [last, PAGE],
      );
      for (const { sha256, size } of rows) yield { sha256, size: Number(size) };
      const end = rows.at(-1);
      if (end === undefined) return;
      last = end.sha256;
    }
  }

  async standing(sha256: Sha256): Promise<Standing> {
    const { rows } = await this.#client.query<{ size: string | null; planned: boolean }>(
      `SELECT (SELECT size FROM api.archive_objects WHERE sha256 = decode($1, 'hex')) AS size,
        EXISTS (SELECT 1 FROM worker.archive_removals WHERE sha256 = $1) AS planned`,
      [sha256],
    );
    const found = rows[0];
    if (found?.size != null) return { sha256, size: Number(found.size) };
    return found?.planned ? "planned" : undefined;
  }

  /** Some of the messages that need a file, the latest first. */
  async referrers(sha256: Sha256): Promise<Referrer[]> {
    const { rows } = await this.#client.query<Referrer>(
      `SELECT m.id AS message, e.key AS environment, r.as
        FROM (
          SELECT id AS message_id, 'received file' AS as FROM api.messages
            WHERE file_sha256 = decode($1, 'hex')
          UNION SELECT message_id, 'document' FROM api.documents
            WHERE canonical_sha256 = decode($1, 'hex')
          UNION SELECT message_id, 'interchange' FROM api.documents
            WHERE edifact_sha256 = decode($1, 'hex')
          UNION SELECT o.message_id, 'output' FROM api.output_files f
            JOIN api.outputs o ON o.id = f.output_id WHERE f.sha256 = decode($1, 'hex')
          UNION SELECT message_id, 'file' FROM api.message_files WHERE sha256 = decode($1, 'hex')
        ) r
        JOIN api.messages m ON m.id = r.message_id
        JOIN api.environments e ON e.id = m.environment_id
        ORDER BY m.received_at DESC, m.id, r.as LIMIT $2`,
      [sha256, REFERRERS],
    );
    return rows;
  }
}
