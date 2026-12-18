/**
 * S6 阶段 B：`POST /v1/media` 上传（media-v3 契约，R2_MEDIA_PLAN.md §4.1）。
 *
 * 覆盖：成功字段与 R2 对象、幂等（不重写 R2）、不同 to / 不同 sha → 409、
 * 超限 413、大写 sha 400、缺头 400、非会员 403 / 开关关放行、限流 429、to 非法 400。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  MEDIA_MAX_CIPHERTEXT_BYTES,
  RATE_LIMIT_DAY_WINDOW_MS,
  mediaMembershipEnforcedFor,
  parseClientPlatform,
} from "../src/config";
import type { ClientPlatform, Env } from "../src/config";
import { handleMediaUpload } from "../src/media";
import {
  BASE,
  alignToRateWindow,
  login,
  type Account,
} from "./ws-helpers";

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

function uploadRaw(
  token: string | null,
  body: Uint8Array,
  headers: Record<string, string>,
): Promise<Response> {
  const merged: Record<string, string> = {
    "content-type": "application/octet-stream",
    ...headers,
  };
  if (token !== null) merged.authorization = `Bearer ${token}`;
  return SELF.fetch(`${BASE}/v1/media`, {
    method: "POST",
    headers: merged,
    body,
  });
}

interface UploadBody {
  mediaId: string;
  ciphertextSize: number;
  ciphertextSha256: string;
  acceptedAt: number;
  expiresAt: number;
}

interface ErrorBody {
  error: { code: string };
}

function uploadHeaders(
  uploadId: string,
  sha256: string,
  to: string,
): Record<string, string> {
  return {
    "x-keel-upload-id": uploadId,
    "x-keel-ciphertext-sha256": sha256,
    "x-keel-to": to,
  };
}

describe("POST /v1/media", () => {
  it("stores the ciphertext and returns upload metadata", async () => {
    const uploader = await member(0xd0);
    const recipient = await login(0xd1);
    const body = crypto.getRandomValues(new Uint8Array(128));
    const sha = await sha256Hex(body);

    const response = await uploadRaw(
      uploader.accessToken,
      body,
      uploadHeaders("upload-1", sha, recipient.address),
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as UploadBody;
    expect(payload.mediaId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(payload.ciphertextSize).toBe(body.byteLength);
    expect(payload.ciphertextSha256).toBe(sha);
    expect(payload.acceptedAt).toBeTypeOf("number");
    expect(Math.abs(payload.acceptedAt - Date.now())).toBeLessThan(60_000);
    expect(payload.expiresAt).toBe(payload.acceptedAt + 7 * 24 * 60 * 60 * 1000);

    const object = await env.MEDIA.get(`m/${payload.mediaId}`);
    expect(object).not.toBeNull();
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(body);

    const row = await env.DB.prepare(
      `SELECT owner, recipient, upload_id, ciphertext_size, ciphertext_sha256,
              created_at, state
         FROM media_objects WHERE media_id = ?`,
    )
      .bind(payload.mediaId)
      .first<Record<string, unknown>>();
    expect(row).toMatchObject({
      owner: uploader.address,
      recipient: recipient.address,
      upload_id: "upload-1",
      ciphertext_size: body.byteLength,
      ciphertext_sha256: sha,
      created_at: payload.acceptedAt,
      state: "active",
    });
  });

  it("is idempotent for same uploadId + to + sha and does not rewrite R2", async () => {
    const uploader = await member(0xd2);
    const recipient = await login(0xd3);
    const body = crypto.getRandomValues(new Uint8Array(64));
    const sha = await sha256Hex(body);
    const headers = uploadHeaders("upload-idem", sha, recipient.address);

    const first = await uploadRaw(uploader.accessToken, body, headers);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as UploadBody;

    // 覆盖一个哨兵值：幂等重放不得重写 R2。
    const sentinel = new TextEncoder().encode("sentinel");
    await env.MEDIA.put(`m/${firstBody.mediaId}`, sentinel);

    const second = await uploadRaw(uploader.accessToken, body, headers);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(firstBody);

    const object = await env.MEDIA.get(`m/${firstBody.mediaId}`);
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(sentinel);

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM media_objects WHERE owner = ? AND upload_id = ?",
    )
      .bind(uploader.address, "upload-idem")
      .first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("rejects a reused uploadId with a different recipient or ciphertext", async () => {
    const uploader = await member(0xd4);
    const recipient = await login(0xd5);
    const other = await login(0xd6);
    const body = crypto.getRandomValues(new Uint8Array(32));
    const sha = await sha256Hex(body);

    const first = await uploadRaw(
      uploader.accessToken,
      body,
      uploadHeaders("upload-conflict", sha, recipient.address),
    );
    expect(first.status).toBe(200);

    const differentTo = await uploadRaw(
      uploader.accessToken,
      body,
      uploadHeaders("upload-conflict", sha, other.address),
    );
    expect(differentTo.status).toBe(409);
    expect(((await differentTo.json()) as ErrorBody).error.code).toBe(
      "conflict",
    );

    const otherBody = crypto.getRandomValues(new Uint8Array(32));
    const otherSha = await sha256Hex(otherBody);
    const differentSha = await uploadRaw(
      uploader.accessToken,
      otherBody,
      uploadHeaders("upload-conflict", otherSha, recipient.address),
    );
    expect(differentSha.status).toBe(409);
    expect(((await differentSha.json()) as ErrorBody).error.code).toBe(
      "conflict",
    );
  });

  it("rejects ciphertext over the hard limit with 413", async () => {
    const uploader = await member(0xd7);
    const recipient = await login(0xd8);
    const body = new Uint8Array(MEDIA_MAX_CIPHERTEXT_BYTES + 1);

    const response = await uploadRaw(
      uploader.accessToken,
      body,
      uploadHeaders("upload-too-large", "0".repeat(64), recipient.address),
    );
    expect(response.status).toBe(413);
    expect(((await response.json()) as ErrorBody).error.code).toBe(
      "payload_too_large",
    );
  });

  it("accepts the exact ciphertext size for a 10 MiB plaintext (10,485,944 bytes)", async () => {
    const uploader = await member(0xf3);
    const recipient = await login(0xf4);
    // Custom chunked XChaCha20-Poly1305: 24 B header + 10 chunks × 16 B tag + 10 MiB plaintext.
    const body = new Uint8Array(
      10 * 1024 * 1024 + 24 + 10 * 16,
    );
    const sha = await sha256Hex(body);

    const response = await uploadRaw(
      uploader.accessToken,
      body,
      uploadHeaders("upload-exact-10mib", sha, recipient.address),
    );
    expect(response.status).toBe(200);
    const json = (await response.json()) as UploadBody;
    expect(json.ciphertextSize).toBe(10_485_944);
    expect(json.ciphertextSha256).toBe(sha);
  });

  it("accepts ciphertext exactly at the hard limit (10,616,832 bytes)", async () => {
    expect(MEDIA_MAX_CIPHERTEXT_BYTES).toBe(10_616_832);
    const uploader = await member(0xf5);
    const recipient = await login(0xf6);
    const body = new Uint8Array(MEDIA_MAX_CIPHERTEXT_BYTES);
    const sha = await sha256Hex(body);

    const response = await uploadRaw(
      uploader.accessToken,
      body,
      uploadHeaders("upload-at-cap", sha, recipient.address),
    );
    expect(response.status).toBe(200);
    const json = (await response.json()) as UploadBody;
    expect(json.ciphertextSize).toBe(MEDIA_MAX_CIPHERTEXT_BYTES);
    expect(json.ciphertextSha256).toBe(sha);
  });

  it("rejects uppercase sha256, missing headers, and an invalid recipient", async () => {
    const uploader = await member(0xd9);
    const recipient = await login(0xda);
    const body = crypto.getRandomValues(new Uint8Array(16));
    const sha = await sha256Hex(body);

    const uppercase = await uploadRaw(
      uploader.accessToken,
      body,
      uploadHeaders("upload-sha", sha.toUpperCase(), recipient.address),
    );
    expect(uppercase.status).toBe(400);
    expect(((await uppercase.json()) as ErrorBody).error.code).toBe(
      "invalid_request",
    );

    const missingUploadId = await uploadRaw(uploader.accessToken, body, {
      "x-keel-ciphertext-sha256": sha,
      "x-keel-to": recipient.address,
    });
    expect(missingUploadId.status).toBe(400);

    const badRecipient = await uploadRaw(
      uploader.accessToken,
      body,
      uploadHeaders("upload-bad-to", sha, "notanaddress"),
    );
    expect(badRecipient.status).toBe(400);
    expect(((await badRecipient.json()) as ErrorBody).error.code).toBe(
      "invalid_request",
    );

    const wrongContentType = await SELF.fetch(`${BASE}/v1/media`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${uploader.accessToken}`,
        ...uploadHeaders("upload-ct", sha, recipient.address),
      },
      body,
    });
    expect(wrongContentType.status).toBe(400);
  });

  it("rejects a well-formed sha256 that does not match the body", async () => {
    const uploader = await member(0xe1);
    const recipient = await login(0xe2);
    const body = crypto.getRandomValues(new Uint8Array(24));
    const wrongSha = "a".repeat(64);

    const response = await uploadRaw(
      uploader.accessToken,
      body,
      uploadHeaders("upload-sha-mismatch", wrongSha, recipient.address),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as ErrorBody).error.code).toBe(
      "invalid_request",
    );
  });

  it("rejects a Content-Length that does not match the body (end to end)", async () => {
    const uploader = await member(0xe3);
    const recipient = await login(0xe4);
    const body = crypto.getRandomValues(new Uint8Array(8));
    const sha = await sha256Hex(body);

    const request = new Request(`${BASE}/v1/media`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        authorization: `Bearer ${uploader.accessToken}`,
        "content-length": String(body.byteLength + 4),
        ...uploadHeaders("upload-length", sha, recipient.address),
      },
      body,
    });
    const response = await SELF.fetch(request);
    expect(response.status).toBe(400);
    expect(((await response.json()) as ErrorBody).error.code).toBe(
      "invalid_request",
    );
  });

  it("requires membership when the switch is on (iOS platform)", async () => {
    const nonMember = await login(0xdb);
    const recipient = await login(0xdc);
    const body = crypto.getRandomValues(new Uint8Array(8));
    const sha = await sha256Hex(body);

    const response = await uploadRaw(
      nonMember.accessToken,
      body,
      {
        ...uploadHeaders("upload-member", sha, recipient.address),
        "x-keel-platform": "ios",
      },
    );
    expect(response.status).toBe(403);
    expect(((await response.json()) as ErrorBody).error.code).toBe(
      "membership_required",
    );
  });

  it("lets non-iOS platforms through under MEDIA_MEMBERSHIP_PLATFORMS=ios", async () => {
    const nonMember = await login(0xe7);
    const recipient = await login(0xe8);
    const variants: Array<[string, Record<string, string>]> = [
      ["android", { "x-keel-platform": "android" }],
      ["desktop", { "x-keel-platform": "desktop" }],
      ["missing", {}],
      ["upper+space", { "x-keel-platform": " IOS " }],
      ["comma", { "x-keel-platform": "ios, android" }],
      ["too-long", { "x-keel-platform": "ios-".padEnd(17, "x") }],
    ];
    for (const [label, platformHeaders] of variants) {
      const body = crypto.getRandomValues(new Uint8Array(8));
      const sha = await sha256Hex(body);
      const response = await uploadRaw(
        nonMember.accessToken,
        body,
        {
          ...uploadHeaders(`upload-platform-${label}`, sha, recipient.address),
          ...platformHeaders,
        },
      );
      // 大小写/空白归一后仍是 ios 的那条会被拦下，其余平台/未知值放行。
      expect(response.status, label).toBe(
        label === "upper+space" ? 403 : 200,
      );
      if (response.status === 403) {
        expect(((await response.json()) as ErrorBody).error.code).toBe(
          "membership_required",
        );
      }
    }
  });

  it("treats invalid MEDIA_MEMBERSHIP_PLATFORMS as no platform gated", async () => {
    const nonMember = await login(0xe9);
    const recipient = await login(0xea);
    const body = crypto.getRandomValues(new Uint8Array(8));
    const sha = await sha256Hex(body);

    const invalidEnv = Object.create(env) as Env;
    (invalidEnv as { MEDIA_MEMBERSHIP_PLATFORMS?: string })
      .MEDIA_MEMBERSHIP_PLATFORMS = "ios,playstation";

    const request = new Request(`${BASE}/v1/media`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(body.byteLength),
        "x-keel-platform": "ios",
        ...uploadHeaders("upload-invalid-platforms", sha, recipient.address),
      },
      body,
    });
    const response = await handleMediaUpload(request, invalidEnv, {
      address: nonMember.address,
      tokenHash: "test",
      platform: "ios",
    });
    expect(response.status).toBe(200);
  });

  it("skips the membership check when the switch is off", async () => {
    const nonMember = await login(0xdd);
    const recipient = await login(0xde);
    const body = crypto.getRandomValues(new Uint8Array(8));
    const sha = await sha256Hex(body);

    const relaxedEnv = Object.create(env) as Env;
    (relaxedEnv as { MEDIA_MEMBERSHIP_ENFORCED?: string })
      .MEDIA_MEMBERSHIP_ENFORCED = "false";

    const request = new Request(`${BASE}/v1/media`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(body.byteLength),
        ...uploadHeaders("upload-open", sha, recipient.address),
      },
      body,
    });
    const response = await handleMediaUpload(request, relaxedEnv, {
      address: nonMember.address,
      tokenHash: "test",
      platform: "ios",
    });
    expect(response.status).toBe(200);
    const payload = (await response.json()) as UploadBody;
    expect(payload.ciphertextSha256).toBe(sha);
  });

  it("counts failed uploads toward the rate limit", { timeout: 30_000 }, async () => {
    await alignToRateWindow();
    const uploader = await member(0xe5);
    const recipient = await login(0xe6);
    const body = crypto.getRandomValues(new Uint8Array(16));
    const wrongSha = "b".repeat(64);

    for (let index = 0; index < 30; index += 1) {
      const response = await uploadRaw(
        uploader.accessToken,
        body,
        uploadHeaders(`upload-bad-sha-${index}`, wrongSha, recipient.address),
      );
      expect(response.status).toBe(400);
    }

    const counter = await env.DB.prepare(
      "SELECT count FROM rate_counters WHERE dimension = 'media_upload_sender' AND key = ?",
    )
      .bind(uploader.address)
      .first<{ count: number }>();
    expect(counter?.count).toBe(30);

    const limited = await uploadRaw(
      uploader.accessToken,
      body,
      uploadHeaders("upload-bad-sha-limited", wrongSha, recipient.address),
    );
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as ErrorBody).error.code).toBe(
      "rate_limited",
    );
  });

  it("rate limits uploads to 30 per minute per address", { timeout: 30_000 }, async () => {
    await alignToRateWindow();
    const uploader = await member(0xdf);
    const recipient = await login(0xe0);
    const body = crypto.getRandomValues(new Uint8Array(8));
    const sha = await sha256Hex(body);

    for (let index = 0; index < 30; index += 1) {
      const response = await uploadRaw(
        uploader.accessToken,
        body,
        uploadHeaders(`upload-rate-${index}`, sha, recipient.address),
      );
      expect(response.status).toBe(200);
    }

    const limited = await uploadRaw(
      uploader.accessToken,
      body,
      uploadHeaders("upload-rate-limited", sha, recipient.address),
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).not.toBeNull();
    expect(((await limited.json()) as ErrorBody).error.code).toBe(
      "rate_limited",
    );
  });

  it("rate limits uploads to 100 per day per address", { timeout: 30_000 }, async () => {
    const uploader = await member(0xf1);
    const recipient = await login(0xf2);
    const body = crypto.getRandomValues(new Uint8Array(8));
    const sha = await sha256Hex(body);

    // 30 次/分钟会先于日限触发；这里直接种入当日已用 99 次（等价于跨分钟已传 99 次），
    // 验证第 100 次通过、第 101 次 429。
    const windowStart =
      Math.floor(Date.now() / RATE_LIMIT_DAY_WINDOW_MS) *
      RATE_LIMIT_DAY_WINDOW_MS;
    await env.DB.prepare(
      `INSERT INTO rate_counters (dimension, key, window_start, count)
       VALUES ('media_upload_sender_day', ?, ?, 99)`,
    )
      .bind(uploader.address, windowStart)
      .run();

    const hundredth = await uploadRaw(
      uploader.accessToken,
      body,
      uploadHeaders("upload-day-100", sha, recipient.address),
    );
    expect(hundredth.status).toBe(200);

    const limited = await uploadRaw(
      uploader.accessToken,
      body,
      uploadHeaders("upload-day-101", sha, recipient.address),
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).not.toBeNull();
    expect(((await limited.json()) as ErrorBody).error.code).toBe(
      "rate_limited",
    );

    const counter = await env.DB.prepare(
      `SELECT count FROM rate_counters
        WHERE dimension = 'media_upload_sender_day' AND key = ? AND window_start = ?`,
    )
      .bind(uploader.address, windowStart)
      .first<{ count: number }>();
    expect(counter?.count).toBe(101);
  });
});

describe("platform policy", () => {
  it("parses x-keel-platform leniently but strictly", () => {
    const cases: Array<[string | null, ClientPlatform]> = [
      ["ios", "ios"],
      [" IOS ", "ios"],
      ["android", "android"],
      ["Desktop", "desktop"],
      ["ios,android", "unknown"],
      [null, "unknown"],
      ["", "unknown"],
      ["ipa", "unknown"],
      ["iosxxxxxxxxxxxxxxxx", "unknown"],
    ];
    for (const [raw, expected] of cases) {
      expect(parseClientPlatform(raw)).toBe(expected);
    }
  });

  it("honours the kill switch and platform scopes", () => {
    const on = { MEDIA_MEMBERSHIP_ENFORCED: "true" };
    const off = { MEDIA_MEMBERSHIP_ENFORCED: "false" };
    expect(
      mediaMembershipEnforcedFor(
        { ...on, MEDIA_MEMBERSHIP_PLATFORMS: "ios" },
        "ios",
      ),
    ).toBe(true);
    expect(
      mediaMembershipEnforcedFor(
        { ...on, MEDIA_MEMBERSHIP_PLATFORMS: "ios" },
        "android",
      ),
    ).toBe(false);
    expect(
      mediaMembershipEnforcedFor(
        { ...on, MEDIA_MEMBERSHIP_PLATFORMS: "ios" },
        "unknown",
      ),
    ).toBe(false);
    expect(
      mediaMembershipEnforcedFor(
        { ...on, MEDIA_MEMBERSHIP_PLATFORMS: "all" },
        "unknown",
      ),
    ).toBe(true);
    expect(
      mediaMembershipEnforcedFor(
        { ...on, MEDIA_MEMBERSHIP_PLATFORMS: "ios, android" },
        "android",
      ),
    ).toBe(true);
    expect(
      mediaMembershipEnforcedFor(
        { ...off, MEDIA_MEMBERSHIP_PLATFORMS: "all" },
        "ios",
      ),
    ).toBe(false);
    expect(
      mediaMembershipEnforcedFor(
        { ...on, MEDIA_MEMBERSHIP_PLATFORMS: "" },
        "ios",
      ),
    ).toBe(false);
    expect(
      mediaMembershipEnforcedFor(
        { ...on, MEDIA_MEMBERSHIP_PLATFORMS: "ios," },
        "ios",
      ),
    ).toBe(false);
    expect(
      mediaMembershipEnforcedFor(
        { ...on, MEDIA_MEMBERSHIP_PLATFORMS: "all,ios" },
        "ios",
      ),
    ).toBe(false);
    expect(
      mediaMembershipEnforcedFor(
        { ...on, MEDIA_MEMBERSHIP_PLATFORMS: "ios,,android" },
        "ios",
      ),
    ).toBe(false);
    expect(mediaMembershipEnforcedFor({ ...on }, "ios")).toBe(false);
  });
});
