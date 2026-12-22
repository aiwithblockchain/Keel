# Keel · 会员页 FREE 态设计评审与改进方案（2026-12-21）

> **状态**：评审已确认并定稿（**2026-12-21 用户确认方案 A、FREE 文案与 `upgradeHeading` 新键**）。本稿保留为评审记录；正式规格见 [membership-hifi-20261220.md](membership-hifi-20261220.md)（v4）与 [ui.md](ui.md) §6.3，实现交接见 [membership-v4-handoff-20261221.md](membership-v4-handoff-20261221.md)。本轮只改设计文档，不改实现代码。
>
> **用户反馈**：会员页当前实际是 FREE，但顶部徽章 `FREE` 很小，卡片大标题却是金色「Plus 会员」，下面写「可发送图片与语音消息。接收永远免费。会员跟随此地址。」，然后直接是订阅方案，第一眼容易误以为已经是 Plus 会员。用户要求评审 FREE 态设计并给出改进方案，覆盖 FREE / PLUS / 处理中 / 跨端来源等状态。
>
> **高保真定稿**：[membership-free-hifi-20261221.html](membership-free-hifi-20261221.html)（深/浅色、中/英文、现状 vs 方案 A、各状态对照）。
>
> **依据**：现行 v3 高保真规格 [membership-hifi-20261220.md](membership-hifi-20261220.md)（§1.3 视觉语言、§2.1–2.2 状态模型、§3.2 FREE、§3.4 PROCESSING、§3.5 PLUS、§3.6 变更、§4 文案）；共享 UI 实现 `packages/ui/src/MembershipPage.tsx`、`membership.css`、`membershipI18n.ts`。本文为评审记录；用户确认后已将结论并入 `membership-hifi-20261220.md`（v4）与 `ui.md` §6.3。

---

## 1. 评审结论摘要

1. **根因不在单个颜色，而在 hero 卡同时承担「当前状态」和「Plus 商品权益」两件事**：现行 hero 对 FREE / CHECKING / PROCESSING / PLUS 一律使用金色标题「Plus 会员」+ 同一句 Plus 权益文案；FREE 与已生效的唯一区分是 9px 灰色小徽章 `FREE`。视觉权重最大的是「Plus 会员」，所以第一眼必然读成已拥有会员。
2. **这是 v3 规格本身的缺陷，不是实现走样**：v3 §3.2 FREE 线框就是 `[FREE] / Plus 会员 / 权益说明`，实现与截图一致。需要修订规格（建议 v4），不是在实现里小修文案。
3. **定稿方案 A（状态卡 + 升级区分离，用户已确认）**：
   - hero 只表达**当前权益状态**：FREE 用中性标题「免费版 / Free plan」+ 状态「尚未订阅 Plus / Not subscribed to Plus」+ 条件式文案「接收消息永远免费。订阅 Plus 后可发送图片和语音消息。」，不使用金色；PLUS 保留金色「Plus 会员」活跃态；CHECKING/CHECK_FAILED/PROCESSING 使用中性标题「会员状态 / Membership status」，不再显示「Plus 会员」或权益文案；
   - 方案列表上方加独立升级区标题「升级到 Plus / Upgrade to Plus」（仅当页面实际展示购买方案时显示），把「当前是 FREE」与「订阅后获得 Plus」明确分成两块；
   - 方案卡、价格、主按钮、恢复购买、校验/错误、管理/切换、提示与安全逻辑全部沿用现有行为，金/铜色只保留给已生效 PLUS、选中方案、价格与「推荐」标签。
4. **影响面**：属共享 UI 单实现（`packages/ui`），**iOS 与 Android 同时生效**；不改壳、契约、服务端、支付与价格逻辑；新增 i18n key（en + zh-Hans 同批），不硬编码价格，徽标 `FREE / PLUS / PROCESSING / CHECKING` 保持英文大写不本地化。
5. **无安全/隐私与计费语义变化**：不改变 StoreKit / Google Play 购买、恢复、确认、切换、只读逻辑；不新增支付入口或价格文案。

---

## 2. 现状核对与问题清单

### 2.1 截图与代码对照（用户截图，Android/移动端竖屏）

截图可见顺序：页头返回 +「会员」→ 卡片（小徽章 `FREE`；金色大标题「Plus 会员」；说明「可发送图片与语音消息。接收永远免费。会员跟随此地址。」）→ 灰字「订阅权益绑定当前地址，请务必备份助记词；换地址后无法使用原订阅」→ 年度/季度方案卡 → 主按钮「订阅 — $359.99」。页面上没有任何一处文字说「当前未订阅」或「订阅后才能发送图片与语音」。

只读核对现行实现：

- `MembershipPage.tsx:491-501`：hero 卡固定渲染徽标/状态 + `<h2 className="membership-title">{t.plusTitle}</h2>` + `<p className="membership-lede">{t.lede}</p>`，对所有 `top` 状态（`CHECKING / CHECK_FAILED / FREE / PROCESSING / PLUS`）一视同仁；仅 `PLUS` 时卡片加 `.plus` 类。
- `membership.css:59-63`：`.membership-title { color: var(--warn-ink); }` 无条件使用 Brass（会员/价格专用色）；`.membership-card.plus` 才加金色描边与淡底，FREE 卡本身是中性卡，但标题仍是金色。
- `MembershipPage.tsx:558`：`addressBindingNote` 在 FREE 与 PLUS 都紧跟在 hero 之后、方案之前；在 FREE 语境下容易被读成「当前已有订阅权益」。
- `membershipI18n.ts:144-145 / 299-300`：`plusTitle = Plus membership / Plus 会员`、`lede = Send photos and voice messages. Receiving is always free. Membership follows this address. / 可发送图片与语音消息。接收永远免费。会员跟随此地址。`——描述的是 Plus 权益，却没有「订阅后」条件，且「会员跟随此地址」像在描述已拥有的会员。
- `MembershipPage.tsx:604-628`：方案列表前没有任何升级区标题，FREE hero 之后直接出现年度/季度方案与订阅按钮。
- 与 v3 §1.2「状态先行」、§2.2 状态矩阵中 FREE 行「不得出现任何『已生效』暗示」的意图相悖；v3 §1.3 将 Brass 定义为「会员身份、当前方案、价格、选中态、PLUS 徽标」，FREE 标题使用 Brass 属于误用。

### 2.2 问题清单

| # | 级别 | 问题 | 影响 / 根因 |
|---|---|---|---|
| 1 | **P1** | **状态与商品名混用**：FREE 卡最大视觉元素是金色「Plus 会员」，真正的状态 `FREE` 只是 9px 灰色小徽章 | 用户第一眼看到「Plus 会员」金色标题，误以为已是 Plus；违反「状态先行」与 FREE 不得暗示已生效的既有口径 |
| 2 | **P1** | **权益文案没有条件句**：lede 直接陈述「可发送图片与语音消息」并说「会员跟随此地址」，未说明这是订阅 Plus 后才获得的权益 | 读起来像当前权益说明；放在 FREE 卡内等于宣称已拥有 |
| 3 | **P1** | **缺少从「当前 FREE」到「升级 Plus」的过渡**：hero 后直接是方案卡与订阅按钮，没有「升级到 Plus」分组标题 | 用户难以区分上方是当前身份、下方是可选商品；按钮「订阅」缺少上下文锚点 |
| 4 | **P2** | **地址绑定说明位置抢戏**：灰字说明紧跟 hero、位于方案之前，开头的「订阅权益绑定当前地址」在免费语境下加重「我已有订阅权益」的错觉 | 说明本身必要（且既有测试要求位于方案之前，用户购买前可见）；应保留位置，通过修正 hero 语义消除歧义 |
| 5 | **P2** | **CHECKING / PROCESSING 也使用「Plus 会员」金色标题**：查询中或购买/恢复确认中，hero 同样显示 Plus 身份 | 状态未定或权益尚未生效时就展示 Plus 身份，与 sync card 的「处理中」语义冲突；检查失败时尤其误导 |
| 6 | **P2** | **免费态缺少明确的当前方案/状态文字**：只有徽标 `FREE`，没有「尚未订阅 Plus / 当前未订阅」这类可读句 | 仅靠颜色/英文短徽标承载关键状态，可读性与可理解性弱；不满足「文案 + 颜色双重表达」 |

### 2.3 安全、隐私与计费核对

- 会员页属于共享 UI 展示层，无密钥/助记词/私钥展示；无 `FLAG_SECURE` 或安全口径变化。
- 不应改变任何支付或权益判定：FREE 可购买分支仍仅 `platform === "ios"` + `canPurchase` 等既有条件；Android / 桌面 / Web 仍不显示购买 CTA；PLUS 跨端只读仍不显示订阅/升级/管理/切换。
- 价格必须继续来自 StoreKit `displayPrice`，不得硬编码或换算；本次文案不包含金额。

---

## 3. 推荐方案 A：状态卡 + 升级区分离

### 3.1 设计原则

1. **hero 只回答「我现在是什么状态」**：FREE = 免费版；PLUS = Plus 会员（已生效）；CHECKING/CHECK_FAILED/PROCESSING = 会员状态（不显示 Plus 身份）；只有 PLUS 生效态才使用金色会员身份样式。
2. **颜色即语义**：Brass / `--warn-ink` 只用于已生效 PLUS（卡片描边/淡底/标题/徽标）、选中方案、价格与「推荐」标签；FREE、CHECKING、PROCESSING 的卡片、标题、状态文字使用中性 token。
3. **FREE 文案必须带条件**：先讲免费权益（接收永远免费），再讲「订阅 Plus 后可发送图片和语音消息」；不在 FREE 卡里说「会员跟随此地址」（下方既有 `addressBindingNote` 已说明权益绑定当前地址，避免重复与「已拥有」错觉）。
4. **升级区有独立标题**：`升级到 Plus / Upgrade to Plus` 位于方案列表上方，只在页面实际展示购买方案时出现（iOS FREE 分支）；Android / 桌面 / Web 无购买入口时不出现空标题。
5. **状态与操作分层不变**：FREE 购买/恢复操作仍以 `PROCESSING` 轻量态展示；PLUS 切换期间仍保留金色 PLUS hero + 当前订阅卡 + 同步提示，不降级为 FREE/PROCESSING；跨端只读仍以 PLUS 生效语义 + 渠道说明呈现。
6. **其余全部沿用**：方案卡顺序与选中态、价格格式、主按钮 `订阅 — {price}` / `订阅`、恢复购买文字入口与说明、地址绑定说明、自动续订说明、条款/隐私链接、所有错误/边界文案与行为不变。

### 3.2 推荐布局（FREE，375 / 390）

```text
‹  会员
┌──────────────────────────────────────┐
│ [FREE]  尚未订阅 Plus                 │  ← 中性描边/底色；状态文字 12/600 muted
│ 免费版                                │  ← 中性 --text 22px/650，不用金色
│ 接收消息永远免费。订阅 Plus 后可发送  │  ← 条件式文案；可折行
│ 图片和语音消息。                      │
└──────────────────────────────────────┘

升级到 Plus                              ← 升级区标题（新增；仅 iOS FREE 购买分支）

订阅权益绑定当前地址，请务必备份助记词；换地址后无法使用原订阅  ← 既有说明原位保留

┌──────────────────────────────────────┐
│ ◉ 年度订阅  [推荐]        $359.99 /年 │  ← 选中态保留 Brass
│   12 个月 · 每 12 个月自动续订        │
├──────────────────────────────────────┤
│ ○ 季度订阅            $105.99 /3 个月 │
│   3 个月 · 每 3 个月自动续订          │
└──────────────────────────────────────┘
[          订阅 — $359.99             ]  ← Signal 主按钮，不变
              恢复购买                   ← 文字入口，不变
通过 App Store 验证你的 Apple 账户
自动续订说明…（仅 iOS）/ 平台说明
           服务条款 · 隐私政策
```

- 顺序说明：`升级到 Plus` 标题建议紧跟 hero（或至少在方案列表之前、地址绑定说明之前），使地址绑定说明归属升级区上下文；`addressBindingNote` 仍保持在方案卡之前（保留购买前可见的既有安全提示与测试约束）。若实现希望最小 diff，可把标题放在地址说明之后、方案卡之前，视觉上亦可接受，但推荐前者。
- English 对应：

```text
[FREE]  Not subscribed to Plus
Free plan
Receiving messages is always free. Subscribe to Plus to send photos and voice messages.

Upgrade to Plus

Subscription benefits are bound to this address. Back up your recovery phrase; after changing addresses, the original subscription can't be used.

Annual [Recommended]      $359.99 / year
Quarterly                 $105.99 / 3 months
[Subscribe — $359.99]
Restore purchases
...
```

### 3.3 各状态规格（含跨端来源）

hero 内容按 `top` 状态分流，其余区域沿用现行实现：

| 状态 / 触发 | 徽标 + 状态文字 | hero 标题 | hero 说明 | 页面主体与备注 |
|---|---|---|---|---|
| `CHECKING` / `CHECK_FAILED` | 徽标 `CHECKING`（既有）；无额外状态文字 | **会员状态 / Membership status**（新键 `statusTitle`，中性 `--text`） | 不显示 lede | 保留既有 checking 状态行 / 失败 `role="alert"` + 重试按钮；无方案卡、无升级标题 |
| **`FREE`（iOS，可展示购买方案）** | 徽标 `FREE`（中性）；右侧状态文字 **尚未订阅 Plus / Not subscribed to Plus**（新键 `freeStatus`，12/600 `--text-muted`） | **免费版 / Free plan**（新键 `freeTitle`，中性 `--text`，**不用金色**） | **接收消息永远免费。订阅 Plus 后可发送图片和语音消息。** / `Receiving messages is always free. Subscribe to Plus to send photos and voice messages.`（新键 `freeLede`） | 升级区标题 **升级到 Plus / Upgrade to Plus**（复用 `upgrade` 或新增 `upgradeHeading`，建议新键）→ 既有地址绑定说明 → 方案卡 → 订阅按钮 → 恢复购买 → 恢复预期说明 → 自动续订说明/条款链接；离线、支付失败、不可购买等提示位置不变 |
| `FREE`（Android 当前无购买 UI） | 同上 FREE | 同上 | 同上 | 仅显示既有 `androidNote`（「会员由 Google Play 管理；本设备仅显示当前状态。」）；**不显示升级标题、方案卡、CTA、恢复购买** |
| `FREE`（桌面 / Web，无购买 UI） | 同上 FREE | 同上 | 同上 | 仅显示既有 `desktopNote`；不显示升级区与 CTA |
| `FREE` + 到期/撤销提示 | 同上 FREE | 同上 | 同上 | `membershipEnded` 中性提示仍在 hero 之后显示（「会员已到期，可重新订阅。」），与「免费版」语义一致 |
| `PROCESSING`（FREE 层：购买中 / 待批准 / 确认中 / 恢复中 / 恢复待确认） | 徽标 `PROCESSING`（Signal 描边/淡底，既有）；状态文字 `处理中…`（既有 `processingValue`） | **会员状态 / Membership status**（`statusTitle`，中性） | 不显示 lede | 既有 sync card 承载具体进度文案（「会员开通成功，正在同步权益…」「购买正在等待批准」「正在恢复…」等）、步骤、恢复认证说明、关闭提示；无方案卡/订阅/恢复/管理；**不显示金色 Plus 身份** |
| `PLUS`（iOS 可管理，或 `pendingPlanChange` / 切换操作中） | 徽标 `PLUS`（Brass）；状态文字 `会员已生效`（既有 `activeStatus`） | **Plus 会员 / Plus membership**（既有 `plusTitle`，保留 Brass） | 既有 `lede` 保留（Plus 已生效语境） | 既有当前订阅卡（方案、到期、剩余、自动续订 pill、管理订阅）、变更卡/待生效卡、同步/待批准提示（叠加在 PLUS 当前卡上）、提示与页脚全部不变 |
| `PLUS` 跨端只读（如 iOS 查看 Google Play 购买；Android / 桌面 / Web 查看 App Store、Google Play 或未知/人工来源） | 徽标 `PLUS`（Brass）；状态文字 `会员已生效`（既有 `activeStatus`） | **Plus 会员 / Plus membership**（保持 Brass 活跃态，不降级为 FREE 文案） | 既有 `lede` 保留 | 既有当前订阅卡（方案/到期按服务端返回；`tier` 未知时显示 `Keel Plus` 与说明）；渠道说明按既有 `appStoreChannelNote` / `googlePlayChannelNote` / `managedChannelNote` 紧邻当前订阅卡下方；**不显示升级标题、方案卡、订阅/恢复、管理/切换**；不得出现「免费版」或「尚未订阅 Plus」 |

补充规则：

- **hero 分支规则**：`top === "PLUS"` → `plusTitle` + `lede` + Brass；`top === "FREE"` → `freeTitle` + `freeLede` + 中性；`CHECKING` / `CHECK_FAILED` / `PROCESSING` → `statusTitle` + 中性、无 lede。
- **升级区标题显示条件**：仅在 `top === "FREE"` 且 iOS 实际展示方案列表的分支（现有 `mobileStore ? iosStore ? (...) : platformNote` 内的 iOS 分支）渲染，避免 Android/桌面/Web 出现「升级到 Plus」却没有任何方案或按钮。
- **PLUS 层切换/待批准**：`membershipTopState` 已返回 `PLUS`，保持现状；不要因新 hero 分流把切换中/待批准误显示为 `PROCESSING` 或中性标题。
- **跨端来源**：`source` 仅用于只读/渠道说明与可管理性判断，不影响 hero 的状态语义；只要权益 active 就是 PLUS 金色活跃态，只要 inactive 就是 FREE 中性免费版，与购买来源无关。
- **过期边界**：`until <= now` 触发 `expireIfDue` 后 `top === "FREE"`，自动使用新的 FREE hero + 到期中性提示；无红色错误。

### 3.4 文案与 i18n 键

徽标 `FREE / PLUS / PROCESSING / CHECKING` 保持英文大写、中英文界面一致（沿用 v3 §1.3/§4 口径）；以下新增键同时写入 `MEMBERSHIP_STRINGS.en` 与 `MEMBERSHIP_STRINGS["zh-Hans"]`：

| 键（建议名） | English | 简体中文 | 用途 |
|---|---|---|---|
| `freeStatus` | Not subscribed to Plus | 尚未订阅 Plus | FREE hero 徽标右侧状态文字 |
| `freeTitle` | Free plan | 免费版 | FREE hero 标题（中性色） |
| `freeLede` | Receiving messages is always free. Subscribe to Plus to send photos and voice messages. | 接收消息永远免费。订阅 Plus 后可发送图片和语音消息。 | FREE hero 说明（条件式，不含「会员跟随此地址」） |
| `statusTitle` | Membership status | 会员状态 | CHECKING / CHECK_FAILED / PROCESSING hero 中性标题 |
| `upgradeHeading` | Upgrade to Plus | 升级到 Plus | 升级区标题（仅 iOS FREE 方案区上方） |

- **复用既有键不改文案**：`plusTitle`、`lede`（仅 PLUS 使用）、`badgeFree` / `badgePlus` / `badgeProcessing` / `badgeChecking`、`plan*`、`bestValue`、`price*`、`subscribe` / `subscribeWithPrice`、`restore` / `restoreHint`、`addressBindingNote`、`autoRenewNote`、`membershipEnded`、`androidNote`、`desktopNote`、渠道说明、`activeStatus`、`processingValue`、`checkingStatus` 等全部沿用。
- **升级区标题的键选择（已确认）**：用户已确认新增语义键 `upgradeHeading`（`Upgrade to Plus / 升级到 Plus`），与账号页按钮 `upgrade` 解耦；v4 新增键共 5 个（`freeStatus`、`freeTitle`、`freeLede`、`statusTitle`、`upgradeHeading`）。
- **主按钮不改**：在「升级到 Plus」标题上下文中，沿用 `订阅 — {price}` / `Subscribe — {price}` 已足够明确；不新增价格/Plus 拼接键，避免影响 Paywall 与测试。若用户希望按钮也显式带 Plus，可在实现批另议 `订阅 Plus — {price}`（不推荐本轮扩大范围）。
- 价格：继续由 StoreKit `displayPrice` 注入，无价格时沿用隐藏价格与 `订阅 / Subscribe`。

### 3.5 视觉与布局影响

- **颜色 / token**：
  - `.membership-title` 默认色改为 `var(--text)`；`PLUS` 专属金色移到 `.membership-card.plus .membership-title { color: var(--warn-ink); }`。FREE/CHECKING/PROCESSING 的卡片保持既有中性 `--surface` + `--line`，不使用 `.plus` 类。
  - 新增/调整状态文字：FREE 徽标行右侧 `尚未订阅 Plus` 使用 12px/600、`--text-muted`（可为 `.membership-renew.neutral` 或新 `.membership-free-status`）；颜色不作为唯一区分，文案 + 颜色双重表达。
  - 新增升级区标题 `.membership-upgrade-heading`：13px/650、`color: var(--text)`，左对齐，card 外、边距约 `0 2px`，在 flex gap 14px 体系中位于 hero 与说明/方案之间；不加装饰图标或分割线。
  - 其余既有 token 不变：Signal 主按钮、Brass 选中方案与价格、错误/提示样式、浅/深色对比 ≥4.5:1；`freeLede` 使用 `--text-body`。
- **高度与首屏**：375×812 / 390×844 下，新增标题约占 20–24px，FREE 说明由当前 2 行改为 2 行（中英文均在 2 行内），页面总高度变化约 +10–20px；方案卡、CTA、恢复购买热区与顺序不变；主按钮不因升级标题下移出首屏（地址说明位置不变的前提下，仅整体下移约 20px；仍可滚动）。长英文状态文字 `Not subscribed to Plus` 在 343px 卡片内单行可容纳（约 130px），与 `FREE` 徽标并排不挤压；如系统字体放大导致换行，允许状态文字换行不截断。
- **可访问性**：hero 标题仍为 `<h2 class="membership-title">`；升级区标题用 `<h3>`（或等同语义标题）置于 `role="radiogroup"` 之前，`aria-label={t.planGroup}` 不变；新增文案为静态文本，不额外加 `aria-live`；PLUS 的 sync card/警报语义不变；按钮热区 iOS ≥44pt / Android ≥48dp 不变；浅/深色对比与 `prefers-reduced-motion` 沿用现有实现。

### 3.6 共享 UI / 双端实现影响

- **共享 UI（`packages/ui`）单实现**：主要改动 `MembershipPage.tsx`（hero 按状态分流、升级标题、FREE 标题位置）、`membership.css`（标题颜色按 `.plus` 分流、新状态/标题样式）、`membershipI18n.ts`（新增键 en + zh-Hans）；`SettingsScreen` / `AccountPage` / `MembershipPaywall` 无需改动；无壳、契约、服务端、StoreKit/Play Billing 改动。
- **双端**：iOS 与 Android 共用同一组件，改动同时生效；当前 Android FREE 不展示购买方案与 CTA，仅显示平台说明，新增的升级标题与方案区必须保持在 iOS 分支内；若后续 Android 接入 Play Billing，沿用同一「状态卡 + 升级区」结构。
- **测试影响（需实现批同步更新）**：
  - `packages/ui/test/contrast.test.ts`：现有断言要求 `.membership-title` 自身为 `--warn-ink`，并校验其在 `--surface` / `--warn-dim` 上的对比度；需改为 `.membership-title` 使用 `--text`（surface 对比）与 `.membership-card.plus .membership-title` 使用 `--warn-ink`（surface / warn-dim 对比），新增状态文字与标题的对比断言。
  - `packages/ui/test/membershipPresentation.test.ts`：涉及 `membership-title`/`t.plusTitle` 位置、FREE 分支结构、地址绑定说明位于方案之前等静态断言需按新结构更新；并补 FREE/PLUS/PROCESSING/CHECKING 与跨端只读分支的文案与标题断言、en/zh 新键一致性断言。
  - 其余 `membershipFlows` / `membershipPurchase` 行为测试不应受影响（行为未变）。

---

## 4. 备选方案与取舍

### 方案 B（最小改动）：只修正 FREE hero 的标题、颜色与文案

- 保持现有结构：不新增「升级到 Plus」标题；仅把 FREE 的标题由金色「Plus 会员」改为中性「免费版 / Free plan」，徽标右侧加「尚未订阅 Plus」，lede 改为条件式 `freeLede`；PLUS/CHECKING/PROCESSING 同步按方案 A 处理或仅处理 FREE。
- 优点：DOM/CSS 改动更少，测试改动面更小，页面高度几乎不变。
- 缺点：hero 与方案卡之间仍缺少「升级」语义过渡，方案卡直接紧跟 FREE 卡；用户仍需从 lede 后半句推断下方是升级购买；FREE 与选购区的层级弱于方案 A。
- 适用：希望以最低风险快速修正误认时。

### 方案 C（权益对照卡）：FREE 卡内并排展示 Free vs Plus 权益对照表

- 在 FREE hero 或升级区前增加两列对照（Free：接收消息永远免费；Plus：可发送图片与语音消息 + 接收永远免费 + 会员跟随此地址），再列方案。
- 优点：对「订阅后获得什么」解释最完整。
- 缺点：页面显著变高，首屏放不下方案与订阅按钮；与 v3 §1.4「不做多档并排对比表」的取舍相悖；需要更多新文案与布局/测试改动，且现有单屏购买原则被破坏。
- **不推荐**。

### 推荐结论

采用 **方案 A**：改动仍集中在 hero 文案/颜色与一个升级标题，不触碰任何计费与状态机，却把「当前 FREE」与「升级 Plus」的视觉层级彻底分开；同时顺手修正 CHECKING/PROCESSING 的金色 Plus 身份误用，覆盖跨端与只读状态。

---

## 5. 用户确认结果（2026-12-21，已定稿）

1. **Q1 方案 A（已确认）**：状态卡中性化 + 独立升级区标题「升级到 Plus」+ CHECKING / CHECK_FAILED / PROCESSING 使用中性标题「会员状态」；最小改动 B 未采用。
2. **Q2 FREE 文案（已确认）**：采用「尚未订阅 Plus / 免费版 / 接收消息永远免费。订阅 Plus 后可发送图片和语音消息。」，并移除 FREE 卡内「会员跟随此地址」（由既有地址绑定说明承担）。
3. **Q3 升级区标题键（已确认）**：新增语义键 `upgradeHeading`，不复用账号页按钮键 `upgrade`；v4 新增键共 5 个。

> 已并入：[membership-hifi-20261220.md](membership-hifi-20261220.md)（v4，§9.0 修订记录）、[ui.md](ui.md) §6.3 与 [membership-v4-handoff-20261221.md](membership-v4-handoff-20261221.md)；共享 UI 按交接清单实现并交评审。

---

## 6. 验收关注点（已定稿）

- FREE（iOS）首屏第一眼即可读出「当前 FREE / 免费版 / 尚未订阅 Plus」；页面不再出现金色「Plus 会员」作为 FREE 标题；
- FREE 文案明确「接收永远免费」与「订阅 Plus 后可发送图片和语音消息」，无「已拥有」暗示；
- 「升级到 Plus」标题只在 iOS FREE 购买分支出现，Android / 桌面 / Web 不出现空标题；
- PLUS（含切换中、待批准、待生效）保持金色 PLUS 身份与当前订阅卡，不因改动降级或显示 FREE 文案；
- 跨端只读 PLUS 保持 PLUS 活跃语义与渠道说明，无升级/订阅/管理按钮，不出现「免费版 / 尚未订阅」；
- CHECKING / CHECK_FAILED / PROCESSING 不再出现金色 Plus 身份，状态文案与 sync card 仍正确；
- 方案选择、价格、订阅、恢复、错误、到期提示、安全提示、热区、浅/深色对比、中英文与无障碍语义不回归。
