#!/usr/bin/env bash
# Compiles and runs the standalone AppBadgeLedger/DisplayReset host tests with
# the macOS Foundation SDK. No xcodebuild, signing, archive or device is used.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
IOS_DIR="$(cd "$DIR/../.." && pwd)"
APPLE_DIR="$IOS_DIR/src-tauri/gen/apple"
BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/keel-app-badge-host-tests.XXXXXX")"
trap 'rm -rf "$BUILD_DIR"' EXIT

echo "== AppBadgeLedgerHostTest =="
/usr/bin/clang -fobjc-arc -fmodules -mmacosx-version-min=13.0 \
  -I "$APPLE_DIR/Shared" \
  "$DIR/AppBadgeLedgerHostTest.m" \
  "$APPLE_DIR/Shared/AppBadgeLedger.m" \
  -framework Foundation -framework CoreFoundation \
  -o "$BUILD_DIR/AppBadgeLedgerHostTest"
"$BUILD_DIR/AppBadgeLedgerHostTest"

echo "== AppBadgeDisplayResetHostTest =="
/usr/bin/clang -fobjc-arc -fmodules -mmacosx-version-min=13.0 \
  -I "$DIR/stubs" \
  -I "$APPLE_DIR/Shared" \
  -I "$APPLE_DIR/Sources/keel-ios" \
  "$DIR/AppBadgeDisplayResetHostTest.m" \
  "$APPLE_DIR/Sources/keel-ios/AppBadgeDisplayReset.m" \
  -framework Foundation \
  -o "$BUILD_DIR/AppBadgeDisplayResetHostTest"
"$BUILD_DIR/AppBadgeDisplayResetHostTest"
