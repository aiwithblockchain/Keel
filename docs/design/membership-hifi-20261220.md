# 会员订阅高保真 UI 设计稿与规格（v5，2026-12-31；v4 2026-12-21 基础上增补首购优惠）

> 状态：**v5 高保真定稿（2026-12-31）：在 v4（2026-12-21）基础上按用户确认口径增补「季度会员首季 $0.99 首购优惠（iOS 先行）」**。本轮只写 `docs/design/**`、`docs/product/requirements.md`、`docs/design/brand.md` 与 `site-keel/terms/index.html`（仅年价统一 $359.99），不改 `packages/ui` / `client/**` / `crates/**` 等实现代码；实现批按 §3.2.1 与 §4 落地。文件名沿用 `membership-hifi-20261220.md` 以保留既有引用，内容版本为 v5。
>
> **2026-12-31 用户确认（首购优惠，iOS 先行）**：现有季度自动续订会员（`keel.membership.quarterly`，正常价 $105.99 / 3 个月）首季 $0.99，首季后按正常价 $105.99 / 3 个月自动续订；不设全局活动窗口（界面不展示倒计时/限时话术；ASC 起止日期必选：开始=配置当天、结束取足够远期，默认建议 2030-12-31，创建后不可编辑只能删除重建）；年度价统一 **$359.99**（官网价格页与条款、requirements、brand 的 $352.99 随本批改为 $359.99）；先只做 iOS，Android 证书到位后做同等功能；各区由商店等价价位点自动换算。机制：Apple 原生 Introductory Offer 挂在现有季度商品（Pay Up Front、1 期、3 个月、$0.99），不新建独立商品；资格由 Apple ID / 订阅组判定。**总架构师补充**：涉及「首次订阅 / 切换或重订不适用」的绝对表述需等沙盒实测 annual→quarterly 资格后定稿；当前统一按准确口径「每个 Apple ID 在同一订阅组仅可享受一次首购优惠，资格以 App Store 确认页为准 / Each Apple ID can use this offer once per subscription group; eligibility is shown on the App Store confirmation sheet」。规格见 §3.2.1、文案表 §4、验收 HF-43～HF-49；高保真见 `membership-hifi-20261220.html` §1b 与 `membership-free-hifi-20261221.html` §3。
>
> 状态：**v4 高保真定稿（2026-12-21）：在 v3（2026-12-20）基础上按用户确认的 FREE 态方案 A 修订**。本轮只写 `docs/design/**`，不改代码、不动 `packages/ui` / `client/**` / `crates/**`；实现由主 PM 协调共享 UI 按 [membership-v4-handoff-20261221.md](membership-v4-handoff-20261221.md) 同批落地。文件名沿用 `membership-hifi-20261220.md` 以保留既有引用，内容版本为 v4。
>
> **2026-12-25 用户确认（待生效卡底部提示行）**：年度→季度降级待生效时，变更卡底部原禁用按钮「切换待生效 / Change pending」改为**纯提示行**（非按钮、不可点、无按钮边框/底色/最小高度）；保留「已请求变更方案 / Plan change requested」标题、「待生效 / Pending」徽标与 `pendingPlanChangeText` 正文结构不变；不改状态机/服务端/IPC/契约。**同批伴随 Nova 修复**：UI 本地 `pendingPlanChange` fallback marker 已退役（旧 `keel.membership.pendingPlanChange:*` 键仅清理、不读取、不阻断购买），待生效仅由服务端 `MembershipStatus.pendingProductId` 驱动（见 §3.6.2）；服务端/IPC/契约未变。规格见 §3.6.2、文案表 §4、验收 HF-11；高保真见 `membership-hifi-20261220.html`「PLUS · 变更待生效」帧。
>
> **2026-12-21 用户确认（FREE 态方案 A）**：Q1 采用方案 A（状态卡 + 升级区分离）；Q2 采用 FREE 文案「尚未订阅 Plus / 免费版 / 接收消息永远免费。订阅 Plus 后可发送图片和语音消息。」并移除 FREE 卡内「会员跟随此地址」；Q3 新增语义键 `upgradeHeading`。FREE 不再使用金色「Plus 会员」标题；CHECKING / CHECK_FAILED / PROCESSING 使用中性标题「会员状态」；PLUS 与跨端只读保持金色 PLUS 活跃态。详见 §9.0 修订记录与 [membership-free-review-20261221.md](membership-free-review-20261221.md)。
>
> **口径确认（2026-12-20）**：主 PM 最新紧急派工与磁盘上的流程稿正文均明确 **季度 ↔ 年度双向切换**（年度页唯一「切换到季度订阅 — US$105.99」），此前「年度无降级入口」口径已作废；基线文件标题仍写 v2，但正文 §15 已更新为 v3 双向口径，本文统一称 v3。若后续口径再变，以主 PM 明确消息为准并同步冻结本稿。
>
> 输入基线：
> - 主 PM 整体流程设计 **v3**：`_meta/storekit/subscription-flow-20261220.md`（2026-12-20，含 §0 业界参考、§2 页面、§4 文案）
> - 主 PM 紧急派工（2026-12-20）：高保真 UI 设计只写 `docs/design/**`；验收优先级 **首次订阅成功 → 自动续约成功 → 季度 ↔ 年度双向切换**；成功后绝不再出现「订阅」按钮；系统密码弹窗不截图、不画假系统框。
> - Vera 对状态机初稿 `storekit-subscription-states.md` 的首轮评审（修改后通过；P1/P2/P3 已在本稿吸收，见 §9）。
> - 现有 0.3.30 真机事实：价格 US$105.99 / 3 个月、US$359.99 / 年；PLUS 旧文案「PLUS / 还剩 1 天 / 会员将在 1 天后到期 / 管理订阅」；D49 四次 POST 503 期间 ASSN 已生效但 UI 停在 FREE 约 2.5 分钟；D50 年度高亮却显示「切换到 12 个月 — US$359.99」、沙盒 1 小时显示「还剩 1 天」。
>
> 高保真原型：
> - **v4 状态 hero 与 FREE 态专用稿**：**[membership-free-hifi-20261221.html](./membership-free-hifi-20261221.html)**（现状 vs 方案 A FREE、PROCESSING、PLUS、跨端只读 PLUS、CHECKING、Android FREE；深/浅色、中/英文、375×812 / 390×844，可用 `?theme=light&lang=en&size=390`）。
> - **全量状态原型**：**[membership-hifi-20261220.html](./membership-hifi-20261220.html)**（文件名沿用 v3；已同步 v4 FREE / PROCESSING / CHECKING hero 与「升级到 Plus」升级区标题；PLUS / 变更 / 弹层 / 异常等其余帧沿用 v3）。

---

## 1. 设计方向

### 1.1 一句话

把会员页从「订阅商店货架」收敛为 **一张状态卡 + 一个主动作**：免费时只回答「选哪档、点订阅」；开通后只回答「我是什么方案、何时到期、去哪管理」，并只在另一档可用时提供唯一的「变更方案」入口。

### 1.2 原则

1. **一屏完成**：FREE 先明示当前免费状态与升级后权益，再给两档方案 + 一个订阅按钮 + 恢复购买文字入口；不增加「前往购买」、套餐外引导或杂项。
2. **状态先行**：`FREE` / `PROCESSING`（购买处理中·同步权益）/ `PLUS` 三态明确，且 **hero 只表达当前权益状态**（v4）：FREE 为中性「免费版」，PROCESSING/CHECKING 为中性「会员状态」，只有已生效 PLUS 才显示金色「Plus 会员」；「升级到 Plus」作为独立升级区标题引出方案，不把商品名当作当前身份。确认中是轻量、非阻塞的正向等待，不显示失败、不显示购买按钮。
3. **成功后绝不诱导再买**：PLUS 页面不出现「订阅」按钮、同档方案卡、同档切换按钮；恢复购买不在 PLUS 重复展示。
4. **两层状态（权益 + 操作）**：权益（`CHECKING / FREE / PLUS`，来自服务端）与操作叠加态（购买/恢复/切换/待确认）分离；**PLUS 切换方案期间仍保留 PLUS 当前方案卡/到期时间/管理订阅，只叠加处理中提示**，不能把已有会员显示成 FREE 或丢失管理入口；只有 FREE + 操作时才以 `PROCESSING` 轻量页展示。
5. **日期时间优先**：到期一律显示具体日期时间（`YYYY-MM-DD HH:mm`，本地时区并附时区标注）；「还剩 N 天」仅作辅助，不足 24 小时按小时/分钟显示。
6. **系统边界诚实**：Apple 系统订阅确认页、Apple 账户密码/认证弹窗、App Store 订阅管理页由 iOS 系统呈现；设计稿只画 App 内页面与状态，**不仿绘系统弹窗、不截图、不记录凭据/交易 ID**。
7. **后台静默兜底**：503/超时/离线/429 进入确认中自动重试与轮询，服务端一生效（含 ASSN 先到）自动变 PLUS；只有最终校验失败（400/409 等）才展示失败文案。

### 1.3 视觉语言（与 D32 一致）

- 视觉体系沿用 Navy `#0B1220` / Ice `#E9F4F2` / Signal `#5EEAD4` / Brass `#E8B86D` 与 D32 语义 token（`styles.css`），不新增硬编码颜色。
- **Brass（`--warn-ink` / `--warn-dim`）**：已生效会员身份（PLUS 卡片/标题/徽标）、当前方案、价格、选中态、推荐标签、首季优惠标签（2026-12-31 增补）。会员页的「品牌温度」只放在这里；**FREE / CHECKING / CHECK_FAILED / PROCESSING 的 hero 标题、卡片与状态文字不使用 Brass**（v4）。
- **Signal（`--accent` / `--accent-ink` / `--accent-dim`）**：唯一主操作（订阅 / 变更方案）与同步中状态；浅色下 `--accent-ink` 收敛为 `#0B6E66` 保证文字对比。
- **Danger（`--danger-*`）**：仅支付失败、校验失败/账号冲突、读取失败；到期/撤销使用中性说明，不用红色。
- 卡片圆角 14px、描边 1px `--line`、内边距 14–15px；按钮圆角 12px、主按钮最小高 46px、次按钮/文字入口点击区 ≥44px；与 Settings 现有卡片语言一致。
- 排版：系统字体；页面标题 21–22px/650（FREE「免费版」与中性「会员状态」用 `--text`，仅 PLUS 生效态用 `--warn-ink`）；升级区标题 13px/650 `--text`；当前方案名 20px/700；到期时间 15px/700 + `tabular-nums`；正文 13px/1.55；说明 10.5–11px/1.5–1.6；徽标 9px/700（品牌短标签，统一英文大写 `FREE / PLUS / PROCESSING / CHECKING`，中英文界面均同，不本地化徽标）。**到期的日期时间不可被截断或省略年份。**

| 语义 | 深色（默认） | 浅色（`data-theme="light"`） | 用途 |
|---|---|---|---|
| `--bg` | `#0B1220` | `#F4F8F7` | 页面/手机画布 |
| `--surface` | `rgba(233,244,242,.055)` | `#FFFFFF` | 普通卡片 |
| `--surface-2` | `rgba(233,244,242,.095)` | `#E9F1EF` | 次级下压/禁用 |
| `--line` / `--line-strong` | `rgba(233,244,242,.13/.24)` | `rgba(11,18,32,.12/.24)` | 卡片描边、分隔 |
| `--text` / `--text-body` / `--text-muted` | Ice 系 | `#0B1220` / `#1F2A33` / `#52616B` | 正文层级 |
| `--warn-ink` / `--warn-dim` | `#E8B86D` / `rgba(232,184,109,.14)` | `#8A5A0B` / `#F7EBD6` | 会员身份、价格、当前方案、选中 |
| `--accent` / `--accent-ink` / `--on-accent` | `#5EEAD4` / `#5EEAD4` / `#0B1220` | `#5EEAD4` / `#0B6E66` / `#0B1220` | 主按钮、同步态、链接 |
| `--accent-dim` / `--accent-border-strong` | teal 14% / 42% | `#E3F3F0` / 50% | 处理中卡片/成功横幅/同步态 |
| `--danger-ink` / `--danger-bg` / `--danger-border` | `#F87171` / 红 12% / 35% | `#B42318` / `#FDECEA` / 35% | 错误提示（不给到期用） |
| `--dialog-bg` / `--scrim` | `#0B1220` / 深遮罩 | `#FFFFFF` / `rgba(11,18,32,.32)` | 管理订阅弹层 |

浅色与深色切换时，手机外框仅作画布容器（原型用中性 shell）；App 内所有表面、文字、描边、按钮、状态条、弹层都走语义 token。D32 系统栏规则不变：浅色下状态栏用深色图标、深色下用浅色图标（`data-theme` 同步 `SystemBarStyle`）。

### 1.4 业界对照与取舍（按主 PM v3 §0 实际对照）

| 参考产品 / 类型 | 已订阅页形态 | 本设计采纳 | 不采纳 |
|---|---|---|---|
| **ChatGPT / Claude / Notion** | 设置/账户内展示当前方案与续订日期，主操作是「管理订阅」跳商店/网页账单；不出现第二个订阅按钮；升级走单独方案入口 | 静态当前订阅卡 + 唯一「管理订阅」；PLUS 零订阅按钮；方案变更单独成卡 | 不在设置里堆叠账单历史/多套餐矩阵；Keel 仅两档 |
| **Telegram Premium / Spotify / YouTube Premium** | 已订阅是静态状态卡（方案/到期/续订）+ Manage；变更方案单独入口；升降级说明立即生效或到期后生效，由商店结算 | 当前订阅卡含方案、状态（自动续订中/已取消；未知时不显示状态）、具体到期、待生效提示；变更卡写明 Apple 订阅组规则与「以 ASC/Apple 确认为准」 | 不做多档并排对比表、不做站内促销/倒计时 |
| **iCloud+ / Apple One / App Store 订阅** | 当前方案带勾选态且不可再购；其他方案才可切换；取消/续订状态以系统权威；恢复购买只在未订阅时出现 | 当前方案不是可点按钮；变更入口只指向另一档；恢复购买仅 FREE 文字入口；管理订阅跳系统页；不仿绘系统弹窗 | 不复制系统订阅列表 UI；不显示 Apple 账户信息 |
| **通用原则** | 订阅成功 = 状态切换，不是「购买完成页」；已订阅状态不出现订阅操作，一次性购买只发生一次 | PLUS 展示当前方案/到期/管理/唯一变更；同档 CTA 永不存在；失败不把 PLUS 降级为 FREE | 不做二次「开通/续费」按钮；不做续订购买入口 |

---

## 2. 状态与流程总览

### 2.1 两层状态模型（权益 + 操作）

- **权益层 `entitlement`**（来自 `MembershipStore` / 服务端权威）：`CHECKING` / `FREE` / `PLUS`（含 `tier`、`until`、`source`、可选 `autoRenew`）。
- **操作叠加层 `operation`**（仅本机/任务态，不入权益）：`{ kind: "purchase" | "restore" | "switch" | "approval", phase: "PURCHASING" | "AWAITING_APPROVAL" | "RESTORING" | "CONFIRMING", targetPlan?, startedAt }`。
- **展示规则**：
  - `entitlement=FREE` 且无操作 → **FREE 页**。
  - `entitlement=FREE` 且有 purchase/restore 操作（PURCHASING / AWAITING_APPROVAL / RESTORING / CONFIRMING）→ **PROCESSING 轻量页**（徽标 `PROCESSING`，无购买/方案/恢复按钮）。
  - `entitlement=PLUS` 且操作是 switch / approval → **仍显示 PLUS 页与当前订阅卡**（徽标 `PLUS`、当前方案、到期时间、管理订阅保留）；只叠加「正在切换到… / 等待批准」提示；禁用新的购买/切换/恢复入口（管理订阅仍可用）。不得显示成 FREE 或把根页/账号块改成 Processing。
  - `entitlement=PLUS` 且操作是 purchase/restore（极少数入口竞态）→ 保持 PLUS 展示，叠加处理中提示，同样禁用冲突操作。
  - `entitlement=CHECKING` → 检查态。
- **恢复规则**：操作取消 / 支付失败 / 最终校验失败时回到**操作发起前的权益状态**：FREE 购买失败 → FREE；PLUS 切换失败 → 原方案 PLUS + 管理订阅，**绝不降级成 FREE**。

```text
                    首次 GET 无缓存
           ┌──────────────────────────────┐
           ▼                              │
      ┌──────────┐   GET 失败且无缓存  ┌───────────────┐
      │ CHECKING │ ──────────────────► │ CHECKING_FAIL │（错误 + 重试）
      └────┬─────┘                     └───────────────┘
           │ GET 成功：inactive / until<=now
           ▼
      ┌──────────┐  点订阅 → system sheet → verified    ┌────────────────────────┐
      │   FREE   │ ───────────────────────────────────► │ op=CONFIRMING (FREE 层)│
      └──────────┘                                      │ 顶层 PROCESSING 轻量态 │
           ▲   取消(静默)/支付失败 → FREE                 └───────────┬────────────┘
           │                                                         │ POST成功 / GET active / ASSN
           │                                                         ▼
           │                                                ┌──────────────────┐
           │  到期 / 退款 / 撤销（刷新或到期定时器）          │       PLUS       │
           └────────────────────────────────────────────────│（当前方案/到期/管理）│
                                                             └────────┬─────────┘
                                                                      │ 唯一切换入口（异档）
                                                                      ▼
                                              op=switch（仍显示 PLUS 当前方案卡 + 处理中说明）
                                              ├─ 立即生效：服务端 tier 更新 → 新方案 PLUS
                                              ├─ 降级延后：PLUS 当前方案 + 「到期后生效」提示 → 续订日更新
                                              └─ 取消/支付失败/永久错误 → 原方案 PLUS

      Ask to Buy pending：FREE → PROCESSING(等待批准)；PLUS 切换 → PLUS +「等待批准」提示
      恢复购买（仅 FREE）：FREE → RESTORING(系统认证) → 确认/无购买/取消静默/失败
```

### 2.2 状态矩阵

| 状态/子状态 | 权益层 + 操作层 | 徽标/主视觉 | 页面主体 | 可用操作 | 禁止出现 |
|---|---|---|---|---|---|
| `CHECKING` | 权益未知 | `CHECKING` + 中性标题「会员状态」+「正在检查会员状态…」 | 仅状态卡/检查说明（无 lede/无 Plus 身份） | 等待 | 方案、订阅、恢复、管理 |
| `CHECKING_FAIL` | 权益未知，首次 GET 失败且无缓存 | `CHECKING` + 中性标题「会员状态」+ 错误提示 | 错误 + 重试 | 重试 | 方案、订阅、恢复、管理 |
| `FREE` | `FREE`，无操作 | `FREE` + 状态「尚未订阅 Plus」+ 中性标题「免费版」+ 条件式 `freeLede`（无 Brass、无「会员跟随此地址」） | 升级区标题「升级到 Plus」（仅 iOS 展示方案分支）+ 既有地址绑定说明 + 两档方案（年度默认推荐、季度）+ 单一订阅按钮 + 恢复购买文字入口 + 自动续订小字 + 条款/隐私 | 选档、订阅、恢复 | 金色「Plus 会员」标题、管理订阅、当前方案卡、任何「已生效」暗示 |
| `FREE · iOS 首购有资格`（2026-12-31） | `FREE`，`introOfferVisible === true` | 同 FREE（中性 hero）；季度卡 Brass 标签「首季 {offerPrice}」+ 裸优惠价 | 同 FREE；季度卡副文案「首季后 {price} / 3 个月自动续订」；选中季度时按钮「订阅 — {offerPrice}」+ 13px 披露（按钮下、恢复购买上）并隐藏页脚 `autoRenewNote` | 选档、订阅、恢复（同 FREE） | 年度改默认/加倒计时；优惠残留到年度卡/PLUS/Paywall/根页/Android/桌面；离线或受限时显示优惠 |
| `FREE · 无资格 / 优惠已撤下`（2026-12-31） | `FREE`，`introOfferVisible === false` | 与现 FREE 原价 UI 逐字一致 | 季度卡 `3 个月 · 每 3 个月自动续订` + `{price} / 3 个月`；按钮 `订阅 — {price}`；页脚 `autoRenewNote` 正常显示 | 选档、订阅、恢复 | 任何优惠标签/披露、「优惠已结束 / 不符合资格」提示、缓存资格 |
| `PURCHASING` | `FREE` + purchase 操作，系统订阅页展示中 | `PROCESSING` 轻量态：中性标题「会员状态」+「处理中…」（sync card「正在购买…」） | 无方案卡、无订阅/恢复/管理按钮 | 等待系统返回/取消 | 第二次购买/恢复；金色 Plus 身份 |
| `AWAITING_APPROVAL`（首次） | `FREE` + approval 操作 | `PROCESSING` +「等待批准」 | 轻量等待卡「购买正在等待批准」+ 关闭提示文字入口 | 等待 `Transaction.updates` / 关闭提示（不取消请求） | 方案、购买、恢复、切换按钮 |
| `CONFIRMING`（购买/恢复） | `FREE` + confirming 操作 | `PROCESSING` +「正在同步权益 / 正在恢复购买」 | 轻量同步卡「会员开通成功，正在同步权益…」/ 恢复 503 文案；无按钮 | 可离开页面；后台重试 + 轮询；启动时从 pending 恢复 | 任何购买/方案/恢复/管理 CTA；「失败」字样（除非最终 400/409） |
| `RESTORING` | `FREE` + restoring 操作 | `PROCESSING` 轻量态：中性标题「会员状态」+「处理中…」 | sync card「正在恢复…」+ Apple 账户认证预期说明；无方案卡、无订阅/恢复/管理按钮 | 等待系统认证/取消弹窗 | 重复恢复、订阅、选档；金色 Plus 身份 |
| `PLUS · annual` | `PLUS`，无操作，`tier=annual` | `PLUS` + 当前订阅卡（年度）+ 成功/无横幅 | 当前方案、自动续订状态、具体到期时间（+ 辅助剩余）、管理订阅、唯一变更卡「切换到季度订阅 — US$105.99」+ 规则说明 | 管理订阅、切换到季度 | 订阅按钮、同档切换、恢复到年度、第二个变更入口、恢复购买 |
| `PLUS · quarterly` | `PLUS`，无操作，`tier=quarterly` | `PLUS` + 当前订阅卡（季度） | 同上 + 唯一变更卡「切换到年度订阅 — US$359.99」+ 规则说明 | 管理订阅、切换到年度 | 订阅按钮、同档切换、恢复到季度、恢复购买 |
| `PLUS · 操作中`（switch purchase/confirming/approval） | `PLUS` + switch 操作 | `PLUS` 徽标 + 当前订阅卡保留 + 「正在变更方案」提示 | 当前方案/到期仍可见；同步卡/待批准卡叠加；管理订阅保留；方案变更卡隐藏或禁用 | 管理订阅；可离开页面 | 新订阅/新切换/恢复；不得变成 FREE 或 PROCESSING 顶层 |
| `PLUS · 变更待生效` | `PLUS` + 服务端 `pendingProductId`（降级延后；无本地 marker） | `PLUS` + 当前订阅卡（旧方案） | 变更卡改为「已请求变更方案 · 待生效」+ 具体生效日期时间；底部为纯提示行（`.change-hint`，非按钮），不提供再次切换；管理订阅可用 | 管理订阅 | 再次切换同目标/切换按钮；订阅按钮；提前显示新方案为当前方案 |
| `PLUS · autoRenew=false` | `PLUS`，服务端 `autoRenew:false` | `PLUS` + 状态「已取消自动续订」 | 当前方案、有效期至具体时间、管理订阅、唯一变更卡（仍可发起异档变更） | 管理订阅、异档变更 | 站内重新开启/订阅按钮；到期后回 FREE 再订阅 |
| `PLUS · tier 未知` | `PLUS`，`tier` 空/未知 | `PLUS` + 当前订阅卡（`Keel Plus`） | 具体到期时间、管理订阅；说明在 App Store 管理当前方案 | 管理订阅 | 任何猜测性的当前方案/切换/订阅按钮；恢复购买 |
| `PLUS · 跨端只读` | `PLUS` 生效，来源非本机可管理（Google Play / App Store / 未知或人工） | `PLUS`（Brass）+「会员已生效」+ 金色「Plus 会员」+ 既有 `lede` | 当前订阅卡（方案/到期按服务端返回；`tier` 未知显示 `Keel Plus` 与说明）+ 渠道说明（`appStoreChannelNote` / `googlePlayChannelNote` / `managedChannelNote`） | 只读 | 免费版/尚未订阅 Plus、升级标题、方案卡、订阅/恢复、管理/切换 |
| `EXPIRED / REVOKED` | 服务端 inactive/until 过 | 回到 `FREE` | FREE 页 + 中性提示「会员已到期，可重新订阅。」 | 重新订阅、恢复 | PLUS 残留、红色错误 |
| `ERROR`（叠加态） | 非独立顶态，保持当前权益 | 当前顶态 | 页内 `role="alert"` 文案；可重试 | 按场景重试/恢复 | 把 PLUS 误降级；虚假成功 |
| 会话内会员门槛弹窗（2026-12-21 方案 A） | 非独立页面；不改变权益，按当前 `top` 只读渲染 | 说明型模态 | iOS FREE：标题/正文/引导说明 +「查看会员方案」「暂不」；Android/桌面 FREE：同标题/正文 + 平台说明 +「关闭」；CHECKING/PROCESSING/PLUS：只读状态 +「查看会员状态」/「暂不」 | 关闭；iOS 跳转会员页 | 价格、订阅、恢复购买、条款/隐私、商品加载、弹窗内下单或恢复 |

> 徽标统一为 `FREE` / `PLUS` / `PROCESSING` / `CHECKING`（英文大写品牌徽标，中英文界面一致）；中文辅助说明放在徽标右侧（如「尚未订阅 Plus / 处理中… / 会员已生效」）。`PROCESSING` 仅用于 FREE 层的同步轻量态（含 PURCHASING / AWAITING_APPROVAL / CONFIRMING / RESTORING / 恢复待确认）；PLUS 层切换用 `PLUS` 徽标 + 同步卡叠加。**v4 hero 规则：`top === "PLUS"` 使用金色 `plusTitle` + `lede`；`top === "FREE"` 使用中性 `freeTitle` + `freeStatus` + `freeLede`；`CHECKING` / `CHECK_FAILED` / `PROCESSING` 使用中性 `statusTitle`、不显示 lede。**

### 2.3 关键流程（按验收优先级）

**① 首次订阅成功**
1. FREE 选档（默认年度）→「订阅 — US$359.99」→ 取 `appAccountToken` → StoreKit `purchase` → Apple 系统订阅页（Sandbox）→ 用户确认。
2. 返回 `purchased` 交易 → App 页进入 `PROCESSING` 轻量态（无任何购买按钮）；**StoreKit verified 时立即启动**后台 `POST /v1/membership/appstore`（同一交易幂等）与 `GET /v1/membership` 确认轮询（不等 POST 返回/超时）。
3. POST 成功或 GET 返回 active → 自动切 `PLUS`，顶部一次性成功横幅「欢迎成为 Keel 会员」，显示当前方案、具体到期时间、管理订阅。
4. POST 返回 503/超时/离线/429 → 保持 `PROCESSING`；后台退避重试提交并轮询 `GET /v1/membership`；**服务端一旦 active（包括 ASSN 先到）立即自动变 PLUS**，无需退出重进、无需再次购买。
5. 杀进程/冷启动/回前台：从 shell pending store / 按地址持久标记 hydrate 确认中状态，重放未完成交易 + `GET`；已 active 即显示 PLUS 并清挂起记录；未完成不得显示 FREE 并允许再次下单。
6. 验收判据：从点击订阅到显示 PLUS + 具体到期时间，全程不退出重进、无第二次购买；服务端会员记录 1 条有效、交易记录 1 条。

**② 自动续约成功**
- Apple 自动扣款 → ASSN `DID_RENEW` → 服务端 `until` 顺延至下一周期；App 不重新提交交易、不显示任何续订按钮。
- 客户端在启动、回前台、进入会员页、定时刷新、确认轮询期间读取 `GET /v1/membership`；`until` 变化后当前方案卡到期时间自动更新（无重复成功横幅、无重复交易）。
- 续订失败/过期（ASSN 过期或 `until<=now`）：下次刷新自动回 `FREE`（中性提示「会员已到期，可重新订阅。」），可重新订阅或恢复购买。
- 沙盒压缩时长：季度约 5–15 分钟续订、年度约 1 小时到期（以 Apple 沙盒实际为准）；自动续约优先用季度在真机沙盒观察，记录实际续订时间与 `until` 变化；UI 显示真实到期日期时间（例：1 小时显示「还剩 59 分钟」而非「1 天」）。

**③ 季度 ↔ 年度双向切换（必要时）**
- PLUS 且 `tier` 已知时，页面只显示**唯一**指向另一档的变更卡：
  - 季度 →「切换到年度订阅 — US$359.99 / Switch to annual — US$359.99」；
  - 年度 →「切换到季度订阅 — US$105.99 / Switch to quarterly — US$105.99」。
- 规则说明固定写明：「按 Apple 订阅组规则：升级即时生效并按比例结算；降级在当前周期结束后生效；立即或到期后生效以 ASC 订阅组等级与 App Store 确认页为准。」
- 点击 → StoreKit `purchase(目标档产品)`（同一 App Store 订阅组变更）→ 系统订阅页 → 返回 `purchased`：**保留 PLUS 当前方案卡**，叠加「正在切换到 X，正在同步权益…」；禁用新购买/切换/恢复，管理订阅保留。
- 立即生效：服务端 `tier` 变为目标档、`until` 更新 → 当前订阅卡更新为新方案 + 新到期时间。
- 延后生效（通常为降级，按 ASC/Apple 实际返回）：服务端仍为旧 `tier` 但只读 `MembershipStatus.pendingProductId` 指向另一档（无本地 fallback marker）→ 当前卡保持旧方案，变更卡改为「已请求变更方案 · 待生效」，写明「当前<旧方案>到期后（<具体日期时间>）将切换为<新方案>」，底部显示纯提示行（`pendingPlanChangeHint`，非按钮，不再渲染切换按钮）；管理订阅仍可用。到期续订后服务端 `tier` 变目标档、`pendingProductId` 消失，自动显示新方案。方向以 ASC 配置与 Apple 返回为准，UI 不预设哪边是升级/降级。
- 取消系统页 / 支付失败 / 最终校验失败：回到**原方案 PLUS**（不得变 FREE），无重复订阅、无同档按钮。

**④ 恢复购买**
- 入口仅在 FREE 页（文字入口）；点击 → `AppStore.sync()` → iOS 系统弹出 Apple 账户密码/认证框（沙盒账号同样可能要求密码）。
- 认证中：按钮「正在恢复…」禁用，方案卡禁用，恢复预期提示可见；**取消系统认证 → 静默回 FREE，无错误、无 toast、无状态变化**。
- 找到有效订阅并服务端确认 → `PLUS` + 顶部成功横幅「会员已恢复。」，自动刷新根页/账号块/付费墙。
- 服务端 503/网络/超时/429 → `PROCESSING` 轻量态「已开始恢复购买，确认将自动重试。」→ 后台自动重试并轮询，生效后自动 PLUS +「会员已恢复。」。
- 无可恢复购买 → 停留 FREE，页内中性提示「没有可恢复的购买。」；若服务端已是 active 且无新交易（竞态/人工来源）→ 直接显示 PLUS +「会员已生效。」，不显示「没有可恢复的购买」。
- 失败 → 停留 FREE + 本地化错误（可重试）；重复点击单飞禁用；同一交易重复提交幂等，不重复授予、不延长。

**⑤ 取消自动续订 / 到期 / 退款撤销**
- 取消自动续订：用户在 Apple 管理订阅关闭；权益保留至 `until`。若服务端提供 `autoRenew`：
  - `true` → 状态「自动续订中」；
  - `false` → 「已取消自动续订」，只显示有效期至具体时间，不提供站内重新开启按钮；
  - 未提供（一期回退）→ **不显示任何续订状态 pill**，只显示具体到期时间 + 通用说明「续订与取消由 App Store 管理」，不虚构 on/off 或「到期后自动续订」。
- 退款/撤销/到期：下一次刷新（回前台/定时/进入页面/到期定时器）自动切 `FREE` + 中性提示「会员已到期，可重新订阅。」；已收消息/媒体保留；不推送；不显示红色错误。
- 管理订阅：PLUS 页「管理订阅」打开 App 内弹层（当前方案 + 具体到期 + 说明 + 「在 App Store 中管理」）；点击跳 Apple 订阅管理页；App 内不提供取消/降级/重新开启按钮。

---

## 3. 页面与组件规格

### 3.1 全局框架

- 页头：系统返回 + 标题「会员 / Membership」（沿用 Settings 子页视觉：18px/650、底部 `--line`）。
- 内容区：`padding: 16px 16px 28px`，纵向 gap 14px；卡片圆角 14px。
- 底部放自动续订说明 + 条款/隐私链接（11px，`--accent-ink`，44px 点击区）；PROCESSING 也保留说明与链接，不保留购买操作。
- 无骨架屏闪烁：有缓存直接显示缓存状态并刷新；首次无缓存才 `CHECKING`。

### 3.2 FREE 页

> **2026-12-21 v4（用户确认方案 A）**：FREE hero 改为中性「免费版 / Free plan」+ 状态「尚未订阅 Plus / Not subscribed to Plus」+ 条件式说明，不再用金色「Plus 会员」标题或 Plus 已生效口吻；方案区上方增加升级区标题「升级到 Plus / Upgrade to Plus」。可交互高保真见 [membership-free-hifi-20261221.html](membership-free-hifi-20261221.html)（FREE 与各状态 hero 对照）。PLUS 页 hero 保持金色「Plus 会员」，见 §3.5。

```text
┌────────────────────────────────┐
│ Membership / 会员          [back]│
├────────────────────────────────┤
│ ┌────────────────────────────┐ │
│ │ [FREE] 尚未订阅 Plus       │ │  ← 中性卡；状态文字 12/600 muted
│ │ 免费版                     │ │  ← 中性 --text，不用 Brass
│ │ 接收消息永远免费。订阅 Plus │ │  ← freeLede（条件式）；不写「会员跟随此地址」
│ │ 后可发送图片和语音消息。    │ │
│ └────────────────────────────┘ │
│ Upgrade to Plus / 升级到 Plus   │  ← 升级区标题（新键 upgradeHeading；仅 iOS FREE 购买分支）
│ 订阅权益绑定当前地址，请务必…   │  ← 既有地址绑定说明，仍在方案前
│ ┌────────────────────────────┐ │
│ │ ◉ 年度订阅  [推荐]   US$359.99│ │  ← 默认选中；Brass 描边/浅底
│ │   12 个月 · 每年自动续订 /年 │ │
│ ├────────────────────────────┤ │
│ │ ○ 季度订阅           US$105.99│ │
│ │   3 个月 · 每3个月续订 /3月 │ │
│ └────────────────────────────┘ │
│ [      订阅 — US$359.99       ] │  ← 唯一主按钮 Signal
│            恢复购买             │  ← 文字入口，44px
│ 通过 App Store 验证你的 Apple 账户 │
│ 除非在 App Store 设置中取消，否则每个周期自动续订… │
│      服务条款 · 隐私政策        │
└────────────────────────────────┘
```

- hero 状态分流（v4）：
  - 徽标 `FREE` 保持中性小徽章；右侧状态文字 `尚未订阅 Plus / Not subscribed to Plus`（`freeStatus`，12/600 `--text-muted`）。
  - 标题 `免费版 / Free plan`（`freeTitle`，中性 `--text`，不用金色；`.membership-card` 不加 `.plus`）。
  - 说明 `接收消息永远免费。订阅 Plus 后可发送图片和语音消息。` / `Receiving messages is always free. Subscribe to Plus to send photos and voice messages.`（`freeLede`）；不再写「会员跟随此地址」（由下方既有 `addressBindingNote` 承担）。
- 升级区标题 `升级到 Plus / Upgrade to Plus`（新键 `upgradeHeading`）：13px/650、`--text`，位于 hero 之后、方案列表之前；**仅在 `top === "FREE"` 且 iOS 展示购买方案的同一分支渲染**。Android / 桌面 / Web 无购买 UI 时不渲染该标题，也不渲染方案卡/CTA/恢复购买。
- 方案顺序：**年度在上、季度在下**；年度默认选中并带「推荐 / Recommended」标签。选择季度后：选中态切换、主按钮变「订阅 — US$105.99」，年度保留「推荐」标签但不选中。
- 价格：来自 StoreKit `displayPrice`；右侧显示 `US$359.99`，下一行小字 `/ 年`；季度 `US$105.99`、`/ 3 个月`。**不得硬编码或跨币种换算**；无价格时隐藏价格、按钮用「订阅 / Subscribe」。
- 恢复购买：文字按钮（`--accent-ink`、下划线、44px 点击区），下方 10.5px 预期说明「通过 App Store 验证你的 Apple 账户 / Verified by the App Store with your Apple ID」；仅 FREE 展示。
- 地址绑定说明：既有 `addressBindingNote` 文案与「先于方案卡可见」位置保留（v3 安全提示口径）；在 v4 中性 FREE hero 下不再与「会员跟随此地址」重复。
- 按钮禁用：`CHECKING`、离线（`离线：购买与恢复需要联网。`）或无购买能力（现有 unavailable 文案）；禁用视觉降阶但保留可读对比；被禁用的 plan 项不进入 radiogroup 焦点序列（当前选中项仍可达）。
- 可访问性：方案列表 `role="radiogroup"`，每卡 `role="radio"` + `aria-checked`；升级区标题语义为 `<h3>`（位于 radiogroup 前）；主按钮可聚焦（focus ring `--focus-ring`）；文字入口语义为 `<button>`。

#### 3.2.1 首购优惠（2026-12-31，iOS 先行）

> 用户口径：现有季度自动续订会员（`keel.membership.quarterly`，正常价 $105.99 / 3 个月）首季 $0.99，首季后按正常价 $105.99 / 3 个月自动续订；不设全局活动窗口（界面不展示倒计时/限时话术；ASC 起止日期必选：开始=配置当天、结束取足够远期，默认建议 2030-12-31，创建后不可编辑只能删除重建，见 ASC 清单）；年度价统一 $359.99；先只做 iOS；各区由商店等价价位点自动换算。机制：Apple 原生 Introductory Offer 挂现有季度商品（**Pay Up Front、1 期、3 个月、$0.99**），不新建独立商品。

**展示门禁（单一派生布尔 `introOfferVisible`）**：

```text
introOfferVisible =
  platform === "ios" && canPurchase && top === "FREE" &&
  !offline && !store.purchaseBlocked && !operation && !checkingRetry &&
  productsFresh === true &&            // 本次进入/回前台强制刷新已成功且非刷新中
  products.quarterly?.displayPrice 非空 &&
  products.quarterly.introOffer 非空 &&
  introOffer.displayPrice 非空 &&
  introOffer.paymentMode === "upfront" &&
  introOffer.periodCount === 1 &&
  introOffer.period.value === 3 && introOffer.period.unit === "month" &&
  introOffer.eligible === true
```

- `introOfferVisible === false`（无资格、撤下、字段缺失、旧壳、加载/刷新失败、离线、受限、非 iOS、非 FREE、`canPurchase=false`）→ 标签、优惠价、`introOfferSub`、按钮价格、披露**全部**回原价 UI；不显示任何「优惠已结束 / 不符合资格」提示。所有优惠 UI 只读这一个布尔，不得出现「标签是优惠价、按钮是原价」的混合态。
- 不硬编码 `$0.99` / `$105.99`；优惠价取 `introOffer.displayPrice`，正常价取 `products.quarterly.displayPrice`。

**契约形状（实现批，`packages/contracts/src/membership.ts`）**：`PurchaseProduct` 增加可选字段，旧壳缺省/`null` 均不报错、不显示优惠：

```ts
introOffer?: {
  displayPrice: string;               // StoreKit 本地化优惠价
  paymentMode: "upfront" | "pay_as_you_go" | "free_trial";
  periodCount: number;
  period: { value: number; unit: "day" | "week" | "month" | "year" };
  eligible: boolean;                  // 本次会话/本次刷新 StoreKit 资格
} | null;
```

- 不复用 `PurchasePeriodUnit`（仅 `quarter | year`，表达不了 StoreKit 优惠周期）；`purchases.rs` 解析容忍缺省/`null` 并补旧 payload 单测；`StoreKitBridge.swift` 编码可选字段。
- 仅接受 `upfront` + `periodCount === 1` + `3 month`（与 ASC 配置锁定一致）；ASC 最终若改 Pay As You Go 需按 `paymentMode`/周期分支文案后再放开。

**刷新与清理（P1，`membershipPurchase.ts`）**：`#products` 现永久缓存且 `membershipProductsView` 只保留 `displayPrice`，必须改：

- 会员页进入、App 回前台时**强制刷新** StoreKit 产品与资格并替换缓存；不复用旧 `#products`。
- 购买/恢复/切换成功或最终失败后、`top` 从 PLUS/PROCESSING 回 FREE 时、`expireIfDue` 到期时、会话/账号重置（登出/换地址/擦除/`#sessionGeneration` 变化）时清空 `#products`（至少清空优惠/资格）并触发下次进入强制刷新。
- 刷新中或刷新失败：`productsFresh = false` → `introOfferVisible = false`（即使旧缓存有值也不显示优惠）；购买/恢复按钮既有禁用逻辑不变。
- 不把资格/优惠写入磁盘或持久存储；`membershipProductsView` / `MembershipProductPrices` 扩展透传 `introOffer`（含 `eligible`）到 `MembershipPage`（检查 `SettingsScreen` 传参路径不丢字段）。

**展示规则（排布与推荐位不变）**：

- 方案顺序保持**年度在上（默认选中、`推荐 / Recommended`）、季度在下**；不默认选季度、不加倒计时/「限时」话术。
- 有资格（`introOfferVisible === true`）：仅季度卡新增 Brass `.plan-tag`「首季 {offerPrice} / First quarter {offerPrice}」；副文案替换为 `introOfferSub(price)`「3 个月 · 首季后 {price} / 3 个月自动续订 / 3 months · Then {price} every 3 months」；右侧显示**裸 `introOffer.displayPrice`**（不套 `priceQuarterly`，避免「US$0.99 / 3 个月」误读）。年度卡与其余状态不变。
- 选中季度且 `introOfferVisible`：主按钮 `订阅 — {offerPrice}`（`subscribeWithPrice(offerPrice)`）；按钮正下方紧跟披露（`introOfferDisclosure`，13px/1.55 `--text-body`，不折叠不截断，不设 `role=status`；主按钮 `aria-describedby` 指向披露 id）；恢复购买在披露之下；**隐藏页脚 `autoRenewNote` 去重**（披露已含续订/取消/当期保留），切回年度或原价态恢复显示。
- 选中年度：季度卡仍显示标签/优惠价/副文案（用户可看到优惠），主按钮与页脚保持原价态。
- 无资格 / 优惠已撤下 / 数据缺失：季度卡、按钮、页脚与现版本逐字一致；无标签、无披露、无残留。
- Paywall、Settings 根页、账号块、PROCESSING、PLUS（含变更卡/管理弹层）、跨端只读、Android、桌面**不改**。

**320px / 200% 布局**：`.plan-card` 允许 `flex-wrap: wrap`；标签可换行独占一行；价格不截断（`white-space: nowrap`），必要时价格列整体换到下一行；披露不折叠、不截断。补 320×568 / 200% 高保真帧与验收。

**首季内升级 / 取消提示（P2，本批不扩 `MembershipStatus`）**：`MembershipStatus` 无优惠字段，不能用 `isEligibleForIntroOffer` 反推当前周期；本批购买前披露已覆盖。若后续采纳：服务端从已验证交易/ASSN 推导 `introOfferActive?: boolean`（仅表示当前计费周期为首季；续订/切换/退款/到期清除）；客户端仅在 `currentPlan === "quarterly"` 且为 true 时在变更卡（可切换态，不追加到待生效卡）追加 `introOfferSwitchNote`、管理弹层追加 `introOfferManageNote`；缺失/false 不显示。

**措辞待沙盒实测**：涉及「首次订阅 / 切换或重订不适用」的绝对表述，需等沙盒实测 annual→quarterly 资格后定稿；当前所有界面与条款统一用准确口径「每个 Apple ID 在同一订阅组仅可享受一次首购优惠，资格以 App Store 确认页为准 / Each Apple ID can use this offer once per subscription group; eligibility is shown on the App Store confirmation sheet」。

**条款双源（实现批，P1）**：`site-keel/terms/index.html` 与 App 内 `packages/ui/src/i18n.ts` 的 `onboarding.docs.terms`（en + zh-Hans）同批逐字更新：① 第一段「the same price is charged for the next period / 按当期价格扣款」改为按方案正常价续订、取消口径统一为至少在当前周期结束前 24 小时取消，整段替换为：en `Sending text messages is free. Receiving messages is never limited. A membership lets you send photos and voice messages, and other non-text types when we make them available. Membership is an auto-renewing subscription: $105.99 per quarter (90 days) or $359.99 per year (365 days). It renews automatically at the end of each period at the plan’s regular price, unless you cancel at least 24 hours before the current period ends. On iOS, purchases are billed through the App Store; on Android, through Google Play. We do not offer purchases on the web or desktop.`；zh `发送文字消息免费，接收消息始终不受限制。会员可发送图片与语音消息，以及我们后续提供的其他非文字类型。会员为自动续订订阅：季度（90 天）$105.99，年度（365 天）$359.99。每个周期结束时自动续订并按该方案的正常价格扣款，除非你在当前周期结束前至少 24 小时取消。iOS 购买通过 App Store 结算，Android 通过 Google Play 结算；网页与桌面端不提供购买入口。`（两源逐字一致）；② 新增首购优惠段（准确口径）：en `Introductory offers: we may from time to time offer a discounted first period for a plan — for example, $0.99 for the first quarter (3 months) of the Quarterly plan on iOS. Each Apple ID can use this offer once per subscription group; eligibility is shown on the store subscription sheet before you confirm. When the discounted period ends, the subscription renews automatically at the plan’s regular price shown at checkout (currently $105.99 per quarter) unless you cancel at least 24 hours before the current period ends. The price and eligibility shown on the store subscription sheet before you confirm prevail.`；zh `首购优惠：我们可能不时提供某个方案的折扣首期——例如 iOS 上季度方案的首季（3 个月）$0.99。每个 Apple ID 在同一订阅组仅可享受一次首购优惠；是否符合资格以你在确认前商店订阅确认页显示为准。折扣期结束后，订阅将按结账页面所示的正常价格自动续订（当前为每季度 $105.99），除非你在当前周期结束前至少 24 小时取消。价格与资格以你在确认前商店订阅确认页显示为准。`；③ 生效日期更新；开发期 `TERMS_VERSION` 保持 1，发布前再升 2；④ 年价统一 `$359.99`（本批已改 `site-keel/terms`、`requirements.md`、`brand.md`；App 内 Terms 随实现批同步）。

### 3.3 购买中（系统订阅页往返）

- 点击订阅后进入 `PURCHASING`（`top === "PROCESSING"` 轻量态）：hero 显示 `PROCESSING` 徽标 + 中性标题「会员状态 / Membership status」+ 状态文字「处理中… / Processing…」，不显示金色「Plus 会员」/ 权益说明；sync card 显示「正在购买… / Purchasing…」；无方案卡、无订阅/恢复/管理按钮（与现行 `membershipTopState` / `MembershipPage` 行为一致）。系统订阅确认页由 StoreKit 弹出（本稿不仿绘）。
- 取消系统页：**静默**回 FREE（v4 中性 FREE hero）；无 toast、无错误、无状态写入。
- 支付失败：回 FREE，方案列表上方显示 `role="alert"` 轻提示「购买未完成，请重试。」；主按钮仍可点击重试；不进入确认中、不提交服务端。
- 成功返回：进入 §3.4 `CONFIRMING`。

### 3.4 确认中（FREE 层轻量同步态）

```text
┌────────────────────────────────┐
│ Membership / 会员          [back]│
├────────────────────────────────┤
│ ┌────────────────────────────┐ │
│ │ [PROCESSING]  处理中…      │ │  ← Signal 描边 + 淡底（v4）
│ │ 会员状态                   │ │  ← 中性标题；不显示 Plus 会员/权益说明
│ └────────────────────────────┘ │
│ ┌────────────────────────────┐ │
│ │            ◌               │ │  ← 轻量同步环
│ │  会员开通成功，正在同步权益… │ │  ← 15px/650 居中
│ │ 正在确认，将自动更新，无需  │ │
│ │ 重复购买。                 │ │
│ │  · App Store 已确认付款    │ │
│ │  · 正在同步会员权益        │ │
│ │  · 完成后自动显示会员页     │ │
│ │ 可以离开此页，同步会在后台继续。│
│ └────────────────────────────┘ │
│ 自动续订说明… / 条款 · 隐私政策  │
└────────────────────────────────┘
```

- **无方案卡、无订阅按钮、无恢复/管理按钮**；不可再次点击下单。仅用于 `entitlement=FREE` 的购买/恢复确认；PLUS 切换见 §3.6（保留当前订阅卡）。
- **v4 hero**：FREE 层所有操作（PURCHASING / AWAITING_APPROVAL / CONFIRMING / RESTORING / 恢复待确认）的 hero 统一为 `PROCESSING` 徽标 + 中性标题「会员状态 / Membership status」+ 状态「处理中…」，不显示 `lede` 与金色 Plus 身份；具体进度（含「正在购买…」「正在恢复…」）由 sync card 承担。
- 文案（主 PM v3）：
  - 主标题：`会员开通成功，正在同步权益…` / `Membership activated. Syncing your access…`
  - 副文案：`正在确认，将自动更新，无需重复购买。` / `Confirming automatically. No need to purchase again.`
  - 离开提示：`可以离开此页，同步会在后台继续。` / `You can leave this page; syncing continues in the background.`
  - 恢复待确认：`已开始恢复购买，确认将自动重试。` / `Restore started. Confirmation will retry automatically.`
- 行为与编排要求（响应 Vera P1-2/P1-3/P2-5）：
  - **提交重试**：503/网络/超时/429 自动退避重试；节奏由总架构师统一。注意服务端 503 `appstore_unavailable` 当前返回 `Retry-After: 60`，若采纳需将 `retryAfterMs` 持久化到 pending store 并同步 shell 常量与测试；若不采纳须由架构师/服务端明确决策，本稿不写死 2s/30s 数字。429 `RATE_LIMITED` 同样可重试并遵循 `retryAfterMs`，不显示失败。
  - **确认轮询**：StoreKit verified 进入 `CONFIRMING` 时**立即**启动 `GET /v1/membership` 轮询（不等待 POST 返回或超时）；直接调用 `membershipStatus()`，成功才 `store.apply`，轮询失败不计入普通刷新 60s/300s backoff；独立退避与 in-flight，与普通刷新共享单飞去重；应用后台/锁屏/网络门关闭时暂停，回前台/解锁/网络门打开恢复并立即补一次；账号切换/登出/擦除/epoch 变化立即停止并丢弃响应。
  - **持久与重启（HF-05 阻塞项，owner + 落点见 §9.2-A）**：shell 已有 `pending-membership.json` 持久重放，但 UI 目前无接口读取。**实现前必须定稿**：shell 暴露只读 pending 查询（`productId`、`startedAt`、`fromEntitlement`、`retryAfterMs`，不删除记录），`PurchaseAdapter`/`packages/contracts` 增加适配方法；或 verified 时写按地址持久 UI 标记。**首屏先 hydrate pending，再决定渲染**：pending 存在且 GET 未 active → `CONFIRMING`，不得先闪 FREE 并允许再买；GET active → PLUS 并清挂起。清理口径与 shell 对齐（仅擦除/自毁清理；登出不得丢失已扣款未提交交易，具体安全归属由总架构师定稿）；网络门打开必须触发 shell `request_replay`（当前仅 emit）。
  - **杀进程/冷启动**：直接显示真实状态（GET active → PLUS；pending 未完成 → 确认中继续重试）；无重复交易。

### 3.5 PLUS 页

```text
┌────────────────────────────────┐
│ Membership / 会员          [back]│
├────────────────────────────────┤
│ ✓ 欢迎成为 Keel 会员            │  ← 首次开通一次性成功横幅（恢复成功时「会员已恢复。」）
│ ┌────────────────────────────┐ │
│ │ [PLUS]          会员已生效  │ │  ← Brass 身份标识
│ │ Plus 会员                  │ │
│ │ 权益说明…                   │ │
│ └────────────────────────────┘ │
│ ┌────────────────────────────┐ │  ← 当前订阅卡：Brass 描边 + 淡底
│ │ 当前订阅      ● 自动续订中  │ │
│ │ 年度订阅            12 个月 │ │
│ │ ─────────────────────────  │ │
│ │ 会员有效期至                │ │
│ │ 2027-12-20 10:03（UTC+8）  │ │  ← 15px/700 tabular-nums
│ │ 还剩 365 天（辅助）         │ │
│ │ [       管理订阅          ] │ │  ← secondary
│ └────────────────────────────┘ │
│ ┌────────────────────────────┐ │  ← 唯一变更卡（年度→季度示例）
│ │ 变更方案       [切换到季度] │ │
│ │ [ 切换到季度订阅 — US$105.99 ]│ │  ← 唯一变更入口
│ │ 按 App Store 订阅组规则…     │ │
│ └────────────────────────────┘ │
│ 自动续订说明… / 条款 · 隐私政策  │
└────────────────────────────────┘
```

- **v4 hero**：PLUS 是唯一使用 Brass hero 的权益状态——`PLUS` 徽标 +「会员已生效 / Membership active」（或恢复/切换上下文提示）+ 金色「Plus 会员 / Plus membership」+ 既有 `lede`；跨端只读（当前宿主不可管理）保持同样的金色 PLUS 活跃 hero、当前订阅卡与渠道说明，不显示 FREE hero/升级标题/方案/订阅/恢复/管理/切换。
- 当前方案：来自服务端 `MembershipStatus.tier`（`annual` / `quarterly`）；名称「年度订阅 / Annual」「季度订阅 / Quarterly」，副值「12 个月 / 12 months」「3 个月 / 3 months」。
- 自动续订状态（取决于服务端字段；**未知时不虚构状态**，响应 Vera P1-2）：
  1. `autoRenew: true` → Signal 圆点 +「自动续订中 / Auto-renewing」。
  2. `autoRenew: false` → 中性圆点 +「已取消自动续订 / Auto-renew off」；仍显示「会员有效期至 <具体时间>」；不提供站内重新开启按钮；管理弹层文案改为「自动续订已关闭；如需重新开启，请在 App Store 中管理。」/「Auto-renew is off. Re-enable it in the App Store.」。
  3. 字段未知/未返回（一期回退）→ **不显示任何续订状态 pill**（当前订阅卡只保留「当前订阅」标签 + 方案 + 具体到期时间），底部使用通用说明「续订与取消由 App Store 管理 / Renewal and cancellation are managed by the App Store.」；**不得**显示「到期后自动续订 / Renews after expiry」，避免用户已在 App Store 关闭续订时被误导。
- 到期时间：`YYYY-MM-DD HH:mm`（本地时区）+ 时区标注 `（UTC+8）` / `(UTC+8)`；英文保持数字格式 `2027-12-20 10:03 (UTC+8)`，与 v3 §4 一致。所有入口共用同一格式化 helper（按设备本地时区；en/zh 相同数字格式；测试固定时区断言）：
  - 会员页当前订阅卡 / 管理弹层：完整输出 `YYYY-MM-DD HH:mm（UTC+8）` / `YYYY-MM-DD HH:mm (UTC+8)`；
  - 设置根页值 / 账号块：同一 helper 输出 `会员有效期至 2027-12-20 10:03` / `Member until 2027-12-20 10:03`（**保留日期+时分，省略时区标注**）；HF-12 断言各入口的日期时间一致（时区标注按入口规则）。
- 辅助相对时长（具体日期时间为主，以下为辅助规则，响应 Vera P3-1）：
  - 先 `totalMin = Math.max(0, Math.ceil(ms / 60000))`（四舍五入到分钟）；`totalMin >= 1440`：`days = floor(totalMin/1440)`；若 `days === 1` 且余小时 >0，显示 `1 天 H 小时` / `1 day H hr`，其余显示 `N 天` / `N days`（如 365 天）；
  - `totalMin >= 60` 且 `<1440`：`H hr`（余分钟为 0）或 `H hr M min` / `还剩 H 小时（M 分钟）`；59m59s → 进位后 `1 hr`，不出现 `60 min`；
  - `totalMin < 60`：`M min` / `还剩 M 分钟`（最小 1）；
  - `ms <= 0` 不显示并切 FREE；D50 沙盒夹具：`until=2026-12-20T11:03:05Z` 在 UTC+8 输出 `2026-12-20 19:03（UTC+8）` + `还剩 59 分钟`（测试固定夹具按 UTC/UTC+8/UTC+5:30/DST 覆盖）；不再出现「还剩 1 天 / 会员将在 1 天后到期」。
- **PLUS 页不出现**：订阅按钮、方案选择卡、同档切换、恢复到同档、恢复购买、站内取消/降级/重新开启。操作是「管理订阅」+ 唯一「变更方案」卡（§3.6）；`tier` 未知时不显示变更卡，只显示管理订阅 + 说明。
- 一次性成功横幅：首次服务端确认后显示「欢迎成为 Keel 会员 / Welcome to Keel Plus」；恢复确认显示「会员已恢复。 / Membership restored.」；同一次会话/状态不重复弹出，离开页面后不再显示；`role="status"` 播报；4 秒淡出或随页面离开（遵守 reduced-motion）。
- 设置根页/账号块/付费墙同步：PLUS 根页值显示 `会员有效期至 2027-12-20 10:03`（同一 helper）；账号块 `PLUS` + 日期时间；PROCESSING（仅 FREE 层）显示「处理中… / Processing…」；**PLUS 切换/待批准期间根页/账号块保持 PLUS + 当前到期，不显示处理中**；付费墙见 §3.9。

### 3.6 变更方案（季度 ↔ 年度双向）与待生效

#### 3.6.1 正常变更卡

- 位置：当前订阅卡下方，唯一 `.change-card`；标题「变更方案 / Change plan」；tag「切换到年度 / To Annual」或「切换到季度 / To Quarterly」；主按钮：
  - 季度：**`切换到年度订阅 — US$359.99` / `Switch to annual — US$359.99`**（价格取年度产品 `displayPrice`）
  - 年度：**`切换到季度订阅 — US$105.99` / `Switch to quarterly — US$105.99`**（价格取季度产品 `displayPrice`）
- 规则说明固定紧随按钮：
  - zh：**按 Apple 订阅组规则：升级即时生效并按比例结算；降级在当前周期结束后生效；立即或到期后生效以 ASC 订阅组等级与 App Store 确认页为准。**
  - en：**Per Apple subscription group rules: upgrades take effect immediately with proration; downgrades apply at the end of the current period. Immediate vs. end-of-period timing follows the ASC subscription group levels and App Store confirmation.**
- 同屏只有这一个订阅类按钮；无「订阅」按钮、无当前档可点项、无恢复购买；不预设哪个方向是升级/降级（以 ASC 配置与 Apple 返回为准）。
- 点击后：系统订阅页 → 返回 `purchased` → **保持 PLUS 当前方案卡** + 叠加处理中说明：
  - 徽标 `PLUS`、标题旁「正在变更方案 / Changing plan」；当前订阅卡（旧方案、到期时间、`管理订阅` 可用）；下方轻量同步卡：
    - 标题 `正在切换到年度订阅，正在同步权益…` / `Switching to Annual. Syncing your access…`（目标档对应替换）；
    - 副文案 `App Store 已确认方案变更，会员权益将自动更新，无需重复操作。` / `The App Store confirmed the plan change. Your membership updates automatically — no need to act again.`
    - 离开提示 `可以离开此页，同步会在后台继续。` / `You can leave this page; syncing continues in the background.`
  - 方案变更卡隐藏；禁止再次购买/切换/恢复；管理订阅保留。
  - 若操作是 Ask to Buy 待批准：保留 PLUS 当前卡 + 待批准说明，禁用冲突操作；见 §3.9 生命周期。
- 取消系统页 / 支付失败 / 最终校验失败：回到原方案 PLUS + 错误（如有），不得降为 FREE。
- 立即生效：服务端 `tier` 变目标档后自动显示新方案/新到期时间；若在返回前服务端已 active 为新档，直接显示新卡。

#### 3.6.2 降级/延后生效（服务端 `pendingProductId`）

```text
当前订阅卡（年度订阅 · 到期 2027-12-20 10:03（UTC+8））
┌────────────────────────────────┐
│ 已请求变更方案             [待生效]│
│ 当前年度订阅到期后（2027-12-20 10:03│
│ （UTC+8））将切换为季度订阅。      │
│ 期间保持年度权益；如需更改或取消，  │
│ 请在 App Store 中管理。          │
│ 无需再次操作，到期后自动生效。     │
└────────────────────────────────┘
```

- 触发：StoreKit 切换交易完成，但 Apple 按订阅组规则延后到当前周期结束生效，服务端 `tier` 仍未变化；服务端 `MembershipStatus.pendingProductId` 返回目标商品（只读，映射到目标方案且与当前方案不同才显示；`autoRenew=false` 时服务端省略该字段）。
- 展示：当前订阅卡保持旧方案（权益不变、管理订阅可用）；变更卡结构保留「已请求变更方案 / Plan change requested」标题 +「待生效 / Pending」徽标 + 正文：
  - 模板（支持双向，响应 Vera P2-4）：`当前{oldPlan}到期后（<具体到期日期时间>）将切换为{newPlan}。期间保持{oldPlan}权益；如需更改或取消，请在 App Store 中管理。` / `After the current {oldPlan} term ends (<datetime>), your plan switches to {newPlan}. {oldPlan} access stays active until then; manage or cancel in the App Store.`
  - 年度→季度示例：`当前年度订阅到期后（2027-12-20 10:03（UTC+8））将切换为季度订阅。…` / `After the current Annual term ends (2027-12-20 10:03 (UTC+8)), your plan switches to Quarterly. …`
  - 季度→年度示例（若 ASC 延后生效）：`当前季度订阅到期后（2027-03-20 10:03（UTC+8））将切换为年度订阅。…` / `After the current Quarterly term ends (2027-03-20 10:03 (UTC+8)), your plan switches to Annual. …`
  - **底部改为纯提示行（2026-12-25 用户确认，取代原禁用按钮「切换待生效 / Change pending」）**：`<p className="change-hint">{t.pendingPlanChangeHint}</p>`，文案 `无需再次操作，到期后自动生效。` / `No further action needed — applies automatically when the current term ends.`；不是按钮、不进入 tab 序、无 `type="button"`/`disabled`/`role="button"`/`aria-disabled`/`tabIndex`/`onClick`。
    - DOM/语义：保留 `.change-card`、`.change-card-head`（标题 `planChangeRequested` + `.change-tag.pending` `pendingLabel`）与 `p.change-text`（`pendingPlanChangeText`）不变，仅末尾底栏由 `<button className="secondary" type="button" disabled>` 替换为 `<p className="change-hint">`。普通静态段落，**不使用** `role="status"` / `aria-live`（提示常驻且不动态更新，随卡片 DOM 顺序被读屏自然朗读；避免进入页面重复播报或暗示动态状态）。无图标（避免被读成 Toast/徽标/按钮；状态已由标题与 Pending 徽标承担）。
    - 样式：`.change-hint { margin: 0; font-size: 12px; line-height: 1.5; font-weight: 500; color: var(--text-muted); }`；无 border / background / border-radius / padding / min-height，不设 44–48px 触控高度，无 hover/active/focus-visible 反馈与 `cursor: pointer`。`.change-card` 既有 `gap: 8px` 即提供垂直间距；不新增 margin。`--text-muted` 对比度：深色 `rgba(233,244,242,.58)` on `--surface` ≈ 5.87:1，浅色 `#52616b` on `#ffffff` ≈ 6.40:1（均 ≥ 4.5:1 AA）。
    - 实现注意（供共享 UI 同步，不改本稿范围）：移除 `.change-card > button` 的 `min-height: 44px` 与 Android 48px override 中该选择器（普通变更卡主按钮自身 padding 高度已 ≥50px，不受影响）；新增 `.change-hint`；i18n 退役 `pendingPlanChangeButton`、新增 `pendingPlanChangeHint`（en + zh-Hans）；同步 `membershipPresentation` / `membershipState` / `membershipFlows` 相关断言。
    - 文案理由：原「切换待生效 / Change pending」带动作/命令语气（英文为祈使短语），即使去掉按钮样式仍易被读成可点操作；新句明确「无需操作 + 到期自动生效」，与正文（具体日期、App Store 管理）互补且不重复，符合用户「以不同颜色字体表示这是提示，不是按钮」的要求。
- 生效：到期续订后服务端 `tier` 变目标档、`pendingProductId` 消失，当前订阅卡自动更新为新方案与新到期时间。
- 数据源与生命周期（2026-12-25 实现同步）：待生效仅由服务端只读 `MembershipStatus.pendingProductId` 驱动（源自 App Store 续订元数据，映射到目标方案且与当前方案不同才显示；**不写本地 fallback marker、无本地 TTL、不依赖重启保留**）。服务端不再返回 `pendingProductId`（到期续订后 `tier` 达目标、会员失效/到期、`autoRenew=false`、切回当前方案或账号切换后重查）或 `tier` 已变目标档时，卡片自动消失/更新为当前方案卡；冷启动/回前台以 GET 权威状态为准。旧版本遗留的 `keel.membership.pendingPlanChange:*` 本地键不再被读取或信任，仅按地址尽力清理，不阻断购买/切换；实际生效方向与时间以服务端/App Store 为准。
- 若 Apple 实际对季度→年度也延后生效，则季度页同样进入此待生效态（当前季度，待生效年度）；若年度→季度立即生效，则直接更新为季度当前方案。两种方向一视同仁。

### 3.7 管理订阅弹层

- 从 PLUS 页「管理订阅」打开，遮罩 `--scrim`，弹层 `--dialog-bg`、圆角 16、最大宽 320；`role="dialog" aria-modal="true"`，焦点圈闭，系统返回先关弹层；关闭后焦点归还触发元素。
- 内容：
  - 标题「管理订阅 / Manage subscription」
  - 当前方案：「年度订阅 · 12 个月 / Annual · 12 months」或季度
  - 有效期：「会员有效期至 2027-12-20 10:03（UTC+8）」
  - 说明（默认/`autoRenew` 未知或 true）：「除非取消，否则 Keel Plus 会自动续订。更改方案与取消由 App Store 处理；当前已付费周期内仍可继续使用。」
  - 说明变体（`autoRenew: false`，响应 Vera P2-3）：「自动续订已关闭；如需重新开启，请在 App Store 中管理。更改方案与取消由 App Store 处理；当前已付费周期内仍可继续使用。」/「Auto-renew is off. Re-enable it in the App Store. Plan changes and cancellation are handled by the App Store; access continues until the end of the current paid period.」
  - 主按钮「在 App Store 中管理 / Manage in App Store」（调用系统管理订阅页，关闭弹层）
  - 次按钮「关闭 / Close」
- 不提供站内取消/降级/重新开启；PLUS 切换操作中管理订阅仍可打开（不阻止查看/跳系统管理），但禁止新变更/购买/恢复。

### 3.8 恢复购买状态

| 状态 | 页面 | 文案/布局 | 说明 |
|---|---|---|---|
| 入口 | FREE | v4 中性 FREE hero（免费版 + 尚未订阅 Plus + `freeLede`）；文字按钮「恢复购买 / Restore purchases」+ 小字「通过 App Store 验证你的 Apple 账户 / Verified by the App Store with your Apple ID」 | 仅 FREE 显示 |
| 认证/同步中 | PROCESSING 轻量态 | `PROCESSING` 徽标 + 中性标题「会员状态」+ 状态「处理中…」；sync card 标题「正在恢复… / Restoring…」+ 副文案「恢复购买使用你的 Apple 账户。App Store 可能会要求登录或验证（密码、面容 ID 或触控 ID）；Keel 不会看到你的密码。」/「Restore purchases uses your Apple ID. The App Store may ask you to sign in or authenticate (password, Face ID, or Touch ID). Keel never sees your password.」；无方案卡/CTA | iOS 系统弹出密码/认证框，本稿不仿绘、不截图；单飞锁防重复 |
| 取消系统认证 | FREE | 原样恢复 v4 中性 FREE hero，无提示、无报错、无状态变化 | 可再次点恢复 |
| 成功 | PLUS | 成功横幅「会员已恢复。 / Membership restored.」+ 当前订阅卡/到期/管理订阅 | 服务端确认后自动切 PLUS，根页/账号块/付费墙同步；幂等不重复授予 |
| 已生效（竞态无新交易） | PLUS | 保持 PLUS + 中性提示「会员已生效。 / Membership active.」 | 服务端已 active 且恢复未找到新交易时，不显示「没有可恢复的购买」 |
| 无可恢复 | FREE | v4 中性 FREE hero + 页内中性提示「没有可恢复的购买。 / No purchases to restore.」 | 不进入 PLUS，不新增交易 |
| 503/超时/429/待确认 | PROCESSING | 同步卡「已开始恢复购买，确认将自动重试。 / Restore started. Confirmation will retry automatically.」+ 副文案「恢复确认后将自动显示会员页，无需再次点击恢复或重新购买。」/「Once confirmed, the active membership page opens automatically — no need to restore or purchase again.」 | 后台重试 + 轮询（429 遵循 `retryAfterMs`）；服务端 active 自动 PLUS +「会员已恢复。」；期间不显示购买/方案/恢复按钮 |
| 失败/409 | FREE | v4 中性 FREE hero + 页内错误：离线/网络/App Store 不可用/账号冲突/通用失败（见 §4） | 可重试恢复或订阅；409 不授予、停止重试该交易 |

### 3.9 异常、失败、到期、撤销与边界

| 场景 | 页面与状态 | 文案（en / zh） | 行为 |
|---|---|---|---|
| 取消系统购买页 | FREE 原状态，静默 | 无提示（无 toast、无 error） | 不提交服务端、不改状态 |
| 支付失败 | FREE + 页内错误（方案上方） | `Purchase didn’t complete. Please try again.` /「购买未完成，请重试。」 | 不进入 PROCESSING；主按钮可重试 |
| 切换中取消/支付失败/最终失败 | PLUS 原方案 + 错误（如有） | 支付失败同上；最终失败用对应错误 | 回到原方案 PLUS，保留管理订阅；不得变 FREE |
| Ask to Buy 待批准 | FREE → PROCESSING 轻量态；PLUS 切换 → PLUS 当前卡 + 待批准说明 | `Purchase pending approval` /「购买正在等待批准」+ `Membership updates automatically after the App Store approves it — no need to purchase again.` /「App Store 批准后会员会自动更新，无需再次购买。」；文字入口「关闭提示 / Dismiss」+ 说明「关闭不会取消批准请求；如之后批准，会员仍会自动开通。等待期间请勿重复购买。」 | 见下方生命周期 |
| 待批准结束/超时 | FREE 或原方案 PLUS + 中性提示 | `The pending request wasn’t approved. You weren’t charged; you can subscribe again.` /「待批准请求未完成，未扣款，可重新订阅。」（PLUS 切换场景去掉「可重新订阅」或显示「待批准请求未完成，未扣款。」） | 无扣费、无服务端交易 |
| 关闭/TTL 后旧 pending 才批准（响应 Vera P2-6） | 以服务端权威状态为准 | 按「当前方案/到期」展示 | 若用户此前已重新订阅，旧请求随后批准并由 `Transaction.updates` 到达时：提交交易幂等（同一 `appAccountToken`/交易号），服务端按交易/地址规则幂等合并，**不重复授予、不重复展示双订阅**；UI 只以 `GET /v1/membership` 返回的 `tier/until` 重新渲染；如 Apple 侧出现两条订阅/重复扣费，提示用户可在 App Store 管理订阅中取消/申请退款（不提供站内退款按钮）。HF-37 覆盖 |
| 提交 503/超时/离线/429 | FREE 层 CONFIRMING（PROCESSING） | 见 §3.4 正向等待文案 | 后台退避重试 + 轮询 GET，不显示失败；服务端 active 自动 PLUS；429 遵循 `retryAfterMs`，不显示失败 |
| 最终校验失败 400 | 回到发起前状态 + 错误 | `Purchase validation failed. Subscribe again or restore purchases.` /「交易校验失败，请重新订阅或恢复购买。」（或现有通用失败文案，实现键名评审确认） | 停止重试该交易；允许重新订阅/恢复；刷新服务端权威状态 |
| 账号冲突 409 | 回到发起前状态 + 错误 | `This subscription is linked to another account. Sign in with that account or restore purchases.` /「该订阅已绑定其他账号，请用原账号登录或恢复购买。」 | 不进入 PLUS；停止重试；恢复链接可用 |
| 读取失败（无缓存） | CHECKING 失败态 | `Couldn’t check membership status. Check your connection and try again.` /「无法检查会员状态，请检查网络后重试。」+ `Try again / 重试` | 不显示 FREE/方案/订阅；重试 |
| 读取失败（有缓存） | 保留上次已知状态 | 轻提示离线/网络错误，不清空为 FREE | 下次刷新恢复 |
| 到期 / 退款 / 撤销 | FREE + 中性提示 | `Your membership has ended. You can subscribe again.` /「会员已到期，可重新订阅。」 | 下一次刷新或到期定时器自动切 FREE；消息/媒体保留；无红色错误、无推送 |
| 重复点击/并发 | 控件禁用 + 单飞锁 | 无提示 | 只产生一次 StoreKit/服务端请求；操作期间不可再下单/切换/恢复 |
| 杀进程/冷启动 | 直接显示真实状态 | active → PLUS；pending 未完成 → 确认中 | 从 shell pending store hydrate + 重放 + 权威刷新，无重复扣费/交易 |
| 离线 | 保留当前权益状态 | `离线：购买与恢复需要联网。` / `Offline — purchases and Restore need a connection.` | 购买/恢复禁用；网络恢复触发 pending 重放与刷新 |
| 会话内会员门槛弹窗（2026-12-21 方案 A 定稿） | 弹窗不承载交易：iOS FREE 显示说明 +「查看会员方案」/「暂不」；Android/桌面 FREE 显示说明 + 平台说明 +「关闭」；CHECKING/PROCESSING/PLUS 只读 | 不显示价格/订阅/恢复/条款；不加载商品 | iOS CTA：关闭弹窗 → 设置 Tab 会员页；Android/桌面仅关闭；只读态「查看会员状态」→ 会员页；后台状态继续 | 不在弹窗内下单/恢复；仅打开时非 PLUS、期间变 PLUS 自动关闭；打开时已 PLUS 保持只读；返回/切 Tab 语义见下 |

**会话内会员门槛弹窗（2026-12-21 方案 A，主 PM 审阅通过；覆盖旧「付费墙直购/恢复」口径）**

> 详见 [membership-paywall-review-20261221.md](membership-paywall-review-20261221.md) 与高保真 [membership-paywall-hifi-20261221.html](membership-paywall-hifi-20261221.html)。

- **触发与定位**：会话内媒体门槛（本地 `gateMediaSend` 或服务端 403 `membership_required`）；弹窗只解释门槛与导航，不调用购买/恢复、不加载 StoreKit 商品、不显示价格、条款/隐私。
- **iOS FREE（`canViewPlans=true`）**：标题 `paywallTitle`「需要 Plus 会员 / Plus membership required」+ 正文 `paywallBody`「接收消息和发送文字永远免费。发送图片或语音消息需要 Plus 会员。」+ 引导小字 `paywallRedirectNote`「可在会员页选择方案或恢复购买。」；主按钮 `paywallViewPlans`「查看会员方案」→ 关闭弹窗 → 切设置 Tab 并打开会员页；次按钮 `paywallNotNow`「暂不」。
- **Android / 桌面 / Web FREE**：同一说明弹窗与标题/正文 + 既有 `androidNote` / `desktopNote` + 单一「关闭 / Close」；不显示购买 CTA、恢复、价格或跳会员页；旧 `membersOnlyTitle/Body` inline notice 退役，`chat.membersOnlyShort` 保留用于 composer 锁标记/短 toast；未来 Play Billing 接入通过 `canViewPlans` 自动启用同一主 CTA。
- **CHECKING / CHECK_FAILED**：保留只读状态（失败提供 `checkingRetry`）+「暂不」；**PROCESSING / PLUS**：保留只读提示 + 主「查看会员状态 / View membership status」→ 会员页 + 次「暂不」。
- **自动关闭**：仅当打开时状态不是 PLUS、打开期间权威状态变为 PLUS 时自动关闭；打开时已是 PLUS 不自动关闭，保持只读状态页。
- **导航与返回**：复用 `AppTabs` → `SettingsScreen` 的 `membershipEntry` token 桥接；不 pop Chats 栈、不 bump `settingsKey`；会员页返回箭头/系统返回回设置根页；切「聊天」Tab 回原会话（草稿、滚动、消息状态保留）；同一会话可重复触发进入。
- **实现必须落实（架构师复核 A–F，详见评审稿 §3.5 / §3.9）**：CTA 路径跳过 opener 焦点恢复，由 `SettingsScreen` 把焦点移到会员页标题/返回或页面容器；仅「暂不」/遮罩/Esc/系统返回恢复原触发按钮。`openTab` 无条件清 `membershipEntry`（含重复点 Settings 导致 `settingsKey` 重挂载前）、`openShareAddress` 同步清 `membershipEntry`、与 `accountEntry` 互斥；`SettingsScreen` 记录已消费 token 防重挂载重放，新 token 递增可重复进入。打开时捕获初始是否已 PLUS：已 PLUS 不自动关闭，非 PLUS（含 CHECKING/CHECK_FAILED/PROCESSING/FREE）后变 PLUS 才自动关闭；FREE CTA 仅 `canViewPlans && onOpenMembership`，PROCESSING/PLUS「查看会员状态」只需 `onOpenMembership`（不被 `canViewPlans` 误挡）。弹窗不调用 `purchase`/`restore`/`loadProducts`/`productsView`；移除 `paywallRestore` 与 `chat.membersOnlyTitle/Body`，保留 `membersOnlyShort`；`membershipI18n.ts`/`membership.css`/相关 tests 的 0.3.47 未提交改动保留，改动后全量 UI 测试 + bob/Rhea 复核。

**Ask to Buy 生命周期（响应 Vera P1-4）**：
- 标记按地址持久化：`awaitingApproval { productId, targetPlan?, fromEntitlement, startedAt }`；启动/回前台 hydrate（FREE→PROCESSING 等待批准；PLUS→PLUS 卡 + 待批准说明）。
- StoreKit 没有拒绝回调，`GET` inactive 无法区分「仍待批准」与「已拒绝」；因此「查询状态/回前台/GET inactive」**保持等待批准**，不擅自回 FREE 放开再次购买。
- 结束条件仅限：① `Transaction.updates`/pending drain 得到批准交易并提交确认 → PLUS；② 服务端 `GET` active → PLUS；③ 用户点「关闭提示」（需提示不会取消请求、等待期间勿重复购买）；④ 账号切换/擦除；⑤ TTL 7 天到期（到期/关闭后显示待批准未完成中性文案，释放购买入口）。TTL 建议值可在实现评审时与总架构师微调并配置。

---

## 4. 文案表（en / zh-Hans）

> 新增/调整文案以实现阶段 `membershipI18n.ts` 键为准；本表与原型 HTML 使用同一份文本。价格一律由 `displayPrice` 注入，不写死在文案或逻辑中；徽标 `FREE / PLUS / PROCESSING / CHECKING` 中英文一致。**v4 新增键：`freeStatus`、`freeTitle`、`freeLede`、`statusTitle`、`upgradeHeading`（共 5 个，en 与 zh-Hans 同批）；`plusTitle` / `lede` 仅用于 PLUS 生效态。**
> **2026-12-21 会话内会员门槛弹窗方案 A 文案调整**：改值 `paywallTitle` / `paywallBody`；新增 `paywallViewPlans` / `paywallViewStatus` / `paywallRedirectNote`；移除 `paywallRestore` 与 `chat.membersOnlyTitle/Body`；复用 `paywallNotNow` / `androidNote` / `desktopNote`；保留 `chat.membersOnlyShort`。弹窗内不再显示价格、订阅、恢复购买或自动续订长条款。
> **2026-12-31 首购优惠（v5）新增键**：`introOfferTag`、`introOfferSub`、`introOfferDisclosure`（en + zh-Hans 同批，实现批落 `membershipI18n.ts`）；可选 P2（本批不显示）：`introOfferSwitchNote`、`introOfferManageNote`。绝对表述（首次订阅 / 切换或重订不适用）待沙盒实测 annual→quarterly 资格后定稿，当前统一用准确口径（见 §3.2.1）。

| 场景/键 | English | 简体中文 |
|---|---|---|
| 页标题 | Membership | 会员 |
| 主标题（`plusTitle`；仅 PLUS 生效态/跨端只读） | Plus membership | Plus 会员 |
| 权益说明（`lede`；仅 PLUS 生效态/跨端只读） | Send photos and voice messages. Receiving is always free. Membership follows this address. | 可发送图片与语音消息。接收永远免费。会员跟随此地址。 |
| FREE 状态文字（新键 `freeStatus`） | Not subscribed to Plus | 尚未订阅 Plus |
| FREE 标题（新键 `freeTitle`；中性 `--text`） | Free plan | 免费版 |
| FREE 说明（新键 `freeLede`） | Receiving messages is always free. Subscribe to Plus to send photos and voice messages. | 接收消息永远免费。订阅 Plus 后可发送图片和语音消息。 |
| 中性状态标题（新键 `statusTitle`；CHECKING / CHECK_FAILED / PROCESSING） | Membership status | 会员状态 |
| 升级区标题（新键 `upgradeHeading`；仅 iOS FREE 方案区上方） | Upgrade to Plus | 升级到 Plus |
| 首季优惠标签（新键 `introOfferTag(offerPrice)`；仅 `introOfferVisible`） | First quarter {offerPrice} | 首季 {offerPrice} |
| 首季优惠季度副文案（新键 `introOfferSub(price)`；替换 `planQuarterlySub`） | 3 months · Then {price} every 3 months | 3 个月 · 首季后 {price} / 3 个月自动续订 |
| 首季优惠披露（新键 `introOfferDisclosure(offerPrice, price)`；选中季度时按钮下方 13px `--text-body`，`aria-describedby` 关联） | Introductory offer: {offerPrice} for your first quarter, then {price} every 3 months. Each Apple ID can use this offer once per subscription group; eligibility is shown on the App Store confirmation sheet. Payment is charged to your Apple ID at confirmation. Auto-renews unless cancelled at least 24 hours before the period ends; manage or cancel in your App Store settings. Cancelling keeps access until the end of the current paid period. | 首购优惠：首季 {offerPrice}，之后每 3 个月 {price}。每个 Apple ID 在同一订阅组仅可享受一次首购优惠，资格以 App Store 确认页为准。确认购买时向你的 Apple ID 扣款。除非至少在当前周期结束前 24 小时取消，否则自动续订；可在 App Store 账户设置中管理或取消。取消后当前已付费周期内仍可继续使用。 |
| 首季内升级提示（P2 可选 `introOfferSwitchNote`，本批不显示；待沙盒实测 annual→quarterly 资格后定稿，当前不判断年度资格） | The first-quarter offer is limited to one use per Apple ID in this subscription group. Switching to Annual is charged at the regular Annual price; timing follows the App Store confirmation. | 首季优惠每个 Apple ID 在同一订阅组仅可使用一次。切换到年度订阅后按年度正常价计费；生效时间以 App Store 确认页为准。 |
| 首季内管理提示（P2 可选 `introOfferManageNote`，本批不显示） | This membership started with the first-quarter offer. Renewal is at the regular price; eligibility for any later offer is shown on the App Store confirmation sheet. | 本次会员以首季优惠开始；续订按正常价计费；后续优惠资格以 App Store 确认页为准。 |
| 徽标 | FREE / PLUS / PROCESSING / CHECKING | FREE / PLUS / PROCESSING / CHECKING |
| 方案：年度名称 | Annual | 年度订阅 |
| 方案：年度副文案 | 12 months · Auto-renews yearly | 12 个月 · 每 12 个月自动续订 |
| 方案：年度价格单位 | US$359.99 / year | US$359.99 / 年 |
| 方案：年度标签 | Recommended | 推荐 |
| 方案：季度名称 | Quarterly | 季度订阅 |
| 方案：季度副文案 | 3 months · Auto-renews every 3 months | 3 个月 · 每 3 个月自动续订 |
| 方案：季度价格单位 | US$105.99 / 3 months | US$105.99 / 3 个月 |
| 订阅主按钮 | Subscribe — {price} / Subscribe | 订阅 — {price} / 订阅 |
| 购买中按钮 | Purchasing… | 正在购买… |
| 恢复入口 | Restore purchases | 恢复购买 |
| 恢复入口小字 | Verified by the App Store with your Apple ID | 通过 App Store 验证你的 Apple 账户 |
| 恢复认证说明 | Restore purchases uses your Apple ID. The App Store may ask you to sign in or authenticate (password, Face ID, or Touch ID). Keel never sees your password. | 恢复购买使用你的 Apple 账户。App Store 可能会要求登录或验证（密码、面容 ID 或触控 ID）；Keel 不会看到你的密码。 |
| 恢复中按钮 | Restoring… | 正在恢复… |
| 恢复成功 | Membership restored. | 会员已恢复。 |
| 恢复无可恢复 | No purchases to restore. | 没有可恢复的购买。 |
| 恢复已生效 | Membership active. | 会员已生效。 |
| 恢复 503 待确认 | Restore started. Confirmation will retry automatically. | 已开始恢复购买，确认将自动重试。 |
| 恢复待确认副文案 | Once confirmed, the active membership page opens automatically — no need to restore or purchase again. | 恢复确认后将自动显示会员页，无需再次点击恢复或重新购买。 |
| 购买确认中标题 | Membership activated. Syncing your access… | 会员开通成功，正在同步权益… |
| 购买确认中副文案 | Confirming automatically. No need to purchase again. | 正在确认，将自动更新，无需重复购买。 |
| 确认中离开提示 | You can leave this page; syncing continues in the background. | 可以离开此页，同步会在后台继续。 |
| 确认中步骤（可选） | App Store confirmed payment / Syncing membership access / Opens the active membership page automatically | App Store 已确认付款 / 正在同步会员权益 / 完成后自动显示会员页 |
| 待批准标题 | Purchase pending approval | 购买正在等待批准 |
| 待批准副文案 | Membership updates automatically after the App Store approves it — no need to purchase again. | App Store 批准后会员会自动更新，无需再次购买。 |
| 待批准关闭 | Dismiss | 关闭提示 |
| 待批准关闭提示 | Dismissing does not cancel the request; if it is approved later, membership still activates automatically. Don’t purchase again while waiting. | 关闭不会取消批准请求；如之后批准，会员仍会自动开通。等待期间请勿重复购买。 |
| 待批准未完成 | The pending request wasn’t approved. You weren’t charged; you can subscribe again. | 待批准请求未完成，未扣款，可重新订阅。 |
| 续订与取消由 App Store 管理（autoRenew 未知时的通用说明） | Renewal and cancellation are managed by the App Store. | 续订与取消由 App Store 管理。 |
| 自动续订已关闭（管理弹层变体） | Auto-renew is off. Re-enable it in the App Store. Plan changes and cancellation are handled by the App Store; access continues until the end of the current paid period. | 自动续订已关闭；如需重新开启，请在 App Store 中管理。更改方案与取消由 App Store 处理；当前已付费周期内仍可继续使用。 |
| 切换确认中标题（目标年度） | Switching to Annual. Syncing your access… | 正在切换到年度订阅，正在同步权益… |
| 切换确认中标题（目标季度） | Switching to Quarterly. Syncing your access… | 正在切换到季度订阅，正在同步权益… |
| 切换确认中副文案 | The App Store confirmed the plan change. Your membership updates automatically — no need to act again. | App Store 已确认方案变更，会员权益将自动更新，无需重复操作。 |
| 成功横幅（首次） | Welcome to Keel Plus | 欢迎成为 Keel 会员 |
| 当前订阅标签 | Current subscription | 当前订阅 |
| 当前方案：年度 | Annual · 12 months | 年度订阅 · 12 个月 |
| 当前方案：季度 | Quarterly · 3 months | 季度订阅 · 3 个月 |
| 自动续订中 | Auto-renewing | 自动续订中 |
| ~~到期后自动续订（未知回退）~~ | **不再使用**（autoRenew 未知时不显示 pill，仅到期时间 + 通用说明） | **不再使用** |
| 已取消自动续订 | Auto-renew off | 已取消自动续订 |
| 会员已生效 | Membership active | 会员已生效 |
| 会员已恢复（徽标旁） | Restored | 会员已恢复 |
| 到期标签 | Member until | 会员有效期至 |
| 到期示例 | 2027-12-20 10:03 (UTC+8) | 2027-12-20 10:03（UTC+8） |
| 相对时长（≥2 天） | {n} days left | 还剩 {n} 天 |
| 相对时长（1–2 天） | 1 day {h} hr left / 1 day left | 还剩 1 天 {h} 小时 / 还剩 1 天 |
| 相对时长（1–24 小时） | {h} hr {m} min left / {h} hr left | 还剩 {h} 小时 {m} 分钟 / 还剩 {h} 小时 |
| 相对时长（<1 小时） | {m} min left | 还剩 {m} 分钟 |
| 管理订阅按钮 | Manage subscription | 管理订阅 |
| 管理弹层标题 | Manage subscription | 管理订阅 |
| 管理弹层方案行 | Annual · 12 months | 年度订阅 · 12 个月 |
| 管理弹层说明 | Keel Plus renews automatically unless cancelled. Plan changes and cancellation are handled by the App Store; access continues until the end of the current paid period. | 除非取消，否则 Keel Plus 会自动续订。更改方案与取消由 App Store 处理；当前已付费周期内仍可继续使用。 |
| 管理弹层主按钮 | Manage in App Store | 在 App Store 中管理 |
| 关闭 | Close | 关闭 |
| 变更方案标题 | Change plan | 变更方案 |
| 变更标签（年度→季度） | To Quarterly | 切换到季度 |
| 变更标签（季度→年度） | To Annual | 切换到年度 |
| 切换季度按钮 | Switch to quarterly — US$105.99 | 切换到季度订阅 — US$105.99 |
| 切换年度按钮 | Switch to annual — US$359.99 | 切换到年度订阅 — US$359.99 |
| 切换规则说明 | Per Apple subscription group rules: upgrades take effect immediately with proration; downgrades apply at the end of the current period. Immediate vs. end-of-period timing follows the ASC subscription group levels and App Store confirmation. | 按 Apple 订阅组规则：升级即时生效并按比例结算；降级在当前周期结束后生效；立即或到期后生效以 ASC 订阅组等级与 App Store 确认页为准。 |
| 已请求变更方案 | Plan change requested | 已请求变更方案 |
| 待生效 | Pending | 待生效 |
| 变更待生效说明（模板） | After the current {oldPlan} term ends ({datetime}), your plan switches to {newPlan}. {oldPlan} access stays active until then; manage or cancel in the App Store. | 当前{oldPlan}到期后（{datetime}）将切换为{newPlan}。期间保持{oldPlan}权益；如需更改或取消，请在 App Store 中管理。 |
| 变更待生效示例（年度→季度） | After the current Annual term ends (2027-12-20 10:03 (UTC+8)), your plan switches to Quarterly. Annual access stays active until then; manage or cancel in the App Store. | 当前年度订阅到期后（2027-12-20 10:03（UTC+8））将切换为季度订阅。期间保持年度权益；如需更改或取消，请在 App Store 中管理。 |
| 变更待生效示例（季度→年度） | After the current Quarterly term ends (2027-03-20 10:03 (UTC+8)), your plan switches to Annual. Quarterly access stays active until then; manage or cancel in the App Store. | 当前季度订阅到期后（2027-03-20 10:03（UTC+8））将切换为年度订阅。期间保持季度权益；如需更改或取消，请在 App Store 中管理。 |
| 变更待生效提示行（非按钮，`pendingPlanChangeHint`） | No further action needed — applies automatically when the current term ends. | 无需再次操作，到期后自动生效。 |
| 自动续订底部说明 | Auto-renews each period unless cancelled in your App Store settings. Cancelling keeps access until the end of the current paid period. | 除非在 App Store 设置中取消，否则每个周期自动续订；取消后当前已付费周期内仍可继续使用。 |
| 条款 / 隐私 | Terms of Service / Privacy Policy | 服务条款 / 隐私政策 |
| 检查中 | Checking membership status… | 正在检查会员状态… |
| 检查失败 | Couldn’t check membership status. Check your connection and try again. | 无法检查会员状态，请检查网络后重试。 |
| 重试 | Try again | 重试 |
| 支付失败 | Purchase didn’t complete. Please try again. | 购买未完成，请重试。 |
| 离线 | Offline — purchases and Restore need a connection. | 离线：购买与恢复需要联网。 |
| 校验失败（400） | Purchase validation failed. Subscribe again or restore purchases. | 交易校验失败，请重新订阅或恢复购买。 |
| 账号冲突（409） | This subscription is linked to another account. Sign in with that account or restore purchases. | 该订阅已绑定其他账号，请用原账号登录或恢复购买。 |
| App Store 不可用 | The App Store is unavailable right now. Try again later. | App Store 暂时不可用，请稍后重试。 |
| 网络错误 | Couldn’t reach the server. Check your connection and try again. | 无法连接服务器，请检查网络后重试。 |
| 到期/撤销提示 | Your membership has ended. You can subscribe again. | 会员已到期，可重新订阅。 |
| 设置根页值 / 账号块（PLUS） | Member until 2027-12-20 10:03 | 会员有效期至 2027-12-20 10:03 |
| 设置根页值（FREE 层 PROCESSING） | Processing… | 处理中… |
| 付费墙标题（`paywallTitle`） | Plus membership required | 需要 Plus 会员 |
| 付费墙正文（`paywallBody`） | Receiving messages and sending text are always free. Sending photos or voice messages requires Plus membership. | 接收消息和发送文字永远免费。发送图片或语音消息需要 Plus 会员。 |
| 付费墙主 CTA（`paywallViewPlans`；仅可展示方案平台） | View membership plans | 查看会员方案 |
| 付费墙引导说明（`paywallRedirectNote`；仅与主 CTA 同时） | Choose a plan or restore purchases on the membership page. | 可在会员页选择方案或恢复购买。 |
| 付费墙状态 CTA（`paywallViewStatus`） | View membership status | 查看会员状态 |
| 付费墙次按钮（`paywallNotNow`） | Not now | 暂不 |
| 付费墙平台说明（`androidNote` / `desktopNote`） | Membership is managed in Google Play. This device shows the current status only. / Membership is managed in the iOS or Android app. This device shows the current status only. | 会员由 Google Play 管理；本设备仅显示当前状态。 / 会员需在 iOS 或 Android App 中管理；本设备仅显示当前状态。 |

---

## 5. 交互与可访问性

- **单飞与防重**：点击订阅/切换/恢复立即进入禁用态并用同步 ref 锁；`PURCHASING`/`RESTORING`/`CONFIRMING`/`AWAITING_APPROVAL` 期间冲突操作禁用；待确认状态无任何下单入口。PLUS 切换期间保留管理订阅，但禁止新的购买/切换/恢复。
- **同档防重**：PLUS 页不渲染订阅按钮与方案选择；每个已订阅状态至多一个指向异档的变更卡；当前档永无可点购买/切换；`tier` 未知不显示变更卡。
- **可访问性**：状态/进度/提示使用 `role="status"`（非打断）与 `role="alert"`（仅错误）；替换控件时保留/播报状态；方案列表方向键切换（选中项可聚焦，禁用项不进 tab 序）；触控目标 ≥44×44；焦点环 `--focus-ring`；弹层焦点圈闭并归还触发元素；同步动画遵守 `prefers-reduced-motion`；不依赖颜色单独传达状态（文字 + 圆点/形状）。待生效卡底部 `.change-hint` 为静态提示段落，不设 `role="status"`/`aria-live`、不可聚焦、不进入 tab 序；其字号/颜色与正文区分（12px/500 `--text-muted`），对比度 ≥4.5:1。**首购优惠（v5）**：季度卡可访问名包含标签、裸优惠价、副文案与按钮价，信息完整；主按钮 `aria-describedby` 指向披露 id；披露为 13px `--text-body` 静态段落（不设 `role=status`），不折叠不截断。
- **对比度**：浅色 `--warn-ink #8A5A0B` on `#F7EBD6`、`--accent-ink #0B6E66` on `#F4F8F7/#E3F3F0`、`--danger-ink #B42318` on `#FDECEA` 均满足正文/控件对比；主按钮 Signal 底 + Navy 字；深色 Brass/Ice 沿用既有通过值。原型按相同 token 编写，可直接切换核验。
- **i18n**：英文文案较长时允许两行；按钮不换行挤压（必要时 13px/600）但不可截断价格；日期保持数字格式不随语言变长；`—` 使用 em dash；统一全角/半角标点与弯引号风格，原型与文案表逐字一致。
- **日期格式化**：共用一个 helper（按设备本地时区输出 `YYYY-MM-DD HH:mm` + 时区偏移标注），会员页/根页/账号块/管理弹层共用；测试覆盖 en/zh、固定时区、跨年/闰年与 24h 边界；具体日期时间不可省略年份或被截断。

---

## 6. D49 / D50 修复后的验收表现（必须逐项核对）

| 编号 | 修复前（0.3.30 真机） | 修复后（本设计目标） | 验证方式 |
|---|---|---|---|
| **D49** | 4 次 POST 503 期间 ASSN 已生效；页面停在 `FREE` +「购买已完成，暂时无法确认会员状态，将自动重试。」约 2.5 分钟，退出重进才 PLUS | 购买成功后立刻进入 `PROCESSING` 轻量态「会员开通成功，正在同步权益…」，无购买/方案/恢复按钮；StoreKit verified 后立即启动提交重试 + `GET /v1/membership` 轮询；服务端 active（含 ASSN 先到）**自动**切 PLUS 并显示一次性成功横幅、当前方案、具体到期时间、管理订阅；无需退出重进；杀进程重开不回到 FREE 可买态 | 单测注入 POST 503×4 + GET active（另测 POST 超时仍在 verified 时立即轮询）；确认态无购买按钮；记录 GET active 到 UI 变 PLUS 的时长；模拟器/真机复验 |
| **D50 方案** | 年度高亮仍显示「切换到 12 个月 — US$359.99」 | 年度 PLUS 页无任何订阅/同档/恢复到年度按钮，只有当前订阅卡 + 管理订阅 + 唯一「切换到季度订阅 — US$105.99」；季度 PLUS 页对称只有「切换到年度订阅 — US$359.99」；当前档不可点 | 视觉核对原型 PLUS annual/quarterly；真机沙盒分别处于季度/年度确认入口与切换 |
| **D50 到期** | 沙盒年度 `until=11:03:05Z` 显示「还剩 1 天 / 会员将在 1 天后到期」 | 夹具 `until=2026-12-20T11:03:05Z` 在 UTC+8 显示「会员有效期至 2026-12-20 19:03（UTC+8）」+「还剩 59 分钟」；不再只显示「还剩 1 天」；根页/账号块按同一 helper 输出日期+时分（无时区标注），管理弹层完整含时区 | 固定时间戳单测（UTC/UTC+8/UTC+5:30/DST）+ 沙盒真机截图（按主 PM 验收清单） |
| **首次订阅** | 可能停在 FREE 等重进 | 点订阅 → 系统页 → 确认中 → 自动 PLUS；之后页面绝无「订阅」按钮 | 模拟器 UI 逻辑 + 真机沙盒（P-9：Testing 交易不会让 staging 生效，服务端确认以真机为准） |
| **自动续约** | 无统一观察口径 | 季度沙盒等待约 5–15 分钟（以实际为准）；服务端 `until` 顺延、`DID_RENEW` 到达；App 在前台/回前台/进页/定时刷新后自动更新到期时间，保持 PLUS，无重复交易/提示 | 真机沙盒季度档（主 PM 验收清单）；服务端记录与 UI 到期时间对照 |
| **季度 ↔ 年度** | 同档/单向入口混乱 | 季度页唯一「切换到年度订阅 — US$359.99」；年度页唯一「切换到季度订阅 — US$105.99」；切换中保留 PLUS 当前卡 + 同步说明；立即或到期后生效按 ASC/Apple 返回正确展示；失败回原方案；无重复订阅、无同档按钮 | 真机沙盒双向各一次（含延后生效观察）；服务端 `tier`/`until` 与 UI 对照 |
| **恢复购买** | 系统密码弹窗后取消无闭环提示/状态不明 | 系统密码弹窗属正常预期；取消静默回 FREE；成功自动 PLUS +「会员已恢复。」；无购买提示；503 进入确认中并自动重试；重复恢复幂等 | 真机沙盒（含取消认证与成功恢复）；模拟器 UI 状态 |
| **取消购买负向** | 上次验收被直接确认成功，未验成 | 系统页取消 → 静默回 FREE，无提示/报错、无服务端交易、无扣费 | 下一次真机购买前重新安排（主 PM 验收清单） |

---

## 7. 验收要点与用例清单

### 7.1 验收顺序（主 PM v3）

1. **模拟器（StoreKit Testing）**：UI/客户端逻辑——FREE 页布局与文案、方案切换、系统页取消/成功返回、确认中轻量态、503/超时/429 重试与自动刷新（配合单测/可注入失败；Testing 交易不会让 staging 生效，P-9）、同档隐藏、双向切换入口/确认中/待生效、恢复各状态、日期格式、杀进程重放、浅色/深色/中英文、会话内门槛弹窗关闭/跳转会员页路径。
2. **真机 Apple 沙盒**（`keel_tester@qq.com`）：端到端 P0——① 首次订阅成功（买完立刻 PLUS，之后无订阅按钮）；② 自动续约（优先季度等待 5–15 分钟，核对 `DID_RENEW`/`until` 顺延/UI 自动更新）；③ 季度 ↔ 年度双向切换（各一次，含延后生效观察）；随后恢复购买（含密码弹框与取消）、取消自动续订、取消购买负向、退款/撤销回 FREE。**首购优惠（v5）**：需使用从未订阅过该订阅组的**新沙盒 Apple ID** 验有资格（首季 $0.99 → 下一期 $105.99）；再用**已兑换过本订阅组首购优惠**的账号（先用其兑换首季优惠→取消→重订，或已知曾兑换过的账号）验不再显示优惠；按官方 FAQ `New and returning customers are only eligible to use one introductory offer per subscription group`，曾订阅但从未兑换过优惠的 returning customer 仍具资格，不能仅凭「已订阅 / 取消重订」判定无资格；annual→quarterly 资格待本批沙盒实测后定稿绝对措辞。
3. **证据**：状态截图按浅/深色与 en/zh 留档；系统订阅页、Apple ID 密码框、交易 ID 不截图；日志/服务端记录核对；D49/D50 修复前后对照。

### 7.2 用例清单

| 编号 | 优先级 | 场景 | 期望结果 |
|---|---|---|---|
| HF-01 | P0 | FREE 默认态（v4） | 徽标 FREE + 状态「尚未订阅 Plus」；中性标题「免费版」+ `freeLede`「接收消息永远免费。订阅 Plus 后可发送图片和语音消息。」（无金色「Plus 会员」、无「会员跟随此地址」）；「升级到 Plus」升级区标题；年度在上默认选中带「推荐」，季度可选；价格取 StoreKit；主按钮「订阅 — US$359.99」；恢复购买为文字入口；自动续订小字 + 条款/隐私；无管理订阅 |
| HF-02 | P0 | FREE 选季度 | 选中态切到季度；主按钮「订阅 — US$105.99」；年度仍保留推荐标签但未选中；v4 FREE hero 与「升级到 Plus」标题保持不变 |
| HF-03 | P0 | 首次订阅成功（正常） | 系统页确认 → PROCESSING 轻量态（无按钮）→ 自动 PLUS + 成功横幅「欢迎成为 Keel 会员」→ 当前方案年度/季度 + 具体到期时间 + 时区 + 辅助剩余时间 + 管理订阅 + 唯一变更卡；全程不退出重进、无第二次购买；服务端 1 条会员/1 条交易 |
| HF-04 | P0 | D49 回归：POST 503/超时，ASSN/GET 已 active | 购买后保持 PROCESSING +「会员开通成功，正在同步权益…」；不出现 FREE、不出现购买/方案/恢复按钮；StoreKit verified 即启动 GET 轮询（不等 POST 超时）；GET active 后自动变 PLUS（无需重进）；后台重试继续 |
| HF-05 | P0 | 确认中杀进程/冷启动（依赖 §9.2-A 契约） | 首屏先 hydrate pending：已 active → PLUS；未完成 → 确认中继续重试（绝不显示 FREE 可再买）；无重复交易；网络门打开触发 replay |
| HF-06 | P0 | 自动续约成功（沙盒季度） | 服务端 `until` 顺延；App 刷新后当前方案卡到期日期时间自动更新，保持 PLUS；无重复成功横幅、无误导续订按钮、无重复交易 |
| HF-07 | P0 | PLUS 年度页（D50） | 当前方案「年度订阅」；自动续订状态；具体到期时间；仅「管理订阅」+ 唯一「切换到季度订阅 — US$105.99」；不存在任何订阅、切换到年度、恢复到年度、恢复购买按钮 |
| HF-08 | P0 | PLUS 季度页（D50） | 当前方案「季度订阅」；仅「管理订阅」+ 唯一「切换到年度订阅 — US$359.99」；无订阅/切换到季度/恢复购买 |
| HF-09 | P0 | 季度 → 年度切换（升级即时路径） | 点击切换 → 系统页 → PLUS 当前卡保留 +「正在切换到年度订阅，正在同步权益…」（无购买/切换/恢复 CTA，管理可用）→ 服务端 `tier=annual` 后当前卡更新年度 + 新到期；取消/支付失败/最终失败回季度 PLUS，非 FREE |
| HF-10 | P0 | 年度 → 季度切换（立即生效） | 年度页点击「切换到季度订阅 — US$105.99」→ 系统页 → PLUS 保留 + 同步说明 → 服务端 `tier=quarterly` 后显示季度当前卡 + 新到期 |
| HF-11 | P0 | 年度 → 季度切换（延后生效） | 服务端 `tier` 暂未变且返回 `pendingProductId` 时显示「已请求变更方案 · 待生效」+ 模板文案「当前年度订阅到期后（datetime）将切换为季度订阅」+ 底部纯提示行「无需再次操作，到期后自动生效。」（`.change-hint`，非按钮、无禁用按钮/无再次切换入口）；管理订阅可用；到期续订后自动变季度卡；冷启动/重启后按服务端 `pendingProductId` 重新显示（不依赖本地 marker）；服务端不再返回（续订生效/失效/取消自动续订/切号重查）时卡片消失或更新，旧本地 marker 不被信任且被清理 |
| HF-12 | P0 | D50 到期显示（沙盒 1 小时） | 夹具 `until=2026-12-20T11:03:05Z` 在 UTC+8 显示 `2026-12-20 19:03（UTC+8）` +「还剩 59 分钟」；不出现「还剩 1 天 / 会员将在 1 天后到期」；会员页/弹层含时区，根页/账号块输出同一日期+时分；跨时区/DST 断言通过 |
| HF-13 | P1 | 到期时间边界 | 59m59s → 1 hr；整点不显示 0 min；1–24h 小时+分钟；1–2 天显示 1 天 H 小时；≥2 天整天；en/zh 固定时区一致；到期自动回 FREE |
| HF-14 | P1 | 恢复入口与系统认证预期 | FREE 恢复文字入口 + 小字；点击后「正在恢复…」、方案禁用、Apple 账户认证说明；系统密码/认证框由 iOS 弹出（不仿绘）；重复点击无效 |
| HF-15 | P1 | 恢复取消 | 取消系统认证静默回 FREE：无提示、无报错、无状态变化、按钮恢复可点 |
| HF-16 | P1 | 恢复成功 | 找到订阅 → 服务端确认 → 自动 PLUS +「会员已恢复。」+ 当前方案/到期；根页/账号块/付费墙同步；幂等不重复授予 |
| HF-17 | P1 | 恢复已生效/无交易 | 服务端已 active 且无可恢复交易 → 保持 PLUS +「会员已生效。」，不显示「没有可恢复的购买」；真正 FREE 无交易才显示「没有可恢复的购买。」 |
| HF-18 | P1 | 恢复 503/超时/429/待确认 | 进入 PROCESSING「已开始恢复购买，确认将自动重试。」；无购买/方案/恢复按钮；后台重试+轮询（429 遵循 retryAfterMs）；服务端 active 自动 PLUS +「会员已恢复。」 |
| HF-19 | P1 | 恢复失败/409 | 停留 FREE + 对应错误；按钮可重试；409 显示冲突文案、不授予、不重试该交易 |
| HF-20 | P1 | 取消系统购买页 | 静默回 FREE 原状态：无 toast、无错误、不调服务端、不改状态 |
| HF-21 | P1 | 支付失败 | 停留 FREE + 页内「购买未完成，请重试。」；不进入 PROCESSING；主按钮可重试；PLUS 切换支付失败保持原 PLUS 方案 |
| HF-22 | P1 | Ask to Buy 待批准/批准/拒绝/超时/晚到批准 | PROCESSING 或 PLUS+待批准；无下单/切换/恢复按钮；批准后自动提交→PLUS；GET inactive/回前台保持待批准；「关闭提示」不取消请求并给说明；TTL 7 天/关闭后中性提示未扣款可重新订阅；关闭/TTL 后用户已重新订阅而旧请求才批准时，服务端幂等合并、UI 以权威 tier/until 展示、不重复授予/双订阅（HF-37） |
| HF-23 | P1 | 最终校验失败 400 / 冲突 409 / 429 | 400/409 回到发起前权益 + 明确失败文案，停止重试该交易，不进入 PLUS；429 视为可重试并遵循 retryAfterMs，不显示失败 |
| HF-24 | P1 | 双击/并发/待确认再下单 | 单飞锁 + 禁用；只产生一次系统/服务端请求；操作期间无任何下单/切换/恢复入口 |
| HF-25 | P1 | 离线 / 首次读取失败 / 有缓存读取失败 / 网络门重开 | 离线禁用购买/恢复并提示；首次失败显示 CHECKING 失败 + 重试、不显示 FREE 方案；有缓存保留上次状态 + 轻提示；网络门打开触发 pending replay 与刷新 |
| HF-26 | P1 | 到期 / 退款 / 撤销 | 下一次刷新或到期定时器自动回 FREE + 中性提示「会员已到期，可重新订阅。」；消息/媒体保留；无红错、无推送；可重新订阅/恢复 |
| HF-27 | P1 | 已取消自动续订 / 自动续订状态未知 | `autoRenew=false` 显示「已取消自动续订」+ 有效期至具体时间，无重新开启按钮；字段未知时**不显示任何续订状态 pill**，只显示具体到期时间 + 通用说明「续订与取消由 App Store 管理」，不显示「到期后自动续订」 |
| HF-28 | P1 | 管理订阅弹层（含 autoRenew=false 变体） | 显示当前方案 + 具体到期 + 说明 + 「在 App Store 中管理」；`autoRenew=false` 文案改为「自动续订已关闭；如需重新开启，请在 App Store 中管理。」；跳系统管理页；无站内取消/降级/重开；返回/关闭焦点归还；系统返回先关弹层；PLUS 切换中仍可打开 |
| HF-29 | P1 | 会话内门槛弹窗（PROCESSING / PLUS 只读） | 打开时非 PLUS、期间权威状态变 PLUS 自动关闭；打开时已 PLUS 保持只读状态页不自动关闭；PROCESSING/PLUS 仅只读提示 +「查看会员状态」/「暂不」，无购买/恢复/价格 CTA |
| HF-30 | P1 | GET 确认轮询异常与并发 | 轮询失败不写入普通 60s/300s backoff；与普通刷新共享单飞；后台/锁屏/网络门关闭暂停，回前台/解锁/恢复立即补一次；账号切换/登出停止并丢弃旧响应 |
| HF-31 | P1 | 浅色 / 深色 / en / zh | 全状态在两种主题与两种语言下无布局溢出、无截断价格/日期/新状态文字、对比度达标；语义 token 一致（D32）；FREE/CHECKING/PROCESSING hero 标题为 `--text`，仅 PLUS 为 `--warn-ink`；系统栏图标随主题；文案表与原型逐字一致 |
| HF-32 | P1 | 根页 / 账号块 / 门槛弹窗同步 | PLUS 根页/账号块显示日期+时分；FREE 层 PROCESSING 显示处理中；**PLUS 切换/待批准期间根页/账号块保持 PLUS 当前到期**，不出现处理中或 FREE；会话内门槛弹窗无购买/恢复/价格入口，仅按方案 A 说明与跳转会员页 |
| HF-33 | P1 | 季度 → 年度延后生效（`pendingProductId` 反向） | 若 ASC 判定季度→年度延后生效：季度当前卡保留 + 「当前季度订阅到期后（datetime）将切换为年度订阅」模板文案 + 底部纯提示行「无需再次操作，到期后自动生效。」（`.change-hint`，非按钮、无再次切换入口）；到期续订后自动变年度卡；与年度→季度共用同一模板/逻辑 |
| HF-34 | P1 | 季度 autoRenew=false 与 autoRenew=false 管理弹层 | 季度已取消自动续订仍显示唯一「切换到年度订阅 — US$359.99」入口；管理弹层文案为「自动续订已关闭；如需重新开启，请在 App Store 中管理。」；无重新开启按钮 |
| HF-35 | P1 | autoRenew 字段未知 | 当前订阅卡不显示任何续订状态 pill，仅显示方案 + 具体到期时间；底部通用说明「续订与取消由 App Store 管理」；不出现「到期后自动续订 / Renews after expiry」 |
| HF-36 | P1 | 价格不可用/商品加载失败 | 方案卡不显示错误/硬编码价格，主按钮显示「订阅 / Subscribe」；布局不塌陷；`canPurchase=false`/离线说明正确；支付失败可重试 |
| HF-37 | P1 | 晚到 Ask to Buy 批准与重新订阅并存 | 关闭提示/TTL 后旧 pending 才批准、用户期间已重新订阅：`Transaction.updates` 幂等提交，服务端合并后 UI 只按权威 `tier/until` 展示，不重复授予、不重复展示双订阅；如 Apple 出现重复订阅/扣费，文案提示可在 App Store 管理订阅处理 |
| HF-38 | P1 | 缓存 PLUS 刷新竞态 | 已有 PLUS 缓存时刷新遇到瞬时失败（断网/503/锁屏恢复）保持原 PLUS 展示不闪 FREE；收到服务端过期/撤销结果后下一次渲染才切 FREE + 中性提示；无重复推送 |
| HF-39 | P0 | v4 FREE hero 与升级区（iOS） | 首屏第一眼可读「FREE / 尚未订阅 Plus / 免费版」；FREE 标题中性非 Brass、无 Plus 权益已生效口吻；「升级到 Plus」标题位于方案列表之前；方案、CTA、恢复购买、地址绑定说明（先于方案）顺序与行为不变 |
| HF-40 | P1 | v4 中性状态 hero（CHECKING / CHECK_FAILED / PROCESSING） | 三类状态标题为「会员状态 / Membership status」、无 lede、无金色 Plus 身份；PROCESSING 各操作（购买中/待批准/确认中/恢复中/恢复待确认）由既有 sync card 显示具体进度、无方案/CTA；PLUS 切换中仍为金色 PLUS hero + 当前卡 |
| HF-41 | P1 | v4 跨端只读与无购买 UI 平台 | 跨端只读 active PLUS 保持金色「PLUS / 会员已生效 / Plus 会员」+ 当前订阅卡 + 渠道说明，无升级标题/方案/订阅/恢复/管理/切换、不出现免费版文案；Android / 桌面 / Web 的 FREE 为中性免费版 hero + 平台说明，不渲染升级标题、方案、CTA 或恢复购买 |
| HF-42 | P0 | 会话内会员门槛弹窗（2026-12-21 方案 A） | iOS FREE 被拦截：标题「需要 Plus 会员」/正文「接收消息和发送文字永远免费。发送图片或语音消息需要 Plus 会员。」/引导小字 +「查看会员方案」「暂不」，无价格/订阅/恢复/条款；主 CTA 关闭弹窗 → 设置 Tab 会员页；Android/桌面 FREE 同文案 + `androidNote`/`desktopNote` + 单一「关闭」，无购买 CTA/价格/恢复/跳会员页；旧「媒体功能仅限会员」inline notice 不再出现；会员页返回/系统返回回设置根页，切聊天 Tab 回原会话保留草稿/滚动；`ChatScreen` 无商品预加载 |
| HF-43 | P0 | 首购优惠 · iOS FREE 有资格（年度选中） | 季度卡显示 Brass 标签「首季 {offerPrice}」、裸优惠价（不套「/ 3 个月」）与「首季后 {price} / 3 个月自动续订」；年度仍默认选中带「推荐」；主按钮「订阅 — {annual price}」；页脚 `autoRenewNote` 正常；年度卡不变 |
| HF-44 | P0 | 首购优惠 · iOS FREE 有资格（季度选中） | 季度卡选中；主按钮「订阅 — {offerPrice}」；按钮下方 13px `--text-body` 披露（含准确口径、Apple ID 扣款、24 小时取消、App Store 管理/取消、当期保留），`aria-describedby` 关联；页脚 `autoRenewNote` 隐藏；恢复购买在披露下；切回年度恢复原价按钮与页脚 |
| HF-45 | P0 | 首购优惠 · 无资格 / 优惠已撤下 | 季度卡、按钮、页脚与现版本逐字一致（`{price} / 3 个月`、`订阅 — {price}`、页脚 `autoRenewNote`）；无标签/披露/「优惠已结束」「不符合资格」提示 |
| HF-46 | P0 | 首购优惠 · 刷新与清理（fail-closed） | 会员页进入/回前台强制刷新；购买→到期/退款回 FREE 不显示优惠；ASC/StoreKit Testing 撤 offer 后重新进入/回前台回原价；换账号/会话重置不继承资格；刷新中/失败 `productsFresh=false` 隐藏优惠；资格不落盘 |
| HF-47 | P1 | 首购优惠 · 旧壳 / 缺字段 / 错误 paymentMode / 缺正常价 | 旧壳无 `introOffer` 字段解析不报错；`paymentMode` 非 `upfront`、`periodCount≠1`、周期非 3 个月、`eligible=false`、缺 `displayPrice` 均回原价 UI；不出现混合态；补 Rust `parse_products` 旧 payload 单测 |
| HF-48 | P1 | 首购优惠 · 不扩散 | PLUS 当前卡/变更卡/管理弹层、跨端只读、Paywall、Settings 根页、账号徽标、PROCESSING、CHECKING、Android、桌面均无优惠标签/披露/价格变化；Paywall 仍无价格/促销 |
| HF-49 | P1 | 首购优惠 · 布局、读屏与条款双源 | en/zh × 深浅色 × 320×568 / 200%：标签可换行、价格不截断、披露不折叠；读屏可读出标签/优惠价/续订价/披露；官网 Terms 与 App 内 Terms 会员段逐字一致（含年价 $359.99、准确口径、24 小时取消、生效日期）且与 UI 披露不矛盾 |

---

## 8. 原型文件说明

- **v5 首购优惠增量（2026-12-31）**：`membership-free-hifi-20261221.html` 新增 §3 首购优惠帧（有资格年度/季度、无资格或撤下、320 窄屏）；`membership-hifi-20261220.html` 新增 §1b 同四帧，并补 `.intro-note`、`.plan-card` 换行与 `.phone.narrow` 样式。两文件均支持深/浅色、中/英文。
- **v4 专用高保真**：`docs/design/membership-free-hifi-20261221.html` 自包含只读，覆盖现状 vs 方案 A FREE、PROCESSING、PLUS、跨端只读 PLUS、CHECKING、Android FREE；深/浅色、中/英文、375×812 / 390×844，可用 `?theme=light&lang=en&size=390`。
- `docs/design/membership-hifi-20261220.html` 为全量自包含只读原型（无外链、无网络请求；文件名沿用 v3，FREE / PROCESSING / CHECKING hero 与升级区标题已同步 v4），顶部工具栏切换：
  - 主题：`深色 Dark`（默认，与现有 App 深色一致）/ `浅色 Light`（`data-theme="light"`，D32 浅色 token）；
  - 语言：`中文`（默认）/ `English`；也可用 URL 参数 `?theme=light&lang=en`。
- 覆盖状态：
  1. FREE（默认年度 / 选中季度）
  1b. 首购优惠（iOS，v5）：有资格年度选中 / 有资格季度选中（含披露与页脚去重）/ 无资格或优惠已撤下 / 320×568 窄屏
  2. 购买中（系统页往返占位说明）与确认中（D49 修复态）
  3. PLUS 年度（当前订阅卡、到期时间、自动续订中 + 唯一「切换到季度订阅」变更卡；附自动续订状态未知 / 已取消变体）与 PLUS 季度（唯一「切换到年度订阅」变更卡）
  4. 管理订阅弹层、季度 → 年度切换确认中（PLUS 当前卡保留 + 同步说明）、年度 → 季度到期后生效（待生效卡；底部为纯提示行，非按钮）
  5. 恢复购买：恢复中（系统认证预期）、恢复成功、无可恢复、503 待确认
  6. 异常/边界：支付失败、校验失败/账号冲突、Ask to Buy 待批准（含关闭提示）、到期/撤销回 FREE、首次读取失败
- 原型不包含：Apple 系统订阅确认页、Apple ID 密码/认证框、App Store 订阅管理页（均由系统呈现，按规范不仿绘、不截图）。

---

## 9. 修订记录、开放项与落点提示

### 9.0 v4（2026-12-21）FREE 态与状态 hero 修订（用户确认方案 A）

1. **FREE hero 中性化**：徽标 `FREE` + 状态文字「尚未订阅 Plus / Not subscribed to Plus」+ 中性标题「免费版 / Free plan」+ 条件式 `freeLede`「接收消息永远免费。订阅 Plus 后可发送图片和语音消息。」；移除 FREE 卡内「会员跟随此地址」（由既有 `addressBindingNote` 承担）；FREE 不再使用金色「Plus 会员」标题。
2. **升级区分离**：iOS FREE 方案列表上方新增升级区标题「升级到 Plus / Upgrade to Plus」（新键 `upgradeHeading`，13px/650 `--text`），与当前状态卡分开；Android / 桌面 / Web 无购买 UI 时不出现该标题。
3. **状态 hero 统一**：CHECKING / CHECK_FAILED / PROCESSING 使用中性标题「会员状态 / Membership status」，不显示 `lede` 或金色 Plus 身份；PLUS 与跨端只读保持金色「Plus 会员」活跃态；FREE 层所有操作（含 PURCHASING / RESTORING）统一以 `PROCESSING` 轻量态呈现（与现行 `membershipTopState` 实现对齐，v3 §2.2/§3.3/§3.8 的旧「保持 FREE 骨架/方案禁用」描述由本节取代）。
4. **新增 i18n 键**：`freeStatus`、`freeTitle`、`freeLede`、`statusTitle`、`upgradeHeading`（en + zh-Hans）；`plusTitle` / `lede` 仅 PLUS 生效态/跨端只读使用；徽标保持英文大写，价格继续取 `displayPrice`。
5. **颜色语义**：`.membership-title` 默认 `--text`，仅 `.membership-card.plus .membership-title` 使用 `--warn-ink`；Brass 只用于 PLUS 身份/当前方案/价格/选中态/推荐标签；FREE/CHECKING/PROCESSING hero 一律中性。
6. **验收与原型**：新增 HF-39～HF-41，更新 HF-01/02/31；新增 `membership-free-hifi-20261221.html`，同步 `membership-hifi-20261220.html` 对应帧；实现交接见 [membership-v4-handoff-20261221.md](membership-v4-handoff-20261221.md)。

### 9.3 v4 后续修订（2026-12-25）待生效卡底部提示行（用户确认）

1. **底部元素改版**：年度→季度降级待生效卡底部原禁用次按钮「切换待生效 / Change pending」改为纯提示行 `<p className="change-hint">`，不使用 `button`/`disabled`/`type="button"`/`role="button"`/`aria-disabled`/`tabIndex`，无按钮边框/底色/圆角/最小高度/44–48px 触控高度，不设 hover/active/focus 反馈，不可聚焦、不进入 tab 序。
2. **保留不变**：`.change-card` 的「已请求变更方案 / Plan change requested」标题、`待生效 / Pending` 徽标、`pendingPlanChangeText` 正文模板与订阅状态机/服务端/IPC/契约不变。**同批伴随 Nova 修复**：原 UI 本地 `pendingPlanChange` fallback marker（含 TTL/重启保留）退役，待生效仅由服务端 `pendingProductId` 唯一驱动；旧 `keel.membership.pendingPlanChange:*` 键仅清理不读取、不阻断购买（见 §3.6.2）。
3. **样式 token**：`.change-hint { margin: 0; font-size: 12px; line-height: 1.5; font-weight: 500; color: var(--text-muted); }`；无图标；间距沿用 `.change-card` 的 `gap: 8px`；`--text-muted` 深色约 5.87:1、浅色约 6.40:1（≥ 4.5:1 AA）。实现时移除 `.change-card > button` 的 44px/Android 48px 规则并新增 `.change-hint`。
4. **文案/i18n**：新增 `pendingPlanChangeHint`（zh-Hans：`无需再次操作，到期后自动生效。`；en：`No further action needed — applies automatically when the current term ends.`）；退役 `pendingPlanChangeButton`；测试旧断言同步更新。
5. **同步文件**：`membership-hifi-20261220.html`（待生效帧与说明；`.change-card` gap/padding 同步实现为 `8px/15px`）、`ui.md` §6.3、`prototype.md` §4.6.6、`membership-v4-handoff-20261221.md`、`membership-free-hifi-20261221.html`（状态机说明注记）、`storekit-membership-architecture-20261220.md`（本地 fallback 退役注记）；本轮不改代码。

### 9.4 v5（2026-12-31）首购优惠（iOS 先行，用户确认）

1. **口径**：季度自动续订首季 $0.99（Apple 原生 Introductory Offer 挂现有 `keel.membership.quarterly`，Pay Up Front、1 期、3 个月）；首季后按正常价 $105.99 / 3 个月自动续订；不设活动窗口（界面不展示倒计时/限时话术；ASC 起止日期必选：开始=配置当天、结束取足够远期，默认建议 2030-12-31，待用户确认；创建后不可编辑只能删除重建）；年度价统一 $359.99；iOS 先行，Android 后补同等功能；各区商店等价换算。
2. **展示**：仅 `introOfferVisible === true`（§3.2.1 公式，含 `productsFresh`、`!offline`、`!purchaseBlocked`、`upfront`/1 期/3 个月、`eligible`、正常价存在）；年度保持默认推荐；季度卡 Brass 标签「首季 {offerPrice}」+ 裸优惠价 + `introOfferSub`；选中季度按钮 `订阅 — {offerPrice}` + 13px 披露 + 隐藏页脚 `autoRenewNote`；无资格/撤下/缺失/旧壳/刷新失败/离线/受限一律回原价 UI，无负面提示，不落盘。
3. **数据与刷新（实现批 P1）**：`PurchaseProduct` 增可选 `introOffer`（独立周期形状 + `eligible`）；`membershipPurchase.ts` 强制刷新与清理触发（进入/回前台、购买/恢复/切换后、PLUS→FREE、到期、会话/账号重置）；视图透传；`purchases.rs`/`StoreKitBridge.swift` 容忍缺省。
4. **文案与条款**：新增 `introOfferTag` / `introOfferSub` / `introOfferDisclosure`（en + zh-Hans，文案表 §4）；P2 可选 `introOfferSwitchNote` / `introOfferManageNote`（本批不显示，`MembershipStatus` 不扩）；绝对表述（首次订阅/切换重订不适用）待沙盒实测 annual→quarterly 资格后定稿，当前用准确口径「每个 Apple ID 在同一订阅组仅可享受一次首购优惠，资格以 App Store 确认页为准」。条款双源（`site-keel/terms/index.html` + `packages/ui/src/i18n.ts` `onboarding.docs.terms`）实现批同批更新：改「同价续订」为按正常价、统一 24 小时取消口径、新增首购优惠段、更新生效日期；开发期 `TERMS_VERSION` 保持 1。
5. **本批已改（仅文档/设计，不改实现代码）**：`membership-hifi-20261220.md`（本稿）、`membership-hifi-20261220.html`、`membership-free-hifi-20261221.html`、`docs/design/ui.md` §6.3、`docs/design/brand.md`（年价 $359.99）、`docs/product/requirements.md`（§7/§10.9 年价 $359.99、按正常价续订、首购优惠口径）、`site-keel/terms/index.html`（仅年价 $352.99→$359.99；会员段完整改写随实现批与 App 内 Terms 同步）、`site-keel/index.html`（价格页两处年价 $352.99→$359.99，Vera P1）、`docs/design/intro-promo-asc-checklist-20261231.md`（用户 ASC 操作清单，新增）、`docs/tech/requirements.md`（§2.5.8 年价 $359.99、按正常价格扣款）、`docs/tech/architecture.md`（§3.1.3 年价 $359.99）、`docs/tech/messaging-mvp-plan.md`（年价 $359.99 注记）、`docs/acceptance/final-acceptance-plan.md`（§3.11 年价 $359.99 注记）。Vera v5 复核回填：§3.2.1 补条款第一段完整 en/zh 替换句；`introOfferSwitchNote` 改为不判断年度资格（待沙盒实测 annual→quarterly 后定稿）；free-hifi 影响面与门禁摘要措辞、本 HTML 页脚 v5 版本号同步。
6. **验收**：新增 HF-43～HF-49；真机沙盒有资格项需使用从未订阅过该订阅组的新沙盒 Apple ID，无资格项用已兑换过本组首购优惠的账号；StoreKit Testing 模拟撤下；金额取实际 storefront `displayPrice`，不写死。
7. **评审**：首轮设计评审报告 `vera-report-intro-promo-design-review-20261231.md`（SHA `e87e5352…`，v2 回填后无剩余阻塞项）；v5 高保真/文档复核报告 `vera-report-intro-promo-v5-review-20261231.md`（SHA `441ffd4d…`，有条件 PASS：P0 0 / P1 1 / P2 4 / P3 4）；回填后收口复核报告 `vera-report-intro-promo-v5-close-review-20261231.md`（SHA `8f1612b9…`，**PASS**，全部关闭，无新增）。已回填：P1 `site-keel/index.html` 两处年价 → $359.99；P2-1 §3.2.1 补第一段完整 en/zh 替换句；P2-2 技术/验收文档年价与续订口径更新；P2-3 `introOfferSwitchNote` 改为不判断年度资格（待沙盒实测）；P2-4 ASC 清单同步官网已统一；P3 页脚 v5、影响面与门禁摘要措辞。保留事项（非本轮缺陷，实现批/开发侧）：实际条款正文 `site-keel/terms` 与 `i18n.ts` 双源待实现批逐字更新；本地 `Keel.storekit` 订阅组等级顺序待开发侧同步。ASC 官方帮助页口径复核报告 `vera-report-intro-promo-asc-official-review-20261231.md`（SHA `b652ebe3…`，有条件 PASS：P0 0 / P1 1 / P2 1 / P3 3）；已回填：账号 B 改为「已兑换过本订阅组首购优惠的账号」、`keel_tester@qq.com` 不凭「已订阅过」判无资格、§7.1/§9.4 无资格测试表述、顶部用户确认块补活动窗口括注、补官方补充（重叠新 offer 覆盖旧 offer、intro offer 自动出现在 App Store 产品页、角色要求、撤 offer 不影响已开始首季待沙盒顺带确认）；收口复核报告 `vera-report-intro-promo-asc-official-close-review-20261231.md`（SHA `d76d3da3…`，**PASS**，全部关闭）并吸收 P3 操作精度提示（账号 B 取消后需等当前周期结束回 FREE 再验原价 UI）。
8. **ASC 用户操作清单**：主 PM 2026-12-31 转达用户指示——首购优惠先不写产品代码，待用户完成 ASC 配置、确认可落地且开发计划经用户确认开始后再实现；用户本人需在 ASC / 沙盒侧完成的步骤见 [intro-promo-asc-checklist-20261231.md](intro-promo-asc-checklist-20261231.md)（前置核对：协议、同订阅组、等级 Annual Level 1 / Quarterly Level 2、年度价 $359.99、季度正常价 $105.99；配置 Pay Up Front / 3 个月 / $0.99 首购优惠；沙盒账号 A/B/C 准备与 annual→quarterly 实测）。

### 9.1 本轮相对首版高保真稿的修订（对齐 v3 + Vera 两轮意见）

1. **v3 双向切换**：年度 PLUS 页新增唯一「切换到季度订阅 — US$105.99」；季度页保留「切换到年度订阅 — US$359.99」；规则文案改为「立即或到期后生效以 ASC/App Store 确认为准」；新增年度→季度到期后生效（待生效）状态与原型帧；删除「年度无降级入口」口径。
2. **P1-1 两层状态**：权益与操作分离；PLUS 切换保留 PLUS 当前卡/到期/管理订阅 + 处理中说明，不改 FREE/PROCESSING 顶层；取消/失败回原权益；PROCESSING 仅 FREE 层；RESTORING 纳入矩阵与流程；CHECKING 失败态统一命名。
3. **P1-2 pending 持久**：明确启动 hydrate、shell pending 查询接口/适配器、清理口径对齐 shell（仅擦除/自毁不丢已扣款交易）、网络门打开触发 replay，并加入 HF-05/HF-25。
4. **P1-3 重试与 Retry-After**：本稿不锁死重试数字；提示服务端 503 `appstore_unavailable` 返回 `Retry-After: 60`，需架构师明确是否采纳并持久化 `retryAfterMs`，同步 shell 常量与单测；GET 独立轮询不冲突。429 `RATE_LIMITED` 视为可重试并遵循 `retryAfterMs`。
5. **P1-4 Ask to Buy 生命周期**：按地址持久化标记（productId/startedAt），GET inactive 不清除，结束条件/关闭提示/TTL 7 天/未完成中性文案全部明确，原型加关闭提示入口，补 HF-22。
6. **P2/P3 吸收**：失败回原权益；日期统一 helper + 固定数字格式与时区标注；降级待生效 marker 安全边界与清除；429/错误分类与契约落点提示；GET 轮询 verified 即启动、独立于 backoff、锁屏/后台/网络门暂停；会话内门槛弹窗关闭/跳转与只读态路径；文案/键统一（恢复认证说明、单份恢复 503 文案、徽标全英文、去除重复键）；相对时长进位边界；恢复已 active 文案；a11y 焦点；用例补全 HF-30/31/32 等。
7. **复审（Vera 第二轮）专项修订**：
   - **口径确认 P1-1**：主 PM v3 正文 + 紧急派工明确双向切换，本稿年度页保留「切换到季度订阅 — US$105.99」及待生效帧；基线文件标题仍写 v2 但正文已为 v3，已在头部注明。
   - **P1-2 autoRenew 未知**：移除「到期后自动续订」pill 回退（会在用户已关闭续订时误导），改为无 pill + 仅到期时间 + 通用说明「续订与取消由 App Store 管理」；同步原型/文案表/HF-27。
   - **P1-3 pending 可读数据源**：在 §3.4 与 §9.2-A 指定 owner/落点（shell 只读 pending 查询或按地址持久标记、首屏 hydrate、网络门 replay、仅擦除清理），HF-05 依赖该项完成。
   - **P2/P3**：CONFIRMING 辅助提示改为「正在同步权益」；把原型手机框内的设计说明移到机外注释（购买中/恢复中/读取失败三处）；补 `autoRenew=false` 管理弹层文案与季度变体；`pendingPlanChange` 文案改为双向模板并补季度→年度示例/HF-33；晚到 Ask to Buy 批准与重新订阅并存的服务端幂等合并规则/HF-37；时区夹具更正为 `2026-12-20T11:03:05Z → 2026-12-20 19:03（UTC+8）`；明确会员页/弹层含时区、根页/账号块输出日期+时分；PLUS 卡描边改 Brass 混合；法务链接 44px 点击区；方案卡 tabindex/focus；补 HF-34..38；版本名统一为 v3 口径。

### 9.2 实现前必须定稿的契约阻塞项（owner / 落点 / 验收）

> 以下不是留给实现阶段临时决定的事项；请主 PM 在派实现前交总架构师定稿，并写入 0.3.31 写域/验收。

| 编号 | 事项 | 现状依据 | 建议落点 | Owner | 验收 |
|---|---|---|---|---|---|
| **A（阻塞 HF-05）** | CONFIRMING 冷启动/杀进程可读持久数据源 | UI `MembershipStore` 仅内存；shell 有 `pending-membership.json` 但无查询；`network_enable` 仅 emit 未 replay | ① `PurchaseAdapter`/`packages/contracts` 增加只读 pending 查询（或 shell 命令 `list_pending_purchase_transactions`，含 `productId/startedAt/fromEntitlement/retryAfterMs`，不删除记录）；或 ② verified 时写按地址 UI 标记；首屏先 hydrate pending 再渲染；壳清理仅擦除/自毁（登出不清已扣款交易）；`network_enable` 调 `request_replay` | 总架构师（契约）+ iOS 壳开发 | HF-05、HF-25、HF-04 |
| **B（阻塞 HF-15/21/23）** | 恢复取消、支付失败、429 错误分类与契约 | `StoreKitBridge.swift` purchase 异常统一 `purchase_failed`、restore 取消/失败同走 `restore_failed`；`purchases.rs` 未知码映射 `Internal`；429 `RATE_LIMITED` 未分类 | Swift 桥区分用户取消（静默）/支付失败/其他；`crates/keel-contracts/src/error.rs`（`ErrorCode`/`ALL_ERROR_CODES`）、`packages/contracts/src/errors.ts`、`map_bridge_error_code`、Rust `parse_restore`/TS adapter 同步；`RATE_LIMITED`（每地址 10 次/分）归可重试并传 `retryAfterMs` | 总架构师 + iOS 壳 + 共享 UI | HF-15、HF-21、HF-23、HF-18 |
| **C（阻塞 HF-04/18）** | POST 重试节奏与 `Retry-After: 60` | 服务端 503 `appstore_unavailable` 返回 `Retry-After: 60`；kernel 转 `retryAfterMs=60000`；shell 重放忽略；pending store 未存 | 二选一：采纳（pending store 持久化 `retryAfterMs`、shell/UI 常量与单测同步 `max(策略, Retry-After)`）或服务端/架构师明确不采纳；GET 确认轮询在 StoreKit verified 时立即启动，不等 POST | 总架构师（决策）+ 服务端/壳 | HF-04、HF-18 |
| **D（不阻塞 UI 稿）** | `autoRenew` 与 `pendingTier` 只读字段 | `MembershipStatus` 当前只有 `active/until/tier/source/enforced`；P-8 | 服务端已落地只读 `autoRenew`/`pendingProductId`；待生效仅由 `pendingProductId` 驱动（不新增 `pendingTier`/`effectiveAt`，本地 fallback 已退役）；`autoRenew` 缺失时 UI 按 §3.5 未知回退（无 pill） | 总架构师 + 服务端 | HF-11、HF-27、HF-33、HF-34、HF-35 |
| **E** | ASC 订阅组等级与沙盒验证 | 季度/年度需同一订阅组；方向由 ASC 等级决定 | 发布前核对 ASC：两商品同组；真机沙盒双向切换记录实际生效时间/`tier`/`until`，并验证降级交易经 POST 后 `MAX(expires_date)`/`tier` 取数 | 主 PM/ASC 管理员 + 真机验收 | HF-09、HF-10、HF-11、HF-33 |
| **F** | 旧 pending 数据迁移 | 旧 `pending-membership.json`（DAF 2 条旧键） | 按主 PM v3 §7.6 由架构师定清理/迁移口径，设计不依赖旧键 | 总架构师 | 真机升级安装验证 |

**其它开放项**：
- **P-9 验收边界**：模拟器 StoreKit Testing 交易不会被 staging 接受；模拟器负责 UI/逻辑与可注入失败，端到端成功/续约/双向切换/恢复以真机沙盒为准（主 PM 验收清单）。
- **旧稿关系**：`docs/design/storekit-subscription-states.md` 为状态机初稿（顶部已标注被本稿取代）；冲突处（取消提示、PLUS 恢复入口、状态分层、日期格式等）以本稿与 v3 为准；实现阶段同步更新 `docs/design/ui.md`、`prototype` 与测试清单。
