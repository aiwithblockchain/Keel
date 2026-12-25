/**
 * Stage 2：账号删除（G3，契约 account-report-v1 §2.2/§2.3）。
 *
 * 覆盖：challenge purpose 绑定；`POST /v1/account/delete` 的 access 鉴权、body/nonce/sig
 * 校验、跨用途/过期/已消费/错钥匙/错地址拒绝；受理与幂等（同 nonce、任意 pending，
 * 均不复用/不作废 challenge）；worker 逐表删除范围（保留最小 reports、
 * address_enforcement 与任务行）、R2 媒体/头像、失败退避重试、
 * 30 天 done/failed 回执清理与 active 不按龄失败。
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ACCOUNT_DELETE_RECEIPT_RETENTION_MS,
} from "../src/config";
import {
  accountDeleteSigningBytes,
  handleAccountDelete,
} from "../src/account-delete";
import { deriveAddress } from "../src/address";
import { loginSigningBytes } from "../src/auth";
import { runAccountDeletionJobs } from "../src/account-delete-worker";
import type { Env } from "../src/config";
import { sha256Hex } from "../src/tokens";
import {
  BASE,
  b64url,
  fromB64url,
  login,
  post,
  sendMessage,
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
    env.DB.prepare("DELETE FROM deletion_jobs"),
    env.DB.prepare("DELETE FROM reports"),
    env.DB.prepare("DELETE FROM address_enforcement"),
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
    env.DB.prepare("DELETE FROM challenges"),
    env.DB.prepare("DELETE FROM refresh_rotations"),
    env.DB.prepare("DELETE FROM refresh_tokens"),
    env.DB.prepare("DELETE FROM access_tokens"),
    env.DB.prepare("DELETE FROM accounts"),
  ]);
  const listed = await env.MEDIA.list();
  await Promise.all(listed.objects.map((object) => env.MEDIA.delete(object.key)));
});

interface DeleteChallenge {
  challengeId: string;
  challenge: string;
  expiresAt: number;
  purpose: string;
}

async function deleteChallengeFor(account: Account): Promise<DeleteChallenge> {
  const response = await post("/v1/auth/challenge", {
    pk: b64url(account.pk),
    purpose: "delete",
  });
  expect(response.status).toBe(200);
  return (await response.json()) as DeleteChallenge;
}

function signDelete(
  account: Account,
  challenge: string,
  nonce: Uint8Array,
): string {
  return b64url(
    secp256k1.sign(
      accountDeleteSigningBytes({
        publicKey: account.pk,
        challenge: fromB64url(challenge),
        nonce,
      }),
      account.priv,
    ),
  );
}

function submitDelete(
  token: string,
  body: unknown,
): Promise<Response> {
  return post("/v1/account/delete", body, token);
}

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})*$/.test(hex)) throw new Error(`bad hex: ${hex.slice(0, 16)}`);
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** 固定私钥登录（向量私钥非 seed 形式，不能走 login(seed)）。 */
async function loginWithPriv(priv: Uint8Array): Promise<Account> {
  const pk = secp256k1.getPublicKey(priv, true);
  const address = deriveAddress(pk);
  const challenge = await post("/v1/auth/challenge", { pk: b64url(pk) });
  expect(challenge.status).toBe(200);
  const issued = (await challenge.json()) as {
    challengeId: string;
    challenge: string;
    iat: number;
    purpose: string;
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
  const verify = await post("/v1/auth/verify", { challengeId: issued.challengeId, sig });
  expect(verify.status).toBe(200);
  const tokens = (await verify.json()) as { accessToken: string };
  return { priv, pk, address, accessToken: tokens.accessToken };
}

interface G3VectorFile {
  vectors: Array<{
    name: string;
    inputs: {
      private_key_hex: string;
      public_key_hex: string;
      challenge_hex: string;
      nonce_hex: string;
      nonce_base64url: string;
    };
    expected: {
      signing_bytes_hex: string;
      signature_hex: string;
      signature_base64url: string;
    };
  }>;
  rejections: Array<{ name: string; signature_hex: string }>;
}

/** 架构师固定向量（docs/contract/vectors/account-delete-g3.json，经 vitest 注入）。
 * 缺文件必须报错，不静默跳过。 */
function loadG3Vectors(): G3VectorFile {
  const raw = env.CONTRACT_VECTORS;
  if (raw === undefined || raw === "") {
    throw new Error("CONTRACT_VECTORS binding missing");
  }
  const all = JSON.parse(raw) as Record<string, unknown>;
  const file = all["account-delete-g3.json"] as G3VectorFile | undefined;
  if (file === undefined) {
    throw new Error("account-delete-g3.json vector missing from CONTRACT_VECTORS");
  }
  return file;
}

async function challengeRow(
  challengeId: string,
): Promise<{ consumed_at: number | null; purpose: string } | null> {
  return env.DB.prepare(
    "SELECT consumed_at, purpose FROM challenges WHERE challenge_id = ?",
  )
    .bind(challengeId)
    .first<{ consumed_at: number | null; purpose: string }>();
}

interface JobRow {
  task_id: string;
  address: string;
  nonce: string | null;
  status: string;
  accepted_at: number;
  completed_at: number | null;
  attempts: number;
  last_error: string | null;
  lease_until: number | null;
  lease_owner: string | null;
}

async function callDeleteHandler(
  token: string,
  address: string,
  body: unknown,
  targetEnv: Env = env,
): Promise<Response> {
  return handleAccountDelete(
    new Request(`${BASE}/v1/account/delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    targetEnv,
    { address, tokenHash: token, platform: "ios" },
  );
}

async function jobRow(taskId: string): Promise<JobRow | null> {
  return env.DB.prepare("SELECT * FROM deletion_jobs WHERE task_id = ?")
    .bind(taskId)
    .first<JobRow>();
}

async function count(sql: string, ...args: unknown[]): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`)
    .bind(...args)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function insertJob(
  address: string,
  options: { status?: string; acceptedAt?: number; nonce?: string | null } = {},
): Promise<string> {
  const taskId = crypto.randomUUID();
  const acceptedAt = options.acceptedAt ?? Date.now();
  await env.DB.prepare(
    `INSERT INTO deletion_jobs
       (task_id, address, nonce, status, accepted_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      taskId,
      address,
      options.nonce ?? null,
      options.status ?? "pending",
      acceptedAt,
      acceptedAt,
      acceptedAt,
    )
    .run();
  return taskId;
}

describe("challenge purpose", () => {
  it("defaults to login and stores delete when asked", async () => {
    const account = await login(0xa1);
    const loginChallenge = await post("/v1/auth/challenge", {
      pk: b64url(account.pk),
    });
    expect(loginChallenge.status).toBe(200);
    expect(
      ((await loginChallenge.json()) as DeleteChallenge).purpose,
    ).toBe("login");

    const deleteChallenge = await deleteChallengeFor(account);
    expect(deleteChallenge.purpose).toBe("delete");
    expect(
      (await challengeRow(deleteChallenge.challengeId))?.purpose,
    ).toBe("delete");
  });

  it("rejects unknown purposes", async () => {
    const account = await login(0xa2);
    const response = await post("/v1/auth/challenge", {
      pk: b64url(account.pk),
      purpose: "reboot",
    });
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("invalid_request");
  });
});

describe("POST /v1/account/delete", () => {
  it("requires an access token", async () => {
    const response = await SELF.fetch(`${BASE}/v1/account/delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(401);
  });

  it("rejects malformed bodies with invalid_request", async () => {
    const account = await login(0xa3);
    const issued = await deleteChallengeFor(account);
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const sig = signDelete(account, issued.challenge, nonce);

    const cases: Array<Record<string, unknown>> = [
      {},
      { challengeId: issued.challengeId, nonce: b64url(nonce) },
      { challengeId: issued.challengeId, sig },
      { nonce: b64url(nonce), sig },
      { challengeId: "", nonce: b64url(nonce), sig },
      {
        challengeId: issued.challengeId,
        nonce: b64url(crypto.getRandomValues(new Uint8Array(15))),
        sig,
      },
      {
        challengeId: issued.challengeId,
        nonce: b64url(crypto.getRandomValues(new Uint8Array(33))),
        sig,
      },
      {
        challengeId: issued.challengeId,
        nonce: "not base64url!",
        sig,
      },
      {
        challengeId: issued.challengeId,
        nonce: b64url(nonce),
        sig: b64url(crypto.getRandomValues(new Uint8Array(63))),
      },
      {
        // DER 形态约 70B：长度非 64 → body 校验 400，不进入验签。
        challengeId: issued.challengeId,
        nonce: b64url(nonce),
        sig: b64url(
          Uint8Array.from([
            0x30, 0x44, 0x02, 0x20, ...crypto.getRandomValues(new Uint8Array(32)),
            0x02, 0x20, ...crypto.getRandomValues(new Uint8Array(32)),
          ]),
        ),
      },
      { challengeId: issued.challengeId, nonce: b64url(nonce), sig, extra: 1 },
    ];
    for (const body of cases) {
      // 每个用例独立计限流，避免 10 次/分钟把后续用例打成 429。
      await env.DB.prepare("DELETE FROM rate_counters").run();
      const response = await submitDelete(account.accessToken, body);
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("invalid_request");
    }
  });

  it("rejects a delete-purpose challenge at the login verify endpoint", async () => {
    const account = await login(0xa4);
    const issued = await deleteChallengeFor(account);
    const sig = b64url(
      secp256k1.sign(
        accountDeleteSigningBytes({
          publicKey: account.pk,
          challenge: fromB64url(issued.challenge),
          nonce: crypto.getRandomValues(new Uint8Array(16)),
        }),
        account.priv,
      ),
    );

    const response = await post("/v1/auth/verify", {
      challengeId: issued.challengeId,
      sig,
    });
    expect(response.status).toBe(401);
    expect(await challengeRow(issued.challengeId)).not.toBeNull();
  });

  it("matches the G3 fixed vector and the endpoint accepts its signature", async () => {
    const file = loadG3Vectors();
    const vector = file.vectors[0]!;
    const priv = hexToBytes(vector.inputs.private_key_hex);
    const pk = hexToBytes(vector.inputs.public_key_hex);
    const challenge = hexToBytes(vector.inputs.challenge_hex);
    const nonce = hexToBytes(vector.inputs.nonce_hex);

    expect(bytesToHex(secp256k1.getPublicKey(priv, true))).toBe(
      vector.inputs.public_key_hex,
    );
    const signingBytes = accountDeleteSigningBytes({ publicKey: pk, challenge, nonce });
    expect(bytesToHex(signingBytes)).toBe(vector.expected.signing_bytes_hex);
    // noble 默认 RFC6979 确定性签名，可直接与向量比对。
    const sig = secp256k1.sign(signingBytes, priv);
    expect(bytesToHex(sig)).toBe(vector.expected.signature_hex);
    expect(b64url(sig)).toBe(vector.expected.signature_base64url);

    // 落一条与向量一致的 delete 挑战，验证端点原样受理该签名。
    const account = await loginWithPriv(priv);
    const challengeId = crypto.randomUUID();
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO challenges
         (challenge_id, pk, challenge, address, purpose, issued_at, iat, expires_at)
       VALUES (?, ?, ?, ?, 'delete', ?, ?, ?)`,
    )
      .bind(
        challengeId,
        b64url(pk),
        b64url(challenge),
        account.address,
        now,
        Math.floor(now / 1000),
        now + 300_000,
      )
      .run();

    const response = await submitDelete(account.accessToken, {
      challengeId,
      nonce: vector.inputs.nonce_base64url,
      sig: vector.expected.signature_base64url,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { taskId: string };
    expect((await jobRow(body.taskId))?.status).toBe("pending");
    expect((await challengeRow(challengeId))?.consumed_at).not.toBeNull();
  });

  it("rejects the G3 rejection vectors at the correct layer", async () => {
    const file = loadG3Vectors();
    const priv = hexToBytes(file.vectors[0]!.inputs.private_key_hex);
    const account = await loginWithPriv(priv);

    for (const rejection of file.rejections) {
      // 每条独立计限流，避免 10 次/分钟互相干扰。
      await env.DB.prepare("DELETE FROM rate_counters").run();
      const sigBytes = hexToBytes(rejection.signature_hex);
      const issued = await deleteChallengeFor(account);
      const nonce = crypto.getRandomValues(new Uint8Array(16));
      const response = await submitDelete(account.accessToken, {
        challengeId: issued.challengeId,
        nonce: b64url(nonce),
        sig: b64url(sigBytes),
      });
      if (rejection.name === "der_encoded_70b") {
        // 长度非 64B 的 DER 在 body 校验层被拒（400），尚未进入验签、不消费挑战。
        expect(sigBytes.length).toBe(70);
        expect(response.status).toBe(400);
        expect(await errorCode(response)).toBe("invalid_request");
        expect((await challengeRow(issued.challengeId))?.consumed_at).toBeNull();
      } else {
        // 64B 结构无效签名：验签失败 401，按既有语义挑战已原子消费。
        expect(sigBytes.length).toBe(64);
        expect(response.status).toBe(401);
        expect((await challengeRow(issued.challengeId))?.consumed_at).not.toBeNull();
      }
    }
    expect(await count("deletion_jobs")).toBe(0);
  });

  it("rejects a login-purpose challenge", async () => {
    const account = await login(0xa4);
    const challenge = await post("/v1/auth/challenge", {
      pk: b64url(account.pk),
    });
    expect(challenge.status).toBe(200);
    const issued = (await challenge.json()) as DeleteChallenge;
    const nonce = crypto.getRandomValues(new Uint8Array(16));

    const response = await submitDelete(account.accessToken, {
      challengeId: issued.challengeId,
      nonce: b64url(nonce),
      sig: signDelete(account, issued.challenge, nonce),
    });
    expect(response.status).toBe(401);
    expect((await challengeRow(issued.challengeId))?.consumed_at).toBeNull();
  });

  it("rejects expired and already-consumed challenges without creating a job", async () => {
    const account = await login(0xa5);

    const expired = await deleteChallengeFor(account);
    await env.DB.prepare("UPDATE challenges SET expires_at = ? WHERE challenge_id = ?")
      .bind(Date.now() - 1, expired.challengeId)
      .run();
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    let response = await submitDelete(account.accessToken, {
      challengeId: expired.challengeId,
      nonce: b64url(nonce),
      sig: signDelete(account, expired.challenge, nonce),
    });
    expect(response.status).toBe(401);

    const consumed = await deleteChallengeFor(account);
    await env.DB.prepare(
      "UPDATE challenges SET consumed_at = ? WHERE challenge_id = ?",
    )
      .bind(Date.now(), consumed.challengeId)
      .run();
    response = await submitDelete(account.accessToken, {
      challengeId: consumed.challengeId,
      nonce: b64url(nonce),
      sig: signDelete(account, consumed.challenge, nonce),
    });
    expect(response.status).toBe(401);

    expect(await count("deletion_jobs")).toBe(0);
  });

  it("rejects a signature made with another key and consumes the challenge", async () => {
    const account = await login(0xa6);
    const other = await login(0xa7);
    const issued = await deleteChallengeFor(account);
    const nonce = crypto.getRandomValues(new Uint8Array(16));

    const response = await submitDelete(account.accessToken, {
      challengeId: issued.challengeId,
      nonce: b64url(nonce),
      sig: signDelete(other, issued.challenge, nonce),
    });
    expect(response.status).toBe(401);
    expect((await challengeRow(issued.challengeId))?.consumed_at).not.toBeNull();
    expect(await count("deletion_jobs")).toBe(0);
  });

  it("rejects a challenge issued for another address without consuming it", async () => {
    const account = await login(0xa8);
    const other = await login(0xa9);
    const issued = await deleteChallengeFor(other);
    const nonce = crypto.getRandomValues(new Uint8Array(16));

    const response = await submitDelete(account.accessToken, {
      challengeId: issued.challengeId,
      nonce: b64url(nonce),
      sig: signDelete(other, issued.challenge, nonce),
    });
    expect(response.status).toBe(401);
    expect((await challengeRow(issued.challengeId))?.consumed_at).toBeNull();
    expect(await count("deletion_jobs")).toBe(0);
  });

  it("accepts a valid signature, consumes the challenge and stores a pending job", async () => {
    const account = await login(0xae);
    const issued = await deleteChallengeFor(account);
    const nonce = crypto.getRandomValues(new Uint8Array(32));

    const response = await submitDelete(account.accessToken, {
      challengeId: issued.challengeId,
      nonce: b64url(nonce),
      sig: signDelete(account, issued.challenge, nonce),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      taskId: string;
      acceptedAt: number;
      alreadyAccepted?: boolean;
      nonce?: string;
    };
    // 首次受理省略 `alreadyAccepted`，只有幂等命中才带 true；首次响应含规范化 nonce。
    expect(body.alreadyAccepted).toBeUndefined();
    expect(body.acceptedAt).toBeGreaterThan(0);
    expect(body.nonce).toBe(b64url(nonce));
    // 受理后立即吊销鉴权面（access/refresh/challenges），旧 WS 4409 走 sessionReplaced。
    expect(await count("access_tokens WHERE address = ?", account.address)).toBe(0);
    expect(await count("refresh_tokens WHERE address = ?", account.address)).toBe(0);
    expect(await count("challenges WHERE address = ?", account.address)).toBe(0);

    const job = await jobRow(body.taskId);
    expect(job).not.toBeNull();
    expect(job!.address).toBe(account.address);
    expect(job!.nonce).toBe(b64url(nonce));
    expect(job!.status).toBe("pending");
    expect(job!.accepted_at).toBe(body.acceptedAt);
    expect(job!.attempts).toBe(0);

    expect((await challengeRow(issued.challengeId))?.consumed_at).not.toBeNull();
  });

  it("returns the same task for a replayed nonce without consuming the new challenge", async () => {
    const account = await login(0xaf);
    const nonce = crypto.getRandomValues(new Uint8Array(24));
    const first = await deleteChallengeFor(account);
    const second = await deleteChallengeFor(account);
    const accepted = await submitDelete(account.accessToken, {
      challengeId: first.challengeId,
      nonce: b64url(nonce),
      sig: signDelete(account, first.challenge, nonce),
    });
    expect(accepted.status).toBe(200);
    const acceptedBody = (await accepted.json()) as {
      taskId: string;
      acceptedAt: number;
      nonce: string;
    };
    expect(acceptedBody.nonce).toBe(b64url(nonce));

    // 受理后旧 access 已被吊销且新 HTTP 请求被 active 拦截；模拟并发在途请求
    // 已通过鉴权、在首次任务落库后才进入 handler 的幂等命中路径。
    const replay = await callDeleteHandler(account.accessToken, account.address, {
      challengeId: second.challengeId,
      nonce: b64url(nonce),
      sig: signDelete(account, second.challenge, nonce),
    });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as {
      taskId: string;
      acceptedAt: number;
      alreadyAccepted: boolean;
      nonce: string;
    };
    expect(replayBody.alreadyAccepted).toBe(true);
    expect(replayBody.taskId).toBe(acceptedBody.taskId);
    expect(replayBody.acceptedAt).toBe(acceptedBody.acceptedAt);
    expect(replayBody.nonce).toBe(b64url(nonce));
    // 幂等命中不消费当前 challenge；随后受理路径统一吊销全部 challenges。
    expect(await challengeRow(second.challengeId)).toBeNull();
    expect(await count("challenges WHERE address = ?", account.address)).toBe(0);
    expect(await count("deletion_jobs")).toBe(1);
  });

  it("returns the pending task for a different nonce while one is pending", async () => {
    const account = await login(0xb0);
    const issued = await deleteChallengeFor(account);
    const pendingNonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const taskId = await insertJob(account.address, { nonce: pendingNonce });

    const nonce = crypto.getRandomValues(new Uint8Array(20));
    const response = await callDeleteHandler(account.accessToken, account.address, {
      challengeId: issued.challengeId,
      nonce: b64url(nonce),
      sig: signDelete(account, issued.challenge, nonce),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      taskId: string;
      alreadyAccepted: boolean;
      nonce: string;
    };
    expect(body.alreadyAccepted).toBe(true);
    expect(body.taskId).toBe(taskId);
    expect(body.nonce).toBe(pendingNonce);
    // 幂等命中不消费当前 challenge；随后受理路径统一吊销全部 challenges。
    expect(await challengeRow(issued.challengeId)).toBeNull();
    expect(await count("challenges WHERE address = ?", account.address)).toBe(0);
    expect(await count("deletion_jobs")).toBe(1);
  });

  it("treats a running job as active for idempotency", async () => {
    const account = await login(0xbc);
    const issued = await deleteChallengeFor(account);
    const runningNonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const taskId = await insertJob(account.address, {
      status: "running",
      nonce: runningNonce,
    });
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const response = await callDeleteHandler(account.accessToken, account.address, {
      challengeId: issued.challengeId,
      nonce: b64url(nonce),
      sig: signDelete(account, issued.challenge, nonce),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      taskId: string;
      alreadyAccepted: boolean;
      nonce: string;
    };
    expect(body.alreadyAccepted).toBe(true);
    expect(body.taskId).toBe(taskId);
    expect(body.nonce).toBe(runningNonce);
    expect(await count("deletion_jobs")).toBe(1);
  });

  it("creates a new task when a done job exists (rebuild after deletion)", async () => {
    const account = await login(0xb7);
    const doneTask = await insertJob(account.address, {
      status: "done",
      acceptedAt: Date.now() - 1000,
    });

    const issued = await deleteChallengeFor(account);
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const response = await submitDelete(account.accessToken, {
      challengeId: issued.challengeId,
      nonce: b64url(nonce),
      sig: signDelete(account, issued.challenge, nonce),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      taskId: string;
      alreadyAccepted?: boolean;
    };
    expect(body.alreadyAccepted).toBeUndefined();
    expect(body.taskId).not.toBe(doneTask);
    expect((await challengeRow(issued.challengeId))?.consumed_at).not.toBeNull();
    expect(await count("deletion_jobs")).toBe(2);
    expect((await jobRow(doneTask))?.status).toBe("done");
    expect((await jobRow(body.taskId))?.status).toBe("pending");
  });

  it("creates a new task when a failed job exists", async () => {
    const account = await login(0xb8);
    const failedTask = await insertJob(account.address, {
      status: "failed",
      acceptedAt: Date.now() - 1000,
    });

    const issued = await deleteChallengeFor(account);
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const response = await submitDelete(account.accessToken, {
      challengeId: issued.challengeId,
      nonce: b64url(nonce),
      sig: signDelete(account, issued.challenge, nonce),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { taskId: string };
    expect(body.taskId).not.toBe(failedTask);
    expect(await count("deletion_jobs")).toBe(2);
    expect((await jobRow(failedTask))?.status).toBe("failed");
    expect((await jobRow(body.taskId))?.status).toBe("pending");
  });
});

/** 让测试 env 的 R2.delete 抛错（其余绑定走原型链沿用真实实现）。 */
function failingMediaEnv(): Env {
  const media = Object.create(env.MEDIA) as R2Bucket;
  Object.defineProperty(media, "list", {
    value: (options?: R2ListOptions) => env.MEDIA.list(options),
  });
  Object.defineProperty(media, "delete", {
    value: async () => {
      throw new Error("r2 boom");
    },
  });
  return Object.create(env, {
    MEDIA: { value: media, enumerable: true },
  }) as Env;
}

function failingMailboxEnv(): Env {
  // 原生 DurableObjectNamespace 方法带品牌校验，克隆对象上调用会 Illegal invocation；
  // 顶号路径只用 idFromName/get，这里给纯函数替身，让 get 稳定抛错。
  const mailbox = {
    idFromName: (name: string) => env.MAILBOX.idFromName(name),
    get: () => {
      throw new Error("hub boom");
    },
  };
  return Object.create(env, {
    MAILBOX: { value: mailbox, enumerable: true },
  }) as Env;
}

describe("runAccountDeletionJobs", () => {
  it("deletes all account data, keeps minimal reports, enforcement and the job receipt", async () => {
    const target = await login(0xb1);
    const peer = await login(0xb2);
    const stranger = await login(0xb3);
    const bystander = await login(0xb4);
    const unrelated = await login(0xb5);
    const now = Date.now();

    // 目标地址的目录附属数据。
    const avatarKey = `avatars/${target.address}.png`;
    await env.MEDIA.put(avatarKey, new Uint8Array([1, 2, 3]));
    await env.DB.prepare("UPDATE accounts SET avatar_key = ? WHERE address = ?")
      .bind(avatarKey, target.address)
      .run();
    await env.DB.prepare(
      "INSERT INTO memberships (address, until, tier, source, updated_at) VALUES (?, ?, 'plus', 'test', ?)",
    )
      .bind(target.address, now + 86_400_000, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO devices (device_id, address, created_at, last_seen_at) VALUES ('dev-a', ?, ?, ?), ('dev-b', ?, ?, ?)",
    )
      .bind(target.address, now, now, peer.address, now, now)
      .run();

    // StoreKit：账号的 token 映射与交易账本随账号删除；通知行无地址、保留。
    const targetToken = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO app_account_tokens (token, address, created_at) VALUES (?, ?, ?)",
    )
      .bind(targetToken, target.address, now)
      .run();
    await env.DB.prepare(
      `INSERT INTO app_store_transactions
         (transaction_id, original_transaction_id, address, product_id, environment,
          purchase_date, expires_date, raw_sha256, updated_at)
       VALUES ('tx-delete', 'orig-delete', ?, 'keel.membership.annual',
               'Production', ?, ?, ?, ?)`,
    )
      .bind(target.address, now, now + 86_400_000, "d".repeat(64), now)
      .run();
    await env.DB.prepare(
      `INSERT INTO app_store_renewal_state
         (original_transaction_id, address, auto_renew, auto_renew_signed_date,
          auto_renew_product_id, auto_renew_product_signed_date, updated_at)
       VALUES ('orig-delete', ?, 1, ?, 'keel.membership.quarterly', ?, ?),
              ('orig-keep', ?, 0, ?, 'keel.membership.annual', ?, ?)`,
    )
      .bind(
        target.address,
        now,
        now,
        now,
        peer.address,
        now,
        now,
        now,
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO app_store_notifications
         (notification_id, notification_type, signed_date, environment, received_at, status)
       VALUES ('notif-retained', 'DID_RENEW', ?, 'Production', ?, 'processed')`,
    )
      .bind(now, now)
      .run();

    // 消息：目标发出 1 条、收到 1 条；另有一对无关账号的消息。
    const outgoing = await sendMessage(target, peer.address);
    const incoming = await sendMessage(stranger, target.address);
    const untouched = await sendMessage(bystander, unrelated.address);
    // v13 S18：accepted 基础关系与双向 blocks 均须随账号删除彻底清理。
    await env.DB.prepare(
      `UPDATE requests SET state = 'accepted', accepted_at = ?
        WHERE from_address = ? AND to_address = ?`,
    )
      .bind(now, target.address, peer.address)
      .run();
    await env.DB.prepare(
      `INSERT INTO message_receipts (sender, id, status, updated_at, retain_until)
       VALUES (?, ?, 'delivered', ?, ?), (?, ?, 'delivered', ?, ?)`,
    )
      .bind(
        target.address,
        crypto.randomUUID(),
        now,
        now + 86_400_000,
        stranger.address,
        incoming.id,
        now,
        now + 86_400_000,
      )
      .run();

    // 媒体：目标拥有 2 个、作为 recipient 1 个；含 tombstone 与 R2 对象。
    const mediaIds = ["media-a", "media-b", "media-c"];
    for (const [index, mediaId] of mediaIds.entries()) {
      const owner = index === 2 ? peer.address : target.address;
      const recipient = index === 2 ? target.address : peer.address;
      await env.DB.prepare(
        `INSERT INTO media_objects
           (media_id, owner, upload_id, ciphertext_size, ciphertext_sha256,
            created_at, expires_at, message_id, recipient, state)
         VALUES (?, ?, ?, 3, ?, ?, ?, NULL, ?, 'active')`,
      )
        .bind(
          mediaId,
          owner,
          `upload-${mediaId}`,
          0,
          now,
          now + 86_400_000,
          recipient,
        )
        .run();
      await env.MEDIA.put(`m/${mediaId}`, new Uint8Array([9]));
    }
    await env.DB.prepare(
      "INSERT INTO media_tombstones (media_id, state, acked_at, expires_at, updated_at) VALUES ('media-a', 'acked', ?, ?, ?)",
    )
      .bind(now, now + 86_400_000, now)
      .run();

    // 关系、限流、鉴权附属数据。
    await env.DB.prepare(
      "INSERT INTO blocks (blocker, blocked, blocked_at) VALUES (?, ?, ?), (?, ?, ?)",
    )
      .bind(target.address, peer.address, now, peer.address, target.address, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO rate_counters (dimension, key, window_start, count) VALUES ('message_sender', ?, 0, 1), ('auth_challenge', ?, 0, 1), ('message_sender', ?, 0, 1)",
    )
      .bind(
        target.address,
        `198.51.100.7|${target.address}`,
        peer.address,
      )
      .run();
    await env.DB.prepare(
      "INSERT INTO challenges (challenge_id, pk, purpose, issued_at, expires_at, challenge, address) VALUES (?, 'x', 'login', ?, ?, 'y', ?)",
    )
      .bind(crypto.randomUUID(), now, now + 60_000, target.address)
      .run();
    const family = await env.DB.prepare(
      "SELECT family_id FROM refresh_tokens WHERE address = ? LIMIT 1",
    )
      .bind(target.address)
      .first<{ family_id: string }>();
    expect(family).not.toBeNull();
    await env.DB.prepare(
      `INSERT INTO refresh_rotations (old_hash, family_id, idem_until)
       VALUES (?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), family!.family_id, now + 30_000)
      .run();

    // 最小化举报计数行与处置行必须保留（无内容证据）。
    const reportId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO reports
         (report_id, category, reporter_hash, reported_address, created_at)
       VALUES (?, 'spam', 'hash-fixture', ?, ?)`,
    )
      .bind(reportId, peer.address, now)
      .run();
    await env.DB.prepare(
      `INSERT INTO address_enforcement
         (address, state, muted_until, created_at, updated_at)
       VALUES (?, 'muted', ?, ?, ?)`,
    )
      .bind(target.address, now + 86_400_000, now, now)
      .run();

    const taskId = await insertJob(target.address);
    await runAccountDeletionJobs(env);

    const job = await jobRow(taskId);
    expect(job?.status, job?.last_error ?? "").toBe("done");
    expect(job?.completed_at).toBeGreaterThanOrEqual(now);

    // 目标全部数据删除。
    expect(
      await count("accounts WHERE address = ?", target.address),
    ).toBe(0);
    expect(
      await count("memberships WHERE address = ?", target.address),
    ).toBe(0);
    expect(
      await count("app_store_transactions WHERE address = ?", target.address),
    ).toBe(0);
    expect(
      await count("app_store_renewal_state WHERE address = ?", target.address),
    ).toBe(0);
    expect(
      await count(
        "app_store_renewal_state WHERE original_transaction_id = ?",
        "orig-keep",
      ),
    ).toBe(1);
    expect(
      await count("app_account_tokens WHERE address = ?", target.address),
    ).toBe(0);
    expect(
      await count("app_store_notifications WHERE notification_id = ?", "notif-retained"),
    ).toBe(1);
    expect(await count("devices WHERE address = ?", target.address)).toBe(0);
    expect(
      await count(
        "messages WHERE sender = ? OR recipient = ?",
        target.address,
        target.address,
      ),
    ).toBe(0);
    expect(
      await count(
        "message_receipts WHERE sender = ? OR id IN (?, ?)",
        target.address,
        outgoing.id,
        incoming.id,
      ),
    ).toBe(0);
    expect(
      await count(
        "requests WHERE from_address = ? OR to_address = ?",
        target.address,
        target.address,
      ),
    ).toBe(0);
    expect(
      await count("blocks WHERE blocker = ? OR blocked = ?", target.address, target.address),
    ).toBe(0);
    expect(
      await count("seq_counters WHERE address = ?", target.address),
    ).toBe(0);
    expect(
      await count(
        "rate_counters WHERE key = ? OR substr(key, -?) = ?",
        target.address,
        `|${target.address}`.length,
        `|${target.address}`,
      ),
    ).toBe(0);
    expect(
      await count("challenges WHERE address = ?", target.address),
    ).toBe(0);
    expect(
      await count("access_tokens WHERE address = ?", target.address),
    ).toBe(0);
    expect(
      await count("refresh_tokens WHERE address = ?", target.address),
    ).toBe(0);
    expect(
      await count("refresh_rotations WHERE family_id = ?", family!.family_id),
    ).toBe(0);
    expect(
      await count("media_objects WHERE owner = ? OR recipient = ?", target.address, target.address),
    ).toBe(0);
    expect(
      await count("media_tombstones WHERE media_id IN ('media-a', 'media-b', 'media-c')"),
    ).toBe(0);
    expect(await env.MEDIA.get(avatarKey)).toBeNull();
    for (const mediaId of mediaIds) {
      expect(await env.MEDIA.get(`m/${mediaId}`)).toBeNull();
    }

    // 对方与无关账号的数据保留。
    expect(await count("accounts WHERE address IN (?, ?, ?)", peer.address, stranger.address, bystander.address)).toBe(3);
    expect(
      await count(
        "messages WHERE sender = ? AND id = ?",
        bystander.address,
        untouched.id,
      ),
    ).toBe(1);
    expect(
      await count(
        "rate_counters WHERE dimension = 'message_sender' AND key = ?",
        peer.address,
      ),
    ).toBe(1);

    // 最小化举报计数行与 address_enforcement 保留（防删号绕过处置）。
    expect(await count("reports WHERE report_id = ?", reportId)).toBe(1);
    expect(
      await count("address_enforcement WHERE address = ?", target.address),
    ).toBe(1);
  });

  it("logs a redacted warning when the hub replacement fails", async () => {
    const target = await login(0xb7);
    const taskId = await insertJob(target.address);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await runAccountDeletionJobs(failingMailboxEnv(), Date.now());

      const job = await jobRow(taskId);
      expect(job?.status).toBe("done");
      expect(
        await count("accounts WHERE address = ?", target.address),
      ).toBe(0);

      const line = warnSpy.mock.calls
        .map((call) => String(call[0]))
        .find((text) => text.includes("session_replaced_failed"));
      expect(line).toBeDefined();
      expect(line).toContain("scope=account_delete");
      expect(line).toContain(
        `address_sha256_16=${(await sha256Hex(target.address)).slice(0, 16)}`,
      );
      expect(line).toContain("hub boom");
      expect(line).not.toContain(target.address);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("keeps retrying failures within 7 days without turning failed", async () => {
    const target = await login(0xb6);
    const avatarKey = `avatars/${target.address}-fail.png`;
    await env.MEDIA.put(avatarKey, new Uint8Array([4]));
    await env.DB.prepare("UPDATE accounts SET avatar_key = ? WHERE address = ?")
      .bind(avatarKey, target.address)
      .run();
    const taskId = await insertJob(target.address);
    const broken = failingMediaEnv();
    const RETRY_DELAY_MS = 5 * 60 * 1000;
    const MAX_DELAY_MS = 60 * 60 * 1000;
    let clock = Date.now();

    // 7 次失败仍保持 pending；每次重试前验证退避未到期不执行。
    for (let attempt = 1; attempt <= 7; attempt += 1) {
      if (attempt > 1) {
        const delay = Math.min((attempt - 1) * RETRY_DELAY_MS, MAX_DELAY_MS);
        await runAccountDeletionJobs(broken, clock + delay - 1);
        expect((await jobRow(taskId))?.attempts).toBe(attempt - 1);
        clock += delay;
      }
      await runAccountDeletionJobs(broken, clock);
      const job = await jobRow(taskId);
      expect(job?.status).toBe("pending");
      expect(job?.attempts).toBe(attempt);
      expect(job?.last_error).toContain("r2 boom");
    }
    expect(
      await count("accounts WHERE address = ?", target.address),
    ).toBe(1);
  });

  it("caps retry backoff at one hour", async () => {
    const base = Date.now() - 10 * 60 * 60 * 1000;
    const taskId = await insertJob("kl1backoffcap", { acceptedAt: base });
    await env.DB.prepare(
      "UPDATE deletion_jobs SET attempts = 100, updated_at = ? WHERE task_id = ?",
    )
      .bind(base, taskId)
      .run();

    await runAccountDeletionJobs(env, base + 60 * 60 * 1000 - 1);
    let job = await jobRow(taskId);
    expect(job?.status).toBe("pending");
    expect(job?.attempts).toBe(100);

    // 封顶 1 小时：到点即可执行（本用例无数据，直接成功）。
    await runAccountDeletionJobs(env, base + 60 * 60 * 1000);
    job = await jobRow(taskId);
    expect(job?.status).toBe("done");
  });

  it("keeps retrying active jobs past 7 days instead of turning them failed", async () => {
    const now = Date.now();
    const staleAt = now - 8 * 24 * 60 * 60 * 1000;
    const taskId = await insertJob("kl1stale", { acceptedAt: staleAt });

    // 超过 7 天仍按 active 处理并成功置 done（不再按龄转 failed）。
    await runAccountDeletionJobs(env, now);
    const job = await jobRow(taskId);
    expect(job?.status).toBe("done");
    expect(job?.last_error).toBeNull();
  });

  it("keeps failing active jobs retrying past 7 days with attempts increasing", async () => {
    const target = await login(0xc6);
    const avatarKey = `avatars/${target.address}.png`;
    await env.MEDIA.put(avatarKey, new Uint8Array([4]));
    await env.DB.prepare("UPDATE accounts SET avatar_key = ? WHERE address = ?")
      .bind(avatarKey, target.address)
      .run();
    const now = Date.now();
    const staleAt = now - 40 * 24 * 60 * 60 * 1000;
    const taskId = await insertJob(target.address, { acceptedAt: staleAt });
    await env.DB.prepare("UPDATE deletion_jobs SET updated_at = ? WHERE task_id = ?")
      .bind(staleAt, taskId)
      .run();

    await runAccountDeletionJobs(failingMediaEnv(), now);
    const job = await jobRow(taskId);
    expect(job?.status).toBe("pending");
    expect(job?.attempts).toBe(1);
    expect(job?.last_error).toContain("r2 boom");
    expect(job?.lease_owner).toBeNull();
    expect(job?.lease_until).toBeNull();
  });

  it("purges only done/failed receipts past 30 days and never purges active jobs", async () => {
    const now = Date.now();
    const old = now - ACCOUNT_DELETE_RECEIPT_RETENTION_MS - 1000;
    const recent = now - 60_000;
    const doneOld = await insertJob("kl1doneold", {
      status: "done",
      acceptedAt: old,
    });
    await env.DB.prepare("UPDATE deletion_jobs SET completed_at = ? WHERE task_id = ?")
      .bind(old + 1000, doneOld)
      .run();
    const doneRecent = await insertJob("kl1donerecent", {
      status: "done",
      acceptedAt: recent,
    });
    const failedOld = await insertJob("kl1failedold", {
      status: "failed",
      acceptedAt: old,
    });
    const pendingOld = await insertJob("kl1pendingold", {
      status: "pending",
      acceptedAt: old,
    });
    await env.DB.prepare(
      "UPDATE deletion_jobs SET attempts = 100, updated_at = ? WHERE task_id = ?",
    )
      .bind(now, pendingOld)
      .run();

    await runAccountDeletionJobs(env, now);

    expect(await jobRow(doneOld)).toBeNull();
    expect(await jobRow(failedOld)).toBeNull();
    expect((await jobRow(doneRecent))?.status).toBe("done");
    expect((await jobRow(pendingOld))?.status).toBe("pending");
  });

  it("keeps tombstones that have no media row (acked shape)", async () => {
    const target = await login(0xba);
    const ghostId = "ghost-tombstone";
    await env.DB.prepare(
      `INSERT INTO media_tombstones (media_id, state, acked_at, expires_at, updated_at)
       VALUES (?, 'acked', ?, ?, ?)`,
    )
      .bind(ghostId, Date.now(), Date.now() + 86_400_000, Date.now())
      .run();

    const taskId = await insertJob(target.address);
    await runAccountDeletionJobs(env);

    expect((await jobRow(taskId))?.status).toBe("done");
    expect(
      await count("media_tombstones WHERE media_id = ?", ghostId),
    ).toBe(1);
    expect(await env.MEDIA.get(`m/${ghostId}`)).toBeNull();
  });

  it("skips avatar_key outside the avatars/ prefix", async () => {
    const target = await login(0xbb);
    const key = "other/path.png";
    await env.MEDIA.put(key, new Uint8Array([5]));
    await env.DB.prepare("UPDATE accounts SET avatar_key = ? WHERE address = ?")
      .bind(key, target.address)
      .run();

    const taskId = await insertJob(target.address);
    await runAccountDeletionJobs(env);

    expect((await jobRow(taskId))?.status).toBe("done");
    expect(await count("accounts WHERE address = ?", target.address)).toBe(0);
    // 非 avatars/ 前缀的对象不归本服务管，删除任务不得触碰。
    expect(await env.MEDIA.get(key)).not.toBeNull();
  });
});
