import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

import { STRINGS } from "../src/i18n.ts";
import { cancelsPreviewOnBack } from "../src/onboardingLifecycle.ts";
import { applyPasswordFix } from "../src/onboardingFinalize.ts";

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
  assert.match(doneActions, /onClick=\{\(\) => void finishOnboarding\(\)\}/);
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
    /if \(!nicknameCheck\.ok \|\| finishingRef\.current\) \{\s*return;\s*\}/,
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
  assert.match(finish, /if \(!nicknameCheck\.ok \|\| finishingRef\.current\) \{\s*return;\s*\}/);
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
    /if \(step === 2 \|\| step === 3 \|\| step === 4\) \{\s*goBack\(\);/,
  );
  const back = between(onboarding, "function goBack() {", "\n  }");
  assert.match(back, /if \(step === 4\) \{\s*setStep\(3\);\s*\}/);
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
    /if \(step === 2 \|\| step === 3 \|\| step === 4\) \{\s*goBack\(\);\s*return true;\s*\}/,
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
  assert.equal(en.done.nameEmptyHint, "Enter a name to start.");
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
  assert.equal(zh.done.nameEmptyHint, "输入名字后即可开始。");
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
  // Steps 2 (import / mnemonic / confirm), 3 and 4 each have one footer bar;
  // step 1 has none (no previous step).
  assert.equal((onboarding.match(/className="ob-actions"/g) ?? []).length, 5);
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
    '<span className="ob-step">{t.stepOf(step, 4)}</span>',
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
  const startButtonAt = doneActions.indexOf("finishOnboarding()");
  assert.ok(
    startHintAt > 0 && startHintAt < startButtonAt,
    "empty-name hint must precede the Start button",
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
