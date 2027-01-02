#!/bin/sh
# Whether an installation is in shadow mode (docs/pilot.md#shadow-mode), on both sides: what
# `docker compose up` would start, and what runs now. For the shadow pilot: before its first start,
# after each upgrade or change of .env, and each morning before the comparison of the day.
#
#   scripts/check-shadow.sh [--before-start]
#
# --before-start  only what would start: nothing has to run yet.
#
# It checks that compose.shadow.yaml is in force (the connectors have LIBREDI_SHADOW_DIR, and no
# network that leads out of the machine), that the connectors' configuration says "shadow": true, so
# that they stop rather than send if the former is lost, that nothing is published beyond this
# machine, and that no AS2 gateway answers the partners; then that the connectors that run were
# started so, and are up.
#
# Exits 0 when all of it holds, 1 when something does not, which it names, 2 on a wrong option. It
# changes nothing and prints no secret. On 1, stop the connectors (docker compose stop connectors)
# until it is understood.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
running=1
case "${1:-}" in
  "") ;;
  --before-start) running="" ;;
  *) echo "Usage: scripts/check-shadow.sh [--before-start]" >&2; exit 2 ;;
esac
[ $# -le 1 ] || { echo "Usage: scripts/check-shadow.sh [--before-start]" >&2; exit 2; }
for tool in docker jq; do
  command -v "$tool" >/dev/null 2>&1 || { echo "check-shadow: $tool is needed" >&2; exit 2; }
done

cd "$repo"
problems=0
ok() { printf 'ok       %s\n' "$*"; }
problem() {
  problems=$((problems + 1))
  printf 'PROBLEM  %s\n' "$*"
}
limit=${CHECK_STACK_TIMEOUT:-20}

# 1. What would start. The merged configuration holds the secrets of .env: only these facts are
# taken from it, and no fact is a problem.
facts=$(timeout "$limit" docker compose config --format json 2>/dev/null | jq -r '
  .networks as $networks | .services.connectors as $c |
  "dir=" + ($c.environment.LIBREDI_SHADOW_DIR // ""),
  "said=" + (.services.api.environment.LIBREDI_SHADOW_MODE // ""),
  ($c.networks | keys[] | select($networks[.].internal != true) | "open=" + .),
  (.services | to_entries[] | .key as $s | (.value.ports // [])[] |
    select((.host_ip // "") | test("^(127\\.|::1$)") | not) | "published=" + $s),
  (.services | keys[] | select(. == "as2-gateway" or . == "as2-receiver") | "as2=" + .),
  "read=1"' 2>/dev/null) || facts=""
case "$facts" in
  *read=1*) ;;
  *) problem "docker compose cannot read the stack of $repo (its .env, COMPOSE_FILE, LIBREDI_SHADOW_PATH)" ;;
esac
if [ -n "$facts" ]; then
  if printf '%s\n' "$facts" | grep -q '^dir=.'; then
    ok "compose.shadow.yaml is in force: the connectors would start with LIBREDI_SHADOW_DIR"
    printf '%s\n' "$facts" | grep -q '^said=on$' ||
      problem "the console would not say that nothing is sent: LIBREDI_SHADOW_MODE of the api is not on (compose.override.yaml)"
  else
    problem "the connectors would start without LIBREDI_SHADOW_DIR: compose.shadow.yaml is not in COMPOSE_FILE (.env, or the shell's)"
  fi
  open=$(printf '%s\n' "$facts" | sed -n 's/^open=//p' | tr '\n' ' ')
  if [ -z "$open" ]; then
    ok "no network of the connectors leads out of the machine"
  else
    problem "the connectors would have a network that leads out of the machine: $open"
  fi
  published=$(printf '%s\n' "$facts" | sed -n 's/^published=//p' | sort -u | tr '\n' ' ')
  if [ -z "$published" ]; then
    ok "nothing is published beyond this machine"
  else
    problem "published beyond this machine: $published(LIBREDI_TLS_BIND, LIBREDI_SFTP_BIND, compose.override.yaml)"
  fi
  # The connectors do not see its answers: a signed receipt tells the partner that we have its message.
  if printf '%s\n' "$facts" | grep -q '^as2='; then
    problem "the AS2 gateway would start, and answer the partners with signed receipts: take as2 out of COMPOSE_PROFILES"
  else
    ok "no AS2 gateway would answer a partner"
  fi
fi
config=$(sed -n 's/^LIBREDI_CONFIG_PATH=//p' .env 2>/dev/null | tail -n 1 | tr -d "\"'\r")
connectors="${config:-./config}/connectors/connectors.json"
if [ "$(jq -r '.shadow // false' "$connectors" 2>/dev/null)" = true ]; then
  ok "$connectors says \"shadow\": true: without the mode, the connectors do not start"
else
  problem "$connectors does not say \"shadow\": true: add it, so that the connectors stop if the mode is lost"
fi

# 2. What runs: each replica of the connectors, with the variable and the networks it started with, and
# no AS2 gateway, which could have been started before its profile was taken out.
if [ -n "$running" ]; then
  gateways=""
  for service in as2-gateway as2-receiver; do # both answer, and two labels in one call must both match
    found=$(timeout "$limit" docker ps --quiet --filter "label=com.docker.compose.service=$service" 2>/dev/null) || found=unknown
    gateways="$gateways${gateways:+${found:+ }}$found"
  done
  [ -z "$gateways" ] || problem "an AS2 gateway runs on this machine ($(printf '%s' "$gateways" | tr '\n' ' ')), and answers the partners: docker stop"
  ids=$(timeout "$limit" docker compose ps --quiet connectors 2>/dev/null) || ids=""
  [ -n "$ids" ] || problem "the connectors do not run: docker compose logs connectors"
  for id in $ids; do
    if ! timeout "$limit" docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$id" 2>/dev/null |
      grep -q '^LIBREDI_SHADOW_DIR=.'; then
      problem "the connectors that run ($id) are not in shadow mode: stop them now (docker compose stop connectors)"
      continue
    fi
    state=$(timeout "$limit" docker inspect --format '{{.State.Status}}' "$id" 2>/dev/null) || state=unknown
    [ "$state" = running ] || problem "the connectors ($id) are $state: docker compose logs connectors"
    # shellcheck disable=SC2016 # $name is the template's
    networks=$(timeout "$limit" docker inspect --format '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}' "$id" 2>/dev/null) || networks=""
    out=""
    [ -n "$networks" ] || out=" (unknown)"
    for network in $networks; do
      [ "$(timeout "$limit" docker network inspect --format '{{.Internal}}' "$network" 2>/dev/null)" = true ] || out="$out $network"
    done
    if [ -n "$out" ]; then
      problem "the connectors that run ($id) are on a network that leads out of the machine:$out. Make it again: docker compose down, then docker compose up --detach --wait"
    elif [ "$state" = running ]; then
      ok "the connectors run in shadow mode, and their networks lead nowhere"
    fi
  done
fi

# The console says what its api was started with.
if [ -n "$running" ]; then
  for id in $(timeout "$limit" docker compose ps --quiet api 2>/dev/null); do
    timeout "$limit" docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$id" 2>/dev/null |
      grep -q '^LIBREDI_SHADOW_MODE=on$' ||
      problem "the console does not say that nothing is sent: the api that runs ($id) started without LIBREDI_SHADOW_MODE (docker compose up --detach --wait)"
  done
fi

if [ "$problems" -eq 0 ]; then
  echo "OK: in shadow mode, nothing reaches anyone"
  exit 0
fi
echo "$problems problems: the shadow mode is not certain"
exit 1
