# 消息 MVP 契约（S0a + S0b 冻结）

> 状态：**S0a + S0b 冻结（2026-12-09）**。当前 `CONTRACT_VERSION = 14`（2026-12-25 v14 彻底删除 `vault_export_wallet_key` 与 `VaultExportWalletKeyResponse`，命令 67→66，事件/错误码不变；2026-12-24 v13 拉黑/解除设计 v4，新增 `blocked`/`BLOCKED` 并调整关系/block 语义，见 [拉黑/解除设计](../tech/block-unblock-redesign-20261224.md) §4）。
> 2026-12-09 按 Cloudflare 评审补齐：TTL 锚点、429 码集、状态权威、限流可观察面、幂等边界、challenge 生命周期、refresh 幂等窗、access 形态、requestId、`serverSeq` 上限、开发 TTL 拆分。
> 2026-12-09 S0b 冻结：WS 帧协议（§9）、补发/去重与 `sync_pull`（§10）、IPC 事件增量 6→11（§11）；当时版本为 4，关闭码不属于 21 个 IPC 错误码。2026-12-12 增补 `connection-error`（§9/§11），事件合计 12，当时版本不变。
> 已知例外：refresh 幂等窗内的后继 token 以 AES-GCM 密文短暂存于 D1 `refresh_rotations`（10 分钟，见 §4），其余 token 仍只存 hash。
> 2026-12-11 媒体消息增补（S6，当时 `CONTRACT_VERSION` 保持 4）：`message_send` 增加 `kind:"media"` 变体与附件引用；`Message` 增加 `kind` 与 `attachments`；`POST /v1/messages` 的 `kind=media` 外层仍只暴露 kind 与密文大小，附件对象经不透明 `mediaIds` 关联并重锚媒体 TTL。
> 依据：[消息 MVP 计划](../tech/messaging-mvp-plan.md)、[技术要求 2.3/2.4/2.11](../tech/requirements.md)、[协议底座评审](../tech/protocol-review.md)。
> 本文件冻结两批：HTTP API、错误体与映射、TTL/幂等、token 轮换与吊销、首登语义、命令表、日志字段（S0a）；WS 帧、补发/去重、IPC 事件（S0b）。当前 `CONTRACT_VERSION = 14`（初版冻结为 4；v12 增 `account_delete_unlock`；v13 拉黑/解除设计 v4；v14 删除 `vault_export_wallet_key`）。
> 2026-12-17 B1-0 协议/契约增补（`CONTRACT_VERSION` 7→8）：内层可选 `exp`（仅文本/图像/语音，出站白名单 86400/604800，入站边界见 §8 与技术要求 2.3.3/2.6.5）、固定向量新增 `suite1-text-exp`/`suite1-media-exp`（既有 2 条逐字节不变）、新增 IPC 事件 `messages-expired`（§11，事件 13→14）。命令数 60、错误码 23、WS 关闭码 10 与服务端契约均不变。
> 2026-12-17 v9 契约冻结（`CONTRACT_VERSION` 8→9，并入 B2 + C-17/C-18 + NL）：`MessageRequest` 增 `peerAvatarId`（B2）；内层 `atts[].fn` 可选文件名字段与 `MessageAttachment.filename`（C-17）；内层 `exp` 出站白名单扩为 `86400|259200|604800`（入站仍 `1..=604800`，`0` 永不写内层）；设置值白名单扩为 `null|0|86400|259200|604800`（`0` 为仅本机的「下次登录」sentinel）；固定向量追加第 5 条 `suite1-media-filename`（旧 4 条逐字节不变）。命令数 60、事件数 14、错误码 23、WS 关闭码 10 与服务端契约均不变。
> 2026-12-21 v10：新增 `account_delete_status` 命令（命令数 60→65〔旧表 61 为未同步快照〕；事件仍 14、错误码 23、WS 关闭码 10 不变）。
> 2026-12-23 v11 方案 A 推送点击直达（`CONTRACT_VERSION` 10→11）：新增只读 IPC 命令 `message_peer_get`（命令数 65→66，见 §6），按本地消息 ID 返回 `{ address?, relation? }`（不联网、不解密、不返回内容/时间/类型）；既有事件 `push-wake` payload 扩展为可选 `{ messageId?: string }`（无字段仍 `{}`，事件数仍 14）；服务端推送 payload 仅新增随机消息 ID `mid`（详见 [push-v1-draft.md](push-v1-draft.md) §1.1a/§3）。错误码 23、WS 关闭码 10 与既有 HTTP 契约不变。
> 2026-12-23 v12 账号删除恢复解锁：新增 IPC 命令 `account_delete_unlock`（命令数 66→67，`CONTRACT_VERSION` 11→12；删除恢复锁定态专用正常密码解锁，只认正常密码槽位，duress/错密码返回 `AUTH_FAILED` 不擦除、不锁、不写 marker，语义见 [account-report-v1-draft.md](account-report-v1-draft.md) §2.5）。事件 14、错误码 23、WS 关闭码 10 与服务端契约不变。
> 2026-12-24 v13 拉黑/解除设计 v4（`CONTRACT_VERSION` 12→13）：新增服务端稳定码 `blocked`（HTTP 403，错误体不携带方向/地址/时间戳）与客户端 `ErrorCode::Blocked` 序列化 `"BLOCKED"`（错误码 23→24）；命令仍 67（`block_list` 请求可选 `{localOnly?: boolean}`，响应含本地保护项）、事件仍 14、WS 关闭码 10/WS server error 6 不变。删除 `cooldownUntil` 与 24 小时冷却；保留早期 `(from,id)` dedup 并收窄为仅同 recipient 命中返回前补双向 active block 检查；新 id 的 block 检查位于收件人存在性后、收件人限流与请求配额前；`/v1/relations` 移除 active block 过滤，`toRelation` 优先级改为 `accepted > requestedIn > requestedOut > rejected`；`request_reject` 先查 accepted 再处理 active 幂等；block/unblock 不向被拉黑方推事件，pending 清理写中性 `undelivered` 并按实际插入行推送；媒体上传增加 active block 门禁。完整口径见 [拉黑/解除设计](../tech/block-unblock-redesign-20261224.md) §4。
> 2026-12-25 v14 彻底删除导出钱包私钥（`CONTRACT_VERSION` 13→14）：删除 IPC 命令 `vault_export_wallet_key` 与 `VaultExportWalletKeyResponse`（命令数 67→66，见 §6），不保留旧命令兼容（当前未发布）；恢复短语导出命令 `vault_export_mnemonic` 保留，入口移入 Account 页 DANGER ZONE。UI 事件 14、错误码 24、WS 关闭码 10/WS server error 6 与服务端契约均不变。

## 1. HTTP API（MVP 子集）

- 所有请求与响应 JSON；`Authorization: Bearer <access>`；`content-type: application/json`。
- 二进制字段（pk、challenge、sig、id、信封）一律 base64url 无填充。
- 地址一律为完整 bech32m 字符串（`kl1…`，测试网 `klt1…`）：canonical 小写，输入接受全大写，界面统一大写展示（`KL1…`）。主网 64 字符、测试网 65 字符（2026-12-12 用户拍板：bech32m 不变，仅换 HRP；内核与服务端严格只收 `kl`/`klt`）。测试网 `klt` 仅为服务端兼容，客户端一律只产生/使用 `kl1`（64 字符）。
- 例外：`vectors/suite1-envelope.json` 的 `from`/`to` 为不透明占位，其 AAD 内嵌 ASCII，改字符串会破坏 `ct` 自洽，本批保持不动。
- 时间戳为毫秒整数（UTC）。

| 方法 | 路径 | 鉴权 | 请求 | 成功响应 |
|---|---|---|---|---|
| GET / HEAD | `/v1/health` | 无（公开只读探针） | — | `200 {"ok":true}`，`cache-control: no-store`；`HEAD` 仅回头部；其他方法 `405` + `Allow`；不触 D1/R2，不含版本或环境信息。2026-12-13 staging 上线验证（提交 `ac9982e`，部署版本 `1a726d4e-0521-4187-9777-3cd8c0cc2cd8`），prod 随下批服务端变更 |
| POST | `/v1/auth/challenge` | 无 | `{ pk }`（33B 压缩公钥） | `{ challengeId, challenge, iat, expiresAt, purpose:"login" }`；`iat` 为 Unix 秒整数，客户端原样签入 |
| POST | `/v1/auth/verify` | 挑战签名 | `{ challengeId, sig }`（64B `r‖s`，低 S） | `{ address, accessToken, accessExpiresAt, refreshToken, refreshExpiresAt, isNewAccount }` |
| POST | `/v1/auth/refresh` | refresh | `{ refreshToken }` | 同 verify 的 token 字段（不含 `isNewAccount`） |
| GET | `/v1/directory/{addr}` | access | — | `{ address, exists, suites }`；未知地址 `exists:false`、`suites:[]`，恒 200 |
| POST | `/v1/messages` | access | `{ envelope, mediaIds? }`（CBOR 信封的 base64url；`mediaIds` 仅 `kind=media`，见 §6.2.3） | `202 { id, serverSeq, receivedAt }` |
| POST | `/v1/messages/status` | access | `{ ids: [b64url(16)] }`（≤200 条） | `{ statuses: [{ id, status }] }`；`status ∈ delivered\|undelivered\|expired`，仅返回调用方自己发出的消息，其余 id 忽略不回 |
| GET | `/v1/ws` | access（仅首帧 `auth`） | —（升级 WebSocket） | 101；禁止 query/头传 token |
| POST | `/v1/ack` | access | `{ ids: [b64url(16)] }` | `{ acked: [id] }`；幂等 |
| GET | `/v1/requests` | access | — | `{ requests: [{ peer, receivedAt, id }] }`（不含明文） |
| GET | `/v1/relations` | access | `?cursor=&limit=`（见 §10.1） | `{ relations: [{ peer, state, updatedAt }], next? }` |
| POST | `/v1/requests/{peer}/accept` | access | `{}` | `{ acceptedAt }` |
| POST | `/v1/requests/{peer}/reject` | access | `{}` | `{ blockedAt }` |
| POST | `/v1/block/{peer}` | access | `{}` | `{ blockedAt }` |
| DELETE | `/v1/block/{peer}` | access | — | `{ unblockedAt? }`（无冷却；未拉黑过省略） |
| GET | `/v1/block` | access | — | `{ blocks: [{ address, blockedAt }] }`（仅本方 active blocks；完整响应） |

约束：

- 发信校验顺序（v13，详见 [拉黑/解除设计](../tech/block-unblock-redesign-20261224.md) §4.2）：token→地址；`envelope.from == token 地址`；按 `(from_addr,id)` 只读查重（命中且 `to` 一致时，在返回原 202/终态前补双向 active block 检查：active → 403 `blocked`，无 block → 完全沿用原响应，不再重校验会员/媒体/限流/存在性/配额；`to` 不一致 → 409）；`envelope.to == 目标收件箱地址`；尺寸/版本/`kind`；`kind=media` 先判会员（非会员 403 `membership_required`，先于目录/拉黑/关系）并校验 `mediaIds`（§6.2.3）；发件人分钟/日限流；收件人存在性（不存在/不可用 → 403 `forbidden`，不伪装 blocked）；双向 active block（新 id → 403 `blocked`，位于存在性后、收件人入站限流与请求配额前）；收件人入站限流 + `evaluateSendGate`（去 cooldown；过期请求惰性清理保留）；请求路径（媒体需 accepted、每对 1 条 → 429、首条 text-only ≤4 KiB、请求日/周配额）；单批插入守卫；全部通过才落库。正常 blocked 新 id 在 block 步直接返回、不扣收件人桶；竞态下收件人限流/请求配额可能已作为独立 batch 扣减（如实断言、不可回滚）；早期 dedup 命中不消耗配额。
- 未注册地址仍 403 `forbidden`；只有 active block 返回 403 `blocked`（`{"error":{"code":"blocked","message":"Blocked"}}`），不得泄露拉黑方向、地址或时间戳。
- `POST /v1/messages` 的 `202` 表示 D1 已持久化（消息行 + `serverSeq`），不代表对方已收；DO 推送失败不回滚。送达回执走 WS（§9），为 best-effort 提示。
- 媒体上传接口不在本批（S6 由媒体契约定义）；本批只定义媒体消息的信封、`mediaIds` 关联与 `message_send` 形状。
- 首条陌生请求（通过 16/64 KiB 检查后）：先做 media 会员判断——非会员发 media 一律 403 `membership_required`；会员才继续。收件人存在性后先判 active block → 403 `blocked`；无 block 再判该对是否已有待处理请求，有 → 429；无待处理时仅 `kind=text`：会员发 media → 403 `forbidden`（媒体不能作为首条请求）；`4 KiB < 文字密文 ≤ 16 KiB` → 403（策略上限，不是 413）。已接受 + media 才允许（会员）。
- 拉黑/解除相关错误体不得包含 peer 地址、内容或密钥；仅 `requestId`/状态码。block/reject 不向被拉黑方推送 `relation`/`request` 事件；批内实际删除的 pending 插入中性 `undelivered` 回执，仅按实际插入行向请求方推送（不覆盖 delivered/terminal、不含原因/方向）；自然过期仍为 `expired`。
- `/v1/ws` 只接受 Upgrade；普通 GET 返回 426，映射 `NETWORK`。S1 仅握手桩；S1b 起按 §9 实现完整帧协议（首帧 auth、帧类型、resume、回执、关闭码）。

## 2. 错误体与映射

服务端错误体（所有非 2xx）：

```json
{ "error": { "code": "rate_limited", "message": "optional", "retryAfterMs": 1200, "requestId": "..." } }
```

- `code` 为服务端稳定小写蛇形码；`message` 不面向用户、可省略；`retryAfterMs` 仅限流时出现；`requestId` 为 UUID v4，同一值回显在响应头 `X-Request-Id`，不含用户信息。
- 服务端码与 HTTP 状态固定：`invalid_request` 400、`unauthorized` 401、`forbidden` 403（通用，不解释原因）、`blocked` 403（v13：仅双向 active block；`message:"Blocked"`，不携带方向/地址/时间戳）、`membership_required` 403、`not_found` 404、`method_not_allowed` 405、`conflict` 409、`payload_too_large` 413、`upgrade_required` 426、`rate_limited` 429（同时带 `Retry-After` 秒）、`mailbox_full` 429（同时带 `Retry-After` 秒）、`internal` 500、`unavailable` 503。`FORBIDDEN` 仅保留用于未注册地址等旧面；未知地址不伪装 `blocked`。
- 请求体不是合法 JSON、`content-type` 不是 `application/json`、字段类型/未知字段不合法：一律 400 `invalid_request`，不另设码。
- 客户端（core）映射为 `CommandError`：

| 服务端 | core `ErrorCode` |
|---|---|
| 400 `invalid_request` | `INVALID_INPUT` |
| 401 `unauthorized`（refresh 后仍失败） | `AUTH_FAILED` |
| 403 `forbidden` | `FORBIDDEN`（通用失败；未注册/不可用/目录等旧面） |
| 403 `blocked` | `BLOCKED`（v13 新增；客户端 `ErrorCode::Blocked`，序列化 `"BLOCKED"`；发送/媒体等返回专属被拉黑错误） |
| 403 `membership_required` | `MEMBERSHIP_REQUIRED` |
| 404 `not_found` | `NOT_FOUND` |
| 405 `method_not_allowed` | `INVALID_INPUT` |
| 409 `conflict` | `CONFLICT` |
| 413 `payload_too_large` | `INVALID_INPUT` |
| 426 `upgrade_required` | `NETWORK` |
| 429 `rate_limited` | `RATE_LIMITED`（`retryAfterMs` 透传） |
| 429 `mailbox_full` | `RATE_LIMITED`（`retryAfterMs` 透传；收件箱腾空后可重试） |
| 503 `unavailable` | `NETWORK`（可重试；客户端用同一 `id` 重试） |
| 500 / 未知 code | `INTERNAL` |
| 传输失败、超时、DNS、TLS | `NETWORK` |
| WS 鉴权失败 / 关闭码 4401 | `AUTH_FAILED` |

- 未知服务端码一律按 `INTERNAL`；未注册/账号不可用仍 403 `forbidden`；只有 active block 返回 403 `blocked`（不得把 403 默认一律映射成 `blocked`，仅显式 `blocked()`）。
- `FORBIDDEN` 为早期新增错误码（20→21）；v13 新增 `BLOCKED`（23→24，`ALL_ERROR_CODES` 共 24），旧 v12 客户端收到未知 `blocked` 按失败关闭 `INTERNAL`，不得猜测为 blocked；旧客户端不识别 `BLOCKED` 仅影响自身覆盖，禁止 v12/v13 混跑。

## 3. TTL 与幂等

- 消息 `id` 为 128 位随机数；重试复用同一 `id`（可重新加密，但 `id` 与 `from` 不变）。
- 服务端按全局唯一索引 `(from_addr, id)` 去重（落在 `messages` 或独立 `message_ids` 表）：重复请求返回 `202` 与同一 `serverSeq`，不重复入队、不重复推送；冲突时比较 `to`，不匹配 → 409 `conflict`，匹配 → 返回同一 seq。查重在任何关系/限流判断之前只读执行；**v13 收窄**：命中且 `to` 一致时，在返回原 202/终态前**仅补一次双向 active block 检查**——active → 403 `blocked`；无 block → 完全沿用原响应（不再校验会员/媒体/限流/存在性/配额），因此已投递消息无 active block 时重试仍 `202` + 原 `serverSeq`，首条待处理重试不受每对 1 条限制；`to` 不同一律 409。早期 dedup 命中不消耗发件人/请求/收件人配额。
- **TTL 锚点**：服务端只认 `receivedAt + 7d`。`receivedAt` 在 D1 插入时确定；信封内层 `exp` 服务端不可见，也不参与服务端过期；客户端 `exp` 只能让本地提前丢弃，不能延长服务端 7 天。服务端不信任客户端时钟。
- ack 幂等：已 ack 的 id 视为成功；`acked` 返回收到的 id 集合（含已处理）。服务端只处理属于调用者收件箱（`to == token 地址`）的 id；其他收件箱的 id 忽略且不出现在 `acked`，不报错、不泄露。
- ack 只清空该消息的密文/内容，保留 `(from_addr,id)`、`to`、`serverSeq`、`receivedAt` 等元数据至 7 天；`to` 是重试查重比较所需字段，去重锚点不得随 ack 消失。
- 请求 7 天未处理 → 过期并删除；发件人可重试（受全局限流）。
- **拉黑/解除无冷却（v13）**：解除立即生效，无 24 小时冷却/`cooldownUntil`；已接受会话直接恢复通信；未接受者可按首次请求流程立即重新发起。拉黑即时生效，保留 accepted 基础关系与历史，只清 pending；拉黑期间双向发送均 `403 blocked`；服务端不因 block 修改/删除 `requests` 中的已 accepted 关系。
- 收件箱配额：每收件箱待处理 ≤ 10,000 条或 256 MiB；每对 ≤ 100 条；满 → 429 `mailbox_full`（映射 `RATE_LIMITED`，`Retry-After` 至少 60 秒，收件人 ack 后才可能恢复）。
- `serverSeq` 由 D1 在消息插入的同一批内分配（每收件人 `seq_counters(address, next_seq)`），收件人维度单调递增，JSON 中按 number 传，上限 `2^53-1`（避免 JS 精度丢失）。服务端不得发出超过该值的 `serverSeq`；异常时失败关闭（500 `internal`）并告警，不回绕、不截断。

### 3.1 幂等边界（逐条）

| 场景 | 行为 |
|---|---|
| 重复发送同一 `(from, id)` | 202，返回首次的 `serverSeq`/`receivedAt`，不重复入队或推送 |
| 同一 `(from, id)` 换了 `to` | 409 `conflict` |
| 重复 accept | 200，返回同一 `acceptedAt` |
| 对已接受会话再 accept | 200，同上（幂等） |
| 已接受会话 reject（即使本方已有 active block） | 409 `conflict`（accepted 优先于 active 幂等；拉黑请用 `block_add`） |
| 重复 reject / 无 accepted 且已有 active block 再 reject | 200，返回同一 `blockedAt` |
| 对已接受会话 reject | 409 `conflict`（拉黑请用 `block_add`，避免一条命令叠加两种语义） |
| accept 一个已拉黑自己（或已被自己拉黑）的 peer | 404 `not_found`（没有待处理请求；不区分拉黑/不存在；批内 active block 守卫） |
| accept/reject 不存在的 peer 或无待处理请求且无 active block | 404 `not_found`（与目录查询一致，不泄露存在性） |
| accept/reject 自己 | 400 `invalid_request` |
| 发送给自己 | 400 `invalid_request` |
| 重复 block_add（已 active） | 200，返回同一 `blockedAt`；不重复清理/推送，无冷却；先 unblock 再 block 取新 `blockedAt` |
| block 不存在地址 | 200（本地黑名单，不做存在性校验，避免成为目录探测） |
| block 自己 | 400 `invalid_request` |
| 重复 unblock（已解除） | 200，返回原 `unblockedAt`（无 `cooldownUntil`；不重置关系） |
| unblock 从未拉黑 | 200，省略 `unblockedAt`（或 null），无冷却字段 |

### 3.2 限流（可观察面冻结）

- 窗口：固定 60 秒；日/周/小时配额按自然窗口（UTC）或滑动窗口由 S1 实现，但 `Retry-After` 必须为「距窗口重置的秒数」，至少 1。
- 命中一律 429：通用配额用 `rate_limited`，收件箱满用 `mailbox_full`；两者都带 `Retry-After`，并映射 `RATE_LIMITED`。
- key 维度与配额（来自技术要求 2.4.6，S1 在此框架内校准数值需同步改本文）：

| 维度 | key | 配额 |
|---|---|---|
| 登录挑战 | IP + 地址 | 10 次/小时 |
| 目录查询 | IP + 令牌 | 60 次/小时 |
| 已接受会话发送 | 全局发件人 | 60 条/分钟、2,000 条/天 |
| 收件箱入站 | 收件人 | 300 条/分钟 |
| 新请求发起 | 全局发件人 | 5 条/天、20 条/周 |
| 单对未接受 | `(from, to)` | 1 条 |
| 单收件人待处理请求 | 收件人 | 20 条 |
| WS 连接尝试 | 账号 + IP | 10 次/分钟（S1 起） |

- 计数权威在 D1 `rate_counters`（`key`、`window_start`、`count`），用原子 UPSERT 递增；账号 DO 的 `rate_windows` 仅作热缓存，驱逐后从 D1 重建。**全局发件人维度必须查 D1**，不得只看收件人 DO，否则换收件人即可绕过。收件箱与单对状态仍在收件人 DO，计数同样回写 D1。
- **WS 连接尝试两段式 key（S1b 实现注记）**：账号在首帧 `auth` 后才可知，故在升级前按 IP 单维 10 次/分钟计数，超限直接 HTTP 429 + `Retry-After`、不建连；首帧 `auth` 通过后再按 账号 + IP 10 次/分钟计数，超限先发 `error{RATE_LIMITED}` 再 4429，`retryAfterMs` 同写 close reason。配额本身仍是 10 次/分钟，两段只解决「账号尚不可知」的可见性。
- **每账号并发连接 ≤3（S1b 实现注记）**：属资源保护而非配额；超限以 1001 关闭最旧连接，不拒绝新连接。
- **配额分级**：严格类——窗口配额（5 条/天、20 条/周等）由 D1 `rate_counters` 原子 UPSERT；未接受单对 1 条由插入批内的「无待处理请求」守卫严格保证：未接受且未被拉黑时 pending 命中 → 429，与 block 同时命中按 403（不泄露，分类见 §3.3）。库存类——每对 ≤100（已接受）、单收件人待处理 ≤20、收件箱 ≤10,000 条/256 MiB——MVP 采用先读后插，允许并发小超限，记录为残余风险，**不作为安全边界**。

### 3.3 存储分层与发信顺序

- **D1 = 权威持久态**：accounts/目录、messages（外层信封密文、`serverSeq`、`receivedAt`、过期时间、ack 标记）、`seq_counters`、requests、blocks、challenges、refresh family/token hash 与 `refresh_rotations`（10 分钟密文例外）、devices、`rate_counters`。TTL、过期与吊销清理均在 D1 侧执行（Cron + 读时惰性）。
- **每账号 DO = 实时态**：`rate_windows` 热缓存、收件箱/单对配额状态、WS 连接与 fanout。DO 不持久化消息、密文或元数据，也不分配 `serverSeq`；被驱逐后从 D1 重建。
- **发信顺序（v13，批内原子）**：先按 `(from_addr, id)` 只读查重（命中且 `to` 一致时返回前补双向 active block 检查：active → 403 `blocked`，无 block → 原 202/终态；`to` 不一致 → 409）。未命中继续：`to` 等值 → 尺寸/版本/kind → kind=media 会员 → mediaIds 校验 → 发件人限流 → 收件人存在性（403 `forbidden`）→ 双向 active block（403 `blocked`）→ 收件人入站限流（独立 batch 扣减）→ `evaluateSendGate`（去 cooldown）→ 请求路径（每对1条/首条 ≤4 KiB/请求配额）→ 消息插入批。插入批①先查 `(from_addr,id)`：存在则返回 202/409，不得判 403；②不存在则带 `NOT EXISTS`（block/关系；未接受另加无待处理请求）条件插入并分配 `next_seq`；③ `changes()=0` 先重读 `(from_addr,id)`（存在→202/409），不存在再分类：active block → 403 `blocked`，未接受且已有 pending → 429，两者同时命中按 `blocked`（不泄露）；都未命中视为竞态重试一次或 500。正常 blocked 新 id 在 block 步返回、不进入收件人限流/请求配额；竞态下已独立扣减的收件人/请求配额不可回滚（如实断言）。并发或重试同一 id 只有一侧 `changes()=1`。
- **block/reject 独立成批**：block/reject 是独立 D1 批；消息插入批内 `NOT EXISTS` 守卫读取已提交的 block/关系状态。block 已提交且不存在同 id 行时插入 `changes()=0` → 403 `blocked`、不得落库；先插入后 block 的已落库消息自然保留，不回删。pending 清理回执统一中性 `undelivered`（block/reject 批内实际删除的行按实际插入行推送，自然过期保留 `expired`）。
- 202 在 D1 提交后返回；DO 推送是提交后的尽力步骤，失败不丢消息，由重连补发/`sync_pull` 恢复（§10）。**S1 只保证 D1 持久化与 ack 幂等；推送丢失后的补发属 S0b。**
- 具体表结构、索引与迁移归 S1；本文冻结字段锚点（`messages.serverSeq`、`messages.receivedAt`、全局唯一索引 `(from_addr, id)`、`seq_counters(address, next_seq)`、`refresh_rotations`、`rate_counters`）与上述顺序。

### 3.4 Challenge 生命周期

- 每次 `/v1/auth/challenge` 生成 32B 随机挑战，TTL 5 分钟，绑定 `pk` 推导出的地址与 `purpose`。
- MVP 中 `purpose` 仅 `"login"`；`"delete"` 挑战按技术要求 2.11.3 走账号删除流程（S5），不与登录挑战混用。
- 存储由 D1 承载；首次 verify 用单条条件更新原子消费（`consumed_at IS NULL`），无论验签成功与否都作废；**已消费的 challenge 再次 verify 一律 401，不得幂等返回首次结果**。
- 过期清理：读时惰性删除 + 定期清理任务；已消费 challenge 保留 **24 小时（86,400 秒）**（从 `consumed_at` 起算），仅用于识别「已消费」与排障，**不是放行依据**；**已消费、未知或已过期 challenge 一律 401 `unauthorized`（幂等拒绝）**，不得返回成功或首次结果。
- 客户端不得复用 challenge；verify 失败必须重新申请。

### 3.5 开发环境 TTL

- `DEV_MESSAGE_TTL_SECONDS` 只缩短消息过期；请求过期另设 `DEV_REQUEST_TTL_SECONDS`，两者可独立设置，生产默认均为 7 天。

### 3.6 客户端锁、重启与启动对账（S2 冻结）

- **锁语义**：`Locked`（手动锁、超时锁、息屏锁）只关闭本地库、清 access 与内存会话状态，**保留 refresh token**——它静态存放于系统安全存储（Keystore/Keychain），且锁定时网络门已关闭；`Wiped`（duress 擦除）才清除 refresh token 并保持失败关闭。
- **`session_status` 地址回退与 `loggedIn` 口径**：重启后内存会话为空；解锁态下 `address` 回退为 `vault.chat_address()`。`loggedIn` 仅在「refresh 凭证存在 + 凭证内绑定地址与 `vault.chat_address()` 的 canonical 小写 kl1 精确相等 + `refreshExpiresAt` 未过期」三条件同时成立时为 true。凭证以带版本值（`v=1`：token、绑定地址、refresh 过期时间）与 token 原子持久化在同一系统安全存储项内，登录与每次 refresh 轮换同步写回。**锁定态取不到库地址，`loggedIn` 一律 false（有意变更），但不清除凭证；解锁后离线即可恢复 true**。地址不一致时 best-effort 清除并 false；过期只报 false、读路径不清（下一次 refresh 的预检查清除）；旧版裸 token 或其他不可解析值 fail-closed 清除并视为未登录（一次性重新登录属预期迁移）；`v>1` 的较新格式不清除、按不可用处理（防止降级误擦）。AUTH_FAILED 仍走独立错误事件，不用 `loggedIn` 表达。不设独立 restore 命令，首次 WS 连接经 `access_token_for_ws()` 自动 refresh。
- **启动对账**：打开本地库后，`direction=out` 且 `status='sending'` 的行一律置 `failed`（可 `message_retry`），避免进程重启后悬挂发送态。
- **发送方关系标记**：`message_send`/`message_retry` 投递成功且该 peer 基础关系为 `none` 时，本地置 `requested`（已 `accepted` 不变；本人拉黑叠加由 `local_blocks` 独立维护），供会话列表显示「等待接受」；随后到达的 `delivered` 回执再把它提升为 `accepted`（§9）。

## 4. Token 轮换与吊销

- access 10–15 分钟，仅存 core 内存；refresh 30 天绝对上限，存系统钥匙串（Android Keystore/EncryptedSharedPreferences、iOS Keychain）。
- **access token 形态由服务端自选**（opaque 或 JWT）；客户端**不得解析**，只作 `Bearer` 使用，过期时间以响应字段 `accessExpiresAt` 为准。
- 服务端保留过期 access token 的校验/吊销记录（hash 或 jti）**24 小时（86,400 秒）**，从 `accessExpiresAt` 起算，仅供幂等拒绝与排障；**无论保留期是否已过、记录是否存在，过期或未知 access token 一律 401**，保留期不是安全依赖。
- refresh 为 256 位不透明 token；服务端只存 hash（唯一例外见下条：10 分钟幂等窗内的后继 AES-GCM 密文）；`POST /v1/auth/refresh` 原子轮换，旧 token 立即失效。
- 客户端 single-flight；服务端幂等窗固定 **10 分钟**，窗内重放旧 refresh 返回**同一后继 token**。D1 单批完成建行与轮换：`INSERT INTO refresh_rotations(old_hash, rotation_id, idem_until) VALUES(?, NULL, now+600) ON CONFLICT(old_hash) DO NOTHING` → 条件 UPDATE CAS（`rotation_id IS NULL` 且 family 未吊销）写入 `rotation_id`、`family_id`、`new_hash`、`new_token_ct`、`new_token_iv`、`rotated_at`、`idem_until = now+600` → 同一批把旧 token hash 标记 `used_at`（防止清理后旧 token 被当作新 refresh）→ 输家按 `old_hash` 读胜者行并返回同一后继。`rotation_id` 是胜者标记列，避免同毫秒时间戳歧义。字段：`old_hash`（PK）、`family_id`、`new_hash`、`new_token_ct`、`new_token_iv`、`rotated_at`、`idem_until`、`rotation_id`。
- `new_token_ct` 为后继 token 的 AES-GCM 密文（**「只存 hash」的有意例外**，仅存 10 分钟）：`new_token_iv` 为 12B 随机 IV，AAD 绑定 `UTF8("keel/refresh/v1") || old_hash || family_id`；同一 Worker secret 下不得复用 IV。窗内解密返回同一后继；超窗或 family 已吊销 → 吊销 family 并 401。family 吊销时按 `family_id` 清理；`idem_until < now` 的记录由 Cron 与读时惰性删除，不等 family 吊销。`new_token_ct`/`new_token_iv` 不写日志、不导出。
- 长期 token 表仍只存 hash；10 分钟密文记录与 token 原文不进入日志、事件或 UI。
- 吊销触发：登出、改密码、duress 擦除、账号删除、新设备登录（MVP 单设备：新登录吊销旧 refresh family）。生物识别失效不吊销。
- `session_logout` 先清除平台安全存储中的 refresh token 再清会话；清除失败返回 `INTERNAL` 且会话保持登录（本地登出未完成，UI 提示后可重试），不得在 token 仍可用时报 `loggedOut: true`。4401/4409 等内部触发的登出不因 token 清除失败额外报错（refresh 401 仍返回 `AUTH_FAILED`），清除按 best-effort。
- WS 过期重连给短暂宽限；401 后 core 只尝试一次 refresh，失败则登出并返回 `AUTH_FAILED`。
- token 原文不得进入日志、事件或 UI。

## 5. 首次登录语义

- 不存在单独注册接口：`POST /v1/auth/verify` 通过即视为登录；地址不在目录时，服务端在同一事务内创建账号与目录行，响应 `isNewAccount: true`。
- 目录的 `pk` 由 challenge 绑定并验签，服务端从 `pk` 推导地址，不接收客户端传入地址。
- 已存在地址登录只更新设备/token 状态，不覆盖昵称、头像、会员等账号数据。
- 首登与后续登录的错误面一致：无效签名/过期挑战一律 401 `unauthorized`，不区分「新/老账号」。

### 5.1 客户端持久化与 202 职责

- `message_send` 先在本地库写入消息行（`id`、`clientId`、`to`、状态 `sending`、明文仅按本地加密策略保存），再发起 HTTP；HTTP 202 后把状态置 `sent` 并记录 `serverSeq`/`receivedAt`。UI 不得在无本地行时显示已发送。
- 收到信封时先持久化密文，再解密到内存并 ack；持久化失败不 ack，服务端保留到 7 天 TTL。
- 进程崩溃/重启后，`sending` 状态的行按 `clientId` 与服务端去重对齐：同 `clientId` 已有服务端记录则转为 `sent`，否则允许重试。
- 202 只表示服务端已持久化并入队；送达以 D1 消息状态为准，WS 回执仅为 best-effort 提示（§9/§10）。

## 6. IPC 命令表（初版冻结 60 条；当前 v14 共 66 条）

两个安全预览命令 `vault_secret_preview_begin` / `vault_secret_preview_end` 见 [ipc-matrix §1.4](ipc-matrix.md)；地址校验命令 `address_validate` 见 [ipc-matrix §1.5](ipc-matrix.md)。

vault/push/settings/media 维持既有 25 条；本批新增 29 条（2026-12-14 补资料 4 条）；2026-12-21 v10 增 `account_delete_status`（v10 实际 65，旧表 61 为未同步快照）；2026-12-23 v11 增只读 `message_peer_get`（66）；v12 增 `account_delete_unlock`（67，删除恢复锁定态专用，见 [account-report-v1-draft.md](account-report-v1-draft.md) §2.5）；v13 不新增命令，`block_list` 入参增加可选 `{localOnly?: boolean}`；v14 删除 `vault_export_wallet_key`（67→66，不保留旧命令兼容；`vault_export_mnemonic` 保留）：

| 命令 | 入参 | 响应（S0a 约定） |
|---|---|---|
| `network_enable` | `{}` | `{ enabled: boolean }`（未解锁/引导态返回 `enabled:false` 且门保持关闭；keystore 读取/解析或存储故障返回 `INTERNAL`，文件超限返回 `INVALID_INPUT`） |
| `session_status` | `{}` | `SessionStatus`（含地址、登录态、token 过期时间、可选 `connectionError { closeCode, at }`，不含 token） |
| `session_login` | `{}` | `SessionStatus` |
| `session_logout` | `{}` | `{ loggedOut: boolean }` |
| `conversation_list` | `{}` | `{ conversations: ConversationSummary[] }` |
| `message_list` | `{ address, beforeSeq?, limit }` | `{ messages: Message[], hasMore }` |
| `message_send` | `{ to, clientId, kind:"text", text }` / `{ to, clientId, kind:"media", text?, attachments }` | `{ id, status, sentAt? }` |
| `message_retry` | `{ id }` | `{ id, status }` |
| `message_ack` | `{ ids }` | `{ acked: string[] }` |
| `conversation_mark_read` | `{ address }` | `VaultStatus` 之外的 `{ address, unread: 0 }` |
| `sync_pull` | `{ cursor, limit? }` | `{ changes, nextCursor, resync }` |
| `request_list` | `{}` | `{ requests: MessageRequest[] }` |
| `relations_sync` | `{ cursor? }` | `{ updated: number, next?: string }`（关系状态同步，见 §10.1；2026-12-14 补） |
| `profile_get` | `{}` | `{ nickname?, avatarId?, effectiveAvatarId, avatarSource, updatedAt? }`（`avatarId` 为存值，`effectiveAvatarId` 为生效值；2026-12-14 补） |
| `profile_set` | `{ nickname?: string\|null, avatarId?: number\|null }` | 同 `profile_get`（缺省键=不改，显式 `null`=清除；`nickname` 空串 `INVALID_INPUT`） |
| `peer_profile_get` | `{ peer }` | `{ nickname?, avatarId?, effectiveAvatarId, avatarSource, note? }`（`peer` 经 canonical 规范化，非法 `INVALID_INPUT`） |
| `contact_note_set` | `{ peer, note?: string\|null }` | `{ peer, note?, updatedAt? }`（`null` 或空串删行；仅本机） |
| `request_accept` | `{ peer }` | `ConversationSummary` |
| `request_reject` | `{ peer }` | `{ blockedAt }`（已 accepted → 409，即使已有 active block；无 accepted 且有 pending → 拉黑、中性 undelivered、清除旧 pending） |
| `block_add` | `{ address }` | `BlockedAddress`（`{ address, blockedAt }`） |
| `block_remove` | `{ address }` | `BlockRemoveResponse`（`{ unblockedAt? }`；无 `cooldownUntil`；未拉黑过则省略；有未决清理 marker 时先完整同步成功后 DELETE，失败保留保护锁并返回可重试错误） |
| `block_list` | `{ localOnly?: boolean }`（可省略） | `{ blocks: BlockedAddress[] }`（`localOnly:true` 仅读本地 `local_blocks` 不联网；缺省/false 联网拉 `/v1/block` 校准；**两者均返回本地有效 `local_blocks`（含未决保护项）**） |
| `directory_lookup` | `{ address }` | `{ address, exists, suites }` |
| `message_peer_get` | `{ messageId }` | `{ address?: string, relation?: Relation }`（2026-12-23 v11 方案 A；需解锁/已登录，复用 `messaging()`/guard，只读本地 DB、不联网不解密；仅返回有效本地行 `deleted_at IS NULL AND (expire_at IS NULL OR expire_at > now)` 的 `address`+当前 `relation`，两字段同时存在或同时省略；无行/账号不匹配返回 `{}`；非法 id `INVALID_INPUT`；不返回内容/时间/类型） |

- 命令名与目录常量见 `crates/keel-contracts/src/commands.rs` 与 `packages/contracts/src/commands.ts`；`check-contracts.mjs` 与目录断言（66）同批更新。
- **拉黑 DTO（v13）**：`BlockedAddress = { address: string; blockedAt: number }`；`BlockRemoveResponse = { unblockedAt?: number }`；删除 `cooldownUntil`。`block_add` 本地 `local_blocks.blocked_at` 必须取服务端 `POST /v1/block` 返回的 `blockedAt`（重复 active 为原值），不得用本地 now。`block_list({localOnly:true})` 不访问网络且不清理；联网校准失败/完整同步解析失败且有本地保护项时返回本地列表并可由 UI 以可重试提示展示（保护项可重试解除）。
- DTO 已落 `crates/keel-contracts/src/messaging.rs`、`packages/contracts/src/messaging.ts` 与 S0b 的 `ws.rs`/`ws.ts`；WS 帧、事件与 `sync_pull` 细节见 §9–§11。
- **资料加性字段（2026-12-14）**：`ConversationSummary` 增必填 `peerAvatarId`（生效值）、`peerAvatarSource`（来源，`"set"|"derived"`），以及可选 `peerNickname?`、`peerNote?`；`MessageRequest` 增可选 `peerNickname?`。无新事件，当时 `CONTRACT_VERSION` 仍为 4；`AVATAR_POOL_SIZE = 144` 由 `contract_dump` 与 `check-contracts` 双端比对。
- **`MessageRequest.peerAvatarId`（2026-12-17 v9，B2）**：必填生效头像 id，由 core 用 `peer_profile_snapshot` + `effective_avatar` 本地填回（与 `ConversationSummary` 同源）；`GET /v1/requests` 响应仍为 `{id, peer, receivedAt}`，不传该字段；契约反序列化缺省为 0。Debug 输出中 peer 保持脱敏，avatar id 非敏感。
- `message_list` 的 `beforeSeq` 是**本地会话内单调消息序号**（本地排序游标）；`serverSeq` 仅作 inbound 游标（`sync_pull`/`resume`），不用于双向历史排序。`messages` 按本地序号升序返回（旧→新）；`beforeSeq` 以该序号向前翻页，每页内部仍为升序。每条 `Message` 带可选 `localSeq`（列表结果中总有值，供 UI 构造下一页游标）；该字段只在 IPC 侧，服务端 wire 与 `CONTRACT_VERSION` 不变。
- `conversation_list` 只返回存在我方 outbound 消息、或 relation 为 `accepted` 的会话（已接受但本地无消息的对端也返回，排在末尾）；入站未接受的请求只经 `request_list` 返回。会话列表中出现的 `requested` 均含我方 outbound。
- **过期 outbound 保留会话行**：`expired` 的我方消息仍维持会话行，`lastMessageStatus` 展示 `expired`（首条请求 7 天过期的可见载体）；`message_list` 保留本地过期历史，已接受的会话内可显示「已过期」。
- **主列表未读只计已接受会话**：`unread` 只统计 relation 为 `accepted` 的入站未读；`requested`/`none`/`rejected`/`blocked` 一律为 0。未接受的入站请求不参与主列表的 unread / `lastMessageAt` / `lastPreview` / `lastMessageStatus`（摘要与状态只取我方 outbound），其正文只经 `request_list` 的 `preview` 在请求页展示。
- **`message_list` 入站门禁**：只有关系为 `accepted` 时返回入站消息；`requested`/`none`/`rejected`/`blocked` 下只返回我方 outbound。`relation` 是每 peer 单字段、不含方向：`requested` 既表示我方已发出、等待对方接受的首条，也表示对方发来、我方尚未接受的请求，本地无法区分方向，因此门禁统一按「非 accepted 不返回入站」处理；接受后由 `delivered` 回执把本地关系提升为 `accepted`（`undelivered` 收敛为 `rejected`，`expired` 不改关系，见下条「首条请求终态」）。未接受请求的正文只经 `request_list` 的 `preview` 在请求页展示。
- `ConversationSummary.lastMessageStatus` 是 **IPC 侧可选字段**（`lastMessageStatus?: MessageStatus`）：取该会话最新一条本地消息的状态（`accepted` 会话取任意方向；非 `accepted` 只取我方 outbound，见下条门禁），映射同 `Message.status`。**UI 口径：列表只在关系为 `requested` 且最新状态为 `expired` 时用它驱动「请求已过期」徽标；送达/失败等投递状态不在列表展示，只在聊天页气泡行显示。** 不改变服务端 wire 与 `CONTRACT_VERSION`；会话无消息时省略。**2026-12-18 用户拍板（E8/B1-3）**：退化 `requested` 且缺失 `lastMessageStatus` 时维持 UI 显示 Pending，不保留「请求已过期」徽标、不做内核字段/契约变更；保留既有 `lastMessageStatus` 口径，不改 wire/`CONTRACT_VERSION`。
- **首条请求终态（本地派生，不改服务端 wire）**：
  - `delivered` → 本地关系 `requested` 提升为 `accepted`（§9）。
  - `undelivered` → 本地关系 `requested` 收敛为 `rejected`。`rejected` 是**本地派生值**，表示「首条请求确定不会送达」，不区分对方拒绝与其他不可投递原因；UI 只能使用通用文案「消息未送达」，不得出现「对方拒绝」字样。失败气泡的 Retry 保留：重试成功则由 core 把关系恢复为 `requested`（`none`/`rejected` 均按新请求处理）。
  - `expired` → 关系保持 `requested`，终态由 `lastMessageStatus=expired` 表达；列表徽标与聊天页共用这一口径。聊天页的「请求已过期、可重新发送」与解锁输入由 UI 读 `lastMessageStatus` 实现（共享 UI 负责），内核不改变发送规则：过期后发送新消息即新的请求，服务端把过期 request 视为不存在，无本地冷却；`message_retry` 对 `expired` 消息仍直接返回 `expired`。
  - 三种终态都不删除会话行（我方有 outbound 即保留）；`rejected` 与 `blocked` 语义不同：`blocked` 是我方拉黑，`rejected` 是首条请求未送达，不影响 `block_list` 与拉黑计数。
  - **本地副本保留**：首条请求被拒（`undelivered`→`rejected`）或过期（`expired`）后，我方 outbound 副本保留在本地历史，状态保持「未送达」/「已过期」；关系随后转为 `accepted` 时该副本照常显示，不自动重发、不改状态。Retry 语义：被拒副本在关系为 `accepted` 后点 Retry 按普通消息重发（用户主动动作，成功不再回到请求语义）；`expired` 的 `message_retry` 仍直接返回 `expired`。
- `session_login` 无入参：core 在内部依次完成 `POST /v1/auth/challenge → 本地签名 → POST /v1/auth/verify`；challenge 与签名不跨 IPC，UI/壳 不得构造或传递 challenge id、签名或密钥。
- `MessageRequest.preview` 是 **IPC 侧可选字段**（`preview?: string`，缺省即本地无消息）：core 用该 peer 最新一条本地 inbound 文本消息**在内存解密**填入，同时供本地过滤（如陌生请求 spam 判定）使用；不落盘、不记录、不进 server wire（`GET /v1/requests` 响应仍是 `{id, peer, receivedAt}`）。**UI 口径（2026-12-11 用户拍板）：请求页在接受前渲染 preview 作为首条消息内容；preview 缺省时回退固定文案「新消息请求」；进入过滤折叠态时不渲染内容。会话列表仍不渲染任何消息内容与投递状态。**
- `MessageRequest.peerAvatarId` 是 **IPC 侧必填字段**（`peerAvatarId: number`）：B2 起由 core 本地填回生效头像 id，不进入服务端 wire；与 `ConversationSummary.peerAvatarId` 同源。

### 6.1 `clientId` 与消息 `id`（含 v13 发送/重试顺序与幂等收窄）

- `clientId`：调用方（UI）生成的幂等键，UUID v4；core 在本地库持久化 `clientId` 与消息行的映射，作用域为 `(from, to)`。重复 `message_send` 传入同一 `clientId` 时返回已存在的消息（同一 `id` 与状态），不重复入队、不重复加密。
- `id`：core 生成的 128 位随机数，首次发送时确定，重试不变；服务端按 `(from, id)` 去重，并校验同一 `(from, id)` 的 `to` 不变，不匹配返回 409 `conflict`。
- `message_retry` 只收本地 `id`；core 先用 `clientId→id` 映射定位，再按原 `id` 重发；重发走同一 `POST /v1/messages` 顺序与幂等语义（不新增独立路径）。
- **v13 幂等与顺序收窄**：保留早期只读 `(from,id)` dedup；命中且同 recipient 原本可返回 202/既有终态时，仅在返回前补一次双向 active block 检查（active → 403 `blocked`，无 block → 完全沿用原响应与 `serverSeq`，不重新校验会员/媒体/限流/存在性/配额）；recipient 不一致仍 409；新 id 的 active block 检查位于收件人存在性之后、收件人入站限流与请求配额之前；媒体消息保留会员/媒体校验顺序。
- **UI 费用与文案边界（v13）**：`Err(BLOCKED)` 必须作为专属错误保留，不得降级为通用 `sendFailed`/`SEND_FAILED`；NewChat 的 `BLOCKED` 优先于 `messageList` persisted 探测；`message_retry` 返回统一 `RetryResult = { ok, errorCode, waiting }`，不吞错误码。

### 6.2 媒体消息（`kind:"media"`，2026-12-11 补，S6）

媒体消息只允许在关系为 `accepted` 的会话中发送；对方接受前只能发送 1 条文字，媒体不能作为首条请求（服务端同样拒绝）。发送媒体需要会员；接收方不受会员限制。字段级细节见 [媒体契约增量](media-v3-draft.md)。

#### 6.2.1 `message_send` 请求

```ts
type MessageSendRequest =
  | { to: string; clientId: string; kind: "text"; text: string }
  | { to: string; clientId: string; kind: "media"; text?: string; attachments: MessageAttachment[] };
```

- `kind:"text"` 与冻结时相同：`text` 必填，1..=16 KiB 明文上限（core 的 `MAX_TEXT_BYTES`）；带 `attachments` 的 text 请求一律 `INVALID_INPUT`。
- `kind:"media"`：`text` 为可选 caption（同一字节上限；空串按无 caption 处理）；`attachments` 至少 1 项，顺序即气泡展示顺序。MVP 客户端每条消息发送 1 个附件；契约形状允许 N 个，上限只由 64 KiB 信封与上传配额约束，不另设数值。
- 附件只引用**已上传对象**：`mediaId` / `previewMediaId` 取 `media_upload` 响应的 `mediaId`（对应 `variant` 为 `media` / `preview`）；`uploadId` 只是传输幂等键，不进入 `message_send`。（2026-12-12 首期口径：客户端只产生并引用 `variant:"media"`，不填 `previewMediaId`，见 [媒体契约](media-v3-draft.md) §2.2。）
- 附件元数据（`kind`、`mime`、`plaintextSize`、`durationMs`、`width`/`height`）随请求带上，core 必须与本地 `media_upload` 记录逐项核对：缺少记录、`to` 不一致、variant 不对应、元数据不一致、`attachmentId`/`mediaId` 重复 → `INVALID_INPUT`，不得静默纠正。
- 关系非 `accepted`、非会员、附件校验失败都在本地失败关闭（`INVALID_INPUT` / `MEMBERSHIP_REQUIRED`），不发 HTTP；服务端仍按 §1 与 §6.2.3 重复校验。**本人拉黑（local_blocks/保护锁）不合成 `INVALID_INPUT`**：本地内部门禁使用基础关系，由服务端返回 `BLOCKED`；`media_upload` 本地 own-block 先于缓存返回 `BLOCKED`。
- 幂等：`clientId` 语义不变；重复 `clientId` 返回已有消息，不重复加密。媒体对象本身以 `(owner, uploadId)` 幂等（不同 owner 互不影响）。
- 顺序：先完成 `media_upload`（拿到 `mediaId`）再调用 `message_send`；上传完成但消息未发出时，孤儿对象按上传时间 + 7 天清理，本地密文与内容密钥保留 7 天供重试。
- `message_retry` 不变：同一 `id`、同一份密文与内层 payload 重发；内容密钥与密文在本地保留 7 天，过期返回 `expired`。

#### 6.2.2 `Message` DTO 与内层映射

```ts
interface Message {
  id: string;
  address: string;
  direction: "in" | "out";
  status: MessageStatus;
  kind?: "text" | "media" | { kind: "unknown"; innerKind: number };   // core 总是发送；TS 类型暂为可选，缺省按 text 解码
  sentAt: number;
  serverSeq?: number;
  localSeq?: number;
  text?: string;                 // 文字正文；媒体消息为可选 caption
  attachments?: MessageAttachment[];
  failureKind?: "network" | "terminal" | "blocked"; // v13 本地 DTO 字段：仅本地失败行可填；服务端不产生/不序列化；旧行或非失败省略
}

interface MessageAttachment {
  attachmentId: string;
  kind: "image" | "voice";
  mime: string;
  plaintextSize: number;
  mediaId: string;               // 主媒体对象；= 内层 obj
  previewMediaId?: string;       // 预留：首期客户端不产生、不引用（仅兼容旧对端入站）
  filename?: string;             // 可选显示文件名；= 内层 atts[].fn（主变体）
  durationMs?: number;
  width?: number;
  height?: number;
}
```

- 附件 DTO 只是气泡元数据，**不含**内容密钥、secretstream header、密文 SHA-256、密文或明文 bytes；`mediaId` 供 UI 调 `media_download`。
- 内层 `atts` 与 DTO 的映射（发送时反向，接收时正向）：

  | DTO | 内层 `atts` |
  |---|---|
  | `attachmentId` | `aid` |
  | `kind`（image/voice） | 内层 `t`（2=image，3=voice），覆盖外层 `MediaKind`；外层 `kind=media` 不区分类型 |
  | `mediaId` | 主对象 `obj`（`v=0`） |
  | `previewMediaId`（预留，首期不产生） | 预览对象 `obj`（`v=1`） |
  | `filename?`（C-17） | 主变体可选 `fn`（UTF-8 字符串，仅 `v=0`；无/非法省略键） |
  | `mime`、`width`、`height`、`durationMs` | `mime`、`w`、`h`、`dur` |
  | `plaintextSize` | 主对象明文大小（= 上传时的 `plaintextSize`） |
  | `text` | `b`（文字正文或 caption） |

- 入站兼容：若旧对端仍发送 `v=1` 预览对象与 `previewMediaId`，按契约解析并容忍——二者都是对端兼容输入，本方首期不产生；不增加拒绝路径。
- 每个附件的 `k`/`hdr`/`sz`/`sha`/`chunk`/`chunks` 只留在 core 本地（LSK 加密存储），用于下载、校验与重试，不出 IPC、不进 UI 状态。预览对象自身的 `mime`/`sz`/`sha` 同样只在内层与本地记录中；DTO 只给 `previewMediaId`，其 `meta` 由该对象的 `media_download` 返回（预览对象属首期不产生的预留能力，仅在兼容旧对端入站时出现）。
- `message_list`：媒体与文字共用同一条命令、同一分页；媒体行同样带 `localSeq`。返回前 core 解密内层并组装 `attachments`，**不触发下载**；UI 在气泡可见时再调 `media_download`。
- 入站门禁不变：只有 `relation == accepted` 才返回入站媒体；未接受请求里不可能有媒体（服务端拒绝）。
- 消息 ack 与媒体 ack 分离：消息行持久化后按既有规则 `message_ack`；每个媒体对象在下载并持久化明文后单独 `media_ack`。未下载的媒体随 7 天 TTL 过期，不可恢复。
- `ConversationSummary.lastMessageStatus` 对媒体消息同样取最新一条的状态；caption 可参与 `lastPreview` 的本地摘要（与文字同一隐私规则），但会话列表 UI 仍不渲染内容；请求页 `MessageRequest.preview` 不变（媒体不能成为首条请求）。

**未知内层类型（S6.5，2026-12-12）**：core 只对入站行产生 `{kind:"unknown", innerKind:N}`，N 为内层 `t` 原值（u64，JSON number）；未知行不解密内容、不触发下载，ack/过期语义与文字一致；`message_send` 输入拒绝该值；升级后同一行按新解析逻辑重新展示，无需重新下载。当时 `CONTRACT_VERSION` 仍为 4（新增值属前向兼容）。`innerKind` 精确范围到 2^53−1（JSON number），超出时仅显示值可能丢精度，不影响识别为 unknown。

**消失消息内层字段 `exp`（2026-12-17，B1-0 冻结；v9 扩出站白名单）**：内层顶层可选 `exp` 为 CBOR 无符号整数秒数（相对值），仅 `t=1/2/3`（文本/图像/语音）可携带；`t=6` 控制帧与未知内层类型即使出现也忽略。编码沿用 canonical CBOR（RFC 8949 §4.2.1 键排序、最短整数）；Off/缺省**不写该键**，旧消息与无 `exp` 消息字节不变。出站只写白名单 `86400|259200|604800`（`is_transmissible_message_expiry_secs`；`0` 永不写内层）；入站接受 `1..=604800`，`>604800` 截断为 `604800`，`0`、负数、非整数、溢出/无法表示及坏值忽略该字段（按无 `exp` 处理，不拒绝整帧、不落占位）。`exp` 不进入 IPC DTO、事件或日志；两端设置与快照、首读锚点、墓碑清理见技术要求 2.3.3/2.6.5。AAD 只覆盖外层头部，不因 `exp` 变化；服务端只存/转发外层密文，不读取 `exp`，7 天 TTL 不变。

**媒体附件文件名字段 `atts[].fn`（C-17，2026-12-17 v9）**：内层 `atts[]` 每项新增可选 `fn`（UTF-8 字符串，仅主变体 `v=0`；预览对象不产生故不适用）。发送校验：取 basename（去路径分隔符/目录）、去控制字符、UTF-8 长度 ≤255B；非法/超长/空则省略键不写（不拒绝发送）。接收校验：类型非 text、超长、含控制符或非法 UTF-8 则忽略该键，不拒绝整帧、不落占位；旧 v8 `parse_inner` 容忍未知键、忽略 `fn` 不拒帧。DTO `MessageAttachment.filename?` 可选（无则省略；`message_list` 从解密内层填回），不落 DB 新列、无 DB 迁移；Debug 输出脱敏；服务端/上传头/事件/日志零改动。固定向量 `suite1-media-filename`（第 5 条）。

**消失消息设置白名单与 v9 兼容（2026-12-17）**：`Settings.messageExpirySecs` 严格白名单 `null`（关闭，不清理）| `0`（下次登录，仅本机 sentinel，不写内层 `exp`、不向对方传策略）| `86400`（1 天）| `259200`（3 天）| `604800`（7 天）；Rust/TS 共用 `is_valid_message_expiry_secs`，出站内层另用 `is_transmissible_message_expiry_secs`（仅 `86400|259200|604800`）。兼容矩阵：旧 v8 端加载 `0`/`259200` 归一 `null` 并 rewrite（原选择丢失需重设，不误清）；旧 v8 端收到入站 `exp=259200` 按 3 天处理；旧 v8 客户端不能打开 v9 DB（B1 既有约束）。「下次登录」= 每次 App 冷启动（及退出登录/会话失效后重新登录成功解锁）首次解锁、开放聊天前清理本机所有会话的消息内容与关联媒体，保留会话列表与联系人/关系等元数据；只清本机，不影响服务端或对方设备；本次登录期间的新消息留到下一次登录边界清理；设置 `0` 时发送/重试内层无 `exp` 且消息行 `exp_secs`/`expire_at` 为 NULL（详见技术要求 2.6.5）。

#### 6.2.3 `POST /v1/messages` 的媒体外层

- 请求为 `{ envelope, mediaIds? }`。`mediaIds` 只在 `envelope.kind=2`（media）时出现，至少 1 项，值为上传响应里的 `mediaId` 字符串，顺序不要求；text 请求携带 `mediaIds` → 400。
- 外层信封仍只暴露 `kind=2` 与密文大小；不含 image/voice、mime、尺寸、时长或 caption，服务端也不解析 `ct`。`mediaIds` 只暴露附件数量与分组，不暴露媒体类型——这是 TTL 重锚的必要取舍，已记入媒体契约 §5。附件数为 2 时服务端可推断该消息含一张预览图（主媒体 + 预览），为 1 时无预览；**不承诺对媒体内容的零推断**，只保证不读取 image/voice、mime、尺寸与时长。
- 服务端校验顺序（v13，在既有顺序中插入）：`(from,id)` 去重（同 recipient 命中返回前补双向 block 检查）→ token/地址 → `to` 等值 → 尺寸/版本/kind → `kind=media` 会员 → `mediaIds` 校验 → 发件人限流 → 收件人存在性 → **双向 active block（403 `blocked`）** → 收件人入站限流 + 关系门禁（去 cooldown）→ 请求路径配额 → 插入批。`mediaIds` 每项必须：对象存在、`owner=from`、`recipient=to`、未过期/未 ack，且未被其它消息认领。
- **媒体上传（`POST /v1/media`）v13**：保留会员/头校验/发件人限流；其后、读 body 前执行双向 `assertPairNotBlocked`（含服务端幂等重放）→ `403 blocked`；`media_objects` 写守卫加 active block；孤儿对象按生命周期删除。
- 对象不存在、不属于该 owner/收件人、已过期/已 ack 或列表内重复 → 400 `invalid_request`，不得区分具体原因，避免探测；对象已被其它消息认领 → 409 `CONFLICT`，不得静默改认领。
- 受理成功后，在写入消息的同一批内把这些对象标记为已认领，并将 `expiresAt` 重锚为 `receivedAt + 7d`（只能延长，不缩短）；未列出的对象保持“上传时间 + 7d”的孤儿 TTL。
- 客户端 core 保证 `mediaIds` 恰为内层 `atts` 的全部 `obj`（主媒体与预览图）；服务端不解析密文，无法校验一一对应，只按关联表重锚 TTL。
- 重试命中 `(from,id)` 去重时直接返回 202 与原 `serverSeq`，不重复校验或重锚 `mediaIds`；重试必须复用同一 `id` 与同一组 `mediaIds`。

## 7. Debug 日志字段与脱敏（S0a 冻结）

允许字段（客户端与服务端同一白名单）：

- 状态跃迁名、`ErrorCode`/服务端错误码、消息 `id`、`serverSeq`、耗时（ms）、重试次数、连接状态、请求 `requestId`、限流命中维度。
- 地址只允许哈希：`sha256("keel-log-addr-v1" ‖ address)` 的前 16 字节小写 hex；不得记录前缀、长度以外的原文。

禁止字段（任何级别日志、错误上报、事件、崩溃报告）：

- 助记词、密码、duress 密码、消息明文、内层 payload、信封密文、密钥、token 原文（服务端可记 token hash 或 jti）、完整地址、附件内容与对象 key 原文。
- `refresh_rotations.new_token_ct`（AES-GCM 密文）及其解密后的后继 token 明文同样不得入日志、事件或导出。

约束：

- 客户端 debug 打点为编译期 feature；release 编入受控 logger 但不输出，并由静态检查（strings 断言）验证不得出现敏感字面量。
- 服务端只记 `requestId`、地址哈希、状态码、限流命中；不记请求体与响应体。
- 日志泄漏断言作为阶段出口：沿用 Android 15/17 的 logcat 明文扫描；S1 对日志字段做白名单断言。

## 8. 信封固定向量（S0a）

文件：`docs/contract/vectors/suite1-envelope.json`（由 Rust `keel-core` 测试读取校验；TS/共享 UI 当前不读取该信封向量文件）。当前含 5 条：`suite1-text-hello`（kind=1）与 `suite1-control-ack`（kind=3，内层 `{t:6,ack:[id]}`）保持原有字节不变；`suite1-text-exp`（kind=1，内层 `{b:"hello",t:1,exp:86400}`）与 `suite1-media-exp`（kind=2，内层 `{b:"cap",t:2,exp:604800,atts:[...]}`）保持 v8 字节不变；v9 追加 `suite1-media-filename`（kind=2，内层 `{b:"cap",t:2,exp:604800,atts:[{...,fn:"photo.jpg"}]}`），验证 `fn` 的 canonical 键排序（位于 `w` 之后、`sz` 之前）。

固定字节布局（向量文件 `kdf` 字段也记录）：

- `salt = SHA-256("keel-ecies-v1")`；`ikm = S1 || S2`；HKDF-SHA256 取 32B（单块 `HMAC(prk, info || 0x01)`）。
- `info = UTF8("keel/msg/v1") || 0x00 || v(u8) || suite(u8) || from(UTF-8) || 0x00 || to(UTF-8) || 0x00 || id(16) || ts(u64 BE) || eph(33) || b_pub(33)`。
- `AAD` = 头部字段（无 `ct`/`sig`）的规范 CBOR map，键按编码字节排序（RFC 8949 §4.2.1）；字段 `v,id,to,ts,eph,from,kind,nonce,suite`。
- 明文 = `u16 BE 内层长度 || 内层 payload || 0x00 填充至 256 字节倍数`；nonce 24B；`ct` 含 AEAD tag。
- 向量中的地址是固定测试字符串（视为不透明 UTF-8，**该层不校验地址格式**，不是合法 bech32m；合法地址校验由上层完成），私钥/临时密钥/`id`/`ts`/`nonce` 均为固定输入；期望值覆盖 `S1/S2/salt/key/aad/padded/ct`。
- 内层 payload 的可选 `exp` 是相对秒数，取值范围与容错见技术要求 2.3.3/2.6.5（首次阅读起算、未读不计时）；服务端不读取。`suite1-text-exp` 复用 `suite1-text-hello` 的全部固定输入（同头/同密钥/同 `id`/`ts`/`nonce`），因此 `aad_hex`/`key_hex` 与旧向量一致，仅 `padded_plaintext_hex`/`ct_hex` 随内层 `exp` 变化；`suite1-media-exp` 固定附件字段并验证媒体内层 canonical 键排序。`suite1-media-filename` 复用 `suite1-media-exp` 的固定输入与附件，仅增加 `fn:"photo.jpg"`，验证 `fn` 键排序与密文。
- 实现侧 `crates/keel-core/src/envelope.rs`：`text_inner_with_profile`/`media_inner_with_profile` 缺省不写 `exp`（旧字节不变）；`text_inner_with_exp`/`media_inner_with_exp` 仅在白名单值且 `t=1/2/3` 时写入；`parse_inner_with_meta` 返回 `ParsedInner { payload, profile, exp }`，入站边界按上述规则解析；`parse_inner` 返回形状不变。
- S2 实现必须逐条通过这些向量；任何字段布局变更必须同时改向量文件与本文件并升契约版本。

## 9. WS 帧协议（S0b 冻结）

- 仅 WSS；本地 `wrangler dev` 允许 `ws://` 例外。`GET /v1/ws` Upgrade。access token **只放客户端首帧 `auth`**，不得放 URL、请求头或日志。
- 服务端接受连接后等待首帧：5 秒未到 → 4408；非法 JSON → 4400（不发 `error`）；首帧是合法 JSON 但不是 `auth` → 先 `error{INVALID_INPUT}` 再 4400；`v != 1` → 先 `error{INVALID_INPUT}` 再 4400，且客户端不自动重连。首帧 `auth` 校验失败 → 4401。成功后回 `auth_ok { accessExpiresAt }`，不回显地址或 token。
- 不做帧内 re-auth：access 过期宽限 30 秒（过期连接不得继续收消息）后关闭 4401；客户端走 HTTPS refresh（只尝试一次），再重连并重新 `auth` + `resume`。
- 帧为文本 JSON：`{ v: 1, type, data }`。`type` 为 snake_case，`data` 字段为 camelCase；二进制帧不可解析，直接 4400（不发 `error`）。
- 关闭前先发 `error` 帧：4401/4403/4429/4500；4429 必带 `retryAfterMs`，并把同一值写入 close reason（≤123B UTF-8）作 best-effort 兜底。**口径统一**：可解析但语义非法的帧一律先发 `error{INVALID_INPUT}` 再 4400——覆盖首帧非 `auth`、`v != 1`、未知 `type`；不可解析的 JSON 或二进制帧直接 4400，不发 `error`。

客户端 → 服务端：

| type | data | 说明 |
|---|---|---|
| `auth` | `{ accessToken }` | 必须首帧；5 秒超时 4408 |
| `ack` | `{ ids: string[] }` | 本地持久化后再 ack；幂等 |
| `resume` | `{ afterSeq, limit? }` | 补发消息流；`limit` 默认 200，超限 clamp 到 200；`afterSeq` 大于上界 → `resume_done { lastSeq: 上界, hasMore: false }` |
| `ping` | `{}` | 应用层心跳 |

服务端 → 客户端：

| type | data | 说明 |
|---|---|---|
| `auth_ok` | `{ accessExpiresAt }` | 鉴权成功 |
| `message` | `{ messageId, serverSeq, envelope, receivedAt }` | 唯一携带 `serverSeq` 的实时帧 |
| `receipt` | `{ messageId, status }` | 只发给消息发送方；`status ∈ DeliveryStatus`；best-effort，**不带 `serverSeq`** |
| `request` | `{ change: "created"\|"accepted"\|"rejected", pendingCount }` | 只发给请求接收方（pending 列表所有者）；`pendingCount` 为接收方变更后的待处理数 |
| `relation` | `{ change: "blocked"\|"unblocked", blockedCount }` | 只发给操作方，绝不发给被拉黑方；`blockedCount` 含客户端本地保护项（见 §6 `block_list`） |
| `error` | `{ code, message?, retryAfterMs?, requestId? }` | `code` 类型允许 24 个（v13 新增 `BLOCKED`）；服务端实际只发 `AUTH_FAILED`/`FORBIDDEN`/`NETWORK`/`RATE_LIMITED`/`INTERNAL`/`INVALID_INPUT`（`blocked` 不走 WS error 帧）；`message` 不得含 token、地址或明文，客户端日志只打 `code` |
| `resume_done` | `{ lastSeq, hasMore }` | `lastSeq = next_seq - 1`（已分配最大 seq） |
| `pong` | `{}` | 心跳应答 |

- `receipt`、`request`、`relation` 都不带 `serverSeq`；它们不进 resume 重放（见 §10）。
- 请求方的结果通过 `receipt` 传达：首条请求被 accept 即视为 `delivered`（与请求接受同批写回执账本，不依赖收件方 ack）；reject → `undelivered`（UI 只显示通用「未送达」，不暴露拒绝）；block/reject 删除旧 pending 时写中性 `undelivered`，仅对批内实际插入的回执行向请求方推送（含双向 pending 中另一方向；已 delivered/terminal 不覆盖、不重复推；重复 active block 不重复清理/推送）；自然过期仍为 `expired`。后续消息的 `delivered` 仍以收件方 ack 为准。发送方本地关系为 `requested` 时收到该条终态回执：`delivered` 把关系置 `accepted`；`undelivered` 把关系收敛为 `rejected`（本地派生，见 §6「首条请求终态」）；`expired` 不改关系，由 `lastMessageStatus=expired` 表达。只在关系实际变化时发 `relation-updated`（`delivered`→`accepted`、`undelivered`→`rejected`）；`expired` 不改关系、不发该事件。
- `message.envelope` 与 `POST /v1/messages` 的 `envelope` 是**同一字节串**（整段外层 CBOR，base64url），内含 `from/ts/nonce/eph`；`messageId` 必须等于信封内 `id`。WS 传输允许，日志/事件/崩溃报告禁止。

心跳与关闭码：

- 客户端每 25 秒发 `ping`；60 秒内未收到任何帧即重连；服务端 90 秒未收到 `ping` 以 **1001** 关闭（服务端 idle/下线语义：客户端按正常重连退避处理，不登出）。
- 关闭码：1000 正常；1001 服务端重启/下线；1013 过载稍后重试；4400 协议错误；4401 鉴权失败/过期；4403 账号不可用；4408 首帧鉴权超时；4409 `session-replaced`；4429 限流（附 `retryAfterMs`）；4500 内部错误。
- 客户端关闭行为：4400 停止本轮 supervisor、不自动重连、不登出、不清 token 与本地数据，上报 `connection-error { closeCode, at }` 并在 `SessionStatus.connectionError` 暴露；用户动作可开新一轮（iOS 为前台/解锁/登录，Android 为下次 Home/解锁/登录；不设 halted 标志，supervisor 内部不会形成密集重试）。4403 登出；4401 只 refresh 一次，失败即登出并返回 `AUTH_FAILED`；4409 不 refresh、直接登出；4403/4409 均不清本地消息数据。退避 1/2/4/8/16/30 秒 + jitter。
- 连接状态事件（2026-12-14 补，§11）：`auth_ok` 成功后发 `ws-status{state:"connected"}`；进入任一次退避 sleep 之前发 `ws-status{state:"disconnected",attempt,retryInMs}`（`attempt` 为本次失败前的连续失败次数，从 0 起；`retryInMs` 为实际等待时长，含 slow-retry 与服务端 4429 要求）；本轮 supervisor 以 `Stop` 终止时发 `ws-status{state:"stopped",closeCode}`（1000 为锁屏/登出等主动停止，UI 可抑制展示；4400/4401/4403/4409/4500 为终止原因）。事件只带状态、计数与关闭码，不含 URL、token、地址或明文；`SessionStatus.connection` 只是同一口径的可选快照，事件仍是实时权威。
- 关闭码不属于 24 个 IPC 错误码；`check-contracts` 的 `errorCodes` 为 24（v13 新增 `BLOCKED`）。
- 4409 是 best-effort：旧设备离线收不到时，refresh 返回 401 时客户端同样视为会话失效并登出。MVP 接受旧 access 在到期前（≤15 分钟）仍可调 HTTP 的窗口；refresh family 在新登录时立即吊销。将来用 epoch/版本号做即时吊销，列入 S1b 备注。

## 10. 补发、去重与 `sync_pull`（S0b 冻结）

- `serverSeq` 只属于消息流：每收件人单调递增，服务端按升序发送 `message` 帧。`lastAppliedSeq` 只由 `message` 帧推进，与 `receipt`/`request`/`relation` 无关。
- **回放帧按序应用，不做缺口检测**：resume 返回的 `message` 帧即使序号不连续也直接应用，acked/过期造成的空洞可信。缺口检测只用于实时推送：`seq <= lastAppliedSeq` 丢弃；`seq > lastAppliedSeq + 1` 视为缺口，立即发 `resume { afterSeq: lastAppliedSeq }`。
- `lastAppliedSeq` 初始化为本地已持久化 inbound 消息的最大 `serverSeq`，不得超前于持久化；消息行落库与游标推进在同一本地事务内完成。resume 做 single-flight/合并；resume 进行中收到的实时帧先缓冲，结束后按序应用。
- `resume` 的权威查询是 D1 消息表（`recipient, server_seq` 索引），过滤 `acked_at IS NULL AND expire_at > now`；keyset 分页每批 ≤200 条或 512 KiB，批末发 `resume_done { lastSeq, hasMore }`。`lastSeq = next_seq - 1`（已分配的最大 seq，含被过滤/删除的行），客户端用它推进 `lastAppliedSeq`，确保下一条实时 `seq == next_seq` 不被丢弃。客户端循环至 `hasMore=false`。
- **resume 只重放 `message`**，不重放 `receipt`/`request`/`relation`。错过的 receipt 只能由 `POST /v1/messages/status` 回取；错过的请求由 `request_list` 回取；错过的关系变化由 `GET /v1/relations` 全量同步兜底（§10.1），`conversation_list` 为纯本地聚合、不承担服务端刷新。
- **回执兜底轮询**：连接建立并完成 resume 之后、以及每个缺口 resume 之后，core 立即回取一次待定回执；长连接空闲期每 60 秒再调一次 `POST /v1/messages/status`（只带本地 `sending`/`sent` 的出站 id，≤200 条），请求失败按 120/240/300 秒退避，成功后回到 60 秒。断线、锁定、登出即停。轮询只在状态实际变化时落库并发 `receipt-updated`，同一终态不重复发事件；`expired`/`undelivered` 由该路径在 TTL 后落库。
- `receipt` 状态为终态：`delivered`/`undelivered`/`expired` 先到先定、只升不降；本地无该消息行时忽略该 receipt，由状态端点补齐。`DeliveryStatus → MessageStatus` 固定映射：`delivered → delivered`、`undelivered → failed`（UI 只显示通用「未送达」）、`expired → expired`；本地行只按此映射更新，不倒推。
- 幂等与去重责任：服务端对发送 `(from, id)` 幂等；客户端按 `messageId` 去重消息，按 `messageId + status` 去重 `receipt`。`clientId` 只存在于 UI→core，服务端不可见。
- **发送方回执账本是事实来源**：`POST /v1/messages/status` 只读该账本，不依赖消息行是否存在。reject 或 TTL 到期删除消息行前，服务端必须先写 `undelivered` / `expired`（终态、幂等、保留 ≥7 天）；已 `delivered` 的消息 TTL 删除后账本仍保持 `delivered`。发送方只可见该条消息的 `deliveryStatus`，不暴露收件方其他信息。
- `sync_pull` 的 cursor 与 WS `resume` 同源（消息 `serverSeq`）。MVP 的 `sync_pull` **只返回 inbound 消息增量，不返回发送方状态**；请求用 `request_list` 刷新、关系用 `GET /v1/relations` 同步（§10.1）、会话为本地聚合。**`sync_pull` 由 core 读本地 inbound 增量实现，无 HTTP 端点**；`resync: true` 只在本地游标缺失或重置时为 true，服务端不产生该信号，`resume_done` 不加字段。

### 10.1 关系状态同步（`GET /v1/relations`，2026-12-14 补，随 2026-12-14 关系同步批次冻结）

**语义**：客户端 `relation` 是本地推断缓存（未知 peer 首条入站写 `requested`；仅出站消息的 `delivered` 回执可提升 `accepted`），服务端此前无关系列表接口。fresh 安装/同址重装/新设备会丢失服务端已 `accepted` 的关系，对端既不在会话列表（只收 `accepted`）也不在请求列表（服务端已 `accepted` 不列），导致 UI 不可达。本端点提供权威关系状态，供客户端 bootstrap 与增量刷新对齐。

**请求**

```
GET /v1/relations?cursor=<peer>&limit=<n>
Authorization: Bearer <access>
```

- `limit`：默认 500；实现按正则 `^[0-9]+$` 解析（`+2`/`2.0`/`1e2`/`0x10`/空串 → `400 invalid_request`；前导零 `007` 解析为 7），值域 1..500，越界同样 `400 invalid_request`。
- `cursor`：缺省或空串视同从头开始；否则必须是上一响应 `next` 的**原样回传**（canonical 小写 bech32m `kl1…`/`klt1…`）。服务端接受全大写输入并规范化为小写，混合大小写或格式非法/地址不合法 → `400 invalid_request`，输出恒为 canonical 小写。游标为排他语义（只返回 `peer > cursor` 的行），按 canonical peer 字符串升序。
- 鉴权失败 `401`/`403` 按 §2；限流见下。

**响应**

```json
{
  "relations": [
    { "peer": "kl1…", "state": "accepted", "updatedAt": 1765000000000 }
  ],
  "next": "kl1…"
}
```

- `peer`：canonical 小写（界面大写展示由客户端负责）。
- `state` 枚举：`accepted` | `rejected` | `requestedIn` | `requestedOut`；每个 peer 至多一行，同 peer 冲突时按 v13 优先级 **`accepted > requestedIn > requestedOut > rejected`** 取值（历史 `rejected` 不得遮盖现存 pending；S23）。
- `updatedAt`：毫秒整数（UTC）；来源固定为：`accepted → accepted_at ?? created_at`、`rejected → rejected_at ?? created_at`、`requestedIn/requestedOut → created_at`。仅作诊断/展示，客户端 merge 不依赖它。
- `next`：仅当还有下一页时返回，值为本页最后一个 `peer`；缺失即结束。客户端原样作为下一次 `cursor`。
- 覆盖范围：双向 `accepted`；未过期 `requested`（`requestedIn`/`requestedOut`）；**过期 pending 双向排除**（`state='requested' AND expires_at<=now`，不下发、不惰性删除，与 `/v1/requests` 列表及发送门禁同口径）；**v13 移除 active block 过滤**——拉黑期间服务端仍返回 accepted 基础关系、pending 已被删故不出现；客户端基础关系合并不再有 `blocked` 跳过分支，本地拉黑叠加层/保护锁由 `local_blocks` 与 `block_list` 独立维护。v1 不返回最后活动时间或消息内容。

**`rejected` 口径（统一说法）**

- 本端点返回的 `rejected` 来自历史遗留行或特殊未清理行；当前 `POST /v1/requests/{peer}/reject` 的语义是「拉黑 + 删除双向关系行」，新拒绝通常不会以 `rejected` 出现（由 `/v1/block` 表达）；v13 移除 active block 过滤后 accepted 基础关系在拉黑期间仍返回。
- 客户端收到 `rejected` 时并入本地 `rejected`（§6「首条请求终态」的本地派生值）：表示首条请求确定不会送达，UI 只用通用文案「消息未送达」，不得出现「对方拒绝」；本地 `accepted` 不被 `rejected` 降级；本地陈旧 `rejected` 遇服务端 `requested` 必须升级为 `requested`（见下 merge）。

**错误**

- `400 invalid_request`：`limit` 或 `cursor` 不合法（非十进制、越界、空白等）。
- `401`/`403`：令牌无效/过期，按 §2 映射；`429` 带 `Retry-After`。

**限流**

- 独立预算 `relations_list`：**120 次/小时**（服务端常量 `RELATIONS_RATE_LIMIT`），维度 `${ip}|${tokenHash}`，不与 `directory_lookup` 共用；超限 `429` 带 `Retry-After`。

**拉取时机（客户端，两端共用）**

- 登录/`network_enable` 成功后的 bootstrap：在 `conversation_list`/`request_list` 之前拉取，循环至 `next` 缺失。
- 回到前台（`visibilitychange → visible`）时拉取一次。
- 收到 `relation-updated` 事件时拉取一次。
- **不在每次 WS 重连时整表拉取**；同步在客户端 single-flight，两次完成之间至少间隔 **61 秒**（合并触发），以匹配 120/h 限流、留重试余量并避免重连风暴。

**客户端 merge（两端共同依据，命令 `relations_sync`）**

```
relations_sync { cursor?: string } → { updated: number, next?: string }
```

- 一次一页，页内单事务应用；失败整页回滚、零副作用。
- `accepted` → 本地置 `accepted`；本地 `accepted` 保持不降级（基础关系不再存 `blocked`；旧迁移后无 `blocked` 行）。
- `requestedIn`/`requestedOut` → 本地 `none` **或陈旧 `rejected`** 均置 `requested`（本地不区分方向）；本地 `accepted` 不降级（v13 / bob P3-3：普通 `relations_sync` 与内核完整同步 helper 共用同一合并语义）。
- `rejected` → 本地 `none`|`requested` 时置 `rejected`；不覆盖 `accepted`。
- 任何情况下不把 `accepted` 降级；普通 `relations_sync` 不删除本地已有行、不修改 `local_blocks`/清理 marker；只有内核内部完整同步 helper 翻到 `next` 为空时才按拉黑设计 v4 §5.2 解析 marker（inactive none 可清陈旧 `requested` 基础行并保留历史内容，requested 返回则置 requested 并保留全部内容）。
- `updated` 为实际变更行数（仅诊断）。

**实时性**：`accept` 事件当前只发给被请求方本人，发起方不实时得知「已接受」，仍依赖本端点（下次启动/回前台）或出站首条的 `delivered` 回执。带 peer 的 relation 实时帧不在本轮（协议与隐私口径另议）。

## 11. IPC 事件增量（S0b 冻结，6 → 11；2026-12-12 增补 1 条，合计 12；2026-12-14 增补 1 条，合计 13；2026-12-17 增补 1 条，合计 14）

新增 5 个事件，命名 lower-hyphen；TS 在 `packages/contracts/src/events.ts`，Rust 在 `crates/keel-contracts/src/events.rs`：

| 事件 | payload | UI 行为 / 后续命令 |
|---|---|---|
| `message-received` | `{ messageId, serverSeq, unreadCount? }` | 刷新当前会话或会话列表；`message_list` / `conversation_list` |
| `request-updated` | `{ pendingCount }` | 只刷新 `request_list`（接收方角标） |
| `receipt-updated` | `{ messageId, status: DeliveryStatus }` | 更新该条消息状态；请求方收到首条请求结果（delivered/undelivered）时刷新 `conversation_list`；`messages/status` 兜底 |
| `relation-updated` | `{ blockedCount }` | 刷新黑名单/关系；`block_list` / `conversation_list` |
| `session-updated` | `{ loggedIn, accessExpiresAt? }` | 登录态或访问令牌过期时间变化（登出、4409、token 过期）；`session_status` |
| `connection-error` | `{ closeCode, at }` | 实时连接因 4400 停止（会话与本地数据保留、不自动重连）；刷新 `session_status` 展示可重试提示 |
| `ws-status` | `{ state: "connected" \| "disconnected" \| "stopped", attempt?, retryInMs?, closeCode? }` | 连接指示：`connected` = `auth_ok` 成功；`disconnected` = 进入退避前（`attempt` 为已失败次数，`retryInMs` 为本次等待）；`stopped` = 本轮 supervisor 终止（`closeCode` 为本轮关闭码）；刷新 `session_status`/连接指示 |
| `messages-expired` | `{ messageIds: string[], mediaIds: string[] }` | 本地到期清理提交后发送：按 `messageIds` 从内存移除对应气泡并按本地 `messageId→会话` 映射重拉涉及会话的 `message_list`/`conversation_list`；`mediaIds` 命中在播语音或查看中的媒体时立即停播/关闭 viewer/清下载状态；不作为新消息信号 |

- 2026-12-12 增补 `connection-error`：纯加法，关闭码仍不属于 IPC 错误码，当时 `CONTRACT_VERSION` 不变，事件总数 11 → 12。
- 2026-12-14 增补 `ws-status`：纯加法，当时 `CONTRACT_VERSION` 仍为 4，事件总数 12 → 13；新增 `WsStatusPayload`/`WsConnectionState`（`crates/keel-contracts/src/events.rs`、`packages/contracts/src/events.ts`），`SessionStatus.connection` 为可选快照字段（additive）。锁屏/登出导致的主动停止按 `stopped{closeCode:1000}` 上报，UI 可抑制展示；`disconnected` 不含关闭码，`stopped` 不含重连字段。
- 2026-12-17 增补 `messages-expired`（B1-0 冻结）：`CONTRACT_VERSION` 7→8，事件总数 13→14；Rust 常量 `MESSAGES_EXPIRED_EVENT = "messages-expired"` 位于 `UI_EVENTS` 末位，payload 类型 `MessagesExpiredPayload` 与 TS 侧 `messagesExpired`/`MessagesExpiredPayload`/`UiEventPayloads["messages-expired"]` 同名同形态。payload 仅含 `messageIds`（去重、非空、不截断）与 `mediaIds`（去重、可为空数组），camelCase；不含地址/peer、服务端序号、明文、密钥、nonce、路径或时间戳。仅本地清理事务提交成功且实际墓碑 ≥1 行后发：每个已提交批按其 tombstone 逻辑生成 1 个事件；若该批 `mediaIds` 超 600 上限则按 600 拆为多条事件（每条 payload 仍仅 `messageIds`/`mediaIds`，单条事件内 `messageIds` 不重复；无墓碑/未提交批不发）；发射在提交后、事务外，通道不可用则丢弃不阻塞。命令 60（当时快照；当前 v14 为 66）、错误码 23（当时；v13 起为 24、v14 仍 24）、WS 关闭码 10 与服务端契约不变。
- 事件只带 id、状态、计数、`serverSeq` 或过期时间，不含地址、明文、密文、token 或密钥；UI 收到事件后用命令重取数据。
- `DeliveryStatus ∈ delivered | undelivered | expired`（`crates/keel-contracts/src/messaging.rs`、`packages/contracts/src/messaging.ts`）；本地消息行仍用 `MessageStatus`。
- 事件是唤醒信号，不是权威数据源；错过事件不影响正确性。
- `push-wake` 仍保留，作为推送唤醒信号，不携带新消息内容；2026-12-23 v11 方案 A 扩展可选 `messageId`（`PushWakePayload { messageId?: string }`，无 `messageId` 时为 `{}`，事件数仍 14），仅作本地 `message_peer_get` 查找提示，不含内容/发件人/地址/token，不展示不写日志；详见 [push-v1-draft.md](push-v1-draft.md) §1.1a/§1.3。
