import assert from "node:assert/strict";
import test from "node:test";

import type { MediaAdapter } from "../src/media.ts";
import { SendQueue } from "../src/sendQueue.ts";
import {
  beginDeleteCleanupForAddress,
  discardDeleteCleanupForAddress,
  finishDeleteCleanupForAddress,
  getOutboxQueue,
  subscribeOutboxAllIdle,
  subscribeOutboxItems,
} from "../src/sharedQueue.ts";

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

interface AdapterState {
  cleanups: number;
  cancelCalls: number;
  taskCounter: number;
  sendCalls: string[];
}

function syncThrowingCancelAdapter(state: AdapterState): MediaAdapter {
  return {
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
      state.cleanups += 1;
      return 0;
    },
    displayUrl(path: string) {
      return path;
    },
    sendMedia(options) {
      state.sendCalls.push(options.to);
      options.onTask?.(`task-${++state.taskCounter}`);
      return new Promise(() => {});
    },
    async download() {
      throw new Error("unused");
    },
    async ack() {},
    cancelTask() {
      state.cancelCalls += 1;
      throw new Error("cancelTask sync boom");
    },
    onUploadProgress() {
      return Promise.resolve(() => {});
    },
    onDownloadProgress() {
      return Promise.resolve(() => {});
    },
  };
}

test("sync cancelTask throw still returns complete snapshot, notifies, pumps and releases holds", async () => {
  const state: AdapterState = {
    cleanups: 0,
    cancelCalls: 0,
    taskCounter: 0,
    sendCalls: [],
  };
  const queue = getOutboxQueue({
    media: syncThrowingCancelAdapter(state),
    concurrency: 1,
  });
  let healthyIdle = 0;
  const stopThrowIdle = subscribeOutboxAllIdle(() => {
    throw new Error("idle listener boom");
  });
  const stopHealthyIdle = subscribeOutboxAllIdle(() => {
    healthyIdle += 1;
  });
  let carolNotified = 0;
  const stopCarol = subscribeOutboxItems("carol", () => {
    carolNotified += 1;
  });
  let daveNotified = 0;
  const stopDave = subscribeOutboxItems("dave", () => {
    daveNotified += 1;
  });
  try {
    // finish(success) releases the hold even though cancelTask threw sync.
    queue.enqueueImage({
      to: "carol",
      path: "drafts/carol.jpg",
      mime: "image/jpeg",
      width: 64,
      height: 64,
      sizeBytes: 100,
    });
    await flush();
    await flush();
    assert.deepEqual(state.sendCalls, ["carol"]);
    const carolNotifiedBefore = carolNotified;
    const cleanupBeforeFinish = state.cleanups;
    const idleBeforeFinish = healthyIdle;
    const succeeded = beginDeleteCleanupForAddress("carol");
    assert.ok(succeeded.outbox);
    assert.equal(succeeded.outbox.items.length, 1);
    assert.equal(succeeded.outbox.items[0].taskId, null);
    assert.equal(succeeded.outbox.converted.length, 1);
    assert.equal(state.cancelCalls, 1);
    assert.ok(
      carolNotified > carolNotifiedBefore,
      "notify still runs after synchronous cancelTask throw",
    );
    assert.deepEqual(queue.itemsFor("carol"), []);
    finishDeleteCleanupForAddress(succeeded, true);
    await flush();
    await flush();
    assert.equal(state.cleanups, cleanupBeforeFinish + 1);
    assert.equal(healthyIdle, idleBeforeFinish + 1);

    // discard also releases the hold after a synchronous cancelTask throw.
    queue.enqueueImage({
      to: "dave",
      path: "drafts/dave.jpg",
      mime: "image/jpeg",
      width: 64,
      height: 64,
      sizeBytes: 100,
    });
    await flush();
    await flush();
    const daveNotifiedBefore = daveNotified;
    const cleanupBeforeDiscard = state.cleanups;
    const idleBeforeDiscard = healthyIdle;
    const discarded = beginDeleteCleanupForAddress("dave");
    assert.ok(discarded.outbox);
    assert.equal(discarded.outbox.items.length, 1);
    assert.equal(state.cancelCalls, 2);
    assert.ok(daveNotified > daveNotifiedBefore);
    const cancelsBeforeDiscard = state.cancelCalls;
    discardDeleteCleanupForAddress(discarded);
    await flush();
    await flush();
    assert.equal(state.cancelCalls, cancelsBeforeDiscard);
    assert.equal(state.cleanups, cleanupBeforeDiscard + 1);
    assert.equal(healthyIdle, idleBeforeDiscard + 1);

    // pump still dispatches a waiting peer after clearing the active peer with
    // a synchronous cancelTask throw.
    const pumpCallsBefore = state.sendCalls.length;
    queue.enqueueImage({
      to: "alice",
      path: "drafts/alice.jpg",
      mime: "image/jpeg",
      width: 64,
      height: 64,
      sizeBytes: 100,
    });
    queue.enqueueImage({
      to: "bob",
      path: "drafts/bob.jpg",
      mime: "image/jpeg",
      width: 64,
      height: 64,
      sizeBytes: 100,
    });
    await flush();
    await flush();
    assert.deepEqual(
      state.sendCalls.slice(pumpCallsBefore),
      ["alice"],
      "alice is active and bob waits behind the single media slot",
    );
    const aliceCleanup = beginDeleteCleanupForAddress("alice");
    assert.ok(aliceCleanup.outbox);
    assert.equal(aliceCleanup.outbox.items.length, 1);
    assert.equal(aliceCleanup.outbox.items[0].taskId, null);
    assert.equal(aliceCleanup.outbox.converted.length, 1);
    assert.equal(state.cancelCalls, cancelsBeforeDiscard + 1);
    await flush();
    await flush();
    assert.deepEqual(
      state.sendCalls.slice(pumpCallsBefore),
      ["alice", "bob"],
      "pump runs after synchronous cancelTask throw",
    );
    finishDeleteCleanupForAddress(aliceCleanup, true);
    assert.doesNotThrow(() => queue.clearFor("bob"));
    await flush();
  } finally {
    stopThrowIdle();
    stopHealthyIdle();
    stopCarol();
    stopDave();
    await queue.abortAll("logout");
  }
});

test("throwing direct queue callbacks still let takeFor return snapshot and idle run", async () => {
  const state: AdapterState = {
    cleanups: 0,
    cancelCalls: 0,
    taskCounter: 0,
    sendCalls: [],
  };
  let idleRuns = 0;
  const queue = new SendQueue(
    syncThrowingCancelAdapter(state),
    {
      onItemsChanged: () => {
        throw new Error("onItemsChanged boom");
      },
      onAllIdle: () => {
        idleRuns += 1;
        throw new Error("onAllIdle boom");
      },
    },
    { concurrency: 1 },
  );
  let healthyPause = 0;
  const stopThrowPause = queue.subscribePaused(() => {
    throw new Error("pause boom");
  });
  const stopHealthyPause = queue.subscribePaused(() => {
    healthyPause += 1;
  });
  let healthyIdleAction = 0;
  try {
    assert.doesNotThrow(() => queue.pause("soft-lock"));
    assert.ok(healthyPause >= 1, "healthy pause listener still runs");
    assert.doesNotThrow(() => queue.resume("soft-lock"));
    queue.enqueueImage({
      to: "alice",
      path: "drafts/alice.jpg",
      mime: "image/jpeg",
      width: 64,
      height: 64,
      sizeBytes: 100,
    });
    await flush();
    await flush();
    assert.deepEqual(state.sendCalls, ["alice"]);
    queue.whenAllIdle(() => {
      healthyIdleAction += 1;
    });
    const snapshot = queue.takeFor("alice");
    assert.ok(snapshot);
    assert.equal(snapshot.items.length, 1);
    assert.equal(snapshot.items[0].taskId, null);
    assert.equal(snapshot.converted.length, 1);
    assert.deepEqual(queue.itemsFor("alice"), []);
    await flush();
    await flush();
    assert.equal(state.cancelCalls, 1);
    assert.equal(state.cleanups, 1, "idle cleanup still runs");
    assert.equal(idleRuns, 1, "onAllIdle callback still invoked");
    assert.equal(
      healthyIdleAction,
      1,
      "idle action runs even when onAllIdle throws",
    );
  } finally {
    stopThrowPause();
    stopHealthyPause();
    await queue.abortAll("logout");
  }
});

test("dropAll and abortAll isolate synchronous cancelTask throws", async () => {
  for (const mode of ["drop", "abort"] as const) {
    const state: AdapterState = {
      cleanups: 0,
      cancelCalls: 0,
      taskCounter: 0,
      sendCalls: [],
    };
    let idleCalls = 0;
    const queue = new SendQueue(
      syncThrowingCancelAdapter(state),
      {
        onAllIdle: () => {
          idleCalls += 1;
        },
      },
      { concurrency: 1 },
    );
    queue.enqueueImage({
      to: "alice",
      path: "drafts/alice.jpg",
      mime: "image/jpeg",
      width: 64,
      height: 64,
      sizeBytes: 100,
    });
    await flush();
    await flush();
    assert.deepEqual(state.sendCalls, ["alice"]);
    if (mode === "drop") {
      assert.doesNotThrow(() => queue.dropAll());
    } else {
      await assert.doesNotReject(() => queue.abortAll("logout"));
    }
    await flush();
    await flush();
    assert.equal(state.cancelCalls, 1, mode);
    assert.deepEqual(queue.itemsFor("alice"), [], mode);
    assert.equal(state.cleanups, 1, `${mode} still reaches idle cleanup`);
    assert.equal(idleCalls, 1, mode);
  }
});
