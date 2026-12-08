// 00 — establish a known vault and Home screen.
// Optional KEEL_CLEAR=1 wipes app data first (destroys the vault).
import {
  adb,
  APK,
  connectApp,
  ensureHome,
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

  if (process.env.KEEL_CLEAR === "1") {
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
});
