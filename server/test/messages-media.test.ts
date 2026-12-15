/**
 * S6 阶段 E：`POST /v1/messages` 的 kind=2（媒体）投递（messaging-v1 §6.2.1/§6.2.3、
 * media-v3 §2.5）。
 *
 * 覆盖：happy path（202、kind=2、认领、TTL 只延不缩）；text+mediaIds 400；缺/空/重复
 * 400；owner/recipient 不符 400；过期/已 ack 400；已被其它消息认领 409；重试去重 202
 * 且不重锚/不重复校验；会员开关；首条媒体请求 403；pending 429；批次失败回滚无部分认领。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { encodeBytes, encodeMap, encodeText, encodeUint } from "../src/cbor";
import {
  type Account,
  b64url,
  login,
  post,
  sendMessage,
} from "./ws-helpers";

const DAY_MS = 24 * 60 * 60 * 1000;
/** vitest.config.ts 固定 DEV_MESSAGE_TTL_SECONDS=604800（7 天）。 */
const MESSAGE_TTL_MS = 7 * DAY_MS;

beforeAll(async () => {
  if (env.TEST_MIGRATIONS === undefined) {
    throw new Error("TEST_MIGRATIONS binding missing");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_counters"),
    env.DB.prepare("DELETE FROM media_objects"),
    env.DB.prepare("DELETE FROM media_tombstones"),
    env.DB.prepare("DELETE FROM memberships"),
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

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** 登录并授予会员（`MEDIA_MEMBERSHIP_ENFORCED` 顶层默认开）。 */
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

interface SeededMedia {
  mediaId: string;
}

async function seedMedia(
  owner: string,
  recipient: string,
  options: {
    state?: string;
    expiresAt?: number;
    messageId?: string | null;
  } = {},
): Promise<SeededMedia> {
  const mediaId = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const body = crypto.getRandomValues(new Uint8Array(64));
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO media_objects
       (media_id, owner, upload_id, ciphertext_size, ciphertext_sha256,
        created_at, expires_at, message_id, recipient, state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      mediaId,
      owner,
      b64url(crypto.getRandomValues(new Uint8Array(16))),
      body.byteLength,
      await sha256Hex(body),
      now,
      options.expiresAt ?? now + MESSAGE_TTL_MS,
      options.messageId ?? null,
      recipient,
      options.state ?? "active",
    )
    .run();
  await env.MEDIA.put(`m/${mediaId}`, body);
  return { mediaId };
}

/** kind=2 外层信封（§6.2.1），返回信封与消息 id（供重试用）。 */
function mediaEnvelope(
  from: Account,
  to: string,
  options: { id?: Uint8Array; kind?: number } = {},
): { id: string; envelope: string } {
  const idBytes = options.id ?? crypto.getRandomValues(new Uint8Array(16));
  const envelope = b64url(
    encodeMap([
      ["v", encodeUint(1)],
      ["suite", encodeUint(1)],
      ["kind", encodeUint(options.kind ?? 2)],
      ["from", encodeText(from.address)],
      ["to", encodeText(to)],
      ["id", encodeBytes(idBytes)],
      ["ts", encodeUint(Date.now())],
      ["eph", encodeBytes(from.pk)],
      ["nonce", encodeBytes(new Uint8Array(24))],
      ["ct", encodeBytes(new Uint8Array(64).fill(0xbb))],
    ]),
  );
  return { id: b64url(idBytes), envelope };
}

function sendEnvelope(
  from: Account,
  body: Record<string, unknown>,
): Promise<Response> {
  // 会员门禁按平台策略生效（§2.4.7）：本套用例按 iOS 客户端口径发请求。
  return post("/v1/messages", body, from.accessToken, {
    "x-keel-platform": "ios",
  });
}

/** 已接受关系的一对账号；默认发件人是会员。 */
async function acceptedPair(
  seedA: number,
  seedB: number,
  options: { aIsMember?: boolean } = {},
): Promise<{ a: Account; b: Account }> {
  const a =
    options.aIsMember === false ? await login(seedA) : await member(seedA);
  const b = await login(seedB);
  await sendMessage(a, b.address);
  const accepted = await post(
    `/v1/requests/${a.address}/accept`,
    {},
    b.accessToken,
  );
  expect(accepted.status).toBe(200);
  return { a, b };
}

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

async function mediaRow(
  mediaId: string,
): Promise<{ message_id: string | null; expires_at: number; state: string } | null> {
  return env.DB.prepare(
    "SELECT message_id, expires_at, state FROM media_objects WHERE media_id = ?",
  )
    .bind(mediaId)
    .first<{ message_id: string | null; expires_at: number; state: string }>();
}

describe("POST /v1/messages kind=2", () => {
  it("accepts a media message, claims objects, and only extends TTL", async () => {
    const { a, b } = await acceptedPair(0x21, 0x22);
    // m1 的上传 TTL 早于 receivedAt+7d → 认领时重锚；m2 晚于 → 保持不变。
    const m1 = await seedMedia(a.address, b.address);
    const laterExpiry = Date.now() + 8 * DAY_MS;
    const m2 = await seedMedia(a.address, b.address, {
      expiresAt: laterExpiry,
    });
    const { id, envelope } = mediaEnvelope(a, b.address);

    const response = await sendEnvelope(a, {
      envelope,
      mediaIds: [m1.mediaId, m2.mediaId],
    });
    expect(response.status).toBe(202);
    const payload = (await response.json()) as {
      id: string;
      serverSeq: number;
      receivedAt: number;
    };
    expect(payload.id).toBe(id);

    const message = await env.DB.prepare(
      "SELECT kind, recipient FROM messages WHERE sender = ? AND id = ?",
    )
      .bind(a.address, id)
      .first<{ kind: number; recipient: string }>();
    expect(message).toMatchObject({ kind: 2, recipient: b.address });

    const first = await mediaRow(m1.mediaId);
    expect(first?.message_id).toBe(id);
    expect(first?.expires_at).toBe(payload.receivedAt + MESSAGE_TTL_MS);

    const second = await mediaRow(m2.mediaId);
    expect(second?.message_id).toBe(id);
    expect(second?.expires_at).toBe(laterExpiry);
  });

  it("rejects mediaIds on a kind=1 (text) message with 400", async () => {
    const { a, b } = await acceptedPair(0x23, 0x24);

    const { id, envelope } = mediaEnvelope(a, b.address, { kind: 1 });

    const response = await sendEnvelope(a, {
      envelope,
      mediaIds: ["A".repeat(43)],
    });
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("invalid_request");
    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM messages WHERE sender = ? AND id = ?",
        )
          .bind(a.address, id)
          .first<{ count: number }>()
      )?.count,
    ).toBe(0);
  });

  it("rejects missing, empty, and duplicate mediaIds with 400", async () => {
    const { a, b } = await acceptedPair(0x25, 0x26);
    const media = await seedMedia(a.address, b.address);
    const { envelope } = mediaEnvelope(a, b.address);

    const missing = await sendEnvelope(a, { envelope });
    expect(missing.status).toBe(400);
    expect(await errorCode(missing)).toBe("invalid_request");

    const empty = await sendEnvelope(a, { envelope, mediaIds: [] });
    expect(empty.status).toBe(400);
    expect(await errorCode(empty)).toBe("invalid_request");

    const duplicate = await sendEnvelope(a, {
      envelope,
      mediaIds: [media.mediaId, media.mediaId],
    });
    expect(duplicate.status).toBe(400);
    expect(await errorCode(duplicate)).toBe("invalid_request");

    expect(await mediaRow(media.mediaId)).toMatchObject({
      message_id: null,
      state: "active",
    });
  });

  it("rejects a nonexistent media id before any dedupe path with 400", async () => {
    const { a, b } = await acceptedPair(0x38, 0x39);
    const { envelope } = mediaEnvelope(a, b.address);

    const response = await sendEnvelope(a, {
      envelope,
      mediaIds: [b64url(crypto.getRandomValues(new Uint8Array(32)))],
    });
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("invalid_request");
  });

  it("rejects malformed mediaIds shapes with 400", async () => {
    const { a, b } = await acceptedPair(0x3a, 0x3b);
    const cases: unknown[] = [
      "abc",
      [123],
      ["A".repeat(42)],
      ["A".repeat(44)],
      ["!".repeat(43)],
    ];
    for (const mediaIds of cases) {
      const { envelope } = mediaEnvelope(a, b.address);
      const response = await sendEnvelope(a, { envelope, mediaIds });
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("invalid_request");
    }
  });

  it("rejects more than the maximum number of media ids with 400", async () => {
    const { a, b } = await acceptedPair(0x3c, 0x3d);
    const mediaIds = Array.from({ length: 9 }, () =>
      b64url(crypto.getRandomValues(new Uint8Array(32))),
    );
    const { envelope } = mediaEnvelope(a, b.address);

    const response = await sendEnvelope(a, { envelope, mediaIds });
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("invalid_request");
  });

  it("rejects objects owned by another address, or addressed to another recipient, with 400", async () => {
    const { a, b } = await acceptedPair(0x27, 0x28);
    const third = await login(0x29);
    const foreignOwner = await seedMedia(third.address, b.address);
    const foreignRecipient = await seedMedia(a.address, third.address);

    for (const mediaId of [foreignOwner.mediaId, foreignRecipient.mediaId]) {
      const { envelope } = mediaEnvelope(a, b.address);
      const response = await sendEnvelope(a, { envelope, mediaIds: [mediaId] });
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("invalid_request");
      expect(await mediaRow(mediaId)).toMatchObject({ message_id: null });
    }
  });

  it("rejects expired and acked objects with 400", async () => {
    const { a, b } = await acceptedPair(0x2a, 0x2b);
    const expired = await seedMedia(a.address, b.address, {
      expiresAt: Date.now() - 1_000,
    });
    const acked = await seedMedia(a.address, b.address, { state: "acked" });

    for (const mediaId of [expired.mediaId, acked.mediaId]) {
      const { envelope } = mediaEnvelope(a, b.address);
      const response = await sendEnvelope(a, { envelope, mediaIds: [mediaId] });
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("invalid_request");
      expect(await mediaRow(mediaId)).toMatchObject({ message_id: null });
    }
  });

  it("returns 409 for an object already claimed by another message", async () => {
    const { a, b } = await acceptedPair(0x2c, 0x2d);
    const claimed = await seedMedia(a.address, b.address, {
      messageId: "another-message",
    });
    const { envelope } = mediaEnvelope(a, b.address);

    const response = await sendEnvelope(a, {
      envelope,
      mediaIds: [claimed.mediaId],
    });
    expect(response.status).toBe(409);
    expect(await errorCode(response)).toBe("conflict");
    expect(await mediaRow(claimed.mediaId)).toMatchObject({
      message_id: "another-message",
    });
  });

  it("deduplicates a retried envelope: 202 without re-anchoring or re-validating", async () => {
    const { a, b } = await acceptedPair(0x2e, 0x2f);
    const media = await seedMedia(a.address, b.address);
    const { id, envelope } = mediaEnvelope(a, b.address);

    const first = await sendEnvelope(a, {
      envelope,
      mediaIds: [media.mediaId],
    });
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as {
      id: string;
      serverSeq: number;
      receivedAt: number;
    };
    const claimed = await mediaRow(media.mediaId);
    expect(claimed?.message_id).toBe(id);

    const retry = await sendEnvelope(a, {
      envelope,
      mediaIds: [media.mediaId],
    });
    expect(retry.status).toBe(202);
    expect(await retry.json()).toEqual(firstBody);

    const afterRetry = await mediaRow(media.mediaId);
    expect(afterRetry?.expires_at).toBe(claimed?.expires_at);

    // 去重先于 mediaIds 校验：同一信封换一个不存在的 id 仍返回首次结果。
    const skipValidation = await sendEnvelope(a, {
      envelope,
      mediaIds: ["B".repeat(43)],
    });
    expect(skipValidation.status).toBe(202);
    expect(await skipValidation.json()).toEqual(firstBody);
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS count FROM messages WHERE kind = 2").first<{
        count: number;
      }>())?.count,
    ).toBe(1);
  });

  it("requires membership for a media send", async () => {
    const { a, b } = await acceptedPair(0x30, 0x31, { aIsMember: false });
    const media = await seedMedia(a.address, b.address);
    const { envelope } = mediaEnvelope(a, b.address);

    const response = await sendEnvelope(a, {
      envelope,
      mediaIds: [media.mediaId],
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("membership_required");
    expect(await mediaRow(media.mediaId)).toMatchObject({ message_id: null });
  });

  it("checks membership before the relationship gate (membership_required, not forbidden)", async () => {
    const a = await login(0x3e);
    const b = await login(0x3f);
    const media = await seedMedia(a.address, b.address);
    const { envelope } = mediaEnvelope(a, b.address);

    const response = await sendEnvelope(a, {
      envelope,
      mediaIds: [media.mediaId],
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("membership_required");
    expect(await mediaRow(media.mediaId)).toMatchObject({ message_id: null });
  });

  it("rejects a media message without an accepted relationship (403)", async () => {
    const a = await member(0x32);
    const b = await login(0x33);
    const media = await seedMedia(a.address, b.address);
    const { envelope } = mediaEnvelope(a, b.address);

    const response = await sendEnvelope(a, {
      envelope,
      mediaIds: [media.mediaId],
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("forbidden");
    expect(await mediaRow(media.mediaId)).toMatchObject({ message_id: null });
  });

  it("answers 429 when the pair already has a pending request", async () => {
    const a = await member(0x34);
    const b = await login(0x35);
    await sendMessage(a, b.address);
    const media = await seedMedia(a.address, b.address);
    const { envelope } = mediaEnvelope(a, b.address);

    const response = await sendEnvelope(a, {
      envelope,
      mediaIds: [media.mediaId],
    });
    expect(response.status).toBe(429);
    expect(await errorCode(response)).toBe("rate_limited");
    expect(await mediaRow(media.mediaId)).toMatchObject({ message_id: null });
  });

  it("rolls back the whole batch when a claim fails mid-flight", async () => {
    const { a, b } = await acceptedPair(0x36, 0x37);
    const first = await seedMedia(a.address, b.address);
    const second = await seedMedia(a.address, b.address);
    const { envelope } = mediaEnvelope(a, b.address);

    // 模拟校验与认领之间的竞态：消息插入后把第一个对象改成 acked。
    await env.DB.exec(
      `CREATE TRIGGER media_claim_race AFTER INSERT ON messages BEGIN UPDATE media_objects SET state = 'acked' WHERE media_id = '${first.mediaId}'; END`,
    );
    try {
      const response = await sendEnvelope(a, {
        envelope,
        mediaIds: [first.mediaId, second.mediaId],
      });
      expect(response.status).toBe(500);
      expect(await errorCode(response)).toBe("internal");
    } finally {
      await env.DB.exec("DROP TRIGGER media_claim_race");
    }

    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM messages WHERE kind = 2",
        ).first<{ count: number }>()
      )?.count,
    ).toBe(0);
    for (const mediaId of [first.mediaId, second.mediaId]) {
      expect(await mediaRow(mediaId)).toMatchObject({
        message_id: null,
        state: "active",
      });
    }
  });

  it("ignores terminal rows carrying the same message id in the claim guard", async () => {
    const { a, b } = await acceptedPair(0x40, 0x41);
    const { id, envelope } = mediaEnvelope(a, b.address);
    // 同 id 复用的旧消息过期后，行保留且仍带旧 message_id；守卫只应统计 active。
    const stale = await seedMedia(a.address, b.address, {
      state: "expired",
      messageId: id,
      expiresAt: Date.now() - 1_000,
    });
    const fresh = await seedMedia(a.address, b.address);

    const response = await sendEnvelope(a, {
      envelope,
      mediaIds: [fresh.mediaId],
    });
    expect(response.status).toBe(202);
    expect(await mediaRow(fresh.mediaId)).toMatchObject({ message_id: id });
    expect(await mediaRow(stale.mediaId)).toMatchObject({
      message_id: id,
      state: "expired",
    });
  });
});
