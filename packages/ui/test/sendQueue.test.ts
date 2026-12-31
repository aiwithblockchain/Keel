import test from "node:test";
import assert from "node:assert/strict";

import type {
  MediaUploadProgressPayload,
  Message,
  MessageRetryResponse,
  MessageSendResponse,
  MessageStatus,
} from "@keel/contracts";

import { STRINGS } from "../src/i18n.ts";
import type { MediaAdapter, MediaSendOptions, SentMedia } from "../src/media.ts";
import { mediaFailureCopy, outboxBubbleModel } from "../src/outbox.ts";
import {
  MAX_MEDIA_PLAINTEXT_BYTES,
  SendQueue,
  submitTextToQueue,
  type OutboxItem,
} from "../src/sendQueue.ts";

interface PendingSend {
  options: MediaSendOptions;
  settle(status: MessageStatus, id: string, mediaId?: string): void;
  reject(
    code: string,
    uploaded?: { uploadId?: string; mediaId?: string },
  ): void;
}

interface PendingText {
  input: { to: string; clientId: string; text: string; replyTo?: string };
  settle(status: MessageStatus, id: string): void;
  reject(code: string): void;
}

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

function harness(
  config: {
    concurrency?: number;
    probeNetwork?: () => Promise<boolean | null>;
    draftActive?: () => boolean;
    retryStored?: boolean;
    retryStoredError?: string;
    deferRetry?: boolean;
    newId?: () => string | null;
    suppressTempCleanup?: () => boolean;
  } = {},
) {
  let tick = 0;
  let ids = 0;
  let retryStatus: MessageStatus = "sent";
  let pendingRetry: ((value: MessageRetryResponse) => void) | null = null;
  const calls = { convert: 0, send: 0, cleanup: 0, cancelTask: 0 };
  const sends: PendingSend[] = [];
  const textSends: PendingText[] = [];
  const retriedRows: string[] = [];
  const uploadHandlers = new Set<
    (payload: MediaUploadProgressPayload) => void
  >();
  const rowsByAddress = new Map<string, readonly Message[]>();
  const accepted: string[] = [];
  const membership: OutboxItem[] = [];
  let idleRuns = 0;

  const adapter: MediaAdapter = {
    async pickImage() {
      return null;
    },
    async imageToJpeg(path: string) {
      calls.convert += 1;
      return {
        path: `${path}.jpg`,
        mime: "image/jpeg",
        width: 640,
        height: 480,
        sizeBytes: 100,
      };
    },
    async recordStart() {},
    async recordStop() {
      return {
        path: "clip.m4a",
        mime: "audio/mp4",
        durationMs: 2_000,
        sizeBytes: 50,
      };
    },
    async recordCancel() {},
    async cleanupTemp() {
      calls.cleanup += 1;
      return 1;
    },
    displayUrl(path: string) {
      return `dev://${path}`;
    },
    sendMedia(options: MediaSendOptions) {
      calls.send += 1;
      return new Promise<SentMedia>((resolve, reject) => {
        options.onTask?.(`task-${calls.send}`);
        sends.push({
          options,
          settle(status, id, mediaId = `media-${calls.send}`) {
            resolve({
              uploadId: options.ids.uploadId ?? `upload-${calls.send}`,
              mediaId,
              response: { id, status, sentAt: 1 },
            });
          },
          reject(
            code: string,
            uploaded?: { uploadId?: string; mediaId?: string },
          ) {
            reject({ code, ...uploaded });
          },
        });
      });
    },
    async download(mediaId: string) {
      return {
        mediaId,
        path: `${mediaId}.jpg`,
        mime: "image/jpeg",
        width: 1,
        height: 1,
      };
    },
    async ack() {},
    async cancelTask() {
      calls.cancelTask += 1;
    },
    onUploadProgress(handler) {
      uploadHandlers.add(handler);
      return Promise.resolve(() => {
        uploadHandlers.delete(handler);
      });
    },
    onDownloadProgress() {
      return Promise.resolve(() => {});
    },
  };

  const queue = new SendQueue(
    adapter,
    {
      onAccepted: (to) => accepted.push(to),
      onMembershipRequired: (item) => membership.push(item),
      onAllIdle: () => {
        idleRuns += 1;
      },
    },
    {
      concurrency: config.concurrency,
      now: () => {
        tick += 1;
        return 1_000 + tick;
      },
      newId: config.newId ?? (() => `id-${++ids}`),
      probeNetwork: config.probeNetwork,
      draftActive: config.draftActive,
      suppressTempCleanup: config.suppressTempCleanup,
      sendText: (input) =>
        new Promise<MessageSendResponse>((resolve, reject) => {
          textSends.push({
            input,
            settle(status, id) {
              resolve({ id, status, sentAt: 1 });
            },
            reject(code: string) {
              reject({ code });
            },
          });
        }),
      retryStored:
        config.retryStored === false
          ? undefined
          : async (rowId: string) => {
              retriedRows.push(rowId);
              if (config.retryStoredError) {
                throw { code: config.retryStoredError };
              }
              if (config.deferRetry) {
                return await new Promise<MessageRetryResponse>((resolve) => {
                  pendingRetry = resolve;
                });
              }
              return { id: rowId, status: retryStatus };
            },
      loadMessages: async (to: string) => rowsByAddress.get(to) ?? [],
    },
  );

  return {
    queue,
    adapter,
    calls,
    sends,
    textSends,
    retriedRows,
    rowsByAddress,
    accepted,
    membership,
    idleRuns: () => idleRuns,
    setRetryStatus(status: MessageStatus) {
      retryStatus = status;
    },
    resolveRetry(status: MessageStatus = "failed") {
      assert.ok(pendingRetry, "a deferred retry is waiting");
      pendingRetry({ id: "row-deferred", status });
      pendingRetry = null;
    },
    sendFor(clientId: string): PendingSend {
      const found = sends.find((send) => send.options.clientId === clientId);
      assert.ok(found, `no pending send for ${clientId}`);
      return found;
    },
    emitUpload(payload: MediaUploadProgressPayload) {
      for (const handler of uploadHandlers) {
        handler(payload);
      }
    },
  };
}

let imageCount = 0;
function img(to: string, filename?: string) {
  imageCount += 1;
  return {
    to,
    path: `pick-${imageCount}.png`,
    previewPath: `preview-${imageCount}.jpg`,
    mime: "image/png",
    width: 640,
    height: 480,
    sizeBytes: 100,
    ...(filename !== undefined ? { filename } : {}),
  };
}

let voiceCount = 0;
function voiceClip(to: string) {
  voiceCount += 1;
  return {
    to,
    path: `voice-${voiceCount}.m4a`,
    mime: "audio/mp4",
    durationMs: 2_000,
    sizeBytes: 50,
  };
}

function failedRow(address: string, id: string, text: string, sentAt: number): Message {
  return { id, address, direction: "out", status: "failed", sentAt, text };
}

test("same-conversation images send one at a time, in enqueue order", async () => {
  const h = harness();
  const first = h.queue.enqueueImage(img("alice"));
  const second = h.queue.enqueueImage(img("alice"));
  await flush();
  assert.equal(h.calls.send, 1);
  assert.equal(first.state, "encrypting");
  assert.equal(second.state, "waiting");
  h.sendFor(first.clientId).settle("sent", "m1");
  await flush();
  assert.equal(h.calls.send, 2);
  assert.equal(second.state, "encrypting");
  assert.equal(h.sends[1].options.clientId, second.clientId);
});

test("media slots cap at two across conversations and drop to one after INTERNAL", async () => {
  const h = harness();
  const a = h.queue.enqueueImage(img("a"));
  const clip = h.queue.enqueueVoice(voiceClip("b"));
  const c = h.queue.enqueueImage(img("c"));
  await flush();
  assert.equal(h.calls.send, 2);
  assert.equal(c.state, "waiting");
  h.sendFor(clip.clientId).reject("INTERNAL");
  await flush();
  assert.equal(a.state, "encrypting");
  assert.equal(c.state, "waiting");
  h.sendFor(a.clientId).settle("sent", "m1");
  await flush();
  assert.equal(h.calls.send, 3);
  const d = h.queue.enqueueImage(img("d"));
  await flush();
  assert.equal(h.calls.send, 3, "one media send at a time after the downgrade");
  assert.equal(d.state, "waiting");
  h.sendFor(c.clientId).settle("sent", "m3");
  await flush();
  assert.equal(h.calls.send, 4);
});

test("text overtakes an in-flight image and takes no media slot", async () => {
  const h = harness();
  h.queue.enqueueImage(img("a"));
  h.queue.enqueueImage(img("b"));
  await flush();
  assert.equal(h.calls.send, 2);
  const text = h.queue.enqueueText({ to: "c", text: "hello" });
  assert.equal(h.textSends.length, 1);
  assert.equal(text.state, "sending");
});

test("voice overtakes an image but still occupies a media slot", async () => {
  const h = harness();
  const image = h.queue.enqueueImage(img("alice"));
  await flush();
  assert.equal(h.calls.send, 1);
  const clip = h.queue.enqueueVoice(voiceClip("alice"));
  await flush();
  assert.equal(h.calls.send, 2, "voice bypasses the image serial gate");
  assert.equal(clip.state, "encrypting");
  const third = h.queue.enqueueImage(img("alice"));
  await flush();
  assert.equal(h.calls.send, 2, "the second image still waits for the first");
  assert.equal(third.state, "waiting");
  const other = h.queue.enqueueImage(img("carol"));
  await flush();
  assert.equal(h.calls.send, 2, "both slots are taken by image + voice");
  assert.equal(other.state, "waiting");
  h.sendFor(image.clientId).settle("sent", "m1");
  await flush();
  assert.equal(h.calls.send, 3);
});

test("an image caption travels from enqueue to send_media", async () => {
  const h = harness();
  const item = h.queue.enqueueImage({ ...img("alice"), text: "first caption" });
  await flush();
  assert.equal(item.text, "first caption");
  const pending = h.sendFor(item.clientId);
  assert.equal(pending.options.text, "first caption");
  const plain = h.queue.enqueueImage(img("alice"));
  await flush();
  pending.settle("sent", "m1");
  await flush();
  assert.equal(plain.text, undefined);
  assert.equal(h.sendFor(plain.clientId).options.text, undefined);
});

test("queued images keep each item's filename through send and retry", async () => {
  const h = harness();
  const first = h.queue.enqueueImage(img("alice", "第一张 照片.jpg"));
  const second = h.queue.enqueueImage(img("alice", "第二张.png"));
  await flush();
  assert.equal(h.calls.send, 1);
  assert.equal(h.sends[0].options.main.filename, "第一张 照片.jpg");
  h.sendFor(first.clientId).settle("sent", "m1");
  await flush();
  assert.equal(h.calls.send, 2);
  assert.equal(h.sends[1].options.main.filename, "第二张.png");
  h.sendFor(second.clientId).settle("sent", "m2");
  await flush();

  const retriedItem = h.queue.enqueueImage(img("bob", "重复 失败.jpg"));
  await flush();
  assert.equal(h.sends[2].options.main.filename, "重复 失败.jpg");
  h.sendFor(retriedItem.clientId).reject("INTERNAL");
  await flush();
  await h.queue.retry(retriedItem.id);
  await flush();
  assert.equal(h.calls.send, 4);
  assert.equal(h.sends[3].options.main.filename, "重复 失败.jpg");
  assert.equal(h.sends[3].options.main.path, h.sends[2].options.main.path);
});

test("queued images omit empty or missing filenames and voice never sets one", async () => {
  const h = harness();
  const empty = h.queue.enqueueImage({ ...img("alice"), filename: "" });
  const plain = h.queue.enqueueImage(img("carol"));
  const clip = h.queue.enqueueVoice(voiceClip("dave"));
  assert.equal("filename" in (empty.source ?? {}), false);
  assert.equal("filename" in (plain.source ?? {}), false);
  assert.equal("filename" in (clip.source ?? {}), false);
  await flush();
  assert.equal("filename" in h.sends[0].options.main, false);
  assert.equal("filename" in h.sends[1].options.main, false);
  h.sends[0].settle("sent", "m1");
  await flush();
  assert.equal("filename" in h.sendFor(clip.clientId).options.main, false);
});

test("retrying an image returns it to the conversation tail", async () => {
  const h = harness();
  const a = h.queue.enqueueImage(img("x"));
  const b = h.queue.enqueueImage(img("x"));
  await flush();
  assert.equal(h.calls.send, 1);
  h.sends[0].reject("INTERNAL");
  await flush();
  assert.equal(a.state, "failed");
  assert.equal(h.calls.send, 2);
  assert.deepEqual(
    h.queue.itemsFor("x").map((item) => item.id),
    [a.id, b.id],
  );
  await h.queue.retry(a.id);
  assert.deepEqual(
    h.queue.itemsFor("x").map((item) => item.id),
    [b.id, a.id],
  );
  await flush();
  assert.equal(a.state, "waiting");
  assert.equal(h.calls.send, 2);
  h.sends[1].settle("sent", "m2");
  await flush();
  assert.equal(h.calls.send, 3);
  assert.equal(h.sends[2].options.clientId, a.clientId);
});

test("retrying text returns it to the tail and reuses its clientId", async () => {
  const h = harness();
  const t1 = h.queue.enqueueText({ to: "x", text: "hello" });
  const t2 = h.queue.enqueueText({ to: "x", text: "world" });
  assert.equal(h.textSends.length, 2);
  h.textSends[0].reject("INTERNAL");
  await flush();
  assert.equal(t1.state, "failed");
  await h.queue.retry(t1.id);
  assert.deepEqual(
    h.queue.itemsFor("x").map((item) => item.id),
    [t2.id, t1.id],
  );
  await flush();
  assert.equal(h.textSends.length, 3);
  assert.equal(h.textSends[2].input.clientId, t1.clientId);
});

test("a failed bubble yields to its persisted row", async () => {
  const h = harness();
  const text = h.queue.enqueueText({ to: "x", text: "hi" });
  h.textSends[0].reject("INTERNAL");
  await flush();
  assert.equal(text.state, "failed");
  h.queue.syncMessages("x", [failedRow("x", "row-1", "hi", text.createdAt)]);
  assert.equal(
    h.queue.itemsFor("x").length,
    0,
    "the row owns rendering and Retry",
  );
});

test("retry refreshes first and replays the row without resending", async () => {
  const h = harness();
  const text = h.queue.enqueueText({ to: "x", text: "hi" });
  h.textSends[0].reject("NETWORK");
  await flush();
  h.rowsByAddress.set("x", [failedRow("x", "row-1", "hi", text.createdAt)]);
  h.queue.resume();
  await h.queue.retry(text.id);
  assert.deepEqual(h.retriedRows, ["row-1"]);
  assert.equal(
    h.textSends.length,
    1,
    "no resend when the row is already there",
  );
  assert.equal(text.state, "sent");
  assert.equal(text.messageId, "row-1");
});

test("a persisted retry rejection reports failure and keeps Retry available", async () => {
  const h = harness({ retryStoredError: "FORBIDDEN" });
  const text = h.queue.enqueueText({ to: "x", text: "hi" });
  h.textSends[0].settle("failed", "row-1");
  await flush();
  assert.equal(text.rowId, "row-1");
  assert.equal(text.state, "failed");

  const result = await h.queue.retry(text.id);

  assert.deepEqual(result, {
    ok: false,
    errorCode: "FORBIDDEN",
    waiting: false,
  });
  assert.deepEqual(h.retriedRows, ["row-1"]);
  assert.equal(text.state, "failed");
  assert.equal(text.errorCode, "FORBIDDEN");
  assert.equal(text.rowId, "row-1", "Retry stays bound to the persisted row");
});

test("a persisted retry success reports true", async () => {
  const h = harness();
  const text = h.queue.enqueueText({ to: "x", text: "hi" });
  h.textSends[0].settle("failed", "row-1");
  await flush();
  assert.equal(text.rowId, "row-1");

  const result = await h.queue.retry(text.id);

  assert.deepEqual(result, { ok: true, errorCode: null, waiting: false });
  assert.deepEqual(h.retriedRows, ["row-1"]);
  assert.equal(text.state, "sent");
  assert.equal(text.messageId, "row-1");
});

test("a failed persisted retry without retryStored reports failure", async () => {
  const h = harness({ retryStored: false });
  const text = h.queue.enqueueText({ to: "x", text: "hi" });
  h.textSends[0].settle("failed", "row-1");
  await flush();
  assert.equal(text.rowId, "row-1");

  const result = await h.queue.retry(text.id);

  assert.deepEqual(result, {
    ok: false,
    errorCode: "INTERNAL",
    waiting: false,
  });
  assert.equal(text.state, "failed");
  assert.equal(text.errorCode, "INTERNAL");
});

test("an idempotent resend returning Ok(failed) binds the row and retries it", async () => {
  const h = harness();
  const text = h.queue.enqueueText({ to: "x", text: "hey" });
  h.textSends[0].reject("NETWORK");
  await flush();
  h.queue.resume();
  await h.queue.retry(text.id);
  await flush();
  assert.equal(h.textSends.length, 2);
  // The stored row's sentAt may be far from createdAt; binding uses the
  // response id, never a time window.
  h.rowsByAddress.set("x", [
    failedRow("x", "row-9", "hey", text.createdAt - 60_000),
  ]);
  h.textSends[1].settle("failed", "row-9");
  await flush();
  assert.equal(text.rowId, "row-9");
  assert.equal(text.messageId, "row-9");
  assert.deepEqual(h.retriedRows, ["row-9"]);
  assert.equal(text.state, "sent");
});

test("a persisted retry without retryStored fails as INTERNAL", async () => {
  const h = harness({ retryStored: false });
  const text = h.queue.enqueueText({ to: "x", text: "hey" });
  h.textSends[0].reject("NETWORK");
  await flush();
  h.queue.resume();
  await h.queue.retry(text.id);
  await flush();
  h.textSends[1].settle("failed", "row-9");
  await flush();
  assert.equal(text.rowId, "row-9");
  assert.equal(text.state, "failed");
  assert.equal(text.errorCode, "INTERNAL");
});

test("a media failure without a mediaId never matches another row", async () => {
  const h = harness();
  const image = h.queue.enqueueImage(img("x"));
  await flush();
  h.sends[0].reject("INTERNAL");
  await flush();
  assert.equal(image.state, "failed");
  assert.equal(image.mediaId, null);
  const otherRow: Message = {
    id: "other-row",
    address: "x",
    direction: "out",
    status: "failed",
    sentAt: image.createdAt,
    kind: "media",
    attachments: [
      {
        attachmentId: "other-attachment",
        kind: "image",
        mime: "image/jpeg",
        plaintextSize: 1,
        mediaId: "someone-else",
      },
    ],
  };
  h.queue.syncMessages("x", [otherRow]);
  assert.equal(image.state, "failed", "not yielded to somebody else's row");
  assert.equal(h.queue.itemsFor("x").length, 1);
  await h.queue.retry(image.id);
  await flush();
  assert.deepEqual(h.retriedRows, []);
  assert.equal(h.calls.send, 2, "no match resends with the same ids");
  assert.equal(h.sends[1].options.clientId, image.clientId);
});

test("failed-row handover trusts the send client id over content heuristics", async () => {
  const h = harness();
  const text = h.queue.enqueueText({ to: "x", text: "hi" });
  h.textSends[0].reject("NETWORK");
  await flush();
  const foreign: Message = {
    ...failedRow("x", "row-other", "hi", text.createdAt),
    clientId: "someone-else",
  };
  h.queue.syncMessages("x", [foreign]);
  assert.equal(
    h.queue.itemsFor("x").length,
    1,
    "another send's row never claims the item",
  );
  const mine: Message = {
    ...failedRow("x", "row-1", "hi", text.createdAt + 60_000),
    clientId: text.clientId,
  };
  h.queue.syncMessages("x", [mine]);
  assert.equal(
    h.queue.itemsFor("x").length,
    0,
    "the client id claims the row outside the text window",
  );
});

test("a failed item yields to a self-healed delivered row by client id", async () => {
  const h = harness();
  const text = h.queue.enqueueText({ to: "x", text: "hi" });
  h.textSends[0].reject("NETWORK");
  await flush();
  assert.equal(text.state, "failed");
  const healed: Message = {
    ...failedRow("x", "row-1", "hi", text.createdAt + 60_000),
    status: "delivered",
    clientId: text.clientId,
  };
  h.queue.syncMessages("x", [healed]);
  assert.equal(
    h.queue.itemsFor("x").length,
    0,
    "the delivered row owns rendering once the receipt heals the failure",
  );
});

test("accepted bubbles stay on screen until their row appears", async () => {
  const h = harness();
  const text = h.queue.enqueueText({ to: "x", text: "yo" });
  h.textSends[0].settle("sent", "m1");
  await flush();
  assert.equal(text.state, "sent");
  assert.equal(text.messageId, "m1");
  assert.deepEqual(h.accepted, ["x"]);
  assert.ok(h.queue.itemsFor("x").some((item) => item.id === text.id));
  h.queue.syncMessages("x", []);
  assert.ok(h.queue.itemsFor("x").some((item) => item.id === text.id));
  h.queue.syncMessages("x", [
    { id: "m1", address: "x", direction: "out", status: "sent", sentAt: 1 },
  ]);
  assert.equal(h.queue.itemsFor("x").length, 0);
});

test("upload events drive the media stages and cache the mediaId", async () => {
  const h = harness();
  const image = h.queue.enqueueImage(img("x"));
  await flush();
  const uploadId = h.sends[0].options.ids.uploadId;
  assert.ok(uploadId);
  h.emitUpload({
    taskId: "task-1",
    uploadId,
    phase: "running",
    stage: "encrypting",
    uploadedBytes: 10,
    totalBytes: 100,
  });
  assert.equal(image.state, "encrypting");
  assert.equal(image.stage, "encrypting");
  h.emitUpload({
    taskId: "task-1",
    uploadId,
    phase: "running",
    stage: "uploading",
    uploadedBytes: 100,
    totalBytes: 100,
  });
  assert.equal(image.state, "uploading");
  assert.equal(image.stage, "uploading");
  assert.equal(image.progress, null);
  h.emitUpload({
    taskId: "task-1",
    uploadId,
    phase: "completed",
    uploadedBytes: 100,
    totalBytes: 100,
    mediaId: "media-9",
  });
  assert.equal(image.mediaId, "media-9");
  assert.equal(image.progress, 1);
  assert.equal(image.stage, null);
});

test("network failure fails only the attempted item and pauses the rest", async () => {
  let online = false;
  const h = harness({ probeNetwork: async () => online });
  const first = h.queue.enqueueText({ to: "x", text: "one" });
  h.textSends[0].reject("NETWORK");
  await flush();
  assert.equal(first.state, "failed");
  assert.equal(first.errorCode, "NETWORK");
  const second = h.queue.enqueueText({ to: "x", text: "two" });
  await flush();
  assert.equal(h.textSends.length, 1);
  assert.equal(second.state, "waiting");
  h.queue.resumeProbe();
  await flush();
  assert.equal(h.textSends.length, 1, "still offline");
  assert.equal(second.state, "waiting");
  online = true;
  h.queue.resumeProbe();
  await flush();
  assert.equal(h.textSends.length, 2);
  assert.equal(second.state, "sending");
});

test("whenAllIdle runs once and cleans the draft root once", async () => {
  const h = harness();
  const text = h.queue.enqueueText({ to: "x", text: "bye" });
  const actions: number[] = [];
  h.queue.whenAllIdle(() => actions.push(1));
  h.textSends[0].settle("sent", "m1");
  await flush();
  h.queue.syncMessages("x", [
    { id: "m1", address: "x", direction: "out", status: "sent", sentAt: 1 },
  ]);
  await flush();
  assert.deepEqual(actions, [1]);
  assert.equal(h.calls.cleanup, 1);
  assert.equal(h.idleRuns(), 1);
  assert.ok(!h.queue.allItems().some((item) => item.id === text.id));
  h.queue.syncMessages("x", []);
  await flush();
  assert.equal(h.calls.cleanup, 1);
  assert.equal(h.idleRuns(), 1);
});

test("abortAll cancels in-flight work; logout also drops finished items", async () => {
  const h = harness();
  const image = h.queue.enqueueImage(img("x"));
  const text = h.queue.enqueueText({ to: "y", text: "oops" });
  await flush();
  h.textSends[0].reject("NETWORK");
  await flush();
  assert.equal(text.state, "failed");
  assert.equal(image.state, "encrypting");
  await h.queue.abortAll("lock");
  assert.equal(h.calls.cancelTask, 1);
  assert.deepEqual(
    h.queue.allItems().map((item) => item.id),
    [text.id],
    "lock keeps finished items",
  );
  await h.queue.abortAll("logout");
  assert.equal(h.queue.allItems().length, 0);
  h.sends[0].settle("sent", "m1");
  await flush();
  assert.equal(h.queue.allItems().length, 0);
});

test("ordinary logout still runs temp cleanup once the abort empties the queue", async () => {
  const h = harness();
  h.queue.enqueueImage(img("x"));
  await flush();
  await h.queue.abortAll("logout");
  await flush();
  assert.equal(h.calls.cancelTask, 1);
  assert.equal(h.calls.cleanup, 1);
});

test("abortAll under invalidation skips temp cleanup but resumes it on a later normal cycle", async () => {
  let invalidated = true;
  const h = harness({ suppressTempCleanup: () => invalidated });
  h.queue.enqueueImage(img("x"));
  await flush();
  const idleActions: number[] = [];
  h.queue.whenAllIdle(() => idleActions.push(1));
  await h.queue.abortAll("logout");
  await flush();
  assert.equal(h.calls.cancelTask, 1);
  assert.equal(h.queue.allItems().length, 0);
  assert.equal(h.calls.cleanup, 0, "terminal invalidation preserves drafts");
  assert.deepEqual(idleActions, [1], "idle callbacks still run for disposal");
  invalidated = false;
  h.queue.enqueueText({ to: "z", text: "fresh" });
  await flush();
  await h.queue.abortAll("logout");
  await flush();
  assert.equal(h.calls.cleanup, 1, "ordinary cleanup works after invalidation clears");
});

test("a membership refusal drops only that item", async () => {
  const h = harness();
  const first = h.queue.enqueueText({ to: "x", text: "a" });
  const second = h.queue.enqueueText({ to: "x", text: "b" });
  h.textSends[0].reject("MEMBERSHIP_REQUIRED");
  await flush();
  assert.equal(h.membership.length, 1);
  assert.equal(h.membership[0].id, first.id);
  assert.ok(!h.queue.itemsFor("x").some((item) => item.id === first.id));
  assert.equal(second.state, "sending");
});

test("a conversion failure fails the bubble and frees the media slot", async () => {
  const h = harness();
  h.adapter.imageToJpeg = async () => {
    throw { code: "INVALID_INPUT" };
  };
  const image = h.queue.enqueueImage(img("x"));
  await flush();
  assert.equal(image.state, "failed");
  assert.equal(image.errorCode, "INVALID_INPUT");
  assert.equal(h.calls.send, 0);
  h.adapter.imageToJpeg = async (path: string) => ({
    path: `${path}.jpg`,
    mime: "image/jpeg",
    width: 640,
    height: 480,
    sizeBytes: 100,
  });
  const retried = h.queue.enqueueImage(img("y"));
  await flush();
  assert.equal(h.calls.send, 1);
  assert.equal(retried.state, "encrypting");
});

test("pausing stops new work; resuming sends it in queue order", async () => {
  const h = harness();
  h.queue.pause("soft-lock");
  const text = h.queue.enqueueText({ to: "x", text: "held" });
  await flush();
  assert.equal(h.textSends.length, 0);
  assert.equal(text.state, "waiting");
  h.queue.resume("soft-lock");
  await flush();
  assert.equal(h.textSends.length, 1);
  assert.equal(text.state, "sending");
});

test("a pause keeps in-flight media running and blocks the next one until resume", async () => {
  const h = harness();
  const first = h.queue.enqueueImage(img("x"));
  const second = h.queue.enqueueImage(img("x"));
  await flush();
  assert.equal(h.calls.send, 1);
  h.queue.pause("soft-lock");
  h.sendFor(first.clientId).settle("sent", "m1");
  await flush();
  assert.equal(h.calls.cancelTask, 0, "in-flight send is never cancelled");
  assert.equal(h.calls.send, 1, "the next image waits for release");
  assert.equal(second.state, "waiting");
  h.queue.resume("soft-lock");
  await flush();
  assert.equal(h.calls.send, 2);
  assert.equal(h.sendFor(second.clientId).options.clientId, second.clientId);
});

test("items enqueued while paused stay queued and send nothing", async () => {
  const h = harness();
  h.queue.pause("soft-lock");
  const image = h.queue.enqueueImage(img("x"));
  const clip = h.queue.enqueueVoice(voiceClip("y"));
  await flush();
  assert.equal(h.calls.send, 0);
  assert.equal(image.state, "waiting");
  assert.equal(clip.state, "waiting");
});

test("pause reasons clear one at a time and stay independent", async () => {
  const h = harness();
  const failed = h.queue.enqueueText({ to: "x", text: "offline" });
  h.textSends[0].reject("NETWORK");
  await flush();
  assert.equal(failed.state, "failed");
  h.queue.pause("soft-lock");
  h.queue.resume("soft-lock");
  const held = h.queue.enqueueText({ to: "x", text: "still offline" });
  await flush();
  assert.equal(h.textSends.length, 1, "network pause outlives the soft lock");
  assert.equal(held.state, "waiting");
  h.queue.resume("network");
  await flush();
  assert.equal(h.textSends.length, 2);
});

test("releasing one reason does not resume while another is still held", async () => {
  const h = harness();
  h.queue.pause("soft-lock");
  h.queue.resume("network");
  const held = h.queue.enqueueText({ to: "x", text: "held" });
  await flush();
  assert.equal(h.textSends.length, 0);
  assert.equal(held.state, "waiting");
  h.queue.resume("soft-lock");
  await flush();
  assert.equal(h.textSends.length, 1);
});

test("abortAll clears pause reasons so later enqueues send again", async () => {
  const h = harness();
  h.queue.pause("soft-lock");
  await h.queue.abortAll("lock");
  const text = h.queue.enqueueText({ to: "x", text: "after abort" });
  await flush();
  assert.equal(h.textSends.length, 1);
  assert.equal(text.state, "sending");
});

test("an account switch drops the outbox and clears its network pause", async () => {
  const h = harness();
  const failed = h.queue.enqueueText({ to: "x", text: "one" });
  h.textSends[0].reject("NETWORK");
  await flush();
  assert.equal(failed.state, "failed");
  h.queue.enqueueText({ to: "x", text: "two" });
  await flush();
  assert.deepEqual(h.queue.pausedReasonsSnapshot(), ["network"]);

  await h.queue.abortAll("logout");
  assert.equal(h.queue.allItems().length, 0, "nothing survives into the next account");
  assert.deepEqual(h.queue.pausedReasonsSnapshot(), []);

  const fresh = h.queue.enqueueText({ to: "y", text: "fresh" });
  await flush();
  assert.equal(h.textSends.length, 2);
  assert.equal(fresh.state, "sending");
});

test("a paused queue with waiting items is not idle; clearing sends then idles", async () => {
  const h = harness();
  h.queue.pause("soft-lock");
  const text = h.queue.enqueueText({ to: "x", text: "held" });
  const actions: number[] = [];
  h.queue.whenAllIdle(() => actions.push(1));
  await flush();
  assert.deepEqual(actions, []);
  h.queue.resume("soft-lock");
  await flush();
  h.textSends[0].settle("sent", "m1");
  await flush();
  assert.deepEqual(actions, []);
  h.queue.syncMessages("x", [
    { id: "m1", address: "x", direction: "out", status: "sent", sentAt: 1 },
  ]);
  await flush();
  assert.deepEqual(actions, [1]);
  assert.ok(!h.queue.allItems().some((item) => item.id === text.id));
});

test("VAULT_LOCKED during a text send requeues it without a failure bubble", async () => {
  const h = harness();
  const first = h.queue.enqueueText({ to: "x", text: "one" });
  h.textSends[0].reject("VAULT_LOCKED");
  await flush();
  assert.equal(first.state, "waiting");
  assert.equal(first.errorCode, null);
  const second = h.queue.enqueueText({ to: "x", text: "two" });
  await flush();
  assert.equal(h.textSends.length, 1, "the lock reason holds new work");
  assert.equal(second.state, "waiting");
  h.queue.noteLockIdentity("kl1same");
  h.queue.unlock("kl1same");
  await flush();
  assert.equal(h.textSends.length, 3);
  assert.equal(h.textSends[1].input.text, "one");
  assert.equal(h.textSends[2].input.text, "two");
});

test("VAULT_LOCKED during a media send requeues it with its ids and ignores stale progress", async () => {
  const h = harness();
  const image = h.queue.enqueueImage(img("x"));
  await flush();
  const uploadId = image.uploadId;
  assert.ok(uploadId);
  const path = image.source?.path;
  h.sendFor(image.clientId).reject("VAULT_LOCKED");
  await flush();
  assert.equal(image.state, "waiting");
  assert.notEqual(image.state, "failed", "a held media item never fails");
  assert.equal(image.errorCode, null, "a held item carries no failure");
  assert.ok(
    h.queue.pausedReasonsSnapshot().includes("soft-lock"),
    "the lock reason holds the queue",
  );
  assert.equal(image.uploadId, uploadId);
  assert.equal(image.source?.path, path);
  h.emitUpload({
    taskId: "task-1",
    uploadId,
    phase: "completed",
    uploadedBytes: 100,
    totalBytes: 100,
  });
  assert.equal(image.state, "waiting", "a stale upload event cannot revive it");
  const next = h.queue.enqueueImage(img("x"));
  await flush();
  assert.equal(h.calls.send, 1, "nothing new is sent while held");
  h.queue.noteLockIdentity("kl1same");
  h.queue.unlock("kl1same");
  await flush();
  // Same-conversation images serialize on the image slot: the held image
  // restarts now, and the queued one starts only once it settles.
  assert.equal(h.calls.send, 2);
  h.sends[1].settle("sent", "msg-after-lock");
  await flush();
  assert.equal(h.calls.send, 3);
  assert.equal(
    h.sendFor(image.clientId).options.ids.uploadId,
    uploadId,
    "the held image keeps its upload id",
  );
  assert.equal(
    h.sendFor(next.clientId).options.ids.uploadId,
    next.uploadId,
    "the queued image follows it in order",
  );
  assert.deepEqual(
    h.sends.slice(1).map((send) => send.options.clientId),
    [image.clientId, next.clientId],
    "both media items resume in enqueue order, none discarded",
  );
});

test("a late VAULT_LOCKED after abort changes nothing and does not pause", async () => {
  const h = harness();
  h.queue.enqueueText({ to: "x", text: "a" });
  await flush();
  await h.queue.abortAll("lock");
  h.textSends[0].reject("VAULT_LOCKED");
  await flush();
  assert.equal(h.queue.allItems().length, 0);
  const after = h.queue.enqueueText({ to: "x", text: "b" });
  await flush();
  assert.equal(h.textSends.length, 2);
  assert.equal(after.state, "sending");
});

test("unlock only resumes the account that was paused", async () => {
  const h = harness();
  h.queue.pause("soft-lock");
  h.queue.noteLockIdentity("kl1vault-a");
  h.queue.enqueueText({ to: "x", text: "held" });
  h.queue.unlock("kl1vault-b");
  assert.equal(h.queue.allItems().length, 0, "a different account drops the queue");
  const fresh = h.queue.enqueueText({ to: "x", text: "fresh" });
  await flush();
  assert.equal(h.textSends.length, 1);
  assert.equal(h.textSends[0].input.text, "fresh");
  assert.equal(fresh.state, "sending");
});

test("exactly 10 MiB of plaintext is accepted at the media boundary", async () => {
  const h = harness();
  h.adapter.imageToJpeg = async (path: string) => ({
    path: `${path}.jpg`,
    mime: "image/jpeg",
    width: 640,
    height: 480,
    sizeBytes: 10 * 1024 * 1024,
  });
  const image = h.queue.enqueueImage({ ...img("boundary"), sizeBytes: 0 });
  await flush();
  assert.equal(MAX_MEDIA_PLAINTEXT_BYTES, 10_485_760);
  assert.equal(h.calls.send, 1, "exactly 10 MiB reaches the shell");
  assert.equal(
    h.sends[0].options.main.sizeBytes,
    10_485_760,
    "the shell receives the boundary plaintext size",
  );
  assert.equal(image.errorCode, null);
  assert.notEqual(image.state, "failed");
  h.sendFor(image.clientId).settle("sent", "m-boundary");
  await flush();
  assert.equal(image.state, "sent", "an accepted media send advances to sent");
});

test("the converted plaintext size is capped even when enqueue carried zero", async () => {
  const h = harness();
  h.adapter.imageToJpeg = async (path: string) => ({
    path: `${path}.jpg`,
    mime: "image/jpeg",
    width: 1,
    height: 1,
    sizeBytes: 10 * 1024 * 1024 + 1,
  });
  const image = h.queue.enqueueImage({ ...img("x"), sizeBytes: 0 });
  await flush();
  assert.equal(10 * 1024 * 1024 + 1, 10_485_761);
  assert.equal(image.state, "failed");
  assert.equal(image.errorCode, "MEDIA_TOO_LARGE");
  assert.equal(h.calls.send, 0, "nothing reaches the shell");
  for (const locale of ["en", "zh-Hans"] as const) {
    const copy = STRINGS[locale].chat;
    assert.equal(outboxBubbleModel(image, copy).label, copy.mediaTooLarge);
    assert.equal(
      mediaFailureCopy(image.errorCode, copy.attachFailed, copy),
      copy.mediaTooLarge,
    );
  }
});

test("a pre-persist auth failure keeps a retryable local bubble", async () => {
  const h = harness();
  const text = h.queue.enqueueText({ to: "x", text: "hi" });
  h.textSends[0].reject("AUTH_FAILED");
  await flush();
  assert.equal(text.state, "failed");
  assert.equal(h.membership.length, 0);
  await h.queue.retry(text.id);
  await flush();
  assert.equal(h.textSends.length, 2);
  assert.equal(h.textSends[1].input.clientId, text.clientId);
});

test("a terminal failed response with an id yields to the persisted row", async () => {
  const h = harness();
  const text = h.queue.enqueueText({ to: "x", text: "hi" });
  h.textSends[0].settle("failed", "row-1");
  await flush();
  assert.equal(text.rowId, "row-1");
  assert.deepEqual(h.accepted, ["x"]);
  h.queue.syncMessages("x", [failedRow("x", "row-1", "hi", text.createdAt)]);
  assert.equal(h.queue.allItems().length, 0, "the row owns Retry; no double");
});

test("submitTextToQueue fails closed when ids cannot be minted", () => {
  const h = harness({ newId: () => null });
  assert.equal(submitTextToQueue(h.queue, "x", "kept"), false);
  assert.equal(h.queue.allItems().length, 0);
  assert.equal(h.textSends.length, 0);
});

test("Retry on a paused network probes first and stays failed when offline", async () => {
  let online = false;
  let probes = 0;
  const h = harness({
    probeNetwork: async () => {
      probes += 1;
      return online;
    },
  });
  const text = h.queue.enqueueText({ to: "x", text: "one" });
  h.textSends[0].reject("NETWORK");
  await flush();
  assert.equal(text.state, "failed");
  const held = h.queue.enqueueText({ to: "x", text: "two" });
  await flush();
  assert.equal(h.textSends.length, 1);

  const offlineResult = await h.queue.retry(text.id);
  assert.deepEqual(offlineResult, {
    ok: false,
    errorCode: "NETWORK",
    waiting: false,
  });
  assert.equal(probes, 1);
  assert.equal(text.state, "failed", "a failed probe leaves Retry in place");
  assert.equal(text.errorCode, "NETWORK");
  assert.equal(h.textSends.length, 1, "nothing was requeued");
  assert.deepEqual(h.queue.pausedReasonsSnapshot(), ["network"]);
  assert.equal(held.state, "waiting");

  online = true;
  const onlineResult = await h.queue.retry(text.id);
  assert.deepEqual(onlineResult, { ok: true, errorCode: null, waiting: false });
  assert.equal(probes, 2);
  assert.deepEqual(h.queue.pausedReasonsSnapshot(), []);
  assert.equal(h.textSends.length, 3, "the held item and the retried one both go");
  assert.equal(h.textSends[2].input.clientId, text.clientId);
  assert.notEqual(text.state, "failed");
});

test("a queue without a probe requeues on Retry and waits for the resume", async () => {
  const h = harness();
  const text = h.queue.enqueueText({ to: "x", text: "one" });
  h.textSends[0].reject("NETWORK");
  await flush();
  assert.equal(text.state, "failed");
  await h.queue.retry(text.id);
  assert.equal(text.state, "waiting", "the bubble leaves failed");
  assert.equal(h.textSends.length, 1, "the network pause still holds it");
  h.queue.resume("network");
  await flush();
  assert.equal(h.textSends.length, 2);
  assert.equal(h.textSends[1].input.clientId, text.clientId);
});

test("RetryResult no-op and missing-clientId branches keep structured results", async () => {
  const h = harness();
  assert.deepEqual(await h.queue.retry("missing"), {
    ok: true,
    errorCode: null,
    waiting: false,
  });
  const noIds = harness({ newId: () => null });
  const item = noIds.queue.enqueueText({ to: "x", text: "hi" });
  assert.equal(item.clientId, "");
  const result = await noIds.queue.retry(item.id);
  assert.deepEqual(result, {
    ok: false,
    errorCode: "INTERNAL",
    waiting: false,
  });
  assert.equal(item.state, "failed");
  assert.equal(item.errorCode, "INTERNAL");
});

test("BLOCKED retry preserves the failed item and does not pause the queue", async () => {
  const h = harness({ retryStoredError: "BLOCKED" });
  const text = h.queue.enqueueText({ to: "x", text: "hi" });
  h.textSends[0].settle("failed", "row-1");
  await flush();
  assert.equal(text.rowId, "row-1");

  const result = await h.queue.retry(text.id);

  assert.deepEqual(result, {
    ok: false,
    errorCode: "BLOCKED",
    waiting: false,
  });
  assert.equal(text.state, "failed");
  assert.equal(text.errorCode, "BLOCKED");
  assert.equal(text.rowId, "row-1");
  assert.deepEqual(h.queue.pausedReasonsSnapshot(), []);
  const other = h.queue.enqueueText({ to: "y", text: "still works" });
  await flush();
  assert.equal(h.textSends.length, 2, "other sends still proceed");
  assert.equal(other.state, "sending");
});

test("VAULT_LOCKED retry waits under soft lock without showing failure", async () => {
  const h = harness({ retryStoredError: "VAULT_LOCKED" });
  const text = h.queue.enqueueText({ to: "x", text: "hi" });
  h.textSends[0].settle("failed", "row-1");
  await flush();

  const result = await h.queue.retry(text.id);

  assert.deepEqual(result, { ok: true, errorCode: null, waiting: true });
  assert.equal(text.state, "waiting");
  assert.equal(text.errorCode, null);
  assert.deepEqual(h.queue.pausedReasonsSnapshot(), ["soft-lock"]);
});

test("MEMBERSHIP_REQUIRED retry removes the item and notifies the paywall once", async () => {
  const h = harness({ retryStoredError: "MEMBERSHIP_REQUIRED" });
  const text = h.queue.enqueueText({ to: "x", text: "hi" });
  h.textSends[0].settle("failed", "row-1");
  await flush();

  const result = await h.queue.retry(text.id);

  assert.deepEqual(result, { ok: true, errorCode: null, waiting: false });
  assert.equal(h.queue.itemsFor("x").length, 0);
  assert.equal(h.membership.length, 1);
  assert.equal(h.membership[0].id, text.id);
  assert.equal(h.textSends.length, 1, "no resend after membership refusal");
});

test("a retry resolved after the item is removed is a no-op", async () => {
  const h = harness({ deferRetry: true });
  const text = h.queue.enqueueText({ to: "x", text: "hi" });
  h.textSends[0].settle("failed", "row-1");
  await flush();

  const pending = h.queue.retry(text.id);
  await flush();
  h.queue.clearFor("x");
  h.resolveRetry("failed");
  const result = await pending;

  assert.deepEqual(result, { ok: true, errorCode: null, waiting: false });
  assert.equal(h.queue.itemsFor("x").length, 0);
});

test("media upload ids survive a BLOCKED send and are reused on retry", async () => {
  const h = harness();
  const image = h.queue.enqueueImage(img("x"));
  await flush();
  const pending = h.sendFor(image.clientId);
  assert.equal(typeof pending.options.onUploaded, "function");
  pending.options.onUploaded?.({
    uploadId: "upload-77",
    mediaId: "media-77",
  });
  assert.equal(image.uploadId, "upload-77");
  assert.equal(image.mediaId, "media-77");
  pending.reject("BLOCKED");
  await flush();

  assert.equal(image.state, "failed");
  assert.equal(image.errorCode, "BLOCKED");
  assert.equal(image.uploadId, "upload-77");
  assert.equal(image.mediaId, "media-77");
  assert.deepEqual(h.queue.pausedReasonsSnapshot(), []);

  const result = await h.queue.retry(image.id);
  assert.deepEqual(result, { ok: true, errorCode: null, waiting: false });
  await flush();
  assert.equal(h.calls.send, 2);
  assert.equal(h.sends[1].options.ids.uploadId, "upload-77");
  assert.equal(h.sends[1].options.ids.messageId, image.clientId);
});

test("a typed BLOCKED media error still carries upload ids onto the item", async () => {
  const h = harness();
  const image = h.queue.enqueueImage(img("x"));
  await flush();
  h.sendFor(image.clientId).reject("BLOCKED", {
    uploadId: "upload-err",
    mediaId: "media-err",
  });
  await flush();
  assert.equal(image.state, "failed");
  assert.equal(image.errorCode, "BLOCKED");
  assert.equal(image.uploadId, "upload-err");
  assert.equal(image.mediaId, "media-err");
});

test("a blocked media failure yields to one persisted failed row by mediaId", async () => {
  const h = harness();
  const image = h.queue.enqueueImage(img("x"));
  await flush();
  const pending = h.sendFor(image.clientId);
  pending.options.onUploaded?.({ uploadId: "upload-1", mediaId: "media-1" });
  pending.reject("BLOCKED");
  await flush();
  h.queue.syncMessages("x", [
    {
      id: "row-media",
      address: "x",
      direction: "out",
      status: "failed",
      sentAt: image.createdAt,
      kind: "media",
      failureKind: "blocked",
      attachments: [
        {
          attachmentId: "attachment-1",
          kind: "image",
          mime: "image/jpeg",
          plaintextSize: 1,
          mediaId: "media-1",
        },
      ],
    },
  ]);
  assert.equal(h.queue.itemsFor("x").length, 0);
});

test("a blocked media item with a rowId replays message_retry without reupload", async () => {
  const h = harness();
  const image = h.queue.enqueueImage(img("x"));
  await flush();
  const pending = h.sendFor(image.clientId);
  pending.options.onUploaded?.({ uploadId: "upload-1", mediaId: "media-1" });
  pending.settle("failed", "row-media");
  await flush();
  assert.equal(image.rowId, "row-media");

  const result = await h.queue.retry(image.id);
  await flush();

  assert.deepEqual(result, { ok: true, errorCode: null, waiting: false });
  assert.deepEqual(h.retriedRows, ["row-media"]);
  assert.equal(h.calls.send, 1, "no second upload");
});

test("pause subscribers see every transition and can unsubscribe", () => {
  const h = harness();
  const seen: string[][] = [];
  const off = h.queue.subscribePaused((reasons) => seen.push([...reasons]));
  h.queue.pause("soft-lock");
  h.queue.pause("network");
  h.queue.resume("soft-lock");
  off();
  h.queue.pause("soft-lock");
  assert.deepEqual(seen, [["soft-lock"], ["soft-lock", "network"], ["network"]]);
});

test("a late VAULT_LOCKED pause keeps the soft-lock capture", async () => {
  const h = harness();
  h.queue.beginSoftLock();
  h.queue.noteLockIdentity("kl1same");
  // VAULT_LOCKED calls pause("soft-lock"); it must not erase the capture.
  h.queue.pause("soft-lock");
  const held = h.queue.enqueueText({ to: "x", text: "held" });
  h.queue.unlock("kl1same");
  await flush();
  assert.equal(h.textSends.length, 1);
  assert.equal(held.state, "sending");
});

test("replyTo rides text queue items, sendText and retries", async () => {
  const h = harness();
  const item = h.queue.enqueueText({
    to: "x",
    text: "hello",
    replyTo: "target-1",
  });
  assert.equal(item.replyTo, "target-1");
  await flush();
  assert.equal(h.textSends.length, 1);
  assert.equal(h.textSends[0].input.replyTo, "target-1");
  h.textSends[0].reject("BLOCKED");
  await flush();
  assert.equal(item.state, "failed");
  assert.equal(item.replyTo, "target-1");
  const result = await h.queue.retry(item.id);
  assert.deepEqual(result, { ok: true, errorCode: null, waiting: false });
  await flush();
  assert.equal(h.textSends.length, 2);
  assert.equal(h.textSends[1].input.replyTo, "target-1");
  h.textSends[1].settle("sent", "row-1");
  await flush();
  assert.equal(item.state, "sent");
  assert.equal(item.replyTo, "target-1");
});

test("submitTextToQueue forwards replyTo only when provided", async () => {
  const h = harness();
  assert.equal(
    submitTextToQueue(h.queue, "x", "hello", { replyTo: "target-1" }),
    true,
  );
  assert.equal(h.queue.itemsFor("x")[0].replyTo, "target-1");
  await flush();
  assert.equal(h.textSends[0].input.replyTo, "target-1");

  const plain = harness();
  assert.equal(submitTextToQueue(plain.queue, "x", "hello"), true);
  assert.equal("replyTo" in plain.queue.itemsFor("x")[0], false);
  await flush();
  assert.equal("replyTo" in plain.textSends[0].input, false);
});

test("replyTo rides media send options, survives failure and retries", async () => {
  const h = harness();
  const image = h.queue.enqueueImage({ ...img("x"), replyTo: "target-img" });
  assert.equal(image.replyTo, "target-img");
  await flush();
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0].options.replyTo, "target-img");
  h.sendFor(image.clientId).reject("BLOCKED");
  await flush();
  assert.equal(image.state, "failed");
  assert.equal(image.replyTo, "target-img");
  await h.queue.retry(image.id);
  await flush();
  assert.equal(h.sends.length, 2);
  assert.equal(h.sends[1].options.replyTo, "target-img");
  h.sends[1].settle("sent", "row-img");
  await flush();

  const voice = h.queue.enqueueVoice({
    to: "y",
    path: "clip.m4a",
    mime: "audio/mp4",
    durationMs: 1_000,
    sizeBytes: 10,
  });
  await flush();
  const voiceSend = h.sendFor(voice.clientId);
  assert.equal("replyTo" in voiceSend.options, false);

  const voiceReply = h.queue.enqueueVoice({
    to: "y",
    path: "clip-2.m4a",
    mime: "audio/mp4",
    durationMs: 1_000,
    sizeBytes: 10,
    replyTo: "target-voice",
  });
  assert.equal(voiceReply.replyTo, "target-voice");
  await flush();
  assert.equal(h.sendFor(voiceReply.clientId).options.replyTo, "target-voice");
});
