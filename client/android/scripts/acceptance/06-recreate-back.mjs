// 06 — recreate then BACK. Two triggers:
//   KEEL_RECREATE_MODE=always_finish (default) — "Don't keep activities"
//   KEEL_RECREATE_MODE=font_scale           — font_scale change
// KEEL_EXPECT_BACK=record|exit|stay controls the assertion (default record).
// KEEL_EXPECT_FONT_SCALE_RECREATE=0 asserts T7 stopped the recreate.
import {
  alive,
  backgroundHome,
  connect,
  ensureHome,
  foreground,
  freshProcess,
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
} from "./lib.mjs";

const MODE = process.env.KEEL_RECREATE_MODE || "always_finish";
const EXPECT_BACK = process.env.KEEL_EXPECT_BACK || "record";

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

      const expect = process.env.KEEL_EXPECT_FONT_SCALE_RECREATE;
      if (expect !== undefined) {
        const want = expect === "1";
        step(
          `font_scale recreate expected ${want}`,
          want,
          Boolean(found),
          want === Boolean(found),
        );
      } else {
        summary.note =
          "Pre-T7 font_scale recreates the Activity. After T7, set KEEL_EXPECT_FONT_SCALE_RECREATE=0.";
      }
    } finally {
      sh("settings put system font_scale 1.0");
    }
  } else {
    throw new Error(`unknown KEEL_RECREATE_MODE=${MODE}`);
  }

  const beforeBack = await uiState(active);
  pressBack();
  await sleep(1800);
  const top = topActivity();
  const exited = !top.includes(PKG);
  const after = await uiState(active).catch(() => null);

  if (EXPECT_BACK === "exit") {
    step("BACK exits the app", true, { exited, top }, exited);
  } else if (EXPECT_BACK === "stay") {
    step("BACK keeps the app", true, { exited, top }, !exited);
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
