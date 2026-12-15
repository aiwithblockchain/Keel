-- 0015_drop_reporter_address.sql — 删除举报人明文地址列（profile-preset §三.3 收尾）
--
-- 依赖：0013 已加 `reporter_hash`，且两环境回填完成（`reporter_hash IS NULL` 计数为 0）。
-- 本迁移必须**单独批次**应用：不得与 0013/0014 同批提交，否则 `migrations apply`
-- 会在回填前删掉明文列，回填脚本无数据可读（不可恢复）。
-- 0010 的历史列定义保持不变：全新库按 0001→0015 顺序建表后由本迁移删除该列。

ALTER TABLE reports DROP COLUMN reporter_address;
