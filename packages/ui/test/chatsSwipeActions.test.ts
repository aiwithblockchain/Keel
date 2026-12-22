import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type {
  ConversationSummary,
  MessageSendResponse,
} from "@keel/contracts";

import {
  applyConversationMarkRead,
  applyConversationOptimism,
  applyConversationPreferences,
  chatsPhaseForCount,
  conversationGroup,
  conversationRowState,
  conversationRowSubtitle,
  foldedUnreadCount,
  foldConversation,
  groupConversations,
  markConversationUnread,
  pinConversation,
  totalUnread,
} from "../src/chats.ts";
import {
  CONVERSATION_LONG_PRESS_MS,
  SWIPE_DIRECTION_RATIO,
  SWIPE_EDGE_GUARD_PX,
  SWIPE_LOCK_PX,
  canStartSwipe,
  clampSwipeOffset,
  conversationTrayTravel,
  conversationTrayWidth,
  resolveSwipeLock,
  settleSwipeOpen,
} from "../src/conversationSwipe.ts";
import { createDevCoreClient } from "../src/devCoreClient.ts";
import {
  DEMO_PEERS,
  demoConversationFoldSet,
  demoConversationLocalDelete,
  demoConversationMarkedUnreadSet,
  demoConversationMarkRead,
  demoConversationPinSet,
  demoConversations,
  resetDemoData,
} from "../src/demo/demoStore.ts";
import { STRINGS } from "../src/i18n.ts";
import type { MediaAdapter } from "../src/media.ts";
import { SendQueue } from "../src/sendQueue.ts";
import {
  clearOutboxForAddress,
  createOutboxStubAdapter,
  getOutboxQueue,
  registerAddressDraftClearer,
} from "../src/sharedQueue.ts";

const WORDS = "abandon ability able about above absent absorb abstract absurd abuse access accident".split(
  " ",
);

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");

const chatsScreen = read("../src/ChatsScreen.tsx");
const chatScreen = read("../src/ChatScreen.tsx");
const swipeRow = read("../src/ConversationSwipeRow.tsx");
const actionSheet = read("../src/ConversationActionSheet.tsx");
const icons = read("../src/ConversationActionIcons.tsx");
const styles = read("../src/styles.css");
const sharedQueue = read("../src/sharedQueue.ts");
const sendQueue = read("../src/sendQueue.ts");

function row(
  address: string,
  extra: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    address,
    unread: 0,
    relation: "accepted",
    peerAvatarId: 0,
    peerAvatarSource: "derived",
    ...extra,
  };
}

test("groups order pinned, normal and folded, sorting each by activity", () => {
  const conversations = [
    row("kl1foldedOld", { folded: true, lastMessageAt: 100 }),
    row("kl1normalNew", { lastMessageAt: 500 }),
    row("kl1pinnedOld", { pinned: true, lastMessageAt: 200 }),
    row("kl1pending", { relation: "requested", lastMessageAt: 900 }),
    row("kl1foldedNew", { folded: true, lastMessageAt: 300 }),
    row("kl1pinnedNew", { pinned: true, lastMessageAt: 400 }),
    // Malformed both-flags summary: pin wins and never lands in folded.
    row("kl1both", { pinned: true, folded: true, lastMessageAt: 50 }),
  ];
  assert.equal(conversationGroup(conversations[0]), "folded");
  assert.equal(conversationGroup(conversations[3]), "normal");
  assert.equal(conversationGroup(conversations[6]), "pinned");
  const groups = groupConversations(conversations);
  assert.deepEqual(
    groups.pinned.map((item) => item.address),
    ["kl1pinnedNew", "kl1pinnedOld", "kl1both"],
  );
  assert.deepEqual(
    groups.normal.map((item) => item.address),
    ["kl1pending", "kl1normalNew"],
  );
  assert.deepEqual(
    groups.folded.map((item) => item.address),
    ["kl1foldedNew", "kl1foldedOld"],
  );
  assert.deepEqual(groupConversations([]), {
    pinned: [],
    normal: [],
    folded: [],
  });
});

test("pin and fold are mutually exclusive and tolerate degraded rows", () => {
  const base = row("kl1a", { folded: true });
  assert.deepEqual(pinConversation(base, true), {
    ...base,
    pinned: true,
    folded: false,
  });
  assert.equal(pinConversation(base, false).folded, true);
  const pinned = row("kl1b", { pinned: true });
  assert.deepEqual(foldConversation(pinned, true), {
    ...pinned,
    pinned: false,
    folded: true,
  });
  assert.equal(foldConversation(pinned, false).pinned, true);
  assert.equal(
    applyConversationPreferences(row("kl1c", { unread: 4 }), {
      address: "kl1c",
      pinned: true,
      folded: false,
      markedUnread: true,
    }).markedUnread,
    true,
  );
  assert.deepEqual(applyConversationMarkRead(row("kl1d", { markedUnread: true, unread: 5 }), 0), {
    ...row("kl1d", { markedUnread: true, unread: 5 }),
    unread: 0,
    markedUnread: false,
  });
  assert.equal(markConversationUnread(row("kl1e"), true).markedUnread, true);
});

test("unread states, subtitles and counts never mix manual marks with real unread", () => {
  const real = row("kl1real", { unread: 3, markedUnread: true });
  const marked = row("kl1marked", { unread: 0, markedUnread: true });
  const read = row("kl1read");
  assert.equal(conversationRowState(real), "realUnread");
  assert.equal(conversationRowState(marked), "markedUnread");
  assert.equal(conversationRowState(read), "read");
  const labels = {
    newMessage: STRINGS.en.chats.newMessage,
    markedUnread: STRINGS.en.chats.markedUnread,
  };
  assert.equal(conversationRowSubtitle(real, labels), "New message");
  assert.equal(conversationRowSubtitle(marked, labels), "Marked as unread");
  assert.equal(conversationRowSubtitle(read, labels), "");

  // Only real unread counts; folded rows move from the tab total into the
  // folded header aggregate, and manual marks never join either number.
  const rows = [
    row("kl1normal", { unread: 2 }),
    row("kl1marked", { markedUnread: true }),
    row("kl1pinned", { pinned: true, unread: 1 }),
    row("kl1folded", { folded: true, unread: 4 }),
    row("kl1foldedMarked", { folded: true, markedUnread: true }),
    row("kl1pending", { relation: "requested", unread: 9 }),
  ];
  // Pending rows stay in the normal group, so their real unread counts too.
  assert.equal(totalUnread(rows, 2), 2 + 1 + 9 + 2);
  assert.equal(foldedUnreadCount(rows), 4);
  assert.equal(foldedUnreadCount([row("kl1marked", { markedUnread: true })]), 0);
});

test("optimistic overlays patch, hide and leave the input untouched", () => {
  const rows = [row("kl1a", { unread: 2 }), row("kl1b", { unread: 1 })];
  const map = new Map([
    ["kl1a", { patch: { pinned: true, folded: false, unread: 0 } }],
    ["kl1b", { removed: true }],
  ]);
  const shown = applyConversationOptimism(rows, map);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].address, "kl1a");
  assert.equal(shown[0].pinned, true);
  assert.equal(shown[0].folded, false);
  assert.equal(shown[0].unread, 0);
  assert.equal(rows[0].pinned, undefined, "input rows are not mutated");
  assert.equal(rows.length, 2);
  assert.deepEqual(
    applyConversationOptimism(rows, new Map()).map((item) => item.address),
    ["kl1a", "kl1b"],
  );
});

test("gesture thresholds lock at 9px, prefer vertical, and guard screen edges", () => {
  assert.equal(SWIPE_LOCK_PX, 9);
  assert.equal(SWIPE_DIRECTION_RATIO, 1.25);
  assert.equal(SWIPE_EDGE_GUARD_PX, 24);
  assert.ok(CONVERSATION_LONG_PRESS_MS >= 500 && CONVERSATION_LONG_PRESS_MS <= 600);

  assert.equal(resolveSwipeLock(8, 0), "pending");
  assert.equal(resolveSwipeLock(0, -8), "pending");
  assert.equal(resolveSwipeLock(-9, 0), "horizontal");
  assert.equal(resolveSwipeLock(-10, 8), "cancel", "1.25 ratio is strict");
  assert.equal(resolveSwipeLock(-11, 8), "horizontal");
  assert.equal(resolveSwipeLock(2, 9), "cancel", "vertical wins immediately");
  assert.equal(resolveSwipeLock(NaN, NaN), "pending");

  assert.equal(canStartSwipe(24, 390), false);
  assert.equal(canStartSwipe(25, 390), true);
  assert.equal(canStartSwipe(390 - 24, 390), false);
  assert.equal(canStartSwipe(390 - 25, 390), true);
  assert.equal(canStartSwipe(5, 40), true, "a tiny viewport cannot trap touch");
});

test("tray width, clamp and release snap match the four-action layout", () => {
  assert.equal(conversationTrayWidth(320), 56);
  assert.ok(Math.abs(conversationTrayWidth(360) - 57.6) < 0.001);
  assert.ok(Math.abs(conversationTrayWidth(390) - 62.4) < 0.001);
  assert.equal(conversationTrayWidth(800), 64);
  assert.equal(conversationTrayWidth(0), 56);
  assert.equal(conversationTrayWidth(NaN), 56);
  assert.ok(Math.abs(conversationTrayTravel(390) - 62.4 * 4) < 0.001);
  assert.equal(conversationTrayTravel(320), 224);

  assert.equal(clampSwipeOffset(-999, 56), -56);
  assert.equal(clampSwipeOffset(10, 56), 0);
  assert.equal(clampSwipeOffset(NaN, 56), 0);
  assert.equal(clampSwipeOffset(-10, 0), 0);

  assert.equal(settleSwipeOpen(-28, 0, 56), true);
  assert.equal(settleSwipeOpen(-27.9, 0, 56), false);
  assert.equal(settleSwipeOpen(-10, -1, 56), true, "left flick projects open");
  assert.equal(settleSwipeOpen(-10, NaN, 56), false);
  assert.equal(settleSwipeOpen(-10, 1, 56), false);
  assert.equal(settleSwipeOpen(-40, 0, 0), false);
});

test("localized swipe copy matches the design and avoids mute/ignore promises", () => {
  const copy: Record<string, [string, string]> = {
    pin: ["置顶", "Pin"],
    unpin: ["取消置顶", "Unpin"],
    markUnread: ["标为未读", "Mark as unread"],
    markRead: ["标为已读", "Mark as read"],
    swipeUnreadShort: ["标为未读", "Unread"],
    swipeReadShort: ["标为已读", "Read"],
    fold: ["折叠", "Fold"],
    unfold: ["取消折叠", "Unfold"],
    delete: ["删除", "Delete"],
    deleteLocalChat: ["删除本机会话", "Delete chat on this device"],
    markedUnread: ["标为未读", "Marked as unread"],
    pinned: ["置顶", "Pinned"],
    pinnedAria: ["已置顶", "Pinned"],
    foldedTitle: ["已折叠会话", "Folded chats"],
    foldedExpand: ["展开已折叠会话", "Show folded chats"],
    foldedCollapse: ["收起已折叠会话", "Hide folded chats"],
    actionsHint: ["长按打开操作", "Long-press for actions"],
    actionsTitle: ["会话操作", "Chat actions"],
    cancel: ["取消", "Cancel"],
    deleteTitle: ["删除本机会话？", "Delete this chat on this device?"],
    deleteConfirm: ["删除本机会话", "Delete chat on this device"],
    deletedToast: ["已删除", "Deleted"],
    actionFailed: ["操作失败，请重试。", "Couldn’t complete. Try again."],
    deleteFailed: ["删除失败，请重试。", "Couldn’t delete. Try again."],
  };
  for (const [key, [zh, en]] of Object.entries(copy)) {
    assert.equal(
      (STRINGS["zh-Hans"].chats as unknown as Record<string, string>)[key],
      zh,
      `zh ${key}`,
    );
    assert.equal(
      (STRINGS.en.chats as unknown as Record<string, string>)[key],
      en,
      `en ${key}`,
    );
  }
  assert.equal(
    STRINGS.en.chats.foldedCount(2),
    "Folded chats (2)",
  );
  assert.equal(
    STRINGS["zh-Hans"].chats.foldedUnread(1),
    "1 条未读",
  );
  assert.equal(
    STRINGS.en.chats.foldedNote,
    "Folding doesn’t block them — they can still message you. It only groups the chat locally and doesn’t mute system notifications.",
  );
  assert.equal(
    STRINGS.en.chats.deleteBody,
    "Deletes chat history, media, drafts and unsent items on this device only. The other person isn’t affected or notified and the accepted relationship stays. The chat entry is removed from this device until they message you again or you start a chat with their address. This can’t be undone.",
  );
  assert.deepEqual(
    Object.keys(STRINGS.en.chats).sort(),
    Object.keys(STRINGS["zh-Hans"].chats).sort(),
  );
  for (const strings of Object.values(STRINGS)) {
    const serialized = JSON.stringify(strings.chats);
    assert.doesNotMatch(serialized, /免打扰|静音通知|忽略好友|do not disturb/i);
  }
});

test("demo preferences pin, fold, mark unread, read and delete locally", () => {
  resetDemoData();
  try {
    assert.equal(
      demoConversations().some((item) => item.pinned || item.folded),
      false,
    );
    const pinned = demoConversationPinSet(DEMO_PEERS.alice, true);
    assert.deepEqual(pinned, {
      address: DEMO_PEERS.alice,
      pinned: true,
      folded: false,
      markedUnread: false,
    });
    const folded = demoConversationFoldSet(DEMO_PEERS.alice, true);
    assert.equal(folded.pinned, false);
    assert.equal(folded.folded, true);
    assert.equal(
      demoConversations().find((item) => item.address === DEMO_PEERS.alice)
        ?.folded,
      true,
    );
    const marked = demoConversationMarkedUnreadSet(DEMO_PEERS.alice, true);
    assert.equal(marked.markedUnread, true);
    assert.equal(marked.folded, true);
    assert.deepEqual(demoConversationMarkRead(DEMO_PEERS.alice), {
      address: DEMO_PEERS.alice,
      unread: 0,
    });
    assert.equal(
      demoConversations().find((item) => item.address === DEMO_PEERS.alice)
        ?.markedUnread,
      undefined,
    );

    demoConversationMarkedUnreadSet(DEMO_PEERS.alice, true);
    const deleted = demoConversationLocalDelete(DEMO_PEERS.alice);
    assert.deepEqual(deleted, { address: DEMO_PEERS.alice });
    assert.equal(
      demoConversations().some((item) => item.address === DEMO_PEERS.alice),
      false,
    );
    // Re-adding the hidden peer through pin/fold cannot resurrect its row.
    demoConversationPinSet(DEMO_PEERS.alice, true);
    assert.equal(
      demoConversations().some((item) => item.address === DEMO_PEERS.alice),
      false,
    );
  } finally {
    resetDemoData();
  }
});

test("dev core exposes optimistic commands with rollback-ready semantics", async () => {
  const locked = createDevCoreClient();
  await assert.rejects(
    locked.conversationLocalDelete("kl1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u"),
    (failure) => (failure as { code?: string }).code === "VAULT_LOCKED",
  );

  const core = createDevCoreClient();
  await core.vaultImport({ words: WORDS, password: "devpass123" });
  const initial = (await core.conversationList()).conversations;
  const alice = initial.find((item) => item.peerNickname === "Alice");
  assert.ok(alice, "dev fixture has Alice");
  assert.ok((await core.messageList({ address: alice.address, limit: 50 })).messages.length > 0);

  assert.deepEqual(await core.conversationPinSet(alice.address, true), {
    address: alice.address,
    pinned: true,
    folded: false,
    markedUnread: false,
  });
  const folded = await core.conversationFoldSet(alice.address, true);
  assert.equal(folded.pinned, false);
  assert.equal(folded.folded, true);
  const pinAgain = await core.conversationPinSet(alice.address.toUpperCase(), true);
  assert.equal(pinAgain.pinned, true);
  assert.equal(pinAgain.folded, false);
  assert.equal(
    (await core.conversationMarkedUnreadSet(alice.address, true)).markedUnread,
    true,
  );
  let listed = (await core.conversationList()).conversations.find(
    (item) => item.address === alice.address,
  );
  assert.equal(listed?.markedUnread, true);
  await core.conversationMarkRead(alice.address);
  listed = (await core.conversationList()).conversations.find(
    (item) => item.address === alice.address,
  );
  assert.equal(listed?.unread, 0);
  assert.equal(listed?.markedUnread, false);

  await assert.rejects(
    core.conversationPinSet("kl1qdev0missing", true),
    (failure) => (failure as { code?: string }).code === "NOT_FOUND",
  );

  // Delete clears messages and preferences but keeps accepted profile/note.
  await core.contactNoteSet({ peer: alice.address, note: "kept note" });
  const deleted = await core.conversationLocalDelete(alice.address);
  assert.deepEqual(deleted, { address: alice.address });
  assert.equal(
    (await core.conversationList()).conversations.some(
      (item) => item.address === alice.address,
    ),
    false,
  );
  assert.deepEqual(
    (await core.messageList({ address: alice.address, limit: 50 })).messages,
    [],
  );
  const profile = await core.peerProfileGet({ peer: alice.address });
  assert.equal(profile.nickname, "Alice");
  assert.equal(profile.note, "kept note");

  // A new outbound message returns the row to the normal group with no prefs.
  await core.conversationPinSet(alice.address, true);
  await core.conversationMarkedUnreadSet(alice.address, true);
  await core.messageSend({
    to: alice.address,
    clientId: "return-1",
    kind: "text",
    text: "back again",
  });
  const resurrected = (await core.conversationList()).conversations.find(
    (item) => item.address === alice.address,
  );
  assert.ok(resurrected);
  assert.equal(resurrected.relation, "accepted");
  assert.equal(resurrected.unread, 0);
  assert.notEqual(resurrected.pinned, true);
  assert.notEqual(resurrected.folded, true);
  assert.notEqual(resurrected.markedUnread, true);
  assert.equal(
    (await core.messageList({ address: alice.address, limit: 50 })).messages
      .length,
    1,
  );
});

test("SendQueue.clearFor drops one peer, cancels its task and ignores late replies", async () => {
  const cancelled: string[] = [];
  const accepted: string[] = [];
  const pendingText: ((value: { id: string; status: "sent"; sentAt: number }) => void)[] = [];
  const idle: number[] = [];
  const adapter: MediaAdapter = {
    async pickImage() {
      return null;
    },
    async imageToJpeg(path: string) {
      return {
        path: `${path}.jpg`,
        mime: "image/jpeg",
        width: 64,
        height: 64,
        sizeBytes: 100,
      };
    },
    async recordStart() {},
    async recordStop() {
      throw new Error("unused");
    },
    async recordCancel() {},
    async cleanupTemp() {
      return 0;
    },
    displayUrl(path: string) {
      return path;
    },
    sendMedia(options) {
      options.onTask?.("task-alice");
      return new Promise(() => {
        // Held until clearFor cancels it.
      });
    },
    async download() {
      throw new Error("unused");
    },
    async ack() {},
    async cancelTask(taskId: string) {
      cancelled.push(taskId);
    },
    async onUploadProgress() {
      return () => {};
    },
    async onDownloadProgress() {
      return () => {};
    },
  };
  let n = 0;
  const queue = new SendQueue(
    adapter,
    {
      onAccepted: (to) => accepted.push(to),
      onAllIdle: () => idle.push(1),
    },
    {
      now: () => 1_000,
      newId: () => `id-${++n}`,
      sendText: (input) =>
        new Promise((resolve) => {
          pendingText.push((value) => resolve({ ...value, id: `${input.to}-reply` }));
        }),
    },
  );
  // A media item records its shell task id, so clearFor can cancel it.
  const image = queue.enqueueImage({
    to: "alice",
    path: "a.png",
    mime: "image/png",
    width: 64,
    height: 64,
    sizeBytes: 100,
  });
  queue.enqueueText({ to: "alice", text: "one" });
  queue.enqueueText({ to: "bob", text: "two" });
  await flush();
  await flush();
  assert.ok(queue.itemsFor("alice").some((item) => item.id === image.id));
  assert.equal(pendingText.length, 2);
  assert.equal(queue.itemsFor("bob").length, 1);

  queue.clearFor("alice");
  assert.deepEqual(queue.itemsFor("alice"), []);
  assert.equal(queue.itemsFor("bob").length, 1);
  assert.deepEqual(cancelled, ["task-alice"]);

  // Late replies from the cleared peer never surface as accepted bubbles.
  pendingText[0]({ id: "late", status: "sent", sentAt: 1 });
  await flush();
  assert.deepEqual(accepted, []);
  assert.deepEqual(queue.itemsFor("alice"), []);

  queue.clearFor("bob");
  pendingText[1]({ id: "late-bob", status: "sent", sentAt: 1 });
  await flush();
  assert.deepEqual(queue.itemsFor("bob"), []);
  assert.deepEqual(accepted, []);
  assert.ok(idle.length > 0);
  await queue.abortAll("logout");
});

test("SendQueue.clearFor frees active media slots and pumps another peer's waiting media", async () => {
  const sendMediaCalls: string[] = [];
  const cancelled: string[] = [];
  const pendingTexts: ((value: MessageSendResponse) => void)[] = [];
  const adapter: MediaAdapter = {
    async pickImage() {
      return null;
    },
    async imageToJpeg(path: string) {
      return {
        path: `${path}.jpg`,
        mime: "image/jpeg",
        width: 64,
        height: 64,
        sizeBytes: 100,
      };
    },
    async recordStart() {},
    async recordStop() {
      throw new Error("unused");
    },
    async recordCancel() {},
    async cleanupTemp() {
      return 0;
    },
    displayUrl(path: string) {
      return path;
    },
    sendMedia(options) {
      sendMediaCalls.push(options.to);
      if (options.to === "alice") {
        options.onTask?.("task-alice");
      }
      return new Promise(() => {
        // Alice's active send stays pending until clearFor; Bob's stays too.
      });
    },
    async download() {
      throw new Error("unused");
    },
    async ack() {},
    async cancelTask(taskId: string) {
      cancelled.push(taskId);
    },
    async onUploadProgress() {
      return () => {};
    },
    async onDownloadProgress() {
      return () => {};
    },
  };
  let n = 0;
  const queue = new SendQueue(
    adapter,
    {},
    {
      concurrency: 1,
      now: () => 1_000,
      newId: () => `slot-${++n}`,
      sendText: () =>
        new Promise<MessageSendResponse>((resolve) => {
          pendingTexts.push((value) => resolve(value));
        }),
    },
  );
  queue.enqueueImage({
    to: "alice",
    path: "alice.png",
    mime: "image/png",
    width: 64,
    height: 64,
    sizeBytes: 100,
  });
  queue.enqueueImage({
    to: "bob",
    path: "bob.png",
    mime: "image/png",
    width: 64,
    height: 64,
    sizeBytes: 100,
  });
  queue.enqueueImage({
    to: "carol",
    path: "carol.png",
    mime: "image/png",
    width: 64,
    height: 64,
    sizeBytes: 100,
  });
  queue.enqueueText({ to: "bob", text: "keep bob text" });
  await flush();
  await flush();
  assert.deepEqual(sendMediaCalls, ["alice"]);
  assert.equal(pendingTexts.length, 1);

  queue.clearFor("alice");
  await flush();
  await flush();
  assert.deepEqual(cancelled, ["task-alice"]);
  assert.deepEqual(
    sendMediaCalls,
    ["alice", "bob"],
    "clearing Alice must free the single slot and dispatch Bob media",
  );
  assert.deepEqual(queue.itemsFor("alice"), []);
  assert.equal(queue.itemsFor("bob").length, 2);
  assert.equal(queue.itemsFor("carol").length, 1);
  assert.equal(pendingTexts.length, 1, "other peer text is left untouched");
  await queue.abortAll("logout");
});

test("SendQueue ignores late failed/expired replies with an id after clearFor", async () => {
  for (const status of ["failed", "expired"] as const) {
    const accepted: string[] = [];
    const retried: string[] = [];
    const notifications: string[] = [];
    const pending: ((value: MessageSendResponse) => void)[] = [];
    let sends = 0;
    const { adapter } = createOutboxStubAdapter();
    let n = 0;
    const queue = new SendQueue(
      adapter,
      {
        onAccepted: (to) => accepted.push(to),
        onItemsChanged: (to) => notifications.push(to),
      },
      {
        now: () => 1_000,
        newId: () => `late-${status}-${++n}`,
        sendText: () =>
          new Promise<MessageSendResponse>((resolve) => {
            sends += 1;
            pending.push((value) => resolve(value));
          }),
        retryStored: async (rowId) => {
          retried.push(rowId);
          return { id: rowId, status: "sent" };
        },
        loadMessages: async () => [],
      },
    );
    const item = queue.enqueueText({ to: "alice", text: "one" });
    await flush();
    pending[0]({ id: "", status: "failed" });
    await flush();
    assert.equal(item.state, "failed");
    await queue.retry(item.id);
    await flush();
    assert.equal(pending.length, 2, "retry resends the failed item once");

    queue.clearFor("alice");
    notifications.length = 0;
    assert.deepEqual(queue.itemsFor("alice"), []);
    pending[1]({ id: "late-row", status });
    await flush();
    await flush();
    assert.deepEqual(notifications, [], "late reply must not notify");
    assert.deepEqual(accepted, [], "late reply must not accept a row");
    assert.deepEqual(retried, [], "late reply must not replay a retry");
    assert.equal(sends, 2, "late reply must not send again");
    assert.deepEqual(queue.itemsFor("alice"), []);
    await queue.abortAll("logout");
  }
});

test("chatsPhaseForCount moves between ready and empty and preserves loader phases", () => {
  assert.equal(chatsPhaseForCount("ready", 2), "ready");
  assert.equal(chatsPhaseForCount("ready", 1), "ready");
  assert.equal(chatsPhaseForCount("ready", 0), "empty");
  assert.equal(chatsPhaseForCount("empty", 0), "empty");
  assert.equal(chatsPhaseForCount("empty", 1), "ready");
  for (const loaderPhase of ["session", "loading", "error"] as const) {
    assert.equal(chatsPhaseForCount(loaderPhase, 0), loaderPhase);
    assert.equal(chatsPhaseForCount(loaderPhase, 3), loaderPhase);
  }
});

test("local delete reconciles phase on optimistic removal and rollback", () => {
  assert.match(chatsScreen, /const phaseBeforeDelete = phase;/);
  assert.match(
    chatsScreen,
    /const nextPhase = chatsPhaseForCount\(\s*phaseBeforeDelete,\s*Math\.max\(0, conversations\.length - 1\),\s*\);/,
  );
  assert.match(
    chatsScreen,
    /loadedPhaseRef\.current = nextPhase;\s*setPhase\(nextPhase\);/,
  );
  assert.match(
    chatsScreen,
    /const restoredPhase = chatsPhaseForCount\(\s*phaseBeforeDelete,\s*Math\.max\(1, conversations\.length\),\s*\);/,
  );
  assert.match(
    chatsScreen,
    /loadedPhaseRef\.current = restoredPhase;\s*setPhase\(restoredPhase\);/,
  );
  // The empty/ready render gates and request banner remain intact.
  assert.match(chatsScreen, /phase === "empty" \? \(/);
  assert.match(chatsScreen, /phase === "ready" \? \(/);
  assert.match(
    chatsScreen,
    /requestCount > 0 && \(phase === "ready" \|\| phase === "empty"\)/,
  );
});

test("clearOutboxForAddress clears the shared queue and mounted page drafts", async () => {
  const { adapter } = createOutboxStubAdapter();
  const queue = getOutboxQueue({
    media: adapter,
    sendText: () => new Promise(() => {}),
  });
  const calls = { alice: 0, bob: 0 };
  const stopAlice = registerAddressDraftClearer("ALICE", () => {
    calls.alice += 1;
    throw new Error("a broken page must not block cleanup");
  });
  const stopBob = registerAddressDraftClearer("bob", () => {
    calls.bob += 1;
  });
  try {
    queue.enqueueText({ to: "alice", text: "draft outbox" });
    queue.enqueueText({ to: "bob", text: "keep bob" });
    clearOutboxForAddress("alice");
    assert.equal(calls.alice, 1);
    assert.equal(calls.bob, 0);
    assert.deepEqual(queue.itemsFor("alice"), []);
    assert.equal(queue.itemsFor("bob").length, 1);

    stopAlice();
    queue.enqueueText({ to: "alice", text: "registered again" });
    clearOutboxForAddress("ALICE");
    assert.equal(calls.alice, 1, "unregistered clearer is not called again");
    assert.deepEqual(queue.itemsFor("alice"), []);
  } finally {
    stopAlice();
    stopBob();
    await queue.abortAll("logout");
  }
});

test("ChatScreen registers a draft clearer that resets draft, voice, media and session", () => {
  assert.match(
    chatScreen,
    /registerAddressDraftClearer\(address, \(\) => \{[\s\S]{0,900}setDraft\(""\);/,
  );
  assert.match(
    chatScreen,
    /registerAddressDraftClearer\(address, \(\) => \{[\s\S]{0,1600}setHeldVoice\(null\);[\s\S]{0,700}stopVoicePreview\(\);/,
  );
  assert.match(
    chatScreen,
    /registerAddressDraftClearer\(address, \(\) => \{[\s\S]{0,2200}void session\?\.cancel\(\);/,
  );
  assert.match(chatScreen, /void session\?\.cancelRecording\(\);/);
  assert.match(chatScreen, /setRecording\(null\);/);
  assert.match(chatScreen, /setPickingImages\(false\);/);
  assert.match(sharedQueue, /shared\?\.clearFor\(address\)/);
  assert.match(sendQueue, /clearFor\(to: string\): void \{/);
});

test("swipe tray exposes four ordered actions with closed-state inert/tab guards", () => {
  const row = swipeRow;
  const pin = row.indexOf('onAction("pin", conversation)');
  const unread = row.indexOf('onAction("unread", conversation)');
  const fold = row.indexOf('onAction("fold", conversation)');
  const remove = row.indexOf('onAction("delete", conversation)');
  assert.ok(pin > 0 && unread > pin && fold > unread && remove > fold);
  assert.equal(row.match(/onAction\("delete", conversation\)/g)?.length, 1);
  assert.match(row, /role="group"/);
  assert.match(row, /aria-label=\{t\.chats\.actionsTitle\}/);
  assert.match(row, /aria-hidden=\{open \? undefined : true\}/);
  assert.match(row, /inert=\{open \? undefined : true\}/);
  assert.match(row, /tabIndex=\{open \? 0 : -1\}/);
  assert.match(row, /aria-label=\{readActionAria\}/);
  assert.match(row, /interactive = conversation\.relation === "accepted"/);
  assert.match(
    row,
    /onPointerDown=\{interactive \? onPointerDown : undefined\}/,
  );
  assert.match(
    row,
    /onPointerCancel=\{\s*interactive \? \(event\) => finishPointer\(event, true\) : undefined\s*\}/,
  );
  assert.match(row, /onContextMenu=\{interactive \? onContextMenu : undefined\}/);
  assert.match(row, /onClick=\{activate\}/);
  assert.match(row, /addEventListener\("pointerdown", cancelForExtraPointer, true\)/);
  assert.match(
    row,
    /const cancelActiveGesture = \(\) => \{[\s\S]{0,500}onOpenChange\(conversation\.address, false\);/,
  );
  assert.match(
    row,
    /if \(event\.isPrimary \|\| !gestureRef\.current\) \{\s*return;[\s\S]{0,160}armClickSuppression\(\);[\s\S]{0,80}cancelActiveGesture\(\);/,
  );
  assert.match(
    row,
    /const onScroll = \(\) => \{\s*clearLongPress\(\);\s*cancelActiveGesture\(\);/,
  );
  assert.doesNotMatch(
    row.slice(row.indexOf("function finishPointer"), row.indexOf("function onKeyDown")),
    /onAction\(/,
    "a completed swipe only opens/closes; it never triggers an action",
  );
});

test("action sheet and delete confirmation keep focus, trap and danger semantics", () => {
  assert.match(actionSheet, /role="dialog"/);
  assert.match(actionSheet, /aria-modal="true"/);
  assert.match(actionSheet, /aria-labelledby="chats-action-title chats-action-name"/);
  assert.match(
    actionSheet,
    /useDialogFocus\(true, dialogRef, onClose, "\.chats-sheet-cancel"\)/,
  );
  assert.match(
    actionSheet,
    /if \(event\.target === event\.currentTarget\) \{\s*onClose\(\);/,
  );
  assert.equal(
    actionSheet.match(/useDialogFocus\(true, dialogRef, onClose, "\.chats-sheet-cancel"\)/g)
      ?.length,
    2,
  );
  assert.equal(actionSheet.match(/onKeyDown=\{handleSheetArrowKey\}/g)?.length, 2);
  assert.match(actionSheet, /event\.key === "ArrowDown" \|\| event\.key === "ArrowRight"/);
  assert.match(actionSheet, /event\.key === "ArrowUp" \|\| event\.key === "ArrowLeft"/);
  assert.match(actionSheet, /buttons\[next\]\?\.focus\(\)/);
  // Sheet order mirrors the swipe tray; delete is the only danger item.
  const sheetPin = actionSheet.indexOf('onAction("pin")');
  const sheetUnread = actionSheet.indexOf('onAction("unread")');
  const sheetFold = actionSheet.indexOf('onAction("fold")');
  const sheetDelete = actionSheet.indexOf('onAction("delete")');
  assert.ok(
    sheetPin > 0 &&
      sheetUnread > sheetPin &&
      sheetFold > sheetUnread &&
      sheetDelete > sheetFold,
  );
  assert.equal(actionSheet.match(/chats-action-item danger/g)?.length, 1);
  assert.match(actionSheet, /className="chats-delete-confirm"/);
  assert.match(actionSheet, /onClick=\{onConfirm\}/);
  assert.match(actionSheet, /shortAddress\(conversation\.address\)/);
  assert.doesNotMatch(actionSheet, /lastPreview/);
  assert.doesNotMatch(actionSheet, /\{conversation\.address\}/);
  assert.match(actionSheet, /t\.chats\.deleteTitle/);
  assert.match(actionSheet, /t\.chats\.deleteBody/);
  assert.match(actionSheet, /t\.chats\.deleteConfirm/);
  assert.equal(icons.match(/aria-hidden="true"/g)?.length, 5);
  assert.equal(icons.match(/focusable="false"/g)?.length, 5);
});

test("ChatsScreen wires grouping, folded header, modal states and delete cleanup", () => {
  // Group order and folded header contract.
  const pinnedAt = chatsScreen.indexOf("groups.pinned.length > 0");
  const normalAt = chatsScreen.indexOf("groups.normal.map");
  const foldedAt = chatsScreen.indexOf("groups.folded.length > 0");
  assert.ok(pinnedAt > 0 && normalAt > pinnedAt && foldedAt > normalAt);
  assert.match(chatsScreen, /aria-expanded=\{expandedFolded\}/);
  assert.match(chatsScreen, /aria-controls="folded-rows"/);
  assert.match(chatsScreen, /id="folded-rows"/);
  assert.match(chatsScreen, /hidden=\{!expandedFolded\}/);
  assert.match(chatsScreen, /t\.chats\.foldedCount\(groups\.folded\.length\)/);
  assert.match(chatsScreen, /foldedUnreadCount\(groups\.folded\)/);
  assert.match(chatsScreen, /inert=\{modalOpen \|\| undefined\}/);
  assert.match(chatsScreen, /<ConversationActionSheet/);
  assert.match(chatsScreen, /<ConversationDeleteConfirm/);

  // Delete confirmation runs kernel cleanup first; only success clears the
  // in-memory outbox/draft and shows the deleted toast; failure restores row.
  const deleteAt = chatsScreen.indexOf("function confirmLocalDelete()");
  const openAt = chatsScreen.indexOf("function openConversation(", deleteAt);
  const confirm = chatsScreen.slice(deleteAt, openAt);
  assert.match(confirm, /optimisticRef\.current\.set\(key, marker\)/);
  assert.match(confirm, /await enqueueAddressCommand\(key, \(\) =>\s*localDeleteCommand\(snapshot\.address\)/);
  assert.match(
    confirm,
    /await enqueueAddressCommand[\s\S]*?clearOutboxForAddress\(snapshot\.address\);[\s\S]*?showActionToast\(t\.chats\.deletedToast\)/,
  );
  assert.match(
    confirm,
    /catch \{[\s\S]*?restored\.splice\(Math\.min\(index, restored\.length\), 0, snapshot\);[\s\S]*?setExpandedFolded\(true\);[\s\S]*?showActionToast\(t\.chats\.deleteFailed\)/,
  );
  assert.match(confirm, /const wasFoldedExpanded = expandedFolded;/);

  // Key dismissal conditions are all wired.
  assert.match(chatsScreen, /if \(surfaceActive === false\) \{\s*closeConversationOverlays\(\);/);
  assert.match(chatsScreen, /addEventListener\("visibilitychange", closeOnHidden\)/);
  assert.match(chatsScreen, /addEventListener\("blur", closeOnBlur\)/);
  assert.match(chatsScreen, /addEventListener\("resize", closeOnResize\)/);
  assert.match(chatsScreen, /core\.subscribeUiEvent\("app-locked"/);
  assert.match(chatsScreen, /core\.subscribeUiEvent\("soft-locked"/);
  assert.match(chatsScreen, /if \(confirmAddressRef\.current !== null\)/);
  assert.match(chatsScreen, /if \(actionAddressRef\.current !== null\)/);
  assert.match(chatsScreen, /if \(swipeOpenRef\.current !== null\)/);
  assert.match(chatsScreen, /if \(swipeOpenRef\.current !== null\) \{\s*setSwipeOpenAddress\(null\);\s*return;\s*\}/);

  // A disappearing row clears its stale tray/sheet/modal state.
  assert.match(chatsScreen, /const present = \(address: string \| null\) =>/);
  assert.match(chatsScreen, /if \(!present\(swipeOpenAddress\)\)/);
  assert.match(chatsScreen, /if \(!present\(actionAddress\)\)/);
  assert.match(chatsScreen, /if \(!present\(confirmAddress\)\)/);

  // Labels include title/address/state/subtitle/time/actions hint.
  assert.match(chatsScreen, /accepted && pinned \? t\.chats\.pinnedAria : ""/);
  assert.match(chatsScreen, /accepted && folded \? t\.chats\.foldedState : ""/);
  assert.match(chatsScreen, /realUnread \? t\.chats\.unreadAria\(unread\) : ""/);
  assert.match(chatsScreen, /accepted \? t\.chats\.actionsHint : ""/);
  assert.match(chatsScreen, /const subtitle = conversationRowSubtitle\(conversation, \{/);
  assert.match(chatsScreen, /\.join\(", "\)/);
});

test("swipe CSS stays token-only with reduced-motion and 4-action sizing", () => {
  const start = styles.indexOf("/* Chats swipe actions (design 2026-12-22)");
  assert.ok(start > 0);
  const section = styles.slice(start);
  assert.doesNotMatch(section, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(section, /\brgba?\(/);
  assert.match(section, /--act-w: clamp\(56px, 16vw, 64px\)/);
  assert.match(section, /touch-action: pan-y/);
  assert.match(section, /translateX\(calc\(-4 \* var\(--act-w\)\)\)/);
  assert.match(section, /\.swipe-action\.danger \{[\s\S]*?background: var\(--danger\);[\s\S]*?color: var\(--on-danger\);/);
  assert.match(section, /\.chats-delete-confirm \{[\s\S]*?background: var\(--danger\);[\s\S]*?color: var\(--on-danger\);/);
  assert.match(section, /min-height: 56px/);
  assert.match(section, /min-height: 48px/);
  assert.match(section, /html\.keel-platform-android \.chats-delete-confirm \{\s*min-height: 48px;\s*\}/);
  assert.match(section, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.swipe-row \.convo,[\s\S]*?transition: none;[\s\S]*?\.chats-sheet \{\s*animation: none;\s*\}/);
});
