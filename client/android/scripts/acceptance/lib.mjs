// Shared adb + CDP helpers for Phase 2 acceptance.
//
// Node >= 26 is assumed (global fetch/WebSocket). No npm dependencies.
// Only this directory and /tmp/keel-phase2/evidence/ are written.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const SERIAL =
  process.env.KEEL_SERIAL || process.env.SERIAL || "emulator-5554";
export const PKG = process.env.KEEL_PACKAGE || "com.huaxia.keel";
export const ACTIVITY = `${PKG}/.MainActivity`;
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
// Same layout run.sh relies on: scripts/acceptance -> client/android.
export const APK =
  process.env.KEEL_APK ||
  join(
    SCRIPT_DIR,
    "../../src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk",
  );
export const DEBUG_CMD =
  process.env.KEEL_DEBUG_CLOCK_CMD || "debug_advance_clock";
export const CDP_PORT = Number(
  process.env.KEEL_CDP_PORT ||
    (SERIAL.startsWith("emulator-") ? 9335 : 9336),
);
export const EVIDENCE_ROOT =
  process.env.KEEL_EVIDENCE_ROOT || "/tmp/keel-phase2/evidence";

// Fixed test vectors. Override with env for a different throwaway vault.
export const TEST_PASSWORD = process.env.KEEL_TEST_PASSWORD || "eight8888";
export const TEST_MNEMONIC =
  process.env.KEEL_TEST_MNEMONIC ||
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Write a line synchronously so process.exit() cannot truncate stdout. */
function emit(text) {
  try {
    writeSync(1, text);
  } catch {
    // stdout closed; nothing else to do.
  }
}

export function log(message) {
  emit(`${message}\n`);
}

/** Run adb with argv (no shell quoting). A timeout is a failure with stderr. */
export function adb(...args) {
  try {
    return execFileSync("adb", ["-s", SERIAL, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
      timeout: 20000,
      killSignal: "SIGKILL",
    }).trim();
  } catch (error) {
    const stderr = error?.stderr ? String(error.stderr).trim() : "";
    const detail = stderr ? `\nstderr: ${stderr}` : "";
    throw new Error(
      `adb ${args.join(" ")} failed: ${error?.message || error}${detail}`,
    );
  }
}

/** Run a command inside `adb shell`. Use for pipes/redirections. */
export function sh(cmd) {
  return adb("shell", cmd);
}

export function deviceInfo() {
  const get = (prop) => {
    try {
      return sh(`getprop ${prop}`);
    } catch {
      return "";
    }
  };
  return {
    serial: SERIAL,
    model: get("ro.product.model"),
    sdk: Number(get("ro.build.version.sdk") || 0),
    release: get("ro.build.version.release"),
  };
}

export function alive() {
  try {
    return sh(`pidof ${PKG}`).split(/\s+/).filter(Boolean)[0] || "";
  } catch {
    return "";
  }
}

export function topActivity() {
  try {
    return sh("dumpsys activity activities | grep -m1 topResumedActivity");
  } catch {
    return "";
  }
}

export async function waitForResume(timeoutMs = 60000) {
  const start = Date.now();
  let lastLog = 0;
  while (Date.now() - start < timeoutMs) {
    try {
      const top = topActivity();
      if (top.includes(PKG)) return Date.now() - start;
      const elapsed = Date.now() - start;
      if (elapsed - lastLog >= 2000) {
        lastLog = elapsed;
        log(
          `[waitForResume] t=${(elapsed / 1000).toFixed(1)}s waiting for ${PKG}; ` +
            `top=${top || "-"}`,
        );
      }
    } catch {
      // dumpsys hiccup; retry.
    }
    await sleep(50);
  }
  return null;
}

// --- CDP ---------------------------------------------------------------

// Every successfully opened CDP connection, so runScenario can tear them all
// down before process.exit() even when a scenario forgets one.
const liveConns = new Set();

// Device pid the current `adb forward tcp:<port>` points at.
let forwardedPid = "";

export async function pageTargets() {
  try {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`, {
      signal: AbortSignal.timeout(2000),
    });
    return (await res.json()).filter((t) => t.type === "page");
  } catch {
    return [];
  }
}

export async function forward(pid) {
  if (!pid) throw new Error("forward: empty pid");
  try {
    adb("forward", "--remove", `tcp:${CDP_PORT}`);
  } catch {
    // No existing listener.
  }
  // `adb forward` is a host command, not something to run inside `adb shell`.
  adb("forward", `tcp:${CDP_PORT}`, `localabstract:webview_devtools_remote_${pid}`);
  forwardedPid = pid;
}

export function closeAllConns() {
  for (const conn of liveConns) {
    try {
      conn.ws.terminate?.();
    } catch {
      // Not supported / already terminated.
    }
    try {
      conn.ws.close();
    } catch {
      // Already closing.
    }
  }
  liveConns.clear();
  forwardedPid = "";
}

export async function connect(url, openTimeoutMs = 3000) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // Already closed.
      }
      reject(
        new Error(`WebSocket handshake timed out after ${openTimeoutMs}ms: ${url}`),
      );
    }, openTimeoutMs);
    ws.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // Already closed.
      }
      reject(new Error(`WebSocket connection failed: ${url}`));
    };
  });
  let id = 1;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}, timeoutMs = 10000) => {
    const next = id++;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(next);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(next, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
    ws.send(JSON.stringify({ id: next, method, params }));
    return promise;
  };
  const evaluate = async (expression, timeoutMs = 10000) => {
    const res = await send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      timeoutMs,
    );
    return res.result?.result?.value;
  };
  const conn = { ws, send, evaluate };
  liveConns.add(conn);
  ws.onclose = () => liveConns.delete(conn);
  ws.onerror = () => liveConns.delete(conn);
  return conn;
}

export async function waitForPage(timeoutMs = 60000) {
  // Cold start is 2-3s; 60s is already generous. Never wait longer than that.
  const budget = Math.min(timeoutMs, 60000);
  const start = Date.now();
  let fallback = null;
  let lastLog = 0;
  let lastPid = "";
  let lastPidCheck = 0;
  let lastTargets = 0;
  let lastVis = "none";
  while (Date.now() - start < budget) {
    // Re-forward when the app process changed under a stale adb forward.
    if (Date.now() - lastPidCheck >= 1000) {
      lastPidCheck = Date.now();
      lastPid = alive();
      if (lastPid && lastPid !== forwardedPid) {
        try {
          await forward(lastPid);
          log(`[waitForPage] re-forwarded tcp:${CDP_PORT} -> pid ${lastPid}`);
        } catch (error) {
          log(
            `[waitForPage] re-forward to pid ${lastPid} failed: ` +
              `${error?.message || error}`,
          );
        }
      }
    }
    const pages = await pageTargets();
    lastTargets = pages.length;
    if (pages.length === 0) lastVis = "none";
    for (const page of pages) {
      let conn = null;
      try {
        conn = await connect(page.webSocketDebuggerUrl);
        const state = await conn.evaluate(
          `({ ready: document.readyState, visible: document.visibilityState })`,
        );
        lastVis = state?.visible ?? "?";
        if (state?.ready === "complete" && state.visible === "visible") {
          return conn;
        }
        if (state?.ready && !fallback) fallback = conn;
        else conn.ws.close();
      } catch {
        // Mid-navigation; retry.
        try {
          conn?.ws.close();
        } catch {
          // Already closed.
        }
      }
    }
    const elapsed = Date.now() - start;
    if (elapsed - lastLog >= 2000) {
      lastLog = elapsed;
      log(
        `[waitForPage] t=${(elapsed / 1000).toFixed(1)}s pid=${lastPid || "-"} ` +
          `targets=${lastTargets} visibility=${lastVis}`,
      );
    }
    await sleep(200);
  }
  log(
    `[waitForPage] timed out after ${(budget / 1000).toFixed(1)}s ` +
      `(pid=${lastPid || "-"}, targets=${lastTargets}, visibility=${lastVis})`,
  );
  return fallback;
}

export async function waitForSelector(conn, selector, timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = await conn
      .evaluate(`!!document.querySelector(${JSON.stringify(selector)})`)
      .catch(() => false);
    if (found) return true;
    await sleep(200);
  }
  return false;
}

/** Start (or bring to front) the app and attach CDP. */
export async function connectApp({ foreground = true, previousPid = "" } = {}) {
  let pid = "";
  if (foreground) {
    adb("shell", `am start -n ${ACTIVITY}`);
    // Do not attach to the pid we just killed: wait for a new process first.
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const current = alive();
      if (current && current !== previousPid) {
        pid = current;
        break;
      }
      await sleep(100);
    }
    if (!pid) {
      pid = alive();
      if (!pid) throw new Error("app is not running after am start");
      log(
        `[connectApp] no new pid within 20s (previous=${previousPid || "-"}); ` +
          `falling back to pid ${pid}`,
      );
    } else {
      log(`[connectApp] new pid ${pid}`);
    }
    await waitForResume(30000);
    await sleep(300);
  }
  if (!pid) pid = alive();
  if (!pid) throw new Error("app is not running");
  if (pid !== forwardedPid) await forward(pid);
  const conn = await waitForPage(60000);
  if (!conn) throw new Error("no visible WebView page target");
  return conn;
}

/** Force-stop (resets the in-memory debug clock offset) and start fresh. */
export async function freshProcess() {
  const previousPid = alive();
  forceStop();
  // The old process must be gone before `am start`, otherwise the forward and
  // pid checks can latch onto the dying process (01 does the same inline).
  const start = Date.now();
  while (Date.now() - start < 5000 && alive()) {
    await sleep(20);
  }
  const remaining = alive();
  if (remaining) {
    log(
      `[freshProcess] old process ${remaining} still alive after 5s; ` +
        `starting anyway`,
    );
  } else {
    log(
      `[freshProcess] process stopped${previousPid ? ` (was ${previousPid})` : ""}`,
    );
  }
  return connectApp({ previousPid });
}

export function forceStop() {
  adb("shell", `am force-stop ${PKG}`);
  forwardedPid = "";
}

export function backgroundHome() {
  adb("shell", "input keyevent 3");
}

export function pressBack() {
  adb("shell", "input keyevent 4");
}

export function screenOff() {
  adb("shell", "input keyevent 26");
}

export function screenOn() {
  adb("shell", "input keyevent 26");
  try {
    adb("shell", "wm dismiss-keyguard");
  } catch {
    // Older devices may not have it; keyevent 82 is the fallback.
  }
  adb("shell", "input keyevent 82");
}

export async function foreground() {
  adb("shell", `am start -n ${ACTIVITY}`);
  await waitForResume(60000);
  await sleep(300);
}

// --- Tauri commands ----------------------------------------------------

export async function invoke(conn, name, args, timeoutMs = 15000) {
  return conn.evaluate(
    `(async () => {
    try {
      const value = await window.__TAURI_INTERNALS__.invoke(
        ${JSON.stringify(name)},
        ${JSON.stringify(args ?? null)}
      );
      return { ok: true, value };
    } catch (e) {
      let error;
      try { error = JSON.parse(JSON.stringify(e)); } catch { error = String(e); }
      return { ok: false, error };
    }
  })()`,
    timeoutMs,
  );
}

export async function status(conn) {
  return invoke(conn, "vault_status");
}

export async function advanceClock(conn, ms) {
  const result = await invoke(conn, DEBUG_CMD, { ms });
  if (!result?.ok) {
    throw new Error(
      `debug clock command ${DEBUG_CMD} failed: ${JSON.stringify(result?.error)}; ` +
        "is this a debug build with T1 registered?",
    );
  }
  return result;
}

/**
 * Subscribe to Tauri events from CDP. The app's own listeners are untouched.
 * Returns { ok, reason? }; read with readEvents().
 */
export async function listenEvents(conn, names) {
  return conn.evaluate(`(async () => {
    window.__keelPhase2Events = window.__keelPhase2Events || [];
    const internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.transformCallback !== "function") {
      return { ok: false, reason: "no __TAURI_INTERNALS__.transformCallback" };
    }
    for (const event of ${JSON.stringify(names)}) {
      const handler = internals.transformCallback((message) => {
        window.__keelPhase2Events.push({
          event: message?.event ?? event,
          payload: message?.payload ?? null,
          at: Date.now(),
        });
      });
      await internals.invoke("plugin:event|listen", {
        event,
        target: { kind: "Any" },
        handler,
      });
    }
    return { ok: true };
  })()`);
}

export async function readEvents(conn) {
  return (await conn.evaluate(`window.__keelPhase2Events || []`)) || [];
}

export async function clearEvents(conn) {
  await conn.evaluate(`window.__keelPhase2Events = []`);
}

// --- UI state / vault setup -------------------------------------------

export async function uiState(conn) {
  return conn.evaluate(`({
    home: !!document.querySelector(".home-placeholder"),
    lock: !!document.querySelector(".lock-screen"),
    lockInput: !!document.querySelector(".lock-main input"),
    soft: !!document.querySelector(".lock-main.soft"),
    failed: !!document.querySelector(".lock-screen") && !document.querySelector(".lock-main input") && !document.querySelector(".lock-main.soft"),
    lockError: document.querySelector(".lock-error")?.textContent ?? null,
    body: (document.body?.innerText || "").slice(0, 240)
  })`);
}

export async function settleUi(conn, timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await uiState(conn).catch(() => null);
    if (state?.home || state?.lock) return state;
    await sleep(200);
  }
  return uiState(conn);
}

export async function uiUnlock(conn) {
  return conn.evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    if (document.querySelector(".lock-main.soft")) {
      document.querySelector(".lock-main.soft .ghost")?.click();
      await wait(300);
    }
    const input = document.querySelector(".lock-main input");
    if (!input) return { ok: false, reason: "no lock input" };
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, ${JSON.stringify(TEST_PASSWORD)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(100);
    const button = document.querySelector(".lock-main button.primary");
    if (!button) return { ok: false, reason: "no primary button" };
    button.click();
    for (let i = 0; i < 300; i++) {
      if (document.querySelector(".home-placeholder")) return { ok: true };
      const error = document.querySelector(".lock-error")?.textContent;
      if (error) return { ok: false, error };
      await wait(100);
    }
    return { ok: false, reason: "unlock timeout" };
  })()`, 45000);
}

/** Reload the WebView and wait until the UI settles. */
export async function reloadPage(conn, timeoutMs = 120000) {
  try {
    await conn.send("Page.reload", { ignoreCache: false });
  } catch {
    try {
      await conn.evaluate("location.reload()");
    } catch {
      // Navigation can tear down the execution context.
    }
  }
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await conn
      .evaluate(
        `({ ready: document.readyState, home: !!document.querySelector(".home-placeholder"), lock: !!document.querySelector(".lock-screen") })`,
      )
      .catch(() => null);
    if (state?.ready === "complete" && (state.home || state.lock)) return conn;
    await sleep(200);
  }
  const live = await waitForPage(30000);
  if (live) return live;
  throw new Error("page did not reload/settle");
}

export async function seedVault(conn) {
  const imported = await invoke(conn, "vault_import", {
    words: TEST_MNEMONIC.split(" "),
    password: TEST_PASSWORD,
  }, 60000);
  if (!imported?.ok) {
    throw new Error(`vault_import failed: ${JSON.stringify(imported?.error)}`);
  }
  const next = await reloadPage(conn);
  if (!(await waitForSelector(next, ".home-placeholder", 60000))) {
    throw new Error("home did not render after seeding a vault");
  }
  return { conn: next, imported };
}

/** Ensure a vault exists and the UI is on Home. Returns the (possibly new) conn. */
export async function ensureHome(conn) {
  let state = await settleUi(conn, 60000);
  if (state?.home) return { conn, state, created: false };

  if (state?.lockInput || state?.soft) {
    const result = await uiUnlock(conn);
    if (!result?.ok) {
      throw new Error(`uiUnlock failed: ${JSON.stringify(result)}`);
    }
    state = await uiState(conn);
    if (!state?.home) throw new Error("unlock succeeded but Home is absent");
    return { conn, state, created: false };
  }

  const st = await status(conn);
  if (st?.ok && st.value?.state === "uninitialized") {
    const seeded = await seedVault(conn);
    return { conn: seeded.conn, state: await uiState(seeded.conn), created: true };
  }

  if (st?.ok && st.value?.state === "locked") {
    const unlocked = await invoke(conn, "vault_unlock", {
      password: TEST_PASSWORD,
    }, 30000);
    if (!unlocked?.ok || unlocked.value?.state !== "unlocked") {
      throw new Error(`vault_unlock failed: ${JSON.stringify(unlocked)}`);
    }
    const next = await reloadPage(conn);
    if (!(await waitForSelector(next, ".home-placeholder", 60000))) {
      throw new Error("Home did not render after direct unlock");
    }
    return { conn: next, state: await uiState(next), created: false };
  }

  throw new Error(`unexpected UI/state: ${JSON.stringify({ state, status: st })}`);
}

// --- Window / security / screenshots ----------------------------------

/** True when a dumpsys flags word (with or without `0x`) has bit 0x2000. */
function flagsWordSecure(raw) {
  if (!raw) return false;
  const text = /^0[xX]/.test(raw) ? raw : `0x${raw}`;
  const value = Number.parseInt(text, 16);
  return Number.isFinite(value) && (value & 0x2000) !== 0;
}

export function secureWindowInfo() {
  let dump = "";
  try {
    dump = sh("dumpsys window windows");
  } catch (error) {
    return { error: String(error), secure: null, dump: "" };
  }
  const lines = dump.split("\n");
  let inApp = false;
  let windowLine = "";
  let secure = false;
  for (const line of lines) {
    if (/^\s*Window #\d+ Window\{/.test(line)) {
      inApp = line.includes(PKG);
      if (inApp) windowLine = line;
    }
    if (!inApp) continue;
    // Some OEMs (Samsung API 34) print `fl=81812180` with no 0x prefix. Parse
    // the flags word as hex either way and test the FLAG_SECURE bit. The `\b`
    // keeps `pfl=`/`sfl=`/`mwfl=` from being mistaken for `fl=`.
    for (const match of line.matchAll(/\b(?:flags|fl)=([0-9a-fA-FxX]+)/g)) {
      if (flagsWordSecure(match[1])) secure = true;
    }
    // Keep the literal flag name as a fallback when a dump spells it out.
    if (line.includes("FLAG_SECURE")) secure = true;
  }
  return { secure, windowLine, dump };
}

export function imeInfo() {
  let dump = "";
  try {
    dump = sh("dumpsys input_method");
  } catch (error) {
    return { error: String(error), shown: null, dump: "" };
  }
  return {
    shown: /mInputShown=true|mIsInputViewShown=true/.test(dump),
    dump,
  };
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Run `screencap` as raw bytes; never decode stdout as text. */
function runScreencap(args) {
  try {
    const buf = execFileSync(
      "adb",
      ["-s", SERIAL, "exec-out", "screencap", ...args],
      {
        maxBuffer: 128 * 1024 * 1024,
        timeout: 20000,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return {
      buf: Buffer.isBuffer(buf) ? buf : Buffer.from(buf),
      args,
      code: 0,
      error: null,
    };
  } catch (error) {
    const buf = Buffer.isBuffer(error?.stdout)
      ? error.stdout
      : Buffer.from(error?.stdout ?? "");
    return { buf, args, code: error?.status ?? null, error };
  }
}

/** One-line, printable digest of a screencap payload for error messages. */
function describeBuf(buf) {
  const head = buf
    .subarray(0, 200)
    .toString("latin1")
    .replaceAll(/[^\x20-\x7e\n\r\t]/g, ".");
  return `len=${buf.length} head=${JSON.stringify(head)}`;
}

let lastScreenshotError = null;

/** Last screenshot failure from a best-effort save (null after a success). */
export function screenshotError() {
  return lastScreenshotError;
}

/**
 * Save a screenshot. Best-effort by default: capture/write errors are recorded
 * and `null` is returned instead of throwing, so FLAG_SECURE lock screens do
 * not fail an otherwise passing scenario. Pass `{ strict: true }` to throw.
 */
export function saveScreenshot(dir, name, opts = {}) {
  const strict = opts.strict === true;
  // Foldables expose several displays; plain `screencap -p` can emit an ASCII
  // warning before the PNG. Ask for display 0 first, then fall back once, and
  // in both cases trim any prefix before the PNG signature.
  let attempt = runScreencap(["-p", "-d", "0"]);
  let buf = attempt.buf;
  let source = "screencap -p -d 0";
  let at = buf.indexOf(PNG_SIG);
  if (at < 0) {
    attempt = runScreencap(["-p"]);
    buf = attempt.buf;
    source = "screencap -p";
    at = buf.indexOf(PNG_SIG);
  }
  if (at < 0) {
    const error = attempt.error;
    const detail = error
      ? `exit=${attempt.code ?? "?"}, signal=${error.signal ?? "-"}: ${error.message}`
      : `exit=${attempt.code ?? 0}`;
    const message =
      `screencap produced no PNG via ${source} (${detail}); ` +
      `payload ${describeBuf(buf)}`;
    lastScreenshotError = message;
    if (strict) throw new Error(message);
    return null;
  }
  if (at > 0) buf = buf.subarray(at);

  const path = join(dir, name);
  try {
    writeFileSync(path, buf);
  } catch (error) {
    const message = `screencap write failed (${path}): ${error?.message || error}`;
    lastScreenshotError = message;
    if (strict) throw new Error(message);
    return null;
  }
  lastScreenshotError = null;
  return path;
}

/** Decode a PNG with Python stdlib and return mean luminance/black ratio. */
export function lumaOf(pngPath) {
  const script = fileURLToPath(new URL("./png_luma.py", import.meta.url));
  const out = execFileSync("python3", ["-I", script, pngPath], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(out);
}

// --- Evidence ----------------------------------------------------------

export function evidenceDir(scenario) {
  const date = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const safe = scenario.replaceAll(/[^a-zA-Z0-9._-]/g, "_");
  const dir = join(EVIDENCE_ROOT, `${date}-${SERIAL}-${safe}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function saveJson(dir, name, value) {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(value, null, 2));
  return path;
}

export function saveText(dir, name, value) {
  const path = join(dir, name);
  writeFileSync(path, value);
  return path;
}

export function logcatTail(lines = 800) {
  try {
    const text = adb("logcat", "-d", "-t", String(lines));
    // Never persist test credentials, even if some layer echoes command args.
    return text
      .replaceAll(TEST_PASSWORD, "[REDACTED]")
      .replaceAll(TEST_MNEMONIC, "[REDACTED]");
  } catch (error) {
    return String(error);
  }
}

export function logcatClear() {
  try {
    adb("logcat", "-c");
  } catch {
    // Best effort.
  }
}

/**
 * Run one scenario with uniform evidence and exit-code handling.
 * fn receives { dir, summary, step, device }.
 *
 * The process always exits from here: close every open CDP socket only after
 * the evidence is on disk, then process.exit(ok ? 0 : 1). Without this the
 * WebSocket keeps the event loop alive and run.sh never returns.
 */
export async function runScenario(name, fn) {
  const dir = evidenceDir(name);
  const device = deviceInfo();
  const summary = {
    scenario: name,
    device,
    apk: APK,
    startedAt: new Date().toISOString(),
    steps: [],
    ok: false,
  };
  const step = (label, expected, actual, pass) => {
    const ok = typeof pass === "boolean" ? pass : false;
    summary.steps.push({ label, expected, actual, pass: ok });
    if (!ok) {
      throw new Error(
        `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      );
    }
  };
  try {
    await fn({ dir, summary, step, device });
    summary.ok = true;
  } catch (error) {
    summary.error = error?.stack || String(error);
  } finally {
    summary.finishedAt = new Date().toISOString();
    // B1 coverage must not disappear behind a green skip: 11/12/13 are the
    // required biometric surface on this device. Other scenarios keep their
    // existing skip-as-pass behavior.
    if (summary.skipped && /^1[123]-biometric-/.test(name)) {
      summary.ok = false;
      summary.error ??= `B1 scenario skipped: ${
        summary.reason || "precondition not met"
      }`;
    }
    // Carry a best-effort screenshot failure into the summary so a passing
    // scenario never hides why the PNG is stale or missing.
    if (lastScreenshotError) summary.screenshotError ??= lastScreenshotError;
    let writeError = null;
    try {
      saveJson(dir, "summary.json", summary);
      saveText(dir, "logcat.txt", logcatTail(800));
    } catch (error) {
      writeError = error;
    }
    log(
      JSON.stringify(
        {
          scenario: name,
          ok: summary.ok,
          dir,
          steps: summary.steps,
          error: summary.error || null,
        },
        null,
        2,
      ),
    );
    if (writeError) {
      log(
        `[runScenario] failed to write evidence: ` +
          `${writeError?.stack || writeError}`,
      );
    }
    closeAllConns();
    process.exit(summary.ok && !writeError ? 0 : 1);
  }
  return summary;
}
