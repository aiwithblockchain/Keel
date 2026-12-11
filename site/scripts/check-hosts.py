#!/usr/bin/env python3
"""Pre-delivery checks for the OmniWin company site and the Keel site.

1. Hosts: derives the zone from site/wrangler.jsonc and fails if any absolute
   URL in any HTML page points outside the allow-list, if the domain typo
   appears, or if a template token is left unsubstituted.
2. Cache versions: fails if a site.css/lang.js/site.js reference has no ?v=,
   or if any /assets/... ?v= does not match the file's MD5 prefix.
"""

import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WRANGLER = ROOT / "site" / "wrangler.jsonc"
SITE_ROOTS = [ROOT / "site" / "public", ROOT / "site-keel"]
SUBDOMAINS = ("", "www.", "keel.", "veyl.", "tweetpilot.")
VERSIONED = {"site.css", "lang.js", "site.js"}
ASSET_REF = re.compile(r'(?:href|src)="(/assets/[^"?]+)(?:\?v=([a-f0-9]+))?"')
ABSOLUTE_URL = re.compile(r'(?:href|src|content)="(https?://[^"]+)"')


def load_zone():
    text = WRANGLER.read_text(encoding="utf-8")
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    text = re.sub(r"(?m)^\s*//.*$", "", text)
    data = json.loads(text)
    patterns = [r["pattern"] for r in data["routes"] if r.get("custom_domain")]
    zones = [p for p in patterns if p.count(".") == 1]
    if len(zones) != 1:
        raise SystemExit(f"expected one apex route in {WRANGLER}, got {patterns}")
    return zones[0]


def md5_prefix(path):
    return hashlib.md5(path.read_bytes()).hexdigest()[:8]


def main():
    zone = load_zone()
    allowed = {prefix + zone for prefix in SUBDOMAINS}
    pages = sorted(path for root in SITE_ROOTS for path in root.rglob("*.html"))
    problems = []
    hosts = set()
    version_checks = 0

    for page in pages:
        text = page.read_text(encoding="utf-8")
        rel = page.relative_to(ROOT)
        site_root = None
        for root in SITE_ROOTS:
            if root in page.parents:
                site_root = root
                break
        if site_root is None:
            problems.append(f"{rel}: not inside a known site root")
            continue

        tokens = re.findall(r"@@\w+@@", text)
        if tokens:
            problems.append(f"{rel}: unsubstituted token(s) {sorted(set(tokens))}")

        for match in ABSOLUTE_URL.finditer(text):
            host = match.group(1).split("/")[2].split(":")[0]
            hosts.add(host)
            if "dmessage" in host:
                problems.append(f"{rel}: forbidden domain typo in {host}")
            elif host not in allowed:
                problems.append(f"{rel}: host not allowed: {host}")

        for match in ASSET_REF.finditer(text):
            url_path, version = match.group(1), match.group(2)
            name = Path(url_path).name
            if name in VERSIONED and not version:
                problems.append(f"{rel}: {url_path} missing ?v=")
                continue
            if not version:
                continue
            asset = site_root / url_path.lstrip("/")
            if not asset.is_file():
                problems.append(f"{rel}: missing asset {url_path}")
                continue
            actual = md5_prefix(asset)
            version_checks += 1
            if version != actual:
                problems.append(
                    f"{rel}: {url_path} ?v={version} but md5={actual}"
                )

    print(f"zone: {zone}")
    print(f"allowed: {', '.join(sorted(allowed))}")
    print(f"pages checked: {len(pages)}; hosts: {', '.join(sorted(hosts))}")
    print(f"asset versions checked: {version_checks}")
    if problems:
        for problem in problems:
            print(f"FAIL {problem}", file=sys.stderr)
        return 1
    print("OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
