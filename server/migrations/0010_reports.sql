-- 0010_reports.sql — 地址级举报（requirements §2.5.3/§2.5.5）
--
-- 举报证据按合规保留策略处理，不随账号删除清理；举报人地址单独受限存储，
-- 仅合规人员可见，任何 API 响应与日志都不得包含 reporter_address。
-- 证据副本写 R2（`reports/{report_id}`，可选明文 `reports/{report_id}/plaintext`），
-- 本表只存引用与哈希。

CREATE TABLE IF NOT EXISTS reports (
  report_id         TEXT    PRIMARY KEY,
  category          TEXT    NOT NULL
                    CHECK (category IN ('spam', 'harassment', 'csam', 'other')),
  reporter_address  TEXT    NOT NULL,             -- 受限列：仅合规访问
  reported_address  TEXT    NOT NULL,
  message_id        TEXT,                         -- 消息目标时非空
  envelope_sha256   TEXT,                         -- 外层信封副本 sha256（小写 hex）
  contains_plaintext INTEGER NOT NULL DEFAULT 0
                    CHECK (contains_plaintext IN (0, 1)),
  evidence_key      TEXT,                         -- R2 证据对象 key（可空）
  created_at        INTEGER NOT NULL,
  status            TEXT    NOT NULL DEFAULT 'received'
                    CHECK (status IN ('received', 'triaged', 'actioned', 'dismissed', 'escalated')),
  handler           TEXT,
  sla_due_at        INTEGER,
  resolution        TEXT
);

CREATE INDEX IF NOT EXISTS reports_reported_created_idx
  ON reports (reported_address, created_at);
CREATE INDEX IF NOT EXISTS reports_status_created_idx
  ON reports (status, created_at);

-- 证据访问审计：每次查看证据写一条（谁、何时、哪条举报、做了什么）。
CREATE TABLE IF NOT EXISTS report_access_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id TEXT    NOT NULL,
  actor     TEXT    NOT NULL,
  action    TEXT    NOT NULL,
  at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS report_access_log_report_at_idx
  ON report_access_log (report_id, at);
