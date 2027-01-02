# shellcheck shell=sh
# shellcheck disable=SC2154 # work, project, api and the rest come from scripts/e2e-compose.sh
# The failure drills, on the stack scripts/e2e-compose.sh started: sourced by it when E2E_DRILLS is
# set, after the scenarios of e2e/pilot.sh, whose partners, flows and functions it uses.
#
#   E2E_DRILLS=all scripts/e2e-compose.sh
#   E2E_DRILLS="postgres network" scripts/e2e-compose.sh   # some of them, in that order
#   E2E_DRILLS=all E2E_DRILL_ROUNDS=60 scripts/e2e-compose.sh # more traffic (30 rounds by default)
#
# Each drill sends traffic both ways, breaks something in the middle of it, mends it, and then
# counts. A round is five files: an order from each of two partners' servers (SFTP, FTP) and one
# uploaded to the SFTP gateway, and a despatch of the ERP to each of the two partners, who answer
# every despatch with a CONTRL. The partners and the ERP take each file as soon as it is there, as
# theirs do, so that a file sent twice arrives twice instead of being found in place.
#
#   api, worker, translator, connectors, mcp   killed (SIGKILL) and started again, three times
#   postgres   restarted, then killed, so that it recovers from its journal
#   network    the SFTP partner's server cut off the network for 45 s; the other partner goes on
#   archive    the archive's volume full for 100 s: what gave up is replayed by an operator
#   down       `docker compose down`, then up again
#   restore    last night's backup restored on a stack that lost everything since; what came after
#              it is sent again
#   backup     the same, with the backup taken in the middle of the traffic: what it caught goes on
#              from where it was, and everything is sent again
#
# After each, exactly: every file sent is one message, in its final state; every order is in the
# ERP's folder once and every despatch at its partner's once; every order that asked for one has one
# CONTRL; the control references follow each other, none missing and none used twice; no state was
# entered twice; nothing is left in a queue, and no dead letter was added. Four drills count some
# files otherwise, and say which: connectors (what they sent just before they were killed may go
# out again, #867), archive (what an operator replayed), restore and backup (what the docs say
# comes twice). At the end, every object of the archive that the database names is there, whole.
# Fictitious data only.

drill_rounds=${E2E_DRILL_ROUNDS:-30}
drill_failed=""
drill_tag=0
mkdir -p "$work/drills"

drill_bad() {
  drill_ok=0
  echo "  NOT AS EXPECTED: $*"
}

# --- The partners and the ERP ------------------------------------------------------------------

# Every file that arrives, taken at once and numbered, so that one that comes twice counts twice.
drill_takers() {
  rm -f "$work/drills/stop"
  (
    k=0
    # (Its folder gone, the run ended without stopping it.)
    while [ -d "$work/drills" ] && [ ! -e "$work/drills/stop" ]; do
      for where in pilot/sftp/in pilot/ftp/in erp/pilot/orders erp/ftp/orders erp/in; do
        for f in "$work/$where"/*.edi "$work/$where"/*.csv; do
          [ -e "$f" ] || continue
          k=$((k + 1))
          mv "$f" "$drill/$(echo "$where" | tr / -)/$k-${f##*/}" 2>>"$drill/takers.log" || true
        done
      done
      sleep 0.1
    done
  ) &
  drill_takers_pid=$!
}
drill_takers_stop() {
  sleep 1
  touch "$work/drills/stop"
  wait "$drill_takers_pid" 2>/dev/null || true
}

# The files of a drill, made before it starts: <round> in three digits, the numbers of a drill its
# own. Orders are numbered PO-D<drill>-<partner><round>, despatches DES-D<drill>-<partner><round>.
drill_make() {
  drill_tag=$((drill_tag + 1))
  drill="$work/drills/$drill_tag"
  mkdir -p "$drill/make" "$drill/pilot-sftp-in" "$drill/pilot-ftp-in" "$drill/erp-pilot-orders" \
    "$drill/erp-ftp-orders" "$drill/erp-in"
  drill_t=$(printf '%02d' "$drill_tag")
  drill_n=1
  while [ "$drill_n" -le "$drill_rounds" ]; do
    drill_i=$(printf '%03d' "$drill_n")
    for drill_who in "S $pilot_gln" "F $pilot_ftp_gln" "G 9520000000011"; do
      drill_p=${drill_who%% *}
      # The orders of the partners with servers of their own ask for a CONTRL.
      drill_asks=$([ "$drill_p" = G ] || echo '++++1')
      sed -e "s/9520000000011/${drill_who#* }/g" -e "s/IC000101/D$drill_t$drill_p$drill_i/g" \
        -e "s/PO-0100/PO-D$drill_t-$drill_p$drill_i/" -e "/^UNB+/s/'\$/$drill_asks'/" \
        examples/flows/orders-to-csv/fixtures/po-0100.edi >"$drill/make/order-d$drill_t-$drill_p$drill_i.edi"
      [ "$drill_p" = G ] || sed -e "s/9520000000011/${drill_who#* }/g" -e "s/DES-0001/DES-D$drill_t-$drill_p$drill_i/g" \
        examples/flows/csv-to-desadv/fixtures/des-0001.csv >"$drill/make/despatch-d$drill_t-$drill_p$drill_i.csv"
    done
    drill_n=$((drill_n + 1))
  done
  chmod -R a+rwX "$drill"
}

# One rename into the polled folder: never read half-written.
drill_drop() {
  if ! { cp "$drill/make/$1" "$work/$2/.$1.part" && chmod a+rw "$work/$2/.$1.part" && mv "$work/$2/.$1.part" "$work/$2/$1"; }; then
    echo "  $1 could not be put in $2"
    exit 1
  fi
}
# The partner's client uploads to the SFTP gateway, and tries again while it does not answer.
drill_upload() {
  drill_u=0
  until printf '%s\n' "put $drill/make/$1 in/$1" | partner_sftp >/dev/null 2>&1; do
    drill_u=$((drill_u + 1))
    [ "$drill_u" -lt 60 ] || { echo "  $1 could not be uploaded to the SFTP gateway"; exit 1; }
    sleep 3
  done
}
# drill_send: the rounds of the drill, in the background, a little less than one a second: the last
# of three kills, 10 s after the first, still finds traffic.
drill_send() {
  (
    drill_n=1
    while [ "$drill_n" -le "$drill_rounds" ]; do
      drill_i=$(printf '%03d' "$drill_n")
      drill_drop "order-d$drill_t-S$drill_i.edi" pilot/sftp/out
      drill_drop "order-d$drill_t-F$drill_i.edi" pilot/ftp/out
      drill_drop "despatch-d$drill_t-S$drill_i.csv" erp/pilot/despatch
      drill_drop "despatch-d$drill_t-F$drill_i.csv" erp/ftp/despatch
      drill_upload "order-d$drill_t-G$drill_i.edi"
      drill_n=$((drill_n + 1))
      sleep 0.7
    done
  ) &
  drill_sender=$!
}
# The middle of the traffic: a third of the way through what the partners were to receive.
drill_middle() {
  drill_m=0
  until [ "$(drill_arrived)" -ge "$((drill_rounds * 5 / 3))" ]; do
    drill_m=$((drill_m + 1))
    [ "$drill_m" -lt 300 ] || { drill_bad "the traffic did not start"; return 0; }
    sleep 0.2
  done
}
# What breaks must break traffic: fewer files arrived than the drill sends and is owed (three
# orders, two despatches and two CONTRL a round).
drill_live() {
  [ "$(drill_arrived)" -lt $((drill_rounds * 7)) ] || drill_bad "$1 after the traffic had ended: nothing was tried (raise E2E_DRILL_ROUNDS)"
}
drill_arrived() {
  find "$drill/pilot-sftp-in" "$drill/pilot-ftp-in" "$drill/erp-pilot-orders" "$drill/erp-ftp-orders" "$drill/erp-in" -type f | wc -l
}

# --- What breaks --------------------------------------------------------------------------------

# drill_down_for <service> <seconds>: killed, and checked down for that long, then started. (Docker
# does not restart a container killed by hand, whatever its restart policy.)
drill_down_for() {
  drill_victim=$(compose ps --quiet "$1" | head -n 1)
  drill_live "$1 was killed"
  docker kill --signal KILL "$drill_victim" >/dev/null
  sleep "$2"
  [ "$(docker inspect --format '{{.State.Running}}' "$drill_victim")" = false ] || drill_bad "$1 was not down for $2 s"
  docker start "$drill_victim" >/dev/null
}
drill_kill() {
  for drill_k in 1 2 3; do
    drill_down_for "$1" 2
    echo "  $1 killed and started again ($drill_k)"
    sleep 3
  done
}
drill_postgres() {
  drill_live "PostgreSQL was restarted"
  compose restart postgres >/dev/null 2>&1
  echo "  PostgreSQL restarted"
  sleep 5
  drill_down_for postgres 2
  echo "  PostgreSQL killed and started again"
}
drill_network() {
  drill_victim=$(compose ps --quiet partner-sftp)
  drill_live "the partner's server was cut off"
  docker network disconnect "${project}_egress" "$drill_victim"
  echo "  The server of the SFTP partner is off the network"
  # The other partner does not wait for it: all its files arrive meanwhile.
  drill_m=0
  until [ "$(find "$drill/pilot-ftp-in" -name '*.edi' | wc -l)" -ge $((drill_rounds * 2)) ]; do
    drill_m=$((drill_m + 1))
    [ "$drill_m" -lt 45 ] || { drill_bad "the FTP partner waited for the SFTP partner's server"; break; }
    sleep 1
  done
  [ "$drill_m" -ge 45 ] || { echo "  The FTP partner had its files after $drill_m s"; sleep $((45 - drill_m)); }
  docker network connect --alias partner-sftp "${project}_egress" "$drill_victim"
  echo "  It is back after 45 s"
}
# The whole stack down, as for an upgrade, the partners' servers with it; then up again.
drill_down() {
  drill_live "the stack was stopped"
  compose down >/dev/null 2>&1
  echo "  docker compose down"
  drill_up || drill_bad "the stack did not start again"
  echo "  docker compose up"
}
# Every service started, the partners' servers first: the network is a new one after a
# `docker compose down`, and its range, which the connectors allow, can have changed.
drill_up() {
  compose up --detach partner-sftp partner-ftp mail webhook-sink >/dev/null 2>&1 || return 1
  RANGE=$(docker network inspect "${project}_egress" --format '{{(index .IPAM.Config 0).Subnet}}') node -e "
    const { readFileSync, writeFileSync } = require('node:fs');
    const file = '$config/connectors/connectors.json';
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.egress.allow = [...config.egress.allow.filter((a) => !a.includes('/')), process.env.RANGE];
    writeFileSync(file, JSON.stringify(config, null, 2));
  " || return 1
  compose up --detach --wait postgres api worker translator connectors sftp-gateway mcp web proxy >/dev/null 2>&1
}

# --- The counts ---------------------------------------------------------------------------------

# drill_settled: every file of the drill is one message that ended, and nothing is under way. (Its
# duplicates, which only the backup drill makes, are counted there.)
drill_settled() {
  [ "$(query "SELECT count(*) FROM api.messages m WHERE m.file_name ~ '(order|despatch)-d$drill_t-' AND m.replay_of IS NULL
    AND m.duplicate_of IS NULL AND m.state IN ('delivered', 'acknowledged', 'failed', 'duplicate')" 2>/dev/null)" = $((drill_rounds * 5)) ] && pilot_idle
}
drill_dead() {
  query "SELECT (SELECT count(*) FROM pgmq.q_messages_dlq) + (SELECT count(*) FROM pgmq.q_worker_events_dlq) + (SELECT count(*) FROM pgmq.q_connectors_deliver_dlq)"
}
# drill_wait <seconds> <what> <command...>, without ending the run: the other drills go on.
drill_wait() {
  drill_w=$1 drill_what=$2
  shift 2
  until "$@"; do
    drill_w=$((drill_w - 1))
    [ "$drill_w" -gt 0 ] || { drill_bad "not in time: $drill_what"; return 0; }
    sleep 1
  done
}
# Both lists, sorted, the same: drill_same <what> <expected> <got>.
drill_same() {
  if ! cmp -s "$2" "$3"; then
    drill_bad "$1: $(comm -23 "$2" "$3" | wc -l) missing, $(comm -13 "$2" "$3" | wc -l) too many"
    diff "$2" "$3" | grep '^[<>]' | head -n 6 | sed 's/^/    /'
  fi
}
# The numbers of the drill, of the kind and partners given: drill_numbers PO S F G
drill_numbers() {
  drill_kind=$1
  shift
  for drill_p in "$@"; do
    drill_n=1
    while [ "$drill_n" -le "$drill_rounds" ]; do
      printf '%s-D%s-%s%03d\n' "$drill_kind" "$drill_t" "$drill_p" "$drill_n"
      drill_n=$((drill_n + 1))
    done
  done | sort
}
# The orders in the CSV files, and the despatches in the interchanges, that arrived in a folder.
drill_orders() {
  as_root sh -c "cat /w/drills/$drill_tag/$1/*.csv 2>/dev/null" | tr -d '\r' | awk -F';' '$1 ~ /H$/ { print $4 }' | sort
}
drill_despatches() {
  as_root sh -c "cat /w/drills/$drill_tag/$1/*.edi 2>/dev/null" | sed -n "s/^BGM+351+\([^+]*\)+.*/\1/p" | sort
}
# The partners' CONTRLs, for each DESADV they received, put on their servers.
drill_answers() {
  for drill_s in sftp ftp; do
    mkdir -p "$drill/answers-$drill_s"
    node e2e/edi.mjs contrls --from "$drill/pilot-$drill_s-in" --to "$drill/answers-$drill_s" --reference "A$drill_t"
    for f in "$drill/answers-$drill_s"/*.edi; do
      [ -e "$f" ] || continue
      chmod a+rw "$f"
      mkdir -p "$drill/answered-$drill_s"
      cp "$f" "$drill/answered-$drill_s/"
      mv "$f" "$work/pilot/$drill_s/out/${f##*/}"
    done
  done
}
# The despatches at the partners, taken from their folders: what they answer.
drill_received() {
  [ "$(grep -l '^BGM+351+' "$drill/pilot-sftp-in"/*.edi "$drill/pilot-ftp-in"/*.edi 2>/dev/null | wc -l)" -ge $((drill_rounds * 2)) ]
}
drill_acknowledged() {
  [ "$(query "SELECT count(*) FROM api.messages m WHERE m.file_name ~ 'despatch-d$drill_t-' AND m.state = 'acknowledged'")" = $((drill_rounds * 2)) ]
}

# After a kill of the connectors only: a file delivered just before, whose delivery was not recorded
# yet, goes out again, and a receiver that took the first has it twice (#867). It must be the same
# bytes under the same name; such copies are named, and counted once.
drill_sent_again() {
  drill_again=0
  for drill_d in pilot-sftp-in pilot-ftp-in erp-pilot-orders erp-ftp-orders erp-in; do
    for drill_f in $(find "$drill/$drill_d" -type f | sed 's|.*/[0-9]*-||' | sort | uniq -d); do
      drill_kept=""
      for f in "$drill/$drill_d"/*-"$drill_f"; do
        if [ -z "$drill_kept" ]; then
          drill_kept=$f
        elif as_root cmp -s "/w/${drill_kept#"$work"/}" "/w/${f#"$work"/}"; then
          drill_again=$((drill_again + 1))
          rm -f "$f"
        else
          drill_bad "$drill_f was sent twice with other bytes"
        fi
      done
    done
  done
  # At most what was under way at the three kills: two deliveries at a time (e2e/connectors.json).
  [ "$drill_again" -le 6 ] || drill_bad "$drill_again files were sent twice: more than the kills can explain"
  [ "$drill_again" = 0 ] || echo "  Sent a second time, the same bytes under the same name: $drill_again files (the connectors died before they recorded it)"
  [ "$drill_again" = 0 ] || drill_but=", but for $drill_again sent a second time"
}
# drill_counts: after any drill but the two that count otherwise.
drill_counts() {
  drill_same "orders of the SFTP partner at the ERP" "$drill/expect-PO-S" "$drill/got-PO-S"
  drill_same "orders of the FTP partner at the ERP" "$drill/expect-PO-F" "$drill/got-PO-F"
  drill_same "orders of the SFTP gateway at the ERP" "$drill/expect-PO-G" "$drill/got-PO-G"
  drill_same "despatches at the SFTP partner" "$drill/expect-DES-S" "$drill/got-DES-S"
  drill_same "despatches at the FTP partner" "$drill/expect-DES-F" "$drill/got-DES-F"
}
# What arrived, listed: drill_gather.
drill_gather() {
  drill_numbers PO S >"$drill/expect-PO-S"
  drill_numbers PO F >"$drill/expect-PO-F"
  drill_numbers PO G >"$drill/expect-PO-G"
  drill_numbers DES S >"$drill/expect-DES-S"
  drill_numbers DES F >"$drill/expect-DES-F"
  drill_orders erp-pilot-orders >"$drill/got-PO-S"
  drill_orders erp-ftp-orders >"$drill/got-PO-F"
  drill_orders erp-in >"$drill/got-PO-G"
  drill_despatches pilot-sftp-in >"$drill/got-DES-S"
  drill_despatches pilot-ftp-in >"$drill/got-DES-F"
}
# The files that arrived, but for the CONTRL, are those the api recorded as delivered, byte for byte:
# one cut short or damaged on its way has another SHA-256. drill_bytes some: after a restore, some
# of them only.
drill_bytes() {
  query "SELECT encode(f.sha256, 'hex') || ' ' || f.file_name FROM api.output_files f
    JOIN api.outputs o ON o.id = f.output_id JOIN api.messages m ON m.id = o.message_id
    WHERE f.delivered_at IS NOT NULL AND m.file_name ~ '(order|despatch)-d$drill_t-'" | sort >"$drill/bytes-recorded"
  as_root sh -c "cd /w/drills/$drill_tag && find pilot-sftp-in pilot-ftp-in erp-pilot-orders erp-ftp-orders erp-in -type f ! -name '*.contrl.edi' -exec sha256sum {} +" |
    sed 's| .*/[0-9]*-| |' | sort >"$drill/bytes-arrived"
  if [ "${1:-all}" = all ]; then
    drill_same "files delivered, byte for byte" "$drill/bytes-recorded" "$drill/bytes-arrived"
  else
    [ -z "$(comm -13 "$drill/bytes-recorded" "$drill/bytes-arrived")" ] ||
      drill_bad "files that are not those recorded: $(comm -13 "$drill/bytes-recorded" "$drill/bytes-arrived" | wc -l)"
  fi
}
drill_transitions() {
  drill_twice=$(query "SELECT count(*) FROM (SELECT t.message_id FROM api.transitions t JOIN api.messages m ON m.id = t.message_id
    WHERE m.file_name ~ '(order|despatch)-d$drill_t-' GROUP BY t.message_id, t.to_state HAVING count(*) > 1) d")
  [ "$drill_twice" = 0 ] || drill_bad "$drill_twice messages entered a state twice"
}
# The checks a drill ends with (the backup has its own): messages, CONTRL, references, queues.
drill_checks() {
  drill_same "messages recorded for the files sent" "$drill/sent" "$drill/recorded"
  drill_left=$(query "SELECT m.state || coalesce(' ' || (m.error ->> 'code'), '') || ': ' || count(*) FROM api.messages m
    WHERE m.file_name ~ '(order|despatch)-d$drill_t-' AND m.replay_of IS NULL
      AND NOT EXISTS (SELECT 1 FROM api.messages r WHERE r.replay_of = m.id)
      AND m.state <> CASE WHEN m.file_name ~ 'despatch-d' THEN 'acknowledged' ELSE 'delivered' END GROUP BY m.state, m.error ->> 'code'")
  [ -z "$drill_left" ] || drill_bad "messages not in their final state: $drill_left"
  drill_transitions
  drill_bytes
  # The CONTRL of each order that asked for one, once, accepting it; the references of everything
  # a partner was sent, each one after the one before.
  for drill_who in "sftp S $pilot_partner" "ftp F $pilot_ftp_partner"; do
    # shellcheck disable=SC2086 # three words
    set -- $drill_who
    as_root sh -c "cat /w/drills/$drill_tag/pilot-$1-in/*.edi 2>/dev/null" >"$drill/all-$1"
    sed -n "s/^UCI+\([^+]*\)+[^+]*+[^+]*+\([0-9]*\).*/\1 \2/p" "$drill/all-$1" | sort >"$drill/got-contrl-$1"
    drill_numbers PO "$2" | sed 's/^PO-\(D[0-9]*\)-\(.*\)$/\1\2 7/' | sort >"$drill/expect-contrl-$1"
    drill_same "CONTRL to the $1 partner" "$drill/expect-contrl-$1" "$drill/got-contrl-$1"
    sed -n "s/^UNB+[^+]*+[^+]*+[^+]*+[^+]*+\([^+']*\).*/\1/p" "$drill/all-$1" | sort >"$drill/references-$1"
    drill_next=$(query "SELECT next_value FROM api.reference_counters WHERE environment_id = 1 AND partner_id = $3 AND kind = 'interchange'")
    seq "$(cat "$drill/first-$1")" $((drill_next - 1)) | sort >"$drill/expect-references-$1"
    drill_same "control references to the $1 partner" "$drill/expect-references-$1" "$drill/references-$1"
  done
  pilot_idle || drill_bad "jobs left in the queues"
}
drill_dead_same() {
  [ "$(drill_dead)" = "$drill_dead_before" ] || drill_bad "$(($(drill_dead) - drill_dead_before)) dead letters"
}

# drill_start <name>: the files made, the counts before, the partners and the ERP at work.
drill_start() {
  drill_name=$1 drill_ok=1 drill_but=""
  drill_make
  echo
  echo "Drill $drill_t, $drill_name: $((drill_rounds * 5)) files..."
  drill_began=$(date +%s)
  drill_dead_before=$(drill_dead)
  for drill_who in "sftp $pilot_partner" "ftp $pilot_ftp_partner"; do
    query "SELECT coalesce(max(next_value), 1) FROM api.reference_counters WHERE environment_id = 1 AND partner_id = ${drill_who#* } AND kind = 'interchange'" >"$drill/first-${drill_who%% *}"
  done
  (cd "$drill/make" && ls) | sort >"$drill/sent"
  drill_takers
}
# drill_settle <seconds>: waits for the end of every message, then has the partners answer.
drill_settle() {
  wait "$drill_sender" || drill_bad "the partners stopped sending before the end"
  drill_mended=$(date +%s)
  drill_wait "$1" "every message in a final state" drill_settled
  drill_took=$(($(date +%s) - drill_mended))
  drill_wait 30 "every despatch at its partner" drill_received
  drill_answers
  drill_wait 90 "every despatch acknowledged" drill_acknowledged
  drill_wait 30 "the queues empty" pilot_idle
  drill_takers_stop
  drill_gather
  query "SELECT regexp_replace(m.file_name, '^.*/', '') FROM api.messages m
    WHERE m.file_name ~ '(order|despatch)-d$drill_t-' AND m.replay_of IS NULL" | sort >"$drill/recorded"
}
drill_end() {
  if [ "$drill_ok" = 1 ]; then
    echo "OK: drill $drill_name: $((drill_rounds * 5)) files in, $((drill_rounds * 5)) messages, $((drill_rounds * 5)) deliveries and $((drill_rounds * 2)) CONTRL out, each once${drill_but:-}; settled ${drill_took} s after the last file, $(($(date +%s) - drill_began)) s in all."
  else
    drill_failed="$drill_failed $drill_name"
    [ ! -s "$drill/takers.log" ] || { echo "    The partners and the ERP could not take files:"; head -n 3 "$drill/takers.log" | sed 's/^/    /'; }
    query "SELECT m.file_name, m.state, m.error ->> 'code', left(m.error ->> 'message', 160) FROM api.messages m
      WHERE m.file_name ~ '(order|despatch)-d$drill_t-' AND m.state NOT IN ('delivered', 'acknowledged') LIMIT 8" | sed 's/^/    /'
  fi
}

# --- The drills ---------------------------------------------------------------------------------

drill_service() {
  drill_start "$1"
  drill_send
  drill_middle
  case "$1" in
    postgres) drill_postgres ;;
    network) drill_network ;;
    down) drill_down ;;
    *) drill_kill "$1" ;;
  esac
  drill_settle 240
  if [ "$1" = connectors ]; then
    drill_sent_again
    drill_gather
  fi
  drill_counts
  drill_checks
  drill_dead_same
  if [ "$1" = mcp ]; then
    # An assistant's call through the proxy, once the server is back.
    drill_wait 30 "the MCP server answers" drill_mcp
  fi
  drill_end
}
drill_mcp() {
  printf 'Authorization: Bearer %s\n' "$pilot_operator" | curl --silent --fail --header @- --header 'content-type: application/json' \
    --header 'accept: application/json, text/event-stream' \
    --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_partners","arguments":{"environment":"test"}}}' \
    "http://127.0.0.1:$LIBREDI_PORT/mcp/" | grep -q 'Sample Pilot Retail'
}

# The archive on a volume of its own, 64 MiB in memory, filled to the last byte for 100 s: the files
# wait where they are. Whatever gave up meanwhile is then replayed by an operator, and nothing is
# lost nor sent twice.
drill_small() {
  docker compose -p "$project" -f compose.yaml -f e2e/compose.e2e.yaml -f e2e/compose.small-archive.yaml \
    --project-directory "$repo" "$@"
}
drill_archive() {
  drill_small up --detach --wait --no-deps api worker translator connectors >/dev/null 2>&1
  # Holds the volume, which is gone with its last container, and fills it.
  drill_holder=$(docker run --detach --rm --user 0:0 --volume "${project}_small-archive:/a" \
    --volume "$work/archive:/archive" "$node_image" sleep 3600)
  drill_start archive
  drill_send
  drill_middle
  docker exec "$drill_holder" sh -c 'dd if=/dev/zero of=/a/ballast bs=64k 2>/dev/null; df -k /a | tail -n 1' >"$drill/full" || true
  [ "$(awk '{ print $4 }' "$drill/full")" = 0 ] || drill_bad "the archive was not filled: $(cat "$drill/full")"
  echo "  The archive is full: $(awk '{ print $3 " KiB of " $2 }' "$drill/full")"
  sleep 20 # what was under way ends
  drill_then=$(drill_arrived)
  sleep 80
  # Nothing is taken in without a place to keep it: the files wait, and none is delivered.
  drill_live "the archive was full"
  [ "$(drill_arrived)" = "$drill_then" ] || echo "  $(($(drill_arrived) - drill_then)) files were still delivered while it was full"
  docker exec "$drill_holder" rm /a/ballast
  echo "  It has room again after 100 s, with $(drill_arrived) of the $((drill_rounds * 7)) files arrived"
  drill_wait 300 "every message in a final state" drill_settled
  # The operator replays what gave up, all at once, as the console's list does.
  drill_gave_up=$(query "SELECT coalesce(json_agg(m.id), '[]') FROM api.messages m
    WHERE m.file_name ~ '(order|despatch)-d$drill_t-' AND m.state = 'failed' AND m.error ->> 'code' = 'PROCESSING_STOPPED'")
  drill_replays=$(printf '%s' "$drill_gave_up" | node -e "process.stdin.on('data', (d) => console.log(JSON.parse(d).length))")
  if [ "$drill_replays" -gt 0 ]; then
    printf 'Authorization: Bearer %s\n' "$pilot_operator" | curl --silent --show-error --fail-with-body --header @- \
      --header 'content-type: application/json' --header "Idempotency-Key: drill-$drill_t" \
      --data "{\"messageIds\":$drill_gave_up,\"reason\":\"The archive was full\"}" \
      "$pilot_console/environments/test/messages/replays" >/dev/null
  fi
  echo "  $drill_replays messages had given up and were replayed"
  drill_settle 240
  drill_counts
  drill_checks
  # A message that gave up leaves a dead letter; nothing else may.
  [ "$(($(drill_dead) - drill_dead_before))" = "$drill_replays" ] ||
    drill_bad "$(($(drill_dead) - drill_dead_before)) dead letters for $drill_replays messages that gave up"
  # Back to the archive of the run, with what was written meanwhile.
  # (tar merges the folders; cp -n of busybox would skip those that are there.)
  docker exec "$drill_holder" sh -c 'cd /a && tar cf - objects | tar xf - -C /archive' ||
    drill_bad "the small archive was not copied back"
  compose up --detach --wait --no-deps api worker translator connectors >/dev/null 2>&1
  docker rm --force "$drill_holder" >/dev/null
  drill_holder=""
  docker volume rm "${project}_small-archive" >/dev/null
  drill_end
}

# The keys of the run's backups, made before, so that the backup itself starts at once.
drill_backup_keys() {
  rm -rf "$work/drills/keys" "$work/drills/backup"
  mkdir -p "$work/drills/keys"
  drill_postgres_image=$(compose config --images postgres)
  drill_keygen() {
    docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$work/drills/keys:/keys" \
      --entrypoint age-keygen "$drill_postgres_image" "$@"
  }
  drill_keygen -o /keys/identity.txt 2>/dev/null
  drill_keygen -y /keys/identity.txt >"$work/drills/keys/recipients.txt"
  ssh-keygen -q -t ed25519 -N '' -C libredi-backup -f "$work/drills/keys/sign"
}
# drill_backup_now: a backup of the running stack, encrypted and signed.
drill_backup_now() {
  COMPOSE_PROJECT_NAME="$project" scripts/backup.sh --recipients "$work/drills/keys/recipients.txt" \
    --sign-key "$work/drills/keys/sign" --out "$work/drills/backup" --archive "$work/archive" >/dev/null
}
# drill_lose_and_restore: every volume of Libredi's lost (those of the partners' servers are not on
# the machine) and the archive; then the backup restored, with the numbering moved past what may
# have been sent (docs/disaster-recovery.md). Nothing is started but the database.
drill_lose_and_restore() {
  compose down >/dev/null 2>&1
  for drill_v in postgres-data sftpgo-data sftpgo-keys; do docker volume rm "${project}_$drill_v" >/dev/null; done
  as_root rm -rf /w/archive/objects
  compose up --detach --wait postgres sftp-gateway >/dev/null 2>&1
  compose stop sftp-gateway >/dev/null 2>&1
  COMPOSE_PROJECT_NAME="$project" scripts/restore.sh "$work/drills/backup" --signer "$work/drills/keys/sign.pub" \
    --identity "$work/drills/keys/identity.txt" --archive "$work/archive" --no-config --advance-numbering 1000 --yes >/dev/null
}
# drill_second_day: the files of the drill once more, under the same numbers; only where they arrive
# is new. Sets drill_first to the folder of the first time.
drill_second_day() {
  drill_first=$drill
  drill_tag=$((drill_tag + 1))
  drill="$work/drills/$drill_tag"
  mkdir -p "$drill/pilot-sftp-in" "$drill/pilot-ftp-in" "$drill/erp-pilot-orders" "$drill/erp-ftp-orders" "$drill/erp-in"
  cp -r "$drill_first/make" "$drill/make"
  cp "$drill_first/sent" "$drill/sent"
  chmod -R a+rwX "$drill"
  for drill_who in "sftp $pilot_partner" "ftp $pilot_ftp_partner"; do
    query "SELECT next_value FROM api.reference_counters WHERE environment_id = 1 AND partner_id = ${drill_who#* } AND kind = 'interchange'" >"$drill/first-${drill_who%% *}"
  done
  drill_dead_before=$(drill_dead)
}

# Last night's backup, then a day's traffic, then the loss of every volume; the partners and the
# ERP send again what they sent after the backup. What came before is not sent again; what came
# after is, once more, under a new message and a new control reference.
drill_restore() {
  # A partner that was sent nothing before the backup has no counter in it for the restore to move
  # (scripts/restore.sh names them): when nothing ran before this drill, a short day does first.
  if [ "$(query "SELECT count(*) FROM api.reference_counters WHERE environment_id = 1 AND partner_id IN ($pilot_partner, $pilot_ftp_partner) AND kind = 'interchange'")" != 2 ]; then
    drill_usual=$drill_rounds
    drill_rounds=3
    drill_start "restore, the day before"
    drill_send
    drill_settle 240
    drill_counts
    drill_checks
    drill_dead_same
    drill_end
    drill_rounds=$drill_usual
  fi
  drill_backup_keys
  drill_backup_now
  echo "  Last night's backup is taken"
  drill_start restore
  drill_send
  drill_settle 240
  drill_counts
  drill_checks
  drill_dead_same
  echo "  The day's traffic arrived; the machine is lost"
  drill_lose_and_restore
  [ "$(query "SELECT count(*) FROM api.messages m WHERE m.file_name ~ '(order|despatch)-d$drill_t-'")" = 0 ] ||
    drill_bad "the backup holds messages that came after it"
  drill_second_day
  drill_up || drill_bad "the restored stack did not start"
  echo "  The backup is restored; the partners and the ERP send the day's files again"
  drill_takers
  drill_send
  drill_settle 240
  drill_counts
  drill_checks
  for drill_s in sftp ftp; do
    drill_reused=$(comm -12 "$drill_first/references-$drill_s" "$drill/references-$drill_s" | wc -l)
    [ "$drill_reused" = 0 ] || drill_bad "$drill_reused control references used again after the restore"
  done
  drill_dead_same
  echo "  Received a second time, as docs/disaster-recovery.md says: the $((drill_rounds * 5)) files of the day, each once more; no control reference used again"
  drill_end
}

# The backup in the middle of the traffic, as a nightly one is. Each file is in it or not: recorded
# and delivered, recorded and still on its way, or not there yet. After the loss and the restore the
# partners and the ERP send everything again, their CONTRL too: every file must be one message in
# its final state; what the backup holds as delivered must not go out again; what was on its way
# may arrive a second time, once, and under the number it had only with the same bytes.
drill_backup() {
  drill_backup_keys
  # More traffic, for the backup to come in the middle of it: a dump takes some seconds.
  drill_usual=$drill_rounds
  drill_rounds=$((drill_rounds + 20))
  drill_start backup
  drill_send
  drill_middle
  drill_live "the backup was taken"
  drill_backup_now
  echo "  The backup was taken with $(drill_arrived) of the $((drill_rounds * 7)) files arrived"
  drill_settle 240
  drill_counts
  drill_checks
  drill_dead_same
  COMPOSE_PROJECT_NAME="$project" scripts/verify-backup.sh "$work/drills/backup" --signer "$work/drills/keys/sign.pub" \
    --identity "$work/drills/keys/identity.txt" >"$drill/verify" 2>&1 || { drill_bad "the backup does not verify"; tail -n 5 "$drill/verify"; }
  echo "  The traffic arrived; the machine is lost"
  drill_lose_and_restore
  query "SELECT DISTINCT regexp_replace(m.file_name, '^.*/(order|despatch)-d([0-9]+)-([SFG][0-9]+)[.].*\$', '\\1 D\\2-\\3') FROM api.messages m
    WHERE m.file_name ~ '(order|despatch)-d$drill_t-' AND (m.state IN ('delivered', 'acknowledged') OR
      EXISTS (SELECT 1 FROM pgmq.q_worker_events q WHERE q.message ->> 'messageId' = m.id::text))" |
    sed 's/^order /PO-/; s/^despatch /DES-/' | sort >"$work/drills/held-delivered"
  # The orders of the partners that ask for a CONTRL, among the files the backup holds.
  query "SELECT regexp_replace(m.file_name, '^.*/order-d([0-9]+)-([SF][0-9]+)[.].*\$', 'D\\1\\2') FROM api.messages m
    WHERE m.file_name ~ 'order-d$drill_t-[SF]'" | sort >"$work/drills/held-orders"
  # (Delivered too: what only the worker has yet to read of the connectors' results.)
  echo "  In the backup: $(query "SELECT string_agg(state || ' ' || n, ', ' ORDER BY state) FROM (SELECT m.state, count(*) AS n FROM api.messages m WHERE m.file_name ~ '(order|despatch)-d$drill_t-' GROUP BY m.state) s"); jobs waiting: $(query "SELECT 'messages ' || (SELECT count(*) FROM pgmq.q_messages) || ', deliveries ' || (SELECT count(*) FROM pgmq.q_connectors_deliver) || ', results ' || (SELECT count(*) FROM pgmq.q_worker_events)")"
  drill_held=$(query "SELECT count(*) FROM api.messages m WHERE m.file_name ~ '(order|despatch)-d$drill_t-'")
  echo "  The backup held $drill_held of the $((drill_rounds * 5)) messages, $(wc -l <"$work/drills/held-delivered") of them delivered"
  [ "$drill_held" -gt 0 ] && [ "$drill_held" -lt $((drill_rounds * 5)) ] || drill_bad "the backup was not taken in the middle of the traffic"
  drill_second_day
  drill_takers
  drill_up || drill_bad "the restored stack did not start"
  # The partners' CONTRL of the first time too: some answer interchanges the backup knows.
  for drill_s in sftp ftp; do
    for f in "$drill_first/answered-$drill_s"/*.edi; do
      cp "$f" "$work/pilot/$drill_s/out/.${f##*/}.part" && chmod a+rw "$work/pilot/$drill_s/out/.${f##*/}.part" &&
        mv "$work/pilot/$drill_s/out/.${f##*/}.part" "$work/pilot/$drill_s/out/again-${f##*/}"
    done
  done
  drill_send
  wait "$drill_sender" || drill_bad "the partners stopped sending before the end"
  drill_mended=$(date +%s)
  drill_wait 240 "every message in a final state" drill_settled
  drill_took=$(($(date +%s) - drill_mended))
  sleep 2
  drill_answers
  drill_wait 120 "every despatch acknowledged" drill_acknowledged
  drill_wait 60 "the queues empty" pilot_idle
  drill_takers_stop
  drill_gather
  query "SELECT regexp_replace(m.file_name, '^.*/', '') FROM api.messages m
    WHERE m.file_name ~ '(order|despatch)-d$drill_t-' AND m.replay_of IS NULL AND m.duplicate_of IS NULL" | sort >"$drill/recorded"
  drill_same "messages recorded for the files sent" "$drill/sent" "$drill/recorded"
  # What the backup held and was sent again is a duplicate, and nothing else is.
  drill_copies=$(query "SELECT count(*) FROM api.messages m WHERE m.file_name ~ '(order|despatch)-d$drill_t-' AND m.duplicate_of IS NOT NULL")
  [ "$drill_copies" = "$drill_held" ] || drill_bad "$drill_copies duplicates for the $drill_held files the backup held"
  cat "$drill"/got-PO-? "$drill"/got-DES-? | sort >"$drill/got-all"
  [ -z "$(uniq -d "$drill/got-all")" ] || drill_bad "arrived twice after the restore: $(uniq -d "$drill/got-all" | head -n 5 | tr '\n' ' ')"
  drill_again=$(comm -12 "$drill/got-all" "$work/drills/held-delivered" | wc -l)
  [ "$drill_again" = 0 ] || drill_bad "$drill_again files the backup held as delivered were sent again"
  # What the backup did not hold as delivered arrives after the restore.
  cat "$drill"/expect-PO-? "$drill"/expect-DES-? | sort | comm -23 - "$work/drills/held-delivered" >"$drill/due"
  drill_same "files due after the restore" "$drill/due" "$drill/got-all"
  # A CONTRL for each order the backup did not hold, and never two for one: one it held may have
  # had its own on the way.
  as_root sh -c "cat /w/drills/$drill_tag/pilot-sftp-in/*.edi /w/drills/$drill_tag/pilot-ftp-in/*.edi 2>/dev/null" |
    sed -n "s/^UCI+\([^+]*\)+[^+]*+[^+]*+7.*/\1/p" | sort >"$drill/got-contrl"
  drill_numbers PO S F | sed 's/^PO-\(D[0-9]*\)-/\1/' | sort | comm -23 - "$work/drills/held-orders" >"$drill/due-contrl"
  [ -z "$(uniq -d "$drill/got-contrl")" ] || drill_bad "two CONTRL after the restore for $(uniq -d "$drill/got-contrl" | head -n 3 | tr '\n' ' ')"
  [ -z "$(comm -23 "$drill/due-contrl" "$drill/got-contrl")" ] ||
    drill_bad "no CONTRL after the restore for $(comm -23 "$drill/due-contrl" "$drill/got-contrl" | head -n 3 | tr '\n' ' ')"
  drill_transitions
  drill_bytes some
  # A number used both times names the same interchange, byte for byte.
  drill_reused=0
  for drill_s in sftp ftp; do
    for f in "$drill/pilot-$drill_s-in"/*.edi; do
      [ -e "$f" ] || continue
      drill_name_=${f##*/}
      drill_name_=${drill_name_#*-}
      for g in "$drill_first/pilot-$drill_s-in"/*-"$drill_name_"; do
        [ -e "$g" ] || continue
        drill_reused=$((drill_reused + 1))
        cmp -s "$f" "$g" || drill_bad "$drill_name_ names two interchanges"
      done
    done
  done
  drill_left=$(query "SELECT m.state || coalesce(' ' || (m.error ->> 'code'), '') || ': ' || count(*) FROM api.messages m
    WHERE m.file_name ~ '(order|despatch)-d$drill_t-' AND m.replay_of IS NULL AND m.duplicate_of IS NULL
      AND m.state <> CASE WHEN m.file_name ~ 'despatch-d' THEN 'acknowledged' ELSE 'delivered' END GROUP BY m.state, m.error ->> 'code'")
  [ -z "$drill_left" ] || drill_bad "messages not in their final state: $drill_left"
  drill_dead_same
  echo "  After the restore: $(wc -l <"$drill/got-all") files arrived, each once; $drill_reused were on their way at the backup and came again with the same bytes"
  drill_end
  drill_rounds=$drill_usual
}

# --- The run ------------------------------------------------------------------------------------

echo
echo "Failure drills (e2e/drills.sh): $E2E_DRILLS"
# What the scenarios before left in the folders is not the drills'.
mkdir -p "$work/drills/before"
for drill_where in pilot/sftp/in pilot/ftp/in erp/pilot/orders erp/ftp/orders erp/in; do
  find "$work/$drill_where" -maxdepth 1 -type f -exec mv {} "$work/drills/before/" \;
done
case "$E2E_DRILLS" in
  all) drill_list="api worker translator connectors mcp postgres network archive down restore backup" ;;
  *) drill_list=$E2E_DRILLS ;;
esac
for drill_one in $drill_list; do
  case "$drill_one" in
    api | worker | translator | connectors | mcp | postgres | network | down) drill_service "$drill_one" ;;
    archive) drill_archive ;;
    restore) drill_restore ;;
    backup) drill_backup ;;
    *) echo "No drill named $drill_one" >&2; exit 2 ;;
  esac
done

# Every object of the archive the database names, there and whole, after all of it.
query "SELECT encode(sha256, 'hex') FROM api.archive_objects ORDER BY 1" >"$work/drills/named"
as_root sh -c 'cd /w/archive/objects && find . -type f -exec sha256sum {} +' |
  awk '{ name = $2; sub(/.*\//, "", name); if ($1 == name) print name }' | sort >"$work/drills/whole"
drill_absent=$(comm -23 "$work/drills/named" "$work/drills/whole" | wc -l)
if [ "$drill_absent" = 0 ]; then
  echo "  The archive holds the $(wc -l <"$work/drills/named") objects the database names, whole."
else
  echo "  NOT AS EXPECTED: $drill_absent objects the database names are missing from the archive, or broken"
  drill_failed="$drill_failed archive-objects"
fi
[ -z "$drill_failed" ] || { echo "Failure drills not as expected:$drill_failed" >&2; exit 1; }
echo "OK: failure drills: $drill_list."
