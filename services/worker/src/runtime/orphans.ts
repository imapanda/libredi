import { addressesOfPart, type ListableArchive, type ListedObject } from "@libredi/archive";
import type { SqlClient } from "@libredi/queue";

/*
 * The files of the archive that nothing refers to (#826): what the connectors stored and the intake
 * then refused, what a job stored before its transaction rolled back, the texts of alerts. Retention
 * knows the files that leave the database; these never were in it. Each sweep of retention looks at the
 * next part of the archive, so that a month of them goes through all of it, and the database plans the
 * removal of those it has never heard of (migration 0999): stored over 30 days ago, named by no
 * delivery, and stored at a time the database answers for, since one that was restored has forgotten
 * files that are not for anyone to remove.
 */

/** How long a file that nothing refers to stays, as api.worker_archive_orphans has it. */
export const ORPHAN_AGE_DAYS = 30;
/** The parts of the archive, one for each hour of 30 days. */
export const ORPHAN_PARTS = 720;
/** How long a sweep looks: it holds a transaction. What is left of its part waits for a month. */
const BUDGET_MS = 60_000;
/** Files asked about in one statement. */
const BATCH = 500;

/** What a sweep looks at. */
export interface Turn {
  /** The part of the archive, from 1, and how many there are. */
  readonly part: number;
  readonly parts: number;
  /** The time of the database. */
  readonly now: Date;
}

export interface Orphans {
  /** False when the time of a sweep was up before the end of the part. */
  whole: boolean;
  /** Files of the part that are old enough to be asked about. */
  asked: number;
  /** Those that nothing refers to, and their bytes. */
  files: number;
  bytes: number;
}

export interface OrphanOptions {
  readonly environment: string;
  /** Plan the removal of what is found; only look otherwise. */
  readonly apply: boolean;
  /** For tests: how long it looks. */
  readonly budgetMs?: number;
}

/** Notes the sweep in the database, and gives its turn; none when another sweep is noting one. */
export async function nextTurn(
  client: SqlClient,
  parts: number = ORPHAN_PARTS,
): Promise<Turn | undefined> {
  const { rows } = await client.query<{ at_time: Date; part: number }>(
    "SELECT at_time, part FROM api.worker_archive_watch($1)",
    [parts],
  );
  const [watch] = rows;
  return watch === undefined ? undefined : { part: watch.part, parts, now: watch.at_time };
}

/**
 * Looks for the files that nothing refers to in a part of the archive, and plans their removal with
 * `apply`. In the transaction of the sweep.
 */
export async function findOrphans(
  client: SqlClient,
  archive: ListableArchive,
  turn: Turn,
  { environment, apply, budgetMs = BUDGET_MS }: OrphanOptions,
): Promise<Orphans> {
  const found: Orphans = { whole: true, asked: 0, files: 0, bytes: 0 };
  const range = addressesOfPart(turn.part, turn.parts);
  const old = turn.now.getTime() - ORPHAN_AGE_DAYS * 24 * 3_600_000;
  const end = performance.now() + budgetMs;

  const batch: ListedObject[] = [];
  const ask = async () => {
    if (batch.length === 0) return;
    const { rows: orphans } = await client.query<{ file: string }>(
      "SELECT file FROM api.worker_archive_orphans($1, $2, $3, $4)",
      [
        environment,
        batch.map(({ sha256 }) => sha256),
        batch.map(({ storedAt }) => storedAt),
        apply,
      ],
    );
    const files = new Set(orphans.map(({ file }) => file));
    found.asked += batch.length;
    found.files += files.size;
    for (const { sha256, size } of batch) if (files.has(sha256)) found.bytes += size;
    batch.length = 0;
  };
  for await (const object of archive.list(
    range.after === undefined ? {} : { after: range.after },
  )) {
    if (range.until !== undefined && object.sha256 > range.until) break;
    if (performance.now() > end) {
      found.whole = false;
      break;
    }
    if (object.storedAt.getTime() >= old) continue;
    batch.push(object);
    if (batch.length === BATCH) await ask();
  }
  await ask();
  return found;
}
