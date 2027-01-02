import type { Node, ScanToken } from "libpg-query";
import { hasSqlDetails, loadModule, parseSync, scanSync } from "libpg-query";
import type { Migration } from "../migrate.ts";
import { measuredCosts } from "../migration-cost.ts";
import { ALLOWED, type Allowance } from "./allowed.ts";
import { FEWEST_ROWS, type Finding, type Found, RULES } from "./rules.ts";
import { type Known, Scope } from "./statements.ts";
import { message } from "./tree.ts";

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
  const known: Known = { tables: new Set(), functions: new Set(), checkedDomains: new Set() };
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
  found.table === undefined ||
  measuredCosts(reason).some((cost) => cost.table === found.table && cost.rows >= FEWEST_ROWS);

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
