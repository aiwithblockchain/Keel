import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { MediaSendOptions } from "@keel/ui";

import {
  buildMediaUploadRequest,
  buildMessageAttachment,
  parsePickedImageTuple,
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
  assert.doesNotMatch(source, /extraMeta:\s*\{[^}]*filename/s);
});
