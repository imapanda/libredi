import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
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
 * What scripts/verify-backup.sh and scripts/backup.sh say of a backup, with a stand-in for docker:
 * they must never call one good that lacks what it should hold, that is old, or that was changed while
 * it was read. The round trip with a real stack is scripts/smoke-compose.sh and the restore drill of
 * the E2E.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const folder = mkdtempSync(join(tmpdir(), "libredi-backup-checks-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const bin = join(folder, "bin");
mkdirSync(bin);
const world = join(folder, "world");
const metrics = join(world, "metrics");
const given = join(world, "libredi-2030-10-14");

writeFileSync(
  join(bin, "docker"),
  `#!/bin/sh
case "$*" in
  "compose config --images postgres") echo libredi-postgres ;;
  "image inspect "*) ;;
  "run --detach "*) ;;
  "rm "*) ;;
  *" pg_isready "*) [ -z "\${STUB_MEANWHILE:-}" ] || sh -c "$STUB_MEANWHILE" ;;
  "compose exec -T postgres pg_dump "*) echo "PGDMP a dump of $*" ;;
  *" pg_restore --list"*) cat >/dev/null ;;
  *" pg_restore "*) cat >>"${world}/restored" ;;
  *" postgres --version") echo "postgres (PostgreSQL) 18.1" ;;
  *"datname = 'sftpgo'"*) [ -z "\${STUB_TOO_MANY:-}" ] || { echo "FATAL:  sorry, too many clients already" >&2; exit 2; }; echo "\${STUB_GATEWAY:-0}" ;;
  *"to_regclass('public.users')"*) echo "\${STUB_GATEWAY_STARTED:-t}" ;;
  *"FROM users"*) echo "\${STUB_USERS:-2}" ;;
  *"CREATE DATABASE sftpgo"*) ;;
  *"rolname = 'sftpgo'"*) echo sftpgo ;;
  *to_regclass*) echo t ;;
  *"FROM api.archive_objects"*"sh -c"* | "exec --env SCHEMA="*) printf 'objects %s\\nreferenced %s\\n' "\${STUB_HAS:-3}" "\${STUB_REFERENCED:-3}" ;;
  *"count(*) FROM api.archive_objects"*) echo "\${STUB_REFERENCED:-3}" ;;
  *"libredi_migrations.applied"*) echo "0046 (46 applied)" ;;
  *"FROM api.messages"*) echo "12 (delivered 12)" ;;
  *pgmq.metrics_all*) echo none ;;
  *" sh -c "*) cat >/dev/null ;;
  *" psql "*) cat >/dev/null ;;
  "compose ps --quiet postgres") echo id-postgres ;;
  "inspect --format "*) echo libredi ;;
  "volume ls "*) [ -z "\${STUB_MEANWHILE:-}" ] || sh -c "$STUB_MEANWHILE"; [ -z "\${STUB_NO_VOLUMES:-}" ] ;;
  *) echo "unexpected: docker $*" >&2; exit 9 ;;
esac
`,
);
chmodSync(join(bin, "docker"), 0o755);

function run(name: string, args: string[], env: Record<string, string> = {}) {
  const result = spawnSync("sh", [join(root, "scripts", name), ...args], {
    cwd: world,
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env["PATH"] ?? ""}`, HOME: world, TMPDIR: world, ...env },
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}
const ago = (days: number) =>
  `${new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19)}Z`;
const sums = () =>
  spawnSync("sh", ["-c", "sha256sum backup.txt database.dump roles.sql >SHA256SUMS"], {
    cwd: given,
  });

/** A plaintext backup, as backup.sh writes it: its objects beside, or not. */
function backup({ created = ago(1), counted = 3, archive = true } = {}) {
  rmSync(given, { recursive: true, force: true });
  mkdirSync(given);
  writeFileSync(
    join(given, "backup.txt"),
    `Libredi backup\n${created === "" ? "" : `created: ${created}\n`}archive objects: ${counted}\n`,
  );
  writeFileSync(join(given, "database.dump"), "the dump that was signed\n");
  writeFileSync(join(given, "roles.sql"), "SELECT 1;\n");
  if (archive) {
    mkdirSync(join(given, "archive-objects"));
    writeFileSync(join(given, "archive-objects/abc"), "an object\n");
  }
  sums();
}
const verify = (args: string[] = [], env: Record<string, string> = {}) =>
  run("verify-backup.sh", [given, "--metrics", metrics, ...args], env);
const figures = () => {
  const path = join(metrics, "libredi_backup_verify.prom");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};
const last = (out: string) => out.trimEnd().split("\n").at(-1);

beforeEach(() => {
  rmSync(world, { recursive: true, force: true });
  mkdirSync(metrics, { recursive: true });
});

describe("scripts/verify-backup.sh", () => {
  it("says that a whole backup of last night is one, and when it was made", () => {
    const created = ago(1);
    backup({ created });
    const result = verify(["--max-age", "8"]);
    expect(result.status, result.err).toBe(0);
    expect(last(result.out)).toBe("OK: the backup restores, and its archive matches its database");
    expect(figures()).toMatch(/^libredi_backup_last_verified_timestamp_seconds \d{10}$/m);
    expect(figures()).toContain(
      `libredi_backup_last_verified_created_timestamp_seconds ${Date.parse(created) / 1000}\n`,
    );
    // The copy it worked on is gone.
    expect(readdirSync(world).sort()).toEqual(["libredi-2030-10-14", "metrics", "restored"]);
  });

  it("fails on a backup whose archive was lost on the way, whole or in part", () => {
    backup({ archive: false });
    const lost = verify(["--no-archive"]);
    expect(lost.status).toBe(1);
    expect(lost.err).toContain("backup.txt counts 3 objects of the archive, and they are not in");
    backup();
    const part = verify([], { STUB_HAS: "2", STUB_REFERENCED: "2" });
    expect(part.status).toBe(1);
    expect(part.err).toContain("counts 3 objects of the archive, and the backup has 2");
    // One archived while the backup was made is no loss.
    expect(verify([], { STUB_HAS: "4" }).status).toBe(0);
    expect(figures()).not.toBe("");
  });

  it("passes a backup without its archive only when told that it is kept another way", () => {
    backup({ counted: 0, archive: false });
    const unsaid = verify();
    expect(unsaid.status).toBe(1);
    expect(unsaid.err).toContain("the database refers to 3 objects of the archive, and none is in");
    expect(unsaid.err).toContain("--no-archive");
    expect(figures()).toBe("");
    const said = verify(["--no-archive"]);
    expect(said.status).toBe(0);
    expect(last(said.out)).toBe(
      "OK: the backup restores, without its archive, which was not checked (--no-archive)",
    );
    // A new installation has nothing in its archive.
    const empty = verify([], { STUB_REFERENCED: "0" });
    expect(empty.status).toBe(0);
    expect(last(empty.out)).toBe("OK: the backup restores, and it has no archive to check");
  });

  it("fails past --max-age, and says the age of an old backup without it", () => {
    backup({ created: ago(180) });
    const old = verify(["--max-age", "8"]);
    expect(old.status).toBe(1);
    expect(old.err).toMatch(/made 180 days ago \(.*\), and --max-age is 8: does a newer one still/);
    expect(figures()).toBe("");
    const said = verify();
    expect(said.status).toBe(0);
    expect(said.err).toContain("the backup was made 180 days ago");
    // A date to come would hide, for as long, that no other backup arrives.
    backup({ created: ago(-30) });
    const ahead = verify();
    expect(ahead.err).toContain("the backup was made in the future");
    expect(figures()).not.toContain("verified_created");
    expect(verify(["--max-age", "8"]).status).toBe(1);
    backup({ created: "" });
    expect(verify(["--max-age", "8"]).err).toContain("does not say when it was made");
    expect(verify().status).toBe(0);
    for (const days of ["0", "x", "-1", "99999", ""]) {
      expect(verify(["--max-age", days]).status).toBe(2);
    }
  });

  it("restores what it checked, whatever is put in its place meanwhile", () => {
    backup();
    const other = join(world, "other");
    cpSync(given, other, { recursive: true });
    writeFileSync(join(other, "database.dump"), "another dump\n");
    // PostgreSQL starts after the checks, and before the restore.
    const swapped = verify([], {
      STUB_MEANWHILE: `cp '${other}/database.dump' '${given}/'; echo forged >'${given}/sftpgo.dump'`,
    });
    expect(swapped.status, swapped.err).toBe(0);
    expect(readFileSync(join(given, "database.dump"), "utf8")).toBe("another dump\n");
    expect(readFileSync(join(world, "restored"), "utf8")).toBe("the dump that was signed\n");
  });

  // A file is archived before the api takes it: so is the first one, which it can refuse.
  it("passes an archive whose database refers to none of its objects, and says it", () => {
    backup();
    const run = verify([], { STUB_REFERENCED: "0" });
    expect(run.status).toBe(0);
    expect(run.err).toContain(
      "WARNING: the backup has 3 objects of the archive, and its database refers to none",
    );
    expect(run.out).toContain("with an archive that its database knows nothing of");
    backup({ counted: 0 });
    const none = verify([], { STUB_REFERENCED: "0", STUB_HAS: "0" });
    expect(none.status).toBe(0);
    expect(none.err).not.toContain("WARNING");
  });

  it("fails on the users of the SFTP gateway without its host keys, which partners pin", () => {
    backup();
    writeFileSync(join(given, "sftpgo.dump"), "the users\n");
    spawnSync(
      "sh",
      ["-c", "sha256sum backup.txt database.dump roles.sql sftpgo.dump >SHA256SUMS"],
      {
        cwd: given,
      },
    );
    const run = verify();
    expect(run.status).toBe(1);
    expect(run.err).toContain("has the users of the SFTP gateway (2), and not its host keys");
    // A gateway that never started has neither.
    expect(verify([], { STUB_USERS: "0" }).status).toBe(0);
  });

  it("refuses files that are not files, and says what it cannot read", () => {
    backup();
    rmSync(join(given, "database.dump"));
    spawnSync("ln", ["-s", "/etc/hostname", join(given, "database.dump")]);
    const link = verify();
    expect(link.status).toBe(1);
    expect(existsSync(join(world, "restored"))).toBe(false);
  });
});

describe("scripts/backup.sh", () => {
  const make = (env: Record<string, string> = {}) =>
    run("backup.sh", ["--plaintext", "--no-config", "--out", given, "--metrics", metrics], env);

  it("stops when it cannot tell whether there is an SFTP gateway to back up", () => {
    const failed = make({ STUB_TOO_MANY: "1" });
    expect(failed.status).toBe(1);
    expect(failed.err).toContain("cannot tell whether this stack has an SFTP gateway");
    expect(existsSync(given)).toBe(false);
    expect(readdirSync(metrics)).toEqual([]);
    const blind = make({ STUB_NO_VOLUMES: "1" });
    expect(blind.status).toBe(1);
    expect(blind.err).toContain("cannot list the volumes of Docker");
    expect(existsSync(given)).toBe(false);
  });

  it("makes the backup without the volumes of a gateway that are not found, and says it", () => {
    const lost = make({ STUB_GATEWAY: "1" });
    expect(lost.status).toBe(0);
    const missing = "its host keys (sftpgo-keys), its folders (sftpgo-data)";
    expect(lost.err).toContain(`has a database, and this project has no volume for ${missing}`);
    expect(readFileSync(join(given, "backup.txt"), "utf8")).toContain(
      `SFTP gateway: its database; NO VOLUME FOUND for ${missing}\n`,
    );
    expect(existsSync(join(metrics, "libredi_backup.prom"))).toBe(true);
    // Its database is there, and it never started.
    rmSync(given, { recursive: true });
    const unused = make({ STUB_GATEWAY: "1", STUB_GATEWAY_STARTED: "f" });
    expect(unused).toMatchObject({ status: 0, err: "" });
  });

  it("keeps a whole backup whose time it cannot write, and says so", () => {
    const made = make({ STUB_MEANWHILE: `rm -rf '${metrics}'` });
    expect(made.status).toBe(1);
    expect(made.out).toContain(`Backed up the database and 0 archive objects to ${given}`);
    expect(made.err).toContain(`the backup is in ${given}, whole`);
    expect(readdirSync(given).sort()).toEqual([
      "SHA256SUMS",
      "backup.txt",
      "database.dump",
      "roles.sql",
    ]);
    mkdirSync(metrics);
    rmSync(given, { recursive: true });
    expect(make().status).toBe(0);
    expect(readdirSync(metrics)).toEqual(["libredi_backup.prom"]);
  });
});
