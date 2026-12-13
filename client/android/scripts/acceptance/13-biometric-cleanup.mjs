// 13 — B1 cleanup: change_password and disable remove the OS credential and
// the stored wrap. Optional KEEL_BIOMETRIC_INVALIDATE=1 checks the
// KEY_INVALIDATED self-heal after a fingerprint enrollment change.
import {
  adb,
  clearEvents,
  ensureHome,
  freshProcess,
  invoke,
  listenEvents,
  log,
  readEvents,
  runScenario,
  saveJson,
  saveScreenshot,
  SERIAL,
  sh,
  sleep,
  status,
  testPassword,
  uiUnlock,
} from "./lib.mjs";

const EMULATOR = SERIAL.startsWith("emulator-");
const MANUAL = process.env.KEEL_BIOMETRIC_MANUAL === "1";
const NEW_PASSWORD = `${testPassword()}x`;

async function waitForPrompt(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if (sh("dumpsys window windows | grep -m1 BiometricPrompt")) {
        return true;
      }
    } catch {
      // adb race while the window is being created.
    }
    await sleep(500);
  }
  return false;
}

async function touch() {
  await waitForPrompt();
  if (EMULATOR) {
    adb("emu", "finger", "touch", "1");
    await sleep(500);
    adb("emu", "finger", "touch", "1");
    return;
  }
  log("Touch the fingerprint sensor now (manual acceptance).");
  await sleep(30000);
}

async function enable(conn) {
  const pending = invoke(
    conn,
    "vault_enable_biometric",
    { request: { password: testPassword() } },
    60000,
  );
  await sleep(2500);
  await touch();
  return pending;
}

await runScenario("13-biometric-cleanup", async ({ dir, summary, step }) => {
  const base = await freshProcess();
  const ensured = await ensureHome(base);
  const conn = ensured.conn;
  const st = await status(conn);

  if (
    st?.value?.biometric !== "available" ||
    st?.value?.strongBiometric !== true
  ) {
    summary.skipped = true;
    summary.reason = "strong biometrics are not enrolled on this device";
    return;
  }
  if (!EMULATOR && !MANUAL) {
    summary.skipped = true;
    summary.reason = "physical device requires KEEL_BIOMETRIC_MANUAL=1";
    return;
  }

  let changed = false;
  try {
    if (st.value.biometricEnabled !== true) {
      const enabled = await enable(conn);
      step("enable before cleanup", true, enabled?.value?.biometricEnabled, enabled?.value?.biometricEnabled === true);
    }

    const changedPassword = await invoke(
      conn,
      "vault_change_password",
      {
        request: { oldPassword: testPassword(), newPassword: NEW_PASSWORD },
      },
      120000,
    );
    changed = changedPassword?.ok === true;
    step("change_password succeeds", true, changedPassword?.ok, changedPassword?.ok === true);
    step(
      "change_password disables biometrics",
      false,
      changedPassword?.value?.biometricEnabled,
      changedPassword?.value?.biometricEnabled === false,
    );

    const noBlob = await invoke(conn, "vault_unlock_biometric", null, 10000);
    step(
      "unlock_biometric after change reports unavailable",
      "BIOMETRIC_UNAVAILABLE",
      noBlob?.error?.code,
      noBlob?.ok === false && noBlob?.error?.code === "BIOMETRIC_UNAVAILABLE",
    );

    const restored = await invoke(
      conn,
      "vault_change_password",
      {
        request: { oldPassword: NEW_PASSWORD, newPassword: testPassword() },
      },
      120000,
    );
    changed = false;
    step("password restored", true, restored?.ok, restored?.ok === true);
    const reUnlocked = await invoke(
      conn,
      "vault_unlock",
      { password: testPassword() },
      120000,
    );
    step(
      "vault unlocked after restore",
      true,
      reUnlocked?.ok,
      reUnlocked?.ok === true,
    );
  } finally {
    if (changed) {
      await invoke(conn, "vault_change_password", {
        request: { oldPassword: NEW_PASSWORD, newPassword: testPassword() },
      }).catch(() => undefined);
    }
  }

  const enabledAgain = await enable(conn);
  step(
    "enable before disable",
    true,
    enabledAgain?.value?.biometricEnabled,
    enabledAgain?.value?.biometricEnabled === true,
  );
  const disabled = await invoke(conn, "vault_disable_biometric", {
    request: { password: testPassword() },
  });
  step("disable succeeds", true, disabled?.ok, disabled?.ok === true);
  step(
    "disable clears biometricEnabled",
    false,
    disabled?.value?.biometricEnabled,
    disabled?.value?.biometricEnabled === false,
  );
  const afterDisable = await invoke(conn, "vault_unlock_biometric", null, 10000);
  step(
    "unlock_biometric after disable reports unavailable",
    "BIOMETRIC_UNAVAILABLE",
    afterDisable?.error?.code,
    afterDisable?.ok === false &&
      afterDisable?.error?.code === "BIOMETRIC_UNAVAILABLE",
  );

  if (process.env.KEEL_BIOMETRIC_INVALIDATE === "1") {
    const listening = await listenEvents(conn, ["bio-invalidated"]);
    step("event listener attached", true, listening?.ok, listening?.ok === true);
    await clearEvents(conn);

    const enabledForInvalidation = await enable(conn);
    step(
      "enable before invalidation",
      true,
      enabledForInvalidation?.value?.biometricEnabled,
      enabledForInvalidation?.value?.biometricEnabled === true,
    );
    log("Add or remove a fingerprint now, then touch the sensor again.");
    await sleep(20000);
    const invalidated = await invoke(conn, "vault_unlock_biometric", null, 60000);
    await sleep(2500);
    await touch();
    const result = await invalidated;
    step(
      "invalidated key reports BIOMETRIC_KEY_INVALIDATED",
      "BIOMETRIC_KEY_INVALIDATED",
      result?.error?.code,
      result?.ok === false &&
        result?.error?.code === "BIOMETRIC_KEY_INVALIDATED",
    );
    const events = await readEvents(conn);
    step(
      "bio-invalidated event emitted",
      1,
      events.filter((event) => event.event === "bio-invalidated").length,
      events.filter((event) => event.event === "bio-invalidated").length === 1,
    );
    const afterInvalidation = await status(conn);
    step(
      "invalidated wrap is removed",
      false,
      afterInvalidation?.value?.biometricEnabled,
      afterInvalidation?.value?.biometricEnabled === false,
    );
  }

  await uiUnlock(conn);
  saveJson(dir, "status.json", await status(conn));
  saveScreenshot(dir, "after-cleanup.png");
});
