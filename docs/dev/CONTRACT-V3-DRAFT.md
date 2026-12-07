# 契约 v3 草案（P0 缺口）

> 状态：**草案 / 待确认**。本文不修改 `crates/keel-contracts` 或 `packages/contracts`，
> 不改变 `CONTRACT_VERSION`（当前为 2），也不表示任何命令已实现。
> 命名、DTO 与错误码均为提案，需架构评审后再双端同步。
> 页面与点击预算见 [../PROTOTYPE.md](../PROTOTYPE.md)，现有缺口盘点见 [../IPC-MATRIX.md](../IPC-MATRIX.md)。

- 命令名：`snake_case`；JSON 字段：`camelCase`；UI 事件：`kebab-case`。
- 所有响应失败时统一返回 `CommandError { code, message?, retryAfterMs? }`。
- 本文命令与 [../IPC-MATRIX.md](../IPC-MATRIX.md) 的建议存在命名差异，以本文（v3 提案）为准；最终命名待确认。

## 1. 现有 22 条命令（v2，已存在，不在本草案修改范围）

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
| 14 | `vault_set_pattern` | `{ password, pattern }` | `void`（待确认） |
| 15 | `vault_verify_pattern` | `{ pattern }` | `void` / `{ ok }`（待确认） |
| 16 | `vault_clear_pattern` | `{ password }` | `void`（待确认） |
| 17 | `vault_export_mnemonic` | `{ password }` | `{ words: string[] }` |
| 18 | `vault_export_wallet_key` | `{ password }` | `{ privateKey }` |
| 19 | `push_status` | `{}` | `PushState` |
| 20 | `push_set_enabled` | `{ enabled }` | `PushState` |
| 21 | `settings_get` | `{}` | `Settings` |
| 22 | `settings_update` | `{ patch }` | `Settings` |

## 2. P0 缺口命令（提案）

> 每条都标注状态；「建议响应」是轮廓，不是最终 DTO。本期基线按 P0 规划下列命令；
> 它们与 [../IPC-MATRIX.md](../IPC-MATRIX.md) 第 5.2 节的产品优先级并不完全一致（矩阵把会员、目录、
> `message_decrypt` 列为 P1，媒体组列为 P2），实际排期以评审确认为准。

### 2.1 账号与首屏

| 命令 | 建议请求 | 建议响应 | 主要错误码 | 状态 / 待确认 |
|---|---|---|---|---|
| `account_summary_get` | `{}` | `{ address, membership, push: PushState, unread, pendingRequests }` | `VAULT_LOCKED`、`NETWORK`、`INTERNAL` | 缺失·待确认。是否与 `vault_status` 合并需架构确认 |

```ts
// 草案
interface AccountSummary {
  address: string;
  membership: { active: boolean; until: number | null };
  push: PushState;
  unread: number;
  pendingRequests: number;
}
```

### 2.2 会话与消息

| 命令 | 建议请求 | 建议响应 | 主要错误码 | 状态 / 待确认 |
|---|---|---|---|---|
| `conversation_list` | `{}` | `{ conversations: ConversationSummary[] }` | `VAULT_LOCKED`、`NETWORK` | 缺失 |
| `message_list` | `{ conversationId, beforeSeq?, limit }` | `{ messages: Message[], hasMore }` | `NOT_FOUND`、`NETWORK` | 缺失 |
| `sync_pull` | `{ cursor, limit? }` | `{ changes, nextCursor, resync: boolean }` | `NETWORK`、`INTERNAL` | 缺失·待确认。cursor 失效时 `resync: true` 触发全量刷新；是否与 `message_list` 合并待定 |
| `message_send` | `{ to, clientId, kind: "text", text }` | `{ id, serverSeq?, status, sentAt? }` | `INVALID_INPUT`、`NETWORK`、新增错误码待确认（被拉黑/限流） | 缺失。首条消息请求走同一命令；重试复用 `clientId` |
| `message_ack` | `{ ids: string[] }` | `{ acked: string[] }` | `INVALID_INPUT`、`NETWORK` | 缺失。本地持久化后再 ack |
| `message_decrypt` | `{ id }` | `{ text }` | `VAULT_LOCKED`、`NOT_FOUND`、`INTERNAL` | 缺失。明文只在内存，不落盘 |

```ts
// 草案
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
| `request_reject` | `{ peer }` | `{ blockedAt }` | `NOT_FOUND`、`NETWORK` | 缺失。拒绝即拉黑；发送方只得到通用失败 |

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
| `report_submit` | `{ target: { messageId } \| { peer }, category, includePlaintext? }` | `{ reportId, receivedAt }` | `INVALID_INPUT`、`NETWORK` | 缺失。分类 `spam`/`harassment`/`csam`/`other`；默认不附明文 |
| `block_set` | `{ address, blocked: boolean }` | `{ blocked, blockedAt?, cooldownUntil? }` | `NOT_FOUND`、`NETWORK` | 缺失。解除拉黑有 24 小时冷却（服务端执行），合并了 add/remove |
| `block_list` | `{}` | `{ blocks: BlockedAddress[] }` | `NETWORK` | 缺失 |

```ts
// 草案
type ReportCategory = "spam" | "harassment" | "csam" | "other";

interface BlockedAddress {
  address: string;
  blockedAt: number;
  cooldownUntil?: number;
}
```

### 2.5 地址目录

| 命令 | 建议请求 | 建议响应 | 主要错误码 | 状态 / 待确认 |
|---|---|---|---|---|
| `address_lookup` | `{ address }` | `{ exists: boolean, suites: number[] }` | `INVALID_INPUT`、`NETWORK` | 缺失。精确匹配，不返回相似地址 |

### 2.6 媒体（会员）

| 命令 | 建议请求 | 建议响应 | 主要错误码 | 状态 / 待确认 |
|---|---|---|---|---|
| `media_upload` | `{ conversationId, clientId, kind, mime, size }` | `{ uploadId, url, expiresAt }` | `MEMBERSHIP_REQUIRED`、`INVALID_INPUT`、`NETWORK` | 缺失·待确认。上传方式（直传/分片）、大小上限待定 |
| `media_download` | `{ messageId }` | `{ path, mime, size }` | `MEMBERSHIP_REQUIRED`、`NOT_FOUND`、`NETWORK` | 缺失·待确认。进度事件还是 channel 待定（现有 4 个 UI 事件不够） |
| `media_ack` | `{ messageId }` | `{}` | `NOT_FOUND`、`NETWORK` | 缺失。下载并持久化后 ack |

`kind` 取值草案：`"image" | "voice" | "video" | "file"`。系统选择器属于平台层，不进 CoreClient。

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
| `account_delete` | `{ password }` | `{ taskId, acceptedAt }` | `AUTH_FAILED`、`VAULT_LOCKED`、`NETWORK` | 缺失。离线不排队；先签名提交，受理后本地擦除 |
| `account_delete_status` | `{ taskId }` | `{ state: "pending" \| "done" \| "failed", step? }` | `NOT_FOUND`、`NETWORK` | 缺失·待确认。异步任务的轮询/推送方式待定 |

### 2.9 新增错误码（提案，全部待确认）

现有 15 个错误码保持不变，v3 只做增量：

| 建议错误码 | 用途 | 备注 |
|---|---|---|
| `RATE_LIMITED` | 发送/请求频率超限 | 携带 `retryAfterMs` |
| `BLOCKED` | 对方已拉黑或关系不允许发送 | 对外只显示通用失败，不暴露是否被拉黑 |
| `CONFLICT` | 同步 cursor 失效、版本冲突 | `sync_pull` 用 `resync` 表达，未必需要独立码 |
| `MEDIA_TOO_LARGE` | 超出大小上限 | 上限值待产品确认 |

客户端必须把未知错误码按 `INTERNAL` 处理并显示通用文案，避免旧客户端因新增码崩溃。

## 3. 4 个 UI 事件映射（沿用 v2 事件，不新增）

| 事件 | payload | 触发后 UI 行为 | 后续命令（v3 提案） |
|---|---|---|---|
| `push-wake` | `{}` | 显示“Checking for messages…”；不展示内容、发件人、类型、条数 | `sync_pull` / `conversation_list` |
| `bio-invalidated` | `{ code: "BIOMETRIC_KEY_INVALIDATED" }` | 强制密码解锁；提示重新登记；不静默降级 | `vault_unlock`、`vault_enable_biometric` |
| `app-locked` | `{ reason }` | 全屏硬锁；清 UI 明文；不泄露原因细节 | `vault_unlock` / `vault_unlock_biometric` |
| `soft-locked` | `{}` | 图案遮罩；清 UI 明文；不 zeroize 内存密钥 | `vault_verify_pattern` |

约束：事件 payload 不含消息内容、发件人、完整地址、token 或密钥；`push-wake` 只作为拉取信号。

## 4. 兼容策略

1. **只增不改**：v3 只新增命令、DTO 与错误码；现有 22 条命令的名称、请求/响应语义与错误码不变。
2. **版本升级**：`CONTRACT_VERSION` 从 2 升到 3 仅在双端实现合并后执行；本草案期间保持 2，避免 `check:contracts` 与 `contract_dump` 失配。
3. **命令目录同步**：新增前需同时更新 Rust `commands.rs`、TS `commands.ts`、`contract_dump`、`check-contracts.mjs` 与 22 → N 的目录断言。
4. **payload 校验**：当前 `check:contracts` 只比对目录清单；v3 落地前建议补 DTO 字段级校验（见 IPC-MATRIX 5.1）。
5. **旧客户端**：核心在 `core_init` 返回 `contractVersion`；版本不匹配时的降级/拒绝策略待架构确认（倾向：核心拒绝未知版本的破坏性调用，只提供 v2 子集）。
6. **回滚**：v3 客户端连 v2 核心时，缺失命令按 `INTERNAL` 处理并隐藏入口；不引入运行时探测式降级。
7. **命名冻结**：本节命令名在评审通过前都可改；冻结后按 snake_case 只增不改。

## 5. 待确认清单

| 编号 | 事项 | 影响 |
|---|---|---|
| D1 | `account_summary_get` 是否必要，或由现有 `vault_status` + `push_status` 组合 | 首屏调用次数 |
| D2 | `sync_pull` 与 `message_list` 的边界 | 离线同步复杂度 |
| D3 | `request_list` 是否并入 `conversation_list` | 首屏调用次数 |
| D4 | 被拉黑/限流的错误码拆分 | 发送失败文案与重试策略 |
| D5 | 媒体上传方式、大小上限、下载进度通道 | DTO 与事件模型 |
| D6 | `membership_manage` 是否属于 `PlatformAdapter` | 分层与双端实现 |
| D7 | `account_delete_status` 的轮询还是推送 | 后台任务与能耗 |
| D8 | 未知 `contractVersion` 的处理策略 | 版本兼容与灰度 |

## 6. 交付状态

| 产出 | 状态 |
|---|---|
| 本文档（v3 草案） | 草案 / 待确认 |
| `crates/keel-contracts` 修改 | 未开始（本轮明确不做） |
| `packages/contracts` 修改 | 未开始（本轮明确不做） |
| `CONTRACT_VERSION` | 保持 2 |
| 命令实现（Rust/TS/壳） | 未实现 |
