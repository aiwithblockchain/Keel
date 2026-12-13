// 11 — B1 biometric enable, unlock, cancel.
// Precondition: strong biometrics enrolled on the device. On an emulator the
// fingerprint sensor is driven with `adb emu finger touch`; a physical device
// requires KEEL_BIOMETRIC_MANUAL=1 and a human touch.
import {
  adb,
  ensureHome,
  freshProcess,
  invoke,
  log,
  runScenario,
  saveJson,
  saveScreenshot,
  SERIAL,
  sh,
  sleep,
  status,
  testPassword,
  uiState,
  uiUnlock,
} from "./lib.mjs";

const EMULATOR = SERIAL.startsWith("emulator-");
const MANUAL = process.env.KEEL_BIOMETRIC_MANUAL === "1";
const AUTO_CANCEL = process.env.KEEL_AUTO_CANCEL === "1";
const SAMSUNG_PROMPT = "com.samsung.android.biometrics.app.setting";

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

async function waitForSamsungPrompt(timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if (sh(`dumpsys window windows | grep -m1 ${SAMSUNG_PROMPT}`)) {
        return true;
      }
    } catch {
      // adb race while the system prompt window is being created.
    }
    await sleep(250);
  }
  return false;
}

function nodeAttr(tag, name) {
  const match = tag.match(new RegExp(`${name}="([^"]*)"`));
  return match?.[1] ?? "";
}

/** Finds a negative/cancel node and returns its screen-space center. */
function findCancelButton(xml) {
  for (const tag of xml.matchAll(/<node\b[^>]*>/g)) {
    const label = [
      nodeAttr(tag[0], "text"),
      nodeAttr(tag[0], "content-desc"),
      nodeAttr(tag[0], "resource-id"),
    ]
      .join(" ")
      .toLowerCase();
    if (
      !/cancel|取消|negative|dismiss|button_negative|button2/.test(label)
    ) {
      continue;
    }
    const bounds = nodeAttr(tag[0], "bounds").match(
      /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/,
    );
    if (!bounds) continue;
    return {
      x: Math.round((Number(bounds[1]) + Number(bounds[3])) / 2),
      y: Math.round((Number(bounds[2]) + Number(bounds[4])) / 2),
      label: label.trim(),
    };
  }
  return null;
}

async function clickCancelFallback() {
  try {
    adb("shell", "uiautomator dump /sdcard/keel-cancel.xml");
    const xml = sh("cat /sdcard/keel-cancel.xml");
    const button = findCancelButton(xml);
    if (!button) {
      log("uiautomator fallback: no negative/cancel button found");
      return false;
    }
    log(`uiautomator fallback: tapping "${button.label}" at ${button.x},${button.y}`);
    adb("shell", `input tap ${button.x} ${button.y}`);
    return true;
  } catch (error) {
    log(`uiautomator fallback failed: ${error?.message || error}`);
    return false;
  }
}

async function autoCancel(cancelling) {
  if (!(await waitForSamsungPrompt(10000))) {
    log(`auto-cancel: ${SAMSUNG_PROMPT} not found; no key sent`);
    return;
  }
  await sleep(1000);
  log("auto-cancel: sending KEYCODE_BACK");
  adb("shell", "input keyevent KEYCODE_BACK");
  const settled = await Promise.race([
    cancelling.then(
      () => true,
      () => true,
    ),
    sleep(3000).then(() => false),
  ]);
  if (!settled) {
    log("auto-cancel: no result 3s after BACK; trying negative button");
    await clickCancelFallback();
  }
}

async function cancel(cancelling) {
  if (AUTO_CANCEL && !EMULATOR) {
    await autoCancel(cancelling);
    return;
  }
  await waitForPrompt();
  if (EMULATOR) {
    adb("shell", "input", "keyevent", "KEYCODE_BACK");
    return;
  }
  log("Cancel the biometric prompt now (manual acceptance).");
  await sleep(5000);
}

await runScenario("11-biometric-enable-unlock", async ({ dir, summary, step }) => {
  const base = await freshProcess();
  const ensured = await ensureHome(base);

  const st = await status(ensured.conn);
  if (
    !st?.ok ||
    st.value?.biometric !== "available" ||
    st.value?.strongBiometric !== true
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

  // Start from a clean disabled state if a previous run left it enabled.
  if (st.value.biometricEnabled === true) {
    const disabled = await invoke(
      ensured.conn,
      "vault_disable_biometric",
      { request: { password: testPassword() } },
      30000,
    );
    step("cleanup disable succeeds", true, disabled, disabled?.ok === true);
  }

  const enabling = invoke(
    ensured.conn,
    "vault_enable_biometric",
    { request: { password: testPassword() } },
    60000,
  );
  await sleep(2500);
  await touch();
  const enabled = await enabling;
  step("enable returns VaultStatus", true, enabled?.ok, enabled?.ok === true);
  step(
    "biometricEnabled is true",
    true,
    enabled?.value?.biometricEnabled,
    enabled?.value?.biometricEnabled === true,
  );

  const locked = await invoke(ensured.conn, "vault_lock", { reason: "manual" });
  step("manual lock", "locked", locked?.value?.state, locked?.value?.state === "locked");

  const unlocking = invoke(ensured.conn, "vault_unlock_biometric", null, 60000);
  await sleep(2500);
  await touch();
  const unlocked = await unlocking;
  step("biometric unlock succeeds", true, unlocked?.ok, unlocked?.ok === true);
  step(
    "vault is unlocked",
    "unlocked",
    unlocked?.value?.state,
    unlocked?.value?.state === "unlocked",
  );

  const lockedAgain = await invoke(ensured.conn, "vault_lock", { reason: "manual" });
  step(
    "second manual lock",
    "locked",
    lockedAgain?.value?.state,
    lockedAgain?.value?.state === "locked",
  );

  const cancelling = invoke(ensured.conn, "vault_unlock_biometric", null, 60000);
  await sleep(2500);
  await cancel(cancelling);
  const cancelled = await cancelling;
  step(
    "cancel maps to BIOMETRIC_CANCELLED",
    "BIOMETRIC_CANCELLED",
    cancelled?.error?.code,
    cancelled?.ok === false && cancelled?.error?.code === "BIOMETRIC_CANCELLED",
  );
  const afterCancel = await status(ensured.conn);
  step(
    "vault stays locked after cancel",
    "locked",
    afterCancel?.value?.state,
    afterCancel?.value?.state === "locked",
  );

  await uiUnlock(ensured.conn);
  saveJson(dir, "status-after.json", await status(ensured.conn));
  saveJson(dir, "ui.json", await uiState(ensured.conn));
  saveScreenshot(dir, "after-biometric.png");
});
