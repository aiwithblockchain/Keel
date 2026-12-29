# Keel Server（消息 MVP 服务端，S1b 进行中）

Cloudflare Workers + D1 + Durable Objects 的服务端，对应消息 MVP 里程碑 **S1**/S1b。

> **状态：S1 已收口；S1b 阶段 1–2 已落地**（冻结稿
> `docs/contract/messaging-v1-draft.md`，`CONTRACT_VERSION = 4`）。已实现：
> challenge（bech32m 地址推导、32B/5 分钟、D1、惰性清理、10 次/小时限流、
> **服务端签发 `iat`**）、verify（`{challengeId, sig}`、原子消费、secp256k1
> low-S 验签、iat 与 challenge 记录逐字比对、首登 D1 batch、access/refresh 初始签发）、
> refresh（单 batch「建行 → CAS → 标记旧 token 已用 → 写后继/access」、
> `rotation_id` 赢家标记、10 分钟幂等窗、AES-256-GCM 独立 IV 密封后继、
> 超窗/清理后重放/解密失败吊销 family、读时 + Cron 双重清理）、access token 校验、
> directory（bech32m 严格校验、混合大小写 400、恒 200 查询、60 次/小时限流）、
> messages（外层 CBOR 校验、D1 单批去重 + 每收件人 `serverSeq`、发送/收件限流、
> 关系门禁与首条请求、收件箱/单对配额）、requests/block（请求列表、accept/reject、
> block/unblock/list、24h 冷却、幂等表）、ack（收件箱幂等确认、清空信封密文、>90 分批绑定）。
> **HTTP 路由与错误码已全部收口到冻结码表，无 501/`not_implemented`**。
> S1b 阶段 1–2：WS 帧编解码/校验、首帧 auth 状态机（5s/4408、auth_ok、4401）、
> 升级前 IP 限流、鉴权后账号+IP 限流（4429）、连接枢纽（hibernation WebSocket）、
> 每地址 3 连接上限、90s 空闲、4409 顶号（含待鉴权旧 token）、WS ack 帧、
> message/request/relation 推送。
> **阶段 3–4 已落地**：`resume` D1 keyset 分页回放（≤200 条 / 512 KiB、连接内
> `serverSeq` 有序投递 + 256 帧缓冲）、`receipt` 推送、发送方回执账本
> `message_receipts`（delivered/undelivered/expired 终态先到先定、保留 ≥7 天）、
> `POST /v1/messages/status`。

## 登录签名契约（已冻结）

`iat` 已定稿：**服务端签发，客户端不得自选**。

- challenge 响应：`{challengeId, challenge, iat, expiresAt, purpose:"login"}`；`iat` 为
  Unix **秒**，写入 challenge 记录。
- verify 请求仅接受 `{challengeId, sig}`（HTTP 契约字段为 `sig`；`sig` 为 base64url
  64B compact r‖s。IPC 的 `session_login.signature` 是另一层字段，不要混用）。
- 签名对象：确定性 CBOR（RFC 8949 §4.2.1）map `{act:"login", pk:bstr(33), ch:bstr(32),
  iat:uint}`，前置裸 UTF-8 领域标签与分隔符：`UTF8("keel/auth/v1") || 0x00 ||
  canonical_cbor`。键序由编码后字节排序决定，实际为 `ch < act < iat < pk`。
- 服务端只使用 challenge 记录里的 `iat` 重建签名对象；与客户端提供值无任何协商。

## refresh 轮换要点

- 同一 D1 batch 的顺序（冻结稿 §4）：
  1. `INSERT INTO refresh_rotations (old_hash, rotation_id, idem_until)
     VALUES (?, NULL, now+600) ON CONFLICT(old_hash) DO NOTHING` —— 建行必须带初值；
  2. 条件 UPDATE CAS：`rotation_id IS NULL AND idem_until > now` 且 family 未吊销时，
     写入 `rotation_id`（胜者标记）、`family_id`、`new_hash`、`new_token_ct`、
     `new_token_iv`、`rotated_at`、`idem_until`；
  3. 同一批把旧 token hash 标记已用（`rotated_at`）；
  4. 以 `rotation_id = 本次生成的 id` 为条件写后继 refresh 行与 access 行。
- 败者（含并发）读胜者行：10 分钟窗内解密返回同一后继**和同一 access**；超窗、记录
  已被清理、解密/hash 校验失败、旧格式密文（无 `r2:` 前缀）或派生 access 行缺失/已
  吊销/已过期/已非最新（`issued_at != MAX`）→ 吊销 family + 401（失败关闭）。
  `rotated_at` 是永久「已用」标记，轮换记录清理后旧 token 仍不会被当作新 refresh 接受。
- 密封：AES-256-GCM，独立 12B IV 列（`new_token_iv`，同一 secret 下不复用），AAD 精确为
  `UTF8("keel/refresh/v1") || old_hash || family_id`（无分隔符）；明文为 v2 格式
  `r2:<successor>`（旧版无前缀记录在途重放按失败关闭处理）。
- 窗内容差（#12）：胜者与重放共用确定性派生的 access token——HKDF-SHA256，
  IKM=`REFRESH_SEAL_KEY`（32B 原始密钥，仅作根密钥）、salt=`UTF8("keel/access/v1")`、
  info=`UTF8("keel/access/v1\0") || UTF8(old_hash) || 0x00 || UTF8(family_id)`，输出
  32B → base64url 43 字符（256 位，与 `randomToken(32)` 同形态）；与 `seal.ts` 的
  AES-GCM 流完全域分离。重放复用既有 `access_tokens` 行，不新增行、不递增
  `issued_at`，因此窗内多次重放不会使合法端最早拿到的 access 在 `/v1/devices/push`
  失效；真实新登录/新 refresh 胜者仍签发严格更大 `issued_at` 的新 access，旧 access 在
  push 仍 401。窗内重放的 access 剩余寿命最坏约 2 分钟（access TTL 12 分钟 > 幂等窗
  10 分钟），客户端应以响应 `accessExpiresAt` 为准并可立即用后继 refresh 再轮换拿新
  access。
- 限流（#13）：`POST /v1/auth/refresh` 先按 IP 120 次/分钟、再按地址（key 为地址
  SHA-256，不落明文）30 次/分钟限流，超限 429 `rate_limited` + `Retry-After`；D1 计数
  失败关闭。阈值容忍 NAT 多设备与移动端并发/single-flight 重放突发。
- 迁移注释说明：已应用的 `0004_s1_auth.sql` / `0006_s1_rot_v2_messages.sql` 中
  「30s 幂等窗」是历史注释，**不要修改已应用迁移 SQL**；当前窗口以
  `src/config.ts` 的 `REFRESH_IDEMPOTENCY_WINDOW_MS`（10 分钟）为准。
- `idem_until` 过期记录在读时清理，`scheduled`（`*/5 * * * *`）兜底清理。

## messages（发送）要点

- 校验顺序：token → `envelope.from == token 地址` → 外层 CBOR/尺寸/版本/`kind=1` →
  `to` bech32m 校验与规范化（全大写接受，查库/写库/限流分桶一律用规范化小写；非法
  或自发 → 403 通用文案）→ **去重查 `(from_addr, id)`（先于限流，配额耗尽时同 id
  重试仍返回原 seq）** → 限流 → 收件账号存在性（403 通用文案）。
- 外层 CBOR 严格性：拒绝重复键、非最短整数、未按编码字节升序的 map 键、`suite 1` 的
  `sig` 与未知字段；`eph` 必须是 33B 压缩公钥且为合法 secp256k1 曲线点；
  请求体在读取前按 `Content-Length` + 流式上限 128 KiB 拦截（413）。
- 单批：`seq_counters` upsert → 按全局唯一 `(sender, id)`（契约 `(from_addr, id)`）
  insert-select 并分配 `next_seq` → `changes()=1` 时递增 → 读回胜者行。
- `serverSeq` 上限在插入前判定：counter 超过 `2^53-1` 直接 500 失败关闭，不依赖唯一
  索引冲突；未注册收件人不写收件人维度限流 key（发件人配额已计入）。
- 重复 `(from, id)`：`202` 返回首次的 `serverSeq`/`receivedAt`，不重复入队；同 id
  换 `to` → 409 `conflict`。`serverSeq` 每收件人单调递增，超过 `2^53-1` 失败关闭。
- 限流（D1 权威）：发件人 60 条/分钟、2,000 条/天；收件人 300 条/分钟。
- TTL：`received_at + DEV_MESSAGE_TTL_SECONDS`（默认 7 天），不读内层 `exp`。过期行
  在读时被过滤（同 id 重试按新消息分配新 seq）；Cron `scheduled` 按批
  （500 行/批，单次最多 10 批）删除 `expire_at <= now` 的消息，与 refresh 清理同任务。
- 关系与配额：被拉黑（任一方向）→ 403 通用文案；解除后 24h 冷却**非对称**——只
  约束被拉黑/被拒绝方（blocked → blocker）向解除方发起请求，解除方主动发消息不受
  冷却限制；未建立已接受关系 → 按「消息请求」处理（text、密文 ≤4 KiB、每对 1 条，
  SQL 级原子守卫，写 `requests` 与消息同批），同对已有待处理请求 → 429
  `rate_limited`；新请求另有全局发件人 5 条/天、20 条/周与单收件人待处理上限 20；
  收件箱待处理 10,000 条 / 256 MiB、每对 100 条，满 → 429 `mailbox_full`。
- **SQL 级关系守卫**：门禁是批前读，插入语句本身再复查「任一方向 active block」
  （请求路径另加冷却方向、已有待处理请求、已有已接受关系），并发下批内状态变化时
  插入 0 行。同 id 已存在时仍按去重返回 202/409，不会被守卫判成 403；
  `changes()=0` 后先重读 `(from,id)`：存在 → 202/409，即使此刻已有 block/pending
  也不判 403/429；不存在才做诊断：block/冷却/已接受关系 → 403（拉黑优先，同时有
  pending 也 403）；未接受且有待处理请求 → 429；均未命中则重试一次，仍失败 500。
- 配额并发口径：窗口类（5/天、20/周等）走 `rate_counters` 原子 UPSERT；库存类
  （每对 100、单收件人 20、收件箱 10,000 条/256 MiB）接受先读后插的小超限，残余
  风险已记录；「首条每对 1 条」是 SQL 原子硬边界，不是库存配额。
- D1 提交后向收件人 Mailbox DO 发一次 best-effort 唤醒（`{id, serverSeq,
  receivedAt, request}`）；**仅实际插入成功（`changes()=1`）的那一条推送**，并发同
  id 的败方即使读到胜者行也不再唤醒；DO 抛错只吞掉，不重试、不回滚，仍返回 202。

## 请求与拉黑（requests/block）要点

- `GET /v1/requests`：`{requests:[{peer, receivedAt, id}]}`，只列发给我、未过期、
  未被我拉黑的 `requested` 行；不含明文。
- `POST /v1/requests/{peer}/accept`：请求行 `requested → accepted`，返回 `acceptedAt`；
  重复 accept 返回同一时间；已接受关系（任一方向）即成功；不存在/过期/已拉黑 → 404。
- `POST /v1/requests/{peer}/reject`：拒绝即拉黑（`blocks(me→peer)`），删除请求消息与
  关系行，返回 `blockedAt`；重复 reject / 已拉黑再 reject 返回同一 `blockedAt`；
  对已接受会话 reject → 409 `conflict`。
- `POST /v1/block/{peer}`：不校验地址是否存在（200）；重复 block 返回同一
  `blockedAt`；冷却期内再 block 清空解除状态，冷却从下次 unblock 重新计算。
- `DELETE /v1/block/{peer}`：首次解除写入 `unblockedAt` 与 `cooldownUntil = +24h`；
  冷却中重复解除返回原值；冷却后解除 `cooldownUntil = null`；从未拉黑 →
  `{unblockedAt:null, cooldownUntil:null}`。解除同时重置关系（需重新走首条请求）。
  冷却非对称：只约束被拉黑方在 24h 内不能向解除方发起请求；解除方主动发消息不受限。
- `GET /v1/block`：只列当前生效（`unblocked_at IS NULL`）的 `{address, blockedAt}`。
- 关系重置：block/reject/unblock 都会删除该对双向 `requests` 行；待处理请求消息
  在 block/reject 时按 `requests` 行做 SQL 子查询删除（不依赖批前快照），并发残留
  的请求消息也会被清掉。
- 新请求配额：全局发件人 5 条/天、20 条/周；单收件人待处理请求 20 条，超出 →
  429 `rate_limited`（沿用冻结错误码）。
- 过期请求：读时惰性删除（消息+请求行），`scheduled` 也会批量清理。

## ack 要点

- `POST /v1/ack`：`{ids:[b64url(16B)]}` → `{acked:[id]}`；access 鉴权。
- 只处理收件人为 token 地址、未过期的消息：置 `acked_at` 并把信封密文清空为 `x''`；
  去重锚点 `(sender,id)`、`serverSeq`、`receivedAt` 保留到 TTL。
- 幂等：已 ack 的 id 再次提交仍成功；未知 id、他人收件箱 id、已删除/过期 id 一律
  忽略且不出现在 `acked`，不报错、不泄露；重复 id 在响应中去重。
- id 非 16B / 非 base64url / 非数组 → 400 `invalid_request`；无 token → 401。


## WS 要点（S1b 阶段 1–4）

- `GET /v1/ws` 不要求 Authorization：Worker 只做 Upgrade 检查与**升级前 IP 10/min**
  限流（超限 HTTP 429 + `Retry-After`），随后交给 Mailbox 连接枢纽 DO。
- 首帧鉴权：5 秒未到 → 4408；**首帧一到即清除 5s 计时**（D1 校验耗时不误杀）；
  非法 JSON/二进制 → 直接 4400（不发 error）；可解析但语义非法（非 auth、`v != 1`、
  未知 type、字段错误）→ `error{INVALID_INPUT}` 再 4400；token 失败 →
  `error{AUTH_FAILED}` 再 4401；D1/内部异常 → `error{INTERNAL}` 再 4500；
  成功回 `auth_ok { accessExpiresAt }`（毫秒，不回显地址/token）。
- 鉴权后账号+IP 10/min（D1 `rate_counters`）；超限 `error{RATE_LIMITED}` + 4429，
  同一 `retryAfterMs` 写入 close reason（≤123B UTF-8）。
- 连接枢纽：单一 `ws-hub` 实例（升级时地址未知）；hibernation WebSocket；
  鉴权后按地址登记，内存会话丢失时按 attachment 重建。每地址最多 3 条，超出按最近
  ping 关最旧（1001）；90 秒无 `ping` 关 1001；新登录（verify 成功）关掉该地址旧连接
  （4409，不发 error）；尚未鉴权、用被替换旧 token 完成 `auth` 的连接同样 4409。
- 帧命令：`ping`→`pong`；`ack{ids}` 与 HTTP `/v1/ack` 共用逻辑（幂等、清空信封，
  非法 id → INVALID_INPUT + 4400）。
- **`resume{afterSeq,limit?}`**：D1 keyset 按 `(recipient, server_seq)` 升序回放，
  只回放 `message` 帧；过滤 `acked_at IS NULL AND expire_at > now`；每批 ≤limit
  （默认/上限 200）或 512 KiB（按实际发送帧 JSON 的 UTF-8 字节计，含字段名/引号开销，
  超限下一行不计入）；批末 `resume_done { lastSeq: next_seq - 1, hasMore }`；
  `afterSeq` 不小于上界 → `done { lastSeq: 上界, hasMore: false }`。客户端
  `hasMore=true` 时以本批最后一条 `message` 的 `serverSeq` 继续翻页（`lastSeq` 是
  已分配上界，可用于推进本地游标）。回放结束时复查 access 宽限，过期则不冲刷缓冲，
  先 `error{AUTH_FAILED}` 再 4401。
- **实时有序投递**：每连接按 `serverSeq` 升序发送 `message`；`seq <= 已投递` 丢弃，
  缺口先缓冲、补齐后按序补发；缓冲超过 256 帧 → 1013（客户端重连 + resume）。
  resume 回放期间的实时帧先缓冲，`resume_done` 后按序补发。
- 推送：`message` 帧携带与 `POST /v1/messages` 相同的 envelope 字节串（base64url）；
  `request{created|accepted|rejected,pendingCount}`；`relation{blocked|unblocked}`；
  `receipt{messageId,status}`（只发消息发送方，不带 `serverSeq`，不进 resume）。
  accept 同批写 `delivered`；reject 先写 `undelivered` 再删消息；TTL 删除前写
  `expired`。全部 best-effort，失败不影响 HTTP 结果。
- access 过期宽限 30 秒：超时后的已鉴权帧 → `error{AUTH_FAILED}` + 4401；
  **向已过宽限的连接投递任何帧前先发 `error{AUTH_FAILED}` 再 4401，不投递该帧**；
  客户端走 HTTPS refresh 后重连。

## 发送方回执（S1b 阶段 4）

- 表 `message_receipts(sender,id,status,updated_at,retain_until)`，PK `(sender,id)`；
  `status ∈ delivered|undelivered|expired`，`retain_until = updated_at + 7d`。
- 终态先到先定：`INSERT ... ON CONFLICT(sender,id) DO NOTHING`；写入点：
  accept（同批，delivered）、reject（先于删消息，undelivered）、TTL 删除前
  （expired，含请求先过期、block/reject 删除的待处理消息）、首次 ack（delivered，
  HTTP 与 WS 共用；`acked_at` UPDATE 与回执 INSERT 在**同一个 D1 batch**，失败整体回滚）。
- 已 delivered 的消息 TTL 删除后账本仍保持 delivered；Cron 回收
  `retain_until < now` 的账本行。TTL 后同 `(sender,id)` 新消息插入时，同批删除旧
  账本行，避免新消息继承旧的 expired/delivered 终态。
- `POST /v1/messages/status`：`{ ids: [b64url(16B)] }`（≤200，去重保序）；只查
  调用方作为发送方的账本，命中按请求顺序返回 `{statuses:[{id,status}]}`，
  未命中/他人 id 忽略不回；D1 绑定额 90/批。
- `receipt` 只投递给发送方；错过时客户端用 status 端点回取。

## S1 验收口径（messages）

S1 服务端验收 = **D1 持久化 + ack 幂等 + 去重返回同一 `serverSeq`**。
推送丢失后的补发链路（WS 帧 / `sync_pull`）属 S0b，S1 不验收；推送本身是尽力步骤，
失败不影响 `202`。`503 unavailable` 保留给其他可重试场景。

## 验签依赖（已安装，版本写死）

`POST /v1/auth/verify` 使用：

- `@noble/curves` **2.5.0**（secp256k1；SHA-256 prehash、low-S、compact 64B r‖s）；
- `@scure/base` **2.4.0**（bech32m 编解码）。

两者为 `server/` 运行时 dependencies，版本精确锁定（无 `^`/`~`）；`npm audit` 为 0。
用途仅限 secp256k1 验签与 bech32m 地址编解码。

## 独立包说明

`server/` 是**独立 npm 包**，自带 `package.json` 与 `package-lock.json`：

- 不加入根 `package.json` 的 `workspaces`；
- 不修改根 `package.json` / `package-lock.json`；
- 依赖只在 `server/` 内安装（`cd server && npm install`）。

## 环境

- Node `>=26.13.0 <27`，npm `>=11.20.0 <12`（与仓库根一致）。
- 本地开发不需要 Cloudflare 账号；部署到 staging/production 需另行确认（真实 D1
  `database_id` 等）。

## 本地启动

```sh
cd server
npm install

# 启动 Worker（默认 http://127.0.0.1:8787）
# predev 会先自动执行 `wrangler d1 migrations apply keel --local`，
# 本地库不存在或缺少新迁移时都会补齐，不需要手动迁移
npm run dev
```

> **本地 D1 状态按 `database_id` 隔离**：`wrangler dev` 的本地 D1 文件按 `wrangler.jsonc`
> 里 `database_id` 的 sha256 存放（`.wrangler/state/v3/d1/miniflare-D1DatabaseObject/<sha256(id)>.sqlite`）。
> 因此修改生产 `database_id` 等于换了一个新的空本地库；`npm run dev` 现在通过 `predev`
> 自动应用本地迁移，空库不会再导致 500。本地联调数据随 id 变化重置属预期：需要保留时
> 先用 `wrangler d1 export` 导出或用旧文件手工迁移，不要改回生产 id；也不建议用「本地
> 临时改回旧 id」的方式保数据——改动会被提交覆盖，且与生产配置不一致。
> 需要单跑迁移时仍是 `npm run db:migrate:local`。

冒烟（另开终端）：

```sh
curl -i -X POST http://127.0.0.1:8787/v1/auth/challenge \
  -H 'content-type: application/json' \
  -d '{"pk":"<base64url 33B 压缩公钥>"}'
# 预期：HTTP/1.1 200，body:
# {"challengeId":"...","challenge":"...","iat":...,"expiresAt":...,"purpose":"login"}

curl -i http://127.0.0.1:8787/v1/unknown
# 预期：HTTP/1.1 404，body: {"error":{"code":"not_found","requestId":"..."}}

curl -i http://127.0.0.1:8787/v1/block
# 预期：HTTP/1.1 401，body: {"error":{"code":"unauthorized","requestId":"..."}}
```

Android 真机 / 模拟器联调统一用 `adb reverse tcp:8787 tcp:8787` + 默认 localhost
绑定（不需要 `--ip 0.0.0.0`），完整启动口径见 `server/LOCAL_DEV.md`。
客户端 base URL 见 `docs/tech/messaging-mvp-plan.md`「本地联调」。

## 测试与类型检查

```sh
cd server
npm test          # vitest run（workers pool + miniflare）
npm run test:watch
npm run typecheck # tsc --noEmit
```

- `test/ws-frames-vectors.test.ts`：逐条断言 `ws-frames.json` 12 条向量
  （客户端 parse 回环、服务端构造器回环）、帧类型覆盖、关闭码与 6 个 WS 错误码。
- `test/ws-handshake.test.ts`：首帧 auth 成功/失败、5s→4408、**首帧到达即清计时
  （D1 慢不误杀）**、非 auth/v≠1/未知 type→INVALID_INPUT+4400、非法 JSON/二进制→
  直接 4400、4429 reason 同值、requestId 回显、**D1 异常→INTERNAL+4500**、
  **4409 不发 error**、未知字段忽略、ping/ack/resume 分发与 limit clamp、
  access 过期宽限→4401。
- `test/ws-limit.test.ts`：升级前 IP 10/min→HTTP 429；账号+IP 10/min→
  error{RATE_LIMITED}+4429（reason 带 retryAfterMs）。
- `test/ws-4409.test.ts`：同一地址再次登录 → 旧连接 4409 且不发 error。
- `test/ws-ack.test.ts`：WS ack 幂等、清空信封；非法 id→INVALID_INPUT+4400。
- `test/ws-request-push.test.ts`：首条请求向接收方推 message+request{created}；
  relation{blocked} 只发操作方，被拉黑方收不到。
- `test/ws-pushes.test.ts`：accept/reject/unblock 推送与回执：accept 向操作方推
  request{accepted} 并给发送方 delivered；reject 向操作方推 request{rejected}+
  relation{blocked}、给发送方 undelivered；对端不收 request/relation；unblock 推
  relation{unblocked}；WS ack 只向发送方推 delivered；已 delivered 不重复推送。
- `test/ws-receipts.test.ts`：status 只返回调用方发送账本、按请求顺序、遗漏 id 不回；
  ≤200/16B/数组校验；401/405/404；reject → undelivered；`retain_until =
  updated_at + 7d`；消息 TTL 与请求先过期写 expired；delivered 终态不被后续
  expired 覆盖；**回执 INSERT 失败时 acked_at 同批回滚**。
- `test/ws-resume.test.ts`：分页升序、`lastSeq=next_seq-1`/hasMore 翻页；过滤
  acked；afterSeq 超上界 → done；512 KiB 截断不含下一行；实时乱序缓冲后按序补发；
  缓冲溢出 → 1013；休眠后 resume；resume 与实时帧并发冲刷不丢不重。
- `test/ws-rules.test.ts`：每地址 3 连接关最旧（1001）；90s 空闲 1001；
  hibernation 后按 attachment 重建会话；access 超宽限不投递（error+4401）；
  已鉴权连接与待鉴权旧 token 均 4409。
- `test/smoke.test.ts`：错误码表与冻结稿逐字比对、**状态码映射只含冻结码且无 501**、
  鉴权（401 + `X-Request-Id`）、challenge 成功/失败、directory、WS 426/101、
  404/405、429、TTL 独立性、D1、DO。
- `test/auth.test.ts`：真实密钥对走 challenge→签名→verify→directory；首登/已有账号、
  重复消费、错误签名、high-S、过期挑战、**iat 篡改（401）**、**challenge 记录被清理后
  重放仍 401**、**access token 被清理后 401**、refresh 明文不落库、
  单设备吊销、限流；refresh 轮换（IV 12B/密文 43+16B/`rotation_id`）、窗内同后继、
  并发同后继且恰好一个赢家、读时清理过期轮换、**清理后重放旧 token → 401 + 吊销
  family**、超窗吊销 family、吊销/未知 token。
- `test/messages.test.ts`：202 + D1 行/`serverSeq`/TTL；重复 `(from,id)` 同 seq 且只
  落一行；同 id 换 `to` → 409；**同 id 并发只落一行**；**同 id 并发换 `to`：一 202
  一 409**；**同 id 重试在拉黑后仍返回原结果（去重优先于守卫）**；每收件人 seq
  独立递增；
  **2^53-1 边界、越界与「已超上限」预检（预检早于任何批语句，用过期行未被删作为
  去掉预检即失败的判据）**；**过期行视为不存在、同 id 重试分配新 seq**；
  **scheduled 只清过期消息/challenge/access token**；**DO 唤醒成功一次、并发同 id
  只推一次、重复不推、抛错仍 202 且 D1 行完整**；from 不匹配/自发/非法或未注册收件人（403）/
  大写地址规范化/未知 kind/`sig` 字段/非规范 CBOR/非法 eph/密文或信封超限/
  请求体超限；发件人 60 条/分钟限流；**配额耗尽后同 id 重试仍 202**；
  **探测未注册地址消耗发件人配额**；**SQL 守卫在已有 active block 时插入 0 行**、
  **冷却守卫只拦被拉黑方（方向性）**、**两条首条请求并发一条 202 一条 429**、
  **拉黑与首条请求并发后不残留请求消息**、**新请求 5 条/天与 20 条/周限流
  （6 条并发只放行 5 条，窗口计数原子）**、**第二条待处理请求 429**、**单收件人
  待处理 20 条限流**；缺 token 401。
- `test/ack.test.ts`：收件箱消息确认并清空密文；重复 ack 幂等与响应去重；未知
  id/他人收件箱/过期消息忽略；**>90 个 id 分批绑定仍全部成功**；非法 id 与非数组
  400；缺 token 401。
- `test/relationships.test.ts`：首条请求入库/列表、每对 1 条、4 KiB 上限；**请求行
  只归属收件人一致的消息（同毫秒/同 id/异 to 不匹配）**；accept
  幂等/未知/过期/自身/已拉黑、**两个 accept 并发返回同一 `acceptedAt` 且只有一条
  accepted 行**；reject 即拉黑并删消息、重复 reject、对已接受 409；
  block 双向 403/列表/幂等/未知地址、自身与非法地址 400；unblock 24h 冷却、重复
  幂等、**冷却只约束被拉黑方（解除方可主动发消息）**、冷却后关系重置；收件箱
  条数/大小与每对 100 条配额；**每对只允许一条待处理请求（第二条 429）**。
- `test/seal.test.ts`：AES-GCM 往返、AAD（family）不匹配失败、IV 错误失败、
  每次密封 IV/密文均不同。
- `test/directory.test.ts`：存在/不存在/非法地址、大小写、token 过期、60 次/小时限流。
- `test/address.test.ts`：地址推导固定向量、bech32m/HRP/版本/大小写/校验和。
- `test/cbor.test.ts`：规范 CBOR 键序与最短整数编码固定字节；**登录签名字节含领域标签的
  完整固定向量**。
- `test/cbor-decode.test.ts`：最小解码器拒绝重复键、非最短整数、非规范键序与尾随字节。
- `test/vectors.test.ts`：读取 `docs/contract/vectors/*.json` 做结构断言。

## 目录

```
server/
  src/index.ts       # 手写 fetch 路由（14 条，鉴权形状 + 401/404/405/426 统一错误体）
  src/auth.ts        # challenge/verify/首登/refresh/access 校验
  src/address.ts     # bech32m 地址推导与解析
  src/cbor.ts        # 规范 CBOR 编码（登录签名对象）
  src/cbor-decode.ts # 最小 CBOR 解码（消息外层信封头部）
  src/messages.ts    # POST /v1/messages：信封校验、关系门禁、D1 去重与 serverSeq
  src/ws-frames.ts   # WS 帧编解码/校验（§9）、关闭码与 error 帧构造
  src/ws-session.ts  # 首帧鉴权状态机、5s/4408、auth_ok、4401/4429、帧分发
  src/ack.ts         # POST /v1/ack：收件箱幂等确认、清空信封密文、分批绑定、
                     # 首次 ack 写发送方 delivered 回执
  src/receipts.ts    # 发送方回执账本 + POST /v1/messages/status
  src/push.ts        # D1 提交后的 Mailbox DO best-effort 唤醒（失败不影响 202）
  src/relationships.ts # requests accept/reject、block/unblock/list、发送关系门禁
  src/tokens.ts      # access/refresh 生成与 SHA-256 hash
  src/seal.ts        # refresh 后继 AES-GCM 密封（10 分钟幂等窗）
  src/ratelimit.ts   # D1 rate_counters 原子 UPSERT + Retry-After
  src/directory.ts   # bech32m 校验、精确查询、恒 200
  src/errors.ts      # 统一错误体与冻结码映射（无 501/临时码）
  src/config.ts      # 消息/请求开发 TTL、challenge/限流常量、7 天口径
  src/encoding.ts    # base64url 无填充编解码
  src/http.ts        # JSON 响应 / JSON 对象解析（content-type、未知字段校验）
  src/mailbox.ts     # Mailbox DO：WS 连接枢纽（hibernation）、限流/顶号/空闲、
                     # resume 分页回放、连接内 serverSeq 有序投递、
                     # message/request/relation/receipt 帧投递
  migrations/        # 0001 基础表；0002 鉴权；0003 D1 权威态；0004 access/轮换；
                     # 0005 iat + rotation_id + 独立 IV；
                     # 0006 轮换建行重建 + seq_counters；
                     # 0008 发送方回执账本
  test/              # smoke + auth + messages + relationships + ack + directory
                     # + address + cbor + cbor-decode + seal + vectors
                     # + ws-frames-vectors + ws-handshake + ws-limit + ws-4409
                     # + ws-ack + ws-request-push + ws-pushes + ws-receipts
                     # + ws-resume + ws-rules
  wrangler.jsonc     # Worker / D1 / DO 绑定
  vitest.config.ts   # @cloudflare/vitest-plugin + 注入契约向量与 D1 迁移
```

## 配置

- `DEV_MESSAGE_TTL_SECONDS`：开发用消息 TTL（秒），默认 `604800`（7 天）。
- `DEV_REQUEST_TTL_SECONDS`：开发用请求 TTL（秒），默认 `604800`；与消息 TTL 独立
  （冻结稿 §3.5）。
- `REFRESH_SEAL_KEY`：refresh 后继 token 的 AES-256-GCM key（32B base64url），同时作为
  重放 access 派生（HKDF-SHA256，独立 `keel/access/v1` 域）的 IKM。本地写 `.dev.vars`；
  生产用 `wrangler secret put REFRESH_SEAL_KEY`。缺失/非法时失败关闭：胜者首次轮换
  在写入前抛错 → HTTP 500 `internal`；重放路径捕获后吊销 family → HTTP 401。**轮换
  注意**：无多 key 兼容；换 key 后未过期的 `refresh_rotations` 记录（最长 10 分钟）将
  无法解密/派生，窗内重放一律吊销 family + 401，客户端需重新登录；应在低峰执行（或
  至少等待 10 分钟窗排空/接受重登），且预发与生产使用不同 key。
- refresh 限流常量（`src/config.ts`）：`REFRESH_IP_RATE_LIMIT = 120` 次/分钟/IP、
  `REFRESH_ADDRESS_RATE_LIMIT = 30` 次/分钟/地址；计数行由 Cron 按保留期回收。
- refresh 30 天绝对上限：轮换不延长 `refreshExpiresAt`；30 天到期后旧/后继 refresh 均
  401，只能重新登录。响应丢失时 10 分钟窗内用旧 refresh 重放可拿回同一后继+同一
  access；超窗/记录已清理/旧格式记录重放会吊销 family（含后继）并 401，客户端应回到
  登录/助记词恢复流程，不要继续重试旧 token。
- Cron trigger `*/5 * * * *`：`scheduled` handler 清理超过 10 分钟幂等窗的
  `refresh_rotations` 行；**先写 expired 回执（消息 TTL 与请求先过期两条）**；再按
  `retain_until < now` 回收账本，但跳过仍存在消息行的 `(sender,id)`（下一轮再收，
  避免与同界 TTL 删除同轮命中时把 delivered 删掉或翻成 expired）；最后按批删除
  `messages.expire_at <= now` 的过期消息与过期未处理请求（消息 + `requests` 行），
  并清理超过保留期（契约 24h，常量 `AUTH_RECORD_RETENTION_MS`）的已消费 challenge
  与过期 access token；读时也会做相应过滤/清理。
- 两者都只缩短、不延长 7 天上限；S5 用短值验证 TTL，不真实等待 7 天。
- 本地覆盖：复制 `.dev.vars.example` 为 `.dev.vars`（已 gitignore）。
- D1 binding `DB`（database_name `keel`）的 `database_id` 已是生产库 id，本地 dev /
  测试不需要真实 id，但本地 D1 文件按该 id 的 sha256 隔离（见「本地启动」）。

## 测试工具链说明

- 已迁移到 `@cloudflare/vitest-plugin@1.11.1`，旧包 `@cloudflare/vitest-pool-workers`
  已移除；`cloudflareTest()` 仍从 `wrangler.jsonc` 读取 D1 / DO 绑定并通过 miniflare 运行。
- 迁移后 `npm audit` 为 0 漏洞（迁移前 6 high + 1 moderate，全部位于旧 pool-workers
  的测试/构建传递依赖；未使用 `--force`）。
- 测试期不再覆盖 compatibility date；miniflare 5.20261207.1 直接接受 `2026-12-01`。

## S1b 范围说明

- **S1b 阶段 1–4 已覆盖**：WS 帧、首帧 auth、两段式限流、连接枢纽与顶号/空闲、
  WS ack 帧、message/request/relation 推送；`resume` 分页回放与连接内有序投递；
  `receipt` 推送、发送方回执账本与 `POST /v1/messages/status`。
- **不在本里程碑**：媒体（S6）、账号删除、`sync_pull` 的 IPC 侧接线。

## 已知取舍 / 未决点

- 升级时 Worker 尚不知道地址（token 只在首帧），因此物理 WS 连接进入单一
  `ws-hub` DO 实例，鉴权后按地址登记并路由。单实例是 MVP 取舍；若后续需要按地址
  分片，需引入预鉴权握手网关 + 按地址连接 DO（多一跳）。已报 PM 备案。
- **`request` 帧接收方**：按契约 §9 只发 pending 列表所有者（accept/reject 的操作方
  本人）；对端只通过 `receipt`（delivered/undelivered）感知，reject 不向发送方泄露
  「被拒绝」。`relation` 仍只发操作方。
- **resume 翻页游标**：`resume_done.lastSeq` 固定为已分配上界（`next_seq-1`）；
  `hasMore=true` 时客户端应以本批最后一条 `message` 的 `serverSeq` 作为下一次
  `afterSeq`，避免跳过后半批。
- **resume 期间的实时帧缓冲**在上界以内被丢弃（已由回放覆盖或被 acked/过期过滤）；
  上界以外的乱序帧留在缓冲，等待缺口补齐或下一次 resume。
- 回执账本目前只写不清理（`retain_until` 仅供后续 Cron 回收）；`POST
  /v1/messages/status` 只读账本，不依赖消息行是否存在。
- refresh 窗内重放返回同一后继 refresh 与同一确定性派生 access（不新增 access 行、
  不递增 `issued_at`）；窗尾重放 access 剩余寿命较短（最坏约 2 分钟），见「refresh
  轮换要点」。部署新版本时，旧版留下的在途轮换记录（无 `r2:` 前缀，存活 ≤10 分钟）若
  被重放会按失败关闭吊销 family + 401；反向回滚同样有风险：旧版 Worker 读取新版写入的
  `r2:<successor>` 密文时会把整串前缀文本做 hash，与 `new_hash` 不匹配 → 同样吊销
  family + 401。10 分钟窗内应避免回滚旧 Worker、滚动混跑需接受少量用户重登。
- 账号删除、媒体（S6）属后续阶段。
