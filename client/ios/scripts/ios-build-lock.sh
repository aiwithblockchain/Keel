#!/usr/bin/env bash
# Shared machine-wide lock for the iOS build wrappers (ios-archive.sh and
# ios-sim-package.sh). Source this file and call acquire_build_lock before
# injecting CFBundleVersion; the lock is held for the lifetime of this shell.
# Long-running child builds must close FD 9 (`9>&-`) so a stray descendant
# cannot keep the lock alive after this script exits.
#
# macOS has no flock(1): python3's fcntl.flock on the inherited FD 9 takes a
# kernel advisory lock that the kernel releases automatically when the holder
# exits, including SIGKILL. Without it two wrappers race on the shared
# CFBundleVersion backup and one restore deletes the other's backup.

acquire_build_lock() {
  local tmpdir="${TMPDIR:-/tmp}"
  tmpdir="${tmpdir%/}"
  local lock="$tmpdir/keel-ios-build.lock" rc=0
  exec 9>>"$lock"
  /usr/bin/python3 -c 'import fcntl, sys
try:
    fcntl.flock(int(sys.argv[1]), fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(10)' 9 || rc=$?
  if [ "$rc" -eq 10 ]; then
    echo "error: another Keel iOS build is running (lock $lock); wait for it to finish" >&2
    exit 1
  elif [ "$rc" -ne 0 ]; then
    echo "error: cannot acquire the iOS build lock $lock (python3 exited $rc)" >&2
    exit 1
  fi
}
