#!/bin/sh
# The tools that check the Helm chart (scripts/check-helm.sh, scripts/test-helm-install.sh), read by
# those scripts: helm_bin, kubeconform_bin, kind_bin and kubectl_bin print the path of a tool,
# downloaded once at the version and with the checksum pinned here. It needs `curl` and `tar`.
#
# To update one, change its version and its four checksums, taken from its release. HELM_BIN,
# KUBECONFORM_BIN, KIND_BIN and KUBECTL_BIN name a tool to use instead, with no download and no check
# of its checksum.

# A folder of the user's (not a name in a shared /tmp, which another user could fill first).
tools_cache=${RUNNER_TEMP:-${XDG_CACHE_HOME:-$HOME/.cache}}/libredi/tools

tools_platform=""
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) tools_platform=linux-amd64 ;;
  Linux-aarch64 | Linux-arm64) tools_platform=linux-arm64 ;;
  Darwin-x86_64) tools_platform=darwin-amd64 ;;
  Darwin-arm64) tools_platform=darwin-arm64 ;;
esac

# tools_get <name> <version> <url> <path of the binary in the archive, or "" when the file is the
# binary> <checksum of linux-amd64> <linux-arm64> <darwin-amd64> <darwin-arm64>
tools_get() {
  name=$1 version=$2 url=$3 inside=$4
  case "$tools_platform" in
    linux-amd64) expected=$5 ;;
    linux-arm64) expected=$6 ;;
    darwin-amd64) expected=$7 ;;
    darwin-arm64) expected=$8 ;;
    *) echo "no $name is pinned for $(uname -s) $(uname -m)" >&2; return 1 ;;
  esac
  folder=$tools_cache/$name-$version.$tools_platform
  binary=$folder/${inside:-$name}
  if [ ! -x "$binary" ]; then
    mkdir -p "$folder"
    download=$(mktemp "$folder/download.XXXXXX")
    curl --fail --silent --show-error --location --retry 3 --max-time 300 --output "$download" "$url" ||
      { rm -f "$download"; return 1; }
    if command -v sha256sum >/dev/null 2>&1; then
      found=$(sha256sum "$download")
    else
      found=$(shasum -a 256 "$download")
    fi
    if [ "${found%% *}" != "$expected" ]; then
      rm -f "$download"
      echo "the checksum of $url is ${found%% *}, not the pinned one" >&2
      return 1
    fi
    if [ -n "$inside" ]; then
      tar -xzf "$download" -C "$folder"
      rm -f "$download"
    else
      chmod +x "$download"
      mv "$download" "$binary"
    fi
  fi
  echo "$binary"
}

helm_bin() {
  if [ -n "${HELM_BIN:-}" ]; then echo "$HELM_BIN"; return; fi
  tools_get helm 4.3.3 "https://get.helm.sh/helm-v4.3.3-$tools_platform.tar.gz" "$tools_platform/helm" \
    6cdf79e68da335e67f615c89c9ff090ff4733dbfef5ee8fd5f93ffbdd7460656 \
    4df87b2eb63600185b960efb3eb16524e4cc50a0165555943639fae4ca462637 \
    5507653dc84c6df03802241446486777b421737ea15cf16f5bc59db8b31244fe \
    f9159afca8952e25e7fd4f9b74b07cb402b11a6c38c5366f930cfd2ef27f5462
}

kubeconform_bin() {
  if [ -n "${KUBECONFORM_BIN:-}" ]; then echo "$KUBECONFORM_BIN"; return; fi
  tools_get kubeconform 0.8.0 \
    "https://github.com/yannh/kubeconform/releases/download/v0.8.0/kubeconform-$tools_platform.tar.gz" kubeconform \
    9bc2bffbf71f261128533edaf912153948b7ff238f9a531ae6d34466ec287883 \
    1f53fc8e81258197a35e8603054162a5af1de8c5af13746c71ab680d9534ed87 \
    71dbc87ac9f24099a62b93570e65aa06312ba6ac8aea63b7f86e9d999edf5a92 \
    f84f4dfbebf4a6b0b230385fa065a39ea35e02608c2b50d025dcf64775a69d67
}

kind_bin() {
  if [ -n "${KIND_BIN:-}" ]; then echo "$KIND_BIN"; return; fi
  tools_get kind 0.33.0 \
    "https://github.com/kubernetes-sigs/kind/releases/download/v0.33.0/kind-$tools_platform" "" \
    aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d \
    20022bee6cfcd5086cb7234d218e3454e6090022f2a8f55d1fa7fcf42c3867a2 \
    5a99f26f57246dc9319dd294803313197a0f34d33c525b3ea8b655db5916ece0 \
    0c8c7dbe5e23594a198b786c4bc13dacc101fa6196b0cb0b23a1ca44e61f4b4f
}

kubectl_bin() {
  if [ -n "${KUBECTL_BIN:-}" ]; then echo "$KUBECTL_BIN"; return; fi
  tools_get kubectl 1.36.8 "https://dl.k8s.io/release/v1.36.8/bin/$(echo "$tools_platform" | tr - /)/kubectl" "" \
    ce77dd448bc306a1dee7b5913fa805b2dd1d6039340b8032b17be1b1c0c79f4d \
    3ad73beb978d0457a1f5368c79dd8bbc0b2205bce24ed74c7a14c305bb7b7beb \
    3266fe6a3af0e866d93ec3d81fe2d46b75469f673d03054911918f9f2e7623fd \
    b25a51b25b06b80e594916ed7eea9011db3847f10cd12e1c9bf7010084961fb8
}
