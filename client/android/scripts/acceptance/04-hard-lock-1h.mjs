// 04 — 1h hard lock: background, advance the debug clock past 1h, resume.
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
  uiState,
} from "./lib.mjs";

const HARD_LOCK_MS = 3_600_000;

await runScenario("04-hard-lock-1h", async ({ dir, step }) => {
  const base = await freshProcess();
  const ensured = await ensureHome(base);
  const conn = ensured.conn;

  const listening = await listenEvents(conn, ["soft-locked", "app-locked"]);
  step("event listener attached", true, listening, listening?.ok === true);
  await clearEvents(conn);

  backgroundHome();
  await sleep(1200);
  // Offset must be applied after the background sample, before the foreground
  // sample; otherwise both samples shift equally and elapsed stays 0.
  await advanceClock(conn, HARD_LOCK_MS + 1);

  await foreground();
  await sleep(2500);

  const st = await status(conn);
  const ui = await uiState(conn);
  const events = await readEvents(conn);
  const appLocked = events.filter((e) => e.event === "app-locked");
  const soft = events.filter((e) => e.event === "soft-locked");

  step(
    "hard lock screen is visible",
    true,
    { lock: ui.lock, lockInput: ui.lockInput, soft: ui.soft },
    ui.lock === true && ui.lockInput === true && ui.soft === false,
  );
  step(
    "vault_status is locked",
    "locked",
    st?.value?.state,
    st?.ok === true && st.value?.state === "locked",
  );
  step("exactly one app-locked event", 1, appLocked.length, appLocked.length === 1);
  step(
    "app-locked reason is timeout",
    "timeout",
    appLocked[0]?.payload?.reason,
    appLocked[0]?.payload?.reason === "timeout",
  );
  step("no soft-locked event (hard wins)", 0, soft.length, soft.length === 0);

  saveJson(dir, "status.json", st);
  saveJson(dir, "ui.json", ui);
  saveJson(dir, "events.json", events);
  saveScreenshot(dir, "hard-lock.png");
});
