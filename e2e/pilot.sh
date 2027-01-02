# shellcheck shell=sh
# shellcheck disable=SC2154 # work, config, api and the rest come from scripts/e2e-compose.sh
# Sourced by scripts/e2e-compose.sh, which calls its functions in turn: the first production setup
# of v1.0, scenario by scenario, with fictitious data only. Two partners have servers of their own
# (e2e/compose.e2e.yaml): Sample Pilot Retail an SFTP server (OpenSSH, Libredi's key, its host key
# pinned), Sample FTP Retail an FTP server over TLS (SFTPGo, its certificate checked). Everything
# is configured as an operator does it, through the api and the connectors' file, never by SQL:
#
#   1. for each partner, an order polled from its server, its CSV in the ERP's folder and the
#      CONTRL it asked for on its server; then a despatch of the ERP pushed to its server, and the
#      partner's CONTRL that acknowledges it;
#   2. the partner refuses a despatch: what the operator reads; its replay, as the console sends it
#      (through the proxy, an operator's token), goes out under a new number, once per action;
#   3. an order with an error: a negative CONTRL, nothing for the ERP, the error with its position
#      for the operator; the partner corrects it under the same number;
#   4. an interchange received again, the same bytes or not: nothing twice for the ERP;
#   5. a file of exactly the size limit goes through; one byte more stays on the partner's server
#      and is reported, and the SFTP gateway refuses its upload;
#   6. a partner at its daily limit: its next file waits on its server, the other partner goes on,
#      and the file is taken once the limit is raised;
#   7. the flows promoted to production: each environment its own endpoints and numbers.
#
# It ends with the accounts: every file the partners and the ERP sent is one message in the state
# expected, and what their folders received is what the api recorded as delivered, file for file.
#
# Uses the script's compose, query, libredi, random, free_port, as_root, partner_sftp, and the
# call, post and field of e2e/promotion.sh.

pilot_gln=9520000000059
pilot_ftp_gln=9520000000066
# The size limit of a partner's file: the default of LIBREDI_PARTNER_MAX_FILE_BYTES and of the
# connectors' maxFileBytes, 50 MiB.
pilot_limit=52428800

pilot_fail() {
  echo "$*" >&2
  query "SELECT coalesce(e.name, '-'), m.file_name, m.direction, m.state, m.error ->> 'code', left(m.error ->> 'message', 200)
    FROM api.messages m LEFT JOIN api.endpoints e ON e.id = m.endpoint_id ORDER BY m.received_at DESC LIMIT 15" >&2
  exit 1
}
# pilot_until <seconds> <what> <command...>: waits for the command to succeed.
pilot_until() {
  pilot_tries=$1
  pilot_what=$2
  shift 2
  until "$@"; do
    pilot_tries=$((pilot_tries - 1))
    [ "$pilot_tries" -gt 0 ] || pilot_fail "Not in time: $pilot_what"
    sleep 1
  done
}

# Before the stack: the keys, the certificate and the folders of the two partners' servers.
pilot_prepare() {
  export COMPOSE_PROFILES="$COMPOSE_PROFILES,pilot"
  mkdir -p "$work/pilot/sftp/out" "$work/pilot/sftp/in" "$work/pilot/sftp/out-production" \
    "$work/pilot/sftp/in-production" "$work/pilot/ftp/out" "$work/pilot/ftp/in" \
    "$work/pilot/ftp-server" "$work/erp/pilot/orders" "$work/erp/pilot/orders-production" \
    "$work/erp/pilot/despatch" "$work/erp/pilot/despatch-production" "$work/erp/ftp/orders" \
    "$work/erp/ftp/despatch"
  # Libredi's key for the SFTP server: the partner has its public half.
  ssh-keygen -q -t ed25519 -N '' -C libredi -f "$work/pilot/libredi"
  mv "$work/pilot/libredi" "$config/secrets/pilot-sftp-key"
  # The FTP server's certificate, for its host name and one day, trusted through caFile.
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=partner-ftp \
    -addext subjectAltName=DNS:partner-ftp -addext basicConstraints=critical,CA:TRUE \
    -addext keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign \
    -addext extendedKeyUsage=serverAuth \
    -keyout "$work/pilot/ftp-server/key.pem" -out "$work/pilot/ftp-server/cert.pem" 2>/dev/null
  cp "$work/pilot/ftp-server/cert.pem" "$config/secrets/pilot-ftp-ca.pem"
  printf '%s' "$(random)" >"$config/secrets/pilot-ftp-password"
  cp "$config/secrets/pilot-ftp-password" "$work/pilot/ftp-server/password"
}

# Before the connectors start: the partners' servers, and their endpoints in the connectors' file
# with the host key the SFTP server was given when it started.
pilot_servers() {
  compose pull --quiet partner-sftp partner-ftp
  compose up --detach partner-sftp partner-ftp
  pilot_tries=0
  until pilot_host_key=$(compose exec -T partner-sftp ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null); do
    pilot_tries=$((pilot_tries + 1))
    [ "$pilot_tries" -lt 60 ] || { echo "The partner's SFTP server did not start" >&2; exit 1; }
    sleep 1
  done
  # The network of the partners' servers, allowed as a range: an FTP server allowed by its name
  # answers with an address for its data connections, which the guard refuses (#676).
  pilot_range=$(docker network inspect "${project}_egress" --format '{{(index .IPAM.Config 0).Subnet}}')
  # The run's folder is writable by any user (scripts/e2e-compose.sh): not its keys.
  chmod -R go-w "$config/secrets" "$work/pilot/ftp-server" "$work/pilot/libredi.pub"
  HOST_KEY="$pilot_host_key" RANGE="$pilot_range" node -e "
    const { readFileSync, writeFileSync } = require('node:fs');
    const file = '$config/connectors/connectors.json';
    const config = JSON.parse(readFileSync(file, 'utf8'));
    const pilot = JSON.parse(readFileSync('e2e/connectors.pilot.json', 'utf8'));
    for (const endpoint of pilot.endpoints)
      if (endpoint.sftp) endpoint.sftp.hostKeyFingerprint = process.env.HOST_KEY.trim();
    config.endpoints.push(...pilot.endpoints);
    config.egress = { allow: [...(config.egress?.allow ?? []), ...pilot.egress.allow, process.env.RANGE] };
    writeFileSync(file, JSON.stringify(config, null, 2));
  "
}

# --- What the scenarios share ---------------------------------------------------------------

# pilot_put <folder of the run> <name> <file>: a file put whole into a folder, under a name the
# connectors do not take until it is there.
pilot_put() {
  cp "$3" "$work/$1/.$2.part"
  chmod a+rw "$work/$1/.$2.part"
  mv "$work/$1/.$2.part" "$work/$1/$2"
  echo "$2" >>"$work/pilot/sent"
}
# pilot_message <file name> [environment id]: the newest message recorded for a file, its id.
pilot_message() {
  query "SELECT id FROM api.messages WHERE (file_name = '$1' OR file_name LIKE '%/$1') AND environment_id = ${2:-1}
    ORDER BY received_at DESC, id DESC LIMIT 1"
}
pilot_recorded() { [ -n "$(pilot_message "$@")" ]; }
# pilot_not_recorded <file name>: counted, so that a query that fails is not taken for none.
pilot_not_recorded() {
  [ "$(query "SELECT count(*) FROM api.messages WHERE file_name = '$1' OR file_name LIKE '%/$1'")" = 0 ] ||
    pilot_fail "$1 was recorded, or the database did not answer"
}
pilot_state() { query "SELECT state FROM api.messages WHERE id = '$1'"; }
pilot_is() { [ "$(pilot_state "$1")" = "$2" ]; }
# pilot_reached <message id> <state>: fails at once when the message failed instead.
pilot_reached() {
  pilot_now=$(pilot_state "$1")
  [ "$pilot_now" != "$2" ] || return 0
  [ "$pilot_now" != failed ] || pilot_fail "Message $1 is failed, not $2"
  return 1
}
# pilot_sent <message id>: the control reference of the interchange a message became.
pilot_sent() { query "SELECT control_reference FROM api.interchanges WHERE message_id = '$1' AND direction = 'outbound'"; }
# pilot_file <message id>: the name of the file it was delivered as, which says test or not.
pilot_file() {
  query "SELECT f.file_name FROM api.output_files f JOIN api.outputs o ON o.id = f.output_id WHERE o.message_id = '$1'"
}
pilot_count() { query "SELECT count(*) FROM api.messages m LEFT JOIN api.endpoints e ON e.id = m.endpoint_id WHERE $1"; }
pilot_exists() { [ -e "$work/$1" ]; }
pilot_gone() { [ ! -e "$work/$1" ]; }
# pilot_order <gln> <reference> <number> [options of e2e/edi.mjs]: an order, in the run's folder.
pilot_order() {
  pilot_gln_=$1 pilot_reference_=$2 pilot_number_=$3
  shift 3
  node e2e/edi.mjs order --sender "$pilot_gln_" --reference "$pilot_reference_" --number "$pilot_number_" \
    "$@" >"$work/pilot/$pilot_reference_.edi"
}
# The CSV of the ERP the reference flow gives for such an order: pilot_expected <gln> <number>.
pilot_expected() {
  sed -e "s/9520000000011/$1/g" -e "s/PO-0100/$2/" examples/flows/orders-to-csv/fixtures/po-0100.orders.csv
}
# pilot_contrl <file name in the folder> <interchange answered> <action>: checks a CONTRL of ours.
pilot_contrl() {
  produced "$1" | tr -d '\n' | grep -q "'UCI+$2+[^']*+$3[+']" ||
    { produced "$1" >&2; pilot_fail "$1 is not the CONTRL of $2 with action $3"; }
}
# The CONTRL files a folder holds for an interchange: pilot_answers <folder> <interchange>.
pilot_answers() {
  as_root sh -c "grep -l '^UCI+$2+' /w/$1/*.contrl.edi 2>/dev/null" | sed 's|.*/||'
}
pilot_answered() { [ -n "$(pilot_answers "$@")" ]; }

# The body of a partner with its GLN: pilot_identified <name> <gln>.
pilot_identified() { printf '{"name":"%s","identifiers":[{"scheme":"gln","qualifier":"14","value":"%s"}]}' "$1" "$2"; }
# pilot_endpoint <environment> <name> <kind> [partner id]
pilot_endpoint() {
  post "environments/$1/endpoints" "{\"name\":\"$2\",\"kind\":\"$3\"${4:+,\"partnerId\":\"$4\"}}" >/dev/null
}

# A copy of a reference flow for one partner: its own GLN and the names of its own mappings.
# pilot_flow <folder> <reference flow> <gln> <name>
pilot_flow() {
  cp -r "examples/flows/$2" "$work/pilot/$1"
  find "$work/pilot/$1" -type f -exec sed -i "s/9520000000011/$3/g" {} +
  sed -i "s/^name: /name: $4, /" "$work/pilot/$1"/flow.yaml "$work/pilot/$1"/*.mapping.yaml
}

# --- 1. Both ways, with each partner ----------------------------------------------------------

# pilot_both_ways <partner's folder> <ERP's folder> <gln> <tag of its references>
pilot_both_ways() {
  echo "An order from the partner's server ($1)..."
  pilot_order "$3" "${4}0001" "PO-${4}-1" --acknowledge
  pilot_put "pilot/$1/out" "po-$4-1.edi" "$work/pilot/${4}0001.edi"
  pilot_until 90 "the order of $4 recorded" pilot_recorded "po-$4-1.edi"
  pilot_id=$(pilot_message "po-$4-1.edi")
  pilot_until 60 "the order of $4 delivered to the ERP" pilot_reached "$pilot_id" delivered
  pilot_expected "$3" "PO-${4}-1" >"$work/pilot/expected.csv"
  produced "erp/$2/orders/orders-$pilot_id.csv" | cmp - "$work/pilot/expected.csv"
  pilot_until 30 "the CONTRL of ${4}0001 on the partner's server" pilot_answered "pilot/$1/in" "${4}0001"
  pilot_contrl "pilot/$1/in/$(pilot_answers "pilot/$1/in" "${4}0001")" "${4}0001" 7
  pilot_until 30 "the order of $4 removed from the partner's server" pilot_gone "pilot/$1/out/po-$4-1.edi"
  echo "  Its CSV is the reference flow's, its CONTRL accepts it, and the file left the server."

  echo "A despatch of the ERP to the partner's server ($1)..."
  pilot_despatch "$1" "$2" "$3" "$4" 1
  pilot_answer "pilot/$1/out" "${4}1"
  pilot_until 60 "the despatch of $4 acknowledged" pilot_reached "$pilot_id" acknowledged
  echo "  The partner's CONTRL acknowledged interchange $pilot_ref."
}
# pilot_despatch <partner's folder> <ERP's folder> <gln> <tag> <number>: drops a despatch and waits
# for the DESADV on the partner's server. Sets pilot_id and pilot_ref.
pilot_despatch() {
  sed -e "s/9520000000011/$3/g" -e "s/DES-0001/DES-$4-$5/g" examples/flows/csv-to-desadv/fixtures/des-0001.csv >"$work/pilot/des-$4-$5.csv"
  pilot_put "erp/$2/despatch" "des-$4-$5.csv" "$work/pilot/des-$4-$5.csv"
  pilot_until 90 "the despatch $5 of $4 recorded" pilot_recorded "des-$4-$5.csv"
  pilot_id=$(pilot_message "des-$4-$5.csv")
  pilot_until 60 "the despatch $5 of $4 delivered" pilot_reached "$pilot_id" delivered
  pilot_ref=$(pilot_sent "$pilot_id")
  produced "pilot/$1/in/$(pilot_file "$pilot_id")" >"$work/pilot/desadv.edi"
  grep -q "^UNB+UNOC:3+9520000000035:14+$3:14+[0-9:]*+$pilot_ref++++1\(++1\)\{0,1\}'" "$work/pilot/desadv.edi" ||
    pilot_fail "$pilot_ref.edi is not the interchange $pilot_ref to $3 that asks for a CONTRL"
  grep -q "^BGM+351+DES-$4-$5+9'" "$work/pilot/desadv.edi" || pilot_fail "$pilot_ref.edi is not the despatch DES-$4-$5"
}
# pilot_answer <folder of the run> <number> [--reject]: the partner's CONTRL for the last DESADV
# read, put on its server.
pilot_answer() {
  node e2e/edi.mjs contrl --file "$work/pilot/desadv.edi" --reference "CT$2" ${3:+"$3"} >"$work/pilot/contrl.edi"
  pilot_put "$1" "contrl-$2.edi" "$work/pilot/contrl.edi"
}

# The partners, their endpoints and flows, the proxy and an operator: what the scenarios run on, and
# the drills and the load after them.
pilot_setup() {
  echo
  echo "The first production setup: two partners with servers of their own (e2e/pilot.sh)..."
  # The console's path: the proxy, and what it waits for.
  export LIBREDI_PORT
  LIBREDI_PORT=$(free_port)
  compose build --quiet web mcp proxy
  compose up --detach --wait proxy
  pilot_console="http://127.0.0.1:$LIBREDI_PORT/api"

  pilot_partner=$(post environments/test/partners "$(pilot_identified 'Sample Pilot Retail' $pilot_gln)" | field id)
  pilot_ftp_partner=$(post environments/test/partners "$(pilot_identified 'Sample FTP Retail' $pilot_ftp_gln)" | field id)
  pilot_endpoint test pilot-sftp sftp-remote "$pilot_partner"
  pilot_endpoint test pilot-ftp ftp-remote "$pilot_ftp_partner"
  pilot_endpoint test erp-pilot-orders local-folder
  pilot_endpoint test erp-pilot-despatch local-folder
  pilot_endpoint test erp-ftp-orders local-folder
  pilot_endpoint test erp-ftp-despatch local-folder

  pilot_flow sftp-orders orders-to-csv $pilot_gln 'Pilot SFTP'
  pilot_flow sftp-despatch csv-to-desadv $pilot_gln 'Pilot SFTP'
  pilot_flow ftp-orders orders-to-csv $pilot_ftp_gln 'Pilot FTP'
  pilot_flow ftp-despatch csv-to-desadv $pilot_ftp_gln 'Pilot FTP'
  # The despatches ask for a CONTRL, which the partners send.
  sed -i 's/^  lineBreak: lf$/  lineBreak: lf\n  acknowledgementRequest: true/' \
    "$work/pilot/sftp-despatch/flow.yaml" "$work/pilot/ftp-despatch/flow.yaml"
  libredi flow import "$work/pilot/sftp-orders/flow.yaml" --api "$api" --partner 'Sample Pilot Retail' \
    --source pilot-sftp --destination erp-pilot-orders --acknowledgements pilot-sftp
  libredi flow import "$work/pilot/sftp-despatch/flow.yaml" --api "$api" --partner 'Sample Pilot Retail' \
    --source erp-pilot-despatch --destination pilot-sftp
  libredi flow import "$work/pilot/ftp-orders/flow.yaml" --api "$api" --partner 'Sample FTP Retail' \
    --source pilot-ftp --destination erp-ftp-orders --acknowledgements pilot-ftp
  libredi flow import "$work/pilot/ftp-despatch/flow.yaml" --api "$api" --partner 'Sample FTP Retail' \
    --source erp-ftp-despatch --destination pilot-ftp
  # An operator of test, whose token the console would send.
  pilot_operator=$(post tokens '{"name":"e2e-operator","role":"operator","environments":["test"],"expiresInDays":1}' | field secret)
}

pilot_check() {
  pilot_setup
  pilot_both_ways sftp pilot $pilot_gln PS
  echo "OK: an order polled from a partner's SFTP server and its CONTRL back; a despatch pushed there, acknowledged by the partner's CONTRL."
  pilot_both_ways ftp ftp $pilot_ftp_gln PF
  echo "OK: the same both ways with a partner's FTP server, over TLS."

  pilot_refused
  pilot_invalid
  pilot_duplicates
  pilot_sizes
  pilot_daily_limit
  pilot_production
  pilot_accounts
}

# --- 2. The partner refuses an interchange, and it is replayed ----------------------------------

pilot_refused() {
  echo
  echo "The partner refuses a despatch..."
  pilot_despatch sftp pilot $pilot_gln PS 2
  pilot_refused_id=$pilot_id
  pilot_refused_ref=$pilot_ref
  pilot_answer pilot/sftp/out PS2 --reject
  pilot_until 60 "the despatch refused by its partner" pilot_is "$pilot_refused_id" failed
  # What the operator reads, as the console does: the message, and the incident that waits.
  call "$pilot_console/messages/$pilot_refused_id" >"$work/pilot/refused.json"
  pilot_said=$(field error.message <"$work/pilot/refused.json")
  case "$pilot_said" in
    *"rejected"*"$pilot_refused_ref"*) ;;
    *) pilot_fail "The operator reads: $pilot_said" ;;
  esac
  call "$pilot_console/environments/test/alerts" | grep -q "\"messageId\":\"$pilot_refused_id\"" ||
    pilot_fail "No incident waits for the refused despatch"
  echo "  The operator reads: $pilot_said"

  echo "The operator replays it from the console..."
  # pilot_ask <message id> <idempotency key> <body>: what the api answers, asked as the
  # console does it, through the proxy, with an operator's token.
  pilot_ask() {
    printf 'Authorization: Bearer %s\n' "$pilot_operator" | curl --silent --show-error --header @- \
      --header 'content-type: application/json' --header "Idempotency-Key: $2" --data "$3" \
      "$pilot_console/environments/test/messages/$1/replay"
  }
  # The partner has the file, although it refused it: the api sends it again only when it is asked to.
  pilot_ask "$pilot_refused_id" pilot-replay-0 '{"reason":"Corrected with the partner"}' | grep -q '"code":"WOULD_DELIVER_AGAIN"' ||
    pilot_fail "A file the partner has was sent again without asking"
  # pilot_replay <message id> <idempotency key>: the new message's id.
  pilot_replay() {
    pilot_ask "$1" "$2" '{"reason":"Corrected with the partner","deliverAgain":true}' | field id
  }
  pilot_id=$(pilot_replay "$pilot_refused_id" pilot-replay-1)
  [ "$(pilot_replay "$pilot_refused_id" pilot-replay-1)" = "$pilot_id" ] ||
    pilot_fail "The same replay asked twice made two messages"
  pilot_until 60 "the replay delivered" pilot_reached "$pilot_id" delivered
  pilot_ref=$(pilot_sent "$pilot_id")
  [ "$pilot_ref" != "$pilot_refused_ref" ] || pilot_fail "The replay went out under the number of the refused interchange"
  produced "pilot/sftp/in/$(pilot_file "$pilot_id")" >"$work/pilot/desadv.edi"
  pilot_answer pilot/sftp/out PS3
  pilot_until 60 "the replay acknowledged" pilot_reached "$pilot_id" acknowledged
  [ "$(pilot_state "$pilot_refused_id")" = failed ] || pilot_fail "The refused despatch changed state"
  [ "$(query "SELECT count(*) FROM api.messages WHERE replay_of = '$pilot_refused_id'")" = 1 ] ||
    pilot_fail "Not one replay of the refused despatch"
  echo "OK: a despatch its partner refused, replayed from the console: $pilot_refused_ref refused, $pilot_ref acknowledged, one replay for two identical requests."
}

# --- 3. An order with an error ------------------------------------------------------------------

pilot_invalid() {
  echo
  echo "The partner sends an order with a line number that is not a number..."
  pilot_order $pilot_gln PS0003 PO-PS-3 --acknowledge --broken
  pilot_put pilot/sftp/out po-PS-3.edi "$work/pilot/PS0003.edi"
  pilot_until 90 "the invalid order recorded" pilot_recorded po-PS-3.edi
  pilot_id=$(pilot_message po-PS-3.edi)
  pilot_until 60 "the invalid order failed" pilot_is "$pilot_id" failed
  pilot_until 30 "the negative CONTRL of PS0003" pilot_answered pilot/sftp/in PS0003
  pilot_contrl "pilot/sftp/in/$(pilot_answers pilot/sftp/in PS0003)" PS0003 4
  pilot_gone "erp/pilot/orders/orders-$pilot_id.csv" || pilot_fail "The ERP received the invalid order"
  # The history has where the error is: the segment and the data element at fault (LIN 1082).
  call "$pilot_console/messages/$pilot_id/history" >"$work/pilot/history.json"
  node -e "
    const text = JSON.stringify(JSON.parse(require('node:fs').readFileSync('$work/pilot/history.json', 'utf8')));
    if (!/\"tag\":\"LIN\"/.test(text) || !/\"offset\":[0-9]+/.test(text)) throw new Error('no position in ' + text);
  "
  echo "  The operator reads: $(call "$pilot_console/messages/$pilot_id" | field error.message)"

  echo "The partner corrects it, under the same interchange number..."
  pilot_order $pilot_gln PS0003 PO-PS-3 --acknowledge
  pilot_put pilot/sftp/out po-PS-3b.edi "$work/pilot/PS0003.edi"
  pilot_until 90 "the corrected order recorded" pilot_recorded po-PS-3b.edi
  pilot_id=$(pilot_message po-PS-3b.edi)
  pilot_until 60 "the corrected order delivered" pilot_reached "$pilot_id" delivered
  echo "OK: an invalid order gets a negative CONTRL and never reaches the ERP; corrected, it goes through."
}

# --- 4. An interchange received again -----------------------------------------------------------

pilot_duplicates() {
  echo
  echo "The partner sends an interchange again..."
  # The same bytes, under another name: recorded as a duplicate, and not processed (#579).
  pilot_put pilot/sftp/out po-PS-again.edi "$work/pilot/PS0003.edi"
  pilot_until 60 "the same file recorded" pilot_recorded po-PS-again.edi
  pilot_again=$(pilot_message po-PS-again.edi)
  pilot_until 60 "the same file found a duplicate" pilot_reached "$pilot_again" duplicate
  [ "$(query "SELECT duplicate_of FROM api.messages WHERE id = '$pilot_again'")" = "$pilot_id" ] ||
    pilot_fail "The same file is not the duplicate of the first"
  # The same interchange in a file that is not the same bytes: a duplicate, refused with 26.
  { cat "$work/pilot/PS0003.edi"; echo; } >"$work/pilot/again.edi"
  pilot_put pilot/sftp/out po-PS-copy.edi "$work/pilot/again.edi"
  pilot_until 60 "the copy recorded" pilot_recorded po-PS-copy.edi
  pilot_copy=$(pilot_message po-PS-copy.edi)
  pilot_until 60 "the copy found a duplicate" pilot_reached "$pilot_copy" duplicate
  [ "$(query "SELECT duplicate_of FROM api.messages WHERE id = '$pilot_copy'")" = "$pilot_id" ] ||
    pilot_fail "The copy is not the duplicate of the first"
  pilot_orders=$(as_root sh -c 'grep -l "PO-PS-3;" /w/erp/pilot/orders/*.csv | wc -l')
  [ "$pilot_orders" = 1 ] || pilot_fail "The ERP has the order $pilot_orders times"
  echo "OK: an interchange received again, the same bytes or not, reaches the ERP once."
}

# --- 5. The size limit --------------------------------------------------------------------------

pilot_sizes() {
  echo
  echo "A file of exactly the size limit, $pilot_limit bytes..."
  # Orders of about 42 KB each. A file of many small ones takes minutes (#720): e2e/load.sh has it,
  # with E2E_LOAD_DESCRIPTIONS=1.
  set -- --sender $pilot_gln --reference PS0005 --number PO-PS-5 --lines 90 --descriptions 9 --bytes $pilot_limit
  node e2e/edi.mjs orders "$@" >"$work/pilot/limit.edi"
  pilot_expect=$(node e2e/edi.mjs orders "$@" --describe)
  pilot_start=$(date +%s)
  pilot_put pilot/sftp/out po-PS-limit.edi "$work/pilot/limit.edi"
  pilot_until 120 "the largest file recorded" pilot_recorded po-PS-limit.edi
  pilot_id=$(pilot_message po-PS-limit.edi)
  pilot_until 600 "the largest file delivered" pilot_reached "$pilot_id" delivered
  pilot_got=$(produced "erp/pilot/orders/orders-$pilot_id.csv" | awk -F';' '/^(\357\273\277)?H;/ { h++ } /^L;/ { l++ } END { print h + 0, l + 0 }')
  [ "$pilot_got" = "$pilot_expect" ] || pilot_fail "The ERP has $pilot_got orders and lines, not $pilot_expect"
  echo "  Its ${pilot_expect% *} orders (${pilot_expect#* } lines) are in the ERP's folder after $(($(date +%s) - pilot_start)) s."

  echo "One byte more..."
  { cat "$work/pilot/limit.edi"; echo; } >"$work/pilot/over.edi"
  pilot_put pilot/sftp/out po-PS-over.edi "$work/pilot/over.edi"
  # A poll is every 2 s, and a file is taken once two in a row saw it.
  pilot_until 60 "the larger file reported" pilot_reported_large pilot-sftp $((pilot_limit + 1))
  pilot_exists pilot/sftp/out/po-PS-over.edi || pilot_fail "The file over the limit left the partner's server"
  pilot_not_recorded po-PS-over.edi
  rm -f "$work/pilot/sftp/out/po-PS-over.edi"
  # On the SFTP gateway the partner pushes: SFTPGo cuts the upload at the limit, and keeps nothing.
  if printf '%s\n' "put $work/pilot/over.edi in/over-limit.edi" | partner_sftp >"$work/pilot/over.log" 2>&1; then
    pilot_fail "The SFTP gateway took an upload over the limit"
  fi
  compose logs --no-color --no-log-prefix sftp-gateway | grep 'over-limit.edi' | grep -q 'denying write due to space limit' ||
    { cat "$work/pilot/over.log" >&2; pilot_fail "The upload over the limit failed, but not for its size"; }
  printf '%s\n' 'ls -1a in' | partner_sftp >"$work/pilot/over.list"
  ! grep -q 'over-limit.edi\|sftpgo-upload' "$work/pilot/over.list" || pilot_fail "A part of the upload over the limit is in in/"
  pilot_not_recorded over-limit.edi
  echo "OK: a file at the size limit goes through whole; one byte more is left on a partner's server and reported, and refused by the SFTP gateway."
}
# pilot_reported_large <endpoint> <size>: the error the connectors log once for such a file.
pilot_reported_large() {
  compose logs --no-color --no-log-prefix connectors | grep '"level":"error"' | grep "\"endpoint\":\"$1\"" |
    grep '"msg":"a file over the maximum of its endpoint is left at its source"' | grep -q "\"size\":$2[,}]"
}

# --- 6. The daily limit -------------------------------------------------------------------------

pilot_daily_limit() {
  echo
  echo "A partner reaches its daily limit..."
  # The day is the api's, in UTC: one that ends in the middle would free the partner.
  pilot_evening=$((86400 - $(date +%s) % 86400))
  [ "$pilot_evening" -gt 600 ] || { echo "  The day ends in $pilot_evening s (UTC): waiting for the next"; sleep $((pilot_evening + 5)); }
  # Room for one file more today. The limit is every partner's: the SFTP partner has sent the most
  # files, so the other stays far from it.
  pilot_today=$(query "SELECT count(*) FROM api.messages WHERE partner_id = $pilot_partner AND direction = 'inbound'
    AND replay_of IS NULL AND recorded_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'")
  export LIBREDI_PARTNER_FILES_PER_DAY=$((pilot_today + 1))
  compose up --detach --wait --no-deps api
  unset LIBREDI_PARTNER_FILES_PER_DAY
  for pilot_n in 6 7; do
    pilot_order $pilot_gln "PS000$pilot_n" "PO-PS-$pilot_n"
    pilot_put pilot/sftp/out "po-PS-$pilot_n.edi" "$work/pilot/PS000$pilot_n.edi"
  done
  pilot_until 90 "the last file of the day recorded" pilot_recorded po-PS-6.edi
  pilot_until 60 "the last file of the day delivered" pilot_reached "$(pilot_message po-PS-6.edi)" delivered
  pilot_until 60 "the refusal in the audit log" pilot_limit_audited
  # The other partner goes on.
  pilot_order $pilot_ftp_gln PF0006 PO-PF-6
  pilot_put pilot/ftp/out po-PF-6.edi "$work/pilot/PF0006.edi"
  pilot_until 90 "the other partner's order recorded" pilot_recorded po-PF-6.edi
  pilot_until 60 "the other partner's order delivered" pilot_reached "$(pilot_message po-PF-6.edi)" delivered
  pilot_exists pilot/sftp/out/po-PS-7.edi || pilot_fail "The file over the daily limit left the partner's server"
  pilot_not_recorded po-PS-7.edi
  echo "  The next file waits on its server, the audit log says why, and the other partner goes on."

  echo "The operator raises the limit..."
  compose up --detach --wait --no-deps api
  # The connectors wait until the day ends, as the api told them: a restart makes them ask again.
  compose restart connectors >/dev/null 2>&1
  pilot_until 120 "the waiting file recorded" pilot_recorded po-PS-7.edi
  pilot_until 60 "the waiting file delivered" pilot_reached "$(pilot_message po-PS-7.edi)" delivered
  echo "OK: a partner at its daily limit keeps its next file on its server, and it goes through once the limit is raised."
}
pilot_limit_audited() {
  call "$api/audit?environment=test&action=message.refused" >"$work/pilot/refusals.json"
  ENDPOINT=$(query "SELECT id FROM api.endpoints WHERE environment_id = 1 AND name = 'pilot-sftp'") node -e "
    const { items } = JSON.parse(require('node:fs').readFileSync('$work/pilot/refusals.json', 'utf8'));
    process.exit(items.some((entry) => JSON.stringify(entry).includes('PARTNER_DAILY_FILES_REACHED') &&
      JSON.stringify(entry).includes('\"' + process.env.ENDPOINT + '\"')) ? 0 : 1);
  "
}

# --- 7. Production ------------------------------------------------------------------------------

pilot_production() {
  echo
  echo "The partner's flows are promoted to production..."
  pilot_production_partner=$(post environments/production/partners "$(pilot_identified 'Sample Pilot Retail' $pilot_gln)" | field id)
  pilot_endpoint production pilot-sftp sftp-remote "$pilot_production_partner"
  pilot_endpoint production erp-pilot-orders local-folder
  pilot_endpoint production erp-pilot-despatch local-folder
  for pilot_flow_id in $(query "SELECT id FROM api.flows WHERE environment_id = 1 AND partner_id = $pilot_partner ORDER BY id"); do
    # The promotion names the report it follows, by its digest.
    pilot_reviewed=$(post "environments/test/flows/$pilot_flow_id/promotion/check" '{}' | field digest)
    [ "$(post "environments/test/flows/$pilot_flow_id/promotion" "{\"reviewed\":\"$pilot_reviewed\"}" | field flow.partnerId)" = "$pilot_production_partner" ] ||
      pilot_fail "The promoted flow is not of the production partner"
  done
  pilot_test_before=$(pilot_count "m.environment_id = 1")

  # The bytes of an order already received in test: another environment, another message.
  pilot_put pilot/sftp/out-production po-PS-prod.edi "$work/pilot/PS0001.edi"
  pilot_until 90 "the production order recorded" pilot_recorded po-PS-prod.edi 2
  pilot_id=$(pilot_message po-PS-prod.edi 2)
  pilot_until 60 "the production order delivered" pilot_reached "$pilot_id" delivered
  pilot_expected $pilot_gln PO-PS-1 >"$work/pilot/expected.csv"
  produced "erp/pilot/orders-production/orders-$pilot_id.csv" | cmp - "$work/pilot/expected.csv"
  pilot_until 30 "the CONTRL of the production order" pilot_answered pilot/sftp/in-production PS0001

  sed -e "s/9520000000011/$pilot_gln/g" -e 's/DES-0001/DES-PROD-1/g' examples/flows/csv-to-desadv/fixtures/des-0001.csv >"$work/pilot/des-prod.csv"
  pilot_put erp/pilot/despatch-production des-prod-1.csv "$work/pilot/des-prod.csv"
  pilot_until 90 "the production despatch recorded" pilot_recorded des-prod-1.csv 2
  pilot_id=$(pilot_message des-prod-1.csv 2)
  pilot_until 60 "the production despatch delivered" pilot_reached "$pilot_id" delivered
  # Production's own numbers: 1 for the CONTRL above, 2 for this despatch.
  [ "$(pilot_sent "$pilot_id")" = 2 ] || pilot_fail "The production despatch is numbered $(pilot_sent "$pilot_id"), not 2"
  produced pilot/sftp/in-production/2.edi >"$work/pilot/desadv.edi"
  pilot_answer pilot/sftp/out-production PP1
  pilot_until 60 "the production despatch acknowledged" pilot_reached "$pilot_id" acknowledged
  [ "$(pilot_count "m.environment_id = 1")" = "$pilot_test_before" ] || pilot_fail "Production's files were recorded in test"
  echo "OK: promoted to production, the same flows run on production's endpoints, both ways, apart from test."
}

# --- The accounts ------------------------------------------------------------------------------

# Every file of the scenarios against what the api recorded, state by state, then every file the
# folders received against the deliveries recorded and the deliveries made: nothing lost, nothing
# twice, nothing that nobody recorded.
pilot_accounts() {
  echo
  echo "The accounts of the scenarios..."
  pilot_until 60 "the queues empty" pilot_idle
  pilot_endpoints="e.name IN ('pilot-sftp', 'pilot-ftp', 'erp-pilot-despatch', 'erp-ftp-despatch')"
  # What each scenario leaves, and nothing else: one that did not run would be missing here. The
  # partners' CONTRL are the messages acknowledged of their servers.
  cat >"$work/pilot/expected-states" <<END
production erp-pilot-despatch acknowledged 1
production pilot-sftp acknowledged 1
production pilot-sftp delivered 1
test erp-ftp-despatch acknowledged 1
test erp-pilot-despatch acknowledged 2
test erp-pilot-despatch failed 1
test pilot-ftp acknowledged 1
test pilot-ftp delivered 2
test pilot-sftp acknowledged 3
test pilot-sftp delivered 5
test pilot-sftp duplicate 2
test pilot-sftp failed 1
END
  query "SELECT en.key || ' ' || e.name || ' ' || m.state || ' ' || count(*) FROM api.messages m
    JOIN api.endpoints e ON e.id = m.endpoint_id JOIN api.environments en ON en.id = m.environment_id
    WHERE $pilot_endpoints GROUP BY en.key, e.name, m.state" | LC_ALL=C sort >"$work/pilot/states"
  pilot_same "messages by state" expected-states states
  # What was sent, one message each, but for the file over the limit, which makes none.
  grep -v -x -e po-PS-over.edi "$work/pilot/sent" | LC_ALL=C sort >"$work/pilot/sent-names"
  query "SELECT regexp_replace(m.file_name, '^.*/', '') FROM api.messages m JOIN api.endpoints e ON e.id = m.endpoint_id
    WHERE m.replay_of IS NULL AND ($pilot_endpoints)" | LC_ALL=C sort >"$work/pilot/recorded-in"
  pilot_same "files sent and recorded" sent-names recorded-in
  pilot_not_recorded po-PS-over.edi
  pilot_not_recorded over-limit.edi
  # What the api recorded as delivered, content and name, against what the folders hold.
  query "SELECT encode(f.sha256, 'hex') || ' ' || f.file_name FROM api.output_files f
    JOIN api.outputs o ON o.id = f.output_id JOIN api.messages m ON m.id = o.message_id
    JOIN api.endpoints e ON e.id = m.endpoint_id
    WHERE f.delivered_at IS NOT NULL AND ($pilot_endpoints)" | LC_ALL=C sort >"$work/pilot/recorded-out"
  as_root sh -c 'cd /w && find pilot/sftp/in pilot/sftp/in-production pilot/ftp/in erp/pilot/orders erp/pilot/orders-production erp/ftp/orders -type f ! -name "*.contrl.edi" -exec sha256sum {} +' |
    sed 's| .*/| |' | LC_ALL=C sort >"$work/pilot/found-out"
  pilot_same "files delivered and recorded" recorded-out found-out
  # Our CONTRL, one for each interchange that asked: where, which interchange, accepted (7) or
  # refused (4), with 26 for one received already.
  cat >"$work/pilot/expected-contrl" <<END
ftp/in PF0001 7
sftp/in PS0001 7
sftp/in PS0003 4
sftp/in PS0003 4 26
sftp/in PS0003 7
sftp/in-production PS0001 7
END
  as_root sh -c 'cd /w/pilot && grep "^UCI+" sftp/in/*.contrl.edi sftp/in-production/*.contrl.edi ftp/in/*.contrl.edi' |
    sed "s|/[^/]*:UCI+\([^+]*\)+[^+]*+[^+]*+\([0-9]*\)+*\([0-9]*\).*| \1 \2 \3|; s| *\$||" | LC_ALL=C sort >"$work/pilot/contrl"
  pilot_same "CONTRL to the partners" expected-contrl contrl
  # Deliveries made, as the connectors count them: one sent again with the same bytes under the
  # same name leaves the folders as they were, but is one more here.
  pilot_made=$(compose logs --no-color --no-log-prefix connectors | grep '"msg":"delivered"' |
    grep -c '"endpoint":"\(pilot-sftp\|pilot-ftp\|erp-pilot-orders\|erp-ftp-orders\)"')
  pilot_due=$(($(wc -l <"$work/pilot/found-out") + $(wc -l <"$work/pilot/contrl")))
  [ "$pilot_made" = "$pilot_due" ] || pilot_fail "$pilot_made deliveries were made for $pilot_due files"
  # What a partner sent is taken from its server, and nothing of the ERP waits or was set aside:
  # what the connectors took is in done/.
  pilot_left=$(as_root sh -c 'cd /w && find pilot/sftp/out pilot/sftp/out-production pilot/ftp/out erp/pilot/despatch erp/pilot/despatch-production erp/ftp/despatch -type f ! -path "*/done/*"')
  [ -z "$pilot_left" ] || pilot_fail "Files left behind: $pilot_left"
  echo "OK: the accounts match: $(wc -l <"$work/pilot/sent-names") files received, each one message in the state expected; $pilot_due files delivered, $(wc -l <"$work/pilot/contrl") of them CONTRL, each once; none left behind."
}
# pilot_same <what> <expected> <got>: two sorted lists of the run's folder, neither empty.
pilot_same() {
  [ -s "$work/pilot/$2" ] && cmp -s "$work/pilot/$2" "$work/pilot/$3" && return 0
  diff "$work/pilot/$2" "$work/pilot/$3" >&2 || true
  pilot_fail "Not as expected (above: < expected, > found): $1"
}
pilot_idle() {
  [ "$(query "SELECT (SELECT count(*) FROM pgmq.q_messages) + (SELECT count(*) FROM pgmq.q_worker_events) + (SELECT count(*) FROM pgmq.q_connectors_deliver)")" = 0 ]
}
