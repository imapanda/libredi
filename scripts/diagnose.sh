#!/bin/sh
# The diagnosis of a Libredi installation, for the person who runs it: everything a command can
# check on the machine itself, before asking for help, after an install, an upgrade or a restore.
# It runs scripts/check-stack.sh, check-postgres.sh and check-storage.sh, then checks what they do
# not: the images against the release, the settings and the networks of the running containers, the
# migrations against the files of the release, the database with each service's own role, the
# clocks, the proxy and its certificate, the SFTP gateway's host keys, and every endpoint of the
# connectors (a connection and a login, no transfer). See docs/operations.md#diagnose-an-installation.
#
#   scripts/diagnose.sh [--json] [--quiet] [--skip-endpoints] [--backups <folder>]
#                       [--metrics <folder>]
#
# --json            one JSON document instead of the lines, for a program
# --quiet           print only the warnings and the failures
# --skip-endpoints  do not connect to the partners' servers, the mailboxes and the webhooks
# --backups         the folder of the backups of scripts/backup.sh: how old the newest is, and how
#                   full the folder's volume
# --metrics         the folder the scripts write their figures to; default LIBREDI_METRICS_PATH
#                   (of .env), or ./data/metrics, as for check-stack.sh
#
# One line for each check: pass, warn or fail, what was checked, what was found and, after an
# arrow, what to do. Exits 0 when nothing failed (warnings included), 1 when a check failed, 2 on a
# wrong option or without Docker. It changes nothing: its queries are read-only, and it sends no
# file and no mail (scripts/pitr-check.sh, where it is on, closes a file of the database's log, as cron
# has it do each minute). It prints names, versions, states and counts: never a secret, nor what a file
# holds.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
json=""
quiet=""
endpoints=1
backups=""
metrics=""

usage() {
  echo "Usage: scripts/diagnose.sh [--json] [--quiet] [--skip-endpoints] [--backups <folder>] [--metrics <folder>]" >&2
}
while [ $# -gt 0 ]; do
  case "$1" in
    --json) json=1; shift ;;
    --quiet) quiet=1; shift ;;
    --skip-endpoints) endpoints=""; shift ;;
    --backups | --metrics)
      [ $# -ge 2 ] || { echo "diagnose: $1 needs a folder" >&2; usage; exit 2; }
      [ -d "$2" ] || { echo "diagnose: $1: no folder $2" >&2; exit 2; }
      folder=$(cd "$2" && pwd)
      if [ "$1" = --backups ]; then backups=$folder; else metrics=$folder; fi
      shift 2
      ;;
    -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
    *) echo "diagnose: unknown argument $1" >&2; usage; exit 2 ;;
  esac
done
for tool in docker curl awk sed; do
  command -v "$tool" >/dev/null 2>&1 || { echo "diagnose: $tool is needed" >&2; exit 2; }
done

cd "$repo"
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
tab=$(printf '\t')
: >"$work/results"

# --- What is reported -----------------------------------------------------------------------------

passed=0
warned=0
failed=0
# report pass|warn|fail <check> <what was found> [<what to do>]
#
# Text from outside (a container, the database, a server) goes without control characters, those of
# C1, the bidirectional ones and those that show nothing included, as in check-go-live.sh: it can
# neither rewrite the terminal nor hide a line. U+200B-200F, 2028-202E, 2060-206F, 061C, FEFF.
c1=$(printf '\302[\200-\237]')
bidi=$(printf '\342\200[\213-\217\250-\256]|\342\201[\240-\257]|\330\234|\357\273\277')
report() {
  case "$1" in
    pass) passed=$((passed + 1)) ;;
    warn) warned=$((warned + 1)) ;;
    *) failed=$((failed + 1)) ;;
  esac
  shown=1
  if [ -n "$json" ] || { [ -n "$quiet" ] && [ "$1" = pass ]; }; then shown=""; fi
  LC_ALL=C LEVEL=$1 CHECK=$2 FOUND=$3 NEXT=${4:-} SHOWN=$shown awk -v results="$work/results" -v c1="$c1" -v bidi="$bidi" '
    # Bytes that are not UTF-8 would make a JSON document that no program reads.
    function utf8(s,   out) {
      while (match(s, /[\200-\377]/)) {
        out = out substr(s, 1, RSTART - 1); s = substr(s, RSTART)
        if (match(s, /^([\302-\337][\200-\277]|[\340-\357][\200-\277][\200-\277]|[\360-\364][\200-\277][\200-\277][\200-\277])/)) {
          out = out substr(s, 1, RLENGTH); s = substr(s, RLENGTH + 1)
        } else { out = out "?"; s = substr(s, 2) }
      }
      return out s
    }
    function text(s) {
      gsub(/[\t\n]+/, " ", s); gsub(/[\001-\037\177]/, "", s); s = utf8(s); gsub(c1, "", s); gsub(bidi, "", s)
      sub(/^ +/, "", s); sub(/ +$/, "", s)
      return s
    }
    BEGIN {
      check = text(ENVIRON["CHECK"]); found = text(ENVIRON["FOUND"]); next_step = text(ENVIRON["NEXT"])
      printf "%s\t%s\t%s\t%s\n", ENVIRON["LEVEL"], check, found, next_step >>results
      if (ENVIRON["SHOWN"]) printf "%-4s  %s: %s%s\n", ENVIRON["LEVEL"], check, found, (next_step == "" ? "" : " -> " next_step)
    }'
}
# The end: the count, or the JSON document, and the exit status.
finish() {
  if [ -n "$json" ]; then
    LC_ALL=C awk -F '\t' -v at="$(date -u +%Y-%m-%dT%H:%M:%SZ)" -v version="$version" \
      -v passed="$passed" -v warned="$warned" -v failed="$failed" '
      function quoted(s) { gsub(/\\/, "\\\\", s); gsub(/"/, "\\\"", s); return "\"" s "\"" }
      BEGIN {
        printf "{\"schemaVersion\":1,\"at\":%s,\"version\":%s,\"status\":\"%s\",", quoted(at),
          (version == "" ? "null" : quoted(version)), (failed > 0 ? "fail" : (warned > 0 ? "warn" : "pass"))
        printf "\"counts\":{\"pass\":%d,\"warn\":%d,\"fail\":%d},\"checks\":[", passed, warned, failed
      }
      { printf "%s\n{\"check\":%s,\"status\":%s,\"message\":%s,\"next\":%s}", (NR > 1 ? "," : ""),
          quoted($2), quoted($1), quoted($3), ($4 == "" ? "null" : quoted($4)) }
      END { print "\n]}" }' "$work/results"
  elif [ "$failed" -gt 0 ] || [ "$warned" -gt 0 ] || [ -z "$quiet" ]; then
    [ -n "$quiet" ] || echo
    echo "$failed failed, $warned warnings, $passed passed"
  fi
  [ "$failed" -eq 0 ] || exit 1
  exit 0
}

# A setting of .env: the last line that sets it, without quotes, a comment or a carriage return.
setting() {
  sed -n "s/^$1=//p" .env 2>/dev/null | tail -n 1 | tr -d '\r' |
    sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/" -e 's/[[:space:]][[:space:]]*#.*$//'
}
# What a tag or a digest of an image can hold, and nothing else.
version=$(setting LIBREDI_VERSION | LC_ALL=C tr -cd 'A-Za-z0-9._+:@/-')
# Every call to Docker or PostgreSQL has a time limit, as in check-stack.sh.
limit=${CHECK_STACK_TIMEOUT:-20}
compose() { timeout "$limit" docker compose "$@"; }
bounded() { timeout "$limit" docker "$@"; }

# --- The installation, its images and its containers ----------------------------------------------

if ! bounded version --format '{{.Server.Version}}' >/dev/null 2>"$work/error"; then
  report fail docker "Docker does not answer: $(tail -n 1 "$work/error")" \
    "sudo systemctl status docker, and check that $(id -un) is in the group docker (docs/troubleshooting.md#installing)"
  finish
fi
# What Compose says it cannot read, without the values: an error of its own ends with the text that
# it could not interpolate, which can be a password.
compose_error() {
  grep -o -m 1 -e 'required variable [A-Za-z0-9_]* is missing a value' \
    -e 'invalid interpolation format for [A-Za-z0-9_.-]*' -e 'yaml: line [0-9]*' \
    -e '[^ "/]*\.ya\{0,1\}ml: no such file or directory' "$1" 2>/dev/null ||
    echo "docker compose config --quiet says why"
}
# The stack as Compose resolves it, .env and override files included. It holds the passwords: kept
# in this shell, never written or printed.
if ! stack=$(compose config 2>"$work/error"); then
  report fail settings "Compose cannot read the stack of $repo: $(compose_error "$work/error")" \
    "fix .env or compose.override.yaml; scripts/init-env.sh adds the settings a version needs"
  finish
fi
# One line for each service, `service|image|networks` (an empty image: built here; the networks by
# their real names), and `env service NAME=value` for the settings of the services read below. It
# reads the one layout `docker compose config` writes (two spaces a level), not YAML in general.
printf '%s\n' "$stack" | awk '
  function name(s) { sub(/:$/, "", s); gsub(/"/, "", s); return s }
  /^[a-z]/ { top = $1; next }
  top == "services:" && /^  [^ ]/ { service = name($1); order[++n] = service; key = ""; next }
  top == "services:" && /^    [^ -]/ { key = $1; if (key == "image:") image[service] = $2; next }
  top == "services:" && key == "networks:" && /^      [^ ]/ { nets[service] = nets[service] " " name($1); next }
  top == "networks:" && /^  [^ ]/ { net = name($1); next }
  top == "networks:" && /^    name:/ { real[net] = $2 }
  END {
    for (i = 1; i <= n; i++) {
      count = split(nets[order[i]], list, " "); line = ""
      for (j = 1; j <= count; j++) line = line " " (list[j] in real ? real[list[j]] : list[j])
      print order[i] "|" image[order[i]] "|" substr(line, 2)
    }
  }' >"$work/expected"
# The value of a variable of a service, as its container would get it: `config` writes a $ as $$,
# and quotes a text that YAML would take for something else.
variable() {
  printf '%s\n' "$stack" | awk -v service="$1" -v wanted="$2:" '
    /^[a-z]/ { top = $1; next }
    top == "services:" && /^  [^ ]/ { current = $1; sub(/:$/, "", current); next }
    top == "services:" && current == service && /^    [^ -]/ { key = $1; next }
    top == "services:" && current == service && key == "environment:" && $1 == wanted {
      sub(/^ *[^ ]+ ?/, ""); print; exit
    }' | sed -e '/^"/{s/^"\(.*\)"$/\1/;s/\\\(["\\]\)/\1/g;}' -e "/^'/{s/^'\\(.*\\)'\$/\\1/;s/''/'/g;}" -e 's/\$\$/$/g'
}
# The same, as the running container got it.
running() {
  bounded inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null | sed -n "s/^$2=//p" | head -n 1
}
runs() { grep -q "^$1|" "$work/expected"; }

if [ -f .libredi-install ]; then
  installed=$(sed -n 's/^version=//p' .libredi-install | head -n 1)
  state=$(sed -n 's/^state=//p' .libredi-install | head -n 1)
  if [ "${state:-complete}" != complete ]; then
    report fail installation "the install or the upgrade to ${installed:-?} did not end ($state)" \
      "run the same install.sh command again: it takes up where it stopped (docs/install.md#install-with-the-script)"
  elif [ -n "$version" ] && [ "${installed#v}" != "$version" ] && [ "${installed#images:}" != "$version" ]; then
    report fail installation "the files are those of $installed, and .env runs the images of $version" \
      "run install.sh --upgrade with the version you want: it changes the files and the images together, which LIBREDI_VERSION changed by hand does not (docs/upgrades.md)"
  else
    report pass installation "$installed, installed with install.sh"
  fi
else
  report pass installation "a checkout, not an installation of install.sh${version:+ (images of $version)}"
fi

# A rotation of scripts/rotate.sh that did not end: the next run of the same command finishes it.
if [ -d .rotation ]; then
  unfinished=$(find .rotation -mindepth 1 -maxdepth 1 -type f ! -name lock ! -name replicas ! -name '*.new' 2>/dev/null | sed 's|.*/||' | sort | tr '\n' ' ')
  # What a run that was killed left, when none runs: each can hold a secret.
  if [ -f .rotation/lock ] && flock -n .rotation/lock true 2>/dev/null; then
    left=$(find .env.new .rotation -maxdepth 1 \( -name .env.new -o -name 'work.*' -o -name '*.new' \) 2>/dev/null | sort | tr '\n' ' ')
    [ -z "$left" ] || report warn rotation "files of a run that was killed, which can hold secrets: ${left% }" \
      "the next scripts/rotate.sh removes them; or: rm -r ${left% }"
  fi
  # The one that has options says which it ran with.
  command=$(sed -n 's/^COMMAND=//p' ".rotation/${unfinished%% *}" 2>/dev/null | head -n 1)
  [ -z "$unfinished" ] || report warn rotation "stopped before its end: ${unfinished% }" \
    "run scripts/rotate.sh ${command:-${unfinished%% *}} again: it goes on from there (docs/security-operations.md#rotations)"
fi

# One line for each container:
# service|id|state|image name|image id|settings|networks|restarts|killed for memory|one-off
# Not those of `docker compose run`, such as the check of the archive, which reads for hours with the
# settings of `migrate` and more: they end by themselves.
listed=1
containers=$(compose ps --all --quiet 2>/dev/null) || listed=""
: >"$work/containers"
if [ -n "$containers" ]; then
  # shellcheck disable=SC2016,SC2086 # a template of Go, a list of ids
  bounded inspect --format '{{index .Config.Labels "com.docker.compose.service"}}|{{.Id}}|{{.State.Status}}|{{.Config.Image}}|{{.Image}}|{{index .Config.Labels "com.docker.compose.config-hash"}}|{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}|{{.RestartCount}}|{{.State.OOMKilled}}|{{index .Config.Labels "com.docker.compose.oneoff"}}' \
    $containers >"$work/inspected" 2>/dev/null || listed=""
  grep -v '|True$' "$work/inspected" | sort >"$work/containers"
fi
# The first container of a service that runs.
container() { awk -F '|' -v s="$1" '$1 == s && $3 == "running" { print $2; exit }' "$work/containers"; }

if [ -z "$listed" ]; then
  report fail images "the containers could not be listed within $limit s: their images, settings and networks are not checked" \
    "docker compose ps --all; give Docker more time with CHECK_STACK_TIMEOUT=60 scripts/diagnose.sh"
elif [ ! -s "$work/containers" ]; then
  report fail images "no container of this stack exists" "docker compose up --detach --wait"
else
  wrong=""
  renewed=""
  built=""
  unknown=""
  while IFS='|' read -r service _ _ image image_id _; do
    [ -n "$service" ] || continue
    expected=$(awk -F '|' -v s="$service" '$1 == s { print $2; exit }' "$work/expected")
    if [ -z "$expected" ]; then
      runs "$service" && built="$built $service"
    elif [ "$expected" != "$image" ]; then
      wrong="$wrong $service ($image)"
    else
      now=$(bounded image inspect --format '{{.Id}}' "$image" 2>/dev/null || true)
      if [ -z "$now" ]; then
        unknown="$unknown $service"
      elif [ "$now" != "$image_id" ]; then
        renewed="$renewed $service"
      fi
    fi
  done <"$work/containers"
  if [ -n "$wrong" ]; then
    report fail images "not the images of ${version:-the settings}:$wrong" \
      "docker compose up --detach --wait, after the checks of docs/upgrades.md when the version changed"
  elif [ -n "$renewed" ]; then
    report warn images "an image pulled since is not the one that runs:$renewed" "docker compose up --detach --wait"
  elif [ -n "$unknown" ]; then
    report warn images "the image that these services run is not on this machine under its name, or Docker did not say:$unknown" \
      "docker image ls; docker compose pull, then docker compose up --detach --wait"
  elif [ -n "$version" ]; then
    report pass images "every container runs the image of Libredi $version"
  else
    report pass images "every container runs the image its service names${built:+ (built here:$built)}"
  fi

  # A container keeps the settings it was created with: an .env or an override changed since is not
  # applied. Compose writes the hash of them on the container.
  stale=""
  compared=""
  if hashes=$(compose config --hash '*' 2>/dev/null) && [ -n "$hashes" ]; then
    compared=1
    while IFS='|' read -r service _ _ _ _ hash _; do
      [ -n "$service" ] || continue
      now=$(printf '%s\n' "$hashes" | awk -v s="$service" '$1 == s { print $2; exit }')
      [ -z "$now" ] || [ -z "$hash" ] || [ "$now" = "$hash" ] || stale="$stale $service"
    done <"$work/containers"
  fi
  stale=$(printf '%s' "$stale" | tr ' ' '\n' | sort -u | tr '\n' ' ')
  if [ -n "${stale# }" ]; then
    report warn settings "the settings changed since these services started:${stale% }" "docker compose up --detach --wait"
  elif [ -z "$compared" ]; then
    report fail settings "Compose did not say within $limit s with which settings each service should run: not compared" \
      "docker compose config --hash '*'; give Docker more time with CHECK_STACK_TIMEOUT=60 scripts/diagnose.sh"
  else
    report pass settings "every container runs with the settings of .env and the Compose files"
  fi

  missing=""
  extra=""
  while IFS='|' read -r service _ state _ _ _ networks _; do
    [ "$state" = running ] || continue
    wanted=$(awk -F '|' -v s="$service" '$1 == s { print $3; exit }' "$work/expected")
    [ -n "$wanted" ] || continue
    for net in $wanted; do
      case " $networks " in *" $net "*) ;; *) missing="$missing $service ($net)" ;; esac
    done
    for net in $networks; do
      case " $wanted " in *" $net "*) ;; *) extra="$extra $service ($net)" ;; esac
    done
  done <"$work/containers"
  if [ -n "$missing" ]; then
    report fail networks "not on the networks they need:$missing" "docker compose up --detach --force-recreate <service>"
  elif [ -n "$extra" ]; then
    report warn networks "on a network that the Compose files do not give them:$extra" \
      "the networks keep the services apart (docs/architecture.md): docker network disconnect <network> <container>"
  else
    report pass networks "every container is on its networks, and on no other"
  fi

  unstable=$(awk -F '|' '$8 + 0 >= 3 { printf " %s (%d restarts)", $1, $8 } $9 == "true" { printf " %s (out of memory)", $1 }' "$work/containers")
  [ -z "$unstable" ] || report warn restarts "containers that stopped by themselves since they were created:$unstable" \
    "docker compose logs --tail 100 <service>; mem_limit in compose.override.yaml when it is the memory"
fi

# --- What check-stack.sh, check-postgres.sh and check-storage.sh say --------------------------------

# A line of check-stack.sh: its part, its text, and what to do, which ends the text.
from_stack() {
  level=$1
  text=$2
  case "$part" in
    Services) check=services next="docs/operations.md#health-of-the-services-and-their-logs" ;;
    Database) check=database next="docs/operations.md#postgresql" ;;
    Queues) check=queues next="docs/operations.md#a-queue-that-does-not-drain" ;;
    Messages) check=messages next="docs/operations.md#a-failed-message-and-replay" ;;
    Scheduler) check=scheduler next="docs/operations.md#alerts" ;;
    "API tokens") check=tokens next="docs/operations.md#api-tokens" ;;
    Alerts) check=alerts next="docs/monitoring.md" ;;
    *) check=backups next="docs/backup.md" ;;
  esac
  case "$text" in
    *": docker compose "*)
      next="docker compose ${text##*: docker compose }"
      text=${text%": docker compose "*}
      ;;
    *" (docs/"*")")
      next=${text##*" ("}
      next=${next%")"}
      text=${text%" (docs/"*}
      ;;
  esac
  # A message that failed needs a person, not the installation.
  case "$check:$text" in messages:*"failed messages wait"*) level=warn ;; esac
  [ "$level" != pass ] || next=""
  report "$level" "$check" "$text" "$next"
}
set --
[ -z "$backups" ] || set -- --backups "$backups"
[ -z "$metrics" ] || set -- "$@" --metrics "$metrics"
scripts/check-stack.sh "$@" >"$work/stack" 2>&1 || true
part=""
found=""
while IFS= read -r line; do
  case "$line" in
    "  ok       "*) from_stack pass "${line#"  ok       "}"; found=1 ;;
    "  note     "*) from_stack warn "${line#"  note     "}"; found=1 ;;
    "  PROBLEM  "*) from_stack fail "${line#"  PROBLEM  "}"; found=1 ;;
    [A-Z]*) part=$line ;;
  esac
done <"$work/stack"
# Its last line counts the problems, or says there are none: without it, it stopped on the way.
if [ -z "$found" ] || ! tail -n 1 "$work/stack" | grep -q -e '^OK: ' -e '^[0-9][0-9]* problems need a person$'; then
  report fail services "scripts/check-stack.sh did not end, and some parts are not checked: $(tail -n 1 "$work/stack")" "scripts/check-stack.sh"
fi

postgres=$(container postgres)
database=""
if [ -n "$postgres" ] && bounded exec "$postgres" pg_isready --username=libredi --dbname=libredi >/dev/null 2>&1; then
  database=1
fi
if [ -z "$database" ]; then
  report fail postgresql "PostgreSQL does not answer: the migrations, the roles of the services and the alert channels are not checked" \
    "docker compose ps postgres; docker compose logs --tail 50 postgres (docs/operations.md#postgresql)"
else
  # Its queues are check-stack.sh's already.
  status=0
  timeout "$((limit * 3))" scripts/check-postgres.sh >"$work/postgres" 2>&1 || status=$?
  sed -n 's/^check-postgres: //p' "$work/postgres" | grep -v -e 'dead-letter queue' -e 'the oldest job of' >"$work/figures" || true
  if [ -s "$work/figures" ]; then
    while IFS= read -r line; do
      case "$line" in
        WARNING:*) report warn postgresql "${line#WARNING: }" "docs/operations.md#postgresql" ;;
        *) report fail postgresql "$line" "docs/operations.md#postgresql" ;;
      esac
    done <"$work/figures"
  elif [ "$status" -le 1 ]; then
    report pass postgresql "connections, transactions, transaction ids and WAL are within their bounds"
  else
    report fail postgresql "scripts/check-postgres.sh did not end ($status)" "scripts/check-postgres.sh --verbose"
  fi
fi

# Where going back to a chosen second is on (docs/point-in-time-recovery.md): whether it could be done now.
case ":$(setting COMPOSE_FILE):" in
  *compose.pitr.yaml:*) recovery=scripts/pitr-check.sh ;;
  *) recovery="" ;;
esac
if [ -n "$recovery" ] && [ -n "$database" ] && [ -f "$recovery" ]; then
  status=0
  timeout "$((limit * 3))" "$recovery" >"$work/recovery" 2>&1 || status=$?
  found=""
  while IFS= read -r line; do
    case "$line" in
      # That of cron, each minute.
      "pitr-check: the last check still runs"*) report warn recovery "${line#"pitr-check: "}" "docs/point-in-time-recovery.md" ;;
      "pitr-check: WARNING: "*) report warn recovery "${line#"pitr-check: WARNING: "}" "docs/point-in-time-recovery.md" ;;
      "pitr-check: "*) report fail recovery "${line#"pitr-check: "}" "docs/point-in-time-recovery.md" ;;
      *) continue ;;
    esac
    found=1
  done <"$work/recovery"
  if [ -n "$found" ]; then
    :
  elif [ "$status" -eq 0 ]; then
    report pass recovery "the log of the database is archived up to now, and a base backup to start from is recent"
  else
    report fail recovery "$recovery did not end ($status)" "$recovery --verbose"
  fi
fi

archive=${LIBREDI_ARCHIVE_PATH:-$(setting LIBREDI_ARCHIVE_PATH)}
set -- --archive "${archive:-./data/archive}"
[ -z "$backups" ] || set -- "$@" --backups "$backups"
status=0
timeout "$((limit * 3))" scripts/check-storage.sh --verbose "$@" >"$work/storage" 2>&1 || status=$?
found=""
while IFS= read -r line; do
  case "$line" in
    "check-storage: CRITICAL: "*) report fail storage "${line#"check-storage: CRITICAL: "}" "docs/operations.md#storage" ;;
    "check-storage: WARNING: "*) report warn storage "${line#"check-storage: WARNING: "}" "docs/operations.md#storage" ;;
    "check-storage: cannot "*) report fail storage "${line#"check-storage: "}" "docs/operations.md#storage" ;;
    "check-storage: "*) report pass storage "${line#"check-storage: "}" ;;
    *) continue ;;
  esac
  found=1
done <"$work/storage"
[ -n "$found" ] || report fail storage "scripts/check-storage.sh did not end ($status)" "scripts/check-storage.sh --verbose"

# --- The migrations, and the role of each service -------------------------------------------------

# A read-only query of a database, on its input, as the superuser: columns separated by |.
query() {
  bounded exec --interactive --env PGOPTIONS="-c default_transaction_read_only=on" "$postgres" \
    psql --username=libredi --dbname="${1:-libredi}" --set=ON_ERROR_STOP=1 --quiet --tuples-only \
    --no-align --field-separator='|' 2>/dev/null
}
if [ -n "$database" ]; then
  if echo "SELECT version, checksum FROM libredi_migrations.applied ORDER BY version" | query >"$work/applied"; then
    missing=""
    changed=""
    latest=0
    for file in packages/db/migrations/[0-9][0-9][0-9][0-9]_*.sql; do
      [ -f "$file" ] || continue
      number=${file##*/}
      number=${number%%_*}
      latest=$(printf '%s' "$number" | sed 's/^0*//')
      recorded=$(awk -F '|' -v v="$latest" '$1 == v { print $2; exit }' "$work/applied")
      if [ -z "$recorded" ]; then
        missing="$missing $number"
      elif [ "$recorded" != "$(sha256sum "$file" | cut -d' ' -f1)" ]; then
        changed="$changed $number"
      fi
    done
    newer=$(awk -F '|' -v v="$latest" '$1 + 0 > v + 0 { printf " %04d", $1 }' "$work/applied")
    if [ "$latest" = 0 ]; then
      report fail migrations "the folder packages/db/migrations of this installation is empty" \
        "put the files of the release back: run install.sh again (docs/install.md#install-with-the-script)"
    elif [ -n "$newer" ]; then
      report fail migrations "the database has migrations that this version does not know:$newer" \
        "a newer version ran on it: go back to that version, or restore a backup of this one (docs/upgrades.md#rolling-back)"
    elif [ -n "$changed" ]; then
      report fail migrations "applied with another text than this version's:$changed" \
        "the database was migrated by other files: docs/upgrades.md#database-migrations"
    elif [ -n "$missing" ]; then
      report fail migrations "not applied:$missing" "docker compose up --detach --wait, then docker compose logs migrate"
    else
      report pass migrations "the $(grep -c . "$work/applied") migrations of this version are applied"
    fi
  else
    report fail migrations "cannot read the migrations (libredi_migrations.applied)" "docker compose logs migrate"
  fi

  # What a restore leaves beside the databases in use: the ones it replaced, kept until someone
  # drops them, and the ones of a restore that did not end. They take as much disk as the others.
  kept=$(echo "SELECT datname, pg_size_pretty(pg_database_size(datname)) FROM pg_database WHERE datname ~ '^(libredi|sftpgo)_(before_[0-9]{14}|restoring)\$' ORDER BY datname" |
    query | awk -F '|' '{ printf " %s (%s)", $1, $2 }')
  [ -z "$kept" ] || report warn "databases set aside" "left by a restore, and no longer used:$kept" \
    "once the restored data is checked: docker compose exec postgres dropdb --username=libredi <name> (docs/backup.md#restore)"

  # Each service's own role and password, over the network as the service connects: a password
  # changed in .env and not in the database shows here, not in a health check. The password goes
  # through the environment of the command, never on a command line.
  login() {
    service=$1 role=$2 group=$3 database_name=$4
    if member=$(PGPASSWORD=$5 timeout "$limit" docker exec --env PGPASSWORD --env PGCONNECT_TIMEOUT=5 "$postgres" \
      psql --host=postgres --username="$role" --dbname="$database_name" --no-password --quiet --tuples-only \
      --no-align --command="SELECT $group" 2>"$work/error"); then
      if [ "$member" = t ]; then
        report pass "role $service" "$role logs in to the database $database_name"
      else
        report fail "role $service" "$role logs in, and is not a member of the role of its service" \
          "docker compose up --detach --wait (migrate gives each role its rights again)"
      fi
    else
      report fail "role $service" "$role cannot log in: $(tail -n 1 "$work/error" | sed 's/^psql: error: //')" "$6"
    fi
  }
  for service in api worker connectors; do
    runs "$service" || continue
    # As the service that runs got it, or else as it would.
    id=$(container "$service")
    url=""
    [ -z "$id" ] || url=$(running "$id" LIBREDI_DATABASE_URL)
    url=${url:-$(variable "$service" LIBREDI_DATABASE_URL)}
    url=${url#*://}
    # Set by an override to another server than the stack's: not this check's to try.
    case "$url" in *@postgres:5432/libredi) ;; *) continue ;; esac
    credentials=${url%@*}
    login "$service" "${credentials%%:*}" "pg_has_role(current_user, 'libredi_$service', 'MEMBER')" libredi \
      "${credentials#*:}" "docker compose up --detach --wait: migrate sets the password of .env again (docs/security-operations.md#rotations)"
  done
  # Nothing sets these two again: changed in .env and not in the database, they stop the next start
  # of the stack (migrate logs in as the owner) or of the gateway. So the ones of .env are tried.
  if runs migrate; then
    url=$(variable migrate LIBREDI_DATABASE_URL)
    url=${url#*://}
    credentials=${url%@*}
    case "$url" in
      *@postgres:5432/libredi)
        login owner "${credentials%%:*}" true libredi "${credentials#*:}" \
          "set the same POSTGRES_PASSWORD in the database and in .env before the next start (docs/security-operations.md#rotations)"
        ;;
    esac
  fi
  if runs sftp-gateway; then
    login sftp-gateway "$(variable sftp-gateway SFTPGO_DATA_PROVIDER__USERNAME)" true \
      "$(variable sftp-gateway SFTPGO_DATA_PROVIDER__NAME)" "$(variable sftp-gateway SFTPGO_DATA_PROVIDER__PASSWORD)" \
      "set the same SFTPGO_DB_PASSWORD in the database and in .env (docs/security-operations.md#rotations)"
  fi
fi

# --- The clocks -----------------------------------------------------------------------------------

# Tokens, retention, alerts and signatures all count on the time. The containers take the clock of
# the machine that runs Docker, which is another one under Docker Desktop.
compared=0
apart=""
while IFS='|' read -r service id state _; do
  [ "$state" = running ] || continue
  before=$(date +%s)
  inside=$(bounded exec "$id" date +%s 2>/dev/null </dev/null || true)
  after=$(date +%s)
  # The connectors' image has no program but their own.
  case "$inside" in '' | *[!0-9]*) continue ;; esac
  compared=$((compared + 1))
  if [ "$inside" -lt $((before - 2)) ] || [ "$inside" -gt $((after + 2)) ]; then
    apart="$apart $service ($((inside - after)) s)"
  fi
done <"$work/containers"
synchronised=$(timedatectl show --property=NTPSynchronized --value 2>/dev/null || true)
if [ -n "$apart" ]; then
  report fail clocks "clocks apart from this machine's:$apart" "set the time of the machine that runs Docker, and restart Docker"
elif [ "$compared" -eq 0 ]; then
  report warn clocks "no container told its time: their clocks are not checked" "docker compose ps"
elif [ "$synchronised" = no ]; then
  report warn clocks "the clock of this machine is not synchronised" "sudo timedatectl set-ntp true, or your own NTP client"
elif [ "$synchronised" = yes ]; then
  report pass clocks "$compared containers agree with this machine, whose clock is synchronised"
else
  report warn clocks "$compared containers agree with this machine; whether its clock is synchronised is not known (no timedatectl)" \
    "check that an NTP client keeps the time"
fi

# --- The proxy, HTTPS and the SFTP gateway ----------------------------------------------------------

# Where a service is published, seen from this machine: `address port`. Empty: it is not.
published() {
  address=$(compose port "$1" "$2" 2>/dev/null | head -n 1)
  [ -n "$address" ] || return 0
  port=${address##*:}
  address=${address%:*}
  case "$address" in 0.0.0.0) address=127.0.0.1 ;; "[::]" | "::") address="[::1]" ;; esac
  printf '%s %s\n' "$address" "$port"
}
web() { curl --silent --noproxy '*' --max-time 10 --output /dev/null --write-out '%{http_code}' "$@" 2>/dev/null || true; }
if runs proxy; then
  at=$(published proxy 80)
  if [ -z "$at" ]; then
    report fail proxy "the proxy publishes no port" "docker compose up --detach --wait proxy"
  else
    host=$(variable proxy LIBREDI_HOSTS)
    host=${host%% *}
    url="http://${at% *}:${at#* }"
    broken=""
    for path in /api/readyz /mcp/healthz /; do
      code=$(web --header "Host: ${host:-localhost}" "$url$path")
      [ "$code" = 200 ] || broken="$broken $path ($([ "$code" != 000 ] && echo "$code" || echo "no answer"))"
    done
    if [ -n "$broken" ]; then
      report fail proxy "on $url, not answered as they should:$broken" \
        "docker compose ps, then docker compose logs --tail 50 proxy api mcp web"
    else
      report pass proxy "$url answers for the api (its database included), the MCP server and the console"
    fi
  fi
fi
if runs proxy-tls; then
  domain=$(variable proxy-tls LIBREDI_DOMAIN)
  at=$(published proxy-tls 443)
  if [ -z "$at" ]; then
    report fail https "the proxy of HTTPS publishes no port" "docker compose up --detach --wait proxy-tls"
  elif [ "$domain" = localhost ]; then
    report warn https "no LIBREDI_DOMAIN: HTTPS with a certificate of its own authority, for a test only" \
      "install.sh --domain <name> (docs/install.md#dns-and-https)"
  else
    # To the proxy of this machine, whatever the DNS says: the DNS is check-go-live.sh's to check.
    status=0
    LC_ALL=C curl --verbose --silent --show-error --noproxy '*' --max-time 15 --output /dev/null \
      --connect-to "$domain:443:${at% *}:${at#* }" "https://$domain/api/healthz" 2>"$work/tls" || status=$?
    starts=$(sed -n 's/^\* *start date: //p' "$work/tls" | tail -n 1)
    ends=$(sed -n 's/^\* *expire date: //p' "$work/tls" | tail -n 1)
    now=$(date +%s)
    starts=$(date -d "$starts" +%s 2>/dev/null || echo "")
    until=$(date -d "$ends" +%s 2>/dev/null || echo "")
    logs="docker compose logs --tail 100 proxy-tls; port 80 must be open to Let's Encrypt (docs/install.md#dns-and-https)"
    if [ "$status" -ne 0 ]; then
      report fail https "https://$domain: $(sed -n 's/^curl: //p' "$work/tls" | tail -n 1)" "$logs"
    elif [ -z "$starts" ] || [ -z "$until" ]; then
      report warn https "https://$domain answers; the date of its certificate cannot be read" \
        "openssl s_client -connect $domain:443 -servername $domain </dev/null | openssl x509 -noout -enddate"
    else
      # Caddy renews at a third of the lifetime: a certificate well past that was not renewed.
      left=$((until - now))
      life=$((until - starts))
      days="$((left / 86400)) days"
      if [ $((left * 10)) -lt "$life" ]; then
        report fail https "the certificate of $domain ends in $days, and was not renewed" "$logs"
      elif [ $((left * 4)) -lt "$life" ]; then
        report warn https "the certificate of $domain ends in $days: its renewal is late" "$logs"
      else
        report pass https "https://$domain answers with a trusted certificate, for $days more"
      fi
    fi
  fi
fi

config=${LIBREDI_CONFIG_PATH:-$(setting LIBREDI_CONFIG_PATH)}
config=${config:-./config}
if runs sftp-gateway; then
  at=$(published sftp-gateway 2022)
  if [ -z "$at" ]; then
    report fail sftp "the SFTP gateway publishes no port" "docker compose up --detach --wait sftp-gateway"
  elif ! command -v ssh-keyscan >/dev/null 2>&1 || ! command -v ssh-keygen >/dev/null 2>&1; then
    report warn sftp "its host keys are not checked: ssh-keyscan and ssh-keygen are not installed" "install openssh-client"
  else
    address=${at% *}
    address=${address#[}
    address=${address%]}
    scan="ssh-keyscan -p ${at#* } $address 2>/dev/null | ssh-keygen -lf - >$config/sftp-host-keys"
    ssh-keyscan -T 10 -p "${at#* }" "$address" 2>/dev/null | ssh-keygen -lf - 2>/dev/null |
      grep -o 'SHA256:[A-Za-z0-9+/]*' | sort -u >"$work/presented" || true
    if [ ! -s "$work/presented" ]; then
      report fail sftp "the SFTP gateway does not answer on port ${at#* }" "docker compose logs --tail 50 sftp-gateway"
    elif [ ! -s "$config/sftp-host-keys" ]; then
      report warn sftp "the gateway answers; the host keys partners pin are not recorded, so a change would not show" "$scan"
    else
      grep -o 'SHA256:[A-Za-z0-9+/]*' "$config/sftp-host-keys" | sort -u >"$work/recorded" || true
      lost=$(grep -c -v -x -F -f "$work/presented" "$work/recorded" || true)
      if [ ! -s "$work/recorded" ]; then
        report warn sftp "$config/sftp-host-keys holds no fingerprint" "$scan"
      elif [ "$lost" -gt 0 ]; then
        report fail sftp "the gateway does not present $lost of the host keys partners pin ($config/sftp-host-keys): they refuse to connect" \
          "restore its volume sftpgo-keys from a backup (docs/backup.md#restore)"
      else
        report pass sftp "the gateway answers with the host keys partners pin"
      fi
    fi
  fi
fi

# --- The connectors' endpoints, the mail settings and the alerts ------------------------------------

connectors=$(container connectors)
if ! runs connectors; then
  :
elif [ -z "$endpoints" ]; then
  report warn endpoints "not checked, nor the alert channels (--skip-endpoints)" "scripts/diagnose.sh"
elif [ -z "$connectors" ]; then
  # Why, as they say it: a container of their own puts them together without running them, which calls no
  # partner and changes nothing. Only next to a database that answers: Compose would make the networks of
  # a stack that is down. And asked first without a configuration nor a network whether they know
  # check-config: connectors from before it would start.
  : >"$work/check-config"
  image=$(compose config --images connectors 2>/dev/null | grep -E '(/libredi-connectors[:@][^/]*|-connectors)$' | head -n 1 || true)
  if [ -n "$database" ] && [ -n "$image" ] &&
    bounded run --rm --network none --pull never "$image" check-config 2>/dev/null </dev/null |
    grep -q '^CONNECTORS_CONFIG names no configuration'; then
    timeout -k 10 60 docker compose run --rm --no-deps --pull never --no-TTY connectors check-config \
      >"$work/check-config" 2>/dev/null </dev/null || true
  fi
  if grep -q '^OK: ' "$work/check-config"; then
    report fail endpoints "not checked: the connectors do not run, and their configuration is not why" "docker compose logs --tail 50 connectors"
  else
    grep -q '^The connectors would not start' "$work/check-config" || : >"$work/check-config"
    grep -v '^The connectors would not start' "$work/check-config" | head -n 20 >"$work/refused" || true
    while read -r line; do
      report fail connectors "they do not start: $line" "docs/connectors.md#checking-a-configuration"
    done <"$work/refused"
    report fail endpoints "not checked: the connectors do not run" "docker compose logs --tail 50 connectors"
  fi
else
  # What this command reads and tests is connectors.json as it is now. The connectors run with the one
  # they read when they started, and an endpoint that failed for good is not polled again until then.
  old=""
  stopped=""
  unread=""
  while IFS='|' read -r service id state _; do
    [ "$service:$state" = connectors:running ] || continue
    started=$(bounded inspect --format '{{.State.StartedAt}}' "$id" 2>/dev/null </dev/null || true)
    at=$(date -d "$started" +%s 2>/dev/null || echo "")
    written=$(stat -c %Y "$config/connectors/connectors.json" 2>/dev/null || echo "")
    [ -z "$at" ] || [ -z "$written" ] || [ "$written" -le "$at" ] || old=1
    if [ -z "$started" ] || ! bounded logs --since "$started" "$id" >"$work/logs" 2>&1 </dev/null; then
      unread=1
    fi
    stopped="$stopped $(grep -F '"msg":"polling stopped' "$work/logs" 2>/dev/null | grep -o '"endpoint":"[^"]*"' | cut -d'"' -f4 | sort -u | tr '\n' ' ' || true)"
    rm -f "$work/logs"
  done <"$work/containers"
  stopped=$(printf '%s' "$stopped" | tr ' ' '\n' | grep . | sort -u | tr '\n' ' ' || true)
  [ -z "$old" ] || report warn connectors "connectors.json was written after they started: they run with the one before" \
    "docker compose restart connectors"
  [ -z "$unread" ] || report warn connectors "their log since they started could not be read within $limit s: whether they gave up on an endpoint is not known" \
    "docker compose logs connectors | grep 'polling stopped'"
  [ -z "$stopped" ] || report fail connectors "these endpoints are not polled since an error that they do not try again: ${stopped% }" \
    "docker compose logs connectors | grep 'polling stopped' says why; fix it, then docker compose restart connectors"
  # The connectors themselves test what their configuration names, with their own secrets and from
  # their own network: `level, endpoint, what was found, what to do`, separated by tabs.
  status=0
  timeout 180 docker exec "$connectors" /connectors check-endpoints >"$work/endpoints" 2>/dev/null </dev/null || status=$?
  # Each comes as soon as its endpoint answers: by name, two runs compare.
  awk -F "$tab" 'NF == 4 && ($1 == "pass" || $1 == "warn" || $1 == "fail")' "$work/endpoints" | sort -t "$tab" -k 2 >"$work/tested"
  if [ -s "$work/tested" ]; then
    # Only the last field can be empty, so a tab can separate them here.
    while IFS="$tab" read -r level name found next; do
      report "$level" "endpoint $name" "$found" "$next"
    done <"$work/tested"
  elif [ "$status" -eq 0 ]; then
    report warn endpoints "the connectors have no endpoint and no intake: nothing is taken in or delivered" "docs/install.md#first-partner-over-sftp"
  fi
  if [ "$status" -eq 124 ]; then
    report fail endpoints "stopped after 180 s: the endpoints that are not above were not tested" \
      "docker compose exec connectors /connectors check-endpoints, without a limit"
  elif [ "$status" -gt 2 ] || { [ "$status" -ne 0 ] && [ ! -s "$work/tested" ]; }; then
    report fail endpoints "the connectors could not test their endpoints (exit $status)" "docker compose logs --tail 50 connectors"
  elif [ "$status" -eq 2 ] && ! cut -f 2 "$work/tested" | grep -qx configuration; then
    # 2 is the configuration, which has its line, or a program that broke.
    report fail endpoints "the test stopped on its way: the endpoints that are not above were not tested" \
      "docker compose exec connectors /connectors check-endpoints, and report what it says"
  fi
  [ "$status" -le 1 ] || report warn "alert channels" "not checked, as the endpoints of the connectors are not all known" "scripts/diagnose.sh, once the above is fixed"
  # An alert goes through an endpoint of the connectors, named by its channel: one they do not have
  # tells nobody. Settings saved through the api (the console) take the place of the file's.
  if [ "$status" -le 1 ] && [ -n "$database" ]; then
    cut -f 2 "$work/tested" >"$work/names"
    : >"$work/channels"
    unread=""
    echo "SELECT e.key, c ->> 'endpoint' FROM api.alert_settings s JOIN api.environments e ON e.id = s.environment_id, jsonb_array_elements(CASE WHEN jsonb_typeof(s.settings -> 'channels') = 'array' THEN s.settings -> 'channels' ELSE '[]' END) AS c" |
      query >>"$work/channels" || unread="the alert settings saved on the console could not be read"
    saved=$(echo "SELECT e.key FROM api.alert_settings s JOIN api.environments e ON e.id = s.environment_id" | query) ||
      unread="the alert settings saved on the console could not be read"
    if [ ! -r "$config/alerts/alerts.json" ]; then
      :
    elif ! command -v jq >/dev/null 2>&1; then
      unread="$config/alerts/alerts.json is not checked: it takes jq"
    elif ! jq -e . "$config/alerts/alerts.json" >/dev/null 2>&1; then
      unread="$config/alerts/alerts.json is not valid JSON"
    else
      jq -r '.environments // {} | to_entries[] | .key as $e | (.value.channels // [])[] | "\($e)|\(.endpoint)"' \
        "$config/alerts/alerts.json" 2>/dev/null | while IFS='|' read -r environment endpoint; do
        printf '%s\n' "$saved" | grep -qxF "$environment" || printf '%s|%s\n' "$environment" "$endpoint"
      done >>"$work/channels" || true
    fi
    unknown=""
    while IFS='|' read -r environment endpoint; do
      [ -n "$environment" ] || continue
      grep -qxF "$environment/$endpoint" "$work/names" || unknown="$unknown $environment/$endpoint"
    done <"$work/channels"
    if [ -n "$unknown" ]; then
      report fail "alert channels" "the alerts are sent through endpoints that the connectors do not have:$unknown" \
        "add them to connectors.json, with that name and environment (docs/operations.md#alerts)"
    elif [ -n "$unread" ]; then
      report warn "alert channels" "$unread" "sudo apt install jq, or: docker compose logs worker | grep 'alert settings' (docs/operations.md#alerts)"
    elif [ -s "$work/channels" ]; then
      report pass "alert channels" "every channel of the alerts names an endpoint of the connectors"
    else
      report warn "alert channels" "no channel: nobody is told of a failed message" "docs/operations.md#alerts"
    fi
  fi
fi

finish
