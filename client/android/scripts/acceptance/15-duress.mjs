// 15 — duress password erases the vault and the returned onboarding page must
// stay under FLAG_SECURE (standalone; the vault must be cleared first).
//
// Flow:
//   1. Uninitialized vault: the onboarding page holds FLAG_SECURE.
//   2. Import the fixed test vector, enable a duress password (no product UI
//      yet, so the command is driven directly through the Tauri bridge), lock.
//   3. Unlock with the duress password through the real lock screen: the
//      primary operation fails with AUTH_FAILED, the keystore disappears, the
//      status turns uninitialized, the normal password no longer unlocks, and
//      biometrics stay off.
//   4. The app falls back to onboarding in the same process (no reload/init):
//      the window must still hold FLAG_SECURE. This is the hole under test.
//   5. Rebuild the vault with the fixed vector and prove Home is reachable and
//      the flag is released.
//   6. The logcat buffer must never contain the password or the phrase.
//
// Destroys the current test vault. Run explicitly, never from `run.sh all`:
//   KEEL_ALLOW_CLEAR=1 KEEL_SERIAL=R3CRB0JSJPZ ./run.sh 15
import {
  adb,
  freshProcess,
  invoke,
  logcatClear,
  log,
  lumaOf,
  PKG,
  runScenario,
  saveScreenshot,
  requireEnvSecret,
  saveText,
  secureWindowInfo,
  sleep,
  status,
  TEST_MNEMONIC,
  testPassword,
  typeMnemonicKeyboard,
  waitForSelector,
} from "./lib.mjs";

const DURESS_PASSWORD = requireEnvSecret(
  "KEEL_TEST_DURESS",
  ">= 8 chars and different from KEEL_TEST_PASSWORD",
);
const EVIDENCE_SCENARIO = "duress"; // keeps the required evidence dir name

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

/** Walk the existing import onboarding flow with a known vector. */
async function importOnboarding(conn, { mnemonic, password }) {
  const stepOne = await waitForSelector(conn, ".choice", 60000);
  if (!stepOne) throw new Error("onboarding step 1 did not render");

  await evalValue(conn, `document.querySelector(".consent .cbox").click()`);
  // Let React commit the consent state before the choice handler reads it.
  await sleep(200);
  await evalValue(conn, `document.querySelectorAll(".choice")[1].click()`);

  const importReady = await waitForSelector(conn, "#keel-import-words", 60000);
  if (!importReady) throw new Error("import step did not render");
  const typed = await typeMnemonicKeyboard(conn, mnemonic);
  if (!typed?.ok) {
    throw new Error(`mnemonic input failed: ${JSON.stringify(typed)}`);
  }
  await evalValue(conn, `document.querySelector(".divider + .primary").click()`);

  const passwordReady = await waitForSelector(conn, "#keel-password", 30000);
  if (!passwordReady) throw new Error("password step did not render");
  await setNativeValue(conn, "#keel-password", password);
  await setNativeValue(conn, "#keel-password2", password);
  await sleep(200);
  await evalValue(conn, `document.querySelector(".divider + .primary").click()`);

  const done = await waitForSelector(conn, ".identity-addr", 60000);
  if (!done) throw new Error("onboarding done step did not render");
  await evalValue(
    conn,
    `document.querySelector(".identity-card + .primary").click()`,
  );
  const homeReady = await waitForSelector(conn, ".chats, .home-placeholder", 30000);
  return { homeReady: homeReady === true };
}

/** Type a password into the hard lock screen and submit. */
async function submitLockPassword(conn, password) {
  return conn.evaluate(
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
}

/**
 * Record the error values Tauri delivers to the UI's own promise callbacks.
 * `__TAURI_INTERNALS__.invoke` is non-writable, but `runCallback` resolves each
 * callback through the mutable `callbacks` Map, so wrapping `get` sees the
 * exact CommandError the lock screen receives (and records only its code).
 */
async function installCallbackRecorder(conn) {
  return evalValue(
    conn,
    `(() => {
      const internals = window.__TAURI_INTERNALS__;
      const callbacks = internals && internals.callbacks;
      if (!callbacks || typeof callbacks.get !== "function") {
        return { ok: false, reason: "no callbacks Map" };
      }
      if (window.__keelCallbackRecorderInstalled === true) {
        return { ok: true };
      }
      const originalGet = callbacks.get;
      window.__keelCallbackErrors = [];
      callbacks.get = function (id) {
        const fn = originalGet.call(this, id);
        if (typeof fn !== "function") return fn;
        return function (data) {
          try {
            if (data && typeof data === "object" && typeof data.code === "string") {
              window.__keelCallbackErrors.push({ code: data.code, at: Date.now() });
            }
          } catch {
            // Never let the recorder change bridge behavior.
          }
          return fn.apply(this, arguments);
        };
      };
      window.__keelCallbackRecorderInstalled = true;
      return { ok: true };
    })()`,
  );
}

function readCallbackErrors(conn) {
  return evalValue(conn, `window.__keelCallbackErrors || []`);
}

function keystoreExists() {
  try {
    return adb("shell", `run-as ${PKG} ls keystore.v1`).includes("keystore.v1");
  } catch {
    return false;
  }
}

/** Save a dumpsys snapshot plus a best-effort screenshot and its luma. */
function captureSecureEvidence(dir, name, summary, key) {
  const info = secureWindowInfo();
  saveText(dir, `${name}-dumpsys-window.txt`, info.dump || "");
  const shot = saveScreenshot(dir, `${name}.png`);
  const luma = shot ? lumaOf(shot) : null;
  summary[key] = { secure: info.secure, screenshot: shot, luma };
  return { info, shot, luma };
}

/** Plaintext leak check over the raw buffer; never log the secret itself. */
function findLogcatLeaks() {
  let raw = "";
  try {
    raw = adb("logcat", "-d");
  } catch (error) {
    return { error: String(error), leaks: [] };
  }
  const needles = [
    { label: "password", value: testPassword() },
    { label: "mnemonic", value: TEST_MNEMONIC },
    { label: "duress", value: DURESS_PASSWORD },
  ];
  const leaks = needles
    .filter((needle) => needle.value && raw.includes(needle.value))
    .map((needle) => needle.label);
  const sanitized = raw
    .replaceAll(testPassword(), "[REDACTED]")
    .replaceAll(TEST_MNEMONIC, "[REDACTED]")
    .replaceAll(DURESS_PASSWORD, "[REDACTED]");
  return { raw, sanitized, leaks };
}

await runScenario(EVIDENCE_SCENARIO, async ({ dir, summary, step, device }) => {
  log(`device ${device.serial} ${device.model} API ${device.sdk}`);

  if (process.env.KEEL_ALLOW_CLEAR === "1") {
    adb("shell", `pm clear ${PKG}`);
    log("pm clear: current test vault destroyed (explicit authorization)");
  }
  originalScreenTimeout = adb(
    "shell",
    "settings get system screen_off_timeout",
  ).trim();
  adb("shell", "settings put system screen_off_timeout 600000");
  logcatClear();

  // --- 1. uninitialized onboarding holds FLAG_SECURE ---------------------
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
  const onboardingSecure = captureSecureEvidence(
    dir,
    "01-onboarding",
    summary,
    "onboardingSecure",
  );
  step(
    "the onboarding page holds FLAG_SECURE",
    true,
    { secure: onboardingSecure.info.secure },
    onboardingSecure.info.secure === true,
  );

  // --- 2. fixed-vector vault, duress enabled, locked ---------------------
  const imported = await importOnboarding(conn, {
    mnemonic: TEST_MNEMONIC,
    password: testPassword(),
  });
  step(
    "the fixed-vector import lands on Home",
    true,
    imported,
    imported.homeReady === true,
  );
  const afterImport = await status(conn);
  step(
    "vault_status is unlocked after import",
    "unlocked",
    afterImport?.value?.state,
    afterImport?.ok === true && afterImport.value?.state === "unlocked",
  );
  const secureAfterImport = secureWindowInfo();
  step(
    "FLAG_SECURE clears once the vault exists",
    false,
    { secure: secureAfterImport.secure },
    secureAfterImport.secure === false,
  );
  step("the keystore file exists", true, keystoreExists(), keystoreExists());

  const enabled = await invoke(
    conn,
    "vault_enable_duress",
    {
      request: {
        password: testPassword(),
        duressPassword: DURESS_PASSWORD,
      },
    },
    120000,
  );
  step(
    "vault_enable_duress succeeds",
    true,
    { ok: enabled?.ok, state: enabled?.value?.state },
    enabled?.ok === true && enabled.value?.state === "unlocked",
  );
  step(
    "duress is enabled after the command",
    true,
    { duressEnabled: enabled?.value?.duressEnabled },
    enabled?.value?.duressEnabled === true,
  );
  step(
    "the duress password differs and is long enough",
    { different: true, minLength: 8 },
    { different: DURESS_PASSWORD !== testPassword(), length: DURESS_PASSWORD.length },
    DURESS_PASSWORD !== testPassword() && DURESS_PASSWORD.length >= 8,
  );

  // Lock through the real Home button, then confirm the lock screen.
  await evalValue(conn, `document.querySelector(".chats .chats-head button:nth-of-type(2), .home-placeholder button.secondary").click()`);
  const lockedReady = await waitForSelector(conn, ".lock-screen", 30000);
  step("the lock screen renders", true, lockedReady, lockedReady === true);
  const lockedStatus = await status(conn);
  step(
    "vault_status is locked",
    "locked",
    lockedStatus?.value?.state,
    lockedStatus?.ok === true && lockedStatus.value?.state === "locked",
  );

  // --- 3. duress unlock through the UI -----------------------------------
  const recorder = await installCallbackRecorder(conn);
  step(
    "callback recorder installed",
    { ok: true },
    recorder,
    recorder?.ok === true,
  );

  const submitted = await submitLockPassword(conn, DURESS_PASSWORD);
  step("the duress password is submitted", true, submitted, submitted?.ok === true);

  // The lock screen reports AUTH_FAILED, then falls back to onboarding; no
  // reload/core_init may happen, or the secure flag would be re-asserted by
  // init and mask the hole.
  const backToOnboarding = await waitForSelector(conn, ".choice", 90000);
  step(
    "the app returns to onboarding after the duress unlock",
    true,
    backToOnboarding,
    backToOnboarding === true,
  );

  const callbackErrors = await readCallbackErrors(conn);
  summary.callbackErrors = callbackErrors;
  step(
    "the primary unlock fails with AUTH_FAILED",
    { code: "AUTH_FAILED" },
    { codes: callbackErrors.map((entry) => entry.code) },
    callbackErrors.some((entry) => entry.code === "AUTH_FAILED"),
  );

  const wipedStatus = await status(conn);
  step(
    "vault_status turns uninitialized",
    "uninitialized",
    wipedStatus?.value?.state,
    wipedStatus?.ok === true && wipedStatus.value?.state === "uninitialized",
  );
  step(
    "the keystore file is gone",
    false,
    keystoreExists(),
    keystoreExists() === false,
  );

  const normalUnlock = await invoke(
    conn,
    "vault_unlock",
    { password: testPassword() },
    30000,
  );
  step(
    "the normal password can no longer unlock",
    "VAULT_UNINITIALIZED",
    normalUnlock?.error?.code,
    normalUnlock?.ok === false &&
      normalUnlock?.error?.code === "VAULT_UNINITIALIZED",
  );
  const wiped = await status(conn);
  step(
    "biometrics stay off after the wipe",
    false,
    { biometricEnabled: wiped?.value?.biometricEnabled, duressEnabled: wiped?.value?.duressEnabled },
    wiped?.value?.biometricEnabled === false &&
      wiped?.value?.duressEnabled === false,
  );

  // --- 4. the returned onboarding page must still hold FLAG_SECURE ------
  await sleep(800);
  const afterDuress = captureSecureEvidence(
    dir,
    "04-onboarding-after-duress",
    summary,
    "onboardingAfterDuress",
  );
  step(
    "the returned onboarding page still holds FLAG_SECURE",
    true,
    { secure: afterDuress.info.secure, window: Boolean(afterDuress.info.windowLine) },
    afterDuress.info.secure === true,
  );

  // --- 5. rebuild the fixed-vector vault --------------------------------
  const rebuilt = await importOnboarding(conn, {
    mnemonic: TEST_MNEMONIC,
    password: testPassword(),
  });
  step(
    "the vault is rebuilt and Home is reachable",
    true,
    rebuilt,
    rebuilt.homeReady === true,
  );
  const rebuiltStatus = await status(conn);
  step(
    "the rebuilt vault is unlocked",
    "unlocked",
    rebuiltStatus?.value?.state,
    rebuiltStatus?.ok === true && rebuiltStatus.value?.state === "unlocked",
  );
  step(
    "the rebuilt keystore exists",
    true,
    keystoreExists(),
    keystoreExists() === true,
  );
  const secureRebuilt = secureWindowInfo();
  step(
    "FLAG_SECURE is released after the rebuild",
    false,
    { secure: secureRebuilt.secure },
    secureRebuilt.secure === false,
  );

  // Prove the normal password still opens the rebuilt vault.
  await evalValue(conn, `document.querySelector(".chats .chats-head button:nth-of-type(2), .home-placeholder button.secondary").click()`);
  const relockReady = await waitForSelector(conn, ".lock-screen", 30000);
  step("the rebuilt vault locks", true, relockReady, relockReady === true);
  const relogin = await submitLockPassword(conn, testPassword());
  const homeAgain = await waitForSelector(conn, ".chats, .home-placeholder", 90000);
  step(
    "the normal password unlocks the rebuilt vault",
    true,
    { submitted: relogin?.ok, home: homeAgain },
    relogin?.ok === true && homeAgain === true,
  );

  // --- 6. no plaintext credentials in logcat ----------------------------
  const leak = findLogcatLeaks();
  if (leak.sanitized !== undefined) {
    saveText(dir, "logcat-sanitized.txt", leak.sanitized);
  }
  step(
    "logcat contains no password or phrase plaintext",
    { leaks: [] },
    { error: leak.error ?? null, leaks: leak.leaks },
    !leak.error && leak.leaks.length === 0,
  );
  // Keep runScenario's own logcat.txt free of the duress vector too.
  logcatClear();
});
