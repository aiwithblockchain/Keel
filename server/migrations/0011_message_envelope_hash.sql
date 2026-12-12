-- 0011_message_envelope_hash.sql — 消息外层信封 sha256（举报证据防伪）
--
-- 举报在消息已 ack（envelope 被清空）后改由客户端提交外层信封；
-- 服务端用本列校验客户端信封字节未被伪造/篡改。
-- 开发阶段可清旧行，不做回填。

ALTER TABLE messages ADD COLUMN envelope_sha256 TEXT;
