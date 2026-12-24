#!/usr/bin/env bash
# Release simulator acceptance package: injects the timestamp CFBundleVersion,
# builds the release configuration for the iOS simulator (production frontend,
# production messaging URL), verifies the product's version fields, freshness
# and usage descriptions, and always restores the tracked Info.plist afterwards
# (trap on EXIT, INT and TERM). Takes the shared build lock
# (scripts/ios-build-lock.sh) so it cannot race ios-archive.sh on the backup.
# The product Info.plist mtime must be >= the build start: a stale product from
# an earlier build carries the same yyMMddHHmm when re-run within the minute.
#
# Usage:
#   bash scripts/ios-sim-package.sh
#
# Product: src-tauri/gen/apple/build/arm64-sim/Keel.app
# Install on a booted simulator:
#   xcrun simctl install booted src-tauri/gen/apple/build/arm64-sim/Keel.app
#
# Same build-number rule as ios-archive.sh: CFBundleVersion=yyMMddHHmm (UTC).
# `tauri ios build` runs `xcrun agvtool new-version -all
# <bundle.iOS.bundleVersion>` right before xcodebuild archive (falling back to
# `version` when unset); the --config override passes the injected timestamp so
# agvtool does not rewrite CFBundleVersion back to tauri.conf.json's "1".
# Simulator builds never reach the exportArchive step, so no signing account or
# distribution profile is needed.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPTS="$ROOT/scripts"
APPLE_DIR="$ROOT/src-tauri/gen/apple"
PRODUCT="$APPLE_DIR/build/arm64-sim/Keel.app"
PRODUCT_PLIST="$PRODUCT/Info.plist"
PRODUCT_EXTENSION_PLIST="$PRODUCT/PlugIns/NotificationService.appex/Info.plist"
EXPECTED_SHORT_VERSION="$(node -e 'const fs=require("fs");process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version)' "$ROOT/src-tauri/tauri.conf.json")"

# shellcheck source=./ios-build-lock.sh
source "$SCRIPTS/ios-build-lock.sh"
acquire_build_lock

applied=0
apply_ok=0

on_exit() {
  local status=$? restore_status
  trap - EXIT
  if [ "$applied" -eq 1 ]; then
    applied=0
    if bash "$SCRIPTS/ios-build-number.sh" --restore >&2; then
      :
    else
      restore_status=$?
      if [ "$restore_status" -eq 3 ] && [ "$apply_ok" -eq 0 ]; then
        echo "keel-ios: nothing was injected; nothing to restore" >&2
      else
        echo "error: restoring the tracked Info.plist files failed; restore them before committing:" >&2
        echo "  git -C $APPLE_DIR checkout -- keel-ios_iOS/Info.plist NotificationService/Info.plist" >&2
        if [ "$status" -eq 0 ]; then
          status=1
        fi
      fi
    fi
  fi
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

[ -f "$APPLE_DIR/project.yml" ] || {
  echo "error: gen/apple is missing; run npx tauri ios init first" >&2
  exit 1
}
[ -f "$APPLE_DIR/keel-ios_iOS/Info.plist" ] || {
  echo "error: $APPLE_DIR/keel-ios_iOS/Info.plist is missing" >&2
  exit 1
}
[ -f "$APPLE_DIR/NotificationService/Info.plist" ] || {
  echo "error: $APPLE_DIR/NotificationService/Info.plist is missing" >&2
  exit 1
}

# From here on the tracked plist may hold a timestamp; the EXIT trap restores
# it even when the injection itself fails part-way.
applied=1
version="$(bash "$SCRIPTS/ios-build-number.sh" --apply --raw)"
apply_ok=1
echo "keel-ios: building release simulator package with CFBundleVersion=$version" >&2

version_config="$(printf '{"bundle":{"iOS":{"bundleVersion":"%s"}}}' "$version")"
build_start="$(date +%s)"
( cd "$ROOT" && npx tauri ios build --target aarch64-sim --ci --config "$version_config" ) 9>&-

[ -f "$PRODUCT_PLIST" ] || {
  echo "error: simulator product plist is missing: $PRODUCT_PLIST" >&2
  exit 1
}
product_mtime="$(/usr/bin/stat -f %m "$PRODUCT_PLIST" 2>/dev/null)" || product_mtime=""
case "$product_mtime" in
  ''|*[!0-9]*)
    echo "error: cannot read product plist mtime: $PRODUCT_PLIST" >&2
    exit 1
    ;;
esac
if [ "$product_mtime" -lt "$build_start" ]; then
  echo "error: simulator product was not rebuilt by this run: $PRODUCT_PLIST mtime $product_mtime < build start $build_start" >&2
  exit 1
fi
actual="$(/usr/bin/plutil -extract CFBundleVersion raw "$PRODUCT_PLIST" 2>/dev/null)" || actual=""
if [ "$actual" != "$version" ]; then
  echo "error: built CFBundleVersion ${actual:-<missing>} != injected $version ($PRODUCT_PLIST)" >&2
  exit 1
fi
short="$(/usr/bin/plutil -extract CFBundleShortVersionString raw "$PRODUCT_PLIST" 2>/dev/null)" || short=""
if [ "$short" != "$EXPECTED_SHORT_VERSION" ]; then
  echo "error: built CFBundleShortVersionString ${short:-<missing>} != $EXPECTED_SHORT_VERSION ($PRODUCT_PLIST)" >&2
  exit 1
fi
[ -f "$PRODUCT_EXTENSION_PLIST" ] || {
  echo "error: simulator NotificationService plist is missing: $PRODUCT_EXTENSION_PLIST" >&2
  exit 1
}
extension_actual="$(/usr/bin/plutil -extract CFBundleVersion raw "$PRODUCT_EXTENSION_PLIST" 2>/dev/null)" || extension_actual=""
if [ "$extension_actual" != "$version" ]; then
  echo "error: built NotificationService CFBundleVersion ${extension_actual:-<missing>} != injected $version ($PRODUCT_EXTENSION_PLIST)" >&2
  exit 1
fi
extension_short="$(/usr/bin/plutil -extract CFBundleShortVersionString raw "$PRODUCT_EXTENSION_PLIST" 2>/dev/null)" || extension_short=""
if [ "$extension_short" != "$short" ]; then
  echo "error: built NotificationService CFBundleShortVersionString ${extension_short:-<missing>} != $short ($PRODUCT_EXTENSION_PLIST)" >&2
  exit 1
fi
bash "$SCRIPTS/ios-plist-usage-check.sh" "$PRODUCT_PLIST" || exit 1
echo "keel-ios: verified simulator product app+extension version $short ($actual) at $PRODUCT" >&2
printf 'CFBundleShortVersionString=%s\nCFBundleVersion=%s\nPRODUCT=%s\n' "$short" "$actual" "$PRODUCT"
