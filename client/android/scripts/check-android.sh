#!/usr/bin/env bash
# Keel Android 构建守卫。
# 用法: bash scripts/check-android.sh [--static] [apk路径]
#   --static  只跑不依赖 APK 的静态检查（CI 用），跳过 ELF 对齐与 zipalign。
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
APK_ARG=""
for arg in "$@"; do
  case "$arg" in
    --static) STATIC=1 ;;
    -h|--help) sed -n '2,7p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) APK_ARG="$arg" ;;
  esac
done

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
ok() { printf 'OK: %s\n' "$*"; }

[[ -f "$GRADLE" ]] || fail "missing $GRADLE"
[[ -f "$MANIFEST" ]] || fail "missing $MANIFEST"

grep -Eq 'targetSdk[[:space:]]*=[[:space:]]*36([^0-9]|$)' "$GRADLE" \
  || fail "targetSdk must be 36 in build.gradle.kts"
ok "targetSdk = 36"

grep -Eq 'minSdk[[:space:]]*=[[:space:]]*26([^0-9]|$)' "$GRADLE" \
  || fail "minSdk must be 26 in build.gradle.kts"
grep -Eq '"minSdkVersion"[[:space:]]*:[[:space:]]*26([^0-9]|$)' "$ROOT/src-tauri/tauri.conf.json" \
  || fail "bundle.android.minSdkVersion must be 26 in tauri.conf.json"
ok "minSdk = 26"

# 只在主 build.gradle.kts 校验 cleartext；其他 gradle 文件出现同名占位符则视为绕过。
OTHER_CLEARTEXT="$(grep -Rl --include='*.gradle' --include='*.gradle.kts' --include='*.kts' \
  'usesCleartextTraffic' "$APP" 2>/dev/null | grep -vFx "$GRADLE" || true)"
[[ -z "$OTHER_CLEARTEXT" ]] \
  || fail "usesCleartextTraffic also set outside build.gradle.kts: $OTHER_CLEARTEXT"

python3 -I - "$GRADLE" "$MANIFEST" <<'PY'
import re
import sys

gradle = open(sys.argv[1], encoding="utf-8").read()
manifest = open(sys.argv[2], encoding="utf-8").read()

if "android:usesCleartextTraffic" not in manifest:
    print("FAIL: manifest does not use the usesCleartextTraffic placeholder", file=sys.stderr)
    sys.exit(1)

assign = re.compile(r'manifestPlaceholders\["usesCleartextTraffic"\]\s*=\s*"(true|false)"')

lines = gradle.splitlines()
hits = []
for idx, line in enumerate(lines):
    text = line.strip()
    if "usesCleartextTraffic" not in text or text.startswith("//"):
        continue
    if not assign.fullmatch(text):
        print(f"FAIL: unexpected usesCleartextTraffic assignment: {text}", file=sys.stderr)
        sys.exit(1)
    hits.append((idx, assign.fullmatch(text).group(1)))

if len(hits) != 2:
    print("FAIL: expected exactly two usesCleartextTraffic assignments (defaultConfig false, debug true)", file=sys.stderr)
    sys.exit(1)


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
        print(f'FAIL: usesCleartextTraffic = "{value}" must be in {expected}, found in {block or "unknown"}', file=sys.stderr)
        sys.exit(1)

print("OK: release cleartext disabled (debug only override)")
PY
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

MAIN_ACTIVITY="$APP/src/main/java/com/keel/app/MainActivity.kt"
PLATFORM_SOURCE="$APP/src/main/java/com/keel/app/KeelPlatform.kt"
python3 -I - "$MAIN_ACTIVITY" "$PLATFORM_SOURCE" "$MANIFEST" <<'PY'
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


def fail(message):
    print(f"FAIL: {message}", file=sys.stderr)
    sys.exit(1)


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

print("OK: boot back guard wired (dispatcher callback, configChanges)")
PY
ok "boot back guard wired"

python3 -I - "$APP/src" <<'PY'
import glob
import os
import sys
import xml.etree.ElementTree as ET

# FileProvider 允许暴露的目录白名单。新增分享/拍照目录时必须同时改这里。
ALLOWED = {("external-files-path", "Pictures/")}


def local(tag):
    # 带命名空间时 ElementTree 给出 {ns}tag；FileProvider 按局部名匹配，这里保持一致。
    return tag.rsplit("}", 1)[-1]


def fail(*lines):
    print(*lines, sep="\n", file=sys.stderr)
    sys.exit(1)


def resources(base):
    if not os.path.isdir(base):
        fail(f"FAIL: {base} not found")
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
print(f"OK: FileProvider paths match allowlist ({found} resource)")
PY
ok "FileProvider paths restricted to allowlist"

if [[ "$STATIC" -eq 1 ]]; then
  ok "static checks complete; APK checks skipped (ELF p_align, zipalign) — build, then run without --static"
  exit 0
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
[[ -n "${APK:-}" && -f "$APK" ]] || fail "APK not found; build first: npm run tauri -- android build --debug"
ok "APK: $APK"

NDK="${ANDROID_NDK_HOME:-${NDK_HOME:-unknown}}"
echo "NDK: $NDK"

python3 -I - "$APK" <<'PY'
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
ok "all .so PT_LOAD p_align >= 0x4000"

SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}"
[[ -n "$SDK" ]] || fail "ANDROID_SDK_ROOT/ANDROID_HOME not set"
[[ -d "$SDK/build-tools" ]] || fail "no build-tools directory under $SDK"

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
