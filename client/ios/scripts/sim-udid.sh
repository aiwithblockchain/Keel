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

  # With no explicit target, reuse whatever simulator is already booted. A
  # script must never boot a second device beside one the user is using. A
  # booted device on the newest runtime wins; an ambiguous set asks for an
  # explicit KEEL_SIM_UDID instead of picking one arbitrarily.
  if [[ -z "${KEEL_SIM_DEVICE:-}" ]]; then
    local booted
    booted="$(xcrun simctl list devices booted -j | python3 -c '
import json
import re
import sys

devices = json.load(sys.stdin)["devices"]
booted = []
for runtime, entries in devices.items():
    version = re.search(r"iOS-(\d+)-(\d+)", runtime)
    # watchOS/tvOS simulators boot too; only iOS runtimes are test targets.
    if not version:
        continue
    os_version = (int(version.group(1)), int(version.group(2)))
    for device in entries:
        if device.get("state") == "Booted" and device.get("isAvailable", True):
            booted.append((os_version, device["udid"]))
if not booted:
    sys.exit(0)
latest = max(version for version, _ in booted)
udids = [udid for version, udid in booted if version == latest]
if len(udids) != 1:
    version_text = f"{latest[0]}.{latest[1]}"
    sys.exit(
        f"multiple booted simulators on iOS {version_text}: set KEEL_SIM_UDID to choose one"
    )
print(udids[0])
')"
    if [[ -n "$booted" ]]; then
      printf '%s\n' "$booted"
      return 0
    fi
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

lock_is_stale() {
  local lock_dir="$1"
  local holder age
  [[ -d "$lock_dir" ]] || return 1
  holder="$(cat "$lock_dir/pid" 2>/dev/null || true)"
  if [[ -n "$holder" ]]; then
    ! kill -0 "$holder" 2>/dev/null
    return
  fi
  # An empty pid may just mean the owner has not been scheduled yet; only
  # treat it as stale once the directory has been sitting there for a while.
  age=$(( $(date +%s) - $(stat -f %m "$lock_dir" 2>/dev/null || echo 0) ))
  (( age > 10 ))
}

acquire_lock() {
  local lock_dir="$1"
  local reclaim_dir="${lock_dir}.reclaim"
  local holder tries=0
  while :; do
    if mkdir "$lock_dir" 2>/dev/null; then
      # Publish the pid and verify the lock is still ours (a stale reclaimer
      # must never have replaced it in between).
      if printf '%s\n' "$$" > "$lock_dir/pid" 2>/dev/null &&
         [[ "$(cat "$lock_dir/pid" 2>/dev/null)" == "$$" ]]; then
        return 0
      fi
      # Never leave an unpublishable lock behind: its empty pid would read as
      # another script's lock until the age threshold expires. A takeover by a
      # reclaimer has published a different pid, and that lock is not ours.
      holder="$(cat "$lock_dir/pid" 2>/dev/null || true)"
      if [[ -z "$holder" || "$holder" == "$$" ]]; then
        rm -rf "$lock_dir"
      fi
      echo "error: could not publish the lock pid in $lock_dir" >&2
      return 1
    fi
    if [[ ! -d "$lock_dir" ]]; then
      tries=$((tries + 1))
      if (( tries > 40 )); then
        echo "error: could not create lock $lock_dir" >&2
        return 1
      fi
      sleep 0.05
      continue
    fi

    # Wait briefly for the owner to publish its pid.
    holder=""
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      holder="$(cat "$lock_dir/pid" 2>/dev/null || true)"
      [[ -n "$holder" ]] && break
      sleep 0.1
    done
    if [[ -n "$holder" ]] && kill -0 "$holder" 2>/dev/null; then
      echo "error: another Keel iOS script is running (pid $holder, lock $lock_dir)" >&2
      return 1
    fi
    if ! lock_is_stale "$lock_dir"; then
      echo "error: another Keel iOS script is running (lock $lock_dir)" >&2
      return 1
    fi

    # Serialize reclamation: only the holder of the reclaim directory may
    # remove a stale lock, and it re-checks staleness first.
    if mkdir "$reclaim_dir" 2>/dev/null; then
      if lock_is_stale "$lock_dir"; then
        rm -rf "$lock_dir"
      fi
      rm -rf "$reclaim_dir"
    else
      sleep 0.05
      tries=$((tries + 1))
      if (( tries > 40 )); then
        echo "error: could not reclaim stale lock $lock_dir; remove it manually" >&2
        return 1
      fi
      continue
    fi
    tries=$((tries + 1))
    if (( tries > 40 )); then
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
