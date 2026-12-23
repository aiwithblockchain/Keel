import assert from "node:assert/strict";
import test from "node:test";

import type { MediaAdapter, MediaSendOptions, SentMedia } from "../src/media.ts";
import {
  beginDeleteCleanupForAddress,
  finishDeleteCleanupForAddress,
  getOutboxQueue,
  registerOutboxDraftSource,
  subscribeOutboxAllIdle,
} from "../src/sharedQueue.ts";

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

test("pending delete holds cleanupTemp and idle until failure restore or success", async () => {
  const files = new Set([
    "drafts/photo.jpg",
    "drafts/photo.jpg.jpg",
    "drafts/clip.m4a",
  ]);
  let cleanupCalls = 0;
  let cancelCalls = 0;
  let holdSends = true;
  let taskSeq = 0;
  const sends: Array<{
    to: string;
    path: string;
    kind: string;
    mime: string;
    id?: string;
  }> = [];

  const adapter: MediaAdapter = {
    async pickImage() {
      return null;
    },
    async imageToJpeg(path: string) {
      const converted = `${path}.jpg`;
      files.add(converted);
      return {
        path: converted,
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
      cleanupCalls += 1;
      const removed = [...files].filter((path) => path.startsWith("drafts/"));
      for (const path of removed) {
        files.delete(path);
      }
      return removed.length;
    },
    displayUrl(path: string) {
      return path;
    },
    sendMedia(options: MediaSendOptions): Promise<SentMedia> {
      const record: (typeof sends)[number] = {
        to: options.to,
        path: options.main.path,
        kind: options.main.kind,
        mime: options.main.mime,
      };
      sends.push(record);
      if (!files.has(options.main.path)) {
        return Promise.reject({ code: "INVALID_INPUT" });
      }
      const taskId = `task-${++taskSeq}`;
      options.onTask?.(taskId);
      if (holdSends) {
        return new Promise(() => {});
      }
      const id = `sent-${sends.length}`;
      record.id = id;
      return Promise.resolve({
        uploadId: options.ids.uploadId ?? `upload-${taskSeq}`,
        mediaId: `media-${sends.length}`,
        response: { id, status: "sent", sentAt: 1 },
      });
    },
    async download() {
      throw new Error("unused");
    },
    async ack() {},
    async cancelTask() {
      cancelCalls += 1;
    },
    onUploadProgress() {
      return Promise.resolve(() => {});
    },
    onDownloadProgress() {
      return Promise.resolve(() => {});
    },
  };

  const queue = getOutboxQueue({ media: adapter });
  let idleCalls = 0;
  const stopIdle = subscribeOutboxAllIdle(() => {
    idleCalls += 1;
  });
  let stopDraft: (() => void) | null = null;
  try {
    queue.enqueueImage({
      to: "alice",
      path: "drafts/photo.jpg",
      mime: "image/jpeg",
      width: 64,
      height: 64,
      sizeBytes: 100,
    });
    queue.enqueueVoice({
      to: "alice",
      path: "drafts/clip.m4a",
      mime: "audio/mp4",
      durationMs: 1_000,
      sizeBytes: 50,
    });
    await flush();
    await flush();
    assert.deepEqual(
      sends.map((entry) => entry.path).sort(),
      ["drafts/clip.m4a", "drafts/photo.jpg.jpg"],
    );

    // Begin local deletion: the snapshot carries both active items and the
    // converted image, but temp cleanup must stay held while deletion runs.
    const failed = beginDeleteCleanupForAddress("alice");
    assert.ok(failed.outbox);
    assert.equal(failed.outbox.items.length, 2);
    assert.equal(failed.outbox.converted.length, 1);
    assert.equal(failed.outbox.converted[0].image.path, "drafts/photo.jpg.jpg");
    assert.deepEqual(queue.itemsFor("alice"), []);
    assert.equal(cancelCalls, 2);
    await flush();
    await flush();
    assert.equal(cleanupCalls, 0, "pending delete must not clean drafts");
    assert.equal(idleCalls, 0, "pending delete must not fire onAllIdle");

    // Failure restores the snapshot: source and converted files must still be
    // usable when the restored entries dispatch their sendMedia retry.
    let draftBusy = true;
    stopDraft = registerOutboxDraftSource(() => draftBusy);
    holdSends = false;
    const restoredStart = sends.length;
    finishDeleteCleanupForAddress(failed, false);
    await flush();
    await flush();
    await flush();
    const restored = sends.slice(restoredStart);
    assert.deepEqual(
      restored.map((entry) => entry.path).sort(),
      ["drafts/clip.m4a", "drafts/photo.jpg.jpg"],
      "restored image uses the converted file and voice uses its source",
    );
    assert.equal(cleanupCalls, 0, "failure restore keeps media files");
    assert.equal(idleCalls, 0);
    queue.syncMessages(
      "alice",
      restored.map((entry) => ({
        id: entry.id ?? "",
        address: "alice",
        direction: "out" as const,
        status: "sent" as const,
        sentAt: 1,
      })),
    );
    await flush();
    assert.deepEqual(queue.itemsFor("alice"), []);
    assert.equal(cleanupCalls, 0, "a busy draft still holds cleanup");
    draftBusy = false;
    stopDraft();
    stopDraft = null;

    // Success path: another peer's delete also holds idle while the kernel
    // command is pending, then releases cleanup once it succeeds.
    holdSends = true;
    files.add("drafts/bob.jpg");
    files.add("drafts/bob-clip.m4a");
    queue.enqueueImage({
      to: "bob",
      path: "drafts/bob.jpg",
      mime: "image/jpeg",
      width: 64,
      height: 64,
      sizeBytes: 100,
    });
    queue.enqueueVoice({
      to: "bob",
      path: "drafts/bob-clip.m4a",
      mime: "audio/mp4",
      durationMs: 1_000,
      sizeBytes: 50,
    });
    await flush();
    await flush();
    assert.deepEqual(
      sends.slice(restoredStart + 2).map((entry) => entry.path).sort(),
      ["drafts/bob-clip.m4a", "drafts/bob.jpg.jpg"],
    );

    const succeeded = beginDeleteCleanupForAddress("bob");
    assert.ok(succeeded.outbox);
    assert.equal(succeeded.outbox.items.length, 2);
    await flush();
    await flush();
    assert.equal(cleanupCalls, 0, "pending success delete still holds cleanup");
    assert.equal(idleCalls, 0);
    finishDeleteCleanupForAddress(succeeded, true);
    await flush();
    await flush();
    assert.equal(cleanupCalls, 1, "success releases idle cleanup");
    assert.equal(idleCalls, 1, "success releases onAllIdle");
    assert.equal(files.has("drafts/bob.jpg.jpg"), false);
    assert.equal(files.has("drafts/bob-clip.m4a"), false);
  } finally {
    stopDraft?.();
    stopIdle();
    await queue.abortAll("logout");
  }
});
