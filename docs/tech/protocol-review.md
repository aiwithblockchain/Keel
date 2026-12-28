# 协议底座评审备忘（缺口清单）

> 基于 2026-12-07 的 [产品需求](../product/requirements.md) 与 [技术要求](requirements.md) 第 2 节整理。
> 协议底座主体已写入技术要求 §2 并经当日评审；G1–G4 已于 2026-12-07 定稿（见 [技术要求 2.11](requirements.md) 与 [v3 草案 2.11](../contract/v3-draft.md)），G5–G6 仍开放。

## 已定基线（速查）

- 身份：BIP-39 12 词创建（导入兼容 12–24），钱包钥匙 `m/44'/60'/0'/0/0`，通信钥匙 `m/44'/1262830924'/0'/0/0`；地址 = bech32m(`version 0x01 || 33B 压缩公钥`)，HRP `kl` / `klt`（2026-12-12 由旧 4 字符前缀变更，bech32m 不变）。
- 加密：suite 1 = 双 ECDH（临时×静态 + 静态×静态）+ HKDF-SHA256 + XChaCha20-Poly1305；外层 CBOR 信封、内层 CBOR 填充；**不逐条签名**（保留可否认性，发送方真实性由静态×静态 ECDH 保证）。
- 投递：D1 存密文与元数据（7 天 TTL、ack 即删），每收件人一个 Mailbox DO 只做实时推送与 WS，`serverSeq` 由 D1 单批分配排序；关系状态在 D1 权威；会员按外层 `kind` 执行。
- 媒体：XChaCha20-Poly1305 secretstream，R2 只存密文，`media_ack` 即删。

## 缺口与定稿

### G1 登录挑战的签名规范（已定稿 2026-12-07）

- 签名消息字节：`UTF-8("keel/auth/v1") || 0x00 || deterministic_cbor`；k256 ECDSA 内部哈希 SHA-256；nonce 按 RFC 6979/HMAC-SHA256 确定性派生。
- CBOR 按 RFC 8949 §4.2.1；字段 `act="login"`、`pk:bstr(33)`、`ch:bstr(32)`、`iat:uint`；服务端从 `pk` 推导地址，不直接收 `addr`。
- 签名线上 64B `r||s` 大端、low-S；验签拒绝 `r`/`s` 越界、high-S、DER；`/v1/auth/verify` 的 sig 用 base64url 无填充。
- challenge 首次 verify 原子作废（无论成败）；发放限流按 IP + 地址。
- 固定测试向量：固定私钥/挑战/`iat`，按 RFC 6979 生成；与 G3 两个签名域一起覆盖。
- 定稿位置：[技术要求 2.11.1](requirements.md)、[v3 草案 2.11.1](../contract/v3-draft.md)。

### G2 refresh 令牌（已定稿 2026-12-07）

- refresh 为 256 位不透明 token；服务端只存 hash，原子轮换；窗口外复用即吊销 family 并强制重登。
- 客户端 single-flight；服务端对上一 token 给固定 10 分钟幂等窗，窗内重放返回同一后继（记录在 D1 `refresh_rotations`，后继为 AES-GCM 密文，条件 UPDATE CAS；超窗/已吊销吊销 family 并 401；不写日志、不导出）；窗口外按重放处理。
- refresh 存系统钥匙串，access 仅内存；access 10–15 分钟，refresh/family 30 天绝对；WS 过期重连给短暂宽限。
- 吊销：登出、改密码、自毁、账号删除、新设备登录；生物识别失效不吊销；`device_id` 仅观测，不做安全授权。
- 残余风险：refresh 被盗 = 会话持续到检测/吊销或重登。
- 定稿位置：[技术要求 2.11.2](requirements.md)、[v3 草案 2.11.2](../contract/v3-draft.md)。

### G3 账号删除签名与幂等（已定稿 2026-12-07）

- 域标签 `keel/account/v1`；签名消息与 G1 同构（domain || 0x00 || canonical CBOR）。
- 签名对象 `{act:"delete", pk:bstr(33), ch:bstr(32), nonce:bstr(16..=32)}`；challenge `purpose="delete"`，首次 verify 原子作废。
- 重试必须重新取 challenge、复用同一 nonce；服务端先按地址查 `deletion_jobs`（同 nonce 优先，兼容不同 nonce），命中则直接幂等返回、不再校验或作废 challenge，未命中才校验并作废 challenge。
- `/v1/account/delete` 响应 `{taskId, acceptedAt, alreadyAccepted}`；同地址 pending 时不同 nonce 返回同一 taskId。
- `deletion_jobs` 独立保留 7 天（幂等 ≥7 天、隐私政策 ≤7 天，合理解为 7 天）。
- 固定测试向量（固定私钥/挑战/nonce）；64B low-S、base64url 无填充。
- 定稿位置：[技术要求 2.11.3](requirements.md)、[v3 草案 2.11.3](../contract/v3-draft.md)。

### G4 媒体下载 URL（已定稿 2026-12-07）

- 新增 `POST /v1/media/{key}/sign`（access token）；~~任意已认证地址持 key 可签~~（2026-12-12 修正：仅 owner/recipient 可签，其他主体按对象不存在处理，见[媒体契约增量](../contract/media-v3-draft.md) §1.2.1）；按地址限流；日志只记地址哈希/令牌 id、时间、key 标识/哈希，不记完整地址、sig、完整 URL/query 或请求体，短保留。
- HMAC-SHA256、32B Worker Secret、`kid`、双密钥重叠 ≥1h + 时钟偏差、常量时间比较、域标签 `keel/media/v1`；URL `?exp=&kid=&sig=`，sig 覆盖 key||exp，不含地址，有效期 1h。
- `/m/*` 响应头 `private, no-store`、`Referrer-Policy: no-referrer`、`nosniff`、`application/octet-stream`；不开 CORS；`/m/*` 与 `/v1/media/{key}/sign` 的路径/query/请求体从 logs/analytics/error reporting 排除或只记哈希。
- 定稿位置：[技术要求 2.11.4](requirements.md)、[v3 草案 2.11.4](../contract/v3-draft.md)。

### G5 suite 2 的预密钥接口缺失（不阻塞 MVP）

现状：suite 2（X3DH + Double Ratchet）要求发布 Signed PreKey / One-Time PreKey，但 `/v1` API 轮廓（2.4.7）没有对应接口；目录只返回"支持的 suite"。

建议：预留 `/v1/prekeys`（发布 / 拉取 / 耗尽补充），实现随 suite 2 排期；曲线与库选型（vodozemac / libsignal AGPL / secp256k1 自研）单独评审，不在 MVP 混用（2.3.6 已要求）。

### G6 其余小项（实现文档给出默认值即可）

- WS 首帧鉴权超时（建议 5 秒未交 token 断开）与心跳 ping/pong 间隔；
- 重连退避参数与补发批量大小；
- 信封 CBOR 的字段顺序与最短编码按 RFC 8949 §4.2.1 确定编码（2.3.2 已声明，落实现时补测试向量）。

## 排期建议

| 缺口 | 阻塞对象 | 状态 / 时机 |
|---|---|---|
| G1 登录签名格式 | 服务端 auth + 双端核心 | 已定稿 2026-12-07 |
| G2 refresh 令牌 | auth 接口冻结前 | 已定稿 2026-12-07 |
| G3 账号删除签名域 | 账号删除实现前 | 已定稿 2026-12-07 |
| G4 媒体 URL 策略 | 媒体上传/下载实现前 | 已定稿 2026-12-07 |
| G5 预密钥接口 | suite 2 | 第二阶段启动时 |
| G6 小项 | 实现文档 | 随核心开工 |

## 收口（2026-12-09）

- S0a/S0b 消息 MVP 契约经架构、Cloudflare 与服务端视角多轮评审后冻结：`CONTRACT_VERSION = 4`（43 命令 / 11 事件 / 21 错误码）。冻结文本见 [消息 MVP 契约](../contract/messaging-v1-draft.md)；S1 服务端已按 S0a 落地，WS 帧/连接登记/限流/回执账本/首帧 auth/error 帧归 S1b（3.5–4.5 天）。（2026-12-12 增补：S7 缓存清理加入 `cache_stats_get` / `cache_clear` 两条命令与 `cacheCleanupInterval` 设置，命令 45 / 事件 12，版本保持 4；见 [缓存清理设计](cache-cleanup-design.md) §4.1。）
- 本备忘 G1–G4 已于 2026-12-07 定稿并保持有效；G5（预密钥接口）不属 MVP；G6 小项按上表归实现文档。
- S0b 已完成（2026-12-09）：WS 帧协议、补发/去重与 `sync_pull`、IPC 事件增量（6→11）已在版本 4 内冻结，不另升版；详见 [消息 MVP 契约](../contract/messaging-v1-draft.md) §9–§11。
