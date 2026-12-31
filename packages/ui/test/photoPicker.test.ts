import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type {
  MediaAdapter,
  MediaSendOptions,
  SentMedia,
} from "../src/media.ts";
import {
  isLibraryForbidden,
  selectionLabel,
  selectionOrder,
  supportsLibraryPicker,
  toggleLibrarySelection,
} from "../src/photoPicker.ts";
import { SendQueue } from "../src/sendQueue.ts";
import { STRINGS } from "../src/i18n.ts";

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

test("selection keeps tap order, toggles off, and refuses past nine", () => {
  let selected: string[] = [];
  for (const id of ["a", "b", "c"]) {
    const result = toggleLibrarySelection(selected, id);
    assert.equal(result.limited, false);
    selected = result.selected;
  }
  assert.deepEqual(selected, ["a", "b", "c"]);
  assert.equal(selectionOrder(selected, "a"), 1);
  assert.equal(selectionOrder(selected, "c"), 3);
  assert.equal(selectionOrder(selected, "x"), 0);

  selected = toggleLibrarySelection(selected, "b").selected;
  assert.deepEqual(selected, ["a", "c"]);
  assert.equal(selectionOrder(selected, "c"), 2);

  const full = Array.from({ length: 9 }, (_value, index) => `p${index}`);
  const refused = toggleLibrarySelection(full, "p9");
  assert.equal(refused.limited, true);
  assert.deepEqual(refused.selected, full);
  assert.equal(toggleLibrarySelection(full, "p0").selected.length, 8);
});

test("labels and preview index helpers", () => {
  assert.equal(selectionLabel("Preview", 0), "Preview");
  assert.equal(selectionLabel("Preview", 2), "Preview (2)");
  assert.equal(selectionLabel("发送", 3), "发送 (3)");
  assert.equal(isLibraryForbidden({ code: "FORBIDDEN" }), true);
  assert.equal(isLibraryForbidden({ code: "INTERNAL" }), false);
  assert.equal(isLibraryForbidden(null), false);
});

test("supportsLibraryPicker requires every library call", () => {
  const base = {} as MediaAdapter;
  assert.equal(supportsLibraryPicker(null), false);
  assert.equal(supportsLibraryPicker(base), false);
  const full = {
    libraryAlbums: async () => [],
    libraryPhotos: async () => ({ items: [], total: 0, hasMore: false }),
    libraryPreview: async () => "",
    libraryImport: async () => ({ picks: [], failed: 0 }),
  } as unknown as MediaAdapter;
  assert.equal(supportsLibraryPicker(full), true);
  for (const key of [
    "libraryAlbums",
    "libraryPhotos",
    "libraryPreview",
    "libraryImport",
  ] as const) {
    const partial = { ...full } as Record<string, unknown>;
    delete partial[key];
    assert.equal(
      supportsLibraryPicker(partial as unknown as MediaAdapter),
      false,
      `missing ${key}`,
    );
  }
});

test("SendQueue forwards the Original toggle to imageToJpeg", async () => {
  const convertOptions: Array<{ original?: boolean } | undefined> = [];
  const adapter: MediaAdapter = {
    async pickImage() {
      return null;
    },
    async imageToJpeg(_path, options) {
      convertOptions.push(options);
      return {
        path: "converted.jpg",
        mime: "image/jpeg",
        width: 100,
        height: 100,
        sizeBytes: 10,
      };
    },
    async recordStart() {},
    async recordStop() {
      return { path: "a.m4a", mime: "audio/mp4", durationMs: 1, sizeBytes: 1 };
    },
    async recordCancel() {},
    async cleanupTemp() {
      return 0;
    },
    displayUrl(path) {
      return path;
    },
    sendMedia(options: MediaSendOptions) {
      const result: SentMedia = {
        uploadId: options.ids.uploadId ?? "u",
        mediaId: "m",
        response: { id: options.ids.messageId, status: "sent", sentAt: 1 },
      };
      return Promise.resolve(result);
    },
    async download(mediaId) {
      return { mediaId, path: "x", mime: "image/jpeg" };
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
  const queue = new SendQueue(adapter, {}, { newId: () => "id-1" });
  queue.enqueueImage({
    to: "kl1peer",
    path: "draft-a.jpg",
    previewPath: "preview-a.jpg",
    mime: "image/jpeg",
    width: 10,
    height: 10,
    sizeBytes: 0,
    original: true,
  });
  await flush();
  await flush();
  queue.enqueueImage({
    to: "kl1peer",
    path: "draft-b.jpg",
    previewPath: "preview-b.jpg",
    mime: "image/jpeg",
    width: 10,
    height: 10,
    sizeBytes: 0,
  });
  await flush();
  await flush();
  assert.deepEqual(convertOptions, [{ original: true }, undefined]);
});

test("the picker sheet follows the screenshot structure and copy", () => {
  const sheet = readFileSync(
    new URL("../src/PhotoPickerSheet.tsx", import.meta.url),
    "utf8",
  );
  const styles = readFileSync(
    new URL("../src/styles.css", import.meta.url),
    "utf8",
  );
  const chats = readFileSync(
    new URL("../src/ChatScreen.tsx", import.meta.url),
    "utf8",
  );
  const dev = readFileSync(
    new URL("../src/devMediaAdapter.ts", import.meta.url),
    "utf8",
  );

  // Header: close, album title, album switch and full-screen expand action.
  assert.match(sheet, /className="photo-picker-head"/);
  assert.match(sheet, /id="photo-picker-title"/);
  assert.match(sheet, /t\.photoPicker\.switchAlbumAria/);
  assert.match(sheet, /t\.photoPicker\.expandAria/);
  assert.match(sheet, /setFullscreen\(true\)/);
  assert.match(sheet, /photo-picker-sheet\$\{fullscreen \? " fullscreen" : ""\}/);
  // Tiles: tapping the photo opens a single-photo preview; only the corner
  // circle toggles selection. Selected tiles carry the order top-left.
  assert.match(sheet, /className="photo-picker-tile-open"/);
  assert.match(sheet, /onClick=\{\(\) => openPreviewAt\(index\)\}/);
  assert.match(sheet, /className="photo-picker-check-btn"/);
  assert.match(sheet, /onClick=\{\(\) => togglePhoto\(photo\.id\)\}/);
  assert.match(sheet, /className="photo-picker-order"/);
  assert.match(sheet, /className={`photo-picker-check\$\{isSelected \? " selected" : ""\}`}/);
  assert.match(sheet, /<CheckIcon \/>/);
  assert.match(sheet, /t\.photoPicker\.viewPhotoAria/);
  // Bottom bar: Preview (N), Original toggle, Send (N).
  assert.match(sheet, /t\.photoPicker\.preview/);
  assert.match(sheet, /role="checkbox"/);
  assert.match(sheet, /t\.photoPicker\.original/);
  assert.match(sheet, /t\.photoPicker\.send/);
  assert.match(sheet, /t\.photoPicker\.sending/);
  // Albums list, preview overlay, permission state and max cap notice.
  assert.match(sheet, /className="photo-picker-albums"/);
  assert.match(sheet, /className="photo-picker-preview"/);
  assert.match(sheet, /t\.photoPicker\.forbiddenTitle/);
  assert.match(sheet, /t\.chat\.openSettings/);
  assert.match(sheet, /t\.media\.pick\.max/);
  assert.match(sheet, /media\s*\.libraryPreview!\(id\)/);

  // Four-column grid, 2px gaps, accent check and send pill; full-screen mode.
  const gridRule = styles.slice(
    styles.indexOf(".photo-picker-grid {"),
    styles.indexOf(".photo-picker-tile {"),
  );
  assert.match(gridRule, /grid-template-columns:\s*repeat\(4, minmax\(0, 1fr\)\)/);
  assert.match(gridRule, /gap:\s*2px/);
  const fullscreenRule = styles.slice(
    styles.indexOf(".sheet.photo-picker-sheet.fullscreen {"),
    styles.indexOf(".photo-picker-head {"),
  );
  assert.match(fullscreenRule, /height:\s*100%/);
  assert.match(fullscreenRule, /border-radius:\s*0/);
  const checkRule = styles.slice(
    styles.indexOf(".photo-picker-check.selected {"),
    styles.indexOf(".photo-picker-check svg {"),
  );
  assert.match(checkRule, /background:\s*var\(--accent\)/);
  const sendRule = styles.slice(
    styles.indexOf(".photo-picker-send {"),
    styles.indexOf(".photo-picker-send:disabled"),
  );
  assert.match(sendRule, /background:\s*var\(--accent\)/);
  assert.match(sendRule, /border-radius:\s*8px/);

  // ChatScreen opens the in-app sheet and sends via libraryImport + original.
  assert.match(chats, /if \(source === "library" && supportsLibraryPicker\(media\)\)/);
  assert.match(chats, /<PhotoPickerSheet/);
  assert.match(chats, /importLibrary\.call\(media, ids\)/);
  assert.match(chats, /enqueuePickedImages\(\s*result\.picks,\s*caption,\s*original,?\s*\)/);
  assert.match(chats, /original \? \{ original: true \} : \{\}/);
  assert.match(chats, /onOpenSettings=\{\(\) => void platform\.openAppSettings\("app"\)\}/);

  // Dev harness exercises the picker in the browser.
  for (const method of [
    "libraryAlbums",
    "libraryPhotos",
    "libraryPreview",
    "libraryImport",
  ]) {
    assert.match(dev, new RegExp(`async ${method}\\(`), `dev ${method}`);
  }
});

test("picker copy exists in both locales", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const picker = STRINGS[locale].photoPicker;
    for (const [key, value] of Object.entries(picker)) {
      if (typeof value === "string") {
        assert.ok(value.trim().length > 0, `${locale}.photoPicker.${key}`);
      }
    }
    assert.equal(typeof picker.previewPosition(1, 2), "string");
  }
  assert.equal(STRINGS["zh-Hans"].photoPicker.recents, "最近项目");
  assert.equal(STRINGS["zh-Hans"].photoPicker.original, "原图");
  assert.equal(STRINGS["zh-Hans"].photoPicker.preview, "预览");
  assert.equal(STRINGS["zh-Hans"].photoPicker.send, "发送");
  assert.equal(STRINGS.en.photoPicker.recents, "Recents");
  assert.equal(STRINGS.en.photoPicker.original, "Original");
});
