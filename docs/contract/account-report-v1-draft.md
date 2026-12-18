# 举报与账号删除契约增量（2026-12-12）

> 新增 2 条 IPC 命令：`report_submit`、`account_delete`。`CONTRACT_VERSION` 保持 4；命令账本 45 → 47，事件与错误码数量不变（12 / 21）。DTO 落在 `crates/keel-contracts/src/{report,account}.rs` 与 `packages/contracts/src/{report,account}.ts`。
>
> 依据：[产品需求 10.2 / 10.8 / 10.14](../product/requirements.md)、[技术要求 2.5.3–2.5.6](../tech/requirements.md)、[技术要求 2.11.3](../tech/requirements.md)（G3 删除签名）、[IPC 矩阵](ipc-matrix.md) CH-01/CH-04/CH-07/CH-08 与 ST-01–ST-02。

## 1. 举报：`report_submit`

### 1.1 请求

```ts
type ReportCategory = "spam" | "harassment" | "csam" | "other";
type ReportTarget = { messageId: string } | { peer: string };

interface ReportSubmitRequest {
  target: ReportTarget;      // 二选一，必须且只能有一个非空键
  category: ReportCategory;  // 选择分类即提交
  includePlaintext?: boolean; // 默认 false；仅 messageId 目标允许 true
}
```

- **target 二选一**：`{messageId}` 用于消息长按/更多菜单；`{peer}` 用于会话标题菜单与消息请求卡片。同时出现两个键、键为空串、或出现未知键一律反序列化失败（服务端/内核均按 `INVALID_INPUT`）。IPC 层不要求 UI 传 `sentAt`/`envelope`；内核转发 HTTP 时从本地消息记录补充（见 1.5）。
- **分类**：`spam` / `harassment` / `csam` / `other`，小写 wire 值；`csam` 单独路由、最高优先级，不与普通队列混排（服务端行为，客户端只传分类）。
- **附明文**：`includePlaintext` 只是用户勾选意图，**DTO 不携带明文**。内核在 `messageId` 目标且勾选时，从本地库取出该消息并附带必要上下文；`{peer}` 目标传 `true` 返回 `INVALID_INPUT`；非文字消息（媒体）勾选同样返回 `INVALID_INPUT`，UI 对非文字消息隐藏该选项。界面必须说明 E2E 下服务端读不到内容，不附明文只能依据元数据与行为处置。
- 地址级举报：处置对象是发送方地址；服务端不做内容扫描，不承诺处理结果。

### 1.2 响应

```ts
interface ReportSubmitResponse {
  reportId: string;
  receivedAt: number; // 服务端受理时间，Unix ms
}
```

- 客户端只展示举报编号与受理时间；**不提供状态查询**（I8 已关闭（2026-12-18 用户拍板不做），`report_status` 不实现）。
- 无网络时返回 `NETWORK`，UI 明确提示失败，不得伪装成功。

### 1.3 证据与隐私（2026-12-12 口径修正）

- 出站消息本地不保存外层信封；入站消息保留外层信封（ack/登出不清理），内核转发 HTTP 时自动把它作为可选 `envelope`（base64url）补进 target，UI 不传。客户端提交 `messageId` 与本地 `sentAt`（可选，有则带）；服务端以 7 天内保留的消息元数据核对（存在性、recipient；`sentAt` 仅作 ±24 小时辅助交叉校验）。服务端核对不上返回 HTTP 400 `invalid_request`（HTTP 层，不区分存在性）；超过 7 天服务端已无该消息记录，同样按 400 处理，UI 回退为地址级 `{peer}` 举报。
- 证据阻断：未 ack 的消息服务端仍持有信封副本，直接作为证据；已 ack 的消息服务端只剩元数据，此时请求必须带 `envelope`，且信封内 `id`/`from`/`to` 必须与 `messageId`/发件人/举报人一致，否则返回 HTTP 400 `invalid_request`——不允许空证据返回 200。
- 真实性校验：服务端在消息入库时保留 `envelope_sha256`（几十字节，随 7 天元数据保留）；**ack 只清信封内容，`envelope_sha256` 不清**。客户端补交 `envelope` 时，服务端必须校验其 sha256 与入库值一致，否则返回 400——这样即使密文已清空，也能鉴别补交信封是否为原消息。
- 仅**入站**（收到的）消息可作 `messageId` 目标：出站消息本地无信封，服务端副本清空后无法补交证据。UI 不在自己发出的消息上展示举报入口；内核收到出站消息目标按 `INVALID_INPUT`（内核侧无法取证）处理。
- 被举报地址由服务端从消息记录推导，不由客户端提交；`{peer}` 目标直接以该地址为处置对象。
- `includePlaintext=true` 时，内核按需在本地解密所选消息，只允许文字消息，明文 ≤16 KiB（base64url 编码后 21,846–21,848 字节，约 21.3 KiB），随请求一并提交；未勾选时不提交任何明文。`{peer}` 目标不得附明文。
- 举报证据不进入日志、崩溃报告、分析系统；举报人地址单独受限存储（服务端）；自 0015 起举报人地址仅以 HMAC 派生 `reporter_hash` 受限存储，不落明文地址（2026-12-18 文档澄清，不改 wire/契约版本）。
- 举报证据按合规保留，不受消息 7 天 TTL 影响；CSAM 处置前保留证据并限制访问。

### 1.4 错误

| 错误 | 场景 |
|---|---|
| `INVALID_INPUT` | **内核侧校验或取证失败**：target 非二选一/为空、分类非法、`includePlaintext` 与非消息目标同用、非文字消息 + `includePlaintext`、目标是出站消息、本地找不到该入站消息或缺少可补的 `envelope` |
| `NETWORK` | 离线/请求失败；可重试，重试沿用同一 DTO |
| `RATE_LIMITED` | 服务端限流：每举报人 10 次/分钟、50 次/天；`csam` 不受日限（分钟限流仍生效） |
| `AUTH_FAILED` | 会话失效，需重新登录 |
| `VAULT_LOCKED` | 需要本地消息/明文但 vault 已锁 |
| `INTERNAL` | 其它内部故障 |

**层次区分**：内核本地失败与服务端 400 在 IPC 上**同为 `INVALID_INPUT`**——传输层把 HTTP 400 `invalid_request` 统一映射为 `INVALID_INPUT`（`error.rs`），UI 无法区分。服务端 400 的判据属 HTTP 层（消息记录已过 7 天、信封与 `id`/`from`/`to` 或 `envelope_sha256` 不一致等）；内核不重试，UI 对该命令的 `INVALID_INPUT` 统一回退为地址级 `{peer}` 举报。

### 1.5 HTTP 映射（服务端已拍板）

`POST /v1/report`（access token）：

```json
{
  "target": { "messageId": "…", "sentAt": 1730000000000, "envelope": "<base64url，可选>" },
  "category": "harassment",
  "includePlaintext": true,
  "plaintext": "<base64url，仅文字、≤16 KiB>"
}
```

- `envelope` 可选，仅消息目标；UI 不传，由内核从本地入站行补充。未 ack 的消息服务端仍持有副本；已 ack 时必须提供 `envelope` 且信封内 `id`/`from`/`to` 与 `messageId`/发件人/举报人一致，否则 400 `invalid_request`。
- `messageId` 目标的 `sentAt` **可选**（内核有则带），仅作 ±24 小时辅助交叉校验；防伪权威是 `envelope_sha256`。target 内出现 `sentAt`/`envelope` 之外的未知键、或 peer 目标出现消息字段，一律拒绝（`INVALID_INPUT`）。
- `{peer}` 目标为 `{"target":{"peer":"kl1…"},"category":"spam"}`，不允许出现 `sentAt`、`envelope`、`includePlaintext` 或 `plaintext`。
- 请求体上限 **128 KiB**（envelope 原始 ≤64 KiB，base64url 后约 85.3 KiB；可选明文 base64url ≤21.3 KiB；最坏约 107 KiB）。服务端解析上限须 ≥128 KiB；`plaintext` 必须是 base64url 无填充，`includePlaintext=true` 时必填，false 或缺省时禁止出现。
- 响应 `{ reportId, receivedAt }`；`csam` 直接进入最高优先级队列。
- 举报状态查询不做（I8 已关闭，2026-12-18 用户拍板；维持回执口径）。

## 2. 账号删除：`account_delete`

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
}
```

- `password` 只用于本地校验；DTO 必须 Zeroize/ZeroizeOnDrop，Debug 只输出 `delete_server`，不得记录密码。
- 本地密码错误返回 `AUTH_FAILED`，不发起任何网络请求、不擦除。
- `deleteServer=false`：只做本地擦除；响应三个字段全部缺省。
- `deleteServer=true` 且在线：**先取 `purpose=delete` 挑战、签名提交，服务端受理后**才本地擦除；响应带 `taskId` 与 `acceptedAt`，命中同址 **pending** 删除任务时 `alreadyAccepted=true`。`taskId` 仅作服务端任务标识与回执，**不展示、不轮询**（见 3）。
- `deleteServer=true`，且内核在发起请求前已判定离线（网络门关闭、请求从未发出）：只做本地擦除，响应三字段全部缺省；UI 必须说明服务端账号未删除、之后可用助记词找回。**UI 只以「请求了 `deleteServer=true` 且响应不含 `taskId`」作为服务端未删除的唯一信号。**
- `deleteServer=true`，已发起请求但失败/超时：返回 `NETWORK`，**不擦除本地**、保留签名钥匙，用户可重试；不得静默降级为只清本地（服务端可能已受理，静默擦除会变成不可重试状态）。
- 自毁（duress）密码在删除流程中一律按 `AUTH_FAILED` 处理，不删除、不擦除；自毁口令的静默擦除只在解锁场景触发（见 tech 2.6.4），两者不得混用。
- 顺序红线：本地擦除会销毁签名钥匙，任何情况下都不得先擦本地再提交服务端。

### 2.2 G3 签名与幂等（引用 2.11.3）

- 域标签 `keel/account/v1`；签名消息 = `UTF-8("keel/account/v1") || 0x00 || canonical_cbor`（与 G1 同构，`0x00` 分隔符不可省）；canonical CBOR 对象 `{act:"delete", pk:bstr(33), ch:bstr(32), nonce:bstr(16..=32)}`；k256 ECDSA/SHA-256、64B `r||s` low-S、base64url 无填充。
- `/v1/auth/challenge` 的 `purpose` 为可选字段（默认 `login`，删除固定传 `delete`）；challenge 与用途绑定，不能跨用途重放，首次 verify 原子作废；失败重试重新取 challenge、复用同一 nonce。
- 幂等先于验签：服务端按地址查 `deletion_jobs` 中 **`status='pending'`** 的任务（同 nonce 优先）：命中直接返回同一 `taskId` / `alreadyAccepted=true`，不再校验或作废当前 challenge；`done`/`failed` **一律不命中**，按新删除意图走完整验签并新建任务（即使仍在 7 天保留期内）。
- `deletion_jobs` 独立保留 7 天，不随账号数据清理；该保留期**仅用于审计/回执清理，不参与幂等判定**。

### 2.3 本地擦除范围

1. 切断网络并取消所有 HTTP/WS；
2. zeroize 内存密钥与明文；
3. 删除 keystore 文件与系统钥匙串/Keystore 中的 MWK、设备令牌、生物识别包裹；
4. 删除消息库（含 `-wal`/`-shm`）、媒体密文、`media-tmp` 全部子树；
5. 清 WebView localStorage/IndexedDB/Cache/cookies；
6. 重置设置（含缓存周期）并回到首启。

服务端删除范围仅当 `deleteServer=true`：目录、会员、设备与推送令牌、消息/关系 DO、R2 媒体与头像；举报证据按合规保留。

### 2.4 错误

| 错误 | 场景 |
|---|---|
| `AUTH_FAILED` | 本地密码错误或服务端签名校验失败 |
| `VAULT_LOCKED` | vault 未解锁，无法取签名钥匙 |
| `NETWORK` | 在线删除已发起但失败/超时：返回错误、不擦除、可重试；**不得**转为“只清本地”的静默成功。仅请求前已判定离线才走本地擦除（见 2.1） |
| `NOT_FOUND` | 服务端不存在该账号（幂等语义由 `alreadyAccepted` 覆盖） |
| `INTERNAL` | 擦除或存储故障 |

## 3. 删除进度（本批不提供）

- 本批**不提供** `account_delete_status` 命令，也没有 `GET /v1/account/delete/{taskId}` 端点（2026-12-12 主 PM 拍板 a）。
- 原因：`deleteServer=true` 受理后立即擦除本地令牌与 keystore，之后没有可用鉴权面查询任务状态；保留该命令只会成为无法调用的死契约。
- `account_delete` 响应中的 `taskId` 仅作服务端任务标识与回执，不展示、不轮询；本地擦除完成后即回首启。
- 后续若需要进度展示，须另行设计独立的一次性回执令牌并单独评审；D7 本批关闭。

## 4. 命令与契约同步

| 项 | 旧 | 新 |
|---|---|---|
| `COMMANDS` | 45 | 47（+`report_submit`、`account_delete`） |
| UI 事件 | 12 | 12（不变） |
| 错误码 | 21 | 21（全部复用，无新增） |
| `CONTRACT_VERSION` | 4 | 4（加法切片，按 v3 内追加先例） |

无新增错误码的理由：举报与删除的失败面都能落在既有 `INVALID_INPUT` / `AUTH_FAILED` / `VAULT_LOCKED` / `NETWORK` / `RATE_LIMITED` / `NOT_FOUND` / `INTERNAL` 上；CSAM 优先级是服务端路由行为，不是新错误条件。

## 5. 测试向量（契约层）

- `ReportTarget`：`{messageId}` / `{peer}` 往返；双键、空串、未知键、snake_case 键拒绝。
- 分类 wire 值精确小写；`"CSAM"` 拒绝。
- `includePlaintext` 缺省 false；peer 目标 + true 由 `plaintext_option_is_valid()` 判非法。
- `ReportSubmitRequest` Debug 不含 message id/peer。
- `AccountDeleteRequest` Debug 不含密码；序列化字段为 `deleteServer`。
- 本地删除响应序列化为 `{}`；服务端响应 `taskId/acceptedAt/alreadyAccepted` 往返。
- `check:contracts` 校验命令 47、`reportCategories` 与 Rust 一致。
- G3 固定向量：`docs/contract/vectors/account-delete-g3.json`（固定私钥/challenge/nonce、canonical CBOR、签名 hex/base64url，以及 high-S、DER 70B、r=0、s=0、r≥n、s≥n 拒绝样例）；内核与服务端测试共用该路径。
