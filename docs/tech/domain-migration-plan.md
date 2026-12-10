# dessage.org 域名接入与资产迁移规划

> **状态:草案,未执行。** 本文是用户注册 `dessage.org` 之后的整体规划,覆盖官网、
> 其他项目迁移与 Keel 环境域名三件事。任何 DNS、Cloudflare 资源、部署与账号变更,
> 都需用户本人明确同意后再执行。
>
> 相关文档:`server/DEPLOYMENT.md`(Keel 服务端部署唯一口径,含 NS 时序、
> Worker Custom Domain、D1/DO、证书与回滚;本文与其冲突时以它为准)。

## 0. 已完成的事实(2026-12-10)

- `dessage.org` 已在 Cloudflare Registrar 注册,zone 状态 Active(Free 套餐)。
- NS:`ace.ns.cloudflare.com`、`katja.ns.cloudflare.com`,无需迁移。
- Cloudflare 账号:用户本人账号(邮箱与 Account ID 不写入仓库)。
- 该账号下目前没有 `keel-server` Worker,也没有 keel 的 D1。
- 当前 wrangler OAuth 令牌:`workers_routes`/`d1`/`pages`/`ssl_certs` 可写,
  **zone 与 DNS 只读**;因此 Dashboard 内的「添加站点」与 DNS 记录录入无法由 CLI 代做,
  Worker 的 Custom Domain 绑定走 `workers_routes`,权限足够。
- 免费 Universal SSL 覆盖 apex 与一级子域(`*.dessage.org`),二级子域不覆盖。

### 决策记录(2026-12-10,用户拍板)

- Keel 生产主机名:`keel-api.dessage.org`;测试主机名:`keel-dev-api.dessage.org`。
- 两者均为一级子域,免费 Universal SSL 覆盖。
- 否决 `api.keel.dessage.org`:二级子域不在免费证书范围;否决 `dev_api.keel.dessage.org`:
  主机名不允许下划线,Worker Custom Domain 会拒绝。
- 客户端 base URL 仍按构建期变量注入,release 必须 https。

## 1. 三条主线的理解

### 1.1 官网(dessage.org / www.dessage.org)

- 目标:一个部署在 Cloudflare 上的官方网站,内容可以先留空(占位页)。
- 用户要求不手动绑定 → 采用 **Workers Static Assets**(静态资源 Worker),
  在 `wrangler.jsonc` 中声明 `custom_domain`,部署时由 Cloudflare 自动创建 DNS
  记录并签发证书,全程配置驱动。
- 备选 Pages 绑定自定义域仍偏 Dashboard/API 操作,不符合「不手动绑定」要求,不采用。
- `www.dessage.org` 与 apex 指向同一个 Worker,Worker 内可将 www 301 到 apex
  (或直接返回同一内容),二选一在实现时定。

### 1.2 其他项目整体迁到 dessage.org

- 现状:其他工程为 Pages 映射到 Worker 的架构,各自持有官网、域名与支付。
- 目标:全部收拢到 `dessage.org` 的一级子域,例如 `veyl.dessage.org`、
  `tweetpilot.dessage.org`。
- 风险不在 DNS,而在**支付回调、OAuth 回调、登录态(Cookie 按域名隔离)、SEO**。
- 必须先盘点再逐项切换;具体项目清单由用户提供。

### 1.3 Keel 的环境与域名

- 环境建议:本地 `wrangler dev`(不部署 dev Worker)+ staging + prod 两套线上环境。
  - `keel-api.dessage.org` → 生产 Worker `keel-server`
  - `keel-dev-api.dessage.org` → 预发 Worker `keel-server-staging`(独立 D1、独立 secret)
- Keel 从第一天就使用 `dessage.org`,不把 `workers.dev` 作为长期入口;
  `workers.dev` 仅在首次部署冒烟时短暂开启,验证完即关闭。
- 不建议额外部署线上 dev Worker:本地 dev 已覆盖开发需求,多一套线上环境
  只增加维护与费用。

## 2. 主机名规划

| 主机名 | 用途 | 后端 | 环境 |
|---|---|---|---|
| `dessage.org` | 官网 | `dessage-site`(Workers Static Assets) | 生产 |
| `www.dessage.org` | 官网(同一 Worker,可 301 到 apex) | `dessage-site` | 生产 |
| `keel-api.dessage.org` | Keel API + WebSocket `/v1/ws` | `keel-server` | 生产 |
| `keel-dev-api.dessage.org` | Keel 预发 | `keel-server-staging` | 预发 |
| `<project>.dessage.org` | 其他项目 | 各自 Worker / Pages | 按项目 |

约定:所有入口只使用**一级子域**,不使用 `api.staging.dessage.org` 这类二级子域
(免费证书不覆盖)。

## 3. 实施顺序

### Phase 0:盘点(不改动)

列出现有资产,形成迁移清单:

- 现有 Pages 项目与 Worker 名称、对应的自定义域名;
- 每个项目的客户端 base URL / 官网地址;
- 支付平台(Stripe / Paddle / 其他)及其回调(webhook)、成功/失败返回 URL、
  域名验证要求;
- OAuth / 第三方登录的回调地址;
- 邮件配置(MX、SPF、DKIM、DMARC、发件域名);
- 旧域名的续费时间与是否保留 301。

没有这张表,Phase 3/4 不能安全切换。

### Phase 1:官网

1. 新建 `dessage-site` 静态 Worker(占位页即可),`workers_dev: true` 先部署冒烟。
2. 在 `wrangler.jsonc` 声明两条 Custom Domain:

   ```jsonc
   "routes": [
     { "pattern": "dessage.org", "custom_domain": true },
     { "pattern": "www.dessage.org", "custom_domain": true }
   ]
   ```

3. 部署后验证:DNS 自动生成、Universal SSL 签发、`https://dessage.org` 与
   `https://www.dessage.org` 均可访问;www 跳转策略确认。
4. 验证通过后关闭 `workers_dev` 再部署。

### Phase 2:Keel 接入 dessage.org

严格按 `server/DEPLOYMENT.md` 的顺序执行:

1. 创建生产/预发 D1,替换 `wrangler.jsonc` 中的全零 `database_id`;
2. 执行迁移、写入 `REFRESH_SEAL_KEY` secret;
3. `workers_dev: true` 部署冒烟;
4. 绑定 `keel-api.dessage.org` 与 `keel-dev-api.dessage.org` 的 Custom Domain;
5. 验证 HTTP 统一错误体、`X-Request-Id`、WS 握手 101;
6. 关闭 `workers_dev` 再部署,复测;
7. 客户端 staging/release 构建指向对应 base URL(构建期注入,不写死)。

### Phase 3:其他项目逐个迁移

每个项目独立走一遍,顺序固定:

1. 在 `dessage.org` 下为新子域绑定 Worker/Pages,确认新地址可用;
2. 更新该项目的客户端地址、OAuth 回调、支付 webhook/return URL;
3. 观察一个窗口,确认业务正常;
4. 旧域名保留(301 或继续服务),不立即删除;
5. 全部稳定后,再决定旧域名是否到期不续费。

### Phase 4:支付迁移

- 单独安排窗口,和对应项目的 DNS/回调切换**同批**完成。
- 区分两种情况:
  - 支付平台账号内的站点域名验证(如 Stripe 需要可访问的官网/业务域名);
  - Cloudflare 账单与实际收款无关,不需要「迁移」。
- 切换前准备好回滚:旧回调地址在平台侧保留可用,直到新地址验证通过。

## 4. 需要用户确认 / 提供

1. 官网确认使用 Workers Static Assets?占位页内容(一句话)是什么?
2. 其他项目清单:项目名、现域名、Pages/Worker、是否对外收款、支付平台。
3. 「支付迁移」的具体含义:支付平台域名验证,还是别的?
4. Keel 环境:接受「本地 dev + staging + prod」,还是确实需要线上 dev Worker?
5. 旧域名迁移后保留做 301,还是到期不续费?

## 5. 风险提示

- **支付回调**:付款成功但回调失败会造成订单状态不一致,必须与切换同批改。
- **登录态**:Cookie 按域名隔离,跨域迁移会让旧域名上的登录失效,需提前评估。
- **证书范围**:只用一级子域;二级子域不在免费 Universal SSL 范围内。
- **apex 冲突**:Worker Custom Domain 占用 apex 的 HTTP 流量;若以后在 apex 上用
  Cloudflare Email Routing,邮件走 MX,与 Worker 可共存,但需在 Phase 1 就规划。
- **回滚**:Custom Domain 可解除后回退 `workers.dev`;DNS/自定义域变更本身可逆,
  但支付、OAuth 回调需要平台侧一起回退,因此每个项目都要有独立回滚清单。
- **账号权限**:CLI 令牌无 DNS 写权限,涉及 DNS 记录的操作由用户在 Dashboard 完成,
  或由用户重新授权带 zone/DNS 写权限的令牌。
