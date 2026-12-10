import assert from "node:assert/strict";
import test from "node:test";

import type { ConversationSummary, Message } from "@keel/contracts";

import {
  conversationPreview,
  displayAddress,
  excludeInboundRequests,
  formatConversationTime,
  formatMessageTime,
  mergeMessages,
  mergeOlderMessages,
  newClientId,
  shortAddress,
  sortConversations,
  unreadLabel,
} from "../src/chats.ts";

function row(
  address: string,
  lastMessageAt?: number,
  extra: Partial<ConversationSummary> = {},
): ConversationSummary {
  return { address, unread: 0, relation: "accepted", lastMessageAt, ...extra };
}

test("unread badges cap at 99+", () => {
  assert.equal(unreadLabel(0), "0");
  assert.equal(unreadLabel(7), "7");
  assert.equal(unreadLabel(99), "99");
  assert.equal(unreadLabel(100), "99+");
});

test("rows sort by most recent activity and keep order without timestamps", () => {
  const sorted = sortConversations([
    row("keel1old", 100),
    row("keel1none"),
    row("keel1new", 300),
    row("keel1mid", 200),
  ]);
  assert.deepEqual(
    sorted.map((conversation) => conversation.address),
    ["keel1new", "keel1mid", "keel1old", "keel1none"],
  );
});

test("the address fallback keeps the KL prefix and shortens long addresses", () => {
  assert.equal(displayAddress("keel1abc"), "KL1abc");
  assert.equal(shortAddress("short"), "short");
  assert.equal(
    shortAddress("keel1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u"),
    "KL1qdev0alic…r1y4u",
  );
});

test("inbound requests leave the main list; sender pending and accepted stay", () => {
  const list = [
    row("keel1inbound", 1, { relation: "requested" }),
    row("keel1pending", 2, { relation: "requested" }),
    row("keel1accepted", 3),
  ];
  const visible = excludeInboundRequests(list, ["keel1inbound"]);
  assert.deepEqual(
    visible.map((conversation) => conversation.address),
    ["keel1pending", "keel1accepted"],
  );
});

test("an empty request list changes nothing and addresses compare exactly", () => {
  const list = [row("keel1a", 1, { relation: "requested" }), row("keel1b", 2)];
  assert.deepEqual(excludeInboundRequests(list, []), list);
  // No case folding: a differently-cased peer is a different address.
  assert.deepEqual(
    excludeInboundRequests(list, ["KEEL1A"]).map((conversation) => conversation.address),
    ["keel1a", "keel1b"],
  );
});

test("the preview falls back when the core has no plaintext", () => {
  assert.equal(conversationPreview(row("keel1a"), "No messages yet"), "No messages yet");
  assert.equal(
    conversationPreview(row("keel1a", 1, { lastPreview: "  hi  " }), "No messages yet"),
    "hi",
  );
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
    row("keel1nan", Number.NaN),
    row("keel1recent", 5),
  ]);
  assert.deepEqual(
    sorted.map((conversation) => conversation.address),
    ["keel1recent", "keel1nan"],
  );
});

test("merging the newest page keeps history and takes fresh statuses", () => {
  const message = (
    id: string,
    status: Message["status"],
    sentAt = 1,
  ): Message => ({
    id,
    address: "keel1peer",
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
    address: "keel1peer",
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
