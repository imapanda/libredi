import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS, readMigrations } from "../migrate.ts";

const COMMAND = fileURLToPath(new URL("./main.ts", import.meta.url));
const MERGED = await readMigrations();
const COUNT = MERGED.length;
/** Not the count: migrations may be merged out of order, and leave numbers free for a while. */
const LAST = Math.max(...MERGED.map((migration) => migration.version));

// Each run starts a process, which takes seconds on a busy machine.
describe("pnpm lint:migrations", { timeout: 30_000 }, () => {
  let folder: string;
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "libredi-lint-"));
    await writeFile(join(folder, "add_index.sql"), "CREATE INDEX a ON api.messages (file_name);\n");
    await writeFile(join(folder, "add_table.sql"), "CREATE TABLE api.a (id bigint);\n");
  });
  afterAll(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  /** The command as pnpm runs it from `folder`. */
  const lint = (...args: string[]) =>
    spawnSync(process.execPath, [COMMAND, ...args], {
      encoding: "utf8",
      env: { ...process.env, INIT_CWD: folder },
    });

  it("numbers the files given after the last migration, and fails on what is to fix", () => {
    const run = lint("add_table.sql", "add_index.sql");
    const file = `${String(LAST + 2).padStart(4, "0")}_add_index.sql`;
    expect(run.stderr).toMatch(new RegExp(`^${file}:1 large-index: a `));
    expect(run.stdout).toBe(`${COUNT + 2} migrations, 1 to fix\n`);
    expect(run.status).toBe(1);
  });

  it("accepts the migrations of the package, one of them named or not", () => {
    for (const args of [[], [join(MIGRATIONS, "0022_sealed_to_public_keys.sql")]]) {
      const run = lint(...args);
      expect(run.stdout).toBe(`${COUNT} migrations, 0 to fix\n`);
      expect(run.status).toBe(0);
    }
  });

  it("says in one line that it cannot read a file", () => {
    const run = lint("none.sql");
    expect(run.stderr).toMatch(/^lint:migrations \[file\.sql \.\.\.\]: ENOENT[^\n]*\n$/);
    expect(run.status).toBe(2);
  });
});
