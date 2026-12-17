#!/bin/sh
# Both shipped binaries must use the same module graph, not a prebuilt CLI.
set -eu
out=${1:?output directory required}
mkdir -p "$out"
export CGO_ENABLED=0
version=$(go list -mod=readonly -m -f '{{.Version}}' oss.terrastruct.com/d2)
go build -mod=readonly -trimpath -buildvcs=false -ldflags="-s -w -X oss.terrastruct.com/d2/lib/version.Version=$version" \
  -o "$out/d2" oss.terrastruct.com/d2
go build -mod=readonly -trimpath -buildvcs=false -ldflags="-s -w" \
  -o "$out/cmdp-d2-import" ./cmd/cmdp-d2-import
go mod verify
test "$("$out/d2" --version)" = "$version"

for binary in "$out/d2" "$out/cmdp-d2-import"; do
  go version -m "$binary" | awk '
    $1 == "dep" && $2 == "golang.org/x/net" { net = $3 }
    $1 == "dep" && $2 == "golang.org/x/image" { image = $3 }
    END {
      print "x/net:", net, "x/image:", image
      if (net != "v0.65.0" || image != "v0.49.0") exit 1
    }'
done
