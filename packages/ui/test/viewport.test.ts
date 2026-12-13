import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  KEYBOARD_MIN_INSET_PX,
  MOBILE_POINTER_QUERY,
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
    /if \(layout\.height <= 0\) \{\s*root\.style\.removeProperty\("--keel-vv-height"\);\s*root\.style\.removeProperty\("--keel-vv-top"\);\s*root\.classList\.remove\("keel-keyboard-open"\);\s*return;/,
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
  // Closed: the shell owns every safe-area inset once; the bar only adds its
  // own 6px pad, so portrait home indicators and landscape side insets are not
  // counted twice.
  assert.match(
    styles,
    /\.keel-app \{[^}]*env\(safe-area-inset-top\)[^}]*env\(safe-area-inset-right\)/,
  );
  assert.match(
    styles,
    /padding-bottom: max\(env\(safe-area-inset-bottom\), var\(--keel-safe-bottom, 0px\)\)/,
  );
  const tabbar = styles.match(/^\.tabbar \{[^}]*\}/m);
  assert.ok(tabbar, "the base tab bar rule exists");
  assert.match(tabbar![0], /padding: 6px 0;/);
  assert.doesNotMatch(tabbar![0], /env\(safe-area-inset-/);
  // Open: the shell already ends at the keyboard; no second inset.
  assert.match(
    styles,
    /html\.keel-keyboard-open \.keel-app \{[^}]*padding-bottom: 0;/,
  );
  assert.match(
    styles,
    /html\.keel-keyboard-open \.tabbar \{[^}]*padding-bottom: 6px;/,
  );
});

test("KeelApp installs the viewport sync", () => {
  assert.match(keelApp, /useVisualViewportLayout\(\)/);
});

test("the tab bar stays after the panels, so it anchors to the shell bottom", () => {
  assert.match(styles, /\.app-tabs \{[^}]*flex-direction: column/);
  assert.match(styles, /\.tab-panels \{[^}]*flex: 1/);
  const panelsAt = appTabs.indexOf('className="tab-panels"');
  const barAt = appTabs.indexOf("{!desktop && !chatOpen ? tabbar : null}");
  assert.ok(panelsAt >= 0, "the mobile shell renders the panels");
  assert.ok(barAt > panelsAt, "the mobile tab bar follows the panels in flow");
});

test("the New page CTA can clear the tab bar while the keyboard is open", () => {
  // The New page scrolls; the CTA is the last action before the hint.
  assert.match(newChatScreen, /<div className="content new-chat">/);
  const ctaAt = newChatScreen.indexOf("className={`primary");
  const hintAt = newChatScreen.indexOf(
    '<p className="hint">{t.newChat.hint}',
    ctaAt,
  );
  assert.ok(ctaAt >= 0 && hintAt > ctaAt);
  // Keyboard open: 24px normal spacing + 48px button + the measured 18px
  // overlap, and scroll-into-view leaves the same clearance.
  assert.match(
    styles,
    /html\.keel-keyboard-open \.content\.new-chat \{[^}]*padding-bottom: calc\(24px \+ 66px\)/,
  );
  assert.match(
    styles,
    /html\.keel-keyboard-open \.content\.new-chat \{[^}]*scroll-padding-bottom: 66px/,
  );
  // Closed-keyboard spacing and the in-flow layout stay as they were.
  assert.match(styles, /\.content \{[^}]*padding: 16px 16px 24px/);
});

test("a max-height composer plus the near-limit hint cannot add a bottom band", () => {
  // The hint is an in-flow sibling directly above the composer, so it pushes
  // the composer up instead of overlapping it, and neither is an overlay
  // pinned to a viewport that could be larger than the visible area.
  const hintAt = chatScreen.indexOf("composer-limit");
  const composerAt = chatScreen.indexOf('<div className="composer">');
  assert.ok(hintAt >= 0 && composerAt > hintAt);
  assert.match(styles, /\.composer-input \{[^}]*max-height: 132px/s);
  assert.match(styles, /\.composer-input \{[^}]*overflow-y: auto/s);
  for (const selector of [".composer", ".composer-limit"]) {
    const rule = styles.match(new RegExp(`\\${selector} \\{[^}]*\\}`));
    assert.ok(rule, `${selector} must have a base rule`);
    assert.doesNotMatch(rule![0], /position: (fixed|absolute)/);
  }
});
