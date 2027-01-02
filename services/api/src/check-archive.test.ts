import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesystemArchive } from "@libredi/archive";
import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  describeFinding,
  prometheus,
  readArguments,
  run,
  summary,
  toGoOn,
} from "./check-archive.ts";
import { ArchiveReferences } from "./storage/archive-references.ts";

const MIB = 1024 * 1024;

describe("the command line of the check of the archive", () => {
  it("checks quickly by default, and reads at 20 MiB a second", () => {
    expect(readArguments([])).toEqual({
      part: "1/1",
      read: false,
      bytesPerSecond: 20 * MIB,
      after: undefined,
      until: undefined,
      orphans: false,
      database: undefined,
      json: false,
    });
    expect(readArguments(["--read", "--rate", "0"]).bytesPerSecond).toBeUndefined();
    expect(readArguments(["--rate", "0.5"]).bytesPerSecond).toBe(MIB / 2);
  });

  it("goes on inside a part, from whichever comes later", () => {
    const part = readArguments(["--part", "2/4"]);
    expect(part.after).toBe(`3fff${"f".repeat(60)}`);
    expect(part.until).toBe(`7fff${"f".repeat(60)}`);
    const inside = "5".repeat(64);
    expect(readArguments(["--part", "2/4", "--after", inside])).toMatchObject({
      after: inside,
      until: part.until,
    });
    expect(readArguments(["--part", "2/4", "--after", "0".repeat(64)]).after).toBe(part.after);
  });

  it("refuses what it does not know, and says where the options are", async () => {
    for (const args of [
      ["--remove"],
      ["--rate", "fast"],
      ["--rate", "-1"],
      ["--rate", ""],
      ["--part", "0/3"],
      ["--part", "4/3"],
      ["--part", "3"],
      ["--after", "abc"],
      ["--after", "f".repeat(64)],
      ["--part", "1/30", "--after", "5".repeat(64)],
      ["somewhere"],
    ]) {
      const said: string[] = [];
      const code = await run(args, {}, { out: () => {}, err: (line) => said.push(line) });
      expect(code, args.join(" ")).toBe(2);
      expect(said.join("\n"), args.join(" ")).toContain("See scripts/check-archive.sh --help.");
    }
    const said: string[] = [];
    expect(await run([], {}, { out: () => {}, err: (line) => said.push(line) })).toBe(2);
    expect(said.join("\n")).toContain("LIBREDI_DATABASE_URL is not set");
  });

  it("gives the command that goes on, with the options of the one that stopped", () => {
    const reached = "5".repeat(64);
    expect(toGoOn(["--read", "--part", "3/9", "--after", "4".repeat(64)], reached)).toBe(
      `scripts/check-archive.sh --read --part 3/9 --after ${reached}`,
    );
    expect(toGoOn([`--after=${"4".repeat(64)}`, "--json"], reached)).toBe(
      `scripts/check-archive.sh --json --after ${reached}`,
    );
  });

  it("quotes a name that is not of the archive, and says when it does not know who needs a file", () => {
    expect(describeFinding({ kind: "stray", path: "objects/a\nMISSING" }, [])).toBe(
      'stray      "objects/a\\nMISSING" is not a file of the archive',
    );
    const missing = { kind: "missing", sha256: "0".repeat(64), size: 10 } as const;
    expect(describeFinding(missing)).toContain("the messages that need it could not be read");
    expect(describeFinding(missing, [])).toContain("no message needs it");
  });

  it("gives its result to Prometheus, by part, without a time when it did not end", () => {
    const counts = { missing: 1, damaged: 2, unreadable: 0, orphans: 7 };
    const whole = prometheus(counts, { part: "1/1", read: false }, new Date(1_900_000_000_500));
    expect(whole.split("\n").filter((line) => !/^# (HELP|TYPE)/.test(line))).toEqual([
      "# check ",
      'libredi_archive_check_files{part="1/1",read="false",state="missing"} 1',
      'libredi_archive_check_files{part="1/1",read="false",state="damaged"} 2',
      'libredi_archive_check_files{part="1/1",read="false",state="unreadable"} 0',
      'libredi_archive_check_files{part="1/1",read="false",state="orphan"} 7',
      'libredi_archive_check_timestamp_seconds{part="1/1",read="false"} 1900000000',
      "",
    ]);
    const part = prometheus(counts, { part: "3/30", read: true }, undefined);
    expect(part).toContain("# check 3_of_30_read\n");
    expect(part).toContain('{part="3/30",read="true",state="damaged"} 2');
    expect(part).not.toContain("timestamp");
  });

  it("says plainly whether the archive is sound", () => {
    const counts = {
      objects: 10,
      bytes: 3 * MIB,
      references: 9,
      read: 0,
      missing: 0,
      damaged: 0,
      unreadable: 0,
      orphans: 0,
      orphanBytes: 0,
      recent: 1,
      planned: 0,
      strays: 0,
    };
    const all = { read: false, after: undefined, until: undefined, database: undefined };
    const sound = summary(counts, all);
    expect(sound).toContain("9 files the database refers to, 10 in the archive (3.0 MiB).");
    expect(sound).toContain("is there, with its size");
    expect(sound).not.toContain("NOT SOUND");
    expect(summary({ ...counts, missing: 2 }, all)).toContain("NOT SOUND: 2 missing");
    const part = { ...all, read: true, until: "5", database: "libredi_copy" };
    expect(summary(counts, part)).toContain("Database libredi_copy. Addresses up to 5 only.");
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("the check of an archive against PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let environment: string;
  let root: string;
  let archive: FilesystemArchive;
  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    environment = (
      await owner.query(
        "INSERT INTO api.environments (key, name) VALUES ('test', 'Test') RETURNING id",
      )
    ).rows[0].id;
    root = await mkdtemp(join(tmpdir(), "libredi-check-archive-"));
    archive = await FilesystemArchive.open(root);
  });
  afterAll(async () => {
    await owner?.end();
    await database?.drop();
    if (root) await rm(root, { recursive: true, force: true });
  });

  const check = async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(
      args,
      { LIBREDI_DATABASE_URL: database.url, LIBREDI_ARCHIVE_DIR: root },
      { out: (line) => void out.push(line), err: (line) => err.push(line) },
    );
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  /** Stores a file and records it, as a received message when asked. */
  const store = async (content: string, { message = false } = {}) => {
    const { sha256, size } = await archive.put(Buffer.from(content));
    await owner.query(
      "INSERT INTO api.archive_objects (sha256, size) VALUES (decode($1, 'hex'), $2)",
      [sha256, size],
    );
    if (!message) return { sha256, id: "" };
    const { rows } = await owner.query(
      `INSERT INTO api.messages (environment_id, direction, file_sha256, state)
        VALUES ($1, 'inbound', decode($2, 'hex'), 'received') RETURNING id`,
      [environment, sha256],
    );
    return { sha256, id: rows[0].id as string };
  };

  it("finds a sound archive sound, then tells what went wrong and who needs it", async () => {
    for (let i = 0; i < 30; i++) await store(`a file nobody touches ${i}`);
    const lost = await store("an order that will be lost", { message: true });
    const changed = await store("an order that will change", { message: true });
    const sound = await check("--read", "--rate", "0");
    expect(sound).toMatchObject({ code: 0, err: "" });
    expect(sound.out).toContain("32 files the database refers to, 32 in the archive");
    expect(sound.out).toContain("32 read and intact");

    await archive.remove(lost.sha256);
    const path = archive.pathOf(changed.sha256);
    await chmod(path, 0o640);
    await writeFile(path, "an order that has changed"); // as long as it was
    const quick = await check();
    expect(quick.code).toBe(3);
    expect(quick.out).toContain(
      `MISSING    ${lost.sha256} (1 KiB): received file of test ${lost.id}`,
    );
    expect(quick.out).not.toContain("DAMAGED");
    const slow = await check("--read", "--rate", "0");
    expect(slow.code).toBe(3);
    expect(slow.out).toContain(`DAMAGED    ${changed.sha256}`);
    expect(slow.out).toContain(`received file of test ${changed.id}`);
    expect(slow.out).toContain("NOT SOUND: 1 missing, 1 damaged, 0 unreadable.");

    const lines = (await check("--json")).out.split("\n").map((line) => JSON.parse(line));
    expect(lines).toEqual([
      {
        kind: "missing",
        sha256: lost.sha256,
        size: 26,
        referrers: [{ message: lost.id, environment: "test", as: "received file" }],
      },
      expect.objectContaining({ kind: "summary", references: 32, objects: 31, missing: 1 }),
    ]);
    // Each half finds its own.
    const halves = [await check("--part", "1/2"), await check("--part", "2/2")];
    expect(halves.map(({ code }) => code).sort()).toEqual([0, 3]);
    expect((await check("--after", lost.sha256)).code).toBe(0);

    await archive.put(Buffer.from("an order that will be lost"));
    await archive.put(Buffer.from("an order that will change"));
    expect((await check("--read", "--rate", "0")).code).toBe(0);
  });

  it("writes its result where it is told, and nothing when it could not check", async () => {
    const file = join(root, "metrics");
    const env = {
      LIBREDI_DATABASE_URL: database.url,
      LIBREDI_ARCHIVE_DIR: root,
      CHECK_ARCHIVE_METRICS: file,
    };
    const lost = await store("a file lost for the metrics");
    await archive.remove(lost.sha256);
    const quiet = { out: () => {}, err: () => {} };
    expect(await run([], env, quiet)).toBe(3);
    const written = await readFile(file, "utf8");
    expect(written).toContain('{part="1/1",read="false",state="missing"} 1');
    expect(written).toContain("libredi_archive_check_timestamp_seconds{");
    await archive.put(Buffer.from("a file lost for the metrics"));

    await rm(file);
    expect(await run(["--after", "5".repeat(64)], env, quiet)).toBe(2);
    expect(await run([], { ...env, LIBREDI_ARCHIVE_DIR: join(root, "gone") }, quiet)).toBe(2);
    await expect(readFile(file)).rejects.toThrow("ENOENT");
  });

  it("counts what nothing refers to, and removes nothing", async () => {
    const { sha256 } = await archive.put(randomBytes(3000));
    const planned = await archive.put(randomBytes(3000));
    await owner.query(
      "INSERT INTO worker.archive_removals (sha256, environment, planned_at) VALUES ($1, 'test', now())",
      [planned.sha256],
    );
    const found = await check();
    expect(found.code).toBe(0);
    expect(found.out).toContain("1 files stored in the last day that nothing refers to yet.");
    expect(found.out).toContain("1 files that retention is about to remove.");
    expect(found.out).not.toContain("orphan");
    expect(await archive.has(sha256)).toBe(true);
    expect(await archive.has(planned.sha256)).toBe(true);
  });

  it("pages through the references, and only reads", async () => {
    const many = Array.from({ length: 12_000 }, (_, i) =>
      createHash("sha256").update(`reference ${i}`).digest("hex"),
    );
    const other = await freshDatabase();
    const pool = new pg.Pool({ connectionString: other.url, max: 1 });
    try {
      await migrate({ connection: other.url });
      await pool.query(
        "INSERT INTO api.archive_objects (sha256, size) SELECT decode(s, 'hex'), 7 FROM unnest($1::text[]) s",
        [many],
      );
      // By the name of another database of the same server, as after a restore beside the first.
      const name = new URL(other.url).pathname.slice(1);
      const references = await ArchiveReferences.connect(database.url, name);
      try {
        const listed: string[] = [];
        for await (const { sha256, size } of references.list()) {
          expect(size).toBe(7);
          listed.push(sha256);
        }
        expect(listed).toEqual([...many].sort());
        expect(await references.standing(many[0] as string)).toEqual({ sha256: many[0], size: 7 });
        expect(await references.standing("0".repeat(64))).toBeUndefined();
      } finally {
        await references.close();
      }
    } finally {
      await pool.end();
      await other.drop();
    }
  });

  it("goes on when the database drops its connection, as it does when it restarts", async () => {
    const references = await ArchiveReferences.connect(database.url);
    try {
      await references.standing("0".repeat(64));
      await owner.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'libredi-check-archive'",
      );
      expect(await references.standing("0".repeat(64))).toBeUndefined();
    } finally {
      await references.close();
    }
  });

  it("does not take a database that knows nothing of the archive for a sound one", async () => {
    const empty = await freshDatabase();
    try {
      const name = new URL(empty.url).pathname.slice(1);
      const before = await check("--database", name);
      expect(before.code).toBe(2);
      expect(before.err).toContain("has not the tables of this version of Libredi");
      await migrate({ connection: empty.url });
      // Every file is old enough to have been recorded.
      const old = new Date(Date.now() - 3 * 86_400_000);
      for await (const { sha256 } of archive.list()) await utimes(archive.pathOf(sha256), old, old);
      const after = await check("--database", name);
      expect(after.code).toBe(2);
      expect(after.err).toContain("refers to no file at all");
      expect(after.out).toContain(`Database ${name}.`);
    } finally {
      await empty.drop();
    }
  });

  it("tells what it found when it cannot go to its end", async () => {
    // A file is missing, then the volume goes: not sound, whatever the rest is.
    const { sha256 } = await store("a file that will be lost first");
    await archive.remove(sha256);
    const out: string[] = [];
    const err: string[] = [];
    const stop = new AbortController();
    const code = await run(
      ["--json"],
      { LIBREDI_DATABASE_URL: database.url, LIBREDI_ARCHIVE_DIR: root },
      {
        out: (line) => {
          out.push(line);
          if (line.includes(sha256)) stop.abort();
        },
        err: (line) => err.push(line),
      },
      stop.signal,
    );
    await archive.put(Buffer.from("a file that will be lost first"));
    expect(code).toBe(3);
    expect(out.map((line) => JSON.parse(line).kind)).toContain("missing");
    expect(err.join("\n")).toContain("Not checked to the end.");
    expect(err.join("\n")).toContain("To go on: scripts/check-archive.sh --json --after");
  });

  it("says that it could not check, and where to go on, rather than that files are missing", async () => {
    await rename(join(root, "objects"), join(root, "gone"));
    try {
      await writeFile(join(root, "objects"), ""); // nothing can be made in its place either
      const failed = await check();
      expect(failed.code).toBe(2);
      expect(failed.out).toBe("");
      expect(failed.err).toContain("the archive");
    } finally {
      await rm(join(root, "objects"), { force: true });
      await rename(join(root, "gone"), join(root, "objects"));
    }
    const said: string[] = [];
    const stop = new AbortController();
    stop.abort();
    const code = await run(
      ["--after", "5".repeat(64)],
      { LIBREDI_DATABASE_URL: database.url, LIBREDI_ARCHIVE_DIR: root },
      { out: () => {}, err: (line) => said.push(line) },
      stop.signal,
    );
    expect(code).toBe(2);
    expect(said.join("\n")).toContain("stopped");
    expect(said.join("\n")).toContain(
      `To go on: scripts/check-archive.sh --after ${"5".repeat(64)}`,
    );
    const nowhere = await run(
      [],
      { LIBREDI_DATABASE_URL: "postgres://libredi@127.0.0.1:1/libredi", LIBREDI_ARCHIVE_DIR: root },
      { out: () => {}, err: (line) => said.push(line) },
    );
    expect(nowhere).toBe(2);
    expect(said.at(-2)).toContain("check-archive: the database:");
  });
});
