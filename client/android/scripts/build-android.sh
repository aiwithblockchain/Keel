#!/usr/bin/env bash
# Keel Android 应用构建（按 profile 注入 messaging 基址）。
# 用法: bash scripts/build-android.sh --profile <debug|staging|staging-debug|release> [tauri build 参数…]
#   debug          不注入 KEEL_MESSAGING_BASE_URL（Rust 回退 http://127.0.0.1:8787），--debug 构建
#   staging        注入 https://keel-dev-api.dessage.org，release 构建
#   staging-debug  注入 https://keel-dev-api.dessage.org，--debug 构建（预发联调）
#   release        注入 https://keel-api.dessage.org，release 构建
#
# 其余参数原样透传给 `tauri android build`，例如：
#   bash scripts/build-android.sh --profile release --target aarch64
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

STAGING_BASE_URL="https://keel-dev-api.dessage.org"
RELEASE_BASE_URL="https://keel-api.dessage.org"

PROFILE=""
if [[ "${1:-}" == "--profile" ]]; then
  [[ $# -ge 2 ]] || { printf 'FAIL: --profile needs a value (debug|staging|staging-debug|release)\n' >&2; exit 1; }
  PROFILE="$2"
  shift 2
elif [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 0
elif [[ -n "${1:-}" && "${1:-}" != -* ]]; then
  # Also accept the profile as a bare first argument.
  PROFILE="$1"
  shift
fi

case "$PROFILE" in
  debug|staging|staging-debug|release) ;;
  *)
    sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
    printf 'FAIL: unknown profile %q (use --profile debug|staging|staging-debug|release)\n' "${PROFILE:-}" >&2
    exit 1
    ;;
esac

BUILD_ARGS=(android build)
if [[ "$PROFILE" == "debug" ]]; then
  unset KEEL_MESSAGING_BASE_URL
  BUILD_ARGS+=("--debug")
  TARGET_URL="http://127.0.0.1:8787 (Rust debug default, via adb reverse)"
elif [[ "$PROFILE" == "staging-debug" ]]; then
  export KEEL_MESSAGING_BASE_URL="$STAGING_BASE_URL"
  # Tauri's android build delegates to Gradle; keep it to 4 workers.
  export GRADLE_OPTS="${GRADLE_OPTS:+$GRADLE_OPTS }-Dorg.gradle.workers.max=4"
  BUILD_ARGS+=("--debug")
  TARGET_URL="$KEEL_MESSAGING_BASE_URL (debug build)"
else
  if [[ "$PROFILE" == "staging" ]]; then
    KEEL_MESSAGING_BASE_URL="$STAGING_BASE_URL"
  else
    KEEL_MESSAGING_BASE_URL="$RELEASE_BASE_URL"
  fi
  # The Rust side asserts this too; fail before spending a build on it.
  [[ "$KEEL_MESSAGING_BASE_URL" == https://* ]] \
    || { printf 'FAIL: profile %s must use an https base URL\n' "$PROFILE" >&2; exit 1; }
  export KEEL_MESSAGING_BASE_URL
  TARGET_URL="$KEEL_MESSAGING_BASE_URL"
fi

printf 'Building Android (%s) -> %s\n' "$PROFILE" "$TARGET_URL"
cd "$ROOT"
exec npm run tauri -- "${BUILD_ARGS[@]}" "$@"
