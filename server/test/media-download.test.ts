/**
 * S6 阶段 C：`GET /m/{key}?exp=&kid=&sig=`（media-v3 §4.3）。
 *
 * 覆盖：200 字节与头部、Range 206 切片、If-None-Match/ETag 304、篡改 sig/过期 exp/
 * 未知 kid → 404、acked tombstone → 404、expired tombstone → 410、不存在 → 404。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { base64UrlEncode } from "../src/encoding";
import { signMediaPath } from "../src/media-sign";
import { BASE } from "./ws-helpers";

/** 与 vitest.config.ts 注入的 MEDIA_URL_SIGNING_KEY 相同（字节 0..31）。 */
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

interface Seed {
  mediaId: string;
  body: Uint8Array;
  sha: string;
}

async function seedMedia(): Promise<Seed> {
  const mediaId = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const body = crypto.getRandomValues(new Uint8Array(64));
  const sha = await sha256Hex(body);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO media_objects
       (media_id, owner, upload_id, ciphertext_size, ciphertext_sha256,
        created_at, expires_at, message_id, recipient, state)
     VALUES (?, 'owner-test', 'seed', ?, ?, ?, ?, NULL, 'recipient-test', 'active')`,
  )
    .bind(mediaId, body.byteLength, sha, now, now + 7 * 24 * 60 * 60 * 1000)
    .run();
  await env.MEDIA.put(`m/${mediaId}`, body);
  return { mediaId, body, sha };
}

async function signedUrl(
  mediaId: string,
  options: { exp?: number; kid?: string; sig?: string } = {},
): Promise<string> {
  const exp = options.exp ?? Date.now() + 60 * 60 * 1000;
  const kid = options.kid ?? KEY_KID;
  const sig = options.sig ?? (await signMediaPath(KEY_BYTES, mediaId, exp));
  return `${BASE}/m/${mediaId}?exp=${exp}&kid=${kid}&sig=${sig}`;
}

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

describe("GET /m/{key}", () => {
  it("serves the ciphertext with the required headers", async () => {
    const seed = await seedMedia();

    const response = await SELF.fetch(await signedUrl(seed.mediaId));
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(seed.body);
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-length")).toBe(
      String(seed.body.byteLength),
    );
    expect(response.headers.get("etag")).toBe(`"${seed.sha}"`);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
  });

  it("answers a single Range with 206 and the exact slice", async () => {
    const seed = await seedMedia();

    const response = await SELF.fetch(await signedUrl(seed.mediaId), {
      headers: { range: "bytes=2-5" },
    });
    expect(response.status).toBe(206);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      seed.body.slice(2, 6),
    );
    expect(response.headers.get("content-range")).toBe(
      `bytes 2-5/${seed.body.byteLength}`,
    );
    expect(response.headers.get("content-length")).toBe("4");
  });

  it("handles open-ended, suffix, malformed, and multi-range requests per parseRange", async () => {
    const seed = await seedMedia();
    const size = seed.body.byteLength;
    const url = await signedUrl(seed.mediaId);

    // bytes=a- → 从 a 到末尾
    const openEnded = await SELF.fetch(url, {
      headers: { range: "bytes=2-" },
    });
    expect(openEnded.status).toBe(206);
    expect(new Uint8Array(await openEnded.arrayBuffer())).toEqual(
      seed.body.slice(2),
    );
    expect(openEnded.headers.get("content-range")).toBe(
      `bytes 2-${size - 1}/${size}`,
    );

    // bytes=-n → 末尾 n 字节
    const suffix = await SELF.fetch(url, { headers: { range: "bytes=-5" } });
    expect(suffix.status).toBe(206);
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(
      seed.body.slice(-5),
    );
    expect(suffix.headers.get("content-range")).toBe(
      `bytes ${size - 5}-${size - 1}/${size}`,
    );

    // 非法与多区间：现有 parseRange 返回 null，按整对象 200 返回。
    for (const range of ["bytes=abc", "bytes=0-1,4-5"]) {
      const response = await SELF.fetch(url, { headers: { range } });
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(seed.body);
      expect(response.headers.get("content-range")).toBeNull();
    }
  });

  it("sets referrer-policy and nosniff on 200, 206, and 304", async () => {
    const seed = await seedMedia();
    const url = await signedUrl(seed.mediaId);
    const responses = [
      await SELF.fetch(url),
      await SELF.fetch(url, { headers: { range: "bytes=0-1" } }),
      await SELF.fetch(url, { headers: { "if-none-match": `"${seed.sha}"` } }),
    ];
    expect(responses.map((response) => response.status)).toEqual([
      200, 206, 304,
    ]);
    for (const response of responses) {
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("answers If-None-Match with 304", async () => {
    const seed = await seedMedia();

    const response = await SELF.fetch(await signedUrl(seed.mediaId), {
      headers: { "if-none-match": `"${seed.sha}"` },
    });
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe(`"${seed.sha}"`);
    expect(await response.text()).toBe("");
  });

  it("returns 404 for tampered sig, expired exp, and unknown kid", async () => {
    const seed = await seedMedia();
    const exp = Date.now() + 60 * 60 * 1000;
    const sig = await signMediaPath(KEY_BYTES, seed.mediaId, exp);
    // 改首字符（完全有效位）；末字符有 4 个 padding 位，改动可能解码成同一字节串。
    const tampered = `${sig.startsWith("A") ? "B" : "A"}${sig.slice(1)}`;

    // 签名对过去的 exp 也合法：覆盖「验签通过、exp 已过 → 404」。
    const pastExp = Date.now() - 1_000;
    const pastSig = await signMediaPath(KEY_BYTES, seed.mediaId, pastExp);

    const cases = [
      `${BASE}/m/${seed.mediaId}?exp=${exp}&kid=${KEY_KID}&sig=${tampered}`,
      `${BASE}/m/${seed.mediaId}?exp=${pastExp}&kid=${KEY_KID}&sig=${pastSig}`,
      `${BASE}/m/${seed.mediaId}?exp=${exp}&kid=unknownkid1&sig=${sig}`,
      await signedUrl("C".repeat(43)),
    ];
    for (const url of cases) {
      const response = await SELF.fetch(url);
      expect(response.status).toBe(404);
      expect(await errorCode(response)).toBe("not_found");
    }
  });

  it("maps tombstones: acked -> 404, expired -> 410", async () => {
    const now = Date.now();
    const acked = await seedMedia();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO media_tombstones (media_id, state, acked_at, expires_at, updated_at)
         VALUES (?, 'acked', ?, ?, ?)`,
      ).bind(acked.mediaId, now, now, now),
      env.DB.prepare("DELETE FROM media_objects WHERE media_id = ?").bind(
        acked.mediaId,
      ),
    ]);
    const ackedResponse = await SELF.fetch(await signedUrl(acked.mediaId));
    expect(ackedResponse.status).toBe(404);
    expect(await errorCode(ackedResponse)).toBe("not_found");

    const expired = await seedMedia();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO media_tombstones (media_id, state, acked_at, expires_at, updated_at)
         VALUES (?, 'expired', NULL, ?, ?)`,
      ).bind(expired.mediaId, now, now),
      env.DB.prepare("DELETE FROM media_objects WHERE media_id = ?").bind(
        expired.mediaId,
      ),
    ]);
    const expiredResponse = await SELF.fetch(await signedUrl(expired.mediaId));
    expect(expiredResponse.status).toBe(410);
    expect(await errorCode(expiredResponse)).toBe("media_expired");
  });

  it("returns 410 at read time when an active row has expired (no cron)", async () => {
    const seed = await seedMedia();
    await env.DB.prepare(
      "UPDATE media_objects SET expires_at = ? WHERE media_id = ?",
    )
      .bind(Date.now() - 1_000, seed.mediaId)
      .run();

    const response = await SELF.fetch(await signedUrl(seed.mediaId));
    expect(response.status).toBe(410);
    expect(await errorCode(response)).toBe("media_expired");

    const row = await env.DB.prepare(
      "SELECT state FROM media_objects WHERE media_id = ?",
    )
      .bind(seed.mediaId)
      .first<{ state: string }>();
    expect(row?.state).toBe("active");
  });

  it("treats expires_at == now as expired at read time", async () => {
    const seed = await seedMedia();
    await env.DB.prepare(
      "UPDATE media_objects SET expires_at = ? WHERE media_id = ?",
    )
      .bind(Date.now(), seed.mediaId)
      .run();

    const response = await SELF.fetch(await signedUrl(seed.mediaId));
    expect(response.status).toBe(410);
    expect(await errorCode(response)).toBe("media_expired");
  });

  it("returns 410 when D1 marks the row expired without a tombstone (M12)", async () => {
    const seed = await seedMedia();
    await env.DB.prepare(
      "UPDATE media_objects SET state = 'expired' WHERE media_id = ?",
    )
      .bind(seed.mediaId)
      .run();

    const response = await SELF.fetch(await signedUrl(seed.mediaId));
    expect(response.status).toBe(410);
    expect(await errorCode(response)).toBe("media_expired");
  });
});
