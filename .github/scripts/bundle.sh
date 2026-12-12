#!/bin/sh
# Writes the files of a release that scripts/install.sh downloads, for the commit checked out:
#
#   .github/scripts/bundle.sh vX.Y.Z[-pre] <folder>
#
#   <folder>/libredi-X.Y.Z[-pre].tar.gz   the repository at HEAD (git archive), under libredi-X.Y.Z/
#   <folder>/install.sh                   scripts/install.sh at HEAD
#   <folder>/SHA256SUMS                   the SHA-256 of both, as sha256sum writes them
#
# The version is checked as image-tags.sh checks a tag. The archive is the same for the same commit
# and the same version of Git and gzip (no file times of the checkout, no gzip name or time).
# bundle.yml signs SHA256SUMS. Writes version=X.Y.Z[-pre] to GITHUB_OUTPUT when it is set.
set -eu

tag=${1:?usage: bundle.sh vX.Y.Z[-pre] <folder>}
out=${2:?usage: bundle.sh vX.Y.Z[-pre] <folder>}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)

# The version must be one a tag could have: the same rules as the images' tags.
GITHUB_REF="refs/tags/$tag" GITHUB_SHA=0000000000000000000000000000000000000000 \
  "$here/image-tags.sh" >/dev/null
version=${tag#v}

mkdir -p "$out"
[ -z "$(ls -A "$out")" ] || { echo "bundle: $out is not empty" >&2; exit 1; }
archive="libredi-$version.tar.gz"
# In two steps: a pipe would hide a failure of git behind gzip's success.
git -C "$root" archive --format=tar --prefix="libredi-$version/" --output="$out/libredi.tar" HEAD
gzip -9 -n -c "$out/libredi.tar" >"$out/$archive"
rm "$out/libredi.tar"
# What install.sh needs is in it.
tar -tzf "$out/$archive" | grep -qx "libredi-$version/compose.images.yaml" ||
  { echo "bundle: $archive has no compose.images.yaml" >&2; exit 1; }
git -C "$root" show HEAD:scripts/install.sh >"$out/install.sh"
(cd "$out" && sha256sum "$archive" install.sh >SHA256SUMS)

echo "version=$version" >>"${GITHUB_OUTPUT:-/dev/null}"
cat "$out/SHA256SUMS"
