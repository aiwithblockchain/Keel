# 推送契约增量（D31 草案）

> 状态：**草案（2026-12-18，D31；未冻结）**。供 P0/P1/P2 并行实施对账，评审后冻结。2026-12-23 方案 A 推送点击直达设计已冻结，增量已并入本草案待双评审；2026-12-24 iOS 角标 NSE/App Group 口径已冻结并并入（§3.1a）。
> 2026-12-18 评审修订（david：修改后 PASS）：已纳入 M1–M7 / S1–S6——门关不询问权限也不平台注册、关闭显式调用 `PushRegistrar::set_enabled(false)`、`current_token` 语义同步改 trait 注释与两端实现、token 刷新/本地擦除条件、删号 worker 末尾补扫、待接受请求推送、离线残留已知风险、FCM 结构化错误码与重试预算、`SessionEnv` 无默认实现及实现清单。
> 2026-12-18 补充（david 最终确认 §8①）：`resolveLatestAccessToken` 方案可行、`AccessContext` 无需改动；同设备 refresh 后旧 access 在下次同步前可能 401 属预期，客户端刷新一次重试/下次触发点重试、不误登出；两语句实现的极小并发竞态非阻断、可接受，单条 SQL 自带子查询亦可接受。
> 2026-12-18 用户口径变更（覆盖原批准点④）：推送 **App 级意图默认开启**（新装/新 vault 默认 `true`）；**首次使用时强推荐提示**并在合适时机请求系统通知权限（引导完成/首次登录进入可交互主界面且门开后展示强推荐说明层，用户点按主按钮才调用 `push_set_enabled(true)` 触发系统权限框；不在引导过程中或冷启动瞬间弹框），用户关闭应用级开关或被系统拒绝后按频控再次提示；原「初始 `enabled=false`，Turn on 后授权才注册」作废。系统权限提示/重提示属 UI/壳层，core 不自动弹框；详见 §1.1/§1.3/§1.5/§1.6/§7。**2026-12-23 覆盖**：新建/导入身份首次进入 Chats 的统一检查 `notify` 直接自动触发系统通知框，不再要求先展示强推荐层；强推荐层保留为无 pending 引导标记时的运行期/兜底提示（§1.6）。
> 2026-12-18 强推荐补充：首次提示形式由非模态说明卡升级为首次使用时**强推荐提示**（模态/底部弹层/全屏说明，含主按钮「开启通知」/次按钮「暂不开启」）；强推荐每安装仅首次进入主界面展示一次（不顺延到每次启动）；次按钮/被拒后按冷却期转为非阻塞弱提示与 Settings 常驻入口；不新增 IPC/字段，频控状态 UI 本地保存（§1.6/§7#11）。（2026-12-23：首次提示主路径已改为统一检查 `notify` 自动系统框；强推荐层作为运行期/兜底保留，见 §1.6。）
> 2026-12-18 david 复核回填（对 387 行版：修改后 PASS；M1–M3/S1–S3 合并入本版）：M1 首次强推荐次按钮计入忽略次数并启动冷却、弱提示入口共用冷却/计数、每前台会话至多 1 条、累计忽略 2 次后仅 Settings；M2 `token_available` 统一口径（新装/未曾注册通常 false，权限丢失但 OS token 仍在可为 true 供注销）；M3 拒权后平台分支（iOS 不得再次 `requestAuthorization`；Android 13+ 仅用户主动点按且系统仍允许时由平台请求一次，仍拒返 `NOTIFICATION_DENIED`、不注册、不翻转意图）；S1 更新 §1.2 现状段/行号与 `SessionEnv` 12 处（2 壳+10 夹具）、`i18n.ts:951`；S2 读取异常失败关闭保持 `false`/Disabled；S3 门关未发注销并入登出已知残留。详见 §1.1/§1.2/§1.3/§1.5/§1.6/§7。
> 2026-12-18 david 复核 407 行版后补漏（§1.6/§7 强推荐通过、M1 闭环；终稿合并）：M4 §1.7 P0 明确 duress/自毁断网擦除例外（不发起服务端注销/请求、不弹权限框、不注册）；§1.6 用户显式关闭补「每次前台会话至多 1 条」并在 §7#11 补「忽略 2 次后停止」；§1.1 表意补「Unset/Enabled 不因拒权改为 false；Disabled 不因拒权改为 true」，迁移口径写明当前未发布开发构建遗留 false 一律迁移 Unset、发布后仅显式 Disabled 保持。详见 §1.1/§1.6/§1.7/§7。
> 2026-12-18 Android PM 对齐补充：`enabled` 持久化三态（**Unset=默认 true / Enabled / Disabled**）；自动同步路径绝不弹权限框、不请求 OS 权限；系统 Denied 不静默改写用户意图（`reconcile_push_foreground` 等壳逻辑不得自动置 false）；本地擦除/duress/残留清理一律**清 key 回 Unset**（不是写 false）；`push_set_enabled(true)` 的权限请求/获准后注册语义与幂等/门控边界见 §1.1/§1.4/§1.7。
> 基线（2026-12-18 当时快照）：`CONTRACT_VERSION = 9` 不变；推送本增量当时不新增 IPC 命令（当时命令数 60）、不改 `Settings` 字段、不改 `PushState` 结构；`push_status` / `push_set_enabled` 与事件 `push-wake` 已存在于契约（`docs/contract/ipc-matrix.md:47-48,388`、`crates/keel-contracts/src/commands.rs:24-25`、`crates/keel-contracts/src/push.rs:14-24`）。**当前基线（2026-12-25，方案 A + v12 + 拉黑/解除 v13 + v14 删除导出钱包私钥落盘后）为 `CONTRACT_VERSION = 14` / 66 条命令 / 14 个 UI 事件 / 24 个错误码**（v10 增 `account_delete_status`；v11 增只读 `message_peer_get`，供推送点击按消息 ID 反查 peer；v12 增 `account_delete_unlock`，属账号删除恢复锁定态解锁，与推送无关；v13 增 `blocked`/`BLOCKED`，属拉黑/解除，与推送无关；v14 删除 `vault_export_wallet_key` 后命令 67→66，与推送无关）；`push-wake` 仍为可选 `{ messageId?: string }`；账号删除口径以 [account-report-v1-draft.md](account-report-v1-draft.md) 为准。
> 2026-12-23 方案 A 推送点击直达（设计稿 `_meta/push-deeplink-design-20261223.md` 已冻结，主 PM 裁决）：payload 仅新增随机消息 ID `mid`（22 字符 base64url，来自现有 `header.id`）；扩展 `push-wake` 可选 `messageId`；新增只读 IPC `message_peer_get`；界面在解锁且门禁通过、列表就绪后直达 `accepted`/`blocked` 会话，否则回退 Chats 并刷新；旧通知无 `mid` 只刷新；该方案 A 增量不新增 peer/发件人/内容/类型/条数/会话 ID/thread-id/collapse-id/badge，当时也不含 mutable-content（2026-12-24 按本行末 NSE 增量覆盖）。**2026-12-23 点击有界重试增量**：`message_peer_get` 精确返回 `{}`（本地未命中）时改为在查询总 8s 窗口内退避重试（`[250,500,1000,1500,2000,2000]`ms，单次查询超时 `min(5s, 窗口剩余)`），并订阅既有 `message-received` 仅在内存比对 pending `messageId` 匹配时立即重试（不延长窗口、不占退避槽）；`accepted` 立即直达会话并定位，`blocked` 立即打开会话显示现有 blocked 提示（均限窗口内结算；到达时已到 `now >= deadline` 的结果一律回退）；仅严格空 plain-object `{}`（非数组、无自有键，null 原型空对象计入；畸形/异常 fail-closed 立即回退）为唯一可重试 miss；窗口到期或到期后到达的任何结果（含 `accepted`/`blocked`/miss）回退 Chats 根并刷新；其余非 `{}` 回复/非法形状/失败/超时立即回退；TTL 10 分钟不变，无新 IPC/事件/版本。**2026-12-24 iOS 角标 NSE 增量（Nova 设计已冻结）**：APNs 通用 alert 仅携带规范 22 字符 `mid` 时 `aps` 允许且必须 `mutable-content: 1`；无/非法 `mid` 保持旧 payload、禁止 `mutable-content`；`aps.badge`/thread-id/内容/peer/条数/会话 ID/按会话 collapse-id 仍禁止；FCM/Android 不变；无新增对外契约/IPC 命令、UI 事件、错误码、服务端端点或 D1 schema/迁移，不改 `CONTRACT_VERSION`；iOS 壳内部新增 App Group entitlement、NSE target、本地账本 schema、账本 FFI 与内部 WK 消息（均非对外契约）。详见 §3.1a。
> 依据：D31 设计口径（2026-12-18 主 PM 批复并经用户更新④）：① Android GMS 守卫仅放行 `firebase-messaging` 且保留扫码零 GMS 审计；② 去 `Badge`，补 `aps-environment`/`UIBackgroundModes`（2026-12-24 覆盖：iOS 本地角标由 NSE 账本 + 前台权威实现，APNs/FCM payload 仍无 `badge`，见 §3.1a）；③ iOS 原生 `AppDelegate`/`UNUserNotificationCenter` 薄桥 P1 先 spike；④ 推送 App 级意图默认开启；**首次提示以 2026-12-23 统一检查口径为准**：创建/导入身份后首次进入 Chats 的统一检查 `notify` 在权限未询问且可请求时直接自动触发系统通知权限框，不要求先展示强推荐层；强推荐层/弱提示保留为无 pending 引导标记的运行期提示（2026-12-18 旧「首次必须强推荐先行」描述已被 §1.6 覆盖；用户覆盖原 `enabled=false`）；提示/重提示策略见 §1.6；⑤ 关闭 pending 重试 + 登出 best-effort 注销 + 新登录/删号兜底；P3（Preview/Sound）首期不做；D31 本身不新增 IPC 命令（当时 `CONTRACT_VERSION = 9`；2026-12-23 v11 新增的 `message_peer_get` 属方案 A 点击直达增量）、迁移编号 `0017`。
> 相关：[技术要求 2.7](../tech/requirements.md)（§2.7）、[产品需求 5.3](../product/requirements.md)、[IPC 矩阵](ipc-matrix.md)、[消息 MVP 契约](messaging-v1-draft.md)、[APNs POC](../../poc/apns-workers/README.md)、[部署说明](../../server/DEPLOYMENT.md)。
> 命名：命令 `snake_case`；JSON 字段 `camelCase`；服务端错误码小写蛇形；UI 事件 `kebab-case`。

## 0. 范围与不变量

本文定义 D31 推送第一版（P0–P2）的契约增量：

- 客户端 ↔ 内核：既有 `push_status` / `push_set_enabled` 的语义、内部 token 通道、注册/注销生命周期、网络门顺序。
- 客户端内核 ↔ 服务端：`POST /v1/devices/push`、D1 迁移 `0017_push_tokens.sql`、设备 token 生命周期。
- 服务端 → APNs / FCM：通用 payload 快照、失效清理、凭据命名、日志脱敏、staging/生产隔离。

不变量 / 明确不做：

- **payload 不携带内容/关系**：允许可选随机消息 ID `mid`（见 §3.1/§3.2，22 字符 base64url，来自现有消息 `header.id`）；除此之外无消息内容、无发件人/peer、无类型、无条数、无会话 ID；仅协议版本、通用唤醒/通用通知文案与可选 `mid`。
- **APNs/FCM payload 不设 `aps.badge`/badge**（服务端与 payload 不携带条数；条数只在设备端由 iOS 本地 NSE 账本/前台权威计算，见 §3.1a）；**不设按会话的 `apns-collapse-id`**（会话标识泄露；首版直接省略，若需合并只允许固定通用常量）；不设 `thread-id`/FCM `tag`/`collapse_key`/`channel_id`。
- iOS 已引入 Notification Service Extension（NSE）与 App Group 本地角标账本（2026-12-24 冻结，见 §3.1a）：仅当 APNs 通用 alert 携带规范 22 字符 `mid` 时，`aps.mutable-content: 1` **允许且必须**；无/非法 `mid` 保持旧 payload，**禁止 `mutable-content`**（不触发 NSE，NSE 对缺失/非法 `mid` fail-close）；`aps.badge`/`thread-id`/内容/peer/条数/会话 ID/按会话 collapse-id 仍禁止；FCM/Android 不变；无新增对外契约/IPC 命令、UI 事件、错误码、服务端端点或 D1 schema/迁移，不改 `CONTRACT_VERSION`；iOS 壳内部新增 App Group entitlement、NSE target、本地账本 schema、账本 FFI 与内部 WK 消息（见 §3.1a）。
- **D31 推送端点不新增 IPC 命令；方案 A 推送点击直达仅新增只读 IPC `message_peer_get`**（本地 `message id → peer/relation`，不联网、不解密，见 §1.1a/§2.3）；token 原文不经过 JS、不进事件、不进日志、不出现在任何错误信息/证据中。
- **网络门优先**：每次 `/v1/devices/push` 出站前先 `NetworkGate::require_enabled`；门关闭时既不调用平台推送注册（`registerForRemoteNotifications` / FCM 注册），也不注册、不重注册服务端 token（gate first, register second；`crates/keel-session/src/network.rs:34-36`）。
- **默认开启但受权限/门控约束**：App 级持久化意图为三态——Unset（键缺失，默认解析为 `true`）/ Enabled / Disabled；新装/新 vault 为 Unset→`true`。OS 权限未决定或被拒时 `PushState.enabled` 仍为 `true`，`permission=undetermined|denied`；`token_available` 在新装/未曾注册设备通常为 `false`，若权限丢失但 OS 仍保留已签发 token（供注销）可为 `true`；均不注册、不发 HTTP；系统权限提示只在已解锁、门开、离开引导期后的合适时机经 `push_set_enabled(true)` 触发（§1.6）。**2026-12-23 统一检查口径**：新建/导入身份后首次进入可交互 Chats 的统一检查 `notify` 在通知权限未询问且可请求时直接自动触发系统通知权限框（不先展示应用内强推荐层）；强推荐层/弱提示保留为无 pending 引导标记时的运行期提示，规则见 §1.6。自动同步/登录/门开/前台/token 刷新路径绝不弹权限框、不请求 OS 权限。
- **用户显式关闭优先**：`push_set_enabled(false)` 持久化 `enabled=false` 并注销；core 不自动改回 `true`；重提示只能由 UI 在频控内以可忽略入口/设置页邀请，绝不自动改状态或静默注册。
- **不设应用级 Preview / Sound 开关**（P3 首期不做）：使用系统默认提示音/默认通知渠道；`preview` 仍需在 NSE 基础上新增每设备通知公钥、信封加密预览块及新契约/密钥管理/安全评审，属第二阶段；本批 NSE 仅用于本地角标账本（§3.1a），不做内容预览。
- 凭据、`.p8` 私钥、FCM 私钥只经 `wrangler secret put` 保存，不进代码仓库、日志、聊天/证据；staging 与 production 凭据/环境不混用。

## 1. 客户端 IPC 与内核语义

### 1.1 既有命令（不新增命令）

| 命令 | 入参 | 出参 | 错误码 | 备注 |
|---|---|---|---|---|
| `push_status` | `{}` | `PushState` | 无（只读平台状态） | 不触发网络；可在锁屏/引导期调用（`core_init` 聚合响应也含同一 `PushState`） |
| `push_set_enabled` | `{ "enabled": boolean }` | `PushState`（成功） | `NOTIFICATION_DENIED`、`PUSH_UNAVAILABLE`、`VAULT_LOCKED`、`NETWORK`（仅 `enabled=true` 且门关）、`INVALID_INPUT`、`INTERNAL` | `enabled=true`：须已解锁且门开；门关立即返 `NETWORK`，不弹权限框、不调平台注册、不发 HTTP、不改状态。门开时调平台 ensure：权限未决定则请求系统权限，获准才注册；拒权返 `NOTIFICATION_DENIED`，**不翻转 App 级意图：Unset/Enabled 不因拒权改为 `false`；Disabled 不因拒权改为 `true`**——Unset/Enabled 保持 `enabled=true`（`permission=denied`；`token_available` 新装/未曾注册通常 `false`，权限丢失但 OS token 仍在可为 `true` 供注销）；从 Disabled 显式开启被拒则保持 `enabled=false`；获准后 Disabled→Enabled。拒权后平台分支：iOS 不得再次 `requestAuthorization`；Android 13+ 仅用户主动点按（冷却后）且系统仍允许时由平台请求一次，仍拒返 `NOTIFICATION_DENIED`、不注册、不翻转意图。`enabled=false`：不要求网络，调平台 `set_enabled(false)` 持久化 Disabled，然后 best-effort 注销/记 pending |

`PushState`（`crates/keel-contracts/src/push.rs:14-24` / `packages/contracts/src/push.ts:7-15`）字段语义冻结：

| 字段 | 语义 |
|---|---|
| `enabled` | 用户的 App 级推送意图（解析后的布尔值）；平台持久化须区分**三态**：Unset（键缺失，解析为 `true`）/ Enabled（`true`）/ Disabled（`false`）。**新装/新 vault/本地擦除后为 Unset→`true`**；只有用户显式 `push_set_enabled(false)` 才写 Disabled 并保持；OS 权限未决定/被拒**不改变**意图（仍为 `true`）；本地擦除/duress/残留清理清除 key 回 Unset（见 §1.3/§1.7）。`SessionEnv::push_state()` 的数据源是壳 `PushRegistrar::status()`，core 无独立写 `PushState` 的 API |
| `permission` | OS 通知权限枚举 `granted \| denied \| undetermined`（非 `_` 扩展值不得发给 JS）；`push_status`/`status()` 只读取，不触发系统弹框 |
| `token_available` | OS 是否已签发可用的推送令牌（APNs/FCM）；与 `enabled` 独立。**新装/未曾注册设备通常为 `false`**；曾经授权取得 OS token 后，即使 App 级 `enabled=false` 或权限丢失/被拒（OS 仍保留 token）也可为 `true`，供关闭/权限丢失后的注销使用（见 §1.2/§1.3）；不因 `permission=denied` 而无条件为 `false` |

行为：

- `push_set_enabled(true)`（既是开启动作，也是默认开启状态下的「ensure / 请求权限」动作，幂等，可在 UI 合适时机调用）：
  1. 必须已解锁，否则 `VAULT_LOCKED`；不修改状态、不弹系统框。
  2. 网络门必须已开启；门关闭时立即返回 `NETWORK`，**不持久化/改变意图、不请求系统权限、不调用任何平台注册（APNs/FCM）、不发 `/v1/devices/push`**。门打开后由用户再次操作，或由壳在满足条件时按 §1.4 同步。
  3. 调平台 `PushRegistrar::set_enabled(true)`：
     - 若 OS 权限为 `undetermined`：请求系统通知权限（仅门开时调用；系统框由 OS 展示，Android 13+ 发起 `POST_NOTIFICATIONS`）；获准后开始向 APNs/FCM 注册；若权限已 `granted`：确保 OS 注册。
     - 意图三态：当前为 Unset/Enabled（用户未明确关闭）→ 保持解析 `true`；当前为 Disabled（用户显式关闭）→ **仅在获得 OS 权限授予后写入 Enabled(true)**（保留“权限未授时请求权限、获准后置 true”的语义）；未授予/被拒时保持 Disabled。
     - 权限为 `denied` 的平台分支（严禁自动/后台重试）：**iOS 拒绝后不得再次调用 `requestAuthorization`/期待系统弹框**，不注册并返回 `NOTIFICATION_DENIED`，仅由 UI 引导 Open Settings；**Android 13+** 仅当用户在前台主动调用 `push_set_enabled(true)`（UI 频控保证冷却 ≥7 天）且系统仍允许再次请求时，由平台发起一次系统权限请求；若仍未授权 → `NOTIFICATION_DENIED`、不注册、不翻转意图；系统永久拒绝/不再允许弹框时只保留 Open Settings。
     - 若权限为 `denied`（或本次系统提示被拒）→ **不注册**，返回 `NOTIFICATION_DENIED`。用户未明确关闭（Unset/Enabled）时 `enabled` 保持 `true`、`permission=denied`（OS token 若仍在则 `token_available` 可为 `true` 供注销；新装/未曾注册通常 `false`；OS 拒绝不是用户关闭应用级开关）；从 Disabled 发起显式开启被拒则保持 `enabled=false`。
  4. 权限获准/已授权返回 `PushState`（OS token 可能尚未签发，`token_available=false` 合法）；随后由 §1.4 的同步触发点完成服务端注册。调用方遇到 `NOTIFICATION_DENIED` 不应把默认开启用户的 `enabled` 改成 `false`，应引导系统设置（§1.6；Android 13+ 可按频控由用户主动再次点按触发一次系统请求）。
  5. 无 GMS/平台不支持 → 返回 `PUSH_UNAVAILABLE`，不注册；意图不变（默认 `true` 也不会产生网络/平台请求）。
  6. 门关闭期间不得调用 `registerForRemoteNotifications`/FCM 注册；若命令执行过程中门转为关闭，按 `network.rs` 约定中止在途 HTTP，不再发出新请求，待解锁+门开后再同步。
- `push_set_enabled(false)`：
  1. 必须已解锁，否则 `VAULT_LOCKED`。
  2. 显式调用平台 `PushRegistrar::set_enabled(false)`：由平台持久化 `enabled=false`（并停止新的 OS 注册/唤醒）；**不撤销 OS 通知权限、不清除 OS token**，`current_token()` 仍可返回 OS token 供注销使用；本地从此不再发起注册、不再因推送唤醒；默认开启策略不覆盖显式关闭。
  3. 若可取得当前 token（见 §1.2）且网络门已开：best-effort 调 `/v1/devices/push {enabled:false}`；失败或门关则持久化非敏感 `pending_unregister=true`，在 §1.4 触发点重试，直到服务端返回成功或 token 不可得。
  4. 返回 `PushState.enabled=false`；不因注销网络失败而回滚本地关闭。
- 默认值/持久化规则：
  - 平台持久化必须实现三态（或等价表示）：键缺失/未设置=Unset（`status().enabled=true`）；用户显式开启=Enabled（`true`）；用户显式关闭=Disabled（`false`）。现有仅存 bool/内存 `AtomicBool` 的实现必须改：缺省为 `true`，只有用户关闭才为 `false`；**迁移口径（当前未发布）**：开发构建遗留的 `false` 无法证明为用户显式操作，一律迁移为 Unset（默认 `true`）；发布后仅用户显式调用 `push_set_enabled(false)` 写入的 Disabled 才保持 `false`。**读取失败语义**：只有「键缺失」才按 Unset→`true`；存储读取异常/损坏必须失败关闭（`status().enabled=false`，不注册、不弹框、发送前 gate 仍生效），不得把读取异常当作 Unset 默认 `true`，也不得用异常路径覆盖已持久化的显式 Disabled。
  - 新装、新 vault、本地擦除、duress/自毁及残留清理后：**清除 intent key 回到 Unset**（解析 `true`），清 `pending_unregister=false`，不是写 Disabled，也不是写死 Enabled；不撤销 OS 权限、不清 OS token。
  - `push_status`/`core_init`/`status()`/`current_token()` 绝不弹系统权限框、绝不触发平台注册或网络请求。
  - 自动路径（登录、门开、前台、token 刷新、sync）不弹权限框；默认 Unset/Enabled 不绕过 §1.4 的 `permission=granted && token_available && 已登录 && 门开` 条件。
  - `push_set_enabled(true)` 是唯一允许请求 OS 通知权限的入口；幂等，重复调用/并发调用按命令串行化合并，不重复弹系统框；用户显式 `push_set_enabled(false)` 一旦落盘优先于任何在途权限提示结果（迟到的授权/拒绝回调不得把意图改回 true 或重新注册）。
- `push_set_enabled`、网络门切换与前台/登录同步须在同一命令串行上下文中执行，避免竞态下在门关闭后发出注册请求；平台持久化状态是 `PushState` 唯一真源。

### 1.1a 方案 A 只读路由命令 `message_peer_get`（v11）

推送点击到达后，UI 仅持有消息随机 ID，需按本地有效消息行反查会话与关系；现有 `conversation_list`/`message_list` 无此能力。新增一条只读 IPC（不联网、不解密、不返回消息内容/时间/类型）：

| 项 | 定义 |
|---|---|
| 命令 | `message_peer_get`（TS `COMMANDS.messagePeerGet`；Rust `MESSAGE_PEER_GET`） |
| 入参 | `{ "messageId": string }`，须为规范 22 字符 base64url（`^[A-Za-z0-9_-]{22}$`）；格式非法返回 `INVALID_INPUT` |
| 出参 | `MessagePeerGetResponse { "address"?: string, "relation"?: Relation }`；两字段同时存在或同时省略；`address` 为 canonical 小写 peer；`relation ∈ none\|requested\|accepted\|rejected\|blocked` |
| 前置条件 | 必须已解锁/已登录；复用 `messaging()` 与既有命令 guard（未解锁/会话失效按既有错误返回） |
| 有效行 | `deleted_at IS NULL AND (expire_at IS NULL OR expire_at > now)`；已删除/过期/墓碑/不存在或账号不匹配（空库/他账号）返回 `{}`（省略两字段） |
| 隐私边界 | 只返回 `address` + 当前 `relation`；不返回消息文本、时间、类型、信封、peer 名称或任何其它字段；不写日志、不进入事件 |
| 契约计数 | 方案 A 当时 `CONTRACT_VERSION = 11`、`COMMANDS = 66`；当前基线 v14 / 66（v12 增 `account_delete_unlock`、v13 增 `blocked`/`BLOCKED`、v14 删除 `vault_export_wallet_key` 67→66，均不属推送命令）；UI 事件仍 14、错误码 24；服务端/D1/HTTP 无新增 |

- UI 路由口径：窗口内结算的 `relation = accepted` 打开会话并定位该消息；`relation = blocked` 打开会话显示现有 blocked 提示（到达时 `now >= deadline` 的结果一律回退）；`requested/rejected/none` 或错误一律回退 Chats 根列表并刷新（例外：`message_peer_get` 严格空 plain-object `{}` 的本地未命中按 §1.3 在查询总 8s 窗口内做有界重试，窗口到期仍 miss 才回退；其余非法/失败结果立即回退）。命令本身不修改任何状态、不自动接受请求、不触发网络。

### 1.2 内部 token 通道（非 IPC、不经过 JS）

- `keel-platform` 的 `PushRegistrar` 维持三方法（当前树 `crates/keel-platform/src/push.rs:81-107`，以 `rg` 为准）：`status()`、`current_token()`、`set_enabled(enabled)`。**trait 注释已按新语义更新，两端平台实现/测试须保持一致**：
  - `current_token()` 语义：返回 OS 已签发的 token，即使 App 级 `enabled=false` 也可返回（供关闭后注销重试）；即使 OS 权限未授予/被拒绝，只要 OS 曾签发 token 也可返回用于注销；仅当 OS 无 token、平台不支持或无可用 token 时返回 `None`（否则关闭/系统拒绝后注销永远无法取得 token）。
  - `status()` 语义：不提示、不注册、不联网地读取三态与 OS 权限。读取三态持久化——仅键缺失（Unset）与 Enabled 返回 `enabled=true`，Disabled（用户显式关闭）返回 `false`；**存储读取异常/损坏失败关闭返回 `enabled=false`（不按 Unset→`true`，不覆盖显式 Disabled、不注册、不弹框）**；`token_available` 反映 OS 是否已有 token（新装/未曾注册通常 `false`；曾获 token 后权限丢失或 `enabled=false` 时仍可为 `true` 供注销）。`set_enabled(true)` 是唯一允许触发 OS 通知权限请求/自动平台注册的入口（须已由 core 校验解锁+门开；权限未授时请求，获准后从 Disabled 置 Enabled/写显式 true；Unset/Enabled 保持 true；**权限为 `denied` 时 iOS 不得再次请求，Android 13+ 仅用户主动点按且系统仍允许时由平台请求一次，仍拒返 `NOTIFICATION_DENIED`、不注册、不翻转意图**）；`set_enabled(false)` 仅写 Disabled（不撤销 OS 权限/不清 token）；清除 key（Unset）另由重置/擦除路径提供（见 §1.3/§1.7）。无 prompt 副作用属于 `status()`/`current_token()`/core 同步路径的硬约束。
  - `PushToken` 的 Debug 只显示长度、Drop 清零不变。
- **实施范围说明**（当前树现状，行号随并行提交可能变化，以 `rg` 复核为准）：iOS `PushRegistrar` 三方法仍为桩（`crates/keel-platform-ios/src/lib.rs:368-386`）、`IosSessionEnv::push_state` 硬编码（`client/ios/src-tauri/src/session_env.rs:55-61`）、iOS core 未接 `push_status`/`push_set_enabled` 命令；Android `PushRegistrar` 已实现在 `client/android/src-tauri/src/platform/android/mod.rs:480` 起（`load_push_enabled` 缺省 `true`、`reset_push_intent`/`clear_push_enabled` 清 key 回 Unset、`current_token` P1 仍返回 `None`、权限请求为 P0 实现），`set_push_enabled` 已过解锁+网络门校验（`client/android/src-tauri/src/core.rs:2069-2094`），`reconcile_push_foreground` 已改为只调内核同步、不写 Disabled（`core.rs:4034-4050`）；`crates/keel-platform/src/push.rs:81-107` 的 trait 注释与 Android impl 注释已按新语义更新。剩余 P0/P1 须按本契约收敛：iOS 壳接线与平台真实实现；Android 三态/读取异常失败关闭（当前 `load_push_enabled().unwrap_or(true)` 与 `request_push_permission_blocking` 先 `store_push_enabled(true)` 再请求权限的行为须按 §1.1 步骤 3/§1.2 改为读取异常 `false`、Disabled 仅在获准后写 Enabled、iOS/Android 拒权平台分支）、FCM token/权限真实化与两端测试。以上不属于契约外可选工作。
- `keel-session` 扩展 `SessionEnv`（当前树 `crates/keel-session/src/lib.rs:168-181`，以 `rg` 为准）供内核读取 token：
  - `fn push_registration(&self) -> Option<PushRegistration>`，**不提供默认实现**（与 `delete_biometric` 相同），所有实现必须显式补全，漏改即编译失败。
  - `PushRegistration { platform: Ios | Android, token: Zeroizing<String> }`：不实现 `Debug`/`Display`，**不实现 `Clone`**；不落盘、不进事件、不进日志；仅用于拼装 `/v1/devices/push` 请求体。构造时仅从 `PushToken::as_str()` 拷入 `Zeroizing<String>`，core 读取 `as_str()` 使用，不复制 `PushRegistration` 实例。
  - **当前需同步的全部 `impl SessionEnv`（当前树 12 处：2 壳 + 10 测试夹具；评审冻结前以 `rg 'impl SessionEnv for'` 实点为准）**：
    - 壳：`client/ios/src-tauri/src/session_env.rs`（`IosSessionEnv`）、`client/android/src-tauri/src/core.rs`（`AndroidSessionEnv`）；
    - 测试夹具：`crates/keel-session/src/lib.rs`（`Env`、`FailBiometricEnv`、`RecordingEnv`、`StrongRecordingEnv`）、`crates/keel-session/src/messaging/profile.rs`（`Env`）、`crates/keel-session/src/messaging/session.rs`（`Env`）、`crates/keel-session/src/messaging/mod.rs`（`Env`）、`crates/keel-session/src/messaging/ws/supervisor.rs`（`Env`）、`crates/keel-session/src/messaging/stage_tests.rs`（`Env`）、`crates/keel-session/src/push_registration.rs`（`FakePushEnv`）。实施时以 `rg` 实点全量补齐。
  - 实现由壳提供：调用 `PushRegistrar::current_token()` 并用 `as_str()` 拷入 `Zeroizing<String>`；`platform` 由编译目标固定。
- 内核对外仅新增 Rust 内部 API（不是 Tauri 命令）：`on_push_token_refreshed()`，由 shell 原生回调（iOS APNs/FCM `onNewToken` 等）直接调用；内核随后读取 `push_registration()` 并按 §1.4 条件同步。token 不经 JS、不新增 IPC 命令。
- 所有客户端注册/注销请求复用内核既有 `authorized_json`（Bearer access + 统一错误映射）与 `NetworkGate`（`crates/keel-session/src/network.rs:1-45`）：**先 `require_enabled`，再发 HTTP**；门关闭直接返回/延后，不发请求、不写服务端。

### 1.3 客户端生命周期

| 事件 | 客户端动作 |
|---|---|
| 冷启动 / 解锁 | 读取平台持久化的 `enabled`（缺失/新 vault 默认 `true`）与 OS 权限映射为 `PushState`；**不弹系统权限框**；门关时只读状态，不调平台注册、不发 HTTP；门开且满足 §1.4 条件（已登录、`enabled=true`、权限 granted、有 token）则幂等同步注册；权限 `undetermined/denied` 时保持 `enabled=true`、不注册、不因默认开启发请求；若存在 `pending_unregister`，先补注销 |
| 登录成功 / `network_enable` 门打开 | 满足 §1.4 条件时幂等注册（同 token 重复 POST 无害）；`pending_unregister` 优先同步重试关闭流程；若 `enabled=true` 且权限 granted 但尚无 token，壳仅在门开后执行平台注册（不弹系统权限框）；权限未决定/被拒时不得自动调平台注册或请求权限，等待 UI 在合适时机调用 `push_set_enabled(true)`（§1.6）；删除会话 marker 有效（Valid/Suspicious）期间不构建 service：无 4409 gate 时 `network_enable` 仅开网络门，不触发 push 注册/同步（`messaging()` 返回 `FORBIDDEN`），marker 清除后的下一次触发点补同步 |
| 回到前台 | 重读 OS 权限/状态（用户可能在系统设置改权限）；**若权限变为 denied/undetermined 且 `enabled=true`：不翻转 App 级意图**，不调 `push_set_enabled(false)`、不写 Disabled；**Android `reconcile_push_foreground` 及 iOS 等价前台逻辑必须遵守**；视为投递不可用：若可取得 token 且此前已注册/存在 `pending_unregister`，best-effort 发 `{enabled:false}`（失败或门关记 pending 待重试），不注册；若权限恢复 granted 且 `enabled=true`，门开时幂等同步注册（server 侧重新置 1）；再次提示/引导设置见 §1.6 |
| token 刷新（APNs/FCM 回调） | shell 调 `on_push_token_refreshed()` → core 读取新 token；**仅当 `enabled=true` 且 `permission=granted` 且已登录且门开时**按 §1.4 同步注册；**`enabled=false` 时严禁 POST `enabled=true`**，若存在 `pending_unregister` 则以当前 token 走关闭注销 `{enabled:false}`；`enabled=true` 但权限非 granted 时不得注册，按权限丢失路径发送/保持 `{enabled:false}`；其余条件不满足时只更新内存/标记待同步，不发起请求 |
| OS 权限丢失（granted → denied/undetermined，应用级 `enabled=true`） | 不改变 `enabled`；停止注册；可取得 token 时向服务端注销 `{enabled:false}`（失败/门关记 pending）；系统限制下只能由 UI 引导去设置或按平台策略重试；权限恢复后再注册 `{enabled:true}` |
| 关闭推送 | 见 §1.1：调平台 `set_enabled(false)` 立即持久化 `enabled=false`；可注销则尝试 `{enabled:false}`，否则 `pending_unregister` 待重试；core 不自动改回 `true` |
| 登出 | 在清除凭据/本地会话之前，若门开、已登录、有 token，则 best-effort 调 `/v1/devices/push {enabled:false}`（有界超时，失败/离线**不阻塞登出**）；随后照常本地登出。**已知残留风险（S1；含门关未发请求）**：在线注销失败、离线登出或**门关未发注销请求**均不会自动重试（access 已清）；残留行仅在同地址重新登录（verify 清地址全部 token）、注销/改绑（新账号注册同 token 或关闭）、删号（worker）、或服务商失效时清理。离线登出后另一账号在同一设备登录且未开启推送时，旧地址的 `(platform, token)` 行仍可能收到通用通知（无内容）；不得宣称离线/门关自动兜底 |
| 账号删除 | 服务端删号路径由 worker 清理该地址全部 push_tokens（§4.2）；仅**显式** `request.delete_server=false` 可离线/只清本地、不发服务端请求；`deleteServer=true` 先签名提交，受理≠完成，服务端 `done` 后客户端才擦本地（两阶段进度期间轮询 `account_delete_status`）；`pending/running` 期间服务端 `POST /v1/devices/push` 返回 409 `conflict`（不写推送行）；`deleteServer=true` 请求前离线/网络门关闭返回 `NETWORK`，**不擦本地、不静默降级**（`client/ios/src-tauri/src/core.rs:3331-3332`、`client/android/src-tauri/src/core.rs:3014-3015` 为 2026-12-18 旧实现行号，待随 v10 更新）：**擦除前**若门开+已登录+有 token，同登出 best-effort 发 `{enabled:false}`（有界超时，失败/门关不阻塞擦除）；无法发送时记录为与离线登出同类的已知残留（由服务商失效/改绑/后续同地址登录/服务端删号清理）；**擦除时复位本地推送状态为 Unset**：清除 intent key（不含 Disabled/Enabled）、清 `pending_unregister=false`（不撤销 OS 权限、不清 OS token 本体）；不主动注册/不弹权限框，新 vault/账号按 Unset→默认 true+§1.4 条件运行 |
| 本地擦除（含仅清本地删号、其他清数据/重置入口） | 与账号删除同一规则：擦除前门开+已登录+有 token 则 best-effort `{enabled:false}`；擦除时**清除 intent key 回 Unset（解析默认 true）**、清 `pending_unregister=false`；不撤销 OS 权限、不清 OS token；不自动清除服务端行，无法发送按已知残留处理 |
| duress 擦除/自毁与残留清理（含损坏状态/遗留 pending 清理） | 沿用既有断网擦除策略：不发起服务端注销、不弹权限框、不注册；**清除 intent key 回 Unset（不是写 false）**、清 `pending_unregister=false` 与内存去重状态；不撤销 OS 权限/不清 OS token；服务端残留按既有离线登出同类风险由后续 verify/删号/服务商失效清理，不宣称自动兜底 |
| 锁屏 / 引导期 | 不注册、不重注册、不发起注销、不调用平台推送注册、不请求系统通知权限；解锁且离开引导后按上表补同步；提示与频控见 §1.6 |
| 通知点击 | 壳产出既有 IPC 事件 `push-wake`（`{ messageId? }`；无 `mid`/旧通知为 `{}`，不携带内容/发件人/类型/条数/会话 ID/peer）。有合法 `messageId` 时仅作本地查找提示：UI 在内存持有单槽 pending target（TTL 10 分钟；不显示、不落盘、不日志）；可跨当前锁屏保留一次但锁屏/未解锁期间不消费；解锁且门禁通过、Chats 列表就绪后开始总 8s 查询窗口（自首次开始查询起算，不因同 nonce 重复开始/重试/事件重置或延长）并调用 `message_peer_get`：窗口内结算的 `accepted` 立即直达会话并定位，`blocked` 立即打开会话显示现有 blocked 提示；仅严格空 plain-object `{}`（非数组、无自有键，null 原型空对象计入；其余畸形对象/异常 fail-closed 立即回退；本地未命中）在窗口内按 `[250,500,1000,1500,2000,2000]`ms 退避重试（此后保持 2000ms、每步受窗口剩余裁剪），单次查询超时 `min(5s, 窗口剩余)`；订阅既有 `message-received` 事件，仅在内存比对 `payload.messageId` 等于 pending `messageId` 时立即重试（不延长窗口、不占退避槽；查询在途则标记 `{}` miss 后 0ms 立即重试；不匹配/缺字段/非法忽略、不展示不日志）；`requested`/`rejected`/`none`/未知 relation/非法地址/缺字段（非精确 `{}`）/reject/throw/timeout 立即回退；到达时已到 deadline（`now >= deadline`，窗口到期）的任何结果——包括 `accepted`/`blocked` 与 miss——均回退 Chats 根列表并刷新（每 target 仅回退一次）。TTL 10 分钟仍自入队计；无新 IPC/事件/版本，`message_peer_get` 为既有 v11 命令、`message-received` 为既有事件。入队后再次锁屏/登出/AUTH_FAILED/会话失效（第三界面）/擦除/仅本地删/duress/账户删除开始或完成/删除门控/TermsGate/Onboarding/换账号/服务端地址变化立即清空；删除门控/TermsGate 打开时到达的新点击丢弃 `messageId` 只保留刷新。前台收到推送由壳抑制系统横幅，仅发无 `messageId` 的 `push-wake`（前台点击不适用）。Android 冷启动 native 未加载时仅私有 prefs 暂存 `mid`（22 字符合法值）+时间戳+布尔，10 分钟 TTL、一次消费即删、历史重放清 `mid` 不写 pending、无内容/peer/地址/token、不日志 |
| 清除已送达通知（本地生命周期；2026-12-23） | **目标**：进入 App、解锁且门禁通过后，将本 App 已送达的通知从系统通知中心全部清掉；不新增 IPC 命令/事件/错误码，该清除机制不改 payload/服务端、不引入 badge 字段/不改角标值（iOS 角标由 §3.1a 独立负责），不读取/展示通知内容，不请求权限。**ready 定义（失败关闭）**：App 前台且可交互 + vault 已解锁 + 门禁通过（`ui_ready=true`、非软锁、网络门开启、非会话失效/invalidation、无账户删除门控、TermsGate 未过期；Android 还需原生前台授权 `native_foreground_authorized`，iOS 在主队列执行时需 `UIApplicationStateActive`；terms 读取失败按门控可见 fail-closed）。**仅 ready 的 false→true 上升沿清一次**；ready 持续期间新到的通知不因本机制被清。冷启动未解锁、锁屏、引导期、网络门关闭、TermsGate/删除门控、软锁均不清。**reset/rearm**：进入后台或失活、锁定（硬锁/手动/超时）、软锁、invalidation/`force_invalidate_lock`、本地擦除、duress 擦除、成功登出等 reset 后重新布防，下一次 ready 上升沿再清一次；单一边沿不循环重试。登出口径：Android 成功登出调用 reset；iOS 成功登出在 `finish_successful_logout` 调 `scanner::lock_vault()`（扫描器锁）并在 marker 清理成功时调用 `rearm_delivered_clear()`，完整 UI 登出随后经 `vault_lock(manual)`→`lock_with_reason` 锁定 vault 并再次 rearm，ready 回落，下次 ready 上升沿清；登出清理失败时保持 fail-closed。删除门控重锁（`relock_for_delete_marker_async`）为 iOS 显式 rearm，Android 无独立 relock 钩子，由 eligible 中 `account_delete_marker_blocks_cleanup` 使边沿落回 not-ready 并在后续评估/擦除时 reset。**Android 壳**：core 维护 `notifications_ready_generation`（owner 边沿 CAS）、`notifications_generation`（reset epoch）与专用 `notifications_clear_gate` 串行化 reset 与 clear（旧 owner 不覆盖新边沿）；eligible 条件与 ready 一致（`ui_ready` + `native_foreground_authorized` + vault unlocked + `!soft_locked` + `network_enabled` + `!invalidation` + `!account_delete_marker` + `!terms_gate_visible`）；触发点为 init/`network_enable`/unlock/unlock_biometric/resume/session_login/terms_accept，reset 点为 logout/background/invalidation/`force_invalidate_lock`/`erase_local_data`/duress wipe/`lock_with_reason`/SoftLock；`KeelPlatform.clearDeliveredNotifications(context, expectedGeneration)` 在串行门内同时复核前台与 generation 后调用 `NotificationManager.cancelAll()`，manager 不可用/前台或 generation 不匹配/异常 fail-soft false；不新增 `Java_com_*` 导出，仅固定脱敏日志 `notifications.clear reason={reason} result={result}`，无通知内容/地址/token/mid。**iOS 壳**：`PushBridgeLogic` 纯 C 状态机 `ready = app_active && unlocked && gate_ready`（`gate_ready` 含 `ui_ready`、非 invalidation、非软锁、已解锁、`network_enabled`、无删除门控、terms 未过期；terms 读取失败 fail-closed）；上升沿在主队列经 generation/execute-check 复核 `UIApplicationStateActive` + generation + `was_ready` 后调用 `UNUserNotificationCenter.removeAllDeliveredNotifications()`；rearm 覆盖 `willResignActive`、`lock_with_reason`、SoftLock、`force_invalidate_lock`、`relock_for_delete_marker_async`、`erase_local_data`、duress wipe、`finish_successful_logout`（成功登出，marker 清理成功时）；不触碰角标/不改角标值，无内容/mid/token 日志；ObjC++ 仅 syntax-only，真机行为以构建/验收为准。双端均 fail-closed，清通知失败不改变注册/权限/网络/pending target 状态；清除仅作用于本 App 已送达通知，不触碰其它 App。与点击直达并存：点击通知进入 App 后若 ready 上升沿成立，则清全部本 App 已送达通知，但该点击的 `messageId` target 仍按 §1.3 通知点击规则消费；单纯点开会话/读消息不是清除触发点 |
| 服务端 401 unauthorized | 含旧 access token（§2.1）或过期/无效 token：按既有 `authorized_json` 刷新一次 access 并重试/下次触发点重试；**同设备 refresh 后旧 access 在下次同步前可能 401，属预期、不误登出**；刷新不可用/被顶号旧设备刷新失败时按既有鉴权失败路径登出，不得用旧 access 重新注册；不得把 token 写日志 |

### 1.4 注册同步触发与条件

- 注册（`enabled=true`）条件：满足以下**全部**条件才发出 `POST /v1/devices/push`：已解锁、已登录且有 access token、`enabled=true`、`permission=granted`、`token_available=true`、网络门开启。**默认 `enabled=true` 不绕过任何条件**（权限未授予/无 token 时绝不注册、不发 HTTP）。触发点：解锁后首次成功登录、`network_enable` 门打开、前台恢复、token 刷新、`push_set_enabled(true)` 获准后、切换账号/重登后、权限从非 granted 恢复 granted 后。请求幂等；同一 `(platform, token, address, enabled)` 的重复同步允许但应尽量去抖（内存记录上次成功状态即可，不持久化 token）。
- 注销重试（`pending_unregister=true`）：无论 `enabled` 当前值，满足已解锁+已登录+有 token+网络门开启时优先 `POST {enabled:false}`；成功后清 `pending_unregister`；该路径不得发送 `enabled=true`。
- 权限非 granted 且 `enabled=true`：不发 `enabled=true`；若可取得 token 且该设备此前注册过（或 `pending_unregister=true`），best-effort 发 `{enabled:false}` 使服务端停止投递，失败/门关记 `pending_unregister` 待重试；不改变 App 级 `enabled`。权限恢复 `granted` 后按条件重新 POST `{enabled:true}`。
- 门关闭时所有触发点只标记/跳过：不调用平台推送注册、不请求系统权限、不发任何 HTTP；门开或解锁后补同步。所有同步须与网络门切换/推送命令同串行上下文；core 同步路径绝不弹 OS 权限框。删除会话 marker 有效（Valid/Suspicious）期间不满足「可构建 messaging」条件：无 4409 gate 时 `network_enable` 仅开网络门，触发点只标记/跳过（普通 `messaging()` 返回 `FORBIDDEN`，不调平台注册、不发 HTTP）；marker 清除后由下一次触发点补同步；复用现有错误码，不新增事件/命令/字段。
- 自动平台注册 vs 权限请求边界：
  - **自动路径**（登录/门开/前台/token 刷新/权限恢复）只允许在已解锁+门开+`enabled=true`+`permission=granted` 时幂等执行平台注册（如尚无 OS token）与上述服务端同步；不得自动请求 OS 通知权限；`permission=undetermined/denied` 时不得自动调用平台注册；门关/锁屏/后台一律不注册、不请求权限、不发 HTTP。
  - **默认开启**只改变意图缺省值与 UI 提示职责，不产生任何自动权限框或免门控行为；首次/重提示必须由 UI 在 §1.6 允许时机调用 `push_set_enabled(true)`（含统一检查 `notify` 在允许时机的自动调用；core 校验解锁+门开后才到平台）。
  - **幂等与并发**：重复/并发触发按命令串行合并；服务端注册按 token upsert 幂等，客户端 `last_success` 去重；同一次权限提示不重复弹框（iOS 系统本身仅一次；Android 由平台请求限频+UI 冷却）；任何在途权限提示回调到达时若用户已显式 `push_set_enabled(false)`（Disabled 已落盘），以显式关闭为准，不得写回 Enabled/不得注册。

### 1.5 事件与 UI 边界

- 不新增事件；`push-wake` 保留原语义并扩展可选 `messageId`（`PushWakePayload { messageId?: string }`，无字段时序列化仍为 `{}`）：仍只作唤醒/本地查找提示，不含内容/发件人/地址/类型/条数/会话 ID；UI 收到后必须经 `message_peer_get`/会话与消息读取确认，事件不是权威数据源。旧服务端/旧通知无 `messageId`（或值非法）时仅执行原有刷新。
- P0–P2 期间共享 UI 的应用级提示/开关排版由 Steven 设计线另批落地；core/壳层本批负责默认 `enabled=true`、拒权状态表达、门控优先、显式关闭生效与权限丢失注销/恢复注册；Preview/Sound 继续隐藏（P3 后置）。
- 旧 `docs/design/ui.md:868`「未请求/被拒隐藏 App 开关、点 Turn on 才开启」口径已被默认开启策略覆盖；设计线需更新通知页/提示文案与 `docs/design/ui.md:1053,1100`、`packages/ui/src/i18n.ts`（含 privacy `:951` 推送启用表述），并使页面状态与 `PushState`（`enabled`、`permission`、`token_available`）一致。
- 系统权限框/重提示只能由 UI/壳在 §1.6 允许的时机通过 `push_set_enabled(true)` 触发；冷启动/引导期/锁屏/门关绝不弹框、不注册。**新建/导入身份首次进入可交互 Chats 的统一检查 `notify`** 在已解锁、前台、门开、引导完成后，由共享 UI 直接自动调用 `push_set_enabled(true)` 触发系统通知框（不要求先展示应用内强推荐层；能力缺失回退 `platform.requestPermission("notifications")`）；已有身份无 pending 引导标记时强推荐提示（应用内说明层）仍按 §1.6 运行期规则出现；不得在首启条款/创建或导入助记词阶段插入或伪造系统弹窗。

### 1.6 权限提示与重提示策略（UI/壳层约定，不新增 IPC）

本节为 UI/壳层必须遵守的时机/频控契约；文案与视觉细节由 Steven 设计线出稿（见 §1.5），core 只保证 `PushState` 与门控语义。**2026-12-23 最终口径（对齐设计稿 `docs/design/permission-redesign-20261222.md` Q13）**：新建/导入身份后首次进入可交互 Chats 的统一检查 `notify` 在需要时**直接自动触发系统通知权限框**，不要求先展示应用内强推荐层；强推荐层保留为无 pending 引导标记时的运行期/兜底提示（已有身份、升级用户等），弱提示、拒绝后 Open Settings、冷却/忽略计数规则不变。

- 通用时机与环境门（系统权限框与强/弱提示均须满足；统一检查 `notify` 属于允许的首登后时机，不视为登录/支付/发送关键流程）：已解锁、App 前台可见、网络门开启、已离开引导期/首启流程（引导完成且进入可交互主界面）、当前无阻塞性关键流程（登录/支付/发送关键操作中不插入）。**禁止**在冷启动瞬间（主界面尚未可交互前）、首启条款/创建或导入/助记词/密码/昵称等引导过程中、锁屏/后台、门关期间弹权限框或多次重试系统弹框；不得伪造系统权限框或强制勾选/阻断使用；不得在系统框前增加自绘说明步骤（统一检查 `notify` 无 App 自绘说明页/按钮/「开启通知/暂不开启」步骤）。系统权限框只能由 UI 在允许时机调用 `push_set_enabled(true)` 触发（统一检查 `notify` 自动调用属 UI 调用，不是 core/壳生命周期钩子）；有推送控件时不得绕过 D31 门控裸调系统权限 API（推送能力缺失时才按既有回退使用 `platform.requestPermission("notifications")`）。
- **首次权限提示——统一检查 `notify`（新建/导入身份后首次进入可交互 Chats；推荐/默认路径）**：
  - 触发资格：仅创建/导入身份成功时由共享 UI 写入/保留同地址 pending 引导标记（`keel.permissionGuide.v1`，localStorage，非敏感、不新增 IPC）；同地址首次进入可交互 Chats（默认聊天列表，含空态）、已解锁、App 前台、网络门开启、当前无阻塞性关键流程时触发一次统一检查。已有身份（无 pending，含升级用户、登录/重登、切换到另一已有身份）不触发该统一检查。中途锁屏/后台/进程被杀保留 pending，下次同地址进入时从 `probe1` 恢复；完成写 `completed` 后同地址永不重复；擦号/删除账号/清除应用数据显式删除该键；引导期不检查权限、不弹任何提示。
  - 流程：先做 `probe1`（`GET /v1/health`，≤5s）；无论成功或失败都进入 `notify`（`probe1Ok` → `done` 写 `completed`；`probe1Fail` → `probe2`，`probe2` 成功 → `done`，仍失败 → `networkGuide`）。`notify` 读取通知权限（优先权威 `core.pushStatus()`，能力缺失回退 `platform.getPermission("notifications")`）；**仅当权限为未询问/`undetermined`/`notDetermined` 且可请求时，直接自动触发系统通知权限框**（有推送控件必须走 D31 门控 `push_set_enabled(true)` / 共享 `pushPrompt.setEnabled(true)`；能力缺失/`PUSH_UNAVAILABLE` 按既有回退调用 `platform.requestPermission("notifications")`）；已允许/已拒绝/受限时静默跳过不弹框；平台通知权限不支持/不可请求时静默跳过不弹框；平台读取失败/状态未知亦不猜测弹框（不回退请求）。`notify` 不展示 App 自绘说明页/权限列表页/强推荐层/「开启通知/暂不开启」按钮，不仿绘系统弹窗。
  - 超时与结果：请求挂起统一 30s deadline；超时后重读一次状态，若已变为 granted/denied/受限按真实结果（受限归入 denied），否则按 `timeout`（视同跳过，不记 denied）并继续按来源去向；迟到结果忽略、不再次弹框。任意结果均完成 `notify` 并按来源继续，不卡死/不阻断本地使用；`notify` 不做自动重试、不循环请求。
  - D31 防重复状态：`notify` 处理完按结果写既有 `keel.pushPrompt.v1`——允许 → `recordStrongPromptShown`（强提示视为已处理）；拒绝 → `recordStrongPromptDenied`（7 天冷却、不增加忽略）；超时/跳过/不可用/系统框关闭/划走 → `dismissStrongPrompt`（`strongShown=true`、`ignores+1`、7 天冷却、不记 denied）；已允许/已拒绝/不可请求静默分支也按对应结果写入。不维护第二套通知状态；写入后聊天列表不会立即再弹强/弱提示，后续 Settings/弱提示仍按既有规则运行。
  - 通知用途已在隐私政策/首启数据说明披露；系统框前不要求应用内强推荐层/自绘说明页。iOS 系统授权框每安装仅弹一次；Android 13+ 未永久拒绝前可在冷却后由用户主动再请求一次（见下）。
- **运行期强推荐（保留为无 pending 引导标记时的既有/兜底提示；`enabled=true` 默认、`permission=undetermined`、`strongShown=false`）**：
  - 条件：不处于统一检查 active、`push.enabled===true`、`push.permission==="undetermined"`、`strongShown===false`，且已解锁、App 前台可见、网络门开、已离开 onboarding/条款/创建导入/锁屏/登录/支付/发送关键流程、位于 Chats 主界面就绪态且无阻塞弹层/扫码/网络弹框/统一检查覆盖层。条件不满足只顺延、不提前消费；真正展示时写 `strongShown=true`。**每安装最多 1 次、同一次启动内至多 1 次**，不因每次启动重复弹。
  - 形式与交互：模态/底部弹层/全屏说明（App 自绘、不模仿系统框、无倒计时/勾选/遮罩陷阱），主按钮「开启通知」调用 `push_set_enabled(true)` 经 D31 门控触发系统权限请求，次按钮「暂不开启」/遮罩/返回只关闭，不调平台、不改 `enabled`（仍 `true`）、不阻断使用；次按钮/关闭计入忽略次数（首次即第 1 次）并自关闭起 ≥7 天冷却。主按钮文案与实际系统权限请求一致。
  - 新建/导入身份统一检查路径不经过强推荐层：`notify` 已写入 D31 状态，统一检查结束后不立即补弹强推荐/弱提示；强推荐仅服务无 pending 标记的运行期场景（已有身份冷启动/升级用户等）。
- **弱提示与 Settings 常驻入口**（与统一检查写状态共用同一套规则）：
  - Settings → App permissions 始终展示当前权限状态与可执行动作（通知行二态「已开启/未开启」；未开启且内部未询问可请求走 D31 `push_set_enabled(true)`，能力缺失回退 `platform.requestPermission("notifications")`；已拒绝/受限/未知/不可请求 → `openAppSettings("notifications")`，返回前台自动重检）；页面常驻状态/动作不计提示次数或忽略次数。当前不设独立 Notifications 页/应用级通知开关或分区。
  - 额外非阻塞弱提示可在 Chat 首次成功发送（outbox accepted）或收到新消息后的会话内 inline、或 App permissions 页进入/恢复前台时出现，不得改为模态或阻塞。条件：不在统一检查 active；`push.enabled===true`、`strongShown===true`、permission 为 `undetermined` 或 `denied`、`ignores<2`、`now>=cooldownUntil`、本前台会话未展示过、环境门（解锁/前台可见/网络门开/无阻塞弹框）。**同一状态下的所有弱提示入口共用同一冷却期与忽略计数**：冷却 ≥7 天、每前台会话至多 1 条、累计忽略 2 次后停止弱提示仅保留 Settings 常驻入口。展示即占本会话额度并启动 7 天冷却（不增加忽略）；关闭/忽略 `ignores+1` + 7 天冷却；点击 Open Settings/前往设置视为已处理（7 天冷却、不增加忽略）；每次 background→active/可见性恢复重置会话额度并重读状态。
  - 弱提示动作：`undetermined` 主按钮「开启通知」走 D31 门控 `push_set_enabled(true)`；`denied` iOS 只给「Open Settings」（不重复请求授权），Android 冷却结束后主按钮「重试」走 D31 门控触发一次系统请求、次按钮「Open Settings」，冷却期内只给「Open Settings」；不伪造开关、不绕过门控。
  - **强推荐点「暂不开启」后（运行期路径，`enabled=true`、`permission=undetermined`）**：该次关闭已计入忽略次数（第 1 次）并启动 ≥7 天冷却；强推荐层不再出现（全安装仅 1 次）。冷却期满后仅可按弱提示规则再次邀请；所有弱提示共用冷却/计数，每前台会话至多 1 条、累计忽略 2 次后仅 Settings 常驻入口；用户主动点按「开启通知」才调用 `push_set_enabled(true)` 触发系统权限请求。
- **系统拒绝（`enabled=true`、`permission=denied`）**：
  - iOS 系统授权框每安装只弹一次；被拒后不得再次调用 `requestAuthorization` 期待弹框，只显示系统状态 + 「Open Settings」入口；重提示为应用内非阻塞说明（例如 App permissions 页、或冷却期后有意义动作/弱提示），**冷却期 ≥7 天**，每次前台会话至多一条，用户累计忽略 2 次后仅保留 Settings 常驻入口（与其他弱提示共用冷却/计数规则）。
  - Android 13+ 系统在未永久拒绝前可再次请求，但只能由用户在冷却期（≥7 天）后的前台主动点按触发（`push_set_enabled(true)`）：由平台发起**一次**系统权限请求；若仍未授权 → 返回 `NOTIFICATION_DENIED`、不注册、不翻转意图（Unset/Enabled 保持 `enabled=true`，Disabled 显式开启被拒保持 `enabled=false`）；系统永久拒绝/不再允许弹框后只保留 Open Settings；**严禁自动/后台重试**（统一检查 `notify` 不做重试）。
  - 拒绝后应用级 `enabled` 保持 `true`（**不得静默改写用户意图**：`reconcile_push_foreground`、前台/登录/门开/token 刷新等自动钩子均不得在 Denied+`enabled=true` 时调用 `push_set_enabled(false)` 或写 Disabled）；若权限恢复 granted 且满足 §1.4，自动同步注册，无需用户再点开关。
- **core/壳生命周期钩子边界**：自动同步路径（冷启动/解锁/登录/门开/前台/token 刷新）一律只读权限状态并做幂等注册/注销，不弹系统权限框；请求 OS 权限只能由共享 UI 在 §1.6 允许时机调用 `push_set_enabled(true)`（含统一检查 `notify` 在允许时机的自动调用；默认开启不改变此边界；门关时即使 UI 调用也返 `NETWORK` 不弹框）。
- **用户显式关闭应用级开关（`enabled=false`，core/壳语义保留；当前共享 UI 不提供应用级通知开关/独立 Notifications 页）**：
  - 尊重选择：core/壳绝不自动翻回 `true`、不自动注册、不弹系统权限框。若未来 UI 提供显式关闭入口，用户点开时调用 `push_set_enabled(true)`（规范同 §1.1/上两段）；Settings → App permissions 仍保持通知行系统权限状态管理，不设伪开关。
  - 如需应用内再次提示，只能是非阻塞可忽略入口（非弹窗），**冷却期 ≥14 天、每次前台会话至多 1 条、每次安装在用户累计忽略 2 次后停止**，且用户点按「开启」才调用命令；不得自动改状态。
- 频控状态（上次提示/忽略时间、次数、强提示是否已展示）由 UI 本地非敏感保存（`keel.pushPrompt.v1`），不新增 IPC/设置字段；本地擦除/新 vault 可重置提示状态（但不得自动接管 OS 权限）；重提示文案需给出关闭/忽略入口，不得诱导或骚扰。
- App Review 注意：通知用途需在隐私政策/首启说明中清晰披露（统一检查 `notify` 不要求先展示自绘强推荐层）；不得以通知权限作为使用前置条件；不得冒充系统对话框；Open Settings 只跳本应用系统设置，不尝试深链单个开关。

### 1.7 P0/P1 实现要求（本批纳入）

- **P0（设置/壳接线/持久化）**：
  - 两端 `PushRegistrar` 持久化意图改为三态：Unset（键缺失）=默认 `true` / Enabled(`true`) / Disabled(`false`)；新装/新 vault 为 Unset；仅显式 `push_set_enabled(false)` 写 Disabled；旧默认 `false` 无法证明为用户操作时迁移 Unset（保持 `true`），已发布用户显式 Disabled 保持 `false`；本地擦除/新 vault/duress/残留清理**清除 intent key 回 Unset**（不是写 false），清 `pending_unregister=false`。
  - `PushRegistrar::status()`/`current_token()` 只读，不弹系统权限框、不调用平台注册、不发 HTTP；`core_init`/`push_status`/冷启动/引导/锁屏仅返回 `PushState`（含 Unset/Enabled→`enabled=true`、读取异常→失败关闭 `false`、`permission=undetermined/denied`；`token_available` 新装/未曾注册通常 `false`，权限丢失但 OS token 仍在可为 `true` 供注销）。
  - `push_set_enabled(true)` 保持解锁+门开校验（门关 `NETWORK`，无副作用）；门开时平台按权限请求/注册：Unset/Enabled 被拒返 `NOTIFICATION_DENIED` 且 `enabled` 保持 `true`、`permission=denied`、不注册（`token_available` 仍按 OS token 真实性，新装/未曾注册通常 `false`，曾获 token 仍可 `true` 供注销）；Disabled 显式开启时权限未授请求权限、获准后写 Enabled（`true`），被拒保持 Disabled（`false`）；拒权平台分支：iOS 拒绝后不得再次 `requestAuthorization`，Android 13+ 仅用户主动点按（冷却后）且系统仍允许时由平台请求一次、仍拒返 `NOTIFICATION_DENIED` 不注册不翻转意图；`push_set_enabled(false)` 持久化 Disabled 并 best-effort 注销/记 pending；显式关闭不被默认策略或同步路径覆盖；Android `reconcile_push_foreground` 在 Denied+`enabled=true` 时不得自动写 Disabled/调 `push_set_enabled(false)`。
  - 本地擦除/仅清本地删号/残留清理路径按 §1.3 清 key 回 Unset 与清 pending；除 duress/自毁外，擦除前门开+已登录+有 token 时 best-effort 注销不变；**duress/自毁例外：沿用断网擦除安全约束，不发起服务端注销/任何请求、不弹权限框、不注册**；活动/登出/门控语义不变。
- **P1（token/权限/点击）**：
  - 仅 `enabled=true && permission=granted && token_available && 已解锁+已登录+门开` 才注册服务端；默认开启/拒权/权限未决定绝不发 `enabled=true`、不发 HTTP；自动路径（登录/门开/前台/token 刷新）在 granted 且无 token 时可幂等调平台注册、不弹权限框，`undetermined/denied` 不自动调平台注册或请求权限。
  - 平台权限请求只发生在 `push_set_enabled(true)`（core 校验解锁+门开之后；含共享 UI 统一检查 `notify` 自动调用）；`on_push_token_refreshed`/同步/前台/登录/门开触发不得自行弹系统权限框；重复/并发触发按命令串行合并去重，显式 `push_set_enabled(false)` 已落盘时优先于任何在途权限回调（不得写回 Enabled/重新注册）。
  - 权限丢失（granted→denied/undetermined）不翻转 `enabled`；有 token/曾注册时 best-effort `{enabled:false}`（失败或门关记 pending），权限恢复 granted 后重新注册 `{enabled:true}`。
  - 退出登录/本地擦除/删号路径维持既有 best-effort 注销与离线残留说明（**duress/自毁断网擦除除外：不发起服务端注销/请求、不弹权限框、不注册**）；token 不经过 JS/日志/事件；UI 提示/重提示及统一检查 `notify` 按 §1.6 由共享 UI/壳层实现；点击直达按 §1.1a/§1.3（方案 A，v11；仅新增只读 `message_peer_get`，无其它 IPC/设置字段/事件变更；D31 当时 `CONTRACT_VERSION` 为 9，当前基线 v14/66，其中 v12 的 `account_delete_unlock`、v13 的 `blocked`/`BLOCKED` 与 v14 删除 `vault_export_wallet_key` 均不属推送）。

## 2. 服务端设备推送端点

### 2.1 `POST /v1/devices/push`

| 项 | 定义 |
|---|---|
| 方法与路径 | `POST /v1/devices/push`（新增，加入 `server/src/index.ts` 路由表） |
| 鉴权 | `Authorization: Bearer <access>`；复用 `resolveAccessToken` 的 `AccessContext { address, tokenHash, platform }` |
| 请求头 | `content-type: application/json`；不接受其他类型（400 `invalid_request`） |
| 请求体 | `{ "platform": "ios" \| "android", "token": string, "enabled": boolean }` |
| 成功响应 | `200 { "ok": true }`，`cache-control: no-store`；不返回 token/地址/设备 ID |
| 幂等 | 同请求重复提交结果一致；并发注册按唯一键原子 upsert；关闭重复提交幂等 200 |
| 未知字段/类型错 | 400 `invalid_request`（不另设码；与既有服务端错误体一致） |

字段校验（失败一律 400 `invalid_request`，不写库、不在错误中回显 token）：

- `platform`：仅字面量 `"ios"` 或 `"android"`（小写；不接受其他值）。
- `token`：长度 16–4096 的可见 ASCII 字符，`^[A-Za-z0-9._~:/+\-]{16,4096}$`（覆盖 APNs 十六进制与 FCM 常见字符集）；不接受空白/控制字符/空串。格式合法不代表服务商侧有效；服务商判无效时由投递清理（§3.3）。
- `enabled`：必须是 JSON boolean。
- 请求体大小沿用服务端统一 JSON 限制；不得包含额外字段（如地址、设备名、locale）。

鉴权与防顶号：

- 401 `unauthorized`：缺少/过期/无效 access token，或该 access token 不是该地址**当前最新签发**的 access token：与 WS 顶号同一 `issued_at` 严格递增序（`server/src/auth.ts` verify 时 `max_issued + 1`），presented token 的 `issued_at` 必须等于该地址 `MAX(issued_at)`（见 §4.2）；不满足返回 401、不写库。实现采用 `resolveLatestAccessToken`（`AccessContext` 无需改动；两语句实现的极小并发竞态非阻断、可接受，单条 SQL 自带子查询亦可接受），需读取 presented token 的 `issued_at` 与该地址 `MAX(issued_at)` 比较，不得只凭 token 未过期放行。客户端行为见 §1.3：**同设备 refresh 后旧 access 在下次同步前短暂 401 属预期**，按既有 `authorized_json` 刷新一次重试/下次触发点重试，不误登出；被顶号旧设备刷新失败则按鉴权失败登出。
- 401 响应不得泄露地址是否存在或 token 状态。

限流：

- 按已鉴权地址限流：**30 次 / 60 秒窗口**（含注册与关闭）；超过返回 429 `rate_limited`，带 `Retry-After`（秒）与错误体 `retryAfterMs`；不写库。
- 限流键与现有 `enforceRateLimit` 体系一致，窗口/计数清理沿用既有机制；限流失败关闭（不降级放行）。

错误映射（客户端 core）：

| 服务端 | core `ErrorCode` | 客户端动作 |
|---|---|---|
| 400 `invalid_request` | `INVALID_INPUT` | 记非敏感错误，不重试同一坏请求；修正后下次同步 |
| 401 `unauthorized` | `AUTH_FAILED`（由鉴权路径刷新/登出） | 同设备旧 access 短暂 401 属预期：按既有 `authorized_json` 刷新一次重试/下次触发点重试；刷新不可用或失败再走登出；不得记录 token |
| 429 `rate_limited` | `RATE_LIMITED`（`retryAfterMs` 透传） | 退避后由下一触发点重试 |
| 500 `internal` | `INTERNAL` | 下一触发点重试 |
| 503 `unavailable` | `NETWORK` | 下一触发点重试 |
| 传输失败/超时/TLS | `NETWORK` | 下一触发点重试 |

### 2.2 语义

- `enabled=true`（注册 / 开启 / token 刷新）：
  - 以 `(platform, token)` 为唯一键 upsert：`address` 更新为当前调用方地址，`push_enabled=1`，`updated_at` 置当前毫秒；`created_at` 已存在则保留。
  - 换账号改绑：若同一 `(platform, token)` 原绑定别的 `address`，同一行改绑到当前地址并置 1；原地址不再向此 token 推送。不得因改绑返回错误或泄露原地址。
  - 同地址同平台轮换：upsert 后同一 batch 删除该 `address` 下同 `platform` 且 `token <> 新 token` 的旧行，防止 token 轮换后旧 token 继续收到重复通知（MVP 单设备口径；新登录已清空该地址全部 token，不会误删活跃设备）。
  - 单条语句/批处理保证原子性；失败整批不生效，返回 500 `internal`。
- `enabled=false`（关闭 / 注销）：
  - `UPDATE push_tokens SET push_enabled=0, updated_at=? WHERE address=? AND platform=?`：把同一 `(address, platform)` 全部行置 0（覆盖 OS token 轮换后 `pending_unregister` 重试携带新 token 注销旧行的场景；MVP 单设备下同地址同平台至多一行有效登记，注册时已删除同地址同平台旧行）；不删除行、不改绑、不影响其他地址/其他平台/其他 token。
  - 不存在或已为 0 时同样 200 `{ok:true}`（幂等，不泄露 token 是否存在）。
- 服务端投递查询恒为 `WHERE address=? AND push_enabled=1`；`push_enabled=0` 的行不参与投递，仅保留至被清理生命周期删除。
- 地址必须为服务端 canonical 形式（与 `AccessContext.address` 一致）；不接收请求体中的地址字段。

### 2.3 触发与去重（发消息侧）

- `server/src/index.ts` 的 `/v1/messages` 路由把 `ctx` 传入 `handleSendMessage`；仅在 `messages.ts` 中 **首次插入成功且 D1 已提交** 的路径（`inserted === true`，含新建待接受请求 `requestPath=true`）之后调用 `deliverGenericPush(env, header.to, { messageId: header.id })`（`ctx` 缺省时直接执行兜底：`if (ctx !== undefined) ctx.waitUntil(delivery); else void delivery;`，不强制依赖 `ctx`）；`deliverGenericPush` 仅在校验 `header.id` 为规范 22 字符 base64url 后把 `mid` 放入 APNs/FCM payload，非法/缺失则省略 `mid`（仍投递通用通知）。`header.id` 不写入日志，重试不重推不变。
- 投递为 best-effort：不阻塞、不回滚、不改变 `POST /v1/messages` 的 202 语义；`waitUntil` 内部异常必须捕获，只记脱敏告警。
- 幂等重试（同 `(from,id)` 命中已有行返回 202）不重推；**新建待接受请求（`requestPath=true`）同样 `inserted===true`，正常推送且与已接受消息使用同一条通用文案**（不暴露“陌生人请求”，符合 `requirements.md` §2.7）；仅被拒/被拉黑/插入失败（无 `inserted` 行）不推送。
- 接收方当前是否在线/前台不做服务端去重（MVP）；由客户端前台抑制避免重复展示。

## 3. APNs / FCM 投递与 payload 快照

### 3.1 APNs

- 目标：`POST https://api.sandbox.push.apple.com/3/device/<token>`（`APNS_ENVIRONMENT=sandbox`）或 `POST https://api.push.apple.com/3/device/<token>`（`APNS_ENVIRONMENT=production`）。地址只由服务端部署环境决定，不在 token 行中按设备保存。
- 鉴权：Authorization 使用 ES256 JWT（header `{alg:"ES256", kid: APNS_KEY_ID}`；claims `{iss: APNS_TEAM_ID, iat: 当前 Unix 秒}`），签名密钥为 `APNS_P8`（PKCS#8 PEM，WebCrypto 导入）；JWT 进程内缓存复用，有效期 ≤ 3600 秒（建议 ≤ 55 分钟刷新）。禁止把 JWT/私钥写日志或响应。
- 请求头快照（固定，不得添加 `aps.badge`/会话字段；`mutable-content` 属于请求体 `aps`，见 §3.1a 条件规则）：
  ```http
  POST /3/device/<device-token> HTTP/2
  host: api.sandbox.push.apple.com        # staging；production 用 api.push.apple.com
  authorization: bearer <ES256 JWT>
  apns-topic: <APNS_TOPIC>                # Bundle ID
  apns-push-type: alert
  apns-priority: 10
  content-type: application/json
  ```
- 请求体快照（**旧回退路径**：`mid` 缺失/非法时保持旧 payload，`aps` 仅三字段、不含 `mutable-content`，顶层省略 `mid`）：
  ```json
  {
    "aps": {
      "alert": { "loc-key": "KEEL_GENERIC_MSG" },
      "content-available": 1,
      "sound": "default"
    }
  }
  ```
- 请求体快照（**规范 `mid` 生产路径**：`mid` 为合法 22 字符 base64url；`aps` 允许且**必须**含 `"mutable-content": 1`）：
  ```json
  {
    "aps": {
      "alert": { "loc-key": "KEEL_GENERIC_MSG" },
      "content-available": 1,
      "mutable-content": 1,
      "sound": "default"
    },
    "mid": "<22-char-base64url-random-message-id>"
  }
  ```
- 明确禁止字段（除规范 `mid` 场景下 `aps.mutable-content: 1` 外）：`aps.badge`、`thread-id`、按会话的 `apns-collapse-id`、包含发件人/内容/类型/条数/会话 ID/peer 的任何自定义字段；顶层除可选 `mid` 外不得出现其它自定义字段。`mutable-content` 仅在规范 22 字符 `mid` 存在时于 `aps` 内固定为 `1`，无/非法 `mid` 时禁止；首版不发送 `apns-collapse-id`（如后续要合并，只允许固定通用常量）。旧通知/`mid` 缺失或非法时省略 `mid` 且不带 `mutable-content`（仍投递通用通知，不触发 NSE，兼容旧客户端）。
- 本地化字符串（`KEEL_GENERIC_MSG`）随 App 发版，仅通用文案（例如「New message」/「新消息」），不含任何会话/发送者/类型信息。

### 3.1a iOS 角标 NSE 与 App Group 路线（2026-12-24 冻结；无新增对外契约/IPC 命令/UI 事件/错误码/服务端端点/D1 schema）

- **路线**：iOS 应用图标角标由「前台/可见本地权威 + 后台 NSE 本地账本」共同维护。前台/可见且权威就绪时，沿用共享 UI 的 `totalUnread`（pending requests 计入、折叠会话排除、手动标未读不计数字）校准图标与账本；后台/锁屏时由 Notification Service Extension（NSE）读取 App Group 共享容器中的本地账本，按规范 `mid` 幂等递增后写入 `UNMutableNotificationContent.badge`，由系统在投递时更新图标角标。NSE 不调用主 App badge API、不改 `alert`/`sound`、保留 `userInfo.mid`、不读取 vault/SQLite/消息内容、不联网、不写日志，账本不含 peer/地址/token/设备 ID。
- **账本与失败关闭**：App 与 NSE 通过 App Group entitlement 共享容器，使用同一跨进程锁与原子文件更新；账本记录计数、有界去重 `mid`、前台权威标记与权威基线时间等最小字段。重置/失效通过 tombstone 与共享 pending 先落盘、NSE 读账本前必查，任一文件存在/不可读/损坏或 `lastAuthorityAt` 缺失/为 0 一律 fail-close（不递增、不设置任意 badge、不清 0，保留原内容仍展示通知）。账本文件使用 `NSFileProtectionCompleteUntilFirstUserAuthentication` 并排除备份，不削弱 vault 的 `NSFileProtectionComplete`。普通后台/锁屏不清图标与账本；显式登出、擦除、duress、删号、换账号/会话失效由既有生命周期统一清图标、清账本与已送达通知；前台权威期间 NSE 不递增（可幂等记录 `mid`）。
- **APNs payload 边界（与 §0/§3.1 一致）**：规范 22 字符 base64url `mid` 存在时，通用 alert 的 `aps` **允许且必须** `"mutable-content": 1`（生产消息 `header.id` 经规范化，正常始终带规范 `mid`）；无/非法 `mid` 时保持旧 payload（不含 `mutable-content`、无顶层 `mid`），不触发 NSE，NSE 对缺失/非法 `mid` fail-close。仍禁止 `aps.badge`（服务端/payload 不携带条数；`content.badge` 仅在设备本地 NSE 账本计算）、`thread-id`、发件人/peer/内容/类型/条数/会话 ID、按会话 `apns-collapse-id` 及顶层除 `mid` 外的自定义字段。
- **FCM/Android 不变**：FCM `data`、`notification`、`android.notification` 形状与行为完全不变；无 `mutable-content`、无 badge、无新字段。
- **边界与未验证项**：NSE 后台计数为近似（无法识别折叠/手动未读/已读/删除/过期/当前打开会话/他端已读；APNs 限流丢失、NSE 超时/崩溃、权限关闭会少计），由前台权威校准收敛；NSE/App Group 的签名、描述文件、扩展嵌入与真机行为待最终统一构建批次验证（本批只冻结口径与静态实现，不在当前文档同步中验证构建）。无新增对外契约/API、IPC 命令、UI 事件、错误码、服务端端点或 D1 schema/迁移，不改变 `CONTRACT_VERSION`；仅 iOS 壳内部新增 App Group entitlement、NSE target、本地账本 schema（`schemaVersion`/`active`/`current`/`seenMid`/`lastAuthorityAt` 等）、共享账本/原生 FFI（`keel_app_badge_*`）与 `NativeChromeBridge` 内部 WK 消息（`{count, generation}`），均非对外契约/API。

### 3.2 FCM

- 目标：`POST https://fcm.googleapis.com/v1/projects/<FCM_PROJECT_ID>/messages:send`，由 `FCM_PROJECT_ID` 构造；服务账号以 `FCM_CLIENT_EMAIL` + `FCM_PRIVATE_KEY`（RS256）换 OAuth2 access token（scope `https://www.googleapis.com/auth/firebase.messaging`），缓存复用 ≤ 55 分钟；禁止把服务账号私钥/access token 写日志。
- 请求体快照（顶层 `message.notification` 仅通用英文回退 `title`/`body`；本地化键位于 `message.android.notification.title_loc_key`/`body_loc_key`，`android.priority` 保持 `"HIGH"`；`data` 仅协议版本与可选 `mid`，不含任何内容）：
  ```json
  {
    "message": {
      "token": "<device-token>",
      "notification": {
        "title": "New message",
        "body": "Open Keel to check your messages."
      },
      "data": { "v": "1", "mid": "<22-char-base64url-random-message-id>" },
      "android": {
        "priority": "HIGH",
        "notification": {
          "title_loc_key": "KEEL_GENERIC_MSG_TITLE",
          "body_loc_key": "KEEL_GENERIC_MSG_BODY"
        }
      }
    }
  }
  ```
- 约束：`data` 只能含协议版本 `v` 与可选 `mid`（校验规范 22 字符 base64url，缺失/非法则省略 `mid`），禁止任何发送者/内容/类型/条数/会话 ID/peer；顶层 `notification` 只含通用英文回退文案 `title`/`body`，`android.notification` 只含通用本地化键 `title_loc_key`/`body_loc_key`（FCM HTTP v1 schema 不允许顶层 `notification` 出现 loc-key 字段）；不设置 badge；使用默认通知渠道与系统默认提示音（不建按类型区分的渠道，不做应用级 Sound 开关）。首版不传 `android.notification.channel_id`/自定义 sound；P1 Android 如需默认渠道可由客户端按系统默认行为处理，不得引入内容字段。不新增 data-only 消息。
- 只支持带 GMS/Google Play 的 Android 设备（Android 11+ / minSdk 30）；无 GMS 设备不在支持范围，不接 HMS/ADM/UnifiedPush。

### 3.3 服务商响应与失效清理

所有清理仅限本服务端生成的推送路径；任何失败不得影响 `POST /v1/messages` 的 202 或已有数据库写入，不得抛出到请求处理主流程。

| 服务 | 响应 | 处理 |
|---|---|---|
| APNs | 200 | 成功，不改行 |
| APNs | 410，或 400 且 reason 为 `BadDeviceToken` / `Unregistered` / `DeviceTokenNotForTopic` | 删行：`DELETE FROM push_tokens WHERE platform='ios' AND token=? AND address=?`（限定查询到的 address，防止并发改绑误删新绑定）；日志只记 `address_sha256_16`、platform、reason，不含 token |
| APNs | 400 其他 reason | 只记脱敏告警，不删 token（payload/请求配置错误） |
| APNs | 401 / 403（`InvalidProviderToken`、`MissingProviderToken`、`ExpiredProviderToken` 等） | 凭据/配置错误：记告警（可含 reason/Key ID，不含私钥/JWT/device token），**不删 token** |
| APNs | 429 / 503 | 有界退避重试一次（尊重 `Retry-After`）；若 `Retry-After` 超过 `waitUntil` 剩余预算则**直接放弃重试**；单次 fetch 超时上限 ≤5 秒且不超过剩余预算；仍失败只记告警，不删 token |
| APNs | 其他 5xx / 网络错误 / 超时 | 记脱敏告警，不删 token；不无限重试 |
| FCM | 200 | 成功 |
| FCM | 404 且 `error.details[].errorCode` 为 `UNREGISTERED`；或 400 且 `error.details[].errorCode` 命中 token 字段违例 allowlist（如 `UNREGISTERED` / `INVALID_REGISTRATION_TOKEN`；具体值以 FCM v1 错误体解析并集中维护 allowlist） | 删行（限定 address）；日志脱敏 |
| FCM | 400 其他（含未命中 allowlist 的 `INVALID_ARGUMENT`、仅 message 提示 token 无效但无结构化 errorCode） | 只记告警，不删 token；**严禁按 message 子串匹配删除** |
| FCM | 401 / 403 | 凭据/项目配置错误：记告警，**不删 token** |
| FCM | 429 / 503 | 有界退避重试一次；`Retry-After` 超 `waitUntil` 剩余预算则直接放弃；单次 fetch 超时上限 ≤5 秒且不超过剩余预算；仍失败记告警，不删 token |
| FCM | 其他 5xx / 网络错误 / 超时 | 记脱敏告警，不删 token |

- 凭据缺失（`APNS_P8`/`FCM_PRIVATE_KEY` 等未配置）：跳过对应服务商投递并记一次配置告警（不含敏感值）；**注册/关闭端点仍正常工作并返回 200**，便于 staging 先联调注册面，不伪造投递成功。
- 超时与重试预算：每次向 APNs/FCM 发起的 `fetch` 必须设置超时上限（建议 ≤5 秒，且不得晚于 `waitUntil` 剩余预算）；429/503 最多重试一次；若 `Retry-After` 大于 `waitUntil` 剩余预算则不再等待、直接放弃并记告警；任何情况下不得让投递逻辑超时阻塞或拖垮响应。
- FCM 失效判定（S4）：删除 token 只能依据结构化字段 `error.status` + `error.details[].errorCode` 的显式 allowlist（如 `UNREGISTERED`/明确 token 字段违例），allowlist 集中在一处维护并配单测；**禁止**按 `error.message` 子串（如 “not registered”“Invalid registration token”）或宽泛 `INVALID_ARGUMENT` 直接删 token；无法确定结构化原因时只记脱敏告警、不删。

## 4. D1 表结构与迁移 0017

### 4.1 `server/migrations/0017_push_tokens.sql`

纯新增表，不触碰既有表（既有 `devices` 观测表 `0002_s0a_auth.sql:36-43` 不复用）；时间戳统一 INTEGER 毫秒（UTC），与消息契约一致。服务端必须保留 token 原文才能向 APNs/FCM 投递。

```sql
-- 0017_push_tokens.sql — D31 推送设备令牌（2026-12-18）
-- 纯新增表；不修改既有 devices 表。token 原文仅服务端存储，用于向
-- APNs/FCM 投递；任何日志/响应/证据不得输出原文。

CREATE TABLE IF NOT EXISTS push_tokens (
  platform     TEXT    NOT NULL CHECK (platform IN ('ios', 'android')),
  token        TEXT    NOT NULL,
  address      TEXT    NOT NULL,
  push_enabled INTEGER NOT NULL CHECK (push_enabled IN (0, 1)),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (platform, token)
);

CREATE INDEX IF NOT EXISTS push_tokens_address_enabled_idx
  ON push_tokens (address, push_enabled);
```

- 主键 `(platform, token)` 保证同一服务商 token 全局唯一归属，支撑换账号改绑；`address, push_enabled` 索引支撑扇出查询 `WHERE address=? AND push_enabled=1`。
- 不存 APNs environment（由部署环境 `APNS_ENVIRONMENT` 决定，防测试/生产 token 混用）；不存设备名、locale、会话信息。
- 迁移顺序：staging 先应用 0017 并部署端点；production 在 staging 验证通过且获用户授权后应用。`server/DEPLOYMENT.md` 同步迁移编号与凭据清单。

### 4.2 生命周期总表

| 阶段 | 操作 | 结果 |
|---|---|---|
| 首次授权注册（已登录） | `POST /v1/devices/push {platform, token, enabled:true}` | upsert 行，`push_enabled=1`，绑定 `AccessContext.address`；返回 200 |
| 重复注册 / 网络重试 | 同上 | upsert 幂等，`updated_at` 刷新；无重复行 |
| 换账号登录（同设备同 token） | 原地址行仍存在；新账号注册 | `(platform, token)` 行改绑新 `address` 并置 1；原地址不再推送此 token |
| token 轮换 | 新 token 以 `enabled:true` 注册 | 新行 upsert；同 batch 删除该 `address` 同 `platform` 的其他 token 行，避免旧 token 重复推送 |
| 用户关闭推送 | `enabled:false` | `push_enabled=0`（限定 address/platform，覆盖轮换后新 token 注销旧行）；幂等 200；行保留但不参与投递；客户端 `pending_unregister` 重试直到成功 |
| 用户重新开启 | 同 token `enabled:true` | 同主键 upsert，`push_enabled=1` |
| 服务商判 token 失效 | APNs 410/对应 400 或 FCM 404/对应 400 | 投递路径按 `address` 限定删除该行 |
| 新设备/同设备重新登录（verify） | `handleVerify` 成功 batch 内 `DELETE FROM push_tokens WHERE address=?`（仅该地址；该地址全部平台 ios/android 的 push_tokens 同批删除） | 旧设备推送登记全部清除；新设备登录后同步注册；同时 §2.1 拒绝旧 access token 注册，防顶号后旧设备在 access 过期前重新登记 |
| 账号删除（服务端） | `account-delete-worker.ts` `deleteAccountData`：随 `devices` 等主清理执行 `DELETE FROM push_tokens WHERE address=?`，并在函数**末尾补扫**（与现有 `access_tokens`/`challenges` 末尾补扫同处）再次 `DELETE FROM push_tokens WHERE address=?`，捕获删号期间并发新登录/注册写入的行；任一步失败不将 job 标 done，随 deletion job 重试/失败关闭 | 该地址全部 push token 清除，不残留可投递 token；不宣称已删除直到 job 完成 |
| 本地擦除（含仅清本地删号、门关删号、duress/自毁、残留清理、其他清数据/重置入口） | 见 §1.3：擦除前门开+已登录+有 token 则 best-effort `{enabled:false}`（有界超时不阻塞擦除；duress/自毁不发起）；平台**清除 intent key 回 Unset（解析 `enabled=true`）**、清 `pending_unregister=false`，不写 Disabled、不撤销 OS 权限、不清 OS token | 无法发送时为已知残留（离线登出同类）；不自动清除服务端行，由服务商失效/改绑/后续同地址登录/服务端删号清理 |
| 解除/拉黑关系 | 无独立操作 | 被阻断/拒绝消息不落 accepted 行，不触发推送；无跨消息残留 |

- 新登录清理与账号删除清理必须是失败关闭语义的一部分：清理失败时对应 verify/删号批次按既有事务/重试策略失败关闭，不宣称已删除；账号删除 worker 末尾补扫 `push_tokens` 与 `access_tokens`/`challenges` 同为必做步骤（防止并发注册残留）。
- `push_tokens` 不写报告/审计业务内容；除投递失败清理、verify、删号外无后台定时清理需求（禁用行保留不影响投递，随删号/新登录清理）。

## 5. 凭据、配置命名与环境隔离

### 5.1 配置项命名（`server/src/config.ts` `Env`、`server/wrangler.jsonc`、`server/DEPLOYMENT.md`）

| 名称 | 类型 | 说明 |
|---|---|---|
| `APNS_P8` | **secret**（`wrangler secret put APNS_P8`） | APNs Auth Key `.p8` PEM（PKCS#8）；不进代码/仓库/日志/证据 |
| `APNS_KEY_ID` | 普通变量（按环境） | `.p8` 对应 Key ID，用于 JWT `kid` |
| `APNS_TEAM_ID` | 普通变量（按环境） | Apple Team ID，用于 JWT `iss` |
| `APNS_TOPIC` | 普通变量（按环境） | App Bundle ID（`apns-topic`） |
| `APNS_ENVIRONMENT` | 普通变量（按环境） | 仅允许 `sandbox` 或 `production`；staging Worker 必须 `sandbox`，production Worker 必须 `production` |
| `FCM_PROJECT_ID` | 普通变量（按环境） | Firebase/Google Cloud 项目 ID |
| `FCM_CLIENT_EMAIL` | 普通变量（按环境） | 服务账号 client_email |
| `FCM_PRIVATE_KEY` | **secret**（`wrangler secret put FCM_PRIVATE_KEY`） | 服务账号私钥 PEM（RS256）；不进代码/仓库/日志/证据 |

- 所有 secret 仅通过 `wrangler secret put` 写入对应环境；代码/测试/文档只引用变量名，不写真实值。`APNS_KEY_ID`/`FCM_CLIENT_EMAIL` 等虽非密钥，也仅在对应环境部署配置中维护，不把生产值写入测试包/测试脚本。
- 客户端凭据/配置（由主 PM/E5 提供，不进仓库秘密路径）：iOS entitlement `aps-environment`（开发/分发由签名 profile 决定）、APNs 沙箱测试 device token；Android `google-services.json` 与对应 `FCM_PROJECT_ID/CLIENT_EMAIL/PRIVATE_KEY` 环境匹配。

### 5.2 环境隔离

- **APNs**：`staging` 客户端（debug/测试包）连 staging Worker，staging 必须 `APNS_ENVIRONMENT=sandbox`；生产/商店包连 production Worker，production 必须 `production`。不得用沙箱 token 配生产环境、不得用生产 token 配沙箱环境；两端测试不得一端生产一端 staging。
- **FCM**：staging 与 production 使用各自的 Firebase 项目/服务账号/`google-services.json` 配置，不混用；测试 token 只注册到 staging。凭据到位前可只部署端点（凭据缺失跳过投递并告警），但不得用占位假凭据冒充已验证。
- **POC**：`poc/apns-workers/` 仅作为 POC/参考（生产 Worker `fetch()` h2 可行性已验证）；本地 `wrangler dev` 出站 HTTP/1.1 不能用来判断 APNs 线上连通性。真实 APNs 端到端验证必须在部署后的 staging/production Worker 进行，部署/探针需用户授权。

## 6. 日志脱敏与可观测性

- 所有推送相关日志（Worker、客户端 core/shell、测试证据）允许字段仅限：`requestId`、路由、HTTP 状态、稳定错误码、平台（`ios|android`）、服务商（`apns|fcm`）、服务商 reason 码、`address_sha256_16`（地址 SHA-256 十六进制前 16 位，沿用 `server/src/auth.ts:302`）、通用计数/耗时。
- **禁止**出现在任何日志/事件/错误体/响应/崩溃报告/证据中：device token 原文或片段、APNs/FCM 请求体或响应体含 token 的原文、Authorization 头、JWT 断言、OAuth token、`.p8`/服务账号私钥、`FCM_PRIVATE_KEY`、完整地址、消息明文/内层 payload/信封密文、密钥、会话 ID、发件人、消息类型/条数、附件名/对象 key、`mid`/消息 ID 原文（含客户端事件与推送路由日志）。
- **禁止记录原始异常/堆栈/URL（S2）**：`fetch` 抛出的异常 `message`/`stack`/`cause`、完整请求/响应 URL（APNs 路径 `/3/device/<token>` 含 device token；FCM URL/响应体亦不得原样落盘）一律不得进入日志、错误体或告警；只允许记录 allowlist 字段（错误类名/HTTP 状态/结构化错误码/耗时/平台/`address_sha256_16`）。
- 客户端：`PushToken` Debug 仅输出长度且 Drop 清零；`PushRegistration`/请求体不实现 Debug/Display，`PushRegistration` 不实现 Clone；错误信息不拼接 token/地址；事件 `push-wake` payload 为可选 `{ messageId?: string }`，无 `messageId` 时为 `{}`，含 `messageId` 时 Debug 脱敏（不进日志、不展示），不含内容/地址/token。
- 服务端：错误响应只回稳定 `error.code`、可选通用 `message`、`retryAfterMs`、`requestId`；不回显请求体；投递异常在 `waitUntil` 内捕获并仅输出脱敏摘要（不打印 provider 原始响应体或 fetch 异常的原始 message/stack/URL，只取 allowlist 的 reason/code/状态/耗时字段）。

## 7. 验收断言（P0–P2 对账用）

1. 命令/事件面：`push_status` / `push_set_enabled` 形态与 `PushState` 字段不变；当前基线 `CONTRACT_VERSION = 14`、`COMMANDS = 66`、UI 事件 14、错误码 24（v10 增 `account_delete_status`；v11 新增只读 `message_peer_get`，不属推送注册命令；v12 新增 `account_delete_unlock`，也不属推送注册命令；v13 增 `blocked`/`BLOCKED`，属拉黑/解除；v14 删除 `vault_export_wallet_key`，命令 67→66，不属推送注册命令；均无新增推送事件；2026-12-24 NSE 角标口径亦无新增对外契约/IPC 命令、UI 事件、错误码、服务端端点或 D1 schema/迁移，不改版本；仅 iOS 壳内部新增 App Group entitlement、NSE target、本地账本 schema/FFI 与内部 WK 消息）；`push-wake` payload 为可选 `{ messageId?: string }`（无 `messageId`/旧通知为 `{}`；`messageId` 为规范 22 字符 base64url，非法按缺失处理；仅本地查找提示，不含内容/地址/token）。
2. 默认开启与三态：新装/新 vault 无 key（Unset）与 Enabled 均 `PushState.enabled=true`；仅显式 `push_set_enabled(false)` 写 Disabled（`false`）且不被默认策略/同步改回；**当前未发布：开发构建遗留的 `false` 无法证明用户操作一律迁移 Unset（`true`）；发布后仅用户显式 Disabled 保持 `false`**；**存储读取异常失败关闭为 `false`/Disabled（不按 Unset→true、不覆盖显式关闭）**；新装/未曾注册设备权限未决定 → `{enabled:true, permission:undetermined, token_available:false}`；权限被拒 → `{enabled:true, permission:denied, token_available:false}`；若曾获 OS token 后权限丢失/被拒则 `token_available` 可为 `true`（供注销）；权限未决定/被拒均不注册、不发出 `/v1/devices/push`，自动/前台/`reconcile_push_foreground` 路径不得写 Disabled；Unset/Enabled 不因拒权改为 `false`、Disabled 不因拒权改为 `true`；Unset/Enabled 下 `push_set_enabled(true)` 被拒返 `NOTIFICATION_DENIED` 且 `enabled` 保持 `true`；Disabled 显式 `push_set_enabled(true)` 权限未授先请求、获准后写 Enabled/`true`、被拒保持 `false`；iOS 拒绝后不得再次 `requestAuthorization`；Android 13+ 拒权后仅用户主动点按（冷却后）且系统仍允许时由平台请求一次，仍拒返 `NOTIFICATION_DENIED`、不注册、不翻转意图；无 GMS Android 返 `PUSH_UNAVAILABLE`；门关 `push_set_enabled(true)` 立即返 `NETWORK`，不弹权限框、不调平台注册、不发 HTTP、不改状态；`push_status`/`core_init`/冷启动/引导/锁屏不弹权限框、不注册。
3. 门关闭时无任何平台推送注册调用、权限请求与 `/v1/devices/push` 请求（含重注册）；门打开且解锁/登录/权限 granted/token 条件满足后按 §1.4 幂等注册；权限未决定/被拒即使默认 `enabled=true` 也不自动调平台注册或请求权限；core token 刷新/同步路径不弹系统权限框；重复/并发触发幂等去重，显式关闭已落盘优先于在途权限回调。
4. 关闭推送：调平台 `PushRegistrar::set_enabled(false)` 立即持久化 `enabled=false`（不撤销 OS 权限、不清 token，`current_token()` 仍可用）；在线时服务端 `push_enabled=0`；离线时保留 `pending_unregister`，门开重试至成功；服务端不向 `push_enabled=0` 推送；用户显式关闭后不自动翻回 `true`。
5. 权限丢失与恢复：已授权后系统变 denied/undetermined 时 `enabled` 保持 `true`（`reconcile_push_foreground` 等不静默写 Disabled），不注册并 best-effort `{enabled:false}` 注销（离线/门关 pending）；恢复 granted 后自动重新注册 `{enabled:true}`。登出在线时先 best-effort 注销再清会话，注销失败不阻塞登出；离线/注销失败/**门关未发请求**残留按 §1.3 已知风险处理（不得宣称自动兜底）；新登录同一地址全部 token 被清且旧 access token 不能重新注册推送；本地擦除/duress/残留清理前 best-effort 注销（duress 不发起）、本地**清 intent key 回 Unset（解析 `enabled=true`，不是写 false）/`pending_unregister=false`**、不撤销 OS 权限/不清 token；账号删除 worker 含末尾补扫且失败重试/失败关闭。
6. 端点：鉴权（含旧 access token 401）/字段校验/限流 30 次每 60 秒/幂等/换账号改绑/同平台轮换替换/关闭幂等/关闭按 address+platform 停用（token 轮换后旧行也被停用）/未知字段 400/响应不回显 token/错误体符合既有形状。
7. 触发：仅首次成功插入（含新建待接受请求 `requestPath`）且 D1 提交后触发一次，请求与普通消息同通用文案；幂等重试不重推；被拒/拉黑/插入失败不推；任何投递异常不影响 202。
8. payload 快照：APNs 分两态——**(a) 规范 22 字符 base64url `mid`**：`aps` 含 `alert.loc-key`/`content-available: 1`/`sound: "default"` 且**必须** `mutable-content: 1`，顶层含 `mid`；**(b) 无/非法 `mid`**：保持旧 payload（`aps` 仅 `alert.loc-key`/`content-available`/`sound` 三字段、无 `mutable-content`，顶层省略 `mid`）仍投递且不触发 NSE；两态均禁止 `aps.badge`/`thread-id`/按会话 `apns-collapse-id`/内容/peer/条数/会话 ID 字段。FCM 不变：`data` 仅 `{"v":"1"}` 或 `{"v":"1","mid":"<id>"}`、顶层 `message.notification` 仅通用英文回退 `title`/`body`、`message.android.notification` 仅通用本地化键 `title_loc_key`/`body_loc_key` 且 `android.priority` 为 `"HIGH"`、无 badge/mutable-content/内容；请求消息与普通消息同文案；`header.id` 非法/缺失时省略 `mid` 且不带 `mutable-content` 仍投递。
9. 失效清理：APNs 410/对应 400、FCM 404/结构化 `details[].errorCode` allowlist 对应 400 精确删除（限定 address，禁止按 message 子串/宽泛 `INVALID_ARGUMENT` 删除）；403/401 不删 token；429/503 有界重试且 `Retry-After` 超预算直接放弃、单次 fetch 超时 ≤5 秒；凭据缺失跳过投递且日志有脱敏告警。
10. 日志/证据扫描无 token、完整地址、密钥、JWT、消息内容、`mid`/消息 ID 原文及 fetch 异常原始 message/stack/URL；staging 配 sandbox、production 配 production，无跨环境混用；`SessionEnv::push_registration` 无默认实现且 2 壳+全部测试夹具已补齐；`PushRegistrar::current_token` 注释/实现/测试已同批更新。
11. 提示/重提示（§1.6，UI/壳层验收）：冷启动未就绪瞬间/引导过程（条款、创建/导入、助记词、密码、昵称）/锁屏/后台/门关/登录或支付**或发送**关键流程中零权限框；**新建/导入身份首次进入可交互 Chats 的统一检查**：先 `probe1`（`GET /v1/health`），无论成功/失败进入 `notify`；仅通知权限未询问/`undetermined`/`notDetermined` 且可请求时**直接自动触发系统通知权限框**（有推送控件走 D31 `push_set_enabled(true)`；能力缺失回退 `platform.requestPermission("notifications")`），不先展示应用内强推荐层/自绘说明页/权限列表页/「开启通知/暂不开启」按钮；已允许/已拒绝/受限静默跳过，平台通知权限不支持/不可请求静默跳过；30s deadline 超时后重读一次（真实 granted/denied/受限按结果、受限归入 denied，否则按 timeout/跳过、不记 denied）、迟到结果忽略、不二次弹框；结果写 `keel.pushPrompt.v1`（允许 `recordStrongPromptShown`；拒绝 `recordStrongPromptDenied` 7 天冷却不记忽略；超时/跳过/不可用/关闭划走 `dismissStrongPrompt` 即 `strongShown=true`、`ignores+1`、7 天冷却）；`probe1Ok`→`done` 写 `completed`，`probe1Fail`→`probe2`；完成后聊天列表不立即补弹强/弱提示；已有身份无 pending 引导标记不触发该统一检查。**运行期强推荐（无 pending 时的兜底/既有路径）**：条件满足（`enabled=true`、`permission=undetermined`、`strongShown=false`、解锁/前台可见/门开/主界面就绪/非统一检查/非引导或关键流程）时每安装最多展示 1 次（不因每次启动重复弹，条件不满足只顺延不消费），模态/底部弹层/全屏说明，主按钮「开启通知」经 `push_set_enabled(true)` 触发系统框，次按钮/遮罩/返回不调平台、不改 `enabled`、不阻断使用，计入忽略 1 次并启动 ≥7 天冷却。**弱提示**：`strongShown=true`、permission 为 `undetermined/denied`、`ignores<2`、`now>=cooldownUntil`、每前台会话至多 1 条、统一检查 active 时不展示；通知页/首次收发消息 inline 等所有入口共用同一冷却与计数，展示即启动 7 天冷却（不增忽略），关闭/忽略 `ignores+1`+7 天冷却，Open Settings 视为已处理（7 天冷却、不增忽略），累计忽略 2 次后停止弱提示仅保留 Settings → App permissions 常驻入口；Settings → App permissions 通知行二态（已开启/未开启），未开启未询问可请求走 D31、否则 `openAppSettings("notifications")` 返回前台重检。iOS 拒绝后不反复请求系统框、仅 Open Settings + ≥7 天冷却非阻塞重提示（每前台会话至多 1 条、累计忽略 2 次后停止仅 Settings）；Android 13+ 仅用户主动点按且 ≥7 天冷却可再请求**一次**，仍拒返 `NOTIFICATION_DENIED`、不注册、不翻转意图；应用级关闭 `enabled=false` 时 core 不自动恢复（当前共享 UI 不提供应用级通知开关，语义保留；如未来提供仅设置页/常驻入口/≥14 天可忽略提醒且每前台会话至多 1 条、累计忽略 2 次停止，用户点按才开启）。
12. 点击直达（方案 A，v11）：payload `mid` 仅来自现有消息 `header.id`（22 字符 base64url）；壳→UI 复用 `push-wake { messageId? }`；UI 在内存单槽 pending target（latest-wins，TTL 10 分钟，不显示/不落盘/不日志），跨当前锁屏保留一次但锁屏/未解锁不消费，解锁+门禁通过+Chats 列表就绪后启动总 8s 查询窗口（自首次查询起算，不重置/不延长）并调 `message_peer_get`：窗口内结算的 `accepted` 立即直达目标会话并定位，`blocked` 立即打开会话显示现有 blocked 提示；仅严格空 plain-object `{}`（非数组、无自有键，null 原型空对象计入；其余畸形对象/异常 fail-closed 立即回退；本地未命中）在窗口内按 `[250,500,1000,1500,2000,2000]`ms 退避重试（此后保持 2000ms、受窗口剩余裁剪），单次查询超时 `min(5s, 窗口剩余)`；订阅既有 `message-received` 仅在内存比对 `payload.messageId === pending.messageId` 时立即重试（查询在途则 `{}` miss 后 0ms 立即重试；不延长窗口、不占退避槽，不匹配/缺字段/非法忽略）；`requested`/`rejected`/`none`/未知 relation/非法地址/缺字段（非精确 `{}`）/reject/throw/timeout 立即回退；到达时已到 deadline（`now >= deadline`，窗口到期）的任何结果——包括 `accepted`/`blocked` 与 miss——均回退 Chats 根列表并刷新（每 target 仅回退一次）；TTL 10 分钟仍自入队计，无新 IPC/事件/版本（`message_peer_get` 为既有 v11 命令、`message-received` 为既有事件）；入队后再次锁屏/登出/AUTH_FAILED/会话失效（第三界面）/擦除/仅本地删/duress/账户删除开始或完成/删除门控/TermsGate/Onboarding/换账号/服务端地址变化立即清空；删除门控/TermsGate 打开时新点击丢弃 `messageId` 仅普通刷新；前台通知抑制横幅且点击直达不适用；`message_peer_get` 只读本地 DB、不联网不解密、只返回 `address`+`relation`、非法 id `INVALID_INPUT`、无有效行/账号不匹配 `{}`；Android 私有 prefs 仅 `wake_pending`/`wake_pending_mid`/`wake_pending_at`，10 分钟 TTL、一次消费即删、历史重放清 `mid` 不写 pending、不含内容/peer/地址/token、不日志。
13. 已送达通知清除（客户端生命周期，2026-12-23；不新增 IPC 命令/事件/错误码，该清除机制不改 payload/服务端、不引入 badge 字段/不改角标值——iOS 角标由 §3.1a 独立负责；仅 ready 的 false→true 上升沿清一次本 App 全部已送达通知，ready 持续期间新到通知不被清；ready 失败关闭（App 前台且可交互 + vault 已解锁 + 门禁：`ui_ready`、非软锁、网络门开启、非 invalidation、无删除门控、TermsGate 未过期；Android 需原生前台授权，iOS 主队列需 `UIApplicationStateActive`；terms 读取失败 fail-closed）；冷启动未解锁、锁屏、引导期、门禁关闭、TermsGate/删除门控、软锁均不清；后台/失活、锁定、软锁、invalidation/`force_invalidate_lock`、本地擦除、duress、成功登出等 reset 后重新布防，下一次 ready 上升沿再清；Android 成功登出 reset，iOS 成功登出在 `finish_successful_logout` 调 `scanner::lock_vault()`（扫描器锁）并在 marker 清理成功时 `rearm_delivered_clear()`（完整 UI 登出随后经 `vault_lock(manual)`→`lock_with_reason` 锁定 vault 并再次 rearm，ready 回落，下次 ready 上升沿清），登出清理失败保持 fail-closed；删除门控重锁为 iOS 显式 rearm，Android 由 eligible 阻断并在后续评估/擦除时 reset；Android core `notifications_ready_generation`（owner 边沿 CAS）+ `notifications_generation`（reset epoch）+ `notifications_clear_gate` 串行 gate，`KeelPlatform.clearDeliveredNotifications(context, expectedGeneration)` 同步复核前台+generation 后 `NotificationManager.cancelAll()`，manager 不可用/不匹配/异常 fail-soft false、单边沿不重试，不新增 `Java_com_*` 导出，仅固定脱敏日志 `notifications.clear reason={reason} result={result}`（无内容/mid/地址/token）；iOS `PushBridgeLogic` 纯 C 状态机 `ready=app_active&&unlocked&&gate_ready`，主队列 execute-check（Active+generation+`was_ready`）后 `UNUserNotificationCenter.removeAllDeliveredNotifications()`，rearm 覆盖 `willResignActive`/`lock_with_reason`/SoftLock/`force_invalidate_lock`/`relock_for_delete_marker_async`/`erase_local_data`/duress wipe/`finish_successful_logout`（成功登出，marker 清理成功时），不触碰角标/不改角标值，无敏感日志；iOS ObjC++ 仅 syntax-only 不构成验收通过，须构建+真机验收；清通知不改变推送注册/权限/网络/pending target 状态，不触碰其它 App；与点击直达并存：点击通知进入 App 后若 ready 上升沿成立清全部本 App 已送达通知，但该点击的 `messageId` target 仍按 §1.3 通知点击规则消费；单纯点开会话/读消息不额外清通知。

## 8. 实现约束（评审确认）

以下两点为实现所必需、已随 david 评审确认的约束：

1. `/v1/devices/push` 仅接受该地址当前最新签发的 access token（旧 access 返 401），依据 auth access token `issued_at` 严格递增规则（`handleVerify` 的 `max_issued + 1`，见 §2.1 与 §4.2）；实现采用 `resolveLatestAccessToken`，`AccessContext` 无需改动；两语句实现带来的极小并发竞态（并发 verify/refresh 交错）非阻断、可接受，单条 SQL 自带子查询亦可接受。同设备 refresh 后旧 access 在下一次同步前可能 401，客户端按既有 `authorized_json` 刷新一次重试/下次触发点重试，属预期、不误登出；被顶号旧设备刷新失败则按鉴权失败登出。该约束防止新设备顶号后旧设备在旧 access 过期前用 §1.4 前台/刷新触发重新登记推送。
2. `enabled=true` 注册成功后同 batch 删除同 `address`、同 `platform` 的旧 token 行（token 轮换替换），匹配 MVP 单设备口径并避免轮换后重复通知。

## 9. 首期不做（P3 后置）

- **Preview**：服务端不可读加密预览需要在 NSE 基础上新增每设备通知公钥、信封内加密预览块及新契约/密钥管理/安全评审；按 `docs/tech/requirements.md` §2.7 属第二阶段，首期以通用文案替代。本批 NSE 仅用于本地角标账本（§3.1a），不改变通知文案、不解密、不读取内容。
- **Sound 应用级开关**：首期不提供开关与设置字段，使用系统默认提示音/默认通知渠道；Android 通知渠道声音创建后不可变，若后续要做需切换渠道或自定义通知，另案并同步 UI/契约与 `CONTRACT_VERSION`。
- 届时如新增设置字段，需按 IPC 契约流程升版（当前基线 v14；方案 A 的 `message_peer_get`、v12 的 `account_delete_unlock`、v13 的 `blocked`/`BLOCKED` 与 v14 删除 `vault_export_wallet_key` 已计入；本次 NSE 角标口径不改变版本）并同步 `contract_dump`/`check:contracts`、`docs/design/ui.md` 与隐私文案。
