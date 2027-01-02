#!/bin/sh
# What scripts/restore.sh and scripts/verify-backup.sh do with a backup that cannot be restored
# (and scripts/check-upgrade.sh with a check that writes), with the real tools: PostgreSQL of the Compose stack alone, its pg_dump and pg_restore, age and
# ssh-keygen. Each backup is broken in one way, and restored over a database that holds other data:
# the script must refuse it, and leave that database and the archive byte for byte as they were.
# Then a good backup restores into a half-filled archive, with the same bytes as the one backed up.
#
#   scripts/test-restore.sh
#
# The stack is a copy of this checkout in a temporary folder, under a project of its own; both are
# removed at the end. The refusals that need no PostgreSQL are in
# packages/service-kit/src/restore-refusals.script.test.ts. Needs docker and ssh-keygen.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
COMPOSE_PROJECT_NAME="libredi-test-restore-$$"
export COMPOSE_PROJECT_NAME
unset LIBREDI_BACKUP_IDENTITY LIBREDI_BACKUP_SIGNER LIBREDI_BACKUP_RECIPIENTS \
  LIBREDI_BACKUP_SIGNING_KEY LIBREDI_CONFIG_PATH COMPOSE_FILE COMPOSE_PROFILES
stack="$work/stack"

cleanup() {
  status=$?
  (cd "$stack" && docker compose down --volumes --rmi local --timeout 2) >/dev/null 2>&1 || true
  chmod -R u+w "$work" || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
fail() {
  echo "test-restore: $*" >&2
  exit 1
}

# 1. PostgreSQL with the migrations, a message and its two files.
mkdir -p "$stack/services/connectors"
cp -R "$repo/scripts" "$repo/infra" "$repo/compose.yaml" "$repo/.env.example" "$stack/"
cp "$repo/services/connectors/connectors.compose.json" "$stack/services/connectors/"
(cd "$stack" && scripts/init-env.sh >/dev/null && docker compose up --build --detach --wait postgres) \
  >"$work/up.log" 2>&1 || { tail -n 20 "$work/up.log" >&2; fail "PostgreSQL did not start"; }
sql() {
  (cd "$stack" && docker compose exec -T postgres psql --username=libredi --dbname=libredi \
    --set=ON_ERROR_STOP=1 --quiet --tuples-only --no-align "$@")
}
for migration in "$repo"/packages/db/migrations/*.sql; do
  sql --single-transaction <"$migration" >/dev/null 2>"$work/migration" ||
    { cat "$work/migration" >&2; fail "$migration failed"; }
done
# As the runner of packages/db records them: verify-backup.sh reads the last one.
sql >/dev/null <<'SQL'
CREATE SCHEMA libredi_migrations;
CREATE TABLE libredi_migrations.applied (version integer PRIMARY KEY, name text NOT NULL);
INSERT INTO libredi_migrations.applied VALUES (1, 'fictitious');
INSERT INTO api.environments (key, name) VALUES ('test', 'Test');
INSERT INTO api.partners (environment_id, name) SELECT id, 'Sample Retail' FROM api.environments;
INSERT INTO api.reference_counters (environment_id, partner_id, kind, next_value)
  SELECT environment_id, id, 'interchange', 41 FROM api.partners;
-- Most of the dump, and incompressible: the middle of the file is among its data.
CREATE TABLE public.large AS SELECT sha512(i::text::bytea) AS noise FROM generate_series(1, 40000) i;
SQL
archive="$stack/data/archive"
# Puts a file in the archive, and tells the database of it; prints its SHA-256.
store() {
  hash=$(printf '%s' "$1" | sha256sum | cut -d' ' -f1)
  folder="$archive/objects/$(echo "$hash" | cut -c1-2)/$(echo "$hash" | cut -c3-4)"
  mkdir -p "$folder"
  printf '%s' "$1" >"$folder/$hash"
  sql --command="INSERT INTO api.archive_objects (sha256, size) VALUES (decode('$hash', 'hex'), ${#1})"
  echo "$hash"
}
object() { echo "$archive/objects/$(echo "$1" | cut -c1-2)/$(echo "$1" | cut -c3-4)/$1"; }
first=$(store "UNB+UNOC:3+first'")
second=$(store "UNB+UNOC:3+second'")
sql --command="INSERT INTO api.messages (environment_id, direction, file_sha256) SELECT id, 'inbound', decode('$first', 'hex') FROM api.environments"

# Everything a restore may change: the whole database as SQL, the roles, and the archive. The
# \restrict lines of pg_dump hold a key drawn at each run.
fingerprint() {
  (cd "$stack" && docker compose exec -T postgres pg_dump --username=libredi --dbname=libredi) \
    >"$work/now.sql" || fail "the fingerprint: pg_dump failed"
  grep -v -E '^\\(un)?restrict ' "$work/now.sql" | sha256sum
  sql --command="SELECT rolname, rolpassword FROM pg_authid ORDER BY 1" >"$work/now.roles" ||
    fail "the fingerprint: the roles"
  sha256sum <"$work/now.roles"
  (cd "$archive" && find . ! -name objects -printf '%p %m ' -type f -exec sha256sum {} \; -o ! -name objects -printf '\n') | sort
}

# 2. The keys, and a good backup.
mkdir "$work/keys"
image=$(cd "$stack" && docker compose config --images postgres)
tool() {
  entry=$1
  shift
  docker run --rm --interactive --network none --user "$(id -u):$(id -g)" \
    --volume "$work/keys:/keys" --entrypoint "$entry" "$image" "$@"
}
for name in mine other; do
  tool age-keygen -o "/keys/$name.txt" 2>/dev/null
  tool age-keygen -y "/keys/$name.txt" >"$work/keys/$name.pub.txt"
  ssh-keygen -q -t ed25519 -N '' -C test -f "$work/keys/sign-$name"
done
# The folder of the archive is the one of the services: backed up as they wrote it.
good="$work/good"
"$stack/scripts/backup.sh" --recipients "$work/keys/mine.pub.txt" --sign-key "$work/keys/sign-mine" \
  --archive "$archive" --no-config --out "$good" >/dev/null || fail "backup.sh failed"
fingerprint >"$work/backed-up"

restore() {
  backup=$1
  shift
  case " $* " in *" --advance-numbering "*) ;; *) set -- --no-advance "$@" ;; esac
  "$stack/scripts/restore.sh" "$backup" --signer "$work/keys/sign-mine.pub" --archive "$archive" \
    --identity "$work/keys/mine.txt" "$@"
}
verify() {
  backup=$1
  shift
  "$stack/scripts/verify-backup.sh" "$backup" --signer "$work/keys/sign-mine.pub" \
    --identity "$work/keys/mine.txt" "$@"
}

# What is there before each attempt: data written since the backup, and one file lost.
sql --command="INSERT INTO api.environments (key, name) VALUES ('since', 'Made since the backup')"
# An object made by hand on a table of Libredi, which a restore over the database would stumble on.
sql --command="CREATE VIEW public.by_hand AS SELECT id FROM api.messages"
rm -f "$(object "$second")"
databases() { sql --command="SELECT datname FROM pg_database ORDER BY 1"; }
databases >"$work/databases"
fingerprint >"$work/before"
! cmp -s "$work/backed-up" "$work/before" || fail "the fingerprint does not see a change"

# refused <what is broken> <message> <command...>: it exits 1, says so, and changes nothing.
refused() {
  what=$1 message=$2
  shift 2
  status=0
  "$@" >"$work/out" 2>&1 || status=$?
  [ "$status" = 1 ] || { cat "$work/out" >&2; fail "$what: exit status $status, not 1"; }
  grep -q -F -e "$message" "$work/out" || { cat "$work/out" >&2; fail "$what: does not say '$message'"; }
  fingerprint | diff "$work/before" - >&2 || fail "$what: the restore changed something (< before, > after)"
  databases | diff "$work/databases" - >&2 || fail "$what: the restore left a database behind"
  echo "ok: $what"
}
# A copy of the good backup to break, and its checksums made and signed again after: only what reads
# the files themselves can then tell.
broken() {
  rm -rf "$work/broken"
  cp -R "$good" "$work/broken"
  chmod -R u+w "$work/broken"
}
seal() {
  (cd "$work/broken" && rm -f SHA256SUMS SHA256SUMS.sig && sha256sum -- * >"$work/sums" &&
    mv "$work/sums" SHA256SUMS && ssh-keygen -q -Y sign -f "$work/keys/sign-mine" -n libredi-backup SHA256SUMS 2>/dev/null)
}
# Changes the plain bytes of a file of the copy: decrypted, through the command, encrypted again.
rewrite() {
  file="$work/broken/$1.age"
  shift
  tool age --decrypt --identity /keys/mine.txt <"$file" >"$work/plain"
  "$@" <"$work/plain" >"$work/changed"
  ! cmp -s "$work/plain" "$work/changed" || fail "the file was not changed: $*"
  tool age --encrypt --recipients-file /keys/mine.pub.txt <"$work/changed" >"$file"
}
half() { head -c "$(($(wc -c <"$work/plain") / 2))"; }
# Sixteen bytes in the middle, in the data of public.large.
scratched() {
  size=$(wc -c <"$work/plain")
  head -c $((size / 2)) "$work/plain"
  printf 'XXXXXXXXXXXXXXXX'
  tail -c $((size - size / 2 - 16)) "$work/plain"
}
# The tar of an archive, after the command has changed its folder objects/.
changed_archive() {
  rm -rf "$work/cut"
  mkdir "$work/cut"
  (cd "$work/cut" && tar -x && chmod -R u+w . && "$@" && tar -cf - objects)
}
within() { echo "objects/$(echo "$1" | cut -c1-2)/$(echo "$1" | cut -c3-4)/$1"; }
altered() { printf 'altered' >"$(within "$1")"; }
misplaced() { mkdir -p objects/00/00 && mv "$(within "$1")" objects/00/00/; }
linked() { ln -s ../../../../outside objects/00-link; }

# 3. Where the backup comes from, and its key.
refused "a backup signed by another server" "the signature does not match" \
  restore "$good" --signer "$work/keys/sign-other.pub" --yes
refused "the private key of someone else" "decrypting roles.sql" \
  restore "$good" --identity "$work/keys/other.txt" --yes
refused "the same, checked" "decrypting" verify "$good" --identity "$work/keys/other.txt"

# 4. Files cut or changed, whose checksums and signature are right.
broken
half_file="$work/broken/database.dump.age"
head -c "$(($(wc -c <"$good/database.dump.age") / 2))" "$good/database.dump.age" >"$half_file"
refused "an encrypted dump cut, its checksums as they were" "the backup is damaged" \
  restore "$work/broken" --yes
seal
refused "an encrypted dump cut before it was signed" "decrypting database.dump" restore "$work/broken" --yes
refused "the same, checked" "decrypting database.dump" verify "$work/broken"
# Cut among the list of its contents, which the restore reads first; then among the data.
broken
rewrite database.dump head -c 5000
seal
refused "a dump cut at its start, before it was encrypted" \
  "reading the dump of the database failed: nothing was changed" restore "$work/broken" --yes
broken
rewrite database.dump half
seal
refused "a dump cut in the middle, before it was encrypted" "the databases are as they were before" \
  restore "$work/broken" --yes
refused "the same, checked" "pg_restore" verify "$work/broken"
broken
rewrite archive.tar head -c 2000 # among its entries: half of it is in the zeros that end a tar
seal
refused "an archive cut before it was encrypted" "unpacking the archive failed: nothing was changed" \
  restore "$work/broken" --yes
broken
rewrite database.dump scratched
seal
refused "a dump with damaged data" "the databases are as they were before" restore "$work/broken" --yes
broken
rewrite roles.sql sh -c 'cat; echo "CREATE ROLE half_made; SELECT no_such_function();"'
seal
refused "roles that cannot all be created" "the data is as it was before" restore "$work/broken" --yes
# Seen before Libredi's database is replaced, not at the step after.
broken
printf 'not a dump' | tool age --encrypt --recipients-file /keys/mine.pub.txt >"$work/broken/sftpgo.dump.age"
seal
refused "a dump of the SFTP gateway that is none" "reading sftpgo.dump failed: nothing was changed" \
  restore "$work/broken" --yes

# 5. A file that the database refers to and nothing has.
broken
rewrite archive.tar changed_archive rm "$(within "$second")"
seal
refused "an object that neither the backup nor the archive has" "$second" restore "$work/broken" --yes
refused "the same, checked" "1 objects the database refers to are not in the backup" verify "$work/broken"

for change in altered misplaced; do
  broken
  rewrite archive.tar changed_archive "$change" "$first"
  seal
  refused "an object $change" "damaged or misplaced objects in the backup" restore "$work/broken" --yes
  [ "$change" != altered ] ||
    refused "the same, checked" "1 damaged archive objects" verify "$work/broken"
done
broken
rewrite archive.tar changed_archive linked
seal
refused "a link among the objects" "links or special files" restore "$work/broken" --yes

# 6. A service that is connected to the database.
sql --command="SELECT pg_sleep(600)" >/dev/null 2>&1 &
tries=0
until [ "$(sql --command="SELECT count(*) FROM pg_stat_activity WHERE wait_event = 'PgSleep'")" = 1 ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 50 ] || fail "the session that stands for a service did not connect"
  sleep 0.2
done
refused "a service that runs" "the database is in use (libredi)" restore "$good" --yes
sql --command="SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE wait_event = 'PgSleep'" >/dev/null
wait

# 7. Without --yes, a good backup is sound, and nothing changes.
status=0
restore "$good" >"$work/out" 2>&1 || status=$?
if [ "$status" != 2 ] || ! grep -q "The backup is sound" "$work/out"; then
  cat "$work/out" >&2
  fail "without --yes: exit status $status"
fi
fingerprint | diff "$work/before" - >&2 || fail "without --yes, something changed"
echo "ok: a good backup without --yes"

# 8. The good backup, into an archive that lacks a file and has another one damaged.
chmod u+w "$(object "$first")"
printf 'damaged' >"$(object "$first")"
restore "$good" --yes >"$work/out" 2>&1 || { cat "$work/out" >&2; fail "a good backup does not restore"; }
grep -q "and 2 archive objects" "$work/out" || { cat "$work/out" >&2; fail "the two objects were not written"; }
# But for the modes of the files, which a restore makes as the archive does.
fingerprint | sed 's/ [0-7][0-7][0-7] / /' >"$work/after"
sed 's/ [0-7][0-7][0-7] / /' "$work/backed-up" | diff - "$work/after" >&2 ||
  fail "the restored stack is not the one backed up (< backed up, > restored)"
# What came in since the backup is not lost: the database that was in use is set aside.
aside=$(sql --command="SELECT datname FROM pg_database WHERE datname LIKE 'libredi_before_%'")
[ "$(sql --dbname="$aside" --command="SELECT count(*) FROM api.environments WHERE key = 'since'")" = 1 ] ||
  fail "the database set aside ($aside) lacks what came in since the backup"
verify "$good" >/dev/null 2>&1 || fail "the good backup does not verify"
echo "ok: a good backup, into a damaged archive"

# 9. The numbering past what was sent since the backup.
restore "$good" --yes --advance-numbering 1000 >"$work/out" 2>&1 ||
  { cat "$work/out" >&2; fail "a good backup does not restore with --advance-numbering"; }
next=$(sql --command="SELECT next_value FROM api.reference_counters")
[ "$next" = 1041 ] || fail "the next reference is $next, not 1041"
echo "ok: the numbering advanced"

# 10. A check of an upgrade cannot write, whatever its SQL says.
printf -- '-- Title: a check that writes\nDELETE FROM api.messages;\n' >"$stack/scripts/upgrade-checks/zz-writes.sql"
status=0
"$stack/scripts/check-upgrade.sh" >"$work/out" 2>&1 || status=$?
if [ "$status" != 2 ] || ! grep -q "read-only transaction" "$work/out"; then
  cat "$work/out" >&2
  fail "a check that writes: exit status $status, not 2"
fi
[ "$(sql --command='SELECT count(*) FROM api.messages')" = 1 ] || fail "a check deleted the messages"
echo "ok: a check of an upgrade that writes"
echo "OK: every broken backup refused with nothing changed, and the good one restored"
