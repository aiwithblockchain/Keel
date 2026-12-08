// 10 — WebView version startup guard via CDP UA simulation.
//
// The guard threshold is 108 (es2021 needs 85, viewport interactive-widget needs
// 108). Instead of depending on the device's real WebView version, this scenario
// drives both branches on any qualified device (WebView >= 108) by overriding
// navigator.userAgent:
//
//   Stage A: simulate Chrome/58 with CDP, reload, expect the guard page.
//   Stage B: restore the original UA, reload, expect no guard and normal UI.
//
// The device's real WebView version and original UA are still recorded as
// evidence, but they never select a branch. If no CDP UA override works the
// scenario fails explicitly — it never falls back to a "normal" fake pass.
import {
  connectApp,
  ensureHome,
  runScenario,
  saveJson,
  saveScreenshot,
  settleUi,
  sh,
  sleep,
} from "./lib.mjs";

const MIN_CHROME_MAJOR = 108;
const FAKE_CHROME = "58.0.3029.110";
const FAKE_MARK = "Chrome/58";

function webviewInfo() {
  let dump = "";
  try {
    dump = sh("dumpsys webviewupdate");
  } catch (error) {
    return { error: String(error), package: null, version: null, dump };
  }
  const match =
    /Current WebView package[^\n]*?\(([^,]+),\s*([\d.]+)\)/.exec(dump) || [];
  return {
    package: match[1] ? match[1].trim() : null,
    version: match[2] || null,
    dump,
  };
}

// Keep the Android segment and swap only the Chrome version.
function buildGuardUa(originalUa) {
  if (originalUa.indexOf("Android") !== -1) {
    if (/Chrome\/[\d.]+/.test(originalUa)) {
      return originalUa.replace(/Chrome\/[\d.]+/, `Chrome/${FAKE_CHROME}`);
    }
    return `${originalUa} Chrome/${FAKE_CHROME}`;
  }
  return (
    "Mozilla/5.0 (Linux; Android 11; Keel) AppleWebKit/537.36 " +
    `(KHTML, like Gecko) Chrome/${FAKE_CHROME} Mobile Safari/537.36`
  );
}

function hasFakeUa(ua) {
  return typeof ua === "string" && ua.indexOf(FAKE_MARK) !== -1;
}

function guardNeededFor(major) {
  return major < MIN_CHROME_MAJOR;
}

// Boundary sanity, no device needed: 107 must be blocked, 108 must pass.
// The static check also requires guardNeededFor(107)/guardNeededFor(108).
if (!guardNeededFor(107) || guardNeededFor(108)) {
  throw new Error("MIN_CHROME_MAJOR boundary sanity failed (107 blocked, 108 allowed)");
}

function majorFromVersion(version) {
  if (!version) return null;
  const parsed = Number.parseInt(version.split(".")[0], 10);
  return Number.isFinite(parsed) ? parsed : null;
}

// lib.mjs `send` resolves for protocol errors too ({ id, error }), so every CDP
// call that matters must inspect `error` instead of assuming success.
async function sendCdp(conn, method, params = {}) {
  try {
    const res = await conn.send(method, params);
    if (res && res.error) return { ok: false, error: res.error };
    return { ok: true, result: res?.result };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

function elementInfo(expression) {
  return `(() => {
    const el = ${expression};
    if (!el) return { exists: false, children: 0, text: "" };
    return {
      exists: true,
      children: el.children.length,
      text: (el.innerText || "").slice(0, 200)
    };
  })()`;
}

function readGuardExpr() {
  return `(() => {
    const title = document.getElementById("keel-webview-guard-title");
    const message = document.getElementById("keel-webview-guard-message");
    const text = (el) => el ? (el.innerText || el.textContent || "") : null;
    return { title: text(title), message: text(message) };
  })()`;
}

function guardCopyOk(guard) {
  const title = guard?.title || "";
  const message = guard?.message || "";
  return (
    guard?.title !== null &&
    title.length > 0 &&
    /webview/i.test(`${title} ${message}`) &&
    /(更新|update)/i.test(message)
  );
}

async function readUa(conn) {
  // NOTE: conn.evaluate resolves undefined on a CDP protocol error; callers
  // treat that as "no UA", which fails closed and never yields a false pass.
  return conn.evaluate("navigator.userAgent").catch(() => null);
}

async function reloadAndWait(conn, timeoutMs = 30000) {
  // Mark the current document so the poll below cannot mistake the pre-reload
  // document (which may still report readyState=complete) for the new one.
  const token = `keel-reload-${Date.now()}-${Math.random()}`;
  let marked = null;
  try {
    marked = await conn.evaluate(
      `window.__keelReloadToken = ${JSON.stringify(token)}`,
    );
  } catch {
    marked = null;
  }
  // A failed token write means the page cannot be observed reliably; fail the
  // reload instead of swallowing it.
  if (marked !== token) return false;

  const reload = await sendCdp(conn, "Page.reload", { ignoreCache: false });
  if (!reload.ok) {
    try {
      await conn.evaluate("location.reload()");
    } catch {
      return false;
    }
  }
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await conn
      .evaluate(
        `({ ready: document.readyState, token: window.__keelReloadToken ?? null })`,
      )
      .catch(() => null);
    if (state?.ready === "complete" && state.token !== token) return true;
    await sleep(150);
  }
  return false;
}

/**
 * Try Network, then Emulation, then addScriptToEvaluateOnNewDocument until
 * navigator.userAgent reports Chrome/58. Network/Emulation are cleared before
 * the third tier so its effect is attributable. Protocol errors are recorded
 * with their `error` field, never treated as success.
 */
async function applyFakeUa(conn, fakeUa, originalUa) {
  const attempts = [];

  for (const method of [
    "Network.setUserAgentOverride",
    "Emulation.setUserAgentOverride",
  ]) {
    const res = await sendCdp(conn, method, { userAgent: fakeUa });
    if (!res.ok) {
      attempts.push({ method, effective: false, error: res.error });
      continue;
    }
    const ua = await readUa(conn);
    if (hasFakeUa(ua)) {
      attempts.push({ method, effective: true, ua });
      return { method, scriptId: null, ua, attempts };
    }
    attempts.push({ method, effective: false, ua });
  }

  // Clear the first two tiers before using the injection script.
  for (const method of [
    "Network.setUserAgentOverride",
    "Emulation.setUserAgentOverride",
  ]) {
    const res = await sendCdp(conn, method, { userAgent: originalUa || "" });
    attempts.push({
      method,
      phase: "clear-before-addScript",
      effective: false,
      ok: res.ok,
      error: res.ok ? undefined : res.error,
    });
  }

  // addScriptToEvaluateOnNewDocument only affects new documents, so it needs a
  // reload before it can be verified.
  const enable = await sendCdp(conn, "Page.enable");
  if (!enable.ok) {
    attempts.push({
      method: "Page.enable",
      effective: false,
      error: enable.error,
    });
  }
  const source =
    "Object.defineProperty(Navigator.prototype, 'userAgent', {" +
    " configurable: true, get: function () { return " +
    JSON.stringify(fakeUa) +
    "; } });";
  const res = await sendCdp(conn, "Page.addScriptToEvaluateOnNewDocument", {
    source,
  });
  const method = "Page.addScriptToEvaluateOnNewDocument";
  if (!res.ok || !res.result?.identifier) {
    attempts.push({
      method,
      effective: false,
      error: res.ok ? "missing script identifier" : res.error,
    });
    return { method: null, scriptId: null, ua: null, attempts };
  }
  const scriptId = res.result.identifier;
  const reloaded = await reloadAndWait(conn);
  const ua = await readUa(conn);
  if (hasFakeUa(ua)) {
    attempts.push({ method, effective: true, reloaded, ua });
    return { method, scriptId, ua, attempts };
  }
  attempts.push({ method, effective: false, reloaded, ua });
  return { method: null, scriptId, ua: null, attempts };
}

async function restoreOriginalUa(conn, originalUa, scriptId) {
  const restoredBy = [];
  let error = null;
  // NOTE: Network/Emulation restore errors are recorded in restoredBy but do
  // not set `error`; the later "no Chrome/58" assertion fails closed.
  for (const method of [
    "Network.setUserAgentOverride",
    "Emulation.setUserAgentOverride",
  ]) {
    const res = await sendCdp(conn, method, { userAgent: originalUa });
    if (res.ok) restoredBy.push(method);
    else restoredBy.push(`${method}: error ${JSON.stringify(res.error)}`);
  }
  if (scriptId) {
    const res = await sendCdp(conn, "Page.removeScriptToEvaluateOnNewDocument", {
      identifier: scriptId,
    });
    if (!res.ok) {
      // Leaving the injection active would silently keep the fake UA; surface
      // it as a failure instead of recording success.
      error = res.error;
    } else {
      restoredBy.push("Page.removeScriptToEvaluateOnNewDocument");
    }
  }
  return { restoredBy, error };
}

await runScenario("10-webview-guard", async ({ dir, summary, step, device }) => {
  const conn = await connectApp();

  const webview = webviewInfo();
  const originalUa = await readUa(conn);
  const fakeUa = buildGuardUa(originalUa || "");

  // Device baseline: the two-stage simulation is only meaningful on a device
  // that actually supports the threshold. dumpsys first, UA Chrome major as a
  // fallback; never guess below threshold.
  const webviewMajor = majorFromVersion(webview.version);
  const uaMajorMatch = /Chrome\/(\d+)/.exec(originalUa || "");
  const uaMajor = uaMajorMatch ? Number(uaMajorMatch[1]) : null;
  const baselineMajor = webviewMajor !== null ? webviewMajor : uaMajor;
  const baselineSource =
    webviewMajor !== null
      ? "dumpsys webviewupdate"
      : uaMajor !== null
        ? "ua Chrome major"
        : "unknown";

  const evidence = {
    device,
    webview,
    threshold: MIN_CHROME_MAJOR,
    originalUa,
    fakeUa,
    baseline: { major: baselineMajor, source: baselineSource },
    stageA: null,
    stageB: null,
  };
  summary.webview = {
    package: webview.package,
    version: webview.version,
    originalUa,
    fakeUa,
    threshold: MIN_CHROME_MAJOR,
    baselineMajor,
    baselineSource,
  };
  saveJson(dir, "webview.json", evidence);

  step(
    "device WebView baseline is readable (dumpsys or UA)",
    "a Chrome major version",
    { webviewMajor, uaMajor },
    baselineMajor !== null,
  );
  step(
    `device baseline must be WebView >= ${MIN_CHROME_MAJOR}`,
    `>= ${MIN_CHROME_MAJOR}`,
    { major: baselineMajor, source: baselineSource },
    baselineMajor !== null && !guardNeededFor(baselineMajor),
  );

  // --- Stage A: simulated old WebView must show the guard -----------------
  const applied = await applyFakeUa(conn, fakeUa, originalUa || "");
  evidence.stageA = {
    name: "guard",
    uaBefore: originalUa,
    method: applied.method,
    scriptId: applied.scriptId,
    attempts: applied.attempts,
    uaAfterOverride: applied.ua,
  };
  summary.uaSimulation = {
    method: applied.method,
    attempts: applied.attempts,
    stageA: evidence.stageA,
  };
  saveJson(dir, "webview.json", evidence);

  step(
    "UA override unavailable: no CDP method changed navigator.userAgent to Chrome/58",
    "Network / Emulation / Page.addScriptToEvaluateOnNewDocument effective",
    applied.attempts,
    applied.method !== null,
  );

  const reloadedA = await reloadAndWait(conn);
  const uaOnGuardPage = await readUa(conn);
  step(
    "stage A: page reloads with simulated UA",
    "readyState complete",
    reloadedA,
    reloadedA,
  );
  step(
    "stage A: simulated Chrome/58 is active after reload",
    true,
    uaOnGuardPage,
    hasFakeUa(uaOnGuardPage),
  );

  const guardA = await conn.evaluate(readGuardExpr());
  const appA = await conn.evaluate(elementInfo(`document.getElementById("app")`));
  // The app mounts only #app on Android; #root belongs to desktop/dev harnesses
  // and is not asserted here.
  const appEmpty = !appA?.exists || appA.children === 0;

  evidence.stageA = {
    ...evidence.stageA,
    reloaded: reloadedA,
    uaAfterReload: uaOnGuardPage,
    guard: guardA,
    app: appA,
  };
  summary.uaSimulation.stageA = evidence.stageA;
  saveJson(dir, "webview.json", evidence);

  step(
    "stage A: #keel-webview-guard-title appears",
    true,
    { guard: guardA },
    Boolean(
      guardA &&
        typeof guardA.title === "string" &&
        guardA.title.length > 0,
    ),
  );
  step(
    "stage A: guard copy names WebView and asks for an update",
    true,
    { title: guardA?.title, message: guardA?.message },
    guardCopyOk(guardA),
  );
  step(
    "stage A: #app stays empty behind the guard",
    true,
    { app: appA },
    appEmpty,
  );
  saveScreenshot(dir, "webview-guard.png");

  // --- Stage B: restored UA must render the normal UI ---------------------
  const restored = await restoreOriginalUa(
    conn,
    originalUa || "",
    applied.scriptId,
  );
  const reloadedB = restored.error ? false : await reloadAndWait(conn);
  const uaAfterRestore = await readUa(conn);
  evidence.stageB = {
    name: "normal",
    uaBefore: uaOnGuardPage,
    restoredBy: restored.restoredBy,
    restoreError: restored.error,
    reloaded: reloadedB,
    uaAfterRestore,
  };
  summary.uaSimulation.stageB = evidence.stageB;
  saveJson(dir, "webview.json", evidence);

  step(
    "stage B: UA injection script removed",
    null,
    restored.error,
    restored.error === null,
  );
  step(
    "stage B: page reloads after restoring the original UA",
    "readyState complete",
    reloadedB,
    reloadedB,
  );
  step(
    "stage B: original UA is restored (no Chrome/58)",
    true,
    uaAfterRestore,
    typeof uaAfterRestore === "string" &&
      uaAfterRestore.indexOf(FAKE_MARK) === -1,
  );

  const guardB = await conn.evaluate(readGuardExpr());
  evidence.stageB = { ...evidence.stageB, guard: guardB };
  summary.uaSimulation.stageB = evidence.stageB;
  saveJson(dir, "webview.json", evidence);
  step(
    "stage B: #keel-webview-guard-title is absent",
    null,
    guardB?.title,
    guardB?.title === null && !guardCopyOk(guardB),
  );

  let state = await settleUi(conn, 30000);
  if (!state?.home && !state?.lock) {
    // Standalone runs may not have a vault yet; run_all's 00-setup normally
    // creates one first.
    const ensured = await ensureHome(conn);
    state = ensured.state;
  }
  evidence.stageB = { ...evidence.stageB, uiState: state };
  summary.uaSimulation.stageB = evidence.stageB;
  saveJson(dir, "webview.json", evidence);
  saveJson(dir, "ui.json", state);
  step(
    "stage B: UI reaches the lock screen or Home",
    true,
    { home: state?.home, lock: state?.lock },
    Boolean(state?.home || state?.lock),
  );

  evidence.stageB = { ...evidence.stageB, guard: guardB, uiState: state };
  saveScreenshot(dir, "normal-ui.png");

  summary.uaSimulation.stageB = evidence.stageB;
  summary.note =
    `Two-stage CDP UA simulation (threshold ${MIN_CHROME_MAJOR}): ` +
    `stage A forced Chrome/58 via ${applied.method}; stage B restored the original UA.`;
});
