import assert from "node:assert/strict";
import test from "node:test";

import {
  buildViewerEntries,
  stepIndex,
  type ViewerPagingAttachment,
  type ViewerPagingMessage,
} from "../src/viewerPaging.ts";

function message(
  id: string,
  attachments: ViewerPagingAttachment[] | undefined,
  direction: "in" | "out" = "in",
): ViewerPagingMessage {
  return { id, direction, attachments };
}

const image = (mediaId: string, previewMediaId?: string): ViewerPagingAttachment => ({
  kind: "image",
  mediaId,
  previewMediaId,
});

const ready = (urls: Record<string, string | null>) =>
  (_message: ViewerPagingMessage, attachment: ViewerPagingAttachment) =>
    urls[attachment.mediaId] ?? null;

test("entries keep render order and only image messages with a URL", () => {
  const entries = buildViewerEntries(
    [
      message("a", [image("m1")]),
      message("b", [{ kind: "voice", mediaId: "m2" }]),
      message("c", [image("m3")]),
      message("d", undefined),
      message("e", [image("m4")]),
    ],
    ready({ m1: "u1", m4: "u4" }),
    (item) => item.direction === "in",
  );
  assert.deepEqual(
    entries.map((entry) => [entry.key, entry.url]),
    [
      ["a", "u1"],
      ["e", "u4"],
    ],
  );
});

test("an image without a ready or seed URL is skipped", () => {
  const entries = buildViewerEntries(
    [message("a", [image("m1")]), message("b", [image("m2")])],
    ready({ m2: "u2" }),
    () => true,
  );
  assert.deepEqual(
    entries.map((entry) => entry.key),
    ["b"],
  );
});

test("a message contributes one entry even with several attachments", () => {
  const entries = buildViewerEntries(
    [message("a", [image("m1"), image("m2")])],
    ready({ m1: "u1", m2: "u2" }),
    () => true,
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0].mediaId, "m1");
});

test("a failed outbound image with a seed stays in the list, view-only", () => {
  const entries = buildViewerEntries(
    [message("a", [image("m1")], "out")],
    ready({ m1: "seed" }),
    (item) => item.direction === "in",
  );
  assert.deepEqual(entries, [
    { key: "a", mediaId: "m1", url: "seed", retryable: false },
  ]);
});

test("the receiver's entries are retryable, the sender's are not", () => {
  const entries = buildViewerEntries(
    [message("in", [image("m1")]), message("out", [image("m2")], "out")],
    ready({ m1: "u1", m2: "u2" }),
    (item) => item.direction === "in",
  );
  assert.equal(entries[0].retryable, true);
  assert.equal(entries[1].retryable, false);
});

test("stepIndex clamps at both ends and never wraps", () => {
  assert.equal(stepIndex(0, -1, 3), 0);
  assert.equal(stepIndex(2, 1, 3), 2);
  assert.equal(stepIndex(1, 1, 3), 2);
  assert.equal(stepIndex(1, -1, 3), 0);
  assert.equal(stepIndex(0, 0, 3), 0);
  // A single entry (and an empty list) cannot move.
  assert.equal(stepIndex(0, 1, 1), 0);
  assert.equal(stepIndex(0, -1, 0), 0);
});
