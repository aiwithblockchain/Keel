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
DEFAULT_EXTENSION_PLIST="$ROOT/src-tauri/gen/apple/NotificationService/Info.plist"

usage() {
  cat <<'EOF'
Usage: ios-build-number.sh [--apply | --restore] [--raw] [--plist <path>]

  --apply          write the timestamp CFBundleVersion into the main app and
                   NotificationService Info.plist files, keeping each whole
                   original file for --restore
  --restore        copy each whole original Info.plist back (byte-identical to
                   the committed file) and drop the backups
  --raw            print only the number, for the host display string
  --plist <path>   patch only this Info.plist instead of the default dual
                   app + NotificationService targets

Exit codes: 0 success, 1 failure, 2 bad arguments, 3 --restore found no backup.
EOF
}

apply=0
restore=0
raw=0
custom_plist=0
plist=""
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) apply=1 ;;
    --restore) restore=1 ;;
    --raw) raw=1 ;;
    --plist)
      [ $# -ge 2 ] || { echo "error: --plist requires a path" >&2; exit 2; }
      plist="$2"
      custom_plist=1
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

plists=()
if [ "$custom_plist" -eq 1 ]; then
  plists+=("$plist")
else
  plists+=("$DEFAULT_PLIST" "$DEFAULT_EXTENSION_PLIST")
fi
normalized_plists=()
for target in "${plists[@]}"; do
  target_dir="$(dirname "$target")"
  if [ -d "$target_dir" ]; then
    target="$(cd "$target_dir" && pwd)/$(basename "$target")"
  fi
  normalized_plists+=("$target")
done
plists=("${normalized_plists[@]}")

# Backups live outside the repository so `git status` stays clean (keyed by
# each plist path so several checkouts/targets do not collide).
backup_path_for() {
  local target="$1" key
  key="$(printf '%s' "$target" | /usr/bin/shasum -a 256 | cut -c1-16)"
  printf '%s\n' "${TMPDIR:-/tmp}/keel-ios-cfbundleversion.$key.orig"
}

read_version() {
  /usr/bin/plutil -extract CFBundleVersion raw "$1" 2>/dev/null
}

read_short_version() {
  /usr/bin/plutil -extract CFBundleShortVersionString raw "$1" 2>/dev/null
}

# Write the backup atomically (temp file in the same directory, then rename)
# so an interrupted copy never leaves a truncated backup for --restore.
write_backup() {
  local src="$1"
  local dest="$2"
  local tmp="${dest}.tmp.$$"
  cp -p "$src" "$tmp" || { rm -f "$tmp"; return 1; }
  mv -f "$tmp" "$dest" || { rm -f "$tmp"; return 1; }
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
  # Exit 3 means "nothing to restore": there is no backup for any target,
  # either because nothing was ever injected or because a previous --restore
  # already cleaned it up. A partial restore exits 1 fail-closed.
  restored_count=0
  missing_count=0
  first_original=""
  for target in "${plists[@]}"; do
    backup="$(backup_path_for "$target")"
    if [ ! -f "$backup" ]; then
      echo "error: no backup for $target at $backup (exit 3: nothing was injected or it was already restored);" >&2
      echo "the tracked value is in git — restore it with:" >&2
      echo "  git -C $(dirname "$target") checkout -- $(basename "$target")" >&2
      missing_count=$((missing_count + 1))
      continue
    fi
    original="$(read_version "$backup")" || original=""
    [ -n "$original" ] || {
      echo "error: backup $backup has no readable CFBundleVersion; refusing to restore" >&2
      exit 1
    }
    # The copy replaces the injected file wholesale, so the working tree returns
    # to the committed bytes; a file already identical only needs the cleanup.
    if ! cmp -s "$backup" "$target"; then
      cp "$backup" "$target" || {
        echo "error: cannot copy $backup over $target" >&2
        exit 1
      }
    fi
    /usr/bin/plutil -lint "$target" >/dev/null || {
      echo "error: $target is not a valid property list after restoring" >&2
      exit 1
    }
    written="$(read_version "$target")" || written=""
    if [ "$written" != "$original" ]; then
      echo "error: CFBundleVersion read-back mismatch after restoring $target (expected $original, read ${written:-<missing>}); backup kept at $backup" >&2
      exit 1
    fi
    rm -f "$backup"
    echo "keel-ios: restored CFBundleVersion=$original in $target" >&2
    if [ -z "$first_original" ]; then
      first_original="$original"
    fi
    restored_count=$((restored_count + 1))
  done
  if [ "$missing_count" -gt 0 ]; then
    if [ "$restored_count" -eq 0 ]; then
      exit 3
    fi
    echo "error: restored $restored_count target(s) but $missing_count backup(s) were missing; refusing to report success" >&2
    exit 1
  fi
  if [ "$raw" -eq 1 ]; then
    printf '%s\n' "$first_original"
  else
    printf 'CFBundleVersion=%s\n' "$first_original"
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
  expected_short_set=0
  expected_short=""
  # Read-only preflight for every target before creating any backup or
  # writing any plist: a missing plist, unreadable version, or short-version
  # mismatch must not leave a one-sided backup behind.
  for target in "${plists[@]}"; do
    [ -f "$target" ] || {
      echo "error: Info.plist not found: $target (run tauri ios init first)" >&2
      exit 1
    }
    current="$(read_version "$target")" || current=""
    [ -n "$current" ] || {
      echo "error: $target has no readable CFBundleVersion; refusing to inject" >&2
      exit 1
    }
    short="$(read_short_version "$target")" || short=""
    [ -n "$short" ] || {
      echo "error: $target has no readable CFBundleShortVersionString" >&2
      exit 1
    }
    if [ "$expected_short_set" -eq 0 ]; then
      expected_short="$short"
      expected_short_set=1
    elif [ "$short" != "$expected_short" ]; then
      echo "error: CFBundleShortVersionString mismatch: $target has $short, expected $expected_short" >&2
      exit 1
    fi
  done

  # All targets passed validation; snapshot every target before writing.
  created_backups=()
  for target in "${plists[@]}"; do
    current="$(read_version "$target")" || current=""
    backup="$(backup_path_for "$target")"
    # Keep the whole pre-build file (plutil re-serializes on every write, so a
    # value-only backup would not restore the committed bytes). A 10-digit
    # CFBundleVersion is this script's timestamp, so an existing backup is kept
    # (the previous injection is still pending a --restore). Anything else means
    # the file was regenerated or restored underneath us: refresh the backup to
    # the current file, which is what "snapshot before injection" means.
    if [ -f "$backup" ]; then
      case "$current" in
        [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) ;;
        *)
          echo "keel-ios: current CFBundleVersion=$current is not a timestamp; refreshing the backup to this file" >&2
          if ! write_backup "$target" "$backup"; then
            for created in ${created_backups[@]+"${created_backups[@]}"}; do
              rm -f "$created"
            done
            echo "error: cannot refresh the backup at $backup" >&2
            exit 1
          fi
          ;;
      esac
    else
      if ! write_backup "$target" "$backup"; then
        for created in ${created_backups[@]+"${created_backups[@]}"}; do
          rm -f "$created"
        done
        echo "error: cannot write the backup at $backup" >&2
        exit 1
      fi
      created_backups+=("$backup")
    fi
  done

  for target in "${plists[@]}"; do
    write_version "$target" "$version"
    backup="$(backup_path_for "$target")"
    echo "keel-ios: injected CFBundleVersion=$version into $target (original in $backup; run --restore after the build)" >&2
  done
fi

if [ "$raw" -eq 1 ]; then
  printf '%s\n' "$version"
else
  printf 'CFBundleVersion=%s\n' "$version"
fi
