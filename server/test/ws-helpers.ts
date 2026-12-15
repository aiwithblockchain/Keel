/** WS 用例共用工具：登录取 token、升级连接、等待帧/关闭。 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { SELF } from "cloudflare:test";
import { expect } from "vitest";

import { deriveAddress } from "../src/address";
import { loginSigningBytes } from "../src/auth";
import { encodeBytes, encodeMap, encodeText, encodeUint } from "../src/cbor";

export const BASE = "https://keel.test";

export function b64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromB64url(text: string): Uint8Array {
  const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export async function post(
  path: string,
  body: unknown,
  token?: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...extraHeaders,
  };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return SELF.fetch(`${BASE}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

export interface Account {
  priv: Uint8Array;
  pk: Uint8Array;
  address: string;
  accessToken: string;
}

/** 构造 `POST /v1/messages` 的外层 CBOR 信封（规范键序由 encodeMap 保证）。 */
export function envelopeFor(
  from: Account,
  to: string,
  ct: Uint8Array = new Uint8Array(64).fill(0xaa),
): string {
  return b64url(
    encodeMap([
      ["v", encodeUint(1)],
      ["suite", encodeUint(1)],
      ["kind", encodeUint(1)],
      ["from", encodeText(from.address)],
      ["to", encodeText(to)],
      ["id", encodeBytes(crypto.getRandomValues(new Uint8Array(16)))],
      ["ts", encodeUint(Date.now())],
      ["eph", encodeBytes(from.pk)],
      ["nonce", encodeBytes(new Uint8Array(24))],
      ["ct", encodeBytes(ct)],
    ]),
  );
}

export async function sendMessage(
  from: Account,
  to: string,
  options: { ct?: Uint8Array } = {},
): Promise<{ id: string; envelope: string }> {
  const envelope = envelopeFor(from, to, options.ct);
  const response = await post("/v1/messages", { envelope }, from.accessToken);
  expect(response.status).toBe(202);
  const body = (await response.json()) as { id: string };
  return { id: body.id, envelope };
}

export async function login(seed: number): Promise<Account> {
  const priv = new Uint8Array(32).fill(seed);
  const pk = secp256k1.getPublicKey(priv, true);
  const address = deriveAddress(pk);

  const challenge = await post("/v1/auth/challenge", { pk: b64url(pk) });
  expect(challenge.status).toBe(200);
  const issued = (await challenge.json()) as {
    challengeId: string;
    challenge: string;
    iat: number;
  };
  const sig = b64url(
    secp256k1.sign(
      loginSigningBytes({
        publicKey: pk,
        challenge: fromB64url(issued.challenge),
        iat: issued.iat,
      }),
      priv,
    ),
  );
  const verify = await post("/v1/auth/verify", {
    challengeId: issued.challengeId,
    sig,
  });
  expect(verify.status).toBe(200);
  const tokens = (await verify.json()) as { accessToken: string };
  return { priv, pk, address, accessToken: tokens.accessToken };
}

export interface WsClient {
  socket: WebSocket;
  messages: Array<Record<string, unknown> & { type: string; data: Record<string, unknown> }>;
  closed: Promise<{ code: number; reason: string }>;
  send(frame: unknown): void;
  close(): void;
}

export async function connectWs(ip = "203.0.113.10"): Promise<WsClient> {
  const response = await SELF.fetch(`${BASE}/v1/ws`, {
    method: "GET",
    headers: {
      upgrade: "websocket",
      "cf-connecting-ip": ip,
    },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (socket === null) throw new Error("missing webSocket on 101");
  socket.accept();

  const messages: WsClient["messages"] = [];
  socket.addEventListener("message", (event) => {
    messages.push(JSON.parse(event.data as string) as WsClient["messages"][number]);
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.addEventListener("close", (event) => {
      resolve({
        code: (event as CloseEvent).code,
        reason: (event as CloseEvent).reason,
      });
    });
  });

  return {
    socket,
    messages,
    closed,
    send: (frame) => socket.send(JSON.stringify(frame)),
    close: () => socket.close(1000, "test done"),
  };
}

export async function authenticate(
  client: WsClient,
  accessToken: string,
): Promise<void> {
  client.send({ v: 1, type: "auth", data: { accessToken } });
  const authOk = await waitForMessage(client, "auth_ok");
  expect(authOk.data.accessExpiresAt).toBeTypeOf("number");
}

export async function waitForMessage(
  client: WsClient,
  type: string,
  timeoutMs = 2_000,
): Promise<WsClient["messages"][number]> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = client.messages.find((frame) => frame.type === type);
    if (found !== undefined) return found;
    await sleep(10);
  }
  throw new Error(
    `timed out waiting for ${type}; got ${client.messages.map((frame) => frame.type).join(",")}`,
  );
}

export async function waitForClose(
  client: WsClient,
  timeoutMs = 2_000,
): Promise<{ code: number; reason: string }> {
  return Promise.race([
    client.closed,
    sleep(timeoutMs).then(() => {
      throw new Error("timed out waiting for close");
    }),
  ]);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 固定窗口限流用例防跨窗偶发：服务端按 `floor(now / windowMs)` 分桶计数，
 * 请求序列横跨窗口边界时计数会清零。当前窗口剩余不足 safetyMs 时先等到下一窗口。
 *
 * 调用方需把用例超时放宽到足以覆盖等待（等待上限约 safetyMs）。
 */
export async function alignToRateWindow(
  windowMs = 60_000,
  safetyMs = 10_000,
): Promise<void> {
  const remaining = windowMs - (Date.now() % windowMs);
  if (remaining <= safetyMs) {
    await sleep(remaining + 50);
  }
}
