import assert from "node:assert/strict";
import test from "node:test";

import type { MessageSendResponse } from "@keel/contracts";

import type { MediaAdapter } from "../src/media.ts";
import type { RetryResult } from "../src/sendQueue.ts";
import {
  beginDeleteCleanupForAddress,
  finishDeleteCleanupForAddress,
  getOutboxQueue,
  subscribeOutboxAllIdle,
  subscribeOutboxItems,
} from "../src/sharedQueue.ts";

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

function counterAdapter(counts: { cleanups: number }): MediaAdapter {
  return {
    async pickImage() {
      return null;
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
      counts.cleanups += 1;
      return 0;
    },
    displayUrl(path: string) {
      return path;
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
}

test("throwing listeners do not break delete cleanup, restore, retry or clearFor", async () => {
  const counts = { cleanups: 0 };
  const pendingSends: Array<{
    resolve: (value: MessageSendResponse) => void;
    reject: (reason: unknown) => void;
  }> = [];
  const queue = getOutboxQueue({
    media: counterAdapter(counts),
    sendText: () =>
      new Promise<MessageSendResponse>((resolve, reject) => {
        pendingSends.push({ resolve, reject });
      }),
  });
  const stopThrowItems = subscribeOutboxItems("alice", () => {
    throw new Error("item listener boom");
  });
  let healthyItems = 0;
  let lastHealthyLength = -1;
  const stopHealthyItems = subscribeOutboxItems("alice", (items) => {
    healthyItems += 1;
    lastHealthyLength = items.length;
  });
  let healthyIdle = 0;
  const stopThrowIdle = subscribeOutboxAllIdle(() => {
    throw new Error("idle listener boom");
  });
  const stopHealthyIdle = subscribeOutboxAllIdle(() => {
    healthyIdle += 1;
  });
  let healthyPause = 0;
  const stopThrowPause = queue.subscribePaused(() => {
    throw new Error("pause listener boom");
  });
  const stopHealthyPause = queue.subscribePaused(() => {
    healthyPause += 1;
  });
  try {
    let item: ReturnType<typeof queue.enqueueText> | undefined;
    assert.doesNotThrow(() => {
      item = queue.enqueueText({ to: "alice", text: "hello" });
    });
    assert.ok(item);
    assert.equal(pendingSends.length, 1);
    assert.ok(healthyItems >= 1, "healthy listener works beside a throwing one");

    assert.doesNotThrow(() => pendingSends[0].reject({ code: "NETWORK" }));
    await flush();
    assert.ok(
      healthyPause >= 1,
      "healthy pause listener runs despite a throwing one",
    );
    const failed = queue.itemsFor("alice")[0];
    assert.equal(failed.state, "failed");
    assert.equal(failed.errorCode, "NETWORK");

    const healthyBeforeBegin = healthyItems;
    let cleanup: ReturnType<typeof beginDeleteCleanupForAddress> | undefined;
    assert.doesNotThrow(() => {
      cleanup = beginDeleteCleanupForAddress("alice");
    });
    assert.ok(cleanup);
    assert.ok(cleanup.outbox);
    assert.equal(cleanup.outbox.items.length, 1);
    assert.equal(cleanup.outbox.items[0].text, "hello");
    assert.deepEqual(queue.itemsFor("alice"), []);
    assert.ok(
      healthyItems > healthyBeforeBegin,
      "healthy listener notified on snapshot clear",
    );
    await flush();
    assert.equal(counts.cleanups, 0, "pending delete still holds idle cleanup");

    const healthyBeforeRestore = healthyItems;
    assert.doesNotThrow(() =>
      finishDeleteCleanupForAddress(cleanup!, false),
    );
    await flush();
    assert.ok(
      healthyItems > healthyBeforeRestore,
      "healthy listener notified on snapshot restore",
    );
    const restored = queue.itemsFor("alice");
    assert.equal(restored.length, 1);
    assert.equal(restored[0].state, "failed");
    assert.equal(restored[0].errorCode, "NETWORK");

    const sendsBeforeRetry = pendingSends.length;
    let retrying: Promise<RetryResult> | undefined;
    assert.doesNotThrow(() => {
      retrying = queue.retry(restored[0].id);
    });
    queue.resume("network");
    const retryResult = await retrying;
    assert.deepEqual(retryResult, {
      ok: true,
      errorCode: null,
      waiting: false,
    });
    await flush();
    assert.equal(
      pendingSends.length,
      sendsBeforeRetry + 1,
      "restored item can be retried after listener failures",
    );
    assert.equal(queue.itemsFor("alice")[0].state, "sending");
    pendingSends[pendingSends.length - 1].resolve({
      id: "sent-1",
      status: "sent",
      sentAt: 1,
    });
    await flush();
    queue.syncMessages("alice", [
      {
        id: "sent-1",
        address: "alice",
        direction: "out",
        status: "sent",
        sentAt: 1,
      },
    ]);
    await flush();
    await flush();
    assert.deepEqual(queue.itemsFor("alice"), []);
    assert.equal(counts.cleanups, 1, "idle cleanup still triggers");
    assert.equal(
      healthyIdle,
      1,
      "healthy idle listener runs despite a throwing one",
    );

    const healthyBeforeClear = healthyItems;
    assert.doesNotThrow(() => {
      queue.enqueueText({ to: "alice", text: "clear me" });
    });
    assert.doesNotThrow(() => queue.clearFor("alice"));
    assert.ok(
      healthyItems > healthyBeforeClear,
      "healthy listener notified on clearFor",
    );
    assert.equal(lastHealthyLength, 0);
    assert.deepEqual(queue.itemsFor("alice"), []);
  } finally {
    stopThrowItems();
    stopHealthyItems();
    stopThrowIdle();
    stopHealthyIdle();
    stopThrowPause();
    stopHealthyPause();
    await queue.abortAll("logout");
  }
});
