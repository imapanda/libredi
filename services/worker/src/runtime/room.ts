import { setTimeout as sleep } from "node:timers/promises";
import { type ConnectionRoom, connectionRoom } from "@libredi/db";
import type { SqlClient } from "@libredi/queue";
import { errorFields } from "@libredi/service-kit";
import { ConfigError } from "./config.ts";

/**
 * The connections the workers leave to the others (docs/scaling.md): a replica of the api (10) and
 * of the connectors (11), the SFTP gateway (5), and 4 for the migrations, a backup and a person. The
 * workers are what one scales first, and each holds its connections for as long as it runs: without
 * this, the last replica started would take those the api needs under load.
 */
export const LEFT_TO_OTHERS = 30;

/** How often, and how many times, a replica looks for room before it gives up. */
const LOOK = { times: 10, everyMs: 2_000 };

/**
 * Returns once PostgreSQL has room for the `needed` connections of this replica, and throws a
 * ConfigError when it has not: a replica that started all the same would fail to connect its
 * consumers and restart in a loop, or take the connections of the api. It looks again for some
 * seconds first, as the sessions of the replica it replaces may still be ending. A count that
 * fails is only logged: the connections themselves will say what is wrong.
 */
export async function requireConnections(
  database: SqlClient,
  needed: number,
  log: (entry: Record<string, unknown>) => void,
  look: { times: number; everyMs: number } = LOOK,
): Promise<void> {
  for (let time = 1; ; time++) {
    let room: ConnectionRoom;
    try {
      room = await connectionRoom(database);
    } catch (error) {
      log({ level: "warn", msg: "cannot count PostgreSQL's connections", ...errorFields(error) });
      return;
    }
    const { usable, used, others } = room;
    // The query's own connection is counted in `used`, and is one of `needed`.
    const free = usable - used + 1 - Math.max(0, LEFT_TO_OTHERS - others);
    if (free >= needed) {
      log({ level: "info", msg: "PostgreSQL connections", replica: needed, usable, used });
      return;
    }
    const problem = `PostgreSQL has no room for this replica: it takes ${needed} connections and ${Math.max(0, free)} are free, ${LEFT_TO_OTHERS} being left to the other services. Run fewer worker replicas, a lower LIBREDI_WORKER_CONCURRENCY, or raise LIBREDI_POSTGRES_MAX_CONNECTIONS (docs/scaling.md#the-connections-of-postgresql)`;
    // No replica that stops would make room enough: the settings cannot fit.
    if (time >= look.times || usable - LEFT_TO_OTHERS < needed) throw new ConfigError(problem);
    if (time === 1) log({ level: "warn", msg: `${problem}. Looking again for a moment`, free });
    await sleep(look.everyMs);
  }
}
