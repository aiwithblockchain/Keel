-- 0002_s0a_auth.sql — 鉴权相关表（DRAFT，S0a 冻结稿 §4/§5 的最小字段）
--
-- 时间戳统一 INTEGER 毫秒（UTC），与冻结稿 §1「时间戳为毫秒整数」一致。
-- 0001 表里的秒/毫秒口径待架构师确认后统一，本迁移只做增量。
-- 架构师答复前不实现 refresh 幂等窗与 family 语义，仅预留字段。

-- 一次性挑战：32B、5 分钟、绑定 pk 与 purpose；首次 verify 原子作废（§5）。
CREATE TABLE IF NOT EXISTS challenges (
  challenge_id TEXT PRIMARY KEY,
  -- base64url 无填充的 33B 压缩公钥；地址在 verify 阶段由 pk 推导。
  pk           TEXT NOT NULL,
  purpose      TEXT NOT NULL DEFAULT 'login',
  issued_at    INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  consumed_at  INTEGER
);

CREATE INDEX IF NOT EXISTS challenges_expires_at_idx ON challenges (expires_at);

-- refresh token：只存 hash，不存明文（冻结稿 §4）。
-- family_id 用于「窗口外复用 → 吊销整个 family」。
CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash  TEXT PRIMARY KEY,
  family_id   TEXT NOT NULL,
  address     TEXT NOT NULL,
  issued_at   INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  rotated_at  INTEGER,
  revoked_at  INTEGER
);

CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx ON refresh_tokens (family_id);
CREATE INDEX IF NOT EXISTS refresh_tokens_address_idx ON refresh_tokens (address);

-- 设备与 refresh 归属：MVP 单设备，新登录吊销旧 refresh family（§4）。
CREATE TABLE IF NOT EXISTS devices (
  device_id    TEXT PRIMARY KEY,
  address      TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS devices_address_idx ON devices (address);
