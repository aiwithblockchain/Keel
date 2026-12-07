# Keel 讨论纪要：产品 · 身份 · 加密协议 · 后端

> 2026-12-02 ~ 12-07 的讨论整理。本文保留历史讨论过程；**已确认的决策以 [产品需求](requirements.md) 第 8 节与 [技术要求](../tech/requirements.md) 2.9 为准**，协议缺口见 [协议评审备忘](../tech/protocol-review.md)。客户端工程架构另见 [架构](../tech/architecture.md)。

## 产品定位

Keel（暂定名，龙骨）是一个点对点端到端加密聊天应用，面向北美用户。首期范围：文字消息 + 图片、语音条、视频片段；实时音视频通话暂不做，留作第二阶段评估。

## 身份：钱包即身份

- 开户流程模仿以太坊钱包：客户端本地生成 BIP-39 助记词 → 派生密钥对。助记词是唯一备份，私钥永不离开设备；丢失助记词即丢失账户，无密码找回。
- 用户唯一 ID = 公钥本身（压缩公钥 + bech32/base58 编码），不用邮箱、不用用户名；服务器无法冒充任何人。
- 不用以太坊地址的原因：地址是公钥的 Keccak-256 哈希取后 20 字节，公钥信息已丢失，无法用于 ECDH。secp256k1 密钥对本身原生支持 ECDH，钱包钥匙体系可整体沿用。
- 先例：Nostr（身份 = secp256k1 公钥）、Status（以太坊钱包钥匙做加密聊天）。
- 建议双钥匙结构：从同一助记词派生两条路径——钱包钥匙（`m/44'/60'/0'/0/0`，与 MetaMask 兼容）负责登录签名；消息钥匙（独立路径派生）专职 ECDH。签名与加密钥匙分离，避免交叉协议风险。
- 登录：无密码。私钥对服务器下发的随机挑战签名（类似 Sign-In with Ethereum 的挑战-签名流程）。

## 消息加密

- MVP 档（建议先做）：NIP-44/ECIES 式——每条消息生成临时密钥，与对方公钥 ECDH → HKDF → AEAD（ChaCha20-Poly1305 或 AES-GCM）。noble 系列库即可实现，工程可控。代价：无真正前向保密（对方私钥未来泄露，历史消息仍可被解密）。
- Signal 档（后续升级）：X3DH + Double Ratchet，每条消息密钥用完即弃，具备前向保密与后向保密，但复杂度高一个量级。
- 协议消息预留版本号，便于平滑升级。
- 媒体全程 E2E：客户端用随机对称密钥加密文件，密文上传 R2；密钥和 IV 放进对应的 E2E 消息信封里。Cloudflare 侧看到的全是随机字节。
- 服务器可见的只剩元数据：公钥、谁在何时给谁发了多大的密文、IP。E2E ≠ 匿名。

## 多设备与群聊（待定）

> 2026-12-07 决策：阶段二群聊采用 MLS（RFC 9420 / `openmls`），不自研；本节保留当时讨论，细节见 [产品需求](requirements.md) 4.4。

- 多设备：钱包模式下同一助记词导入多台设备天然都能解密；简单，但密钥扩散面大，历史消息/已读状态同步需自建。
- 群聊：阶段二采用 MLS（openmls）；成对加密 O(n²) 不适用于群聊。

## 后端：Cloudflare

- WebSocket 由 Workers + Durable Objects 承接；Hibernation API 使空闲房间不计时长费用。
- 已知限制：单个 DO 约 3.2 万条 WebSocket 连接；单条消息 ≤ 1 MiB；DO 地域固定（可用 locationHint）；超大群需分片设计。
- 存储分工：DO 内置 SQLite（会话与离线密文暂存）、D1（公钥目录）、R2（加密媒体）、Queues / Alarms（异步与定时任务）。
- 媒体通路：R2 只存客户端加密后的密文；E2E 下不使用 Cloudflare Images/Stream（均需明文）；压缩、转码、缩略图全部在客户端完成（已并入 [技术要求](../tech/requirements.md) 2.3.5）。
- 成本量级：Workers 付费计划 $5/月起，R2 出网免费，其余按量计费——以官网 pricing 为准（信息截至 2026 年初）。
- 合规（非中国用户）：有欧盟用户则涉 GDPR——R2/DO 支持 EU jurisdiction、可签 DPA；App Store 对 UGC 聊天应用的硬性要求：举报、拉黑、内容审核机制。
- 服务器角色：可信中继 + 加密信箱，全程无明文，合规压力因 E2E 而减小。

## 待定事项

> 已确认的决策见 [产品需求](requirements.md) 第 8 节与 [技术要求](../tech/requirements.md) 2.9；这里只列尚未关闭的事项。

**产品**

- 名字与商标：暂定 Keel（候选过 Whisper/Whispernet、Nocturne、Vault 系、Cipher 等），尚未做商标检索
- 昵称与头像资料分发已定：统一进服务端 account，中继明文存储（WS/HTTPS），不做 E2E 与逐次签名；头像存 R2（PRD 10.13，2026-12-07）
- 首启年龄策略已定：17+，不做年龄自述（PRD 10.6，2026-12-07）
- 阶段二排期：视频片段、文件消息、群聊（MLS；PRD 4.2/4.4）
- 群聊：阶段二采用 MLS（openmls），不自研；成员上限待定
- 多设备：二期，设备子钥匙 + 独立队列 + fan-out + ack 聚合（已定不靠共享钥匙做 ack）
- 实时音视频：第二阶段评估 Cloudflare RealtimeKit vs LiveKit / Agora

**协议与工程**

- 协议缺口 G5–G6：[协议评审备忘](../tech/protocol-review.md)（suite 2 预密钥接口、WS/重连小项）；G1–G4 已定稿（登录签名、refresh 轮换、账号删除、媒体 URL）。
- suite 2（X3DH + Double Ratchet）曲线与库选型：vodozemac / libsignal / 自研 secp256k1，单独评审
- APNs 推送链路：生产 Worker 直连 h2 已验证，真实 `.p8`/device token 端到端待验证；iOS bundle id 方案未定（Android 已定 `com.keel.app`、仅 GMS 设备）
- DO 邮箱配额校准（每邮箱 10,000 条 / 256 MiB 为初始值，需按实际限额调）
- 负载测试：单邮箱上限、alarm 清理、WS 重连补发、批量 ack

**合规与运营**

- 运营主体与司法辖区：美国实体；App Store 发布者与隐私政策数据控制者按该主体披露，主体注册与合规登记待法务/运营。
- 出口合规：`ITSAppUsesNonExemptEncryption` 与年度自分类报告（D6，待法务）
- 举报运营后台、SLA、公开联系方式（D9，待运营）
- CSAM / NCMEC / 执法请求流程（D18，待法务 + 待运营）
- 举报文案注意：suite 1 不逐条签名（可否认性），服务端无法验证作者，举报依赖用户主动附带明文——审核说明与隐私政策需如实表述
