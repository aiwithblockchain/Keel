import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  INTERACTIVE_SELECTOR,
  isEditableFacts,
  pointInsideElement,
  shouldDismissKeyboard,
} from "../src/keyboardDismiss.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const dismiss = source("../src/keyboardDismiss.ts");
const lockScreen = source("../src/LockScreen.tsx");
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

test("a press on the editor keeps the keyboard when the click lands on a container", () => {
  // Lock screen: pointerdown focuses the password input, the opening keyboard
  // moves it, and the click resolves to DIV.lock-main. The press origin still
  // belongs to the editor.
  assert.equal(
    shouldDismissKeyboard({
      activeEditable: true,
      targetInteractive: false,
      pointerDownInteractive: true,
      clickInsideActiveEditor: false,
    }),
    false,
  );
});

test("a press and click on the background dismisses the keyboard", () => {
  assert.equal(
    shouldDismissKeyboard({
      activeEditable: true,
      targetInteractive: false,
      pointerDownInteractive: false,
      clickInsideActiveEditor: false,
    }),
    true,
  );
});

test("a click inside the focused editor keeps the keyboard", () => {
  const box = {
    getBoundingClientRect: () => ({
      left: 10,
      top: 20,
      right: 110,
      bottom: 60,
    }),
  } as unknown as Element;
  assert.equal(pointInsideElement(box, 50, 40), true);
  assert.equal(pointInsideElement(box, 5, 40), false);
  assert.equal(
    shouldDismissKeyboard({
      activeEditable: true,
      targetInteractive: false,
      pointerDownInteractive: false,
      clickInsideActiveEditor: true,
    }),
    false,
  );
});

test("the listener uses click in capture and blurs the active element", () => {
  assert.match(dismiss, /addEventListener\("click", onClick, true\)/);
  assert.match(dismiss, /removeEventListener\("click", onClick, true\)/);
  assert.match(dismiss, /addEventListener\("pointerdown", onPointerDown, true\)/);
  assert.match(dismiss, /addEventListener\("pointercancel", onPointerCancel, true\)/);
  assert.match(dismiss, /removeEventListener\("pointercancel", onPointerCancel, true\)/);
  assert.match(dismiss, /const onPointerCancel = \(\) => \{\s*pointerDown = null;/);
  assert.match(dismiss, /pointerDownInteractive/);
  assert.match(dismiss, /clickInsideActiveEditor/);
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

test("the lock screen unlock button keeps the password field focused", () => {
  assert.match(
    lockScreen,
    /onPointerDown=\{onUnlockPointerDown\}[\s\S]{0,160}onPointerUp=\{onUnlockPointerUp\}[\s\S]{0,160}onClick=\{onUnlockClick\}/,
    "cancelling pointerdown keeps the field focused; pointerup fires the unlock",
  );
  assert.match(
    lockScreen,
    /function onUnlockPointerDown[\s\S]{0,200}event\.preventDefault\(\)/,
    "preventing the button's focus keeps the IME and layout still for the first tap",
  );
  assert.match(lockScreen, /type="button"[\s\S]{0,120}disabled=\{busy\}/);
  assert.match(lockScreen, /\{busy \? copy\.unlocking : copy\.unlock\}/);
});

test("AppTabs leaves keyboard handling to KeelApp", () => {
  assert.doesNotMatch(appTabs, /keyboardDismiss/);
});
