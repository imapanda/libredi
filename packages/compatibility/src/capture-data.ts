import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { baseline } from "./baseline.ts";

/*
 * Writes what a release stores, for the test that reads it with the code of today (README.md, "What
 * a release stored"):
 *
 *   pnpm --filter @libredi/compatibility capture-data <checkout>
 *
 * The checkout is a folder at the commit of the release, with its dependencies installed. Its
 * services run from their sources on this machine, on its PostgreSQL image in a container (needs
 * Docker, and Go or the Go image for the connectors): an order becomes a file of the ERP, a despatch
 * an interchange that its CONTRL acknowledges, a flow goes to production, and a few more messages
 * reach the other states. Then the rows of the database and the files of the archive are written in
 * generated/. Fictitious data only; about a minute.
 */

const checkout = process.argv[2];
if (checkout === undefined) {
  console.error("Usage: pnpm --filter @libredi/compatibility capture-data <checkout>");
  process.exit(2);
}
const folder = resolve(process.env["INIT_CWD"] ?? process.cwd(), checkout);
const at = (path: string) => join(folder, path);
const generated = new URL("generated/", import.meta.url);

// The rows are read on the schema of the release that baseline.json names.
const commit = execFileSync("git", ["-C", folder, "rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
if (commit !== baseline.commit) {
  console.error(
    `${folder} is at ${commit}, and the baseline at ${baseline.commit}: capture it first`,
  );
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "libredi-capture-"));
const container = `libredi-capture-${process.pid}`;
const children: ChildProcess[] = [];
// biome-ignore lint/suspicious/noExplicitAny: an answer of another version has types of its own
type Answer = any;
const secret = () => randomBytes(18).toString("hex");

const freePort = () =>
  new Promise<number>((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => done(typeof address === "object" && address !== null ? address.port : 0));
    });
  });

/** Tries until it gives something, or says what it was waiting for. */
async function until<T>(what: string, seconds: number, attempt: () => T | Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < seconds * 2; i++) {
    try {
      const value = await attempt();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(500);
  }
  throw new Error(`waited ${seconds} s for ${what}${last === undefined ? "" : `: ${last}`}`);
}

const docker = (...args: string[]) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const query = (sql: string) =>
  docker(
    ...["exec", container, "psql", "--username=libredi", "--dbname=libredi", "--quiet"],
    ...["--tuples-only", "--no-align", "--set", "ON_ERROR_STOP=1", "--command", sql],
  );

/** A service of the release, from its sources, with its log beside the run. */
function start(name: string, command: string, args: string[], env: Record<string, string>): void {
  const log = openSync(join(work, `${name}.log`), "w");
  const child = spawn(command, args, {
    cwd: folder,
    env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", ...env },
    stdio: ["ignore", log, log],
  });
  closeSync(log);
  // It did not start: the wait for its health says so, with the logs.
  child.once("error", (error) => console.error(`${name}: ${error.message}`));
  children.push(child);
}

async function capture(): Promise<void> {
  const password = secret();
  const logins = { api: secret(), worker: secret(), connectors: secret() };
  const token = `libredi_${randomBytes(8).toString("hex")}_${randomBytes(32).toString("base64url")}`;
  const ports = {
    api: await freePort(),
    worker: await freePort(),
    translator: await freePort(),
    connectors: await freePort(),
  };
  const archive = join(work, "archive");
  for (const path of ["archive", "registries", "partner/in", "partner/out", "erp/in", "erp/out"]) {
    mkdirSync(join(work, path), { recursive: true });
  }

  // The database, its schema and the login roles of the services, as the migrate service makes them.
  const image = docker("build", "--quiet", at("infra/postgres"));
  docker(
    ...["run", "--detach", "--name", container, "--publish", "127.0.0.1::5432"],
    ...["--env", "POSTGRES_USER=libredi", "--env", "POSTGRES_DB=libredi"],
    ...["--env", `POSTGRES_PASSWORD=${password}`, image],
  );
  const port = docker("port", container, "5432/tcp").split("\n")[0]?.split(":").at(-1);
  const url = (user: string, secret: string) =>
    `postgres://${user}:${secret}@127.0.0.1:${port}/libredi`;
  await until("PostgreSQL", 60, () =>
    docker("exec", container, "pg_isready", "--username=libredi", "--host=127.0.0.1"),
  );
  execFileSync("node", [at("packages/db/src/main.ts")], {
    env: {
      ...process.env,
      LIBREDI_DATABASE_URL: url("libredi", password),
      LIBREDI_API_DB_PASSWORD: logins.api,
      LIBREDI_WORKER_DB_PASSWORD: logins.worker,
      LIBREDI_CONNECTORS_DB_PASSWORD: logins.connectors,
    },
  });
  query(`
    INSERT INTO api.partners (environment_id, name) VALUES (1, 'Sample Retail');
    INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value)
      VALUES (1, 1, 'gln', '14', '9520000000011');
    INSERT INTO api.endpoints (environment_id, partner_id, name, kind) VALUES
      (1, 1, 'partner-drop', 'local-folder'), (1, NULL, 'erp-despatch', 'local-folder'),
      (1, NULL, 'erp-orders', 'local-folder'), (1, 1, 'partner-in', 'local-folder'),
      (2, NULL, 'partner-drop', 'local-folder'), (2, NULL, 'erp-orders', 'local-folder');
    INSERT INTO api.reference_counters (environment_id, partner_id, kind, next_value, prefix, width)
      VALUES (1, 1, 'interchange', 901, 'IC', 6);`);

  // The services of the release. The registries are those of its corpus.
  const load = (path: string) => import(/* @vite-ignore */ pathToFileURL(at(path)).href);
  const { corpusRegistries } = await load("packages/edifact/src/testing/corpus-registry.ts");
  for (const [i, registry] of corpusRegistries.entries()) {
    writeFileSync(join(work, `registries/${i}.json`), JSON.stringify(registry));
  }
  const service = (name: string) => [at(`services/${name}/src/main.ts`)];
  // A key for the secrets, where the release takes one: what it seals is in the capture too.
  const keys = { LIBREDI_MASTER_KEYS: `capture:${randomBytes(32).toString("base64")}` };
  start("api", "node", service("api"), {
    ...keys,
    PORT: String(ports.api),
    LIBREDI_DATABASE_URL: url("libredi_api_login", logins.api),
    LIBREDI_ARCHIVE_DIR: archive,
    LIBREDI_ADMIN_TOKEN: token,
  });
  start("translator", "node", service("translator"), {
    PORT: String(ports.translator),
    ARCHIVE_DIR: archive,
  });
  start("worker", "node", service("worker"), {
    PORT: String(ports.worker),
    LIBREDI_DATABASE_URL: url("libredi_worker_login", logins.worker),
    LIBREDI_TRANSLATOR_URL: `http://127.0.0.1:${ports.translator}`,
    LIBREDI_ARCHIVE_DIR: archive,
    LIBREDI_REGISTRIES_DIR: join(work, "registries"),
    LIBREDI_ALERTS_FILE: join(work, "alerts.json"),
    LIBREDI_RETENTION_FILE: join(work, "retention.json"),
  });
  const config = JSON.parse(
    readFileSync(at("e2e/connectors.json"), "utf8").replaceAll('"/srv/', `"${work}/`),
  );
  delete config.sftpGateway;
  config.archiveDir = archive;
  config.intake.url = `http://127.0.0.1:${ports.api}`;
  config.endpoints.push({
    name: "erp-orders",
    environment: "production",
    kind: "folder",
    folder: { dir: join(work, "erp/production") },
  });
  mkdirSync(join(work, "erp/production"));
  writeFileSync(join(work, "connectors.json"), JSON.stringify(config));
  buildConnectors();
  start("connectors", join(work, "connectors"), [], {
    ...keys,
    PORT: String(ports.connectors),
    CONNECTORS_CONFIG: join(work, "connectors.json"),
    LIBREDI_DATABASE_URL: url("libredi_connectors_login", logins.connectors),
    LIBREDI_CONNECTORS_API_TOKEN: token,
  });
  for (const [name, own] of Object.entries(ports)) {
    await until(`the ${name}`, 60, async () => (await fetch(`http://127.0.0.1:${own}/healthz`)).ok);
  }

  const call = async (
    method: string,
    path: string,
    body?: string | Uint8Array<ArrayBuffer>,
    type?: string,
  ): Promise<Answer> => {
    const response = await fetch(`http://127.0.0.1:${ports.api}/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(type === undefined ? {} : { "content-type": type }),
        ...(method === "POST" ? { "idempotency-key": secret() } : {}),
      },
      ...(body === undefined ? {} : { body }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return text === "" ? undefined : JSON.parse(text);
  };
  const json = (method: string, path: string, body: unknown) =>
    call(method, path, JSON.stringify(body), "application/json");
  const importFlow = (flow: string, source: string, destination: string) =>
    execFileSync(
      "node",
      [
        ...[
          at("packages/cli/src/main.ts"),
          "flow",
          "import",
          at(`examples/flows/${flow}/flow.yaml`),
        ],
        ...["--api", `http://127.0.0.1:${ports.api}`, "--partner", "Sample Retail"],
        ...["--source", source, "--destination", destination],
      ],
      { env: { ...process.env, LIBREDI_API_TOKEN: token, INIT_CWD: folder } },
    );
  const state = (id: string) => query(`SELECT state FROM api.messages WHERE id = '${id}'`);
  const reaches = (what: string, direction: string, wanted: string) =>
    until(what, 90, () =>
      query(
        `SELECT id FROM api.messages WHERE direction = '${direction}' AND state = '${wanted}' LIMIT 1`,
      ),
    );

  // An order of the partner, which becomes a file of the ERP.
  console.info("An order, a despatch and its CONTRL...");
  importFlow("orders-to-csv", "partner-drop", "erp-orders");
  importFlow("csv-to-desadv", "erp-despatch", "partner-in");
  const order = at("examples/flows/orders-to-csv/fixtures/po-0100.edi");
  cpSync(order, join(work, "partner/out/po-0100.edi"));
  const delivered = await reaches("the order to be delivered", "inbound", "delivered");

  // A despatch of the ERP, which becomes an interchange that the partner acknowledges.
  cpSync(at("examples/flows/csv-to-desadv/fixtures/des-0001.csv"), join(work, "erp/out/des.csv"));
  await reaches("the despatch to be delivered", "outbound", "delivered");
  const sent = readdirSync(join(work, "partner/in")).find((name) => name.endsWith(".edi"));
  const { acknowledge } = await load("packages/edifact/src/index.ts");
  const answer = acknowledge(readFileSync(join(work, "partner/in", sent as string)), {
    reference: "CT000001",
    always: true,
    validate: { registries: corpusRegistries },
  });
  writeFileSync(join(work, "partner/out/contrl.edi"), answer.interchanges[0].contrl);
  await reaches("the despatch to be acknowledged", "outbound", "acknowledged");

  // The flow in production, and an order there.
  console.info("Production, a duplicate, a failure, a replay, a token and a secret...");
  const flows = (await call("GET", "environments/test/flows")).items as {
    id: string;
    messageType: string;
  }[];
  const orders = flows.find(({ messageType }) => messageType === "ORDERS") as { id: string };
  const promoted = await json("POST", `environments/test/flows/${orders.id}/promotion`, {});
  const numbered = (reference: string) =>
    readFileSync(order, "latin1")
      .replaceAll("IC000101", reference)
      .replaceAll("PO-0100", `PO-${reference}`);
  const post = async (environment: string, partner: string, name: string, text: string) =>
    (
      await call(
        "POST",
        `messages?environment=${environment}&partnerId=${partner}&fileName=${name}`,
        new Uint8Array(Buffer.from(text, "latin1")),
        "application/octet-stream",
      )
    ).id as string;
  await post("production", promoted.flow.partnerId, "production.edi", numbered("IC000201"));

  // The states that remain: the same file again, one that the validator refuses, a replay.
  await post("test", "1", "again.edi", readFileSync(order, "latin1"));
  const wrong = numbered("IC000301").replace(/UNT\+\d+\+/, "UNT+99+");
  const invalid = await post("test", "1", "invalid.edi", wrong);
  await until("the invalid file to fail", 60, () => state(invalid) === "failed");
  await json("POST", `environments/test/messages/${delivered}/replay`, {
    mappings: JSON.parse(
      query(`SELECT json_agg(json_build_object('mappingId', v.mapping_id::text, 'version', v.version)
        ORDER BY f.position) FROM api.flow_mappings f
        JOIN api.mapping_versions v ON v.id = f.mapping_version_id WHERE f.flow_id = ${orders.id}`),
    ),
    reason: "Captured",
  });
  const spare = await json("POST", "tokens", { name: "a script, revoked", role: "viewer" });
  await call("DELETE", `tokens/${spare.token.id}`);
  const endpoint = query(
    "SELECT id FROM api.endpoints WHERE environment_id = 1 AND name = 'partner-in'",
  );
  await json("PUT", `environments/test/endpoints/${endpoint}/secrets/password`, {
    value: "a fictitious password",
  });
  await until("the messages to settle", 90, () =>
    query(`SELECT 'settled' WHERE NOT EXISTS (SELECT FROM api.messages
      WHERE state IN ('received', 'parsed', 'validated', 'mapped'))`),
  );
  console.info(
    query("SELECT state || ' ' || count(*) FROM api.messages GROUP BY state ORDER BY 1"),
  );
  await stop();

  // The rows alone: the schema is the one of the migrations of the release.
  const dump = docker(
    ...["exec", container, "pg_dump", "--username=libredi", "--dbname=libredi", "--data-only"],
    ...["--inserts", "--rows-per-insert=20", "--no-owner", "--no-privileges"],
    ...["--schema=api", "--schema=worker", "--schema=connectors"],
  );
  const noise = /^(--|SET |\\|SELECT pg_catalog\.set_config|$)/;
  // A message says where its file came from: the folders of the run become those of an installation.
  const lines = dump.replaceAll(work, "/srv").split("\n");
  const rows = lines
    .filter((line) => !noise.test(line))
    .map((line) => line.replace(/^\t\(/, "  ("));
  const files = readdirSync(archive, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(archive.length + 1))
    .sort();
  // One character per byte: the files are EDIFACT, CSV and JSON, and stay readable.
  const texts = files.map((file) => [file, readFileSync(join(archive, file)).toString("latin1")]);
  const written = {
    "data.sql": `${rows.join("\n")}\n`,
    "archive.json": `${JSON.stringify(Object.fromEntries(texts), null, 2)}\n`,
  };
  for (const [name, content] of Object.entries(written)) {
    const own = [work, homedir()].find((path) => content.includes(path));
    if (own !== undefined) throw new Error(`${name} would hold a path of this machine: ${own}`);
  }
  // Both, or none.
  for (const [name, content] of Object.entries(written)) {
    writeFileSync(new URL(name, generated), content);
  }
  console.info(`${rows.length} lines of data.sql, ${files.length} files in archive.json`);
}

/** The program of the connectors, built by the Go of this machine, or by its image. */
function buildConnectors(): void {
  const source = at("services/connectors");
  const build = ["build", "-o"];
  const env = { ...process.env, CGO_ENABLED: "0" };
  try {
    execFileSync("go", [...build, join(work, "connectors"), "./cmd/connectors"], {
      cwd: source,
      env,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const version = /^go (\S+)$/m.exec(readFileSync(join(source, "go.mod"), "utf8"))?.[1];
    docker(
      ...["run", "--rm", "--env", "CGO_ENABLED=0", "--volume", `${source}:/src:ro`],
      ...["--volume", `${work}:/out`, "--workdir", "/src", `golang:${version}`],
      ...["go", ...build, "/out/connectors", "./cmd/connectors"],
    );
  }
}

/** Stops the services, and waits for them: nothing more is written then. */
async function stop(): Promise<void> {
  const running = children.filter((child) => child.exitCode === null && child.signalCode === null);
  await Promise.all(
    running.map((child) => {
      const gone = new Promise((done) => child.once("exit", done));
      child.kill("SIGTERM");
      const late = setTimeout(() => child.kill("SIGKILL"), 15_000);
      return gone.finally(() => clearTimeout(late));
    }),
  );
}

/** Removes what the run made, once. */
let cleaned: Promise<void> | undefined;
const clean = (): Promise<void> => {
  cleaned ??= stop().then(() => {
    try {
      docker("rm", "--force", "--volumes", container);
    } catch {
      // It never started.
    }
    rmSync(work, { recursive: true, force: true });
  });
  return cleaned;
};
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void clean().finally(() => process.exit(130)));
}

try {
  await capture();
} catch (error) {
  for (const name of existsSync(work) ? readdirSync(work).filter((f) => f.endsWith(".log")) : []) {
    const last = readFileSync(join(work, name), "utf8").split("\n").slice(-15);
    console.error(`--- ${name}\n${last.join("\n")}`);
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  await clean();
}
