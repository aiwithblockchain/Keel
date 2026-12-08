// 12 — B1 soft lock: 130s background with biometrics enabled shows the soft
// lock screen and its biometric button resolves with a sensor touch.
import {
  adb,
  advanceClock,
  backgroundHome,
  ensureHome,
  foreground,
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
  uiState,
} from "./lib.mjs";

const EMULATOR = SERIAL.startsWith("emulator-");
const MANUAL = process.env.KEEL_BIOMETRIC_MANUAL === "1";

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

await runScenario("12-biometric-soft-lock", async ({ dir, summary, step }) => {
  const base = await freshProcess();
  const ensured = await ensureHome(base);
  const st = await status(ensured.conn);

  if (st?.value?.biometricEnabled !== true) {
    summary.skipped = true;
    summary.reason = "biometric unlock is not enabled; run 11 first";
    return;
  }
  if (!EMULATOR && !MANUAL) {
    summary.skipped = true;
    summary.reason = "physical device requires KEEL_BIOMETRIC_MANUAL=1";
    return;
  }

  backgroundHome();
  await sleep(1200);
  await advanceClock(ensured.conn, 130_000);
  await foreground();
  await sleep(2500);

  const soft = await uiState(ensured.conn);
  step("soft lock screen is visible", true, soft?.soft, soft?.soft === true);
  const button = await ensured.conn.evaluate(
    `document.querySelector(".lock-main.soft .primary")?.textContent?.trim() ?? null`,
  );
  step("soft screen offers biometrics", true, button, !!button);

  await ensured.conn.evaluate(
    `document.querySelector(".lock-main.soft .primary")?.click()`,
  );
  await touch();

  let home = null;
  const start = Date.now();
  while (Date.now() - start < 10000) {
    home = await uiState(ensured.conn);
    if (home?.home) {
      break;
    }
    await sleep(300);
  }
  step("home is visible after soft unlock", true, home?.home, home?.home === true);

  const stAfter = await status(ensured.conn);
  step(
    "soft unlock keeps vault unlocked",
    "unlocked",
    stAfter?.value?.state,
    stAfter?.value?.state === "unlocked",
  );

  saveJson(dir, "status.json", stAfter);
  saveJson(dir, "ui.json", home);
  saveScreenshot(dir, "after-soft-unlock.png");
});
