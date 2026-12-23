#!/usr/bin/env python3
"""Firebase/GMS dependency guard for the Android shell.

Layer 1 (text): build.gradle.kts dependency declarations may add only the
single pinned firebase-messaging coordinate; direct ML Kit / Play Services /
GMS / journeyapps / other Firebase declarations stay forbidden.
Layer 2 (resolved graph): parse `:app:dependencies` release runtime classpaths
and enforce the exact Firebase/GMS allowlists plus the exact supporting
transitive allowlist (datatransport group + kotlinx-coroutines-play-services;
forbid mlkit/journeyapps).
Both layers include pure-text mutation self-checks: a mutation that must fail
but passes makes the self-check fail.
"""

from __future__ import annotations

import re
import sys

FIREBASE_MESSAGING = "com.google.firebase:firebase-messaging"
FIREBASE_MESSAGING_VERSION = "26.0.3"

# Exact resolved transitive closure of firebase-messaging:26.0.3 after removing
# firebase-measurement-connector (no analytics/measurement artifacts).
ALLOWED_FIREBASE = {
    "com.google.firebase:firebase-annotations": "18.0.0",
    "com.google.firebase:firebase-common": "23.0.0",
    "com.google.firebase:firebase-components": "20.0.0",
    "com.google.firebase:firebase-datatransport": "21.0.0",
    "com.google.firebase:firebase-encoders": "18.0.0",
    "com.google.firebase:firebase-encoders-json": "19.0.0",
    "com.google.firebase:firebase-encoders-proto": "17.0.0",
    "com.google.firebase:firebase-iid-interop": "17.1.0",
    "com.google.firebase:firebase-installations": "20.0.0",
    "com.google.firebase:firebase-installations-interop": "18.0.0",
    "com.google.firebase:firebase-messaging": FIREBASE_MESSAGING_VERSION,
}

# Approved GMS transitive allowlist for FCM (exact coordinates and versions).
ALLOWED_GMS = {
    "com.google.android.gms:play-services-base": "18.9.0",
    "com.google.android.gms:play-services-basement": "18.10.0",
    "com.google.android.gms:play-services-cloud-messaging": "17.4.0",
    "com.google.android.gms:play-services-stats": "17.0.2",
    "com.google.android.gms:play-services-tasks": "18.4.1",
}

# Supporting transitives pulled by FCM / firebase-common that are not under
# the Firebase/GMS groups. Every coordinate in the datatransport group and the
# one approved kotlinx coroutines artifact are exact-pinned; any extra
# datatransport coordinate or wrong version fails.
ALLOWED_SUPPORT = {
    "com.google.android.datatransport:transport-api": "5.0.0",
    "com.google.android.datatransport:transport-backend-cct": "5.0.0",
    "com.google.android.datatransport:transport-runtime": "5.0.0",
    "org.jetbrains.kotlinx:kotlinx-coroutines-play-services": "1.10.2",
}
SUPPORT_GROUPS = ("com.google.android.datatransport",)

PINNED = {
    "com.google.zxing:core": "3.5.4",
    "androidx.camera:camera-core": "1.7.0",
    "androidx.camera:camera-camera2": "1.7.0",
    "androidx.camera:camera-lifecycle": "1.7.0",
    "androidx.camera:camera-view": "1.7.0",
}

DECLARATION_PREFIXES = (
    "implementation(",
    "api(",
    "compileOnly(",
    "runtimeOnly(",
    "kapt(",
    "annotationProcessor(",
)

FORBIDDEN_DIRECT = ("mlkit", "play-services", "com.google.android.gms", "journeyapps")
FIREBASE_IMPLEMENTATION_RE = re.compile(
    r'^implementation\("com\.google\.firebase:firebase-messaging:26\.0\.3"\)\s*\{?$'
)
EXCLUSION_RE = re.compile(
    r'exclude\(\s*group\s*=\s*"com\.google\.firebase"\s*,\s*'
    r'module\s*=\s*"firebase-measurement-connector"\s*\)'
)


def strip_comments(source: str) -> str:
    source = re.sub(r"/\*.*?\*/", "", source, flags=re.S)
    kept = []
    for line in source.splitlines():
        comment = re.search(r"(?<!:)//", line)
        if comment:
            line = line[: comment.start()]
        kept.append(line)
    return "\n".join(kept)


def check_declarations(gradle_text: str) -> list[str]:
    failures: list[str] = []
    cleaned = strip_comments(gradle_text)
    declarations = [
        line.strip()
        for line in cleaned.splitlines()
        if line.strip().startswith(DECLARATION_PREFIXES)
    ]
    for coordinate, version in PINNED.items():
        pattern = (
            r'implementation\("'
            + re.escape(coordinate)
            + r":"
            + re.escape(version)
            + r'"\)'
        )
        if not re.search(pattern, cleaned):
            failures.append(
                f"{coordinate} must be pinned to {version} in build.gradle.kts"
            )

    for needle in FORBIDDEN_DIRECT:
        for line in declarations:
            if needle in line:
                failures.append(
                    "scanner/push dependencies must not declare direct "
                    f"{needle}: {line}"
                )
        if needle in cleaned.lower():
            # Catch multiline declarations or string literals outside a single
            # declaration line as well (comments were stripped above).
            for line in cleaned.splitlines():
                if needle in line.lower():
                    message = (
                        "build.gradle.kts references a forbidden dependency "
                        f"({needle}): {line.strip()}"
                    )
                    if message not in failures:
                        failures.append(message)

    firebase_coords = re.findall(
        r"com\.google\.firebase:[A-Za-z0-9_.-]+:[A-Za-z0-9_.+\-]+", cleaned
    )
    for coordinate in firebase_coords:
        if coordinate != FIREBASE_MESSAGING + ":" + FIREBASE_MESSAGING_VERSION:
            failures.append(
                "build.gradle.kts declares a Firebase dependency outside the allowlist: "
                + coordinate
            )

    firebase_lines = [line for line in declarations if "firebase" in line.lower()]
    allowed_firebase = [line for line in firebase_lines if FIREBASE_IMPLEMENTATION_RE.match(line)]
    if not allowed_firebase:
        failures.append(
            'build.gradle.kts must declare implementation("'
            + FIREBASE_MESSAGING
            + ":"
            + FIREBASE_MESSAGING_VERSION
            + '")'
        )
    if len(allowed_firebase) != 1:
        failures.append(
            f"firebase-messaging:26.0.3 must be declared exactly once (found {len(allowed_firebase)})"
        )
    for line in firebase_lines:
        if not FIREBASE_IMPLEMENTATION_RE.match(line):
            failures.append(
                f"build.gradle.kts declares a Firebase dependency outside the allowlist: {line}"
            )
    if not EXCLUSION_RE.search(cleaned):
        failures.append(
            "firebase-messaging:26.0.3 must exclude firebase-measurement-connector"
        )
    return failures


SAMPLE_RELEASE_SECTIONS = {
    "universalReleaseRuntimeClasspath": [
        "+--- com.google.firebase:firebase-messaging:26.0.3",
        "|    +--- com.google.firebase:firebase-common:23.0.0",
        "|    |    +--- com.google.firebase:firebase-annotations:18.0.0",
        "|    |    +--- com.google.firebase:firebase-components:20.0.0",
        "|    |    +--- com.google.android.gms:play-services-basement:18.9.0 -> 18.10.0",
        "|    |    \\--- com.google.android.gms:play-services-tasks:18.4.0 -> 18.4.1",
        "|    +--- com.google.firebase:firebase-datatransport:21.0.0",
        "|    +--- com.google.firebase:firebase-encoders:18.0.0",
        "|    +--- com.google.firebase:firebase-encoders-json:19.0.0",
        "|    +--- com.google.firebase:firebase-encoders-proto:17.0.0",
        "|    +--- com.google.firebase:firebase-iid-interop:17.1.0",
        "|    +--- com.google.firebase:firebase-installations:20.0.0",
        "|    \\--- com.google.firebase:firebase-installations-interop:18.0.0",
        "+--- com.google.android.gms:play-services-base:18.9.0",
        "+--- com.google.android.gms:play-services-cloud-messaging:17.4.0",
        "+--- com.google.android.gms:play-services-stats:17.0.2",
        "+--- com.google.android.datatransport:transport-api:5.0.0",
        "+--- com.google.android.datatransport:transport-backend-cct:5.0.0",
        "+--- com.google.android.datatransport:transport-runtime:5.0.0",
        "\\--- org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.10.2",
    ]
}

COORD_RE = re.compile(
    r"([A-Za-z0-9_.-]+):([A-Za-z0-9_.-]+):([A-Za-z0-9_.+\-]+)"
    r"(?:\s+->\s+([A-Za-z0-9_.+\-]+))?"
)


def parse_release_sections(log_text: str) -> list[tuple[str, list[str]]]:
    lines = log_text.splitlines()
    sections: list[tuple[str, list[str]]] = []
    index = 0
    header_re = re.compile(
        r"^([A-Za-z0-9_-]*(?:[Rr]eleaseRuntimeClasspath)(?:[A-Za-z0-9_-]*))\s+-\s+"
    )
    while index < len(lines):
        match = header_re.match(lines[index])
        if not match:
            index += 1
            continue
        name = match.group(1)
        index += 1
        body: list[str] = []
        while index < len(lines):
            line = lines[index]
            if re.match(r"^[A-Za-z0-9_-]+(?:\s+-\s+|$)", line):
                break
            body.append(line)
            index += 1
        sections.append((name, body))
    return sections


def check_resolved_graph(log_text: str) -> list[str]:
    failures: set[str] = set()
    sections = parse_release_sections(log_text)
    sections = [
        (name, body)
        for name, body in sections
        if any(COORD_RE.search(line) for line in body)
    ]
    if not sections:
        return ["no release runtime classpath with dependencies found in :app:dependencies output"]

    for name, body in sections:
        seen: dict[str, str] = {}
        for line in body:
            for match in COORD_RE.finditer(line):
                group, artifact, version, arrow = match.groups()
                coordinate = f"{group}:{artifact}"
                selected = arrow or version
                is_firebase = group == "com.google.firebase"
                is_gms = group == "com.google.android.gms"
                is_support_group = group in SUPPORT_GROUPS
                is_coroutines_play = coordinate in ALLOWED_SUPPORT or artifact == "kotlinx-coroutines-play-services"
                is_supporting = is_support_group or is_coroutines_play
                is_forbidden = (
                    "mlkit" in coordinate.lower() or "journeyapps" in coordinate.lower()
                )
                if not (is_firebase or is_gms or is_supporting or is_forbidden):
                    continue
                seen[coordinate] = selected
                if is_forbidden:
                    failures.add(
                        f"{name}: forbidden dependency {coordinate}:{selected}"
                    )
                elif is_supporting:
                    if coordinate not in ALLOWED_SUPPORT:
                        failures.add(
                            f"{name}: supporting coordinate outside allowlist: {coordinate}:{selected}"
                        )
                    elif ALLOWED_SUPPORT[coordinate] != selected:
                        failures.add(
                            f"{name}: supporting version mismatch for {coordinate}: "
                            f"got {selected}, allowed {ALLOWED_SUPPORT[coordinate]}"
                        )
                elif is_firebase:
                    if coordinate not in ALLOWED_FIREBASE:
                        failures.add(
                            f"{name}: Firebase coordinate outside allowlist: {coordinate}:{selected}"
                        )
                    elif ALLOWED_FIREBASE[coordinate] != selected:
                        failures.add(
                            f"{name}: Firebase version mismatch for {coordinate}: "
                            f"got {selected}, allowed {ALLOWED_FIREBASE[coordinate]}"
                        )
                elif is_gms:
                    if coordinate not in ALLOWED_GMS:
                        failures.add(
                            f"{name}: GMS coordinate outside allowlist: {coordinate}:{selected}"
                        )
                    elif ALLOWED_GMS[coordinate] != selected:
                        failures.add(
                            f"{name}: GMS version mismatch for {coordinate}: "
                            f"got {selected}, allowed {ALLOWED_GMS[coordinate]}"
                        )
        if seen.get(FIREBASE_MESSAGING) != FIREBASE_MESSAGING_VERSION:
            failures.add(
                f"{name}: missing required {FIREBASE_MESSAGING}:{FIREBASE_MESSAGING_VERSION}"
            )
        for coordinate, version in ALLOWED_SUPPORT.items():
            if coordinate not in seen:
                failures.add(
                    f"{name}: missing required supporting {coordinate}:{version}"
                )
    return sorted(failures)


def render_sample_log(sections: dict[str, list[str]]) -> str:
    lines = []
    for name, body in sections.items():
        lines.append(f"{name} - Runtime classpath of '/{name}'.")
        lines.extend(body)
        lines.append("")
    return "\n".join(lines) + "\n"


def mutation_self_check() -> list[str]:
    failures: list[str] = []
    base_gradle = """
plugins { id("com.android.application") }
// comment mentions com.google.android.gms and mlkit but must stay legal
dependencies {
    implementation("com.google.firebase:firebase-messaging:26.0.3") {
        exclude(group = "com.google.firebase", module = "firebase-measurement-connector")
    }
    implementation("com.google.zxing:core:3.5.4")
    implementation("androidx.camera:camera-core:1.7.0")
    implementation("androidx.camera:camera-camera2:1.7.0")
    implementation("androidx.camera:camera-lifecycle:1.7.0")
    implementation("androidx.camera:camera-view:1.7.0")
}
"""
    base_failures = check_declarations(base_gradle)
    if base_failures:
        failures.append(f"declarations base fixture unexpectedly failed: {base_failures}")
    declaration_mutations = {
        "non-allowlisted GMS": '    implementation("com.google.android.gms:play-services-location:21.0.3")\n',
        "wrong firebase version": base_gradle.replace(
            'com.google.firebase:firebase-messaging:26.0.3',
            'com.google.firebase:firebase-messaging:26.0.2',
        ).replace(
            'exclude(group = "com.google.firebase", module = "firebase-measurement-connector")',
            'exclude(group = "com.google.firebase", module = "firebase-measurement-connector")',
        ),
        "mlkit": '    implementation("com.google.mlkit:barcode-scanning:17.3.0")\n',
        "extra firebase": '    implementation("com.google.firebase:firebase-analytics:22.0.5")\n',
        "journeyapps": '    implementation("com.journeyapps:zxing-android-embedded:4.3.0")\n',
        "wrong zxing version": base_gradle.replace(
            'com.google.zxing:core:3.5.4', 'com.google.zxing:core:3.5.3'
        ),
        "multiline GMS": base_gradle.replace(
            '    implementation("com.google.zxing:core:3.5.4")',
            '    implementation(\n        "com.google.android.gms:play-services-location:21.0.3"\n    )\n'
            '    implementation("com.google.zxing:core:3.5.4")',
        ),
        "missing firebase-messaging": base_gradle.replace(
            '    implementation("com.google.firebase:firebase-messaging:26.0.3") {\n'
            '        exclude(group = "com.google.firebase", module = "firebase-measurement-connector")\n'
            '    }\n',
            '',
        ),
    }
    for label, mutated in declaration_mutations.items():
        if label in ("non-allowlisted GMS", "mlkit", "extra firebase", "journeyapps"):
            mutated = base_gradle.replace(
                '    implementation("com.google.zxing:core:3.5.4")',
                mutated + '    implementation("com.google.zxing:core:3.5.4")',
            )
        if not check_declarations(mutated):
            failures.append(f"declarations mutation '{label}' unexpectedly passed")

    base_log = render_sample_log(SAMPLE_RELEASE_SECTIONS)
    graph_failures = check_resolved_graph(base_log)
    if graph_failures:
        failures.append(f"graph base fixture unexpectedly failed: {graph_failures}")
    body = SAMPLE_RELEASE_SECTIONS["universalReleaseRuntimeClasspath"]
    graph_mutations = {
        "non-allowlisted GMS": body + ["+--- com.google.android.gms:play-services-location:21.0.3"],
        "wrong GMS version": [
            line.replace("play-services-base:18.9.0", "play-services-base:18.8.0")
            for line in body
        ],
        "mlkit": body + ["+--- com.google.mlkit:barcode-scanning:17.3.0"],
        "journeyapps": body + ["+--- com.journeyapps:zxing-android-embedded:4.3.0"],
        "extra firebase": body + ["+--- com.google.firebase:firebase-analytics:22.0.5"],
        "measurement connector": body
        + ["+--- com.google.firebase:firebase-measurement-connector:19.0.0"],
        "wrong transport version": [
            line.replace(
                "com.google.android.datatransport:transport-runtime:5.0.0",
                "com.google.android.datatransport:transport-runtime:5.0.1",
            )
            for line in body
        ],
        "wrong coroutines-play-services version": [
            line.replace(
                "kotlinx-coroutines-play-services:1.10.2",
                "kotlinx-coroutines-play-services:1.10.1",
            )
            for line in body
        ],
        "extra supporting coordinate": body
        + ["+--- com.google.android.datatransport:transport-backend-sqlite:5.0.0"],
        "missing supporting transport": [
            line
            for line in body
            if "com.google.android.datatransport:transport-runtime" not in line
        ],
        "missing supporting coroutines-play-services": [
            line
            for line in body
            if "kotlinx-coroutines-play-services" not in line
        ],
        "missing firebase-messaging": [
            line for line in body if "firebase-messaging" not in line
        ],
    }
    for label, mutated_body in graph_mutations.items():
        mutated_log = render_sample_log({"universalReleaseRuntimeClasspath": mutated_body})
        if not check_resolved_graph(mutated_log):
            failures.append(f"graph mutation '{label}' unexpectedly passed")
    if not check_resolved_graph("no release configurations here\n"):
        failures.append("graph mutation 'empty log' unexpectedly passed")
    return failures


def run_self_check() -> int:
    failures = mutation_self_check()
    if failures:
        for failure in failures:
            print(f"FAIL: {failure}", file=sys.stderr)
        return 1
    print("OK: GMS guard mutation self-check (declarations + resolved graph)")
    return 0



# ---------------------------------------------------------------------------
# Stage 2 push runtime static checks: KeelPush.kt / FCM service / manifest /
# click wake / token handling. These are pure-text assertions (plus XML parse
# of the manifest) and run in check-android.sh --text-only.
# ---------------------------------------------------------------------------
PUSH_KOTLIN_REL = "src-tauri/gen/android/app/src/main/java/com/huaxia/keel/KeelPush.kt"
PUSH_PLATFORM_REL = "src-tauri/gen/android/app/src/main/java/com/huaxia/keel/KeelPlatform.kt"
PUSH_MANIFEST_REL = "src-tauri/gen/android/app/src/main/AndroidManifest.xml"
PUSH_PROGUARD_REL = "src-tauri/gen/android/app/proguard-rules.pro"
PUSH_ACTIVITY_REL = "src-tauri/gen/android/app/src/main/java/com/huaxia/keel/MainActivity.kt"
PUSH_CORE_REL = "src-tauri/src/core.rs"
PUSH_BRIDGE_REL = "src-tauri/src/platform/android/bridge.rs"
PUSH_ANDROID_MOD_REL = "src-tauri/src/platform/android/mod.rs"
PUSH_LIB_REL = "src-tauri/src/lib.rs"


def _strip_c_comments(source: str) -> str:
    return strip_comments(source)


def _rust_fn_body(source: str, name: str) -> str:
    """Returns the text from `fn <name>` to the next top-level `fn` or EOF."""
    match = re.search(r"\bfn\s+" + re.escape(name) + r"\b", source)
    if not match:
        return ""
    tail = source[match.start():]
    next_fn = re.search(r"\n\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+", tail[1:])
    if next_fn:
        return tail[: 1 + next_fn.start()]
    return tail


def _kotlin_fn_body(source: str, name: str) -> str:
    """Returns the brace-matched body of `fun <name>(...) { ... }`."""
    match = re.search(r"\bfun\s+" + re.escape(name) + r"\s*\(", source)
    if not match:
        return ""
    start = source.find("{", match.end())
    if start < 0:
        return ""
    depth = 0
    for index in range(start, len(source)):
        char = source[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return source[start:index + 1]
    return ""


def check_push_runtime(sources: dict[str, str]) -> list[str]:
    failures: list[str] = []

    kotlin = _strip_c_comments(sources.get("kotlin", ""))
    platform = _strip_c_comments(sources.get("platform", ""))
    if not kotlin.strip():
        failures.append("KeelPush.kt is missing or empty")
    else:
        if not re.search(r"\bobject\s+KeelPush\b", kotlin):
            failures.append("KeelPush.kt must declare object KeelPush")
        if not re.search(
            r"\bclass\s+KeelPushService\s*:\s*FirebaseMessagingService\s*\(",
            kotlin,
        ):
            failures.append(
                "KeelPush.kt must declare KeelPushService : FirebaseMessagingService()"
            )
        if not re.search(
            r"override\s+fun\s+onNewToken\s*\(\s*token\s*:\s*String\s*\)", kotlin
        ):
            failures.append("KeelPushService must override onNewToken(token: String)")
        if not re.search(
            r"override\s+fun\s+onMessageReceived\s*\(\s*message\s*:\s*RemoteMessage\s*\)",
            kotlin,
        ):
            failures.append(
                "KeelPushService must override onMessageReceived(message: RemoteMessage)"
            )
        on_new = re.search(
            r"override\s+fun\s+onNewToken[\s\S]{0,700}?recordToken\s*\("
            r"[\s\S]{0,500}?notifyTokenRefreshed\s*\(",
            kotlin,
        )
        if not on_new:
            failures.append(
                "onNewToken must record the token and notify Rust via notifyTokenRefreshed"
            )
        on_msg = re.search(
            r"override\s+fun\s+onMessageReceived[\s\S]{0,900}?handleMessageReceivedWith\s*\("
            r"[\s\S]{0,500}?nativePushWake\s*\(\s*\"\"\s*\)",
            kotlin,
        )
        if not on_msg:
            failures.append(
                "onMessageReceived must call handleMessageReceivedWith and "
                "nativePushWake(\"\") for foreground refresh"
            )
        if not re.search(
            r"fun\s+handleMessageReceivedWith[\s\S]{0,1200}?shouldSuppressBanner\s*\("
            r"[\s\S]{0,600}?wake\s*\(\s*\)"
            r"[\s\S]{0,1200}?backgroundSystemNotificationExpected\s*\(",
            kotlin,
        ):
            failures.append(
                "handleMessageReceivedWith must suppress the foreground banner, "
                "emit a refresh-only wake, and leave background to FCM"
            )
        if re.search(r'nativePushWake\s*\(\s*"[^"]+"', kotlin):
            failures.append(
                "foreground nativePushWake must use an empty mid (refresh only)"
            )
        banned_logging = re.search(
            r"\bLog\s*\.|\bprintln\s*\(|\bSystem\s*\.\s*(?:out|err)\b", kotlin
        )
        if banned_logging:
            failures.append(
                "KeelPush.kt must not log (token must never reach logs): "
                + banned_logging.group(0)
            )
        banned_notification = re.search(
            r"NotificationCompat|NotificationManager|NotificationChannel|"
            r"Notification\s*\.\s*Builder|\.notify\s*\(",
            kotlin,
        )
        if banned_notification:
            failures.append(
                "KeelPush.kt must not build local notifications (foreground suppressed, "
                "background uses FCM default system notification): "
                + banned_notification.group(0)
            )
        if not re.search(
            r"external\s+fun\s+nativePushTokenRefreshed\s*\(\s*\)", kotlin
        ):
            failures.append(
                "nativePushTokenRefreshed must be an external fun with no token argument"
            )
        if not re.search(
            r"external\s+fun\s+nativePushWake\s*\(\s*mid\s*:\s*String\s*\)", kotlin
        ):
            failures.append("nativePushWake must be an external fun taking only mid: String")
        if re.search(
            r"nativePushWake\s*\([^)]*(?:token|content|address|peer|sender)", kotlin, re.I
        ):
            failures.append("nativePushWake must never take token/content/address arguments")
        if "MESSAGE_ID_KEY" not in kotlin or '"mid"' not in kotlin:
            failures.append("KeelPush must use the single mid extra key")
        if not re.search(r"fun\s+isCanonicalMid\s*\(", kotlin) or (
            "[A-Za-z0-9_-]{22}" not in kotlin
        ):
            failures.append("KeelPush must validate canonical 22-char base64url message ids")
        if not re.search(r"fun\s+isHistoryReplay\s*\(", kotlin):
            failures.append("KeelPush must centralize history-replay detection")
        if re.search(r"requestNotificationPermission|requestPermissions\s*\(", kotlin):
            failures.append(
                "KeelPush must not prompt for notification permission; reuse existing query"
            )
        if not re.search(r"notificationPermission\s*\(", kotlin):
            failures.append(
                "KeelPush.ensureRegistered must reuse KeelPlatform.notificationPermission"
            )
        if not re.search(
            r"fun\s+clearClickExtras[\s\S]{0,600}?removeExtra\s*\(",
            kotlin,
        ) or not re.search(
            r"fun\s+clearClickExtras[\s\S]{0,600}?MESSAGE_ID_KEY",
            kotlin,
        ) or not re.search(
            r"fun\s+clearClickExtras[\s\S]{0,600}?WAKE_MARKER_KEYS",
            kotlin,
        ):
            failures.append("KeelPush must clear both FCM markers and mid from the intent")
        if not re.search(
            r"fun\s+handleClickIntentWith[\s\S]{0,5000}?consumeClick\s*\("
            r"[\s\S]{0,1500}?clearExtras\s*\(\s*\)"
            r"[\s\S]{0,1500}?shouldWakeForMarker"
            r"[\s\S]{0,1200}?wake\s*\(\s*decision\.mid\.orEmpty\(\)\s*\)",
            kotlin,
        ):
            failures.append(
                "handleClickIntentWith must consume mid, clear extras, dedupe consumed "
                "markers, and wake with decision.mid.orEmpty()"
            )
        if not re.search(
            r"fun\s+handleClickIntent[\s\S]{0,1800}?handleClickIntentWith\s*\("
            r"[\s\S]{0,1200}?clearClickExtras\s*(?:\(|\{)"
            r"[\s\S]{0,800}?nativePushWake\s*\(\s*mid\s*\)",
            kotlin,
        ):
            failures.append(
                "handleClickIntent must delegate with real extras cleanup and "
                "nativePushWake(mid)"
            )
        if not re.search(
            r"fun\s+handleClickIntentWith[\s\S]{0,1200}?isHistoryReplay"
            r"[\s\S]{0,500}?clearExtras\s*\(\s*\)[\s\S]{0,120}?return",
            kotlin,
        ):
            failures.append(
                "handleClickIntentWith must clear click extras/mid and skip wake on history replay"
            )
        if not re.search(
            r"catch\s*\([^)]*\)\s*\{\s*writePendingWake\s*\(\s*prefs\s*,\s*decision\.mid\s*,\s*now\s*\)",
            kotlin,
        ):
            failures.append(
                "handleClickIntentWith must persist the canonical mid for cold-start fallback"
            )
        if "FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY" not in kotlin:
            failures.append(
                "handleClickIntent must ignore notification markers replayed from history"
            )
        if (
            "KEY_LAST_WAKE_MARKER" not in kotlin
            or "consumedWakeMarker" not in kotlin
            or "rememberWakeMarker" not in kotlin
        ):
            failures.append(
                "KeelPush must persist the consumed wake marker to suppress replay of "
                "already-consumed intents (including Activity recreates)"
            )
        if not re.search(
            r"fun\s+consumePendingWake\s*\(\s*context\s*:\s*Context\s*\)\s*:\s*String\s*\?",
            kotlin,
        ):
            failures.append("consumePendingWake must return a nullable String")
        for needle in (
            "KEY_WAKE_PENDING_MID",
            "KEY_WAKE_PENDING_AT",
            "wake_pending_mid",
            "wake_pending_at",
            "PENDING_WAKE_TTL_MS",
            "consumePendingWakeOnce",
        ):
            if needle not in kotlin:
                failures.append(f"KeelPush pending wake is missing {needle}")
        if not re.search(
            r"remove\s*\(\s*KEY_WAKE_PENDING\s*\)[\s\S]{0,300}?"
            r"remove\s*\(\s*KEY_WAKE_PENDING_MID\s*\)[\s\S]{0,300}?"
            r"remove\s*\(\s*KEY_WAKE_PENDING_AT\s*\)",
            kotlin,
        ):
            failures.append("consumePendingWake must clear all three pending wake keys")
        if not (
            re.search(r"fun\s+currentToken[\s\S]{0,900}?isAvailable\s*\(\s*context\s*\)", kotlin)
            and re.search(r"fun\s+currentToken[\s\S]{0,900}?usableToken\s*\(", kotlin)
            and re.search(r"fun\s+currentToken[\s\S]{0,900}?loadCachedToken\s*\(", kotlin)
        ):
            failures.append(
                "KeelPush.currentToken must require isAvailable (GMS + Firebase ready) "
                "before returning a cached token"
            )
        if re.search(
            r"pushAvailable\s*\(\s*gmsAvailable\s*\(\s*context\s*\)\s*,\s*true\s*\)",
            kotlin,
        ):
            failures.append(
                "KeelPush.currentToken must not bypass firebaseReady with a hard-coded true"
            )
        if re.search(r"\bcancelAll\s*\(", kotlin):
            failures.append("KeelPush.kt must not call cancelAll")

    if not platform.strip():
        failures.append("KeelPlatform.kt is missing or empty")
    else:
        clear_body = _kotlin_fn_body(platform, "clearDeliveredNotifications")
        if not re.search(
            r"@JvmStatic\s+fun\s+clearDeliveredNotifications\s*\(\s*context\s*:\s*Context\s*,\s*expectedGeneration\s*:\s*Long\s*\)\s*:\s*Boolean",
            platform,
        ):
            failures.append(
                "KeelPlatform.kt must declare @JvmStatic "
                "clearDeliveredNotifications(context: Context, expectedGeneration: Long): Boolean"
            )
        if not clear_body:
            failures.append("KeelPlatform.clearDeliveredNotifications body is missing")
        else:
            if "synchronized(notificationClearGate)" not in clear_body:
                failures.append(
                    "KeelPlatform.clearDeliveredNotifications must run under the serial gate"
                )
            if "activityForeground" not in clear_body:
                failures.append(
                    "KeelPlatform.clearDeliveredNotifications must check activityForeground"
                )
            if (
                "notificationClearGeneration" not in clear_body
                or "expectedGeneration" not in clear_body
            ):
                failures.append(
                    "KeelPlatform.clearDeliveredNotifications must execute-check the "
                    "shell generation"
                )
            if "NotificationManager" not in clear_body:
                failures.append(
                    "KeelPlatform.clearDeliveredNotifications must use NotificationManager"
                )
            if not re.search(r"\bcancelAll\s*\(\s*\)", clear_body):
                failures.append(
                    "KeelPlatform.clearDeliveredNotifications must call cancelAll()"
                )
            if re.search(
                r"\b(?:token|content|address|peer|mid)\b", clear_body, re.I
            ):
                failures.append(
                    "KeelPlatform.clearDeliveredNotifications must not take or mention "
                    "token/content/address/peer/mid"
                )
            if re.search(
                r"\bLog\s*\.|\bprintln\s*\(|\bSystem\s*\.\s*(?:out|err)\b",
                clear_body,
            ):
                failures.append(
                    "KeelPlatform.clearDeliveredNotifications must not log"
                )
        clear_helper_body = _kotlin_fn_body(
            platform, "clearDeliveredNotificationsIfCurrent"
        )
        if not clear_helper_body:
            failures.append(
                "KeelPlatform.clearDeliveredNotificationsIfCurrent body is missing"
            )
        else:
            if "foreground" not in clear_helper_body:
                failures.append(
                    "clearDeliveredNotificationsIfCurrent must check foreground"
                )
            if "currentGeneration != expectedGeneration" not in clear_helper_body:
                failures.append(
                    "clearDeliveredNotificationsIfCurrent must execute-check the generation"
                )
        allowed_cancel_calls = len(
            re.findall(r"\bcancelAll\s*\(", clear_body + clear_helper_body)
        )
        if (
            allowed_cancel_calls == 0
            or len(re.findall(r"\bcancelAll\s*\(", platform)) != allowed_cancel_calls
        ):
            failures.append(
                "KeelPlatform.kt must allow cancelAll only in the "
                "clearDeliveredNotifications helper"
            )
        if not re.search(
            r"@JvmStatic\s+fun\s+notificationClearGeneration\s*\(\s*\)\s*:\s*Long",
            platform,
        ):
            failures.append(
                "KeelPlatform.kt must declare @JvmStatic notificationClearGeneration(): Long"
            )
        if not re.search(
            r"@JvmStatic\s+fun\s+resetNotificationClearGeneration\s*\(\s*\)",
            platform,
        ):
            failures.append(
                "KeelPlatform.kt must declare @JvmStatic resetNotificationClearGeneration()"
            )
        if not re.search(
            r"private\s+fun\s+updateActivityForeground\s*\(\s*foreground\s*:\s*Boolean\s*\)",
            platform,
        ):
            failures.append(
                "KeelPlatform.kt must route foreground transitions through "
                "updateActivityForeground(Boolean)"
            )
        for fn_name, required_snippets in (
            (
                "updateActivityForeground",
                (
                    "synchronized(notificationClearGate)",
                    "activityForeground = foreground",
                    "notificationClearGeneration += 1",
                ),
            ),
            (
                "notificationClearGeneration",
                (
                    "synchronized(notificationClearGate)",
                    "return notificationClearGeneration",
                ),
            ),
            (
                "resetNotificationClearGeneration",
                (
                    "synchronized(notificationClearGate)",
                    "notificationClearGeneration += 1",
                ),
            ),
        ):
            fn_body = _kotlin_fn_body(platform, fn_name)
            if not fn_body:
                failures.append(f"KeelPlatform.{fn_name} body is missing")
                continue
            for snippet in required_snippets:
                if snippet not in fn_body:
                    failures.append(
                        f"KeelPlatform.{fn_name} must run in synchronized(notificationClearGate) "
                        f"and contain {snippet}"
                    )
        if "notificationClearGeneration += 1" not in platform:
            failures.append(
                "KeelPlatform.kt must advance notificationClearGeneration on transitions/resets"
            )
        if "updateActivityForeground(true)" not in platform:
            failures.append(
                "KeelPlatform resume must advance the notification-clear generation"
            )
        if len(re.findall(r"updateActivityForeground\s*\(\s*false\s*\)", platform)) < 3:
            failures.append(
                "KeelPlatform pause/stop/detach must advance the notification-clear generation"
            )
        if len(re.findall(r"\bactivityForeground\s*=", platform)) != 2:
            failures.append(
                "KeelPlatform must update activityForeground only via "
                "updateActivityForeground"
            )
        if re.search(
            r"NotificationCompat|NotificationChannel|Notification\s*\.\s*Builder|\.notify\s*\(",
            platform,
        ):
            failures.append(
                "KeelPlatform.kt must not build local notifications or call notify()"
            )

    manifest = sources.get("manifest", "")
    if not manifest.strip():
        failures.append("AndroidManifest.xml is missing or empty")
    else:
        try:
            import xml.etree.ElementTree as ET

            root = ET.fromstring(manifest)
            android_ns = "http://schemas.android.com/apk/res/android"
            permissions = {
                element.attrib.get(f"{{{android_ns}}}name")
                for element in root.findall("uses-permission")
            }
            if "android.permission.POST_NOTIFICATIONS" not in permissions:
                failures.append(
                    "AndroidManifest.xml must declare POST_NOTIFICATIONS permission"
                )
            push_services = [
                service
                for service in root.findall(".//service")
                if service.attrib.get(f"{{{android_ns}}}name")
                in (".KeelPushService", "com.huaxia.keel.KeelPushService")
            ]
            if not push_services:
                failures.append(
                    "AndroidManifest.xml must declare .KeelPushService service"
                )
            else:
                service = push_services[0]
                if service.attrib.get(f"{{{android_ns}}}exported") != "false":
                    failures.append("KeelPushService in AndroidManifest.xml must be exported=false")
                actions = {
                    action.attrib.get(f"{{{android_ns}}}name")
                    for action in service.findall(".//action")
                }
                if "com.google.firebase.MESSAGING_EVENT" not in actions:
                    failures.append(
                        "KeelPushService intent-filter must declare "
                        "com.google.firebase.MESSAGING_EVENT"
                    )
        except Exception as error:  # noqa: BLE001 - fail closed on malformed XML
            failures.append(f"AndroidManifest.xml is not parseable: {error}")

    proguard = sources.get("proguard", "")
    for keep_class in ("KeelPush", "KeelPushService"):
        if not re.search(
            r"^-keep class com\.huaxia\.keel\." + keep_class + r" \{ \*; \}\s*$",
            proguard,
            re.M,
        ):
            failures.append(f"proguard-rules.pro must keep com.huaxia.keel.{keep_class}")

    activity = _strip_c_comments(sources.get("activity", ""))
    if not re.search(
        r"override\s+fun\s+onNewIntent\s*\(\s*intent\s*:\s*Intent\s*\)", activity
    ):
        failures.append("MainActivity must override onNewIntent(intent: Intent)")
    click_calls = len(
        re.findall(
            r"KeelPush\s*\.\s*handleClickIntent\s*\(\s*this\s*,\s*intent\s*\)", activity
        )
    )
    if click_calls < 2:
        failures.append(
            "MainActivity must route both cold-start intent and onNewIntent to "
            "KeelPush.handleClickIntent"
        )
    if re.search(r"if\s*\(\s*savedInstanceState\s*==\s*null\s*\)", activity):
        failures.append(
            "MainActivity cold-start click handling must not be gated on "
            "savedInstanceState == null (restored tasks can carry a fresh marker)"
        )

    core = _strip_c_comments(sources.get("core", ""))
    emits = re.findall(
        r"emit\s*\(\s*PUSH_WAKE_EVENT\s*,\s*([\s\S]{0,300}?)\)\s*;", core
    )
    if not emits:
        failures.append("core.rs must emit PUSH_WAKE_EVENT")
    for argument in emits:
        normalized = " ".join(argument.split())
        if not re.fullmatch(
            r"PushWakePayload\s*\{\s*message_id\s*:[^,{}]+\s*,?\s*\}\s*,?",
            normalized,
        ):
            failures.append(
                "push-wake must emit PushWakePayload { message_id } with no other field: "
                + normalized
            )
        if re.search(r"token|content|address|peer|sender", normalized, re.I):
            failures.append(
                "push-wake payload must not carry token/content/address/peer: " + normalized
            )
    if not re.search(
        r"fn\s+emit_push_wake\s*\(\s*&self\s*,\s*message_id\s*:\s*Option<&str>\s*\)",
        core,
    ):
        failures.append("EventSink::emit_push_wake must accept Option<&str> message_id")
    if not re.search(r"\bfn\s+on_native_push_wake\b", core):
        failures.append("core.rs must define on_native_push_wake")
    if not re.search(r"\bfn\s+maybe_clear_delivered_notifications\b", core):
        failures.append("core.rs must define maybe_clear_delivered_notifications")
    if (
        "notifications_ready_generation" not in core
        or "notifications_generation" not in core
        or "notifications_clear_gate" not in core
        or "compare_exchange(0, owner" not in core
    ):
        failures.append(
            "core.rs must gate notification clearing on notifications_ready_generation, "
            "notifications_generation and notifications_clear_gate"
        )
    clear_core = _rust_fn_body(core, "maybe_clear_delivered_notifications")
    if clear_core:
        if "clear_delivered_notifications" not in clear_core:
            failures.append(
                "maybe_clear_delivered_notifications must call the platform clear helper"
            )
        if "notifications_generation.load" not in clear_core:
            failures.append(
                "maybe_clear_delivered_notifications must capture and recheck "
                "notifications_generation"
            )
        cas_index = clear_core.find("compare_exchange(0, owner")
        recheck_index = clear_core.find("notifications_generation.load", cas_index + 1)
        clear_index = clear_core.find("clear_delivered_notifications", cas_index + 1)
        if not (
            0 <= cas_index < recheck_index < clear_index
        ):
            failures.append(
                "maybe_clear_delivered_notifications must recheck the generation "
                "after CAS and before the platform clear call"
            )
        if "notifications_clear_gate" not in clear_core:
            failures.append(
                "maybe_clear_delivered_notifications must serialize reset/platform "
                "through notifications_clear_gate"
            )
        if "notification_clear_generation" not in clear_core:
            failures.append(
                "maybe_clear_delivered_notifications must pass the shell generation "
                "to the platform clear helper"
            )
        if not re.search(r"compare_exchange\s*\(\s*owner\s*,\s*0\b", clear_core):
            failures.append(
                "maybe_clear_delivered_notifications must clear only its own owner "
                "via compare_exchange(owner, 0)"
            )
        if "notifications_ready_generation.store(false" in clear_core:
            failures.append(
                "maybe_clear_delivered_notifications must not blindly store false"
            )
        if re.search(r"\b(?:token|content|address|peer|mid)\b", clear_core, re.I):
            failures.append(
                "maybe_clear_delivered_notifications must not handle "
                "token/content/address/peer/mid"
            )
    reset_core = _rust_fn_body(core, "reset_notifications_ready")
    if not reset_core:
        failures.append("core.rs must define reset_notifications_ready")
    else:
        if "notifications_ready_generation" not in reset_core or ".store(0" not in reset_core:
            failures.append(
                "reset_notifications_ready must store 0 in notifications_ready_generation"
            )
        if "notifications_generation" not in reset_core or "fetch_add(1" not in reset_core:
            failures.append(
                "reset_notifications_ready must advance notifications_generation"
            )
        if "notifications_clear_gate" not in reset_core:
            failures.append(
                "reset_notifications_ready must serialize through notifications_clear_gate"
            )
        if "reset_notification_clear_generation" not in reset_core:
            failures.append(
                "reset_notifications_ready must reset the shell generation"
            )
    if (
        "pending_push_wake" not in core
        or "pending_push_message_id" not in core
        or "push_wake_serial" not in core
    ):
        failures.append(
            "core.rs must buffer cold-start push-wake, its latest valid message id, "
            "and serialize ui_ready flush with live emission"
        )
    if not re.search(r"fn\s+mark_ui_ready_and_flush_push_wake\b", core):
        failures.append("core.rs must mark ui_ready and flush pending push-wake together")
    if not re.search(
        r"fn\s+on_push_wake[\s\S]{0,700}?lock\s*\(\s*&self\.push_wake_serial\s*\)",
        core,
    ):
        failures.append("on_push_wake must hold push_wake_serial while buffering/emitting")
    if not re.search(
        r"fn\s+on_native_push_wake\s*\(\s*&self\s*,\s*message_id\s*:\s*Option<String>\s*\)",
        core,
    ):
        failures.append("on_native_push_wake must accept Option<String> message_id")

    bridge = _strip_c_comments(sources.get("bridge", ""))
    token_symbol = "Java_com_huaxia_keel_KeelPush_nativePushTokenRefreshed"
    token_match = re.search(r"fn\s+" + re.escape(token_symbol) + r"\s*\(([^)]*)\)", bridge)
    if not token_match:
        failures.append(f"bridge.rs must export {token_symbol}")
    elif re.search(r"JString|jstring|String|token", token_match.group(1)):
        failures.append(f"{token_symbol} must not accept token/payload arguments")
    wake_symbol = "Java_com_huaxia_keel_KeelPush_nativePushWake"
    wake_match = re.search(r"fn\s+" + re.escape(wake_symbol) + r"\s*\(([^)]*)\)", bridge)
    if not wake_match:
        failures.append(f"bridge.rs must export {wake_symbol}")
    else:
        wake_args = wake_match.group(1)
        if not re.search(r"\bmid\s*:\s*JString\b", wake_args):
            failures.append(f"{wake_symbol} must accept only mid: JString")
        if len(re.findall(r"JString\b", wake_args)) != 1:
            failures.append(f"{wake_symbol} must take exactly one JString argument")
        if re.search(r"token|content|address|peer|sender", wake_args, re.I):
            failures.append(f"{wake_symbol} must not accept token/content/address arguments")
    if not re.search(r"fn\s+push_consume_pending_wake\b", bridge):
        failures.append("bridge.rs must expose push_consume_pending_wake")
    wake_consume = _rust_fn_body(bridge, "push_consume_pending_wake")
    if "consumePendingWake" not in wake_consume or "Ljava/lang/String;" not in wake_consume:
        failures.append(
            "push_consume_pending_wake must call Kotlin consumePendingWake returning String?"
        )
    if not re.search(
        r"fn\s+enqueue_push_wake\s*\(\s*message_id\s*:\s*Option<String>\s*\)", bridge
    ):
        failures.append("enqueue_push_wake must accept Option<String> message_id")
    if "pending_wake_message_id" not in bridge:
        failures.append("PushBridge must buffer the latest pending wake message id")
    if "normalize_push_mid" not in bridge:
        failures.append("bridge.rs must validate the JNI mid argument")
    if not re.search(r"fn\s+attach_push\b", bridge):
        failures.append("bridge.rs must expose attach_push")
    elif not re.search(
        r"fn\s+attach_push\b[\s\S]{0,1600}?push_consume_pending_wake\s*\(", bridge
    ):
        failures.append("attach_push must consume Kotlin's pending wake")
    if re.search(r"push_consume_pending\s*\(\s*\"consumePendingWake\"", bridge):
        failures.append(
            "attach_push must use push_consume_pending_wake, not the boolean pending helper"
        )
    if not re.search(r"fn\s+push_available\b", bridge):
        failures.append("bridge.rs must expose push_available")
    if not re.search(r"fn\s+push_ensure_registered\b", bridge):
        failures.append("bridge.rs must expose push_ensure_registered")
    clear_bridge = _rust_fn_body(bridge, "clear_delivered_notifications")
    if not clear_bridge:
        failures.append("bridge.rs must expose clear_delivered_notifications")
    else:
        if not re.search(
            r"fn\s+clear_delivered_notifications\s*\(\s*expected_generation\s*:\s*u64\s*\)",
            clear_bridge,
        ):
            failures.append(
                "clear_delivered_notifications must take expected_generation: u64"
            )
        if (
            "clearDeliveredNotifications" not in clear_bridge
            or "(Landroid/content/Context;J)Z" not in clear_bridge
            or "JValue::Long" not in clear_bridge
        ):
            failures.append(
                "clear_delivered_notifications must call "
                "KeelPlatform.clearDeliveredNotifications(Context, Long): Boolean"
            )
        bridge_sensitive = clear_bridge.replace("Landroid/content/Context;", "")
        if re.search(r"\b(?:token|content|address|peer|mid)\b", bridge_sensitive, re.I):
            failures.append(
                "clear_delivered_notifications must not handle "
                "token/content/address/peer/mid"
            )
        if re.search(
            r"\blogcat\s*\(|\bprintln\s*!|\beprintln\s*!|\btracing::|\blog_\w+\s*\(",
            clear_bridge,
        ):
            failures.append("clear_delivered_notifications must not log")
    for helper_name, expected_signature in (
        ("notification_clear_generation", r"fn\s+notification_clear_generation\s*\(\s*\)\s*->\s*Result<u64,\s*PlatformError>"),
        ("reset_notification_clear_generation", r"fn\s+reset_notification_clear_generation\s*\(\s*\)\s*->\s*Result<\(\)\s*,\s*PlatformError>"),
    ):
        helper_body = _rust_fn_body(bridge, helper_name)
        if not helper_body:
            failures.append(f"bridge.rs must expose {helper_name}")
        else:
            if not re.search(expected_signature, helper_body):
                failures.append(f"{helper_name} has an unexpected signature")
            if re.search(
                r"\blogcat\s*\(|\bprintln\s*!|\beprintln\s*!|\btracing::|\blog_\w+\s*\(",
                helper_body,
            ):
                failures.append(f"{helper_name} must not log")
            if re.search(
                r"\b(?:token|content|address|peer|mid)\b", helper_body, re.I
            ):
                failures.append(
                    f"{helper_name} must not handle token/content/address/peer/mid"
                )
    token_fn = _rust_fn_body(bridge, "push_current_token")
    if not token_fn:
        failures.append("bridge.rs must expose push_current_token")
    elif re.search(r"\blogcat\s*\(|\bprintln\s*!|\beprintln\s*!|\btracing::|\blog_\w+\s*\(", token_fn):
        failures.append("push_current_token must never log the token")

    android_mod = _strip_c_comments(sources.get("android_mod", ""))
    for needle in (
        "bridge::push_current_token()",
        "PushToken::new",
        "bridge::push_available()",
        "bridge::push_ensure_registered()",
        "PlatformErrorCode::Unsupported",
    ):
        if needle not in android_mod:
            failures.append(f"platform/android/mod.rs missing {needle}")

    lib = _strip_c_comments(sources.get("lib", ""))
    if not re.search(r"bridge::attach_push\s*\(", lib):
        failures.append("lib.rs setup must call bridge::attach_push")

    return failures


def load_push_sources(root: str) -> dict[str, str]:
    base = root.rstrip("/") + "/"
    paths = {
        "kotlin": PUSH_KOTLIN_REL,
        "platform": PUSH_PLATFORM_REL,
        "manifest": PUSH_MANIFEST_REL,
        "proguard": PUSH_PROGUARD_REL,
        "activity": PUSH_ACTIVITY_REL,
        "core": PUSH_CORE_REL,
        "bridge": PUSH_BRIDGE_REL,
        "android_mod": PUSH_ANDROID_MOD_REL,
        "lib": PUSH_LIB_REL,
    }
    sources: dict[str, str] = {}
    for key, relative in paths.items():
        try:
            sources[key] = open(base + relative, encoding="utf-8").read()
        except OSError:
            sources[key] = ""
    return sources


def push_sample_sources() -> dict[str, str]:
    return {
        "kotlin": """
object KeelPushDecision {
    const val MESSAGE_ID_KEY = "mid"
    private val MESSAGE_ID_PATTERN = Regex("^[A-Za-z0-9_-]{22}$")
    fun isCanonicalMid(value: Any?): String? =
        (value as? String)?.takeIf { MESSAGE_ID_PATTERN.matches(it) }
    fun isHistoryReplay(flags: Int): Boolean =
        (flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
    fun consumeClick(extras: MutableMap<String, Any?>): ClickDecision {
        val wake = isWakeClick(extras)
        val marker = wakeMarker(extras)
        val mid = isCanonicalMid(extras[MESSAGE_ID_KEY])
        for (key in WAKE_MARKER_KEYS + MESSAGE_ID_KEY) extras.remove(key)
        return ClickDecision(wake, marker, mid)
    }
}
internal const val PENDING_WAKE_TTL_MS = 10 * 60 * 1000L
internal fun consumePendingWakeOnce(
    read: () -> PendingWakeRecord,
    clear: () -> Unit,
    now: Long,
): String? {
    val record = read()
    clear()
    return null
}
internal fun clearClickExtras(removeExtra: (String) -> Unit) {
    for (key in KeelPushDecision.WAKE_MARKER_KEYS + KeelPushDecision.MESSAGE_ID_KEY) {
        removeExtra(key)
    }
}
internal fun consumedWakeMarker(prefs: PushPrefs): String? = null
internal fun rememberWakeMarker(prefs: PushPrefs, marker: String) {}
internal fun writePendingWake(prefs: PushPrefs, mid: String?, now: Long) {}
internal fun handleClickIntentWith(
    flags: Int,
    extras: MutableMap<String, Any?>?,
    clearExtras: () -> Unit,
    prefs: PushPrefs,
    wake: (String) -> Unit,
    now: Long,
) {
    if (KeelPushDecision.isHistoryReplay(flags)) {
        clearExtras()
        return
    }
    if (extras == null) return
    val decision = KeelPushDecision.consumeClick(extras)
    clearExtras()
    val consumed = consumedWakeMarker(prefs)
    if (!KeelPushDecision.shouldWakeForMarker(decision.marker, consumed)) return
    rememberWakeMarker(prefs, decision.marker ?: "m")
    try {
        wake(decision.mid.orEmpty())
    } catch (_: Throwable) {
        writePendingWake(prefs, decision.mid, now)
    }
}
object KeelPush {
    private const val KEY_WAKE_PENDING = "wake_pending"
    private const val KEY_WAKE_PENDING_MID = "wake_pending_mid"
    private const val KEY_WAKE_PENDING_AT = "wake_pending_at"
    private const val KEY_LAST_WAKE_MARKER = "last_wake_marker"
    @JvmStatic fun ensureRegistered(context: Context) {
        if (!KeelPushDecision.canRequestToken(true, KeelPlatform.notificationPermission(context).startsWith("granted|"))) return
    }
    @JvmStatic fun handleClickIntent(context: Context, intent: Intent?) {
        if (intent == null) return
        val map = HashMap<String, Any?>()
        handleClickIntentWith(
            flags = intent.flags,
            extras = map,
            clearExtras = { clearClickExtras { key -> intent.removeExtra(key) } },
            prefs = prefs(context),
            wake = { mid -> nativePushWake(mid) },
            now = 0L,
        )
    }
    @JvmStatic fun consumePendingWake(context: Context): String? {
        val prefs = prefs(context)
        return consumePendingWakeOnce(
            read = { PendingWakeRecord(false, null, 0L) },
            clear = {
                prefs.edit()
                    .remove(KEY_WAKE_PENDING)
                    .remove(KEY_WAKE_PENDING_MID)
                    .remove(KEY_WAKE_PENDING_AT)
                    .apply()
            },
            now = 0L,
        )
    }
    @JvmStatic fun recordToken(context: Context, token: String) {}
    @JvmStatic fun notifyTokenRefreshed(context: Context) { nativePushTokenRefreshed() }
    @JvmStatic fun currentToken(context: Context): String? =
        KeelPushDecision.usableToken(isAvailable(context), loadCachedToken(context))
    external fun nativePushTokenRefreshed()
    external fun nativePushWake(mid: String)
}
internal fun handleMessageReceivedWith(
    isForeground: Boolean,
    hasNotificationPayload: Boolean,
    wake: () -> Unit,
) {
    if (KeelPushDecision.shouldSuppressBanner(isForeground)) {
        try {
            wake()
        } catch (_: Throwable) {
        }
        return
    }
    KeelPushDecision.backgroundSystemNotificationExpected(
        isForeground,
        hasNotificationPayload,
    )
}
class KeelPushService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        KeelPush.recordToken(applicationContext, token)
        KeelPush.notifyTokenRefreshed(applicationContext)
    }
    override fun onMessageReceived(message: RemoteMessage) {
        handleMessageReceivedWith(
            isForeground = KeelPlatform.isForeground(),
            hasNotificationPayload = message.notification != null,
            wake = { KeelPush.nativePushWake("") },
        )
    }
}
""",
        "manifest": """<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
    <application>
        <service android:name=".KeelPushService" android:exported="false">
            <intent-filter><action android:name="com.google.firebase.MESSAGING_EVENT" /></intent-filter>
        </service>
    </application>
</manifest>
""",
        "proguard": "-keep class com.huaxia.keel.KeelPush { *; }\n"
        "-keep class com.huaxia.keel.KeelPushService { *; }\n",
        "activity": """
import android.content.Intent
class MainActivity {
    fun onCreate(savedInstanceState: Bundle?) {
        KeelPush.handleClickIntent(this, intent)
    }
    override fun onNewIntent(intent: Intent) {
        setIntent(intent)
        KeelPush.handleClickIntent(this, intent)
    }
}
""",
        "platform": """
object KeelPlatform {
    @Volatile
    private var activityForeground = false
    private val notificationClearGate = Any()
    private var notificationClearGeneration = 0L
    private fun updateActivityForeground(foreground: Boolean) {
        synchronized(notificationClearGate) {
            activityForeground = foreground
            notificationClearGeneration += 1
        }
    }
    @JvmStatic
    fun clearDeliveredNotifications(context: Context, expectedGeneration: Long): Boolean {
        return try {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return false
            synchronized(notificationClearGate) {
                clearDeliveredNotificationsIfCurrent(
                    activityForeground,
                    notificationClearGeneration,
                    expectedGeneration,
                ) { manager.cancelAll() }
            }
        } catch (_: Throwable) {
            false
        }
    }
    @JvmStatic
    fun notificationClearGeneration(): Long {
        synchronized(notificationClearGate) {
            return notificationClearGeneration
        }
    }
    @JvmStatic
    fun resetNotificationClearGeneration() {
        synchronized(notificationClearGate) { notificationClearGeneration += 1 }
    }
    fun lifecycle() {
        updateActivityForeground(true)
        updateActivityForeground(false)
        updateActivityForeground(false)
        updateActivityForeground(false)
    }
}
internal fun clearDeliveredNotificationsIfCurrent(foreground: Boolean, currentGeneration: Long, expectedGeneration: Long, cancelAll: () -> Unit): Boolean {
    if (!foreground || currentGeneration != expectedGeneration) return false
    return try {
        cancelAll()
        true
    } catch (_: Throwable) {
        false
    }
}
""",
        "core": """
fn emit_push_wake(&self, message_id: Option<&str>) {
    let _ = app.emit(PUSH_WAKE_EVENT, PushWakePayload { message_id: message_id.map(str::to_owned) });
}
fn mark_ui_ready_and_flush_push_wake(&self) {
    let _serial = lock(&self.push_wake_serial);
    self.pending_push_wake.store(false, Ordering::SeqCst);
}
fn on_push_wake(&self, message_id: Option<String>) {
    let _serial = lock(&self.push_wake_serial);
    self.pending_push_wake.store(true, Ordering::SeqCst);
    self.pending_push_message_id.lock().unwrap().replace(message_id);
}
fn on_native_push_wake(&self, message_id: Option<String>) {
    self.inner.pending_push_wake.store(true, Ordering::SeqCst);
    self.inner.pending_push_message_id.lock().unwrap().replace(message_id);
}
fn maybe_clear_delivered_notifications(&self, reason: &str) {
    let generation = self.notifications_generation.load(Ordering::SeqCst);
    let owner = generation.wrapping_add(1);
    if !self.notifications_clear_eligible() {
        self.reset_notifications_ready();
        return;
    }
    if self.notifications_ready_generation.compare_exchange(0, owner, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return;
    }
    let _gate = lock(&self.notifications_clear_gate);
    if self.notifications_generation.load(Ordering::SeqCst) != generation {
        let _ = self.notifications_ready_generation.compare_exchange(owner, 0, Ordering::SeqCst, Ordering::SeqCst);
        return;
    }
    let shell_generation = self.platform.notification_clear_generation().unwrap_or(0);
    let _ = (reason, self.platform.clear_delivered_notifications(shell_generation));
}
fn reset_notifications_ready(&self) {
    let _gate = lock(&self.notifications_clear_gate);
    self.notifications_ready_generation.store(0, Ordering::SeqCst);
    self.notifications_generation.fetch_add(1, Ordering::SeqCst);
    let _ = self.platform.reset_notification_clear_generation();
}
""",
        "bridge": """
pub(crate) fn push_available() -> Result<bool, PlatformError> { Ok(false) }
pub(crate) fn push_current_token() -> Result<Option<String>, PlatformError> { Ok(None) }
pub(crate) fn push_ensure_registered() -> Result<(), PlatformError> { Ok(()) }
pub fn clear_delivered_notifications(expected_generation: u64) -> Result<bool, PlatformError> {
    let _ = "clearDeliveredNotifications (Landroid/content/Context;J)Z";
    let _ = JValue::Long(expected_generation as i64);
    Ok(true)
}
pub fn notification_clear_generation() -> Result<u64, PlatformError> { Ok(0) }
pub fn reset_notification_clear_generation() -> Result<(), PlatformError> { Ok(()) }
pub(crate) fn push_consume_pending_wake() -> Option<String> {
    let _ = "consumePendingWake (Landroid/content/Context;)Ljava/lang/String;";
    None
}
fn normalize_push_mid(raw: &str) -> Option<String> { None }
fn enqueue_push_wake(message_id: Option<String>) {
    let mut bridge = push_bridge();
    bridge.pending_wake_message_id = message_id;
    let _ = normalize_push_mid("");
}
pub(crate) fn attach_push(state: CoreState) {
    if let Some(raw) = push_consume_pending_wake() {
        state.on_native_push_wake(crate::core::normalize_push_mid(&raw));
    }
}
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_huaxia_keel_KeelPush_nativePushTokenRefreshed(
    _env: jni::JNIEnv<'_>, _this: JObject<'_>,
) {}
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_huaxia_keel_KeelPush_nativePushWake(
    mut env: jni::JNIEnv<'_>, _this: JObject<'_>, mid: JString<'_>,
) {
    enqueue_push_wake(crate::core::normalize_push_mid(""));
}
""",
        "android_mod": """
impl PushRegistrar for AndroidPlatform {
    fn current_token(&self) -> Option<PushToken> {
        bridge::push_current_token().ok().flatten().filter(|token| !token.is_empty()).map(PushToken::new)
    }
    async fn set_enabled(&self, enabled: bool) -> Result<(), PlatformError> {
        if enabled && !bridge::push_available().unwrap_or(false) {
            return Err(PlatformError::new(PlatformErrorCode::Unsupported));
        }
        let _ = bridge::push_ensure_registered();
        Ok(())
    }
}
""",
        "lib": "platform::android::bridge::attach_push(state.clone());\n",
    }


def push_mutation_self_check() -> list[str]:
    failures: list[str] = []
    base = push_sample_sources()
    base_failures = check_push_runtime(base)
    if base_failures:
        failures.append(f"push runtime base fixture unexpectedly failed: {base_failures}")
        return failures
    mutations = {
        "service exported=true": (
            "manifest",
            lambda text: text.replace('android:exported="false"', 'android:exported="true"'),
        ),
        "missing MESSAGING_EVENT": (
            "manifest",
            lambda text: text.replace("com.google.firebase.MESSAGING_EVENT", "com.example.OTHER"),
        ),
        "missing POST_NOTIFICATIONS": (
            "manifest",
            lambda text: text.replace("android.permission.POST_NOTIFICATIONS", "android.permission.INTERNET"),
        ),
        "token log": (
            "kotlin",
            lambda text: text.replace(
                "KeelPush.recordToken(applicationContext, token)",
                'android.util.Log.d("push", token); KeelPush.recordToken(applicationContext, token)',
            ),
        ),
        "local notification builder": (
            "kotlin",
            lambda text: text.replace(
                "if (KeelPushDecision.shouldSuppressBanner(isForeground))",
                "if (false)",
            )
            + "\nprivate fun build() = NotificationCompat.Builder(null, \"x\")\n",
        ),
        "missing foreground wake": (
            "kotlin",
            lambda text: text.replace(
                'wake = { KeelPush.nativePushWake("") }',
                "wake = {}",
            ),
        ),
        "foreground non-empty mid": (
            "kotlin",
            lambda text: text.replace(
                'nativePushWake("")',
                'nativePushWake("mid")',
            ),
        ),
        "callback token argument": (
            "bridge",
            lambda text: text.replace(
                "pub extern \"system\" fn Java_com_huaxia_keel_KeelPush_nativePushTokenRefreshed(\n    _env: jni::JNIEnv<'_>, _this: JObject<'_>,",
                "pub extern \"system\" fn Java_com_huaxia_keel_KeelPush_nativePushTokenRefreshed(\n    _env: jni::JNIEnv<'_>, _this: JObject<'_>, _token: JString<'_>,",
            ),
        ),
        "non-empty push-wake payload": (
            "core",
            lambda text: text.replace(
                "PushWakePayload { message_id: message_id.map(str::to_owned) }",
                "PushWakePayload { message_id: message_id.map(str::to_owned), id: 1 }",
            ),
        ),
        "wake callback token argument": (
            "bridge",
            lambda text: text.replace(
                "mid: JString<'_>,",
                "mid: JString<'_>, token: JString<'_>,",
            ),
        ),
        "wake callback missing mid argument": (
            "bridge",
            lambda text: text.replace("mid: JString<'_>,", "_this2: JObject<'_>,"),
        ),
        "missing mid cleanup": (
            "kotlin",
            lambda text: text.replace(
                "KeelPushDecision.WAKE_MARKER_KEYS + KeelPushDecision.MESSAGE_ID_KEY",
                "KeelPushDecision.WAKE_MARKER_KEYS",
            ),
        ),
        "missing pending mid clear": (
            "kotlin",
            lambda text: text.replace(".remove(KEY_WAKE_PENDING_MID)", '.remove("other")'),
        ),
        "history replay wakes": (
            "kotlin",
            lambda text: text.replace(
                "if (KeelPushDecision.isHistoryReplay(flags))",
                "if (false)",
            ),
        ),
        "wake uses marker instead of mid": (
            "kotlin",
            lambda text: text.replace(
                "wake(decision.mid.orEmpty())",
                "wake(decision.marker.orEmpty())",
            ),
        ),
        "missing pending wake fallback": (
            "kotlin",
            lambda text: text.replace(
                "writePendingWake(prefs, decision.mid, now)",
                "writePendingWake(prefs, null, now)",
            ),
        ),
        "unserialized ui_ready flush": (
            "core",
            lambda text: text.replace("push_wake_serial", "unused_serial"),
        ),
        "attach skips pending wake consume": (
            "bridge",
            lambda text: text.replace(
                "if let Some(raw) = push_consume_pending_wake()",
                "if let Some(raw) = None::<String>",
            ),
        ),
        "missing keel push proguard": (
            "proguard",
            lambda text: text.replace("-keep class com.huaxia.keel.KeelPush { *; }\n", ""),
        ),
        "missing wake click route": (
            "activity",
            lambda text: text.replace(
                "KeelPush.handleClickIntent(this, intent)", "", 2
            ),
        ),
        "savedInstanceState click gate": (
            "activity",
            lambda text: text.replace(
                "KeelPush.handleClickIntent(this, intent)",
                "if (savedInstanceState == null) { KeelPush.handleClickIntent(this, intent) }",
                1,
            ),
        ),
        "currentToken bypasses firebaseReady": (
            "kotlin",
            lambda text: text.replace(
                "KeelPushDecision.usableToken(isAvailable(context), loadCachedToken(context))",
                "KeelPushDecision.usableToken(pushAvailable(gmsAvailable(context), true), loadCachedToken(context))",
            ),
        ),
        "missing consumed marker dedupe": (
            "kotlin",
            lambda text: text.replace(
                "if (!KeelPushDecision.shouldWakeForMarker(decision.marker, consumed)) return",
                "if (false) return",
            ),
        ),
        "token logging in bridge": (
            "bridge",
            lambda text: text.replace(
                "pub(crate) fn push_current_token() -> Result<Option<String>, PlatformError> { Ok(None) }",
                'pub(crate) fn push_current_token() -> Result<Option<String>, PlatformError> { logcat("i", "token"); Ok(None) }',
            ),
        ),
        "missing clear notification helper": (
            "platform",
            lambda text: text.replace(
                "fun clearDeliveredNotifications(",
                "fun clearDeliveredNotificationsDisabled(",
            ),
        ),
        "clear notification without foreground guard": (
            "platform",
            lambda text: text.replace(
                "activityForeground,",
                "true,",
                1,
            ),
        ),
        "clear notification without generation execute-check": (
            "platform",
            lambda text: text.replace(
                "if (!foreground || currentGeneration != expectedGeneration) return false",
                "if (!foreground) return false",
            ),
        ),
        "clear notification local builder": (
            "platform",
            lambda text: text
            + '\nprivate fun build() = NotificationCompat.Builder(null, "x")\n',
        ),
        "clear notification sensitive arg": (
            "platform",
            lambda text: text.replace(
                "fun clearDeliveredNotifications(context: Context, expectedGeneration: Long): Boolean",
                "fun clearDeliveredNotifications(context: Context, expectedGeneration: Long, mid: String): Boolean",
            ),
        ),
        "clear notification logs": (
            "platform",
            lambda text: text.replace(
                "return try {",
                'android.util.Log.d("x", context.toString()); return try {',
                1,
            ),
        ),
        "clear notification bridge logs": (
            "bridge",
            lambda text: text.replace(
                'let _ = "clearDeliveredNotifications (Landroid/content/Context;J)Z";',
                'logcat("i", "clear"); let _ = "clearDeliveredNotifications (Landroid/content/Context;J)Z";',
            ),
        ),
        "clear notification bridge sensitive arg": (
            "bridge",
            lambda text: text.replace(
                "pub fn clear_delivered_notifications(expected_generation: u64) -> Result<bool, PlatformError>",
                "pub fn clear_delivered_notifications(token: String) -> Result<bool, PlatformError>",
            ),
        ),
        "clear notification edge bypass": (
            "core",
            lambda text: text.replace(
                "compare_exchange(0, owner",
                "compare_exchange(1, owner",
            ),
        ),
        "clear notification stale owner overwrite": (
            "core",
            lambda text: text.replace(
                "compare_exchange(owner, 0",
                "compare_exchange(owner, 1",
            ),
        ),
        "core reset ready store bypass": (
            "core",
            lambda text: text.replace(
                "self.notifications_ready_generation.store(0, Ordering::SeqCst);",
                "self.notifications_ready_generation.store(1, Ordering::SeqCst);",
            ),
        ),
        "foreground helper missing sync": (
            "platform",
            lambda text: text.replace(
                "private fun updateActivityForeground(foreground: Boolean) {\n"
                "        synchronized(notificationClearGate) {",
                "private fun updateActivityForeground(foreground: Boolean) {\n"
                "        run {",
            ),
        ),
        "generation getter missing sync": (
            "platform",
            lambda text: text.replace(
                "fun notificationClearGeneration(): Long {\n"
                "        synchronized(notificationClearGate) {",
                "fun notificationClearGeneration(): Long {\n"
                "        run {",
            ),
        ),
        "reset generation missing sync": (
            "platform",
            lambda text: text.replace(
                "fun resetNotificationClearGeneration() {\n"
                "        synchronized(notificationClearGate) { notificationClearGeneration += 1 }",
                "fun resetNotificationClearGeneration() {\n"
                "        notificationClearGeneration += 1",
            ),
        ),
        "missing shell reset helper": (
            "platform",
            lambda text: text.replace(
                "fun resetNotificationClearGeneration()",
                "fun resetNotificationClearGenerationDisabled()",
            ),
        ),
        "missing shell generation getter": (
            "platform",
            lambda text: text.replace(
                "fun notificationClearGeneration(): Long",
                "fun notificationClearGenerationDisabled(): Long",
            ),
        ),
        "foreground transition bypasses generation": (
            "platform",
            lambda text: text.replace(
                "updateActivityForeground(true)",
                "activityForeground = true",
            ),
        ),
        "shell generation never advances": (
            "platform",
            lambda text: text.replace(
                "notificationClearGeneration += 1",
                "notificationClearGeneration += 0",
            ),
        ),
        "missing shell serial gate": (
            "platform",
            lambda text: text.replace(
                "synchronized(notificationClearGate)",
                "synchronized(Any())",
            ),
        ),
        "core reset generation bypass": (
            "core",
            lambda text: text.replace(
                "self.notifications_generation.fetch_add(1, Ordering::SeqCst);",
                "self.notifications_generation.fetch_add(0, Ordering::SeqCst);",
            ),
        ),
        "core generation recheck bypass": (
            "core",
            lambda text: text.replace(
                "if self.notifications_generation.load(Ordering::SeqCst) != generation {",
                "if false {",
            ),
        ),
        "core missing serial gate": (
            "core",
            lambda text: text.replace(
                "let _gate = lock(&self.notifications_clear_gate);",
                "",
            ),
        ),
        "bridge reset generation logs": (
            "bridge",
            lambda text: text.replace(
                "pub fn reset_notification_clear_generation() -> Result<(), PlatformError> { Ok(()) }",
                'pub fn reset_notification_clear_generation() -> Result<(), PlatformError> { logcat("i", "clear"); Ok(()) }',
            ),
        ),
        "bridge generation helper sensitive arg": (
            "bridge",
            lambda text: text.replace(
                "pub fn notification_clear_generation() -> Result<u64, PlatformError> { Ok(0) }",
                "pub fn notification_clear_generation(mid: String) -> Result<u64, PlatformError> { let _ = mid; Ok(0) }",
            ),
        ),
    }
    for label, (key, mutate) in mutations.items():
        mutated = dict(base)
        mutated[key] = mutate(mutated[key])
        if not check_push_runtime(mutated):
            failures.append(f"push runtime mutation '{label}' unexpectedly passed")
    return failures


def run_push_runtime(root: str) -> int:
    failures = check_push_runtime(load_push_sources(root))
    if failures:
        for failure in failures:
            print(f"FAIL: {failure}", file=sys.stderr)
        return 1
    print(
        "OK: Android push runtime static assertions (KeelPush/FCM service "
        "exported=false, push-wake optional messageId, token not logged, permission reuse)"
    )
    return 0


def run_push_self_check() -> int:
    failures = push_mutation_self_check()
    if failures:
        for failure in failures:
            print(f"FAIL: {failure}", file=sys.stderr)
        return 1
    print("OK: push runtime static mutation self-check")
    return 0

def main(argv: list[str]) -> int:
    if len(argv) >= 2 and argv[1] == "self-check":
        return run_self_check()
    if len(argv) == 3 and argv[1] == "declarations":
        try:
            text = open(argv[2], encoding="utf-8").read()
        except OSError as error:
            print(f"FAIL: cannot read {argv[2]}: {error}", file=sys.stderr)
            return 1
        failures = check_declarations(text)
        if failures:
            for failure in failures:
                print(f"FAIL: {failure}", file=sys.stderr)
            return 1
        print("OK: GMS guard Layer 1 (only pinned firebase-messaging declaration)")
        return 0
    if len(argv) == 3 and argv[1] == "graph":
        try:
            text = open(argv[2], encoding="utf-8").read()
        except OSError as error:
            print(f"FAIL: cannot read {argv[2]}: {error}", file=sys.stderr)
            return 1
        failures = check_resolved_graph(text)
        if failures:
            for failure in failures:
                print(f"FAIL: {failure}", file=sys.stderr)
            return 1
        print(
            "OK: GMS guard Layer 2 (firebase-messaging 26.0.3; exact Firebase/GMS "
            "and supporting allowlist; no mlkit/journeyapps)"
        )
        return 0
    if len(argv) == 3 and argv[1] == "push-runtime":
        return run_push_runtime(argv[2])
    if len(argv) >= 2 and argv[1] == "push-self-check":
        return run_push_self_check()
    print(
        "usage: gms_guard.py self-check | declarations <gradle> | graph <dependencies-log> "
        "| push-runtime <android-root> | push-self-check",
        file=sys.stderr,
    )
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
