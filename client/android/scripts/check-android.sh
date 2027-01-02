#!/usr/bin/env bash
# Keel Android 构建守卫。
# 用法: bash scripts/check-android.sh [--static] [--text-only] [--gradle-audit|--force-gradle-audit] [apk路径]
#   --static  只跑不依赖 APK 的静态检查（CI 用），跳过 ELF 对齐与 zipalign；
#             同时跳过 Gradle 依赖审计（CI 无 JDK/Android SDK），除非显式开启。
#   --text-only  只跑纯文本扫描（grep/awk/python3/unzip 读文件），比 --static
#             再退一步：跳过 TypeScript 类型检查，因此不需 node_modules。
#             这不是验证运行：最后会打印 NOT VERIFIED: text-only scan, typecheck skipped，
#             退出码只代表文本层结果；与 release 门禁（KEEL_GATE_ENFORCE=1）、
#             APK 参数、--gradle-audit/--force-gradle-audit 互斥。
#             文本层 = 本脚本中全部 grep/awk/python3 文本断言（含扫码 JNI/Kotlin
#             签名与依赖声明扫描、vendored AAR 的 XML 比对）；非文本层 = tsc 类型
#             检查、Gradle 依赖树、APK/dex/zipalign 二进制检查。
#   --gradle-audit  显式开启 Gradle 依赖树审计（releaseRuntimeClasspath），精确
#                   校验 Firebase/GMS allowlist（仅 firebase-messaging 闭包与批准
#                   的 play-services 传递项；禁 ML Kit / journeyapps / 其他）。默认开启。
#   --force-gradle-audit  无视 KEEL_GRADLE_AUDIT=0 强制审计（发布路径用）。
#   环境变量：KEEL_GRADLE_AUDIT=0 是本地唯一关闭方式；KEEL_GATE_ENFORCE=1
#   等价于 --force-gradle-audit，由 build-android.sh 的 release 路径传入。
#
# 注意：src-tauri/gen/android 由 Tauri 生成并纳入版本管理。执行
# `tauri android init`、删除后重生成或升级 CLI 后，targetSdk 会回到模板
# 默认值 37，必须改回 36 并重新运行本脚本。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="$ROOT/src-tauri/gen/android/app"
GRADLE="$APP/build.gradle.kts"
MANIFEST="$APP/src/main/AndroidManifest.xml"

STATIC=0
# 纯文本模式：与 --static 同为无 APK 检查，但连 tsc 也不跑。
TEXT_ONLY=0
# 依赖审计默认开启；KEEL_GRADLE_AUDIT=0 是本地唯一关闭方式，--force-gradle-audit
# / KEEL_GATE_ENFORCE=1 会无视它（发布路径）。
GRADLE_AUDIT=1
GRADLE_AUDIT_EXPLICIT=0
GRADLE_AUDIT_FORCED=0
if [[ "${KEEL_GRADLE_AUDIT:-1}" == "0" ]]; then
  GRADLE_AUDIT=0
fi
if [[ "${KEEL_GATE_ENFORCE:-0}" == "1" ]]; then
  GRADLE_AUDIT_FORCED=1
fi
APK_ARG=""
for arg in "$@"; do
  case "$arg" in
    --static) STATIC=1 ;;
    --text-only) TEXT_ONLY=1; STATIC=1 ;;
    --gradle-audit) GRADLE_AUDIT=1; GRADLE_AUDIT_EXPLICIT=1 ;;
    --force-gradle-audit) GRADLE_AUDIT=1; GRADLE_AUDIT_FORCED=1 ;;
    -h|--help) sed -n '2,/^set -euo pipefail/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) APK_ARG="$arg" ;;
  esac
done
# 纯文本扫描不是验证运行，不能顶替任何发布/构建门禁。KEEL_GATE_ENFORCE=1 是
# release 路径的标记（build-android.sh 注入），--gradle-audit 与 APK 参数同样
# 要求外部工具链——三者与 --text-only 同时出现都是调用方错误，直接拒绝。
if [[ "$TEXT_ONLY" -eq 1 ]]; then
  if [[ "${KEEL_GATE_ENFORCE:-0}" == "1" ]]; then
    printf 'FAIL: --text-only cannot serve a release gate (KEEL_GATE_ENFORCE=1)\n' >&2
    exit 1
  fi
  if [[ "$GRADLE_AUDIT_EXPLICIT" -eq 1 || "$GRADLE_AUDIT_FORCED" -eq 1 ]]; then
    printf 'FAIL: --text-only cannot be combined with --gradle-audit or --force-gradle-audit\n' >&2
    exit 1
  fi
  if [[ -n "$APK_ARG" ]]; then
    printf 'FAIL: --text-only does not inspect an APK; drop the path argument\n' >&2
    exit 1
  fi
  printf '[gate] text-only scan: typecheck skipped (not a verification run)\n'
fi
if [[ "$GRADLE_AUDIT_FORCED" -eq 1 ]]; then
  GRADLE_AUDIT=1
elif [[ "$STATIC" -eq 1 && "$GRADLE_AUDIT_EXPLICIT" -eq 0 ]]; then
  GRADLE_AUDIT=0
fi

OK_COUNT=0
FAIL_COUNT=0
SKIP_COUNT=0
# Fail-collect: every check runs and reports its own line, and the summary at
# the end decides the exit code. `LAST_CHECK_OK` lets the label `ok` that
# aggregates a group of assertions stay silent when any of them failed.
LAST_CHECK_OK=1

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  FAIL_COUNT=$((FAIL_COUNT + 1))
  LAST_CHECK_OK=0
}
ok() {
  if [[ "$LAST_CHECK_OK" -eq 1 ]]; then
    printf 'OK: %s\n' "$*"
    OK_COUNT=$((OK_COUNT + 1))
  fi
  LAST_CHECK_OK=1
}
skip() {
  printf 'SKIP: %s\n' "$*"
  SKIP_COUNT=$((SKIP_COUNT + 1))
  LAST_CHECK_OK=1
}
finish() {
  # 纯文本模式不是验证运行：这一行是给日志与 CI 阅读者的固定标记，出现即表示
  # 类型检查没有跑过，退出码只覆盖文本层。
  if [[ "$TEXT_ONLY" -eq 1 ]]; then
    printf 'NOT VERIFIED: text-only scan, typecheck skipped\n'
  fi
  printf 'SUMMARY: %d ok, %d failed, %d skipped\n' \
    "$OK_COUNT" "$FAIL_COUNT" "$SKIP_COUNT"
  if [[ "$FAIL_COUNT" -gt 0 ]]; then
    exit 1
  fi
  exit 0
}

[[ -f "$GRADLE" ]] || fail "missing $GRADLE"
[[ -f "$MANIFEST" ]] || fail "missing $MANIFEST"

grep -Eq 'targetSdk[[:space:]]*=[[:space:]]*36([^0-9]|$)' "$GRADLE" \
  || fail "targetSdk must be 36 in build.gradle.kts"
ok "targetSdk = 36"

grep -Eq 'minSdk[[:space:]]*=[[:space:]]*30([^0-9]|$)' "$GRADLE" \
  || fail "minSdk must be 30 in build.gradle.kts"
grep -Eq '"minSdkVersion"[[:space:]]*:[[:space:]]*30([^0-9]|$)' "$ROOT/src-tauri/tauri.conf.json" \
  || fail "bundle.android.minSdkVersion must be 30 in tauri.conf.json"
ok "minSdk = 30"

# 分发包必须连生产：构建脚本从 core.rs 取生产地址并对 release 硬门禁，
# build.rs 编译期再拦一次；脚本手写生产域名、保留 release 形态的预发包
# profile，或出现任何豁免开关（如 KEEL_INTERNAL_BUILD）都视为漂移。
#
# 锚点：修改需评审（主 PM / bob）。这是全仓库唯一允许手写的生产域名字面量；
# 其余位置（core.rs 的 PROD_MESSAGING_BASE_URL、build-android.sh、build.rs、
# iOS xcconfig）都必须与它一致，或从 core.rs 常量程序化提取。
PROD_HOST_ANCHOR="https://keel-api.dessage.org"
BUILD_SCRIPT="$ROOT/scripts/build-android.sh"
BUILD_RS="$ROOT/src-tauri/build.rs"
IOS_BASE_XCCONFIG="$ROOT/../ios/src-tauri/ios-config/Base.xcconfig"
[[ -f "$BUILD_SCRIPT" ]] || fail "missing $BUILD_SCRIPT"
[[ -f "$BUILD_RS" ]] || fail "missing $BUILD_RS"
if ! python3 -I - "$BUILD_SCRIPT" "$ROOT/src-tauri/src/core.rs" "$BUILD_RS" \
  "$PROD_HOST_ANCHOR" "$IOS_BASE_XCCONFIG" <<'PY'
import os
import re
import sys

failures = []


def fail(message):
    failures.append(message)
    print(f"FAIL: {message}", file=sys.stderr)


script, core, build_rs = (
    open(path, encoding="utf-8").read() for path in sys.argv[1:4]
)
anchor, ios_path = sys.argv[4], sys.argv[5]
match = re.search(r'^const PROD_MESSAGING_BASE_URL: &str = "([^"]+)";$', core, re.M)
if not match:
    fail("core.rs has no PROD_MESSAGING_BASE_URL literal")
    sys.exit(1)
prod = match.group(1)
if prod != anchor:
    fail(
        f"core.rs PROD_MESSAGING_BASE_URL ({prod}) drifted from the "
        f"production anchor ({anchor})"
    )
# 跨端一致性：iOS 生产地址同样只能等于锚点。client/ios 存在时 fail-closed
# （xcconfig 缺失即 FAIL）；完全不含 iOS 的裁剪检出不受影响。
if os.path.isdir(os.path.dirname(ios_path)):
    if not os.path.isfile(ios_path):
        fail(f"Base.xcconfig missing ({ios_path}) although client/ios exists")
    else:
        ios = open(ios_path, encoding="utf-8").read()
        ios_match = re.search(r"^KEEL_MESSAGING_PROD_URL\s*=\s*(\S+)\s*$", ios, re.M)
        if not ios_match:
            fail("Base.xcconfig has no KEEL_MESSAGING_PROD_URL line")
        else:
            # xcconfig 用 `/$()/` 转义 `//`；还原成普通 URL 再比对。
            ios_prod = ios_match.group(1).replace("/$()/", "//")
            if ios_prod != anchor:
                fail(
                    f"iOS KEEL_MESSAGING_PROD_URL ({ios_prod}) drifted from the "
                    f"production anchor ({anchor})"
                )
if prod in script:
    fail(
        "build-android.sh must not hard-code the production relay "
        f"({prod}); read PROD_MESSAGING_BASE_URL from core.rs instead"
    )
if "PROD_MESSAGING_BASE_URL" not in script:
    fail("build-android.sh must read PROD_MESSAGING_BASE_URL from core.rs")
if "STAGING_MESSAGING_BASE_URL" not in script:
    fail("build-android.sh must read STAGING_MESSAGING_BASE_URL from core.rs")
if (
    '"$PROFILE" == "release" && "$KEEL_MESSAGING_BASE_URL" != "$PROD_BASE_URL"'
    not in script
):
    fail("build-android.sh must hard-gate --profile release to the production relay")
if "--profile release conflicts with --debug" not in script:
    fail("build-android.sh must reject --profile release combined with --debug")
if "KEEL_INTERNAL_BUILD" in script or "KEEL_INTERNAL_BUILD" in build_rs:
    fail("no release gate escape switch is allowed (KEEL_INTERNAL_BUILD found)")
if "debug|staging-debug|release" not in script:
    fail("build-android.sh profiles must be debug|staging-debug|release")
if re.search(r"^\s*staging\)", script, re.M):
    fail("build-android.sh must not offer a release-shaped staging profile")
if "PROD_MESSAGING_BASE_URL" not in build_rs or "effective == prod" not in build_rs:
    fail("src-tauri/build.rs must compare the effective release relay with production")
if "if !debug {" not in build_rs:
    fail("src-tauri/build.rs must gate every non-debug build, with no exclusion")
if failures:
    sys.exit(1)
print(
    f"OK: production anchor {anchor} pins core.rs"
    + (" and the iOS Base.xcconfig;" if os.path.isfile(ios_path) else ";")
    + " no staging release profile"
)
PY
then
  fail "production-anchor checks failed"
fi
ok "release builds target production"

# 只在主 build.gradle.kts 校验 cleartext；其他 gradle 文件出现同名占位符则视为绕过。
OTHER_CLEARTEXT="$(grep -Rl --include='*.gradle' --include='*.gradle.kts' --include='*.kts' \
  'usesCleartextTraffic' "$APP" 2>/dev/null | grep -vFx "$GRADLE" || true)"
[[ -z "$OTHER_CLEARTEXT" ]] \
  || fail "usesCleartextTraffic also set outside build.gradle.kts: $OTHER_CLEARTEXT"

if ! python3 -I - "$GRADLE" "$MANIFEST" <<'PY'
import re
import sys

failures = []
gradle = open(sys.argv[1], encoding="utf-8").read()
manifest = open(sys.argv[2], encoding="utf-8").read()

if "android:usesCleartextTraffic" not in manifest:
    failures.append("manifest does not use the usesCleartextTraffic placeholder")

assign = re.compile(r'manifestPlaceholders\["usesCleartextTraffic"\]\s*=\s*"(true|false)"')

lines = gradle.splitlines()
hits = []
for idx, line in enumerate(lines):
    text = line.strip()
    if "usesCleartextTraffic" not in text or text.startswith("//"):
        continue
    if not assign.fullmatch(text):
        failures.append(f"unexpected usesCleartextTraffic assignment: {text}")
        continue
    hits.append((idx, assign.fullmatch(text).group(1)))

if len(hits) != 2:
    failures.append(
        "expected exactly two usesCleartextTraffic assignments "
        "(defaultConfig false, debug true)"
    )


def block_of(idx):
    for line in reversed(lines[: idx + 1]):
        match = re.search(r'getByName\("(\w+)"\)', line)
        if match:
            return match.group(1)
        if re.search(r"\bdefaultConfig\s*\{", line):
            return "defaultConfig"
    return ""


for idx, value in hits:
    block = block_of(idx)
    expected = "defaultConfig" if value == "false" else "debug"
    if block != expected:
        failures.append(
            f'usesCleartextTraffic = "{value}" must be in {expected}, '
            f'found in {block or "unknown"}'
        )

if failures:
    print("\n".join(f"FAIL: {message}" for message in failures), file=sys.stderr)
    sys.exit(1)
print("OK: release cleartext disabled (debug only override)")
PY
then
  fail "cleartext checks failed"
fi
ok "cleartext disabled for release"

grep -Eq 'android:allowBackup="false"' "$MANIFEST" \
  || fail 'android:allowBackup="false" missing'
grep -Eq 'android:dataExtractionRules="@xml/data_extraction_rules"' "$MANIFEST" \
  || fail "dataExtractionRules missing"
grep -Eq 'android:fullBackupContent="@xml/backup_rules"' "$MANIFEST" \
  || fail "fullBackupContent missing"
grep -Eq 'android:roundIcon="@mipmap/ic_launcher_round"' "$MANIFEST" \
  || fail "roundIcon missing"
ok "backup disabled and round icon declared"

MAIN_ACTIVITY="$APP/src/main/java/com/huaxia/keel/MainActivity.kt"
PLATFORM_SOURCE="$APP/src/main/java/com/huaxia/keel/KeelPlatform.kt"
if ! python3 -I - "$MAIN_ACTIVITY" "$PLATFORM_SOURCE" "$MANIFEST" <<'PY'
import sys
import xml.etree.ElementTree as ET


def strip_comments(text):
    """Removes Kotlin comments without touching string or char literals."""
    out = []
    i = 0
    state = "code"
    quote = ""
    while i < len(text):
        ch = text[i]
        nxt = text[i + 1] if i + 1 < len(text) else ""
        if state == "code":
            if text.startswith('"""', i):
                out.append('"""')
                i += 3
                state = "raw"
            elif ch in ("'", '"'):
                out.append(ch)
                quote = ch
                i += 1
                state = "string"
            elif ch == "/" and nxt == "/":
                i += 2
                state = "line"
            elif ch == "/" and nxt == "*":
                i += 2
                state = "block"
            else:
                out.append(ch)
                i += 1
        elif state == "line":
            if ch == "\n":
                out.append(ch)
                state = "code"
            i += 1
        elif state == "block":
            if ch == "*" and nxt == "/":
                i += 2
                state = "code"
            else:
                if ch == "\n":
                    out.append(ch)
                i += 1
        elif state == "string":
            out.append(ch)
            if ch == "\\" and i + 1 < len(text):
                out.append(text[i + 1])
                i += 2
            else:
                if ch == quote:
                    state = "code"
                i += 1
        else:  # raw string
            if text.startswith('"""', i):
                out.append('"""')
                i += 3
                state = "code"
            else:
                out.append(ch)
                i += 1
    return "".join(out)


failures = []


def fail(message):
    print(f"FAIL: {message}", file=sys.stderr)
    failures.append(message)


main = strip_comments(open(sys.argv[1], encoding="utf-8").read())
platform = strip_comments(open(sys.argv[2], encoding="utf-8").read())

for needle in (
    "super.onCreate(",
    "KeelPlatform.armBackGuard()",
    "KeelPlatform.consumeBackWhileBooting()",
    "KeelPlatform.bindBackCallback(",
    # API 35+ routes back through the dispatcher; without this callback the
    # boot window cannot be covered at all.
    "onBackPressedDispatcher.addCallback(",
):
    if needle not in main:
        fail(f"MainActivity must contain {needle}")

# The callback only wins over Tauri's because it is registered later: Tauri
# adds its own callback during super.onCreate, and dispatcher callbacks run in
# reverse registration order.
super_at = main.find("super.onCreate(")
callback_at = main.find("onBackPressedDispatcher.addCallback(")
if super_at > callback_at:
    fail("MainActivity must register the back callback after super.onCreate")

for needle in (
    "fun armBackGuard",
    "fun releaseBackGuard",
    "fun resetBackGuard",
    "callback.isEnabled",
):
    if needle not in platform:
        fail(f"KeelPlatform boot back guard is missing {needle}")

android = "{http://schemas.android.com/apk/res/android}"
values = set()
for activity in ET.parse(sys.argv[3]).getroot().iter("activity"):
    name = activity.get(android + "name") or ""
    if not name.endswith("MainActivity"):
        continue
    values.update(filter(None, (activity.get(android + "configChanges") or "").split("|")))
if not values:
    fail("MainActivity has no android:configChanges")
for flag in ("navigation", "touchscreen", "colorMode"):
    if flag not in values:
        fail(f"MainActivity configChanges must include {flag}")
# fontScale is intentionally excluded: WebView reads it at creation or container
# adopt (AwContents.adopt() -> updateContext()); onConfigurationChanged does not
# update font size. Declaring it would suppress recreation but leave stale text,
# so keep recreation and let T9 fix the back-guard rebind.
# density is not verified this round, so it is conservatively left out.
for flag in ("density", "fontScale"):
    if flag in values:
        hint = (
            "WebView reads fontScale only at creation/adopt"
            if flag == "fontScale"
            else "density is not verified; conservatively excluded"
        )
        fail(f"MainActivity configChanges must not include {flag}: {hint}")

if failures:
    sys.exit(1)
print("OK: boot back guard wired (dispatcher callback, configChanges)")
PY
then
  fail "boot back guard checks failed"
fi
ok "boot back guard wired"

# JNI 导出名必须与 PLATFORM_CLASS 同步：Kotlin `external fun nativeComplete`
# 在包名重命名后需要新的 Java_<mangled>_nativeComplete。名字不一致时运行期
# 抛 UnsatisfiedLinkError，而 Kotlin 的 complete() 会吞掉它，Rust 侧只能等
# recv_timeout。这里从 bridge.rs 的 PLATFORM_CLASS 派生期望符号并断言存在。
BRIDGE_SOURCE="$ROOT/src-tauri/src/platform/android/bridge.rs"
[[ -f "$BRIDGE_SOURCE" ]] || fail "missing $BRIDGE_SOURCE"
if ! python3 -I - "$BRIDGE_SOURCE" <<'PY'
import re
import sys


def strip_rust_comments(text):
    """Removes // and /* */ comments while preserving string literals."""
    out = []
    i = 0
    state = "code"
    length = len(text)
    while i < length:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < length else ""
        if state == "code":
            if ch == "/" and nxt == "/":
                i += 2
                state = "line"
            elif ch == "/" and nxt == "*":
                i += 2
                state = "block"
            elif ch == '"':
                out.append(ch)
                i += 1
                state = "string"
            else:
                out.append(ch)
                i += 1
        elif state == "line":
            if ch == "\n":
                out.append(ch)
                state = "code"
            i += 1
        elif state == "block":
            if ch == "*" and nxt == "/":
                i += 2
                state = "code"
            else:
                if ch == "\n":
                    out.append(ch)
                i += 1
        else:  # string literal
            out.append(ch)
            if ch == "\\" and i + 1 < length:
                out.append(text[i + 1])
                i += 2
            else:
                if ch == '"':
                    state = "code"
                i += 1
    return "".join(out)


source = open(sys.argv[1], encoding="utf-8").read()
match = re.search(r'PLATFORM_CLASS\s*:\s*&str\s*=\s*"([^"]+)"', source)
if not match:
    print("FAIL: PLATFORM_CLASS not found in bridge.rs", file=sys.stderr)
    sys.exit(1)
expected = "Java_" + match.group(1).replace(".", "_") + "_nativeComplete"
lifecycle_expected = "Java_" + match.group(1).replace(".", "_") + "_nativeLifecycleEvent"
push_match = re.search(r'PUSH_CLASS\s*:\s*&str\s*=\s*"([^"]+)"', source)
if not push_match:
    print("FAIL: PUSH_CLASS not found in bridge.rs", file=sys.stderr)
    sys.exit(1)
push_prefix = "Java_" + push_match.group(1).replace(".", "_") + "_"
push_expected = {
    push_prefix + "nativePushTokenRefreshed",
    push_prefix + "nativePushWake",
}
required = {expected, lifecycle_expected} | push_expected

stripped = strip_rust_comments(source)
exports = re.findall(r"\bfn\s+(Java_com_[A-Za-z0-9_]+)\s*\(", stripped)
missing = sorted(required - set(exports))
if missing:
    print(
        "FAIL: bridge.rs must export " + ", ".join(missing) + " (derived from PLATFORM_CLASS)",
        file=sys.stderr,
    )
stale = sorted(set(exports) - required)
if stale:
    print(
        "FAIL: bridge.rs still exports stale JNI name(s): " + ", ".join(stale),
        file=sys.stderr,
    )
if missing or stale:
    sys.exit(1)
print(f"OK: JNI exports match PLATFORM_CLASS/PUSH_CLASS ({', '.join(sorted(required))})")
PY
then
  fail "JNI export checks failed"
fi
ok "JNI export matches PLATFORM_CLASS"

# B1 生物识别接线：alias 必须与 Kotlin 的 KEY_ALIAS 同源；三条命令必须同时
# 出现在 debug/release handler；TS 客户端调用名必须与契约目录一致。
if ! python3 -I - "$BRIDGE_SOURCE" "$PLATFORM_SOURCE" "$ROOT/src-tauri/src/lib.rs" \
  "$ROOT/src/core.ts" "$ROOT/../../packages/contracts/src/commands.ts" <<'PY'
import re
import sys


def strip_comments(text):
    """Removes // and /* */ comments while preserving string literals."""
    out = []
    i = 0
    state = "code"
    length = len(text)
    while i < length:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < length else ""
        if state == "code":
            if ch == "/" and nxt == "/":
                i += 2
                state = "line"
            elif ch == "/" and nxt == "*":
                i += 2
                state = "block"
            elif ch == '"':
                out.append(ch)
                i += 1
                state = "string"
            else:
                out.append(ch)
                i += 1
        elif state == "line":
            if ch == "\n":
                out.append(ch)
                state = "code"
            i += 1
        elif state == "block":
            if ch == "*" and nxt == "/":
                i += 2
                state = "code"
            else:
                if ch == "\n":
                    out.append(ch)
                i += 1
        else:  # string literal
            out.append(ch)
            if ch == "\\" and i + 1 < length:
                out.append(text[i + 1])
                i += 2
            else:
                if ch == '"':
                    state = "code"
                i += 1
    return "".join(out)


bridge, platform, lib, core, commands = (
    strip_comments(open(p, encoding="utf-8").read()) for p in sys.argv[1:]
)

failures = []


def fail(message):
    print(f"FAIL: {message}", file=sys.stderr)
    failures.append(message)

kotlin_alias = re.search(r'KEY_ALIAS\s*=\s*"([^"]+)"', platform)
rust_alias = re.search(r'BIO_BLOB_REF\s*:\s*&str\s*=\s*"([^"]+)"', bridge)
if not kotlin_alias or not rust_alias:
    fail("biometric alias constant missing (KEY_ALIAS / BIO_BLOB_REF)")
    sys.exit(1)
if kotlin_alias.group(1) != rust_alias.group(1):
    fail(
        "biometric alias mismatch: "
        f"Kotlin {kotlin_alias.group(1)!r} != bridge {rust_alias.group(1)!r}"
    )

for needle in (
    "AUTH_BIOMETRIC_STRONG",
    "setUserAuthenticationRequired(true)",
    "setInvalidatedByBiometricEnrollment(true)",
    "deleteEntry(KEY_ALIAS)",
):
    if needle not in platform:
        fail(f"KeelPlatform.kt must contain {needle}")

for command in (
    "vault_enable_biometric",
    "vault_disable_biometric",
    "vault_unlock_biometric",
):
    registered = lib.count(f"commands::{command}")
    if registered != 2:
        fail(f"{command} must be registered in both debug and release handlers (found {registered})")
    if f'"{command}"' not in core:
        fail(f"client/android/src/core.ts must invoke {command}")
    if command not in commands:
        fail(f"contracts COMMANDS is missing {command}")

if failures:
    sys.exit(1)
print("OK: biometric alias/commands/TS wiring")
PY
then
  fail "biometric wiring checks failed"
fi
ok "biometric alias/commands/TS wiring"

if ! python3 -I - "$APP/src" <<'PY'
import glob
import os
import sys
import xml.etree.ElementTree as ET

# FileProvider 允许暴露的目录白名单。新增分享/拍照目录时必须同时改这里。
# 相机只能写 FileProvider 映射目录：占位文件放 filesDir/camera-staging，
# 拍完立即移入 dataDir/media-tmp/shell/drafts（内核根无 FileProvider 可映射类型）。
# 剪贴板图片复制写入 filesDir/clipboard-staging，供系统粘贴时按 URI 读取。
ALLOWED = {
    ("external-files-path", "Pictures/"),
    ("files-path", "camera-staging/"),
    ("files-path", "clipboard-staging/"),
}


def local(tag):
    # 带命名空间时 ElementTree 给出 {ns}tag；FileProvider 按局部名匹配，这里保持一致。
    return tag.rsplit("}", 1)[-1]


failures = []


def fail(*lines):
    failures.append("\n".join(str(line) for line in lines))
    print(*lines, sep="\n", file=sys.stderr)


def resources(base):
    if not os.path.isdir(base):
        fail(f"FAIL: {base} not found")
        return
    for source_set in sorted(os.listdir(base)):
        res = os.path.join(base, source_set, "res")
        if os.path.isdir(res):
            yield from glob.glob(os.path.join(res, "xml*", "*.xml"))


bad = []
found = 0
for path in sorted(resources(sys.argv[1])):
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError as exc:
        fail(f"FAIL: {path}: {exc}")
        continue
    if local(root.tag) != "paths":
        continue
    found += 1
    # 每个 paths 资源独立校验：必须恰等于白名单，空资源、子集或重复条目都算失败
    # （res/xml-vXX 会覆盖 res/xml，按并集校验会漏掉被覆盖的空资源）。
    entries = [(local(e.tag), e.get("path") or "") for e in root]
    rel = os.path.relpath(path, sys.argv[1])
    if len(entries) != len(set(entries)):
        bad.append(f"{rel}: duplicate entries")
    for tag, value in sorted(set(entries) - ALLOWED):
        bad.append(f"{rel}: <{tag}> path='{value}'")
    for tag, value in sorted(ALLOWED - set(entries)):
        bad.append(f"{rel}: missing <{tag}> path='{value}'")
if not found:
    fail("FAIL: no FileProvider <paths> resource found")
if bad:
    fail(
        "FAIL: FileProvider paths must exactly match allowlist (no root/absolute/../ paths)",
        "  " + "\n  ".join(bad),
        "  allowed: " + ", ".join(f"<{t} path='{p}'>" for t, p in sorted(ALLOWED)),
    )
if failures:
    sys.exit(1)
print(f"OK: FileProvider paths match allowlist ({found} resource)")
PY
then
  fail "FileProvider checks failed"
fi
ok "FileProvider paths restricted to allowlist"

# 单根分子目录：内核独占 media-tmp/kernel，壳只允许操作 media-tmp/shell；
# shell 下再分 drafts（UI 取消/dispose/发送后清理）与 received（锁/登出/退出
# 清理，UI 清理绝不碰）。壳代码不得引用 kernel 子目录。
KEEL_MEDIA="$APP/src/main/java/com/huaxia/keel/KeelMedia.kt"
[[ -f "$KEEL_MEDIA" ]] || fail "missing $KEEL_MEDIA"
KEEL_CLIPBOARD_IMAGE="$APP/src/main/java/com/huaxia/keel/KeelClipboardImage.kt"
[[ -f "$KEEL_CLIPBOARD_IMAGE" ]] || fail "missing $KEEL_CLIPBOARD_IMAGE"
grep -Fq 'MEDIA_ROOT = "media-tmp"' "$KEEL_MEDIA" \
  || fail "KeelMedia.kt must declare MEDIA_ROOT = \"media-tmp\""
grep -Fq 'SHELL_DIR = "shell"' "$KEEL_MEDIA" \
  || fail "KeelMedia.kt must declare SHELL_DIR = \"shell\""
grep -Fq 'DRAFTS_DIR = "drafts"' "$KEEL_MEDIA" \
  || fail "KeelMedia.kt must declare DRAFTS_DIR = \"drafts\""
grep -Fq 'RECEIVED_DIR = "received"' "$KEEL_MEDIA" \
  || fail "KeelMedia.kt must declare RECEIVED_DIR = \"received\""
grep -Fq 'SHELL_DIR).apply { mkdirs() }' "$KEEL_MEDIA" \
  || fail "KeelMedia.kt shell base dir must end at SHELL_DIR"
grep -A1 -F 'private fun tempDir' "$KEEL_MEDIA" | grep -Fq 'DRAFTS_DIR' \
  || fail "tempDir() must derive from SHELL_DIR/DRAFTS_DIR"
awk '/fun mediaCleanup\(/,/^    }$/' "$KEEL_MEDIA" | grep -Fq 'tempDir(context)' \
  || fail "mediaCleanup must delete through tempDir (drafts only)"
if awk '/fun mediaCleanup\(/,/^    }$/' "$KEEL_MEDIA" | grep -Fq 'receivedDir'; then
  fail "mediaCleanup must never touch received/"
fi
awk '/fun mediaCleanupAll\(/,/^    }$/' "$KEEL_MEDIA" | grep -Fq 'receivedDir(context)' \
  || fail "mediaCleanupAll must clear received/ (lock/logout/exit)"
awk '/fun mediaCleanupReceived\(/,/^    }$/' "$KEEL_MEDIA" | grep -Fq 'receivedDir(context)' \
  || fail "mediaCleanupReceived must clear received/ (explicit logout)"
if awk '/fun mediaCleanupReceived\(/,/^    }$/' "$KEEL_MEDIA" | grep -Fq 'tempDir'; then
  fail "mediaCleanupReceived must never touch drafts/"
fi
if grep -Fq 'fun cleanupStale' "$KEEL_MEDIA"; then
  fail "cleanupStale belongs to the fenced Rust startup sweep, not KeelMedia"
fi
grep -Fq 'starts_with("received-")' "$ROOT/src-tauri/src/cache.rs" \
  || fail "the startup shell sweep must clear legacy received-* files at the shell root"
grep -Fq 'fn startup_shell_sweep' "$ROOT/src-tauri/src/cache.rs" \
  || fail "cache.rs must own the synchronous startup shell sweep"
grep -Fq 'cache::startup_shell_sweep' "$ROOT/src-tauri/src/core.rs" \
  || fail "core startup must run the shell sweep under its storage lease"
awk '/fn startup_maintenance\(/,/^}/' "$ROOT/src-tauri/src/cache.rs" \
  | grep -Fq 'dirs.clipboard_staging' \
  || fail "startup maintenance must clear clipboard-staging"
awk '/fn startup_shell_sweep\(/,/^}/' "$ROOT/src-tauri/src/cache.rs" \
  | grep -Fq 'dirs.clipboard_staging' \
  || fail "the startup shell sweep must clear clipboard-staging"
awk '/fn clear\(/,/^}/' "$ROOT/src-tauri/src/cache.rs" \
  | grep -Fq 'dirs.clipboard_staging' \
  || fail "cache clear must clear clipboard-staging"
grep -Fq 'File(context.filesDir, "camera-staging")' "$KEEL_MEDIA" \
  || fail "camera staging must be filesDir/camera-staging (matches the FileProvider files-path)"
grep -Fq 'File(context.filesDir, "clipboard-staging")' "$KEEL_MEDIA" \
  || fail "clipboard staging must be filesDir/clipboard-staging (matches the FileProvider files-path)"
if grep -F 'File(context.filesDir, "clipboard-staging")' "$KEEL_MEDIA" | grep -Fq 'mkdirs'; then
  fail "clipboard staging cleanup must not mkdirs the staging directory"
fi
grep -Fq 'internal const val CLIPBOARD_STAGING_DIR_NAME = "clipboard-staging"' "$KEEL_CLIPBOARD_IMAGE" \
  || fail "KeelClipboardImage.kt must declare CLIPBOARD_STAGING_DIR_NAME = \"clipboard-staging\""
grep -Fq 'const CLIPBOARD_STAGING_DIR: &str = "clipboard-staging";' "$ROOT/src-tauri/src/core.rs" \
  || fail "core.rs must declare CLIPBOARD_STAGING_DIR = \"clipboard-staging\""
grep -Fq 'path="clipboard-staging/"' "$APP/src/main/res/xml/file_paths.xml" \
  || fail "file_paths.xml must map clipboard-staging/"
grep -B1 -F 'fun writeImage(context: Context, bytes: ByteArray?, mime: String?): Boolean' \
  "$KEEL_CLIPBOARD_IMAGE" | grep -Fq '@JvmStatic' \
  || fail "KeelClipboardImage.writeImage must stay @JvmStatic with its JNI signature"
grep -Fq 'const CLIPBOARD_IMAGE_CLASS: &str = "com.huaxia.keel.KeelClipboardImage";' "$BRIDGE_SOURCE" \
  || fail "bridge.rs must keep CLIPBOARD_IMAGE_CLASS = com.huaxia.keel.KeelClipboardImage"
grep -Fq '(Landroid/content/Context;[BLjava/lang/String;)Z' "$BRIDGE_SOURCE" \
  || fail "bridge.rs must keep the KeelClipboardImage.writeImage JNI signature"
if grep -Eq '"media-tmp/kernel"|"kernel"' "$KEEL_MEDIA"; then
  fail "KeelMedia.kt must not address the kernel media subtree"
fi
grep -Fq 'MEDIA_ROOT_DIR: &str = "media-tmp"' "$ROOT/src-tauri/src/core.rs" \
  || fail "core.rs must declare MEDIA_ROOT_DIR = \"media-tmp\""
grep -Fq 'MEDIA_SHELL_DIR: &str = "shell"' "$ROOT/src-tauri/src/core.rs" \
  || fail "core.rs must declare MEDIA_SHELL_DIR = \"shell\""
grep -Fq 'MEDIA_RECEIVED_DIR: &str = "received"' "$ROOT/src-tauri/src/core.rs" \
  || fail "core.rs must declare MEDIA_RECEIVED_DIR = \"received\""
grep -Fq '.join(MEDIA_ROOT_DIR).join(MEDIA_SHELL_DIR)' "$ROOT/src-tauri/src/core.rs" \
  || fail "core.rs shell media base must be derived from the shared consts"
grep -Fq '.join(MEDIA_RECEIVED_DIR)' "$ROOT/src-tauri/src/core.rs" \
  || fail "core.rs adopted downloads must land in shell/received"
grep -Fq '"received-{}.{}"' "$ROOT/src-tauri/src/media/received.rs" \
  || fail "media/received.rs must format deterministic received-<mediaId> names"
grep -Fq 'received_file_name(' "$ROOT/src-tauri/src/core.rs" \
  || fail "core.rs adopted downloads must use deterministic received-<mediaId> names"
grep -Fq 'fn received_extension_whitelist' "$ROOT/src-tauri/src/media/received.rs" \
  || fail "media/received.rs must expose the single-source extension whitelist"
grep -Fq 'fn safe_media_id' "$ROOT/src-tauri/src/media/received.rs" \
  || fail "media/received.rs must own safe media id validation"
ok "media temp dirs split (shell subtree only)"

# P1b-1b 两阶段壳写入：`stage-` 文件只由 Rust adopt helper 创建/删除；Kotlin 只写
# 传入路径、不再自行生成 drafts 文件名；锁/登出/退出/fail-closed 都清 camera-staging。
MEDIA_RS="$ROOT/src-tauri/src/media/mod.rs"
grep -Fq 'STAGE_PREFIX: &str = "stage-"' "$MEDIA_RS" \
  || fail "media/mod.rs must declare the stage- staging prefix"
grep -Fq 'fn commit_staged' "$MEDIA_RS" \
  || fail "media/mod.rs must own the two-phase commit helper"
grep -Fq 'fn adopt_staged_pair' "$MEDIA_RS" \
  || fail "media/mod.rs must own the picker/camera pair adopt helper"
grep -Fq 'fn commit_staged_existing' "$MEDIA_RS" \
  || fail "media/mod.rs must own the recorder stop commit helper"
for entry in 'fn pick_image' 'fn pick_images' 'fn image_to_jpeg' 'fn record_start' 'fn record_stop'; do
  grep -Fq "$entry" "$MEDIA_RS" || fail "media/mod.rs lost the $entry entry"
done
awk '/fn pick_image\(/,/^}/' "$MEDIA_RS" | grep -Fq 'adopt_staged_pair(' \
  || fail "pick_image must adopt through adopt_staged_pair"
awk '/fn pick_images\(/,/^}/' "$MEDIA_RS" | grep -Fq 'adopt_staged_pair(' \
  || fail "pick_images must adopt through adopt_staged_pair"
awk '/fn image_to_jpeg\(/,/^}/' "$MEDIA_RS" | grep -Fq 'adopt_staged(' \
  || fail "image_to_jpeg must adopt through adopt_staged"
awk '/fn record_start\(/,/^}/' "$MEDIA_RS" | grep -Fq 'create_stage_files(' \
  || fail "record_start must write into a helper-created staging file"
awk '/fn record_stop\(/,/^}/' "$MEDIA_RS" | grep -Fq 'commit_staged_existing(' \
  || fail "record_stop must commit through commit_staged_existing"
awk '/fun mediaImport\(/,/^    }$/' "$KEEL_MEDIA" | grep -Fq 'stagedMain' \
  || fail "KeelMedia.mediaImport must write into the staged main path"
awk '/fun mediaCleanupAll\(/,/^    }$/' "$KEEL_MEDIA" | grep -Fq 'cameraStagingDir(context)' \
  || fail "mediaCleanupAll must clear camera-staging (lock/exit/fail-closed)"
awk '/fun mediaCleanupReceived\(/,/^    }$/' "$KEEL_MEDIA" | grep -Fq 'cameraStagingDir(context)' \
  || fail "mediaCleanupReceived must clear camera-staging (logout)"
awk '/fun mediaCleanupAll\(/,/^    }$/' "$KEEL_MEDIA" | grep -Fq 'cleanupClipboardStaging(context)' \
  || fail "mediaCleanupAll must clear clipboard-staging via the fail-closed helper (lock/exit/fail-closed)"
awk '/fun mediaCleanupReceived\(/,/^    }$/' "$KEEL_MEDIA" | grep -Fq 'cleanupClipboardStaging(context)' \
  || fail "mediaCleanupReceived must clear clipboard-staging via the fail-closed helper (logout)"
if awk '/fun mediaCleanup\(/,/^    }$/' "$KEEL_MEDIA" | grep -Eq 'clipboardStagingDir|cleanupClipboardStaging'; then
  fail "mediaCleanup must never touch clipboard staging (drafts only)"
fi
grep -Fq 'cleanupClipboardStagingDir(context.filesDir, clipboardStagingDir(context))' "$KEEL_MEDIA" \
  || fail "clipboard staging cleanup must route through the fail-closed helper"
awk '/fun cleanupClipboardStagingDir\(/,/^}/' "$KEEL_MEDIA" | grep -Fq 'Files.isSymbolicLink(dir.toPath())' \
  || fail "clipboard staging cleanup must fail closed on a symlinked directory"
awk '/fun cleanupClipboardStagingDir\(/,/^}/' "$KEEL_MEDIA" | grep -Fq 'canonicalDir.parentFile != filesDir.canonicalFile' \
  || fail "clipboard staging cleanup must verify the canonical parent is filesDir"
if awk '/fun cleanupClipboardStagingDir\(/,/^}/' "$KEEL_MEDIA" | grep -Fq 'mkdirs'; then
  fail "clipboard staging cleanup must not recreate the directory with mkdirs"
fi
if grep -Eq 'File\(tempDir\(context\), "(import|send|voice|capture)-' "$KEEL_MEDIA"; then
  fail "Kotlin must not name drafts files itself (stage- files belong to the adopt helper)"
fi
grep -Fq 'for path in [&dirs.camera_staging, &dirs.legacy]' "$ROOT/src-tauri/src/core.rs" \
  || fail "the erase segment must clear camera-staging and the legacy media tree"
grep -Fq 'let Err(error) = std::fs::remove_dir_all(&dirs.clipboard_staging)' "$ROOT/src-tauri/src/core.rs" \
  || fail "the erase segment must clear clipboard-staging"
grep -Fq '"{label}: clipboard_staging could not be removed"' "$ROOT/src-tauri/src/core.rs" \
  || fail "the erase clipboard-staging failure log must use a static label"
if awk '/remove_dir_all\(&dirs.clipboard_staging\)/,/^            }$/' "$ROOT/src-tauri/src/core.rs" \
  | grep -Fq 'path.display()'; then
  fail "the erase clipboard-staging failure must not log the directory path"
fi
grep -Fq 'erasing_account_data_clears_camera_staging_and_the_legacy_media_tree' \
  "$ROOT/src-tauri/src/core.rs" \
  || fail "the erase camera-staging coverage must stay pinned by its test"
ok "shell draft writes are two-phase (stage- via adopt helpers)"

# Android HTTPS：reqwest 的 rustls 验证器必须在启动时初始化，否则首次 https
# 请求会在 tokio worker 上 panic 且命令永不 settle。TLS 未就绪时 messaging
# 只对 https 失败关闭，debug 的 http loopback 不受影响。
TLS_RS="$ROOT/src-tauri/src/platform/android/tls.rs"
[[ -f "$TLS_RS" ]] || fail "missing $TLS_RS"
grep -Fq 'rustls-platform-verifier = "=0.7.1"' "$ROOT/src-tauri/Cargo.toml" \
  || fail "Cargo.toml must pin rustls-platform-verifier = 0.7.1 (same instance as reqwest)"
grep -Fq 'jni022 = { package = "jni", version = "0.22" }' "$ROOT/src-tauri/Cargo.toml" \
  || fail "Cargo.toml must alias jni 0.22 for the verifier initialization"
# The verifier's JVM component is vendored (raw.githubusercontent.com is not
# reachable here); Gradle must see the local repo before the upstream archive.
grep -Fq 'rustls-maven' "$ROOT/src-tauri/gen/android/build.gradle.kts" \
  || fail "Gradle must register the vendored rustls AAR repository"
# The vendored AAR must be exactly the version the Rust crate locked. A 0.7.x
# bump without vendoring would otherwise silently resolve online (offline
# builds then fail) or drift from the crate.
LOCK_VER=$(awk '/^name = "rustls-platform-verifier-android"$/{f=1; next}
  f && /^version = /{gsub(/[",]/,""); print $3; exit}' "$ROOT/src-tauri/Cargo.lock")
[[ -n "$LOCK_VER" ]] || fail "Cargo.lock has no rustls-platform-verifier-android"
AAR_FILE="$ROOT/src-tauri/gen/android/rustls-maven/org/rustls/rustls-platform-verifier/$LOCK_VER/rustls-platform-verifier-$LOCK_VER.aar"
[[ -f "$AAR_FILE" ]] \
  || fail "no vendored AAR for Cargo.lock version $LOCK_VER ($AAR_FILE)"
sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}
AAR_SHA=""
if [[ -f "$AAR_FILE" ]]; then
  AAR_SHA=$(sha256_of "$AAR_FILE")
  [[ "$AAR_SHA" == "aa021794230fbc2f0be355999e2cf67398dd563de066a2e17001ffbd0b69101b" ]] \
    || fail "vendored AAR sha256 is $AAR_SHA, expected aa021794…; update README and get it re-reviewed"
fi
POM_FILE="$(dirname "$AAR_FILE")/rustls-platform-verifier-$LOCK_VER.pom"
POM_SHA=""
if [[ -f "$POM_FILE" ]]; then
  POM_SHA=$(sha256_of "$POM_FILE")
  [[ "$POM_SHA" == "78dcb69a1a20e91e72017de9a67104bba1874a7ecc8e6dcdfb2fe1a85de6b362" ]] \
    || fail "vendored POM sha256 is $POM_SHA, expected 78dcb69a…; update README and get it re-reviewed"
else
  fail "missing vendored POM for $LOCK_VER"
fi
# One verifier version only: a split would reintroduce two rustls instances.
RP_COUNT=$(grep -c '^name = "rustls-platform-verifier"$' "$ROOT/src-tauri/Cargo.lock" || true)
[[ "$RP_COUNT" -eq 1 ]] \
  || fail "Cargo.lock must contain exactly one rustls-platform-verifier (found $RP_COUNT)"
RP_VER=$(awk '/^name = "rustls-platform-verifier"$/{f=1; next}
  f && /^version = /{gsub(/[",]/,""); print $3; exit}' "$ROOT/src-tauri/Cargo.lock")
[[ "$RP_VER" == "0.7.1" ]] \
  || fail "rustls-platform-verifier must stay 0.7.1 (found ${RP_VER:-none})"
# The AAR's manifest injects a networkSecurityConfig whose base-config forbids
# cleartext, which would break the debug loopback. App resources with the same
# name override it: strict in src/main (release), cleartext-permitted in debug.
grep -Fq 'cleartextTrafficPermitted="false"' \
  "$ROOT/src-tauri/gen/android/app/src/main/res/xml/network_security_config.xml" \
  || fail "release networkSecurityConfig must keep cleartext disabled"
# The audited app copy must stay byte-identical to the AAR's own resource; an
# AAR upgrade that changes it has to update both or this gate fails.
[[ -n "$(command -v unzip 2>/dev/null)" ]] || fail "unzip is required to verify the vendored AAR"
AAR_NSC_SHA=$(unzip -p "$AAR_FILE" res/xml/network_security_config.xml 2>/dev/null \
  | { if command -v shasum >/dev/null 2>&1; then shasum -a 256; else sha256sum; fi; } \
  | awk '{print $1}' || true)
[[ -n "$AAR_NSC_SHA" ]] || fail "AAR has no res/xml/network_security_config.xml"
MAIN_NSC_SHA=$({ if command -v shasum >/dev/null 2>&1; then shasum -a 256; else sha256sum; fi; } \
  < "$ROOT/src-tauri/gen/android/app/src/main/res/xml/network_security_config.xml" \
  | awk '{print $1}')
[[ "$MAIN_NSC_SHA" == "$AAR_NSC_SHA" ]] \
  || fail "main networkSecurityConfig sha256 ($MAIN_NSC_SHA) must match the AAR copy ($AAR_NSC_SHA)"
grep -Fq '<base-config cleartextTrafficPermitted="false" />' \
  "$ROOT/src-tauri/gen/android/app/src/debug/res/xml/network_security_config.xml" \
  || fail "debug networkSecurityConfig must keep cleartext disabled by default"
# Debug must keep the AAR's CRL/OCSP allowlist (the platform verifier fetches
# those over http) and only add the loopback hosts on top of it.
MAIN_DOMAINS=$(grep -c '<domain ' "$ROOT/src-tauri/gen/android/app/src/main/res/xml/network_security_config.xml")
DEBUG_DOMAINS=$(grep -c '<domain ' "$ROOT/src-tauri/gen/android/app/src/debug/res/xml/network_security_config.xml")
[[ "$DEBUG_DOMAINS" -ge $((MAIN_DOMAINS + 4)) ]] \
  || fail "debug networkSecurityConfig must keep the AAR allowlist ($MAIN_DOMAINS domains) plus 4 loopback entries (found $DEBUG_DOMAINS)"
grep -Fq '>c.pki.goog</domain>' \
  "$ROOT/src-tauri/gen/android/app/src/debug/res/xml/network_security_config.xml" \
  || fail "debug networkSecurityConfig must keep the AAR CRL allowlist (c.pki.goog)"
for loopback in 127.0.0.1 localhost ::1 10.0.2.2; do
  grep -Fq ">$loopback</domain>" \
    "$ROOT/src-tauri/gen/android/app/src/debug/res/xml/network_security_config.xml" \
    || fail "debug networkSecurityConfig must allow the loopback host $loopback"
done
grep -Fq 'class org.rustls.platformverifier' "$ROOT/src-tauri/gen/android/app/proguard-rules.pro" \
  || fail "release R8 must keep the JNI-only verifier classes"
grep -Fq 'init_with_env' "$TLS_RS" \
  || fail "tls.rs must initialize the platform verifier"
# Guard the single-level shape: the verifier result must stay a `Result<(), _>`
# bound explicitly, so no future edit can silently drop its Err.
grep -Fq 'let init: Result<(),' "$TLS_RS" \
  || fail "tls.rs must bind the verifier init result as Result<(), _> and propagate it"
grep -Fq 'vm_ptr.is_null()' "$TLS_RS" \
  || fail "tls.rs must reject a null JavaVM before from_raw"
grep -Fq 'catch_unwind(ndk_context::android_context)' "$TLS_RS" \
  || fail "tls.rs must turn a missing ndk-context into an error, never a panic"
grep -Fq 'init_rustls_platform_verifier' "$ROOT/src-tauri/src/lib.rs" \
  || fail "run() must initialize the TLS verifier before any request"
grep -Fq 'fn is_https_url' "$ROOT/src-tauri/src/core.rs" \
  || fail "core.rs must define the case-insensitive https check"
[[ $(grep -Fc 'is_https_url(&base_url)' "$ROOT/src-tauri/src/core.rs") -ge 2 ]] \
  || fail "both https gates must use is_https_url(&base_url)"
grep -Fq 'fn https_gate_is_scheme_case_insensitive' "$ROOT/src-tauri/src/core.rs" \
  || fail "core.rs must test mixed-case https schemes"
grep -Fq 'std::panic::catch_unwind(ndk_context::android_context)' "$ROOT/src-tauri/src/core.rs" \
  || fail "log_warn must not panic when ndk-context is missing"
grep -Fq 'tls_ready()' "$ROOT/src-tauri/src/core.rs" \
  || fail "messaging() must fail closed for https when TLS is not ready"
ok "TLS platform verifier wiring"

# WebView 版本启动守卫：index.html 必须内联 ES5 守卫，阈值与 vite build.target 同步为 108。
# es2021 本身只需 Chrome/WebView 85+，但 viewport 的 interactive-widget 需 108+，
# 守卫统一按 108 拦截；缺了守卫，过旧 WebView 会白屏或布局异常。
# 断言直接落在守卫 <script> 的实际脚本体上（而非注释锚点），并按脚本文本位置与
# type="module" 比较行号；删掉或移动脚本、只留注释都会失败。
INDEX_HTML="$ROOT/index.html"
VITE_CONFIG="$ROOT/vite.config.ts"
ACCEPTANCE_GUARD="$ROOT/scripts/acceptance/10-webview-guard.mjs"
[[ -f "$INDEX_HTML" ]] || fail "missing $INDEX_HTML"
[[ -f "$VITE_CONFIG" ]] || fail "missing $VITE_CONFIG"
[[ -f "$ACCEPTANCE_GUARD" ]] || fail "missing $ACCEPTANCE_GUARD"

# 缩放锁定：viewport 声明 + 壳侧关闭 WebView 缩放并复位残留比例。
grep -Fq 'maximum-scale=1.0' "$INDEX_HTML" \
  || fail "client/android/index.html must lock the viewport (maximum-scale=1.0)"
grep -Fq 'user-scalable=no' "$INDEX_HTML" \
  || fail "client/android/index.html must set user-scalable=no"
grep -Fq 'setSupportZoom(false)' "$MAIN_ACTIVITY" \
  || fail "MainActivity must disable WebView zoom (setSupportZoom(false))"
grep -Fq 'setBuiltInZoomControls(false)' "$MAIN_ACTIVITY" \
  || fail "MainActivity must disable the built-in zoom controls"
grep -Fq 'setDisplayZoomControls(false)' "$MAIN_ACTIVITY" \
  || fail "MainActivity must hide the built-in zoom controls"
grep -Fq 'zoomBy(1f / webView.scale)' "$MAIN_ACTIVITY" \
  || fail "MainActivity must restore a restored WebView's scale to 1.0"
ok "WebView zoom locked"
if ! python3 -I - "$INDEX_HTML" "$VITE_CONFIG" "$ACCEPTANCE_GUARD" <<'PY'
import re
import sys

failures = []
raw = open(sys.argv[1], encoding="utf-8").read()

# Blank out HTML comments with equal-length whitespace so offsets and line
# numbers stay stable. A guard wrapped in <!-- --> is not executed by the
# browser, so it must not satisfy this check.
html = re.sub(
    r"<!--.*?-->",
    lambda match: re.sub(r"[^\n]", " ", match.group(0)),
    raw,
    flags=re.S,
)


def line_of(offset):
    return html.count("\n", 0, offset) + 1


def fail(message):
    print(f"FAIL: {message}", file=sys.stderr)
    failures.append(message)


# Guard against an unclosed `<!--`: the browser would swallow everything after
# it (white screen), even though the guard script text is still present.
if "<!--" in html:
    fail("index.html has an unclosed HTML comment (<!-- without -->)")

# NOTE known limitations (text-level check, not a JS parser):
#  1. The HTML comment pass is textual: a literal `<!--` inside a JS string
#     would be treated as an HTML comment.
#  2. If several inline classic scripts exist, the first one containing the
#     guard identifiers is the one checked.
#  3. Regex literals and template ${...} interpolation are not special-cased.
# The current guard has none of these shapes; keep it that way or move this
# check to a real parser.
def strip_comments(source, blank_strings=False):
    """Strip comments; report terminal state and invalid newlines in strings.

    Returns (text, end_state, bad_string_newline). end_state is one of
    code/line/block/string. A // comment may legally run to EOF (state "line"),
    but EOF inside a block comment or quote is unterminated. JavaScript also
    forbids an unescaped newline inside ' or " strings, so that is flagged even
    when later quotes would rebalance the scanner.

    With blank_strings=True, string literal contents (quotes included) are
    replaced by spaces so text hidden inside a string cannot satisfy a code
    assertion. Structure and line breaks are preserved.
    """
    out = []
    index = 0
    length = len(source)
    state = "code"
    quote = ""
    bad_string_newline = False
    while index < length:
        char = source[index]
        nxt = source[index + 1] if index + 1 < length else ""
        if state == "code":
            if char == "/" and nxt == "/":
                out.append("  ")
                index += 2
                state = "line"
            elif char == "/" and nxt == "*":
                out.append("  ")
                index += 2
                state = "block"
            elif char in ("'", '"', "`"):
                quote = char
                out.append(" " if blank_strings else char)
                index += 1
                state = "string"
            else:
                out.append(char)
                index += 1
        elif state == "line":
            if char == "\n":
                out.append("\n")
                state = "code"
            else:
                out.append(" ")
            index += 1
        elif state == "block":
            if char == "*" and nxt == "/":
                out.append("  ")
                index += 2
                state = "code"
            else:
                out.append("\n" if char == "\n" else " ")
                index += 1
        else:  # string literal
            if char == "\n" and quote != "`":
                # Unescaped newline in a ' or " string: invalid JavaScript.
                bad_string_newline = True
            out.append("\n" if char == "\n" else (" " if blank_strings else char))
            if char == "\\" and index + 1 < length:
                escaped = source[index + 1]
                out.append(
                    "\n" if escaped == "\n" else (" " if blank_strings else escaped)
                )
                index += 2
            else:
                if char == quote:
                    state = "code"
                index += 1
    # "code"/"line" mean clean EOF (a line comment may legally run to EOF);
    # "block"/"string" mean the script or config is unterminated.
    return "".join(out), state, bad_string_newline


# 守卫是不带 type 属性的内联经典 <script>；以稳定标识定位它。
scripts = list(
    re.finditer(r"<script(?![^>]*\btype\s*=)[^>]*>(.*?)</script>", html, re.S)
)
guard = None
for match in scripts:
    # Locate by raw identifiers so an unclosed block comment cannot hide the
    # script and turn the failure into a generic "missing guard" message.
    raw_body = match.group(1)
    if "MIN_CHROME_MAJOR" in raw_body and "renderGuard" in raw_body:
        guard = match
        break
if guard is None:
    fail(
        "index.html has no executed inline WebView guard <script> "
        "(expected MIN_CHROME_MAJOR and renderGuard); old WebView would white-screen"
    )
    sys.exit(1)

body, end_state, bad_string_newline = strip_comments(guard.group(1))
# An unclosed block comment or string literal leaves the script unparseable;
# the browser runs the guard but throws, so fail instead of passing on
# identifiers that happen to precede it.
if end_state == "block":
    fail("WebView guard script has an unclosed block comment (/* without */)")
if bad_string_newline or end_state == "string":
    fail(
        "WebView guard script has an unclosed string literal "
        "(\" ' or ` without a closing quote)"
    )
for needle in ('ua.indexOf("Android")', "MIN_CHROME_MAJOR", "renderGuard"):
    if needle not in body:
        fail(f"WebView guard script is missing {needle}")
if not re.search(r"MIN_CHROME_MAJOR\s*=\s*108(?![\w.$])", body):
    fail(
        "WebView guard threshold must be MIN_CHROME_MAJOR = 108 "
        "(es2021 needs 85, interactive-widget needs 108; sync with "
        "vite.config.ts build.target es2021)"
    )

# The live guard must compare against the constant, not a hard-coded number.
# Blank strings so a comparison hidden in a string cannot satisfy the check.
guard_clean, _guard_state, _guard_bad_string = strip_comments(
    guard.group(1), blank_strings=True
)
if not re.search(r"\bmajor\s*<\s*MIN_CHROME_MAJOR\b", guard_clean):
    fail(
        "WebView guard script must compare `major < MIN_CHROME_MAJOR`; "
        "a hard-coded threshold would silently drift"
    )

# The acceptance script carries the same threshold; it must not drift from the
# guard (the fifth copy of this number). Strip comments first so a commented-out
# constant cannot satisfy the check.
threshold = re.search(r"MIN_CHROME_MAJOR\s*=\s*(\d+)", body)
if not threshold:
    fail("index.html guard has no numeric MIN_CHROME_MAJOR assignment")
    sys.exit(1)
index_major = int(threshold.group(1))
acceptance_clean, acceptance_state, acceptance_bad_string = strip_comments(
    open(sys.argv[3], encoding="utf-8").read(), blank_strings=True
)
if acceptance_state == "block" or acceptance_state == "string" or acceptance_bad_string:
    fail("10-webview-guard.mjs has an unterminated comment or string literal")
acceptance_major = re.search(
    r"const\s+MIN_CHROME_MAJOR\s*=\s*(\d+)\s*;", acceptance_clean
)
if not acceptance_major:
    fail("10-webview-guard.mjs is missing `const MIN_CHROME_MAJOR = <n>;`")
    sys.exit(1)
if int(acceptance_major.group(1)) != index_major:
    fail(
        "10-webview-guard.mjs MIN_CHROME_MAJOR "
        f"({acceptance_major.group(1)}) must equal the index.html guard "
        f"threshold ({index_major})"
    )
# The runtime comparison must reference the constant, not a hard-coded number.
if not re.search(r"\bmajor\s*<\s*MIN_CHROME_MAJOR\b", acceptance_clean):
    fail(
        "10-webview-guard.mjs must compare `major < MIN_CHROME_MAJOR`; "
        "a hard-coded threshold would silently drift"
    )
if (
    "guardNeededFor(107)" not in acceptance_clean
    or "guardNeededFor(108)" not in acceptance_clean
):
    fail(
        "10-webview-guard.mjs must keep the 107/108 boundary sanity check "
        "(107 blocked, 108 allowed)"
    )

module = re.search(r"<script[^>]*\btype\s*=\s*['\"]module['\"]", html)
if not module:
    fail('index.html has no <script type="module"> application entry')
    sys.exit(1)

guard_line = line_of(guard.start())
module_line = line_of(module.start())
if guard_line >= module_line:
    fail(
        f"WebView guard <script> (line {guard_line}) must appear before the "
        f'application module script (line {module_line})'
    )
if not failures:
    print(
        f"OK: WebView startup guard present (threshold 108, "
        f"script line {guard_line} < module line {module_line})"
    )

# vite 构建目标：与守卫阈值同步，剥注释后要求生效的 target 恰为 es2021。
vite_clean, vite_state, vite_bad_string_newline = strip_comments(
    open(sys.argv[2], encoding="utf-8").read()
)
if vite_state == "block":
    fail(
        "vite.config.ts has an unclosed block comment (/* without */); "
        "it cannot be parsed and the WebView guard sync check is unsafe"
    )
if vite_bad_string_newline or vite_state == "string":
    fail(
        "vite.config.ts has an unclosed string literal "
        "(\" ' or ` without a closing quote); it cannot be parsed"
    )
active = []
for line in vite_clean.splitlines():
    code = line.strip()
    match = re.fullmatch(r"target\s*:\s*(['\"])([^'\"]+)\1\s*,?", code)
    if match:
        active.append(match.group(2))
if active != ["es2021"]:
    fail(
        "vite.config.ts build.target must be exactly 'es2021' "
        "(es2021 needs Chrome/WebView 85; interactive-widget needs 108); "
        "keep it in sync with the index.html WebView guard threshold 108. "
        f"Found active target(s): {active}"
    )
if failures:
    sys.exit(1)
print("OK: vite build.target = es2021 (sync with WebView guard threshold 108)")
PY
then
  fail "WebView guard checks failed"
fi
ok "WebView startup guard present (threshold 108, before app module)"
ok "vite build.target = es2021"

# client/android/src 只会经 vite/esbuild 转译，不做类型校验；这里补一次 tsc。
# 依赖 packages/ui、packages/contracts 的 .ts 后缀导入，故开启 allowImportingTsExtensions。
# --text-only 跳过这一步：tsc 需要 node_modules，属外部工具链而非文本扫描。
if [[ "$TEXT_ONLY" -eq 1 ]]; then
  skip "TypeScript checks not run (--text-only); the final NOT VERIFIED line records it"
else
  REPO_ROOT="$(cd "$ROOT/../.." && pwd)"
  TSC="$REPO_ROOT/node_modules/.bin/tsc"
  [[ -x "$TSC" ]] || fail "missing tsc at $TSC (run npm install at repo root)"
  "$TSC" --noEmit -p "$ROOT/tsconfig.json" || fail "client/android/src failed TypeScript checks"
  ok "client/android/src TypeScript checks"
fi

# 媒体预览依赖 asset 协议：scope 必须恰好覆盖内核下载目录与壳草稿目录，
# CSP 必须允许 asset 主机，否则图片/语音在 WebView 里加载失败。
TAURI_CONF="$ROOT/src-tauri/tauri.conf.json"
[[ -f "$TAURI_CONF" ]] || fail "missing $TAURI_CONF"
if ! python3 -I - "$TAURI_CONF" <<'PY'
import json
import sys

failures = []
security = json.load(open(sys.argv[1], encoding="utf-8")).get("app", {}).get("security", {})
asset = security.get("assetProtocol") or {}
if asset.get("enable") is not True:
    failures.append("app.security.assetProtocol.enable must be true")
scope = asset.get("scope") or []
expected = {"$APPLOCALDATA/media-tmp/**"}
if len(scope) != 1 or set(scope) != expected:
    failures.append(
        "assetProtocol scope must be exactly "
        f"{sorted(expected)}, found {scope}"
    )
directives = {}
for part in (security.get("csp") or "").split(";"):
    tokens = part.strip().split()
    if tokens:
        directives[tokens[0]] = set(tokens[1:])
for directive in ("img-src", "media-src"):
    if "http://asset.localhost" not in directives.get(directive, set()):
        failures.append(f"CSP {directive} must allow http://asset.localhost")
if failures:
    print("\n".join(f"FAIL: {message}" for message in failures), file=sys.stderr)
    sys.exit(1)
print("OK: asset protocol scope and CSP wired for media")
PY
then
  fail "asset protocol / CSP checks failed"
fi
ok "asset protocol scope and CSP for media"

# S7 周期缓存清理：Kotlin Worker/调度器、Rust JNI 导出与桥接签名必须同源；
# WorkManager 依赖必须是精确版本（无 + / 范围），清单变更需主 PM 登记。
CACHE_KOTLIN="$APP/src/main/java/com/huaxia/keel/KeelCache.kt"
CACHE_RUST="$ROOT/src-tauri/src/cache.rs"
[[ -f "$CACHE_KOTLIN" ]] || fail "missing $CACHE_KOTLIN"
if ! python3 -I - "$GRADLE" "$CACHE_KOTLIN" "$CACHE_RUST" "$BRIDGE_SOURCE" <<'PY'
import re
import sys

gradle = open(sys.argv[1], encoding="utf-8").read()
kotlin = open(sys.argv[2], encoding="utf-8").read()
rust = open(sys.argv[3], encoding="utf-8").read()
bridge = open(sys.argv[4], encoding="utf-8").read()


failures = []


def fail(message):
    print("FAIL: " + message, file=sys.stderr)
    failures.append(message)


def strip_comments(source):
    source = re.sub(r"/\*.*?\*/", "", source, flags=re.S)
    return re.sub(r"//[^\n]*", "", source)


for needle, why in [
    ("class KeelCacheWorker", "worker class"),
    ("external fun nativeRunKernelCleanup(context: Context): Boolean", "native signature"),
    ('System.loadLibrary("keel_android_lib")', "library load fallback"),
    ("cancelUniqueWork(WORK_NAME)", "cancel before re-arm"),
    ("ExistingPeriodicWorkPolicy.REPLACE", "REPLACE re-arm"),
    ("object KeelCache", "scheduler object"),
    ("fun schedule(context: Context, interval: String)", "schedule entry"),
]:
    if needle not in kotlin:
        fail(f"KeelCache.kt missing {why}: {needle}")

if not re.search(r"@JvmStatic\s+external fun nativeRunKernelCleanup", kotlin):
    fail(
        "nativeRunKernelCleanup must be @JvmStatic, otherwise the JNI symbol "
        "becomes Java_..._00024Companion_... and the worker crashes at runtime"
    )

export = "Java_com_huaxia_keel_KeelCacheWorker_nativeRunKernelCleanup"
if export not in strip_comments(rust):
    fail(f"cache.rs must export {export}")
if "cache_view_clear_locked(" not in strip_comments(rust):
    fail("the worker must clear through the kernel's cache_view_clear_locked")
if "cache_view_clear(" in strip_comments(rust):
    fail(
        "cache.rs must not call the public cache_view_clear; the kernel keeps "
        "only cache_view_clear_locked for fence holders"
    )

if '"com.huaxia.keel.KeelCache"' not in bridge:
    fail("bridge.rs must call com.huaxia.keel.KeelCache")
if '"(Landroid/content/Context;Ljava/lang/String;)V"' not in bridge:
    fail("KeelCache.schedule bridge signature drifted")

if not re.search(
    r'implementation\("androidx\.work:work-runtime:\d+\.\d+\.\d+"\)', gradle
):
    fail("androidx.work:work-runtime must be pinned to an exact version")
if failures:
    sys.exit(1)
print("OK: cache scheduling wiring (worker, JNI, REPLACE, pinned WorkManager)")
PY
then
  fail "cache scheduling checks failed"
fi
ok "cache scheduling wiring"

# P1b-2 公开面收窄：内核只保留 cache_view_clear_locked(&Lease, ...)，壳的两处
# 维护入口与 JNI worker 都必须持租约调用 locked 变体；调用方传入已持有的同一租约。
LOCKED_CALLS=$(grep -Fc 'cache_view_clear_locked(' "$CACHE_RUST" || true)
[[ "$LOCKED_CALLS" -ge 2 ]] \
  || fail "cache.rs startup_maintenance and clear must both call cache_view_clear_locked"
if grep -Fq 'cache_view_clear(' "$CACHE_RUST" "$ROOT/src-tauri/src/core.rs"; then
  fail "the Android shell must not reference the public cache_view_clear (P1b-2)"
fi
grep -Fq 'fn startup_maintenance(' "$CACHE_RUST" || fail "cache.rs lost startup_maintenance"
grep -Fq 'lease: &Lease' "$CACHE_RUST" \
  || fail "cache.rs maintenance entries must take the caller's lease"
grep -Fq 'crate::cache::startup_maintenance(&lease' "$ROOT/src-tauri/src/core.rs" \
  || fail "core startup maintenance must pass its held lease"
grep -Fq 'crate::cache::clear(&lease' "$ROOT/src-tauri/src/core.rs" \
  || fail "core cache clear must pass its held lease"
ok "kernel view cache clears only through the held lease"

# Release R8 keeps: Room instantiates the generated WorkDatabase_Impl
# reflectively, and Rust reaches the shell classes by name through JNI, which
# R8 cannot see; both were stripped once and crashed release builds.
PROGUARD="$APP/proguard-rules.pro"
[[ -f "$PROGUARD" ]] || fail "missing $PROGUARD"
grep -Eq '^-keep class \* extends androidx\.room\.RoomDatabase \{ <init>\(\); \}[[:space:]]*$' \
  "$PROGUARD" \
  || fail "proguard-rules.pro must keep RoomDatabase subclass constructors"
grep -Eq '^-keep class com\.huaxia\.keel\.KeelCache \{ public static \*; \}[[:space:]]*$' \
  "$PROGUARD" \
  || fail "proguard-rules.pro must keep KeelCache.schedule for the JNI caller"
grep -Eq '^-keep class com\.huaxia\.keel\.KeelCacheWorker \{ \*; \}[[:space:]]*$' \
  "$PROGUARD" \
  || fail "proguard-rules.pro must keep KeelCacheWorker for WorkManager and JNI"
grep -Eq '^-keep class com\.huaxia\.keel\.KeelMedia \{ \*; \}[[:space:]]*$' \
  "$PROGUARD" \
  || fail "proguard-rules.pro must keep KeelMedia for the JNI caller"
grep -Eq '^-keep class com\.huaxia\.keel\.KeelClipboardImage \{ \*; \}[[:space:]]*$' \
  "$PROGUARD" \
  || fail "proguard-rules.pro must keep KeelClipboardImage for the JNI caller"
grep -Eq '^-keep class com\.huaxia\.keel\.KeelPlatform \{ \*; \}[[:space:]]*$' \
  "$PROGUARD" \
  || fail "proguard-rules.pro must keep KeelPlatform for the JNI bridge"
# Tauri's generated rules keep every native method in the app package; they
# only take effect because the release variant loads **/*.pro recursively.
# `generated/` is a `tauri android init` artifact and is ignored by the app's
# .gitignore, so a fresh checkout lacks it: check the rules only when present,
# and still require them for a full build (STATIC=0).
WRY_PRO="$APP/src/main/java/com/huaxia/keel/generated/proguard-wry.pro"
if [[ -f "$WRY_PRO" ]]; then
  grep -Eq '^-keep class com\.huaxia\.keel\.\* \{' "$WRY_PRO" \
    || fail "generated proguard-wry.pro no longer keeps com.huaxia.keel.* natives"
elif [[ "$STATIC" -eq 1 ]]; then
  ok "generated proguard-wry.pro absent in fresh checkout; keep-rule check skipped"
else
  fail "missing $WRY_PRO (generated/ is ignored; run 'npm run tauri android init' in client/android)"
fi
ok "release keeps Room-generated database and JNI target classes"

# 扫码（E3）：CameraX 采集 + ZXing 解码，覆盖无 GMS 机型。坐标与版本必须精确
# 固定；出现 mlkit / play-services / gms / journeyapps 依赖即违反用户口径。
# Kotlin 入口、bridge 类名与两个 JNI 回调必须同源，否则运行期 UnsatisfiedLinkError。
SCANNER_KOTLIN="$APP/src/main/java/com/huaxia/keel/KeelScanner.kt"
SCANNER_RUST="$ROOT/src-tauri/src/scanner.rs"
[[ -f "$SCANNER_KOTLIN" ]] || fail "missing $SCANNER_KOTLIN"
[[ -f "$SCANNER_RUST" ]] || fail "missing $SCANNER_RUST"
if ! python3 -I - "$GRADLE" "$PROGUARD" "$SCANNER_KOTLIN" "$SCANNER_RUST" "$BRIDGE_SOURCE" <<'PY'
import os
import re
import sys

gradle, proguard, kotlin, rust, bridge = (
    open(path, encoding="utf-8").read() for path in sys.argv[1:]
)


failures = []


def fail(message):
    print("FAIL: " + message, file=sys.stderr)
    failures.append(message)


PINNED = {
    "com.google.zxing:core": "3.5.4",
    "androidx.camera:camera-core": "1.7.0",
    "androidx.camera:camera-camera2": "1.7.0",
    "androidx.camera:camera-lifecycle": "1.7.0",
    "androidx.camera:camera-view": "1.7.0",
}
for coordinate, version in PINNED.items():
    pattern = (
        r'implementation\("'
        + re.escape(coordinate)
        + r":"
        + re.escape(version)
        + r'"\)'
    )
    if not re.search(pattern, gradle):
        fail(f"{coordinate} must be pinned to {version} in build.gradle.kts")


def without_comments(source):
    """Drops // and /* */ comments so prose about the ban cannot trip the scan.

    A // preceded by ':' belongs to a URL inside a string literal, not to a
    comment, so it is kept.
    """
    source = re.sub(r"/\*.*?\*/", "", source, flags=re.S)
    kept = []
    for line in source.splitlines():
        comment = re.search(r"(?<!:)//", line)
        if comment:
            line = line[: comment.start()]
        kept.append(line)
    return "\n".join(kept)

def skip_string(source, index):
    """Returns the index just past the string literal starting at `index`."""
    index += 1
    while index < len(source):
        if source[index] == "\\":
            index += 2
        elif source[index] == '"':
            return index + 1
        else:
            index += 1
    return index


def balanced_end(source, start, opening, closing):
    """Index just past the delimiter matching `source[start]`, skipping strings."""
    depth = 0
    index = start
    while index < len(source):
        char = source[index]
        if char == '"':
            index = skip_string(source, index)
            continue
        if char == opening:
            depth += 1
        elif char == closing:
            depth -= 1
            if depth == 0:
                return index + 1
        index += 1
    return -1


def strip_cfg_test_modules(source):
    """Drops `#[cfg(test)] mod ... { ... }` blocks from a Rust source."""
    pattern = re.compile(
        r"#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*"
        r"(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+\w+\s*\{"
    )
    kept = []
    position = 0
    for match in pattern.finditer(source):
        if match.start() < position:
            continue
        end = balanced_end(source, match.end() - 1, "{", "}")
        if end == -1:
            end = len(source)
        kept.append(source[position : match.start()])
        position = end
    kept.append(source[position:])
    return "".join(kept)


def rust_function_body(source, name):
    """Source of `fn name(...) { ... }`, found by balanced braces."""
    match = re.search(r"\bfn\s+" + re.escape(name) + r"\s*\(", source)
    if not match:
        return ""
    brace = source.find("{", match.end())
    if brace == -1:
        return ""
    end = balanced_end(source, brace, "{", "}")
    return source[match.start() : end] if end != -1 else ""


def kotlin_function_body(source, signature):
    """Source of a Kotlin function/val starting at `signature` up to its brace end."""
    start = source.find(signature)
    if start == -1:
        return ""
    brace = source.find("{", start + len(signature))
    if brace == -1:
        return ""
    end = balanced_end(source, brace, "{", "}")
    return source[start:end] if end != -1 else ""


kotlin = without_comments(kotlin)
rust = without_comments(rust)
rust_prod = strip_cfg_test_modules(rust)


# Layer 1 (always): only dependency declaration lines are judged, so comments
# that describe the ban stay legal while a real GMS coordinate is still caught.
DECLARATIONS = (
    "implementation(",
    "api(",
    "compileOnly(",
    "runtimeOnly(",
    "kapt(",
    "annotationProcessor(",
)
declarations = [
    line.strip()
    for line in without_comments(gradle).splitlines()
    if line.strip().startswith(DECLARATIONS)
]
for needle in ("mlkit", "play-services", "com.google.android.gms", "journeyapps"):
    for line in declarations:
        if needle in line:
            fail(
                "scanner dependencies must stay GMS-free; build.gradle.kts "
                f"declares {line}"
            )

if not re.search(r"^-keep class com\.google\.zxing\.\*\* \{ \*; \}\s*$", proguard, re.M):
    fail("proguard-rules.pro must keep com.google.zxing for release R8")
if not re.search(r"^-keep class com\.huaxia\.keel\.KeelScanner \{ \*; \}\s*$", proguard, re.M):
    fail("proguard-rules.pro must keep KeelScanner (JNI target and callback names)")

for entry in ("start(context: Context, token: Long): Boolean", "stop()",
              "setTorch(on: Boolean): Boolean"):
    if f"@JvmStatic\n    fun {entry}" not in kotlin:
        fail(f"KeelScanner.kt must expose @JvmStatic fun {entry}")
# JNI 回调带会话 token：Rust 两个入口都收 (…, jlong token)。Kotlin 若退回单参，
# JNI 按短名仍能解析，只会在错位寄存器里读到随机 token——不崩、不报错，只在设备上
# 表现为随机丢帧。声明与两个调用点必须同时带 token，且不得残留单参调用。
for entry in ("external fun nativeScanResult(texts: Array<String>, token: Long)",
              "external fun nativeScanError(kind: String, token: Long)"):
    if entry not in kotlin:
        fail(f"KeelScanner.kt must declare {entry}")
for call in ("nativeScanResult(texts.toTypedArray(), token)",
             'nativeScanError("no_frames", token)'):
    if call not in kotlin:
        fail(f"KeelScanner.kt must pass the session token at {call}")
def call_sites(source, name):
    """Lines that call `name(` outside its `external fun` declaration."""
    return [
        line.strip()
        for line in source.splitlines()
        if name + "(" in line and "external fun" not in line
    ]


for name, expected in (
    ("nativeScanResult", "nativeScanResult(texts.toTypedArray(), token)"),
    ("nativeScanError", 'nativeScanError("no_frames", token)'),
):
    sites = call_sites(kotlin, name)
    if sites != [expected]:
        fail(
            f"KeelScanner.kt must call {name} exactly once and with the session "
            f"token: {sites or 'no call site'}"
        )
if "private var sessionToken = 0L" not in kotlin:
    fail("KeelScanner.kt must initialise sessionToken to 0 (no session)")
if "sessionToken = token" not in kotlin:
    fail("KeelScanner.kt must save the token start received")
stop_body = kotlin_function_body(kotlin, "fun stop()")
if "sessionToken = 0L" not in stop_body:
    fail("KeelScanner.kt must clear sessionToken inside stop()")
start_body = kotlin_function_body(
    kotlin, "fun start(context: Context, token: Long): Boolean"
)
if "sessionToken = 0L" not in start_body:
    fail("KeelScanner.kt must clear sessionToken on start failure paths")
publish_body = kotlin_function_body(
    kotlin, "private fun publish(texts: List<String>, token: Long)"
)
if "token != sessionToken" not in publish_body:
    fail("KeelScanner.kt publish must reject a frame whose token is no longer current")
if "nativeScanResult(texts.toTypedArray(), token)" not in publish_body:
    fail("KeelScanner.kt publish must forward the session's own token")
if "clearSessionTokenIf(token)" not in kotlin:
    fail("KeelScanner.kt must clear the session token after reporting no_frames")

class_match = re.search(r'SCANNER_CLASS\s*:\s*&str\s*=\s*"([^"]+)"', bridge)
if not class_match:
    fail("bridge.rs must declare SCANNER_CLASS")
    sys.exit(1)
prefix = "Java_" + class_match.group(1).replace(".", "_")
for symbol in (prefix + "_nativeScanResult", prefix + "_nativeScanError"):
    if not re.search(r"\bfn\s+" + re.escape(symbol) + r"\s*\(", rust):
        fail(f"scanner.rs must export {symbol} (derived from SCANNER_CLASS)")
    if not re.search(r"\bfn\s+" + re.escape(symbol) + r"\s*\([^)]*token\s*:", rust):
        fail(f"scanner.rs {symbol} must take the session token (jlong)")
if "if token == 0" not in rust_function_body(rust_prod, "publish_frame_if_current"):
    fail("scanner.rs publish_frame_if_current must drop a zero token before the gate")
if "if epoch == 0" not in rust_function_body(rust_prod, "route_error"):
    fail("scanner.rs route_error must drop a zero token before queue or halt")
for symbol in (prefix + "_nativeScanResult", prefix + "_nativeScanError"):
    if "if token == 0" not in rust_function_body(rust_prod, symbol):
        fail(f"scanner.rs {symbol} must drop a zero token before anything else")
# GATE 是普通 Mutex，不可重入：任何在 GATE 临界区内调用的函数都不能再取 GATE。
# 事件投递因此只准用 emit_ungated；带门的 emit() 已删除，回归即 FAIL。测试模块
# 与注释都不计入（注释已剥、测试模块已剔除）。
if re.search(r"(?<![.\w])emit\(", rust_prod):
    fail("scanner.rs must not call a gate-taking emit(); use emit_ungated inside GATE sections")
if rust_prod.count("emit_ungated(") < 2:
    fail("scanner.rs must route both gated acts through emit_ungated")
if "emit_ungated(" not in rust_function_body(rust_prod, "run_error_job"):
    fail("scanner.rs run_error_job must use emit_ungated inside its GATE section")
# 事件词表（docs/tech/device-log-events.md）：八类事件名必须在壳层源码里各至少
# 有一个产生点。只认剥注释并剔除 #[cfg(test)] 模块后的 log_event(...)/log_line(...)
# 调用实参里的字符串字面量，且字面量必须以 "name "（行内字段紧随其后）开头：注释、
# 测试模块或普通字面量不能冒充产生点，`scan.stop` 也不会被 `scan.stop_retry` 顶替。
def rust_call_arguments(source, names):
    pattern = re.compile(
        r"\b(?:" + "|".join(re.escape(name) for name in names) + r")\s*\("
    )
    for match in pattern.finditer(source):
        open_paren = source.find("(", match.start())
        depth = 0
        index = open_paren
        while index < len(source):
            char = source[index]
            if char == '"':
                index = skip_string(source, index)
                continue
            if char == "(":
                depth += 1
            elif char == ")":
                depth -= 1
                if depth == 0:
                    yield source[open_paren + 1 : index]
                    break
            index += 1


def string_literals(text):
    return [match.group(1) for match in re.finditer(r'"((?:\\.|[^"\\])*)"', text, re.S)]


shell_sources = {}
for relative in ("scanner.rs", "core.rs", "platform/mod.rs", "platform/android/mod.rs"):
    path = os.path.join(os.path.dirname(sys.argv[4]), relative)
    try:
        with open(path, encoding="utf-8") as handle:
            shell_sources[relative] = strip_cfg_test_modules(without_comments(handle.read()))
    except OSError as error:
        fail(f"missing shell source for the event audit: {relative} ({error})")
event_literals = []
for source in shell_sources.values():
    for arguments in rust_call_arguments(source, ("log_event", "log_line")):
        event_literals.extend(string_literals(arguments))
EVENTS = (
    "scan.start",
    "scan.stop",
    "scan.no_frames",
    "scan.error",
    "scan.stop_retry",
    "app.lifecycle",
    "vault.lock",
    "permission.change",
)
for event in EVENTS:
    prefix = event + " "
    if not any(literal.startswith(prefix) for literal in event_literals):
        fail(
            f"event vocabulary: no log_event/log_line producer for '{event}' "
            "in the shell sources"
        )
if failures:
    sys.exit(1)
print("OK: scanner pinned (ZXing 3.5.4, CameraX 1.7.0) and JNI symbols match")
PY
then
  fail "scanner checks failed"
fi
ok "scanner dependencies pinned and JNI wired"

# Layer 1 (GMS guard): build.gradle.kts may add only the pinned
# firebase-messaging declaration; direct ML Kit / Play Services / GMS /
# journeyapps / other Firebase remains forbidden. The helper also runs a
# pure-text mutation self-check so fixture regressions fail closed.
GMS_GUARD="$ROOT/scripts/gms_guard.py"
if [[ ! -f "$GMS_GUARD" ]]; then
  fail "missing $GMS_GUARD"
fi
if [[ -f "$GMS_GUARD" ]]; then
  if python3 -I "$GMS_GUARD" declarations "$GRADLE"; then
    ok "GMS guard Layer 1: only pinned firebase-messaging direct declaration"
  else
    fail "GMS guard Layer 1: dependency declaration allowlist failed"
  fi
  if python3 -I "$GMS_GUARD" self-check; then
    ok "GMS guard mutation self-check (declarations + resolved graph fixtures)"
  else
    fail "GMS guard mutation self-check failed (a required FAIL fixture passed)"
  fi
  if python3 -I "$GMS_GUARD" push-runtime "$ROOT"; then
    ok "Android push runtime static assertions (KeelPush service, push-wake, token handling)"
  else
    fail "Android push runtime static assertions failed"
  fi
  if python3 -I "$GMS_GUARD" push-self-check; then
    ok "Android push runtime static mutation self-check"
  else
    fail "Android push runtime static mutation self-check failed"
  fi
fi

# Layer 2 (default on): the authoritative Firebase/GMS allowlist audit. Layer 1
# only reads declarations; this resolves the real releaseRuntimeClasspath and
# enforces the exact Firebase/GMS allowlist (firebase-messaging required; any
# extra GMS/Firebase/mlkit/journeyapps fails) — the transitive graph ships.
if [[ "$GRADLE_AUDIT" -eq 1 ]]; then
  if [[ "$GRADLE_AUDIT_FORCED" -eq 1 && "${KEEL_GRADLE_AUDIT:-1}" == "0" ]]; then
    printf '[gate] gradle audit: forced on (release)\n'
  else
    printf '[gate] gradle audit: on (config=all release runtime classpaths)\n'
  fi
  # Release configurations are named per ABI (armReleaseRuntimeClasspath,
  # x86ReleaseRuntimeClasspath, …), so they are discovered from the output
  # instead of being named here. A run without any such section fails closed:
  # nothing was verified.
  AUDIT_LOG="$(mktemp "${TMPDIR:-/tmp}/keel-gradle-audit.XXXXXX")" || AUDIT_LOG=""
  if [[ -z "$AUDIT_LOG" || ! -f "$AUDIT_LOG" ]]; then
    fail "could not create the audit log for :app:dependencies"
  elif ! (cd "$APP/.." && ./gradlew :app:dependencies) >"$AUDIT_LOG" 2>&1; then
    printf 'audit log kept at %s\n' "$AUDIT_LOG" >&2
    cat "$AUDIT_LOG" >&2
    fail "Gradle dependency audit command failed (:app:dependencies); log kept at $AUDIT_LOG"
  elif [[ ! -s "$AUDIT_LOG" ]]; then
    fail "Gradle dependency audit produced no output; log kept at $AUDIT_LOG"
  else
    RELEASE_CONFIGS="$(grep -Eo '^[A-Za-z0-9_-]+ReleaseRuntimeClasspath|^releaseRuntimeClasspath' \
      "$AUDIT_LOG" | sort -u || true)"
    if [[ -z "$RELEASE_CONFIGS" ]]; then
      printf 'audit log kept at %s\n' "$AUDIT_LOG" >&2
      fail "no release configuration found in :app:dependencies output"
    else
      printf '[gate] gradle audit: release configurations: %s\n' \
        "${RELEASE_CONFIGS//$'\n'/ }"
      if python3 -I "$GMS_GUARD" graph "$AUDIT_LOG"; then
        rm -f "$AUDIT_LOG"
        ok "Gradle dependency audit: exact Firebase/GMS/supporting allowlist (firebase-messaging 26.0.3)"
      else
        printf 'audit log kept at %s\n' "$AUDIT_LOG" >&2
        fail "resolved dependencies violate the Firebase/GMS allowlist; log kept at $AUDIT_LOG"
      fi
    fi
  fi
else
  if [[ "${KEEL_GRADLE_AUDIT:-1}" == "0" && "$GRADLE_AUDIT_FORCED" -eq 0 ]]; then
    printf '[gate] gradle audit: off (KEEL_GRADLE_AUDIT=0, local only)\n'
  else
    # Deliberately not "off": the audit did not run at all, so a static-only
    # result must never be read as a verified dependency graph.
    printf '[gate] gradle audit: NOT VERIFIED (static mode, no JDK)\n'
  fi
fi

if [[ "$STATIC" -eq 0 ]]; then
  RELEASE_APK="$(python3 -I - "$APP/build/outputs/apk/universal/release" <<'PY'
import os
import sys

if os.path.isdir(sys.argv[1]):
    names = sorted(os.listdir(sys.argv[1]))
    apks = [
        n
        for n in names
        if n.startswith("app-universal-release") and n.endswith(".apk")
    ]
    signed = os.path.join(sys.argv[1], "app-universal-release.apk")
    if "app-universal-release.apk" in apks:
        print(signed)
    elif apks:
        print(os.path.join(sys.argv[1], apks[0]))
PY
)"
  DEXDUMP_BIN="$(ls "${ANDROID_HOME:-$HOME/Library/Android/sdk}"/build-tools/*/dexdump 2>/dev/null | tail -1 || true)"
  if [[ -z "$RELEASE_APK" ]]; then
    skip "release APK absent; dex keep checks skipped"
  elif [[ -z "$DEXDUMP_BIN" ]]; then
    skip "dexdump unavailable; dex keep checks skipped"
  elif [[ -z "$(command -v unzip 2>/dev/null)" ]]; then
    fail "unzip is required for release dex keep checks"
    skip "release dex keep checks"
  else
    DEX_TMP="$(mktemp -d)"
    unzip -o -q "$RELEASE_APK" 'classes*.dex' -d "$DEX_TMP" \
      || fail "could not extract classes*.dex from the release APK"
    dex_has_method() {
      local descriptor="$1" method="$2" signature="${3:-}" dex
      for dex in "$DEX_TMP"/classes*.dex; do
        "$DEXDUMP_BIN" -d "$dex" > "$DEX_TMP/dump.txt" 2>/dev/null || true
        if awk -v cls="$descriptor" -v meth="$method" -v sig="$signature" '
          index($0, "Class descriptor  : \x27" cls "\x27") { inclass = 1; next }
          /^  Class descriptor/ { inclass = 0 }
          inclass && index($0, "name          : \x27" meth "\x27") {
            if (sig == "") found = 1; else pending = 1
            next
          }
          inclass && /type          : / {
            if (pending) {
              if (index($0, "\x27" sig "\x27")) found = 1
              pending = 0
            }
            next
          }
          inclass && /name          : / { pending = 0 }
          END { exit !found }
        ' "$DEX_TMP/dump.txt"; then
          return 0
        fi
      done
      return 1
    }
    dex_has_method 'Landroidx/work/impl/WorkDatabase_Impl;' '<init>' '()V' \
      || fail "release dex is missing the no-arg WorkDatabase_Impl.<init>; R8 stripped it"
    dex_has_method 'Lcom/huaxia/keel/KeelCache;' 'schedule' \
      || fail "release dex is missing KeelCache.schedule; R8 stripped it"
    dex_has_method 'Lcom/huaxia/keel/KeelCacheWorker;' 'nativeRunKernelCleanup' \
      || fail "release dex is missing KeelCacheWorker.nativeRunKernelCleanup; R8 stripped it"
    dex_has_method 'Lcom/huaxia/keel/KeelMedia;' 'mediaPickImage' \
      || fail "release dex is missing KeelMedia.mediaPickImage; R8 stripped it"
    dex_has_method 'Lcom/huaxia/keel/KeelMedia;' 'mediaRecordStart' \
      || fail "release dex is missing KeelMedia.mediaRecordStart; R8 stripped it"
    dex_has_method 'Lcom/huaxia/keel/KeelPlatform;' 'nativeComplete' \
      || fail "release dex is missing KeelPlatform.nativeComplete; R8 stripped it"
    dex_has_method 'Lcom/huaxia/keel/Rust;' 'ipc' \
      || fail "release dex is missing Rust.ipc; the generated wry keep rules are not applied"
    rm -rf "$DEX_TMP"
    ok "release dex keeps WorkDatabase_Impl.<init>, KeelCache.schedule, KeelCacheWorker native, KeelMedia and Rust/KeelPlatform JNI entries"
  fi
fi

if [[ "$STATIC" -eq 1 ]]; then
  skip "APK checks not run (--static): ELF p_align, zipalign"
  finish
fi

if [[ -n "$APK_ARG" ]]; then
  APK="$APK_ARG"
else
  APK="$(python3 -I - "$APP/build/outputs/apk" <<'PY'
import os
import sys

newest = None
for dirpath, _, filenames in os.walk(sys.argv[1]):
    for name in filenames:
        if name.endswith(".apk"):
            path = os.path.join(dirpath, name)
            mtime = os.path.getmtime(path)
            if newest is None or mtime > newest[0]:
                newest = (mtime, path)
print(newest[1] if newest else "")
PY
)"
fi
if [[ -z "${APK:-}" || ! -f "$APK" ]]; then
  fail "APK not found; build first: npm run tauri -- android build --debug"
  skip "ELF p_align and zipalign checks need an APK"
  finish
fi
ok "APK: $APK"

NDK="${ANDROID_NDK_HOME:-${NDK_HOME:-unknown}}"
echo "NDK: $NDK"

if ! python3 -I - "$APK" <<'PY'
import struct
import sys
import zipfile

REQUIRED = 0x4000
failures = []

with zipfile.ZipFile(sys.argv[1]) as apk:
    libs = sorted(n for n in apk.namelist() if n.endswith(".so"))
    if not libs:
        print("FAIL: no .so in APK")
        sys.exit(1)
    for name in libs:
        data = apk.read(name)
        if data[:4] != b"\x7fELF":
            failures.append(f"{name}: not ELF")
            continue
        elf_class, elf_data = data[4], data[5]
        endian = "<" if elf_data == 1 else ">"
        if elf_class == 2:
            phoff = struct.unpack_from(endian + "Q", data, 0x20)[0]
            phentsize = struct.unpack_from(endian + "H", data, 0x36)[0]
            phnum = struct.unpack_from(endian + "H", data, 0x38)[0]
            ptype_fmt, palign_fmt, palign_off = endian + "I", endian + "Q", 0x30
        elif elf_class == 1:
            phoff = struct.unpack_from(endian + "I", data, 0x1C)[0]
            phentsize = struct.unpack_from(endian + "H", data, 0x2A)[0]
            phnum = struct.unpack_from(endian + "H", data, 0x2C)[0]
            ptype_fmt, palign_fmt, palign_off = endian + "I", endian + "I", 0x1C
        else:
            failures.append(f"{name}: unknown ELF class {elf_class}")
            continue
        aligns = []
        for i in range(phnum):
            off = phoff + i * phentsize
            if struct.unpack_from(ptype_fmt, data, off)[0] == 1:  # PT_LOAD
                aligns.append(struct.unpack_from(palign_fmt, data, off + palign_off)[0])
        if not aligns:
            failures.append(f"{name}: no PT_LOAD segment")
            continue
        minimum = min(aligns)
        verdict = "OK" if minimum >= REQUIRED else "FAIL"
        print(f"{verdict}: {name}: PT_LOAD min p_align=0x{minimum:x}")
        if minimum < REQUIRED:
            failures.append(f"{name}: p_align 0x{minimum:x} < 0x{REQUIRED:x}")

if failures:
    print("ELF alignment check failed:", *failures, sep="\n  ")
    sys.exit(1)
PY
then
  fail "ELF alignment checks failed"
fi
ok "all .so PT_LOAD p_align >= 0x4000"

SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}"
if [[ -z "$SDK" || ! -d "$SDK/build-tools" ]]; then
  fail "ANDROID_SDK_ROOT/ANDROID_HOME not set or has no build-tools"
  skip "zipalign check needs Android build-tools"
  finish
fi

ZIPALIGN="$(python3 -I - "$SDK/build-tools" <<'PY'
import os
import sys


def version_key(name):
    return tuple(int(part) if part.isdigit() else -1
                 for part in name.replace("-", ".").split("."))


candidates = []
for name in os.listdir(sys.argv[1]):
    path = os.path.join(sys.argv[1], name, "zipalign")
    if os.path.isfile(path) and os.access(path, os.X_OK):
        candidates.append((version_key(name), path))
print(max(candidates)[1] if candidates else "")
PY
)"
[[ -n "$ZIPALIGN" && -x "$ZIPALIGN" ]] || fail "zipalign not found under $SDK/build-tools"
"$ZIPALIGN" -c -P 16 -v 4 "$APK" >/dev/null || fail "zipalign -c -P 16 failed ($ZIPALIGN)"
ok "zipalign -c -P 16 passed ($ZIPALIGN)"

finish
