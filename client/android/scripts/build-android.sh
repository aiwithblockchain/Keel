#!/usr/bin/env bash
# Keel Android 应用构建（按 profile 注入 messaging 基址）。
# 用法: bash scripts/build-android.sh --profile <debug|staging|staging-debug|release> [tauri build 参数…]
#   debug          https://keel-dev-api.dessage.org，--debug 构建（staging）
#   staging        https://keel-dev-api.dessage.org，release 构建
#   staging-debug  https://keel-dev-api.dessage.org，--debug 构建（预发联调）
#   release        https://keel-api.dessage.org，release 构建（生产）
#
# 显式覆盖：构建前设置 KEEL_MESSAGING_BASE_URL 即可（debug 构建允许
# http://127.0.0.1:PORT 走 adb reverse；其余 profile 只接受 https）。
#
# 其余参数原样透传给 `tauri android build`，例如：
#   bash scripts/build-android.sh --profile release --target aarch64
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

STAGING_BASE_URL="https://keel-dev-api.dessage.org"
RELEASE_BASE_URL="https://keel-api.dessage.org"

# Tauri's android build delegates to Gradle; keep it to 4 workers.
export GRADLE_OPTS="${GRADLE_OPTS:+$GRADLE_OPTS }-Dorg.gradle.workers.max=4"

PROFILE=""
if [[ "${1:-}" == "--profile" ]]; then
  [[ $# -ge 2 ]] || { printf 'FAIL: --profile needs a value (debug|staging|staging-debug|release)\n' >&2; exit 1; }
  PROFILE="$2"
  shift 2
elif [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 0
elif [[ -n "${1:-}" && "${1:-}" != -* ]]; then
  # Also accept the profile as a bare first argument.
  PROFILE="$1"
  shift
fi

case "$PROFILE" in
  debug|staging|staging-debug|release) ;;
  *)
    sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
    printf 'FAIL: unknown profile %q (use --profile debug|staging|staging-debug|release)\n' "${PROFILE:-}" >&2
    exit 1
    ;;
esac

BUILD_ARGS=(android build)
DEBUG_BUILD=0
DEFAULT_URL="$RELEASE_BASE_URL"
case "$PROFILE" in
  debug) DEBUG_BUILD=1; DEFAULT_URL="$STAGING_BASE_URL" ;;
  staging-debug) DEBUG_BUILD=1; DEFAULT_URL="$STAGING_BASE_URL" ;;
  staging) DEFAULT_URL="$STAGING_BASE_URL" ;;
  release) DEFAULT_URL="$RELEASE_BASE_URL" ;;
esac
if [[ "$DEBUG_BUILD" -eq 1 ]]; then
  BUILD_ARGS+=("--debug")
fi

OVERRIDE="${KEEL_MESSAGING_BASE_URL:-}"
if [[ -n "$OVERRIDE" ]]; then
  KEEL_MESSAGING_BASE_URL="$OVERRIDE"
  ORIGIN="explicit override"
else
  KEEL_MESSAGING_BASE_URL="$DEFAULT_URL"
  ORIGIN="default"
fi
# Matches src-tauri/build.rs: https everywhere; plain v4 loopback http with a
# numeric port only as an explicit local override for debug builds (an empty
# or non-numeric port is rejected here before the build starts).
if [[ "$DEBUG_BUILD" -eq 1 ]]; then
  if [[ "$KEEL_MESSAGING_BASE_URL" == https://* ]]; then
    :
  elif [[ "$KEEL_MESSAGING_BASE_URL" =~ ^http://127\.0\.0\.1:[0-9]+$ ]]; then
    :
  else
    printf 'FAIL: profile %s needs https:// (or http://127.0.0.1:PORT with a numeric port as a debug override)\n' "$PROFILE" >&2
    exit 1
  fi
else
  [[ "$KEEL_MESSAGING_BASE_URL" == https://* ]] \
    || { printf 'FAIL: profile %s must use an https base URL\n' "$PROFILE" >&2; exit 1; }
fi
export KEEL_MESSAGING_BASE_URL
TARGET_URL="$KEEL_MESSAGING_BASE_URL ($ORIGIN)"

printf 'Building Android (%s) -> %s\n' "$PROFILE" "$TARGET_URL"
cd "$ROOT"
exec npm run tauri -- "${BUILD_ARGS[@]}" "$@"
