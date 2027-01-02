// The restart drill: services restarted one after the other while files come in, and the exact
// counts at the end. Run by scripts/restart-drill.sh, which starts the database.
//
// Two replicas of the api and two of the worker (drill.mts), behind a small stand-in for the proxy,
// which as Caddy does sends a request to the other replica when one refuses the connection. Clients
// send files and, as the connectors and any careful client do, send again with the same
// Idempotency-Key what was not answered with 200 or 201.
//
// It fails when a file is lost, recorded twice or mapped twice, when its delivery is asked of the
// connectors twice (they are not part of it: their own tests stop them), when a service does not stop
// by itself with 0, or when a client gets an answer that does not tell it to try again.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Drill } from "./drill.mts";

const FILES = Number(process.env["LIBREDI_DRILL_FILES"] ?? 240);
const ROUNDS = Number(process.env["LIBREDI_DRILL_ROUNDS"] ?? 2);

/** Answers that say "again": a busy or stopping replica, a proxy without one. */
const AGAIN = new Set([429, 502, 503, 504]);

const drill = new Drill("restart", { api: 2, worker: 2 });
const { say, problems } = drill;

await drill.run(async ({ base, db, replicas, token }) => {
  say("two replicas of the api and two of the worker are ready");
  const answers = new Map<string, number>();
  const count = (what: string) => answers.set(what, (answers.get(what) ?? 0) + 1);

  const partner = await drill.partner("Sample Retail");
  await drill.flow(partner.name);
  // A token sends 60 files a minute to a replica, two at a time.
  const tokens = await Promise.all(
    Array.from({ length: 12 }, (_, n) => token(`sender ${n}`, "operator")),
  );
  const file = await readFile(
    join(drill.root, "examples/flows/orders-to-csv/fixtures/po-0100.edi"),
    "utf8",
  );

  const send = async (n: number, secret: string): Promise<string> => {
    const body = file.replaceAll("IC000101", `IC${String(n).padStart(6, "0")}`);
    for (let tries = 0; tries < 200; tries++) {
      let wait = 250;
      try {
        const response = await fetch(`${base}/messages?environment=test&partnerId=${partner.id}`, {
          method: "POST",
          headers: { authorization: `Bearer ${secret}`, "idempotency-key": `drill-${n}` },
          body,
        });
        const text = await response.text();
        count(String(response.status));
        if (response.status === 200 || response.status === 201) return JSON.parse(text).id;
        if (!AGAIN.has(response.status)) {
          problems.push(`file ${n} was answered ${response.status}: ${text}`);
          return "";
        }
        // Sooner than it is asked to, so that the drill stays short: it only makes it harder.
        wait = Math.min(1_000, Number(response.headers.get("retry-after") ?? 0) * 1_000);
      } catch {
        count("no answer");
      }
      await sleep(wait + Math.random() * 250);
    }
    problems.push(`file ${n} was never taken`);
    return "";
  };

  const ids: string[] = [];
  let next = 0;
  let sending = true;
  const senders = tokens.map(async (secret) => {
    while (next < FILES) {
      const n = ++next;
      ids.push(await send(n, secret));
      await sleep(Math.random() * 400);
    }
  });
  const traffic = Promise.all(senders).then(() => {
    sending = false;
  });
  const restarts: string[] = [];
  for (let round = 0; round < ROUNDS || sending; round++) {
    for (const replica of replicas) {
      const took = await drill.stop(replica);
      restarts.push(`${replica.name} ${took} ms`);
      await drill.start(replica);
    }
  }
  await traffic;
  say(`restarted under traffic: ${restarts.join(", ")}`);
  say(`answers to the clients: ${[...answers].map(([what, n]) => `${n} x ${what}`).join(", ")}`);

  const rows = async (sql: string) => (await db.query(sql)).rows as { id: string; n: number }[];
  const all = (counted: readonly { n: number }[]) => counted.reduce((sum, { n }) => sum + n, 0);
  let mapped = 0;
  for (let n = 0; n < 1_200 && mapped < FILES; n++) {
    mapped = all(
      await rows("SELECT '' AS id, count(*)::int AS n FROM api.messages WHERE state = 'mapped'"),
    );
    await sleep(100);
  }
  const states = await rows("SELECT state AS id, count(*)::int AS n FROM api.messages GROUP BY 1");
  const deliveries = await rows(
    "SELECT message->>'messageId' AS id, count(*)::int AS n FROM pgmq.q_connectors_deliver GROUP BY 1",
  );
  const mappings = await rows(
    "SELECT message_id AS id, count(*)::int AS n FROM api.transitions WHERE to_state = 'mapped' GROUP BY 1",
  );
  drill.exact("files answered with a message of their own", new Set(ids).size, FILES);
  drill.exact("messages recorded", all(states), FILES);
  drill.exact("messages mapped", mapped, FILES);
  drill.exact("messages mapped once", mappings.filter(({ n }) => n === 1).length, FILES);
  drill.exact("deliveries asked of the connectors", all(deliveries), FILES);
  drill.exact(
    "messages with one delivery asked",
    deliveries.filter(({ n }) => n === 1).length,
    FILES,
  );
  if (problems.length === 0) say("nothing lost, nothing done twice");
});
