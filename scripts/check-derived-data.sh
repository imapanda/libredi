#!/bin/sh
# Fails when Git tracks a file of the UN/EDIFACT directories, a registry built from them, or an X12 schema.
#
# The UN/ECE licence forbids distributing a modified directory, so the repository must hold no
# directory file and no registry generated from one (ADR 7). The registry generator writes its output
# on the operator's machine; the only registries in Git are the schema and the hand-written example in
# contracts/registry. The partner overrides of contracts/overrides name data elements too, but are
# rules of a partner and carry no directory text.
#
# Passing on the content of the X12 standard, rewritten or not, needs a licence too. An X12 schema
# (contracts/x12-schema) holds what its author took from it, so the only one in Git is the invented
# example of the contract; SEF files, which other tools use for the same, are refused everywhere. It
# sees a schema by its name, and in YAML, JSON and text files by its content: not in other kinds of files.
#
# This runs on every pull request (see ci.yml) and can be run by hand.
set -eu

cd "$(dirname "$0")/.."

found=$(mktemp)
trap 'rm -f "$found"' EXIT

# The tracked files, one on each line and as they are: without -z, Git quotes a name that holds a quote, a
# tab or a letter with an accent, and a pattern for the end of a name no longer matches.
tracked() {
  git ls-files -z | tr '\n\000' '?\n'
}

# 1. By name: the archive of a directory, its parts, its message files, its licence, a registry.
tracked | grep -E -i \
  -e '(^|/)d[0-9]{2}[a-c]\.zip$' \
  -e '(^|/)(ed|tr|id)(ed|cd|sd|md)(i[12])?\.(zip|[0-9]{2}[a-z])$' \
  -e '(^|/)(uncl|unsl)(-[12])?\.(zip|[0-9]{2}[a-z])$' \
  -e '_d\.[0-9]{2}[a-z]$' \
  -e '(^|/)licenagr\.txt$' \
  -e '\.registry\.json$' >>"$found" || true

# 2. By content, whatever the name: the licence and the title pages of the directory files.
# This script and its test name these phrases, so they are the only files left out.
git grep -I -l -i -F \
  -e 'Licence Agreement for the use of UN/EDIFACT' \
  -e 'UNITED NATIONS STANDARD MESSAGE' \
  -e 'UNITED NATIONS DIRECTORIES FOR ELECTRONIC DATA INTERCHANGE' \
  -- . ':(exclude)scripts/check-derived-data.sh' \
  ':(exclude)packages/registry/src/derived-data-guard.test.ts' >>"$found" || true

# 3. A registry built from UN/ECE files, or any registry outside the folder of the contract.
git grep -I -l -E '"kind" *: *"unece-directory"' -- '*.json' >>"$found" || true
git grep -I -l '"dataElements"' -- '*.json' ':(exclude)contracts/registry/*' \
  ':(exclude)contracts/overrides/*' >>"$found" || true

# 4. An X12 schema, by its name or by two keys that every one has, other than the invented example
# of the contract.
{
  tracked | grep -E -i -e '\.x12-schema\.(ya?ml|json)$' -e '\.sef$' || true
  git grep -I -l -E --all-match \
    -e "(^|[[:space:],{\"'])formatVersion[\"']?[[:space:]]*:" \
    -e "(^|[[:space:],{\"'])transactionSets[\"']?[[:space:]]*:" \
    -- ':(icase)*.json' ':(icase)*.jsonc' ':(icase)*.json5' ':(icase)*.yaml' ':(icase)*.yml' \
    ':(icase)*.txt' ':(exclude)contracts/x12-schema/x12-schema.schema.json' || true
} | grep -v -E '^contracts/x12-schema/examples/fictitious-orders\.x12-schema\.yaml$' >>"$found" || true

if [ -s "$found" ]; then
  {
    echo "UN/EDIFACT directory files, registries built from them and X12 schemas must not be committed (ADR 7):"
    sort -u "$found" | sed 's/^/  /'
    echo "Remove them from Git (git rm --cached) and keep them on your machine. See docs/registry-generator.md"
    echo "and contracts/x12-schema/README.md."
  } >&2
  exit 1
fi
echo "No UN/EDIFACT directory file, no generated registry and no X12 schema is tracked."
