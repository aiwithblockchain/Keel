import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { MessageSendResponse } from "@keel/contracts";

import { MediaSession } from "../src/media.ts";
import type { MediaAdapter } from "../src/media.ts";
import type { OutboxItem } from "../src/sendQueue.ts";
import {
  beginOutboxSoftLock,
  createOutboxStubAdapter,
  discardOutbox,
  finishOutboxUnlock,
  getOutboxQueue,
  registerOutboxDraftSource,
  subscribeOutboxAccepted,
  subscribeOutboxItems,
  subscribeOutboxMembership,
  withDraftGate,
} from "../src/sharedQueue.ts";
import {
  clearSessionInvalidation,
  markSessionInvalidated,
} from "../src/sessionState.ts";

const chatScreen = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);
const sharedQueue = readFileSync(
  new URL("../src/sharedQueue.ts", import.meta.url),
  "utf8",
);

function gateAdapter() {
  const calls = { cleanup: 0 };
  const adapter: MediaAdapter = {
    async pickImage() {
      return {
        path: "pick.jpg",
        previewPath: "preview.jpg",
        mime: "image/jpeg",
        width: 320,
        height: 240,
      };
    },
    async imageToJpeg() {
      throw new Error("unused");
    },
    async recordStart() {},
    async recordStop() {
      throw new Error("unused");
    },
    async recordCancel() {},
    async cleanupTemp() {
      calls.cleanup += 1;
      return 1;
    },
    displayUrl(path) {
      return `dev://${path}`;
    },
    async sendMedia() {
      throw new Error("unused");
    },
    async download() {
      throw new Error("unused");
    },
    async ack() {},
    async cancelTask() {},
    onUploadProgress() {
      return Promise.resolve(() => {});
    },
    onDownloadProgress() {
      return Promise.resolve(() => {});
    },
  };
  return { adapter, calls };
}

test("the session gate skips cleanupTemp while a draft file is still needed", async () => {
  let busy = true;
  const { adapter, calls } = gateAdapter();
  const session = new MediaSession(withDraftGate(adapter, () => busy));
  await session.pick("library");
  await session.cancel();
  assert.equal(calls.cleanup, 0, "the queued item still needs its source file");
});

test("the session gate lets cleanupTemp through once nothing needs the files", async () => {
  const { adapter, calls } = gateAdapter();
  const session = new MediaSession(withDraftGate(adapter, () => false));
  await session.pick("library");
  await session.cancel();
  assert.equal(calls.cleanup, 1);
});

test("the session gate suppresses cleanupTemp while the session is invalidated", async () => {
  const { adapter, calls } = gateAdapter();
  const session = new MediaSession(withDraftGate(adapter, () => false));
  markSessionInvalidated(4409);
  try {
    await session.pick("library");
    await session.cancel();
    assert.equal(calls.cleanup, 0, "invalidated cleanup must not delete drafts");
  } finally {
    clearSessionInvalidation();
  }
});

test("setMessages only lands inside applyMessages", () => {
  const occurrences = chatScreen.match(/setMessages\(/g) ?? [];
  assert.equal(occurrences.length, 1);
  const applyStart = chatScreen.indexOf("const applyMessages = useCallback");
  const applyEnd = chatScreen.indexOf("const refreshMessages = useCallback");
  assert.ok(applyStart > 0 && applyEnd > applyStart);
  const body = chatScreen.slice(applyStart, applyEnd);
  assert.match(body, /setMessages\(next\)/);
});

test("the send and enqueue paths never use an optional queue call", () => {
  assert.doesNotMatch(chatScreen, /\?\.enqueue/);
  assert.doesNotMatch(chatScreen, /queueRef\.current\?/);
  assert.match(chatScreen, /const outboxQueue = getOutboxQueue\(/);
});

test("send keeps the draft when the queue cannot take the text", () => {
  const start = chatScreen.indexOf("function send()");
  const end = chatScreen.indexOf("async function retry(");
  assert.ok(start > 0 && end > start);
  const send = chatScreen.slice(start, end);
  assert.match(send, /submitTextToQueue\(outboxQueue/);
  assert.match(send, /setDraft\(text\)/);
  assert.match(send, /setSendError\(t\.chat\.sendFailed\)/);
});

test("stored row retry reports generic failure and clears busy in finally", () => {
  const start = chatScreen.indexOf("async function retry(id: string)");
  const end = chatScreen.indexOf("async function retryOutbox(", start);
  assert.ok(start > 0 && end > start);
  const retry = chatScreen.slice(start, end);
  assert.match(retry, /retryingRef\.current\.has\(id\)/);
  assert.match(retry, /await core\.messageRetry\(\{ id \}\)/);
  assert.match(retry, /failed = true;/);
  assert.match(retry, /setSendError\(failed \? t\.chat\.sendFailed : ""\)/);
  assert.match(retry, /finally \{/);
  assert.match(retry, /retryingRef\.current\.delete\(id\)/);
  assert.match(retry, /next\.delete\(id\)/);
  assert.doesNotMatch(retry, /catch \{\s*\}/);
  assert.doesNotMatch(retry, /BLOCKED|COOLDOWN|冷却|拉黑/);
});

test("outbox retry tracks busy, reports failure and clears it on success", () => {
  const start = chatScreen.indexOf("async function retryOutbox(");
  const end = chatScreen.indexOf("function statusLabel(", start);
  assert.ok(start > 0 && end > start);
  const retryOutbox = chatScreen.slice(start, end);
  assert.match(retryOutbox, /outboxRetryingRef\.current\.has\(itemId\)/);
  assert.match(retryOutbox, /ok = await outboxQueue\.retry\(itemId\)/);
  assert.match(retryOutbox, /setSendError\(ok \? "" : t\.chat\.sendFailed\)/);
  assert.match(retryOutbox, /finally \{/);
  assert.match(retryOutbox, /outboxRetryingRef\.current\.delete\(itemId\)/);
  assert.match(retryOutbox, /next\.delete\(itemId\)/);
  assert.match(chatScreen, /retrying=\{outboxRetrying\.has\(item\.id\)\}/);
  assert.match(chatScreen, /onRetry=\{\(itemId\) => void retryOutbox\(itemId\)\}/);
});

test("the session wrapper gates only cleanupTemp and leaves the queue bare", () => {
  const gate = sharedQueue.slice(
    sharedQueue.indexOf("export function withDraftGate"),
    sharedQueue.indexOf("export function createOutboxStubAdapter"),
  );
  assert.match(
    gate,
    /cleanupTemp: \(\) =>\s*busy\(\) \|\| isSessionInvalidated\(\)\s*\?\s*Promise\.resolve\(0\)\s*:\s*adapter\.cleanupTemp\(\),/,
  );
  // Every other member is a pass-through.
  assert.match(gate, /sendMedia: \(options\) => adapter\.sendMedia\(options\)/);
  assert.match(gate, /recordStop: \(\) => adapter\.recordStop\(\)/);
});

test("invalidated unmount and outbox abort preserve drafts while still releasing resources", () => {
  const sharedStart = sharedQueue.indexOf("export function getOutboxQueue");
  const sharedEnd = sharedQueue.indexOf("export function registerOutboxDraftSource");
  const queueSetup = sharedQueue.slice(sharedStart, sharedEnd);
  assert.match(sharedQueue, /import \{ isSessionInvalidated \} from "\.\/sessionState\.ts";/);
  assert.match(queueSetup, /suppressTempCleanup: \(\) => isSessionInvalidated\(\)/);
  const cleanupStart = chatScreen.indexOf("One session per adapter.");
  const cleanupEnd = chatScreen.indexOf("// Ticks the recording banner", cleanupStart);
  const mediaEffect = chatScreen.slice(cleanupStart, cleanupEnd);
  assert.match(mediaEffect, /const preserveDrafts = isSessionInvalidated\(\);/);
  assert.match(
    mediaEffect,
    /if \(recordingRef\.current\) \{\s*recordingRef\.current = null;\s*void sessionAdapter\.recordCancel\(\);\s*\}/,
  );
  assert.match(
    mediaEffect,
    /outboxQueue\.whenAllIdle\(\(\) =>\s*void session\.dispose\(\{\s*preserveDrafts: preserveDrafts \|\| isSessionInvalidated\(\),\s*\}\),\s*\);/,
  );
  const media = readFileSync(new URL("../src/media.ts", import.meta.url), "utf8");
  assert.match(media, /dispose\(options: \{ preserveDrafts\?: boolean \} = \{\}\): Promise<void>/);
  assert.match(media, /if \(!this\.draftsDirty \|\| this\.preserveDrafts\)/);
});

test("accepted and item callbacks fan out by address", async () => {
  const { adapter } = gateAdapter();
  const response: MessageSendResponse = {
    id: "m1",
    status: "sent",
    sentAt: 1,
  };
  let settle: ((value: MessageSendResponse) => void)[] = [];
  const queue = getOutboxQueue({
    media: adapter,
    sendText: () =>
      new Promise<MessageSendResponse>((resolve) => {
        settle.push(resolve);
      }),
  });
  const items: string[] = [];
  const accepted: string[] = [];
  const membership: OutboxItem[] = [];
  const stopItems = subscribeOutboxItems("alice", (list) => {
    items.push(list.map((item) => item.state).join(","));
  });
  const stopAccepted = subscribeOutboxAccepted("alice", () => {
    accepted.push("accepted");
  });
  const stopMembership = subscribeOutboxMembership("bob", (item) => {
    membership.push(item);
  });
  const item = queue.enqueueText({ to: "alice", text: "hi" });
  assert.equal(items.at(-1), "sending");
  assert.equal(settle.length, 1, "the text send started");
  settle[0](response);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(accepted, ["accepted"]);
  assert.deepEqual(membership, []);
  assert.equal(item.state, "sent");
  stopItems();
  stopAccepted();
  stopMembership();
  await queue.abortAll("logout");
});

test("the stub counts accidental media calls but allows the benign ones", async () => {
  // The stub's onUploadProgress and cleanupTemp are required by the queue and
  // an idle cleanup; everything else is a bug and throws.
  const stub = createOutboxStubAdapter();
  await stub.adapter.onUploadProgress(() => undefined);
  assert.equal(await stub.adapter.cleanupTemp(), 0);
  assert.equal(stub.calls(), 0);
  await assert.rejects(async () => {
    await stub.adapter.sendMedia({} as never);
  });
  assert.equal(stub.calls(), 1);
});

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

test("a draft source on any mounted page blocks the shared idle cleanup", async () => {
  const { adapter } = gateAdapter();
  const queue = getOutboxQueue({ media: adapter });
  let busy = true;
  const stop = registerOutboxDraftSource(() => busy);
  const actions: number[] = [];
  queue.whenAllIdle(() => actions.push(1));
  await flush();
  assert.deepEqual(actions, [], "another page's preview keeps the root alive");
  busy = false;
  stop();
  await queue.abortAll("logout");
  await flush();
  assert.deepEqual(actions, [1]);
});

test("the unlock waits for a pending identity capture instead of dropping", async () => {
  const { adapter } = gateAdapter();
  const queue = getOutboxQueue({ media: adapter });
  let releases: ((value: string | null) => void)[] = [];
  beginOutboxSoftLock(
    () =>
      new Promise<string | null>((resolve) => {
        releases.push(resolve);
      }),
  );
  await Promise.resolve();
  queue.enqueueText({ to: "alice", text: "held" });
  finishOutboxUnlock("kl1same");
  assert.equal(queue.allItems().length, 1, "no drop while the read is pending");
  assert.equal(releases.length, 1, "the capture started");
  releases[0]("kl1same");
  await flush();
  assert.equal(queue.allItems().length, 1);
  await queue.abortAll("logout");
});

test("a null identity capture drops the queue on unlock", async () => {
  const { adapter } = gateAdapter();
  const queue = getOutboxQueue({ media: adapter });
  beginOutboxSoftLock(async () => null);
  queue.enqueueText({ to: "alice", text: "gone" });
  finishOutboxUnlock("kl1same");
  await flush();
  assert.equal(queue.allItems().length, 0);
});

test("a wipe reset discards a queue paused by the soft lock", async () => {
  // Duress wipe / erased vault: no unlock is ever coming, so the reset must
  // drop the held bubbles instead of leaving them waiting forever.
  const { adapter } = gateAdapter();
  const queue = getOutboxQueue({ media: adapter });
  beginOutboxSoftLock(async () => "kl1wiped");
  queue.enqueueText({ to: "alice", text: "waiting" });
  assert.equal(queue.allItems().length, 1);
  assert.deepEqual(queue.pausedReasonsSnapshot(), ["soft-lock"]);
  discardOutbox();
  assert.equal(queue.allItems().length, 0, "the erased vault's bubbles are gone");
  assert.deepEqual(queue.pausedReasonsSnapshot(), [], "no pause survives the wipe");
});

test("a pending soft-lock capture cannot repopulate a discarded queue", async () => {
  // The reset clears synchronously, in the same tick as the state switch; a
  // capture or unlock that resolves afterwards must not write anything back.
  const { adapter } = gateAdapter();
  const queue = getOutboxQueue({ media: adapter });
  let release: (value: string | null) => void = () => {};
  beginOutboxSoftLock(
    () =>
      new Promise<string | null>((resolve) => {
        release = resolve;
      }),
  );
  await Promise.resolve();
  queue.enqueueText({ to: "alice", text: "held" });
  assert.equal(queue.allItems().length, 1);
  discardOutbox();
  assert.equal(queue.allItems().length, 0, "cleared before the state switch");
  assert.deepEqual(queue.pausedReasonsSnapshot(), []);
  release("kl1same");
  finishOutboxUnlock("kl1same");
  await flush();
  assert.equal(queue.allItems().length, 0, "a late unlock resurrects nothing");
  assert.deepEqual(queue.pausedReasonsSnapshot(), []);
});
