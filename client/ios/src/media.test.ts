import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { MediaUploadRequest, MessageSendRequest } from "@keel/contracts";
import type { MediaSendOptions } from "@keel/ui";

import {
  buildMediaUploadRequest,
  buildMessageAttachment,
  createIosMedia,
  imageToJpeg,
  libraryAlbums,
  libraryImport,
  libraryPhotos,
  libraryPreview,
  parsePickedImageTuple,
  sendMediaMessage,
} from "./media.ts";

function baseOptions(filename?: string): MediaSendOptions {
  return {
    to: "keel1recipient",
    clientId: "client-1",
    ids: {
      messageId: "msg-1",
      attachmentId: "att-1",
      uploadId: "upload-1",
    },
    main: {
      path: "/tmp/import-1.jpg",
      sizeBytes: 1234,
      mime: "image/jpeg",
      kind: "image",
      width: 1600,
      height: 1200,
      ...(filename !== undefined ? { filename } : {}),
    },
    text: "",
  };
}

test("parsePickedImageTuple keeps a library display filename", () => {
  assert.deepEqual(
    parsePickedImageTuple([
      "/tmp/a.jpg",
      "/tmp/ap.jpg",
      "image/jpeg",
      1600,
      1200,
      "holiday.jpg",
    ]),
    {
      path: "/tmp/a.jpg",
      previewPath: "/tmp/ap.jpg",
      mime: "image/jpeg",
      width: 1600,
      height: 1200,
      filename: "holiday.jpg",
    },
  );
});

test("parsePickedImageTuple omits null, empty, whitespace and legacy names", () => {
  for (const filename of [null, "", "   ", "\t\n"] as const) {
    const picked = parsePickedImageTuple([
      "/tmp/a.jpg",
      "/tmp/ap.jpg",
      "image/jpeg",
      100,
      200,
      filename,
    ]);
    assert.equal("filename" in picked, false, `filename=${JSON.stringify(filename)}`);
  }
  // Legacy 5-element shell tuples stay compatible.
  const legacy = parsePickedImageTuple([
    "/tmp/c.jpg",
    "/tmp/cp.jpg",
    "image/jpeg",
    100,
    200,
  ]);
  assert.equal("filename" in legacy, false);
  assert.equal(legacy.path, "/tmp/c.jpg");
});

test("parsePickedImageTuple trims a valid name and camera is null", () => {
  const named = parsePickedImageTuple([
    "/tmp/a.jpg",
    "/tmp/ap.jpg",
    "image/jpeg",
    1,
    2,
    "  photo.png  ",
  ]);
  assert.equal(named.filename, "photo.png");
  const camera = parsePickedImageTuple([
    "/tmp/capture.jpg",
    "/tmp/capturep.jpg",
    "image/jpeg",
    1,
    2,
    null,
  ]);
  assert.equal("filename" in camera, false);
});

test("multi-select maps each pick to its own filename", () => {
  const raw: [
    string,
    string,
    string,
    number,
    number,
    (string | null)?,
  ][] = [
    ["/tmp/1.jpg", "/tmp/1p.jpg", "image/jpeg", 10, 10, "first.jpg"],
    ["/tmp/2.png", "/tmp/2p.jpg", "image/jpeg", 20, 20, "second.png"],
    ["/tmp/3.jpg", "/tmp/3p.jpg", "image/jpeg", 30, 30, null],
  ];
  const picks = raw.map(parsePickedImageTuple);
  assert.equal(picks[0].filename, "first.jpg");
  assert.equal(picks[1].filename, "second.png");
  assert.equal("filename" in picks[2], false);
  assert.deepEqual(
    picks.map((pick) => pick.path),
    ["/tmp/1.jpg", "/tmp/2.png", "/tmp/3.jpg"],
  );
});

test("buildMessageAttachment attaches filename only when non-empty", () => {
  const named = buildMessageAttachment(
    baseOptions("holiday.jpg"),
    "media-1",
  );
  assert.equal(named.filename, "holiday.jpg");
  assert.equal(named.mediaId, "media-1");

  for (const filename of [undefined, "", "   "]) {
    const attachment = buildMessageAttachment(baseOptions(filename), "media-1");
    assert.equal("filename" in attachment, false, `filename=${String(filename)}`);
  }

  // Voice recordings never carry a display filename.
  const voice: MediaSendOptions = {
    ...baseOptions(),
    main: {
      path: "/tmp/voice.m4a",
      sizeBytes: 500,
      mime: "audio/mp4",
      kind: "voice",
      durationMs: 4200,
    },
  };
  const voiceAttachment = buildMessageAttachment(voice, "media-2");
  assert.equal("filename" in voiceAttachment, false);
  assert.equal(voiceAttachment.kind, "voice");
});

test("upload request never carries the display filename", () => {
  const request = buildMediaUploadRequest(
    baseOptions("private-name.jpg"),
    "upload-1",
    "task-1",
  );
  const serialized = JSON.stringify(request);
  assert.equal(serialized.includes("private-name"), false);
  assert.equal(serialized.includes("filename"), false);
  assert.equal("filename" in request.extraMeta!, false);
});

test("sendMediaMessage wires the attachment through the helper", () => {
  const source = readFileSync(
    fileURLToPath(new URL("./media.ts", import.meta.url)),
    "utf8",
  );
  assert.match(source, /buildMessageAttachment\(options, main\.mediaId\)/);
  assert.match(source, /uploadMedia\(buildMediaUploadRequest\(/);
  assert.match(
    source,
    /options\.onUploaded\?\.\(\{ uploadId, mediaId: main\.mediaId \}\);/,
  );
  assert.ok(
    source.indexOf("options.onUploaded?.({ uploadId, mediaId: main.mediaId })") <
      source.indexOf('invoke<MessageSendResponse>("message_send"'),
    "onUploaded must run before message_send",
  );
  assert.doesNotMatch(source, /extraMeta:\s*\{[^}]*filename/s);
  assert.match(
    source,
    /\.\.\.\(options\.replyTo \? \{ replyTo: options\.replyTo \} : \{\}\)/,
  );
});

type Invocation = { command: string; args?: Record<string, unknown> };
type InvokeHandler = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown> | unknown;

function installInvokeMock(handler: InvokeHandler): {
  calls: Invocation[];
  restore: () => void;
} {
  const calls: Invocation[] = [];
  const globals = globalThis as unknown as { window?: unknown };
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args?: Record<string, unknown>) => {
          calls.push({ command, args });
          return handler(command, args);
        },
        transformCallback: () => 1,
        unregisterCallback: () => undefined,
        convertFileSrc: (path: string) => path,
      },
    },
  });
  return {
    calls,
    restore() {
      if (previousDescriptor) {
        Object.defineProperty(globalThis, "window", previousDescriptor);
      } else {
        delete globals.window;
      }
    },
  };
}

function uploadResponse(request: MediaUploadRequest, mediaId: string) {
  return {
    taskId: request.taskId,
    uploadId: request.uploadId,
    mediaId,
    attachmentId: request.attachmentId,
    variant: request.variant,
    acceptedAt: 1,
    expiresAt: 2,
    ciphertextSize: 3,
    ciphertextSha256: "synthetic-hash",
  };
}

test("sendMediaMessage calls onUploaded before message_send and propagates BLOCKED", async () => {
  const blocked = { code: "BLOCKED" };
  const events: string[] = [];
  const uploaded: Array<{ uploadId: string; mediaId: string }> = [];
  const mock = installInvokeMock(async (command, args) => {
    if (command === "media_upload") {
      return uploadResponse(
        args?.request as MediaUploadRequest,
        "media-1",
      );
    }
    if (command === "message_send") {
      events.push("message_send");
      throw blocked;
    }
    return null;
  });
  try {
    const options = baseOptions();
    options.onTask = (taskId) => events.push(`task:${taskId}`);
    options.onUploaded = (info) => {
      events.push("uploaded");
      uploaded.push(info);
    };

    await assert.rejects(sendMediaMessage(options), (error: unknown) => {
      assert.deepEqual(error, blocked);
      return true;
    });

    assert.equal(events[0]?.startsWith("task:"), true);
    assert.deepEqual(events.slice(1), ["uploaded", "message_send"]);
    assert.deepEqual(uploaded, [{ uploadId: "upload-1", mediaId: "media-1" }]);
    assert.deepEqual(
      mock.calls.map((call) => call.command),
      ["media_upload", "message_send"],
    );
    const sendRequest = mock.calls[1]?.args?.request as Extract<
      MessageSendRequest,
      { kind: "media" }
    >;
    assert.equal(sendRequest.attachments[0]?.mediaId, "media-1");
    assert.equal(sendRequest.attachments[0]?.attachmentId, "att-1");
  } finally {
    mock.restore();
  }
});

test("sendMediaMessage keeps uploadId on retry and returns the uploaded mediaId", async () => {
  const mock = installInvokeMock(async (command, args) => {
    if (command === "media_upload") {
      return uploadResponse(args?.request as MediaUploadRequest, "media-2");
    }
    if (command === "message_send") {
      return { id: "msg-1", status: "sent", sentAt: 123 };
    }
    return null;
  });
  try {
    const options = baseOptions();
    const uploaded: Array<{ uploadId: string; mediaId: string }> = [];
    options.onUploaded = (info) => uploaded.push(info);
    const sent = await sendMediaMessage(options);
    assert.deepEqual(sent, {
      uploadId: "upload-1",
      mediaId: "media-2",
      response: { id: "msg-1", status: "sent", sentAt: 123 },
    });
    assert.deepEqual(uploaded, [{ uploadId: "upload-1", mediaId: "media-2" }]);
    const uploadRequest = mock.calls[0]?.args?.request as MediaUploadRequest;
    assert.equal(uploadRequest.uploadId, "upload-1");
    assert.equal(mock.calls.filter((call) => call.command === "media_upload").length, 1);
  } finally {
    mock.restore();
  }
});

test("sendMediaMessage does not call onUploaded when upload fails", async () => {
  const uploadError = { code: "NETWORK" };
  const mock = installInvokeMock(async (command) => {
    if (command === "media_upload") {
      throw uploadError;
    }
    return null;
  });
  try {
    const options = baseOptions();
    let uploaded = 0;
    options.onUploaded = () => {
      uploaded += 1;
    };
    await assert.rejects(sendMediaMessage(options), (error: unknown) => {
      assert.deepEqual(error, uploadError);
      return true;
    });
    assert.equal(uploaded, 0);
    assert.deepEqual(
      mock.calls.map((call) => call.command),
      ["media_upload"],
    );
  } finally {
    mock.restore();
  }
});

test("sendMediaMessage forwards replyTo only when set", async () => {
  const mock = installInvokeMock(async (command, args) => {
    if (command === "media_upload") {
      return uploadResponse(args?.request as MediaUploadRequest, "media-reply");
    }
    if (command === "message_send") {
      return { id: "msg-1", status: "sent", sentAt: 123 };
    }
    return null;
  });
  try {
    const withReply: MediaSendOptions = {
      ...baseOptions(),
      replyTo: "reply-target-1",
    };
    await sendMediaMessage(withReply);
    const sentWithReply = mock.calls.find(
      (call) => call.command === "message_send",
    )?.args?.request as Extract<MessageSendRequest, { kind: "media" }>;
    assert.equal(sentWithReply.replyTo, "reply-target-1");
    assert.equal("replyTo" in sentWithReply, true);

    mock.calls.length = 0;
    await sendMediaMessage(baseOptions());
    const sentPlain = mock.calls.find(
      (call) => call.command === "message_send",
    )?.args?.request as Extract<MessageSendRequest, { kind: "media" }>;
    assert.equal("replyTo" in sentPlain, false);
    assert.equal(JSON.stringify(sentPlain).includes("replyTo"), false);
  } finally {
    mock.restore();
  }
});

test("sendMediaMessage retry reuses uploadId and preserves replyTo", async () => {
  let sendAttempts = 0;
  const mock = installInvokeMock(async (command, args) => {
    if (command === "media_upload") {
      return uploadResponse(args?.request as MediaUploadRequest, "media-retry");
    }
    if (command === "message_send") {
      sendAttempts += 1;
      if (sendAttempts === 1) {
        throw { code: "BLOCKED" };
      }
      return { id: "msg-retry", status: "sent", sentAt: 456 };
    }
    return null;
  });
  try {
    const options: MediaSendOptions = {
      ...baseOptions(),
      ids: { messageId: "msg-retry", attachmentId: "att-retry" },
      replyTo: "reply-target-retry",
    };
    await assert.rejects(sendMediaMessage(options), (error: unknown) => {
      assert.deepEqual(error, { code: "BLOCKED" });
      return true;
    });
    const firstUpload = mock.calls.find(
      (call) => call.command === "media_upload",
    )?.args?.request as MediaUploadRequest;
    assert.equal(typeof firstUpload.uploadId, "string");
    assert.ok(firstUpload.uploadId.length > 0);

    const retried = await sendMediaMessage({
      ...options,
      ids: { ...options.ids, uploadId: firstUpload.uploadId },
    });
    assert.equal(retried.uploadId, firstUpload.uploadId);
    assert.equal(retried.response.status, "sent");

    const uploads = mock.calls.filter(
      (call) => call.command === "media_upload",
    );
    assert.equal(uploads.length, 2);
    assert.equal(
      (uploads[1]?.args?.request as MediaUploadRequest).uploadId,
      firstUpload.uploadId,
    );
    const sends = mock.calls.filter((call) => call.command === "message_send");
    assert.equal(sends.length, 2);
    for (const call of sends) {
      const request = call.args?.request as Extract<
        MessageSendRequest,
        { kind: "media" }
      >;
      assert.equal(request.replyTo, "reply-target-retry");
      assert.equal(request.attachments[0]?.attachmentId, "att-retry");
    }
  } finally {
    mock.restore();
  }
});

test("library commands decode shell tuples and pass original through", async () => {
  const mock = installInvokeMock(async (command, args) => {
    switch (command) {
      case "media_library_albums":
        return [
          ["-1", "Camera", 9],
          ["42", "Screenshots", 5],
        ];
      case "media_library_list":
        assert.deepEqual(args, { albumId: "", offset: 60, limit: 60 });
        return [
          [["7", "/tmp/thumb-7.jpg", 4032, 3024, 1700000000]],
          61,
          false,
        ];
      case "media_library_preview":
        assert.deepEqual(args, { id: "7" });
        return "/tmp/preview-7.jpg";
      case "media_library_import":
        assert.deepEqual(args, { ids: ["7", "8"] });
        return [
          [["/tmp/import-1.jpg", "/tmp/preview-1.jpg", "image/jpeg", 10, 20, "a.jpg"]],
          1,
        ];
      case "media_image_to_jpeg":
        return ["/tmp/send-1.jpg", "image/jpeg", 1200, 900, 5000];
      default:
        throw new Error(`unexpected command ${command}`);
    }
  });
  try {
    assert.deepEqual(await libraryAlbums(), [
      { id: "-1", name: "Camera", count: 9 },
      { id: "42", name: "Screenshots", count: 5 },
    ]);
    assert.deepEqual(await libraryPhotos("", 60, 60), {
      items: [
        {
          id: "7",
          thumbPath: "/tmp/thumb-7.jpg",
          width: 4032,
          height: 3024,
          takenAt: 1700000000,
        },
      ],
      total: 61,
      hasMore: false,
    });
    assert.equal(await libraryPreview("7"), "/tmp/preview-7.jpg");
    const imported = await libraryImport(["7", "8"]);
    assert.equal(imported.failed, 1);
    assert.equal(imported.picks[0].filename, "a.jpg");
    await imageToJpeg("/tmp/import-1.jpg", { original: true });
    await imageToJpeg("/tmp/import-1.jpg");
    const jpegCalls = mock.calls.filter(
      (call) => call.command === "media_image_to_jpeg",
    );
    assert.deepEqual(jpegCalls[0].args, {
      path: "/tmp/import-1.jpg",
      original: true,
    });
    assert.deepEqual(jpegCalls[1].args, {
      path: "/tmp/import-1.jpg",
      original: false,
    });
  } finally {
    mock.restore();
  }
});

test("createIosMedia writeImageToClipboard invokes the shell and accepts only true", async () => {
  let reply: unknown = true;
  let reject = false;
  const mock = installInvokeMock(async (command) => {
    if (command !== "clipboard_write_image") {
      throw new Error(`unexpected command ${command}`);
    }
    if (reject) {
      throw { code: "INVALID_INPUT" };
    }
    return reply;
  });
  try {
    const media = createIosMedia();
    const jpegPath = "/data/secure/media-tmp/shell/received/a.jpg";
    const pngPath = "/data/secure/media-tmp/shell/drafts/b.png";
    assert.equal(await media.writeImageToClipboard(jpegPath, "image/jpeg"), true);
    assert.equal(await media.writeImageToClipboard(pngPath, "image/png"), true);
    assert.deepEqual(mock.calls[0], {
      command: "clipboard_write_image",
      args: { path: jpegPath, mime: "image/jpeg" },
    });
    assert.deepEqual(mock.calls[1], {
      command: "clipboard_write_image",
      args: { path: pngPath, mime: "image/png" },
    });

    for (const value of [false, null, undefined, 0, 1, "true", {}]) {
      reply = value;
      assert.equal(
        await media.writeImageToClipboard(jpegPath, "image/jpeg"),
        false,
        `reply=${String(value)}`,
      );
    }

    reject = true;
    reply = true;
    assert.equal(await media.writeImageToClipboard(jpegPath, "image/jpeg"), false);
  } finally {
    mock.restore();
  }
});
