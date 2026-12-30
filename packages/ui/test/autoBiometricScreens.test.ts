import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { STRINGS } from "../src/i18n.ts";

function source(path: string): string {
  return readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
}

function slice(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = text.indexOf(end, from + start.length);
  assert.ok(to > from, `${end} follows ${start}`);
  return text.slice(from, to);
}

const lock = source("LockScreen.tsx");
const ended = source("SessionEndedScreen.tsx");
const lockoutHook = source("useBiometricLockout.ts");
const autoHook = source("useAutoBiometricPrompt.ts");

test("lock screen auto-prompts only on soft lock with saved biometric policy", () => {
  assert.match(
    lock,
    /const canBiometric =\s*mode === "soft" &&\s*!bioInvalid &&\s*status\?\.biometricEnabled === true &&\s*status\.biometric === "available" &&\s*status\.strongBiometric &&\s*!status\.duressEnabled &&\s*typeof core\.vaultUnlockBiometric === "function";/,
  );
  const config = slice(
    lock,
    "const autoBiometric = useAutoBiometricPrompt({",
    "const { consume: consumeAutoAttempt, settle: settleAutoAttempt } =",
  );
  assert.match(
    config,
    /enabled:\s*mode === "soft" &&\s*canBiometric &&\s*!softPasswordFallback &&\s*!bioLockout\.active,/,
  );
  assert.match(config, /attemptKey: mode === "soft" \? "soft" : mode,/);
  assert.match(config, /store: softLockAttemptStore,/);
  assert.match(
    config,
    /onPrompt: \(attemptId\) => \{\s*pendingAutoAttemptRef\.current = attemptId;\s*unlockBiometric\(\);\s*\},/,
  );

  const failedBranch = slice(
    lock,
    '{mode === "failed" ? (',
    ') : mode === "soft" ? (',
  );
  assert.doesNotMatch(
    failedBranch,
    /vaultUnlockBiometric|unlockBiometric|retryBiometrics|biometricPrompting/,
  );
  const softStart = lock.indexOf(') : mode === "soft" ? (');
  const softEnd = lock.indexOf("\n      ) : (\n", softStart);
  assert.ok(softStart > 0 && softEnd > softStart);
  const softBranch = lock.slice(softStart, softEnd);
  const hardBranch = lock.slice(softEnd);
  for (const branch of [softBranch, hardBranch]) {
    assert.ok(branch.length > 0);
  }
  assert.doesNotMatch(
    hardBranch,
    /vaultUnlockBiometric|unlockBiometric|retryBiometrics|biometricPrompting/,
  );
  assert.match(hardBranch, /\{passwordField\}/);
  assert.match(hardBranch, /\{unlockButton\}/);
});

test("soft lock waits busy, then falls back to one local password form with retry", () => {
  const softStart = lock.indexOf(') : mode === "soft" ? (');
  const softEnd = lock.indexOf("\n      ) : (\n", softStart);
  assert.ok(softStart > 0 && softEnd > softStart);
  const softBranch = lock.slice(softStart, softEnd);
  const fallbackStart = softBranch.indexOf("{softPasswordFallback ? (");
  const waitingStart = softBranch.indexOf(") : (", fallbackStart);
  const fallback = softBranch.slice(fallbackStart, waitingStart);
  const waiting = softBranch.slice(waitingStart);

  assert.match(
    fallback,
    /\{passwordField\}[\s\S]*\{unlockButton\}[\s\S]*copy\.retryBiometrics/,
  );
  assert.match(
    fallback,
    /disabled=\{busy \|\| bioBusy \|\| bioLockout\.active\}/,
  );
  assert.match(
    fallback,
    /aria-busy=\{bioBusy \|\| undefined\}[\s\S]*bioBusy\s*\?\s*copy\.biometricPrompting\s*:\s*copy\.retryBiometrics/,
  );
  assert.doesNotMatch(fallback, /copy\.usePassword/);
  assert.doesNotMatch(fallback, /onUsePassword/);

  assert.match(
    waiting,
    /className="primary disabled"[\s\S]*disabled[\s\S]*aria-busy=\{true\}[\s\S]*copy\.biometricPrompting/,
  );
  assert.match(
    waiting,
    /onClick=\{usePasswordFallback\}[\s\S]*copy\.usePassword/,
  );
  assert.doesNotMatch(waiting, /PasswordInput|passwordField|unlockButton/);

  const fallbackFn = slice(
    lock,
    "function usePasswordFallback() {",
    "function retryLock() {",
  );
  assert.match(fallbackFn, /consumeAutoAttempt\(\);/);
  assert.match(fallbackFn, /setShowPassword\(true\);/);
  assert.doesNotMatch(
    fallbackFn,
    /onUsePassword|vaultUnlock|onUnlocked|onResetToOnboarding/,
  );
  // The old ghost -> harden path is gone: onUsePassword remains only for a
  // dead biometric wrap, never for the password fallback button.
  assert.equal((lock.match(/onUsePassword\(\)/g) ?? []).length, 1);
  const keyInvalidated = slice(
    lock,
    'if (code === "BIOMETRIC_KEY_INVALIDATED") {',
    'if (code === "BIOMETRIC_LOCKOUT") {',
  );
  assert.match(
    keyInvalidated,
    /setError\(copy\.biometricFailed\);\s*onUsePassword\(\);/,
  );
  assert.match(
    lock,
    /softPasswordFallback && bioInvalid \? \(\s*<p className="lede bio-note">\{copy\.bioInvalidated\}<\/p>/,
  );
  assert.match(lock, /softPasswordFallback\s*\?\s*copy\.defaultLede/);
  assert.match(
    lock,
    /softPasswordFallback\s*\?\s*copy\.defaultLede\s*:\s*status === null \|\| canBiometric\s*\?\s*copy\.softLede\s*:\s*copy\.softUnavailable/,
  );
});

test("lock screen biometric results fail closed and keep retryable background cancels", () => {
  const fn = slice(
    lock,
    "function unlockBiometric() {",
    "function usePasswordFallback() {",
  );
  assert.match(fn, /const autoAttemptId = pendingAutoAttemptRef\.current;\s*pendingAutoAttemptRef\.current = null;/);
  assert.match(fn, /const runUnlock = core\.vaultUnlockBiometric\.bind\(core\);/);
  assert.match(
    fn,
    /const outcome: AutoBiometricOutcome =\s*next\.state === "unlocked"\s*\?\s*"unlocked"\s*:\s*next\.state === "uninitialized"\s*\?\s*"uninitialized"\s*:\s*"failed";/,
  );
  assert.match(fn, /next\.state === "unlocked"[\s\S]*clearSoftLockAttempt\(\);\s*onUnlocked\(\);/);
  const success = slice(
    fn,
    'if (next.state === "unlocked") {',
    'if (next.state === "uninitialized") {',
  );
  assert.doesNotMatch(success, /setShowPassword|biometricFailed|focusPassword|setError/);
  assert.match(success, /clearSoftLockAttempt\(\);\s*onUnlocked\(\);\s*return;/);
  assert.match(
    fn,
    /next\.state === "uninitialized"[\s\S]*clearSoftLockAttempt\(\);\s*onResetToOnboarding\(\);/,
  );
  assert.match(
    fn,
    /setError\(copy\.biometricFailed\);\s*setShowPassword\(true\);\s*focusPassword\(\);/,
  );
  // Only the unlocked branch may call onUnlocked; uninitialized goes to reset.
  assert.equal((fn.match(/onUnlocked\(\)/g) ?? []).length, 1);
  assert.equal((fn.match(/onResetToOnboarding\(\)/g) ?? []).length, 1);
  const cancelled = slice(
    fn,
    'if (code === "BIOMETRIC_CANCELLED") {',
    'if (code === "BIOMETRIC_KEY_INVALIDATED") {',
  );
  assert.match(
    cancelled,
    /if \(decision === "retryable"\) \{[\s\S]*?return;[\s\S]*?\}\s*setError\(""\);\s*setShowPassword\(true\);\s*focusPassword\(\);/,
  );
  assert.doesNotMatch(cancelled, /biometricFailed|setBioSuppressed/);
  const lockout = slice(
    fn,
    'if (code === "BIOMETRIC_LOCKOUT") {',
    "setError(copy.biometricFailed);\n        setShowPassword(true);",
  );
  assert.match(
    lockout,
    /bioLockout\.start\(failure\?\.retryAfterMs \?\? 30_000\);\s*setError\(""\);\s*setShowPassword\(true\);\s*focusPassword\(\);/,
  );
  assert.match(lock, /copy\.biometricLockout\(bioLockout\.remainingSeconds\)/);
  // Attempt invalidation happens before any UI write on a stale result.
  assert.match(
    fn,
    /decision =[\s\S]*?settleAutoAttempt[\s\S]*?if \(\s*!mountedRef\.current \|\|\s*activeOperationRef\.current !== token \|\|\s*decision === "stale"\s*\) \{\s*return;\s*\}/,
  );
});

test("lock screen password/biometric operations are mutually exclusive and stale-safe", () => {
  const password = slice(lock, "function unlock() {", "function unlockBiometric() {");
  const biometric = slice(lock, "function unlockBiometric() {", "function usePasswordFallback() {");
  assert.match(lock, /function interactionBusy\(\) \{\s*return busyRef\.current \|\| bioInFlightTokenRef\.current !== 0;\s*\}/);
  assert.match(password, /if \(interactionBusy\(\) \|\| busy \|\| bioBusy\) \{\s*return;\s*\}/);
  assert.match(
    biometric,
    /if \(\s*interactionBusy\(\) \|\|\s*!canBiometric \|\|\s*bioLockout\.active \|\|\s*!core\.vaultUnlockBiometric\s*\) \{/,
  );
  // A rejected manual/automatic call during lockout or without policy must
  // still retire its automatic attempt instead of leaving it pending.
  const guard = slice(biometric, "function unlockBiometric() {", "const runUnlock =");
  assert.match(
    guard,
    /if \(autoAttemptId !== null\) \{\s*settleAutoAttempt\(autoAttemptId, "failed"\);\s*\}/,
  );
  assert.match(lock, /function onUnlockPointerDown[\s\S]*?if \(interactionBusy\(\)\) \{\s*return;\s*\}/);
  assert.match(lock, /function onUnlockPointerUp[\s\S]*?if \(interactionBusy\(\)\) \{\s*unlockGesture\.current = null;\s*return;\s*\}/);
  assert.match(lock, /function onUnlockClick[\s\S]*?if \(interactionBusy\(\)\) \{\s*return;\s*\}/);
  assert.match(lock, /disabled=\{busy \|\| bioBusy\}/);
  assert.match(password, /if \(\s*!mountedRef\.current \|\|\s*activeOperationRef\.current !== token\s*\) \{\s*return;\s*\}/);
  assert.match(password, /\.finally\(\(\) => \{\s*if \(activeOperationRef\.current === token\) \{\s*busyRef\.current = false;/);
  assert.match(biometric, /if \(bioInFlightTokenRef\.current === token\) \{\s*bioInFlightTokenRef\.current = 0;/);
  assert.match(lock, /useEffect\(\(\) => \{\s*mountedRef\.current = true;\s*return \(\) => \{\s*mountedRef\.current = false;\s*activeOperationRef\.current \+= 1;\s*bioInFlightTokenRef\.current = 0;/);
  assert.match(
    lock,
    /if \(mode === "soft"\) \{\s*return;\s*\}\s*consumeAutoAttempt\(\);\s*clearSoftLockAttempt\(\);\s*activeOperationRef\.current \+= 1;\s*bioInFlightTokenRef\.current = 0;/,
  );
  assert.match(
    lock,
    /function usePasswordFallback\(\) \{\s*consumeAutoAttempt\(\);\s*pendingAutoAttemptRef\.current = null;\s*activeOperationRef\.current \+= 1;\s*bioInFlightTokenRef\.current = 0;/,
  );
});

test("lock screen focuses password only after falling back and disables retry during lockout", () => {
  const focusEffect = slice(
    lock,
    'if (mode !== "soft" || !softPasswordFallback || softFocusRef.current) {',
    "}, [mode, softPasswordFallback]);",
  );
  assert.match(focusEffect, /focusPassword\(\);/);
  assert.match(
    lock,
    /function focusPassword\(\) \{\s*const focus = \(\) => passwordInputRef\.current\?\.focus\(\);\s*if \(typeof requestAnimationFrame === "function"\) \{\s*requestAnimationFrame\(focus\);/,
  );
  assert.match(
    lock,
    /if \(mode !== "soft" \|\| !bioLockout\.active\) \{\s*return;\s*\}\s*consumeAutoAttempt\(\);\s*setShowPassword\(true\);/,
  );
  assert.match(
    lock,
    /copy\.biometricLockout\(bioLockout\.remainingSeconds\)/,
  );
  // No effect reacts to controller consumed state: a successful biometric
  // unlock unmounts the screen without flipping into the password fallback.
  assert.doesNotMatch(lock, /autoBiometric\.consumed/);
  const lockEffects = lock.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[[^\]]*\]\);/g) ?? [];
  const fallbackEffects = [...lockEffects].filter((effect) =>
    /setShowPassword\(true\)/.test(effect),
  );
  assert.equal(fallbackEffects.length, 2);
  assert.match(fallbackEffects[0], /mode !== "soft" \|\| status === null \|\| canBiometric/);
  assert.match(fallbackEffects[1], /mode !== "soft" \|\| !bioLockout\.active/);
  for (const effect of fallbackEffects) {
    assert.doesNotMatch(effect, /autoBiometric/);
  }
});

test("session ended auto-verifies only in the verify stage through the guarded function", () => {
  const config = slice(
    ended,
    "const autoBiometric = useAutoBiometricPrompt({",
    "const autoAttemptPending =",
  );
  assert.match(
    config,
    /enabled:\s*stage === "verify" &&\s*canBiometric &&\s*!rateLimitWaiting &&\s*!bioLockout\.active,/,
  );
  assert.match(
    config,
    /attemptKey: `\$\{getSessionInvalidationEpoch\(\)\}:\$\{verifyOpenSeq\}`/,
  );
  assert.match(
    config,
    /onPrompt: \(attemptId\) => \{\s*autoBiometricAttemptRef\.current = attemptId;\s*void verifyBiometric\(\);\s*\},/,
  );
  assert.doesNotMatch(
    config,
    /core\.|sessionLogin|beginRelogin|verifyPassword|networkEnable|vaultUnlock/,
  );
  const pending = slice(
    ended,
    "const autoAttemptPending =",
    "const { consume: consumeAutoAttempt, settle: settleAutoAttempt } =",
  );
  assert.match(
    pending,
    /stage === "verify" &&\s*canBiometric &&\s*!rateLimitWaiting &&\s*!bioLockout\.active &&\s*!autoBiometric\.consumed;/,
  );
  const openVerify = slice(
    ended,
    "function openVerify() {",
    "function openRelogin() {",
  );
  assert.match(
    openVerify,
    /autoBiometricAttemptRef\.current = null;\s*setVerifyOpenSeq\(\(seq\) => seq \+ 1\);/,
  );
  const verifyFn = slice(
    ended,
    "async function verifyBiometric() {",
    "const lockoutMessage =",
  );
  assert.match(
    verifyFn,
    /\(autoAttemptId === null && autoAttemptPending\)/,
  );
  assert.doesNotMatch(verifyFn, /sessionLogin|beginRelogin\([^)]*\);\s*\/\/ no|networkEnable/);
});

test("session ended verify keeps focus off the password until biometric settles", () => {
  const focus = slice(
    ended,
    "useDialogFocus(\n    stage !== \"gate\" && !reloginBusy,",
    ");\n\n  function focusPassword",
  );
  assert.match(
    focus,
    /stage === "verify"\s*\?\s*autoAttemptPending\s*\?\s*"#keel-session-ended-verify-title"\s*:\s*'input\[type="password"\]'\s*:\s*undefined/,
  );
  assert.match(
    ended,
    /<h2 id="keel-session-ended-verify-title" tabIndex=\{-1\}>/,
  );
  assert.match(
    ended,
    /if \(next !== ""\) \{\s*consumeAutoAttempt\(\);\s*\}/,
  );
  const cancelled = slice(
    ended,
    '} else if (code === "BIOMETRIC_CANCELLED") {',
    "      } else {",
  );
  assert.match(
    cancelled,
    /if \(decision === "retryable"\) \{[\s\S]*?return;[\s\S]*?\}\s*setVerifyError\(""\);\s*focusPassword\(\);/,
  );
  assert.doesNotMatch(cancelled, /biometricFailed|setBioSuppressed/);
  assert.match(
    ended,
    /if \(stage === "verify" && bioLockout\.active && !autoBiometric\.consumed\) \{\s*consumeAutoAttempt\(\);\s*\}/,
  );
});

test("session ended retry biometrics honors auto pending and lockout countdown", () => {
  const retryButton = slice(
    ended,
    "{canBiometric ? (",
    ") : null}\n                  <button",
  );
  assert.match(
    retryButton,
    /disabled=\{\s*verifyBusy \|\|\s*bioBusy \|\|\s*reloginBusy \|\|\s*autoAttemptPending \|\|\s*bioLockout\.active\s*\}/,
  );
  assert.match(
    retryButton,
    /aria-busy=\{bioBusy \|\| autoAttemptPending \|\| undefined\}/,
  );
  assert.match(
    retryButton,
    /bioBusy \|\| autoAttemptPending\s*\?\s*t\.lock\.biometricPrompting\s*:\s*t\.lock\.retryBiometrics/,
  );
  assert.match(
    retryButton,
    /autoBiometricAttemptRef\.current = null;\s*void verifyBiometric\(\);/,
  );
  assert.match(
    ended,
    /\{lockoutMessage \? \(\s*<p className="lock-error" role="alert">\s*\{lockoutMessage\}\s*<\/p>\s*\) : null\}/,
  );
  assert.match(
    lockoutHook,
    /remainingSeconds = Math\.ceil\(remainingMs \/ 1000\)/,
  );
  assert.match(lockoutHook, /Math\.max\(0, until - clock\)/);
});

test("new biometric copy exists in both locales and shares lock keys", () => {
  assert.equal(STRINGS.en.lock.biometricPrompting, "Verifying biometrics…");
  assert.equal(STRINGS["zh-Hans"].lock.biometricPrompting, "正在验证生物识别…");
  assert.equal(STRINGS.en.lock.retryBiometrics, "Retry biometrics");
  assert.equal(STRINGS["zh-Hans"].lock.retryBiometrics, "重试生物识别");
  assert.doesNotMatch(lock, /copy\.useBiometrics/);
  assert.doesNotMatch(ended, /copy\.useBiometrics/);
  assert.match(ended, /t\.lock\.biometricPrompting/);
  assert.match(ended, /t\.lock\.retryBiometrics/);
});

test("auto prompt hook wires foreground subscriptions and cleans them up", () => {
  assert.match(autoHook, /platform\.subscribeAppState\(\(\) =>/);
  assert.match(autoHook, /document\.addEventListener\("visibilitychange", onVisibility\)/);
  assert.match(
    autoHook,
    /return \(\) => \{\s*stopApp\(\);\s*if \(typeof document !== "undefined"\) \{\s*document\.removeEventListener\("visibilitychange", onVisibility\);\s*\}\s*controller\.detach\(\);\s*\};\s*\}, \[controller, platform\]\);/,
  );
  assert.match(
    autoHook,
    /useEffect\(\(\) => \{\s*controller\.configure\(enabled, attemptKey\);\s*controller\.refreshForeground\(\);\s*\}, \[controller, enabled, attemptKey\]\);/,
  );
  assert.doesNotMatch(autoHook, /\[controller, enabled, attemptKey, platform\]/);
  const configEffect = slice(
    autoHook,
    "useEffect(() => {\n    controller.configure(enabled, attemptKey);",
    "}, [controller, enabled, attemptKey]);",
  );
  assert.doesNotMatch(
    configEffect,
    /controller\.detach|controller\.attach|subscribeAppState|addEventListener/,
  );
  assert.match(
    autoHook,
    /if \(typeof requestAnimationFrame === "function"\) \{\s*const id = requestAnimationFrame\(check\);\s*return \(\) => cancelAnimationFrame\(id\);\s*\}\s*const id = setTimeout\(check, 0\);/,
  );
  assert.match(autoHook, /onChange: \(\) => setVersion\(\(version\) => version \+ 1\),/);
  assert.match(
    autoHook,
    /scheduleCheck: \(check\) =>/,
  );
  assert.match(
    lockoutHook,
    /const timer = setInterval\(tick, 1000\);\s*return \(\) => clearInterval\(timer\);/,
  );
});

test("session ended password and biometric verification never overlap", () => {
  const passwordFn = slice(
    ended,
    "async function verifyPassword() {",
    "async function verifyBiometric() {",
  );
  assert.match(
    passwordFn,
    /if \(\s*verifyInFlight\.current \|\|\s*bioInFlight\.current \|\|\s*reloginInFlight\.current\s*\) \{\s*return;\s*\}/,
  );
  const verifyFn = slice(
    ended,
    "async function verifyBiometric() {",
    "const lockoutMessage =",
  );
  assert.match(
    verifyFn,
    /if \(\s*bioInFlight\.current \|\|\s*verifyInFlight\.current \|\|\s*reloginInFlight\.current \|\|\s*!canBiometric \|\|\s*\(autoAttemptId === null && autoAttemptPending\)\s*\) \{/,
  );
  const input = slice(ended, "<PasswordInput", "/>");
  assert.match(input, /disabled=\{verifyBusy \|\| bioBusy\}/);
  assert.match(
    input,
    /if \(next !== ""\) \{\s*consumeAutoAttempt\(\);\s*\}/,
  );
  const onChange = slice(input, "onChange={(event) => {", "onKeyDown");
  assert.doesNotMatch(onChange, /autoAttemptPending/);
  assert.match(
    ended,
    /disabled=\{verifyBusy \|\| bioBusy \|\| reloginBusy\}\s*aria-busy=\{verifyBusy \|\| undefined\}/,
  );
  assert.match(
    ended,
    /disabled=\{\s*verifyBusy \|\|\s*bioBusy \|\|\s*reloginBusy \|\|\s*autoAttemptPending \|\|\s*bioLockout\.active\s*\}/,
  );
});

test("session ended typing consumes auto verification even before policy or cooldown", () => {
  const input = slice(ended, "<PasswordInput", "/>");
  assert.match(input, /if \(next !== ""\) \{\s*consumeAutoAttempt\(\);\s*\}/);
  assert.doesNotMatch(slice(input, "onChange={(event) => {", "onKeyDown"), /autoAttemptPending/);

  const passwordFn = slice(
    ended,
    "async function verifyPassword() {",
    "async function verifyBiometric() {",
  );
  const nonEmptySubmit = slice(
    passwordFn,
    "if (!password) {",
    "const attemptEpoch =",
  );
  assert.match(nonEmptySubmit, /consumeAutoAttempt\(\);/);

  // autoAttemptPending drives the initial H2 focus; once the password has
  // consumed the attempt (including while status was late or cooling down),
  // focus resolves to the password input rather than the H2.
  assert.match(
    ended,
    /const autoAttemptPending =\s*stage === "verify" &&\s*canBiometric &&\s*!rateLimitWaiting &&\s*!bioLockout\.active &&\s*!autoBiometric\.consumed;/,
  );
  assert.match(
    ended,
    /stage === "verify"\s*\?\s*autoAttemptPending\s*\?\s*"#keel-session-ended-verify-title"\s*:\s*'input\[type="password"\]'/,
  );
});

test("onboarding reset paths clear the persisted soft-lock attempt", () => {
  const app = source("KeelApp.tsx");
  const erase = slice(app, "function resetAfterErase() {", "\n  }");
  assert.match(erase, /clearAllOnWipe\(\);\s*clearSoftLockAttempt\(\);/);
  const duress = slice(
    app,
    "onResetToOnboarding={() => {",
    "onLockRetried",
  );
  assert.match(duress, /clearAllOnWipe\(\);\s*clearSoftLockAttempt\(\);/);
});
