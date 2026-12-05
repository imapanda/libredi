#!/bin/sh
# Sends FILE to OpenAS2 as the OPENSSL partner, built with openssl cms only: content
# entity, optional compression (RFC 5402), detached SHA-256 signature, AES-256-CBC
# encryption; then checks the signed MDN (synchronous, or asynchronous through the
# capture server): signature by LIBREDI, disposition, and MIC.
#
#   openssl-send.sh FILE COMPRESS(0|1) sync|async [MESSAGE-ID]
# Prints one line: result, message id, disposition, MIC check, milliseconds.
set -eu
f=$1 z=$2 mode=$3
id=${4:-"<$(date +%s%N)-$$@openssl.test>"}
w=$(mktemp -d)
crlf() { printf '%s\r\n' "$@"; }
# verify BODY CONTENT-TYPE|- OUT: checks the LIBREDI signature of a multipart/signed body
# and writes what was signed.
verify() {
  smimesplit.py "$1" "$2" "$w/signed.part" "$w/sig.der" 2>/dev/null &&
    openssl cms -verify -binary -inform DER -in "$w/sig.der" -content "$w/signed.part" \
      -certfile /certs/libredi.pem -CAfile /certs/libredi.pem -purpose any -out "$3" 2>/dev/null
}
{ crlf "Content-Type: application/EDIFACT" "Content-Transfer-Encoding: binary" \
    "Content-Disposition: attachment; filename=\"$(basename "$f")\"" ""; cat "$f"; } > "$w/entity"
if [ "$z" = 1 ]; then
  cmszlib.py compress "$w/entity" "$w/z.der" # Alpine openssl has no zlib: RFC 3274 in Python
  { crlf 'Content-Type: application/pkcs7-mime; smime-type=compressed-data; name="smime.p7z"' \
      "Content-Transfer-Encoding: binary" 'Content-Disposition: attachment; filename="smime.p7z"' ""
    cat "$w/z.der"; } > "$w/entity"
fi
mic=$(openssl dgst -sha256 -binary "$w/entity" | base64 -w0)
openssl cms -sign -binary -crlfeol -md sha256 -signer /certs/openssl.pem -inkey /certs/openssl.key \
  -in "$w/entity" -out "$w/signed"
openssl cms -encrypt -binary -aes256 -in "$w/signed" -outform DER -out "$w/body" /certs/libredi.pem
set -- -H "AS2-Version: 1.2" -H "AS2-From: OPENSSL" -H "AS2-To: LIBREDI" -H "Message-ID: $id" \
  -H 'Content-Type: application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"' \
  -H "Disposition-Notification-To: openssl@example.test" \
  -H "Disposition-Notification-Options: signed-receipt-protocol=optional, pkcs7-signature; signed-receipt-micalg=optional, sha-256"
[ "$mode" = async ] && set -- "$@" -H "Receipt-Delivery-Option: http://tools:8080/mdn"
start=$(date +%s%3N)
code=$(curl -sS -o "$w/resp.body" -D "$w/resp.headers" -w '%{http_code}' "$@" --data-binary @"$w/body" http://oas2:10080/)
if [ "$mode" = async ]; then
  # Wait for the MDN that names this message at the capture server.
  mdn=""
  for _ in $(seq 1 600); do
    for h in /capture/*-mdn.body; do
      [ -e "$h" ] || continue
      ct=$(sed -n 's/^Content-Type: //Ip' "${h%.body}.headers" | tr -d '\r')
      if head -c 13 "$h" | grep -qi '^content-type:'; then ct=-; fi
      if verify "$h" "$ct" "$w/report" && grep -qF "$id" "$w/report"; then mdn=$h; break 2; fi
    done
    sleep 0.2
  done
  [ -n "$mdn" ] || { echo "FAIL $id no-async-mdn http=$code"; exit 1; }
else
  ct=$(sed -n 's/^content-type: //Ip' "$w/resp.headers" | tr -d '\r')
  verify "$w/resp.body" "$ct" "$w/report" || { echo "FAIL $id mdn-signature http=$code"; exit 1; }
fi
ms=$(( $(date +%s%3N) - start ))
disp=$(grep -i '^Disposition:' "$w/report" | head -1 | tr -d '\r' | sed 's/^[^;]*; *//')
got=$(grep -i '^Received-Content-MIC:' "$w/report" | head -1 | tr -d '\r' | sed 's/^[^:]*: *//; s/,.*//')
micok=no; [ "$got" = "$mic" ] && micok=yes
result=OK
case "$disp" in *processed*error*|*failed*) result=FAIL ;; esac
[ "$micok" = yes ] || result=FAIL
echo "$result $id disposition=\"$disp\" mic=$micok ms=$ms http=$code"
rm -rf "$w"
