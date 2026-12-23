// 15 — duress password erases the vault and the returned onboarding page must
// stay under FLAG_SECURE (standalone; the vault must be cleared first).
//
// Flow:
//   1. Uninitialized vault: the onboarding page holds FLAG_SECURE.
//   2. Provision this device's vault through the app UI: restore its recorded
//      seed via KEEL_DEVICE_MNEMONIC (reuse path), or create a new account only
//      with explicit KEEL_CREATE_DEVICE_ACCOUNT=1. Then enable a duress password
//      (the Settings UI also exposes this; the script drives the Tauri command
//      directly for deterministic setup) and lock.
//   3. Unlock with the duress password through the real lock screen: the
//      primary operation fails with AUTH_FAILED, the keystore disappears, the
//      status turns uninitialized, the normal password no longer unlocks, and
//      biometrics stay off. The same wipe must remove the local database and
//      its sidecars, media ciphertext store, settings, WebView storage and the
//      refresh token store.
//   4. The app falls back to onboarding in the same process (no reload/init):
//      the window must still hold FLAG_SECURE. This is the hole under test.
//   5. EXPLICIT REBUILD: rebuild the vault through the UI (same recorded seed
//      when supplied, or an explicit KEEL_CREATE_DEVICE_ACCOUNT=1) and prove
//      Home is reachable and the flag is released.
//   6. The logcat buffer must never contain the password or either phrase.
//
// Destroys the current test vault and rebuilds it explicitly. This scenario is
// standalone and is never part of `run.sh all`; run it only with one explicit
// rebuild source:
//   KEEL_ALLOW_CLEAR=1 KEEL_DEVICE_MNEMONIC="<this device's recorded seed>" \
//     KEEL_SERIAL=R3CRB0JSJPZ ./run.sh 15
// or, only when the checklist explicitly asks for a new account:
//   KEEL_ALLOW_CLEAR=1 KEEL_CREATE_DEVICE_ACCOUNT=1 KEEL_SERIAL=... ./run.sh 15
import {
  adb,
  createVaultViaUi,
  explicitDeviceMnemonic,
  freshProcess,
  importVaultViaUi,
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
  testPassword,
  waitForSelector,
} from "./lib.mjs";

const DURESS_PASSWORD = requireEnvSecret(
  "KEEL_TEST_DURESS",
  ">= 8 chars and different from KEEL_TEST_PASSWORD",
);
const EVIDENCE_SCENARIO = "duress"; // keeps the required evidence dir name

async function provisionForDuress(conn) {
  const seed = explicitDeviceMnemonic();
  if (seed) return importVaultViaUi(conn, { mnemonic: seed, keepPhrase: true });
  if (process.env.KEEL_CREATE_DEVICE_ACCOUNT === "1") {
    return createVaultViaUi(conn, { keepPhrase: true });
  }
  throw new Error(
    "15 destroys/recreates the vault: set KEEL_DEVICE_MNEMONIC to this device's recorded seed " +
      "to restore the same account, or explicitly set KEEL_CREATE_DEVICE_ACCOUNT=1 for a new UI account.",
  );
}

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

const ERASED_PATHS = [
  "messages.db",
  "messages.db-wal",
  "messages.db-shm",
  "messages.db-journal",
  "media-objects",
  "settings.json",
];

function appPathExists(path) {
  try {
    return (
      adb(
        "shell",
        `run-as ${PKG} sh -c "test -e ${path} && echo yes || echo no"`,
      ) === "yes"
    );
  } catch {
    return false;
  }
}

const MEDIA_OBJECT_PROBE = "media-objects/acceptance-duress-probe.bin";

function seedMediaObjectProbe() {
  try {
    adb(
      "shell",
      `run-as ${PKG} sh -c "mkdir -p media-objects && printf synthetic > ${MEDIA_OBJECT_PROBE}"`,
    );
    return appPathExists(MEDIA_OBJECT_PROBE);
  } catch {
    return false;
  }
}

function refreshTokenPresent() {
  try {
    const xml = adb(
      "shell",
      `run-as ${PKG} cat shared_prefs/keel.messaging.xml 2>/dev/null || true`,
    );
    return xml.includes("refresh_token");
  } catch {
    return false;
  }
}

const WEBVIEW_PROBE_KEY = "__keel_duress_wipe_probe";

async function writeWebviewProbe(conn) {
  return evalValue(
    conn,
    `(() => {
      try {
        localStorage.setItem(${JSON.stringify(WEBVIEW_PROBE_KEY)}, "probe");
        return { ok: true, value: localStorage.getItem(${JSON.stringify(WEBVIEW_PROBE_KEY)}) };
      } catch (error) {
        return { ok: false, reason: String(error) };
      }
    })()`,
  );
}

async function readWebviewProbe(conn) {
  return evalValue(
    conn,
    `(() => {
      try {
        return localStorage.getItem(${JSON.stringify(WEBVIEW_PROBE_KEY)});
      } catch {
        return null;
      }
    })()`,
  );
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
function findLogcatLeaks(phrases) {
  let raw = "";
  try {
    raw = adb("logcat", "-d");
  } catch (error) {
    return { error: String(error), leaks: [] };
  }
  const needles = [
    { label: "password", value: testPassword() },
    ...phrases.map((value) => ({ label: "mnemonic", value })),
    { label: "duress", value: DURESS_PASSWORD },
  ];
  const leaks = needles
    .filter((needle) => needle.value && raw.includes(needle.value))
    .map((needle) => needle.label);
  let sanitized = raw;
  for (const needle of needles) {
    if (needle.value) sanitized = sanitized.split(needle.value).join("[REDACTED]");
  }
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

  // --- 2. per-device vault (restored seed or explicit UI create) --------
  const phrasesInMemory = [];
  const created = await provisionForDuress(conn);
  phrasesInMemory.push(created.phrase);
  step(
    "the per-device UI vault lands on Home",
    { wordCount: 12 },
    { created: created.created === true, restored: created.restored === true, wordCount: created.wordCount },
    created.wordCount === 12 && (created.created === true || created.restored === true),
  );
  const afterCreate = await status(conn);
  step(
    "vault_status is unlocked after onboarding",
    "unlocked",
    afterCreate?.value?.state,
    afterCreate?.ok === true && afterCreate.value?.state === "unlocked",
  );
  const secureAfterCreate = secureWindowInfo();
  step(
    "FLAG_SECURE clears once the vault exists",
    false,
    { secure: secureAfterCreate.secure },
    secureAfterCreate.secure === false,
  );
  step("the keystore file exists", true, keystoreExists(), keystoreExists());

  const webviewProbe = await writeWebviewProbe(conn);
  step(
    "a WebView localStorage probe is written before the wipe",
    { value: "probe" },
    webviewProbe,
    webviewProbe?.ok === true && webviewProbe.value === "probe",
  );

  const settingsBefore = await invoke(conn, "settings_get", null, 30000);
  step(
    "precondition: settings_get creates the settings file",
    { ok: true },
    { ok: settingsBefore?.ok === true },
    settingsBefore?.ok === true,
  );
  const networkBefore = await invoke(conn, "network_enable", null, 30000);
  step(
    "precondition: network_enable opens the gate for login",
    { ok: true, enabled: true },
    {
      ok: networkBefore?.ok === true,
      enabled: networkBefore?.value?.enabled ?? null,
    },
    networkBefore?.ok === true && networkBefore?.value?.enabled === true,
  );
  if (!refreshTokenPresent()) {
    const login = await invoke(conn, "session_login", null, 90000);
    step(
      "precondition: session_login stores a refresh token",
      { loggedIn: true },
      {
        ok: login?.ok === true,
        code: login?.error?.code ?? null,
        loggedIn: login?.value?.loggedIn ?? null,
      },
      login?.ok === true && login?.value?.loggedIn === true,
    );
  }
  const mediaSeeded = seedMediaObjectProbe();
  step(
    "precondition: a synthetic media-object is seeded for the wipe",
    { seeded: true },
    { seeded: mediaSeeded },
    mediaSeeded === true,
  );
  const refreshTokenBefore = refreshTokenPresent();
  const erasedBefore = Object.fromEntries(
    ERASED_PATHS.map((path) => [path, appPathExists(path)]),
  );
  const requiredBefore = {
    db: erasedBefore["messages.db"],
    settings: erasedBefore["settings.json"],
    mediaObjects: erasedBefore["media-objects"],
    refreshToken: refreshTokenBefore,
  };
  summary.eraseBefore = {
    refreshTokenPresent: refreshTokenBefore,
    paths: erasedBefore,
    required: requiredBefore,
  };
  step(
    "erase preconditions exist before the wipe",
    { db: true, settings: true, mediaObjects: true, refreshToken: true },
    requiredBefore,
    Object.values(requiredBefore).every(Boolean),
  );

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

  const exportPreviewBeforeWipe = await invoke(
    conn,
    "vault_secret_preview_begin",
    null,
    30000,
  );
  step(
    "export preview is active before the duress wipe",
    { ok: true },
    { ok: exportPreviewBeforeWipe?.ok === true },
    exportPreviewBeforeWipe?.ok === true,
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
  const erasedAfter = Object.fromEntries(
    ERASED_PATHS.map((path) => [path, appPathExists(path)]),
  );
  summary.eraseAfter = {
    refreshTokenPresent: refreshTokenPresent(),
    paths: erasedAfter,
  };
  step(
    "the duress wipe removes the database, sidecars, media store and settings",
    { allAbsent: true, requiredBefore: true },
    { paths: erasedAfter, requiredBefore },
    Object.values(erasedAfter).every((exists) => exists === false) &&
      Object.values(requiredBefore).every(Boolean),
  );
  const webviewProbeAfter = await readWebviewProbe(conn);
  step(
    "the duress wipe clears WebView localStorage",
    { probe: null },
    { before: webviewProbe?.value ?? null, after: webviewProbeAfter },
    webviewProbeAfter === null,
  );
  step(
    "the duress wipe clears the refresh token store",
    { before: true, after: false },
    {
      before: refreshTokenBefore,
      after: summary.eraseAfter.refreshTokenPresent,
    },
    refreshTokenBefore === true &&
      summary.eraseAfter.refreshTokenPresent === false,
  );

  const exportAfterWipe = await invoke(
    conn,
    "vault_export_mnemonic",
    { password: testPassword() },
    30000,
  );
  const secureAfterWipe = secureWindowInfo();
  step(
    "the duress wipe clears the export preview while FLAG_SECURE stays set",
    { exportCode: "FORBIDDEN", secure: true },
    {
      exportCode: exportAfterWipe?.error?.code ?? null,
      secure: secureAfterWipe.secure,
    },
    exportAfterWipe?.ok === false &&
      exportAfterWipe?.error?.code === "FORBIDDEN" &&
      secureAfterWipe.secure === true,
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

  // --- 5. explicit rebuild of the per-device vault through onboarding -----
  const rebuilt = await provisionForDuress(conn);
  phrasesInMemory.push(rebuilt.phrase);
  step(
    "a per-device vault is rebuilt through onboarding and Home is reachable",
    { wordCount: 12 },
    { created: rebuilt.created === true, restored: rebuilt.restored === true, wordCount: rebuilt.wordCount },
    rebuilt.wordCount === 12 && (rebuilt.created === true || rebuilt.restored === true),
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
  const leak = findLogcatLeaks(phrasesInMemory);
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
