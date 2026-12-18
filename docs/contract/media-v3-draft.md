# 媒体契约增量（v3，2026-12-07 冻结）

> 状态：**已冻结并已进契约（2026-12-07）**。命令、DTO 与 2 个进度事件已落在 `crates/keel-contracts` 与 `packages/contracts`；core 与服务端未实现，文档冻结不等于已实现。
> 2026-12-11 修订（S6）：`media_upload` 增加必填 `to`；上传改为原始密文字节 + `X-Keel-*` 头部；补充 owner/recipient 鉴权、409 幂等规则与密文上限 10 MiB + 128 KiB（宽松兜底；加密开销精确公式见 §1.2/§8）。同日补媒体消息形状（`message_send` `kind:"media"`、`Message` 附件 DTO、`media_download` 受保护临时文件 handle、`POST /v1/messages` 的 `mediaIds` 关联）。`CONTRACT_VERSION` 保持 4。同日对齐 §2.4：`media-tmp/` 拆为内核独占的 `kernel/` 与壳草稿 `shell/` 两个子树，上传明文 handle 由壳在 `shell/` 产生。同日定稿接收侧持久化：下载成功即把密文持久化到受保护文件（DB 只存元数据与路径），锁屏只清查看缓存，ack 语义改为「已被接收方持久保存」。
> 2026-12-14 修订（问题 8 阶段 2/5）：本地持久存储明确为「DB 元数据 + 受保护密文文件」——密文文件位于 `<db 同级>/media-objects/`（iOS 继承 `secure/` 的 FileProtection），DB 仅存相对路径、密文大小与 SHA-256；v7 起删除 DB 内遗留的 `ciphertext` BLOB 列。
> 产品约束见 [产品需求 4.3](../product/requirements.md)，加密与保留期见 [技术要求 2.3.5](../tech/requirements.md)，页面映射见 [IPC 矩阵](ipc-matrix.md)，v3 总草案见 [v3 草案](v3-draft.md)。
> 命名：命令 `snake_case`；JSON 字段 `camelCase`；UI 事件 `kebab-case`。

## 0. 范围与修订

本文冻结的最小面为四条命令与两个进度事件：

- 命令：`media_upload`、`media_download`、`media_ack`、`media_cancel`。
- 事件：`media-upload-progress`、`media-download-progress`（UI 事件，非命令）。
- 取消：**已定（2026-12-07）**新增 `media_cancel` 控制命令，按 `taskId` 取消；绑定层不自定义取消协议。Tauri invoke 本身不可取消，取消由该命令回传 core。
- 不写入契约的部分见第 6 节。

### 0.1 2026-12-07 评审修订摘要

| 编号 | 结论 |
|---|---|
| P0-1 | 采纳：请求传**明文** handle/bytes，由 core 生成密钥并加密；删除 `cipher`/`keyWrap`，UI 不接触内容密钥。 |
| P0-2 | 采纳：每个上传对象（主媒体/预览图）独立 `uploadId` 作为幂等键；`messageId` 只做关联。 |
| P0-3 | 采纳：外层信封只 `kind=media`，内层 payload 用 `t` 区分 image/voice；服务端不可见 mime/时长/尺寸。 |
| P1-1 | 采纳：明文 SHA-256 与密文 SHA-256 分字段；明文字段沿用内层 `sha`，密文字段用于传输/幂等。 |
| P1-2 | 采纳：增加 `media_tombstones` 与下载/ack 重试判定表。 |
| P1-3 | 采纳：重试必须复用同一密文；重新加密使用新 `uploadId`。 |
| P1-4 | 采纳：媒体 TTL 以消息服务端接收时间为锚；未发送孤儿对象按上传时间 + 7 天。 |
| P1-5 | 采纳并定稿：新增 `media_cancel` 控制命令按 `taskId` 取消（2026-12-07 已定）；服务端半成品必须不可下载并由 abort/TTL 清理。 |
| P1-6 | 采纳：补齐 `AUTH_FAILED`、`RATE_LIMITED`、`INVALID_INPUT`。 |
| P1-7 | 采纳：下载默认只返回受保护临时文件 handle；bytes 仅限小文件。 |
| P2 | 采纳：错误码来源与 v3 2.9 对齐；`kind` 首期只 image/voice，video/file 后续扩展。 |

## 1. 命令

### 1.1 命令总表

| 命令 | 方向 | 入参 | 出参 | 错误码 | 幂等 / 重试 |
|---|---|---|---|---|---|
| `media_upload` | 发送方 → core → 服务端 | `MediaUploadRequest` | `MediaUploadResponse` | `MEMBERSHIP_REQUIRED`、`MEDIA_TOO_LARGE`、`MEDIA_FORMAT_UNSUPPORTED`、`INVALID_INPUT`、`AUTH_FAILED`、`CONFLICT`、`RATE_LIMITED`、`NETWORK`、`VAULT_LOCKED`、`INTERNAL` | 以 `(owner, uploadId)` 为幂等键；网络失败可重试；重试必须复用同一密文；内容或 `to` 不一致返回 `CONFLICT` |
| `media_download` | 接收方 → core → 服务端 | `MediaDownloadRequest` | `MediaDownloadResponse` | `NOT_FOUND`、`MEDIA_EXPIRED`、`INVALID_INPUT`、`AUTH_FAILED`、`VAULT_LOCKED`、`NETWORK`、`INTERNAL` | 只读、幂等；网络失败可重试；已 ack/过期不重试 |
| `media_ack` | 接收方 → core → 服务端 | `MediaAckRequest` | `MediaAckResponse` | `NOT_FOUND`、`INVALID_INPUT`、`AUTH_FAILED`、`NETWORK`、`INTERNAL` | 幂等；重复 ack 返回 `alreadyAcked: true`；已过期也按成功处理；网络失败可重试 |
| `media_cancel` | UI → core | `MediaCancelRequest` | `MediaCancelResponse` | `INVALID_INPUT`、`INTERNAL` | 按 `taskId` 取消；幂等；已结束/未知任务返回 `cancelled: false`；见第 3 节 |

方向说明：`core` 指 Rust core；命令由 UI 经 `CoreClient` 调用，`PlatformAdapter` 只负责系统选择器等 OS 能力，不承载媒体上传/下载。

### 1.2 `media_upload`

请求：

```ts
interface MediaUploadRequest {
  taskId: string;            // 客户端生成，本次尝试唯一；用于进度事件与取消
  uploadId: string;          // 每个上传对象唯一；跨重试稳定的幂等键（主媒体/预览图各一个）
  messageId: string;         // 消息关联；不要求唯一（多附件共享）
  attachmentId: string;      // 附件关联；主媒体与预览图共享同一个 attachmentId
  to: string;                // 收件人地址（必填）；上传时作为 X-Keel-To 发送
  variant: "media" | "preview"; // 主媒体或预览图；各自独立密文与 uploadId
  kind: "image" | "voice";   // 首期仅这两种；core 本地校验，不发给服务端
  mime: string;              // 首期图片：image/jpeg | image/png | image/webp；语音：audio/mp4（M4A/AAC）
  plaintextSize: number;     // 加密前字节数；按明文计量 10 MB 上限（2026-12-07 已确认）
  plaintext: MediaPlaintextSource; // 明文句柄/字节；由 core 加密，UI 不接触密钥
  extraMeta?: {
    durationMs?: number;     // voice
    width?: number;          // image
    height?: number;         // image
  };
}

type MediaPlaintextSource =
  | { kind: "bytes"; bytes: number[] }                   // 小文件（建议 ≤256 KiB），元素 0–255
  | { kind: "handle"; handle: string; size: number };    // 推荐；本地受保护临时文件/流
```

语义：

- **密钥边界**：`plaintext` 只是本地明文句柄/字节；core 生成每个附件独立的随机 32 字节内容密钥，完成 secretstream 加密后上传密文。UI/JS 不接触内容密钥；内容密钥留在 core，按 `uploadId`/`mediaId` 保存，供消息发送时写入加密内层 payload。
- `(owner, uploadId)` 是幂等键：同一上传者名下的同一对象（主媒体或预览图）跨重试保持不变；同一 `(owner, uploadId)` 重试必须复用同一密文；若 core 重新加密，使用新的 `uploadId`，旧对象按 TTL 清理。不同 owner 使用相同 `uploadId` 互不影响。
- `messageId`、`attachmentId`、`variant` 只做关联；多附件各自独立 `uploadId`，预览图也有独立 `uploadId`，不会因同一条消息产生幂等冲突。
- `kind` 首期只接受 `image` / `voice`；`video` / `file` 为阶段二扩展，当前发送返回 `MEDIA_FORMAT_UNSUPPORTED`。
- 上传前 core 必须校验：vault 已解锁、会员状态、`kind`/`mime` 组合、`plaintextSize` ≤ 10 MB（按明文计量，10 MiB = 10,485,760 字节；媒体加密为 24 B header + 1 MiB 分块 XChaCha20-Poly1305、每块 16 B tag，标准密文精确长度 `C(n) = 24 + n + 16 × max(1, ceil(n / 1,048,576))`，`n = 10,485,760` 时为 10 块、**10,485,944 B**（开销 184 B）；服务端按“明文上限 + 128 KiB”的密文上限 **10,616,832 B（10 MiB + 128 KiB）** 宽松兜底，含 130,888 B 余量、不反推明文/chunk 形状，仅按原始密文 body 字节计；视频另按产品上限，首期不实现）。
- `bytes` 只用于小文件（建议 ≤256 KiB），元素必须是 0–255 的整数；更大文件必须走 `handle`；元素越界或超限由 core 校验并返回 `INVALID_INPUT`。契约不使用 base64。
- `extraMeta.durationMs` 对语音必填，由 core 在命令边界强制校验；图片的 `width` / `height` 为可选。
- 上传中按第 3 节发送 `media-upload-progress`。
- **预览图口径（2026-12-12 产品澄清）**：点对点加密、服务端在接收方确认收到后清除媒体，接收方自行保存，不存在「缩略图 / 原图」两档。缩略图只是客户端解密后本地生成的展示/存储派生物，不经服务器；首期客户端不产生、不上传、不引用 `variant:"preview"` 对象，`previewMediaId` 不出现。`variant` 字段保留以兼容内核/服务端实现。

响应：

```ts
interface MediaUploadResponse {
  taskId: string;
  uploadId: string;
  mediaId: string;          // 服务端分配的随机不透明 id
  attachmentId: string;
  variant: "media" | "preview";
  acceptedAt: number;       // 服务端确认时间（ms）
  expiresAt: number;        // 上传时的暂定 TTL（孤儿对象）；消息受理后以消息 TTL 为准
  ciphertextSize: number;   // 服务端确认的密文字节数
  ciphertextSha256: string; // 密文 SHA-256，小写 hex；用于重试/幂等校验
}
```

失败与重试：

- `NETWORK`：可重试；每次重试使用新的 `taskId`，`uploadId` 不变，并复用同一密文。
- `MEDIA_TOO_LARGE` / `MEDIA_FORMAT_UNSUPPORTED`：不自动重试；由用户压缩或更换文件。
- `MEMBERSHIP_REQUIRED`：不重试，直到会员生效。
- `AUTH_FAILED`：重新登录/刷新 token 后重试。
- `VAULT_LOCKED`：解锁后重试。
- `CONFLICT`：同一 `(owner, uploadId)` 已存在记录，但 `to` 或密文 SHA-256 与本次不一致；不得自动覆盖；重新加密或更换收件人时必须换新 `uploadId`。不同 owner 的同名 `uploadId` 相互独立，不构成冲突；详见 §1.2.1。
- 取消：见第 3 节；取消后服务端半成品必须不可下载并由 abort 或 7 天 TTL 清理；消息保持未发送/失败，可在 7 天内用本地保留的密文与密钥重试。

### 1.2.1 上传传输（HTTP，2026-12-11 定稿）

- 端点：`POST /v1/media`（HTTPS）。请求体为**原始密文字节**，`Content-Type: application/octet-stream`，`Content-Length` 即密文字节数；不使用 multipart，不使用 base64。
- 请求头：
  - `X-Keel-Upload-Id`：`uploadId`，幂等键。
  - `X-Keel-Ciphertext-Sha256`：密文 SHA-256，小写 hex。
  - `X-Keel-To`：收件人聊天地址（与请求 DTO 的 `to` 一致）。
- 服务端校验：access token（与其它 `/v1/*` 相同）；`uploadId` 与 `to` 合法；密文字节数 ≤ 10 MiB + 128 KiB（10,616,832；宽松兜底：10 MiB 明文标准密文为 10,485,944 B，余量 130,888 B；只计原始密文 body 字节、不含 HTTP 头，不解密也不反推明文/chunk 形状），超限返回 `MEDIA_TOO_LARGE`；`X-Keel-Ciphertext-Sha256` 必须与实际字节一致，不一致返回 `INVALID_INPUT`。
- 幂等：以 `(owner, uploadId)` 为作用域。同 `(owner, uploadId)` + 同 `to` + 同密文 SHA-256 → 返回既有 `mediaId`，不重复写入；同 `(owner, uploadId)` 但 `to` 或 SHA-256 不一致 → 409 `CONFLICT`，不覆盖旧对象；不同 owner 使用相同 `uploadId` 相互独立，不判冲突。
- 鉴权：服务端 `media_objects` 记录 owner（上传者）与 recipient（`X-Keel-To`）。下载、ack 以及服务端内部的 sign 只允许 owner 或 recipient；其他主体一律按 404 处理（或静默无结果），不得返回 403 或暴露对象是否存在。
- 消息关联：上传请求不携带也不认证 `messageId`；对象与消息的关联在 `POST /v1/messages` 受理时由不透明 `mediaIds` 建立（§2.5），未列出的对象保留孤儿 TTL。
- 下载侧 `sign` 不属于客户端契约：core 在 `media_download` 内换取短期下载 URL 并拉取密文，UI 只见受保护临时文件 handle。
- 响应：JSON，至少含 `mediaId`、`acceptedAt`、`expiresAt`、`ciphertextSize`、`ciphertextSha256`；客户端 DTO 的 `taskId`/`uploadId`/`attachmentId`/`variant` 由请求侧回填。

### 1.3 `media_download`

请求：

```ts
interface MediaDownloadRequest {
  taskId: string;   // 客户端生成，本次尝试唯一
  mediaId: string;  // 来自解密后的消息 payload
}
```

响应：

```ts
interface MediaDownloadResponse {
  taskId: string;
  mediaId: string;
  meta: MediaMeta;              // core 解密后的元数据
  payload: MediaPayload;        // core 解密后的明文；默认只给受保护临时文件 handle
  ciphertextSize: number;
  ciphertextSha256: string;     // 密文 SHA-256，小写 hex；core 解密前校验
  plaintextSha256?: string;     // 明文 SHA-256，小写 hex；来自内层 `sha`，解密后校验
  expiresAt: number;            // 服务端当前剩余 TTL
}

interface MediaMeta {
  kind: "image" | "voice";
  mime: string;
  plaintextSize: number;
  durationMs?: number;
  width?: number;
  height?: number;
}

type MediaPayload =
  | { kind: "handle"; handle: string }        // 默认；受保护临时文件/流
  | { kind: "bytes"; bytes: number[] };       // 仅小文件（建议 ≤256 KiB），元素 0–255
```

语义：

- 服务端只返回密文；core 先校验密文长度（与内层 `sz` 一致），再由 AEAD 解密验证完整性（GET 不提供密文哈希），最后校验 `plaintextSha256`（若内层 `sha` 提供），再返回明文。
- **大文件只返回 handle**：不建议把 10 MB 明文经 Tauri IPC 塞进 JS 堆；`bytes` 仅用于小文件（建议 ≤256 KiB），JS 堆不可清零，用完即弃。handle 的路径、生命周期、壳读取方式与清理责任见 §2.4。
- `meta` 来自加密的媒体头/内层 payload，服务端不可见；内层 `t` 区分 image/voice。
- `media_download` 只读、幂等；有本地持久副本时直接物化、不联网；无副本时可重复下载直到 ack 或 TTL 过期。
- 下载中按第 3 节发送 `media-download-progress`。

失败与重试：

- `NETWORK`：可重试；每次重试使用新的 `taskId`，`mediaId` 不变。
- `NOT_FOUND`：`mediaId` 不存在或尚未可用；不重试。
- `MEDIA_EXPIRED`：超过 TTL，或服务端已 ack 删除且本地无持久副本；不重试。
- `INVALID_INPUT` / `AUTH_FAILED`：修正请求或重新鉴权后重试。
- `VAULT_LOCKED`：解锁后重试。
- 取消：见第 3 节；删除本地半成品临时文件，消息保持未下载状态，可重试。

### 1.4 `media_ack`

请求 / 响应：

```ts
interface MediaAckRequest {
  mediaId: string;
}

interface MediaAckResponse {
  mediaId: string;
  ackedAt: number | null;   // 首次 ack 的时间；重复 ack 可能为 null
  alreadyAcked: boolean;    // true 表示此前已确认/已删除
}
```

语义：

- 接收方**持久化成功后**才调用。「持久化成功」指 `media_download` 解密成功并把密文写入本机受保护文件、DB 行指向该文件（内容密钥经 LSK 封存）；内核在本地没有副本时**拒绝 ack**（`INVALID_INPUT`，不请求服务端），避免服务端删掉唯一副本。服务端收到 ack 立即删除媒体对象，并写入 `media_tombstones` 的 `acked` 记录。
- ack 只删除该 `mediaId` 的**临时查看文件**（`media-tmp/kernel/`），绝不删除本地持久副本；本地历史在锁屏、重启后仍可查看。
- 幂等：在 tombstone 保留期内重复 `media_ack` 返回成功且 `alreadyAcked: true`；不得因为重复 ack 报错，`ackedAt` 不被改写。
- `ackedAt` 可能因服务端已删除记录而为 `null`；UI 不应依赖该时间做展示。
- ack 之后再次 `media_download`：本地有持久副本则本地物化返回（不联网）；本地副本不存在时返回 `MEDIA_EXPIRED`（服务端对象已删，壳显示已过期、不重试）。未 ack 的对象超过 TTL 且本地无副本时同样由服务端判定 `MEDIA_EXPIRED`/`NOT_FOUND`。
- `NETWORK` 可重试；其余错误不自动重试。ack 失败不阻塞 UI，TTL 仍会兜底删除。

### 1.5 媒体状态、tombstone 与重试判定

服务端至少维护以下状态：

| 状态 | 含义 | 保留 |
|---|---|---|
| `live` | 对象存在，可下载 | 至 `expiresAt` |
| `acked` | 接收方已 ack，对象已删 | `media_tombstones` 保留至原 `expiresAt` |
| `expired` | 到达 TTL，对象已删 | `media_tombstones` 记 `expired`，保留至原 `expiresAt` + 7 天 |
| 无记录 | 从未上传或 tombstone 已过期 | — |

`media_tombstones` 只存 `{ mediaId, state, ackedAt?, expiresAt }`，不存内容密钥、密文或地址；`acked` 保留至原 TTL，`expired` 再保留 7 天（自原 TTL 起算，最长 14 天），用于区分过期与未知；不含内容，隐私政策需披露该保留期。

| 下载时状态 | 返回 | 可重试 | UI |
|---|---|---|---|
| `live` | 成功 | — | 展示/播放 |
| `acked` | `NOT_FOUND` | 否 | 媒体已删除，不可重试 |
| `expired` | `MEDIA_EXPIRED` | 否 | 已过期，不可重试 |
| 无记录 | `NOT_FOUND` | 否 | 不可用 |
| `expired` tombstone 已过自身 TTL | `NOT_FOUND` | 否 | 无法区分，按未知处理 |
| 网络失败 | `NETWORK` | 是 | 指数退避重试 |
| 未解锁 | `VAULT_LOCKED` | 解锁后 | 重新鉴权 |

| ack 时状态 | 返回 | 说明 |
|---|---|---|
| `live` | 成功，`alreadyAcked=false` | 删除对象，写 `acked` tombstone |
| `acked` | 成功，`alreadyAcked=true` | 幂等 |
| `expired` | 成功，`alreadyAcked=true` | 无可删对象；终态 |
| 无记录 | `NOT_FOUND` | `mediaId` 无效 |
| `expired` tombstone 已过自身 TTL | `NOT_FOUND` | 无法区分，按未知处理 |

## 2. DTO 与字段约束

### 2.1 `MediaMeta`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `kind` | `"image" \| "voice"` | 是 | 首期只有图片与语音；与内层 `t` 对应 |
| `mime` | `string` | 是 | 图片首期 JPEG / PNG / WebP；语音 M4A / AAC（2026-12-07 已确认） |
| `plaintextSize` | `number` | 是 | 加密前字节数；按明文计量，10 MB 上限 |
| `durationMs` | `number` | 语音必填 | 时长；用于气泡显示 |
| `width` / `height` | `number` | 图片建议 | 尺寸；用于布局，服务端不可见 |

### 2.2 `MediaPlaintextSource`

| 形态 | 字段 | 说明 |
|---|---|---|
| 内联字节 | `kind: "bytes"`, `bytes` | 小文件；受 IPC 大小限制，不强制所有端使用 |
| 本地句柄 | `kind: "handle"`, `handle`, `size` | 推荐；句柄是壳落盘的本地明文临时文件（`media-tmp/shell/`）的抽象，加密与分片在 core 内完成 |

### 2.3 `MediaPayload`

| 形态 | 字段 | 说明 |
|---|---|---|
| 临时文件句柄 | `kind: "handle"`, `handle` | 默认；大文件必须走此形态 |
| 内联字节 | `kind: "bytes"`, `bytes` | 仅小文件（建议 ≤256 KiB）；JS 堆不可清零 |

### 2.4 `media_download` 的受保护临时文件 handle（2026-12-11 定稿）

`payload.kind:"handle"` 的 `handle` 是 core 在**本机**创建的受保护临时文件的绝对路径；明文留在 core 管理的目录里，不复制到 JS 堆。

| 项 | 约定 |
|---|---|
| 位置 | 应用私有目录下的 `media-tmp/`，分两个子树：下载 handle 在 `media-tmp/kernel/`（core 独占；Android 与 DB 同级，`0600`）；壳草稿在 `media-tmp/shell/`（壳负责生命周期；iOS/桌面同义）。路径不出设备。 |
| 内容 | 仅该次下载对象的解密明文（主媒体或预览图，由 `meta.kind` 区分）；不含密钥、密文或其它消息内容。 |
| 命名 | core 生成随机文件名，并按 `meta.mime` 在本地追加扩展名（仅便于本机播放器；UI 以 `meta.mime` 为准）。扩展名不来自服务端。 |
| 权限 | 仅应用自身可读；不导出、不共享、不被其它应用直接访问。 |
| 生命周期 | 自命令成功起，到以下最早者结束：vault 锁定（手动/自动/软锁）、登出、删除账号、应用退出、`media_cancel`、同一 `mediaId` 再次下载被 core 替换。 |
| 清理责任 | **core 是 `kernel/` 子树的唯一创建者与删除者**：锁定/登出/删号时主动删除；进程退出由系统清理临时目录，core 在下次启动扫描并删除上次残留（以上均只作用 `kernel/`）；取消时删除半成品。core 不读、不清 `shell/` 子树。壳与 UI 不删除 `kernel/` 文件，也不需要释放命令。 |
| 壳如何读取 | 壳用平台的本地资源/文件桥读取该路径（Tauri 本地资源协议，asset scope 一条 `media-tmp/**`，覆盖 `kernel/` 与 `shell/`），用于渲染图片或播放语音；不得 `fetch`、上传，或把路径写入任何网络请求。 |
| UI 约束 | 把 `handle` 当不透明字符串：不拼接、不解析、不持久化（不写设置、localStorage、消息行或日志）；失效后重新 `media_download`。 |
| 事件/日志 | handle、路径与文件名不得出现在进度事件、错误体或日志/崩溃报告中；`Debug` 按 `<redacted>` 处理。 |

- 小文件可用 `payload.kind:"bytes"` 直接返回（建议 ≤256 KiB）；是否走 handle 由 core 按大小决定，UI 必须同时支持两种形态。
- 上传侧 `MediaPlaintextSource.handle`：由壳在 `media-tmp/shell/` 内产生明文文件（壳负责其生命周期；Android 统一单根，FileProvider 仍映射壳自有兼容目录，相机产物搬一次进 `shell/`），交给 `media_upload` 后由 core 校验文件类型与长度；core 不删除该文件。
- 接收侧持久化（2026-12-11 定稿，2026-12-14 口径更新）：本地持久存储 = **DB 元数据 + 受保护密文文件**。`media_download` 解密成功后把密文写入 `<db 同级>/media-objects/`（iOS 位于 `secure/` 下，继承 FileProtection），DB 行只记录相对路径、密文大小与 SHA-256（LSK 封存的内容密钥与 header 也在库中），临时 handle 只是查看缓存。顺序为「拉取 → 长度校验 → AEAD 解密 → 密文落文件 → DB 行指向文件（UPDATE 影响 1 行）→ 写 handle」；坏/截断密文不落盘、不写行，持久化失败则整体失败（fail-closed）、不返回 handle，壳因此不会 ack。锁屏只清 `kernel/` 缓存，**不清持久副本**；登出、强制结束**保留已持久化的接收副本（含已 ack 行）与未下载的元数据行（无明文），只清临时查看缓存**；重新登录后已持久副本仍可本地物化，未下载对象可继续下载；删号删除全部本地数据（含密文文件目录）。
- 查看路径：有持久副本时本地解密物化，**不联网**；无副本且未 ack 才走服务端；已 ack 且无副本返回 `MEDIA_EXPIRED`。持久化失败则下载失败（fail-closed）、不返回 handle，壳因此不会 ack。
- 同一 `mediaId` 重复下载可返回同一路径或新路径，以最近一次响应为准；旧路径由 core 清理。
- iOS 在设备锁定时文件因 FileProtection 不可读，与 vault 锁定清理叠加；Android 依赖应用私有目录加 vault 锁定清理。

### 2.5 上传对象与消息的关联（2026-12-11 定稿）

- 上传阶段 `POST /v1/media` 只记录 `{ owner, recipient, uploadId, sha256, size, expiresAt }`，不接收 `messageId`、`variant`、`kind`、`mime`；服务端不知道对象属于哪条消息。
- 发送媒体消息时，`POST /v1/messages` 在 `kind=media` 下携带 `{ envelope, mediaIds }`：`mediaIds` 为该消息使用的已上传对象（主媒体与预览图都列出），至少 1 项。字段与校验见 [消息 MVP 契约](messaging-v1-draft.md) §6.2.3。
- 服务端只接受 `owner=from`、`recipient=to`、仍在 live 且未被其它消息认领的对象；受理后把这些对象的 `expiresAt` 重锚为消息 `receivedAt + 7d`，未列出的对象保持上传时间 + 7d 的孤儿 TTL。已被其它消息认领返回 409 `CONFLICT`，其余非法项返回 400（不区分原因），见 [消息 MVP 契约](messaging-v1-draft.md) §6.2.3。
- 关联表只暴露附件数量与分组，不暴露 image/voice、mime、尺寸或时长；但附件数为 2 时可推断该消息含预览图（主媒体 + 预览），为 1 时无预览——对外不承诺对媒体内容的零推断，只承诺不读取类型、mime、尺寸与时长。（2026-12-12 首期口径：客户端不产生预览对象，附件数恒为 1；该推断只在对端兼容场景下可能成立。）
- 重试复用同一消息 `id` 与同一组 `mediaIds`；`(from,id)` 去重命中时不重复认领或重锚。

## 3. 进度事件与取消

事件是 core → UI 的 UI 事件，不新增命令。事件名沿用 `kebab-case`。

| 事件 | 方向 | payload | 错误 / 重试 | 终止 |
|---|---|---|---|---|
| `media-upload-progress` | core → UI | `MediaUploadProgressPayload` | `error` 携带 `CommandError`；事件不重放，重试由命令发起并使用新 `taskId` | `phase` 为 `completed` / `failed` / `cancelled` 时终止 |
| `media-download-progress` | core → UI | `MediaDownloadProgressPayload` | 同上 | 同上 |

```ts
type MediaTaskPhase = "running" | "completed" | "failed" | "cancelled";
type MediaTaskStage =
  | "encrypting"
  | "uploading"
  | "downloading"
  | "decrypting"
  | "writing";

interface MediaUploadProgressPayload {
  taskId: string;
  uploadId: string;
  messageId?: string;
  mediaId?: string;        // 服务端受理后出现
  phase: MediaTaskPhase;
  stage?: MediaTaskStage;  // 2026-12-13 增量字段；旧 payload 无此项
  uploadedBytes: number;
  totalBytes: number | null;
  error?: CommandError;    // phase = failed
}

interface MediaDownloadProgressPayload {
  taskId: string;
  mediaId: string;
  phase: MediaTaskPhase;
  stage?: MediaTaskStage;  // 同上
  downloadedBytes: number;
  totalBytes: number | null;
  error?: CommandError;    // phase = failed
}
```

`stage` 语义：

- 增量可选字段，旧版 payload 缺失时按“无阶段”解析；终止事件（`completed`/`failed`/`cancelled`）一律不带 `stage`。
- 上传：`encrypting` 阶段的 `uploadedBytes` 表示**已处理的明文字节**、`totalBytes` 为明文总大小；进入 `uploading` 时重置为 `uploadedBytes = 0`、`totalBytes = null`（传输进度以下游 HTTP 实际为准）；重试复用既有密文时不再发 `encrypting`，直接 `uploading`。
- 下载：`downloading`（密文传输，`totalBytes = null`；本地已有密文离线物化时不发）→ `decrypting` → `writing`（写解密后的展示副本）。
- 契约测试覆盖两侧：带 `stage` 的序列化断言，以及无 `stage` 旧 payload（上传/下载各一例）可正常解析且 `stage` 为空。

约束：

- 图案命令删除（D11）后，命令由 19 条变为 23 条；UI 事件由 4 个变为 6 个。命令、DTO 与事件已进契约；`CONTRACT_VERSION` 已为 3，媒体加入不再另升。
- 每个 `taskId` 只允许一个终止事件；`completed` / `failed` / `cancelled` 互斥，终止后忽略迟到事件。
- payload 不得包含明文、内容密钥、完整密文、地址或 token；只允许计数与 id。
- 进度可合并/节流；UI 不得假设每个字节都有事件。
- **取消**：调用 `media_cancel { taskId }`；core 停止 I/O，发送 `phase: "cancelled"`，并清理半成品：
  - 上传：服务端半成品必须不可下载；有 abort API 时删除，无 abort API 时按 TTL 清理；消息保持未发送/失败；本地保留密文与密钥，可在 7 天内重试。
  - 下载：删除本地半成品临时文件；消息保持未下载，可重试。
- 取消不是错误码；UI 按用户取消处理，不显示错误。`taskId` 未知或任务已结束时返回 `cancelled: false`，不报错。

```ts
interface MediaCancelRequest {
  taskId: string;
}

interface MediaCancelResponse {
  taskId: string;
  cancelled: boolean;   // false：任务不存在或已结束
}
```

## 4. 错误码

现有 15 个错误码保持不变；本增量新增 5 个媒体相关码，合计 20 个；命名沿用 `SCREAMING_SNAKE_CASE`；`CONFLICT`、`RATE_LIMITED` 为 v3 通用提案。

| 语义 | 错误码 | 来源 | 可重试 | 处理 |
|---|---|---|---|---|
| 请求参数非法 | `INVALID_INPUT` | 现有 15 | 否 | 修正请求；不得自动重试 |
| access token 无效/过期 | `AUTH_FAILED` | 现有 15 | 重新鉴权后 | 刷新 token 或重新登录 |
| 非会员发送 | `MEMBERSHIP_REQUIRED` | 现有 15 | 否 | 引导升级；会员生效后重试 |
| 超过 10 MB | `MEDIA_TOO_LARGE` | v3 2.9 提案 | 否 | 用户压缩/更换文件 |
| 格式不支持 | `MEDIA_FORMAT_UNSUPPORTED` | v3 2.9 提案 | 否 | 首期图片 JPEG / PNG / WebP；语音 M4A / AAC |
| 未送达 / 已过期 7 天 | `MEDIA_EXPIRED` | v3 2.9 提案 | 否 | 发送方可在 7 天内用本地副本重发 |
| 已 ack / 已删除 | `MEDIA_EXPIRED`（本地无持久副本；有持久副本时本地成功、不联网） | v3 2.9 提案（内核判定） | 否 | UI 显示已过期；不重试 |
| 媒体 id 未知 / 尚未可用 | `NOT_FOUND` | 现有 15 | 视情况 | 上传完成后可重试；否则不重试 |
| 网络失败 | `NETWORK` | 现有 15 | 是 | 指数退避；`uploadId`/`mediaId` 幂等 |
| 幂等键内容不一致 | `CONFLICT` | v3 2.9 提案 | 否 | 不自动覆盖；重新加密换新 `uploadId` |
| 未解锁 | `VAULT_LOCKED` | 现有 15 | 解锁后 | 重新鉴权后重试 |
| 服务端限流 | `RATE_LIMITED` | v3 2.9 提案 | 是 | 按 `retryAfterMs` 重试 |
| 内部错误 | `INTERNAL` | 现有 15 | 否 | 显示错误编号，可手动重试 |

错误码冻结前不修改现有 15 个；`MEDIA_TOO_LARGE`、`MEDIA_FORMAT_UNSUPPORTED`、`MEDIA_EXPIRED`、`CONFLICT`、`RATE_LIMITED` 复用 [v3 草案](v3-draft.md) 2.9 的提案；本增量新增这 5 个错误码，总数 15 → 20，已落 Rust/TS 契约。

## 5. 约束

- **密钥边界**：UI 只传明文 handle/bytes；core 生成每个附件独立的随机 32 字节内容密钥并加密。内容密钥不返回 UI；消息发送时写入加密的内层 payload。
- **纯 E2E**：服务端只存密文，不做转码、缩略图、格式转换或内容分析；不依赖 Cloudflare Stream / Images 等需要明文的服务。
- **外层类型**：外层信封只 `kind=media`；内层 payload 用 `t` 区分 image/voice。服务端看不到 `image`/`voice`、`mime`、时长、尺寸或缩略图，只看到 `kind=media` 与密文大小。上传 API 只接收 `uploadId`、密文与密文大小等不透明字段，不接收 `kind`/`mime`/`variant`/`extraMeta`；消息受理时额外携带不透明 `mediaIds`，只暴露附件数量与分组（附件数为 2 可推断含预览图），仍不暴露媒体类型（§2.5）。客户端首期只上传 `variant:"media"` 对象；`variant:"preview"` 保留能力、首期不产生（§2.2）。
- **对象名**：服务端对象 key 为 256 位随机串，不含地址、时间、类型；key 不出现在日志/错误上报。
- **TTL 锚点**：媒体对象上传后先按“上传时间 + 7 天”作为孤儿 TTL；`/v1/messages` 受理消息后，被该消息列出的对象改为“消息服务端接收时间 + 7 天”（只延长，不缩短）。客户端展示以消息 TTL/`expiresAt` 为准；未发送或被遗漏的孤儿对象按上传时间 + 7 天清理。
- **ack 即删与 tombstone**：`media_ack` 后立即删除对象；`media_tombstones` 只保留 `{mediaId, state, ackedAt?, expiresAt}`，`acked` 至原 TTL、`expired` 再保留 7 天（最长 14 天），不含内容，用于区分 acked/expired/unknown；隐私政策需披露该保留期，不存内容密钥、密文或地址。
- **明文边界**：core 解密后的明文只在内存或受保护临时文件；大文件只返回 handle，路径、生命周期与清理责任见 §2.4；锁屏、登录过期、退出应用时清除。
- **取消无半成品**：上传取消不得留下可下载对象；有 abort API 时删除，无 abort API 时按 TTL 清理；下载取消删除半成品临时文件。
- **消息侧关联**：`mediaId`、`attachmentId`、`variant` 与每个附件的内容密钥必须放在加密的内层消息 payload（`variant` 保留能力、首期只出现 `media`；`previewMediaId` 预留不用）；`message_send` 的 `kind:"media"`、`Message.attachments` 与内层 `atts` 的映射见 [消息 MVP 契约](messaging-v1-draft.md) §6.2，外层 `mediaIds` 关联见 §2.5。
- **接收方不受会员限制**：会员限制只作用于发送；接收方可以下载非会员发来的媒体。

## 6. 明确不写入契约的部分

以下为实现自由，评审不冻结：

- 分片大小、分片数量、上传协议（直传/代理/多段）。
- 重传策略、退避参数、重试次数。
- 压缩、转码、缩略图生成方式与参数。
- 存储后端细节（R2 生命周期、CDN、对象布局、清理任务）。
- 进度事件节流频率与 UI 动画。
- 系统选择器、相机、麦克风权限流程（属于 `PlatformAdapter` / 各端实现）。
- 取消的实现细节（本地 I/O 中断方式）——命令面已冻结为 `media_cancel`。

## 7. 联动实现点（本轮不改代码）

### 7.1 Rust core

- `crates/keel-contracts`：已新增 4 条命令常量、请求/响应 DTO、2 个事件常量与 payload，并补媒体错误码常量（复用 v3 2.9）；`COMMANDS` 目录与 `contract_dump` 已更新为 23 条。D11 已升 3，媒体加入不再另升。
- `crates/keel-core`（或媒体模块）：明文句柄读取、内容密钥生成、secretstream 加密/解密、上传/下载编排、进度发送、取消清理、tombstone、TTL 锚点、会员与大小/格式校验。
- `media_upload` 的 `plaintext` handle 由 core 管理；UI 不得持有内容密钥或直接构造密文。
- 测试：命令名唯一且 snake_case、DTO camelCase、事件名唯一且 kebab-case、错误码唯一、幂等/取消/过期/tombstone 路径。

### 7.2 TypeScript 绑定

- `packages/contracts`：`commands.ts` 增加 4 条命令；`events.ts` 增加 2 个事件与 payload；`errors.ts` 补媒体相关错误码（复用 v3 2.9 提案）；新增 `media.ts` 放 `MediaUploadRequest/Response` 等 DTO；`index.ts` 导出。
- `CoreClient` / 客户端绑定：新增 `mediaUpload`、`mediaDownload`、`mediaAck`、`mediaCancel` 方法；`subscribeUiEvent` 复用现有入口。
- `check-contracts.mjs` / `contract_dump`：目录清单已为 23（D11 删除 3 条、媒体新增 4 条），补 DTO/命令映射校验（当前只校验目录）。
- UI：上传/下载进度、取消、失败重试、会员限制、格式/大小错误文案；大文件只接收 handle，明文清理。

### 7.3 四端

| 端 | 需要接的点 |
|---|---|
| iOS | 图片选择（PHPicker）/相机、麦克风权限、AVFoundation 读取时长/尺寸、受保护临时文件、后台上传下载策略、锁屏/退出清理 |
| Android | Photo Picker / CameraX、MediaRecorder、MediaMetadataRetriever、受保护临时文件、前台服务或 WorkManager 处理长上传、GMS 设备范围 |
| macOS | 文件选择、AVFoundation 时长/尺寸、受保护临时文件、网络与休眠恢复 |
| Windows | 文件选择、Media Foundation 时长/尺寸、受保护临时文件、网络与休眠恢复 |
| 共用 | 进度/取消 UI、错误码映射、7 天本地保留与重发、锁屏/登录过期/退出清理、tombstone 状态展示 |

### 7.4 服务端（依赖项，不在本仓库代码范围）

- R2 密文对象、7 天生命周期、ack 即删、`media_tombstones`、幂等键（`uploadId` + 密文 SHA-256）、会员校验、密文大小上限、限流。
- 媒体 TTL 锚点：上传时暂定上传时间 + 7 天；消息受理后改为消息接收时间 + 7 天。
- 取消 abort/TTL 清理；不解析明文、不生成缩略图、不做格式转换。

## 8. 已确认（2026-12-07，全部关闭）

本轮已确认：

- 首期语音格式：**M4A / AAC**（`audio/mp4`）。
- **10 MB 按明文计量**：客户端加密前校验；标准密文精确长度 `C(n) = 24 + n + 16 × max(1, ceil(n / 1,048,576))`，10 MiB（10,485,760 B）→ 10,485,944 B（开销 184 B）；服务端按密文上限 **10 MiB + 128 KiB（10,616,832 字节，宽松兜底、含 130,888 B 余量、不反推明文）** 兜底（2026-12-11 定稿；2026-12-18 D11 核定开销公式）。
- **Q2 取消信令**：新增 `media_cancel` 控制命令，按 `taskId` 取消；不使用绑定层自定义取消协议。
- **Q4 元数据可见性**：中继只暴露 `kind=media` 与密文大小；mime、时长、尺寸全部放在加密内层，由内层 `t` 区分 image/voice。
- **Q5 tombstone 与错误码粒度**：采用本文方案——`acked` 保留至原 TTL，`expired` 再保留 7 天（最长 14 天）；acked/unknown 返回 `NOT_FOUND`，expired（tombstone 仍在）返回 `MEDIA_EXPIRED`；重复 ack 幂等成功。

无剩余开放问题；代码实现阶段只允许实现自由（见第 6 节），不得改变上述语义。

## 9. 交付状态

| 产出 | 状态 |
|---|---|
| 本文档（媒体契约增量） | 已冻结并已进契约（2026-12-07；4 命令 + 2 事件）；2026-12-11 增补 `to`、原始字节传输与鉴权/幂等规则、handle 语义（§2.4）、对象与消息关联（§2.5） |
| `crates/keel-contracts` 修改 | 已完成（命令、DTO、事件、错误码；2026-12-11 增加 `MediaUploadRequest.to` 与消息侧 `MessageAttachment`/`MessageKind::Media`/`MessageSendRequest.attachments`） |
| `packages/contracts` 修改 | 已完成（同上） |
| `CONTRACT_VERSION` | 保持 4（媒体增补不另升） |
| 命令/事件实现（core/服务端） | 未实现；S6 第二步做 core，服务端由 Cloudflare PM 并行 |
