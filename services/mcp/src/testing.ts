import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { startTestApi, type TestApi } from "@libredi/api/testing";
import { createApiClient, type LibrediApi } from "@libredi/api-client";
import { openapi } from "@libredi/contracts/openapi";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { parse } from "yaml";
import { createServer } from "./server.ts";

/*
 * The MCP server in front of the real api, both in this process: what a test shows of a tool is
 * what an assistant gets of a Libredi instance.
 */

export interface Operation {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly parameters?: readonly { name: string; in: string }[];
  readonly security?: readonly unknown[];
  readonly "x-libredi-role"?: string;
  readonly "x-libredi-role-in-production"?: string;
  readonly "x-libredi-production-role"?: string;
  readonly "x-libredi-environments"?: readonly string[];
  /** Whether it changes something an assistant may change. */
  readonly "x-libredi-assistant"?: boolean;
  /** The `environment` only filters what the operation reads (the audit log). */
  readonly "x-libredi-environment-filter"?: boolean;
}

/** The operations of the contract. */
export const OPERATIONS: readonly Operation[] = Object.entries(
  (openapi as unknown as { paths: Record<string, Record<string, Operation>> }).paths,
).flatMap(([path, item]) =>
  Object.entries(item)
    .filter(([, operation]) => typeof operation?.operationId === "string")
    .map(([method, operation]) => ({ ...operation, method: method.toUpperCase(), path })),
);

/** The operation of a request: a path without a parameter wins over one that has some. */
function operationOf(method: string, pathname: string): string | undefined {
  const fits = OPERATIONS.filter(
    (operation) =>
      operation.method === method &&
      new RegExp(`^${operation.path.replace(/\{[^}]+\}/g, "[^/]+")}$`).test(pathname),
  );
  const holes = (path: string) => path.split("{").length;
  return fits.sort((a, b) => holes(a.path) - holes(b.path))[0]?.operationId;
}

export interface Answer {
  readonly text: string;
  readonly isError: boolean;
}

export interface Assistant {
  readonly client: Client;
  call(name: string, args?: Record<string, unknown>): Promise<Answer>;
}

export interface TestInstance {
  readonly api: TestApi;
  /** The operations each tool called, by its name, since the start. */
  readonly called: Map<string, Set<string>>;
  /** What a client that is no assistant sends, as it is, with a viewer's token. */
  post(body: string): Promise<Response>;
  /** What a person does in the console: an administrator of both environments. */
  person(): Promise<LibrediApi>;
  /** An assistant connected with a token. */
  connect(token: string): Promise<Assistant>;
  close(): Promise<void>;
}

/** `troubled` gives the status of a call the api does not do, for a test of what goes wrong. */
export async function startInstance(
  options: Parameters<typeof startTestApi>[0] = {},
  troubled: (url: string) => number | undefined = () => undefined,
): Promise<TestInstance> {
  const api = await startTestApi(options);
  const called = new Map<string, Set<string>>();
  const observed: typeof fetch = async (input, init) => {
    const tool = new Headers(init?.headers).get("libredi-mcp-tool");
    if (tool !== null) {
      const operation = operationOf(init?.method ?? "GET", new URL(String(input)).pathname);
      if (operation === undefined) throw new Error(`${tool} called ${String(input)}: no operation`);
      called.set(tool, (called.get(tool) ?? new Set()).add(operation));
      const status = troubled(new URL(String(input)).pathname);
      if (status !== undefined) return new Response("trouble", { status });
    }
    return fetch(input, init);
  };
  const server = createServer({ LIBREDI_API_URL: api.base }, observed);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  const clients: Client[] = [];
  return {
    api,
    called,
    async post(body) {
      return fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await api.token("viewer")}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body,
      });
    },
    async person() {
      const token = await api.token("admin", ["test", "production"]);
      return createApiClient({ baseUrl: api.base, token });
    },
    async connect(token) {
      const client = new Client({ name: "test", version: "1.0.0" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      return {
        client,
        async call(name, args = {}) {
          const outcome = await client.callTool({ name, arguments: args });
          const content = outcome.content as { type: string; text: string }[];
          return {
            text: content.map((part) => part.text).join("\n"),
            isError: outcome.isError === true,
          };
        },
      };
    },
    async close() {
      for (const client of clients) await client.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await api.close();
    },
  };
}

/** The JSON between the markers of untrusted content of an answer. */
export function dataOf(text: string): unknown {
  const inside = /<untrusted-content id="(\w+)">\n([\s\S]*)\n<\/untrusted-content id="\1">/.exec(
    text,
  );
  if (inside === null) throw new Error(`no untrusted content in: ${text}`);
  return JSON.parse(inside[2] as string);
}

/** A small mapping (contracts/mapping): an order number, with one fixture. All invented. */
export const MAPPING = {
  formatVersion: 1,
  name: "Sample Retail ORDERS to order",
  version: 1,
  flow: {
    direction: "inbound",
    message: { syntax: "edifact", type: "ORDERS", version: "D.96A" },
    canonical: { documentType: "order", schemaVersion: 1 },
  },
  fields: {
    documentNumber: {
      expression: "BGM.e2",
      confidence: "high",
      specRef: { source: "Sample Retail guide", location: "page 2, BGM" },
    },
  },
  fixtures: [{ name: "one", input: { BGM: { e2: "PO-1" } }, expected: { documentNumber: "PO-1" } }],
};

/** What an assistant drafts from the guide of an invented partner: its fixtures pass the gate. */
export const DRAFT = parse(
  readFileSync(
    new URL("../../../examples/onboarding/fictitious-grocer/draft/mapping.yaml", import.meta.url),
    "utf8",
  ),
) as { fields: Record<string, { expression?: string; confidence?: string }> };

/** An ERP file of one line per order. */
export const FORMAT = {
  formatVersion: 1,
  format: "csv",
  files: [
    {
      name: "orders.csv",
      records: [{ name: "order", columns: [{ name: "NO", field: "documentNumber" }] }],
    },
  ],
};

/** The first alert settings of an environment, which a person saves. */
export const ALERTS: Parameters<LibrediApi["saveAlertSettings"]>[0]["body"] = {
  failed: true,
  stuckAfterMinutes: null,
  acknowledgementWithinMinutes: null,
  consoleUrl: "https://libredi.example.com",
  channels: [],
};
