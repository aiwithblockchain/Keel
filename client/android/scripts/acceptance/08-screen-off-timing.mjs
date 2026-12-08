// 08 — screen-off timing: screen-off counts as background; wake judges by
// elapsed. Two cases: 130s (gate off -> Home) and >1h (hard lock).
import {
  advanceClock,
  clearEvents,
  ensureHome,
  foreground,
  freshProcess,
  listenEvents,
  readEvents,
  runScenario,
  saveJson,
  saveScreenshot,
  screenOff,
  screenOn,
  sleep,
  status,
  topActivity,
  uiState,
} from "./lib.mjs";

const HARD_LOCK_MS = 3_600_000;

async function runCase(offsetMs) {
  const base = await freshProcess();
  const ensured = await ensureHome(base);
  const conn = ensured.conn;
  const listening = await listenEvents(conn, ["soft-locked", "app-locked"]);
  await clearEvents(conn);

  const beforeTop = topActivity();
  screenOff();
  await sleep(5000); // screen-off -> onPause/onStop may take a few seconds
  const duringTop = topActivity();
  await advanceClock(conn, offsetMs);
  screenOn();
  await sleep(1000);
  await foreground();
  await sleep(2500);

  const st = await status(conn);
  const ui = await uiState(conn);
  const events = await readEvents(conn);
  return { conn, st, ui, events, beforeTop, duringTop, listening };
}

await runScenario("08-screen-off-timing", async ({ dir, step }) => {
  const soft = await runCase(130_000);
  step("listener attached (soft case)", true, soft.listening, soft.listening?.ok === true);
  step(
    "130s screen-off stays on Home",
    true,
    { home: soft.ui.home, soft: soft.ui.soft, lock: soft.ui.lock },
    soft.ui.home === true && soft.ui.soft === false && soft.ui.lock === false,
  );
  step(
    "130s screen-off keeps status unlocked",
    "unlocked",
    soft.st?.value?.state,
    soft.st?.ok === true && soft.st.value?.state === "unlocked",
  );
  step(
    "130s screen-off emits no lock events",
    0,
    soft.events.filter(
      (e) => e.event === "soft-locked" || e.event === "app-locked",
    ).length,
    soft.events.filter(
      (e) => e.event === "soft-locked" || e.event === "app-locked",
    ).length === 0,
  );

  const hard = await runCase(HARD_LOCK_MS + 1);
  step("listener attached (hard case)", true, hard.listening, hard.listening?.ok === true);
  step(
    ">1h screen-off shows the hard lock screen",
    true,
    { lock: hard.ui.lock, lockInput: hard.ui.lockInput },
    hard.ui.lock === true && hard.ui.lockInput === true,
  );
  step(
    ">1h screen-off status is locked",
    "locked",
    hard.st?.value?.state,
    hard.st?.ok === true && hard.st.value?.state === "locked",
  );
  step(
    ">1h screen-off emits app-locked timeout",
    "timeout",
    hard.events.find((e) => e.event === "app-locked")?.payload?.reason,
    hard.events.filter((e) => e.event === "app-locked").length === 1 &&
      hard.events.find((e) => e.event === "app-locked")?.payload?.reason ===
        "timeout",
  );

  saveJson(dir, "soft-case.json", {
    status: soft.st,
    ui: soft.ui,
    events: soft.events,
    beforeTop: soft.beforeTop,
    duringTop: soft.duringTop,
  });
  saveJson(dir, "hard-case.json", {
    status: hard.st,
    ui: hard.ui,
    events: hard.events,
    beforeTop: hard.beforeTop,
    duringTop: hard.duringTop,
  });
  saveScreenshot(dir, "after-wake-soft.png");
});
