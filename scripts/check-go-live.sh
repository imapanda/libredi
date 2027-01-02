#!/bin/sh
# Before real partner traffic reaches an installation: what a command can check of the go-live
# checklist (docs/go-live-checklist.md), on the machine itself. It runs scripts/check-stack.sh,
# then checks HTTPS on the domain of .env and the ports published on every address, the keys (the
# sealing keys set, .env readable by its owner only, no age private key in the installation, the
# newest backup encrypted and signed), the check of a backup, the alerts (their settings, alerts
# delivered), the partners' identifiers, the flows of production, the intake of the connectors and
# the tokens, the SFTP gateway's users (keys only, a session limit, no file replaced), its rules and
# the connectors' sweeper, retention, and what the install left behind. What only a person can confirm is listed at the end.
#
#   scripts/check-go-live.sh [--backups <folder>] [--metrics <folder>]
#
# --backups  the folder of the backups of scripts/backup.sh: check-stack.sh says how old the newest
#            one is, and this script whether it is encrypted and signed.
# --metrics  the folder the scripts write their figures to (backup.sh, verify-backup.sh
#            --metrics); default LIBREDI_METRICS_PATH (of .env), or ./data/metrics.
#
# Exits 0 when no check found a problem (the items to confirm by hand remain), 1 otherwise, 2 on
# a wrong option. It changes nothing (its queries are read-only), and prints names, identifiers
# (a partner's, a sender's of the last 90 days) and counts: never a secret, nor what a file holds.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
backups=""
metrics=""

usage() {
  echo "Usage: scripts/check-go-live.sh [--backups <folder>] [--metrics <folder>]" >&2
  exit 2
}
while [ $# -gt 0 ]; do
  case "$1" in
    --backups) [ $# -ge 2 ] || usage; backups=$2; shift 2 ;;
    --metrics) [ $# -ge 2 ] || usage; metrics=$2; shift 2 ;;
    -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
    *) echo "check-go-live: unknown argument $1" >&2; usage ;;
  esac
done
[ -z "$backups" ] || [ -d "$backups" ] || { echo "check-go-live: no folder $backups" >&2; exit 2; }
[ -z "$metrics" ] || [ -d "$metrics" ] || { echo "check-go-live: no folder $metrics" >&2; exit 2; }
# Absolute, since the checks run from the folder of the installation.
[ -z "$backups" ] || backups=$(cd "$backups" && pwd)
[ -z "$metrics" ] || metrics=$(cd "$metrics" && pwd)
for tool in docker jq curl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "check-go-live: $tool is needed" >&2; exit 2; }
done

cd "$repo"
problems=0
by_hand=""
section() { printf '\n%s\n' "$*"; }
ok() { printf '  ok       %s\n' "$*"; }
note() { printf '  note     %s\n' "$*"; }
problem() {
  problems=$((problems + 1))
  printf '  PROBLEM  %s\n' "$*"
}
# What only a person can confirm, listed at the end.
confirm() {
  by_hand="$by_hand
  [ ] $*"
}
# Text from outside (the database, a file name, curl, check-stack.sh) without control characters,
# those of C1 (U+0080 to U+009F, in UTF-8), the bidirectional ones and those that show nothing
# (U+200B to U+200F, U+2028 to U+202E, U+2060 to U+206F, U+061C, U+FEFF) included, so that what it
# holds can neither rewrite the terminal nor hide a line.
c1=$(printf '\302[\200-\237]')
bidi=$(printf '\342\200[\213-\217\250-\256]|\342\201[\240-\257]|\330\234|\357\273\277')
clean() {
  LC_ALL=C tr -d '\001-\011\013-\037\177' |
    LC_ALL=C awk -v c1="$c1" -v bidi="$bidi" '{ gsub(c1, ""); gsub(bidi, ""); print }'
}
# A setting of .env: the last line that sets it, without quotes, a comment or a carriage return.
setting() {
  sed -n "s/^$1=//p" .env 2>/dev/null | tail -n 1 | tr -d '\r' |
    sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/" -e 's/[[:space:]][[:space:]]*#.*$//'
}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
now=$(date +%s)
config=$(setting LIBREDI_CONFIG_PATH)
case "${config:-./config}" in
  /* | ./*) config=${config:-./config} ;;
  *) config=./$config ;;
esac
# An age private key: the prefix, then 58 characters of bech32.
age_key='AGE-SECRET-KEY-1[02-9ACDEFGHJKLMNPQRSTUVWXYZ]{58}'

# Every call to Docker or PostgreSQL has a time limit, as in check-stack.sh.
limit=${CHECK_STACK_TIMEOUT:-20}
compose() { timeout "$limit" docker compose "$@"; }
# Whether a container of a service has the setting $2 with the value $3: compared there, since the
# answer of `printenv` alone would be the same for a setting that is not there and a service down.
has_setting() {
  # shellcheck disable=SC2016 # expanded in the container
  compose exec -T "$1" sh -c 'test "$(printenv "$1")" = "$2"' sh "$2" "$3" >/dev/null 2>&1
}
# A read-only query of a database of the stack's PostgreSQL (libredi by default), on its input:
# one row per line, its columns separated by |. Rows come separated by NUL, so that a value with a
# line break cannot pass for a row of its own.
query() {
  compose exec -T -e PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=${limit}s" postgres \
    psql --username=libredi --dbname="${1:-libredi}" --set=ON_ERROR_STOP=1 --quiet --tuples-only \
    --no-align --field-separator='|' --record-separator-zero >"$work/rows" 2>/dev/null || return 1
  tr '\n\000' ' \n' <"$work/rows" | clean
}
services=$(compose config --services 2>/dev/null || true)
# A gateway started with a profile that .env does not name: checked all the same (section 7).
stray=""
for pair in sftp-gateway:sftp proxy-tls:tls; do
  service=${pair%:*}
  if ! printf '%s\n' "$services" | grep -qx "$service" &&
    compose ps --all --format '{{.Service}}' 2>/dev/null | grep -qx "$service"; then
    stray="$stray $service"
    profiles=${COMPOSE_PROFILES:-$(setting COMPOSE_PROFILES)}
    export COMPOSE_PROFILES="${profiles:+$profiles,}${pair#*:}"
    services="$services
$service"
  fi
done
database=""
compose exec -T postgres pg_isready --username=libredi --dbname=libredi >/dev/null 2>&1 && database=1

echo "Go-live checks of $repo (docs/go-live-checklist.md)"

# 1. The stack: scripts/check-stack.sh, whose problems are problems here too.
section "1. The stack (scripts/check-stack.sh)"
set --
[ -z "$backups" ] || set -- --backups "$backups"
[ -z "$metrics" ] || set -- "$@" --metrics "$metrics"
status=0
"$repo/scripts/check-stack.sh" "$@" >"$work/stack" 2>&1 || status=$?
# Failed or stuck messages of test are what test is for: shown, as notes, never a go-live problem.
sed -e 's/^  PROBLEM  test: /  note     test: /' -e '/^[0-9][0-9]* problems need a person$/d' \
  "$work/stack" | clean | sed 's/^/  /'
in_stack=$(grep -c '^  PROBLEM  ' "$work/stack" || true)
in_test=$(grep -c '^  PROBLEM  test: ' "$work/stack" || true)
if [ "$status" -eq 0 ]; then
  ok "check-stack.sh: nothing needs a person"
elif [ "$status" -eq 1 ] && [ "$in_stack" -gt 0 ] && [ "$in_stack" -eq "$in_test" ]; then
  ok "check-stack.sh: nothing needs a person outside test, whose failed messages are notes here"
else
  problem "check-stack.sh found what needs a person (above)"
fi

# In shadow mode every message is `delivered` into a folder of this machine, and reaches nobody
# (compose.shadow.yaml, docs/pilot.md). The configuration holds the secrets of .env: only this
# variable is taken from it, and nothing when it cannot be read.
shadow=$(compose config --format json 2>/dev/null |
  jq -r '"=" + (.services.connectors.environment.LIBREDI_SHADOW_DIR // "")' 2>/dev/null) || shadow=""
case "$shadow" in
  =) ok "shadow mode is off: the connectors deliver to the endpoints" ;;
  =*) problem "shadow mode is on: nothing reaches the partners or the ERP. Take compose.shadow.yaml out of COMPOSE_FILE (docs/pilot.md#shadow-mode)" ;;
  *) problem "cannot tell whether shadow mode is on (docker compose config)" ;;
esac

# 2. The address: the domain of .env answers over HTTPS with a certificate curl trusts, sends
# HSTS, and sends HTTP to HTTPS; nothing else is published on every address.
section "2. DNS, HTTPS and published ports"
domain=$(setting LIBREDI_DOMAIN)
case "$stray" in
  *proxy-tls*)
    problem "the HTTPS proxy was started with a profile that .env does not name: an upgrade and \`docker compose up\` leave it as it is. Set COMPOSE_PROFILES=tls in .env, beside the others (docs/install.md#dns-and-https)"
    ;;
esac
case "$domain" in
  "")
    note "no LIBREDI_DOMAIN in .env (install.sh --domain): the stack is published by a front of your own"
    confirm "HTTPS of your own front: a valid certificate, HTTP sent to HTTPS, HSTS, and the client's address in X-Forwarded-For (docs/operations.md#before-exposing-the-stack)"
    ;;
  -* | *[!A-Za-z0-9.-]*) problem "LIBREDI_DOMAIN of .env is not a host name" ;;
  *)
    if command -v getent >/dev/null 2>&1; then
      if address=$(timeout 15 getent hosts "$domain" | awk '{ print $1; exit }') && [ -n "$address" ]; then
        ok "$domain resolves to $address"
      else
        problem "$domain does not resolve: its DNS record (docs/install.md#dns-and-https)"
      fi
    fi
    code=$(curl --silent --show-error --noproxy '*' --max-time 15 --output /dev/null \
      --dump-header "$work/headers" --write-out '%{http_code}' "https://$domain/api/healthz" \
      2>"$work/curl") || code=""
    if [ "$code" = 200 ]; then
      ok "https://$domain answers, with a certificate this machine trusts"
      if grep -qi '^strict-transport-security:.*max-age=[1-9]' "$work/headers"; then
        ok "HSTS is sent"
      else
        problem "https://$domain sends no HSTS (LIBREDI_HSTS_MAX_AGE, docs/operations.md#before-exposing-the-stack)"
      fi
    else
      problem "https://$domain/api/healthz: $(tr '\n' ' ' <"$work/curl" | clean | sed 's/ *$//' | cut -c1-160)${code:+ (HTTP $code)}"
    fi
    : >"$work/plain"
    plain=$(curl --silent --noproxy '*' --max-time 15 --output /dev/null --dump-header "$work/plain" \
      --write-out '%{http_code}' "http://$domain/" 2>/dev/null) || plain=""
    if [ "${plain#30}" != "$plain" ] && grep -qi '^location: https://' "$work/plain"; then
      ok "http://$domain is sent to HTTPS"
    else
      problem "http://$domain answers ${plain:-nothing}, not a redirect to HTTPS: port 80 open, for Let's Encrypt too"
    fi
    ;;
esac
# Docker publishes ports past the host's firewall: on every address, only HTTPS (proxy-tls) and
# the SFTP gateway are for the outside.
# One line per service and port published beyond the machine (0.0.0.0 and :: are one port).
if compose ps --format json >"$work/ps" 2>/dev/null && published=$(jq -rs 'flatten | .[] |
    .Service as $s | (.Publishers // [])[] | select(.PublishedPort > 0) |
    select((.URL // "") | test("^(127\\.|::1$|\\[::1\\]$)") | not) |
    "\($s)|\(.PublishedPort)|\(.TargetPort)"' "$work/ps" 2>/dev/null); then
  printf '%s\n' "$published" | sort -u | clean >"$work/published"
  before=$problems
  while IFS='|' read -r service port target; do
    [ -n "$service" ] || continue
    case "$service" in
      proxy-tls) ;;
      # Its admin API (8080 inside) is checked in section 7.
      sftp-gateway) [ "$target" = 8080 ] || note "the SFTP gateway is published on port $port of every address: open it to the partners only" ;;
      *) problem "$service is published on port $port of every address: Docker passes the host's firewall; bind it to 127.0.0.1 (docs/operations.md#before-exposing-the-stack)" ;;
    esac
  done <"$work/published"
  [ "$problems" -gt "$before" ] || ok "no service but HTTPS and the SFTP gateway is published on every address"
  confirm "the cloud's firewall (security group) opens 80 and 443, and the SFTP port to the partners' addresses only"
else
  problem "cannot list the published ports (docker compose ps)"
fi

# 3. The keys: those that open the secrets and the backups are kept apart from the machine.
section "3. Keys kept apart"
# The sealing key pair of the endpoints' secrets: the api seals to the public key, only the
# connectors open with the private keys. The master keys of before are no longer read.
if [ -n "$(setting LIBREDI_SEAL_PUBLIC_KEY)" ] && [ -n "$(setting LIBREDI_SEAL_PRIVATE_KEYS)" ]; then
  ok "the sealing key pair of the endpoints' secrets is set in .env (LIBREDI_SEAL_PUBLIC_KEY, LIBREDI_SEAL_PRIVATE_KEYS)"
elif [ -n "$(setting LIBREDI_SEAL_PUBLIC_KEY)" ] || [ -n "$(setting LIBREDI_SEAL_PRIVATE_KEYS)" ]; then
  problem "only half of the sealing key pair is in .env (LIBREDI_SEAL_PUBLIC_KEY and LIBREDI_SEAL_PRIVATE_KEYS): scripts/init-env.sh adds it (docs/operations.md#the-sealing-keys-of-the-secrets)"
else
  problem "no sealing key pair of the endpoints' secrets in .env: scripts/init-env.sh adds it (docs/operations.md#the-sealing-keys-of-the-secrets)"
fi
[ -z "$(setting LIBREDI_MASTER_KEYS)" ] ||
  note "LIBREDI_MASTER_KEYS is still in .env, and no longer read: once every secret stored with it is stored again, destroy it (docs/operations.md#the-sealing-keys-of-the-secrets)"
mode=$(stat -c %a .env 2>/dev/null || echo "")
case "$mode" in
  "") problem "no .env in $repo" ;;
  *00) ok ".env is readable by its owner only" ;;
  *) problem ".env, which holds the passwords and the sealing keys, is readable by others (mode $mode): chmod 600 .env" ;;
esac
# The files of tokens and of the connectors' secrets: readable by their owner only, like .env.
for file in "$config"/secrets/* first-admin-token .auth .sftpgo-auth; do
  [ -f "$file" ] || continue
  mode=$(stat -c %a "$file" 2>/dev/null || echo "")
  case "$mode" in
    "" | *00) ;;
    *) problem "$(printf '%s' "$file" | clean), which holds a token or a secret, is readable by others (mode $mode): chmod 600 it" ;;
  esac
done
confirm "a copy of LIBREDI_SEAL_PRIVATE_KEYS (.env), kept apart from this machine and from its backups (docs/operations.md#the-sealing-keys-of-the-secrets)"
# An age private key on the machine opens every backup: it belongs in a password manager. Small
# files only; their names are printed, never what they hold. What cannot be read is said: it is where
# one would be, in a file of root or of another user.
holds_age_key() { LC_ALL=C find "$@" -type f -size -64k -exec grep -lE "$age_key" {} + 2>>"$work/unread" || true; }
: >"$work/unread"
{
  holds_age_key "$repo" -xdev \( -name node_modules -o -name .git -o -path "$repo/data" -o -path "$repo/backups" \) -prune -o
  [ ! -d /etc/libredi ] || holds_age_key /etc/libredi -xdev
  case "${HOME:-/}" in
    / | "$repo") ;;
    *) holds_age_key "$HOME" -xdev -maxdepth 3 \( -name node_modules -o -name .git -o -name .cache \) -prune -o ;;
  esac
  [ -z "$backups" ] || holds_age_key "$backups" -maxdepth 2
} | clean | sort -u >"$work/age-keys"
unread=$(grep -c . "$work/unread" || true)
[ "$unread" -eq 0 ] ||
  note "$unread files or folders could not be read, so whether one holds an age private key is not known: run this as root, or as their owner ($(sed -n -e "s/^[a-z]*: *//" -e "s/: [A-Z][a-z ]*\$//p" "$work/unread" | head -n 3 | clean | tr '\n' ' '))"
if [ -s "$work/age-keys" ]; then
  while IFS= read -r file; do
    problem "$file holds an age private key, which opens every backup: move it off this machine (docs/backup.md#the-keys)"
  done <"$work/age-keys"
elif [ "$unread" -eq 0 ]; then
  ok "no age private key in $repo, /etc/libredi, ${HOME:-/}${backups:+ or $backups}"
fi
if [ -n "$backups" ]; then
  newest=$(find "$backups" -mindepth 2 -maxdepth 2 -name backup.txt 2>/dev/null | while IFS= read -r file; do
    printf '%s %s\n' "$(sed -n 's/^created: //p' "$file")" "$file"
  done | sort | tail -n 1 | cut -d' ' -f2-)
  if [ -z "$newest" ]; then
    problem "no backup in $backups (docs/backup.md#back-up)"
  else
    name=$(basename "$(dirname "$newest")" | clean)
    keys=$(awk '/^encryption: age/ { on = 1; next } on && /^[[:space:]]+age1/ { n++ } on && !/^[[:space:]]/ { on = 0 } END { print n + 0 }' "$newest")
    if ! grep -q '^encryption: age' "$newest" || [ "$keys" -eq 0 ]; then
      problem "the newest backup, $name, is not encrypted to a public key: give backup.sh --recipients (docs/backup.md#the-keys)"
    elif ! grep -q '^signed by: ' "$newest" || grep -q '^signed by: nobody' "$newest"; then
      problem "the newest backup, $name, is not signed: give backup.sh --sign-key (docs/backup.md#the-keys)"
    else
      [ "$keys" -eq 1 ] && keys="1 public key" || keys="$keys public keys"
      ok "the newest backup, $name, is encrypted to $keys and signed, as its backup.txt says (verify-backup.sh checks the signature)"
    fi
  fi
else
  note "give --backups <folder> to check that the newest backup is encrypted and signed"
fi
confirm "the age private key of the backups in a password manager and on paper, never on this machine, with backup-signing.key.pub beside it (docs/backup.md#the-keys)"

# 4. The backups: scheduled, and one of them restored as a check.
section "4. Backups"
if crontab -l 2>/dev/null | grep -v '^[[:space:]]*#' | grep -q 'backup\.sh'; then
  ok "the crontab of $(id -un) runs scripts/backup.sh"
else
  note "no backup.sh in the crontab of $(id -un): if another user or scheduler runs it, section 1 says when it last did (docs/backup.md#schedule)"
fi
if [ -z "$metrics" ]; then
  metrics=${LIBREDI_METRICS_PATH:-$(setting LIBREDI_METRICS_PATH)}
  metrics=${metrics:-./data/metrics}
fi
verified=$(cat "$metrics"/*.prom 2>/dev/null |
  sed -n 's/^libredi_backup_last_verified_timestamp_seconds \([0-9][0-9]*\)\(\.[0-9]*\)\{0,1\}$/\1/p' | head -n 1)
if [ -n "$verified" ] && [ $((now - verified)) -le $((8 * 24 * 3600)) ]; then
  ok "a backup was restored and checked within 8 days (verify-backup.sh --metrics)"
else
  confirm "a backup of this machine restored as a check with scripts/verify-backup.sh, on the machine that holds the private key, and its weekly check scheduled (docs/backup.md#verify)"
fi

# 5. The alerts: settings for production, and alerts delivered.
section "5. Alerts"
alerts="$config/alerts/alerts.json"
# Settings saved through the api (the console's Alerts page, api.alert_settings) take the place of
# the file's entry for their environment, even with no channel; without them, the file's is used.
saved=
if [ -z "$database" ]; then
  note "PostgreSQL does not answer (section 1): the alert settings saved on the console are not checked"
elif ! saved=$(echo "SELECT CASE WHEN jsonb_typeof(s.settings -> 'channels') = 'array' THEN jsonb_array_length(s.settings -> 'channels') ELSE 0 END, (strpos(s.settings::text, 'example.org') > 0 OR strpos(s.settings::text, 'example.com') > 0)::int FROM api.alert_settings s JOIN api.environments e ON e.id = s.environment_id WHERE e.key = 'production'" | query); then
  saved=
  problem "cannot read the alert settings saved on the console (api.alert_settings)"
fi
if [ -n "$saved" ]; then
  channels=$(printf '%s' "$saved" | cut -d'|' -f1)
  if [ "${channels:-0}" -eq 0 ]; then
    problem "the alert settings of production saved on the console have no channel: they turn its alerts off, whatever $alerts says (docs/operations.md#alerts)"
  elif [ "$(printf '%s' "$saved" | cut -d'|' -f2)" = 1 ]; then
    problem "the alert settings of production saved on the console still send to the example's addresses (example.org)"
  else
    ok "the alerts of production go to $channels channels (saved on the console)"
  fi
elif [ ! -f "$alerts" ]; then
  problem "no alert settings for production, neither saved on the console nor in $alerts: nobody is told of a failed message (docs/operations.md#alerts)"
elif ! channels=$(jq -e '.environments.production.channels | length' "$alerts" 2>/dev/null) || [ "$channels" -eq 0 ]; then
  problem "$alerts has no channel for production, or is not valid JSON (docs/operations.md#alerts)"
elif grep -q -e 'example\.org' -e 'example\.com' "$alerts"; then
  problem "$alerts still sends to the example's addresses (example.org)"
else
  ok "the alerts of production go to $channels channels ($alerts)"
fi
if [ -z "$database" ]; then
  note "PostgreSQL does not answer (section 1): the alerts sent are not checked"
elif sends=$(echo "SELECT count(*) FILTER (WHERE status = 'sent'), coalesce(to_char(max(at) FILTER (WHERE status = 'sent'), 'YYYY-MM-DD'), ''), count(*) FILTER (WHERE status = 'failed' AND at > now() - interval '7 days') FROM worker.alert_sends" | query); then
  sent=$(printf '%s' "$sends" | cut -d'|' -f1)
  last=$(printf '%s' "$sends" | cut -d'|' -f2)
  failed=$(printf '%s' "$sends" | cut -d'|' -f3)
  [ "${failed:-0}" -eq 0 ] || problem "$failed alerts of the last 7 days were not delivered: the endpoints of their channels (docs/operations.md#alerts)"
  # What is known here ends at the connectors: that each channel delivers is confirmed below.
  [ "${sent:-0}" -eq 0 ] || ok "$sent alerts were handed to the connectors, the last on $last"
else
  problem "cannot read the alerts sent (worker.alert_sends)"
fi
confirm "one alert sent end to end and received, on each channel (docs/go-live-checklist.md#5-alerts)"
if printf '%s\n' "$services" | grep -qx alertmanager; then
  confirm "a test alert of Alertmanager received by each of its receivers, and the heartbeat seen from outside (docs/monitoring.md#testing-the-receivers)"
else
  confirm "something outside this machine tells you when it stops: the monitoring overlay's dead man's switch, or a watch of your own (docs/monitoring.md#the-dead-mans-switch)"
fi

# 6. Partners and flows: identifiers (SENDER_NOT_PARTNER), flows in production, the intake, tokens.
section "6. Partners, flows and tokens"
if [ -z "$database" ]; then
  note "PostgreSQL does not answer (section 1): partners, flows and tokens are not checked"
else
  if rows=$(query <scripts/upgrade-checks/senders.sql); then
    printf '%s\n' "$rows" | while IFS='|' read -r environment partner what detail; do
      [ -n "$environment" ] || continue
      if [ "$environment" = production ]; then
        printf '  PROBLEM  %s\n' "production, $partner: $what: $detail"
      else
        printf '  note     %s\n' "$environment, $partner: $what: $detail"
      fi
    done
    found=$(printf '%s\n' "$rows" | grep -c '^production|' || true)
    problems=$((problems + found))
    [ -n "$rows" ] || ok "every partner has its identifiers, and every sender of the last 90 days is one of them"
  else
    problem "cannot run scripts/upgrade-checks/senders.sql"
  fi
  if flows=$(echo "SELECT count(*) FILTER (WHERE f.enabled), count(*) FROM api.flows f JOIN api.environments e ON e.id = f.environment_id WHERE e.key = 'production'" | query); then
    enabled=${flows%%|*}
    if [ "${enabled:-0}" -gt 0 ]; then
      ok "$enabled flows are enabled in production"
    else
      problem "no flow is enabled in production: import it into test, then promote it (docs/partner-onboarding.md)"
    fi
  else
    problem "cannot read the flows (api.flows)"
  fi
  # The numbers of the interchanges (UNB 0020): a partner that received some from another provider
  # refuses a number again. Only a person knows whether it did; 1 set on the console says that it did not.
  if numbers=$(query <<'SQL'
SELECT CASE WHEN c.partner_id IS NULL THEN 'unset' ELSE 'full' END, c.next_value, p.name
FROM api.partners p
JOIN api.environments e ON e.id = p.environment_id AND e.key = 'production'
LEFT JOIN api.reference_counters c
  ON c.partner_id = p.id AND c.environment_id = p.environment_id AND c.kind = 'interchange'
WHERE p.active AND EXISTS (SELECT 1 FROM api.flows f WHERE f.partner_id = p.id AND f.enabled)
  AND (c.partner_id IS NULL OR (c.width > 0 AND length(c.next_value::text) > c.width)
    OR length(c.prefix) + length(c.next_value::text) > 14)
ORDER BY p.name
SQL
  ); then
    printf '%s\n' "$numbers" | while IFS='|' read -r kind next partner; do
      case "$kind" in
        unset) printf '  note     %s\n' "production, $partner: nobody set the numbers of its interchanges, the first will be 1 (docs/console.md#numbers-of-the-interchanges)" ;;
        full) printf '  PROBLEM  %s\n' "production, $partner: the next interchange, number $next, does not fit the digits of its reference: nothing can be sent (docs/console.md#numbers-of-the-interchanges)" ;;
      esac
    done
    found=$(printf '%s\n' "$numbers" | grep -c '^full|' || true)
    problems=$((problems + found))
    [ -n "$numbers" ] || ok "the interchanges to each partner with a flow in production have numbers set or in use"
    confirm "the numbers of the interchanges to each partner go on from the last one that another EDI provider sent it (docs/console.md#numbers-of-the-interchanges)"
  else
    problem "cannot read the numbers of the interchanges (api.reference_counters)"
  fi
  # Tokens that stop working soon, admin tokens that last long, and the one install.sh made.
  if tokens=$(query <<'SQL'
SELECT CASE WHEN expires_at < now() + interval '30 days' THEN 'soon'
    WHEN name = 'first admin (install.sh)' THEN 'first'
    ELSE 'long' END, name, coalesce(to_char(expires_at, 'YYYY-MM-DD'), 'never')
FROM api.tokens
WHERE revoked_at IS NULL AND NOT bootstrap AND (expires_at IS NULL OR expires_at > now())
  AND (expires_at < now() + interval '30 days' OR name = 'first admin (install.sh)'
    OR (role = 'admin' AND (expires_at IS NULL OR expires_at > now() + interval '90 days')))
ORDER BY expires_at
SQL
  ); then
    printf '%s\n' "$tokens" | while IFS='|' read -r kind token expires; do
      case "$kind" in
        soon) printf '  note     %s\n' "the token \"$token\" expires on $expires: rotate it before (docs/operations.md#api-tokens)" ;;
        first) printf '  note     %s\n' "the first admin token of install.sh is still active: once you have one of your own, revoke it (console, API tokens)" ;;
        long) printf '  note     %s\n' "the admin token \"$token\" lasts until $expires: admin tokens for people are better short (docs/operations.md#api-tokens)" ;;
      esac
    done
  else
    problem "cannot read the tokens (api.tokens)"
  fi
fi
for name in LIBREDI_FLOW_FOLDERS LIBREDI_FLOWS_DIR; do
  [ -z "$(setting "$name")" ] ||
    note "$name is in .env, and the worker no longer reads it: it runs the flows the api stores; import those folders, then remove the line (docs/upgrades.md#flows-from-files-to-the-database-452)"
done
connectors="$config/connectors/connectors.json"
if [ ! -f "$connectors" ]; then
  note "no $connectors: the connectors run no endpoint"
elif ! jq -e . "$connectors" >/dev/null 2>&1; then
  problem "$connectors is not valid JSON"
else
  # Where the files go is said by each endpoint that polls and each user of the gateway;
  # intake.environment is for those that say nothing (docs/connectors.md#environments). So it is worked
  # out for each, as the connectors do, and compared with the partners and the flows of the database.
  : >"$work/partners"
  : >"$work/api-endpoints"
  outbound=0
  known=""
  if [ -n "$database" ]; then
    # id, environment, whether a flow of it is enabled for what it sends, name (last: it may hold a |).
    known=1
    query >"$work/partners" <<'SQL' || known=""
SELECT p.id, e.key, (EXISTS (SELECT FROM api.flows f WHERE f.partner_id = p.id AND f.environment_id = p.environment_id
    AND f.enabled AND f.direction = 'inbound'))::int, p.name
  FROM api.partners p JOIN api.environments e ON e.id = p.environment_id ORDER BY p.id
SQL
    echo "SELECT e.key, coalesce(p.partner_id::text, ''), p.name FROM api.endpoints p JOIN api.environments e ON e.id = p.environment_id" |
      query >"$work/api-endpoints" || known=""
    outbound=$(echo "SELECT count(*) FROM api.flows f JOIN api.environments e ON e.id = f.environment_id WHERE e.key = 'production' AND f.enabled AND f.direction = 'outbound'" | query) || known=""
    [ -n "$known" ] || problem "cannot read the partners and the endpoints (api.partners, api.endpoints): where their files go is not checked"
  else
    note "the database does not answer: where the files go is not compared with its partners and flows"
  fi
  # `<ok, note or problem>|<text>` for each thing found.
  jq -r --rawfile partners "$work/partners" --rawfile endpoints "$work/api-endpoints" --arg known "$known" --arg outbound "${outbound:-0}" '
    def rows($text; $n): $text | split("\n")[] | select(. != "") | split("|") | .[0:$n] + [.[$n:] | join("|")];
    def names: map(.label) | unique | join(", ");
    (.intake.environment // "") as $default
    | [rows($partners; 3) | {id: .[0], env: .[1], sends: (.[2] == "1"), name: .[3]}] as $partner
    | (reduce $partner[] as $p ({}; .[$p.id] = $p)) as $byId
    | (reduce rows($endpoints; 2) as $e ({}; .[$e[0] + "/" + $e[2]] = $e[1])) as $owner
    | (.sftpGateway // {}) as $gateway
    | (($gateway.endpoints // {}) | keys) as $accepted
    | ((($gateway.partners // {}) | keys) + (($gateway.environments // {}) | keys) + ($gateway.sweep.users // []) | unique) as $named
    # Every source of files: where it records them, and whose they are (none: the ERP).
    | ([ (.endpoints // [])[] | select(.poll != null) | (.environment // $default) as $env
        | {label: .name, env: $env, partner: ((.partner // $owner[$env + "/" + .name] // "") | tostring)} ]
      # Once `endpoints` names a user, the connectors refuse the others.
      + [ (if $accepted != [] then $accepted else $named end)[] as $user | ($gateway.environments[$user] // $default) as $env
        | {label: "\($user) (SFTP)", env: $env,
            partner: (($gateway.partners[$user] // $owner[$env + "/" + ($gateway.endpoints[$user] // "sftp-gateway")] // "") | tostring)} ])
      as $source
    | if ($source | length) == 0 then "note|no endpoint polls and the gateway has no user: the connectors take nothing in"
      else
        (select($accepted != []) | ($named - $accepted)[]
          | "unnamed|\(.) (SFTP) is not in sftpGateway.endpoints, which names others: the connectors refuse its files"),
        ($source | group_by(.env)[] | "\(if .[0].env == "production" then "ok" else "note" end)|files taken in and recorded in \(.[0].env): \(names)"),
        if $known == "" then empty else
          # A partner of one environment, and its files in the other: the api refuses each of them.
          ($source[] | select(.partner != "" and ($byId[.partner].env // .env) != .env)
            | "problem|\(.label) records in \(.env) the files of \($byId[.partner].name), a partner of \($byId[.partner].env): the api refuses them"),
          # Live in production, and every file of it in test, or nowhere.
          ($partner[] | select(.env == "production" and .sends) | . as $p
            | select([$source[] | select(.env == "production" and .partner == $p.id)] | length == 0)
            | [$source[] | select(.env != "production") | select(($byId[.partner].name // "") == $p.name)] as $elsewhere
            | if ($elsewhere | length) > 0
              then "problem|\($p.name) has a flow enabled in production, and its files go to \($elsewhere[0].env): \($elsewhere | names)"
              else "note|\($p.name) has a flow enabled in production, and no endpoint or SFTP user that records its files there: does it send them through the api?" end),
          (select(($outbound | tonumber? // 0) > 0 and ([$source[] | select(.env == "production" and (.partner == "" ))] | length) == 0)
            | "note|flows to partners are enabled in production, and no endpoint or SFTP user takes in the files of the ERP there: does the ERP send them through the api?")
        end
      end' "$connectors" >"$work/found" 2>"$work/jq" || : >"$work/found"
  clean <"$work/found" >"$work/sources"
  if [ ! -s "$work/sources" ]; then
    problem "cannot work out where the files go from $connectors: $(tail -n 1 "$work/jq" | clean | cut -c1-160)"
  fi
  while IFS='|' read -r level text; do
    case "$level" in
      ok) ok "$text" ;;
      note) note "$text" ;;
      unnamed) problem "$text (sftpGateway.endpoints of $connectors)" ;;
      problem) problem "$text (environment of the endpoint, or sftpGateway.environments, in $connectors)" ;;
    esac
  done <"$work/sources"
fi

# 7. The SFTP gateway, when the stack runs it: keys only, limits, its admin API kept local.
section "7. SFTP gateway"
if ! printf '%s\n' "$services" | grep -qx sftp-gateway; then
  note "no SFTP gateway in this stack"
else
  case "$stray" in
    *sftp-gateway*)
      problem "the SFTP gateway was started with a profile that .env does not name: an upgrade and \`docker compose up\` leave it as it is, with its old image and password. Set COMPOSE_PROFILES=sftp in .env, or remove it if it is no longer used (docs/sftp-gateway.md#running-it-with-compose)"
      ;;
  esac
  # Its admin API, whatever the database answers.
  admin=$(compose port sftp-gateway 8080 2>/dev/null || true)
  case "$admin" in
    "" | 127.0.0.1:* | "[::1]":*) ok "the gateway's admin API is not published beyond this machine" ;;
    *) problem "the gateway's admin API is published on $(printf '%s' "$admin" | clean): keep it on 127.0.0.1 (docs/install.md#first-partner-over-sftp)" ;;
  esac
  # Its web admin gives the account of the administrator to the first who asks, while there is none.
  if has_setting sftp-gateway SFTPGO_HTTPD__BINDINGS__0__ENABLE_WEB_ADMIN false; then
    ok "the gateway's web admin is off"
  else
    problem "the gateway's web admin is not off (or the gateway does not run): while it has no administrator, whoever reaches it first can become it. Set SFTPGO_HTTPD__BINDINGS__0__ENABLE_WEB_ADMIN to \"false\" (docs/sftp-gateway.md#the-administrator)"
  fi
  if [ -n "$database" ] && admins=$(query sftpgo <<'SQL'
SELECT string_agg(username, ', ' ORDER BY username) FROM admins
SQL
  ); then
    if [ -n "$admins" ]; then
      confirm "the gateway's administrators are yours, every one: $admins (docs/sftp-gateway.md#the-administrator)"
    else
      note "the gateway has no administrator yet (docs/install.md#first-partner-over-sftp)"
    fi
  fi
  [ -z "$(setting SFTPGO_ADMIN_PASSWORD)" ] ||
    note "SFTPGO_ADMIN_PASSWORD is still in .env: close the gateway's admin when you are done (docs/install.md#first-partner-over-sftp)"
  # A user with a password logs in with it over SSH unless it denies keyboard-interactive as well
  # as password or password-over-SSH: keyboard-interactive asks for the same password (checked on SFTPGo v2.7.6).
  if [ -z "$database" ]; then
    note "PostgreSQL does not answer (section 1): the gateway's users are not checked"
  elif users=$(query sftpgo <<'SQL'
SELECT username,
  (coalesce(password, '') <> '' AND NOT (coalesce(f -> 'denied_login_methods' ? 'keyboard-interactive', false)
    AND coalesce(f -> 'denied_login_methods' ?| ARRAY['password', 'password-over-SSH'], false)))::int,
  CASE WHEN jsonb_typeof(k) = 'array' THEN jsonb_array_length(k) ELSE 0 END,
  coalesce(max_sessions, 0),
  CASE WHEN jsonb_typeof(f -> 'allowed_ip') = 'array' THEN jsonb_array_length(f -> 'allowed_ip') ELSE 0 END,
  (coalesce(f -> 'allow_api_key_auth', 'false'::jsonb) = 'true'::jsonb)::int,
  coalesce(f -> 'denied_login_methods' ? 'password', false)::int,
  array_to_string(ARRAY(SELECT need FROM unnest(ARRAY['list', 'download', 'rename_files', 'create_dirs']) AS need
    WHERE NOT (coalesce(p -> '/in', p -> '/*/in', p -> '/', '[]'::jsonb) ?| CASE need WHEN 'rename_files'
      THEN ARRAY['rename', 'rename_files', '*'] ELSE ARRAY[need, '*'] END)), ','),
  coalesce(coalesce(p -> '/in', p -> '/', '[]'::jsonb) ?| ARRAY['overwrite', '*'], false)::int,
  coalesce(p -> '/in' ? 'create_dirs', false)::int,
  home_dir,
  array_to_string(ARRAY(SELECT DISTINCT perm FROM jsonb_each(CASE WHEN jsonb_typeof(p) = 'object'
      THEN p ELSE '{}'::jsonb END) AS e (path, perms),
    jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.perms) = 'array' THEN e.perms ELSE '[]'::jsonb END) AS perm
    WHERE perm IN ('*', 'delete', 'delete_files', 'delete_dirs', 'create_symlinks', 'chmod', 'chown', 'chtimes')
    ORDER BY perm), ','),
  (coalesce(quota_size, 0) > 0)::int,
  (coalesce(f ->> 'max_upload_file_size', '0') <> '0')::int
FROM (SELECT username, password, max_sessions, home_dir, quota_size, nullif(public_keys::text, '')::jsonb AS k,
  nullif(filters::text, '')::jsonb AS f, nullif(permissions::text, '')::jsonb AS p
  FROM users WHERE status = 1) AS u
ORDER BY username
SQL
  ); then
    gateway=""
    [ ! -f "$connectors" ] || gateway=$(jq -c '.sftpGateway // empty' "$connectors" 2>/dev/null || true)
    account=$(printf '%s' "${gateway:-null}" | jq -r '.sweep.account // empty' 2>/dev/null | clean)
    # The sweeper's account is no partner's, named in the configuration yet or not.
    partners=$(printf '%s\n' "$users" | awk -F'|' -v a="${account:-libredi-sweeper}" '$1 != "" && $1 != a')
    printf '%s\n' "$partners" | while IFS='|' read -r user password keys sessions allowed _ _ _ overwrite folders _ risky quota size; do
      [ -n "$user" ] || continue
      [ "$password" -eq 0 ] || printf '  PROBLEM  %s\n' "$user can log in with a password: keys only, denying keyboard-interactive too (docs/install.md#first-partner-over-sftp)"
      [ "$keys" -gt 0 ] || [ "$password" -eq 1 ] || printf '  note     %s\n' "$user has no public key: it cannot log in"
      [ "$sessions" -gt 0 ] || printf '  PROBLEM  %s\n' "$user has no session limit: set its max_sessions (docs/install.md#first-partner-over-sftp)"
      [ "$allowed" -gt 0 ] || printf '  note     %s\n' "$user may connect from any address: its filters.allowed_ip, when the partner's are known"
      [ "$overwrite" -eq 0 ] || printf '  PROBLEM  %s\n' "$user may overwrite in in/: its next file of the same name replaces one that waits there, which is then lost (scripts/sftp-gateway.sh user $user)"
      [ -z "$account" ] || [ "$folders" -eq 0 ] || printf '  note     %s\n' "$user may make folders in in/, where nothing looks for files (scripts/sftp-gateway.sh user $user)"
      [ "$quota" -ne 0 ] || printf '  note     %s\n' "$user has no quota: what it sends can fill the disk of the machine (scripts/sftp-gateway.sh user $user --quota <GB>)"
      [ "$size" -ne 0 ] || printf '  note     %s\n' "$user may send files of any size, which stay on the gateway once refused (scripts/sftp-gateway.sh user $user)"
      [ -z "$risky" ] || printf '  note     %s\n' "$user may $risky: no more than a partner needs (docs/sftp-gateway.md#partners-kept-apart)"
    done
    bad=$(printf '%s\n' "$partners" | awk -F'|' '$1 != "" { n += ($2 != 0) + ($4 == 0) + ($9 != 0) } END { print n + 0 }')
    problems=$((problems + bad))
    count=$(printf '%s\n' "$partners" | grep -c . || true)
    if [ "$count" -eq 0 ]; then
      note "the gateway has no active user yet"
    elif [ "$bad" -eq 0 ]; then
      ok "$count active users log in with keys only, each with a session limit, and overwrite nothing in in/"
    fi
    # The rules, which SFTPGo keeps in its database: an upgrade of Libredi does not change them.
    rules=$(query sftpgo <<'SQL'
SELECT count(*) FROM events_rules AS r WHERE r.status = 1 AND r.deleted_at = 0
  AND r.name IN ('libredi-upload-to-intake', 'libredi-rename-to-intake')
  AND EXISTS (SELECT FROM rules_actions_mapping AS m JOIN events_actions AS a ON a.id = m.action_id
    WHERE m.rule_id = r.id AND a.name IN ('libredi-move-waiting', 'libredi-move-waiting-renamed'))
SQL
    ) || rules=""
    if [ -z "$rules" ]; then
      problem "cannot read the gateway's rules (database sftpgo)"
    elif [ "$rules" = 2 ]; then
      ok "the gateway's rules are those of this version"
    elif [ "$count" -gt 0 ]; then
      problem "the gateway's rules are not those of this version: a file whose hook call fails stays in in/, where the next one of its name meets it (scripts/sftp-gateway.sh rules)"
    fi
    cleaning=$(query sftpgo <<'SQL'
SELECT count(*) FROM events_rules WHERE status = 1 AND deleted_at = 0 AND name = 'libredi-clean-processed'
SQL
    ) || cleaning=""
    limited=$(printf '%s\n' "$partners" | awk -F'|' '$1 != "" && $13 != 0 { n++ } END { print n + 0 }')
    if [ -z "$cleaning" ]; then
      problem "cannot read the gateway's rules (database sftpgo)"
    elif [ "$cleaning" = 0 ] && [ "$limited" -gt 0 ]; then
      problem "$limited users have a quota, and nothing deletes the files of in/.processed, which count in it: once it is full, their uploads are refused (scripts/sftp-gateway.sh rules --keep-processed <days>)"
    elif [ "$cleaning" = 0 ] && [ "$count" -gt 0 ]; then
      note "the files of in/.processed stay on the gateway for ever: decide how long (scripts/sftp-gateway.sh rules --keep-processed <days>)"
    fi
    # The sweeper, which sends again the files whose hook call failed (#421): its key, its account and
    # the folder of each user it looks at; without an account, each user allowing it.
    if [ -z "$gateway" ]; then
      note "no sftpGateway in $connectors: the gateway's uploads reach nobody"
    elif [ "$(printf '%s' "$gateway" | jq -r 'has("sweep")')" != true ]; then
      problem "no sweeper (sftpGateway.sweep of $connectors): a file whose hook call failed stays in in/ unseen (docs/sftp-gateway.md#files-left-in-in)"
    else
      key=$(printf '%s' "$gateway" | jq -r '.sweep.apiKey.file // empty' | clean)
      case "$key" in
        /etc/libredi/secrets/*)
          [ -s "$config/secrets/${key#/etc/libredi/secrets/}" ] ||
            problem "the sweeper's API key $key is not in $config/secrets: create it (docs/sftp-gateway.md#files-left-in-in)" ;;
      esac
      printf '%s' "$gateway" | jq -r '((.partners // {}) | keys) + ((.endpoints // {}) | keys) + (.sweep.users // []) | unique | .[]' |
        clean >"$work/swept"
      swept=0
      if [ -n "$account" ]; then
        row=$(printf '%s\n' "$users" | awk -F'|' -v u="$account" '$1 == u' | head -n 1)
        if [ -z "$row" ] || [ "$(printf '%s' "$row" | cut -d'|' -f6)" != 1 ] || [ "$(printf '%s' "$row" | cut -d'|' -f7)" = 1 ] ||
          [ -n "$(printf '%s' "$row" | cut -d'|' -f8)" ]; then
          problem "the sweeper's account $account is not an active user of the gateway with what it needs: a file whose hook call fails is never sent again (scripts/sftp-gateway.sh sweeper)"
        fi
        [ -z "$row" ] || [ -z "$(printf '%s' "$row" | cut -d'|' -f12)" ] ||
          problem "the sweeper's account $account may $(printf '%s' "$row" | cut -d'|' -f12), which it does not need, in the folders of every partner (scripts/sftp-gateway.sh sweeper)"
        base=$(printf '%s' "$row" | cut -d'|' -f11)
      else
        note "the sweeper has no account of its own, and acts as each user: give it one (docs/sftp-gateway.md#the-sweepers-account)"
      fi
      while IFS= read -r user; do
        [ -n "$user" ] || continue
        row=$(printf '%s\n' "$users" | awk -F'|' -v u="$user" '$1 == u' | head -n 1)
        if [ -z "$row" ]; then
          note "the sweeper looks at $user, which is no active user of the gateway"
        elif [ -n "$account" ]; then
          if [ -z "$base" ]; then
            continue # no account: said above
          elif [ "$(printf '%s' "$row" | cut -d'|' -f11)" = "${base%/}/$user" ]; then
            swept=$((swept + 1))
          else
            problem "the home folder of $user is not ${base%/}/$user, where the sweeper looks for its files (docs/sftp-gateway.md#the-sweepers-account)"
          fi
        elif [ "$(printf '%s' "$row" | cut -d'|' -f6)" != 1 ]; then
          problem "$user does not let the sweeper act as it (filters.allow_api_key_auth): its files left in in/ are never sent again"
        elif [ "$(printf '%s' "$row" | cut -d'|' -f7)" = 1 ]; then
          problem "$user denies the login method password, which SFTPGo applies to the sweeper's API key too: deny password-over-SSH and keyboard-interactive instead (docs/sftp-gateway.md#files-left-in-in)"
        elif [ -n "$(printf '%s' "$row" | cut -d'|' -f8)" ]; then
          problem "$user lacks $(printf '%s' "$row" | cut -d'|' -f8) on /in, which the sweeper needs to send a file left there again (docs/sftp-gateway.md#files-left-in-in)"
        else
          swept=$((swept + 1))
          [ "$(printf '%s' "$row" | cut -d'|' -f5)" = 0 ] ||
            note "$user may connect from the addresses it has only, and so may the sweeper, which acts as it: the connectors' must be one of them"
        fi
      done <"$work/swept"
      # The other way round: a user that can log in, and that nobody told the sweeper of.
      printf '%s\n' "$partners" | awk -F'|' '$2 != 0 || $3 > 0 { print $1 }' >"$work/partners"
      while IFS= read -r user; do
        [ -z "$user" ] || grep -qxF -e "$user" "$work/swept" ||
          problem "the sweeper does not look at $user: a file of it whose hook call fails waits for ever (sftpGateway.endpoints, or sweep.users, of connectors.json)"
      done <"$work/partners"
      [ "$swept" -eq 0 ] || ok "the settings let the sweeper send again the files whose hook call failed, for $swept users"
      # What its last sweep met, which says more than the settings.
      # shellcheck disable=SC2016 # a program of node
      unswept=$(compose exec -T api node -e '
        fetch("http://connectors:9464/metrics", { signal: AbortSignal.timeout(5000) }).then((r) => r.text())
          .then((t) => console.log(/^libredi_sftp_gateway_unswept_users (\d+)$/m.exec(t)?.[1] ?? ""), () => {});
      ' 2>/dev/null | tr -cd '0-9' || true)
      case "$unswept" in
        "") note "no figure of the connectors' last sweep of the gateway (they give it with compose.monitoring.yaml): docker compose logs connectors | grep SFTPGO_ lists what it could not look at" ;;
        0) ok "its last sweep looked at every user" ;;
        *) problem "its last sweep could not look at $unswept users: docker compose logs connectors | grep SFTPGO_ says why (docs/runbook.md#libredisftpgatewayusersnotswept)" ;;
      esac
    fi
  else
    problem "cannot read the gateway's users (database sftpgo)"
  fi
  confirm "the fingerprint of the gateway's host key given to each partner (docs/install.md#first-partner-over-sftp)"
fi

# 8. Retention: what Libredi keeps, and for how long, is a decision of the business.
section "8. Retention"
retention=$(setting LIBREDI_RETENTION_APPLY)
if [ -n "$retention" ]; then
  note "LIBREDI_RETENTION_APPLY=$(printf '%s' "$retention" | clean) in .env (docs/operations.md#what-is-kept-and-for-how-long)"
else
  note "no retention setting in .env: Libredi keeps every message and file (docs/operations.md#what-is-kept-and-for-how-long)"
fi
confirm "what Libredi keeps, and for how long, agreed with the business (docs/operations.md#what-is-kept-and-for-how-long)"

# 9. Upgrades, and what the install left behind.
section "9. Upgrades and access"
if [ -f .libredi-install ]; then
  ok "installed with install.sh: $(sed -n 's/^version=//p' .libredi-install | clean), $(sed -n 's/^state=//p' .libredi-install | clean)"
else
  note "not installed with install.sh: upgrades follow docs/upgrades.md"
fi
confirm "an upgrade from the previous release tried on a copy of this machine, with its backup and its way back (docs/install.md#upgrades)"
for file in first-admin-token .auth .sftpgo-auth; do
  [ ! -e "$file" ] || note "$file still holds a token: once you have one of your own, revoke it and remove the file (docs/install.md#sign-in)"
done
[ -z "$(setting LIBREDI_ADMIN_TOKEN)" ] ||
  note "LIBREDI_ADMIN_TOKEN, the bootstrap token, is still in .env: it stops working once an admin token exists; empty it (docs/security-operations.md#key-custody)"
unchecked=""
for image in API CONNECTORS MCP POSTGRES PROXY TRANSLATOR WEB WORKER; do
  case "$(setting "LIBREDI_DIGEST_$image")" in @sha256:*) ;; *) unchecked="$unchecked $image" ;; esac
done
case ":$(setting COMPOSE_FILE):" in
  *:compose.images.yaml:*)
    if [ -z "$unchecked" ]; then
      ok "the images run by the digests whose signatures install.sh checked"
    else
      problem "images that run by their tag, whose signatures install.sh did not check:$(echo "$unchecked" | tr '[:upper:]' '[:lower:]') (run install.sh again, without --skip-signatures: docs/install.md#signatures)"
    fi
    ;;
  *) note "the images are built here, not the signed ones of a release (docs/install.md#signatures)" ;;
esac

if [ -n "$by_hand" ]; then
  section "To confirm by hand"
  printf '%s\n' "$by_hand" | sed 1d
fi
echo
if [ "$problems" -gt 0 ]; then
  echo "$problems problems to fix before real traffic"
  exit 1
fi
echo "OK: no problem found; confirm the items above by hand before real traffic"
