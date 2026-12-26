# Keel 页面 / 操作 ↔ IPC 命令矩阵

> [!NOTE]
> **历史快照 / 已部分 superseded（2026-12-26）**：**延迟解密 v16 口径**以 [延迟解密设计定稿](../design/delayed-decrypt-review-20261225.md) 与 [延迟解密高保真](../design/delayed-decrypt-hifi-20261225.html) 为准——`CONTRACT_VERSION` 15→16；新增单条 `message_reveal`（命令 66→67）；`Settings`/`SettingsPatch` 以 `autoDecryptMessages: boolean` 替换旧 `autoDecrypt`（缺省 `true`、本机保存；旧 JSON key 忽略不迁移；`SettingsPatch` 显式 `null`/类型错解析拒绝 `INVALID_INPUT`）；设置读失败态 `settings_get` 返回 `INTERNAL`、内核内部有效 `autoDecryptMessages=false`；`Message.sealed?: true` 在关闭/失败时省略 `text`/`attachments`/caption/预览；`MessageRequest.previewMessageId?: string` 与 `filtered: boolean`（内核本地计算、非服务端字段）；`conversation_summary`/`list` 关闭/失败省略 `lastPreview`；`message_reveal` 对 accepted 双向可揭示、requested 仅当前 latest inbound preview 文本行且 `messageId==previewMessageId` 可揭示，媒体/更早/出站/非 preview/blocked/rejected 一律 `NOT_FOUND`；垃圾过滤单源表（`gift card`/`casino`/`crypto giveaway`/`礼品卡`/`刷单`/`博彩` + `bit.ly`，大小写不敏感、keywords 子串、domains hostname 精确/子域、空不命中；TS/Rust 共享 25 条向量由 `check-contracts` 校验，内核计算 `filtered`）；事件仍 14、错误码仍 24；条款版本开发阶段暂维持 `TERMS_VERSION=1`（2026-12-26 回退；举报简化文案/生效日期 2026-12-25 已更新，发布前再统一升 2 并要求重新接受）。举报简化 v15 口径以 [account-report-v1-draft.md](account-report-v1-draft.md) 与 [举报简化 UX/实现计划](../design/report-simplification-hifi-20261225.md) 为准——`CONTRACT_VERSION` 14→15；`report_submit` 请求收敛为 `{ peer, category }`，删除 `ReportTarget`/`includePlaintext`、消息级举报、证据/明文/envelope 与回退逻辑；同批条款版本开发阶段暂维持 `TERMS_VERSION=1`（举报简化条款/隐私文案与生效日期 2026-12-25 已更新，发布前再统一升版到 2 并要求重新接受）；命令仍 66、事件 14、错误码 24 不变。拉黑/解除 v13 口径以 [messaging-v1-draft.md](messaging-v1-draft.md) 与 [拉黑/解除设计](../tech/block-unblock-redesign-20261224.md) 为准——`CONTRACT_VERSION` 12→13、新增 `blocked`/`BLOCKED`（错误码 23→24）、命令仍 67（`block_list` 请求可选 `{localOnly?: boolean}`，本地/联网响应均含保护项）、事件仍 14、WS 关闭码 10/WS error 6 不变；删除 `cooldownUntil`/24h 冷却；`block_add`/`block_remove` 无冷却，`request_reject` 先 accepted 后 active 幂等，`/v1/relations` 移除 active block 过滤且 `toRelation` 优先级 `accepted > requestedIn > requestedOut > rejected`，block/unblock 不向被拉黑方推事件，pending 清理写中性 `undelivered` 仅按实际插入行推送；`message_send` 保留早期 dedup 并仅同 recipient 命中返回前补 block 检查。账号删除口径以 [account-report-v1-draft.md](account-report-v1-draft.md)（2026-12-21 v10 增量 + 2026-12-23 v12 增量）为准——`account_delete` 响应新增 `nonce`、受理≠完成、`done` 后才擦本地、两阶段进度、状态查询 `account_delete_status`（`POST /v1/account/delete/status`）、离线仅在显式 `deleteServer=false` 时只清本地（`deleteServer=true` 离线/网络门关闭返回 `NETWORK`，不擦本地、不静默降级）、pending/running 期间拦截、删除恢复锁定态专用 `account_delete_unlock`（只认正常密码槽位，duress/错密码 `AUTH_FAILED` 不擦除）等；删除时保留最小 `reports` 与 `address_enforcement`。推送点击直达口径以 [push-v1-draft.md](push-v1-draft.md)（2026-12-23 v11 方案 A）为准——新增只读 `message_peer_get`、`push-wake` payload 可选 `{ messageId?: string }`、payload 可选 `mid`。当前契约基线为 **`CONTRACT_VERSION = 16` / 67 条命令 / 24 个错误码 / 事件 14**（较下文 2026-12-16 快照的 7 / 60 增加 `account_delete_status`、`message_peer_get` 与 `account_delete_unlock`，并删除 `vault_export_wallet_key`；旧表「61 条」为未同步快照，实际 v10 为 65、v11 为 66、v12 为 67、v13 仍 67、v14 删 1 条后为 66、v15 仍 66、v16 新增 `message_reveal` 后为 67；错误码 v13 起为 24、v14/v15/v16 仍 24；`TERMS_VERSION=1`（2026-12-26 开发阶段暂维持 1，举报简化文案/生效日期 2026-12-25 已更新，发布前再统一升 2 并要求重新接受））；下文历史版本/命令数表述保留作当时记录。
>
> 状态：**已冻结切片（媒体 v3、消息 MVP S0a + S0b、P0 网络门、举报与账号删除、v13 拉黑/解除、v14 删除导出钱包私钥、v15 举报简化、v16 延迟解密（开发阶段暂维持条款 v1））+ 其余为提案**（媒体 v3 已于 2026-12-07 冻结并已进契约；D11 图案命令删除已实现；S0a + S0b 消息 MVP 契约于 2026-12-09 冻结，事件 11 个，2026-12-12 增补 `connection-error` 后 12 个；同日增补缓存 2 条与举报/账号删除 2 条、2026-12-14 资料 4 条命令、2026-12-15 会员 3 条命令、2026-12-16 安全预览 2 条与地址校验 1 条命令后共 60 条；同日自动锁定字段改 `autoLockMinutes`，契约升 6，地址校验升 7；**2026-12-21 增补 `account_delete_status` 后实际共 65 条（旧表 61 为未同步快照），契约升 10；2026-12-23 v11 增补只读 `message_peer_get` 后共 66 条；v12 增补 `account_delete_unlock` 后共 67 条；2026-12-24 v13 拉黑/解除设计 v4 不增命令，新增 `blocked`/`BLOCKED`（错误码 24）、`block_list` 可选 `{localOnly?}`，命令仍 67、事件仍 14；2026-12-25 v14 彻底删除 `vault_export_wallet_key` 与 `VaultExportWalletKeyResponse`（命令 67→66），导出恢复短语入口移入 Account 页 DANGER ZONE，事件仍 14、错误码仍 24；2026-12-25 v15 举报简化 `report_submit` 请求收敛为 `{ peer, category }`，命令仍 66、事件 14、错误码 24；2026-12-26 v16 延迟解密新增 `message_reveal`（命令 66→67）并替换设置字段 `autoDecrypt`→`autoDecryptMessages`，设置/列表关闭信封与垃圾过滤单源见 §1.6，事件仍 14、错误码仍 24；条款版本开发阶段暂维持 `TERMS_VERSION=1`（文案/生效日期 2026-12-25 已更新，发布前再统一升 2 并要求重新接受）**）。本文除已冻结契约切片外只盘点原型暴露的 IPC 缺口，不修改 contracts；历史行 `CONTRACT_VERSION = 7` 为当时快照，当前基线 v16/67。
> 页面与点击预算见 [操作原型](../design/prototype.md)，现有契约见 `crates/keel-contracts` 与 `packages/contracts`，交互基线见 [交互设计](../design/ui.md)。
> 除媒体 v3 已冻结的 4 条命令、S0a 已冻结的 17 条消息命令与 1 条网络门、以及已定的 D11/D12 外，所有“建议请求/响应”都是提案，不是已冻结契约；新增命令必须双端同步并升级契约版本。D11：v3 删除三条图案命令；D12（2026-12-14 修订）：昵称随消息加密内层携带、头像仅限预置池、备注仅存本机，资料命令为 `profile_get` / `profile_set` / `peer_profile_get` / `contact_note_set`。

## 0. 图例

| 现状 | 含义 |
|---|---|
| 已有 | v2 的 22 条现有命令中存在（v3/v4 删除 3 条图案、新增 4 条媒体、1 条导入校验、1 条关闭自毁、1 条网络门与 17 条消息命令、2 条缓存命令、2 条举报/删除命令、4 条资料命令、3 条会员命令、2 条安全预览命令、1 条地址校验命令后为 60 条；2026-12-21 增补 `account_delete_status` 后实际为 65 条（旧表 61 为未同步快照）；2026-12-23 v11 增补 `message_peer_get` 后为 66 条；v12 增补 `account_delete_unlock` 后为 67 条；v14 删除 `vault_export_wallet_key` 后为 66 条；v15 仍 66 条；2026-12-26 v16 新增 `message_reveal` 后为 67 条），请求/响应 DTO 明确 |
| 已有·待确认 | 命令存在，但响应类型或 command↔response 映射未在契约中定义（表中以 `*` 标注） |
| 缺失 | 原型需要，但当前命令目录没有 |
| 待确认 | 可能属于平台适配器（`PlatformAdapter`）而非 Rust core IPC，需架构确认 |
| 已提案 | 已在契约增量中给出字段表，待评审冻结 |
| 已冻结 | 已在契约增量中定稿并已进契约（媒体 v3，2026-12-07；消息 MVP S0a，2026-12-09）；客户端 core 未实现 |
| 不采用 | 原缺口提案已撤回或不再需要 |

> 说明：当前 `crates/keel-contracts` 与 `packages/contracts` 只冻结了命令名、部分 DTO 和目录校验，**没有**完整的 command → request/response typed registry。表 1 中带 `*` 的响应是“DTO 存在但映射未冻结”或“建议值”，实现前必须评审。
> 命名权威：新增命令的命名以 [契约 v3 草案](v3-draft.md) 与 [媒体契约增量](media-v3-draft.md) 中已冻结的部分为准；本文只负责“页面/操作 → 需要什么命令”的映射，两者冲突时以 v3 草案为准（2026-12-14 已同批对齐 59 条，2026-12-16 地址校验后为 60 条；2026-12-21 状态查询后实际为 65 条（旧表 61 为未同步快照），契约 v10；2026-12-23 方案 A 后为 66 条，契约 v11；v12 增补 `account_delete_unlock` 后为 67 条，契约 v12；v13 不增命令，命令仍 67、错误码 24、契约 v13；v14 删除 `vault_export_wallet_key` 后为 66 条，契约 v14、错误码 24、事件 14；v15 举报简化仍 66 条，契约 v15、错误码 24、事件 14；2026-12-26 v16 延迟解密新增 `message_reveal` 后为 67 条，契约 v16、错误码 24、事件 14）。
> 语言：不设语言选择命令或设置项；shell 启动时读取 OS locale，经 `core_init.locale` 传入，en 回退、zh-Hans 随系统。

## 1. v2 的 22 条命令（v3/v4 删除 #14–16、新增 4 条媒体、1 条导入校验、1 条关闭自毁、1 条网络门、17 条消息命令、2 条缓存、2 条举报/删除、4 条资料、3 条会员、2 条安全预览与 1 条地址校验命令后为 60 条；2026-12-21 增补 `account_delete_status` 后实际为 65 条（旧表 61 为未同步快照）；2026-12-23 v11 增补 `message_peer_get` 后为 66 条；2026-12-23 v12 增补 `account_delete_unlock` 后为 67 条；2026-12-25 v14 删除 `vault_export_wallet_key` 后为 66 条；2026-12-26 v16 新增 `message_reveal` 后为 67 条）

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
| 8 | `vault_unlock_biometric` | `{}` | `VaultStatus*` | LK-01 | 平台弹系统生物识别；内核已实现；双端已接线，Android 已真机验收、iOS 待验收 |
| 9 | `vault_lock` | `VaultLockRequest { reason }` | `VaultStatus*` | 手动锁定 | reason 进入 `app-locked` |
| 10 | `vault_enable_biometric` | `PasswordRequest` | `VaultStatus*` | ST-04 | 需先验证密码；B1 两段式已实现；双端已接线，Android 已真机验收、iOS 待验收 |
| 11 | `vault_disable_biometric` | `PasswordRequest` | `VaultStatus*` | ST-04 | B1 delete-first + 自愈已实现；双端已接线，Android 已真机验收、iOS 待验收 |
| 12 | `vault_change_password` | `VaultChangePasswordRequest` | `—*`（建议 `void`） | ST-04 | 响应未定义 |
| 13 | `vault_enable_duress` | `VaultEnableDuressRequest` | `—*`（建议 `void`） | ST-04 | 自毁密码不得与正常密码相同 |
| 14 | `vault_set_pattern` | `VaultSetPatternRequest` | `—*`（建议 `void`） | ST-04 | 响应未定义；**v3 删除（D11）** |
| 15 | `vault_verify_pattern` | `VaultVerifyPatternRequest { pattern }` | `—*`（建议 `void` / `{ ok }`） | LK-02 | **响应类型待确认**；**v3 删除（D11）** |
| 16 | `vault_clear_pattern` | `PasswordRequest` | `—*`（建议 `void`） | ST-04 | 响应未定义；**v3 删除（D11）** |
| 17 | `vault_export_mnemonic` | `PasswordRequest` | `VaultExportMnemonicResponse` | ST-01 | 导出恢复短语（助记词）后清 JS 状态；入口在 Account 页 DANGER ZONE（2026-12-25 口径） |
| 18 | `push_status` | `{}` | `PushState` | ST-00 | 响应 DTO 存在 |
| 19 | `push_set_enabled` | `PushSetEnabledRequest { enabled }` | `PushState*` | ST-00 | 响应映射未冻结；权限拒绝返回 `NOTIFICATION_DENIED` |
| 20 | `settings_get` | `{}` | `Settings` | ST-00 | 含 `autoDecryptMessages`/`autoLockMinutes`/`messageExpirySecs`/`cacheCleanupInterval`；`autoDecryptMessages` 缺省 `true`（本机保存、不跨设备）；文件读取/解析/校验失败态返回 `INTERNAL`（内核内部有效 `autoDecryptMessages=false`）；旧 JSON key `autoDecrypt` 忽略不迁移；不返回 `autoDecryptReadFailed` |
| 21 | `settings_update` | `SettingsUpdateRequest { patch }` | `Settings*` | ST-00 | 响应映射未冻结；`SettingsPatch.autoDecryptMessages: boolean` 替换旧 `autoDecrypt`（缺省不改；显式 `null`/类型错解析拒绝 `INVALID_INPUT`）；`cacheCleanupInterval` patch 宽收（字符串）、内核校验；非法自动锁定/过期/周期值返回 `INVALID_INPUT`；失败态仅含 `autoDecryptMessages` 的 patch 可恢复写入（其他字段同包非法则整包 `INVALID_INPUT`），不含该字段的 patch 拒绝 `INTERNAL`；写失败保持原状态 |
| 22 | `cache_stats_get` | `{}` | `CacheStatsResponse` | ST-00 | 不要求解锁；`totalBytes` 仅含缓存分类，用户数据单列 |
| 23 | `cache_clear` | `CacheClearRequest { scopes? }` | `CacheClearResponse` | ST-00 | 不要求解锁；只删可再生产物，跳过在途任务，不碰草稿/消息/已收媒体 |

> 14–16 三条图案命令已随产品移除（2026-12-07）；D11 已实现：命令与 DTO 已从 Rust/TS 契约层删除，不留兼容壳。
> 原 #18 `vault_export_wallet_key` 与 `VaultExportWalletKeyResponse` 已于 2026-12-25 v14 彻底删除（不留兼容壳；当前未发布）；其后的命令编号已顺延重排。

## 1.1 消息 MVP 命令（S0a 冻结，v4）

> 权威定义见 [消息 MVP 契约](messaging-v1-draft.md)；命名不采用 `conversationId` 分页与合并的 `block_set`。

| # | 命令 | 请求 | 响应 | 状态 |
|---|---|---|---|---|
| 1 | `network_enable` | `{}` | `{ enabled }` | 内核 + iOS 壳已落地 2026-12-09；Android 已接线并经真机验收 2026-12-09（A–H）；删除会话 marker 有效（Valid/Suspicious）期间：普通 `messaging()` 返回 `FORBIDDEN`（`resume_messaging` 因 `messaging()` 返回 `FORBIDDEN` 不启动 WS），不构建 service、不启动 WS/push 同步/iOS replay（`replay_block_reason="account_delete"`）；无 4409 gate 时 `network_enable` 仅打开内核网络门，remediation 旁路保留，marker 清除后恢复 |
| 2 | `session_status` | `{}` | `SessionStatus` | 已冻结 |
| 3 | `session_login` | `{}` | `SessionStatus` | 已冻结 |
| 4 | `session_logout` | `{}` | `{ loggedOut }` | 已冻结 |
| 5 | `conversation_list` | `{}` | `{ conversations }` | 已冻结 |
| 6 | `message_list` | `{ address, beforeSeq?, limit }` | `{ messages, hasMore }` | 已冻结 |
| 7 | `message_send` | `{ to, clientId, kind:"text", text }` 或 `{ to, clientId, kind:"media", text?, attachments }` | `{ id, status, sentAt? }` | 已冻结（媒体变体 2026-12-11 补，见消息契约 §6.2） |
| 8 | `message_retry` | `{ id }` | `{ id, status }` | 已冻结 |
| 9 | `message_ack` | `{ ids }` | `{ acked }` | 已冻结 |
| 10 | `conversation_mark_read` | `{ address }` | `{ address, unread }` | 已冻结 |
| 11 | `sync_pull` | `{ cursor, limit? }` | `{ changes, nextCursor, resync }` | 已冻结 |
| 12 | `request_list` | `{}` | `{ requests }` | 已冻结 |
| 13 | `request_accept` | `{ peer }` | `ConversationSummary` | 已冻结 |
| 14 | `request_reject` | `{ peer }` | `{ blockedAt }` | 已冻结 |
| 15 | `block_add` | `{ address }` | `BlockedAddress`（`{ address, blockedAt }`） | 已冻结；v13 去 cooldown，本地 `blocked_at` 取服务端返回 `blockedAt` |
| 16 | `block_remove` | `{ address }` | `BlockRemoveResponse`（`{ unblockedAt? }`；未拉黑过则省略；无 `cooldownUntil`） | 已冻结；v13 无冷却 |
| 17 | `block_list` | `{ localOnly?: boolean }`（可省略） | `{ blocks: BlockedAddress[] }` | 已冻结；v13 `localOnly:true` 仅读本地不联网，联网/本地均返回含保护项的本地有效列表；保护项可重试解除 |
| 18 | `directory_lookup` | `{ address }` | `{ address, exists, suites }` | 已冻结 |
| 19 | `relations_sync` | `{ cursor? }` | `{ updated, next? }` | 2026-12-14 补，见消息契约 §10.1；2B 实现 |
| 20 | `message_peer_get` | `{ messageId }` | `{ address?, relation? }` | 2026-12-23 v11 方案 A；需解锁/已登录、只读本地 DB、不联网不解密；仅对有效本地行 `deleted_at IS NULL AND (expire_at IS NULL OR expire_at > now)` 返回 `address`+当前 `relation`（同时存在或同时省略）；无行/账号不匹配返回 `{}`；非法 id `INVALID_INPUT`；不返回内容/时间/类型；不写日志/事件 |
| 21 | `message_reveal` | `{ address, messageId }` | `{ id, kind, text?, attachments? }` | 2026-12-26 v16 延迟解密；需解锁；accepted 双向可揭示，requested 仅当前 latest inbound preview 文本行且 `messageId==previewMessageId`；媒体/更早/出站/非 preview/blocked/rejected 一律 `NOT_FOUND`；只读不写库/不改已读、不联网不下载媒体、不写日志；占位/`undecodable` 不 sealed 不 reveal；未知内层保留 `Unknown{innerKind}`；详见 §1.6 |

> `session_login` 无入参：challenge 与签名不跨 IPC。core 在内部依次完成 `POST /v1/auth/challenge`（响应含 `iat`，Unix 秒整数）、本地签名（原样签入 `{act:"login", pk, ch, iat}`）与 `POST /v1/auth/verify`；签名密钥与 challenge 只在 core。
> `request_list` 返回的 `MessageRequest` 含可选 `preview`（该 peer 最新一条本地 inbound 文本的内存解密摘要；缺省表示本地无消息或自动解密关闭/读取失败）。2026-12-26 v16 起内核为每条请求填充 `previewMessageId?: string`（`preview` 使用的行 id；有预览行时开启/关闭都返回；无预览行时省略）与 `filtered: boolean`（内核按单源过滤表对该 preview 行本地计算，开启时也返回；不来自服务端字段，关闭时不外发/不记录明文）；关闭/读取失败时 `preview` 省略、`previewMessageId` 与 `filtered` 保留，UI 以紧凑信封点按揭示同一行。该等字段只在 IPC 侧，服务端 wire 不变；不落盘、不记录。UI：请求页接受前渲染 preview 作为首条内容，缺省回退固定「新消息请求」；过滤折叠态不渲染内容，Show 后关闭自动解密时仍显示紧凑信封；会话列表不渲染任何消息内容或投递状态。
> `message_list` 返回的每条 `Message` 含可选 `localSeq`（本地会话内单调序号，UI 用它作为下一页 `beforeSeq`）。该字段只在 IPC 侧，服务端 wire 不变。`message_list` 有入站门禁：只有 relation 为 `accepted` 时返回入站消息，其余关系只返回我方 outbound；`relation` 单字段无方向，`requested` 两个方向都按「不返回入站」处理。2026-12-26 v16：自动解密关闭或设置读取失败时，非占位行带 `sealed: true` 并省略 `text`/`attachments`/caption 及内层元数据（占位/`undecodable` 行不标 `sealed`）；具体内容经 `message_reveal` 单条获取。`conversation_summary`/`conversation_list` 在该状态下省略 `lastPreview`。
> `conversation_list` 只返回存在我方 outbound 消息、或 relation 为 `accepted` 的会话，并排除本地 `local_blocks` 叠加/保护项（2026-12-14，Apple 1.2；历史消息仍留本地、仅列表隐藏；v13 解除后 accepted 基础关系与完整双向历史恢复（含纯入站 accepted），不重置关系、纯入站会话不再需重新接受；旧「解除拉黑=关系重置」口径已废止）；会话列表中出现的 `requested` 条目均含我方 outbound，入站未接受的请求只出现在 `request_list`。过期 outbound 保留会话行（`lastMessageStatus` 展示 `expired`）；未读只计 `accepted` 会话，未接受入站不参与 unread / `lastMessageAt` / `lastPreview` / `lastMessageStatus`。
> 首条请求终态（本地派生，服务端 wire 不变）：`undelivered` 把 `requested` 收敛为 `rejected`，UI 只用通用「消息未送达」、不暴露拒收；失败气泡 Retry 保留——关系仍为 `rejected` 时重试成功恢复 `requested`，关系已 `accepted` 时按普通消息重发；`expired` 保持 `requested`，由 `lastMessageStatus=expired` 表达，聊天页的「请求已过期、可重新发送」由 UI 读取该字段实现。被拒/过期的我方 outbound 副本保留在本地历史、状态不变，关系转为 `accepted` 后照常显示，不自动重发。
> `ConversationSummary` 含可选 `lastMessageStatus`（该会话最新一条本地消息的状态），供会话行显示 `expired`/`failed`；IPC 侧字段，服务端 wire 与 `CONTRACT_VERSION` 不变。
> `session_logout` 先清安全存储中的 refresh token；清除失败返回 `INTERNAL`，会话保持登录，UI 提示后可重试。4401/4409 等内部登出不因清除失败额外报错（refresh 401 仍返回 `AUTH_FAILED`）。

### 1.2 条款记录命令（v4，2026-12-14）

| # | 命令 | 请求 | 响应 | 状态 |
|---|---|---|---|---|
| 20 | `terms_status` | `{}` | `TermsStatus { currentVersion, acceptedVersion?, acceptedAt?, digest? }` | 已进契约；安装级独立 `terms.json`；缺失/损坏视为未接受（fail-closed）；有保险库无记录时内核 grandfather 静默补写 |
| 21 | `terms_accept` | `{ version, digest? }` | `TermsStatus` | 已进契约；版本不符 `INVALID_INPUT`、写失败 `INTERNAL`；全程不联网 |

> `TERMS_VERSION` 单一来源：`crates/keel-contracts/src/terms.rs` 与 `packages/contracts/src/terms.ts`，`check-contracts` 校验两侧一致；命令冻结计数当时为 60（`CONTRACT_VERSION` 当时为 7；2026-12-21 基线 v10 / 实际 65（旧表 61 为未同步快照）；2026-12-25 v15 举报简化文案/生效日期 2026-12-25 已更新，开发阶段暂维持 `TERMS_VERSION=1`（发布前再统一升 2 并要求重新接受）；2026-12-26 v16 延迟解密仍 67 / v16、`TERMS_VERSION=1`）。

### 1.3 会员命令（v4，2026-12-15）

| # | 命令 | 请求 | 响应 | 状态 |
|---|---|---|---|---|
| 22 | `membership_status` | `{}` | `MembershipStatus { active, until, tier, source, enforced?, productId?, autoRenew?, pendingProductId? }` | 已进契约；`GET /v1/membership` 是唯一读取路径；`until` 为 Unix 毫秒，无会员行时 `active:false`、`until:0`、`tier`/`source` 为空串；`enforced`（可选）为该请求平台的实时门禁状态（总闸 × 平台策略），缺省时客户端不得本地拦截；`productId?`/`autoRenew?`/`pendingProductId?` 为加性只读字段，仅 active 且 `source=ios` 且已知时返回，省略即未知（不得虚构方案/续订状态）；该行冻结时 `CONTRACT_VERSION` 为 9（2026-12-21 基线 10 / 实际 65（旧表 61 为未同步快照）；当前基线 16 / 67）。 |
| 23 | `membership_app_account_token` | `{}` | `AppAccountTokenResponse { token }` | 已进契约；服务端按地址幂等签发 `appAccountToken`（限流 10 次/分钟），购买时随 StoreKit 交易带上 |
| 24 | `membership_submit_appstore` | `{ transactionId? \| originalTransactionId? }`（二选一、trim、≤64 字符） | `MembershipStatus` | 已进契约；服务端调 App Store Server API 校验后返回最新 entitlement；`MEMBERSHIP_CONFLICT`（绑定冲突）、`APPSTORE_UNAVAILABLE`（Apple 暂不可用，带 `retryAfterMs`）；恢复购买提交 `originalTransactionId`；响应包含上述 3 个可选只读字段；iOS 壳命令另收本地 `context?`（`PendingMembershipContext { kind, productId?, fromEntitlement? }`，仅写 pending 摘要，不进入服务端请求体） |

> 内核只转发、不本地判会员；`invalid_transaction` 映射 `INVALID_INPUT`。`membership_manage`（打开系统订阅页）仍归 `PlatformAdapter`，见 3.6。
>
> 平台适配器（`PurchaseAdapter`，非 core IPC）：`pendingMembership?(): Promise<PendingMembershipSummary>` 只读返回当前已登录账号（`logged_in`，非仅 vault 解锁）pending 摘要（`pending/count/kind?/productId?/fromEntitlement?/startedAt?/retryAfterMs?/lastError?`，不含交易号/地址/token）；代表字段取最早 `startedAt` 条目（同时间 `switch > restore > purchase`），`retryAfterMs` 为各条目按 `max(0, stored - (now - lastAttemptAt))` 计算的剩余等待最小值；`lastError?` 为壳重放永久失败的非敏感码（仅 `INVALID_INPUT`/`MEMBERSHIP_CONFLICT`，仅当前 `logged_in` 账号返回，清 pending 后保留到下次购买/恢复或成功结算/wipe，旧壳缺省）；可与 `pending:false` 并存，UI 校验当前 session address/epoch 后按 `(epoch, accountTag, lastError)` 每次失败只消费一次（本地仅存 UI 确认标记，非权益或 pending marker），展示前后各触发一次权威 GET 对账，用于 400/409 文案；未登录返回 `pending:false,count:0`；`PurchaseRestoreResult.cancelled?` 标识系统认证取消。

### 1.4 安全预览命令（v5，2026-12-16）

| # | 命令 | 请求 | 响应 | 状态 |
|---|---|---|---|---|
| 25 | `vault_secret_preview_begin` | `{}` | `void` | 已进契约；幂等置 `export` 预览原因，壳在返回前抬起安全屏（iOS 录屏遮罩 / Android `FLAG_SECURE`）；在导出内容返回前调用，屏幕从第一帧起受保护 |
| 26 | `vault_secret_preview_end` | `{}` | `void` | 已进契约；幂等且只清 `export` 原因，助记词预览原因不受影响；离开导出页、失败与锁定路径均可调用 |

> 旧 `vault_preview_mnemonic` / `vault_cancel_preview` 名称与语义不变，内部映射 `mnemonicPreview` 原因；`vault_cancel_preview` 只清 mnemonic 位、**不得**在 export 位存在时降下安全屏——任一原因存在即保持，锁定与擦除清空全部原因。安全屏只挡系统录屏/镜像，不拦 iOS 硬件截图（既定口径：警告 + 后台隐藏 + 录屏阻断）。
>
> `begin/end` 必须由导出页成对调用：`begin` 在挂载时、`end` 在卸载/导航/锁定路径（放 `finally`）。`begin` 不做 vault 状态校验是故意的——它是同步命令、在主线程执行，不能取 vault 锁。
>
> 屏幕守卫只允许在以下情形撤销：显式 `end`（`vault_secret_preview_end` / `vault_cancel_preview`）、锁库、删除账号擦除；**禁止任何计时兜底**——不得用 `setTimeout`、延时任务或超时自动撤销预览位，没有收到成对 `end` 时守卫必须一直保持。（既有前台遮罩的 hold 兜底只影响遮罩呈现，不释放预览位。）

### 1.5 地址校验命令（v7，2026-12-16）

| # | 命令 | 请求 | 响应 | 状态 |
|---|---|---|---|---|
| 27 | `address_validate` | `{ address }` | `{ valid: boolean, canonical: string \| null }` | 已进契约；非法输入返回 `valid:false`、**不产生 `CommandError`**，校验异常同样落回答分支；只认 `kl1` 主网，`klt`、旧 `keel1`、大小写混写一律 `valid:false`；`canonical` 为内核规范形态（小写 bech32m），命令不做展示变换（大写由 UI `displayAddress()` 负责） |

### 1.6 延迟解密（v16，2026-12-26）

> 权威设计见 [延迟解密设计定稿](../design/delayed-decrypt-review-20261225.md) 与 [延迟解密高保真](../design/delayed-decrypt-hifi-20261225.html)；冻结口径摘要如下。`CONTRACT_VERSION` 15→16、命令 66→67（仅新增 `message_reveal`）、事件仍 14、错误码仍 24；`messages` 表、信封/`local_blob`、加密算法、WS 帧、发送重试、媒体上传/下载均不改；不新增持久化明文或“已展开”标记。

| 项 | 契约字段 / 行为 |
|---|---|
| `Settings` / `SettingsPatch` | `autoDecryptMessages: boolean` 替换旧 `autoDecrypt`（本机保存、默认 `true`，不随账号同步）；`SettingsPatch` 缺省=不改，显式 `null`/非布尔值反序列化拒绝 `INVALID_INPUT`；旧 JSON key `autoDecrypt` 忽略、不迁移；缺新 key 的旧文件不算读取失败，按默认 `true`；`Settings` 不返回 `autoDecryptReadFailed` |
| `settings_get` | 正常返回 `Settings`；设置文件读取/解析/校验失败态返回 `INTERNAL`（不伪造默认值）；内核内部有效 `autoDecryptMessages` 强制 `false`（信封）；损坏文件不重写；只有 `autoDecryptMessages` 的显式保存可恢复写入；`message_list`/`request_list` 按 `false` 工作但不报错 |
| `Message` | `sealed?: boolean`（仅关闭/失败时 `true`，开启时省略）；`sealed` 时省略 `text`、`attachments`、caption、预览及内层元数据（可留粗粒度 `kind`，UI/AX 不呈现）；占位/`undecodable` 行不标 `sealed` 仍走系统提示 |
| `MessageRevealRequest` / `MessageRevealResponse` | 请求 `{ address, messageId }`；响应 `{ id, kind, text?, attachments? }`（与 `Message` 正文子集一致，无已读/状态/时间戳）；`kind` 保留 `Text`/`Media`/`Unknown { innerKind }`（揭示后显示现有升级提示） |
| `message_reveal` 权限 / 关系 | 需保险库已解锁（否则 `VAULT_LOCKED`）；accepted 与 `message_list` 同规则（入站+出站文本/媒体行可揭示）；requested 仅当前 `latest_inbound_text` 且 `messageId==previewMessageId` 的入站文本行（该关系下媒体/更早/出站/非 preview 行 `NOT_FOUND`）；blocked/rejected/其他关系及删除/过期/占位/跨 peer/未知 id 行一律 `NOT_FOUND`（不泄露存在性）；非法地址/消息 id `INVALID_INPUT` |
| `message_reveal` 副作用与安全 | 只读：不写数据库、不改已读/状态/时间戳、不触发网络或媒体下载、不写日志；明文响应 DTO 实现 `ZeroizeOnDrop` + 脱敏 `Debug`；占位/`undecodable` 不参与 reveal |
| `MessageRequest` | 新增 `previewMessageId?: string`（有预览行时开启/关闭都返回；无预览行省略）与 `filtered: boolean`（内核本地计算，开启/关闭都返回，非服务端字段）；关闭/失败时省略 `preview`、保留 `previewMessageId`/`filtered`；请求卡紧凑信封点按复用 `message_reveal { address: request.peer, messageId: previewMessageId }` |
| 会话摘要 | `conversation_summary`/`conversation_list` 在关闭/失败时省略 `lastPreview`，不产生明文 |
| 垃圾过滤单源 | 表：keywords `gift card`、`casino`、`crypto giveaway`、`礼品卡`、`刷单`、`博彩`；domains `bit.ly`；大小写不敏感，keywords 子串命中，domains 按 URL hostname 精确或子域命中，缺失/空白不命中；Rust `keel-contracts::spam_filter` 与 TS `packages/contracts/src/spamFilter.ts` 共享 25 条向量由 `check-contracts.mjs` 校验；内核在内存中计算 `filtered`（不外发/不记日志），UI 生产事实来源为 `request.filtered`，`spamFilter.ts` 仅保留共享匹配实现/dev 测试工具 |
| 设置 fail-closed 边界 | 存在性感知反序列化：字段缺失→缺省（`autoDecryptMessages=true`、平台默认 auto-lock、周期 `daily`）；显式 `null`/类型错→整文件 read_failed、不重写、有效 `false`、重启仍 fail-closed；`messageExpirySecs` 及清理记账字段合法 `null` 不受影响；失败态仅含 `autoDecryptMessages` 的 patch 可写入恢复（同包其他字段非法则整包 `INVALID_INPUT`），其他 patch 与清理记账拒绝 `INTERNAL`，写失败保持原状态 |

## 2. 页面 / 操作 → IPC

> 下表中的“已有”仅表示命令常量存在；带 `*` 的响应映射仍待确认，详见表 1。所有“建议请求/响应”均为提案。

### 2.1 首启

| 页面/操作 | 需要的命令 | 现状 | 建议请求/响应 | 备注 |
|---|---|---|---|---|
| OB-01 接受条款 | `terms_status` + `terms_accept` | 已进契约（2026-12-14） | `{}` → `TermsStatus`；`{ version, digest? }` → `TermsStatus` | 安装级独立 `terms.json`（非 `settings_update`）；版本不符 `INVALID_INPUT`；有库无记录时内核 grandfather 静默补写；不联网 |
| OB-03 展示助记词 | `vault_preview_mnemonic` | 已有 | `{}` → `{ words }` | 进入 OB-03 时调用 |
| OB-03b 导入助记词 | `vault_validate_mnemonic` + `vault_import` | 前者已实现（core + Android）；后者已有 | `{ words }` → `{ reason }`；`{ words, password }` → `{ address }` | 词在 OB-03b 先就地校验（词数/词表/校验和），通过后再进 OB-04；命令在 OB-04 末尾调用；iOS/桌面壳待接 |
| OB-03 确认助记词 | `vault_commit` | 已有 | `{ password, confirm }` → `{ address }` | 密码在 OB-04 收集，`vault_commit` 在 OB-04 末尾调用 |
| OB-04 设置密码 | `vault_commit` / `vault_import` | 已有 | 同上 | 密码不落日志 |
| OB-05 完成 | `core_init` / `vault_status` | 已有 | 启动时已调用 | 完成后进 CH-00 |
| 生物识别（设置内） | `vault_enable_biometric` | 已有（B1 内核已实现） | `{ password }` → `VaultStatus` | 首启不再出现；入口在 ST-04；图案已移除（2026-12-07），三条图案命令随 v3 直接删除（D11） |

### 2.2 Chats 与会话

| 页面/操作 | 需要的命令 | 现状 | 建议请求/响应 | 备注 |
|---|---|---|---|---|
| CH-00 加载会话列表 | `conversations_list` | 缺失 | `{}` → `{ conversations: ConversationSummary[] }` | 需要未读数、最后消息摘要、pending 状态 |
| CH-00 加载请求区 | `requests_list` | 缺失 | `{}` → `{ requests: MessageRequest[] }` | 或由 `conversations_list` 一并返回；需确认 |
| CH-00 空态 | 无 | — | — | 只显示“New chat”主操作 |
| CH-00 错误/重试 | `conversations_list` | 缺失 | 同上；错误返回 `CommandError` | `NETWORK` 可重试，`INTERNAL` 显示编号 |
| CH-00 离线 | 无 | — | — | 读缓存；不伪装发送成功 |
| CH-01 接受请求 | `requests_accept` | 缺失 | `{ peer }` → `{ conversation }` | 服务端双向写关系；见 TECH 2.4.4 |
| CH-01 请求卡紧凑信封 | `message_reveal` | 已进契约（v16） | `{ address: request.peer, messageId: previewMessageId }` → `{ id, kind, text?, attachments? }` | 自动解密关闭/读取失败且 `previewMessageId` 非空时，引文为紧凑信封，点按/Enter/Space 揭示同一 preview 文本行；过滤卡先显示过滤提示与 Show，Show 后仍是信封；无 `previewMessageId` 不显示可点信封；不绕过过滤 |
| CH-01 拒绝请求 | `requests_reject` | 已进契约（v13） | `{ peer }` → `{ blockedAt }` | 拒绝即默认拉黑；待处理请求写中性 `undelivered` 回执不暴露原因；被拉黑方后续发送/重试收到专属 `blocked` |
| CH-01 举报请求 | `report_submit` | 已进契约（v15 举报简化） | `{ peer, category }` → `{ reportId, receivedAt }`（见 3.4） | 地址级；与会话菜单举报共用命令；无消息目标/证据/明文 |
| CH-02 打开会话 | `conversation_get` + `messages_list` | 缺失 | `{ address }` → `ConversationDetail`；`{ address, before?, limit }` → `{ messages }` | 也可只保留 `messages_list`，由列表项带摘要 |
| CH-02 发送文字 | `message_send` | 缺失 | `{ to, clientId, kind: "text", text }` → `{ id, status, sentAt? }` | 首条请求也走同一命令，由服务端判定；禁言/封禁外发被拒时返回通用 `rate_limited`（不新增原因码） |
| CH-02 发送媒体（会员） | `message_send` (`kind:"media"`) | 缺失 | `{ to, clientId, kind: "media", text?, attachments }` → `{ id, status, sentAt? }` | 仅在 accepted 会话；附件仅引用 `media_upload` 的 `mediaId`，`previewMediaId` 预留不用；见消息契约 §6.2 |
| CH-02 收到消息 | `messages_list` / `push-wake` | 缺失 | 见事件映射 | 不把内容放进推送 |
| CH-02 确认持久化 | `messages_ack` | 缺失 | `{ ids }` → `{ acked }` | 密文落受保护文件且 DB 行指向它后再 ack |
| CH-02 加密信封（延迟解密，v16） | `message_reveal` / `message_list` | 已进契约（v16） | `{ address, messageId }` → `{ id, kind, text?, attachments? }` | 自动解密关闭或设置读取失败时 `Message.sealed=true`，正文/媒体 caption/附件先显示统一中性信封；点按/Enter/Space 单条揭示，揭示后恢复现有气泡/媒体/Copy；accepted 双向可揭示、requested 仅 preview 文本行；未展开禁长按/菜单/媒体下载；离开会话/切 Tab/短暂后台保留内存明文，锁/退出/删号/擦除/过期/本地删除/拉黑/开关切换清缓存（LRU 1,000）；`undecodable`/占位走系统提示不套信封 |
| CH-02 重试未送达 | `message_retry` | 缺失 | `{ id }` → `{ status }` | 复用同一消息 id |
| CH-02 标记已读 | `conversation_mark_read` | 缺失 | `{ address }` → `{ unread: 0 }` | ack 是送达删除，不等同已读 |
| CH-02 附件入口（会员） | `media_pick` + `media_upload` | `media_pick` 待确认 / `media_upload` 已进契约·待实现 | 见 3.5 | 系统选择器可能属于平台层；上传契约见 [媒体契约增量](media-v3-draft.md) |
| CH-03 地址校验 | `directory_lookup` | 缺失 | `{ address }` → `{ exists, suites }` | 精确匹配；不返回相似地址 |
| CH-03 发起会话 | `message_send` | 缺失 | 同上 | 首条只允许 text |
| CH-04 提交举报 | `report_submit` | 已进契约（v15 举报简化） | `{ peer, category }` → `{ reportId, receivedAt }`（见 3.4） | 仅地址级；选择分类即提交；旧字段 HTTP 400 `invalid_request` → IPC `INVALID_INPUT` |
| CH-05 消息菜单 | 本地 | — | — | 仅 `Copy`（空文本/媒体禁用）；Reply 与 Report 已移除（2026-12-25 举报简化）；信封未展开时不弹菜单（无 Copy、不暴露内容），揭示后恢复现有 450ms 长按 Copy；无需 `message_decrypt` |
| CH-06 拉黑 | `block_add` | 已进契约（v13） | `{ address }` → `{ blockedAt }` | 会话隐藏、停止推送；即时生效、无冷却；双向 blocked；保留 accepted 历史、只清 pending |
| CH-07 举报回执 | `report_submit` 响应 | 已进契约（2026-12-12） | `{ reportId, receivedAt }` | 不承诺处理结果；状态查询不做（I8 已关闭，2026-12-18 用户拍板） |
| CH-08 会话菜单：举报会话 | `report_submit` | 已进契约（v15 举报简化） | `{ peer, category }` → `{ reportId, receivedAt }` | 地址级；与 CH-04 共用命令 |
| CH-08 会话菜单：拉黑 | `block_add` | 已进契约（v13） | `{ address }` → `{ blockedAt }` | 先进入 CH-06 确认；即时生效、无冷却、双向 blocked；保留 accepted 历史 |
| CH-08 会话菜单：复制地址 | 本地 | — | — | 不走 IPC |
| CH-08 会话菜单：消失消息 | `settings_update`（扩展） | 待确认 | `{ patch: { expiry? } }` | 本地清理；服务端 7 天 TTL |

### 2.3 设置

| 页面/操作 | 需要的命令 | 现状 | 建议请求/响应 | 备注 |
|---|---|---|---|---|
| ST-00 读取设置 | `settings_get` | 已有 | `{}` → `Settings` | 含 `autoDecryptMessages`/`autoLockMinutes`/`messageExpirySecs`/`cacheCleanupInterval`；失败态 `INTERNAL`（内核内部有效 `autoDecryptMessages=false`）；需扩展通知预览、声音等字段（待确认）；无语言字段 |
| ST-00 修改设置 | `settings_update` | 已有 | `{ patch }` → `Settings` | 当前 4 个字段；`autoDecryptMessages` 显式 `null`/类型错解析 `INVALID_INPUT`；失败态仅含 `autoDecryptMessages` 的 patch 可恢复写入，其他 patch/清理记账拒绝 `INTERNAL` |
| ST-00 自动解密消息开关 | `settings_update` | 已进契约（v16） | `{ patch: { autoDecryptMessages: boolean } }` → `Settings` | 设置 → 安全组：锁定与密码 → 自动解密消息 → 消失消息 → 黑名单；默认开启；即时生效、无确认/教程；切换即清空明文内存缓存并重拉 `message_list`/`request_list`；读失败 fail-closed 按关闭展示并提示，写失败保持原值并提示 |
| ST-00 读取账号与会员 | `account_get` | 缺失·提案 | `{}` → `{ address, membership, push, unread, pendingRequests }` | 取代 `account_summary_get`；会员聚合读取；资料改走 `profile_get`（2026-12-14） |
| ST-00 修改昵称/头像 | `profile_set` | 已进契约（2026-12-14） | `{ nickname?, avatarId? }` → `ProfileGetResponse` | 缺省键=不改，显式 `null`=清除；头像仅预置池 |
| CH-00/CH-02 显示对方资料 | `peer_profile_get` | 已进契约（2026-12-14） | `{ peer }` → `{ nickname?, avatarId?, effectiveAvatarId, avatarSource, note? }` | 对端收到消息后才可见；备注仅本机 |
| ST-00 推送状态 | `push_status` | 已有 | `{}` → `PushState` | |
| ST-00 会员状态 | `membership_status` | 已进契约（2026-12-15） | `{}` → `MembershipStatus`（含可选 `productId?`/`autoRenew?`/`pendingProductId?`） | 服务端 entitlement 为准；`account_get` 聚合仍待确认，会员读取走本命令（见 1.3、3.6） |
| ST-01 导出恢复短语 | `vault_export_mnemonic` | 已有 | `{ password }` → `{ words }` | 导出前再次验证密码；入口在 Account 页 DANGER ZONE |
| ST-01 删除账号入口 | `account_delete` | 已进契约（2026-12-12） | 见 3.7 | 入口本身不需要 IPC |
| ST-02 删除恢复解锁 | `account_delete_unlock` | 已进契约（2026-12-23 v12） | `{ password }` → `VaultStatus` | 仅有效删除会话标记可用（`Missing` `FORBIDDEN`、`Suspicious` `INTERNAL`+latch）；仅正常密码槽位，duress/错密码 `AUTH_FAILED` 不擦除、不锁、不写 marker；不启动网络/scanner/messaging/通知清理；无 4409 解锁后 UI 调 `network_enable` 仅打开网络门，marker 有效期间普通 messaging/WS/push/iOS replay 被 marker guard 抑制；语义见[契约增量](account-report-v1-draft.md) §2.5 |
| ST-02 提交删除 | `account_delete` | 已进契约（2026-12-21 v10 更新） | `{ password, deleteServer }` → `AccountDeleteResponse { taskId?, acceptedAt?, alreadyAccepted?, nonce? }` | 仅显式 `deleteServer=false` 可离线只清本地（不发请求、无 `taskId`/`nonce`）；`deleteServer=true` 先签名提交，受理≠完成，`done` 后才擦本地，两阶段进度期间经 `account_delete_status` 轮询（`POST /v1/account/delete/status`，凭 `(address, nonce)`，无需 access）；`deleteServer=true` 请求前离线/网络门关闭返回 `NETWORK`，不擦本地、不静默降级；受理响应含 `nonce`（重试复用同一 nonce）；`pending/running` 期间服务端拦截登录/刷新/鉴权/WS/会员/ASSN/push；删除恢复锁定态先调 `account_delete_unlock`。详见[契约增量](account-report-v1-draft.md) |
| ST-04 改密码 | `vault_change_password` | 已有 | `{ oldPassword, newPassword }` → `void` | 新密码不得等于自毁密码 |
| ST-04 开启自毁 | `vault_enable_duress` | 已有 | `{ password, duressPassword }` → `void` | |
| ST-04 关闭自毁 | `vault_disable_duress` | 已有（内核已实现，Android/iOS 壳已接线） | `{ password }` → `VaultStatus` | 不动生物识别 wrap；见 [v3 草案](v3-draft.md) 2.14 |
| ST-04 生物识别开关 | `vault_enable_biometric` / `vault_disable_biometric` | 已有（B1 内核已实现） | `{ password }` → `VaultStatus` | |
| ST-04 图案设置/清除（已移除） | `vault_set_pattern` / `vault_clear_pattern` | 已有·待删除 | — | 图案已从产品移除（2026-12-07）；v3 直接删除命令与 DTO（D11） |
| ST-04 黑名单入口 | `block_list` | 已进契约（v13） | `{ localOnly?: boolean }` → `{ blocks: BlockedAddress[] }` | 本地优先渲染再联网校准；含未决保护项；列表底部单次说明 |
| ST-05 解除拉黑 | `block_remove` | 已进契约（v13） | `{ address }` → `BlockRemoveResponse`（`{ unblockedAt? }`；无 `cooldownUntil`） | 即时生效、无 24 小时冷却；未决保护项完整同步成功且 DELETE 成功后清保护锁并发成功 Toast；失败保留保护项可重试 |
| ST-06 恢复购买 | `membership_submit_appstore` | 已进契约（2026-12-15） | `{ originalTransactionId }` → `MembershipStatus` | StoreKit 恢复时逐笔提交原始交易号，服务端校验为准；与购买共用命令，错误需可区分；系统认证取消经平台适配器 `PurchaseRestoreResult.cancelled?` 透传（静默、不提交服务端） |
| ST-06 管理订阅 | `membership_manage` | 待确认 | `{}` → `{ opened: boolean }` | 仍属平台适配器（`PlatformAdapter`），不是 core IPC |
| ST-07 帮助与举报 | 无（系统邮件/浏览器） | — | — | 邮箱/URL 待运营配置 |
| ST-08 关于 | `core_init` 已带版本 | 已有 | — | 产品边界文案本地内置 |
| ST-09 演示模式 | 无（仅演示包） | — | — | 不进生产 IPC；原型本地状态 |

### 2.4 锁与推送

| 页面/操作 | 需要的命令 | 现状 | 建议请求/响应 | 备注 |
|---|---|---|---|---|
| LK-01 密码解锁 | `vault_unlock` | 已有 | `{ password }` → `VaultStatus` | 错误统一文案 |
| LK-01 生物识别解锁 | `vault_unlock_biometric` | 已有（B1 内核已实现） | `{}` → `VaultStatus` | 失败回退密码 |
| LK-01 锁状态 | `vault_status` | 已有 | `{}` → `VaultStatus` | |
| LK-02 软锁解锁 | `vault_unlock_biometric` | 已有（B1 内核已实现） | `{}` → `VaultStatus` | 图案已移除；软锁仅在启用生物识别时触发，未启用则后台直接进；失败回退密码 |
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
| `messages_list` | `{ address, before?, limit }` | `{ messages: Message[], hasMore }` | 缺失 | 按 `serverSeq` 排序 |
| `message_send` | `{ to, clientId, kind: "text", text }` / `{ to, clientId, kind: "media", text?, attachments }` | `{ id, status, sentAt? }` | 缺失 | 首条请求同命令；重试复用 `id`；媒体见消息契约 §6.2 |
| `message_retry` | `{ id }` | `{ status }` | 缺失 | 不自动重发 |
| `messages_ack` | `{ ids }` | `{ acked }` | 缺失 | 持久化后 ack |
| `message_decrypt` | `{ id }` | `{ text }` | 不采用 | 仅服务于原“关闭态”；2026-12-26 v16 起由单条 `message_reveal`（`{ address, messageId }` → `{ id, kind, text?, attachments? }`）承载延迟揭示，原提案不采用 |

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
| `requests_list` | `{}` | `{ requests: MessageRequest[] }` | 缺失 | 含 `previewMessageId`/`filtered`；`preview` 关闭时省略 |
| `requests_accept` | `{ peer }` | `{ conversation: ConversationSummary }` | 缺失 | 服务端双向写关系 |
| `requests_reject` | `{ peer }` | `{ blockedAt }` | 已进契约（v13） | 拒绝即拉黑：先 accepted→409（即使已有 active block）；无 accepted 且有 pending → 拉黑并写中性 `undelivered`；无冷却 |

### 3.3 拉黑

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `block_list` | `{ localOnly?: boolean }`（可省略） | `{ blocks: BlockedAddress[] }` | 已进契约（v13，见 1.1） | 黑名单页；`localOnly:true` 读本地保护项、缺省联网校准 |
| `block_add` | `{ address }` | `{ blockedAt }` | 已进契约（见 1.1） | 会话菜单；即时生效、无冷却 |
| `block_remove` | `{ address }` | `BlockRemoveResponse`（`{ unblockedAt? }`） | 已进契约（见 1.1） | 即时生效、无冷却（v13 取代旧建议） |

### 3.4 举报

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `report_submit` | `{ peer: string, category }` | `{ reportId, receivedAt }` | 已进契约（2026-12-25 v15 举报简化） | 4 分类 `spam`/`harassment`/`csam`/`other` 同等仅记录；旧 `target`/`messageId`/`includePlaintext` 等旧键/未知键 HTTP 400 `invalid_request` → IPC `INVALID_INPUT`；`peer` 非法/自举报拒绝；不收集消息内容/ID/明文/envelope，不写 R2/access_log；限流 10 次/分钟、50 次/天（`csam` 仅免日限）；服务端按不同举报人去重累计 3 人禁言 24h、禁言期内 5 人永久封禁，到期惰性清零 + 每日 cron；账号删除保留最小 reports+enforcement。见[契约增量](account-report-v1-draft.md) §1 |
| `report_status` | `{ reportId }` | `{ state: "received" \| "handled" }` | 不做（I8 已关闭） | I8 已关闭（2026-12-18 用户拍板不做），维持回执口径；UI 只展示受理回执 |

### 3.5 媒体

> 字段表、进度事件、错误码、幂等/重试与已确认语义见 [媒体契约增量](media-v3-draft.md)。本节只保留页面映射与状态；原 `media_send` 提案由 `media_upload` 取代。

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `media_pick` | `{ kind: "image" \| "voice" \| "video" \| "file" }` | `{ handle }` | 待确认 | 系统选择器属于平台层，可能不进 CoreClient |
| `media_upload` | `{ taskId, uploadId, messageId, attachmentId, to, variant, kind, mime, plaintextSize, plaintext, extraMeta? }` | 见增量 1.2 | 已进契约·待实现 | 取代原 `media_send`；`to` 必填；wire 为 `POST /v1/media` 原始密文 + `X-Keel-Upload-Id`/`X-Keel-Ciphertext-Sha256`/`X-Keel-To`；非会员返回 `MEMBERSHIP_REQUIRED` |
| `media_download` | 见增量 1.3 | 见增量 1.3 | 已进契约·待实现 | 进度事件与取消见增量第 3 节；handle 语义见增量 §2.4 |
| `media_ack` | 见增量 1.4 | 见增量 1.4 | 已进契约·待实现 | 幂等；下载并持久化后 ack，服务端立即删除 |
| `media_cancel` | `{ taskId }` | `{ taskId, cancelled }` | 已进契约·待实现 | 按 `taskId` 取消；未知/已结束任务返回 `cancelled: false`；见增量第 3 节 |

### 3.6 会员

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `membership_status` | `{}` | `{ active, until, tier, source, enforced?, productId?, autoRenew?, pendingProductId? }` | 已进契约（2026-12-15） | 服务端 entitlement 为准；`enforced` 可选，为该平台实时门禁状态；`productId?`/`autoRenew?`/`pendingProductId?` 可选只读字段，省略即未知；见 1.3 |
| `membership_submit_appstore` | `{ transactionId? \| originalTransactionId? }` | 同上 | 已进契约（2026-12-15） | 购买与恢复共用；需区分绑定冲突（409）与 Apple 暂不可用（503，可重试）；iOS 壳 submit 可选本地 `context?` 只写 pending，不转发服务端 |
| `membership_app_account_token` | `{}` | `{ token }` | 已进契约（2026-12-15） | 购买前取 `appAccountToken`，服务端按地址幂等签发 |
| `membership_purchase` | `{ productId }` | `{ state: "purchasing" \| "active" \| "failed" }` | 待确认 | StoreKit / Google Play Billing；平台层，非 core IPC |
| `membership_manage` | `{}` | `{ opened: boolean }` | 待确认 | 打开系统订阅页/网页，归 PlatformAdapter |

### 3.7 账号

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `account_delete` | `{ password, deleteServer }` | `{ taskId?, acceptedAt?, alreadyAccepted?, nonce? }` | 已进契约（2026-12-21 v10 更新） | 仅显式 `deleteServer=false` 可离线只清本地；`true` 先签名提交、`done` 后才擦本地（两阶段），`deleteServer=true` 离线/门关返回 `NETWORK` 不擦本地、不静默降级；首次响应含 `nonce`、已受理命中返回该任务 `nonce`（`alreadyAccepted:true`）；状态查询见 `account_delete_status`（无请求参数 → `AccountDeleteStatusResponse`；凭据 `{ address, nonce }` 仅属 HTTP `POST /v1/account/delete/status` body），`pending/running` 期间服务端拦截，`done` 后才擦本地；见[契约增量](account-report-v1-draft.md) |
| `account_delete_status` | 无请求参数（不新增 request struct；`{ address, nonce }` 仅属 HTTP body） | `AccountDeleteStatusResponse { phase, taskId?, acceptedAt?, updatedAt?, completedAt? }` | 已进契约（2026-12-21 v10，当时实际 65〔旧表 61 为未同步快照〕；当前基线 v16 共 67） | 状态查询（`pending/running/done/failed` 或本地 `unconfirmed`）；服务端端点 `POST /v1/account/delete/status` body `{address, nonce}`，`requiresAccess:false`，按 `(address, nonce)` 查最新 `accepted_at`，限流 120/min/IP，`no-store`；未知/不匹配 HTTP 404 由内核映射 `phase="unconfirmed"`（非命令错误）；两阶段删除期间轮询，`done` 后才擦本地 |
| `account_delete_unlock` | `{ password }` | `VaultStatus` | 已进契约（2026-12-23 v12，当前基线 v16 共 67） | 删除恢复锁定态专用正常密码解锁：仅有效删除 marker 可用（Missing `FORBIDDEN`、Suspicious `INTERNAL`+latch）；只验证 normal password slot，duress/错密码 `AUTH_FAILED` 不擦除、不锁、不写 marker、不改 push/网络；不执行普通 unlock 后副作用（不启动 scanner/network/messaging/WS/通知清理），与锁共享 `lock_ops` 并复核 marker；无 4409 解锁后 UI `network_enable` 只开网络门，marker 有效期间普通 messaging/WS/push/iOS replay 被 marker guard 抑制（`FORBIDDEN`/`"account_delete"`）；见[契约增量](account-report-v1-draft.md) §2.5 |

### 3.8 目录与设置扩展

| 建议 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `directory_lookup` | `{ address }` | `{ exists: boolean; suites: number[] }` | 缺失 | 精确匹配；不返回相似地址 |
| `settings_update` 扩展 | `{ patch: { notificationPreview?, sound?, appearance? } }` | `Settings` | 待确认 | 扩展现有命令，不新增命令；不含语言；昵称改走 `profile_set`（见 3.9），不放进设置补丁 |
| 条款接受 | `terms_status` / `terms_accept` | `TermsStatus` | 已进契约（2026-12-14；开发阶段暂维持 `TERMS_VERSION=1`，举报简化文案/生效日期 2026-12-25 已更新，发布前再统一升 2 并要求重新接受） | 独立 `terms.json`、安装级；版本化精确匹配；本轮不上报服务端；grandfather 见 1.2 |

### 3.9 个人资料（昵称 / 头像）

| 命令 | 请求 | 响应 | 状态 | 备注 |
|---|---|---|---|---|
| `profile_get` | `{}` | `{ nickname?, avatarId?, effectiveAvatarId, avatarSource, updatedAt? }` | 已进契约（2026-12-14） | 本机资料；`avatarId` 为存值、`effectiveAvatarId` 为生效值 |
| `profile_set` | `{ nickname?, avatarId? }` | 同 `profile_get` | 已进契约 | 缺省键=不改，显式 `null`=清除；昵称空串 `INVALID_INPUT` |
| `peer_profile_get` | `{ peer }` | `{ nickname?, avatarId?, effectiveAvatarId, avatarSource, note? }` | 已进契约 | 对端资料 + 本机备注；`peer` 经 canonical 规范化 |
| `contact_note_set` | `{ peer, note? }` | `{ peer, note?, updatedAt? }` | 已进契约 | 仅本机；`null` 或空串删行 |
| `avatar_pick` | — | — | 不采用 | 头像只能从预置池选择，系统选择器不进入资料流 |
| `avatar_upload` | — | — | 不采用 | 不支持上传 |
| `profile_report` | — | — | 不采用 | 昵称/头像不设举报入口；地址级举报与拉黑已覆盖 |

> 资料分发（2026-12-14 定稿，取代 2026-12-07 D12）：昵称由用户自由输入，随消息加密内层 `n` 携带，对端收到消息后才可见；服务端不可读、不存储、不审核。头像只能从预置池（96 表情 + 48 风景，`AVATAR_POOL_SIZE = 144`）选择，默认头像由内核按地址哈希派生。备注仅存本机、不同步。

### 3.10 系统设置页与权限中心（平台能力，非 core 命令）

| 能力 | `PlatformAdapter` 方法 | 请求 | 响应 | 状态 | 备注 |
|---|---|---|---|---|---|
| `permission_get` | `getPermission(kind)` | `{ kind: PermissionKind }` | `PermissionState` | 已进契约（2026-12-09） | 只读，不触发系统弹框 |
| `permission_request` | `requestPermission(kind)` | `{ kind: PermissionKind }` | `PermissionState` | 已进契约（2026-12-09） | 只在用户动作/功能使用时调用；`faceId` 不提供请求 |
| `open_app_settings` | `openAppSettings(target?)` | `{ target?: "app" \| "notifications" }` | `boolean` | 已进契约（2026-12-09） | 只拉起本应用设置页；不代表权限已变更 |
| 读取剪贴板 | `readClipboardText?()` | — | `string \| null` | 选做·已进契约 | 可选方法；UI 能力检测，仅导入页 Paste 按钮在用户手势内调用 |

已落码 API（`packages/contracts/src/permissions.ts` + `platform.ts`）：

```ts
type PermissionKind =
  | "camera" | "photos" | "microphone"
  | "notifications" | "faceId" | "cellularData";
type PermissionStatus =
  | "notDetermined" | "granted" | "denied"
  | "restricted" | "limited" | "unknown";
interface PermissionState {
  kind: PermissionKind;
  status: PermissionStatus;
  supported: boolean;
  canRequest: boolean;
}
type AppSettingsTarget = "app" | "notifications";

interface PlatformAdapter {
  getPermission(kind: PermissionKind): Promise<PermissionState>;
  requestPermission(kind: PermissionKind): Promise<PermissionState>;
  openAppSettings(target?: AppSettingsTarget): Promise<boolean>;
  readClipboardText?(): Promise<string | null>;
}
```

首批语义：`supported=true` 仅 `notifications`、`faceId`（iOS）、`cellularData`（iOS，恒 `unknown`）；Android 的 `faceId`/`cellularData` 为 `supported=false`；`requestPermission` 首批只对 `notifications` 有效；相机/相册/麦克风随 S6。不新增 core 命令、不改 `CONTRACT_VERSION`（4 由 S0a 决定）。`readClipboardText` 保持可选：iOS/桌面尚未接线，UI 以能力检测隐藏 Paste。

平台语义：

- iOS：只能打开本应用设置页（`UIApplication.openSettingsURLString`）；不承诺直达通知/麦克风子页，`"notifications"` 可落到应用设置页；不能程序化开关权限。
- Android：`"app"` 打开应用详情页（`ACTION_APPLICATION_DETAILS_SETTINGS` + `package:com.huaxia.keel`）；`"notifications"` 打开本应用通知设置（`ACTION_APP_NOTIFICATION_SETTINGS` + `EXTRA_APP_PACKAGE`）；minSdk 30 满足要求；不能程序化开关权限。
- macOS / Windows：打开系统设置对应面板（通知 / 隐私）；具体 URL scheme 与可达子页由各端实现确认；不能程序化开关权限。
- 网络访问没有运行时权限，不提供“网络权限设置”入口；该能力只用于通知、麦克风、相机等有运行时权限的能力。

返回前台后重查：

- 已有承载：`PlatformAdapter.subscribeAppState`（`AppState = "active" | "background"`）与 `getAppState()`；从系统设置返回并进入 `active` 时，UI 重查权限，不把 `opened: true` 当作已授权。
- 通知权限：`getNotificationPermission()` 保留为便捷方法；权限中心统一用 `getPermission("notifications")`，必要时再调 `push_status`。
- 麦克风 / 相机权限：统一用 `getPermission(kind)` 重查；实现随 S6。
- 不新增“从设置返回”专用事件：`AppState` 的 `active` 已能承载；若某平台无法区分前后台切换，按待确认处理。

### 3.11 导入短语校验

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `vault_validate_mnemonic` | `{ words: string[] }` | `{ reason: "ok" \| "wordCount" \| "wordList" \| "checksum" }` | 已实现（Rust 契约 + core + Android）；iOS/桌面待接 | 只读、无需解锁；core 复用 `Mnemonic::parse`；词数仅 12/15/18/21/24；v3 内追加不升版本，详见 [v3 草案](v3-draft.md) 2.12 |

### 3.12 关闭自毁密码

| 建议命令 | 建议请求 | 建议响应 | 状态 | 备注 |
|---|---|---|---|---|
| `vault_disable_duress` | `{ password }` | `VaultStatus` | Rust 契约 + `keel-session` 已实现；Android/iOS 壳已接线（2026-12-09） | 只接受正常密码；不动 bio wrap；v3 内追加不升版本，详见 [v3 草案](v3-draft.md) 2.14 |

## 4. 14 个 UI 事件 → 页面状态

> 媒体增量新增 2 个进度事件（`media-upload-progress`、`media-download-progress`），见 [媒体契约增量](media-v3-draft.md) 第 3 节；S0b 新增 5 个消息/关系/会话事件、2026-12-12 增补 `connection-error`、2026-12-14 增补 `ws-status`、2026-12-17 增补 `messages-expired`，见 [消息 MVP 契约](messaging-v1-draft.md) §11；2026-12-23 方案 A 扩展 `push-wake` 可选 `messageId`（事件数仍 14）。

| 事件 | payload | 页面 | UI 行为 | 后续 IPC |
|---|---|---|---|---|
| `push-wake` | `{ messageId?: string }`（无字段为 `{}`） | CH-00 / CH-02 | 显示“Checking for messages…”；不展示内容、发件人、类型、条数；无 `messageId` 仅刷新；有合法 `messageId` 仅作为本地查找提示（`message_peer_get`，解锁+门禁+列表就绪后一次消费，TTL 10 分钟，见 [push-v1-draft.md](push-v1-draft.md) §1.1a/§1.3）；`messageId` 不展示、不写日志 | `message_peer_get`（有 `messageId`）→ 窗口内结算的 `accepted` 立即直达目标会话并定位 / `blocked` 立即打开会话显示现有 blocked 提示 / 严格空 plain-object `{}`（非数组、无自有键，null 原型空对象计入；畸形/异常 fail-closed 立即回退）本地未命中按 [push-v1-draft.md](push-v1-draft.md) §1.3 在总 8s 查询窗口内退避重试（`[250,500,1000,1500,2000,2000]`ms；单次查询超时 `min(5s, 窗口剩余)`），并订阅 `message-received` 内存比对 pending `messageId` 匹配时立即重试（不延长窗口、不占退避槽），到达时 `now >= deadline` 或窗口到期后到达的任何结果（含 `accepted`/`blocked`/miss）回退 Chats 刷新 / requested、rejected、none、未知 relation、非法地址、缺字段（非精确 `{}`）、reject、throw、timeout 立即回退 Chats 刷新 / 无 `messageId` 或旧通知走 `conversation_list` / `message_list` 刷新；TTL 10 分钟不变，无新 IPC/事件/版本 |
| `bio-invalidated` | `{ code: "BIOMETRIC_KEY_INVALIDATED" }` | LK-01 / ST-04 | 强制密码解锁；提示“生物识别已失效，请重新登记”；不静默降级 | `vault_unlock`（密码）；`vault_enable_biometric` 重新登记 |
| `app-locked` | `{ reason: "manual"\|"timeout"\|"background"\|"screenLock" }` | LK-01 | 全屏硬锁；清 UI 明文；显示通用原因，不泄露内容 | `vault_unlock` / `vault_unlock_biometric` |
| `soft-locked` | `{}` | LK-02 | 生物识别软锁；清 UI 明文；不 zeroize 内存密钥；未启用生物识别时不触发 | `vault_unlock_biometric` |
| `message-received` | `{ messageId, serverSeq, unreadCount? }` | CH-02 / CH-00 | 刷新当前会话或会话列表；不展示内容 | `message_list` / `conversation_list` |
| `request-updated` | `{ pendingCount }` | CH-03 | 只刷新请求页角标（接收方） | `request_list` |
| `receipt-updated` | `{ messageId, status }` | CH-02 | 更新该条消息状态；请求方结果刷新会话列表 | `messages/status` / `conversation_list` |
| `relation-updated` | `{ blockedCount }` | ST-03 | 刷新黑名单/关系；`blockedCount` 含本地保护项 | `block_list`（缺省联网校准/`{localOnly:true}` 本地优先） / `conversation_list` |
| `session-updated` | `{ loggedIn, accessExpiresAt? }` | 全局 | 登录态变化（登出、4409、token 过期） | `session_status` |
| `connection-error` | `{ closeCode, at }` | 全局 / CH-00 | 4400 停连（会话与本地数据保留、不自动重连）；提示可重试 | `session_status` |

事件约束：

- 事件 payload 不得包含消息内容、发件人、完整地址、token、密钥；`push-wake.messageId` 仅作本地查找提示，不展示、不写日志。
- `push-wake` 不能直接携带新消息；必须由 UI 主动拉取/经 `message_peer_get` 本地确认。
- `message-received` / `request-updated` / `receipt-updated` / `relation-updated` / `session-updated` / `connection-error` / `push-wake` 只带 id、状态、计数、`serverSeq`、关闭码或时间，UI 收到后必须用命令重取；事件是唤醒信号，不是权威数据源。
- `app-locked` / `soft-locked` 是锁状态的唯一事件来源；UI 不自行合成。
- `bio-invalidated` 不是锁事件；是否同时触发硬锁由 `VaultStatus` 与产品策略决定（待确认）。

## 5. 契约影响与建议顺序

### 5.1 影响

- S0a（2026-12-09）已改 `crates/keel-contracts` 与 `packages/contracts`（消息 MVP 18 命令、`FORBIDDEN`、版本 4）；其余切片按版本逐步追加。
- 新增命令需要：Rust DTO + 命令常量、TS DTO + 常量、`contract_dump`、`check-contracts.mjs`、67 / N 的目录校验。
- 当前 `check:contracts` 只比较目录清单，不校验 DTO 字段与命令映射；新增命令前应先补 payload 校验（见提交前复审 M2）。
- 平台能力（媒体选择器、StoreKit 管理页、系统通知权限、打开本应用设置页）不应塞进 `CoreClient`；优先走 `PlatformAdapter`。

### 5.2 建议优先级

| 优先级 | 命令组 | 理由 |
|---|---|---|
| P0 | `conversations_list`、`messages_list`、`message_send`、`messages_ack` | 没有这些就没有可用的聊天闭环 |
| P0 | `requests_list/accept/reject`、`report_submit`、`block_add/remove/list` | 审核与防骚扰闭环 |
| P0 | `account_delete`、`account_delete_status`、`account_delete_unlock` | App Store 5.1.1(v)；两阶段删除、状态轮询（2026-12-21 v10）与删除恢复锁定态防 duress 误擦解锁（2026-12-23 v12） |
| P1 | `membership_status`、`membership_submit_appstore`、`membership_purchase` | 会员与审核付费墙 |
| P1 | `profile_get/set`、`peer_profile_get`、`contact_note_set` | 设置资料页、联系人展示与本地备注 |
| P1 | `account_get` | 只保留会员/推送/未读聚合；资料已独立为 `profile_*` |
| P1 | `PlatformAdapter.openAppSettings` | 通知/麦克风权限被拒后的恢复路径 |
| P1 | `directory_lookup`、`message_retry` | 添加联系人与离线体验；延迟揭示由 v16 `message_reveal` 承载（`message_decrypt` 不采用） |
| P2 | 媒体组（契约已冻结）、`conversation_mark_read` | 阶段一后续；字段表见 [媒体契约增量](media-v3-draft.md) |
| 待架构确认 | `membership_manage`、`media_pick` | 可能属于平台层 |

## 6. 待确认

| 编号 | 事项 | 影响 |
|---|---|---|
| I1 | `requests_list` 是否并入 `conversations_list` | 决定首屏一次调用还是两次 |
| I2 | `conversation_get` 是否必要 | 列表已带摘要时可省略 |
| I3 | 图案移除后 `vault_verify_pattern` 的废弃方式 | 已定（2026-12-07）：v3 直接删除三条图案命令与 DTO（D11）；软锁改用 `vault_unlock_biometric` |
| I4 | 删除账号是否允许离线排队 | 已定（2026-12-21 更新）：仅显式 `deleteServer=false` 允许离线只清本地；`deleteServer=true` 离线/网络门关闭返回 `NETWORK`，不擦本地、不静默降级；删服务端必须联网并先签名（最早 2026-12-07 口径已被取代） |
| I5 | `membership_manage` / `media_pick` 是否进 CoreClient | 架构分层 |
| I6 | 媒体下载进度用事件还是 channel | 已定：两个进度事件；取消新增 `media_cancel`（2026-12-07） |
| I7 | 通知预览/声音是否扩展 `settings_update` | 避免命令膨胀；语言不在此列，走 `core_init.locale` |
| I8 | 举报状态是否可查询 | 已关闭（2026-12-18 用户拍板不做）；维持回执口径，`report_status` 不实现 |
| I9 | `message_send` 是否统一承载文字与媒体 | 已定（2026-12-11）：统一承载，`kind:"text"\|"media"`；媒体变体见消息契约 §6.2 |
| I10 | ack 与已读是否合并 | 影响未读数与隐私 |
| I11 | 昵称是否同步给联系人 | 已定（2026-12-14）：昵称随消息加密内层携带、服务端不可读不存储，对端收到消息后才可见 |
| I12 | 昵称/头像的分发方式与头像格式/大小 | 已定（2026-12-14）：头像只能从预置池（96 表情 + 48 风景，`AVATAR_POOL_SIZE = 144`）选择，不支持上传；默认头像由内核按地址哈希派生 |
| I13 | `openAppSettings` 是否只做 `PlatformAdapter` 能力，还是需要 core 包装命令 | 已定（2026-12-09）：只做 `PlatformAdapter` 能力；权限读取/请求同层，不进 `CoreClient` |
| I14 | 媒体契约增量的开放问题 | 已关闭（2026-12-07）：取消 `media_cancel`、中继只暴露 `kind=media` + 密文大小、ack/tombstone 按增量文档；媒体契约已冻结 |

## 7. 交付状态

| 产出 | 状态 | 说明 |
|---|---|---|
| 本文档（IPC 矩阵） | 建议 / 待确认 | S0a/P0 切片已进契约，其余仍为盘点 |
| 现有命令盘点 | 已完成（文档） | 当前 TS 契约 67 条（v2 为 22 条，D11 删除 3 条；媒体 4、导入校验 1、关闭自毁 1、消息 MVP 18、缓存 2、举报/删除 2、资料 4、会员 3、安全预览 2、地址校验 1、账号删除状态查询 1、推送点击路由 `message_peer_get` 1、删除恢复解锁 `account_delete_unlock` 1 为新增；v13 不增命令；v14 删除 `vault_export_wallet_key` 1 条，67→66；v15 举报简化不增删命令，仍 66；2026-12-26 v16 延迟解密新增 `message_reveal` 1 条，66→67） |
| 图案命令删除 | 已实现（2026-12-07） | D11：命令与 DTO 已从 Rust/TS 双向契约删除，`CONTRACT_VERSION` 已升 3 |
| 资料命令（昵称/头像/备注） | 已进契约（2026-12-14） | D12 修订：昵称随加密内层、头像预置池、备注仅本机；4 条命令已落 Rust/TS，内核与双端待接 |
| 地址校验命令 | 已进契约（2026-12-16） | `address_validate` 已落 Rust/TS 契约、内核与 iOS 壳；Android 壳与 UI 待接；契约升 7、命令数 60 |
| 缺失命令建议 | 待确认 | 命名与 DTO 均为提案 |
| 系统设置页提案 | 已进契约（2026-12-09） | 只改平台能力文档；未改 contracts |
| `message_decrypt` 撤回 | 不采用（已定） | 2026-12-26 v16 延迟解密由单条 `message_reveal` 承载揭示；原 `message_decrypt` 提案未进契约、不实现（见 §1.6） |
| 媒体契约增量 | 已冻结并已进契约（2026-12-07） | 见 [媒体契约增量](media-v3-draft.md)；4 命令 + 2 事件已落 Rust/TS；core/服务端未实现 |
| 导入短语校验 | 已实现（2026-12-07） | v3 内追加、不升版本；Rust/TS 契约 + core + Android UI 已实现；iOS/桌面壳待接 |
| 事件映射 | 已实现（2026-12-07） | v2 的 4 个事件不变，新增 2 个媒体进度事件、5 个 S0b 消息事件、1 个 `connection-error`、1 个 `ws-status` 与 1 个 `messages-expired`，共 14 个（见 [媒体契约增量](media-v3-draft.md) 第 3 节与 [消息 MVP 契约](messaging-v1-draft.md) §11）；2026-12-23 方案 A 扩展 `push-wake` 可选 `messageId`（事件数仍 14）；v16 延迟解密不新增事件（仍 14） |
| contracts 修改 | 媒体与 S0a/S0b 已落（2026-12-09） | 媒体切片 4 命令/2 事件/5 错误码；S0a 18 命令、`FORBIDDEN`、版本 4、消息 DTO；S0b 5 事件、WS 帧类型与固定向量，事件 6→11、命令 43、错误码 21、版本 4 不变；媒体 core/服务端未实现，消息 MVP 客户端 core 未实现、服务端 S1 已实现，WS 帧/连接登记/限流/回执账本/首帧 auth/error 帧归 S1b（2026-12-09） |
