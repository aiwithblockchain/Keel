import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { STRINGS } from "../src/i18n.ts";

const i18nSource = readFileSync(
  new URL("../src/i18n.ts", import.meta.url),
  "utf8",
);
const locales = ["en", "zh-Hans"] as const;

function legalCommunityTexts(locale: (typeof locales)[number]): string[] {
  const t = STRINGS[locale];
  return [
    ...t.onboarding.docs.community.blocks.map((block) =>
      block.kind === "list" ? block.items.join("\n") : block.text,
    ),
    ...t.settings.docs.communityReporting.blocks.map((block) =>
      block.kind === "list" ? block.items.join("\n") : block.text,
    ),
  ];
}

test("the four legal community paragraphs carry the immediate unblock wording", () => {
  for (const text of legalCommunityTexts("en")) {
    assert.match(text, /messages in either direction can’t be delivered/);
    assert.match(text, /Unblocking takes effect immediately/);
    assert.doesNotMatch(text, /24 hours|after unblocking, a new request is possible/i);
  }
  for (const text of legalCommunityTexts("zh-Hans")) {
    assert.match(text, /拉黑期间双方的消息都无法送达/);
    assert.match(text, /解除拉黑后立即生效/);
    assert.doesNotMatch(text, /24 小时|需等待/);
  }
  // Both en and both zh legal locations are present.
  assert.equal(
    (
      i18nSource.match(
        /Unblocking takes effect immediately: accepted conversations resume, and people who weren’t accepted can send a new request right away/g,
      ) ?? []
    ).length,
    2,
  );
  assert.equal(
    (
      i18nSource.match(
        /解除拉黑后立即生效：已接受的会话直接恢复通信；未被接受的对方可以立即重新发送请求/g,
      ) ?? []
    ).length,
    2,
  );
});

test("new blocked send and new chat copy exist in both locales", () => {
  assert.equal(
    STRINGS.en.chat.blockedSend,
    "You’ve been blocked. This message couldn’t be delivered.",
  );
  assert.equal(
    STRINGS["zh-Hans"].chat.blockedSend,
    "你已经被拉黑，消息无法送达。",
  );
  assert.equal(
    STRINGS.en.chat.blockedSendOwn,
    "Not delivered. You blocked this person. Unblock them to send again.",
  );
  assert.equal(
    STRINGS["zh-Hans"].chat.blockedSendOwn,
    "消息无法送达。你已拉黑对方，解除拉黑后可重新发送。",
  );
  assert.equal(
    STRINGS.en.newChat.blocked,
    "You’ve been blocked. You can’t send a request to start a conversation.",
  );
  assert.equal(
    STRINGS["zh-Hans"].newChat.blocked,
    "你已经被拉黑，无法发送建立会话的请求。",
  );
  assert.equal(
    STRINGS.en.newChat.blockedOwn,
    "Not delivered. You blocked this person, so you can’t send a request. Unblock them to send again.",
  );
  assert.equal(
    STRINGS["zh-Hans"].newChat.blockedOwn,
    "消息无法送达：你已拉黑对方，无法发送建立会话的请求。解除拉黑后可重新发送。",
  );
});

test("block and request copy has no cooldown or 24-hour remnants", () => {
  for (const locale of locales) {
    const t = STRINGS[locale];
    for (const text of [
      t.chat.blockedNotice,
      t.chat.notDeliveredNotice,
      t.chat.blockedPlaceholder,
      t.requests.rejectBody,
      t.blocked.note,
      t.blocked.unblocked,
      t.blocked.blockConfirmSend,
      t.blocked.blockConfirmUndo,
      t.blocked.blockedToast,
      ...legalCommunityTexts(locale),
    ]) {
      assert.doesNotMatch(text, /24 hours|24 小时|cooldown|冷却/i);
    }
    assert.equal("unblockedHours" in t.blocked, false);
  }
  assert.equal(
    STRINGS.en.blocked.unblocked,
    "Unblocked. Effective immediately.",
  );
  assert.equal(
    STRINGS["zh-Hans"].blocked.unblocked,
    "已解除拉黑，立即生效。",
  );
  assert.match(
    STRINGS.en.requests.rejectBody,
    /after unblocking, they can send a request again right away/,
  );
  assert.match(
    STRINGS["zh-Hans"].requests.rejectBody,
    /解除后对方可以立即重新发送请求/,
  );
  assert.doesNotMatch(i18nSource, /unblockedHours/);
});
