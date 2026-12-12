import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { LibrediApi } from "@libredi/api-client";
import { openapi } from "@libredi/contracts/openapi";
import { describe, expect, it } from "vitest";
import { restrictedTo, TOOL_OPERATIONS, UndeclaredOperation } from "./permissions.ts";
import { createReadTools } from "./tools.ts";

/*
 * The permissions of the remote MCP server's tools (#149): each declares the API operations it
 * calls, and needs what they need. LIBREDI_UPDATE_DOCS=1 rewrites the table of
 * docs/permissions.md.
 */

const DOC = fileURLToPath(new URL("../../../docs/permissions.md", import.meta.url));
const SOURCE = readFileSync(fileURLToPath(new URL("./tools.ts", import.meta.url)), "utf8");
const START = "<!-- mcp-matrix: written by services/mcp/src/permissions.test.ts -->";
const END = "<!-- mcp-matrix end -->";
const ROLES = ["viewer", "operator", "admin"] as const;

interface Operation {
  readonly operationId: string;
  readonly parameters?: readonly { name: string; in: string }[];
  readonly "x-libredi-role"?: (typeof ROLES)[number];
  readonly "x-libredi-role-in-production"?: (typeof ROLES)[number];
}

const byId = new Map<string, Operation & { method: string }>(
  Object.values(
    (openapi as unknown as { paths: Record<string, Record<string, Operation>> }).paths,
  ).flatMap((item) =>
    Object.entries(item)
      .filter(([, operation]) => typeof operation?.operationId === "string")
      .map(([method, operation]) => [operation.operationId, { ...operation, method }] as const),
  ),
);

/** The code of tools.ts without its comments, which may name the api freely. */
const CODE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

/**
 * The tools registered in tools.ts, and the API operations each one's handler calls: the code from
 * its `guarded("<tool>")(` to the next one, or to the end of createReadTools.
 */
function registered(): Map<string, Set<string>> {
  const registeredNames = [...CODE.matchAll(/server\.registerTool\(\s*"([a-z_]+)"/g)].map(
    (m) => m[1],
  );
  const end = CODE.indexOf("\n  return server;");
  const starts = [...CODE.matchAll(/guarded\("([a-z_]+)"\)\(/g)];
  const tools = new Map<string, Set<string>>();
  starts.forEach((match, i) => {
    const handler = CODE.slice(match.index, starts[i + 1]?.index ?? end);
    const calls = [...handler.matchAll(/\bapi\.([a-zA-Z]+)\(/g)].map((m) => m[1] ?? "");
    tools.set(match[1] ?? "", new Set(calls));
  });
  expect(starts.map((m) => m[1]).sort(), "each tool runs through guarded()").toEqual(
    registeredNames.sort(),
  );
  return tools;
}

/**
 * Where tools.ts may name `api` without calling an operation: the plumbing of guarded() and the
 * parameter of each handler. Any other use (an alias, `api["x"]`, a helper given the client)
 * could call an operation this test does not see, so it fails, saying what to do.
 */
const PLUMBING = [
  /^api: LibrediApi\)/,
  /^api = restrictedTo\(apiFor\(tool\), tool\)/,
  /^api\);/,
  /^api\) =>/,
  /^api\.[a-zA-Z]+\(/,
];

function roleOf(operations: readonly string[]): string {
  const rank = (role: string | undefined) => ROLES.indexOf(role as (typeof ROLES)[number]);
  const highest = (pick: (operation: Operation) => string | undefined) =>
    operations
      .map((id) => pick(byId.get(id) as Operation))
      .filter((role) => role !== undefined)
      .reduce<string | undefined>((a, b) => (rank(b) > rank(a) ? b : a), undefined);
  const base = highest((operation) => operation["x-libredi-role"]) ?? "undeclared";
  const production = highest(
    (operation) => operation["x-libredi-role-in-production"] ?? operation["x-libredi-role"],
  );
  return production === undefined || production === base
    ? base
    : `${base}; ${production} in production`;
}

/** The table of the tools, as docs/permissions.md has it. */
function mcpMatrix(): string {
  return [
    "| Tool | API operations | Role | Environments of the token | Writes |",
    "| --- | --- | --- | --- | --- |",
    ...Object.entries(TOOL_OPERATIONS).map(([tool, operations]) => {
      const named = operations.some((id) =>
        byId.get(id)?.parameters?.some((p) => p.name === "environment"),
      );
      const writes = operations.some((id) => byId.get(id)?.method !== "get");
      return `| \`${tool}\` | ${operations.map((id) => `\`${id}\``).join(", ")} | ${roleOf(
        operations,
      )} | ${named ? "The one the call names" : "Those of the messages read"} | ${
        writes ? "Nothing kept: a try in a test environment" : "No"
      } |`;
    }),
  ].join("\n");
}

describe("the permissions of the remote MCP tools (#149)", () => {
  it("declares every tool registered, and no other", () => {
    expect([...registered().keys()].sort()).toEqual(Object.keys(TOOL_OPERATIONS).sort());
  });

  it("sees every call of the API: tools.ts uses the client only as api.<operation>(...)", () => {
    const uses = [...CODE.matchAll(/(?<![-@/])\bapi\b(?!-)/g)].map((m) =>
      CODE.slice(m.index, m.index + 40),
    );
    const odd = uses.filter((use) => !PLUMBING.some((form) => form.test(use)));
    expect(
      odd,
      "call the API as api.<operation>(...) inside the tool's guarded handler, and declare it in permissions.ts",
    ).toEqual([]);
    const calls = CODE.match(/\bapi\.[a-zA-Z]+\(/g)?.length ?? 0;
    const inHandlers = [...registered().values()].reduce((n, set) => n + set.size, 0);
    expect(calls, "an API call outside a tool's handler").toBeGreaterThanOrEqual(inHandlers);
    const outside = CODE.slice(0, CODE.indexOf('guarded("')).match(/\bapi\.[a-zA-Z]+\(/g) ?? [];
    expect(outside, "an API call outside a tool's handler").toEqual([]);
  });

  it.each(Object.entries(TOOL_OPERATIONS))(
    "%s calls the API operations it declares, which the contract has with a role",
    (tool, declared) => {
      expect([...(registered().get(tool) ?? [])].sort()).toEqual([...new Set(declared)].sort());
      for (const id of declared) {
        expect(byId.get(id)?.["x-libredi-role"], id).toMatch(/^(viewer|operator)$/);
      }
    },
  );

  it("gives each tool a client with its declared operations only, whatever the code does", async () => {
    const called: string[] = [];
    const api = new Proxy({} as LibrediApi, {
      get: (_target, property) => async () => {
        called.push(String(property));
        return { items: [] };
      },
    });
    const flows = restrictedTo(api, "list_flows");
    await flows.listFlows({ params: { environment: "test" } });
    expect(called).toEqual(["listFlows"]);
    expect(() => flows.listMessages).toThrow(UndeclaredOperation);
    // An alias or a destructuring goes through the same check.
    expect(() => {
      const { getMessage } = flows;
      return getMessage;
    }).toThrow(/does not declare/);
    expect(() => restrictedTo(api, "write_everything")).toThrow(/declares no API operation/);
    // The server's tools are built with it: every tool name it registers is declared.
    const asked: string[] = [];
    createReadTools((tool) => {
      asked.push(tool);
      return api;
    });
    expect(asked.sort()).toEqual(Object.keys(TOOL_OPERATIONS).sort());
  });

  it("is the table of docs/permissions.md", () => {
    const page = readFileSync(DOC, "utf8");
    const from = page.indexOf(START);
    const to = page.indexOf(END);
    expect(from, START).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const written = `${page.slice(0, from + START.length)}\n\n${mcpMatrix()}\n\n${page.slice(to)}`;
    if (process.env["LIBREDI_UPDATE_DOCS"] === "1") writeFileSync(DOC, written);
    expect(
      readFileSync(DOC, "utf8"),
      "docs/permissions.md is out of date: LIBREDI_UPDATE_DOCS=1 pnpm --filter @libredi/mcp exec vitest run src/permissions.test.ts",
    ).toBe(written);
  });
});
