// APNs feasibility POC. No secrets in code: credentials come from env / .dev.vars.
//
// Routes:
//   GET  /probe?url=...   fetch an arbitrary URL and report the HTTP version the
//                         remote server saw (use https://tls.peet.ws/api/all).
//   POST /apns-probe      send a bogus-token request to the APNs sandbox to test
//                         transport reachability without any credentials.
//   POST /apns?device=... send a real push using env credentials.

import { connect } from "cloudflare:sockets";

const APNS_SANDBOX = "https://api.sandbox.push.apple.com";
const APNS_PROD = "https://api.push.apple.com";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/probe") return probe(url);
    if (url.pathname === "/apns-probe") return apnsProbe();
    if (url.pathname === "/socket-probe") return socketProbe();
    if (url.pathname === "/apns") return apnsSend(env, url);
    return new Response("routes: /probe?url=, /apns-probe, /socket-probe, /apns?device=", { status: 404 });
  },
};

// Raw TLS + HTTP/2 preface over connect(): tests whether the socket API can
// reach APNs when fetch() cannot, and whether APNs answers with a SETTINGS frame.
async function socketProbe() {
  const started = Date.now();
  const preface = new TextEncoder().encode("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");
  const settings = new Uint8Array([0, 0, 0, 4, 0, 0, 0, 0, 0]);
  const frame = new Uint8Array(preface.length + settings.length);
  frame.set(preface);
  frame.set(settings, preface.length);

  let socket;
  try {
    socket = connect({ hostname: "api.sandbox.push.apple.com", port: 443 }, { secureTransport: "on" });
    const writer = socket.writable.getWriter();
    await writer.write(frame);
    const reader = socket.readable.getReader();
    const first = await Promise.race([
      reader.read(),
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 10_000)),
    ]);
    const bytes = first.timeout || first.done ? null : Array.from(first.value.slice(0, 16));
    return Response.json({
      elapsed_ms: Date.now() - started,
      timeout: Boolean(first.timeout),
      first_bytes: bytes,
      is_http2_settings: Boolean(bytes && bytes[3] === 4),
    });
  } catch (error) {
    return Response.json({ error: String(error), elapsed_ms: Date.now() - started }, { status: 502 });
  } finally {
    try { await socket?.close(); } catch {}
  }
}

async function probe(url) {
  const target = url.searchParams.get("url");
  if (!target) return new Response("missing url", { status: 400 });
  const started = Date.now();
  try {
    const res = await fetch(target, { redirect: "manual" });
    const text = await res.text();
    let reported = null;
    try {
      reported = JSON.parse(text).http_version ?? null;
    } catch {}
    return Response.json({
      target,
      status: res.status,
      elapsed_ms: Date.now() - started,
      reported_http_version: reported,
      body_head: text.slice(0, 300),
    });
  } catch (error) {
    return Response.json(
      { target, error: String(error), elapsed_ms: Date.now() - started },
      { status: 502 },
    );
  }
}

async function apnsProbe() {
  const started = Date.now();
  try {
    const res = await fetch(`${APNS_SANDBOX}/3/device/${"0".repeat(64)}`, {
      method: "POST",
      headers: {
        authorization: "bearer invalid.jwt.token",
        "apns-topic": "com.example.keel.poc",
        "apns-push-type": "alert",
        "content-type": "application/json",
      },
      body: JSON.stringify({ aps: { alert: "probe" } }),
    });
    return Response.json({
      status: res.status,
      apns_id: res.headers.get("apns-id"),
      body: await res.text(),
      elapsed_ms: Date.now() - started,
    });
  } catch (error) {
    return Response.json(
      { error: String(error), elapsed_ms: Date.now() - started },
      { status: 502 },
    );
  }
}

async function apnsSend(env, url) {
  const device = url.searchParams.get("device") ?? env.APNS_DEVICE_TOKEN;
  const missing = ["APNS_KEY_ID", "APNS_TEAM_ID", "APNS_KEY_P8", "APNS_TOPIC", "APNS_DEVICE_TOKEN"]
    .filter((name) => !env[name] && !(name === "APNS_DEVICE_TOKEN" && device));
  if (missing.length > 0) {
    return Response.json({ missing_env: missing }, { status: 400 });
  }
  const host = env.APNS_ENVIRONMENT === "production" ? APNS_PROD : APNS_SANDBOX;
  const started = Date.now();
  try {
    const jwt = await apnsJwt(env);
    const res = await fetch(`${host}/3/device/${device}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${jwt}`,
        "apns-topic": env.APNS_TOPIC,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "content-type": "application/json",
      },
      body: JSON.stringify({ aps: { alert: { title: "Keel POC", body: "hello" }, sound: "default" } }),
    });
    return Response.json({
      status: res.status,
      apns_id: res.headers.get("apns-id"),
      body: await res.text(),
      elapsed_ms: Date.now() - started,
    });
  } catch (error) {
    return Response.json(
      { error: String(error), elapsed_ms: Date.now() - started },
      { status: 502 },
    );
  }
}

// APNs token auth: ES256 over {alg,kid}.{iss,iat}. WebCrypto returns the
// IEEE-P1363 r||s signature JWT expects.
async function apnsJwt(env) {
  const der = pemToDer(env.APNS_KEY_P8);
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const header = base64url(new TextEncoder().encode(JSON.stringify({ alg: "ES256", kid: env.APNS_KEY_ID })));
  const claims = base64url(new TextEncoder().encode(JSON.stringify({ iss: env.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) })));
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(`${header}.${claims}`),
  );
  return `${header}.${claims}.${base64url(new Uint8Array(signature))}`;
}

function pemToDer(pem) {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  const raw = atob(body);
  const der = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) der[i] = raw.charCodeAt(i);
  return der;
}

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
