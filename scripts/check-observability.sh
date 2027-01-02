#!/bin/sh
# Checks the Prometheus files of infra/observability with promtool: the alert rules (syntax, PromQL,
# templates of the annotations), their unit tests (alerts.test.yml and backups.test.yml: each alert
# fires on what it is for; normal-days.test.yml: none fires on three normal days), and the scrape
# configuration, with the rule files it loads; and the example configuration of Alertmanager, its
# routes with amtool, and what an operator is told of each incident of incidents.test, by running
# Alertmanager on the loopback of this machine, with nothing to send to. Nothing outside is reached:
# the DNS names of the configurations are not resolved.
# Used by CI when infra/observability changes (.github/workflows/ci.yml), and by developers:
#
#   scripts/check-observability.sh
#
# promtool and amtool come in the releases of Prometheus and Alertmanager, downloaded here at the
# versions and with the checksums that are pinned below (those of compose.monitoring.yaml); it needs
# `curl` and `tar`. To update one, change its version and its four checksums, taken from the
# sha256sums.txt of the release. PROMTOOL_BIN, AMTOOL_BIN and ALERTMANAGER_BIN name tools to use
# instead, with no download and no check of their checksums. LIBREDI_ALERTMANAGER_TEST_PORT is the
# port Alertmanager listens on here (19093).
set -eu

PROMETHEUS_VERSION=3.17.0
PROMETHEUS_SHA256_LINUX_AMD64=9a73a05033c76ccec9dba2285eabdd897d347186908fa79417356f915fdb9427
PROMETHEUS_SHA256_LINUX_ARM64=149efa3659ecb9b656f49ed1c3f6527e5d069730a0f7f54e072afa8f2377ae04
PROMETHEUS_SHA256_DARWIN_AMD64=4828ff9547ed628178fb21aa53f7325669cb131eeca77fda502e38b806578948
PROMETHEUS_SHA256_DARWIN_ARM64=9b104a44c145964e774e03a846a81a7021afc2647410a8d486119ca72e8523df
ALERTMANAGER_VERSION=0.35.1
ALERTMANAGER_SHA256_LINUX_AMD64=626bb9ae4486e14044705a6d6a0394f2ad8e3bf40df918f18f15b3d3775aa069
ALERTMANAGER_SHA256_LINUX_ARM64=780c75de6941bcb31f2663679d190c9b62a714f5de5fb1e449213b4240e1279c
ALERTMANAGER_SHA256_DARWIN_AMD64=cf13ed90ced6bbde4d5d4ada0dfe43a71a6c12eff4065755492826468b0d396a
ALERTMANAGER_SHA256_DARWIN_ARM64=c4d75dabccde271a4cb9d1df07386776070c0c60bc4e3e9888278067bba43455

root=$(cd "$(dirname "$0")/.." && pwd)
config=$root/infra/observability/prometheus/prometheus.yml
rules=$root/infra/observability/prometheus/alerts.yml
tests=$root/infra/observability/prometheus/alerts.test.yml
backups=$root/infra/observability/prometheus/backups.test.yml
normal_days=$root/infra/observability/prometheus/normal-days.test.yml
alertmanager=$root/infra/observability/alertmanager/alertmanager.example.yml
incidents=$root/infra/observability/alertmanager/incidents.test

platform="" prometheus_sha256="" alertmanager_sha256=""
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    platform=linux-amd64
    prometheus_sha256=$PROMETHEUS_SHA256_LINUX_AMD64
    alertmanager_sha256=$ALERTMANAGER_SHA256_LINUX_AMD64
    ;;
  Linux-aarch64 | Linux-arm64)
    platform=linux-arm64
    prometheus_sha256=$PROMETHEUS_SHA256_LINUX_ARM64
    alertmanager_sha256=$ALERTMANAGER_SHA256_LINUX_ARM64
    ;;
  Darwin-x86_64)
    platform=darwin-amd64
    prometheus_sha256=$PROMETHEUS_SHA256_DARWIN_AMD64
    alertmanager_sha256=$ALERTMANAGER_SHA256_DARWIN_AMD64
    ;;
  Darwin-arm64)
    platform=darwin-arm64
    prometheus_sha256=$PROMETHEUS_SHA256_DARWIN_ARM64
    alertmanager_sha256=$ALERTMANAGER_SHA256_DARWIN_ARM64
    ;;
esac

# tool <project> <name> <version> <checksum>: the path of a tool of a release, downloaded once, with
# the program that the project is named after.
tool() {
  if [ -z "$platform" ] || [ -z "$4" ]; then
    echo "check-observability: no $1 $3 is pinned for $(uname -s) $(uname -m); set PROMTOOL_BIN and AMTOOL_BIN" >&2
    exit 2
  fi
  for needed in curl tar; do
    command -v "$needed" >/dev/null 2>&1 || {
      echo "check-observability: $needed is needed" >&2
      exit 2
    }
  done
  name=$1-$3.$platform
  # A folder of the user's (not a name in a shared /tmp, which another user could fill first).
  work=${RUNNER_TEMP:-${XDG_CACHE_HOME:-$HOME/.cache}}/libredi/tools/$name
  if [ ! -x "$work/$name/$2" ]; then
    mkdir -p "$work"
    curl --fail --silent --show-error --location --retry 3 --output "$work/$name.tar.gz" \
      "https://github.com/prometheus/$1/releases/download/v$3/$name.tar.gz" >&2
    actual=$( (sha256sum "$work/$name.tar.gz" 2>/dev/null || shasum -a 256 "$work/$name.tar.gz") | cut -d ' ' -f 1)
    if [ "$actual" != "$4" ]; then
      echo "check-observability: $name.tar.gz has the checksum $actual, expected $4" >&2
      rm -f "$work/$name.tar.gz"
      exit 1
    fi
    # shellcheck disable=SC2046 # two names without spaces, or one when the tool is that program
    tar -xzf "$work/$name.tar.gz" -C "$work" $(printf '%s\n' "$name/$1" "$name/$2" | sort -u)
    rm -f "$work/$name.tar.gz"
  fi
  echo "$work/$name/$2"
}

if [ -n "${PROMTOOL_BIN:-}" ]; then
  promtool=$PROMTOOL_BIN
else
  promtool=$(tool prometheus promtool "$PROMETHEUS_VERSION" "$prometheus_sha256")
fi
if [ -n "${AMTOOL_BIN:-}" ]; then
  amtool=$AMTOOL_BIN
else
  amtool=$(tool alertmanager amtool "$ALERTMANAGER_VERSION" "$alertmanager_sha256")
fi
if [ -n "${ALERTMANAGER_BIN:-}" ]; then
  alertmanager_bin=$ALERTMANAGER_BIN
else
  alertmanager_bin=$(tool alertmanager alertmanager "$ALERTMANAGER_VERSION" "$alertmanager_sha256")
fi

"$promtool" check rules "$rules"
# The queries of the Grafana dashboards, as recording rules of a file of their own: promtool checks
# their PromQL as it checks the rules. The variable $environment of the dashboards becomes `.+`,
# and Grafana's intervals ($__rate_interval, $__interval) 5m. A query must be on one line.
dashboards=$(mktemp)
trap 'rm -f "$dashboards"' EXIT
# shellcheck disable=SC2016 # $environment is the variable of the dashboards, not of the shell
{
  echo "groups:"
  echo "  - name: dashboards"
  echo "    rules:"
  n=0
  sed -n 's/^[[:space:]]*"expr": "\(.*\)",\{0,1\}$/\1/p' "$root"/infra/observability/grafana/*.json |
    sed -e 's/\\"/"/g' -e 's/\\\\/\\/g' -e 's/\$environment/.+/g' \
      -e 's/\$__rate_interval/5m/g' -e 's/\$__interval/5m/g' |
    while IFS= read -r query; do
      n=$((n + 1))
      echo "      - record: libredi_dashboard_query_$n"
      echo "        expr: |-"
      printf '          %s\n' "$query"
    done
} >"$dashboards"
grep -q 'libredi_dashboard_query_1$' "$dashboards" || { echo "check-observability: no query found in the dashboards" >&2; exit 1; }
echo "The queries of the dashboards:"
"$promtool" check rules "$dashboards"
"$promtool" test rules "$tests" "$backups" "$normal_days"
# Also loads and checks the rule files that the configuration names.
"$promtool" check config "$config"
"$amtool" check-config "$alertmanager"
# Its routes: the watchdog goes to the heartbeat only, a critical alert to the receiver that wakes
# someone, every other one to the operator, and nothing of the test environment wakes anybody. A route
# that sends an alert nowhere, or the watchdog to a person, fails here.
route() {
  receiver=$1
  shift
  "$amtool" config routes test --config.file="$alertmanager" --verify.receivers="$receiver" "$@" >/dev/null ||
    { echo "check-observability: $* does not go to the receiver $receiver" >&2; exit 1; }
}
severity_of() { sed -n "/- alert: $1\$/,/severity:/s/.*severity: *//p" "$rules"; }
routed=$(sed -n 's/^[[:space:]]*- alert:[[:space:]]*\([A-Za-z0-9]*\).*/\1/p' "$rules" | grep -c .)
[ "$routed" -gt 10 ] || { echo "check-observability: found $routed alerts in $rules" >&2; exit 1; }
sed -n 's/^[[:space:]]*- alert:[[:space:]]*\([A-Za-z0-9]*\).*/\1/p' "$rules" |
  while read -r alert; do
    severity=$(severity_of "$alert")
    case "$alert/$severity" in
      LibrediWatchdog/none) route heartbeat alertname="$alert" severity=none ;;
      */critical)
        route urgent alertname="$alert" severity=critical environment=production
        route operator alertname="$alert" severity=critical environment=test
        ;;
      */warning) route operator alertname="$alert" severity=warning service=api ;;
      *) echo "check-observability: $alert has the severity '$severity', which no route knows" >&2; exit 1 ;;
    esac
  done
echo "Routes of $alertmanager: the watchdog to the heartbeat, a critical alert to urgent, the others to the operator"

# The inhibitions: Alertmanager itself, on this machine's loopback, with the inhibitions of the example
# and no way to send anything (its receivers are emptied), is given the alerts of each incident of
# incidents.test, and must tell of those it says, and of no other. amtool alone cannot say which are held.
port=${LIBREDI_ALERTMANAGER_TEST_PORT:-19093}
url=http://127.0.0.1:$port
sandbox=$(mktemp -d)
server=""
stop() {
  [ -z "$server" ] || { kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; }
  server=""
}
trap 'stop; rm -rf "$sandbox" "$dashboards"' EXIT
answers() { curl --silent --fail --max-time 2 "$url/-/ready" >/dev/null 2>&1; }
awk '/^receivers:/ { print; skip = 1; next }
  /^[a-z]/ { skip = 0 }
  skip { if ($0 ~ /^  - name:/) print; next }
  { print }' "$alertmanager" >"$sandbox/alertmanager.yml"
start() {
  # Another program on the port would be given the alerts, and would answer for this one.
  if answers; then
    echo "check-observability: something answers on $url already: set LIBREDI_ALERTMANAGER_TEST_PORT" >&2
    exit 1
  fi
  rm -rf "$sandbox/data"
  "$alertmanager_bin" --config.file="$sandbox/alertmanager.yml" --storage.path="$sandbox/data" \
    --web.listen-address="127.0.0.1:$port" --cluster.listen-address= >"$sandbox/log" 2>&1 &
  server=$!
  tries=0
  until answers && kill -0 "$server" 2>/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -ge 50 ] || ! kill -0 "$server" 2>/dev/null; then
      echo "check-observability: Alertmanager did not start on $url" >&2
      cat "$sandbox/log" >&2
      exit 1
    fi
    sleep 0.2
  done
}
# The alerts Alertmanager has, held ones with --inhibited: a line each, its name and its labels in
# order, without the severity.
alerts() {
  "$amtool" alert query --alertmanager.url="$url" --output=extended "$@" | sed 1d |
    grep -o '^\([a-z_]*="[^"]*" *\)*' | tr -d '"' | while read -r labels; do
      # shellcheck disable=SC2086 # the labels, one word each
      name=$(printf '%s\n' $labels | sed -n 's/^alertname=//p')
      # shellcheck disable=SC2086
      echo "$name $(printf '%s\n' $labels | grep -v '^alertname=\|^severity=' | sort | tr '\n' ' ')"
    done | sed 's/ *$//' | sort
}
# The same, of a line of incidents.test.
ordered() {
  while read -r name labels; do
    # shellcheck disable=SC2086 # the labels, one word each
    echo "$name $(printf '%s\n' $labels | sort | tr '\n' ' ')"
  done | sed 's/ *$//' | sort
}
checked=0
# Gives the alerts of the incident, then compares what is told and what is held with what it says.
check_incident() {
  [ -n "$incident" ] || return 0
  [ -s "$sandbox/tells" ] || { echo "check-observability: the incident '$incident' tells of nothing" >&2; exit 1; }
  start
  cat "$sandbox/tells" "$sandbox/holds" >"$sandbox/given"
  while read -r alert labels; do
    severity=$(severity_of "$alert")
    [ -n "$severity" ] || { echo "check-observability: $alert, of the incident '$incident', is not in $rules" >&2; exit 1; }
    # shellcheck disable=SC2086 # the labels, one word each
    "$amtool" alert add "$alert" severity="$severity" $labels --alertmanager.url="$url" </dev/null
  done <"$sandbox/given"
  ordered <"$sandbox/tells" >"$sandbox/want-told"
  ordered <"$sandbox/holds" >"$sandbox/want-held"
  # Alertmanager takes a moment to look at each: the same right answer, twice in a row.
  right=0
  tries=0
  while [ "$right" -lt 2 ]; do
    alerts --active >"$sandbox/told"
    alerts --inhibited >"$sandbox/held"
    if cmp -s "$sandbox/told" "$sandbox/want-told" && cmp -s "$sandbox/held" "$sandbox/want-held"; then
      right=$((right + 1))
    else
      right=0
      tries=$((tries + 1))
    fi
    if [ "$tries" -ge 20 ]; then
      echo "check-observability: '$incident' is not told as $incidents says (<), but so (>):" >&2
      diff "$sandbox/want-told" "$sandbox/told" >&2 || true
      echo "and held:" >&2
      diff "$sandbox/want-held" "$sandbox/held" >&2 || true
      exit 1
    fi
    sleep 0.3
  done
  stop
  checked=$((checked + 1))
  echo "  $incident: tells $(grep -c . "$sandbox/want-told"), holds $(grep -c . "$sandbox/want-held" || true)"
}
echo "Incidents of $incidents:"
incident=""
while read -r word rest <&3 || [ -n "$word" ]; do
  case "$word" in
    incident) check_incident; incident=$rest; : >"$sandbox/tells"; : >"$sandbox/holds" ;;
    tells | holds) echo "$rest" >>"$sandbox/$word" ;;
    '' | '#'*) ;;
    *) echo "check-observability: $incidents: what is '$word'?" >&2; exit 1 ;;
  esac
done 3<"$incidents"
check_incident
[ "$checked" -ge 10 ] || { echo "check-observability: only $checked incidents in $incidents" >&2; exit 1; }
