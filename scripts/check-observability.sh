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
# The three programs are those of the images of Prometheus and Alertmanager that
# compose.monitoring.yaml pins by digest, copied out of them with Docker: an update of an image
# (Dependabot) is checked with the version it brings, and there is no second pin to keep. They are
# Linux programs: on another system, or without Docker, PROMTOOL_BIN, AMTOOL_BIN and ALERTMANAGER_BIN
# name the programs to use. LIBREDI_ALERTMANAGER_TEST_PORT is the port Alertmanager listens on here
# (19093).
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
config=$root/infra/observability/prometheus/prometheus.yml
rules=$root/infra/observability/prometheus/alerts.yml
tests=$root/infra/observability/prometheus/alerts.test.yml
backups=$root/infra/observability/prometheus/backups.test.yml
normal_days=$root/infra/observability/prometheus/normal-days.test.yml
alertmanager=$root/infra/observability/alertmanager/alertmanager.example.yml
incidents=$root/infra/observability/alertmanager/incidents.test

# program <image> <name>: the path of a program of the image prom/<image>, copied out of it once.
program() {
  image=$(sed -n "s#^ *image: \(prom/$1:v[0-9.]*@sha256:[0-9a-f]\{64\}\)\$#\1#p" "$root/compose.monitoring.yaml")
  [ "$(printf '%s\n' "$image" | grep -c .)" -eq 1 ] || {
    echo "check-observability: expected one image prom/$1, pinned by digest, in compose.monitoring.yaml" >&2
    exit 1
  }
  [ "$(uname -s)" = Linux ] && command -v docker >/dev/null 2>&1 || {
    echo "check-observability: $2 comes from $image, for Linux with Docker; elsewhere, set PROMTOOL_BIN, AMTOOL_BIN and ALERTMANAGER_BIN" >&2
    exit 2
  }
  # A folder of the user's (not a name in a shared /tmp, which another user could fill first).
  folder=${RUNNER_TEMP:-${XDG_CACHE_HOME:-$HOME/.cache}}/libredi/tools/$1-${image##*@sha256:}
  if [ ! -x "$folder/$2" ]; then
    mkdir -p "$folder"
    container=$(docker create --quiet "$image")
    docker cp --quiet "$container:/bin/$2" "$folder/$2.$$" >&2 || { docker rm "$container" >/dev/null; exit 1; }
    docker rm "$container" >/dev/null
    mv "$folder/$2.$$" "$folder/$2"
  fi
  echo "$folder/$2"
}
promtool=${PROMTOOL_BIN:-$(program prometheus promtool)}
amtool=${AMTOOL_BIN:-$(program alertmanager amtool)}
alertmanager_bin=${ALERTMANAGER_BIN:-$(program alertmanager alertmanager)}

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
