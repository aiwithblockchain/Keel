#!/usr/bin/env bash
# Builds the debug app, installs it on a simulator, and runs the UI test flow.
# Screenshots are exported with their attachment names into screenshots/phase1.
set -euo pipefail
cd "$(dirname "$0")/.."

SIM_NAME="${KEEL_SIM_DEVICE:-iPhone 18 Pro}"
APP="src-tauri/gen/apple/build/arm64-sim/Keel.app"
RESULT_DIR="tests/ui/build"
SHOTS_DIR="screenshots/phase1"

if ! xcrun simctl list devices booted | grep -q "$SIM_NAME"; then
  xcrun simctl boot "$SIM_NAME" 2>/dev/null || true
fi
xcrun simctl bootstatus "$SIM_NAME" -b

npm run tauri -- ios build --debug --target aarch64-sim
xcrun simctl install "$SIM_NAME" "$APP"

(cd tests/ui && xcodegen generate)

rm -rf "$RESULT_DIR"
mkdir -p "$RESULT_DIR"

xcodebuild test \
  -project tests/ui/KeelUITests.xcodeproj \
  -scheme KeelUITests \
  -destination "platform=iOS Simulator,name=$SIM_NAME" \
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
