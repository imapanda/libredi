import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FIRST_RELEASE } from "./lint/tables.ts";
import { ensureLogins } from "./logins.ts";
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

describe.skipIf(TEST_DATABASE_URL === "")("an upgrade that is stopped", { timeout: 30_000 }, () => {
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
    await add(LAST + 1, "slow", "CREATE TABLE worker.slow (id int);\nSELECT pg_sleep(600);\n");
    // At the first migration, in the middle, and in the last one, once the others are done.
    for (const [version, afterMs] of [
      [FIRST_RELEASE + 1, 0],
      [27, 0],
      [33, 0],
      [LAST + 1, 500],
    ] as const) {
      await killedAt(version, afterMs);
      expect(await state(), `killed at ${version}`).toEqual(before);
    }
    await add(LAST + 1, "slow", "CREATE TABLE worker.slow (id int);\n");
    await migrate(options());
    expect(await state()).toEqual({ versions: [...VERSIONS, LAST + 1], upgraded: true });
  });

  it("does not hold the next runner back with the work of one that is gone", {
    // Well under the 10 minutes of the work left behind: waiting for it fails here.
    timeout: 120_000,
  }, async () => {
    await add(LAST + 1, "endless", "SELECT pg_sleep(600);\n");
    await killedAt(LAST + 1, 200);
    await add(LAST + 1, "endless", "SELECT 1;\n");
    expect((await migrate(options())).applied).toContain(LAST + 1);
  });

  it("says that nothing changed when PostgreSQL goes away, and can be started again", {
    timeout: 60_000,
  }, async () => {
    await add(LAST + 1, "slow", "SELECT pg_sleep(600);\n");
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

  it.each([
    ["and goes on", "SELECT 1;"],
    ["and then fails", "SELECT 1/0;"],
    ["and then meets a lock", "SET lock_timeout = '50ms'; SELECT pg_advisory_lock(42);"],
  ])("never says that nothing changed for a migration that commits %s", async (_, then) => {
    await add(LAST + 1, "commits", `CREATE TABLE worker.half (id int);\nCOMMIT;\n${then}\n`);
    const retries: string[] = [];
    await withClient(database.url, async (other) => {
      await other.query("SELECT pg_advisory_lock(42)");
      const upgrade = migrate({ ...options(), onRetry: (reason) => retries.push(reason) });
      await expect(upgrade).rejects.toThrow(
        new RegExp(
          `^migration ${LAST + 1} \\(commits\\) has a COMMIT or a ROLLBACK.* Restore the backup taken before the upgrade$`,
        ),
      );
    });
    expect(retries).toEqual([]);
    expect((await state())?.versions).not.toContain(LAST + 1);
  });

  it("says that nothing changed when PostgreSQL refuses the commit", async () => {
    await add(
      LAST + 1,
      "deferred",
      `CREATE TABLE worker.parent (id int PRIMARY KEY);
CREATE TABLE worker.child (id int REFERENCES worker.parent DEFERRABLE INITIALLY DEFERRED);
INSERT INTO worker.child VALUES (1);
`,
    );
    await expect(migrate(options())).rejects.toThrow(
      /^the upgrade failed: insert or update on table "child" violates foreign key .* Nothing was changed/,
    );
    expect(await state()).toEqual(before);
  });

  it("gives the session its limits, which a migration changes for itself only", async () => {
    await add(LAST + 1, "changes", "SET lock_timeout = '9s';\n");
    const limits = ["lock_timeout", "idle_in_transaction_session_timeout"];
    await add(
      LAST + 2,
      "limits",
      `CREATE TABLE worker.limits AS SELECT ${limits.map((name) => `current_setting('${name}') AS ${name}`).join(", ")};\n`,
    );
    await migrate(options());
    const { rows } = await withClient(database.url, (client) =>
      client.query("SELECT * FROM worker.limits"),
    );
    expect(rows).toEqual([{ lock_timeout: "5s", idle_in_transaction_session_timeout: "1min" }]);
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
        onRetry: (reason, waitMs) => {
          retries.push(`${reason} ${waitMs}`);
          void reader.query("COMMIT");
        },
      });
      expect((await upgrade).applied).toContain(LAST + 1);
    });
    expect(retries).toEqual([
      "migration 27 (partner_count) failed: canceling statement due to lock timeout 1000",
    ]);
  });

  describe("because a service of the version before still runs", () => {
    const LOGIN = {
      role: "libredi_worker_login",
      group: "libredi_worker",
      password: "test-only-password",
    };
    const service = async () => {
      await ensureLogins(database.url, [LOGIN]);
      const url = new URL(database.url);
      url.username = LOGIN.role;
      url.password = LOGIN.password;
      const client = new pg.Client(url.toString());
      await client.connect();
      return client;
    };

    it("is refused, and says which to stop", async () => {
      const worker = await service();
      try {
        await expect(migrate({ ...options(), attempts: 1 })).rejects.toThrow(
          `services of the version before are still connected (worker), and may fail on the new schema. Nothing was changed: the database is still at migration ${FIRST_RELEASE}, and the version that ran on it can start again. Stop every service (docker compose stop api worker connectors)`,
        );
        expect(await state()).toEqual(before);
      } finally {
        await worker.end();
      }
    });

    it("waits for one that is stopping, and does not mind one when nothing is missing", async () => {
      const worker = await service();
      const retries: string[] = [];
      await migrate({
        ...options(),
        onRetry: (reason) => {
          retries.push(reason);
          void worker.end();
        },
      });
      expect(retries).toEqual(["services of the version before are still connected (worker)"]);
      const again = await service();
      try {
        expect((await migrate({ ...options(), attempts: 1 })).applied).toEqual([]);
      } finally {
        await again.end();
      }
    });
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
        `-- lint: allow unchecked-sql: 200 s on
-- 1 rows of api.environments
SELECT count(*) FROM api.environments;
`,
      );
    });

    it("is refused, with the time it takes and how to accept it", async () => {
      await expect(migrate(options())).rejects.toThrow(
        /hold large tables for about 400 s, and 300 s are allowed: .* reads_all, 400 s on 2 rows of api\.environments\. Nothing was changed.*LIBREDI_MIGRATE_MAX_WAIT_SECONDS=400$/,
      );
      expect(await state()).toEqual(before);
      await migrate({ ...options(), maxWaitSeconds: 400 });
      expect((await state())?.versions).toContain(LAST + 1);
    });

    it("is planned without a change, while another runner is at work", async () => {
      await withClient(database.url, async (client) => {
        await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK.toString()]);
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
            seconds: 400,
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
      expect(await migrate(again)).toMatchObject({ applied: [], closed: true });
      const roles = ["libredi_owner", "libredi_api", "libredi_worker", "libredi_connectors"];
      expect(await may()).toEqual(roles);
      expect((await migrate(again)).closed).toBeUndefined();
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
      `the database is at migration ${FIRST_RELEASE}, ${VERSIONS.filter((v) => v > FIRST_RELEASE).length} to apply\n`,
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

  it("is a failure for what starts the command, with its reason", async () => {
    const run = (url: string, args: string[] = []) =>
      spawnSync(process.execPath, [source("./main.ts"), ...args], {
        encoding: "utf8",
        env: { ...process.env, LIBREDI_DATABASE_URL: url },
      });
    const nobody = run("postgres://libredi:x@localhost:1/libredi");
    expect(nobody.stderr).toMatch(/^libredi-migrate: .*ECONNREFUSED/);
    expect(nobody.status).toBe(3);
    await withClient(database.url, (client) =>
      client.query("UPDATE libredi_migrations.applied SET checksum = 'other' WHERE version = 1"),
    );
    for (const args of [[], ["--plan"]]) {
      const changed = run(database.url, args);
      expect(changed.stderr).toContain("migration 1 (roles_and_schemas) was applied, then changed");
      expect(changed.status).toBe(1);
    }
  });
});
