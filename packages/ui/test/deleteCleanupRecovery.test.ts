import assert from "node:assert/strict";
import test from "node:test";

import type { MessageSendResponse } from "@keel/contracts";

import type { MediaAdapter } from "../src/media.ts";
import { SendQueue } from "../src/sendQueue.ts";
import {
  beginDeleteCleanupForAddress,
  discardDeleteCleanupForAddress,
  finishDeleteCleanupForAddress,
  getOutboxQueue,
  registerAddressDraftClearer,
  subscribeOutboxAllIdle,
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

test("delete cleanup discard, duplicate finish and begin failure release the hold", async () => {
  const counts = { cleanups: 0 };
  const pendingText: ((value: MessageSendResponse) => void)[] = [];
  const queue = getOutboxQueue({
    media: counterAdapter(counts),
    sendText: () =>
      new Promise<MessageSendResponse>((resolve) => {
        pendingText.push(resolve);
      }),
  });
  let idleCalls = 0;
  const stopIdle = subscribeOutboxAllIdle(() => {
    idleCalls += 1;
  });
  try {
    queue.pause("network");

    // Discard (epoch change) releases the hold without restoring the old
    // snapshot or clearing drafts; whenAllIdle actions queued during the hold
    // run once the gate lifts.
    let aliceClearer = 0;
    const stopAlice = registerAddressDraftClearer(
      "alice",
      () => {
        aliceClearer += 1;
      },
      () => ({ revision: 1, nonEmpty: true }),
    );
    queue.enqueueText({ to: "alice", text: "old" });
    const idleActions: number[] = [];
    queue.whenAllIdle(() => idleActions.push(1));
    const discarded = beginDeleteCleanupForAddress("alice");
    assert.ok(discarded.outbox);
    assert.equal(discarded.outbox.items.length, 1);
    assert.deepEqual(queue.itemsFor("alice"), []);
    queue.whenAllIdle(() => idleActions.push(2));
    await flush();
    await flush();
    assert.equal(counts.cleanups, 0);
    assert.equal(idleCalls, 0);
    assert.deepEqual(idleActions, []);

    discardDeleteCleanupForAddress(discarded);
    await flush();
    await flush();
    assert.deepEqual(queue.itemsFor("alice"), [], "discard must not restore");
    assert.equal(aliceClearer, 0, "discard must not clear new-session drafts");
    assert.equal(counts.cleanups, 1, "discard releases idle cleanup");
    assert.equal(idleCalls, 1);
    assert.deepEqual(
      idleActions,
      [1, 2],
      "whenAllIdle queued during the hold runs after release",
    );
    finishDeleteCleanupForAddress(discarded, true);
    finishDeleteCleanupForAddress(discarded, false);
    await flush();
    assert.equal(aliceClearer, 0);
    assert.equal(counts.cleanups, 1);
    assert.equal(idleCalls, 1);
    stopAlice();

    // Repeated failure finish must not restore the snapshot twice or clear
    // items enqueued after the first finish.
    let bobClearer = 0;
    const stopBob = registerAddressDraftClearer(
      "bob",
      () => {
        bobClearer += 1;
      },
      () => ({ revision: 1, nonEmpty: true }),
    );
    queue.enqueueText({ to: "bob", text: "old-fail" });
    const failed = beginDeleteCleanupForAddress("bob");
    finishDeleteCleanupForAddress(failed, false);
    assert.equal(queue.itemsFor("bob").length, 1);
    queue.enqueueText({ to: "bob", text: "new-fail" });
    assert.equal(queue.itemsFor("bob").length, 2);
    finishDeleteCleanupForAddress(failed, false);
    assert.equal(queue.itemsFor("bob").length, 2);
    finishDeleteCleanupForAddress(failed, true);
    assert.equal(bobClearer, 0);
    assert.equal(queue.itemsFor("bob").length, 2);
    queue.clearFor("bob");
    stopBob();
    await flush();

    // Repeated success finish must not clear a later item or call clearers
    // again; a later failure finish must not restore the old snapshot.
    let carolClearer = 0;
    const stopCarol = registerAddressDraftClearer(
      "carol",
      () => {
        carolClearer += 1;
      },
      () => ({ revision: 1, nonEmpty: true }),
    );
    queue.enqueueText({ to: "carol", text: "old-success" });
    const succeeded = beginDeleteCleanupForAddress("carol");
    finishDeleteCleanupForAddress(succeeded, true);
    assert.deepEqual(queue.itemsFor("carol"), []);
    assert.equal(carolClearer, 1);
    queue.enqueueText({ to: "carol", text: "new-success" });
    finishDeleteCleanupForAddress(succeeded, true);
    assert.equal(queue.itemsFor("carol").length, 1);
    assert.equal(carolClearer, 1);
    finishDeleteCleanupForAddress(succeeded, false);
    assert.equal(queue.itemsFor("carol").length, 1);
    queue.clearFor("carol");
    stopCarol();
    await flush();

    // Concurrent deletes hold independently; cleanup waits for the last one.
    queue.enqueueText({ to: "eve", text: "eve" });
    queue.enqueueText({ to: "frank", text: "frank" });
    const eve = beginDeleteCleanupForAddress("eve");
    const frank = beginDeleteCleanupForAddress("frank");
    const cleanupBeforeConcurrent = counts.cleanups;
    const idleBeforeConcurrent = idleCalls;
    await flush();
    await flush();
    assert.equal(counts.cleanups, cleanupBeforeConcurrent);
    assert.equal(idleCalls, idleBeforeConcurrent);
    finishDeleteCleanupForAddress(eve, true);
    await flush();
    await flush();
    assert.equal(
      counts.cleanups,
      cleanupBeforeConcurrent,
      "second pending hold still blocks cleanup",
    );
    assert.equal(idleCalls, idleBeforeConcurrent);
    discardDeleteCleanupForAddress(frank);
    await flush();
    await flush();
    assert.equal(counts.cleanups, cleanupBeforeConcurrent + 1);
    assert.equal(idleCalls, idleBeforeConcurrent + 1);

    // A synchronous takeFor failure must release the hold before rethrowing.
    queue.resume("network");
    queue.enqueueText({ to: "dave", text: "err" });
    await flush();
    assert.equal(pendingText.length, 1);
    queue.whenAllIdle(() => {});
    const queueWithSpy = queue as unknown as {
      takeFor: (to: string) => unknown;
    };
    const originalTakeFor = queueWithSpy.takeFor.bind(queue);
    queueWithSpy.takeFor = () => {
      throw new Error("take-for-failed");
    };
    try {
      assert.throws(
        () => beginDeleteCleanupForAddress("dave"),
        /take-for-failed/,
      );
    } finally {
      queueWithSpy.takeFor = originalTakeFor;
    }
    const cleanupBefore = counts.cleanups;
    const idleBefore = idleCalls;
    pendingText[0]({ id: "err-sent", status: "sent", sentAt: 1 });
    await flush();
    queue.syncMessages("dave", [
      {
        id: "err-sent",
        address: "dave",
        direction: "out",
        status: "sent",
        sentAt: 1,
      },
    ]);
    await flush();
    await flush();
    assert.equal(
      counts.cleanups,
      cleanupBefore + 1,
      "begin failure must not leak the hold",
    );
    assert.equal(idleCalls, idleBefore + 1);

    // A reset (abortAll/dropAll) invalidates pending cleanups: a late finish
    // must not restore the old snapshot or clear the new session's outbox or
    // drafts, and the reset already released the idle hold.
    for (const [mode, succeed] of [
      ["abort", false],
      ["abort", true],
      ["drop", false],
      ["drop", true],
    ] as const) {
      const label = `${mode}/${succeed ? "success" : "failure"}`;
      const address = `stale-${mode}-${succeed ? "ok" : "fail"}`;
      queue.pause("network");
      let clearerCalls = 0;
      const stopStaleDraft = registerAddressDraftClearer(
        address,
        () => {
          clearerCalls += 1;
        },
        () => ({ revision: 1, nonEmpty: true }),
      );
      queue.enqueueText({ to: address, text: "old-session" });
      queue.whenAllIdle(() => {});
      const staleCleanup = beginDeleteCleanupForAddress(address);
      assert.ok(staleCleanup.outbox);
      assert.equal(staleCleanup.outbox.items.length, 1);
      assert.deepEqual(queue.itemsFor(address), []);
      const resetCleanupBase: number = counts.cleanups;
      const resetIdleBase: number = idleCalls;
      if (mode === "abort") {
        await queue.abortAll("logout");
      } else {
        queue.dropAll();
      }
      await flush();
      await flush();
      assert.equal(
        counts.cleanups,
        resetCleanupBase + 1,
        `${label}: reset releases idle cleanup`,
      );
      assert.equal(idleCalls, resetIdleBase + 1, label);

      queue.pause("network");
      queue.enqueueText({ to: address, text: "new-session" });
      finishDeleteCleanupForAddress(staleCleanup, succeed);
      await flush();
      const remaining = queue.itemsFor(address);
      assert.equal(
        remaining.length,
        1,
        `${label}: stale finish must not restore old or clear new outbox`,
      );
      assert.equal(remaining[0].text, "new-session", label);
      assert.equal(
        clearerCalls,
        0,
        `${label}: stale finish must not touch drafts`,
      );
      queue.clearFor(address);
      stopStaleDraft();
      await flush();
      await flush();
    }
  } finally {
    stopIdle();
    await queue.abortAll("logout");
  }
});

test("abortAll and dropAll clear pending idle holds without clobbering newer holds", async () => {
  for (const mode of ["abort", "drop"] as const) {
    const counts = { cleanups: 0 };
    let idleCalls = 0;
    const queue = new SendQueue(
      counterAdapter(counts),
      {
        onAllIdle: () => {
          idleCalls += 1;
        },
      },
      { sendText: () => new Promise(() => {}) },
    );
    queue.pause("network");
    queue.enqueueText({ to: "alice", text: mode });
    const actions: number[] = [];
    const generationBefore = queue.cleanupGeneration();
    queue.whenAllIdle(() => actions.push(1));
    const release = queue.holdIdleCleanup();
    const snapshot = queue.takeFor("alice");
    assert.ok(snapshot);
    await flush();
    await flush();
    assert.equal(counts.cleanups, 0, mode);
    assert.equal(idleCalls, 0, mode);
    assert.deepEqual(actions, [], mode);

    if (mode === "abort") {
      await queue.abortAll("logout");
    } else {
      queue.dropAll();
    }
    await flush();
    await flush();
    assert.equal(counts.cleanups, 1, `${mode} clears the stale hold`);
    assert.equal(idleCalls, 1, mode);
    assert.notEqual(
      queue.cleanupGeneration(),
      generationBefore,
      `${mode} advances the cleanup generation`,
    );
    assert.deepEqual(actions, [1], mode);

    // Old release is a no-op after abort/drop and cannot clear a new hold.
    queue.pause("network");
    queue.enqueueText({ to: "bob", text: "next" });
    queue.whenAllIdle(() => {});
    const nextRelease = queue.holdIdleCleanup();
    assert.ok(queue.takeFor("bob"));
    release();
    await flush();
    await flush();
    assert.equal(counts.cleanups, 1, `${mode} old release keeps newer hold`);
    nextRelease();
    await flush();
    await flush();
    assert.equal(counts.cleanups, 2, `${mode} newer hold releases normally`);
  }
});
