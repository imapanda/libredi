import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { BackupOptions, Run, Tree } from "./backup-stub.testing.ts";
import {
  createWorld,
  flipByte,
  identityText,
  isRoot,
  makeArchive,
  makeBackup,
  objectRel,
  objectTree,
  referencedObjects,
  restoredDatabase,
  seal,
  sha256,
  snapshot,
  tarList,
  toolsPresent,
  touchedDatabase,
  truncate,
} from "./backup-stub.testing.ts";

/*
 * scripts/restore.sh and scripts/verify-backup.sh refuse damaged, forged or incomplete backups, and
 * restore.sh changes nothing when it does. docker is a stand-in (backup-stub.testing.ts) that logs
 * its calls and keeps what the database tools received: each refusal is checked by its exit
 * status, its message, and that nothing reached the database or the archive folder.
 */

// Each test starts some twenty processes.
vi.setConfig({ testTimeout: 30_000 });

const w = createWorld("libredi-restore-refusals-");
afterAll(() => w.remove());
const pub = `${w.key}.pub`;
const SCRIPTS = ["restore.sh", "verify-backup.sh"] as const;
type Script = (typeof SCRIPTS)[number];

interface Options {
  /** The signer's public key; `null`: none given. */
  signer?: string | null;
  identity?: string;
  extra?: string[];
  env?: Record<string, string>;
}
function go(script: Script, dir: string, o: Options = {}): Run {
  const args = [dir];
  if (o.signer !== null) args.push("--signer", o.signer ?? pub);
  if (o.identity !== undefined) args.push("--identity", o.identity);
  if (script === "restore.sh") args.push("--no-advance", "--yes");
  return w.run(script, [...args, ...(o.extra ?? [])], o.env);
}
function identity(name: string): string {
  const path = join(w.fresh("identity"), "identity.txt");
  writeFileSync(path, identityText(name));
  return path;
}
const mine = identity("alpha");

/** A refusal: exit 1, its message, and nothing of the backup reached a database. */
function refused(run: Run, message: string): void {
  expect(run.status).toBe(1);
  expect(run.stderr).toContain(message);
  expect(touchedDatabase(run.calls)).toBe(false);
}

describe.skipIf(!toolsPresent)("restore.sh and verify-backup.sh", () => {
  describe.each(SCRIPTS)("%s", (script) => {
    it("goes on with a sound plaintext backup", () => {
      const run = go(script, makeBackup(w));
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(run.calls.some(restoredDatabase)).toBe(true);
    });

    it("goes on with a sound encrypted backup, given its identity", () => {
      const run = go(script, makeBackup(w, { age: "alpha" }), { identity: mine });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
    });

    const damage: Array<[string, BackupOptions, (dir: string) => void, string]> = [
      ["a byte flipped in database.dump", {}, (d) => flipByte(join(d, "database.dump")), "damaged"],
      ["a byte flipped in roles.sql", {}, (d) => flipByte(join(d, "roles.sql")), "damaged"],
      ["a byte flipped in backup.txt", {}, (d) => flipByte(join(d, "backup.txt")), "damaged"],
      ["database.dump truncated", {}, (d) => truncate(join(d, "database.dump")), "damaged"],
      ["roles.sql missing", {}, (d) => rmSync(join(d, "roles.sql")), "damaged"],
      ["database.dump missing", {}, (d) => rmSync(join(d, "database.dump")), "not a backup of"],
      [
        "a byte flipped in database.dump.age",
        { age: "alpha" },
        (d) => flipByte(join(d, "database.dump.age")),
        "damaged",
      ],
      [
        "database.dump.age truncated",
        { age: "alpha" },
        (d) => truncate(join(d, "database.dump.age")),
        "damaged",
      ],
      [
        "roles.sql.age missing",
        { age: "alpha" },
        (d) => rmSync(join(d, "roles.sql.age")),
        "damaged",
      ],
    ];
    it.each(damage)("refuses %s, before any call", (_name, options, hurt, message) => {
      const dir = makeBackup(w, options);
      hurt(dir);
      const run = go(script, dir, { identity: mine });
      refused(run, message);
      expect(run.calls).toEqual([]);
    });

    describe("where the backup comes from", () => {
      const refusals: Array<[string, () => { dir: string; signer: string | null }, string]> = [
        [
          "a signature of another key",
          () => ({ dir: makeBackup(w), signer: `${w.otherKey}.pub` }),
          "signature does not match",
        ],
        [
          "a backup that is not signed",
          () => ({ dir: makeBackup(w, { signWith: null }), signer: pub }),
          "not signed",
        ],
        [
          "checksums edited after signing, with the file they list",
          () => {
            const dir = makeBackup(w);
            const signature = readFileSync(join(dir, "SHA256SUMS.sig"));
            writeFileSync(join(dir, "database.dump"), "a forged dump\n");
            seal(dir, null);
            writeFileSync(join(dir, "SHA256SUMS.sig"), signature);
            return { dir, signer: pub };
          },
          "signature",
        ],
        [
          "the private key given as the signer",
          () => ({ dir: makeBackup(w), signer: w.key }),
          "private key",
        ],
        [
          "a signer file that does not exist",
          () => ({ dir: makeBackup(w), signer: join(w.folder, "none.pub") }),
          "cannot read the signer",
        ],
      ];
      it.each(refusals)("refuses %s", (_name, make, message) => {
        const { dir, signer } = make();
        const run = go(script, dir, { signer });
        refused(run, message);
        expect(run.calls).toEqual([]);
      });

      // As root, chmod 000 does not stop a read.
      it.skipIf(isRoot)("refuses a signer file that cannot be read", () => {
        const unreadable = join(w.fresh("signer"), "signer.pub");
        writeFileSync(unreadable, readFileSync(pub));
        chmodSync(unreadable, 0o000);
        const run = go(script, makeBackup(w), { signer: unreadable });
        refused(run, "cannot read the signer");
        expect(run.calls).toEqual([]);
      });
    });

    describe("an encrypted backup", () => {
      it("refuses to go on without --identity", () => {
        refused(go(script, makeBackup(w, { age: "alpha" })), "--identity");
      });

      it("refuses an identity file that does not exist", () => {
        const run = go(script, makeBackup(w, { age: "alpha" }), {
          identity: join(w.folder, "none"),
        });
        refused(run, "cannot read the identity file");
      });

      it("refuses the identity of another key, and the database is not restored", () => {
        const run = go(script, makeBackup(w, { age: "alpha" }), { identity: identity("beta") });
        expect(run.status).toBe(1);
        expect(run.stderr).toContain("decrypting");
        expect(run.calls.some(restoredDatabase)).toBe(false);
        if (script === "restore.sh") {
          expect(run.stderr).toContain("nothing was changed");
          expect(touchedDatabase(run.calls)).toBe(false);
        }
      });

      // Its checksums were written after the cut, and signed: only decrypting can tell.
      it("refuses a truncated .age file that its signed checksums list", () => {
        const dir = makeBackup(w, {
          age: "alpha",
          beforeSeal: (d) => truncate(join(d, "database.dump.age")),
        });
        const run = go(script, dir, { identity: mine });
        expect(run.status).toBe(1);
        expect(run.stderr).toContain("decrypting database.dump");
        if (script === "restore.sh") {
          expect(run.stderr).toContain("nothing was changed");
          expect(touchedDatabase(run.calls)).toBe(false);
        }
      });
    });
  });
});

describe.skipIf(!toolsPresent)("restore.sh refuses the archive objects of a backup", () => {
  const one = objectTree(["one"]);
  const hash = sha256("one");
  const cases: Array<[string, Tree, string]> = [
    [
      "bytes that do not match their name",
      { files: { [objectRel("one")]: "not one" } },
      "damaged or misplaced",
    ],
    [
      "an object in a folder that is not its own",
      { files: { [`ab/cd/${hash}`]: "one" } },
      "damaged or misplaced",
    ],
    ["an object at the top of objects/", { files: { [hash]: "one" } }, "damaged or misplaced"],
    [
      "a symbolic link",
      { files: one.files, links: { [objectRel("two")]: "../../../../outside" } },
      "links or special files",
    ],
  ];
  describe.each([
    ["plaintext", undefined],
    ["encrypted", "alpha"],
  ] as const)("%s", (_mode, age) => {
    it.each(cases)("%s", (_name, tree, message) => {
      const backup = makeBackup(w, { tree, ...(age === undefined ? {} : { age }) });
      const archive = makeArchive(w, { intact: ["kept"] });
      const [before, backupBefore] = [snapshot(archive), snapshot(backup)];
      const run = go("restore.sh", backup, { identity: mine, extra: ["--archive", archive] });
      refused(run, message);
      expect(snapshot(archive)).toEqual(before);
      expect(snapshot(backup)).toEqual(backupBefore);
    });
  });
});

describe.skipIf(!toolsPresent)("verify-backup.sh and the archive objects", () => {
  // The objects are checked in the throwaway container (hash, folder, links, the objects the
  // database refers to): the host hands them over, and acts on what the container reports.
  const tree: Tree = {
    ...objectTree(["one"]),
    links: { [objectRel("two")]: "../../../../outside" },
  };

  it("hands the plaintext objects, links included, to the container", () => {
    const run = go("verify-backup.sh", makeBackup(w, { tree }));
    expect(run.status).toBe(0);
    const [sent] = run.kept("sh");
    expect(tarList(sent ?? Buffer.alloc(0))).toEqual(
      expect.arrayContaining([
        `archive-objects/${objectRel("one")}`,
        `archive-objects/${objectRel("two")}`,
      ]),
    );
  });

  it("hands the decrypted archive of an encrypted backup to the container", () => {
    const run = go("verify-backup.sh", makeBackup(w, { tree, age: "alpha" }), { identity: mine });
    expect(run.status).toBe(0);
    const [sent] = run.kept("sh");
    expect(tarList(sent ?? Buffer.alloc(0))).toContain(`objects/${objectRel("one")}`);
  });

  const reports: Array<[string, Record<string, string>, string]> = [
    [
      "a damaged object",
      { STUB_ARCHIVE_OUT: "damaged abc\nobjects 1\nreferenced 0" },
      "1 damaged archive objects",
    ],
    [
      "an object the database refers to that is not there",
      { STUB_ARCHIVE_OUT: "missing abc\nobjects 1\nreferenced 0" },
      "1 objects the database refers to are not in the backup",
    ],
    [
      "a count of references that differs",
      { STUB_ARCHIVE_OUT: "objects 1\nreferenced 7" },
      "could not all be listed",
    ],
    ["a check that cannot run", { STUB_FAIL: "archive-check" }, "the archive could not be checked"],
  ];
  it.each(reports)("fails on %s in the container", (_name, env, message) => {
    const run = go("verify-backup.sh", makeBackup(w, { tree: objectTree(["one"]) }), { env });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(message);
  });

  it("writes the time of the check only when the backup restores", () => {
    const metrics = w.fresh("metrics");
    const good = go("verify-backup.sh", makeBackup(w), { extra: ["--metrics", metrics] });
    expect(good.status).toBe(0);
    const text = readFileSync(join(metrics, "libredi_backup_verify.prom"), "utf8");
    const seconds = Number(/libredi_backup_last_verified_timestamp_seconds (\d+)/.exec(text)?.[1]);
    expect(Math.abs(seconds - Date.now() / 1000)).toBeLessThan(60);

    const failing = w.fresh("metrics");
    const dir = makeBackup(w);
    flipByte(join(dir, "database.dump"));
    expect(go("verify-backup.sh", dir, { extra: ["--metrics", failing] }).status).toBe(1);
    expect(readdirSync(failing)).toEqual([]);
  });

  it("refuses a metrics folder that does not exist, before any call", () => {
    const run = go("verify-backup.sh", makeBackup(w), {
      extra: ["--metrics", join(w.folder, "none")],
    });
    refused(run, "cannot write in the metrics folder");
    expect(run.calls).toEqual([]);
  });
});

describe.skipIf(!toolsPresent)("restore.sh before it changes anything", () => {
  const restore = (dir: string, extra: string[] = [], env: Record<string, string> = {}) =>
    w.run(
      "restore.sh",
      [
        dir,
        "--signer",
        pub,
        ...(extra.includes("--advance-numbering") ? [] : ["--no-advance"]),
        ...extra,
      ],
      env,
    );
  const identityOf = ["--identity", mine];

  describe.each([
    ["plaintext", undefined],
    ["encrypted", "alpha"],
  ] as const)("%s backup", (_mode, age) => {
    it("asks for --yes, and runs nothing, without it", () => {
      const options = age === undefined ? {} : { age };
      const run = restore(makeBackup(w, options), age === undefined ? [] : identityOf);
      expect(run.status).toBe(2);
      expect(run.stderr).toContain("REPLACES");
      expect(run.stderr).toContain("--yes");
      expect(touchedDatabase(run.calls)).toBe(false);
    });
  });

  it("refuses to run with neither --signer nor --unsigned", () => {
    const run = w.run("restore.sh", [makeBackup(w), "--no-advance", "--yes"]);
    refused(run, "give the public key of the server that signed the backup");
    expect(run.calls).toEqual([]);
  });

  it("restores an unsigned backup with --unsigned", () => {
    const run = w.run("restore.sh", [
      makeBackup(w, { signWith: null }),
      "--unsigned",
      "--no-advance",
      "--yes",
    ]);
    expect(run.status).toBe(0);
    expect(run.calls.some(restoredDatabase)).toBe(true);
  });

  it("refuses while the SFTP gateway runs, with nothing changed", () => {
    const run = restore(makeBackup(w, { sftpgo: true }), ["--yes"], {
      STUB_RUNNING: "sftp-gateway",
    });
    refused(run, "the SFTP gateway runs");
  });

  it("restores the database of the SFTP gateway when it does not run", () => {
    const run = restore(makeBackup(w, { sftpgo: true }), ["--yes"]);
    expect(run.status).toBe(0);
    expect(
      run.calls.some((call) => call.includes("pg_restore") && call.includes("--dbname=sftpgo")),
    ).toBe(true);
  });

  it("stops when the roles cannot be created, before pg_restore", () => {
    const run = restore(makeBackup(w), ["--yes"], { STUB_FAIL: "roles-restore" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("creating the roles");
    expect(run.stderr).toContain("the data is as it was before");
    expect(run.calls.some(restoredDatabase)).toBe(false);
  });

  // The flags that make each step all or nothing.
  const flags: Array<[string, RegExp, string]> = [
    ["the roles in one transaction", / psql .*--single-transaction/, "--single-transaction"],
    [
      "the roles stopping at the first error",
      / psql .*--single-transaction/,
      "--set=ON_ERROR_STOP=1",
    ],
    ["the database in one transaction", /^compose exec .* pg_restore /, "--single-transaction"],
    ["the database stopping at the first error", /^compose exec .* pg_restore /, "--exit-on-error"],
  ];
  it.each(flags)("restores %s", (_name, pattern, flag) => {
    const run = restore(makeBackup(w), ["--yes"]);
    const call = run.calls.find((line) => pattern.test(line));
    expect(call).toContain(flag);
    const order = run.calls.map((line) =>
      / psql .*--single-transaction/.test(line) ? "roles" : restoredDatabase(line) ? "data" : "",
    );
    expect(order.filter((step) => step !== "")).toEqual(["roles", "data"]);
  });

  // A message whose file is gone can be neither read, sent again nor replayed (#610).
  describe("the objects that the database of the backup refers to", () => {
    const env = { STUB_REFERENCED: referencedObjects(["one", "two", "three"]) };
    describe.each([
      ["plaintext", undefined],
      ["encrypted", "alpha"],
    ] as const)("%s backup", (_mode, age) => {
      const go3 = (archive: string, extra: string[] = []) =>
        restore(
          makeBackup(w, { tree: objectTree(["one"]), ...(age === undefined ? {} : { age }) }),
          ["--archive", archive, "--yes", ...extra, ...(age === undefined ? [] : identityOf)],
          env,
        );

      it("refuses when some are neither in the backup nor intact in the archive", () => {
        const archive = makeArchive(w, { intact: ["two"], damaged: ["three"] });
        const before = snapshot(archive);
        const run = go3(archive);
        refused(run, "1 objects the database of the backup refers to");
        expect(run.stderr).toContain(sha256("three"));
        expect(run.stderr).not.toContain(sha256("two"));
        expect(run.stderr).toContain("nothing was changed");
        expect(snapshot(archive)).toEqual(before);
      });

      it("restores when the archive has those that the backup lacks", () => {
        const run = go3(makeArchive(w, { intact: ["two", "three"] }));
        expect(run).toMatchObject({ status: 0, stderr: "" });
      });

      it("restores without them, and says so, with --allow-missing-objects", () => {
        const run = go3(makeArchive(w, {}), ["--allow-missing-objects"]);
        expect(run.status).toBe(0);
        expect(run.stderr).toContain("2 objects the database of the backup refers to");
        expect(run.stderr).toContain("are lost");
      });
    });

    it("says that nothing checks them without --archive", () => {
      const run = restore(makeBackup(w), ["--yes"], env);
      expect(run.status).toBe(0);
      expect(run.stderr).toContain("--archive is not given");
      expect(run.stderr).toContain("the 3 objects");
    });

    it("refuses a dump it cannot read, before anything changes", () => {
      const run = restore(makeBackup(w), ["--yes"], { STUB_FAIL: "dump-read" });
      refused(run, "reading the dump of the database failed: nothing was changed");
    });

    it("refuses the dump of the SFTP gateway that cannot be read, before anything changes", () => {
      const run = restore(makeBackup(w, { sftpgo: true }), ["--yes"], { STUB_FAIL: "sftpgo-read" });
      refused(run, "reading sftpgo.dump failed: nothing was changed");
    });

    // As root, chmod 000 does not stop a read.
    it.skipIf(isRoot)("counts an object of the archive that cannot be read as missing", () => {
      const archive = makeArchive(w, { intact: ["two", "three"] });
      chmodSync(join(archive, "objects", objectRel("two")), 0o000);
      const backup = makeBackup(w, { tree: objectTree(["one"]) });
      const refusal = restore(backup, ["--archive", archive, "--yes"], env);
      refused(refusal, "1 objects the database of the backup refers to");
      const extra = ["--archive", archive, "--allow-missing-objects", "--yes"];
      expect(restore(backup, extra, env).status).toBe(0);
    });

    it("refuses when it cannot tell which they are", () => {
      const renamed = env.STUB_REFERENCED.replace("(sha256,", "(digest,");
      const run = restore(makeBackup(w), ["--yes"], { STUB_REFERENCED: renamed });
      refused(run, "cannot tell which objects");
    });

    it("reads them in another order of the columns, and through the whole dump", () => {
      const swapped = `COPY api.archive_objects (size, sha256) FROM stdin;\n3\t\\\\x${sha256("one")}\n\\.\n`;
      const backup = makeBackup(w, { tree: objectTree(["one"]) });
      const run = restore(backup, ["--archive", makeArchive(w, {}), "--yes"], {
        STUB_REFERENCED: swapped,
      });
      expect(run).toMatchObject({ status: 0, stderr: "" });
      expect(run.kept("dump-read")).toEqual([readFileSync(join(backup, "database.dump"))]);
    });
  });

  it("leaves the archive and the configuration as they were when pg_restore fails", () => {
    const sandbox = w.fresh("sandbox");
    const config = join(sandbox, "config");
    mkdirSync(config);
    writeFileSync(join(config, "old.json"), "{}");
    const archive = join(sandbox, "archive");
    mkdirSync(join(archive, "objects"), { recursive: true });
    const backup = makeBackup(w, { tree: objectTree(["one"]), config: { "flows/a.json": "{}" } });
    const before = snapshot(sandbox);
    const run = restore(
      backup,
      ["--archive", archive, "--config", config, "--advance-numbering", "3", "--yes"],
      {
        STUB_FAIL: "pg_restore",
      },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("the databases are as they were before");
    expect(run.calls.some((call) => call.includes("UPDATE"))).toBe(false);
    expect(snapshot(sandbox)).toEqual(before);
  });

  describe.each([
    ["plaintext", undefined],
    ["encrypted", "alpha"],
  ] as const)("a half-filled archive, %s backup", (_mode, age) => {
    it("keeps the intact object, replaces the damaged one, writes the missing one", () => {
      const [intact, damaged, missing] = [
        "intact object",
        "damaged object",
        "missing object",
      ] as const;
      const backup = makeBackup(w, {
        tree: objectTree([intact, damaged, missing]),
        ...(age === undefined ? {} : { age }),
      });
      const archive = makeArchive(w, { intact: [intact], damaged: [damaged] });
      const kept = join(archive, "objects", objectRel(intact));
      const before = statSync(kept);
      const run = restore(backup, [
        "--archive",
        archive,
        "--yes",
        ...(age === undefined ? [] : identityOf),
      ]);
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("and 2 archive objects");
      for (const content of [intact, damaged, missing]) {
        const file = join(archive, "objects", objectRel(content));
        expect(readFileSync(file, "utf8")).toBe(content);
        expect(statSync(file).mode & 0o777).toBe(0o440);
      }
      expect([statSync(kept).ino, statSync(kept).mtimeMs]).toEqual([before.ino, before.mtimeMs]);
      expect(snapshot(archive).filter((line) => /\.restor/.test(line))).toEqual([]);
      expect(readdirSync(archive)).toEqual(["objects"]);
    });
  });

  describe("--advance-numbering", () => {
    it("advances every counter by the number given", () => {
      const run = restore(makeBackup(w), ["--advance-numbering", "7", "--yes"]);
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("advanced by 7");
      expect(run.calls.some((call) => call.includes("next_value = next_value + 7"))).toBe(true);
    });

    it("restores nothing when its UPDATE fails, and says so", () => {
      const archive = makeArchive(w, {});
      const before = snapshot(archive);
      const backup = makeBackup(w, { tree: objectTree(["one"]) });
      const run = restore(backup, ["--archive", archive, "--advance-numbering", "7", "--yes"], {
        STUB_FAIL: "update",
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("advancing the numbering failed: the databases are as they");
      expect(snapshot(archive)).toEqual(before);
    });

    it.each(["0", "-1", "abc"])("refuses %s before anything", (value) => {
      const run = restore(makeBackup(w), ["--advance-numbering", value, "--yes"]);
      refused(run, "whole number above 0");
      expect(run.calls).toEqual([]);
    });
  });
});
