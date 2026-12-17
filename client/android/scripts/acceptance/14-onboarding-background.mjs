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
// needed. Set KEEL_ALLOW_CLEAR=1 to pm clear first when a vault already exists.
import { createHash } from "node:crypto";

import {
  ACTIVITY,
  adb,
  backgroundHome,
  connectApp,
  freshProcess,
  lumaOf,
  runScenario,
  saveScreenshot,
  secureWindowInfo,
  sleep,
  status,
  TEST_MNEMONIC,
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

function digest(words) {
  return createHash("sha256")
    .update(words.join(" "))
    .digest("hex")
    .slice(0, 16);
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

  // --- import page -------------------------------------------------------
  await evalValue(conn, `document.querySelector(".consent .cbox").click()`);
  // Let React commit the consent state before the choice handler reads it,
  // otherwise it opens the gate dialog instead of entering the mode.
  await sleep(200);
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

  const typed = await typeMnemonicKeyboard(conn, TEST_MNEMONIC);
  const typedWords = typed?.ok === true ? await readMnemonicKeyboard(conn) : [];
  step(
    "the phrase is committed in the import textarea",
    { words: 12, matches: true },
    {
      typed: typed?.ok === true,
      reason: typed?.ok === true ? null : typed?.reason ?? null,
      helper: typed?.helper ?? null,
      words: typedWords.length,
      matches: typedWords.join(" ") === TEST_MNEMONIC,
    },
    typed?.ok === true && typedWords.join(" ") === TEST_MNEMONIC,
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
    TEST_MNEMONIC,
    kept === TEST_MNEMONIC ? "[same]" : "[changed]",
    kept === TEST_MNEMONIC,
  );

  // Back to step 1 without writing a vault. Back is the last `.ghost` in the
  // DOM and the only ghost button left on the import step.
  await evalValue(
    conn,
    `(() => {
      const ghosts = [...document.querySelectorAll(".ghost")];
      const target = ghosts[ghosts.length - 1];
      if (!target) return { ok: false };
      target.click();
      return { ok: true, text: target.textContent };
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
  await evalValue(conn, `document.querySelectorAll(".choice")[0].click()`);
  const gridReady = await waitForSelector(conn, ".word-grid .word", 60000);
  step("the mnemonic grid renders", true, gridReady, gridReady === true);
  const wordsBefore = await readWords(conn);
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
  summary.wordsDigestBefore = digest(wordsBefore);
  summary.wordsDigestAfter = digest(wordsAfter);
  step(
    "the same preview words come back after the background trip",
    { count: 12, digest: summary.wordsDigestBefore },
    { count: wordsAfter.length, digest: summary.wordsDigestAfter },
    sameWords,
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
  await evalValue(conn, `document.querySelector(".primary").click()`);

  const done = await waitForSelector(conn, ".identity-addr", 60000);
  const error = await evalValue(
    conn,
    `document.querySelector(".keel-error-hint")?.textContent ?? null`,
  );
  step(
    "the vault is created from the surviving preview",
    true,
    { done, error },
    done === true && error === null,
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

  await evalValue(conn, `document.querySelector(".identity-addr")?.closest(".content")
    ?.querySelector(".primary")?.click()`);
  const homeReady = await waitForSelector(conn, ".chats, .home-placeholder", 30000);
  step("the flow lands on Home", true, homeReady, homeReady === true);
});
