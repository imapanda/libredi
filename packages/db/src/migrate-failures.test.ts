import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FIRST_RELEASE } from "./lint/tables.ts";
import {
  MIGRATION_LOCK,
  MIGRATIONS,
  MigrationError,
  migrate,
  planMigrations,
  readMigrations,
} from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase, withClient } from "./testing.ts";

/*
 * What the runner promises when something goes wrong, each promise checked at its worst moment: an
 * upgrade is applied whole or not at all, and one that was stopped can simply be started again.
 */

const VERSIONS = (await readMigrations()).map((m) => m.version);
const LAST = Math.max(...VERSIONS);
const file = (version: number, name: string) => `${String(version).padStart(4, "0")}_${name}.sql`;
const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

it("ships without the linter's parser", async () => {
  const seen = new Set<string>();
  const outside = new Set<string>();
  const follow = async (path: string): Promise<void> => {
    if (seen.has(path)) return;
    seen.add(path);
    const text = await readFile(path, "utf8");
    // An `import type` is erased.
    for (const [, from] of text.matchAll(/^(?:import|export)(?! type )[^;]*? from "([^"]+)";/gm)) {
      if (from?.startsWith(".") === true) await follow(resolve(dirname(path), from));
      else outside.add(from ?? "");
    }
  };
  await follow(source("./main.ts"));
  expect([...outside].filter((name) => !name.startsWith("node:"))).toEqual(["pg"]);
  expect(seen).toContain(source("./lint/allowed.ts"));
});

describe.skipIf(TEST_DATABASE_URL === "")("an upgrade that is stopped", () => {
  let database: TestDatabase;
  let folder: string;
  const runners: ChildProcess[] = [];

  // A database of the first release, and the migrations since, to add to.
  beforeEach(async () => {
    database = await freshDatabase();
    folder = await mkdtemp(join(tmpdir(), "libredi-failures-"));
    await cp(MIGRATIONS, join(folder, "old"), { recursive: true });
    for (const name of await readdir(join(folder, "old"))) {
      if (Number(name.slice(0, 4)) > FIRST_RELEASE) await rm(join(folder, "old", name));
    }
    await cp(MIGRATIONS, join(folder, "new"), { recursive: true });
    await migrate({ connection: database.url, directory: join(folder, "old") });
  }, 60_000);
  afterEach(async () => {
    for (const runner of runners.splice(0)) runner.kill("SIGKILL");
    await database.drop();
    await rm(folder, { recursive: true, force: true });
  });

  const add = (version: number, name: string, sql: string) =>
    writeFile(join(folder, "new", file(version, name)), sql);
  const options = () => ({ connection: database.url, directory: join(folder, "new") });

  /** What the database has: its versions, and an object that only an upgrade makes. */
  const state = () =>
    withClient(database.url, async (client) => {
      const { rows } = await client.query<{ versions: number[]; upgraded: boolean }>(
        `SELECT array_agg(version ORDER BY version) AS versions,
            to_regclass('api.retention_floors') IS NOT NULL AS upgraded
          FROM libredi_migrations.applied`,
      );
      return rows[0];
    });
  const before = {
    versions: VERSIONS.filter((version) => version <= FIRST_RELEASE),
    upgraded: false,
  };

  /** A runner in a process of its own, killed when it starts migration `version`. */
  const killedAt = (version: number, afterMs = 0) =>
    new Promise<void>((done, fail) => {
      const script = `
        import { migrate } from ${JSON.stringify(source("./migrate.ts"))};
        await migrate({
          ...${JSON.stringify(options())},
          onStarted: (migration) => process.stdout.write(migration.version + "\\n"),
        });`;
      const runner = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      runners.push(runner);
      let told = "";
      runner.stdout.on("data", (text: Buffer) => {
        told += text.toString();
        if (!told.split("\n").includes(String(version))) return;
        setTimeout(() => runner.kill("SIGKILL"), afterMs);
      });
      runner.on("exit", (code, signal) => {
        if (signal === "SIGKILL") done();
        else fail(new Error(`the runner ended before it was killed: ${code}`));
      });
    });

  it("leaves the database as it was, wherever the runner is killed, and goes through the next time", {
    timeout: 120_000,
  }, async () => {
    await add(LAST + 1, "slow", "CREATE TABLE worker.slow (id int);\nSELECT pg_sleep(1);\n");
    // At the first migration, in the middle, and once all but the last second is done.
    for (const [version, afterMs] of [
      [FIRST_RELEASE + 1, 0],
      [27, 0],
      [33, 0],
      [LAST + 1, 500],
    ] as const) {
      await killedAt(version, afterMs);
      expect(await state(), `killed at ${version}`).toEqual(before);
    }
    await migrate(options());
    expect(await state()).toEqual({ versions: [...VERSIONS, LAST + 1], upgraded: true });
  });

  it("does not hold the next runner back with the work of one that is gone", {
    timeout: 60_000,
  }, async () => {
    await add(LAST + 1, "endless", "SELECT pg_sleep(600);\n");
    await killedAt(LAST + 1, 200);
    await add(LAST + 1, "endless", "SELECT 1;\n");
    const started = performance.now();
    expect((await migrate(options())).applied).toContain(LAST + 1);
    expect(performance.now() - started).toBeLessThan(20_000);
  });

  it("says that nothing changed when PostgreSQL goes away, and can be started again", {
    timeout: 60_000,
  }, async () => {
    await add(LAST + 1, "slow", "SELECT pg_sleep(30);\n");
    const upgrade = migrate({
      ...options(),
      onStarted: (migration) => {
        if (migration.version !== LAST + 1) return;
        setTimeout(() => {
          void withClient(database.url, (client) =>
            client.query(
              `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
                WHERE datname = current_database() AND pid <> pg_backend_pid()`,
            ),
          );
        }, 200);
      },
    });
    await expect(upgrade).rejects.toThrow(MigrationError);
    await expect(upgrade).rejects.toThrow(
      `Nothing was changed: the database is still at migration ${FIRST_RELEASE}`,
    );
    expect(await state()).toEqual(before);
    await add(LAST + 1, "slow", "SELECT 1;\n");
    await migrate(options());
  });

  it("undoes the migrations before the one that fails, and says where it failed", async () => {
    await add(LAST + 1, "fine", "CREATE TABLE worker.fine (id int);\n");
    await add(LAST + 2, "broken", "SELECT 'é';\nSELECT 1;\nSELECT nothing FROM worker.fine;\n");
    await expect(migrate(options())).rejects.toThrow(
      `migration ${LAST + 2} (broken) failed at line 3: column "nothing" does not exist. Nothing was changed: the database is still at migration ${FIRST_RELEASE}, and the version that ran on it can start again. Fix the cause, then run the migrations again`,
    );
    expect(await state()).toEqual(before);
  });

  it("refuses a migration that ends the transaction, and does not record it", async () => {
    await add(LAST + 1, "commits", "CREATE TABLE worker.half (id int);\nCOMMIT;\nSELECT 1;\n");
    await expect(migrate(options())).rejects.toThrow(
      `migration ${LAST + 1} (commits) ended the transaction of the upgrade`,
    );
    expect((await state())?.versions).not.toContain(LAST + 1);
  });

  it("tries again when a lock is held, and then goes through", { timeout: 30_000 }, async () => {
    await add(
      LAST + 1,
      "waits",
      "SET LOCAL lock_timeout = '100ms';\nALTER TABLE api.messages ADD COLUMN late int;\n",
    );
    const retries: string[] = [];
    await withClient(database.url, async (reader) => {
      // The first to need a lock that this reader stops is 0027, for 5 s, and not the one added.
      await reader.query("BEGIN; SELECT FROM api.messages");
      const upgrade = migrate({
        ...options(),
        onRetry: (error, waitMs) => {
          retries.push(`${error.message} ${waitMs}`);
          void reader.query("COMMIT");
        },
      });
      expect((await upgrade).applied).toContain(LAST + 1);
    });
    expect(retries).toHaveLength(1);
    expect(retries[0]).toContain("canceling statement due to lock timeout");
  });

  it("says that another runner is at work, rather than wait for it without end", async () => {
    await withClient(database.url, async (other) => {
      await other.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK.toString()]);
      await expect(migrate({ ...options(), lockTimeoutMs: 100 })).rejects.toThrow(
        "another runner has been migrating this database for more than 0.1 s",
      );
    });
  });

  describe("because it would hold a large table for long", () => {
    beforeEach(async () => {
      await withClient(database.url, async (client) => {
        await client.query(
          "INSERT INTO api.environments (key, name) VALUES ('test', 'Test'), ('other', 'Other')",
        );
      });
      await add(
        LAST + 1,
        "reads_all",
        `-- lint: allow unchecked-sql: 45 s on
-- 1 rows of api.environments
SELECT count(*) FROM api.environments;
`,
      );
    });

    it("is refused, with the time it takes and how to accept it", async () => {
      await expect(migrate(options())).rejects.toThrow(
        /hold large tables for about 90 s, and 60 s are allowed: .* reads_all, 90 s on 2 rows of api\.environments\. Nothing was changed.*LIBREDI_MIGRATE_MAX_WAIT_SECONDS=90$/,
      );
      expect(await state()).toEqual(before);
      await migrate({ ...options(), maxWaitSeconds: 90 });
      expect((await state())?.versions).toContain(LAST + 1);
    });

    it("is planned without a change, and without waiting for a lock", async () => {
      await withClient(database.url, async (client) => {
        await client.query("BEGIN; LOCK TABLE api.messages IN ROW EXCLUSIVE MODE");
        const plan = await planMigrations(options());
        expect(plan.current).toBe(FIRST_RELEASE);
        expect(plan.missing.map((m) => m.version)).toEqual([
          ...VERSIONS.filter((version) => version > FIRST_RELEASE),
          LAST + 1,
        ]);
        expect(plan.waits).toEqual([
          {
            version: LAST + 1,
            name: "reads_all",
            table: "api.environments",
            rows: 2,
            seconds: 90,
          },
        ]);
      });
      expect(await state()).toEqual(before);
    });
  });

  it("lets only the roles of Libredi connect, to a database made again from a backup too", async () => {
    await migrate(options());
    // As a dump restored without its database: everything is there but who may connect.
    const url = new URL(database.url);
    url.pathname = `/${database.name}_restored`;
    const restored: TestDatabase = {
      ...database,
      url: url.toString(),
      name: url.pathname.slice(1),
    };
    const maintenance = new URL(database.url);
    maintenance.pathname = "/postgres";
    await withClient(maintenance.toString(), (client) =>
      client.query(`CREATE DATABASE ${restored.name} TEMPLATE ${database.name}`),
    );
    try {
      const may = () =>
        withClient(restored.url, async (client) => {
          const { rows } = await client.query<{ role: string }>(
            `SELECT r AS role FROM unnest('{public,libredi_owner,libredi_api,libredi_worker,libredi_connectors}'::text[]) AS r
              WHERE has_database_privilege(r, current_database(), 'CONNECT')`,
          );
          return rows.map((row) => row.role);
        });
      expect(await may()).toContain("public");
      const again = { connection: restored.url, directory: join(folder, "new") };
      expect((await migrate(again)).applied).toEqual([]);
      const roles = ["libredi_owner", "libredi_api", "libredi_worker", "libredi_connectors"];
      expect(await may()).toEqual(roles);
      await migrate(again);
      expect(await may()).toEqual(roles);
    } finally {
      await withClient(maintenance.toString(), (client) =>
        client.query(`DROP DATABASE ${restored.name} WITH (FORCE)`),
      );
    }
  });

  it("is planned and applied by the command, which says what it does", { timeout: 60_000 }, () => {
    const command = (args: string[], env: Record<string, string> = {}) =>
      spawnSync(process.execPath, [source("./main.ts"), ...args], {
        encoding: "utf8",
        env: { ...process.env, LIBREDI_DATABASE_URL: database.url, ...env },
      });
    const planned = command(["--plan"]);
    expect(planned.stdout).toContain(
      `the database is at migration ${FIRST_RELEASE}, ${LAST - FIRST_RELEASE} to apply\n`,
    );
    expect(planned.status).toBe(0);
    const wrong = command([], { LIBREDI_MIGRATE_MAX_WAIT_SECONDS: "1h" });
    expect(wrong.stderr).toContain('takes a number of seconds, not "1h"');
    expect(wrong.status).toBe(2);
    const applied = command([], { LIBREDI_MIGRATE_MAX_WAIT_SECONDS: "" });
    expect(applied.stdout).toContain("applying 27 partner_count\n");
    expect(applied.stdout).toMatch(/^applied 27 partner_count \(\d+ ms\)$/m);
    expect(applied.status).toBe(0);
    expect(command(["--plan"]).stdout).toBe(`the database is at migration ${LAST}, 0 to apply\n`);
  });
});
