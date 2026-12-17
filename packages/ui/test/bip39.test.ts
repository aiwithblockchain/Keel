import assert from "node:assert/strict";
import test from "node:test";

import {
  ALLOWED_WORD_COUNTS,
  invalidWordPositions,
  isAllowedWordCount,
} from "../src/bip39.ts";

test("the accepted import word counts are 12, 15, 18, 21 and 24", () => {
  assert.deepEqual([...ALLOWED_WORD_COUNTS], [12, 15, 18, 21, 24]);
});

test("isAllowedWordCount accepts the five counts and rejects neighbours", () => {
  for (const count of [12, 15, 18, 21, 24]) {
    assert.equal(isAllowedWordCount(count), true);
  }
  for (const count of [0, 1, 11, 13, 14, 23, 25]) {
    assert.equal(isAllowedWordCount(count), false);
  }
});

test("invalidWordPositions reports 1-based positions of unknown words", () => {
  assert.deepEqual(
    invalidWordPositions(["abandon", "zzzz", "about", "notaword"]),
    [2, 4],
  );
  assert.deepEqual(invalidWordPositions(["abandon", "about"]), []);
  assert.deepEqual(invalidWordPositions(["zzzz"]), [1]);
  assert.deepEqual(invalidWordPositions([]), []);
});

test("invalidWordPositions folds case and full-width input before matching", () => {
  assert.deepEqual(
    invalidWordPositions(["ABANDON", "About", "ZOO"]),
    [],
    "uppercase valid words are not reported",
  );
  assert.deepEqual(invalidWordPositions(["ＡＢＡＮＤＯＮ", "About"]), []);
  assert.deepEqual(
    invalidWordPositions(["ABANDON", "ZZZZ", "About", "NOTAWORD"]),
    [2, 4],
  );
});
