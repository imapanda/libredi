import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/*
 * scripts/check-storage.sh with stand-ins for df, here and in the container of PostgreSQL: which
 * volumes it measures, what it says, and what it writes for the alerts.
 */

const script = fileURLToPath(new URL("../../../scripts/check-storage.sh", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "libredi-check-storage-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const bin = join(folder, "bin");
mkdirSync(bin);
const metrics = join(folder, "metrics");
const archive = join(folder, "archive");
mkdirSync(archive);
// `<disk> <percent full>` of a place: 100 blocks and 100 files of each disk.
const df = `line() { echo "Filesystem Total Used Available Capacity Mounted"; echo "$1 100 $2 $((100 - $2)) $2% /x"; }
`;
for (const [name, body] of [
  ["docker", `${df}[ -z "\${STUB_DOWN:-}" ] || exit 1\nline $STUB_DATABASE`],
  [
    "df",
    `${df}for at; do :; done\ncase "$at" in /) line $STUB_SYSTEM ;; *) line $STUB_ARCHIVE ;; esac`,
  ],
] as const) {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}
beforeEach(() => {
  rmSync(metrics, { recursive: true, force: true });
  mkdirSync(metrics);
});
function check(env: Record<string, string> = {}, args: string[] = []) {
  const result = spawnSync(
    "sh",
    [script, "--archive", archive, "--metrics", metrics, "--verbose", ...args],
    {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        HOME: folder,
        STUB_DATABASE: "/dev/data 10",
        STUB_ARCHIVE: "/dev/data 10",
        STUB_SYSTEM: "/dev/root 20",
        ...env,
      },
    },
  );
  return { status: result.status, out: result.stdout, err: result.stderr };
}
const figures = () => readFileSync(join(metrics, "libredi_storage.prom"), "utf8");

describe("scripts/check-storage.sh", () => {
  it("measures the disk of the system too, which a full one stops with all the rest", () => {
    const well = check();
    expect([well.status, well.err]).toEqual([0, ""]);
    expect(well.out.trim().split("\n")).toEqual([
      "check-storage: the database volume is 10% full, 0 MiB free",
      "check-storage: the archive volume is 10% full, 0 MiB free",
      "check-storage: the system volume is 20% full, 0 MiB free",
    ]);
    expect(figures()).toContain('libredi_storage_free_bytes{volume="system"} 81920');
    expect(figures()).toMatch(/^libredi_storage_check_timestamp_seconds \d{10}$/m);
    const full = check({ STUB_SYSTEM: "/dev/root 93" });
    expect(full.status).toBe(1);
    expect(full.err).toContain("CRITICAL: the system volume is 93% full");
  });

  it("says once that a disk is full, when all is on one", () => {
    const one = {
      STUB_SYSTEM: "/dev/data 85",
      STUB_DATABASE: "/dev/data 85",
      STUB_ARCHIVE: "/dev/nas 5",
    };
    const run = check(one);
    expect(run.status).toBe(1);
    expect(run.err.trim().split("\n")).toEqual([
      "check-storage: WARNING: the database volume is 85% full, 0 MiB free (alert at 80%)",
    ]);
    expect(figures()).not.toContain('volume="system"');
  });

  it("leaves the time of the check out when a volume cannot be measured", () => {
    const run = check({ STUB_DOWN: "1" });
    expect(run.status).toBe(2);
    expect(run.err).toContain("cannot measure the database volume: is the stack running?");
    expect(figures()).not.toContain("check_timestamp");
    expect(readdirSync(metrics)).toEqual(["libredi_storage.prom"]);
  });
});
