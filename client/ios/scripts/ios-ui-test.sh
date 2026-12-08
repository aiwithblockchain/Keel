#!/usr/bin/env bash
# Builds the debug app, installs it on a simulator, and runs the UI test flow.
# The target simulator is resolved to a single UDID; a device this script boots
# is shut down afterwards, while one that was already booted is left alone.
# Screenshots are exported with their attachment names into screenshots/phase1.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# shellcheck source=./sim-udid.sh
source "$ROOT/scripts/sim-udid.sh"

APP="src-tauri/gen/apple/build/arm64-sim/Keel.app"
RESULT_DIR="tests/ui/build"
SHOTS_DIR="screenshots/phase1"
LOCK_DIR="$ROOT/tests/ui/.ui-test.lock"

SIM_UDID=""
WAS_BOOTED=false
cleanup() {
  if [[ "$WAS_BOOTED" == "false" && -n "$SIM_UDID" ]] && sim_is_booted "$SIM_UDID"; then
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
  WAS_BOOTED=true
else
  xcrun simctl boot "$SIM_UDID"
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
xcrun simctl install "$SIM_UDID" "$APP"

(cd tests/ui && xcodegen generate)

rm -rf "$RESULT_DIR"
mkdir -p "$RESULT_DIR"

xcodebuild test \
  -project tests/ui/KeelUITests.xcodeproj \
  -scheme KeelUITests \
  -destination "id=$SIM_UDID" \
  -resultBundlePath "$RESULT_DIR/result.xcresult"

rm -rf "$SHOTS_DIR"
mkdir -p "$SHOTS_DIR"
xcrun xcresulttool export attachments \
  --path "$RESULT_DIR/result.xcresult" \
  --output-path "$SHOTS_DIR" >/dev/null

python3 - "$SHOTS_DIR" <<'PY'
import json
import os
import re
import sys

out = sys.argv[1]
with open(os.path.join(out, "manifest.json")) as manifest_file:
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
os.remove(os.path.join(out, "manifest.json"))
PY

echo "Screenshots: $SHOTS_DIR"
