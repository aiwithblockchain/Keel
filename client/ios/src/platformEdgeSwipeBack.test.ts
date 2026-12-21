import assert from "node:assert/strict";
import test from "node:test";

import { createIosPlatform } from "./platform.ts";

test("iOS platform exposes setEdgeSwipeBackEnabled and swallows IPC failures", async () => {
  const platform = createIosPlatform();
  const toggle = platform.setEdgeSwipeBackEnabled;
  assert.ok(toggle, "expected the iOS adapter to expose the optional member");
  // Outside a Tauri host the IPC call rejects; the adapter must still resolve.
  await assert.doesNotReject(toggle(true));
  await assert.doesNotReject(toggle(false));
});
