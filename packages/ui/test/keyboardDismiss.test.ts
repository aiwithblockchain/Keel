import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  INTERACTIVE_SELECTOR,
  isEditableFacts,
  shouldDismissKeyboard,
} from "../src/keyboardDismiss.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const dismiss = source("../src/keyboardDismiss.ts");
const keelApp = source("../src/KeelApp.tsx");
const appTabs = source("../src/AppTabs.tsx");

test("a background tap dismisses the keyboard", () => {
  assert.equal(
    shouldDismissKeyboard({
      activeEditable: true,
      targetInteractive: false,
    }),
    true,
  );
});

test("a button tap keeps the keyboard", () => {
  assert.equal(
    shouldDismissKeyboard({
      activeEditable: true,
      targetInteractive: true,
    }),
    false,
  );
});

test("a tap on an input keeps the keyboard", () => {
  assert.equal(
    shouldDismissKeyboard({
      activeEditable: true,
      targetInteractive: true,
    }),
    false,
  );
  assert.equal(isEditableFacts({ tagName: "INPUT", contentEditable: false }), true);
  assert.equal(
    isEditableFacts({ tagName: "TEXTAREA", contentEditable: false }),
    true,
  );
});

test("contenteditable counts as an editor", () => {
  assert.equal(isEditableFacts({ tagName: "DIV", contentEditable: true }), true);
  assert.equal(
    shouldDismissKeyboard({
      activeEditable: true,
      targetInteractive: false,
    }),
    true,
  );
  assert.equal(isEditableFacts({ tagName: "DIV", contentEditable: false }), false);
});

test("without a focused editor there is nothing to dismiss", () => {
  assert.equal(
    shouldDismissKeyboard({
      activeEditable: false,
      targetInteractive: false,
    }),
    false,
  );
});

test("the listener uses click in capture and blurs the active element", () => {
  assert.match(dismiss, /addEventListener\("click", onClick, true\)/);
  assert.match(dismiss, /removeEventListener\("click", onClick, true\)/);
  assert.doesNotMatch(dismiss, /"pointerdown"/);
  assert.match(dismiss, /doc\.activeElement/);
  assert.match(dismiss, /active\.blur\(\)/);
});

test("the interactive selector covers every control the shell renders", () => {
  for (const part of [
    "input",
    "textarea",
    "select",
    "button",
    "a",
    "label",
    '[role="button"]',
    '[contenteditable="true"]',
    "[data-keep-keyboard]",
  ]) {
    assert.ok(
      INTERACTIVE_SELECTOR.includes(part),
      `selector must cover ${part}`,
    );
  }
});

test("KeelApp installs the listener once for the app lifetime", () => {
  assert.match(
    keelApp,
    /import \{ dismissKeyboardOnBackgroundTap \} from "\.\/keyboardDismiss\.ts"/,
  );
  assert.match(
    keelApp,
    /useEffect\(\(\) => dismissKeyboardOnBackgroundTap\(\), \[\]\)/,
  );
});

test("AppTabs leaves keyboard handling to KeelApp", () => {
  assert.doesNotMatch(appTabs, /keyboardDismiss/);
});
