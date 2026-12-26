import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { Message } from "@keel/contracts";

import { STRINGS } from "../src/i18n.ts";
import {
  mediaFailureCopy,
  outboxBubbleModel,
  visibleOutboxItems,
  visibleThreadMessages,
} from "../src/outbox.ts";
import type { OutboxItem } from "../src/sendQueue.ts";

const bubbleSource = readFileSync(
  new URL("../src/OutboxBubble.tsx", import.meta.url),
  "utf8",
);
const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);

function outboxItem(
  overrides: Partial<OutboxItem> & Pick<OutboxItem, "to" | "kind">,
): OutboxItem {
  return {
    id: "q-1",
    clientId: "client-1",
    attachmentId: null,
    uploadId: null,
    messageId: null,
    rowId: null,
    mediaId: null,
    source: null,
    previewPath: null,
    createdAt: 1_000,
    sentAt: null,
    state: "waiting",
    stage: null,
    progress: null,
    errorCode: null,
    taskId: null,
    attempts: 0,
    seq: 1,
    ...overrides,
  };
}

function messageRow(
  overrides: Partial<Message> & Pick<Message, "id" | "address">,
): Message {
  return {
    direction: "out",
    status: "sent",
    sentAt: 1_000,
    ...overrides,
  };
}

const kinds = ["text", "image", "voice"] as const;

test("visibleOutboxItems keeps unclaimed items and drops claimed ones", () => {
  const pending = outboxItem({ to: "kl1a", kind: "text" });
  const accepted = outboxItem({
    to: "kl1a",
    kind: "text",
    id: "q-2",
    clientId: "client-2",
    messageId: "m-2",
    state: "sent",
  });
  const boundFailure = outboxItem({
    to: "kl1a",
    kind: "text",
    id: "q-3",
    clientId: "client-3",
    rowId: "m-3",
    state: "failed",
    errorCode: "SEND_FAILED",
  });
  const messages = [
    messageRow({ id: "m-2", address: "kl1a" }),
    messageRow({ id: "m-3", address: "kl1a", status: "failed" }),
  ];
  const visible = visibleOutboxItems([pending, accepted, boundFailure], messages);
  assert.deepEqual(
    visible.map((item) => item.id),
    [pending.id],
  );
});

test("a row that arrived before the response claims the item by mediaId", () => {
  const image = outboxItem({
    to: "kl1a",
    kind: "image",
    mediaId: "media-7",
    state: "sent",
  });
  const messages = [
    messageRow({
      id: "row-7",
      address: "kl1a",
      kind: "media",
      attachments: [
        {
          attachmentId: "attachment-7",
          kind: "image",
          mime: "image/jpeg",
          plaintextSize: 10,
          mediaId: "media-7",
        },
      ],
    }),
  ];
  assert.equal(visibleOutboxItems([image], messages).length, 0);
});

test("a persisted sending row yields to the in-flight outbox item", () => {
  const text = outboxItem({
    to: "kl1a",
    kind: "text",
    clientId: "client-9",
    text: "hello",
    state: "sending",
  });
  const messages = [
    messageRow({
      id: "m-9",
      address: "kl1a",
      clientId: "client-9",
      status: "sending",
      text: "hello",
    }),
  ];
  assert.deepEqual(
    visibleOutboxItems([text], messages).map((item) => item.id),
    [text.id],
  );
  assert.equal(visibleThreadMessages([text], messages).length, 0);
});

test("an accepted item hands over to its persisted row without doubling", () => {
  const text = outboxItem({
    to: "kl1a",
    kind: "text",
    clientId: "client-9",
    messageId: "m-9",
    state: "sent",
  });
  const messages = [
    messageRow({
      id: "m-9",
      address: "kl1a",
      clientId: "client-9",
      status: "sending",
    }),
  ];
  assert.equal(visibleOutboxItems([text], messages).length, 0);
  assert.deepEqual(
    visibleThreadMessages([text], messages).map((row) => row.id),
    ["m-9"],
  );
});

test("a failed item owns a stale sending row and yields to a failed row", () => {
  const failed = outboxItem({
    to: "kl1a",
    kind: "text",
    clientId: "client-9",
    state: "failed",
    errorCode: "NETWORK",
  });
  const stale = [
    messageRow({
      id: "m-9",
      address: "kl1a",
      clientId: "client-9",
      status: "sending",
    }),
  ];
  assert.equal(visibleOutboxItems([failed], stale).length, 1);
  assert.equal(visibleThreadMessages([failed], stale).length, 0);
  const persisted = [
    messageRow({
      id: "m-9",
      address: "kl1a",
      clientId: "client-9",
      status: "failed",
    }),
  ];
  assert.equal(visibleOutboxItems([failed], persisted).length, 0);
  assert.deepEqual(
    visibleThreadMessages([failed], persisted).map((row) => row.id),
    ["m-9"],
  );
});

test("a self-healed delivered row takes over from a failed item", () => {
  const failed = outboxItem({
    to: "kl1a",
    kind: "text",
    clientId: "client-9",
    state: "failed",
    errorCode: "NETWORK",
  });
  const healed = [
    messageRow({
      id: "m-9",
      address: "kl1a",
      clientId: "client-9",
      status: "delivered",
    }),
  ];
  assert.equal(visibleOutboxItems([failed], healed).length, 0);
  assert.deepEqual(
    visibleThreadMessages([failed], healed).map((row) => row.id),
    ["m-9"],
  );
});

test("rows from another conversation never hide an item", () => {
  const text = outboxItem({
    to: "kl1a",
    kind: "text",
    messageId: "m-9",
    state: "sent",
  });
  const messages = [messageRow({ id: "m-9", address: "kl1b" })];
  assert.equal(visibleOutboxItems([text], messages).length, 1);
});

test("canceled items are never rendered", () => {
  const canceled = outboxItem({ to: "kl1a", kind: "image", state: "canceled" });
  assert.equal(visibleOutboxItems([canceled], []).length, 0);
});

test("waiting shows the queued copy for every kind", () => {
  for (const kind of kinds) {
    const model = outboxBubbleModel(
      outboxItem({ to: "kl1a", kind, state: "waiting" }),
      STRINGS.en.chat,
    );
    assert.equal(model.label, STRINGS.en.chat.outboxQueued);
    assert.equal(model.status, "sending");
    assert.equal(model.retryable, false);
    assert.equal("failed" in model, false);
  }
});

test("media stages use the encryption and upload copy", () => {
  const encrypting = outboxBubbleModel(
    outboxItem({ to: "kl1a", kind: "image", state: "encrypting" }),
    STRINGS.en.chat,
  );
  assert.equal(encrypting.label, STRINGS.en.chat.mediaEncrypting);
  assert.equal(encrypting.status, "sending");
  const uploading = outboxBubbleModel(
    outboxItem({ to: "kl1a", kind: "voice", state: "uploading" }),
    STRINGS.en.chat,
  );
  assert.equal(uploading.label, STRINGS.en.chat.mediaUploading);
  assert.equal(uploading.status, "sending");
});

test("accepted items wait for their row without claiming success", () => {
  const text = outboxBubbleModel(
    outboxItem({ to: "kl1a", kind: "text", state: "sent" }),
    STRINGS.en.chat,
  );
  assert.equal(text.label, STRINGS.en.chat.outboxSyncing);
  assert.equal(text.status, "sending");
  for (const kind of ["image", "voice"] as const) {
    const media = outboxBubbleModel(
      outboxItem({ to: "kl1a", kind, state: "sent" }),
      STRINGS.en.chat,
    );
    assert.equal(media.label, STRINGS.en.chat.mediaUploadedWaiting);
    assert.equal(media.status, "sending");
  }
});

test("sending uses the medium and every state maps to the narrow status union", () => {
  const sending = outboxBubbleModel(
    outboxItem({ to: "kl1a", kind: "text", state: "sending" }),
    STRINGS.en.chat,
  );
  assert.equal(sending.label, STRINGS.en.chat.sending);
  assert.equal(sending.status, "sending");
  const canceled = outboxBubbleModel(
    outboxItem({ to: "kl1a", kind: "image", state: "canceled" }),
    STRINGS.en.chat,
  );
  assert.deepEqual(canceled, { label: "", status: null, retryable: false });
});

test("failures use per-kind copy and offer Retry", () => {
  const expected = {
    text: STRINGS.en.chat.sendFailed,
    image: STRINGS.en.chat.mediaSendFailed,
    voice: STRINGS.en.chat.voiceSendFailed,
  };
  for (const kind of kinds) {
    const model = outboxBubbleModel(
      outboxItem({ to: "kl1a", kind, state: "failed" }),
      STRINGS.en.chat,
    );
    assert.equal(model.label, expected[kind]);
    assert.equal(model.status, "failed");
    assert.equal(model.retryable, true);
  }
  const expired = outboxBubbleModel(
    outboxItem({ to: "kl1a", kind: "text", state: "expired" }),
    STRINGS.en.chat,
  );
  assert.equal(expired.label, STRINGS.en.chat.expired);
  assert.equal(expired.status, "expired");
  assert.equal(expired.retryable, true);
});

test("BLOCKED failures use the short not-delivered copy for every kind", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const copy = STRINGS[locale].chat;
    for (const kind of kinds) {
      const model = outboxBubbleModel(
        outboxItem({
          to: "kl1a",
          kind,
          state: "failed",
          errorCode: "BLOCKED",
        }),
        copy,
      );
      assert.deepEqual(model, {
        label: copy.failed,
        status: "failed",
        retryable: true,
      });
      assert.doesNotMatch(
        model.label,
        /blocked|block|拉黑|拒绝/i,
      );
    }
  }
  // The generic fallback used by attachment errors stays a short copy, never
  // the server message or a long blocked sentence.
  const en = STRINGS.en.chat;
  assert.equal(mediaFailureCopy("BLOCKED", en.attachFailed, en), en.attachFailed);
  assert.equal(
    mediaFailureCopy("NETWORK", en.mediaSendFailed, en),
    en.mediaSendFailed,
  );
});

test("image failures map size and format codes to dedicated copy", () => {
  const en = STRINGS.en.chat;
  const zh = STRINGS["zh-Hans"].chat;
  assert.equal(en.mediaTooLarge, "This photo is over the 10 MB limit.");
  assert.equal(
    en.mediaFormatUnsupported,
    "This format isn’t supported. Use JPEG, PNG or WebP.",
  );
  assert.equal(zh.mediaTooLarge, "照片超过 10 MB 上限。");
  assert.equal(
    zh.mediaFormatUnsupported,
    "不支持此格式，请使用 JPEG、PNG 或 WebP。",
  );
  for (const [errorCode, label, retryable] of [
    ["MEDIA_TOO_LARGE", en.mediaTooLarge, true],
    ["MEDIA_FORMAT_UNSUPPORTED", en.mediaFormatUnsupported, true],
    ["NETWORK", en.mediaSendFailed, true],
    [null, en.mediaSendFailed, true],
  ] as const) {
    const model = outboxBubbleModel(
      outboxItem({
        to: "kl1a",
        kind: "image",
        state: "failed",
        errorCode,
      }),
      en,
    );
    assert.equal(model.label, label);
    assert.equal(model.status, "failed");
    assert.equal(model.retryable, retryable);
  }
  // Voice and text keep their original failure copy.
  for (const kind of ["text", "voice"] as const) {
    const model = outboxBubbleModel(
      outboxItem({
        to: "kl1a",
        kind,
        state: "failed",
        errorCode: "MEDIA_TOO_LARGE",
      }),
      en,
    );
    assert.equal(
      model.label,
      kind === "text" ? en.sendFailed : en.voiceSendFailed,
    );
  }
  assert.equal(
    mediaFailureCopy("MEDIA_TOO_LARGE", en.attachFailed, zh),
    zh.mediaTooLarge,
  );
  assert.equal(
    mediaFailureCopy("MEDIA_FORMAT_UNSUPPORTED", en.attachFailed, en),
    en.mediaFormatUnsupported,
  );
  assert.equal(mediaFailureCopy("NETWORK", en.attachFailed, en), en.attachFailed);
  assert.equal(mediaFailureCopy(null, en.attachFailed, en), en.attachFailed);
});

test("ChatScreen wires dedicated media copy at attach and draft errors", () => {
  const chatScreen = readFileSync(
    new URL("../src/ChatScreen.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    chatScreen,
    /isMediaBusyCode\(code\)\s*\? t\.media\.busy\s*: mediaFailureCopy\(code, t\.chat\.attachFailed, t\.chat\)/,
  );
  assert.match(
    chatScreen,
    /const mediaFlowFailure =\s*mediaFlow\.phase === "failed" && mediaFlow\.code !== "BLOCKED"\s*\? mediaFailureCopy\(mediaFlow\.code, t\.chat\.attachFailed, t\.chat\)\s*: "";/,
  );
  assert.match(
    chatScreen,
    /const activeSendAlert = genericAlert \|\| blockedAlertText \|\| "";/,
  );
  assert.match(
    chatScreen,
    /\{activeSendAlert \? \(\s*<p\s+className="lock-error chat-send-error"\s+role="alert"\s+aria-live="assertive"\s*>\s*\{activeSendAlert\}\s*<\/p>\s*\) : null\}/,
  );
});

test("the Chinese copy follows the same states", () => {
  const zh = STRINGS["zh-Hans"].chat;
  const queued = outboxBubbleModel(
    outboxItem({ to: "kl1a", kind: "image", state: "waiting" }),
    zh,
  );
  assert.equal(queued.label, "排队中");
  const syncing = outboxBubbleModel(
    outboxItem({ to: "kl1a", kind: "text", state: "sent" }),
    zh,
  );
  assert.equal(syncing.label, "同步中…");
  const failed = outboxBubbleModel(
    outboxItem({ to: "kl1a", kind: "voice", state: "failed" }),
    zh,
  );
  assert.equal(failed.label, "语音发送失败，请重试。");
  assert.equal(failed.status, "failed");
});

test("OutboxBubble renders each kind through the shared bubble classes", () => {
  assert.match(
    bubbleSource,
    /msg me outbox-bubble outbox-\$\{item\.kind\}/,
  );
  assert.match(bubbleSource, /<div className="body">\{item\.text \?\? ""\}<\/div>/);
  assert.match(bubbleSource, /className="msg-media"/);
  assert.match(bubbleSource, /className="media-bubble-image"/);
  assert.match(bubbleSource, /className="msg-voice"/);
  assert.match(bubbleSource, /formatVoiceDuration\(item\.source\?\.durationMs/);
  // Natural-size cap identical to the committed bubble sites.
  assert.match(bubbleSource, /min\(\$\{width\}px, 68vw, 260px\)/);
  assert.match(bubbleSource, /outboxBubbleModel\(item, t\.chat\)/);
});

test("OutboxBubble wires status, retry and the image preview callback", () => {
  assert.match(bubbleSource, /import \{ MessageStatusIcon \} from "\.\/MessageStatusIcon\.tsx";/);
  assert.match(
    bubbleSource,
    /const statusWrap =\s*model\.status === "failed" \|\|\s*\(model\.status === "sending" &&\s*item\.kind !== "text" &&\s*item\.state === "sent"\);/,
  );
  assert.match(
    bubbleSource,
    /const statusClass = model\.status\s*\? `msg-status \$\{model\.status\}\$\{statusWrap \? " wrap" : ""\}`\s*: "";/,
  );
  assert.match(
    bubbleSource,
    /\{model\.status \? \(\s*<span\s+className=\{statusClass\}\s+role="img"\s+aria-label=\{model\.label\}\s*>\s*\{model\.status !== "sending" \? \(\s*<span className="status-text">\{model\.label\}<\/span>\s*\) : null\}\s*<MessageStatusIcon status=\{model\.status\} \/>\s*<\/span>\s*\) : null\}/,
  );
  assert.match(bubbleSource, /model\.retryable && onRetry/);
  assert.match(
    bubbleSource,
    /<div className="msg-line">\s*\{model\.retryable && onRetry \? \(\s*<button\s+className="ghost msg-retry"/,
  );
  assert.match(bubbleSource, /onRetry\(item\.id\)/);
  assert.match(bubbleSource, /disabled=\{retrying\}/);
  assert.match(bubbleSource, /aria-busy=\{retrying \? true : undefined\}/);
  assert.match(bubbleSource, /\{retrying \? "…" : t\.retry\}/);
  assert.match(bubbleSource, /if \(!retrying\)/);
  assert.match(bubbleSource, /onOpenImage\?\.\(item\)/);
  assert.match(bubbleSource, /showTime = true/);
  assert.match(bubbleSource, /\{\(showTime \|\| model\.status\) \? \(/);
  assert.match(bubbleSource, /\{showTime \? \(\s*<span className="msg-time">/);
  assert.match(bubbleSource, /formatMessageTime\(item\.createdAt, locale\)/);
  assert.doesNotMatch(bubbleSource, /model\.failed/);
});

test("wrap triggers only for media accepted-waiting and every failed state", () => {
  const bubbleSource = readFileSync(
    new URL("../src/OutboxBubble.tsx", import.meta.url),
    "utf8",
  );
  const wrapRule = styles.match(/^\.msg-status\.wrap \{[^}]*\}/m);
  assert.ok(wrapRule, "the wrap status rule exists");
  assert.match(wrapRule[0], /white-space: normal/);
  assert.match(wrapRule[0], /align-items: flex-start/);
  assert.match(wrapRule[0], /text-align: left/);
  assert.match(wrapRule[0], /flex: 0 1 auto/);
  assert.match(wrapRule[0], /min-width: 0/);
  assert.match(wrapRule[0], /max-width: min\(190px, calc\(100% - 34px\)\)/);
  assert.match(
    styles,
    /^\.msg-status\.wrap \.st \{\s*margin-top: 1px;\s*\}/m,
  );
  assert.match(
    styles,
    /^\.msg-status\.wrap \.status-text \{\s*min-width: 0;\s*overflow-wrap: anywhere;\s*\}/m,
  );
  // The later outbox rule must not cancel wrap: only non-wrap stays nowrap.
  assert.match(
    styles,
    /^\.outbox-row \.msg-status:not\(\.wrap\) \{\s*white-space: nowrap;\s*\}/m,
  );
  assert.doesNotMatch(styles, /^\.outbox-row \.msg-status \{\s*white-space: nowrap;/m);
  assert.match(bubbleSource, /item\.kind !== "text"/);
  assert.match(bubbleSource, /item\.state === "sent"/);
  assert.match(bubbleSource, /model\.status === "failed"/);
});

test("outbox styles reuse the media bubble sizes and add no new width rule", () => {
  const rule = styles.match(/^\.outbox-bubble \{[^}]*\}/m);
  assert.ok(rule, "the outbox-bubble rule exists");
  const skeleton = styles.match(/^\.outbox-bubble \.msg-media-skeleton \{[^}]*\}/m);
  assert.ok(skeleton, "the outbox skeleton rule exists");
  assert.match(skeleton[0], /width: 220px/);
  assert.match(skeleton[0], /max-width: min\(68vw, 260px\)/);
  assert.doesNotMatch(styles, /^\.outbox-bubble \.msg-media \{/m);
  assert.doesNotMatch(styles, /^\.outbox-bubble \.media-bubble-image \{[^}]*width:/m);
});
