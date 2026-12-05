#!/bin/sh
# Compares Libredi's EDIFACT engine with StAEDI (https://github.com/xlate/staedi, Apache-2.0), an
# independent reader in Java, on the sample corpus, the fixtures of the reference flows and the
# interchanges Libredi builds back from the corpus (#53). StAEDI runs in a pinned JDK image, without
# network; its jar comes from Maven Central and is checked against its SHA-256. A difference that
# packages/edifact/oracle/known-differences.json does not explain fails.
#
#   scripts/staedi-oracle.sh
set -eu

cd "$(dirname "$0")/.."

staedi_version=1.26.7
staedi_sha256=c4ad9a7ad43c8ecb81ac10f91a6739751226a67ea42ed5083fadcd46e92c45a3
staedi_url="https://repo1.maven.org/maven2/io/xlate/staedi/$staedi_version/staedi-$staedi_version.jar"
image="eclipse-temurin:25.0.4.1_1-jdk-noble@sha256:a9c5ddd386f629518bd500ecfabf7d1e5d32d7ffed735d5c3b1604ae92c830f4"

cache="${XDG_CACHE_HOME:-$HOME/.cache}/libredi"
jar="$cache/staedi-$staedi_version.jar"
work=$(mktemp -d "${TMPDIR:-/tmp}/libredi-staedi.XXXXXX")
trap 'rm -rf "$work"' EXIT

checked() {
  echo "$staedi_sha256  $1" | sha256sum --check --status 2>/dev/null
}
if ! checked "$jar"; then
  mkdir -p "$cache"
  curl --silent --show-error --fail --location --output "$jar.part" "$staedi_url"
  checked "$jar.part" || { echo "The StAEDI jar does not have the expected SHA-256" >&2; exit 1; }
  mv "$jar.part" "$jar"
fi

node packages/edifact/oracle/oracle.ts build "$work/built"

# The repository and the work folder are mounted at the same paths, so that the paths StAEDI
# prints are the ones the comparison reads.
docker run --rm --network none --user "$(id -u):$(id -g)" --entrypoint java \
  --env JAVA_TOOL_OPTIONS=-Duser.home=/tmp \
  --volume "$PWD:$PWD:ro" --volume "$work:$work" --volume "$cache:$cache:ro" --workdir "$PWD" \
  "$image" -cp "$jar" tools/staedi-oracle/Oracle.java samples/edifact examples/flows "$work/built" \
  >"$work/staedi.jsonl"

node packages/edifact/oracle/oracle.ts compare "$work/staedi.jsonl"
