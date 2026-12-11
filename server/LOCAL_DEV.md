# Keel Server 本地联调启动口径（S3 双身份验收）

> 适用于 Android 真机 + 模拟器（或任一设备组合）与本机服务端联调。
> 默认 `wrangler dev` 本地模式：不需要 Cloudflare 账号、不连线上资源。
> 所有命令在 `server/` 目录执行。

## 0. 前置

- Node `>=26.13 <27`、npm `>=11.20 <12`（见 `package.json` engines）。
- 首次：`npm ci`。
- 复制开发变量：`cp .dev.vars.example .dev.vars`（`.dev.vars` 已在 .gitignore）。

## 1. 本地 D1 初始化（一般不需要手动做）

`npm run dev` 会先通过 `predev` 自动执行迁移（见第 2 步）；需要单独补迁移时：

```bash
cd server
npm run db:migrate:local
# 等价于 npx wrangler d1 migrations apply keel --local
```

- 本地不需要 `wrangler d1 create`。`wrangler.jsonc` 里的 `database_id` 是生产库 id，
  只用于本地状态目录命名，`wrangler dev` 不会连线上资源。
- 迁移按文件名顺序执行，记录在 `d1_migrations`，重复执行只跑未应用的，天然幂等。
- **本地 D1 文件按 `database_id` 的 sha256 隔离**：
  `server/.wrangler/state/v3/d1/miniflare-D1DatabaseObject/<sha256(database_id)>.sqlite`。
  因此改 `wrangler.jsonc` 里的生产 `database_id` 等于换了一个**新的空本地库**，旧库文件
  还在目录里但不再被使用。
- 本地数据随 id 变化重置属预期。需要保留联调数据时，先 `wrangler d1 export keel --local
  --output=<file>` 导出，或用旧 `.sqlite` 文件手工迁移到新文件，**不要改回生产 id**。
- 不建议用「本地临时改回旧 id」的方式保留数据：改动会被提交覆盖，且与生产配置不一致。

## 2. 启动服务端

```bash
cd server
npm run dev -- --port 8787 --infer-origin-from-routes=false
# 默认绑定 127.0.0.1，正是 adb reverse 需要的；不要加 --ip 0.0.0.0
# --infer-origin-from-routes=false：wrangler.jsonc 含 Custom Domain 路由，默认会把
# request.url/Host 改写成 keel-api.dessage.org，媒体 sign 返回的下载 URL 会指向线上域名；
# 关闭后 origin 保持 http://127.0.0.1:8787。仅本地媒体联调需要此参数。
# `npm run dev` 会先跑 predev（本地迁移）；直接 `npx wrangler dev` 会跳过它
```

- 首次启动会创建本地 DO 状态目录 `server/.wrangler/state/v3/do/`（SQLite）。
- **数据持久化**：本地的 D1 与 DO 状态默认落盘，重启 `wrangler dev` 后账号、
  消息、连接记录（`ws-hub` DO）都会保留；要重置就停服务后删除
  `server/.wrangler/state/`，再 `npm run dev`（迁移会自动重跑）。
- 健康检查：

```bash
curl -i http://127.0.0.1:8787/v1/unknown      # 404 统一错误体，带 X-Request-Id
curl -i -X POST http://127.0.0.1:8787/v1/auth/challenge   # 200 challenge
```

## 3. 设备接入（adb reverse，无需 LAN）

真机与模拟器相同，每台设备各做一次：

```bash
adb devices
adb -s <serial> reverse tcp:8787 tcp:8787
adb reverse --list        # 确认每台设备都有一条 tcp:8787 → tcp:8787
```

- 客户端 base URL 用 `http://127.0.0.1:8787`（Android debug / iOS 模拟器同此口径）。
- 不要用 `10.0.2.2`：内核 `http_base_url` 只放行 localhost/127.*/[::1]。
- 不需要 `--ip 0.0.0.0` 或局域网 IP；只有放弃 adb reverse 时才需要。
- **adb reverse 在设备重启、拔插、adb server 重启后会失效**，验收前重跑一次。
- 两台设备可同时 reverse 到同一主机端口（reverse 按设备隔离）。
- iOS 模拟器直接访问宿主 `127.0.0.1:8787`，无需 reverse。

## 4. TTL 配置（S3 默认 / S5 短 TTL）

改 `server/.dev.vars` 后**重启** `wrangler dev`：

```ini
# S3 验收：7 天默认
DEV_MESSAGE_TTL_SECONDS=604800
DEV_REQUEST_TTL_SECONDS=604800

# S5 短 TTL：建议 120 秒（2 分钟），请求可同值
DEV_MESSAGE_TTL_SECONDS=120
DEV_REQUEST_TTL_SECONDS=120
```

- 两个值独立；只能缩短，不能超过 7 天上限。
- 过期清理由 Cron `*/5` 与读时过滤共同完成，短 TTL 下最多约 5 分钟落库延迟，
  但读接口会立即按 `expire_at` 过滤。

## 4.1 媒体会员校验开关（S6）

`wrangler dev` 读顶层 vars，生产口径为强制（`MEDIA_MEMBERSHIP_ENFORCED=true`）。
本地/预发关闭，便于不建会员记录直接联调上传：

```ini
MEDIA_MEMBERSHIP_ENFORCED=false
```

- 写进 `server/.dev.vars` 后**重启** `wrangler dev` 生效。
- 只影响媒体**上传**入口的会员判定；sign/ack 只做 owner/recipient 归属鉴权。开关关闭时跳过会员查询，
  生产环境强制开启。
- 未设置时按默认**开启**；只有显式 `false` 才关闭。

## 5. 本地 secret

`REFRESH_SEAL_KEY` 只在 refresh 轮换时使用；缺失时登录可用但 refresh 会失败关闭
（500 `internal`）。验收涉及 token 自动续期时必须设置：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

把输出写进 `server/.dev.vars`：

```ini
REFRESH_SEAL_KEY=<32B base64url>
```

- `.dev.vars` 不入库；生产用 `wrangler secret put REFRESH_SEAL_KEY`。
- 改 key 会让已签发的 refresh 链失效（重新登录即可）。

## 6. 常见失败

| 现象 | 原因 / 处理 |
|---|---|
| `EADDRINUSE :8787` | 端口被占：`lsof -i :8787`，或 `--port 8788` 并同步改 adb reverse 与客户端 base |
| 设备连不上 127.0.0.1 | 忘了 adb reverse、设备重启过、或 adb 多设备未指定 `-s` |
| `no such table` | 用 `npm run dev` 时 predev 会自动迁移；若绕过它（直接 `npx wrangler dev`）或删过 `.wrangler/state`，先跑 `npm run db:migrate:local` |
| 换过 `database_id` 后数据全没了 | 本地 D1 文件按 id 的 sha256 隔离，属预期（见第 1 步）；旧 `.sqlite` 仍在原目录，可导出/手工迁移 |
| refresh 500 | `.dev.vars` 缺 `REFRESH_SEAL_KEY` 或长度不是 32 字节 |
| 改 `.dev.vars` 不生效 | `wrangler dev` 需重启 |
| 想清空所有本地数据 | 停服务，删 `server/.wrangler/state/`，重跑迁移 |
| 真机安装包连的是线上/旧地址 | 构建期 base URL 未按 debug flavor 注入，检查 `BuildConfig.KEEL_API_BASE_URL` |

## 7. 双身份验收最小路径

1. 服务端按第 1–2 步启动；两台设备 reverse 完成。
2. 设备 A 创建身份，设备 B 创建身份（两个不同助记词/地址）。
3. A 向 B 发消息请求 → B 接受 → 双向发文本 → 双方 ack → 会话列表与聊天页一致。
4. 需要验 TTL 时按第 4 步改短值并重启服务端。
