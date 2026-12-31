import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  BASELINE_SETTLE_MS,
  FOREGROUND_RESYNC_MS,
  KEYBOARD_MIN_INSET_PX,
  MOBILE_POINTER_QUERY,
  effectiveNavInset,
  keyboardOpenFor,
  nextKeyboardBaseline,
  shellViewportLayout,
  shouldAnchorViewport,
  viewportLayout,
} from "../src/viewport.ts";

const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);
const keelApp = readFileSync(
  new URL("../src/KeelApp.tsx", import.meta.url),
  "utf8",
);
const appTabs = readFileSync(
  new URL("../src/AppTabs.tsx", import.meta.url),
  "utf8",
);
const chatScreen = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);
const viewport = readFileSync(
  new URL("../src/viewport.ts", import.meta.url),
  "utf8",
);
const newChatScreen = readFileSync(
  new URL("../src/NewChatScreen.tsx", import.meta.url),
  "utf8",
);

test("the shell follows the visual viewport when the keyboard opens", () => {
  const closed = viewportLayout({
    layoutHeight: 852,
    visualHeight: 852,
    visualOffsetTop: 0,
  });
  assert.deepEqual(closed, { height: 852, offsetTop: 0, keyboardOpen: false });

  // iOS keeps the layout height and shrinks only the visual viewport.
  const open = viewportLayout({
    layoutHeight: 852,
    visualHeight: 502,
    visualOffsetTop: 0,
  });
  assert.equal(open.height, 502);
  assert.equal(open.keyboardOpen, true);
});

test("WebKit's visual-viewport pan is tracked, not fought", () => {
  const panned = viewportLayout({
    layoutHeight: 852,
    visualHeight: 502,
    visualOffsetTop: 136,
  });
  assert.equal(panned.height, 502);
  assert.equal(panned.offsetTop, 136);
});

test("the iOS keyboard is measured against clientHeight, not innerHeight", () => {
  // Probe on iPhone 402x874 (2026-12-13): with the keyboard open innerHeight
  // and visualViewport.height both drop to 478 while documentElement
  // .clientHeight stays 874. Using innerHeight as the layout height makes the
  // difference 478 - 478 = 0, so the keyboard class never turns on.
  const closed = viewportLayout({
    layoutHeight: 874,
    visualHeight: 874,
    visualOffsetTop: 0,
  });
  assert.deepEqual(closed, { height: 874, offsetTop: 0, keyboardOpen: false });

  const open = viewportLayout({
    layoutHeight: 874,
    visualHeight: 478,
    visualOffsetTop: 396,
  });
  assert.deepEqual(open, { height: 478, offsetTop: 396, keyboardOpen: true });

  assert.match(
    viewport,
    /layoutHeight: document\.documentElement\.clientHeight/,
    "the hook reads the stable layout height",
  );
  assert.doesNotMatch(
    viewport,
    /layoutHeight: window\.innerHeight/,
    "innerHeight shrinks with the keyboard, so it cannot be the layout height",
  );
});

test("an Android resize-mode keyboard is detected against the resting baseline", () => {
  // Probe on emulator-5554 (2026-12-13): adjustResize drops both clientHeight
  // and the visual viewport 915 -> 578, so the iOS gap stays 0. The resting
  // innerHeight baseline still sees the 337px drop.
  const resting = 915;
  assert.equal(
    keyboardOpenFor({
      layoutHeight: 578,
      visualHeight: 578,
      innerHeight: 578,
      baselineHeight: resting,
      coarsePointer: true,
    }),
    true,
  );
  assert.equal(
    keyboardOpenFor({
      layoutHeight: 915,
      visualHeight: 915,
      innerHeight: 915,
      baselineHeight: resting,
      coarsePointer: true,
    }),
    false,
  );
});

test("the iOS gap and the desktop gate keep their existing behaviour", () => {
  // iOS: clientHeight stays 874 while the visual viewport drops to 478.
  assert.equal(
    keyboardOpenFor({
      layoutHeight: 874,
      visualHeight: 478,
      innerHeight: 478,
      baselineHeight: 874,
      coarsePointer: true,
    }),
    true,
  );
  // Desktop chrome that looks like a keyboard never turns the class on.
  assert.equal(
    keyboardOpenFor({
      layoutHeight: 1376,
      visualHeight: 1206,
      innerHeight: 1206,
      baselineHeight: 1206,
      coarsePointer: false,
    }),
    false,
  );
});

test("the baseline follows a settled focus loss and rotates without one", () => {
  const opened = nextKeyboardBaseline({
    baselineHeight: 915,
    innerHeight: 578,
    editableFocused: true,
    sinceFocusLostMs: null,
  });
  assert.equal(opened, 915, "focusing an editor must not sample the shrunken height");
  const rotatedOpen = nextKeyboardBaseline({
    baselineHeight: opened,
    innerHeight: 520,
    editableFocused: true,
    sinceFocusLostMs: 800,
  });
  assert.equal(rotatedOpen, 915, "a rotation with the keyboard open keeps the baseline");
  // focusout: the IME is still closing and innerHeight is still 578. Sampling
  // it now would lock the baseline at the shrunken height and break the next
  // keyboard detection (tab hides on the lock screen would stop working).
  const justLost = nextKeyboardBaseline({
    baselineHeight: rotatedOpen,
    innerHeight: 578,
    editableFocused: false,
    sinceFocusLostMs: 40,
  });
  assert.equal(justLost, 915, "a focusout inside the settle window keeps the baseline");
  assert.equal(
    keyboardOpenFor({
      layoutHeight: 578,
      visualHeight: 578,
      innerHeight: 578,
      baselineHeight: justLost,
      coarsePointer: true,
    }),
    true,
    "refocusing right after a focusout still detects the keyboard",
  );
  const settled = nextKeyboardBaseline({
    baselineHeight: justLost,
    innerHeight: 915,
    editableFocused: false,
    sinceFocusLostMs: BASELINE_SETTLE_MS,
  });
  assert.equal(settled, 915, "after the settle window the resting height is adopted");
  const rotatedClosed = nextKeyboardBaseline({
    baselineHeight: settled,
    innerHeight: 520,
    editableFocused: false,
    sinceFocusLostMs: null,
  });
  assert.equal(rotatedClosed, 520, "a rotation without focus refreshes the baseline");
  // The sync schedules the settle sample on focusout and cancels it on focus.
  assert.match(viewport, /BASELINE_SETTLE_MS/);
  assert.match(viewport, /setTimeout\(apply, BASELINE_SETTLE_MS\)/);
  assert.match(viewport, /addEventListener\("focusin", onFocusIn\)/);
  assert.match(viewport, /addEventListener\("focusout", onFocusOut\)/);
});

test("the keyboard class hides the tab bar and keeps the keyboard spacing", () => {
  assert.match(
    styles,
    /html\.keel-keyboard-open \.keel-app \{[^}]*padding-bottom: 0;/,
  );
  assert.match(
    styles,
    /html\.keel-keyboard-open \.tabbar \{[^}]*display: none;/,
  );
  assert.match(
    styles,
    /html\.keel-keyboard-open \.content\.new-chat \{[^}]*padding-bottom: 24px/,
  );
  assert.match(
    styles,
    /html\.keel-keyboard-open \.content\.new-chat \{[^}]*scroll-padding-bottom: 24px/,
  );
});

test("desktop never anchors the shell to the visual viewport", () => {
  // Desktop WebKit also exposes visualViewport and can be shorter than the
  // layout viewport for unrelated reasons (probe: ih=1376, vvh=1206). Height
  // alone cannot tell that apart from an open keyboard, so a coarse pointer
  // gates the whole anchor.
  assert.equal(shouldAnchorViewport(true, false), false);
  assert.equal(shouldAnchorViewport(true, true), true);
  assert.equal(shouldAnchorViewport(false, true), false);
  // The desktop difference would still look like a keyboard to the height
  // rule; the gate, not a bigger threshold, is what keeps it off.
  assert.equal(
    viewportLayout({
      layoutHeight: 1376,
      visualHeight: 1206,
      visualOffsetTop: 0,
    }).keyboardOpen,
    true,
  );
  assert.equal(MOBILE_POINTER_QUERY, "(pointer: coarse)");
  assert.match(
    viewport,
    /if \(!viewport \|\| !shouldAnchorViewport\(true, coarse\)\) \{[\s\S]{0,400}removeProperty\("--keel-vv-height"\)[\s\S]{0,200}removeProperty\("--keel-vv-top"\)[\s\S]{0,200}classList\.remove\("keel-keyboard-open"\)[\s\S]{0,100}return;/,
  );
});

test("browser chrome changes do not count as a keyboard", () => {
  const chrome = viewportLayout({
    layoutHeight: 852,
    visualHeight: 852 - (KEYBOARD_MIN_INSET_PX - 1),
    visualOffsetTop: 0,
  });
  assert.equal(chrome.keyboardOpen, false);
  const keyboard = viewportLayout({
    layoutHeight: 852,
    visualHeight: 852 - KEYBOARD_MIN_INSET_PX,
    visualOffsetTop: 0,
  });
  assert.equal(keyboard.keyboardOpen, true);
});

test("a stale visual shrink without an editable focus falls back to the layout viewport", () => {
  // After Apple ID / AppStore.sync system sheets close, WebKit can leave the
  // visual viewport at the keyboard height without firing resize/focusout.
  // No web editor owns the keyboard here, so the shell must not stay clipped.
  const stale = shellViewportLayout({
    layoutHeight: 874,
    visualHeight: 478,
    visualOffsetTop: 396,
    innerHeight: 478,
    baselineHeight: 874,
    coarsePointer: true,
    editableFocused: false,
    sinceFocusLostMs: null,
  });
  assert.deepEqual(stale, {
    height: 874,
    offsetTop: 0,
    keyboardOpen: false,
    staleVisual: true,
  });
});

test("a real web keyboard still anchors the shell to the visual viewport", () => {
  const open = shellViewportLayout({
    layoutHeight: 874,
    visualHeight: 478,
    visualOffsetTop: 396,
    innerHeight: 478,
    baselineHeight: 874,
    coarsePointer: true,
    editableFocused: true,
    sinceFocusLostMs: null,
  });
  assert.deepEqual(open, {
    height: 478,
    offsetTop: 396,
    keyboardOpen: true,
    staleVisual: false,
  });
});

test("the focusout settle window keeps the visual keyboard until it expires", () => {
  const settling = shellViewportLayout({
    layoutHeight: 874,
    visualHeight: 478,
    visualOffsetTop: 396,
    innerHeight: 478,
    baselineHeight: 874,
    coarsePointer: true,
    editableFocused: false,
    sinceFocusLostMs: BASELINE_SETTLE_MS - 1,
  });
  assert.deepEqual(settling, {
    height: 478,
    offsetTop: 396,
    keyboardOpen: true,
    staleVisual: false,
  });
  const settled = shellViewportLayout({
    layoutHeight: 874,
    visualHeight: 478,
    visualOffsetTop: 396,
    innerHeight: 478,
    baselineHeight: 874,
    coarsePointer: true,
    editableFocused: false,
    sinceFocusLostMs: BASELINE_SETTLE_MS,
  });
  assert.deepEqual(settled, {
    height: 874,
    offsetTop: 0,
    keyboardOpen: false,
    staleVisual: true,
  });
});

test("Android adjustResize keeps its baseline-driven keyboard state", () => {
  const open = shellViewportLayout({
    layoutHeight: 578,
    visualHeight: 578,
    visualOffsetTop: 0,
    innerHeight: 578,
    baselineHeight: 915,
    coarsePointer: true,
    editableFocused: true,
    sinceFocusLostMs: null,
  });
  assert.deepEqual(open, {
    height: 578,
    offsetTop: 0,
    keyboardOpen: true,
    staleVisual: false,
  });
  const closed = shellViewportLayout({
    layoutHeight: 915,
    visualHeight: 915,
    visualOffsetTop: 0,
    innerHeight: 915,
    baselineHeight: 915,
    coarsePointer: true,
    editableFocused: false,
    sinceFocusLostMs: null,
  });
  assert.deepEqual(closed, {
    height: 915,
    offsetTop: 0,
    keyboardOpen: false,
    staleVisual: false,
  });
});

test("foreground recovery re-applies the layout immediately and after the resync delay", () => {
  assert.equal(FOREGROUND_RESYNC_MS, 300);
  assert.match(viewport, /subscribeAppState\(onAppState\)/);
  assert.match(
    viewport,
    /const onAppState = \(state: AppState\) => \{[\s\S]{0,160}if \(state !== "active"\) \{[\s\S]{0,80}return;[\s\S]{0,100}apply\(\);[\s\S]{0,120}foregroundTimer = window\.setTimeout\(apply, FOREGROUND_RESYNC_MS\);/,
  );
  assert.match(
    viewport,
    /clearTimeout\(foregroundTimer\);[\s\S]{0,120}stopAppState\?\.\(\);/,
  );
  assert.match(
    viewport,
    /root\.style\.setProperty\("--keel-vv-height", `\$\{layout\.height\}px`\);/,
  );
  assert.match(
    viewport,
    /root\.classList\.toggle\("keel-keyboard-open", layout\.keyboardOpen\);/,
  );
  // The stale branch feeds the layout viewport into the safe-bottom inset
  // computation so the navigation strip is not double-counted.
  assert.match(
    viewport,
    /writeSafeBottom\(\s*layout\.keyboardOpen,\s*layout\.staleVisual \? 0 : viewport\.offsetTop,\s*layout\.staleVisual \? layout\.height : viewport\.height,\s*\);/,
  );
});

test("a zero visual height falls back to the layout viewport", () => {
  assert.equal(
    viewportLayout({ layoutHeight: 700, visualHeight: 0, visualOffsetTop: 0 })
      .height,
    700,
  );
});

test("a hidden page keeps the CSS fallback instead of a zero-height shell", () => {
  assert.equal(
    viewportLayout({ layoutHeight: 0, visualHeight: 0, visualOffsetTop: 0 })
      .height,
    0,
  );
  assert.match(
    viewport,
    /if \(layout\.height <= 0\) \{\s*root\.style\.removeProperty\("--keel-vv-height"\);\s*root\.style\.removeProperty\("--keel-vv-top"\);\s*root\.classList\.remove\("keel-keyboard-open"\);\s*root\.style\.removeProperty\("--keel-nav-safe-bottom"\);\s*return;/,
    "a hidden page drops every override so the CSS fallback is consistent",
  );
  assert.match(viewport, /visibilitychange/);
  assert.match(viewport, /pageshow/);
});

test("the shell is fixed to the visual viewport, not 100dvh", () => {
  const app = styles.match(/\.keel-app \{[^}]*\}/);
  assert.ok(app);
  assert.match(app![0], /position: fixed/);
  assert.match(app![0], /top: var\(--keel-vv-top, 0px\)/);
  assert.match(app![0], /height: var\(--keel-vv-height, 100dvh\)/);
  assert.doesNotMatch(app![0], /height: 100dvh;/);
});

test("the open keyboard leaves exactly one bottom inset", () => {
  // Closed: :root combines the env and Android inputs into the single
  // effective variable, and the shell owns it once (top/right/left still read
  // env() inline); the bar adds only its own 5px pad.
  assert.match(
    styles,
    /\.keel-app \{[^}]*env\(safe-area-inset-top\)[^}]*env\(safe-area-inset-right\)/,
  );
  assert.match(
    styles,
    /\.keel-app \{[^}]*padding-bottom: var\(--keel-safe-bottom, 0px\);/,
  );
  const tabbar = styles.match(/^\.tabbar \{[^}]*\}/m);
  assert.ok(tabbar, "the base tab bar rule exists");
  assert.match(tabbar![0], /min-height: 58px;/);
  assert.match(tabbar![0], /padding: 5px 0;/);
  assert.doesNotMatch(
    tabbar![0].replace(/\/\*[\s\S]*?\*\//g, ""),
    /env\(safe-area-inset-/,
  );
  assert.doesNotMatch(
    tabbar![0].replace(/\/\*[\s\S]*?\*\//g, ""),
    /--keel-(env|nav-safe|safe)-/,
  );
  // Open: the shell already ends at the keyboard; no second inset.
  assert.match(
    styles,
    /html\.keel-keyboard-open \.keel-app \{[^}]*padding-bottom: 0;/,
  );
  assert.match(
    styles,
    /html\.keel-keyboard-open \.tabbar \{[^}]*display: none;/,
  );
});

test("KeelApp installs the viewport sync", () => {
  assert.match(keelApp, /useVisualViewportLayout\(platform\)/);
});

test("the tab bar stays after the panels, so it anchors to the shell bottom", () => {
  assert.match(styles, /\.app-tabs \{[^}]*flex-direction: column/);
  assert.match(styles, /\.tab-panels \{[^}]*flex: 1/);
  const panelsAt = appTabs.indexOf('className="tab-panels"');
  const barAt = appTabs.indexOf("{!desktop && !fullScreen ? tabbar : null}");
  assert.ok(panelsAt >= 0, "the mobile shell renders the panels");
  assert.ok(barAt > panelsAt, "the mobile tab bar follows the panels in flow");
});

test("the New page CTA clears the keyboard after the tab bar is hidden", () => {
  // The New page scrolls; Step 2's Send request is followed by its hint slot.
  assert.match(newChatScreen, /<div className="content new-chat"/);
  const ctaAt = newChatScreen.indexOf("className={`primary new-chat-send");
  const hintAt = newChatScreen.indexOf('id="keel-new-send-hint"', ctaAt);
  assert.ok(ctaAt >= 0 && hintAt > ctaAt);
  // Keyboard open: the tab bar is gone, the shell ends at the keyboard, so
  // only the normal 24px content spacing is needed and scroll-into-view keeps
  // the same clearance. No leftover tab-bar allowance.
  assert.match(
    styles,
    /html\.keel-keyboard-open \.tabbar \{[^}]*display: none;/,
  );
  assert.match(
    styles,
    /html\.keel-keyboard-open \.content\.new-chat \{[^}]*padding-bottom: 24px/,
  );
  assert.match(
    styles,
    /html\.keel-keyboard-open \.content\.new-chat \{[^}]*scroll-padding-bottom: 24px/,
  );
  assert.doesNotMatch(styles, /calc\(24px \+ 66px\)/);
  // Closed-keyboard spacing and the in-flow layout stay as they were.
  assert.match(styles, /\.content \{[^}]*padding: 16px 16px 24px/);
});

test("a max-height composer plus the near-limit hint cannot add a bottom band", () => {
  // The hint is an in-flow child of the composer (prototype .compose-hint),
  // so it pushes the row up instead of overlapping it, and neither is an
  // overlay pinned to a viewport that could be larger than the visible area.
  const composerAt = chatScreen.indexOf('<div className="composer">');
  const hintAt = chatScreen.indexOf("compose-hint");
  assert.ok(composerAt >= 0 && hintAt > composerAt);
  assert.match(styles, /\.composer-input \{[^}]*max-height: 132px/s);
  assert.match(styles, /\.composer-input \{[^}]*overflow-y: auto/s);
  for (const selector of [".composer", ".compose-hint"]) {
    const rule = styles.match(new RegExp(`\\${selector} \\{[^}]*\\}`));
    assert.ok(rule, `${selector} must have a base rule`);
    assert.doesNotMatch(rule![0], /position: (fixed|absolute)/);
  }
});

test("the three-button inset subtracts the hidden chrome band", () => {
  // The window rests at 800px but the visual viewport only reaches 752: the
  // bottom 48px (navigation bar) is already outside what the shell shows.
  assert.equal(
    effectiveNavInset({
      keyboardOpen: false,
      rawInsetPx: 48,
      viewHeightPx: 800,
      visualOffsetTop: 0,
      visualHeight: 752,
    }),
    0,
  );
});

test("a full-height visual viewport keeps the whole raw inset", () => {
  // Gesture navigation: the visual viewport fills the window, so the raw
  // inset is still under the shell and must be reserved.
  assert.equal(
    effectiveNavInset({
      keyboardOpen: false,
      rawInsetPx: 48,
      viewHeightPx: 800,
      visualOffsetTop: 0,
      visualHeight: 800,
    }),
    48,
  );
});

test("an open keyboard needs no separate navigation inset", () => {
  assert.equal(
    effectiveNavInset({
      keyboardOpen: true,
      rawInsetPx: 48,
      viewHeightPx: 800,
      visualOffsetTop: 0,
      visualHeight: 500,
    }),
    0,
  );
});

test("a missing view height falls back to the raw inset", () => {
  assert.equal(
    effectiveNavInset({
      keyboardOpen: false,
      rawInsetPx: 48,
      viewHeightPx: null,
      visualOffsetTop: 0,
      visualHeight: 800,
    }),
    48,
  );
});

test("a missing raw inset leaves the CSS fallback alone", () => {
  // No platform value (iOS, desktop): nothing is written, so the existing
  // CSS fallbacks keep working.
  assert.equal(
    effectiveNavInset({
      keyboardOpen: false,
      rawInsetPx: null,
      viewHeightPx: 800,
      visualOffsetTop: 0,
      visualHeight: 800,
    }),
    null,
  );
  // A zero or negative raw inset means "no strip": also not written, so a
  // value left from an earlier state gets removed instead of frozen at 0.
  for (const rawInsetPx of [0, -4]) {
    assert.equal(
      effectiveNavInset({
        keyboardOpen: false,
        rawInsetPx,
        viewHeightPx: 800,
        visualOffsetTop: 0,
        visualHeight: 800,
      }),
      null,
    );
  }
});

test("a negative hidden band counts as zero", () => {
  // A pan can make visualOffsetTop + visualHeight overshoot the resting
  // height; the hidden band never goes negative.
  assert.equal(
    effectiveNavInset({
      keyboardOpen: false,
      rawInsetPx: 48,
      viewHeightPx: 800,
      visualOffsetTop: 40,
      visualHeight: 800,
    }),
    48,
  );
});

test("the shell's navigation inset drives the Android input variable", () => {
  assert.match(viewport, /--keel-nav-inset/);
  assert.match(viewport, /--keel-view-height/);
  assert.match(viewport, /setProperty\("--keel-nav-safe-bottom"/);
  assert.match(viewport, /MutationObserver/);
  assert.match(viewport, /attributeFilter: \["style"\]/);
  // A null answer (no platform value) removes the variable instead of
  // freezing it, so the CSS env()/var() fallbacks stay in charge.
  assert.match(
    viewport,
    /if \(effective === null\) \{[\s\S]{0,300}removeProperty\("--keel-nav-safe-bottom"\)/,
  );
  // Cleanup gives the variable back to the CSS fallbacks.
  assert.match(
    viewport,
    /removeEventListener\("focusout", onFocusOut\);[\s\S]{0,300}removeProperty\("--keel-nav-safe-bottom"\)/,
  );
});
