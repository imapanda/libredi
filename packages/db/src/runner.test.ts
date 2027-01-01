import { spawn, spawnSync } from "node:child_process";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATION_LOCK, MIGRATIONS, migrate, readMigrations } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase, withClient } from "./testing.ts";

/*
 * The `migrate` service of compose.yaml as its orchestrator sees it (#610): the services start on
 * its exit status 0 only, so every failure must be another one, and it must end. And an upgrade
 * cut half-way, which the next start must take up where it stopped.
 */

const main = fileURLToPath(new URL("./main.ts", import.meta.url));

/** Runs the command with these variables only, as the container does. */
function run(env: Record<string, string>) {
  const result = spawnSync(process.execPath, [main], {
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env["PATH"] ?? "", ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("the exit status of the migrate command, without a database", () => {
  it("is 2 when it is not told which database", () => {
    for (const env of [{}, { LIBREDI_DATABASE_URL: "" }] as Record<string, string>[]) {
      const result = run(env);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("set LIBREDI_DATABASE_URL");
    }
  });

  it("is 2 for a password no login role can have, which it does not print", () => {
    const result = run({
      LIBREDI_DATABASE_URL: "postgres://nobody@127.0.0.1:1/none",
      LIBREDI_API_DB_PASSWORD: "too short",
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("LIBREDI_API_DB_PASSWORD must be");
    expect(result.stderr).not.toContain("too short");
  });

  it("is 3 when the database does not answer", () => {
    const result = run({ LIBREDI_DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" });
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("libredi-migrate: ");
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("the migrate command, on PostgreSQL", () => {
  let database: TestDatabase | undefined;
  let folder: string | undefined;
  afterEach(async () => {
    await database?.drop();
    database = undefined;
    if (folder !== undefined) await rm(folder, { recursive: true, force: true });
    folder = undefined;
  });

  /** The migrations of the package, and one more. */
  const withOneMore = async (name: string, sql: string) => {
    const last = Math.max(...(await readMigrations()).map((m) => m.version));
    folder = await mkdtemp(join(tmpdir(), "libredi-runner-"));
    await cp(MIGRATIONS, folder, { recursive: true });
    await writeFile(join(folder, `${String(last + 1).padStart(4, "0")}_${name}.sql`), sql);
    return { directory: folder, version: last + 1 };
  };
  const applied = (url: string) =>
    withClient(url, async (client) => {
      const { rows } = await client.query<{ versions: number[] }>(
        "SELECT array_agg(version ORDER BY version) AS versions FROM libredi_migrations.applied",
      );
      return rows[0]?.versions ?? [];
    });

  it("is 0 once the database is migrated, and again with nothing to do", async () => {
    database = await freshDatabase();
    const env = { LIBREDI_DATABASE_URL: database.url };
    const first = run(env);
    expect(first).toMatchObject({ status: 0, stderr: "" });
    expect(first.stdout).toContain("applied 1 roles_and_schemas");
    const second = run(env);
    expect(second).toMatchObject({ status: 0, stderr: "" });
    expect(second.stdout).toContain("nothing to apply");
  }, 60_000);

  it("is 1 for a migration changed since it was applied, and starts nothing else", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    await withClient(database.url, (client) =>
      client.query("UPDATE libredi_migrations.applied SET checksum = 'other' WHERE version = 2"),
    );
    const result = run({ LIBREDI_DATABASE_URL: database.url });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("was applied, then changed");
    const environments = await withClient(database.url, (client) =>
      client.query("SELECT FROM api.environments"),
    );
    expect(environments.rowCount).toBe(0);
  }, 60_000);

  // A rolling upgrade runs the older release on the database of the newer one (README, "Rolling
  // upgrades"): its migrate must let its services start, and say what it saw.
  it("is 0 on a database that a newer release migrated, and names its versions", async () => {
    database = await freshDatabase();
    const newer = await withOneMore("newer", "SELECT 1;\n");
    await migrate({ connection: database.url, directory: newer.directory });
    const result = run({ LIBREDI_DATABASE_URL: database.url });
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(result.stdout).toContain(`the database also has ${newer.version}, from a newer release`);
  }, 60_000);

  it("waits for another runner for lockTimeoutMs at most, and changes nothing", async () => {
    database = await freshDatabase();
    const { url } = database;
    await withClient(url, async (other) => {
      await other.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK.toString()]);
      const started = performance.now();
      await expect(migrate({ connection: url, lockTimeoutMs: 200 })).rejects.toMatchObject({
        code: "55P03", // lock_not_available
      });
      expect(performance.now() - started).toBeLessThan(10_000);
      const { rows } = await other.query(
        "SELECT to_regclass('libredi_migrations.applied') AS applied",
      );
      expect(rows[0]).toEqual({ applied: null });
      await other.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK.toString()]);
      expect(
        (await migrate({ connection: url, lockTimeoutMs: 200 })).applied.length,
      ).toBeGreaterThan(0);
    });
  }, 60_000);

  // The host is stopped, or PostgreSQL restarts, in the middle of a migration: what was applied
  // before it stays, nothing of it does, and no lock is left to stop the next start.
  it("goes on, at the next start, from an upgrade cut in the middle of a migration", async () => {
    database = await freshDatabase();
    const { url } = database;
    const before = (await readMigrations()).map((m) => m.version);
    const slow = await withOneMore(
      "slow",
      "CREATE TABLE worker.half (id int);\nSELECT pg_sleep(CASE WHEN current_setting('libredi.test_slow', true) = 'on' THEN 60 ELSE 0 END);\n",
    );
    const cut = migrate({
      connection: {
        connectionString: url,
        options: "-c libredi.test_slow=on",
        application_name: "cut",
      },
      directory: slow.directory,
    });
    const outcome = cut.then(
      () => "applied",
      (error: unknown) => String(error),
    );
    await withClient(url, async (client) => {
      for (let tries = 0; ; tries++) {
        const { rowCount } = await client.query(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'cut' AND wait_event = 'PgSleep'",
        );
        if (rowCount === 1) break;
        if (tries > 300) throw new Error("the slow migration never started");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    });
    expect(await outcome).toMatch(
      `MigrationError: migration ${slow.version} (slow) failed: `, // and not the failed rollback
    );
    expect(await outcome).toMatch(/terminat/i);
    expect(await applied(url)).toEqual(before);
    expect(
      await withClient(
        url,
        async (client) => (await client.query("SELECT to_regclass('worker.half') AS half")).rows[0],
      ),
    ).toEqual({ half: null });
    const next = await migrate({
      connection: url,
      directory: slow.directory,
      lockTimeoutMs: 5_000,
    });
    expect(next).toEqual({ applied: [slow.version], unknown: [] });
  }, 90_000);

  it("gives the services their logins only once the migrations are applied", async () => {
    database = await freshDatabase();
    const { url } = database;
    const password = "a-fictitious-password";
    // Another runner holds the migrations: this one waits, and sets no login meanwhile.
    await withClient(url, async (other) => {
      await other.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK.toString()]);
      const child = spawn(process.execPath, [main], {
        env: {
          PATH: process.env["PATH"] ?? "",
          LIBREDI_DATABASE_URL: url,
          LIBREDI_API_DB_PASSWORD: password,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
      try {
        for (let tries = 0; ; tries++) {
          const { rowCount } = await other.query(
            "SELECT FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
          );
          if (rowCount === 1) break;
          if (tries > 300) throw new Error(`the runner never waited for the lock: ${output}`);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(output).toBe("");
        await other.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK.toString()]);
        expect(await exited).toBe(0);
      } finally {
        child.kill("SIGKILL");
      }
      expect(output).toContain("login role libredi_api_login ready");
      expect(output).not.toContain(password);
      expect(output.indexOf("applied 1 ")).toBeLessThan(output.indexOf("login role"));
    });
  }, 90_000);
});
