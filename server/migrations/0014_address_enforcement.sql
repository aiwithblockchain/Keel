-- 0014_address_enforcement.sql — 举报自动处置（profile-preset §三.4，方案 A）
--
-- 服务端全局处置，只限制外发（POST /v1/messages）；不是本地 blocks 黑名单的替代。
-- throttle：收紧发件人配额；block：拒发。到期行由定时任务清理。
-- 读取失败按「不处置」放行（fail-open），不把正常用户挡在门外；见 src/enforcement.ts。

CREATE TABLE IF NOT EXISTS address_enforcement (
  address    TEXT    PRIMARY KEY,
  level      TEXT    NOT NULL CHECK (level IN ('throttle', 'block')),
  reason     TEXT    NOT NULL,
  source     TEXT    NOT NULL,
  until      INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS address_enforcement_until_idx
  ON address_enforcement (until);
