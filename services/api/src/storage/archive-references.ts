import type { Reference, Sha256, Standing } from "@libredi/archive";
import pg from "pg";

/** A message that needs a file of the archive, and what the file is to it. */
export interface Referrer {
  readonly message: string;
  readonly environment: string;
  readonly as: "received file" | "document" | "interchange" | "output" | "file";
}

/** References read at a time: a page of the check, and a short statement. */
const PAGE = 1_000;
/** Tries of a statement whose connection broke, a few seconds apart: a restart of the database. */
const TRIES = 5;
const WAIT_MS = 3_000;
/** The messages named for a file that is missing or damaged: enough to act on it. */
export const REFERRERS = 5;

/**
 * What the database says of the files of the archive, for the check of the archive: read only, page
 * by page on the primary key, each in a statement of its own, so that a check of hours holds no
 * transaction open, and goes on when the database restarts. Its connection is the owner's: the login of no service reads both the files
 * (api) and the removals that retention has planned (worker).
 */
export class ArchiveReferences {
  readonly #url: string;
  #client: pg.Client | undefined;

  private constructor(url: string) {
    this.#url = url;
  }

  /** Connects to the database of `url`, or to another one of its server. */
  static async connect(url: string, database?: string): Promise<ArchiveReferences> {
    const target = new URL(url);
    if (database !== undefined) target.pathname = `/${encodeURIComponent(database)}`;
    const references = new ArchiveReferences(target.href);
    const { rows } = await references.#query<{ name: string; known: boolean }>(
      `SELECT current_database() AS name, to_regclass('api.archive_objects') IS NOT NULL
        AND to_regclass('worker.archive_removals') IS NOT NULL AS known`,
    );
    const [found] = rows;
    if (!found?.known) {
      await references.close();
      throw new Error(`the database ${found?.name} has not the tables of this version of Libredi`);
    }
    return references;
  }

  async #open(): Promise<pg.Client> {
    const client = new pg.Client({
      connectionString: this.#url,
      application_name: "libredi-check-archive",
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
      // The server stops a statement after a minute; this is for a server that no longer answers.
      query_timeout: 90_000,
    });
    // A connection that breaks between two statements is told by the next one.
    client.on("error", () => undefined);
    await client.connect();
    // Said on the connection, where nothing in the URL can take it back.
    await client.query("SET default_transaction_read_only = on; SET statement_timeout = '60s'");
    return client;
  }

  /** Runs a statement, again on a new connection when the one it had broke: each only reads. */
  async #query<Row extends pg.QueryResultRow>(text: string, values: unknown[] = []) {
    for (let attempt = 1; ; attempt++) {
      const first = this.#client === undefined;
      try {
        this.#client ??= await this.#open();
        return await this.#client.query<Row>(text, values);
      } catch (error) {
        const said = error instanceof pg.DatabaseError ? (error.code ?? "") : "";
        const broke = said === "" || /^(08|57P)/.test(said);
        await this.close();
        // A database that was never there is told at once.
        if (!broke || (first && attempt === 1) || attempt >= TRIES) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
    }
  }

  async close(): Promise<void> {
    const client = this.#client;
    this.#client = undefined;
    await client?.end().catch(() => undefined); // one that broke has nothing more to say
  }

  /** Every file the database refers to, by address, after `after` and up to `until`. */
  async *list(after: Sha256 = "", until: Sha256 = "f".repeat(64)): AsyncIterable<Reference> {
    for (let last = after; ; ) {
      const { rows } = await this.#query<{ sha256: string; size: string }>(
        `SELECT encode(sha256, 'hex') AS sha256, size FROM api.archive_objects
          WHERE sha256 > decode($1, 'hex') AND sha256 <= decode($2, 'hex')
          ORDER BY sha256 LIMIT $3`,
        [last, until, PAGE],
      );
      for (const { sha256, size } of rows) yield { sha256, size: Number(size) };
      const end = rows.at(-1);
      if (end === undefined) return;
      last = end.sha256;
    }
  }

  /** Whether the database refers to any file at all. */
  async any(): Promise<boolean> {
    const { rows } = await this.#query<{ any: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM api.archive_objects) AS any",
    );
    return rows[0]?.any === true;
  }

  async standing(sha256: Sha256): Promise<Standing> {
    const { rows } = await this.#query<{ size: string | null; planned: boolean }>(
      `SELECT (SELECT size FROM api.archive_objects WHERE sha256 = decode($1, 'hex')) AS size,
        EXISTS (SELECT 1 FROM worker.archive_removals WHERE sha256 = $1) AS planned`,
      [sha256],
    );
    const found = rows[0];
    if (found?.size != null) return { sha256, size: Number(found.size) };
    return found?.planned ? "planned" : undefined;
  }

  /**
   * Some of the messages that need a file, the latest first: a file may be that of many. One more
   * than REFERRERS says that there are others.
   */
  async referrers(sha256: Sha256): Promise<Referrer[]> {
    const { rows } = await this.#query<Referrer>(
      `SELECT m.id AS message, e.key AS environment, r.as
        FROM (
          (SELECT id AS message_id, 'received file' AS as FROM api.messages
            WHERE file_sha256 = decode($1, 'hex') LIMIT $2)
          UNION (SELECT message_id, 'document' FROM api.documents
            WHERE canonical_sha256 = decode($1, 'hex') LIMIT $2)
          UNION (SELECT message_id, 'interchange' FROM api.documents
            WHERE edifact_sha256 = decode($1, 'hex') LIMIT $2)
          UNION (SELECT o.message_id, 'output' FROM api.output_files f
            JOIN api.outputs o ON o.id = f.output_id WHERE f.sha256 = decode($1, 'hex') LIMIT $2)
          UNION (SELECT message_id, 'file' FROM api.message_files
            WHERE sha256 = decode($1, 'hex') LIMIT $2)
        ) r
        JOIN api.messages m ON m.id = r.message_id
        JOIN api.environments e ON e.id = m.environment_id
        ORDER BY m.received_at DESC, m.id, r.as LIMIT $2`,
      [sha256, REFERRERS + 1],
    );
    return rows;
  }
}
