# 契约 v3 草案（P0 缺口）

> [!NOTE]
> **历史草稿 / 已部分 superseded（2026-12-26）**：本文为历史草案；**延迟解密 v16 口径**以 [延迟解密设计定稿](../design/delayed-decrypt-review-20261225.md) 为准——`CONTRACT_VERSION` 15→16、命令 66→67（新增 `message_reveal`，请求 `{ address, messageId }` → 响应 `{ id, kind, text?, attachments? }`；accepted 双向可揭示，requested 仅当前 `latest_inbound_text` 且 `messageId==previewMessageId` 的入站文本行，其余一律 `NOT_FOUND`），`Settings`/`SettingsPatch` 以 `autoDecryptMessages: boolean` 替换旧 `autoDecrypt`（缺省 `true`、旧 JSON key 忽略不迁移、`SettingsPatch` 显式 `null`/类型错拒绝 `INVALID_INPUT`），`Message.sealed?: true`、`MessageRequest.previewMessageId?`/`filtered`，设置读取失败 `settings_get` 返回 `INTERNAL`、内核有效 `autoDecryptMessages=false`；垃圾过滤单源表与 25 条共享向量；事件仍 14、错误码仍 24；条款版本开发阶段暂维持 `TERMS_VERSION=1`（2026-12-26 回退；举报简化文案/生效日期 2026-12-25 已更新，发布前再统一升 2 并要求重新接受）。拉黑/解除 v13 口径以 [messaging-v1-draft.md](messaging-v1-draft.md) 与 [拉黑/解除设计](../tech/block-unblock-redesign-20261224.md) 为准——`CONTRACT_VERSION` 12→13、新增服务端 `blocked`/客户端 `BLOCKED`（错误码 23→24）、命令仍 67（`block_list` 可选 `{localOnly?: boolean}`，返回含保护项）、事件仍 14、删除 `cooldownUntil`/24h 冷却；`request_reject` 先 accepted 后 active 幂等；`/v1/relations` 移除 active block 过滤，`toRelation` 优先级 `accepted > requestedIn > requestedOut > rejected`；block/unblock 不向被拉黑方推事件，pending 清理写中性 `undelivered` 按实际插入行推送；`message_send` 保留早期 dedup 并仅同 recipient 命中返回前补 block 检查。账号删除口径以 [account-report-v1-draft.md](account-report-v1-draft.md)（2026-12-21 v10 增量 + 2026-12-23 v12 增量）为准——`account_delete` 响应含 `nonce`、受理≠完成、`done` 后才擦本地、两阶段进度、状态查询 `account_delete_status`（`POST /v1/account/delete/status`）、仅显式 `deleteServer=false` 可离线只清本地（`deleteServer=true` 离线/网络门关闭返回 `NETWORK`，不擦本地、不静默降级）、`pending/running` 期间服务端拦截、删除恢复锁定态专用 `account_delete_unlock`（只认正常密码槽位，duress/错密码 `AUTH_FAILED` 不擦除；无 4409 解锁后 UI `networkEnable` 再重试，4409 走 Direct）等。当前契约基线为 **`CONTRACT_VERSION = 16` / 67 条命令 / 24 个错误码 / 事件 14**（2026-12-21 当时基线为 10 / 61，属历史快照；实际 v10 为 65 条，v11 增 `message_peer_get` 后为 66 条，v12 增 `account_delete_unlock` 后为 67 条，v13 不增命令，v14 删除 `vault_export_wallet_key` 与 `VaultExportWalletKeyResponse` 后为 66 条，v15 举报简化仍 66 条，v16 新增 `message_reveal` 后为 67 条）；下文历史版本/命令数（v4/43 等）与旧删除/拉黑口径仅保留作当时记录，与上述现行文档冲突处以现行文档为准。

> 状态：**已冻结（2026-12-09，S0a + S0b）**（媒体增量已于 2026-12-07 冻结；D11 图案命令删除已实现；消息 MVP 契约见 [messaging-v1-draft.md](messaging-v1-draft.md)）。S0a/S0b 已修改 `crates/keel-contracts` 与 `packages/contracts`；其余缺口命令仍为提案。
> D11 已使 `CONTRACT_VERSION` 从 2 升到 3；媒体 4 条契约已落，core 与服务端未实现。消息 MVP（S0a/S0b）已于 2026-12-09 冻结并将版本升到 4；其余缺口命令仍为提案。
> 2026-12-07 追加：`vault_validate_mnemonic` 在 v3 内追加、不升版本（见 2.12）；命令 24 条已落契约，core 与 Android UI 已实现，iOS/桌面壳待接。
> 2026-12-09 追加：`vault_disable_duress` 在 v3 内追加、不升版本（见 2.14）；命令 24 → 25。
> 2026-12-09 追加：消息 MVP 契约（S0a）冻结，`CONTRACT_VERSION` 3 → 4；命令 25 → 43，错误码 20 → 21（新增 `FORBIDDEN`）。见 [消息 MVP 契约](messaging-v1-draft.md) 与本文 2.15。
> 2026-12-09 追加：S0b 冻结 WS 帧、补发/去重与 IPC 事件增量，事件 6 → 11；命令仍 43、错误码仍 21、版本仍 4（关闭码不属于 IPC 错误码）。
> 除已冻结的消息 MVP、媒体与导入/自毁切片外，命名、DTO 与错误码仍为提案，需架构评审后再双端同步。
> 页面与点击预算见 [操作原型](../design/prototype.md)，现有缺口盘点见 [IPC 矩阵](ipc-matrix.md)。

- 命令名：`snake_case`；JSON 字段：`camelCase`；UI 事件：`kebab-case`。
- 所有响应失败时统一返回 `CommandError { code, message?, retryAfterMs? }`。
- 本文命令与 [IPC 矩阵](ipc-matrix.md) 已于 2026-12-09 同批对齐（43 条）；2026-12-12 增补缓存与举报/删除 4 条后为 47 条。消息 MVP、媒体与导入/自毁切片的命名以此为准，不再标为提案。其余缺口命令仍为提案。
- 产品决策（阶段二 MLS、7 天离线密文、不提供服务端备份/恢复、美国运营主体）以 [产品需求](../product/requirements.md) 与 [技术要求](../tech/requirements.md) 为准；本文不重复。
- 最小密码长度为 8 个 Unicode scalar value，属于命令边界的契约语义：短于该值 core 返回 `INVALID_INPUT`。`crates/keel-contracts` 与 `@keel/contracts` 各自只有这一处定义（两端手工同步，值必须一致）；不升 `CONTRACT_VERSION`。

## 1. 现有 22 条命令（v2；v3 删除 #14–16 三条图案命令；v14 删除原 #18 `vault_export_wallet_key`）

| # | 命令 | 请求 | 响应 |
|---|---|---|---|
| 1 | `core_init` | `{ locale, appVersion }` | `{ contractVersion, vault, push }` |
| 2 | `vault_status` | `{}` | `VaultStatus` |
| 3 | `vault_preview_mnemonic` | `{}` | `{ words: string[] }` |
| 4 | `vault_commit` | `{ password, confirm: MnemonicConfirmation[] }` | `{ address }` |
| 5 | `vault_cancel_preview` | `{}` | `void`（响应类型待确认） |
| 6 | `vault_import` | `{ words, password }` | `{ address }` |
| 7 | `vault_unlock` | `{ password }` | `VaultStatus` |
| 8 | `vault_unlock_biometric` | `{}` | `VaultStatus` |
| 9 | `vault_lock` | `{ reason }` | `VaultStatus` |
| 10 | `vault_enable_biometric` | `{ password }` | `VaultStatus` |
| 11 | `vault_disable_biometric` | `{ password }` | `VaultStatus` |
| 12 | `vault_change_password` | `{ oldPassword, newPassword }` | `void`（待确认） |
| 13 | `vault_enable_duress` | `{ password, duressPassword }` | `void`（待确认） |
| 14 | `vault_set_pattern` | `{ password, pattern }` | `void`（待确认）；**v3 删除** |
| 15 | `vault_verify_pattern` | `{ pattern }` | `void` / `{ ok }`（待确认）；**v3 删除** |
| 16 | `vault_clear_pattern` | `{ password }` | `void`（待确认）；**v3 删除** |
| 17 | `vault_export_mnemonic` | `{ password }` | `{ words: string[] }` |
| 18 | `push_status` | `{}` | `PushState` |
| 19 | `push_set_enabled` | `{ enabled }` | `PushState` |
| 20 | `settings_get` | `{}` | `Settings` |
| 21 | `settings_update` | `{ patch }` | `Settings` |

> **V3 删除（已实现，2026-12-07，D11）**：#14–16 三条图案命令及其 DTO 已从 Rust/TS 双向契约删除，不留兼容壳。删除后命令为 19 条、`CONTRACT_VERSION` 已升 3；媒体 4 条、导入校验 1 条、关闭自毁 1 条、消息 MVP 18 条、缓存 2 条与举报/删除 2 条已进契约，现为 47 条（见 2.12、2.14、2.15、2.16）。
> **V14 删除（2026-12-25，已实现）**：原 #18 `vault_export_wallet_key` 与 `VaultExportWalletKeyResponse` 已从 Rust/TS 契约层彻底删除，不留兼容壳（当前未发布）；命令数 67→66、`CONTRACT_VERSION` 13→14，事件仍 14、错误码仍 24。上表 `vault_export_mnemonic` 保留（仅导出恢复短语/助记词）；其后编号顺延重排，本表有效命令 18 条（另有 #14–16 三条已删除行留作历史对照）。

## 2. P0 缺口命令（提案）

> 每条都标注状态；「建议响应」是轮廓，不是最终 DTO。本期基线按 P0 规划下列命令；
> 它们与 [IPC 矩阵](ipc-matrix.md) 第 5.2 节的产品优先级并不完全一致（矩阵把会员、目录
> 列为 P1，媒体组列为 P2），实际排期以评审确认为准。`message_decrypt` 原提案仅服务于
> 已取消的“关闭态”，不再需要（待评审）。

### 2.1 账号、资料与首屏

> 2026-12-07 原草案（D12）：昵称与头像进服务端 account。**已被 2026-12-16 方案取代**：昵称与头像改为本地存储并随消息加密信封携带，服务端不存储；预置头像池、不支持上传。以下 D12 接口不实现。

| 命令 | 建议请求 | 建议响应 | 主要错误码 | 状态 / 待确认 |
|---|---|---|---|---|
| `account_get` | `{}` | `{ address, profile, membership, push: PushState, unread, pendingRequests }` | `VAULT_LOCKED`、`NETWORK`、`INTERNAL` | 缺失·提案。取代原 `account_summary_get`；账号资料与会员聚合读取；是否与 `vault_status` 合并待架构确认 |
| `account_update` | `{ displayName?, avatar?, removeAvatar? }` | `AccountProfile` | `INVALID_INPUT`、`MEDIA_TOO_LARGE`、`MEDIA_FORMAT_UNSUPPORTED`、`NETWORK`、`AUTH_FAILED`、`VAULT_LOCKED` | 缺失·提案。昵称与头像写入；`avatar` 为 `{ handle, mime }`，由 core 读取并上传；头像 ≤2 MB、JPEG/PNG/WebP，客户端上传统一缩到 512×512 |
| `profile_get` | `{ address }` | `{ displayName, avatarUrl? }` | `NOT_FOUND`、`NETWORK`、`AUTH_FAILED` | 缺失·提案。读取联系人或消息请求方的公开资料；头像 URL 短期有效；仅已建立关系可读 |

```ts
// 草案
interface AccountGetResponse {
  address: string;
  profile: AccountProfile;
  membership: { active: boolean; until: number | null };
  push: PushState;
  unread: number;
  pendingRequests: number;
}

interface AccountProfile {
  displayName: string | null;
  avatarUrl: string | null; // 服务端短期地址；无头像为 null
  updatedAt: number | null;
}
```

- 昵称与头像均为明文，不做 E2E、不做逐次签名；传输安全由 WSS/HTTPS 提供。服务端与运维可读，这是已接受的产品取舍。
- 头像不经过 WebView 的 `fetch`：UI 通过平台选择器拿到 handle，`account_update` 由 core 读取并上传；token 不进 JS。

### 2.2 会话与消息

| 命令 | 建议请求 | 建议响应 | 主要错误码 | 状态 / 待确认 |
|---|---|---|---|---|
| `conversation_list` | `{}` | `{ conversations: ConversationSummary[] }` | `VAULT_LOCKED`、`NETWORK` | 缺失 |
| `message_list` | `{ conversationId, beforeSeq?, limit }` | `{ messages: Message[], hasMore }` | `NOT_FOUND`、`NETWORK` | 缺失 |
| `sync_pull` | `{ cursor, limit? }` | `{ changes, nextCursor, resync: boolean }` | `NETWORK`、`INTERNAL` | 缺失·待确认。cursor 失效时 `resync: true` 触发全量刷新；是否与 `message_list` 合并待定 |
| `message_send` | `{ to, clientId, kind: "text", text }` / `{ to, clientId, kind: "media", text?, attachments }` | `{ id, serverSeq?, status, sentAt? }` | `INVALID_INPUT`、`NETWORK`、`BLOCKED`（v13）、`MEMBERSHIP_REQUIRED`、`RATE_LIMITED` | 已进契约；首条消息请求走同一命令；重试复用 `clientId`；block 检查位置与早期 dedup 收窄见消息契约 §6.1 |
| `message_ack` | `{ ids: string[] }` | `{ acked: string[] }` | `INVALID_INPUT`、`NETWORK` | 缺失。本地持久化后再 ack |
| `message_decrypt` | `{ id }` | `{ text }` | `VAULT_LOCKED`、`NOT_FOUND`、`INTERNAL` | 不采用（2026-12-26 v16 定稿）：旧“关闭态”方案已撤回，延迟揭示由单条 `message_reveal` 承载；本行保留历史 |

```ts
// 草案（历史；v13 基础 relations 不存 blocked，本地 local_blocks 叠加；以 messaging-v1-draft §10 为准）
type Relation = "none" | "requested" | "accepted" | "blocked";

interface ConversationSummary {
  id: string;
  address: string;
  unread: number;
  lastMessageAt: number;
  lastPreview: string | null; // 仅本地解密摘要，不落盘
  relation: Relation;
}

type MessageStatus = "sending" | "sent" | "delivered" | "expired" | "failed";

interface Message {
  id: string;
  conversationId: string;
  direction: "in" | "out";
  status: MessageStatus;
  sentAt: number;
  serverSeq?: number;
}
```

### 2.3 消息请求（Message Requests）

| 命令 | 建议请求 | 建议响应 | 主要错误码 | 状态 / 待确认 |
|---|---|---|---|---|
| `request_list` | `{}` | `{ requests: MessageRequest[] }` | `NETWORK` | 缺失。是否并入 `conversation_list` 待确认 |
| `request_accept` | `{ peer }` | `{ conversation: ConversationSummary }` | `NOT_FOUND`、`NETWORK` | 缺失 |
| `request_reject` | `{ peer }` | `{ blockedAt }` | `NOT_FOUND`、`CONFLICT`、`NETWORK` | 已进契约（v13 更新）。拒绝即拉黑；先查 accepted → 409（即使已有 active block）；发送方收到中性 undelivered 回执，不暴露拒绝原因 |

```ts
// 草案
interface MessageRequest {
  id: string;
  peer: string; // 完整地址仅本地展示
  receivedAt: number;
  preview: string | null;
}
```

### 2.4 举报与拉黑

| 命令 | 建议请求 | 建议响应 | 主要错误码 | 状态 / 待确认 |
|---|---|---|---|---|
| `report_submit` | `{ target: { messageId } \| { peer }, category, includePlaintext? }` | `{ reportId, receivedAt }` | `INVALID_INPUT`、`NETWORK`、`RATE_LIMITED` | 已进契约（2026-12-12）。分类 `spam`/`harassment`/`csam`/`other`；默认不附明文；完整错误面见 2.16；见 [契约增量](account-report-v1-draft.md) |
| `block_add` | `{ address }` | `BlockedAddress`（`{ address, blockedAt }`） | `INVALID_INPUT`、`NETWORK`、`BLOCKED`（服务端） | 已进契约（v13）；即时生效、无冷却；保留 accepted 历史、只清 pending；本地 `blocked_at` 取服务端返回 `blockedAt` |
| `block_remove` | `{ address }` | `BlockRemoveResponse`（`{ unblockedAt? }`） | `NETWORK`、`BLOCKED`（服务端） | 已进契约（v13）；即时生效、无 24h 冷却、无 `cooldownUntil`；未决保护项完整同步成功后 DELETE，失败保留保护锁可重试 |
| `block_list` | `{ localOnly?: boolean }`（可省略） | `{ blocks: BlockedAddress[] }` | `NETWORK`（仅联网校准） | 已进契约（v13）；`localOnly:true` 只读本地不联网；联网/本地均返回含保护项的本地有效列表 |

```ts
// 草案（v13 已去 cooldownUntil）
type ReportCategory = "spam" | "harassment" | "csam" | "other";

interface BlockedAddress {
  address: string;
  blockedAt: number;
}

interface BlockRemoveResponse {
  unblockedAt?: number;
}
```

### 2.5 地址目录

| 命令 | 建议请求 | 建议响应 | 主要错误码 | 状态 / 待确认 |
|---|---|---|---|---|
| `address_lookup` | `{ address }` | `{ exists: boolean, suites: number[] }` | `INVALID_INPUT`、`NETWORK` | 缺失。精确匹配，不返回相似地址 |

### 2.6 媒体（会员）

> 字段表、进度事件、错误码、幂等/重试语义与已确认结论见 [媒体契约增量](media-v3-draft.md)。本节只保留 v3 概要，细节以增量文档为准。

| 命令 | 建议请求 | 建议响应 | 主要错误码 | 状态 / 待确认 |
|---|---|---|---|---|
| `media_upload` | `{ taskId, uploadId, messageId, attachmentId, variant, kind, mime, plaintextSize, plaintext }` | `{ taskId, uploadId, mediaId, attachmentId, variant, acceptedAt, expiresAt, ciphertextSize, ciphertextSha256 }` | `MEMBERSHIP_REQUIRED`、`MEDIA_TOO_LARGE`、`MEDIA_FORMAT_UNSUPPORTED`、`INVALID_INPUT`、`AUTH_FAILED`、`CONFLICT`、`RATE_LIMITED`、`NETWORK`、`VAULT_LOCKED` | 已进契约·待实现（core/服务端）。请求传明文 handle/bytes，core 加密；`uploadId` 为每个对象（主媒体/预览图）独立的幂等键 |
| `media_download` | `{ taskId, mediaId }` | `{ taskId, mediaId, meta, payload, ciphertextSize, ciphertextSha256, plaintextSha256?, expiresAt }` | `NOT_FOUND`、`MEDIA_EXPIRED`、`INVALID_INPUT`、`AUTH_FAILED`、`NETWORK`、`VAULT_LOCKED` | 已进契约·待实现（core/服务端）。默认返回受保护临时文件 handle，bytes 仅限小文件；进度事件见增量文档第 3 节 |
| `media_ack` | `{ mediaId }` | `{ mediaId, ackedAt, alreadyAcked }` | `NOT_FOUND`、`INVALID_INPUT`、`AUTH_FAILED`、`NETWORK` | 已进契约·待实现（core/服务端）。幂等；ack 即删，tombstone 按状态保留；已过期也按成功处理 |
| `media_cancel` | `{ taskId }` | `{ taskId, cancelled }` | `INVALID_INPUT`、`INTERNAL` | 已进契约·待实现（core）。按 `taskId` 取消；未知或已结束任务返回 `cancelled: false` |

`kind` 首期只 `"image" | "voice"`；`"video" | "file"` 为后续扩展，当前发送返回 `MEDIA_FORMAT_UNSUPPORTED`。外层信封只 `kind=media`，内层 payload 用 `t` 区分 image/voice；中继不得见 mime、时长、尺寸（2026-12-07 已确认，Q4）。系统选择器属于平台层，不进 CoreClient。

> 下载 URL 签名（G4）见 2.11.4；tombstone 与 TTL 锚点见增量文档 1.5 与第 5 节。

### 2.7 会员

| 命令 | 建议请求 | 建议响应 | 主要错误码 | 状态 / 待确认 |
|---|---|---|---|---|
| `membership_get` | `{}` | `MembershipState` | `NETWORK` | 缺失。以服务端 entitlement 为准 |
| `membership_restore` | `{}` | `{ restored: boolean, membership: MembershipState }` | `NETWORK`、`INTERNAL` | 缺失。需区分“无可恢复项”和网络错误 |
| `membership_manage` | `{}` | `{ opened: boolean }` | `INTERNAL` | 缺失·待确认。可能属于 `PlatformAdapter`（打开系统订阅页），不是 core IPC |

```ts
// 草案
interface MembershipState {
  active: boolean;
  until: number | null;
  tier: "none" | "plus";
  source: "none" | "store" | "promo";
}
```

### 2.8 删除账号（App Store 5.1.1(v)）

| 命令 | 建议请求 | 建议响应 | 主要错误码 | 状态 / 待确认 |
|---|---|---|---|---|
| `account_delete` | `{ password, deleteServer: boolean }` | `AccountDeleteResponse { taskId?, acceptedAt?, alreadyAccepted?, nonce? }` | `AUTH_FAILED`、`VAULT_LOCKED`、`NETWORK`、`RATE_LIMITED`、`INVALID_INPUT`、`INTERNAL` | 已进契约（2026-12-21 v10 更新）。仅显式 `deleteServer=false` 可离线/只清本地（不发服务端请求、无 `taskId`/`nonce`）；`true` 时先签名提交、受理≠完成，`done` 后才擦本地（两阶段进度，期间经 `account_delete_status` 轮询）；`deleteServer=true` 请求前离线/网络门关闭返回 `NETWORK`，不擦本地、不静默降级；受理响应含 `nonce`；`pending/running` 期间服务端拦截；完整错误面见 2.16。见 [契约增量](account-report-v1-draft.md) |
| `account_delete_status` | 无请求参数（不新增 request struct；`{ address, nonce }` 仅属 HTTP body） | `AccountDeleteStatusResponse { phase, taskId?, acceptedAt?, updatedAt?, completedAt? }` | `INVALID_INPUT`、`NETWORK`、`RATE_LIMITED`、`INTERNAL`（HTTP 404 映射 `phase="unconfirmed"`，非命令错误） | 已进契约（2026-12-21 v10，当时实际命令 65〔旧表 61 为未同步快照〕；当前基线 v16 / 67，v11 增 `message_peer_get`、v12 增 `account_delete_unlock`、v13 拉黑/解除不增命令、v14 删除 `vault_export_wallet_key` 67→66、v15 举报简化仍 66、v16 新增 `message_reveal` 66→67）。IPC 无请求参数；内核凭本地持久化的 `(address, nonce)` 调服务端 `POST /v1/account/delete/status`（body 仅属 HTTP 层；`requiresAccess:false`、限流 120/min/IP、`no-store`、未知/不匹配 404）；按最新 `accepted_at` 轮询；`phase` 六值含本地 `unconfirmed`；不返回地址/taskId/attempts/last_error |
| `account_delete_unlock` | `{ password: string }` | `VaultStatus` | `AUTH_FAILED`、`FORBIDDEN`、`VAULT_UNINITIALIZED`、`INTERNAL` | 已进契约（2026-12-23 v12，当前基线 v16 / 67）。删除恢复锁定态专用正常密码解锁：仅有效删除会话标记可用（入口 guard 与 `lock_ops` 内复核；`Missing` → `FORBIDDEN`、`Suspicious` → `INTERNAL`+`erase_failed` latch）；只验证正常密码槽位/正常 payload，duress/错密码 `AUTH_FAILED`，不擦除、不锁定、不写 wipe/删除 marker、不改 push/网络/生物识别/preview；与普通 `vault_unlock` 隔离，不启动 scanner/network/messaging/WS/通知清理；4409 gate 活跃时成功仅记录 fresh-unlock proof（由 `session_login_preflight` 消费，`account_delete`/`begin` 不消费）；UI 在 `account_delete` 返回 `VAULT_LOCKED` 时调用，无 4409 解锁后由 UI `networkEnable` 再重试 `account_delete`，4409 走 Direct。见 [契约增量](account-report-v1-draft.md) §2.5 |

> 上表是 IPC 层：UI 只传本地密码与 `deleteServer`；core 解锁后按 G3 生成签名对象并提交；服务端请求/响应以 2.11.3 为准。签名与幂等（G3）见 2.11.3；响应含 `alreadyAccepted` 与受理 `nonce`（首次响应给出请求 nonce；命中 active 任务返回该任务 nonce）。仅显式 `deleteServer=false` 时只执行本地擦除、不产生服务端任务；`deleteServer=true` 时受理≠完成，客户端持久化 `(address, nonce)` 轮询 `account_delete_status`，服务端 `done` 后才擦本地；`deleteServer=true` 离线/网络门关闭返回 `NETWORK`，不擦本地、不静默降级。

### 2.9 新增错误码（媒体 5 个 + 消息 1 个已进契约）

现有 15 个错误码保持不变，v3/v4 只做增量；当前已进契约为 24 个（v13 新增 `BLOCKED`）：

| 建议错误码 | 用途 | 状态 / 备注 |
|---|---|---|
| `RATE_LIMITED` | 发送/请求频率超限 | 已进契约；携带 `retryAfterMs` |
| `FORBIDDEN` | 未注册/账号不可用/关系不允许等通用失败 | 已进契约（S0a）；v13 起仅保留通用旧面，UI 显示通用失败文案 |
| `BLOCKED` | 双向 active block（v13 新增；服务端 `blocked` HTTP 403） | 已进契约（v13，错误码 23→24）；错误体不携带方向/地址/时间戳；UI 使用专属被拉黑文案；旧 v12 客户端按未知码失败关闭 `INTERNAL` |
| `CONFLICT` | 同步 cursor 失效、版本冲突、媒体幂等冲突 | 已进契约；`sync_pull` 用 `resync` 表达，未必需要独立码 |
| `MEDIA_TOO_LARGE` | 超出大小上限 | 已进契约；附件 10 MB（按明文计量）；视频 ≤25 MB 且 ≤1 分钟（2026-12-07 已确认） |
| `MEDIA_FORMAT_UNSUPPORTED` | 媒体格式不在首期支持范围 | 已进契约；首期图片 JPEG / PNG / WebP；语音 M4A / AAC（2026-12-07 已确认） |
| `MEDIA_EXPIRED` | 媒体未送达或超过 7 天 TTL | 已进契约；已 ack 的删除复用 `NOT_FOUND` |

头像上传复用 `MEDIA_TOO_LARGE` / `MEDIA_FORMAT_UNSUPPORTED`（≤2 MB，JPEG / PNG / WebP），不另设错误码。

客户端必须把未知错误码按 `INTERNAL` 处理并显示通用文案，避免旧客户端因新增码崩溃。

### 2.10 平台设置页与权限中心（PlatformAdapter，已定稿 2026-12-09）

> 这些是 `PlatformAdapter` 能力，不进入 `COMMANDS`，也不改变 `CONTRACT_VERSION`（版本 4 由 S0a 决定，本节不另升）。`permissions.ts` 定义类型，`platform.ts` 导入并声明方法。

| 能力 | `PlatformAdapter` 方法 | 请求 | 响应 | 备注 |
|---|---|---|---|---|
| `permission_get` | `getPermission(kind)` | `{ kind: PermissionKind }` | `PermissionState` | 只读，不得触发系统弹框 |
| `permission_request` | `requestPermission(kind)` | `{ kind: PermissionKind }` | `PermissionState` | 只在用户动作或功能实际使用时调用；`faceId` 不提供请求 |
| `open_app_settings` | `openAppSettings(target?)` | `{ target?: "app" \| "notifications" }` | `boolean` | 只表示页面已拉起，不代表授权变更 |
| 读取剪贴板 | `readClipboardText?()` | — | `string \| null` | 可选方法；UI 做能力检测，仅导入页 Paste 按钮在用户手势内调用 |

```ts
// permissions.ts
type PermissionKind =
  | "camera" | "photos" | "microphone"
  | "notifications" | "faceId" | "cellularData";
type PermissionStatus =
  | "notDetermined" | "granted" | "denied"
  | "restricted" | "limited" | "unknown";
interface PermissionState {
  kind: PermissionKind;
  status: PermissionStatus;
  supported: boolean; // false：该端/该批次不提供此行，UI 不渲染
  canRequest: boolean; // false：只能去系统设置恢复
}
type AppSettingsTarget = "app" | "notifications";

// platform.ts（同一接口）
interface PlatformAdapter {
  getPermission(kind: PermissionKind): Promise<PermissionState>;
  requestPermission(kind: PermissionKind): Promise<PermissionState>;
  openAppSettings(target?: AppSettingsTarget): Promise<boolean>;
  readClipboardText?(): Promise<string | null>;
}
```

首批语义（P0）：

- `supported=true` 首批只有 `notifications`、`faceId`（仅 iOS）、`cellularData`（仅 iOS，恒 `unknown`）；Android 的 `faceId`/`cellularData` 返回 `supported=false`。相机/相册/麦克风的 kind 先定义，实现随 S6，届时 UI 才渲染对应行。
- `requestPermission` 首批只对 `notifications` 有效；`faceId` 由设置里的生物识别开关触发既有认证流程，权限中心只读状态 + Manage。
- `getNotificationPermission`/`requestNotificationPermission` 保留为便捷方法，映射 `undetermined↔notDetermined`、`granted↔granted`、`denied↔denied`，与 `getPermission("notifications")` 共用同一原生状态源。
- `getPermission`/`requestPermission` 为必需方法，双端壳同批实现；`readClipboardText` 保持可选：iOS 与桌面尚未接线，改必需会迫使双端同批且让未实现端编译失败，UI 以能力检测隐藏 Paste 更符合按端推进。

平台语义：

- iOS：只能打开本应用设置页；不承诺直达通知/麦克风子页；不能程序化开关权限。
- Android：`"app"` → 应用详情页；`"notifications"` → 本应用通知设置；不能程序化开关权限。
- macOS / Windows：打开系统设置对应面板；具体 URL scheme 与可达子页由各端确认；不能程序化开关权限。
- 网络访问没有运行时权限，不提供该能力。

客户端重查：

- 返回前台已有承载：`PlatformAdapter.subscribeAppState`（`"active" | "background"`）与 `getAppState()`。
- 权限状态统一用 `getPermission(kind)` 重查；`getNotificationPermission()` 保留为通知的便捷方法。
- `openAppSettings` 返回 `true` 只表示设置页已拉起；权限状态必须重查，不得据此更新 UI 授权态。

### 2.11 协议底座定稿（G1–G4，非 IPC 命令）

> 2026-12-07 iris 复核定稿；只记录协议/服务端要求，不新增 IPC 命令。该节当时未升版；契约现为 4（S0a + S0b 消息契约冻结）。完整实现细节见 [技术要求 2.11](../tech/requirements.md)。

#### 2.11.1 G1 登录签名

- 签名字节：`UTF-8("keel/auth/v1") || 0x00 || deterministic_cbor`；k256 ECDSA/SHA-256；ECDSA nonce 按 RFC 6979（HMAC-SHA256）确定性派生，固定测试向量按其生成。
- CBOR RFC 8949 §4.2.1；字段 `act="login"`、`pk:bstr(33)`、`ch:bstr(32)`、`iat:uint`；`iat` 由挑战响应下发（Unix 秒），客户端原样签入；服务端从 `pk` 推导地址，不传 `addr`。
- 签名线上 64B `r||s` 大端、low-S；拒绝 `r`/`s` 越界、high-S、DER；`/v1/auth/verify` 的 `sig` 用 base64url 无填充。
- challenge 首次 verify 原子作废（无论成败）；发放限流按 IP + 地址。
- 固定测试向量（固定私钥/挑战/`iat`）；与 G3 两个签名域一起覆盖。

#### 2.11.2 G2 refresh 令牌

- refresh 为 256 位不透明 token，服务端只存 hash，原子轮换；窗口外复用即吊销 family 并强制重登。
- 客户端 single-flight；服务端对上一 token 给固定 10 分钟幂等窗，窗内重放返回同一后继（记录在 D1 `refresh_rotations`，后继为 AES-GCM 密文，条件 UPDATE CAS；超窗/已吊销吊销 family 并 401）；窗口外按重放处理。
- refresh 存系统钥匙串，access 仅内存；access 10–15 分钟，refresh/family 30 天绝对；WS 过期重连给短暂宽限。
- 吊销：登出、改密码、自毁、账号删除、新设备登录；生物识别失效不吊销；`device_id` 仅观测，不做安全授权。
- 残余风险：refresh 被盗 = 会话持续到检测/吊销或重登。

#### 2.11.3 G3 账号删除签名与幂等

- 域标签 `keel/account/v1`；签名消息与 G1 同构（domain || 0x00 || canonical CBOR）。
- 对象 `{act:"delete", pk:bstr(33), ch:bstr(32), nonce:bstr(16..=32)}`；`/v1/auth/challenge` 的 `purpose` 可选（默认 `login`，删除传 `delete`），与用途绑定，首次 verify 原子作废。
- 重试：challenge 作废后必须重新获取 challenge，但复用同一 nonce；服务端先按地址查 `deletion_jobs` 中 **`status='pending'`** 的任务（同 nonce 优先），命中则直接返回同一 taskId/`alreadyAccepted=true`，不再校验或作废当前 challenge；`done`/`failed` 不命中，按新删除意图验签并新建任务；未命中才校验并作废 challenge。
- `/v1/account/delete` 响应 `{taskId, acceptedAt, nonce}`（首次含请求 `nonce`、无 `alreadyAccepted`；命中 active 返回 `{taskId, acceptedAt, alreadyAccepted:true, nonce:该任务 nonce}`）；幂等只看同址 active（`pending/running`），同 nonce 优先、无 7 天时限，done/failed 不命中；`deletion_jobs` 终态（done/failed）保留 30 天作回执，active 永不按龄删除。`/v1/account/delete/status`（`requiresAccess:false`）以 `{address, nonce}` 查最新 `accepted_at`，返回 `{status, acceptedAt, updatedAt, completedAt?}`；限流 120/min/IP、`no-store`、未知/不匹配 404，不返回地址/taskId/attempts/last_error；`pending/running` 期间服务端拦截登录/刷新/鉴权/WS/会员/ASSN/push（详见 [account-report-v1-draft.md](account-report-v1-draft.md)）。
- 固定测试向量（固定私钥/挑战/nonce）见 `docs/contract/vectors/account-delete-g3.json`，内核与服务端测试共用；64B low-S、base64url 无填充，拒绝 high-S/DER/越界。

#### 2.11.4 G4 媒体下载 URL 签名

- 新增 `POST /v1/media/{key}/sign`（access token）；签发鉴权以媒体对象归属为准：仅 owner（上传者）或 recipient（`X-Keel-To`）可签，其他主体按对象不存在处理（2026-12-12 收敛，终稿见[媒体契约增量](media-v3-draft.md) §1.2.1）；按地址限流；日志只记录地址哈希或令牌 id、时间、key 标识/哈希，不记完整地址、sig、完整 URL/query 或请求体，短保留。
- HMAC-SHA256、32B Worker Secret、`kid`、双密钥重叠 ≥1h + 时钟偏差、常量时间比较、域标签 `keel/media/v1`；URL `?exp=&kid=&sig=`，sig 覆盖 key||exp，不含地址，有效期 1h。
- 签名输入：`UTF-8("keel/media/v1") || 0x00 || key_bytes || 0x00 || exp_ascii`；`sig` base64url 无填充。
- `/m/*` 响应头：`Cache-Control: private, no-store`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、`Content-Type: application/octet-stream`；不开 CORS。
- `/m/*` 与 `/v1/media/{key}/sign` 的路径、query、请求体从 logs/analytics/error reporting 排除，或只记哈希；不得记录 key 明文、完整 URL、query 或 `sig`。
- **例外（2026-12-12，用户书面接受）**：Workers Logs 在 `observability.enabled=true` 时会记录含 `exp`/`kid`/`sig` 的完整 `/m/*` URL，Cloudflare 不支持字段级脱敏，与上一条冲突。经用户拍板按例外处理：接受该记录——`sig` 仅 1 小时有效、日志仅账号内可见、保留期短，因此不关闭 observability 以保留排障能力；出现签名滥用或日志外泄时重评（关闭 observability、改为 Header 签名或自建日志过滤）。

### 2.12 导入短语校验（v3 内追加，2026-12-07 已定）

> 决定：v3 尚未发布，`vault_validate_mnemonic` 在 v3 内追加，不升 `CONTRACT_VERSION`；命令 23 → 24 已落契约，事件与错误码数量不变。core（`keel-core` / `keel-session`）与 Android UI 已实现，iOS/桌面壳待接。

| 命令 | 建议请求 | 建议响应 | 主要错误码 | 状态 |
|---|---|---|---|---|
| `vault_validate_mnemonic` | `{ words: string[] }` | `{ reason: "ok" \| "wordCount" \| "wordList" \| "checksum" }` | `INVALID_INPUT`（仅请求 DTO 非法）、`INTERNAL`（内部故障） | 已实现（core + Android）；iOS/桌面待接 |

语义：

- 只读：不创建 vault、不持有秘密、不落盘、不联网；调用前无需解锁。
- `words` 为 UI 按空白切分后的原始词；core 先 trim 首尾空白并转小写，再校验。
- 检查顺序：词数（仅 12/15/18/21/24，否则 `wordCount`）→ 词表（不在 BIP-39 英文词表则 `wordList`）→ 校验和（失败 `checksum`）→ `ok`。core 复用现有 `Mnemonic::parse` 的错误分类，UI 不复制词表。
- 用户输入问题（词数/词表/校验和）全部通过响应的 `reason` 返回，不走 `CommandError`；只有内部故障返回 `INTERNAL`。`INVALID_INPUT` 仅用于请求 DTO 本身不合法（如 `words` 缺失或类型错误），不用于短语内容错误。UI 在导入页内联显示三类错误，不先进入密码页。
- `words` 属秘密：请求 DTO 必须 Zeroize/ZeroizeOnDrop，Debug 只输出词数，禁止日志/错误上报；响应不得回显词。

### 2.13 生物识别内核语义（B1，2026-12-08 已定）

> 三条命令名已在目录中；B1 补齐内核实现，唯一新增字段为 `VaultStatus.biometricEnabled`。该切片当时未升版；当时版本 4、43 命令 / 11 事件 / 21 错误码。（2026-12-12 增补 2 条缓存命令后为 45 命令 / 12 事件；再增举报/删除 2 条后为 47 命令。）

| 命令 | 请求 | 响应 | 主要错误码 | 状态 |
|---|---|---|---|---|
| `vault_enable_biometric` | `PasswordRequest` | `VaultStatus` | `AUTH_FAILED`、`BIOMETRIC_UNAVAILABLE`、`VAULT_LOCKED`、`VAULT_UNINITIALIZED`、`INVALID_INPUT`（duress 已开启 / 票据失效）、`INTERNAL` | 内核已实现；双端已接线，Android 已真机验收，iOS 待验收 |
| `vault_disable_biometric` | `PasswordRequest` | `VaultStatus` | `AUTH_FAILED`、`VAULT_LOCKED`、`VAULT_UNINITIALIZED`、`INTERNAL`（OS 凭据删除失败） | 同上 |
| `vault_unlock_biometric` | `{}`（壳先 unwrap 平台 blob，把 MWK 交给 session） | `VaultStatus` | `BIOMETRIC_UNAVAILABLE`、`BIOMETRIC_KEY_INVALIDATED`、`VAULT_UNINITIALIZED`、`INTERNAL` | 同上 |

字段与语义：

- `VaultStatus.biometricEnabled?: boolean`：语义为**文件里有 bio wrap**，不是“当前可用”；可用性仍看 `biometric` / `strongBiometric`。Rust `#[serde(default)]`，TS 可选，缺失按 false。
- 启用为两段式（壳层）：`begin(password) -> ticket(MWK, generation)` → 平台 wrap → `finish(ticket, blobRef, blob)`；锁定、改密、disable 或擦除等状态变化会使 ticket 失效。
- `blob` 对内核是不透明字节：Android 存 OS 包裹后的 MWK 密文；iOS 存标记 `b"kc1"`，MWK 本身由 `biometryCurrentSet` 保护的 Keychain 条目持有（`blobRef` 为 account）。
- 关闭为 delete-first：先删 OS 凭据，失败返回 `INTERNAL` 且文件/内存保持启用；成功后移除 wrap，写盘失败不回滚内存，仍返回成功且 `enabled=false`（下次持久化补清）。
- 解锁 AEAD 失败或 duress payload → `BIOMETRIC_KEY_INVALIDATED` 并自愈移除 wrap；结构损坏 → `INTERNAL`，不删 bio。自愈写盘失败不回滚内存，仍返回 `BIOMETRIC_KEY_INVALIDATED`。
- duress 开启时不允许启用（`INVALID_INPUT`）；改密 / 启用 duress 会移除 bio。
- `enable_duress` 的错密码与 `change_password` 一致：`WrongPassword` → `AUTH_FAILED`。

实现状态：Rust 契约、`keel-core`、`keel-session` 已完成；Android 壳已接线，2026-12-08 在真机 R3CRB0JSJPZ 上验收通过（含取消、lockout、改密清 bio、指纹增删后的 `KEY_INVALIDATED` 与重新启用）；iOS 壳已接线，2026-12-09 在真机 00008150-001C59A12EA3C01C 上验收通过（提交 9077d20，含软锁下 Face ID 解锁、用户取消、重复错脸回落密码、开关往返；Face ID 重录自愈与锁屏态 `-25308` 未覆盖）；桌面壳待接。平台错误映射（`CANCELLED`、`LOCKOUT` + `retryAfterMs`、`KEY_INVALIDATED`、`UNAVAILABLE`，`CRYPTO_ERROR` 按 `KEY_INVALIDATED` 处理）已随双端接线实现并经真机验证；iOS 解锁读为单次 Keychain 读取，见 [B1 文档](../tech/b1-biometric-kernel.md) §3.3.1。

### 2.14 关闭自毁密码（v3 内追加，2026-12-09 已定）

> 共享设置页需要 duress 开关，原目录只有开启命令。`keel-core` 的 `Vault::disable_duress` 已存在并有测试；本切片补契约名与 `keel-session` 编排，当时未升版；契约现为 4。

| 命令 | 请求 | 响应 | 主要错误码 | 状态 |
|---|---|---|---|---|
| `vault_disable_duress` | `PasswordRequest` | `VaultStatus` | `AUTH_FAILED`、`VAULT_UNINITIALIZED`、`INTERNAL` | Rust 契约 + `keel-session` 已实现；Android/iOS 壳已接线（2026-12-09） |

语义：

- 只接受正常密码；自毁密码与错误密码一律 `AUTH_FAILED`，不触发擦除。
- 未开启 duress 时关闭为幂等成功（payload 本就 `duressEnabled=false`），不返回 `INVALID_INPUT`。
- 写盘失败：`apply_and_persist` 回滚内存 vault（vault 随之变为锁定），返回 `INTERNAL`，duress 仍开启。locked 态下 `VaultStatus.duressEnabled` 按设计恒为 false，设置页只能在 `state == Unlocked` 时渲染 duress 开关。
- **不动生物识别 wrap**（B1 §4）：成功返回后 `biometricEnabled` 不变，不删除 OS 凭据。
- 响应取 `VaultStatus`（与其他 vault 变更命令一致），UI 直接读 `duressEnabled`。

### 2.15 消息 MVP 契约（S0a + S0b，2026-12-09 冻结；版本 4）

> 完整 HTTP API、错误体映射、TTL/幂等、token 轮换与吊销、首登语义、日志字段见 [消息 MVP 契约](messaging-v1-draft.md)。本节只同步 IPC 命令账本；DTO 已落 `crates/keel-contracts/src/messaging.rs` 与 `packages/contracts/src/messaging.ts`。
> 命名以 [消息 MVP 计划](../tech/messaging-mvp-plan.md) 的命令表为起点冻结：不采用 `conversationId` 分页、不采用合并的 `block_set`。

| 命令 | 入参 | 备注 |
|---|---|---|
| `network_enable` | `{}` | P0 网络门；返回 `{ enabled }`（未解锁/引导态返回 `false` 且门保持关闭；keystore 读取/解析或存储故障返回 `INTERNAL`，文件超限返回 `INVALID_INPUT`） |
| `session_status` / `session_login` / `session_logout` | `{}` / `{}` / `{}` | 登录态；token 不进 UI；`session_login` 无入参，challenge 与签名只在 core 内完成 |
| `conversation_list` | `{}` | 含未读、最后消息摘要、关系状态 |
| `message_list` | `{ address, beforeSeq?, limit }` | 按地址分页 |
| `message_send` | `{ to, clientId, kind:"text", text }` / 媒体变体 | 首条请求同命令；重试复用 id；媒体见消息 MVP 契约 §6.2 |
| `message_retry` | `{ id }` | 不自动重发 |
| `message_ack` | `{ ids }` | 本地持久化后再 ack |
| `conversation_mark_read` | `{ address }` | 与 ack 区分 |
| `sync_pull` | `{ cursor, limit? }` | cursor 失效时 `resync` |
| `request_list` / `request_accept` / `request_reject` | `{}` / `{ peer }` / `{ peer }` | 拒绝即拉黑 |
| `block_add` / `block_remove` / `block_list` | `{ address }` / `{ address }` / `{ localOnly?: boolean }` | 即时生效、无冷却（v13 取代旧 24h 冷却）；`block_list` 返回含保护项的本地有效列表 |
| `directory_lookup` | `{ address }` | 精确匹配，不返回相似地址 |
| `terms_status` / `terms_accept` | `{}` / `{ version, digest? }` | 条款接受记录（2026-12-14，v4）。安装级独立 `terms.json`；精确版本匹配，版本不符 `INVALID_INPUT`，写失败 `INTERNAL`；`accept` 返回与 `status` 同形；有保险库无记录时内核 grandfather 静默补写；全程不联网 |

WS 帧协议、补发/去重与 `sync_pull`、IPC 事件增量见 [消息 MVP 契约](messaging-v1-draft.md) §9–§11；帧类型与关闭码落 `crates/keel-contracts/src/ws.rs` 与 `packages/contracts/src/ws.ts`，事件 6 → 11（见下节），版本仍为 4。

### 2.16 举报与账号删除契约（2026-12-12，版本 4）

> 完整 DTO、证据口径、删除顺序与错误面见 [举报与账号删除契约增量](account-report-v1-draft.md)；DTO 落 `crates/keel-contracts/src/{report,account}.rs` 与 `packages/contracts/src/{report,account}.ts`。HTTP 后端为 `POST /v1/report` 与 `POST /v1/account/delete`，口径见增量 §1.3/§1.5/§2/§3。

| 命令 | 请求 | 响应 | 主要错误码 | 备注 |
|---|---|---|---|---|
| `report_submit` | `{ target: { messageId } \| { peer }, category, includePlaintext? }` | `{ reportId, receivedAt }` | `INVALID_INPUT`、`NETWORK`、`RATE_LIMITED`、`AUTH_FAILED`、`VAULT_LOCKED`、`INTERNAL` | target 二选一；`includePlaintext` 仅 messageId 目标允许，默认 false；仅入站消息可作消息级举报；证据只送 `messageId`（`sentAt` 可选、仅 ±24h 交叉校验），未 ack 用服务端副本、已 ack 由内核补可选 `envelope`（UI 不传），服务端按入库 sha256 校验，缺失/不一致 400；明文限文字 ≤16 KiB；限流 10 次/分、50 次/天（`csam` 免日限）；状态查询不做（I8 已关闭，2026-12-18 用户拍板） |
| `account_delete` | `{ password, deleteServer }` | `AccountDeleteResponse { taskId?, acceptedAt?, alreadyAccepted?, nonce? }` | `AUTH_FAILED`、`VAULT_LOCKED`、`NETWORK`、`RATE_LIMITED`、`INVALID_INPUT`、`INTERNAL` | 本地密码校验；仅显式 `deleteServer=false` 可离线只清本地、无任务；true 先签名提交、受理≠完成，`done` 后才擦本地（两阶段进度，轮询 `account_delete_status`）；`deleteServer=true` 离线/门关返回 `NETWORK`、不擦本地、不静默降级；受理响应含 `nonce` |
| `account_delete_status` | 无请求参数（不新增 request struct；`{ address, nonce }` 仅属 HTTP body） | `AccountDeleteStatusResponse { phase, taskId?, acceptedAt?, updatedAt?, completedAt? }` | `INVALID_INPUT`、`NETWORK`、`RATE_LIMITED`、`INTERNAL`（HTTP 404 映射 `phase="unconfirmed"`，非命令错误） | 两阶段删除期间轮询服务端状态端点（HTTP body 仅属传输层）；`phase` 含本地 `unconfirmed`（对应服务端 404/不可确认，不提供返回/重登/进入主界面）；`done` 后才擦本地 |

### 2.17 延迟解密契约增量（v16，2026-12-26）

> 权威设计与冻结口径见 [延迟解密设计定稿](../design/delayed-decrypt-review-20261225.md)；本节只同步命令/DTO 账本。`CONTRACT_VERSION` 15→16；命令 66→67（仅新增 `message_reveal`）；事件仍 14、错误码仍 24；`messages` 表、信封/`local_blob`、加密算法、WS 帧、发送重试与媒体流程不变；无新增持久化明文/已展开标记。

| 命令 | 请求 | 响应 | 主要错误码 | 状态 / 备注 |
|---|---|---|---|---|
| `message_reveal` | `{ address, messageId }` | `{ id, kind, text?, attachments? }` | `VAULT_LOCKED`、`NOT_FOUND`、`INVALID_INPUT` | 已进契约（2026-12-26 v16）。需保险库已解锁；accepted 双向可揭示（入站+出站文本/媒体行）；requested 仅当前 `latest_inbound_text` 且 `messageId==previewMessageId` 的入站文本行（该关系下媒体/更早/出站/非 preview 行 `NOT_FOUND`）；blocked/rejected/其他关系及删除/过期/占位/跨 peer/未知 id 一律 `NOT_FOUND`（不泄露存在性）；只读不写库、不改已读/状态/时间戳、不联网不触发媒体下载、不写日志；响应 DTO `ZeroizeOnDrop` + 脱敏 `Debug`；`kind` 保留 `Unknown { innerKind }`；不新增错误码 |

DTO 与字段变更：

```ts
interface Settings {
  autoDecryptMessages: boolean; // 替换旧 autoDecrypt；默认 true，本机保存
  autoLockMinutes: 15 | 60 | 240;
  messageExpirySecs: number | null;
  cacheCleanupInterval: "daily" | "weekly" | "monthly";
}

interface SettingsPatch {
  autoDecryptMessages?: boolean; // 缺省=不改；显式 null/类型错解析拒绝 INVALID_INPUT
  autoLockMinutes?: 15 | 60 | 240;
  messageExpirySecs?: number | null;
  cacheCleanupInterval?: "daily" | "weekly" | "monthly"; // wire 宽收，内核校验
}

interface Message {
  // ...原字段
  sealed?: boolean; // 关闭/失败时为 true；省略 text/attachments/caption/预览
}

interface MessageRequest {
  // ...原字段
  previewMessageId?: string; // 有预览行时开启/关闭都返回
  filtered: boolean; // 内核本地计算，开启/关闭都返回
}

interface MessageRevealRequest { address: string; messageId: string; }
interface MessageRevealResponse {
  id: string;
  kind: "text" | "media" | { kind: "unknown"; innerKind: number };
  text?: string | null;
  attachments?: MessageAttachment[];
}
```

- **设置持久化与 fail-closed**：旧 JSON key `autoDecrypt` 忽略、不迁移；缺新 key 的旧文件按默认 `true`；显式 `null`/类型错/其他字段非法均整文件 fail-closed（不重写、有效 `autoDecryptMessages=false`、重启仍失败）；`settings_get` 失败态返回 `INTERNAL`；`message_list`/`request_list` 按 `false` 工作但不报错；仅含 `autoDecryptMessages` 的 patch 可恢复写入，其他 patch 与清理记账拒绝 `INTERNAL`；写失败保持原状态。
- **列表与摘要**：关闭/失败时 `message_list` 非占位行带 `sealed: true`、省略 `text`/`attachments`/caption/内层元数据（占位/`undecodable` 不标 `sealed`）；`conversation_summary`/`conversation_list` 省略 `lastPreview`；`request_list` 省略 `preview`、保留 `previewMessageId` 与 `filtered`（内存计算、不外发、不记日志）。
- **垃圾过滤单源**：keywords `gift card`、`casino`、`crypto giveaway`、`礼品卡`、`刷单`、`博彩`；domains `bit.ly`；大小写不敏感、keywords 子串、domains hostname 精确/子域、缺失/空白不命中；TS/Rust 共享 25 条向量由 `check-contracts` 校验；UI 以 `request.filtered` 为生产事实来源。
- **兼容与条款**：`TERMS_VERSION=1` 仍维持开发阶段口径（2026-12-26；举报简化文案/生效日期 2026-12-25 已更新，发布前再统一升 2 并要求重新接受）。

## 3. UI 事件映射（v2 4 个 + 媒体增量 2 个 + S0b 5 个 = 11）

> v2 的 4 个事件保持不变；媒体增量新增 `media-upload-progress`、`media-download-progress`，字段与取消语义见 [媒体契约增量](media-v3-draft.md) 第 3 节；S0b 新增 5 个消息/关系/会话事件，见 [消息 MVP 契约](messaging-v1-draft.md) §11。

| 事件 | payload | 触发后 UI 行为 | 后续命令（v3 提案） |
|---|---|---|---|
| `push-wake` | `{}` | 显示“Checking for messages…”；不展示内容、发件人、类型、条数 | `sync_pull` / `conversation_list` |
| `bio-invalidated` | `{ code: "BIOMETRIC_KEY_INVALIDATED" }` | 强制密码解锁；提示重新登记；不静默降级 | `vault_unlock`、`vault_enable_biometric` |
| `app-locked` | `{ reason }` | 全屏硬锁；清 UI 明文；不泄露原因细节 | `vault_unlock` / `vault_unlock_biometric` |
| `soft-locked` | `{}` | 生物识别软锁；清 UI 明文；不 zeroize 内存密钥；未启用生物识别时不触发 | `vault_unlock_biometric` |
| `message-received` | `{ messageId, serverSeq, unreadCount? }` | 刷新当前会话/会话列表；不展示内容 | `message_list` / `conversation_list` |
| `request-updated` | `{ pendingCount }` | 只刷新 `request_list`（接收方角标） |
| `receipt-updated` | `{ messageId, status }` | 更新该条消息状态；请求方结果刷新 `conversation_list`；错过由状态端点兜底 | `messages/status` / `conversation_list` |
| `relation-updated` | `{ blockedCount }` | 刷新黑名单/关系 | `block_list` / `conversation_list` |
| `session-updated` | `{ loggedIn, accessExpiresAt? }` | 登录态变化（登出、4409、token 过期） | `session_status` |

约束：事件 payload 不含消息内容、发件人、完整地址、token 或密钥；`push-wake` 只作为拉取信号。

## 4. 兼容策略

1. **只增 + 明确删除**：v3 新增命令、DTO、错误码与 UI 事件，并删除三条图案命令（`vault_set_pattern` / `vault_verify_pattern` / `vault_clear_pattern`，含 DTO；2026-12-07 已定，D11）。其余 19 条 v2 命令的名称、请求/响应语义与错误码不变。
2. **版本升级**：D11 删除已在 Rust/TS 双端合并；S0a 消息契约使 `CONTRACT_VERSION` 升到 4。媒体 4 条、导入校验 1 条、关闭自毁 1 条、消息 MVP 18 条、缓存 2 条与举报/删除 2 条已落契约。`check:contracts` 与 `contract_dump` 已同步为 47 条（2026-12-09 快照；当前 2026-12-26 基线 v16 / 67 条命令 / 14 事件 / 24 错误码，见文首与 2.17）。
3. **命令/事件目录同步**：新增前需同时更新 Rust `commands.rs` / `events.rs`、TS `commands.ts` / `events.ts`、`contract_dump`、`check-contracts.mjs` 与 47 / N 的目录断言。
4. **payload 校验**：当前 `check:contracts` 只比对目录清单；v3 落地前建议补 DTO 字段级校验（见 [IPC 矩阵](ipc-matrix.md) 5.1）。
5. **旧客户端**：核心在 `core_init` 返回 `contractVersion`；版本不匹配时的降级/拒绝策略待架构确认（倾向：核心拒绝未知版本的破坏性调用，只提供 v2 子集）。
6. **回滚**：v3 客户端连 v2 核心时，缺失命令按 `INTERNAL` 处理并隐藏入口；不引入运行时探测式降级。
7. **命名冻结**：本节命令名在评审通过前都可改；冻结后按 snake_case 只增不改。

## 5. 待确认清单

| 编号 | 事项 | 影响 |
|---|---|---|
| D1 | `account_get` 是否必要，或由现有 `vault_status` + `push_status` 组合 | 首屏调用次数；D12 已定用 `account_get` 聚合资料与会员 |
| D2 | `sync_pull` 与 `message_list` 的边界 | 离线同步复杂度 |
| D3 | `request_list` 是否并入 `conversation_list` | 首屏调用次数 |
| D4 | 被拉黑/限流的错误码拆分 | 发送失败文案与重试策略；已定（v13 拉黑设计 v4）：新增服务端 `blocked` / 客户端 `BLOCKED`（错误码 24），限流继续用 `RATE_LIMITED`；block 与 `forbidden` 分离；详见 [拉黑/解除设计](../tech/block-unblock-redesign-20261224.md) |
| D5 | 媒体命令模型与取消信令、服务端可见元数据、ack/删除错误码粒度 | 已关闭（2026-12-07）：新增 `media_cancel`；中继只暴露 `kind=media` + 密文大小；ack/tombstone 按增量文档；媒体契约已冻结 |
| D6 | `membership_manage` 是否属于 `PlatformAdapter` | 分层与双端实现 |
| D7 | `account_delete_status` 的轮询还是推送 | 2026-12-12 曾关闭（受理后立即本地擦除，移除命令与端点）；**2026-12-21 新决策重新引入状态查询**：恢复 `account_delete_status` 命令并新增 `POST /v1/account/delete/status`（`requiresAccess:false`，凭 `(address, nonce)` 轮询 `pending/running/done/failed`），配合“先删服务端完成再擦本地”的两阶段删除与 `nonce` 持久化；`taskId` 仅回执；见 [account-report-v1-draft.md](account-report-v1-draft.md) |
| D8 | 未知 `contractVersion` 的处理策略 | 版本兼容与灰度 |
| D9 | `openAppSettings` 是否只留在 `PlatformAdapter`，以及麦克风/相机权限读取 API | 已定（2026-12-09）：只留在 `PlatformAdapter`；读取统一为 `getPermission(kind)`，不新增 core 命令 |
| D10 | `message_decrypt` 是否正式从 v3 移除 | 已关闭（2026-12-26 v16）：`message_decrypt` 不采用，由 `message_reveal` 承载延迟揭示；旧口径已废止 |
| D11 | 图案移除后的 `vault_*_pattern` 命令废弃方式；`account_delete` 增加“是否删服务端”语义 | 已定（2026-12-07）：直接删除三条图案命令（含 DTO，不留兼容壳）；`account_delete` 增加 `deleteServer: boolean`，默认 false，仅 true 时签名提交服务端删除 |
| D12 | 昵称/头像的 IPC/中继接口 | 已定（2026-12-07）：服务端统一 account；`GET/PATCH /v1/account`、`PUT/DELETE /v1/account/avatar`、`GET /v1/profile/{address}`、`GET /v1/avatar/{address}`；客户端经 `account_get` / `account_update` / `profile_get`，token 只在 core；昵称与头像明文存储、服务端可读，不做 E2E 与逐次签名 |

## 6. 交付状态

| 产出 | 状态 |
|---|---|
| 本文档（v3 草案） | 已冻结（2026-12-09，S0a + S0b） |
| D11 / D12 | 已定（2026-12-07） | 图案命令删除、统一 account 与头像上服务端；D11 已改 contracts |
| 命令账本 | 47 条（25 + 消息 MVP 18 + 缓存 2 + 举报/删除 2） | 消息面见 2.15，举报/删除见 2.16；其他缺口命令仍为提案 |
| `crates/keel-contracts` 修改 | D11、媒体契约、导入校验与 S0a/S0b 消息 MVP 已落 | S0b 含 WS 帧类型、关闭码与 5 个事件；其余命令未落 |
| `packages/contracts` 修改 | D11、媒体契约、导入校验与 S0a 消息 MVP 已落 | 其余命令未落 |
| PlatformAdapter 权限/设置页 | 已进契约（2026-12-09） | `permissions.ts` + `platform.ts`；不改 core 命令与版本 |
| 媒体契约增量 | 已冻结并已进契约（2026-12-07） | 见 [媒体契约增量](media-v3-draft.md)；4 命令 + 2 事件；core/服务端未实现 |
| G1–G4 协议定稿 | 已定稿（2026-12-07） | 见 2.11；未改 contracts，当时未升版；现为 4 |
| `message_decrypt` 撤回 | 不采用（已定）；由 2026-12-26 v16 `message_reveal` 承载延迟揭示；未改 contracts（当时未升版） |
| `CONTRACT_VERSION` | 已为 16（2026-12-26 v16 延迟解密；S0a + S0b 消息契约冻结） |
| 延迟解密（v16） | 已进契约（2026-12-26）；命令 66→67 新增 `message_reveal`，`Settings`/`SettingsPatch` 替换 `autoDecryptMessages`，`Message.sealed`、`MessageRequest.previewMessageId`/`filtered`；事件 14、错误码 24 不变；内核/双壳桥/共享 UI 已落盘（工作树，阶段 1–3 评审 PASS with notes）；详见 2.17 |
| 命令实现（Rust/TS/壳） | 导入校验已实现（Rust/TS + keel-core/keel-session + Android UI）；消息 MVP 命令已进 Rust/TS 契约、core 未实现；iOS/桌面待接；其余命令仍为提案 |
