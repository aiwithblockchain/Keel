import assert from "node:assert/strict";
import test from "node:test";

import type {
  MediaDownloadProgressPayload,
  MediaUploadProgressPayload,
} from "@keel/contracts";

import {
  MediaSession,
  VOICE_CANCEL_DISTANCE,
  VOICE_MAX_MS,
  downloadAndAck,
  downloadForView,
  formatVoiceDuration,
  isMediaBusyCode,
  isVoiceAtLimit,
  isVoiceCancelGesture,
  isVoiceTooShort,
  isMediaGone,
  mediaErrorCode,
  mediaFlowReduce,
  viewWithLocalCopy,
  voiceElapsedMs,
  type ConvertedImage,
  type LocalImageBubble,
  type LocalVoiceBubble,
  type MediaAdapter,
  type MediaFlow,
  type MediaSendOptions,
  type PickedImage,
  type Recording,
} from "../src/media.ts";

const PICKED: PickedImage = {
  path: "pick.jpg",
  previewPath: "preview.jpg",
  mime: "image/jpeg",
  width: 1280,
  height: 960,
};

const CONVERTED: ConvertedImage = {
  path: "send.jpg",
  mime: "image/jpeg",
  width: 1600,
  height: 1200,
  sizeBytes: 90_000,
};

interface FakeState {
  pickResult: PickedImage | null;
  pickError: string;
  convertError: boolean;
  startError: string;
  holdStart: boolean;
  stopError: boolean;
  stopDuration: number;
  sendError: string;
  sendStatus: "sending" | "sent" | "delivered" | "expired" | "failed";
  holdSend: boolean;
  downloadError: string;
}

function fakeMedia() {
  const calls = {
    pick: 0,
    convert: 0,
    start: 0,
    stop: 0,
    cancel: 0,
    cleanup: 0,
    send: 0,
    download: 0,
    ack: 0,
    cancelTask: 0,
  };
  const state: FakeState = {
    pickResult: PICKED,
    pickError: "",
    convertError: false,
    startError: "",
    holdStart: false,
    stopError: false,
    stopDuration: 4_200,
    sendError: "",
    sendStatus: "sent",
    holdSend: false,
    downloadError: "",
  };
  const sent: MediaSendOptions[] = [];
  const order: string[] = [];
  const acked: string[] = [];
  const cancelledTasks: string[] = [];
  const uploadHandlers = new Set<
    (payload: MediaUploadProgressPayload) => void
  >();
  const downloadHandlers = new Set<
    (payload: MediaDownloadProgressPayload) => void
  >();
  let releaseSend: (() => void) | null = null;
  let releaseStart: (() => void) | null = null;

  function emitUpload(payload: MediaUploadProgressPayload): void {
    for (const handler of uploadHandlers) {
      handler(payload);
    }
  }

  function emitDownload(payload: MediaDownloadProgressPayload): void {
    for (const handler of downloadHandlers) {
      handler(payload);
    }
  }

  function release(): void {
    releaseSend?.();
    releaseSend = null;
    releaseStart?.();
    releaseStart = null;
  }

  const adapter: MediaAdapter = {
    async pickImage() {
      calls.pick += 1;
      if (state.pickError) {
        throw { code: state.pickError };
      }
      return state.pickResult;
    },
    async imageToJpeg() {
      calls.convert += 1;
      if (state.convertError) {
        throw { code: "INTERNAL" };
      }
      return CONVERTED;
    },
    async recordStart() {
      calls.start += 1;
      if (state.startError) {
        throw { code: state.startError };
      }
      if (state.holdStart) {
        await new Promise<void>((resolve) => {
          releaseStart = resolve;
        });
      }
    },
    async recordStop(): Promise<Recording> {
      calls.stop += 1;
      if (state.stopError) {
        throw { code: "INVALID_INPUT" };
      }
      return {
        path: "voice.m4a",
        mime: "audio/mp4",
        durationMs: state.stopDuration,
        sizeBytes: 680,
      };
    },
    async recordCancel() {
      calls.cancel += 1;
    },
    async cleanupTemp() {
      calls.cleanup += 1;
      return 1;
    },
    displayUrl(path: string) {
      return `dev://${path}`;
    },
    async sendMedia(options) {
      calls.send += 1;
      sent.push(options);
      options.onTask?.(`task-${calls.send}`);
      if (state.sendError) {
        throw { code: state.sendError };
      }
      if (state.holdSend) {
        await new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
        if (state.sendError) {
          throw { code: state.sendError };
        }
      }
      return {
        uploadId: options.ids.uploadId ?? `upload-${calls.send}`,
        mediaId: `media-${calls.send}`,
        response: {
          id: options.clientId,
          status: state.sendStatus,
          sentAt: 1,
        },
      };
    },
    async download(mediaId, onProgress) {
      calls.download += 1;
      order.push("download");
      onProgress?.(0);
      if (state.downloadError) {
        throw { code: state.downloadError };
      }
      onProgress?.(1);
      return {
        mediaId,
        path: `received-${mediaId}.jpg`,
        mime: "image/jpeg",
        width: 640,
        height: 480,
      };
    },
    async ack(mediaId) {
      calls.ack += 1;
      order.push("ack");
      acked.push(mediaId);
    },
    async cancelTask(taskId) {
      calls.cancelTask += 1;
      cancelledTasks.push(taskId);
    },
    onUploadProgress(handler) {
      uploadHandlers.add(handler);
      return Promise.resolve(() => {
        uploadHandlers.delete(handler);
      });
    },
    onDownloadProgress(handler) {
      downloadHandlers.add(handler);
      return Promise.resolve(() => {
        downloadHandlers.delete(handler);
      });
    },
  };
  return {
    adapter,
    calls,
    state,
    sent,
    order,
    acked,
    cancelledTasks,
    emitUpload,
    emitDownload,
    release,
  };
}

test("the image flow reaches preview, sending and back to idle", () => {
  let flow: MediaFlow = { phase: "idle" };
  flow = mediaFlowReduce(flow, { type: "pick", source: "library" });
  assert.deepEqual(flow, { phase: "picking", source: "library" });
  flow = mediaFlowReduce(flow, { type: "picked", image: PICKED });
  assert.equal(flow.phase, "preview");
  flow = mediaFlowReduce(flow, { type: "send" });
  assert.equal(flow.phase, "sending");
  flow = mediaFlowReduce(flow, { type: "sent" });
  assert.deepEqual(flow, { phase: "idle" });
});

test("failures keep the image after sending but not after picking", () => {
  const picking = mediaFlowReduce(
    { phase: "picking", source: "camera" },
    { type: "failed", code: "NETWORK" },
  );
  assert.deepEqual(picking, {
    phase: "failed",
    source: "camera",
    image: null,
    code: "NETWORK",
  });
  const sending = mediaFlowReduce(
    { phase: "sending", source: "camera", image: PICKED },
    { type: "failed", code: "INTERNAL" },
  );
  assert.equal(sending.phase, "failed");
  assert.ok(sending.phase === "failed" && sending.image === PICKED);
});

test("retry resends a converted failure and repicks a lost image", () => {
  const withImage = mediaFlowReduce(
    { phase: "failed", source: "library", image: PICKED, code: "INTERNAL" },
    { type: "retry" },
  );
  assert.equal(withImage.phase, "sending");
  const withoutImage = mediaFlowReduce(
    { phase: "failed", source: "library", image: null, code: "NETWORK" },
    { type: "retry" },
  );
  assert.deepEqual(withoutImage, { phase: "picking", source: "library" });
});

test("voice timing helpers honour the 1 s and 60 s rules", () => {
  assert.equal(voiceElapsedMs(1_000, 3_200), 2_200);
  assert.equal(voiceElapsedMs(1_000, 1_000 + VOICE_MAX_MS + 5_000), VOICE_MAX_MS);
  assert.equal(voiceElapsedMs(1_000, 500), 0);
  assert.equal(isVoiceTooShort(999), true);
  assert.equal(isVoiceTooShort(1_000), false);
  assert.equal(isVoiceAtLimit(VOICE_MAX_MS - 1), false);
  assert.equal(isVoiceAtLimit(VOICE_MAX_MS), true);
  assert.equal(isVoiceCancelGesture(-(VOICE_CANCEL_DISTANCE + 1)), true);
  assert.equal(isVoiceCancelGesture(-10), false);
});

test("voice durations render minutes and seconds", () => {
  assert.equal(formatVoiceDuration(0), "0:00");
  assert.equal(formatVoiceDuration(7_400), "0:07");
  assert.equal(formatVoiceDuration(VOICE_MAX_MS), "1:00");
});

test("error codes fall back to INTERNAL and preserve BLOCKED", () => {
  assert.equal(mediaErrorCode({ code: "FORBIDDEN" }), "FORBIDDEN");
  assert.equal(mediaErrorCode({ code: "BLOCKED" }), "BLOCKED");
  assert.equal(mediaErrorCode({ code: "BLOCKED", message: "blocked" }), "BLOCKED");
  assert.equal(mediaErrorCode(new Error("boom")), "INTERNAL");
  assert.equal(mediaErrorCode(null), "INTERNAL");
});

test("only gone media codes are terminal", () => {
  assert.equal(isMediaGone("NOT_FOUND"), true);
  assert.equal(isMediaGone("MEDIA_EXPIRED"), true);
  assert.equal(isMediaGone("NETWORK"), false);
  assert.equal(isMediaGone("INTERNAL"), false);
});

test("a dismissed picker returns the flow to idle", async () => {
  const { adapter, calls, state } = fakeMedia();
  state.pickResult = null;
  const session = new MediaSession(adapter);
  await session.pick("library");
  assert.deepEqual(session.flow, { phase: "idle" });
  assert.equal(calls.cleanup, 0);
});

test("a picker failure lands in the failed state with its code", async () => {
  const { adapter, state } = fakeMedia();
  state.pickError = "NETWORK";
  const session = new MediaSession(adapter);
  await session.pick("camera");
  assert.deepEqual(session.flow, {
    phase: "failed",
    source: "camera",
    image: null,
    code: "NETWORK",
  });
});

test("cancelling a preview clears the temp files", async () => {
  const { adapter, calls } = fakeMedia();
  const session = new MediaSession(adapter);
  await session.pick("library");
  assert.equal(session.flow.phase, "preview");
  await session.cancel();
  assert.deepEqual(session.flow, { phase: "idle" });
  assert.equal(calls.cleanup, 1);
});

test("a forbidden library picker reports the error without asking for a photo permission", async () => {
  const { adapter, state } = fakeMedia();
  state.pickError = "FORBIDDEN";
  const denied: string[] = [];
  const errors: string[] = [];
  const session = new MediaSession(adapter, {
    onPermissionDenied: (kind) => denied.push(kind),
    onError: (code) => errors.push(code),
  });
  await session.pick("library");
  assert.deepEqual(denied, []);
  assert.deepEqual(errors, ["FORBIDDEN"]);
});

test("a forbidden camera asks for the camera permission", async () => {
  const { adapter, state } = fakeMedia();
  state.pickError = "FORBIDDEN";
  const denied: string[] = [];
  const session = new MediaSession(adapter, {
    onPermissionDenied: (kind) => denied.push(kind),
  });
  await session.pick("camera");
  assert.deepEqual(denied, ["camera"]);
});

test("device contention is a busy retry, never a permission or a defect", async () => {
  const { adapter, state } = fakeMedia();
  state.pickError = "CONFLICT";
  const denied: string[] = [];
  const busy: string[] = [];
  const errors: string[] = [];
  const session = new MediaSession(adapter, {
    onPermissionDenied: (kind) => denied.push(kind),
    onRecordingBusy: (code) => busy.push(code),
    onError: (code) => errors.push(code),
  });
  await session.pick("camera");
  assert.deepEqual(denied, []);
  assert.deepEqual(errors, ["CONFLICT"]);
  assert.ok(isMediaBusyCode("CONFLICT"));
  assert.equal(isMediaBusyCode("FORBIDDEN"), false);

  const recorder = fakeMedia();
  recorder.state.startError = "CONFLICT";
  const busyCodes: string[] = [];
  const busySession = new MediaSession(recorder.adapter, {
    onRecordingBusy: (code) => busyCodes.push(code),
  });
  assert.equal(await busySession.startRecording(), false);
  assert.deepEqual(busyCodes, ["CONFLICT"]);
});

test("upload stages report uploading without a fake 100%", async () => {
  const { adapter, sent, state, emitUpload, release } = fakeMedia();
  state.holdSend = true;
  const progress: (number | null)[] = [];
  const stages: (string | null)[] = [];
  const session = new MediaSession(adapter, {
    onSendProgress: (fraction) => progress.push(fraction),
    onSendStage: (stage) => stages.push(stage),
  });
  await session.pick("library");
  const sending = session.sendImage({ to: "alice" });
  for (let tick = 0; tick < 20 && sent.length === 0; tick += 1) {
    await Promise.resolve();
  }
  assert.equal(sent.length, 1);
  const uploadId = sent[0].ids.uploadId;
  assert.ok(uploadId, "the send minted an upload id");
  const event = (
    phase: "running" | "completed",
    stage?: "encrypting" | "uploading",
    uploadedBytes = 0,
    totalBytes: number | null = null,
  ) => ({
    taskId: "task-1",
    uploadId,
    phase,
    stage,
    uploadedBytes,
    totalBytes,
  });
  emitUpload(event("running", "encrypting", 30, 100));
  emitUpload(event("running", "uploading"));
  emitUpload(event("completed", undefined, 100, 100));
  release();
  await sending;
  // The send starts by clearing any stale stage, then follows the events.
  assert.deepEqual(stages, [null, "encrypting", "uploading", null]);
  // Encryption bytes and the network leg report no fraction; only completion
  // sets 1 (the "waiting for confirmation" stage), and the tail null clears
  // the bar when the send returns.
  assert.deepEqual(progress, [0, null, null, 1, null]);
});

test("MediaSession forwards the adapter onUploaded callback for image and voice", async () => {
  const { adapter } = fakeMedia();
  const events: string[] = [];
  const observed: MediaAdapter = {
    ...adapter,
    async sendMedia(options) {
      options.onUploaded?.({
        uploadId: options.ids.uploadId ?? "upload-1",
        mediaId: "media-uploaded",
      });
      events.push("returned");
      return {
        uploadId: options.ids.uploadId ?? "upload-1",
        mediaId: "media-uploaded",
        response: { id: options.clientId, status: "sent", sentAt: 1 },
      };
    },
  };
  const uploaded: Array<{ uploadId: string; mediaId: string }> = [];
  const session = new MediaSession(observed, {
    onUploaded: (info) => {
      uploaded.push(info);
      events.push(`uploaded:${info.uploadId}`);
    },
  });
  await session.pick("camera");
  await session.sendImage({ to: "alice" });
  await session.startRecording();
  await session.stopRecording({ to: "alice" });
  assert.equal(uploaded.length, 2);
  assert.equal(uploaded.every((info) => info.mediaId === "media-uploaded"), true);
  assert.deepEqual(events, [
    `uploaded:${uploaded[0].uploadId}`,
    "returned",
    `uploaded:${uploaded[1].uploadId}`,
    "returned",
  ]);
});

test("a confirmed send converts, uploads and emits a bubble", async () => {
  const { adapter, calls, sent } = fakeMedia();
  const bubbles: LocalImageBubble[] = [];
  const session = new MediaSession(
    adapter,
    { onImageSent: (bubble) => bubbles.push(bubble) },
    () => 42,
  );
  await session.pick("camera");
  await session.sendImage({ to: "alice" });
  assert.equal(calls.convert, 1);
  assert.equal(calls.send, 1);
  assert.equal(sent[0].clientId, sent[0].ids.messageId);
  assert.deepEqual(bubbles, [
    {
      messageId: sent[0].clientId,
      url: "dev://send.jpg",
      width: 1600,
      height: 1200,
      sentAt: 42,
    },
  ]);
  assert.deepEqual(session.flow, { phase: "idle" });
  // Drafts stay until the UI sees the persisted row; cleanUp is explicit.
  assert.equal(calls.cleanup, 0);
});

test("single image send passes the library filename through and keeps it on retry", async () => {
  const { adapter, state, sent } = fakeMedia();
  const filename = "旅行 日落 (1).HEIC";
  state.pickResult = { ...PICKED, filename };
  state.sendError = "NETWORK";
  const session = new MediaSession(adapter);
  await session.pick("library");
  await session.sendImage({ to: "alice" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].main.filename, filename);
  state.sendError = "";
  await session.retry();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].main.filename, filename);
  assert.deepEqual(session.flow, { phase: "idle" });
});

test("camera, unnamed and empty filename picks omit the filename field", async () => {
  const { adapter, state, sent } = fakeMedia();
  const session = new MediaSession(adapter);
  await session.pick("camera");
  await session.sendImage({ to: "alice" });
  assert.equal("filename" in sent[0].main, false);
  state.pickResult = { ...PICKED, filename: "" };
  await session.pick("library");
  await session.sendImage({ to: "alice" });
  assert.equal("filename" in sent[1].main, false);
  state.pickResult = { ...PICKED, filename: undefined };
  await session.pick("library");
  await session.sendImage({ to: "alice" });
  assert.equal("filename" in sent[2].main, false);
});

test("adopted preview images carry their filename into the queue draft", async () => {
  const { adapter } = fakeMedia();
  const session = new MediaSession(adapter);
  const image = { ...PICKED, filename: "多选一张.png" };
  await session.adoptImage(image);
  assert.deepEqual(session.takeImageDraft(), image);
});

test("voice sends never carry a filename", async () => {
  const { adapter, sent } = fakeMedia();
  const session = new MediaSession(adapter);
  await session.startRecording();
  await session.stopRecording({ to: "alice" });
  assert.equal(sent.length, 1);
  assert.equal("filename" in sent[0].main, false);
});

test("a failed conversion keeps the image for retry", async () => {
  const { adapter, calls, state } = fakeMedia();
  state.convertError = true;
  const session = new MediaSession(adapter);
  await session.pick("library");
  await session.sendImage({ to: "alice" });
  assert.equal(session.flow.phase, "failed");
  assert.ok(session.flow.phase === "failed" && session.flow.image === PICKED);
  state.convertError = false;
  await session.retry();
  assert.equal(calls.convert, 2);
  assert.deepEqual(session.flow, { phase: "idle" });
});

test("a refused microphone reports the permission and never records", async () => {
  const { adapter, calls, state } = fakeMedia();
  state.startError = "FORBIDDEN";
  const denied: string[] = [];
  const session = new MediaSession(adapter, {
    onPermissionDenied: (kind) => denied.push(kind),
  });
  assert.equal(await session.startRecording(), false);
  assert.deepEqual(denied, ["microphone"]);
  assert.equal(calls.stop, 0);
});

test("a clip under one second is discarded without a bubble", async () => {
  const { adapter, calls, state } = fakeMedia();
  state.stopDuration = 800;
  const bubbles: LocalVoiceBubble[] = [];
  const session = new MediaSession(adapter, {
    onVoiceSent: (bubble) => bubbles.push(bubble),
  });
  assert.equal(await session.startRecording(), true);
  await session.stopRecording();
  assert.deepEqual(bubbles, []);
  assert.equal(calls.cleanup, 1);
});

test("a held recording becomes a sent voice bubble", async () => {
  const { adapter, calls, sent } = fakeMedia();
  const bubbles: LocalVoiceBubble[] = [];
  const session = new MediaSession(
    adapter,
    { onVoiceSent: (bubble) => bubbles.push(bubble) },
    () => 99,
  );
  await session.startRecording();
  await session.stopRecording({ to: "alice" });
  assert.equal(calls.send, 1);
  assert.deepEqual(bubbles, [
    {
      messageId: sent[0].clientId,
      url: "dev://voice.m4a",
      durationMs: 4_200,
      sentAt: 99,
    },
  ]);
  assert.equal(calls.cleanup, 0);
});

test("the 60 s auto-stop clip still sends", async () => {
  const { adapter, state } = fakeMedia();
  state.stopDuration = VOICE_MAX_MS;
  const bubbles: LocalVoiceBubble[] = [];
  const session = new MediaSession(adapter, {
    onVoiceSent: (bubble) => bubbles.push(bubble),
  });
  await session.startRecording();
  await session.stopRecording({ to: "alice" });
  assert.equal(bubbles.length, 1);
  assert.equal(bubbles[0].durationMs, VOICE_MAX_MS);
});

test("a busy or already-stopped recorder reports the recording callback", async () => {
  const { adapter, state } = fakeMedia();
  const busy: string[] = [];
  const errors: string[] = [];
  const session = new MediaSession(adapter, {
    onRecordingBusy: (code) => busy.push(code),
    onError: (code) => errors.push(code),
  });
  state.startError = "BUSY";
  assert.equal(await session.startRecording(), false);
  state.startError = "INVALID_INPUT";
  assert.equal(await session.startRecording(), false);
  assert.deepEqual(busy, ["BUSY", "INVALID_INPUT"]);
  assert.deepEqual(errors, []);
});

test("a cancel during the microphone prompt stays silent and unrecorded", async () => {
  const { adapter, calls, state, release } = fakeMedia();
  state.holdStart = true;
  const busy: string[] = [];
  const errors: string[] = [];
  const session = new MediaSession(adapter, {
    onRecordingBusy: (code) => busy.push(code),
    onError: (code) => errors.push(code),
  });
  const starting = session.startRecording();
  // Let the start reach the shell (the permission prompt is up) before the
  // finger lifts.
  await Promise.resolve();
  assert.equal(calls.start, 1);
  await session.cancelRecording();
  release();
  assert.equal(await starting, false);
  // The shell still returned success; the recorder is cancelled, not kept.
  assert.equal(calls.cancel, 1);
  assert.equal(calls.stop, 0);
  assert.deepEqual(busy, []);
  assert.deepEqual(errors, []);
  // The next hold starts normally.
  state.holdStart = false;
  assert.equal(await session.startRecording(), true);
});

test("an unexpected recorder failure reuses the shared error copy", async () => {
  const { adapter, state } = fakeMedia();
  state.startError = "INTERNAL";
  const busy: string[] = [];
  const errors: string[] = [];
  const session = new MediaSession(adapter, {
    onRecordingBusy: (code) => busy.push(code),
    onError: (code) => errors.push(code),
  });
  assert.equal(await session.startRecording(), false);
  assert.deepEqual(busy, []);
  assert.deepEqual(errors, ["INTERNAL"]);
});

test("a stop failure reports through the shared error copy", async () => {
  const { adapter, state } = fakeMedia();
  state.stopError = true;
  const errors: string[] = [];
  const session = new MediaSession(adapter, {
    onError: (code) => errors.push(code),
  });
  await session.startRecording();
  await session.stopRecording();
  assert.deepEqual(errors, ["INVALID_INPUT"]);
});

test("a stop that throws cancels the recorder and clears files", async () => {
  const { adapter, calls, state } = fakeMedia();
  state.stopError = true;
  const session = new MediaSession(adapter);
  await session.startRecording();
  await session.stopRecording();
  assert.equal(calls.cancel, 1);
  assert.equal(calls.cleanup, 1);
});

test("cancelling a recording deletes the clip", async () => {
  const { adapter, calls } = fakeMedia();
  const session = new MediaSession(adapter);
  await session.startRecording();
  await session.cancelRecording();
  assert.equal(calls.cancel, 1);
  assert.equal(calls.cleanup, 1);
});

test("cancelling a recording during an image upload keeps the drafts", async () => {
  const { adapter, calls, state, release } = fakeMedia();
  state.holdSend = true;
  const session = new MediaSession(adapter);
  await session.pick("library");
  const sending = session.sendImage({ to: "alice" });
  for (let tick = 0; tick < 20 && calls.send === 0; tick += 1) {
    await Promise.resolve();
  }
  assert.equal(calls.send, 1);
  await session.cancelRecording();
  assert.equal(calls.cancel, 1);
  // The in-flight image still reads its converted draft; a whole-root cleanup
  // here would break the upload.
  assert.equal(calls.cleanup, 0);
  release();
  await sending;
  assert.equal(calls.cleanup, 0);
});

test("cancelling a recording during a voice upload keeps its file", async () => {
  const { adapter, calls, state, release } = fakeMedia();
  state.holdSend = true;
  const session = new MediaSession(adapter);
  await session.startRecording();
  const stopping = session.stopRecording({ to: "alice" });
  for (let tick = 0; tick < 20 && calls.send === 0; tick += 1) {
    await Promise.resolve();
  }
  assert.equal(calls.send, 1);
  await session.cancelRecording();
  assert.equal(calls.cleanup, 0);
  release();
  await stopping;
  assert.equal(calls.cleanup, 0);
});

test("a too-short recording during an image upload keeps the drafts", async () => {
  const { adapter, calls, state, release } = fakeMedia();
  state.holdSend = true;
  state.stopDuration = 300;
  const session = new MediaSession(adapter);
  await session.pick("library");
  const sending = session.sendImage({ to: "alice" });
  for (let tick = 0; tick < 20 && calls.send === 0; tick += 1) {
    await Promise.resolve();
  }
  assert.equal(calls.send, 1);
  await session.startRecording();
  await session.stopRecording({ to: "alice" });
  assert.equal(calls.stop, 1);
  assert.equal(calls.cleanup, 0);
  release();
  await sending;
  assert.equal(calls.cleanup, 0);
});

test("cancelling a recording while an image preview is open keeps the draft", async () => {
  const { adapter, calls } = fakeMedia();
  const session = new MediaSession(adapter);
  await session.pick("library");
  await session.startRecording();
  await session.cancelRecording();
  assert.equal(calls.cancel, 1);
  assert.equal(calls.cleanup, 0);
});

test("a too-short recording keeps an open image preview", async () => {
  const { adapter, calls, state } = fakeMedia();
  state.stopDuration = 300;
  const session = new MediaSession(adapter);
  await session.pick("library");
  await session.startRecording();
  await session.stopRecording({ to: "alice" });
  assert.equal(calls.cleanup, 0);
});

test("cancelling a recording keeps a failed voice clip awaiting retry", async () => {
  const { adapter, calls, state } = fakeMedia();
  state.sendError = "NETWORK";
  const session = new MediaSession(adapter);
  await session.startRecording();
  await session.stopRecording({ to: "alice" });
  assert.equal(calls.cleanup, 0);
  state.sendError = "";
  await session.startRecording();
  await session.cancelRecording();
  // The kept clip's file is what Retry re-uploads; a recording cancel must not
  // wipe it.
  assert.equal(calls.cleanup, 0);
});

test("a failed send clears the progress bar and the stage", async () => {
  const { adapter, sent, state, emitUpload, release } = fakeMedia();
  state.holdSend = true;
  const stages: (string | null)[] = [];
  const progress: (number | null)[] = [];
  const session = new MediaSession(adapter, {
    onSendStage: (stage) => stages.push(stage),
    onSendProgress: (fraction) => progress.push(fraction),
  });
  await session.pick("library");
  const sending = session.sendImage({ to: "alice" });
  for (let tick = 0; tick < 20 && sent.length === 0; tick += 1) {
    await Promise.resolve();
  }
  assert.equal(sent.length, 1);
  const uploadId = sent[0].ids.uploadId;
  assert.ok(uploadId, "the send minted an upload id");
  emitUpload({
    taskId: "task-1",
    uploadId,
    phase: "running",
    stage: "uploading",
    uploadedBytes: 0,
    totalBytes: null,
  });
  assert.equal(stages.at(-1), "uploading");
  state.sendError = "NETWORK";
  release();
  await sending;
  assert.equal(stages.at(-1), null);
  assert.equal(progress.at(-1), null);
  assert.equal(session.flow.phase, "failed");
});

test("leaving the chat disposes the recorder and temp files", async () => {
  const { adapter, calls } = fakeMedia();
  const session = new MediaSession(adapter);
  await session.startRecording();
  await session.dispose();
  assert.equal(calls.cancel, 1);
  assert.equal(calls.cleanup, 1);
});

test("retrying a failed upload reuses its ids", async () => {
  const { adapter, calls, state, sent } = fakeMedia();
  state.sendError = "NETWORK";
  const errors: string[] = [];
  const pickErrors: string[] = [];
  const session = new MediaSession(adapter, {
    onImageFailed: (code) => errors.push(code),
    onError: (code) => pickErrors.push(code),
  });
  await session.pick("library");
  await session.sendImage({ to: "alice" });
  assert.deepEqual(errors, ["NETWORK"]);
  assert.deepEqual(pickErrors, []);
  assert.equal(session.flow.phase, "failed");
  state.sendError = "";
  await session.retry();
  assert.equal(calls.send, 2);
  assert.equal(calls.convert, 1);
  assert.equal(sent[1].clientId, sent[0].clientId);
  assert.equal(sent[1].ids.messageId, sent[0].ids.messageId);
  assert.equal(sent[1].ids.attachmentId, sent[0].ids.attachmentId);
  assert.equal(sent[1].ids.uploadId, sent[0].ids.uploadId);
  assert.deepEqual(session.flow, { phase: "idle" });
});

test("a retried image whose stored row failed is not shown as sent", async () => {
  const { adapter, state, sent } = fakeMedia();
  state.sendStatus = "failed";
  const bubbles: LocalImageBubble[] = [];
  const failures: string[] = [];
  const session = new MediaSession(adapter, {
    onImageSent: (bubble) => bubbles.push(bubble),
    onImageFailed: (code) => failures.push(code),
  });
  await session.pick("library");
  await session.sendImage({ to: "alice" });
  assert.deepEqual(bubbles, []);
  assert.deepEqual(failures, ["SEND_FAILED"]);
  assert.equal(session.flow.phase, "failed");
  state.sendStatus = "sent";
  await session.retry();
  assert.equal(bubbles.length, 1);
  assert.equal(sent[1].clientId, sent[0].clientId);
  assert.equal(sent[1].ids.uploadId, sent[0].ids.uploadId);
  assert.deepEqual(session.flow, { phase: "idle" });
});

test("a delivered image send still emits the bubble", async () => {
  const { adapter, state } = fakeMedia();
  state.sendStatus = "delivered";
  const bubbles: LocalImageBubble[] = [];
  const session = new MediaSession(adapter, {
    onImageSent: (bubble) => bubbles.push(bubble),
  });
  await session.pick("library");
  await session.sendImage({ to: "alice" });
  assert.equal(bubbles.length, 1);
  assert.deepEqual(session.flow, { phase: "idle" });
});

test("a sending status is the in-flight duplicate, not a failure", async () => {
  const { adapter, state } = fakeMedia();
  state.sendStatus = "sending";
  const bubbles: LocalImageBubble[] = [];
  const failures: string[] = [];
  const session = new MediaSession(adapter, {
    onImageSent: (bubble) => bubbles.push(bubble),
    onImageFailed: (code) => failures.push(code),
  });
  await session.pick("library");
  await session.sendImage({ to: "alice" });
  assert.deepEqual(failures, []);
  assert.equal(bubbles.length, 1);
});

test("a retried voice whose stored row failed keeps the clip for retry", async () => {
  const { adapter, state, sent } = fakeMedia();
  state.sendStatus = "failed";
  const bubbles: LocalVoiceBubble[] = [];
  const failures: string[] = [];
  const session = new MediaSession(adapter, {
    onVoiceSent: (bubble) => bubbles.push(bubble),
    onVoiceFailed: (code) => failures.push(code),
  });
  await session.startRecording();
  await session.stopRecording({ to: "alice" });
  assert.deepEqual(bubbles, []);
  assert.deepEqual(failures, ["SEND_FAILED"]);
  state.sendStatus = "sent";
  await session.retryVoice();
  assert.equal(bubbles.length, 1);
  assert.equal(sent[1].clientId, sent[0].clientId);
  assert.equal(sent[1].ids.uploadId, sent[0].ids.uploadId);
});

test("an expired voice send is a failure, not a sent clip", async () => {
  const { adapter, state } = fakeMedia();
  state.sendStatus = "expired";
  const bubbles: LocalVoiceBubble[] = [];
  const failures: string[] = [];
  const session = new MediaSession(adapter, {
    onVoiceSent: (bubble) => bubbles.push(bubble),
    onVoiceFailed: (code) => failures.push(code),
  });
  await session.startRecording();
  await session.stopRecording({ to: "alice" });
  assert.deepEqual(bubbles, []);
  assert.deepEqual(failures, ["SEND_FAILED"]);
});

test("a membership refusal drops the image draft and frees the composer", async () => {
  const { adapter, state, calls } = fakeMedia();
  state.sendError = "MEMBERSHIP_REQUIRED";
  let members = 0;
  const errors: string[] = [];
  const session = new MediaSession(adapter, {
    onMembershipRequired: () => {
      members += 1;
    },
    onError: (code) => errors.push(code),
  });
  await session.pick("library");
  await session.sendImage({ to: "alice" });
  assert.equal(members, 1);
  assert.deepEqual(errors, []);
  assert.equal(session.flow.phase, "idle");
  assert.equal(calls.cleanup, 1);
  // Nothing is kept for a retry; a second send has no draft.
  state.sendError = "";
  await session.sendImage({ to: "alice" });
  assert.equal(calls.send, 1);
});

test("a failed voice upload keeps the clip for a retry with the same id", async () => {
  const { adapter, calls, state, sent } = fakeMedia();
  state.sendError = "NETWORK";
  const failures: string[] = [];
  const session = new MediaSession(adapter, {
    onVoiceFailed: (code) => failures.push(code),
  });
  await session.startRecording();
  await session.stopRecording({ to: "alice" });
  assert.deepEqual(failures, ["NETWORK"]);
  state.sendError = "";
  await session.retryVoice();
  assert.equal(calls.send, 2);
  assert.equal(sent[1].ids.uploadId, sent[0].ids.uploadId);
  assert.equal(sent[1].clientId, sent[0].clientId);
});

test("upload progress reaches the send bar only for the current upload", async () => {
  const { adapter, calls, state, sent, emitUpload, release } = fakeMedia();
  state.holdSend = true;
  const progress: (number | null)[] = [];
  const session = new MediaSession(adapter, {
    onSendProgress: (fraction) => progress.push(fraction),
  });
  await session.pick("library");
  const pending = session.sendImage({ to: "alice" });
  // Let imageToJpeg and the progress subscription settle.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const uploadId = sent[0].ids.uploadId ?? "";
  emitUpload({
    taskId: "task-1",
    uploadId,
    phase: "running",
    uploadedBytes: 50,
    totalBytes: 100,
  });
  emitUpload({
    taskId: "task-other",
    uploadId: "someone-else",
    phase: "running",
    uploadedBytes: 90,
    totalBytes: 100,
  });
  assert.equal(calls.send, 1);
  release();
  await pending;
  // Byte counts never reach the bar; only the final clear does.
  assert.deepEqual(progress, [0, null, null]);
  assert.deepEqual(session.flow, { phase: "idle" });
});

test("cancelling an in-flight send cancels its shell task", async () => {
  const { adapter, state, cancelledTasks, release } = fakeMedia();
  state.holdSend = true;
  const session = new MediaSession(adapter);
  await session.pick("library");
  const pending = session.sendImage({ to: "alice" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(cancelledTasks, []);
  state.sendError = "CANCELLED";
  await session.cancel();
  assert.deepEqual(cancelledTasks, ["task-1"]);
  release();
  await pending;
  assert.deepEqual(session.flow, { phase: "idle" });
});

test("drafts clear only after the sent row is confirmed", async () => {
  const { adapter, calls } = fakeMedia();
  const session = new MediaSession(adapter);
  await session.pick("library");
  await session.sendImage({ to: "alice" });
  assert.equal(calls.cleanup, 0);
  assert.equal(await session.clearDrafts(), true);
  assert.equal(calls.cleanup, 1);
  await session.dispose();
  assert.equal(calls.cleanup, 1);
});

test("a confirmed send does not clear a clip waiting for retry", async () => {
  const { adapter, calls, state } = fakeMedia();
  const session = new MediaSession(adapter);
  state.sendError = "NETWORK";
  await session.startRecording();
  await session.stopRecording({ to: "alice" });
  assert.equal(calls.cleanup, 0);
  assert.equal(await session.clearDrafts(), false);
  assert.equal(calls.cleanup, 0);
  await session.dispose();
  assert.equal(calls.cleanup, 1);
});

test("a membership refusal during a voice send drops the clip", async () => {
  const { adapter, calls, state } = fakeMedia();
  state.sendError = "MEMBERSHIP_REQUIRED";
  let members = 0;
  const failures: string[] = [];
  const session = new MediaSession(adapter, {
    onMembershipRequired: () => {
      members += 1;
    },
    onVoiceFailed: (code) => failures.push(code),
  });
  await session.startRecording();
  await session.stopRecording({ to: "alice" });
  assert.equal(members, 1);
  assert.deepEqual(failures, []);
  assert.equal(calls.cleanup, 1);
  // The clip is gone; a retry has nothing to resend.
  state.sendError = "";
  await session.retryVoice();
  assert.equal(calls.send, 1);
});

test("disposing mid-upload cancels the shell task", async () => {
  const { adapter, state, cancelledTasks, release } = fakeMedia();
  state.holdSend = true;
  const session = new MediaSession(adapter);
  await session.pick("library");
  const pending = session.sendImage({ to: "alice" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  state.sendError = "CANCELLED";
  await session.dispose();
  assert.deepEqual(cancelledTasks, ["task-1"]);
  release();
  await pending;
});

test("dispose preserving drafts still cancels the task and stops the recorder without clearing drafts", async () => {
  {
    const { adapter, calls, state, cancelledTasks, release } = fakeMedia();
    state.holdSend = true;
    const session = new MediaSession(adapter);
    await session.pick("library");
    const pending = session.sendImage({ to: "alice" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await session.dispose({ preserveDrafts: true });
    assert.deepEqual(cancelledTasks, ["task-1"]);
    assert.equal(calls.cleanup, 0);
    assert.equal(await session.clearDrafts(), false);
    assert.equal(calls.cleanup, 0);
    state.sendError = "CANCELLED";
    release();
    await pending;
  }
  {
    const { adapter, calls } = fakeMedia();
    const session = new MediaSession(adapter);
    await session.startRecording();
    await session.dispose({ preserveDrafts: true });
    assert.equal(calls.cancel, 1);
    assert.equal(calls.cleanup, 0);
  }
});

test("a download is acknowledged once after the bytes land", async () => {
  const { adapter, calls, order, acked } = fakeMedia();
  const media = await downloadAndAck(adapter, "media-1");
  assert.deepEqual(media, {
    mediaId: "media-1",
    path: "received-media-1.jpg",
    mime: "image/jpeg",
    width: 640,
    height: 480,
  });
  assert.deepEqual(order, ["download", "ack"]);
  assert.deepEqual(acked, ["media-1"]);
  assert.equal(calls.download, 1);
  assert.equal(calls.ack, 1);
});

test("a failed download is never acknowledged", async () => {
  const { adapter, state, acked, order } = fakeMedia();
  state.downloadError = "NETWORK";
  await assert.rejects(() => downloadAndAck(adapter, "media-2"));
  assert.deepEqual(order, ["download"]);
  assert.deepEqual(acked, []);
});

test("re-viewing re-downloads and acks again (kernel keeps the ciphertext)", async () => {
  const { adapter, calls, acked } = fakeMedia();
  await downloadAndAck(adapter, "media-3");
  await downloadAndAck(adapter, "media-3");
  assert.equal(calls.download, 2);
  assert.equal(calls.ack, 2);
  assert.deepEqual(acked, ["media-3", "media-3"]);
});

test("the sender's view-only download never acks", async () => {
  const { adapter, calls, order, acked } = fakeMedia();
  const progress: Array<number | null> = [];
  const media = await downloadForView(adapter, "media-4", (fraction) =>
    progress.push(fraction),
  );
  assert.equal(media.mediaId, "media-4");
  assert.equal(calls.download, 1);
  assert.equal(calls.ack, 0);
  assert.deepEqual(order, ["download"]);
  assert.deepEqual(acked, []);
  assert.deepEqual(progress, [0, 1]);
});

test("a sender's local copy fills the first frame instead of a skeleton", () => {
  const local = {
    path: "secure/media-tmp/shell/drafts/sent.jpg",
    url: "asset://local/sent.jpg",
    mime: "image/jpeg",
    width: 1280,
    height: 960,
  };
  // No download state yet: the local file is shown at once.
  assert.deepEqual(viewWithLocalCopy(undefined, local), {
    phase: "ready",
    path: local.path,
    url: local.url,
    mime: local.mime,
    durationMs: undefined,
    width: 1280,
    height: 960,
  });
  // A download in flight must not replace the local frame with a skeleton.
  assert.deepEqual(viewWithLocalCopy({ phase: "downloading", progress: 0.4 }, local), {
    phase: "ready",
    path: local.path,
    url: local.url,
    mime: local.mime,
    durationMs: undefined,
    width: 1280,
    height: 960,
  });
});

test("a ready server copy wins over the local seed", () => {
  const server = {
    phase: "ready" as const,
    path: "secure/media-tmp/shell/received/sent.jpg",
    url: "asset://received/sent.jpg",
    mime: "image/jpeg",
  };
  assert.deepEqual(
    viewWithLocalCopy(server, {
      path: "secure/media-tmp/shell/drafts/sent.jpg",
      url: "asset://local/sent.jpg",
      mime: "image/jpeg",
    }),
    server,
  );
});

test("the receiver has no seed and keeps its download state", () => {
  const failed = { phase: "failed" as const, code: "NETWORK" };
  assert.deepEqual(viewWithLocalCopy(failed, undefined), failed);
  assert.equal(viewWithLocalCopy(undefined, undefined), undefined);
});

test("takeImageDraft hands off the preview without cleaning its files", async () => {
  const { adapter, calls } = fakeMedia();
  const session = new MediaSession(adapter);
  await session.pick("library");
  assert.equal(session.flow.phase, "preview");
  assert.deepEqual(session.takeImageDraft(), PICKED);
  assert.deepEqual(session.flow, { phase: "idle" });
  assert.equal(calls.cleanup, 0);
  assert.equal(session.takeImageDraft(), null, "the draft is taken once");
});

test("takeImageDraft returns null without a preview", async () => {
  const { adapter } = fakeMedia();
  const session = new MediaSession(adapter);
  assert.equal(session.takeImageDraft(), null);
});

test("stopRecordingForQueue returns the full clip without sending", async () => {
  const { adapter, calls } = fakeMedia();
  const session = new MediaSession(adapter);
  assert.equal(await session.startRecording(), true);
  const clip = await session.stopRecordingForQueue();
  assert.deepEqual(clip, {
    path: "voice.m4a",
    mime: "audio/mp4",
    durationMs: 4_200,
    sizeBytes: 680,
  });
  assert.equal(calls.send, 0);
  assert.equal(calls.cleanup, 0);
});
