import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Run } from "./backup-stub.testing.ts";
import {
  createWorld,
  fakeDecrypt,
  isRoot,
  objectRel,
  objectTree,
  privateLine,
  recipientsText,
  snapshot,
  tarList,
  toolsPresent,
  touchedDatabase,
  writeTree,
} from "./backup-stub.testing.ts";

/*
 * scripts/backup.sh with a stand-in for docker (backup-stub.testing.ts): the refusals that come
 * before anything is written, the failures half-way that remove what was written, and what a
 * backup that succeeds holds. Real folders for --archive, --config and --metrics.
 */

// Each test starts some twenty processes.
vi.setConfig({ testTimeout: 30_000 });

const w = createWorld("libredi-backup-script-");
afterAll(() => w.remove());

interface Case {
  dir: string;
  recipients: string;
  config: string;
  archive: string;
  metrics: string;
  out: string;
}
/** A recipients file, a configuration folder, an archive of two objects and a metrics folder. */
function setup(): Case {
  const dir = w.fresh("case");
  const c: Case = {
    dir,
    recipients: join(dir, "recipients.txt"),
    config: join(dir, "config"),
    archive: join(dir, "archive"),
    metrics: join(dir, "metrics"),
    out: join(dir, "out"),
  };
  writeFileSync(c.recipients, recipientsText("alpha"));
  writeTree(c.config, {
    files: {
      "connectors/connectors.json": "{}",
      "flows/a/flow.json": "{}",
      "secrets/password.txt": "a fictitious password",
      "alertmanager/alertmanager.yml": "route: {}",
    },
  });
  writeTree(join(c.archive, "objects"), objectTree(["one", "two"]));
  mkdirSync(c.metrics);
  writeFileSync(
    join(c.metrics, "libredi_backup.prom"),
    "libredi_backup_last_success_timestamp_seconds 1\n",
  );
  return c;
}
const encrypted = (c: Case, extra: string[] = []) => [
  "--recipients",
  c.recipients,
  "--out",
  c.out,
  "--no-config",
  ...extra,
];
const plain = (c: Case, extra: string[] = []) => [
  "--plaintext",
  "--out",
  c.out,
  "--no-config",
  ...extra,
];
const backup = (args: string[], env: Record<string, string> = {}): Run =>
  w.run("backup.sh", args, env);

describe.skipIf(!toolsPresent)("scripts/backup.sh refuses", () => {
  type Row = { args: string[]; env?: Record<string, string> };
  const rows: Array<[string, (c: Case) => Row, number, string]> = [
    [
      "a recipients file that holds a private key",
      (c) => {
        writeFileSync(c.recipients, `age1alpha\n${privateLine("alpha")}\n`);
        return { args: encrypted(c) };
      },
      1,
      "holds a private key",
    ],
    [
      "an empty recipients file",
      (c) => {
        writeFileSync(c.recipients, "");
        return { args: encrypted(c) };
      },
      1,
      "names no public key",
    ],
    [
      "a recipients file of comments only",
      (c) => {
        writeFileSync(c.recipients, "# nothing\n\n");
        return { args: encrypted(c) };
      },
      1,
      "names no public key",
    ],
    [
      "a recipients file that does not exist",
      (c) => ({ args: ["--recipients", join(c.dir, "none"), "--out", c.out, "--no-config"] }),
      1,
      "cannot read the recipients file",
    ],
    [
      "no recipients and no --plaintext",
      (c) => ({ args: ["--out", c.out, "--no-config"] }),
      1,
      "give the public keys",
    ],
    [
      "--recipients with --plaintext",
      (c) => ({ args: plain(c, ["--recipients", c.recipients]) }),
      1,
      "not both",
    ],
    [
      "a recipients path that holds ':'",
      (c) => {
        const dir = join(c.dir, "a:b");
        mkdirSync(dir);
        copyFileSync(c.recipients, join(dir, "r.txt"));
        return { args: ["--recipients", join(dir, "r.txt"), "--out", c.out, "--no-config"] };
      },
      1,
      "may not hold",
    ],
    [
      "an archive without objects/",
      (c) => {
        mkdirSync(join(c.dir, "empty"));
        return { args: plain(c, ["--archive", join(c.dir, "empty")]) };
      },
      1,
      "has no objects/",
    ],
    [
      "a metrics folder that does not exist",
      (c) => ({ args: plain(c, ["--metrics", join(c.dir, "none")]) }),
      1,
      "cannot write in the metrics folder",
    ],
    [
      "--config with --no-config",
      (c) => ({ args: plain(c, ["--config", c.config]) }),
      1,
      "not both",
    ],
    [
      "a configuration folder that does not exist",
      (c) => ({ args: ["--plaintext", "--out", c.out, "--config", join(c.dir, "none")] }),
      1,
      "does not exist",
    ],
    [
      "LIBREDI_CONFIG_PATH naming a missing folder",
      (c) => ({
        args: ["--plaintext", "--out", c.out],
        env: { LIBREDI_CONFIG_PATH: join(c.dir, "none") },
      }),
      1,
      "LIBREDI_CONFIG_PATH names",
    ],
    [
      "the folder of Libredi as its configuration, which would take .env",
      (c) => ({ args: ["--plaintext", "--out", c.out], env: { LIBREDI_CONFIG_PATH: w.repo } }),
      1,
      "is the folder of Libredi",
    ],
    [
      "--config-secrets with --plaintext",
      (c) => ({ args: ["--plaintext", "--out", c.out, "--config", c.config, "--config-secrets"] }),
      1,
      "never go unencrypted",
    ],
    [
      "a signing key that does not exist",
      (c) => ({ args: plain(c, ["--sign-key", join(c.dir, "none")]) }),
      1,
      "cannot read the signing key",
    ],
    [
      "a database that does not answer",
      (c) => ({ args: plain(c), env: { STUB_FAIL: "pg_isready" } }),
      1,
      "the database does not answer",
    ],
    ["an unknown argument", () => ({ args: ["--bogus"] }), 2, "unknown argument"],
    ["an option without its value", () => ({ args: ["--out"] }), 2, "Usage:"],
  ];
  it.each(rows)("%s, and writes nothing", (_name, make, status, message) => {
    const c = setup();
    const { args, env } = make(c);
    const run = backup(args, env);
    expect(run.status).toBe(status);
    expect(run.stderr).toContain(message);
    expect(existsSync(c.out)).toBe(false);
    expect(touchedDatabase(run.calls)).toBe(false);
  });

  it("an --out that exists, and leaves it as it is", () => {
    const c = setup();
    mkdirSync(c.out);
    writeFileSync(join(c.out, "keep.txt"), "mine");
    const before = snapshot(c.out);
    const run = backup(plain(c));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("already exists");
    expect(snapshot(c.out)).toEqual(before);
    expect(touchedDatabase(run.calls)).toBe(false);
  });
});

describe.skipIf(!toolsPresent)("scripts/backup.sh, when a step fails half-way,", () => {
  interface Failure {
    age: boolean;
    env?: Record<string, string>;
    extra?: (c: Case) => string[];
    prepare?: (c: Case) => void;
    message: string | RegExp;
  }
  const tamper = (c: Case) =>
    writeFileSync(join(c.archive, "objects", objectRel("one")), "altered");
  const garbageKey = (c: Case) => {
    writeFileSync(join(c.dir, "garbage"), "not a key\n");
    return ["--sign-key", join(c.dir, "garbage")];
  };
  // Before the backup or at its end: either way, nothing stays that looks like one.
  const badKey = /signing failed|is not a private key/;
  const withArchive = (c: Case) => ["--archive", c.archive];
  const failures: Array<[string, Failure]> = [
    [
      "pg_dump fails after writing some bytes (plaintext)",
      { age: false, env: { STUB_FAIL: "pg_dump" }, message: "pg_dump failed" },
    ],
    [
      "pg_dump fails after writing some bytes (encrypted)",
      { age: true, env: { STUB_FAIL: "pg_dump" }, message: "pg_dump failed" },
    ],
    [
      "pg_dump writes nothing (plaintext)",
      { age: false, env: { STUB_DUMP_EMPTY: "1" }, message: "it wrote no dump" },
    ],
    // Encrypted, an empty dump is a file like the others: age writes its header all the same.
    [
      "pg_dump writes nothing (encrypted)",
      { age: true, env: { STUB_DUMP_EMPTY: "1" }, message: "it wrote no dump" },
    ],
    [
      "pg_dump writes something else than a dump",
      { age: true, env: { STUB_FAIL: "pg_dump-other" }, message: "it wrote no dump" },
    ],
    [
      "the dump of the SFTP gateway's database is empty",
      {
        age: true,
        env: { STUB_SFTPGO_DB: "1", STUB_FAIL: "pg_dump-sftpgo" },
        message: "pg_dump of sftpgo (it wrote no dump)",
      },
    ],
    [
      "the dump cannot be read back",
      {
        age: false,
        env: { STUB_FAIL: "pg_restore-list" },
        message: "the dump cannot be read back",
      },
    ],
    [
      "the query of the roles fails (plaintext)",
      { age: false, env: { STUB_FAIL: "roles-query" }, message: "the query of the roles failed" },
    ],
    [
      "the query of the roles fails (encrypted)",
      { age: true, env: { STUB_FAIL: "roles-query" }, message: "the query of the roles failed" },
    ],
    [
      "age fails while encrypting",
      { age: true, env: { STUB_FAIL: "age" }, message: "age (database.dump) failed" },
    ],
    [
      "an object of the archive is damaged (plaintext)",
      {
        age: false,
        extra: withArchive,
        prepare: tamper,
        message: "damaged objects in the archive",
      },
    ],
    [
      "an object of the archive is damaged (encrypted)",
      { age: true, extra: withArchive, prepare: tamper, message: "damaged objects in the archive" },
    ],
    [
      "the archive holds a link (plaintext)",
      {
        age: false,
        extra: withArchive,
        prepare: (c) => symlinkSync("../../..", join(c.archive, "objects", "link")),
        message: "links or special files",
      },
    ],
    [
      "the archive holds a link (encrypted)",
      {
        age: true,
        extra: withArchive,
        prepare: (c) => symlinkSync("../../..", join(c.archive, "objects", "link")),
        message: "links or special files",
      },
    ],
    ["signing fails (plaintext)", { age: false, extra: garbageKey, message: badKey }],
    ["signing fails (encrypted)", { age: true, extra: garbageKey, message: badKey }],
  ];
  it.each(failures)(
    "%s: it exits 1, removes its folder and writes no metrics",
    (_name, failure) => {
      const c = setup();
      failure.prepare?.(c);
      const before = snapshot(c.metrics);
      const base = failure.age ? encrypted(c) : plain(c);
      const run = backup(
        [...base, ...(failure.extra?.(c) ?? []), "--metrics", c.metrics],
        failure.env,
      );
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(failure.message);
      expect(existsSync(c.out)).toBe(false);
      expect(snapshot(c.metrics)).toEqual(before);
    },
  );

  // As root, chmod 000 does not stop a read.
  it.skipIf(isRoot)("a file of the configuration cannot be read", () => {
    const c = setup();
    chmodSync(join(c.config, "flows/a/flow.json"), 0o000);
    const run = backup(["--plaintext", "--out", c.out, "--config", c.config]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("tar of the configuration");
    expect(existsSync(c.out)).toBe(false);
  });
});

describe.skipIf(!toolsPresent)("scripts/backup.sh, when it succeeds,", () => {
  const modes = [
    ["plaintext", false],
    ["encrypted", true],
  ] as const;
  /** A full backup: signed, with the archive, the configuration and the metrics. */
  function full(age: boolean, extra: string[] = []) {
    const c = setup();
    const base = age
      ? encrypted(c).filter((arg) => arg !== "--no-config")
      : plain(c).filter((arg) => arg !== "--no-config");
    const run = backup([
      ...base,
      "--sign-key",
      w.key,
      "--archive",
      c.archive,
      "--config",
      c.config,
      "--metrics",
      c.metrics,
      ...extra,
    ]);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    return { c, run };
  }
  const files = (out: string) =>
    readdirSync(out).filter((name) => lstatSync(join(out, name)).isFile());

  it.each(modes)("makes a folder that only its owner can read (%s)", (_mode, age) => {
    const { c } = full(age);
    expect(statSync(c.out).mode & 0o777).toBe(0o700);
    const unsafe = snapshot(c.out).filter(
      (line) => (Number.parseInt(line.split(" ")[2] ?? "777", 8) & 0o077) !== 0,
    );
    expect(unsafe).toEqual([]);
  });

  it.each(modes)("lists every file in SHA256SUMS, and the sums hold (%s)", (_mode, age) => {
    const { c } = full(age);
    const listed = readFileSync(join(c.out, "SHA256SUMS"), "utf8")
      .trim()
      .split("\n")
      .map((line) => line.slice(66));
    const present = files(c.out).filter((name) => !name.startsWith("SHA256SUMS"));
    expect(listed.sort()).toEqual(present.sort());
    expect(present.length).toBeGreaterThanOrEqual(4);
    expect(spawnSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: c.out }).status).toBe(0);
  });

  it("signs the checksums so that the public key verifies them, and no other", () => {
    const { c } = full(false);
    const verify = (publicKey: string) => {
      const [type, key] = readFileSync(publicKey, "utf8").split(" ");
      const signers = join(c.dir, `signers-${type}-${publicKey.length}`);
      writeFileSync(signers, `libredi-backup ${type} ${key}\n`);
      return spawnSync(
        "ssh-keygen",
        [
          "-Y",
          "verify",
          "-f",
          signers,
          "-I",
          "libredi-backup",
          "-n",
          "libredi-backup",
          "-s",
          join(c.out, "SHA256SUMS.sig"),
        ],
        {
          input: readFileSync(join(c.out, "SHA256SUMS")),
        },
      ).status;
    };
    expect(verify(`${w.key}.pub`)).toBe(0);
    expect(verify(`${w.otherKey}.pub`)).not.toBe(0);
  });

  it("leaves secrets/ and alertmanager/ out of config.tar", () => {
    const { c, run } = full(false);
    const names = tarList(readFileSync(join(c.out, "config.tar")));
    expect(names).toContain("./connectors/connectors.json");
    expect(names.filter((name) => /^\.\/(secrets|alertmanager)/.test(name))).toEqual([]);
    expect(run.stdout).toContain("Backed up the database and 2 archive objects");
    expect(readFileSync(join(c.out, "backup.txt"), "utf8")).toContain(
      "without secrets/ and alertmanager/",
    );
  });

  // The password of the database and the private sealing keys: with them, whoever holds a backup
  // would open the secrets of the endpoints that it holds sealed.
  it("holds nothing of .env, and backs up the configuration folder that it names", () => {
    const c = setup();
    const secrets = ["fictitious-database-password", "2030-10:fictitious-private-sealing-key"];
    const env = join(w.repo, ".env");
    writeFileSync(
      env,
      `POSTGRES_PASSWORD=${secrets[0]}\nLIBREDI_SEAL_PRIVATE_KEYS=${secrets[1]}\nLIBREDI_CONFIG_PATH=${c.config}\n`,
    );
    try {
      const run = backup(["--plaintext", "--out", c.out, "--archive", c.archive]);
      expect(run).toMatchObject({ status: 0, stderr: "" });
    } finally {
      rmSync(env);
    }
    expect(tarList(readFileSync(join(c.out, "config.tar")))).toContain("./flows/a/flow.json");
    const written = readdirSync(c.out, { recursive: true, withFileTypes: true }).filter((entry) =>
      entry.isFile(),
    );
    expect(written.length).toBeGreaterThanOrEqual(6);
    for (const entry of written) {
      const bytes = readFileSync(join(entry.parentPath, entry.name));
      for (const secret of secrets) expect(bytes.includes(secret), entry.name).toBe(false);
    }
  });

  it("keeps them, encrypted, with --config-secrets", () => {
    const { c } = full(true, ["--config-secrets"]);
    expect(existsSync(join(c.out, "config.tar"))).toBe(false);
    const names = tarList(fakeDecrypt(readFileSync(join(c.out, "config.tar.age"))));
    expect(names).toEqual(
      expect.arrayContaining(["./secrets/password.txt", "./alertmanager/alertmanager.yml"]),
    );
    expect(readFileSync(join(c.out, "backup.txt"), "utf8")).toContain("its secrets included");
  });

  it("copies the archive objects as they are (plaintext)", () => {
    const { c } = full(false);
    const withoutModes = (path: string) =>
      snapshot(path).map((line) => line.replace(/ [0-7]{3}( |$)/, "$1"));
    expect(withoutModes(join(c.out, "archive-objects"))).toEqual(
      withoutModes(join(c.archive, "objects")),
    );
  });

  it("encrypts every file to the recipients, and names them in backup.txt (encrypted)", () => {
    const { c } = full(true);
    expect(files(c.out).sort()).toEqual([
      "SHA256SUMS",
      "SHA256SUMS.sig",
      "archive.tar.age",
      "backup.txt",
      "config.tar.age",
      "database.dump.age",
      "roles.sql.age",
    ]);
    const dump = readFileSync(join(c.out, "database.dump.age"));
    expect(dump.subarray(0, 19).toString()).toBe("fake-age age1alpha ");
    expect(fakeDecrypt(dump).toString()).toBe(
      "PGDMP: a fictitious dump of the database, long enough to cut\n",
    );
    expect(tarList(fakeDecrypt(readFileSync(join(c.out, "archive.tar.age"))))).toContain(
      `objects/${objectRel("one")}`,
    );
    const text = readFileSync(join(c.out, "backup.txt"), "utf8");
    expect(text).toContain("  age1alpha");
    expect(text).toContain("signed by: SHA256:");
  });

  it("does not encrypt with --plaintext, and says so", () => {
    const { c, run } = full(false);
    expect(files(c.out)).toContain("database.dump");
    expect(readFileSync(join(c.out, "backup.txt"), "utf8")).toContain("encryption: none");
    expect(run.stdout).toContain("not encrypted");
  });

  it.each(modes)(
    "writes the time and the size of the backup in the metrics folder (%s)",
    (_mode, age) => {
      const { c } = full(age);
      expect(readdirSync(c.metrics)).toEqual(["libredi_backup.prom"]);
      const text = readFileSync(join(c.metrics, "libredi_backup.prom"), "utf8");
      const seconds = Number(/libredi_backup_last_success_timestamp_seconds (\d+)/.exec(text)?.[1]);
      expect(Math.abs(seconds - Date.now() / 1000)).toBeLessThan(60);
      expect(Number(/libredi_backup_last_size_bytes (\d+)/.exec(text)?.[1])).toBeGreaterThan(0);
      expect(statSync(join(c.metrics, "libredi_backup.prom")).mode & 0o777).toBe(0o644);
    },
  );
});
