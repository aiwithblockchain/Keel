import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  FIRST_REQUEST_MAX_CIPHERTEXT_BYTES,
  MAX_FIRST_REQUEST_TEXT_BYTES,
  MAX_MESSAGE_TEXT_BYTES,
  TEXT_NEAR_LIMIT_RATIO,
  composerTextState,
  firstRequestCiphertextBytes,
  textByteLength,
} from "../src/chatText.ts";
import { STRINGS } from "../src/i18n.ts";

const chatScreen = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const text = readFileSync(new URL("../src/chatText.ts", import.meta.url), "utf8");

test("the limit matches the kernel's 15 KiB plaintext cap", () => {
  assert.equal(MAX_MESSAGE_TEXT_BYTES, 15 * 1024);
  assert.equal(TEXT_NEAR_LIMIT_RATIO, 0.9);
  // Kept in step with keel-session `MAX_TEXT_BYTES`.
  assert.match(text, /MAX_MESSAGE_TEXT_BYTES = 15 \* 1024/);
});

test("byte length counts UTF-8, not characters", () => {
  assert.equal(textByteLength(""), 0);
  assert.equal(textByteLength("hello"), 5);
  // CJK is three bytes per character; emoji is four.
  assert.equal(textByteLength("你好"), 6);
  assert.equal(textByteLength("😀"), 4);
});

test("the near and over thresholds follow the byte count", () => {
  const near = MAX_MESSAGE_TEXT_BYTES * TEXT_NEAR_LIMIT_RATIO;
  assert.equal(composerTextState(0), "normal");
  assert.equal(composerTextState(near - 1), "normal");
  assert.equal(composerTextState(near), "near");
  // The cap itself is allowed; one byte more is over.
  assert.equal(composerTextState(MAX_MESSAGE_TEXT_BYTES), "near");
  assert.equal(composerTextState(MAX_MESSAGE_TEXT_BYTES + 1), "over");
});

test("the first-request cap derives from the 4 KiB ciphertext limit", () => {
  assert.equal(FIRST_REQUEST_MAX_CIPHERTEXT_BYTES, 4 * 1024);
  // 3829 bytes of UTF-8 text pads to 3840 + 16 tag; one more byte jumps to
  // the next 256-byte block and overruns the server's 4 KiB check.
  assert.equal(MAX_FIRST_REQUEST_TEXT_BYTES, 3829);
  assert.ok(firstRequestCiphertextBytes(3829) <= 4096);
  assert.ok(firstRequestCiphertextBytes(3830) > 4096);
  assert.ok(MAX_FIRST_REQUEST_TEXT_BYTES < MAX_MESSAGE_TEXT_BYTES);
});

test("New starts at the stricter first-request limit", () => {
  const newChat = readFileSync(
    new URL("../src/NewChatScreen.tsx", import.meta.url),
    "utf8",
  );
  assert.match(newChat, /MAX_FIRST_REQUEST_TEXT_BYTES/);
  assert.match(newChat, /composerTextState\(\s*textByteLength\(text\),/);
  assert.match(newChat, /const overLimit = textState === "over"/);
  assert.match(newChat, /text\.trim\(\)\.length > 0 && !overLimit/);
  assert.match(newChat, /if \(busy \|\| !ready \|\| overLimit\)/);
  assert.match(newChat, /t\.chat\.textNearLimit/);
  assert.match(newChat, /t\.chat\.textTooLong/);
  // A too-long draft is reported, never truncated.
  assert.ok(!newChat.includes(".slice("));
  assert.ok(!newChat.includes("substring"));
});

test("the composer is a one-row textarea that grows to a cap", () => {
  assert.match(chatScreen, /<textarea\s+ref=\{draftRef\}/);
  assert.match(chatScreen, /rows=\{1\}/);
  assert.match(chatScreen, /const COMPOSER_MAX_HEIGHT_PX = 132/);
  // Auto-grow resets the height, then follows scrollHeight up to the cap.
  assert.match(
    chatScreen,
    /element\.style\.height = "auto";\s*element\.style\.height = `\$\{Math\.min\(\s*element\.scrollHeight,\s*COMPOSER_MAX_HEIGHT_PX,\s*\)\}px`/,
  );
  // The draft stays controlled, so tab switches and remounts keep it.
  assert.match(chatScreen, /value=\{draft\}/);
  // Vertical scroll past the cap, never sideways.
  const rule = css.match(/\.composer-input \{[^}]*\}/);
  assert.ok(rule);
  assert.match(rule![0], /max-height: 132px/);
  assert.match(rule![0], /overflow-y: auto/);
  assert.match(rule![0], /overflow-x: hidden/);
});

test("Enter sends, Shift+Enter and IME composition keep the newline", () => {
  assert.match(
    chatScreen,
    /if \(event\.shiftKey \|\| event\.nativeEvent\.isComposing\) \{/,
  );
  assert.match(chatScreen, /event\.preventDefault\(\);\s*void send\(\);/);
  // Still no send while composing, and only Enter is handled.
  assert.match(chatScreen, /if \(event\.key !== "Enter"\) \{/);
});

test("over the limit the send button is disabled and a hint shows", () => {
  assert.match(chatScreen, /const overLimit = draftState === "over"/);
  assert.match(chatScreen, /if \(sending \|\| locked \|\| overLimit\) \{/);
  assert.match(
    chatScreen,
    /disabled=\{!draft\.trim\(\) \|\| locked \|\| sending \|\| overLimit\}/,
  );
  assert.match(chatScreen, /t\.chat\.textNearLimit/);
  assert.match(chatScreen, /t\.chat\.textTooLong/);
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    assert.ok(t.chat.textNearLimit(15).includes("15"));
    assert.ok(t.chat.textTooLong(15).includes("15"));
  }
});

test("attachment and recording buttons keep their layout with the textarea", () => {
  assert.match(chatScreen, /aria-label=\{t\.chat\.attach\}/);
  assert.match(chatScreen, /aria-label=\{t\.chat\.recordVoice\}/);
  // The row aligns icons to the bottom so a growing draft does not lift them.
  const row = css.match(/\.composer \{[^}]*\}/);
  assert.ok(row);
  assert.match(row![0], /align-items: flex-end/);
});
