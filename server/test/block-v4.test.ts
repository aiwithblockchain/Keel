/**
 * 拉黑/解除拉黑 v4（v13）服务端测试矩阵 S1–S23。
 *
 * 覆盖服务端错误码 blocked、block/unblock/reject/accept/relations 语义、
 * 发送检查顺序与竞态副作用、媒体上传拦截与写守卫、WS 推送、早期 dedup 回归、
 * pending 回执中性 undelivered、自然过期 expired 不变、日志/响应脱敏。
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { deriveAddress } from "../src/address";
import type { AccessContext } from "../src/auth";
import { encodeBytes, encodeMap, encodeText, encodeUint } from "../src/cbor";
import {
  MESSAGE_SENDER_RATE_LIMIT,
  RATE_LIMIT_DAY_WINDOW_MS,
  RATE_LIMIT_MINUTE_WINDOW_MS,
  RATE_LIMIT_WEEK_WINDOW_MS,
} from "../src/config";
import type { Env } from "../src/config";
import { handleMediaUpload } from "../src/media";
import { handleSendMessage } from "../src/messages";
import {
  evaluateSendGate,
  handleAcceptRequest,
  handleBlock,
} from "../src/relationships";
import {
  BASE,
  authenticate,
  b64url,
  connectWs,
  login,
  post,
  sendMessage,
  sleep,
  waitForMessage,
  type Account,
  type WsClient,
} from "./ws-helpers";

const DAY_MS = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM deletion_jobs"),
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM media_objects"),
    env.DB.prepare("DELETE FROM media_tombstones"),
    env.DB.prepare("DELETE FROM memberships"),
    env.DB.prepare("DELETE FROM message_receipts"),
    env.DB.prepare("DELETE FROM messages"),
    env.DB.prepare("DELETE FROM requests"),
    env.DB.prepare("DELETE FROM blocks"),
    env.DB.prepare("DELETE FROM seq_counters"),
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM access_tokens"),
  ]);
  const listed = await env.MEDIA.list();
  await Promise.all(listed.objects.map((object) => env.MEDIA.delete(object.key)));
});

function authOf(account: Account): AccessContext {
  return { address: account.address, tokenHash: "test", platform: "ios" };
}

async function count(tableWhere: string, ...args: unknown[]): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${tableWhere}`)
    .bind(...args)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function rateCount(dimension: string, key: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(count), 0) AS n FROM rate_counters
      WHERE dimension = ? AND key = ?`,
  )
    .bind(dimension, key)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function get(path: string, token: string): Promise<Response> {
  return SELF.fetch(`${BASE}${path}`, {
    headers: { authorization: `Bearer ${token}` },
  });
}

async function del(path: string, token: string): Promise<Response> {
  return SELF.fetch(`${BASE}${path}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

function buildEnvelope(options: {
  from: Account;
  to: string;
  id?: Uint8Array;
  kind?: number;
  ct?: Uint8Array;
}): { id: string; envelope: string } {
  const idBytes = options.id ?? crypto.getRandomValues(new Uint8Array(16));
  const envelope = b64url(
    encodeMap([
      ["v", encodeUint(1)],
      ["suite", encodeUint(1)],
      ["kind", encodeUint(options.kind ?? 1)],
      ["from", encodeText(options.from.address)],
      ["to", encodeText(options.to)],
      ["id", encodeBytes(idBytes)],
      ["ts", encodeUint(Date.now())],
      ["eph", encodeBytes(options.from.pk)],
      ["nonce", encodeBytes(new Uint8Array(24))],
      ["ct", encodeBytes(options.ct ?? new Uint8Array(64).fill(0xaa))],
    ]),
  );
  return { id: b64url(idBytes), envelope };
}

function sendEnvelope(
  from: Account,
  envelope: string,
  options: { mediaIds?: string[]; platform?: string } = {},
): Promise<Response> {
  const body: Record<string, unknown> = { envelope };
  if (options.mediaIds !== undefined) body.mediaIds = options.mediaIds;
  return post("/v1/messages", body, from.accessToken, {
    "x-keel-platform": options.platform ?? "ios",
  });
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

async function member(seed: number): Promise<Account> {
  const account = await login(seed);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO memberships (address, until, tier, source, updated_at)
     VALUES (?, ?, 'test', 'test', ?)`,
  )
    .bind(account.address, now + 3_600_000, now)
    .run();
  return account;
}

async function seedMedia(
  owner: string,
  recipient: string,
): Promise<{ mediaId: string; body: Uint8Array; sha: string }> {
  const mediaId = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const body = crypto.getRandomValues(new Uint8Array(64));
  const sha = await sha256Hex(body);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO media_objects
       (media_id, owner, upload_id, ciphertext_size, ciphertext_sha256,
        created_at, expires_at, message_id, recipient, state)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 'active')`,
  )
    .bind(
      mediaId,
      owner,
      `upload-${crypto.randomUUID()}`,
      body.byteLength,
      sha,
      now,
      now + 7 * DAY_MS,
      recipient,
    )
    .run();
  await env.MEDIA.put(`m/${mediaId}`, body);
  return { mediaId, body, sha };
}

function uploadHeaders(
  uploadId: string,
  sha: string,
  to: string,
): Record<string, string> {
  return {
    "x-keel-upload-id": uploadId,
    "x-keel-ciphertext-sha256": sha,
    "x-keel-to": to,
  };
}

function uploadRaw(
  token: string,
  body: Uint8Array,
  headers: Record<string, string>,
): Promise<Response> {
  return SELF.fetch(`${BASE}/v1/media`, {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      authorization: `Bearer ${token}`,
      ...headers,
    },
    body,
  });
}

function jsonRequest(path: string, body: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function withBeforeBatch(baseEnv: Env, before: () => Promise<void>): Env {
  let ran = false;
  const realDb = baseEnv.DB;
  const db = new Proxy(realDb, {
    get(target, prop, receiver) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (!ran) {
            ran = true;
            await before();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new Proxy(baseEnv, {
    get(target, prop, receiver) {
      if (prop === "DB") return db;
      return Reflect.get(target, prop, receiver);
    },
  }) as Env;
}

/** 在包含 INSERT INTO messages 的最终批次前插入 active block（模拟门禁后竞态）。 */
function withBlockBeforeMessageBatch(
  baseEnv: Env,
  blocker: string,
  blocked: string,
): Env {
  let inserted = false;
  const realDb = baseEnv.DB;
  const sqlByStatement = new WeakMap<object, string>();
  const db = new Proxy(realDb, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          const statement = target.prepare(sql);
          return new Proxy(statement, {
            get(stmtTarget, stmtProp) {
              if (stmtProp === "bind") {
                return (...args: unknown[]) => {
                  const bound = (
                    stmtTarget as unknown as {
                      bind: (...a: unknown[]) => D1PreparedStatement;
                    }
                  ).bind(...args);
                  sqlByStatement.set(bound as object, sql);
                  return bound;
                };
              }
              const value = Reflect.get(stmtTarget, stmtProp, stmtTarget);
              return typeof value === "function"
                ? value.bind(stmtTarget)
                : value;
            },
          });
        };
      }
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const shouldRace =
            !inserted &&
            statements.some((statement) =>
              (sqlByStatement.get(statement as object) ?? "").includes(
                "INSERT INTO messages",
              ),
            );
          if (shouldRace) {
            inserted = true;
            await realDb
              .prepare(
                "INSERT INTO blocks (blocker, blocked, blocked_at) VALUES (?, ?, ?)",
              )
              .bind(blocker, blocked, Date.now())
              .run();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new Proxy(baseEnv, {
    get(target, prop, receiver) {
      if (prop === "DB") return db;
      return Reflect.get(target, prop, receiver);
    },
  }) as Env;
}

/** 在匹配 SQL 的语句 run 前插入 active block（模拟预检查后的 TOCTOU）。 */
function withBlockBeforeStatementRun(
  baseEnv: Env,
  match: (sql: string) => boolean,
  blocker: string,
  blocked: string,
): Env {
  let inserted = false;
  const realDb = baseEnv.DB;
  const db = new Proxy(realDb, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!match(sql)) return statement;
          return new Proxy(statement, {
            get(stmtTarget, stmtProp) {
              if (stmtProp === "bind") {
                return (...args: unknown[]) => {
                  const bound = (
                    stmtTarget as unknown as {
                      bind: (...a: unknown[]) => D1PreparedStatement;
                    }
                  ).bind(...args);
                  return new Proxy(bound, {
                    get(boundTarget, boundProp) {
                      if (boundProp === "run") {
                        return async () => {
                          if (!inserted) {
                            inserted = true;
                            await realDb
                              .prepare(
                                "INSERT INTO blocks (blocker, blocked, blocked_at) VALUES (?, ?, ?)",
                              )
                              .bind(blocker, blocked, Date.now())
                              .run();
                          }
                          return boundTarget.run();
                        };
                      }
                      const value = Reflect.get(
                        boundTarget,
                        boundProp,
                        boundTarget,
                      );
                      return typeof value === "function"
                        ? value.bind(boundTarget)
                        : value;
                    },
                  });
                };
              }
              const value = Reflect.get(stmtTarget, stmtProp, stmtTarget);
              return typeof value === "function"
                ? value.bind(stmtTarget)
                : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new Proxy(baseEnv, {
    get(target, prop, receiver) {
      if (prop === "DB") return db;
      return Reflect.get(target, prop, receiver);
    },
  }) as Env;
}

async function makeAcceptedPair(
  seedA: number,
  seedB: number,
  options: { aMember?: boolean } = {},
): Promise<{ a: Account; b: Account; first: { id: string; envelope: string } }> {
  const a = options.aMember === true ? await member(seedA) : await login(seedA);
  const b = await login(seedB);
  const first = await sendMessage(a, b.address);
  const accepted = await post(
    `/v1/requests/${a.address}/accept`,
    {},
    b.accessToken,
  );
  expect(accepted.status).toBe(200);
  return { a, b, first };
}

async function receiptsFor(
  client: WsClient,
  messageId: string,
): Promise<WsClient["messages"]> {
  return client.messages.filter(
    (frame) => frame.type === "receipt" && frame.data.messageId === messageId,
  );
}

async function waitForFrame(
  client: WsClient,
  predicate: (frame: WsClient["messages"][number]) => boolean,
  timeoutMs = 2_000,
): Promise<WsClient["messages"][number]> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = client.messages.find(predicate);
    if (found !== undefined) return found;
    await sleep(10);
  }
  throw new Error(
    `timed out; got ${client.messages
      .map((frame) => `${frame.type}:${JSON.stringify(frame.data)}`)
      .join(",")}`,
  );
}

describe("S1/S20 block with accepted relation and WS push", () => {
  it("keeps accepted, pushes relation only to blocker, relations/block list shape", async () => {
    const { a, b } = await makeAcceptedPair(0x11, 0x12);
    const aClient = await connectWs("203.0.113.11");
    const bClient = await connectWs("203.0.113.12");
    try {
      await authenticate(aClient, a.accessToken);
      await authenticate(bClient, b.accessToken);

      const response = await post(`/v1/block/${a.address}`, {}, b.accessToken);
      expect(response.status).toBe(200);
      const blocked = await json<{ blockedAt: number }>(response);
      expect(blocked.blockedAt).toBeTypeOf("number");
      expect(Object.keys(blocked)).toEqual(["blockedAt"]);

      const relation = await waitForMessage(bClient, "relation");
      expect(relation.data).toEqual({ change: "blocked", blockedCount: 1 });
      await sleep(120);
      expect(aClient.messages.some((frame) => frame.type === "relation")).toBe(
        false,
      );
      expect(aClient.messages.some((frame) => frame.type === "receipt")).toBe(
        false,
      );

      const requests = await env.DB.prepare(
        "SELECT from_address, to_address, state FROM requests",
      ).all<{ from_address: string; to_address: string; state: string }>();
      expect(requests.results).toEqual([
        { from_address: a.address, to_address: b.address, state: "accepted" },
      ]);
      expect(await count("messages")).toBe(1);

      const blockRow = await env.DB.prepare(
        "SELECT blocked_at, unblocked_at, cooldown_until FROM blocks WHERE blocker = ? AND blocked = ?",
      )
        .bind(b.address, a.address)
        .first<{
          blocked_at: number;
          unblocked_at: number | null;
          cooldown_until: number | null;
        }>();
      expect(blockRow).toEqual({
        blocked_at: blocked.blockedAt,
        unblocked_at: null,
        cooldown_until: null,
      });

      const list = await json<{
        blocks: Array<{ address: string; blockedAt: number }>;
      }>(await get("/v1/block", b.accessToken));
      expect(list.blocks).toEqual([
        { address: a.address, blockedAt: blocked.blockedAt },
      ]);
      expect(Object.keys(list.blocks[0]!)).toEqual(["address", "blockedAt"]);
      expect(await json<{ blocks: unknown[] }>(await get("/v1/block", a.accessToken))).toEqual({
        blocks: [],
      });

      const relationsA = await json<{
        relations: Array<{ peer: string; state: string; updatedAt: number }>;
      }>(await get("/v1/relations", a.accessToken));
      const relationsB = await json<{
        relations: Array<{ peer: string; state: string; updatedAt: number }>;
      }>(await get("/v1/relations", b.accessToken));
      expect(relationsA.relations).toMatchObject([
        { peer: b.address, state: "accepted" },
      ]);
      expect(relationsB.relations).toMatchObject([
        { peer: a.address, state: "accepted" },
      ]);
    } finally {
      aClient.close();
      bClient.close();
    }
  });
});

describe("S2/S3 active block send rejection", () => {
  it("rejects both directions with 403 blocked without rows, seq, push, or recipient bucket", async () => {
    const a = await login(0x13);
    const b = await login(0x14);
    const aClient = await connectWs("203.0.113.13");
    const bClient = await connectWs("203.0.113.14");
    try {
      await authenticate(aClient, a.accessToken);
      await authenticate(bClient, b.accessToken);

      const blockedResponse = await post(`/v1/block/${b.address}`, {}, a.accessToken);
      expect(blockedResponse.status).toBe(200);

      const fromBlockedToBlocker = await sendEnvelope(
        b,
        buildEnvelope({ from: b, to: a.address }).envelope,
      );
      expect(fromBlockedToBlocker.status).toBe(403);
      expect(await errorCode(fromBlockedToBlocker)).toBe("blocked");

      const fromBlockerToBlocked = await sendEnvelope(
        a,
        buildEnvelope({ from: a, to: b.address }).envelope,
      );
      expect(fromBlockerToBlocked.status).toBe(403);
      expect(await errorCode(fromBlockerToBlocked)).toBe("blocked");

      expect(await count("messages")).toBe(0);
      expect(await count("requests")).toBe(0);
      expect(await count("message_receipts")).toBe(0);
      expect(await count("seq_counters")).toBe(0);
      // 发件人限流在 block 前已扣；正常第 7 步 blocked 不进入第 8 步，不扣收件桶。
      expect(await rateCount("msg_send_sender", a.address)).toBe(1);
      expect(await rateCount("msg_send_sender", b.address)).toBe(1);
      expect(await rateCount("msg_send_recipient", a.address)).toBe(0);
      expect(await rateCount("msg_send_recipient", b.address)).toBe(0);

      await sleep(100);
      expect(aClient.messages.some((frame) => frame.type === "message")).toBe(
        false,
      );
      expect(bClient.messages.some((frame) => frame.type === "message")).toBe(
        false,
      );
      expect(aClient.messages.some((frame) => frame.type === "request")).toBe(
        false,
      );
      expect(bClient.messages.some((frame) => frame.type === "request")).toBe(
        false,
      );
    } finally {
      aClient.close();
      bClient.close();
    }
  });
});

describe("S4 blocked retries and media sends", () => {
  it("blocks media/text new ids and accepted id replay without writing rows", async () => {
    const { a, b, first } = await makeAcceptedPair(0x15, 0x16, {
      aMember: true,
    });
    const media = await seedMedia(a.address, b.address);
    const before = {
      messages: await count("messages"),
      requests: await count("requests"),
      receipts: await count("message_receipts"),
      senderRate: await rateCount("msg_send_sender", a.address),
    };
    expect((await post(`/v1/block/${a.address}`, {}, b.accessToken)).status).toBe(
      200,
    );

    const oldAcceptedReplay = await sendEnvelope(a, first.envelope);
    expect(oldAcceptedReplay.status).toBe(403);
    expect(await errorCode(oldAcceptedReplay)).toBe("blocked");

    const newText = buildEnvelope({ from: a, to: b.address });
    for (let i = 0; i < 2; i += 1) {
      const response = await sendEnvelope(a, newText.envelope);
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe("blocked");
    }
    const mediaSend1 = buildEnvelope({ from: a, to: b.address, kind: 2 });
    const mediaSend2 = buildEnvelope({ from: a, to: b.address, kind: 2 });
    for (const envelope of [mediaSend1.envelope, mediaSend2.envelope]) {
      const response = await sendEnvelope(a, envelope, {
        mediaIds: [media.mediaId],
      });
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe("blocked");
    }

    expect(await count("messages")).toBe(before.messages);
    expect(await count("requests")).toBe(before.requests);
    expect(await count("message_receipts")).toBe(before.receipts);
    const mediaRow = await env.DB.prepare(
      "SELECT state, message_id FROM media_objects WHERE media_id = ?",
    )
      .bind(media.mediaId)
      .first<{ state: string; message_id: string | null }>();
    expect(mediaRow).toEqual({ state: "active", message_id: null });
    // 新 id 发件人限流按第 5 步已扣；早期 dedup 重放不新增计数。
    expect(await rateCount("msg_send_sender", a.address)).toBe(
      before.senderRate + 4,
    );
    expect(await count("seq_counters")).toBe(1);
  });

  it("rejects an old pending id retry after block with 403 blocked and no rows", async () => {
    const a = await login(0x17);
    const b = await login(0x18);
    const pending = await sendMessage(a, b.address);
    expect((await post(`/v1/block/${a.address}`, {}, b.accessToken)).status).toBe(
      200,
    );
    expect(await count("messages")).toBe(0);
    expect(await count("requests")).toBe(0);
    expect(await count("message_receipts")).toBe(1);
    const receipt = await env.DB.prepare(
      "SELECT status FROM message_receipts WHERE sender = ? AND id = ?",
    )
      .bind(a.address, pending.id)
      .first<{ status: string }>();
    expect(receipt).toEqual({ status: "undelivered" });

    const retry = await sendEnvelope(a, pending.envelope);
    expect(retry.status).toBe(403);
    expect(await errorCode(retry)).toBe("blocked");
    expect(await count("messages")).toBe(0);
    expect(await count("requests")).toBe(0);
  });
});

describe("S5/S8/S9/S10 unblock behavior", () => {
  it("S5: unblock lets the blocked party immediately retry a failed message in an accepted session", async () => {
    const { a, b, first } = await makeAcceptedPair(0x19, 0x1a);
    expect((await post(`/v1/block/${b.address}`, {}, a.accessToken)).status).toBe(
      200,
    );
    const failed = buildEnvelope({ from: b, to: a.address });
    const blocked = await sendEnvelope(b, failed.envelope);
    expect(blocked.status).toBe(403);
    expect(await errorCode(blocked)).toBe("blocked");

    const unblocked = await del(`/v1/block/${b.address}`, a.accessToken);
    expect(unblocked.status).toBe(200);
    expect(Object.keys(await json<Record<string, unknown>>(unblocked))).toEqual([
      "unblockedAt",
    ]);

    const retried = await sendEnvelope(b, failed.envelope);
    expect(retried.status).toBe(202);
    const fresh = buildEnvelope({ from: b, to: a.address });
    expect((await sendEnvelope(b, fresh.envelope)).status).toBe(202);

    expect(
      await env.DB.prepare(
        "SELECT state FROM requests WHERE from_address = ? AND to_address = ?",
      )
        .bind(a.address, b.address)
        .first<{ state: string }>(),
    ).toEqual({ state: "accepted" });
    expect(
      await count("messages WHERE sender = ? AND id = ?", a.address, first.id),
    ).toBe(1);
    expect(await count("messages")).toBe(3);
  });

  it("S8: unblock does not resurrect pending and both parties can immediately start a new request", async () => {
    const a = await login(0x1b);
    const b = await login(0x1c);
    await sendMessage(a, b.address);
    expect((await post(`/v1/block/${a.address}`, {}, b.accessToken)).status).toBe(
      200,
    );
    expect(await count("requests")).toBe(0);
    expect(await count("messages")).toBe(0);

    expect((await del(`/v1/block/${a.address}`, b.accessToken)).status).toBe(200);
    expect(await count("requests")).toBe(0);
    const newFromA = buildEnvelope({ from: a, to: b.address });
    expect((await sendEnvelope(a, newFromA.envelope)).status).toBe(202);
    expect(await count("requests WHERE state = 'requested'")).toBe(1);

    const c = await login(0x1d);
    const d = await login(0x1e);
    expect((await post(`/v1/block/${c.address}`, {}, d.accessToken)).status).toBe(
      200,
    );
    expect((await del(`/v1/block/${c.address}`, d.accessToken)).status).toBe(200);
    const newFromD = buildEnvelope({ from: d, to: c.address });
    expect((await sendEnvelope(d, newFromD.envelope)).status).toBe(202);
    expect(await count("requests WHERE state = 'requested'")).toBe(2);
  });

  it("S9: block/unblock/reblock idempotency, no cooldown, never-blocked returns {}", async () => {
    const { a, b } = await makeAcceptedPair(0x1f, 0x20);
    const never = await login(0x21);

    const firstBlock = await post(`/v1/block/${a.address}`, {}, b.accessToken);
    expect(firstBlock.status).toBe(200);
    const first = await json<{ blockedAt: number }>(firstBlock);

    const repeatBlock = await post(`/v1/block/${a.address}`, {}, b.accessToken);
    expect(repeatBlock.status).toBe(200);
    expect(await json<{ blockedAt: number }>(repeatBlock)).toEqual(first);
    expect(await count("blocks")).toBe(1);

    const firstUnblock = await del(`/v1/block/${a.address}`, b.accessToken);
    expect(firstUnblock.status).toBe(200);
    const unblockedAt = (await json<{ unblockedAt: number }>(firstUnblock))
      .unblockedAt;
    const repeatUnblock = await del(`/v1/block/${a.address}`, b.accessToken);
    expect(await json<{ unblockedAt: number }>(repeatUnblock)).toEqual({
      unblockedAt,
    });

    await sleep(5);
    const reblock = await post(`/v1/block/${a.address}`, {}, b.accessToken);
    expect(reblock.status).toBe(200);
    const second = await json<{ blockedAt: number }>(reblock);
    expect(second.blockedAt).toBeGreaterThan(first.blockedAt);
    const row = await env.DB.prepare(
      "SELECT blocked_at, unblocked_at, cooldown_until FROM blocks WHERE blocker = ? AND blocked = ?",
    )
      .bind(b.address, a.address)
      .first<{
        blocked_at: number;
        unblocked_at: number | null;
        cooldown_until: number | null;
      }>();
    expect(row).toEqual({
      blocked_at: second.blockedAt,
      unblocked_at: null,
      cooldown_until: null,
    });
    expect(
      await env.DB.prepare(
        "SELECT state FROM requests WHERE from_address = ? AND to_address = ?",
      )
        .bind(a.address, b.address)
        .first<{ state: string }>(),
    ).toEqual({ state: "accepted" });

    const notBlocked = await del(`/v1/block/${never.address}`, b.accessToken);
    expect(notBlocked.status).toBe(200);
    expect(await json<Record<string, unknown>>(notBlocked)).toEqual({});
  });

  it("S10: mutual blocks stay blocked until both sides unblock", async () => {
    const { a, b } = await makeAcceptedPair(0x22, 0x23);
    expect((await post(`/v1/block/${b.address}`, {}, a.accessToken)).status).toBe(
      200,
    );
    expect((await post(`/v1/block/${a.address}`, {}, b.accessToken)).status).toBe(
      200,
    );
    expect((await del(`/v1/block/${b.address}`, a.accessToken)).status).toBe(200);

    const fromA = await sendEnvelope(
      a,
      buildEnvelope({ from: a, to: b.address }).envelope,
    );
    expect(fromA.status).toBe(403);
    expect(await errorCode(fromA)).toBe("blocked");
    const fromB = await sendEnvelope(
      b,
      buildEnvelope({ from: b, to: a.address }).envelope,
    );
    expect(fromB.status).toBe(403);
    expect(await errorCode(fromB)).toBe("blocked");

    expect((await del(`/v1/block/${a.address}`, b.accessToken)).status).toBe(200);
    expect(
      (await sendEnvelope(a, buildEnvelope({ from: a, to: b.address }).envelope))
        .status,
    ).toBe(202);
    expect(
      (await sendEnvelope(b, buildEnvelope({ from: b, to: a.address }).envelope))
        .status,
    ).toBe(202);
  });
});

describe("S6/S22 pending receipts and neutral undelivered", () => {
  it("S6/S22: block cleans pending, writes neutral undelivered once, pushes only to sender, repeated block no-op", async () => {
    const a = await login(0x24);
    const b = await login(0x25);
    const aClient = await connectWs("203.0.113.24");
    const bClient = await connectWs("203.0.113.25");
    try {
      await authenticate(aClient, a.accessToken);
      await authenticate(bClient, b.accessToken);
      const pending = await sendMessage(a, b.address);
      await waitForMessage(bClient, "request");

      const blockedResponse = await post(`/v1/block/${a.address}`, {}, b.accessToken);
      expect(blockedResponse.status).toBe(200);
      const blocked = await json<{ blockedAt: number }>(blockedResponse);
      const relation = await waitForMessage(bClient, "relation");
      expect(relation.data).toEqual({ change: "blocked", blockedCount: 1 });
      const receipt = await waitForMessage(aClient, "receipt");
      expect(receipt.data).toEqual({
        messageId: pending.id,
        status: "undelivered",
      });
      await sleep(120);
      expect(await receiptsFor(aClient, pending.id)).toHaveLength(1);
      expect(bClient.messages.some((frame) => frame.type === "receipt")).toBe(
        false,
      );

      expect(await count("requests")).toBe(0);
      expect(await count("messages")).toBe(0);
      const row = await env.DB.prepare(
        "SELECT status, updated_at FROM message_receipts WHERE sender = ? AND id = ?",
      )
        .bind(a.address, pending.id)
        .first<{ status: string; updated_at: number }>();
      expect(row?.status).toBe("undelivered");

      const repeat = await post(`/v1/block/${a.address}`, {}, b.accessToken);
      expect(await json<{ blockedAt: number }>(repeat)).toEqual(blocked);
      const afterRepeat = await env.DB.prepare(
        "SELECT status, updated_at FROM message_receipts WHERE sender = ? AND id = ?",
      )
        .bind(a.address, pending.id)
        .first<{ status: string; updated_at: number }>();
      expect(afterRepeat).toEqual(row);
      await sleep(120);
      expect(await receiptsFor(aClient, pending.id)).toHaveLength(1);
      expect(
        bClient.messages.filter((frame) => frame.type === "relation"),
      ).toHaveLength(1);
    } finally {
      aClient.close();
      bClient.close();
    }
  });

  it("S22: block does not overwrite a delivered terminal or push a receipt", async () => {
    const a = await login(0x26);
    const b = await login(0x27);
    const aClient = await connectWs("203.0.113.26");
    try {
      await authenticate(aClient, a.accessToken);
      const pending = await sendMessage(a, b.address);
      const now = Date.now();
      await env.DB.prepare(
        `INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
         VALUES (?, ?, 'delivered', ?, ?)`,
      )
        .bind(a.address, pending.id, now, now + 7 * DAY_MS)
        .run();
      expect((await post(`/v1/block/${a.address}`, {}, b.accessToken)).status).toBe(
        200,
      );
      await sleep(120);
      expect(await receiptsFor(aClient, pending.id)).toHaveLength(0);
      const row = await env.DB.prepare(
        "SELECT status FROM message_receipts WHERE sender = ? AND id = ?",
      )
        .bind(a.address, pending.id)
        .first<{ status: string }>();
      expect(row).toEqual({ status: "delivered" });
      expect(await count("messages")).toBe(0);
      expect(await count("requests")).toBe(0);
    } finally {
      aClient.close();
    }
  });

  it("S22: bidirectional pending block pushes one neutral undelivered per inserted row", async () => {
    const a = await login(0x28);
    const b = await login(0x29);
    const now = Date.now();
    const aClient = await connectWs("203.0.113.28");
    const bClient = await connectWs("203.0.113.29");
    try {
      await authenticate(aClient, a.accessToken);
      await authenticate(bClient, b.accessToken);
      const idAB = b64url(crypto.getRandomValues(new Uint8Array(16)));
      const idBA = b64url(crypto.getRandomValues(new Uint8Array(16)));
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO messages
             (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope)
           VALUES (?, ?, ?, 1, ?, ?, 1, 1, x'00'), (?, ?, ?, 1, ?, ?, 1, 1, x'00')`,
        ).bind(
          a.address,
          idAB,
          b.address,
          now,
          now + 60_000,
          b.address,
          idBA,
          a.address,
          now,
          now + 60_000,
        ),
        env.DB.prepare(
          `INSERT INTO requests
             (from_address, to_address, message_id, state, created_at, expires_at)
           VALUES (?, ?, ?, 'requested', ?, ?), (?, ?, ?, 'requested', ?, ?)`,
        ).bind(
          a.address,
          b.address,
          idAB,
          now,
          now + 60_000,
          b.address,
          a.address,
          idBA,
          now,
          now + 60_000,
        ),
      ]);

      expect((await post(`/v1/block/${b.address}`, {}, a.accessToken)).status).toBe(
        200,
      );
      const relation = await waitForMessage(aClient, "relation");
      expect(relation.data).toEqual({ change: "blocked", blockedCount: 1 });
      const forA = await waitForMessage(aClient, "receipt");
      const forB = await waitForMessage(bClient, "receipt");
      expect(forA.data).toEqual({ messageId: idAB, status: "undelivered" });
      expect(forB.data).toEqual({ messageId: idBA, status: "undelivered" });
      await sleep(120);
      expect(await receiptsFor(aClient, idAB)).toHaveLength(1);
      expect(await receiptsFor(bClient, idBA)).toHaveLength(1);
      expect(await receiptsFor(aClient, idBA)).toHaveLength(0);
      expect(await receiptsFor(bClient, idAB)).toHaveLength(0);
      expect(await count("messages")).toBe(0);
      expect(await count("requests")).toBe(0);
      expect(await count("message_receipts")).toBe(2);
      expect(await count("blocks")).toBe(1);
    } finally {
      aClient.close();
      bClient.close();
    }
  });

  it("S22: reject path pushes neutral undelivered for both directions exactly once", async () => {
    const a = await login(0x2a);
    const b = await login(0x2b);
    const now = Date.now();
    const aClient = await connectWs("203.0.113.30");
    const bClient = await connectWs("203.0.113.31");
    try {
      await authenticate(aClient, a.accessToken);
      await authenticate(bClient, b.accessToken);
      const idAB = b64url(crypto.getRandomValues(new Uint8Array(16)));
      const idBA = b64url(crypto.getRandomValues(new Uint8Array(16)));
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO messages
             (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope)
           VALUES (?, ?, ?, 1, ?, ?, 1, 1, x'00'), (?, ?, ?, 1, ?, ?, 1, 1, x'00')`,
        ).bind(
          a.address,
          idAB,
          b.address,
          now,
          now + 60_000,
          b.address,
          idBA,
          a.address,
          now,
          now + 60_000,
        ),
        env.DB.prepare(
          `INSERT INTO requests
             (from_address, to_address, message_id, state, created_at, expires_at)
           VALUES (?, ?, ?, 'requested', ?, ?), (?, ?, ?, 'requested', ?, ?)`,
        ).bind(
          a.address,
          b.address,
          idAB,
          now,
          now + 60_000,
          b.address,
          a.address,
          idBA,
          now,
          now + 60_000,
        ),
      ]);

      // b rejects inbound a→b；批内同时清理反向 pending b→a。
      const rejected = await post(
        `/v1/requests/${a.address}/reject`,
        {},
        b.accessToken,
      );
      expect(rejected.status).toBe(200);
      const requestEvent = await waitForMessage(bClient, "request");
      expect(requestEvent.data).toMatchObject({ change: "rejected" });
      const relation = await waitForMessage(bClient, "relation");
      expect(relation.data).toEqual({ change: "blocked", blockedCount: 1 });
      const receiptA = await waitForMessage(aClient, "receipt");
      const receiptB = await waitForMessage(bClient, "receipt");
      expect(receiptA.data).toEqual({ messageId: idAB, status: "undelivered" });
      expect(receiptB.data).toEqual({ messageId: idBA, status: "undelivered" });
      await sleep(120);
      expect(await receiptsFor(aClient, idAB)).toHaveLength(1);
      expect(await receiptsFor(bClient, idBA)).toHaveLength(1);
      expect(await receiptsFor(aClient, idBA)).toHaveLength(0);
      expect(await receiptsFor(bClient, idAB)).toHaveLength(0);
      expect(await count("messages")).toBe(0);
      expect(await count("requests")).toBe(0);
      expect(await count("message_receipts")).toBe(2);
      expect(await count("blocks")).toBe(1);
    } finally {
      aClient.close();
      bClient.close();
    }
  });

  it("S22: natural expiry still writes expired (not undelivered)", async () => {
    const a = await login(0x2c);
    const b = await login(0x2d);
    const pending = await sendMessage(a, b.address);
    await env.DB.prepare(
      "UPDATE requests SET expires_at = ? WHERE from_address = ? AND to_address = ?",
    )
      .bind(Date.now() - 1, a.address, b.address)
      .run();
    await evaluateSendGate(env, b.address, a.address, Date.now());
    expect(
      await env.DB.prepare(
        "SELECT status FROM message_receipts WHERE sender = ? AND id = ?",
      )
        .bind(a.address, pending.id)
        .first<{ status: string }>(),
    ).toEqual({ status: "expired" });
    expect(await count("requests")).toBe(0);
    expect(await count("messages")).toBe(0);
    expect(await count("blocks")).toBe(0);
  });
});

describe("S7 reject ordering and paths", () => {
  it("returns 409 for accepted + active block regardless of which side is active", async () => {
    const { a, b } = await makeAcceptedPair(0x2e, 0x2f);
    expect((await post(`/v1/block/${a.address}`, {}, b.accessToken)).status).toBe(
      200,
    );
    const byBlocker = await post(
      `/v1/requests/${a.address}/reject`,
      {},
      b.accessToken,
    );
    expect(byBlocker.status).toBe(409);
    expect(await errorCode(byBlocker)).toBe("conflict");
    const byBlockedParty = await post(
      `/v1/requests/${b.address}/reject`,
      {},
      a.accessToken,
    );
    expect(byBlockedParty.status).toBe(409);
    expect(await errorCode(byBlockedParty)).toBe("conflict");
    // accepted 保留且没有 pending 清理/重复 block。
    expect(await count("requests WHERE state = 'accepted'")).toBe(1);
    expect(await count("blocks")).toBe(1);
  });

  it("handles no accepted: inbound pending → 200 blockedAt, repeated active → original blockedAt, none → 404", async () => {
    const a = await login(0x30);
    const b = await login(0x31);
    const c = await login(0x32);
    const pending = await sendMessage(a, b.address);
    const now = Date.now();
    // 历史 rejected 行与 pending 并存：reject 仍按「仅保留 accepted」清理本对非 accepted 行。
    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, rejected_at)
       VALUES (?, ?, 'legacy-rejected', 'rejected', ?, ?, ?)`,
    )
      .bind(b.address, a.address, now, now + 60_000, now - 1_000)
      .run();

    const first = await post(`/v1/requests/${a.address}/reject`, {}, b.accessToken);
    expect(first.status).toBe(200);
    const blockedAt = (await json<{ blockedAt: number }>(first)).blockedAt;
    expect(blockedAt).toBeTypeOf("number");
    expect(await count("messages")).toBe(0);
    expect(await count("requests")).toBe(0);
    expect(await count("blocks")).toBe(1);
    expect(
      await env.DB.prepare(
        "SELECT status FROM message_receipts WHERE sender = ? AND id = ?",
      )
        .bind(a.address, pending.id)
        .first<{ status: string }>(),
    ).toEqual({ status: "undelivered" });

    const repeat = await post(`/v1/requests/${a.address}/reject`, {}, b.accessToken);
    expect(repeat.status).toBe(200);
    expect(await json<{ blockedAt: number }>(repeat)).toEqual({ blockedAt });

    const none = await post(`/v1/requests/${c.address}/reject`, {}, b.accessToken);
    expect(none.status).toBe(404);
    expect(await errorCode(none)).toBe("not_found");
  });
});

describe("S11/S17 block target validation and unknown error surface", () => {
  it("validates block targets, allows unknown addresses, and never masks non-block errors as blocked", async () => {
    const b = await login(0x33);
    const unregistered = deriveAddress(
      secp256k1.getPublicKey(new Uint8Array(32).fill(0x7a), true),
    );
    const unregisteredOther = deriveAddress(
      secp256k1.getPublicKey(new Uint8Array(32).fill(0x7b), true),
    );
    const knownPeer = await login(0x34);

    const self = await post(`/v1/block/${b.address}`, {}, b.accessToken);
    expect(self.status).toBe(400);
    expect(await errorCode(self)).toBe("invalid_request");
    const invalid = await post("/v1/block/not-an-address", {}, b.accessToken);
    expect(invalid.status).toBe(400);
    expect(await errorCode(invalid)).toBe("invalid_request");

    const unknownBlock = await post(
      `/v1/block/${unregistered}`,
      {},
      b.accessToken,
    );
    expect(unknownBlock.status).toBe(200);
    expect(
      (await json<{ blockedAt: number }>(unknownBlock)).blockedAt,
    ).toBeTypeOf("number");
    // 未注册（且已 block）地址的新 id：存在性先于 block → forbidden，不是 blocked。
    const toUnknown = buildEnvelope({ from: b, to: unregistered });
    const unknownSend = await sendEnvelope(b, toUnknown.envelope);
    expect(unknownSend.status).toBe(403);
    expect(await errorCode(unknownSend)).toBe("forbidden");

    const toUnregistered = buildEnvelope({ from: b, to: unregisteredOther });
    const unregisteredSend = await sendEnvelope(b, toUnregistered.envelope);
    expect(unregisteredSend.status).toBe(403);
    expect(await errorCode(unregisteredSend)).toBe("forbidden");

    const malformed = await post(
      "/v1/messages",
      { envelope: "not-base64!" },
      b.accessToken,
    );
    expect(malformed.status).toBe(400);
    expect(await errorCode(malformed)).toBe("invalid_request");

    const missingAccept = await post(
      `/v1/requests/${knownPeer.address}/accept`,
      {},
      b.accessToken,
    );
    expect(missingAccept.status).toBe(404);
    expect(await errorCode(missingAccept)).toBe("not_found");
  });
});

describe("S12/S13 error precedence", () => {
  it("S12: non-member media new id under active block returns membership_required", async () => {
    const a = await login(0x36);
    const b = await login(0x37);
    const first = await sendMessage(a, b.address);
    expect(
      (await post(`/v1/requests/${a.address}/accept`, {}, b.accessToken)).status,
    ).toBe(200);
    expect((await post(`/v1/block/${a.address}`, {}, b.accessToken)).status).toBe(
      200,
    );
    const mediaSend = buildEnvelope({ from: a, to: b.address, kind: 2 });
    const response = await sendEnvelope(a, mediaSend.envelope, {
      mediaIds: ["B".repeat(43)],
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("membership_required");
    expect(await count("messages WHERE id = ?", first.id)).toBe(1);
    expect(await count("messages")).toBe(1);
  });

  it("S13: sender rate limit precedes block for new ids; old id dedup hits blocked before rate limit", async () => {
    const { a, b, first } = await makeAcceptedPair(0x38, 0x39);
    expect((await post(`/v1/block/${a.address}`, {}, b.accessToken)).status).toBe(
      200,
    );
    const now = Date.now();
    const windowStart =
      Math.floor(now / RATE_LIMIT_MINUTE_WINDOW_MS) * RATE_LIMIT_MINUTE_WINDOW_MS;
    await env.DB.prepare(
      `INSERT INTO rate_counters (dimension, key, window_start, count)
       VALUES ('msg_send_sender', ?, ?, ?)
       ON CONFLICT(dimension, key, window_start) DO UPDATE SET count = excluded.count`,
    )
      .bind(a.address, windowStart, MESSAGE_SENDER_RATE_LIMIT)
      .run();

    const fresh = buildEnvelope({ from: a, to: b.address });
    const limited = await sendEnvelope(a, fresh.envelope);
    expect(limited.status).toBe(429);
    expect(await errorCode(limited)).toBe("rate_limited");

    const oldReplay = await sendEnvelope(a, first.envelope);
    expect(oldReplay.status).toBe(403);
    expect(await errorCode(oldReplay)).toBe("blocked");
  });
});

describe("S14 concurrent block vs send race", () => {
  it("inserts zero rows, returns blocked, keeps seq, and reflects independent rate-limit side effects", async () => {
    const sender = await login(0x3a);
    const recipient = await login(0x3b);
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO seq_counters (address, next_seq) VALUES (?, 7)",
    )
      .bind(recipient.address)
      .run();
    const envelope = buildEnvelope({ from: sender, to: recipient.address });
    const hooked = withBlockBeforeMessageBatch(
      env,
      recipient.address,
      sender.address,
    );

    await expect(
      handleSendMessage(
        jsonRequest("/v1/messages", { envelope: envelope.envelope }),
        hooked,
        authOf(sender),
      ),
    ).rejects.toMatchObject({ status: 403, code: "blocked" });

    expect(await count("messages")).toBe(0);
    expect(await count("requests")).toBe(0);
    expect(await count("message_receipts")).toBe(0);
    const counter = await env.DB.prepare(
      "SELECT next_seq FROM seq_counters WHERE address = ?",
    )
      .bind(recipient.address)
      .first<{ next_seq: number }>();
    expect(counter?.next_seq).toBe(7);
    // 独立限流 batch 在竞态前已执行：发件人、竞态下第 8 步收件人桶与请求日/周配额均按实际扣减。
    expect(await rateCount("msg_send_sender", sender.address)).toBe(1);
    expect(await rateCount("msg_send_sender_day", sender.address)).toBe(1);
    expect(await rateCount("msg_send_recipient", recipient.address)).toBe(1);
    expect(await rateCount("msg_request_sender_day", sender.address)).toBe(1);
    expect(await rateCount("msg_request_sender_week", sender.address)).toBe(1);
  });
});

describe("S15 concurrent block vs accept and reject order", () => {
  it("accept loses when block commits before its batch → 404 and no accepted row", async () => {
    const peer = await login(0x3c);
    const actor = await login(0x3d);
    await sendMessage(peer, actor.address);
    const hooked = withBeforeBatch(env, async () => {
      await handleBlock(actor.address, env, authOf(peer));
    });

    await expect(
      handleAcceptRequest(peer.address, hooked, authOf(actor)),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    expect(await count("requests WHERE state = 'accepted'")).toBe(0);
    expect(await count("requests")).toBe(0);
    expect(await count("messages")).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT unblocked_at FROM blocks WHERE blocker = ? AND blocked = ?",
      )
        .bind(peer.address, actor.address)
        .first<{ unblocked_at: number | null }>(),
    ).toEqual({ unblocked_at: null });
  });

  it("accept commits before block's batch → accepted kept, block active, reject still 409", async () => {
    const peer = await login(0x3e);
    const actor = await login(0x3f);
    const sent = await sendMessage(peer, actor.address);
    const hooked = withBeforeBatch(env, async () => {
      const accepted = await handleAcceptRequest(
        peer.address,
        env,
        authOf(actor),
      );
      expect(accepted.status).toBe(200);
    });

    const blockResponse = await handleBlock(
      peer.address,
      hooked,
      authOf(actor),
    );
    expect(blockResponse.status).toBe(200);
    const blockedAt = (await json<{ blockedAt: number }>(blockResponse))
      .blockedAt;
    expect(blockedAt).toBeTypeOf("number");

    expect(
      await env.DB.prepare(
        "SELECT state, accepted_at FROM requests WHERE from_address = ? AND to_address = ?",
      )
        .bind(peer.address, actor.address)
        .first<{ state: string; accepted_at: number | null }>(),
    ).toMatchObject({ state: "accepted" });
    expect(await count("messages WHERE sender = ? AND id = ?", peer.address, sent.id)).toBe(1);
    expect(await count("blocks WHERE unblocked_at IS NULL")).toBe(1);
    expect(
      await env.DB.prepare(
        "SELECT status FROM message_receipts WHERE sender = ? AND id = ?",
      )
        .bind(peer.address, sent.id)
        .first<{ status: string }>(),
    ).toEqual({ status: "delivered" });

    const rejectByActor = await post(
      `/v1/requests/${peer.address}/reject`,
      {},
      actor.accessToken,
    );
    expect(rejectByActor.status).toBe(409);
    expect(await errorCode(rejectByActor)).toBe("conflict");
    const rejectByPeer = await post(
      `/v1/requests/${actor.address}/reject`,
      {},
      peer.accessToken,
    );
    expect(rejectByPeer.status).toBe(409);
    expect(await errorCode(rejectByPeer)).toBe("conflict");
  });
});

describe("S16 media upload active block and write guard", () => {
  it("blocks new uploads before reading body and blocks idempotent replay", async () => {
    const uploader = await member(0x40);
    const recipient = await login(0x41);
    const body = crypto.getRandomValues(new Uint8Array(64));
    const sha = await sha256Hex(body);
    const headers = uploadHeaders("upload-blocked", sha, recipient.address);
    const firstUpload = await uploadRaw(uploader.accessToken, body, headers);
    expect(firstUpload.status).toBe(200);
    const uploaded = await json<{ mediaId: string }>(firstUpload);

    expect(
      (await post(`/v1/block/${uploader.address}`, {}, recipient.accessToken))
        .status,
    ).toBe(200);

    const directRequest = new Request(`${BASE}/v1/media`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        ...headers,
        // 故意缺失/错误 sha 与长度：若读体校验先于 block，会得到 400 而不是 blocked。
        "x-keel-ciphertext-sha256": "0".repeat(64),
      },
      body,
    });
    await expect(
      handleMediaUpload(directRequest, env, authOf(uploader)),
    ).rejects.toMatchObject({ status: 403, code: "blocked" });

    const replay = await uploadRaw(uploader.accessToken, body, headers);
    expect(replay.status).toBe(403);
    expect(await errorCode(replay)).toBe("blocked");
    expect(await count("media_objects")).toBe(1);
    expect((await env.MEDIA.list()).objects.map((o) => o.key)).toEqual([
      `m/${uploaded.mediaId}`,
    ]);
  });

  it("deletes the R2 object and leaves no row when block commits before the INSERT guard", async () => {
    const uploader = await member(0x42);
    const recipient = await login(0x43);
    const body = crypto.getRandomValues(new Uint8Array(64));
    const sha = await sha256Hex(body);
    const hooked = withBlockBeforeStatementRun(
      env,
      (sql) => sql.includes("INSERT INTO media_objects"),
      recipient.address,
      uploader.address,
    );
    await expect(
      handleMediaUpload(
        new Request(`${BASE}/v1/media`, {
          method: "POST",
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(body.byteLength),
            ...uploadHeaders("upload-insert-race", sha, recipient.address),
          },
          body,
        }),
        hooked,
        authOf(uploader),
      ),
    ).rejects.toMatchObject({ status: 403, code: "blocked" });
    expect(await count("media_objects")).toBe(0);
    expect((await env.MEDIA.list()).objects).toHaveLength(0);
  });

  it("deletes the new R2 object and keeps the old row when block commits before the UPDATE guard", async () => {
    const uploader = await member(0x44);
    const recipient = await login(0x45);
    const now = Date.now();
    const oldMediaId = b64url(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.prepare(
      `INSERT INTO media_objects
         (media_id, owner, upload_id, ciphertext_size, ciphertext_sha256,
          created_at, expires_at, message_id, recipient, state)
       VALUES (?, ?, 'upload-update-race', 1, ?, ?, ?, NULL, ?, 'expired')`,
    )
      .bind(
        oldMediaId,
        uploader.address,
        "0".repeat(64),
        now,
        now + DAY_MS,
        recipient.address,
      )
      .run();
    const body = crypto.getRandomValues(new Uint8Array(64));
    const sha = await sha256Hex(body);
    const hooked = withBlockBeforeStatementRun(
      env,
      (sql) => sql.includes("UPDATE media_objects"),
      recipient.address,
      uploader.address,
    );
    await expect(
      handleMediaUpload(
        new Request(`${BASE}/v1/media`, {
          method: "POST",
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(body.byteLength),
            ...uploadHeaders("upload-update-race", sha, recipient.address),
          },
          body,
        }),
        hooked,
        authOf(uploader),
      ),
    ).rejects.toMatchObject({ status: 403, code: "blocked" });
    expect(await count("media_objects")).toBe(1);
    expect(
      await env.DB.prepare(
        "SELECT media_id, state, message_id FROM media_objects WHERE owner = ? AND upload_id = ?",
      )
        .bind(uploader.address, "upload-update-race")
        .first<{ media_id: string; state: string; message_id: string | null }>(),
    ).toEqual({ media_id: oldMediaId, state: "expired", message_id: null });
    expect((await env.MEDIA.list()).objects).toHaveLength(0);
  });

  it("uploaded media followed by block leaves no message and no claimed media row", async () => {
    const uploader = await member(0x46);
    const recipient = await login(0x47);
    const first = await sendMessage(uploader, recipient.address);
    expect(
      (await post(`/v1/requests/${uploader.address}/accept`, {}, recipient.accessToken))
        .status,
    ).toBe(200);
    const media = await seedMedia(uploader.address, recipient.address);
    expect(
      (await post(`/v1/block/${uploader.address}`, {}, recipient.accessToken))
        .status,
    ).toBe(200);
    const mediaSend = buildEnvelope({
      from: uploader,
      to: recipient.address,
      kind: 2,
    });
    const response = await sendEnvelope(uploader, mediaSend.envelope, {
      mediaIds: [media.mediaId],
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("blocked");
    expect(await count("messages WHERE id = ?", first.id)).toBe(1);
    expect(await count("messages WHERE kind = 2")).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT state, message_id FROM media_objects WHERE media_id = ?",
      )
        .bind(media.mediaId)
        .first<{ state: string; message_id: string | null }>(),
    ).toEqual({ state: "active", message_id: null });
  });
});

describe("S19 response and log redaction", () => {
  it("returns only code/message/requestId for blocked and logs no address/content/token", async () => {
    const a = await login(0x48);
    const b = await login(0x49);
    const envelope = buildEnvelope({ from: a, to: b.address });
    const logs: string[] = [];
    const spies = [
      vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      }),
      vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      }),
      vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      }),
      vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      }),
    ];
    try {
      const block = await post(`/v1/block/${b.address}`, {}, a.accessToken);
      expect(block.status).toBe(200);
      expect(Object.keys(await json<Record<string, unknown>>(block))).toEqual([
        "blockedAt",
      ]);
      const blocked = await sendEnvelope(a, envelope.envelope);
      expect(blocked.status).toBe(403);
      const body = await json<{
        error: { code: string; message?: string; requestId?: string };
      }>(blocked);
      expect(body.error.code).toBe("blocked");
      expect(Object.keys(body.error).sort()).toEqual([
        "code",
        "message",
        "requestId",
      ]);
      const raw = JSON.stringify(body);
      expect(raw).not.toContain(a.address);
      expect(raw).not.toContain(b.address);
      expect(raw).not.toContain("blocker");
      expect(raw).not.toContain("direction");
      expect(raw).not.toContain("blockedAt");
      const unblock = await del(`/v1/block/${b.address}`, a.accessToken);
      expect(unblock.status).toBe(200);
      expect(Object.keys(await json<Record<string, unknown>>(unblock))).toEqual([
        "unblockedAt",
      ]);
      const joined = logs.join("\n");
      expect(joined).not.toContain(a.address);
      expect(joined).not.toContain(b.address);
      expect(joined).not.toContain(a.accessToken);
      expect(joined).not.toContain(b.accessToken);
      expect(joined).not.toContain(envelope.envelope);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("S20 WS blockedCount matches active block count", () => {
  it("pushes exact relation frames only to operator devices and tracks active count", async () => {
    const a = await login(0x4a);
    const b = await login(0x4b);
    const c = await login(0x4c);
    const bClient = await connectWs("203.0.113.40");
    const bSecond = await connectWs("203.0.113.41");
    const aClient = await connectWs("203.0.113.42");
    try {
      await authenticate(bClient, b.accessToken);
      await authenticate(bSecond, b.accessToken);
      await authenticate(aClient, a.accessToken);

      expect((await post(`/v1/block/${a.address}`, {}, b.accessToken)).status).toBe(
        200,
      );
      await waitForFrame(
        bClient,
        (frame) =>
          frame.type === "relation" && frame.data.change === "blocked",
      );
      await waitForFrame(
        bSecond,
        (frame) =>
          frame.type === "relation" && frame.data.change === "blocked",
      );
      const blockedFrame = await waitForFrame(
        bClient,
        (frame) =>
          frame.type === "relation" && frame.data.change === "blocked",
      );
      expect(blockedFrame.data).toEqual({ change: "blocked", blockedCount: 1 });

      expect((await post(`/v1/block/${c.address}`, {}, b.accessToken)).status).toBe(
        200,
      );
      const secondBlocked = await waitForFrame(
        bClient,
        (frame) =>
          frame.type === "relation" &&
          frame.data.change === "blocked" &&
          frame.data.blockedCount === 2,
      );
      expect(secondBlocked.data).toEqual({
        change: "blocked",
        blockedCount: 2,
      });
      expect(
        await count("blocks WHERE blocker = ? AND unblocked_at IS NULL", b.address),
      ).toBe(2);

      expect((await del(`/v1/block/${a.address}`, b.accessToken)).status).toBe(200);
      const unblocked = await waitForFrame(
        bClient,
        (frame) =>
          frame.type === "relation" && frame.data.change === "unblocked",
      );
      expect(unblocked.data).toEqual({
        change: "unblocked",
        blockedCount: 1,
      });
      expect(
        await count("blocks WHERE blocker = ? AND unblocked_at IS NULL", b.address),
      ).toBe(1);

      // 被拉黑方无 relation 事件；重复 active block 不重复推送。
      await sleep(120);
      expect(aClient.messages.some((frame) => frame.type === "relation")).toBe(
        false,
      );
      const beforeRepeatBlocked = bClient.messages.filter(
        (frame) => frame.type === "relation" && frame.data.change === "blocked",
      ).length;
      expect((await post(`/v1/block/${c.address}`, {}, b.accessToken)).status).toBe(
        200,
      );
      await sleep(120);
      expect(
        bClient.messages.filter(
          (frame) =>
            frame.type === "relation" && frame.data.change === "blocked",
        ).length,
      ).toBe(beforeRepeatBlocked);
    } finally {
      bClient.close();
      bSecond.close();
      aClient.close();
    }
  });
  it("serializes concurrent first blocks to one blockedAt and one relation push", async () => {
    const operator = await login(0x62);
    const peer = await login(0x63);
    const client = await connectWs("203.0.113.43");
    try {
      await authenticate(client, operator.accessToken);
      const [first, second] = await Promise.all([
        post(`/v1/block/${peer.address}`, {}, operator.accessToken),
        post(`/v1/block/${peer.address}`, {}, operator.accessToken),
      ]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      const firstBody = await json<{ blockedAt: number }>(first);
      const secondBody = await json<{ blockedAt: number }>(second);
      expect(secondBody).toEqual(firstBody);
      await waitForFrame(
        client,
        (frame) =>
          frame.type === "relation" && frame.data.change === "blocked",
      );
      await sleep(120);
      const relationFrames = client.messages.filter(
        (frame) =>
          frame.type === "relation" &&
          frame.data.change === "blocked",
      );
      expect(relationFrames).toHaveLength(1);
      expect(relationFrames[0]!.data).toEqual({
        change: "blocked",
        blockedCount: 1,
      });
      expect(await count("blocks")).toBe(1);
      expect(
        await env.DB.prepare(
          "SELECT blocked_at, unblocked_at, cooldown_until FROM blocks WHERE blocker = ? AND blocked = ?",
        )
          .bind(operator.address, peer.address)
          .first<{
            blocked_at: number;
            unblocked_at: number | null;
            cooldown_until: number | null;
          }>(),
      ).toEqual({
        blocked_at: firstBody.blockedAt,
        unblocked_at: null,
        cooldown_until: null,
      });
    } finally {
      client.close();
    }
  });
});

describe("S21 early dedup and non-block replay regression", () => {
  it("replays a text id after exhausting all limits/quotas without new counters; recipient mismatch still 409", async () => {
    const { a, b } = await makeAcceptedPair(0x4d, 0x4e);
    const c = await login(0x4f);
    const idBytes = crypto.getRandomValues(new Uint8Array(16));
    const envelope = buildEnvelope({ from: a, to: b.address, id: idBytes });
    const firstBody = await json<{ id: string; serverSeq: number; receivedAt: number }>(
      await sendEnvelope(a, envelope.envelope),
    );

    const now = Date.now();
    const windowStarts: Array<[string, string, number, number]> = [
      [
        "msg_send_sender",
        a.address,
        Math.floor(now / RATE_LIMIT_MINUTE_WINDOW_MS) *
          RATE_LIMIT_MINUTE_WINDOW_MS,
        MESSAGE_SENDER_RATE_LIMIT,
      ],
      [
        "msg_send_sender_day",
        a.address,
        Math.floor(now / RATE_LIMIT_DAY_WINDOW_MS) * RATE_LIMIT_DAY_WINDOW_MS,
        2000,
      ],
      [
        "msg_send_recipient",
        b.address,
        Math.floor(now / RATE_LIMIT_MINUTE_WINDOW_MS) *
          RATE_LIMIT_MINUTE_WINDOW_MS,
        300,
      ],
      [
        "msg_request_sender_day",
        a.address,
        Math.floor(now / RATE_LIMIT_DAY_WINDOW_MS) * RATE_LIMIT_DAY_WINDOW_MS,
        5,
      ],
      [
        "msg_request_sender_week",
        a.address,
        Math.floor(now / RATE_LIMIT_WEEK_WINDOW_MS) * RATE_LIMIT_WEEK_WINDOW_MS,
        20,
      ],
    ];
    for (const [dimension, key, windowStart, countValue] of windowStarts) {
      await env.DB.prepare(
        `INSERT INTO rate_counters (dimension, key, window_start, count)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(dimension, key, window_start) DO UPDATE SET count = excluded.count`,
      )
        .bind(dimension, key, windowStart, countValue)
        .run();
    }
    const rateSnapshot = async () =>
      (
        await env.DB.prepare(
          "SELECT dimension, key, window_start, count FROM rate_counters ORDER BY dimension, key, window_start",
        ).all()
      ).results;
    const beforeReplay = await rateSnapshot();

    const replay = await sendEnvelope(a, envelope.envelope);
    expect(replay.status).toBe(202);
    expect(await json<{ id: string; serverSeq: number; receivedAt: number }>(replay)).toEqual(
      firstBody,
    );
    expect(await rateSnapshot()).toEqual(beforeReplay);

    // 同一 id 换不同 recipient（且该 recipient 与发送方 active block）仍先返回 409。
    expect((await post(`/v1/block/${a.address}`, {}, c.accessToken)).status).toBe(
      200,
    );
    const wrongRecipient = buildEnvelope({
      from: a,
      to: c.address,
      id: idBytes,
    });
    const wrongRecipientResponse = await sendEnvelope(
      a,
      wrongRecipient.envelope,
    );
    expect(wrongRecipientResponse.status).toBe(409);
    expect(await errorCode(wrongRecipientResponse)).toBe("conflict");

    // 同 id + 同 recipient active block → 403 blocked；解除后恢复原 202。
    expect((await post(`/v1/block/${a.address}`, {}, b.accessToken)).status).toBe(
      200,
    );
    const blockedReplay = await sendEnvelope(a, envelope.envelope);
    expect(blockedReplay.status).toBe(403);
    expect(await errorCode(blockedReplay)).toBe("blocked");
    expect((await del(`/v1/block/${a.address}`, b.accessToken)).status).toBe(200);
    const recovered = await sendEnvelope(a, envelope.envelope);
    expect(recovered.status).toBe(202);
    expect(await json<{ id: string; serverSeq: number; receivedAt: number }>(recovered)).toEqual(
      firstBody,
    );
  });

  it("replays a media id without revalidating membership/media, blocks it while blocked, and restores after unblock", async () => {
    const { a, b } = await makeAcceptedPair(0x50, 0x51, { aMember: true });
    const media = await seedMedia(a.address, b.address);
    const message = buildEnvelope({ from: a, to: b.address, kind: 2 });
    const first = await sendEnvelope(a, message.envelope, {
      mediaIds: [media.mediaId],
    });
    expect(first.status).toBe(202);
    const firstBody = await json<{ id: string; serverSeq: number; receivedAt: number }>(
      first,
    );

    await env.DB.prepare("DELETE FROM memberships WHERE address = ?")
      .bind(a.address)
      .run();
    await env.DB.prepare("DELETE FROM media_objects WHERE media_id = ?")
      .bind(media.mediaId)
      .run();
    const noLongerMember = await sendEnvelope(a, message.envelope, {
      mediaIds: [media.mediaId],
    });
    expect(noLongerMember.status).toBe(202);
    expect(await json<{ id: string; serverSeq: number; receivedAt: number }>(
      noLongerMember,
    )).toEqual(firstBody);

    expect((await post(`/v1/block/${a.address}`, {}, b.accessToken)).status).toBe(
      200,
    );
    const blocked = await sendEnvelope(a, message.envelope, {
      mediaIds: [media.mediaId],
    });
    expect(blocked.status).toBe(403);
    expect(await errorCode(blocked)).toBe("blocked");
    expect((await del(`/v1/block/${a.address}`, b.accessToken)).status).toBe(200);
    const restored = await sendEnvelope(a, message.envelope, {
      mediaIds: [media.mediaId],
    });
    expect(restored.status).toBe(202);
    expect(await json<{ id: string; serverSeq: number; receivedAt: number }>(
      restored,
    )).toEqual(firstBody);
    expect(await count("messages WHERE kind = 2")).toBe(1);
  });

  it("replays an accepted id after recipient account deletion without revalidating existence", async () => {
    const { a, b } = await makeAcceptedPair(0x5c, 0x5d);
    const envelope = buildEnvelope({ from: a, to: b.address });
    const firstBody = await json<{ id: string; serverSeq: number; receivedAt: number }>(
      await sendEnvelope(a, envelope.envelope),
    );
    await env.DB.prepare("DELETE FROM accounts WHERE address = ?")
      .bind(b.address)
      .run();

    const replay = await sendEnvelope(a, envelope.envelope);
    expect(replay.status).toBe(202);
    expect(await json<{ id: string; serverSeq: number; receivedAt: number }>(replay)).toEqual(
      firstBody,
    );
  });
});

describe("S23 relations v13 and toRelation priority", () => {
  it("keeps accepted visible under active block, omits cleaned pending, and keeps /v1/block stable", async () => {
    const a = await login(0x52);
    const b = await login(0x53);
    const pendingPeer = await login(0x54);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'seed-accepted', 'accepted', ?, ?, ?)`,
    )
      .bind(a.address, b.address, now, now + 60_000, now)
      .run();
    await sendMessage(a, pendingPeer.address);
    expect(
      (await post(`/v1/block/${a.address}`, {}, b.accessToken)).status,
    ).toBe(200);
    expect(
      (await post(`/v1/block/${pendingPeer.address}`, {}, a.accessToken)).status,
    ).toBe(200);

    const forA = await json<{
      relations: Array<{ peer: string; state: string; updatedAt: number }>;
    }>(await get("/v1/relations", a.accessToken));
    expect(forA.relations).toMatchObject([
      { peer: b.address, state: "accepted" },
    ]);
    expect(forA.relations.some((row) => row.peer === pendingPeer.address)).toBe(
      false,
    );
    const forB = await json<{
      relations: Array<{ peer: string; state: string; updatedAt: number }>;
    }>(await get("/v1/relations", b.accessToken));
    expect(forB.relations).toMatchObject([
      { peer: a.address, state: "accepted" },
    ]);

    const listFirst = await json<{
      blocks: Array<{ address: string; blockedAt: number }>;
    }>(await get("/v1/block", a.accessToken));
    expect(listFirst.blocks).toEqual([
      { address: pendingPeer.address, blockedAt: expect.any(Number) },
    ]);
    const listSecond = await json<{
      blocks: Array<{ address: string; blockedAt: number }>;
    }>(await get("/v1/block", a.accessToken));
    expect(listSecond).toEqual(listFirst);
  });

  it("applies accepted > requestedIn > requestedOut > rejected in toRelation", async () => {
    const a = await login(0x55);
    const b = await login(0x56);
    const c = await login(0x57);
    const d = await login(0x58);
    const e = await login(0x59);
    const now = Date.now();
    const future = now + 60_000;

    await env.DB.batch([
      // a-b: 一个方向 accepted + 反方向 requested → accepted 胜出。
      env.DB.prepare(
        `INSERT INTO requests
           (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
         VALUES (?, ?, 'acc', 'accepted', ?, ?, ?), (?, ?, 'req', 'requested', ?, ?, NULL)`,
      ).bind(
        a.address,
        b.address,
        now,
        future,
        now,
        b.address,
        a.address,
        now,
        future,
      ),
      // a-c: 双向 requested → requestedIn 优先于 requestedOut。
      env.DB.prepare(
        `INSERT INTO requests
           (from_address, to_address, message_id, state, created_at, expires_at)
         VALUES (?, ?, 'r-ac', 'requested', ?, ?), (?, ?, 'r-ca', 'requested', ?, ?)`,
      ).bind(
        a.address,
        c.address,
        now,
        future,
        c.address,
        a.address,
        now,
        future,
      ),
      // a-d: a→d rejected + d→a requested → 对 a 为 requestedIn，对 d 为 requestedOut。
      env.DB.prepare(
        `INSERT INTO requests
           (from_address, to_address, message_id, state, created_at, expires_at, rejected_at)
         VALUES (?, ?, 'rej-ad', 'rejected', ?, ?, ?)`,
      ).bind(a.address, d.address, now, future, now - 1_000),
      env.DB.prepare(
        `INSERT INTO requests
           (from_address, to_address, message_id, state, created_at, expires_at)
         VALUES (?, ?, 'req-da', 'requested', ?, ?)`,
      ).bind(d.address, a.address, now, future),
      // a-e: 仅 rejected。
      env.DB.prepare(
        `INSERT INTO requests
           (from_address, to_address, message_id, state, created_at, expires_at, rejected_at)
         VALUES (?, ?, 'rej-ae', 'rejected', ?, ?, ?)`,
      ).bind(a.address, e.address, now, future, now - 2_000),
    ]);

    const relationsA = (
      await json<{
        relations: Array<{ peer: string; state: string; updatedAt: number }>;
      }>(await get("/v1/relations", a.accessToken))
    ).relations;
    const byPeerA = new Map(relationsA.map((row) => [row.peer, row.state]));
    expect(byPeerA.get(b.address)).toBe("accepted");
    expect(byPeerA.get(c.address)).toBe("requestedIn");
    expect(byPeerA.get(d.address)).toBe("requestedIn");
    expect(byPeerA.get(e.address)).toBe("rejected");

    const relationsD = (
      await json<{
        relations: Array<{ peer: string; state: string }>;
      }>(await get("/v1/relations", d.accessToken))
    ).relations;
    expect(relationsD).toContainEqual(
      expect.objectContaining({ peer: a.address, state: "requestedOut" }),
    );
  });

  it("paginates limit=1 across peers, keeps accepted on later pages, and /v1/block is complete and stable", async () => {
    const viewer = await login(0x64);
    const peers = [
      await login(0x65),
      await login(0x66),
      await login(0x67),
    ].sort((left, right) => (left.address < right.address ? -1 : 1));
    const [low, mid, high] = peers as [Account, Account, Account];
    const now = Date.now();
    const future = now + 60_000;

    await env.DB.batch([
      // low：双向 requested → requestedIn（优先于 requestedOut）。
      env.DB.prepare(
        `INSERT INTO requests
           (from_address, to_address, message_id, state, created_at, expires_at)
         VALUES (?, ?, 'low-in', 'requested', ?, ?), (?, ?, 'low-out', 'requested', ?, ?)`,
      ).bind(
        low.address,
        viewer.address,
        now,
        future,
        viewer.address,
        low.address,
        now,
        future,
      ),
      // mid：viewer→mid requested + mid→viewer rejected → requestedOut 高于 rejected。
      env.DB.prepare(
        `INSERT INTO requests
           (from_address, to_address, message_id, state, created_at, expires_at)
         VALUES (?, ?, 'mid-req', 'requested', ?, ?)`,
      ).bind(viewer.address, mid.address, now, future),
      env.DB.prepare(
        `INSERT INTO requests
           (from_address, to_address, message_id, state, created_at, expires_at, rejected_at)
         VALUES (?, ?, 'mid-rej', 'rejected', ?, ?, ?)`,
      ).bind(mid.address, viewer.address, now, future, now - 1_000),
      // high：viewer→high accepted + high→viewer legacy rejected；随后拉黑保留 accepted、清 rejected。
      env.DB.prepare(
        `INSERT INTO requests
           (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
         VALUES (?, ?, 'high-acc', 'accepted', ?, ?, ?)`,
      ).bind(viewer.address, high.address, now, future, now),
      env.DB.prepare(
        `INSERT INTO requests
           (from_address, to_address, message_id, state, created_at, expires_at, rejected_at)
         VALUES (?, ?, 'high-rej', 'rejected', ?, ?, ?)`,
      ).bind(high.address, viewer.address, now, future, now - 2_000),
    ]);

    const blockResponse = await post(
      `/v1/block/${high.address}`,
      {},
      viewer.accessToken,
    );
    expect(blockResponse.status).toBe(200);
    const blocked = await json<{ blockedAt: number }>(blockResponse);

    const highRows = await env.DB.prepare(
      `SELECT from_address, to_address, state FROM requests
        WHERE (from_address = ? AND to_address = ?) OR (from_address = ? AND to_address = ?)`,
    )
      .bind(
        viewer.address,
        high.address,
        high.address,
        viewer.address,
      )
      .all<{ from_address: string; to_address: string; state: string }>();
    expect(highRows.results).toEqual([
      {
        from_address: viewer.address,
        to_address: high.address,
        state: "accepted",
      },
    ]);

    const full = await json<{
      relations: Array<{ peer: string; state: string; updatedAt: number }>;
      next?: string;
    }>(await get("/v1/relations", viewer.accessToken));
    expect(full.next).toBeUndefined();
    expect(full.relations).toEqual([
      { peer: low.address, state: "requestedIn", updatedAt: now },
      { peer: mid.address, state: "requestedOut", updatedAt: now },
      { peer: high.address, state: "accepted", updatedAt: now },
    ]);

    const page1 = await json<{
      relations: Array<{ peer: string; state: string; updatedAt: number }>;
      next?: string;
    }>(await get("/v1/relations?limit=1", viewer.accessToken));
    expect(page1.relations.map((row) => row.peer)).toEqual([low.address]);
    expect(page1.relations[0]?.state).toBe("requestedIn");
    expect(page1.next).toBe(low.address);

    const page2 = await json<{
      relations: Array<{ peer: string; state: string; updatedAt: number }>;
      next?: string;
    }>(
      await get(
        `/v1/relations?limit=1&cursor=${encodeURIComponent(low.address)}`,
        viewer.accessToken,
      ),
    );
    expect(page2.relations.map((row) => row.peer)).toEqual([mid.address]);
    expect(page2.relations[0]?.state).toBe("requestedOut");
    expect(page2.next).toBe(mid.address);

    const page3 = await json<{
      relations: Array<{ peer: string; state: string; updatedAt: number }>;
      next?: string;
    }>(
      await get(
        `/v1/relations?limit=1&cursor=${encodeURIComponent(mid.address)}`,
        viewer.accessToken,
      ),
    );
    expect(page3.relations).toEqual([
      { peer: high.address, state: "accepted", updatedAt: now },
    ]);
    expect(page3.next).toBeUndefined();
    expect([
      ...page1.relations,
      ...page2.relations,
      ...page3.relations,
    ]).toEqual(full.relations);

    const blockPlain = await json<{
      blocks: Array<{ address: string; blockedAt: number }>;
    }>(await get("/v1/block", viewer.accessToken));
    expect(Object.keys(blockPlain)).toEqual(["blocks"]);
    expect(blockPlain).toEqual({
      blocks: [{ address: high.address, blockedAt: blocked.blockedAt }],
    });
    const blockWithQuery = await json<{
      blocks: Array<{ address: string; blockedAt: number }>;
    }>(
      await get(
        `/v1/block?limit=1&cursor=${encodeURIComponent(low.address)}`,
        viewer.accessToken,
      ),
    );
    expect(blockWithQuery).toEqual(blockPlain);
    const blockRepeated = await json<{
      blocks: Array<{ address: string; blockedAt: number }>;
    }>(await get("/v1/block", viewer.accessToken));
    expect(blockRepeated).toEqual(blockPlain);
  });

});
