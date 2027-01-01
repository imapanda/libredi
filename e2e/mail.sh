# shellcheck shell=sh disable=SC2154 # $work, $project and the functions come from scripts/e2e-compose.sh
# Sourced by scripts/e2e-compose.sh, which calls its three functions in turn: mail in, a webhook out
# and mail out, end to end, with fictitious data only.
#
# A second partner, Sample Mail Retail (GLN 9520000000042), mails a fictitious ORDERS that asks for
# an acknowledgement (UNB 0031) to Libredi's mailbox on a test mail server (GreenMail, service mail of
# e2e/compose.e2e.yaml), with the verdict its receiving server would add on top (a DMARC pass in
# Authentication-Results). The connectors poll the mailbox over IMAPS, checking the server's
# certificate of the run (endpoint partner-mail), and hand the order to the intake. The worker maps
# it through the reference flow orders-to-csv, imported for this partner through the api, posts the CSV to the ERP as a signed webhook
# (erp-webhook, to the service webhook-sink, which writes each request to the run's folder), and
# mails the CONTRL back to the partner (partner-mail-out, SMTP). The script checks the CSV against
# the reference flow's, the signature, the CONTRL in the partner's mailbox, and the message
# delivered.
#
# shellcheck disable=SC2154 # work and config are the variables of scripts/e2e-compose.sh.
# Uses the script's random, free_port and compose, and its work and config folders.

mail_query() {
  compose exec -T postgres psql --quiet --tuples-only --no-align --username=libredi --dbname=libredi -c "$1"
}

# Before the stack starts: the mail server's certificate and the secrets of the run, and the
# profile of the two services.
mail_prepare() {
  export E2E_MAIL_PASSWORD E2E_SMTP_PORT E2E_IMAP_PORT
  E2E_MAIL_PASSWORD=$(random)
  E2E_SMTP_PORT=$(free_port)
  E2E_IMAP_PORT=$(free_port)
  export COMPOSE_PROFILES="$COMPOSE_PROFILES,mail"
  mkdir -p "$work/mail" "$work/webhook"
  # A certificate for the host name mail, for one day; the connectors trust it through caFile.
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=mail \
    -addext subjectAltName=DNS:mail -addext basicConstraints=critical,CA:TRUE \
    -addext keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign \
    -addext extendedKeyUsage=serverAuth \
    -keyout "$work/mail/key.pem" -out "$config/secrets/mail-ca.pem" 2>/dev/null
  openssl pkcs12 -export -in "$config/secrets/mail-ca.pem" -inkey "$work/mail/key.pem" \
    -name greenmail -passout "pass:$E2E_MAIL_PASSWORD" -out "$work/mail/mail.p12"
  rm "$work/mail/key.pem"
  printf '%s' "$E2E_MAIL_PASSWORD" >"$config/secrets/mail-password"
  printf '%s' "$(random)" >"$config/secrets/webhook-secret"
}

# Once the schema exists, before the services start: the partner and its GLN (the sender of its
# interchanges: the worker refuses a file from anyone else), the endpoints of its mail and of the
# ERP's webhook, and the numbering of its CONTRLs, found by name rather than by id; the endpoints
# for the connectors; then the mail server and the webhook receiver. Its flow is imported through
# the api once the stack runs (mail_check).
mail_database() {
  compose exec -T postgres psql --quiet --username=libredi --dbname=libredi --set ON_ERROR_STOP=1 <<SQL
INSERT INTO api.partners (environment_id, name) VALUES (1, 'Sample Mail Retail');
INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value)
  SELECT 1, id, 'gln', '14', '9520000000042' FROM api.partners WHERE name = 'Sample Mail Retail';
INSERT INTO api.endpoints (environment_id, partner_id, name, kind)
  SELECT 1, id, endpoint.name, 'mailbox' FROM api.partners,
    (VALUES ('partner-mail'), ('partner-mail-out')) AS endpoint (name)
  WHERE api.partners.name = 'Sample Mail Retail';
INSERT INTO api.endpoints (environment_id, partner_id, name, kind)
  VALUES (1, NULL, 'erp-webhook', 'http-webhook');
INSERT INTO api.reference_counters (environment_id, partner_id, kind, next_value, prefix, width)
  SELECT 1, id, 'interchange', 1, 'MC', 6 FROM api.partners WHERE name = 'Sample Mail Retail';
SQL
  mail_partner=$(mail_query "SELECT id FROM api.partners WHERE name = 'Sample Mail Retail'")
  PARTNER="$mail_partner" node -e "
    const { readFileSync, writeFileSync } = require('node:fs');
    const file = '$config/connectors/connectors.json';
    const config = JSON.parse(readFileSync(file, 'utf8'));
    const mail = JSON.parse(readFileSync('e2e/connectors.mail.json', 'utf8'));
    mail.endpoints[0].partner = process.env.PARTNER;
    config.endpoints.push(...mail.endpoints);
    config.egress = { allow: [...(config.egress?.allow ?? []), ...mail.egress.allow] };
    writeFileSync(file, JSON.stringify(config, null, 2));
  "
  compose pull --quiet mail
  compose up --detach mail webhook-sink
}

# Once the stack runs: the partner's order by mail, then what comes out.
mail_check() {
  echo
  echo "The flow of orders by mail, imported through the api for Sample Mail Retail..."
  libredi flow import examples/flows/orders-to-csv/flow.yaml --api "http://127.0.0.1:$E2E_API_PORT" \
    --partner 'Sample Mail Retail' --source partner-mail --destination erp-webhook \
    --acknowledgements partner-mail-out
  echo "The partner mails a fictitious ORDERS that asks for an acknowledgement..."
  # The reference order, sent by this partner's GLN, with UNB 0031 = 1: acknowledgement requested.
  sed -e "/^UNB+/s/+9520000000011:14+/+9520000000042:14+/" -e "/^UNB+/s/'\$/++++1'/" \
    examples/flows/orders-to-csv/fixtures/po-0100.edi >"$work/mail/order.edi"
  grep -q '^UNB+UNOA:3+9520000000042:14+.*++++1' "$work/mail/order.edi" ||
    { echo "The order by mail does not have its sender and its acknowledgement request" >&2; exit 1; }
  # order_mail <file> <trace header or empty>: the order as the partner's mail server delivers it.
  order_mail() {
    {
      [ -z "$2" ] || printf '%s\r\n' "$2"
      printf 'From: Sample Mail Retail <orders@retail.test>\r\nTo: edi@libredi.test\r\n'
      printf 'Subject: Order PO-0100\r\nMessage-ID: <po-0100.%s@retail.test>\r\n' "$(random)"
      printf 'MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="e2e"\r\n\r\n'
      printf -- '--e2e\r\nContent-Type: text/plain; charset=us-ascii\r\n\r\nOur order, attached.\r\n'
      printf -- '--e2e\r\nContent-Type: application/EDIFACT\r\n'
      printf 'Content-Disposition: attachment; filename="po-0100.edi"\r\n'
      printf 'Content-Transfer-Encoding: base64\r\n\r\n'
      base64 -w 76 "$work/mail/order.edi" | sed 's/$/\r/'
      printf -- '--e2e--\r\n'
    } >"$1"
  }
  # First the same order without the verdict of the receiving server: it must not be taken.
  order_mail "$work/mail/unchecked.eml" ""
  order_mail "$work/mail/order.eml" 'Authentication-Results: mail.e2e.test; dmarc=pass header.from=retail.test'
  for eml in unchecked order; do
    tries=0
    until curl --silent --show-error --url "smtp://127.0.0.1:$E2E_SMTP_PORT" --mail-from orders@retail.test \
      --mail-rcpt edi@libredi.test --upload-file "$work/mail/$eml.eml"; do
      tries=$((tries + 1))
      [ "$tries" -lt 60 ] || { echo "The mail server did not take the order" >&2; exit 1; }
      sleep 1
    done
  done

  tries=0
  until [ -f "$work/webhook/1.json" ]; do
    tries=$((tries + 1))
    [ "$tries" -lt 90 ] || { echo "No webhook for the ERP after 90 s" >&2; mail_query "SELECT direction, state, error FROM api.messages"; exit 1; }
    sleep 1
  done
  WEBHOOK_SECRET=$(cat "$config/secrets/webhook-secret") node -e "
    const { readFileSync, writeFileSync } = require('node:fs');
    const { createHmac, timingSafeEqual } = require('node:crypto');
    const request = JSON.parse(readFileSync('$work/webhook/1.json', 'utf8'));
    const body = Buffer.from(request.body, 'base64');
    const timestamp = request.headers['libredi-timestamp'];
    const expected = Buffer.from('sha256=' + createHmac('sha256', process.env.WEBHOOK_SECRET)
      .update(timestamp + '.').update(body).digest('hex'));
    const signature = Buffer.from(request.headers['libredi-signature'] ?? '');
    if (signature.length !== expected.length || !timingSafeEqual(signature, expected))
      throw new Error('the webhook signature does not match');
    if (!request.headers['idempotency-key']) throw new Error('the webhook has no Idempotency-Key');
    if (request.method !== 'POST' || request.path !== '/orders') throw new Error(request.method + ' ' + request.path);
    writeFileSync('$work/mail/webhook-body.csv', body);
  "
  cmp "$work/mail/webhook-body.csv" examples/flows/orders-to-csv/fixtures/po-0100.orders.csv
  echo "The ERP received the reference flow's CSV as a webhook, with a valid signature."

  tries=0
  until [ "$(mail_query "SELECT m.state FROM api.messages m JOIN api.endpoints e ON e.id = m.endpoint_id WHERE e.name = 'partner-mail'")" = "delivered" ]; do
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || { echo "The order by mail did not reach delivered" >&2; mail_query "SELECT direction, state, error FROM api.messages"; exit 1; }
    sleep 1
  done
  taken=$(mail_query "SELECT count(*) FROM api.messages m JOIN api.endpoints e ON e.id = m.endpoint_id WHERE e.name = 'partner-mail'")
  [ "$taken" = 1 ] || { echo "$taken messages by mail: the order without the server's verdict was taken" >&2; exit 1; }
  [ ! -e "$work/webhook/2.json" ] || { echo "The ERP received the CSV twice" >&2; exit 1; }
  echo "The order without the receiving server's verdict was not taken, and the CSV was posted once."

  # The CONTRL, in the partner's mailbox: the first mail there, read over IMAP. The password goes
  # to curl on its standard input, not on its command line, and an empty answer is tried again.
  tries=0
  until printf 'user = "retail:%s"\n' "$E2E_MAIL_PASSWORD" | curl --silent --fail --config - \
    "imap://127.0.0.1:$E2E_IMAP_PORT/INBOX;UID=1" >"$work/mail/contrl.eml" 2>/dev/null &&
    [ -s "$work/mail/contrl.eml" ]; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || { echo "No CONTRL in the partner's mailbox after 60 s" >&2; exit 1; }
    sleep 1
  done
  node -e "
    const mail = require('node:fs').readFileSync('$work/mail/contrl.eml', 'latin1');
    const boundary = /boundary=\"?([^\";\r\n]+)\"?/i.exec(mail)?.[1];
    if (!boundary) throw new Error('the acknowledgement is not a multipart mail');
    const part = mail.split('--' + boundary).find((p) => /filename=\"?[^\"\r\n]*contrl[^\"\r\n]*\"?/i.test(p));
    if (!part) throw new Error('no CONTRL attachment in the mail');
    const [headers, ...rest] = part.split(/\r?\n\r?\n/);
    let body = rest.join('\n\n');
    if (/content-transfer-encoding:\s*base64/i.test(headers)) body = Buffer.from(body, 'base64').toString('latin1');
    // UCI names the order's interchange; the CONTRL's own is numbered by the partner's counter.
    if (!body.includes('UNH+') || !body.includes('CONTRL') || !body.includes('UCI+IC000101+') ||
        !/UNB\+[^']*\+MC000001[+']/.test(body))
      throw new Error('the attachment is not the CONTRL MC000001 of IC000101: ' + body.slice(0, 200));
  "
  echo "The partner's mailbox has the CONTRL MC000001 of interchange IC000101."
  echo "OK: an ORDERS mailed by a partner is taken over IMAP, posted to the ERP as a signed webhook, and acknowledged by mail."
}
