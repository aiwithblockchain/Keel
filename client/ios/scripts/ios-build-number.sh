#!/usr/bin/env bash
# iOS build number: CFBundleVersion = yyMMddHHmm (10 digits, below 2^32).
#
# Why a timestamp: App Store Connect rejects a (CFBundleShortVersionString,
# CFBundleVersion) pair it has already accepted, and a git commit count repeats
# on every rebuild of the same commit. 同一分钟内重建会再次撞号：等下一分钟重出，
# 或在重试前手工把值 +1——手工 +1 之后不要再跑 --apply（会把值覆盖成更小的
# 时间戳、可能再次撞号）；+1 必须是构建前对 plist 的最后一次写入。
# UTC (`date -u`) keeps two machines in different time zones from disagreeing;
# with the same clock the value still only moves forward.
# The encoding exhausts the 32-bit CFBundleVersion range from 2043 on; the
# check below then fails closed, and the scheme must change (a shorter or
# relative-window encoding) before archives resume.
#
# Why injection at build time: `tauri ios init` regenerates `gen/apple`
# (project.yml and the Info.plist it emits), so a value committed into those
# files is overwritten. Run this script AFTER `tauri ios init` and immediately
# BEFORE the build/archive command, every time; re-running it in the same
# minute writes the same value (idempotent).
#
# Hygiene: `gen/apple/keel-ios_iOS/Info.plist` is tracked by git. `--apply`
# copies the whole original Info.plist to a file outside the repository
# (`$TMPDIR`, keyed by the plist path) before injecting; run `--restore` after
# the build/archive to copy the original file back — byte-identical to the
# committed value, so `git status` stays clean (plutil re-serializes, so a
# value-only backup/restore would leave a reordered 14-line diff). Never commit
# a timestamp value. If a toolchain regenerates the whole file (a fresh
# `tauri ios init` / xcodegen pass), the tracked value from git is the
# original: run `--restore` (the backup still holds it) or `git checkout --`
# the file before committing. The build wrappers (ios-archive.sh and
# ios-sim-package.sh) hold the shared build lock (scripts/ios-build-lock.sh)
# across apply → build → restore, so they cannot race on this backup; do not
# run a manual --apply alongside an active build. The backup itself is written
# via a temp file and renamed, so an interrupted copy never leaves a partial
# backup behind.
#
# `--restore` fails closed: the backup must exist, and the copied file must
# lint and read back the original value; any failure exits non-zero and keeps
# the backup. "No backup" exits 3: nothing was injected or a previous restore
# already ran — manual callers treat it as an error, ios-archive.sh treats it
# as benign only when its own injection never succeeded. Restoring with git is
# never automated — it would also drop legitimate local edits; the hint is
# only for a missing backup.
#
# Exit codes: 0 success, 1 failure (bad clock/plist/write/read-back), 2 bad
# arguments, 3 --restore without a backup.
#
# Everything else fails closed: an unreadable clock, a missing plist or backup,
# a failed write, or a read-back mismatch exits non-zero and never leaves a
# stale or broken value behind an archive.
# The script does not consult git.
#
# Usage:
#   bash scripts/ios-build-number.sh                 # print CFBundleVersion=<v>
#   bash scripts/ios-build-number.sh --raw           # print <v> only (host display string)
#   bash scripts/ios-build-number.sh --apply         # write <v> into the Info.plist
#   bash scripts/ios-build-number.sh --restore       # copy the original file back
#   bash scripts/ios-build-number.sh --apply --plist <path>
#
# Archive flow (device, App Store / TestFlight):
#   npx tauri ios init          # only when gen/apple is missing or regenerated
#   bash scripts/ios-build-number.sh --apply
#   npx tauri ios build --target aarch64 --ci --export-method app-store-connect
#   bash scripts/ios-build-number.sh --restore
#
# The display string is composed by the host, not this script: pass `--raw` into
# the host value, e.g. "0.1.0 (2612151340)". The UI renders it verbatim.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEFAULT_PLIST="$ROOT/src-tauri/gen/apple/keel-ios_iOS/Info.plist"

usage() {
  cat <<'EOF'
Usage: ios-build-number.sh [--apply | --restore] [--raw] [--plist <path>]

  --apply          write the timestamp CFBundleVersion into the generated
                   Info.plist, keeping the whole original file for --restore
                   (default: src-tauri/gen/apple/keel-ios_iOS/Info.plist)
  --restore        copy the whole original Info.plist back (byte-identical to
                   the committed file) and drop the backup
  --raw            print only the number, for the host display string
  --plist <path>   Info.plist to patch instead of the default path

Exit codes: 0 success, 1 failure, 2 bad arguments, 3 --restore found no backup.
EOF
}

apply=0
restore=0
raw=0
plist="$DEFAULT_PLIST"
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) apply=1 ;;
    --restore) restore=1 ;;
    --raw) raw=1 ;;
    --plist)
      [ $# -ge 2 ] || { echo "error: --plist requires a path" >&2; exit 2; }
      plist="$2"
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if [ "$apply" -eq 1 ] && [ "$restore" -eq 1 ]; then
  echo "error: --apply and --restore are mutually exclusive" >&2
  exit 2
fi

# A relative --plist must resolve the same backup from any working directory.
plist_dir="$(dirname "$plist")"
if [ -d "$plist_dir" ]; then
  plist="$(cd "$plist_dir" && pwd)/$(basename "$plist")"
fi

# Backup lives outside the repository so `git status` stays clean (# keyed by
# the plist path so several checkouts do not collide).
backup_key="$(printf '%s' "$plist" | /usr/bin/shasum -a 256 | cut -c1-16)"
backup="${TMPDIR:-/tmp}/keel-ios-cfbundleversion.$backup_key.orig"

read_version() {
  /usr/bin/plutil -extract CFBundleVersion raw "$1" 2>/dev/null
}

# Write the backup atomically (temp file in the same directory, then rename)
# so an interrupted copy never leaves a truncated backup for --restore.
write_backup() {
  local src="$1" tmp="${backup}.tmp.$$"
  cp -p "$src" "$tmp" || { rm -f "$tmp"; return 1; }
  mv -f "$tmp" "$backup" || { rm -f "$tmp"; return 1; }
}

write_version() {
  local target="$1" value="$2" written
  /usr/bin/plutil -replace CFBundleVersion -string "$value" "$target"
  /usr/bin/plutil -lint "$target" >/dev/null || {
    echo "error: $target is not a valid property list after the write" >&2
    exit 1
  }
  written="$(read_version "$target")" || written=""
  if [ "$written" != "$value" ]; then
    echo "error: CFBundleVersion read-back mismatch in $target (wrote $value, read ${written:-<missing>})" >&2
    exit 1
  fi
}

if [ "$restore" -eq 1 ]; then
  # Exit 3 means "nothing to restore": there is no backup, either because
  # nothing was ever injected or because a previous --restore already cleaned
  # it up. Manual callers still see a non-zero status; ios-archive.sh treats 3
  # as benign only when its own --apply never succeeded.
  [ -f "$backup" ] || {
    echo "error: no backup for $plist at $backup (exit 3: nothing was injected or it was already restored);" >&2
    echo "the tracked value is in git — restore it with:" >&2
    echo "  git -C $(dirname "$plist") checkout -- $(basename "$plist")" >&2
    exit 3
  }
  original="$(read_version "$backup")" || original=""
  [ -n "$original" ] || {
    echo "error: backup $backup has no readable CFBundleVersion; refusing to restore" >&2
    exit 1
  }
  # The copy replaces the injected file wholesale, so the working tree returns
  # to the committed bytes; a file already identical only needs the cleanup.
  if ! cmp -s "$backup" "$plist"; then
    cp "$backup" "$plist" || {
      echo "error: cannot copy $backup over $plist" >&2
      exit 1
    }
  fi
  /usr/bin/plutil -lint "$plist" >/dev/null || {
    echo "error: $plist is not a valid property list after restoring" >&2
    exit 1
  }
  written="$(read_version "$plist")" || written=""
  if [ "$written" != "$original" ]; then
    echo "error: CFBundleVersion read-back mismatch after restoring $plist (expected $original, read ${written:-<missing>}); backup kept at $backup" >&2
    exit 1
  fi
  rm -f "$backup"
  echo "keel-ios: restored CFBundleVersion=$original in $plist" >&2
  if [ "$raw" -eq 1 ]; then
    printf '%s\n' "$original"
  else
    printf 'CFBundleVersion=%s\n' "$original"
  fi
  exit 0
fi

version="$(date -u +%y%m%d%H%M)" || { echo "error: cannot read the clock" >&2; exit 1; }
case "$version" in
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) ;;
  *) echo "error: unexpected timestamp shape: $version" >&2; exit 1 ;;
esac
# 10 digits stay below 2^32 until 2043; the check keeps that a hard failure
# rather than a value App Store Connect may reject.
if [ "$((10#$version))" -gt 4294967295 ]; then
  echo "error: $version exceeds the 32-bit CFBundleVersion range" >&2
  exit 1
fi

if [ "$apply" -eq 1 ]; then
  [ -f "$plist" ] || {
    echo "error: Info.plist not found: $plist (run tauri ios init first)" >&2
    exit 1
  }
  # Keep the whole pre-build file (plutil re-serializes on every write, so a
  # value-only backup would not restore the committed bytes). A 10-digit
  # CFBundleVersion is this script's timestamp, so an existing backup is kept
  # (the previous injection is still pending a --restore). Anything else means
  # the file was regenerated or restored underneath us: refresh the backup to
  # the current file, which is what "snapshot before injection" means.
  if [ -f "$backup" ]; then
    current="$(read_version "$plist")" || current=""
    [ -n "$current" ] || {
      echo "error: $plist has no readable CFBundleVersion; refusing to inject" >&2
      exit 1
    }
    case "$current" in
      [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) ;;
      *)
        echo "keel-ios: current CFBundleVersion=$current is not a timestamp; refreshing the backup to this file" >&2
        write_backup "$plist" || {
          echo "error: cannot refresh the backup at $backup" >&2
          exit 1
        }
        ;;
    esac
  else
    original="$(read_version "$plist")" || original=""
    [ -n "$original" ] || {
      echo "error: $plist has no readable CFBundleVersion to back up" >&2
      exit 1
    }
    write_backup "$plist" || {
      echo "error: cannot write the backup at $backup" >&2
      exit 1
    }
  fi
  write_version "$plist" "$version"
  echo "keel-ios: injected CFBundleVersion=$version into $plist (original in $backup; run --restore after the build)" >&2
fi

if [ "$raw" -eq 1 ]; then
  printf '%s\n' "$version"
else
  printf 'CFBundleVersion=%s\n' "$version"
fi
