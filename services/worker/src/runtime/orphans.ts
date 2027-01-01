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

export interface Orphans {
  /** The part of the archive looked at, from 1; none when another sweep was at it. */
  part: number | undefined;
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
  /** For tests: how many sweeps go through the archive, and how long one looks. */
  readonly parts?: number;
  readonly budgetMs?: number;
}

/**
 * Looks for the files that nothing refers to in the next part of the archive, and plans their removal
 * with `apply`. In the transaction of the sweep.
 */
export async function findOrphans(
  client: SqlClient,
  archive: ListableArchive,
  { environment, apply, parts = ORPHAN_PARTS, budgetMs = BUDGET_MS }: OrphanOptions,
): Promise<Orphans> {
  const found: Orphans = { part: undefined, whole: true, asked: 0, files: 0, bytes: 0 };
  const { rows } = await client.query<{ at_time: Date; part: number }>(
    "SELECT at_time, part FROM api.worker_archive_watch($1)",
    [parts],
  );
  const [watch] = rows;
  // Another sweep is at it: that of the other environment, for the same archive.
  if (watch === undefined) return found;
  found.part = watch.part;
  const range = addressesOfPart(watch.part, parts);
  const old = watch.at_time.getTime() - ORPHAN_AGE_DAYS * 24 * 3_600_000;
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
