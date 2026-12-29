# Keel Server 部署方案（DNS 迁 Cloudflare + Worker Custom Domain）

> **状态：已部署（2026-12-10；S6 媒体 2026-12-12 上线；HRP kl 切换 2026-12-12；举报+
> 账号删除整批 2026-12-12；举报保留/哈希/自动处置 2026-12-15；举报明文列移除 0015
> 2026-12-15）。** 生产 Worker `keel-server` 当前版本
> `2aa73255-6722-4ac7-9792-2affae31a2b8`（2026-12-15 10:31 CST 上线 0015：举报只存
> `reporter_hash`、删除明文列，提交 `f65b133`，执行记录见 §10.11；回滚点
> `8e630709-c3ec-42df-96a1-43d9724f9d28`，上一代码版
> `2dbf193e-63b0-4110-a1d6-7d5e18bb6ed0`），预发 `keel-server-staging` 当前版本
> `85cdb8da-5fe9-4fa1-bc0f-c474781d3a13`（回滚点
> `a0b29584-a641-43e2-9097-93510bfc82e4`，上一代码版
> `d919143d-90ad-4a1a-9c9d-3a3deddeffa1`）。`MEDIA_MEMBERSHIP_ENFORCED` 保持
> **false**（会员/IAP 暂缓期间媒体对所有用户开放，会员落地后改回 true）；
> 两条 Custom Domain 已验证，`workers.dev` 已关闭（返回 1042）。
> 本文其余内容保留为操作与回滚参考；任何 `wrangler deploy`、
> DNS/NS 变更、线上资源创建都需用户另行授权账号与操作。所有命令默认在 `server/`
> 目录执行。域名 `dessage.org`；生产 `keel-api.dessage.org`，预发
> `keel-dev-api.dessage.org`（均一级子域，免费证书覆盖）。
>
> 与现状对齐：生产 Worker `keel-server`、预发 `keel-server-staging`；D1 绑定 `DB`
> （生产 `keel` = `9231685b-d12b-4f57-a198-9d62e58b0032`，预发 `keel-staging` =
> `c0cdafff-86a7-483d-8ef2-5c9ec94d7dd4`），DO 绑定 `MAILBOX`（class `Mailbox`，
> `migrations: [{ tag: "v1", new_sqlite_classes: ["Mailbox"] }]`），Cron
> `*/5 * * * *`，secret `REFRESH_SEAL_KEY`，vars `DEV_MESSAGE_TTL_SECONDS` /
> `DEV_REQUEST_TTL_SECONDS`。迁移文件为 0001–0006、0008 与 0009（0007 是空号，不要补建）；
> 0009 为 S6 媒体对象表，预发已于 2026-12-11 部署（见 §9）；0010 为举报表、0011 增加
> `messages.envelope_sha256`、0012 为账号删除任务表约束，两环境已于 2026-12-12 应用
> （见 §10.9）；0013 举报人哈希列、0014 自动处置表、0015 删除举报明文列，两环境已于
> 2026-12-15 应用（见 §10.11）。

## 1. 域名与 zone

1. Cloudflare Dashboard → Add a site → 输入 `dessage.org` → 选 Free 起步 → 记下分配的两条 NS。
2. 到域名注册商把 NS 改成这两条（删除原 NS；保留注册商默认 DNSSEC 状态，先不开 DNSSEC，
   避免迁移期 DS 不匹配）。
3. **改 NS 之前**，先在 Cloudflare 里把现有 DNS 记录抄全（A/AAAA/CNAME/MX/TXT，
   尤其邮件 MX/SPF/DKIM）；NS 一切换，原 DNS 商即不再权威。
4. 等待 zone 变为 Active（通常几分钟到 24h，注册商 NS TTL 最长 48h），
   `dig NS dessage.org +short` 应只剩 Cloudflare 的两条。
5. 子域规划：
   - `keel-api.dessage.org` → Worker Custom Domain（消息服务端，HTTP + WSS）。
   - `dessage.org`（apex）→ 留给后续页面/落地页，本拍不接。
   - 不用 apex 接 Worker：apex 后续可能同时承载页面、邮件 MX 与跳转，绑定 Worker 后
     冲突面大；`keel-api` 子域可独立删除/迁移。

> Universal SSL 覆盖 `dessage.org` 与 `*.dessage.org`（仅一级子域）。预发请用
> `keel-dev-api.dessage.org`，**不要**用 `api.keel.dessage.org` 这类二级子域
> （不在免费证书内）。

## 2. Worker Custom Domain

在 `wrangler.jsonc` 顶层配置（已落库，见下）：

```jsonc
"workers_dev": false,
"routes": [
  { "pattern": "keel-api.dessage.org", "custom_domain": true }
]
```

- `custom_domain: true` 表示由 Cloudflare 自动建 DNS 记录并签证书；
  **不要再手工加一条指向 Worker 的 A/CNAME**，会冲突。
- 与 route 的区别：route 需要已存在的 proxied DNS 记录 + `pattern` 匹配；
  Custom Domain 是一对一绑定主机名，自动处理 DNS/证书，语义更干净。
- zone 必须与 Worker 在同一个 Cloudflare 账号下。
- **验证顺序**（本次已按此执行完成）：先保留 `workers_dev: true` 并部署，确认
  `https://keel-server.<account>.workers.dev/v1/...` 可用 → 再启用 Custom Domain，
  确认 `https://keel-api.dessage.org/...` 与 WS 握手都正常 → 最后改 `workers_dev: false`
  再部署。回退只需改回 `true` 重新部署。

```bash
cd server
npx wrangler deploy          # 生产
npx wrangler deployments list
```

## 3. D1 与 Durable Object

绑定名不变（`DB`、`MAILBOX`）；每个环境用独立 Worker + 独立 D1，DO 存储随 Worker
脚本隔离，无需额外配置。

```bash
# 生产 / 预发各建一个库，记下返回的 database_id
npx wrangler d1 create keel
npx wrangler d1 create keel-staging
```

真实 `database_id` 已填入 `wrangler.jsonc`，并已新增 staging 环境。
注意：命名环境不会自动继承全部顶层配置（`name`、`routes`、`vars`、`triggers`
等尤其不保证继承，绑定也建议显式声明），以当期 Wrangler 文档为准；按下面写法把
环境整段写全最稳妥：

```jsonc
"env": {
  "staging": {
    "name": "keel-server-staging",
    "routes": [
      { "pattern": "keel-dev-api.dessage.org", "custom_domain": true }
    ],
    "vars": {
      "DEV_MESSAGE_TTL_SECONDS": "604800",
      "DEV_REQUEST_TTL_SECONDS": "604800"
    },
    "d1_databases": [
      {
        "binding": "DB",
        "database_name": "keel-staging",
        "database_id": "<staging-database-id>",
        "migrations_dir": "migrations"
      }
    ],
    "durable_objects": {
      "bindings": [{ "name": "MAILBOX", "class_name": "Mailbox" }]
    },
    "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Mailbox"] }],
    "triggers": { "crons": ["*/5 * * * *"] }
  }
}
```

迁移（`wrangler d1 migrations apply` 按文件名顺序执行，记录在 `d1_migrations`，
只跑未应用的，天然幂等；不要手工重复执行 DDL）：

```bash
npx wrangler d1 migrations apply keel --remote
npx wrangler d1 migrations apply keel-staging --remote --env staging
npx wrangler d1 migrations list keel --remote
```

- 顺序为 0001→0002→0003→0004→0005→0006→0008（无 0007）。
- 迁移**不提供自动回滚**；执行前先导出备份（见 §7）。
- `durable_objects.migrations` 的 `v1` 由 `wrangler deploy` 首次部署时应用。

```bash
npx wrangler secret put REFRESH_SEAL_KEY                 # 生产，32B base64url
npx wrangler secret put REFRESH_SEAL_KEY --env staging   # 预发用不同 key
npx wrangler deploy
npx wrangler deploy --env staging
```

## 4. 证书与安全头

- zone 已托管在 Cloudflare，Custom Domain 启用时自动签发 Universal SSL 证书，
  无需 CAA 操作；若原域名已有 CAA 记录，需确认包含 Cloudflare 的 CA
  （`letsencrypt.org` / `digicert.com`，以当期文档为准），否则证书签发会失败。
- 本服务是原生客户端 API，不需要 CORS 头；后续接 Web 页面再按白名单加。
- 安全头建议在 Worker 统一出口加（`src/index.ts` 的 `fetch` 返回前，跳过 101）：
  `Strict-Transport-Security`、`X-Content-Type-Options: nosniff`、
  `Referrer-Policy: no-referrer`、`X-Frame-Options: DENY`。
  HSTS 从 `max-age=300` 起步，稳定 1–2 周后再提到 6 个月；`includeSubDomains` 与
  `preload` 暂不开（apex 与其他子域未定）。
- 不要在这层加 CSP；若未来接 Web 客户端，CSP 的 `connect-src` 必须含
  `https://keel-api.dessage.org wss://keel-api.dessage.org`，否则 WS 会被浏览器拦。

## 5. WebSocket

- 客户端连 `wss://keel-api.dessage.org/v1/ws`，与 HTTP 同一 Custom Domain，**没有 Pages 中转**。
- 握手只要求 `Upgrade: websocket`；**不带 Authorization**，token 在首帧 `auth` 帧里
  （Worker 只做升级前 IP 10/min 限流，超限 429 + `Retry-After`）。
- DO binding 与 `new_sqlite_classes` 已就绪，hibernation WebSocket 不需要额外配置；
  `ctx.acceptWebSocket(server)` 已是现写法。
- 当前物理连接进入单一 `ws-hub` DO 实例（升级时不知地址），这是已备案的 MVP 取舍；
  单实例吞吐有上限，正式放量前评估分片（预鉴权网关 + 按地址 DO）。
- 套餐影响（以 Cloudflare 当期文档为准）：
  - Workers Free：有每日请求数与 CPU 限制，DO（SQLite-backed）有每日请求/时长额度，
    WS 长连接按 duration 计费，hibernation 可显著降低计费时长；
  - 正式对外前建议升级 Workers Paid（DO 与长连接的额度/超时更可控，Cron 更稳）。
  - 免费额度细节（请求数、GB-s、并发）随 Cloudflare 政策变化，部署前查当期定价页。

## 6. 客户端 base URL（构建期注入，不写死）

统一只配 HTTP base（staging `https://keel-dev-api.dessage.org`、release
`https://keel-api.dessage.org`），WS 地址由 `https` → `wss` 推导，不单独配置 `wss`。
**所有配置禁用远程明文 `http`**；本地回环（`http://127.0.0.1:8787`）只作为显式覆盖，
不随构建默认注入。两端变量名统一为 `KEEL_MESSAGING_BASE_URL`。

Android（`build-android.sh --profile` → Rust `option_env!` → `build.rs` 断言）：

- **debug 默认连 staging**：`debug` / `staging-debug` profile 是 debug 构建，注入
  `https://keel-dev-api.dessage.org`；`release` 注入 `https://keel-api.dessage.org`，
  且必须恰为生产地址（脚本与 `build.rs` 双道硬门禁，无豁免开关）。对外分发的
  一切 APK（含内测、直接分发给测试者、Play 轨道）只允许 release + 生产；debug
  包仅限本机调试，禁止外发。
- `build.rs` 与运行时对任何**非回环**地址断言 `https://`：不满足则构建失败/失败关闭；
  远程明文 `http` 一律禁止。
- 本地回环仅显式覆盖：`adb reverse tcp:8787 tcp:8787` 后显式指定
  `http://127.0.0.1:8787`（真机与模拟器相同，不设变量不走回环）。不要用 `10.0.2.2`：
  内核 `http_base_url` 只放行回环（localhost/127.*/[::1]）。

iOS（committed xcconfig 提供变量，`Info.ios.plist` 占位引用，壳从 Bundle 读取）：

- 基址来自入库的 `client/ios/src-tauri/ios-config/{Debug,Staging,Release}.xcconfig`：
  **Debug 与 Staging 默认** `https://keel-dev-api.dessage.org`，Release
  `https://keel-api.dessage.org`。
- `client/ios/src-tauri/Info.ios.plist` 入库，含
  `KeelMessagingBaseURL = $(KEEL_MESSAGING_BASE_URL)`；壳
  `client/ios/src-tauri/src/messaging.rs` 从 Bundle 读该 key。
- Xcode pre-build phase「Assert Messaging Base URL」在 Rust 编译前对**所有**配置断言：
  远程地址必须 `https://`，远程明文 `http` 构建失败；回环仅允许显式覆盖时使用。
- 本地回环仅作显式覆盖（模拟器共享宿主回环），不写进入库配置的默认值。
- 不要再引入 stamp 脚本或手改 `Info.plist` 写死地址；ATS 不放开任意明文，仅保留
  `https` 远程。

## 7. 风险与回滚

- **NS 迁移前 24–48h**：把现有 A/CNAME/MX 的 TTL 降到 300s；抄全记录到 CF。
- **迁移窗口**：选低峰；NS 切换后先只验证 `keel-api.dessage.org`，apex 保持原样或先不加记录。
- **zone active 前**：CF 不权威，Custom Domain 可能签不出证书；等 Active 再部署绑定。
- **回滚 NS**：在注册商改回原 NS 即回滚，但注册商侧 NS 生效通常 24–48h，不是即时；
  期间解析可能抖动，因此迁移前不要删旧 DNS 商的记录配置。
- **workers.dev 关闭后回退**：`workers_dev: true` 重新部署即可恢复；先回退再排查，
  不要先删 Custom Domain。
- **D1 迁移不可回滚**：执行前导出
  `npx wrangler d1 export keel --remote --output backup-$(date +%F).sql`；
  失败时用新库导入恢复，不要在现库上手工改表。
- **DO 数据**：SQLite-backed DO 的存储与脚本绑定，删除/重命名 Worker 会失去访问路径；
  预发与生产分脚本天然隔离，不要在两者间复用 `database_id`。
- **证书**：CAA 限制、DNSSEC 未就绪都可能拖慢签发；先按 §4 检查再切流量。

## 8. 需要用户提供/拍板

1. 域名与注册商（在哪注册、当前 NS 是否已在 Cloudflare）。
2. Cloudflare 账号登录方式与套餐（Free / Workers Paid），以及是否接受正式放量前升级 Paid。
3. 主机名已定案：生产 `keel-api.dessage.org`、预发 `keel-dev-api.dessage.org`，
   apex `dessage.org` 本拍不接。
4. 是否现在就要 staging（`keel-dev-api.dessage.org` + 独立 D1/Worker）。
5. 是否开启 HSTS（建议从 300s 起步）与是否现在开 `includeSubDomains`（建议暂不）。
6. `REFRESH_SEAL_KEY` 的生产/预发生成与保管方式（建议 `openssl rand -base64 32`，
   只进 `wrangler secret`，不入库不入仓）。
7. NS 迁移时间窗（需 24–48h 余量）与是否由用户亲自操作注册商后台。

## 部署检查清单（按序）

1. CF zone Active；`dig NS` 只返回 CF。
2. `wrangler d1 create` ×2，`database_id` 已替换，`migrations apply` 成功。
3. `wrangler secret put REFRESH_SEAL_KEY`（两环境）。
4. `wrangler deploy`（先带 workers.dev）→ workers.dev 冒烟。
5. 启用 Custom Domain → `https://keel-api.dessage.org/v1/unknown` 返回 404 统一错误体，
   `X-Request-Id` 存在；WS 握手 101 后 5s 4408（未发 auth 时）。
6. `curl` 检查 HSTS/安全头；证书链正常（`openssl s_client -connect keel-api.dessage.org:443`）。
7. 关 `workers_dev` 再部署；复测 5。
8. 客户端 staging/release 构建指向对应 base，跑一次真实登录 + 收发 + resume。

## 9. S6 媒体上线清单（预发，待用户授权，勿直接执行）

> 2026-12-11 只读核查结论：预发 `keel-dev-api.dessage.org` 最新部署为
> `2026-12-10T09:56:02Z`，早于全部 S6 媒体提交（首个为 `15e30cb`，2026-12-11T06:12:39Z）；
> 实测 `POST /v1/media`、`POST /v1/media/{id}/sign`、`GET /m/{key}` 均 404。账号 R2 未开通
> （`wrangler r2 bucket list` 报 10042），`keel-media-staging` 不存在。以下步骤**均需用户
> 本人授权**后执行，本文不触发任何部署或线上资源创建。

### 9.1 R2 开通与桶

1. 用户在 Cloudflare Dashboard 为当前账号开通 R2（需绑定支付方式，即使只用免费额度）。
2. 建桶（账号级，无环境前缀）：
   ```bash
   npx wrangler r2 bucket create keel-media-staging
   npx wrangler r2 bucket create keel-media        # 随生产上线再建
   ```
   `wrangler.jsonc` 已声明 `MEDIA` 绑定：生产 `keel-media`、`env.staging` 用 `keel-media-staging`。
3. 生命周期（仅兜底，app 层 TTL 为准）：生产 prefix `m/` 15 天过期 + multipart abort 7 天
   （R2 默认规则；可用 `wrangler r2 bucket lifecycle list <bucket>` 核对）。
   预发原为 prefix `m/` 3 天（小于媒体 TTL 7 天，3–7 天对象会被提前删），**已调整为 8 天
   （2026-12-12，用户批准）**；只改预发，生产仍 15 天。
4. 验证：`npx wrangler r2 bucket list` 能看到两个桶；`npx wrangler deploy --env staging --dry-run` 通过。
5. 若 CLI 仍报 10042：当前 wrangler 4.172.1 的 OAuth 登录不含 R2 Storage 写 scope，
   改用 Dashboard 建桶，或提供带 `Workers R2 Storage: Edit` 的 API token
   （`CLOUDFLARE_API_TOKEN` 环境变量，暂存位置由用户决定）。

### 9.2 staging secrets 与 vars

- secrets（值不打印、不入库）：
  - `MEDIA_URL_SIGNING_KEY`：32B，`openssl rand -base64 32`
  - `MEDIA_URL_SIGNING_KEY_NEXT`：仅轮换期设置，平常留空
  - `REFRESH_SEAL_KEY`：预发已有则沿用，缺失再补
- vars：
  - `DEV_MESSAGE_TTL_SECONDS=604800`、`DEV_REQUEST_TTL_SECONDS=604800`（与现有预发一致）
  - `MEDIA_MEMBERSHIP_ENFORCED=false`：**仅预发验收期**显式关闭；生产不设（默认开，失败关闭）
  - `WS_IP_RATE_LIMIT` 可不设（默认 10/min）；预发双设备联调需要时再覆盖
- 命令示例：
  ```bash
  npx wrangler secret put MEDIA_URL_SIGNING_KEY --env staging
  ```

### 9.3 部署顺序

1. 用户授权后确认 HEAD ≥ `5859593`，且包含 `15e30cb`、`3fc161a`、`8921677`、`a6e2b85`、
   `85739c0`、`d0f4baf`。
2. 迁移前先备份（迁移不可回滚）：
   ```bash
   npx wrangler d1 export keel-staging --remote --output backup-$(date +%F).sql
   npx wrangler d1 migrations apply keel-staging --remote --env staging
   ```
   迁移 0001–0006、0008、0009（0009 为 S6 媒体对象表；无 0007）。
3. 部署并记录版本：
   ```bash
   npx wrangler deploy --env staging
   npx wrangler deployments list --env staging
   ```
4. 部署后在本文第 3 行状态段记录新 version id 与时间。

### 9.4 部署后探针（预发）

1. `POST https://keel-dev-api.dessage.org/v1/media` 无鉴权 → **401**（不再是 404），
   错误体为 `{error:{code,...}}`，响应带 `X-Request-Id`。
2. 带测试账号 access token 走完整链路：上传 64B → 200 + `mediaId`；
   `POST /v1/media/{id}/sign` → 200，URL origin 为预发域；
   签名 GET → 200 且字节一致；`Range: bytes=0-9` → 206；`POST /v1/media/ack` → 200。
3. 签名负例：`GET /m/{id}` 不带签名 → 404；改 `exp`/`sig`/`kid` → 404。
4. `POST /v1/messages` kind=2 + `mediaIds` → 202；同请求重放 → 202 同 `serverSeq`；
   kind=1 带 `mediaIds` → 400。
5. `wss://keel-dev-api.dessage.org/v1/ws` 握手 101；发 `auth` 后 `resume` 正常；
   不发 `auth` → 4408。
6. 会员开关：临时设 `MEDIA_MEMBERSHIP_ENFORCED=true` 后再上传 → 403 `membership_required`，
   验完立即改回 `false` 并重新部署（或改 vars 后 redeploy）。
7. 过期语义：把测试消息 TTL 调短（预发可接受）或手工把 D1 行 `expires_at` 置过去 →
   签名接口 410 `media_expired`；ack 后 sign → 404。
8. Cron 每 5 分钟：确认过期清理会删 R2 对象、tombstone 行保留至原始 TTL+7 天。

### 9.5 回滚口径

- **回滚代码**：`npx wrangler rollback --env staging`（回到上一版本）；回滚后媒体路由恢复
  404，客户端按旧版行为失败关闭。版本 id 见 `deployments list`。
- **D1 不自动回滚**：0009 只新增 `media_objects` 表，旧代码不访问该表，回滚代码无需回退
  迁移；不要手改表。若确需回退数据，用备份导入新库。
- **R2**：回滚代码不会删桶；桶内对象按生命周期自然过期。重新上线前无需清桶。
- **secrets**：回滚不删除 `MEDIA_URL_SIGNING_KEY`/`REFRESH_SEAL_KEY`，保留以便再次上线。
- **只关上传而不回滚**：无专门开关；如需临时停用媒体能力，只能整版本回滚。

### 9.6 生产上线（参数已拍板，**待 S6 收口执行**，勿提前执行）

> 2026-12-12 用户拍板：生产桶参数按建议通过；上线时间**延后到 S6 收口**。
> 在此之前不建桶、不配 secret、不迁移、不部署。以下为届时按序执行的清单。

已拍板参数：

- 桶名 `keel-media`；R2 默认区域（不指定 jurisdiction）；生命周期 prefix `m/` **15 天**
  过期 + multipart abort 7 天；公共访问关闭（不绑自定义域、不开 r2.dev）；不开版本控制。
- `MEDIA_MEMBERSHIP_ENFORCED=true`（wrangler.jsonc 顶层已声明，部署前在
  `wrangler deploy --dry-run` 输出里复核）。

> **2026-12-12 更新（用户决定）**：会员/IAP 暂缓，生产 `MEDIA_MEMBERSHIP_ENFORCED` 已改为
> `false`——媒体对所有用户开放；会员落地后改回 `true` 并随下一次生产部署生效。上传侧已有
> 账号级限流（`media_upload_sender` 30 次/分钟、`media_upload_sender_day` 100 次/天）。
> 因此第 9 步「完整媒体链路探针需要会员」不再成立：用任一已完成请求验收的测试账号即可跑
> 签名 GET/206/Range、过期 410、ack 后 404 全链路，无需手工 `INSERT INTO memberships`。

执行顺序（S6 收口后、用户再次确认上线时间时执行）：

1. 记录回滚点：`npx wrangler deployments list` 最新版本 id 与时间先落档（回滚用
   `npx wrangler rollback`，不加 `--env`）。
2. `npx wrangler r2 bucket create keel-media`
3. 生命周期：`npx wrangler r2 bucket lifecycle add keel-media --name expire-m-15d --prefix m/ --expire-days 15`；
   multipart abort 7 天为 R2 默认规则，用 `npx wrangler r2 bucket lifecycle list keel-media`
   核对两条规则都在（缺 abort 时补 `--name abort-multipart-7d --abort-multipart-days 7`）。
4. `npx wrangler secret put MEDIA_URL_SIGNING_KEY`（生产，32B base64url，值不打印）
5. `npx wrangler deploy --dry-run`：核对绑定 `MEDIA → keel-media`、迁移目录与 cron，
   以及 `MEDIA_MEMBERSHIP_ENFORCED`（按当前口径，见上方 2026-12-12 更新）。
6. `npx wrangler d1 export keel --remote --output backup-$(date +%F).sql`
7. `npx wrangler d1 migrations apply keel --remote`（0009 尚未在生产应用）
8. `npx wrangler deploy` → 记录 version id 并回填本文头部状态
9. 探针（生产）：`POST /v1/media` 无鉴权 401；`POST /v1/messages` kind=1 带 mediaIds 400；
   WS 4408。完整媒体链路（签名 GET/206/Range、过期 410、ack 后 404）用任一已完成请求验收的
   测试账号执行——按 2026-12-12 更新不再需要会员记录。
10. 生产回滚点已在第 1 步落档；回滚用 `npx wrangler rollback`（不加 `--env`）。

契约复核结论（2026-12-12）：契约冻结稿 0 项待改；「取消无服务端路由」属预期——取消是
UI→core 的 `media_cancel`，服务端半成品由 abort + TTL/cron 清理，不需要服务端 cancel 端点。

已接受风险（2026-12-12，主 PM 拍板）：`POST /v1/media/ack` 与 `GET /m/*` 不加限流。
ack 仅 owner/recipient 可操作、单次 ≤200 id 且幂等；`/m/*` 以签名 URL 为唯一门槛
（HMAC + 1h 有效期 + 常量时间比较），IP 桶与 ack 桶暂不加，后续如出现滥用再评估。

已接受风险（2026-12-12，用户批准）：`observability.enabled=true` 时 Workers Logs 会记录
`/m/*` 的完整 URL（含 `exp/kid/sig`），与契约 v3 §2.11.4「路径/query 从 logs 排除或只记
哈希」不一致；Workers Logs 不支持字段级脱敏。接受理由：签名仅 1h 有效、日志仅账号内可见、
保留期短；不为此牺牲生产 observability。架构师将在契约侧备注该例外。**重评条件**：出现签名
URL 滥用、日志访问范围扩大或日志外泄事件时，立即评估关闭/收窄 observability 或改造下载
鉴权形态。staging 命名环境未继承 observability，当前不涉及。

已接受风险（2026-12-12，主 PM）：举报证据对象（R2 `reports/` 前缀）为合规保留数据，
不设生命周期、无 per-address 总量上限，存在 Sybil 账号批量提交造成无界增长的滥用面。
接受理由：明文已限定只随 `messageId` 目标提交（须能对应一条敌方发给举报人的消息），
且举报限流 10/min、50/day；证据全部私有、只有审计访问。**运营清理口径**：运营后台落地时
提供按举报状态/时间/地址的清理工具；出现明显滥用或存储异常增长时立即评估 per-address
配额或对 `reports/` 增加运营侧清理任务。

评审 nit 记录不修（2026-12-12，b53dee0 复审）：`/m/*` 错误出口不带 referrer-policy/
nosniff（契约文本只约束对象响应）；ack 的 SELECT 与 DELETE 之间存在毫秒级过期窗；Range
`5-2`/`size-`/`-0` 三个边角未覆盖；缺 key 的 500 用例建议加同路径 200 自检防假绿。
以上均为记录项，后续如逐字合规或补充测试时再处理。

## 10. HRP 切换（keel→kl / keelt→klt）上线清单（**2026-12-12 生产已执行**）

> 2026-12-12 主 PM 指示起草；同日用户在本会话批准部署与删 token 后执行，执行记录见
> §10.6。服务端实现（`parseAddress` 只接受 `kl`/`klt`，主网地址 64 字符、测试网 65）已随
> HEAD `7a55108` 上线。执行前提与顺序：**共享内核 `kl` 合入并进入客户端构建之后，服务端
> 才部署**；服务端不得先行上线。

### 10.1 兼容性口径

- 新服务端对旧 `keel1…` 地址的接口参数（`/v1/directory/{addr}`、`/v1/messages` 的 `from`
  比对、requests/block 路径参数）一律失败关闭（400/401）。旧版客户端升级前无法正常收发。
- `challenges` 只存 33B 公钥、地址在 verify 时推导（`0002_s0a_auth.sql`），所以旧客户端仍能
  走到 challenge/verify，但拿到的是 `kl1` 身份的 token，与其本地 `keel1` 地址不一致——效果
  同「已登录但所有地址类接口失败」，结论仍是**必须升级客户端**。
- `devices` 表按 `address` 建索引但当前服务端代码未读写（历史表），切换时一并清。

### 10.2 预发：清空 D1 重建（用户确认后执行）

```bash
cd server
npx wrangler d1 export keel-staging --remote --env staging --output backup-staging-$(date +%F-%H%M).sql
npx wrangler d1 execute keel-staging --remote --env staging --command "DELETE FROM access_tokens; DELETE FROM refresh_tokens; DELETE FROM refresh_rotations; DELETE FROM challenges; DELETE FROM accounts; DELETE FROM memberships; DELETE FROM devices; DELETE FROM messages; DELETE FROM requests; DELETE FROM blocks; DELETE FROM rate_counters; DELETE FROM seq_counters; DELETE FROM message_receipts; DELETE FROM media_objects; DELETE FROM media_tombstones; DELETE FROM deletion_jobs;"
```

- 也可新建 `keel-staging` 依赖库并替换 `wrangler.jsonc` 的 `database_id`（更干净；该文件由
  主 PM 改）。二选一，不混用。
- `keel-media-staging` 桶内 `m/` 对象不随 D1 删除；按 8 天生命周期自然过期，无需手工清桶。
- 清库后按 §9.3 重新 `migrations apply` 不需要（表结构在），只清数据。

### 10.3 生产：清 token（**开发阶段口径**）

> 2026-12-12 用户定调：开发阶段无真实用户，旧数据/账号/备份不必保留；生产 D1 允许整库
> 清空（见 §10.7），**不做备份**。备份步骤暂缓，**生产转正式后再启用**
> （`npx wrangler d1 export keel --remote --output backup-$(date +%F-%H%M).sql`）。

```bash
cd server
npx wrangler d1 execute keel --remote --command "DELETE FROM refresh_tokens;"
npx wrangler d1 execute keel --remote --command "DELETE FROM access_tokens;"
```

- 只删这两张 token 表：`refresh_rotations` 与 `challenges` 有 TTL，由 cron/读时清理自然过期，
  不必手删。
- 影响面：
  1. 所有已登录设备被迫重新登录（access 立即失效、refresh family 全部吊销）。
  2. 旧 `keel1` 业务数据成孤儿、不删：`accounts`（现存 2 行，`updated_at` 07:51:23Z /
     07:54:52Z）、`memberships`、`messages`（按 TTL 自然清理）、`requests`、`blocks`、
     `message_receipts`、`seq_counters`。新 `kl1` 身份是全新账号行，旧关系需重新建立；
     生产当前只有测试数据，可接受。
  3. 旧客户端（仅 `keel1`）重登后地址仍为 `keel1`，所有地址类接口失败——与 10.1 一致。
  4. 旧地址上传且未 ack 的媒体行保留，按 7 天 TTL + cron 清理；tombstone 至 TTL+7 天。
- 校验（切换后）：
  ```bash
  npx wrangler d1 execute keel --remote --command "SELECT COUNT(*) FROM refresh_tokens; SELECT COUNT(*) FROM access_tokens;"
  # 期望两列均为 0；新账号登录后 SELECT address FROM accounts; 应为 kl1… 前缀
  ```

### 10.4 部署后探针

1. 用新 `kl1` 账号 challenge→verify→directory→发消息全链路 200/202。
2. 带旧 `keel1…` 参数：`GET /v1/directory/keel1…` → 400 `invalid_request`；
   `POST /v1/messages` 的 `from` 为 `keel1…` → **400** `invalid_request`
   （`messages.ts:205-206`：from 与 token 地址不匹配走 `invalidRequest`；2026-12-12
   主 PM 确认按 400 记录，非 401）。
3. WS `auth` 帧用旧地址 token（若仍存在）→ 401/4401；新 token 正常 resume。

### 10.5 回滚

- `npx wrangler rollback` 回旧版代码 + 解析恢复 `keel`；旧 `keel1` 数据行未删，可再次访问。
- 已删除的 token 不可恢复：回滚后全体用户仍需重新登录一次（服务端发新 token）。
- 预发清库若选「新建库」，回滚即把 `database_id` 换回旧库（由主 PM 操作）。

### 10.6 执行记录（2026-12-12，生产）

用户在本会话批准「部署 + 删 token」后执行；全部时间为 UTC。

1. 前置：HEAD `7a55108`（工作区干净），`wrangler deploy --dry-run` 通过；当前版本
   `c0444a6a` 记为回滚点。
2. 08:40:08Z D1 备份：`server/backup-2026-12-12-1640.sql`（36,969 B）。
3. 08:40:0xZ `npx wrangler deploy --env=""` → 新版本
   `5bd536c2-7f16-4ec4-be72-341a9eb81932`；绑定 `DB→keel`、`MEDIA→keel-media`、
   `MEDIA_MEMBERSHIP_ENFORCED=false`。
4. 08:40:32Z 删 token：`refresh_tokens` 17 行、`access_tokens` 17 行；复查计数均为 0。
5. 探针（一次性 kl1 身份登录成功，地址
   `kl1qyp6x27mnwkd730v7znmpk4gvaqsudd4kh07w77xync2sgucmqj7t2q57t5w2`）：
   - `GET /v1/directory/<kl1 自身>` → 200 `{exists:true,suites:[1]}`
   - `GET /v1/directory/<旧 keel1 向量>` → 400 `invalid_request "Invalid address"`
   - `POST /v1/messages`（`envelope.from` = 旧 keel1）→ 400 `invalid_request
     "envelope.from must match the authenticated address"`
   - WS `auth`（新 token）→ `auth_ok`
6. 数据面：未删旧 `keel1` 行；accounts 3 行 = 旧 `keel` 前缀 2 行 + `kl1q` 探针账号 1 行
   （**备注：kl1 探针，一次性**，密钥即弃，不删）。R2 未触碰；`challenges` /
   `refresh_rotations` 未手删，按 TTL 自清。
7. 回滚点：`c0444a6a`；回滚后 token 已删、需全员重新登录（见 10.5）。

### 10.7 开发阶段整库清空口径（2026-12-12 用户定调）

- 开发阶段无真实用户；生产 D1 业务数据可整库清空重来，**不备份**（备份在生产转正式后启用）。
- 保留 schema 与 `d1_migrations` 记录，逐表 `DELETE`（不 drop、不重建库）：

  ```bash
  for t in access_tokens accounts blocks challenges deletion_jobs devices \
    media_objects media_tombstones memberships message_receipts messages \
    rate_counters refresh_rotations refresh_tokens requests seq_counters; do
    npx wrangler d1 execute keel --remote --command "DELETE FROM $t;"
  done
  ```

- 表清单以 `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE
  'sqlite_%' AND name <> 'd1_migrations'` 为准（2026-12-12 核对为 16 张）。
- 清空后逐表计数应为 0；`seq_counters` 清空意味着序号从 1 重新开始（开发期可接受）。
- R2 桶不清，按生命周期自然过期。
- **破坏性操作：每次执行前需用户在本会话确认。**
- 本地历史备份文件（含账号/token 哈希）已在 `server/.gitignore` 排除；按开发阶段口径不再保留。

### 10.8 开发阶段 staging 与 prod 同步规则（2026-12-12 用户定调）

- 开发阶段（无真实用户）：**staging 与 prod 随时保持一致**——同一 HEAD 同时部署到两端（每次一起部署）；数据面可随时按 §10.7 整库清空。
- 具体做法：`npx wrangler deploy --env staging` 与 `npx wrangler deploy --env=""` 使用同一提交；常规同步部署只换代码、不清数据（2026-12-12 的 kl 切换因地址格式变更清空过一次 `keel-staging`，属一次性迁移，不是常规步骤）。
- **正式发布、有真实用户后改为先 staging 验证再切 prod**：先在 staging 部署、验证与验收，通过后再发布生产；同时恢复 §10.2/§10.3 的备份步骤（生产转正式后启用）。
- 每次部署分别记录两端 version id 与回滚点。

## 10.9 举报 + 账号删除整批上线执行记录（2026-12-12）

- 提交：服务端 Stage 1 举报 `2cedefb`（`/v1/report`、0010、0011、信封哈希、证据孤儿
  清理）、Stage 2 账号删除 `0362d16`（`/v1/account/delete`、0012、异步任务与 cron）；
  两环境部署同一 HEAD `0362d16`。
- 版本：staging `37183724-3e50-4104-87ab-4a3e01e3e466`，prod
  `4d3cd29e-337a-4a4d-aba7-4077746f7e28`；回滚点 staging
  `0a77c671-e663-4801-8d0f-8ab5f52f17d0`、prod
  `5bd536c2-7f16-4ec4-be72-341a9eb81932`（kl 切换版）。
- 迁移（`-y`；开发阶段不备份）：0010/0011/0012 先 staging 后 prod 均应用成功，
  `migrations list` 无 pending；0012 部分唯一索引 `deletion_jobs_one_pending_idx`
  两环境均存在，按址去重 DELETE 影响 0 行（`deletion_jobs` 前后均为 0）。
- 数据清理（§10.7 口径）：两环境 `DELETE FROM messages; DELETE FROM
  message_receipts;`——生产 2→0、预发 0→0。原因：0011 不回填 `envelope_sha256`，
  旧 acked 消息（信封已清空）无哈希，举报会因客户端回传信封校验失败被 400。
- 部署后探针（两环境一致）：`POST /v1/auth/challenge` 带 `purpose=delete` → 200
  且回显 `purpose:"delete"`；`POST /v1/account/delete`、`POST /v1/report` 无 token
  → 401（均非 404）。
- 未执行：真实 ack 信封回传与删除任务 cron 执行的全链路验收，等客户端接线后另跑；
  上线后观察 `deletion_jobs.last_error` 分布（重试无次数上限，靠 7 天窗口收口）。
- 回滚：`npx wrangler rollback`（staging 加 `--env staging`）；**D1 不回滚**——0010/
  0011/0012 只新增表、列、部分索引与任务表列，旧代码不访问，代码回滚无需回退迁移，
  不要手改表。
- 绑定与配置未变：D1、R2、DO、cron `*/5` 原样；无新增 secret/vars；
  `MEDIA_MEMBERSHIP_ENFORCED=false` 保持。

## 10.10 健康探针 `/v1/health`（2026-12-13，仅 staging）

- 用途：客户端网络授权引导的连通性探针（未登录可访问）。`GET`/`HEAD` 返回 200
  `{"ok":true}`，`content-type: application/json`，`Cache-Control: no-store`；其他方法
  405 + `Allow: GET, HEAD`。不读写 D1/R2/DO，不含版本、环境、用户信息。
- 提交 `ac9982e`；staging 于 2026-12-13 14:00 CST 部署，版本
  `1a726d4e-0521-4187-9777-3cd8c0cc2cd8`（回滚点 `37183724-3e50-4104-87ab-4a3e01e3e466`）。
  验证：GET 200 + `{"ok":true}`、HEAD 200 空 body、POST 405 `Allow: GET, HEAD`。
- 生产：暂不单独上线，随下一批服务端变更同版本部署。
- **已接受风险**：该端点**不做限流**（有意设计：零 D1/R2 成本、固定小响应，D1 故障时
  仍可用）。若后续在 Cloudflare 层加 WAF/机器人限速规则，须确认健康检查源不被误伤
  （例如给探针路径放行或独立规则）。

## 10.11 举报保留 / 地址哈希 / 自动处置上线（2026-12-15）

- 范围：举报 180 天保留清理（CSAM 永久保留）、举报人地址 HMAC-SHA256（迁移 0013，
  过渡期仍写明文列）、阈值自动处置（迁移 0014，只拦 `POST /v1/messages`）。提交
  `6e63115`。
- 前置：CI run 49443957788 @ `1bfb89c` 四 job 全绿；本地 HEAD `44121b2` 仅多一个
  docs-only 提交，`server/` 树与 origin/main 逐字节一致。
- 迁移前备份：`/tmp/keel-backups/backup-2026-12-15-keel-staging.sql`（1,083,888 B）、
  `backup-2026-12-15-keel.sql`（11,814 B）。本机临时目录，不随仓库保留。
- Secret：两环境已注入 `REPORT_HASH_SECRET`（32B base64url；不回显、不落盘）。
  缺失/非法时 `/v1/report` 失败关闭 500。
- 迁移：keel-staging、keel 均应用 `0013_reports_reporter_hash.sql` 与
  `0014_address_enforcement.sql`，无其它 pending。
- 部署：staging 版本 `a0b29584-a641-43e2-9097-93510bfc82e4`（回滚点
  `d919143d-90ad-4a1a-9c9d-3a3deddeffa1`，上一代码版 `11c7ef2c-…`）；生产版本
  `8e630709-c3ec-42df-96a1-43d9724f9d28`（回滚点 `2dbf193e-…`，上一代码版
  `1d4c9892-…`）。
- 探针（staging，一次性账号）：login 200、`POST /v1/messages` 202、`POST /v1/report`
  200、匿名 report 401、WS 握手 open（含 101；未发 auth/resume，属最小集）。DB 最新
  举报 `reporter_hash` 为 64 hex，旧明文列仍写入（过渡批预期）。生产只读：health 200、
  匿名 report 401、匿名 relations 401；生产未写入任何测试数据。
- 回填：staging 4/4 行，生产无需回填（`reports` 为空）。`reporter_hash IS NULL`
  两环境均为 **0**。
- 0015 明文列移除（提交 `f65b133`，2026-12-15 10:31 CST 单独批次；按口径不备份、
  不回填，staging 数据不保留）：
  - 迁移：keel-staging、keel 均先 `migrations apply`（exit 0，仅
    `0015_drop_reporter_address.sql`）并立即 `deploy`（背靠背，切换窗口 `/v1/report`
    500 属预期；插入失败路径会删除刚写的 R2 证据，不留孤儿）；两环境
    `migrations list` 均无 pending，`pragma_table_info('reports')` 中
    `reporter_address` 列数 0。
  - 版本：staging `85cdb8da-5fe9-4fa1-bc0f-c474781d3a13`（回滚点
    `a0b29584-a641-43e2-9097-93510bfc82e4`）；生产
    `2aa73255-6722-4ac7-9792-2affae31a2b8`（回滚点
    `8e630709-c3ec-42df-96a1-43d9724f9d28`）。
  - 探针：staging（一次性账号）：login 200、`POST /v1/messages` 202、
    `POST /v1/report` 200、匿名 report 401、WS 握手 open；最新举报行
    `LENGTH(reporter_hash)=64`，`reporter_hash IS NULL` 计数 0（共 13 行，含本次探针）。
    生产只读：
    health 200、匿名 report 401、匿名 relations 401，`reports` 0 行，未写入数据。
  - 回滚注意：`wrangler rollback`（staging 加 `--env staging`）后旧代码会重新写
    `reporter_address` 而该列已删，`/v1/report` 将失败；D1 不回滚，如确需回滚代码须
    接受该端点不可用或另行重建列（无此计划）。
- 发布门禁（已解除）：0015 已提交 `f65b133` 并两环境应用，
  `reporter_hash IS NULL` 两环境为 0，官网与商店包可发布（口径见
  `docs/product/profile-preset.md`）。历史约束保留：0015 必须单独批次，不得与
  0013/0014 同批提交，否则 `migrations apply` 会在回填前删列。

## 10.12 StoreKit 会员服务端上线（进行中）

- 状态：P1 平台策略与 P2（0016 三表、交易校验、entitlement 读取）已提交；P3（ASSN V2 通知验签、180 天清理、账号删除清两表）已提交 `38ac106` 并通过评审；P4 部署待外部材料与用户安排，清单见 §10.12.1。
- 开关与 vars：`MEDIA_MEMBERSHIP_ENFORCED` 是 kill switch（只有显式 `"false"` 关闭）；`MEDIA_MEMBERSHIP_PLATFORMS` 为小写逗号枚举（`ios` / `ios,android` / `all`），未设置、空串或非法值 → 不判定任何平台并打告警。
- **部署硬检查（必须）**：翻 `MEDIA_MEMBERSHIP_ENFORCED` 前，确认 `MEDIA_MEMBERSHIP_PLATFORMS` 已在两环境配置且取值合法；非法/未配置等于全平台不判定（fail-open），门禁形同虚设。
- secret：`APPSTORE_API_KEY`（.p8）；vars：`APPSTORE_KEY_ID`、`APPSTORE_ISSUER_ID`、`APPSTORE_BUNDLE_ID`、`APPSTORE_APP_APPLE_ID`。
  - 已配（staging，2026-12-18）：vars 写入 `wrangler.jsonc` env.staging.vars：`APPSTORE_KEY_ID=NX42WZN6XT`、`APPSTORE_ISSUER_ID=69a6de81-49b4-47e3-e053-5b8c7c11a4d1`、`APPSTORE_BUNDLE_ID=com.huaxia.keel`、`APPSTORE_APP_APPLE_ID=6849095918`；secret `APPSTORE_API_KEY` 经 `wrangler secret put APPSTORE_API_KEY --env staging < ~/.keel-secrets/SubscriptionKey_NX42WZN6XT.p8`（值不入库/日志）。
  - 待配：production 的 4 个 `APPSTORE_*` vars 与 `APPSTORE_API_KEY` secret；ASSN V2 URL 待用户在 ASC 填写（staging 填 `https://keel-dev-api.dessage.org/v1/webhooks/appstore`，production 填 `https://keel-api.dessage.org/v1/webhooks/appstore`）。
- 交易端点：`GET /inApps/v1/transactions/{transactionId}`、`GET /inApps/v1/subscriptions/{originalTransactionId}`；生产 `api.storekit.apple.com`，沙盒 `api.storekit-sandbox.apple.com`，生产 404 回退沙盒。Sandbox 交易同样计入并授予会员（TestFlight/审核内购是 Sandbox）；上线后监控 Sandbox 来源会员数量，异常时按人工处置。
- **客户端必须先取 appAccountToken**：无 token 的已付交易不会被认领（防枚举抢占）；客户端须先调 `POST /v1/membership/app-account-token`，把返回值作为 `appAccountToken` 传入购买。P3 通知落地后核对无 token 的已付交易，并保留人工兜底路径（客服/后台修复）。
- **0016 索引硬检查（P4 手册）**：apply 0016 后执行 `PRAGMA index_list(app_account_tokens)`，确认 `app_account_tokens_address_idx` 的 `unique=1`；同时确认两环境从未 apply 过旧版 0016（旧版该索引非唯一）。
- **ASSN V2 通知**：ASC 的生产与沙盒 App Store Server Notifications V2 都填 `https://keel-api.dessage.org/v1/webhooks/appstore`（staging 用 `https://keel-dev-api.dessage.org/v1/webhooks/appstore`）；端点无鉴权头，凭 x5c 链验签（pin Apple Root CA - G3、叶/中间独立扩展），故无需额外 secret。
- **通知重试语义**：400（验签/claims 非法、payload 超限）不重试且不落库；500（D1 异常）让 Apple 重试；429 只触发 IP 限流、不落库。上线前用一条真实 Apple 通知样本做端到端验签（确认实际 x5c 张数与扩展非 critical）。
- **orphaned 核对**：上线后定期查 `SELECT COUNT(*) FROM app_store_notifications WHERE status='orphaned'`；无地址或账号已删的通知不重建会员，需客服/后台人工兜底。通知行保留 180 天后由 cron 清理。会员为自动续订订阅（季度/年度），账号删除不取消商店侧订阅（不退回已付周期），取消需用户在 App Store / Google Play 订阅管理中进行。
- **REFUND_REVERSED 是撤销恢复的唯一路径**：账本撤销位只增不减，客户端购买/恢复购买提交路径默认不清撤销；只有 Apple 的 REFUND_REVERSED 通知会清空该交易撤销并恢复权益。因此 ASC 的生产/沙盒通知配置必须正确且可重投（通知丢失等于退款撤销无法自动恢复）。P4 用真实样本核对 REFUND_REVERSED 引用的 `transaction_id` 是否与被撤销交易一致。

### 10.12.1 P4 部署清单（2026-12-15 只读核实；尚未部署）

- **缺口（staging 与 prod 一致）**：D1 均停在 `0015`，`0016` 三表（`app_store_transactions` / `app_store_notifications` / `app_account_tokens`）未建；线上 Worker 版本早于 P2 `2c0cb80` / P3 `38ac106`，缺路由 `GET /v1/membership`、`POST /v1/membership/appstore`、`POST /v1/membership/app-account-token`、`POST /v1/webhooks/appstore` 及通知清理 cron；secrets 仅有既有三项，缺 `APPSTORE_API_KEY` 与 4 个 vars。
- 待部署版本：main HEAD（enforced、顶号失败日志两批可随车；只需会员能力时以 `38ac106` 为下限）。
- 步骤：① 配 `APPSTORE_API_KEY`（`wrangler secret put`，.p8 走 stdin）与 4 个 vars；② **先迁移后部署（红线）**：`npx wrangler d1 migrations apply keel-staging --remote`，部署前记 Time Travel 回滚点；再 `npx wrangler deploy --env staging`。prod 同序，staging 先。
- 回滚点：`npx wrangler d1 time-travel` 查 bookmark；`npx wrangler d1 time-travel restore keel-staging --bookmark <bookmark>`（回滚开工前须用户确认）。
- 校验：`PRAGMA index_list(app_account_tokens)` 中 `app_account_tokens_address_idx` 为 unique=1；`/v1/health` 200；带 token 的 `GET /v1/membership` 200 且 `enforced:false`；cron 无 `no such table`。
- 风险与降级：顺序反了会让会员端点 5xx（失败关闭）且 cron 每 5 分钟报错；凭据未配齐时 `/v1/membership/appstore` 返回 503 `appstore_unavailable`、ASSN 的 Production 通知因缺 `APPSTORE_APP_APPLE_ID` 返回 503（Sandbox 通知可正常落库），读取会员不受影响；0016 纯新增，回滚代码后新表闲置无害。
- 开关：staging 部署后保持 `MEDIA_MEMBERSHIP_ENFORCED=false`，媒体上传行为不变、`enforced` 恒 false；翻 true 前按 §10.12 部署硬检查走。
- 客户端影响：0.1.x 不调用新端点、无感知；0.2.0 的 `/v1/membership` 由 404 变 200（会话列表由内核本地库组装，不依赖服务端列表端点）。
- 审批：部署由用户统一安排；`.p8`、Issuer ID、Key ID、App Apple ID 为用户外部材料。

## 10.13 推送服务端上线（D31 P2，待评审/授权）

- 范围：迁移 `0017_push_tokens.sql`（纯新增 `push_tokens` 表，不动既有 `devices`）；`POST /v1/devices/push`（仅接受该地址最新签发 access token；`enabled=true` upsert + 同 batch 删同地址同平台旧 token；`enabled=false` 幂等置 0；按地址 30 次/60 秒限流）；`POST /v1/messages` 首次 inserted 后 `waitUntil` 通用推送（APNs/FCM）；verify 同批清该地址 `push_tokens`；账号删除清 `push_tokens`。
- 配置（非敏感 vars，按环境）：`APNS_KEY_ID`、`APNS_TEAM_ID`、`APNS_TOPIC`、`APNS_ENVIRONMENT`（staging 必须 `sandbox`，production 必须 `production`）、`FCM_PROJECT_ID`、`FCM_CLIENT_EMAIL`。
  - 已配（staging）：`APNS_KEY_ID=WM576R5PAL`、`APNS_TEAM_ID=2XYK8RBB6M`、`APNS_TOPIC=com.huaxia.keel`、`APNS_ENVIRONMENT=sandbox`（已写入 `wrangler.jsonc` env.staging.vars；Key Name `keelpush`，Environment Sandbox & Production）。
  - 待配：production 的 `APNS_KEY_ID`/`APNS_TEAM_ID`/`APNS_TOPIC`（及 `APNS_ENVIRONMENT` 已为 `production`）；staging 与 production 的 `FCM_PROJECT_ID`/`FCM_CLIENT_EMAIL`。
- secret（仅 `wrangler secret put`，不进仓库/日志）：`APNS_P8`（APNs Auth Key `.p8` PEM）、`FCM_PRIVATE_KEY`（FCM 服务账号私钥 PEM）。
  - 已配（staging）：`APNS_P8`（`wrangler secret put APNS_P8 --env staging < ~/.keel-secrets/AuthKey_WM576R5PAL.p8`，值不入库/日志）。
  - 待配：production `APNS_P8`；staging 与 production `FCM_PRIVATE_KEY`。
  - 凭据缺失时对应服务商投递跳过并记脱敏配置告警（按 isolate/5 分钟窗去重）；注册/关闭端点仍正常 200。
- **部署顺序（红线：先迁移后部署）**：① staging 记 Time Travel bookmark → `npx wrangler d1 migrations apply DB --env staging --remote`（应用 0017）→ `npx wrangler deploy --env staging`；② staging 验证通过且获用户授权后 production 同序。禁止先部署后迁移（旧表缺 `push_tokens` 会让 verify/删号/推送查询 5xx）。
- staging 联调：配 staging 的 APNs 沙箱凭据/测试设备 token；本地 `wrangler dev` 出站为 HTTP/1.1，不能验证 APNs 线上连通性（见 `poc/apns-workers/README.md`）；端到端投递需在部署后的 staging/production Worker 验证。
- 校验：`POST /v1/devices/push` 无 token 401、旧 access 401、带最新 access 200 `{ok:true}`；`/v1/health` 200；cron 无 `no such table: push_tokens`；`wrangler d1 execute` 核对 `push_tokens` 行与 `push_enabled`。
- 回滚：代码回滚到上一 Worker 版本；`0017` 纯新增，回滚代码后 `push_tokens` 表闲置无害（无需回滚 D1）；D1 回滚须用户确认。

## 10.14 refresh 幂等窗（10 分钟）、限流与运维口径（2026-12-29）

- **迁移注释与现状**：幂等窗已由 30s 调整为 10 分钟（提交 `19215d9` / `4ff4e98`；
  权威常量 `src/config.ts` `REFRESH_IDEMPOTENCY_WINDOW_MS = 10min`）。已应用的迁移
  `0004_s1_auth.sql` / `0006_s1_rot_v2_messages.sql` 中「30s」仅为历史注释，**保持迁移
  SQL 原样、不作修改**（D1 已记录在 `d1_migrations`，改已应用文件不会重放且会破坏
  迁移审计一致性）；后续排查以代码常量为准。
- **窗内重放与 access 复用（#12）**：胜者与重放使用 HKDF-SHA256 确定性派生的同一
  access（IKM=`REFRESH_SEAL_KEY`，salt=`UTF8("keel/access/v1")`，info=
  `UTF8("keel/access/v1\0") || UTF8(old_hash) || 0x00 || UTF8(family_id)`，输出 32B →
  base64url 43 字符），重放不新增 `access_tokens` 行、不递增 `issued_at`，`/v1/devices/push`
  （仅最新 access）对窗内最早 access 仍 200；真实新登录/新 refresh 胜者后旧 access
  仍 401。重放必须命中派生 hash 的既有行且属于本地址、未吊销、未过期且
  `issued_at == MAX(issued_at)`；若后继已再轮换导致旧 access 非最新、行缺失/过期/
  吊销、密文解密或 hash 失败、或密文为旧版无 `r2:` 前缀记录，一律吊销 family + 401
  （失败关闭）。
- **10 分钟窗 < 12 分钟 access TTL 的余量**：窗尾重放返回的 access 沿用胜者签发时间，
  剩余寿命最坏约 2 分钟；客户端以响应 `accessExpiresAt` 为准，临近过期可立即用后继
  refresh 再轮换拿新 access。access 清理 Cron 只删 `expires_at <= now - 24h`，窗内
  记录不会被提前清理；若记录异常缺失按失败关闭 401。
- **限流（#13）**：`POST /v1/auth/refresh` 独立限流：IP 120 次/分钟（容忍 NAT 多设备与
  重放突发、限制未知 token 查询成本）+ 地址 30 次/分钟（计数 key 为地址 SHA-256，不存
  明文，源自地址行）；超限返回既有 429 `rate_limited` + `Retry-After`，计数 D1 失败
  关闭；限流先于 body 解析（非法请求也计数），响应/日志不含 token/address 明文。
  账号删除 worker 会按 `dimension='auth_refresh_address' AND key=sha256Hex(address)`
  清理该地址多个分钟窗口的计数行，并纳入完成前残留校验（残留非 0 则任务重试）。
- **`REFRESH_SEAL_KEY` 轮换注意事项**：同一 secret 同时用于 AES-GCM 密封后继 refresh
  与 HKDF 派生重放 access，当前无多 key 重叠加解密；`wrangler secret put
  REFRESH_SEAL_KEY --env <env>` 换 key 后，未过期的 `refresh_rotations` 行（最长
  10 分钟）解密/派生失败，窗内重放会吊销 family + 401，用户需重新登录。轮换应在低峰、
  留出 10 分钟排空或明确接受重登；两环境 key 独立保管，不入库/日志/仓库。
  key 缺失/非法时两路径均失败关闭但响应不同：胜者首次轮换在写入前抛错 → HTTP 500
  `internal`；重放路径 catch 后吊销 family → HTTP 401 `unauthorized`。
- **30 天 refresh 到期与丢响应/幂等窗恢复**：refresh 有效期 30 天绝对上限，轮换不
  延长；到期后旧/后继 refresh 均 401，只能重新登录（助记词恢复）。客户端请求响应
  丢失：10 分钟幂等窗内重放旧 refresh 返回同一后继 refresh + 同一 access（不产生新
  access 行）；超窗、记录已被清理或重放更旧 token（后继已再轮换）会吊销整个 family
  （含当前后继）并 401，客户端应停止重试并回到登录流程。运维排查时按 family_id
  核对 `refresh_tokens.revoked_at` / `refresh_rotations`，不得导出或打印密文与明文。
- **部署窗口风险（legacy 旧格式行与反向回滚）**：新版本上线后，旧版本在途的
  `refresh_rotations` 密文明文不带 `r2:` 前缀（最多再存活 10 分钟）；期间若被重放将按
  失败关闭吊销 family + 401，客户端需重新登录。**反向风险**：10 分钟窗内旧版本 Worker
  （回滚或滚动发布在途旧 isolate）读取新版写入的 `r2:<successor>` 密文时，会把整串
  `r2:...` 与 `new_hash` 比对而失败 → 同样吊销 family + 401。建议低峰发布，10 分钟窗内
  避免回滚旧 Worker/混跑，或明确接受少量用户重登；窗口自然过期后无需迁移。
