import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
 * scripts/restore.sh and scripts/verify-backup.sh only take the files that the signed SHA256SUMS
 * lists. The signature covers that list, not the folder: a file added beside it (a dump of the SFTP
 * gateway in a backup that has none, encrypted to the public keys backup.txt names) must be refused
 * before anything runs. docker is a stand-in that records its calls; the round trip with a real
 * stack is scripts/smoke-compose.sh and the restore drill of the E2E.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const folder = mkdtempSync(join(tmpdir(), "libredi-backup-files-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const tools = ["ssh-keygen", "sha256sum"].every(
  (tool) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0,
);

const bin = join(folder, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "docker"), '#!/bin/sh\necho "$*" >>"$DOCKER_LOG"\nexit 1\n');
chmodSync(join(bin, "docker"), 0o755);

function run(command: string, args: string[], cwd = folder): void {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr}`);
}

const key = join(folder, "sign");
if (tools) run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", key]);

/** A plaintext backup as backup.sh writes it, its checksums signed, plus the files of `extra`. */
function backup(extra: Record<string, string> = {}, listed: Record<string, string> = {}): string {
  const path = mkdtempSync(join(folder, "backup-"));
  writeFileSync(join(path, "backup.txt"), "Libredi backup\n");
  writeFileSync(join(path, "database.dump"), "a fictitious dump\n");
  writeFileSync(join(path, "roles.sql"), "SELECT 1;\n");
  for (const [name, content] of Object.entries(listed)) writeFileSync(join(path, name), content);
  const files = ["backup.txt", "database.dump", "roles.sql", ...Object.keys(listed)];
  run("sh", ["-c", `sha256sum ${files.join(" ")} >SHA256SUMS`], path);
  mkdirSync(join(path, "archive-objects"));
  run("ssh-keygen", ["-q", "-Y", "sign", "-f", key, "-n", "libredi-backup", "SHA256SUMS"], path);
  for (const [name, content] of Object.entries(extra)) writeFileSync(join(path, name), content);
  return path;
}

function script(name: "restore.sh" | "verify-backup.sh", path: string) {
  const log = join(folder, `docker-${Math.random().toString(36).slice(2)}.log`);
  writeFileSync(log, "");
  const args = name === "restore.sh" ? ["--no-advance", "--yes"] : [];
  const result = spawnSync(
    "sh",
    [join(root, "scripts", name), path, "--signer", `${key}.pub`, ...args],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, DOCKER_LOG: log },
    },
  );
  // verify-backup.sh removes its throwaway container on exit, whatever happened.
  const calls = readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("rm "));
  return { status: result.status, stderr: result.stderr, calls };
}

describe.skipIf(!tools)("restoring and verifying a backup", () => {
  for (const name of ["restore.sh", "verify-backup.sh"] as const) {
    it(`${name} goes on with a backup whose files are all listed`, () => {
      const result = script(name, backup());
      expect(result.stderr).not.toContain("do not list");
      expect(result.calls.length).toBeGreaterThan(0);
    });

    it(`${name} refuses a file the signed checksums do not list, before running anything`, () => {
      const result = script(name, backup({ "sftpgo.dump": "a forged dump\n" }));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("checksums do not list");
      expect(result.stderr).toContain("sftpgo.dump");
      expect(result.calls).toEqual([]);
    });
  }

  it("restore.sh refuses an unlisted file with a name that differs only by spaces", () => {
    const result = script("restore.sh", backup({ " database.dump": "a forged dump\n" }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("checksums do not list");
  });
});

/*
 * What restore.sh asks and checks before it changes anything, and in which order it changes it, with
 * a stand-in for docker that answers as a stack does and writes down the SQL it is given. The
 * restore itself, on PostgreSQL, is in scripts/smoke-compose.sh.
 */
describe.skipIf(!tools)("restore.sh", () => {
  const stack = join(folder, "stack-bin");
  mkdirSync(stack);
  writeFileSync(
    join(stack, "docker"),
    `#!/bin/sh
echo "docker $*" | tr '\\n' ' ' >>"$DOCKER_LOG"; echo >>"$DOCKER_LOG"
case "$*" in
  *"config --images postgres"*) echo image ;;
  inspect*) echo libredi ;;
  *"volume ls"*) echo keys-volume ;;
  "run "*"tar -x"*) cat >/dev/null; [ -z "$STUB_VOLUME_FAILS" ] || exit 1 ;;
  # The server's memory: the mark of a restore that is not over, and the databases set aside.
  *shobj_description*) sed -n 's/^mark //p' "$SERVER" | tail -n 1 ;;
  *"COMMENT ON DATABASE libredi IS NULL"*) echo "mark " >>"$SERVER" ;;
  *"datname IN ('libredi_before_"*)
    for name in $(sed -n 's/^aside //p' "$SERVER"); do case "$*" in *"'$name'"*) echo "$name" ;; esac; done ;;
  *"right(datname, 14) <> "*)
    for name in $(sed -n 's/^aside //p' "$SERVER"); do case "$*" in *"'\${name##*_}'"*) ;; *) echo "$name" ;; esac; done ;;
  *"FROM api.tokens"*) case "$*" in *_before_*) printf "$STUB_TOKENS_BEFORE" ;; *) printf "$STUB_TOKENS" ;; esac ;;
  *"FROM api.endpoint_secrets"*) case "$*" in *_before_*) printf "$STUB_SECRETS_BEFORE" ;; *) printf "$STUB_SECRETS" ;; esac ;;
  *"FROM users u WHERE"*) [ -z "$STUB_LIST_FAILS" ] || exit 1; case "$*" in *_before_*) printf "$STUB_USERS_BEFORE" ;; *) printf "$STUB_USERS" ;; esac ;;
  *"FROM api_keys"*|*"FROM admins"*) ;;
  # Asked twice: before anything changes, and before the restored database takes its place.
  *--command*pg_stat_activity*)
    if grep -q 'pg_restore --username' "$DOCKER_LOG"; then
      # One that passes is gone the third time.
      [ -n "$STUB_CONNECTED_LATER" ] || [ "$(grep -c pg_stat_activity "$DOCKER_LOG")" -gt 3 ] || echo "$STUB_PASSING"
      echo "$STUB_CONNECTED_LATER"
    else echo "$STUB_CONNECTED"; fi ;;
  *--command*libredi_before_*pg_tables*) ;;
  *--command*datname*libredi_before_*) echo "\${STUB_RENAMED:-0}" ;;
  # After the checks of the files, and before any of them is restored.
  *pg_database_size*) [ -z "$STUB_MEANWHILE" ] || sh -c "$STUB_MEANWHILE" >/dev/null; echo "\${STUB_NEED:-1000}" ;;
  *"df -Pk"*) printf 'Filesystem blocks used free\\n/dev/x 9 9 %s 1%% /\\n' "\${STUB_ROOM:-5000000}" ;;
  *pg_tables*) echo "\${STUB_TABLES:-12}" ;;
  *"COPY (SELECT environment_id"*)
    case "$*" in *libredi_restoring*) printf "$STUB_BACKUP_COUNTERS" ;; *) printf "$STUB_COUNTERS" ;; esac ;;
  *"SELECT environment_id ||"*|*"SELECT p.environment_id ||"*) [ -z "$STUB_LIST_FAILS" ] || exit 1 ;;
  "run "*) cat >/dev/null ;; # the dumps and the tars, read before anything changes
  *pg_restore*) sed 's/^/  restored: /' >>"$DOCKER_LOG"; [ -z "$STUB_RESTORE_FAILS" ] || exit 1 ;;
  *--command*|*dropdb*) ;;
  *psql*) sed 's/^/  sql: /' >"$DOCKER_LOG.sql"; cat "$DOCKER_LOG.sql" >>"$DOCKER_LOG"
    [ -z "$STUB_RENAME_FAILS" ] || ! grep -q RENAME "$DOCKER_LOG.sql" || exit 1
    sed -n -e "s/.*COMMENT ON DATABASE libredi IS '\\(.*\\)';/mark \\1/p" \\
      -e 's/.*RENAME TO \\(.*_before_[0-9]*\\);/aside \\1/p' "$DOCKER_LOG.sql" >>"$SERVER" ;;
esac
exit 0
`,
  );
  chmodSync(join(stack, "docker"), 0o755);

  let server = "";
  beforeEach(() => {
    server = join(folder, `server-${Math.random().toString(36).slice(2)}`);
    writeFileSync(server, "");
  });
  function restore(args: string[], env: Record<string, string> = {}, from = backup()) {
    const log = join(folder, `stack-${Math.random().toString(36).slice(2)}.log`);
    writeFileSync(log, "");
    const result = spawnSync(
      "sh",
      [join(root, "scripts/restore.sh"), from, "--signer", `${key}.pub`, "--no-config", ...args],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${stack}:${process.env["PATH"] ?? ""}`,
          DOCKER_LOG: log,
          STUB_CONNECTED: "",
          STUB_CONNECTED_LATER: "",
          STUB_PASSING: "",
          STUB_RESTORE_FAILS: "",
          STUB_RENAME_FAILS: "",
          STUB_VOLUME_FAILS: "",
          STUB_TOKENS: "",
          STUB_TOKENS_BEFORE: "",
          STUB_SECRETS: "",
          STUB_SECRETS_BEFORE: "",
          STUB_USERS: "",
          STUB_USERS_BEFORE: "",
          TMPDIR: folder,
          STUB_MEANWHILE: "",
          STUB_COUNTERS: "",
          STUB_BACKUP_COUNTERS: "",
          SERVER: server,
          STUB_LIST_FAILS: "",
          ...env,
        },
      },
    );
    return {
      status: result.status,
      out: result.stdout,
      err: result.stderr,
      log: readFileSync(log, "utf8"),
    };
  }
  const changes = /CREATE DATABASE|RENAME|pg_restore --username|dropdb/;

  it("asks what becomes of the numbering, which a backup takes back", () => {
    const none = restore(["--yes"]);
    expect([none.status, none.log]).toEqual([1, ""]);
    for (const choice of ["--keep-numbering", "--advance-numbering <n>", "--no-advance"]) {
      expect(none.err).toContain(choice);
    }
    const two = restore(["--keep-numbering", "--no-advance", "--yes"]);
    expect([two.status, two.log]).toEqual([1, ""]);
    expect(two.err).toContain("give one of");
  });

  it("changes nothing while a service uses the database", () => {
    const result = restore(["--no-advance", "--yes"], { STUB_CONNECTED: "libredi_api_login" });
    expect(result.status).toBe(1);
    expect(result.err).toContain("the database is in use (libredi_api_login): stop the services");
    expect(result.log).not.toMatch(changes);
  });

  it("changes nothing when the disk cannot hold both databases", () => {
    const result = restore(["--no-advance", "--yes"], {
      STUB_NEED: "2048000",
      STUB_ROOM: "1024000",
    });
    expect(result.status).toBe(1);
    expect(result.err).toContain("has 1000 MiB left, and the restore needs about 3024");
    expect(result.log).not.toMatch(changes);
    // An estimate: the operator who knows better goes on.
    const room = { STUB_NEED: "2048000", STUB_ROOM: "1024000" };
    expect(restore(["--no-advance", "--skip-room-check", "--yes"], room).status).toBe(0);
    // On a new machine, the database in use is empty: the dump and the journal count.
    const empty = restore(["--no-advance", "--yes"], { STUB_NEED: "7000", STUB_ROOM: "1000000" });
    expect(empty.err).toContain("the restore needs about 1030");
  });

  it("changes nothing without --yes", () => {
    const result = restore(["--keep-numbering"]);
    expect(result.status).toBe(2);
    expect(result.log).not.toMatch(changes);
  });

  it("restores beside the database in use, which it replaces only then", () => {
    const result = restore(["--no-advance", "--yes"]);
    expect([result.status, result.err]).toEqual([0, ""]);
    const at = (text: string | RegExp) => result.log.search(text);
    expect(at(/pg_restore .*--dbname=libredi_restoring/)).toBeGreaterThan(at("CREATE DATABASE"));
    const aside = /ALTER DATABASE libredi RENAME TO (libredi_before_\d{14});/;
    expect(at(aside)).toBeGreaterThan(at("pg_restore"));
    // Both renames, or none.
    expect(result.log).toMatch(
      /BEGIN;\n {2}sql: ALTER DATABASE libredi RENAME .*\n {2}sql: ALTER DATABASE libredi_restoring RENAME TO libredi;\n {2}sql: COMMENT ON DATABASE libredi IS .*\n {2}sql: COMMIT;/,
    );
    expect(result.log).not.toMatch(/--dbname=libredi .*--clean/);
    expect(result.out).toContain(`dropdb --username=libredi ${aside.exec(result.log)?.[1]}`);
  });

  // A second run used to restore the databases again: it set aside the ones of the first run, said
  // that they held what came in since the backup, and never named the ones that did.
  it("goes on after the databases when a later step failed, and never loses sight of the data", () => {
    const from = backup({}, { "sftpgo-keys.tar": "the host keys\n" });
    const args = ["--no-advance", "--yes"];
    const failed = restore(args, { STUB_VOLUME_FAILS: "1" }, from);
    expect(failed.status).toBe(1);
    const aside = /RENAME TO (libredi_before_\d{14});/.exec(failed.log)?.[1] ?? "none";
    expect(failed.out).toContain(`is set aside in: ${aside}`);
    expect(failed.err).toContain("the SFTP gateway's host keys may be incomplete");
    expect(failed.err).toContain(`with what came in since the backup, is in: ${aside}`);

    const again = restore(args, { STUB_ROOM: "1" }, from);
    expect([again.status, again.err]).toEqual([0, ""]);
    expect(again.out).toContain("going on after them");
    expect(again.log).not.toMatch(/CREATE DATABASE|RENAME|pg_restore --username/);
    expect(again.log).toContain("tar -x");
    expect(again.out).toContain(`dropdb --username=libredi ${aside}`);

    // That run is over: the same backup, given again on another day, restores the databases again.
    const later = restore(args, { STUB_TABLES: "12" }, from);
    expect(later.status).toBe(0);
    expect(later.log).toContain("RENAME");
    if (!later.log.includes(`libredi RENAME TO ${aside}`)) {
      expect(later.out).toContain(`Set aside by earlier restores, and still on the disk: ${aside}`);
    }
  });

  it("does not say that it moved the counters when they were left as another option asked", () => {
    const from = backup({}, { "sftpgo-keys.tar": "the host keys\n" });
    expect(restore(["--no-advance", "--yes"], { STUB_VOLUME_FAILS: "1" }, from).status).toBe(1);
    for (const other of [["--advance-numbering", "5000"], ["--keep-numbering"]]) {
      const changed = restore([...other, "--yes"], {}, from);
      expect(changed.status).toBe(1);
      expect(changed.err).toContain("with --no-advance: its numbering is done");
      expect(changed.out).not.toContain("advanced by");
    }
    expect(restore(["--no-advance", "--yes"], {}, from).status).toBe(0);
  });

  it.each([
    ["is empty", ""],
    ["has one lower", "1\\t7\\tinterchange\\t4\\t\\t0\\n"],
    ["lacks one", "1\\t8\\tinterchange\\t90\\t\\t0\\n"],
  ])("does not keep the numbering of a database that did not number: one that %s", (_, inUse) => {
    const result = restore(["--keep-numbering", "--yes"], {
      STUB_COUNTERS: inUse,
      STUB_BACKUP_COUNTERS: "1\\t7\\tinterchange\\t5\\t\\t0\\n",
    });
    expect(result.status).toBe(1);
    expect(result.err).toContain("behind the backup for these counters");
    expect(result.err).toContain("1 7 interchange");
    expect(result.log).not.toContain("RENAME");
    const ahead = restore(["--keep-numbering", "--yes"], {
      STUB_COUNTERS: "1\\t7\\tinterchange\\t10\\t\\t0\\n",
      STUB_BACKUP_COUNTERS: "1\\t7\\tinterchange\\t5\\t\\t0\\n",
    });
    expect(ahead.status).toBe(0);
    expect(ahead.err).not.toContain("there was nothing to keep");
  });

  it("says that there was no numbering to keep, when neither database has one", () => {
    const result = restore(["--keep-numbering", "--yes"], {
      STUB_COUNTERS: "",
      STUB_BACKUP_COUNTERS: "",
    });
    expect(result.status).toBe(0);
    expect(result.err).toContain("there was nothing to keep");
  });

  it("does not take another backup for the end of a run that stopped", () => {
    const first = backup({}, { "sftpgo-keys.tar": "the host keys\n" });
    expect(restore(["--no-advance", "--yes"], { STUB_VOLUME_FAILS: "1" }, first).status).toBe(1);
    const other = restore(["--no-advance", "--yes"], {}, backup({}, { "sftpgo-keys.tar": "x\n" }));
    expect(other.status).toBe(0);
    expect(other.log).toContain("RENAME");
  });

  it("restores what it checked, whatever is put in its place meanwhile", () => {
    const from = backup();
    const swapped = restore(
      ["--no-advance", "--yes"],
      { STUB_MEANWHILE: `echo another >'${from}/database.dump'; echo x >'${from}/sftpgo.dump'` },
      from,
    );
    expect([swapped.status, swapped.err]).toEqual([0, ""]);
    expect(readFileSync(join(from, "database.dump"), "utf8")).toBe("another\n");
    expect(swapped.log).toContain("restored: a fictitious dump");
    expect(swapped.log).not.toMatch(/restored: (another|x)/);
    expect(swapped.log).not.toContain("sftpgo_restoring");
    // The copy is gone.
    expect(readdirSync(folder).filter((name) => name.startsWith("libredi-backup."))).toEqual([]);

    // The objects of a backup that is not encrypted are read twice: checked, then copied.
    const bytes = "an object\n";
    const hash = createHash("sha256").update(bytes).digest("hex");
    const path = `${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`;
    const whole = backup();
    mkdirSync(join(whole, "archive-objects", path, ".."), { recursive: true });
    writeFileSync(join(whole, "archive-objects", path), bytes);
    const archive = mkdtempSync(join(folder, "archive-"));
    const given = ["--archive", archive, "--no-advance", "--yes"];
    const changed = restore(
      given,
      { STUB_MEANWHILE: `echo other >'${whole}/archive-objects/${path}'` },
      whole,
    );
    expect(changed.status).toBe(1);
    expect(changed.err).toContain("these objects of the backup changed while it was restored");
    expect(existsSync(join(archive, "objects", path))).toBe(false);
    writeFileSync(join(whole, "archive-objects", path), bytes);
    // One more, named by its hash and out of its place.
    const added = restore(
      given,
      {
        STUB_MEANWHILE: `mkdir '${whole}/archive-objects/zz'; echo x >'${whole}/archive-objects/zz/a b'`,
      },
      whole,
    );
    expect(added.status).toBe(1);
    expect(added.err).toContain("the objects of the backup changed while it was restored");
    expect(existsSync(join(archive, "objects/zz"))).toBe(false);
    rmSync(join(whole, "archive-objects/zz"), { recursive: true });
    expect(restore(given, {}, whole).status).toBe(0);
    expect(readFileSync(join(archive, "objects", path), "utf8")).toBe(bytes);
  });

  it("does not start while a rotation of the secrets is under way", () => {
    const stacked = join(folder, "stacked");
    mkdirSync(join(stacked, "scripts"), { recursive: true });
    mkdirSync(join(stacked, ".rotation"));
    writeFileSync(join(stacked, "compose.yaml"), "name: libredi\n");
    cpSync(join(root, "scripts/restore.sh"), join(stacked, "scripts/restore.sh"));
    for (const name of ["lock", "replicas", "database-passwords"]) {
      writeFileSync(join(stacked, ".rotation", name), "");
    }
    const from = backup();
    const args = [from, "--signer", `${key}.pub`, "--no-advance", "--yes"];
    const run = () =>
      spawnSync("sh", [join(stacked, "scripts/restore.sh"), ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env["PATH"] ?? ""}`,
          DOCKER_LOG: "/dev/null",
        },
      });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("run scripts/rotate.sh database-passwords again first");
    // It cannot end without its database: the message gives the way out, which works.
    expect(result.stderr).toContain("move .rotation/database-passwords to a place");
    rmSync(join(stacked, ".rotation/database-passwords"));
    expect(run().stderr).not.toContain("rotation");
  });

  it("names what gives access again and was revoked or changed since the backup", () => {
    const from = backup({}, { "sftpgo.dump": "the users\n" });
    const now = {
      // dd was being retired when the backup was made, and has been cut since; ee still is, as before.
      STUB_TOKENS:
        "aa|active|ERP of before (operator, aa)\\nbb|active|connectors intake (operator, bb)\\ndd|2999-01-02|probe (operator, dd, retired, and works until 2999-01-02 00:00 UTC)\\nee|2999-01-03|old probe (operator, ee)\\n",
      STUB_TOKENS_BEFORE:
        "bb|active|connectors intake (operator, bb)\\ncc|active|new (viewer, cc)\\nee|2999-01-03|old probe (operator, ee)\\n",
      STUB_SECRETS:
        "7/password|2030-01-01|production/acme password\\n8/password|2030-01-01|test/erp password\\n",
      STUB_SECRETS_BEFORE:
        "7/password|2030-06-01|production/acme password\\n8/password|2030-01-01|test/erp password\\n",
      STUB_USERS: "acme|1|acme\\nold|1|old\\nsame|1|same\\n",
      STUB_USERS_BEFORE: "acme|2|acme\\nsame|1|same\\n",
    };
    const result = restore(["--no-advance", "--yes"], now, from);
    expect([result.status, result.err]).toEqual([0, ""]);
    expect(result.out).toContain("These give access again, as when the backup was made");
    expect(result.out).toContain(
      "  API tokens (2): ERP of before (operator, aa), probe (operator, dd, retired, and works until 2999-01-02 00:00 UTC). Revoke again",
    );
    expect(result.out).toContain(
      "  secrets of endpoints (1): production/acme password (changed). Store",
    );
    expect(result.out).toContain("  users of the SFTP gateway (2): acme (changed), old. Give each");
    expect(result.out).not.toContain("API keys of the SFTP gateway");
    expect(result.out.trimEnd().split("\n").at(-1)).toMatch(/^Restored the database/);

    // Nor can a name rewrite the terminal.
    const odd = restore(
      ["--no-advance", "--yes"],
      { ...now, STUB_USERS: "x|1|o\\302\\2332J\\342\\200\\256ld\\n" },
      from,
    );
    expect(odd.out).toContain("users of the SFTP gateway (1): o2Jld. Give each");

    // Nothing was taken away: not a word.
    const calm = restore(
      ["--no-advance", "--yes"],
      {
        ...now,
        ...Object.fromEntries(
          (["TOKENS", "SECRETS", "USERS"] as const).map((name) => [
            `STUB_${name}_BEFORE`,
            now[`STUB_${name}`],
          ]),
        ),
      },
      from,
    );
    expect(calm.out).not.toContain("give access");

    // A new machine has nothing to compare with, and a list that fails is said.
    const fresh = restore(["--no-advance", "--yes"], { ...now, STUB_TABLES: "0" }, from);
    expect(fresh.out).toContain(
      "These give access, as when the backup was made. Look for those you",
    );
    expect(fresh.out).toContain(
      "  API tokens (4, all of them: there is nothing to compare with): ERP of before (operator, aa), connectors",
    );
    const unread = restore(["--no-advance", "--yes"], { ...now, STUB_LIST_FAILS: "1" }, from);
    expect(unread.out).toContain("  users of the SFTP gateway: could not be read.");
  });

  it("keeps no empty database: the one of a new installation", () => {
    const result = restore(["--no-advance", "--yes"], { STUB_TABLES: "0" });
    expect(result.status).toBe(0);
    expect(result.log).toMatch(/DROP DATABASE libredi_before_\d{14}/);
    expect(result.out).not.toContain("set aside");
  });

  it("does not take the place of a database that a service uses again", () => {
    const later = { STUB_CONNECTED_LATER: "libredi_worker_login" };
    const result = restore(["--no-advance", "--yes"], later);
    expect(result.status).toBe(1);
    expect(result.err).toContain("the database is in use (libredi_worker_login)");
    expect(result.err).toContain(
      "a service was started meanwhile, and the databases are as they were",
    );
    expect(result.log).not.toContain("RENAME");
  });

  it("waits for a check of cron that reads the database, when it ends", () => {
    const result = restore(["--no-advance", "--yes"], { STUB_PASSING: "libredi" });
    expect([result.status, result.err]).toEqual([0, ""]);
    expect(result.log).toContain("RENAME");
  });

  it("knows that it is done when only the answer of the renames was lost", () => {
    const lost = { STUB_RENAME_FAILS: "1", STUB_RENAMED: "1" };
    const result = restore(["--no-advance", "--yes"], lost);
    expect([result.status, result.err]).toEqual([0, ""]);
    expect(result.log).not.toContain("dropdb");
  });

  it("gives up after a few attempts to take the place of a database that stays in use", () => {
    const result = restore(["--no-advance", "--yes"], { STUB_RENAME_FAILS: "1" });
    expect(result.status).toBe(1);
    expect(result.err).toContain("cannot take the place of the one in use, which is as it was");
    expect(result.log.split("BEGIN;").length - 1).toBe(5);
    expect(result.log).toMatch(/dropdb .*--if-exists --force libredi_restoring/);
  });

  it("says when it cannot list the counters that need a person, rather than nothing", () => {
    const listed = restore(["--advance-numbering", "100", "--yes"]);
    expect([listed.status, listed.err]).toEqual([0, ""]);
    const unlisted = restore(["--advance-numbering", "100", "--yes"], { STUB_LIST_FAILS: "1" });
    expect(unlisted.err).toContain(
      "will refuse to number until widened: (they could not be listed",
    );
    expect(unlisted.err).toContain("step 5): (they could not be listed");
  });

  it("leaves the database in use as it was when the restore fails", () => {
    const result = restore(["--no-advance", "--yes"], { STUB_RESTORE_FAILS: "1" });
    expect(result.status).toBe(1);
    expect(result.err).toContain("the databases are as they were before");
    expect(result.log).not.toContain("RENAME");
    expect(result.log).toMatch(/dropdb .*--if-exists --force libredi_restoring/);
  });
});
