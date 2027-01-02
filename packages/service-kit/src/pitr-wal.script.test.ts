import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/*
 * scripts/pitr-wal.sh tells the other scripts of point-in-time recovery which files make up the log
 * of a history of the database (a timeline): a recovery starts a new one, and the files of the one it
 * left stay beside it, often with the same numbers. A file that is missing must be named, never
 * passed over: a recovery would stop there as if the log ended. The recoveries themselves are in
 * scripts/test-pitr.sh, on a real PostgreSQL.
 */

const script = fileURLToPath(new URL("../../../scripts/pitr-wal.sh", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "libredi-pitr-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const hex = (value: number) => value.toString(16).toUpperCase().padStart(8, "0");
/** `2:5` is file 5 of timeline 2, as PostgreSQL names it. */
const nameOf = (file: string) => {
  const [timeline = 0, number = 0] = file.split(":").map(Number);
  return `${hex(timeline)}${hex(Math.floor(number / 256))}${hex(number % 256)}`;
};

interface Repository {
  /** The files of the log, each with its hash. */
  files?: string[];
  /** Files of the log without their hash. */
  bare?: string[];
  /** Timeline, then the lines of its history: where each timeline before it was left. */
  histories?: Record<number, { left: [number, string][]; began: number }>;
}

let made = 0;
function repository({ files = [], bare = [], histories = {} }: Repository): string {
  const root = join(folder, String(made++));
  mkdirSync(join(root, "7/wal"), { recursive: true });
  mkdirSync(join(root, "7/timelines"));
  for (const file of [...files, ...bare])
    writeFileSync(join(root, "7/wal", `${nameOf(file)}.zst.age`), "");
  for (const file of files) writeFileSync(join(root, "7/wal", `${nameOf(file)}.sha256`), "");
  for (const [timeline, { left, began }] of Object.entries(histories)) {
    const lines = left.map(([parent, position]) => `${parent}\t${position}\tno recovery target\n`);
    writeFileSync(
      join(root, "7/timelines", `${hex(Number(timeline))}.history`),
      `${lines.join("\n")}# began ${began}\n`,
    );
  }
  return root;
}

function ask(root: string, ...args: string[]) {
  const result = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, LIBREDI_PITR_REPOSITORY: root },
  });
  return { status: result.status, lines: result.stdout.split("\n").filter((line) => line !== "") };
}
const chain = (root: string, timeline: number, from: string) =>
  ask(root, "chain", "7", String(timeline), nameOf(from));
const names = (...files: string[]) => files.map(nameOf);

/** Timeline 2 left 1 in file 5; timeline 3 left 2 at the start of file 7. */
const histories = {
  2: { left: [[1, "0/5004518"]] as [number, string][], began: 1000 },
  3: {
    left: [
      [1, "0/5004518"],
      [2, "0/7000000"],
    ] as [number, string][],
    began: 2000,
  },
};
const first = ["1:2", "1:3", "1:4", "1:5", "1:6", "1:7", "1:8"];

describe("pitr-wal.sh chain", () => {
  it("gives every file of a timeline, from the one asked for", () => {
    expect(chain(repository({ files: first }), 1, "1:6")).toEqual({
      status: 0,
      lines: names("1:6", "1:7", "1:8"),
    });
  });

  it("goes from one timeline to the next where it was left, not to the files of the same number", () => {
    const root = repository({
      files: [...first, "2:5", "2:6", "2:7", "3:7", "3:8"],
      histories,
    });
    expect(chain(root, 3, "1:3")).toEqual({
      status: 0,
      lines: names("1:3", "1:4", "2:5", "2:6", "3:7", "3:8"),
    });
    expect(chain(root, 2, "1:4").lines).toEqual(names("1:4", "2:5", "2:6", "2:7"));
  });

  it("names a missing file, even when the timeline that was left has one of that number", () => {
    const root = repository({ files: [...first, "2:5", "2:7"], histories });
    expect(chain(root, 2, "1:4")).toEqual({ status: 3, lines: names("1:4", "2:5", "2:6") });
  });

  it("names the file a timeline begins in, when files after it are there", () => {
    const root = repository({ files: [...first, "2:6"], histories });
    expect(chain(root, 2, "1:4")).toEqual({ status: 3, lines: names("1:4", "2:5") });
  });

  it("ends with the file of the timeline that was left, when nothing of the new one is archived", () => {
    expect(chain(repository({ files: first, histories }), 2, "1:4")).toEqual({
      status: 0,
      lines: names("1:4", "1:5"),
    });
  });

  it("never answers that an empty log is whole", () => {
    expect(chain(repository({}), 1, "1:2")).toEqual({ status: 3, lines: names("1:2") });
    expect(chain(repository({ files: first }), 1, "1:9")).toEqual({
      status: 3,
      lines: names("1:9"),
    });
  });

  it("does not count a file without its hash, which could not be taken back", () => {
    const root = repository({ files: ["1:2", "1:4"], bare: ["1:3"] });
    expect(chain(root, 1, "1:2")).toEqual({ status: 3, lines: names("1:2", "1:3") });
  });

  it("fails, with another status, on a timeline whose history is not there", () => {
    expect(chain(repository({ files: first }), 2, "1:2")).toEqual({ status: 1, lines: [] });
  });

  it("counts past a log of 256 files", () => {
    const files = Array.from({ length: 6 }, (_, index) => `1:${253 + index}`);
    expect(chain(repository({ files }), 1, "1:253")).toEqual({ status: 0, lines: names(...files) });
  });
});

describe("pitr-wal.sh at and on", () => {
  const root = repository({ files: first, histories });

  it.each([
    ["999", "1"],
    ["1000", "2"],
    ["1999", "2"],
    ["2000", "3"],
    ["latest", "3"],
  ])("gives the timeline in use at %s: %s", (time, timeline) => {
    expect(ask(root, "at", "7", time)).toEqual({ status: 0, lines: [timeline] });
  });

  it.each([
    ["3", "1", "0/5000000", 0],
    ["3", "1", "0/5004518", 0],
    ["3", "1", "0/5004519", 1],
    ["3", "2", "0/6FFFFFF", 0],
    ["3", "2", "0/7000001", 1],
    ["3", "3", "1/0", 0],
    ["2", "3", "0/8000000", 1],
    ["1", "1", "FF/0", 0],
  ])(
    "says whether timeline %s holds what timeline %s did at %s",
    (timeline, of, position, status) => {
      expect(ask(root, "on", "7", timeline, of, position).status).toBe(status);
    },
  );
});
