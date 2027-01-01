import { addressesOfPart, type ListableArchive } from "@libredi/archive";
import type { SqlClient } from "@libredi/queue";

/*
 * The files of the archive that nothing refers to (#826): what the connectors stored and the intake
 * then refused, what a job stored before its transaction rolled back, the texts of alerts. Retention
 * knows the files that leave the database; these never were in it. Each sweep of retention looks at a
 * part of the archive, so that a month of them goes through all of it, and plans the removal of
 * those that have been there for over a month (api.worker_archive_orphans, migration 0999).
 */

/** How long a file that nothing refers to stays: a dead letter that names it can be sent again. */
export const ORPHAN_AGE_DAYS = 30;
/** The parts of the archive, one for each hour of 30 days. */
export const ORPHAN_PARTS = 720;
/** Files asked about in one statement. */
const BATCH = 500;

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
  const parts = options.parts ?? ORPHAN_PARTS;
  const { rows } = await client.query<{ hour: string; before: Date }>(
    `SELECT floor(extract(epoch FROM now()) / 3600) AS hour,
      now() - make_interval(days => $1) AS before`,
    [ORPHAN_AGE_DAYS],
  );
  const clock = rows[0];
  if (clock === undefined) throw new Error("the database gave no time");
  const range = addressesOfPart((Number(clock.hour) % parts) + 1, parts);
  const found: Orphans = { asked: 0, files: 0, bytes: 0 };

  const sizes = new Map<string, number>();
  const ask = async () => {
    if (sizes.size === 0) return;
    const { rows: orphans } = await client.query<{ file: string }>(
      "SELECT file FROM api.worker_archive_orphans($1, $2, $3)",
      [options.environment, [...sizes.keys()], options.apply],
    );
    found.asked += sizes.size;
    found.files += orphans.length;
    for (const { file } of orphans) found.bytes += sizes.get(file) ?? 0;
    sizes.clear();
  };
  for await (const { sha256, size, storedAt } of archive.list(
    range.after === undefined ? {} : { after: range.after },
  )) {
    if (range.until !== undefined && sha256 > range.until) break;
    if (storedAt >= clock.before) continue;
    sizes.set(sha256, size);
    if (sizes.size === BATCH) await ask();
  }
  await ask();
  return found;
}
