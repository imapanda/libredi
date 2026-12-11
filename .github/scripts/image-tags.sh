#!/bin/sh
# Prints the tags that images.yml gives the images it publishes, one per line, for the Git ref the
# workflow runs for (GITHUB_REF, GITHUB_SHA):
#
#   refs/heads/main              sha-<the first 7 characters of the commit>, edge
#   refs/tags/vX.Y.Z             X.Y.Z, X.Y, X (not when X is 0), latest
#   refs/tags/vX.Y.Z-<pre>       X.Y.Z-<pre> only: a pre-release moves no other tag
#
# The first tag is the one of this commit or version alone: the image is created under it, signed
# and attested, and only then do the others (which move from one image to the next) point to it.
# Any other ref, or a tag that is not a semantic version, fails: nothing is published under a name
# nobody chose. images.yml runs it before it builds anything. Tested by test-image-tags.sh.
set -eu

ref=${GITHUB_REF:?GITHUB_REF is not set}
sha=${GITHUB_SHA:?GITHUB_SHA is not set}

case "$ref" in
  refs/heads/main)
    case "$sha" in
      *[!0-9a-f]*) sha= ;; # also a newline: grep would read it line by line
    esac
    if ! printf '%s\n' "$sha" | grep -Eq '^[0-9a-f]{40}$'; then
      echo "image-tags: GITHUB_SHA '$sha' is not a commit" >&2
      exit 1
    fi
    echo "sha-$(printf '%s' "$sha" | cut -c 1-7)"
    echo edge
    ;;
  refs/tags/v*)
    version=${ref#refs/tags/v}
    # Semantic Versioning 2.0.0 without build metadata ('+' cannot be in a Docker tag).
    number='(0|[1-9][0-9]*)'
    identifier='(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)'
    case "$version" in
      *[!0-9A-Za-z.-]* | "")
        echo "image-tags: the tag v$version is not vX.Y.Z or vX.Y.Z-<pre-release>" >&2
        exit 1
        ;;
    esac
    if ! printf '%s\n' "$version" |
      grep -Eq "^$number\\.$number\\.$number(-$identifier(\\.$identifier)*)?\$"; then
      echo "image-tags: the tag v$version is not vX.Y.Z or vX.Y.Z-<pre-release>" >&2
      exit 1
    fi
    if [ ${#version} -gt 128 ]; then
      echo "image-tags: the tag v$version is longer than a Docker tag may be" >&2
      exit 1
    fi
    echo "$version"
    case "$version" in
      *-*) ;; # a pre-release: only its own tag
      *)
        major=${version%%.*}
        minor=${version#*.}
        minor=${minor%%.*}
        echo "$major.$minor"
        [ "$major" = 0 ] || echo "$major"
        echo latest
        ;;
    esac
    ;;
  *)
    echo "image-tags: nothing is published for $ref" >&2
    exit 1
    ;;
esac
