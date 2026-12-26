import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { ConversationSummary, Message } from "@keel/contracts";
import { deliveryStatusToMessageStatus } from "@keel/contracts";

import {
  chatNoticeState,
  composerLocked,
  conversationRequestState,
  conversationSubtitle,
  conversationUnread,
  displayAddress,
  formatConversationTime,
  formatMessageTime,
  isRequestExpired,
  isUndeliveredRequestConversation,
  mergeMessages,
  mergeOlderMessages,
  messageBodyKind,
  newClientId,
  outgoingRequestExpired,
  peerTitle,
  requestCardBody,
  shortAddress,
  sortConversations,
  totalUnread,
  unreadLabel,
} from "../src/chats.ts";
import { STRINGS } from "../src/i18n.ts";

function row(
  address: string,
  lastMessageAt?: number,
  extra: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    address,
    unread: 0,
    relation: "accepted",
    lastMessageAt,
    peerAvatarId: 0,
    peerAvatarSource: "derived",
    ...extra,
  };
}

test("unread badges cap at 99+", () => {
  assert.equal(unreadLabel(0), "0");
  assert.equal(unreadLabel(7), "7");
  assert.equal(unreadLabel(99), "99");
  assert.equal(unreadLabel(100), "99+");
});

test("reading a conversation clears it from the list and badge total", () => {
  // Unread → enter the chat (kernel clears the row) → return: the refetched
  // list has unread 0, so the badge total drops by exactly that row while a
  // pending request still counts.
  let conversations = [row("kl1alice", undefined, { unread: 2 }), row("kl1bob")];
  assert.equal(totalUnread(conversations, 2), 4);

  conversations = [row("kl1alice"), row("kl1bob")];
  assert.equal(totalUnread(conversations, 2), 2);

  // Every conversation's unread adds up with the request count.
  const many = [
    row("kl1a", undefined, { unread: 1 }),
    row("kl1b", undefined, { unread: 3 }),
    row("kl1c"),
  ];
  assert.equal(totalUnread(many, 0), 4);
  assert.equal(totalUnread(many, 5), 9);
  assert.equal(totalUnread([], 0), 0);
});

test("rows sort by most recent activity and keep order without timestamps", () => {
  const sorted = sortConversations([
    row("kl1old", 100),
    row("kl1none"),
    row("kl1new", 300),
    row("kl1mid", 200),
  ]);
  assert.deepEqual(
    sorted.map((conversation) => conversation.address),
    ["kl1new", "kl1mid", "kl1old", "kl1none"],
  );
});

test("addresses display as one uppercase run with the prefixed KL1", () => {
  assert.equal(displayAddress("kl1abc"), "KL1ABC");
});

test("the address fallback uppercases then shortens long addresses", () => {
  assert.equal(shortAddress("short"), "SHORT");
  assert.equal(
    shortAddress("kl1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u2c6f8j0l2n4q6s8u0w2y4a6c8e0"),
    "KL1QDEV0ALIC…6C8E0",
  );
});

test("the peer title prefers the nickname and falls back to the short address", () => {
  const address =
    "kl1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u2c6f8j0l2n4q6s8u0w2y4a6c8e0";
  // A nickname is shown trimmed; absent or blank nicknames fall back.
  assert.equal(peerTitle("Alice", address), "Alice");
  assert.equal(peerTitle("  Alice  ", address), "Alice");
  assert.equal(peerTitle(undefined, address), shortAddress(address));
  assert.equal(peerTitle("   ", address), shortAddress(address));
  assert.equal(peerTitle(undefined, "short"), "SHORT");
});

test("conversation rows show a fixed label only when unread, never content", () => {
  assert.equal(conversationSubtitle(0, "New message"), "");
  assert.equal(conversationSubtitle(3, "New message"), "New message");
  // A row with a decrypted snippet still contributes no preview text.
  const withContent = row("kl1a", 1, {
    unread: 0,
    relation: "accepted",
    lastPreview: "secret text",
  });
  assert.equal(conversationSubtitle(withContent.unread, "New message"), "");
});

test("the expired request badge applies only to requested + expired", () => {
  assert.equal(
    isRequestExpired({ relation: "requested", lastMessageStatus: "expired" }),
    true,
  );
  assert.equal(
    isRequestExpired({ relation: "requested", lastMessageStatus: "delivered" }),
    false,
  );
  assert.equal(
    isRequestExpired({ relation: "accepted", lastMessageStatus: "expired" }),
    false,
  );
  assert.equal(isRequestExpired({ relation: "requested" }), false);
});

test("an expired outgoing request unlocks the composer", () => {
  const out = (status: Message["status"]) => ({
    direction: "out" as const,
    status,
  });
  const inbound = { direction: "in" as const, status: "delivered" as const };
  // The newest outgoing row decides; a later inbound message cannot mask it.
  assert.equal(outgoingRequestExpired("requested", [out("expired"), inbound]), true);
  assert.equal(outgoingRequestExpired("requested", [out("delivered")]), false);
  assert.equal(outgoingRequestExpired("accepted", [out("expired")]), false);
  assert.equal(outgoingRequestExpired("requested", []), false);
  assert.equal(composerLocked("requested", false), true);
  assert.equal(composerLocked("requested", true), false);
  assert.equal(chatNoticeState("requested", true), "expired");
  assert.equal(chatNoticeState("requested", false), "pending");
});

test("a rejected request unlocks the composer with neutral copy", () => {
  assert.equal(composerLocked("rejected", false), false);
  assert.equal(composerLocked("blocked", false), true);
  assert.equal(composerLocked("requested", false), true);
  assert.equal(composerLocked("requested", true), false);
  assert.equal(chatNoticeState("rejected", false), "rejected");
  assert.equal(
    STRINGS.en.chat.notDeliveredNotice,
    "Not delivered. You can send it again.",
  );
  assert.equal(
    STRINGS["zh-Hans"].chat.notDeliveredNotice,
    "消息未送达，可重新发送。",
  );
  // Neutral copy: no wording that names a block or a refusal.
  for (const strings of Object.values(STRINGS)) {
    assert.doesNotMatch(
      strings.chat.notDeliveredNotice,
      /block|reject|refus|拒绝|拉黑|屏蔽/i,
    );
  }
  assert.equal(
    STRINGS.en.chat.expiredRequestNotice,
    "Request expired. You can send again.",
  );
  assert.equal(
    STRINGS["zh-Hans"].chat.expiredRequestNotice,
    "请求已过期，可重新发送",
  );
});

test("a failed undelivered request row shows only a short failure", () => {
  const labels = {
    pending: "Pending",
    expired: "Request expired",
    failed: "Not delivered",
  };
  // C4 minimal判定: accepted/requested are excluded; other relations with a
  // failed newest message show the short failure, never pending/expired.
  for (const relation of ["none", "rejected"] as const) {
    const conversation = { relation, lastMessageStatus: "failed" as const };
    assert.equal(isUndeliveredRequestConversation(conversation), true);
    assert.equal(conversationRequestState(conversation, labels), labels.failed);
  }
  assert.equal(
    isUndeliveredRequestConversation({
      relation: "none",
      lastMessageStatus: "sent",
    }),
    false,
  );
  assert.equal(
    conversationRequestState(
      { relation: "none", lastMessageStatus: "sent" },
      labels,
    ),
    "",
  );
  // Accepted rows never show delivery status.
  for (const status of ["failed", "expired", "sent"] as const) {
    const accepted = { relation: "accepted" as const, lastMessageStatus: status };
    assert.equal(isUndeliveredRequestConversation(accepted), false);
    assert.equal(conversationRequestState(accepted, labels), "");
  }
  // Ordinary request rows keep their pending/expired behavior.
  assert.equal(
    conversationRequestState(
      { relation: "requested", lastMessageStatus: "failed" },
      labels,
    ),
    labels.pending,
  );
  assert.equal(
    conversationRequestState(
      { relation: "requested", lastMessageStatus: "expired" },
      labels,
    ),
    labels.expired,
  );
});

test("request cards show the decrypted preview and fall back without one", () => {
  const labels = { newRequest: "New message request", filtered: "Filtered" };
  assert.equal(requestCardBody("Hi there", labels, false), "Hi there");
  assert.equal(requestCardBody("  Hi there  ", labels, false), "Hi there");
  assert.equal(requestCardBody(undefined, labels, false), "New message request");
  assert.equal(requestCardBody(null, labels, false), "New message request");
  assert.equal(requestCardBody("   ", labels, false), "New message request");
  // Folded cards never show content, even when a preview exists: the preview
  // text must not reach the card body at all in that state.
  const foldedBody = requestCardBody("secret text", labels, true);
  assert.equal(foldedBody, "Filtered");
  assert.ok(!foldedBody.includes("secret"));
});

test("undecodable rows win over every other body kind", () => {
  const attachment = {
    attachmentId: "a1",
    kind: "image" as const,
    mime: "image/jpeg",
    plaintextSize: 10,
    mediaId: "m1",
  };
  const body = (
    message: Pick<Message, "kind" | "text" | "attachments" | "undecodable">,
  ) => messageBodyKind(message);
  const unknown = { kind: { kind: "unknown" as const, innerKind: 99 } };

  assert.equal(body({ undecodable: true }), "undecodable");
  assert.equal(body({ undecodable: true, text: "secret" }), "undecodable");
  assert.equal(
    body({ undecodable: true, text: "caption", attachments: [attachment] }),
    "undecodable",
  );
  assert.equal(body({ ...unknown, undecodable: true }), "undecodable");
  assert.equal(
    body({ kind: "media", attachments: [attachment], undecodable: true }),
    "undecodable",
  );
  // Direction plays no part: only inbound rows carry the flag, but rendering
  // is decided by the flag alone.
  assert.equal(
    messageBodyKind({
      undecodable: true,
      direction: "in",
    } as Pick<Message, "kind" | "text" | "attachments" | "undecodable">),
    "undecodable",
  );
  // false and absent fall through to the normal rules.
  assert.equal(body({ undecodable: false, text: "hi" }), "text");
  assert.equal(
    body({ undecodable: false, kind: "media", attachments: [attachment] }),
    "attachment",
  );
  assert.equal(body({ text: "hi" }), "text");

  assert.equal(
    STRINGS.en.chat.undecodableMessage,
    "A message could not be displayed.",
  );
  assert.equal(
    STRINGS["zh-Hans"].chat.undecodableMessage,
    "有一条消息无法显示。",
  );
});

test("delivery receipts map to chat bubble statuses", () => {
  assert.equal(deliveryStatusToMessageStatus("delivered"), "delivered");
  assert.equal(deliveryStatusToMessageStatus("undelivered"), "failed");
  assert.equal(deliveryStatusToMessageStatus("expired"), "expired");
});

test("message body kind sends unknown rows to the upgrade notice", () => {
  const attachment = {
    attachmentId: "a1",
    kind: "image" as const,
    mime: "image/jpeg",
    plaintextSize: 10,
    mediaId: "m1",
  };
  const body = (message: Pick<Message, "kind" | "text" | "attachments">) =>
    messageBodyKind(message);

  assert.equal(body({ kind: "text", text: "hi" }), "text");
  assert.equal(body({ kind: "text" }), "empty");
  assert.equal(body({ kind: "media", attachments: [attachment] }), "attachment");
  assert.equal(
    body({ kind: "media", text: "caption", attachments: [attachment] }),
    "attachment",
  );
  assert.equal(body({ kind: "media", text: "caption" }), "text");
  assert.equal(body({ kind: "media" }), "empty");
  // Rows from an older core may carry no kind at all; they stay text.
  assert.equal(body({ text: "legacy" }), "text");
  assert.equal(body({}), "empty");

  // Unknown wins even when the row carries text or attachment fields: a row
  // from a newer client must never render content, and direction is irrelevant.
  const unknown = { kind: { kind: "unknown" as const, innerKind: 99 } };
  assert.equal(body(unknown), "unknown");
  assert.equal(body({ ...unknown, text: "secret" }), "unknown");
  assert.equal(body({ ...unknown, attachments: [attachment] }), "unknown");
  assert.equal(
    messageBodyKind({
      ...unknown,
      text: "secret",
      direction: "in",
    } as Pick<Message, "kind" | "text" | "attachments">),
    "unknown",
  );

  assert.equal(
    STRINGS.en.chat.unknownMessage,
    "This message was sent by a newer version of Keel. Update the app to view it.",
  );
  assert.equal(
    STRINGS["zh-Hans"].chat.unknownMessage,
    "此消息来自更新版本的 Keel，请升级后查看。",
  );
});

// The encrypted-chat rule — the conversation list never displays message
// content — is upheld in the rendering code itself. A request card shows its
// locally decrypted preview only while unfolded; the list never reads one.
// These source guards keep it that way.
const srcDir = fileURLToPath(new URL("../src/", import.meta.url));

test("conversation list never references message previews", () => {
  const source = readFileSync(`${srcDir}ChatsScreen.tsx`, "utf8");
  assert.ok(!source.includes("lastPreview"), "ChatsScreen reads lastPreview");
  assert.ok(!/\.\s*preview\b/.test(source), "ChatsScreen accesses a preview field");
});

test("request cards reach previews only through requestCardBody", () => {
  const source = readFileSync(`${srcDir}RequestsScreen.tsx`, "utf8");
  const accesses = source.match(/\.\s*preview\b/g) ?? [];
  assert.equal(accesses.length, 1);
  // The single preview read is gated on auto-decrypt; the fallback path only
  // receives the sanitized value so a closed-state snapshot cannot leak it.
  assert.match(
    source,
    /const fallbackPreview = autoDecryptOn\s*\?\s*request\.preview\s*:\s*undefined;/,
  );
  assert.match(source, /requestCardBody\(\s*fallbackPreview,/);
  assert.doesNotMatch(source, /requestCardBody\(\s*request\.preview,/);
});

test("time renders nothing without a timestamp and dates for older rows", () => {
  const now = new Date(2026, 11, 10, 12, 0).getTime();
  assert.equal(formatConversationTime(now, undefined, "en-US"), "");
  assert.equal(
    formatConversationTime(now, new Date(2026, 2, 5, 9, 0).getTime(), "en-US"),
    "Mar 5",
  );
  assert.equal(
    formatConversationTime(now, new Date(2025, 11, 31, 9, 0).getTime(), "en-US"),
    "Dec 31, 2025",
  );
  const clock = formatConversationTime(
    now,
    new Date(2026, 11, 10, 8, 5).getTime(),
    "en-US",
  );
  assert.match(clock, /8:05|08:05/);
});

test("rows with a NaN timestamp sort last", () => {
  const sorted = sortConversations([
    row("kl1nan", Number.NaN),
    row("kl1recent", 5),
  ]);
  assert.deepEqual(
    sorted.map((conversation) => conversation.address),
    ["kl1recent", "kl1nan"],
  );
});

test("merging the newest page keeps history and takes fresh statuses", () => {
  const message = (
    id: string,
    status: Message["status"],
    sentAt = 1,
  ): Message => ({
    id,
    address: "kl1peer",
    direction: "out",
    status,
    sentAt,
  });
  const merged = mergeMessages(
    [message("m1", "delivered"), message("m2", "sent")],
    [message("m2", "failed"), message("m3", "sent")],
  );
  assert.deepEqual(
    merged.map((entry) => entry.id),
    ["m1", "m2", "m3"],
  );
  assert.equal(merged[1].status, "failed");
});

test("older pages prepend and never replace loaded rows", () => {
  const message = (id: string, text: string, localSeq: number): Message => ({
    id,
    address: "kl1peer",
    direction: "in",
    status: "delivered",
    sentAt: localSeq,
    localSeq,
    text,
  });
  const current = [message("c", "current c", 3), message("d", "current d", 4)];
  const page = [message("a", "older a", 1), message("b", "older b", 2), message("c", "stale c", 3)];
  const merged = mergeOlderMessages(current, page);
  assert.deepEqual(
    merged.map((entry) => entry.id),
    ["a", "b", "c", "d"],
  );
  assert.equal(merged.find((entry) => entry.id === "c")?.text, "current c");
  // Nothing new means the same array is kept untouched.
  assert.equal(mergeOlderMessages(merged, page), merged);
});

test("message times render a clock time and nothing for bad input", () => {
  assert.equal(formatMessageTime(Number.NaN, "en-US"), "");
  assert.equal(formatMessageTime(0, "en-US"), "");
  const at = new Date(2026, 11, 10, 18, 42).getTime();
  assert.match(formatMessageTime(at, "en-US"), /6:42|18:42/);
});

test("client ids are UUID v4 or unavailable", () => {
  const id = newClientId();
  assert.ok(
    id === null ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        id,
      ),
  );
});

test("mergeMessages drops rows inside the newest page window that vanished", () => {
  const msg = (id: string, localSeq?: number, status: Message["status"] = "delivered"): Message => ({
    id,
    address: "kl1peer",
    direction: "out",
    status,
    sentAt: localSeq ?? 1,
    ...(localSeq === undefined ? {} : { localSeq }),
    text: id,
  });
  const current = [
    msg("old", 1),
    msg("gone", 8),
    msg("updated", 7, "sent"),
    msg("optimistic"),
  ];
  const page = [msg("updated", 7, "delivered"), msg("fresh", 9)];
  const merged = mergeMessages(current, page, { hasMore: true });
  assert.deepEqual(
    merged.map((entry) => entry.id),
    ["old", "updated", "optimistic", "fresh"],
  );
  assert.equal(merged.find((entry) => entry.id === "updated")?.status, "delivered");
  // Pure and idempotent.
  const snapshot = current.map((entry) => ({ ...entry }));
  assert.deepEqual(mergeMessages(merged, page, { hasMore: true }), merged);
  assert.deepEqual(current, snapshot);
});

test("mergeMessages drops expired ids everywhere, even older pages", () => {
  const msg = (id: string, localSeq?: number): Message => ({
    id,
    address: "kl1peer",
    direction: "in",
    status: "delivered",
    sentAt: localSeq ?? 1,
    ...(localSeq === undefined ? {} : { localSeq }),
  });
  const current = [msg("ancient", 1), msg("fresh", 2), msg("optimistic")];
  const page = [msg("fresh", 2), msg("new", 3)];
  const merged = mergeMessages(current, page, {
    hasMore: true,
    expiredIds: new Set(["ancient", "new"]),
  });
  assert.deepEqual(
    merged.map((entry) => entry.id),
    ["fresh", "optimistic"],
  );
});

test("mergeMessages clears persisted rows on an empty final page but keeps optimistic ones", () => {
  const msg = (id: string, localSeq?: number): Message => ({
    id,
    address: "kl1peer",
    direction: "out",
    status: "sent",
    sentAt: localSeq ?? 1,
    ...(localSeq === undefined ? {} : { localSeq }),
  });
  const current = [msg("persisted", 4), msg("optimistic")];
  assert.deepEqual(
    mergeMessages(current, [], { hasMore: false }).map((entry) => entry.id),
    ["optimistic"],
  );
  // Without hasMore the legacy behavior keeps everything.
  assert.deepEqual(
    mergeMessages(current, []).map((entry) => entry.id),
    ["persisted", "optimistic"],
  );
});

test("mergeMessages keeps rows when the page carries no localSeq", () => {
  const msg = (id: string, localSeq?: number): Message => ({
    id,
    address: "kl1peer",
    direction: "in",
    status: "delivered",
    sentAt: localSeq ?? 1,
    ...(localSeq === undefined ? {} : { localSeq }),
  });
  const current = [msg("old", 1), msg("kept", 2), msg("optimistic")];
  const page = [msg("unsequenced")];
  const merged = mergeMessages(current, page, { hasMore: true });
  assert.deepEqual(
    merged.map((entry) => entry.id),
    ["old", "kept", "optimistic", "unsequenced"],
  );
});

test("degraded summaries tolerate missing status, timestamp and unread", () => {
  const degraded = row("kl1degraded", undefined, {
    relation: "requested",
    unread: 0,
  });
  delete degraded.lastMessageStatus;
  // Requested row whose last message was tombstoned: no expired badge is
  // invented from a missing status, and rendering helpers stay safe.
  assert.equal(isRequestExpired(degraded), false);
  assert.equal(formatConversationTime(1_700_000_000_000, degraded.lastMessageAt, "en"), "");
  assert.equal(peerTitle(degraded.peerNickname, degraded.address), shortAddress(degraded.address));
  assert.equal(conversationUnread(degraded.unread), 0);
  assert.deepEqual(
    sortConversations([degraded]).map((entry) => entry.address),
    [degraded.address],
  );
  assert.equal(totalUnread([degraded], 0), 0);

  // Missing / non-numeric counts never poison the row or the tab total.
  assert.equal(conversationUnread(undefined), 0);
  assert.equal(conversationUnread(null), 0);
  assert.equal(conversationUnread(Number.NaN), 0);
  assert.equal(conversationUnread(-3), 0);
  assert.equal(conversationUnread(4), 4);
  assert.equal(
    totalUnread([{ ...degraded, unread: undefined as unknown as number }], 2),
    2,
  );
});

test("mergeOlderMessages drops expired ids from older pages and current rows", () => {
  const msg = (id: string, localSeq: number): Message => ({
    id,
    address: "kl1peer",
    direction: "in",
    status: "delivered",
    sentAt: localSeq,
    localSeq,
    text: id,
  });
  const current = [msg("kept", 3), msg("gone", 2)];
  const page = [msg("older", 1), msg("gone-old", 0)];
  const merged = mergeOlderMessages(current, page, {
    expiredIds: new Set(["gone", "gone-old"]),
  });
  assert.deepEqual(
    merged.map((entry) => entry.id),
    ["older", "kept"],
  );
  // No extra rows and no filtered rows keeps the exact current reference.
  assert.equal(mergeOlderMessages(current, [], { expiredIds: new Set() }), current);
  assert.equal(
    mergeOlderMessages(current, [msg("kept", 3)], { expiredIds: new Set() }),
    current,
  );
  // A filtered current with no additions still returns the filtered array.
  const filtered = mergeOlderMessages(current, [], {
    expiredIds: new Set(["gone"]),
  });
  assert.notEqual(filtered, current);
  assert.deepEqual(
    filtered.map((entry) => entry.id),
    ["kept"],
  );
});

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

test("ChatsScreen refreshTick refreshes once ready without owning push navigation", () => {
  const chatsScreen = source("../src/ChatsScreen.tsx");
  assert.match(chatsScreen, /refreshTick\?: number;/);
  assert.match(chatsScreen, /onListReady\?: \(ready: boolean\) => void;/);
  assert.match(
    chatsScreen,
    /const listReady = isPushWakeReadyPhase\(phase\);\s*useEffect\(\(\) => \{\s*onListReadyRef\.current\?\.\(listReady\);\s*\}, \[listReady\]\);/,
  );
  assert.match(chatsScreen, /const lastRefreshTick = useRef\(refreshTick\);/);
  assert.match(chatsScreen, /const pendingRefreshTick = useRef\(false\);/);
  assert.match(
    chatsScreen,
    /if \(refreshTick !== lastRefreshTick\.current\) \{\s*lastRefreshTick\.current = refreshTick;\s*pendingRefreshTick\.current = true;\s*\}\s*if \(!pendingRefreshTick\.current \|\| !isPushWakeReadyPhase\(phase\)\) \{\s*return;\s*\}\s*pendingRefreshTick\.current = false;\s*runWakeRefresh\(\);/,
  );
  // The existing push-wake refresh path stays intact; ChatsScreen never
  // resolves message ids, calls messagePeerGet or opens a target itself.
  assert.match(
    chatsScreen,
    /core\.subscribeUiEvent\("push-wake", \(\) => \{\s*if \(!isPushWakeReadyPhase\(phaseRef\.current\)\) \{\s*pendingWakeRef\.current = true;\s*return;\s*\}\s*runWakeRefresh\(\);\s*\}\)/,
  );
  assert.ok(!chatsScreen.includes("messagePeerGet"));
  assert.ok(!chatsScreen.includes("pendingPushTarget"));
  assert.ok(!chatsScreen.includes("message_peer_get"));
});
