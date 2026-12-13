import test from "node:test";
import assert from "node:assert/strict";

import type {
  MediaUploadProgressPayload,
  Message,
  MessageSendResponse,
  MessageStatus,
} from "@keel/contracts";

import type { MediaAdapter, MediaSendOptions, SentMedia } from "../src/media.ts";
import { SendQueue, type OutboxItem } from "../src/sendQueue.ts";

interface PendingSend {
  options: MediaSendOptions;
  settle(status: MessageStatus, id: string, mediaId?: string): void;
  reject(code: string): void;
}

interface PendingText {
  input: { to: string; clientId: string; text: string };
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
    probeNetwork?: () => Promise<boolean>;
    draftActive?: () => boolean;
    retryStored?: boolean;
  } = {},
) {
  let tick = 0;
  let ids = 0;
  let retryStatus: MessageStatus = "sent";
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
          reject(code: string) {
            reject({ code });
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
      newId: () => `id-${++ids}`,
      probeNetwork: config.probeNetwork,
      draftActive: config.draftActive,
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
function img(to: string) {
  imageCount += 1;
  return {
    to,
    path: `pick-${imageCount}.png`,
    previewPath: `preview-${imageCount}.jpg`,
    mime: "image/png",
    width: 640,
    height: 480,
    sizeBytes: 100,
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
