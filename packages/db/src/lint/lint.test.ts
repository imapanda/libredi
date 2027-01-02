import { describe, expect, it } from "vitest";
import { type Migration, readMigrations } from "../migrate.ts";
import { ALLOWED } from "./allowed.ts";
import { lintMigrations } from "./lint.ts";
import { describeFinding, type Finding, RULES } from "./rules.ts";
import { OTHER_SAMPLES, SIZE_SAMPLES } from "./samples.ts";

const MERGED = await readMigrations();
const NEXT = Math.max(...MERGED.map((m) => m.version)) + 1;

/** What the linter finds in `sql`, as the migration after those of the package. */
async function lint(sql: string): Promise<Finding[]> {
  const next: Migration = { version: NEXT, name: "sample", sql, checksum: "" };
  return (await lintMigrations([...MERGED, next])).filter((f) => f.version === NEXT);
}

describe("the migrations of this package", () => {
  it("have nothing that is not explained", async () => {
    const refused = (await lintMigrations(MERGED)).filter((f) => f.allowed === undefined);
    expect(refused.map(describeFinding)).toEqual([]);
  });

  it("have no explanation left over from something the linter does not find", async () => {
    const stale = {
      version: 34,
      rule: "table-rewrite",
      object: "api.messages",
      reason: "",
    } as const;
    const findings = await lintMigrations(MERGED, [...ALLOWED, stale]);
    expect(findings.filter((f) => f.allowed === undefined)).toMatchObject([
      { version: 34, rule: "allowance", object: "table-rewrite on api.messages, in allowed.ts," },
    ]);
  });
});

describe("the rules", () => {
  const samples = [...SIZE_SAMPLES, ...OTHER_SAMPLES];

  it("each have a sample that breaks them", () => {
    const covered = new Set(samples.map((sample) => sample.rule));
    expect(Object.keys(RULES).filter((rule) => !covered.has(rule as never))).toEqual(["allowance"]);
  });

  it.each(samples)("$rule refuses $name", async ({ rule, refused }) => {
    expect((await lint(refused)).map((finding) => finding.rule)).toEqual([rule]);
  });

  it.each(samples.filter((sample) => sample.accepted !== undefined))(
    "$rule accepts the other form of $name",
    async ({ accepted }) => {
      expect(await lint(accepted ?? "")).toEqual([]);
    },
  );

  it("leave alone what a migration does to the table it has just made", async () => {
    expect(
      await lint(`CREATE TABLE api.new_ones (id bigint, name text);
        CREATE INDEX ON api.new_ones (name);
        ALTER TABLE api.new_ones ALTER COLUMN name SET NOT NULL;
        UPDATE api.new_ones SET name = '';
        DROP TABLE api.new_ones;`),
    ).toEqual([]);
  });

  it("let a constraint be validated on its own, and not under a stronger lock", async () => {
    const validate = "ALTER TABLE api.messages VALIDATE CONSTRAINT short;";
    expect(await lint(validate)).toEqual([]);
    for (const locks of [
      "CREATE TRIGGER t AFTER INSERT ON api.messages FOR EACH ROW EXECUTE FUNCTION api.x();",
      "ALTER TABLE api.messages ADD COLUMN x text;",
    ]) {
      expect(await lint(`${locks} ${validate}`)).toMatchObject([
        { rule: "one-step-constraint", object: "api.messages.short" },
      ]);
    }
  });

  it("keep a table for the old one it is when IF NOT EXISTS made nothing", async () => {
    expect(
      await lint(`CREATE TABLE IF NOT EXISTS api.messages (id uuid);
        CREATE INDEX a ON api.messages (id);`),
    ).toMatchObject([{ line: 2, rule: "large-index", object: "a" }]);
  });

  it.each(["DROP FUNCTION api.f(integer);", "DROP FUNCTION api.f;", "DROP SCHEMA api CASCADE;"])(
    "take a function made again after %s for a new one, open to everyone",
    async (drop) => {
      const make = `CREATE FUNCTION api.f(int) RETURNS int LANGUAGE sql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp AS 'SELECT 1';`;
      const close = "REVOKE ALL ON FUNCTION api.f(int) FROM PUBLIC;";
      const files = [`${make} ${close}`, drop, make].map((sql, i) => ({
        version: NEXT + i,
        name: `step_${i}`,
        sql,
        checksum: "",
      }));
      const findings = await lintMigrations([...MERGED, ...files]);
      expect(findings.filter((f) => f.version === NEXT + 2)).toMatchObject([
        { rule: "excess-grant", object: "api.f, open to PUBLIC," },
      ]);
    },
  );

  it("leave to the database whether a DO block closes a function to everyone", async () => {
    expect(
      await lint(`CREATE FUNCTION api.f() RETURNS int LANGUAGE sql SECURITY DEFINER
          SET search_path = pg_catalog, pg_temp AS 'SELECT 1';
        -- lint: allow unchecked-sql: closes api.f to everyone
        DO $$ BEGIN EXECUTE format('REVOKE ALL ON FUNCTION api.%I FROM PUBLIC', 'f'); END $$;`),
    ).toMatchObject([{ rule: "unchecked-sql", allowed: "closes api.f to everyone" }]);
  });

  it("count a lock taken by hand as held until the end", async () => {
    const validate = "ALTER TABLE api.messages VALIDATE CONSTRAINT short;";
    expect(await lint(`LOCK TABLE api.messages IN ROW SHARE MODE; ${validate}`)).toEqual([]);
    expect(
      await lint(`LOCK TABLE api.messages IN SHARE ROW EXCLUSIVE MODE; ${validate}`),
    ).toMatchObject([{ rule: "one-step-constraint", object: "api.messages.short" }]);
  });

  it("take a table that nobody has sized for a large one", async () => {
    const made = {
      version: NEXT,
      name: "made",
      sql: "CREATE TABLE api.y (id bigint);",
      checksum: "",
    };
    const used = {
      version: NEXT + 1,
      name: "used",
      sql: "CREATE INDEX y_id ON api.y (id);",
      checksum: "",
    };
    const findings = await lintMigrations([...MERGED, made, used]);
    expect(findings.filter((f) => f.allowed === undefined)).toMatchObject([
      { version: NEXT + 1, rule: "large-index", object: "y_id", table: "api.y" },
    ]);
  });
});

describe("an allowance", () => {
  const INDEX = "CREATE INDEX by_name ON api.messages (file_name);";
  const ALLOW = "-- lint: allow large-index: 6 s on 2,000,000 rows of api.messages";

  it("explains the statement below it, on as many lines as it takes", async () => {
    expect(
      await lint(`-- Why the index is there.
-- lint: allow large-index: 6 s on 2,000,000 rows of api.messages,
-- with the services stopped
${INDEX}`),
    ).toMatchObject([
      {
        rule: "large-index",
        allowed: "6 s on 2,000,000 rows of api.messages, with the services stopped",
      },
    ]);
  });

  it("does not reach another statement, nor another rule", async () => {
    const findings = await lint(`${ALLOW}
SELECT 1;
${INDEX}
-- lint: allow table-rewrite: 6 s on 2,000,000 rows of api.messages
${INDEX}`);
    expect(findings.map((f) => [f.line, f.rule, f.allowed])).toEqual([
      [1, "allowance", undefined],
      [3, "large-index", undefined],
      [5, "large-index", undefined],
      [4, "allowance", undefined],
    ]);
  });

  it.each([
    "-- lint: allow large-index",
    "-- lint: allow large-index:",
    "-- lint: allow big-index: 6 s on 2,000,000 rows of api.messages",
    "-- lint allow large-index: 6 s on 2,000,000 rows of api.messages",
    "-- lint: allow large-index: it is quick",
    "-- lint: allow large-index: 0 s on 10 rows of api.messages",
    "-- lint: allow large-index: 6 s on 2,000,000 rows of api.transitions",
  ])("is refused when it is badly written: %s", async (comment) => {
    const findings = await lint(`${comment}\n${INDEX}`);
    expect(findings.map((f) => [f.rule, f.allowed])).toEqual([
      ["large-index", undefined],
      ["allowance", undefined],
    ]);
  });

  it("belongs to the statement below it, even after a last one without a semicolon", async () => {
    const findings = await lint(`CREATE INDEX by_name ON api.messages (file_name)\n${ALLOW}`);
    expect(findings.map((f) => [f.rule, f.allowed])).toEqual([
      ["large-index", undefined],
      ["allowance", undefined],
    ]);
  });

  it("is not read into an ordinary comment", async () => {
    expect(await lint("-- lint-free, and linted by hand\nSELECT 1;")).toEqual([]);
  });

  it("gives the line of an error, whatever the characters before it", async () => {
    expect(await lint("SELECT 'éééééééééééééééé';\nSELECT 1;\nALTER x;")).toMatchObject([
      { line: 3, rule: "syntax" },
    ]);
  });

  it("gives the line of the statement, whatever the characters before it", async () => {
    expect(await lint(`-- é, ü, 「」\n\n${INDEX}`)).toMatchObject([{ line: 3 }]);
  });
});
