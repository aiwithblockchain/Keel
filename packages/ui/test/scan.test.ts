import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { PlatformAdapter } from "@keel/contracts";

import {
  SCAN_FRAME_MAX_PX,
  SCAN_HINT_MIN_PX,
  scanEntryAvailable,
  scanFrameSize,
  scanLayout,
} from "../src/scan.ts";

const source = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");

const newChat = source("../src/NewChatScreen.tsx");
const overlay = source("../src/ScanOverlay.tsx");
const keelApp = source("../src/KeelApp.tsx");
const styles = source("../src/styles.css");

function adapter(overrides: Partial<PlatformAdapter>): PlatformAdapter {
  return { kind: "ios", ...overrides } as unknown as PlatformAdapter;
}

test("the Scan QR entry is hidden when the shell cannot scan", async () => {
  // Desktop shells and the dev adapter simply omit the member.
  assert.equal(await scanEntryAvailable(adapter({})), false);
  assert.equal(
    await scanEntryAvailable(
      adapter({ scanSupported: async () => false }),
    ),
    false,
  );
  // A capability probe that fails must hide the entry, not open a dead screen.
  assert.equal(
    await scanEntryAvailable(
      adapter({
        scanSupported: async () => {
          throw new Error("boom");
        },
      }),
    ),
    false,
  );
});

test("the Scan QR entry appears only on a true capability answer", async () => {
  assert.equal(
    await scanEntryAvailable(adapter({ scanSupported: async () => true })),
    true,
  );
});

test("the two entries stack full width with Paste first", () => {
  assert.match(newChat, /className="new-chat-actions"/);
  const paste = newChat.indexOf("t.newChat.paste}");
  const scan = newChat.indexOf("t.newChat.scan}");
  assert.ok(paste > 0 && scan > paste, "Paste renders before Scan QR");
  assert.match(
    newChat,
    /\{canPaste \|\| scanEntry \? \(/,
    "the entry block renders only when at least one action exists",
  );
  assert.match(newChat, /\{scanEntry \? \(/, "Scan is gated on capability");
  assert.match(
    newChat,
    /onScanRequest\?\.\(\)/,
    "the entry asks the app root for the overlay instead of mounting it",
  );
  assert.doesNotMatch(newChat, /ScanOverlay/, "the page tree never hosts the layer");
  assert.match(styles, /\.new-chat-actions \{[^}]*flex-direction: column;/);
  assert.match(styles, /\.new-chat-actions \{[^}]*gap: 8px;/);
  assert.match(styles, /\.new-chat-actions > button \{[^}]*min-height: 44px;/);
});

test("the viewfinder follows the available-height formula", () => {
  // iOS landscape expectations from the spec, safe bottom 21.
  assert.equal(scanFrameSize(375, { top: 0, bottom: 21 }), 184);
  assert.equal(scanFrameSize(390, { top: 0, bottom: 21 }), 199);
  assert.equal(scanFrameSize(360, { top: 0, bottom: 21 }), 169);
  // A tall portrait viewport caps at 240.
  assert.equal(scanFrameSize(646, { top: 47, bottom: 34 }), SCAN_FRAME_MAX_PX);
  // A very short viewport stops at the 160 floor.
  assert.equal(scanFrameSize(300, { top: 0, bottom: 0 }), 160);
});

test("the hint hides once the available height runs out", () => {
  const at = (height: number) =>
    scanLayout({ width: 800, height }, { top: 0, bottom: 21 });
  assert.equal(at(375).showHint, true);
  assert.equal(at(390).showHint, true);
  assert.equal(at(360).showHint, true);
  assert.equal(at(360).landscape, true);
  // 330 is exactly the last height that still shows the hint.
  assert.equal(at(SCAN_HINT_MIN_PX + 21 - 1).showHint, false);
  assert.equal(
    scanLayout({ width: 375, height: 812 }, { top: 47, bottom: 34 }).landscape,
    false,
  );
});

test("the overlay draws no background and stays under the lock layer", () => {
  const rule = /\.scan-screen \{[^}]*\}/.exec(styles);
  assert.ok(rule, ".scan-screen exists");
  assert.match(rule[0], /position: fixed;/);
  assert.match(rule[0], /z-index: 32;/);
  assert.match(rule[0], /background: transparent;/);
  assert.match(overlay, /className="scan-screen"/);
  assert.match(overlay, /aria-hidden="true"/, "the frame is decorative");
  assert.doesNotMatch(overlay, /<img|canvas|data:image/, "frames never reach JS");
  // Inert for now: disabled alone reads "unavailable"; aria-pressed would
  // announce a switch that cannot move.
  assert.match(overlay, /disabled/);
  assert.doesNotMatch(overlay, /aria-pressed=\{/);
});

test("the layer mounts at the app root and lets the camera through", () => {
  // Mounted beside the lock screen, not inside the tab page: the page and the
  // tab bar would paint over the native preview.
  assert.match(keelApp, /<ScanOverlay/);
  assert.match(keelApp, /classList\.add\("scanning"\)/);
  assert.match(keelApp, /classList\.remove\("scanning"\)/);
  assert.match(
    styles,
    /html\.scanning body \{[^}]*background: transparent;/,
  );
  // Hidden, not unmounted: the New form keeps its address and first message.
  assert.match(
    styles,
    /html\.scanning \.app-tabs,\s*html\.scanning \.tabbar \{[^}]*visibility: hidden;/,
  );
  assert.match(
    styles,
    /html\.scanning \.app-tabs,\s*html\.scanning \.tabbar \{[^}]*pointer-events: none;/,
  );
});

test("the manual row clears the shell-injected safe-area inset", () => {
  // iOS resolves env(safe-area-inset-bottom) to 0 inside this WebView; the
  // real value only arrives as --keel-safe-bottom. Fixed layers also escape
  // the root padding, so they take the largest of the three sources.
  const manual = /\.scan-manual \{[^}]*\}/.exec(styles);
  assert.ok(manual, ".scan-manual exists");
  assert.match(manual[0], /var\(--keel-safe-bottom, 0px\)/);
  assert.match(manual[0], /var\(--keel-nav-safe-bottom, 0px\)/);
  const actions = /\.export-actions \{[^}]*\}/.exec(styles);
  assert.ok(actions, ".export-actions exists");
  assert.match(actions[0], /var\(--keel-safe-bottom, 0px\)/);
});

test("leaving the visible state stops the camera before anything else", () => {
  // Lock-first: soft lock, hard lock and a wipe all flip `scanVisible`, and
  // the stop runs there; unmount stops too. Stale callbacks hit a closed layer.
  assert.match(keelApp, /platform\.scanStop\?\.\(\)/);
  assert.match(keelApp, /scanWasVisible/);
  assert.match(keelApp, /\(\) => \(\) => stopScan\(\)/);
});
