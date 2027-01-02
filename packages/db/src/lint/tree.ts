import type { Node, RangeVar, TypeName } from "libpg-query";
import { parseSync } from "libpg-query";

/* Reading the trees of libpg-query: the names, options and roles that a statement holds. */

export const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Whether a function runs with the rights of its owner. */
export const isDefiner = (options: readonly Node[] | undefined): boolean =>
  (options ?? []).some((option) => {
    if (!("DefElem" in option) || option.DefElem.defname !== "security") return false;
    const { arg } = option.DefElem;
    return arg !== undefined && "Boolean" in arg && arg.Boolean.boolval === true;
  });

/** The search_path a function sets, as its schemas; [] when it takes one it does not say. */
export function searchPath(options: readonly Node[] | undefined): string[] | undefined {
  for (const option of options ?? []) {
    if (!("DefElem" in option) || option.DefElem.defname !== "set") continue;
    const set = option.DefElem.arg;
    if (set === undefined || !("VariableSetStmt" in set)) continue;
    const { kind, name, args } = set.VariableSetStmt;
    if (kind === "VAR_RESET_ALL") return [];
    if (name !== "search_path") continue;
    return (args ?? []).map((arg) =>
      "A_Const" in arg ? ((arg.A_Const as { sval?: { sval?: string } }).sval?.sval ?? "") : "",
    );
  }
  return undefined;
}

/**
 * Whether the names of a function are its own: no schema its caller can write in, and the caller's
 * temporary objects last (PostgreSQL looks there first when pg_temp is not named).
 */
export const isFixed = (path: readonly string[]): boolean =>
  path.at(-1) === "pg_temp" &&
  path.slice(0, -1).every((schema) => /^(pg_catalog|api|worker|connectors|pgmq)$/.test(schema));

export function roles(grantees: readonly Node[] | undefined): string[] {
  return (grantees ?? []).flatMap((grantee) => {
    if (!("RoleSpec" in grantee)) return [];
    const { roletype, rolename } = grantee.RoleSpec;
    return [roletype === "ROLESPEC_PUBLIC" ? "PUBLIC" : (rolename ?? roletype ?? "")];
  });
}

export const tableName = (range: RangeVar | undefined): string =>
  [range?.schemaname, range?.relname].filter((part) => part !== undefined).join(".");

/** What a statement names: a table, a function (without its arguments), a schema. */
export function nameOf(object: Node): string {
  if ("RangeVar" in object) return tableName(object.RangeVar);
  if ("ObjectWithArgs" in object) return (object.ObjectWithArgs.objname ?? []).map(text).join(".");
  if ("List" in object) return (object.List.items ?? []).map(text).join(".");
  if ("TypeName" in object) return (object.TypeName.names ?? []).map(text).join(".");
  return text(object);
}

/** The same, a function with its arguments when it gives them: two may have one name. */
export function signature(object: Node): string {
  const name = nameOf(object);
  if (!("ObjectWithArgs" in object) || object.ObjectWithArgs.args_unspecified === true) return name;
  const inputs = (object.ObjectWithArgs.objargs ?? []).map((node) =>
    "TypeName" in node ? typeName(node.TypeName) : "",
  );
  return `${name}(${inputs.join()})`;
}

/** A type without its schema: the parser writes `bigint` and `int8` alike, as pg_catalog.int8. */
export const typeName = (type: TypeName | undefined): string =>
  `${(type?.names ?? []).map(text).at(-1) ?? ""}${type?.arrayBounds === undefined ? "" : "[]"}`;

export const text = (node: Node): string => {
  if ("String" in node) return node.String.sval ?? "";
  if ("AccessPriv" in node) return node.AccessPriv.priv_name ?? "";
  return "";
};

/** The string a plpgsql expression is, when it is one string and nothing else. */
export function literal(expression: unknown): string | undefined {
  const query = (expression as { PLpgSQL_expr?: { query?: string } })?.PLpgSQL_expr?.query ?? "";
  let select: Node | undefined;
  try {
    select = parseSync(`SELECT ${query}`).stmts?.[0]?.stmt;
  } catch {
    return undefined;
  }
  if (select === undefined || !("SelectStmt" in select)) return undefined;
  const target = select.SelectStmt.targetList?.[0];
  if (target === undefined || !("ResTarget" in target)) return undefined;
  const value = target.ResTarget.val;
  if (value === undefined || !("A_Const" in value)) return undefined;
  return (value.A_Const as { sval?: { sval?: string } }).sval?.sval;
}

/** Calls `visit` with every named value of a tree, from the outside in. */
export function walk(value: unknown, visit: (key: string, value: unknown) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit);
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      visit(key, child);
      walk(child, visit);
    }
  }
}
