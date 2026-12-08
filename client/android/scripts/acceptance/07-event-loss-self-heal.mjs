// 07 — event-loss self-heal. The UI must converge from coreInit/vaultStatus
// even when the app-locked event is not delivered to the freshly loaded page.
// This is T6's acceptance surface; T1 only records the baseline.
import {
  advanceClock,
  backgroundHome,
  clearEvents,
  ensureHome,
  foreground,
  freshProcess,
  invoke,
  listenEvents,
  readEvents,
  runScenario,
  saveJson,
  saveScreenshot,
  settleUi,
  sleep,
  status,
  uiState,
  uiUnlock,
  waitForPage,
} from "./lib.mjs";

const HARD_LOCK_MS = 3_600_000;

await runScenario("07-event-loss-self-heal", async ({ dir, summary, step }) => {
  const base = await freshProcess();
  const ensured = await ensureHome(base);
  let conn = ensured.conn;

  const listening = await listenEvents(conn, ["soft-locked", "app-locked"]);
  step("event listener attached", true, listening, listening?.ok === true);
  await clearEvents(conn);

  // A. Normal path: the event is delivered and the UI locks.
  backgroundHome();
  await sleep(1200);
  await advanceClock(conn, HARD_LOCK_MS + 1);
  await foreground();
  await sleep(2500);

  const normalEvents = await readEvents(conn);
  const normalUi = await uiState(conn);
  const normalStatus = await status(conn);
  step(
    "normal resume shows the hard lock screen",
    true,
    { lock: normalUi.lock, lockInput: normalUi.lockInput },
    normalUi.lock === true && normalUi.lockInput === true,
  );
  step(
    "normal resume delivers app-locked",
    1,
    normalEvents.filter((e) => e.event === "app-locked").length,
    normalEvents.filter((e) => e.event === "app-locked").length === 1,
  );

  // B. Simulated loss: lock the core and reload the page in one step. The new
  // page has no listener and no event history; it must still show the lock
  // screen because coreInit/vaultStatus are authoritative.
  const unlocked = await uiUnlock(conn);
  step("reset: unlock before the loss simulation", true, unlocked, unlocked?.ok === true);
  await sleep(800);

  await conn
    .evaluate(`(async () => {
      try {
        await window.__TAURI_INTERNALS__.invoke("vault_lock", { reason: "timeout" });
      } catch (e) {
        // The assertion below catches a failed lock via vault_status.
      }
      location.reload();
      return true;
    })()`)
    .catch(() => undefined);

  await sleep(1000);
  const live = await waitForPage(90000);
  conn = live || conn;
  const postUi = await settleUi(conn, 60000);
  const postStatus = await status(conn);
  const postEvents = await readEvents(conn);

  step(
    "reloaded page shows the lock screen from coreInit/status",
    true,
    { lock: postUi.lock, lockInput: postUi.lockInput, events: postEvents.length },
    postUi.lock === true && postUi.lockInput === true,
  );
  step(
    "vault_status is locked after reload",
    "locked",
    postStatus?.value?.state,
    postStatus?.ok === true && postStatus.value?.state === "locked",
  );
  step(
    "no app-locked event survived the reload",
    0,
    postEvents.filter((e) => e.event === "app-locked").length,
    postEvents.filter((e) => e.event === "app-locked").length === 0,
  );

  summary.note =
    "Loss is simulated by locking and reloading the WebView; the new page has no event history. T6 owns the UI compensation logic.";

  saveJson(dir, "normal-events.json", normalEvents);
  saveJson(dir, "normal-status.json", normalStatus);
  saveJson(dir, "normal-ui.json", normalUi);
  saveJson(dir, "post-reload-status.json", postStatus);
  saveJson(dir, "post-reload-ui.json", postUi);
  saveJson(dir, "post-reload-events.json", postEvents);
  saveScreenshot(dir, "post-reload-lock.png");
});
