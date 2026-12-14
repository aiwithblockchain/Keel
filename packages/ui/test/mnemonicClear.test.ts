import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  clearKeyboardState,
  keyboardText,
  matchCandidates,
} from "../src/bip39.ts";
import { STRINGS } from "../src/i18n.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const keyboard = source("../src/MnemonicKeyboard.tsx");

test("clearing returns the keyboard to its empty initial state", () => {
  const empty = clearKeyboardState();
  assert.deepEqual(empty, { words: [], prefix: "" });
  // The single onChange source sees exactly the empty phrase…
  assert.equal(keyboardText(empty), "");
  // …and no live prefix means no candidates, i.e. the initial key state.
  assert.deepEqual(matchCandidates(empty.prefix), []);
});

test("Clear resets the three states and keeps the one sync source", () => {
  assert.match(
    keyboard,
    /function clearAll\(\) \{[\s\S]*?clearKeyboardState\(\)[\s\S]*?setWords\(empty\.words\);[\s\S]*?setPrefix\(empty\.prefix\);[\s\S]*?setNotice\(""\);/,
  );
  // No second state source: the effect still feeds onChange.
  assert.match(keyboard, /onChange\(keyboardText\(\{ words, prefix \}\)\)/);
  // Hidden at the empty state instead of offering a dead tap.
  assert.match(keyboard, /\{counted > 0 \? \(/);
  assert.match(keyboard, /mn-clear/);
});

test("the keyboard still renders no text field and never focuses", () => {
  assert.ok(!keyboard.includes("<input"));
  assert.ok(!keyboard.includes("<textarea"));
  assert.ok(!keyboard.includes(".focus("));
});

test("the Clear label exists in both locales", () => {
  assert.equal(STRINGS.en.onboarding.importStep.clear, "Clear");
  assert.equal(STRINGS["zh-Hans"].onboarding.importStep.clear, "清空");
});
