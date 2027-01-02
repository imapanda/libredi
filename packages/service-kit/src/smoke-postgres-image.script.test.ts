import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/*
 * scripts/smoke-postgres-image.sh with a stand-in for docker: what it asks of it, and what it
 * concludes from the answers. The real thing is run by CI, on both architectures.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const script = join(root, "scripts/smoke-postgres-image.sh");
const folder = mkdtempSync(join(tmpdir(), "libredi-smoke-postgres-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function executable(name: string, body: string): void {
  const path = join(folder, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

// Records every call. The container is `cid`; what it answers is set by the variables of the test.
executable(
  "docker",
  `echo "$*" >>"$DOCKER_LOG"
case "$1" in
  run) echo cid ;;
  inspect) echo "\${STUB_RUNNING:-true}" ;;
  exec)
    case "$*" in
      *pg_isready*) exit "\${STUB_READY:-0}" ;;
      *psql*) cat >/dev/null; printf '%s\\n' "\${STUB_PSQL_OUT:-world}"; exit "\${STUB_PSQL_STATUS:-0}" ;;
    esac ;;
  cp) [ -n "\${STUB_NO_LICENCES:-}" ] || cat "${folder}/licences.tar" ;;
esac`,
);
// What `docker cp` writes for a file of the image: a tar archive of it.
writeFileSync(join(folder, "THIRD_PARTY_LICENSES.txt"), "modules, each under its own licence.\n");
spawnSync("tar", ["-cf", "licences.tar", "THIRD_PARTY_LICENSES.txt"], { cwd: folder });
// The script waits two seconds between two tries: not in a test.
executable("sleep", "exit 0");

function smoke(env: Record<string, string> = {}) {
  const log = join(folder, `docker-${Math.random().toString(36).slice(2)}.log`);
  writeFileSync(log, "");
  const result = spawnSync("sh", [script], {
    encoding: "utf8",
    env: { PATH: `${folder}:${process.env["PATH"] ?? ""}`, DOCKER_LOG: log, ...env },
  });
  return {
    status: result.status,
    out: result.stdout,
    err: result.stderr,
    docker: readFileSync(log, "utf8").trim().split("\n"),
  };
}

describe("scripts/smoke-postgres-image.sh", () => {
  it("builds the image, runs it with a throw-away password, and passes when pgmq answers", () => {
    const result = smoke();
    expect(result.status).toBe(0);
    expect(result.out).toContain("a message goes through a pgmq queue");
    expect(result.docker[0]).toBe(`build --tag libredi/postgres:smoke ${root}/infra/postgres`);
    const run = result.docker[1] ?? "";
    expect(run).toMatch(/^run --detach --security-opt no-new-privileges /);
    expect(run).toMatch(/--env POSTGRES_PASSWORD=[0-9a-f]{32} libredi\/postgres:smoke$/);
    // Nothing is published on the machine, and the container is removed with its volume.
    expect(run).not.toMatch(/--publish|-p /);
    expect(result.docker.at(-1)).toBe("rm --force --volumes cid");
  });

  it("asks for the server of the entrypoint over TCP, not for the one that initialises the data", () => {
    const calls = smoke().docker.filter((call) => call.includes("pg_isready"));
    expect(calls).toEqual([
      "exec cid pg_isready --host 127.0.0.1 --username=libredi --dbname=libredi",
    ]);
  });

  it("fails, with the logs, when the server never answers", () => {
    const result = smoke({ STUB_READY: "1" });
    expect(result.status).toBe(1);
    expect(result.err).toContain("postgres: not ready");
    expect(result.docker).toContain("logs cid");
    expect(result.docker.filter((call) => call.includes("pg_isready"))).toHaveLength(45);
    expect(result.docker.at(-1)).toBe("rm --force --volumes cid");
  });

  it("fails at once, with the logs, when the container has stopped", () => {
    const result = smoke({ STUB_RUNNING: "false", STUB_READY: "1" });
    expect(result.status).toBe(1);
    expect(result.err).toContain("postgres: not ready");
    expect(result.docker.filter((call) => call.includes("pg_isready"))).toHaveLength(0);
    expect(result.docker).toContain("logs cid");
  });

  it("fails when the queue does not give the message back", () => {
    const result = smoke({ STUB_PSQL_OUT: "not the world" });
    expect(result.status).toBe(1);
    expect(result.err).toContain("pgmq did not return the message it was sent: not the world");
  });

  it("fails when the image lacks the licences of what it holds", () => {
    const result = smoke({ STUB_NO_LICENCES: "1" });
    expect(result.status).toBe(1);
    expect(result.err).toContain("postgres: no /licenses/THIRD_PARTY_LICENSES.txt in the image");
  });

  it("fails, with the logs, when the queue cannot be used at all", () => {
    const result = smoke({ STUB_PSQL_STATUS: "1" });
    expect(result.status).toBe(1);
    expect(result.err).toContain("the pgmq queue could not be used");
    expect(result.docker).toContain("logs cid");
  });
});
