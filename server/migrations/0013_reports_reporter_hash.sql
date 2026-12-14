-- 0013_reports_reporter_hash.sql — 举报人地址改 HMAC-SHA256 哈希（profile-preset §三.3）
--
-- 过渡批：新增 reporter_hash 列，代码同时写旧明文列（旧列 NOT NULL，先回填后删列）。
-- 回填脚本：server/scripts/backfill-report-hashes.mjs；
-- 回填完成、核对无 NULL 后，下一迁移再 DROP COLUMN reporter_address 并停止写明文。

ALTER TABLE reports ADD COLUMN reporter_hash TEXT;
