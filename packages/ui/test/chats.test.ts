import assert from "node:assert/strict";
import test from "node:test";

import type { ConversationSummary } from "@keel/contracts";

import {
  conversationPreview,
  displayAddress,
  formatConversationTime,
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
