import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { STRINGS, mediaSendLabel } from "../src/i18n.ts";

const chatScreen = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);

function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `${end} follows ${start}`);
  return source.slice(from, to);
}

test("the send label follows the kernel stages in English", () => {
  const en = STRINGS.en.chat;
  assert.equal(mediaSendLabel("encrypting", 0, en), "Encrypting…");
  // The kernel reports last_done == total when encryption ends; that is not
  // "uploaded" and must not read as the confirmation wait.
  assert.equal(mediaSendLabel("encrypting", 1, en), "Encrypting…");
  assert.equal(mediaSendLabel("uploading", null, en), "Uploading…");
  assert.equal(
    mediaSendLabel(null, 1, en),
    "Uploaded, waiting for confirmation",
  );
});

test("the send label follows the kernel stages in Chinese", () => {
  const zh = STRINGS["zh-Hans"].chat;
  assert.equal(mediaSendLabel("encrypting", 0, zh), "加密中…");
  assert.equal(mediaSendLabel("encrypting", 1, zh), "加密中…");
  assert.equal(mediaSendLabel("uploading", null, zh), "上传中…");
  assert.equal(mediaSendLabel(null, 1, zh), "已上传，等待确认");
});

test("no stage and no completed send renders no label", () => {
  const en = STRINGS.en.chat;
  assert.equal(mediaSendLabel(null, null, en), null);
  assert.equal(mediaSendLabel(null, 0, en), null);
  assert.equal(mediaSendLabel(null, 0.5, en), null);
});

test("no percentage copy survives anywhere", () => {
  assert.doesNotMatch(chatScreen, /Math\.round\(sendProgress \* 100\)/);
  assert.doesNotMatch(chatScreen, /mediaSendStatus|mediaUploadingPercent/);
  // Q1-3 moved per-item status into the outbox bubble; the chat screen no
  // longer renders a send label of its own.
  assert.doesNotMatch(chatScreen, /mediaSendLabel/);
});

test("an image send no longer blocks the microphone", () => {
  const mic = slice(
    chatScreen,
    "aria-label={t.chat.recordVoice}",
    "onPointerDown",
  );
  assert.match(mic, /disabled=\{attachMenu \|\| membersOnly\}/);
  assert.doesNotMatch(mic, /mediaFlow|sending/);

  // The recording chain itself is not gated on the image flow either.
  const startVoice = slice(
    chatScreen,
    "async function startVoice()",
    "async function finishVoice(",
  );
  assert.doesNotMatch(startVoice, /mediaFlow/);
});

test("the text send path stays independent of the media flow", () => {
  const send = slice(chatScreen, "function send()", "async function retry(");
  assert.match(send, /if \(textInFlight\.current \|\| locked \|\| overLimit\) \{/);
  assert.doesNotMatch(send, /mediaFlow/);

  const textarea = slice(
    chatScreen,
    "className=\"composer-input\"",
    "onCompositionStart",
  );
  assert.match(textarea, /disabled=\{locked\}/);
});
