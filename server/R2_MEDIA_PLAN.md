# S6 媒体第二拍：R2 服务端方案（草案，未实现）

> **状态：方案稿。** 不动代码、不建资源。契约依据 `docs/contract/media-v3-draft.md`
> （2026-12-07 冻结）与 `docs/tech/requirements.md` 媒体章节；实现前需用户确认
> 下方「待拍板」项。本文所有 bucket 名与 secret 名为建议值。

## 1. 结论先行

- 上传走 Worker 直收（`POST /v1/media`），密文以对象形式写 R2；下载走 Worker 代理 +
  HMAC 签名 URL（`GET /m/{key}?exp=&kid=&sig=`）。**不用 R2 S3 预签名 URL**：契约已
  定义自有签名 URL，且避免额外 S3 凭证与 CORS 面。
- R2 只存不透明密文字节，对象 key = 客户端不可猜的 256 位随机 `mediaId`；服务端
  不解析 mime/尺寸/时长（全在内层）。
- D1 仍是权威：`media_objects` 记录归属/TTL/状态，`media_tombstones` 记录 acked/expired；
  R2 由 app 层删除，bucket 生命周期仅作兜底。
- 媒体 TTL 与消息一致（7 天），ack 即删对象；tombstone 最长 14 天（acked 到原 TTL，
  expired 到原 TTL+7 天）。

## 2. R2 bucket、区域与生命周期

| 项 | 建议 |
|---|---|
| 生产 bucket | `keel-media` |
| 预发 bucket | `keel-media-staging` |
| 区域 | Automatic（R2 无区域概念，仅创建时 location hint；不指定即自动就近） |
| 对象 key | `m/<mediaId>`（mediaId = 32B 随机，base64url 无填充） |
| 生命周期 | prefix `m/`，15 天过期删除（兜底；app 层 7 天 TTL 为准） |
| 版本/多版本 | 不开启 |
| 自定义域 | 不绑定；下载统一走 Worker `/m/*` |

说明：R2 生命周期按对象创建时间计，而媒体 TTL 从「消息被接收」起算，最坏是上传后
第 6 天被引用、第 13 天到期，故兜底设为 15 天，避免误删仍有效的对象。

## 3. D1 数据模型

```sql
-- 媒体对象（服务器可见的元数据；不含 mime/尺寸/密钥）
CREATE TABLE media_objects (
  media_id     TEXT PRIMARY KEY,      -- 32B base64url
  owner        TEXT NOT NULL,         -- 上传者地址
  upload_id    TEXT NOT NULL,         -- 客户端幂等键
  ciphertext_size INTEGER NOT NULL,   -- 字节
  ciphertext_sha256 TEXT NOT NULL,    -- 64 hex，用于 ETag
  created_at   INTEGER NOT NULL,      -- ms
  expires_at   INTEGER NOT NULL,      -- 上传时 now+7d；消息受理后改为 received_at+7d
  message_id   TEXT,                  -- 首次引用它的消息（可空，便于审计）
  recipient    TEXT NOT NULL,         -- 上传时由 `to` 指定，签名/ack 鉴权用
  state        TEXT NOT NULL DEFAULT 'active' -- active | acked | expired
);
CREATE UNIQUE INDEX media_objects_owner_upload ON media_objects(owner, upload_id);
CREATE INDEX media_objects_expires ON media_objects(expires_at) WHERE state = 'active';

-- tombstone（ack 后/过期后保留，供下载返回 NOT_FOUND / MEDIA_EXPIRED）
CREATE TABLE media_tombstones (
  media_id   TEXT PRIMARY KEY,
  state      TEXT NOT NULL,           -- acked | expired
  acked_at   INTEGER,
  expires_at INTEGER NOT NULL,        -- 原 TTL；expired 状态为原 TTL+7d
  updated_at INTEGER NOT NULL
);
CREATE INDEX media_tombstones_expires ON media_tombstones(expires_at);
```

- `upload_id` 幂等：同一 owner 重复上传返回同一 `mediaId`（含 `ciphertextSha256`），
  不再写 R2。
- `message_id/recipient` 在消息受理时回填（消息外层 `kind=media` 且内层引用该 key 时，
  服务器只能从外层拿到 kind，不能解出引用关系——**见待拍板 #2**）。
- 过期后行保留：`state='expired'` 仅存元数据，随 tombstone 到期一并删除（见 §5）；
  sign 据此对 owner/recipient 返回 410，其他主体仍 404。

## 4. 路由草案（与 media-v3 对齐）

### 4.1 `POST /v1/media`（上传，access + 会员）
- 请求体：**原始字节**（`Content-Type: application/octet-stream`），不用 JSON/base64。
  头部（名称以契约补齐为准）：`X-Keel-Upload-Id`（幂等键）、
  `X-Keel-Ciphertext-Sha256`（64 hex）、`X-Keel-To`（收件人地址）。
- 计量：10 MB 按**明文**计；标准密文精确长度 `C(n) = 24 + n + 16 × max(1, ceil(n / 1,048,576))`（24 B header + 1 MiB 分块 XChaCha20-Poly1305、每块 16 B tag），10 MiB（10,485,760 B）→ 10,485,944 B（开销 184 B）；服务端密文上限 = 10 MiB + 128 KiB（10,616,832 B，宽松兜底：含 130,888 B 余量、只计原始密文 body 字节、不解密/不反推明文）。服务端日限 100 × 10,616,832 = 1,061,683,200 B（≈1.061 GB ≈1 GiB/天）。
- 流程：鉴权 → 会员校验（见 §4.5）→ 限流 → 校验 `to` 地址格式（不查目录，避免探测）
  → 幂等查 `media_objects(owner, uploadId)`（同 owner 同 uploadId 同 `to` 返回原结果；
  同 uploadId 不同 `to` → 409）→ 流式读体（超上限 413）→ 校验 sha256 → R2 `put` →
  D1 插入 → 返回 `{mediaId, ciphertextSize, ciphertextSha256, expiresAt}`。
- 不接收 kind/mime/variant；不解析密文。
- 幂等只对 `state='active'` 命中返回旧 `mediaId`；行已过期（保留行 `state='expired'`
  或残留 acked）时，同 `uploadId` 重放按**原子换新**处理：写入新对象并把行改写为新
  `mediaId`/`state='active'`（旧 tombstone 不动）。客户端按消息状态决定是否重传。
- 限流：按地址，30 次/分钟、100 次/天（1 GiB/天由 100 个/天 × 单条密文上限自然封顶），计数进现有 `rate_counters`。

### 4.5 会员开关
- 环境变量 `MEDIA_MEMBERSHIP_ENFORCED`（字符串 `"true"`/`"false"`），**默认生产为 true**，
  本地与预发可设 false；**只作用于上传入口**（sign/ack 只做 owner/recipient 归属鉴权），
  非会员上传返回 403 `membership_required`（开关关闭时跳过）。

### 4.2 `POST /v1/media/{key}/sign`（签下载 URL，access）
- 鉴权：只允许 `media_objects.owner` 或 `media_objects.recipient` 两方；其他调用一律
  404（不区分「不存在」与「无权」，避免枚举）。
- 请求：无 body 或 `{}`；校验 key 格式与存在性（active 才签；acked→404，expired→410）。
- 读时过期判定：`state='expired'` 或 `expires_at <= now` 一律按过期处理（`== now` 视为过期），
  不依赖 cron 节奏；owner/recipient → 410 `media_expired`，其他主体 → 404；判定只读，不改行状态。
- 返回：`{url:"https://<api-host>/m/{key}?exp=<ms>&kid=<id>&sig=<hmac>", expiresAt}`，1 小时有效。
- 签名：HMAC-SHA256，输入 `keel/media/v1\0key\0exp`，secret 32B；`kid` 标识当前/上一把 key，
  双 key 重叠 ≥1h；常量时间比较；`/m/*` 与 sign 的 query/body 不入日志。
- 限流：按地址 60 次/分钟（初始值）。

### 4.3 `GET /m/{key}?exp=&kid=&sig=`（下载，无 access）
- 校验签名与 exp → 查 tombstone（acked→404 `NOT_FOUND`；expired→410 `MEDIA_EXPIRED`）→
  行态读时判定（`state='expired'` 或 `expires_at <= now` → 410，`== now` 视为过期）→
  R2 `get`；支持 `Range`（206）与 `If-None-Match`（304，ETag=`sha256`）。
- 响应头：`Cache-Control: private, no-store`、`Content-Length`、`ETag`、
  `Accept-Ranges: bytes`；不返回 mime（客户端按内层判断，统一 `application/octet-stream`）。
- 失败统一 404/410，不泄露对象是否存在之外的信息；日志只记 requestId。

### 4.4 `POST /v1/media/ack`（access，阶段 C 已实现）
- 请求：`{ids:[mediaId...]}`（≤200，90/批）；只允许 `media_objects.owner` 或
  `recipient` 两方 ack，其他调用按不存在处理（静默忽略，不泄露）。
- 流程：D1 事务写 tombstone(state=acked, expires_at=原 TTL) + 删除 `media_objects` 行 →
  R2 `delete`（best-effort；失败只靠 cron 兜底，不加队列）→ 返回 `{acked:[...]}`。
- 幂等：重复 ack 不再删、不报错；tombstone 已存在（含 expired）则 `ON CONFLICT DO NOTHING`
  保持原终态，不会把 expired 改回 acked。**无服务端 cancel 路由**：取消由 core 中止，孤儿靠 7 天 TTL。

## 5. 清理（cron，沿用 `scheduled`）

每 5 分钟：
1. `state='active'` 且 `expires_at <= now`：写 tombstone(state=expired, expires_at=原 TTL+7d)，
   将 `media_objects.state` 置 `'expired'`（**保留行**），R2 delete（批 ≤500，10 批上限）。
2. `media_tombstones.expires_at <= now`：删 tombstone，并删同 `media_id` 的
   `media_objects` 行（此时保证非 active）。
3. R2 生命周期 15 天兜底处理漏删对象。

注意顺序：先写 tombstone，再置行 state / 删对象，保证下载与签名侧状态可判定；tombstone
写入幂等（`ON CONFLICT DO NOTHING`）。cron 只是后台回收；sign/下载在读时按
`state`/`expires_at` 即时判定过期，不依赖 cron 的 5 分钟节奏。

**为什么保留过期行**（2026-12-11 主 PM 拍板 B）：sign 需先做 owner/recipient 鉴权才能
返回 410；行删除后 tombstone 不含 owner，只能对任何知道 mediaId 的鉴权者 410 或一律
404，前者违反「其他主体 404」、后者让 core 拿不到 `media_expired`。故过期行只存元数据、
保留至 tombstone 到期再删；R2 对象在过期当下即删。

## 6. 本地测试方案（miniflare R2）

- R2 binding 由 `wrangler.jsonc` 的 `r2_buckets` 提供，vitest 插件读取同一配置；若当期
  插件版本需要显式声明本地绑定，按插件文档补 `r2Buckets` 配置。
- 用例：
  1. 上传→下载全链路（小密文）：返回 mediaId、sha256 一致；
  2. 同 uploadId 幂等：返回同 mediaId，不重复写 R2；
  3. 超上限（构造 >10MB+开销）→ 413；sha256 不符 → 400；
  4. sign→`/m/*`：有效 200、过期 exp 401/403、篡改 sig 401、acked 404、expired 410；
  5. Range 206、If-None-Match 304、ETag 稳定；
  6. ack：写 tombstone、R2 对象删除、二次 ack 幂等；
  7. cron：过期对象写 expired tombstone 并删除，tombstone 到期回收；
  8. 限流：上传/签名按地址计数 429 + Retry-After；
  9. 非会员上传 403 `membership_required`。
- miniflare R2 支持 `put/get/delete/head` 与 `range` 选项；不需要真实 bucket。

## 7. R2 用量估算（10 MB/条，7 天窗口）

- 稳态存储 ≈ 每日媒体条数 × 10 MB × 7（取整；混合文本可忽略）。
  - 100 条/天 ≈ 7 GB；500 条/天 ≈ 35 GB；1,000 条/天 ≈ 70 GB。
- 免费额度 10 GB 存储、Class A 1M/月、Class B 10M/月 → 约 140 条/天即触顶存储，
  正式放量前需 Workers Paid + R2 按量（存储 $0.015/GB-月，出口流量免费）。
- 操作量：每条 = 1 次 Put（Class A）+ 每次下载 1 次 Get（Class B）+ ack/过期 Delete；
  1,000 条/天且各下载 2 次 ≈ 30k Class A + 60k Class B/月，远低于免费额度。
- 预发 bucket 只放测试数据，可用生命周期 3 天。

## 8. 绑定、secret 与部署顺序

`wrangler.jsonc` 新增（生产顶层 + `env.staging`）：

```jsonc
"r2_buckets": [
  { "binding": "MEDIA", "bucket_name": "keel-media" }
]
```

secret（两环境各一份，本地写 `.dev.vars`）：
- `MEDIA_URL_SIGNING_KEY`：32B base64url，当前签名 key；
- `MEDIA_URL_SIGNING_KEY_NEXT`：轮换用下一把（可空；双 key 重叠 ≥1h）。

vars（非 secret）：`MEDIA_MEMBERSHIP_ENFORCED` — 生产 `"true"`、预发/本地 `"false"`。

部署顺序：
1. `wrangler r2 bucket create keel-media` / `keel-media-staging`；
2. 配置 `r2_buckets` 与 env.staging 绑定 → `wrangler deploy --dry-run` 验证；
3. `wrangler secret put MEDIA_URL_SIGNING_KEY`（两环境）；
4. D1 新增迁移（media_objects / media_tombstones）→ 本地 + 远程 apply；
5. `wrangler deploy` 生产/预发 → workers.dev 或 Custom Domain 冒烟（上传/签名/下载/ack）；
6. 观察一周 R2 用量，再决定是否加生命周期/告警。

## 9. `07a9d30` 与 Quinn 复核结论（只作为参考）

- `07a9d30` 是站内下载代理 Worker（`download-worker/`），与媒体 R2 无代码复用；
  上游 host 固定、tag/asset 正则白名单，**无用户可控 host，不存在 SSRF 入口**；
  `redirect: follow` 仅到 GitHub 资产域。
- Quinn 首轮必须修（缓存/Range/条件请求）已由 `77a67b6`、`c610b10` 修复：只缓存完整
  200，Range/条件/HEAD 绕过缓存，缓存键用本域合成 URL；复审无必须修项，仅建议调整
  超时异常判定与 `Cache-Control: no-cache` 绕过。该结论**不阻塞**媒体下载设计，但
  媒体 `/m/*` 的缓存策略应按契约 `private, no-store` 实现，不复用代理缓存。

## 10. 已拍板（2026-12-11）

1. **上传编码**：原始字节（`application/octet-stream`）；`uploadId`、`sha256`、`to`
   走请求头，不用 JSON/base64。
2. **下载授权**：`POST /v1/media` 新增 `to` 收件人；`media_objects` 记录 owner 与
   recipient；`sign` 与 `ack` 只允许这两方，其他调用按 404/静默忽略处理。契约做加法，
   `CONTRACT_VERSION` 仍为 4；以总架构师补齐后的契约为实现依据。
3. **大小计量**：10 MB 按明文计；标准密文精确长度 `C(n) = 24 + n + 16 × max(1, ceil(n / 1,048,576))`，10 MiB（10,485,760 B）→ 10,485,944 B（开销 184 B）；服务端密文上限 10 MiB + 128 KiB（10,616,832 B，宽松兜底、余量 130,888 B、不反推明文）；100 × 上限 = 1,061,683,200 B ≈1.061 GB ≈1 GiB/天（2026-12-18 D11 核定）。
4. **会员校验**：`MEDIA_MEMBERSHIP_ENFORCED` 环境变量开关，生产强制、本地/预发可放开，
   默认生产开；**只作用于上传入口**（sign/ack 只做 owner/recipient 归属鉴权）。
5. **R2 删除失败**：即时删除 best-effort，失败只靠 cron 兜底，不加重试队列。

实现前仍需等：契约补齐（`to` 字段、头部名、错误码）与双端契约落码；本方案可按上述
口径直接进入开发。

## 11. 建桶待确认清单（需用户放行，未执行）

| 项 | 生产 | 预发 |
|---|---|---|
| bucket | `keel-media` | `keel-media-staging` |
| 区域 | Automatic | Automatic |
| 对象前缀 | `m/` | `m/` |
| 生命周期 | 前缀 `m/`，15 天删除（兜底） | 前缀 `m/`，3 天删除 |
| 公共访问 / 自定义域 | 不开启 | 不开启 |
| CORS | 不需要（客户端不直连 R2） | 不需要 |

前置条件：
- Cloudflare 账号具备 R2 写权限（当前 OAuth token 已含 `workers`/`d1` 等，R2 权限需确认）；
- R2 需要绑定支付方式才能创建 bucket（即使只用免费额度）；
- 免费额度：10 GB 存储、Class A 1M/月、Class B 10M/月；超出按量计费
  （存储约 $0.015/GB-月，出口流量免费）。按 10 MB/条、7 天窗口，约 140 条/天触顶存储。
- 建桶本身**不产生**存储费用，只有写入对象后开始计量。

放行后执行（非本次）：
```bash
npx wrangler r2 bucket create keel-media
npx wrangler r2 bucket create keel-media-staging
# 生命周期用 Dashboard 或 r2 lifecycle 配置（prefix m/，expire after 15/3 days）
```
回滚：确认无对象后可 `wrangler r2 bucket delete <name>`；有对象时先清空。

