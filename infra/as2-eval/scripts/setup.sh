#!/bin/sh
# Prepares ./run: test certificates (self-signed, made here, never real ones), the configuration the
# connectors would write for the gateway, and the test files. Run from infra/as2-eval, after
# `docker compose build` and with run/bin/as2-partner built (see README.md).
set -eu
cd "$(dirname "$0")/.."
TOOLS=libredi-as2-eval/tools:1
# The partners of scripts/partnerships.sh with a certificate of their own, then the ones of the
# security cases: `rotated` is one a partner is leaving, `expired` ended in 2025. `stranger` belongs to
# nobody, and the gateway does not have it.
PARTNERS="gosync goasync gosyncz goasyncz goslow openssl phase2 phase2a phase2z phase2az
  mendelson mendelsona mendelsonz mendelsonaz rotated expired"
PARTNERS=$(echo $PARTNERS)
mkdir -p run/certs run/files run/capture run/config/1/certificates run/exchange run/bin
chmod 777 run/certs run/files run/capture

# Certificates: RSA 2048, one year, for these tests only.
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD/run/certs:/out" -w /out "$TOOLS" sh -euc '
  for s in libredi libredi-old stranger '"$PARTNERS"'; do
    [ -f "$s.pem" ] && continue
    id=$(echo "$s" | tr a-z A-Z)
    dates="-days 365"
    [ "$s" != expired ] || dates="-not_before 20240101000000Z -not_after 20250101000000Z"
    openssl req -x509 -newkey rsa:2048 -nodes $dates -subj "/CN=$id AS2 test only/O=Libredi test" \
      -keyout "$s.key" -out "$s.pem" 2>/dev/null
  done
  chmod 644 ./*.key' # test keys, which the stations read under users of their own

# What the gateway reads: our two certificates with their keys, those of the partners, and who they are.
for s in libredi libredi-old; do cp "run/certs/$s.pem" "run/certs/$s.key" run/config/1/certificates/; done
for s in $PARTNERS; do cp "run/certs/$s.pem" run/config/1/certificates/; done
sh scripts/partnerships.sh > run/config/1/partnerships.xml
echo 1 > run/config/current

# A file for the measurements: random data of 50 MB.
[ -f run/files/50mb.bin ] || head -c 52428800 /dev/urandom > run/files/50mb.bin
echo "setup done"
