// 03 — soft lock gate ON. Reserved for after B1 (biometric enablement).
// This round the shell hard-codes gate=false, so the scenario skips unless
// KEEL_SOFT_GATE=1 explicitly asks for the future behavior.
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

await runScenario("03-soft-gate-on", async ({ dir, summary, step }) => {
  if (process.env.KEEL_SOFT_GATE !== "1") {
    summary.skipped = true;
    summary.reason =
      "soft lock gate is hard-coded false in T1/T5; set KEEL_SOFT_GATE=1 after B1";
    step("skip gate-on until B1", "skip", "skip", true);
    return;
  }

  const base = await freshProcess();
  const ensured = await ensureHome(base);
  const conn = ensured.conn;

  const listening = await listenEvents(conn, ["soft-locked", "app-locked"]);
  step("event listener attached", true, listening, listening?.ok === true);
  await clearEvents(conn);

  backgroundHome();
  await sleep(1200);
  await advanceClock(conn, 130_000);
  await foreground();
  await sleep(2500);

  const st = await status(conn);
  const ui = await uiState(conn);
  const events = await readEvents(conn);

  step(
    "soft lock screen is visible",
    true,
    { soft: ui.soft, lock: ui.lock },
    ui.soft === true && ui.lock === true,
  );
  step(
    "soft lock does not change vault_status",
    "unlocked",
    st?.value?.state,
    st?.ok === true && st.value?.state === "unlocked",
  );
  step(
    "exactly one soft-locked event",
    1,
    events.filter((e) => e.event === "soft-locked").length,
    events.filter((e) => e.event === "soft-locked").length === 1,
  );
  step(
    "no app-locked event",
    0,
    events.filter((e) => e.event === "app-locked").length,
    events.filter((e) => e.event === "app-locked").length === 0,
  );

  // The soft screen's "use password" path must land on the hard lock screen.
  await conn.evaluate(
    `document.querySelector(".lock-main.soft .ghost")?.click()`,
  );
  await sleep(500);
  const after = await uiState(conn);
  step(
    "use-password shows the hard lock screen",
    true,
    { lockInput: after.lockInput, soft: after.soft },
    after.lockInput === true && after.soft === false,
  );

  saveJson(dir, "status.json", st);
  saveJson(dir, "ui.json", ui);
  saveJson(dir, "events.json", events);
  saveJson(dir, "ui-after-use-password.json", after);
  saveScreenshot(dir, "soft-lock.png");
});
