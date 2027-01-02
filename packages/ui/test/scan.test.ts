import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { PlatformAdapter, PermissionState } from "@keel/contracts";

import {
  SCAN_FAILED_PHASE,
  SCAN_FRAME_MAX_PX,
  SCAN_FRAME_MIN_PX,
  SCAN_SUSPENDED_PHASE,
  SCAN_HINT_MIN_PX,
  SCAN_REENTER_DELAY_MS,
  SCAN_START_TIMEOUT_MS,
  SCAN_STOP_TIMEOUT_MS,
  SCAN_VERTICAL_RESERVE_PX,
  createScanPresence,
  decideFrame,
  normalizeScanText,
  noteScanPresence,
  readFrame,
  resetScanPresence,
  runScanStart,
  scanEntryAvailable,
  scanFlowActive,
  scanFrameSize,
  scanLayout,
  scanPermissionRoute,
  scanRequestOutcome,
  scanResumeDecision,
  scanSuspendPlan,
  shouldAnnounceMultiple,
  waitForScanStop,
} from "../src/scan.ts";
import type { VaultCoreClient } from "../src/types.ts";

const source = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");

const newChat = source("../src/NewChatScreen.tsx");
const overlay = source("../src/ScanOverlay.tsx");
const keelApp = source("../src/KeelApp.tsx");
const styles = source("../src/styles.css");

function slice(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = text.indexOf(end, from + start.length);
  assert.ok(to > from, `${end} follows ${start}`);
  return text.slice(from, to);
}

const ADDRESS_LOWER = "kl1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
const OTHER_LOWER = "kl1zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";

function adapter(overrides: Partial<PlatformAdapter>): PlatformAdapter {
  return { kind: "ios", ...overrides } as unknown as PlatformAdapter;
}

function validatingCore(): Pick<VaultCoreClient, "addressValidate"> {
  return {
    addressValidate: async ({ address }) => {
      const value = address.toLowerCase();
      if (value === ADDRESS_LOWER || value === OTHER_LOWER) {
        return { valid: true, canonical: value };
      }
      return { valid: false, canonical: null };
    },
  };
}

function permission(
  overrides: Partial<PermissionState> & Pick<PermissionState, "kind">,
): PermissionState {
  return {
    status: "notDetermined",
    supported: true,
    canRequest: true,
    ...overrides,
  };
}

test("the Scan QR entry is hidden when the shell cannot scan", async () => {
  const core = validatingCore();
  // Desktop shells and the dev adapter simply omit the member.
  assert.equal(await scanEntryAvailable(adapter({}), core), false);
  assert.equal(
    await scanEntryAvailable(adapter({ scanSupported: async () => false }), core),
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
      core,
    ),
    false,
  );
});

test("the entry also needs the kernel address check", async () => {
  const platform = adapter({ scanSupported: async () => true });
  assert.equal(await scanEntryAvailable(platform, {}), false);
  assert.equal(
    await scanEntryAvailable(platform, {
      addressValidate: async () => {
        throw new Error("unused");
      },
    }),
    true,
  );
});

test("the Scan QR entry appears only on a true capability answer", async () => {
  assert.equal(
    await scanEntryAvailable(
      adapter({ scanSupported: async () => true }),
      validatingCore(),
    ),
    true,
  );
});

test("Paste button is removed; Scan QR gets its own row below Continue", () => {
  assert.doesNotMatch(newChat, /new-chat-actions/);
  assert.doesNotMatch(newChat, /t\.newChat\.paste/);
  assert.doesNotMatch(styles, /\.new-chat-actions/);
  const scan = newChat.indexOf("t.newChat.scan}");
  const nextAt = newChat.indexOf("new-chat-next");
  assert.ok(nextAt > 0 && scan > nextAt, "Scan QR renders below the Next button");
  assert.match(newChat, /\{scanEntry \? \(/, "Scan is gated on capability");
  assert.match(
    newChat,
    /className="new-chat-scan"/,
    "Scan QR is a standalone full-width row",
  );
  assert.match(
    newChat,
    /className="new-chat-scan-title">\{t\.newChat\.scan\}/,
    "the scan row shows the title",
  );
  assert.match(
    newChat,
    /className="new-chat-scan-sub">\s*\{t\.newChat\.scanSubtitle\}/,
    "the scan row shows the subtitle",
  );
  assert.match(
    newChat,
    /className="new-chat-scan-icon"[\s\S]{0,80}<ScanFrameIcon \/>/,
    "the scan row carries a leading scan icon",
  );
  assert.match(
    newChat,
    /className="new-chat-scan-chevron"/,
    "the scan row carries a trailing chevron",
  );
  assert.match(
    newChat,
    /onScanRequest\?\.\(\)/,
    "the entry asks the app root for the overlay instead of mounting it",
  );
  assert.doesNotMatch(newChat, /ScanOverlay/, "the page tree never hosts the layer");
  assert.match(
    styles,
    /\.new-chat-scan \{[^}]*display: flex;[^}]*gap: 8px;[^}]*width: 100%;[^}]*min-height: 80px;[^}]*margin: 8px 0 32px;[^}]*padding: 18px 14px 18px 10px;/,
  );

  // A scan fills the address and stays on Step 1; it never advances by itself.
  const scanEffectAt = newChat.indexOf("if (scannedAddress === null)");
  const scanEffectEnd = newChat.indexOf("}, [scannedAddress", scanEffectAt);
  assert.ok(scanEffectAt > 0 && scanEffectEnd > scanEffectAt);
  const scanEffect = newChat.slice(scanEffectAt, scanEffectEnd);
  assert.match(scanEffect, /setAddress\(scannedAddress\)/);
  assert.match(scanEffect, /setStep\(1\)/);
  assert.doesNotMatch(scanEffect, /goNext|setStep\(2\)/);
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

test("the overlay re-reads viewport and insets and binds layout.frame", () => {
  assert.deepEqual(
    [375, 390, 360].map((height) =>
      scanFrameSize(height, { top: 0, bottom: 21 }),
    ),
    [184, 199, 169],
    "the three landscape frame tiers stay pinned",
  );
  const measure = slice(
    overlay,
    "const measure = () => {",
    "// Backgrounding keeps the overlay",
  );
  assert.match(
    measure,
    /setViewport\(\{ width: window\.innerWidth, height: window\.innerHeight \}\);/,
  );
  assert.match(measure, /window\.addEventListener\("resize", measure\);/);
  assert.match(
    measure,
    /const unsubscribe = platform\.subscribeSafeAreaInsets\(measure\);/,
  );
  assert.match(measure, /window\.removeEventListener\("resize", measure\);/);
  assert.match(measure, /unsubscribe\(\);/);
  assert.match(
    overlay,
    /const layout = scanLayout\(viewport, platform\.getSafeAreaInsets\(\)\);/,
  );
  assert.match(
    overlay,
    /style=\{\{ width: layout\.frame, height: layout\.frame \}\}/,
  );
});

function mediaBlock(css: string, marker: string): string {
  const markerAt = css.indexOf(marker);
  assert.ok(markerAt >= 0, `${marker} exists`);
  const open = css.indexOf("{", markerAt);
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") {
      depth += 1;
    } else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return css.slice(open + 1, index);
      }
    }
  }
  assert.fail(`${marker} is closed`);
}

test("short viewports lift the torch out of the stage flow", () => {
  // The frame formula itself is untouched: 240/160/170 and the landscape
  // tiers stay pinned.
  assert.equal(SCAN_FRAME_MAX_PX, 240);
  assert.equal(SCAN_FRAME_MIN_PX, 160);
  assert.equal(SCAN_VERTICAL_RESERVE_PX, 170);

  const short = mediaBlock(styles, "@media (max-height: 600px)");
  assert.match(short, /\.scan-stage \{[^}]*gap: 12px;/);
  assert.doesNotMatch(
    short,
    /\.scan-(top|close)\s*\{/,
    "top-bar hit testing is a base rule shared by landscape and short viewports",
  );
  const torch = /\.scan-torch \{[^}]*\}/.exec(short);
  assert.ok(torch, "the short viewport positions the torch");
  assert.match(torch[0], /position: fixed;/);
  assert.match(
    torch[0],
    /top: calc\(env\(safe-area-inset-top, 0px\) \+ 4px\);/,
  );
  assert.match(
    torch[0],
    /right: calc\(env\(safe-area-inset-right, 0px\) \+ 12px\);/,
  );
  assert.match(torch[0], /margin-top: 0;/);
  assert.match(torch[0], /width: 44px;/);
  assert.match(torch[0], /height: 44px;/);
  assert.match(short, /\.scan-torch svg \{[^}]*width: 20px;[^}]*height: 20px;/);
  assert.doesNotMatch(
    short,
    /white-space:\s*nowrap/,
    "a narrow short portrait hint must still wrap",
  );
  assert.doesNotMatch(
    short,
    /\.scan-frame\s*\{/,
    "the short viewport must not change the frame",
  );

  // The top bar lets touches through in every viewport so the fixed torch in
  // both landscape and short viewports is not blocked; only close is active.
  const baseTop = /\.scan-top \{[^}]*\}/.exec(styles);
  assert.ok(baseTop);
  assert.match(baseTop[0], /pointer-events: none;/);
  const baseClose = /\.scan-close \{[^}]*\}/.exec(styles);
  assert.ok(baseClose);
  assert.match(baseClose[0], /pointer-events: auto;/);
  const closeHit = /\.scan-close::after \{[^}]*\}/.exec(styles);
  assert.ok(closeHit);
  assert.match(closeHit[0], /inset: -6px;/);
  // Normal portrait rules keep the torch in the stage flow; landscape keeps
  // its own no-wrap hint and fixed torch.
  const baseStage = /\.scan-stage \{[^}]*\}/.exec(styles);
  assert.ok(baseStage);
  assert.match(baseStage[0], /gap: 24px;/);
  const baseTorch = /\.scan-torch \{[^}]*\}/.exec(styles);
  assert.ok(baseTorch);
  assert.match(baseTorch[0], /margin-top: 4px;/);
  assert.match(baseTorch[0], /width: 56px;/);
  assert.match(baseTorch[0], /height: 56px;/);
  assert.doesNotMatch(baseTorch[0], /position: fixed;/);
  const landscape = mediaBlock(styles, "@media (orientation: landscape)");
  assert.match(landscape, /\.scan-hint \{[^}]*white-space: nowrap;/);
  assert.match(landscape, /\.scan-torch \{[^}]*position: fixed;/);

  // 412x458 emulator geometry: with the torch out of flow, the available
  // stage (frame + one gap + hint) fits with room for a wrapped hint.
  const layout = scanLayout({ width: 412, height: 458 }, { top: 57, bottom: 0 });
  assert.equal(layout.frame, 231);
  assert.equal(layout.showHint, true);
  const observedStageHeight = 313.29;
  const hintLine = 14 * 1.4;
  assert.ok(
    layout.frame + 12 + hintLine <= observedStageHeight,
    "single-line hint fits the short stage",
  );
  assert.ok(
    layout.frame + 12 + hintLine * 2 <= observedStageHeight,
    "a wrapped hint still fits the short stage",
  );

  // Worst-case boundary: header = close 32 + safe top, manual row = 44 + 12 +
  // safe bottom. 521/top57/bottom15 and the ~568px worst portrait case
  // (top59/bottom34 + double-line hint) still overflow in the old in-flow
  // layout; the media threshold must cover them while normal 412x915 does not
  // match.
  const shortLimit = Number(
    /@media \(max-height: (\d+)px\)/.exec(styles)?.[1],
  );
  const worstHint = hintLine * 2;
  const worstInFlow =
    240 + worstHint + 24 * 2 + 56 + 4;
  const worstCritical =
    Math.max(56, 59 + 32) + 44 + 12 + 34 + worstInFlow;
  assert.equal(shortLimit, 600);
  assert.ok(
    shortLimit >= worstCritical,
    `threshold ${shortLimit} covers worst in-flow overflow ${worstCritical}`,
  );
  assert.ok(915 > shortLimit, "normal 412x915 stays outside short media");

  const bobCase = scanLayout({ width: 412, height: 521 }, { top: 57, bottom: 15 });
  assert.equal(bobCase.frame, 240);
  assert.equal(bobCase.showHint, true);
  const bobStage = 521 - Math.max(56, 57 + 32) - 44 - 12 - 15;
  assert.ok(
    bobCase.frame + 12 + worstHint <= bobStage,
    "521/top57/bottom15 fits with the torch out of flow",
  );
  assert.ok(
    bobCase.frame + worstHint + 24 * 2 + 56 + 4 > bobStage,
    "521/top57/bottom15 would overflow in the old in-flow layout",
  );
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
  // The torch is a labelled toggle exposing its on/off state.
  assert.match(overlay, /aria-pressed=\{torchOn\}/);
  assert.match(
    overlay,
    /aria-label=\{torchOn \? t\.scan\.torchOff : t\.scan\.torchOn\}/,
    "the torch label states what the tap will do",
  );
});

test("the layer mounts at the app root and lets the camera through", () => {
  assert.match(keelApp, /<ScanOverlay/);
  assert.match(keelApp, /classList\.add\("scanning"\)/);
  assert.match(keelApp, /classList\.remove\("scanning"\)/);
  assert.match(styles, /html\.scanning body \{[^}]*background: transparent;/);
  assert.match(
    styles,
    /html\.scanning \.app-tabs,\s*html\.scanning \.tabbar \{[^}]*visibility: hidden;/,
  );
  assert.match(
    styles,
    /html\.scanning \.app-tabs,\s*html\.scanning \.tabbar \{[^}]*pointer-events: none;/,
  );
});

test("scanning clears nested page and overlay backgrounds and pseudo bars", () => {
  const cleaned = styles.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Array<{ selectors: string[]; body: string }> = [];
  for (const match of cleaned.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1]
      .split(",")
      .map((selector) => selector.trim().replace(/\s+/g, " "))
      .filter((selector) => selector.length > 0);
    rules.push({ selectors, body: match[2] });
  }
  type Specificity = [number, number, number];
  const compareSpecificity = (a: Specificity, b: Specificity): number =>
    a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const specificityOf = (selector: string): Specificity => {
    const spec: Specificity = [0, 0, 0];
    let rest = selector.replace(
      /:has\(([^()]*)\)/g,
      (_all, inner: string) => {
        const candidates = inner
          .split(",")
          .map((part) => specificityOf(part.trim()));
        candidates.sort(compareSpecificity);
        const best: Specificity =
          candidates[candidates.length - 1] ?? [0, 0, 0];
        spec[0] += best[0];
        spec[1] += best[1];
        spec[2] += best[2];
        return "";
      },
    );
    rest = rest.replace(/#[\w-]+/g, () => {
      spec[0] += 1;
      return "";
    });
    rest = rest.replace(/\.[\w-]+/g, () => {
      spec[1] += 1;
      return "";
    });
    rest = rest.replace(/\[[^\]]+\]/g, () => {
      spec[1] += 1;
      return "";
    });
    rest = rest.replace(/::[\w-]+/g, () => {
      spec[2] += 1;
      return "";
    });
    rest = rest.replace(/:[\w-]+(?:\([^)]*\))?/g, () => {
      spec[1] += 1;
      return "";
    });
    rest = rest.replace(/\b[a-zA-Z][\w-]*\b/g, () => {
      spec[2] += 1;
      return "";
    });
    return spec;
  };
  const hasDeclaration = (
    selector: string,
    pattern: RegExp,
  ): boolean =>
    rules.some(
      (rule) =>
        rule.selectors.includes(selector) && pattern.test(rule.body),
    );
  const declarationFor = (
    selector: string,
    property: string,
  ): { value: string; important: boolean } | null => {
    for (const rule of rules) {
      if (!rule.selectors.includes(selector)) {
        continue;
      }
      const match = new RegExp(
        `(?:^|;)\\s*${property}\\s*:\\s*([^;]+);?`,
      ).exec(rule.body);
      if (match) {
        const raw = match[1].trim();
        return {
          value: raw.replace(/\s*!important\s*$/i, "").trim(),
          important: /!\s*important\s*$/i.test(raw),
        };
      }
    }
    return null;
  };

  // Full-screen wrappers must not paint over the native camera preview.
  for (const selector of [
    "html.scanning .keel-app",
    "html.scanning .keel-app:has(.my-info-page)",
    "html.scanning .tab-overlay",
    "html.scanning .page",
  ]) {
    assert.ok(
      hasDeclaration(
        selector,
        /background:\s*transparent\s*!important\s*;/,
      ),
      `${selector} clears its background with !important`,
    );
  }

  // The safe-area pseudo bars are removed entirely while scanning, including
  // the bottom bar whose base selector is more specific than the reset.
  const basePseudoBars: Record<string, string> = {
    "html.scanning .keel-app::before": ".keel-app:has(.app-tabs)::before",
    "html.scanning .keel-app::after":
      ".keel-app:has(.tab-panels + .tabbar)::after",
  };
  for (const [selector, baseSelector] of Object.entries(basePseudoBars)) {
    assert.ok(
      hasDeclaration(selector, /content:\s*none\s*!important\s*;/),
      `${selector} removes the pseudo bar with !important`,
    );
    const reset = declarationFor(selector, "content");
    assert.ok(reset, `${selector} has a content declaration`);
    assert.equal(reset.value, "none");
    assert.equal(reset.important, true);
    const base = declarationFor(baseSelector, "content");
    assert.ok(base, `${baseSelector} has a content declaration`);
    assert.equal(base.value, '""');
    assert.equal(base.important, false);
    assert.ok(
      reset.important ||
        compareSpecificity(
          specificityOf(selector),
          specificityOf(baseSelector),
        ) >= 0,
      `${selector} wins over ${baseSelector}`,
    );
  }
  assert.ok(
    compareSpecificity(
      specificityOf("html.scanning .keel-app::after"),
      specificityOf(".keel-app:has(.tab-panels + .tabbar)::after"),
    ) < 0,
    "the base bottom safe-area bar is more specific than the scanning reset",
  );
  assert.ok(
    compareSpecificity(
      specificityOf("html.scanning .keel-app::before"),
      specificityOf(".keel-app:has(.app-tabs)::before"),
    ) > 0,
    "the scanning top bar reset is more specific than the base top bar",
  );

  // The scanning resets follow the base opaque rules so the cascade keeps
  // them transparent on every theme.
  const scanningAt = cleaned.indexOf("html.scanning .keel-app,");
  assert.ok(scanningAt >= 0);
  assert.ok(
    scanningAt >
      cleaned.indexOf(".keel-app:has(.app-tabs)::before,"),
    "scanning background reset follows the base tab-shell bars",
  );
  assert.ok(
    scanningAt > cleaned.indexOf(".keel-app:has(.my-info-page) {"),
    "scanning background reset follows the share-address background",
  );
  assert.ok(
    scanningAt > cleaned.indexOf(".tab-overlay {"),
    "scanning background reset follows the tab-overlay background",
  );
});

test("the manual row reads the effective safe area; export actions leave it to the shell", () => {
  const manual = /\.scan-manual \{[^}]*\}/.exec(styles);
  assert.ok(manual, ".scan-manual exists");
  assert.match(manual[0], /calc\(12px \+ var\(--keel-safe-bottom, 0px\)\)/);
  assert.doesNotMatch(manual[0], /--keel-(env|nav-safe)-/);
  const actions = /\.export-actions \{[^}]*\}/.exec(styles);
  assert.ok(actions, ".export-actions exists");
  assert.match(actions[0], /padding: 12px 16px 16px;/);
  assert.doesNotMatch(actions[0], /--keel-(env|nav-safe|safe)-/);
});

test("leaving the visible state stops the camera before anything else", () => {
  assert.match(keelApp, /platform\.scanStop\?\.\(\)/);
  assert.match(keelApp, /scanWasVisible/);
  assert.match(keelApp, /\(\) => \(\) => stopScan\(\)/);
});

test("payload cleaning strips space, the scheme and one trailing slash", () => {
  assert.equal(normalizeScanText("  KL1ABC  "), "KL1ABC");
  assert.equal(normalizeScanText("keel://KL1ABC"), "KL1ABC");
  assert.equal(normalizeScanText("KEEL://KL1ABC/"), "KL1ABC");
  assert.equal(normalizeScanText("Kl1ABC"), "Kl1ABC");
  // Only one trailing slash belongs to the link form.
  assert.equal(normalizeScanText("keel://KL1ABC//"), "KL1ABC/");
});

test("a frame is judged as a whole before anything is accepted", () => {
  // Two write-ups of one address are one canonical, so it is accepted.
  assert.deepEqual(
    decideFrame(
      [
        { payload: "kl1aa", canonical: ADDRESS_LOWER },
        { payload: "keel://kl1aa", canonical: ADDRESS_LOWER },
      ],
      null,
    ),
    { kind: "accepted", canonical: ADDRESS_LOWER },
  );
  // Two distinct addresses never let the UI pick one.
  assert.deepEqual(
    decideFrame(
      [
        { payload: "kl1aa", canonical: ADDRESS_LOWER },
        { payload: "kl1bb", canonical: OTHER_LOWER },
      ],
      null,
    ),
    { kind: "multiple" },
  );
  // One valid plus non-Keel codes still accepts the valid one.
  assert.deepEqual(
    decideFrame(
      [
        { payload: "https://example.com", canonical: null },
        { payload: "kl1aa", canonical: ADDRESS_LOWER },
      ],
      null,
    ),
    { kind: "accepted", canonical: ADDRESS_LOWER },
  );
  // The device's own address only prompts.
  assert.deepEqual(
    decideFrame([{ payload: "kl1aa", canonical: ADDRESS_LOWER }], ADDRESS_LOWER),
    { kind: "own" },
  );
  // Nothing decodable at all.
  assert.deepEqual(decideFrame([], null), { kind: "empty" });
  // A kl1-shaped payload that failed to verify is a checksum problem.
  assert.deepEqual(
    decideFrame([{ payload: "KL1BROKEN", canonical: null }], null),
    { kind: "rejected", notice: "badChecksum" },
  );
  assert.deepEqual(
    decideFrame([{ payload: "WIFI:guest", canonical: null }], null),
    { kind: "rejected", notice: "notKeel" },
  );
});

test("validation runs through the kernel, never locally", async () => {
  const core = validatingCore();
  const frame = await readFrame(core, [
    `  keel://${ADDRESS_LOWER.toUpperCase()}/ `,
    "WIFI:guest",
  ]);
  assert.deepEqual(frame, [
    {
      payload: `keel://${ADDRESS_LOWER.toUpperCase()}/`,
      canonical: ADDRESS_LOWER,
    },
    { payload: "WIFI:guest", canonical: null },
  ]);
  // A throwing check is a refused code, not an exception path.
  const failing = await readFrame(
    {
      addressValidate: async () => {
        throw new Error("boom");
      },
    },
    ["kl1something"],
  );
  assert.equal(failing[0].canonical, null);
});

test("a code prompts once until it has left for the re-entry window", () => {
  const presence = createScanPresence();
  const payload = "kl1aa";
  assert.deepEqual(noteScanPresence(presence, [payload], 1000), [payload]);
  // Still in view: no repeat.
  assert.deepEqual(noteScanPresence(presence, [payload], 1400), []);
  // Leaves…
  assert.deepEqual(noteScanPresence(presence, [], 2000), []);
  // …and comes back inside the window: still no repeat.
  assert.deepEqual(
    noteScanPresence(presence, [payload], 2000 + SCAN_REENTER_DELAY_MS - 1),
    [],
  );
  // Leaves again and returns after the window: prompts again.
  assert.deepEqual(noteScanPresence(presence, [], 4000), []);
  assert.deepEqual(
    noteScanPresence(presence, [payload], 4000 + SCAN_REENTER_DELAY_MS),
    [payload],
  );
  resetScanPresence(presence);
  assert.deepEqual(noteScanPresence(presence, [payload], 9000), [payload]);
});

test("permission reads route to the one legal next step", () => {
  assert.equal(scanPermissionRoute(null), "error");
  assert.equal(
    scanPermissionRoute(permission({ kind: "camera", status: "granted" })),
    "start",
  );
  assert.equal(
    scanPermissionRoute(
      permission({ kind: "camera", status: "notDetermined", canRequest: true }),
    ),
    "request",
  );
  assert.equal(
    scanPermissionRoute(
      permission({ kind: "camera", status: "notDetermined", canRequest: false }),
    ),
    "blocked",
  );
  for (const status of ["denied", "restricted", "limited"] as const) {
    assert.equal(
      scanPermissionRoute(permission({ kind: "camera", status })),
      "blocked",
    );
  }
  assert.equal(
    scanPermissionRoute(permission({ kind: "camera", status: "unknown" })),
    "error",
  );
  assert.equal(
    scanPermissionRoute(permission({ kind: "camera", supported: false })),
    "unavailable",
  );
});

test("an error retry rereads and may request exactly once", () => {
  // Try again re-runs the read; an undecided permission then takes the one
  // prompt path, which is the only route that calls requestPermission.
  assert.equal(
    scanPermissionRoute(
      permission({ kind: "camera", status: "notDetermined", canRequest: true }),
    ),
    "request",
  );
  // The prompt itself must answer, or the screen lands on the error card
  // rather than prompting again.
  assert.equal(
    scanRequestOutcome(
      permission({ kind: "camera", status: "notDetermined", canRequest: true }),
    ),
    "error",
  );
  assert.equal(
    scanRequestOutcome(permission({ kind: "camera", status: "granted" })),
    "start",
  );
  assert.equal(
    scanRequestOutcome(permission({ kind: "camera", status: "denied" })),
    "blocked",
  );
});

test("a refused start and a failure event share one card", async () => {
  let stopped = 0;
  const stop = async () => {
    stopped += 1;
  };
  // Path 1, behavioural: scanStart settles false — the bounded start stops
  // and reports the failure.
  const refused = await runScanStart(async () => false, stop);
  assert.equal(refused, "failed");
  assert.equal(stopped, 1);
  assert.equal(SCAN_FAILED_PHASE.kind, "failed");

  // Path 2, wiring: the event subscription takes no branch — it must stop and
  // land on that same shared phase, so a future unknown kind fails closed by
  // construction rather than by a decision someone has to keep updating.
  const errorSubscription = overlay.slice(
    overlay.indexOf("subscribeScanError"),
    overlay.indexOf("const outcome = await runScanStart"),
  );
  // Limitation: this is a structural assertion standing in for a behavioural
  // one. It proves the subscription block has no kind branch and that stop and
  // the failure phase co-occur; it does not prove a runtime unknown kind lands
  // on the card. A behavioural case can arrive with the first rendering test.
  assert.match(errorSubscription, /stopSession\(\);/);
  assert.match(errorSubscription, /setPhase\(SCAN_FAILED_PHASE\);/);
  // No kind branch: the closed failure comes from the shape, and a future
  // "only setPhase, no stop" edit is caught here too.
  assert.doesNotMatch(errorSubscription, /payload\.kind/);
  assert.doesNotMatch(overlay, /setPhase\(\{ kind: "failed" \}\)/);
  assert.match(
    overlay,
    /onClick=\{\(\) => void startPreview\(\)\}/,
    "the card's retry only restarts the preview",
  );
  // The error card re-reads permission instead.
  assert.match(overlay, /onClick=\{\(\) => void readPermission\(\)\}/);
});

test("a start that never settles fails after the bound and stops", async () => {
  let stopped = 0;
  const outcome = await runScanStart(
    () => new Promise<boolean>(() => undefined),
    async () => {
      stopped += 1;
    },
    30,
  );
  assert.equal(outcome, "failed");
  assert.equal(stopped, 1);
  assert.equal(SCAN_START_TIMEOUT_MS, 8000);
});

test("every non-true start answer takes the stopped failure path", async () => {
  let stopped = 0;
  const stop = async () => {
    stopped += 1;
  };
  assert.equal(await runScanStart(async () => true, stop), "started");
  assert.equal(stopped, 0);
  assert.equal(await runScanStart(async () => false, stop), "failed");
  assert.equal(
    await runScanStart(
      async () => {
        throw new Error("boom");
      },
      stop,
    ),
    "failed",
  );
  // A shell without the member cannot start either.
  assert.equal(await runScanStart(undefined, stop), "failed");
  assert.equal(stopped, 3);
});

test("a start that answers true after the bound still fails exactly once", async () => {
  // The shell's halt_generation barrier owns the late install; the UI only
  // needs to have settled on the card and stopped exactly once.
  let stopped = 0;
  let answer: (value: boolean) => void = () => undefined;
  const outcome = await runScanStart(
    () =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
    async () => {
      stopped += 1;
    },
    20,
  );
  assert.equal(outcome, "failed");
  assert.equal(stopped, 1);
  // The late success is ignored: the race already settled and stopped.
  answer(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(stopped, 1);
});

test("a multi-code notice obeys the same re-entry window", () => {
  const presence = createScanPresence();
  const key = `${ADDRESS_LOWER}\n${OTHER_LOWER}`;
  const frame = ["kl1aa", "kl1bb"];
  const first = noteScanPresence(presence, frame, 1000);
  assert.equal(shouldAnnounceMultiple(first, key, ""), true);
  // A decode flicker clears the key like the component does…
  const leaving = noteScanPresence(presence, [], 1100);
  assert.equal(shouldAnnounceMultiple(leaving, key, ""), false);
  // …and the codes are back within 100 ms: no arrival, no repeat.
  const back = noteScanPresence(presence, frame, 1200);
  assert.deepEqual(back, []);
  assert.equal(shouldAnnounceMultiple(back, key, ""), false);
  // Gone longer than the window: the notice may fire again.
  noteScanPresence(presence, [], 3000);
  const again = noteScanPresence(presence, frame, 4500);
  assert.equal(shouldAnnounceMultiple(again, key, ""), true);
});


test("ordinary background parks a live scanner on suspended, never a failure card", () => {
  for (const kind of ["starting", "requesting", "previewing"] as const) {
    assert.equal(scanSuspendPlan(kind), "stop", kind);
  }
  for (const kind of [
    "blocked",
    "unavailable",
    "failed",
    "error",
    "suspended",
  ] as const) {
    assert.equal(scanSuspendPlan(kind), "keep", kind);
  }
  assert.equal(SCAN_SUSPENDED_PHASE.kind, "suspended");

  const suspend = slice(
    overlay,
    "const suspend = () => {",
    "const resume = () => {",
  );
  assert.match(suspend, /if \(suspendedRef\.current\) \{\s*return;\s*\}/);
  assert.match(
    suspend,
    /suspendedRef\.current = true;\s*restartDoneRef\.current = false;/,
  );
  assert.match(suspend, /scanSuspendPlan\(phaseRef\.current\.kind\)/);
  const planAt = suspend.indexOf("scanSuspendPlan(phaseRef.current.kind)");
  const parkAt = suspend.indexOf("setPhase(SCAN_SUSPENDED_PHASE);");
  const stopAt = suspend.indexOf(
    "const stopping = pendingStopRef.current ?? stopSession();",
  );
  assert.ok(planAt >= 0 && parkAt > planAt, "live phase is checked first");
  assert.ok(
    parkAt > 0 && stopAt > parkAt,
    "suspend parks on suspended synchronously before waiting for stop",
  );
  assert.match(
    suspend,
    /const stopping = pendingStopRef\.current \?\? stopSession\(\);/,
  );
  assert.match(suspend, /pendingStopRef\.current = stopping;/);
  assert.match(
    suspend,
    /void waitForScanStop\(stopping\)\.then\(\(\) => \{[\s\S]*?pendingStopRef\.current === stopping[\s\S]*?aliveRef\.current &&\s*suspendedRef\.current &&\s*lifecycleEpochRef\.current === epoch/,
  );
  assert.match(suspend, /setPhase\(SCAN_SUSPENDED_PHASE\);/);
  assert.doesNotMatch(
    suspend,
    /SCAN_FAILED_PHASE/,
    "ordinary background must never show the start-failed card",
  );
});

test("resume restarts once from suspend or retryable cards, but not unavailable", () => {
  for (const phaseKind of [
    "starting",
    "requesting",
    "previewing",
    "suspended",
  ] as const) {
    assert.equal(
      scanResumeDecision({ suspended: true, restartDone: false, phaseKind }),
      "restart",
      `D30/background restart for ${phaseKind}`,
    );
  }
  for (const phaseKind of ["failed", "blocked", "error"] as const) {
    for (const suspended of [false, true]) {
      assert.equal(
        scanResumeDecision({ suspended, restartDone: false, phaseKind }),
        "restart",
        `${phaseKind} keeps its existing resume recheck`,
      );
    }
  }
  // No suspend event means no restart of a live/previewing page.
  assert.equal(
    scanResumeDecision({
      suspended: false,
      restartDone: false,
      phaseKind: "previewing",
    }),
    "skip",
  );
  // Unavailable keeps its existing no-restart behavior even when marked.
  assert.equal(
    scanResumeDecision({
      suspended: true,
      restartDone: false,
      phaseKind: "unavailable",
    }),
    "skip",
  );
  // One automatic restart per foreground cycle, never a loop.
  for (const phaseKind of ["failed", "blocked", "error", "previewing"] as const) {
    assert.equal(
      scanResumeDecision({ suspended: true, restartDone: true, phaseKind }),
      "skip",
      phaseKind,
    );
  }

  const resume = slice(
    overlay,
    "const resume = () => {",
    "const stopState = platform.subscribeAppState",
  );
  assert.match(
    resume,
    /const wasSuspended = suspendedRef\.current;\s*suspendedRef\.current = false;/,
  );
  assert.match(
    resume,
    /scanResumeDecision\(\{\s*suspended: wasSuspended,\s*restartDone: restartDoneRef\.current,\s*phaseKind: phaseRef\.current\.kind,\s*\}\)/,
  );
  assert.match(resume, /if \(decision !== "restart"\) \{\s*return;\s*\}/);
  assert.match(
    resume,
    /restartDoneRef\.current = true;\s*const epoch = lifecycleEpochRef\.current \+ 1;\s*lifecycleEpochRef\.current = epoch;/,
  );
  assert.match(
    resume,
    /const pending = pendingStopRef\.current;\s*if \(pending === null\) \{\s*void readPermission\(\);\s*return;\s*\}/,
  );
  assert.match(
    resume,
    /void waitForScanStop\(pending\)\.then\(\(\) => \{[\s\S]*?if \(\s*!aliveRef\.current \|\|\s*suspendedRef\.current \|\|\s*lifecycleEpochRef\.current !== epoch\s*\) \{\s*return;\s*\}\s*void readPermission\(\);/,
  );
  assert.doesNotMatch(resume, /SCAN_FAILED_PHASE/);
});

test("late suspend stops and permission reads cannot override a resumed phase", () => {
  const start = slice(
    overlay,
    "const startPreview = useCallback",
    "const requestCamera = useCallback",
  );
  assert.match(
    start,
    /if \(!aliveRef\.current \|\| suspendedRef\.current\) \{\s*return;\s*\}/,
  );
  assert.match(start, /const flowEpoch = lifecycleEpochRef\.current;/);
  assert.match(
    start,
    /const live = \(\) =>\s*scanFlowActive\(\{[\s\S]*?alive: aliveRef\.current,[\s\S]*?suspended: suspendedRef\.current,[\s\S]*?flowEpoch,[\s\S]*?lifecycleEpoch: lifecycleEpochRef\.current,[\s\S]*?generation: generationRef\.current,[\s\S]*?flowGeneration: generation,[\s\S]*?\}\);/,
  );
  assert.match(
    start,
    /const stopFlow = async \(\): Promise<void> => \{\s*if \(!live\(\)\) \{\s*return;\s*\}\s*await stopSession\(\);\s*\};/,
    "an expired flow's stop cleanup must be a no-op",
  );
  assert.match(
    start,
    /const outcome = await runScanStart\(\s*platform\.scanStart\?\.bind\(platform\),\s*stopFlow,\s*\);/,
    "runScanStart must receive the flow-scoped stop, not the unguarded session stop",
  );
  assert.match(
    start,
    /if \(\s*aliveRef\.current &&\s*!suspendedRef\.current &&\s*lifecycleEpochRef\.current === flowEpoch\s*\) \{\s*setPhase\(SCAN_FAILED_PHASE\);/,
    "a stale start failure cannot flash the failure card while suspended",
  );

  for (const [from, to, label] of [
    [
      "const requestCamera = useCallback",
      "const readPermission = useCallback",
      "request",
    ],
    [
      "const readPermission = useCallback",
      "// Boot once",
      "read",
    ],
  ] as const) {
    const flow = slice(overlay, from, to);
    assert.match(flow, /const flowEpoch = lifecycleEpochRef\.current;/, label);
    assert.match(
      flow,
      /!aliveRef\.current \|\|\s*suspendedRef\.current \|\|\s*lifecycleEpochRef\.current !== flowEpoch \|\|\s*phaseRef\.current\.kind === "failed"/,
      label,
    );
  }
});

test("suspended renders no viewfinder and no failure card", () => {
  assert.match(overlay, /\) : phase\.kind === "suspended" \? null : \(/);
  const cardFns = overlay.slice(overlay.indexOf("function cardTitle"));
  assert.match(cardFns, /default:\s*return t\.scan\.title;/);
  assert.match(cardFns, /default:\s*return "";/);
  // The scanError path still fails closed to the shared failure phase.
  assert.match(
    overlay,
    /void stopSession\(\);\s*setPhase\(SCAN_FAILED_PHASE\);/,
  );
});


test("flow ownership rejects stale generations, epochs, suspended and dead flows", () => {
  const current = {
    alive: true,
    suspended: false,
    flowEpoch: 2,
    lifecycleEpoch: 2,
    generation: 5,
    flowGeneration: 5,
  };
  assert.equal(scanFlowActive(current), true);
  assert.equal(scanFlowActive({ ...current, alive: false }), false);
  assert.equal(scanFlowActive({ ...current, suspended: true }), false);
  assert.equal(
    scanFlowActive({ ...current, lifecycleEpoch: 3 }),
    false,
    "a resumed lifecycle must not be stopped by the old flow",
  );
  assert.equal(
    scanFlowActive({ ...current, generation: 6 }),
    false,
    "a newer flow owns the live session",
  );
  assert.equal(
    scanFlowActive({ ...current, flowGeneration: 4 }),
    false,
    "only the flow's own generation may stop",
  );
});

test("waiting for stop is bounded and turns rejection into a recoverable result", async () => {
  assert.ok(SCAN_STOP_TIMEOUT_MS >= 3000 && SCAN_STOP_TIMEOUT_MS <= 5000);
  assert.equal(await waitForScanStop(Promise.resolve(), 20), "settled");
  assert.equal(
    await waitForScanStop(Promise.reject(new Error("stop failed")), 20),
    "rejected",
    "a rejecting stop must settle as a result, not an unhandled rejection",
  );
  let settled = false;
  const never = new Promise<void>(() => {
    settled = true;
  });
  const started = Date.now();
  assert.equal(await waitForScanStop(never, 25), "timeout");
  assert.ok(settled);
  assert.ok(Date.now() - started >= 15);
});

test("stopSession contains unsubscriber and bridge failures", () => {
  const stop = slice(
    overlay,
    "const stopSession = useCallback",
    "const handleFrame = useCallback",
  );
  assert.match(
    stop,
    /const subscriptions = unsubscribeRef\.current;\s*unsubscribeRef\.current = \{\};/,
  );
  assert.match(
    stop,
    /try \{\s*subscriptions\.result\?\.\(\);\s*\} catch \{/,
  );
  assert.match(
    stop,
    /try \{\s*subscriptions\.error\?\.\(\);\s*\} catch \{/,
  );
  assert.match(
    stop,
    /try \{\s*await platform\.scanStop\?\.\(\);\s*\} catch \{/,
  );
  assert.match(stop, /const stoppingGeneration = generationRef\.current;/);
  assert.match(
    stop,
    /aliveRef\.current && generationRef\.current === stoppingGeneration/,
    "a late old stop cannot clear the new flow's torch",
  );
});
