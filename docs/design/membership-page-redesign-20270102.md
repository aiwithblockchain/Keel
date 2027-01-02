# 会员（升级 Plus）页 · 重设计规格（2027-01-02 定稿）

- 状态：**设计定稿**（Steven 只读评审后按总架构师 2027-01-02 裁决出稿；本轮只写 `docs/design/`，不改代码、不 commit、不 push）；**2027-01-02 修订（0.3.83，用户真机反馈）**：会员页 PLUS 生效态「变更方案」卡的切换按钮改为 tonal 实底 + 左侧切换图标 + 17/600（`.secondary.membership-switch-btn`），补 pressed / focus-visible / disabled 态与对比度实测，新增 §6.1.1 与 §14「0.3.83 验收要点」；文案键 `switchToPlanWithPrice` 与业务逻辑不变。**2027-01-02 修订（0.3.84，修订 61，用户 0.3.83 真机截图）**：0.3.83 按钮文案在常见 iPhone 宽度下把价格与周期拆行（`$149.99 / 3` + 孤立「个月」）→ 改为**有意两行**（第一行操作 17/600 `--text`；第二行条款 14/600 `--text-body`，周期组 `white-space: nowrap` 整段不拆），新增 §6.1.2；复用 `switchToQuarterly`/`switchToAnnual`/`periodAnnual`/`periodQuarterly`，删除不再使用的 `switchToPlanWithPrice`；0.3.83 的按钮 affordance（tonal 底 / `--text-muted` 边 / 图标 / hover·pressed·focus·disabled 口径）不变。
- 评审依据：`_meta`/截图评审结论（2027-01-02 报告）+ 总架构师裁决（P0 + P1 + 指定 P2 全做）；0.3.83 修订依据：主 PM 转用户 0.3.82 真机反馈「『变更方案』卡片里的『切换到季度订阅 · $149.99 / 3 个月』按钮看起来像一段文字描述/输入框，不像可以点击的按钮」；0.3.84 修订依据：用户 0.3.83 真机截图确认 tonal 按钮新样式已生效，但按钮文案「切换到季度订阅 · $149.99 / 3 个月」在常见 iPhone 宽度下换行成两行、第二行只剩孤立的「个月」（第一行末尾为「$149.99 / 3」），看起来像断句错误。
- 原型：`docs/design/membership-page-redesign-20270102.html`（单文件，两状态、浅/深色、zh/en、200% 字号、折叠展开、Plus 三态、加载/错误/冲突态；0.3.83 新增 F 组切换按钮状态帧；0.3.84 扩为 f1–f10：390 默认/两方向/按下/焦点/禁用/200%、320、375、430 与 320+200%，默认手机屏宽校准为 390、窄屏 320）
- 源码基线：初稿基于 HEAD `c726047`（0.3.80）；重设计实现落码 `8a88665`（0.3.82，`packages/ui/src/MembershipPage.tsx`、`membership.css`、`membershipI18n.ts`、`styles.css`、`SettingsScreen.tsx`、`AccountPage.tsx`、`MembershipPaywall.tsx`）；0.3.83 修订针对 `8a88665` 中 `MembershipPage.tsx:1095-1110`（变更卡切换按钮）与 `membership.css:473-534`（`.membership-change-card`）；0.3.84 修订针对当前 main 的 `MembershipPage.tsx:1092-1118`（切换按钮，标签 1108-1115）、`membership.css:539-575`（`.secondary.membership-switch-btn` 及 `.membership-switch-*`）、`membershipI18n.ts:57-59,238-241,454-457` 与测试 `membershipPresentation.test.ts`、`contrast.test.ts`、`membershipState.test.ts`
- 截图对象：图 1 免费/已到期态（`.../images/4.webp`）、图 2 Plus 生效态（`.../images/5.webp`）

---

## 1. 裁决与范围（本稿最终口径）

| # | 裁决 | 本稿落实 |
|---|---|---|
| 1 | 执行全部 P0 + P1 + 不涉价格解析/合规的 P2 | §5–§11 逐项；P0/P1/P2 对照见 §12 |
| 2 | 地址绑定条款：页脚短版常显 +「订阅说明 ▾」折叠完整原文；PLUS 常显改中性短句（不再提“重新订阅”）；信息不删 | §5.6、§7 文案表、§8 |
| 3 | 折算/节省本期不做，仅保留「推荐」 | 方案卡只显示 StoreKit `displayPrice` + 周期；无“省 17%” |
| 4 | Plus 身份色采用 accent 系；`--warn-*` 只留真正警示；不新增金色令牌；文本对比度 ≥4.5:1 并给实测值 | §3、§10 |
| 5 | PLUS 态：「管理订阅」升青色主按钮；「切换方案」降描边次按钮并去重复胶囊；自动续订开启时不显示「还剩 1 小时」 | §5.3、§6.3、§6.4 |
| 6 | 布局：统一骨架两状态；PLUS 身份卡与当前订阅卡合并；间距三档、字号五档；方案卡三层 + radio 指示 | §4、§5 |
| 7 | 不改业务规则；价格仍取 StoreKit `displayPrice`；iOS 可购买 FREE 页无恢复购买入口（0.3.79 既定）不动；不改共享构建清单；不 commit/push | §9、§13 |
| 8 | **0.3.83 用户反馈**：「变更方案」卡的切换按钮看起来像文字/输入框，不像按钮 | §6.1.1：`.secondary.membership-switch-btn` tonal 实底 `--surface-2` + `1px solid var(--text-muted)` 边界（深浅均 ≥3:1）+ 左侧 20px 切换图标 + 17/600 `--text`；**无右侧 chevron**（避免与下方「变更规则 ▾」折叠开关混淆）；pressed / focus-visible / disabled 态；不抢主按钮（每屏仍只有「管理订阅」一个 accent 实底）；不改共享 `.secondary`、文案键与业务逻辑；§14 验收要点 |
| 9 | **0.3.84 用户反馈**：切换按钮文案在常见 iPhone 宽度下折行成「$149.99 / 3」+ 孤立「个月」 | §6.1.2：改为**有意两行**——第一行操作（`switchToQuarterly`/`switchToAnnual`，17/600 `--text`）「切换到季度订阅」/「切换到年度订阅」；第二行条款（`planPrice` + `periodAnnual`/`periodQuarterly`，14/600 `--text-body`）「$105.99 / 3 个月」/「$359.99 / 年」（en「Switch to Quarterly」/「$105.99 / 3 months」、「Switch to Annual」/「$359.99 / year」）；周期组 `white-space: nowrap` 整段不拆；不改 0.3.83 affordance、不改共享 `.secondary`、不抢「管理订阅」主按钮；删除死键 `switchToPlanWithPrice`；§14 验收要点 V1/V6–V10/V12–V15 |

> **品牌文档冲突（仅记录，不在本稿改）**：`docs/design/brand.md:34,43,98` 将 Brass 定为“会员/付费场景的受限辅助色”。本次按总架构师裁决改用品牌 accent 系（Signal Teal / Deep Teal）表达选中/推荐/生效，`--warn-*`（浅色 #8A5A0B / 深色 #E8B86D）只留真正警示；建议后续由文档维护方同步 `brand.md` 的该句，避免实现与品牌文档打架。

---

## 2. 设计原则（四条）

1. **一个主角**：页面最大最重的元素是“Plus 给什么 + 多少钱”（FREE）或“当前方案 + 有效期 + 管理”（PLUS），不是身份卡标题。
2. **一个主按钮**：每屏只有一个青色主按钮——FREE 是「订阅…」，PLUS 是「管理订阅」；切换方案、折叠说明、条款链接都是次要。
3. **色彩各司其职**：`accent` = 行动、选中、生效；中性 = 状态与信息；`warn` = 真正需要注意（自动续订已关闭/即将到期、归属冲突、待批准、检查失败提示不靠颜色）；不再用警告色表达“推荐/价格/已生效”。
4. **条款只出现一次、只在一个层级**：页脚常显一句短版 +「订阅说明 ▾」折叠完整原文；不挡在价格前；PLUS 常显用中性短句。

---

## 3. 色彩令牌（全部复用 `styles.css`，不新增主题令牌）

### 3.1 复用令牌与用途

| 用途 | 令牌 | 深色值 | 浅色值 | 用在 |
|---|---|---|---|---|
| 页面/手机背景 | `--bg` | `#0b1220` | `#FFFFFF` | `.screen` / 页面底 |
| 卡片底（中性） | `--surface` | `rgba(233,244,242,0.055)` | `#FFFFFF` | 方案卡（未选）、变更方案卡、管理弹窗 |
| 次级表面 | `--surface-2` | `rgba(233,244,242,0.095)` | `#E9F1EF` | **FREE 状态条**底；禁用主按钮底（`.primary.disabled`）；**PLUS 变更方案切换按钮底**（0.3.83，叠在 `--surface` 卡上） |
| 分隔线 | `--line` | `rgba(233,244,242,0.13)` | `rgba(11,18,32,0.12)` | 卡片描边（未选）、行分隔 |
| 强分隔线 | `--line-strong` | `rgba(233,244,242,0.24)` | `rgba(11,18,32,0.24)` | 中性徽章描边、notice 描边、radio 未选描边 |
| 主文字 | `--text` | `#e9f4f2` | `#0B1220` | 标题、方案名、价格、按钮文字（`.secondary`）；**PLUS 变更方案切换按钮第一行/图标**（0.3.83） |
| 正文 | `--text-body` | `rgba(233,244,242,0.84)` | `#1F2A33` | 权益句、有效期行、变更规则句、状态条状态文字；**PLUS 变更方案切换按钮第二行条款**（0.3.84，14/600，见 §6.1.2） |
| 辅助文字 | `--text-muted` | `rgba(233,244,242,0.58)` | `#52616B` | 方案副行、脚注、折叠正文、未选 radio 说明；**PLUS 变更方案切换按钮描边**（0.3.83：深浅两主题对 tonal 底与卡底均 ≥3:1，见 §10） |
| 极弱文字 | `--text-faint` | `rgba(233,244,242,0.4)` | `#5F6E78` | 仅装饰/极次要（本页不用于承载信息的文字） |
| 强调（实底） | `--accent` / `--on-accent` | `#5eead4` / `#0b1220` | `#5EEAD4` / `#0B1220` | 主按钮 `.primary` |
| 强调文字/描边 | `--accent-ink` | `#5eead4` | `#0B6E66` | 选中卡描边/radio 圆点、推荐标签文字、Plus 徽章文字、“会员已生效”、自动续订中 pill 文字、折叠开关文字、页脚链接 |
| 强调淡底 | `--accent-dim` | `rgba(94,234,212,0.14)` | `#E3F3F0` | 选中方案卡底、Plus 合并卡底、推荐标签底、自动续订中 pill 底、待生效 pill 底 |
| 强调边（半透明） | `--accent-border` | `rgba(94,234,212,0.28)` | `rgba(11,110,102,0.35)` | Plus 合并卡内分隔线、折叠面板上边线 |
| 强调边（强） | `--accent-border-strong` | `rgba(94,234,212,0.42)` | `rgba(11,110,102,0.5)` | Plus 合并卡描边、推荐标签描边、自动续订中 pill 描边 |
| 警示文字 | `--warn-ink` | `#e8b86d` | `#8A5A0B` | **仅**：自动续订已关闭 pill 文字/描边、剩余时长警示、归属冲突卡描边 |
| 警示淡底 | `--warn-dim` | `rgba(232,184,109,0.14)` | `#F7EBD6` | **仅**：自动续订已关闭 pill 底 |
| 控件描边 | `--border-control` | `var(--line-strong)` | `#7A8791` | 次按钮 `.secondary` 描边（**不用于切换按钮**：深色为 `--line-strong` 24%，对 tonal 底仅 1.60:1、对卡 2.08:1，不满足 ≥3:1） |
| 焦点环 | `--focus-ring` | `#5eead4` | `#0B6E66` | `:focus-visible` 2px，offset 2px |
| 弹窗遮罩/底 | `--scrim-dialog` / `--dialog-bg` | `rgba(11,18,32,0.76)` / `#0b1220` | `rgba(11,18,32,0.32)` / `#FFFFFF` | 管理订阅弹窗 |
| 危险 | `--danger-ink` / `--danger-bg` / `--danger-border` | `#f87171` / `rgba(248,113,113,0.12)` / `rgba(248,113,113,0.35)` | `#B42318` / `#FDECEA` / `rgba(180,35,24,0.35)` | 仅错误提示（role=alert）；本页错误提示沿用中性 `.membership-notice`（见 §5.4） |

### 3.2 新增变量

**不新增任何 `styles.css` 主题令牌。** 仅在 `membership.css` 的 `.membership-page` 作用域内定义组件常量（非颜色，浅/深相同）：

```css
.membership-page {
  --mp-radius: 14px;        /* 内容卡圆角 */
  --mp-radius-strip: 12px;  /* 状态条圆角 */
  --mp-gap-in: 8px;         /* 组内：标题↔副行、方案名↔价格 */
  --mp-gap-group: 20px;     /* 组间：状态条↔升级区、卡片↔卡片 */
  --mp-gap-section: 28px;   /* 区块间：内容↔页脚 */
}
```

原型（HTML）额外使用 `--fs`（1 / 2）模拟 200% 字号，仅原型存在，不进入生产 CSS。

### 3.3 语义规则（写进实现注释）

- `accent` 只表达：可点主按钮、**选中**（方案卡/radio）、**推荐**（标签）、**生效**（Plus 徽章/会员已生效/自动续订中）、折叠开关与链接。
- `warn` 只表达：**需要用户注意**——自动续订已关闭/即将到期（`已取消自动续订 · 还剩 1 小时`）、归属冲突卡描边。
- 中性（`--surface` / `--surface-2` / `--line` / `--text*`）表达：免费状态、当前方案信息、未选方案、说明与脚注。
- 禁止：`--warn-*` 用于推荐标签、选中卡、价格、Plus 徽章、会员已生效、当前订阅卡。

---

## 4. 字号与间距体系

### 4.1 字号五档（`.membership-page` 内）

| 档 | 字号/行高/字重 | 用途 |
|---|---|---|
| 1 | **26px / 1.15 / 700** | 方案价格数字（`$359.99`）；PLUS 合并卡标题「Plus 会员」；等宽数字 `font-variant-numeric: tabular-nums` |
| 2 | **20px / 1.3 / 700** | 区块标题：「升级到 Plus」「变更方案」 |
| 3 | **16px / 1.5 / 600 或 400** | 方案名（600）、状态条「尚未订阅 Plus」（600）、权益句（400）、合并卡方案行「年度订阅 · 12 个月」（600） |
| 4 | **14px / 1.5 / 400–600** | 方案副行「每 12 个月自动续订」（400）、有效期行（400）、状态条到期行（400）、续订状态行（400/600）、变更规则句（400） |
| 5 | **12px / 1.55 / 400–600** | 脚注：按钮下自动续订说明、页脚绑定短句、折叠正文、页脚链接、pill 文字（12/600）、推荐标签（12/600）、折叠开关（12/600） |

- 共享按钮 `.primary` / `.secondary` 保持既有 **17px/600**（`styles.css:874-910`），不在本页改写共享按钮字号；按钮最小高 **48px**（`.membership-actions > button { min-height: 48px }`，iOS/Android 一致，原 iOS 44 改 48）。
- 页头「会员」沿用 `.settings-head h1` 20px/600（`styles.css:1609-1620`），不动。
- 200% 字号：字号用 px（与全站一致），布局约束为——所有文字容器允许换行、无固定高度、`white-space: normal`；价格行 `flex-wrap: wrap`；按钮 `white-space: normal; overflow-wrap: anywhere; line-height: 1.25; padding: 12px 16px; min-height: 48px`（允许增高）。

### 4.2 间距三档与尺寸

| 项 | 值 |
|---|---|
| 页面内边距 | `16px 16px 44px`（沿用 `.membership-page`） |
| 组内间距（in） | 4px（方案名↔价格）/ 8px（标题↔权益、价格↔副行、标签行）/ 12px（方案卡↔主按钮） |
| 组间间距（group） | 20px（状态条↔升级区、合并卡↔变更方案卡、卡片↔说明） |
| 区块间距（section） | 28px（正文内容↔页脚说明区） |
| 卡片内边距 | 16px（状态条 10px 12px；合并卡 16px；变更卡 16px） |
| 圆角 | 内容卡 14px；状态条 12px；pill/标签 999px；按钮 6px（共享 `.primary/.secondary`） |
| 触控热区 | 主/次按钮 ≥48px 高、全宽；折叠开关 `min-height: 44px`；页脚链接 `min-height: 44px; min-width: 44px`（Android 48，沿用现有规则 `membership.css:246-249`）；方案卡整卡可点（≥72px 高） |
| 页脚说明 | 短句 12px `--text-muted`；折叠开关 12/600 `--accent-ink` + 14px chevron（`aria-hidden`）；折叠正文 12px `--text-muted`，`line-height: 1.55`，上方 8px、`border-top: 1px solid var(--accent-border)`、`padding-top: 8px` |

---

## 5. 两状态逐屏结构与组件规格

### 5.1 统一骨架（两状态同序）

```
settings-head（宿主：‹ 返回 + 居中「会员 / Membership」；原生导航可见时隐藏 web 顶栏，不改）
.membership-page
  ├─ ① 状态区（FREE：紧凑状态条；PLUS：合并「身份 + 当前订阅」卡；CHECKING/错误/冲突：中性状态卡）
  ├─ ② 主任务区（FREE：升级区＝区块标题 + 权益句 + 方案单选组 + 主按钮 + 续订说明；PLUS：合并在 ① 卡内＝管理订阅主按钮）
  ├─ ③ 次任务区（仅 PLUS：变更方案卡＝区块标题 + 一句规则 + 描边次按钮 + 变更规则折叠；待生效时改为待生效卡）
  └─ ④ 页脚说明区（28px 上间距）：短版绑定说明 +「订阅说明 ▾」+ 服务条款 · 隐私政策
```

### 5.2 FREE 可购买（图 1 场景）

1. **状态条** `.membership-status`（`background: var(--surface-2); border: 1px solid var(--line); border-radius: 12px; padding: 10px 12px;`）
   - 行 1 `.membership-status-row`（flex, gap 8, align-center）：
     - `.membership-badge`：`免费版 / Free plan`（12/600，`--text-muted`，1px `--line-strong`，padding 2px 8px，radius 999px；**中文化**，原 `FREE`）
     - `.membership-status-text`：`尚未订阅 Plus / Not subscribed to Plus`（16/600 `--text-body`）
   - 行 2（仅 `store.notice === "membershipEnded"` 且 `fullUntil` 非空）`.membership-status-sub`（14/400 `--text-muted`，`role="status"`）：`Plus 已于 2027年1月1日 07:19 到期，可重新订阅。`
   - 其它 `noticeText`（`restoreNone`、`unboundEndedNote`、`awaitingNotApproved`、无 `fullUntil` 的 `membershipEnded`）继续用 `.membership-notice`（中性）显示在状态条下方，`role="status"`。
   - 离线：`.membership-note` `role="status"`「离线：购买与恢复需要联网。」紧贴状态条下方（14px `--text-muted`，不额外加卡片）。
2. **升级区** `.membership-upgrade`（与状态条 20px 间距）
   - `.membership-section-title`：`升级到 Plus / Upgrade to Plus`（20/700 `--text`）
   - `.membership-benefit`（margin-top 8）：`发送图片和语音消息。接收消息永远免费。`（16/400 `--text-body`）
   - `.plan-wrap`（`role="radiogroup"`，`aria-label={t.planGroup}`；margin-top 16；gap 10）：
     - 两张 `.plan-card`（`<button type="button" role="radio" aria-checked tabIndex>`，padding 16，border 1px `--line`，radius 14，bg `--surface`，flex column，gap 8，text-align left）：
       - 行 1 `.membership-plan-head`（flex，align-center，gap 10）：
         - `.membership-plan-radio`（18×18 圆，1.5px `--line-strong`；选中：border-color `--accent-ink`，内部 10px 圆点 `--accent-ink`；`aria-hidden="true"`）
         - `.plan-name`（16/600 `--text`）：`年度订阅 / Annual`、`季度订阅 / Quarterly`
         - `.plan-tag`（仅年度；margin-left auto；12/600 `--accent-ink`；bg `--accent-dim`；border 1px `--accent-border-strong`；padding 2px 8px；radius 999px）：`推荐 / Recommended`
       - 行 2 `.membership-price-row`（flex，baseline，gap 6，`flex-wrap: wrap`）：
         - `.membership-price`（26/700 `--text`，tabular-nums）：StoreKit `displayPrice`，如 `$359.99`
         - `.membership-period`（14/400 `--text-muted`）：`/ 年`、`/ 3 个月`（en `/ year`、`/ 3 months`）
       - 行 3 `.plan-sub`（14/400 `--text-muted`）：`每 12 个月自动续订`、`每 3 个月自动续订`（去重，不再写“12 个月 · 每 12 个月…”）
     - 选中态 `.plan-card.selected`：`border-color: var(--accent-ink); background: var(--accent-dim); box-shadow: 0 0 0 1px var(--accent-ink);`（视觉 2px 描边、不引起回流）；价格/文字保持 `--text`。
     - 禁用态（`!purchaseReady`，如不可购买/离线/处理中）：原生 `disabled`（全局 `button:disabled { opacity: .45 }`），不加 hover。
     - 键盘（沿用 `pickPlanFromKey`）：`ArrowLeft/Up` 在 quarterly↔annual 间切换并聚焦目标 radio；`Tab` 只停当前选中项（`tabIndex` roving）；`Space/Enter` 选中。
   - `.membership-actions`（margin-top 12）：`<button class="primary" disabled={!purchaseReady}>`（min-height 48，全宽）：
     - 文案：`订阅年度方案 · $359.99 / 年`（季度选中：`订阅季度方案 · $105.99 / 3 个月`）；`price` 缺失时回退 `订阅 / Subscribe`（既有 `t.subscribe`）。
   - `.membership-auto-renew`（margin-top 8；12/400 `--text-muted`）：按选中方案动态——`每 12 个月自动续订，可随时在 App Store 取消；取消后当前周期结束前仍可使用。`（季度：`每 3 个月自动续订，…`）
   - 不可购买（`canPurchase === false`，iOS）：方案卡与主按钮 `disabled`；按钮下 `.membership-note`：`此版本暂不支持购买。 / Purchases aren’t available in this build yet.`；不显示恢复购买入口（0.3.79 既定）。
   - 平台说明（`platformNote`）与 `purchaseUnavailable` 均用 `.membership-note`（12px `--text-muted`）放主按钮下方。
3. **页脚** `.membership-footer`（margin-top 28；flex column；gap 10）
   - `.membership-footnote`（12/400 `--text-muted`）：`订阅权益绑定当前地址；更换地址或删除服务端账号后无法恢复。`
   - `.membership-disclosure`：
     - `<button class="membership-disclosure-toggle" type="button" aria-expanded="false" aria-controls="mp-details">订阅说明 <svg class="ic chevron" aria-hidden="true"/></button>`（12/600 `--accent-ink`；min-height 44；无边框无底；chevron 14px，展开旋转 180°）
     - `<div class="membership-disclosure-panel" id="mp-details" hidden>`：完整原文 `addressBindingNotePurchasable`（12/400 `--text-muted`，原文一字不删）。
   - `.membership-links`：`服务条款 · 隐私政策`（既有 `.membership-link`，12px `--accent-ink` 下划线，44px 热区）。

### 5.3 PLUS 生效（图 2 场景）

1. **合并卡** `.membership-account-card`（`background: var(--accent-dim); border: 1px solid var(--accent-border-strong); border-radius: 14px; padding: 16px; display: flex; flex-direction: column; gap: 10px;`）
   - 行 1 `.membership-account-head`（flex，gap 8，wrap，align-center）：
     - `.membership-badge.plus`：`PLUS`（12/600 `--accent-ink`；bg `--surface`；border 1px `--accent-border-strong`）
     - `.membership-account-status`：`会员已生效 / Membership active`（14/600 `--accent-ink`）
     - 右侧 `.membership-pill`（margin-left auto；三态见 §6.3）：
       - on：`● 自动续订中 / Auto-renewing`（12/600 `--accent-ink`，bg `--surface`，border `--accent-border-strong`，圆点 `--accent-ink`）
       - off：`● 已取消自动续订 / Auto-renew off`（12/600 `--warn-ink`，bg `--warn-dim`，border `--warn-ink`）
       - unknown：不显示 pill
   - 行 2 `.membership-account-title`：`Plus 会员 / Plus membership`（26/700 `--text`）
   - 行 3 `.membership-benefit`：`发送图片和语音消息。接收消息永远免费。`（16/400 `--text-body`；去掉与条款重复的“会员跟随此地址”）
   - 分隔：`border-top: 1px solid var(--accent-border); margin: 4px 0 0; padding-top: 12px`（`.membership-account-detail` 包裹下面三行）
   - 行 4 `.membership-plan-line`：`年度订阅 · 12 个月 / Annual · 12 months`（16/600 `--text`）
   - 行 5 `.membership-until`：`有效期至 2027年1月2日 11:38`（14/400 `--text-body`；日期走 §8 本地化格式）
   - 行 6 `.membership-renew-line`（flex，gap 8，wrap，align-center）：
     - on：`<span class="membership-renew-note">到期后自动续订 / Renews automatically on expiry</span>`（14/400 `--text-muted`）
     - off：`<span class="membership-renew-note warn">还剩 1 小时 / 1 hr left</span>`（14/600 `--warn-ink`）
     - unknown：`<span class="membership-renew-note">续订与取消由 App Store 管理。/ Renewal and cancellation are managed by the App Store.</span>`（14/400 `--text-muted`）
   - 行 7 `.membership-actions`：`<button class="primary">管理订阅 / Manage subscription</button>`（min-height 48，全宽；**主按钮**；仅在 `managed && !crossChannelReadOnly` 时显示，与现逻辑一致）
   - 跨端只读/未知：不显示管理按钮；`plusNote`（渠道说明）以 `.membership-note` 放在卡片下方（12px muted）。
2. **变更方案卡** `.membership-change-card`（与合并卡 20px 间距；`background: var(--surface); border: 1px solid var(--line); border-radius: 14px; padding: 16px; display: flex; flex-direction: column; gap: 8px;`）
   - `.membership-section-title`：`变更方案 / Change plan`（20/700；**无右上角胶囊**）
   - `.membership-change-rule`（14/400 `--text-body`）：按方向一句——
     - 当前年度 → 目标季度（降级）：`降级将在当前周期结束后生效。 / Downgrades take effect at the end of the current period.`
     - 当前季度 → 目标年度（升级）：`升级即时生效并按比例结算。 / Upgrades take effect immediately with proration.`
   - `<button class="secondary membership-switch-btn" disabled={…}>`（min-height 48，全宽；**tonal 实底 `--surface-2` + `1px solid var(--text-muted)` 边界 + 左侧 20px 切换图标**，见 §6.1.1）：**有意两行**——第一行 17/600 `--text`「切换到季度订阅 / 切换到年度订阅」，第二行 14/600 `--text-body`「$105.99 / 3 个月 / $359.99 / 年」（en「Switch to Quarterly」/「$105.99 / 3 months」、「Switch to Annual」/「$359.99 / year」；价格+周期来自 StoreKit；周期组不拆），见 §6.1.2。**0.3.83 修订**：不再以透明描边的 `.secondary` 原样呈现——实底 + 图标 + 600 字重明确可点 affordance，仍为中性 tonal、不抢上方「管理订阅」主按钮。**0.3.84 修订**：单行长句改为有意两行，避免价格与周期被拆行/孤立「个月」。
   - `.membership-disclosure`：`变更规则 ▾`（12/600 `--accent-ink`，min-height 44）→ 展开完整 `switchRules`（改写去掉 ASC，见 §7）。
   - 显示条件沿用现逻辑（`currentPlan && otherPlan && planPrice(otherPlan) && !serverHasPending && !operation && !crossChannelReadOnly`）。
3. **待生效降级卡**（`pendingTarget`，替换变更方案卡，`.membership-change-card` 同底）：
   - 行 1：`<strong>已请求变更方案 / Plan change requested</strong>`（16/600）+ `.change-tag.pending` `待生效 / Pending`（12/600 `--accent-ink`，bg `--accent-dim`，border `--accent-border-strong`）
   - 行 2 `.change-text`（14/400 `--text-body`）：`当前年度订阅到期后（2027年1月2日 11:38）将切换为季度订阅。期间保持年度权益；如需更改或取消，请在 App Store 中管理。`（日期本地化）
   - 行 3 `.change-hint`（12/400 `--text-muted`）：`无需再次操作，到期后自动生效。`
   - 无按钮。
4. **页脚**：同 §5.2 结构；短句用 PLUS 中性短句 `会员绑定当前地址；更换地址或删除服务端账号后无法恢复。管理订阅请在 App Store 操作。`；折叠正文仍为完整原文 `addressBindingNotePurchasable`；**不显示**单独的自动续订脚注（自动续订状态已在合并卡行 6 表达，只出现一处）。

### 5.4 其它状态（加载 / 错误 / 处理中 / 冲突）

| 状态 | 结构 | 文案（沿用既有 key） |
|---|---|---|
| `CHECKING` | `.membership-card` 中性卡（`background: var(--surface); border: 1px solid var(--line); border-radius: 14px; padding: 16px;`）＋徽章行（`CHECKING` 徽章 + 无状态字）＋ `.membership-title`（20/700）`会员状态`＋ `.membership-checking`（14px `--text-muted`，`role="status"`） | `正在检查会员状态… / Checking membership status…`（probe 时 `正在检查订阅状态… / Checking your subscription…`） |
| `CHECK_FAILED` | 同上＋`role="alert"` 文本＋`.secondary` 重试按钮（min-height 44/48） | `无法检查会员状态，请检查网络后重试。` / `重试`（重试中 `正在检查…`） |
| `PROCESSING` | 中性卡 `会员状态` ＋ `.membership-sync-card`（spinner、标题、副文、步骤、关闭提示） | 既有 `purchasing/restoring/confirmingTitle/confirmingSub/confirmingLeave/confirmingStep1-3/awaitingTitle/awaitingSub/awaitingDismissHint/awaitingDismiss/restoreStagedNotice/restoreStagedSub/switchingConfirm*` |
| `BLOCKED` / `BLOCKED_UNBOUND` / `PROBE_FAILED` | 中性卡（`会员状态`）＋ `.membership-conflict-card`（border `--line-strong`；`role="status"`，`aria-labelledby`，标题可聚焦）＋ 既有 `.membership-conflict-alert`（border `--warn-ink`，仅“App Store 已完成交易但未生效”警示）＋ 主/次按钮（`primary` 管理/重试、`secondary` 另一动作）＋ 提示与支持链接 | 既有 `conflict*` / `unbound*` / `probeFailed*` 全部沿用（见 §7） |
| 错误提示（`store.error`） | `.membership-notice` 中性卡（border `--line-strong`，`role="alert"`，14px `--text`）＋ 可选重试按钮 | 既有 `errorConflict/errorValidation/errorUnavailable/errorNetwork/errorGeneric/purchaseFailed` |
| 管理订阅弹窗（PLUS，`managed`） | `.dialog-wrap.show` → `.dialog.membership-manage`（`role="dialog" aria-modal="true" aria-labelledby`）：标题 `管理订阅`（20/700）、当前方案（16/600）、`有效期至 {本地日期}`（14px）、`manageNote/manageNoteAutoRenewOff`（14px `--text-body`）、按钮 `在 App Store 中管理`（primary）+ `关闭`（secondary），按钮全宽 min-height 48；Esc/遮罩/关闭 → 回焦触发按钮（沿用 `useDialogFocus` + `restoreManageFocus`） | 既有 `manage*` 文案；日期本地化 |

> 说明：`CHECKING`/`CHECK_FAILED`/`PROCESSING`/`BLOCKED`/`PROBE_FAILED` 保持既有中性卡与全部文案/行为，只做两处对齐：① 去掉 `.membership-card.plus` 的 `--warn-*` 样式（PLUS 不再走该卡）；② 中性卡标题统一 20/700（原 28/700），与新的字号五档一致。

---

## 6. 交互与状态机

### 6.1 主按钮 / 次按钮

| 状态 | 主按钮（`.primary`，青色，每屏唯一） | 次按钮（`.secondary`，描边） |
|---|---|---|
| FREE 可购买 | `订阅年度方案 · $359.99 / 年`（或季度）→ `controller.purchase(plan)`；`!purchaseReady` 禁用 | 无（页脚链接/折叠开关为文字级） |
| FREE 不可购买（iOS） | 同上但禁用；下方 `此版本暂不支持购买。` | 无 |
| PLUS 可管理（managed） | `管理订阅` → 打开管理弹窗 | 两行「切换到季度订阅」/「$105.99 / 3 个月」（tonal `.secondary.membership-switch-btn`，见 §6.1.1、§6.1.2）→ `controller.purchase(otherPlan)` |
| PLUS 跨端只读 | 无 | 无（无变更卡） |
| 待生效 | 无 | 无 |
| 冲突/阻断 | `在 App Store 中管理订阅`（或 `重新检查` 为 primary，依 `conflictPrimaryRecheck`） | 另一动作（`secondary`） |
| 处理中 | 无（仅关闭提示文字按钮） | — |

- 点击热区：主/次按钮全宽、min-height 48px；折叠开关 min-height 44px；页脚链接 ≥44×44（Android 48）。
- 按压态：沿用全局 `button:not(:disabled):active { filter: brightness(0.92) }`；hover 仅 `(hover: hover) and (pointer: fine)`。
- 禁用态：原生 `disabled`（全局 opacity .45、`cursor: not-allowed`）；`aria-disabled` 同步可选（原生 disabled 已足够，沿用现状）。

#### 6.1.1 变更方案切换按钮（0.3.83 修订）

> **0.3.84 修订（修订 61）**：本节的按钮 affordance（tonal 底 / `--text-muted` 1px 边 / 20px 图标 / hover·pressed·focus·disabled 口径 / 不抢主按钮）**全部不变**；仅标签排版与文案改为**有意两行**，见 §6.1.2。下表「结构」「尺寸」「两方向」三行及「无障碍」「200% / 320px」段中与两行标签冲突的旧描述（单行 `switchToPlanWithPrice`、`overflow-wrap: anywhere`）以 §6.1.2 为准。

**问题**：PLUS 生效态「变更方案」卡里的切换按钮原为共享 `.secondary` 原样外观（透明底 + 1px 描边 + 17px 常规字重、无图标），在 `--surface` 卡内看起来像一段文字说明/输入框，用户反馈「不像可以点击的按钮」。

**目标**：在不改共享 `.secondary`、不改文案键 `switchToPlanWithPrice` 与业务逻辑、不抢上方「管理订阅」青色主按钮的前提下，让切换按钮一眼是「可点的次级按钮」。

| 项 | 规格 |
|---|---|
| 类 | `<button class="secondary membership-switch-btn" type="button">`（保留 `.secondary` 提供全宽/6px 圆角/17px/居中布局；**覆盖规则一律写 `.secondary.membership-switch-btn`（特异性 0,2,0）**，不得只写 `.membership-switch-btn`——`styles.css:900` 的 `.secondary { border: 1px solid var(--border-control) }` 与单类同特异性，且生产加载顺序 `membership.css` 先、`styles.css` 后，同特异性后到者胜会使 `border-color` 回落 `--border-control`（深色 = `--line-strong` 24%，对 tonal 底约 2.04:1、对卡 1.61–2.09:1，不达标）；`.membership-switch-btn` 为 `membership.css` 内作用域覆盖，**不改 `styles.css` 共享 `.secondary`**） |
| 结构 | 左侧 `<svg class="membership-switch-icon" viewBox="0 0 24 24" aria-hidden="true">`（20×20 双向切换箭头：上行右箭头 + 下行左箭头；`fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; flex: 0 0 auto`）+ `<span class="membership-switch-label">`（**0.3.84 起为两行标签**：`.membership-switch-action` + `.sr-only` 逗号 + `.membership-switch-terms`（`.membership-switch-price` + 空格 + `.membership-switch-period`），精确 DOM/CSS 见 §6.1.2）；**无右侧 chevron**——同一张卡下方已有「变更规则 ▾」折叠开关，右侧 chevron 会被误读为展开/进入下一页；切换语义只由左侧双向箭头表达 |
| 底 | `background: var(--surface-2)`（tonal 中性实底：深色叠在 `--surface` 卡上合成 `#2b323f`；浅色 `#E9F1EF`） |
| 边 | `1px solid var(--text-muted)`（深浅两主题对按钮底与卡底均 ≥3:1，见 §10；不用 `--border-control`：其深色值 = `--line-strong` 24%，对 tonal 底仅 1.60:1） |
| 字/图标 | 第一行与图标 `color: var(--text)`、`font-weight: 600`（与 `.primary` 同字重，区别于正文 400）；第二行（0.3.84）`color: var(--text-body)`、14px/600（见 §6.1.2）；图标 `currentColor` 随按钮 `color` |
| 尺寸 | 全宽、`min-height: 48px`（`.membership-actions > button` 既有）、`padding: 12px 16px`（`.secondary` 既有）、`gap: 8px`、`border-radius: 6px`、第一行 `line-height: 1.25`、第二行 `line-height: 1.35`、两行 `row-gap: 2px`（100% 时固定两行约 68px 高；200% / 320px 按行组折行增高，图标 `flex: none` 不压字；见 §6.1.2） |
| 层级 | 中性 tonal（无 accent 底/无 accent 字/无 accent 边）；每屏仍只有「管理订阅」一个 `--accent` 实底主按钮；与下方 `--accent-ink` 文字级「变更规则 ▾」层级清楚 |
| 两方向 | 年→季（降级）与季→年（升级）同一组件、同一图标，仅文案与规则句按方向变化：两行「切换到季度订阅」/「{price} / 3 个月」与「切换到年度订阅」/「{price} / 年」（en「Switch to Quarterly」/「{price} / 3 months」与「Switch to Annual」/「{price} / year」；0.3.84 起去掉两段之间的「 · 」） |

**状态**：

| 状态 | 触发 | 表现 | 对比（实测，见 §10） |
|---|---|---|---|
| 默认 | — | `--surface-2` 底 + `--text-muted` 1px 边 + `--text` 第一行/图标（600）+ `--text-body` 第二行（14/600） | 第一行/图标 浅 16.31:1 / 深 11.46:1；第二行 浅 12.73:1 / 深 8.60:1（0.3.84）；边界 浅 5.58（对底）/ 6.40（对卡）、深 5.00 / 5.82 |
| Hover（仅桌面 `(hover: hover) and (pointer: fine)`） | 指针悬停 | `border-color: var(--text)`（边界由 muted 提到主文字；底不变、不加 accent） | 边界 浅 16.31:1 / 深 11.46:1 |
| Pressed（按下） | 手指/鼠标按住 | 沿用全局 `button:not(:disabled):active { filter: brightness(0.92) }`：整钮略变暗（浅色底 `#E9F1EF` → 约 `#D6DEDC`；深色 `#2b323f` → 约 `#282e3a`）；`brightness` 同时压暗两行文字与底 | 第一行/图标 浅 13.8:1 / 深 10.1:1（实测 13.81 / 10.09–10.11）；第二行 浅 11.09:1 / 深 7.66:1（0.3.84） |
| Focus-visible（键盘焦点） | Tab / 外接键盘聚焦 | 沿用全局 `button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px }`（`html.keel-pointer-modality` 触控会话不显示焦点环） | 焦点环 浅 6.11（对卡）/ 5.32（对底）、深 11.28 / 8.71 |
| Disabled（原生 `disabled`：`!canPurchase \|\| offline \|\| !mobileStore \|\| store.purchaseBlocked`） | 离线 / 不可购买 / 商店阻塞 | `.membership-page .membership-switch-btn:disabled { opacity: 1; background: transparent; border-color: var(--line); color: var(--text-muted); cursor: not-allowed; }` + `.membership-page .membership-switch-btn:disabled .membership-switch-terms { color: var(--text-muted); }`——去掉 tonal 实底（回归卡底）、两行文字与图标均降为 muted、边框退为 `--line` 装饰线；仍可读、明显不可点 | 两行文字/图标 浅 6.40:1 / 深 5.82:1（禁用控件本不受 1.4.11 约束，仍保持 ≥4.5:1） |

**无障碍**：原生 `<button type="button">`，可访问名称 = 完整按钮文案（含价格与周期；0.3.84 起两行之间有 `.sr-only` 逗号停顿：`切换到季度订阅, $105.99 / 3 个月` / `Switch to Quarterly, $105.99 / 3 months`）；图标 `aria-hidden="true"` 不单独朗读；Enter/Space 原生触发；不新增 i18n 键、不新增图标资源文件。

**200% / 320px**：`font-size` 继承 `.secondary` 17px（随系统缩放），第二行 14px 同倍率缩放；两行各自成组折行、按钮增高、图标在两行间垂直居中且不压缩；无横向溢出（各宽度实测见 §6.1.2）。

#### 6.1.2 切换按钮两行标签（0.3.84 修订 61）

**问题**：用户 0.3.83 真机截图确认 tonal 按钮样式已生效，但按钮单行文案「切换到季度订阅 · $149.99 / 3 个月」在常见 iPhone 宽度下折行，第二行只剩孤立的「个月」（第一行末尾为「$149.99 / 3」）——`overflow-wrap: anywhere` 让断行落在「3」与「个月」之间，看起来像断句错误；英文「Switch to Quarterly · $149.99 / 3 months」在 375/390 宽同样会把「months」单独折到第二行；年付方向「切换到年度订阅 · $359.99 / 年」在 390 恰好一行，320 仍可能断在「/」与「年」之间。

**目标**：把按钮文案从「一条长句碰运气折行」改为**有意两行**——第一行只放操作（切换到某方案），第二行只放条款（价格 + 周期）；周期组（`/ 3 个月`、`/ 3 months`、`/ 年`、`/ year`）在任何宽度 / 字号下都不拆、不出现孤立单位；不改 0.3.83 的按钮 affordance（tonal 底、`--text-muted` 边、20px 图标、hover / pressed / focus / disabled 口径），不抢「管理订阅」主按钮。

**为什么固定两行而不是「放得下就一行」**：单行整句在 390 宽只差 1–2px 才放得下（实测 260.6px vs 标签可用 262px），iOS 字体度量与不同 `displayPrice`（`US$105.99` 等）会让「一行 / 两行」在不同机型、语言、币种间来回跳变；固定两行让 320/375/390/430、zh/en、降级 / 升级、任意价格格式的结构完全一致，也便于测试断言。

**DOM（`MembershipPage.tsx:1092-1116`，标签在 `1108-1115`）**：

```tsx
<button
  className="secondary membership-switch-btn"
  type="button"
  disabled={!canPurchase || offline || !mobileStore || store.purchaseBlocked}
  onClick={() => void controller.purchase(otherPlan)}
>
  <svg className="membership-switch-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M7 7h11m0 0-3.2-3.2M18 7l-3.2 3.2M17 17H6m0 0 3.2-3.2M6 17l3.2 3.2" />
  </svg>
  <span className="membership-switch-label">
    <span className="membership-switch-action">
      {otherPlan === "annual" ? t.switchToAnnual : t.switchToQuarterly}
    </span>
    <span className="sr-only">, </span>
    <span className="membership-switch-terms">
      <span className="membership-switch-price">{planPrice(otherPlan) ?? ""}</span>{" "}
      <span className="membership-switch-period">
        {otherPlan === "annual" ? t.periodAnnual : t.periodQuarterly}
      </span>
    </span>
  </span>
</button>
```

- 按钮本身、`disabled` 条件、`onClick`、左侧 `membership-switch-icon`（20px、`aria-hidden="true"`、`focusable="false"`、路径不变）与「无右侧 chevron」全部沿用 0.3.83。
- 标签三层：`.membership-switch-action`（第一行）、`.sr-only` 逗号（读屏停顿，绝对定位不参与布局；`styles.css:8230` 既有 `.sr-only`，不改其定义）、`.membership-switch-terms`（第二行，含 `.membership-switch-price` + 空格 + `.membership-switch-period`）。
- 价格仍写 `planPrice(otherPlan) ?? ""`（按钮仅在 `planPrice(otherPlan)` 非空时渲染），周期写 `otherPlan === "annual" ? t.periodAnnual : t.periodQuarterly`。

**CSS（`membership.css:558-561` 的 `.membership-switch-label` 替换为下列 1 条 + 新增 5 条；其余 0.3.83 规则不动）**：

```css
.membership-switch-label {
  min-width: 0;
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  row-gap: 2px;
  overflow-wrap: normal;
}

.membership-switch-action {
  min-width: 0;
}

.membership-switch-terms {
  min-width: 0;
  font-size: 14px;
  line-height: 1.35;
  font-weight: 600;
  color: var(--text-body);
}

.membership-switch-price {
  overflow-wrap: anywhere;
}

.membership-switch-period {
  white-space: nowrap;
}

.membership-page .membership-switch-btn:disabled .membership-switch-terms {
  color: var(--text-muted);
}
```

- `.membership-switch-label`：由「单行 `overflow-wrap: anywhere`」改为列向 flex（`row-gap: 2px`），两行各自居中；`overflow-wrap: normal` 使第一行只在 CJK 字符间 / 空格处折行，`$105.99` 不再被任意位置拆开。
- 第一行 `.membership-switch-action` 继承按钮 17px/600 `--text` 与 `.membership-actions > button` 的 `line-height: 1.25`。
- 第二行 `.membership-switch-terms`：14px/600 `--text-body`、`line-height: 1.35`（档 4 的 14px 字号 + 600 字重；比第一行小 3px 且用 `--text-body`，让价格条款视觉上轻于操作，不抢主按钮）；价格与周期之间保留普通空格，可且仅可在该空格处折行。
- `.membership-switch-price { overflow-wrap: anywhere }`：仅作极端超长价格（200% 字号 + 超长 `displayPrice`）的兜底，正常情况不触发断行。
- `.membership-switch-period { white-space: nowrap }`：`/ 3 个月`、`/ 3 months`、`/ 年`、`/ year` 整段（含数字与斜杠）永不拆开——「3」与「个月 / months」不分离，也不会出现孤立「个月 / months」。
- 禁用态补 `.membership-page .membership-switch-btn:disabled .membership-switch-terms { color: var(--text-muted); }`（第二行显式 `--text-body`，否则不随按钮 `--text-muted` 降级）；特异性 0,4,0 高于 `.membership-switch-terms`（0,1,0），与规则顺序无关。
- 图标垂直居中：`.secondary { align-items: center }` 对两行标签整体居中（不变）。
- **不改** `styles.css` 共享 `.primary` / `.secondary` / `.sr-only`；不改 `.membership-actions > button` 的 `min-height: 48px; white-space: normal; overflow-wrap: anywhere; line-height: 1.25`。

**文案（复用现有键，无新键；en 两键首字母大写）**：

| 方向 | 第一行 `.membership-switch-action` | 第二行 `.membership-switch-terms` | 可访问名称 |
|---|---|---|---|
| 降级（年度→季度）zh | `切换到季度订阅`（`t.switchToQuarterly`） | `$105.99 / 3 个月`（`planPrice("quarterly")` + 空格 + `t.periodQuarterly`） | `切换到季度订阅, $105.99 / 3 个月` |
| 升级（季度→年度）zh | `切换到年度订阅`（`t.switchToAnnual`） | `$359.99 / 年`（`planPrice("annual")` + 空格 + `t.periodAnnual`） | `切换到年度订阅, $359.99 / 年` |
| 降级 en | `Switch to Quarterly`（`t.switchToQuarterly`，en 值由 `Switch to quarterly` 改为首字母大写） | `$105.99 / 3 months`（`t.periodQuarterly` = `/ 3 months`） | `Switch to Quarterly, $105.99 / 3 months` |
| 升级 en | `Switch to Annual`（`t.switchToAnnual`，en 值由 `Switch to annual` 改为首字母大写） | `$359.99 / year`（`t.periodAnnual` = `/ year`） | `Switch to Annual, $359.99 / year` |

- 价格一律来自 StoreKit `displayPrice`（`$105.99` / `$359.99` 为 storekit 占位；真机为 `$149.99` 等地区 / 沙盒值），不硬编码。
- 与 0.3.83 可见文案相比：去掉两段之间的「 · 」（分行后不再需要），其余措辞逐字不变（zh 不变；en 保留 `Switch to Quarterly` / `Switch to Annual` 大写方案名，与主按钮 `Subscribe to Quarterly`、方案卡 `Quarterly` 一致）。
- 读屏：`.sr-only` 逗号让可访问名称在操作与条款之间停顿；图标 `aria-hidden` 不单独朗读。

**i18n 改动（`membershipI18n.ts`；`i18n.ts` 不改）**：

- `switchToQuarterly`（en `:239`）：`"Switch to quarterly"` → `"Switch to Quarterly"`；zh `:455` `"切换到季度订阅"` 不变。
- `switchToAnnual`（en `:238`）：`"Switch to annual"` → `"Switch to Annual"`；zh `:454` `"切换到年度订阅"` 不变。
- 删除 `switchToPlanWithPrice`（接口 `:59`、en `:240-241`、zh `:456-457`）：改两行后页面不再调用，成为死键；两键此前也无其它调用点（全仓仅 `membershipI18n.ts` 定义与两处测试断言），删除不影响其它页面。
- 复用 `periodAnnual`（`/ 年`、`/ year`）、`periodQuarterly`（`/ 3 个月`、`/ 3 months`）与 `planPrice(otherPlan)`；**无新增键**。
- 测试同步：删除 `membershipPresentation.test.ts:592-599` 与 `membershipState.test.ts:1367-1370,1489-1492` 对 `switchToPlanWithPrice` 的断言；`membershipPresentation.test.ts:194` 的 `assert.match(page, /t\.switchToPlanWithPrice/)` 改为两行结构断言（见 §14 落码测试）。

**各宽度 / 200% 表现（原型 f1–f10 实测；标签可用宽度 = 屏宽 − 128px：320→192、375→247、390→262、430→302）**：

| 宽度 / 字号 | 降级 zh | 升级 zh | 降级 en | 升级 en | 按钮高 |
|---|---|---|---|---|---|
| 320 / 100% | 切换到季度订阅 / $105.99 / 3 个月（各一行） | 切换到年度订阅 / $359.99 / 年 | Switch to Quarterly / $105.99 / 3 months | Switch to Annual / $359.99 / year | 68.1px |
| 375 / 100% | 各一行 | 各一行 | 各一行 | 各一行 | 68.1px |
| 390 / 100% | 各一行 | 各一行 | 各一行 | 各一行 | 68.1px |
| 430 / 100% | 各一行 | 各一行 | 各一行 | 各一行 | 68.1px |
| 320 / 200% | 切换到季度 / 订阅（34px 折 2 行）/ $105.99 / / 3 个月（28px 折 2 行） | 切换到年度 / 订阅 / $359.99 / 年（1 行） | Switch to / Quarterly / $105.99 / / 3 months | Switch to / Annual / $359.99 / year（1 行） | 188.6 / 150.8px |
| 375 / 200% | 各一行（238 / 210.4 ≤ 247） | 各一行 | Switch to / Quarterly / $105.99 / / 3 months（250.6 > 247） | Switch to / Annual / $359.99 / year（1 行） | 108.3 / 188.6 / 150.8px |
| 390 / 200% | 各一行 | 各一行 | Switch to / Quarterly / $105.99 / 3 months（1 行，250.6 ≤ 262） | 各一行 | 108.3 / 150.8px |
| 430 / 200% | 各一行 | 各一行 | 各一行 | 各一行 | 108.3px |

- 100%（320–430）：zh / en、降级 / 升级一律**恰好两行**（操作一行 + 条款一行），按钮 68.1px 高，无横向溢出；任何宽度都不再出现「$105.99 / 3」+ 孤立「个月」或孤立「months」。
- 200%：第一行与第二行各自成组折行；第二行只在价格与周期之间的空格处折行（`$105.99` / `/ 3 个月`、`$105.99` / `/ 3 months`），周期组整段不拆；最窄最坏情况 320 + 200%（f10）为 4 行、188.6px 高、无横向溢出，图标不压字。
- 已知非本组件现象（不在本次范围）：320 + 200% 英文时合并卡标题「Plus membership」（26px × 2）超出屏宽 14px（原型既有，与切换按钮无关）。

### 6.2 方案卡（radio）交互

- 结构：`<div class="plan-wrap" role="radiogroup" aria-label={t.planGroup}>` 内两个 `<button role="radio" aria-checked={selected} tabIndex={selected ? 0 : -1} data-plan>`；整卡可点。
- 点击/键盘：`setPlan(id)`；箭头键循环（`membershipPlanForArrow`，现有 `pickPlanFromKey`），切换后焦点移到目标卡；`Tab` 离开 radiogroup；`Space/Enter` 触发 `click` 选中。
- 选中变化联动：主按钮文案（`订阅年度方案…`/`订阅季度方案…`）、按钮下自动续订说明（12/3 个月）。
- 视觉：`.plan-card.selected` 用 accent 描边 + `--accent-dim` 底 + radio 圆点填充（形状 + 颜色双重线索，不只靠颜色）。

### 6.3 自动续订三态（PLUS 合并卡行 6）

| `autoRenew` / 可管理性 | pill | 行 6 文案 | 颜色 | 是否显示剩余时长 |
|---|---|---|---|---|
| `true` 且 `showAutoRenewStatus` | `● 自动续订中` | `到期后自动续订` | pill accent；文字 `--text-muted` | **不显示**（不再出现「还剩 1 小时」） |
| `false` 且 `showAutoRenewStatus` | `● 已取消自动续订` | `还剩 1 小时`（`formatMembershipRemaining`） | pill `--warn-ink`/`--warn-dim`；文字 14/600 `--warn-ink` | 显示（真正的时限提示） |
| 未知 / 跨端只读（`!showAutoRenewStatus`） | 无 pill | `续订与取消由 App Store 管理。` | `--text-muted` | 不显示 |

- 逻辑改动点：`MembershipPage.tsx:997-999` 的 `{remaining && showAutoRenewStatus ? <p className="membership-remaining">…` 改为只在 `status.autoRenew === false` 时渲染剩余时长；`autoRenew === true` 时渲染 `t.autoRenewOnLine`。
- 倒计时刷新沿用现有 30s tick 与到期 setTimeout（`MembershipPage.tsx:197-223`）。

### 6.4 折叠（disclosure）

- 订阅说明（页脚，FREE/PLUS）：`<button aria-expanded aria-controls="mp-binding-details">` + `<div id="mp-binding-details" hidden>`；点击切换 `hidden` 与 `aria-expanded`；chevron 旋转 180°；不改变其他布局；折叠正文完整原文（`addressBindingNotePurchasable`）。
- 变更规则（PLUS 变更卡）：同结构，`aria-controls="mp-switch-rules"`，正文为改写后的 `switchRules`。
- 键盘：原生 button（Enter/Space）；焦点留在开关；`aria-expanded` 变化可被读屏感知；折叠内容不参与 Tab 顺序（`hidden`）。

### 6.5 管理订阅弹窗

- 打开：点「管理订阅」→ `openManage(trigger)`；焦点入弹窗（`useDialogFocus`）；`aria-modal="true"`。
- 关闭：`关闭`/Esc/遮罩 → `closeManage()` → 回焦触发按钮（`restoreManageFocus`）；`在 App Store 中管理` → 关闭并 `controller.openManagement()`。
- 背景滚动锁定沿用现有 `.dialog-wrap`。

### 6.6 无障碍

- 页头：宿主 `.settings-head` 已有返回按钮 `aria-label={t.back}`（不改）。
- 状态条：`role="status"` 仅给到期/离线等动态提示行；「免费版」徽章为装饰性文字，读屏读“免费版 尚未订阅 Plus”。
- 方案组：`role="radiogroup"` + `aria-label={t.planGroup}`；radio `aria-checked`；推荐标签为可见文字（读屏读入）。
- 主按钮：文本即可访问名（含方案+价格+周期）；禁用态原生 `disabled`。
- 折叠：`aria-expanded` + `aria-controls`；chevron `aria-hidden="true"`。
- 合并卡：`<section aria-labelledby>` 或普通 `<div>`（无特殊 role）；标题用 `<h2>`（页面唯一 h2；`settings-head h1` 为 h1）；区块标题「升级到 Plus」「变更方案」用 `<h3>`。
- 错误/冲突：`role="alert"` / `role="status"` 沿用现状；冲突标题可聚焦（`tabIndex=-1`）。
- 焦点环：`:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }`（共享按钮已具备；新增类同样加）。
- 不只靠颜色：选中=描边+底色+radio 圆点；自动续订关闭=pill 文字+警示色；价格/周期文字。

### 6.7 键盘

- 方案卡：←/↑ 上一个、→/↓ 下一个（循环），Home/End 可选（未要求）；Enter/Space 选中。
- 折叠开关：Enter/Space 切换。
- 弹窗：Tab 循环（`useDialogFocus`），Esc 关闭。
- 页脚链接：原生 button，Tab 可达。

---

## 7. zh / en 最终文案表（旧 → 新，含所有状态）

> 文案原则：英文弯撇号 `’`；中文全角标点；不出现「帐户 ID」；不出现内部术语（ASC 等）；数字/价格来自 StoreKit `displayPrice`，不在文案中硬编码。

### 7.1 新增 / 修改 / 废弃键（`MembershipStrings`）

| key | 现状 zh / en | 新 zh / en | 状态 |
|---|---|---|---|
| `badgeFree` | `FREE` / `FREE` | `免费版` / `Free plan` | 改（AccountPage tier badge 同步变为“免费版/Free plan”） |
| `badgePlus` | `PLUS` / `PLUS` | 不变 | 保留 |
| `freeStatus` | `尚未订阅 Plus` / `Not subscribed to Plus` | 不变 | 保留 |
| `freeTitle` | `免费版` / `Free plan` | **不再渲染**（状态条用徽章+状态文字） | 废弃（key 可留可删；删则同步测试） |
| `freeLede` | `接收消息永远免费。订阅 Plus 后可发送图片和语音消息。` / `Receiving messages is always free. Subscribe to Plus to send photos and voice messages.` | 由 `plusBenefit` 取代（语序改为先 Plus 后免费） | 废弃 |
| `lede` | `可发送图片与语音消息。接收永远免费。会员跟随此地址。` / `Send photos and voice messages. Receiving is always free. Membership follows this address.` | 由 `plusBenefit` 取代；去掉“会员跟随此地址” | 废弃 |
| `plusBenefit` | — | `发送图片和语音消息。接收消息永远免费。` / `Send photos and voice messages. Receiving messages is always free.` | **新增** |
| `plusTitle` | `Plus 会员` / `Plus membership` | 不变（26/700） | 保留 |
| `activeStatus` | `会员已生效` / `Membership active` | 不变（accent 色 14/600） | 保留（改样式） |
| `upgradeHeading` | `升级到 Plus` / `Upgrade to Plus` | 不变（20/700） | 保留（改样式） |
| `planAnnualLabel` | `年度订阅` / `Annual` | 不变 | 保留 |
| `planQuarterlyLabel` | `季度订阅` / `Quarterly` | 不变 | 保留 |
| `planAnnualSub` | `12 个月 · 每 12 个月自动续订` / `12 months · Auto-renews yearly` | `每 12 个月自动续订` / `Auto-renews every 12 months` | 改 |
| `planQuarterlySub` | `3 个月 · 每 3 个月自动续订` / `3 months · Auto-renews every 3 months` | `每 3 个月自动续订` / `Auto-renews every 3 months` | 改 |
| `bestValue` | `推荐` / `Recommended` | 不变 | 保留 |
| `priceAnnual(price)` | `${price} / 年` / `${price} / year` | 拆分：`periodAnnual` = `/ 年` / `/ year`；价格数字单独渲染 | 改（拆成 `periodAnnual`） |
| `priceQuarterly(price)` | `${price} / 3 个月` / `${price} / 3 months` | 拆分：`periodQuarterly` = `/ 3 个月` / `/ 3 months` | 改（拆成 `periodQuarterly`） |
| `periodAnnual` / `periodQuarterly` | — | `/ 年` / `/ year`；`/ 3 个月` / `/ 3 months` | **新增** |
| `subscribeWithPrice(price)` | `订阅 — ${price}` / `Subscribe — ${price}` | 由 `subscribeAnnualWithPrice` / `subscribeQuarterlyWithPrice` 取代 | 废弃 |
| `subscribeAnnualWithPrice(price)` | — | `订阅年度方案 · ${price} / 年` / `Subscribe to Annual · ${price} / year` | **新增** |
| `subscribeQuarterlyWithPrice(price)` | — | `订阅季度方案 · ${price} / 3 个月` / `Subscribe to Quarterly · ${price} / 3 months` | **新增** |
| `subscribe` | `订阅` / `Subscribe` | 不变（价格缺失时回退） | 保留 |
| `autoRenewNote` | `除非在 App Store 设置中取消，否则每个周期自动续订；取消后当前已付费周期内仍可继续使用。` / `Auto-renews each period unless cancelled in your App Store settings. Cancelling keeps access until the end of the current paid period.` | 由 `autoRenewNoteTerm(term)` 取代（按所选方案 12/3 个月） | 废弃（或保留为兜底） |
| `autoRenewNoteTerm(term)` | — | `每 ${term}自动续订，可随时在 App Store 取消；取消后当前周期结束前仍可使用。` / `Auto-renews every ${term}. Cancel anytime in the App Store; access continues until the end of the current period.`（`term`: `12 个月`/`3 个月`；`12 months`/`3 months`） | **新增** |
| `bindingNoteShortFree` | — | `订阅权益绑定当前地址；更换地址或删除服务端账号后无法恢复。` / `Membership is tied to this address. If you change addresses or delete your server account, it can’t be restored.` | **新增** |
| `bindingNoteShortPlus` | — | `会员绑定当前地址；更换地址或删除服务端账号后无法恢复。管理订阅请在 App Store 操作。` / `Your membership is tied to this address. If you change addresses or delete your server account, it can’t be restored. Manage your subscription in the App Store.` | **新增** |
| `detailsToggle` | — | `订阅说明` / `Subscription details` | **新增** |
| `addressBindingNotePurchasable` | 完整原文（4 行） | **不变**，移入「订阅说明」折叠正文（两状态同文） | 保留（位置/层级改） |
| `addressBindingNote` | 完整原文（不可购买/其它） | 不变（不可购买态折叠正文可复用 `addressBindingNote` 或 `addressBindingNotePurchasable`，见 §9 注） | 保留 |
| `expiredOwnNote(date)` | `会员已于 ${date} 到期，可重新订阅。` / `Your membership ended on ${date}. You can subscribe again.` | `Plus 已于 ${date} 到期，可重新订阅。` / `Plus ended on ${date}. You can subscribe again.`（`date` 为本地化格式，如 `2027年1月1日 07:19` / `Jan 1, 2027, 7:19 AM`） | 改 |
| `memberUntil(date)` | `会员有效期至 ${date}` / `Member until ${date}` | `有效期至 ${date}` / `Valid until ${date}` | 改 |
| `autoRenewing` | `自动续订中` / `Auto-renewing` | 不变 | 保留 |
| `autoRenewOff` | `已取消自动续订` / `Auto-renew off` | 不变 | 保留 |
| `autoRenewOnLine` | — | `到期后自动续订` / `Renews automatically on expiry` | **新增** |
| `renewUnknownNote` | `续订与取消由 App Store 管理。` / `Renewal and cancellation are managed by the App Store.` | 不变（合并卡行 6 未知态使用） | 保留 |
| `currentSubscription` | `当前订阅` / `Current subscription` | **不再渲染**（合并卡已表达） | 废弃 |
| `currentPlanAnnual` | `年度订阅 · 12 个月` / `Annual · 12 months` | 不变 | 保留 |
| `currentPlanQuarterly` | `季度订阅 · 3 个月` / `Quarterly · 3 months` | 不变 | 保留 |
| `manageSubscription` | `管理订阅` / `Manage subscription` | 不变（改为主按钮） | 保留（改样式） |
| `changePlan` | `变更方案` / `Change plan` | 不变（20/700 区块标题） | 保留（改样式） |
| `toAnnual` / `toQuarterly` | `切换到年度` / `To Annual`；`切换到季度` / `To Quarterly` | **不再渲染**（去重复胶囊） | 废弃 |
| `switchToPlanWithPrice(label, priceWithPeriod)` | — | （0.3.84 删除）改两行后不再渲染；原值 `切换到${label} · ${priceWithPeriod}` / `Switch to ${label} · ${priceWithPeriod}`（如 `切换到季度订阅 · $105.99 / 3 个月` / `Switch to Quarterly · $105.99 / 3 months`） | **新增（0.3.83）→ 废弃删除（0.3.84）** |
| `switchToQuarterly` / `switchToAnnual` | `切换到季度订阅` / `切换到年度订阅`；`Switch to quarterly` / `Switch to annual` | en 改首字母大写：`Switch to Quarterly` / `Switch to Annual`（zh 不变）；0.3.84 起作为切换按钮第一行（`switchToPlanWithPrice` 的替代） | 改（0.3.84） |
| `switchRuleDowngrade` | — | `降级将在当前周期结束后生效。` / `Downgrades take effect at the end of the current period.` | **新增** |
| `switchRuleUpgrade` | — | `升级即时生效并按比例结算。` / `Upgrades take effect immediately with proration.` | **新增** |
| `switchRulesToggle` | — | `变更规则` / `Change rules` | **新增** |
| `switchRules` | `按 Apple 订阅组规则：升级即时生效并按比例结算；降级在当前周期结束后生效；立即或到期后生效以 ASC 订阅组等级与 App Store 确认页为准。` / `Per Apple subscription group rules: upgrades take effect immediately with proration; downgrades apply at the end of the current period. Immediate vs. end-of-period timing follows the ASC subscription group levels and App Store confirmation.` | `升级即时生效并按比例结算；降级在当前周期结束后生效。最终以 App Store 确认页为准。` / `Upgrades take effect immediately with proration; downgrades apply at the end of the current period. The App Store confirmation page is final.`（去掉 ASC 内部术语） | 改 |
| `pendingLabel` | `待生效` / `Pending` | 不变 | 保留 |
| `planChangeRequested` | `已请求变更方案` / `Plan change requested` | 不变 | 保留 |
| `pendingPlanChangeText(old, datetime, new)` | 不变（`datetime` 改为本地化格式） | 不变 | 保留 |
| `pendingPlanChangeHint` | `无需再次操作，到期后自动生效。` / `No further action needed — applies automatically when the current term ends.` | 不变 | 保留 |

### 7.2 状态/错误/恢复/管理/冲突文案（全部保留，仅日期本地化）

| key | zh | en | 使用状态 |
|---|---|---|---|
| `pageTitle` | 会员 | Membership | 宿主标题 |
| `statusTitle` | 会员状态 | Membership status | CHECKING/CHECK_FAILED/PROCESSING/BLOCKED/PROBE_FAILED 中性卡标题 |
| `badgeChecking` / `badgeProcessing` | CHECKING / PROCESSING | 同左 | 中性卡徽章（本次不改英文） |
| `checkingStatus` | 正在检查会员状态… | Checking membership status… | CHECKING |
| `checkingEntitlement` | 正在检查订阅状态… | Checking your subscription… | probe CHECKING |
| `checkingFailed` | 无法检查会员状态，请检查网络后重试。 | Couldn’t check membership status. Check your connection and try again. | CHECK_FAILED |
| `checkingRetry` / `checkingRetrying` | 重试 / 正在检查… | Try again / Checking… | CHECK_FAILED / 重试中 |
| `checkingValue` / `processingValue` | 正在检查… / 处理中… | Checking… / Processing… | 宿主列表值 |
| `offlineNote` | 离线：购买与恢复需要联网。 | Offline — purchases and Restore need a connection. | FREE/PLUS 离线 |
| `purchaseUnavailable` | 此版本暂不支持购买。 | Purchases aren’t available in this build yet. | FREE 不可购买（iOS） |
| `platformNote`（`androidNote` / `desktopNote`） | 会员由 Google Play 管理；本设备仅显示当前状态。/ 会员需在 iOS 或 Android App 中管理；本设备仅显示当前状态。 | Membership is managed in Google Play. This device shows the current status only. / Membership is managed in the iOS or Android app. This device shows the current status only. | Android/桌面 |
| `errorConflict` | 该订阅已绑定另一个 Keel 账号，或无法关联到当前账号。可在 App Store 管理订阅、使用原 Keel 账号登录，或联系支持。 | This subscription is linked to another Keel account or can’t be linked to the current account. Manage it in the App Store, sign in with the original Keel account, or contact support. | 错误提示 |
| `errorValidation` | 交易校验失败，请重新订阅或恢复购买。 | Purchase validation failed. Subscribe again or restore purchases. | 错误提示 |
| `errorUnavailable` | App Store 暂时不可用，请稍后重试。 | The App Store is unavailable right now. Try again later. | 错误提示 |
| `errorNetwork` | 无法连接服务器，请检查网络后重试。 | Couldn’t reach the server. Check your connection and try again. | 错误提示 |
| `errorGeneric` | 会员状态更新失败，请重试。 | Membership could not be updated. Try again. | 错误提示 |
| `purchaseFailed` | 购买未完成，请重试。 | Purchase didn’t complete. Please try again. | 购买失败提示 |
| `purchasing` | 正在购买… | Purchasing… | PROCESSING |
| `restoring` | 正在恢复… | Restoring… | PROCESSING（恢复中） |
| `restore` / `restoreHint` | 恢复购买 / 通过 App Store 验证你的 Apple 账户 | Restore purchases / Verified by the App Store with your Apple ID | 既有文案（iOS 可购买 FREE 页 0.3.79 起无入口；保留 key 供其它入口/测试） |
| `restoreAuthNote` | 恢复购买使用你的 Apple 账户。App Store 可能会要求登录或验证（密码、面容 ID 或触控 ID）；Keel 不会看到你的密码。 | Restore purchases uses your Apple ID. The App Store may ask you to sign in or authenticate (password, Face ID, or Touch ID). Keel never sees your password. | PROCESSING（恢复中）副文 |
| `restored` / `restoreActive` | 会员已恢复。/ 会员已生效。 | Membership restored. / Membership active. | 横幅 `role="status"` |
| `restoreNone` | 没有可恢复的购买。若此订阅属于另一个 Keel 账号，无法在当前账号恢复；请在 App Store 管理订阅或使用原 Keel 账号登录。 | No purchases to restore. If this subscription belongs to another Keel account, it can’t be restored to the current account. Manage it in the App Store or sign in with the original Keel account. | notice `role="status"` |
| `restoreUnavailable` | 此设备暂时无法恢复购买。 | Restore purchases is unavailable on this device. | 既有 |
| `restoreStagedNotice` / `restoreStagedSub` | 已开始恢复购买，确认将自动重试。/ 恢复确认后将自动显示会员页，无需再次点击恢复或重新购买。 | Restore started. Confirmation will retry automatically. / Once confirmed, the active membership page opens automatically — no need to restore or purchase again. | PROCESSING（恢复待确认） |
| `confirmingTitle` / `confirmingSub` / `confirmingLeave` / `confirmingStep1-3` | 会员开通成功，正在同步权益… / 正在确认，将自动更新，无需重复购买。/ 可以离开此页，同步会在后台继续。/ App Store 已确认付款 / 正在同步会员权益 / 完成后自动显示会员页 | Membership activated. Syncing your access… / Confirming automatically. No need to purchase again. / You can leave this page; syncing continues in the background. / App Store confirmed payment / Syncing membership access / Opens the active membership page automatically | PROCESSING（确认中） |
| `awaitingTitle` / `awaitingSub` / `awaitingDismissHint` / `awaitingDismiss` | 购买正在等待批准 / App Store 批准后会员会自动更新，无需再次购买。/ 关闭不会取消批准请求；如之后批准，会员仍会自动开通。等待期间请勿重复购买。/ 关闭提示 | Purchase pending approval / Membership updates automatically after the App Store approves it — no need to purchase again. / Dismissing does not cancel the request; if it is approved later, membership still activates automatically. Don’t purchase again while waiting. / Dismiss | PROCESSING（待批准） |
| `awaitingNotApproved` / `awaitingNotApprovedSwitch` | 待批准请求未完成，未扣款，可重新订阅。/ 待批准请求未完成，未扣款。 | The pending request wasn’t approved. You weren’t charged; you can subscribe again. / The pending request wasn’t approved. You weren’t charged. | notice |
| `switchingConfirmAnnual/Quarterly` / `switchingConfirmSub` | 正在切换到年度订阅，正在同步权益… / 正在切换到季度订阅，正在同步权益… / App Store 已确认方案变更，会员权益将自动更新，无需重复操作。 | Switching to Annual. Syncing your access… / Switching to Quarterly. Syncing your access… / The App Store confirmed the plan change. Your membership updates automatically — no need to act again. | PROCESSING（切换中） |
| `welcomeBanner` | 欢迎成为 Keel 会员 | Welcome to Keel Plus | 横幅 |
| `manageTitle` / `manageProduct` / `manageNote` / `manageNoteAutoRenewOff` / `manageInStore` / `manageClose` | 管理订阅 / Keel Plus / 除非取消，否则 Keel Plus 会自动续订。更改方案与取消由 App Store 处理；当前已付费周期内仍可继续使用。/ 自动续订已关闭；如需重新开启，请在 App Store 中管理。更改方案与取消由 App Store 处理；当前已付费周期内仍可继续使用。/ 在 App Store 中管理 / 关闭 | Manage subscription / Keel Plus / Keel Plus renews automatically unless cancelled. Plan changes and cancellation are handled by the App Store; access continues until the end of the current paid period. / Auto-renew is off. Re-enable it in the App Store. Plan changes and cancellation are handled by the App Store; access continues until the end of the current paid period. / Manage in App Store / Close | 管理弹窗 |
| `conflictNeutralTitle` / `conflictActiveTitle` / `conflictExpiredTitle` / `conflictUnknownTitle` | 会员未生效 / 订阅正在另一个 Keel 账号生效 / 订阅绑定在另一个 Keel 账号 / 订阅绑定在另一个 Keel 账号 | Membership not active / Subscription active on another Keel account / Subscription linked to another Keel account / Subscription linked to another Keel account | 409 冲突 |
| `conflictActiveBody` / `conflictExpiredBody` / `conflictUnknownBody` / `conflictUnconfirmedBody` | （既有全文，见 `membershipI18n.ts:548-557`） | （既有全文 `:350-359`） | 409 冲突 |
| `conflictPurchaseTitle` / `conflictPurchaseBody` / `conflictPurchaseBodyUnconfirmed` | App Store 已完成此次交易，但会员未生效 / …（既有） | The App Store completed this transaction — membership not active / …（既有） | 409 冲突（交易已扣款） |
| `conflictRecentPurchaseNote` / `conflictManageStore` / `conflictRecheck` / `conflictRechecking` / `conflictSupport` / `conflictSupportGuide` / `conflictLoginHint` | （既有 `:565-579`） | （既有 `:368-383`） | 409 冲突 |
| `unboundActiveTitle/Body` / `unboundUnknownTitle/Body` / `unboundEndedNote` | （既有 `:558-564`） | （既有 `:360-367`） | 未绑定 |
| `probeFailedTitle/Body/Retry` | 暂时无法确认订阅状态 / 暂时无法确认订阅状态，确认前无法订阅或恢复购买。请重试；也可以在 App Store 中管理订阅。/ 重试 | Couldn’t check your subscription status / We couldn’t check your subscription status right now. You can’t subscribe or restore purchases until your subscription status is confirmed. Try again, or manage your subscription in the App Store. / Try again | PROBE_FAILED |
| `appStoreChannelNote` / `googlePlayChannelNote` / `managedChannelNote` | （既有 `:506-510`） | （既有 `:300-305`） | 跨端只读 |
| `termsLink` / `privacyLink` | 服务条款 / 隐私政策 | Terms of Service / Privacy Policy | 页脚 |
| `statusActive(date)` | 有效期至 ${date} | Active until ${date} | Paywall 状态（日期本地化） |
| `endsInDays` / `endingSoon` / `relativeDays` 等 | 既有 | 既有 | 宿主列表（Settings/Account），不改 |

---

## 8. 日期 helper 精确规格（共享 helper 与测试）

### 8.1 目标

- 会员页所有日期（FREE 到期行、PLUS 有效期、待生效降级文本、管理弹窗、Paywall 状态、Settings/Account 行）统一改为**按 locale 的本地格式**；**去掉 `（UTC+8）` 后缀与 `YYYY-MM-DD HH:mm` ISO 时刻**。
- 与产品既有约定一致：`formatReportTime` / `formatMessageDetailsTime` 采用 `Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" })`（见 `reportText.ts` 与长按菜单设计稿）。

### 8.2 规格

```ts
// membershipI18n.ts
export interface MembershipDateFormatOptions {
  locale?: string;     // "zh-Hans" | "en" | ...；resolveLocale() 归一
  timeZone?: string;   // 可选 IANA 时区；缺省用设备本地时区
}

export function formatMembershipDateTime(
  untilMs: number,
  options: MembershipDateFormatOptions = {},
): string {
  if (!Number.isFinite(untilMs) || untilMs <= 0) return "";
  const zone = resolvedTimeZone(options.timeZone); // 非法/缺省 → 设备本地
  return new Intl.DateTimeFormat(resolveLocale(options.locale), {
    dateStyle: "medium",
    timeStyle: "short",
    ...(zone ? { timeZone: zone } : {}),
  }).format(new Date(untilMs));
}

/** 页面/弹窗/Paywall：带 locale 的日期时间。 */
export function formatMembershipDateLocal(
  untilMs: number,
  t: Pick<MembershipStrings, "locale">,
  timeZone?: string,
): string {
  return formatMembershipDateTime(untilMs, { locale: t.locale, timeZone });
}

/** 宿主列表行：同上，locale 必填。 */
export function formatMembershipDate(
  untilMs: number,
  locale: string,
  timeZone?: string,
): string {
  return formatMembershipDateTime(untilMs, { locale, timeZone });
}
```

- **输入**：`untilMs`（epoch ms；`<= 0` 或非有限 → `""`）；`locale`（`zh-Hans`/`en`）；可选 `timeZone`（缺省设备本地；非法值回退设备本地，不抛错）。
- **输出**（Node/浏览器 CLDR 实测，2027-01-02T03:38:00Z，Asia/Shanghai）：
  - `zh-Hans` → `2027年1月2日 11:38`
  - `en` → `Jan 2, 2027, 11:38 AM`
  - 2027-01-01T07:19 本地 → `2027年1月1日 07:19` / `Jan 1, 2027, 7:19 AM`
  - 不出现 `UTC+8`、`GMT+8`、`2027-01-02 11:38`、`T`、`Z`。
- **删除**：`formatMembershipUtcOffset`、`zoneOffsetMinutes`（无其它调用方）；`formatMembershipDateWithZone` 由 `formatMembershipDateLocal` 取代（或保留同名导出转调，二选一，推荐改名以杜绝旧语义）。
- **保持不变**：`formatMembershipRemaining`（`还剩 1 小时` / `1 hr left` 等相对时长）。

### 8.3 调用点（全部改为新 helper）

| 文件:行 | 现调用 | 改为 |
|---|---|---|
| `MembershipPage.tsx:16,316` | `formatMembershipDateWithZone(until, t)` | `formatMembershipDateLocal(until, t)` |
| `MembershipPaywall.tsx:9,116` | `formatMembershipDateWithZone(snapshot.status.until, t)` | `formatMembershipDateLocal(snapshot.status.until, t)` |
| `SettingsScreen.tsx:40,613-628` | `formatMembershipDate(until)` | `formatMembershipDate(until, membershipT.locale)` |
| `AccountPage.tsx:488-491` | 使用 SettingsScreen 传入的 `membershipUntilLabel` | 不改代码（随上游格式变化） |

### 8.4 测试清单（需同步更新/新增）

| 文件:行 | 断言 | 处理 |
|---|---|---|
| `membershipFlows.test.ts:1422-1493` | `formatMembershipDateWithZone` 输出 `2026-12-20 19:03（UTC+8）`、UTC+0/+5:30/-5/-4 等 | 改为 `formatMembershipDateLocal`：zh `2026年12月20日 19:03`；en `Dec 20, 2026, 7:03 PM`（Asia/Shanghai）；UTC `Dec 20, 2026, 11:03 AM`；Asia/Kolkata `Dec 20, 2026, 4:33 PM`；America/New_York 冬/夏 `Dec 20, 2026, 6:03 AM` / `Jul 20, 2026, 7:03 AM`；`formatMembershipDate(until, "en", "Asia/Shanghai")` → `Dec 20, 2026, 7:03 PM`；删除 UTC 偏移断言 |
| `membershipPresentation.test.ts:185-188, 217-220` | 源码正则 `formatMembershipDateWithZone(until, t)` / `formatMembershipDate(...)` | 改为新函数名/新签名 |
| `membershipPresentation.test.ts:485` | `formatMembershipDateWithZone(Date.parse("2026-12-20T11:03:05Z"), en, "Asia/Shanghai")` | 改为本地化期望值 |
| `membershipPresentation.test.ts:1359, 1513-1545` | `expiredOwnNote` 文案与结构 | 改为新文案 `Plus 已于 … 到期，可重新订阅。` / `Plus ended on …. You can subscribe again.` |
| `membershipState.test.ts:1352-1354, 1462-1464` | `priceAnnual/priceQuarterly/planAnnualSub/planQuarterlySub` | 改为 `periodAnnual/periodQuarterly`、新副行文案 |
| `membershipState.test.ts:1354, 1535-1536, 1546-1547, 1615` | `memberUntil("2027-12-07 10:03")`、源码正则 | 改为新 `memberUntil`（`有效期至 …` / `Valid until …`）与本地化格式；源码正则按新结构更新 |
| `membershipState.test.ts:1372, 1471, 1546` | `autoRenewNote` | 改为 `autoRenewNoteTerm("12 个月")` / `("12 months")` |
| `membershipState.test.ts:2193` | `expiredOwnNote("2027-01-01 10:00")` | 改为新文案（输入改为本地化字符串） |
| `membershipPresentation.test.ts:303-375, 512, 584` | hero 结构正则、`subscribeWithPrice`、`upgrade-heading` | 按 §9 新结构更新 |
| `membershipPresentation.test.ts:429, 465, 540, 1057-1070` | `subscribeWithPrice`、`renewUnknownNote`、`autoRenewNote` 次数 | 按新键更新 |
| `membershipPurchase.test.ts:758-773` | `badgeFree`、`memberUntil`、`manageSubscription` 源码正则 | 按新结构更新 |
| `settingsIa.test.ts:187`、`layoutRedesign.test.ts:822` | `membershipT.memberUntil(` | 仍匹配（文案变化不影响），确认通过 |

---

## 9. 与现有实现的差异清单

### 9.1 `MembershipPage.tsx`（结构改动）

| 现位置 | 现状 | 改为 |
|---|---|---|
| `:439-495` 徽章/标题/lede 派生 | `badgeText/badgeClass/heroTitle/heroLede` 供 `.membership-card` | 拆为三支：`FREE` → `.membership-status`（徽章 `badgeFree` + `freeStatus` + 到期行）；`PLUS` → `.membership-account-card`；`CHECKING/CHECK_FAILED/PROCESSING/BLOCKED/PROBE_FAILED` → 中性 `.membership-card`（`statusTitle`） |
| `:644-686` `.membership-card` 块 | 所有状态共用，PLUS 用 `.plus` | 替换为上面三支；`.membership-card` 仅用于中性状态 |
| `:706-720` notice + `upgradeHeading` + 地址绑定 note | 到期行 `.membership-note`；条款段位于标题与方案之间 | 到期行并入 `.membership-status-sub`；条款段移到页脚折叠（§5.6）；`upgradeHeading` 用 `.membership-section-title` + `.membership-benefit` |
| `:589-624` `planCards` | 左文右价两列，`priceAnnual/priceQuarterly` | 三层结构（head/price-row/sub），`periodAnnual/periodQuarterly`，radio 指示，`plan-tag` 右侧 |
| `:931-940` 主按钮 | `subscribeWithPrice(price)` | `plan === "annual" ? subscribeAnnualWithPrice(price) : subscribeQuarterlyWithPrice(price)`；按钮下 `autoRenewNoteTerm(term)` |
| `:957-1010` PLUS 区块 | `.membership-card.plus` + `.membership-current-card` | 合并为 `.membership-account-card`（含 pill 三态、有效期、续订行、`管理订阅` primary）；`remaining` 仅 `autoRenew === false` 时显示 |
| `:1063-1092` 变更卡 | 胶囊 `toAnnual/toQuarterly` + primary 按钮 + 三行 `switchRules` | `.membership-change-card`：`section-title` + 一句规则 + `.secondary` 按钮（0.3.83 起为 `.secondary.membership-switch-btn`；0.3.84 起标签两行：`switchToQuarterly`/`switchToAnnual` + `planPrice` + `periodAnnual`/`periodQuarterly`）+ `变更规则 ▾` 折叠 |
| `:1095-1110` 变更卡切换按钮（**0.3.83**） | `<button class="secondary" type="button">` 纯文字 | `<button class="secondary membership-switch-btn" type="button">` + 左侧 `<svg class="membership-switch-icon" viewBox="0 0 24 24" aria-hidden="true">`（双向切换箭头路径 `M7 7h11m0 0-3.2-3.2M18 7l-3.2 3.2M17 17H6m0 0 3.2-3.2M6 17l3.2 3.2`）+ `<span class="membership-switch-label">{t.switchToPlanWithPrice(…)}</span>`；`disabled` 条件、`onClick={() => void controller.purchase(otherPlan)}`、文案键与两方向不变；不加右侧 chevron |
| `:1092-1116` 变更卡切换按钮标签（**0.3.84**） | `<span class="membership-switch-label">{t.switchToPlanWithPrice(…)}</span>`（单行，`overflow-wrap: anywhere`） | `<span class="membership-switch-label">` → `.membership-switch-action`（`{otherPlan === "annual" ? t.switchToAnnual : t.switchToQuarterly}`）+ `.sr-only` 逗号（`, `）+ `.membership-switch-terms`（`.membership-switch-price` `{planPrice(otherPlan) ?? ""}` + 空格 + `.membership-switch-period` `{otherPlan === "annual" ? t.periodAnnual : t.periodQuarterly}`）；按钮、图标、`disabled`、`onClick` 全部不变；不加右侧 chevron（§6.1.2） |
| `:1048-1062` 待生效卡 | `.change-card` | 同底 `.membership-change-card`，去胶囊外的改动（保留 `pendingLabel` 胶囊 + 本地化日期） |
| `:1100-1125` 页脚 | `autoRenewNote` + 链接 | FREE：按钮下续订说明；页脚＝短版绑定说明 + `订阅说明 ▾`（`addressBindingNotePurchasable` 完整原文）+ 链接；PLUS：无自动续订脚注（卡内已表达）；PROCESSING：仅平台说明（Android）+ 链接 |
| `:1127-1178` 管理弹窗 | 日期 `fullUntil` | 日期本地化（随 helper） |

### 9.2 `membership.css`（新增 / 修改 / 删除的类）

**新增**：
`.membership-status`、`.membership-status-row`、`.membership-status-text`、`.membership-status-sub`、`.membership-upgrade`、`.membership-section-title`、`.membership-benefit`、`.membership-plan-head`、`.membership-plan-radio`（含 `::after` 圆点）、`.membership-price-row`、`.membership-price`、`.membership-period`、`.membership-auto-renew`、`.membership-account-card`、`.membership-account-head`、`.membership-account-status`、`.membership-account-title`、`.membership-account-detail`、`.membership-plan-line`、`.membership-until`、`.membership-renew-line`、`.membership-renew-note`（含 `.warn`）、`.membership-change-card`、`.membership-change-rule`、`.membership-footnote`、`.membership-disclosure`、`.membership-disclosure-toggle`、`.membership-disclosure-panel`、`.membership-plan-card-disabled`（可选）、**`.secondary.membership-switch-btn`（0.3.83；基础规则必须带 `.secondary` 前缀，特异性 0,2,0，覆盖 `styles.css` `.secondary` 的 `border-color`；含 `:hover:not(:disabled)`、`.membership-page …:disabled` 覆盖）**、**`.membership-switch-icon`**、**`.membership-switch-label`**、**`.membership-switch-action`（0.3.84）**、**`.membership-switch-terms`（0.3.84）**、**`.membership-switch-price`（0.3.84）**、**`.membership-switch-period`（0.3.84）**、**`.membership-page .membership-switch-btn:disabled .membership-switch-terms`（0.3.84）**。

**修改**：
- `.membership-page`：加组件常量（§3.2）；gap 由固定 14 改为分档（用 margin 控制组/区块间距，容器 `gap: 0` 或保留 0 后在子块上设 margin）。
- `.membership-badge`：12px/600；`.membership-badge.plus` 改 accent（bg `--surface`，border `--accent-border-strong`，color `--accent-ink`）。
- `.membership-title`：20/700（中性卡用）；删除 `.membership-card.plus`、`.membership-card.plus .membership-title`（PLUS 不再用警告色）。
- `.membership-upgrade-heading` → 由 `.membership-section-title` 取代（20/700）。
- `.plan-card`：flex column、gap 8、padding 16、radius 14、bg `--surface`、border `--line`；`.plan-card.selected`：border `--accent-ink`、bg `--accent-dim`、`box-shadow: 0 0 0 1px var(--accent-ink)`（去掉 `--warn-*`）。
- `.plan-card strong` → 由 `.plan-name` 取代（16/600）。
- `.plan-sub`：14px/400 `--text-muted`。
- `.plan-price` → 由 `.membership-price`（26/700 `--text`）+ `.membership-period`（14/400 `--text-muted`）取代；去掉 `white-space: nowrap`（价格行 `flex-wrap: wrap`）。
- `.plan-tag`：12/600 accent（border `--accent-border-strong`，bg `--accent-dim`，color `--accent-ink`，`margin-left: auto`）。
- `.membership-actions > button`：`min-height: 48px`（iOS 原 44）。
- `.membership-note`：14px（原 12px；脚注单独用 `.membership-footnote` 12px）。
- `.membership-current-card` / `.membership-current-head` / `.membership-current-label` / `.membership-current-plan` / `.membership-current-until` / `.membership-remaining` / `.membership-manage-button`：由合并卡类取代（删除或保留未用）。
- `.membership-pill`：12/600；`.on`：bg `--surface`（在 accent-dim 卡上）/ 或 `--accent-dim`（在 surface 上），border `--accent-border-strong`，color `--accent-ink`；`.off`：bg `--warn-dim`、border `--warn-ink`、color `--warn-ink`。
- `.change-card` / `.change-card-head` / `.change-tag` / `.change-text` / `.change-hint` / `.change-rules` → 由 `.membership-change-card` 等取代；`.change-tag`（非 pending）删除；`.change-tag.pending` 保留为 accent pill。
- `.membership-link` / `.membership-links`：不变（12px，44px 热区）。
- `.membership-switch-label`（0.3.84）：由 `min-width: 0; overflow-wrap: anywhere` 改为 `min-width: 0; display: inline-flex; flex-direction: column; align-items: center; justify-content: center; row-gap: 2px; overflow-wrap: normal`（见 §6.1.2）。

**删除**：
`.membership-card.plus`、`.membership-card.plus .membership-title`、`.membership-renew`（amber；PLUS 状态文字改 `.membership-account-status`）、`.membership-renew.neutral`、`.membership-upgrade-heading`、`.membership-lede`（若仍保留 CHECKING 的 lede 逻辑则保留）、`.plan-card strong`、`.plan-price`、`.membership-current-*`、`.membership-remaining`（并入 `.membership-renew-note.warn`）、`.change-card*`、`.change-tag`（非 pending）、`.change-rules`。

### 9.3 `membershipI18n.ts`（键增删）

- **新增**：`plusBenefit`、`periodAnnual`、`periodQuarterly`、`subscribeAnnualWithPrice`、`subscribeQuarterlyWithPrice`、`autoRenewNoteTerm`、`bindingNoteShortFree`、`bindingNoteShortPlus`、`detailsToggle`、`autoRenewOnLine`、`switchToPlanWithPrice`、`switchRuleDowngrade`、`switchRuleUpgrade`、`switchRulesToggle`。
- **修改**：`badgeFree`、`planAnnualSub`、`planQuarterlySub`、`expiredOwnNote`、`memberUntil`、`switchRules`。
- **废弃**：`freeTitle`、`freeLede`、`lede`、`priceAnnual`、`priceQuarterly`、`subscribeWithPrice`、`autoRenewNote`（可保留兜底）、`currentSubscription`、`toAnnual`、`toQuarterly`。
- **0.3.84 改动**：删除 `switchToPlanWithPrice`（接口、en、zh 各一处）；`switchToQuarterly` / `switchToAnnual` 的 en 值改首字母大写（`Switch to Quarterly` / `Switch to Annual`，zh 不变）；复用 `periodAnnual` / `periodQuarterly`；**无新增键**。`i18n.ts` 不改。
- **helper**：`formatMembershipDateTime` 重写；新增 `formatMembershipDateLocal`；`formatMembershipDate` 签名加 `locale`；删除 `formatMembershipUtcOffset`、`zoneOffsetMinutes`、`formatMembershipDateWithZone`（或改名）。
- **`styles.css`**：不改（全部复用现有令牌与 `.primary/.secondary`）。

### 9.4 不改的业务规则

- 价格只取 StoreKit `displayPrice`（`products?.[id]?.displayPrice ?? null`）；价格缺失时按钮回退 `订阅`，不显示价格行。
- 地址绑定与另一 Keel 账号/原账号已删除条款信息完整保留（折叠正文原文）。
- 归属预检/409/待批准/恢复等状态机与门控（`purchaseReady`、`managed`、`crossChannelReadOnly`、`showAutoRenewStatus`）不改。
- iOS 可购买 FREE 页无恢复购买入口（0.3.79 既定）不动。
- 不改共享构建清单（根 `Cargo.toml`、根 `package.json`/lock、共享 crate、`packages/ui` 清单/tsconfig）。

---

## 10. 对比度实测记录

方法：WCAG 2.x 相对亮度；深色半透明令牌按与 `#0b1220` 合成后的颜色计算。**所有承载文字的配对均 ≥ 4.5:1**。

| 主题 | 前景 | 背景 | 实测 | 用途 |
|---|---|---|---|---|
| 浅 | `--text` #0B1220 | `--bg` #FFFFFF | **18.72:1** | 方案名、价格 |
| 浅 | `--text` #0B1220 | `--surface-2` #E9F1EF | **16.31:1** | 状态条「尚未订阅 Plus」 |
| 浅 | `--text` #0B1220 | `--accent-dim` #E3F3F0 | **16.36:1** | 选中方案卡/合并卡文字 |
| 浅 | `--text-body` #1F2A33 | #FFFFFF | **14.61:1** | 权益句、有效期行 |
| 浅 | `--text-body` #1F2A33 | #E9F1EF | **12.73:1** | 状态条次级 |
| 浅 | `--text-body` #1F2A33 | #E3F3F0 | **12.76:1** | 合并卡权益句/有效期 |
| 浅 | `--text-muted` #52616B | #FFFFFF | **6.40:1** | 方案副行、脚注 |
| 浅 | `--text-muted` #52616B | #E9F1EF | **5.58:1** | 状态条到期行 |
| 浅 | `--text-muted` #52616B | #E3F3F0 | **5.59:1** | 合并卡续订行（on） |
| 浅 | `--accent-ink` #0B6E66 | #FFFFFF | **6.11:1** | 推荐标签/折叠开关/链接（白底） |
| 浅 | `--accent-ink` #0B6E66 | #E3F3F0 | **5.34:1** | 推荐标签/会员已生效（accent-dim 底） |
| 浅 | `--accent-ink` #0B6E66 | #E9F1EF | **5.32:1** | 状态条内 accent 文字 |
| 浅 | `--on-accent` #0B1220 | `--accent` #5EEAD4 | **12.66:1** | 主按钮 |
| 浅 | `--warn-ink` #8A5A0B | `--warn-dim` #F7EBD6 | **5.02:1** | 已取消自动续订 pill |
| 浅 | `--warn-ink` #8A5A0B | #FFFFFF | **5.92:1** | 合并卡内剩余时长（accent-dim 底上实测 5.59? 见下行） |
| 浅 | `--warn-ink` #8A5A0B | `--accent-dim` #E3F3F0 | **5.17:1** | 合并卡内「还剩 1 小时」（已取消自动续订） |
| 浅 | `--danger-ink` #B42318 | #FFFFFF | **6.57:1** | 错误提示（如用 danger） |
| 深 | `--text` #e9f4f2 | `--bg` #0b1220 | **16.66:1** | 标题/价格 |
| 深 | `--text-body` .84 on #0b1220（合成 #c5d0d0） | — | **11.86:1** | 权益句 |
| 深 | `--text-muted` .58 on #0b1220（合成 #8c959a） | — | **6.13:1** | 脚注 |
| 深 | `--text-body` .84 on 合成 accent-dim #173039 | — | **9.15:1** | 合并卡权益句 |
| 深 | `--text-muted` .58 on #173039 | — | **5.21:1** | 合并卡续订行（on） |
| 深 | `--text` #e9f4f2 on #173039 | — | **12.31:1** | 合并卡标题/方案行 |
| 深 | `--accent-ink` #5eead4 | #0b1220 | **12.66:1** | 折叠开关/链接 |
| 深 | `--accent-ink` #5eead4 | 合成 #173039 | **9.35:1** | 推荐标签/会员已生效 |
| 深 | `--on-accent` #0b1220 | `--accent` #5eead4 | **12.66:1** | 主按钮 |
| 深 | `--warn-ink` #e8b86d | #0b1220 | **10.26:1** | 剩余时长 |
| 深 | `--warn-ink` #e8b86d | 合成 warn-dim #2a292b | **7.93:1** | 已取消自动续订 pill |
| 深 | `--text-body` .84 on 合成 surface-2 #202734 | — | **9.81:1** | 状态条 |
| 深 | `--text-muted` .58 on #202734 | — | **5.49:1** | 状态条到期行 |
| 浅 | `--text` #0B1220 on `--surface-2` #E9F1EF（切换按钮底） | — | **16.31:1** | 切换按钮文字/图标（0.3.83） |
| 深 | `--text` #e9f4f2 on 合成 `--surface-2` #2b323f（叠 `--surface` 卡） | — | **11.46:1** | 切换按钮文字/图标（0.3.83） |
| 浅 | 禁用文字/图标 `--text-muted` #52616B on 卡底 #FFFFFF | — | **6.40:1** | 切换按钮禁用态（0.3.83） |
| 深 | 禁用文字/图标 `--text-muted` .58 合成 #919a9f on 卡底 #171e2c | — | **5.82:1** | 切换按钮禁用态（0.3.83；0.3.84 起含第二行） |
| 浅 | `--text-body` #1F2A33 on `--surface-2` #E9F1EF（切换按钮底） | — | **12.73:1** | 切换按钮第二行条款（0.3.84） |
| 深 | `--text-body` .84 合成 #cbd5d5 on 合成 `--surface-2` #2b323f | — | **8.60:1** | 切换按钮第二行条款（0.3.84） |
| 浅 | 按下 `--text-body` #1F2A33 ×0.92（#1d2730）on 底 #E9F1EF ×0.92（#d6dedc） | — | **11.09:1** | 切换按钮按下态第二行（0.3.84） |
| 深 | 按下条款 .84 合成 #cbd5d5 ×0.92（#bbc4c4）on 底 #2b323f ×0.92（#282e3a） | — | **7.66:1** | 切换按钮按下态第二行（0.3.84） |

- 非文字对比：`--border-control` #7A8791 on #FFFFFF = **3.68:1**（≥3:1，次按钮描边）；`--accent-ink` 描边 on 白 = 6.11:1、on 深底 = 12.66:1（选中卡描边/radio）；`--line-strong` 浅色 rgba(11,18,32,.24) 合成 ≈ #C2C6CB on 白 ≈ 1.7:1（仅装饰性分隔/未选 radio 外圈，不承载唯一信息——radio 选中另有填充圆点与底色）。
- **切换按钮控件边界（0.3.83）**：`--text-muted` 1px 边——浅色 #52616B 对按钮底 #E9F1EF = **5.58:1**、对卡底 #FFFFFF = **6.40:1**；深色 .58 合成（叠按钮底 #99a3a7）对 #2b323f = **5.00:1**、对卡底 #171e2c = **5.82:1**；均 ≥3:1。**不采用** `--border-control`（浅色 #7A8791 对按钮底 3.21:1、对白 3.68:1 达标，但深色值 = `--line-strong` 24%，对 tonal 底仅 **1.60:1**、对卡 **2.08:1**，不满足 ≥3:1）与 `--line-strong`（浅色对底 1.49:1 / 对卡 1.71:1，亦不满足）。Hover 边框 `--text`：浅 16.31:1 / 深 11.46:1。按下态（全局 `brightness(0.92)` 同时压暗文字与底）文字：第一行/图标 浅 **13.8:1** / 深 **10.1:1**（13.81 / 10.09–10.11）、第二行 浅 **11.09:1** / 深 **7.66:1**（0.3.84）。焦点环 `--focus-ring`：浅 #0B6E66 对卡 6.11:1 / 对底 5.32:1；深 #5eead4 对卡 11.28:1 / 对底 8.71:1。
- **对比度取整口径**：深色半透明令牌按 8-bit 取整合成后再算（`--surface` 叠 `#0b1220` → `#171e2c`，`--surface-2` 叠卡 → `#2b323f`），表中数值即此口径（保留两位）；若按浮点不取整合成，深色数值略有差异——第一行 11.38（表 11.46）、第二行条款 8.53（表 8.60）、焦点环 11.24 / 8.64（表 11.28 / 8.71）、边界 4.96 / 5.82（表 5.00 / 5.82），差 ≤0.08，均 ≥ 阈值；落码测试断言允许该取整差（≥ 阈值即可）。
- 所有文本均 ≥ **5.02:1**（最低为浅色 `--warn-ink` on `--warn-dim`；合并卡内 `--warn-ink` on `--accent-dim` = 5.17:1）。实现时以原型对比度表与 `preview_eval` 实测复核。

---

## 11. 200% 字号 / 320px / 深浅色回归要点

| 检查 | 要点 |
|---|---|
| 320px 宽 | 页面左右 16px；方案卡/合并卡/变更卡不出现横向滚动；价格行允许换行（`$105.99` + `/ 3 个月` 可折为两行）；主按钮文案可换行；**切换按钮 100% 时固定两行（操作 / 条款各一行，约 68px 高），第二行只在价格与周期之间折行，周期组不拆、无孤立「个月」；图标 `flex: none` 不压缩不压字**；页脚链接 44px 热区不重叠 |
| 200% 字号 | 所有 5 档字号随缩放（原型 `--fs:2` 模拟）；方案卡高度随内容增长；`Plan-name`、价格、副行不重叠不截断；合并卡 pill 与「会员已生效」可换行（`flex-wrap: wrap`）；主按钮/次按钮高度增长（`min-height: 48px` 不限制上限）；**切换按钮按行组折行增高（zh 390 为 108.3px；320 + 200% 最坏 188.6px），第二行折行仅发生在价格与周期之间（`$105.99` / `/ 3 个月`），周期组整段不拆，图标垂直居中**；折叠正文可读；无横向溢出（原型既有例外：320 + 200% 英文合并卡标题「Plus membership」超出 14px，与切换按钮无关） |
| 浅色 | 页面白、状态条 #E9F1EF、选中卡/合并卡 #E3F3F0、描边 #0B6E66；`--text-muted` 6.40:1；无 amber 出现在推荐/选中/生效；切换按钮底 #E9F1EF、边 #52616B、文字/图标 #0B1220 |
| 深色 | 状态条合成 #202734、选中卡/合并卡合成 #173039、描边 #5eead4；`--text-muted` 5.21:1（accent-dim 底）；无 amber 出现在推荐/选中/生效；切换按钮底合成 #2b323f、边 `--text-muted` 合成、文字/图标 #e9f4f2 |
| 键盘/读屏 | Tab 顺序：状态条（无焦点）→ 方案 radio（仅选中项 tab）→ 主按钮 → 折叠开关 → 条款 → 隐私；PLUS：管理订阅 → 切换方案（次按钮）→ 变更规则折叠 → 折叠开关 → 链接；焦点环 2px；切换按钮可访问名称为完整文案（两行间 `.sr-only` 逗号停顿：`切换到季度订阅, $105.99 / 3 个月` / `Switch to Quarterly, $105.99 / 3 months`），图标不单独朗读 |
| 触控 | 方案卡整卡、主/次按钮 48、折叠开关 44、链接 44（Android 48）；切换按钮 48 高、全宽 |
| 状态回归 | FREE 可购买 / 到期 / 不可购买 / 离线 / CHECKING / CHECK_FAILED / PROCESSING / PLUS 自动续订开·关·未知 / 待生效降级 / 跨端只读 / 管理弹窗 / BLOCKED / PROBE_FAILED；**切换按钮：默认 / hover / pressed / focus-visible / disabled（离线、purchaseBlocked、store 不可用；disabled 时两行与图标均 `--text-muted`）/ 降级与升级两方向 / zh·en × 320·375·390·430 × 100%·200%** |

---

## 12. 覆盖清单（对 P0 / P1 / P2）

| 来源 | 项 | 本稿落实 | 位置 |
|---|---|---|---|
| P0-1 | 「免费版」降为紧凑状态条 | ✅ `.membership-status`（12px 徽章 + 16/600 状态） | §5.2 |
| P0-2 | 条款移出升级区 → 页脚短版 + 折叠 | ✅ `bindingNoteShortFree` +「订阅说明 ▾」+ 完整原文 | §5.2/§5.6/§7.1 |
| P0-3 | 到期/免费状态合并为一条、日期本地化 | ✅ 状态条第二行 + `formatMembershipDateLocal` | §5.2/§8 |
| P0-4 | 主按钮写清方案+价格+周期、紧贴方案组 | ✅ `subscribeAnnualWithPrice/QuarterlyWithPrice`；12px 间距 | §5.2/§6.1 |
| P0-5 | PLUS：管理订阅主按钮、切换方案次按钮、删胶囊、ASC 规则改写/折叠 | ✅ 合并卡 primary + 变更卡 secondary + 无胶囊 + 折叠规则 | §5.3/§7.1 |
| P0-6 | PLUS：自动续订开启不显示倒计时 | ✅ 三态规则（on/off/unknown） | §6.3 |
| P1-1 | 选中/推荐/生效从 `--warn-*` 改 accent 系 | ✅ 全部 accent；warn 仅警示 | §3/§5 |
| P1-2 | 方案卡三层布局 + radio 指示 + 价格左对齐大号 | ✅ `.plan-card` 三层 + `.membership-plan-radio` | §5.2/§6.2 |
| P1-3 | 间距三档 + 字号五档 + 区块标题 20px | ✅ §4 | §4 |
| P1-4 | 合并 PLUS 身份卡与当前订阅卡 | ✅ `.membership-account-card` | §5.3 |
| P1-5 | 卡片层次（状态条 `--surface-2`、选中卡 `--accent-dim`） | ✅ | §5.2/§5.3 |
| P1-6 | 自动续订/地址绑定/切换到季度/条款重复去重 | ✅ 每类信息一处 | §5/§7 |
| P1-7 | 状态条/合并卡/变更卡结构统一骨架 | ✅ §5.1 | §5.1 |
| P2 | 日期本地化（去 UTC+8 与 ISO） | ✅ 新 helper 规格 + 调用点 + 测试清单 | §8 |
| P2 | FREE 徽章中文化 | ✅ `badgeFree` → 免费版 / Free plan | §7.1 |
| P2 | 深浅色/200%/320px 回归 | ✅ 要点表 + 原型帧 | §11 |
| P2 | PLUS 态页脚链接显示 | ✅ 两状态同页脚（含链接） | §5.2/§5.3 |
| 裁决 3 | 折算/节省不做，仅「推荐」 | ✅ | §5.2 |
| 裁决 4 | 不新增金色令牌；对比度实测 | ✅ §3/§10 | §3/§10 |
| 裁决 7 | 不改业务规则/价格来源/恢复入口/共享清单；不 commit/push | ✅ §9.4 | §9.4 |
| **0.3.83 用户反馈** | 「变更方案」卡切换按钮看起来像文字/输入框，不像按钮 | ✅ tonal 实底 `--surface-2` + `--text-muted` 1px 边界（≥3:1）+ 左侧 20px 切换图标 + 17/600 `--text`；无右 chevron；pressed / focus-visible / disabled 态；不抢主按钮；不改共享 `.secondary`/文案键/逻辑；验收要点见 §14 | §6.1.1、§10、§14 |
| **0.3.84 用户反馈** | 切换按钮文案折行成「$149.99 / 3」+ 孤立「个月」 | ✅ 有意两行（操作 17/600 `--text` + 条款 14/600 `--text-body`）；周期组 `white-space: nowrap` 整段不拆；`.sr-only` 逗号；禁用态第二行 `--text-muted`；复用 `switchToQuarterly`/`switchToAnnual`/`period*`，删除 `switchToPlanWithPrice`；320/375/390/430 × 100%/200% × zh/en 实测；0.3.83 affordance 不变 | §6.1.2、§10、§11、§14 |

---

## 13. 实现风险与注意点（仅实现风险，不涉产品口径）

1. **测试面大**：`membershipPresentation.test.ts`、`membershipState.test.ts`、`membershipFlows.test.ts`、`membershipPurchase.test.ts` 大量源码正则与文案断言（见 §8.4），实现时需与结构改动同步更新；建议先改 helper + 文案，再改 JSX 结构，最后更新正则测试。
2. **共享 helper 影响面**：`formatMembershipDateTime` 被 `MembershipPage`、`MembershipPaywall`、`SettingsScreen`（经 `formatMembershipDate`）、`AccountPage`（经 `membershipUntilLabel`）共用；改动会让 Settings 根页/Account 行的日期同步变成本地化格式——需一并回归，并确认没有其它模块断言旧格式（已列 §8.4）。
3. **Intl 引擎差异**：iOS WKWebView（Safari/JavaScriptCore）与 Android WebView（Chromium/ICU）对 `dateStyle: "medium", timeStyle: "short"` 的输出一致（zh `2027年1月2日 11:38`、en `Jan 2, 2027, 11:38 AM`）；若设备 locale 非 zh/en（如 en-GB）会按 CLDR 输出 `2 Jan 2027, 11:38`，属预期本地化；测试固定 locale 断言即可。
4. **`autoRenew === false` 的剩余时长来源**：`formatMembershipRemaining` 在 `until - now <= 0` 时返回 `""`；若已到期但状态尚未刷新，行 6 会只剩 pill「已取消自动续订」——实现时需保留既有 30s tick/到期 `expireIfDue`（`MembershipPage.tsx:197-223`）保证及时切 FREE。
5. **`showAutoRenewStatus` 语义**：`managed || crossChannelReadOnly`；iOS `managed` 依赖 `membershipStoreKitManaged(status, now, products)`，若产品元数据未加载会落入未知态（无 pill + `renewUnknownNote`）——实现保持该判定不变，仅改渲染。
6. **选中卡 2px 描边不回流**：用 `box-shadow: 0 0 0 1px var(--accent-ink)` 叠加 1px border（而不是 `border-width: 2px`），避免切换方案时卡片高度跳动。
7. **200% 字号与 `.primary` 共享样式**：共享 `.primary` 为 `display:flex; justify-content:center; padding:13px 16px; font-size:17px`，无 `white-space: nowrap`，长文案会自然换行；需在 `.membership-actions > button` 上补 `min-height:48px; white-space:normal; overflow-wrap:anywhere; line-height:1.25`，不要改共享 `.primary`。
8. **`badgeFree` 复用**：`AccountPage.tsx:483` 的 tier badge 与 `SettingsScreen.tsx:635` 的处理中徽章覆盖会同步变中文「免费版」——需回归 Account 页徽章宽度（原 `FREE` 较短）。
9. **折叠正文合规**：`addressBindingNotePurchasable` 原文一字不删，仅移入折叠；实现时不要在折叠面板加 `aria-hidden` 或 `display:none` 以外的手动隐藏（用 `hidden` 属性即可）。
10. **原型价格占位**：原型使用仓库 `client/ios/src-tauri/gen/apple/Keel.storekit` 当前 `displayPrice`：季度 `$105.99`、年度 `$359.99`（截图中的 `$149.99`/`$499.99` 为沙盒值）；实现必须继续读取 StoreKit 返回值，不得硬编码。
11. **品牌文档**：`brand.md` 仍写 Brass 为会员受限辅助色（见 §1 注），实现以本规格（accent 系）为准，后续由文档维护方同步。
12. **深色 `--accent-dim` 上的 `--text-muted`**：实测 5.21:1（达标但余量较小）；若后续调整透明度需重测。
13. **`.secondary.membership-switch-btn` 与全局规则（0.3.83）**：**基础规则必须写 `.secondary.membership-switch-btn`（0,2,0）**——`styles.css:900` 的 `.secondary` 与单类 `.membership-switch-btn`（0,1,0）同特异性且后加载，只写单类会被 `.secondary { border: 1px solid var(--border-control) }` 覆盖回 `--border-control`（深色对 tonal 底约 2.04:1，不达标）；`.membership-switch-btn:hover:not(:disabled)`（0,3,0）与 `.membership-page .membership-switch-btn:disabled`（0,3,0）特异性已足够。按下态沿用全局 `button:not(:disabled):active { filter: brightness(0.92) }`、焦点沿用全局 `button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px }`，本类不覆盖；禁用态用 `.membership-page .membership-switch-btn:disabled { opacity: 1; background: transparent; border-color: var(--line); color: var(--text-muted); }` 覆盖全局 `button:disabled { opacity: .45 }`。图标为内联 SVG（`aria-hidden="true"`、`stroke: currentColor`），不新增图标资源、不新增 i18n 键；`.secondary` 其余使用处（错误重试、管理弹窗关闭、冲突次按钮等）不受影响。**落码时实现会话在 `contrast.test.ts` 补 `border-color: var(--text-muted)`（带 `.secondary` 前缀的 `.secondary.membership-switch-btn` 规则）断言**，防回归到 `--border-control`。
14. **对比度守卫**：`contrast.test.ts` 若扫描 `membership.css`，`--text-muted` 作为边框属既有语义 token，无硬编码色；若测试断言 `--border-control` 为 `.secondary` 唯一边框，切换按钮的 `border-color` 覆盖不改变 `.secondary` 规则本身。
15. **两行标签与 0.3.83 规则的衔接（0.3.84）**：`.membership-switch-label` 必须保留 `min-width: 0`（flex 子项可收缩）；`overflow-wrap: normal` 放标签、`overflow-wrap: anywhere` 只留 `.membership-switch-price`；`.membership-switch-period` 必须 `white-space: nowrap`（否则「个月 / months」仍会被拆）；禁用态必须补 `.membership-page .membership-switch-btn:disabled .membership-switch-terms { color: var(--text-muted); }`（否则第二行显式 `--text-body` 不随按钮降级）；不要改共享 `.sr-only`、`.primary`、`.secondary` 与 `.membership-actions > button`；不要给 `.membership-switch-label` 加固定高度或 `white-space: nowrap`（200% / 320 必须可折行增高）。
16. **测试同步（0.3.84）**：`membershipPresentation.test.ts` 会失败的断言是 `:194`（`switchToPlanWithPrice`）、`:237`（标签结构）与 `:239`（`planName(t, otherPlan)`——新 DOM 按钮内不再调用 `planName`），须按 §14「落码测试期望」更新；`:251-261` 的 CSS 断言（`.secondary.membership-switch-btn` 基规则、无单类规则、hover、disabled 基规则）本次不改规则、**仍通过**，保留验证。CSS 侧唯一会失败的是 `contrast.test.ts:1077-1078`（`.membership-switch-label { overflow-wrap: anywhere }`）。另删除 `membershipPresentation.test.ts:592-599`、`membershipState.test.ts:1367-1370,1489-1492` 的 `switchToPlanWithPrice` 断言。
17. **i18n 删除与串行（0.3.84）**：`switchToPlanWithPrice` 无其它调用点（全仓仅 `membershipI18n.ts` 定义 + 两处测试断言），删除时同步删接口与 en/zh；`switchToQuarterly` / `switchToAnnual` 此前无调用点，en 值改大写不影响其它页面。实现须排在共享 UI 图片复制会话之后（避免 `packages/ui` 写冲突），只动 `MembershipPage.tsx`、`membership.css`、`membershipI18n.ts` 与 `membershipPresentation.test.ts` / `contrast.test.ts` / `membershipState.test.ts`，不动 `i18n.ts`、`styles.css`。

---

## 14. 0.3.83 / 0.3.84 验收要点（切换按钮 affordance 与两行标签；供主 PM 并入验收单）

前置：iOS 真机（或 Android 真机）已登录且 Plus 生效（年度订阅 · 自动续订中）→ 设置 → 会员（PLUS 生效态）；深浅色各走一遍（外观：跟随系统 / 浅色 / 深色）。

| # | 步骤 | 预期 |
|---|---|---|
| V1 | 看「变更方案」卡内的切换按钮（深色 + 浅色） | 有实底（深色比卡片底略亮；浅色为淡青灰 `#E9F1EF`）；有清晰 1px 边框；左侧有双向切换箭头图标；按钮为**有意两行**——第一行 17px/600「切换到季度订阅」，第二行 14px/600 略轻的「$105.99 / 3 个月」；两行居中、图标在两行间垂直居中；整体一眼是按钮 |
| V2 | 对比上方「管理订阅」与卡片下方「变更规则 ▾」 | 每屏仍只有一个青色实底主按钮（「管理订阅」）；切换按钮为中性 tonal 次级按钮（第二行更小更轻），不抢主按钮；「变更规则 ▾」仍为文字级折叠开关；切换按钮**右侧无 chevron**，不与折叠开关混淆 |
| V3 | 按住切换按钮不放（按下态） | 整钮略变暗（两行与底同时变暗）；松开恢复；不误触其它控件 |
| V4 | 外接键盘 Tab 聚焦切换按钮（焦点态） | 出现 2px 焦点环（浅色深青 / 深色亮青），与按钮边缘留 2px 间距；Enter/Space 可触发；触屏点按不出现焦点环 |
| V5 | 断网（或使购买不可用）后看切换按钮（禁用态） | 失去实底（回到卡片底色）、**两行文字与图标都变灰**（仍可读）、边框变弱；点击无反应；恢复网络/可购买后恢复实底可点 |
| V6 | 年度 → 季度（降级方向） | 规则句「降级将在当前周期结束后生效。」；按钮两行「切换到季度订阅」/「$105.99 / 3 个月」（价格取 StoreKit 实际 `displayPrice`）；点击走既有系统订阅确认流程 |
| V7 | 季度 → 年度（升级方向） | 规则句「升级即时生效并按比例结算。」；按钮两行「切换到年度订阅」/「$359.99 / 年」；图标与降级方向相同 |
| V8 | 切英文 | 两行「Switch to Quarterly」/「$105.99 / 3 months」与「Switch to Annual」/「$359.99 / year」；无新增/缺失文案；「months」不与「3」拆开 |
| V9 | 系统字号放大到 200%（或 WebView 200%）与 320px 窄屏 | 两行按行组折行、按钮增高（390 + 200% 约 108px；320 + 200% 最坏约 189px）；周期组「/ 3 个月」「/ 3 months」整段不拆、无孤立「个月 / months」；图标不压字不压缩；无横向滚动；卡片其它内容不重叠 |
| V10 | 读屏（VoiceOver / TalkBack）聚焦切换按钮 | 朗读完整按钮文案，操作与条款之间有停顿（「切换到季度订阅, $105.99 / 3 个月」/「Switch to Quarterly, $105.99 / 3 months」）；图标不单独朗读；角色为按钮 |
| V11 | 回归 | 点切换按钮仍拉起系统订阅流程（`controller.purchase(otherPlan)`）；管理订阅弹窗、变更规则折叠、待生效降级卡（无按钮）、跨端只读（无变更卡）均不变；FREE 页主按钮、次按钮样式不变 |
| V12 | 常见 iPhone 宽度 320 / 375 / 390 / 430（100%，zh + en，降级 + 升级） | 按钮始终恰好两行（操作一行 + 价格周期一行，约 68px 高）；任何宽度都不出现「$105.99 / 3」+ 孤立「个月」或孤立「months」；430 宽即使单行放得下也保持两行（结构一致） |
| V13 | 200% 字号（375 / 390，zh + en） | 第一行方案名与第二行价格周期各成组折行：zh 375/390 两行各一行（约 108px）；en 390 第一行折 2 行、第二行 1 行（约 151px）；en 375 两行各折 2 行（约 189px）；第二行只折在「$105.99」与「/ 3 个月」之间，周期组不拆 |
| V14 | 320 + 200%（最坏情况） | 第一行折 2 行（「切换到季度 / 订阅」），第二行折 2 行（「$105.99」/「/ 3 个月」或 en「$105.99」/「/ 3 months」）；周期组含数字整段不拆、无孤立单位；按钮约 189px 高、无横向溢出 |
| V15 | 与 0.3.83 视觉口径回归 | 底 `--surface-2`、边 `--text-muted`、图标 20px、hover / pressed / focus-visible 不变；第二行 `--text-body` 比第一行轻；disabled 时两行均 `--text-muted`；「管理订阅」仍是唯一 accent 主按钮 |

对比度预期（实测见 §10）：第一行/图标 浅 16.31:1 / 深 11.46:1；第二行条款 浅 12.73:1 / 深 8.60:1；按下第一行 13.8 / 10.1、第二行 11.09 / 7.66；控件边界 浅 5.58（对底）/ 6.40（对卡）、深 5.00 / 5.82；禁用两行 浅 6.40 / 深 5.82；焦点环 浅 6.11 / 深 11.28（对卡）。

**落码测试期望（0.3.84，供实现会话与 bob 评审；只列本改动相关断言）**：

- `membershipPresentation.test.ts`
  - `:194`：`assert.match(page, /t\.switchToPlanWithPrice/)` → 改为断言页面含 `t.switchToAnnual` / `t.switchToQuarterly`，且 `assert.doesNotMatch(page, /switchToPlanWithPrice/)`。
  - `:237`：`/<span className="membership-switch-label">\s*\{t\.switchToPlanWithPrice\(/` → 改为两行结构断言：
    - `/<span className="membership-switch-label">\s*<span className="membership-switch-action">\s*\{otherPlan === "annual" \? t\.switchToAnnual : t\.switchToQuarterly\}\s*<\/span>/`
    - `/<span className="sr-only">, <\/span>/`
    - `/<span className="membership-switch-terms">\s*<span className="membership-switch-price">\{planPrice\(otherPlan\) \?\? ""\}<\/span>\{" "\}\s*<span className="membership-switch-period">\s*\{otherPlan === "annual" \? t\.periodAnnual : t\.periodQuarterly\}\s*<\/span>/`
    - `assert.doesNotMatch(button, /switchToPlanWithPrice/)`
  - `:239`：`assert.match(button, /planName\(t, otherPlan\)/)` → 改为 `assert.match(button, /otherPlan === "annual" \? t\.switchToAnnual : t\.switchToQuarterly/)`（或删除——上面 action 正则已覆盖同一事实；不要保留 `planName` 断言）。
  - 保留既有（仍通过，不改）：按钮开标签正则、图标 svg 与 path、`(button.match(/<svg/g) ?? []).length === 1`、无 chevron、`:240-242` 的 `otherPlan === "annual" ? t.periodAnnual : t.periodQuarterly` 断言，以及 `:251-261` 的 `.secondary.membership-switch-btn` 基规则 / 无单类规则 / hover / disabled 基规则 CSS 断言。
  - 新增 CSS 断言：`.membership-switch-label`（`display:\s*inline-flex`、`flex-direction:\s*column`、`align-items:\s*center`、`row-gap:\s*2px`、`min-width:\s*0`、`overflow-wrap:\s*normal`，且不含 `overflow-wrap:\s*anywhere`）；`.membership-switch-terms`（`font-size:\s*14px`、`line-height:\s*1\.35`、`font-weight:\s*600`、`color:\s*var\(--text-body\)`）；`.membership-switch-period`（`white-space:\s*nowrap`）；`.membership-switch-price`（`overflow-wrap:\s*anywhere`）；`.membership-page .membership-switch-btn:disabled .membership-switch-terms`（`color:\s*var\(--text-muted\)`）。
  - 删除 `:592-599` 两处 `switchToPlanWithPrice(...)` 断言。
- `contrast.test.ts`
  - `:1077-1078`：`.membership-switch-label` 的 `overflow-wrap:\s*anywhere` 改为 `overflow-wrap:\s*normal`；新增 `.membership-switch-price` `overflow-wrap:\s*anywhere`、`.membership-switch-period` `white-space:\s*nowrap`、`.membership-switch-terms` `color:\s*var\(--text-body\)` / `font-size:\s*14px`、禁用态 terms `color:\s*var\(--text-muted\)` 断言（`findRule` 按选择器取规则）。
  - `:696-700` 的 themeable 选择器清单可加 `.membership-switch-terms`（含 `color` token）。
- `membershipState.test.ts`：删除 `:1367-1370` 与 `:1489-1492` 的 `switchToPlanWithPrice` 断言；可补 `en.switchToQuarterly === "Switch to Quarterly"`、`en.switchToAnnual === "Switch to Annual"`、`zh.switchToQuarterly === "切换到季度订阅"`、`zh.switchToAnnual === "切换到年度订阅"`。
- i18n 类型：删除 `switchToPlanWithPrice` 后 `MembershipStrings` 不再含该键；`membershipI18n.ts` 无其它引用。

---

## 15. 修订记录

| 日期 | 版本 | 修订 | 位置 |
|---|---|---|---|
| 2027-01-02 | 初稿 | 会员页重设计定稿（P0 + P1 + P2；实现 `8a88665`） | 全文 |
| 2027-01-02 | 0.3.83 修订 | 用户 0.3.82 真机反馈「变更方案卡切换按钮看起来像文字/输入框」→ 新增 `.secondary.membership-switch-btn`（tonal 实底 `--surface-2` + `1px solid var(--text-muted)` 边界 + 左侧 20px 双向切换图标 + 17/600 `--text`；无右 chevron；默认/hover/pressed/focus-visible/disabled 态；不改共享 `.secondary`、文案键 `switchToPlanWithPrice` 与业务逻辑）；补对比度实测（§10）、类清单（§9.2）、结构差异（§9.1）、回归（§11）、覆盖（§12）、风险（§13 第 13–14 条）、「0.3.83 验收要点」（§14）；原型新增 F 组状态帧（f1–f7）与对比度行 | §1/§3.1/§5.3/§6.1/§6.1.1/§9/§10/§11/§12/§13/§14/§15 |
| 2027-01-02 | 0.3.83 修订（Vera PASS_WITH_NOTES 回填） | P2-1：基础规则统一写 `.secondary.membership-switch-btn`（0,2,0，避免被后加载的 `styles.css .secondary` 覆盖 `border-color`），§6.1.1/§9.2/§13-13 与原型 CSS 同步，落码由 `contrast.test.ts` 补 border-color 断言；P3-1：按下态对比按 `brightness(0.92)` 同时压暗文字与底更正为 浅 13.8 / 深 10.1（§6.1.1/§10/F3 注）；P3-2：`--text-muted` 作切换按钮边界为有意用法（ui-style-guide §3.2/§3.4/§6.10）；另注明对比度取整口径（8-bit 取整合成 vs 浮点合成差 ≤0.08） | §6.1.1/§10/§13/§15 |
| 2027-01-02 | 0.3.84 修订（修订 61） | 用户 0.3.83 真机截图：切换按钮单行文案在常见 iPhone 宽度下折行成「$149.99 / 3」+ 孤立「个月」→ 标签改为**有意两行**（第一行 `switchToQuarterly`/`switchToAnnual` 17/600 `--text`；第二行 `planPrice` + `periodAnnual`/`periodQuarterly` 14/600 `--text-body`；周期组 `white-space: nowrap`；`.sr-only` 逗号；`overflow-wrap: anywhere` 只留 `.membership-switch-price`；禁用态第二行 `--text-muted`）；en `switchToQuarterly`/`switchToAnnual` 值首字母大写；删除死键 `switchToPlanWithPrice`；0.3.83 affordance 不变；新增 §6.1.2、§10 对比度行、§11 回归、§12 覆盖、§13 第 15–17 条、§14 V1/V6–V10/V12–V15 与落码测试期望；原型 F 组扩为 f1–f10（含 375 / 430 / 320+200%）并校准默认屏宽 390、窄屏 320 | §1/§5.3/§6.1.1/§6.1.2/§7.1/§9/§10/§11/§12/§13/§14/§15 |
| 2027-01-02 | 0.3.84 修订（Vera PASS_WITH_NOTES 回填） | P3-1：测试同步清单补 `membershipPresentation.test.ts:239`（`planName(t, otherPlan)` 断言——新 DOM 按钮内不再调用 `planName`，改为断言 `otherPlan === "annual" ? t.switchToAnnual : t.switchToQuarterly` 或删除），§13 第 16 条与 §14 落码测试期望同步；P3-2：§13 第 16 条更正——`:251-261` CSS 断言本次不改规则、仍通过（保留验证），CSS 侧唯一会失败的是 `contrast.test.ts:1077-1078`；另按源码校准行号 `MembershipPage.tsx:1092-1116`（标签 `1108-1115`） | §6.1.2/§9.1/§13-16/§14/§15 |
