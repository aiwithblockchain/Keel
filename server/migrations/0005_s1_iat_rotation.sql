-- 0005_s1_iat_rotation.sql — iat 冻结 + refresh 并发/IV 修正（DRAFT）
--
-- 1) iat：challenge 签发时写入 Unix 秒；verify 只认挑战记录值（冻结稿 2026-12-09）。
-- 2) refresh 并发：rotation_id 为确定赢家标记（CAS UPDATE 写入，插入以该标记为条件）。
-- 3) AES-GCM IV 独立存放（12B 随机，nonce 不复用）；new_token_ct 只存密文+tag。

ALTER TABLE challenges ADD COLUMN iat INTEGER;

ALTER TABLE refresh_tokens ADD COLUMN rotation_id TEXT;

ALTER TABLE refresh_rotations ADD COLUMN rotation_id TEXT;
ALTER TABLE refresh_rotations ADD COLUMN new_token_iv BLOB;

CREATE INDEX IF NOT EXISTS refresh_tokens_rotation_id_idx
  ON refresh_tokens (rotation_id);
