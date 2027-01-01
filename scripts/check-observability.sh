#!/bin/sh
# Checks the Prometheus files of infra/observability with promtool: the alert rules (syntax, PromQL,
# templates of the annotations), their unit tests (alerts.test.yml), and the scrape configuration,
# with the rule files it loads; and the example configuration of Alertmanager and its routes with
# amtool. Nothing is started and nothing is reached: the DNS names of the scrape configuration are not resolved.
# Used by CI when infra/observability or an image changes (.github/workflows/ci.yml), and by developers:
#
#   scripts/check-observability.sh
#
# promtool and amtool are those of the images of Prometheus and Alertmanager that
# compose.monitoring.yaml pins by digest, so an update of an image (Dependabot) is checked with the
# version it brings, and there is no second pin to keep. It needs Docker, which pulls the two images.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
overlay=$root/compose.monitoring.yaml
# Paths in the containers, where infra/observability is /observability, read-only.
config=/observability/prometheus/prometheus.yml
rules=/observability/prometheus/alerts.yml
tests=/observability/prometheus/alerts.test.yml
alertmanager=/observability/alertmanager/alertmanager.example.yml

# image <name>: the image of prom/<name> in compose.monitoring.yaml, with its digest.
image() {
  found=$(sed -n "s#^ *image: \(prom/$1:v[0-9.]*@sha256:[0-9a-f]\{64\}\)\$#\1#p" "$overlay")
  [ "$(printf '%s\n' "$found" | grep -c .)" -eq 1 ] || {
    echo "check-observability: expected one image prom/$1, pinned by digest, in $overlay" >&2
    exit 1
  }
  echo "$found"
}
prometheus_image=$(image prometheus)
alertmanager_image=$(image alertmanager)

# run <image> <program> [<argument>...]: no network, nothing written, as the user of this script, who
# can read the repository.
run() {
  from=$1 program=$2
  shift 2
  docker run --rm --interactive --network none --read-only --tmpfs /tmp --cap-drop ALL \
    --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
    --volume "$root/infra/observability:/observability:ro" --entrypoint "$program" "$from" "$@"
}
promtool() { run "$prometheus_image" promtool "$@"; }

promtool check rules "$rules"
# The queries of the Grafana dashboards, as recording rules of a file of their own: promtool checks
# their PromQL as it checks the rules. The variable $environment of the dashboards becomes `.+`,
# and Grafana's intervals ($__rate_interval, $__interval) 5m. A query must be on one line.
# shellcheck disable=SC2016 # $environment is the variable of the dashboards, not of the shell
dashboards=$(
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
)
case "$dashboards" in
  *libredi_dashboard_query_1*) ;;
  *) echo "check-observability: no query found in the dashboards" >&2; exit 1 ;;
esac
echo "The queries of the dashboards:"
printf '%s\n' "$dashboards" | promtool check rules
promtool test rules "$tests"
# Also loads and checks the rule files that the configuration names.
promtool check config "$config"
run "$alertmanager_image" amtool check-config "$alertmanager"
# Its routes: the watchdog goes to the heartbeat only, and every other alert of alerts.yml to the
# operator. A route that sends an alert nowhere, or the watchdog to a person, fails here.
alerts=$(sed -n 's/^[[:space:]]*- alert:[[:space:]]*\([A-Za-z0-9]*\).*/\1/p' "$root/infra/observability/prometheus/alerts.yml")
routed=$(printf '%s\n' "$alerts" | grep -c .)
[ "$routed" -gt 10 ] || { echo "check-observability: found $routed alerts in $rules" >&2; exit 1; }
# One container for all of them. shellcheck does not see that the shell of the container expands $1.
# shellcheck disable=SC2016,SC2086 # $alerts is one word per alert
run "$alertmanager_image" sh -eu -c '
  config=$1
  shift
  route() { amtool config routes test --config.file="$config" --verify.receivers="$@" >/dev/null; }
  route heartbeat alertname=LibrediWatchdog severity=none ||
    { echo "check-observability: the watchdog does not go to the heartbeat" >&2; exit 1; }
  for alert; do
    [ "$alert" != LibrediWatchdog ] || continue
    route operator alertname="$alert" severity=warning service=api ||
      { echo "check-observability: $alert does not go to the operator" >&2; exit 1; }
  done
' sh "$alertmanager" $alerts
echo "Routes of $alertmanager: the watchdog to the heartbeat, every other alert to the operator"
