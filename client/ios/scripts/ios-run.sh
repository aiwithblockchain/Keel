#!/usr/bin/env bash
# Builds the debug app and launches it on an already booted simulator. The
# simulator is resolved with the same UDID rules as ios-ui-test.sh, and the
# shared lock keeps this script from colliding with a UI test run.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# shellcheck source=./sim-udid.sh
source "$ROOT/scripts/sim-udid.sh"

LOCK_DIR="$ROOT/tests/ui/.ui-test.lock"
if ! acquire_lock "$LOCK_DIR"; then
  exit 1
fi
trap 'release_lock "$LOCK_DIR"' EXIT

SIM_UDID="$(resolve_sim_udid)"
if ! sim_is_booted "$SIM_UDID"; then
  echo "error: simulator $SIM_UDID is not booted; boot it first" >&2
  exit 1
fi

npm run tauri:ios:debug
xcrun simctl install "$SIM_UDID" src-tauri/gen/apple/build/arm64-sim/Keel.app
xcrun simctl launch "$SIM_UDID" com.huaxia.keel
