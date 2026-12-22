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
  const doneActions = between(
    onboarding,
    '{step === 4 ? (\n        <div className="ob-actions">',
    "\n      ) : null}",
  );
  assert.match(doneActions, /disabled=\{finishing\}/);
  assert.match(
    doneActions,
    /if \(!finishing && !finishingRef\.current\) \{\s*goBack\(\);\s*\}/,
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
  const completeAt = keel.indexOf("onComplete={() => {");
  assert.ok(completeAt > 0, "Onboarding onComplete prop exists");
  const complete = keel.slice(completeAt, keel.indexOf("}}", completeAt) + 2);
  const clearAt = complete.indexOf("onboardingCreatedRef.current = false;");
  const discardAt = complete.indexOf("discardOutbox();");
  const unlockAt = complete.indexOf('dispatch({ type: "explicit-unlock" });');
  assert.ok(
    clearAt >= 0 && clearAt < discardAt && discardAt < unlockAt,
    "Start clears the onboarding marker before discardOutbox and unlock",
  );
  // The erase reset, the duress-wipe reset and lock unlock clear the marker.
  const reset = between(keel, "function resetAfterErase() {", "\n  }");
  assert.match(reset, /onboardingCreatedRef\.current = false;/);
  assert.match(
    keel,
    /onResetToOnboarding=\{\(\) => \{[\s\S]{0,220}onboardingCreatedRef\.current = false;[\s\S]{0,260}dispatch\(\{ type: "status", state: "uninitialized" \}\);/,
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
  assert.match(
    doneActions,
    /className=\{`ghost\$\{finishing \? " disabled" : ""\}`\}/,
  );
  assert.match(doneActions, /disabled=\{finishing\}/);
  assert.match(doneActions, /aria-disabled=\{finishing \? true : undefined\}/);
  assert.match(
    doneActions,
    /if \(!finishing && !finishingRef\.current\) \{\s*goBack\(\);\s*\}/,
  );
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
  assert.match(area, /style=\{\{ minHeight: 160 \}\}/);
  assert.doesNotMatch(area, /fontSize/);
  assert.match(area, /aria-invalid=\{error \? true : undefined\}/);
  assert.match(area, /"keel-import-helper keel-import-error"/);
  assert.match(area, /"keel-import-helper"/);
  assert.match(area, /setImportText\(event\.target\.value\);/);
  assert.match(area, /if \(error\) \{\s*setError\(""\);/);
  assert.match(branch, /copy\.importStep\.privacyNote/);
  assert.doesNotMatch(branch, /Paste/);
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

  // System back and every footer Back control share goBack.
  assert.match(
    onboarding,
    /if \(step === 2 \|\| step === 3 \|\| step === 4\) \{\s*goBack\(\);\s*return true;\s*\}/,
  );
  assert.equal((onboarding.match(/onClick=\{goBack\}/g) ?? []).length, 4);
  const doneActions = between(
    onboarding,
    '{step === 4 ? (\n        <div className="ob-actions">',
    "\n      ) : null}",
  );
  assert.match(
    doneActions,
    /if \(!finishing && !finishingRef\.current\) \{\s*goBack\(\);\s*\}/,
  );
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

test("Onboarding checks cellularData before showing the iOS network explanation", () => {
  assert.match(
    onboarding,
    /onboardingNetworkPromptAvailable\(platform\.kind, probe\)/,
  );
  const promptSetup = between(
    onboarding,
    "const networkPrompt = useMemo(() => {",
    "}, [core, platform]);",
  );
  assert.match(
    promptSetup,
    /createOnboardingNetworkPromptController\(\{\s*probe: \(\) => probe\.call\(core\),\s*readPermission: \(\) => platform\.getPermission\("cellularData"\),\s*\}\)/,
  );
  const finish = between(
    onboarding,
    "function finishNetworkEntry(",
    "\n  }\n\n  function queueNetworkEntry",
  );
  assert.match(finish, /if \(!mountedRef\.current \|\| entryGeneration !== generation\.current\)/);
  assert.match(finish, /if \(entry === "intro"\) \{\s*return;\s*\}/);
  assert.match(
    finish,
    /if \(pendingNetworkActionRef\.current === action\) \{\s*runPendingNetworkAction\(\);\s*\}/,
  );
  const queue = between(
    onboarding,
    "function queueNetworkEntry(action: () => void) {",
    "\n  }\n\n  function proceedToMode",
  );
  assert.match(queue, /if \(!networkPrompt\) \{\s*action\(\);\s*return;\s*\}/);
  assert.match(
    queue,
    /if \(networkPrompt\.getState\(\) === "intro"\) \{\s*pendingNetworkActionRef\.current = action;\s*return;\s*\}/,
  );
  assert.match(queue, /if \(pendingNetworkActionRef\.current\) \{\s*return;\s*\}/);
  assert.match(
    queue,
    /const entryGeneration = generation\.current;\s*pendingNetworkActionRef\.current = action;\s*void networkPrompt\.requestEntry\(\)\.then\(\s*\(entry\) => finishNetworkEntry\(action, entryGeneration, entry\),\s*\(\) => finishNetworkEntry\(action, entryGeneration, "proceed"\),\s*\);/,
  );
  const proceed = between(
    onboarding,
    "function proceedToMode(next: Mode) {",
    "\n  }\n\n  function choose",
  );
  assert.match(proceed, /queueNetworkEntry\(\(\) => void enterMode\(next\)\);/);
  assert.doesNotMatch(onboarding, /requestIntro/);
  const choose = between(
    onboarding,
    "function choose(next: Mode) {",
    "\n  }\n\n  // A successful acceptance",
  );
  assert.match(
    choose,
    /if \(!canEnterFlow\(consent\)\) \{[\s\S]*?setGateOpen\(true\);\s*return;\s*\}\s*proceedToMode\(next\);/,
  );
  const accept = between(
    onboarding,
    "async function acceptGate() {",
    "\n  }\n\n  function declineGate",
  );
  assert.match(accept, /if \(next\) \{\s*proceedToMode\(next\);\s*\}/);
  assert.doesNotMatch(accept, /enterMode\(/);
});

test("Onboarding Continue starts the probe without awaiting while Later enters locally without one", () => {
  const cont = between(
    onboarding,
    "function continueNetworkPrompt() {",
    "\n  }\n\n  function laterNetworkPrompt",
  );
  assert.match(
    cont,
    /if \(!networkPrompt \|\| networkPrompt\.getState\(\) !== "intro"\) \{\s*return;\s*\}/,
  );
  assert.match(
    cont,
    /networkPrompt\.continueFromIntro\(\);\s*runPendingNetworkAction\(\);/,
  );
  assert.doesNotMatch(cont, /await|networkProbe|continueFromIntro\(\).*await/);
  const later = between(
    onboarding,
    "function laterNetworkPrompt() {",
    "\n  }\n\n  function runPendingNetworkAction",
  );
  assert.match(
    later,
    /if \(!networkPrompt \|\| networkPrompt\.getState\(\) !== "intro"\) \{\s*return;\s*\}/,
  );
  assert.match(later, /networkPrompt\.later\(\);\s*runPendingNetworkAction\(\);/);
  assert.doesNotMatch(later, /networkProbe|continueFromIntro/);
  const effect = between(
    onboarding,
    "const sync = () => setNetworkPromptState",
    "}, [networkPrompt]);",
  );
  assert.match(effect, /networkPrompt\.subscribe\(sync\);/);
  assert.match(effect, /networkPrompt\.dispose\(\);/);
  assert.doesNotMatch(
    effect,
    /subscribeAppState|onAppState|requestEntry|requestIntro|continueFromIntro|\.retry\(|networkProbe/,
  );
  assert.doesNotMatch(
    onboarding,
    /retryNetworkPrompt|onRetry|onAppState|subscribeAppState\(\(state\)/,
  );
  assert.match(
    onboarding,
    /\{networkPrompt && showNetworkPrompt \? \(\s*<OnboardingNetworkPrompt\s+t=\{t\}\s+onContinue=\{continueNetworkPrompt\}\s+onLater=\{laterNetworkPrompt\}\s*\/>\s*\) : null\}/,
  );
});

test("the password-step fallback checks permission before local commit without touching the transaction", () => {
  const submit = between(
    onboarding,
    "async function submitPassword() {",
    "\n  }\n\n  function nicknameHelperText",
  );
  const addressAt = submit.indexOf("if (address) {");
  const gateAt = submit.indexOf(
    "if (networkPrompt && !submitGateBypassRef.current)",
  );
  const submitGenerationAt = submit.indexOf(
    "const submitGeneration = generation.current;",
  );
  const commitAt = submit.indexOf("await core.vaultCommit");
  const importAt = submit.indexOf("await core.vaultImport");
  assert.ok(addressAt >= 0 && addressAt < gateAt);
  assert.ok(
    gateAt < submitGenerationAt &&
      submitGenerationAt < commitAt &&
      submitGenerationAt < importAt,
  );
  assert.match(
    submit,
    /if \(networkPrompt && !submitGateBypassRef\.current\) \{\s*queueNetworkEntry\(\(\) => \{\s*submitGateBypassRef\.current = true;\s*try \{\s*void submitPassword\(\);\s*\} finally \{\s*submitGateBypassRef\.current = false;\s*\}\s*\}\);\s*return;\s*\}/,
  );
  assert.doesNotMatch(submit, /networkProbe|requestIntro/);
  assert.doesNotMatch(onboarding, /await\s+core\.networkProbe|core\.networkProbe\(\s*\)/);
});

test("onboarding Back buttons sit in the footer action bar as 44px ghost controls", () => {
  // Steps 2 (import / mnemonic / confirm), 3 and 4 each have one footer bar;
  // step 1 has none (no previous step).
  assert.equal((onboarding.match(/className="ob-actions"/g) ?? []).length, 5);
  assert.equal((onboarding.match(/\{t\.back\}/g) ?? []).length, 5);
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
  assert.match(actions, /border-top: 1px solid var\(--line\);/);
  const ghost = css.match(/\.ob-actions \.ghost \{[^}]*\}/)?.[0] ?? "";
  assert.match(ghost, /width: 100%;/);
  assert.match(ghost, /min-height: 44px;/);
  assert.match(ghost, /padding: 12px 16px;/);
});
