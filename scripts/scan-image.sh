#!/bin/sh
# Scans the image of one service for known vulnerabilities with Grype, and fails when it holds a high
# or critical one that a newer package fixes. Nothing is pushed or published: the image is built
# (when it is not there yet), or pulled when a reference is given, and read on this machine. Used by
# CI, on pull requests (ci.yml) and every week on the published images
# (.github/workflows/image-scan.yml), and by developers:
#
#   scripts/scan-image.sh api|worker|translator|mcp|web|connectors|postgres|proxy|as2-gateway [<image>]
#
# <image> is a published image to pull and scan instead of a local build, for example
# ghcr.io/imapanda/libredi-api:edge.
#
# The image is the one that scripts/smoke-image.sh builds and tests (libredi/<service>:smoke), so
# that CI scans what it has just run; the PostgreSQL image of infra/postgres, the reverse proxy
# (Caddy, infra/caddy) and the AS2 gateway (OpenAS2, infra/as2-gateway) are built as
# libredi/postgres:scan, libredi/proxy:scan and libredi/as2-gateway:scan. The table of findings goes to the standard output and, in GitHub Actions, to
# the summary of the job. A finding with no fix yet is listed and does not fail the build: nobody can
# act on it. One that is wrong for us, or that waits for a base image, goes in .grype.yaml with a reason
# and a date to look at it again.
#
# Grype is downloaded here, at the version and with the checksum that are pinned below. It needs
# `docker` (to build and to read the image) and `jq`. Its database of vulnerabilities is the one of
# the day: the same image can pass on Friday and fail on Monday, which is the point of the weekly run.
# GRYPE_BIN names a Grype to use instead, with no download and no check of its checksum: it is for the
# tests of this script, which give it a stand-in.
set -eu

GRYPE_VERSION=0.122.1
GRYPE_SHA256_LINUX_AMD64=f1ba7e2917ee1395618de20a98da0aa7c0fb1788927797651047c50502a37538
GRYPE_SHA256_LINUX_ARM64=819e5be3d9516432fedb7b6b56df7306c3a16607606dfc05826eefbb00e471da
GRYPE_SHA256_DARWIN_AMD64=8063aef11b52e6da342068aa6980e92f40b28849eff990c8375a0a8e6b6dfbc5
GRYPE_SHA256_DARWIN_ARM64=8bbb3c01695d1e954875cf9f7403c5d3cdb652caf763867955fad520e3cd6c00

usage="usage: scripts/scan-image.sh api|worker|translator|mcp|web|connectors|postgres|proxy|as2-gateway [<image>]"
service=${1:?$usage}
published=${2:-}
root=$(cd "$(dirname "$0")/.." && pwd)

case "$service" in
  api | worker | translator | mcp | web | connectors) tag="libredi/$service:smoke" ;;
  postgres) tag="libredi/postgres:scan" ;;
  proxy) tag="libredi/proxy:scan" ;;
  as2-gateway) tag="libredi/as2-gateway:scan" ;;
  *)
    echo "unknown service: $service" >&2
    exit 2
    ;;
esac

for tool in docker jq curl; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "scan-image: $tool is needed" >&2
    exit 2
  }
done

if [ -n "$published" ]; then
  # A registry, a repository and a tag or a digest: nothing that a shell or Grype would read as more.
  case "$published" in
    *[!A-Za-z0-9./_:@-]* | -* | "")
      echo "scan-image: '$published' is not an image reference" >&2
      exit 2
      ;;
  esac
  tag=$published
  docker pull --quiet "$tag" >/dev/null
# The image that the smoke test built, or else the same build.
elif ! docker image inspect "$tag" >/dev/null 2>&1; then
  case "$service" in
    connectors) docker build --tag "$tag" "$root/services/connectors" ;;
    postgres) docker build --tag "$tag" "$root/infra/postgres" ;;
    proxy) docker build --tag "$tag" "$root/infra/caddy" ;;
    as2-gateway) docker build --tag "$tag" "$root/infra/as2-gateway" ;;
    *) docker build --tag "$tag" --file "$root/services/$service/Dockerfile" "$root" ;;
  esac
fi

# --- Grype, at the pinned version, checked against the pinned checksum -----------------------

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=linux_amd64 expected=$GRYPE_SHA256_LINUX_AMD64 ;;
  Linux-aarch64 | Linux-arm64) platform=linux_arm64 expected=$GRYPE_SHA256_LINUX_ARM64 ;;
  Darwin-x86_64) platform=darwin_amd64 expected=$GRYPE_SHA256_DARWIN_AMD64 ;;
  Darwin-arm64) platform=darwin_arm64 expected=$GRYPE_SHA256_DARWIN_ARM64 ;;
  *)
    if [ -z "${GRYPE_BIN:-}" ]; then
      echo "scan-image: no Grype $GRYPE_VERSION is pinned for $(uname -s) $(uname -m)" >&2
      exit 2
    fi
    platform=other expected=
    ;;
esac
work=${RUNNER_TEMP:-${TMPDIR:-/tmp}}/libredi-grype-$GRYPE_VERSION-$platform
mkdir -p "$work"
if [ -n "${GRYPE_BIN:-}" ]; then
  grype=$GRYPE_BIN
else
  grype=$work/grype
  if [ ! -x "$grype" ]; then
    archive="grype_${GRYPE_VERSION}_$platform.tar.gz"
    curl --fail --silent --show-error --location --retry 3 --output "$work/$archive" \
      "https://github.com/anchore/grype/releases/download/v$GRYPE_VERSION/$archive"
    actual=$( (sha256sum "$work/$archive" 2>/dev/null || shasum -a 256 "$work/$archive") | cut -d ' ' -f 1)
    if [ "$actual" != "$expected" ]; then
      echo "scan-image: $archive has the checksum $actual, expected $expected" >&2
      rm -f "$work/$archive"
      exit 1
    fi
    tar -xzf "$work/$archive" -C "$work" grype
  fi
fi

# --- The scan ---------------------------------------------------------------------------------

findings="$work/$service-findings.json"
cd "$root" # .grype.yaml is read from here
GRYPE_CHECK_FOR_APP_UPDATE=false "$grype" "docker:$tag" --output json --file "$findings" --quiet

# What there is, by severity, and what must be acted on: high or critical, with a fix.
fixable='[.matches[] | select((.vulnerability.severity == "High" or .vulnerability.severity == "Critical") and .vulnerability.fix.state == "fixed")]'
to_fix=$(jq "$fixable | length" "$findings")
{
  echo "### Image ${published:-libredi/$service}"
  echo
  echo "Scanned with Grype $GRYPE_VERSION, database of $(jq -r '.descriptor.db.status.built // "unknown"' "$findings" | cut -c 1-10)."
  echo
  echo "| Severity | Found | With a fix |"
  echo "| --- | ---: | ---: |"
  for severity in Critical High Medium Low Negligible Unknown; do
    jq -r --arg s "$severity" '[.matches[] | select(.vulnerability.severity == $s)] as $all
      | "| \($s) | \($all | length) | \([$all[] | select(.vulnerability.fix.state == "fixed")] | length) |"' "$findings"
  done
  echo
  ignored=$(jq '.ignoredMatches // [] | length' "$findings")
  [ "$ignored" -eq 0 ] || echo "$ignored finding(s) are ignored by .grype.yaml."
  if [ "$to_fix" -eq 0 ]; then
    echo "**No high or critical vulnerability with a fix.**"
  else
    echo "**$to_fix high or critical vulnerabilities have a fix:**"
    echo
    echo "| Package | Version | Vulnerability | Severity | Fixed in |"
    echo "| --- | --- | --- | --- | --- |"
    jq -r "$fixable | sort_by(.vulnerability.severity, .artifact.name)[]
      | \"| \(.artifact.name) | \(.artifact.version) | [\(.vulnerability.id)](\(.vulnerability.dataSource // \"\")) | \(.vulnerability.severity) | \(.vulnerability.fix.versions | join(\", \")) |\"" "$findings"
  fi
  echo
} | {
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then tee -a "$GITHUB_STEP_SUMMARY"; else cat; fi
}

if [ "$to_fix" -ne 0 ]; then
  echo "scan-image: $service has $to_fix high or critical vulnerabilities that a newer package fixes." >&2
  echo "Update the package or the base image; if it cannot be, say why in .grype.yaml." >&2
  exit 1
fi
