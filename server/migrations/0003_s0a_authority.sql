-- 0003_s0a_authority.sql — D1 权威持久态（冻结稿 §3.3，DRAFT 最小字段）
--
-- 权威划分：D1 = messages / requests / blocks / challenges / refresh / devices；
-- 每账号 DO 只保存可从 D1 重建的排序与实时态（serverSeq 分配进度、限流窗口、
-- 收件箱/单对配额计数、WS fanout）。
-- 时间戳统一 INTEGER 毫秒（UTC）。表结构、索引与迁移细节归 S1。

-- 消息信封元数据 + 密文；权威去重键 (sender, id)。
-- server_seq 为收件人维度单调递增，上限 2^53-1（冻结稿 §3）。
CREATE TABLE IF NOT EXISTS messages (
  sender      TEXT    NOT NULL,
  id          TEXT    NOT NULL,
  recipient   TEXT    NOT NULL,
  server_seq  INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  expire_at   INTEGER NOT NULL,
  kind        INTEGER NOT NULL,
  size        INTEGER NOT NULL,
  envelope    BLOB    NOT NULL,
  acked_at    INTEGER,
  PRIMARY KEY (sender, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS messages_recipient_seq_idx
  ON messages (recipient, server_seq);
CREATE INDEX IF NOT EXISTS messages_expire_at_idx ON messages (expire_at);
CREATE INDEX IF NOT EXISTS messages_recipient_acked_idx
  ON messages (recipient, acked_at);

-- 消息请求状态（首条陌生消息）。拒绝即拉黑；7 天未处理过期删除。
CREATE TABLE IF NOT EXISTS requests (
  from_address TEXT    NOT NULL,
  to_address   TEXT    NOT NULL,
  message_id   TEXT    NOT NULL,
  state        TEXT    NOT NULL DEFAULT 'requested',
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  accepted_at  INTEGER,
  rejected_at  INTEGER,
  PRIMARY KEY (from_address, to_address)
);

CREATE INDEX IF NOT EXISTS requests_to_state_idx ON requests (to_address, state);
CREATE INDEX IF NOT EXISTS requests_expires_at_idx ON requests (expires_at);

-- 本地黑名单：block 不存在的地址也 200（冻结稿 §3.1，避免目录探测）。
CREATE TABLE IF NOT EXISTS blocks (
  blocker        TEXT    NOT NULL,
  blocked        TEXT    NOT NULL,
  blocked_at     INTEGER NOT NULL,
  unblocked_at   INTEGER,
  cooldown_until INTEGER,
  PRIMARY KEY (blocker, blocked)
);

CREATE INDEX IF NOT EXISTS blocks_blocker_idx ON blocks (blocker);

-- 限流计数（冻结稿 §3.2）：窗口固定/自然窗口由 S1 实现；
-- 「全局发件人」计数不得只放收件人 DO。
CREATE TABLE IF NOT EXISTS rate_counters (
  dimension    TEXT    NOT NULL,
  key          TEXT    NOT NULL,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL,
  PRIMARY KEY (dimension, key, window_start)
);
