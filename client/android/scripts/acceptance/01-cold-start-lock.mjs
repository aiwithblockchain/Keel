// 01 — cold start with an existing vault must show the locked screen.
import {
  ACTIVITY,
  adb,
  alive,
  connectApp,
  ensureHome,
  forceStop,
  forward,
  invoke,
  runScenario,
  saveJson,
  saveScreenshot,
  settleUi,
  sleep,
  topActivity,
  uiState,
  waitForPage,
  waitForResume,
} from "./lib.mjs";

await runScenario("01-cold-start-lock", async ({ dir, step }) => {
  // Ensure a vault exists and is persisted before killing the process.
  let conn = await connectApp();
  const ensured = await ensureHome(conn);
  conn = ensured.conn;

  const before = await invoke(conn, "vault_status");
  step(
    "precondition: vault unlocked before stop",
    "unlocked",
    before?.value?.state,
    before?.ok === true && before.value?.state === "unlocked",
  );

  forceStop();
  for (let i = 0; i < 50 && alive(); i += 1) await sleep(100);
  step("process is gone after force-stop", "", alive(), alive() === "");

  adb("shell", `am start -n ${ACTIVITY}`);
  const resumeMs = await waitForResume(120000);
  step("app resumes", true, resumeMs !== null, resumeMs !== null);
  await sleep(300);

  const pid = alive();
  step("app process is running", true, Boolean(pid), Boolean(pid));
  await forward(pid);
  const live = await waitForPage(120000);
  step("WebView page is visible", true, Boolean(live), Boolean(live));

  const state = await settleUi(live, 60000);
  const st = await invoke(live, "vault_status");

  step("lock screen is visible", true, state.lock, state.lock === true);
  step(
    "password input is present",
    true,
    state.lockInput,
    state.lockInput === true,
  );
  step(
    "vault_status is locked",
    "locked",
    st?.value?.state,
    st?.ok === true && st.value?.state === "locked",
  );

  saveJson(dir, "ui.json", state);
  saveJson(dir, "status.json", st);
  saveScreenshot(dir, "cold-start-lock.png");
  saveJson(dir, "top.json", { top: topActivity(), pid, resumeMs });
});
