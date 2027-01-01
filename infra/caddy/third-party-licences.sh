#!/bin/sh
# Prints the copyright notices and licences of the Go modules linked into the programs given, and of
# Go itself, which their licences ask to go with every copy (#649):
#
#   third-party-licences.sh <program>... > THIRD_PARTY_LICENSES.txt
#
# A step of the build of an image, on the programs it has just built: they name their modules. It
# fails on a module without a licence file, and on a licence that Libredi may not ship. It writes no
# file. The same script is in services/connectors, infra/caddy and infra/postgres, whose images are
# each built from their own folder (scripts/check-pins.sh compares them).
set -eu

[ $# -gt 0 ] || { echo "usage: third-party-licences.sh <program>..." >&2; exit 2; }
rule="================================================================================"

# What each program says of itself: a line `dep <module> <version> <sum>` per module, followed by
# `=> <module> <version> <sum>` when it is replaced; and `mod`, the module of the program, which has
# no sum when it is the one being built (ours).
programs=$(for program in "$@"; do go version -m "$program" || exit 1; done)
modules=$(printf '%s\n' "$programs" | awk '
  $1 == "=>" { wanted = $2 " " $3; next }
  wanted != "" { print wanted; wanted = "" }
  $1 == "dep" || ($1 == "mod" && $4 != "") { wanted = $2 " " $3 }
  END { if (wanted != "") print wanted }' | sort -u)
[ -n "$modules" ] || { echo "third-party-licences: no module found in $*" >&2; exit 1; }

# Licences whose terms an AGPL-3.0 program can meet: MIT, BSD, ISC, Apache-2.0, MPL-2.0, CC0-1.0.
allowed='Permission is hereby granted, free of charge|Redistribution and use in source and binary forms|Permission to use, copy, modify, and(/or)? distribute this software|Apache License,? Version 2\.0|Mozilla Public License,? [Vv]ersion 2\.0|CC0 1\.0 Universal'
# The titles of others, which a file with one of the above could also hold.
refused='GNU (LESSER |AFFERO |LIBRARY )?GENERAL PUBLIC LICENSE|Server Side Public License|Commons Clause|Business Source License'

# print_licence <folder> <name>: the licence and notice files of a module, whole. Each licence file
# must be one that Libredi may ship.
print_licence() {
  files=$(find "$1" -maxdepth 1 -type f \
    \( -iname '*licen[cs]e*' -o -iname '*copying*' -o -iname '*notice*' \) ! -name '*.go' ! -name '*.sh' | sort)
  licences=$(printf '%s\n' "$files" | grep -ivE '/[^/]*notice[^/]*$') || licences=""
  [ -n "$licences" ] || { echo "third-party-licences: $2 has no licence file" >&2; exit 1; }
  while IFS= read -r file; do
    words=$(tr -s '[:space:]' ' ' <"$file")
    if printf '%s' "$words" | grep -qE "$refused" || ! printf '%s' "$words" | grep -qE "$allowed"; then
      echo "third-party-licences: read $file, and add its licence here if Libredi may ship it" >&2
      exit 1
    fi
  done <<LICENCES
$licences
LICENCES
  printf '\n%s\n%s\n%s\n' "$rule" "$2" "$rule"
  while IFS= read -r file; do
    echo
    cat "$file"
    echo
  done <<FILES
$files
FILES
}

cat <<TEXT
Libredi is free software under the GNU Affero General Public License, version 3 only:
https://github.com/imapanda/libredi/blob/main/LICENSE

This image holds programs built with Go and these modules ($(printf '%s\n' "$modules" | grep -c .)), each under its own licence.
TEXT
print_licence "$(go env GOROOT)" "$(go env GOVERSION), the standard library and runtime of Go"
while read -r module version; do
  folder=$(go mod download -json "$module@$version" |
    sed -n 's/^[[:space:]]*"Dir": "\(.*\)",\{0,1\}$/\1/p')
  [ -n "$folder" ] || {
    echo "third-party-licences: $module $version is not in the module cache" >&2
    exit 1
  }
  print_licence "$folder" "$module $version
https://pkg.go.dev/$module@$version"
done <<MODULES
$modules
MODULES
