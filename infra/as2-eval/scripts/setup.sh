#!/bin/sh
# Prepares ./run: test certificates (self-signed, made here, never real ones), the
# keystore and configuration of OpenAS2, and the test files. Run from infra/as2-eval,
# after `docker compose build` and with run/bin/as2-interop built (see README.md).
set -eu
cd "$(dirname "$0")/.."
TOOLS=libredi-as2-eval/tools:1
OAS2=libredi-as2-eval/openas2:4.15.0
PARTNERS="gosync goasync gosyncz goasyncz goslow openssl"
mkdir -p run/certs run/files run/capture run/oas2-config run/oas2-data run/bin
chmod 777 run/certs run/files run/capture run/oas2-config run/oas2-data
U="$(id -u):$(id -g)"

# Certificates: RSA 2048, one year, for these tests only.
docker run --rm -u "$U" -v "$PWD/run/certs:/out" -w /out "$TOOLS" sh -euc '
  for s in libredi '"$PARTNERS"'; do
    [ -f "$s.pem" ] && continue
    id=$(echo "$s" | tr a-z A-Z)
    openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=$id AS2 test only/O=Libredi test" \
      -keyout "$s.key" -out "$s.pem" 2>/dev/null
  done
  openssl pkcs12 -export -inkey libredi.key -in libredi.pem -name libredi -passout pass:testas2 -out libredi.p12'

# OpenAS2's configuration: its template, then our keystore, partnerships and properties.
docker run --rm -u "$U" -v "$PWD/run/oas2-config:/cfg" --entrypoint sh "$OAS2" -c 'cp -a /opt/openas2/config_template/. /cfg/'
docker run --rm -u "$U" -v "$PWD/run/oas2-config:/cfg" -v "$PWD/run/certs:/certs:ro" --entrypoint sh "$OAS2" -euc '
  rm -f /cfg/as2_certs.p12
  keytool -importkeystore -noprompt -srckeystore /certs/libredi.p12 -srcstoretype PKCS12 -srcstorepass testas2 \
    -destkeystore /cfg/as2_certs.p12 -deststoretype PKCS12 -deststorepass testas2 >/dev/null
  for s in '"$PARTNERS"'; do
    keytool -importcert -noprompt -alias "$s" -file "/certs/$s.pem" -keystore /cfg/as2_certs.p12 \
      -storetype PKCS12 -storepass testas2 >/dev/null
  done'
cp config/openas2.properties run/oas2-config/openas2.properties
sh scripts/partnerships.sh > run/oas2-config/partnerships.xml

# Test files: synthetic EDIFACT-like content, and random data of 1 MB and 50 MB.
python3 - <<'PY'
import os
os.makedirs("run/files", exist_ok=True)
line = "UNH+1+ORDERS:D:96A:UN'BGM+220+PO-TEST+9'DTM+137:20261204:102'NAD+BY+++TEST BUYER'UNT+5+1'\n"
open("run/files/order.edi", "w").write(line * 20)
for name, size in (("1mb.bin", 1 << 20), ("50mb.bin", 50 << 20)):
    path = os.path.join("run/files", name)
    if not os.path.exists(path):
        with open(path, "wb") as f:
            f.write(os.urandom(size))
PY
echo "setup done"
