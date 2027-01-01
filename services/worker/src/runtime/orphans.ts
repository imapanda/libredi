import { addressesOfPart, type ListableArchive, type ListedObject } from "@libredi/archive";
import type { SqlClient } from "@libredi/queue";

/*
 * The files of the archive that nothing refers to (#826): what the connectors stored and the intake
 * then refused, what a job stored before its transaction rolled back, the texts of alerts. Retention
 * knows the files that leave the database; these never were in it. Each sweep of retention looks at a
 * part of the archive, so that a month of them goes through all of it, and the database plans the
 * removal of those it has never heard of (migration 0999): over 30 days old, so that a dead letter
 * that names one can still be sent again, and stored at a time the database answers for, since one
 * that was restored has forgotten files that are not for anyone to remove.
 */

/** How long a file that nothing refers to stays, as api.worker_archive_orphans has it. */
export const ORPHAN_AGE_DAYS = 30;
/** The parts of the archive, one for each hour of 30 days. */
export const ORPHAN_PARTS = 720;
/** Files asked about in one statement. */
const BATCH = 500;
const HOUR_MS = 3_600_000;

export interface Orphans {
  /** Files of the part that are old enough to be asked about. */
  asked: number;
  /** Those that nothing refers to, and their bytes. */
  files: number;
  bytes: number;
}

/**
 * Looks for the files that nothing refers to in the part of the archive whose hour it is, on the
 * clock of the database, and plans their removal with `apply`. In the transaction of the sweep.
 */
export async function findOrphans(
  client: SqlClient,
  archive: ListableArchive,
  options: { environment: string; apply: boolean; parts?: number },
): Promise<Orphans> {
  const found: Orphans = { asked: 0, files: 0, bytes: 0 };
  const { rows } = await client.query<{ now: Date | null }>(
    "SELECT api.worker_archive_watch() AS now",
  );
  const now = rows[0]?.now?.getTime();
  // Another sweep is at it: that of the other environment, which looks at the same files.
  if (now === undefined) return found;
  const parts = options.parts ?? ORPHAN_PARTS;
  const range = addressesOfPart((Math.floor(now / HOUR_MS) % parts) + 1, parts);
  const old = now - ORPHAN_AGE_DAYS * 24 * HOUR_MS;

  const batch: ListedObject[] = [];
  const ask = async () => {
    if (batch.length === 0) return;
    const { rows: orphans } = await client.query<{ file: string }>(
      "SELECT file FROM api.worker_archive_orphans($1, $2, $3, $4)",
      [
        options.environment,
        batch.map(({ sha256 }) => sha256),
        batch.map(({ storedAt }) => storedAt),
        options.apply,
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
    if (object.storedAt.getTime() >= old) continue;
    batch.push(object);
    if (batch.length === BATCH) await ask();
  }
  await ask();
  return found;
}
