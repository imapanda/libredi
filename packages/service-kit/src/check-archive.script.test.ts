import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/*
 * scripts/check-archive.sh in a folder laid out as an installation, with a stand-in for docker: the
 * container it runs, and that a failure of Docker is never taken for an answer on the archive. The
 * check itself is tested in services/api (src/check-archive.test.ts).
 */

const script = fileURLToPath(new URL("../../../scripts/check-archive.sh", import.meta.url));
const folder = realpathSync(mkdtempSync(join(tmpdir(), "libredi-check-archive-")));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const install = join(folder, "libredi");
const called = join(folder, "called");

beforeEach(() => {
  rmSync(install, { recursive: true, force: true });
  rmSync(called, { force: true });
  mkdirSync(join(install, "scripts"), { recursive: true });
  mkdirSync(join(install, "data/archive/objects"), { recursive: true });
  mkdirSync(join(folder, "bin"), { recursive: true });
  copyFileSync(script, join(install, "scripts/check-archive.sh"));
  writeFileSync(join(install, ".env"), "LIBREDI_UID=1234\nLIBREDI_GID=1235\n");
  const docker = join(folder, "bin/docker");
  writeFileSync(docker, `#!/bin/sh\nprintf '%s\\n' "$@" >"${called}"\nexit "\${STUB_STATUS:-0}"\n`);
  chmodSync(docker, 0o755);
});

const check = (args: string[] = [], env: Record<string, string> = {}) =>
  spawnSync("sh", [join(install, "scripts/check-archive.sh"), ...args], {
    encoding: "utf8",
    env: { PATH: `${join(folder, "bin")}:${process.env["PATH"]}`, ...env },
  });

describe("scripts/check-archive.sh", () => {
  it("runs the check beside the stack, with the archive read-only and as its user", () => {
    expect(check(["--read", "--part", "3/30"]).status).toBe(0);
    expect(readFileSync(called, "utf8").trimEnd().split("\n")).toEqual([
      "compose",
      "run",
      "--rm",
      "--no-deps",
      "--no-TTY",
      "--user",
      "1234:1235",
      "--volume",
      `${join(install, "data/archive")}:/var/lib/libredi/archive:ro`,
      "migrate",
      "node",
      "dist/check-archive.js",
      "--read",
      "--part",
      "3/30",
    ]);
  });

  it("takes the archive where .env says it is", () => {
    const elsewhere = join(folder, "elsewhere");
    mkdirSync(join(elsewhere, "objects"), { recursive: true });
    writeFileSync(
      join(install, ".env"),
      `LIBREDI_ARCHIVE_PATH=/not/this/one\nLIBREDI_ARCHIVE_PATH="${elsewhere}"\n`,
    );
    expect(check().status).toBe(0);
    expect(readFileSync(called, "utf8")).toContain(`${elsewhere}:/var/lib/libredi/archive:ro`);
  });

  it("gives the answer of the check, and 2 for anything that is not one", () => {
    for (const [docker, expected] of [
      ["0", 0],
      ["3", 1],
      ["2", 2],
      ["1", 2],
      ["125", 2],
      ["137", 2],
    ] as const) {
      const { status, stderr } = check([], { STUB_STATUS: docker });
      expect(status, docker).toBe(expected);
      expect(stderr.includes("did not run"), docker).toBe(!["0", "2", "3"].includes(docker));
    }
  });

  it("takes what the environment says over .env, as Compose does", () => {
    const elsewhere = join(folder, "of-the-environment");
    mkdirSync(join(elsewhere, "objects"), { recursive: true });
    const env = { LIBREDI_ARCHIVE_PATH: elsewhere, LIBREDI_UID: "77", LIBREDI_GID: "78" };
    expect(check([], env).status).toBe(0);
    const arguments_ = readFileSync(called, "utf8");
    expect(arguments_).toContain(`${elsewhere}:/var/lib/libredi/archive:ro`);
    expect(arguments_).toContain("77:78");
  });

  it("does not take a volume that is not mounted for an archive without files", () => {
    rmSync(join(install, "data/archive/objects"), { recursive: true });
    const unmounted = check();
    expect(unmounted.status).toBe(2);
    expect(unmounted.stderr).toContain("is its volume mounted?");
  });
});
