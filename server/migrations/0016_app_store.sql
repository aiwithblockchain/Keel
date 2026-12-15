-- 0016_app_store.sql — App Store（StoreKit 2）交易账本与通知（2026-12-15）
--
-- 纯新增三表；不触碰既有表。memberships 自 0001 已存在，来源与到期由
-- 服务端校验后写入（source='ios'）。本迁移与代码同批，无需像 0015 隔离。

CREATE TABLE IF NOT EXISTS app_store_transactions (
  transaction_id          TEXT    PRIMARY KEY,
  original_transaction_id TEXT    NOT NULL,
  address                 TEXT    NOT NULL,
  product_id              TEXT    NOT NULL,
  environment             TEXT    NOT NULL
                          CHECK (environment IN ('Sandbox', 'Production')),
  purchase_date           INTEGER NOT NULL,
  expires_date            INTEGER,
  revocation_date         INTEGER,
  revocation_reason       INTEGER,
  app_account_token       TEXT,
  raw_sha256              TEXT    NOT NULL,
  updated_at              INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS app_store_transactions_address_idx
  ON app_store_transactions (address);
CREATE INDEX IF NOT EXISTS app_store_transactions_original_idx
  ON app_store_transactions (original_transaction_id);

-- ASSN V2 通知去重与审计（按 notificationId 幂等）。
CREATE TABLE IF NOT EXISTS app_store_notifications (
  notification_id         TEXT    PRIMARY KEY,
  notification_type       TEXT    NOT NULL,
  subtype                 TEXT,
  signed_date             INTEGER NOT NULL,
  transaction_id          TEXT,
  original_transaction_id TEXT,
  environment             TEXT,
  received_at             INTEGER NOT NULL,
  processed_at            INTEGER,
  status                  TEXT    NOT NULL,
  error                   TEXT
);

CREATE INDEX IF NOT EXISTS app_store_notifications_signed_idx
  ON app_store_notifications (signed_date);

-- 服务端签发的 appAccountToken（每地址一枚；StoreKit 购买时传回）。
CREATE TABLE IF NOT EXISTS app_account_tokens (
  token      TEXT    PRIMARY KEY,
  address    TEXT    NOT NULL,
  created_at INTEGER NOT NULL
);

-- 每地址一枚 token（服务端签发；交易里的 appAccountToken 必须等于它）。
CREATE UNIQUE INDEX IF NOT EXISTS app_account_tokens_address_idx
  ON app_account_tokens (address);
