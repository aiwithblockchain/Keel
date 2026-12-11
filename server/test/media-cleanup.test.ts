/**
 * S6 阶段 D：媒体 cron 清理（R2_MEDIA_PLAN.md §5，主 PM 拍板 B）。
 *
 * 覆盖：过期 → tombstone expired + 行保留 state='expired' + R2 删除；sign owner 410 /
 * 非 owner 404；下载 410；tombstone 到期 → 行与 tombstone 都删；过期后同 uploadId
 * 重传 → 原子换新 mediaId、旧 tombstone 保留。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { MEDIA_TOMBSTONE_EXTRA_MS } from "../src/config";
import { base64UrlEncode } from "../src/encoding";
import { cleanupExpiredMedia, purgeMediaTombstones } from "../src/media-cleanup";
import { signMediaPath } from "../src/media-sign";
import { BASE, login, type Account } from "./ws-helpers";

const KEY_BYTES = new Uint8Array(Array.from({ length: 32 }, (_, index) => index));
const KEY_KID = "Yw3NKWbEM2Y";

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

async function seedMedia(
  owner: string,
  recipient: string,
  expiresAt: number,
): Promise<{ mediaId: string; body: Uint8Array }> {
  const mediaId = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const body = crypto.getRandomValues(new Uint8Array(32));
  const sha = await sha256Hex(body);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO media_objects
       (media_id, owner, upload_id, ciphertext_size, ciphertext_sha256,
        created_at, expires_at, message_id, recipient, state)
     VALUES (?, ?, 'seed', ?, ?, ?, ?, NULL, ?, 'active')`,
  )
    .bind(mediaId, owner, body.byteLength, sha, now, expiresAt, recipient)
    .run();
  await env.MEDIA.put(`m/${mediaId}`, body);
  return { mediaId, body };
}

async function signStatus(mediaId: string, token: string): Promise<number> {
  const response = await SELF.fetch(`${BASE}/v1/media/${mediaId}/sign`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  return response.status;
}

async function downloadStatus(mediaId: string): Promise<number> {
  const exp = Date.now() + 60 * 60 * 1000;
  const sig = await signMediaPath(KEY_BYTES, mediaId, exp);
  const response = await SELF.fetch(
    `${BASE}/m/${mediaId}?exp=${exp}&kid=${KEY_KID}&sig=${sig}`,
  );
  return response.status;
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

describe("media cron cleanup", () => {
  it("expires media: tombstone expired, row retained, R2 deleted; sign 410/404; download 410", async () => {
    const owner = await login(0xb0);
    const recipient = await login(0xb1);
    const third = await login(0xb2);
    const now = Date.now();
    const seed = await seedMedia(owner.address, recipient.address, now - 1_000);

    await cleanupExpiredMedia(env, now);

    expect(await env.MEDIA.get(`m/${seed.mediaId}`)).toBeNull();
    const row = await env.DB.prepare(
      "SELECT state, expires_at FROM media_objects WHERE media_id = ?",
    )
      .bind(seed.mediaId)
      .first<{ state: string; expires_at: number }>();
    expect(row).toMatchObject({ state: "expired", expires_at: now - 1_000 });

    const tomb = await env.DB.prepare(
      "SELECT state, acked_at, expires_at FROM media_tombstones WHERE media_id = ?",
    )
      .bind(seed.mediaId)
      .first<{ state: string; acked_at: number | null; expires_at: number }>();
    expect(tomb).toMatchObject({
      state: "expired",
      acked_at: null,
      expires_at: now - 1_000 + MEDIA_TOMBSTONE_EXTRA_MS,
    });

    expect(await signStatus(seed.mediaId, owner.accessToken)).toBe(410);
    expect(await signStatus(seed.mediaId, third.accessToken)).toBe(404);
    expect(await downloadStatus(seed.mediaId)).toBe(410);
  });

  it("purges tombstone and retained row once the tombstone expires", async () => {
    const owner = await login(0xb3);
    const recipient = await login(0xb4);
    const now = Date.now();
    const seed = await seedMedia(owner.address, recipient.address, now - 1_000);

    await cleanupExpiredMedia(env, now);
    await env.DB.prepare(
      "UPDATE media_tombstones SET expires_at = ? WHERE media_id = ?",
    )
      .bind(now - 1, seed.mediaId)
      .run();

    await purgeMediaTombstones(env, now);

    expect(
      await env.DB.prepare("SELECT 1 FROM media_tombstones WHERE media_id = ?")
        .bind(seed.mediaId)
        .first(),
    ).toBeNull();
    expect(
      await env.DB.prepare("SELECT 1 FROM media_objects WHERE media_id = ?")
        .bind(seed.mediaId)
        .first(),
    ).toBeNull();
    expect(await signStatus(seed.mediaId, owner.accessToken)).toBe(404);
  });

  it("replaces the mediaId atomically when re-uploading after expiry", async () => {
    const uploader = await member(0xb5);
    const recipient = await login(0xb6);
    const body = crypto.getRandomValues(new Uint8Array(48));
    const sha = await sha256Hex(body);
    const headers = {
      "x-keel-upload-id": "retry-1",
      "x-keel-ciphertext-sha256": sha,
      "x-keel-to": recipient.address,
    };

    const first = await uploadRaw(uploader.accessToken, body, headers);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { mediaId: string; expiresAt: number };

    const now = Date.now();
    await env.DB.prepare(
      "UPDATE media_objects SET expires_at = ? WHERE media_id = ?",
    )
      .bind(now - 1_000, firstBody.mediaId)
      .run();
    await cleanupExpiredMedia(env, now);

    const second = await uploadRaw(uploader.accessToken, body, headers);
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { mediaId: string; expiresAt: number };
    expect(secondBody.mediaId).not.toBe(firstBody.mediaId);
    expect(secondBody.expiresAt).toBeGreaterThan(now);

    const row = await env.DB.prepare(
      "SELECT media_id, state, expires_at FROM media_objects WHERE owner = ? AND upload_id = ?",
    )
      .bind(uploader.address, "retry-1")
      .first<{ media_id: string; state: string; expires_at: number }>();
    expect(row).toMatchObject({
      media_id: secondBody.mediaId,
      state: "active",
    });
    expect(row!.expires_at).toBeGreaterThan(now);

    // 旧 mediaId 的 R2 对象已删、tombstone 保留；新对象立即可取。
    expect(await env.MEDIA.get(`m/${firstBody.mediaId}`)).toBeNull();
    const oldTomb = await env.DB.prepare(
      "SELECT state FROM media_tombstones WHERE media_id = ?",
    )
      .bind(firstBody.mediaId)
      .first<{ state: string }>();
    expect(oldTomb?.state).toBe("expired");
    expect(await env.MEDIA.get(`m/${secondBody.mediaId}`)).not.toBeNull();
  });
});
