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


def check_push_runtime(sources: dict[str, str]) -> list[str]:
    failures: list[str] = []

    kotlin = _strip_c_comments(sources.get("kotlin", ""))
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
            r"override\s+fun\s+onMessageReceived[\s\S]{0,900}?shouldSuppressBanner\s*\("
            r"[\s\S]{0,500}?backgroundSystemNotificationExpected\s*\(",
            kotlin,
        )
        if not on_msg:
            failures.append(
                "onMessageReceived must suppress foreground banner and leave background to FCM"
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
        if not re.search(r"external\s+fun\s+nativePushWake\s*\(\s*\)", kotlin):
            failures.append("nativePushWake must be an external fun with no payload argument")
        if re.search(r"requestNotificationPermission|requestPermissions\s*\(", kotlin):
            failures.append(
                "KeelPush must not prompt for notification permission; reuse existing query"
            )
        if not re.search(r"notificationPermission\s*\(", kotlin):
            failures.append(
                "KeelPush.ensureRegistered must reuse KeelPlatform.notificationPermission"
            )
        if not re.search(
            r"fun\s+clearClickMarkers[\s\S]{0,500}?removeExtra\s*\(",
            kotlin,
        ):
            failures.append("KeelPush must clear click marker extras from the intent")
        if not re.search(
            r"fun\s+handleClickIntent[\s\S]{0,2600}?clearClickMarkers\s*\("
            r"[\s\S]{0,1600}?shouldWakeForMarker[\s\S]{0,800}?nativePushWake\s*\(",
            kotlin,
        ):
            failures.append(
                "handleClickIntent must clear click markers, dedupe consumed markers, "
                "and call nativePushWake()"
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
    emits = re.findall(r"emit\s*\(\s*PUSH_WAKE_EVENT\s*,([^)]*)\)", core)
    if not emits:
        failures.append("core.rs must emit PUSH_WAKE_EVENT")
    for argument in emits:
        if argument.strip() not in ("PushWakePayload {}", "PushWakePayload{}"):
            failures.append(
                "push-wake must emit an empty PushWakePayload {} (no content): "
                + argument.strip()
            )
    if not re.search(r"\bfn\s+on_native_push_wake\b", core):
        failures.append("core.rs must define on_native_push_wake")
    if "pending_push_wake" not in core:
        failures.append("core.rs must buffer cold-start push-wake until core_init")

    bridge = _strip_c_comments(sources.get("bridge", ""))
    for symbol in (
        "Java_com_huaxia_keel_KeelPush_nativePushTokenRefreshed",
        "Java_com_huaxia_keel_KeelPush_nativePushWake",
    ):
        match = re.search(r"fn\s+" + re.escape(symbol) + r"\s*\(([^)]*)\)", bridge)
        if not match:
            failures.append(f"bridge.rs must export {symbol}")
        elif re.search(r"JString|jstring|String|token", match.group(1)):
            failures.append(f"{symbol} must not accept token/payload arguments")
    if not re.search(r"fn\s+push_available\b", bridge):
        failures.append("bridge.rs must expose push_available")
    if not re.search(r"fn\s+push_ensure_registered\b", bridge):
        failures.append("bridge.rs must expose push_ensure_registered")
    if not re.search(r"fn\s+attach_push\b", bridge):
        failures.append("bridge.rs must expose attach_push")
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
object KeelPush {
    private const val KEY_LAST_WAKE_MARKER = "last_wake_marker"
    @JvmStatic fun ensureRegistered(context: Context) {
        if (!KeelPushDecision.canRequestToken(true, KeelPlatform.notificationPermission(context).startsWith("granted|"))) return
    }
    private fun clearClickMarkers(intent: Intent) { intent.removeExtra("google.message_id") }
    private fun consumedWakeMarker(context: Context): String? = null
    private fun rememberWakeMarker(context: Context, marker: String) {}
    @JvmStatic fun handleClickIntent(context: Context, intent: Intent?) {
        if (intent == null) return
        if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
            clearClickMarkers(intent)
            return
        }
        clearClickMarkers(intent)
        val consumed = consumedWakeMarker(context)
        if (!KeelPushDecision.shouldWakeForMarker("m", consumed)) return
        rememberWakeMarker(context, "m")
        nativePushWake()
    }
    @JvmStatic fun recordToken(context: Context, token: String) {}
    @JvmStatic fun notifyTokenRefreshed(context: Context) { nativePushTokenRefreshed() }
    @JvmStatic fun currentToken(context: Context): String? =
        KeelPushDecision.usableToken(isAvailable(context), loadCachedToken(context))
    external fun nativePushTokenRefreshed()
    external fun nativePushWake()
}
class KeelPushService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        KeelPush.recordToken(applicationContext, token)
        KeelPush.notifyTokenRefreshed(applicationContext)
    }
    override fun onMessageReceived(message: RemoteMessage) {
        if (KeelPushDecision.shouldSuppressBanner(KeelPlatform.isForeground())) return
        KeelPushDecision.backgroundSystemNotificationExpected(false, message.notification != null)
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
        "core": """
fn emit_push_wake(&self) {
    let _ = app.emit(PUSH_WAKE_EVENT, PushWakePayload {});
}
fn on_native_push_wake(&self) { self.inner.pending_push_wake.store(true, Ordering::SeqCst); }
""",
        "bridge": """
pub(crate) fn push_available() -> Result<bool, PlatformError> { Ok(false) }
pub(crate) fn push_current_token() -> Result<Option<String>, PlatformError> { Ok(None) }
pub(crate) fn push_ensure_registered() -> Result<(), PlatformError> { Ok(()) }
pub(crate) fn attach_push(state: CoreState) {}
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_huaxia_keel_KeelPush_nativePushTokenRefreshed(
    _env: jni::JNIEnv<'_>, _this: JObject<'_>,
) {}
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_huaxia_keel_KeelPush_nativePushWake(
    _env: jni::JNIEnv<'_>, _this: JObject<'_>,
) {}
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
                "KeelPushDecision.shouldSuppressBanner(KeelPlatform.isForeground())",
                "false",
            )
            + "\nprivate fun build() = NotificationCompat.Builder(null, \"x\")\n",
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
                "PushWakePayload {}", "PushWakePayload { id: 1 }"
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
                'if (!KeelPushDecision.shouldWakeForMarker("m", consumed)) return',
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
        "exported=false, push-wake empty payload, token not logged, permission reuse)"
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
