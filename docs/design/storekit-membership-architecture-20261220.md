# StoreKit 会员订阅整体技术设计（0.3.31）

> 状态：设计稿（2026-12-20），**供 david 评审**；评审通过后再由主 PM 分配实现。**本轮只落设计文档，不改任何代码**。
>
> **2026-12-25 实现同步注记**：待生效固定由服务端只读 `pendingProductId` 驱动；原 §6.2/§11 的 UI 本地 fallback `pendingPlanChange` 已随共享 UI 修复退役（旧 `keel.membership.pendingPlanChange:*` 键仅按地址清理、不读取、不阻断购买，无本地 TTL/重启保留）。待生效卡底部已由禁用按钮改为纯提示行（`pendingPlanChangeHint` / `.change-hint`，见 [membership-hifi-20261220.md](membership-hifi-20261220.md) §3.6.2、§9.3）；其余架构决定不变。
>
> 写域：本文件仅写 `docs/design/storekit-membership-architecture-20261220.md`；不触碰并行 UI 设计稿 `docs/design/storekit-subscription-states.md`、`membership-hifi-20261220.html` 及其他文件。
>
> 输入：主 PM 流程设计 v3 `_meta/storekit/subscription-flow-20261220.md`（§0–§8）、0.3.29/0.3.30 真机实测 D49/D50/P-1–P-10、现有实现（`server/src/{membership,appstore-api,appstore-notifications}.ts`、`packages/ui/src/{membershipState,membershipPurchase,MembershipPage,MembershipPaywall,CoreProvider}.tsx/ts`、`client/ios/src-tauri/src/{purchases,commands,core}.rs`、`client/ios/src-tauri/gen/apple/Sources/keel-ios/StoreKitBridge.swift`）。
>
> 用户硬口径：① 首次订阅成功（能买、买完立刻是会员）→ ② 自动续约成功（到期自动续、有效期顺延）→ ③ 季度 ↔ 年度双向切换（必要时）；**订阅成功后绝不再出现「订阅」按钮，不允许二次订阅**；到期显示**具体日期时间**；确认/重试全后台，服务端生效自动刷新为 PLUS；恢复购买与异常兜底其次。

## 0. 结论摘要

1. **契约**：`MembershipStatus` 只做**加性只读字段**扩展——`productId?: string`、`autoRenew?: boolean`、`pendingProductId?: string`；`PurchaseAdapter` 增加可选平台能力（`pendingMembership?()` 只读摘要查询、submit 本地 `context?`）与 `PurchaseRestoreResult.cancelled?`；不新增 core 命令/错误码（`ErrorCode`/`ALL_ERROR_CODES` 不变）/事件，`CONTRACT_VERSION` 保持 **9**，不改已冻结的 push 契约。
2. **服务端**：新增 `0018_membership_details.sql` 记录当前方案/续订/pending 字段；`POST /v1/membership/appstore` 提交时同时读取 Apple 订阅状态与 `signedRenewalInfo`；ASSN 新增续订元数据事件处理；`GET /v1/membership` 返回扩展 DTO；交易账本 `until` 语义与来源保护不变。
3. **客户端**：共享 UI 是唯一编排层（状态机 + 单飞 + GET 刷新 + 重试展示）；iOS 壳是 StoreKit 生命周期 + 持久 pending 的唯一属主；内核只转发。**PLUS 状态下永远不渲染普通「订阅」按钮**，同档不出 CTA，异档仅一个「切换方案」入口；`until` 以本地 `YYYY-MM-DD HH:mm` 显示。
4. **D49 修复关键**：`CONFIRMING` 期间**并行** POST 重试与 `GET /v1/membership` 轮询（2s→5s→10s→30s→60s 上限）；ASSN 已生效时 GET 立即切 PLUS，不等 POST 成功，不要求退出重进或二次购买。
5. **D50 修复关键**：当前方案由服务端 `tier`/`productId` 决定；当前方案不可点，切换只指向另一档；具体到期时间取代「还剩 N 天」为主文案；剩余时间按小时/分钟显示。
6. **Q1–Q7 已逐项定稿**（见 §9）；无 staging 交易验证后门，模拟器负责 UI/客户端编排与 StoreKit Testing，真机 Apple 沙盒负责端到端 P0（季度档约 15 分钟续订，年度约 1 小时）。

---

## 1. 目标、不变量与范围

### 1.1 目标（按验收优先级）

| 优先级 | 目标 | 验收判据 |
|---|---|---|
| P0-① | 首次订阅成功 | 从点订阅到页面显示 `PLUS` + 当前方案 + 具体到期日期时间，全程无需退出/重启/二次购买；服务端 `memberships` 一条有效行，`app_store_transactions` 有对应交易行；订阅成功后页面无「订阅」按钮 |
| P0-② | 自动续约成功 | Apple `DID_RENEW` 后 `memberships.until` 顺延，`GET /v1/membership` 返回新 `until`，客户端自动刷新显示新日期，无重复扣费/重复交易/重复订阅入口 |
| P0-③ | 季度 ↔ 年度双向切换 | 当前为季度可切年度、当前为年度可切季度；升级立即生效、降级按 Apple 订阅组规则在当前周期结束后生效并以 `pendingProductId` 明示；生效后服务端 `tier`/`until` 与 UI 一致；同档无按钮 |
| P1 | 恢复购买全状态 | 成功→PLUS 并提示「会员已恢复。」；无可恢复→「没有可恢复的购买。」；暂不可用→后台确认重试并自动刷新；系统认证取消→静默回 FREE；重复点击禁用 |
| P1 | 异常兜底 | 503/网络/超时后台重试不阻塞页面；取消购买无状态变化无报错；支付失败可重试；400/409 停止重试并明确提示；杀进程/冷启动重放+权威刷新 |

### 1.2 不变量

- **服务端是权益唯一权威**：只有 `GET /v1/membership` 或 `POST /v1/membership/appstore` 返回的 `MembershipStatus` 能让 UI 进入 `PLUS`。StoreKit `verified` ≠ `PLUS`。
- **交易账本与归属校验沿用现有语义**：`appAccountToken` 正向匹配；`transactionId`/`originalTransactionId` 已绑其他地址 → 409 `membership_conflict`；家庭共享不在权益范围；Sandbox/Production 交易均入账并授予会员（`environment` 落库可审计）；`source != "ios"`（`web`/人工/NULL）保护更高 `until` 不被 iOS 账本下调。
- **订阅成功后绝不出现「订阅」按钮**：只要服务端缓存 `until > now`（`PLUS`）或流程处于 `PROCESSING`，不渲染任何普通购买 CTA；同档绝不出现可点切换/订阅按钮；`PLUS` 当前方案已识别时最多显示一个指向另一档的变更入口。
- **无重复下单**：UI 单飞锁 + `purchase` 入口同档守卫 + StoreKit 订阅组天然阻止重复订阅；任何时刻只允许一个用户发起流程。
- **到期只认具体日期时间**：主文案为本地化 `YYYY-MM-DD HH:mm`（含日期）；「还剩 N 分钟/小时/天」仅辅助，绝不作为主状态。
- **隐私/安全**：Apple ID、密码、系统认证页、交易 ID 不截图、不进日志/证据；`appAccountToken` 继续 `Zeroizing`/不落盘/不进日志；pending 文件只含交易 ID、`accountTag`（地址不可逆哈希）、时间戳，位于 `secure/` 0600，无 token。
- **不新增站外购买引导、不在 App 内取消订阅**（统一「管理订阅」跳 App Store）。

### 1.3 明确不做

- 不改变 `until = MAX(未撤销交易 expires_date)` 的核心会员判据与媒体门禁语义。
- 不新增服务端端点、不新增 core IPC 命令、不新增错误码；不改 `CONTRACT_VERSION = 9`。
- 不实现 Android Play Billing；共享 UI 状态机为后续复用设计，iOS 先落地。
- 不实现 StoreKit Testing 的 staging 交易后门/测试绕过（见 §10.5）。

---

## 2. 现有实现盘点与差距（按 P-1…P-10）

| 编号 | 现状（证据） | 本设计对应改造 |
|---|---|---|
| P-1 / D49 | `membershipPurchase.ts` 提交 503 后仅返回 `pendingConfirmation`；`CoreProvider` 的 pending drain 失败只重放 POST；`MembershipPage` 仍停在 FREE + 旧提示 | §7.4 `CONFIRMING` + GET 轮询；POST 重试与 GET 独立；GET active 立即 PLUS |
| P-2 / D50 | `MembershipPage.tsx` 在 `active` 时仍对选中方案（默认/同档）生成 `switchWithPrice`；`MembershipStatus` 无当前 `productId` | §4 加 `productId`；§7.2 当前方案不可点；PLUS 永不显示订阅按钮 |
| P-3 / D50 | `MembershipPage` 用 `Math.ceil(daysLeft)` 作为主状态值；`formatMembershipDate` 仅日期 | §7.5 本地日期时间 + 分钟/小时/天规则；到期定时器 |
| P-4 | `StoreKitBridge.swift` `restore` 将 `AppStore.sync()` 的所有错误映射为 `restore_failed`，取消也显示错误 | §5.4/§7.6 `PurchaseRestoreResult.cancelled?`；取消静默回 FREE |
| P-5 | 取消购买未单独验收 | §7.6 `purchase` 返回 `cancelled` 时不调服务端、无提示、无状态变化；验收矩阵单列 |
| P-6 | shell pending 回放固定 30/60/120/300；UI 另有 30/60/120/300；`MembershipStore` 刷新 60s/300s | §7.3 统一重试节奏与单一编排位置；移除重复冲突节奏 |
| P-7 | 沙盒压缩时间未入验收 | §9.5/§10.4 季度约 15 分钟自动续订验证方案 |
| P-8 | 无 `autoRenew`/方案字段；ASSN 对 `DID_CHANGE_RENEWAL_STATUS`/`PREF` 只记录；`fetchLatestSubscriptionTransaction` 忽略 `signedRenewalInfo` | §4/§5.2/§5.3 读取并持久化 autoRenew/pendingProductId |
| P-9 | 本地 StoreKit Testing 交易非 Apple 签名交易，staging 校验失败 | §9.2/§10 模拟器与真机职责边界；不设后门 |
| P-10 | 真机 StoreKit 价格随 storefront/账号变化（$149.99→$105.99 等） | §9.7 只显示 `Product.displayPrice`；验收记录实际值，不写死 |

现有证书/密钥、`app_account_tokens`、`app_store_transactions`、`app_store_notifications` 与 `memberships` 表均已存在（迁移 0016；`memberships` 见 0001）。

---

## 3. 订阅状态模型

### 3.1 服务端权威状态（`MembershipStatus` 解释）

- `active`：服务端 `until > now` 的显式布尔（读取时计算）；客户端 `PLUS` 以 `until > now` 本地零宽限判定，与媒体门禁一致。
- `until`：Unix 毫秒；`0` 表示无会员行。
- `tier`：`"quarterly" | "annual" | ""`（历史/人工/web 或未知时可能为空/其他，不猜方案）。
- `source`：审计字段（`ios`/`web` 等），不直接展示。
- `enforced?: boolean`：现有媒体门禁策略，语义不变。
- 新增只读字段（仅当 `active && source == "ios"` 且已知时出现，否则省略）：
  - `productId`：当前有效方案对应的 StoreKit product ID（`keel.membership.quarterly` / `keel.membership.annual`，或构建期覆盖值）。
  - `autoRenew`：自动续订是否开启（`true`=开，`false`=已关闭；未知/旧服务端省略，不得虚构）。
  - `pendingProductId`：已请求、将在下一续订周期生效的目标 product ID（仅在 `autoRenew !== false` 且与 `productId` 不同时出现）。

### 3.2 UI 状态机

`MembershipStore`（`packages/ui/src/membershipState.ts`）保存最后一次服务端快照；`CoreProvider` 持有同一份购买/恢复流程状态，会员页、付费墙、设置根行共享，不各自推导。

| 顶层状态 | 判定 | 页面表现 | 允许操作 |
|---|---|---|---|
| `CHECKING` | 无缓存且首次 GET 进行中 | 徽标/文案「正在检查会员状态…」 | 无购买/恢复（等待或重试） |
| `CHECK_FAILED` | 无缓存且首次 GET 失败/退避中 | 错误 + 重试 | 仅重试 |
| `FREE` | 有缓存 `until <= now`（或无会员行）且无活跃流程 | 两档方案 + 唯一「订阅 — 价格」+ 恢复购买 | 订阅、恢复（单飞） |
| `PROCESSING` | 本地流程状态存在，或 shell/pending 有未确认交易且 GET 未 active | 徽标 `PROCESSING`/处理中；**隐藏/禁用方案选择、购买与同档 CTA、禁用恢复**；显示正向等待说明；`CONFIRMING` 可提供「查询状态」 | 仅等待、查询 GET；除系统取消外不可再次下单 |
| `PLUS` | 缓存 `until > now` | 当前方案、具体到期日期时间、自动续订状态（若已知）、管理订阅；仅非当前且无 pending 时显示一个切换方案入口 | 管理订阅、切换方案（单飞）、恢复仅在 FREE/需要时 |
| `EXPIRED`（归并 `FREE`） | 曾经 active，当前 `until <= now` 且刷新后仍 inactive | 同 `FREE`；可重新订阅/恢复 | 订阅、恢复 |
| `PLUS + 计划待生效` | `PLUS` 且 `pendingProductId` 存在 | 当前方案 + 「将于 <具体到期时间> 切换到 <目标方案>」；禁止对同一目标再次切换 | 管理订阅；等待 Apple 下周期生效 |

`PROCESSING` 子状态：

| 子状态 | 触发 | 恢复方式 |
|---|---|---|
| `PURCHASING` | 用户点订阅/切换，StoreKit 系统页展示/等待结果 | 返回 `purchased` → `CONFIRMING`；`pending` → `AWAITING_APPROVAL`；`cancelled` → 回原状态；失败 → 回原状态+错误 |
| `AWAITING_APPROVAL` | `PurchaseResult.pending`（Ask to Buy） | `Transaction.updates`/pending drain 提交易 → `CONFIRMING`/`PLUS`；回前台/查询触发 GET |
| `RESTORING` | `AppStore.sync()`/系统认证进行中 | 成功提取交易 → `CONFIRMING`/`PLUS`/无购买；取消 → 静默回 FREE；失败 → 错误 |
| `CONFIRMING` | 已有已验证交易但 POST 未成功/重试中，或等待 GET active；包括冷启动发现 pending | 后台 POST 重放 + GET 轮询；首购/恢复 GET active → `PLUS`（后台继续 POST 直到账本一致）；switch 仅目标达成（升级 `productId===target` / 降级 `pendingProductId===target`）才完成，旧方案 active 仅更新快照并保持同步态；永久失败 → 清除该交易、错误提示并按 GET 结果回 FREE/当前状态 |

状态转换规则（关键）：

- `FREE → PURCHASING` 前校验：非 `processing`、非同档 active；`purchase` 前先确保有 `appAccountToken`（幂等签发）与已加载产品价格。
- `PURCHASING → CONFIRMING`：拿到 verified 交易即进入；POST 瞬间成功且返回 `active=true` → 直接 `PLUS`（同时后续 GET 更新）；POST 可重试失败 → 保持 `CONFIRMING`，不落回 FREE，不显示购买 CTA。
- `CONFIRMING → PLUS`：任一权威结果 active（POST 返回或任意 GET 返回 `until > now`，包括 Apple ASSN 先到）；**首购/恢复立即**应用状态、停止快速轮询、保留后台 POST 重放至成功/永久失败；**switch 仅当目标达成（`productId===target` 或 `pendingProductId===target`）才完成**，旧方案 active 保持流程锁与快速轮询；若后续 POST 永久失败且 GET 仍 active，保留 PLUS（权威），仅不再显示待确认提示（或记录非阻塞错误）；若 GET 仍 inactive 且全部 pending 永久失败 → 清除并回 FREE + 错误文案。
- `PLUS → PROCESSING(PURCHASING)`：仅异档切换，且 `pendingProductId` 不存在、当前档已知；当前档被禁止发起 `purchase`（双重守卫）。
- `PLUS → PLUS(计划待生效)`：POST/GET 返回 `tier`/`productId` 仍为当前档且 `pendingProductId = 目标档`。
- `PLUS → PLUS(新档)`：服务端 `productId` 变为目标（升级立即或降级续订生效后），清 pending。
- `PLUS → FREE`：到期/退款/撤销后 GET/到期定时器确认 `until <= now`；已收消息与媒体不删。
- 任意 → `CHECKING`：账号切换/登出清理 store（epoch 丢弃在途响应），不把旧地址的 pending/错误带到新地址。

### 3.3 防呆不变量（UI 渲染硬规则）

1. `active`（`until > now`）时**永不渲染「订阅」按钮**；`PROCESSING` 时也不渲染。
2. 当前方案卡（`tier` 对应，或 `productId === plan.productId`）显示 `Current plan` 标签且不可点击/无购买动作；即使 `tier` 为空，active 也绝不显示订阅按钮，只显示中性说明（不猜方案）。
3. **受保护来源（B6）只读**：`source !== "ios"` 或 `productId` 缺失时，不显示 StoreKit 订阅/异档切换/恢复购买/「管理订阅（App Store）」CTA；只显示当前方案（若 `tier` 已知）+ 具体到期时间。StoreKit 切换/管理入口必须同时满足 `active && source === "ios" && typeof productId === "string" && productId !== "" && tier/productId 已知`（服务端对 `source != "ios"` 省略 `productId` 与之对应，web/manual 行在 iOS 上不得引导再买一份）。
4. 异档入口仅在：满足上述 StoreKit 可管理条件 + 另一档产品已加载 + 无 `pendingProductId` + 无活跃流程时出现，且只出现一个。
5. `pendingProductId` 存在时，不显示针对同一目标档的切换按钮；显示「将于 `<until 本地时间>` 切换到 `<目标方案>`」。
6. `autoRenew === false` 显示「已取消自动续订，有效期至 `<具体时间>`」；`autoRenew` 缺失/未知时**不显示任何续订状态 pill，不显示「到期后自动续订」**（避免用户已关闭续订时被误导），仅显示方案 + 具体到期时间 + 管理入口（若 StoreKit 可管理）+ 底部通用说明「续订与取消由 App Store 管理」。
7. `purchaseMembershipPlan`/调用入口自身拒绝同档（即使 UI 被绕过），单飞锁拒绝重入；切换流程复用同一单飞。**本地缓存 `until <= now` 时购买前必须 pre-GET 对账**：GET 成功返回 inactive 才可购买；pre-GET 失败/超时按 fail-closed 禁用购买并提示重试/离线，绝不仅仅凭过期缓存或旧 active 缓存放行购买。

---

## 4. 契约扩展（加性、向后兼容）

### 4.1 共享 DTO（TS/Rust 同步）

`packages/contracts/src/membership.ts` 与 `crates/keel-session/src/messaging/membership.rs`：

```ts
export interface MembershipStatus {
  active: boolean;
  until: number;
  tier: string;
  source: string;
  enforced?: boolean;
  /** Active iOS StoreKit product id; omitted when inactive/unknown/non-iOS. */
  productId?: string;
  /** true=auto-renew on, false=off; omitted when unknown/non-iOS/inactive. */
  autoRenew?: boolean;
  /** Target product id scheduled for next renewal; omitted unless active,
   *  autoRenew !== false, known, and different from productId. */
  pendingProductId?: string;
}
```

Rust 对应：

```rust
#[serde(default, skip_serializing_if = "Option::is_none")]
pub product_id: Option<String>,
#[serde(default, skip_serializing_if = "Option::is_none")]
pub auto_renew: Option<bool>,
#[serde(default, skip_serializing_if = "Option::is_none")]
pub pending_product_id: Option<String>,
```

- 旧服务端/旧客户端容忍：字段缺失即未知；TS 不要求 `productId` 必填；Rust serde `default`；`contract_dump`/`check:contracts` 不新增命令/错误/事件，**`CONTRACT_VERSION` 保持 9**（与既有加性 DTO 字段先例一致）。
- 同步更新 `docs/contract/ipc-matrix.md` 中 `MembershipStatus` 行（3 个可选字段与省略语义）；不修改已冻结的 `docs/contract/push-v1-draft.md`。
- 新增字段不含 token、地址、交易 ID 等敏感信息；`Debug` 无额外泄露。

### 4.2 平台适配器（iOS 壳层，不改 core `COMMANDS` 60 条账本）

- `PurchaseRestoreResult` 增加可选字段：

```ts
export interface PurchaseRestoreResult {
  transactionIds: string[];
  originalTransactionIds: string[];
  /** true when the user cancelled the App Store authentication/sync sheet. */
  cancelled?: boolean;
}
```

- pending 只读摘要与壳本地上下文（供首屏 hydrate / 杀进程恢复 `CONFIRMING`，**不返回交易 ID/地址/token**）：

```ts
export type PendingMembershipKind = "purchase" | "restore" | "switch";

/** Local-only metadata passed with submit; never forwarded to the server. */
export interface PendingMembershipContext {
  kind: PendingMembershipKind;
  /** Target StoreKit product id for purchase/switch (allowlisted, non-sensitive). */
  productId?: string;
  fromEntitlement?: "free" | "plus";
}

export interface PendingMembershipSummary {
  pending: boolean;
  count: number;
  kind?: PendingMembershipKind;
  productId?: string;
  fromEntitlement?: "free" | "plus";
  startedAt?: number;
  /** Remaining minimum wait before the next replay (from Retry-After/429). */
  retryAfterMs?: number;
}

// PurchaseAdapter 新增可选方法（取代早期草案的 hasPendingConfirmation?）
pendingMembership?(): Promise<PendingMembershipSummary>;
```

- `MembershipServer.membershipSubmitAppstore?(request, context?: PendingMembershipContext)`（同步 `packages/ui/src/types.ts` / `client/ios/src/core.ts`）；`context` 仅 iOS 壳本地写入 pending 条目，**不进入服务端请求体**：kernel 仍只转发 `transactionId|originalTransactionId`，服务端 `assertOnlyKeys` 不变；Android 与现有单参实现忽略该参数。
- iOS shell 新增配套 platform-only Tauri 命令 `purchases_pending_membership`（非 core `membership_*` 命令，延续 `purchases_*` 平台命令族），只读 `pending-membership.json` 中与当前账号匹配的摘要：不消费、不删除记录、不暴露 transactionId/originalTransactionId；同步扩展 `client/ios/src/purchases.ts` 与 `packages/contracts/src/platform.ts` 类型说明。旧 `hasPendingConfirmation` 提案由本方法取代。**多条目选择规则**：`count` 为当前已登录账号匹配条目数；`kind/productId/fromEntitlement/startedAt` 取 `startedAt` 最早的匹配条目（同 `startedAt` 按 `switch > restore > purchase`，内部再按确定性键排序但不暴露 ID）；`retryAfterMs` 为所有匹配条目剩余等待的最小值（已到期或无需等待则为 0，不返回原始持久化值），仅用于 UI 提示与首屏判断。
- **B 项错误契约决策（不扩 ErrorCode）**：不新增 `ErrorCode`/`ALL_ERROR_CODES`/`ERROR_CODES` 变体，不修改 `crates/keel-contracts/src/error.rs`、`packages/contracts/src/errors.ts` 与 `map_bridge_error_code` 的枚举映射；取消不是错误（购买用现有 `PurchaseResult.cancelled`，恢复用 `PurchaseRestoreResult.cancelled?`）；支付失败/恢复失败由共享 UI 按调用阶段映射本地化文案（新增 `purchaseFailed` 等文案键），底层错误码保持 `INTERNAL`/`NETWORK`/`APPSTORE_UNAVAILABLE` 等既有语义。`429 RATE_LIMITED` + `retryAfterMs` 已是既有契约（Rust `ErrorCode::RateLimited`、TS `"RATE_LIMITED"`、`CommandError.retryAfterMs`），无需新增；共享 UI 必须保留并消费错误对象上的 `retryAfterMs`，不能只取 `code` 后丢弃。
- 现有 `membership_status` / `membership_app_account_token` / `membership_submit_appstore` 命令名、服务端入参、错误码、鉴权完全不变；`membership_submit_appstore` 仅 Tauri 壳命令增加可选 `context` 本地参数（不转发），core 命令账本与 `CONTRACT_VERSION` 保持 9；`purchases_*` 现有命令形态不变（`purchases_restore` 响应加可选 `cancelled`，新增只读 `purchases_pending_membership`）。
- `GET/POST` 服务端 wire 也按可选字段扩展，错误体与状态码不变：400 `invalid_transaction`/`invalid_request`、401、403、409 `membership_conflict`、429 `rate_limited`（`retryAfterMs` + `Retry-After`）、503 `appstore_unavailable`（`Retry-After: 60`，kernel 转 `retryAfterMs`）。

---

## 5. 服务端设计（写域：`server/`）

### 5.1 D1 迁移 `0018_membership_details.sql`

纯加性变更（**不承诺可重复执行**：SQLite `ALTER TABLE ADD COLUMN` 不能幂等重跑；测试覆盖新库全量迁移与 `0017→0018` 升级一次）：

```sql
-- 当前方案元数据（memberships 每地址一行）
ALTER TABLE memberships ADD COLUMN product_id TEXT;
ALTER TABLE memberships ADD COLUMN subscription_original_id TEXT;

-- 交易账本增加生效门禁；旧行默认 1/0 保持原行为
ALTER TABLE app_store_transactions ADD COLUMN effective INTEGER NOT NULL DEFAULT 1 CHECK (effective IN (0, 1));
ALTER TABLE app_store_transactions ADD COLUMN is_upgraded INTEGER NOT NULL DEFAULT 0 CHECK (is_upgraded IN (0, 1));
CREATE INDEX IF NOT EXISTS idx_app_store_transactions_address_effective
  ON app_store_transactions(address, effective, is_upgraded);

-- 续订元数据按原交易链独立存储（乱序先到不丢；旧链不影响新链）
CREATE TABLE IF NOT EXISTS app_store_renewal_state (
  original_transaction_id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  auto_renew INTEGER CHECK (auto_renew IN (0, 1)),
  auto_renew_signed_date INTEGER,
  auto_renew_product_id TEXT,
  auto_renew_product_signed_date INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_store_renewal_state_address
  ON app_store_renewal_state(address);

-- 既有 iOS 行由 tier 回填 product_id（服务端规范默认 ID；env 覆盖 ID 需保证服务端映射一致）
UPDATE memberships
   SET product_id = CASE tier
     WHEN 'quarterly' THEN 'keel.membership.quarterly'
     WHEN 'annual' THEN 'keel.membership.annual'
     ELSE NULL END
 WHERE source = 'ios' AND product_id IS NULL;
```

- 迁移编号接在 `0017_push_tokens.sql` 后；不改 0001/0016；账号删除 worker 除现有 `memberships`/`app_store_transactions`/`app_account_tokens` 外，**Task S 同步补删 `app_store_renewal_state WHERE address = ?`**，并补账号删除测试。
- `memberships` 仍每地址一行，`until`/`tier`/`source` 语义不变；`app_store_transactions` 旧行默认 `effective=1/is_upgraded=0`。`app_store_renewal_state` 只存商品元数据/布尔/时间戳，无 token/地址之外敏感信息。

### 5.2 交易落账、生效门禁与当前方案选择（`membership.ts`）

- **生效账本视图（B1）**：`until`、`ledgerTier` 与任何“当前有效交易”查询统一过滤 `effective = 1 AND is_upgraded = 0 AND revocation_date IS NULL`；`until = MAX(expires_date)`、`tier = membershipTierForProduct(当前有效交易.product_id)`，保护 `source != "ios"` 更高 `until` 的既有分支不变。
  - 未生效的降级预交易**不得进入 active ledger 视图**：可写入 `app_store_transactions` 审计/幂等行但必须 `effective = 0`；唯一确定当前有效交易后才写入/提升 `effective = 1`（`effective` 只增不减：旧快照可重复提交 1，不得把已判定有效行降回 0）。
  - `is_upgraded` 为 1 的旧交易不参与 active ledger 视图（只保留审计/归属校验）；`is_upgraded` 粘性置 1（旧快照不回退 0）。
  - 歧义/无法确定提交交易是否当前生效时（多候选、未来生效、降级预交易）：**保持当前方案/`until`/`tier` 不变**，账本行 `effective=0`，只持久化确定的续订元数据；等 ASSN 生效事件或后续无歧义快照再提升。
- **`applyAppStoreTransaction` 签名兼容**：现有第五参数展开为
  `options: { clearRevocation?: boolean; effective?: boolean; isUpgraded?: boolean } = {}`；
  `clearRevocation` 保留只增不减撤销位与 `REFUND_REVERSED` 清撤销语义；`effective` 缺省 `true`、`isUpgraded` 缺省 `false`，因此无新选项的旧调用/旧测试行为不变。UPSERT 中 `effective = CASE WHEN excluded.effective = 1 THEN 1 ELSE app_store_transactions.effective END`，`is_upgraded` 同理粘性；`address` 归属保护 `WHERE app_store_transactions.address = excluded.address` 不变。
- **当前方案与 `membership` 更新**：仅当有效账本视图变化时更新 `memberships.until/tier/source`；有效交易来自新的 `originalTransactionId` 链时同时把 `memberships.subscription_original_id` 设为该链（与账本/memberships 写入同批）；`effective=0` 的预交易不更新 `subscription_original_id`、`product_id`、`until`、`tier`。
- **续订元数据（B3）**：独立表 `app_store_renewal_state` 按 `original_transaction_id` 主键保存；`updateRenewalState(env,address,originalTransactionId,meta)` 校验该链未绑定其他 address，字段级单调 `signedDate`：
  - `auto_renew` 仅在 `autoRenewSignedDate >= auto_renew_signed_date` 时写；
  - `auto_renew_product_id` 仅在 `ProductSignedDate >= auto_renew_product_signed_date` 且 allowlist 内时写；**`auto_renew=0` 时仍保留最新目标商品**（供重新开启后再显示），仅 read 在 false 时省略 `pendingProductId`；
  - 元数据可独立于 membership 行/账本到达并先落表，后续事务生效时通过 `memberships.subscription_original_id` 关联读取；旧链事件只写旧链行，不影响新链；`signedDate` 缺失时**不写入**（ASSN 元数据事件可用通知外层 `signedDate` fallback，状态快照不可）。
- **`readMembership`**：读取 `memberships` 的 `until,tier,source,product_id,subscription_original_id`；仅当 `active && source === "ios"` 且已知时返回可选字段：`productId = product_id`；按 `subscription_original_id = original_transaction_id AND address = ?` 读 `app_store_renewal_state`：`autoRenew` 有值才返回；`pendingProductId = auto_renew_product_id` 仅当 `auto_renew !== 0`、非空、`!== product_id`。受保护/非 iOS/无行/旧行无字段一律省略可选字段；无会员行仍返回 `{active:false, until:0, tier:"", source:""}`（+ 平台 `enforced` 时附 `enforced`）；精确形状测试同步更新。

### 5.3 Apple API 读取扩展（`appstore-api.ts`）

- 现有 `normalizeTransaction`、host fallback、JWT、超时/503/400 分类保持不变；`AppStoreTransaction` 增加可选 `isUpgraded?: boolean`，`normalizeTransaction` 解析 payload 的 `isUpgraded === true`（缺省 false）。
- 新增/重构订阅状态读取（**`AppStoreLookup.fetchSubscriptionStatus` 设为必选**；更新 `server/test/membership-routes.test.ts:53-60` 等全部注入 lookup 为确定性内存桩，禁止测试意外访问真实 Apple API；`DEFAULT_LOOKUP` 提供真实实现）：

```ts
export interface AppStoreRenewalInfo {
  autoRenew: boolean | null;          // autoRenewStatus: 1/0，缺省 null
  autoRenewProductId: string | null;  // 仅 allowlist 内 product id
  originalTransactionId: string | null;
  signedDate: number | null;          // 必须显式来自 renewalInfo；快照缺失时不得用服务器 now 代替
}
export interface AppStoreSubscriptionSnapshot {
  originalTransactionId: string;
  /** 同一链、归属通过、唯一当前有效交易；无/歧义时为 null。 */
  activeTransaction: AppStoreTransaction | null;
  /** 同链最新交易（按 expires_date DESC, purchase_date DESC, transaction_id DESC），
   *  仅用于无 active 时的恢复/历史回退。 */
  latestTransaction: AppStoreTransaction | null;
  /** 多个有效候选/多链冲突时为 true：调用方失败关闭（503），不做方案/until 猜测。 */
  ambiguous: boolean;
  renewal: AppStoreRenewalInfo | null;
}
```

- `fetchSubscriptionStatus(env, originalTransactionId, address, now, fetchImpl)`：调用 `GET /inApps/v1/subscriptions/{id}`，解析 `data[].lastTransactions[]` 每项 `signedTransactionInfo`/`signedRenewalInfo`，按以下规则（B2）。函数必须接收当前用户 `address`（或等价归属校验回调；也可在 `membership.ts` 完成 token→address 归属过滤后再判定 active/歧义/503），确保下列第 3 条归属校验可落地：
  1. **同一原交易链**：只保留 `transaction.originalTransactionId === 请求 originalTransactionId` 的条目；`renewal.originalTransactionId` 与请求不一致/缺失则丢弃该 renewal（不用于元数据）；不跨链合并交易或 renewal。
  2. **解析与产品 allowlist**：每笔交易经 `normalizeTransaction` 同规则校验 bundleId/environment/非 FAMILY_SHARED/allowlist productId；非法条目忽略该候选（若提交交易本身非法 → 400）。解析 `isUpgraded`。
  3. **归属校验**：对将作为 `activeTransaction` / `latestTransaction` / 提交交易的候选调用与 `assertOwnership` 等价的 token→address 校验；`appAccountToken` 不匹配当前地址/绑定其他地址的候选不得作为当前方案（提交交易冲突 → 409）。不把他人链当 meta。
  4. **有效候选**：同链 + 归属通过 + `revocationDate === null` + `isUpgraded !== true` + `expiresDate != null && expiresDate > now` + `purchaseDate != null && purchaseDate <= now`（排除未来降级/预交易与旧升级交易）。
  5. **选择**：恰好 1 个 → `activeTransaction`；**>1 或多链歧义 → `ambiguous = true`，POST 返回 503 `appstore_unavailable`（可重试、不写半套），不做当前方案/until/tier 更新**；0 个 → `activeTransaction=null`，`latestTransaction` 取同链归属通过的最新交易（按 `expires_date DESC, purchase_date DESC, transaction_id DESC`）保留过期恢复语义。
  6. **renewal**：仅取 active 条目（无 active 时可取唯一无歧义同链条目）的 `signedRenewalInfo`；`signedDate` 必须为显式数值，缺失时快照 renewal 置 null/不写元数据（**不能用服务器 `now` 代替单调守卫**）。
- **降级安全与 B1 门禁**：`POST /v1/membership/appstore` 无论 `transactionId` 还是 `originalTransactionId` 路径，校验交易后都读取订阅状态：
  - `transactionId` 路径：`fetchTransaction(id)` 必选并校验与状态快照同链；随后 `fetchSubscriptionStatus(transaction.originalTransactionId)` 必选（503 时整体 503，不写半套）。
  - `originalTransactionId` 路径：直接 `fetchSubscriptionStatus(id)`；无 active 时用 `latestTransaction`（历史/过期恢复）。
  - 选定 `selected = activeTransaction ?? latestTransaction`；对提交交易 T 计算 `effective`：`T.transactionId === activeTransaction?.transactionId` → true；否则仅当 `T` 是已过期/已撤销历史交易（`expiresDate <= now` 且 `purchaseDate <= now`）才按**非生效历史行**记 `effective=1`（不会延长 active until，受 `revocation/is_upgraded` 过滤）；**任何 `expiresDate > now` 但非 `activeTransaction` 的交易（典型降级预交易/未来交易）必须以 `effective=0` 落账或只持久化 pending，绝不进入 active ledger 视图**。
  - 当前方案 `productId`/`tier` 仅由 `activeTransaction` 或后续 ASSN 生效事件决定；降级预交易只更新 `pendingProductId` 与账本 `effective=0` 行，当前 `until`/`tier`/`product_id` 不变。后续生效（ASSN `DID_RENEW`/生效事件或新的无歧义快照成为 `activeTransaction`）才提升 `effective=1` 并切当前方案。
  - 真实 Apple 降级/升级响应字段与通知序列以沙盒探针为准（§10.4 门禁）：探针确认 `lastTransactions` 的链过滤、`isUpgraded`、降级预交易 `productId/expiresDate/purchaseDate/status` 与 `DID_CHANGE_RENEWAL_PREF` 通知形态，并把结果固化进测试；探针确认前保守门禁（歧义 503、非当前交易 effective=0）不得放宽。

### 5.4 ASSN V2 处理（`appstore-notifications.ts`）

- 验签、幂等（`notification_id` 主键）、`signedDate` 窗口、bundle/appAppleId 校验、orphaned、失败重试、180 天清理保持不变。
- 解析 `data.signedRenewalInfo`（若存在）：仅解 payload（外层已验签），提取 `autoRenewStatus`（1→true/0→false）、`autoRenewProductId`（allowlist 校验）、`originalTransactionId`、`signedDate`（缺失时仅通知外层 `signedDate` 可 fallback）；保存 `renewal` 与 `subtype` 于 `ParsedNotification`。**`ParsedNotification.originalTransactionId = transaction?.originalTransactionId ?? renewal?.originalTransactionId`**（修复无交易载荷元数据事件原交易号为空导致 orphaned/stale 失效），`transactionId = transaction?.transactionId ?? null`。
- 地址/归属解析（B3）：
  - 优先 `transaction.appAccountToken` → `app_account_tokens` → `accounts`；无交易载荷时用 `originalTransactionId` 查 `app_store_transactions`（含 `effective=0` 行/历史行）→ address → `accounts`；两者都存在时必须指向同一地址，冲突 → `orphaned`/忽略，不写元数据。
  - 元数据只允许写入该 `originalTransactionId` 所属地址的 `app_store_renewal_state` 行；`updateRenewalState` 校验 address 绑定，不覆盖他人行。
  - 元数据事件先于会员行/交易行到达但能从通知交易 token 解析出地址且账号存在时，照常写入 `app_store_renewal_state`（不静默丢失）；之后事务生效通过 `memberships.subscription_original_id` 关联即生效。无法解析地址/账号已删 → `orphaned`。
- 事件分类与升级修正：
  - **权益/账本事件**（现有 `APPLY_TYPES`：SUBSCRIBED、DID_RENEW、OFFER_REDEEMED、ONE_TIME_CHARGE、REFUND、REVOKE、EXPIRED、RENEWAL_EXTENDED、REFUND_REVERSED）：`applyAppStoreTransaction(..., effective=true)`（历史过期/退款行由 active 查询过滤；DID_RENEW 新交易提升 `effective=1`、更新 `subscription_original_id`/`product_id`/`until`）+ 若带合法 renewal info 一并写 `app_store_renewal_state`。
  - **续订元数据事件（`RENEWAL_META_TYPES`）**：`DID_CHANGE_RENEWAL_STATUS`（autoRenew 开关；`signedRenewalInfo.autoRenewStatus` 优先，缺失时按 subtype `AUTO_RENEW_ENABLED`/`AUTO_RENEW_DISABLED` 映射；若 renewal 同时带 `autoRenewProductId` 也按字段级 signedDate 更新）；`DID_CHANGE_RENEWAL_PREF`。
  - **`DID_CHANGE_RENEWAL_PREF` 不能一律当纯元数据**：subtype `UPGRADE` 可能立即生效且可能携带新交易（用户在 App Store「管理订阅」升级时没有 App POST，GET 不调 Apple）；`UPGRADE` 且带合法交易载荷 → 按权益事件 `effective=true` 落账并更新当前方案（若交易为未来/非当前则按生效门禁 `effective=0`）；`DOWNGRADE`/无交易载荷/未知 subtype → 仅更新 `pending_product_id` 元数据（如带交易且 `expiresDate > now` 非当前，记 `effective=0` 审计行），绝不提前切当前 `tier/product_id`。实际 subtype 与通知序列以沙盒探针确认后固化（探针前：仅 `UPGRADE` 可尝试生效，其余保守只更新元数据）。
  - `DID_FAIL_TO_RENEW`、`GRACE_PERIOD`、`PRICE_INCREASE` 等继续只记录（`processed`），不提前降级/不缩短 `until`；`EXPIRED`/REFUND/REVOKE 仍按有效账本重算。
- 链隔离与乱序：
  - `app_store_renewal_state` 以 `original_transaction_id` 主键天然隔离新旧链；`memberships.subscription_original_id` 只指向当前生效链，旧链延迟事件只更新旧链行，永不覆盖新链；新链生效时 `subscription_original_id` 与账本同批更新。
  - 字段级单调：`auto_renew` 用 `auto_renew_signed_date`，`auto_renew_product_id` 用 `auto_renew_product_signed_date`；严格 `signedDate >= 对应时间戳` 才写，`signedDate` 缺失不写（ASSN 外层 fallback）。旧事件标记 `processed` + `error='stale-renewal'` 不覆盖新值。
  - `auto_renew=false` 时仍保留最新 `auto_renew_product_id`；read 在 `autoRenew=false` 时省略 `pendingProductId`，之后重新开启 `autoRenew=true` 时若与当前方案不同则自动恢复展示待切换目标（不丢目标）。
  - 同一事件既有交易又带续订信息时，交易与元数据在同一批内写；`notification_id` 重放保持幂等。

### 5.5 端点行为（保持路径/鉴权/错误体不变）

- `GET /v1/membership`：`handleGetMembership` 读取扩展字段并返回；`cache-control: no-store`；仍需 access token；不调用 Apple API（避免额外延迟/成本），续订状态由 ASSN/POST 更新。**刷新延迟**：用户取消自动续订/切换后若 ASSN 尚未到达，GET 可能短暂返回旧 `autoRenew`，客户端不虚构，前台/页面刷新/下次 ASSN 后更新；验收允许短暂最终一致（可在查询后等待事件）。
- `POST /v1/membership/appstore`：按 §5.3 校验并落库，返回扩展 `MembershipStatus`；限流仍 `MEMBERSHIP_VERIFY_RATE_LIMIT=10/min`（按地址）；503 `appstore_unavailable`（现有 `Retry-After: 60` 头保持不变，**客户端采纳为最小重试间隔**，见 §7.5）、400 `invalid_transaction`、409 `membership_conflict` 不变；429 `rate_limited` 继续带 `retryAfterMs` + `Retry-After`。不新增/不修改 `ErrorCode` 或错误体字段。
- `POST /v1/membership/app-account-token`：不变。
- `POST /v1/webhooks/appstore`：不变，内部按 §5.4 扩展解析/应用；Apple 生产/沙盒通知 URL 分别配置，`environment` 校验后入账。
- 无需新增 `GET /v1/membership?refresh=1` 或新端点。

---

## 6. 方案切换与订阅组规则

### 6.1 商品/方案映射（单一真源）

| 方案 | StoreKit product ID | `tier` | 本地 `Keel.storekit` 组/级 | 服务端 allowlist |
|---|---|---|---|---|
| 季度 | `keel.membership.quarterly` | `quarterly` | Group `2061734001`，groupNumber 1 | `MEMBERSHIP_PRODUCTS` |
| 年度 | `keel.membership.annual` | `annual` | Group `2061734001`，groupNumber 2 | `MEMBERSHIP_PRODUCTS` |

- 服务端 `MEMBERSHIP_PRODUCTS`、共享 `MEMBERSHIP_PRODUCT_IDS`、`membershipConfig.ts`、`purchases.rs` 默认值保持一致（已有）；构建期 env 覆盖只改 ID，不改 tier 语义。
- **发布前门禁**：确认 App Store Connect 中两商品在同一订阅组，且等级为年度高于季度（与本地 `groupNumber` 一致）；若 ASC 实际相反，先修 ASC 或按实际配置对调升级/降级文案与预期，不能仅改 UI 文案。

### 6.2 升降级语义（以 Apple 实际为准）

| 方向 | Apple 订阅组语义 | StoreKit/客户端 | 服务端/账本 | UI 文案/表现 |
|---|---|---|---|---|
| 季度 → 年度 | 升级（年度为高等级）：立即生效并按比例折算（具体由 Apple 确认页/地区规则决定） | `product.purchase(annual)`；返回 verified 交易 → `CONFIRMING`；若 `Transaction.updates`/unfinished 稍后到达走 drain | POST/订阅状态确认新交易为当前有效 → `product_id`/`tier` 变 annual，`until` 为新到期；清 pending | 成功后直接 `PLUS · 年度` + 新到期时间；无「订阅」按钮；若 Apple 未立即生效（异常/配置歧义），按 `pendingProductId` 显示待到下一周期 |
| 年度 → 季度 | 降级：当前周期结束后的下一续订周期生效；期间保持年度权益 | `product.purchase(quarterly)`；系统确认页说明变更；成功返回/updates → `CONFIRMING` | 状态查询/ASSN `DID_CHANGE_RENEWAL_PREF` → `pending_product_id=quarterly`；当前 `product_id` 仍 annual、`until` 不变；续订实际切到季度的事件/交易成为有效后 → `product_id=quarterly`、`tier=quarterly`、`until` 延至季度周期末，清 pending | 显示「将于 `<until 具体时间>` 切换到季度」；不显示同目标按钮；到期续订后刷新为 `PLUS · 季度` |
| 同档 | 禁止 | UI 不可点；`purchaseMembershipPlan` 拒绝 | 服务端幂等/归属保护（不产生新权益） | 当前方案卡 `Current plan`，绝不出现「订阅」CTA |
| 到期/退款/撤销 | 到期或撤销后失去权益 | GET 返回 inactive → `FREE`；可重新订阅/恢复 | `EXPIRED`/`REFUND`/`REVOKE` 重算 `until`，可选字段省略 | 回 FREE 显示方案与订阅按钮（此时重新订阅是合法的，不违反「订阅成功后」） |

- **字体/文案**：升级/降级说明由共享 i18n 提供，描述「由 App Store 处理；升级可能立即生效并按比例折算；降级在当前周期结束后生效；以 App Store 确认页为准」；实际生效时间以服务端 `tier`/`pendingProductId` 为准，绝不承诺精确折算金额。当前档未知（`tier` 为空）：不显示任何切换/订阅 CTA，仅显示管理订阅。
- **fallback（服务端字段缺失，2026-12-25 已退役）**：共享 UI 不再保留本地 `pendingPlanChange` fallback；待生效只由服务端 `pendingProductId` 驱动（旧 `keel.membership.pendingPlanChange:*` 键仅按地址清理、不读取、不阻断购买；无本地 TTL 或重启保留）。**契约命名以本设计 §4.1 为准：使用 `productId?`/`autoRenew?`/`pendingProductId?`，不新增 `pendingTier`/`effectiveAt` 字段**（高保真 §9.2-D 的 `pendingTier` 由 `pendingProductId` 映射，`effectiveAt` 由当前 `until` 推导；如需独立生效时刻，后续另行加性扩展）。

---

## 7. 客户端设计与流程

### 7.1 职责边界（单一属主）

| 层 | 职责 | 不负责 |
|---|---|---|
| 共享 UI (`packages/ui`) | 唯一状态机与编排：`MembershipStore`（服务端快照）、流程状态（`PROCESSING` 子状态）、单飞锁、`purchase`/`restore`/pending drain、GET 刷新触发与轮询定时器、重试提示、i18n、展示防呆；首屏先 hydrate `pendingMembership` 再决定渲染；保留并消费 `retryAfterMs` | 不直接调 StoreKit；不判权益；不持久化交易 ID 到普通存储 |
| iOS 壳 (`client/ios`) | StoreKit 2 桥（products/purchase/restore/pending/finish/manage）；`pending-membership.json` v1 持久化/迁移（accountTag、context、retryAfterMs、lastAttemptAt）；POST 重试回放循环与退避（含 Retry-After 下限）；只读 `purchases_pending_membership` 摘要；`core.rs` 前台/门开（已有 `request_replay`）/解锁事件驱动重放；`cancelled` 恢复语义 | 不做 UI 决策；不本地判会员；不把 token/交易 ID/完整地址写日志或摘要 |
| 内核 (`keel-session`) | 转发 `membership_*` 命令到服务端（`authorized_json`、Bearer、401 刷新、错误映射）；解析扩展 `MembershipStatus`；不缓存权益 | 不本地推导 membership |
| 服务端 | 权益权威、账本/归属、Apple API/ASSN、autoRenew/pending 元数据、限流 | 不保存客户端 UI 状态/不依赖客户端断言 |

### 7.2 购买流程（首次订阅 / 切换）

1. UI 入口（`MembershipPage` / `MembershipPaywall`）：仅当 `FREE` 或 `PLUS` 异档且无流程时允许点击；点击立即设置单飞锁并进入 `PURCHASING`（同步 ref 锁防止双击）。**本地缓存 `until <= now` 时先做 pre-GET 对账**：GET 返回 inactive 才允许进入购买；pre-GET 失败/超时按 fail-closed 禁用购买并提示离线/重试，不凭过期缓存直接购买；`PLUS` 缓存仍 active 时也先做 pre-GET 确认当前方案/未变更。
2. 取 `appAccountToken`（`membership_app_account_token` 幂等；服务不可用/失败提示错误留在原状态）。
3. 调 `platform.purchases.purchase(productId, token)`：
   - `cancelled`：回原状态（FREE/PLUS），**无错误、无 toast**，不调服务端、不写 pending。
   - `pending`：进入 `AWAITING_APPROVAL`，禁用再次购买/恢复；等待 `Transaction.updates`/pending drain 或回前台/查询 GET。
   - `purchased`：进入 `CONFIRMING`；保存当前流程上下文（`kind=purchase/switch`、目标 `productId`、`fromEntitlement`）但**不信任本地交易即权益**；**StoreKit verified 到手即启动 GET 快轮询（§7.5），不等 POST 返回或超时**。
   - 支付失败/StoreKit 其他错误（非取消/非 pending）：回原状态 + 本地化「购买未完成，请重试。」提示，可重试；不调服务端；切换时保持原方案 PLUS，绝不降级为 FREE。
4. 校验提交（与 GET 轮询并行）：
   - verified 后**立即（t=0）并行**发起首次 `POST /v1/membership/appstore {transactionId}`（附带壳本地 `context`，不进入请求体）与 `GET /v1/membership` 确认轮询；不等待 POST 返回/超时。
   - POST 成功：返回的 `MembershipStatus` 直接应用；若 `active` → `PLUS`（同时继续 GET 更新）；通知成功横幅一次（首次开通/恢复）；清除 `CONFIRMING` 与 pending。
   - 可重试失败（503/网络/超时/429，以及现有 `submission_is_retryable` 除 `INVALID_INPUT`/`MEMBERSHIP_CONFLICT` 外的错误；401 由内核刷新/登出）：壳把请求写入 pending（持久化成功后 finish 交易），连同 `context`、`retryAfterMs`（503 的 `Retry-After: 60`/429 的 `retryAfterMs`）、`lastAttemptAt`；UI 保持 `CONFIRMING`，显示「会员开通成功，正在同步权益…」；不出现购买/同档 CTA；可离开页面，状态由 `CoreProvider` 持续；GET 轮询继续并可在 ASSN 先到时直接切 `PLUS`。
   - 永久失败（`INVALID_INPUT`（含 400 invalid_transaction）/`MEMBERSHIP_CONFLICT`）：壳清除 pending 并 finish 交易；UI 停止该交易重试，显示对应错误（400 校验失败/409 账号冲突），刷新 GET 后按权威状态决定回 FREE 或保留原 PLUS；允许重新订阅/恢复购买。
5. `CONFIRMING` 完成判定（B5，目标感知）与响应顺序：
   - **首次购买/恢复**：任意 `GET active` 即可切 `PLUS`（首次开通/恢复横幅只在此时弹一次）；恢复 outcome 显式区分 `cancelled/no_purchases/restored/pending/failed/active_existing`，取消不落入无购买。
   - **切换（switch）**：`CONFIRMING` 必须携带 `targetProductId`；仅当 `status.active && (status.productId === targetProductId || status.pendingProductId === targetProductId)` 才算完成（立即生效=当前 `productId` 为目标；降级延后=`pendingProductId` 为目标）；**购买前旧方案 active 的 GET 不算完成**，保持流程锁、PLUS 当前卡 + 同步中叠加态与快速轮询，不释放异档 CTA、不弹成功横幅；目标达成后清流程并显示新方案/待生效卡；永久失败（400/409）或账号切换/擦除才释放并回原状态。
   - **响应序号**：GET 与 POST 的状态写回共用 `(epoch, requestSeq)` 单调整序号（每次发起递增、应用较新者；POST 返回优先于更早发出的 GET），旧 GET 不得覆盖新 POST/新管态；账号切换/登出 epoch 失效全部在途。
   - **同档守卫**：`purchaseMembershipPlan(plan, deps, context: { action: "purchase" | "switch"; currentStatus: MembershipStatus | null })` 显式接收当前状态，拒绝同档或 `pendingProductId === 目标` 的再次切换。
   - 后台 POST 继续至成功/永久失败清除 pending；成功后通知 `keel:purchases-pending` 事件让 UI 重新查询 `pendingMembership` 摘要与 GET（清 pending 后不再显示待确认）。

### 7.3 恢复购买流程（全状态）

入口：`FREE` 页（以及必要时付费墙/错误态）；PLUS 不重复展示。

| 阶段/结果 | 行为 | UI |
|---|---|---|
| 点击 | 单飞锁进入 `RESTORING`；禁用购买/切换/恢复 | 按钮「正在恢复…」；页面保留常驻说明：恢复使用 Apple 账户，系统可能要求登录/密码/Face ID，Keel 不接触凭据 |
| Apple 认证取消 | `AppStore.sync()` 抛 `StoreKitError.userCancelled`（及实测 `SKErrorDomain`/`NSURLErrorCancelled` 取消码，Swift helper 统一识别）→ Swift 返回 `{ok:true, data:{transactionIds:[],originalTransactionIds:[],cancelled:true}}` → Rust `parse_restore`/TS adapter 透传 `cancelled` | **静默**回 FREE，无错误提示、无状态变化；`restoreMembershipPurchases` 返回显式 `cancelled` 结果，绝不落入「没有可恢复的购买」 |
| 找到已验证交易 | 逐个 `originalTransactionId` 去重提交 `POST`；单笔永久失败（如 409）跳过不阻塞其他；可重试失败 → 进入 `CONFIRMING` + pending staged | 成功且 GET active → `PLUS` +「会员已恢复。」（一次提示）；若提交失败重试中 →「已开始恢复购买，确认将自动重试。」+ 自动轮询 GET |
| 无 `currentEntitlements` | `restore()` 返回空数组；UI 仍做一次 `GET /v1/membership` 对账 | 若服务端 active → 视为恢复成功进入 PLUS；否则「没有可恢复的购买。」停留 FREE |
| 系统认证/StoreKit 其他失败 | 返回 `restore_failed`（非取消） | 显示恢复失败文案（既有错误码映射，不新增 ErrorCode），保留 FREE，可重试；不改变 `enabled` 等其它状态 |
| 重复点击/并发 | 单飞锁 + 按钮禁用，不产生新交易/不重复提交 | 无重复提示 |
| 恢复后服务端暂不可用 | 交易暂存 pending（`kind=restore`），GET 轮询 | 保持 `CONFIRMING`，服务端生效自动 PLUS |

- 恢复确认阶段同样在 `restore()`/`verify` 返回 verified 交易后**立即启动 GET 快轮询**（与首次 POST 并行，§7.5），不等 POST 返回/超时；429 遵循 `retryAfterMs`，503 遵循 `Retry-After` 下限。`MembershipRestoreOutcome` 改为显式可判定（`cancelled | no_purchases | restored | pending | active_existing | conflict | failed` 或带 `kind` 的 discriminated union），避免取消/失败误弹无购买；取消与失败均不改变权益，成功/已生效只在权威 GET 后切 PLUS。

### 7.4 自动续约 / 到期 / 取消续订处理

- **续订成功**：不做客户端购买动作。Apple 在 `DID_RENEW` 给新交易 → 服务端账本写入新交易并顺延 `until`；客户端在下一次刷新（前台/进入页面/定时/到期前后/ASSN 不可直接通知客户端时靠 GET）拿到新 `until`，自动更新页面，不重复提示、不重复交易。
- **到期前刷新**：当 `until` 距当前 < 60s 或到期定时器触发时，UI 强制一次 GET；若 GET 显示续订成功（`until` 新）保持 PLUS；若仍未续订且 `until <= now` → FREE（零宽限，离线同样按本地时间转 FREE；不虚构续订）。到期时若本地缓存仍 active 但 `until` 已到，按 `until > now` 规则转 FREE 并立即刷新；用户此时点订阅前再次做 pre-GET 对账，避免续订已成功还发起购买。
- **取消自动续订**：用户在「管理订阅」App Store 页取消 → ASSN `DID_CHANGE_RENEWAL_STATUS` 更新 `auto_renew=0`；UI 返回前台/重新进入时 GET 得到 `autoRenew:false`，显示「已取消自动续订，有效期至 `<具体时间>`」；权益保留至 `until`，到期后 FREE。若服务端尚未返回该字段（延迟/旧服务端）：**不显示任何续订状态 pill，不显示「到期后自动续订」**，只显示具体到期时间 + 通用说明「续订与取消由 App Store 管理」。
- **退款/撤销**：ASSN REFUND/REVOKE 重算 `until`（可能回到过去）；下次 GET 自动 FREE，可重新订阅/恢复。
- **续订扣费失败/宽限期**：`DID_FAIL_TO_RENEW`/`GRACE_PERIOD` 只记录，不提前降级、不缩短 `until`；按 Apple 最终成功（DID_RENEW）或到期（EXPIRED）更新；当前不展示 billing retry 细节（后续可扩展）。

### 7.5 GET 刷新触发点、重试节奏与单飞

**统一实现位置**：`packages/ui/src/membershipState.ts`（`MembershipStore`、刷新循环、GET 轮询/epoch）+ `membershipPurchase.ts`（购买/恢复/单飞/pending 协调）+ `CoreProvider.tsx`（全局控制器）；会员页/付费墙/设置行只读 store。iOS 壳只负责 StoreKit 与 durable pending 回放；内核只转发。

**GET `/v1/membership` 触发点**：

| 触发 | 行为 |
|---|---|
| 启动/解锁/登录/账号切换 | 清/切换 store epoch；登录后立即刷新一次（防首个无缓存页面长时间 CHECKING） |
| 回前台 | 立即刷新（距上次 <60s 且非 `CONFIRMING` 可复用缓存，但回前台总是允许一次；失败退避） |
| 进入会员页/付费墙/打开管理弹层返回 | 强制刷新一次（单飞合并） |
| 网络门打开 `network_enable` | 刷新一次 |
| 购买/恢复/StoreKit `Transaction.updates`/pending 重放事件 | 立即刷新；单飞 |
| 后台定时（前台存活） | 每 300s 一次（保留现有 tick），用于自动续订/到期/ASSN 变化 |
| `CONFIRMING` 快速轮询 | **StoreKit verified（购买/恢复/切换成功返回）立即启动 0s GET**，与首次 POST 并行，不等 POST 返回或超时；随后 **2s → 5s → 10s → 30s → 60s（上限）**；独立退避，不写入普通刷新 30/60/120/300s backoff；前台且已解锁/门开时运行；**首购/恢复 GET active 即停止快速轮询；switch 仅在目标达成（升级 `productId/tier===target`，降级 `pendingProductId===target`）时停止并释放流程锁/弹横幅**；后台/锁屏/门关暂停，回前台/解锁/门开立即补一次；账号切换/登出/擦除 epoch 变化立即停止并丢弃响应 |
| 到期定时器 | `until` 到达/临近时强制 GET，并本地按 `until > now` 刷新 |

- **单飞**：同一时刻仅一个 GET 在途（按地址/epoch）；并发触发合并为一次 pending poke；响应按 `epoch` 与请求序号丢弃过期/旧账号结果；`MembershipStore.apply` 只应用最新序；`clear/switchAccount` 清 epoch、快照、退避与流程状态。快速轮询与普通刷新共享同一 GET 单飞，但轮询失败只影响独立轮询退避、不计入普通刷新 backoff。
- **失败退避**：GET 失败保留旧快照（不降级 active→unknown）；无缓存首次失败进入 `CHECK_FAILED` 可重试；连续失败退避 30s→60s→120s→300s 上限（沿用现有 `MEMBERSHIP_REFRESH_BACKOFF_MS`）。
- **锁屏/后台**：停止定时器与快速轮询；回前台再触发；`epoch` 在锁屏清空/切账号时使在途响应失效。

**POST 重试节奏（统一为单一常量语义）**：

- **立即启动**：首次提交在 StoreKit verified 时与 GET 快轮询并行立即触发（不等待 POST 返回/超时）。
- 可重试失败且已持久化 staged 后，iOS 壳回放循环延迟：**5s → 15s → 30s → 60s → 120s → 300s（上限）**（每轮所有 pending 条目顺序重放）。**采纳服务端 `Retry-After` / `retryAfterMs` 作为每次等待下限**：等待 `max(strategyDelay, retryAfterMs)`；`retryAfterMs` 取 `CommandError.retry_after_ms`（503 `appstore_unavailable` 的 `Retry-After: 60` → 60000ms；429 `RATE_LIMITED` 的 body `retryAfterMs`/header → 对应毫秒；kernel 已实现 header fallback）。**该 `retryAfterMs` 与 `lastAttemptAt` 必须持久化在 pending 条目**，冷启动按 `max(0, retryAfterMs - (now - lastAttemptAt))` 计算剩余等待，防止重启后立刻撞 503/429。
- **不做上限截断**：服务端给的 `retryAfterMs` 优先于策略，即使大于 300s；策略本身封顶 300s。若同一条目后续错误不再带 `retryAfterMs`，清零该条目遗留的 retry 下限。
- 手动/事件触发（回前台、`network_enable` 门开、`purchases_restore` 完成、新 StoreKit update、用户点「查询状态」）请求回放一次；与在途回放/其他触发合并（单飞、按账号全局配速、2s 最小间隔），不重置已成功/永久失败结果；前台/门开可重置策略尝试档位，但仍受未到期 `retryAfterMs` 与全局配速约束。
- **全局配速（多条目/事件）**：回放按当前账号全局限制 POST（≤ `MEMBERSHIP_VERIFY_RATE_LIMIT=10/min`，实现令牌桶/最小间隔约 6s），同一时刻最多 1 个 POST 在途；多条 pending 顺序重放也逐条占配额，事件/前台/replay 不得并发突发；任一 429 将全局冷却到 `retryAfterMs`。直接首次提交与回放共享该账号的配速器（避免 1 条首购+恢复多条目叠加超限）。
- **去重与事件**：`Transaction.updates` drain 与 purchase/restore 在途提交按 `transactionId` 去重；壳是 staged POST 唯一属主，staging 成功/清除/永久失败/重试状态变化都 emit `keel:purchases-pending`（无敏感 payload）；UI 只读摘要+GET，不发起第二次后台 POST。
- 5s 起而非 30s 起仅作为单条低负载策略；`Retry-After: 60` 时每轮至少 60s；UI 的 1–2 秒生效由独立 GET 轮询保障，不依赖 POST 间隔。`CoreState::network_enable`（`core.rs:1321`）在 `enabled` 时已调用 `request_replay`；`commands::network_enable` 另 `emit_pending_event` 唤醒 WebView，Task I 保持并补测试，不重复启动第二条回放循环。
- **移除重复节奏**：`packages/ui` 不再维护独立 30/60/120/300 POST 重试循环（现有 `startPendingStoreDrain` 仅保留对 StoreKit `takePendingTransactions` 失败/未解锁/门关的短重试，采用同一常量，不负责 staged POST 的后台回放）；POST 重放唯一属主为 `client/ios/src-tauri/src/purchases.rs`。UI 通过 `pendingMembership` 摘要 + 事件感知 pending 状态；429 错误在 UI 侧同样保留 `retryAfterMs` 用于提示/退避，不丢弃。

### 7.6 冷启动/杀进程、pending 文件 v1 与清理

- **pending-membership.json**（`client/ios/src-tauri/src/purchases.rs`，`secure/` 0600，原子写）：
  - 新格式（v1；字段加性可选，沿用 `version:1`）：
    ```json
    {"version":1,"entries":[{
      "kind":"purchase|restore|switch",
      "transactionId":"...",
      "accountTag":"<sha256(address)>",
      "startedAt":1730000000000,
      "productId":"keel.membership.annual",
      "fromEntitlement":"free",
      "lastAttemptAt":1730000001000,
      "retryAfterMs":60000
    }]}
    ```
    每项恰有一个 `transactionId` 或 `originalTransactionId`；`kind`/`productId`/`fromEntitlement` 来自提交时壳本地 `context`（枚举与 product allowlist 校验），仅用于冷启动摘要与文案，不进入服务端请求；`lastAttemptAt`/`retryAfterMs` 记录服务端重试下限（503 `Retry-After: 60` / 429 `retryAfterMs`）；`accountTag` 为当前**已登录**会话地址的 canonical SHA-256 十六进制（不可用未登录/仅解锁地址代替），不落 token/明文地址。每项上限 32，去重合并；不存完整地址或敏感凭据。
  - **accountTag 来源与过滤（B4）**：`accountTag = SHA-256(canonical_lowercase(address))`，由 Task U 在 `crates/keel-session/src/messaging/membership.rs` 暴露 `account_tag(address)` 规范 helper（Task I 在 iOS 壳调用；**不改 `client/ios/src-tauri/Cargo.toml` 依赖、不手写哈希**）。标签在**提交发起时**由壳按当时已登录会话身份捕获并贯穿异步结果（POST 失败/完成时账号已切换也不得用新账号 tag 落盘）；登出/切号由壳推进 replay generation/停止在途回放。`purchases_pending_membership` 摘要、冷启动 hydrate、壳回放共用同一过滤：仅当前**已登录**（session logged-in，不仅是 vault 已解锁）地址的 canonical hash 匹配条目；未解锁/未登录返回 `pending:false,count:0`；不匹配条目不提交、不删除、不展示，留给原账号。
  - **v0 迁移（B4/Q6）**：当前 JSON 数组逐项校验迁移 v1；**无法识别/无效旧键（含 DAF 2 条旧键）丢弃**只记录条数；有效 id 项保留但**不按当前登录账号自动盖章、不自动 replay、不进入摘要**（无 owner 条目视为 inert/quarantine，仅恢复购买 + StoreKit `unfinished/updates` 兜底），仅在本地擦除/删号/duress/启动残留 wipe 时清理；不删除/不 finish 原记录、不向错误账号提交（避免跨账号 409 清理原账号记录）。迁移后原子重写 v1；整文件 JSON 损坏隔离/重建空 v1，记录条数。
  - **清理口径（A 项定稿）**：单条目在服务端成功或永久拒绝（`INVALID_INPUT`/`MEMBERSHIP_CONFLICT`）后按 id 移除；**账户/会话侧清理仅**：本地擦除、账号删除、duress/wipe、启动残留 wipe（现有 `core.rs` 清理点均保持并覆盖 v1）清空整个文件；**登出/账号切换不清空 pending 文件**（已扣款未提交交易不能丢）；**取消旧草案的 7 天 TTL 丢弃**（有效 pending 保留直到结算或擦除，避免服务端长时间不可用丢已付款交易；恢复购买仍为兜底）。
  - **首屏 hydrate（HF-05）**：UI 首屏初始 `CHECKING`，**并行等待首次 `GET /v1/membership` 与 `pendingMembership()` 摘要**都返回后再决定渲染；任一未完成不得渲染 FREE 购买入口：
    - GET active → `PLUS`（后台继续清 pending/finish；成功后发事件）；
    - GET inactive 且 `pending.pending=true` → `PROCESSING/CONFIRMING`（或 GET active 旧档时 PLUS + 叠加处理），不显示订阅/切换/恢复 CTA，启动 GET 快轮询并等壳 replay；首购/恢复一旦 GET active 或 pending 清除 → 自动切 PLUS；switch 摘要（`kind=switch`）在旧档 active 时保持当前 PLUS 卡+同步叠加，直到 GET 显示 `productId===target` 或 `pendingProductId===target`（或 pending 清除后以 GET 为准）；
    - GET inactive 且 `pending.pending=false` → `FREE`；
    - `pendingMembership()` 查询失败/存储不可读 → **失败关闭为待确认/检查态**，绝不显示 FREE 可购买态；GET 失败按既有缓存规则处理。
  - **杀进程/回前台**：壳 `purchases::install` 启动 StoreKit listener + `request_replay`；`handle_native_became_active` 与 `CoreState::network_enable`（`core.rs:1321`）已调 `request_replay`；`commands::network_enable` 另 emit pending 事件。进程在提交前被杀：交易未 finish，由 StoreKit redelivery（`unfinished`/`updates`）经 `takePendingTransactions` 重新提交；已 durable staged 的交易已 finish 但 pending 保留，重启回放。冷启动不得先闪 FREE 并允许再次下单。
  - **完成回执**：壳在 pending 新增/清除/重试状态变化时 emit `keel:purchases-pending`（无敏感 payload）；UI 回调重新查询 `pendingMembership()` 并触发 GET。

### 7.7 账户 / 会话 / 安全行为

- 账号切换/登出：`MembershipStore.clear()`（epoch++、快照清、退避清、流程状态清）；在途 GET 结果按 epoch 丢弃；pending 条目按 `accountTag` 过滤；不把账号 A 的 pending/错误显示在账号 B；**登出不清 `pending-membership.json`**，待原账号重新登录后继续按 `accountTag` 过滤/回放。壳在登出/切号时推进 replay generation（取消在途回放/世代失效），异步提交结果按发起时捕获的 `accountTag` 落盘，绝不归到新账号。
- 本地擦除/删号/duress：清 `MembershipStore`、在途请求取消/epoch 失效；壳清 pending 文件与取消回放（现有 `core.rs` 逻辑保持，新增 v1 字段同样清除）。
- 安全：不修改 `StoreKitBridge.swift` 的 token/transaction 不落盘/不日志约束；新增 `accountTag` 是地址哈希非地址；错误日志仅写无 ID/地址的计数/错误码；验收证据不含 Apple 凭据、系统弹窗内部、完整交易 ID（必要处掩码截断）。

---

## 8. 异常矩阵（客户端与服务端）

| 场景 | 服务端 | 客户端/UI |
|---|---|---|
| POST 503 `appstore_unavailable` / 网络 / 超时 | 不写半套（Apple 状态查询不可用整体 503；现有 `Retry-After: 60` 保持） | verified 即启动 GET 快轮询与首次 POST 并行；staged pending 记录 `retryAfterMs=60000`/`lastAttemptAt`；保持 `CONFIRMING`；后台每轮等待 `max(strategy 5/15/30/60/120/300, retryAfterMs)`；首购 GET active 切 PLUS，switch 仅目标达成（升级 `productId===target` / 降级 `pendingProductId===target`）才结束 CONFIRMING |
| POST 429 / `retryAfterMs` | 限流 10/min，带 `retryAfterMs` + `Retry-After` | 视为可重试，不显示失败；错误对象保留 `retryAfterMs`；pending 持久化该值并按 `max(strategy, retryAfterMs)` 回放；UI 保持等待/按 `retryAfterMs` 退避 |
| POST 400 `invalid_transaction` → `INVALID_INPUT` | 拒绝该交易 | 永久失败：清 pending + finish 交易；停止重试；显示「交易校验失败，请重新订阅或恢复购买。」；GET 刷新权威状态 |
| POST 409 `membership_conflict` | 归属/绑定冲突 | 永久失败：同上，文案提示订阅绑定其他账号/恢复购买；清该 pending 不阻塞其他原交易 |
| 401 `unauthorized` | 认证失败 | 内核既有刷新一次/失败登出；不在 UI 误报购买失败；不无限重试 |
| 取消系统购买页 | 不收到请求 | `cancelled`：回原状态，无提示、无请求、无 pending |
| 支付失败/StoreKit 错误 | 不收到请求或 503 后重放 | 回原状态 + 「购买未完成，请重试。」可重试；不本地改会员；PLUS 切换失败保持原 PLUS |
| Ask to Buy `pending` | 不提交 | `AWAITING_APPROVAL`；批准后 updates 提交；不重复点击 |
| 恢复取消（系统认证） | 不提交 | `restore.cancelled=true` → 静默回 FREE，无错误/无 toast/无状态变化 |
| 恢复无可恢复 | GET inactive | 「没有可恢复的购买。」；若服务端实际 active 则 PLUS +「会员已生效。」 |
| 读取 GET 失败 | 500/网络 | 有缓存保留旧快照；无缓存 `CHECK_FAILED` + 重试；不把 active 降级为 unknown |
| 冷启动/待确认摘要读取失败 | — | 首屏先 hydrate `pendingMembership` 与 GET；摘要失败失败关闭为待确认/检查态，不渲染 FREE 可购买态；摘要 true + GET inactive → `CONFIRMING`；GET active → PLUS |
| autoRenew 未知（旧服务端/延迟） | 字段省略 | 不显示任何续订状态 pill、不显示「到期后自动续订」；仅到期时间 + 管理入口 + 通用说明「续订与取消由 App Store 管理」 |
| 到期/退款/撤销 | ASSN/账本使 `until <= now` | 到期定时器/刷新 → FREE；清可选字段展示；可重新订阅/恢复 |
| 自动续订 | DID_RENEW 延长 until；autoRenew 状态由续订事件维护 | GET 刷新显示新到期时间；不重复购买、不重复提示 |
| 切换降级 | 当前 tier 保持 + `pendingProductId` | 显示计划待生效 + 到期时间；禁用重复同目标切换；续订生效后刷新 |
| 用户取消自动续订 | DID_CHANGE_RENEWAL_STATUS → `autoRenew=false` | 显示已取消自动续订至具体到期时间；不虚构 |

---

## 9. Q1–Q7 逐项结论

### Q1 `MembershipStatus` 扩展字段与服务端改动范围

- **结论**：扩展只读可选 `productId`、`autoRenew`、`pendingProductId`（§4.1）；`tier`/`until`/`source`/`enforced` 保持不变。不新增 `plan` 重复字段（`tier` 是显示方案，`productId` 是精确商品）；`autoRenew` 未知时省略（不填默认 false）；仅 active iOS 返回。
- **后端改动**：迁移 `0018_membership_details.sql`（`memberships.product_id/subscription_original_id`、`app_store_transactions.effective/is_upgraded`、`app_store_renewal_state`）；`server/src/membership.ts`（read/apply/生效门禁/快照提交）、`appstore-api.ts`（必选 `fetchSubscriptionStatus`、`signedRenewalInfo`、同链/归属/歧义 503）、`appstore-notifications.ts`（`signedRenewalInfo.originalTransactionId` 解析、renewal meta 事件、UPGRADE/DOWNGRADE、旧链隔离与 stale guard）、`server/src/account-delete-worker.ts`（补删 renewal_state）；不改路由/错误码/响应包装。
- **契约改动**：`packages/contracts/src/membership.ts`、`crates/keel-session/src/messaging/membership.rs`（新增 canonical `account_tag(address)` helper 供 iOS 壳用，Task I 不改 Cargo.toml）、`docs/contract/ipc-matrix.md`（membership DTO 行）；无新 core 命令，`CONTRACT_VERSION` 仍 9。若后续主 PM 决定 strict version bump，另行统一处理，本设计不依赖。
- **与高保真 §9.2 命名对齐**：`pendingTier` 对应 `pendingProductId`（由 `productId ↔ tier` 映射），`effectiveAt` 由当前 `until` 推导，**不新增 `pendingTier`/`effectiveAt` 字段**；平台适配器另加 `PurchaseRestoreResult.cancelled?`、`PendingMembershipSummary`/`pendingMembership?`、submit 的本地只读 `context?`（§4.2）。**不新增 ErrorCode/ALL_ERROR_CODES**（B 项）。受保护来源（非 iOS/缺 `productId`）由 B6 只在只读层展示，无 StoreKit CTA。

### Q2 P-9 验收路径与测试矩阵

- **推荐**：**不为 staging 增加 StoreKit Testing 交易后门**（Testing 交易非 Apple 签名；后门会破坏权益信任边界且易误配到生产）。
  - **模拟器（StoreKit Testing + 单元/注入）**：验证 UI 与客户端编排（FREE/确认中/PLUS、取消、支付失败、Ask to Buy、恢复各状态、同档隐藏、双向切换入口与文案、pendingProductId 展示、日期时间格式、到期定时器、杀进程 pending 恢复、503 重试节奏与 GET 轮询通过注入 core/时钟模拟；实际 StoreKit Testing 的购买/取消/恢复系统流程用 `Keel.storekit` 验证）。Testing 交易提交 staging 预期失败（400/503）时可用于验证 `CONFIRMING` 不丢交易/不连续重试到死循环；**真实服务端确认成功在模拟器标注 N/A**。
  - **真机 Apple 沙盒（staging debug 包 + staging Worker）**：端到端 P0（首订、自动续约、季度↔年度切换、恢复、取消续订、到期/登录态），详情 §10。可真机只在 iOS；沙盒账号按现有测试规范。
  - **服务端本地集成/单测**：Apple API/ASSN 用注入/固定链（现有 `x509-fixture`），覆盖全部状态转换与降级/升级；不需要真实 Apple 即可测账本规则。
  - **可选（非默认）**：本地 `wrangler dev` 测试环境可有独立测试桩，但不得进入 staging/production Worker 代码路径；本设计不推荐在 staging 加任何交易信任旁路。
- 真机 staging Worker 需要配置 Apple ASSN 沙盒 URL；生产/沙盒环境在 ASSN payload 校验并分别入账。

### Q3 重试节奏、GET 刷新触发与统一实现位置

- **结论**：见 §7.5。POST 回放：首次立即（用户动作）→ 5s→15s→30s→60s→120s→300s（上限），每轮等待 `max(strategy, retryAfterMs)`；**采纳服务端 503 `Retry-After: 60` 与 429 `retryAfterMs`** 为下限并持久化到 pending（含 `lastAttemptAt`），冷启动按剩余时间计算；事件/前台/门开触发可立即单飞重放（最小间隔 2s，仍受未到期 retry 下限约束）。**多 pending 条目按账号全局配速 ≤10/min（令牌桶/最小间隔约 6s，同时最多 1 个 POST 在途，429 全局冷却），`Transaction.updates` drain 与 purchase/restore 在途按 transactionId 去重**。GET 正常刷新：启动/登录/回前台/进页面/门开/购买恢复后/300s tick；`CONFIRMING` 快速轮询在 **StoreKit verified 时立即启动（0→2→5→10→30→60s 上限，与 POST 并行、独立退避）**；到期临近/到达强制 GET。单飞、epoch 丢弃旧响应、失败退避 30→60→120→300s。
- **统一位置**：共享 UI `CoreProvider` + `membershipState.ts` + `membershipPurchase.ts` 是唯一用户可见编排；壳 `purchases.rs` 唯一负责 durable pending POST 重放；移除 UI 侧重复的 POST 退避环；GET 轮询/刷新仅在 UI。
- **D49 结果**：即使 POST 连续 503，ASSN 已生效时 GET 在数秒内返回 active → UI 自动 PLUS；之后后台 POST 继续直到成功清除 pending，不要求退出重进/二次购买。

### Q4 ASC 订阅组等级与双向切换

- **结论**：两商品必须在同一订阅组；按当前配置（`Keel.storekit`：quarterly groupNumber 1、annual groupNumber 2；ASC 需实测确认）**季度→年度为升级（立即生效并折算），年度→季度为降级（当前周期结束后下一续订生效）**。服务端/UI 不硬编码承诺金额，只按 Apple 实际结果与 `pendingProductId` 展示；若 ASC 实际等级相反，先调整配置或按实际反转文案/方向判断，不能只看本地配置。
- **实现要求**：降级提交不能提前切 `tier`（§5.3；现有 `MAX(expires_date)` 不得单独决定降级后的当前方案，需 Apple 订阅状态必选 `fetchSubscriptionStatus` 的 `lastTransactions` 当前有效交易 + `signedRenewalInfo` 判据 + 沙盒探针）；切换状态在服务端 `pendingProductId` 可跨重启/多设备一致；UI 当前档不可点、同档无按钮、双向均有单一变更入口；当前档未知不显示切换/订阅 CTA。**实现前沙盒探针**（§5.3/§10.4）。

### Q5 沙盒时间压缩自动续约验收

- **结论**：以 Apple 当前沙盒实际压缩周期为准（季度约 **5–15 分钟**续订一次、年度约 **1 小时**到期；ASC 该沙盒账号续订频率显示「每月续订每 5 分钟」，实际周期以 Apple 沙盒为准，不写死期待值；验收时记录实际续订时间）。验收优先用**季度档**观察自动续订：
  1. 首次订阅季度成功，记录 `memberships.until` 与服务端当前时间；保持 App 前台/定时刷新（或回前台）等待沙盒续订；
  2. 观察到 Apple ASSN `DID_RENEW` 到达、`app_store_transactions` 新交易行、`memberships.until` 顺延一个周期（记录实际时间差，报告脱敏时间戳）；
  3. 客户端 GET 刷新后显示新的具体到期日期时间，无重复购买按钮/重复提示/重复交易；
  4. 不退订/不重新提交交易；服务端 `app_store_notifications` 记录 `DID_RENEW` processed（如验收需要可查询）。
- 真实设备/沙盒等待约 5–15 分钟；若需验证到期/取消，可在同一次季度会话中关闭自动续订或等待下个周期。年度约 1 小时，只用于必须验证年度专属场景（如降级到期生效）时安排；常规自动续约用季度。禁止在服务端造假 `expiresDate`/改时钟绕过 Apple（仅单元测试可注入 now）。

### Q6 旧 `pending-membership.json`（DAF 2 条旧键）迁移/清理

- **结论**：见 §7.6。升级后首次加载即迁移/清理：
  - v0 数组逐项解析；**有效旧条目无 `accountTag`，隔离为 inert：不盖章、不自动重放、不进摘要，不删除不 finish 原文**（仅本地擦除/删号/duress/启动残留 wipe 清空）；无法识别的旧键（含 DAF 2 条旧键）丢弃并只记录丢弃计数；不重试旧键、不阻塞新交易。
  - 整文件损坏一次清除/隔离；真实权益恢复路径：StoreKit `Transaction.unfinished`/`updates` + 「恢复购买」(`AppStore.sync()` + `currentEntitlements`)；服务端账本/ASSN 不会丢有效订阅。
  - v1 条目 `accountTag` 用 canonical `account_tag(address)`（Task U 在 keel-session 提供，Task I 调用，不改 Cargo.toml）；摘要/冷启动/重放共用当前**已登录**地址 hash 过滤，未解锁/未登录返回 `pending:false`；提交发起时捕获 tag 贯穿异步结果；登出/切号推进 replay generation（取消在途、旧结果不落入新账号）；**v1 有效 pending 不做 7 天 TTL 丢弃**（旧草案取消；登出/切号不清文件，仅本地擦除/删号/duress/wipe 清空）；无 token/完整地址。
  - 不在日志/证据输出旧键或交易 ID 原文。

### Q7 取消购买负向复验安排（流程稿 §7.7；另附 P-10 价格 storefront 口径）

- **结论**：0.3.29/0.3.30 真机验收中系统页被直接确认、未形成取消负向样本，安排到**下一次真机沙盒购买前**复验：在点击订阅前确认系统订阅页处于待确认状态，由用户主动点「取消」并返回 App；预期：无 `POST /v1/membership/appstore` 调用、无 pending 交易写入、状态保持 FREE/原状态、页面无错误文案/无 toast/无状态变化，停留 App 后可再次订阅。
- 复验作为独立用例排期（见 §10.4「取消购买负向」行）；模拟器 StoreKit Testing 同步覆盖系统页取消路径，但真机复验仍须执行，不因模拟器通过而豁免。
- **P-10 价格 storefront 补充**：价格/周期/商品名只取 StoreKit `Product.displayPrice` / 本地化信息，不在 UI/i18n/测试写死任何金额（$105.99/$359.99 仅本地 `Keel.storekit` 模拟数据，不是真机预期）；不拼接货币、不手算折算月价（若展示「最超值」用静态标签）；某商品在 storefront 不可售/加载失败时禁用该方案并保留错误/重试，不显示假价；验收按真机沙盒实际 storefront 记录价格（用户实测已出现 $149.99/$499.99 与 $105.99/$359.99 差异）。`Product.products(for:)` 失败/空列表时购买 CTA 禁用并提示；不显示「订阅 — 」空价格文案。

---

## 10. 测试与验收矩阵

### 10.1 服务端单测/集成测试（`server/test/`，vitest + D1 迁移）

- 迁移 0018 测试：新库全量迁移 + 从 0017 升级一次（不要求 ALTER 重跑幂等）；账号删除 worker 清理 `app_store_renewal_state`；旧行默认 `effective=1/is_upgraded=0`；`MembershipStatus` 精确形状（新字段省略或按规则）；保护来源不被 iOS 覆盖；web/manual 行可选字段省略。
- `applyAppStoreTransaction`：**生效门禁**（`effective=0` 预交易不影响 until/tier/current；`is_upgraded=1` 不计 active；过期历史行不延长；保护来源不变）；`options` 新字段缺省时旧行为不变；`clearRevocation` 旧语义不变；降级预交易 `effective=0` + 当前 `productId/tier/until` 不变 + `pendingProductId` 置目标 + 续订生效事件后才提升/切换；升级立即生效；新 originalTransactionId 更新 `subscription_original_id` 同批且旧链元数据不串链。
- `appstore-api`：`AppStoreLookup.fetchSubscriptionStatus` 必选且签名/调用传入当前 `address`（或 `membership.ts` 先做归属过滤；归属用例必须可落地），全部旧测试注入更新（不允许真实网络）；同链过滤、`renewal.originalTransactionId` 校验、归属校验、`isUpgraded`/revoked/expired/future 排除、多候选歧义→503、无 active 回退 latest、`signedDate` 缺失不写元数据、503/400 分类。
- `appstore-notifications`：`signedRenewalInfo` 解析含 `originalTransactionId/signedDate`；无交易载荷元数据事件可解析地址并校验归属/冲突；`DID_CHANGE_RENEWAL_STATUS/PREF`；`PREF UPGRADE` 交易生效 vs `DOWNGRADE` 仅元数据；无 signedTransactionInfo 事件、元数据先于会员行到达不丢、旧链延迟事件不覆盖新链、字段级 signedDate 单调、autoRenew=false 保留目标/重新开启恢复、`EXPIRED/REFUND/REVOKE` 生效账本重算、stale/orphaned/幂等/无效签名零写入、家庭共享/未知商品拒绝。
- 路由：`GET/POST` 返回新字段；原错误码/限流/鉴权/冲突/绑定不变；`POST` 响应与后续 `GET` 一致；**切换旧 active + POST 503/降级预交易不发错**；503 `appstore_unavailable` 仍带 `Retry-After: 60`，429 `rate_limited` 仍带 body `retryAfterMs` + `Retry-After`；不新增/不改变 ErrorCode 枚举。
### 10.2 iOS 壳（Rust 单测 + Swift 编译）

- Rust `purchases.rs`：v0→v1 迁移；DAF 旧/无效键丢弃计数；有效项保留；损坏文件隔离；**v0 无 owner 条目 inert（不自动 replay/不进摘要/不盖章）**；`accountTag` 规范哈希与当前已登录地址过滤（未解锁/未登录 `pending:false`）；提交发起时捕获 tag、切号/登出推进 replay generation、异步失败不按新 account 落盘；**无 7 天 TTL 丢弃 + 登出/切号不清**；context 字段校验/持久化；`pending_membership` 摘要（不含 ID、只读不删、失败关闭）与 `retryAfterMs`/`lastAttemptAt` 持久化；等待 `max(strategy, retryAfterMs)`（503 Retry-After 60s、429 retryAfterMs）及冷启动剩余等待；**多条目全局配速 ≤10/min/账号、单飞/世代取消**；`Transaction.updates` drain 与 purchase/restore 在途按 transactionId 去重；staging 成功/清除/永久失败均 emit；finish 策略（成功/永久/已持久化 staged/写盘失败保持未完成）；duress/删号/启动残留 wipe 清文件；无 token/ID 日志断言；`lib.rs` 两套 handler 登记 `purchases_pending_membership`。
- Swift `StoreKitBridge.swift`：编译与现有桥测试；`AppStore.sync()` 取消识别覆盖 `StoreKitError.userCancelled` 及实测 `SKErrorDomain`/`NSURLErrorCancelled` 取消码，统一映射 `cancelled:true`；其它错误仍 `restore_failed`；`purchase` 现有 cancelled/pending/verified 行为不回归；不新增 ErrorCode，`map_bridge_error_code` 不变（支付失败/恢复失败由 UI 阶段区分文案）。若沙盒探针发现降级需额外 StoreKit API（如 `SubscriptionInfo.status`），在此任务补充并评审，不预加复杂度。

### 10.3 共享 UI 测试（`packages/ui/test/membership*.test.ts`）

- 状态机：CHECKING/CHECK_FAILED/FREE/PROCESSING 子状态/PLUS/PLUS+pendingProductId/EXPIRED；转换表全路径。
- 关键防呆：PLUS 永无订阅按钮；当前档不可点；同档 `purchaseMembershipPlan` 拒绝；异档仅一个切换入口；`pendingProductId` 禁同目标；`autoRenew=false` 文案；`tier` 未知不猜方案。
- D49：注入 POST 503 + GET active → 无二次购买、无退出重进，自动切 PLUS；POST 持续失败但 GET active 保持 PLUS，后台继续；永久 409/400 停止重试清 pending；**POST 挂起/超时未返回时，verified 即启动 GET 轮询并在 GET active 时切 PLUS**。
- 重试/刷新：假时钟验证 POST/GET 节奏、单飞合并、epoch 丢弃旧账号响应、前台/后台/门开/页面进入触发、GET 失败保留缓存与退避、到期定时器；**503 Retry-After 60 与 429 retryAfterMs 被保留/遵循（`max(strategy, retryAfterMs)`），429 不显示失败**；`network_enable` 触发 replay/GET。
- 错误与取消：支付失败显示「购买未完成，请重试。」、切换失败保持原 PLUS 不降 FREE；`restore.cancelled` 静默无状态变化/无 toast；400/409 显示对应文案并停止重试；`autoRenew` 未知不显示续订状态 pill、不显示「到期后自动续订」。
- 恢复矩阵：成功/无购买/待确认 503/取消 `cancelled` 静默/永久冲突/重复点击单飞/恢复后自动 PLUS。
- 展示：本地日期时间格式（含 `<24h` 的分钟/小时显示）、沙盒压缩到期显示（例：`until=...11:03Z` 在 UTC+8 显示本地时间而非「还剩 1 天」）、i18n 中英同步、价格仅取 displayPrice、缺失产品禁用。
- 冷启动/hydrate：`pendingMembership` 未返回/失败前不渲染 FREE；pending true + GET inactive → CONFIRMING 无 CTA；pending true + GET active → PLUS；pending false + GET inactive → FREE；摘要查询失败失败关闭为待确认/检查态；账号切换清 store 状态但不清 pending 文件；`pendingPlanChange` fallback 按地址隔离与清除条件。
- B4/B5/B6 客户端专项：其他账号 pending 不显示/不阻塞当前账号；v0 无 tag 条目 inert；提交发起后切号不归新账号；切换 CONFIRMING 旧方案 GET active 不提前成功/不释放切换 CTA/不弹横幅，直到 `productId===目标` 或 `pendingProductId===目标`；升级/降级目标达成各自正确；`purchaseMembershipPlan` 同档/同 pending 目标拒绝；本地 `until<=now` pre-GET 失败 fail-closed 禁止购买；POST/GET 共用请求序号，旧 GET 不覆盖新 POST；恢复 outcome 显式区分 cancelled/no_purchases/failed/active_existing/restored/pending，取消不显示无购买；受保护 `source!=ios`/无 productId 在 iOS 仅只读展示、无订阅/切换/管理/恢复 CTA；403 等错误按既有分类。

### 10.4 验收矩阵（模拟器 vs 真机沙盒）

| 验收项 | 模拟器 StoreKit Testing / 单元 | 真机 Apple 沙盒（staging debug + staging Worker） |
|---|---|---|
| 首次订阅成功（PLUS 显示、具体到期时间、无二次购买） | UI/编排用注入 core + StoreKit Testing 系统购买/取消；真实服务端确认 N/A（Testing 交易非 Apple 签名） | **P0 必验**：季度/年度至少一档完整购买→服务端 memberships/tx→PLUS；记录脱敏证据 |
| POST 503 时自动刷新（D49） | 注入 503 + 可注入 GET active / 假时钟验证轮询与状态机 | 观察正常 ASSN 同步延迟 + 若自然出现 503 记录；可配合服务端日志验证 GET 行为（不设测试后门） |
| 自动续约（DID_RENEW、until 顺延、UI 更新） | 单测/ASSN 固定链模拟；StoreKit Testing 浓缩周期可验客户端形状 | **P0 必验**：季度档等待约 15 分钟，核对 `DID_RENEW`、`until` 顺延、UI 新日期、无重复交易/订阅入口 |
| 季度→年度升级 | StoreKit Testing + 注入确认 + 服务端单测 | **P0**：验证系统确认页、新交易/当前方案切 annual、until 更新 |
| 年度→季度降级 | 同上；注入 `pendingProductId` + 到期切换状态 | **P0**：验证 StoreKit 确认页、`pendingProductId` 显示与重复入口禁用；实际周期生效等待 Apple 沙盒（年度约 1h，按排期/可用 ASSN 固定链补证） |
| 恢复购买（成功/无购买/取消/503） | StoreKit Testing + 注入；取消/无购买全状态 | **P1**：含系统密码/认证弹窗取消静默、无可恢复、成功恢复 |
| 取消自动续订 | 注入 GET `autoRenew=false` UI | **P0/P1**：管理订阅取消→ASSN→GET 显示已取消/到期时间；到期后 FREE |
| 取消购买负向（P-5） | StoreKit Testing 系统页取消 | 下一次购买前重新安排；取消后确认无 POST/无状态变化 |
| 日期时间/价格 storefront | 单元测试格式与 displayPrice 透传 | 记录真机实际价格与本地时区格式；不硬编码金额 |
| 杀进程/冷启动 pending / 首屏 hydrate | Rust pending 单测 + UI 状态 tests（摘要/失败关闭/不闪 FREE） | 购买成功后杀进程场景（HF-05）：冷启动先 hydrate pending；已 active→PLUS，未完成→确认中且无二次购买 |

验收顺序：代码/单测评审 → 模拟器 UI 与客户端编排（含 StoreKit Testing）→ 真机沙盒 P0 → 证据与日志脱敏检查。真机证据不截图 Apple 认证页、不记录完整交易 ID/Apple 凭据。

**david 评审补充验收用例（必须纳入）**：切换时旧会员已 active 且 POST 503（升级/降级分别验证不提前成功/不释放 CTA）；其他账号 pending 不阻塞当前账号；无 `signedTransactionInfo` 的 ASSN 元数据事件；`lastTransactions` 多链/含未来降级交易/isUpgraded；`autoRenew=false` 后重新开启恢复 `pendingProductId`；web/manual 受保护会员在 iOS 无 StoreKit 切换/管理 CTA；过期状态 restore fallback（`latestTransaction` 不延长 until）；v0 无 tag 跨账号不自动重放/不销毁；恢复取消两种错误形态（StoreKitError 与 SKErrorDomain/NSURLErrorCancelled）均静默无状态变化；多 pending 条目全局 ≤10/min 配速。

### 10.5 staging 测试支持结论

**不提供** staging 交易验证后门或“测试交易”捷径；staging/production 服务端始终只信任 Apple Server API 校验结果。模拟器无法完成真实服务端确认的项在验收记录中标注 N/A + 原因；客户端逻辑用注入/单测覆盖，服务端逻辑用注入 Apple 响应/固定签名链覆盖。真机沙盒承担端到端确认。

---

## 11. 0.3.31 实现任务拆分与写域建议

> 以下写域互不重叠，可由主 PM 登记并行；共享构建清单（根 `Cargo.toml`/`package.json`/lock、共享 crate 清单/tsconfig）仍只由主 PM 修改。本设计预计**无需新增依赖**。

### Task S — 服务端会员元数据与 ASSN（可先并行）

- 写域：`server/migrations/0018_membership_details.sql`、`server/src/membership.ts`、`server/src/appstore-api.ts`、`server/src/appstore-notifications.ts`、`server/src/account-delete-worker.ts`、`server/test/{membership,membership-routes,appstore-api,appstore-notifications}.test.ts`（新增测试文件同目录）。
- 内容：§5 全部（B1 生效门禁 `effective/is_upgraded` + `app_store_renewal_state`；B2 必选 `fetchSubscriptionStatus` 同链/归属/歧义 503/无 active fallback；B3 元数据事件解析 `originalTransactionId`、`PREF UPGRADE` 生效、旧链隔离/乱序/autoRenew=false 保留目标；账号删除补删 renewal_state）；A/DTO 字段名按 §4.1 冻结；B/C 服务端侧保持 503 `Retry-After: 60` 与 429 `retryAfterMs` 行为、不新增 ErrorCode，测试断言错误头/体与不变量；不碰客户端/共享 UI 文件。
- 交付：迁移+单测/集成全绿（定向），说明测试输出；与部署/运维确认 staging ASC 沙盒通知 URL 配置（文档/配置不写私钥）。
- 依赖：冻结字段名（本设计）；无代码依赖 UI/壳。

### Task U — 契约 + 共享 UI（与 S 并行，契约字段先落或同批）

- 写域：`packages/contracts/src/membership.ts`、`packages/contracts/src/platform.ts`（仅类型说明）、`crates/keel-session/src/messaging/membership.rs`、`packages/ui/src/types.ts`、`packages/ui/src/membershipState.ts`、`membershipPurchase.ts`、`membershipI18n.ts`、`MembershipPage.tsx`、`MembershipPaywall.tsx`、`CoreProvider.tsx`、`SettingsScreen.tsx`（仅会员根行若需）、`packages/ui/src/membership.css`、`packages/ui/test/membershipState.test.ts`、`membershipPurchase.test.ts`（及新增 membership UI 测试）、`docs/contract/ipc-matrix.md`（仅 MembershipStatus/适配器相关行）。
- 内容：§3/§4/§7.2–§7.5/§7.7/§10.3；实现状态机（含两层状态：PLUS 切换保留当前卡）、单飞、verified 即启动 GET 轮询/刷新触发、恢复/购买流程、首屏 `pendingMembership` hydrate（等待 GET+摘要，失败关闭不闪 FREE）、展示防呆（B6 受保护来源只读、无 StoreKit CTA）、切换目标感知 CONFIRMING（B5，旧 active 不算成功）、同档/同 pending 目标守卫、pre-GET fail-closed、POST/GET 共享请求序号、i18n（`purchaseFailed` 等）与 UI 测试；更新契约类型：`MembershipStatus` 新字段、`PurchaseRestoreResult.cancelled?`、`PendingMembershipSummary`/`PendingMembershipContext`、`PurchaseAdapter.pendingMembership?`、`MembershipServer.membershipSubmitAppstore(request, context?)`；保存错误对象 `retryAfterMs` 并用于 429/503 退避；`pendingPlanChange` 本地 fallback marker；**在 `crates/keel-session/src/messaging/membership.rs` 暴露 canonical `account_tag(address)`（SHA-256，小写下规范化）供 Task I 调用**；恢复 outcome 显式区分 cancelled/no_purchases/restored/pending/active_existing/conflict/failed。
- **明确不改**：`packages/contracts/src/errors.ts`、`crates/keel-contracts/src/error.rs`（不新增 ErrorCode/ALL_ERROR_CODES）；不改 `client/ios/src-tauri/Cargo.toml` 或其他共享构建清单；不碰 `client/ios/src-tauri` 与 `server`。
- 依赖：字段名对齐 §4；shell `purchases_pending_membership` 与 submit context 由 Task I 实现；旧壳/测试缺少 `pendingMembership` 时按无 pending 兼容（生产 iOS 必须实现）。
- 注意：与 Steven 高保真 UI 设计稿（已 PASS）对齐文案/布局；不修改 `docs/design/storekit-subscription-states.md` 与 hifi 文件。

### Task I — iOS 壳（与 S/U 并行；契约类型合入后编译验证）

- 写域：`client/ios/src-tauri/src/purchases.rs`、`client/ios/src-tauri/src/commands.rs`、`client/ios/src-tauri/src/core.rs`、`client/ios/src-tauri/src/lib.rs`、`client/ios/src/core.ts`（仅 `membership_submit_appstore` 可选 context 透传）、`client/ios/src/purchases.ts`、`client/ios/src/purchases.test.ts`、`client/ios/src-tauri/gen/apple/Sources/keel-ios/StoreKitBridge.swift`（`restore` 取消映射；如探针需要额外 StoreKit 读取再评审扩写）。
- 内容：§7.5/§7.6 pending v1 迁移/清理/accountTag/context/`retryAfterMs`/`lastAttemptAt`、无 TTL、登出不清；**accountTag 用 Task U 的 `keel_session::messaging::membership::account_tag` 计算方法，提交发起时捕获、登出/切号推进 generation，v0 无 tag 条目 inert**；重试节奏 5/15/30/60/120/300 且每轮 `max(strategy, retryAfterMs)`；**账号级全局限流 ≤10/min、单飞/世代、Transaction.updates 与在途按 id 去重、staging 成功/清除/失败均 emit**；只读 `purchases_pending_membership` 摘要命令（无 ID/地址、未登录/unlocked 返回 false）；`membership_submit_appstore` 可选壳本地 `context`（不转发服务端）；`lib.rs` 两套 generate_handler 注册新命令；`PurchaseRestoreResult.cancelled`（Swift 覆盖 StoreKitError.userCancelled + 实测 SKErrorDomain/NSURLErrorCancelled，Rust parse_restore）；`map_bridge_error_code` 不变；`network_enable`/前台已有 `request_replay` 保持并测试；StoreKit finish 策略与 duress/删号/启动残留 wipe 清理保持；**不改 `Cargo.toml`**；Rust/Swift/JS 测试。
- 依赖：Task U 的 `PurchaseAdapter`/`PurchaseRestoreResult` 类型与 UI 调用约定（先合入或同批；不写 U 的文件）。
- 验证：`cargo test` 定向（iOS 壳 crate）、`swift` 编译/既有桥测试、JS `client/ios/src/purchases.test.ts`；无新依赖。

### 集成与验收（主 PM 串行收口）

1. 三任务合入后共享构建/typecheck/契约检查（`npm run check:contracts` 等）；服务端定向测试。
2. 模拟器验收（Steven 高保真落地后的 P1/P2 + 本设计 §10.4 模拟器列）。
3. 真机沙盒 P0（季度首订→自动续约→升级/降级→取消续订；恢复按 P1；记录实际 storefront 价格与压缩续订时间）。
4. 证据与日志脱敏检查；确认无 Apple 凭据/完整交易 ID 泄露。

### 风险/门禁清单

- [ ] ASC 两商品同订阅组且等级符合预期（季度→年度升级、年度→季度降级）；本地 `Keel.storekit` 与 ASC 一致。
- [ ] 真实沙盒探针确认升级/降级 StoreKit 返回值、POST 后状态 API 的 `lastTransactions`/`signedRenewalInfo` 字段与生效时间，锁定 §5.3 选择规则（特别是降级不提前切 tier）。
- [ ] staging Worker 接收 Apple 沙盒 ASSN（ASC 沙盒通知 URL）且生产/沙盒环境隔离；测试通知到达并记录 processed。
- [ ] 迁移 0018 在 staging/production D1 一次性可应用（不要求 ALTER 重跑幂等）；旧行为/保护来源/账号删除（含 renewal_state）无回归。
- [ ] 未引入 staging 测试后门；模拟器真实服务端项明确 N/A。
- [ ] 安全：pending v1 0600、无 token/完整地址、日志仅计数/错误码、Apple 凭据不入库/日志/证据。
- [ ] 契约边界：不新增 ErrorCode/ALL_ERROR_CODES、不改共享构建清单；`CONTRACT_VERSION` 仍 9；高保真 §9.2 A–F 已按 §13 对齐（命名差异已告知主 PM）。

---

## 12. 附：关键文件与符号索引（当前树）

- 契约：`packages/contracts/src/membership.ts`（`MembershipStatus`、`PurchaseRestoreResult`、`PurchaseAdapter`）；`crates/keel-session/src/messaging/membership.rs`（Rust DTO 与命令转发）；`client/ios/src-tauri/src/commands.rs`（`membership_*`/`purchases_*`）；`client/ios/src/purchases.ts`（平台适配器）。
- 服务端：`server/migrations/0016_app_store.sql`、新增 `0018_membership_details.sql`；`server/src/membership.ts`（`MEMBERSHIP_PRODUCTS`、`readMembership`、`applyAppStoreTransaction`、`handleSubmitAppStoreTransaction`）；`server/src/appstore-api.ts`（`fetchTransaction`、`fetchLatestSubscriptionTransaction`、`normalizeTransaction`）；`server/src/appstore-notifications.ts`（`APPLY_TYPES`、`parseNotification`、`applyNotification`、`isStaleNotification`）；`server/src/index.ts`（路由，不变）；`server/src/account-delete-worker.ts`（已删会员相关表）。
- iOS：`client/ios/src-tauri/src/purchases.rs`（`PENDING_RETRY_DELAYS_MS`、pending store、`request_replay`、finish）；`client/ios/src-tauri/src/core.rs`（前台/门开 replay、擦除清 pending）；`StoreKitBridge.swift`（`keel_storekit_purchase/restore/pending/finish`）。
- UI：`packages/ui/src/membershipState.ts`（`MembershipStore`、`startMembershipRefreshLoop`、`gateMediaSend`）；`membershipPurchase.ts`（`purchaseMembershipPlan`、`restoreMembershipPurchases`、`startPendingStoreDrain`）；`CoreProvider.tsx`；`MembershipPage.tsx`；`MembershipPaywall.tsx`；`membershipI18n.ts`。

---

## 13. 高保真 §9.2 契约阻塞项 A–F 对照签收（2026-12-20）

> 依据：`docs/design/membership-hifi-20261220.md`（Vera 终审 PASS，628 行）§9.2。本节为架构定稿，主 PM 可据此统一派发；UI 稿文件不改。

### A（HF-05 冷启动/杀进程待确认）— 采纳 shell 只读摘要方案

- **归属**：iOS 壳是 pending 持久化唯一属主；共享 UI 只读摘要 + 首屏 hydrate，不做第二份 UI pending 标记（避免双源分叉）。
- **契约/命令**：`PurchaseAdapter.pendingMembership?(): Promise<PendingMembershipSummary>`（§4.2）→ platform-only `purchases_pending_membership`；只读、不消费、不删除；按当前**已登录**账号 canonical `account_tag` 过滤（未解锁/未登录返回 `pending:false`；helper 由 Task U 在 keel-session 暴露，Task I 调用，不改 Cargo.toml）；返回 `pending/count/kind/productId/fromEntitlement/startedAt/retryAfterMs`，**不返回 transactionId/originalTransactionId/地址/token**。`membership_submit_appstore` 壳命令增加可选本地 `context`（`kind/productId/fromEntitlement`），只写 pending 文件，不转发服务端，core 命令账本不变；提交发起时捕获 `accountTag` 贯穿异步结果，登出/切号推进 generation。`lib.rs` 两套 `generate_handler!` 同步登记新命令。
- **首屏**：初始 `CHECKING`，并行等待首次 GET 与 `pendingMembership()`；任一未返回或摘要失败均不得渲染 FREE 购买入口；GET active→PLUS；pending true + GET inactive→CONFIRMING；pending false + GET inactive→FREE（详见 §7.6）。
- **清理**：v0 无 `accountTag` 旧条目 inert（不盖章/不自动重放/不进摘要/不销毁原文，仅 wipe 清）；v1 单条目在成功/永久拒绝后移除；账户/会话侧仅本地擦除、账号删除、duress/wipe、启动残留 wipe 清空文件；**登出/切号不清 pending 文件**；**取消旧草案 7 天 TTL**（有效条目保留至结算/擦除）。
- **重放**：`purchases::install`、前台 `handle_native_became_active`、`CoreState::network_enable`（`core.rs:1321`）已调 `request_replay`；`commands::network_enable` emit 事件；Task I 保持并补测试，不再启动第二条循环。
- **验收**：HF-05、HF-25、HF-04；owner：Task U（契约 helper/UI hydrate）/Task I（壳摘要、存储与 generation）。

### B（HF-15/21/23/18 取消/支付失败/429）— 部分纳入 0.3.31 平台适配器契约，不扩 ErrorCode

- **恢复取消**：`PurchaseRestoreResult.cancelled?: boolean`（§4.2）。Swift `StoreKitBridge.swift` 捕获 `StoreKitError.userCancelled` 及实测 `SKErrorDomain`/`NSURLErrorCancelled` 取消码，返回 `{ok:true,data:{transactionIds:[],originalTransactionIds:[],cancelled:true}}`；Rust `PurchaseRestoreResult`/`parse_restore` 增加 `cancelled` 默认 false；TS adapter 透传；共享 UI 恢复 outcome 显式区分 `cancelled/no_purchases/restored/pending/active_existing/conflict/failed`，`cancelled` 静默无错误/无状态变化。
- **购买取消/支付失败**：购买已由现有 `PurchaseResult.cancelled` 区分取消；其余 `purchase()` 异常/非取消失败（Swift `purchase_failed`、`INTERNAL`）由共享 UI 按调用阶段显示「购买未完成，请重试。」；切换失败保持原 PLUS 不降 FREE。恢复非取消失败按现有错误映射显示恢复失败文案。
- **429 `RATE_LIMITED`**：已是既有契约（`ErrorCode::RateLimited`、TS `"RATE_LIMITED"`、`CommandError.retry_after_ms`/`retryAfterMs`）；server 429 带 body `retryAfterMs` + `Retry-After`；kernel `code_error("rate_limited")→RateLimited` 并保留 `retry_after_ms`，transport body 优先/header fallback 已实现。共享 UI 新增错误细节 helper 保留 `retryAfterMs`（不再只取 code 丢弃），视为可重试、不显示失败；壳持久化并遵循该值，多条目按账号全局 ≤10/min 配速、单飞/世代、`Transaction.updates` 与在途按 id 去重。
- **不修改**：`crates/keel-contracts/src/error.rs`（`ErrorCode`/`ALL_ERROR_CODES`，保持 23 项）、`packages/contracts/src/errors.ts`、`map_bridge_error_code` 枚举映射；不新增 shared core command；不改共享构建清单。`PurchaseRestoreResult`/`PendingMembership*`/submit 本地 context 均为加性可选，`CONTRACT_VERSION` 仍 9。
- **验收**：HF-15、HF-21、HF-23、HF-18；owner：Task U（错误/取消 UI/outcome）/Task I（Swift/Rust/TS adapter、code 映射保持）。

### C（HF-04/18 重试与 `Retry-After`）— 采纳 503 `Retry-After: 60`

- **服务端**：保持现有 `appstoreUnavailable()` 的 `503` + `Retry-After: 60` 头（不新增 body 字段）；429 保持 body/header；不改变错误码。
- **壳**：每次等待 `max(strategyDelay, retryAfterMs)`，strategy 为 5/15/30/60/120/300s；`retryAfterMs` 来自 `CommandError.retry_after_ms`（503 header 60s / 429 body/header）；**不做上限截断**；错误不带 retryAfterMs 时清除该条目遗留下限；pending 持久化 `retryAfterMs` + `lastAttemptAt`，冷启动等待 `max(0, retryAfterMs-(now-lastAttemptAt))`。事件触发最小间隔 2s 且不早于 retry 截止。`Retry-After: 60` 使连续 503 时实际每轮至少 60s 才重发，低于 10/min 限流；多 pending 条目仍按账号全局令牌桶 ≤10/min、同时最多 1 个 POST 在途（429 全局冷却），`Transaction.updates` drain 与 purchase/restore 在途按 transactionId 去重且 staging 状态变化均 emit `keel:purchases-pending`。
- **GET 轮询**：**StoreKit verified 即立即启动（0s）**，与首次 POST 并行，不等 POST 返回/超时；2→5→10→30→60s 上限；独立退避、与普通刷新共享单飞；后台/锁屏/门关暂停，回前台/解锁/门开立即补一次；GET active 时**首购/恢复切 PLUS 并停轮询，switch 仅目标达成（升级 `productId/tier===target`，降级 `pendingProductId===target`）才停轮询/释放流程锁并弹成功横幅**，旧方案 active 仅更新快照；epoch 变更停止丢弃。
- **验收**：HF-04、HF-18；owner：Task U（轮询/UI）/Task I（retryAfterMs 持久化与回放）/Task S（断言 503/429 头体不变）。

### D（`autoRenew`/pending 只读字段）— 命名以架构契约为准

- **字段**：`MembershipStatus` 增加可选只读 `productId?: string`、`autoRenew?: boolean`、`pendingProductId?: string`（§4.1）；**不新增 `pendingTier`/`effectiveAt`**。`pendingProductId` 映射目标方案；当前周期结束/待生效时间使用当前 `until`；待生效仅由服务端 `pendingProductId` 驱动，2026-12-25 起 UI 本地 fallback `pendingPlanChange` 已退役（旧键仅清理不读取）。若后续确需独立 `effectiveAt`，另行加性扩展。
- **未知回退**：`autoRenew` 缺失/旧服务端时不显示任何续订状态 pill、**不显示「到期后自动续订」**，只显示方案 + 具体到期时间 + 管理订阅 + 通用说明「续订与取消由 App Store 管理」（对齐 HF-27/HF-35）。
- **验收**：HF-11、HF-27、HF-33、HF-34、HF-35；owner：Task S（返回）/Task U（展示/fallback）。

### E（ASC 订阅组等级与沙盒验证）— 已定门禁，且修正降级判据

- 发布前核对 ASC：两商品同订阅组、年度高于季度（本地 `Keel.storekit` 年度 groupNumber 2 > 季度 1）；若实际相反，先调整配置或反转 UI 说明，不能只改文案。
- 真机沙盒双向各一次，记录实际生效时间、`tier`/`until` 变化与确认页文案；验收 HF-09/10/11/33。
- **架构修正（相对高保真 §9.2-E 的 `MAX(expires_date)` 假设）**：现有服务端以 `MAX(expires_date)` 统一决定 `until` 与方案；降级预交易可能不是当前有效交易，不能据此提前切 `tier`。Task S 的 POST 校验必须调用必选 `AppStoreLookup.fetchSubscriptionStatus`（`lastTransactions` 当前有效交易 + `signedRenewalInfo`），按同链/归属/排除 revoked/isUpgraded/expired/future 规则确定 `activeTransaction`（>1 歧义 503，无 active 回退 latest），当前 `productId/tier` 仅由 active 或生效 ASSN 事件决定；降级预交易以 `effective=0` 入库且只更新 `pendingProductId`，后续生效事件再提升 `effective=1`。真实降级 payload/生效时间先做沙盒探针确认后冻结解析规则（§5.3/§5.4）。账本仍记录合法交易，`until`/保护来源语义不变；`fetchSubscriptionStatus` 必选后全部旧测试注入（含 `server/test/membership-routes.test.ts`）须更新，禁止走真实网络。
- owner：主 PM/ASC 管理员 + 真机验收 + Task S。

### F（旧 pending 数据迁移）— 按 §7.6/Q6

- v0 无 `accountTag` 条目 **inert**（不盖章、不自动重放、不进摘要、不删除不 finish 原文；仅本地擦除/删号/duress/启动残留 wipe 清空）；v1 有效条目由 `account_tag` helper 生成 tag、按当前已登录地址过滤、提交发起捕获 tag + 登出/切号推进 generation；无法识别的旧键（含 DAF 2 条）丢弃，只记录计数；整文件损坏隔离重建；不依赖旧键；v1 有效条目不做 7 天 TTL；服务端成功/永久拒绝才移除，登出/切号不清；StoreKit `unfinished`/`updates` + 恢复购买兜底；不记录 ID/地址原文。验收：真机升级安装 + HF-05；owner：Task U（`account_tag` helper）/Task I。

### 与高保真 §9.2 的差异汇总（供主 PM 统一派发）

1. A：采用 shell 只读摘要命令 `purchases_pending_membership`（不是 UI 独立持久标记）；摘要**不含交易 ID**；按当前**已登录**账号 canonical `account_tag` 过滤（未解锁/未登录返回 false）；context 由 submit 可选本地参数写入 pending；v0 无 tag 旧条目 inert（不盖章/不自动重放/不摘要/不销毁）；取消 7 天 TTL。
2. B：**不新增 ErrorCode/ALL_ERROR_CODES**；恢复取消走加性 DTO `cancelled?`（Swift 识别 `StoreKitError.userCancelled` + `SKErrorDomain`/`NSURLErrorCancelled`），购买取消沿用 `PurchaseResult.cancelled`，429 沿用既有 `RATE_LIMITED` + `retryAfterMs`；`map_bridge_error_code` 不扩展枚举；恢复 outcome 显式区分各态。
3. C：采纳 `Retry-After: 60`，写入 pending 并按 `max(strategy, retryAfterMs)` 执行；多条目账号级全局 ≤10/min 配速 + 在途去重；GET verified 立即启动并与 POST 并行。
4. D：字段名为 `productId?`/`autoRenew?`/`pendingProductId?`，无 `pendingTier`/`effectiveAt`；`autoRenew` 未知不显示任何续订状态 pill。
5. E：降级当前方案以 Apple 订阅状态必选 `fetchSubscriptionStatus` 的当前有效交易 + `signedRenewalInfo` 为准；`effective/is_upgraded` 门禁防预交易提前生效；沙盒探针为门禁。
6. F：v0 无 tag 条目保留原文但不盖章/不自动重放/不摘要，有效 v1 条目不做 7 天 TTL。

---

## 14. david 评审回填（B1–B6 + 其他建议，2026-12-20）

> 对应 david 对 581 行版（SHA `5282b5bd…`）的评审：Q1 PASS、Q2 PASS、Q3 条件通过、Q4 条件通过、Q5 PASS、Q6 阻塞、Q7 PASS；B1–B6 阻塞项已按下表回填，其余建议逐条处理。最终稿以本文件当前 SHA/行数为准。

| 编号 | 问题摘要 | 处理 | 落点/验收 |
|---|---|---|---|
| B1 | 降级预交易与旧 `MAX(expires_date)` 会提前切 tier/规则不清 | `app_store_transactions` 加 `effective`（只增）/`is_upgraded`（粘性）；active ledger 统一过滤 `effective=1 AND is_upgraded=0 AND revocation_date IS NULL`；`applyAppStoreTransaction` options `{clearRevocation?,effective?,isUpgraded?}` 缺省保持旧行为；降级预交易 `effective=0` 不改 until/tier/product_id；新增 `app_store_renewal_state`；账号删除补删 | §5.1/§5.2、§10.1、Task S（含 `account-delete-worker.ts`） |
| B2 | `fetchLatestSubscriptionTransaction` 不足以判定当前方案；多链/歧义/未来交易 | `AppStoreLookup.fetchSubscriptionStatus` 必选（全部注入测试更新，含 `membership-routes.test.ts:53-60`，禁止真实网络）；返回 `AppStoreSubscriptionSnapshot`；同链过滤 renewal.originalTransactionId、归属 token、排除 revoked/isUpgraded/expired/future；>1 或歧义 → 503 不写半套；0 active 回退 latest；`signedDate` 缺失不写元数据 | §5.3、§10.1、§10.4（david 补充用例）、Task S |
| B3 | ASSN 无交易载荷/元数据事件无法解析 originalTransactionId；UPGRADE/DOWNGRADE/旧链/乱序 | 解析 `signedRenewalInfo.originalTransactionId/signedDate/autoRenewStatus/autoRenewProductId`；地址优先 token 否则原交易链查 ledger（含历史/effective=0）→ accounts，冲突 orphaned；元数据只写该 original 所属地址的 renewal_state（乱序可先写表）；`APPLY_TYPES` 带 renewal meta 且 effective=true；`RENEWAL_META_TYPES` 含 DID_CHANGE_RENEWAL_STATUS/PREF；`PREF UPGRADE` 若有合法交易按权益事件生效（受 effective 门禁），DOWNGRADE/无交易仅元数据；字段级 signedDate 单调 `>=`；旧链不覆盖新链；autoRenew=false 保留目标，重新开启恢复 pendingProductId；同事件交易+元数据同批写 | §5.4、§5.2、§10.1、Task S |
| B4 | `accountTag` 客户端无 sha2 依赖、v0 无 owner 跨账号、异步落盘竞态、首屏过滤 | `account_tag(address)` canonical SHA-256 helper 放 Task U（`crates/keel-session/src/messaging/membership.rs`），Task I 调用不改 Cargo.toml；摘要/冷启动/replay 共用当前**已登录**地址过滤；提交发起捕获 tag 贯穿异步结果；登出/切号推进 replay generation；v0 无 tag 条目 inert（不盖章/不自动重放/不摘要/不销毁） | §7.6/§7.7、§10.2/§10.3、Task U/I、§13-A/F |
| B5 | 切换旧 active 被误判完成、同档/同 pending 重复、本地过期可绕 pre-GET、POST/GET 乱序覆盖 | `CONFIRMING` 目标感知：switch 必须 `active && (productId===target || pendingProductId===target)` 才完成，旧方案 active 保持流程锁/PLUS 当前卡+同步叠加/快速轮询；`purchaseMembershipPlan(plan,deps,{action,currentStatus})` 拒同档/同 pending；本地 `until<=now` 购买前必须 pre-GET，失败/超时 fail-closed 禁用购买；GET/POST 写回共用 `(epoch,requestSeq)`，旧 GET 不覆盖新 POST | §3.3、§7.2、§10.3 |
| B6 | 受保护来源/缺 productId 在 iOS 仍出现 StoreKit CTA | `storeKitManaged = active && source==="ios" && productId 非空字符串 && tier/productId 已知`；非受管来源（web/manual/缺 productId）仅只读展示，无订阅/切换/管理订阅/恢复购买 CTA；tier 未知不显示变更卡 | §3.3、§7.1、§10.3、§10.4（david 用例） |
| 其他 | `platform.ts` 类型说明、`lib.rs` 两套 handler、`account-delete-worker`、迁移非幂等说明、restore outcome、Swift 取消多形态、`Retry-After` 传输已存在、全局配速/去重、多条目摘要选择/`retryAfterMs` 剩余语义、登录判定不能以 vault 解锁地址代替 | 分别纳入 Task U（platform/types、摘要选择规则/剩余等待）、Task I（lib.rs 登记、Swift 取消、generation/全局配速/去重、显式 logged_in 判定）、Task S（account-delete-worker、迁移测试仅新库+0017→0018 一次不承诺 ALTER 重跑）、§4.2/§5.1/§7.3/§7.5/§10.1–10.4 | §4.2、§5.1、§7.2/§7.3/§7.5–7.7、§10、§11、§13 |

---

## 15. 变更记录（2026-12-20 追加，不改正文冻结基线）

- **变更来源**：主 PM 评审衍生点（bob 发现壳重放永久失败 400/409 后错误码未到 UI），主 PM 裁定并经总架构师确认，Task U/I 执行；正文冻结基线（§1–§14，746 行）不变，仅追加本节。
- **加性字段**：`PendingMembershipSummary`（§4.2）新增可选非敏感 `lastError?: "INVALID_INPUT" | "MEMBERSHIP_CONFLICT"`；`purchases_pending_membership` 摘要返回该账号最近一次壳重放永久失败码（清 pending 条目后保留，无需交易 ID/地址/token）。
- **约束**：
  1. 仅允许上述两个枚举值，不携带 transactionId/originalTransactionId/错误原文/地址/token；按发起时捕获的 `accountTag` 与当前 `logged_in` 过滤，未解锁/未登录/非当前账号不返回。
  2. 生命周期：同账号下一次发起购买/恢复、成功结算或本地 wipe/删号/duress 时清除；`pending=false` 时可与 `lastError` 并存；UI 按 `(epoch, accountTag, lastError)` 每次失败只消费一次，避免冷启动重复提示。
  3. UI 文案：`INVALID_INPUT`→交易校验失败，`MEMBERSHIP_CONFLICT`→订阅绑定其他账号/恢复购买提示；展示前后触发权威 GET 对账，不写成第二套权益或本地 marker。
  4. 不改 `ErrorCode`/`ALL_ERROR_CODES`、`CONTRACT_VERSION` 保持 9、不改共享构建清单、不碰 server；测试补 400/409 清 pending 后返回 `lastError`、下次购买/恢复清空、切号/登出/未登录不返回、`pending=false+lastError` 冷启动只提示一次且不误判 FREE 可购买态。
- **范围**：仅平台适配器加性可选字段与 Task U/I 的摘要/UI 处理；服务端 wire 与核心命令不变。无需返工 david 已闭合的 B1–B6。
