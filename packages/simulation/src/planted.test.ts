import type { Mapping } from "@libredi/mapping";
import { MappingFailed } from "@libredi/worker/pipeline";
import { describe, expect, it } from "vitest";
import { explore } from "./explore.ts";
import type { Invariant } from "./invariants.ts";
import { INVARIANTS } from "./invariants.ts";
import type { Interpreter, Transaction } from "./postgres/engine.ts";
import { send } from "./postgres/pgmq.ts";
import { counters, type JobRow, jobsOf, transitions, versions } from "./postgres/schema.ts";
import { planOf, simulate } from "./simulate.ts";
import type { OutgoingFolder } from "./world/outside.ts";
import { World } from "./world/world.ts";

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

interface Bug {
  readonly bug: string;
  readonly plant: (world: World) => void;
}

const BUGS: Record<Invariant, Bug> = {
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
          versions: null,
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
  recovers: {
    bug: "a job is hidden for an hour once it is read, so that one left by a worker that dies waits",
    plant: (world) =>
      planted(world, /FROM pgmq\.read/, async (usual, tx, [queue]) => {
        const result = await usual();
        for (const { msg_id } of result.rows) {
          const of = jobsOf(String(queue));
          const job = tx.get(of, String(msg_id)) as JobRow;
          tx.put(of, String(msg_id), { ...job, visibleAt: job.visibleAt + 3_600_000 });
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
  "right-version": {
    bug: "a promoted version runs the document of the one before it",
    plant: (world) =>
      planted(world, /api\.worker_flow/, async (usual, tx) => {
        const result = await usual();
        for (const row of result.rows) {
          for (const mapping of row["mappings"] as { versionId: string; document: unknown }[]) {
            if (mapping.versionId === "4") mapping.document = tx.get(versions, "1")?.document;
          }
        }
        return result;
      }),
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
  "no-unexpected-error": {
    bug: "the code reads what is not there, once, and a retry hides it",
    plant: (world) => {
      const usual = world.translator;
      let failed = false;
      world.translator = {
        runMapping: async (mapping, input) => {
          if (failed) return usual.runMapping(mapping, input);
          failed = true;
          throw new TypeError("Cannot read properties of undefined (reading 'sha256')");
        },
      };
    },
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

/** Bugs of another shape, for a promise that could be kept by luck. */
const MORE: readonly (Bug & { readonly invariant: Invariant })[] = [
  {
    invariant: "no-unexplained-repeat",
    bug: "a file is handed to the connectors twice, the second time once it was taken",
    plant: (world) =>
      planted(world, /pgmq\.send/, async (usual, tx, [queue, job]) => {
        const sent = await usual();
        if (queue === "connectors_deliver") await send(tx, queue, JSON.parse(String(job)), 90);
        return sent;
      }),
  },
  {
    invariant: "right-version",
    bug: "the flow of the orders is never read again after a promotion",
    plant: (world) =>
      planted(world, /api\.worker_flow/, async (usual, tx) => {
        const result = await usual();
        const first = tx.get(versions, "1");
        for (const row of result.rows) {
          for (const mapping of row["mappings"] as Record<string, unknown>[]) {
            if (mapping["versionId"] !== "4" || first === undefined) continue;
            Object.assign(mapping, { versionId: "1", version: 1, document: first.document });
          }
        }
        return result;
      }),
  },
  {
    invariant: "processed-once",
    bug: "the answer of a partner is taken, and not recorded",
    plant: (world) =>
      planted(world, /api\.worker_record_acknowledgements_received/, async () => nothing),
  },
  {
    invariant: "one-message-per-file",
    bug: "an upload whose hook call failed stays in the folder, where the next of its name replaces it",
    plant: (world) => {
      for (const folder of world.gateways.values()) {
        const put = folder.put.bind(folder);
        folder.setWaiting = async () => {};
        folder.put = (name, bytes) => {
          folder.files.delete(name);
          return put(name, bytes);
        };
      }
    },
  },
  {
    invariant: "one-message-per-file",
    bug: "a sweep never learns that the hook recorded the file",
    plant: (world) => {
      world.askApi = (what, run) =>
        what === "GET messages"
          ? Promise.resolve({ status: 200 })
          : World.prototype.askApi.call(world, what, run);
    },
  },
  {
    invariant: "processed-once",
    bug: "a CONTRL finds the interchange it answers only once its delivery is known (#607)",
    plant: (world) =>
      planted(world, /api\.worker_sent_interchanges/, async (usual) => {
        const { rows } = await usual();
        const known = rows.filter((row) => row["state"] === "delivered");
        return { rows: known, rowCount: known.length };
      }),
  },
  {
    invariant: "acknowledgements",
    bug: "a replay answers an interchange that has its CONTRL already (#606)",
    plant: (world) =>
      planted(world, /api\.worker_earlier_readings/, async () => ({
        rows: [{ to_state: "failed", error_code: "SENDER_NOT_PARTNER" }],
        rowCount: 1,
      })),
  },
  {
    invariant: "no-orphan",
    bug: "a job is given up after all its attempts, and its message is not told",
    plant: (world) =>
      planted(world, /api\.try_transition/, async (usual, _tx, values) =>
        JSON.stringify(values).includes("PROCESSING_STOPPED")
          ? { rows: [{ moved: true, try_transition: true, recorded: true }], rowCount: 1 }
          : usual(),
      ),
  },
  {
    invariant: "history-explains",
    bug: "the canonical documents of a message are not recorded",
    plant: (world) =>
      planted(world, /api\.worker_record_documents/, async (usual, _tx, [, form]) =>
        form === "canonical" ? nothing : usual(),
      ),
  },
  {
    invariant: "no-orphan",
    bug: "the job of a step that failed is not sent",
    plant: (world) =>
      planted(world, /pgmq\.send/, async (usual, _tx, [queue, job]) => {
        const type = (JSON.parse(String(job)) as { type: string }).type;
        if (queue === "messages" && type === "message.render") return nothing;
        return usual();
      }),
  },
  {
    invariant: "processed-once",
    bug: "a valid file fails once in a while, and says why",
    plant: (world) => {
      const usual = world.translator;
      let calls = 0;
      world.translator = {
        runMapping: async (mapping, input) => {
          if (++calls % 7 === 0) throw new MappingFailed("NO_RESULT", null, "not this time");
          return usual.runMapping(mapping, input);
        },
      };
    },
  },
];

const bugs = [...INVARIANTS.map((invariant) => ({ invariant, ...BUGS[invariant] })), ...MORE];

describe("a bug planted for each promise", () => {
  it.each(bugs)("$invariant: $bug", async ({ invariant, plant }) => {
    const { failed, runs } = await explore({ from: 1, runs: MOST_RUNS, plant });
    const [found] = failed;
    expect(found, `found nothing in ${runs} runs`).toBeDefined();
    expect(found?.violation?.invariant).toBe(invariant);
    // It is the bug that was found: the same run without it keeps every promise.
    const clean = await simulate(planOf(found?.plan.seed ?? 0));
    expect(clean.violation).toBeUndefined();
  });
});
