-- 0017_push_tokens.sql — D31 推送设备令牌（2026-12-18）
-- 纯新增表；不修改既有 devices 表。token 原文仅服务端存储，用于向
-- APNs/FCM 投递；任何日志/响应/证据不得输出原文。

CREATE TABLE IF NOT EXISTS push_tokens (
  platform     TEXT    NOT NULL CHECK (platform IN ('ios', 'android')),
  token        TEXT    NOT NULL,
  address      TEXT    NOT NULL,
  push_enabled INTEGER NOT NULL CHECK (push_enabled IN (0, 1)),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (platform, token)
);

CREATE INDEX IF NOT EXISTS push_tokens_address_enabled_idx
  ON push_tokens (address, push_enabled);
