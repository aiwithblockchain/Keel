-- 0006_s1_rot_v2_messages.sql — refresh 轮换建行/胜者标记 + messages seq 计数器
--
-- 1) refresh_rotations 按冻结稿 §4 重建：建行先写 rotation_id=NULL + idem_until，
--    再由条件 UPDATE CAS 写入赢家与后继密文。原表 new_hash/new_token_ct/rotated_at
--    为 NOT NULL，无法先建占位行，故重建。该表只保存 30s 幂等窗内的临时记录，
--    服务端尚未部署（D1 database_id 仍是占位），重建不丢权威数据。
-- 2) seq_counters：每收件人一条，server_seq 在 messages 插入的同一批内分配。

DROP TABLE IF EXISTS refresh_rotations;

CREATE TABLE refresh_rotations (
  old_hash     TEXT PRIMARY KEY,
  family_id    TEXT,
  rotation_id  TEXT,
  new_hash     TEXT,
  new_token_ct BLOB,
  new_token_iv BLOB,
  rotated_at   INTEGER,
  idem_until   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS refresh_rotations_family_idx
  ON refresh_rotations (family_id);
CREATE INDEX IF NOT EXISTS refresh_rotations_idem_until_idx
  ON refresh_rotations (idem_until);

-- 收件人维度单调递增计数器；地址为收件人地址，next_seq 从 1 开始。
CREATE TABLE IF NOT EXISTS seq_counters (
  address  TEXT PRIMARY KEY,
  next_seq INTEGER NOT NULL
);
