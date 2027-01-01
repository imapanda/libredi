import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openapi } from "@libredi/contracts/openapi";
import { describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";

/*
 * The permission matrix of the api (#149): what each operation of the contract needs, the role of
 * the token and the environments it acts on, written into docs/permissions.md from the contract.
 * The routes are checked against the contract by contract.test.ts (the role of each route, and
 * every route an operation); the environments, by the matrix of 403s there. Here: every operation
 * says how environments apply to it, and the page says what the contract says.
 * LIBREDI_UPDATE_DOCS=1 rewrites the page's table.
 */

const DOC = fileURLToPath(new URL("../../../docs/permissions.md", import.meta.url));
const API_START = "<!-- api-matrix: written by services/api/src/permissions.test.ts -->";
const API_END = "<!-- api-matrix end -->";

const METHODS = ["get", "post", "put", "patch", "delete"] as const;

interface Parameter {
  readonly name: string;
  readonly in: string;
}

interface Operation {
  readonly operationId: string;
  readonly security?: readonly unknown[];
  readonly parameters?: readonly Parameter[];
  readonly "x-libredi-role"?: string;
  readonly "x-libredi-role-in-production"?: string;
  /** The same rule for a file sent as a partner, without an endpoint (#480). */
  readonly "x-libredi-production-role"?: string;
  readonly "x-libredi-environments"?: readonly string[];
  readonly "x-libredi-environment-filter"?: boolean;
  readonly "x-libredi-environment-scope"?: string;
  readonly "x-libredi-assistant"?: boolean;
}

interface Row {
  readonly method: string;
  readonly path: string;
  readonly operation: Operation;
}

const contract = openapi as unknown as {
  paths: Record<string, Partial<Record<(typeof METHODS)[number], Operation>>>;
};

const ROWS: readonly Row[] = Object.entries(contract.paths).flatMap(([path, item]) =>
  METHODS.flatMap((method) => {
    const operation = item[method];
    return operation === undefined ? [] : [{ method: method.toUpperCase(), path, operation }];
  }),
);

const isPublic = (operation: Operation) => operation.security?.length === 0;

/** How the environments of the token apply to an operation, in words; undefined when undeclared. */
function environments(operation: Operation): string | undefined {
  if (isPublic(operation)) return "None: no token";
  const parameter = operation.parameters?.find((p) => p.name === "environment");
  const also = operation["x-libredi-environments"] ?? [];
  const besides = also.length === 0 ? "" : `, and ${also.join(" and ")} too`;
  if (parameter?.in === "path") return `The one of the path${besides}`;
  if (parameter?.in === "query") {
    if (operation["x-libredi-environment-filter"] === true) {
      return (
        operation["x-libredi-environment-scope"]?.replace(/\.$/, "") ??
        "A filter: the entries of the token's environments only"
      );
    }
    return `The one of the query${besides}`;
  }
  return operation["x-libredi-environment-scope"]?.replace(/\.$/, "");
}

function role(operation: Operation): string {
  if (isPublic(operation)) return "None";
  const base = operation["x-libredi-role"] ?? "undeclared";
  const production = operation["x-libredi-role-in-production"];
  if (production !== undefined) return `${base}; ${production} in production`;
  // For a file sent as a partner, without an endpoint (#480).
  const asPartner = operation["x-libredi-production-role"];
  return asPartner === undefined ? base : `${base}; ${asPartner} in production as a partner`;
}

/** Whether a token made for an assistant may call it (ADR 8): what it changes, in test only. */
function assistant(method: string, operation: Operation): string {
  if (isPublic(operation) || method === "GET") return "Yes";
  if (operation["x-libredi-assistant"] !== true) return "No";
  // The check of a promotion, which changes nothing and reads production too.
  if (operation["x-libredi-environments"] !== undefined) return "Yes";
  // What names no environment is a mapping: a draft, which production does not run.
  const named = operation.parameters?.some((parameter) => parameter.name === "environment");
  return named === true ? "In test" : "Drafts";
}

/** The table of the api's operations, as docs/permissions.md has it. */
function apiMatrix(): string {
  const cell = (text: string) => text.replaceAll("|", "\\|");
  return [
    "| Operation | Method and path | Role | Environments of the token | An assistant |",
    "| --- | --- | --- | --- | --- |",
    ...ROWS.map(
      ({ method, path, operation }) =>
        `| \`${operation.operationId}\` | \`${method} ${path}\` | ${role(operation)} | ${cell(
          environments(operation) ?? "undeclared",
        )} | ${assistant(method, operation)} |`,
    ),
  ].join("\n");
}

/** Replaces what lies between two markers of a page. */
function between(page: string, start: string, end: string, content: string): string {
  const from = page.indexOf(start);
  const to = page.indexOf(end);
  if (from === -1 || to < from) throw new Error(`the page has no ${start} ... ${end}`);
  return `${page.slice(0, from + start.length)}\n\n${content}\n\n${page.slice(to)}`;
}

describe("the permission matrix of the api (#149)", () => {
  it.each(ROWS.filter(({ operation }) => !isPublic(operation)))(
    "$method $path declares its role and how environments apply to it",
    ({ operation }) => {
      expect(operation["x-libredi-role"], "x-libredi-role").toMatch(/^(viewer|operator|admin)$/);
      expect(
        environments(operation),
        "an environment in the path or the query, or x-libredi-environment-scope",
      ).toBeDefined();
      const production =
        operation["x-libredi-role-in-production"] ?? operation["x-libredi-production-role"];
      if (production !== undefined) expect(production).toMatch(/^(operator|admin)$/);
    },
  );

  it("cannot get a route that declares no role, or a role that does not exist", async () => {
    for (const config of [{}, { access: "root" }]) {
      const app = buildApp({
        v1Routes: (scope) => {
          // As a route written without its role would be: the types do not let it, the api must not.
          scope.get("/test/undeclared", { config: config as never }, () => ({ ok: true }));
        },
      });
      await expect(app.ready(), JSON.stringify(config)).rejects.toThrow(
        /config\.access must be one of viewer, operator, admin/,
      );
    }
  });

  it("is the table of docs/permissions.md", () => {
    const page = readFileSync(DOC, "utf8");
    const written = between(page, API_START, API_END, apiMatrix());
    if (process.env["LIBREDI_UPDATE_DOCS"] === "1") writeFileSync(DOC, written);
    expect(
      readFileSync(DOC, "utf8"),
      "docs/permissions.md is out of date: LIBREDI_UPDATE_DOCS=1 pnpm --filter @libredi/api exec vitest run src/permissions.test.ts",
    ).toBe(written);
  });
});
