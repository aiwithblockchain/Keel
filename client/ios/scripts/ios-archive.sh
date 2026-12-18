#!/usr/bin/env bash
# Store archive wrapper: injects the timestamp CFBundleVersion, archives the
# release configuration against production, verifies the archived product
# carries the injected build number, and always restores the tracked
# Info.plist afterwards (trap on EXIT, INT and TERM).
#
# Usage:
#   bash scripts/ios-archive.sh                                  # App Store / TestFlight export
#   bash scripts/ios-archive.sh --export-method debugging        # local device IPA (development signing)
#
# `--export-method` accepts app-store-connect (default) or debugging. Both use
# the release configuration and the production messaging URL; only the export
# step differs. app-store-connect needs an App Store distribution certificate
# and account (export fails without them); debugging exports a development-
# signed IPA, and the archived `.app` itself is also installable with devicectl
# because its embedded development profile lists the test devices. A
# `debugging` IPA still talks to production: local test devices only, never
# hand it out.
#
# Steps:
# 1. If `src-tauri/gen/apple` is missing, run `npx tauri ios init` once. An
#    existing project is never re-initialized: init overwrites committed
#    gen/apple edits (entitlements, this project's Info.plist).
# 2. `scripts/ios-build-number.sh --apply` → CFBundleVersion=yyMMddHHmm (UTC).
# 3. `npx tauri ios build --target aarch64 --ci --export-method <method>
#    --config '{"bundle":{"iOS":{"bundleVersion":"<version>"}}}'` — release
#    configuration and the production messaging URL, both enforced by the
#    in-project `Assert Messaging Base URL` build phase (store-package rule, no
#    escape hatch). The `--config` override passes the same timestamp because
#    `tauri ios build` runs `xcrun agvtool new-version -all
#    <bundle.iOS.bundleVersion>` right before xcodebuild archive (it falls back
#    to `version` when unset). Without the override agvtool rewrote Info.plist
#    back to tauri.conf.json's `bundleVersion` ("1"), discarding the injected
#    value and archiving CFBundleVersion=1. No frontend override: the default
#    build path is the production frontend, and the staging/debug configs are
#    never passed.
# 4. Read the build number back from the archived product and compare it with
#    the injected value. `tauri ios build` exports an IPA, so the IPA is the
#    primary source: `unzip -p <ipa> Payload/Keel.app/Info.plist` into a temp
#    file, then `plutil -extract CFBundleVersion`. Candidates in order:
#    src-tauri/gen/apple/build/arm64/Keel.ipa, <client>/build/arm64/Keel.ipa,
#    and finally the product inside
#    build/keel-ios_iOS.xcarchive/Products/Applications/Keel.app/Info.plist.
#    Any mismatch (or no readable product plist anywhere) exits non-zero so a
#    stale or broken build cannot be shipped.
# 4b. Verify the archived product's Info.plist declares non-empty
#    NSCameraUsageDescription and NSMicrophoneUsageDescription via
#    scripts/ios-plist-usage-check.sh, using the same source order. A product
#    whose plist is readable but lacks either key fails the archive instead of
#    falling through to another candidate, so a stale app cannot pass the gate.
# 5. Restore the original CFBundleVersion on every exit path. A failed restore
#    is itself an error: the script still exits non-zero even when the build
#    succeeded, because the tracked Info.plist must not keep a timestamp. A
#    "no backup" restore (exit 3) counts as benign only when the injection
#    never succeeded.
#
# The archive keeps the existing serial rule: one `tauri ios` build at a time.
# It takes the shared machine-wide build lock (scripts/ios-build-lock.sh) so a
# concurrent ios-sim-package.sh fails fast instead of racing on the backup.
# Upload the IPA from `build/arm64/Keel.ipa`; App Store Connect compares the
# build number it receives there, so do not edit the archive after this run.
set -euo pipefail

export_method="app-store-connect"
while [ $# -gt 0 ]; do
  case "$1" in
    --export-method)
      [ $# -ge 2 ] || { echo "error: --export-method requires a value" >&2; exit 2; }
      export_method="$2"
      shift
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done
case "$export_method" in
  app-store-connect|debugging) ;;
  *)
    echo "error: unsupported --export-method: $export_method (use app-store-connect or debugging)" >&2
    exit 2
    ;;
esac

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPTS="$ROOT/scripts"
APPLE_DIR="$ROOT/src-tauri/gen/apple"
IPA_CANDIDATES=("$APPLE_DIR/build/arm64/Keel.ipa" "$ROOT/build/arm64/Keel.ipa")
PRODUCT_PLIST="$APPLE_DIR/build/keel-ios_iOS.xcarchive/Products/Applications/Keel.app/Info.plist"

# shellcheck source=./ios-build-lock.sh
source "$SCRIPTS/ios-build-lock.sh"
acquire_build_lock

# 1 once --apply succeeded, so the EXIT trap can tell a benign "no backup"
# restore (nothing was injected) from a lost backup after a real injection.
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
        echo "error: restoring the tracked Info.plist failed; restore it before committing:" >&2
        echo "  git -C $APPLE_DIR checkout -- keel-ios_iOS/Info.plist" >&2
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

# Prints the CFBundleVersion found in the archived product, or returns 1 after
# listing every source it tried. The IPA is the real `tauri ios build` output;
# the xcarchive product directory can be empty and is only a fallback. The
# caller runs this in a command substitution (a subshell), so the temp file
# must be removed here on every path — an EXIT-trap variable could never see it.
read_archived_version() {
  local ipa tmp value
  for ipa in "${IPA_CANDIDATES[@]}"; do
    [ -f "$ipa" ] || continue
    tmp="$(mktemp "${TMPDIR:-/tmp}/keel-ipa-info.XXXXXX")" || return 1
    if /usr/bin/unzip -p "$ipa" "Payload/Keel.app/Info.plist" > "$tmp" 2>/dev/null; then
      value="$(/usr/bin/plutil -extract CFBundleVersion raw "$tmp" 2>/dev/null)" || value=""
      if [ -n "$value" ]; then
        rm -f "$tmp"
        printf '%s\n' "$value"
        return 0
      fi
    fi
    rm -f "$tmp"
    echo "warning: no readable CFBundleVersion in $ipa; trying the next source" >&2
  done
  if [ -f "$PRODUCT_PLIST" ]; then
    value="$(/usr/bin/plutil -extract CFBundleVersion raw "$PRODUCT_PLIST" 2>/dev/null)" || value=""
    if [ -n "$value" ]; then
      printf '%s\n' "$value"
      return 0
    fi
    echo "warning: no readable CFBundleVersion in $PRODUCT_PLIST" >&2
  fi
  echo "error: no archived product with a readable CFBundleVersion; looked at:" >&2
  for ipa in "${IPA_CANDIDATES[@]}"; do
    echo "  $ipa" >&2
  done
  echo "  $PRODUCT_PLIST" >&2
  return 1
}

# Verifies the archived product declares camera and microphone usage strings.
# Source order matches `read_archived_version`: the IPA is the real product, the
# xcarchive directory is a fallback. A product whose plist extracts but fails
# the check fails the archive — falling through to another candidate could
# bless an app that never ships. The temp file is removed here on every path.
verify_usage_descriptions() {
  local ipa tmp
  for ipa in "${IPA_CANDIDATES[@]}"; do
    [ -f "$ipa" ] || continue
    tmp="$(mktemp "${TMPDIR:-/tmp}/keel-ipa-info.XXXXXX")" || return 1
    if /usr/bin/unzip -p "$ipa" "Payload/Keel.app/Info.plist" > "$tmp" 2>/dev/null; then
      if bash "$SCRIPTS/ios-plist-usage-check.sh" "$tmp"; then
        rm -f "$tmp"
        return 0
      fi
      rm -f "$tmp"
      return 1
    fi
    rm -f "$tmp"
    echo "warning: no readable Info.plist in $ipa; trying the next source" >&2
  done
  if [ -f "$PRODUCT_PLIST" ]; then
    if bash "$SCRIPTS/ios-plist-usage-check.sh" "$PRODUCT_PLIST"; then
      return 0
    fi
    return 1
  fi
  echo "error: no archived product plist to verify usage descriptions; looked at:" >&2
  for ipa in "${IPA_CANDIDATES[@]}"; do
    echo "  $ipa" >&2
  done
  echo "  $PRODUCT_PLIST" >&2
  return 1
}

if [ ! -f "$APPLE_DIR/project.yml" ]; then
  echo "keel-ios: gen/apple is missing; running tauri ios init" >&2
  ( cd "$ROOT" && npx tauri ios init ) 9>&-
fi

[ -f "$APPLE_DIR/keel-ios_iOS/Info.plist" ] || {
  echo "error: $APPLE_DIR/keel-ios_iOS/Info.plist is missing" >&2
  exit 1
}

# From here on the tracked plist may hold a timestamp; the EXIT trap restores
# it even when the injection itself fails part-way.
applied=1
version="$(bash "$SCRIPTS/ios-build-number.sh" --apply --raw)"
apply_ok=1
echo "keel-ios: archiving with CFBundleVersion=$version" >&2

# agvtool (run by `tauri ios build` before archiving) rewrites Info.plist's
# CFBundleVersion from bundle.iOS.bundleVersion, falling back to `version` when
# unset. Pin it to the injected timestamp so the plist we read back below is
# what the archive was built with.
version_config="$(printf '{"bundle":{"iOS":{"bundleVersion":"%s"}}}' "$version")"
( cd "$ROOT" && npx tauri ios build --target aarch64 --ci --export-method "$export_method" --config "$version_config" ) 9>&-

actual="$(read_archived_version)" || exit 1
if [ "$actual" != "$version" ]; then
  echo "error: archived CFBundleVersion $actual != injected $version" >&2
  exit 1
fi
echo "keel-ios: verified archived CFBundleVersion=$actual" >&2

verify_usage_descriptions || exit 1
echo "keel-ios: verified archived camera and microphone usage descriptions" >&2

printf 'CFBundleVersion=%s\n' "$actual"
