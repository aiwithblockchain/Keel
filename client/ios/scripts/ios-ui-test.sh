#!/usr/bin/env bash
# Builds the debug app, installs it on a simulator, and runs the UI test flow.
# The target simulator is resolved to a single UDID; a device this script boots
# is shut down afterwards, while one that was already booted is left alone.
# Screenshots are exported with their attachment names into screenshots/phase1.
set -euo pipefail
cd "$(dirname "$0")/.."

SIM_NAME="${KEEL_SIM_DEVICE:-iPhone 18 Pro}"
APP="src-tauri/gen/apple/build/arm64-sim/Keel.app"
RESULT_DIR="tests/ui/build"
SHOTS_DIR="screenshots/phase1"

resolve_udid() {
  python3 -c '
import json
import re
import sys

name = sys.argv[1]
devices = json.load(sys.stdin)["devices"]
matches = []
for runtime, entries in devices.items():
    version = re.search(r"iOS-(\d+)-(\d+)", runtime)
    os_version = (int(version.group(1)), int(version.group(2))) if version else (0, 0)
    for device in entries:
        if device.get("name") == name and device.get("isAvailable", True):
            matches.append((os_version, device["udid"]))
if not matches:
    sys.exit(f"no available simulator named {name!r}")
latest = max(version for version, _ in matches)
udids = [udid for version, udid in matches if version == latest]
if len(udids) != 1:
    sys.exit(f"expected exactly one {name!r} on the latest iOS runtime, found {len(udids)}")
print(udids[0])
' "$SIM_NAME"
}

SIM_UDID="${KEEL_SIM_UDID:-}"
if [[ -z "$SIM_UDID" ]]; then
  SIM_UDID="$(xcrun simctl list devices available -j | resolve_udid)"
fi

WAS_BOOTED=false
if xcrun simctl list devices booted | grep -q "$SIM_UDID"; then
  WAS_BOOTED=true
else
  xcrun simctl boot "$SIM_UDID"
fi

cleanup() {
  if [[ "$WAS_BOOTED" == "false" ]]; then
    xcrun simctl shutdown "$SIM_UDID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

xcrun simctl bootstatus "$SIM_UDID" -b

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
