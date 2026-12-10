-- 0008_s1b_receipts.sql — 发送方回执账本（契约 §9/§10，S1b 阶段 4）
--
-- 终态先到先定（服务端用 INSERT ... ON CONFLICT(sender,id) DO NOTHING）；
-- 保留至少 7 天：retain_until >= updated_at + 7d，由写入方保证。
-- 账本是 POST /v1/messages/status 的唯一事实来源。

CREATE TABLE IF NOT EXISTS message_receipts (
  sender       TEXT    NOT NULL,
  id           TEXT    NOT NULL,
  status       TEXT    NOT NULL CHECK (status IN ('delivered', 'undelivered', 'expired')),
  updated_at   INTEGER NOT NULL,
  retain_until INTEGER NOT NULL,
  PRIMARY KEY (sender, id)
);
