import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * compose.pitr.yaml turns on the archiving of the write-ahead log (docs/point-in-time-recovery.md).
 * An overlay replaces a `command` as a whole: it must keep every setting that compose.yaml gives
 * PostgreSQL, or an installation would lose it on the day it turns point-in-time recovery on.
 */

const root = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const read = (path: string) => readFileSync(root(path), "utf8");

interface Mount {
  source: string;
  target: string;
  read_only?: boolean;
  bind?: { create_host_path?: boolean };
}
interface Service {
  command?: string[];
  environment?: Record<string, string>;
  volumes?: (string | Mount)[];
}
const services = (path: string) =>
  (parse(read(path), { merge: true }) as { services: Record<string, Service> }).services;
const overlay = services("compose.pitr.yaml");
const base = services("compose.yaml");

/** The settings of a command of PostgreSQL: what follows each `-c`, by name. */
function settings(command: string[] = []): Map<string, string> {
  const found = new Map<string, string>();
  command.forEach((word, index) => {
    if (word !== "-c") return;
    const [name = "", ...value] = (command[index + 1] ?? "").split("=");
    found.set(name, value.join("="));
  });
  return found;
}

describe("compose.pitr.yaml", () => {
  const command = overlay["postgres"]?.command ?? [];
  const mounts = (overlay["postgres"]?.volumes ?? []) as Mount[];

  it("changes PostgreSQL only", () => {
    expect(Object.keys(overlay)).toEqual(["postgres"]);
  });

  it("keeps every setting that compose.yaml gives PostgreSQL, with its value", () => {
    const kept = settings(command);
    const given = settings(base["postgres"]?.command);
    expect(given.size).toBeGreaterThan(0);
    for (const [name, value] of given) expect(kept.get(name), name).toBe(value);
    expect(command[0]).toBe(base["postgres"]?.command?.[0]);
  });

  it("archives the log, through the script it mounts, and closes it every minute", () => {
    const given = settings(command);
    expect(given.get("archive_mode")).toBe("on");
    expect(given.get("archive_timeout")).toBe("${LIBREDI_PITR_ARCHIVE_TIMEOUT:-60}");
    const script = mounts.find((mount) => mount.source === "./scripts/pitr-wal.sh");
    expect(given.get("archive_command")).toBe(`bash ${script?.target} archive %p %f`);
  });

  it("writes in the repository only", () => {
    expect(mounts.filter((mount) => !mount.read_only).map((mount) => mount.target)).toEqual([
      "/var/lib/libredi/pitr",
    ]);
  });

  it("starts PostgreSQL without the disk of the repository, and not without what it reads", () => {
    for (const mount of mounts) {
      expect(mount.bind?.create_host_path, mount.target).toBe(
        mount.target === "/var/lib/libredi/pitr",
      );
    }
  });

  it("is documented in .env.example, setting by setting", () => {
    const example = read(".env.example");
    const names = new Set(read("compose.pitr.yaml").match(/\bLIBREDI_[A-Z_]+\b/g));
    expect(names.size).toBeGreaterThan(3);
    for (const name of names) expect(example, name).toMatch(new RegExp(`^${name}=`, "m"));
  });
});

describe("the scripts of point-in-time recovery", () => {
  const scripts = ["pitr-wal", "pitr-base", "pitr-copy", "pitr-check", "pitr-restore"];

  it.each(scripts)("scripts/%s.sh says how it is used when it is called wrongly", (name) => {
    const shell = name === "pitr-wal" ? "bash" : "sh";
    const result = spawnSync(shell, [root(`scripts/${name}.sh`), "--unknown"], {
      encoding: "utf8",
      // No docker to call: nothing may be tried before the arguments are understood.
      env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent" },
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });
});
