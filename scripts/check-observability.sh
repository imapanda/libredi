#!/bin/sh
# Checks the Prometheus files of infra/observability with promtool: the alert rules (syntax, PromQL,
# templates of the annotations), their unit tests (alerts.test.yml), and the scrape configuration,
# with the rule files it loads. Nothing is started and nothing is reached: the DNS names of the
# scrape configuration are not resolved.
# Used by CI when infra/observability changes (.github/workflows/ci.yml), and by developers:
#
#   scripts/check-observability.sh
#
# promtool comes in the release of Prometheus, downloaded here at the version and with the checksum
# that are pinned below; it needs `curl` and `tar`. To update it, change PROMETHEUS_VERSION and the
# four checksums, taken from the sha256sums.txt of the release. PROMTOOL_BIN names a promtool to use
# instead, with no download and no check of its checksum.
set -eu

PROMETHEUS_VERSION=3.16.0
PROMETHEUS_SHA256_LINUX_AMD64=68727009472a2c02e1ff7f062fd5b3e637285bffc8fc2d340c76fb449d6e0f34
PROMETHEUS_SHA256_LINUX_ARM64=fd8571b8162f4020232d886f17340bcf92e1722985ae3b4c1d096157826c0fbe
PROMETHEUS_SHA256_DARWIN_AMD64=998fb3301c1d77452bdfc481f61353e2e4a3b16c97a6b725c2b7beee5464c8c2
PROMETHEUS_SHA256_DARWIN_ARM64=f7c71b553316f822bdd860a3ea527ebefb2f8e944e5b7dfd419ae2653cf3ba01

root=$(cd "$(dirname "$0")/.." && pwd)
config=$root/infra/observability/prometheus/prometheus.yml
rules=$root/infra/observability/prometheus/alerts.yml
tests=$root/infra/observability/prometheus/alerts.test.yml

if [ -n "${PROMTOOL_BIN:-}" ]; then
  promtool=$PROMTOOL_BIN
else
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) platform=linux-amd64 expected=$PROMETHEUS_SHA256_LINUX_AMD64 ;;
    Linux-aarch64 | Linux-arm64) platform=linux-arm64 expected=$PROMETHEUS_SHA256_LINUX_ARM64 ;;
    Darwin-x86_64) platform=darwin-amd64 expected=$PROMETHEUS_SHA256_DARWIN_AMD64 ;;
    Darwin-arm64) platform=darwin-arm64 expected=$PROMETHEUS_SHA256_DARWIN_ARM64 ;;
    *)
      echo "check-observability: no Prometheus $PROMETHEUS_VERSION is pinned for $(uname -s) $(uname -m); set PROMTOOL_BIN" >&2
      exit 2
      ;;
  esac
  for tool in curl tar; do
    command -v "$tool" >/dev/null 2>&1 || {
      echo "check-observability: $tool is needed" >&2
      exit 2
    }
  done
  name=prometheus-$PROMETHEUS_VERSION.$platform
  work=${RUNNER_TEMP:-${TMPDIR:-/tmp}}/libredi-$name
  promtool=$work/$name/promtool
  if [ ! -x "$promtool" ]; then
    mkdir -p "$work"
    curl --fail --silent --show-error --location --retry 3 --output "$work/$name.tar.gz" \
      "https://github.com/prometheus/prometheus/releases/download/v$PROMETHEUS_VERSION/$name.tar.gz"
    actual=$( (sha256sum "$work/$name.tar.gz" 2>/dev/null || shasum -a 256 "$work/$name.tar.gz") | cut -d ' ' -f 1)
    if [ "$actual" != "$expected" ]; then
      echo "check-observability: $name.tar.gz has the checksum $actual, expected $expected" >&2
      rm -f "$work/$name.tar.gz"
      exit 1
    fi
    tar -xzf "$work/$name.tar.gz" -C "$work" "$name/promtool"
    rm -f "$work/$name.tar.gz"
  fi
fi

"$promtool" check rules "$rules"
"$promtool" test rules "$tests"
# Also loads and checks the rule files that the configuration names.
"$promtool" check config "$config"
