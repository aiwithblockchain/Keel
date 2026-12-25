# 会员页 v4（FREE 态方案 A）共享 UI 实现交接清单（2026-12-21）

> **状态**：用户已确认方案 A（Q1 方案 A / Q2 FREE 文案 / Q3 新键 `upgradeHeading`）。本清单是给共享 UI 实现与评审的交接文档；设计会话只改 `docs/design/**`，不直接改业务代码。
>
> **真源文档**：
> - 规格（v4）：[membership-hifi-20261220.md](membership-hifi-20261220.md)（文件名沿用 v3；§9.0 为 v4 修订记录）
> - 交互基线：[ui.md](ui.md) 顶部 2026-12-21 v4 条与 §6.3
> - 视觉参考：[membership-free-hifi-20261221.html](membership-free-hifi-20261221.html)（FREE/各状态 hero）、[membership-hifi-20261220.html](membership-hifi-20261220.html)（全量原型，已同步 v4 对应帧）
> - 评审记录（已定稿）：[membership-free-review-20261221.md](membership-free-review-20261221.md)
>
> **实现状态提示**：主 PM 已协调共享 UI 同批实现；如在实现仓库看到工作区已有未提交的对应改动，请按本清单逐项核对、补测试并交评审，不改变本清单的验收口径。
>
> **2026-12-25 后续修订（待生效卡底部提示行）**：年度→季度降级待生效卡底部原禁用按钮「切换待生效 / Change pending」改为纯提示行 `<p className="change-hint">{t.pendingPlanChangeHint}</p>`（zh-Hans：`无需再次操作，到期后自动生效。`；en：`No further action needed — applies automatically when the current term ends.`；12px/1.5/500 `--text-muted`，无边框/底色/最小高度/图标，不可聚焦、不设 `disabled`/`role`/`tabIndex`/`aria-live`）；保留「已请求变更方案 / Plan change requested」标题、「待生效 / Pending」徽标与 `pendingPlanChangeText` 正文结构；退役 `pendingPlanChangeButton`。**同批伴随 Nova 修复**：UI 本地 `pendingPlanChange` fallback marker 退役（旧 `keel.membership.pendingPlanChange:*` 键仅清理不读取、不阻断购买），待生效仅由服务端 `pendingProductId` 驱动；不改订阅状态机/服务端/IPC/契约。完整规格见 [membership-hifi-20261220.md](membership-hifi-20261220.md) §3.6.2 与 §9.3。

---

## 1. 范围与非目标

**本次改动（仅共享 UI `packages/ui`，iOS / Android 同时生效）**

- `packages/ui/src/MembershipPage.tsx`：hero 按 `top` 状态分流；FREE 徽标行增加状态文字；新增升级区标题；CHECKING / CHECK_FAILED / PROCESSING 中性标题与无 lede；保留全部既有业务逻辑与控件。
- `packages/ui/src/membership.css`：标题颜色按 `.plus` 分流；新增中性状态文字与升级区标题样式；徽标行允许换行。
- `packages/ui/src/membershipI18n.ts`：`MembershipStrings` 接口 + `en` + `zh-Hans` 新增 5 个键与文案。
- 测试：`packages/ui/test/contrast.test.ts`、`packages/ui/test/membershipPresentation.test.ts`（按第 5 节更新/补充）；行为流与购买测试不应回归。

**非目标（不要改）**

- 不改壳（`client/**`）、契约（`packages/contracts`、`crates/**`）、服务端、StoreKit / Google Play / Play Billing 接线、诊断日志。
- 不改 `SettingsScreen`、`AccountPage`、`MembershipPaywall` 的既有文案与结构（Paywall 内 `upgrade` 键/按钮继续沿用）。
- 不改方案顺序/推荐标签/价格格式/主按钮文案 `订阅 — {price}` / 恢复购买入口/地址绑定说明位置/自动续订说明/条款隐私链接/所有错误与边界文案。
- 不改状态机：`membershipTopState`、`membershipStoreKitManaged`、`crossChannelReadOnly`、切换/待批准/待生效/恢复/确认轮询/持久化逻辑保持不变。
- 不硬编码价格或币种；徽标 `FREE / PLUS / PROCESSING / CHECKING` 不本地化。

---

## 2. 组件改动清单（`MembershipPage.tsx`）

### 2.1 hero 状态分流

当前 hero 对所有状态固定渲染 `t.plusTitle` + `t.lede`。改为：

| `top` / 条件 | 卡片 `className` | 徽标行状态文字 | `h2.membership-title` | `p.membership-lede` |
|---|---|---|---|---|
| `PLUS`（含跨端只读、切换中/待批准/待生效） | `membership-card plus` | `headerValue`（既有：`t.activeStatus` / 等待批准 / 变更方案等），class `membership-renew`（Brass 风格） | `t.plusTitle` | `t.lede` |
| `FREE`（任意平台） | `membership-card`（**不加 `.plus`**） | `t.freeStatus`，class `membership-renew neutral`（12px/600 `--text-muted`） | `t.freeTitle`（中性 `--text`） | `t.freeLede` |
| `CHECKING` / `CHECK_FAILED` / `PROCESSING` | `membership-card` | `headerValue`（`PROCESSING` 时为 `t.processingValue`；`CHECKING` 无状态文字） | `t.statusTitle`（中性 `--text`） | **不渲染**（`null`，不要输出空 `<p>`） |

参考实现形态（与现行代码变量名一致即可）：

```tsx
const heroStatus = top === "FREE" ? t.freeStatus : headerValue;
const heroStatusClass =
  top === "PLUS" ? "membership-renew" : "membership-renew neutral";
const heroTitle =
  top === "PLUS" ? t.plusTitle : top === "FREE" ? t.freeTitle : t.statusTitle;
const heroLede = top === "PLUS" ? t.lede : top === "FREE" ? t.freeLede : null;
```

- 徽标仍使用既有 `badgeClass` / `badgeText`（FREE 中性、PLUS 金、PROCESSING Signal、CHECKING 中性）。
- `CHECKING` / `CHECK_FAILED` 卡片内的既有 checking 状态行 / 失败 `role="alert"` + `Try again` 按钮保持不变。
- `PROCESSING` 的既有 sync card（标题、副文案、步骤、关闭提示）保持不变；`PURCHASING` / `AWAITING_APPROVAL` / `CONFIRMING` / `RESTORING` / 恢复待确认全部走该分支，不显示方案卡/订阅/恢复/管理按钮。
- `PLUS` 的当前订阅卡、管理订阅、唯一异档变更卡、同步/待批准叠加、提示、页脚全部不变；**不得**因 hero 分流让 PLUS 落入非 `.plus` / 非金色分支。
- 跨端只读 PLUS（`crossChannelReadOnly === true`）仍为 `top === "PLUS"`：金色 hero + 当前订阅卡 + 渠道说明；不显示 FREE 文案、升级标题、方案、订阅/恢复/管理/切换。

### 2.2 FREE 状态文字

- 在 `.membership-badge-row` 中，FREE 徽标右侧渲染 `t.freeStatus`（`尚未订阅 Plus / Not subscribed to Plus`），使用新 class `.membership-renew.neutral`（或等价语义 class，12px/600、`--text-muted`）；不要使用 `.membership-renew` 的 Brass 颜色。
- `.membership-badge-row` 增加 `flex-wrap: wrap`，系统字体放大时允许状态文字换行、不截断。

### 2.3 升级区标题

```tsx
const showUpgradeHeading = top === "FREE" && iosStore;
```

- 在 hero 之后、地址绑定说明之前渲染：

```tsx
{showUpgradeHeading ? (
  <h3 className="membership-upgrade-heading">{t.upgradeHeading}</h3>
) : null}
```

- 仅 `top === "FREE"` 且 `platform === "ios"`（即页面实际展示方案列表的 iOS 分支）显示；Android / 桌面 / Web 不渲染标题（也不渲染方案、CTA、恢复购买，既有 `platformNote` / `androidNote` 保持）。
- 必须是方案卡列表（`role="radiogroup"`）之前的独立标题；地址绑定说明 `t.addressBindingNote` 仍保持在方案卡之前（既有安全提示与测试口径，不移动）。
- 升级区标题位于错误/提示（`errorText`、`noticeText`）之后、`addressBindingNote` 之前属于推荐顺序；若评审更倾向贴近方案列表，放在 `addressBindingNote` 之后、`plan-wrap` 之前也可接受，但必须在 `plan-wrap` 之前且仅 iOS FREE。

### 2.4 保持不变的既有行为

- 方案：年度默认选中 + 推荐标签在上、季度在下；方向键/radio/checkbox 语义、roving tabindex、禁用项不进 tab 序全部保留。
- 主按钮：`订阅 — {price}` / `订阅`；恢复购买文字入口 + 小字；`canPurchase=false` / 离线 / `purchaseBlocked` / `selectedProductMissing` 的禁用逻辑与提示原样保留。
- `addressBindingNote`、`autoRenewNote`、条款/隐私链接、`restoreUnused` 等原样保留。
- 所有错误/提示（支付失败、校验失败、账号冲突、到期提示、restore 状态、loading/retry）原样保留。
- 不改变 `MembershipPaywall` 与 `SettingsScreen` 会员行/账号块。

---

## 3. 文案 key 清单（`membershipI18n.ts`）

在 `MembershipStrings` 接口新增以下 5 个 `string` 字段，并在 `MEMBERSHIP_STRINGS.en` / `MEMBERSHIP_STRINGS["zh-Hans"]` 同时填写（逐字一致；标点使用弯引号/全角中文标点）：

| key | English | 简体中文 | 使用位置 |
|---|---|---|---|
| `freeStatus` | `Not subscribed to Plus` | `尚未订阅 Plus` | FREE hero 徽标右侧状态文字 |
| `freeTitle` | `Free plan` | `免费版` | FREE hero 标题（中性色） |
| `freeLede` | `Receiving messages is always free. Subscribe to Plus to send photos and voice messages.` | `接收消息永远免费。订阅 Plus 后可发送图片和语音消息。` | FREE hero 说明（条件式；**不含**「会员跟随此地址」） |
| `statusTitle` | `Membership status` | `会员状态` | CHECKING / CHECK_FAILED / PROCESSING hero 标题 |
| `upgradeHeading` | `Upgrade to Plus` | `升级到 Plus` | 升级区标题（仅 iOS FREE 方案区上方；**新键，不复用 `upgrade`**） |

既有键：`plusTitle`（`Plus membership` / `Plus 会员`）与 `lede`（`Send photos and voice messages. Receiving is always free. Membership follows this address.` / `可发送图片与语音消息。接收永远免费。会员跟随此地址。`）**仅用于 PLUS 生效态/跨端只读**；文案不改。`upgrade` 键继续留给账号页按钮。徽标 `badge*` / 方案 / 价格 / 恢复 / 错误键不变。

---

## 4. 样式改动清单（`membership.css`）

```css
/* 徽标行允许状态文字换行 */
.membership-badge-row { flex-wrap: wrap; }

/* FREE 中性状态文字（复用或替代实现中的 .membership-renew.neutral） */
.membership-renew.neutral {
  font-size: 12px;
  color: var(--text-muted);
}

/* 标题默认中性；只有 PLUS 卡片使用 Brass */
.membership-title {
  margin: 10px 0 0;
  font-size: 22px;
  font-weight: 600;
  color: var(--text);
}
.membership-card.plus .membership-title { color: var(--warn-ink); }

/* 升级区标题 */
.membership-upgrade-heading {
  margin: 0 2px;
  font-size: 13px;
  font-weight: 650;
  line-height: 1.4;
  color: var(--text);
  text-align: left;
}
```

- 删除 `.membership-title` 上原来的无条件 `color: var(--warn-ink)`；不得用内联颜色绕过。
- 保留 `.membership-card.plus` 的 Brass 描边/淡底、`.membership-badge.plus`、`.plan-card.selected`、`.plan-price`、`.plan-tag` 的 Brass 用法；FREE / CHECKING / PROCESSING 不新增任何 Brass。
- `membership-lede` 仍为 `--text-body`；检查现行 CSS 与 contrast 测试，确保新增状态文字与升级区标题在浅/深色下对比度 ≥4.5:1。
- 触控热区不变（按钮 iOS ≥44 / Android ≥48）；375×812 / 390×844 下标题与状态文字不横向溢出；页面总高度增加约 10–20px，方案/CTA/恢复购买热区顺序不变。

---

## 5. 测试断言改动清单

### 5.1 `packages/ui/test/contrast.test.ts`

- 现有 expectations 要求 `.membership-title` 自身 `color: var(--warn-ink)` → 改为：
  - `.membership-title` → `/color:\s*var\(--text\)/`；
  - 新增 `.membership-card.plus .membership-title` → `/color:\s*var\(--warn-ink\)/`。
- `contrastPairs`：
  - `.membership-title` 对 `--surface` 保留 ≥4.5（默认中性标题落在普通卡上）；
  - `.membership-card.plus .membership-title` 对 `--surface` / `--warn-dim` ≥4.5（保留原 PLUS 组合）；
  - 视实现补充 `.membership-renew.neutral`（对 `--surface`）与 `.membership-upgrade-heading`（对 `--bg` 或页面实际背景）的对比度断言。
- 确认新增 class 被 contrast 测试的 token 解析 helper 覆盖（若 helper 只扫描 leaf rules，`.membership-card.plus .membership-title` 已有现成写法可参照）。

### 5.2 `packages/ui/test/membershipPresentation.test.ts`

- 更新/确认 hero 状态断言（当前工作区已有 v4 断言时可保留并复核）：
  - `heroTitle` 映射：`PLUS → t.plusTitle`、`FREE → t.freeTitle`、其余 `t.statusTitle`；
  - `heroLede` 映射：`PLUS → t.lede`、`FREE → t.freeLede`、其余 `null`，`lede` 仅在非空时条件渲染 `<p className="membership-lede">`；
  - `heroStatus`：`FREE → t.freeStatus`，class 为中性变体（`membership-renew neutral` 或等价），PLUS 保持 `membership-renew`；
  - `showUpgradeHeading = top === "FREE" && iosStore`，渲染 `<h3 className="membership-upgrade-heading">{t.upgradeHeading}</h3>` 且位于 `t.addressBindingNote` / `plan-wrap` 之前；
  - 旧断言 `doesNotMatch(<h2...>{t.plusTitle})` / `doesNotMatch(<p...>{t.lede})` 保留（确保不再无条件渲染）。
- 新键 en/zh 逐字断言：`freeStatus`、`freeTitle`、`freeLede`、`statusTitle`、`upgradeHeading`（5 键 en + zh-Hans 均存在且文本一致）；`plusTitle` / `lede` 文本不变。
- CSS 断言：`.membership-title` 默认 `--text`、`.membership-card.plus .membership-title` 为 `--warn-ink`、`.membership-upgrade-heading` 为 `--text`。
- 既有断言保持：Android/桌面/Web FREE 不渲染方案/订阅/恢复（只渲染 `platformNote`/`desktopNote`），`addressBindingNote` 仍位于方案卡前；PLUS 分支无订阅/同档/恢复购买；跨端只读无管理/切换按钮；地址绑定说明文案 en/zh 不变。
- 行为流/购买测试（`membershipFlows.test.ts`、`membershipPurchase.test.ts` 等）不应改动；若因源码字符串断言受影响，只调整静态定位断言，不放宽行为语义。

### 5.3 建议新增用例（如现有工作区测试尚未覆盖）

- FREE（iOS）：`freeStatus` / `freeTitle` / `freeLede` / `upgradeHeading` 均渲染，且无 `plusTitle` / `lede`；FREE 卡不带 `.plus`。
- FREE（Android / 桌面 / Web）：有 FREE hero，无 `upgradeHeading`、无 plan cards / CTA / restore。
- CHECKING / CHECK_FAILED / PROCESSING：`statusTitle`，无 `lede`，无 `plusTitle`。
- PLUS 生效态与跨端只读：`plusTitle` + `lede` + `.plus`；跨端只读无升级标题/方案/管理/切换。

---

## 6. 验收点（实现完成后逐项核对）

| # | 验收点 | 期望 |
|---|---|---|
| 1 | FREE（iOS）首屏第一眼 | 徽标 `FREE` +「尚未订阅 Plus」+ 中性「免费版」+ 条件式 `freeLede`；不再出现金色「Plus 会员」或「会员跟随此地址」；不再有「已拥有会员」错觉 |
| 2 | FREE 升级区与方案 | 「升级到 Plus」标题位于方案前；年度默认选中 + 推荐、季度可选；切季度后主按钮变 `订阅 — $105.99`；价格来自 `displayPrice`；恢复购买文字入口与说明、地址绑定说明、自动续订说明、条款/隐私均保留 |
| 3 | FREE 无购买 UI 平台 | Android / 桌面 / Web：中性 FREE hero + 平台说明；无升级标题、方案、CTA、恢复购买；不出现金色 Plus 标题 |
| 4 | CHECKING / CHECK_FAILED / PROCESSING | 中性标题「会员状态」、无 lede、无金色 Plus 身份；CHECKING 失败提示 + 重试保留；PROCESSING 各操作状态由既有 sync card 呈现，无方案/CTA；`PURCHASING` 显示「正在购买…」、`RESTORING` 显示「正在恢复…」+ Apple 验证说明 |
| 5 | PLUS 生效态 | 金色 `PLUS / 会员已生效 / Plus 会员` + `lede` + 当前订阅卡 + 管理订阅 + 唯一异档变更卡；切换中/待批准/待生效仍保持金色 PLUS hero 与当前卡，不降级、不出现 FREE 文案/升级标题/订阅按钮 |
| 6 | 跨端只读 PLUS | 无论是 iOS 查看 Google Play 购买，还是 Android/桌面/Web 查看 App Store / Google Play / 未知来源：保持金色 PLUS 活跃 hero + 当前订阅卡 + 对应渠道说明；无升级标题/方案/订阅/恢复/管理/切换，不出现免费版/尚未订阅 Plus |
| 7 | 文案与 i18n | 新增 5 键 en + zh-Hans 逐字一致；徽标英文大写；价格不写死；`订阅 — {price}`、`Plus 会员`、`会员跟随此地址` 仍仅用于 PLUS 生效态（后者在 `/ 会员` 语境）；无漏键/重复键 |
| 8 | 视觉与可访问性 | 浅/深色与中/英文、375×812 / 390×844 无溢出/截断；对比度 ≥4.5:1；heading 层级（h2 hero、h3 升级标题置于 radiogroup 前）；状态文字可换行；触控热区 44pt / 48dp 不变；无新增动画/焦点问题 |
| 9 | 回归与边界 | 支付失败、取消系统页、恢复取消/成功/无购买/503、待批准、切换立即/延后生效、到期/撤销回 FREE（v4 中性免费版 hero + 中性提示）、离线、首次读取失败、根页/账号块/付费墙同步均不回归 |
| 10 | 范围 | 仅改共享 UI 文件与测试；无壳/契约/服务端/诊断日志改动；无价格/权益/状态机语义变化 |

---

## 7. 提交与评审建议

- 定向测试：`packages/ui` 内 `membershipPresentation`、`contrast`、`membershipFlows`、`membershipPurchase` 等会员相关用例 + `typecheck`；由主 PM / 共享 UI 按现有流程执行。
- 交评审时附：FREE iOS / FREE Android / CHECKING / PROCESSING / PLUS / 跨端只读 PLUS 的浅色+深色、中/英文截图或原型对照；文案逐字核对；测试输出与 `git diff --check`。
- 评审通过后由主 PM 统一收口提交；本文档不授权修改业务代码或推送远端。
