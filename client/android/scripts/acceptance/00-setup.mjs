// 00 — establish/reuse this device's account and show Home.
// Existing vault data is reused by default (no uninstall/clear/new account).
// Explicit new-account mode: KEEL_CREATE_DEVICE_ACCOUNT=1 clears app data and
// creates a new per-device account through the APP UI.
// Explicit clear: KEEL_CLEAR=1 wipes app data first, then restores
// KEEL_DEVICE_MNEMONIC (explicit per-device recorded seed, no default) via the
// APP import UI or creates through the APP UI when no seed is supplied.
// With no vault at all, ensureHome restores KEEL_DEVICE_MNEMONIC if supplied,
// otherwise creates via the APP UI.
import {
  adb,
  APK,
  connectApp,
  ensureHome,
  explicitDeviceMnemonic,
  logcatClear,
  logcatTail,
  PKG,
  runScenario,
  saveJson,
  saveScreenshot,
  saveText,
  status,
  uiState,
} from "./lib.mjs";

await runScenario("00-setup", async ({ dir, summary, step }) => {
  logcatClear();

  const seedSelected = explicitDeviceMnemonic();
  if (seedSelected && process.env.KEEL_CREATE_DEVICE_ACCOUNT === "1") {
    throw new Error(
      "ambiguous provisioning: set KEEL_DEVICE_MNEMONIC to restore this device's existing account, " +
        "or set KEEL_CREATE_DEVICE_ACCOUNT=1 for a new UI account, not both.",
    );
  }
  if (
    process.env.KEEL_CLEAR === "1" ||
    process.env.KEEL_CREATE_DEVICE_ACCOUNT === "1"
  ) {
    adb("shell", `pm clear ${PKG}`);
    summary.cleared = true;
  }

  const conn = await connectApp();
  const ensured = await ensureHome(conn);
  const st = await status(ensured.conn);
  const ui = await uiState(ensured.conn);

  step(
    "vault is unlocked",
    "unlocked",
    st?.value?.state,
    st?.ok === true && st.value?.state === "unlocked",
  );
  step("Home is visible", true, ui.home, ui.home === true);
  step("no soft lock", false, ui.soft, ui.soft === false);

  saveJson(dir, "status.json", st);
  saveJson(dir, "ui.json", ui);
  saveText(dir, "apk.txt", APK);
  saveText(dir, "logcat-after.txt", logcatTail(200));
  saveScreenshot(dir, "home.png");

  summary.createdVault = ensured.created === true;
  summary.restoredVault = ensured.restored === true;
  summary.accountFlow = ensured.accountFlow || "existing-vault";
  summary.reusedExistingVault = ensured.accountFlow === "existing-vault";
});
