/**
 * S6 阶段 C：`POST /v1/media/ack`（media-v3 §4.4）。
 *
 * 覆盖：owner/recipient ack → 行删、tombstone acked、R2 对象消失、下载 404；
 * 第三方静默忽略（对象仍在）；重复 ack 幂等；已 expired 不回落为 acked。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { base64UrlEncode } from "../src/encoding";
import { signMediaPath } from "../src/media-sign";
import { BASE, login, post, type Account } from "./ws-helpers";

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
): Promise<{ mediaId: string; expiresAt: number }> {
  const mediaId = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const body = crypto.getRandomValues(new Uint8Array(32));
  const sha = await sha256Hex(body);
  const now = Date.now();
  const expiresAt = now + 7 * 24 * 60 * 60 * 1000;
  await env.DB.prepare(
    `INSERT INTO media_objects
       (media_id, owner, upload_id, ciphertext_size, ciphertext_sha256,
        created_at, expires_at, message_id, recipient, state)
     VALUES (?, ?, 'seed', ?, ?, ?, ?, NULL, ?, 'active')`,
  )
    .bind(mediaId, owner, body.byteLength, sha, now, expiresAt, recipient)
    .run();
  await env.MEDIA.put(`m/${mediaId}`, body);
  return { mediaId, expiresAt };
}

async function ack(
  token: string,
  ids: string[],
): Promise<{ status: number; acked: string[] }> {
  const response = await post("/v1/media/ack", { ids }, token);
  const body = (await response.json()) as { acked: string[] };
  return { status: response.status, acked: body.acked };
}

async function tombstone(
  mediaId: string,
): Promise<{ state: string; expires_at: number; acked_at: number | null } | null> {
  return await env.DB.prepare(
    "SELECT state, expires_at, acked_at FROM media_tombstones WHERE media_id = ?",
  )
    .bind(mediaId)
    .first<{ state: string; expires_at: number; acked_at: number | null }>();
}

async function signedDownloadStatus(mediaId: string): Promise<number> {
  const exp = Date.now() + 60 * 60 * 1000;
  const sig = await signMediaPath(KEY_BYTES, mediaId, exp);
  const response = await SELF.fetch(
    `${BASE}/m/${mediaId}?exp=${exp}&kid=${KEY_KID}&sig=${sig}`,
  );
  return response.status;
}

describe("POST /v1/media/ack", () => {
  it("acks as owner: row deleted, tombstone acked, R2 gone, download 404", async () => {
    const owner = await login(0xa0);
    const recipient = await login(0xa1);
    const seed = await seedMedia(owner.address, recipient.address);

    const result = await ack(owner.accessToken, [seed.mediaId]);
    expect(result.status).toBe(200);
    expect(result.acked).toEqual([seed.mediaId]);

    const row = await env.DB.prepare(
      "SELECT 1 AS found FROM media_objects WHERE media_id = ?",
    )
      .bind(seed.mediaId)
      .first();
    expect(row).toBeNull();
    expect(await tombstone(seed.mediaId)).toMatchObject({
      state: "acked",
      expires_at: seed.expiresAt,
    });
    expect(await env.MEDIA.get(`m/${seed.mediaId}`)).toBeNull();
    expect(await signedDownloadStatus(seed.mediaId)).toBe(404);
  });

  it("acks as recipient", async () => {
    const owner = await login(0xa2);
    const recipient = await login(0xa3);
    const seed = await seedMedia(owner.address, recipient.address);

    const result = await ack(recipient.accessToken, [seed.mediaId]);
    expect(result.status).toBe(200);
    expect(result.acked).toEqual([seed.mediaId]);
    expect((await tombstone(seed.mediaId))?.state).toBe("acked");
    expect(await env.MEDIA.get(`m/${seed.mediaId}`)).toBeNull();
  });

  it("silently ignores a third party and keeps the object", async () => {
    const owner = await login(0xa4);
    const recipient = await login(0xa5);
    const third = await login(0xa6);
    const seed = await seedMedia(owner.address, recipient.address);

    const result = await ack(third.accessToken, [seed.mediaId]);
    expect(result.status).toBe(200);
    expect(result.acked).toEqual([]);

    const row = await env.DB.prepare(
      "SELECT state FROM media_objects WHERE media_id = ?",
    )
      .bind(seed.mediaId)
      .first<{ state: string }>();
    expect(row?.state).toBe("active");
    expect(await env.MEDIA.get(`m/${seed.mediaId}`)).not.toBeNull();
    expect(await tombstone(seed.mediaId)).toBeNull();
  });

  it("is idempotent on repeats", async () => {
    const owner = await login(0xa7);
    const recipient = await login(0xa8);
    const seed = await seedMedia(owner.address, recipient.address);

    expect((await ack(owner.accessToken, [seed.mediaId])).acked).toEqual([
      seed.mediaId,
    ]);
    const again = await ack(owner.accessToken, [seed.mediaId]);
    expect(again.status).toBe(200);
    // 行已删：重复 ack 不再命中，返回空（不对第三方泄露已 ack 的 id）。
    expect(again.acked).toEqual([]);
    expect((await tombstone(seed.mediaId))?.state).toBe("acked");
  });

  it("does not turn an expired tombstone back into acked", async () => {
    const owner = await login(0xa9);
    const recipient = await login(0xaa);
    const seed = await seedMedia(owner.address, recipient.address);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO media_tombstones (media_id, state, acked_at, expires_at, updated_at)
       VALUES (?, 'expired', NULL, ?, ?)`,
    )
      .bind(seed.mediaId, seed.expiresAt + 7 * 24 * 60 * 60 * 1000, now)
      .run();

    const result = await ack(owner.accessToken, [seed.mediaId]);
    expect(result.status).toBe(200);
    expect(result.acked).toEqual([]);
    expect((await tombstone(seed.mediaId))?.state).toBe("expired");
  });

  it("does not ack a row already marked expired without a tombstone", async () => {
    const owner = await login(0xac);
    const recipient = await login(0xad);
    const seed = await seedMedia(owner.address, recipient.address);
    await env.DB.prepare(
      "UPDATE media_objects SET state = 'expired' WHERE media_id = ?",
    )
      .bind(seed.mediaId)
      .run();

    const result = await ack(owner.accessToken, [seed.mediaId]);
    expect(result.status).toBe(200);
    expect(result.acked).toEqual([]);

    const row = await env.DB.prepare(
      "SELECT state FROM media_objects WHERE media_id = ?",
    )
      .bind(seed.mediaId)
      .first<{ state: string }>();
    expect(row?.state).toBe("expired");
    expect(await tombstone(seed.mediaId)).toBeNull();
    expect(await env.MEDIA.get(`m/${seed.mediaId}`)).not.toBeNull();
  });

  it("validates the id list", async () => {
    const owner: Account = await login(0xab);

    const tooMany = await post(
      "/v1/media/ack",
      { ids: Array.from({ length: 201 }, () => "A".repeat(43)) },
      owner.accessToken,
    );
    expect(tooMany.status).toBe(400);

    const badId = await post("/v1/media/ack", { ids: ["short"] }, owner.accessToken);
    expect(badId.status).toBe(400);

    const notArray = await post(
      "/v1/media/ack",
      { ids: "nope" },
      owner.accessToken,
    );
    expect(notArray.status).toBe(400);
  });
});
