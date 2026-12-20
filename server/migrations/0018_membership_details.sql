-- 0018_membership_details.sql — 会员订阅元数据与生效门禁（0.3.31 Task S）
-- 纯加性变更（不承诺 ALTER 可重跑幂等）：memberships 加当前方案/链字段；
-- 交易账本加 effective（只增）/is_upgraded（粘性），旧行默认 1/0 保持原行为；
-- 续订元数据按原交易链独立存表（乱序先到不丢、旧链不影响新链）。

ALTER TABLE memberships ADD COLUMN product_id TEXT;
ALTER TABLE memberships ADD COLUMN subscription_original_id TEXT;

ALTER TABLE app_store_transactions ADD COLUMN effective INTEGER NOT NULL DEFAULT 1 CHECK (effective IN (0, 1));
ALTER TABLE app_store_transactions ADD COLUMN is_upgraded INTEGER NOT NULL DEFAULT 0 CHECK (is_upgraded IN (0, 1));
CREATE INDEX IF NOT EXISTS idx_app_store_transactions_address_effective
  ON app_store_transactions(address, effective, is_upgraded);

CREATE TABLE IF NOT EXISTS app_store_renewal_state (
  original_transaction_id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  auto_renew INTEGER CHECK (auto_renew IN (0, 1)),
  auto_renew_signed_date INTEGER,
  auto_renew_product_id TEXT,
  auto_renew_product_signed_date INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_store_renewal_state_address
  ON app_store_renewal_state(address);

-- 既有 iOS 行由 tier 回填 product_id（服务端规范默认 ID；env 覆盖 ID 需保证服务端映射一致）
UPDATE memberships
   SET product_id = CASE tier
     WHEN 'quarterly' THEN 'keel.membership.quarterly'
     WHEN 'annual' THEN 'keel.membership.annual'
     ELSE NULL END
 WHERE source = 'ios' AND product_id IS NULL;
