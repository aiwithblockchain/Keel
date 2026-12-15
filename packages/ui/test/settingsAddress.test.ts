import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { displayAddress } from "../src/chats.ts";
import { copyAddressText, legacyCopyText } from "../src/settingsAddress.ts";

const ADDRESS = "kl1qxyzero2f4h9k3m7n5p8r6t0v2w4x6y8z0abcdefg";

test("display and copy use the same uppercase continuous text", async () => {
  const shown = displayAddress(ADDRESS);
  assert.equal(shown, ADDRESS.toUpperCase());
  assert.ok(!shown.includes(" "), "displayed address has no grouping spaces");

  const written: string[] = [];
  const outcome = await copyAddressText(displayAddress(ADDRESS), {
    writeText: async (text) => {
      written.push(text);
    },
  });
  assert.equal(outcome, "copied");
  assert.deepEqual(written, [shown]);
});

test("the account page displays uppercase and copies the canonical value", () => {
  // Source guard: node:test has no DOM renderer. §6.1 keeps the address and
  // Copy on the account page, never on the settings root. Copy and the QR
  // sheet share the canonical lowercase `kl1…` string; only the display form
  // is uppercased (ui.md §6.1.1).
  const source = readFileSync(
    new URL("../src/AccountPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(source, /\{displayAddress\(address\)\}/);
  assert.match(source, /copyAddressText\(address\)/);
  assert.ok(!source.includes("copyAddressText(displayAddress"));
  assert.ok(!source.includes("groupAddress"));
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  // §6.1 keeps the account page as the only place that shows or copies the
  // address. The settings root may still use copyAddressText for link
  // fallbacks, so the guard is on the address UI, not the helper.
  assert.ok(!settings.includes("settings-address"));
  assert.ok(!settings.includes("t.account.addressGroup"));
  assert.ok(!settings.includes("displayAddress("));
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
  assert.equal(legacyCopyText("kl1abc"), false);
});
