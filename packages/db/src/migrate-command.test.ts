import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * What the `migrate` service of compose.yaml says of its own settings (#610): the services start
 * on its exit status 0 only. Its other failures are in migrate-failures.test.ts.
 */

const main = fileURLToPath(new URL("./main.ts", import.meta.url));

/** Runs the command with these variables only, as the container does. */
function run(env: Record<string, string>) {
  const result = spawnSync(process.execPath, [main], {
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env["PATH"] ?? "", ...env },
  });
  return { status: result.status, stderr: result.stderr };
}

describe("the settings of the migrate command", () => {
  it("fail it with 2 when they do not say which database", () => {
    for (const env of [{}, { LIBREDI_DATABASE_URL: "" }] as Record<string, string>[]) {
      const result = run(env);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("set LIBREDI_DATABASE_URL");
    }
  }, 30_000);

  it("fail it with 2, before it connects, for a password no login role can have", () => {
    const result = run({
      LIBREDI_DATABASE_URL: "postgres://nobody@127.0.0.1:1/none",
      LIBREDI_API_DB_PASSWORD: "too short",
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("LIBREDI_API_DB_PASSWORD must be");
    expect(result.stderr).not.toContain("too short");
  }, 30_000);
});
