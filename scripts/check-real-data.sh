#!/bin/sh
# Fails when what looks like real partner data is tracked by Git: a file of the shadow pilot
# (docs/pilot.md: its folders, its pilot file, its reports and its log of differences), or an
# EDIFACT interchange whose parties are not fictitious. The GLNs of the repository are all of the
# GS1 prefix 952, which is for examples: any other 13-digit party is taken for a real one.
#
#   scripts/check-real-data.sh            the files Git tracks (CI, on every pull request)
#   scripts/check-real-data.sh --staged   the files of the next commit, for a pre-commit hook:
#                                         ln -s ../../scripts/check-real-data.sh .git/hooks/pre-commit
#
# It names the files, never what they hold: its output is public in CI. It is the last guard, not
# the first: real data stays outside any checkout, and `libredi pilot` refuses to run in one.
set -eu

staged=""
case "${1:-}" in
  "") ;;
  --staged) staged=1 ;;
  *) echo "Usage: scripts/check-real-data.sh [--staged]" >&2; exit 2 ;;
esac
# As a hook, Git runs it from the top of the checkout, by the name of the hook.
[ "$(basename "$0")" != pre-commit ] || staged=1
cd "$(git rev-parse --show-toplevel)"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [ -n "$staged" ]; then
  git diff --cached --name-only --no-renames --diff-filter=ACM -z >"$work/files"
else
  git ls-files -z >"$work/files"
fi
[ -s "$work/files" ] || exit 0
found="$work/found"
: >"$found"

# 1. By name: the folders and the files of a pilot.
tr '\0' '\n' <"$work/files" | grep -E -i \
  -e '(^|/)(inbound|theirs|to-partners|shadow)/' \
  -e '(^|/)pilot\.ya?ml$' \
  -e '(^|/)differences\.(ya?ml|json)$' \
  -e '(^|/)reports/[0-9]{4}-[0-9]{2}-[0-9]{2}/' >>"$found" || true

# 2. By content, whatever the name: a party of an interchange (UNB, UNG, UCI, NAD) whose number is
# a GLN that is neither of the prefix 952 nor made of zeros. A segment may be on several lines and
# a file have one line only: read from the index, its line breaks taken out.
xargs -0 git grep --cached -I -l -z -E '(UNB|UNG|UCI|NAD).' -- <"$work/files" >"$work/candidates" 2>/dev/null || true
tr '\0' '\n' <"$work/candidates" | while IFS= read -r file; do
  if git show ":$file" | LC_ALL=C tr -d '\r\n' |
    LC_ALL=C grep -o -E "(UNB|UNG|UCI|NAD)[^A-Za-z0-9 ][^']{0,200}" |
    LC_ALL=C grep -o -E '(^|[^0-9])[0-9]{13}([^0-9]|$)' | LC_ALL=C grep -o -E '[0-9]{13}' |
    grep -v -E -q -e '^952' -e '^0000000'; then
    printf '%s\n' "$file"
  fi
done >>"$found"

if [ -s "$found" ]; then
  {
    echo "These files look like real partner data, which never goes in Git (docs/pilot.md#rules-for-real-data):"
    sort -u "$found" | sed 's/^/  /'
    if [ -n "$staged" ]; then
      echo "Take them out of the commit (git restore --staged <file>). Nothing was committed."
    else
      echo "If they are real, tell the maintainers in private at once (SECURITY.md): removing them in a later commit does not remove them from the history."
    fi
    echo "Fictitious parties have a GLN of the GS1 prefix 952."
  } >&2
  exit 1
fi
[ -n "$staged" ] || echo "No file of a pilot and no interchange between real parties is tracked."
