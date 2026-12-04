#!/bin/sh
set -eu

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
version=0.7.1
case "$(uname -m)" in
  x86_64) arch=linux-amd64; checksum=eb172adf59f38d1e5a70ab177591356754ffaf9bebb84e0ca8b767dfb421dad7 ;;
  aarch64) arch=linux-arm64; checksum=ce3a0b985a8f91335a826c254b3a88736fd81afcdd08b58f6c749d2add6864b0 ;;
  *) echo 'Unsupported architecture for the pinned D2 gate' >&2; exit 1 ;;
esac
archive="d2-v$version-$arch.tar.gz"
curl -fsSL --retry 3 --connect-timeout 20 --max-time 180 \
  "https://github.com/terrastruct/d2/releases/download/v$version/$archive" -o "$work/$archive"
printf '%s  %s\n' "$checksum" "$work/$archive" | sha256sum -c -
tar -xzf "$work/$archive" -C "$work"
go build -mod=readonly -o "$work/cmdp-d2-import" ./cmd/cmdp-d2-import

scenario='pinned D2 renders Notes as comments and round-trips a public static export'
if ! CMDP_TEST_PINNED_D2=1 CMDP_D2_BINARY="$work/d2-v$version/bin/d2" \
  CMDP_D2_IMPORT_BINARY="$work/cmdp-d2-import" node --test --test-reporter=tap \
  --test-name-pattern="^${scenario}$" tests/api/assistant-deterministic-preview.test.mjs > "$work/result"; then
  cat "$work/result"
  exit 1
fi
grep -E "^ok [0-9]+ - ${scenario}$" "$work/result"
