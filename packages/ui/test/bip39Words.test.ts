import assert from "node:assert/strict";
import test from "node:test";

import { BIP39_ENGLISH_WORDS } from "../src/bip39Words.ts";
// @ts-expect-error — plain ESM helper shared with the consistency script.
import { loadCrateWordlist } from "../scripts/bip39-crate.mjs";

test("the bundled wordlist is the 2048-word BIP-39 English list", () => {
  assert.equal(BIP39_ENGLISH_WORDS.length, 2048);
  assert.equal(BIP39_ENGLISH_WORDS[0], "abandon");
  assert.equal(BIP39_ENGLISH_WORDS[2047], "zoo");
  assert.equal(new Set(BIP39_ENGLISH_WORDS).size, 2048);
  const sorted = [...BIP39_ENGLISH_WORDS].sort();
  assert.deepEqual(sorted, [...BIP39_ENGLISH_WORDS]);
});

/**
 * Word-for-word comparison with the Rust `bip39` crate pinned in Cargo.lock.
 * Skipped (not silently passed) when that crate source is not on this machine.
 */
test("the bundled wordlist matches the keel-core bip39 crate", (t) => {
  const crate = loadCrateWordlist();
  if (!crate) {
    t.skip(
      "bip39 crate source not found in the cargo registry; run `cargo fetch` once to enable this check",
    );
    return;
  }
  assert.equal(crate.words.length, BIP39_ENGLISH_WORDS.length);
  for (let index = 0; index < crate.words.length; index += 1) {
    assert.equal(
      BIP39_ENGLISH_WORDS[index],
      crate.words[index],
      `word ${index + 1} differs from bip39 ${crate.version}`,
    );
  }
});
