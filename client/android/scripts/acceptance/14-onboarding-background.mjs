// 14 — onboarding survives background; the import page stays under FLAG_SECURE.
//
// Covers the Android parity with iOS:
//   1. Import page: the plaintext phrase must not be capturable while the app
//      is on it, including from the recents snapshot after a background trip.
//   2. Create flow: copy the phrase, leave the app for >= 30 s, come back and
//      finish creating the vault with the same words.
//
// Requires an uninitialized vault. The scenario walks import first, goes back
// to step 1 (no vault written), then runs create once, so no pm clear is
// needed. Creating a new account is explicit-only: set
// KEEL_CREATE_DEVICE_ACCOUNT=1 when this device should receive its new
// per-device account (it refuses KEEL_DEVICE_MNEMONIC so a recorded seed is never
// overwritten). Set KEEL_SEED_RECORD_WAIT_MS>0 to pause on the word screen so
// the operator can record the seed; the script never prints or saves it.
// Set KEEL_ALLOW_CLEAR=1 to pm clear first when a vault already exists.
import {
  ACTIVITY,
  acceptOnboardingConsent,
  acceptPreUseNotice,
  adb,
  backgroundHome,
  clickOnboardingAction,
  connectApp,
  deviceNickname,
  explicitDeviceMnemonic,
  freshProcess,
  log,
  lumaOf,
  previewCreateMnemonic,
  registerSecretForRedaction,
  runScenario,
  saveScreenshot,
  secureWindowInfo,
  sleep,
  status,
  testPassword,
  readMnemonicKeyboard,
  typeMnemonicKeyboard,
  waitForResume,
  waitForSelector,
} from "./lib.mjs";

const BACKGROUND_MS = Number(process.env.KEEL_BACKGROUND_MS || 32_000);

// Keep the screen on for the whole background trip: a 30 s system timeout
// would otherwise blank it mid-test and make the recents evidence invalid.
let originalScreenTimeout = null;
process.on("exit", () => {
  if (originalScreenTimeout !== null) {
    try {
      adb(
        "shell",
        `settings put system screen_off_timeout ${originalScreenTimeout}`,
      );
    } catch {
      // Device may be gone; leave the setting as it is.
    }
  }
});

async function evalValue(conn, expression, timeoutMs = 15000) {
  return conn.evaluate(expression, timeoutMs);
}

async function ensureConn(conn) {
  try {
    await conn.evaluate("1");
    return conn;
  } catch {
    return connectApp({ foreground: false });
  }
}

async function setNativeValue(conn, selector, value) {
  return evalValue(
    conn,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { ok: false, reason: "missing ${selector}" };
      const proto = el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(
        el,
        ${JSON.stringify(value)},
      );
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return { ok: true, value: el.value };
    })()`,
  );
}

async function readWords(conn) {
  return evalValue(
    conn,
    `(() => [...document.querySelectorAll(".word-grid .word")]
      .map((el) => (el.textContent || "").replace(/^\\d+/, "")))()`,
  );
}

await runScenario("14-onboarding-background", async ({ dir, summary, step }) => {
  if (process.env.KEEL_ALLOW_CLEAR === "1") {
    adb("shell", `pm clear ${process.env.KEEL_PACKAGE || "com.huaxia.keel"}`);
  }

  originalScreenTimeout = adb(
    "shell",
    "settings get system screen_off_timeout",
  ).trim();
  adb("shell", "settings put system screen_off_timeout 600000");

  let conn = await freshProcess();
  const stepOne = await waitForSelector(conn, ".choice", 60000);
  step("onboarding step 1 is visible", true, stepOne, stepOne === true);
  const initial = await status(conn);
  step(
    "precondition: vault is uninitialized",
    "uninitialized",
    initial?.value?.state,
    initial?.ok === true && initial.value?.state === "uninitialized",
  );
  if (explicitDeviceMnemonic()) {
    throw new Error(
      "14 creates a brand-new UI seed/account and cannot reuse KEEL_DEVICE_MNEMONIC; " +
        "unset KEEL_DEVICE_MNEMONIC and set KEEL_CREATE_DEVICE_ACCOUNT=1 only when this device should get a new recorded seed.",
    );
  }
  if (process.env.KEEL_CREATE_DEVICE_ACCOUNT !== "1") {
    throw new Error(
      "14 creates a new per-device account through onboarding create UI; set " +
        "KEEL_CREATE_DEVICE_ACCOUNT=1 explicitly (never a default for existing recorded accounts).",
    );
  }

  // The import page needs a valid phrase. Generate a fresh one on this device
  // via the app's own create preview, leave without creating a vault, and keep
  // the phrase only in memory for the import-page checks below.
  const importPhrase = await previewCreateMnemonic(conn);
  const previewBack = await clickOnboardingAction(conn, "back");
  const backToStepOneFromPreview = await waitForSelector(conn, ".choice", 30000);
  step(
    "fresh create preview returns to step 1 without writing a vault",
    { stepOne: true, backClicked: true },
    { stepOne: backToStepOneFromPreview, backClicked: previewBack.ok === true },
    backToStepOneFromPreview === true && previewBack.ok === true,
  );

  // --- import page -------------------------------------------------------
  const consentReady = await acceptOnboardingConsent(conn);
  step("onboarding consent is ready", true, { consent: consentReady }, consentReady === true);
  await evalValue(conn, `document.querySelectorAll(".choice")[1].click()`);
  const importReady = await waitForSelector(conn, "#keel-import-words", 60000);
  step(
    "import step 2 shows the recovery phrase textarea",
    true,
    importReady,
    importReady === true,
  );

  const secureImport = secureWindowInfo();
  step(
    "import page holds FLAG_SECURE",
    true,
    { secure: secureImport.secure },
    secureImport.secure === true,
  );

  const typed = await typeMnemonicKeyboard(conn, importPhrase);
  const typedWords = typed?.ok === true ? await readMnemonicKeyboard(conn) : [];
  const typedMatches = typedWords.join(" ") === importPhrase;
  step(
    "the app-generated phrase is committed in the import textarea",
    { words: 12, matches: true },
    {
      typed: typed?.ok === true,
      reason: typed?.ok === true ? null : typed?.reason ?? null,
      helper: typed?.helper ?? null,
      words: typedWords.length,
      matches: typedMatches,
    },
    typed?.ok === true && typedMatches,
  );
  const importShot = saveScreenshot(dir, "01-import-page.png");
  summary.importPageLuma = importShot ? lumaOf(importShot) : null;

  backgroundHome();
  await sleep(BACKGROUND_MS);
  // Open the app switcher so a recents snapshot is actually produced.
  adb("shell", "input keyevent 187");
  await sleep(1500);
  const recentsShot = saveScreenshot(dir, "02-recents.png");
  summary.recentsLuma = recentsShot ? lumaOf(recentsShot) : null;
  summary.recentsScreenshot = recentsShot;
  summary.recentsScreenshotError = recentsShot
    ? null
    : "FLAG_SECURE refused capture";

  adb("shell", `am start -n ${ACTIVITY}`);
  await waitForResume(60000);
  await sleep(1200);
  conn = await ensureConn(conn);

  const secureAfter = secureWindowInfo();
  step(
    "import page keeps FLAG_SECURE after the background trip",
    true,
    { secure: secureAfter.secure },
    secureAfter.secure === true,
  );
  const keptWords = await readMnemonicKeyboard(conn);
  const kept = keptWords.join(" ");
  step(
    "the typed import phrase survives the background trip",
    { words: 12, same: true },
    { words: keptWords.length, same: kept === importPhrase },
    keptWords.length === 12 && kept === importPhrase,
  );

  // Back to step 1 without writing a vault via the header Back icon.
  await evalValue(
    conn,
    `(() => {
      const target = document.querySelector(".ob-top .icon-btn");
      if (!target) return { ok: false };
      target.click();
      return { ok: true, text: target.getAttribute("aria-label") || "" };
    })()`,
  );
  const backToStepOne = await waitForSelector(conn, ".choice", 30000);
  step(
    "back returns to the choice step",
    true,
    backToStepOne,
    backToStepOne === true,
  );

  // --- create flow -------------------------------------------------------
  const createConsentReady = await acceptOnboardingConsent(conn);
  step("consent remains accepted for create flow", true, { consent: createConsentReady }, createConsentReady === true);
  await evalValue(conn, `document.querySelectorAll(".choice")[0].click()`);
  const gridReady = await waitForSelector(conn, ".word-grid .word", 60000);
  step("the mnemonic grid renders", true, gridReady, gridReady === true);
  const wordsBefore = await readWords(conn);
  registerSecretForRedaction(wordsBefore.join(" "));
  const recordWaitMs = Number(process.env.KEEL_SEED_RECORD_WAIT_MS || 0);
  if (Number.isFinite(recordWaitMs) && recordWaitMs > 0) {
    log(
      `[14] record this device's new 12-word seed from the device screen now; ` +
        `continuing in ${Math.round(recordWaitMs / 1000)}s (script never prints/saves it).`,
    );
    await sleep(recordWaitMs);
  }
  step(
    "the preview shows twelve words",
    12,
    wordsBefore.length,
    wordsBefore.length === 12,
  );

  // Copy the phrase: this is the user action that used to break the flow.
  // Use a CDP mouse event for a trusted activation; Runtime.evaluate clicks
  // are refused by the clipboard path.
  const copyPoint = await evalValue(
    conn,
    `(() => {
      const rect = document.querySelector(".word-grid + .secondary")
        .getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`,
  );
  await conn.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: copyPoint.x,
    y: copyPoint.y,
    button: "left",
    clickCount: 1,
  });
  await conn.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: copyPoint.x,
    y: copyPoint.y,
    button: "left",
    clickCount: 1,
  });
  await sleep(700);
  const copyToast = await evalValue(
    conn,
    `(() => {
      const node = document.querySelector(".ob-toast");
      return node
        ? { text: node.textContent, failed: node.classList.contains("failed") }
        : null;
    })()`,
  );
  summary.copyToast = copyToast;
  step(
    "copying the phrase succeeds",
    { present: true, failed: false },
    copyToast,
    copyToast !== null && copyToast.failed === false,
  );

  const wordsShot = saveScreenshot(dir, "03-create-words.png");
  summary.createWordsLuma = wordsShot ? lumaOf(wordsShot) : null;

  backgroundHome();
  await sleep(BACKGROUND_MS);
  adb("shell", `am start -n ${ACTIVITY}`);
  await waitForResume(60000);
  await sleep(1200);
  conn = await ensureConn(conn);

  const wordsAfter = await readWords(conn);
  const sameWords =
    wordsAfter.length === wordsBefore.length &&
    wordsAfter.every((word, index) => word === wordsBefore[index]);
  summary.createWordsBeforeCount = wordsBefore.length;
  summary.createWordsAfterCount = wordsAfter.length;
  summary.createWordsSame = sameWords;
  step(
    "the same preview words come back after the background trip",
    { count: 12, same: true },
    { countBefore: wordsBefore.length, countAfter: wordsAfter.length, same: sameWords },
    wordsBefore.length === 12 && sameWords,
  );

  const secureCreate = secureWindowInfo();
  step(
    "the create preview keeps FLAG_SECURE after the trip",
    true,
    { secure: secureCreate.secure },
    secureCreate.secure === true,
  );

  // Written it down -> confirmation step.
  await evalValue(conn, `document.querySelector(".word-grid + .secondary + .space-8 + .primary").click()`);
  const confirmReady = await waitForSelector(conn, ".confirm-block", 30000);
  step(
    "confirmation renders",
    true,
    confirmReady,
    confirmReady === true,
  );

  // Pick the correct word in every confirmation block from the saved list.
  const picked = await evalValue(
    conn,
    `(() => {
      const words = ${JSON.stringify(wordsBefore)};
      const blocks = [...document.querySelectorAll(".confirm-block")];
      const result = [];
      for (const block of blocks) {
        const label = block.querySelector(".tiny")?.textContent || "";
        const match = label.match(/\\d+/);
        if (!match) return { ok: false, reason: "no index in " + label };
        const index = Number(match[0]) - 1;
        const target = words[index];
        const button = [...block.querySelectorAll(".confirm-row .word")]
          .find((candidate) => candidate.textContent.trim() === target);
        if (!button) return { ok: false, reason: "no option " + target };
        button.click();
        result.push({ index, word: target });
      }
      return { ok: true, result };
    })()`,
  );
  step(
    "every confirmation word is selectable from the surviving preview",
    true,
    picked,
    picked?.ok === true,
  );

  await sleep(400);
  const confirmState = await evalValue(
    conn,
    `(() => {
      const button = document.querySelector(".divider + .primary");
      return { found: !!button, disabled: !!button?.disabled };
    })()`,
  );
  step(
    "confirmation is complete",
    { found: true, disabled: false },
    confirmState,
    confirmState?.found === true && confirmState.disabled === false,
  );
  await evalValue(conn, `document.querySelector(".divider + .primary").click()`);
  const passwordReady = await waitForSelector(conn, "#keel-password", 30000);
  step(
    "password step renders",
    true,
    passwordReady,
    passwordReady === true,
  );

  await setNativeValue(conn, "#keel-password", testPassword());
  await setNativeValue(conn, "#keel-password2", testPassword());
  await sleep(250);
  await evalValue(conn, `document.querySelector(".ob-actions button.primary").click()`);

  const nicknameReady = await waitForSelector(conn, "#keel-nickname", 60000);
  const done = await waitForSelector(conn, ".identity-addr", 30000);
  const error = await evalValue(
    conn,
    `document.querySelector(".keel-error-hint")?.textContent ?? null`,
  );
  step(
    "the vault is created from the surviving preview",
    { done: true },
    { nicknameStep: nicknameReady, done, error },
    nicknameReady === true && done === true && error === null,
  );

  const st = await status(conn);
  step(
    "vault_status turns unlocked",
    "unlocked",
    st?.value?.state,
    st?.ok === true && st.value?.state === "unlocked",
  );

  // Onboarding finished: the secure window must be released.
  await sleep(800);
  const secureDone = secureWindowInfo();
  summary.secureAfterCreate = secureDone.secure;
  step(
    "FLAG_SECURE clears once the vault exists",
    false,
    { secure: secureDone.secure },
    secureDone.secure === false,
  );
  const doneShot = saveScreenshot(dir, "04-done.png");
  summary.doneLuma = doneShot ? lumaOf(doneShot) : null;

  // Done requires a nickname that identifies this platform/device account.
  await setNativeValue(conn, "#keel-nickname", deviceNickname());
  let nextClick = { ok: false, reason: "not clicked" };
  for (let i = 0; i < 50; i += 1) {
    nextClick = await clickOnboardingAction(conn, "primary");
    if (nextClick.ok) break;
    await sleep(120);
  }
  step(
    "Done Next is accepted with the per-device nickname",
    { clicked: true },
    { clicked: nextClick.ok === true, reason: nextClick.reason ?? null },
    nextClick.ok === true,
  );
  const noticeReady = await waitForSelector(conn, ".notice-ack", 30000);
  step("the pre-use notice step renders", true, noticeReady, noticeReady === true);
  const acked = await acceptPreUseNotice(conn);
  step(
    "the pre-use notice acknowledgment is accepted",
    true,
    acked,
    acked === true,
  );
  let startClick = { ok: false, reason: "not clicked" };
  for (let i = 0; i < 50; i += 1) {
    startClick = await clickOnboardingAction(conn, "primary");
    if (startClick.ok) break;
    await sleep(120);
  }
  step(
    "Get started is accepted after acknowledging the notice",
    { clicked: true },
    { clicked: startClick.ok === true, reason: startClick.reason ?? null },
    startClick.ok === true,
  );
  const homeReady = await waitForSelector(conn, ".chats, .home-placeholder", 30000);
  step("the flow lands on Home", true, homeReady, homeReady === true);
});
