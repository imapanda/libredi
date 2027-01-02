// The overload drill: an api given ten times what it can take, and the exact counts at the end. Run
// by scripts/overload-drill.sh, which starts the database.
//
// One replica of the api and one of the worker, as their containers run them (`main.ts`), on
// PostgreSQL. Files come in by reference, as the connectors send them, from as many senders as the
// api has places for them, then from ten times as many that do not wait when they are refused; the
// two take turns, so that both see the same machine. Meanwhile an operator reads the console and a
// probe asks whether the api is ready. Then many large files are sent and read at once.
//
// It fails when a file is lost or recorded twice, when a file refused was recorded all the same, when
// a refusal does not say when to come back, when the console or the probe is refused, or when the
// memory of the api goes past what its container has. The rates are said, and compared with each
// other only: they are those of this machine, at this moment.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { FilesystemArchive } from "../packages/archive/src/index.ts";
import { Drill, MIB } from "./drill.mts";

const SECONDS = Number(process.env["LIBREDI_DRILL_SECONDS"] ?? 5);
const ROUNDS = Number(process.env["LIBREDI_DRILL_ROUNDS"] ?? 3);
/** The places of the intake by default (services/api/src/admission.ts). */
const PLACES = 6;
const TIMES = 10;
/** The memory of the api's container (compose.yaml, mem_limit). */
const MEMORY_MIB = 512;

const drill = new Drill("overload", { api: 1, worker: 1 });
const { say, problems, root } = drill;

/** The most memory a process had, in MiB (Linux). */
const peakMiB = async (pid: number | undefined): Promise<number> => {
  const status = await readFile(`/proc/${pid}/status`, "utf8");
  return Math.round(Number(/^VmHWM:\s+(\d+) kB$/m.exec(status)?.[1] ?? Number.NaN) / 1024);
};

await drill.run(async ({ db, archive, api, token, replicas }) => {
  // To the replica itself: nothing in front of it may hold a file, or refuse one.
  const service = replicas.find(({ name }) => name === "api-1");
  const base = `http://127.0.0.1:${service?.port}`;
  const partners = await Promise.all(
    Array.from({ length: 10 }, (_, n) => drill.partner(`Sample Retail ${n}`, n === 0)),
  );
  await drill.flow(partners[0]?.name as string);
  const secret = await token("connectors", "operator");
  const store = await FilesystemArchive.open(archive);
  const file = await readFile(
    join(root, "examples/flows/orders-to-csv/fixtures/po-0100.edi"),
    "utf8",
  );

  /** What the api answered, by phase. */
  const taken: string[] = [];
  const refused: string[] = [];
  const answers = { capacity: new Map<string, number>(), flood: new Map<string, number>() };
  let sent = 0;

  /** Sends files, one after the other, until the time is over. */
  const sender = async (phase: "capacity" | "flood", until: number): Promise<void> => {
    while (performance.now() < until) {
      const n = ++sent;
      const body = Buffer.from(file.replaceAll("IC000101", `IC${String(n).padStart(6, "0")}`));
      const { sha256, size } = await store.put(body);
      const key = `overload-${n}`;
      const response = await fetch(`${base}/messages/archived`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({
          environment: "test",
          partnerId: partners[n % partners.length]?.id,
          archiveSha256: sha256,
          size,
          receivedAt: new Date().toISOString(),
          idempotencyKey: key,
        }),
      });
      const text = await response.text();
      const what = response.ok ? "taken" : `${response.status} ${codeOf(text)}`;
      answers[phase].set(what, (answers[phase].get(what) ?? 0) + 1);
      if (response.status === 201) taken.push(key);
      else if (response.status === 503 && codeOf(text) === "OVERLOADED") {
        refused.push(key);
        const wait = Number(response.headers.get("retry-after"));
        if (!(wait >= 1 && wait <= 5)) problems.push(`refused with Retry-After ${wait}`);
      } else problems.push(`${key} was answered ${response.status}: ${text}`);
    }
  };

  /** An operator and a probe, for as long as the drill lasts. */
  const others = new AbortController();
  const waits: number[] = [];
  // A token of its own, as a person has: the limit a minute is that of a token.
  const operator = await token("console", "viewer");
  const unanswered = new Map<string, number>();
  const reads = (path: string, pause: number) =>
    (async () => {
      while (!others.signal.aborted) {
        const began = performance.now();
        const status = await fetch(`${base}${path}`, {
          headers: { authorization: `Bearer ${operator}` },
        }).then(
          async (response) => {
            await response.arrayBuffer();
            return String(response.status);
          },
          () => "not",
        );
        waits.push(performance.now() - began);
        if (status !== "200" && !others.signal.aborted) {
          const what = `GET ${path} was ${status === "not" ? "not answered" : `answered ${status}`}`;
          unanswered.set(what, (unanswered.get(what) ?? 0) + 1);
        }
        await sleep(pause);
      }
    })();
  const watching = Promise.all([
    reads("/messages?environment=test&limit=50", 100),
    reads("/readyz", 250),
  ]);

  const took = { capacity: 0, flood: 0 };
  const phase = async (name: "capacity" | "flood", senders: number) => {
    const before = taken.length;
    const until = performance.now() + SECONDS * 1_000;
    await Promise.all(Array.from({ length: senders }, () => sender(name, until)));
    took[name] += taken.length - before;
  };
  await phase("capacity", PLACES); // a first one for nothing: the code is compiled, the pool open
  took.capacity = 0;
  for (let round = 0; round < ROUNDS; round++) {
    await phase("capacity", PLACES);
    await phase("flood", PLACES * TIMES);
  }
  const rate = (count: number) => Math.round(count / (ROUNDS * SECONDS));
  say(
    `files taken a second: ${rate(took.capacity)} from ${PLACES} senders, ${rate(took.flood)} from ${PLACES * TIMES}`,
  );
  for (const [name, map] of Object.entries(answers)) {
    say(`${name}: ${[...map].map(([what, n]) => `${n} x ${what}`).join(", ")}`);
  }
  // "As much useful work" cannot be exact on a shared machine: half of it is a collapse.
  if (took.flood < took.capacity / 2)
    problems.push("the flood made the api take half as many files");
  if (refused.length === 0) problems.push("nothing was refused: this was no overload");

  // Large files, many at once: sent by ten tokens, then read by three.
  const large = Buffer.alloc(40 * MIB, "x");
  const tokens = await Promise.all(
    Array.from({ length: 10 }, (_, n) => token(`t${n}`, "operator")),
  );
  const uploads = new Map<string, number>();
  const unsure: string[] = [];
  await Promise.all(
    tokens.flatMap((bearer, t) =>
      Array.from({ length: 2 }, async (_, n) => {
        large.write(`${t}-${n}`);
        const response = await fetch(
          `${base}/messages?environment=test&partnerId=${partners[t]?.id}`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${bearer}`, "idempotency-key": `large-${t}-${n}` },
            body: Buffer.from(large),
          },
        ).catch((error: unknown) => error as Error);
        const what =
          response instanceof Error
            ? "cut"
            : response.ok
              ? "taken"
              : `${response.status} ${codeOf(await response.text())}`;
        uploads.set(what, (uploads.get(what) ?? 0) + 1);
        if (what === "taken") taken.push(`large-${t}-${n}`);
        // Nobody knows: its route ran out of time, or its connection was cut.
        else if (!what.endsWith("OVERLOADED")) unsure.push(`large-${t}-${n}`);
      }),
    ),
  );
  say(
    `20 files of 40 MiB at once: ${[...uploads].map(([what, n]) => `${n} x ${what}`).join(", ")}`,
  );
  if (!uploads.has("taken")) problems.push("not one of the large files was taken");
  others.abort();
  await watching;
  for (const [what, times] of unanswered) problems.push(`${what}, ${times} times`);
  waits.sort((a, b) => a - b);
  say(
    `the console and the probe: ${waits.length} answers, half in ${Math.round(waits[waits.length >> 1] ?? 0)} ms, 99 % in ${Math.round(waits[Math.floor(waits.length * 0.99)] ?? 0)} ms`,
  );
  const peak = await peakMiB(service?.process?.child.pid);
  say(`the api had ${peak} MiB at most`);
  if (!(peak <= MEMORY_MIB))
    problems.push(`the api had ${peak} MiB, its container has ${MEMORY_MIB}`);

  const keys = async (list: readonly string[]) =>
    Number(
      (
        await db.query(
          "SELECT count(*)::int AS n FROM api.messages WHERE idempotency_key = ANY($1::text[])",
          [list],
        )
      ).rows[0]?.n,
    );
  drill.exact("files taken, and recorded", await keys(taken), taken.length);
  drill.exact("files refused, and recorded all the same", await keys(refused), 0);
  const [{ total }] = (await db.query("SELECT count(*)::int AS total FROM api.messages")).rows;
  const late = await keys(unsure);
  if (unsure.length > 0) say(`without an answer: ${unsure.length}, of which ${late} recorded`);
  drill.exact("messages in all", total, taken.length + late);
  await api("GET", "/messages?environment=test&limit=1");
  if (problems.length === 0) say("nothing lost, nothing recorded that was refused");
});

function codeOf(text: string): string {
  try {
    return String((JSON.parse(text) as { code?: unknown }).code ?? "without a code");
  } catch {
    return "without a problem document";
  }
}
