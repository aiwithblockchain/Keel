import assert from "node:assert/strict";
import test from "node:test";

import {
  createClipboardPaste,
  initialKeyboardState,
  invalidWordPositions,
  isAllowedWordCount,
  isValidWord,
  keyboardText,
  matchCandidates,
  normalizeWordInput,
  parsePastedWords,
  readClipboardPhrase,
} from "../src/bip39.ts";

const TEST_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

test("matchCandidates returns wordlist words for the typed prefix", () => {
  assert.deepEqual(matchCandidates("aban"), ["abandon"]);
  const twoLetters = matchCandidates("ab");
  assert.equal(twoLetters.length, 8);
  assert.ok(twoLetters.every((word) => word.startsWith("ab")));
  assert.deepEqual(matchCandidates("zoo"), ["zoo"]);
  assert.deepEqual(matchCandidates(""), []);
  assert.deepEqual(matchCandidates("zzzz"), []);
});

test("matchCandidates respects a custom limit and folds full-width input", () => {
  assert.equal(matchCandidates("ab", 5).length, 5);
  assert.deepEqual(matchCandidates("ＡＢＡＮ"), ["abandon"]);
});

test("normalizeWordInput folds case and full-width characters", () => {
  assert.equal(normalizeWordInput("　ＡＢＡＮ"), " aban");
  assert.equal(normalizeWordInput("About"), "about");
});

test("isAllowedWordCount accepts 12 and 24 and rejects neighbouring counts", () => {
  assert.equal(isAllowedWordCount(12), true);
  assert.equal(isAllowedWordCount(24), true);
  assert.equal(isAllowedWordCount(11), false);
  assert.equal(isAllowedWordCount(13), false);
  assert.equal(isAllowedWordCount(0), false);
});

test("parsePastedWords splits on any whitespace and lowercases", () => {
  assert.deepEqual(parsePastedWords("abandon  ABANDON\nabout"), [
    "abandon",
    "abandon",
    "about",
  ]);
  assert.deepEqual(parsePastedWords("　abandon　about　"), [
    "abandon",
    "about",
  ]);
  assert.deepEqual(parsePastedWords("   "), []);
});

test("invalidWordPositions reports 1-based positions of unknown words", () => {
  assert.deepEqual(
    invalidWordPositions(["abandon", "zzzz", "about", "notaword"]),
    [2, 4],
  );
  assert.deepEqual(invalidWordPositions(["abandon", "about"]), []);
  assert.equal(isValidWord("abandon"), true);
  assert.equal(isValidWord("zzzz"), false);
});

test("initialKeyboardState seeds retained text so a remount does not clear it", () => {
  const state = initialKeyboardState(TEST_PHRASE);
  assert.equal(state.words.length, 12);
  assert.equal(state.prefix, "");
  // The mount effect emits keyboardText(state); it must equal the retained
  // text rather than an empty string.
  assert.equal(keyboardText(state), TEST_PHRASE);

  assert.equal(keyboardText(initialKeyboardState("")), "");
  assert.equal(keyboardText(initialKeyboardState("  ＡＢＡＮＤＯＮ\n")), "abandon");
});

test("createClipboardPaste binds without reading; each click reads once", async () => {
  let calls = 0;
  const reader = {
    async readClipboardText() {
      calls += 1;
      return "abandon abandon about";
    },
  };
  const paste = createClipboardPaste(reader);
  // Building the handler at mount must not touch the clipboard.
  assert.equal(calls, 0);

  const first = await paste();
  assert.deepEqual(first, {
    ok: true,
    words: ["abandon", "abandon", "about"],
  });
  assert.equal(calls, 1);

  await paste();
  assert.equal(calls, 2);
});

test("readClipboardPhrase rejects more than 24 words without truncating", async () => {
  const tooMany = {
    async readClipboardText() {
      return Array.from({ length: 25 }, () => "abandon").join(" ");
    },
  };
  assert.deepEqual(await readClipboardPhrase(tooMany), {
    ok: false,
    words: [],
    tooMany: true,
  });

  const exactly24 = {
    async readClipboardText() {
      return Array.from({ length: 24 }, () => "abandon").join(" ");
    },
  };
  const accepted = await readClipboardPhrase(exactly24);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.words.length, 24);
  assert.equal(accepted.tooMany, undefined);
});

test("a failed or missing clipboard read yields the failure hint", async () => {  assert.deepEqual(
    await readClipboardPhrase({
      async readClipboardText() {
        return null;
      },
    }),
    { ok: false, words: [] },
  );
  assert.deepEqual(
    await readClipboardPhrase({
      async readClipboardText() {
        return "   ";
      },
    }),
    { ok: false, words: [] },
  );
  assert.deepEqual(
    await readClipboardPhrase({
      async readClipboardText() {
        throw new Error("NotAllowedError");
      },
    }),
    { ok: false, words: [] },
  );
  assert.deepEqual(await readClipboardPhrase(undefined), {
    ok: false,
    words: [],
  });
  assert.deepEqual(await readClipboardPhrase({} as never), {
    ok: false,
    words: [],
  });
  // A missing adapter is also a no-op, not a throw.
  assert.deepEqual(await createClipboardPaste(undefined)(), {
    ok: false,
    words: [],
  });
});
