import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/*
 * scripts/prune-backups.sh on folders laid out as scripts/backup.sh leaves them: which backups go,
 * which stay and why, and each state in which nothing may go. Real files, real checksums.
 */

const script = fileURLToPath(new URL("../../../scripts/prune-backups.sh", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "libredi-prune-backups-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const backups = join(folder, "backups");
beforeEach(() => {
  rmSync(backups, { recursive: true, force: true });
  mkdirSync(backups);
});

const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY - 3_600_000);
const day = (date: Date) => date.toISOString().slice(0, 10);

interface Made {
  name?: string;
  files?: string[];
  created?: string;
  objects?: number;
}
/** A backup made so many days ago, as backup.sh leaves it: its list of checksums comes last. */
function backup(
  daysAgo: number,
  { files = ["archive.tar.age"], ...given }: Made = {},
  ended = true,
) {
  const name = given.name ?? `libredi-${day(at(daysAgo))}`;
  const created = given.created ?? `${at(daysAgo).toISOString().slice(0, 19)}Z`;
  const path = join(backups, name);
  mkdirSync(path);
  const contents: Record<string, string> = {
    "backup.txt": `Libredi backup\n${created === "" ? "" : `created: ${created}\n`}archive objects: ${given.objects ?? (files.includes("archive.tar.age") ? 3 : 0)}\n`,
  };
  for (const file of ["database.dump.age", "roles.sql.age", ...files]) {
    contents[file] = `${file} of ${name}`;
  }
  let sums = "";
  for (const [file, content] of Object.entries(contents)) {
    writeFileSync(join(path, file), content);
    sums += `${createHash("sha256").update(content).digest("hex")}  ${file}\n`;
  }
  if (ended) writeFileSync(join(path, "SHA256SUMS"), sums);
  return name;
}
function prune(...args: string[]) {
  const result = spawnSync("sh", [script, "--backups", backups, ...args], { encoding: "utf8" });
  return { status: result.status, out: result.stdout, err: result.stderr };
}
const left = () => readdirSync(backups).sort();

describe("scripts/prune-backups.sh", () => {
  it("removes what is past the days to keep, once told to, and says it first", () => {
    const old = [60, 50, 40].map((age) => backup(age));
    const recent = [20, 10, 1, 0].map((age) => backup(age));
    const all = left();
    const shown = prune("--keep-last", "2");
    expect(shown).toMatchObject({ status: 0, err: "" });
    for (const name of old) expect(shown.out).toContain(`would remove ${name}, `);
    expect(shown.out).toContain(`would keep ${recent[0]}: of the last 30 days`);
    expect(shown.out).toContain(`would keep ${recent[3]}: one of the 2 newest`);
    expect(shown.out).toContain("Nothing was changed: 3 would go");
    expect(left()).toEqual(all);

    const done = prune("--keep-last", "2", "--yes");
    expect(done).toMatchObject({ status: 0, err: "" });
    expect(done.out).toMatch(/3 removed \(\d+ MiB\), 4 kept, the newest whole and 0 days old\n$/);
    expect(left()).toEqual([...recent].sort());
    // Again: nothing is left to do.
    expect(prune("--yes").out).toContain("0 removed");
  });

  it("goes by the date a backup gives, not by that of its folder", () => {
    const old = backup(90);
    const recent = [1, 0].map((age) => backup(age));
    // A copy made today, and a recent one whose folder looks old.
    utimesSync(join(backups, old), new Date(), new Date());
    utimesSync(join(backups, recent[0] as string), at(400), at(400));
    expect(prune("--keep-last", "1", "--yes").status).toBe(0);
    expect(left()).toEqual([...recent].sort());
  });

  it("keeps the newest whatever their age, and the last of each month when asked", () => {
    for (const age of [0, 40, 80, 120]) backup(age);
    expect(prune("--yes").out).toContain("0 removed (0 MiB), 4 kept");
    // Two in one month, long ago: the last of them stays.
    const months = (n: number, date: number) => {
      const then = new Date();
      then.setUTCMonth(then.getUTCMonth() - n, date);
      return Math.floor((Date.now() - then.getTime()) / DAY);
    };
    rmSync(backups, { recursive: true });
    mkdirSync(backups);
    const first = backup(months(4, 3));
    const last = backup(months(4, 27));
    const before = backup(months(8, 15));
    const today = backup(0);
    const run = prune("--keep-last", "1", "--keep-months", "6");
    expect(run.out).toContain(`would keep ${last}: the last of its month`);
    expect(run.out).toContain(`would remove ${first}, `);
    expect(run.out).toContain(`would remove ${before}, `);
    expect(run.out).toContain(`would keep ${today}: `);
  });

  it("keeps the newest backup that has what the later ones lack", () => {
    const older = backup(70);
    const withArchive = backup(60);
    const without = [50, 1, 0].map((age) => backup(age, { files: [] }));
    const run = prune("--keep-last", "1", "--yes");
    expect(run.status).toBe(0);
    expect(left()).toEqual([withArchive, without[1], without[2]].sort());
    expect(existsSync(join(backups, older))).toBe(false);
  });

  it("takes an archive without an object for none: its disk was not there", () => {
    const withArchive = backup(60);
    for (const age of [50, 1, 0]) backup(age, { objects: 0 });
    expect(prune("--keep-last", "1", "--yes").status).toBe(0);
    expect(left()).toContain(withArchive);
    expect(left()).toHaveLength(3);
  });

  it("says, the night it happens, that the archive lost most of its files", () => {
    backup(2, { objects: 50_000 });
    backup(1, { objects: 3 });
    const lost = prune("--yes");
    expect(lost.status).toBe(0);
    expect(lost.err).toMatch(
      /WARNING: the newest backup, .* has 3 files of the archive, .* has 50000/,
    );
    // The night after, it was said; and a retention that removes a part of them is nothing to say.
    backup(0, { objects: 2 });
    expect(prune("--yes").err).toBe("");
    rmSync(backups, { recursive: true });
    mkdirSync(backups);
    backup(1, { objects: 50_000 });
    backup(0, { objects: 30_000 });
    expect(prune("--yes").err).toBe("");
  });

  it("works on a folder given as a link to another disk", () => {
    backup(90);
    backup(0);
    const link = join(folder, "link-to-backups");
    symlinkSync(backups, link);
    const result = spawnSync("sh", [script, "--backups", link, "--keep-last", "1", "--yes"]);
    expect(result.status).toBe(0);
    expect(left()).toHaveLength(1);
  });

  it("removes nothing once backups have stopped: the old ones are all there is", () => {
    for (const age of [90, 60, 40]) backup(age);
    const all = left();
    const run = prune("--keep-last", "1", "--yes");
    expect(run.status).toBe(1);
    expect(run.err).toContain("is 40 days old: backups have stopped, so nothing is removed");
    expect(left()).toEqual(all);
    expect(prune("--keep-last", "1", "--max-age", "41", "--yes").status).toBe(0);
    expect(left()).toHaveLength(1);
  });

  it.each([
    ["is cut short", (path: string) => writeFileSync(join(path, "database.dump.age"), "cut")],
    ["lost a file", (path: string) => rmSync(join(path, "archive.tar.age"))],
    [
      "lists no database",
      (path: string) => {
        const sums = readFileSync(join(path, "SHA256SUMS"), "utf8");
        writeFileSync(join(path, "SHA256SUMS"), sums.replace(/^.*database\.dump.*\n/m, ""));
      },
    ],
    [
      "counts an archive that it does not have",
      (path: string) => {
        rmSync(join(path, "archive.tar.age"));
        const sums = readFileSync(join(path, "SHA256SUMS"), "utf8");
        writeFileSync(join(path, "SHA256SUMS"), sums.replace(/^.*archive\.tar.*\n/m, ""));
      },
    ],
  ])("removes nothing when the newest %s", (_what, damage) => {
    for (const age of [90, 60]) backup(age);
    damage(join(backups, backup(0)));
    const all = left();
    const run = prune("--keep-last", "1", "--yes");
    expect(run.status).toBe(1);
    expect(run.err).toContain("nothing is removed");
    expect(left()).toEqual(all);
  });

  it("leaves what backup.sh did not make or did not end, and what has no date", () => {
    const old = backup(90);
    backup(0);
    backup(80, { name: "unfinished" }, false);
    backup(80, { name: "no-date", created: "" });
    backup(80, { name: "odd-date", created: "yesterday-ish" });
    backup(80, { name: "from-the-future", created: "2999-01-01T00:00:00Z" });
    backup(80, { name: "an old one " });
    mkdirSync(join(backups, "photos"));
    writeFileSync(join(backups, "photos/backup.txt"), "my own\n");
    writeFileSync(join(backups, "notes.txt"), "keep me\n");
    const elsewhere = join(folder, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(elsewhere, join(backups, "link"));
    const run = prune("--keep-last", "1", "--yes");
    expect(run.status).toBe(0);
    expect(run.err).toMatch(/unfinished is being made, or did not end \(\d+ MiB; .*\): it is left/);
    expect(run.err).toContain('"an old one " has a name with more than letters');
    expect(run.err).toContain("no-date does not say when it was made: it is left");
    expect(run.err).toContain('odd-date does not say when it was made ("yesterday-ish")');
    expect(run.err).toContain("from-the-future does not say when it was made");
    expect(run.err).not.toContain("photos");
    const now = left();
    expect(now).not.toContain(old);
    for (const name of [
      "unfinished",
      "no-date",
      "odd-date",
      "from-the-future",
      "photos",
      "link",
      "an old one ",
    ]) {
      expect(now).toContain(name);
    }
    expect(now).toContain("notes.txt");
  });

  it.skipIf(process.getuid?.() === 0)(
    "says which folder it cannot read, and not that of a disk",
    () => {
      backup(0);
      const theirs = join(backups, backup(90, { name: "theirs" }));
      mkdirSync(join(backups, "lost+found"), { mode: 0o000 });
      chmodSync(theirs, 0o000);
      const run = prune("--keep-last", "1", "--yes");
      chmodSync(theirs, 0o700);
      chmodSync(join(backups, "lost+found"), 0o700);
      expect(run.status).toBe(0);
      expect(run.err).toBe("prune-backups: theirs cannot be read: it is left\n");
    },
  );

  it("ends the removal that a run before it had begun, and removes what is not writable", () => {
    const old = backup(90);
    backup(0);
    mkdirSync(join(backups, ".libredi-removing-2020-01-01"));
    writeFileSync(join(backups, ".libredi-removing-2020-01-01/database.dump.age"), "half");
    // The folders of an archive that is not encrypted keep the modes of the archive.
    const objects = join(backups, old, "archive-objects");
    mkdirSync(objects);
    writeFileSync(join(objects, "ab"), "an object");
    chmodSync(objects, 0o555);
    expect(prune("--keep-last", "1").status).toBe(0);
    expect(left()).toContain(".libredi-removing-2020-01-01");
    expect(prune("--keep-last", "1", "--yes")).toMatchObject({ status: 0, err: "" });
    expect(left()).toHaveLength(1);
  });

  it("refuses to run twice at once, an empty folder, and a wrong command line", () => {
    expect(prune().err).toContain("no backup of scripts/backup.sh in");
    backup(0);
    const held = spawnSync("flock", [backups, "sh", script, "--backups", backups], {
      encoding: "utf8",
    });
    expect(held.status).toBe(1);
    expect(held.stderr).toContain("another run is at work");
    for (const args of [
      ["--keep-days", "0"],
      ["--keep-days", "030"],
      ["--keep-last", "x"],
      ["--max-age"],
      ["--keep"],
    ]) {
      const run = prune(...args);
      expect(run.status).toBe(2);
      expect(run.err).toContain(args[0]);
      expect(run.err).toContain("Usage: scripts/prune-backups.sh");
    }
  });
});
