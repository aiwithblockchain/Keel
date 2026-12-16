#!/usr/bin/env bash
# Keel Android 应用构建（按 profile 注入 messaging 基址）。
# 用法: bash scripts/build-android.sh --profile <debug|staging-debug|release> [tauri build 参数…]
#   debug          https://keel-dev-api.dessage.org，--debug 构建（本机调试）
#   staging-debug  https://keel-dev-api.dessage.org，--debug 构建（预发联调）
#   release        生产地址（取自 core.rs 的 PROD_MESSAGING_BASE_URL），release 构建（对外分发）
#
# 口径：debug = 本机调试专用（可连预发，禁止外发）；release = 生产。对外分发的
# 一切 APK（内测、直发测试者、Play 轨道）只允许 release + 生产地址，无例外。
#
# 显式覆盖：构建前设置 KEEL_MESSAGING_BASE_URL 即可（debug 构建允许
# http://127.0.0.1:PORT 走 adb reverse；release 只接受生产地址）。
#
# --profile release 最终地址必须是生产地址，否则直接失败（覆盖与默认值两条
# 路径都拦，无豁免开关）。生产地址不在此手写，程序化取自 src-tauri/src/core.rs。
#
# 其余参数原样透传给 `tauri android build`，例如：
#   bash scripts/build-android.sh --profile release --target aarch64
set -euo pipefail

# 用法段落即文件头注释；范围由 `set -euo pipefail` 自动定位，避免行号漂移。
usage() {
  local header_end
  header_end="$(grep -n '^set -euo pipefail$' "${BASH_SOURCE[0]}" | head -n 1 | cut -d: -f1)"
  sed -n "2,$((header_end - 1))p" "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# 生产/预发地址都只有一个来源（core.rs），禁止在脚本里手写域名。
CORE_RS="$ROOT/src-tauri/src/core.rs"
[[ -f "$CORE_RS" ]] || { printf 'FAIL: missing %s\n' "$CORE_RS" >&2; exit 1; }
PROD_BASE_URL="$(sed -n 's/^const PROD_MESSAGING_BASE_URL: &str = "\(.*\)";$/\1/p' "$CORE_RS" | head -n 1)"
[[ -n "$PROD_BASE_URL" ]] \
  || { printf 'FAIL: cannot read PROD_MESSAGING_BASE_URL from %s\n' "$CORE_RS" >&2; exit 1; }
STAGING_BASE_URL="$(sed -n 's/^const STAGING_MESSAGING_BASE_URL: &str = "\(.*\)";$/\1/p' "$CORE_RS" | head -n 1)"
[[ -n "$STAGING_BASE_URL" ]] \
  || { printf 'FAIL: cannot read STAGING_MESSAGING_BASE_URL from %s\n' "$CORE_RS" >&2; exit 1; }

# Tauri's android build delegates to Gradle; keep it to 4 workers.
export GRADLE_OPTS="${GRADLE_OPTS:+$GRADLE_OPTS }-Dorg.gradle.workers.max=4"

PROFILE=""
if [[ "${1:-}" == "--profile" ]]; then
  [[ $# -ge 2 ]] || { printf 'FAIL: --profile needs a value (debug|staging-debug|release)\n' >&2; exit 1; }
  PROFILE="$2"
  shift 2
elif [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
elif [[ -n "${1:-}" && "${1:-}" != -* ]]; then
  # Also accept the profile as a bare first argument.
  PROFILE="$1"
  shift
fi

case "$PROFILE" in
  debug|staging-debug|release) ;;
  *)
    usage >&2
    printf 'FAIL: unknown profile %q (use --profile debug|staging-debug|release)\n' "${PROFILE:-}" >&2
    exit 1
    ;;
esac

# release 是唯一可分发形态；再叠 --debug 会产出「debug 包 + 生产地址」的怪组合。
# 分发路径必须跑权威 Gradle 依赖审计，--static 只做静态快检，不能当成整包验过。
if [[ "$PROFILE" == "release" ]]; then
  for arg in "$@"; do
    case "$arg" in
      --debug)
        printf 'FAIL: --profile release conflicts with --debug (release is distribution-only; use --profile debug for local debugging)\n' >&2
        exit 1
        ;;
      --static)
        printf 'FAIL: release/distribution builds must run the authoritative gradle audit; --static is not allowed\n' >&2
        exit 1
        ;;
    esac
  done
fi

BUILD_ARGS=(android build)
DEBUG_BUILD=0
DEFAULT_URL="$PROD_BASE_URL"
case "$PROFILE" in
  debug) DEBUG_BUILD=1; DEFAULT_URL="$STAGING_BASE_URL" ;;
  staging-debug) DEBUG_BUILD=1; DEFAULT_URL="$STAGING_BASE_URL" ;;
  release) DEFAULT_URL="$PROD_BASE_URL" ;;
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

# 对外分发构建只允许生产地址：覆盖成预发（或任何非生产）直接失败，无豁免。
# 默认值路径同样经过这里，防止 core.rs 常量被改偏时静默发出预发包。
if [[ "$PROFILE" == "release" && "$KEEL_MESSAGING_BASE_URL" != "$PROD_BASE_URL" ]]; then
  printf 'FAIL: profile release is a distribution build and must target production (%s); got %s (%s).\n' \
    "$PROD_BASE_URL" "$KEEL_MESSAGING_BASE_URL" "$ORIGIN" >&2
  printf 'Local debugging uses the debug profiles; distribution is release + production only.\n' >&2
  exit 1
fi

# 发布路径：门禁的 Gradle 依赖审计强制开启，KEEL_GRADLE_AUDIT=0 在此路径无效。
if [[ "$PROFILE" == "release" ]]; then
  export KEEL_GATE_ENFORCE=1
fi

export KEEL_MESSAGING_BASE_URL
TARGET_URL="$KEEL_MESSAGING_BASE_URL ($ORIGIN)"

printf 'Building Android (%s) -> %s\n' "$PROFILE" "$TARGET_URL"
cd "$ROOT"
exec npm run tauri -- "${BUILD_ARGS[@]}" "$@"
