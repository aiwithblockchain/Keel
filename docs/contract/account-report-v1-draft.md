# 举报与账号删除契约增量（2026-12-12）

> 2026-12-12 新增 2 条 IPC 命令：`report_submit`、`account_delete`；2026-12-21 新增 `account_delete_status`（状态轮询），命令账本 60 → 65（旧表 61 为未同步快照），`CONTRACT_VERSION` 9 → 10；2026-12-23 v11 增 `message_peer_get`（66）、v12 新增 `account_delete_unlock`（删除恢复锁定态专用正常密码解锁），命令账本 66 → 67、`CONTRACT_VERSION` 11 → 12，事件与错误码数量不变（14 / 23）；2026-12-24 v13 增 `blocked`/`BLOCKED`（错误码 23→24，命令仍 67）；2026-12-25 v14 删除 `vault_export_wallet_key` 与 `VaultExportWalletKeyResponse`（命令 67→66），事件 14、错误码 24 不变；**2026-12-25 v15 举报简化**：`ReportSubmitRequest` 收敛为 `{ peer, category }`，删除 `ReportTarget`/`includePlaintext`、消息级举报、证据/明文/envelope、R2 写入与 `report_access_log`，服务端 `0020_report_rework.sql` 重建最小 `reports` 与 `address_enforcement`；条款/隐私文案与生效日期 2026-12-25 已更新；开发阶段暂维持 `TERMS_VERSION=1`（2026-12-26 用户决定，TS/Rust 两侧同步），发布前再统一升版到 2 并要求重新接受。**当前基线 v15 / 66 / 24**（命令 66、事件 14、错误码 24、WS 关闭码 10 均不变）。DTO 落在 `crates/keel-contracts/src/{report,account,terms}.rs` 与 `packages/contracts/src/{report,account,terms}.ts`。
>
> 依据：[产品需求 10.2 / 10.6 / 10.8 / 10.14](../product/requirements.md)、[技术要求 2.5.3–2.5.7](../tech/requirements.md)、[技术要求 2.11.3](../tech/requirements.md)（G3 删除签名）、[举报简化 UX/实现计划](../design/report-simplification-hifi-20261225.md)、[举报简化文案表](../design/report-simplification-copy-20261225.md)、[IPC 矩阵](ipc-matrix.md) CH-01/CH-04/CH-07/CH-08 与 ST-01–ST-02。

## 1. 举报：`report_submit`

### 1.1 请求

```ts
type ReportCategory = "spam" | "harassment" | "csam" | "other";

interface ReportSubmitRequest {
  peer: string;              // 被举报地址（规范化由内核/服务端 parseAddress 校验）
  category: ReportCategory;  // 选择分类即提交
}
```

- **仅地址级**：`peer` 必填、必须为合法地址；`peer` 不得为举报人自己（禁自我举报）；旧 `target`/`messageId`/`includePlaintext`/`plaintext`/`envelope`/`sentAt` 等字段一律视为未知键 → HTTP 400 `invalid_request`（客户端映射 IPC `INVALID_INPUT`），不做兼容壳。同时出现多余键、缺 `peer` / `category`、`peer` 为空/非法或 `category` 非法均拒绝。
- **分类**：`spam` / `harassment` / `csam` / `other`，小写 wire 值；**四分类同等仅记录**，不再有 CSAM 单独路由、证据分支或最高优先级队列差异。
- 举报只针对地址（peer）：会话标题菜单目标为对端地址，请求卡目标为请求方地址；不存在消息级举报、消息引文或消息目标。
- 服务端不做内容扫描，不承诺处理结果；处置按地址自动阈值执行（见 1.3、1.5）。

### 1.2 响应

```ts
interface ReportSubmitResponse {
  reportId: string;
  receivedAt: number; // 服务端受理时间，Unix ms
}
```

- 客户端只展示举报编号与受理时间 + `report.receiptNote`；**不提供状态查询**（I8 已关闭（2026-12-18 用户拍板不做），`report_status` 不实现）。
- 同一举报人对同一地址重复举报：`INSERT OR IGNORE` 去重，不推进计数、不改既有 `created_at`；响应回传既有 `report_id`，`receivedAt` 为本次服务端受理时间（`now`）；新建时 `receivedAt = created_at`。
- 无网络时返回 `NETWORK`，UI 明确提示失败，不得伪装成功。

### 1.3 计数、处置与隐私（2026-12-25 举报简化口径）

- **最小记录**：新 `reports` 表仅保存 `report_id`、`category`、`reporter_hash`、`reported_address`、`created_at`，`UNIQUE(reported_address, reporter_hash)`；不再保存消息 ID、信封、明文、`status`/handler/SLA/处置结果等字段。**不写 R2**、不写 `report_access_log`、不保留证据副本。
- **举报人去重**：`reporter_hash = HMAC(REPORT_HASH_SECRET, auth.address)` 与举报限流保持现状（10 次/分钟、50 次/天；`csam` 仅免日限，不影响处置）；同一举报人对同一地址重复举报只记一次，不推进累计。
- **自动阈值**（不同举报人去重累计，四分类同路径）：
  - X=3：禁言 24h（`address_enforcement.state='muted'`，`muted_until = now + 24h`）；禁言期内再次达到阈值不延长 `muted_until`。
  - 禁言期内 Y=5：永久封禁（`state='banned'`，`muted_until=NULL`），不可逆。
  - 24h 禁言到期且未达 Y：下一次举报写入前**惰性清零**该地址的 `reports` 与 `address_enforcement`（`state='muted' AND muted_until <= now`），再从 1 重新计数；每日 cron（`17 3 * * *`，UTC 03:17；production 与 staging 的 `wrangler.jsonc` triggers 均含该每日项，`scheduled` 仅在 `event.cron` 匹配时调用 `cleanupReportState`）兜底清理同一条件。
  - 不设人工审核；`address_enforcement` 读取/判定失败时向外发送路径 **fail-closed**；对外统一通用 `rate_limited` 429（固定 `retryAfter` 1h），不暴露禁言/封禁原因或剩余时间，内部记日志。
- **外发限制**：禁言/封禁仅挡 `/v1/messages`（含新会话首条请求），不影响登录、收信、资料、拉黑/解除；`/v1/media` 不单独加门禁。拉黑 `BLOCKED` 路径独立，不受本表影响。
- **保留与清理**：不再做 180 天保留期删除；未达阈值地址的 `reports` 暂不清理；banned 与计数永久保留；禁言到期记录由惰性清零 + 每日 cron 清除；legacy R2 `reports/` 对象由每日 cron（`17 3 * * *` UTC）分批删除（不再写入）。账号删除保留最小 `reports` 与 `address_enforcement`（见 §2.3）；`report_access_log` 由 `0020_report_rework.sql` 删除。

### 1.4 错误

| 错误 | 场景 |
|---|---|
| `INVALID_INPUT` | 请求形状非法：缺 `peer` / `category`、多余键（含旧 `target`/`messageId`/`includePlaintext`/`plaintext`/`envelope`）或反序列化失败、`peer` 非法/空串、`peer` 为举报人自己、`category` 非法；服务端 HTTP 400 `invalid_request` 由内核映射为本 IPC 码 |
| `NETWORK` | 离线/请求失败；可重试，重试沿用同一 DTO |
| `RATE_LIMITED` | 举报限流：每举报人 10 次/分钟、50 次/天；`csam` 仅免日限；以及外发被 `address_enforcement` 拒绝时返回的通用限流错误（HTTP 429 `rate_limited`，固定 retryAfter 1h，不区分原因） |
| `AUTH_FAILED` | 会话失效，需重新登录 |
| `INTERNAL` | 其它内部故障 |

**层次区分**：内核不再读取本地消息/明文/信封，也不做 `INVALID_INPUT` 消息→地址回退；内核只校验 `peer` 合法与禁自我举报并提交 `{ peer, category }`。服务端对旧键、未知键、非法地址、自我举报统一 HTTP 400 `invalid_request` → 客户端映射 IPC `INVALID_INPUT`（`crates/keel-session/src/messaging/http.rs`），UI 展示 `report.errorInvalid` 短句并留在面板重试。

### 1.5 HTTP 映射（服务端已拍板；2026-12-25 v15）

`POST /v1/report`（access token）：

```json
{
  "peer": "kl1…",
  "category": "harassment"
}
```

- 请求体仅允许两键 `peer`、`category`；任何旧键（`target`/`messageId`/`sentAt`/`envelope`/`includePlaintext`/`plaintext` 等）或未知键一律 HTTP 400 `invalid_request`（fail-closed，不做旧客户端兼容）。
- `peer` 规范化/合法性校验与禁自我举报按 `parseAddress`；非法/空/自举报 400 `invalid_request`（客户端映射 IPC `INVALID_INPUT`）。服务端不访问本地消息、明文或 envelope，不写 R2、不写访问日志。
- 请求体很小（无 envelope/明文）；响应 `{ reportId, receivedAt }`；四分类走同一路径。
- 举报状态查询不做（I8 已关闭，2026-12-18 用户拍板；维持回执口径）。
- 服务端 `handleReport` 处理顺序见 [举报简化 UX/实现计划](../design/report-simplification-hifi-20261225.md)：校验 → 限流 → 惰性清零过期 muted → `INSERT OR IGNORE` → 计数 ≥5 banned / ≥3 且无 active mute → muted now+24h；阈值判定失败仅内部记日志、不回滚举报。
- **条款版本口径（开发阶段暂维持 1）**：当前 `TERMS_VERSION=1`（`packages/contracts/src/terms.ts` 与 `crates/keel-contracts/src/terms.rs` 同步，`contract_dump` 输出 `termsVersion: 1`；2026-12-26 用户决定开发阶段暂不升版，避免既有测试设备被条款门禁拦截）；举报简化条款/隐私文案与生效日期 2026-12-25 已更新（应用内 `i18n.ts` 与公开站点 `site-keel` 已落盘）；发布前再统一升版到 2 并要求重新接受（`acceptedVersion=1 < currentVersion=2` 时走既有 terms 门禁，接受后写 2）。

## 2. 账号删除：`account_delete` / `account_delete_status` / `account_delete_unlock`

### 2.1 请求与响应

```ts
interface AccountDeleteRequest {
  password: string;
  deleteServer: boolean; // false = 只清本地，不发请求、无 taskId
}

interface AccountDeleteResponse {
  taskId?: string;
  acceptedAt?: number;    // Unix ms
  alreadyAccepted?: boolean;
  nonce?: string;         // 规范化 base64url，16..=32 字节；server 2xx 必返
}

type AccountDeletePhase =
  | "none" | "pending" | "running" | "done" | "failed" | "unconfirmed";

interface AccountDeleteStatusResponse {
  phase: AccountDeletePhase;
  taskId?: string;
  acceptedAt?: number;    // Unix ms
  updatedAt?: number;     // Unix ms
  completedAt?: number;   // Unix ms，终态时出现
}
```

- `password` 只用于本地校验；DTO 必须 Zeroize/ZeroizeOnDrop，Debug 只输出 `delete_server`，不得记录密码。
- 本地密码错误返回 `AUTH_FAILED`，不发起任何网络请求、不擦除。
- `deleteServer=false`：只做本地擦除（可离线）；响应所有字段缺省（`{}`）。
- `deleteServer=true` 且在线：先取 `purpose=delete` 挑战、签名提交；服务端 2xx 必返 `taskId`、`acceptedAt`、`nonce`（规范化 base64url）。首次受理时 `nonce` 回显请求中的 nonce；命中同址 **active**（`pending`/`running`）删除任务时 `alreadyAccepted=true` 且 `nonce` 为该既有任务的 nonce。**受理 ≠ 完成**：客户端不得在 2xx 后立即擦本地，必须进入两阶段进度并轮询 `account_delete_status`，仅在 `phase="done"` 后执行本地擦除并回到首启（详见 §2.3、§3）。
- `deleteServer=true` 且内核发起请求前判定离线（网络门关闭、请求从未发出）：返回 `NETWORK`，**不擦本地**、保留签名钥匙与删除会话，不静默降级为只清本机；离线时只有显式 `deleteServer=false` 可只清本机。
- `deleteServer=true`，已发起请求但失败/超时：返回 `NETWORK`，**不擦除本地**、保留签名钥匙与本地删除会话（地址+nonce），用户在进度页重试查询/重新提交；不得静默降级为只清本地（服务端可能已受理，静默擦除会变成不可恢复状态）。
- 自毁（duress）密码在删除流程中一律按 `AUTH_FAILED` 处理，不删除、不擦除；自毁口令的静默擦除只在解锁场景触发（见 tech 2.6.4），两者不得混用。删除恢复页遇到 vault 锁定时必须调用专用 `account_delete_unlock`（§2.5）再重试 `account_delete`，不得调用普通 `vault_unlock`。
- 顺序红线：服务端删除路径下，本地擦除会销毁签名钥匙，**仅当服务端状态为 `done`（或仅清本机路径）才允许擦除本地**；任何情况下不得先擦本地再提交/等待服务端完成。

### 2.2 G3 签名与幂等（引用 2.11.3）

- 域标签 `keel/account/v1`；签名消息 = `UTF-8("keel/account/v1") || 0x00 || canonical_cbor`（与 G1 同构，`0x00` 分隔符不可省）；canonical CBOR 对象 `{act:"delete", pk:bstr(33), ch:bstr(32), nonce:bstr(16..=32)}`；k256 ECDSA/SHA-256、64B `r||s` low-S、base64url 无填充。**G3 向量与签名输入不变**。
- `/v1/auth/challenge` 的 `purpose` 为可选字段（默认 `login`，删除固定传 `delete`）；challenge 与用途绑定，不能跨用途重放，首次 verify 原子作废；失败重试重新取 challenge、复用同一客户端 nonce（客户端在提交前生成并持久化该 nonce）。
- 幂等先于验签：服务端按地址查 `deletion_jobs` 中 **`status IN ('pending','running')`** 的 active 任务（同 nonce 优先）：命中直接返回同一 `taskId`/`acceptedAt`/`nonce` 与 `alreadyAccepted=true`；幂等命中本身不校验、不消费当前 challenge，但受理即统一吊销现有挑战/会话（首次及 `alreadyAccepted` 命中均吊销该地址全部 challenge（含当前 challenge）、access/refresh/refresh_rotations 并踢旧 WS 4409），因此当前 challenge 行会被删除而非保留为未消费（服务端测试断言其行被删除）；`alreadyAccepted` 仅并发在途请求（已过鉴权后在受理窗口内进入 handler）可达，非并发重试一律走状态端点 `POST /v1/account/delete/status`；`done`/`failed` **一律不命中**，按新删除意图走完整验签并新建任务（`done` 后同一助记词重建账号再删，生成新 nonce、新建任务）。
- `deletion_jobs` 独立于账号数据保留：active 任务持续重试直到成功，不设 7 天按龄转 `failed`；`done`/`failed` 回执保留 **30 天（可配置）** 仅用于审计/回执清理，不参与幂等判定。幂等不因任务超过 7 天失效。
- 状态查询凭据为客户端持久化的 `(address, nonce)`（见 §3）；`alreadyAccepted` 回传的 `nonce` 用于多端/并发命中时改写本地标记。

### 2.3 本地擦除范围与两阶段进度

服务端删除（`deleteServer=true` 且请求已发起）必须分两阶段展示，期间停在删除进度页，禁止重登、恢复购买、购买与返回：

1. **阶段一「服务器数据正在删除…」**：受理后展示等待动画并轮询 `account_delete_status`（建议立即查询一次，之后 1s→2s→4s→8s 封顶 5–10s；断网/限流继续等待并自动重试，不擦本地）。`phase` 为 `pending`/`running` 时继续保持阶段一；长时间未完成继续停留进度页并提示保持在线，不做 7 天本地 pending 提醒，不放弃本地密钥。
2. **阶段二「本地数据正在擦除…」**：仅当 `phase="done"` 后切换阶段二并执行本地擦除：
   1) 切断网络并取消所有 HTTP/WS；
   2) zeroize 内存密钥与明文；
   3) 删除 keystore 文件与系统钥匙串/Keystore 中的 MWK、设备令牌、生物识别包裹；
   4) 删除消息库（含 `-wal`/`-shm`）、媒体密文、`media-tmp` 全部子树；
   5) 清 WebView localStorage/IndexedDB/Cache/cookies；
   6) 重置设置（含缓存周期）并回到首启。
   - 凭证擦除采用与 duress 共用协议与失败关闭闩锁（见 [技术要求 2.6.4 · duress 与账号删除共用凭证擦除与失败关闭协议](../tech/requirements.md)）；本 6 步为业务步骤概览。
3. **失败/未确认/杀进程恢复**：`phase="failed"` 或 `unconfirmed`（HTTP 404）时留在进度/重试页，展示可重试（重新获取挑战并复用同一 nonce）且不擦本地；断网/超时同样不擦除。App 被杀或重启后先读本地删除会话标记（地址+nonce，收到响应后补 taskId）并恢复阶段一进度页，凭 nonce 可免解锁轮询；仅本地删除路径（显式 `deleteServer=false`）不进入此流程。

服务端删除范围（仅 `deleteServer=true`）：目录、会员与 StoreKit 映射、登录会话与挑战、设备与推送令牌、消息/关系/请求/拉黑、R2 媒体（`m/`）与头像（`avatars/`）；`app_store_notifications` 按合规/自然过期保留；**最小举报记录 `reports`（仅被举报地址、分类、时间、举报人哈希）与处置表 `address_enforcement` 不随账号删除**（防删号绕过举报处置；`address_enforcement` 中的 muted 到期由惰性清零 + 每日 cron 清除，banned 永久保留；`reports` 无固定期限清理）；`report_access_log` 已由 `0020_report_rework.sql` 删除；legacy R2 `reports/` 由每日 cron 分批清理，不再写入。执行约束：

- worker 采用 `running` 状态与租约（`lease_until`/`lease_owner`）条件抢占，cron 与受理后 `waitUntil` 立即推进并发安全；终态条件更新防 `done` 回退；失败持续退避重试（`min(attempts×5min, 60min)`），不设 attempts 上限。
- R2 对象按批删除（单次 ≤1000 keys），**确认 R2 删除成功后再删对应 D1 行**；R2/头像删除失败不得置 `done`，返回重试。
- 删除末尾补扫全部相关表并做残留校验（accounts/access/refresh/challenges/push/messages/media/membership 等无残留）；有残留则重试而非 `done`。
- 受理成功即吊销 token、关闭该地址旧 WS（4409）；pending/running 期间阻断重新登录/刷新/购买/ASSN/push（错误面见 §2.4）；`done` 后不再阻断，同助记词可重新注册新账号。
- `done` 前更新 `completed_at`；结果通过状态端点查询，不通过推送。

### 2.4 错误

| 错误 | 场景 |
|---|---|
| `AUTH_FAILED` | 本地密码错误、自毁密码（一律按 `AUTH_FAILED`，不擦除）或服务端签名校验失败；`account_delete_unlock` 仅认正常密码，自毁/错误密码均返回此码 |
| `VAULT_LOCKED` | vault 未解锁，无法取签名钥匙（`account_delete_status` 可由 shell 在锁库时调用；删除恢复锁定态先调 `account_delete_unlock`） |
| `FORBIDDEN` | `account_delete_unlock` 无有效删除会话标记（marker missing） |
| `VAULT_UNINITIALIZED` | `account_delete_unlock` 时本地无 vault |
| `NETWORK` | 在线删除已发起但失败/超时，或状态轮询网络失败，或 `deleteServer=true` 请求前离线/网络门关闭：返回错误、不擦除、可重试；**不得**转为“只清本地”的静默成功；仅显式 `deleteServer=false` 可离线只清本机（见 2.1） |
| `NOT_FOUND` | 无（状态端点 404 由内核映射为 `phase="unconfirmed"`，不是命令错误） |
| `RATE_LIMITED` | 状态端点/删除端点限流（带 `retryAfterMs`） |
| `INVALID_INPUT` | 请求/响应形状非法（如状态端点 400） |
| `INTERNAL` | 擦除、存储或其它内部故障 |

- **无新增 IPC 错误码**（维持 24 个，全部复用现有码表）；命令 v11 后 66、v12 后 67、v13 仍 67、v14 删除 `vault_export_wallet_key` 后 66、v15 举报简化不增删命令仍 66（当前基线 v15 / 66 / 24）。
- 状态查询 HTTP 映射（内核）：200 → 按 `status` 映射 `phase`；404（未知/不匹配）→ `phase="unconfirmed"`；429 → `RATE_LIMITED`；400 → `INVALID_INPUT`；网络失败 → `NETWORK`。
- 服务端 pending/running 期间拦截（HTTP 层，复用现有错误码）：`/v1/auth/challenge`、`/v1/auth/verify`、`/v1/auth/refresh` 返回 403 `forbidden`；access token 路由返回 401 `unauthorized`；WS 新握手 4401、已建旧连接 4409；`/v1/membership/appstore` 与 `/v1/devices/push` 返回 409 `conflict`；ASSN 通知按 `orphaned` 处理不写数据。`done` 后不再拦截。

### 2.5 删除恢复锁定解锁：`account_delete_unlock`（2026-12-23 v12）

- 请求 `{ password: string }`（敏感参数必须 Zeroize，不得记录/日志），响应 `VaultStatus`；无新增 DTO 或错误码。
- 仅当存在有效删除会话标记时可用：命令入口 guard 与 shell `lock_ops` 临界区内各复核一次 marker；`Valid` 才继续，`Missing` → `FORBIDDEN`，`Suspicious` → `INTERNAL` 并置 shell `erase_failed` 失败关闭 latch。
- 仅验证正常密码槽位/正常 payload（内核 `Vault::unlock_normal` / `verify_password`，session `unlock_for_delete`）：**不调用普通 `Vault::unlock`**，自毁密码或错误密码一律 `AUTH_FAILED`，不擦除、不锁定、不写 wipe/删除 marker、不改 push/网络/生物识别/preview；已解锁状态下输入自毁/错误密码同样保持已解锁，不改变解锁态/凭证/标记/push/网络门等状态（iOS `account_delete_unlock` wrapper 对非 `Ok(Unlocked)` 结果仍会停止现有 WS；Android 仅在 `spawn_blocking` `JoinError` 时停止现有 WS）。
- 锁定时正确正常密码可解锁 vault 并返回 `VaultStatus`；已解锁时正确正常密码仅校验通过并返回当前 `VaultStatus`。
- 空/未初始化 vault → `VAULT_UNINITIALIZED`；`wipe_failed`、存储/keystore 内部故障 → `INTERNAL`；错误密码/自毁密码 → `AUTH_FAILED`。
- 与普通 `vault_unlock` 隔离：不启动 scanner、不打开 network gate、不构建/启动 messaging 或 WS、不清已送达通知、不执行普通解锁后副作用；与锁操作共享 `lock_ops` 串行并在锁内复核 marker；4409 gate 活跃时成功解锁仅记录 fresh-unlock proof（由 `session_login_preflight` 消费，`account_delete`/`begin` 不消费 proof），不启动普通解锁后副作用。UI 在 `account_delete` 返回 `VAULT_LOCKED` 时调用本命令；无 4409 gate 的在线删除恢复由 UI 在解锁成功后调用 `networkEnable` 打开网络门，再重试 `account_delete`（4409 gate 下网络门保持关闭、`account_delete` 走 Direct）；否则 `account_delete` 在 `!invalidation_active && !network_enabled()` 返回 `NETWORK`。
- 删除会话 marker 有效（`Valid` 或 `Suspicious`）期间，双壳普通 `messaging()` 在 `ensure_erase_settled` 后按 marker guard 返回 `FORBIDDEN`：无 4409 gate 时 `network_enable` 仍只打开内核网络门并返回 `{enabled:true}`，但不构建 messaging service、不启动 WS/前台 reconcile/push 同步，iOS purchases replay 因 `replay_block_reason = "account_delete"` 被跳过且 pending entry 保留；`account_delete` 在线提交与本地擦除使用的 `messaging_for_remediation()` 旁路不受影响；marker 清除后恢复正常。复用 `FORBIDDEN`，不新增 IPC 命令/事件/错误码。

## 3. 删除进度与状态查询（2026-12-21 新增）

### 3.1 IPC 命令 `account_delete_status`

- 命令名 `account_delete_status`（命令账本 60→65〔旧表 61 为未同步快照〕），无请求参数（不新增 request struct）；shell 可在 vault 锁定状态调用（仅查询本地删除会话/服务端状态，不需要解锁签名密钥）。
- 响应 `AccountDeleteStatusResponse`：`phase: "none" | "pending" | "running" | "done" | "failed" | "unconfirmed"`，可选 `taskId`、`acceptedAt`、`updatedAt`、`completedAt`（camelCase；可选字段缺省省略，`phase` 必返）。
- `phase` 来源：`none` = 本机无删除会话/未受理；`pending`/`running` = 服务端返回同名状态（阶段一等待）；`done` = 服务端确认删除完成（进入本地擦除阶段二）；`failed` = 服务端失败终态（本地不擦除，可重试）；`unconfirmed` **仅内核本地映射** HTTP 404，表示凭据在服务端查不到任务（未受理/已过期清理/非本机发起），UI 可引导重试重新提交（不擦本地；不提供返回/重新登录/进入主界面）。
- 轮询节奏由内核/UI 控制（建议立即一次、之后 1s→2s→4s→8s 封顶 5–10s；断网/429 退避重试并保持进度页）。

### 3.2 HTTP 状态端点

`POST /v1/account/delete/status`（`requiresAccess: false`，无需 access token）：

- 请求体仅 `{ "address": "<地址>", "nonce": "<规范化 base64url，16..=32 字节>" }`；未知字段一律拒绝。畸形 JSON/字段类型错误/nonce 非规范化或长度越界 → 400 `invalid_request`。
- 按 `(address, nonce)` 查 `deletion_jobs`，取 `accepted_at` 最新一条（迁移 `0019_account_delete_status.sql` 加 `(address, nonce, accepted_at)` 索引及 `lease_until`/`lease_owner`）；未知或不匹配统一 404 `not_found`，不区分地址/任务存在性，防枚举。
- 成功 200 仅返回最小字段：`{ "status": "pending"|"running"|"done"|"failed", "acceptedAt": number, "updatedAt": number, "completedAt"?: number }`；**不返回**地址、taskId、attempts、last_error、token 或内部错误串。
- 限流 429 `rate_limited` + `Retry-After`，120 次/分钟/IP；所有响应（含 4xx/429）`Cache-Control: no-store`。
- 凭据语义：`nonce` 为客户端提交前生成并持久化的高熵值（128-bit 以上），也是任务恢复凭据；与 `alreadyAccepted` 返回的既有任务 nonce 配套使用。服务端不提供按 taskId 或仅按地址的查询面。

### 3.3 与受理/worker 的联动

- 受理成功即吊销该地址 access/refresh/challenge 并关闭旧 WS（4409）；pending/running 期间阻断登录、刷新、鉴权、购买与推送（见 §2.4），ASSN 通知不重建账号/会员；`done` 后解除阻断。
- worker 租约与条件更新见 §2.3；`done`/`failed` 回执保留 30 天（可配置）后清理，`pending`/`running` 永不按龄清理或转 `failed`。
- 受理响应丢失或杀进程后，客户端凭本地持久化的 `(address, nonce)` 直接查询状态：命中即可恢复阶段一；404 表示服务端未受理，可在账号仍可用时重新获取挑战并复用同一 nonce 重提。

## 4. 命令与契约同步

| 项 | 旧 | 新 |
|---|---|---|
| `CONTRACT_VERSION` | 9 | 15（10：`account_delete_status` 等；11：`message_peer_get`；12：`account_delete_unlock`；13：`blocked`/`BLOCKED`；14：删除 `vault_export_wallet_key`；15：举报简化 `ReportSubmitRequest={peer,category}`；条款文案更新但开发阶段 `TERMS_VERSION` 暂维持 1） |
| `COMMANDS` | 60 | 66（+`account_delete_status`、`message_peer_get`、`account_delete_unlock`；旧表 61 为未同步快照；v12 = 67，v13 仍 67，v14 删除 `vault_export_wallet_key` 后 = 66，v15 不变） |
| UI 事件 | 14 | 14（不变） |
| 错误码 | 23 | 24（v13 新增 `BLOCKED`，v14/v15 不变） |
| WS close codes | 10 | 10（不变） |
| `TERMS_VERSION` | 1 | 1（开发阶段暂维持 1，TS/Rust 两侧同步；2026-12-25 条款/隐私文案与生效日期已更新；发布前统一升版到 2 并要求重新接受） |

说明：历史增量（2026-12-12 举报/删除命令）已计入上述 60/v9 基线；v10 增 `account_delete_status`（65）、v11 增 `message_peer_get`（66）、v12 增 `account_delete_unlock`（67）、v13 增 `blocked`/`BLOCKED`（错误码 24，命令仍 67）、v14 删除 `vault_export_wallet_key`（67→66）、v15 举报简化（命令仍 66、事件 14、错误码 24；`ReportSubmitRequest` 收敛为 `{peer, category}`、条款/隐私文案与生效日期更新，开发阶段 `TERMS_VERSION` 暂维持 1）；G3 向量/签名不变。`account_delete_status` 无请求参数；`AccountDeleteResponse` 仅新增可选 `nonce`，本地-only 仍序列化为 `{}`。

## 5. 测试与契约向量

- `AccountDeleteResponse`：本地-only 序列化 `{}`；首次受理含 `nonce` 且无 `alreadyAccepted`；`alreadyAccepted` 命中含该任务 nonce；缺省 omits `nonce`；round-trip。
- `AccountDeletePhase`：六个值逐一序列化为精确小写字面量 `"none"|"pending"|"running"|"done"|"failed"|"unconfirmed"` 并可反序列化回来；未知 phase 反序列化报错。
- `AccountDeleteStatusResponse`：完整字段 camelCase（`taskId`/`acceptedAt`/`updatedAt`/`completedAt`）round-trip；仅 `{"phase":"pending"}` 时可选字段缺省省略；缺 `phase` 反序列化报错。
- G3 固定向量：`docs/contract/vectors/account-delete-g3.json`（固定私钥/challenge/nonce、canonical CBOR、签名 hex/base64url，以及 high-S、DER 70B、r=0、s=0、r≥n、s≥n 拒绝样例）；内核与服务端测试共用该路径，本次不变。
- `check:contracts`：当前校验 version 15、commands 66、events 14、error codes 24、ws close codes 10；v10 当时快照为 version 10 / commands 65（旧记 61 为未同步快照），v11 为 version 11 / 66，v12 增 `account_delete_unlock` 后为 version 12 / 67，v13 增 `blocked`/`BLOCKED` 后为 version 13 / 67 / error codes 24，v14 删除 `vault_export_wallet_key` 后为 version 14 / 66 / error codes 24，v15 举报简化后为 version 15 / 66 / error codes 24；G3 固定向量由 server 删除测试（account-delete.test.ts）及 keel-core 固定值单测引用/覆盖、本次不变。
- 举报简化定向用例（v15）：新 `ReportSubmitRequest` 仅 `{peer, category}` 且旧键/未知键/自举报/非法地址拒绝；服务端 `handleReport` 重复举报去重不推进、3 人禁言 24h 不延长、禁言期内 5 人永久封禁、到期惰性清零与每日 cron、四分类同路径、无 R2/access_log；`enforceOutboundPolicy` 通用 429/1h、muted 到期只读放行、读取失败 fail-closed、仅挡 `/v1/messages`；`0020` 迁移旧计数不迁、旧未到期 enforcement 映射 muted、`report_access_log` 删除；account-delete 保留最小 `reports` + `address_enforcement`。
- `account_delete_unlock` 用例：内核仅正常密码槽位（duress/错密码 `AUTH_FAILED`、无擦除/无锁/无 marker/无 push 变更，已解锁态 duress 不打断解锁）；双壳 guard（Valid 必需、Missing `FORBIDDEN`、Suspicious `INTERNAL`+latch、4409 gate 与无 gate 两路径、并发锁/重复尝试）、命令注册与 UI `AccountDeletionPage` 锁定恢复重试（含无 4409 解锁后 `networkEnable` 再重试 `account_delete`）。
- 删除 marker guard 用例（双壳单测）：`Valid`/`Suspicious` marker 且无 4409 时 `network_enable` 返回 `enabled:true` 但仍无 messaging service、WS open、push HTTP 与 iOS replay（`replay_block_reason = "account_delete"`，pending entry 保留）；普通 `messaging()` 返回 `FORBIDDEN`（`resume_messaging` 因 `messaging()` 返回 `FORBIDDEN` 不启动 WS）；remediation 旁路（`account_delete` 在线提交/本地擦除）仍可用；marker 清除后下一次触发点恢复同步。
- 服务端新增/更新用例（Stage 1 落地）：状态端点凭据/404/400/429/no-store、alreadyAccepted 返回 nonce、租约并发/条件终态、R2 批量失败重试、取消 7 天按龄转 failed（超 7 天仍 active）、补扫/残留校验、pending 期间登录/刷新/鉴权/WS/会员/ASSN/push 拦截，以及 `done` 后同助记词重建账号。
