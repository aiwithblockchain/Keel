# Keel Server 部署方案（DNS 迁 Cloudflare + Worker Custom Domain）

> **状态：方案稿，未部署。** 本文只描述做法与验证顺序；任何 `wrangler deploy`、
> DNS/NS 变更、线上资源创建都需用户另行授权账号与操作。所有命令默认在 `server/`
> 目录执行。域名在文中写作 `<domain>`、主机名写作 `api.<domain>`。
>
> 与现状对齐：Worker `keel-server`，D1 绑定 `DB`（database_name `keel`，
> `database_id` 仍是全零占位），DO 绑定 `MAILBOX`（class `Mailbox`，
> `migrations: [{ tag: "v1", new_sqlite_classes: ["Mailbox"] }]`），Cron
> `*/5 * * * *`，secret `REFRESH_SEAL_KEY`，vars `DEV_MESSAGE_TTL_SECONDS` /
> `DEV_REQUEST_TTL_SECONDS`。迁移文件为 0001–0006 与 0008（0007 是空号，不要补建）。

## 1. 域名与 zone

1. Cloudflare Dashboard → Add a site → 输入 `<domain>` → 选 Free 起步 → 记下分配的两条 NS。
2. 到域名注册商把 NS 改成这两条（删除原 NS；保留注册商默认 DNSSEC 状态，先不开 DNSSEC，
   避免迁移期 DS 不匹配）。
3. **改 NS 之前**，先在 Cloudflare 里把现有 DNS 记录抄全（A/AAAA/CNAME/MX/TXT，
   尤其邮件 MX/SPF/DKIM）；NS 一切换，原 DNS 商即不再权威。
4. 等待 zone 变为 Active（通常几分钟到 24h，注册商 NS TTL 最长 48h），
   `dig NS <domain> +short` 应只剩 Cloudflare 的两条。
5. 子域规划：
   - `api.<domain>` → Worker Custom Domain（消息服务端，HTTP + WSS）。
   - `<domain>`（apex）→ 留给后续页面/落地页，本拍不接。
   - 不用 apex 接 Worker：apex 后续可能同时承载页面、邮件 MX 与跳转，绑定 Worker 后
     冲突面大；`api` 子域可独立删除/迁移。

> Universal SSL 覆盖 `<domain>` 与 `*.<domain>`（仅一级子域）。预发请用
> `staging-api.<domain>`，**不要**用 `api.staging.<domain>`（二级子域不在免费证书内）。

## 2. Worker Custom Domain

在 `wrangler.jsonc` 顶层加入（现在没有 `routes`/`workers_dev`）：

```jsonc
"workers_dev": false,
"routes": [
  { "pattern": "api.<domain>", "custom_domain": true }
]
```

- `custom_domain: true` 表示由 Cloudflare 自动建 DNS 记录并签证书；
  **不要再手工加一条指向 Worker 的 A/CNAME**，会冲突。
- 与 route 的区别：route 需要已存在的 proxied DNS 记录 + `pattern` 匹配；
  Custom Domain 是一对一绑定主机名，自动处理 DNS/证书，语义更干净。
- zone 必须与 Worker 在同一个 Cloudflare 账号下。
- **验证顺序**：先保留 `workers_dev: true` 并部署，确认
  `https://keel-server.<account>.workers.dev/v1/...` 可用 → 再启用 Custom Domain，
  确认 `https://api.<domain>/...` 与 WS 握手都正常 → 最后改 `workers_dev: false`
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

把真实 `database_id` 填进 `wrangler.jsonc`（替换全零占位），并新增 staging 环境。
注意：命名环境不会自动继承全部顶层配置（`name`、`routes`、`vars`、`triggers`
等尤其不保证继承，绑定也建议显式声明），以当期 Wrangler 文档为准；按下面写法把
环境整段写全最稳妥：

```jsonc
"env": {
  "staging": {
    "name": "keel-server-staging",
    "routes": [
      { "pattern": "staging-api.<domain>", "custom_domain": true }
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
  `https://api.<domain> wss://api.<domain>`，否则 WS 会被浏览器拦。

## 5. WebSocket

- 客户端连 `wss://api.<domain>/v1/ws`，与 HTTP 同一 Custom Domain，**没有 Pages 中转**。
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

统一只配 HTTP base（`https://api.<domain>`），WS 地址由 `https` → `wss` 推导，
不单独配置 `wss` 值。release 必须是 `https`；内核已强制远程只允许 https。

Android（`gradle.properties` 或 CI 注入，不在源码写死）：

```properties
KEEL_API_BASE_URL_DEBUG=http://127.0.0.1:8787
KEEL_API_BASE_URL_STAGING=https://staging-api.<domain>
KEEL_API_BASE_URL_RELEASE=https://api.<domain>
```

本地联调统一用 `adb reverse tcp:8787 tcp:8787`，真机与模拟器相同，客户端访问
`http://127.0.0.1:8787`。不要用 `10.0.2.2`：内核的 `http_base_url` 只放行回环
（localhost/127.*/[::1]），`10.0.2.2` 会被拒绝。

`build.gradle.kts` 里按 flavor 读取 property 并生成
`buildConfigField("String", "KEEL_API_BASE_URL", "\"…\"")`；release 构建加断言：
URL 必须以 `https://` 开头且主机为 `api.<domain>`。

iOS（三个 `.xcconfig`：Debug / Staging / Release）：

```
// xcconfig 里 // 是注释，用 $() 拆开
KEEL_API_BASE_URL = https:/$()/api.<domain>
```

`Info.plist` 增加 `KEELAPIBaseURL = $(KEEL_API_BASE_URL)`，代码从 Bundle 读取；
Release 配置在构建脚本里断言 scheme 为 `https`。ATS 不放开任意明文，仅保留
`https` 远程。

## 7. 风险与回滚

- **NS 迁移前 24–48h**：把现有 A/CNAME/MX 的 TTL 降到 300s；抄全记录到 CF。
- **迁移窗口**：选低峰；NS 切换后先只验证 `api.<domain>`，apex 保持原样或先不加记录。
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
3. `api` 子域是否最终名；apex 是否本拍不接。
4. 是否现在就要 staging（`staging-api.<domain>` + 独立 D1/Worker）。
5. 是否开启 HSTS（建议从 300s 起步）与是否现在开 `includeSubDomains`（建议暂不）。
6. `REFRESH_SEAL_KEY` 的生产/预发生成与保管方式（建议 `openssl rand -base64 32`，
   只进 `wrangler secret`，不入库不入仓）。
7. NS 迁移时间窗（需 24–48h 余量）与是否由用户亲自操作注册商后台。

## 部署检查清单（按序）

1. CF zone Active；`dig NS` 只返回 CF。
2. `wrangler d1 create` ×2，`database_id` 已替换，`migrations apply` 成功。
3. `wrangler secret put REFRESH_SEAL_KEY`（两环境）。
4. `wrangler deploy`（先带 workers.dev）→ workers.dev 冒烟。
5. 启用 Custom Domain → `https://api.<domain>/v1/unknown` 返回 404 统一错误体，
   `X-Request-Id` 存在；WS 握手 101 后 5s 4408（未发 auth 时）。
6. `curl` 检查 HSTS/安全头；证书链正常（`openssl s_client -connect api.<domain>:443`）。
7. 关 `workers_dev` 再部署；复测 5。
8. 客户端 staging/release 构建指向对应 base，跑一次真实登录 + 收发 + resume。
