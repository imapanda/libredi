import type { SqlClient } from "./queue.ts";

/**
 * How full a queue is: what a producer looks at before it adds to a queue that does not drain, and
 * what the gauges show (#811).
 */
export interface QueueState {
  /** The jobs that can be taken now: exact, unless `estimated`. */
  readonly ready: number;
  /**
   * Whether `ready` reached the cap of the count. It is then an estimate for the whole queue, and
   * for one group what was counted: at least that many.
   */
  readonly estimated: boolean;
  /** How long the job ready the longest has waited, in seconds since it was; 0 when none is ready. */
  readonly oldestSeconds: number;
}

export interface QueueStateOptions {
  /** Where the count stops. Default 10,000. */
  readonly cap?: number;
  /** The jobs of one group only (SendOptions.group): by default, the whole queue. */
  readonly group?: string;
}

/**
 * The state of a queue, at a cost that does not depend on what it holds: `api.queue_state` of
 * packages/db, which any service may call, even one that may only send to the queue.
 */
export async function queueState(
  client: SqlClient,
  queue: string,
  options: QueueStateOptions = {},
): Promise<QueueState> {
  const { rows } = await client.query<{
    ready: string | number;
    estimated: boolean;
    oldest_seconds: number;
  }>("SELECT ready::text AS ready, estimated, oldest_seconds FROM api.queue_state($1, $2, $3)", [
    queue,
    options.cap ?? 10_000,
    options.group ?? null,
  ]);
  const row = rows[0];
  if (row === undefined) throw new Error(`no state of the queue ${queue}`);
  return {
    ready: Number(row.ready),
    estimated: row.estimated,
    oldestSeconds: row.oldest_seconds,
  };
}
