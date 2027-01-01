import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { LibrediApi } from "@libredi/api-client";
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import {
  restrictedTo,
  TOOL_EFFECTS,
  TOOL_OPERATIONS,
  type ToolName,
  UndeclaredOperation,
  WITHOUT_TOOL,
} from "./permissions.ts";
import { OPERATIONS, type Operation } from "./testing.ts";
import { result, say, Toolbox } from "./tool.ts";
import { createTools } from "./tools.ts";

/*
 * The permissions of the remote MCP server's tools (#149): each declares the API operations it
 * calls, and needs what they need; access.test.ts shows, against the real api, that each calls
 * those and no other. And every operation of the api has a tool, or the reason it has none.
 * LIBREDI_UPDATE_DOCS=1 rewrites the two tables of docs/permissions.md.
 */

const DOC = fileURLToPath(new URL("../../../docs/permissions.md", import.meta.url));
const ROLES = ["viewer", "operator", "admin"] as const;
const byId = new Map(OPERATIONS.map((operation) => [operation.operationId, operation]));
const TOOLS = Object.entries(TOOL_OPERATIONS) as [ToolName, readonly string[]][];

function roleOf(operations: readonly string[]): string {
  const rank = (role: string | undefined) => ROLES.indexOf(role as (typeof ROLES)[number]);
  const highest = (pick: (operation: Operation) => string | undefined) =>
    operations
      .map((id) => pick(byId.get(id) as Operation))
      .filter((role) => role !== undefined)
      .reduce<string | undefined>((a, b) => (rank(b) > rank(a) ? b : a), undefined);
  // A tool that calls nothing of the api answers any token.
  const least = operations.length === 0 ? "viewer" : "undeclared";
  return highest((operation) => operation["x-libredi-role"]) ?? least;
}

/** What the dry run of every tool that acts reads: said once, above the table. */
const DRY_RUN = ["getCurrentToken", "listEnvironments"];
const ofItsOwn = (tool: ToolName, operations: readonly string[]) =>
  TOOL_EFFECTS[tool] === undefined ? operations : operations.filter((id) => !DRY_RUN.includes(id));

const writes = (operations: readonly string[]) =>
  operations.some((id) => byId.get(id)?.method !== "GET");

/** The table of the tools, as docs/permissions.md has it. */
function mcpMatrix(): string {
  return [
    "| Tool | API operations | Role | Environments of the token | Writes |",
    "| --- | --- | --- | --- | --- |",
    ...TOOLS.map(([tool, operations]) => {
      const called = operations.map((id) => byId.get(id) as Operation);
      const has = (test: (operation: Operation) => boolean) => called.some(test);
      const also = has((operation) => operation["x-libredi-environments"] !== undefined);
      const environments = has((operation) => operation["x-libredi-environment-filter"] === true)
        ? "A filter of the entries the token may read"
        : has((operation) => operation.parameters?.some((p) => p.name === "environment") === true)
          ? `The one the call names${also ? ", and production too" : ""}`
          : tool.includes("message")
            ? "Those of the messages read"
            : "None";
      return `| \`${tool}\` | ${
        ofItsOwn(tool, operations)
          .map((id) => `\`${id}\``)
          .join(", ") || "None"
      } | ${roleOf(
        operations,
      )} | ${environments} | ${writes(operations) ? (TOOL_EFFECTS[tool] ?? "undeclared") : "No"} |`;
    }),
  ].join("\n");
}

/** The operations of the api with the tools that call each, or why none does. */
function coverage(): string {
  return [
    "| Operation | Tools | Why none |",
    "| --- | --- | --- |",
    ...OPERATIONS.map(({ operationId }) => {
      const tools = TOOLS.filter(([tool, operations]) =>
        ofItsOwn(tool, operations).includes(operationId),
      );
      const reason = WITHOUT_TOOL[operationId as keyof LibrediApi] ?? "-";
      const shown = tools.map(([tool]) => `\`${tool}\``).join(", ");
      return `| \`${operationId}\` | ${shown === "" ? "None" : shown} | ${reason} |`;
    }),
  ].join("\n");
}

describe("the api operations the MCP tools cover", () => {
  it.each(OPERATIONS)("$operationId has a tool, or the reason it has none", ({ operationId }) => {
    const tools = TOOLS.filter(([, operations]) => operations.includes(operationId));
    const reason = WITHOUT_TOOL[operationId as keyof LibrediApi];
    if (tools.length > 0) {
      expect(reason, "a tool calls it: take it out of WITHOUT_TOOL").toBeUndefined();
    } else {
      expect(
        reason,
        "add a tool for it (permissions.ts, tools/), or say in WITHOUT_TOOL why ADR 8 keeps it out",
      ).toMatch(/.{30,}/);
    }
  });

  it("gives a reason for operations of the contract only", () => {
    for (const id of Object.keys(WITHOUT_TOOL)) expect(byId.has(id), id).toBe(true);
  });

  it("keeps promotions, credentials and secrets out of every tool", () => {
    const called = new Set(TOOLS.flatMap(([, operations]) => operations));
    for (const id of ["promoteFlow", "createToken", "rotateToken", "setEndpointSecret"]) {
      expect(called.has(id), id).toBe(false);
    }
  });
});

describe("the permissions of the remote MCP tools (#149)", () => {
  it("says what each tool that writes leaves behind", () => {
    const writing = TOOLS.filter(([, operations]) => writes(operations)).map(([tool]) => tool);
    expect(writing.sort()).toEqual(Object.keys(TOOL_EFFECTS).sort());
  });

  it.each(TOOLS)(
    "%s declares operations of the contract, once, each with a role",
    (_, declared) => {
      expect(new Set(declared).size).toBe(declared.length);
      for (const id of declared) {
        expect(byId.get(id)?.["x-libredi-role"], id).toMatch(/^(viewer|operator|admin)$/);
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
    // Nor a name every object has.
    expect(() => restrictedTo(api, "constructor")).toThrow(/declares no API operation/);
    // Over a client shaped as the real one (its operations are its own properties), the keys and
    // descriptors of the tool's client hold the declared operations only.
    const operation = async () => ({ items: [] });
    const client = {
      listFlows: operation,
      listMessages: operation,
      revokeToken: operation,
    } as unknown as LibrediApi;
    const restricted = restrictedTo(client, "list_flows");
    expect(Object.keys(restricted)).toEqual(["listFlows"]);
    expect(Object.getOwnPropertyDescriptor(restricted, "revokeToken")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptors(restricted)).not.toHaveProperty("revokeToken");
    expect("revokeToken" in restricted).toBe(false);
    expect(() => restricted.revokeToken).toThrow(UndeclaredOperation);
    // The tools of the server are built with it (access.test.ts calls each): registering them
    // asks for no client, and throws for a tool that declares nothing.
    const asked: string[] = [];
    createTools((tool) => {
      asked.push(tool);
      return api;
    });
    expect(asked).toEqual([]);
    const undeclared = new Toolbox();
    undeclared.read({
      name: "write_everything" as never,
      title: "Undeclared",
      description: "A tool that is not in permissions.ts.",
      input: {},
      run: async () => result(say`done`),
    });
    const server = new McpServer({ name: "test", version: "0.0.0" });
    expect(() => undeclared.serve(server, () => api)).toThrow(/declares no API operation/);
  });

  it.each([
    ["mcp-matrix", mcpMatrix],
    ["mcp-coverage", coverage],
  ])("is the table %s of docs/permissions.md", (name, table) => {
    const start = `<!-- ${name}: written by services/mcp/src/permissions.test.ts -->`;
    const page = readFileSync(DOC, "utf8");
    const from = page.indexOf(start);
    const to = page.indexOf(`<!-- ${name} end -->`);
    expect(from, start).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const written = `${page.slice(0, from + start.length)}\n\n${table()}\n\n${page.slice(to)}`;
    if (process.env["LIBREDI_UPDATE_DOCS"] === "1") writeFileSync(DOC, written);
    expect(
      readFileSync(DOC, "utf8"),
      "docs/permissions.md is out of date: LIBREDI_UPDATE_DOCS=1 pnpm --filter @libredi/mcp exec vitest run src/permissions.test.ts",
    ).toBe(written);
  });
});

describe("what the api lets an assistant change (x-libredi-assistant)", () => {
  it("is what the tools do, and nothing else", () => {
    const paths = openapi.paths as unknown as Record<string, Record<string, unknown>>;
    const flagged = Object.values(paths).flatMap((item) =>
      Object.values(item).flatMap((operation) => {
        const { operationId, "x-libredi-assistant": may } = (operation ?? {}) as {
          operationId?: string;
          "x-libredi-assistant"?: boolean;
        };
        return may === true && operationId !== undefined ? [operationId] : [];
      }),
    );
    const writes = new Set(
      Object.values(paths).flatMap((item) =>
        Object.entries(item).flatMap(([method, operation]) =>
          ["post", "put", "patch", "delete"].includes(method)
            ? [(operation as { operationId: string }).operationId]
            : [],
        ),
      ),
    );
    const used = new Set<string>(Object.values(TOOL_OPERATIONS).flat());
    // One message is replayed by the tool that replays several.
    used.add("replayMessage");
    expect(flagged.sort()).toEqual([...used].filter((operation) => writes.has(operation)).sort());
  });
});
