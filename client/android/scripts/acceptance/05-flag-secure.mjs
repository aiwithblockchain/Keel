// 05 — FLAG_SECURE around hard-lock resume.
// This is the T3 acceptance surface; T1 only preserves current behavior.
import {
  ACTIVITY,
  adb,
  advanceClock,
  backgroundHome,
  ensureHome,
  freshProcess,
  lumaOf,
  runScenario,
  saveJson,
  saveScreenshot,
  saveText,
  secureWindowInfo,
  sleep,
  status,
  uiState,
  uiUnlock,
  waitForResume,
} from "./lib.mjs";

const HARD_LOCK_MS = 3_600_000;

await runScenario("05-flag-secure", async ({ dir, summary, step }) => {
  const base = await freshProcess();
  const ensured = await ensureHome(base);
  const conn = ensured.conn;

  backgroundHome();
  await sleep(1200);
  await advanceClock(conn, HARD_LOCK_MS + 1);

  const before = secureWindowInfo();
  step(
    "precondition: FLAG_SECURE off while unlocked",
    false,
    { secure: before.secure },
    before.secure === false,
  );

  adb("shell", `am start -n ${ACTIVITY}`);
  const startedAt = Date.now();
  const samples = [];
  for (let i = 0; i < 10; i += 1) {
    await sleep(120);
    const info = secureWindowInfo();
    let luma = null;
    let png = null;
    try {
      png = saveScreenshot(dir, `resume-${String(i).padStart(2, "0")}.png`, {
        strict: true,
      });
      luma = lumaOf(png);
    } catch (error) {
      luma = { error: String(error) };
    }
    samples.push({
      atMs: Date.now() - startedAt,
      secure: info.secure,
      windowLine: info.windowLine,
      luma,
      png,
    });
    if (i === 0) saveText(dir, "dumpsys-window-first.txt", info.dump);
  }
  await waitForResume(60000);
  await sleep(1500);

  const st = await status(conn);
  const ui = await uiState(conn);
  const lockedSample = samples.find((s) => s.secure === true);
  const blackSample = samples.find(
    (s) =>
      s.secure === true &&
      s.luma &&
      typeof s.luma.meanLuma === "number" &&
      s.luma.meanLuma < 16 &&
      s.luma.blackRatio > 0.95,
  );

  step(
    "hard lock screen is visible",
    true,
    { lock: ui.lock, lockInput: ui.lockInput },
    ui.lock === true && ui.lockInput === true,
  );
  step(
    "vault_status is locked",
    "locked",
    st?.value?.state,
    st?.ok === true && st.value?.state === "locked",
  );
  step(
    "FLAG_SECURE seen on the app window after resume",
    true,
    { seen: Boolean(lockedSample), atMs: lockedSample?.atMs ?? null },
    Boolean(lockedSample),
  );

  const strict = process.env.KEEL_STRICT_SECURE === "1";
  if (strict) {
    step(
      "secure screencap is black",
      true,
      blackSample
        ? { atMs: blackSample.atMs, luma: blackSample.luma }
        : "no black secure sample",
      Boolean(blackSample),
    );
  } else {
    summary.note =
      "Set KEEL_STRICT_SECURE=1 to require a black screencap. T1 preserves the known timing window; T3 owns this scenario.";
  }

  // Unlock and check the flag is released (current behavior should release it).
  const unlocked = await uiUnlock(conn);
  step("unlock succeeds", true, unlocked, unlocked?.ok === true);
  await sleep(1200);
  const afterUnlock = secureWindowInfo();
  const afterUi = await uiState(conn);
  const afterPng = saveScreenshot(dir, "after-unlock.png", { strict: true });
  const afterLuma = lumaOf(afterPng);

  step(
    "FLAG_SECURE clears after unlock",
    false,
    { secure: afterUnlock.secure },
    afterUnlock.secure === false,
  );
  step(
    "Home is visible after unlock",
    true,
    afterUi.home,
    afterUi.home === true,
  );

  saveJson(dir, "status.json", st);
  saveJson(dir, "ui.json", ui);
  saveJson(dir, "samples.json", samples);
  saveJson(dir, "after-unlock.json", {
    secure: afterUnlock.secure,
    windowLine: afterUnlock.windowLine,
    luma: afterLuma,
  });
  saveText(dir, "dumpsys-window-final.txt", afterUnlock.dump);
});
