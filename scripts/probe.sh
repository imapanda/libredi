#!/bin/sh
# The synthetic probe: proves that the whole chain processes a message, not only that the services
# answer. Sends a fictitious order to the intake of the api, in the test environment, as a partner
# you keep for it, then follows the message until it is delivered (parsed, mapped by the
# translator, delivered by the connectors to an endpoint of your own), or fails, or the time is up.
# From cron every 15 minutes; with --metrics, LibrediProbeFailing fires when no probe has gone
# through for 30 minutes. See docs/monitoring.md#the-synthetic-probe.
#
#   scripts/probe.sh --partner <id> [--environment test] [--sample <file>] [--timeout <seconds>]
#                    [--sink <folder>] [--metrics <folder>] [--quiet]
#
# --partner      the id of the partner of the probe, in that environment (the console shows it)
# --environment  default test: the probe's messages never reach production
# --sample       the file to send; default the order of the reference flow orders-to-csv. Each run
#                makes it unique, or the intake would record a duplicate: in the default sample,
#                its interchange reference and order number; in another, every @@PROBE@@.
# --timeout      how long the message may take to be delivered; default 600 seconds
# --sink         a folder on this machine where the probe's endpoint delivers: what it delivered
#                more than an hour ago is removed, so that the probe fills nothing. Only a folder
#                that holds the file .libredi-probe-sink, which you create there: a wrong --sink
#                removes nothing
# --metrics      a folder read by the textfile collector of node_exporter (LIBREDI_METRICS_PATH)
# --quiet        print nothing when the probe goes through: for cron, which mails what it prints
#
# The api token (role operator, test environment only) is read from LIBREDI_PROBE_TOKEN or from
# the file LIBREDI_PROBE_TOKEN_FILE; the api is reached through the proxy, on LIBREDI_PORT of .env
# (LIBREDI_PROBE_URL to reach it elsewhere). Exits 0 when the message was delivered, 1 when it
# failed or took too long, 2 on a wrong setting. It prints ids, states and durations, never the
# content of a file.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
partner=""
environment="test"
sample=""
timeout=600
sink=""
metrics=""
quiet=""

usage() {
  echo "Usage: scripts/probe.sh --partner <id> [--environment test] [--sample <file>] [--timeout <seconds>] [--sink <folder>] [--metrics <folder>] [--quiet]" >&2
  exit 2
}
fail() {
  echo "probe: $*" >&2
  exit 2
}
while [ $# -gt 0 ]; do
  case "$1" in
    --partner) [ $# -ge 2 ] || usage; partner=$2; shift 2 ;;
    --environment) [ $# -ge 2 ] || usage; environment=$2; shift 2 ;;
    --sample) [ $# -ge 2 ] || usage; sample=$2; shift 2 ;;
    --timeout) [ $# -ge 2 ] || usage; timeout=$2; shift 2 ;;
    --sink) [ $# -ge 2 ] || usage; sink=$2; shift 2 ;;
    --metrics) [ $# -ge 2 ] || usage; metrics=$2; shift 2 ;;
    --quiet) quiet=1; shift ;;
    -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
    *) echo "probe: unknown argument $1" >&2; usage ;;
  esac
done

[ -n "$partner" ] || fail "give the id of the probe's partner with --partner"
case "$partner" in *[!A-Za-z0-9_-]* | ?????????????????????????????????????????????????????????????????*) fail "--partner must be an id" ;; esac
case "$environment" in [a-z]*) ;; *) fail "--environment must be the key of an environment" ;; esac
case "$environment" in *[!a-z0-9-]*) fail "--environment must be the key of an environment" ;; esac
case "$timeout" in '' | *[!0-9]*) fail "--timeout must be a number of seconds" ;; esac
if [ -n "$metrics" ]; then
  [ -d "$metrics" ] && [ -w "$metrics" ] || fail "cannot write in the metrics folder $metrics"
fi
if [ -n "$sink" ]; then
  [ -d "$sink" ] || fail "the sink $sink is not a folder"
  # Every file older than an hour is removed from it: only from the folder of the probe's endpoint.
  [ -f "$sink/.libredi-probe-sink" ] ||
    fail "the sink $sink has no .libredi-probe-sink: create that file in the folder where the probe's endpoint delivers, and only there"
fi
command -v curl >/dev/null 2>&1 || fail "curl is needed"

token=${LIBREDI_PROBE_TOKEN:-}
if [ -z "$token" ] && [ -n "${LIBREDI_PROBE_TOKEN_FILE:-}" ]; then
  token=$(tr -d '\r\n' <"$LIBREDI_PROBE_TOKEN_FILE") || fail "cannot read LIBREDI_PROBE_TOKEN_FILE"
fi
[ -n "$token" ] || fail "set LIBREDI_PROBE_TOKEN or LIBREDI_PROBE_TOKEN_FILE: an api token of the role operator, for the environment $environment"
# The characters of an api token (libredi_<id>_<secret>) only: it goes into a file of curl's options.
case "$token" in *[!A-Za-z0-9_-]*) fail "LIBREDI_PROBE_TOKEN is not an api token" ;; esac
port=$(sed -n 's/^LIBREDI_PORT=//p' "$repo/.env" 2>/dev/null | tail -n 1)
api=${LIBREDI_PROBE_URL:-http://127.0.0.1:${port:-8080}/api}

umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The token travels in a file of curl's options, never on a command line that ps shows.
printf 'header = "Authorization: Bearer %s"\n' "$token" >"$work/auth"

# A run of its own: a reference that no other run has (UNB 0020 is 14 characters at most).
started=$(date +%s)
run=$(printf '%010d' "$started")
if [ -z "$sample" ]; then
  sed -e "s/IC000101/P$run/g" -e "s/PO-0100/PRB-$run/g" \
    "$repo/examples/flows/orders-to-csv/fixtures/po-0100.edi" >"$work/sample"
else
  [ -r "$sample" ] || fail "cannot read the sample $sample"
  grep -q '@@PROBE@@' "$sample" || fail "the sample $sample has no @@PROBE@@ to make each run unique"
  sed "s/@@PROBE@@/$run/g" "$sample" >"$work/sample"
fi

now() { date +%s; }
# A string field of a JSON answer: its first match, which is the message's own for the keys read
# here (id comes first in a Message, contracts/openapi/api.yaml).
field() { grep -o "\"$1\": *\"[^\"]*\"" "$2" | head -n 1 | sed 's/.*: *"\(.*\)"/\1/'; }
# Writes the figures for node_exporter. The time of the last success, and of the first run, are
# kept from the previous runs.
kept() {
  sed -n "s/^$1 \([0-9][0-9]*\)\$/\1/p" "$metrics/libredi_probe.prom" 2>/dev/null | head -n 1
}
write_metrics() {
  [ -n "$metrics" ] || return 0
  last_success=$(kept libredi_probe_last_success_timestamp_seconds)
  first_run=$(kept libredi_probe_first_run_timestamp_seconds)
  first_run=${first_run:-$started}
  duration=""
  if [ "$1" = 1 ]; then
    last_success=$(now)
    duration=$((last_success - started))
  fi
  temporary=$(mktemp "$metrics/.libredi_probe.prom.XXXXXX")
  {
    echo "# HELP libredi_probe_last_run_timestamp_seconds When scripts/probe.sh last ran."
    echo "# TYPE libredi_probe_last_run_timestamp_seconds gauge"
    echo "libredi_probe_last_run_timestamp_seconds $(now)"
    echo "# HELP libredi_probe_first_run_timestamp_seconds When scripts/probe.sh first ran with this folder."
    echo "# TYPE libredi_probe_first_run_timestamp_seconds gauge"
    echo "libredi_probe_first_run_timestamp_seconds $first_run"
    echo "# HELP libredi_probe_success 1 when the last probe was delivered in time, 0 otherwise."
    echo "# TYPE libredi_probe_success gauge"
    echo "libredi_probe_success $1"
    if [ -n "$last_success" ]; then
      echo "# HELP libredi_probe_last_success_timestamp_seconds When a probe was last delivered in time."
      echo "# TYPE libredi_probe_last_success_timestamp_seconds gauge"
      echo "libredi_probe_last_success_timestamp_seconds $last_success"
    fi
    if [ -n "$duration" ]; then
      echo "# HELP libredi_probe_duration_seconds How long the last probe delivered took, from intake to delivery."
      echo "# TYPE libredi_probe_duration_seconds gauge"
      echo "libredi_probe_duration_seconds $duration"
    fi
  } >"$temporary"
  chmod 0644 "$temporary"
  mv "$temporary" "$metrics/libredi_probe.prom"
}
# LibrediProbeFailing tells of a probe that failed: its message waits for nobody. The alerts of the
# probes that failed are acknowledged, those of the runs before included (a message can fail once its
# probe has given up on it), or LibrediMessagesFailed would stay on in the environment of the probe
# once the chain is well again (#668). One incident by line, known by the name of its
# file; and only those of the partner of the probe, whom its message names.
acknowledge() {
  if ! curl --silent --show-error --fail --max-time 30 --config "$work/auth" --output "$work/alerts" \
    "$api/environments/$environment/alerts?limit=500"; then
    echo "probe: cannot read the alerts of $environment: those of failed probes stay (LibrediMessagesFailed)" >&2
    return 0
  fi
  # shellcheck disable=SC1003 # a new line, in the replacement of sed
  tr -d '\n' <"$work/alerts" | sed 's/"incident"/\
&/g' | grep '"kind": *"failed"' | grep '"fileName": *"probe-[0-9]\{10\}\.edi"' |
    grep '"acknowledged": *null' |
    sed -n 's/^"incident": *"\([0-9a-f]\{64\}\)".*"messageId": *"\([0-9a-f-]*\)".*/\1 \2/p' \
      >"$work/incidents" || true
  while read -r incident message; do
    curl --silent --fail --max-time 30 --config "$work/auth" --output "$work/probed" \
      "$api/messages/$message" </dev/null && [ "$(field partnerId "$work/probed")" = "$partner" ] || continue
    curl --silent --show-error --fail --max-time 30 --config "$work/auth" --output /dev/null \
      --header "Content-Type: application/json" --data '{"note":"scripts/probe.sh"}' \
      "$api/environments/$environment/alerts/$incident/acknowledge" </dev/null ||
      echo "probe: the alert of a failed probe could not be acknowledged: LibrediMessagesFailed counts it" >&2
  done <"$work/incidents"
}
failed() {
  write_metrics 0
  echo "probe: $*" >&2
  exit 1
}

# 1. The intake, as a partner's file arrives.
status=$(curl --silent --show-error --max-time 30 --config "$work/auth" \
  --header "Content-Type: application/octet-stream" --header "Idempotency-Key: probe-$run" \
  --data-binary "@$work/sample" --output "$work/received" --write-out '%{http_code}' \
  "$api/messages?environment=$environment&partnerId=$partner&fileName=probe-$run.edi") ||
  failed "the api does not answer at $api"
case "$status" in
  200 | 201) ;;
  *) failed "the intake answered $status: $(field title "$work/received" | tr -cd 'A-Za-z0-9 ,.:()-')" ;;
esac
id=$(field id "$work/received")
case "$id" in *[!0-9a-f-]* | '') failed "the intake answered $status without a message id" ;; esac

# 2. Its states, every 5 seconds, until it is delivered, fails, or the time is up.
state=""
while :; do
  if curl --silent --fail --max-time 30 --config "$work/auth" --output "$work/message" \
    "$api/messages/$id"; then
    # A state is a word: nothing else of the answer reaches what cron mails.
    state=$(field state "$work/message" | tr -cd 'a-z_')
  fi
  case "$state" in
    delivered | acknowledged) break ;;
    failed | duplicate)
      acknowledge
      failed "message $id is $state: its explanation is in the console, with its code and position"
      ;;
  esac
  [ $(($(now) - started)) -lt "$timeout" ] ||
    failed "message $id is still ${state:-unknown} after $timeout seconds: the history in the console shows the step"
  sleep 5
done

write_metrics 1
acknowledge
# What the probe's endpoint delivered more than an hour ago.
if [ -n "$sink" ]; then
  find "$sink" -maxdepth 1 -type f ! -name .libredi-probe-sink -mmin +60 -exec rm -f {} + 2>/dev/null ||
    true
fi
[ -n "$quiet" ] || echo "OK: probe $run, message $id $state in $(($(now) - started)) s"
