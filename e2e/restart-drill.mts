// The restart drill: services restarted one after the other while files come in, and the exact
// counts at the end. Run by scripts/restart-drill.sh, which starts the database.
//
// Two replicas of the api and two of the worker, as their containers run them (`main.ts`, SIGTERM,
// /readyz), behind a small stand-in for the proxy, which as Caddy does sends a request to the other
// replica when one refuses the connection. Clients send files and, as the connectors and any careful
// client do, send again with the same Idempotency-Key what was not answered with 200 or 201.
//
// It fails when a file is lost, recorded twice or mapped twice, when its delivery is asked of the
// connectors twice (they are not part of it: their own tests stop them), when a service does not stop
// by itself with 0, or when a client gets an answer that does not tell it to try again.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ensureEnvironments, migrate } from "../packages/db/src/index.ts";
import { corpusRegistries } from "../packages/edifact/src/testing/corpus-registry.ts";
import {
  freePort,
  runServiceProcess,
  type ServiceProcess,
} from "../packages/service-kit/src/testing-process.ts";

// This folder is no package: the driver is the one of packages/db.
const pg = createRequire(new URL("../packages/db/package.json", import.meta.url))(
  "pg",
) as typeof import("../packages/db/node_modules/@types/pg/index.js");

const database = process.env["LIBREDI_DRILL_DATABASE_URL"] ?? "";
const FILES = Number(process.env["LIBREDI_DRILL_FILES"] ?? 240);
const ROUNDS = Number(process.env["LIBREDI_DRILL_ROUNDS"] ?? 2);
const ADMIN = `libredi_0123456789abcdef_${"s".repeat(43)}`;
const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "libredi-restart-drill-"));
const say = (text: string) => console.info(text);
const problems: string[] = [];

interface Replica {
  readonly name: string;
  readonly main: string;
  readonly port: number;
  readonly env: Record<string, string>;
  process: ServiceProcess | undefined;
}

const common = {
  LIBREDI_DATABASE_URL: database,
  LIBREDI_ARCHIVE_DIR: join(scratch, "archive"),
  LIBREDI_REGISTRIES_DIR: join(scratch, "registries"),
  LIBREDI_ALERTS_FILE: join(scratch, "no-alerts.json"),
  LIBREDI_ADMIN_TOKEN: ADMIN,
  LIBREDI_PARTNER_FILES_PER_MINUTE: "100000",
  LIBREDI_API_REQUESTS_PER_MINUTE: "100000",
};
const replicas: Replica[] = [];
for (const service of ["api", "worker"]) {
  for (const n of [1, 2]) {
    const port = await freePort();
    replicas.push({
      name: `${service}-${n}`,
      main: join(root, `services/${service}/src/main.ts`),
      port,
      env: { ...common, PORT: String(port) },
      process: undefined,
    });
  }
}

const ready = async (port: number) =>
  fetch(`http://127.0.0.1:${port}/readyz`).then(
    (response) => response.ok,
    () => false,
  );

async function start(replica: Replica): Promise<void> {
  replica.process = runServiceProcess(replica.main, replica.env);
  for (let n = 0; !(await ready(replica.port)); n++) {
    if (n > 600) throw new Error(`${replica.name} is not ready: ${replica.process.output()}`);
    await sleep(100);
  }
}

/** Stops a replica as Docker does, and gives how long it took. */
async function stop(replica: Replica): Promise<number> {
  const service = replica.process;
  if (service === undefined) return 0;
  const began = performance.now();
  service.child.kill("SIGTERM");
  // Docker would kill it after the 20 s of stop_grace_period.
  const kill = setTimeout(() => service.child.kill("SIGKILL"), 20_000);
  const { code, signal } = await service.exit;
  clearTimeout(kill);
  if (code !== 0)
    problems.push(`${replica.name} ended with ${code ?? signal}: ${service.output()}`);
  return Math.round(performance.now() - began);
}

/** The stand-in for the proxy: one replica after the other, and the next one when it does not listen. */
let turn = 0;
const apis = replicas.filter(({ name }) => name.startsWith("api"));
function forward(
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  body: Buffer,
  tries = 0,
): void {
  const { port } = apis[turn++ % apis.length] as Replica;
  const call = request(
    {
      port,
      host: "127.0.0.1",
      method: incoming.method,
      path: incoming.url,
      headers: incoming.headers,
    },
    (answer) => {
      outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(outgoing);
      answer.once("error", () => outgoing.destroy());
    },
  );
  call.once("error", (error: NodeJS.ErrnoException) => {
    if (outgoing.headersSent) return outgoing.destroy();
    if (error.code === "ECONNREFUSED" && tries < 30) {
      setTimeout(() => forward(incoming, outgoing, body, tries + 1), 100);
      return;
    }
    outgoing.writeHead(502).end();
  });
  call.end(body);
}
const proxy = createServer(async (incoming, outgoing) => {
  const parts: Buffer[] = [];
  for await (const part of incoming) parts.push(part as Buffer);
  forward(incoming, outgoing, Buffer.concat(parts));
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const proxyPort = (proxy.address() as { port: number }).port;
const base = `http://127.0.0.1:${proxyPort}`;

async function api<T>(method: string, path: string, body: unknown, token = ADMIN): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok)
    throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
}

/** Answers that say "again": a busy or stopping replica, a proxy without one. */
const AGAIN = new Set([429, 502, 503, 504]);
const answers = new Map<string, number>();
const count = (what: string) => answers.set(what, (answers.get(what) ?? 0) + 1);

async function send(n: number, partner: string, token: string, file: string): Promise<string> {
  const body = file.replaceAll("IC000101", `IC${String(n).padStart(6, "0")}`);
  for (let tries = 0; tries < 200; tries++) {
    let wait = 250;
    try {
      const response = await fetch(`${base}/messages?environment=test&partnerId=${partner}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "idempotency-key": `drill-${n}` },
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
}

try {
  await migrate({ connection: database });
  await ensureEnvironments(database);
  const db = new pg.Client({ connectionString: database });
  await db.connect();
  await mkdir(join(scratch, "registries"), { recursive: true });
  for (const [i, registry] of corpusRegistries.entries()) {
    await writeFile(join(scratch, "registries", `${i}.json`), JSON.stringify(registry));
  }
  await Promise.all(replicas.map(start));
  say("two replicas of the api and two of the worker are ready");

  const partner = await api<{ id: string }>("POST", "/environments/test/partners", {
    name: "Sample Retail",
    identifiers: [{ scheme: "gln", qualifier: "14", value: "9520000000011" }],
  });
  await api("POST", "/environments/test/endpoints", {
    name: "erp-orders",
    kind: "local-folder",
    partnerId: null,
    settings: { folder: "/erp/in" },
  });
  await promisify(execFile)(
    process.execPath,
    [
      join(root, "packages/cli/src/main.ts"),
      ...["flow", "import", join(root, "examples/flows/orders-to-csv/flow.yaml"), "--api", base],
      ...["--partner", "Sample Retail", "--destination", "erp-orders"],
    ],
    { env: { PATH: process.env["PATH"] ?? "", LIBREDI_API_TOKEN: ADMIN } },
  );
  // A token sends 60 files a minute to a replica, two at a time.
  const tokens = await Promise.all(
    Array.from({ length: 12 }, (_, n) =>
      api<{ secret: string }>("POST", "/tokens", { name: `sender ${n}`, role: "operator" }),
    ),
  );
  const file = await readFile(
    join(root, "examples/flows/orders-to-csv/fixtures/po-0100.edi"),
    "utf8",
  );

  const ids: string[] = [];
  let next = 0;
  let sending = true;
  const senders = tokens.map(async ({ secret }) => {
    while (next < FILES) {
      const n = ++next;
      ids.push(await send(n, partner.id, secret, file));
      await sleep(Math.random() * 400);
    }
  });
  const traffic = Promise.all(senders).then(() => {
    sending = false;
  });
  const restarts: string[] = [];
  for (let round = 0; round < ROUNDS || sending; round++) {
    for (const replica of replicas) {
      const took = await stop(replica);
      restarts.push(`${replica.name} ${took} ms`);
      await start(replica);
    }
  }
  await traffic;
  say(`restarted under traffic: ${restarts.join(", ")}`);
  say(`answers to the clients: ${[...answers].map(([what, n]) => `${n} x ${what}`).join(", ")}`);

  const rows = async (sql: string) => (await db.query(sql)).rows as { id: string; n: number }[];
  let mapped = 0;
  for (let n = 0; n < 1_200 && mapped < FILES; n++) {
    const [row] = await rows(
      "SELECT '' AS id, count(*)::int AS n FROM api.messages WHERE state = 'mapped'",
    );
    mapped = row?.n ?? 0;
    await sleep(100);
  }
  const states = await rows("SELECT state AS id, count(*)::int AS n FROM api.messages GROUP BY 1");
  const deliveries = await rows(
    "SELECT message->>'messageId' AS id, count(*)::int AS n FROM pgmq.q_connectors_deliver GROUP BY 1",
  );
  const mappings = await rows(
    "SELECT message_id AS id, count(*)::int AS n FROM api.transitions WHERE to_state = 'mapped' GROUP BY 1",
  );
  const exact = (what: string, got: number, want: number) => {
    say(`${got === want ? "ok  " : "FAIL"} ${what}: ${got}, expected ${want}`);
    if (got !== want) problems.push(`${what}: ${got}, expected ${want}`);
  };
  exact("files answered with a message of their own", new Set(ids).size, FILES);
  exact(
    "messages recorded",
    states.reduce((sum, { n }) => sum + n, 0),
    FILES,
  );
  exact("messages mapped", mapped, FILES);
  exact("messages mapped once", mappings.filter(({ n }) => n === 1).length, FILES);
  exact(
    "deliveries asked of the connectors",
    deliveries.reduce((sum, { n }) => sum + n, 0),
    FILES,
  );
  exact("messages with one delivery asked", deliveries.filter(({ n }) => n === 1).length, FILES);
  for (const replica of replicas) await stop(replica);
  await db.end();
} catch (error) {
  problems.push(String((error as Error).stack ?? error));
} finally {
  for (const { process: service } of replicas) service?.child.kill("SIGKILL");
  proxy.closeAllConnections();
  proxy.close();
  await rm(scratch, { recursive: true, force: true });
}
for (const problem of problems) console.error(`FAIL: ${problem}`);
if (problems.length > 0) process.exitCode = 1;
else say("nothing lost, nothing done twice");
