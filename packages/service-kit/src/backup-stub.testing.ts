import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * What the tests of scripts/backup.sh, restore.sh and verify-backup.sh share: a stand-in for docker
 * on the PATH, a fake age, and backups written as backup.sh writes them. No container, no
 * PostgreSQL. The stand-in logs "$*" of each call to $DOCKER_LOG and keeps what each database tool
 * received on its input, so that a test can tell what reached the database.
 */

export const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
export const toolsPresent = ["ssh-keygen", "sha256sum", "tar"].every(
  (tool) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0,
);
export const isRoot = process.getuid?.() === 0;

// Built by concatenation: the fake private keys of the tests look like nothing real.
const PRIVATE_PREFIX = `AGE-SECRET-${"KEY"}-FICTITIOUS-`;
export const privateLine = (name: string): string => `${PRIVATE_PREFIX}${name}`;
export const identityText = (name: string): string => `# fictitious\n${privateLine(name)}\n`;
export const recipientsText = (name: string): string => `# fictitious\nage1${name}\n`;

const DOCKER = `#!/bin/sh
echo "$*" >>"$DOCKER_LOG"
n=$(wc -l <"$DOCKER_LOG" | tr -d ' ')
fails() { case " $STUB_FAIL " in *" $1 "*) return 0 ;; esac; return 1; }
keep() { cat >"$STUB_DIR/$1-$n"; }
unexpected() { echo "unexpected: docker $*" >&2; exit 9; }
sum() { sha256sum <"$1" | cut -d' ' -f1; }

# A fake age file: "fake-age <public name> <sha256 of the payload>", then the payload.
fakeage() {
  mode=$1
  file=$2
  t=$(mktemp "$STUB_DIR/age.XXXXXX")
  trap 'rm -f "$t" "$t.head" "$t.payload"' EXIT
  cat >"$t"
  if [ "$mode" = encrypt ]; then
    pub=$(grep -v -E '^[[:space:]]*(#|$)' "$file" | head -n 1 | tr -d ' ')
    if fails age; then printf 'fake-age %s' "$pub"; echo "age: error: stub failure" >&2; exit 1; fi
    printf 'fake-age %s %s\\n' "$pub" "$(sum "$t")"
    cat "$t"
    exit 0
  fi
  head -n 1 "$t" >"$t.head"
  read -r magic pub want <"$t.head" || true
  if [ "$magic" != fake-age ] || [ -z "$want" ]; then
    echo "age: error: failed to read header: not an age file" >&2; exit 1
  fi
  if ! grep -qxF "$STUB_PRIV_PREFIX\${pub#age1}" "$file" 2>/dev/null; then
    echo "age: error: no identity matched any of the file's recipients" >&2; exit 1
  fi
  tail -n +2 "$t" >"$t.payload"
  if [ "$(sum "$t.payload")" != "$want" ]; then
    head -c $(( $(wc -c <"$t.payload") / 2 )) "$t.payload"
    echo "age: error: unexpected EOF: payload authentication failed" >&2; exit 1
  fi
  cat "$t.payload"
}

database() {
  tool=$1
  shift
  case "$tool" in
    pg_isready) ! fails pg_isready; exit ;;
    psql)
      keep psql
      case "$*" in
        *"max(version)"*) echo 0042 ;;
        *"FROM pg_catalog.pg_database"*) echo "$STUB_SFTPGO_DB" ;;
        *"to_regclass"*) echo f ;;
        *pg_database_size*) echo 1000 ;;
        *"datname = 'libredi_before_"*) echo 1 ;;
        *pg_tables*) echo 12 ;;
        *"UPDATE api.reference_counters"*)
          if fails update; then echo "psql: error: stub failure" >&2; exit 1; fi ;;
      esac
      if grep -q pg_authid "$STUB_DIR/psql-$n" && fails roles-query; then
        echo "psql: error: stub failure" >&2; exit 1
      fi
      case "$*" in
        *--single-transaction*) if fails roles-restore; then echo "psql: error: stub failure" >&2; exit 1; fi ;;
      esac
      exit 0 ;;
    pg_restore)
      case "$*" in
        *--list*) keep pg_restore-list; if fails pg_restore-list; then echo "pg_restore: error: stub" >&2; exit 1; fi; exit 0 ;;
      esac
      keep pg_restore
      if fails pg_restore; then echo "pg_restore: error: stub failure" >&2; exit 1; fi
      exit 0 ;;
    pg_dump)
      if fails pg_dump; then printf 'PGDMP, cut'; echo "pg_dump: error: stub failure" >&2; exit 1; fi
      case "$*" in *--dbname=sftpgo*) ! fails pg_dump-sftpgo || exit 0 ;; esac
      if fails pg_dump-other; then echo "a notice, and no dump"; exit 0; fi
      [ -n "$STUB_DUMP_EMPTY" ] || echo "PGDMP: a fictitious dump of the database, long enough to cut"
      exit 0 ;;
    postgres) echo "postgres (PostgreSQL) 17.0"; exit 0 ;;
    df) printf 'Filesystem blocks used free\\n/dev/x 9 9 99000000 1%% /\\n'; exit 0 ;;
    *) keep "$tool"; exit 0 ;;
  esac
}

# docker run: parse the options the scripts use, then answer as age or tar.
runc() {
  detach=""; entry=""; vols=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --detach) detach=1; shift ;;
      --entrypoint) entry=$2; shift 2 ;;
      --volume) vols="$vols $2"; shift 2 ;;
      --name | --label | --network | --cap-drop | --cap-add | --security-opt | --user | --pids-limit | --memory | --memory-swap | --cpus | --env | --tmpfs) shift 2 ;;
      -*) shift ;;
      *) break ;;
    esac
  done
  shift
  [ -z "$detach" ] || exit 0
  case "$entry" in
    age)
      mode=decrypt; kind=identity
      [ "$1" != --encrypt ] || { mode=encrypt; kind=recipients; }
      vol=""
      for v in $vols; do
        case "$v" in *:/run/libredi/$kind*) vol=\${v%%:/run/libredi/*} ;; esac
      done
      fakeage "$mode" "$vol" ;;
    tar)
      dir=""
      for v in $vols; do
        case "$v" in *:/staging) dir=\${v%:/staging} ;; esac
      done
      if fails tar-x; then keep tar-x; echo "tar: error: stub failure" >&2; exit 1; fi
      exec tar -x -C "$dir" ;;
    sh)
      case "$*" in
        *archive_objects*) ;; # pg_restore reading the objects that the database refers to
        *) cat >/dev/null; if fails sftpgo-read; then exit 1; fi; exit 0 ;;
      esac
      keep dump-read
      if fails dump-read; then echo "pg_restore: error: could not read from input file" >&2; exit 1; fi
      [ -z "$STUB_REFERENCED" ] || printf '%s' "$STUB_REFERENCED" ;;
    *) unexpected "$@" ;;
  esac
}

case "$1" in
  image | rm | logs | build | volume) exit 0 ;;
  inspect) [ -n "$4" ] || { echo "no such object" >&2; exit 1; }; echo stubproject ;;
  ps)
    for service in $STUB_RUNNING; do
      case "$*" in *"com.docker.compose.service=$service") echo "id-of-$service" ;; esac
    done ;;
  run) shift; runc "$@" ;;
  exec)
    shift
    case " $* " in *" SCHEMA="*) check=1 ;; esac
    while [ $# -gt 0 ]; do
      case "$1" in --env) shift 2 ;; -*) shift ;; *) break ;; esac
    done
    shift
    if [ -n "$check" ]; then
      keep archive-check
      if fails archive-check; then echo "sh: error: stub failure" >&2; exit 1; fi
      printf '%s\\n' "$STUB_ARCHIVE_OUT"
      exit 0
    fi
    database "$@" ;;
  compose)
    shift
    case "$1" in
      config) echo libredi-postgres:stub ;;
      ps) [ -n "$STUB_NO_DATABASE" ] || echo stubdatabase ;;
      exec) shift; [ "$1" != -T ] || shift; shift; database "$@" ;;
      *) unexpected "$@" ;;
    esac ;;
  *) unexpected "$@" ;;
esac
`;

const SCRIPTS = ["backup.sh", "restore.sh", "verify-backup.sh"];

export interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  /** What each call of docker received as arguments. */
  calls: string[];
  /** What the calls of a tool (psql, pg_restore, sh...) received on their input. */
  kept: (tool: string) => Buffer[];
}

export interface World {
  folder: string;
  /** The folder of Libredi that the scripts run in: compose.yaml and scripts/. */
  repo: string;
  /** A signer's private key (its public key is `${key}.pub`), and a second one. */
  key: string;
  otherKey: string;
  fresh: (label: string) => string;
  run: (script: string, args: string[], env?: Record<string, string>) => Run;
  remove: () => void;
}

function sh(command: string, args: string[], cwd: string): void {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr}`);
}

export function createWorld(prefix: string): World {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  const bin = join(folder, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), DOCKER);
  chmodSync(join(bin, "docker"), 0o755);
  // The scripts run from a copy of their own: restore.sh takes a lock on the compose.yaml beside
  // them, which the other test files take too, and reads the .env of a checkout that runs a stack.
  const repo = join(folder, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  for (const file of ["compose.yaml", ...SCRIPTS.map((name) => `scripts/${name}`)]) {
    copyFileSync(join(root, file), join(repo, file));
  }
  const key = join(folder, "sign");
  const otherKey = join(folder, "other");
  if (toolsPresent) {
    for (const path of [key, otherKey]) {
      sh("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", path], folder);
    }
  }
  const base: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(LIBREDI|COMPOSE|STUB|DOCKER)/.test(name)) base[name] = value;
  }
  return {
    folder,
    repo,
    key,
    otherKey,
    fresh: (label) => mkdtempSync(join(folder, `${label}-`)),
    remove: () => rmSync(folder, { recursive: true, force: true }),
    run(script, args, env = {}) {
      const stubDir = mkdtempSync(join(folder, "run-"));
      const log = join(stubDir, "docker.log");
      writeFileSync(log, "");
      // A fixed umask, so that the modes a test reads do not depend on the one that runs it.
      const result = spawnSync(
        "sh",
        ["-c", 'umask 022; exec sh "$@"', "sh", join(repo, "scripts", script), ...args],
        {
          cwd: folder,
          encoding: "utf8",
          timeout: 60_000,
          env: {
            ...base,
            PATH: `${bin}:${process.env["PATH"] ?? ""}`,
            DOCKER_LOG: log,
            STUB_DIR: stubDir,
            STUB_PRIV_PREFIX: PRIVATE_PREFIX,
            STUB_FAIL: "",
            STUB_RUNNING: "",
            STUB_NO_DATABASE: "",
            STUB_REFERENCED: "",
            STUB_DUMP_EMPTY: "",
            STUB_SFTPGO_DB: "0",
            STUB_ARCHIVE_OUT: "objects 0\nreferenced 0",
            ...env,
          },
        },
      );
      return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        // verify-backup.sh removes its throwaway container on exit, whatever happened.
        calls: readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line !== "" && !line.startsWith("rm ")),
        kept: (tool) =>
          readdirSync(stubDir)
            .filter((name) => new RegExp(`^${tool}-\\d+$`).test(name))
            .sort()
            .map((name) => readFileSync(join(stubDir, name))),
      };
    },
  };
}

/** Whether a call changed a database, or read one to back it up: a question with --command did not. */
export const touchedDatabase = (calls: string[]): boolean =>
  calls.some(
    (call) =>
      /^(compose )?exec .* (psql|pg_restore|pg_dump|dropdb) /.test(call) &&
      (!call.includes("--command=") || /--command=(UPDATE|CREATE|DROP|REVOKE|COMMENT)/.test(call)),
  );

/** Whether a call restored a dump into a database, and not only read one. */
export const restoredDatabase = (call: string): boolean =>
  /^(compose )?exec .* pg_restore /.test(call);

export const sha256 = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

/** What pg_restore prints of api.archive_objects for a database that refers to these objects. */
export const referencedObjects = (contents: string[]): string =>
  [
    "COPY api.archive_objects (sha256, size, stored_at) FROM stdin;",
    ...contents.map((c) => `\\\\x${sha256(c)}\t${c.length}\t2027-01-01 00:00:00+00`),
    "\\.",
    "",
  ].join("\n");

/** A fake age file, as the stand-in reads it. */
export function fakeEncrypt(payload: Buffer, name: string): Buffer {
  return Buffer.concat([Buffer.from(`fake-age age1${name} ${sha256(payload)}\n`), payload]);
}
export function fakeDecrypt(file: Buffer): Buffer {
  return file.subarray(file.indexOf(10) + 1);
}

export function flipByte(path: string): void {
  const bytes = readFileSync(path);
  const at = Math.floor(bytes.length / 2);
  bytes[at] = (bytes[at] ?? 0) ^ 0xff;
  writeFileSync(path, bytes);
}
export function truncate(path: string): void {
  const bytes = readFileSync(path);
  writeFileSync(path, bytes.subarray(0, Math.floor(bytes.length / 2)));
}

/** The lines of `tar -t` for the bytes of a tar. */
export function tarList(bytes: Buffer): string[] {
  const result = spawnSync("tar", ["-tf", "-"], { input: bytes, encoding: "utf8" });
  return result.stdout.split("\n").filter((line) => line !== "");
}

/** An object tree: the files and links of objects/, by their path in it. */
export interface Tree {
  files: Record<string, string>;
  links?: Record<string, string>;
}
export const objectRel = (content: string): string => {
  const hash = sha256(content);
  return `${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`;
};
/** Objects as an archive holds them: <2 hex>/<2 hex>/<64 hex>, named by their SHA-256. */
export function objectTree(contents: string[]): Tree {
  return { files: Object.fromEntries(contents.map((c) => [objectRel(c), c])) };
}
export function writeTree(path: string, tree: Tree): void {
  mkdirSync(path, { recursive: true });
  for (const [rel, content] of Object.entries(tree.files)) {
    mkdirSync(dirname(join(path, rel)), { recursive: true });
    writeFileSync(join(path, rel), content);
  }
  for (const [rel, target] of Object.entries(tree.links ?? {})) {
    mkdirSync(dirname(join(path, rel)), { recursive: true });
    symlinkSync(target, join(path, rel));
  }
}
/** The tar that backup.sh writes of a folder: its `name` folder, with this tree inside. */
export function tarOf(w: World, tree: Tree, name: string): Buffer {
  const staging = w.fresh("tar");
  writeTree(name === "." ? staging : join(staging, name), tree);
  const result = spawnSync("tar", ["-C", staging, "-cf", "-", name]);
  if (result.status !== 0) throw new Error("tar failed");
  return result.stdout;
}

/** An archive folder (objects/ in it) half filled: some objects intact, some with other bytes. */
export function makeArchive(w: World, present: { intact?: string[]; damaged?: string[] }): string {
  const archive = w.fresh("archive");
  writeTree(join(archive, "objects"), {
    files: {
      ...objectTree(present.intact ?? []).files,
      ...Object.fromEntries((present.damaged ?? []).map((c) => [objectRel(c), `${c} (damaged)`])),
    },
  });
  for (const content of [...(present.intact ?? []), ...(present.damaged ?? [])]) {
    chmodSync(join(archive, "objects", objectRel(content)), 0o440);
  }
  return archive;
}

export interface BackupOptions {
  /** Encrypt to the age key of this name (a fake age file of each), else plaintext. */
  age?: string;
  /** The archive objects of the backup. */
  tree?: Tree;
  /** The files of config.tar. */
  config?: Record<string, string>;
  sftpgo?: boolean;
  /** The key that signs SHA256SUMS; `null`: not signed. */
  signWith?: string | null;
  /** Runs once the files are written, before the checksums and the signature. */
  beforeSeal?: (dir: string) => void;
}

/** Writes SHA256SUMS for the files of a backup folder, and signs it. */
export function seal(dir: string, key: string | null): void {
  const names = readdirSync(dir)
    .filter((name) => !name.startsWith("SHA256SUMS") && lstatSync(join(dir, name)).isFile())
    .sort();
  writeFileSync(
    join(dir, "SHA256SUMS"),
    names.map((name) => `${sha256(readFileSync(join(dir, name)))}  ${name}\n`).join(""),
  );
  rmSync(join(dir, "SHA256SUMS.sig"), { force: true });
  if (key !== null) {
    sh("ssh-keygen", ["-q", "-Y", "sign", "-f", key, "-n", "libredi-backup", "SHA256SUMS"], dir);
  }
}

/** A backup as backup.sh writes it, its checksums signed. */
export function makeBackup(w: World, options: BackupOptions = {}): string {
  const dir = w.fresh("backup");
  const put = (name: string, data: Buffer | string): void => {
    const bytes = Buffer.from(data);
    if (options.age === undefined) writeFileSync(join(dir, name), bytes);
    else writeFileSync(join(dir, `${name}.age`), fakeEncrypt(bytes, options.age));
  };
  writeFileSync(join(dir, "backup.txt"), "Libredi backup\ncreated: 2027-01-01T00:00:00Z\n");
  put("roles.sql", "SELECT 'a fictitious role';\n");
  put("database.dump", "a fictitious dump of the database, long enough to cut\n".repeat(20));
  if (options.sftpgo) put("sftpgo.dump", "a fictitious dump of the SFTP gateway\n".repeat(20));
  if (options.config) put("config.tar", tarOf(w, { files: options.config }, "."));
  if (options.tree) {
    if (options.age === undefined) writeTree(join(dir, "archive-objects"), options.tree);
    else put("archive.tar", tarOf(w, options.tree, "objects"));
  }
  options.beforeSeal?.(dir);
  seal(dir, options.signWith === undefined ? w.key : options.signWith);
  return dir;
}

/** Every entry of a folder: type, mode, size, content (or link), so that a change shows. */
export function snapshot(path: string, stat = false): string[] {
  const lines: string[] = [];
  const modeOf = (info: { mode: number }): string => (info.mode & 0o777).toString(8);
  const walk = (current: string, rel: string): void => {
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(current, entry.name);
      const here = `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) lines.push(`l ${here} -> ${readlinkSync(full)}`);
      else if (entry.isDirectory()) {
        lines.push(`d ${here} ${modeOf(lstatSync(full))}`);
        walk(full, here);
      } else {
        // Opened once: what is said of the file and its content are of the same one.
        const file = openSync(full, "r");
        try {
          const info = fstatSync(file);
          const extra = stat ? ` ${info.ino} ${info.mtimeMs}` : "";
          lines.push(`f ${here} ${modeOf(info)} ${sha256(readFileSync(file))}${extra}`);
        } finally {
          closeSync(file);
        }
      }
    }
  };
  walk(path, "");
  return lines;
}
