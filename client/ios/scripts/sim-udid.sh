#!/usr/bin/env bash
# Shared simulator helpers for the iOS scripts. Source this file; it defines
# resolve_sim_udid, sim_is_booted, acquire_lock and release_lock.

resolve_sim_udid() {
  local name="${KEEL_SIM_DEVICE:-iPhone 18 Pro}"
  if [[ -n "${KEEL_SIM_UDID:-}" ]]; then
    # Return the UDID exactly as simctl spells it: xcodebuild destination
    # matching is case-sensitive, so a lowercase input must not leak through.
    xcrun simctl list devices available -j | python3 -c '
import json
import sys

requested = sys.argv[1].lower()
devices = json.load(sys.stdin)["devices"]
for entries in devices.values():
    for device in entries:
        if device["udid"].lower() == requested:
            print(device["udid"])
            sys.exit(0)
sys.exit(f"no available simulator with UDID {sys.argv[1]!r}")
' "$KEEL_SIM_UDID"
    return $?
  fi
  xcrun simctl list devices available -j | python3 -c '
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
' "$name"
}

sim_is_booted() {
  [[ -n "${1:-}" ]] || return 1
  xcrun simctl list devices booted | grep -qi -- "$1"
}

acquire_lock() {
  local lock_dir="$1"
  local holder tries=0
  while :; do
    if mkdir "$lock_dir" 2>/dev/null; then
      printf '%s\n' "$$" > "$lock_dir/pid"
      return 0
    fi
    # The owner may have created the directory but not yet written its pid.
    holder=""
    for _ in 1 2 3 4 5; do
      holder="$(cat "$lock_dir/pid" 2>/dev/null || true)"
      [[ -n "$holder" ]] && break
      sleep 0.05
    done
    if [[ -n "$holder" ]] && kill -0 "$holder" 2>/dev/null; then
      echo "error: another Keel iOS script is running (pid $holder, lock $lock_dir)" >&2
      return 1
    fi
    # Stale lock: dead pid, or a pid that never appeared. PID reuse can keep a
    # crashed run's lock alive; remove tests/ui/.ui-test.lock by hand if so.
    rm -rf "$lock_dir"
    tries=$((tries + 1))
    if (( tries > 3 )); then
      echo "error: could not acquire lock $lock_dir" >&2
      return 1
    fi
  done
}

release_lock() {
  local lock_dir="$1"
  local holder
  holder="$(cat "$lock_dir/pid" 2>/dev/null || true)"
  # Only the owner removes the lock; a stale takeover has a different pid.
  if [[ "$holder" == "$$" ]]; then
    rm -rf "$lock_dir"
  fi
}
