// 02 — soft lock gate is OFF this round: 130s in background must stay Unlocked.
import {
  advanceClock,
  backgroundHome,
  clearEvents,
  ensureHome,
  foreground,
  freshProcess,
  listenEvents,
  readEvents,
  runScenario,
  saveJson,
  saveScreenshot,
  sleep,
  status,
  topActivity,
  uiState,
} from "./lib.mjs";

await runScenario("02-soft-gate-off", async ({ dir, step }) => {
  const base = await freshProcess();
  const ensured = await ensureHome(base);
  const conn = ensured.conn;

  const listening = await listenEvents(conn, ["soft-locked", "app-locked"]);
  step("event listener attached", true, listening, listening?.ok === true);
  await clearEvents(conn);

  backgroundHome();
  await sleep(1200);
  const backgroundTop = topActivity();

  await advanceClock(conn, 130_000);

  await foreground();
  await sleep(2500); // KeelApp re-checks vaultStatus at 0ms and 1500ms.

  const st = await status(conn);
  const ui = await uiState(conn);
  const events = await readEvents(conn);

  step(
    "still on Home",
    true,
    { home: ui.home, soft: ui.soft, lock: ui.lock },
    ui.home === true && ui.soft === false && ui.lock === false,
  );
  step(
    "vault_status stays unlocked",
    "unlocked",
    st?.value?.state,
    st?.ok === true && st.value?.state === "unlocked",
  );
  step(
    "no soft-locked event",
    0,
    events.filter((e) => e.event === "soft-locked").length,
    events.filter((e) => e.event === "soft-locked").length === 0,
  );
  step(
    "no app-locked event",
    0,
    events.filter((e) => e.event === "app-locked").length,
    events.filter((e) => e.event === "app-locked").length === 0,
  );

  saveJson(dir, "status.json", st);
  saveJson(dir, "ui.json", ui);
  saveJson(dir, "events.json", events);
  saveJson(dir, "background.json", { backgroundTop, afterTop: topActivity() });
  saveScreenshot(dir, "after-resume.png");
});
