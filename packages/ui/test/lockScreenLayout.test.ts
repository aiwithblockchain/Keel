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
  assert.match(cssBlock(".lock-head h1"), /font-size:\s*22px;/);
  assert.match(cssBlock(".lock-head .lede"), /font-size:\s*17px;/);
  assert.match(cssBlock(".lock-main"), /width:\s*min\(302px, 100%\);/);
});

test("lock screen builds on the global borderless 6px input and primary button", () => {
  const input = cssBlock(".lock-main input");
  assert.match(input, /height:\s*48px;/);
  assert.match(input, /padding:\s*0 16px;/);
  assert.match(input, /text-align:\s*left;/);
  assert.match(
    cssBlock(".lock-main .password-input > input"),
    /padding:\s*0 46px 0 16px;/,
  );
  assert.doesNotMatch(input, /border|border-radius|background/);
  assert.match(
    cssBlock(".lock-main input:focus"),
    /box-shadow:\s*0 0 0 1px var\(--lock-focus-ring\) inset;/,
  );
  const globalInput = cssBlock("input,\ntextarea");
  assert.match(globalInput, /border:\s*0;/);
  assert.match(globalInput, /border-radius:\s*6px;/);
  assert.match(globalInput, /background:\s*var\(--input-bg\);/);
  assert.match(
    cssBlock(':root[data-theme="light"]'),
    /--input-bg:\s*#EDEEEF;/,
  );
  const mediaFallback = styles.match(
    /:root\[data-appearance="on"\]:not\(\[data-theme\]\) \{([^}]*)\}/,
  );
  assert.ok(mediaFallback, "missing first-frame light fallback");
  assert.match(mediaFallback[1], /--input-bg:\s*#EDEEEF;/);
  assert.doesNotMatch(styles, /--lock-field-bg/);
  assert.doesNotMatch(styles, /\.lock-main\s+\.primary/);
  const button = cssBlock(".primary");
  assert.match(button, /border-radius:\s*6px;/);
  assert.match(button, /font-size:\s*17px;/);
  assert.match(button, /font-weight:\s*600;/);
  assert.match(button, /background:\s*var\(--accent\);/);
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

// The shared UI tests run under node:test without a DOM, so these are
// source-level assertions over the unlock() flow (same style as the layout
// checks above). They pin the order that previously flashed
// "Incorrect password." during a duress wipe.
function unlockBody(): string {
  const start = lockScreen.indexOf("function unlock() {");
  const end = lockScreen.indexOf("function unlockBiometric() {");
  assert.ok(start >= 0 && end > start, "unlock() source not found");
  return lockScreen.slice(start, end);
}

function unlockCatch(): string {
  const body = unlockBody();
  const start = body.indexOf(".catch((failure: CommandError) => {");
  const end = body.indexOf(".finally(() => {");
  assert.ok(start >= 0 && end > start, "unlock() catch/finally not found");
  return body.slice(start, end);
}

test("duress wipe on unlock returns to onboarding without flashing the wrong-password error", () => {
  const authFailed = unlockCatch();
  const statusAt = authFailed.indexOf(".vaultStatus()");
  const wrongAt = authFailed.indexOf("setError(copy.wrongPassword)");
  assert.ok(statusAt >= 0, "AUTH_FAILED must read the vault status");
  assert.ok(
    wrongAt > statusAt,
    "wrongPassword must not be set before the vault status settles",
  );
  assert.match(
    authFailed,
    /return core\s*\.vaultStatus\(\)\s*\.then\(\(status\) => \{\s*if \(\s*!mountedRef\.current \|\|\s*activeOperationRef\.current !== token\s*\) \{\s*return;\s*\}\s*if \(status\.state === "uninitialized"\) \{\s*clearSoftLockAttempt\(\);\s*onResetToOnboarding\(\);\s*\} else \{\s*setError\(copy\.wrongPassword\);/,
  );
});

test("a real wrong password still shows wrongPassword without resetting to onboarding", () => {
  const authFailed = unlockCatch();
  assert.match(
    authFailed,
    /\} else \{\s*setError\(copy\.wrongPassword\);\s*\}/,
  );
  // onResetToOnboarding is reachable only from the uninitialized branch.
  assert.equal((authFailed.match(/onResetToOnboarding\(\)/g) ?? []).length, 1);
  const resetAt = authFailed.indexOf("onResetToOnboarding()");
  const uninitializedAt = authFailed.indexOf('status.state === "uninitialized"');
  assert.ok(uninitializedAt >= 0 && uninitializedAt < resetAt);
});

test("an unreadable vault status fails closed to the wrong-password error", () => {
  const authFailed = unlockCatch();
  const statusChain = authFailed.slice(authFailed.indexOf(".vaultStatus()"));
  const statusCatchAt = statusChain.indexOf(".catch(() => {");
  assert.ok(statusCatchAt >= 0, "vaultStatus rejection must be handled");
  const statusCatch = statusChain.slice(statusCatchAt);
  assert.match(statusCatch, /setError\(copy\.wrongPassword\);/);
  assert.doesNotMatch(statusCatch, /onResetToOnboarding/);
});

test("unlock keeps busy through the status read and skips it for other failures", () => {
  const body = unlockBody();
  assert.equal((body.match(/\.vaultStatus\(\)/g) ?? []).length, 1);
  assert.match(
    body,
    /if \(failure\?\.code !== "AUTH_FAILED"\) \{\s*setError\(copy\.failed\);\s*return;\s*\}/,
  );
  const authFailedAt = body.indexOf('failure?.code !== "AUTH_FAILED"');
  assert.ok(authFailedAt >= 0 && authFailedAt < body.indexOf(".vaultStatus()"));
  const authFailed = unlockCatch();
  assert.match(authFailed, /return core\s*\.vaultStatus\(\)/);
  assert.doesNotMatch(authFailed, /setBusy\(false\)/);
  assert.match(
    body,
    /\.finally\(\(\) => \{\s*if \(activeOperationRef\.current === token\) \{\s*busyRef\.current = false;\s*if \(mountedRef\.current\) \{\s*setBusy\(false\);\s*\}\s*\}\s*\}\);/,
  );
});
