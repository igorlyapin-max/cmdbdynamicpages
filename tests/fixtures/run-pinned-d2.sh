#!/bin/sh
set -eu

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
sh scripts/build-d2-tools.sh "$work"

scenario='pinned D2 renders Notes as comments and round-trips a public static export'
if ! CMDP_TEST_PINNED_D2=1 CMDP_D2_BINARY="$work/d2" \
  CMDP_D2_IMPORT_BINARY="$work/cmdp-d2-import" node --test --test-reporter=tap \
  --test-name-pattern="^${scenario}$" tests/api/assistant-deterministic-preview.test.mjs > "$work/result"; then
  cat "$work/result"
  exit 1
fi
grep -E "^ok [0-9]+ - ${scenario}$" "$work/result"
