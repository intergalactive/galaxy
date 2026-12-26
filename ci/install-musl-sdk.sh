#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'galaxy-musl-sdk: %s\n' "$*" >&2
  exit 1
}

[[ $# == 3 ]] || fail 'usage: install-musl-sdk.sh VERSION RID INSTALL_DIR'
version=$1
rid=$2
dest=$3
[[ "$version" == 11.0.101 ]] || fail "no reviewed SDK checksum for version: $version"
# Microsoft release metadata: https://builds.dotnet.microsoft.com/dotnet/release-metadata/11.0/releases.json
case "$rid" in
  linux-musl-x64)
    checksum=8aed8ec9d564d796b3ba52c91ac964e84b77b62cab5679e4396c9c54c51d7bc39d143c0d8435838333372390bff9b1b0046017124758f9909b5f35eac8cbbf70 ;;
  linux-musl-arm64)
    checksum=9f1e33ceda1a4d63d702da171e1c4db1fbfaaa27f0603d2d46baf564455efd864806d2e5dc637653f44c1fe3e9142e25ff24c30f3a811b40ba4324e0123991df ;;
  *) fail "invalid native musl RID: $rid" ;;
esac
[[ "$dest" == /* ]] || fail 'install directory must be absolute'

mkdir -p "$dest"
staging="$dest/.galaxy-sdk-download"
mkdir -m 700 -- "$staging" || fail 'could not create SDK download directory'
trap 'rm -rf -- "$staging"' EXIT
archive="$staging/dotnet-sdk.tar.gz"
url="https://builds.dotnet.microsoft.com/dotnet/Sdk/$version/dotnet-sdk-$version-$rid.tar.gz"
if ! timeout -k 10 240 curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
  --connect-timeout 10 --max-time 120 --retry 5 --retry-all-errors --retry-delay 5 --retry-max-time 180 \
  --output "$archive" "$url"; then
  fail 'SDK archive download failed after retries'
fi
[[ -s "$archive" ]] || fail 'downloaded SDK archive is empty'
actual_hash=$(sha512sum "$archive") || fail 'could not compute SDK archive SHA-512'
[[ "${actual_hash%% *}" == "$checksum" ]] || fail "SDK archive SHA-512 mismatch for $rid"
timeout -k 10 120 tar -xzf "$archive" -C "$dest" || fail "SDK $version extraction failed for $rid"

export DOTNET_ROOT="$dest" DOTNET_CLI_UI_LANGUAGE=en-US LC_ALL=C
actual_version=$(timeout -k 5 15 "$dest/dotnet" --version) || fail 'installed dotnet could not report its SDK version'
[[ "$actual_version" == "$version" ]] || fail "expected SDK $version, got $actual_version"
info=$(timeout -k 5 15 "$dest/dotnet" --info) || fail 'installed dotnet could not report its runtime information'
actual_rid=$(awk '$1 == "RID:" { print $2; exit }' <<< "$info")
[[ "$actual_rid" == "$rid" ]] || fail "expected runtime RID $rid, got ${actual_rid:-unknown}"
printf '%s\n' "$info"
