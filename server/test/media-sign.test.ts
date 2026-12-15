/**
 * S6 阶段 C：`POST /v1/media/{mediaId}/sign`（media-v3 §4.2）。
 *
 * 覆盖：固定 HMAC/kid 向量；owner 与 recipient 均可签；第三方与不存在返回完全相同的
 * 404（仅 requestId 不同）；state=expired → 410 `media_expired`。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  handleMediaSign,
  mediaKeyId,
  signMediaPath,
  timingSafeEqual,
} from "../src/media-sign";
import type { Env } from "../src/config";
import { base64UrlEncode } from "../src/encoding";
import { errorResponse } from "../src/errors";
import { BASE, login } from "./ws-helpers";

/** 测试签名 key（vitest.config.ts 注入的 MEDIA_URL_SIGNING_KEY 同一值：字节 0..31）。 */
const KEY_BYTES = new Uint8Array(Array.from({ length: 32 }, (_, index) => index));
const KEY_KID = "Yw3NKWbEM2Y";
const VECTOR_MEDIA_ID = "A".repeat(43);
const VECTOR_EXP = 1_700_000_000_000;
const VECTOR_SIG = "l_1Xmj33oGjLckCYYDPNxtKTgZiKqKZLSmj0hDlzX1M";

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

/** 登录（sign 不判会员，无需授予 memberships）。 */

async function seedMedia(
  owner: string,
  recipient: string,
  state = "active",
): Promise<{ mediaId: string; body: Uint8Array; sha: string }> {
  const mediaId = base64UrlEncode(
    crypto.getRandomValues(new Uint8Array(32)),
  );
  const body = crypto.getRandomValues(new Uint8Array(64));
  const sha = await sha256Hex(body);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO media_objects
       (media_id, owner, upload_id, ciphertext_size, ciphertext_sha256,
        created_at, expires_at, message_id, recipient, state)
     VALUES (?, ?, 'seed', ?, ?, ?, ?, NULL, ?, ?)`,
  )
    .bind(
      mediaId,
      owner,
      body.byteLength,
      sha,
      now,
      now + 7 * 24 * 60 * 60 * 1000,
      recipient,
      state,
    )
    .run();
  await env.MEDIA.put(`m/${mediaId}`, body);
  return { mediaId, body, sha };
}

async function sign(
  mediaId: string,
  token: string,
): Promise<Response> {
  return SELF.fetch(`${BASE}/v1/media/${mediaId}/sign`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
}

function withoutRequestId(body: unknown): Record<string, unknown> {
  const copy = structuredClone(body) as {
    error: { requestId?: string } & Record<string, unknown>;
  };
  delete copy.error.requestId;
  return copy as unknown as Record<string, unknown>;
}

describe("media URL signing", () => {
  it("matches the fixed HMAC/kid vector", async () => {
    expect(await mediaKeyId(KEY_BYTES)).toBe(KEY_KID);
    expect(await signMediaPath(KEY_BYTES, VECTOR_MEDIA_ID, VECTOR_EXP)).toBe(
      VECTOR_SIG,
    );
    expect(
      timingSafeEqual(
        new TextEncoder().encode(VECTOR_SIG),
        new TextEncoder().encode(VECTOR_SIG),
      ),
    ).toBe(true);
    expect(
      timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])),
    ).toBe(false);
  });

  it("signs for both owner and recipient", async () => {
    const owner = await login(0xf0);
    const recipient = await login(0xf1);
    const { mediaId } = await seedMedia(owner.address, recipient.address);

    for (const account of [owner, recipient]) {
      const response = await sign(mediaId, account.accessToken);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { url: string; expiresAt: number };
      expect(body.expiresAt).toBeGreaterThan(Date.now() + 59 * 60 * 1000);
      expect(body.expiresAt).toBeLessThanOrEqual(Date.now() + 61 * 60 * 1000);

      const url = new URL(body.url);
      expect(url.origin).toBe(BASE);
      expect(url.pathname).toBe(`/m/${mediaId}`);
      expect(url.searchParams.get("exp")).toBe(String(body.expiresAt));
      expect(url.searchParams.get("kid")).toBe(KEY_KID);
      expect(url.searchParams.get("sig")).toBe(
        await signMediaPath(KEY_BYTES, mediaId, body.expiresAt),
      );
    }
  });

  it("signs for a non-member owner (sign has no membership gate)", async () => {
    const owner = await login(0xf7);
    const recipient = await login(0xf8);
    const { mediaId } = await seedMedia(owner.address, recipient.address);

    const membership = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM memberships WHERE address = ?",
    )
      .bind(owner.address)
      .first<{ count: number }>();
    expect(membership?.count).toBe(0);

    const response = await sign(mediaId, owner.accessToken);
    expect(response.status).toBe(200);
  });

  it("returns 410 at read time when an active row has expired (no cron) and does not write", async () => {
    const owner = await login(0xf9);
    const recipient = await login(0xfa);
    const third = await login(0xfb);
    const { mediaId } = await seedMedia(owner.address, recipient.address);
    await env.DB.prepare(
      "UPDATE media_objects SET expires_at = ? WHERE media_id = ?",
    )
      .bind(Date.now() - 1_000, mediaId)
      .run();

    expect((await sign(mediaId, owner.accessToken)).status).toBe(410);
    expect((await sign(mediaId, recipient.accessToken)).status).toBe(410);
    expect((await sign(mediaId, third.accessToken)).status).toBe(404);

    // 读时判定不写库：状态仍是 active，等 cron 处理。
    const row = await env.DB.prepare(
      "SELECT state FROM media_objects WHERE media_id = ?",
    )
      .bind(mediaId)
      .first<{ state: string }>();
    expect(row?.state).toBe("active");
  });

  it("treats expires_at == now as expired at read time", async () => {
    const owner = await login(0xfc);
    const recipient = await login(0xfd);
    const { mediaId } = await seedMedia(owner.address, recipient.address);
    await env.DB.prepare(
      "UPDATE media_objects SET expires_at = ? WHERE media_id = ?",
    )
      .bind(Date.now(), mediaId)
      .run();

    const response = await sign(mediaId, owner.accessToken);
    expect(response.status).toBe(410);
    expect(
      ((await response.json()) as { error: { code: string } }).error.code,
    ).toBe("media_expired");
  });

  it("returns an identical 404 for a third party and a missing media", async () => {
    const owner = await login(0xf2);
    const recipient = await login(0xf3);
    const third = await login(0xf4);
    const { mediaId } = await seedMedia(owner.address, recipient.address);

    const forbidden = await sign(mediaId, third.accessToken);
    const missing = await sign("B".repeat(43), third.accessToken);

    expect(forbidden.status).toBe(404);
    expect(missing.status).toBe(404);
    const forbiddenBody = await forbidden.json();
    const missingBody = await missing.json();
    expect(withoutRequestId(forbiddenBody)).toEqual(
      withoutRequestId(missingBody),
    );
    expect(
      (forbiddenBody as { error: { code: string } }).error.code,
    ).toBe("not_found");
  });

  it("returns 410 media_expired for an expired row", async () => {
    const owner = await login(0xf5);
    const recipient = await login(0xf6);
    const { mediaId } = await seedMedia(owner.address, recipient.address, "expired");

    const response = await sign(mediaId, owner.accessToken);
    expect(response.status).toBe(410);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "media_expired",
    );
  });

  it("fails closed with 500 when the signing key is missing or not 32 bytes", async () => {
    const owner = await login(0xe1);
    const recipient = await login(0xe2);
    const { mediaId } = await seedMedia(owner.address, recipient.address);
    const invalidKeys: Array<string | undefined> = [
      undefined,
      "",
      "!!not-base64url!!",
      base64UrlEncode(new Uint8Array(31)),
      base64UrlEncode(new Uint8Array(33)),
    ];

    for (const key of invalidKeys) {
      const relaxedEnv = Object.create(env) as Env & {
        MEDIA_URL_SIGNING_KEY?: string;
        MEDIA_URL_SIGNING_KEY_NEXT?: string;
      };
      relaxedEnv.MEDIA_URL_SIGNING_KEY = key;
      relaxedEnv.MEDIA_URL_SIGNING_KEY_NEXT = undefined;
      const request = new Request(`${BASE}/v1/media/${mediaId}/sign`, {
        method: "POST",
      });
      let response: Response;
      try {
        response = await handleMediaSign(mediaId, request, relaxedEnv, {
          address: owner.address,
          tokenHash: "test",
          platform: "ios",
        });
      } catch (error) {
        // 与 Worker 顶层一致：未知异常统一映射 500 internal。
        response = errorResponse(error, "test-request-id");
      }
      expect(response.status).toBe(500);
      expect(
        ((await response.json()) as { error: { code: string } }).error.code,
      ).toBe("internal");
    }
  });
});
