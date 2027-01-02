import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "@libredi/db";
import { freshDatabase, type TestDatabase } from "@libredi/db/testing";
import { keyringFrom, sealKeyOf } from "@libredi/secrets";
import pg from "pg";
import { createApiServer } from "../server.ts";

/*
 * The api as server.ts wires it, on a database of its own and an archive folder, connected as
 * libredi_api (the role of the api service), for the tests that call it over HTTP. They need
 * LIBREDI_TEST_DATABASE_URL (scripts/test-database.sh sets it).
 */

const BOOTSTRAP_TOKEN = `libredi_0123456789abcdef_${"s".repeat(43)}`;

export interface Answer {
  readonly status: number;
  readonly headers: Headers;
  // biome-ignore lint/suspicious/noExplicitAny: the JSON of any route, or its text
  readonly body: any;
}

export interface TestApi {
  readonly database: TestDatabase;
  /** The owner of the schema: what the api's role may not do. */
  readonly owner: pg.Pool;
  /** What the api logged at `error` since the last `logged.length = 0`. */
  readonly logged: string[];
  /** One request, by an administrator of both environments unless the headers say otherwise. */
  call(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<Answer>;
  close(): Promise<void>;
}

/** Starts one; `env` adds to its environment. */
export async function startTestApi(env: NodeJS.ProcessEnv = {}): Promise<TestApi> {
  const database = await freshDatabase();
  await migrate({ connection: database.url });
  const owner = new pg.Pool({ connectionString: database.url, max: 2 });
  await owner.query(
    "INSERT INTO api.environments (key, name, is_production) VALUES ('test', 'Test', false), ('production', 'Production', true)",
  );
  const archive = await mkdtemp(join(tmpdir(), "libredi-api-"));
  const url = new URL(database.url);
  url.searchParams.set("options", "-c role=libredi_api");
  const logged: string[] = [];
  // The public key of a fictitious private key, for tests only.
  const raw = Buffer.from(Array.from({ length: 32 }, (_, index) => index + 7));
  const sealKey = sealKeyOf(keyringFrom(`test-1:${raw.toString("base64")}`));
  const api = await createApiServer(
    {
      LIBREDI_DATABASE_URL: url.toString(),
      PGHOST: url.hostname,
      PGPORT: url.port,
      LIBREDI_ARCHIVE_DIR: archive,
      LIBREDI_ADMIN_TOKEN: BOOTSTRAP_TOKEN,
      LIBREDI_API_DATABASE_CONNECTIONS: "4",
      LIBREDI_API_REQUESTS_PER_MINUTE: "1000000",
      LIBREDI_API_REQUESTS_PER_MINUTE_PER_TOKEN: "1000000",
      LIBREDI_SEAL_PUBLIC_KEY: `${sealKey.id}:${Buffer.from(sealKey.publicKey).toString("base64")}`,
      ...env,
    },
    { level: "error", stream: { write: (line: string) => void logged.push(line) } },
  );
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  // The bootstrap token ends with the first administrator it makes.
  const created = await fetch(`${base}/tokens`, {
    method: "POST",
    headers: { authorization: `Bearer ${BOOTSTRAP_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "root", role: "admin", environments: ["test", "production"] }),
  });
  const { secret: admin } = (await created.json()) as { secret: string };
  return {
    database,
    owner,
    logged,
    async call(method, path, body, headers = {}) {
      const bytes = body instanceof Uint8Array;
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${admin}`,
          ...(body === undefined
            ? {}
            : { "content-type": bytes ? "application/octet-stream" : "application/json" }),
          ...headers,
        },
        // A string is JSON already written, past what JSON.stringify can write.
        ...(body === undefined
          ? {}
          : { body: bytes || typeof body === "string" ? (body as string) : JSON.stringify(body) }),
      });
      const text = await response.text();
      return {
        status: response.status,
        headers: response.headers,
        body: text.startsWith("{") ? JSON.parse(text) : text,
      };
    },
    async close() {
      await new Promise((resolve) => api.server.close(resolve));
      await api.close();
      await owner.end();
      await database.drop();
      await rm(archive, { recursive: true, force: true });
    },
  };
}
