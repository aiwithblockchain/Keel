# Keel · 会话内「需要会员」弹窗设计评审与方案（2026-12-21）

> **状态**：**已确认（2026-12-21，主 PM 审阅通过，用户已全权委托）**，总架构师只读复核 **PASS**（实现必须落实项 A–F 已写入 §3.5 / §3.6 / §3.7 / §3.9）：Q1/Q2/Q3 全部按方案 A 终稿执行；`membership-hifi-20261220.md`、`ui.md`、`prototype.md` 对应条目已同步，§5 为已确认项。本轮只更新设计文档与高保真，**不改实现代码、不改已定稿的会员页 v4 交易逻辑**。实现排期：与导出恢复短语优化一起排在 union 4409 共享 UI 批完成并评审后，由单一共享 UI 实现者串行实施；`membershipI18n.ts`、`membership.css` 及相关 tests 含 **0.3.47 未提交改动，必须保留**；改动后跑全量 UI 测试并送 bob/Rhea 复核；不动 `MembershipPage.tsx` / `membershipPurchase.ts` / `membershipState.ts` 逻辑（除非评审确需）。
>
> **用户反馈**：FREE 用户在会话中点发送图片/语音触发「需要会员」弹窗，弹窗里直接有「订阅 — $359.99」「恢复购买」「暂不」（截图 41）。用户质疑：FREE 用户购买时是否应该跳转到会员管理的详情页，而不是在弹窗里直接购买/管理会员？
>
> **高保真对比**：[membership-paywall-hifi-20261221.html](membership-paywall-hifi-20261221.html)（终稿：深/浅色、中/英文、现状 vs 方案 A、跳转后的会员页与 Android 对齐态）。
>
> **依据**：现行会员页 v4 规格 [membership-hifi-20261220.md](membership-hifi-20261220.md)（§2.2 状态矩阵、§3.2 FREE、§3.4 PROCESSING、§3.9 边界、§4 文案）、[ui.md](ui.md)（§2.10 媒体、§2.15 Quiet Dock、§5 弹层、§6.3 会员页、§12）、[prototype.md](prototype.md)（CH 输入区与会员关系）；实现 `packages/ui/src/MembershipPaywall.tsx`、`ChatScreen.tsx`、`MembershipPage.tsx`、`AppTabs.tsx`、`SettingsScreen.tsx`、`membershipI18n.ts`、`i18n.ts` 及对应测试。

---

## 1. 评审结论摘要

1. **弹窗直接卖年度订阅，确实绕过了详情页的关键上下文**：
   - 详情页有两档方案（年度 US$359.99 / 季度 US$105.99），弹窗只售年度一档，用户在「发送被拦」的当下点一次「订阅 — $359.99」就直接进入年度订阅确认，**看不到季度档，也没有方案选择**；
   - 详情页的地址绑定说明（`addressBindingNote`）在弹窗里完全没有；
   - 详情页的条款/隐私入口在弹窗里也**实际不显示**（`ChatScreen` 没有传 `onOpenDoc`），而弹窗本身也没有完整的价格周期/续订条款块；
   - 弹窗正文把「会员门槛解释」和「自动续订/取消条款」混在一起，既不像完整的购买页，也不是干净的拦截说明。
2. **购买、恢复、管理应统一收敛到会员详情页**：弹窗只回答「为什么被拦、现在能做什么、去哪里继续」，不再承担下单、恢复或管理。年度/季度选择、地址绑定说明、条款/隐私、恢复购买、管理订阅/切换方案、跨端只读说明全部只在会员详情页出现。
3. **推荐方案 A（说明 + 导航）**：
   - 弹窗标题「需要 Plus 会员」；正文说明「接收消息和发送文字永远免费。发送图片或语音消息需要 Plus 会员。」；
   - 主按钮「查看会员方案」→ 关闭弹窗并切到 **设置 Tab → 会员页**；次按钮「暂不」关闭；
   - 移除弹窗内的价格、「订阅 — $359.99」、「恢复购买」、产品加载与购买/恢复逻辑；不再传 `onOpenDoc`；
   - 会员页在跳转后实际可见恢复购买与条款/隐私，因此恢复能力不会消失，只是收敛到唯一入口。
4. **Android 当前没有购买通道，应与 iOS 统一「说明型」弹窗但不显示购买 CTA**：同一共享弹窗与标题/正文，Android 只显示平台说明与「关闭」，不引导到一个没有方案/没有购买按钮的会员页；等 Android Play Billing 接入后，直接启用同一个「查看会员方案」CTA，无需再做一次 IA 改动。桌面/Web 同理（仅平台说明 + 关闭）。
5. **影响面集中在共享 UI**：`MembershipPaywall.tsx`、`ChatScreen.tsx`、`AppTabs.tsx`、`SettingsScreen.tsx`、`membershipI18n.ts`、`i18n.ts` 与相关测试；导航桥接复用既有 `AppTabs` → `SettingsScreen` 跨 Tab 入口模式（参照 `accountEntry` token），不 push/pop Chats 栈、不重置 Settings key。不改壳、契约、服务端、StoreKit / Play Billing 逻辑，不改已 PASS 的会员页 v4 方案 A 实现。

---

## 2. 现状核对与问题清单

### 2.1 截图与代码对照

截图 41 可见：会话页「Otis 0346」输入区被会员门槛拦截，弹出「需要会员」模态；正文为自动续订订阅说明；三个全宽按钮依次为 Signal 主按钮「订阅 — $359.99」、次按钮「恢复购买」、次按钮「暂不」。

只读核对现行实现（2026-12-21，行号以当前主树为准）：

- `packages/ui/src/MembershipPaywall.tsx:24-32`：`paywallActions` 只要 `canPurchase && onUpgrade` 就给出升级入口；`restore` 恒为 `true`。
- `MembershipPaywall.tsx:117-137 / 202-248`：主按钮价格取 `product?.displayPrice ?? controller.productsView()?.annual?.displayPrice`，点击直接 `controller.purchase("annual")`；「恢复购买」直接 `controller.restore()`；组件独自处理购买/恢复的 `startedRef`、`sawProcessingRef`、确认中自动关闭与错误/离线/不可购买提示（`ChatScreen` 传入的 `onUpgrade`/`onRestore` 只是空回调能力开关，见 `ChatScreen.tsx:4552-4555`）。
- `MembershipPaywall.tsx:292-357`：标题 `paywallTitle`（「需要会员 / Membership required」）、正文 `paywallBody`（自动续订 + App Store/Google Play 管理说明），以及 active/checking/processing/notice/offline/error 只读提示；`MembershipPaywall.tsx:359-426` 输出订阅 / 恢复 / 暂不，条款/隐私仅在传入 `onOpenDoc` 时显示。
- `packages/ui/src/ChatScreen.tsx:4545-4558`：会话渲染 `MembershipPaywall` 时只传 `product={paywallProducts?.annual ?? null}`、`canPurchase`、`onUpgrade`、`onRestore`、`onClose`，**没有传 `onOpenDoc` 或会员页导航回调**；`ChatScreen.tsx:447-454 / 779-801` 为弹窗价格预加载 StoreKit 商品；`ChatScreen.tsx:1600-1627` 另有一套「弹窗内购买/恢复结果回传为会话 toast」逻辑，直购移除后一并退役。
- `packages/ui/src/ChatScreen.tsx:768-775 / 1013-1029`：被拦截时 iOS 开付费墙，非 iOS 写 `membersOnly` 状态；`ChatScreen.tsx:3417-3431` 的 Android/非 iOS 提示为「媒体功能仅限会员 / 当前账号暂时无法发送图片或语音，文字消息不受影响。」+「关闭」；`membersOnly` 还影响 `memberLocked`（3016-3022）与附件菜单条件（3830）；`memberLocked` 同时已由授权 `expired` 判定（3018-3021）。`chat.membersOnlyShort` 用于 composer 锁标记与 `showMemberGate` toast（1697/3022），保留。
- `packages/ui/src/MembershipPage.tsx:136-160 / 575-577 / 622-669 / 671-819 / 821-846`：会员详情页 v4 才具备完整购买上下文——「升级到 Plus」标题、地址绑定说明、年度/季度方案卡、订阅按钮、恢复购买文字入口、自动续订说明、条款/隐私链接；PLUS 态另有管理订阅/切换方案/跨端只读说明。
- **跨 Tab 导航现状**：`packages/ui/src/AppTabs.tsx:158-190` 管理 `tabs`、`settingsKey` 与 `accountEntry`；`AppTabs.tsx:434-444` 的 `openShareAddress` 用递增 token 设置 `accountEntry` 并 `activateTab(current,"settings")`；`AppTabs.tsx:698-716` 让 Chats/Settings 两个 tab panel 一直挂载（非当前 Tab 仅 `hidden`）；`SettingsScreen.tsx:243 / 417-427` 用 effect 响应 `accountEntry` 并 `setPage("account")`；`SettingsScreen.tsx:565-570` 在 `page === "membership"` 时加载 StoreKit 商品；`SettingsScreen.tsx:1175-1186 / 1849-1852` 与 `packages/ui/src/settingsBack.ts:46-47` 规定 account/membership 返回均回归设置根页。当前**没有**从 ChatScreen 直达会员子页的桥接，需要新增（§3.5 / §3.9）。
- `packages/ui/src/membershipPurchase.ts:289-301`：`canPurchaseMembership` 当前仅 `platform.kind === "ios"` 且有 StoreKit 能力时为真；`client/android/src/core.ts:209-212` 明确注释 Android 无购买通道。
- 规格自相矛盾：`docs/design/prototype.md:362` 与 `ui.md:307` 写「升级统一走 Settings → Membership」，但 `ui.md:879` 的付费墙条目又写「独立于会员页、只售年度一档、按钮带价格」；本次现状即按后者实现。

### 2.2 问题清单

| # | 级别 | 问题 | 影响 / 根因 |
|---|---|---|---|
| 1 | **P1** | **绕过套餐选择**：弹窗只售年度 US$359.99，详情页的季度 US$105.99 不可见、不可选 | 在「媒体被拦」的当下，一次点击即进入年度订阅确认；用户未必知道有季度档，属于信息不完整的订阅决策 |
| 2 | **P1** | **绕过购买前上下文与合规入口**：无地址绑定说明、无条款/隐私链接（`ChatScreen` 未传 `onOpenDoc`），购买页要素只剩价格与一段压缩正文 | 订阅权益绑定地址、换地址无法使用等重要提醒缺失；条款/隐私入口在真正下单的界面不可达；购买界面与详情页不一致 |
| 3 | **P1** | **同一套购买/恢复逻辑存在两个入口**：弹窗与会员页各自有订阅/恢复、价格、确认中/失败/离线/不可购买分支 | 两处状态与文案容易继续漂移；弹窗只处理年度产品，详情页处理两档；维护与测试成本翻倍 |
| 4 | **P1** | **规格口径冲突**：`prototype.md` / `ui.md` 多处写「升级统一走 Settings → Membership」，`ui.md:879` 付费墙条目却保留「独立年度直购」 | 设计基线与实现一致但不自洽；此次用户质疑正指向该冲突 |
| 5 | **P2** | **拦截时刻的推销压力**：用户刚要发图/语音，弹窗把带价格的「订阅」放在第一按钮，下面才是「暂不」 | 把功能门槛弹窗变成高压力 upsell；删除套餐上下文后更显得像诱导年度下单 |
| 6 | **P2** | **恢复/管理分散**：弹窗有「恢复购买」，管理订阅只在会员页/系统页；弹窗正文却在讲管理取消 | 用户想恢复或管理时不知道应该看哪一面；管理入口实际上不在弹窗中 |
| 7 | **P2** | **iOS / Android 解释不一致**：iOS 弹窗直接卖年度，Android 只有「媒体功能仅限会员」inline notice，普通平台提示也没有 Plus/免费权益语义 | 同一个被拦截场景在不同平台看到完全不同的产品解释与后续动作；后续 Android 接入 Play Billing 还得重做一次交互 |

### 2.3 安全、隐私与计费核对

- 本次评审不改变任何权益判定与安全失败关闭逻辑：服务端 `403 membership_required`、本地 media gate（iOS/Android 仅 `expired` 拦截）与 `gateMediaSend` 保持原样。
- 不新增/修改 StoreKit、Play Billing、服务端契约或价格来源；价格仍只来自 StoreKit `displayPrice`，且只在会员详情页展示。
- 弹窗去掉直接下单/恢复与产品拉取，减少一个购买入口与一份交易状态机；不存在助记词/密码/私钥展示或日志变化，无 `FLAG_SECURE` 影响。

---

## 3. 推荐方案 A：弹窗只解释与导航，购买/恢复/管理统一在会员详情页

### 3.1 设计原则

1. **单一交易主面**：所有订阅（年度/季度）、恢复购买、管理订阅、切换方案、条款/隐私、地址绑定说明只在会员详情页；门槛弹窗永不直接下单或恢复。
2. **门槛弹窗只做三件事**：说明为什么被拦（图片/语音需要 Plus）、说明什么仍然免费（接收消息、发送文字）、给出唯一去会员页的路径 + 暂不关闭。
3. **不带价格、不加载商品、不出现「订阅 — $…」**：从拦截弹窗里移除价格与 StoreKit 产品读取，不制造「被拦时一键下单」的压力。
4. **文案用词与 v4 会员页一致**：使用「Plus 会员 / Plus membership」「接收消息」「发送文字」「发送图片或语音消息」；不把自动续订/商店管理条款塞进门槛说明，这些留在会员页的购买区。
5. **平台能力感知**：仅当会员页确实提供方案/购买 UI 的平台显示「查看会员方案」CTA（当前为 iOS）；Android 当前无购买通道，只显示同款说明弹窗 + 平台说明 + 关闭，不提供进不去的购买入口。未来接入 Play Billing 后直接启用同一 CTA。

### 3.2 推荐弹窗（iOS FREE，375 / 390）

```text
┌──────────────────────────────────────┐
│ 需要 Plus 会员                        │  ← h2，17px，与既有 dialog 一致
│                                      │
│ 接收消息和发送文字永远免费。          │  ← 正文 12px，--text-muted，1.55 行高
│ 发送图片或语音消息需要 Plus 会员。    │
│                                      │
│ 可在会员页选择方案或恢复购买。        │  ← 新增引导说明（仅显示 CTA 时渲染）
│                                      │
│ [          查看会员方案            ]  │  ← Signal 主按钮，全宽，iOS ≥44pt
│ [              暂不                ]  │  ← 次按钮，全宽，iOS ≥44pt
└──────────────────────────────────────┘
```

- 不显示：价格、「订阅 — $…」、「恢复购买」按钮、管理订阅、条款/隐私链接、自动续订长段落、离线/购买失败/不可购买提示、平台说明（iOS `membershipPlatformNote` 本就返回 `null`）。
- 弹窗仍是 `role="dialog" aria-modal="true"`，保留现有焦点捕获、Escape/系统返回/点遮罩关闭与关闭后焦点回原触发控件；`暂不` 关闭后留在会话。
- English 对应：

```text
Plus membership required

Receiving messages and sending text are always free. Sending photos or voice messages requires Plus membership.

Choose a plan or restore purchases on the membership page.

[ View membership plans ]
[ Not now ]
```

### 3.3 各状态与平台规格

| 场景 | 标题 / 正文 | 主体提示 | 按钮 | 行为 |
|---|---|---|---|---|
| **iOS FREE（可展示方案：`canViewPlans=true`）** | `paywallTitle` + `paywallBody` | `paywallRedirectNote`（小字） | 主：`paywallViewPlans`「查看会员方案」；次：`paywallNotNow`「暂不」 | 主按钮：`onClose()` 关闭弹窗 → 切到设置 Tab 并打开会员页；次按钮/遮罩/系统返回：仅关闭，留在会话 |
| **Android FREE（当前无购买 UI）** | 同上标题 / 正文 | 既有 `androidNote`（「会员由 Google Play 管理；本设备仅显示当前状态。」）作为小字说明；**不显示** `paywallRedirectNote` | 仅 `t.close`「关闭 / Close」 | 关闭后留在会话；不显示禁用/假的购买按钮，不跳到只有平台说明的会员页 |
| **桌面 / Web（服务端 403 等）** | 同上标题 / 正文 | 既有 `desktopNote` 作为小字说明 | 仅 `t.close`「关闭 / Close」 | 同上；不提供购买 CTA |
| **iOS 无 StoreKit 能力（异常环境）** | 同上标题 / 正文 | 既有 `purchaseUnavailable` 小字说明 | 仅 `t.close`「关闭 / Close」 | 与无购买平台一致；不显示「查看会员方案」，避免进入无方案/无购买按钮的会员页 |
| **CHECKING / CHECK_FAILED** | 同上标题 / 正文 | 保留既有 `checkingStatus`；失败时保留 `checkingFailed` +「重试」`checkingRetry`（只查询状态，不涉及购买） | 仅：`paywallNotNow`「暂不」 | 不显示价格/订购/恢复；不出现会员页 CTA |
| **PROCESSING / PLUS（只读状态）** | 同上标题 / 正文 | 保留既有处理中 / 已生效 `statusActive(fullUntil)` 只读提示 | 主：`paywallViewStatus`「查看会员状态」→ 会员页（需 `onOpenMembership`）；次：`paywallNotNow`「暂不」 | 不显示价格/订购/恢复；若**打开时非 PLUS、打开期间权威状态变为 PLUS** 则自动关闭弹窗，避免继续显示「需要 Plus 会员」；若打开时已是 PLUS，则保持只读状态页不自动关闭 |
| **弹窗打开期间状态变为 PLUS** | — | — | — | 仅当打开时状态不是 PLUS 才自动关闭；不再保留原 `startedRef` / `sawProcessingRef` 的「本弹窗发起购买后确认中自动关闭」逻辑（弹窗已不发起购买） |

补充规则：

- **移除的弹窗能力**：`paywallActions` 导出、`controller.purchase("annual")`、`controller.restore()`、`product`/`price`、`store.purchaseBlocked`、离线/购买错误/不可购买提示（`purchaseUnavailable` 仅在 iOS 无 StoreKit 的异常环境作为平台提示）、`onUpgrade`/`onRestore`/`onOpenDoc` 旧义，以及弹窗内恢复/购买 notice 与 `ChatScreen` 的弹窗结果 toast 回传。仅保留只读状态展示（`refreshNow` + `store` 快照）、重试查询（`retryStatus`）、关闭与跳转会员页。
- **CTA 平台判定**：`MembershipPaywall` 新增显式只读 prop `canViewPlans: boolean`（由 `ChatScreen` 传 `membershipCanPurchase`，即 `canPurchaseMembership(platform, core)`）；只有 `top === "FREE" && canViewPlans && onOpenMembership` 时显示「查看会员方案」+ `paywallRedirectNote`。未来 Android 接入 Play Billing 且 `canPurchaseMembership` 变为真时，同一 CTA 自动启用，不改弹窗 IA。
- **Android/桌面/WEB 统一为说明弹窗**：将 `ChatScreen` 现有 `membersOnly` inline notice（`media-members`）与平台分支统一为同一个 `MembershipPaywall` 说明弹窗，不再一套弹窗、一套 inline notice。拦截条件（本地 `gateMediaSend` 与 403 `membership_required`）本身不变。
- **弹窗状态与 composer 锁分离**：`ChatScreen` 用 `paywallOpen` 统一表示拦截弹窗；移除 `membersOnly` state 后，`memberLocked` 仍由既有授权判定（iOS/Android + `membershipEnforced` + `phase() === "expired"`）驱动虚线边/Brass 点与无障碍后缀；附件菜单条件从 `!membersOnly` 改为 `!paywallOpen`（并在打开拦截弹窗前关闭附件菜单），避免弹窗叠在附件面板上。`chat.membersOnlyShort` 保留给 composer 锁标记与 `showMemberGate` 短 toast。
- **标题与正文不夹带平台分支**：Android 不加「本设备暂不支持购买」等新术语，仅用既有 `androidNote`，与 v4 会员页 FREE Android 的既有说明一致；也不显示指向会员页的引导句（因为当前 Android 会员页没有方案/恢复）。
- **不显示条款/隐私**：门槛弹窗不再销售，不需要条款/隐私链接；真正的下单界面（会员详情页）已有 `onOpenDoc` 条款/隐私入口，避免重复与「ChatScreen 未接线」的缺口。

### 3.4 文案与 i18n 变更

所有新增/改值同时写入 `membershipI18n.ts` 的 `en` 与 `zh-Hans`：

| 键 | English | 简体中文 | 处理 |
|---|---|---|---|
| `paywallTitle` | Plus membership required | 需要 Plus 会员 | 改值（原「Membership required / 需要会员」） |
| `paywallBody` | Receiving messages and sending text are always free. Sending photos or voice messages requires Plus membership. | 接收消息和发送文字永远免费。发送图片或语音消息需要 Plus 会员。 | 改值（移除自动续订/商店管理长句） |
| `paywallViewPlans` | View membership plans | 查看会员方案 | 新增（主 CTA，iOS 等可展示方案的平台） |
| `paywallViewStatus` | View membership status | 查看会员状态 | 新增（仅非 FREE 异常/只读状态使用） |
| `paywallRedirectNote` | Choose a plan or restore purchases on the membership page. | 可在会员页选择方案或恢复购买。 | 新增（仅当显示 `paywallViewPlans` CTA 时渲染） |
| `paywallNotNow` | Not now | 暂不 | 保留不改 |
| `paywallRestore` | — | — | 移除（弹窗不再有恢复按钮；会员页用 `restore` 键） |
| `androidNote` / `desktopNote` | 既有文案 | 既有文案 | 复用，不改值 |
| `chat.membersOnlyTitle` / `chat.membersOnlyBody` | — | — | 统一弹窗后移除（旧「媒体功能仅限会员」inline notice 不再使用）；`chat.membersOnlyShort` 保留，用于 composer 锁标记与既有短 toast，测试值不变 |

- 复用既有只读状态键：`checkingStatus`、`checkingFailed`、`checkingRetry`、`checkingRetrying`、`statusActive`、处理中相关键（`confirmingTitle`、`awaitingTitle`、`restoring` 等）继续按现状在弹窗只读提示中使用；不再使用的 `paywallRestore` 与 `chat.membersOnlyTitle/Body` 需同步清理类型、双语文案与测试断言。`offlineNote`、`restoreNone`、`restoreStagedNotice` 等交易/恢复提示不再出现在弹窗，仍保留给会员页既有流程。
- 会员页的 `subscribe` / `subscribeWithPrice` / `restore` / `restoreHint` / `addressBindingNote` / `autoRenewNote` / `termsLink` / `privacyLink` 等键**全部保持不变**。
- **文件与排期**：`membershipI18n.ts` 由本批共享 UI 改动；`i18n.ts` 当前由 union 在做 4409，本批实现须等 4409 完成并评审后由同一共享 UI 实现者串行修改 `i18n.ts`（移除 `chat.membersOnlyTitle/Body`，保留 `chat.membersOnlyShort`），不与 4409 并行写 `i18n.ts`/样式。

### 3.5 交互路径与返回行为

**iOS 正常路径（FREE 用户被拦截）**

1. 会话中点击 `+` 附件或麦克风 → 本地 `gateMediaSend` 或服务端 `403 membership_required` 触发门槛 → 打开说明弹窗（不拉取商品）。
2. 点击主按钮「查看会员方案」→ 弹窗关闭 → `AppTabs` 切换到 **设置 Tab**，`SettingsScreen` 直接打开 `membership` 子页。
3. 会员页按 v4 FREE 展示：中性「免费版 / 尚未订阅 Plus / 免费版说明」→「升级到 Plus」→ 地址绑定说明 → 年度/季度方案卡 →「订阅 — {price}」→「恢复购买」→ 自动续订说明 → 条款/隐私。用户自行选档并订阅；确认中/待批准/成功/失败/恢复/管理全部按既有会员页状态机执行，不经过弹窗。
4. 返回：
   - 会员页返回箭头 / 系统返回 → 设置根页（既有 `SettingsScreen` 语义）；
   - 点底部「聊天」Tab → 回到原会话页（会话页仍在 Chats 栈中，草稿、滚动位置、消息状态保留）；
   - 若已订阅成功，返回会话再次点发送即可通过 gate；若未订阅，仍显示同一个说明弹窗。
5. 点「暂不」/ 遮罩 / 系统返回 → 关闭弹窗留在会话，不改变会话状态。

**导航实现约束（与现有 `AppTabs` / `SettingsScreen` 架构衔接）**

实现沿用既有 `accountEntry` 的「跨 Tab 一次性入口 token」模式，不复用 Chats 栈推入会员页，也不新增全局路由：

1. **`ChatScreen`**：新增可选 prop `onOpenMembership?: () => void`（`AppTabs.tsx:548-571` 的 `ChatScreen` 渲染处传入 `onOpenMembership={openMembershipFromChat}`）。`MembershipPaywall` 的「查看会员方案」点击时先 `onClose()` 再 `onOpenMembership?.()`，确保 `paywallOpen` 在 Tab 切换前归 `false`；`ChatScreen` 留在 Chats 栈中挂载，不 `onBack`、不清草稿/滚动/消息状态。`ChatScreen` 不再有 `paywallProducts` 预加载与重试。
   - **CTA 焦点移交（重要）**：现有 `MembershipPaywall` 的 `useLayoutEffect` cleanup 在卸载时无条件 `opener.focus()`；CTA 路径先关闭弹窗再切 Tab 时，原 opener 位于已 `hidden` 的 Chats panel，不能把键盘/读屏焦点留在不可见控件。CTA 路径必须在触发 `onClose()` / 切换前置 `skipRestoreRef.current = true`（或等价标志），cleanup 检测到即跳过 `opener.focus()`；`SettingsScreen` 在 `page` 变为 `membership` 后把焦点放到会员页标题/返回按钮或可聚焦的页面容器（如 `tabIndex={-1}`）。仅「暂不」/遮罩/Esc/系统返回关闭才恢复原触发按钮与既有 opener 顺序。
2. **`AppTabs.tsx`**：新增与 `accountEntry`（175-182）并列的 `membershipEntry: { token: number } | null` 与递增 `membershipTokenRef`；`openMembershipFromChat()`：
   - `setAccountEntry(null)`（清掉共享地址返回语义，避免与 account 页返回冲突）；
   - 递增 token 并 `setMembershipEntry({ token })`（保证同一会话多次触发都能再次打开）；
   - `setTabs((current) => activateTab(current, "settings"))`，**不** `push`/`pop` Chats 栈、**不** bump `settingsKey`（SettingsScreen 在非活动 tab 一直挂载，见 `AppTabs.tsx:698-716`；`activateTab` 只切活动 Tab）。
   - 手动 `openTab(tab)`（tabbar 点击）必须**无条件** `setMembershipEntry(null)`，包括重复点当前 Settings Tab 导致 `settingsKey` bump 重挂载的情况，避免旧非空 token 在新实例重放 `setPage("membership")`；保持既有「再点 Settings 回根页 / bump `settingsKey`」语义；程序化 `openMembershipFromChat` 不经过 `openTab`。
   - `openShareAddress()` 也必须同步 `setMembershipEntry(null)`，与 `openMembershipFromChat()` 清 `accountEntry` 对称，避免两个入口同时非空时 effect 顺序把 account 页覆盖成 membership。
3. **`SettingsScreen.tsx`**：新增可选 prop `membershipEntry?: { token: number } | null`，并在 `AppTabs.tsx:603-621` 的 `<SettingsScreen ...>` 上传入。新增 effect（依赖 `membershipEntry?.token`）并做**已消费保护**（`lastMembershipTokenRef` 记录已处理 token，或消费后回调清空）：仅新 token 才清理瞬时认证/错误状态（`setAskingPassword(false)`、`setPassword("")`、`setError("")`、`accountFromShareRef.current = false`，与 `accountEntry` effect 的清理口径一致）并 `setPage("membership")`；重挂载/重复渲染不得重放旧 token。重复从聊天进入时 token 递增，必须能再次打开。会员页仍由现有 `page === "membership"` 逻辑渲染与加载商品（`SettingsScreen.tsx:565-570`），无需改 `MembershipPage.tsx`。
4. **返回语义**：
   - 会员页返回箭头（`SettingsScreen.tsx:1849-1852`）与系统返回（`settingsBack.ts:46-47`）继续回设置根页，不直接跳回聊天；会员 Manage sheet 仍由 `membershipBackRef` 先消费（`SettingsScreen.tsx:880-883`）。
   - 点底部「聊天」Tab 回原会话：Chats 栈未被修改、ChatScreen 仍挂载、弹窗已先关闭，因此草稿、滚动位置与消息状态保留。
   - 若用户未按返回而直接切走 Tab，Settings 仍在隐藏的 `membership` 页；下次从聊天 CTA 进入时新 token 再次 `setPage("membership")` 并切到 Settings，页面正确显示；若用户手动再点 Settings Tab，`openTab` 已清 token 且 `settingsKey` 重挂载，保持既有根页语义、不重放会员页。
5. **弹窗与状态机**：`MembershipPaywall` 不再发起购买/恢复/商品加载，`ChatScreen` 不再需要 `paywallProducts`、`paywallProductsRequested`、`paywallResultRef` 及 1600-1627 的弹窗结果 toast effect；会员页订阅/恢复/管理/确认中/失败全部沿用既有 `MembershipPage` + controller 流程。
   - **自动关闭与 CTA 条件**：打开时捕获初始是否已 PLUS 标志（如 `openedAsPlusRef` / `wasNotPlusRef`）。打开时已 PLUS 一律保持只读状态页、**不自动关闭**；打开时为非 PLUS（含 `CHECKING` / `CHECK_FAILED` / `PROCESSING` / `FREE`）后权威状态变 PLUS 才自动 `onClose()`。FREE 的「查看会员方案」+ `paywallRedirectNote` 仅当 `canViewPlans && onOpenMembership` 时渲染；`PROCESSING` / `PLUS` 的「查看会员状态」只需 `onOpenMembership`，不得被 `canViewPlans` 误挡（Android 活跃用户仍能看状态）。Android FREE 保持同说明弹窗 + `androidNote` + 单一 `t.close`，无 CTA/价格/恢复/redirect note。

**Android 路径（当前无 Play Billing）**

1. 被拦截（本地 expired 或 403）→ 打开与 iOS 同一个说明弹窗：标题/正文同上，加 `androidNote` 小字，单一「关闭」按钮。
2. 关闭留在会话；不显示订阅/恢复/价格，不显示「查看会员方案」，不导航到只能看状态的会员页。
3. 未来 Android 接入 Play Billing 且会员页出现方案后：仅把 CTA 开关打开，Android 即可显示「查看会员方案」并复用同一跳转路径，不需要再次改弹窗 IA/文案。

### 3.6 共享 UI 与双端实现影响

- **共享 UI（`packages/ui`）单实现，iOS / Android 同时生效**：
  - `MembershipPaywall.tsx`：收敛为「说明 + 只读状态 + 关闭/跳转」弹窗。彻底删除 `paywallActions` 导出、`controller.purchase("annual")`、`controller.restore()`、`controller.loadProducts`、任何 `productsView` 价格展示、`product`/价格、`startedRef`/`sawProcessingRef` 及购买/恢复自动关闭逻辑、`offline`/`error`/`onUpgrade`/`onRestore`/`onOpenDoc` 等购买侧 props 与提示；保留 `useDialogFocus`、`controller.refreshNow()` 只读刷新、`store` 快照订阅、`checkingStatus`/`checkingFailed`/`checkingRetry`（仅状态查询）、`PROCESSING`/`PLUS` 只读提示、`statusActive(fullUntil)`、`membershipPlatformNote` 的 Android/桌面说明（`androidNote`/`desktopNote`）。opener 焦点恢复改为按关闭路径条件执行：CTA 走 `skipRestoreRef` 跳过并交接到会员页；仅「暂不」/遮罩/Esc/系统返回恢复原触发按钮。新增 `canViewPlans: boolean`、`onOpenMembership?: () => void`；FREE 仅在 `canViewPlans && onOpenMembership` 时显示 `paywallViewPlans` + `paywallRedirectNote` + `paywallNotNow`，否则显示平台说明/`purchaseUnavailable`（iOS 无 StoreKit 异常）与单一 `t.close`；`CHECKING`/`CHECK_FAILED` 仅 `paywallNotNow` + 失败重试；`PROCESSING`/`PLUS` 显示 `paywallViewStatus`（只需 `onOpenMembership`，不受 `canViewPlans` 限制）+ `paywallNotNow`。打开时捕获初始是否已 PLUS：打开时已 PLUS 保持只读不自动关闭；打开时非 PLUS（含 CHECKING/CHECK_FAILED/PROCESSING/FREE）后权威状态变 PLUS 才自动 `onClose()`。
  - `ChatScreen.tsx`：新增 prop `onOpenMembership?: () => void` 并传给 `MembershipPaywall`；`handleMembershipRequired`（768-775）与 `mediaGateAllows`（1014-1029）不论平台统一 `setPaywallOpen(true)`，不再写 `membersOnly`；移除 `membersOnly` state、3417-3431 的 inline notice 及 `chat.membersOnlyTitle/Body` 引用；删除 `paywallProducts`/`paywallProductsRequested`/预加载 effect（447-454、779-801）与 `paywallResultRef`/弹窗结果 toast effect（1600-1627），同时移除不再使用的 `indexMembershipProducts` 导入；`memberLocked`（3016-3022）只保留授权 `expired` 判定，`memberSuffix` 仍用 `chat.membersOnlyShort`，`showMemberGate` 短 toast（1691-1698）不变；附件菜单条件（3830）改用 `!paywallOpen`，并在打开拦截弹窗前关闭附件菜单；保留 `gateMediaSend`、服务端 403 处理、composer 虚线边 + Brass 点、`paywallOpenRef` 返回优先关闭（2048-2051）与 edge-swipe blocker（533）。
  - `AppTabs.tsx`：新增 `membershipEntry` token 状态与 `openMembershipFromChat()`（清 `accountEntry`、递增 token、`activateTab(current,"settings")`，不 push/pop Chats、不 bump `settingsKey`）；`ChatScreen` 传 `onOpenMembership`，`SettingsScreen` 传 `membershipEntry`；手动 `openTab` **无条件**清 `membershipEntry`（含重复点 Settings 触发 `settingsKey` 重挂载前）；`openShareAddress()` 同步清 `membershipEntry`，与 `openMembershipFromChat()` 清 `accountEntry` 对称。
  - `SettingsScreen.tsx`：新增 `membershipEntry?: { token: number } | null` prop 与 effect，带已消费 token 保护（ref 记录已处理 token 或消费回调清空）；仅新 token 清理瞬时认证/错误状态并 `setPage("membership")`，重挂载不得重放旧 token；打开会员页后把焦点放到会员页标题/返回按钮或可聚焦页面容器（`tabIndex={-1}`）。不清 `MembershipPage` 状态、不修改其返回路径；`settingsKey`/`accountEntry` 现有逻辑不变。
  - `membershipI18n.ts` / `i18n.ts`：按 §3.4 改/增/删文案键；`i18n.ts` 的 `chat.membersOnlyTitle/Body` 清理须排在 union 4409 完成并评审后，由单一共享 UI 实现者串行修改。
  - `membership.css`：保留 `.membership-paywall .dialog-actions > button` 的 iOS 44pt / Android 48dp 规则与 `.membership-paywall-status` 对比度规则；按需清理不再使用的 `.media-members` 样式；不新增大块视觉样式。
- **不改**：`MembershipPage.tsx`（已 PASS 的 v4 方案 A 保持原样）、`membershipPurchase.ts` / `membershipState.ts` 的交易与权益逻辑、`client/**` 壳、`packages/contracts` / `crates/**` 契约、服务端、StoreKit / Play Billing 接线。

### 3.7 涉及测试（实现时更新）

| 测试文件 | 受影响内容 | 预期调整 |
|---|---|---|
| `packages/ui/test/membershipPresentation.test.ts:30-94` | 断言 paywall 调用 `controller.purchase("annual")` / `controller.restore()`、`paywallRestore`、按钮顺序、`paywallActions`、`sawProcessingRef` 等 | 改为断言无购买/恢复调用、有 `paywallNotNow`、有「查看会员方案」CTA 并调用 `onOpenMembership`、`canViewPlans` 平台 CTA 条件、只读状态仍保留 |
| `membershipPresentation.test.ts:571-610` | `membershipPaywall` 共享 controller 流程与通知位置断言 | 按说明弹窗重写；确认 checking 状态/`checkingRetry` 仍在只读提示区；移除购买/恢复 notice 断言 |
| `packages/ui/test/membershipPurchase.test.ts:697-805` | 断言 `product={paywallProducts?.annual ?? null}`、弹窗使用共享 controller flow、打开/联网重试拉取商品 | 移除/改写为：ChatScreen 不再预加载商品、弹窗不再调用购买/恢复；购买/恢复流程测试仍覆盖会员页 |
| `packages/ui/test/membershipState.test.ts:836-1187` | iOS 开 paywall / 非 iOS notice 分支、paywall 仅 gate purchase、Restore 可达、打开强制刷新、焦点捕获 | 更新平台分支断言（统一说明弹窗、Android 关闭按钮）、移除购买/恢复断言；**保留**焦点 opener 顺序、只读刷新/检查失败重试、轨迹/状态机测试；补充「打开时已 PLUS 不关闭 / 非 PLUS→PLUS 自动关闭」用例 |
| `membershipState.test.ts:1305 / 1327 / 1499-1508 / 1649-1698` | `paywallBody`、`paywallTitle`、S6「Subscribe is primary」、`checkingFailed`/`onRetry`、`onRestore` 缺失、弹窗按钮 44/48 CSS | 更新文案断言（en/zh 新键与移除键）；移除「Subscribe 主按钮」断言；保留 checking/retry 与 iOS 44 / Android 48 热区断言 |
| `packages/ui/test/chatHeaderMenu.test.ts:118` / `chatQuietDock.test.ts:249 / 537` | attach menu 依赖 `!membersOnly`；静态断言 `<MembershipPaywall` | 按 `!paywallOpen` 更新 attach menu 条件；`membersOnlyShort` 断言保留（70-76 行不变） |
| `packages/ui/test/chatsEdgeStates.test.ts:449` / `contrast.test.ts:906 / 953` / `edgeSwipeBack.test.ts:731-739` | Android `.membership-paywall .dialog-actions > button` 48dp、`.membership-paywall-status` 对比度、返回键关闭 paywall | 保留/核对：弹窗按钮 48dp 规则、只读状态对比度、`paywallOpen` 返回关闭逻辑仍须成立 |
| `appTabs.test.ts` / `settingsIa.test.ts` / `settingsBack.test.ts`（新增或扩展断言） | 跨 Tab 入口 token、`activateTab`、Settings 子页切换、返回根页 | 断言「查看会员方案」→ 关闭弹窗 → Settings Tab `membership`；不 pop Chats、不 bump `settingsKey`；重复进入 token 递增；会员页返回/系统返回回设置根页；切回 Chats 原会话保留 |
| 焦点移交与 token 生命周期（新增/扩展用例） | CTA 跳过 opener 恢复、暂不等恢复 opener；membershipEntry/accountEntry token 生命周期 | 断言 CTA 触发 `onClose` 后 `skipRestoreRef` 使 cleanup 不调用原 opener.focus()，焦点落到会员页标题/返回/容器；仅暂不/遮罩/Esc/系统返回恢复原触发按钮；`openTab` 无条件清 `membershipEntry`（含 Settings 重挂载）、`openShareAddress` 清 `membershipEntry`、两入口互斥、SettingsScreen 消费后重挂载不重放、重复聊天进入 token 递增可重开；初始 PLUS 不自动关闭 vs 非 PLUS→PLUS 自动关闭；FREE CTA 仅 `canViewPlans && onOpenMembership`，PROCESSING/PLUS 状态 CTA 仅需 `onOpenMembership`（Android 可达） |
| 新增断言建议 | — | iOS CTA 关闭弹窗并请求打开会员页（设置 Tab → membership）；Android/桌面无 CTA 仅关闭；弹窗无价格/购买/恢复文案、无 `controller.purchase/restore/loadProducts/productsView` 调用；`ChatScreen` 无 paywall 商品拉取与弹窗结果 toast；附件菜单用 `!paywallOpen` 且开弹窗前关闭；移除的 i18n 键不再被引用（`paywallRestore`/`chat.membersOnlyTitle/Body`），`membersOnlyShort` 保留 |

### 3.8 验收关注点

- iOS FREE 被拦截：弹窗只出现标题、正文、引导说明、「查看会员方案」「暂不」；**没有**价格、「订阅 — $…」、「恢复购买」、自动续订长段、离线/购买失败提示；
- 点「查看会员方案」关闭弹窗并直达设置 → 会员页；该页仍为已 PASS 的 v4 FREE 布局（中性免费版 hero +「升级到 Plus」+ 地址绑定说明 + 年度/季度 + 订阅 + 恢复购买 + 条款/隐私）；
- 会员页返回箭头/系统返回仍回设置根页；点「聊天」Tab 回原会话，草稿与滚动不丢；未订阅再点发图/语音会再次打开说明弹窗；订阅成功后返回可正常发送；
- Android 被拦截显示同一说明弹窗 + `androidNote` +「关闭」，无购买/恢复/价格/会员页 CTA；旧「媒体功能仅限会员」inline notice 不再出现；composer 锁标识、服务端 403 失败关闭行为不变；
- `CHECKING` / `CHECK_FAILED` 仅显示只读状态（失败提供重试）与「暂不」；`PROCESSING` / `PLUS` 只读状态 +「查看会员状态」/「暂不」，打开时已是 PLUS 不自动关闭，非 PLUS 变为 PLUS 才自动关闭；
- `MembershipPage` 的购买、恢复、管理、切换、确认中/待批准/跨端只读状态与 v4 方案 A 无回归；
- 浅/深色对比、中英文、375×812 / 390×844、iOS 44pt / Android 48dp 热区、焦点捕获与返回关闭不回归。

### 3.9 实现交接（总架构师只读复核 PASS；实现约束与必测点）

- **改动文件**：仅 `packages/ui/src/MembershipPaywall.tsx`、`ChatScreen.tsx`、`AppTabs.tsx`、`SettingsScreen.tsx`、`membershipI18n.ts`、`i18n.ts`（排在 union 4409 之后串行）、`membership.css`（仅清理/核对）及 §3.7 所列测试；`MembershipPage.tsx`、`membershipPurchase.ts`、`membershipState.ts`、`exportSecret.ts` 与所有壳/契约/服务端文件不动。服务端 `403 membership_required` 与本地门禁失败关闭逻辑不变。
- **接口与实现变更**：
  - `MembershipPaywall`：新增 `canViewPlans: boolean`、`onOpenMembership?: () => void`；保留 `platform`、`t`、`onClose` 与只读提示/重试相关 props（`checkingFailed`、`retrying`、`onRetry`）；删除 `paywallActions` 导出与购买/恢复/商品加载相关 props/调用。**彻底移除**：`controller.purchase` / `controller.restore` / `controller.loadProducts` / `productsView` 价格展示；`startedRef`/`sawProcessingRef` 交易自动关闭逻辑。`onRetry`/`checkingRetry` 只调用状态查询。
  - `MembershipPaywall` 焦点：保留 `useDialogFocus`；cleanup 不再无条件 `opener.focus()`——CTA 路径置 `skipRestoreRef` 跳过恢复，仅「暂不」/遮罩/Esc/系统返回恢复原触发按钮。
  - `ChatScreen`：新增 `onOpenMembership?: () => void`；删除 `membersOnly` 状态与 inline notice（统一 `paywallOpen`），删除 `paywallProducts`/`paywallProductsRequested`/预加载 effect/`paywallResultRef` 与弹窗结果 toast；附件菜单条件用 `!paywallOpen` 且在打开拦截弹窗前关闭附件菜单；`memberLocked` 只由既有 entitlement/`expired` 判定；`membersOnlyShort` 保留。
  - `AppTabs`：内部新增 `membershipEntry: { token: number } | null` token 桥接；`openMembershipFromChat()` 清 `accountEntry`、递增 token、`activateTab("settings")`，不 push/pop Chats、不 bump `settingsKey`；手动 `openTab` 无条件清 `membershipEntry`（含重复点 Settings 重挂载）；`openShareAddress()` 清 `membershipEntry`（与 `openMembershipFromChat()` 清 `accountEntry` 对称）。
  - `SettingsScreen`：新增 `membershipEntry?: { token: number } | null` 与已消费 token 保护（ref / 回调清空）；仅新 token 清理瞬时状态并 `setPage("membership")`；打开后把焦点放到会员页标题/返回或页面容器（`tabIndex={-1}`）。不清 `MembershipPage` 状态、不改其返回路径。
  - `membershipI18n.ts` / `i18n.ts`：移除 `paywallRestore`、`chat.membersOnlyTitle/Body`，保留 `chat.membersOnlyShort`；`i18n.ts` 的清理排在 union 4409 完成评审后由同一实现者串行修改。
  - `membership.css`：保留 `.membership-paywall .dialog-actions > button` 的 iOS 44pt / Android 48dp 与 `.membership-paywall-status` 对比度；按需清理 `.media-members`；不新增大块视觉样式。
- **排期、并发与评审约束（2026-12-21 主 PM 确认；总架构师复核 PASS）**：与导出恢复短语优化一起排在 union 4409 共享 UI 批完成并评审后，由单一共享 UI 实现者串行实施（不与 4409 并行写 `i18n.ts`/样式）。`membershipI18n.ts`、`membership.css` 及相关 tests 含 **0.3.47 未提交改动，必须保留**，不得回退或覆盖；最终落实现批时统一合并复核。改动后必须跑**全量 UI 测试**（`packages/ui` `npm test`）与 typecheck，并送 **bob / Rhea 复核**。`MembershipPage.tsx`、`membershipPurchase.ts`、`membershipState.ts` 的业务逻辑不动，除非评审确需；不改壳、契约、服务端、StoreKit / Play Billing。
- **总架构师复核必须落实项（A–F）**：
  - **A. CTA 焦点移交**：CTA 跳过 opener 恢复并把焦点移交会员页标题/返回/页面容器；仅「暂不」/遮罩/Esc/系统返回恢复原触发按钮；补焦点与读屏落地测试（见 §3.5 第 1 点、§3.7）。
  - **B. `membershipEntry` token 生命周期**：`openTab` 无条件清（含重挂载）、`openShareAddress` 清、与 `accountEntry` 互斥、`SettingsScreen` 消费保护、重复聊天进入 token 递增可重开（见 §3.5 第 2–3 点）。
  - **C. 自动关闭与 CTA 条件**：打开时捕获初始是否已 PLUS；已 PLUS 不自动关，非 PLUS（含 CHECKING/CHECK_FAILED/PROCESSING/FREE）后变 PLUS 才自动关；FREE CTA 仅 `canViewPlans && onOpenMembership`；PROCESSING/PLUS 状态 CTA 只需 `onOpenMembership`、不被 `canViewPlans` 误挡（Android 活跃可看状态）；Android FREE 同说明弹窗 + `androidNote` + 单一 `t.close`，无 CTA/价格/恢复/redirect note。
  - **D. 移除彻底**：弹窗内无 `controller.purchase`/`restore`/`loadProducts`/`productsView` 价格；`ChatScreen` 无 `paywallProducts` 状态/预加载/结果 toast；附件菜单 `!paywallOpen` 且开弹窗前关闭；i18n 移除 `paywallRestore`/`chat.membersOnlyTitle/Body`、保留 `membersOnlyShort`；采购/恢复只由 Settings→MembershipPage 的 `page === "membership"` 路径执行。
  - **E. 测试覆盖**：按 §3.7 全量更新，并覆盖下列必测点 1–8。
  - **F. 0.3.47 保留**：`membershipI18n.ts`/`membership.css`/相关 tests 的未提交改动保留，不覆盖式回退。
- **必测点 / 重点回归**：
  1. **CTA 流程与焦点**：点击「查看会员方案」先关弹窗再切设置 Tab → membership 可见且商品加载仍由 `page === "membership"` 触发；不 push/pop Chats、不 bump `settingsKey`；CTA 跳过 opener 恢复，焦点落到会员页标题/返回/容器；暂不/遮罩/Esc/系统返回恢复原触发按钮；返回箭头/系统返回回设置根页；切「聊天」Tab 回原会话，草稿、滚动、输入焦点不丢；同一会话连续多次触发可重复进入。
  2. **token 生命周期**：`openTab`（含重复点 Settings 触发重挂载）无条件清 `membershipEntry`；`openShareAddress` 清 `membershipEntry`；`accountEntry`/`membershipEntry` 互斥不互相覆盖；`SettingsScreen` 消费旧 token 后重挂载不重放；新 token 递增可再次打开。
  3. **无交易/无商品**：弹窗内绝不调用 `controller.purchase` / `restore` / `loadProducts` / `productsView` / StoreKit 商品读取；`checkingRetry` 仅状态查询；`ChatScreen` 无 `paywallProducts` 状态/effect/结果 toast 依赖；采购与恢复仅由会员页既有流程执行。
  4. **自动关闭与 CTA 可见性**：打开时已是 PLUS 保持只读状态不自动关；打开时非 PLUS（CHECKING/CHECK_FAILED/PROCESSING/FREE）后变 PLUS 才自动 `onClose()`；FREE「查看会员方案」+ redirect note 仅 `canViewPlans && onOpenMembership`；PROCESSING/PLUS「查看会员状态」只需 `onOpenMembership`（Android 可达，不被 `canViewPlans` 挡）；Android/桌面 FREE 仅说明 + `androidNote`/`desktopNote` + `t.close`，无 CTA/价格/恢复/redirect note。
  5. **移除彻底与无回归**：旧 `membersOnlyTitle/Body` inline notice 不再出现；`membersOnlyShort` 锁标记与短 toast 保留；附件菜单用 `!paywallOpen` 且打开拦截弹窗前关闭；`memberLocked` 既有 entitlement/expired 行为不变；服务端 403 `membership_required` 与本地 `gateMediaSend` 失败关闭不变；`MembershipPage`、`membershipPurchase`、`membershipState`、壳、契约、服务端、StoreKit/Play Billing 无改动。
  6. **无障碍与触控**：焦点打开进入弹窗、dismiss 回 opener；读屏读会员页标题/返回；iOS 44pt / Android 48dp 热区；只读文本对比度；`role=status`/`alert` 语义不回归。
  7. **测试与评审**：运行全量 `packages/ui` UI 测试 + typecheck；送 bob/Rhea 复核；更新 §3.7 所列测试与新增焦点/token 用例。
  8. **0.3.47 保留**：保留 `membershipI18n.ts`/`membership.css`/相关 tests 未提交改动，合并后复核；`i18n.ts` 等 union 4409 完成评审后由同一实现者串行修改。
- **规格同步（已完成，2026-12-21）**：`membership-hifi-20261220.md`（§2.2、§3.9、§4、§7.2 HF-29/HF-32/HF-42）、`ui.md`（§2.10、§2.15、§5、§6.3、§12/§13、§13.4 #8）、`prototype.md` 已同步；本轮不改代码。

---

## 4. 备选方案与取舍

### 方案 B（混合 / 最小删减）：弹窗保留「恢复购买」文字链接

- 内容：主按钮「查看会员方案」→ 会员页；「暂不」；底部保留低权重文字入口「已订阅？恢复购买 / Already subscribed? Restore purchases」，点击仍在弹窗内调用 `controller.restore()`。
- 优点：已付费但权益未同步的老用户少一次跳转；改动比方案 A 略小（保留 restore 状态机）。
- 缺点：恢复仍有两个入口（弹窗与会员页），弹窗还要继续承担恢复的确认中/失败/账号冲突提示与自动关闭逻辑；主按钮是「查看方案」时，恢复入口与「暂不」并存容易让 FREE 用户误以为是登录/恢复流程；「购买/恢复统一收敛到详情页」不彻底。
- 适用：用户明确要求保留弹窗内快速恢复时作为折中；**不推荐**作为默认。

### 方案 C（最小修补）：保留年度直购，只在弹窗补一句「其他方案见会员页」

- 内容：仍是「订阅 — $359.99」+「恢复购买」+「暂不」，仅改文案提示有季度档或加链接。
- 优点：改动最少，不改变既有测试与转化路径。
- 缺点：**没有解决用户质疑的核心**——弹窗仍能一键年度下单、仍绕过季度选择/地址绑定/条款；合规与重复逻辑问题全部保留。
- **不推荐**。

### 方案 D（把弹窗做成迷你会员页）：弹窗内放两档方案 + 地址说明 + 条款链接

- 内容：把 `MembershipPage` 的方案卡/radiogroup、地址绑定说明、条款/隐私、订阅/恢复都塞进模态。
- 优点：不用跳页，购买前上下文看似完整。
- 缺点：与详情页高度重复（两套方案选择/订阅/恢复/错误/管理状态）；375×812 弹窗会滚动且遮挡会话；拦截时刻仍是高压推销；后续每次会员页改动都要同步两份；违反「一屏完成、一个交易主面」。
- **不推荐**。

### 推荐结论

采用 **方案 A（说明 + 导航）**：弹窗只解释门槛与提供去会员页的清晰按钮，购买/恢复/管理全部回到会员详情页唯一入口；Android 同弹窗同文案但当前不显示购买 CTA。既解决用户提出的绕过套餐选择/地址绑定/条款与重复入口问题，也不触碰已 PASS 的会员页 v4 实现与任何交易/安全逻辑。

---

## 5. 已确认项（2026-12-21，主 PM 审阅通过，用户已全权委托）

> 以下三项主 PM 已审阅通过，按方案 A 终稿执行；`membership-hifi-20261220.md`、`ui.md`、`prototype.md` 对应条目已同步。

| 编号 | 事项 | 已确认结论 | 说明 |
|---|---|---|---|
| **Q1 方案** | 弹窗改为纯说明 + 跳转会员详情页 | **方案 A（已确认）**：移除弹窗内「订阅 — $359.99」与「恢复购买」，主按钮「查看会员方案」→ 关闭弹窗 → 设置 Tab 会员页，次按钮「暂不」；`CHECKING`/`PROCESSING`/`PLUS` 仅只读规则 | 方案 B/C 不采用 |
| **Q2 文案与键** | 新标题/正文/CTA 与 i18n 调整 | **已确认**：标题「需要 Plus 会员 / Plus membership required」；正文「接收消息和发送文字永远免费。发送图片或语音消息需要 Plus 会员。」；iOS 主按钮「查看会员方案 / View membership plans」+ 引导小字「可在会员页选择方案或恢复购买。」；次按钮「暂不 / Not now」；新增 `paywallViewPlans`、`paywallViewStatus`、`paywallRedirectNote`，改 `paywallTitle` / `paywallBody`，移除 `paywallRestore` 与 `chat.membersOnlyTitle/Body`（**保留 `membersOnlyShort`**） | 文案严格按 §3.4 |
| **Q3 Android / 非购买平台对齐** | Android 当前无 Play Billing，如何统一 | **已确认**：Android/桌面使用同一说明弹窗 + `androidNote`/`desktopNote` + 单一「关闭」，FREE 拦截态不显示购买 CTA/恢复/价格/跳会员页；旧「媒体功能仅限会员」inline notice 收掉；未来 Play Billing 接入后通过 `canViewPlans` 自动启用同一 CTA | 与 iOS 共用 `MembershipPaywall` 单实现 |

> 后续动作：按 §3.5 导航衔接与 §3.6 / §3.7 / §3.9 交接，与导出恢复短语优化一起排在 union 4409 批完成并评审后，由单一共享 UI 实现者串行实施；保留 `membershipI18n.ts` / `membership.css` / 相关 tests 的 0.3.47 未提交改动，改动后跑全量 UI 测试并送 bob/Rhea 复核；不动 `MembershipPage.tsx` / `membershipPurchase.ts` / `membershipState.ts` 逻辑（除非评审确需）。本轮不改代码。
