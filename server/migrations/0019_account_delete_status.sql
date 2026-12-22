-- 0019_account_delete_status.sql — 账号删除 running 租约与状态查询索引（2026-12-21）
--
-- 2026-12-21 口径：服务端异步删除 + 状态轮询；受理后 waitUntil 立即推进、cron 兜底。
-- active 任务（pending/running）同址唯一，避免 running 期间再插入第二条 pending。
-- 0019 为纯加性列/索引变更；重建部分唯一索引覆盖 pending 与 running。

ALTER TABLE deletion_jobs ADD COLUMN lease_until INTEGER;
ALTER TABLE deletion_jobs ADD COLUMN lease_owner TEXT;

DROP INDEX IF EXISTS deletion_jobs_one_pending_idx;
CREATE UNIQUE INDEX IF NOT EXISTS deletion_jobs_one_active_idx
  ON deletion_jobs (address) WHERE status IN ('pending', 'running');

CREATE INDEX IF NOT EXISTS deletion_jobs_address_nonce_accepted_idx
  ON deletion_jobs (address, nonce, accepted_at);
