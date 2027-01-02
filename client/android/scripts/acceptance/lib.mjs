// Shared adb + CDP helpers for Phase 2 acceptance.
//
// Node >= 26 is assumed (global fetch/WebSocket). No npm dependencies.
// Only this directory and /tmp/keel-phase2/evidence/ are written.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Resolve the target device. An explicit KEEL_SERIAL/SERIAL wins. Otherwise
 * exactly one attached device is required: any mix of physical device and
 * emulator makes the target ambiguous, and silently picking one (e.g. the
 * single physical device) has already caused the suite to run against the
 * wrong phone. Only an explicit serial may select among several devices.
 */
function detectSerial() {
  const explicit = process.env.KEEL_SERIAL || process.env.SERIAL;
  if (explicit) return explicit;
  let rows = [];
  try {
    rows = execFileSync("adb", ["devices"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10000,
    })
      .split("\n")
      .slice(1)
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length >= 2);
  } catch {
    return "emulator-5554";
  }
  const devices = rows
    .filter((parts) => parts[1] === "device")
    .map((parts) => parts[0]);
  if (devices.length > 1) {
    throw new Error(
      `multiple devices attached (${devices.join(", ")}); ` +
        "set KEEL_SERIAL explicitly",
    );
  }
  if (devices.length === 0) {
    if (rows.length > 0) {
      console.error(
        "no online adb device; adb devices shows:\n" +
          rows.map(([serial, state]) => `  ${serial}  ${state}`).join("\n") +
          "\nfalling back to emulator-5554; set KEEL_SERIAL to pick one of " +
          "the above.",
      );
    }
    return "emulator-5554";
  }
  return devices[0];
}

export const SERIAL = detectSerial();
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

// One evidence subdirectory per run, so a re-run never mixes its screenshots
// and dumps with an older round. Nothing is ever deleted.
export const RUN_ID =
  process.env.KEEL_RUN_ID ||
  new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "")
    .replace("T", "-");

// Credentials have no defaults. Passwords are injected per run via the
// environment; each device has its own recorded seed/account that may be
// reused (restored via explicit per-device env or the app UI). Never ship a
// shared mnemonic vector or reuse another device's seed.
export function requireEnvSecret(name, hint = "") {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is required (no default)${hint ? `; ${hint}` : ""}. ` +
        "Set it in the environment before running the scenario; never write it to a file.",
    );
  }
  return value;
}

export function testPassword() {
  return requireEnvSecret(
    "KEEL_TEST_PASSWORD",
    "the throwaway test vault password",
  );
}

let cachedDeviceNickname = null;

function sanitizeNicknamePart(value) {
  return String(value || "")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function shortenEmulatorModel(model) {
  const cleaned = sanitizeNicknamePart(model);
  if (!cleaned) return "";
  if (/^Android SDK built for/i.test(cleaned)) return "Android SDK";
  const withoutAbi = cleaned
    .replace(/[_-](?:arm64-v8a|armeabi-v7a|arm64|x86_64|x86)$/i, "")
    .trim();
  return withoutAbi || cleaned;
}

function fitNickname(prefix, model) {
  const cleanPrefix = sanitizeNicknamePart(prefix);
  const maxModel = 24 - [...cleanPrefix].length - 1;
  let modelScalars = [...sanitizeNicknamePart(model)];
  if (modelScalars.length > maxModel) {
    modelScalars = [...modelScalars.slice(0, Math.max(1, maxModel)).join("")];
    while (modelScalars.length > 1) {
      const last = modelScalars[modelScalars.length - 1];
      if (!/[\s_-]/u.test(last)) break;
      modelScalars.pop();
    }
  }
  const modelPart = modelScalars.join("") || "device";
  return `${cleanPrefix} ${modelPart}`;
}

/**
 * Nickname that identifies platform + device type + model in a multi-device
 * round: real device "Android真机 SM-F711U1" (19 scalars), emulator
 * "Android模拟器 sdk_gphone64" (23 scalars; the ro.product.model ABI suffix
 * "_arm64" is dropped). The app/kernel limit is 24 Unicode scalars; any other
 * over-long model is shortened cleanly to a <=24-scalar identifiable name
 * without an ellipsis, and the exact requested/used values are printed.
 */
export function deviceNickname() {
  if (cachedDeviceNickname !== null) return cachedDeviceNickname;
  let model = "";
  try {
    model = (deviceInfo().model || "").trim();
  } catch {
    model = "";
  }
  let qemu = false;
  try {
    qemu =
      sh("getprop ro.kernel.qemu").trim() === "1" ||
      sh("getprop ro.boot.qemu").trim() === "1";
  } catch {
    qemu = false;
  }
  const emulator =
    /^emulator-/i.test(String(SERIAL || "")) ||
    qemu ||
    /sdk_gphone|android sdk built for|emulator/i.test(model);
  const rawModel = model || String(SERIAL || "device");
  const requestedModel = emulator ? shortenEmulatorModel(rawModel) : rawModel;
  const prefix = `Android${emulator ? "模拟器" : "真机"}`;
  const requested = `${prefix} ${sanitizeNicknamePart(rawModel)}`.trim();
  const chosen = fitNickname(prefix, requestedModel);
  if (chosen !== requested || chosen !== `${prefix} ${requestedModel}`.trim()) {
    log(
      `[nickname] requested "${requested}" (${[...requested].length} Unicode scalars); ` +
        `using "${chosen}" (${[...chosen].length}) to fit app nickname limit 24.`,
    );
  }
  cachedDeviceNickname = chosen;
  return cachedDeviceNickname;
}

// Runtime-only secrets (generated/recorded phrases and passwords) kept in
// memory so evidence redaction can remove them without writing them anywhere.
const runtimeSecrets = new Set();

export function registerSecretForRedaction(value) {
  if (typeof value === "string" && value.trim()) {
    runtimeSecrets.add(value.trim());
  }
}

/**
 * Explicit per-device seed for restoring/reusing this device's own account.
 * There is NO default: null when unset; when supplied it is kept in memory
 * only and never shared across devices or written to evidence/logs.
 */
export function explicitDeviceMnemonic() {
  const raw = process.env.KEEL_DEVICE_MNEMONIC;
  if (!raw || !raw.trim()) return null;
  const words = raw.trim().split(/\s+/).filter(Boolean);
  if (words.length !== 12) {
    throw new Error(
      "KEEL_DEVICE_MNEMONIC must be this device's recorded 12-word seed (no default; never share it across devices).",
    );
  }
  const phrase = words.join(" ");
  registerSecretForRedaction(phrase);
  return phrase;
}

function requireProvisioningChoice() {
  const seed = explicitDeviceMnemonic();
  if (seed && process.env.KEEL_CREATE_DEVICE_ACCOUNT === "1") {
    throw new Error(
      "ambiguous provisioning: set KEEL_DEVICE_MNEMONIC to restore this device's existing account, " +
        "or set KEEL_CREATE_DEVICE_ACCOUNT=1 for a new UI account, not both.",
    );
  }
  if (seed) return { mode: "seed", seed };
  return { mode: "ui-create", seed: null };
}

function redactSecrets(text) {
  let out = String(text ?? "");
  for (const name of [
    "KEEL_TEST_PASSWORD",
    "KEEL_TEST_NEW_PASSWORD",
    "KEEL_TEST_PASSWORD_ALT",
    "KEEL_TEST_DURESS",
    "KEEL_DEVICE_MNEMONIC",
  ]) {
    const value = process.env[name];
    if (value) out = out.split(value).join("[REDACTED]");
  }
  for (const value of runtimeSecrets) {
    out = out.split(value).join("[REDACTED]");
  }
  return out;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Write a whole buffer to fd 1. writeSync may perform a short write, so loop
 * until every byte is out; a closed stdout just stops the loop.
 */
function emit(text) {
  const buf = Buffer.from(text);
  let offset = 0;
  while (offset < buf.length) {
    try {
      const written = writeSync(1, buf, offset);
      if (written <= 0) break;
      offset += written;
    } catch (error) {
      // Non-blocking stdout can report EAGAIN; retry once the buffer drains.
      // Any other error (EPIPE/EBADF) means stdout is gone.
      if (error?.code === "EAGAIN") continue;
      break;
    }
  }
}

export function log(message) {
  emit(`${message}\n`);
}

// Notes that belong in the evidence, not only on stdout (e.g. connectApp's
// fallback to a stale process). runScenario writes them to summary/notes.
const runNotes = [];

export function note(message) {
  log(message);
  runNotes.push({ at: new Date().toISOString(), message });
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

// WebView console.warn/error captured via CDP Runtime.consoleAPICalled. These
// never reach logcat; runScenario persists them and treats warning/error as a
// scenario failure.
const consoleRecords = [];

export function consoleRecordsSnapshot() {
  return consoleRecords.slice();
}

function consoleArgText(arg) {
  if (!arg) return "";
  if (arg.value !== undefined) {
    return typeof arg.value === "string" ? arg.value : JSON.stringify(arg.value);
  }
  if (arg.unserializableValue !== undefined) return String(arg.unserializableValue);
  if (arg.description !== undefined) return String(arg.description);
  if (arg.type === "undefined") return "undefined";
  return arg.type || "";
}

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
  const consoleEvents = [];
  ws.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
      return;
    }
    // Runtime.consoleAPICalled is the only place WebView console.warn/error
    // is observable; logcat never sees it.
    if (message.method === "Runtime.consoleAPICalled") {
      const params = message.params || {};
      const args = Array.isArray(params.args) ? params.args : [];
      const frame = params.stackTrace?.callFrames?.[0] ?? null;
      const record = {
        type: params.type || "unknown",
        text: args.map(consoleArgText).join(" "),
        at: new Date().toISOString(),
        timestamp: typeof params.timestamp === "number" ? params.timestamp : null,
        url: frame?.url ?? null,
        line: frame?.lineNumber ?? null,
      };
      consoleEvents.push(record);
      consoleRecords.push(record);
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
  const conn = { ws, send, evaluate, consoleEvents };
  liveConns.add(conn);
  ws.onclose = () => liveConns.delete(conn);
  ws.onerror = () => liveConns.delete(conn);
  // Clear replayed console history before enabling capture. Chromium replays
  // the page's stored console messages to every new Runtime client; without
  // this, an earlier probe/scenario's warning would fail this one too. The
  // discard-then-enable order keeps only messages emitted after attach (or
  // replayed into a client before its enable, which we never see).
  void send("Runtime.discardConsoleEntries", {}, 5000)
    .catch(() => undefined)
    .then(() => send("Runtime.enable", {}, 5000))
    .catch(() => undefined);
  return conn;
}

export async function waitForPage(timeoutMs = 60000) {
  // Honor the caller's budget. Callers already pass explicit values (01/07:
  // 120s/90s); an extra 60s cap here silently truncated them and made the
  // two timeouts disagree.
  const budget = timeoutMs;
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

/**
 * Type a recovery phrase into the import page's textarea (#keel-import-words),
 * which uses the system keyboard. Automation sets the value through the native
 * setter and fires an input event so React's controlled state updates, then
 * waits for the helper (#keel-import-helper) to report the valid word count
 * with "✓" (copy is localized, e.g. "12 words ✓" / "12 个词 ✓"). Returns
 * { ok: true } or { ok: false, reason, helper }.
 */
export async function typeMnemonicKeyboard(conn, phrase, timeoutMs = 120000) {
  const words = phrase.trim().split(/\s+/).filter(Boolean);
  return conn.evaluate(
    `(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const el = document.querySelector("#keel-import-words");
      if (!el) return { ok: false, reason: "missing import textarea" };
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      ).set;
      setter.call(el, ${JSON.stringify(words.join(" "))});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      const expected = ${JSON.stringify(words.length)};
      const deadline = Date.now() + 10000;
      let helper = "";
      while (Date.now() < deadline) {
        helper = (
          document.querySelector("#keel-import-helper")?.textContent || ""
        ).trim();
        const match = helper.match(/^(\\d+)\\b/);
        if (helper.includes("✓") && match && Number(match[1]) === expected) {
          return { ok: true, words: expected, helper };
        }
        await wait(50);
      }
      return { ok: false, reason: "helper did not confirm word count", helper };
    })()`,
    timeoutMs,
  );
}

/** The words currently in the import textarea (#keel-import-words), in order. */
export async function readMnemonicKeyboard(conn) {
  const value = await conn.evaluate(
    `document.querySelector("#keel-import-words")?.value ?? ""`,
  );
  if (typeof value !== "string") return [];
  return value
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** Accept the onboarding consent checkbox if it is not already accepted. */
export async function acceptOnboardingConsent(conn) {
  const read = () =>
    conn.evaluate(
      `document.querySelector(".consent .cbox")?.getAttribute("aria-pressed") ?? null`,
    );
  if ((await read()) === "true") return true;
  const clicked = await conn.evaluate(`(() => {
    const el = document.querySelector(".consent .cbox");
    if (!el || el.disabled) return false;
    el.click();
    return true;
  })()`);
  if (!clicked) return false;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if ((await read()) === "true") return true;
    await sleep(100);
  }
  return false;
}

/**
 * Accept the onboarding step-5 pre-use notice checkbox (.notice-ack) if it is
 * not already pressed, and confirm it reports aria-pressed=true.
 */
export async function acceptPreUseNotice(conn) {
  const read = () =>
    conn.evaluate(
      `document.querySelector(".notice-ack")?.getAttribute("aria-pressed") ?? null`,
    );
  if ((await read()) === "true") return true;
  const clicked = await conn.evaluate(`(() => {
    const el = document.querySelector(".notice-ack");
    if (!el || el.disabled) return false;
    el.click();
    return true;
  })()`);
  if (!clicked) return false;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if ((await read()) === "true") return true;
    await sleep(100);
  }
  return false;
}

/** Click an onboarding header Back icon or a primary button in .ob-actions. */
export async function clickOnboardingAction(conn, kind) {
  return conn.evaluate(`(() => {
    if (${JSON.stringify(kind)} === "back") {
      const back = document.querySelector(".ob-top .icon-btn");
      if (!back) return { ok: false, reason: "back button missing" };
      if (back.disabled) return { ok: false, reason: "button disabled" };
      back.click();
      return { ok: true, text: back.getAttribute("aria-label") || "" };
    }
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden";
    };
    const buttons = [...document.querySelectorAll(".ob-actions button")].filter(visible);
    const button = buttons.find((b) =>
      /\\bprimary\\b/.test(String(b.className)),
    );
    if (!button) return { ok: false, reason: "button missing" };
    if (button.disabled) return { ok: false, reason: "button disabled" };
    button.click();
    return { ok: true, text: (button.innerText || "").trim() };
  })()`);
}

/** Read the 12 words shown in the create preview. Keep them in memory only. */
export async function readMnemonicGrid(conn) {
  const words = await conn.evaluate(
    `(() => [...document.querySelectorAll(".word-grid .word")]
      .map((el) => (el.textContent || "").replace(/^\\d+\\s*/, "").trim()))()`,
  );
  return Array.isArray(words) ? words.filter(Boolean) : [];
}

/**
 * Enter the app's create-account preview and return its freshly generated
 * phrase (registered for evidence redaction only, never logged or saved).
 * Leaves the UI on the word grid; caller decides whether to continue or back.
 */
export async function previewCreateMnemonic(conn) {
  if (!(await waitForSelector(conn, ".choice", 60000))) {
    throw new Error("onboarding step 1 did not render");
  }
  if (!(await acceptOnboardingConsent(conn))) {
    throw new Error("onboarding consent was not accepted");
  }
  const clicked = await conn.evaluate(`(() => {
    const choices = [...document.querySelectorAll(".choice")];
    const createChoice = choices[0] || choices.find((el) => /create|创建/i.test(el.innerText || ""));
    if (!createChoice || createChoice.disabled) return false;
    createChoice.click();
    return true;
  })()`);
  if (!clicked) throw new Error("onboarding create choice missing");
  if (!(await waitForSelector(conn, ".word-grid .word", 60000))) {
    throw new Error("create preview did not render");
  }
  const words = await readMnemonicGrid(conn);
  if (words.length !== 12) {
    throw new Error(`create preview returned ${words.length} words; expected 12`);
  }
  const phrase = words.join(" ");
  registerSecretForRedaction(phrase);
  return phrase;
}

async function setInputValue(conn, selector, value) {
  const result = await conn.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, reason: "missing" };
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true };
  })()`);
  await sleep(120);
  if (!result?.ok) throw new Error(`could not fill ${selector}`);
  return result;
}

async function waitForPrimaryEnabled(conn, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const enabled = await conn
      .evaluate(`(() => {
        const button = [...document.querySelectorAll(".ob-actions button")]
          .find((b) => /\\bprimary\\b/.test(String(b.className)));
        return !!button && !button.disabled;
      })()`)
      .catch(() => false);
    if (enabled === true) return true;
    await sleep(120);
  }
  return false;
}

async function maybePauseForSeedRecord() {
  const waitMs = Number(process.env.KEEL_SEED_RECORD_WAIT_MS || 0);
  if (Number.isFinite(waitMs) && waitMs > 0) {
    log(
      `[create] record this device's 12-word seed from the device screen now; ` +
        `continuing in ${Math.round(waitMs / 1000)}s (seed is never printed/logged by this script).`,
    );
    await sleep(waitMs);
  }
}

/** Walk create-account from step 1 through the mnemonic confirmation page to step 3. */
async function enterCreateToPassword(conn) {
  const phrase = await previewCreateMnemonic(conn);
  const words = phrase.split(" ");
  await maybePauseForSeedRecord();
  const wrote = await clickOnboardingAction(conn, "primary");
  if (!wrote?.ok) {
    throw new Error(`create preview continue failed: ${wrote?.reason || "unknown"}`);
  }
  if (!(await waitForSelector(conn, ".confirm-block", 30000))) {
    throw new Error("create confirmation step did not render");
  }
  const picked = await conn.evaluate(
    `(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const words = ${JSON.stringify(words)};
      const blocks = [...document.querySelectorAll(".confirm-block")];
      if (blocks.length === 0) return { ok: false, reason: "no confirmation blocks" };
      for (const block of blocks) {
        const label = block.querySelector(".tiny")?.textContent || "";
        const match = label.match(/\\d+/);
        if (!match) return { ok: false, reason: "confirmation label has no index" };
        const target = words[Number(match[0]) - 1];
        if (!target) return { ok: false, reason: "confirmation index out of range" };
        const option = [...block.querySelectorAll(".confirm-row .word, .word")]
          .find((el) => (el.textContent || "").trim() === target);
        if (!option) return { ok: false, reason: "confirmation option missing" };
        option.click();
        await wait(120);
      }
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const button = [...document.querySelectorAll(".ob-actions button")]
          .find((b) => /\\bprimary\\b/.test(String(b.className)));
        if (button && !button.disabled) return { ok: true };
        await wait(100);
      }
      return { ok: false, reason: "confirmation continue stayed disabled" };
    })()`,
  );
  if (!picked?.ok) {
    throw new Error(`create confirmation failed: ${picked?.reason || "unknown"}`);
  }
  const cont = await clickOnboardingAction(conn, "primary");
  if (!cont?.ok) {
    throw new Error(`create confirmation continue failed: ${cont?.reason || "unknown"}`);
  }
  if (!(await waitForSelector(conn, "#keel-password", 30000))) {
    throw new Error("password step did not render after create confirmation");
  }
  return { words, phrase };
}

export async function enterCreateOnboardingToPassword(conn) {
  const { words } = await enterCreateToPassword(conn);
  return { wordCount: words.length };
}

/** Walk import onboarding from step 1 to step 3 using this device's recorded seed. */
export async function enterImportOnboardingToPassword(
  conn,
  mnemonic = explicitDeviceMnemonic(),
) {
  if (!mnemonic) {
    throw new Error(
      "import onboarding requires this device's recorded 12-word seed via KEEL_DEVICE_MNEMONIC (no default).",
    );
  }
  const words = mnemonic.trim().split(/\s+/).filter(Boolean);
  if (words.length !== 12) {
    throw new Error("import onboarding seed must contain exactly 12 words");
  }
  const phrase = words.join(" ");
  registerSecretForRedaction(phrase);
  if (!(await waitForSelector(conn, ".choice", 60000))) {
    throw new Error("onboarding step 1 did not render");
  }
  if (!(await acceptOnboardingConsent(conn))) {
    throw new Error("onboarding consent was not accepted");
  }
  const clicked = await conn.evaluate(`(() => {
    const choices = [...document.querySelectorAll(".choice")];
    const importChoice = choices[1] || choices.find((el) => /import|导入/i.test(el.innerText || ""));
    if (!importChoice || importChoice.disabled) return false;
    importChoice.click();
    return true;
  })()`);
  if (!clicked) throw new Error("onboarding import choice missing");
  if (!(await waitForSelector(conn, "#keel-import-words", 60000))) {
    throw new Error("import step did not render");
  }
  const typed = await typeMnemonicKeyboard(conn, phrase);
  if (!typed?.ok) {
    throw new Error(`import phrase input failed: ${typed?.reason || "unknown"}`);
  }
  const cont = await clickOnboardingAction(conn, "primary");
  if (!cont?.ok) {
    throw new Error(`import continue failed: ${cont?.reason || "unknown"}`);
  }
  if (!(await waitForSelector(conn, "#keel-password", 30000))) {
    throw new Error("password step did not render after import validation");
  }
  return { wordCount: words.length };
}

/**
 * Accept the step-4 nickname requirement and advance to the step-5
 * pre-use notice (primary button "Next", no longer finishes onboarding).
 */
async function completeOnboardingAfterPassword(conn, nickname) {
  const password = testPassword();
  await setInputValue(conn, "#keel-password", password);
  await setInputValue(conn, "#keel-password2", password);
  await sleep(250);
  const cont = await clickOnboardingAction(conn, "primary");
  if (!cont?.ok) {
    throw new Error(`password continue failed: ${cont?.reason || "unknown"}`);
  }
  if (!(await waitForSelector(conn, "#keel-nickname", 60000))) {
    throw new Error("nickname step did not render after password");
  }
  await setInputValue(conn, "#keel-nickname", nickname);
  if (!(await waitForPrimaryEnabled(conn, 10000))) {
    throw new Error("nickname Next did not enable after nickname");
  }
  const next = await clickOnboardingAction(conn, "primary");
  if (!next?.ok) {
    throw new Error(`nickname Next failed: ${next?.reason || "unknown"}`);
  }
  if (!(await waitForSelector(conn, ".notice-ack", 30000))) {
    throw new Error("pre-use notice step did not render after nickname");
  }
  if (!(await acceptPreUseNotice(conn))) {
    throw new Error("pre-use notice acknowledgment was not accepted");
  }
  if (!(await waitForPrimaryEnabled(conn, 10000))) {
    throw new Error("notice Get started did not enable after acknowledgment");
  }
  const start = await clickOnboardingAction(conn, "primary");
  if (!start?.ok) {
    throw new Error(`notice Get started failed: ${start?.reason || "unknown"}`);
  }
  if (!(await waitForSelector(conn, ".chats, .home-placeholder", 60000))) {
    throw new Error("Home did not render after completing onboarding");
  }
}

/**
 * Create a brand-new vault through the real onboarding create-account UI.
 * Every device gets its own app-generated phrase and device-platform nickname;
 * the password comes only from KEEL_TEST_PASSWORD. Never logs or persists the
 * phrase (returns it only when keepPhrase=true, for in-memory leak checks).
 */
export async function createVaultViaUi(conn, { nickname = deviceNickname(), keepPhrase = false } = {}) {
  const { words, phrase } = await enterCreateToPassword(conn);
  await completeOnboardingAfterPassword(conn, nickname);
  return {
    created: true,
    restored: false,
    wordCount: words.length,
    phrase: keepPhrase ? phrase : null,
  };
}

/**
 * Restore/reuse this device's account by importing its recorded seed through
 * the real onboarding UI. The seed is in memory only (never logged or saved).
 */
export async function importVaultViaUi(
  conn,
  { mnemonic = explicitDeviceMnemonic(), nickname = deviceNickname(), keepPhrase = false } = {},
) {
  const { wordCount } = await enterImportOnboardingToPassword(conn, mnemonic);
  const phrase = mnemonic.trim().split(/\s+/).filter(Boolean).join(" ");
  await completeOnboardingAfterPassword(conn, nickname);
  return {
    created: false,
    restored: true,
    wordCount,
    phrase: keepPhrase ? phrase : null,
  };
}

/** Export the current vault phrase for in-memory leak checks only. */
export async function currentVaultMnemonic(conn) {
  const begun = await invoke(conn, "vault_secret_preview_begin", null, 30000);
  if (!begun?.ok) {
    throw new Error("vault_secret_preview_begin failed for the in-memory leak check");
  }
  let result;
  try {
    result = await invoke(
      conn,
      "vault_export_mnemonic",
      { password: testPassword() },
      120000,
    );
  } finally {
    await invoke(conn, "vault_secret_preview_end", null, 30000).catch(() => undefined);
  }
  if (!result?.ok || !Array.isArray(result.value?.words)) {
    throw new Error("vault_export_mnemonic failed for the in-memory leak check");
  }
  const phrase = result.value.words.join(" ");
  registerSecretForRedaction(phrase);
  return phrase;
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
      note(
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
    note(
      `[freshProcess] old process ${remaining} still alive after 5s; ` +
        `starting anyway`,
    );
  } else {
    // Normal path: stdout only, not an evidence warning.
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
    home: !!document.querySelector(".chats, .home-placeholder"),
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
    setter.call(input, ${JSON.stringify(testPassword())});
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(100);
    const button = document.querySelector(".lock-main button.primary");
    if (!button) return { ok: false, reason: "no primary button" };
    button.click();
    for (let i = 0; i < 300; i++) {
      if (document.querySelector(".chats, .home-placeholder")) return { ok: true };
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
        `({ ready: document.readyState, home: !!document.querySelector(".chats, .home-placeholder"), lock: !!document.querySelector(".lock-screen") })`,
      )
      .catch(() => null);
    if (state?.ready === "complete" && (state.home || state.lock)) return conn;
    await sleep(200);
  }
  const live = await waitForPage(30000);
  if (live) return live;
  throw new Error("page did not reload/settle");
}

/** Ensure a vault exists and the UI is on Home. Returns the (possibly new) conn. */
export async function ensureHome(conn) {
  let state = await settleUi(conn, 60000);
  if (state?.home) {
    return { conn, state, created: false, restored: false, accountFlow: "existing-vault" };
  }

  if (state?.lockInput || state?.soft) {
    const result = await uiUnlock(conn);
    if (!result?.ok) {
      throw new Error(`uiUnlock failed: ${JSON.stringify(result)}`);
    }
    state = await uiState(conn);
    if (!state?.home) throw new Error("unlock succeeded but Home is absent");
    return { conn, state, created: false, restored: false, accountFlow: "existing-vault" };
  }

  const st = await status(conn);
  if (st?.ok && st.value?.state === "uninitialized") {
    const choice = requireProvisioningChoice();
    if (choice.mode === "seed") {
      await importVaultViaUi(conn, { mnemonic: choice.seed });
      return {
        conn,
        state: await uiState(conn),
        created: false,
        restored: true,
        accountFlow: "restored-from-recorded-seed",
      };
    }
    const created = await createVaultViaUi(conn);
    return {
      conn,
      state: await uiState(conn),
      created: created.created === true,
      restored: false,
      accountFlow: "ui-create",
    };
  }

  if (st?.ok && st.value?.state === "locked") {
    const unlocked = await invoke(conn, "vault_unlock", {
      password: testPassword(),
    }, 30000);
    if (!unlocked?.ok || unlocked.value?.state !== "unlocked") {
      throw new Error(`vault_unlock failed: ${JSON.stringify(unlocked)}`);
    }
    const next = await reloadPage(conn);
    if (!(await waitForSelector(next, ".chats, .home-placeholder", 60000))) {
      throw new Error("Home did not render after direct unlock");
    }
    return {
      conn: next,
      state: await uiState(next),
      created: false,
      restored: false,
      accountFlow: "existing-vault",
    };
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

export function parseSecureWindowDump(dump, pkg = PKG) {
  const lines = String(dump || "").split("\n");
  let inApp = false;
  let windowLine = "";
  let secure = false;
  for (const line of lines) {
    if (/^\s*Window #\d+ Window\{/.test(line)) {
      inApp = line.includes(pkg);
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
    // API 36 dumpsys can print the symbolic `SECURE` token instead of a
    // numeric flags word. Match it as a standalone token so `FLAG_SECURE`
    // and words like `INSECURE` are not misread.
    if (/\bSECURE\b/.test(line)) secure = true;
  }
  return { secure, windowLine };
}

export function secureWindowInfo() {
  let dump = "";
  try {
    dump = sh("dumpsys window windows");
  } catch (error) {
    return { error: String(error), secure: null, dump: "" };
  }
  return { ...parseSecureWindowDump(dump), dump };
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

let resolvedDisplayId; // undefined = not resolved, null = unavailable

/**
 * Resolve the display token `screencap -d` actually expects. `-d 0` is
 * rejected on foldables (this SM-F711 returns zero bytes); the valid ids are
 * the SurfaceFlinger display tokens, e.g. `Display 4630947232161729154
 * (HWC display 0)`. Prefer the primary HWC display.
 */
export function resolveDisplayId() {
  if (resolvedDisplayId !== undefined) return resolvedDisplayId;
  let id = null;
  try {
    const dump = sh("dumpsys SurfaceFlinger --display-id");
    const hwc0 = /Display\s+(\d+)\s+\(HWC display 0\)/.exec(dump);
    const any = /^\s*Display\s+(\d+)/m.exec(dump);
    id = hwc0?.[1] ?? any?.[1] ?? null;
  } catch {
    id = null;
  }
  resolvedDisplayId = id;
  return id;
}

// Every screenshot this run produced, with its own path/error. Unlike the old
// single-slot global, one step's failure cannot bleed into another step's
// record; runScenario persists the whole list.
const screenshotRecords = [];

/** Error of the most recent saveScreenshot call (null if it succeeded). */
export function screenshotError() {
  const last = screenshotRecords.at(-1);
  return last ? last.error : null;
}

/**
 * Save a screenshot and return `{ path, error }`. Best-effort by default:
 * capture/write errors are recorded and `path` is null instead of throwing,
 * so FLAG_SECURE lock screens do not fail an otherwise passing scenario.
 * Pass `{ strict: true }` to throw.
 */
export function saveScreenshotDetailed(dir, name, opts = {}) {
  const strict = opts.strict === true;
  const displayId = resolveDisplayId();
  const attempts = [];
  let attempt = null;
  let buf = null;
  let at = -1;
  let source = "screencap";

  if (displayId) {
    attempt = runScreencap(["-p", "-d", displayId]);
    buf = attempt.buf;
    at = buf.indexOf(PNG_SIG);
    source = `screencap -p -d ${displayId}`;
    attempts.push({ source, code: attempt.code, png: at >= 0 });
  }
  if (at < 0) {
    // No display token (or the token was rejected): plain screencap still
    // works and prints a multi-display warning before the PNG, which the
    // trim below handles.
    attempt = runScreencap(["-p"]);
    buf = attempt.buf;
    at = buf.indexOf(PNG_SIG);
    source = "screencap -p";
    attempts.push({ source, code: attempt.code, png: at >= 0 });
  }
  if (at < 0) {
    const error = attempt?.error;
    const detail = error
      ? `exit=${attempt.code ?? "?"}, signal=${error.signal ?? "-"}: ${error.message}`
      : `exit=${attempt?.code ?? 0}`;
    const message =
      `screencap produced no PNG via ${source} (${detail}); ` +
      `payload ${describeBuf(buf ?? Buffer.alloc(0))}`;
    screenshotRecords.push({
      name,
      path: null,
      error: message,
      displayId,
      attempts,
    });
    if (strict) throw new Error(message);
    return { path: null, error: message };
  }
  if (at > 0) buf = buf.subarray(at);

  const path = join(dir, name);
  try {
    writeFileSync(path, buf);
  } catch (error) {
    const message = `screencap write failed (${path}): ${error?.message || error}`;
    screenshotRecords.push({
      name,
      path: null,
      error: message,
      displayId,
      attempts,
    });
    if (strict) throw new Error(message);
    return { path: null, error: message };
  }
  screenshotRecords.push({
    name,
    path,
    error: null,
    displayId,
    attempts,
  });
  return { path, error: null };
}

/** Back-compat wrapper: returns the path, or null on a best-effort failure. */
export function saveScreenshot(dir, name, opts = {}) {
  return saveScreenshotDetailed(dir, name, opts).path;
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
  // RUN_ID isolates this run from earlier rounds without deleting anything.
  const dir = join(EVIDENCE_ROOT, RUN_ID, `${date}-${SERIAL}-${safe}`);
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
    return redactSecrets(text);
  } catch (error) {
    return redactSecrets(String(error));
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
  // Per-process buffers, reset here so a caller that reuses the module for a
  // second scenario never carries evidence from the first.
  consoleRecords.length = 0;
  screenshotRecords.length = 0;
  runNotes.length = 0;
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
    // WebView console.warn/error never reaches logcat. They are evidence and,
    // like a failed assertion, fail the scenario.
    const consoleIssues = consoleRecords.filter(
      (record) => record.type === "warning" || record.type === "error",
    );
    summary.console = {
      total: consoleRecords.length,
      issues: consoleIssues.length,
    };
    if (consoleRecords.length > 0) {
      summary.console.records = consoleRecords.slice();
    }
    if (consoleIssues.length > 0) {
      summary.ok = false;
      summary.error ??=
        `console warning/error captured (${consoleIssues.length}): ` +
        `${consoleIssues[0].text}`;
    }
    // Carry every best-effort screenshot outcome, not a single global slot, so
    // a passing scenario still shows which PNG is missing and why.
    if (screenshotRecords.length > 0) {
      summary.screenshots = screenshotRecords.map((record) => ({
        name: record.name,
        path: record.path,
        error: record.error,
        displayId: record.displayId,
      }));
      const failedShots = screenshotRecords.filter((record) => record.error);
      if (failedShots.length > 0 && !summary.screenshotError) {
        summary.screenshotError = failedShots[0].error;
      }
    }
    if (runNotes.length > 0) summary.warnings = runNotes.slice();
    // Write side evidence first; any failure becomes part of the summary, and
    // summary.json is written last so its `ok` reflects the real outcome.
    const evidenceErrors = [];
    const writeEvidence = (label, write) => {
      try {
        write();
      } catch (error) {
        evidenceErrors.push(`${label}: ${error?.stack || error}`);
      }
    };
    writeEvidence("logcat.txt", () => saveText(dir, "logcat.txt", logcatTail(800)));
    if (consoleRecords.length > 0) {
      writeEvidence("console.json", () =>
        saveJson(dir, "console.json", consoleRecords.slice()),
      );
    }
    if (runNotes.length > 0) {
      writeEvidence("notes.json", () =>
        saveJson(dir, "notes.json", runNotes.slice()),
      );
    }
    if (evidenceErrors.length > 0) {
      summary.ok = false;
      summary.evidenceErrors = evidenceErrors;
      summary.error ??= `evidence write failed: ${evidenceErrors[0]}`;
    }
    writeEvidence("summary.json", () => saveJson(dir, "summary.json", summary));
    // The printed result must match the real outcome: a failed evidence write
    // is a failure even when every assertion passed.
    const ok = summary.ok && evidenceErrors.length === 0;
    log(
      JSON.stringify(
        {
          scenario: name,
          ok,
          dir,
          steps: summary.steps,
          console: summary.console,
          warnings: summary.warnings ?? [],
          screenshotError: summary.screenshotError ?? null,
          evidenceWriteError: evidenceErrors.length > 0 ? evidenceErrors : null,
          error: summary.error || null,
        },
        null,
        2,
      ),
    );
    if (evidenceErrors.length > 0) {
      log(
        `[runScenario] failed to write evidence: ` +
          `${evidenceErrors.join(" | ")}`,
      );
    }
    closeAllConns();
    process.exit(ok ? 0 : 1);
  }
  return summary;
}
