# Keel 页面 / 操作 ↔ IPC 命令矩阵

> 状态：**建议 / 待确认**。本文只盘点原型暴露的 IPC 缺口，不修改 contracts，不改变 `CONTRACT_VERSION = 2`。
> 页面与点击预算见 [操作原型](../design/prototype.md)，现有契约见 `crates/keel-contracts` 与 `packages/contracts`，交互基线见 [交互设计](../design/ui.md)。
> 所有“建议请求/响应”都是提案，不是已冻结契约；新增命令必须双端同步并升级契约版本。

## 0. 图例

| 现状 | 含义 |
|---|---|
| 已有 | 22 条现有命令中存在，请求/响应 DTO 明确 |
| 已有·待确认 | 命令存在，但响应类型或 command↔response 映射未在契约中定义（表中以 `*` 标注） |
| 缺失 | 原型需要，但当前命令目录没有 |
| 待确认 | 可能属于平台适配器（`PlatformAdapter`）而非 Rust core IPC，需架构确认 |
| 已提案 | 已在契约增量中给出字段表，待评审冻结 |
| 不采用 | 原缺口提案已撤回或不再需要 |

> 说明：当前 `crates/keel-contracts` 与 `packages/contracts` 只冻结了命令名、部分 DTO 和目录校验，**没有**完整的 command → request/response typed registry。表 1 中带 `*` 的响应是“DTO 存在但映射未冻结”或“建议值”，实现前必须评审。
> 命名权威：新增命令的命名以 [契约 v3 草案](v3-draft.md) 与 [媒体契约增量](media-v3-draft.md) 的 v3 提案为准；本文只负责“页面/操作 → 需要什么命令”的映射，两者冲突时以 v3 提案为准。
> 语言：不设语言选择命令或设置项；shell 启动时读取 OS locale，经 `core_init.locale` 传入，en 回退、zh-Hans 随系统。

## 1. 现有 22 条命令

来源：`packages/contracts/src/commands.ts`。请求/响应类型来自同目录 DTO。

| # | 命令 | 请求 | 响应 | 原型使用 | 备注 |
|---|---|---|---|---|---|
| 1 | `core_init` | `CoreInitRequest { locale, appVersion }` | `CoreInitResponse { contractVersion, vault, push }` | 启动 | 请求/响应均已定义；`locale` 由 shell 读取 OS locale，是语言唯一来源 |
| 2 | `vault_status` | `{}` | `VaultStatus*` | 启动、设置 | 响应 DTO 存在，映射未冻结 |
| 3 | `vault_preview_mnemonic` | `{}` | `MnemonicPreviewResponse { words }` | OB-03 | 只在创建流程调用 |
| 4 | `vault_commit` | `VaultCommitRequest { password, confirm }` | `VaultAddressResponse { address }` | OB-03/04 | 返回地址 |
| 5 | `vault_cancel_preview` | `{}` | `—*`（建议 `void`） | OB-03 返回 | 响应未定义 |
| 6 | `vault_import` | `VaultImportRequest { words, password }` | `VaultAddressResponse` | OB-03b/04 | 返回地址 |
| 7 | `vault_unlock` | `PasswordRequest { password }` | `VaultStatus*` | LK-01 | 错误统一 `AUTH_FAILED` |
| 8 | `vault_unlock_biometric` | `{}` | `VaultStatus*` | LK-01 | 平台弹系统生物识别 |
| 9 | `vault_lock` | `VaultLockRequest { reason }` | `VaultStatus*` | 手动锁定 | reason 进入 `app-locked` |
| 10 | `vault_enable_biometric` | `PasswordRequest` | `VaultStatus*` | ST-04 | 需先验证密码 |
| 11 | `vault_disable_biometric` | `PasswordRequest` | `VaultStatus*` | ST-04 | |
| 12 | `vault_change_password` | `VaultChangePasswordRequest` | `—*`（建议 `void`） | ST-04 | 响应未定义 |
| 13 | `vault_enable_duress` | `VaultEnableDuressRequest` | `—*`（建议 `void`） | ST-04 | 自毁密码不得与正常密码相同 |
| 14 | `vault_set_pattern` | `VaultSetPatternRequest` | `—*`（建议 `void`） | ST-04 | 响应未定义 |
| 15 | `vault_verify_pattern` | `VaultVerifyPatternRequest { pattern }` | `—*`（建议 `void` / `{ ok }`） | LK-02 | **响应类型待确认** |
| 16 | `vault_clear_pattern` | `PasswordRequest` | `—*`（建议 `void`） | ST-04 | 响应未定义 |
| 17 | `vault_export_mnemonic` | `PasswordRequest` | `VaultExportMnemonicResponse` | ST-01 | 导出后清 JS 状态；Security 页不再提供入口 |
| 18 | `vault_export_wallet_key` | `PasswordRequest` | `VaultExportWalletKeyResponse` | ST-01 | 仅主私钥 |
| 19 | `push_status` | `{}` | `PushState` | ST-00 | 响应 DTO 存在 |
| 20 | `push_set_enabled` | `PushSetEnabledRequest { enabled }` | `PushState*` | ST-00 | 响应映射未冻结；权限拒绝返回 `NOTIFICATION_DENIED` |
| 21 | `settings_get` | `{}` | `Settings` | ST-00 | 当前只有 3 个字段 |
| 22 | `settings_update` | `SettingsUpdateRequest { patch }` | `Settings*` | ST-00 | 响应映射未冻结；非法锁档位返回 `INVALID_INPUT` |

## 2. 页面 / 操作 → IPC

> 下表中的“已有”仅表示命令常量存在；带 `*` 的响应映射仍待确认，详见表 1。所有“建议请求/响应”均为提案。

### 2.1 首启

| 页面/操作 | 需要的命令 | 现状 | 建议请求/响应 | 备注 |
|---|---|---|---|---|
| OB-01 接受条款 | 本地状态（可选 `settings_update` 扩展） | 待确认 | `{ patch: { termsVersion, acceptedAt } }` | 条款接受可只存本地；若服务端需记录，另议 |
| OB-03 展示助记词 | `vault_preview_mnemonic` | 已有 | `{}` → `{ words }` | 进入 OB-03 时调用 |
| OB-03b 导入助记词 | `vault_import` | 已有 | `{ words, password }` → `{ address }` | 词在 OB-03b、密码在 OB-04；命令在 OB-04 末尾调用 |
| OB-03 确认助记词 | `vault_commit` | 已有 | `{ password, confirm }` → `{ address }` | 密码在 OB-04 收集，`vault_commit` 在 OB-04 末尾调用 |
| OB-04 设置密码 | `vault_commit` / `vault_import` | 已有 | 同上 | 密码不落日志 |
| OB-05 完成 | `core_init` / `vault_status` | 已有 | 启动时已调用 | 完成后进 CH-00 |
| 生物识别 / 图案（设置内） | `vault_enable_biometric` / `vault_set_pattern` | 已有 | `{ password }` → `VaultStatus`；`{ password, pattern }` → `void` | 首启不再出现；入口在 ST-04 |

### 2.2 Chats 与会话

| 页面/操作 | 需要的命令 | 现状 | 建议请求/响应 | 备注 |
|---|---|---|---|---|
| CH-00 加载会话列表 | `conversations_list` | 缺失 | `{}` → `{ conversations: ConversationSummary[] }` | 需要未读数、最后消息摘要、pending 状态 |
| CH-00 加载请求区 | `requests_list` | 缺失 | `{}` → `{ requests: MessageRequest[] }` | 或由 `conversations_list` 一并返回；需确认 |
| CH-00 空态 | 无 | — | — | 只显示“New chat”主操作 |
| CH-00 错误/重试 | `conversations_list` | 缺失 | 同上；错误返回 `CommandError` | `NETWORK` 可重试，`INTERNAL` 显示编号 |
| CH-00 离线 | 无 | — | — | 读缓存；不伪装发送成功 |
| CH-01 接受请求 | `requests_accept` | 缺失 | `{ peer }` → `{ conversation }` | 服务端双向写关系；见 TECH 2.4.4 |
| CH-01 拒绝请求 | `requests_reject` | 缺失 | `{ peer }` → `{ blockedAt }` | 拒绝即默认拉黑；发送方只看到通用失败 |
| CH-01 举报请求 | `report_submit` | 缺失 | 见 3.4 | 与消息举报共用命令，target 为 `peer` |
| CH-02 打开会话 | `conversation_get` + `messages_list` | 缺失 | `{ address }` → `ConversationDetail`；`{ address, before?, limit }` → `{ messages }` | 也可只保留 `messages_list`，由列表项带摘要 |
| CH-02 发送文字 | `message_send` | 缺失 | `{ to, clientId, kind: "text", text }` → `{ id, serverSeq?, status }` | 首条请求也走同一命令，由服务端判定 |
| CH-02 收到消息 | `messages_list` / `push-wake` | 缺失 | 见事件映射 | 不把内容放进推送 |
| CH-02 确认持久化 | `messages_ack` | 缺失 | `{ ids }` → `{ acked }` | 收到并写入本地后再 ack |
| CH-02 自动解密关闭（已取消） | 无 | 不采用 | — | 始终自动解密，不再有关闭态；`message_decrypt` 不再需要（待评审） |
| CH-02 重试未送达 | `message_retry` | 缺失 | `{ id }` → `{ status }` | 复用同一消息 id |
| CH-02 标记已读 | `conversation_mark_read` | 缺失 | `{ address }` → `{ unread: 0 }` | ack 是送达删除，不等同已读 |
| CH-02 附件入口（会员） | `media_pick` + `media_upload` | 待确认 / 已提案 | 见 3.5 | 系统选择器可能属于平台层；上传契约见 [媒体契约增量](media-v3-draft.md) |
| CH-03 地址校验 | `directory_lookup` | 缺失 | `{ address }` → `{ exists, suites }` | 精确匹配；不返回相似地址 |
| CH-03 发起会话 | `message_send` | 缺失 | 同上 | 首条只允许 text |
| CH-04 提交举报 | `report_submit` | 缺失 | 见 3.4 | 选择分类即提交 |
| CH-05 消息菜单 | 本地 | — | — | Reply/Copy 本地完成；消息始终自动解密，无需 `message_decrypt` |
| CH-06 拉黑 | `block_add` | 缺失 | `{ address }` → `{ blockedAt }` | 会话隐藏、停止推送 |
| CH-07 举报回执 | `report_submit` 响应 | 缺失 | `{ reportId, receivedAt }` | 不承诺处理结果 |
| CH-08 会话菜单：举报会话 | `report_submit` | 缺失 | `{ target: { peer }, category }` → `{ reportId }` | 与 CH-04 共用命令 |
| CH-08 会话菜单：拉黑 | `block_add` | 缺失 | `{ address }` → `{ blockedAt }` | 先进入 CH-06 确认 |
| CH-08 会话菜单：复制地址 | 本地 | — | — | 不走 IPC |
| CH-08 会话菜单：消失消息 | `settings_update`（扩展） | 待确认 | `{ patch: { expiry? } }` | 本地清理；服务端 7 天 TTL |

### 2.3 设置

| 页面/操作 | 需要的命令 | 现状 | 建议请求/响应 | 备注 |
|---|---|---|---|---|
| ST-00 读取设置 | `settings_get` | 已有 | `{}` → `Settings` | 需扩展通知预览、声音等字段（待确认）；无语言字段 |
| ST-00 修改设置 | `settings_update` | 已有 | `{ patch }` → `Settings` | 当前仅 3 个字段 |
| ST-00 推送状态 | `push_status` | 已有 | `{}` → `PushState` | |
| ST-00 会员状态 | `membership_get` | 缺失 | `{}` → `MembershipState` | 见 3.6 |
| ST-01 导出助记词 | `vault_export_mnemonic` | 已有 | `{ password }` → `{ words }` | 导出前再次验证密码 |
| ST-01 导出主私钥 | `vault_export_wallet_key` | 已有 | `{ password }` → `{ privateKey }` | 不导出通信私钥 |
| ST-01 删除账号入口 | `account_delete` | 缺失 | 见 3.7 | 入口本身不需要 IPC |
| ST-02 提交删除 | `account_delete` | 缺失 | `{ password }` → `{ taskId, acceptedAt }` | 离线不提交；签名提交并返回 task id 后立即本地擦除 |
| ST-03 删除进度 | `account_delete_status` | 缺失 | `{ taskId }` → `{ state, step? }` | 服务端异步任务；本地擦除完成后即可回 OB-01 |
| ST-04 改密码 | `vault_change_password` | 已有 | `{ oldPassword, newPassword }` → `void` | 新密码不得等于自毁密码 |
| ST-04 开启自毁 | `vault_enable_duress` | 已有 | `{ password, duressPassword }` → `void` | |
| ST-04 生物识别开关 | `vault_enable_biometric` / `vault_disable_biometric` | 已有 | `{ password }` → `VaultStatus` | |
| ST-04 图案设置/清除 | `vault_set_pattern` / `vault_clear_pattern` | 已有 | 见 DTO | |
| ST-04 黑名单入口 | `blocks_list` | 缺失 | `{}` → `{ blocks }` | |
| ST-05 解除拉黑 | `block_remove` | 缺失 | `{ address }` → `{ unblockedAt, cooldownUntil }` | 24 小时冷却 |
| ST-06 恢复购买 | `membership_restore` | 缺失 | `{}` → `MembershipState` | iOS StoreKit；错误需可区分 |
| ST-06 管理订阅 | `membership_manage` | 待确认 | `{}` → `{ opened: boolean }` | 可能属于平台适配器，不是 core IPC |
| ST-07 帮助与举报 | 无（系统邮件/浏览器） | — | — | 邮箱/URL 待运营配置 |
| ST-08 关于 | `core_init` 已带版本 | 已有 | — | 产品边界文案本地内置 |
| ST-09 演示模式 | 无（仅演示包） | — | — | 不进生产 IPC；原型本地状态 |

### 2.4 锁与推送

| 页面/操作 | 需要的命令 | 现状 | 建议请求/响应 | 备注 |
|---|---|---|---|---|
| LK-01 密码解锁 | `vault_unlock` | 已有 | `{ password }` → `VaultStatus` | 错误统一文案 |
| LK-01 生物识别解锁 | `vault_unlock_biometric` | 已有 | `{}` → `VaultStatus` | 失败回退密码 |
| LK-01 锁状态 | `vault_status` | 已有 | `{}` → `VaultStatus` | |
| LK-02 图案解锁 | `vault_verify_pattern` | 已有·待确认 | `{ pattern }` → `void`/`{ ok }` | 响应类型待定 |
| 手动锁定 | `vault_lock` | 已有 | `{ reason: "manual" }` → `VaultStatus` | 触发 `app-locked` |
| 推送开关 | `push_set_enabled` | 已有 | `{ enabled }` → `PushState` | |

## 3. 建议新增命令（原型暴露的缺口）

> 命名与 DTO 只是建议；新增前需架构评审、双端同步、升级 `CONTRACT_VERSION`，并补 `check:contracts` 的 payload 校验。

### 3.1 会话与消息

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `conversations_list` | `{}` | `{ conversations: ConversationSummary[] }` | 缺失 | 含未读、最后消息摘要、`pending`/`blocked` 状态 |
| `conversation_get` | `{ address }` | `ConversationDetail` | 待确认 | 若列表已带详情可省略 |
| `conversation_mark_read` | `{ address }` | `{ unread: 0 }` | 缺失 | 与 `messages_ack` 区分 |
| `messages_list` | `{ address, before?, limit }` | `{ messages: Message[], hasMore }` | 缺失 | 按 `server_seq` 排序 |
| `message_send` | `{ to, clientId, kind: "text", text }` | `{ id, serverSeq?, status }` | 缺失 | 首条请求同命令；重试复用 `id` |
| `message_retry` | `{ id }` | `{ status }` | 缺失 | 不自动重发 |
| `messages_ack` | `{ ids }` | `{ acked }` | 缺失 | 持久化后 ack |
| `message_decrypt` | `{ id }` | `{ text }` | 不采用 | 仅服务于原“关闭态”；始终自动解密后不再需要，从契约移除（待评审） |

建议 DTO 字段：

```ts
type ConversationSummary = {
  address: string;
  unread: number;
  lastMessageAt: number;
  lastPreview: string | null; // 仅本地解密后的摘要；不落盘
  relation: "none" | "requested" | "accepted" | "rejected" | "blocked";
  lastMessageStatus?: "sending" | "delivered" | "expired" | "failed";
};

type MessageStatus = "sending" | "sent" | "delivered" | "expired" | "failed";
```

### 3.2 消息请求

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `requests_list` | `{}` | `{ requests: MessageRequest[] }` | 缺失 | 含过滤命中标记 |
| `requests_accept` | `{ peer }` | `{ conversation: ConversationSummary }` | 缺失 | 服务端双向写关系 |
| `requests_reject` | `{ peer }` | `{ blockedAt }` | 缺失 | 拒绝即拉黑 |

### 3.3 拉黑

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `blocks_list` | `{}` | `{ blocks: BlockedAddress[] }` | 缺失 | 黑名单页 |
| `block_add` | `{ address }` | `{ blockedAt }` | 缺失 | 会话菜单 |
| `block_remove` | `{ address }` | `{ unblockedAt, cooldownUntil }` | 缺失 | 24 小时冷却由服务端执行 |

### 3.4 举报

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `report_submit` | `{ target: { messageId } \| { peer }, category, includePlaintext? }` | `{ reportId, receivedAt }` | 缺失 | 分类 `spam`/`harassment`/`csam`/`other`；默认不附明文 |
| `report_status` | `{ reportId }` | `{ state: "received" \| "handled" }` | 待确认 | UI 只展示受理回执，是否查询待产品确认 |

### 3.5 媒体

> 字段表、进度事件、错误码、幂等/重试与开放问题见 [媒体契约增量](media-v3-draft.md)。本节只保留页面映射与状态；原 `media_send` 提案由 `media_upload` 取代。

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `media_pick` | `{ kind: "image" \| "voice" \| "video" \| "file" }` | `{ handle }` | 待确认 | 系统选择器属于平台层，可能不进 CoreClient |
| `media_upload` | 见增量 1.2 | 见增量 1.2 | 已提案·待评审 | 取代原 `media_send`；非会员返回 `MEMBERSHIP_REQUIRED` |
| `media_download` | 见增量 1.3 | 见增量 1.3 | 已提案·待评审 | 进度事件与取消见增量第 3 节 |
| `media_ack` | 见增量 1.4 | 见增量 1.4 | 已提案·待评审 | 幂等；下载并持久化后 ack，服务端立即删除 |

### 3.6 会员

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `membership_get` | `{}` | `{ active, until, tier, source }` | 缺失 | 服务端 entitlement 为准 |
| `membership_restore` | `{}` | 同上，或 `{ restored: false }` | 缺失 | iOS StoreKit；需区分“无可恢复项/网络错误” |
| `membership_purchase` | `{ productId }` | `{ state: "purchasing" \| "active" \| "failed" }` | 待确认 | StoreKit / Google Play Billing；平台层，非 core IPC |
| `membership_manage` | `{}` | `{ opened: boolean }` | 待确认 | 打开系统订阅页/网页，可能属于 PlatformAdapter |

### 3.7 账号

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `account_delete` | `{ password }` | `{ taskId, acceptedAt }` | 缺失 | 验证密码 → 签名提交 → 返回 task id；离线不提交 |
| `account_delete_status` | `{ taskId }` | `{ state: "pending" \| "done" \| "failed"; step?: string }` | 缺失 | 本地擦除在受理后执行 |

### 3.8 目录与设置扩展

| 建议 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `directory_lookup` | `{ address }` | `{ exists: boolean; suites: number[] }` | 缺失 | 精确匹配；不返回相似地址 |
| `settings_update` 扩展 | `{ patch: { displayName?, notificationPreview?, sound?, appearance? } }` | `Settings` | 待确认 | 扩展现有命令，不新增命令；不含语言；`displayName` 仅本地显示 |
| 条款接受 | 本地存储或 `settings_update` 扩展 | — | 待确认 | 版本化；是否上报服务端待法务/产品确认 |

### 3.9 个人资料（昵称 / 头像）

| 建议 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `profile_get` | `{}` | `{ displayName, avatar? }` | 待确认 | 原型按本地资料处理；是否走服务端目录待协议评审 |
| `profile_update` | `{ displayName?, avatar? }` | `{ displayName, avatar? }` | 待确认 | 可与 `settings_update` 合并，避免命令膨胀 |
| `avatar_pick` | `{ source: "library" \| "camera" }` | `{ handle }` | 待确认 | 系统选择器/相机，可能属于 `PlatformAdapter` |
| `avatar_upload` | `{ handle, mime, size }` | `{ avatarId, url? }` | 待确认 | 若资料走 E2E 资料消息则不上传；格式/大小/存储待定 |
| `profile_report` | 复用 `report_submit`（target 为 peer） | `{ reportId }` | 待确认 | 昵称/头像为 UGC，可举报、可拉黑；冒充处置随 10.2/10.3 |

> 资料分发未定：端到端资料消息与服务端目录二选一，界面不得写“已同步给联系人”。

### 3.10 系统设置页（平台能力，非 core 命令）

| 建议能力 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `open_app_settings`（`PlatformAdapter.openAppSettings`） | `{ target?: "app" \| "notifications" }` | `{ opened: boolean }` | 待确认 | 只拉起本应用的系统设置页；不新增 core 命令、不改 `CONTRACT_VERSION`；`opened` 只表示页面已拉起，不代表权限已变更 |

建议 API（提案）：

```ts
type AppSettingsTarget = "app" | "notifications";

interface PlatformAdapter {
  /** 打开本应用的系统设置页。只表示页面已拉起，不表示权限已变更。 */
  openAppSettings(target?: AppSettingsTarget): Promise<boolean>;
}
```

平台语义：

- iOS：只能打开本应用设置页（`UIApplication.openSettingsURLString`）；不承诺直达通知/麦克风子页，`"notifications"` 可落到应用设置页；不能程序化开关权限。
- Android：`"app"` 打开应用详情页（`ACTION_APPLICATION_DETAILS_SETTINGS` + `package:com.keel.app`）；`"notifications"` 打开本应用通知设置（`ACTION_APP_NOTIFICATION_SETTINGS` + `EXTRA_APP_PACKAGE`）；minSdk 26 满足要求；不能程序化开关权限。
- macOS / Windows：打开系统设置对应面板（通知 / 隐私）；具体 URL scheme 与可达子页由各端实现确认；不能程序化开关权限。
- 网络访问没有运行时权限，不提供“网络权限设置”入口；该能力只用于通知、麦克风、相机等有运行时权限的能力。

返回前台后重查：

- 已有承载：`PlatformAdapter.subscribeAppState`（`AppState = "active" | "background"`）与 `getAppState()`；从系统设置返回并进入 `active` 时，UI 重查权限，不把 `opened: true` 当作已授权。
- 通知权限：已有 `getNotificationPermission(): Promise<NotificationPermission>`；必要时再调 `push_status`。
- 麦克风 / 相机权限：`PlatformAdapter` 当前没有读取接口，**待定**；原型与设计只写“重查”，不预定义 API。
- 不新增“从设置返回”专用事件：`AppState` 的 `active` 已能承载；若某平台无法区分前后台切换，按待确认处理。

## 4. 4 个现有 UI 事件 → 页面状态

> 媒体增量新增 2 个进度事件（`media-upload-progress`、`media-download-progress`），见 [媒体契约增量](media-v3-draft.md) 第 3 节；下表只列 v2 的 4 个事件。

| 事件 | payload | 页面 | UI 行为 | 后续 IPC |
|---|---|---|---|---|
| `push-wake` | `{}` | CH-00 / CH-02 | 显示“Checking for messages…”；不展示内容、发件人、类型、条数 | `conversations_list` / `messages_list`；完成后清除提示 |
| `bio-invalidated` | `{ code: "BIOMETRIC_KEY_INVALIDATED" }` | LK-01 / ST-04 | 强制密码解锁；提示“生物识别已失效，请重新登记”；不静默降级 | `vault_unlock`（密码）；`vault_enable_biometric` 重新登记 |
| `app-locked` | `{ reason: "manual"\|"timeout"\|"background"\|"screenLock" }` | LK-01 | 全屏硬锁；清 UI 明文；显示通用原因，不泄露内容 | `vault_unlock` / `vault_unlock_biometric` |
| `soft-locked` | `{}` | LK-02 | 图案遮罩；清 UI 明文；不 zeroize 内存密钥 | `vault_verify_pattern` |

事件约束：

- 事件 payload 不得包含消息内容、发件人、完整地址、token、密钥。
- `push-wake` 不能直接携带新消息；必须由 UI 主动拉取。
- `app-locked` / `soft-locked` 是锁状态的唯一事件来源；UI 不自行合成。
- `bio-invalidated` 不是锁事件；是否同时触发硬锁由 `VaultStatus` 与产品策略决定（待确认）。

## 5. 契约影响与建议顺序

### 5.1 影响

- 本文不修改 `crates/keel-contracts` 或 `packages/contracts`；`CONTRACT_VERSION` 保持 2。
- 新增命令需要：Rust DTO + 命令常量、TS DTO + 常量、`contract_dump`、`check-contracts.mjs`、22 → N 的目录校验。
- 当前 `check:contracts` 只比较目录清单，不校验 DTO 字段与命令映射；新增命令前应先补 payload 校验（见提交前复审 M2）。
- 平台能力（媒体选择器、StoreKit 管理页、系统通知权限、打开本应用设置页）不应塞进 `CoreClient`；优先走 `PlatformAdapter`。

### 5.2 建议优先级

| 优先级 | 命令组 | 理由 |
|---|---|---|
| P0 | `conversations_list`、`messages_list`、`message_send`、`messages_ack` | 没有这些就没有可用的聊天闭环 |
| P0 | `requests_list/accept/reject`、`report_submit`、`block_add/remove/list` | 审核与防骚扰闭环 |
| P0 | `account_delete`、`account_delete_status` | App Store 5.1.1(v) |
| P1 | `membership_get/restore`、`membership_purchase` | 会员与审核付费墙 |
| P1 | `profile_get/update`、`avatar_pick/upload` | 设置资料页与头像 |
| P1 | `PlatformAdapter.openAppSettings` | 通知/麦克风权限被拒后的恢复路径 |
| P1 | `directory_lookup`、`message_retry` | 添加联系人与离线体验；`message_decrypt` 不再需要 |
| P2 | 媒体组（契约已提案）、`conversation_mark_read` | 阶段一后续；字段表见 [媒体契约增量](media-v3-draft.md) |
| 待架构确认 | `membership_manage`、`media_pick` | 可能属于平台层 |

## 6. 待确认

| 编号 | 事项 | 影响 |
|---|---|---|
| I1 | `requests_list` 是否并入 `conversations_list` | 决定首屏一次调用还是两次 |
| I2 | `conversation_get` 是否必要 | 列表已带摘要时可省略 |
| I3 | `vault_verify_pattern` 的响应类型 | `void` 还是 `{ ok }`；错误码如何区分退避 |
| I4 | 删除账号是否允许离线排队 | 影响命令是否需要本地队列 |
| I5 | `membership_manage` / `media_pick` 是否进 CoreClient | 架构分层 |
| I6 | 媒体下载进度用事件还是 channel | 已提案两个进度事件（见 [媒体契约增量](media-v3-draft.md) 第 3 节）；取消信令待评审 |
| I7 | 通知预览/声音是否扩展 `settings_update` | 避免命令膨胀；语言不在此列，走 `core_init.locale` |
| I8 | 举报状态是否可查询 | 影响 `report_status` |
| I9 | `message_send` 是否统一承载文字与媒体 | 影响 DTO 复杂度 |
| I10 | ack 与已读是否合并 | 影响未读数与隐私 |
| I11 | 昵称是否同步给联系人 | 当前按本地显示处理；同步会引入 profile 交换与隐私问题 |
| I12 | 昵称/头像的分发方式与头像格式/大小 | E2E 资料消息 vs 服务端目录；影响 profile/avatar 命令与存储 |
| I13 | `openAppSettings` 是否只做 `PlatformAdapter` 能力，还是需要 core 包装命令 | 分层与双端实现；当前提案不进 `CoreClient` |
| I14 | 媒体契约增量的开放问题 | 剩余取消模型、元数据可见性、ack 错误码粒度；语音格式（M4A/AAC）与 10 MB 明文口径已确认；见 [媒体契约增量](media-v3-draft.md) 第 8 节 |

## 7. 交付状态

| 产出 | 状态 | 说明 |
|---|---|---|
| 本文档（IPC 矩阵） | 建议 / 待确认 | 未改 contracts |
| 现有 22 条命令盘点 | 已完成（文档） | 以当前 TS 契约为准 |
| 缺失命令建议 | 待确认 | 命名与 DTO 均为提案 |
| 系统设置页提案 | 待确认 | 只改文档；未改 contracts；`CONTRACT_VERSION` 保持 2 |
| `message_decrypt` 撤回 | 不采用（待评审） | 始终自动解密后不再需要；未改 contracts，`CONTRACT_VERSION` 保持 2 |
| 媒体契约增量 | 已提案（待评审） | 见 [媒体契约增量](media-v3-draft.md)；未改 contracts，`CONTRACT_VERSION` 保持 2 |
| 事件映射 | 建议 | v2 的 4 个事件不变；媒体增量另提案 2 个进度事件（见 [媒体契约增量](media-v3-draft.md) 第 3 节） |
| contracts 修改 | 未开始 | 本轮明确不做 |
