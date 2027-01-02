import { queueTable } from "./claims.ts";
import { checkName, type DeadLetter, deadLetterQueue, type SqlClient } from "./queue.ts";

export interface RedriveOptions {
  /** Most dead letters to send back. Default 100. */
  readonly limit?: number;
  /** Which ones: by default all. The others stay in the dead-letter queue. */
  readonly select?: (letter: DeadLetter) => boolean;
  /**
   * How many become ready per minute, so that what failed is not asked everything at once when it is
   * back. By default all at once: the consumers take them in turn with the jobs of the other groups.
   */
  readonly perMinute?: number;
}

/** Letters looked at, and moved, in one transaction. */
const PAGE = 500;

/**
 * Sends dead letters back to their queue, as new jobs with their attempts counted from 1 again,
 * once the cause is fixed: the oldest first, each looked at once, up to the last there is when it
 * starts, so that it does not take those that fail again meanwhile. They are moved by pages of 500,
 * each in one transaction: a letter is either back in the queue or still a dead letter, and what
 * stops half-way can be run again. Two at once share the letters. Returns how many were sent back.
 * It reads the dead-letter queue: run it with the role of the queue's consumer or the owner, not one
 * that only sends to the queue (#558).
 *
 * It does not know what became of the message meanwhile: an operator uses scripts/dead-letters.sh,
 * which leaves the letters of messages delivered or replayed since.
 */
export async function redrive(
  client: SqlClient,
  queue: string,
  options: RedriveOptions = {},
): Promise<number> {
  checkName(queue);
  const limit = options.limit ?? 100;
  if (!(limit >= 0) || !((options.perMinute ?? 1) > 0)) {
    throw new RangeError("a redrive has a limit of 0 or more, and sends more than 0 per minute");
  }
  const dead = queueTable(deadLetterQueue(queue));
  const secondsApart = options.perMinute === undefined ? 0 : 60 / options.perMinute;
  const { rows: ends } = await client.query<{ last: string }>(
    `SELECT coalesce(max(msg_id), 0)::text AS last FROM ${dead}`,
  );
  const last = ends[0]?.last ?? "0";
  let moved = 0;
  let after = "0";
  while (moved < limit) {
    await client.query("BEGIN");
    try {
      const { rows } = await client.query<{ msg_id: string; message: DeadLetter }>(
        // By the number, not by the text of the same name that is returned.
        `SELECT letter.msg_id::text AS msg_id, letter.message FROM ${dead} AS letter
          WHERE letter.msg_id > $1::bigint AND letter.msg_id <= $2::bigint
            AND letter.vt <= clock_timestamp() AND letter.message ? 'message'
          ORDER BY letter.msg_id LIMIT ${PAGE} FOR UPDATE SKIP LOCKED`,
        [after, last],
      );
      const chosen = rows
        .filter((row) => options.select?.(row.message) ?? true)
        .slice(0, limit - moved)
        .map((row) => String(row.msg_id));
      if (chosen.length > 0) {
        // Its headers go with it: the letter kept the group of the job.
        await client.query(
          `WITH letters AS (
              DELETE FROM ${dead} WHERE msg_id = ANY($1::bigint[]) RETURNING msg_id, message, headers
            ), placed AS (
              SELECT letters.*, row_number() OVER (ORDER BY letters.msg_id) - 1 AS place FROM letters
            )
            INSERT INTO ${queueTable(queue)} (vt, headers, message)
              SELECT clock_timestamp() + make_interval(secs => ($2::bigint + place) * $3::float8),
                  headers, message->'message'
                FROM placed ORDER BY place`,
          [chosen, moved, secondsApart],
        );
      }
      await client.query("COMMIT");
      moved += chosen.length;
      const seen = rows.at(-1);
      if (seen === undefined) break;
      after = String(seen.msg_id);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }
  return moved;
}
