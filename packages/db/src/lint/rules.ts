import type { Node, RangeVar, ScanToken, TypeName, VariableSetStmt } from "libpg-query";
import { hasSqlDetails, loadModule, parsePlPgSQLSync, parseSync, scanSync } from "libpg-query";
import type { Migration } from "../migrate.ts";
import { COST_FORM, measuredCosts } from "../migration-cost.ts";
import { ALLOWED, type Allowance } from "./allowed.ts";
import { BOUNDED_TABLES, FIRST_RELEASE, LEAST_PRIVILEGE } from "./tables.ts";

/*
 * The linter of the migrations: what hurts an installation that has data, found in a pull request
 * rather than during an upgrade. It reads the SQL with PostgreSQL's own parser (libpg-query, the
 * grammar of PostgreSQL 18 compiled to WebAssembly), so it never mistakes a comment or a string
 * for a statement.
 *
 * The rules are few, and each says something that is true of the statement. Whether it matters is
 * the author's answer, written above the statement and reviewed with it:
 *
 *   -- lint: allow large-index: 6 s on 2,000,000 rows of api.messages, the services stopped
 *   CREATE INDEX messages_by_name ON api.messages (file_name);
 *
 * What the linter cannot read (SQL built at run time, the body of a function a migration calls) is
 * a finding of its own, and observe.test.ts watches what each migration does on PostgreSQL: a
 * large table read or rewritten behind the linter's back fails there.
 */

/** The longest a migration may wait for a lock: everything that uses the table waits behind it. */
export const LONGEST_LOCK_TIMEOUT_MS = 10_000;

/** What each rule refuses, and what to do instead. */
export const RULES = {
  "large-index":
    "reads the whole table while every write of it waits: say how long it takes on 2,000,000 messages, with the services stopped",
  "table-rewrite":
    "writes the whole table again while every query of it waits: add a nullable column, or one with a constant default, and fill it in batches from the worker",
  "one-step-constraint":
    "reads the whole table while every query of it waits: add the constraint NOT VALID, then VALIDATE CONSTRAINT in a later migration, which lets reads and writes go on",
  "large-data-change":
    "reads or changes the rows of a large table in the migration's transaction: let the worker do it in batches",
  "lock-timeout": `waits for a lock longer than ${LONGEST_LOCK_TIMEOUT_MS / 1000} s, and every query of the table waits behind it: the runner already sets a shorter limit for each migration`,
  "outside-transaction":
    "cannot run in the transaction of the migration, or ends it: the migration could then be half applied",
  "definer-search-path":
    "runs with its owner's rights on names its caller can choose: SET search_path = pg_catalog, pg_temp, with pg_temp last",
  "excess-grant":
    "gives more than a service's own work takes (0032_least_privilege.sql): a service uses the tables of its own schema, and the functions and queues made for it",
  "contract-step":
    "takes away what the previous release may still use: stop using it in one release, take it away in the next (docs/upgrades.md)",
  "unchecked-sql": "runs SQL that the linter cannot read: say what it does",
  syntax: "is what PostgreSQL 18 answers to it",
  allowance: `allows nothing in the statement below it: write \`-- lint: allow <rule>: <reason>\` for a rule that finds something there and, when it is about a large table, give the time it takes, "${COST_FORM}"`,
} as const;

export type Rule = keyof typeof RULES;

export interface Finding {
  readonly version: number;
  readonly migration: string;
  readonly line: number;
  readonly rule: Rule;
  /** What it is about: a table, an index, a function. */
  readonly object: string;
  /** The large table the statement reads or writes whole, when it does: the reason times it. */
  readonly table?: string;
  /** Why the author, or allowed.ts, says it is safe. Absent: the migration is refused. */
  readonly allowed?: string;
}

/** A finding in one line, as a compiler writes its errors. */
export function describeFinding(finding: Finding): string {
  const file = `${String(finding.version).padStart(4, "0")}_${finding.migration}.sql`;
  return `${file}:${finding.line} ${finding.rule}: ${finding.object} ${RULES[finding.rule]}`;
}

/** The roles of the services, and the schema each owns the use of. */
const SERVICES: ReadonlyMap<string, string> = new Map([
  ["libredi_api", "api"],
  ["libredi_worker", "worker"],
  ["libredi_connectors", "connectors"],
]);

/** The functions of api that only other functions call, as their owner (0032). */
const INNER_FUNCTIONS = new Set([
  "api.record_transition",
  "api.allocate_reference",
  "api.record_output",
  "api.record_delivery",
  "api.move_and_enqueue",
  "api.grant_queue",
  "api.grant_send",
]);

/** The functions of api made for the worker, which no other service calls (0032). */
const isForTheWorker = (name: string): boolean =>
  name.startsWith("api.worker_") ||
  name === "api.try_transition" ||
  name === "api.allocate_flow_reference";

/** Functions a migration calls whose effect is known: they make a queue, or open one to a role. */
const KNOWN_CALLS: ReadonlySet<string> = new Set([
  "pgmq.create",
  "pgmq.enable_notify_insert",
  "api.grant_queue",
  "api.grant_send",
]);

/** Functions that give every row of a statement the same value: a default that rewrites nothing. */
const SAME_FOR_EVERY_ROW: ReadonlySet<string> = new Set([
  "now",
  "transaction_timestamp",
  "statement_timestamp",
  "current_setting",
  "make_interval",
  "jsonb_build_object",
  "jsonb_build_array",
  "lower",
  "upper",
]);

/** Statements that neither hold a large table for long nor take anything away. */
const HARMLESS: ReadonlySet<string> = new Set([
  "CommentStmt",
  "CompositeTypeStmt",
  "CreateDomainStmt",
  "CreateEnumStmt",
  "CreateSeqStmt",
  "CreateStatsStmt",
  "ViewStmt",
]);

/** Changes of a table that touch its definition only, and are done in an instant. */
const HARMLESS_CHANGES: ReadonlySet<string> = new Set([
  "AT_AddColumn",
  "AT_AddConstraint",
  "AT_AddIdentity",
  "AT_AlterConstraint",
  "AT_ChangeOwner",
  "AT_ColumnDefault",
  "AT_DisableTrig",
  "AT_DropColumn",
  "AT_DropConstraint",
  "AT_DropExpression",
  "AT_DropIdentity",
  "AT_DropNotNull",
  "AT_EnableAlwaysTrig",
  "AT_EnableTrig",
  "AT_ResetOptions",
  "AT_ResetRelOptions",
  "AT_SetCompression",
  "AT_SetIdentity",
  "AT_SetNotNull",
  "AT_SetOptions",
  "AT_SetRelOptions",
  "AT_SetStatistics",
  "AT_SetStorage",
]);

/** ShareLock in lockdefs.h: this mode of LOCK TABLE and the stronger ones stop the writes. */
const SHARE_LOCK = 5;

const DROPPED_WITH_DATA_OR_USE: ReadonlySet<string> = new Set([
  "OBJECT_TABLE",
  "OBJECT_VIEW",
  "OBJECT_MATVIEW",
  "OBJECT_FUNCTION",
  "OBJECT_PROCEDURE",
  "OBJECT_ROUTINE",
  "OBJECT_SCHEMA",
  "OBJECT_SEQUENCE",
  "OBJECT_TYPE",
  "OBJECT_DOMAIN",
  "OBJECT_EXTENSION",
]);

const RENAMED_IN_USE: ReadonlySet<string> = new Set([...DROPPED_WITH_DATA_OR_USE, "OBJECT_COLUMN"]);

/** What `REVOKE` and `GRANT` name when they list privileges that no service needs on a table. */
const OWNER_PRIVILEGES = new Set(["truncate", "references", "trigger", "maintain"]);

interface Comment {
  readonly line: number;
  readonly end: number;
  readonly rule: string;
  readonly reason: string;
}

/**
 * The findings of a folder of migrations, those allowed included (`allowed` says why). Migrations
 * are read in their order: what one makes, a later one finds.
 */
export async function lintMigrations(
  migrations: readonly Migration[],
  allowed: readonly Allowance[] = ALLOWED,
): Promise<Finding[]> {
  await loadModule();
  const known: Known = { tables: new Set(), functions: new Set() };
  const findings = migrations.flatMap((migration) => lintMigration(migration, known));
  const used = new Set<Allowance>();
  const judged = findings.map((finding) => {
    if (finding.allowed !== undefined) return finding;
    const allowance = allowed.find(
      (a) =>
        a.version === finding.version &&
        a.rule === finding.rule &&
        a.object === finding.object &&
        explains(finding, a.reason),
    );
    if (allowance === undefined) return finding;
    used.add(allowance);
    return { ...finding, allowed: allowance.reason };
  });
  for (const allowance of allowed) {
    const migration = migrations.find((m) => m.version === allowance.version);
    if (used.has(allowance) || migration === undefined) continue;
    judged.push({
      version: allowance.version,
      migration: migration.name,
      line: 1,
      rule: "allowance",
      object: `${allowance.rule} on ${allowance.object}, in allowed.ts,`,
    });
  }
  return judged;
}

/** What the migrations read so far have made: tables by name, functions with their arguments. */
interface Known {
  readonly tables: Set<string>;
  readonly functions: Set<string>;
}

function lintMigration(migration: Migration, known: Known): Finding[] {
  const bytes = Buffer.from(migration.sql);
  const lineAt = (offset: number) => bytes.subarray(0, offset).toString().split("\n").length;
  const findings: Finding[] = [];
  const add = (line: number, found: Found, allowed?: string) =>
    findings.push({
      version: migration.version,
      migration: migration.name,
      line,
      ...found,
      ...(allowed === undefined ? {} : { allowed }),
    });

  let statements: { node: Node; start: number; end: number }[];
  let comments: Comment[];
  try {
    const { tokens } = scanSync(migration.sql);
    comments = allowances(tokens, lineAt);
    const lastWord = tokens.findLast((token) => token.tokenName !== "SQL_COMMENT")?.end ?? 0;
    statements = (parseSync(migration.sql).stmts ?? []).flatMap((raw) => {
      const start = raw.stmt_location ?? 0;
      // The last statement has no length when nothing ends it.
      const end = raw.stmt_len === undefined ? lastWord : start + raw.stmt_len;
      return raw.stmt === undefined ? [] : [{ node: raw.stmt, start, end }];
    });
  } catch (error) {
    // The position of an error is in characters, from 1; those of the tree are in bytes.
    const position = hasSqlDetails(error) ? (error.sqlDetails?.cursorPosition ?? 1) : 1;
    const before = [...migration.sql].slice(0, position - 1);
    const line = before.filter((character) => character === "\n").length + 1;
    add(line, { rule: "syntax", object: message(error) });
    return findings;
  }

  const scope = new Scope(migration.version, known);
  // What the file revokes counts for the whole file: a function is made, then closed to everyone.
  for (const { node } of statements) scope.readAhead(node);
  for (const { node, start, end } of statements) {
    const before = comments.filter((comment) => comment.end <= end);
    comments.splice(0, before.length);
    const unused = new Set(before);
    const source = bytes.subarray(start, end).toString();
    for (const found of scope.lint(node, source)) {
      const allowance = before.find(
        (comment) => comment.rule === found.rule && explains(found, comment.reason),
      );
      if (allowance !== undefined) unused.delete(allowance);
      add(lineAt(start), found, allowance?.reason);
    }
    for (const comment of unused) add(comment.line, misplaced(comment));
  }
  for (const comment of comments) add(comment.line, misplaced(comment));
  return findings;
}

/** Whether a reason says enough: how long, when it is about going through a large table. */
const explains = (found: Found, reason: string): boolean =>
  found.table === undefined || measuredCosts(reason).some((cost) => cost.table === found.table);

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const misplaced = (comment: Comment): Found => ({
  rule: "allowance",
  object: comment.rule === "" ? "`-- lint:`" : `\`lint: allow ${comment.rule}\``,
});

/**
 * The comments that speak to the linter: `-- lint: allow <rule>: <reason>`, the reason going on in
 * the comment lines below it. A `-- lint:` that says anything else is kept without a rule, so that
 * a typing error is a finding and not an allowance that silently does nothing.
 */
function allowances(tokens: readonly ScanToken[], lineAt: (offset: number) => number): Comment[] {
  const found: { line: number; end: number; rule: string; reason: string }[] = [];
  let open = false;
  let lastLine = -1;
  for (const token of tokens) {
    if (token.tokenName !== "SQL_COMMENT") {
      open = false;
      continue;
    }
    const line = lineAt(token.start);
    const text = token.text.replace(/^--\s*/, "").trim();
    const last = found.at(-1);
    if (/^lint(:|\s+allow\b)/i.test(text)) {
      const match = /^lint: allow ([a-z-]+): (.+)$/.exec(text);
      const rule = match?.[1] ?? "";
      const known = Object.hasOwn(RULES, rule) && rule !== "syntax" && rule !== "allowance";
      found.push({
        line,
        end: token.end,
        rule: known ? rule : "",
        reason: known ? (match?.[2] ?? "") : "",
      });
      open = true;
    } else if (open && last !== undefined && line === lastLine + 1 && text !== "") {
      last.reason = `${last.reason} ${text}`;
      last.end = token.end;
    } else {
      open = false;
    }
    lastLine = line;
  }
  return found;
}

type Found = Pick<Finding, "rule" | "object" | "table">;

/** One migration: what it has made so far, and what was there before it. */
class Scope {
  readonly #version: number;
  readonly #known: Known;
  /** The tables and functions this migration makes. */
  readonly #created = new Set<string>();
  /** The functions the file closes to PUBLIC. */
  readonly #closed = new Set<string>();
  /** The tables an earlier statement of this migration holds a strong lock on. */
  readonly #locked = new Set<string>();

  constructor(version: number, known: Known) {
    this.#version = version;
    this.#known = known;
  }

  /** Nothing is there yet when a migration of the first release runs. */
  get #populated(): boolean {
    return this.#version > FIRST_RELEASE;
  }

  /** Whether something named here was there before the migration, for the previous release to use. */
  #existed(name: string): boolean {
    if (!this.#populated || this.#created.has(name)) return false;
    // A function named without its arguments.
    return ![...this.#created].some((made) => made.startsWith(`${name}(`));
  }

  #createTable(range: RangeVar | undefined, ifNotExists: boolean | undefined): void {
    const table = tableName(range);
    // IF NOT EXISTS leaves the table that is there as it is, with its rows.
    if (ifNotExists === true && this.#known.tables.has(table)) return;
    this.#known.tables.add(table);
    this.#created.add(table);
  }

  #large(table: string): boolean {
    return this.#existed(table) && !BOUNDED_TABLES.has(table);
  }

  readAhead(node: Node): void {
    if (!("GrantStmt" in node)) return;
    const { is_grant, grantees, objtype, objects } = node.GrantStmt;
    if (is_grant === true || !roles(grantees).includes("PUBLIC")) return;
    if (!FUNCTIONS.has(objtype ?? "")) return;
    for (const object of objects ?? []) this.#closed.add(signature(object));
  }

  lint(node: Node, source: string): Found[] {
    if ("CreateStmt" in node) {
      this.#createTable(node.CreateStmt.relation, node.CreateStmt.if_not_exists);
      return [];
    }
    if ("CreateTableAsStmt" in node) {
      const { into, query, if_not_exists } = node.CreateTableAsStmt;
      this.#createTable(into?.rel, if_not_exists);
      return into?.skipData === true ? [] : this.#reads(query);
    }
    if ("IndexStmt" in node) {
      const { concurrent, relation, idxname } = node.IndexStmt;
      const table = tableName(relation);
      const object = idxname ?? `an index of ${table}`;
      if (concurrent === true) return [{ rule: "outside-transaction", object }];
      this.#locked.add(table);
      return this.#large(table) ? [{ rule: "large-index", object, table }] : [];
    }
    if ("CreateTrigStmt" in node) {
      this.#locked.add(tableName(node.CreateTrigStmt.relation));
      return [];
    }
    if ("AlterTableStmt" in node) return this.#alterTable(node.AlterTableStmt);
    if ("DropStmt" in node) {
      const { removeType, objects, concurrent } = node.DropStmt;
      const found: Found[] = [];
      if (concurrent === true) {
        found.push({ rule: "outside-transaction", object: "DROP INDEX CONCURRENTLY" });
      }
      for (const object of objects ?? []) {
        const key = signature(object);
        const existed = this.#existed(key);
        // What is made again under the same name is new: it has lost its privileges, or its rows.
        for (const made of [this.#known.functions, this.#known.tables]) made.delete(key);
        if (!DROPPED_WITH_DATA_OR_USE.has(removeType ?? "") || !existed) continue;
        found.push({ rule: "contract-step", object: nameOf(object) });
      }
      return found;
    }
    if ("RenameStmt" in node) {
      const { renameType, relation, object, subname } = node.RenameStmt;
      const named = object === undefined ? (subname ?? "") : nameOf(object);
      const name = relation === undefined ? named : tableName(relation);
      const key = object === undefined ? name : signature(object);
      if (!RENAMED_IN_USE.has(renameType ?? "") || !this.#existed(key)) return [];
      return [
        {
          rule: "contract-step",
          object: renameType === "OBJECT_COLUMN" ? `${name}.${subname}` : name,
        },
      ];
    }
    if ("AlterObjectSchemaStmt" in node) {
      const { relation, object } = node.AlterObjectSchemaStmt;
      const key = object === undefined ? tableName(relation) : signature(object);
      if (!this.#existed(key)) return [];
      return [{ rule: "contract-step", object: object === undefined ? key : nameOf(object) }];
    }
    if ("TruncateStmt" in node) {
      return (node.TruncateStmt.relations ?? [])
        .map(nameOf)
        .filter((name) => this.#existed(name))
        .map((object) => ({ rule: "contract-step", object }));
    }
    if ("CreateFunctionStmt" in node) return this.#createFunction(node.CreateFunctionStmt);
    if ("AlterFunctionStmt" in node) {
      const { func, actions } = node.AlterFunctionStmt;
      const object = (func?.objname ?? []).map(text).join(".");
      const path = searchPath(actions);
      // The path it had is not known here: one that becomes its owner's says its path again.
      const unsafe = path === undefined ? isDefiner(actions) : !isFixed(path);
      return unsafe ? [{ rule: "definer-search-path", object }] : [];
    }
    if ("GrantStmt" in node) return this.#grant(node.GrantStmt);
    if ("GrantRoleStmt" in node) {
      const { is_grant, granted_roles, grantee_roles } = node.GrantRoleStmt;
      const granted = (granted_roles ?? []).map(text).join(", ");
      const to = roles(grantee_roles);
      if (is_grant !== true) {
        const inUse = this.#populated && to.some((role) => SERVICES.has(role));
        return inUse ? [{ rule: "contract-step", object: `${granted} of ${to.join(", ")}` }] : [];
      }
      if (this.#version <= LEAST_PRIVILEGE) return [];
      return [{ rule: "excess-grant", object: `${granted} to ${to.join(", ")}` }];
    }
    if ("AlterDefaultPrivilegesStmt" in node) {
      const { action } = node.AlterDefaultPrivilegesStmt;
      if (action?.is_grant !== true || this.#version <= LEAST_PRIVILEGE) return [];
      const to = roles(action.grantees).join(", ");
      return [{ rule: "excess-grant", object: `the default privileges of ${to}` }];
    }
    if ("VariableSetStmt" in node) {
      // Names would no longer say their schema, and the linter would not know their tables.
      if (node.VariableSetStmt.name === "search_path" && this.#populated) {
        return [{ rule: "unchecked-sql", object: "SET search_path" }];
      }
      const ms = lockTimeoutMs(node.VariableSetStmt);
      const tooLong = ms !== undefined && (ms === 0 || ms > LONGEST_LOCK_TIMEOUT_MS);
      return tooLong ? [{ rule: "lock-timeout", object: source.replaceAll(/\s+/g, " ") }] : [];
    }
    if ("TransactionStmt" in node) {
      const kind = node.TransactionStmt.kind ?? "TRANS_STMT_BEGIN";
      if (SAVEPOINTS.has(kind)) return [];
      return [{ rule: "outside-transaction", object: source }];
    }
    if ("VacuumStmt" in node && node.VacuumStmt.is_vacuumcmd === true) {
      return [{ rule: "outside-transaction", object: "VACUUM" }];
    }
    if ("ReindexStmt" in node) {
      const { relation, name, params } = node.ReindexStmt;
      const object = `REINDEX ${relation === undefined ? (name ?? "") : tableName(relation)}`;
      const concurrently = (params ?? []).some(
        (param) => "DefElem" in param && param.DefElem.defname === "concurrently",
      );
      if (concurrently) return [{ rule: "outside-transaction", object }];
      const table = tableName(relation);
      if (relation !== undefined && !this.#large(table)) return [];
      return this.#populated ? [{ rule: "large-index", object }] : [];
    }
    if ("ClusterStmt" in node) {
      const table = tableName(node.ClusterStmt.relation);
      return this.#large(table) ? [{ rule: "table-rewrite", object: table, table }] : [];
    }
    if ("LockStmt" in node) {
      const { relations, mode } = node.LockStmt;
      if ((mode ?? 0) < SHARE_LOCK) return [];
      for (const relation of relations ?? []) this.#locked.add(nameOf(relation));
      return [];
    }
    if ("DoStmt" in node) return this.#block(source);
    if ("InsertStmt" in node) {
      // The rows a migration adds are few when it writes them out, many when it selects them.
      const { selectStmt, withClause } = node.InsertStmt;
      return this.#reads([selectStmt, withClause]);
    }
    if (
      "SelectStmt" in node ||
      "UpdateStmt" in node ||
      "DeleteStmt" in node ||
      "MergeStmt" in node
    ) {
      return this.#reads(node);
    }
    // A statement without a rule is not taken for a safe one.
    const kind = Object.keys(node)[0] ?? "";
    if (HARMLESS.has(kind) || !this.#populated) return [];
    return [{ rule: "unchecked-sql", object: kind.replace(/Stmt$/, "") }];
  }

  /** The large tables a statement reads or changes, and the functions it calls that do who knows what. */
  #reads(node: unknown): Found[] {
    if (!this.#populated) return [];
    const tables = new Set<string>();
    const calls = new Set<string>();
    walk(node, (key, value) => {
      if (key === "RangeVar" || key === "relation") {
        const range = value as RangeVar;
        // Without a schema, it is a name the statement itself gives (WITH, a trigger's tables).
        if (range.schemaname === undefined) return;
        const table = tableName(range);
        const isCatalog = /^(pg_|information_schema$)/.test(range.schemaname);
        if (!isCatalog && this.#large(table)) tables.add(table);
      }
      if (key === "FuncCall") {
        const call = ((value as { funcname?: Node[] }).funcname ?? []).map(text);
        const name = call.join(".");
        // A name without a schema is PostgreSQL's own: the search_path of a migration has none of
        // ours. set_config may change that, and the limit to the wait for a lock.
        const isOurs = call.length > 1 && call[0] !== "pg_catalog" && !KNOWN_CALLS.has(name);
        if (isOurs || call.at(-1) === "set_config") calls.add(name);
      }
    });
    return [
      ...[...tables].map((table) => ({ rule: "large-data-change" as const, object: table, table })),
      ...[...calls].map((name) => ({ rule: "unchecked-sql" as const, object: `${name}()` })),
    ];
  }

  #alterTable(statement: { relation?: RangeVar; cmds?: Node[]; objtype?: string }): Found[] {
    if (statement.objtype !== "OBJECT_TABLE") return [];
    const table = tableName(statement.relation);
    const existed = this.#existed(table);
    const large = this.#large(table);
    const found: Found[] = [];
    const strong = (statement.cmds ?? []).some(
      (node) => "AlterTableCmd" in node && node.AlterTableCmd.subtype !== "AT_ValidateConstraint",
    );
    const held = strong || this.#locked.has(table);
    for (const node of statement.cmds ?? []) {
      if (!("AlterTableCmd" in node)) continue;
      const { subtype, name, def, newowner } = node.AlterTableCmd;
      if (subtype === "AT_ValidateConstraint") {
        // Alone, it lets reads and writes go on. After a stronger lock, it reads under that one.
        if (large && held) {
          found.push({ rule: "one-step-constraint", object: `${table}.${name}`, table });
        }
        continue;
      }
      if (subtype === "AT_DropColumn" && existed) {
        found.push({ rule: "contract-step", object: `${table}.${name}` });
      }
      if (subtype === "AT_AddColumn" && existed && def !== undefined && "ColumnDef" in def) {
        const object = `${table}.${def.ColumnDef.colname}`;
        for (const rule of addColumn(def.ColumnDef, large)) {
          found.push({ rule, object, ...(large ? { table } : {}) });
        }
      }
      if (subtype === "AT_ChangeOwner" && SERVICES.has(newowner?.rolename ?? "")) {
        found.push({ rule: "excess-grant", object: `${table} to ${newowner?.rolename}` });
      }
      if (!large) continue;
      if (!HARMLESS_CHANGES.has(subtype ?? "") && !REWRITES.has(subtype ?? "")) {
        found.push({ rule: "unchecked-sql", object: `${table} ${subtype}`, table });
      }
      if (REWRITES.has(subtype ?? "")) {
        const object = name === undefined ? table : `${table}.${name}`;
        found.push({ rule: "table-rewrite", object, table });
      }
      if (subtype === "AT_SetNotNull") {
        found.push({ rule: "one-step-constraint", object: `${table}.${name}`, table });
      }
      if (subtype === "AT_AddConstraint" && def !== undefined && "Constraint" in def) {
        const { conname, skip_validation, indexname } = def.Constraint;
        if (skip_validation === true || indexname !== undefined) continue;
        const object = conname ?? `a constraint of ${table}`;
        found.push({ rule: "one-step-constraint", object, table });
      }
    }
    if (strong) this.#locked.add(table);
    return found;
  }

  #createFunction(statement: {
    funcname?: Node[];
    parameters?: Node[];
    options?: Node[];
  }): Found[] {
    const object = (statement.funcname ?? []).map(text).join(".");
    const inputs = (statement.parameters ?? []).flatMap((node) => {
      if (!("FunctionParameter" in node)) return [];
      const { mode, argType } = node.FunctionParameter;
      return mode === "FUNC_PARAM_OUT" || mode === "FUNC_PARAM_TABLE" ? [] : [typeName(argType)];
    });
    const key = `${object}(${inputs.join()})`;
    const isNew = !this.#known.functions.has(key);
    this.#known.functions.add(key);
    if (isNew) this.#created.add(key);
    if (!isDefiner(statement.options)) return [];
    const found: Found[] = [];
    const path = searchPath(statement.options);
    if (path === undefined || !isFixed(path)) found.push({ rule: "definer-search-path", object });
    // PostgreSQL lets everyone run a new function; one that is replaced keeps its privileges. (Until
    // 0032, some files closed theirs in a DO block: observe.test.ts checks what they left.)
    const isClosed = this.#closed.has(key) || this.#closed.has(object);
    if (isNew && !isClosed && this.#version > LEAST_PRIVILEGE) {
      found.push({ rule: "excess-grant", object: `${object}, open to PUBLIC,` });
    }
    return found;
  }

  #grant(statement: {
    is_grant?: boolean;
    targtype?: string;
    objtype?: string;
    objects?: Node[];
    privileges?: Node[];
    grantees?: Node[];
    grant_option?: boolean;
  }): Found[] {
    const to = roles(statement.grantees);
    const named = (statement.objects ?? []).map(nameOf);
    const object = named.join(", ");
    const services = to.filter((role) => SERVICES.has(role));
    if (statement.is_grant !== true) {
      const inUse = (statement.objects ?? [])
        .filter((one) => this.#existed(signature(one)))
        .map(nameOf);
      if (services.length === 0 || inUse.length === 0) return [];
      return [{ rule: "contract-step", object: inUse.join(", ") }];
    }
    if (this.#version <= LEAST_PRIVILEGE) return [];
    const excess = { rule: "excess-grant" as const, object: `${object} to ${to.join(", ")}` };
    if (to.includes("PUBLIC") || statement.grant_option === true) return [excess];
    if (services.length === 0) return [];
    if (statement.targtype !== "ACL_TARGET_OBJECT") return [excess];
    const isFunction = FUNCTIONS.has(statement.objtype ?? "");
    const privileges = (statement.privileges ?? []).map((privilege) =>
      "AccessPriv" in privilege ? (privilege.AccessPriv.priv_name ?? "") : "",
    );
    // No list means ALL PRIVILEGES, which is EXECUTE and nothing else for a function.
    if (!isFunction && privileges.length === 0) return [excess];
    if (privileges.some((name) => OWNER_PRIVILEGES.has(name))) return [excess];
    for (const service of services) {
      const own = SERVICES.get(service);
      const fits = (name: string): boolean => {
        const schema = name.split(".")[0];
        if (statement.objtype === "OBJECT_SCHEMA")
          return schema === own && !privileges.includes("create");
        if (!isFunction) return schema === own;
        if (INNER_FUNCTIONS.has(name)) return false;
        return isForTheWorker(name) ? service === "libredi_worker" : schema === own;
      };
      if (!named.every(fits)) return [excess];
    }
    return [];
  }

  /** A DO block: its statements are linted as if they stood alone. */
  #block(source: string): Found[] {
    const opaque: Found = { rule: "unchecked-sql", object: "DO" };
    const found: Found[] = [];
    const nested = (sql: string) => {
      try {
        for (const { stmt } of parseSync(sql).stmts ?? []) {
          if (stmt !== undefined) found.push(...this.lint(stmt, sql));
        }
      } catch {
        found.push(opaque);
      }
    };
    let body: unknown;
    try {
      body = parsePlPgSQLSync(source);
    } catch (error) {
      return [{ rule: "syntax", object: message(error) }];
    }
    walk(body, (key, value) => {
      if (key === "PLpgSQL_stmt_commit" || key === "PLpgSQL_stmt_rollback") {
        found.push({ rule: "outside-transaction", object: "COMMIT or ROLLBACK in DO" });
      }
      if (key === "PLpgSQL_stmt_dynexecute" || key === "PLpgSQL_stmt_dynfors") {
        const sql = literal((value as { query?: unknown }).query);
        if (sql === undefined) found.push(opaque);
        else nested(sql);
      }
      if (key === "PLpgSQL_expr") {
        const { query, parseMode } = value as { query: string; parseMode: number };
        // 0 is a statement, 2 an expression, 3 and more an assignment (raw_parser's modes).
        if (parseMode === 0) nested(query);
        else if (parseMode === 2) nested(`SELECT ${query}`);
        else nested(`SELECT ${query.replace(/^[^=]*=/, "")}`);
      }
    });
    if (!this.#populated) return found.filter((one) => one.rule !== "unchecked-sql");
    // Said once for the block, however many of its statements do it.
    return found.filter(
      (one, i) => found.findIndex((f) => f.rule === one.rule && f.object === one.object) === i,
    );
  }
}

const FUNCTIONS: ReadonlySet<string> = new Set([
  "OBJECT_FUNCTION",
  "OBJECT_PROCEDURE",
  "OBJECT_ROUTINE",
]);

const SAVEPOINTS: ReadonlySet<string> = new Set([
  "TRANS_STMT_SAVEPOINT",
  "TRANS_STMT_RELEASE",
  "TRANS_STMT_ROLLBACK_TO",
]);

const REWRITES: ReadonlySet<string> = new Set([
  "AT_AlterColumnType",
  "AT_SetExpression",
  "AT_SetLogged",
  "AT_SetUnLogged",
  "AT_SetAccessMethod",
  "AT_SetTableSpace",
]);

const SERIAL = /^(small|big)?serial[248]?$/;

/** What adding a column does to the rows there already. */
function addColumn(column: { typeName?: TypeName; constraints?: Node[] }, large: boolean): Rule[] {
  const constraints = (column.constraints ?? []).flatMap((node) =>
    "Constraint" in node ? [node.Constraint] : [],
  );
  const find = (type: string) => constraints.find((constraint) => constraint.contype === type);
  const value = find("CONSTR_DEFAULT");
  const generated = find("CONSTR_GENERATED");
  const serial = SERIAL.test(typeName(column.typeName));
  const filled = value !== undefined || generated !== undefined || serial;
  const rules = new Set<Rule>();
  // It cannot even be added to a table with one row.
  if (find("CONSTR_NOTNULL") !== undefined && !filled && find("CONSTR_IDENTITY") === undefined) {
    rules.add("one-step-constraint");
  }
  if (!large) return [...rules];
  const stored = generated !== undefined && generated.generated_kind !== "v";
  if (serial || stored || find("CONSTR_IDENTITY") !== undefined || variesByRow(value?.raw_expr)) {
    rules.add("table-rewrite");
  }
  if (
    ["CONSTR_CHECK", "CONSTR_UNIQUE", "CONSTR_PRIMARY"].some((type) => find(type) !== undefined) ||
    // A foreign key on a column that is null everywhere has nothing to check.
    (find("CONSTR_FOREIGN") !== undefined && filled)
  ) {
    rules.add("one-step-constraint");
  }
  return [...rules];
}

/** Whether a default may differ from a row to the next, so that PostgreSQL writes each of them. */
function variesByRow(expression: Node | undefined): boolean {
  let varies = false;
  walk(expression, (key, value) => {
    if (key !== "FuncCall") return;
    const name = ((value as { funcname?: Node[] }).funcname ?? []).map(text).at(-1) ?? "";
    if (!SAME_FOR_EVERY_ROW.has(name)) varies = true;
  });
  return varies;
}

/** The lock_timeout a statement sets, in milliseconds (0: none); undefined when it sets none. */
function lockTimeoutMs(statement: VariableSetStmt): number | undefined {
  if (statement.kind === "VAR_RESET_ALL") return 0;
  if (statement.name !== "lock_timeout") return undefined;
  const argument = statement.args?.[0];
  if (argument === undefined || !("A_Const" in argument)) return 0;
  const constant = argument.A_Const as { ival?: { ival?: number }; sval?: { sval?: string } };
  if (constant.sval === undefined) return constant.ival?.ival ?? 0;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?\s*$/.exec(constant.sval.sval ?? "");
  const unit = { us: 0.001, ms: 1, s: 1000, min: 60_000, h: 3_600_000, d: 86_400_000 }[
    match?.[2] ?? "ms"
  ];
  // What it does not read counts as no limit, and so does what PostgreSQL may round to 0.
  const ms = match === null ? 0 : Number(match[1]) * (unit ?? 1);
  return ms < 1 ? 0 : ms;
}

const isDefiner = (options: readonly Node[] | undefined): boolean =>
  (options ?? []).some((option) => {
    if (!("DefElem" in option) || option.DefElem.defname !== "security") return false;
    const { arg } = option.DefElem;
    return arg !== undefined && "Boolean" in arg && arg.Boolean.boolval === true;
  });

/** The search_path a function sets, as its schemas; [] when it takes one it does not say. */
function searchPath(options: readonly Node[] | undefined): string[] | undefined {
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
const isFixed = (path: readonly string[]): boolean =>
  path.at(-1) === "pg_temp" &&
  path.slice(0, -1).every((schema) => /^(pg_catalog|api|worker|connectors|pgmq)$/.test(schema));

function roles(grantees: readonly Node[] | undefined): string[] {
  return (grantees ?? []).flatMap((grantee) => {
    if (!("RoleSpec" in grantee)) return [];
    const { roletype, rolename } = grantee.RoleSpec;
    return [roletype === "ROLESPEC_PUBLIC" ? "PUBLIC" : (rolename ?? roletype ?? "")];
  });
}

const tableName = (range: RangeVar | undefined): string =>
  [range?.schemaname, range?.relname].filter((part) => part !== undefined).join(".");

/** What a statement names: a table, a function (without its arguments), a schema. */
function nameOf(object: Node): string {
  if ("RangeVar" in object) return tableName(object.RangeVar);
  if ("ObjectWithArgs" in object) return (object.ObjectWithArgs.objname ?? []).map(text).join(".");
  if ("List" in object) return (object.List.items ?? []).map(text).join(".");
  if ("TypeName" in object) return (object.TypeName.names ?? []).map(text).join(".");
  return text(object);
}

/** The same, a function with its arguments when it gives them: two may have one name. */
function signature(object: Node): string {
  const name = nameOf(object);
  if (!("ObjectWithArgs" in object) || object.ObjectWithArgs.args_unspecified === true) return name;
  const inputs = (object.ObjectWithArgs.objargs ?? []).map((node) =>
    "TypeName" in node ? typeName(node.TypeName) : "",
  );
  return `${name}(${inputs.join()})`;
}

/** A type without its schema: the parser writes `bigint` and `int8` alike, as pg_catalog.int8. */
const typeName = (type: TypeName | undefined): string =>
  `${(type?.names ?? []).map(text).at(-1) ?? ""}${type?.arrayBounds === undefined ? "" : "[]"}`;

const text = (node: Node): string => {
  if ("String" in node) return node.String.sval ?? "";
  if ("AccessPriv" in node) return node.AccessPriv.priv_name ?? "";
  return "";
};

/** The string a plpgsql expression is, when it is one string and nothing else. */
function literal(expression: unknown): string | undefined {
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
function walk(value: unknown, visit: (key: string, value: unknown) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit);
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      visit(key, child);
      walk(child, visit);
    }
  }
}
