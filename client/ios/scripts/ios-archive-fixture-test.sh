#!/usr/bin/env bash
# Offline fixture tests for ios-archive.sh and ios-build-number.sh.
# No real build/signing/xcodebuild: a stub `npx` creates tiny IPA/xcarchive
# fixtures from temporary copies of the plists, then the real wrappers run.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
IOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
APP_MAIN_PLIST="$IOS_DIR/src-tauri/gen/apple/keel-ios_iOS/Info.plist"
APP_EXT_PLIST="$IOS_DIR/src-tauri/gen/apple/NotificationService/Info.plist"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/keel-ios-archive-fixture.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

fail() {
  echo "fixture test failed: $*" >&2
  exit 1
}

write_stub_npx() {
  local dir="$1"
  mkdir -p "$dir"
  cat > "$dir/npx" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" != "tauri" ] || [ "${2:-}" != "ios" ] || [ "${3:-}" != "build" ]; then
  echo "fixture stub: unexpected npx invocation: $*" >&2
  exit 1
fi
ROOT_DIR="$PWD"
MAIN="$ROOT_DIR/src-tauri/gen/apple/keel-ios_iOS/Info.plist"
EXT="$ROOT_DIR/src-tauri/gen/apple/NotificationService/Info.plist"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/keel-fixture-stage.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/Payload/Keel.app/PlugIns/NotificationService.appex"
cp "$MAIN" "$STAGE/Payload/Keel.app/Info.plist"
XC="$ROOT_DIR/src-tauri/gen/apple/build/keel-ios_iOS.xcarchive/Products/Applications/Keel.app"
make_ipa() {
  mkdir -p "$ROOT_DIR/build/arm64"
  (cd "$STAGE" && /usr/bin/zip -qr "$ROOT_DIR/build/arm64/Keel.ipa" Payload)
}
make_xcarchive() {
  mkdir -p "$XC/PlugIns/NotificationService.appex"
  cp "$MAIN" "$XC/Info.plist"
  if [ "${1:-}" = "with-extension" ]; then
    cp "$EXT" "$XC/PlugIns/NotificationService.appex/Info.plist"
  fi
}
case "${KEEL_FIXTURE_MODE:-good}" in
  good)
    cp "$EXT" "$STAGE/Payload/Keel.app/PlugIns/NotificationService.appex/Info.plist"
    make_ipa
    ;;
  missing-extension)
    make_ipa
    # A matching xcarchive must not rescue an IPA that lacks the appex plist.
    make_xcarchive with-extension
    ;;
  mismatch-extension)
    cp "$EXT" "$STAGE/Payload/Keel.app/PlugIns/NotificationService.appex/Info.plist"
    /usr/bin/plutil -replace CFBundleVersion -string "0000000000" \
      "$STAGE/Payload/Keel.app/PlugIns/NotificationService.appex/Info.plist"
    make_ipa
    ;;
  xcarchive-good)
    make_xcarchive with-extension
    ;;
  xcarchive-missing-extension)
    make_xcarchive
    ;;
  *)
    echo "fixture stub: unknown mode $KEEL_FIXTURE_MODE" >&2
    exit 1
    ;;
esac
STUB
  chmod +x "$dir/npx"
}

copy_scripts_and_plists() {
  local root="$1"
  mkdir -p "$root/scripts" \
    "$root/src-tauri/gen/apple/keel-ios_iOS" \
    "$root/src-tauri/gen/apple/NotificationService"
  cp "$IOS_DIR/scripts/ios-archive.sh" "$root/scripts/"
  cp "$IOS_DIR/scripts/ios-build-number.sh" "$root/scripts/"
  cp "$IOS_DIR/scripts/ios-build-lock.sh" "$root/scripts/"
  cp "$IOS_DIR/scripts/ios-plist-usage-check.sh" "$root/scripts/"
  cp "$APP_MAIN_PLIST" "$root/src-tauri/gen/apple/keel-ios_iOS/Info.plist"
  cp "$APP_EXT_PLIST" "$root/src-tauri/gen/apple/NotificationService/Info.plist"
  : > "$root/src-tauri/gen/apple/project.yml"
}

run_archive_case() {
  local mode="$1" expect="$2" pattern="$3"
  local root="$TMP/archive-$mode"
  copy_scripts_and_plists "$root"
  write_stub_npx "$root/bin"
  mkdir -p "$root/scratch"
  cp "$root/src-tauri/gen/apple/keel-ios_iOS/Info.plist" "$root/orig-main.plist"
  cp "$root/src-tauri/gen/apple/NotificationService/Info.plist" "$root/orig-ext.plist"
  local rc=0
  if (cd "$root" && PATH="$root/bin:$PATH" TMPDIR="$root/scratch" \
      KEEL_FIXTURE_MODE="$mode" bash scripts/ios-archive.sh >"$root/out.log" 2>&1); then
    rc=0
  else
    rc=$?
  fi
  if [ "$expect" = "zero" ] && [ "$rc" -ne 0 ]; then
    cat "$root/out.log" >&2
    fail "$mode expected exit 0, got $rc"
  fi
  if [ "$expect" = "nonzero" ] && [ "$rc" -eq 0 ]; then
    cat "$root/out.log" >&2
    fail "$mode expected non-zero exit, got 0"
  fi
  if ! grep -F -- "$pattern" "$root/out.log" >/dev/null 2>&1; then
    cat "$root/out.log" >&2
    fail "$mode missing expected log: $pattern"
  fi
  cmp -s "$root/orig-main.plist" "$root/src-tauri/gen/apple/keel-ios_iOS/Info.plist" ||
    fail "$mode did not restore main Info.plist"
  cmp -s "$root/orig-ext.plist" "$root/src-tauri/gen/apple/NotificationService/Info.plist" ||
    fail "$mode did not restore NotificationService Info.plist"
  echo "PASS archive fixture: $mode (exit $rc)"
}

run_archive_case good zero "verified archived app+extension"
run_archive_case missing-extension nonzero "refusing xcarchive fallback"
run_archive_case mismatch-extension nonzero "NotificationService CFBundleVersion"
run_archive_case xcarchive-good zero "from xcarchive:"
run_archive_case xcarchive-missing-extension nonzero "no archived product contains both"

# build-number preflight must reject a short-version mismatch before creating
# any backup (no one-sided backup left behind).
BN_ROOT="$TMP/build-number-preflight"
copy_scripts_and_plists "$BN_ROOT"
mkdir -p "$BN_ROOT/scratch"
/usr/bin/plutil -replace CFBundleShortVersionString -string "9.9.9" \
  "$BN_ROOT/src-tauri/gen/apple/NotificationService/Info.plist"
rc=0
if (cd "$BN_ROOT" && TMPDIR="$BN_ROOT/scratch" bash scripts/ios-build-number.sh --apply >"$BN_ROOT/out.log" 2>&1); then
  rc=0
else
  rc=$?
fi
[ "$rc" -ne 0 ] || { cat "$BN_ROOT/out.log" >&2; fail "build-number mismatch expected failure"; }
grep -F -- "CFBundleShortVersionString mismatch" "$BN_ROOT/out.log" >/dev/null ||
  { cat "$BN_ROOT/out.log" >&2; fail "build-number mismatch log missing"; }
if ls "$BN_ROOT/scratch"/keel-ios-cfbundleversion.*.orig >/dev/null 2>&1; then
  fail "build-number preflight left a backup behind"
fi
echo "PASS build-number preflight creates no one-sided backup"
