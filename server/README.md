# Keel Server（消息 MVP 服务端，S1 进行中）

Cloudflare Workers + D1 + Durable Objects 的服务端，对应消息 MVP 里程碑 **S1**。

> **状态：S1 auth/directory/refresh/messages/requests/block 已落地**（冻结稿
> `docs/contract/messaging-v1-draft.md`，`CONTRACT_VERSION = 4`）。已实现：
> challenge（bech32m 地址推导、32B/5 分钟、D1、惰性清理、10 次/小时限流、
> **服务端签发 `iat`**）、verify（`{challengeId, sig}`、原子消费、secp256k1
> low-S 验签、iat 与 challenge 记录逐字比对、首登 D1 batch、access/refresh 初始签发）、
> refresh（单 batch「建行 → CAS → 标记旧 token 已用 → 写后继/access」、
> `rotation_id` 赢家标记、30s 幂等窗、AES-256-GCM 独立 IV 密封后继、
> 超窗/清理后重放/解密失败吊销 family、读时 + Cron 双重清理）、access token 校验、
> directory（bech32m 严格校验、混合大小写 400、恒 200 查询、60 次/小时限流）、
> messages（外层 CBOR 校验、D1 单批去重 + 每收件人 `serverSeq`、发送/收件限流、
> 关系门禁与首条请求、收件箱/单对配额）、requests/block（请求列表、accept/reject、
> block/unblock/list、24h 冷却、幂等表）、ack（收件箱幂等确认、清空信封密文、>90 分批绑定）。
> **HTTP 路由与错误码已全部收口到冻结码表，无 501/`not_implemented`**；DO
> best-effort 唤醒已纳入 S1，补发属 S0b。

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
     VALUES (?, NULL, now+30) ON CONFLICT(old_hash) DO NOTHING` —— 建行必须带初值；
  2. 条件 UPDATE CAS：`rotation_id IS NULL AND idem_until > now` 且 family 未吊销时，
     写入 `rotation_id`（胜者标记）、`family_id`、`new_hash`、`new_token_ct`、
     `new_token_iv`、`rotated_at`、`idem_until`；
  3. 同一批把旧 token hash 标记已用（`rotated_at`）；
  4. 以 `rotation_id = 本次生成的 id` 为条件写后继 refresh 行与 access 行。
- 败者（含并发）读胜者行：30s 窗内解密返回同一后继；超窗、记录已被清理或解密/hash
  校验失败 → 吊销 family + 401。`rotated_at` 是永久「已用」标记，轮换记录清理后旧
  token 仍不会被当作新 refresh 接受。
- 密封：AES-256-GCM，独立 12B IV 列（`new_token_iv`，同一 secret 下不复用），AAD 精确为
  `UTF8("keel/refresh/v1") || old_hash || family_id`（无分隔符）。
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

# 应用 D1 初始迁移到本地（wrangler 本地 SQLite）
npm run db:migrate:local

# 启动 Worker（默认 http://127.0.0.1:8787）
npm run dev
```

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

Android 真机联调时用 `npx wrangler dev --ip 0.0.0.0`（默认只绑 localhost），
客户端 base URL 见 `docs/tech/messaging-mvp-plan.md`「本地联调」。

## 测试与类型检查

```sh
cd server
npm test          # vitest run（workers pool + miniflare）
npm run test:watch
npm run typecheck # tsc --noEmit
```

- `test/smoke.test.ts`：错误码表与冻结稿逐字比对、**状态码映射只含冻结码且无 501**、
  鉴权（401 + `X-Request-Id`）、challenge 成功/失败、directory、WS 401/426/101、
  404/405、429、TTL 独立性、D1、DO。
- `test/auth.test.ts`：真实密钥对走 challenge→签名→verify→directory；首登/已有账号、
  重复消费、错误签名、high-S、过期挑战、**iat 篡改（401）**、**challenge 记录被清理后
  重放仍 401**、**access token 被清理后 401**、refresh 明文不落库、
  单设备吊销、限流；refresh 轮换（IV 12B/密文 43+16B/`rotation_id`）、30s 同后继、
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
  src/index.ts       # 手写 fetch 路由（13 条，鉴权形状 + 401/404/405/426 统一错误体）
  src/auth.ts        # challenge/verify/首登/refresh/access 校验
  src/address.ts     # bech32m 地址推导与解析
  src/cbor.ts        # 规范 CBOR 编码（登录签名对象）
  src/cbor-decode.ts # 最小 CBOR 解码（消息外层信封头部）
  src/messages.ts    # POST /v1/messages：信封校验、关系门禁、D1 去重与 serverSeq
  src/ack.ts         # POST /v1/ack：收件箱幂等确认、清空信封密文、分批绑定
  src/push.ts        # D1 提交后的 Mailbox DO best-effort 唤醒（失败不影响 202）
  src/relationships.ts # requests accept/reject、block/unblock/list、发送关系门禁
  src/tokens.ts      # access/refresh 生成与 SHA-256 hash
  src/seal.ts        # refresh 后继 AES-GCM 密封（30s 幂等窗）
  src/ratelimit.ts   # D1 rate_counters 原子 UPSERT + Retry-After
  src/directory.ts   # bech32m 校验、精确查询、恒 200
  src/errors.ts      # 统一错误体与冻结码映射（无 501/临时码）
  src/config.ts      # 消息/请求开发 TTL、challenge/限流常量、7 天口径
  src/encoding.ts    # base64url 无填充编解码
  src/http.ts        # JSON 响应 / JSON 对象解析（content-type、未知字段校验）
  src/mailbox.ts     # Mailbox DO：实时态骨架（D1 存消息与 seq，S0b 接推送）
  migrations/        # 0001 基础表；0002 鉴权；0003 D1 权威态；0004 access/轮换；
                     # 0005 iat + rotation_id + 独立 IV；
                     # 0006 轮换建行重建 + seq_counters
  test/              # smoke + auth + messages + relationships + ack + directory
                     # + address + cbor + cbor-decode + seal + vectors
  wrangler.jsonc     # Worker / D1 / DO 绑定
  vitest.config.ts   # @cloudflare/vitest-plugin + 注入契约向量与 D1 迁移
```

## 配置

- `DEV_MESSAGE_TTL_SECONDS`：开发用消息 TTL（秒），默认 `604800`（7 天）。
- `DEV_REQUEST_TTL_SECONDS`：开发用请求 TTL（秒），默认 `604800`；与消息 TTL 独立
  （冻结稿 §3.5）。
- `REFRESH_SEAL_KEY`：refresh 后继 token 的 AES-256-GCM key（32B base64url）。
  本地写 `.dev.vars`；生产用 `wrangler secret put REFRESH_SEAL_KEY`。缺失时 refresh
  端点失败关闭（500 `internal`）。
- Cron trigger `*/5 * * * *`：`scheduled` handler 清理超过 30s 幂等窗的
  `refresh_rotations` 行，按批删除 `messages.expire_at <= now` 的过期消息，删除
  过期未处理请求（消息 + `requests` 行），并清理超过保留期（契约 24h，常量
  `AUTH_RECORD_RETENTION_MS`）的已消费 challenge 与过期 access token；
  读时也会做相应过滤/清理。
- 两者都只缩短、不延长 7 天上限；S5 用短值验证 TTL，不真实等待 7 天。
- 本地覆盖：复制 `.dev.vars.example` 为 `.dev.vars`（已 gitignore）。
- D1 binding `DB`（database_name `keel`）当前 `database_id` 是全零占位，本地 dev /
  测试不需要真实 id；部署前替换（见 `wrangler.jsonc` 的 TODO）。

## 测试工具链说明

- 已迁移到 `@cloudflare/vitest-plugin@1.11.1`，旧包 `@cloudflare/vitest-pool-workers`
  已移除；`cloudflareTest()` 仍从 `wrangler.jsonc` 读取 D1 / DO 绑定并通过 miniflare 运行。
- 迁移后 `npm audit` 为 0 漏洞（迁移前 6 high + 1 moderate，全部位于旧 pool-workers
  的测试/构建传递依赖；未使用 `--force`）。
- 测试期不再覆盖 compatibility date；miniflare 5.20261207.1 直接接受 `2026-12-01`。

## S1 范围说明

- **S1 已覆盖**：D1 提交后对收件人 Mailbox DO 的 best-effort 单条唤醒；推送失败不重试、
  不回滚，接口仍 `202`（`src/push.ts`，DO `notify` RPC）。
- **不在 S1（S0b）**：离线补发、重放、WS 帧协议、`sync_pull`、DO 内 WS 广播。

## S1 剩余缺口（需架构师/PM 答复）

- refresh 窗内重放返回同一后继 refresh，access 重新签发（短寿命，不缓存）。
- 账号删除、媒体（S6）、WS 帧与 `sync_pull` 补发属后续阶段。
