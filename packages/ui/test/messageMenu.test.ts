import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  MESSAGE_MENU_ESTIMATED_HEIGHT,
  MESSAGE_MENU_GAP,
  MESSAGE_MENU_MARGIN,
  MESSAGE_MENU_WIDTH,
  placeMessageMenu,
} from "../src/messageMenu.ts";

const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);
const chatSource = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);

test("long-press menu floats above the bubble, centered and clamped", () => {
  const viewport = { width: 393, height: 852 };
  const anchor = {
    top: 420,
    bottom: 480,
    left: 80,
    width: 150,
    height: 60,
  };
  const pos = placeMessageMenu(anchor, viewport);
  assert.equal(pos.top, 420 - MESSAGE_MENU_GAP - MESSAGE_MENU_ESTIMATED_HEIGHT);
  assert.equal(pos.left, 80 + 75 - MESSAGE_MENU_WIDTH / 2);
  assert.ok(pos.left >= MESSAGE_MENU_MARGIN);
  assert.ok(pos.left + MESSAGE_MENU_WIDTH <= viewport.width - MESSAGE_MENU_MARGIN);
});

test("long-press menu drops below near the top and clamps sideways", () => {
  const viewport = { width: 393, height: 852 };
  const nearTop = placeMessageMenu(
    { top: 40, bottom: 100, left: 300, width: 80, height: 60 },
    viewport,
  );
  assert.equal(nearTop.top, 100 + MESSAGE_MENU_GAP);
  assert.equal(nearTop.left, viewport.width - MESSAGE_MENU_WIDTH - MESSAGE_MENU_MARGIN);

  // Near the bottom it moves above; with no room either way it stays within margins.
  const nearBottom = placeMessageMenu(
    { top: 760, bottom: 820, left: 0, width: 100, height: 60 },
    viewport,
  );
  assert.equal(
    nearBottom.top,
    760 - MESSAGE_MENU_GAP - MESSAGE_MENU_ESTIMATED_HEIGHT,
  );
  assert.equal(nearBottom.left, MESSAGE_MENU_MARGIN);
});

test("missing anchor centers the menu instead of anchoring at zero", () => {
  const viewport = { width: 393, height: 852 };
  const centered = placeMessageMenu(null, viewport);
  assert.equal(centered.top, (viewport.height - MESSAGE_MENU_ESTIMATED_HEIGHT) / 2);
  assert.equal(centered.left, (viewport.width - MESSAGE_MENU_WIDTH) / 2);
});

test("the compact frosted card sits close to the bubble and holds Copy", () => {
  assert.equal(MESSAGE_MENU_WIDTH, 104);
  assert.equal(MESSAGE_MENU_GAP, 4);
  assert.match(styles, /^\.msg-menu-layer \{[^}]*position: fixed;[^}]*inset: 0;/m);
  const card = styles.match(/^\.msg-menu \{[^}]*\}/m)?.[0] ?? "";
  assert.match(card, /position: fixed/);
  assert.match(card, /width: 104px/);
  assert.match(card, /padding: 0/);
  assert.match(card, /border-radius: 22px/);
  assert.match(card, /background: var\(--menu-glass-bg\)/);
  assert.match(card, /backdrop-filter: blur\(28px\)/);
  assert.match(card, /-webkit-backdrop-filter: blur\(28px\)/);
  // No timestamp header or divider: one Copy row fills the card.
  assert.doesNotMatch(styles, /\.msg-menu-time\b/);
  assert.doesNotMatch(styles, /^\.msg-menu-list \{[^}]*border-top/m);
  // Icon + label form one centered block, vertically centered in the card.
  assert.match(
    styles,
    /^\.msg-menu-item \{[^}]*display: flex;[^}]*align-items: center;[^}]*justify-content: center;[^}]*gap: 8px;[^}]*min-height: 48px;/m,
  );
  assert.match(styles, /^\.msg-menu-item svg \{[^}]*width: 20px;[^}]*height: 20px;/m);
});

test("the message menu renders only Copy without a time header", () => {
  assert.match(chatSource, /placeMessageMenu\(/);
  assert.match(chatSource, /setMessageMenuPos\(/);
  assert.match(chatSource, /className="msg-menu"/);
  assert.match(chatSource, /className="msg-menu-item"/);
  assert.match(chatSource, /<CopyIcon \/>/);
  const menuSlice = chatSource.slice(
    chatSource.indexOf("{messageMenu ? ("),
    chatSource.indexOf("{headerMenu ? ("),
  );
  assert.doesNotMatch(menuSlice, /className="sheet sheet-dock"/);
  assert.doesNotMatch(menuSlice, /msg-menu-time/);
  assert.doesNotMatch(menuSlice, /<h2/);
  assert.doesNotMatch(menuSlice, /formatMessageMenuTime/);
  assert.equal(menuSlice.match(/role="menuitem"/g)?.length, 1);
});
