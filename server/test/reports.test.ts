/**
 * Stage 1：`POST /v1/report`（地址级举报，requirements §2.5.3/§2.5.5）。
 *
 * 覆盖：access 鉴权、body 校验（category/target 二选一/明文开关）、peer 举报落库与
 * 响应形状（不含 reporter）、messageId 仅 recipient 可报、信封证据写 R2 与 sha256、
 * 明文写入与上限、csam→escalated、分钟/日限流。
 */
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  RATE_LIMIT_DAY_WINDOW_MS,
  REPORT_PLAINTEXT_MAX_BYTES,
  REPORT_RETENTION_MS,
} from "../src/config";
import type { Env } from "../src/config";
import { encodeBytes, encodeMap, encodeText } from "../src/cbor";
import { MAX_ENVELOPE_BYTES } from "../src/messages";
import {
  cleanupExpiredReports,
  cleanupReportEvidenceOrphans,
  handleReport,
} from "../src/reports";
import {
  BASE,
  b64url,
  fromB64url,
  login,
  post,
  sendMessage,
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
    env.DB.prepare("DELETE FROM report_access_log"),
    env.DB.prepare("DELETE FROM reports"),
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

function hashedAddress(address: string): Promise<string> {
  const secret = (env as unknown as Env).REPORT_HASH_SECRET;
  if (secret === undefined) {
    throw new Error("REPORT_HASH_SECRET binding missing");
  }
  return hmacHex(secret, address);
}

async function hmacHex(rawKey: string, message: string): Promise<string> {
  const keyBytes = fromB64url(rawKey);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message),
  );
  let hex = "";
  for (const byte of new Uint8Array(signature)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function reportWithToken(token: string, body: unknown): Promise<Response> {
  return post("/v1/report", body, token);
}

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

interface ReportRow {
  report_id: string;
  category: string;
  reporter_hash: string | null;
  reported_address: string;
  message_id: string | null;
  envelope_sha256: string | null;
  contains_plaintext: number;
  evidence_key: string | null;
  created_at: number;
  status: string;
}

async function reportRow(reportId: string): Promise<ReportRow | null> {
  return env.DB.prepare("SELECT * FROM reports WHERE report_id = ?")
    .bind(reportId)
    .first<ReportRow>();
}

describe("reports schema after 0015", () => {
  it("no longer has the plaintext reporter_address column", async () => {
    const info = await env.DB.prepare("PRAGMA table_info(reports)").all<{
      name: string;
    }>();
    const columns = info.results.map((row) => row.name);
    expect(columns).not.toContain("reporter_address");
    expect(columns).toContain("reporter_hash");
  });
});

describe("POST /v1/report", () => {
  it("requires an access token", async () => {
    const response = await SELF.fetch(`${BASE}/v1/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: { peer: "x" }, category: "spam" }),
    });
    expect(response.status).toBe(401);
    expect(
      (
        await env.DB.prepare("SELECT COUNT(*) AS count FROM reports").first<{
          count: number;
        }>()
      )?.count,
    ).toBe(0);
  });

  it("rejects invalid bodies with 400", async () => {
    const reporter = await login(0x92);
    const peer = await login(0x93);
    const bodies: unknown[] = [
      { category: "spam" }, // 缺 target
      { target: { peer: peer.address }, category: "ads" }, // 非法 category
      { target: { peer: peer.address, messageId: "A".repeat(22) }, category: "spam" }, // 双目标
      { target: {}, category: "spam" },
      { target: { peer: "not-an-address" }, category: "spam" },
      { target: { peer: reporter.address }, category: "spam" }, // 举报自己
      { target: { peer: peer.address }, category: "spam", plaintext: b64url(new Uint8Array(1)) },
      { target: { peer: peer.address }, category: "spam", includePlaintext: false },
      { target: { peer: peer.address }, category: "spam", includePlaintext: true, plaintext: b64url(new Uint8Array(1)) },
      { target: { peer: peer.address, sentAt: Date.now() }, category: "spam" }, // peer 不带 sentAt
      { target: { peer: peer.address, envelope: b64url(new Uint8Array(1)) }, category: "spam" }, // peer 不带 envelope
      { target: { peer: peer.address }, category: "spam", includePlaintext: true }, // 缺 plaintext
      { target: { peer: peer.address }, category: "spam", plaintext: "x", extra: 1 },
    ];
    for (const body of bodies) {
      // 本条只验证 body 校验；清掉分钟计数，避免超过 10 次触发 429。
      await env.DB.prepare("DELETE FROM rate_counters").run();
      const response = await reportWithToken(reporter.accessToken, body);
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("invalid_request");
    }
    expect(
      (
        await env.DB.prepare("SELECT COUNT(*) AS count FROM reports").first<{
          count: number;
        }>()
      )?.count,
    ).toBe(0);
    // 非法目标不产生任何 R2 证据对象。
    expect((await env.MEDIA.list({ prefix: "reports/" })).objects).toEqual([]);
  });

  it("records a peer report and never echoes the reporter address", async () => {
    const reporter = await login(0x94);
    const peer = await login(0x95);
    const response = await reportWithToken(reporter.accessToken, {
      target: { peer: peer.address.toUpperCase() },
      category: "harassment",
    });
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(raw).not.toContain(reporter.address);
    const body = JSON.parse(raw) as { reportId: string; receivedAt: number };
    expect(body.reportId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(Math.abs(body.receivedAt - Date.now())).toBeLessThan(60_000);

    const row = await reportRow(body.reportId);
    expect(row).toMatchObject({
      category: "harassment",
      reporter_hash: await hashedAddress(reporter.address),
      reported_address: peer.address, // 全大写输入规范化为小写
      message_id: null,
      envelope_sha256: null,
      contains_plaintext: 0,
      evidence_key: null,
      status: "received",
    });
    expect(row).not.toHaveProperty("reporter_address");
  });

  it("copies the message envelope to R2 with its sha256", async () => {
    const sender = await login(0x96);
    const recipient = await login(0x97);
    const sent = await sendMessage(sender, recipient.address);
    const envelope = fromB64url(sent.envelope);

    const response = await reportWithToken(recipient.accessToken, {
      target: { messageId: sent.id, sentAt: Date.now() },
      category: "spam",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { reportId: string };

    const row = await reportRow(body.reportId);
    expect(row).toMatchObject({
      reported_address: sender.address,
      message_id: sent.id,
      envelope_sha256: await sha256Hex(envelope),
      evidence_key: `reports/${body.reportId}`,
      status: "received",
    });
    const object = await env.MEDIA.get(`reports/${body.reportId}`);
    expect(object).not.toBeNull();
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(envelope);

    // 发送路径入库时即写入外层信封 sha256。
    const stored = await env.DB.prepare(
      "SELECT envelope_sha256 FROM messages WHERE sender = ? AND id = ?",
    )
      .bind(sender.address, sent.id)
      .first<{ envelope_sha256: string | null }>();
    expect(stored?.envelope_sha256).toBe(await sha256Hex(envelope));
  });

  it("cross-checks optional sentAt against the stored message time", async () => {
    const sender = await login(0xe3);
    const recipient = await login(0xe4);
    const sent = await sendMessage(sender, recipient.address);

    const farAway = await reportWithToken(recipient.accessToken, {
      target: { messageId: sent.id, sentAt: Date.now() - 2 * 24 * 60 * 60 * 1000 },
      category: "spam",
    });
    expect(farAway.status).toBe(400);
    expect(await errorCode(farAway)).toBe("invalid_request");

    for (const sentAt of [1.5, "123", 0, -1]) {
      const response = await reportWithToken(recipient.accessToken, {
        target: { messageId: sent.id, sentAt },
        category: "spam",
      });
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("invalid_request");
    }
  });

  it("rejects a message target the caller did not receive", async () => {
    const sender = await login(0x98);
    const recipient = await login(0x99);
    const third = await login(0x9a);
    const sent = await sendMessage(sender, recipient.address);

    for (const [token] of [
      [sender.accessToken],
      [third.accessToken],
    ] as const) {
      const response = await reportWithToken(token, {
        target: { messageId: sent.id },
        category: "spam",
      });
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("invalid_request");
    }

    const unknown = await reportWithToken(recipient.accessToken, {
      target: { messageId: b64url(crypto.getRandomValues(new Uint8Array(16))) },
      category: "spam",
    });
    expect(unknown.status).toBe(400);
  });

  it("stores optional plaintext and enforces its limit", async () => {
    const sender = await login(0x9b);
    const recipient = await login(0x9c);
    const sent = await sendMessage(sender, recipient.address);
    const plaintext = crypto.getRandomValues(new Uint8Array(32));

    const response = await reportWithToken(recipient.accessToken, {
      target: { messageId: sent.id },
      category: "harassment",
      includePlaintext: true,
      plaintext: b64url(plaintext),
    });
    expect(response.status).toBe(200);
    const { reportId } = (await response.json()) as { reportId: string };
    expect((await reportRow(reportId))?.contains_plaintext).toBe(1);
    const object = await env.MEDIA.get(`reports/${reportId}/plaintext`);
    expect(object).not.toBeNull();
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(plaintext);

    const tooLarge = await reportWithToken(recipient.accessToken, {
      target: { messageId: sent.id },
      category: "harassment",
      includePlaintext: true,
      plaintext: b64url(new Uint8Array(REPORT_PLAINTEXT_MAX_BYTES + 1)),
    });
    expect(tooLarge.status).toBe(400);
    expect(await errorCode(tooLarge)).toBe("invalid_request");

    const badEncoding = await reportWithToken(recipient.accessToken, {
      target: { messageId: sent.id },
      category: "harassment",
      includePlaintext: true,
      plaintext: "!!not-base64url!!",
    });
    expect(badEncoding.status).toBe(400);
  });

  it("escalates csam reports", async () => {
    const reporter = await login(0x9d);
    const peer = await login(0x9e);
    const response = await reportWithToken(reporter.accessToken, {
      target: { peer: peer.address },
      category: "csam",
    });
    expect(response.status).toBe(200);
    const { reportId } = (await response.json()) as { reportId: string };
    expect((await reportRow(reportId))?.status).toBe("escalated");
  });

  it("rate limits the reporter per minute and exempts csam from the daily cap", async () => {
    const reporter = await login(0x9f);
    const peer = await login(0xa1);

    for (let index = 0; index < 10; index += 1) {
      const response = await reportWithToken(reporter.accessToken, {
        target: { peer: peer.address },
        category: "spam",
      });
      expect(response.status).toBe(200);
    }
    const limited = await reportWithToken(reporter.accessToken, {
      target: { peer: peer.address },
      category: "spam",
    });
    expect(limited.status).toBe(429);
    expect(await errorCode(limited)).toBe("rate_limited");

    // 日限：直接预置当天计数到上限（key 为举报人哈希），非 csam → 429，csam 不受日限 → 200。
    await env.DB.prepare("DELETE FROM rate_counters").run();
    const windowStart =
      Math.floor(Date.now() / RATE_LIMIT_DAY_WINDOW_MS) * RATE_LIMIT_DAY_WINDOW_MS;
    await env.DB.prepare(
      `INSERT INTO rate_counters (dimension, key, window_start, count)
       VALUES ('report_sender_day', ?, ?, 50)`,
    )
      .bind(await hashedAddress(reporter.address), windowStart)
      .run();
    const dailyLimited = await reportWithToken(reporter.accessToken, {
      target: { peer: peer.address },
      category: "spam",
    });
    expect(dailyLimited.status).toBe(429);
    const csamAllowed = await reportWithToken(reporter.accessToken, {
      target: { peer: peer.address },
      category: "csam",
    });
    expect(csamAllowed.status).toBe(200);
  });

  it("requires and validates the client envelope for an acked (emptied) message", async () => {
    const sender = await login(0xa2);
    const recipient = await login(0xa3);
    const sent = await sendMessage(sender, recipient.address);
    await env.DB.prepare(
      "UPDATE messages SET envelope = x'' WHERE sender = ? AND id = ?",
    )
      .bind(sender.address, sent.id)
      .run();
    const idBytes = fromB64url(sent.id);
    const originalEnvelope = sent.envelope; // 与自存 envelope_sha256 一致
    const originalBytes = fromB64url(originalEnvelope);

    const missing = await reportWithToken(recipient.accessToken, {
      target: { messageId: sent.id },
      category: "spam",
    });
    expect(missing.status).toBe(400);

    const ok = await reportWithToken(recipient.accessToken, {
      target: { messageId: sent.id, envelope: originalEnvelope },
      category: "spam",
    });
    expect(ok.status).toBe(200);
    const { reportId } = (await ok.json()) as { reportId: string };
    const row = await reportRow(reportId);
    expect(row).toMatchObject({
      envelope_sha256: await sha256Hex(originalBytes),
      evidence_key: `reports/${reportId}`,
    });
    const object = await env.MEDIA.get(`reports/${reportId}`);
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(originalBytes);

    // 改头：id/from/to 任一与自存不符 → 400。
    const headerMismatches = [
      b64url(
        encodeMap([
          ["from", encodeText(sender.address)],
          ["to", encodeText(recipient.address)],
          ["id", encodeBytes(crypto.getRandomValues(new Uint8Array(16)))],
        ]),
      ),
      b64url(
        encodeMap([
          ["from", encodeText(recipient.address)],
          ["to", encodeText(recipient.address)],
          ["id", encodeBytes(idBytes)],
        ]),
      ),
      b64url(
        encodeMap([
          ["from", encodeText(sender.address)],
          ["to", encodeText(sender.address)],
          ["id", encodeBytes(idBytes)],
        ]),
      ),
    ];
    // 改体不改头：头一致但字节不同 → 头校验通过、哈希不一致 → 400。
    const bodyMismatch = b64url(
      encodeMap([
        ["from", encodeText(sender.address)],
        ["to", encodeText(recipient.address)],
        ["id", encodeBytes(idBytes)],
        ["ct", encodeBytes(new Uint8Array(8).fill(0x42))],
      ]),
    );
    const invalid = [
      ...headerMismatches,
      bodyMismatch,
      "!!not-base64url!!",
      b64url(new Uint8Array(MAX_ENVELOPE_BYTES + 1)),
    ];
    for (const badEnvelope of invalid) {
      const response = await reportWithToken(recipient.accessToken, {
        target: { messageId: sent.id, envelope: badEnvelope },
        category: "spam",
      });
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("invalid_request");
    }
  });

  it("rejects the client envelope when the stored hash is missing", async () => {
    const sender = await login(0xae);
    const recipient = await login(0xaf);
    const sent = await sendMessage(sender, recipient.address);
    await env.DB.prepare(
      "UPDATE messages SET envelope = x'', envelope_sha256 = NULL WHERE sender = ? AND id = ?",
    )
      .bind(sender.address, sent.id)
      .run();

    const response = await reportWithToken(recipient.accessToken, {
      target: { messageId: sent.id, envelope: sent.envelope },
      category: "spam",
    });
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("invalid_request");
  });

  it("keeps csam escalation and plaintext on a message report", async () => {
    const sender = await login(0xa4);
    const recipient = await login(0xa5);
    const sent = await sendMessage(sender, recipient.address);
    const response = await reportWithToken(recipient.accessToken, {
      target: { messageId: sent.id },
      category: "csam",
      includePlaintext: true,
      plaintext: b64url(new TextEncoder().encode("evidence")),
    });
    expect(response.status).toBe(200);
    const { reportId } = (await response.json()) as { reportId: string };
    const row = await reportRow(reportId);
    expect(row?.status).toBe("escalated");
    expect(row?.contains_plaintext).toBe(1);
  });

  it("records each report of the same message as an independent row", async () => {
    const sender = await login(0xa6);
    const recipient = await login(0xa7);
    const sent = await sendMessage(sender, recipient.address);

    const first = await reportWithToken(recipient.accessToken, {
      target: { messageId: sent.id },
      category: "spam",
    });
    const second = await reportWithToken(recipient.accessToken, {
      target: { messageId: sent.id },
      category: "harassment",
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstId = ((await first.json()) as { reportId: string }).reportId;
    const secondId = ((await second.json()) as { reportId: string }).reportId;
    expect(firstId).not.toBe(secondId);
    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM reports WHERE message_id = ?",
        )
          .bind(sent.id)
          .first<{ count: number }>()
      )?.count,
    ).toBe(2);
  });

  it("counts invalid requests toward the minute quota", async () => {
    const reporter = await login(0xa8);
    const peer = await login(0xa9);
    for (let index = 0; index < 10; index += 1) {
      const response = await reportWithToken(reporter.accessToken, {
        target: { peer: peer.address },
        category: "invalid",
      });
      expect(response.status).toBe(400);
    }
    const limited = await reportWithToken(reporter.accessToken, {
      target: { peer: peer.address },
      category: "spam",
    });
    expect(limited.status).toBe(429);
  });

  it("treats exactly 24h of sentAt skew as within tolerance", async () => {
    const sender = await login(0xaa);
    const recipient = await login(0xab);
    const sent = await sendMessage(sender, recipient.address);
    const row = await env.DB.prepare(
      "SELECT received_at FROM messages WHERE sender = ? AND id = ?",
    )
      .bind(sender.address, sent.id)
      .first<{ received_at: number }>();
    const receivedAt = row!.received_at;

    const atBoundary = await reportWithToken(recipient.accessToken, {
      target: { messageId: sent.id, sentAt: receivedAt + 24 * 60 * 60 * 1000 },
      category: "spam",
    });
    expect(atBoundary.status).toBe(200);

    const overBoundary = await reportWithToken(recipient.accessToken, {
      target: { messageId: sent.id, sentAt: receivedAt + 24 * 60 * 60 * 1000 + 1 },
      category: "spam",
    });
    expect(overBoundary.status).toBe(400);
  });

  it("cleans orphaned evidence objects only after the grace window", async () => {
    const reporter = await login(0xac);
    const peer = await login(0xad);
    const created = await reportWithToken(reporter.accessToken, {
      target: { peer: peer.address },
      category: "spam",
    });
    const { reportId } = (await created.json()) as { reportId: string };
    await env.MEDIA.put(`reports/${reportId}`, new Uint8Array(8));

    const orphanId = crypto.randomUUID();
    const orphanPlaintextId = crypto.randomUUID();
    await env.MEDIA.put(`reports/${orphanId}`, new Uint8Array(8));
    await env.MEDIA.put(`reports/${orphanPlaintextId}/plaintext`, new Uint8Array(8));

    await cleanupReportEvidenceOrphans(env, Date.now());
    expect(await env.MEDIA.get(`reports/${orphanId}`)).not.toBeNull();
    expect(
      await env.MEDIA.get(`reports/${orphanPlaintextId}/plaintext`),
    ).not.toBeNull();

    await cleanupReportEvidenceOrphans(env, Date.now() + 25 * 60 * 60 * 1000);
    expect(await env.MEDIA.get(`reports/${reportId}`)).not.toBeNull();
    expect(await env.MEDIA.get(`reports/${orphanId}`)).toBeNull();
    expect(
      await env.MEDIA.get(`reports/${orphanPlaintextId}/plaintext`),
    ).toBeNull();
  });
});

describe("reporter address hashing", () => {
  it("stores an HMAC-SHA256 hash of the reporter address", async () => {
    const reporter = await login(0x92);
    const peer = await login(0x93);

    const response = await reportWithToken(reporter.accessToken, {
      target: { peer: peer.address },
      category: "spam",
    });
    expect(response.status).toBe(200);
    const { reportId } = (await response.json()) as { reportId: string };

    const row = await reportRow(reportId);
    expect(row?.reporter_hash).toBe(await hashedAddress(reporter.address));
  });

  it("uses the reporter hash as the rate limit key without persisting the plaintext address", async () => {
    const reporter = await login(0x92);
    const peer = await login(0x93);
    const expectedHash = await hashedAddress(reporter.address);

    const response = await reportWithToken(reporter.accessToken, {
      target: { peer: peer.address },
      category: "spam",
    });
    expect(response.status).toBe(200);

    const rows = await env.DB.prepare(
      `SELECT dimension, key, count FROM rate_counters
        WHERE dimension IN ('report_sender', 'report_sender_day')
        ORDER BY dimension`,
    ).all<{ dimension: string; key: string; count: number }>();
    expect(rows.results).toEqual([
      { dimension: "report_sender", key: expectedHash, count: 1 },
      { dimension: "report_sender_day", key: expectedHash, count: 1 },
    ]);
    const plaintextRows = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM rate_counters WHERE key = ?",
    )
      .bind(reporter.address)
      .first<{ count: number }>();
    expect(plaintextRows?.count).toBe(0);
  });

  it("fails closed when the hash secret is missing", async () => {
    const reporter = await login(0x92);
    const peer = await login(0x93);

    const withoutSecret = new Proxy(env, {
      get(target, prop) {
        if (prop === "REPORT_HASH_SECRET") return undefined;
        return Reflect.get(target, prop, target);
      },
    }) as unknown as Env;

    await expect(
      handleReport(
        new Request(`${BASE}/v1/report`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            target: { peer: peer.address },
            category: "spam",
          }),
        }),
        withoutSecret,
        { address: reporter.address, tokenHash: "test", platform: "ios" },
      ),
    ).rejects.toThrow("REPORT_HASH_SECRET");

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM reports",
    ).first<{ count: number }>();
    expect(count?.count).toBe(0);
  });
});

describe("expired report cleanup", () => {
  it("deletes reports older than 180 days but keeps CSAM and recent rows", async () => {
    const now = Date.now();
    const cutoff = now - REPORT_RETENTION_MS;
    const insert = env.DB.prepare(
      `INSERT INTO reports
         (report_id, category, reporter_hash, reported_address,
          contains_plaintext, evidence_key, created_at, status)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
    );
    await env.DB.batch([
      insert.bind(
        "old-spam",
        "spam",
        "kl1peer",
        1,
        "reports/old-spam",
        cutoff - 60_000,
        "received",
      ),
      insert.bind(
        "old-csam",
        "csam",
        "kl1peer",
        0,
        "reports/old-csam",
        cutoff - 60_000,
        "escalated",
      ),
      insert.bind(
        "recent",
        "spam",
        "kl1peer",
        0,
        "reports/recent",
        now,
        "received",
      ),
      env.DB.prepare(
        `INSERT INTO report_access_log (report_id, actor, action, at)
         VALUES ('old-spam', 'ops', 'view', ?),
                ('old-csam', 'ops', 'view', ?),
                ('recent', 'ops', 'view', ?)`,
      ).bind(now, now, now),
    ]);
    await env.MEDIA.put("reports/old-spam", new Uint8Array(4));
    await env.MEDIA.put("reports/old-spam/plaintext", new Uint8Array(4));
    await env.MEDIA.put("reports/old-csam", new Uint8Array(4));
    await env.MEDIA.put("reports/recent", new Uint8Array(4));

    await cleanupExpiredReports(env, now);

    const ids = await env.DB.prepare(
      "SELECT report_id FROM reports ORDER BY report_id",
    ).all<{ report_id: string }>();
    expect(ids.results.map((row) => row.report_id)).toEqual([
      "old-csam",
      "recent",
    ]);

    const logs = await env.DB.prepare(
      "SELECT report_id FROM report_access_log ORDER BY report_id",
    ).all<{ report_id: string }>();
    expect(logs.results.map((row) => row.report_id)).toEqual([
      "old-csam",
      "recent",
    ]);

    const listed = await env.MEDIA.list({ prefix: "reports/" });
    expect(listed.objects.map((object) => object.key).sort()).toEqual([
      "reports/old-csam",
      "reports/recent",
    ]);
  });
});
