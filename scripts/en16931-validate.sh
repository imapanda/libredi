#!/bin/sh
# Checks the invoices that packages/einvoice writes (UBL 2.1 and CII D16B, for each fixture and the
# canonical example) against the official EN 16931 validation artefacts of the European Commission
# (https://github.com/ConnectingEurope/eInvoicing-EN16931, EUPL-1.2): their Schematron, compiled to
# XSLT, run with Saxon-HE (MPL-2.0) in a JDK image pinned by digest, without network. The
# downloads are checked against their SHA-256 and cached; nothing of them is committed.
#
#   scripts/en16931-validate.sh
set -eu

cd "$(dirname "$0")/.."

artefacts=1.3.17
image="eclipse-temurin:25.0.4.1_1-jdk-noble@sha256:a9c5ddd386f629518bd500ecfabf7d1e5d32d7ffed735d5c3b1604ae92c830f4"
maven=https://repo1.maven.org/maven2
github="https://github.com/ConnectingEurope/eInvoicing-EN16931/releases/download/validation-$artefacts"

cache="${XDG_CACHE_HOME:-$HOME/.cache}/libredi/en16931"
work=$(mktemp -d "${TMPDIR:-/tmp}/libredi-en16931.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$cache"

# fetch <url> <file> <sha256>
fetch() {
  if ! echo "$3  $cache/$2" | sha256sum --check --status 2>/dev/null; then
    curl --silent --show-error --fail --location --output "$cache/$2.part" "$1"
    echo "$3  $cache/$2.part" | sha256sum --check --status || { echo "$2 does not have the expected SHA-256" >&2; exit 1; }
    mv "$cache/$2.part" "$cache/$2"
  fi
}
fetch "$maven/net/sf/saxon/Saxon-HE/12.9/Saxon-HE-12.9.jar" Saxon-HE-12.9.jar \
  8f3a9216a537367132293eacbba9df062eace8f8b16a184af59e2e4839d4cd41
fetch "$maven/org/xmlresolver/xmlresolver/5.3.3/xmlresolver-5.3.3.jar" xmlresolver-5.3.3.jar \
  1fe4d5b92f708dcdb82dbce12919e0171e6b5ca62c6dca6220483625098feb5f
fetch "$maven/org/xmlresolver/xmlresolver/5.3.3/xmlresolver-5.3.3-data.jar" xmlresolver-5.3.3-data.jar \
  b0c487ad2f3e558be8d829c916d2458d10aca6a5bafa7a4d0524b70845e48a5c
fetch "$github/en16931-ubl-$artefacts.zip" "en16931-ubl-$artefacts.zip" \
  bf02a0e3f6cbe692a4a28e70be7bdcaded5612b4169b543e13d6cb4f33c29e92
fetch "$github/en16931-cii-$artefacts.zip" "en16931-cii-$artefacts.zip" \
  e5f3235824b6b38454b1d54cf3f14e01efb5b33971fbefc4e64997d0ef619e89

unzip -q -o -j "$cache/en16931-ubl-$artefacts.zip" xslt/EN16931-UBL-validation.xslt -d "$work"
unzip -q -o -j "$cache/en16931-cii-$artefacts.zip" xslt/EN16931-CII-validation.xslt -d "$work"

node packages/einvoice/scripts/write-examples.ts "$work/out"

for syntax in ubl cii; do
  upper=$(echo "$syntax" | tr '[:lower:]' '[:upper:]')
  for file in "$work/out/$syntax"/*.xml; do
    docker run --rm --network none --user "$(id -u):$(id -g)" --entrypoint java \
      --volume "$work:$work" --volume "$cache:$cache:ro" "$image" \
      -cp "$cache/Saxon-HE-12.9.jar:$cache/xmlresolver-5.3.3.jar:$cache/xmlresolver-5.3.3-data.jar" \
      net.sf.saxon.Transform -s:"$file" -xsl:"$work/EN16931-$upper-validation.xslt" -o:"${file%.xml}.svrl"
  done
done

node packages/einvoice/scripts/check-reports.ts "$work/out"
