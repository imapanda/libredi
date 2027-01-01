#!/bin/sh
# Checks with openssl every message the gateway sent to the OPENSSL partner (stored by the
# capture server): decrypts it, verifies the LIBREDI signature, uncompresses it, and
# compares the content with the file of the same name in /files.
set -eu
crlf() { printf '%s\r\n' "$@"; }
headless() { awk 'BEGIN{b=0} b{print; next} /^\r?$/{b=1}' ORS='' RS='\n' "$1"; }
for body in /capture/*-msg.body; do
  [ -e "$body" ] || continue
  w=$(mktemp -d)
  hdr=${body%.body}.headers
  id=$(sed -n 's/^Message-I[Dd]: //p' "$hdr" | tr -d '\r')
  openssl cms -decrypt -binary -inform DER -in "$body" -recip /certs/openssl.pem -inkey /certs/openssl.key \
    -out "$w/signed" 2>"$w/err" || { echo "FAIL $id decrypt"; continue; }
  smimesplit.py "$w/signed" - "$w/part" "$w/sig.der" 2>"$w/err" &&
    openssl cms -verify -binary -inform DER -in "$w/sig.der" -content "$w/part" -certfile /certs/libredi.pem -CAfile /certs/libredi.pem \
      -purpose any -out "$w/entity" 2>"$w/err" || { echo "FAIL $id signature"; continue; }
  if grep -qi 'compressed-data' "$w/entity"; then
    python3 -c 'import sys;d=open(sys.argv[1],"rb").read();i=d.find(b"\r\n\r\n");sys.stdout.buffer.write(d[i+4:])' "$w/entity" > "$w/z.der"
    cmszlib.py uncompress "$w/z.der" "$w/entity" 2>"$w/err" || { echo "FAIL $id uncompress"; continue; }
    z=yes
  else z=no; fi
  python3 -c 'import sys;d=open(sys.argv[1],"rb").read();i=d.find(b"\r\n\r\n");sys.stdout.buffer.write(d[i+4:])' "$w/entity" > "$w/content"
  name=$(python3 -c 'import re,sys;d=open(sys.argv[1],"rb").read();h=d[:d.find(b"\r\n\r\n")].decode("latin-1");m=re.search(r"filename=\"?([^\";\r\n]+)",h);print(m.group(1) if m else "")' "$w/entity")
  if [ -f "/files/$name" ] && cmp -s "$w/content" "/files/$name"; then
    echo "OK $id file=$name compressed=$z size=$(wc -c < "$w/content")"
  else
    echo "FAIL $id file=$name content-differs"
  fi
  rm -rf "$w"
done
