#!/bin/sh
# What scripts/restore.sh and scripts/verify-backup.sh do with a backup that cannot be restored, with
# the real tools: PostgreSQL of the Compose stack alone, its pg_dump and pg_restore, age and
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
  docker rm --force "$COMPOSE_PROJECT_NAME-writer" >/dev/null 2>&1 || true
  (cd "$stack" && docker compose down --volumes --rmi local --timeout 2) >/dev/null 2>&1 || true
  chmod -R u+w "$work"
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
  (cd "$stack" && docker compose exec -T postgres pg_dump --username=libredi --dbname=libredi) |
    grep -v -E '^\\(un)?restrict ' | sha256sum
  sql --command="SELECT rolname, rolpassword FROM pg_authid ORDER BY 1" | sha256sum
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
rm -f "$(object "$second")"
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
# Sixteen bytes near the end, in the data of a table.
scratched() {
  size=$(wc -c <"$work/plain")
  head -c $((size - 3000)) "$work/plain"
  printf 'XXXXXXXXXXXXXXXX'
  tail -c 2984 "$work/plain"
}

# 3. Where the backup comes from, and its key.
refused "a backup signed by another server" "the signature does not match" \
  restore "$good" --signer "$work/keys/sign-other.pub" --yes
refused "the private key of someone else" "nothing was changed" \
  restore "$good" --identity "$work/keys/other.txt" --yes
refused "the same, checked" "decrypting" verify "$good" --identity "$work/keys/other.txt"

# 4. Files cut or changed, whose checksums and signature are right.
broken
half_file="$work/broken/database.dump.age"
head -c "$(($(wc -c <"$good/database.dump.age") / 2))" "$good/database.dump.age" >"$half_file"
refused "an encrypted dump cut, its checksums as they were" "the backup is damaged" \
  restore "$work/broken" --yes
seal
refused "an encrypted dump cut before it was signed" "nothing was changed" restore "$work/broken" --yes
refused "the same, checked" "decrypting database.dump" verify "$work/broken"
broken
rewrite database.dump half
seal
refused "a dump cut before it was encrypted" "nothing was changed" restore "$work/broken" --yes
refused "the same, checked" "pg_restore" verify "$work/broken"
broken
rewrite archive.tar head -c 2000 # among its entries: half of it is in the zeros that end a tar
seal
refused "an archive cut before it was encrypted" "nothing was changed" restore "$work/broken" --yes
broken
rewrite database.dump scratched
seal
refused "a dump with damaged data" "as it was before" restore "$work/broken" --yes
broken
rewrite roles.sql sh -c 'cat; echo "CREATE ROLE half_made; SELECT no_such_function();"'
seal
refused "roles that cannot all be created" "the data is as it was before" restore "$work/broken" --yes

# 5. A restore that PostgreSQL refuses in the middle: an object made by hand on a table of Libredi
# keeps the table from being replaced. Everything done before it is undone.
sql --command="CREATE VIEW public.by_hand AS SELECT id FROM api.messages"
cp "$work/before" "$work/before-view"
fingerprint >"$work/before"
refused "a table that something made by hand depends on" "the data is as it was before" \
  restore "$good" --yes
sql --command="DROP VIEW public.by_hand"
mv "$work/before-view" "$work/before"

# 6. A file that the database refers to and nothing has.
broken
rewrite archive.tar sh -c "mkdir '$work/cut' && tar -x -C '$work/cut' && rm -f '$work/cut/objects/'*/*/$second && tar -C '$work/cut' -cf - objects"
seal
refused "an object that neither the backup nor the archive has" "$second" restore "$work/broken" --yes
refused "the same, checked" "1 objects the database refers to are not in the backup" verify "$work/broken"

# 7. A service that writes.
docker run --detach --name "$COMPOSE_PROJECT_NAME-writer" --network none \
  --label "com.docker.compose.project=$COMPOSE_PROJECT_NAME" --label com.docker.compose.service=worker \
  --entrypoint sleep "$image" 600 >/dev/null
refused "a worker that runs" "docker compose stop worker" restore "$good" --yes
docker rm --force "$COMPOSE_PROJECT_NAME-writer" >/dev/null

# 8. Without --yes, a good backup is sound, and nothing changes.
status=0
restore "$good" >"$work/out" 2>&1 || status=$?
if [ "$status" != 2 ] || ! grep -q "The backup is sound" "$work/out"; then
  cat "$work/out" >&2
  fail "without --yes: exit status $status"
fi
fingerprint | diff "$work/before" - >&2 || fail "without --yes, something changed"
echo "ok: a good backup without --yes"

# 9. The good backup, into an archive that lacks a file and has another one damaged.
chmod u+w "$(object "$first")"
printf 'damaged' >"$(object "$first")"
restore "$good" --yes >"$work/out" 2>&1 || { cat "$work/out" >&2; fail "a good backup does not restore"; }
grep -q "and 2 archive objects" "$work/out" || { cat "$work/out" >&2; fail "the two objects were not written"; }
# But for the modes of the files, which a restore makes as the archive does.
fingerprint | sed 's/ [0-7][0-7][0-7] / /' >"$work/after"
sed 's/ [0-7][0-7][0-7] / /' "$work/backed-up" | diff - "$work/after" >&2 ||
  fail "the restored stack is not the one backed up (< backed up, > restored)"
verify "$good" >/dev/null 2>&1 || fail "the good backup does not verify"
echo "ok: a good backup, into a damaged archive"
echo "OK: every broken backup refused with nothing changed, and the good one restored"
