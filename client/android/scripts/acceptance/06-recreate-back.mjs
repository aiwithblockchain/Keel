// 06 — recreate then BACK. Two assertions:
//   1. Lock screen: after the recreate, `vault_lock` puts up the LockScreen and
//      BACK must keep the app (its back handler consumes the press). Hard.
//   2. Home: after the recreate, BACK on Home must exit (no handler consumes,
//      the single-entry SPA history leaves canGoBack false).
// KEEL_RECREATE_MODE=always_finish (default) | font_scale picks the trigger.
// KEEL_EXPECT_BACK=exit (default) | stay | record governs the Home assertion.
// KEEL_EXPECT_FONT_SCALE_RECREATE=1 (default) asserts font_scale still recreates.
import {
  alive,
  backgroundHome,
  connect,
  ensureHome,
  foreground,
  freshProcess,
  invoke,
  pageTargets,
  PKG,
  pressBack,
  runScenario,
  saveJson,
  saveScreenshot,
  settleUi,
  sh,
  sleep,
  topActivity,
  uiState,
  uiUnlock,
  waitForPage,
  waitForSelector,
} from "./lib.mjs";

const MODE = process.env.KEEL_RECREATE_MODE || "always_finish";
const EXPECT_BACK = process.env.KEEL_EXPECT_BACK || "exit";

async function waitForNewTarget(beforeIds, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (const page of await pageTargets()) {
      if (beforeIds.has(page.id)) continue;
      try {
        const conn = await connect(page.webSocketDebuggerUrl);
        const age = await conn.evaluate("Math.round(performance.now())");
        if (typeof age === "number" && age >= 0 && age < 10000) {
          return { page, conn, ageMs: age };
        }
        conn.ws.close();
      } catch {
        // Target may be mid-navigation.
      }
    }
    await sleep(150);
  }
  return null;
}

// Positive scenario: after the recreate, lock the vault through the normal
// command surface, then press BACK on the LockScreen. The LockScreen
// subscribes a back handler that always consumes, so the JS seam returns true
// and the native fallback (goBack/finishAffinity) must not run.
async function lockThenBackKeepsApp(dir, step, conn) {
  const locked = await invoke(conn, "vault_lock", { reason: "manual" });
  step("vault_lock accepted after recreate", true, locked?.ok, locked?.ok === true);

  const lockVisible = await waitForSelector(conn, ".lock-screen", 15000);
  const before = await uiState(conn);
  saveJson(dir, "before-lock-back.json", before);
  step(
    "lock screen visible before BACK",
    true,
    { visible: lockVisible, lock: before.lock, lockInput: before.lockInput },
    before.lock === true && before.lockInput === true,
  );

  // Let the boot guard release (Rust releases it ~1.5s after the page load) so
  // this BACK exercises the LockScreen/JS seam, not the recreate swallow.
  await sleep(2000);
  pressBack();
  await sleep(1500);
  const top = topActivity();
  const exited = !top.includes(PKG);
  const after = await uiState(conn).catch(() => null);
  step(
    "BACK on the lock screen keeps the app after recreate",
    true,
    { exited, top, lock: after?.lock, pid: alive() },
    !exited && after?.lock === true && Boolean(alive()),
  );

  // Leave the app on Home so the original Home BACK scenario can run.
  const unlocked = await uiUnlock(conn);
  step("cleanup: unlock after lock-screen BACK", true, unlocked, unlocked?.ok === true);
  await waitForSelector(conn, ".chats, .home-placeholder", 15000);
}

await runScenario("06-recreate-back", async ({ dir, summary, step }) => {
  let base;
  let active;
  let beforeIds;
  let recreate;

  if (MODE === "always_finish") {
    try {
      sh("settings put global always_finish_activities 1");
    } catch (error) {
      summary.skipped = true;
      summary.reason = `cannot set always_finish_activities: ${error}`;
      step("skip: setting not writable", "skip", "skip", true);
      return;
    }
    try {
      base = await freshProcess();
      const ensured = await ensureHome(base);
      active = ensured.conn;
      beforeIds = new Set((await pageTargets()).map((p) => p.id));

      backgroundHome();
      await sleep(1500);
      await foreground();
      await sleep(1500);

      const found = await waitForNewTarget(beforeIds, 20000);
      recreate = {
        mode: MODE,
        beforeIds: [...beforeIds],
        newTarget: found?.page?.id ?? null,
        ageAtAttach: found?.ageMs ?? null,
        recreated: Boolean(found),
        pid: alive(),
      };
      active = found?.conn ?? active;
      await settleUi(active, 30000);
      step("app did not crash after recreate", true, alive(), Boolean(alive()));
      await lockThenBackKeepsApp(dir, step, active);
    } finally {
      sh("settings put global always_finish_activities 0");
    }
  } else if (MODE === "font_scale") {
    base = await freshProcess();
    const ensured = await ensureHome(base);
    active = ensured.conn;
    beforeIds = new Set((await pageTargets()).map((p) => p.id));

    try {
      sh("settings put system font_scale 1.15");
      const found = await waitForNewTarget(beforeIds, 20000);
      recreate = {
        mode: MODE,
        beforeIds: [...beforeIds],
        newTarget: found?.page?.id ?? null,
        ageAtAttach: found?.ageMs ?? null,
        recreated: Boolean(found),
        pid: alive(),
      };
      active = found?.conn ?? active;
      await settleUi(active, 30000);

      // font_scale still recreates the Activity: WebView reads fontScale at
      // creation/adopt and onConfigurationChanged does not update it.
      const expect = process.env.KEEL_EXPECT_FONT_SCALE_RECREATE ?? "1";
      const want = expect === "1";
      step(
        `font_scale recreate expected ${want}`,
        want,
        Boolean(found),
        want === Boolean(found),
      );
      await lockThenBackKeepsApp(dir, step, active);
    } finally {
      sh("settings put system font_scale 1.0");
    }
  } else {
    throw new Error(`unknown KEEL_RECREATE_MODE=${MODE}`);
  }

  // font_scale's revert in `finally` recreates the Activity again. Re-acquire
  // the live page and let its boot guard release before pressing on Home so
  // the assertion exercises the Home path, not the recreate swallow.
  if (MODE === "font_scale") {
    await sleep(1500);
    const live = await waitForPage(90000);
    if (live) active = live;
    await sleep(2000);
  }
  const beforeBack = await uiState(active);
  pressBack();
  await sleep(1800);
  const top = topActivity();
  const exited = !top.includes(PKG);
  const after = await uiState(active).catch(() => null);

  if (EXPECT_BACK === "exit") {
    step("BACK on Home exits the app", true, { exited, top }, exited);
  } else if (EXPECT_BACK === "stay") {
    step("BACK on Home keeps the app", true, { exited, top }, !exited);
  } else {
    summary.backExpectation = "recorded";
  }

  step(
    "no crash after BACK",
    true,
    { top, pid: alive() },
    Boolean(alive()) || exited,
  );

  saveJson(dir, "recreate.json", recreate);
  saveJson(dir, "before-back.json", beforeBack);
  saveJson(dir, "after-back.json", { top, exited, ui: after });
  saveScreenshot(dir, "after-back.png");
});
