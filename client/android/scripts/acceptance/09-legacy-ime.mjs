// 09 — API 34 legacy IME: focus the lock password field and verify the
// keyboard appears and the input stays visible (single shrink, no double gap).
import {
  ensureHome,
  freshProcess,
  imeInfo,
  lumaOf,
  pressBack,
  runScenario,
  saveJson,
  saveScreenshot,
  screenshotError,
  sleep,
  uiState,
  uiUnlock,
  waitForSelector,
} from "./lib.mjs";

const FORCE = process.env.KEEL_IME_FORCE === "1";

await runScenario("09-legacy-ime", async ({ dir, summary, step, device }) => {
  if (device.sdk !== 34 && !FORCE) {
    summary.skipped = true;
    summary.reason = `API ${device.sdk} is not 34; set KEEL_IME_FORCE=1 to run anyway`;
    step("skip non-API-34 device", "skip", "skip", true);
    return;
  }

  const base = await freshProcess();
  const ensured = await ensureHome(base);
  const conn = ensured.conn;

  const clicked = await conn.evaluate(`(() => {
    const button = document.querySelector(".chats .chats-head button:nth-of-type(2), .home-placeholder button.secondary");
    if (!button) {
      return {
        ok: false,
        buttons: [...document.querySelectorAll(".chats .chats-head button, .home-placeholder button")].map((b) => b.textContent),
      };
    }
    button.click();
    return { ok: true, label: button.textContent };
  })()`);
  step("manual lock button clicked", true, clicked, clicked?.ok === true);
  const lockInput = await waitForSelector(conn, ".lock-main input", 15000);
  step(
    "lock password input appears",
    true,
    lockInput,
    lockInput === true,
  );

  const rect = await conn.evaluate(`(() => {
    const input = document.querySelector(".lock-main input");
    const r = input.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  })()`);
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;

  // CDP input generates trusted events and uses CSS pixels; more reliable than
  // `adb shell input tap` on edge-to-edge windows.
  await conn.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  await conn.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  await sleep(1500);

  const sizes = await conn.evaluate(`({
    dpr: window.devicePixelRatio,
    innerHeight: window.innerHeight,
    innerWidth: window.innerWidth,
    visualHeight: window.visualViewport?.height ?? null,
    visualTop: window.visualViewport?.offsetTop ?? null,
    docClientHeight: document.documentElement.clientHeight,
    docScrollHeight: document.documentElement.scrollHeight,
    active: document.activeElement?.id || document.activeElement?.tagName || null,
    inputRect: (() => {
      const r = document.querySelector(".lock-main input")?.getBoundingClientRect();
      return r ? { top: r.top, bottom: r.bottom, height: r.height } : null;
    })()
  })`);
  const ime = imeInfo();

  // Functional assertions run before any screenshot: the lock screen window is
  // FLAG_SECURE on some builds, so screencap/luma is evidence only, never a gate.
  step(
    "password input has focus",
    "keel-lock-password",
    sizes.active,
    sizes.active === "keel-lock-password",
  );
  const imeVisible =
    ime.shown === true ||
    (typeof sizes.visualHeight === "number" &&
      sizes.visualHeight < sizes.innerHeight - 50);
  step(
    "IME is shown",
    true,
    {
      shown: ime.shown,
      innerHeight: sizes.innerHeight,
      visualHeight: sizes.visualHeight,
    },
    imeVisible,
  );

  const visible = Math.min(
    sizes.visualHeight ?? Number.POSITIVE_INFINITY,
    sizes.docClientHeight ?? Number.POSITIVE_INFINITY,
  );
  step(
    "input stays above the visible viewport bottom",
    true,
    { inputBottom: sizes.inputRect?.bottom, visible },
    Boolean(sizes.inputRect) && sizes.inputRect.bottom <= visible + 4,
  );

  const gapLayout = sizes.innerHeight - sizes.docClientHeight;
  const gapVisual =
    sizes.docClientHeight - (sizes.visualHeight ?? sizes.docClientHeight);

  if (process.env.KEEL_IME_EXPECT_SINGLE_SHRINK === "1") {
    step(
      "single shrink (layout viewport shrinks, visual viewport does not shrink again)",
      true,
      { gapLayout, gapVisual },
      !(gapLayout > 8 && gapVisual > 8),
    );
  }

  // Best-effort evidence: a FLAG_SECURE lock window, or a foldable's display
  // selection quirks, must not fail an otherwise passing functional check.
  let luma = null;
  const png = saveScreenshot(dir, "ime-open.png");
  if (!png) {
    summary.screenshotError = screenshotError() ?? "screenshot failed";
  } else {
    try {
      luma = lumaOf(png);
    } catch (error) {
      summary.screenshotError = String(error);
    }
  }
  const pngSecond = saveScreenshot(dir, "ime-open-second.png");
  if (!pngSecond) {
    summary.screenshotError ??= screenshotError() ?? "screenshot failed";
  } else {
    try {
      lumaOf(pngSecond);
    } catch (error) {
      summary.screenshotError ??= String(error);
    }
  }
  summary.imeSizes = { ...sizes, gapLayout, gapVisual, luma };

  saveJson(dir, "ime.json", ime);
  saveJson(dir, "sizes.json", { ...sizes, gapLayout, gapVisual, luma });
  saveJson(dir, "ui.json", await uiState(conn));

  // Back hides the IME first; then unlock to restore a clean Home.
  pressBack();
  await sleep(800);
  const afterBack = await uiState(conn);
  const unlocked = afterBack.lockInput ? await uiUnlock(conn) : { ok: true };
  step("restored to Home after hiding the IME", true, unlocked, unlocked?.ok === true);

  summary.note =
    "API 34 physical device (R3CRB0JSJPZ) is the target. On API 36 this runs only with KEEL_IME_FORCE=1.";
});
