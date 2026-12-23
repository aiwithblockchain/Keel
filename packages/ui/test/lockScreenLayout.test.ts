import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const lockScreen = readFileSync(
  new URL("../src/LockScreen.tsx", import.meta.url),
  "utf8",
);
const styles = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);
const i18n = readFileSync(new URL("../src/i18n.ts", import.meta.url), "utf8");

function cssBlock(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = styles.match(new RegExp(`${escaped} \\{([^}]*)\\}`));
  assert.ok(match, `missing CSS rule ${selector}`);
  return match[1];
}

test("lock screen centers the locked icon above the design-sized copy", () => {
  assert.match(
    lockScreen,
    /className="lock-top"[\s\S]{0,160}\{LOCK_ICON\}[\s\S]{0,160}className="lock-head"/,
  );
  assert.match(lockScreen, /locked-icon@2x\.png/);
  assert.match(lockScreen, /locked-icon@3x\.png/);
  const icon = cssBlock(".lock-icon");
  assert.match(icon, /width:\s*55px;/);
  assert.match(icon, /height:\s*92px;/);
  assert.match(cssBlock(".lock-head h1"), /font-size:\s*20px;/);
  assert.match(cssBlock(".lock-head .lede"), /font-size:\s*14px;/);
  assert.match(cssBlock(".lock-main"), /width:\s*min\(302px, 100%\);/);
});

test("lock screen form uses 48px controls with 6px corners and the focus ring", () => {
  const input = cssBlock(".lock-main input");
  assert.match(input, /height:\s*48px;/);
  assert.match(input, /border:\s*0;/);
  assert.match(input, /border-radius:\s*6px;/);
  assert.match(input, /text-align:\s*center;/);
  const button = cssBlock(".lock-main .primary");
  assert.match(button, /height:\s*48px;/);
  assert.match(button, /border-radius:\s*6px;/);
  assert.match(
    cssBlock(".lock-main input:focus"),
    /box-shadow:\s*0 0 0 1px var\(--lock-focus-ring\) inset;/,
  );
});

test("lock screen keeps its header visible when the keyboard shrinks the viewport", () => {
  assert.doesNotMatch(styles, /\.lock-screen:has\(input:focus\)/);
  const keyboardOpen = styles.match(
    /html\.keel-keyboard-open \.lock-screen \{([^}]*)\}/,
  );
  assert.ok(keyboardOpen);
  assert.match(keyboardOpen[1], /grid-template-rows:\s*auto auto minmax\(0, 1fr\);/);
  assert.match(keyboardOpen[1], /overflow-y:\s*auto;/);
});

test("zh-Hans lock copy matches the locked page design", () => {
  assert.match(i18n, /title: "Keel已被锁定"/);
  assert.match(i18n, /defaultLede: "输入密码以继续"/);
  assert.match(i18n, /passwordPlaceholder: "请输入密码"/);
});
