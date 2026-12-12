#!/bin/sh
# Download the Claude Code release binary listed in a checksum registry, refuse
# to go on unless it hashes to the SHA256 written in that registry, and install
# it into <out-dir>.
#
# Usage: fetch-claude.sh <registry-file> <out-dir>
#   registry-file  docker/claude-sha256.txt: "<version> <x64|aarch64> <sha256>"
#                  lines; the first data line names the version to install.
#   out-dir        receives `claude` (mode 0755) and `claude-version`.
#
# Used by docker/Dockerfile in a throwaway build stage that has curl.
# CLAUDE_DOWNLOAD_BASE_URL (default: the official release host) and
# CLAUDE_FETCH_ARCH (default: from `uname -m`) exist so the script can be tested
# against a local fixture without the network.
set -eu

registry="${1:?usage: fetch-claude.sh <registry-file> <out-dir>}"
out="${2:?usage: fetch-claude.sh <registry-file> <out-dir>}"
base_url="${CLAUDE_DOWNLOAD_BASE_URL:-https://downloads.claude.ai/claude-code-releases}"

machine="${CLAUDE_FETCH_ARCH:-$(uname -m)}"
# `arch` names the registry entry, `platform` the release's directory.
case "$machine" in
  x86_64 | x64) arch=x64 platform=linux-x64 ;;
  aarch64 | arm64) arch=aarch64 platform=linux-arm64 ;;
  *) echo "fetch-claude: unsupported architecture: $machine" >&2; exit 1 ;;
esac

version="$(awk '$1 !~ /^#/ && NF == 3 { print $1; exit }' "$registry")"
expected="$(awk -v v="$version" -v a="$arch" '$1 == v && $2 == a { count++; hash = $3 } END { if (count > 1) exit 1; print hash }' "$registry")" \
  || { echo "fetch-claude: duplicate entry for claude '$version' on $arch in $registry" >&2; exit 1; }
if [ -z "$version" ] || [ -z "$expected" ]; then
  echo "fetch-claude: $registry has no entry for claude '$version' on $arch" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -r "$work"' EXIT

curl -fsSL -o "$work/claude" "$base_url/$version/$platform/claude"

if command -v sha256sum > /dev/null 2>&1; then
  actual="$(sha256sum "$work/claude" | awk '{ print $1 }')"
else
  actual="$(shasum -a 256 "$work/claude" | awk '{ print $1 }')"
fi
if [ "$actual" != "$expected" ]; then
  echo "fetch-claude: SHA256 mismatch for claude $version ($arch): expected $expected, got $actual; refusing to install" >&2
  exit 1
fi

mkdir -p "$out"
install -m 0755 "$work/claude" "$out/claude"
printf '%s\n' "$version" > "$out/claude-version"
