-- 0020_report_rework.sql — 举报简化（2026-12-25）
--
-- 口径（主 PM 已确认）：
-- - `reports` 重建为最小计数表：仅地址级举报，4 分类仅作记录、统一处置；
--   旧 reports 计数**不迁移**（新表从空开始），旧表与 `report_access_log` 直接删除；
--   同一举报人（HMAC `reporter_hash`）对同一地址只算 1 条（UNIQUE 约束）。
-- - `address_enforcement` 重建为状态表：`muted`（`muted_until` 非空）或 `banned`
--   （`muted_until` 为空，永久）。旧 `throttle`/`block` 均为临时处置，仅保留未到期行
--   （`until > 迁移时刻`）并统一映射为 `state='muted'`、`muted_until = 旧 until`；
--   到期旧行丢弃；绝不从旧行制造永久封禁。
-- - 不访问 R2：旧 `reports/` 前缀对象由每日 cron `cleanupReportState` 分批清理。

DROP TABLE IF EXISTS report_access_log;

DROP TABLE IF EXISTS reports;
CREATE TABLE reports (
  report_id        TEXT    PRIMARY KEY,
  category         TEXT    NOT NULL
                   CHECK (category IN ('spam', 'harassment', 'csam', 'other')),
  reporter_hash    TEXT    NOT NULL,
  reported_address TEXT    NOT NULL,
  created_at       INTEGER NOT NULL,
  UNIQUE (reported_address, reporter_hash)
);

CREATE TABLE address_enforcement_new (
  address     TEXT    PRIMARY KEY,
  state       TEXT    NOT NULL CHECK (state IN ('muted', 'banned')),
  muted_until INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  CHECK (
    (state = 'muted' AND muted_until IS NOT NULL)
    OR (state = 'banned' AND muted_until IS NULL)
  )
);

-- 迁移时刻（ms）。SQLite 的 'now' 为 UTC epoch 秒。
INSERT INTO address_enforcement_new
  (address, state, muted_until, created_at, updated_at)
SELECT
  address,
  'muted',
  until,
  created_at,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM address_enforcement
WHERE until > CAST(strftime('%s', 'now') AS INTEGER) * 1000;

DROP TABLE address_enforcement;
ALTER TABLE address_enforcement_new RENAME TO address_enforcement;
