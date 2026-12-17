// 17 — Settings: change-password flow and the duress on/off switch.
//
// Runs against the per-device vault that `00-setup`/16/23 leave behind (the
// vault must exist and be unlockable with the injected test password). It
// changes the password to NEW_PASSWORD and back, enables and disables duress,
// and leaves the vault unlocked with the injected test password and duress off.
// It never clears the
// vault and never enters the duress password on the lock screen — the erase
// path belongs to scenario 15.
//
// Assertions:
//   1. Settings → Security & Privacy shows the change-password row and the
//      duress row (the latter only while unlocked), duress currently Off.
//   2. Wrong current password: the page shows the error copy, vault_status
//      stays unlocked.
//   3. Correct current password: returns to Security with `Saved.`; the vault
//      stays unlocked.
//   4. Old password no longer unlocks (AUTH_FAILED), the new one does; the
//      password is then changed back with the same UI flow and the injected
//      test password unlocks again.
//   5. Duress enable: row (Off) → form → Saved.; vault_status.duressEnabled
//      turns true and the row reads On.
//   6. Duress disable: row (On) → current password → Saved.; duressEnabled
//      turns false and the row reads Off.
//   7. Ends unlocked on Home with the injected test password; logcat carries
//      no password, duress password or mnemonic plaintext (descriptors only in
//      evidence).
//
// Standalone: run explicitly (`./run.sh 17`), never from `run.sh all`.
import { randomBytes } from "node:crypto";
import {
  adb,
  alive,
  currentVaultMnemonic,
  ensureHome,
  freshProcess,
  invoke,
  log,
  logcatClear,
  runScenario,
  saveJson,
  saveText,
  sleep,
  status,
  requireEnvSecret,
  testPassword,
  waitForSelector,
} from "./lib.mjs";

const NEW_PASSWORD = requireEnvSecret(
  "KEEL_TEST_NEW_PASSWORD",
  ">= 8 chars and different from KEEL_TEST_PASSWORD",
);
const DURESS_PASSWORD = requireEnvSecret(
  "KEEL_TEST_DURESS",
  ">= 8 chars and different from KEEL_TEST_PASSWORD",
);
const EVIDENCE_SCENARIO = "settings";

// The UI follows the system locale; accept either copy for text assertions.
const SAVED_TEXT = ["Saved.", "已保存"];
const DURESS_ON_TEXT = ["On", "已开启"];
const DURESS_OFF_TEXT = ["Off", "已关闭"];
let WRONG_PASSWORD = randomBytes(18).toString("hex");
while (WRONG_PASSWORD === testPassword()) WRONG_PASSWORD = randomBytes(18).toString("hex");

function includesAny(haystack, needles) {
  return needles.some((needle) => haystack.includes(needle));
}

async function evalValue(conn, expression, timeoutMs = 15000) {
  return conn.evaluate(expression, timeoutMs);
}

/** Poll a CDP expression until it returns truthy; null on timeout. */
async function waitFor(conn, expression, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const result = await evalValue(conn, expression).catch(() => null);
    if (result) {
      return result;
    }
    await sleep(200);
  }
  return null;
}

async function click(conn, selector, index = 0) {
  return evalValue(
    conn,
    `(() => {
      const els = document.querySelectorAll(${JSON.stringify(selector)});
      const el = els[${index}];
      if (!el) return { ok: false, count: els.length };
      el.click();
      return { ok: true, count: els.length, text: el.textContent };
    })()`,
  );
}

/** Native value setter + input event, so React sees the change (ref: 15). */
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

async function statusReady(conn, timeoutMs = 30000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    last = await status(conn).catch(() => null);
    if (last?.ok === true) return last;
    await sleep(200);
  }
  return last;
}

/** Home → Settings root → Security & Privacy. */
async function openSecurity(conn) {
  const opened = await click(conn, ".chats .chats-head button:nth-of-type(3), .home-placeholder button.ghost");
  if (!opened?.ok) return { ok: false, reason: "no settings button on Home" };
  const root = await waitForSelector(conn, ".settings-row", 30000);
  if (!root) return { ok: false, reason: "settings root did not render" };
  const entered = await click(conn, "button.settings-row", 0);
  const rows = await waitFor(
    conn,
    `(() => {
      const rows = [...document.querySelectorAll("button.settings-row")];
      return rows.length >= 2
        ? { count: rows.length, texts: rows.map((row) => row.textContent) }
        : null;
    })()`,
    30000,
  );
  if (!rows) return { ok: false, reason: "security page rows did not render" };
  return { ok: entered?.ok === true, rows };
}

/** Read the duress row's value cell (second row on the security page). */
function duressRowValue(conn) {
  return evalValue(
    conn,
    `(() => {
      const rows = [...document.querySelectorAll("button.settings-row")];
      const row = rows[1];
      if (!row) return null;
      const spans = row.querySelectorAll("span");
      return spans.length ? spans[spans.length - 1].textContent : row.textContent;
    })()`,
  );
}

async function openChangePassword(conn) {
  const clicked = await click(conn, "button.settings-row", 0);
  const ready = await waitForSelector(conn, "#keel-current-password", 30000);
  return { ok: clicked?.ok === true && ready === true };
}

async function submitChangePassword(conn, current, next, confirm) {
  await setNativeValue(conn, "#keel-current-password", current);
  await setNativeValue(conn, "#keel-new-password", next);
  await setNativeValue(conn, "#keel-confirm-password", confirm);
  await sleep(200);
  return click(conn, ".settings-actions button.primary");
}

/** Wait for the Security page with a fresh `Saved.` notice. */
function waitSavedBack(conn, timeoutMs = 30000) {
  return waitFor(
    conn,
    `(() => {
      const rows = [...document.querySelectorAll("button.settings-row")];
      const hints = [...document.querySelectorAll(".hint")]
        .map((el) => el.textContent || "");
      const saved = hints.some((text) =>
        ${JSON.stringify(SAVED_TEXT)}.some((copy) => text.includes(copy)),
      );
      return rows.length >= 2 && saved ? { saved, hints } : null;
    })()`,
    timeoutMs,
  );
}

function waitLockError(conn, timeoutMs = 30000) {
  return waitFor(
    conn,
    `(() => {
      const el = document.querySelector(".lock-error");
      return el && el.textContent ? { text: el.textContent } : null;
    })()`,
    timeoutMs,
  );
}

async function openDuress(conn) {
  const clicked = await click(conn, "button.settings-row", 1);
  const ready = await waitForSelector(
    conn,
    "#keel-duress-current-password",
    30000,
  );
  return { ok: clicked?.ok === true && ready === true, text: clicked?.text };
}

async function submitDuressEnable(conn, current, duress, confirm) {
  await setNativeValue(conn, "#keel-duress-current-password", current);
  await setNativeValue(conn, "#keel-duress-password", duress);
  await setNativeValue(conn, "#keel-duress-confirm", confirm);
  await sleep(200);
  return click(conn, ".settings-actions button.primary");
}

async function submitDuressDisable(conn, current) {
  await setNativeValue(conn, "#keel-duress-current-password", current);
  await sleep(200);
  return click(conn, ".settings-actions button.primary");
}

/** Lock from Home and submit one password attempt on the real lock screen. */
async function lockAndSubmit(conn, password) {
  const locked = await click(conn, ".chats .chats-head button:nth-of-type(2), .home-placeholder button.secondary");
  const screen = await waitForSelector(conn, ".lock-screen", 30000);
  if (!locked?.ok || !screen) return { ok: false, reason: "lock screen" };
  const submitted = await evalValue(
    conn,
    `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const input = document.querySelector(".lock-main input");
      if (!input) return { ok: false, reason: "no lock input" };
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      ).set;
      setter.call(input, ${JSON.stringify(password)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await wait(100);
      const button = document.querySelector(".lock-main button.primary");
      if (!button) return { ok: false, reason: "no primary button" };
      button.click();
      return { ok: true };
    })()`,
    15000,
  );
  return { ok: submitted?.ok === true, onLock: true };
}

/** Leave Settings and come back to Home. */
async function backToHome(conn) {
  await click(conn, ".settings-head .icon-btn");
  await sleep(200);
  await click(conn, ".ghost.settings-back");
  const home = await waitForSelector(conn, ".chats, .home-placeholder", 30000);
  return { ok: home === true };
}

/** Best effort: put testPassword() back if the run dies mid-change. */
async function bestEffortRestore(conn) {
  try {
    const st = await status(conn);
    if (st?.value?.state === "locked") {
      await invoke(conn, "vault_unlock", { password: NEW_PASSWORD }, 30000);
    }
    await invoke(
      conn,
      "vault_change_password",
      { request: { oldPassword: NEW_PASSWORD, newPassword: testPassword() } },
      60000,
    );
  } catch {
    // The scenario already failed; the report carries the original error.
  }
}

function logLinesForPid(raw, pid) {
  return raw
    .split("\n")
    .filter((line) => {
      const parts = line.trim().split(/\s+/);
      return parts.length >= 3 && (parts[2] === pid || parts[3] === pid);
    })
    .join("\n");
}

await runScenario(EVIDENCE_SCENARIO, async ({ dir, summary, step, device }) => {
  const startedAt = Date.now();
  const timings = {};
  let conn = null;
  let passwordChanged = false;

  try {
    log(`device ${device.serial} ${device.model} API ${device.sdk}`);
    logcatClear();

    // --- precondition: per-device vault, unlocked, duress off ------------
    conn = await freshProcess();
    const ready = await statusReady(conn);
    step(
      "precondition: a vault exists (never created, cleared or changed here)",
      { state: "locked or unlocked" },
      { state: ready?.value?.state ?? null },
      ready?.ok === true && ready.value?.state !== "uninitialized",
    );

    const ensured = await ensureHome(conn);
    conn = ensured.conn;
    const unlocked = await statusReady(conn);
    step(
      "vault is unlocked with the injected test password",
      "unlocked",
      { state: unlocked?.value?.state ?? null },
      unlocked?.ok === true && unlocked.value?.state === "unlocked",
    );
    const mnemonicForLeakCheck = await currentVaultMnemonic(conn);
    const uniqueWordsForLeakCheck = [
      ...new Set(mnemonicForLeakCheck.split(" ").filter(Boolean)),
    ];
    step(
      "precondition: duress is off",
      false,
      { duressEnabled: unlocked?.value?.duressEnabled ?? null },
      unlocked?.value?.duressEnabled === false,
    );

    // --- 1. Security page shows both rows --------------------------------
    let after = Date.now();
    const security = await openSecurity(conn);
    timings.openSecurityMs = Date.now() - after;
    step(
      "Security & Privacy shows the change-password and duress rows",
      { changePassword: true, duress: true, duressValue: "Off" },
      {
        rows: security.rows?.count ?? null,
        duressValue: security.ok
          ? await duressRowValue(conn)
          : null,
      },
      security.ok === true &&
        security.rows?.count === 2 &&
        includesAny(await duressRowValue(conn), DURESS_OFF_TEXT),
    );

    // --- 2. wrong current password ---------------------------------------
    const openedChange = await openChangePassword(conn);
    step("the change-password page opens", true, openedChange, openedChange.ok);
    await submitChangePassword(
      conn,
      WRONG_PASSWORD,
      NEW_PASSWORD,
      NEW_PASSWORD,
    );
    const wrongError = await waitLockError(conn, 30000);
    const stateAfterWrong = await status(conn);
    step(
      "wrong current password shows the error copy and keeps the vault unlocked",
      { errorShown: true, state: "unlocked" },
      {
        errorShown: Boolean(wrongError?.text),
        state: stateAfterWrong?.value?.state ?? null,
      },
      Boolean(wrongError?.text) &&
        stateAfterWrong?.ok === true &&
        stateAfterWrong.value?.state === "unlocked",
    );

    // --- 3. change to the new password -----------------------------------
    after = Date.now();
    await submitChangePassword(
      conn,
      testPassword(),
      NEW_PASSWORD,
      NEW_PASSWORD,
    );
    const savedChange = await waitSavedBack(conn, 60000);
    timings.changePasswordMs = Date.now() - after;
    const stateAfterChange = await status(conn);
    passwordChanged = savedChange !== null;
    step(
      "a correct change returns to Security with Saved. and stays unlocked",
      { saved: true, state: "unlocked" },
      {
        saved: savedChange !== null,
        state: stateAfterChange?.value?.state ?? null,
      },
      savedChange !== null &&
        stateAfterChange?.ok === true &&
        stateAfterChange.value?.state === "unlocked",
    );

    // --- 4. old password rejected, new accepted, then change back --------
    const backHome = await backToHome(conn);
    step("Settings returns to Home", true, backHome, backHome.ok);

    await lockAndSubmit(conn, testPassword());
    const oldRejected = await waitFor(
      conn,
      `(() => {
        const error = document.querySelector(".lock-error");
        return error && error.textContent ? { text: error.textContent } : null;
      })()`,
      30000,
    );
    const stillLocked = await status(conn);
    step(
      "the old password no longer unlocks",
      { errorShown: true, state: "locked" },
      {
        errorShown: Boolean(oldRejected?.text),
        state: stillLocked?.value?.state ?? null,
      },
      Boolean(oldRejected?.text) &&
        stillLocked?.ok === true &&
        stillLocked.value?.state === "locked",
    );

    after = Date.now();
    const newAccepted = await evalValue(
      conn,
      `(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const input = document.querySelector(".lock-main input");
        if (!input) return { ok: false, reason: "no lock input" };
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        ).set;
        setter.call(input, ${JSON.stringify(NEW_PASSWORD)});
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await wait(100);
        const button = document.querySelector(".lock-main button.primary");
        if (!button) return { ok: false, reason: "no primary button" };
        button.click();
        return { ok: true };
      })()`,
      15000,
    );
    const homeWithNew = await waitForSelector(conn, ".chats, .home-placeholder", 90000);
    timings.unlockNewPasswordMs = Date.now() - after;
    step(
      "the new password unlocks and Home is reachable",
      { submitted: true, home: true },
      { submitted: newAccepted?.ok, home: homeWithNew === true },
      newAccepted?.ok === true && homeWithNew === true,
    );

    // Change back with the same UI flow.
    const securityAgain = await openSecurity(conn);
    step(
      "Security is reachable after the new unlock",
      true,
      { rows: securityAgain.rows?.count ?? null },
      securityAgain.ok === true,
    );
    await openChangePassword(conn);
    after = Date.now();
    await submitChangePassword(
      conn,
      NEW_PASSWORD,
      testPassword(),
      testPassword(),
    );
    const savedRestore = await waitSavedBack(conn, 60000);
    timings.restorePasswordMs = Date.now() - after;
    step(
      "changing back to the injected password returns to Security with Saved.",
      true,
      { saved: savedRestore !== null },
      savedRestore !== null,
    );
    passwordChanged = false;

    const restoreHome = await backToHome(conn);
    step("Settings returns to Home after the restore", true, restoreHome, restoreHome.ok);
    await lockAndSubmit(conn, testPassword());
    const homeRestored = await waitForSelector(conn, ".chats, .home-placeholder", 90000);
    step(
      "the injected password unlocks again",
      true,
      { home: homeRestored === true },
      homeRestored === true,
    );

    // --- 5. enable duress through Settings -------------------------------
    const securityDuress = await openSecurity(conn);
    step(
      "Security is reachable for the duress steps",
      true,
      { rows: securityDuress.rows?.count ?? null },
      securityDuress.ok === true,
    );
    const openedEnable = await openDuress(conn);
    step(
      "the duress page opens in the Off (enable) state",
      { opened: true, firstLabel: "current password" },
      { opened: openedEnable.ok },
      openedEnable.ok === true,
    );
    after = Date.now();
    await submitDuressEnable(
      conn,
      testPassword(),
      DURESS_PASSWORD,
      DURESS_PASSWORD,
    );
    const savedEnable = await waitSavedBack(conn, 60000);
    timings.enableDuressMs = Date.now() - after;
    const stateDuressOn = await status(conn);
    step(
      "enabling duress returns to Security with Saved. and duressEnabled true",
      { saved: true, duressEnabled: true },
      {
        saved: savedEnable !== null,
        duressEnabled: stateDuressOn?.value?.duressEnabled ?? null,
      },
      savedEnable !== null && stateDuressOn?.value?.duressEnabled === true,
    );
    step(
      "the duress row now reads On",
      "On",
      { value: await duressRowValue(conn) },
      includesAny((await duressRowValue(conn)) ?? "", DURESS_ON_TEXT),
    );

    // --- 6. disable duress through Settings ------------------------------
    const openedDisable = await openDuress(conn);
    step(
      "the duress page opens in the On (disable) state",
      true,
      { opened: openedDisable.ok },
      openedDisable.ok === true,
    );
    const singleField = await evalValue(
      conn,
      `(() => ({
        current: Boolean(document.querySelector("#keel-duress-current-password")),
        duress: Boolean(document.querySelector("#keel-duress-password")),
      }))()`,
    );
    step(
      "the disable form asks only for the current password",
      { current: true, duress: false },
      singleField,
      singleField?.current === true && singleField?.duress === false,
    );
    after = Date.now();
    await submitDuressDisable(conn, testPassword());
    const savedDisable = await waitSavedBack(conn, 60000);
    timings.disableDuressMs = Date.now() - after;
    const stateDuressOff = await status(conn);
    step(
      "disabling duress returns to Security with Saved. and duressEnabled false",
      { saved: true, duressEnabled: false },
      {
        saved: savedDisable !== null,
        duressEnabled: stateDuressOff?.value?.duressEnabled ?? null,
      },
      savedDisable !== null && stateDuressOff?.value?.duressEnabled === false,
    );
    step(
      "the duress row reads Off again",
      "Off",
      { value: await duressRowValue(conn) },
      includesAny((await duressRowValue(conn)) ?? "", DURESS_OFF_TEXT),
    );

    // --- 7. leave the vault unlocked on Home -----------------------------
    const finalHome = await backToHome(conn);
    const finalStatus = await statusReady(conn);
    step(
      "the vault is left unlocked with the injected password and duress off",
      { state: "unlocked", duressEnabled: false, home: true },
      {
        state: finalStatus?.value?.state ?? null,
        duressEnabled: finalStatus?.value?.duressEnabled ?? null,
        home: finalHome.ok,
      },
      finalHome.ok &&
        finalStatus?.ok === true &&
        finalStatus.value?.state === "unlocked" &&
        finalStatus.value?.duressEnabled === false,
    );

    // --- logcat: no plaintext credentials --------------------------------
    let raw = "";
    let logcatError = null;
    try {
      raw = adb("logcat", "-d");
    } catch (error) {
      logcatError = String(error);
    }
    const appPid = alive();
    const appLog = appPid ? logLinesForPid(raw, appPid) : null;
    const secretNeedles = [
      { label: "password", value: testPassword() },
      { label: "new password", value: NEW_PASSWORD },
      { label: "duress password", value: DURESS_PASSWORD },
      { label: "mnemonic (full phrase)", value: mnemonicForLeakCheck },
    ];
    const wordNeedles = uniqueWordsForLeakCheck.map((word) => ({
      label: "mnemonic word (app process)",
      value: word,
    }));
    const fullBufferLeaks = [
      ...new Set(
        secretNeedles
          .filter((needle) => needle.value && raw.includes(needle.value))
          .map((needle) => needle.label),
      ),
    ];
    const appLeaks =
      appLog === null
        ? ["app process id unavailable"]
        : [
            ...new Set(
              [...secretNeedles, ...wordNeedles]
                .filter((needle) => needle.value && appLog.includes(needle.value))
                .map((needle) => needle.label),
            ),
          ];
    if (!logcatError) {
      let sanitized = raw;
      for (const needle of [...secretNeedles, ...wordNeedles]) {
        if (needle.value) {
          sanitized = sanitized.replaceAll(needle.value, "[REDACTED]");
        }
      }
      saveText(dir, "logcat-sanitized.txt", sanitized);
    }
    step(
      "logcat carries no password, duress password or mnemonic plaintext",
      { appLeaks: [], fullBufferLeaks: [] },
      { appPid: appPid || null, appLeaks, fullBufferLeaks },
      logcatError === null && appLeaks.length === 0 && fullBufferLeaks.length === 0,
    );

    timings.totalMs = Date.now() - startedAt;
    summary.settings = {
      changePassword: {
        wrongRejected: true,
        saved: true,
        oldRejectedAfterChange: true,
        newAccepted: true,
        restored: true,
      },
      duress: { enabled: true, disabled: true, rowOn: true, rowOff: true },
      timings,
    };
    saveJson(dir, "settings.json", summary.settings);
  } catch (error) {
    if (passwordChanged && conn) {
      await bestEffortRestore(conn);
    }
    throw error;
  } finally {
    // Keep runScenario's own logcat.txt free of the test secrets.
    logcatClear();
  }
});
