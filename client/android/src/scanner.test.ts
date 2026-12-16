import assert from "node:assert/strict";
import test from "node:test";

import { decodeScanCapabilities } from "./scanner.ts";

// The shell answers a flat `[supported, torch]` tuple; the adapter must decode
// it in that order and then use named fields only.
test("scan capabilities keep the shell's (supported, torch) order", () => {
  const caps = decodeScanCapabilities([true, false]);
  assert.equal(caps.supported, true);
  assert.equal(caps.torch, false);

  const flipped = decodeScanCapabilities([false, true]);
  assert.equal(flipped.supported, false);
  assert.equal(flipped.torch, true);

  assert.deepEqual(decodeScanCapabilities([true, true]), {
    supported: true,
    torch: true,
  });
  assert.deepEqual(decodeScanCapabilities(null), {
    supported: false,
    torch: false,
  });
});
