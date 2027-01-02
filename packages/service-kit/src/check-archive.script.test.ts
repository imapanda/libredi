import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * scripts/check-archive.sh in a folder laid out as an installation, with a stand-in for docker: the
 * container it runs, and that a failure of Docker is never taken for an answer on the archive. The
 * check itself is tested in services/api (src/check-archive.test.ts).
 */

vi.setConfig({ testTimeout: 30_000 }); // each test starts several processes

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
      "--name",
      "libredi-check-archive",
      "--user",
      "1234:1235",
      "--volume",
      `${join(install, "data/archive")}:/var/lib/libredi/archive:ro`,
      "--env",
      "LIBREDI_API_DB_PASSWORD=",
      "--env",
      "LIBREDI_WORKER_DB_PASSWORD=",
      "--env",
      "LIBREDI_CONNECTORS_DB_PASSWORD=",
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
      `LIBREDI_UID=1\nLIBREDI_GID=1\nLIBREDI_ARCHIVE_PATH=/not/this\nLIBREDI_ARCHIVE_PATH="${elsewhere}"\n`,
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

  it("says what is missing, and makes nothing in its place", () => {
    rmSync(join(install, "data/archive"), { recursive: true });
    const nowhere = check();
    expect(nowhere.status).toBe(2);
    expect(nowhere.stderr).toContain("./data/archive is not there");
    rmSync(join(install, ".env"));
    expect(check().stderr).toContain("LIBREDI_UID and LIBREDI_GID are not in .env");
  });

  describe("--metrics", () => {
    const folder_ = join(folder, "metrics");
    const files = () => readdirSync(folder_).sort();
    beforeEach(() => {
      rmSync(folder_, { recursive: true, force: true });
      mkdirSync(folder_);
      // A check that writes what STUB_METRICS says where it is told to.
      writeFileSync(
        join(folder, "bin/docker"),
        `#!/bin/sh
printf '%s\\n' "$@" >"${called}"
written=$(printf '%s\\n' "$@" | sed -n 's|:/tmp/check-archive.prom$||p')
[ -z "\${STUB_METRICS:-}" ] || printf '%s\\n' "$STUB_METRICS" >"$written"
exit "\${STUB_STATUS:-0}"
`,
      );
    });

    /** A result as the check writes it. */
    const result = (name: string) =>
      [
        `# check ${name}`,
        'libredi_archive_check_files{state="missing"} 0',
        ...(name.endsWith("unfinished") ? [] : ["libredi_archive_check_timestamp_seconds{} 1"]),
        "# end",
      ].join("\n");
    const made = (args: string[], name: string, status = "0") =>
      check([...args, "--metrics", folder_], { STUB_METRICS: result(name), STUB_STATUS: status });

    it("keeps a file for each part, readable by node_exporter, and passes the other options on", () => {
      const args = ["--read", `--metrics=${folder_}`, "--part", "3/30"];
      expect(check(args, { STUB_METRICS: result("3_of_30_read") }).status).toBe(0);
      expect(files()).toEqual(["libredi_archive_check_3_of_30_read.prom"]);
      const file = join(folder_, files()[0] as string);
      expect(readFileSync(file, "utf8")).toBe(`${result("3_of_30_read")}\n`);
      expect(statSync(file).mode & 0o777).toBe(0o644);
      const passed = readFileSync(called, "utf8").trimEnd().split("\n");
      expect(passed.slice(-4)).toEqual(["dist/check-archive.js", "--read", "--part", "3/30"]);
      expect(passed).toContain("CHECK_ARCHIVE_METRICS=/tmp/check-archive.prom");

      // Found wrong: told all the same. And a quick check has a file of its own.
      expect(made([], "", "3").status).toBe(1);
      expect(files()).toEqual([
        "libredi_archive_check.prom",
        "libredi_archive_check_3_of_30_read.prom",
      ]);
      // Once every file was read, what the others had found is no longer to tell.
      expect(made(["--read"], "read", "3").status).toBe(1);
      expect(files()).toEqual(["libredi_archive_check_read.prom"]);
    });

    it("keeps the last whole result beside that of a check that stopped, until the next whole one", () => {
      const [whole, stopped] = ["3_of_30_read", "3_of_30_read_unfinished"];
      made([], "");
      made([], whole);
      for (const status of ["2", "3"]) {
        expect(made([], stopped, status).status).toBe(status === "3" ? 1 : 2);
        expect(files()).toEqual([
          "libredi_archive_check.prom",
          `libredi_archive_check_${whole}.prom`,
          `libredi_archive_check_${stopped}.prom`,
        ]);
      }
      // It stops again, before it finds again what it had found.
      const unfinished = join(folder_, `libredi_archive_check_${stopped}.prom`);
      writeFileSync(unfinished, "metric 2\n");
      expect(made([], stopped, "2").status).toBe(2);
      expect(readFileSync(unfinished, "utf8")).toBe("metric 2\n");
      // Reading every file, and not to the end, stands for nothing.
      made([], "read_unfinished", "3");
      expect(files()).toHaveLength(4);
      made([], whole);
      expect(files()).toEqual([
        "libredi_archive_check.prom",
        `libredi_archive_check_${whole}.prom`,
        "libredi_archive_check_read_unfinished.prom",
      ]);
      made([], "read");
      expect(files()).toEqual(["libredi_archive_check_read.prom"]);
    });

    it("never says that all is well without a result, and leaves the last one", () => {
      const last = join(folder_, "libredi_archive_check.prom");
      writeFileSync(last, "metric 0\n");
      // None: an image that is older than the script, or Docker that fails; and half of one.
      for (const written of [
        "",
        result("").slice(0, -7),
        result("").replace("# check", "# a check"),
        result("").replace("timestamp", "time"),
        result("").replace("files", "file"),
      ]) {
        for (const [status, code] of [
          ["0", 2],
          ["2", 2],
          ["125", 2],
          ["3", 1],
        ] as const) {
          const env = { STUB_STATUS: status, STUB_METRICS: written };
          const said = check(["--metrics", folder_], env);
          expect(said.status, `${status} with ${JSON.stringify(written)}`).toBe(code);
          expect(said.stderr).toContain(`its result is not in ${folder_}`);
        }
      }
      expect(files()).toEqual(["libredi_archive_check.prom"]);
      expect(readFileSync(last, "utf8")).toBe("metric 0\n");

      expect(check(["--metrics", join(folder, "nowhere")]).stderr).toContain("cannot write");
      for (const args of [["--metrics"], ["--metrics", ""], ["--metrics="]]) {
        expect(check(args).stderr).toContain("--metrics takes a folder");
      }
    });

    it("tells what was found when it is stopped with the check", async () => {
      // As `timeout`, or Ctrl-C: the signal is for the script and for docker, which passes it on.
      writeFileSync(
        join(folder, "bin/docker"),
        `#!/bin/sh
written=$(printf '%s\\n' "$@" | sed -n 's|:/tmp/check-archive.prom$||p')
trap 'kill "$!"; printf "%s\\n" "$STUB_METRICS" >"$written"; exit 2' TERM
sleep 30 &
echo started
wait
`,
      );
      const running = spawn(
        "sh",
        [join(install, "scripts/check-archive.sh"), "--metrics", folder_],
        {
          detached: true,
          env: {
            PATH: `${join(folder, "bin")}:${process.env["PATH"]}`,
            STUB_METRICS: result("unfinished"),
          },
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      const ended = once(running, "exit");
      await once(running.stdout, "data");
      process.kill(-(running.pid as number), "SIGTERM");
      expect(await ended).toEqual([2, null]);
      expect(files()).toEqual(["libredi_archive_check_unfinished.prom"]);
    });
  });

  it("gives its help without an installation, with every option it takes", () => {
    rmSync(join(install, ".env"));
    const { status, stdout } = check(["--help"]);
    expect(status).toBe(0);
    for (const option of [
      "read",
      "rate",
      "part",
      "after",
      "orphans",
      "database",
      "json",
      "metrics",
    ]) {
      expect(stdout).toContain(`\n  --${option} `);
    }
    expect(stdout).toContain("Exit codes: 0,");
    expect(stdout).not.toMatch(/^#|set -eu/m);
  });
});
