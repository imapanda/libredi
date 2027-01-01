import type { Mapping } from "@libredi/mapping";
import { describe, expect, it } from "vitest";
import { explore } from "./explore.ts";
import type { Invariant } from "./invariants.ts";
import { INVARIANTS } from "./invariants.ts";
import type { Interpreter, Transaction } from "./postgres/engine.ts";
import { counters, type JobRow, jobsOf, transitions } from "./postgres/schema.ts";
import { planOf, simulate } from "./simulate.ts";
import type { OutgoingFolder } from "./world/outside.ts";
import type { World } from "./world/world.ts";

/*
 * A check that has never failed proves nothing. Each promise is broken here on purpose, by a bug
 * planted in the world of the run, and the simulation must find it, by its name, in a few hundred
 * seeds at most.
 */

const MOST_RUNS = 400;

/** Changes what the database does for the statements that `is` recognises. */
function planted(
  world: World,
  is: RegExp,
  instead: (
    usual: () => ReturnType<Interpreter>,
    tx: Transaction,
    values: readonly unknown[],
  ) => ReturnType<Interpreter>,
): void {
  const usual = world.database.interpret;
  world.database.interpret = (tx, text, values) =>
    is.test(text) ? instead(() => usual(tx, text, values), tx, values) : usual(tx, text, values);
}

const nothing = { rows: [{ id: "0" }], rowCount: 1 };

/** A translator that keeps the output of a mapping, and forgets that it has an input. */
const forgetful = (orders: boolean) => (world: World) => {
  const usual = world.translator;
  const kept = new Map<string, Promise<string>>();
  world.translator = {
    runMapping: (mapping: Mapping, input: string) => {
      const { name } = mapping as Mapping & { name: string };
      if (name.includes("ORDERS") !== orders) return usual.runMapping(mapping, input);
      const output = kept.get(name) ?? usual.runMapping(mapping, input);
      kept.set(name, output);
      output.catch(() => kept.delete(name));
      return output;
    },
  };
};

const BUGS: Record<Invariant, { readonly bug: string; readonly plant: (world: World) => void }> = {
  "no-orphan": {
    bug: "a job is deleted when it is read, so that a worker that dies loses it",
    plant: (world) =>
      planted(world, /FROM pgmq\.read/, async (usual, tx, [queue]) => {
        const result = await usual();
        if (queue === "messages") {
          for (const row of result.rows) tx.remove(jobsOf("messages"), String(row["msg_id"]));
        }
        return result;
      }),
  },
  lifecycle: {
    bug: "a message that is delivered is acknowledged by nobody",
    plant: (world) =>
      planted(world, /api\.worker_mark_delivered/, async (usual, tx, [id]) => {
        const serial = tx.database.serial();
        tx.put(transitions, String(serial), {
          id: serial,
          messageId: String(id),
          from: "mapped",
          to: "acknowledged",
          at: tx.database.clock(),
          component: "worker",
          detail: {},
        });
        return usual();
      }),
  },
  "delivered-means-arrived": {
    bug: "a file is said to be delivered when its upload starts",
    plant: (world) => {
      world.erp.rename = async () => {};
    },
  },
  "one-message-per-file": {
    bug: "the SFTP gateway moves a file away whatever the hook answered",
    plant: (world) => {
      const { hooks } = world;
      const set = hooks.set.bind(hooks);
      hooks.set = (process, connectors) => {
        const usual = connectors.uploaded.bind(connectors);
        connectors.uploaded = async (...file) => {
          await usual(...file);
          return 200;
        };
        return set(process, connectors);
      };
    },
  },
  settles: {
    bug: "a lease has no end, so that the job of a worker that dies waits for ever",
    plant: (world) =>
      planted(world, /FROM pgmq\.read/, async (usual, tx, [queue]) => {
        const result = await usual();
        for (const { msg_id } of result.rows) {
          const of = jobsOf(String(queue));
          const job = tx.get(of, String(msg_id)) as JobRow;
          tx.put(of, String(msg_id), { ...job, visibleAt: Number.MAX_SAFE_INTEGER });
        }
        return result;
      }),
  },
  "processed-once": {
    bug: "an interchange received already is not recognised in another file",
    plant: (world) =>
      planted(world, /api\.worker_claim_interchanges/, async () => ({ rows: [], rowCount: 0 })),
  },
  "erp-gets-each-order": {
    bug: "the translator keeps the output of a mapping for any order",
    plant: forgetful(true),
  },
  "partner-gets-each-interchange": {
    bug: "the translator keeps the output of a mapping for any confirmation",
    plant: forgetful(false),
  },
  numbering: {
    bug: "a reference is taken outside the transaction, and not given back when it fails",
    plant: (world) =>
      planted(world, /api\.allocate_flow_reference/, async (usual, tx) => {
        const result = await usual();
        for (const [key, row] of tx.writes.get(counters.name) ?? []) {
          tx.database.committed(counters).set(key, row as never);
        }
        return result;
      }),
  },
  acknowledgements: {
    bug: "a CONTRL is not handed to the connectors",
    plant: (world) =>
      planted(world, /pgmq\.send/, async (usual, _tx, [, job]) =>
        String(job).includes(".contrl.edi") ? nothing : usual(),
      ),
  },
  "no-dead-letter": {
    bug: "a job read once counts as read ten times, and is given up at its first retry",
    plant: (world) =>
      planted(world, /FROM pgmq\.read/, async (usual, tx, [queue]) => {
        const result = await usual();
        if (queue !== "messages") return result;
        for (const row of result.rows) {
          const of = jobsOf("messages");
          const job = tx.get(of, String(row["msg_id"])) as JobRow;
          tx.put(of, String(job.id), { ...job, readCount: job.readCount + 9 });
          row["read_ct"] = job.readCount + 9;
        }
        return result;
      }),
  },
  "history-explains": {
    bug: "a move is made without a line in the history",
    plant: (world) =>
      planted(world, /api\.try_transition/, async (usual, tx, [, , to]) => {
        const before = new Set(tx.writes.get(transitions.name)?.keys());
        const result = await usual();
        if (to === "validated") {
          for (const key of tx.writes.get(transitions.name)?.keys() ?? []) {
            if (!before.has(key)) tx.remove(transitions, key);
          }
        }
        return result;
      }),
  },
  "no-unexplained-repeat": {
    bug: "a file that its receiver takes away at once is written again",
    plant: (world) => {
      const folder: OutgoingFolder = world.erp;
      const usual = folder.take.bind(folder);
      const again = new Set<string>();
      folder.take = (arrival) => {
        usual(arrival);
        if (again.has(arrival.name)) return;
        again.add(arrival.name);
        folder.files.set(arrival.name, arrival);
        folder.arrivals.push(arrival);
        folder.onArrival(arrival);
      };
    },
  },
};

describe("a bug planted for each promise", () => {
  it.each(INVARIANTS)("%s", async (invariant) => {
    const { plant } = BUGS[invariant];
    const { failed, runs } = await explore({ from: 1, runs: MOST_RUNS, plant });
    const [found] = failed;
    expect(found, `found nothing in ${runs} runs`).toBeDefined();
    expect(found?.violation?.invariant).toBe(invariant);
    // It is the bug that was found: the same run without it keeps every promise.
    const clean = await simulate(planOf(found?.plan.seed ?? 0));
    expect(clean.violation).toBeUndefined();
  });
});
