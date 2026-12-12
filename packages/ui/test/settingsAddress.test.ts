import assert from "node:assert/strict";
import test from "node:test";

import {
  copyAddressText,
  groupAddress,
  legacyCopyText,
} from "../src/settingsAddress.ts";

const ADDRESS = "keel1qxyzero2f4h9k3m7n5p8r6t0v2w4x6y8z0abcdefg";

test("address is grouped in fours without changing the text", () => {
  const groups = groupAddress(ADDRESS);
  assert.equal(groups.length, Math.ceil(ADDRESS.length / 4));
  assert.ok(groups.every((group) => group.length <= 4));
  assert.equal(groups.join(""), ADDRESS);
  assert.equal(groups[0], ADDRESS.slice(0, 4));
});

test("short and empty addresses yield the expected groups", () => {
  assert.deepEqual(groupAddress("keel1abc"), ["keel", "1abc"]);
  assert.deepEqual(groupAddress("abcde"), ["abcd", "e"]);
  assert.deepEqual(groupAddress(""), []);
});

test("invalid group sizes fall back to the whole address", () => {
  assert.deepEqual(groupAddress("abcdef", 0), ["abcdef"]);
  assert.deepEqual(groupAddress("abcdef", -1), ["abcdef"]);
  assert.deepEqual(groupAddress("abcdef", 2.5), ["abcdef"]);
});

test("copy uses the async clipboard and reports success", async () => {
  const written: string[] = [];
  const outcome = await copyAddressText(ADDRESS, {
    writeText: async (text) => {
      written.push(text);
    },
  });
  assert.equal(outcome, "copied");
  assert.deepEqual(written, [ADDRESS]);
});

test("copy falls back to the legacy path when the clipboard rejects", async () => {
  const legacy: string[] = [];
  const outcome = await copyAddressText(ADDRESS, {
    writeText: async () => {
      throw new Error("denied");
    },
    legacyCopy: (text) => {
      legacy.push(text);
      return true;
    },
  });
  assert.equal(outcome, "copied");
  assert.deepEqual(legacy, [ADDRESS]);
});

test("copy falls back when the clipboard write never settles", async () => {
  const legacy: string[] = [];
  const outcome = await copyAddressText(ADDRESS, {
    writeText: () => new Promise(() => undefined),
    legacyCopy: (text) => {
      legacy.push(text);
      return true;
    },
    writeTimeoutMs: 20,
  });
  assert.equal(outcome, "copied");
  assert.deepEqual(legacy, [ADDRESS]);
});

test("copy reports failure when both paths fail", async () => {
  const outcome = await copyAddressText(ADDRESS, {
    writeText: async () => {
      throw new Error("denied");
    },
    legacyCopy: () => false,
  });
  assert.equal(outcome, "failed");
});

test("copy skips the clipboard entirely when it is unavailable", async () => {
  const legacy: string[] = [];
  const outcome = await copyAddressText(ADDRESS, {
    legacyCopy: (text) => {
      legacy.push(text);
      return true;
    },
  });
  assert.equal(outcome, "copied");
  assert.deepEqual(legacy, [ADDRESS]);
});

test("legacy copy is a no-op without a DOM", () => {
  // The unit tests run under node:test, where there is no document.
  assert.equal(legacyCopyText("keel1abc"), false);
});
