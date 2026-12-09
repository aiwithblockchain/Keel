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
  listenEvents,
  readEvents,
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

  // Attach the listener before the UI assertions so a spurious lock event
  // after the cold start is observed directly, not inferred from the UI.
  const listening = await listenEvents(live, ["soft-locked", "app-locked"]);
  step("event listener attached", true, listening, listening?.ok === true);

  const state = await settleUi(live, 60000);
  const st = await invoke(live, "vault_status");
  // Give the shell's async resume task time to run before counting events.
  await sleep(1500);
  const events = await readEvents(live);
  const appLocked = events.filter((e) => e.event === "app-locked");
  const softLocked = events.filter((e) => e.event === "soft-locked");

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
  // A cold start with an already-locked vault is not an unlock→lock
  // transition: the lock screen must come from coreInit/status, not an event.
  step(
    "cold start emits no app-locked event",
    0,
    appLocked.length,
    appLocked.length === 0,
  );
  step(
    "cold start emits no soft-locked event",
    0,
    softLocked.length,
    softLocked.length === 0,
  );

  saveJson(dir, "ui.json", state);
  saveJson(dir, "status.json", st);
  saveJson(dir, "events.json", events);
  saveScreenshot(dir, "cold-start-lock.png");
  saveJson(dir, "top.json", { top: topActivity(), pid, resumeMs });
});
