-- 0001_init.sql — D1 初始表（DRAFT）
--
-- 依据：docs/tech/requirements.md §2.4.2（存储分工）、§2.11.3（删除幂等）。
-- 契约冻结（S0a）后如有字段调整，以新增迁移追加，不改本文件。
-- 时间戳统一 INTEGER（Unix 毫秒；与 0002/0003/0004 及实现一致）。

CREATE TABLE IF NOT EXISTS accounts (
  address      TEXT PRIMARY KEY,
  display_name TEXT,
  avatar_key   TEXT,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memberships (
  address    TEXT PRIMARY KEY,
  until      INTEGER NOT NULL,
  tier       TEXT NOT NULL,
  source     TEXT,
  updated_at INTEGER NOT NULL
);

-- 账号删除幂等任务：独立保留 7 天，不随账号数据清理（§2.11.3）。
-- 同地址 pending 任务命中时返回同一 task_id / alreadyAccepted=true。
CREATE TABLE IF NOT EXISTS deletion_jobs (
  task_id     TEXT PRIMARY KEY,
  address     TEXT NOT NULL,
  nonce       TEXT,
  status      TEXT NOT NULL DEFAULT 'pending',
  accepted_at INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS deletion_jobs_address_idx ON deletion_jobs (address);
CREATE INDEX IF NOT EXISTS deletion_jobs_accepted_at_idx ON deletion_jobs (accepted_at);
