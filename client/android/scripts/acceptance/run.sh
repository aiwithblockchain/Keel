#!/usr/bin/env bash
# Phase 2 acceptance runner.
#
# Usage:
#   ./run.sh doctor
#   ./run.sh install
#   ./run.sh release-check
#   ./run.sh setup | 00
#   ./run.sh 01 | 01-cold-start-lock
#   ./run.sh 14            # standalone: needs/clears an uninitialized vault
#   ./run.sh 15            # standalone: duress erase (KEEL_ALLOW_CLEAR=1)
#   ./run.sh 16            # standalone: vault export commands (keeps the vault)
#   ./run.sh 18            # Android HTTPS verifier probe (staging/prod builds)
#   ./run.sh all
#
# Parameters (env):
#   KEEL_SERIAL       device serial; explicit value wins. Otherwise a single
#                     attached physical device is used, then emulator-5554.
#                     More than one physical device is an error: set KEEL_SERIAL.
#   KEEL_APK          debug APK path
#   KEEL_PACKAGE      package name (default com.huaxia.keel)
#   KEEL_DEBUG_CLOCK_CMD  debug command (default debug_advance_clock)
#   KEEL_CDP_PORT     host CDP port (default 9335 emulator / 9336 device)
#   KEEL_EVIDENCE_ROOT evidence root (default /tmp/keel-phase2/evidence)
#   KEEL_RUN_ID       evidence subdirectory per run (default local timestamp)
#   KEEL_CLEAR=1      pm clear before setup (DESTROYS THE VAULT)
#   KEEL_RELEASE_APK  release APK path for release-check
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Exactly one online device is required when no serial is given: a mix of
# physical device and emulator is ambiguous, and silently picking one has
# already run the suite against the wrong phone. No device falls back to
# emulator-5554, which then fails the doctor check with a clear message.
detect_serial() {
  if ! command -v adb >/dev/null 2>&1; then
    echo "emulator-5554"
    return
  fi
  local devices total
  devices="$(adb devices 2>/dev/null | awk 'NR > 1 && $2 == "device" { print $1 }')"
  total="$(printf '%s\n' "$devices" | awk 'NF { c++ } END { print c + 0 }')"
  if [[ "$total" -gt 1 ]]; then
    printf 'multiple devices attached:\n%s\n' "$devices" >&2
    return 1
  fi
  if [[ "$total" -eq 1 ]]; then
    printf '%s\n' "$devices" | awk 'NF { print $1; exit }'
    return
  fi
  # No online device: surface unauthorized/offline rows so the cause is visible.
  local all
  all="$(adb devices 2>/dev/null | awk 'NR > 1 && NF >= 2 { print "  " $1 "  " $2 }')"
  if [[ -n "$all" ]]; then
    printf 'no online adb device; adb devices shows:\n%s\n' "$all" >&2
    printf 'falling back to emulator-5554; set KEEL_SERIAL to pick one of the above.\n' >&2
  fi
  echo "emulator-5554"
}

if [[ -n "${KEEL_SERIAL:-}" ]]; then
  :
elif [[ -n "${SERIAL:-}" ]]; then
  KEEL_SERIAL="$SERIAL"
else
  KEEL_SERIAL="$(detect_serial)" || {
    printf 'FAIL: multiple devices attached; set KEEL_SERIAL explicitly.\n' >&2
    exit 1
  }
fi
export KEEL_SERIAL
export KEEL_APK="${KEEL_APK:-$ROOT/../../src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk}"
export KEEL_PACKAGE="${KEEL_PACKAGE:-com.huaxia.keel}"
export KEEL_DEBUG_CLOCK_CMD="${KEEL_DEBUG_CLOCK_CMD:-debug_advance_clock}"
if [[ -z "${KEEL_CDP_PORT:-}" ]]; then
  case "$KEEL_SERIAL" in
    emulator-*) export KEEL_CDP_PORT=9335 ;;
    *) export KEEL_CDP_PORT=9336 ;;
  esac
fi
export KEEL_EVIDENCE_ROOT="${KEEL_EVIDENCE_ROOT:-/tmp/keel-phase2/evidence}"
# One run directory per run.sh invocation; repeated rounds never share files.
export KEEL_RUN_ID="${KEEL_RUN_ID:-$(date +%Y%m%d-%H%M%S)}"

ADB=(adb -s "$KEEL_SERIAL")

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
ok() { printf 'OK: %s\n' "$*"; }

require_tools() {
  for tool in adb node python3; do
    command -v "$tool" >/dev/null 2>&1 || fail "missing $tool"
  done
}

doctor() {
  require_tools
  echo "== device"
  if ! "${ADB[@]}" get-state >/dev/null 2>&1; then
    echo "adb devices (all states):" >&2
    adb devices >&2 || true
    fail "device $KEEL_SERIAL not connected"
  fi
  "${ADB[@]}" shell getprop ro.product.model | sed 's/^/model: /'
  "${ADB[@]}" shell getprop ro.build.version.sdk | sed 's/^/sdk: /'
  echo "== host"
  node --version | sed 's/^/node: /'
  python3 --version | sed 's/^/python: /'
  echo "apk: $KEEL_APK"
  [[ -f "$KEEL_APK" ]] && ok "APK exists" || echo "WARN: APK missing (run install after building)"
  echo "package: $KEEL_PACKAGE"
  "${ADB[@]}" shell pm list packages "$KEEL_PACKAGE" | grep -q . \
    && ok "package installed" || echo "WARN: package not installed"
  echo "cdp port: $KEEL_CDP_PORT"
  echo "evidence: $KEEL_EVIDENCE_ROOT"
}

install_apk() {
  require_tools
  [[ -f "$KEEL_APK" ]] || fail "APK not found: $KEEL_APK"
  "${ADB[@]}" install -r "$KEEL_APK" | tail -1
}

resolve_scenario() {
  local input="$1"
  case "$input" in
    setup|00) echo "00-setup" ;;
    *)
      local match
      match="$(find "$ROOT" -maxdepth 1 -type f -name "${input}-*.mjs" | head -1)"
      if [[ -z "$match" ]]; then
        match="$(find "$ROOT" -maxdepth 1 -type f -name "${input}.mjs" | head -1)"
      fi
      [[ -n "$match" ]] || fail "unknown scenario: $input"
      basename "$match" .mjs
      ;;
  esac
}

run_one() {
  require_tools
  local name
  name="$(resolve_scenario "$1")"
  echo "== $name"
  ( cd "$ROOT" && node "$name.mjs" )
}

run_all() {
  require_tools
  local failed=0
  local names=(
    00-setup
    01-cold-start-lock
    02-soft-gate-off
    03-soft-gate-on
    04-hard-lock-1h
    05-flag-secure
    06-recreate-back
    07-event-loss-self-heal
    08-screen-off-timing
    09-legacy-ime
    10-webview-guard
    11-biometric-enable-unlock
    12-biometric-soft-lock
    13-biometric-cleanup
    18-https-verifier
  )
  for name in "${names[@]}"; do
    echo "== $name"
    if ! ( cd "$ROOT" && node "$name.mjs" ); then
      failed=$((failed + 1))
    fi
    echo
  done
  if [[ "$failed" -ne 0 ]]; then
    fail "$failed scenario(s) failed; see $KEEL_EVIDENCE_ROOT"
  fi
  ok "all scenarios passed"
}

release_check() {
  require_tools
  local release="${KEEL_RELEASE_APK:-}"
  if [[ -z "$release" ]]; then
    release="${KEEL_APK/\/debug\//\/release\/}"
    release="${release/-debug.apk/-release.apk}"
  fi
  [[ -f "$release" ]] || fail "release APK not found: $release (set KEEL_RELEASE_APK)"
  command -v unzip >/dev/null 2>&1 || fail "missing unzip"
  command -v strings >/dev/null 2>&1 || fail "missing strings"

  local found=0
  while IFS= read -r lib; do
    [[ -n "$lib" ]] || continue
    if unzip -p "$release" "$lib" | strings | grep -qF "$KEEL_DEBUG_CLOCK_CMD"; then
      echo "FAIL: $lib contains $KEEL_DEBUG_CLOCK_CMD"
      found=1
    fi
  done < <(unzip -Z1 "$release" | grep 'libkeel_android_lib\.so$' || true)

  if [[ "$found" -ne 0 ]]; then
    fail "release library exposes the debug clock command"
  fi
  ok "release APK has no $KEEL_DEBUG_CLOCK_CMD"

  # Positive control: the debug APK should contain it.
  if [[ -f "$KEEL_APK" ]]; then
    local debug_hit=0
    while IFS= read -r lib; do
      [[ -n "$lib" ]] || continue
      if unzip -p "$KEEL_APK" "$lib" | strings | grep -qF "$KEEL_DEBUG_CLOCK_CMD"; then
        debug_hit=1
      fi
    done < <(unzip -Z1 "$KEEL_APK" | grep 'libkeel_android_lib\.so$' || true)
    [[ "$debug_hit" -eq 1 ]] \
      && ok "debug APK contains $KEEL_DEBUG_CLOCK_CMD (positive control)" \
      || echo "WARN: debug APK does not contain $KEEL_DEBUG_CLOCK_CMD (T1 not built?)"
  fi
}

case "${1:-all}" in
  doctor) doctor ;;
  install) install_apk ;;
  release-check) release_check ;;
  evidence) ls -la "$KEEL_EVIDENCE_ROOT" 2>/dev/null || echo "no evidence yet" ;;
  all) run_all ;;
  -h|--help|help)
    sed -n '2,27p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    ;;
  *) run_one "$1" ;;
esac
