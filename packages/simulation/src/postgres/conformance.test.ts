import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PgDuplicateCheck, PgMessageRepository } from "@libredi/api/storage";
import { migrate, PgMessageStore, PgReferences } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import { canMove, move, STATES } from "@libredi/lifecycle";
import { Claims, type Job, type SqlClient, sendJob } from "@libredi/queue";
import { readFlow } from "@libredi/worker/flows";
import { MESSAGES_QUEUE, pipelineJobs } from "@libredi/worker/pipeline";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Dice } from "../core/dice.ts";
import { scriptedFaults } from "../core/faults.ts";
import { type SimProcess, Simulation } from "../core/simulation.ts";
import { World } from "../world/world.ts";
import { SimClient } from "./client.ts";
import type { Database, Table } from "./engine.ts";
import {
  acknowledgements,
  counters,
  documents,
  endpoints,
  flows,
  identifiers,
  interchanges,
  jobsOf,
  messages,
  outputs,
  partnerDays,
  partners,
  throttles,
  transitions,
  versions,
} from "./schema.ts";

/*
 * The model of PostgreSQL against PostgreSQL itself (scripts/test-database.sh). Stories drawn from
 * seeds, in which three sessions run the adapters of the services in transactions that overlap,
 * are told to both; after each step, both must give the same answer, or the same error, and have
 * the same sessions waiting for a lock. A green run of the simulation is worth what this is worth.
 */

// Other stories with LIBREDI_CONFORMANCE_FROM and LIBREDI_CONFORMANCE_STORIES.
const FROM = Number(process.env["LIBREDI_CONFORMANCE_FROM"] ?? 1);
const STORIES = Number(process.env["LIBREDI_CONFORMANCE_STORIES"] ?? 25);
/** How often PostgreSQL is asked for a story that it does not tell as the model does. */
const MOST_TIMES = 5;
const STEPS = 60;
const SESSIONS = ["one", "two", "three"];
const DEADLOCK = "40P01";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const uuid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

interface Step {
  readonly session: string;
  /** What it does, for the report of a difference. */
  readonly says: string;
  readonly run: (client: SqlClient) => Promise<unknown>;
  /** What it does to the transaction of its session. */
  readonly control?: "begin" | "end";
}

const store = new PgMessageStore();
const references = new PgReferences();

/** A statement as it is, or the answer of an adapter; times and the ids of jobs are left out. */
const statement = (text: string, values: unknown[] = []) => ({
  says: `${text} ${JSON.stringify(values)}`,
  run: async (client: SqlClient) => (await client.query(text, values)).rows,
});

/** What a session is doing, as far as its next step depends on it. */
interface Situation {
  /** The savepoints of its transaction; undefined outside one. */
  savepoints: string[] | undefined;
  /** Its last statement failed: its transaction is aborted. */
  failed: boolean;
}

/** The steps of a story, each drawn from its number and from where its session is. */
function storyOf(
  seed: number,
): (n: number, free: readonly string[], situations: ReadonlyMap<string, Situation>) => Step {
  const dice = new Dice(seed);
  return (n, free, situations) => {
    const session = dice.pick(`${n} session`, free);
    const pick = <T>(what: string, among: readonly T[]) => dice.pick(`${n} ${what}`, among);
    const draw = dice.roll(`${n} verb`);
    const { savepoints, failed } = situations.get(session) as Situation;
    if (savepoints === undefined && draw < 0.7) {
      return { session, says: "BEGIN", control: "begin", run: (client) => client.query("BEGIN") };
    }
    // Else a statement outside a transaction, one of its own.
    if (savepoints !== undefined && failed && draw < 0.8) {
      const back = savepoints.at(-1);
      if (back !== undefined) return { session, ...statement(`ROLLBACK TO SAVEPOINT ${back}`) };
      return { session, says: "ROLLBACK", control: "end", run: (one) => one.query("ROLLBACK") };
    }
    if (savepoints !== undefined && draw < 0.14) {
      const text = pick("ends", ["COMMIT", "COMMIT", "ROLLBACK"]);
      return { session, says: text, control: "end", run: (client) => client.query(text) };
    }
    if (savepoints !== undefined && draw < 0.22) {
      const name = pick("savepoint", ["s", "t"]);
      const verbs = ["SAVEPOINT", "ROLLBACK TO SAVEPOINT", "RELEASE SAVEPOINT"];
      const known = savepoints.includes(name);
      return { session, ...statement(`${known ? pick("back", verbs) : "SAVEPOINT"} ${name}`) };
    }
    const id = uuid(pick("message", [1, 2, 3, 4]));
    const content = sha256(pick("content", ["x", "y", "z"]));
    const partner = pick("partner", ["1", "2"]);
    const intake = (direction: "inbound" | "outbound", duplicateOf: string | null) => ({
      id: uuid(pick("new message", [1, 2, 3, 4, 5, 6, 7, 8])),
      environment: "test",
      direction,
      partnerId: direction === "inbound" ? partner : null,
      endpointId: direction === "inbound" ? `${partner}1` : `${partner}3`,
      fileSha256: content,
      fileName: "file",
      size: 1,
      state: duplicateOf === null ? ("received" as const) : ("duplicate" as const),
      duplicateOf,
      replayOf: null,
      receivedAt: new Date(1_700_000_000_000),
    });
    const key = (reference: string) => ({
      sender: "9520000000011",
      senderQualifier: "14",
      recipient: "9520000000035",
      recipientQualifier: "14",
      reference,
    });
    const job: Job = {
      type: "message.parse",
      version: 1,
      messageId: id,
      environment: "test",
      enqueuedAt: new Date(1_700_000_000_000).toISOString(),
      payload: { fileSha256: content },
    };
    const jobId = pick("job", [1, 2, 3]);
    const group = pick("group", ["", "test/1", "test/2"]);
    const as = <T>(says: string, run: (client: SqlClient) => Promise<T>) => ({ says, run });
    const verbs: (() => Omit<Step, "session">)[] = [
      () => {
        const direction = pick("direction", ["inbound", "inbound", "outbound"] as const);
        const message = intake(direction, pick("duplicate", [null, null, id]));
        const idempotencyKey = pick("key", [undefined, "k1", "k2"]);
        return as(`insert ${JSON.stringify({ ...message, idempotencyKey })}`, (client) =>
          new PgMessageRepository(client as unknown as pg.PoolClient).insert(
            message,
            idempotencyKey,
          ),
        );
      },
      () => {
        const direction = pick("direction", ["inbound", "outbound"] as const);
        const { endpointId, partnerId } = intake(direction, null);
        return as(`check ${direction} ${content} ${partner}`, (client) =>
          new PgDuplicateCheck(client as unknown as pg.PoolClient).check({
            messageId: uuid(99),
            environment: "test",
            direction,
            partnerId,
            endpointId,
            contentSha256: content,
            interchanges: [],
          }),
        );
      },
      () =>
        as(`get ${id}`, async (client) => {
          const found = await store.get(client, id);
          return found === undefined ? undefined : { ...found, since: undefined };
        }),
      () =>
        as(`record ${id}`, async (client) => {
          // From the state it is in, most often, to one the lifecycle has; or to any.
          const now = (await store.get(client, id))?.state ?? "received";
          const from = pick("from", [now, now, now, "received"] as const);
          const allowed = STATES.filter((state) => canMove(from, state));
          const to = pick("to", pick("legal", [true, true, false]) ? [...allowed, from] : STATES);
          const details = {
            component: "worker",
            ...(to === "failed" ? { error: { code: "X", message: "x" } } : {}),
            ...(to === "duplicate" ? { duplicateOf: uuid(pick("original", [1, 2, 3, 4])) } : {}),
          };
          // The database refuses what the lifecycle does, for a move written without it.
          const transition = canMove(from, to)
            ? move(from as "received", to as "parsed", details)
            : { from, to, at: new Date(0), ...details };
          const moved = await store.record(
            client,
            id,
            transition as Parameters<typeof store.record>[2],
          );
          return `${from} -> ${to}: ${moved}`;
        }),
      () => {
        const documents = [content, sha256("w")].slice(0, pick("documents", [1, 2]));
        return as(`documents ${id} ${documents}`, (client) =>
          store.setDocuments(
            client,
            id,
            pick("form", ["edifact", "canonical"]),
            documents.map((document) => ({ sha256: document, size: 1 })),
          ),
        );
      },
      () =>
        as(`outputs ${id} ${content}`, (client) => {
          const files = [
            { name: "a", sha256: content, size: 1 },
            { name: "b", sha256: sha256("w"), size: 1 },
          ];
          return store.setOutputs(client, id, files.slice(0, pick("files", [1, 2])), ["1"]);
        }),
      () => {
        // The receipt of an AS2 partner, in the transaction that marks the file, as the worker does.
        const messageId = pick("receipt", [undefined, "<1@libredi>", "<2@libredi>"]);
        const receipt = savepoints === undefined ? undefined : messageId;
        return as(`delivered ${id} ${content} ${receipt}`, async (client) => {
          const marked = await store.markDelivered(client, id, content);
          if (receipt !== undefined && marked !== "unknown") {
            await store.recordReceipt(client, id, content, {
              ...{ kind: "as2-mdn", messageId: receipt, mic: "abc=, sha-256" },
              ...{ disposition: "automatic-action/MDN-sent-automatically; processed" },
              at: "2030-10-15T10:00:00Z",
            });
          }
          return marked;
        });
      },
      () => {
        const wanted = [pick("first", ["R1", "R2"]), pick("second", ["R1", "R2", "R3"])];
        const keys = wanted.slice(0, pick("interchanges", [1, 2])).map(key);
        return as(`claim ${id} ${keys.map((one) => one.reference)}`, (client) =>
          store.claimInterchanges(client, id, keys),
        );
      },
      () => {
        const reference = pick("sent", ["S1", "S2"]);
        return as(`sent ${id} ${reference}`, (client) =>
          store.setSent(client, id, {
            reference,
            sender: "9520000000035",
            recipient: "9520000000011",
          }),
        );
      },
      () =>
        as(`awaiting ${partner}`, async (client) =>
          (await store.sentTo(client, "test", partner, ["S1", "S2", "S3"])).map((one) => ({
            ...one,
            since: undefined,
          })),
        ),
      () => as(`number ${partner}`, (client) => references.allocate(client, { id: `${partner}1` })),
      () =>
        as(`senders ${partner}`, async (client) => [
          await store.partnerIdentifiers(client, partner),
          await store.senderPartners(client, "test", [
            { value: "9520000000011", qualifier: "14" },
            { value: "9520000000042", qualifier: "ZZ" },
          ]),
        ]),
      () => as(`earlier ${id}`, async (client) => store.earlierReadings(client, id)),
      () => {
        const first = { sha256: sha256("v"), size: 1, name: "a", reference: "A1" };
        const answers = [
          { ...first, position: 1, interchange: "R1", outcome: "accepted" as const },
          {
            ...first,
            sha256: sha256("w"),
            position: 2,
            interchange: "R2",
            outcome: "rejected" as const,
          },
        ].slice(0, pick("answers", [1, 2]));
        return as(`answers ${id} ${answers.length}`, (client) =>
          store.recordAcknowledgementsSent(client, id, answers),
        );
      },
      () => {
        const error = pick("refused", [undefined, { code: "X", message: "x" }]);
        return as(`answered ${id} ${error?.code}`, (client) =>
          store.acknowledgementResult(client, id, {
            sha256: sha256("v"),
            at: new Date(1_900_000_000_000),
            ...(error === undefined ? {} : { error }),
          }),
        );
      },
      () => {
        const about = uuid(pick("about", [3, 3, 1]));
        return as(`received ${id} ${about}`, (client) =>
          store.recordAcknowledgementsReceived(client, id, [
            { messageId: about, outcome: "accepted", applied: pick("applied", [true, false]) },
          ]),
        );
      },
      () =>
        as(`flow ${partner}2`, async (client) => {
          const flow = await readFlow(client, `${partner}2`);
          return flow?.mappings.map(({ versionId, version, name }) => [versionId, version, name]);
        }),
      () => {
        const idempotencyKey = pick("replay key", [null, "r1", "k1"]);
        const number = pick("version", [1, 1, 1, 9]);
        const mappings = pick("mappings", [["1"], ["1"], ["2", "3"]]);
        const again = {
          deliverAgain: pick("again", [true, true, false]),
          ...{ newOrders: false, flowId: null },
        };
        const says = `replay ${id} ${idempotencyKey} ${mappings} ${number} ${again.deliverAgain}`;
        return as(says, async (client) => {
          const repository = new PgMessageRepository(client as unknown as pg.PoolClient);
          const { message, replayed } = await repository.replay({
            id: uuid(98),
            originalId: id,
            ...again,
            environment: "test",
            production: false,
            versions: mappings.map((mappingId) => ({
              mappingId,
              version: number,
              status: "promoted",
            })),
            actor: { kind: "token", id: "person" },
            reason: null,
            idempotencyKey,
            at: new Date(1_700_000_000_000),
          });
          // What became of the one it repeats: the worker asks for it by the id of the replay.
          const earlier = await store.earlierReadings(client, message.id);
          return [message.state, message.replayOf, message.direction, replayed, earlier];
        });
      },
      () =>
        statement("SELECT pgmq.delete($1, $2::bigint) AS done", [MESSAGES_QUEUE, `job ${jobId}`]),
      () =>
        as("send", async (client) => {
          await sendJob(client, pipelineJobs, MESSAGES_QUEUE, job, { group });
        }),
      () => {
        const { says, run } = statement(
          "SELECT msg_id::text AS msg_id, read_ct, message FROM pgmq.read($1, $2, $3)",
          [MESSAGES_QUEUE, pick("lease", [0, 600]), pick("batch", [1, 2])],
        );
        // It takes the first jobs by their id, and gives them in the order of the plan.
        const byId = (a: { msg_id?: string }, b: { msg_id?: string }) =>
          Number(a.msg_id) - Number(b.msg_id);
        return as(says, async (client) => (await run(client)).sort(byId));
      },
      () =>
        statement(
          `DELETE FROM pgmq."q_messages" WHERE msg_id = $1::bigint AND read_ct = $2 RETURNING msg_id`,
          [`job ${jobId}`, pick("read", [0, 1, 2])],
        ),
      () =>
        statement(
          `UPDATE pgmq."q_messages" SET vt = clock_timestamp() + make_interval(secs => $3)${pick(
            "reading",
            ["", ", read_ct = read_ct - 1"],
          )} WHERE msg_id = $1::bigint AND read_ct = $2${pick("reading", ["", " AND read_ct > 0"])} RETURNING msg_id`,
          [`job ${jobId}`, pick("read", [0, 1, 2]), pick("put off", [0, 600])],
        ),
      () =>
        statement(
          `UPDATE pgmq."q_messages" SET vt = least(enqueued_at, clock_timestamp()), read_ct = read_ct - 1,
        last_read_at = CASE WHEN read_ct > 1 THEN last_read_at END
      WHERE msg_id = $1::bigint AND read_ct = $2 RETURNING msg_id`,
          [`job ${jobId}`, pick("read", [1, 2])],
        ),
      () =>
        statement(
          `UPDATE pgmq."q_messages" SET vt = clock_timestamp(),
        headers = coalesce(headers, '{}') || jsonb_build_object('x-libredi-timeouts', $3::integer)
      WHERE msg_id = $1::bigint AND read_ct = $2`,
          [`job ${jobId}`, pick("read", [0, 1, 2]), pick("timeouts", [1, 2])],
        ),
      () => {
        // A consumer: each of its claims goes on from the group of the last.
        const lease = pick("lease", [0, 600]);
        const batch = pick("batch", [1, 2]);
        const times = pick("claims", [1, 2, 3]);
        return as(`claim ${batch} for ${lease} s, ${times} times`, async (client) => {
          let now = 0;
          const claims = new Claims(() => now);
          const taken: unknown[] = [];
          for (; now < times * 600; now += 600) {
            const jobs = await claims.take(client, MESSAGES_QUEUE, lease, batch);
            taken.push(
              jobs.map((job) => [job.read_ct, job.message, job.group, job.timeouts] as const),
            );
          }
          return taken;
        });
      },
    ];
    return { session, ...pick("what", verbs)() };
  };
}

/** What every story starts from: four messages and three jobs, committed. */
const PROLOGUE: readonly Step[] = [
  { session: "one", says: "BEGIN", control: "begin", run: (client) => client.query("BEGIN") },
  ...(
    [
      [1, "inbound", "1", "11", "x"],
      [2, "inbound", "1", "11", "y"],
      [3, "outbound", null, "13", "z"],
      [4, "inbound", "2", "21", "x"],
    ] as const
  ).map(([n, direction, partnerId, endpointId, content]) => ({
    session: "one",
    says: `insert ${n}`,
    run: (client: SqlClient) =>
      new PgMessageRepository(client as unknown as pg.PoolClient).insert({
        id: uuid(n),
        environment: "test",
        direction,
        partnerId,
        endpointId,
        fileSha256: sha256(content),
        fileName: "file",
        size: 1,
        state: "received",
        duplicateOf: null,
        replayOf: null,
        receivedAt: new Date(1_700_000_000_000),
      }),
  })),
  // A job in each form of the send: with a group for the readers (#776), and a delay.
  ...[
    { n: 1, sent: "$1, $2::jsonb", more: [] },
    { n: 2, sent: "$1, $2::jsonb, $3::jsonb", more: ['{"x-pgmq-group":"test/1"}'] },
    { n: 3, sent: "$1, $2::jsonb, $3::jsonb, $4::integer", more: [null, 0] },
  ].map(({ n, sent, more }) => ({
    session: "one",
    says: `send ${n}`,
    // The ids differ between the two sides: only that it was sent counts.
    run: async (client: SqlClient) => {
      const job = JSON.stringify({ type: "message.parse", messageId: uuid(n) });
      await client.query(`SELECT pgmq.send(${sent})`, [MESSAGES_QUEUE, job, ...more]);
    },
  })),
  // The first claimed its interchange; the third was sent, in two files, and waits for its CONTRL.
  {
    session: "one",
    says: "claim 1",
    run: (client) =>
      store.claimInterchanges(client, uuid(1), [
        {
          sender: "9520000000011",
          senderQualifier: "14",
          recipient: "9520000000035",
          recipientQualifier: "14",
          reference: "R1",
        },
      ]),
  },
  {
    session: "one",
    says: "deliver 3",
    run: async (client) => {
      const id = uuid(3);
      const component = "worker";
      await store.record(client, id, move("received", "parsed", { component }));
      await store.record(client, id, move("parsed", "validated", { component }));
      await store.record(client, id, move("validated", "mapped", { component }));
      const files = ["y", "z"].map((text) => ({ name: text, sha256: sha256(text), size: 1 }));
      await store.setOutputs(client, id, files, ["1"]);
      const parties = { sender: "9520000000035", recipient: "9520000000011" };
      await store.setSent(client, id, { reference: "S3", ...parties });
      await store.record(client, id, move("mapped", "delivered", { component }));
    },
  },
  { session: "one", says: "COMMIT", control: "end", run: (client) => client.query("COMMIT") },
];

/** The same sessions, in PostgreSQL or in its model. */
interface Side {
  connect(name: string): SqlClient;
  /** Whether a session waits for a lock. */
  waits(name: string): Promise<boolean>;
  /** A little time, for a statement to answer or to start waiting. */
  moment(ms: number): Promise<void>;
  /** The ids of the jobs in the queue, in order: they differ between the two sides. */
  jobs(): Promise<string[]>;
  /** What the tables hold, as text, but for the times and the ids a side gives. */
  tables(): Promise<string[]>;
}

/** The steps that answer nothing; `earlier` does for a replay, whose id no other step has. */
const SILENT = new Set([
  ...["BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT", "RELEASE"],
  ...["insert", "documents", "sent", "send", "deliver", "answers", "received", "earlier"],
]);
/** How many answers each kind of step gave, and how many held something. */
const answered = new Map<string, { all: number; full: number }>();

/** An error as both sides tell it. Only the unique indexes are known to the model by their name. */
const failure = (error: { code?: string; name: string; constraint?: string }) =>
  [error.code ?? error.name, ...(error.code === "23505" ? [error.constraint] : [])].join(" ");

/** Tells a story to one side: what each step answered, and who waited after it. */
async function tell(side: Side, seed: number): Promise<string[]> {
  const next = storyOf(seed);
  const clients = new Map(SESSIONS.map((name) => [name, side.connect(name)]));
  const running = new Map<string, Promise<void>>();
  const situations = new Map<string, Situation>(
    SESSIONS.map((name) => [name, { savepoints: undefined, failed: false }]),
  );
  /** The step each session is at. */
  const steps = new Map<string, number>();
  const told: string[] = [];
  /** The answers of a step: two that come at the same moment have no order. */
  let answers: string[] = [];
  const jobNames = new Map<string, string>();
  const jobOf = (row: unknown) => Number((row as { msg_id?: string } | null)?.msg_id ?? 0);
  /**
   * An answer as text, with the keys in order, and each job by the name both sides know it by. The
   * jobs of a batch come in no order that pgmq promises: in that of their ids.
   */
  const plain = (value: unknown) =>
    JSON.stringify(value, (key, inner) => {
      if (Array.isArray(inner)) return [...inner].sort((a, b) => jobOf(a) - jobOf(b));
      if (key === "msg_id") return jobNames.get(inner as string) ?? "a job of its own";
      if (typeof inner !== "object" || inner === null) return inner;
      return Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)));
    }) ?? "nothing";

  /** The sessions that wait, seen to wait twice: one may have its answer on the way. */
  const waiting = async () => {
    for (let before = ""; ; await side.moment(5)) {
      const names = [...running.keys()].sort();
      const waits = await Promise.all(names.map((name) => side.waits(name)));
      const now = names.join();
      if (waits.every(Boolean) && now === before && now === [...running.keys()].sort().join()) {
        return names;
      }
      before = waits.every(Boolean) ? now : "";
    }
  };
  let lastCircle = "";
  const settle = async () => {
    for (;;) {
      const names = await waiting();
      // Two that wait may wait for each other: PostgreSQL looks a second after the wait began.
      const circle = names.map((name) => `${name} ${steps.get(name)}`).join();
      if (names.length < 2 || circle === lastCircle) return names;
      await side.moment(1_300);
      if ((await waiting()).length === names.length) lastCircle = circle;
    }
  };

  /** Every session ends, those that wait once the others have. */
  const end = async () => {
    for (let round = 0; round < 5; round++) {
      for (const name of SESSIONS.filter((one) => !running.has(one))) {
        await clients.get(name)?.query("ROLLBACK");
      }
      await settle();
    }
  };

  for (let n = 1; n <= STEPS; n++) {
    const free = SESSIONS.filter((name) => !running.has(name));
    if (free.length === 0) break;
    const step = n <= PROLOGUE.length ? (PROLOGUE[n - 1] as Step) : next(n, free, situations);
    const situation = situations.get(step.session) as Situation;
    for (const id of await side.jobs()) {
      if (!jobNames.has(id)) jobNames.set(id, `job ${jobNames.size + 1}`);
    }
    // A statement names a job by its order: each side puts its own id.
    const own = clients.get(step.session) as SqlClient;
    const client: SqlClient = {
      query: (text, values = []) =>
        own.query(
          text,
          values.map((value) => {
            if (typeof value !== "string" || !/^job \d+$/.test(value)) return value;
            return [...jobNames].find(([, name]) => name === value)?.[0] ?? "999999";
          }),
        ),
    };
    if (step.control === "begin") situation.savepoints = [];
    if (step.control === "end") situation.savepoints = undefined;
    told.push(`${n} ${step.session}: ${step.says}`);
    steps.set(step.session, n);
    running.set(
      step.session,
      step.run(client).then(
        (value) => {
          running.delete(step.session);
          situation.failed = false;
          const point = /^(SAVEPOINT|ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT) (\w)/.exec(step.says);
          const points = situation.savepoints ?? [];
          if (point?.[1] === "SAVEPOINT") points.push(point[2] as string);
          // Those made after the one named are gone, and the one released with them.
          const kept =
            points.lastIndexOf(point?.[2] ?? "") + (point?.[1]?.startsWith("RO") ? 1 : 0);
          if (point !== null && point[1] !== "SAVEPOINT") points.length = kept;
          const answer = step.control === undefined ? plain(value) : "done";
          const verb = step.says.split(" ", 1)[0] as string;
          const seen = answered.get(verb) ?? { all: 0, full: 0 };
          const full = !["nothing", "[]", "false", '"unknown"'].includes(answer);
          answered.set(verb, { all: seen.all + 1, full: seen.full + (full ? 1 : 0) });
          answers.push(`   ${step.session} (${n}) -> ${answer}`);
        },
        (error: { code?: string; name: string; constraint?: string }) => {
          running.delete(step.session);
          situation.failed = true;
          answers.push(`   ${step.session} (${n}) fails: ${failure(error)}`);
        },
      ),
    );
    const left = await settle();
    if (answers.some((answer) => answer.endsWith(DEADLOCK))) {
      // Which of the two fails depends on who began to wait first, to the millisecond: both sides
      // must find the deadlock, and the story ends there.
      await end();
      return [...told, "   deadlock"];
    }
    told.push(...answers.sort());
    answers = [];
    if (left.length > 0) told.push(`   waiting: ${left.join(", ")}`);
  }
  await end();
  told.push(...answers.sort());
  return [...told, ...(await side.tables())];
}

/** The rows as text, in order. A replay has an id that its side draws: it has no name here. */
const lines = (rows: readonly (readonly unknown[])[]) =>
  rows
    .map((row) => row.map((value) => value ?? "-").join(" "))
    .map((line) =>
      line.replaceAll(/\b(?!0{8}-)[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, "replay"),
    )
    .sort();

/** The same lines as `TABLES` gives, from the model. */
const tablesOf = (database: Database): string[] => {
  const all = <Row>(of: Table<Row>) => [...database.committed(of).values()];
  return [
    ...lines(
      all(messages).map((m) => {
        const { id, direction, state, partnerId, flowId, endpointId, duplicateOf, error } = m;
        const given = [partnerId, flowId, endpointId, duplicateOf, error?.code, m.idempotencyKey];
        return ["message", id, direction, state, ...given, m.replayOf];
      }),
    ),
    ...lines(all(transitions).map((t) => ["move", t.messageId, t.from, t.to])),
    ...lines(
      all(interchanges).map((i) => [
        "interchange",
        i.messageId,
        i.position,
        i.senderId,
        i.reference,
      ]),
    ),
    ...lines(
      all(documents).map((d) => ["document", d.messageId, d.position, d.edifact, d.canonical]),
    ),
    ...lines(
      all(outputs).flatMap(({ messageId, files }) =>
        files.map((f) => {
          const { messageId: answered } = (f.receipt ?? {}) as { messageId?: string };
          return ["file", messageId, f.fileName, f.sha256, f.deliveredAt !== null, answered];
        }),
      ),
    ),
    ...lines(
      all(acknowledgements).map((a) => {
        const { messageId, role, sha256, position, outcome, delivered, applied } = a;
        return [role, messageId, sha256, position, outcome, delivered, a.contrlMessageId, applied];
      }),
    ),
    ...lines(all(partnerDays).map(({ partnerId, files }) => ["day", partnerId, files])),
    ...lines([...database.committed(counters)].map(([key, c]) => ["counter", key, c.next])),
    ...lines(
      all(jobsOf(MESSAGES_QUEUE)).map((j) => [
        "job",
        j.readCount,
        messageOf(j.message),
        j.headers?.["x-pgmq-group"] ?? null,
      ]),
    ),
  ];
};
const messageOf = (job: unknown) => (job as { messageId: string }).messageId;

const TABLES: readonly string[] = [
  `SELECT 'message', id, direction, state, partner_id, flow_id, endpoint_id, duplicate_of,
      error->>'code', idempotency_key, replay_of FROM api.messages`,
  "SELECT 'move', message_id, from_state, to_state FROM api.transitions",
  "SELECT 'interchange', message_id, position, sender_id, control_reference FROM api.interchanges",
  `SELECT 'document', message_id, position, encode(edifact_sha256, 'hex'),
      encode(canonical_sha256, 'hex') FROM api.documents`,
  `SELECT 'file', o.message_id, f.file_name, encode(f.sha256, 'hex'), f.delivered_at IS NOT NULL,
      f.receipt ->> 'messageId' FROM api.outputs o JOIN api.output_files f ON f.output_id = o.id`,
  `SELECT role, message_id, encode(sha256, 'hex'), position, outcome,
      CASE WHEN delivered_at IS NOT NULL THEN true WHEN failed_at IS NOT NULL THEN false END,
      contrl_message_id, applied FROM api.acknowledgements`,
  "SELECT 'day', partner_id, files FROM api.partner_days",
  `SELECT 'counter', e.key || ' ' || c.partner_id || ' ' || c.kind, c.next_value
      FROM api.reference_counters c JOIN api.environments e ON e.id = c.environment_id`,
  "SELECT 'job', read_ct, message->>'messageId', headers->>'x-pgmq-group' FROM pgmq.q_messages",
];

async function tellModel(seed: number): Promise<string[]> {
  const simulation = new Simulation({ seed, faults: scriptedFaults([]) });
  const options = { workers: 0, workerConcurrency: 0, workerBatch: 1, chainSteps: true };
  const world = new World(simulation, { ...options, apis: 0, connectors: 0 });
  const { database } = world;
  for (const [queue, row] of database.committed(throttles)) {
    database.committed(throttles).set(queue, { ...row, everyMs: 0 });
  }
  let told: string[] | undefined;
  let failure: unknown;
  const side = (process: SimProcess): Side => ({
    connect: (name) => {
      const client = new SimClient(database, process, name);
      return client;
    },
    waits: async (name) => database.waits(name),
    moment: (ms) => simulation.sleep(ms),
    jobs: async () => world.jobs(MESSAGES_QUEUE).map((job) => String(job.id)),
    tables: async () => tablesOf(database),
  });
  await simulation.run({
    setUp: () => {
      simulation.service("story", async (process) => {
        await tell(side(process), seed).then(
          (lines) => {
            told = lines;
          },
          (error: unknown) => {
            failure = error;
          },
        );
        await new Promise(() => {});
      });
    },
    settled: () => told !== undefined || failure !== undefined,
    limitMs: 24 * 3_600_000,
  });
  if (told === undefined) throw failure ?? new Error("the story does not end in the model");
  return told;
}

describe.skipIf(TEST_DATABASE_URL === "")("the model of PostgreSQL, beside PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  const clients = new Map<string, pg.Client>();
  const pids = new Map<string, number>();

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    await configure(owner);
    for (const name of SESSIONS) {
      const client = new pg.Client({ connectionString: database.url });
      await client.connect();
      const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      clients.set(name, client);
      pids.set(name, rows[0]?.pid ?? 0);
    }
  }, 120_000);

  afterAll(async () => {
    for (const client of clients.values()) await client.end();
    await owner?.end();
    await database?.drop();
  });

  const side: Side = {
    connect: (name) => clients.get(name) as unknown as SqlClient,
    waits: async (name) => {
      const { rows } = await owner.query<{ waits: boolean }>(
        "SELECT wait_event_type = 'Lock' AS waits FROM pg_stat_activity WHERE pid = $1 AND state = 'active'",
        [pids.get(name)],
      );
      return rows[0]?.waits === true;
    },
    moment: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    jobs: async () =>
      (
        await owner.query<{ id: string }>(
          "SELECT msg_id::text AS id FROM pgmq.q_messages ORDER BY msg_id",
        )
      ).rows.map((row) => row.id),
    tables: async () => {
      const found: string[] = [];
      for (const text of TABLES) {
        const { rows } = await owner.query<unknown[]>({ text, rowMode: "array" });
        found.push(...lines(rows));
      }
      return found;
    },
  };

  it(
    `tells ${STORIES} stories of three sessions as PostgreSQL does`,
    async () => {
      for (let seed = FROM; seed < FROM + STORIES; seed++) {
        const model = await tellModel(seed);
        // Two sessions that waited for the end of one transaction wake together, and the first to
        // come has the row: PostgreSQL may tell a story in two ways. The model tells one of them.
        let real: string[] = [];
        for (let time = 1; time <= MOST_TIMES && !isDeepStrictEqual(real, model); time++) {
          await owner.query(
            `TRUNCATE api.messages, api.partner_days, api.transitions, api.interchanges, api.outputs,
              api.documents, api.archive_objects, api.audit_log, pgmq.q_messages CASCADE`,
          );
          await owner.query("UPDATE api.reference_counters SET next_value = 1");
          real = await tell(side, seed);
        }
        expect(model, `story ${seed}`).toEqual(real);
      }
      if (STORIES < 25) return;
      // Agreeing that there is nothing proves little: each kind of step found something, too.
      for (const [verb, { all, full }] of answered) {
        if (!SILENT.has(verb)) expect(full, `${verb}, ${all} times`).toBeGreaterThan(0);
      }
    },
    STORIES * 20_000,
  );
});

/** The configuration of the world of a run, in PostgreSQL. */
async function configure(owner: pg.Pool): Promise<void> {
  const simulation = new Simulation({ seed: 1, faults: scriptedFaults([]) });
  const options = { workers: 0, workerConcurrency: 0, workerBatch: 1, chainSteps: true };
  const { database } = new World(simulation, { ...options, apis: 0, connectors: 0 });
  const environment = "(SELECT id FROM api.environments WHERE key = 'test')";
  await owner.query(
    "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') ON CONFLICT DO NOTHING",
  );
  for (const { id } of database.committed(partners).values()) {
    await owner.query(
      `INSERT INTO api.partners (id, environment_id, name) OVERRIDING SYSTEM VALUE
        VALUES ($1, ${environment}, $2)`,
      [id, `Partner ${id}`],
    );
    await owner.query(
      `INSERT INTO api.reference_counters (environment_id, partner_id, kind, prefix, width)
        VALUES (${environment}, $1, 'interchange', $2, 6)`,
      [id, `P${id}`],
    );
  }
  for (const row of database.committed(identifiers).values()) {
    await owner.query(
      `INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value)
        VALUES (${environment}, $1, 'gln', $2, $3)`,
      [row.partnerId, row.qualifier, row.value],
    );
  }
  for (const row of database.committed(endpoints).values()) {
    await owner.query(
      `INSERT INTO api.endpoints (id, environment_id, partner_id, name, kind) OVERRIDING SYSTEM VALUE
        VALUES ($1, ${environment}, $2, $3, $4)`,
      [row.id, row.partnerId, row.name, row.kind],
    );
  }
  for (const row of database.committed(versions).values()) {
    await owner.query(
      "INSERT INTO api.mappings (id, name) OVERRIDING SYSTEM VALUE VALUES ($1, $2)",
      [row.mappingId, row.name],
    );
    await owner.query(
      `INSERT INTO api.mapping_versions (id, mapping_id, version, document, sha256, status, promoted_at)
        OVERRIDING SYSTEM VALUE
        VALUES ($1, $2, $3, $4::jsonb, sha256(convert_to($4::text, 'UTF8')), 'promoted', now())`,
      [row.id, row.mappingId, row.version, JSON.stringify(row.document)],
    );
  }
  for (const row of database.committed(flows).values()) {
    await owner.query(
      `INSERT INTO api.flows (id, environment_id, partner_id, name, direction, message_type,
          message_version, association_code, source_endpoint_id, destination_endpoint_id,
          acknowledgement, settings) OVERRIDING SYSTEM VALUE
        VALUES ($1, ${environment}, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        row.id,
        row.partnerId,
        `Flow ${row.id}`,
        row.direction,
        row.messageType,
        row.messageVersion,
        row.associationCode,
        row.sourceEndpointId,
        row.destinationEndpointId,
        row.acknowledgement,
        JSON.stringify(row.settings),
      ],
    );
    for (const [i, versionId] of row.versionIds.entries()) {
      await owner.query(
        "INSERT INTO api.flow_mappings (flow_id, position, mapping_version_id) VALUES ($1, $2, $3)",
        [row.id, i + 1, versionId],
      );
    }
  }
  // Every job sent takes the lock of its queue, whenever the one before was: no story depends on
  // how fast it is told.
  await owner.query("UPDATE pgmq.notify_insert_throttle SET throttle_interval_ms = 0");
}
