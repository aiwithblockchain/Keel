-- 0009_s6_media.sql — S6 媒体：R2 对象元数据与 tombstone（R2_MEDIA_PLAN.md §3）
--
-- D1 是媒体状态的唯一权威：R2 只存不透明密文字节（key `m/<mediaId>`），
-- 对象可被 app 层删除；tombstone 保留终态，供下载侧区分 404（acked）与 410（expired）。
-- 媒体 TTL 与消息一致（7 天，从消息受理时间起算）；tombstone 最长保留到原 TTL+7d。

CREATE TABLE IF NOT EXISTS media_objects (
  media_id          TEXT    PRIMARY KEY,               -- 32B base64url，客户端不可猜
  owner             TEXT    NOT NULL,                  -- 上传者地址
  upload_id         TEXT    NOT NULL,                  -- 客户端幂等键（同一 owner 内唯一）
  ciphertext_size   INTEGER NOT NULL,
  ciphertext_sha256 TEXT    NOT NULL,                  -- 64 hex（小写），用于 ETag 与幂等校验
  created_at        INTEGER NOT NULL,                  -- ms
  expires_at        INTEGER NOT NULL,                  -- 上传时 now+7d；消息受理后改为 received_at+7d
  message_id        TEXT,                              -- 首次引用它的消息（可空，审计用）
  recipient         TEXT    NOT NULL,                  -- 上传时由 `to` 指定；sign/ack 鉴权用
  state             TEXT    NOT NULL DEFAULT 'active'
                    CHECK (state IN ('active', 'acked', 'expired'))
);

CREATE UNIQUE INDEX IF NOT EXISTS media_objects_owner_upload
  ON media_objects(owner, upload_id);

CREATE INDEX IF NOT EXISTS media_objects_expires
  ON media_objects(expires_at) WHERE state = 'active';

CREATE TABLE IF NOT EXISTS media_tombstones (
  media_id   TEXT    PRIMARY KEY,
  state      TEXT    NOT NULL CHECK (state IN ('acked', 'expired')),
  acked_at   INTEGER,
  expires_at INTEGER NOT NULL,                         -- 原 TTL；expired 状态为原 TTL+7d
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS media_tombstones_expires
  ON media_tombstones(expires_at);
