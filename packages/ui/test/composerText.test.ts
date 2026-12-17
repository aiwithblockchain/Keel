import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  COMPOSITION_END_GUARD_MS,
  FIRST_REQUEST_MAX_CIPHERTEXT_BYTES,
  MAX_FIRST_REQUEST_TEXT_BYTES,
  MAX_MESSAGE_TEXT_BYTES,
  TEXT_NEAR_LIMIT_RATIO,
  __setComposerClock,
  __setCompositionEndedAt,
  composerEnterAction,
  composerTextState,
  firstRequestCiphertextBytes,
  textByteLength,
  type ComposerKeyEvent,
} from "../src/chatText.ts";
import { STRINGS } from "../src/i18n.ts";

const chatScreen = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);
const newChatScreen = readFileSync(
  new URL("../src/NewChatScreen.tsx", import.meta.url),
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
  assert.match(
    newChat,
    /if \(\s*busy \|\|\s*step !== 2 \|\|\s*!resolvedAddress \|\|\s*!ready \|\|\s*overLimit\s*\)/,
  );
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

function keyEvent(overrides: Partial<ComposerKeyEvent>): ComposerKeyEvent {
  return { key: "Enter", shiftKey: false, ...overrides };
}

// 0) Any other key leaves the composer untouched.
test("non-Enter keys return ignore", () => {
  for (const key of ["a", "Backspace", "Escape", "Tab", " "]) {
    assert.equal(composerEnterAction(keyEvent({ key }), false), "ignore");
  }
});

// 1) Plain Enter sends. The draft is cleared inside `send()` before the
// command runs, so the send button and the keyboard share one path. The real
// software keyboard is verified by kavin on the simulator.
test("Enter sends and the shared send path clears the draft", () => {
  assert.equal(composerEnterAction(keyEvent({}), false), "send");
  assert.match(chatScreen, /if \(action !== "send"\) \{/);
  assert.match(chatScreen, /event\.preventDefault\(\);\s*void send\(\);/);
  assert.match(
    chatScreen,
    /const text = draft;[\s\S]*?setDraft\(""\);/,
    "the draft is cleared by send(), not by the key handler",
  );
});

// 2) IME composition: Enter commits the candidate instead of sending, and the
// next Enter after compositionend sends. Real IMEs: kavin on the simulator.
test("an active IME composition never sends; the next Enter sends", () => {
  // Only the tracked composition gates; the key code and isComposing fields
  // vary between platforms and are recorded, never compared.
  assert.equal(
    composerEnterAction(keyEvent({ keyCode: 229, isComposing: true }), true),
    "ignore",
  );
  assert.equal(
    composerEnterAction(keyEvent({ keyCode: 13, isComposing: true }), true),
    "ignore",
  );
  // compositionend fired long ago (outside the guard window): this Enter is a
  // new keypress, not the candidate commit.
  assert.equal(
    composerEnterAction(keyEvent({ keyCode: 13, isComposing: false }), false),
    "send",
  );
});

// 2b) Some IMEs dispatch compositionend first and the committing Enter a few
// milliseconds later (iOS, 2026-12-13: seq63 sent by the candidate commit).
// An Enter inside the guard window belongs to the commit, not the composer.
test("Enter within 80ms of compositionend is ignored, later sends", () => {
  let clock = 1000;
  __setComposerClock(() => clock);
  try {
    __setCompositionEndedAt(clock);
    clock += 30;
    assert.equal(
      composerEnterAction(keyEvent({ keyCode: 13 }), false),
      "ignore",
    );
    clock += 120; // 150ms after compositionend
    assert.equal(
      composerEnterAction(keyEvent({ keyCode: 13 }), false),
      "send",
    );
  } finally {
    __setCompositionEndedAt(null);
    __setComposerClock();
  }
});

test("the guard window is 80ms and closes on the boundary", () => {
  assert.equal(COMPOSITION_END_GUARD_MS, 80);
  let clock = 0;
  __setComposerClock(() => clock);
  try {
    __setCompositionEndedAt(0);
    clock = COMPOSITION_END_GUARD_MS - 1;
    assert.equal(composerEnterAction(keyEvent({}), false), "ignore");
    clock = COMPOSITION_END_GUARD_MS;
    assert.equal(composerEnterAction(keyEvent({}), false), "send");
  } finally {
    __setCompositionEndedAt(null);
    __setComposerClock();
  }
});

test("Shift+Enter stays a newline inside the guard window", () => {
  let clock = 500;
  __setComposerClock(() => clock);
  try {
    __setCompositionEndedAt(clock);
    clock += 10;
    assert.equal(
      composerEnterAction(keyEvent({ shiftKey: true }), false),
      "newline",
    );
  } finally {
    __setCompositionEndedAt(null);
    __setComposerClock();
  }
});

test("an active composition still wins inside the guard window", () => {
  let clock = 500;
  __setComposerClock(() => clock);
  try {
    __setCompositionEndedAt(clock);
    clock += 10;
    assert.equal(composerEnterAction(keyEvent({}), true), "ignore");
  } finally {
    __setCompositionEndedAt(null);
    __setComposerClock();
  }
});

test("chatText tracks compositionend behind a DOM guard", () => {
  assert.match(text, /typeof document !== "undefined"/);
  assert.match(text, /addEventListener\(\s*"compositionend"/);
  assert.match(text, /composerClock\(\)/);
});

test("the iOS software Return sends with keyCode 229 and no composition", () => {
  // kavin 2026-12-13: on iOS the on-screen Return arrives with keyCode 229
  // and isComposing=false even when no IME is composing. 229 is not an IME
  // marker there and must never gate the send.
  assert.equal(
    composerEnterAction(keyEvent({ keyCode: 229, isComposing: false }), false),
    "send",
  );
});

test("Android Gboard's plain Enter keeps sending", () => {
  // Gboard has been verified with the old predicate; the new one must not
  // regress it. The key code is not part of the decision.
  for (const keyCode of [13, 0, undefined]) {
    assert.equal(composerEnterAction(keyEvent({ keyCode }), false), "send");
  }
});

// 3) A composition ended by blur/page switch must not strand the composer.
test("a lost compositionend cannot strand Enter", () => {
  // onCompositionEnd can be lost to a focus change or an aborted IME session.
  // The onBlur reset must let the next Enter send again even though WebKit
  // still reports isComposing=true on the key event.
  let composing = true;
  composing = false; // onBlur
  assert.equal(
    composerEnterAction(keyEvent({ keyCode: 13, isComposing: true }), composing),
    "send",
  );
});

// 4) Pasting multiline text inserts it: paste produces an input event, not a
// keydown Enter, and neither composer calls send from a paste handler.
test("pasted text with line breaks is inserted, never sent", () => {
  assert.doesNotMatch(chatScreen, /onPaste=/);
  assert.doesNotMatch(newChatScreen, /onPaste=/);
});

// 5) Desktop hardware keyboard: Enter sends, Shift+Enter is a newline. Both
// fields reach the shared decision unchanged.
test("the desktop keyboard mapping is passed through to the decision", () => {
  assert.equal(composerEnterAction(keyEvent({ shiftKey: false }), false), "send");
  assert.equal(composerEnterAction(keyEvent({ shiftKey: true }), false), "newline");
  assert.match(chatScreen, /shiftKey: event\.shiftKey/);
  assert.match(chatScreen, /keyCode: event\.keyCode/);
});

test("the WKWebView software Return still sends despite isComposing", () => {
  // WebKit sets isComposing=true for the iOS software keyboard's Return with
  // no composition running (WebKit bug 165004 class). No compositionstart
  // fired, so this is the send key.
  assert.equal(
    composerEnterAction(
      keyEvent({ keyCode: 13, isComposing: true }),
      false,
    ),
    "send",
  );
});

test("ChatScreen wires the composer through the shared decision", () => {
  assert.match(chatScreen, /composerEnterAction\(/);
  assert.match(chatScreen, /onCompositionStart=\{/);
  assert.match(chatScreen, /onCompositionEnd=\{/);
  assert.match(
    chatScreen,
    /onBlur=\{[\s\S]*?composingRef\.current = false;/,
    "a lost compositionend must not strand the composer",
  );
  assert.match(chatScreen, /if \(action !== "send"\) \{/);
  assert.match(chatScreen, /event\.preventDefault\(\);\s*void send\(\);/);
});

// 6) NewChat's first-message input uses the same decision; Enter submits.
// The real software keyboard is verified by kavin on the simulator.
test("the new-chat composer shares the same decision and reset path", () => {
  assert.match(newChatScreen, /composerEnterAction\(/);
  assert.match(newChatScreen, /shiftKey: event\.shiftKey/);
  assert.match(newChatScreen, /keyCode: event\.keyCode/);
  assert.match(newChatScreen, /onCompositionStart=\{/);
  assert.match(newChatScreen, /onCompositionEnd=\{/);
  assert.match(
    newChatScreen,
    /onBlur=\{[\s\S]*?composingRef\.current = false;/,
  );
  assert.match(newChatScreen, /if \(action === "send"\) \{\s*void start\(\);/);
  assert.doesNotMatch(
    newChatScreen,
    /event\.key === "Enter" && !event\.nativeEvent\.isComposing/,
    "the old isComposing guard is what ate the software Return",
  );
});

// 7) The send button keeps its own path and never consults the key decision.
test("the send button bypasses the Enter decision", () => {
  assert.match(chatScreen, /aria-label=\{t\.chat\.send\}/);
  assert.match(chatScreen, /onClick=\{\(\) => send\(\)\}/);
  assert.doesNotMatch(chatScreen, /onClick=\{[^}]*composerEnterAction/);
});

test("over the limit the send button is disabled and a hint shows", () => {
  assert.match(chatScreen, /const overLimit = draftState === "over"/);
  assert.match(chatScreen, /if \(textInFlight\.current \|\| locked \|\| overLimit\) \{/);
  assert.match(
    chatScreen,
    /const canSend =\s*\n\s*draft\.trim\(\)\.length > 0 && !locked && !overLimit && online;/,
  );
  assert.match(chatScreen, /disabled=\{!canSend\}/);
  assert.match(
    chatScreen,
    /aria-disabled=\{!canSend \? "true" : undefined\}/,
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
  assert.match(chatScreen, /aria-label=\{`\$\{t\.chat\.attach\}\$\{memberSuffix\}`\}/);
  assert.match(
    chatScreen,
    /aria-label=\{`\$\{t\.chat\.recordVoice\}\$\{memberSuffix\}`\}/,
  );
  // The row aligns icons to the bottom so a growing draft does not lift them.
  const row = css.match(/\.composer \{[^}]*\}/);
  assert.ok(row);
  assert.match(row![0], /align-items: flex-end/);
});
