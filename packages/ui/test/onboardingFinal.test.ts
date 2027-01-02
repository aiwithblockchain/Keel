import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { STRINGS } from "../src/i18n.ts";
import { cancelsPreviewOnBack } from "../src/onboardingLifecycle.ts";
import { applyPasswordFix } from "../src/onboardingFinalize.ts";

const TEST_DIR = fileURLToPath(new URL(".", import.meta.url));

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  assert.ok(from >= 0, `missing start ${start}`);
  const to = text.indexOf(end, from + start.length);
  assert.ok(to > from, `missing end ${end}`);
  return text.slice(from, to + end.length);
}

const onboarding = source("../src/Onboarding.tsx");
const account = source("../src/AccountPage.tsx");
const en = STRINGS.en.onboarding;
const zh = STRINGS["zh-Hans"].onboarding;

test("Done starts empty and validates the nickname through avatar.ts", () => {
  assert.match(onboarding, /const \[nickname, setNickname\] = useState\(""\)/);
  assert.doesNotMatch(onboarding, /useState\("alice"\)/);
  assert.match(onboarding, /import \{ validateNickname \} from "\.\/avatar\.ts"/);
  assert.match(onboarding, /const nicknameCheck = validateNickname\(nickname\)/);
  const done = between(onboarding, "{step === 4 ? (", "\n        ) : null}");
  assert.match(done, /\{copy\.done\.nameLabel\}/);
  assert.match(done, /aria-required="true"/);
  assert.match(
    done,
    /aria-describedby=\{\s*nicknameCheck\.reason === "empty"\s*\?\s*"keel-nickname-helper keel-start-hint"\s*:\s*"keel-nickname-helper"\s*\}/,
  );
  assert.match(done, /aria-invalid=\{nicknameBad \? true : undefined\}/);
  assert.match(done, /\{nicknameHelperText\(\)\}/);
  assert.match(done, /\{copy\.done\.avatarNote\}/);
  assert.doesNotMatch(done, /id="keel-start-hint"/);
  assert.doesNotMatch(done, /\{copy\.done\.nameEmptyHint\}/);
});

test("the Done helper explains too-long and forbidden names", () => {
  assert.match(
    onboarding,
    /const nicknameTooLong = nicknameCheck\.reason === "tooLong"/,
  );
  assert.match(
    onboarding,
    /const nicknameForbidden = nicknameCheck\.reason === "forbidden"/,
  );
  assert.match(
    onboarding,
    /const nicknameBad = nicknameTooLong \|\| nicknameForbidden/,
  );
  assert.match(
    onboarding,
    /if \(nicknameTooLong\) \{\s*return copy\.done\.nameTooLong;\s*\}/,
  );
  assert.match(
    onboarding,
    /if \(nicknameForbidden\) \{\s*return t\.profile\.nicknameInvalid;\s*\}/,
  );
  assert.match(onboarding, /return copy\.done\.nameHint;/);
  assert.match(
    onboarding,
    /className=\{`hint\$\{nicknameBad \? " bad" : ""\}`\}/,
  );
  assert.doesNotMatch(onboarding, /color: "var\(--signal\)"/);
  const doneActions = between(
    onboarding,
    '{step === 4 ? (\n        <div className="ob-actions">',
    "\n      ) : null}",
  );
  assert.match(
    doneActions,
    /className=\{`primary\$\{nicknameCheck\.ok && !finishing \? "" : " disabled"\}`\}/,
  );
  assert.match(doneActions, /disabled=\{!nicknameCheck\.ok \|\| finishing\}/);
  assert.match(
    doneActions,
    /aria-disabled=\{!nicknameCheck\.ok \|\| finishing \? true : undefined\}/,
  );
  // Step 4 only advances to the notice; the flow finishes from step 5.
  assert.match(doneActions, /onClick=\{continueToNotice\}/);
  assert.doesNotMatch(doneActions, /finishOnboarding/);
  assert.match(doneActions, /\{copy\.notice\.next\}/);
});

test("Start guards against a second tap while it is in flight", () => {
  assert.match(onboarding, /const finishingRef = useRef\(false\);/);
  assert.match(
    onboarding,
    /const \[finishing, setFinishing\] = useState\(false\);/,
  );
  const finish = between(
    onboarding,
    "async function finishOnboarding() {",
    "\n  }",
  );
  assert.match(
    finish,
    /if \(!nicknameCheck\.ok \|\| !noticeAck \|\| finishingRef\.current\) \{\s*return;\s*\}/,
  );
  assert.match(finish, /finishingRef\.current = true;\s*setFinishing\(true\);/);
  const guardAt = finish.indexOf("finishingRef.current = true;");
  const callAt = finish.indexOf("await core.profileSet");
  const completeAt = finish.indexOf("onComplete(address);");
  assert.ok(guardAt > 0 && guardAt < callAt && callAt < completeAt);
  // The guard is never reset: one tap produces one profileSet and one onComplete.
  assert.equal(finish.match(/finishingRef\.current = false/g), null);
});

test("Return and Done Back are blocked while Start is in flight", () => {
  assert.match(
    onboarding,
    /if \(\s*busy \|\|\s*enterBusy \|\|\s*validating \|\|\s*validatingRef\.current \|\|\s*finishing \|\|\s*finishingRef\.current\s*\) \{\s*return true;\s*\}/,
  );
  assert.match(
    onboarding,
    /\}, \[platform, gateOpen, doc, step, busy, enterBusy, validating, finishing\]\);/,
  );
  const headerBack = between(
    onboarding,
    '<div className="ob-top">',
    '<div className="ob-brand">',
  );
  assert.match(headerBack, /className="icon-btn ob-back"/);
  assert.match(headerBack, /disabled=\{busy \|\| validating \|\| finishing\}/);
  assert.match(headerBack, /aria-disabled=\{finishing \? true : undefined\}/);
  assert.match(
    headerBack,
    /onClick=\{\(\) => \{\s*if \(!finishing && !finishingRef\.current\) \{\s*goBack\(\);\s*\}\s*\}\}/,
  );
});

test("Start saves the trimmed nickname best-effort before completing", () => {
  const finish = between(
    onboarding,
    "async function finishOnboarding() {",
    "\n  }",
  );
  assert.match(finish, /if \(!nicknameCheck\.ok \|\| !noticeAck \|\| finishingRef\.current\) \{\s*return;\s*\}/);
  assert.match(finish, /const trimmed = nickname\.trim\(\);/);
  assert.match(finish, /try \{\s*await core\.profileSet\(\{ nickname: trimmed \}\);\s*\} catch \{/);
  assert.match(finish, /onComplete\(address\);/);
});

test("Onboarding reports the first vault creation once for the Done step", () => {
  assert.match(onboarding, /onVaultCreated\?: \(\) => void;/);
  assert.match(onboarding, /onVaultCreated,/);
  const submit = between(
    onboarding,
    "async function submitPassword() {",
    "\n  }\n\n  function nicknameHelperText",
  );
  const success = between(submit, "setAddress(response.address);", "setStep(4);");
  assert.match(success, /setAddress\(response\.address\);\s*onVaultCreated\?\.\(\);/);
  // Only the initial commit/import reports creation; the Done->Back password
  // fix path does not report it again.
  assert.equal(onboarding.match(/onVaultCreated\?\.\(\)/g)?.length, 1);
  const fix = between(submit, "if (address) {", "const submitGeneration");
  assert.doesNotMatch(fix, /onVaultCreated/);
});

test("Done survives a foreground reconcile until Start, while reset clears the marker", () => {
  const keel = source("../src/KeelApp.tsx");
  assert.match(keel, /const onboardingCreatedRef = useRef\(false\);/);
  assert.match(
    keel,
    /onVaultCreated=\{\(\) => \{\s*onboardingCreatedRef\.current = true;\s*\}\}/,
  );
  // The status reconcile still applies the status snapshot, but does not
  // dispatch the unlocked state that would unmount Done into Chats.
  const reconcile = between(
    keel,
    "const reconcile = useCallback",
    "}, [core, applyVaultStatus, resetPromptForUninitialized]);",
  );
  assert.match(reconcile, /applyVaultStatus\(status\);/);
  // An explicitly uninitialized vault clears local prompt frequency state.
  assert.match(
    reconcile,
    /if \(status\.state === "uninitialized"\) \{\s*resetPromptForUninitialized\(\);\s*\}/,
  );
  assert.match(
    reconcile,
    /const stayOnDone =\s*onboardingCreatedRef\.current && status\.state === "unlocked";/,
  );
  assert.match(
    reconcile,
    /if \(!stayOnDone\) \{\s*dispatch\(\{ type: "status", state: status\.state \}\);\s*\}/,
  );
  // Only "unlocked" is suppressed: "locked" still dispatches to the LockScreen
  // (the app-locked event may be lost while the WebView is suspended) and
  // "uninitialized" still dispatches after an erase.
  assert.doesNotMatch(reconcile, /status\.state !== "uninitialized"/);
  assert.doesNotMatch(reconcile, /status\.state === "locked"/);
  assert.match(reconcile, /dispatch\(\{ type: "status", state: status\.state \}\);/);
  // Start clears the marker before discarding the outbox and unlocking, so
  // later status reconciles switch normally.
  const completeAt = keel.indexOf("onComplete={(address) => {");
  assert.ok(completeAt > 0, "Onboarding onComplete prop exists");
  const complete = keel.slice(completeAt, keel.indexOf("}}", completeAt) + 2);
  const clearAt = complete.indexOf("onboardingCreatedRef.current = false;");
  const pendingAt = complete.indexOf("writePermissionGuidePending(address);");
  const discardAt = complete.indexOf("discardOutbox();");
  const unlockAt = complete.indexOf('dispatch({ type: "explicit-unlock" });');
  assert.ok(
    clearAt >= 0 &&
      pendingAt > clearAt &&
      discardAt > pendingAt &&
      unlockAt > discardAt,
    "onComplete clears the onboarding marker, records the pending guide marker, discards the outbox and unlocks in order",
  );
  // The erase reset, the duress-wipe reset and lock unlock clear the marker.
  const reset = between(keel, "function resetAfterErase() {", "\n  }");
  assert.match(reset, /onboardingCreatedRef\.current = false;/);
  assert.match(reset, /permissionSetup\.setupCancel\(\);/);
  assert.match(reset, /clearPermissionGuideState\(\);/);
  const duressReset = between(
    keel,
    "onResetToOnboarding={() => {",
    "onLockRetried",
  );
  assert.match(duressReset, /onboardingCreatedRef\.current = false;/);
  assert.match(duressReset, /permissionSetup\.setupCancel\(\);/);
  assert.match(duressReset, /clearPermissionGuideState\(\);/);
  assert.match(
    duressReset,
    /dispatch\(\{ type: "status", state: "uninitialized" \}\);/,
  );
  assert.match(
    keel,
    /onUnlocked=\{\(\) => \{[\s\S]{0,220}onboardingCreatedRef\.current = false;[\s\S]{0,400}dispatch\(\{ type: "explicit-unlock" \}\);/,
  );
});

test("Done keeps Back to the password step with both fields intact", () => {
  assert.match(
    onboarding,
    /if \(step === 2 \|\| step === 3 \|\| step === 4 \|\| step === 5\) \{\s*goBack\(\);/,
  );
  const back = between(onboarding, "function goBack() {", "\n  }");
  assert.match(back, /if \(step === 4\) \{\s*setStep\(3\);\s*return;\s*\}/);
  // Once the vault exists, step 3's Back returns to Done instead of walking
  // back into create/import.
  const step3 = between(back, "if (step === 3) {", "\n    }");
  assert.match(step3, /if \(address\) \{\s*setStep\(4\);\s*return;\s*\}/);
  assert.match(step3, /setStep\(2\);/);
  assert.match(step3, /setPassword\(""\);\s*setPassword2\(""\);/);
  const doneBack = back.slice(back.indexOf("if (step === 4)"));
  assert.doesNotMatch(doneBack, /setPassword/);
  const doneActions = between(
    onboarding,
    '{step === 4 ? (\n        <div className="ob-actions">',
    "\n      ) : null}",
  );
  assert.doesNotMatch(doneActions, /\{t\.back\}|ghost/);
  // Continuing from the password step after Done's Back must not commit again:
  // unchanged returns at once; a new password goes through vaultChangePassword.
  const submit = between(
    onboarding,
    "async function submitPassword() {",
    "\n  }\n\n  function nicknameHelperText",
  );
  assert.match(
    submit,
    /if \(password === committedPasswordRef\.current\) \{\s*setError\(""\);\s*setStep\(4\);\s*return;\s*\}/,
  );
  assert.match(
    submit,
    /setBusy\(true\);\s*try \{\s*const result = await applyPasswordFix\(\s*core,\s*committedPasswordRef\.current,\s*password,\s*\);/,
  );
  assert.match(
    submit,
    /if \(result === "failed"\) \{\s*setError\(copy\.password\.failed\);\s*return;\s*\}/,
  );
  assert.match(
    submit,
    /if \(result === "changed"\) \{\s*committedPasswordRef\.current = password;\s*\}/,
  );
  assert.match(submit, /\} finally \{\s*setBusy\(false\);\s*\}/);
});

test("a successful submit keeps the password and import phrase until the branch is left", () => {
  assert.match(onboarding, /const committedPasswordRef = useRef\(""\)/);
  const submit = between(
    onboarding,
    "async function submitPassword() {",
    "\n  }\n\n  function nicknameHelperText",
  );
  const success = between(submit, "setAddress(response.address);", "setStep(4);");
  assert.match(success, /committedPasswordRef\.current = password;/);
  assert.doesNotMatch(success, /setPassword\(/);
  assert.doesNotMatch(success, /setPassword2\(/);
  assert.doesNotMatch(success, /setImportText\(/);
  const back = between(onboarding, "function goBack() {", "\n  }");
  const step3 = between(back, "if (step === 3) {", "\n    }");
  assert.match(step3, /setPassword\(""\);\s*setPassword2\(""\);/);
  assert.doesNotMatch(step3, /setImportText/);
  const step4 = between(back, "if (step === 4) {", "\n    }");
  assert.doesNotMatch(step4, /setPassword|setImportText/);
});

test("applyPasswordFix returns unchanged without calling the kernel", async () => {
  let calls = 0;
  const core = {
    async vaultChangePassword() {
      calls += 1;
      return {} as never;
    },
  };
  assert.equal(
    await applyPasswordFix(core, "11111111", "11111111"),
    "unchanged",
  );
  assert.equal(calls, 0);
});

test("applyPasswordFix changes a new password with the committed one as old", async () => {
  const calls: Array<{ oldPassword: string; newPassword: string }> = [];
  const core = {
    async vaultChangePassword(request: { oldPassword: string; newPassword: string }) {
      calls.push(request);
      return {} as never;
    },
  };
  assert.equal(
    await applyPasswordFix(core, "11111111", "22222222"),
    "changed",
  );
  assert.deepEqual(calls, [
    { oldPassword: "11111111", newPassword: "22222222" },
  ]);
});

test("applyPasswordFix fails closed on a rejection or a missing adapter", async () => {
  const failing = {
    async vaultChangePassword() {
      throw new Error("AUTH_FAILED");
    },
  };
  assert.equal(
    await applyPasswordFix(failing, "11111111", "22222222"),
    "failed",
  );
  assert.equal(await applyPasswordFix({}, "11111111", "22222222"), "failed");
  const finalize = source("../src/onboardingFinalize.ts");
  assert.match(
    finalize,
    /if \(typeof core\.vaultChangePassword !== "function"\) \{\s*return "failed";\s*\}/,
  );
});

test("the import step is a native textarea with no custom keyboard", () => {
  assert.ok(!onboarding.includes("MnemonicKeyboard"));
  assert.equal(
    existsSync(new URL("../src/MnemonicKeyboard.tsx", import.meta.url)),
    false,
  );
  const branch = between(
    onboarding,
    '{step === 2 && mode === "import" ? (',
    "\n        ) : null}",
  );
  const area = between(branch, "<textarea", "/>");
  assert.match(area, /id="keel-import-words"/);
  assert.match(area, /ref=\{importInputRef\}/);
  assert.match(area, /placeholder=\{copy\.importStep\.placeholder\}/);
  assert.match(area, /autoCapitalize="none"/);
  assert.match(area, /autoCorrect="off"/);
  assert.match(area, /spellCheck=\{false\}/);
  assert.match(area, /autoComplete="off"/);
  assert.match(area, /inputMode="text"/);
  assert.match(area, /rows=\{2\}/);
  assert.doesNotMatch(area, /minHeight: 160/);
  assert.doesNotMatch(area, /fontSize/);
  assert.match(area, /aria-invalid=\{error \? true : undefined\}/);
  assert.match(area, /"keel-import-helper keel-import-error"/);
  assert.match(area, /"keel-import-helper"/);
  assert.match(area, /setImportText\(event\.target\.value\);/);
  assert.match(area, /if \(error\) \{\s*setError\(""\);/);
  assert.match(branch, /copy\.importStep\.privacyNote/);
  assert.doesNotMatch(branch, /Paste/);
});

test("the import phrase textarea defaults to two lines, grows, and drops the focus ring", () => {
  const styles = source("../src/styles.css");
  assert.match(
    styles,
    /\.ob-content #keel-import-words \{\s*min-height: 0;\s*overflow: hidden;\s*\}/,
  );
  assert.match(
    styles,
    /\.ob-content #keel-import-words:focus \{\s*box-shadow: none;\s*\}/,
  );
  assert.match(
    onboarding,
    /useEffect\(\(\) => \{\s*const element = importInputRef\.current;\s*if \(!element\) \{\s*return;\s*\}\s*element\.style\.height = "auto";\s*element\.style\.height = `\$\{element\.scrollHeight\}px`;\s*\}, \[importText, step, mode\]\);/,
  );
});

test("the import helper follows the word count in three states", () => {
  assert.match(
    onboarding,
    /const importCount = splitWords\(importText\)\.length;/,
  );
  assert.match(
    onboarding,
    /const importCountOk = isAllowedWordCount\(importCount\);/,
  );
  assert.match(
    onboarding,
    /importCount === 0\s*\?\s*copy\.importStep\.wordsHelperEmpty\s*:\s*importCountOk\s*\?\s*copy\.importStep\.wordsHelperValid\(importCount\)\s*:\s*copy\.importStep\.wordsHelperInvalid\(importCount\)/,
  );
  assert.match(onboarding, /\{importHelper\}/);
  assert.match(
    onboarding,
    /className=\{`hint\$\{importCountOk \? " ok" : ""\}`\}/,
  );
  assert.doesNotMatch(onboarding, /color: "var\(--signal\)"/);
});

test("hint modifiers live in styles.css and the dead keyboard CSS is gone", () => {
  const styles = source("../src/styles.css");
  assert.match(
    styles,
    /\.hint\.ok,\s*\.hint\.bad\s*\{\s*color:\s*var\(--accent-ink\);\s*\}/,
  );
  assert.doesNotMatch(styles, /\.mn-/);
  assert.doesNotMatch(styles, /\.done-hint/);
});

test("the import errors validate locally, keep kernel copy, and refocus", () => {
  const validate = between(
    onboarding,
    "async function continueFromImport() {",
    "\n  }\n\n  async function submitPassword",
  );
  assert.match(
    validate,
    /if \(parsed\.length === 0\) \{\s*setError\(copy\.importStep\.emptyError\);\s*focusImportField\(\);\s*return;\s*\}/,
  );
  assert.match(
    validate,
    /if \(!isAllowedWordCount\(parsed\.length\)\) \{\s*setError\(copy\.importStep\.countError\(parsed\.length\)\);\s*focusImportField\(\);\s*return;\s*\}/,
  );
  assert.match(validate, /copy\.importStep\.wordListPositions\(positions\)/);
  assert.match(
    validate,
    /const positions = invalidWordPositions\(splitWords\(importText\)\);\s*setError\(\s*positions\.length > 0\s*\?\s*copy\.importStep\.wordListPositions\(positions\)\s*:\s*copy\.importStep\.wordList,?\s*\);/,
  );
  assert.match(validate, /copy\.importStep\.checksum/);
  assert.match(validate, /copy\.importStep\.invalidPhrase/);
  assert.match(
    validate,
    /if \(reason === "ok"\) \{\s*\/\/ Success hands off to the password step: drop the keyboard first\.\s*importInputRef\.current\?\.blur\(\);\s*setStep\(3\);/,
  );
  assert.ok(
    (validate.match(/focusImportField\(\);/g) ?? []).length >= 6,
    "every validation failure returns focus to the field",
  );
  assert.match(
    onboarding,
    /function focusImportField\(\): void \{\s*importInputRef\.current\?\.focus\(\);\s*requestAnimationFrame\(\(\) => importInputRef\.current\?\.focus\(\)\);\s*\}/,
  );
  const branch = between(
    onboarding,
    '{step === 2 && mode === "import" ? (',
    "\n        ) : null}",
  );
  assert.match(
    branch,
    /className="keel-error-hint"\s*id="keel-import-error"\s*role="alert"/,
  );
});

test("mnemonic confirmation Back returns to the words without retiring the preview", () => {
  const back = between(onboarding, "function goBack() {", "\n  }");
  const pre = back.slice(0, back.indexOf("if (step === 2) {"));
  assert.match(
    pre,
    /if \(cancelsPreviewOnBack\(step, mode, mnemonicSeen\)\) \{\s*void core\.vaultCancelPreview\(\)\.catch\(\(\) => undefined\);\s*\}/,
  );
  const step2 = between(back, "if (step === 2) {", "\n    }");
  const confirmBack = between(
    step2,
    'if (mode === "create" && mnemonicSeen) {',
    "\n      }",
  );
  assert.match(confirmBack, /setMnemonicSeen\(false\);/);
  assert.match(confirmBack, /return;/);
  assert.doesNotMatch(
    confirmBack,
    /setWords\(|setItems\(|setPicked\(|setStep\(|setMode\(|setImportText\(|vaultCancelPreview/,
  );
  // Backing out of the mnemonic view or the import step still clears and
  // returns to step 1.
  const leaveStep2 = step2.slice(
    step2.indexOf(confirmBack) + confirmBack.length,
  );
  assert.match(leaveStep2, /setStep\(1\);/);
  assert.match(leaveStep2, /setMode\(null\);/);
  assert.match(leaveStep2, /setWords\(\[\]\);/);
  assert.match(leaveStep2, /setItems\(\[\]\);/);
  assert.match(leaveStep2, /setPicked\(\{\}\);/);
  assert.match(leaveStep2, /setMnemonicSeen\(false\);/);
  assert.match(leaveStep2, /setImportText\(""\);/);

  assert.equal(cancelsPreviewOnBack(2, "create", false), true);
  assert.equal(cancelsPreviewOnBack(2, "create", true), false);
  assert.equal(cancelsPreviewOnBack(2, "import", false), false);

  // System back and the header back button share goBack.
  assert.match(
    onboarding,
    /if \(step === 2 \|\| step === 3 \|\| step === 4 \|\| step === 5\) \{\s*goBack\(\);\s*return true;\s*\}/,
  );
  const headerBack = between(
    onboarding,
    '<div className="ob-top">',
    '<div className="ob-brand">',
  );
  assert.match(headerBack, /goBack\(\);/);
  assert.equal((onboarding.match(/onClick=\{goBack\}/g) ?? []).length, 0);
});

test("leaving the import branch clears the text; step-3 Back keeps it", () => {
  const enter = between(onboarding, "async function enterMode(next: Mode) {", "\n  }");
  assert.match(enter, /setImportText\(""\);/);
  const back = between(onboarding, "function goBack() {", "\n  }");
  const step2 = between(back, "if (step === 2) {", "\n    }");
  assert.match(step2, /setImportText\(""\);/);
  const step3 = between(back, "if (step === 3) {", "\n    }");
  assert.doesNotMatch(step3, /setImportText/);
});

test("the new Done and import copy exists in both locales", () => {
  assert.equal(en.done.nameLabel, "Your name (required)");
  assert.equal(en.done.nameHint, "Contacts will see this name.");
  assert.equal(en.done.nameTooLong, "Use 24 characters or fewer.");
  assert.equal(en.done.nameEmptyHint, "Enter a name to continue.");
  assert.equal(
    en.done.avatarNote,
    "You can change your avatar later in Settings.",
  );
  assert.equal(en.importStep.lede, "Paste or type your recovery phrase.");
  assert.equal(en.importStep.placeholder, "abandon ability able …");
  assert.equal(en.importStep.wordsHelperEmpty, "12, 15, 18, 21 or 24 words");
  assert.equal(en.importStep.wordsHelperValid(12), "12 words ✓");
  assert.equal(
    en.importStep.wordsHelperInvalid(13),
    "13 words · 12, 15, 18, 21 or 24",
  );
  assert.equal(
    en.importStep.wordsHelperInvalid(1),
    "1 word · 12, 15, 18, 21 or 24",
  );
  assert.equal(en.importStep.emptyError, "Enter your recovery phrase.");
  assert.equal(
    en.importStep.wordListPositions([3, 7]),
    "Some words aren’t in the recovery phrase list (word 3, word 7). Check the spelling.",
  );
  assert.equal(
    en.importStep.wordListPositions([3]),
    "A word isn’t in the recovery phrase list (word 3). Check the spelling.",
  );
  assert.ok(en.importStep.wordList.length > 0, "generic fallback stays");
  assert.equal(
    en.importStep.countError(13),
    "You entered 13 words. Use 12, 15, 18, 21 or 24.",
  );
  assert.equal(
    en.importStep.countError(1),
    "You entered 1 word. Use 12, 15, 18, 21 or 24.",
  );
  assert.equal(
    en.importStep.privacyNote,
    "Your recovery phrase stays on this device.",
  );

  assert.equal(zh.done.nameLabel, "你的名字（必填）");
  assert.equal(zh.done.nameHint, "你的联系人会看到这个名字。");
  assert.equal(zh.done.nameTooLong, "昵称不能超过 24 个字符。");
  assert.equal(zh.done.nameEmptyHint, "输入名字后可继续。");
  assert.equal(zh.done.avatarNote, "头像之后可在设置里更换。");
  assert.equal(zh.importStep.lede, "粘贴或输入你的恢复短语。");
  assert.equal(zh.importStep.wordsHelperEmpty, "12、15、18、21 或 24 个词");
  assert.equal(zh.importStep.wordsHelperValid(12), "12 个词 ✓");
  assert.equal(
    zh.importStep.wordsHelperInvalid(13),
    "13 个词 · 12、15、18、21 或 24",
  );
  assert.equal(zh.importStep.emptyError, "请输入恢复短语。");
  assert.equal(
    zh.importStep.wordListPositions([3, 7]),
    "有词不在恢复短语词表中（第 3、7 个词），请检查拼写。",
  );
  assert.equal(
    zh.importStep.wordListPositions([3]),
    "有词不在恢复短语词表中（第 3 个词），请检查拼写。",
  );
  assert.ok(zh.importStep.countError(13).includes("13"));
  assert.ok(zh.importStep.privacyNote.length > 0);
});

test("an empty own nickname falls back to the shared peer title", () => {
  assert.match(
    account,
    /import \{ displayAddress, peerTitle \} from "\.\/chats\.ts"/,
  );
  assert.match(account, /\{peerTitle\(nickname \?\? undefined, address\)\}/);
  assert.doesNotMatch(account, /t\.settings\.account\.you/);
});

test("Onboarding performs no network checks or permission prompts during creation/import", () => {
  for (const banned of [
    "OnboardingNetworkPrompt",
    "onboardingNetworkPrompt",
    "createOnboardingNetworkPromptController",
    "networkPrompt",
    "queueNetworkEntry",
    "proceedToMode",
    "submitGateBypassRef",
    "cellularData",
    "networkProbe",
    "requestIntro",
    "subscribeAppState",
  ]) {
    assert.ok(!onboarding.includes(banned), `Onboarding still references ${banned}`);
  }
  const choose = between(
    onboarding,
    "function choose(next: Mode) {",
    "\n  }\n\n  // A successful acceptance",
  );
  assert.match(
    choose,
    /if \(!canEnterFlow\(consent\)\) \{[\s\S]*?setGateOpen\(true\);\s*return;\s*\}\s*void enterMode\(next\);/,
  );
  const accept = between(
    onboarding,
    "async function acceptGate() {",
    "\n  }\n\n  function declineGate",
  );
  assert.match(accept, /if \(next\) \{\s*void enterMode\(next\);\s*\}/);
  const submit = between(
    onboarding,
    "async function submitPassword() {",
    "\n  }\n\n  function nicknameHelperText",
  );
  const addressAt = submit.indexOf("if (address) {");
  const submitGenerationAt = submit.indexOf(
    "const submitGeneration = generation.current;",
  );
  const commitAt = submit.indexOf("await core.vaultCommit");
  const importAt = submit.indexOf("await core.vaultImport");
  assert.ok(
    addressAt >= 0 &&
      addressAt < submitGenerationAt &&
      submitGenerationAt < commitAt &&
      submitGenerationAt < importAt,
  );
  assert.doesNotMatch(submit, /networkPrompt|queueNetworkEntry|networkProbe|requestIntro/);
  assert.ok(!existsSync(new URL("../src/OnboardingNetworkPrompt.tsx", import.meta.url)));
  assert.ok(!existsSync(new URL("../src/onboardingNetworkPrompt.ts", import.meta.url)));
});

test("onboarding Back is a header-left icon button; footers carry only primary actions", () => {
  // Steps 2 (import / mnemonic / confirm), 3, 4 and 5 each have one footer
  // bar; step 1 has none (no previous step).
  assert.equal((onboarding.match(/className="ob-actions"/g) ?? []).length, 6);
  // The single Back label lives on the header icon button shown after step 1.
  assert.equal((onboarding.match(/\{t\.back\}/g) ?? []).length, 1);
  const header = between(
    onboarding,
    '<div className="ob-top">',
    '<div className="ob-brand">',
  );
  assert.match(header, /\{step > 1 \? \(/);
  assert.match(header, /className="icon-btn ob-back"/);
  assert.match(header, /aria-label=\{t\.back\}/);
  assert.match(header, /<BackIcon \/>/);
  assert.match(
    onboarding,
    /import \{ BackIcon \} from "\.\/NavIcons\.tsx";/,
  );
  // Progress bar sits directly below the nav row; the brand row comes after.
  const stepAt = onboarding.indexOf(
    '<span className="ob-step">{t.stepOf(step, 5)}</span>',
  );
  const barAt = onboarding.indexOf('<div className="ob-bar">');
  const brandAt = onboarding.indexOf('<div className="ob-brand">');
  assert.ok(
    stepAt > 0 && barAt > stepAt && brandAt > barAt,
    "progress bar sits between nav row and brand",
  );
  assert.match(
    onboarding.slice(barAt, brandAt),
    /<div className="progress">/,
  );
  assert.match(
    onboarding.slice(brandAt, brandAt + 200),
    /<span className="brand-mark">K<\/span>\s*<strong>\{t\.brand\}<\/strong>/,
  );
  assert.doesNotMatch(onboarding, /className=\{`ghost/);
  // The footer sits outside the scrolling content, one action area per step.
  const contentEnd = onboarding.indexOf("      {step === 2 && mode === \"import\" ? (\n        <div className=\"ob-actions\">");
  assert.ok(contentEnd > onboarding.indexOf("className={contentClass}"));
  assert.ok(contentEnd < onboarding.indexOf("{step === 4 ? (\n        <div className=\"ob-actions\">"));
  // The empty-name hint sits at the top of the fixed Done action bar, above
  // Start, and only renders while the nickname is empty.
  const doneActions = between(
    onboarding,
    '{step === 4 ? (\n        <div className="ob-actions">',
    "\n      ) : null}",
  );
  assert.match(
    doneActions,
    /\{nicknameCheck\.reason === "empty" \? \(\s*<p\s+className="hint"\s+id="keel-start-hint"[\s\S]*?\{copy\.done\.nameEmptyHint\}\s*<\/p>\s*\) : null\}/,
  );
  const startHintAt = doneActions.indexOf('id="keel-start-hint"');
  const startButtonAt = doneActions.indexOf("continueToNotice");
  assert.ok(
    startHintAt > 0 && startHintAt < startButtonAt,
    "empty-name hint must precede the Next button",
  );
  const css = source("../src/styles.css");
  const actions = css.match(/\.ob-actions \{[^}]*\}/)?.[0] ?? "";
  assert.match(actions, /flex-direction: column;/);
  assert.match(actions, /gap: 8px;/);
  assert.doesNotMatch(actions, /border-top:/);
  assert.doesNotMatch(css, /\.ob-actions \.ghost/);
  const headerBack = css.match(/\.ob-top \.icon-btn \{[^}]*\}/)?.[0] ?? "";
  assert.match(headerBack, /border: 0;/);
  assert.match(headerBack, /background: transparent;/);
  const headerSvg =
    css.match(/\.ob-top \.icon-btn svg \{[^}]*\}/)?.[0] ?? "";
  assert.match(headerSvg, /width: 24px;/);
  assert.match(headerSvg, /height: 24px;/);
  const top = css.match(/\.ob-top \{[^}]*\}/)?.[0] ?? "";
  assert.match(top, /min-height: 32px;/);
  const step = css.match(/\.ob-step \{[^}]*\}/)?.[0] ?? "";
  assert.match(step, /margin-left: auto;/);
  const brand = css.match(/\.ob-brand \{[^}]*\}/)?.[0] ?? "";
  assert.match(brand, /margin-bottom: 12px;/);
  assert.doesNotMatch(brand, /flex: 1;/);
  const bar = css.match(/\.ob-bar \{[^}]*\}/)?.[0] ?? "";
  assert.match(bar, /margin-bottom: 46px;/);
  const progress = css.match(/\.progress \{[^}]*\}/)?.[0] ?? "";
  assert.match(progress, /height: 1px;/);
});

const noticeEn = (STRINGS.en as typeof STRINGS.en).onboarding.notice;

test("step 5 notice copy matches the finalized zh/en text in both locales", () => {
  assert.equal(zh.done.title, "设置昵称");
  assert.equal(en.done.title, "Set your nickname");
  assert.equal(zh.notice.next, "下一步");
  assert.equal(en.notice.next, "Next");
  assert.equal(zh.notice.title, "开始前，请了解这 4 件事");
  assert.equal(en.notice.title, "Four things to know before you start");
  assert.equal(
    zh.notice.lede,
    "Keel 和常见的聊天软件不太一样。请花一点时间读完这 4 点。",
  );
  assert.equal(
    en.notice.lede,
    "Keel works differently from most chat apps. Take a moment to read these four points.",
  );
  assert.equal(zh.notice.ack, "我已阅读并了解以上 4 点");
  assert.equal(en.notice.ack, "I have read and understand these four points");
  assert.equal(
    zh.notice.hint,
    "接下来，Keel 会联网并请求通知权限，用于收发消息和提醒。",
  );
  assert.equal(
    en.notice.hint,
    "Next, Keel will connect to the network to send messages and ask for notification permission to alert you.",
  );
  assert.equal(zh.notice.cta, "我已了解，开始使用");
  assert.equal(en.notice.cta, "I understand — get started");
  assert.equal(zh.notice.scrollCue, "向下滚动查看全部 4 条 ↓");
  assert.equal(en.notice.scrollCue, "Scroll to see all four ↓");

  assert.deepEqual(
    [
      zh.notice.items.key.title,
      zh.notice.items.key.body,
      zh.notice.items.receipt.title,
      zh.notice.items.receipt.body,
      zh.notice.items.expiry.title,
      zh.notice.items.expiry.body,
      zh.notice.items.duress.title,
      zh.notice.items.duress.body,
    ],
    [
      "密钥只在你手里",
      "Keel 的消息是端到端加密的。恢复短语（相当于你的私钥）由你自己保管；一旦丢失，我们也无法帮你找回。",
      "收到即删，换设备不同步",
      "对方设备确认收到后，服务器会立即删除消息内容，不保存已收到的消息。换设备或重新导入账号后，不会同步历史聊天记录。",
      "7 天未接收，消息会被删除",
      "超过 7 天没有被接收的消息，服务器会删除，接收方再也收不到。开启通知，可提醒你及时接收。",
      "自毁密码清空本机 Keel 数据",
      "设置自毁密码后，在解锁界面输入它会静默清除本机全部 Keel 数据，包括本机账号，且无法撤销；之后需用恢复短语重新导入账号。",
    ],
  );
  assert.deepEqual(
    [
      noticeEn.items.key.title,
      noticeEn.items.key.body,
      noticeEn.items.receipt.title,
      noticeEn.items.receipt.body,
      noticeEn.items.expiry.title,
      noticeEn.items.expiry.body,
      noticeEn.items.duress.title,
      noticeEn.items.duress.body,
    ],
    [
      "Your key stays with you",
      "Messages are end-to-end encrypted. Your recovery phrase is effectively your private key — only you hold it. If you lose it, we can’t recover it for you.",
      "Deleted on receipt, no history on a new device",
      "Once the recipient’s device confirms receipt, the server immediately deletes the message content and keeps no copy of received messages. Switching devices or importing your account again won’t bring back your chat history.",
      "Unreceived after 7 days, deleted",
      "If a message isn’t received within 7 days, the server deletes it and the recipient will never get it. Turn on notifications so you’re alerted in time.",
      "Self-destruct password erases Keel data on this device",
      "If you turn on the self-destruct password, entering it on the unlock screen silently erases all Keel data on this device, including your local account. It can’t be undone — you’ll need your recovery phrase to import your account again.",
    ],
  );
});

test("notice copy keeps the finalized terminology and drops the retired words", () => {
  const strings = [
    zh.notice.title,
    zh.notice.lede,
    zh.notice.ack,
    zh.notice.hint,
    zh.notice.cta,
    zh.notice.next,
    zh.notice.scrollCue,
    ...Object.values(zh.notice.items).flatMap((item) => [item.title, item.body]),
  ];
  for (const text of strings) {
    assert.doesNotMatch(text, /点对点|助记词|自毁模式/);
  }
  assert.match(zh.notice.items.key.body, /端到端加密/);
  assert.match(zh.notice.items.key.body, /恢复短语（相当于你的私钥）/);
  assert.match(zh.notice.items.expiry.title, /删除/);
  assert.doesNotMatch(zh.notice.items.expiry.title, /销毁/);
  assert.match(zh.notice.items.duress.body, /无法撤销/);
  assert.match(zh.notice.items.duress.body, /恢复短语重新导入/);
  for (const text of Object.values(en.notice.items).flatMap((item) => [
    item.title,
    item.body,
  ])) {
    assert.ok(text.length > 0);
  }
  // The two UI-only 助记词 strings are unified to 恢复短语 in this batch.
  assert.match(STRINGS["zh-Hans"].settings.duressEnableNote, /恢复短语重建/);
  assert.doesNotMatch(STRINGS["zh-Hans"].settings.duressEnableNote, /助记词/);
  assert.ok(
    STRINGS["zh-Hans"].account.consequences.every(
      (line) => !line.includes("助记词"),
    ),
  );
});

test("step 5 renders the four notice cards in order as a semantic list", () => {
  const items = between(
    onboarding,
    "const NOTICE_ITEMS:",
    "\ntype ConfirmItem",
  );
  const keys = [...items.matchAll(/key: "([a-z]+)",/g)].map((m) => m[1]);
  assert.deepEqual(keys, ["key", "receipt", "expiry", "duress"]);
  assert.match(onboarding, /NOTICE_ITEMS\.map\(\(item\) => \(/);
  assert.match(
    onboarding,
    /<ul className="notice-list" role="list">\s*\{NOTICE_ITEMS\.map/,
  );
  assert.match(
    onboarding,
    /<li className="notice-card" key=\{item\.key\}>/,
  );
  assert.match(
    onboarding,
    /<span className="notice-icon" aria-hidden="true">\s*\{item\.icon\}\s*<\/span>/,
  );
  assert.match(
    onboarding,
    /<h2>\{copy\.notice\.items\[item\.key\]\.title\}<\/h2>\s*<p>\{copy\.notice\.items\[item\.key\]\.body\}<\/p>/,
  );
  assert.match(onboarding, /<h1 className="ob-title">\{copy\.notice\.title\}<\/h1>/);
  assert.match(onboarding, /<p className="ob-lede">\{copy\.notice\.lede\}<\/p>/);
  // Four inline line-art icons (one per notice), hidden from screen readers.
  assert.equal((items.match(/<svg/g) ?? []).length, 4);
  assert.equal((items.match(/strokeWidth="1\.7"/g) ?? []).length, 4);
});

test("the flow reaches step 5 only through the nickname step and finishes only after the ack", () => {
  assert.match(onboarding, /type Step = 1 \| 2 \| 3 \| 4 \| 5;/);
  assert.match(onboarding, /const \[noticeAck, setNoticeAck\] = useState\(false\);/);
  const next = between(onboarding, "function continueToNotice() {", "\n  }");
  assert.match(next, /if \(!nicknameCheck\.ok\) \{\s*return;\s*\}/);
  assert.match(next, /setError\(""\);/);
  assert.match(next, /setStep\(5\);/);
  assert.doesNotMatch(next, /onComplete|profileSet|finishOnboarding/);
  // The finish guard requires the ack, so a direct call cannot bypass step 5.
  const finish = between(
    onboarding,
    "async function finishOnboarding() {",
    "\n  }",
  );
  assert.match(
    finish,
    /if \(!nicknameCheck\.ok \|\| !noticeAck \|\| finishingRef\.current\) \{\s*return;\s*\}/,
  );
  const notice = between(
    onboarding,
    "export function OnboardingNotice({",
    "\n}\n",
  );
  assert.match(notice, /<p className="notice-hint">\{copy\.notice\.hint\}<\/p>/);
  assert.match(
    notice,
    /className=\{`consent notice-ack\$\{ack \? " on" : ""\}`\}/,
  );
  assert.match(notice, /aria-pressed=\{ack\}/);
  assert.match(notice, /aria-label=\{copy\.notice\.ack\}/);
  assert.match(notice, /onClick=\{onToggleAck\}/);
  assert.match(
    notice,
    /className=\{`primary\$\{ack && !finishing \? "" : " disabled"\}`\}/,
  );
  assert.match(notice, /disabled=\{!ack \|\| finishing\}/);
  assert.match(
    notice,
    /aria-disabled=\{!ack \|\| finishing \? true : undefined\}/,
  );
  assert.match(notice, /onClick=\{onFinish\}/);
  assert.match(notice, /\{copy\.notice\.cta\}/);
  // The step-5 branch wires the footer to the real state and finish path.
  assert.match(
    onboarding,
    /<OnboardingNotice\s+t=\{t\}\s+header=\{header\}\s+ack=\{noticeAck\}\s+canScroll=\{noticeCanScroll\}\s+finishing=\{finishing\}\s+scrollRef=\{noticeScrollRef\}\s+onToggleAck=\{\(\) => setNoticeAck\(\(value\) => !value\)\}\s+onFinish=\{\(\) => void finishOnboarding\(\)\}\s*\/>/,
  );
  // Acking is reversible (tap again unchecks) and starts unchecked: the only
  // two writes are the toggle and the reset on back.
  assert.equal((onboarding.match(/setNoticeAck\(/g) ?? []).length, 2);
});

test("back from step 5 returns to the nickname step and resets the ack", () => {
  const back = between(onboarding, "function goBack() {", "\n  }");
  assert.match(
    back,
    /if \(step === 5\) \{\s*setStep\(4\);\s*setNoticeAck\(false\);\s*\}/,
  );
  assert.match(
    onboarding,
    /if \(step === 2 \|\| step === 3 \|\| step === 4 \|\| step === 5\) \{\s*goBack\(\);\s*return true;\s*\}/,
  );
  assert.match(
    onboarding,
    /\}, \[platform, gateOpen, doc, step, busy, enterBusy, validating, finishing\]\);/,
  );
  // Steps are counted out of 5 and the compact scope is scoped to step 5 only.
  assert.match(onboarding, /<span className="ob-step">\{t\.stepOf\(step, 5\)\}<\/span>/);
  assert.match(
    onboarding,
    /<i style=\{\{ width: `\$\{Math\.round\(\(step \/ 5\) \* 100\)\}%` \}\} \/>/,
  );
  assert.match(
    onboarding,
    /<div className=\{step === 5 \? "page ob-notice" : "page"\}>/,
  );
  assert.match(onboarding, /<div className="ob-top">/);
  assert.ok(
    onboarding.indexOf('className={step === 5 ? "page ob-notice" : "page"}') >
      onboarding.indexOf('type Step = 1 | 2 | 3 | 4 | 5;'),
  );
});

test("the scroll cue tracks whether more cards sit below the fold", () => {
  assert.match(onboarding, /const \[noticeCanScroll, setNoticeCanScroll\] = useState\(false\);/);
  assert.match(onboarding, /const noticeScrollRef = useRef<HTMLDivElement \| null>\(null\);/);
  const effect = between(
    onboarding,
    "// Step 5: show the scroll cue",
    "\n  }, [step, t]);",
  );
  assert.match(effect, /if \(step !== 5\) \{\s*setNoticeCanScroll\(false\);\s*return;\s*\}/);
  assert.match(effect, /const element = noticeScrollRef\.current;/);
  assert.match(
    effect,
    /element\.scrollHeight - element\.scrollTop - element\.clientHeight > 2/,
  );
  assert.match(effect, /element\.addEventListener\("scroll", sync, \{ passive: true \}\);/);
  assert.match(effect, /window\.addEventListener\("resize", sync\);/);
  assert.match(effect, /new ResizeObserver\(sync\)/);
  // The container alone does not grow when the copy reflows; children are
  // observed too so a late height change re-syncs the cue.
  assert.match(effect, /observer\?\.observe\(element\);/);
  assert.match(
    effect,
    /for \(const child of Array\.from\(element\.children\)\) \{\s*observer\?\.observe\(child\);\s*\}/,
  );
  assert.match(effect, /observer\?\.disconnect\(\);/);
  assert.match(
    onboarding,
    /className=\{`content ob-content notice-scroll`\}\s*ref=\{scrollRef\}/,
  );
  assert.match(onboarding, /scrollRef=\{noticeScrollRef\}/);
  const cue = between(onboarding, "{canScroll ? (", "\n        ) : null}");
  assert.match(cue, /<div className="notice-fade" aria-hidden="true" \/>/);
  assert.match(
    cue,
    /<div className="notice-cue" aria-hidden="true">\s*\{copy\.notice\.scrollCue\}\s*<\/div>/,
  );
});

test("notice styles stay scoped to step 5 and leave steps 1–4 untouched", () => {
  const css = source("../src/styles.css");
  assert.match(css.match(/\.page\.ob-notice \.content \{([^}]*)\}/)![1], /padding: 12px 16px 6px;/);
  assert.match(css.match(/\.page\.ob-notice \.ob-top \{([^}]*)\}/)![1], /min-height: 28px;[\s\S]*margin-bottom: 4px;/);
  assert.match(css.match(/\.page\.ob-notice \.ob-bar \{([^}]*)\}/)![1], /margin-bottom: 10px;/);
  assert.match(css.match(/\.page\.ob-notice \.ob-brand \{([^}]*)\}/)![1], /gap: 9px;[\s\S]*margin-bottom: 10px;/);
  assert.match(css.match(/\.page\.ob-notice \.ob-brand \.brand-mark \{([^}]*)\}/)![1], /width: 24px;[\s\S]*height: 24px;[\s\S]*border-radius: 7px;[\s\S]*font-size: 13px;/);
  assert.match(css.match(/\.page\.ob-notice \.ob-brand strong \{([^}]*)\}/)![1], /font-size: 16px;/);
  assert.match(css.match(/\.page\.ob-notice \.ob-title \{([^}]*)\}/)![1], /font-size: 26px;[\s\S]*line-height: 1\.2;[\s\S]*margin-bottom: 4px;[\s\S]*text-wrap: balance;/);
  assert.match(css.match(/\.page\.ob-notice \.ob-lede \{([^}]*)\}/)![1], /font-size: 15px;[\s\S]*line-height: 1\.4;[\s\S]*margin-bottom: 10px;/);
  assert.match(css.match(/\.page\.ob-notice \.ob-actions \{([^}]*)\}/)![1], /gap: 6px;[\s\S]*padding: 8px 16px 16px;/);
  assert.match(css.match(/\.page\.ob-notice \.consent \{([^}]*)\}/)![1], /min-height: 44px;[\s\S]*padding: 10px 12px;[\s\S]*border-radius: 12px;[\s\S]*font-size: 14\.5px;[\s\S]*line-height: 1\.45;/);
  assert.match(css.match(/\.page\.ob-notice \.primary \{([^}]*)\}/)![1], /min-height: 44px;[\s\S]*padding: 12px 16px;[\s\S]*border-radius: 8px;[\s\S]*font-size: 16\.5px;/);
  // Cards and list.
  assert.match(css.match(/\.notice-list \{([^}]*)\}/)![1], /flex-direction: column;[\s\S]*gap: 8px;/);
  assert.match(css.match(/\.notice-card \{([^}]*)\}/)![1], /gap: 10px;[\s\S]*padding: 10px 12px;[\s\S]*background: var\(--surface\);[\s\S]*border: 1px solid var\(--line\);[\s\S]*border-radius: 14px;/);
  assert.match(css.match(/\.notice-icon \{([^}]*)\}/)![1], /width: 34px;[\s\S]*height: 34px;[\s\S]*border-radius: 10px;[\s\S]*background: var\(--accent-dim\);[\s\S]*border: 1px solid var\(--accent-border\);[\s\S]*color: var\(--accent-ink\);/);
  assert.match(css.match(/\.notice-copy h2 \{([^}]*)\}/)![1], /font-size: 15\.5px;[\s\S]*line-height: 1\.3;[\s\S]*font-weight: 600;/);
  assert.match(css.match(/\.notice-copy p \{([^}]*)\}/)![1], /font-size: 13\.5px;[\s\S]*line-height: 1\.45;[\s\S]*color: var\(--text-body\);/);
  // The shared step 1–4 rules keep their original values.
  assert.match(css.match(/\n\.ob-title \{([^}]*)\}/)![1], /font-size: 28px;/);
  assert.match(css.match(/\n\.ob-lede \{([^}]*)\}/)![1], /font-size: 17px;/);
  assert.match(css.match(/\n\.ob-bar \{([^}]*)\}/)![1], /margin-bottom: 46px;/);
  // Scroll affordance: thin scrollbar kept (never hidden) + fade + cue pill.
  assert.match(css.match(/\.notice-scroll-wrap \{([^}]*)\}/)![1], /position: relative;[\s\S]*flex: 1 1 auto;[\s\S]*min-height: 0;/);
  assert.match(css.match(/\.page\.ob-notice \.notice-scroll \{([^}]*)\}/)![1], /scrollbar-width: thin;/);
  assert.doesNotMatch(css, /scrollbar-width:\s*none/);
  assert.match(css.match(/\.notice-fade \{([^}]*)\}/)![1], /height: 26px;[\s\S]*pointer-events: none;[\s\S]*linear-gradient\(to bottom, transparent, var\(--bg\)\)/);
  assert.match(css.match(/\.notice-cue \{([^}]*)\}/)![1], /border-radius: 999px;[\s\S]*background: var\(--surface-2\);[\s\S]*color: var\(--text-muted\);[\s\S]*font-size: 11\.5px;/);
});

async function loadOnboardingNotice(): Promise<{
  OnboardingNotice: typeof import("../src/Onboarding.tsx").OnboardingNotice;
}> {
  const dir = mkdtempSync(join(TEST_DIR, ".tmp-onboarding-ui-"));
  const outfile = join(dir, "components.mjs");
  try {
    await build({
      stdin: {
        contents:
          'export { OnboardingNotice } from "../src/Onboarding.tsx";',
        resolveDir: TEST_DIR,
        loader: "ts",
      },
      outfile,
      bundle: true,
      format: "esm",
      platform: "node",
      logLevel: "silent",
      external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("OnboardingNotice SSR renders four cards, the ack checkbox and the guarded CTA", async () => {
  const { OnboardingNotice } = await loadOnboardingNotice();
  type NoticeProps = Parameters<typeof OnboardingNotice>[0];
  const render = (
    t: NoticeProps["t"],
    overrides: Partial<NoticeProps> = {},
  ): string =>
    renderToStaticMarkup(
      createElement(OnboardingNotice, {
        t,
        header: null,
        ack: false,
        canScroll: false,
        finishing: false,
        scrollRef: { current: null },
        onToggleAck() {},
        onFinish() {},
        ...overrides,
      }),
    );

  const zh = render(STRINGS["zh-Hans"]);
  assert.match(zh, /<ul class="notice-list" role="list">/);
  assert.equal((zh.match(/<li class="notice-card">/g) ?? []).length, 4);
  const order = [
    "密钥只在你手里",
    "收到即删，换设备不同步",
    "7 天未接收，消息会被删除",
    "自毁密码清空本机 Keel 数据",
  ].map((title) => zh.indexOf(`<h2>${title}</h2>`));
  assert.ok(order.every((index) => index > 0), "all four titles render");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "cards keep the design order");
  assert.equal((zh.match(/<span class="notice-icon" aria-hidden="true"><svg/g) ?? []).length, 4);
  assert.match(zh, /<h1 class="ob-title">开始前，请了解这 4 件事<\/h1>/);
  assert.match(zh, /<p class="ob-lede">Keel 和常见的聊天软件不太一样。请花一点时间读完这 4 点。<\/p>/);
  assert.match(zh, /<p class="notice-hint">接下来，Keel 会联网并请求通知权限，用于收发消息和提醒。<\/p>/);
  // Unchecked: empty box, aria-pressed false, CTA disabled and aria-disabled.
  const ackOff = zh.match(/<button[^>]*class="consent notice-ack"[^>]*>/)?.[0] ?? "";
  assert.match(ackOff, /aria-pressed="false"/);
  assert.match(ackOff, /aria-label="我已阅读并了解以上 4 点"/);
  assert.match(zh, /<span class="box" aria-hidden="true"><\/span>/);
  assert.doesNotMatch(zh, /✓/);
  const ctaOff = zh.match(/<button[^>]*class="primary disabled"[^>]*>/)?.[0] ?? "";
  assert.match(ctaOff, /disabled=""/);
  assert.match(ctaOff, /aria-disabled="true"/);
  assert.match(zh, />我已了解，开始使用<\/button>/);
  // No scroll affordance while everything fits.
  assert.doesNotMatch(zh, /notice-fade|notice-cue/);

  // Checked: tick, pressed, CTA usable.
  const ackOn = render(STRINGS["zh-Hans"], { ack: true });
  assert.match(ackOn, /class="consent notice-ack on"/);
  assert.match(ackOn, /aria-pressed="true"/);
  assert.match(ackOn, /<span class="box" aria-hidden="true">✓<\/span>/);
  const ctaOn = ackOn.match(/<button[^>]*class="primary"[^>]*>/)?.[0] ?? "";
  assert.doesNotMatch(ctaOn, /disabled/);
  assert.doesNotMatch(ctaOn, /aria-disabled/);

  // Finishing keeps the CTA disabled even after the ack.
  const finishing = render(STRINGS["zh-Hans"], { ack: true, finishing: true });
  const ctaFinishing =
    finishing.match(/<button[^>]*class="primary disabled"[^>]*>/)?.[0] ?? "";
  assert.match(ctaFinishing, /disabled=""/);
  assert.match(ctaFinishing, /aria-disabled="true"/);

  // Overflowing content shows the fade and the required text cue.
  const scrolling = render(STRINGS["zh-Hans"], { canScroll: true });
  assert.match(scrolling, /<div class="notice-fade" aria-hidden="true"><\/div>/);
  assert.match(
    scrolling,
    /<div class="notice-cue" aria-hidden="true">向下滚动查看全部 4 条 ↓<\/div>/,
  );

  // English renders the finalized copy and accessible names.
  const en = render(STRINGS.en);
  assert.match(en, /<h1 class="ob-title">Four things to know before you start<\/h1>/);
  assert.equal((en.match(/<li class="notice-card">/g) ?? []).length, 4);
  const enOrder = [
    "Your key stays with you",
    "Deleted on receipt, no history on a new device",
    "Unreceived after 7 days, deleted",
    "Self-destruct password erases Keel data on this device",
  ].map((title) => en.indexOf(`<h2>${title}</h2>`));
  assert.ok(enOrder.every((index) => index > 0), "all four English titles render");
  assert.match(
    en,
    /aria-label="I have read and understand these four points"/,
  );
  assert.match(en, />I understand — get started<\/button>/);
  assert.match(en, /Next, Keel will connect to the network to send messages and ask for notification permission to alert you\./);
  const enScrolling = render(STRINGS.en, { canScroll: true });
  assert.match(
    enScrolling,
    /<div class="notice-cue" aria-hidden="true">Scroll to see all four ↓<\/div>/,
  );
});
