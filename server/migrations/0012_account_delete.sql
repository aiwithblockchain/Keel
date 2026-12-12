-- 0012_account_delete.sql — 账号删除任务状态、重试与单 pending 约束
--
-- 注意：建部分唯一索引前须先收敛旧 pending 行；旧库若同址存在多条 pending
-- 会导致建索引失败。每个地址只保留 accepted_at 最早的一条（平手取 rowid 最小），
-- 其余删除；保留的一条照常由新 worker 执行，不让已受理的删除静默丢失。
-- 开发期预期遗留 pending 为 0，这条仅是迁移防御（开发期可整表清空）。
--
-- 契约 docs/contract/account-report-v1-draft.md §2.2：deletion_jobs 独立保留 7 天，
-- 同地址命中时返回同一 task_id。部分唯一索引保证并发提交只有一个 pending 任务，
-- 其余状态（done/failed）可按同一地址保留多条。
-- 开发阶段可清旧行，不做回填。

ALTER TABLE deletion_jobs ADD COLUMN updated_at INTEGER;
ALTER TABLE deletion_jobs ADD COLUMN completed_at INTEGER;
ALTER TABLE deletion_jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE deletion_jobs ADD COLUMN last_error TEXT;

DELETE FROM deletion_jobs
WHERE status = 'pending'
  AND rowid NOT IN (
    SELECT j.rowid FROM deletion_jobs j
    WHERE j.status = 'pending'
      AND NOT EXISTS (
        SELECT 1 FROM deletion_jobs k
        WHERE k.status = 'pending' AND k.address = j.address
          AND (k.accepted_at < j.accepted_at
            OR (k.accepted_at = j.accepted_at AND k.rowid < j.rowid))
      )
  );

CREATE UNIQUE INDEX IF NOT EXISTS deletion_jobs_one_pending_idx
  ON deletion_jobs (address) WHERE status = 'pending';
