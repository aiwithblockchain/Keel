# APNs × Cloudflare Workers 可行性 POC

验证 Cloudflare Workers 能否直连 APNs（HTTP/2 + token 鉴权）。**不接生产、不含任何密钥、不合并。**

## 结论（2026-12-07）

**可行：生产环境的 Workers `fetch()` 直连 APNs 正常。**
**注意：`wrangler dev` 本地 workerd 与生产边缘行为不同，本地不能用来判断出站 HTTP/2。**

| 环境 / 路径 | 结果 | 证据 |
| --- | --- | --- |
| 生产 Worker → `tls.peet.ws` | **h2** | `reported_http_version: "h2"` |
| 生产 Worker → APNs 沙箱（假 JWT） | **HTTP/2 请求被 APNs 接受** | `403 {"reason":"InvalidProviderToken"}`，返回 `apns-id` |
| 生产 Worker `connect()` 裸 TLS + h2 preface | 可达 | APNs 返回 SETTINGS 帧（`type=4`） |
| 本地 `wrangler dev` → `tls.peet.ws` | HTTP/1.1 | 同一端点 curl/Node 为 h2，本地 workerd 为 HTTP/1.1 |
| 本地 `wrangler dev` → APNs | 失败 | `invalid HTTP version parsed` |
| Node 对照（`node:http2`） | 通 | ALPN `h2`，`403 InvalidProviderToken` |

生产证据采集方式：部署 `keel-apns-poc` 探针 Worker，`/probe` 与 `/apns-probe` 各调用一次，随后 `wrangler delete` 删除。未提交、未保留、无密钥。

**判定：Workers `fetch()` 直连 APNs 可行，无需 Container 或外部 relay。** 剩余未验证项：用真实 `.p8` + device token 完成一次端到端投递（当前无凭据）。

## 关键注意事项

- **本地 dev 会误导**：本地 workerd 出站为 HTTP/1.1，APNs 请求直接报 `invalid HTTP version parsed`。判断出站协议必须在部署后的 Worker 上测。
- 本机网络对 `workers.dev` 的 DNS 被污染（解析到非 Cloudflare IP、TLS 握手失败）；测试时用 `--resolve <host>:443:<Cloudflare IP>` 绕过，与 Worker 本身无关。
- JWT 复用不超过 1 小时（APNs 要求 `iat` 在 1h 内）；同一 Worker 内按连接复用推送；403/410 区分凭据错误与 device token 失效，429/503 退避重试。
- APNs token 鉴权只要求发件方持有 `.p8` 私钥并现场签 JWT；Worker 内用 WebCrypto `ES256` 即可，私钥用 `wrangler secret put` 保存，不进代码、不进日志。

## 运行

```bash
npm install
# 本地只测路由与 Node 对照；出站协议结论以生产为准
npx wrangler dev --port 8787 --ip 127.0.0.1
curl "http://127.0.0.1:8787/probe?url=https%3A%2F%2Ftls.peet.ws%2Fapi%2Fall"
curl -X POST http://127.0.0.1:8787/apns-probe
curl http://127.0.0.1:8787/socket-probe

node scripts/apns-probe.mjs   # Node HTTP/2 对照
```

生产探针（本次已执行，Worker 已删除）：

```bash
npx wrangler deploy
curl "https://keel-apns-poc.<subdomain>.workers.dev/probe?url=https%3A%2F%2Ftls.peet.ws%2Fapi%2Fall"
curl -X POST "https://keel-apns-poc.<subdomain>.workers.dev/apns-probe"
npx wrangler delete keel-apns-poc --force
```

带真实凭据发送：复制 `.env.example` 为 `.dev.vars` 填好，然后 `npx wrangler dev` 并 `curl -X POST "http://127.0.0.1:8787/apns"`；生产用 `wrangler secret put` 写入同样的变量。

## 需要的凭据（当前均未提供，属阻塞项）

- Apple 开发者账号的 APNs Auth Key `.p8`（Keys → Apple Push Notifications service）
- `Key ID`（10 位）与 `Team ID`（10 位）
- App Bundle ID，作为 `apns-topic`
- 一台注册在沙箱环境的设备 device token（64 hex）

## 若走 Worker + Container / 外部 relay 的备用架构（当前不需要）

仅在将来需要长连接池、批量扇出或 APNs 之外的推送通道时考虑；直连已足够。
