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
# 2. `scripts/ios-build-number.sh --apply` → CFBundleVersion=yyMMddHHmm (UTC)
#    injected into both the main app and NotificationService Info.plist files.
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
# 4. Select ONE archived source and read every value from it. The first IPA
#    candidate containing both `Payload/Keel.app/Info.plist` and
#    `Payload/Keel.app/PlugIns/NotificationService.appex/Info.plist` (verified
#    against the zip directory listing) wins. If any IPA candidate exists but
#    none embeds both plists, the archive fails closed instead of falling back
#    to the xcarchive. Only when no IPA candidate exists may the archive fall
#    back to `build/keel-ios_iOS.xcarchive/Products/Applications/Keel.app`,
#    which must likewise contain both the main and extension Info.plist files.
#    Both CFBundleVersion values must equal the injected timestamp and both
#    CFBundleShortVersionString values must match; all reads come from the same
#    selected source. Any mismatch or missing entry exits non-zero so a stale
#    or broken build cannot be shipped.
# 4b. Verify the selected source's main Info.plist declares non-empty
#    NSCameraUsageDescription and NSMicrophoneUsageDescription via
#    scripts/ios-plist-usage-check.sh. A readable plist that lacks either key
#    fails the archive instead of falling through to another candidate.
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
PRODUCT_EXTENSION_PLIST="$APPLE_DIR/build/keel-ios_iOS.xcarchive/Products/Applications/Keel.app/PlugIns/NotificationService.appex/Info.plist"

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

# Returns 0 only when the IPA's zip directory listing contains the exact
# entry name. Reading the full listing (instead of grep -q) avoids a SIGPIPE
# under pipefail when a match is found early.
archive_ipa_has_entry() {
  local ipa="$1" entry="$2"
  /usr/bin/unzip -Z1 "$ipa" 2>/dev/null | grep -Fx -- "$entry" >/dev/null 2>&1
}

# Selects exactly one archived source and records it in globals. Every value
# below (main/extension build numbers and short versions, plus usage strings)
# is read from this single IPA or xcarchive product.
ARCHIVE_SOURCE_KIND=""
ARCHIVE_SOURCE_PATH=""
select_archived_source() {
  local ipa tried_ipa=0
  ARCHIVE_SOURCE_KIND=""
  ARCHIVE_SOURCE_PATH=""
  for ipa in "${IPA_CANDIDATES[@]}"; do
    [ -f "$ipa" ] || continue
    tried_ipa=1
    if archive_ipa_has_entry "$ipa" "Payload/Keel.app/Info.plist" &&
       archive_ipa_has_entry "$ipa" "Payload/Keel.app/PlugIns/NotificationService.appex/Info.plist"; then
      ARCHIVE_SOURCE_KIND="ipa"
      ARCHIVE_SOURCE_PATH="$ipa"
      return 0
    fi
    echo "warning: $ipa is missing the main app or NotificationService Info.plist; skipping" >&2
  done
  if [ "$tried_ipa" -eq 1 ]; then
    echo "error: existing IPA archive(s) do not contain both the main app and NotificationService Info.plist; refusing xcarchive fallback" >&2
    for ipa in "${IPA_CANDIDATES[@]}"; do
      if [ -f "$ipa" ]; then
        echo "  $ipa" >&2
      fi
    done
    return 1
  fi
  if [ -f "$PRODUCT_PLIST" ] && [ -f "$PRODUCT_EXTENSION_PLIST" ]; then
    ARCHIVE_SOURCE_KIND="xcarchive"
    ARCHIVE_SOURCE_PATH="$APPLE_DIR/build/keel-ios_iOS.xcarchive"
    return 0
  fi
  echo "error: no archived product contains both the main app and NotificationService Info.plist; looked at:" >&2
  for ipa in "${IPA_CANDIDATES[@]}"; do
    echo "  $ipa" >&2
  done
  echo "  $PRODUCT_PLIST" >&2
  echo "  $PRODUCT_EXTENSION_PLIST" >&2
  return 1
}

# Prints one plist key from the already-selected archive source. target is
# "main" or "extension"; any unreadable/missing value fails immediately with
# no cross-source fallback. The temp file is removed on every path.
read_archived_value_for() {
  local key="$1" label="$2" target="$3" entry plist tmp value
  case "$ARCHIVE_SOURCE_KIND" in
    ipa)
      if [ "$target" = "main" ]; then
        entry="Payload/Keel.app/Info.plist"
      else
        entry="Payload/Keel.app/PlugIns/NotificationService.appex/Info.plist"
      fi
      tmp="$(mktemp "${TMPDIR:-/tmp}/keel-ipa-info.XXXXXX")" || return 1
      if ! /usr/bin/unzip -p "$ARCHIVE_SOURCE_PATH" "$entry" > "$tmp" 2>/dev/null; then
        rm -f "$tmp"
        echo "error: $ARCHIVE_SOURCE_PATH has no readable $entry for $label" >&2
        return 1
      fi
      value="$(/usr/bin/plutil -extract "$key" raw "$tmp" 2>/dev/null)" || value=""
      rm -f "$tmp"
      ;;
    xcarchive)
      if [ "$target" = "main" ]; then
        plist="$PRODUCT_PLIST"
      else
        plist="$PRODUCT_EXTENSION_PLIST"
      fi
      if [ ! -f "$plist" ]; then
        echo "error: selected xcarchive has no $plist for $label" >&2
        return 1
      fi
      value="$(/usr/bin/plutil -extract "$key" raw "$plist" 2>/dev/null)" || value=""
      ;;
    *)
      echo "error: archived source was not selected for $label" >&2
      return 1
      ;;
  esac
  if [ -z "$value" ]; then
    echo "error: no readable $key for $label in $ARCHIVE_SOURCE_PATH" >&2
    return 1
  fi
  printf '%s\n' "$value"
}

# Verifies the selected archived product declares camera and microphone usage
# strings. A readable plist that fails the check fails the archive; there is no
# fallback to another candidate. The temp file is removed on every path.
verify_usage_descriptions() {
  local tmp
  case "$ARCHIVE_SOURCE_KIND" in
    ipa)
      tmp="$(mktemp "${TMPDIR:-/tmp}/keel-ipa-info.XXXXXX")" || return 1
      if ! /usr/bin/unzip -p "$ARCHIVE_SOURCE_PATH" "Payload/Keel.app/Info.plist" > "$tmp" 2>/dev/null; then
        rm -f "$tmp"
        echo "error: $ARCHIVE_SOURCE_PATH has no readable Payload/Keel.app/Info.plist" >&2
        return 1
      fi
      if bash "$SCRIPTS/ios-plist-usage-check.sh" "$tmp"; then
        rm -f "$tmp"
        return 0
      fi
      rm -f "$tmp"
      return 1
      ;;
    xcarchive)
      if [ ! -f "$PRODUCT_PLIST" ]; then
        echo "error: selected xcarchive has no $PRODUCT_PLIST" >&2
        return 1
      fi
      bash "$SCRIPTS/ios-plist-usage-check.sh" "$PRODUCT_PLIST"
      return $?
      ;;
    *)
      echo "error: archived source was not selected for usage verification" >&2
      return 1
      ;;
  esac
}

if [ ! -f "$APPLE_DIR/project.yml" ]; then
  echo "keel-ios: gen/apple is missing; running tauri ios init" >&2
  ( cd "$ROOT" && npx tauri ios init ) 9>&-
fi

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
echo "keel-ios: archiving with CFBundleVersion=$version" >&2

# agvtool (run by `tauri ios build` before archiving) rewrites Info.plist's
# CFBundleVersion from bundle.iOS.bundleVersion, falling back to `version` when
# unset. Pin it to the injected timestamp so the plist we read back below is
# what the archive was built with.
version_config="$(printf '{"bundle":{"iOS":{"bundleVersion":"%s"}}}' "$version")"
( cd "$ROOT" && npx tauri ios build --target aarch64 --ci --export-method "$export_method" --config "$version_config" ) 9>&-

select_archived_source || exit 1
echo "keel-ios: verifying archived product from $ARCHIVE_SOURCE_KIND: $ARCHIVE_SOURCE_PATH" >&2

actual="$(read_archived_value_for CFBundleVersion "main app" main)" || exit 1
if [ "$actual" != "$version" ]; then
  echo "error: archived main app CFBundleVersion $actual != injected $version" >&2
  exit 1
fi
extension_actual="$(read_archived_value_for CFBundleVersion "NotificationService" extension)" || exit 1
if [ "$extension_actual" != "$version" ]; then
  echo "error: archived NotificationService CFBundleVersion $extension_actual != injected $version" >&2
  exit 1
fi
main_short="$(read_archived_value_for CFBundleShortVersionString "main app" main)" || exit 1
extension_short="$(read_archived_value_for CFBundleShortVersionString "NotificationService" extension)" || exit 1
if [ "$main_short" != "$extension_short" ]; then
  echo "error: main app CFBundleShortVersionString $main_short != NotificationService $extension_short" >&2
  exit 1
fi
echo "keel-ios: verified archived app+extension CFBundleVersion=$actual CFBundleShortVersionString=$main_short" >&2

verify_usage_descriptions || exit 1
echo "keel-ios: verified archived camera and microphone usage descriptions" >&2

printf 'CFBundleVersion=%s\n' "$actual"
