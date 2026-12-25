import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { ConversationSummary } from "@keel/contracts";

import {
  applyConversationOptimism,
  conversationAddressKey,
  dedupeConversationsByAddress,
  groupConversations,
  sortConversations,
} from "../src/chats.ts";

const chatsSource = readFileSync(
  new URL("../src/chats.ts", import.meta.url),
  "utf8",
);
const chatsScreen = readFileSync(
  new URL("../src/ChatsScreen.tsx", import.meta.url),
  "utf8",
);

function row(
  address: string,
  extra: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    address,
    unread: 0,
    relation: "accepted",
    lastMessageAt: 10,
    peerAvatarId: 0,
    peerAvatarSource: "derived",
    ...extra,
  };
}

test("canonical conversation key trims and lowercases addresses", () => {
  assert.equal(conversationAddressKey("  KL1AbC \t"), "kl1abc");
  assert.equal(conversationAddressKey("kl1abc"), "kl1abc");
  assert.equal(conversationAddressKey("\nKL1ABC "), "kl1abc");
});

test("duplicate addresses differing by case or whitespace keep the first row in order", () => {
  const first = row("  KL1A ", { unread: 1, lastMessageAt: 30 });
  const duplicate = row("kl1a", { unread: 9, lastMessageAt: 99 });
  const second = row("KL1B", { unread: 2, lastMessageAt: 20 });
  const secondDuplicate = row(" kl1b", { unread: 8, lastMessageAt: 90 });
  const third = row("kl1c", { unread: 3, lastMessageAt: 10 });
  const input = [first, duplicate, second, secondDuplicate, third];

  const deduped = dedupeConversationsByAddress(input);
  assert.deepEqual(
    deduped.map((entry) => entry.address),
    ["  KL1A ", "KL1B", "kl1c"],
  );
  assert.equal(deduped[0], first);
  assert.equal(deduped[1], second);
  assert.equal(deduped[2], third);
  // The input is untouched and the result is a fresh array.
  assert.deepEqual(input, [first, duplicate, second, secondDuplicate, third]);
  assert.notEqual(deduped, input);
});

test("distinct addresses remain untouched", () => {
  const rows = [
    row("kl1a"),
    row("kl1aa"),
    row("kl1a2"),
    row("kl1b"),
  ];
  assert.deepEqual(
    dedupeConversationsByAddress(rows).map((entry) => entry.address),
    ["kl1a", "kl1aa", "kl1a2", "kl1b"],
  );
});

test("dedupe keeps sorting and pin/fold grouping unchanged", () => {
  const rows = [
    row(" kl1normal-b ", { lastMessageAt: 10 }),
    row("KL1NORMAL-B", { lastMessageAt: 99 }),
    row("kl1normal-a", { lastMessageAt: 20 }),
    row("kl1pinned", { pinned: true, lastMessageAt: 5 }),
    row("KL1PINNED", { pinned: true, lastMessageAt: 50 }),
    row("kl1folded", { folded: true, lastMessageAt: 30 }),
  ];
  const deduped = dedupeConversationsByAddress(rows);
  const groups = groupConversations(deduped);
  assert.deepEqual(
    groups.pinned.map((entry) => entry.address),
    ["kl1pinned"],
  );
  assert.deepEqual(
    groups.normal.map((entry) => entry.address),
    ["kl1normal-a", " kl1normal-b "],
  );
  assert.deepEqual(
    groups.folded.map((entry) => entry.address),
    ["kl1folded"],
  );
  assert.deepEqual(
    sortConversations(deduped).map((entry) => entry.address),
    ["kl1folded", "kl1normal-a", " kl1normal-b ", "kl1pinned"],
  );
});

test("optimism still maps to the deduped canonical row", () => {
  const deduped = dedupeConversationsByAddress([
    row("  KL1A ", { unread: 4 }),
    row("kl1a", { unread: 9 }),
    row("kl1b", { unread: 2 }),
  ]);
  const patched = applyConversationOptimism(
    deduped,
    new Map([["kl1a", { patch: { pinned: true, unread: 0 } }]]),
  );
  assert.equal(patched.length, 2);
  assert.equal(patched[0]?.address, "  KL1A ");
  assert.equal(patched[0]?.pinned, true);
  assert.equal(patched[0]?.unread, 0);
  assert.equal(patched[1]?.address, "kl1b");

  const hidden = applyConversationOptimism(
    deduped,
    new Map([["kl1a", { removed: true }]]),
  );
  assert.deepEqual(
    hidden.map((entry) => entry.address),
    ["kl1b"],
  );
});

test("ChatsScreen dedupes before optimism and keys rows by canonical address", () => {
  assert.match(
    chatsSource,
    /export function conversationAddressKey\(address: string\): string \{\s*return address\.trim\(\)\.toLowerCase\(\);\s*\}/,
  );
  assert.match(chatsScreen, /const addressKey = conversationAddressKey;/);
  assert.match(
    chatsScreen,
    /dedupeConversationsByAddress,\s*displayAddress,/,
  );

  const runOnceStart = chatsScreen.indexOf("const runOnce = useCallback");
  const runOnceEnd = chatsScreen.indexOf(
    "const refreshList = useCallback",
    runOnceStart,
  );
  assert.ok(runOnceStart > 0 && runOnceEnd > runOnceStart);
  const runOnce = chatsScreen.slice(runOnceStart, runOnceEnd);
  assert.match(
    runOnce,
    /const rawRows =\s*__KEEL_DEMO__ === true\s*\? \[\.\.\.list\.conversations, \.\.\.demoConversations\(\)\]\s*: list\.conversations;\s*const kernelRows = dedupeConversationsByAddress\(rawRows\);/,
  );
  const dedupeAt = runOnce.indexOf(
    "const kernelRows = dedupeConversationsByAddress(rawRows);",
  );
  const optimismAt = runOnce.indexOf(
    "const shown = applyConversationOptimism(",
    dedupeAt,
  );
  const paintAt = runOnce.indexOf("setConversations(shown);", optimismAt);
  assert.ok(
    dedupeAt >= 0 && optimismAt > dedupeAt && paintAt > optimismAt,
    "dedupe runs before optimism and the painted list",
  );

  assert.match(
    chatsScreen,
    /const groups = useMemo\(\s*\(\) => groupConversations\(dedupeConversationsByAddress\(conversations\)\),\s*\[conversations\],\s*\);/,
  );
  assert.match(
    chatsScreen,
    /<ConversationSwipeRow\s+key=\{addressKey\(conversation\.address\)\}/,
  );
  assert.doesNotMatch(
    chatsScreen,
    /<ConversationSwipeRow\s+key=\{conversation\.address\}/,
  );
});

test("ChatsScreen blocked filters use canonical addressKey", () => {
  assert.match(
    chatsScreen,
    /const target = addressKey\(blockedAddress\.address\);\s*setConversations\(\(rows\) =>\s*rows\.filter\(\(row\) => addressKey\(row\.address\) !== target\),\s*\);/,
  );
  assert.match(
    chatsScreen,
    /\(blocks\?\.blocks \?\? \[\]\)\.map\(\(row\) => addressKey\(row\.address\)\)/,
  );
  assert.match(
    chatsScreen,
    /rows\.filter\(\(row\) => !blocked\.has\(addressKey\(row\.address\)\)\)/,
  );
});
