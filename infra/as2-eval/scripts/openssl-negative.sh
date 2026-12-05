#!/bin/sh
# Security checks of OpenAS2 as a receiver: a message that is only encrypted (not signed),
# and one signed with a key that is not the OPENSSL partner's. Both must be refused.
set -eu
w=$(mktemp -d)
crlf() { printf '%s\r\n' "$@"; }
{ crlf "Content-Type: application/EDIFACT" "Content-Disposition: attachment; filename=\"neg.edi\"" ""; cat /files/order.edi; } > "$w/entity"
post() { # name body
  id="<neg-$1-$(date +%s%N)@openssl.test>"
  code=$(curl -sS -o "$w/resp" -D "$w/h" -w '%{http_code}' -H "AS2-Version: 1.2" -H "AS2-From: OPENSSL" -H "AS2-To: LIBREDI" \
    -H "Message-ID: $id" -H 'Content-Type: application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"' \
    -H "Disposition-Notification-To: openssl@example.test" \
    -H "Disposition-Notification-Options: signed-receipt-protocol=optional, pkcs7-signature; signed-receipt-micalg=optional, sha-256" \
    --data-binary @"$2" http://oas2:10080/)
  disp=$(grep -aio 'Disposition: [^\r]*' "$w/resp" | head -1)
  echo "$1 http=$code $disp"
}
openssl cms -encrypt -binary -aes256 -in "$w/entity" -outform DER -out "$w/unsigned" /certs/libredi.pem
post unsigned "$w/unsigned"
openssl cms -sign -binary -crlfeol -md sha256 -signer /certs/gosync.pem -inkey /certs/gosync.key -in "$w/entity" -out "$w/signed"
openssl cms -encrypt -binary -aes256 -in "$w/signed" -outform DER -out "$w/wrongkey" /certs/libredi.pem
post wrong-signer "$w/wrongkey"
openssl cms -sign -binary -crlfeol -md sha256 -signer /certs/openssl.pem -inkey /certs/openssl.key -in "$w/entity" -out "$w/signed2"
sed -i 's/TEST BUYER/EVIL BUYER/' "$w/signed2"
openssl cms -encrypt -binary -aes256 -in "$w/signed2" -outform DER -out "$w/tampered" /certs/libredi.pem
post tampered "$w/tampered"
rm -rf "$w"
