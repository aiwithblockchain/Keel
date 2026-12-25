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
import {
  PENDING_SEND_COMMIT_TIMEOUT_MS,
  sendButtonAction,
} from "../src/clickGuard.ts";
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
    /if \(\s*busy \|\|\s*step !== 2 \|\|\s*!resolvedAddress \|\|\s*body\.trim\(\)\.length === 0 \|\|\s*bodyOverLimit\s*\)/,
  );
  assert.match(newChat, /const body = committed \?\? text;/);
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
    /const text = committed \?\? draft;[\s\S]*?setDraft\(""\);/,
    "the draft (or the committed IME text) is cleared by send(), not by the key handler",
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
  assert.match(chatScreen, /onClick=\{onSendClick\}/);
  assert.match(chatScreen, /function onSendClick\(\)[\s\S]*?activateSend\(\);/);
  assert.doesNotMatch(chatScreen, /onClick=\{[^}]*composerEnterAction/);
});

// 7b) First tap with the IME open: the send button must not take focus from
// the composer (blur closes the IME, shifts layout and WKWebView drops the
// click, same mechanism as LockScreen 9b8eeac/1703832). Cancel pointerdown,
// send from a valid pointerup inside the press rect captured at pointerdown,
// and keep click as the keyboard/assistive fallback with trailing-click guard.
// These are source assertions; real IME keyboard retention needs a device run.
test("ChatScreen send keeps the first-tap pointer gesture unchanged", () => {
  for (const pattern of [
    /onPointerDown=\{onSendPointerDown\}/,
    /onPointerUp=\{onSendPointerUp\}/,
    /onPointerCancel=\{clearSendGesture\}/,
    /onClick=\{onSendClick\}/,
  ]) {
    assert.match(chatScreen, pattern);
  }
  assert.doesNotMatch(chatScreen, /onPointerLeave=\{clearSendGesture\}/);
  assert.match(
    chatScreen,
    /function onSendPointerDown\(event:[\s\S]*?\) \{[\s\S]*?event\.preventDefault\(\);[\s\S]*?startPressGesture\(\s*event\.pointerId,\s*event\.currentTarget\.getBoundingClientRect\(\),\s*\);/,
  );
  assert.match(
    chatScreen,
    /function onSendPointerUp\(event:[\s\S]*?\) \{[\s\S]*?shouldActivateOnPointerUp\(\s*gesture,\s*event\.pointerId,\s*event\.clientX,\s*event\.clientY,\s*\)[\s\S]*?lastSendPointerUp\.current = performance\.now\(\);\s*activateSend\(\);/,
  );
  assert.match(
    chatScreen,
    /function onSendClick\(\) \{[\s\S]*?shouldActivateOnClick\(lastSendPointerUp\.current, performance\.now\(\)\)[\s\S]*?activateSend\(\);/,
  );
  const downAt = chatScreen.indexOf("function onSendPointerDown");
  const upAt = chatScreen.indexOf("function onSendPointerUp");
  const clickAt = chatScreen.indexOf("function onSendClick");
  const handlers = chatScreen.slice(downAt, clickAt);
  assert.ok(downAt > 0 && upAt > downAt && clickAt > upAt);
  assert.doesNotMatch(handlers, /composerEnterAction/);
  // Logically disabled only: the button stays pointer-interactive so a tap on
  // an empty draft still preventDefaults and keeps the composer focused.
  assert.doesNotMatch(chatScreen, /disabled=\{!canSend\}/);
  assert.match(
    chatScreen,
    /function onSendPointerDown\(event:[\s\S]*?\) \{\s*(?:\/\/[^\n]*\n\s*)*event\.preventDefault\(\);\s*if \(!canSend\) \{/,
  );
  assert.match(chatScreen, /aria-disabled=\{!canSend \? "true" : undefined\}/);
  const sendDisabledCss =
    css.match(/\.send\.disabled,\s*\.composer \.send\.disabled \{[^}]*\}/)?.[0] ??
    "";
  assert.ok(sendDisabledCss.length > 0);
  assert.doesNotMatch(sendDisabledCss, /pointer-events:\s*none/);
  // One gesture, one send: send() still has its synchronous ref guard.
  assert.match(
    chatScreen,
    /if \(textInFlight\.current \|\| locked \|\| overLimit\) \{\s*return;/,
  );
  // WebKit still dispatches compatibility mouse events after touchend; the
  // button's mousedown must be cancelled or it blurs the composer and drops
  // the keyboard right after a normal (non-composing) send.
  assert.match(
    chatScreen,
    /onMouseDown=\{\(event\) => event\.preventDefault\(\)\}/,
  );
});

test("ChatScreen iOS composing send commits on pointerdown and restores focus in the tap", () => {
  // iOS touch only: blur on pointerdown commits marked text; pointerup checks
  // the pointer id and sends; the document capture touchend/touchcancel
  // handler restores focus because the button turns logically disabled before
  // touchend. Mouse/pointer clicks stay on the generic commit path so no
  // touchend-only flag can be left behind.
  assert.match(
    chatScreen,
    /if \(\s*platform\.kind === "ios" &&\s*event\.pointerType === "touch" &&\s*composingRef\.current\s*\) \{\s*const element = draftRef\.current;\s*if \(element\) \{\s*iosSendCommitRef\.current = \{\s*marked: element\.value,\s*committed: null,\s*\};\s*iosRefocusPending\.current = true;\s*composingRef\.current = false;\s*element\.blur\(\);\s*\}\s*\}/,
  );
  assert.match(
    chatScreen,
    /document\.addEventListener\("touchend", restoreIosComposerFocus, true\);\s*document\.addEventListener\("touchcancel", restoreIosComposerFocus, true\);/,
  );
  assert.match(
    chatScreen,
    /document\.removeEventListener\("touchend", restoreIosComposerFocus, true\);\s*document\.removeEventListener\("touchcancel", restoreIosComposerFocus, true\);/,
  );
  // Collapsing the keyboard scrolls the page, so pointerup clientY shifts by
  // the keyboard height even for a stationary finger: the composing branch
  // must not apply the press-rect check; pointercancel handles drag-away.
  assert.match(
    chatScreen,
    /const iosCommit = iosSendCommitRef\.current;\s*if \(iosCommit\) \{\s*iosSendCommitRef\.current = null;[\s\S]*?if \(!gesture \|\| gesture\.pointerId !== event\.pointerId\) \{\s*return;\s*\}/,
  );
  const iosCommitAt = chatScreen.indexOf("const iosCommit = iosSendCommitRef.current;");
  const iosCommitBlock = chatScreen.slice(
    iosCommitAt,
    chatScreen.indexOf("lastSendPointerUp.current = performance.now();", iosCommitAt),
  );
  assert.doesNotMatch(
    iosCommitBlock,
    /shouldActivateOnPointerUp|\.focus\(/,
    "composing pointerup relies on pointercancel for drag-away and leaves focus to touchend",
  );
  // WebKit compatibility mouse events at the lift point can hit the body once
  // the keyboard collapse moved the button; cancel touchstart on the send
  // button so no mousedown blurs the refocused composer.
  assert.match(
    chatScreen,
    /const preventSendCompatMouse = \(event: TouchEvent\) => \{\s*if \(event\.target instanceof Element && event\.target\.closest\("\.send"\)\) \{\s*event\.preventDefault\(\);\s*\}\s*\};\s*document\.addEventListener\("touchstart", preventSendCompatMouse, \{\s*capture: true,\s*passive: false,\s*\}\);/,
  );
  assert.match(
    chatScreen,
    /document\.removeEventListener\("touchstart", preventSendCompatMouse, true\);/,
  );
  assert.match(
    chatScreen,
    /function onSendPointerUp\(event:[\s\S]*?\) \{\s*if \(!canSend\) \{\s*clearSendGesture\(\);\s*return;\s*\}/,
  );
  assert.doesNotMatch(chatScreen, /onTouchEnd=\{onSendTouchEnd\}/);
  assert.doesNotMatch(chatScreen, /function onSendTouchEnd\(/);
});

test("NewChatScreen send uses the same first-tap pointerup activation", () => {
  for (const pattern of [
    /onPointerDown=\{onSendPointerDown\}/,
    /onPointerUp=\{onSendPointerUp\}/,
    /onPointerCancel=\{clearSendGesture\}/,
    /onClick=\{onSendClick\}/,
  ]) {
    assert.match(newChatScreen, pattern);
  }
  assert.doesNotMatch(newChatScreen, /onPointerLeave=\{clearSendGesture\}/);
  assert.match(
    newChatScreen,
    /function onSendPointerDown\(event:[\s\S]*?\) \{[\s\S]*?event\.preventDefault\(\);[\s\S]*?startPressGesture\(\s*event\.pointerId,\s*event\.currentTarget\.getBoundingClientRect\(\),\s*\);/,
  );
  assert.match(
    newChatScreen,
    /function onSendPointerUp\(event:[\s\S]*?\) \{[\s\S]*?shouldActivateOnPointerUp\(\s*gesture,\s*event\.pointerId,\s*event\.clientX,\s*event\.clientY,\s*\)[\s\S]*?lastSendPointerUp\.current = performance\.now\(\);\s*activateSend\(\);/,
  );
  assert.match(
    newChatScreen,
    /function onSendClick\(\) \{[\s\S]*?shouldActivateOnClick\(lastSendPointerUp\.current, performance\.now\(\)\)[\s\S]*?activateSend\(\);/,
  );
  const downAt = newChatScreen.indexOf("function onSendPointerDown");
  const upAt = newChatScreen.indexOf("function onSendPointerUp");
  const clickAt = newChatScreen.indexOf("function onSendClick");
  const handlers = newChatScreen.slice(downAt, clickAt);
  assert.ok(downAt > 0 && upAt > downAt && clickAt > upAt);
  assert.doesNotMatch(handlers, /composerEnterAction/);
  assert.match(newChatScreen, /disabled=\{busy !== null \|\| !ready\}/);
  assert.match(newChatScreen, /const canSendRequest = busy === null && ready;/);
});

test("a composing send commits marked text before sending once", () => {
  // Pure decision: composing -> commit first, normal -> immediate send,
  // duplicate tap while a commit is pending -> ignored.
  assert.equal(sendButtonAction(true, false), "commit");
  assert.equal(sendButtonAction(false, false), "send");
  assert.equal(sendButtonAction(false, true), "ignore");
  assert.equal(sendButtonAction(true, true), "ignore");
  assert.ok(
    PENDING_SEND_COMMIT_TIMEOUT_MS > 0 &&
      PENDING_SEND_COMMIT_TIMEOUT_MS <= 1_000,
  );

  // Both pointerup and the keyboard/assistive click fallback route through
  // activateSend, so composing takes the commit branch on both paths.
  for (const [screen, commitBranch] of [
    [
      chatScreen,
      /if \(action === "commit"\) \{\s*const element = draftRef\.current;\s*if \(!element\) \{\s*return;\s*\}\s*armPendingSend\(element\.value\);\s*restoreComposerFocusRef\.current = true;\s*element\.blur\(\);\s*return;\s*\}\s*send\(\);/,
    ],
    [
      newChatScreen,
      /if \(action === "commit"\) \{\s*const element = messageRef\.current;\s*if \(!element\) \{\s*return;\s*\}\s*armPendingSend\(element\.value\);\s*restoreComposerFocusRef\.current = true;\s*element\.blur\(\);\s*return;\s*\}\s*void start\(\);/,
    ],
  ] as const) {
    assert.match(
      screen,
      /function onSendPointerUp[\s\S]*?lastSendPointerUp\.current = performance\.now\(\);\s*activateSend\(\);/,
    );
    assert.match(
      screen,
      /function onSendClick\(\) \{[\s\S]*?shouldActivateOnClick\(lastSendPointerUp\.current, performance\.now\(\)\)[\s\S]*?activateSend\(\);/,
    );
    const activateAt = screen.indexOf("function activateSend()");
    const downAt = screen.indexOf("function onSendPointerDown");
    assert.ok(activateAt > 0 && downAt > activateAt);
    const activate = screen.slice(activateAt, downAt);
    assert.match(
      activate,
      /sendButtonAction\(composingRef\.current, pendingSend\.current\)/,
    );
    assert.match(activate, commitBranch);
    // Pending state is bounded: clear on cancel/unmount, and a timeout drops
    // a commit when blur never emits compositionend.
    assert.match(
      screen,
      /function clearPendingSend\(\) \{\s*pendingSend\.current = false;\s*pendingCompositionValue\.current = "";\s*restoreComposerFocusRef\.current = false;\s*if \(pendingSendTimer\.current !== null\) \{\s*window\.clearTimeout\(pendingSendTimer\.current\);\s*pendingSendTimer\.current = null;\s*\}\s*\}/,
    );
    assert.match(
      screen,
      /function armPendingSend\(initialValue: string\) \{\s*clearPendingSend\(\);\s*pendingSend\.current = true;\s*pendingCompositionValue\.current = initialValue;\s*pendingSendTimer\.current = window\.setTimeout\(\(\) => \{\s*pendingSendTimer\.current = null;\s*const initial = pendingCompositionValue\.current;\s*const restoreFocus = restoreComposerFocusRef\.current;\s*if \(!takePendingSend\(\)\) \{\s*return;\s*\}\s*if \(restoreFocus\) \{\s*restoreComposerFocusRef\.current = true;\s*\}/,
    );
    assert.match(activate, /armPendingSend\(element\.value\);/);
    assert.match(
      screen,
      /function takePendingSend\(\): boolean \{\s*const pending = pendingSend\.current;\s*clearPendingSend\(\);\s*return pending;\s*\}/,
    );
    // A new composition cancels any stale pending send.
    assert.match(
      screen,
      /onCompositionStart=\{\(\) => \{\s*clearPendingSend\(\);\s*composingRef\.current = true;\s*\}\}/,
    );
    // compositionend consumes the pending marker once, reads the committed DOM
    // value, and only then sends.
    assert.match(
      screen,
      /onCompositionEnd=\{\(event\) => \{\s*composingRef\.current = false;\s*(?:if \(iosSendCommitRef\.current\) \{[\s\S]*?\}\s*)?const restoreFocus = restoreComposerFocusRef\.current;\s*if \(!takePendingSend\(\)\) \{\s*return;\s*\}\s*if \(restoreFocus\) \{\s*restoreComposerFocusRef\.current = true;\s*\}\s*const committed = event\.currentTarget\.value;/,
    );
    // Both completion paths consume the same pending bit: compositionend and
    // the timeout fallback are mutually exclusive, so at most one send happens.
    assert.equal(
      (screen.match(/if \(!takePendingSend\(\)\) \{\s*return;\s*\}/g) ?? [])
        .length,
      2,
    );
    // onBlur resets the composition flag but never clears pendingSend.
    const blurStart = screen.indexOf("onBlur={() => {", screen.indexOf("onCompositionEnd="));
    const blurEnd = screen.indexOf("}}", blurStart);
    assert.ok(blurStart > 0 && blurEnd > blurStart);
    const blur = screen.slice(blurStart, blurEnd);
    assert.match(blur, /composingRef\.current = false;/);
    assert.doesNotMatch(
      blur,
      /(?:clearPendingSend|takePendingSend)\(|pendingSend\.current\s*=/,
    );
    // Unmount drops any timer/flag.
    assert.match(screen, /mounted\.current = false;\s*clearPendingSend\(\);/);
  }

  // ChatScreen sends the committed DOM value through a one-shot ref, never
  // through the possibly lagging draft state.
  assert.match(
    chatScreen,
    /const committed = committedSendText\.current;\s*committedSendText\.current = null;/,
  );
  assert.match(
    chatScreen,
    /const committed = event\.currentTarget\.value;\s*setDraft\(committed\);\s*committedSendText\.current = committed;\s*send\(\);\s*restoreComposerFocusIfRequested\(\);/,
  );
  // The timeout fallback is fail-closed: it sends the current DOM value only
  // when blur changed it from the marked composition value; unchanged DOM text
  // (raw pinyin) or empty text clears pending without sending.
  assert.match(
    chatScreen,
    /function armPendingSend\(initialValue: string\)[\s\S]*?const current = draftRef\.current\?\.value \?\? "";\s*if \(!current\.trim\(\) \|\| current === initial\) \{\s*restoreComposerFocusIfRequested\(\);\s*return;\s*\}\s*setDraft\(current\);\s*committedSendText\.current = current;\s*send\(\);\s*restoreComposerFocusIfRequested\(\);\s*\}, PENDING_SEND_COMMIT_TIMEOUT_MS\);/,
  );
  // NewChatScreen does the same with its input ref and start().
  assert.match(
    newChatScreen,
    /const committed = event\.currentTarget\.value;\s*setText\(committed\);\s*setError\(""\);\s*committedTextRef\.current = committed;\s*void start\(\);\s*restoreComposerFocusIfRequested\(\);/,
  );
  assert.match(
    newChatScreen,
    /function armPendingSend\(initialValue: string\)[\s\S]*?const current = messageRef\.current\?\.value \?\? "";\s*if \(!current\.trim\(\) \|\| current === initial\) \{\s*restoreComposerFocusIfRequested\(\);\s*return;\s*\}\s*setText\(current\);\s*setError\(""\);\s*committedTextRef\.current = current;\s*void start\(\);\s*restoreComposerFocusIfRequested\(\);\s*\}, PENDING_SEND_COMMIT_TIMEOUT_MS\);/,
  );
  assert.match(
    newChatScreen,
    /async function start\(\) \{\s*const committed = committedTextRef\.current;\s*committedTextRef\.current = null;\s*const body = committed \?\? text;/,
  );
});

test("composing send restores composer focus only after the commit blur", () => {
  // The commit branch still blurs to flush marked text, then arms a guarded
  // restore. Non-composing sends never arm it and never blur/focus.
  assert.equal(
    (chatScreen.match(/restoreComposerFocusRef\.current = true;/g) ?? [])
      .length,
    3,
    "ChatScreen arms the restore only in commit, timeout and compositionend",
  );
  assert.equal(
    (newChatScreen.match(/restoreComposerFocusRef\.current = true;/g) ?? [])
      .length,
    3,
    "NewChatScreen arms the restore only in commit, timeout and compositionend",
  );

  const sendAt = chatScreen.indexOf("function send()");
  const activateAt = chatScreen.indexOf("function activateSend()");
  assert.ok(sendAt > 0 && activateAt > sendAt);
  const chatSend = chatScreen.slice(sendAt, activateAt);
  assert.doesNotMatch(chatSend, /\.blur\(|\.focus\(|restoreComposerFocus/);
  const chatActivate = chatScreen.slice(
    activateAt,
    chatScreen.indexOf("function onSendPointerDown"),
  );
  assert.match(
    chatActivate,
    /armPendingSend\(element\.value\);\s*restoreComposerFocusRef\.current = true;\s*element\.blur\(\);\s*return;\s*\}\s*send\(\);/,
  );

  const newActivateAt = newChatScreen.indexOf("function activateSend()");
  assert.ok(newActivateAt > 0);
  const newActivate = newChatScreen.slice(
    newActivateAt,
    newChatScreen.indexOf("function onSendPointerDown"),
  );
  assert.match(
    newActivate,
    /armPendingSend\(element\.value\);\s*restoreComposerFocusRef\.current = true;\s*element\.blur\(\);\s*return;\s*\}\s*void start\(\);/,
  );

  // ChatScreen: restore only while mounted, interactive, visible and unlocked.
  const chatRestoreAt = chatScreen.indexOf(
    "function restoreComposerFocusIfRequested()",
  );
  const chatArmAt = chatScreen.indexOf(
    "function armPendingSend",
    chatRestoreAt,
  );
  assert.ok(chatRestoreAt > 0 && chatArmAt > chatRestoreAt);
  const chatRestore = chatScreen.slice(chatRestoreAt, chatArmAt);
  assert.match(
    chatRestore,
    /if \(!restoreComposerFocusRef\.current\) \{\s*return;\s*\}\s*restoreComposerFocusRef\.current = false;/,
  );
  assert.match(chatRestore, /!mounted\.current/);
  assert.match(chatRestore, /lockedRef\.current/);
  assert.match(chatRestore, /!vaultInteractiveRef\.current/);
  assert.match(chatRestore, /!surfaceActiveRef\.current/);
  assert.match(chatRestore, /!appActive\.current/);
  assert.match(chatRestore, /const element = draftRef\.current;/);
  assert.match(
    chatRestore,
    /!element \|\| !element\.isConnected \|\| element\.disabled/,
  );
  assert.match(
    chatRestore,
    /const active = document\.activeElement;\s*if \(\s*active &&\s*active !== document\.body &&\s*active !== element &&\s*!\(\s*active instanceof Element &&\s*active\.closest\("\.send"\)\s*\)\s*\) \{\s*return;\s*\}/,
  );
  assert.match(chatRestore, /element\.focus\(\{ preventScroll: true \}\);/);

  // NewChatScreen: only while mounted on step 2 with a usable input.
  const newRestoreAt = newChatScreen.indexOf(
    "function restoreComposerFocusIfRequested()",
  );
  const newArmAt = newChatScreen.indexOf(
    "function armPendingSend",
    newRestoreAt,
  );
  assert.ok(newRestoreAt > 0 && newArmAt > newRestoreAt);
  const newRestore = newChatScreen.slice(newRestoreAt, newArmAt);
  assert.match(
    newRestore,
    /if \(!restoreComposerFocusRef\.current\) \{\s*return;\s*\}\s*if \(!mounted\.current \|\| stepRef\.current !== 2\)/,
  );
  assert.match(newRestore, /!mounted\.current \|\| stepRef\.current !== 2/);
  assert.match(
    newRestore,
    /if \(document\.visibilityState === "hidden"\) \{\s*restoreComposerFocusRef\.current = false;\s*return;\s*\}/,
  );
  assert.match(newRestore, /const element = messageRef\.current;/);
  assert.match(
    newRestore,
    /if \(!element \|\| !element\.isConnected \|\| element\.disabled\) \{\s*restoreComposerFocusRef\.current = false;\s*return;\s*\}\s*restoreComposerFocusRef\.current = false;/,
  );
  assert.match(
    newRestore,
    /const active = document\.activeElement;\s*if \(active && active !== document\.body && active !== element\) \{\s*return;\s*\}/,
  );
  assert.match(newRestore, /element\.focus\(\{ preventScroll: true \}\);/);

  // A user tap, scroll, focus move or tab/page switch cancels the restore.
  // Only the chat send button also exempts focusin: it taking focus is part of
  // the send tap that asked for the restore, not a move away from the editor.
  for (const [screen, sendButton, sendFocusExempt] of [
    [chatScreen, ".send", true],
    [newChatScreen, ".new-chat-send", false],
  ] as const) {
    const cancelAt = screen.indexOf("const cancelFocusRestore");
    assert.ok(cancelAt > 0);
    const cancel = screen.slice(
      cancelAt,
      screen.indexOf("document.addEventListener(\"pointerdown\"", cancelAt),
    );
    assert.match(cancel, /event\.type === "pointerdown"/);
    assert.ok(cancel.includes(`event.target.closest("${sendButton}")`));
    if (sendFocusExempt) {
      assert.match(cancel, /event\.type === "focusin"/);
      assert.match(
        cancel,
        new RegExp(
          `if \\(\\s*\\(event\\.type === "pointerdown" \\|\\| event\\.type === "focusin"\\) &&[\\s\\S]*?event\\.target\\.closest\\("${sendButton.replace(".", "\\.")}"\\)[\\s\\S]*?\\) \\{\\s*return;\\s*\\}`,
        ),
      );
    } else {
      assert.doesNotMatch(cancel, /event\.type === "focusin"/);
      assert.match(
        cancel,
        new RegExp(
          `if \\(\\s*event\\.type === "pointerdown" &&[\\s\\S]*?event\\.target\\.closest\\("${sendButton.replace(".", "\\.")}"\\)[\\s\\S]*?\\) \\{\\s*return;\\s*\\}`,
        ),
      );
    }
    assert.match(cancel, /restoreComposerFocusRef\.current = false;/);
    for (const type of ["pointerdown", "touchmove", "wheel", "focusin"]) {
      assert.ok(
        screen.includes(`document.addEventListener("${type}", cancelFocusRestore`),
        `${type} listener`,
      );
      assert.ok(
        screen.includes(
          `document.removeEventListener("${type}", cancelFocusRestore`,
        ),
        `${type} cleanup`,
      );
    }
    assert.match(
      screen,
      /mounted\.current = false;\s*clearPendingSend\(\);/,
    );
  }

  // onBlur only resets composingRef: it never refocuses immediately, because
  // compositionend can arrive after blur.
  for (const screen of [chatScreen, newChatScreen]) {
    const blurStart = screen.indexOf(
      "onBlur={() => {",
      screen.indexOf("onCompositionEnd="),
    );
    const blurEnd = screen.indexOf("}}", blurStart);
    assert.ok(blurStart > 0 && blurEnd > blurStart);
    const blur = screen.slice(blurStart, blurEnd);
    assert.match(blur, /composingRef\.current = false;/);
    assert.doesNotMatch(blur, /\.focus\(|restoreComposerFocus/);
  }
});

test("NewChatScreen restores focus only when the first request stays on the page", () => {
  // The step-2 message input stays mounted and enabled while the request is in
  // flight; there is no busy-driven re-enable effect to wait for.
  const messageInputAt = newChatScreen.indexOf("ref={messageRef}");
  const messageInputEnd = newChatScreen.indexOf("/>", messageInputAt);
  assert.ok(messageInputAt > 0 && messageInputEnd > messageInputAt);
  const messageInput = newChatScreen.slice(messageInputAt, messageInputEnd);
  assert.doesNotMatch(messageInput, /disabled|readOnly/);
  assert.doesNotMatch(
    newChatScreen,
    /if \(busy === null\) \{\s*restoreComposerFocusIfRequested\(\);\s*\}\s*\}, \[busy\]\);/,
  );
  // Leaving step 1 or unmounting discards a stale restore request.
  assert.match(
    newChatScreen,
    /if \(step === 2\) \{\s*messageRef\.current\?\.focus\(\);\s*\} else \{\s*restoreComposerFocusRef\.current = false;\s*\}/,
  );

  const startAt = newChatScreen.indexOf("async function start()");
  const startEnd = newChatScreen.indexOf("const canSendRequest", startAt);
  assert.ok(startAt > 0 && startEnd > startAt);
  const start = newChatScreen.slice(startAt, startEnd);

  // Early validation, mint failure and request failure stay on the page and
  // restore the guarded focus request.
  assert.match(
    start,
    /bodyOverLimit\s*\) \{\s*restoreComposerFocusIfRequested\(\);\s*return;\s*\}/,
  );
  assert.match(
    start,
    /if \(!generated\) \{[\s\S]*?setBusy\(null\);\s*\}\s*restoreComposerFocusIfRequested\(\);\s*return;\s*\}/,
  );
  assert.match(
    start,
    /if \(mounted\.current\) \{\s*setError\(t\.newChat\.failed\);\s*setBusy\(null\);\s*\}\s*restoreComposerFocusIfRequested\(\);/,
  );

  // A successful send (direct or persisted row) navigates away and clears the
  // restore request instead of pulling focus back.
  assert.match(
    start,
    /ticket\.current = null;\s*restoreComposerFocusRef\.current = false;\s*if \(mounted\.current\) \{\s*onOpenConversation\(to, "requested"\);\s*\}/,
  );
  assert.match(
    start,
    /if \(persisted\) \{\s*ticket\.current = null;\s*restoreComposerFocusRef\.current = false;\s*if \(mounted\.current\) \{\s*onOpenConversation\(to, "requested"\);\s*\}\s*return;\s*\}/,
  );

  // Timeout fail-closed and compositionend both re-arm only after consuming
  // the pending commit. Both call start() and then restore in the same callback;
  // start() keeps its own success clears and failure catch fallback.
  assert.equal(
    (
      newChatScreen.match(
        /void start\(\);\s*restoreComposerFocusIfRequested\(\);/g,
      ) ?? []
    ).length,
    2,
  );
  assert.match(
    newChatScreen,
    /const restoreFocus = restoreComposerFocusRef\.current;\s*if \(!takePendingSend\(\)\) \{\s*return;\s*\}\s*if \(restoreFocus\) \{\s*restoreComposerFocusRef\.current = true;\s*\}[\s\S]*?const current = messageRef\.current\?\.value \?\? "";\s*if \(!current\.trim\(\) \|\| current === initial\) \{\s*restoreComposerFocusIfRequested\(\);\s*return;\s*\}\s*setText\(current\);\s*setError\(""\);\s*committedTextRef\.current = current;\s*void start\(\);\s*restoreComposerFocusIfRequested\(\);/,
  );
  assert.match(
    newChatScreen,
    /onCompositionEnd=\{\(event\) => \{\s*composingRef\.current = false;\s*(?:if \(iosSendCommitRef\.current\) \{[\s\S]*?\}\s*)?const restoreFocus = restoreComposerFocusRef\.current;\s*if \(!takePendingSend\(\)\) \{\s*return;\s*\}\s*if \(restoreFocus\) \{\s*restoreComposerFocusRef\.current = true;\s*\}\s*const committed = event\.currentTarget\.value;/,
  );
});

test("over the limit the send button is disabled and a hint shows", () => {
  assert.match(chatScreen, /const overLimit = draftState === "over"/);
  assert.match(chatScreen, /if \(textInFlight\.current \|\| locked \|\| overLimit\) \{/);
  assert.match(
    chatScreen,
    /const canSend =\s*\n\s*draft\.trim\(\)\.length > 0 && !locked && !overLimit && online;/,
  );
  assert.doesNotMatch(chatScreen, /disabled=\{!canSend\}/);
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
