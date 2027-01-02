// What the drills of the services share (restart-drill.mts, overload-drill.mts): the api and the
// worker as their containers run them (`main.ts`, SIGTERM, /readyz), on the database that the script
// started, with a partner, a flow and tokens; and the counts at the end.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

export const MIB = 1024 * 1024;
const ADMIN = `libredi_0123456789abcdef_${"s".repeat(43)}`;

export interface Replica {
  readonly name: string;
  readonly main: string;
  readonly port: number;
  readonly env: Record<string, string>;
  process: ServiceProcess | undefined;
}

/** What a drill works with, once the services are ready. */
export interface Stage {
  /** Where the api is, through the stand-in for the proxy. */
  readonly base: string;
  /** The folder of the archive. */
  readonly archive: string;
  readonly db: InstanceType<typeof pg.Client>;
  readonly replicas: readonly Replica[];
  /** Calls the api as the administrator. */
  api<T>(method: string, path: string, body?: unknown): Promise<T>;
  /** Creates a token, and gives its secret. */
  token(name: string, role: string): Promise<string>;
}

export class Drill {
  readonly problems: string[] = [];
  readonly root = fileURLToPath(new URL("../", import.meta.url));
  readonly #name: string;
  readonly #counts: { readonly api: number; readonly worker: number };
  #base = "";

  constructor(name: string, counts: { readonly api: number; readonly worker: number }) {
    this.#name = name;
    this.#counts = counts;
  }

  readonly say = (text: string): void => console.info(text);

  /** Says a count, and a problem when it is not the one expected. */
  exact(what: string, got: number, want: number): void {
    this.say(`${got === want ? "ok  " : "FAIL"} ${what}: ${got}, expected ${want}`);
    if (got !== want) this.problems.push(`${what}: ${got}, expected ${want}`);
  }

  /** Runs the drill, leaves nothing behind, and says how it ended: the exit code is 1 for a problem. */
  async run(
    work: (stage: Stage) => Promise<void>,
    env: Record<string, string> = {},
  ): Promise<void> {
    const database = process.env["LIBREDI_DRILL_DATABASE_URL"] ?? "";
    const scratch = await mkdtemp(join(tmpdir(), `libredi-${this.#name}-drill-`));
    const archive = join(scratch, "archive");
    const replicas: Replica[] = [];
    for (const [service, count] of Object.entries(this.#counts)) {
      for (let n = 1; n <= count; n++) {
        const port = await freePort();
        replicas.push({
          name: `${service}-${n}`,
          main: join(this.root, `services/${service}/src/main.ts`),
          port,
          env: {
            PORT: String(port),
            LIBREDI_DATABASE_URL: database,
            LIBREDI_ARCHIVE_DIR: archive,
            LIBREDI_REGISTRIES_DIR: join(scratch, "registries"),
            LIBREDI_ALERTS_FILE: join(scratch, "no-alerts.json"),
            LIBREDI_ADMIN_TOKEN: ADMIN,
            LIBREDI_PARTNER_FILES_PER_MINUTE: "100000",
            LIBREDI_API_REQUESTS_PER_MINUTE: "1000000",
            LIBREDI_API_REQUESTS_PER_MINUTE_PER_TOKEN: "1000000",
            LIBREDI_API_SERVICE_REQUESTS_PER_MINUTE: "1000000",
            ...env,
          },
          process: undefined,
        });
      }
    }
    let db: InstanceType<typeof pg.Client> | undefined;
    const proxy = proxyTo(replicas.filter(({ name }) => name.startsWith("api")));
    try {
      await migrate({ connection: database });
      await ensureEnvironments(database);
      db = new pg.Client({ connectionString: database });
      await db.connect();
      await mkdir(join(scratch, "registries"), { recursive: true });
      for (const [i, registry] of corpusRegistries.entries()) {
        await writeFile(join(scratch, "registries", `${i}.json`), JSON.stringify(registry));
      }
      this.#base = await proxy.listen();
      await Promise.all(replicas.map((replica) => this.start(replica)));
      const [api, token] = [this.#api, this.#token];
      await work({ base: this.#base, archive, db, replicas, api, token });
      for (const replica of replicas) await this.stop(replica);
    } catch (error) {
      this.problems.push(String((error as Error).stack ?? error));
    } finally {
      for (const { process: service } of replicas) service?.child.kill("SIGKILL");
      // Left open, it would keep a drill that failed from ending, and its container with it.
      await db?.end().catch(() => undefined);
      proxy.close();
      await rm(scratch, { recursive: true, force: true });
    }
    for (const problem of this.problems) console.error(`FAIL: ${problem}`);
    if (this.problems.length > 0) process.exitCode = 1;
  }

  /** Starts a replica, and waits until it is ready. */
  async start(replica: Replica): Promise<void> {
    const service = runServiceProcess(replica.main, replica.env);
    replica.process = service;
    const ready = () =>
      fetch(`http://127.0.0.1:${replica.port}/readyz`).then(
        (response) => response.ok,
        () => false,
      );
    let ended = false;
    void service.exit.then(() => {
      ended = true;
    });
    for (let n = 0; !(await ready()); n++) {
      if (n > 1_200 || ended) {
        throw new Error(
          `${replica.name} ${ended ? "ended as it started" : "is not ready"}: ${service.output()}`,
        );
      }
      await sleep(100);
    }
  }

  /** Stops a replica as Docker does, and gives how long it took, in milliseconds. */
  async stop(replica: Replica): Promise<number> {
    const service = replica.process;
    if (service === undefined) return 0;
    const began = performance.now();
    service.child.kill("SIGTERM");
    // Docker would kill it after the 20 s of stop_grace_period.
    const kill = setTimeout(() => service.child.kill("SIGKILL"), 20_000);
    const { code, signal } = await service.exit;
    clearTimeout(kill);
    if (code !== 0) {
      this.problems.push(`${replica.name} ended with ${code ?? signal}: ${service.output()}`);
    }
    return Math.round(performance.now() - began);
  }

  /** Creates a partner in test: the sender of the example orders, or one that nothing names. */
  async partner(
    name: string,
    identified = true,
  ): Promise<{ readonly id: string; readonly name: string }> {
    return this.#api("POST", "/environments/test/partners", {
      name,
      identifiers: identified ? [{ scheme: "gln", qualifier: "14", value: "9520000000011" }] : [],
    });
  }

  /** Imports the flow of the example orders for this partner. */
  async flow(partner: string): Promise<void> {
    await this.#api("POST", "/environments/test/endpoints", {
      name: "erp-orders",
      kind: "local-folder",
      partnerId: null,
      settings: { folder: "/erp/in" },
    });
    await promisify(execFile)(
      process.execPath,
      [
        join(this.root, "packages/cli/src/main.ts"),
        ...["flow", "import", join(this.root, "examples/flows/orders-to-csv/flow.yaml")],
        ...["--api", this.#base, "--partner", partner, "--destination", "erp-orders"],
      ],
      { env: { PATH: process.env["PATH"] ?? "", LIBREDI_API_TOKEN: ADMIN } },
    );
  }

  readonly #api = async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${this.#base}${path}`, {
      method,
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    }
    return (await response.json()) as T;
  };

  readonly #token = async (name: string, role: string): Promise<string> =>
    (await this.#api<{ secret: string }>("POST", "/tokens", { name, role })).secret;
}

/**
 * The stand-in for the proxy: one replica after the other, and the next one when it refuses the
 * connection, as Caddy does.
 */
function proxyTo(apis: readonly Replica[]): {
  listen(): Promise<string>;
  close(): void;
} {
  let turn = 0;
  const forward = (
    incoming: IncomingMessage,
    outgoing: ServerResponse,
    body: Buffer,
    tries = 0,
  ): void => {
    const { port } = apis[turn++ % apis.length] as Replica;
    const { method, url: path, headers } = incoming;
    const call = request({ port, host: "127.0.0.1", method, path, headers }, (answer) => {
      outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(outgoing);
      answer.once("error", () => outgoing.destroy());
    });
    call.once("error", (error: NodeJS.ErrnoException) => {
      if (outgoing.headersSent) return outgoing.destroy();
      if (error.code === "ECONNREFUSED" && tries < 30) {
        setTimeout(() => forward(incoming, outgoing, body, tries + 1), 100);
        return;
      }
      outgoing.writeHead(502).end();
    });
    call.end(body);
  };
  const server = createServer(async (incoming, outgoing) => {
    const parts: Buffer[] = [];
    for await (const part of incoming) parts.push(part as Buffer);
    forward(incoming, outgoing, Buffer.concat(parts));
  });
  return {
    async listen() {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
