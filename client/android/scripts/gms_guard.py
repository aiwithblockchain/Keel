#!/usr/bin/env python3
"""Firebase/GMS dependency guard for the Android shell.

Layer 1 (text): build.gradle.kts dependency declarations may add only the
single pinned firebase-messaging coordinate; direct ML Kit / Play Services /
GMS / journeyapps / other Firebase declarations stay forbidden.
Layer 2 (resolved graph): parse `:app:dependencies` release runtime classpaths
and enforce the exact Firebase/GMS allowlists (and forbid mlkit/journeyapps).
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
        "\\--- com.google.android.gms:play-services-stats:17.0.2",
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
                is_forbidden = (
                    "mlkit" in coordinate.lower() or "journeyapps" in coordinate.lower()
                )
                if not (is_firebase or is_gms or is_forbidden):
                    continue
                seen[coordinate] = selected
                if is_forbidden:
                    failures.add(
                        f"{name}: forbidden dependency {coordinate}:{selected}"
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
            "OK: GMS guard Layer 2 (firebase-messaging 26.0.3; exact GMS allowlist; "
            "no mlkit/journeyapps)"
        )
        return 0
    print(
        "usage: gms_guard.py self-check | declarations <gradle> | graph <dependencies-log>",
        file=sys.stderr,
    )
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
