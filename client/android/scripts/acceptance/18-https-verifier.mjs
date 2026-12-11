// 18 — Android HTTPS verifier probe.
//
// staging/production builds talk https://. The shared reqwest stack links
// rustls-platform-verifier on Android; when it has not been initialized the
// first request panics on a tokio worker and the command never settles (the UI
// then stays on "Loading conversations…"). This probe fails when an
// authenticated request does not settle within 10 s, or when the verifier's
// uninitialized panic shows up in logcat.
//
// HTTPS and WSS use different TLS stacks on Android:
//   - HTTPS (reqwest) goes through rustls-platform-verifier, initialized by the
//     shell at startup; the steps below cover it.
//   - WSS (tokio-tungstenite) uses bundled webpki roots and never touches the
//     platform verifier, so it has its own check: a fresh process must reach
//     `keel-messaging: auth_ok` after Home opens the network gate.
import {
  ensureHome,
  freshProcess,
  invoke,
  logcatClear,
  logcatTail,
  runScenario,
  saveJson,
  saveText,
} from "./lib.mjs";

const PROBE_TIMEOUT_MS = 10_000;
const WS_TIMEOUT_MS = 25_000;
const PANIC_MARKERS = [
  "Expect rustls-platform-verifier to be initialized",
  "rustls-platform-verifier-0.7.1/src/android.rs:90",
  // ndk-context accesses panic too when tao has not initialized the context.
  "android context was not initialized",
];
const WS_AUTH_OK = "keel-messaging: auth_ok";
const WS_CONNECT_FAILED = "keel-messaging: ws connect failed";

async function probe(conn, name, args) {
  const started = Date.now();
  try {
    const value = await invoke(conn, name, args, PROBE_TIMEOUT_MS);
    return { name, ms: Date.now() - started, settled: true, value };
  } catch (error) {
    return {
      name,
      ms: Date.now() - started,
      settled: false,
      error: String(error),
    };
  }
}

function logcatSnapshot() {
  return logcatTail(8000);
}

async function waitForLogcat(marker, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (logcatSnapshot().includes(marker)) {
      return { found: true, ms: Date.now() - started };
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return { found: false, ms: Date.now() - started };
}

await runScenario("18-https-verifier", async ({ dir, summary, step }) => {
  // A fresh process guarantees no WS supervisor is already connected, so the
  // auth_ok marker below belongs to this run instead of an earlier one.
  const restarted = await freshProcess();
  logcatClear();
  const ensured = await ensureHome(restarted);
  const app = ensured.conn ?? restarted;

  const enable = await probe(app, "network_enable");
  step(
    "network_enable settles within 10 s",
    `<= ${PROBE_TIMEOUT_MS} ms`,
    { ms: enable.ms, settled: enable.settled, value: enable.value },
    enable.settled,
  );

  const requests = await probe(app, "request_list");
  // A structured answer is required: success, or AUTH_FAILED when no local
  // identity is logged in. NETWORK / other codes mean the HTTPS path itself
  // failed, which must not pass just because the call settled.
  const requestCode =
    requests.value?.ok === false ? (requests.value.error?.code ?? null) : null;
  const requestOk = requests.value?.ok !== false;
  step(
    "request_list returns ok or AUTH_FAILED within 10 s",
    `ok=true or AUTH_FAILED (<= ${PROBE_TIMEOUT_MS} ms)`,
    {
      ms: requests.ms,
      settled: requests.settled,
      code: requestCode,
      ok: requests.value?.ok ?? null,
    },
    requests.settled && (requestOk || requestCode === "AUTH_FAILED"),
  );

  let ws = { applicable: false };
  if (requestCode === "AUTH_FAILED") {
    summary.skipped = true;
    summary.reason = "本地身份未登录（request_list AUTH_FAILED），WS 建连步骤不适用";
  } else {
    const authOk = await waitForLogcat(WS_AUTH_OK, WS_TIMEOUT_MS);
    const failedLines = logcatSnapshot()
      .split("\n")
      .filter((line) => line.includes(WS_CONNECT_FAILED));
    ws = {
      applicable: true,
      connectedMs: authOk.ms,
      connectFailedLines: failedLines.length,
    };
    step(
      "WSS connects via webpki roots (keel-messaging: auth_ok)",
      `<= ${WS_TIMEOUT_MS} ms`,
      ws,
      authOk.found,
    );
  }

  const logcat = logcatSnapshot();
  const panicLines = logcat
    .split("\n")
    .filter((line) => PANIC_MARKERS.some((marker) => line.includes(marker)));
  step(
    "logcat has no uninitialized TLS verifier panic",
    [],
    panicLines,
    panicLines.length === 0,
  );

  saveJson(dir, "probe.json", { enable, requests, requestCode, ws, panicLines });
  saveText(dir, "logcat.txt", logcat);
  summary.probe = { requestCode, requestMs: requests.ms, ws };
});
