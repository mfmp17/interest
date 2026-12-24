#!/usr/bin/env bash
# Cross-compile the `fred.cash` CLI for both Mac architectures.
# Also emits legacy `interest` assets so cached/older installers keep working.
# Output goes to ./dist ready to upload to a GitHub Release.
set -euo pipefail

VERSION="${1:-dev}"
cd "$(dirname "$0")/cli"
mkdir -p ../dist

echo "Building fred.cash ${VERSION}..."

GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o ../dist/fred.cash_darwin_arm64 .
cp ../dist/fred.cash_darwin_arm64 ../dist/interest_darwin_arm64
echo "  ✓ fred.cash_darwin_arm64"
echo "  ✓ interest_darwin_arm64"

GOOS=darwin GOARCH=amd64 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o ../dist/fred.cash_darwin_amd64 .
cp ../dist/fred.cash_darwin_amd64 ../dist/interest_darwin_amd64
echo "  ✓ fred.cash_darwin_amd64"
echo "  ✓ interest_darwin_amd64"

(cd ../dist && shasum -a 256 fred.cash_darwin_* interest_darwin_* > SHA256SUMS)
echo "  ✓ SHA256SUMS (upload it with the binaries: the installer and updater refuse a release without it)"

echo "Done. Binaries in ./dist"
