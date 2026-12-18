#!/bin/sh
# Store-build gate for the messaging base URL (2026-12-14).
#
# Reads CONFIGURATION, ACTION, KEEL_MESSAGING_BASE_URL, KEEL_MESSAGING_PROD_URL
# and SRCROOT from the environment; contains no domain literals. Called by the
# `Assert Messaging Base URL` build phase and runnable on its own for proof.
#
# Rules (no escape hatch):
# 1. Shape: https, or loopback http in Debug only.
# 2. Archive semantics: a Product>Archive runs target build phases with
#    ACTION=install (not "archive"). ACTION build/clean/test/analyze/
#    build-for-testing/test-without-building (or absent) is a local build;
#    any other ACTION counts as an archive/install. A BUILD_DIR/OBJROOT
#    containing "ArchiveIntermediates" or a set ARCHIVE_PATH is always an
#    archive. Archives are allowed only for the release configuration,
#    whatever the address. Note: `xcodebuild install` also counts as an
#    archive; local install flows that fail are accepted and documented.
#    Simulator archives are exempt: Tauri's debug simulator build archives
#    first, and SDK_NAME (falling back to PLATFORM_NAME) containing
#    "simulator" marks a local simulator artifact that never ships. When both
#    are absent the gate stays fail-closed and treats the run as a device
#    archive. Device archives signed with a development identity are also
#    local debugging artifacts and exempt — in the debug configuration only.
#    Both EXPANDED_CODE_SIGN_IDENTITY and CODE_SIGN_IDENTITY are searched;
#    "Distribution" anywhere wins and rejects, and a pure SHA-1 hash (no
#    readable name) fails closed.
# 3. Release builds must resolve KEEL_MESSAGING_BASE_URL to
#    KEEL_MESSAGING_PROD_URL.
# 4. Archives and release builds also compare the generated Info.plist value
#    against the xcconfig (an unexpanded $(KEEL_MESSAGING_BASE_URL) placeholder
#    is fine; a staging literal or a missing key fails closed).
set -u

echo "keel gate: CONFIGURATION=${CONFIGURATION:-<unset>} ACTION=${ACTION:-<unset>} BUILD_DIR=${BUILD_DIR:-<unset>} OBJROOT=${OBJROOT:-<unset>} ARCHIVE_PATH=${ARCHIVE_PATH:-<unset>} SDK_NAME=${SDK_NAME:-<unset>} PLATFORM_NAME=${PLATFORM_NAME:-<unset>} EXPANDED_CODE_SIGN_IDENTITY=${EXPANDED_CODE_SIGN_IDENTITY:-<unset>} CODE_SIGN_IDENTITY=${CODE_SIGN_IDENTITY:-<unset>} KEEL_APS_ENVIRONMENT=${KEEL_APS_ENVIRONMENT:-<unset>}" >&2

# APNs entitlement environment must match the configuration: debug/staging
# builds use sandbox APNs (development), release builds use production. Fail
# closed on a missing/unrecognised value so an xcconfig mistake cannot ship a
# release build whose aps-environment is development (or a debug package that
# talks to production APNs).
case "${CONFIGURATION:-}" in
  [Dd]ebug|[Ss]taging) aps_expected=development ;;
  [Rr]elease) aps_expected=production ;;
  *)
    echo "error: unsupported CONFIGURATION for KEEL_APS_ENVIRONMENT gate: ${CONFIGURATION:-<unset>} (expected debug/staging/release; see src-tauri/ios-config)" >&2
    exit 1
    ;;
esac
if [ "${KEEL_APS_ENVIRONMENT:-}" != "$aps_expected" ]; then
  echo "error: ${CONFIGURATION} build requires KEEL_APS_ENVIRONMENT=${aps_expected}, got ${KEEL_APS_ENVIRONMENT:-<unset>} (see src-tauri/ios-config)" >&2
  exit 1
fi

case "${KEEL_MESSAGING_BASE_URL:-}" in
  https://*) ;;
  http://127.0.0.1:*|http://localhost:*)
    case "${CONFIGURATION:-}" in
      [Dd]ebug) ;;
      *)
        echo "error: ${CONFIGURATION} build may only use loopback http in Debug; set an https base URL (see src-tauri/ios-config)" >&2
        exit 1
        ;;
    esac
    ;;
  *)
    echo "error: ${CONFIGURATION} build requires an https KEEL_MESSAGING_BASE_URL or a Debug-only loopback http URL (see src-tauri/ios-config)" >&2
    exit 1
    ;;
esac

release_cfg=""
case "${CONFIGURATION:-}" in
  [Rr]elease) release_cfg=1 ;;
esac

is_archive=""
case "${ACTION:-}" in
  ""|build|clean|test|analyze|build-for-testing|test-without-building) ;;
  *) is_archive=1 ;;
esac
case "${BUILD_DIR:-}${OBJROOT:-}" in
  *ArchiveIntermediates*) is_archive=1 ;;
esac
case "${ARCHIVE_PATH:-}" in
  "") ;;
  *) is_archive=1 ;;
esac

# A simulator platform can never produce a shippable package, so simulator
# archives are exempt from the device-archive rule below. Both variables
# missing keeps the fail-closed device behavior.
is_simulator=""
case "${SDK_NAME:-${PLATFORM_NAME:-}}" in
  *[Ss]imulator*) is_simulator=1 ;;
esac

# A device archive with a development signing identity is a local debugging
# artifact (tauri:ios:debug:device archives internally) — but only in the debug
# configuration: a staging archive could be re-signed with a distribution
# certificate later, so it keeps the fail-closed rule even with a development
# identity. Both signing variables are searched together: EXPANDED_CODE_SIGN_IDENTITY
# can be a SHA-1 hash (no readable name), so the name comes from
# CODE_SIGN_IDENTITY (e.g. "iPhone Developer"). Any value containing
# "Distribution" wins and rejects; a pure hash with no name fails closed.
sign_id="${EXPANDED_CODE_SIGN_IDENTITY:-}${CODE_SIGN_IDENTITY:-}"
is_dev_sign=""
case "$sign_id" in
  *[Dd]istribution*) ;;
  *[Dd]evelopment*|*[Dd]eveloper*)
    case "${CONFIGURATION:-}" in
      [Dd]ebug) is_dev_sign=1 ;;
    esac
    ;;
esac

if [ -n "$is_archive" ] && [ -z "$release_cfg" ] && [ -z "$is_simulator" ] && [ -z "$is_dev_sign" ]; then
  echo "error: 设备归档只允许 release 配置 + 生产地址或开发签名；分发签名的 staging/debug 设备归档不得归档、不得上传（CONFIGURATION=${CONFIGURATION:-<unset>}, ACTION=${ACTION:-<unset>}, SDK_NAME=${SDK_NAME:-<unset>}, PLATFORM_NAME=${PLATFORM_NAME:-<unset>}, EXPANDED_CODE_SIGN_IDENTITY=${EXPANDED_CODE_SIGN_IDENTITY:-<unset>}, CODE_SIGN_IDENTITY=${CODE_SIGN_IDENTITY:-<unset>}; see src-tauri/ios-config）" >&2
  exit 1
fi

if [ -n "$release_cfg" ] && { [ -z "${KEEL_MESSAGING_PROD_URL:-}" ] || [ "${KEEL_MESSAGING_BASE_URL:-}" != "${KEEL_MESSAGING_PROD_URL}" ]; }; then
  echo "error: release 构建必须使用生产地址，Staging/Debug 包不得上传；${CONFIGURATION} build resolved KEEL_MESSAGING_BASE_URL=${KEEL_MESSAGING_BASE_URL:-<unset>}, expected KEEL_MESSAGING_PROD_URL=${KEEL_MESSAGING_PROD_URL:-<unset>} (see src-tauri/ios-config)" >&2
  exit 1
fi

if [ -n "$is_archive" ] || [ -n "$release_cfg" ]; then
  plist_val=$(plutil -extract KeelMessagingBaseURL raw "${SRCROOT:-}/keel-ios_iOS/Info.plist" 2>/dev/null) || plist_val=""
  case "$plist_val" in
    '$(KEEL_MESSAGING_BASE_URL)'|"${KEEL_MESSAGING_BASE_URL:-<unset>}"|"${KEEL_MESSAGING_PROD_URL:-<unset>}") ;;
    *)
      echo "error: Info.plist 实际基址与 xcconfig 不一致，禁止用 staging Info.plist 覆盖归档（Info.plist=${plist_val:-<missing>}, xcconfig=${KEEL_MESSAGING_BASE_URL:-<unset>}; see src-tauri/ios-config）" >&2
      exit 1
      ;;
  esac
fi
