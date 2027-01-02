import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * After a point-in-time recovery, scripts/pitr-carry.sh carries over what the gateway did with its
 * partners since, table by table, and leaves the configuration as it was. A table that a migration
 * adds, and that the script does not know, would be forgotten in silence on the day of a recovery: it
 * must be in one of the lists of the script. What is carried is tested on a real PostgreSQL by
 * scripts/test-pitr.sh.
 */

const root = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const script = readFileSync(root("scripts/pitr-carry.sh"), "utf8");

/** The words of an array of the script, `name=(...)`. */
function list(name: string): string[] {
  const body = new RegExp(`^${name}=\\(([^)]*)\\)`, "m").exec(script)?.[1];
  if (body === undefined) throw new Error(`scripts/pitr-carry.sh has no list ${name}`);
  return body.split(/\s+/).filter((word) => word !== "");
}

const migrations = readdirSync(root("packages/db/migrations"))
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) =>
    readFileSync(root(`packages/db/migrations/${name}`), "utf8").replace(/--.*$/gm, ""),
  )
  .join("\n");
const tables = [
  ...migrations.matchAll(
    /CREATE TABLE (?:IF NOT EXISTS )?((?:api|worker|connectors)\.[a-z0-9_]+)/g,
  ),
].map((match) => match[1] as string);
// `SELECT pgmq.create(queue) FROM unnest(ARRAY['one', 'one_dlq']) AS queue`, or a name alone.
const queues = [...migrations.matchAll(/pgmq\.create\w*\(([^)]*)\)([^;]*);/g)].flatMap((match) =>
  [...`${match[1]}${match[2]}`.matchAll(/'([a-z0-9_]+)'/g)].map((name) => name[1] as string),
);

describe("scripts/pitr-carry.sh", () => {
  const known = [...list("tables"), ...list("queues").map((name) => `queue:${name}`)];
  const made = list("made");
  const stay = list("stay");

  it("finds the tables and the queues of the migrations", () => {
    expect(tables).toContain("api.messages");
    expect(queues).toContain("connectors_deliver");
    expect(tables.length).toBeGreaterThan(25);
  });

  it.each([...new Set([...tables, ...queues.map((name) => `queue:${name}`)])].sort())(
    "says whether %s is carried over, or stays as it was",
    (name) => {
      expect([...known, ...made, ...stay].filter((other) => other === name)).toEqual([name]);
    },
  );

  it.each([...list("tables"), ...made])("writes what it copies, or makes again, of %s", (name) => {
    expect(script).toMatch(
      new RegExp(`^ *(?:INSERT INTO|UPDATE) ${name.replace(".", "\\.")} `, "m"),
    );
  });

  // A table of `recent` may be that of a migration on its way, which merges before or after: a
  // database without it is recovered as well, so nothing else depends on the order.
  it("names nothing else than what the migrations make, or are about to", () => {
    const there = new Set([...tables, ...queues.map((name) => `queue:${name}`), ...list("recent")]);
    expect([...known, ...made, ...stay].filter((name) => !there.has(name))).toEqual([]);
  });
});
