#!/usr/bin/env bash
# Builds the debug app, installs it on a simulator, and runs the UI test flow.
# The target simulator is resolved to a single UDID; a device this script boots
# is shut down afterwards, while one that was already booted is left alone.
# Screenshots are exported with their attachment names into screenshots/phase1.
set -euo pipefail

# UI tests read credentials from the environment; there are no defaults, and
# nothing here echoes or writes them.
: "${KEEL_TEST_PASSWORD:?set KEEL_TEST_PASSWORD}"
: "${KEEL_TEST_NEW_PASSWORD:?set KEEL_TEST_NEW_PASSWORD}"
: "${KEEL_TEST_DURESS:?set KEEL_TEST_DURESS}"
# xcodebuild strips the TEST_RUNNER_ prefix before handing these to the runner.
export TEST_RUNNER_KEEL_TEST_PASSWORD="$KEEL_TEST_PASSWORD"
export TEST_RUNNER_KEEL_TEST_NEW_PASSWORD="$KEEL_TEST_NEW_PASSWORD"
export TEST_RUNNER_KEEL_TEST_DURESS="$KEEL_TEST_DURESS"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# shellcheck source=./sim-udid.sh
source "$ROOT/scripts/sim-udid.sh"

APP="src-tauri/gen/apple/build/arm64-sim/Keel.app"
RESULT_DIR="tests/ui/build"
SHOTS_DIR="screenshots/phase1"
LOCK_DIR="$ROOT/tests/ui/.ui-test.lock"

SIM_UDID=""
BOOTED_BY_US=false
cleanup() {
  if [[ "$BOOTED_BY_US" == "true" ]]; then
    xcrun simctl shutdown "$SIM_UDID" 2>/dev/null || true
  fi
  release_lock "$LOCK_DIR"
}

if ! acquire_lock "$LOCK_DIR"; then
  exit 1
fi
trap cleanup EXIT

SIM_UDID="$(resolve_sim_udid)"
if sim_is_booted "$SIM_UDID"; then
  BOOTED_BY_US=false
else
  xcrun simctl boot "$SIM_UDID"
  BOOTED_BY_US=true
fi

if ! xcrun simctl bootstatus "$SIM_UDID" -b; then
  echo "error: simulator $SIM_UDID failed to boot" >&2
  exit 1
fi
if ! sim_is_booted "$SIM_UDID"; then
  echo "error: simulator $SIM_UDID is not booted after bootstatus" >&2
  exit 1
fi

npm run tauri:ios:debug

(cd tests/ui && xcodegen generate)

rm -rf "$RESULT_DIR" "$SHOTS_DIR"
mkdir -p "$RESULT_DIR" "$SHOTS_DIR"

# Each class gets its own clean install: both start from onboarding, and a
# vault created by one class must not leak into the other.
FAILED=0
run_class() {
  local class="$1"
  local result="$2"
  local log="$RESULT_DIR/$result.log"
  # The vault is persisted in the app container now, so a reinstall over an
  # existing install would resume on the lock screen instead of onboarding.
  # Uninstall first to give each class a clean, uninitialized vault.
  xcrun simctl uninstall "$SIM_UDID" com.huaxia.keel >/dev/null 2>&1 || true
  xcrun simctl install "$SIM_UDID" "$APP"
  # xcodebuild exits 0 when -only-testing matches nothing, so the output is
  # checked below for the suite that was actually executed.
  if ! xcodebuild test \
    -project tests/ui/KeelUITests.xcodeproj \
    -scheme KeelUITests \
    -destination "id=$SIM_UDID" \
    -only-testing:"KeelUITests/$class" \
    -resultBundlePath "$RESULT_DIR/$result.xcresult" 2>&1 | tee "$log"; then
    FAILED=1
  fi
  # A class that never started (wrong -only-testing or a renamed class) and a
  # class that executed no tests are both failures, not green runs.
  if ! grep -q "Test Suite '$class' started" "$log"; then
    echo "error: $class did not start (check the class name passed to run_class)" >&2
    FAILED=1
  fi
  if grep -q "Executed 0 tests" "$log"; then
    echo "error: $class executed 0 tests" >&2
    FAILED=1
  fi
  # A manifest left behind by the previous class makes the next attachment
  # export fail to write its index.
  rm -f "$SHOTS_DIR/manifest.json"
  if ! xcrun xcresulttool export attachments \
    --path "$RESULT_DIR/$result.xcresult" \
    --output-path "$SHOTS_DIR" >/dev/null; then
    echo "warning: could not export attachments for $class" >&2
  fi
  python3 - "$SHOTS_DIR" <<'PY'
import json
import os
import re
import sys

out = sys.argv[1]
manifest_path = os.path.join(out, "manifest.json")
if not os.path.exists(manifest_path):
    sys.exit(0)
with open(manifest_path) as manifest_file:
    manifest = json.load(manifest_file)
for test in manifest:
    for attachment in test.get("attachments", []):
        exported = attachment.get("exportedFileName")
        suggested = attachment.get("suggestedHumanReadableName")
        if not exported or not suggested:
            continue
        named = re.sub(r"_\d+_[0-9A-Fa-f-]+(\.[^.]+)$", r"\1", suggested)
        source = os.path.join(out, exported)
        if os.path.exists(source):
            os.replace(source, os.path.join(out, named))
os.remove(manifest_path)
PY
}

run_class KeelFlowTests keel-flow
run_class KeelSettingsTests keel-settings
run_class KeelImportTests keel-import
run_class KeelDuressTests keel-duress

echo "Screenshots: $SHOTS_DIR"
if [[ "$FAILED" != "0" ]]; then
  echo "error: at least one UI test class failed" >&2
  exit 1
fi
