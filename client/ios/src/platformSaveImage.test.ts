import assert from "node:assert/strict";
import test from "node:test";

import { createIosPlatform } from "./platform.ts";

test("iOS platform exposes saveImageToGallery and fails closed outside Tauri", async () => {
  const platform = createIosPlatform();
  const save = platform.saveImageToGallery;
  assert.ok(save, "expected the iOS adapter to expose saveImageToGallery");
  // Outside a Tauri host the IPC call rejects; the adapter must answer false
  // instead of claiming the image was saved.
  assert.equal(await save("iVBORw0KGgo=", "keel-address.png"), false);
});
