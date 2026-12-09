-- 0004_s1_auth.sql — S1 auth/directory（DRAFT，按批复预置 refresh 轮换结构）
--
-- 时间戳 INTEGER 毫秒（UTC）。token 只存 hash；refresh_rotations 是有意例外：
-- 后继 token 明文以 AES-GCM 密文暂存 30s（Worker secret 为 key），仅用于幂等重放。

-- 挑战需要保存原始 32B 挑战与 pk 推导出的地址，供 verify 验签与首登。
ALTER TABLE challenges ADD COLUMN challenge TEXT;
ALTER TABLE challenges ADD COLUMN address TEXT;

-- access token：服务端自选 opaque；只存 SHA-256 hash。
CREATE TABLE IF NOT EXISTS access_tokens (
  token_hash TEXT PRIMARY KEY,
  address    TEXT NOT NULL,
  issued_at  INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS access_tokens_address_idx ON access_tokens (address);
CREATE INDEX IF NOT EXISTS access_tokens_expires_at_idx ON access_tokens (expires_at);

-- refresh 轮换幂等窗（冻结稿 §4，架构师修订前只预置结构，不实现轮换）：
--   old_hash PK；后继明文 AES-GCM 密文与 old_hash/family 绑定；30s 内可解密重放，
--   超窗/已吊销吊销 family + 401；密文与明文都不进日志；吊销按 family 清理。
CREATE TABLE IF NOT EXISTS refresh_rotations (
  old_hash      TEXT PRIMARY KEY,
  family_id     TEXT NOT NULL,
  new_hash      TEXT NOT NULL,
  new_token_ct  BLOB NOT NULL,
  rotated_at    INTEGER NOT NULL,
  idem_until    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS refresh_rotations_family_idx
  ON refresh_rotations (family_id);
CREATE INDEX IF NOT EXISTS refresh_rotations_idem_until_idx
  ON refresh_rotations (idem_until);
