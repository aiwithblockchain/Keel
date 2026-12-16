import assert from "node:assert/strict";
import test from "node:test";

import { createAndroidPlatform } from "./platform.ts";

test("createAndroidPlatform builds without the Vite demo define", () => {
  // `node --test` never injects `__KEEL_DEMO__`; constructing the adapter must
  // still succeed and report the production default.
  const platform = createAndroidPlatform();
  assert.equal(platform.demoMode, false);
});
