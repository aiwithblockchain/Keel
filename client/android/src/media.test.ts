import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { MediaSendOptions } from "@keel/ui";

import {
  buildMediaUploadRequest,
  buildMessageAttachment,
  createAndroidMedia,
  imageToJpeg,
  libraryAlbums,
  libraryImport,
  libraryPhotos,
  libraryPreview,
  parsePickedImageTuple,
  pickImage,
  pickImages,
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
  assert.equal(legacy.width, 100);
  assert.equal(legacy.height, 200);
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
    ["/tmp/4.jpg", "/tmp/4p.jpg", "image/jpeg", 40, 40],
  ];
  const picks = raw.map(parsePickedImageTuple);
  assert.equal(picks[0].filename, "first.jpg");
  assert.equal(picks[1].filename, "second.png");
  assert.equal("filename" in picks[2], false);
  assert.equal("filename" in picks[3], false);
  assert.deepEqual(
    picks.map((pick) => pick.path),
    ["/tmp/1.jpg", "/tmp/2.png", "/tmp/3.jpg", "/tmp/4.jpg"],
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

  // Camera picks have no display filename.
  const camera = buildMessageAttachment(baseOptions(), "media-camera");
  assert.equal("filename" in camera, false);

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

test("pick commands and sendMediaMessage wire filename through the helpers", () => {
  const source = readFileSync(
    fileURLToPath(new URL("./media.ts", import.meta.url)),
    "utf8",
  );
  assert.match(source, /return parsePickedImageTuple\(raw\);/);
  assert.match(source, /entries\.map\(parsePickedImageTuple\)/);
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
});

async function withTauriInvoke<T>(
  handler: (cmd: string, args: Record<string, unknown>) => unknown,
  body: () => Promise<T>,
): Promise<T> {
  const globals = globalThis as unknown as { window?: unknown };
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const previous = globals.window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: Record<string, unknown>) =>
          handler(cmd, args),
      },
    },
  });
  try {
    return await body();
  } finally {
    if (hadWindow) {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: previous,
      });
    } else {
      delete globals.window;
    }
  }
}

test("pickImage and pickImages parse shell 6-tuples and legacy tuples", async () => {
  let singleResponse: unknown = [
    "/tmp/a.jpg",
    "/tmp/ap.jpg",
    "image/jpeg",
    100,
    200,
    "holiday.jpg",
  ];
  await withTauriInvoke(
    (cmd) => {
      assert.equal(cmd, "media_pick_image");
      return singleResponse;
    },
    async () => {
      const named = await pickImage("library");
      assert.ok(named);
      assert.equal(named.filename, "holiday.jpg");

      singleResponse = ["/tmp/c.jpg", "/tmp/cp.jpg", "image/jpeg", 10, 20];
      const legacy = await pickImage("library");
      assert.ok(legacy);
      assert.equal("filename" in legacy, false);
      assert.equal(legacy.path, "/tmp/c.jpg");

      singleResponse = [
        "/tmp/capture.jpg",
        "/tmp/capturep.jpg",
        "image/jpeg",
        10,
        20,
        null,
      ];
      const camera = await pickImage("camera");
      assert.ok(camera);
      assert.equal("filename" in camera, false);
    },
  );

  await withTauriInvoke(
    (cmd) => {
      assert.equal(cmd, "media_pick_images");
      return [
        [
          ["/tmp/1.jpg", "/tmp/1p.jpg", "image/jpeg", 10, 10, "first.jpg"],
          ["/tmp/2.png", "/tmp/2p.jpg", "image/jpeg", 20, 20, "second.png"],
          ["/tmp/3.jpg", "/tmp/3p.jpg", "image/jpeg", 30, 30, "   "],
          ["/tmp/4.jpg", "/tmp/4p.jpg", "image/jpeg", 40, 40],
        ],
        1,
      ];
    },
    async () => {
      const result = await pickImages("library");
      assert.equal(result.failed, 1);
      assert.equal(result.picks[0].filename, "first.jpg");
      assert.equal(result.picks[1].filename, "second.png");
      assert.equal("filename" in result.picks[2], false);
      assert.equal("filename" in result.picks[3], false);
    },
  );
});

test("sendMediaMessage keeps filename out of upload and off camera/voice attachments", async () => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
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
  const cases: Array<{
    label: string;
    options: MediaSendOptions;
    expected?: string;
  }> = [
    {
      label: "library",
      options: baseOptions(" holiday.jpg "),
      expected: "holiday.jpg",
    },
    { label: "camera", options: baseOptions() },
    { label: "blank", options: baseOptions("   ") },
    { label: "voice", options: voice },
  ];

  await withTauriInvoke(
    (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "media_upload") {
        return { mediaId: "media-1" };
      }
      if (cmd === "message_send") {
        return { messageId: "msg-1" };
      }
      throw new Error(`unexpected ${cmd}`);
    },
    async () => {
      for (const entry of cases) {
        calls.length = 0;
        await sendMediaMessage(entry.options);
        assert.deepEqual(
          calls.map((call) => call.cmd),
          ["media_upload", "message_send"],
          entry.label,
        );
        const uploadRequest = calls[0].args.request as Record<string, unknown>;
        assert.equal("filename" in uploadRequest, false, entry.label);
        assert.equal(
          "filename" in (uploadRequest.extraMeta as Record<string, unknown>),
          false,
          entry.label,
        );
        assert.equal(
          JSON.stringify(uploadRequest).includes("holiday"),
          false,
          entry.label,
        );

        const sendRequest = calls[1].args.request as {
          attachments: Array<Record<string, unknown>>;
        };
        const attachment = sendRequest.attachments[0];
        if (entry.expected === undefined) {
          assert.equal("filename" in attachment, false, entry.label);
        } else {
          assert.equal(attachment.filename, entry.expected, entry.label);
        }
      }
    },
  );
});

test("sendMediaMessage calls onUploaded before message_send and propagates BLOCKED", async () => {
  const blocked = { code: "BLOCKED" };
  const events: string[] = [];
  const uploaded: Array<{ uploadId: string; mediaId: string }> = [];
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];

  await withTauriInvoke(
    (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "media_upload") {
        return { mediaId: "media-1" };
      }
      if (cmd === "message_send") {
        events.push("message_send");
        throw blocked;
      }
      throw new Error(`unexpected ${cmd}`);
    },
    async () => {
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
      assert.deepEqual(uploaded, [
        { uploadId: "upload-1", mediaId: "media-1" },
      ]);
      assert.deepEqual(
        calls.map((call) => call.cmd),
        ["media_upload", "message_send"],
      );
      const sendRequest = calls[1].args.request as {
        attachments: Array<Record<string, unknown>>;
      };
      assert.equal(sendRequest.attachments[0].mediaId, "media-1");
      assert.equal(sendRequest.attachments[0].attachmentId, "att-1");
    },
  );
});

test("sendMediaMessage keeps uploadId on retry and returns the uploaded mediaId", async () => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const uploaded: Array<{ uploadId: string; mediaId: string }> = [];

  await withTauriInvoke(
    (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "media_upload") {
        return { mediaId: "media-2" };
      }
      if (cmd === "message_send") {
        return { messageId: "msg-1" };
      }
      throw new Error(`unexpected ${cmd}`);
    },
    async () => {
      const options = baseOptions();
      options.onUploaded = (info) => uploaded.push(info);
      const sent = await sendMediaMessage(options);

      assert.deepEqual(sent, {
        uploadId: "upload-1",
        mediaId: "media-2",
        response: { messageId: "msg-1" },
      });
      assert.deepEqual(uploaded, [
        { uploadId: "upload-1", mediaId: "media-2" },
      ]);
      const uploadRequest = calls[0].args.request as Record<string, unknown>;
      assert.equal(uploadRequest.uploadId, "upload-1");
      assert.equal(
        calls.filter((call) => call.cmd === "media_upload").length,
        1,
      );
    },
  );
});

test("sendMediaMessage forwards replyTo only when present and keeps it on retry", async () => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];

  await withTauriInvoke(
    (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "media_upload") {
        return { mediaId: "media-1" };
      }
      if (cmd === "message_send") {
        return { messageId: "msg-1" };
      }
      throw new Error(`unexpected ${cmd}`);
    },
    async () => {
      await sendMediaMessage(baseOptions());
      const plain = calls[1].args.request as Record<string, unknown>;
      assert.equal(plain.kind, "media");
      assert.equal("replyTo" in plain, false);
      assert.equal("replyTo" in (calls[0].args.request as object), false);

      calls.length = 0;
      await sendMediaMessage({ ...baseOptions(), replyTo: "" });
      assert.equal(
        "replyTo" in (calls[1].args.request as object),
        false,
        "an empty replyTo must not be sent",
      );

      calls.length = 0;
      const replyOptions: MediaSendOptions = {
        ...baseOptions(),
        replyTo: "reply-target-1",
      };
      await sendMediaMessage(replyOptions);
      await sendMediaMessage(replyOptions);

      const uploads = calls
        .filter((call) => call.cmd === "media_upload")
        .map((call) => call.args.request as Record<string, unknown>);
      assert.deepEqual(
        uploads.map((upload) => upload.uploadId),
        ["upload-1", "upload-1"],
      );
      const sends = calls
        .filter((call) => call.cmd === "message_send")
        .map((call) => call.args.request as Record<string, unknown>);
      assert.equal(sends.length, 2);
      for (const send of sends) {
        assert.equal(send.replyTo, "reply-target-1");
        assert.equal(send.kind, "media");
        const attachments = send.attachments as Array<Record<string, unknown>>;
        assert.equal(attachments[0].attachmentId, "att-1");
      }
    },
  );
});

test("sendMediaMessage does not call onUploaded when upload fails", async () => {
  const uploadError = { code: "NETWORK" };
  const calls: string[] = [];
  let uploaded = 0;

  await withTauriInvoke(
    (cmd) => {
      calls.push(cmd);
      if (cmd === "media_upload") {
        throw uploadError;
      }
      throw new Error(`unexpected ${cmd}`);
    },
    async () => {
      const options = baseOptions();
      options.onUploaded = () => {
        uploaded += 1;
      };

      await assert.rejects(sendMediaMessage(options), (error: unknown) => {
        assert.deepEqual(error, uploadError);
        return true;
      });
      assert.equal(uploaded, 0);
      assert.deepEqual(calls, ["media_upload"]);
    },
  );
});

test("library commands decode shell tuples and pass original through", async () => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  await withTauriInvoke(
    (cmd, args) => {
      calls.push({ cmd, args });
      switch (cmd) {
        case "media_library_albums":
          return [
            ["-1", "Camera", 9],
            ["42", "Screenshots", 5],
          ];
        case "media_library_list":
          return [
            [["7", "/tmp/thumb-7.jpg", 4032, 3024, 1700000000]],
            61,
            false,
          ];
        case "media_library_preview":
          return "/tmp/preview-7.jpg";
        case "media_library_import":
          return [
            [["/tmp/import-1.jpg", "/tmp/preview-1.jpg", "image/jpeg", 10, 20, "a.jpg"]],
            1,
          ];
        case "media_image_to_jpeg":
          return ["/tmp/send-1.jpg", "image/jpeg", 1200, 900, 5000];
        default:
          throw new Error(`unexpected command ${cmd}`);
      }
    },
    async () => {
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
    },
  );
  const listCall = calls.find((call) => call.cmd === "media_library_list");
  assert.deepEqual(listCall?.args, { albumId: "", offset: 60, limit: 60 });
  const importCall = calls.find((call) => call.cmd === "media_library_import");
  assert.deepEqual(importCall?.args, { ids: ["7", "8"] });
  const jpegCalls = calls.filter((call) => call.cmd === "media_image_to_jpeg");
  assert.deepEqual(jpegCalls[0]?.args, {
    path: "/tmp/import-1.jpg",
    original: true,
  });
  assert.deepEqual(jpegCalls[1]?.args, {
    path: "/tmp/import-1.jpg",
    original: false,
  });
});

function spyClipboardConsole(): { output: string[]; restore: () => void } {
  const output: string[] = [];
  const previousLog = console.log;
  const previousWarn = console.warn;
  const previousError = console.error;
  const record = (...args: unknown[]) => {
    output.push(args.map((arg) => String(arg)).join(" "));
  };
  console.log = record;
  console.warn = record;
  console.error = record;
  return {
    output,
    restore: () => {
      console.log = previousLog;
      console.warn = previousWarn;
      console.error = previousError;
    },
  };
}

test("writeImageToClipboard forwards path and mime and accepts only literal true", async () => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const adapter = createAndroidMedia();
  const copy = adapter.writeImageToClipboard;
  assert.ok(copy, "Android adapter must expose writeImageToClipboard");
  const consoleSpy = spyClipboardConsole();
  try {
    await withTauriInvoke(
      (cmd, args) => {
        calls.push({ cmd, args });
        return true;
      },
      async () => {
        assert.equal(await copy("/tmp/keel-media/a.jpg", "image/jpeg"), true);
        assert.equal(await copy("/tmp/keel-media/b.png", "image/png"), true);
        // The adapter passes inputs through untouched; validation lives in the shell.
        assert.equal(await copy("/tmp/keel-media/raw.gif", "image/gif"), true);
      },
    );

    assert.deepEqual(calls, [
      {
        cmd: "clipboard_write_image",
        args: { path: "/tmp/keel-media/a.jpg", mime: "image/jpeg" },
      },
      {
        cmd: "clipboard_write_image",
        args: { path: "/tmp/keel-media/b.png", mime: "image/png" },
      },
      {
        cmd: "clipboard_write_image",
        args: { path: "/tmp/keel-media/raw.gif", mime: "image/gif" },
      },
    ]);
  } finally {
    consoleSpy.restore();
  }
  assert.deepEqual(
    consoleSpy.output,
    [],
    "writeImageToClipboard must not log path, mime or command",
  );
});

test("writeImageToClipboard treats every non-true shell reply as false", async () => {
  const adapter = createAndroidMedia();
  const copy = adapter.writeImageToClipboard;
  assert.ok(copy, "Android adapter must expose writeImageToClipboard");
  const consoleSpy = spyClipboardConsole();
  try {
    for (const reply of [false, null, undefined, 1, "true", 0, {}, []]) {
      let calls = 0;
      await withTauriInvoke(
        (cmd) => {
          assert.equal(cmd, "clipboard_write_image");
          calls += 1;
          return reply;
        },
        async () => {
          assert.equal(
            await copy("/tmp/keel-media/none.jpg", "image/jpeg"),
            false,
            `reply=${JSON.stringify(reply)}`,
          );
        },
      );
      assert.equal(calls, 1);
    }
  } finally {
    consoleSpy.restore();
  }
  assert.deepEqual(
    consoleSpy.output,
    [],
    "writeImageToClipboard must not log path, mime or command",
  );
});

test("writeImageToClipboard catches command rejection and resolves false", async () => {
  const adapter = createAndroidMedia();
  const copy = adapter.writeImageToClipboard;
  assert.ok(copy, "Android adapter must expose writeImageToClipboard");
  const consoleSpy = spyClipboardConsole();
  try {
    for (const failure of [
      { code: "INVALID_INPUT" },
      { code: "INTERNAL" },
      new Error("synthetic shell failure"),
    ]) {
      let calls = 0;
      await withTauriInvoke(
        (cmd) => {
          assert.equal(cmd, "clipboard_write_image");
          calls += 1;
          throw failure;
        },
        async () => {
          assert.equal(
            await copy("/tmp/keel-media/fail.jpg", "image/jpeg"),
            false,
          );
        },
      );
      assert.equal(calls, 1);
    }
  } finally {
    consoleSpy.restore();
  }
  assert.deepEqual(
    consoleSpy.output,
    [],
    "writeImageToClipboard must not log path, mime, command or error content",
  );
});
