#!/bin/sh
# Checks the invoices that packages/einvoice writes (UBL 2.1 and CII D16B, for each fixture, the
# canonical example and the INVOIC fixtures of the reference flows with an e-invoice format), in a JDK
# image pinned by digest, without network:
#
# 1. against their XML Schemas: UBL 2.1 from OASIS, and CII D16B as published with the EN 16931
#    artefacts, with the validator of the JDK (packages/einvoice/scripts/XsdCheck.java);
# 2. against the official EN 16931 validation artefacts of the European Commission
#    (https://github.com/ConnectingEurope/eInvoicing-EN16931, EUPL-1.2): their Schematron, compiled
#    to XSLT, run with Saxon-HE (MPL-2.0).
#
# The downloads are checked against their SHA-256 and cached; nothing of them is committed.
#
#   scripts/en16931-validate.sh
#   EN16931_RANDOM=2000 EN16931_SEED=7 scripts/en16931-validate.sh   # more random invoices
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

fetch https://docs.oasis-open.org/ubl/os-UBL-2.1/UBL-2.1.zip UBL-2.1.zip \
  60b80d76394a8a2add90723ecb8e0e2e9d826775de9749df37a72d60703f86ed
# The CII schemas, without the code lists (the Schematron checks those), at the commit of the tag.
cii="https://raw.githubusercontent.com/ConnectingEurope/eInvoicing-EN16931/6e35e0ab8b09eb183f7d84b282e24ef95f9f5715/cii/schema/D16B%20SCRDM%20(Subset)/uncoupled%20clm/CII/uncefact/data/standard"
fetch "$cii/CrossIndustryInvoice_100pD16B.xsd" CrossIndustryInvoice_100pD16B.xsd \
  b9798aafcba039d0630f0015ffae5092a1758bf924d19d97b6bf0bf9d95f22a0
fetch "$cii/CrossIndustryInvoice_QualifiedDataType_100pD16B.xsd" CrossIndustryInvoice_QualifiedDataType_100pD16B.xsd \
  a39e0662c31fbdca22237118d6b6bbfa16f69efbd1ee5b23787366349c5b924d
fetch "$cii/CrossIndustryInvoice_ReusableAggregateBusinessInformationEntity_100pD16B.xsd" \
  CrossIndustryInvoice_ReusableAggregateBusinessInformationEntity_100pD16B.xsd \
  cc682d67791ffe16c45320619ff089a1c8f3ad22691fc426e4056f2e67909fe0
fetch "$cii/CrossIndustryInvoice_UnqualifiedDataType_100pD16B.xsd" CrossIndustryInvoice_UnqualifiedDataType_100pD16B.xsd \
  5d4ce8a6445caa4b7691f6fba6ad08e312e6a853cd3a422666d121ee2d13ef8c

unzip -q -o "$cache/UBL-2.1.zip" 'xsd/*' -d "$work/ubl-xsd"
unzip -q -o -j "$cache/en16931-ubl-$artefacts.zip" xslt/EN16931-UBL-validation.xslt -d "$work"
unzip -q -o -j "$cache/en16931-cii-$artefacts.zip" xslt/EN16931-CII-validation.xslt -d "$work"

echo "Codes:"
node packages/einvoice/scripts/check-codes.ts "$work/EN16931-UBL-validation.xslt"
node packages/einvoice/scripts/write-examples.ts "$work/out"
node packages/cli/scripts/write-einvoices.ts "$work/out"
# Random invoices that the checks of the package accept: the official rules must accept them too.
node packages/einvoice/scripts/write-random.ts "$work/out" "${EN16931_RANDOM:-150}" "${EN16931_SEED:-16931}"
# Invoices that break one rule each: the official rules must refuse them for the same one.
node packages/einvoice/scripts/write-broken.ts "$work/out"

java() {
  docker run --rm --network none --user "$(id -u):$(id -g)" --entrypoint java \
    --volume "$work:$work" --volume "$cache:$cache:ro" --volume "$PWD/packages/einvoice/scripts:/scripts:ro" \
    "$image" "$@"
}

echo "XML Schemas:"
# A credit note is another document in UBL, with its own schema.
invoices=$(grep -L '<CreditNote ' "$work/out/ubl"/*.xml | sort) || true
credit_notes=$(grep -l '<CreditNote ' "$work/out/ubl"/*.xml | sort) || true
# shellcheck disable=SC2086 # one argument per file
java /scripts/XsdCheck.java "$work/ubl-xsd/xsd/maindoc/UBL-Invoice-2.1.xsd" $invoices
# shellcheck disable=SC2086
java /scripts/XsdCheck.java "$work/ubl-xsd/xsd/maindoc/UBL-CreditNote-2.1.xsd" $credit_notes
# shellcheck disable=SC2046,SC2086
java /scripts/XsdCheck.java "$cache/CrossIndustryInvoice_100pD16B.xsd" $(find "$work/out/cii" -name '*.xml' | sort)

# Every file of a syntax in one run, so that the rules are compiled once: Saxon writes the report of
# <name>.xml as <name>.xml in the other folder.
for syntax in ubl cii broken-ubl broken-cii; do
  upper=$(echo "${syntax#broken-}" | tr '[:lower:]' '[:upper:]')
  mkdir "$work/reports-$syntax"
  java -cp "$cache/Saxon-HE-12.9.jar:$cache/xmlresolver-5.3.3.jar:$cache/xmlresolver-5.3.3-data.jar" \
    net.sf.saxon.Transform -s:"$work/out/$syntax" -xsl:"$work/EN16931-$upper-validation.xslt" -o:"$work/reports-$syntax"
  for file in "$work/out/$syntax"/*.xml; do
    name=$(basename "$file" .xml)
    # A file without its report was not checked.
    mv "$work/reports-$syntax/$name.xml" "$work/out/$syntax/$name.svrl"
  done
done

node packages/einvoice/scripts/check-reports.ts "$work/out"
