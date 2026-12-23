/**
 * 账号删除在途写原子守卫（Stage 1 收口补齐）：
 * 模拟鉴权/预检查通过后插入 active deletion job，再执行各地址型写入，
 * 断言守卫失败 0 行、错误码正确（access 路由 401 unauthorized / push 409 conflict）、
 * R2 无孤儿对象，以及正常新账号（仅含 done/failed 历史任务）仍可正常写入。
 */
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { handleAck } from "../src/ack";
import type { AccessContext } from "../src/auth";
import { encodeBytes, encodeMap, encodeText, encodeUint } from "../src/cbor";
import type { Env } from "../src/config";
import { base64UrlEncode } from "../src/encoding";
import { handleMediaAck } from "../src/media-ack";
import { handleMediaUpload } from "../src/media";
import { handleSendMessage } from "../src/messages";
import { handleRegisterPushDevice } from "../src/push-devices";
import {
  evaluateSendGate,
  handleAcceptRequest,
  handleBlock,
  handleRejectRequest,
  handleUnblock,
  requestInsertStatement,
} from "../src/relationships";
import {
  BASE,
  b64url,
  envelopeFor,
  login,
  sendMessage,
  type Account,
} from "./ws-helpers";

const JSON_HEADERS = { "content-type": "application/json" };

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM deletion_jobs"),
    env.DB.prepare("DELETE FROM report_access_log"),
    env.DB.prepare("DELETE FROM reports"),
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM media_objects"),
    env.DB.prepare("DELETE FROM media_tombstones"),
    env.DB.prepare("DELETE FROM memberships"),
    env.DB.prepare("DELETE FROM app_store_transactions"),
    env.DB.prepare("DELETE FROM app_store_renewal_state"),
    env.DB.prepare("DELETE FROM app_account_tokens"),
    env.DB.prepare("DELETE FROM app_store_notifications"),
    env.DB.prepare("DELETE FROM devices"),
    env.DB.prepare("DELETE FROM message_receipts"),
    env.DB.prepare("DELETE FROM messages"),
    env.DB.prepare("DELETE FROM requests"),
    env.DB.prepare("DELETE FROM blocks"),
    env.DB.prepare("DELETE FROM seq_counters"),
    env.DB.prepare("DELETE FROM push_tokens"),
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM refresh_rotations"),
    env.DB.prepare("DELETE FROM refresh_tokens"),
    env.DB.prepare("DELETE FROM access_tokens"),
    env.DB.prepare("DELETE FROM address_enforcement"),
    env.DB.prepare("DELETE FROM accounts"),
  ]);
  const listed = await env.MEDIA.list();
  await Promise.all(listed.objects.map((object) => env.MEDIA.delete(object.key)));
});

function authOf(account: Account): AccessContext {
  return { address: account.address, tokenHash: "test", platform: "ios" };
}

function jsonRequest(path: string, body: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
}

async function count(sql: string, ...args: unknown[]): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`)
    .bind(...args)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function insertDeletionJob(
  address: string,
  status: "pending" | "running" | "done" | "failed",
  options: { nonce?: string | null; completedAt?: number | null } = {},
): Promise<void> {
  const now = Date.now();
  const active = status === "pending" || status === "running";
  await env.DB.prepare(
    `INSERT INTO deletion_jobs
       (task_id, address, nonce, status, accepted_at, created_at, updated_at,
        completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      address,
      options.nonce ?? null,
      status,
      now,
      now,
      now,
      options.completedAt ?? (active ? null : now),
    )
    .run();
}

async function insertActiveJob(baseEnv: Env, address: string): Promise<void> {
  await baseEnv.DB.prepare(
    `INSERT INTO deletion_jobs
       (task_id, address, nonce, status, accepted_at, created_at, updated_at)
     VALUES (?, ?, NULL, 'pending', ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      address,
      Date.now(),
      Date.now(),
      Date.now(),
    )
    .run();
}

/** 在 DB.batch 实际执行前执行一次回调（模拟预检查后的 TOCTOU 竞态）。 */
function withBeforeBatch(baseEnv: Env, before: () => Promise<void>): Env {
  let ran = false;
  const db = new Proxy(baseEnv.DB, {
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

/** 在 DB.batch 实际执行前插入 active deletion job（模拟预检查后的 TOCTOU 竞态）。 */
function withActiveInsertedBeforeBatch(baseEnv: Env, address: string): Env {
  return withBeforeBatch(baseEnv, () => insertActiveJob(baseEnv, address));
}

/** 在匹配 SQL 的指定方法（first/run/all）执行前插入一次 active deletion job。 */
function withActiveInsertedBeforeDbCall(
  baseEnv: Env,
  match: (sql: string) => boolean,
  method: "first" | "run" | "all",
  address: string,
): Env {
  let inserted = false;
  const db = new Proxy(baseEnv.DB, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!match(sql)) return statement;
          return new Proxy(statement, {
            get(stmtTarget, stmtProp) {
              if (stmtProp === "bind") {
                return (...args: unknown[]) => {
                  const bound = stmtTarget.bind(...args);
                  return new Proxy(bound, {
                    get(boundTarget, boundProp) {
                      if (boundProp === method) {
                        return (...callArgs: unknown[]) => {
                          const fn = () =>
                            (
                              boundTarget[method] as (
                                ...callArgs: unknown[]
                              ) => Promise<unknown>
                            ).apply(boundTarget, callArgs);
                          const run = async () => {
                            if (!inserted) {
                              inserted = true;
                              await insertActiveJob(baseEnv, address);
                            }
                            return fn();
                          };
                          return run();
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

interface MediaCalls {
  put: number;
  delete: number;
}

function withMediaCalls(baseEnv: Env, calls: MediaCalls): Env {
  const real = baseEnv.MEDIA;
  const media = {
    get: (key: string) => real.get(key),
    list: (options?: R2ListOptions) => real.list(options),
    put: (key: string, value: ArrayBuffer | ArrayBufferView | string | ReadableStream | null) => {
      calls.put += 1;
      return real.put(key, value);
    },
    delete: (keys: string | string[]) => {
      calls.delete += 1;
      return real.delete(keys);
    },
  };
  return new Proxy(baseEnv, {
    get(target, prop, receiver) {
      if (prop === "MEDIA") return media;
      return Reflect.get(target, prop, receiver);
    },
  }) as Env;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

async function grantMembership(address: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO memberships (address, until, tier, source, updated_at)
     VALUES (?, ?, 'test', 'test', ?)`,
  )
    .bind(address, now + 3_600_000, now)
    .run();
}

function mediaEnvelope(from: Account, to: string, kind: number): string {
  return b64url(
    encodeMap([
      ["v", encodeUint(1)],
      ["suite", encodeUint(1)],
      ["kind", encodeUint(kind)],
      ["from", encodeText(from.address)],
      ["to", encodeText(to)],
      ["id", encodeBytes(crypto.getRandomValues(new Uint8Array(16)))],
      ["ts", encodeUint(Date.now())],
      ["eph", encodeBytes(from.pk)],
      ["nonce", encodeBytes(new Uint8Array(24))],
      ["ct", encodeBytes(new Uint8Array(64).fill(0xbb))],
    ]),
  );
}

function uploadRequest(
  uploader: Account,
  recipient: string,
  uploadId: string,
  sha256: string,
  body: Uint8Array,
): Request {
  return new Request(`${BASE}/v1/media`, {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(body.byteLength),
      "x-keel-upload-id": uploadId,
      "x-keel-ciphertext-sha256": sha256,
      "x-keel-to": recipient,
    },
    body,
  });
}

async function seedMedia(
  owner: string,
  recipient: string,
): Promise<{ mediaId: string; body: Uint8Array }> {
  const mediaId = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const body = crypto.getRandomValues(new Uint8Array(32));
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
      now + 7 * 24 * 60 * 60 * 1000,
      recipient,
    )
    .run();
  await env.MEDIA.put(`m/${mediaId}`, body);
  return { mediaId, body };
}

describe("messages send batch TOCTOU", () => {
  it("rejects a text request send with 401 and leaves no D1 rows", async () => {
    const sender = await login(0x71);
    const recipient = await login(0x72);
    const hooked = withActiveInsertedBeforeBatch(env, sender.address);
    const request = jsonRequest("/v1/messages", {
      envelope: envelopeFor(sender, recipient.address),
    });

    await expect(
      handleSendMessage(request, hooked, authOf(sender)),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    expect(await count("messages")).toBe(0);
    expect(await count("seq_counters")).toBe(0);
    expect(await count("requests")).toBe(0);
    expect(await count("message_receipts")).toBe(0);
  });

  it("rejects a media send with 401 without claiming media_objects", async () => {
    const sender = await login(0x73);
    const recipient = await login(0x74);
    await grantMembership(sender.address);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'seed', 'accepted', ?, ?, ?)`,
    )
      .bind(sender.address, recipient.address, now, now, now)
      .run();
    const { mediaId } = await seedMedia(sender.address, recipient.address);
    const hooked = withActiveInsertedBeforeBatch(env, sender.address);
    const request = jsonRequest("/v1/messages", {
      envelope: mediaEnvelope(sender, recipient.address, 2),
      mediaIds: [mediaId],
    });

    await expect(
      handleSendMessage(request, hooked, authOf(sender)),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    expect(await count("messages")).toBe(0);
    expect(await count("seq_counters")).toBe(0);
    expect(await count("message_receipts")).toBe(0);
    const media = await env.DB.prepare(
      "SELECT state, message_id FROM media_objects WHERE media_id = ?",
    )
      .bind(mediaId)
      .first<{ state: string; message_id: string | null }>();
    expect(media).toEqual({ state: "active", message_id: null });
  });
});

describe("media upload TOCTOU", () => {
  it("rejects before R2 put when deletion becomes active after prechecks", async () => {
    const uploader = await login(0x75);
    const recipient = await login(0x76);
    await grantMembership(uploader.address);
    const body = crypto.getRandomValues(new Uint8Array(64));
    const sha = await sha256Hex(body);
    const hooked = withActiveInsertedBeforeDbCall(
      env,
      (sql) => sql.includes("AS owner_exists"),
      "first",
      uploader.address,
    );

    await expect(
      handleMediaUpload(
        uploadRequest(uploader, recipient.address, "upload-pre-put", sha, body),
        hooked,
        authOf(uploader),
      ),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    expect(await count("media_objects")).toBe(0);
    expect((await env.MEDIA.list()).objects).toHaveLength(0);
  });

  it("deletes the uploaded R2 object when the D1 insert guard rejects after put", async () => {
    const uploader = await login(0x77);
    const recipient = await login(0x78);
    await grantMembership(uploader.address);
    const body = crypto.getRandomValues(new Uint8Array(64));
    const sha = await sha256Hex(body);
    const calls: MediaCalls = { put: 0, delete: 0 };
    const hooked = withMediaCalls(
      withActiveInsertedBeforeDbCall(
        env,
        (sql) => sql.includes("INSERT INTO media_objects"),
        "run",
        uploader.address,
      ),
      calls,
    );

    await expect(
      handleMediaUpload(
        uploadRequest(uploader, recipient.address, "upload-post-put", sha, body),
        hooked,
        authOf(uploader),
      ),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    expect(calls.put).toBe(1);
    expect(calls.delete).toBe(1);
    expect(await count("media_objects")).toBe(0);
    expect((await env.MEDIA.list()).objects).toHaveLength(0);
  });
});

describe("media ack TOCTOU", () => {
  it("rejects with 401 without tombstones or R2 deletion", async () => {
    const owner = await login(0x79);
    const recipient = await login(0x7a);
    const { mediaId } = await seedMedia(owner.address, recipient.address);
    const hooked = withActiveInsertedBeforeBatch(env, owner.address);

    await expect(
      handleMediaAck(
        jsonRequest("/v1/media/ack", { ids: [mediaId] }),
        hooked,
        authOf(owner),
      ),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    expect(await count("media_tombstones")).toBe(0);
    expect(await count("media_objects WHERE media_id = ?", mediaId)).toBe(1);
    expect(await env.MEDIA.get(`m/${mediaId}`)).not.toBeNull();
  });
});

describe("message ack and receipts TOCTOU / idempotency", () => {
  it("rejects with 401 without acking or inserting receipts", async () => {
    const sender = await login(0x7b);
    const recipient = await login(0x7c);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'seed', 'accepted', ?, ?, ?)`,
    )
      .bind(sender.address, recipient.address, now, now, now)
      .run();
    const { id } = await sendMessage(sender, recipient.address);
    const hooked = withActiveInsertedBeforeBatch(env, recipient.address);

    await expect(
      handleAck(
        jsonRequest("/v1/ack", { ids: [id] }),
        hooked,
        authOf(recipient),
      ),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    const message = await env.DB.prepare(
      "SELECT acked_at, length(envelope) AS envelope_len FROM messages WHERE sender = ? AND id = ?",
    )
      .bind(sender.address, id)
      .first<{ acked_at: number | null; envelope_len: number }>();
    expect(message?.acked_at).toBeNull();
    expect(message?.envelope_len ?? 0).toBeGreaterThan(0);
    expect(await count("message_receipts")).toBe(0);
  });

  it("rejects with 401 when the account row disappears after auth", async () => {
    const sender = await login(0x7f);
    const recipient = await login(0x80);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'seed', 'accepted', ?, ?, ?)`,
    )
      .bind(sender.address, recipient.address, now, now, now)
      .run();
    const { id } = await sendMessage(sender, recipient.address);
    const hooked = withBeforeBatch(env, async () => {
      await env.DB.prepare("DELETE FROM accounts WHERE address = ?")
        .bind(recipient.address)
        .run();
    });

    await expect(
      handleAck(
        jsonRequest("/v1/ack", { ids: [id] }),
        hooked,
        authOf(recipient),
      ),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    const message = await env.DB.prepare(
      "SELECT acked_at FROM messages WHERE sender = ? AND id = ?",
    )
      .bind(sender.address, id)
      .first<{ acked_at: number | null }>();
    expect(message?.acked_at).toBeNull();
    expect(await count("message_receipts")).toBe(0);
  });

  it("keeps repeated ack idempotent and does not misreport existing receipts", async () => {
    const sender = await login(0x7d);
    const recipient = await login(0x7e);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'seed', 'accepted', ?, ?, ?)`,
    )
      .bind(sender.address, recipient.address, now, now, now)
      .run();
    const { id } = await sendMessage(sender, recipient.address);

    const first = await jsonRequest("/v1/ack", { ids: [id] });
    expect(
      (await handleAck(first, env, authOf(recipient))).status,
    ).toBe(200);
    expect(await count("message_receipts WHERE sender = ? AND id = ?", sender.address, id)).toBe(1);

    // 第二次 ack：UPDATE 0 行、无新回执；守卫复查通过，不误报 401。
    const second = await handleAck(
      jsonRequest("/v1/ack", { ids: [id] }),
      env,
      authOf(recipient),
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ acked: [id] });

    // 已存在 delivered 回执（例如 accept 写入）时并发 ack 仍正常返回。
    const { id: id2 } = await sendMessage(sender, recipient.address);
    await env.DB.prepare(
      `INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
       VALUES (?, ?, 'delivered', ?, ?)`,
    )
      .bind(sender.address, id2, now, now + 7 * 24 * 60 * 60 * 1000)
      .run();
    const third = await handleAck(
      jsonRequest("/v1/ack", { ids: [id2] }),
      env,
      authOf(recipient),
    );
    expect(third.status).toBe(200);
    expect(await third.json()).toEqual({ acked: [id2] });
    const acked2 = await env.DB.prepare(
      "SELECT acked_at FROM messages WHERE sender = ? AND id = ?",
    )
      .bind(sender.address, id2)
      .first<{ acked_at: number | null }>();
    expect(acked2?.acked_at).not.toBeNull();
  });
});

describe("relationships TOCTOU", () => {
  it("rejects accept with 401 without updating the request or receipts", async () => {
    const peer = await login(0x81);
    const actor = await login(0x82);
    await sendMessage(peer, actor.address);
    const hooked = withActiveInsertedBeforeBatch(env, actor.address);

    await expect(
      handleAcceptRequest(peer.address, hooked, authOf(actor)),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    const row = await env.DB.prepare(
      "SELECT state, accepted_at FROM requests WHERE from_address = ? AND to_address = ?",
    )
      .bind(peer.address, actor.address)
      .first<{ state: string; accepted_at: number | null }>();
    expect(row).toEqual({ state: "requested", accepted_at: null });
    expect(await count("message_receipts")).toBe(0);
  });

  it("rejects reject with 401 without blocks, receipts, or request deletion", async () => {
    const peer = await login(0x83);
    const actor = await login(0x84);
    await sendMessage(peer, actor.address);
    const hooked = withActiveInsertedBeforeBatch(env, actor.address);

    await expect(
      handleRejectRequest(peer.address, hooked, authOf(actor)),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    expect(await count("blocks")).toBe(0);
    expect(await count("message_receipts")).toBe(0);
    expect(await count("requests")).toBe(1);
    expect(await count("messages")).toBe(1);
  });

  it("returns 409 with no mutation when accept commits after reject's accepted precheck", async () => {
    const peer = await login(0xab);
    const actor = await login(0xac);
    const sent = await sendMessage(peer, actor.address);
    const acceptedAt = Date.now();
    const hooked = withBeforeBatch(env, async () => {
      await env.DB.prepare(
        `UPDATE requests SET state = 'accepted', accepted_at = ?
          WHERE from_address = ? AND to_address = ? AND state = 'requested'`,
      )
        .bind(acceptedAt, peer.address, actor.address)
        .run();
    });

    await expect(
      handleRejectRequest(peer.address, hooked, authOf(actor)),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });

    const row = await env.DB.prepare(
      `SELECT state, accepted_at, message_id FROM requests
        WHERE from_address = ? AND to_address = ?`,
    )
      .bind(peer.address, actor.address)
      .first<{
        state: string;
        accepted_at: number | null;
        message_id: string;
      }>();
    expect(row).toEqual({
      state: "accepted",
      accepted_at: acceptedAt,
      message_id: sent.id,
    });
    expect(await count("requests")).toBe(1);
    expect(
      await count(
        "messages WHERE sender = ? AND id = ?",
        peer.address,
        sent.id,
      ),
    ).toBe(1);
    expect(await count("blocks")).toBe(0);
    expect(await count("message_receipts")).toBe(0);
  });

  it("expire leaves an accepted request and message intact when accept wins the batch race", async () => {
    const peer = await login(0xad);
    const actor = await login(0xae);
    const sent = await sendMessage(peer, actor.address);
    const now = Date.now();
    await env.DB.prepare(
      `UPDATE requests SET expires_at = ?
        WHERE from_address = ? AND to_address = ?`,
    )
      .bind(now - 1, peer.address, actor.address)
      .run();
    const acceptedAt = now;
    const hooked = withBeforeBatch(env, async () => {
      await env.DB.prepare(
        `UPDATE requests SET state = 'accepted', accepted_at = ?
          WHERE from_address = ? AND to_address = ?`,
      )
        .bind(acceptedAt, peer.address, actor.address)
        .run();
    });

    await evaluateSendGate(hooked, actor.address, peer.address, now);

    const row = await env.DB.prepare(
      `SELECT state, accepted_at, message_id FROM requests
        WHERE from_address = ? AND to_address = ?`,
    )
      .bind(peer.address, actor.address)
      .first<{
        state: string;
        accepted_at: number | null;
        message_id: string;
      }>();
    expect(row).toEqual({
      state: "accepted",
      accepted_at: acceptedAt,
      message_id: sent.id,
    });
    expect(
      await count(
        "messages WHERE sender = ? AND id = ?",
        peer.address,
        sent.id,
      ),
    ).toBe(1);
    expect(await count("message_receipts")).toBe(0);
  });

  it("rejects an expired request with 404 and only lazy expiry cleanup (no block or undelivered)", async () => {
    const peer = await login(0xb1);
    const actor = await login(0xb2);
    const sent = await sendMessage(peer, actor.address);
    await env.DB.prepare(
      `UPDATE requests SET expires_at = ?
        WHERE from_address = ? AND to_address = ?`,
    )
      .bind(Date.now() - 1, peer.address, actor.address)
      .run();

    await expect(
      handleRejectRequest(peer.address, env, authOf(actor)),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    expect(await count("blocks")).toBe(0);
    expect(await count("requests")).toBe(0);
    expect(await count("messages")).toBe(0);
    const receipts = await env.DB.prepare(
      "SELECT status FROM message_receipts WHERE sender = ? AND id = ?",
    )
      .bind(peer.address, sent.id)
      .all<{ status: string }>();
    expect(receipts.results).toEqual([{ status: "expired" }]);
  });

  it("returns 409 with no mutation when an expired request's pair already has an accepted relation", async () => {
    const peer = await login(0xb3);
    const actor = await login(0xb4);
    const sent = await sendMessage(peer, actor.address);
    const now = Date.now();
    await env.DB.prepare(
      `UPDATE requests SET expires_at = ?
        WHERE from_address = ? AND to_address = ?`,
    )
      .bind(now - 1, peer.address, actor.address)
      .run();
    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'accepted-reverse', 'accepted', ?, ?, ?)`,
    )
      .bind(actor.address, peer.address, now, now + 60_000, now)
      .run();

    await expect(
      handleRejectRequest(peer.address, env, authOf(actor)),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });

    expect(await count("blocks")).toBe(0);
    expect(await count("message_receipts")).toBe(0);
    expect(await count("requests")).toBe(2);
    const expiredRow = await env.DB.prepare(
      `SELECT state FROM requests WHERE from_address = ? AND to_address = ?`,
    )
      .bind(peer.address, actor.address)
      .first<{ state: string }>();
    expect(expiredRow).toEqual({ state: "requested" });
    const reverseRow = await env.DB.prepare(
      `SELECT state, message_id FROM requests
        WHERE from_address = ? AND to_address = ?`,
    )
      .bind(actor.address, peer.address)
      .first<{ state: string; message_id: string }>();
    expect(reverseRow).toEqual({
      state: "accepted",
      message_id: "accepted-reverse",
    });
    expect(
      await count(
        "messages WHERE sender = ? AND id = ?",
        peer.address,
        sent.id,
      ),
    ).toBe(1);
  });

  it("rejects an expired request with 401 and no expiry mutation when the peer has an active deletion", async () => {
    const peer = await login(0xb7);
    const actor = await login(0xb8);
    await sendMessage(peer, actor.address);
    await env.DB.prepare(
      `UPDATE requests SET expires_at = ?
        WHERE from_address = ? AND to_address = ?`,
    )
      .bind(Date.now() - 1, peer.address, actor.address)
      .run();
    await insertActiveJob(env, peer.address);

    await expect(
      handleRejectRequest(peer.address, env, authOf(actor)),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    expect(await count("blocks")).toBe(0);
    expect(await count("message_receipts")).toBe(0);
    expect(await count("requests")).toBe(1);
    expect(await count("messages")).toBe(1);
  });

  it("returns 404 with no expiry mutation when accept wins the batch race on an expired reject", async () => {
    const peer = await login(0xb5);
    const actor = await login(0xb6);
    const sent = await sendMessage(peer, actor.address);
    const now = Date.now();
    await env.DB.prepare(
      `UPDATE requests SET expires_at = ?
        WHERE from_address = ? AND to_address = ?`,
    )
      .bind(now - 1, peer.address, actor.address)
      .run();
    const acceptedAt = now;
    const hooked = withBeforeBatch(env, async () => {
      await env.DB.prepare(
        `UPDATE requests SET state = 'accepted', accepted_at = ?
          WHERE from_address = ? AND to_address = ?`,
      )
        .bind(acceptedAt, peer.address, actor.address)
        .run();
    });

    await expect(
      handleRejectRequest(peer.address, hooked, authOf(actor)),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    const row = await env.DB.prepare(
      `SELECT state, accepted_at, message_id FROM requests
        WHERE from_address = ? AND to_address = ?`,
    )
      .bind(peer.address, actor.address)
      .first<{
        state: string;
        accepted_at: number | null;
        message_id: string;
      }>();
    expect(row).toEqual({
      state: "accepted",
      accepted_at: acceptedAt,
      message_id: sent.id,
    });
    expect(
      await count(
        "messages WHERE sender = ? AND id = ?",
        peer.address,
        sent.id,
      ),
    ).toBe(1);
    expect(await count("blocks")).toBe(0);
    expect(await count("message_receipts")).toBe(0);
  });

  it("rejects block with 401 without blocks, receipts, or request deletion", async () => {
    const peer = await login(0x85);
    const actor = await login(0x86);
    await sendMessage(peer, actor.address);
    const hooked = withActiveInsertedBeforeBatch(env, actor.address);

    await expect(
      handleBlock(peer.address, hooked, authOf(actor)),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    expect(await count("blocks")).toBe(0);
    expect(await count("message_receipts")).toBe(0);
    expect(await count("requests")).toBe(1);
    expect(await count("messages")).toBe(1);
  });

  it("rejects unblock with 401 without mutating the block or deleting requests", async () => {
    const peer = await login(0x87);
    const actor = await login(0x88);
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO blocks (blocker, blocked, blocked_at) VALUES (?, ?, ?)",
    )
      .bind(actor.address, peer.address, now)
      .run();
    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'seed', 'accepted', ?, ?, ?)`,
    )
      .bind(peer.address, actor.address, now, now, now)
      .run();
    const hooked = withActiveInsertedBeforeBatch(env, actor.address);

    await expect(
      handleUnblock(peer.address, hooked, authOf(actor)),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    const block = await env.DB.prepare(
      "SELECT unblocked_at, cooldown_until FROM blocks WHERE blocker = ? AND blocked = ?",
    )
      .bind(actor.address, peer.address)
      .first<{ unblocked_at: number | null; cooldown_until: number | null }>();
    expect(block).toEqual({ unblocked_at: null, cooldown_until: null });
    expect(await count("requests")).toBe(1);
  });

  it("guards request insertion for active deletion and allows done-job rebuild", async () => {
    const sender = await login(0x89);
    const recipient = await login(0x8a);
    const now = Date.now();
    const messageId = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
    await env.DB.prepare(
      `INSERT INTO messages
         (sender, id, recipient, server_seq, received_at, expire_at, kind, size, envelope)
       VALUES (?, ?, ?, 1, ?, ?, 1, 1, x'00')`,
    )
      .bind(sender.address, messageId, recipient.address, now, now + 60_000)
      .run();
    await insertDeletionJob(recipient.address, "pending");

    const blocked = await requestInsertStatement(
      env,
      sender.address,
      recipient.address,
      messageId,
      now,
      now + 600_000,
    ).run();
    expect(blocked.meta.changes ?? 0).toBe(0);
    expect(await count("requests")).toBe(0);

    await env.DB.prepare("DELETE FROM deletion_jobs WHERE address = ?")
      .bind(recipient.address)
      .run();
    await insertDeletionJob(recipient.address, "done", {
      nonce: b64url(new Uint8Array(16).fill(0x31)),
    });
    const allowed = await requestInsertStatement(
      env,
      sender.address,
      recipient.address,
      messageId,
      now,
      now + 600_000,
    ).run();
    expect(allowed.meta.changes ?? 0).toBe(1);
    expect(await count("requests")).toBe(1);
  });
});

describe("push device TOCTOU", () => {
  it("rejects enabled registration with 409 and inserts no token", async () => {
    const account = await login(0x91);
    const hooked = withActiveInsertedBeforeBatch(env, account.address);

    await expect(
      handleRegisterPushDevice(
        jsonRequest("/v1/devices/push", {
          platform: "ios",
          token: "t".repeat(32),
          enabled: true,
        }),
        hooked,
        authOf(account),
      ),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });

    expect(await count("push_tokens")).toBe(0);
  });

  it("rejects enabled=false with 409 and leaves the existing token unchanged", async () => {
    const account = await login(0x92);
    const token = "u".repeat(32);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO push_tokens
         (platform, token, address, push_enabled, created_at, updated_at)
       VALUES ('ios', ?, ?, 1, ?, ?)`,
    )
      .bind(token, account.address, now, now)
      .run();
    const hooked = withActiveInsertedBeforeDbCall(
      env,
      (sql) => sql.includes("UPDATE push_tokens SET push_enabled = 0"),
      "run",
      account.address,
    );

    await expect(
      handleRegisterPushDevice(
        jsonRequest("/v1/devices/push", {
          platform: "ios",
          token,
          enabled: false,
        }),
        hooked,
        authOf(account),
      ),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });

    const row = await env.DB.prepare(
      "SELECT push_enabled FROM push_tokens WHERE platform = 'ios' AND token = ?",
    )
      .bind(token)
      .first<{ push_enabled: number }>();
    expect(row?.push_enabled).toBe(1);
  });
});

describe("peer-side deletion guards (actor normal, peer deleting/deleted)", () => {
  type PeerState = "active" | "doneDeleted" | "failedDeleted";

  async function markPeerState(peer: Account, state: PeerState): Promise<void> {
    if (state === "active") {
      await insertDeletionJob(peer.address, "pending");
      return;
    }
    await insertDeletionJob(
      peer.address,
      state === "failedDeleted" ? "failed" : "done",
      { nonce: b64url(crypto.getRandomValues(new Uint8Array(16))) },
    );
    await env.DB.prepare("DELETE FROM accounts WHERE address = ?")
      .bind(peer.address)
      .run();
  }

  async function acceptScenario(state: PeerState): Promise<void> {
    const peer = await login(0xa1);
    const actor = await login(0xa2);
    await sendMessage(peer, actor.address);
    let runEnv: Env;
    if (state === "active") {
      runEnv = withActiveInsertedBeforeBatch(env, peer.address);
    } else {
      await markPeerState(peer, state);
      runEnv = env;
    }

    await expect(
      handleAcceptRequest(peer.address, runEnv, authOf(actor)),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    expect(await count("message_receipts")).toBe(0);
    expect(await count("requests WHERE state = 'accepted'")).toBe(0);
  }

  async function rejectScenario(state: PeerState): Promise<void> {
    const peer = await login(0xa3);
    const actor = await login(0xa4);
    await sendMessage(peer, actor.address);
    let runEnv: Env;
    if (state === "active") {
      runEnv = withActiveInsertedBeforeBatch(env, peer.address);
    } else {
      await markPeerState(peer, state);
      runEnv = env;
    }

    await expect(
      handleRejectRequest(peer.address, runEnv, authOf(actor)),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    expect(await count("message_receipts")).toBe(0);
    expect(await count("blocks")).toBe(0);
    expect(await count("requests")).toBe(1);
    expect(await count("messages")).toBe(1);
  }

  async function blockScenario(state: PeerState): Promise<void> {
    const peer = await login(0xa5);
    const actor = await login(0xa6);
    await sendMessage(peer, actor.address);
    let runEnv: Env;
    if (state === "active") {
      runEnv = withActiveInsertedBeforeBatch(env, peer.address);
    } else {
      await markPeerState(peer, state);
      runEnv = env;
    }

    await expect(
      handleBlock(peer.address, runEnv, authOf(actor)),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    expect(await count("message_receipts")).toBe(0);
    expect(await count("blocks")).toBe(0);
    expect(await count("requests")).toBe(1);
    expect(await count("messages")).toBe(1);
  }

  async function expireScenario(state: PeerState): Promise<void> {
    const peer = await login(0xa7);
    const actor = await login(0xa8);
    await sendMessage(peer, actor.address);
    const now = Date.now();
    await env.DB.prepare(
      `UPDATE requests SET expires_at = ?
        WHERE from_address = ? AND to_address = ?`,
    )
      .bind(now - 1, peer.address, actor.address)
      .run();
    let runEnv: Env;
    if (state === "active") {
      runEnv = withActiveInsertedBeforeBatch(env, peer.address);
    } else {
      await markPeerState(peer, state);
      runEnv = env;
    }

    await expect(
      evaluateSendGate(runEnv, actor.address, peer.address, now),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });

    expect(await count("message_receipts")).toBe(0);
    expect(await count("requests")).toBe(1);
    expect(await count("messages")).toBe(1);
  }

  async function ackScenario(state: PeerState): Promise<void> {
    const peer = await login(0xa9);
    const actor = await login(0xaa);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO requests
         (from_address, to_address, message_id, state, created_at, expires_at, accepted_at)
       VALUES (?, ?, 'seed', 'accepted', ?, ?, ?)`,
    )
      .bind(peer.address, actor.address, now, now, now)
      .run();
    const { id } = await sendMessage(peer, actor.address);
    let runEnv: Env;
    if (state === "active") {
      runEnv = withActiveInsertedBeforeBatch(env, peer.address);
    } else {
      await markPeerState(peer, state);
      runEnv = env;
    }

    const response = await handleAck(
      jsonRequest("/v1/ack", { ids: [id] }),
      runEnv,
      authOf(actor),
    );
    expect([200, 401]).toContain(response.status);
    expect(await count("message_receipts")).toBe(0);
  }

  for (const state of ["active", "doneDeleted", "failedDeleted"] as const) {
    it(`accept leaves no receipt when peer is ${state}`, async () => {
      await acceptScenario(state);
    });
    it(`reject leaves no block/receipt when peer is ${state}`, async () => {
      await rejectScenario(state);
    });
    it(`block leaves no block/receipt when peer is ${state}`, async () => {
      await blockScenario(state);
    });
    it(`expire leaves no receipt when peer is ${state}`, async () => {
      await expireScenario(state);
    });
    it(`ack leaves no receipt when peer is ${state}`, async () => {
      await ackScenario(state);
    });
  }
});

describe("normal path after previous deletion receipt", () => {
  it("allows sends, media upload and push registration when only done jobs exist", async () => {
    const sender = await login(0x93);
    const recipient = await login(0x94);
    await insertDeletionJob(sender.address, "done", {
      nonce: b64url(new Uint8Array(16).fill(0x32)),
    });
    await grantMembership(sender.address);

    const { id } = await sendMessage(sender, recipient.address);
    expect(await count("messages WHERE sender = ? AND id = ?", sender.address, id)).toBe(1);

    const body = crypto.getRandomValues(new Uint8Array(48));
    const sha = await sha256Hex(body);
    const upload = await SELF.fetch(`${BASE}/v1/media`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(body.byteLength),
        "x-keel-upload-id": "upload-rebuilt",
        "x-keel-ciphertext-sha256": sha,
        "x-keel-to": recipient.address,
        authorization: `Bearer ${sender.accessToken}`,
      },
      body,
    });
    expect(upload.status).toBe(200);
    expect(await count("media_objects WHERE owner = ?", sender.address)).toBe(1);

    const push = await SELF.fetch(`${BASE}/v1/devices/push`, {
      method: "POST",
      headers: {
        ...JSON_HEADERS,
        authorization: `Bearer ${sender.accessToken}`,
      },
      body: JSON.stringify({
        platform: "ios",
        token: "v".repeat(32),
        enabled: true,
      }),
    });
    expect(push.status).toBe(200);
    expect(await count("push_tokens WHERE address = ?", sender.address)).toBe(1);

    const ack = await handleAck(
      jsonRequest("/v1/ack", { ids: [id] }),
      env,
      authOf(recipient),
    );
    expect(ack.status).toBe(200);
    expect(await ack.json()).toEqual({ acked: [id] });
  });
});
