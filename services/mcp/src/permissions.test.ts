import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openapi } from "@libredi/contracts/openapi";
import { describe, expect, it } from "vitest";
import { TOOL_OPERATIONS } from "./permissions.ts";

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

/** The tools registered in tools.ts, and the API operations each one's code calls. */
function registered(): Map<string, Set<string>> {
  const tools = new Map<string, Set<string>>();
  const blocks = SOURCE.split("server.registerTool(").slice(1);
  for (const block of blocks) {
    const name = /^\s*"([a-z_]+)"/.exec(block)?.[1];
    if (name === undefined) throw new Error("a tool whose name is not a string literal");
    tools.set(name, new Set([...block.matchAll(/\bapi\.([a-zA-Z]+)\(/g)].map((m) => m[1] ?? "")));
  }
  return tools;
}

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

  it.each(Object.entries(TOOL_OPERATIONS))(
    "%s calls the API operations it declares, which the contract has with a role",
    (tool, declared) => {
      expect([...(registered().get(tool) ?? [])].sort()).toEqual([...new Set(declared)].sort());
      for (const id of declared) {
        expect(byId.get(id)?.["x-libredi-role"], id).toMatch(/^(viewer|operator)$/);
      }
    },
  );

  it("is the table of docs/permissions.md", () => {
    const page = readFileSync(DOC, "utf8");
    const from = page.indexOf(START);
    const to = page.indexOf(END);
    expect(from, START).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const written = `${page.slice(0, from + START.length)}\n\n${mcpMatrix()}\n\n${page.slice(to)}`;
    if (process.env["LIBREDI_UPDATE_DOCS"] === "1") writeFileSync(DOC, written);
    expect(readFileSync(DOC, "utf8")).toBe(written);
  });
});
