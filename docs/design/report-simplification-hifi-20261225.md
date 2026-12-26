# 举报简化 · UX 规格与实现计划（草案 v1.2 · 2026-12-25）

> **2026-12-26 更新（条款版本口径）**：开发阶段暂维持 `TERMS_VERSION=1`（TS/Rust 两侧），本批举报简化条款/隐私/社区准则文案与生效日期 2026-12-25 已更新；开发阶段无真实用户，维持 1 以避免既有 0.3.68 测试设备被条款门禁拦截；发布前再统一升版到 2 并要求重新接受。下文涉及「`TERMS_VERSION` 1→2 / `termsVersion: 2` / 升级后重新接受 v2」的步骤为发布前升版落盘时的历史规格，当前常量与文档以 2026-12-26 口径为准。
>
> **状态**：阶段 0 送审稿 v1.2（只读，未落盘主树）。总架构师已审通过并附必须补充项（`TERMS_VERSION 1→2`）与两处文案小修；Vera 首轮复核 FAIL（4 P1 / 5 P2 / 2 P3，无 P0），本稿已逐项修订待 Vera 复核；主 PM 确认 0.3.67 构建结束/放行后，再落盘 `docs/design/**` 并进入阶段 1。
>
> **依据**：[举报改造设计结论](/tmp/keel-report-rework-design-20261225.md)（主 PM 2026-12-25 已确认 v15、旧 reports 计数不迁移、旧 enforcement 映射 muted、fail-closed、无 180 天清理、服务端由 Steven 子会话实现）；[需求：只保留地址级举报](/tmp/keel-report-simplification-copy-20261225.md)。
>
> **配套交付**：
> - 文案表：`/tmp/keel-report-simplification-copy-20261225.md`
> - 高保真原型：`/tmp/keel-report-simplification-hifi-20261225.html`
>
> 高保真仅使用占位地址 `KL1QYP…`；不含真实地址。

---

## 1. 范围与已定口径

### 1.1 目标

1. 举报只针对**地址**（peer），删除消息级举报入口、消息引文、证据勾选、明文/信封上传、R2 证据和访问日志。
2. 举报页保留 4 个分类 `spam` / `harassment` / `csam` / `other`，**仅记录**；四类完全同等，不再有 CSAM 单独证据/升级分支。
3. 保留「同时拉黑此人」（本地拉黑，复用 v4 确认/Toast/失败提示）。
4. 服务端按被举报地址累计**不同举报人**（HMAC `reporter_hash` 去重）：X=3 → 禁言 24h（`muted_until = now + 24h`）；禁言期内累计到 Y=5 → 永久封禁不可逆；24h 到期未达 5 → 清零该地址 reports 与禁言行，重新计数。
5. 对外不暴露处置状态/原因：禁言/封禁均走通用限流错误 `rate_limited` 429（固定 `retryAfter` 1h）；客户端保持现有通用发送失败表现。
6. 不做人工审核、不做轮询状态机：`muted_until > now` 惰性判断；到期清零在下一次举报写入前或每日 cron 兜底；发送路径只读判断，不写库。
7. 本批调整举报流程与条款/隐私文案，按技术需求 §2.5.7 同步将 `TERMS_VERSION` 1→2（`packages/contracts/src/terms.ts`、`crates/keel-contracts/src/terms.rs`）；既有安装升级后由既有 terms 门禁要求重新接受 v2（不新增 UI），并更新条款/隐私生效日期为 2026-12-25（发布日变更时统一调整）。

### 1.2 明确不做（非目标）

- 不新增禁言/封禁页面、横幅、倒计时、原因文案、申诉入口或预先禁用 composer/发送按钮。
- 不在发送前查询处置状态；不新增「你已被禁言/封禁」类文案。
- 不保留旧客户端兼容；`POST /v1/report` 旧字段一律 HTTP 400 `invalid_request`（客户端映射 IPC `INVALID_INPUT`）。
- 不迁移旧 `reports` 计数（0020 重建后从空开始）；旧未到期 `address_enforcement` 映射为临时 muted（沿用原 until）；旧 R2 `reports/` 对象由每日 cron 清理。
- 不做 180 天 reports 保留期删除（最小计数行保留到禁言到期清零；未达阈值不按固定期限清理；banned 与计数永久保留）。
- 不改拉黑 `BLOCKED` 路径、不改消息发送/新建聊天的失败 UI 结构、不改 `POST /v1/media` 门禁（媒体上传本身不送达，最终由 `/v1/messages` 拦截）。

---

## 2. 入口、路径与点击预算

### 2.1 保留 / 移除矩阵

| 入口 | 现状 | 改造后 | 目标 | 说明 |
|---|---|---|---|---|
| 消息长按/右键/Context 菜单（CH-05） | Copy + Report（仅入站） | **仅 Copy** | 无 | 空文本/媒体 Copy 仍禁用；长按移动超过阈值取消；无 Reply、无 Report、无二级菜单 |
| 会话标题 `⋯` 菜单（CH-08） | 含 Report conversation | **保留 Report conversation** | 对端地址 | 菜单其余项（View contact / Copy address / Block / Unblock）不变 |
| 消息请求卡片（CH-01，普通卡） | Accept / Report / Reject | **保留 Report** | 请求方地址 | 布局、排序、点击预算不变 |
| 消息请求卡片（CH-01，本地过滤折叠卡） | Show / Report / Block | **保留 Report** | 请求方地址 | 不变 |
| 设置 → 帮助与法律 | Report abuse（mailto） | 保留 | 外部邮件 | 外部举报渠道，不属于应用内地址举报，不打开 ReportSheet |
| 举报回执 / 举报页内部 | evidence toggle、引文行 | **删除** | — | 无消息目标概念 |

**合规口径**：举报入口由「消息长按 / 会话菜单 / 请求卡片」三处收敛为**两处应用内路径**（会话菜单 + 请求卡片），另保留设置内 Abuse 邮箱。会话菜单仍在会话内可达；Apple 1.2 的 UGC 举报入口不断档。`ui.md` §2.3 中「三个位置是合规要求」的表述需改为两处路径说明（阶段 4 文档同步）。

### 2.2 点击预算（自进入当前页面起计）

| 路径 | 操作序列 | 点击 |
|---|---|---|
| 会话内举报地址（主路径） | 打开会话后：`⋯`（1）→ `Report conversation`（1）→ 选择分类即提交（1） | **3 点击**（含从 Chats 打开会话共 4 点击） |
| 消息请求举报 | Chats（1）→ Message requests（1）→ `Report`（1）→ 选择分类（1） | **4 点击**（已在 Requests 页为 2 点击） |
| 请求卡过滤折叠态举报 | 同上 | 同上 |
| 举报同时拉黑 | 先勾 `Also block this person`（+1 点击，不增加提交步骤），再选分类 | +1 点击 |
| 消息 Copy | 长按消息（手势，不计点击）→ `Copy`（1） | 1 点击 + 1 长按 |
| 消息 Report | — | **已删除** |

> 说明：`ui.md` 旧表把从 Chats 打开会话计为 1 点击，故旧会话级写为 4 点击；本稿明确区分「会话已打开 3 点击 / 从 Chats 4 点击」，原型点击表按统一口径落盘。

---

## 3. ReportSheet（CH-04）交互规格

### 3.1 Props / 数据形状（共享 UI 契约）

- `ReportSheet` props 去掉 `target`、`messageSummary`、`allowEvidence`；保留 `core`、`t`、`locale`、`address`、`peerNickname`、`demoSubmit`、`demoBlock`、`onBlocked`、`onSubmittingChange`、`onClose`。
- 调用时固定提交 `{ peer: address, category }`；不再传 `messageId`、`includePlaintext`、`envelope`、`sentAt`。
- `target` 行只调用 `reportPeerTargetLabel(peerNickname, address)`：有昵称显示 `昵称 · 短地址`，无昵称只显示短地址；**不出现完整地址、消息引文、媒体摘要**。
- `ChatScreen` 的 `reportTarget` 收敛为仅 peer（`{ peer: address } | null` 或等价），删除 `reportAllowEvidence`、`reportMessageSummary`；`settlePeerBlocked(reportTargetRef.current !== null)` 保留，避免举报页同时对拉黑结算竞态回归。
- `RequestsScreen` 继续传递 `address` / `peerNickname`；不再传 `target` / evidence 相关 props。
- `submitReportFlow` 去掉 message target、includePlaintext 与 `INVALID_INPUT`「消息→地址」自动回退逻辑；任何错误按错误码就地提示，不自动重试。
- `reportText.ts` 删除 `reportEvidenceAvailable`、`reportMessageQuote`；保留 `formatReportTime`、`reportCategoryLabel`、`reportPeerTargetLabel`。

### 3.2 默认态结构（Quiet Dock `sheet-dock`，自下而上）

1. **Sheet handle**（装饰）
2. **Header**：`Report` / 中文「举报」+ ghost `Close` /「关闭」
3. **Target 行**：`Target: Mira · KL1QYP…` /「举报对象：Mira · KL1QYP…」；短地址占位，不显示完整地址
4. **Lede**（仅地址口径，新文案）：`Keel can’t read your messages. A report targets this address; the category is recorded with it.` /「Keel 读不到你的消息。举报只针对这个地址，分类信息仅作记录。」
5. **分类区**（2×2，独立按钮，选择即提交）：`Spam` / `Harassment` / `Child sexual abuse material` / `Something else`；zh 对应「垃圾信息 / 骚扰 / 儿童性虐待内容 / 其他问题」。**不再有**证据勾选、引文行、消息目标提示；4 类同一视觉权重，无 csam 单独强调。
6. **`Also block this person` /「同时拉黑此人」** 勾选行（`aria-pressed`，默认关；无 `blockAdd`/`demoBlock` 能力时隐藏，沿用现状）。位置保持分类下方、提示上方，避免无谓布局回归。
7. **提示**：`Choosing a category submits immediately.` /「选择分类后立即提交。」
8. 底部安全区按现有 sheet 规范（Qi Dock / 键盘避让不变）。

> 无证据勾选后，垂直空间自然收紧；不新增占位说明或图标。分类按钮维持 44px 最小触控高度、`role="group"` 与可读名称（含完整分类名）。

### 3.3 状态与行为

| 状态 | 视觉 / 布局 | 交互与焦点 | 文案 |
|---|---|---|---|
| 默认 | 见 3.2 | 初始焦点在 dialog 内；选中分类即提交，无二次确认；`useDialogFocus` 维持 | 新 lede |
| Also block 已选 | 勾选态 `--accent` 边框/勾；分类按钮不变 | 提交时先提交举报，再执行本地拉黑；**拉黑失败不回滚举报回执** | 不变 |
| 提交中 | 分类按钮、Also block、Close 全部禁用；保留 sheet 不关闭；可选 `role="status"` 提示 | Escape / 系统返回 / 点击遮罩不关闭（沿用提交锁定）；`onSubmittingChange(true)` 通知父层 | `Sending report…` /「正在提交举报…」 |
| 失败（网络） | 就地 `--danger` `role="alert"`，留在面板；控件恢复可用 | 可重选分类重试；不自动回退/重试 | `Network error. The report wasn’t sent.` + `Choose a category to try again.` |
| 失败（INVALID_INPUT） | 同上 | 同上；旧消息→地址自动回退逻辑已删除 | `That report couldn’t be sent.` + `Choose a category to try again.` |
| 失败（通用） | 同上 | 同上 | `The report didn’t go through.` + `Choose a category to try again.` |
| 举报限流（RATE_LIMITED） | 就地 `--danger` + 倒计时 `role="status"`；分类、Also block、Close 禁用；倒计时期间不显示 retryHint | 倒计时结束清除限流状态并恢复控件；无可用的 `retryAfterMs` 不启动倒计时、不锁控件（沿用实现） | `Too many reports. Wait before trying again.` / `You can try again in 0:42.`（zh 对应） |
| 回执 | 同层替换为 `Report received`；仍走 Quiet Dock 结构；Close 顶栏 ghost + `Report received` 标题；`Report ID` / `Received at` 两行标签+值 + `receiptNote` + 主按钮 `Done` | 进回执后焦点到 `Done`；`Done`/Close 关闭面板 | 回执标题/标签不变；`receiptNote` 改「automated checks」；ID 占位值仅原型示例 |
| 回执 + blockFailed | 回执保留，附 `--danger` `role="status"` 提示，不隐藏回执 | 提示仅陈述失败；不承诺本页重试（回执页只有 Done，无拉黑重试控件），不指向会话菜单 | `The report was submitted, but blocking failed.` /「举报已提交，但拉黑失败。」 |

**明确删除的旧状态/分支**：
- `includePlaintext` 切换、`messageTarget` 判断、`reportMessageQuote` 引文、`allowEvidence` 逻辑、媒体不可附明文的提示。
- 消息目标 `INVALID_INPUT` 自动回退 peer 的重试与 `if (!messageTarget) throw` 分支。
- 任何「证据 / 明文 / 消息正文字段」i18n 键（见文案表）。

### 3.4 无障碍与输入

- 分类按钮为真实 `<button>`，完整分类文本即可读名称；禁止只用颜色/图标区分。4 类同等，无 `aria-pressed` 选中态（选择即提交）。
- `Also block this person` 保持可聚焦按钮/复选框语义（`aria-pressed`），禁用态同步 `disabled`。
- 提交中：控件全部 `disabled`，`Close` 禁用；提交锁定期间不响应 Escape/系统返回/遮罩关闭。
- 错误 `role="alert"`；`sending`、限流倒计时、回执、blockFailed 用 `role="status"`；回执出现后焦点移到 `Done`。
- 200% 字体缩放 / 动态字体：分类按钮可折行，完整显示 `Child sexual abuse material / 儿童性虐待内容`，不截断。触控 ≥44×44；颜色仅用语义 token（`--danger-ink` 等），对比度沿用现有设计系统。
- 离线：从会话/请求卡打开面板后选分类提交返回 `NETWORK` 错误并留在面板；不预先禁用入口（沿用现状）；请求卡离线时写操作入口本身禁用（不改变既有请求卡逻辑）。

### 3.5 演示模式

- Demo 构建复用同一 `ReportSheet`，无证据选项；`demoSubmit` 改新形状 `{ peer, category }`；`Simulate: report block failure` 分支保留，仅验证回执 blockFailed。

---

## 4. 处置对外表现（禁言 / 永久封禁）

### 4.1 原则

- **零新 UI**：不新增禁言/封禁页面、弹窗、横幅、toast、倒计时、原因或剩余时间；不预禁 composer / 发送按钮 / 新建会话入口。
- **同一通用失败**：`muted`（`muted_until > now`）与 `banned` 调用 `POST /v1/messages` 均返回与普通限流同形的 `rate_limited` 429（固定 `retryAfter` 1h，不区分原因）。客户端 429 走现有通用错误路径。
- **fail-closed**：`enforcement` 读取/判定失败按拒绝外发处理（不放行），不暴露原因；统一返回通用 `rate_limited` 429（固定 `retryAfter` 1h），不返回 5xx/内部原因，内部记日志；以 Cloudflare 独立评审结论为准，如有调整由架构师统一协调。

### 4.2 客户端既有表现（不新增文案）

| 场景 | 客户端路径 | 对外表现 |
|---|---|---|
| 已移除处理：会话内发送文字 | `sendQueue` / outbox | 乐观气泡 → 失败态气泡 + `Couldn’t send. Try again. / 发送失败，请重试。` + Retry；composer 保持可用；无原因说明 |
| 会话内发送图片/语音 | 媒体队列 + 发送 | 媒体上传（`/v1/media`）不单独门禁；最终 `/v1/messages` 被拒后走既有 `Couldn’t send the photo. Try again. / 图片发送失败，请重试。` 等通用失败；不新增原因 |
| 新建会话发送首条请求 | `NewChatScreen` 步骤 2 | 就地显示 `newChat.failed`「Couldn’t send. Try again. / 发送失败，请重试。」；保留输入；不跳转、不显示原因 |
| 登录 / 收信 / 读取历史 | — | 不受影响，正常可用 |
| 拉黑场景（`BLOCKED`） | 既有 `blockedSend` / `newChat.blocked` | 完全不变；与举报处置是两条路径，不得混用标签/文案 |
| 举报限流（10/min、50/day，csam 免日限） | ReportSheet | 保持现有倒计时与错误文案不变，与发送处置无关 |

> 结论：从用户视角，被禁言/封禁与普通发送失败无法区分；本批只改服务端语义与举报入口/表单，不改发送失败 UI 或 UI 错误分类。产品/审核说明同步口径见阶段 4。

---

## 5. 文档 / 原型影响面（阶段 4，Steven 单写）

| 文件 | 当前位置 / 内容 | 同步改动 |
|---|---|---|
| `docs/design/ui.md` | 顶部 2026-12-24 注记、§2.3「在会话内举报一条消息」、§2.15 Quiet Dock/ReportSheet、§3 消息菜单/报表、§9 合规入口、§13.4 交付状态；另核对媒体「举报」动作行 | 标题改「举报地址（会话 / 请求卡）」；路径表删消息级与明文行；改为 2 类入口（会话菜单/请求卡）+ Abuse 邮箱；CH-05 仅 Copy；ReportSheet 去引文/证据/明文，列新 lede、状态表、无障碍；§9 合规入口改两处路径；§13.4 增「2026-12-25 举报简化」批次与实现状态（阶段 0–4） |
| `docs/design/prototype.md` | CH-01/02/04/05/07/08 流程、§4.3 陌生请求、§4.4 会话内举报、点击预算表、§7.1 其他产品口径（ReportSheet 对齐说明）；文首设计口径 | mermaid 去 `Attach evidence`、消息 Report 分支；§4.4 标题改「会话内举报地址」；描述去引文/证据，只留 peer 目标；CH-05 仅 Copy；ReportSheet 新 lede 与删除项；点击表改「举报请求 3 从 Chats / 2 已打开」「举报会话 3（已打开）/ 4（从 Chats）」「会话内举报消息」行删；文首注记加 2026-12-25 举报简化 |
| `docs/design/prototype/index.html` | **不存在**（`prototype.md` 文首/§9：2026-12-20 用户指示已删除） | 不重建旧原型；以新 `docs/design/report-simplification-hifi-20261225.md` + `.html` 为举报界面依据；总架构师设计结论中的该路径需按实际删除处理 |
| 新 `docs/design/report-simplification-hifi-20261225.md` / `.html` | 本送审稿 | 放行后落盘，记录最终文案、状态与实现核对；高保真沿用 Navy/Ice/Signal token、明暗主题、zh/en，含状态与禁言/封禁通用表现、验收清单 |
| `docs/contract/account-report-v1-draft.md` | §1 当前 v14/66/24 口径、target/includePlaintext/证据/明文/回退 | 顶部版本行升 **v15 / 命令 66 / 事件 14 / 错误码 24**；§1.1 DTO `{ peer, category }`；删 ReportTarget/includePlaintext/证据/回退；§1.3 改最小计数、去 R2/report_access_log、无 180 天清理；HTTP 映射 `{peer, category}`、旧键 400；§2.3 账号删除保留范围改为最小 reports + address_enforcement（无 access_log）；§2.4 错误表同步（无证据/明文相关 INVALID_INPUT）；新增条款版本说明：本批同步 `TERMS_VERSION` 1→2（TS/Rust 两侧），既有安装升级后由既有 terms 门禁重新接受，条款/隐私生效日期 2026-12-25 |
| `docs/contract/ipc-matrix.md` | 顶部当前基线 `v14 / 66 / 24` 与 §1.2 terms 行 `当前基线 66 / v14` | 如保持当前快照：基线更新为 v15 / 66 / 24，并在 terms 行注明 `TERMS_VERSION=2` 与升级重新接受；历史版本表述保留 |
| `docs/product/requirements.md` | 75 行（拉黑/举报入口）、127 行（内容安全依赖）、252 行（举报模型）、292–302（10.2 全文）、313–316（10.3 过滤）、325–338（10.6 合规/审核备注）、346（删除范围）、371–381（运营/隐私）、404–408（10.14 CSAM）、417（10.15 表） | 10.2 重写：两处入口、仅地址、4 分类仅记录、X=3/Y=5/24h/清零/cron、通用限流、无证据/R2/180 天、最小行保留；10.3 不变（只核对）；10.6 审核备注去「主动附带明文」，改地址级举报与通用失败，并注明 `TERMS_VERSION=2`、升级后既有门禁要求重新接受 v2、条款/隐私生效日期 2026-12-25；`346` 删除范围改最小 reports/address_enforcement；条款/隐私覆盖改「分类、时间、哈希、保留策略」；10.14 CSAM 改「四分类同等自动处置，不保留证据；零容忍与法定报告义务待法务」；10.15 状态表更新；252 行、127 行同步 |
| `docs/tech/requirements.md` | 2.5.3+ 举报/证据/限流/数据保留、2.5.7 条款接受、账号删除保留范围、审计/访问日志章节 | 与设计结论/契约对齐：DTO v15、0020 迁移（不迁旧计数、映射旧 enforcement、drop access_log）、阈值与重置、每日 cron、legacy R2 清理、fail-closed、不 180 天清理、无 R2 写入；删除证据/明文/envelope/16 KiB/7 天消息记录推导/CSAM 单独分支表述；2.5.7 注明 `TERMS_VERSION=2`（1→2）与已有安装升级后重新接受行为、生效日期 2026-12-25 |
| `docs/design/block-unblock-hifi-20261224.html` / `.md`、`block-unblock-ui-brief-20261224.md` | G1 社区准则与举报示例段、4 处 i18n 行号引用；also-block 复用描述 | 同步新社区准则中英段落（含 `not message content` /「不含消息内容」）与行号；核对 also-block 仍指向 ReportSheet 同一确认/Toast，删除「举报可附明文」残余；`.md` 与 brief 中如有引用同步 |
| `docs/design/contact-hifi-20261221.md` / `.html` | 仅说明举报/拉黑留在会话菜单，未写 ReportSheet 证据 | 核对后无需改行为；可在文首/相关处补举报简化稿交叉引用（不强制） |
| `docs/acceptance/**`、`_meta/acceptance-plan-*.md` | 旧举报验收口径（三入口/证据） | 阶段 4 同步下一批验收清单（待主 PM 指定具体验收单）；本批先列验收点（§8） |
| `packages/ui/src/i18n.ts` | 举报/隐私/条款/社区准则/回执等；`onboarding.docs.terms.meta` 与 `privacy.meta` 当前 2026-12-16 | **由阶段 3 共享 UI 写者按文案表落盘**（含 `meta` 生效日期改 2026-12-25，文案表 §8）；Steven 不并发写同一文件 |
| `packages/ui/test/termsAcceptance.test.ts` | 129 行断言 `TERMS_VERSION === 1` | 阶段 3 共享 UI 写者改断言为 2，并补升级后未接受 v2 被门禁拦截、接受后可用的用例（`Onboarding.tsx` 已渲染 `meta`，无需改组件结构） |
| `packages/ui/test/chatQuietDockStage2.test.ts` | 导入 `reportMessageQuote`、断言 `messageSummary`/`includePlaintext`（82–103）、读 `t.report.thisMessage`（208）、测试 `reportMessageQuote`（252–258） | 阶段 3 写域 A 同批修改：删除旧 quote/evidence/thisMessage 断言与导入；否则 UI typecheck 直接失败 |
| `packages/ui/test/chatQuietDock.test.ts` | 360 行断言 `allowEvidence={reportAllowEvidence}` | 阶段 3 写域 A 删除该旧断言，改验证无 evidence 传参/消息菜单仅 Copy |
| `packages/ui/test/settingsDocs.test.ts` | 68–69 精确断言 `meta` 为 Dec 16；257 行隐私 legal fence 断言含 `child sexual abuse material` | 阶段 3 写域 A：meta 断言改 Dec 25（中英）；隐私 fence 改为新条款短语（如 `automated thresholds` / `do not collect message content`），或保留 CSAM 断言于 terms/community；不得静默变红 |
| `client/ios/src-tauri/src/core.rs`、`client/android/src-tauri/src/core.rs`（测试段） | iOS 10127–10133 / Android 14884–14890 仍构造 `ReportSubmitRequest { target, include_plaintext }` | 阶段 3 写域 B/C 各自由桥接写者同步更新构造为 `{ peer, category }`（与 `client/*/src/core.ts` 同批），否则对应 `cargo test` 失败 |
| `site-keel/privacy/index.html`、`terms/index.html`、`support/index.html` | 英文/中文隐私举报、条款 CSAM、支持页举报与旧 24h 冷却、生效日期 2026-12-16 | **总架构师已授权归入阶段 4 Steven 单写（静态 HTML 文案，不含部署）**；按文案表 §3–§5 与 §8 同步（support 旧 24h 冷却一并修、生效日期改 2026-12-25）；写前先看 `git status` 确认无并发写者，最终汇报列出三文件 |

---

## 6. 高保真原型索引

`/tmp/keel-report-simplification-hifi-20261225.html`（放行后落盘 `docs/design/report-simplification-hifi-20261225.html`）：

- **A1** CH-08 会话菜单：Report conversation 保留。
- **A2** CH-05 消息菜单：仅 Copy（no Report）。
- **A3** CH-01 Requests：普通卡 Accept / Report / Reject 与过滤卡 Show / Report / Block，Report 保留。
- **A4** CH-04 Report sheet 默认态（可交互；点分类演示 submitting → receipt，Also block 可切换）。
- **B1** 提交中（控件与 Close 锁定）。
- **B2** 网络失败 / 举报限流（错误与倒计时，控件禁用）。
- **B3** 回执（Report ID + Received at + receiptNote + Done）。
- **B4** 回执 + blockFailed。
- **C1** 会话内被限流/禁言/封禁发送：既有失败气泡 + Retry，无原因。
- **C2** 新建会话首条请求失败：`Couldn’t send. Try again.`，无原因。
- 工具栏支持深/浅色、中/英、减少动效；全稿只用占位地址 `KL1QYP…`，回执 ID 为假值 `RPT-7F3K9Q2M`。

---

## 7. 分阶段实现计划与子会话写域

### 阶段 0（历史，2026-12-25 已完成）：只读评审

- 交付本 UX 规格 + 文案表 + 高保真 + 实现计划；**不写主树**。
- 送 Vera 复核设计与高保真/文档；总架构师核对与设计结论一致。
- 主 PM 确认后已放行落盘（2026-12-25）；本阶段只读评审已完成，设计稿已落盘。

### 阶段 1：契约 + 内核/session（单写）

- 执行：Nova（既有契约/内核单写惯例）；评审：Rhea。
- 写域：
  - `packages/contracts/src/report.ts`
  - `packages/contracts/src/version.ts`（**`CONTRACT_VERSION` 14→15**）
  - `packages/contracts/src/terms.ts`（**新增**：`TERMS_VERSION` 1→2）
  - `packages/contracts/scripts/check-contracts.mjs`（**expectedVersion 14→15**）
  - `crates/keel-contracts/src/{report,terms,lib}.rs`（`lib.rs` `CONTRACT_VERSION` 14→15 及 tests 断言同步；`terms.rs`：`TERMS_VERSION` 1→2）
  - `crates/keel-session/src/messaging/report.rs`
  - 相关既有测试（`crates/keel-session/src/messaging/stage_tests.rs` report 段、contracts 测试）
- 内容：`ReportSubmitRequest = { peer, category }`；删除 `ReportTarget`/`includePlaintext`/sentAt/envelope 处理与明文/16 KiB/local message 读取；`CONTRACT_VERSION` 14→15（`version.ts:1`、`crates/keel-contracts/src/lib.rs:30`，`:56` 断言同步）、`check-contracts.mjs:78` expectedVersion 14→15、`packages/contracts/src/version.ts` 必须同批改；命令 66 / 事件 14 / 错误码 24 不变；保留 peer 校验/禁自我举报/require_network；`ReportSubmitResponse` 不变。
- **条款版本（架构师必须补充项）**：`TERMS_VERSION` 1→2；`contract_dump` 输出 `termsVersion: 2`；`check-contracts.mjs` 现有 TS/Rust 一致性校验自动通过；DTO/命令/事件/错误码不变，不改 UI 代码；已有安装的 `acceptedVersion=1` 与 `currentVersion=2` 触发既有 `termsGateVisible` 门禁，由 `TermsGate` 要求接受或导出/删除，接受后写入 v2 正常使用。`packages/ui/test/termsAcceptance.test.ts` 不在阶段 1 写域，由阶段 3 共享 UI 写者改为断言 2 并补升级门禁用例。
- 完成标准：`check-contracts.mjs`（含 `termsVersion` 2 一致）、`contract_dump` `termsVersion: 2`、`cargo test -p keel-contracts`、`cargo test -p keel-session` 定向 report 用例通过（主 PM 跑），Rhea 评审 PASS。
- 依赖：先定契约类型；阶段 2/3 以新类型开发，不并发改阶段 1 文件。

### 阶段 2：服务端（单写，Steven 子会话 A）

- 执行：**Steven 侧一个服务端实现子会话（单写）**；评审：**Cloudflare PM / david 独立只读评审（实现者不自评）**；定向测试由主 PM 跑。
- 写域：
  - 新增 `server/migrations/0020_report_rework.sql`
  - `server/src/reports.ts`
  - `server/src/enforcement.ts`
  - `server/src/config.ts`
  - `server/src/index.ts`
  - `server/src/account-delete-worker.ts`
  - `server/test/reports.test.ts`、`server/test/enforcement.test.ts`、`server/test/account-delete*.test.ts`、迁移相关测试
- 实现要点（开工简报另发子会话）：
  1. 0020：重建最小 `reports`（`report_id/category/reporter_hash/reported_address/created_at`、`UNIQUE(reported_address, reporter_hash)`），**不迁移旧 reports 计数**；重建 `address_enforcement`（`address/state/muted_until/created_at/updated_at` 约束），旧未到期行映射为 `muted` 并沿用旧 `until`，旧到期行丢弃；drop `report_access_log` 与旧证据列。
  2. `handleReport`：HMAC/限流保持（10/min、50/day、csam 免日限）；解析 `{peer, category}`、`parseAddress`、禁自我举报、多余键 400；先惰性清零（`state='muted' AND muted_until <= now` 时删该地址 reports + enforcement）；`INSERT OR IGNORE`，重复举报返回既有 `report_id`、不推进计数/不改 `created_at`；评估：banned 跳过；COUNT ≥5 → banned 永久；≥3 且无 active mute → muted now+24h（禁言期内不延长）；4 类同路径；不访问 R2。
  3. `enforceOutboundPolicy`：无行放行；banned/muted 且未到期 → `rateLimited(1h)` 429 `rate_limited`；muted 到期只读放行；读取/判定失败 **fail-closed 拒绝外发**并记日志，统一返回通用 `rateLimited(1h)` 429（不返回 5xx/不泄露原因）；仅 `/v1/messages` 调用点，登录/收信/拉黑/资料不加门禁，`/v1/media` 不单独加。
  4. 每日 cron `cleanupReportState(env, now)`：分批清过期 muted 的 reports+enforcement；legacy R2 `MEDIA.list({prefix:"reports/"})` 分批删至空；不再 180 天清理、不清 banned、不清未达阈值地址。
  5. `account-delete-worker` 保留最小 reports 与 enforcement，删除 report_access_log 清理与测试。
- 完成标准：定向服务端测试（新 reports/enforcement/迁移/account-delete）通过，Cloudflare 独立评审 PASS；不 build/不部署。

### 阶段 3：共享 UI + 双端桥（按文件范围并发，无重叠）

- **写域 A（共享 UI，Steven 子会话 B 单写）**：`packages/ui/src/{ReportSheet.tsx,ChatScreen.tsx,RequestsScreen.tsx,requestsFlow.ts,devCoreClient.ts,reportText.ts,types.ts,i18n.ts}` 及 `packages/ui/test/*`（定向 `reportUi` / `requestsFlow` / `requestsReportP1P2` / `chatQuietDock` / `chatQuietDockStage2` / `settingsDocs` / `termsAcceptance` 等）；评审：**bob（共享 UI/Android）+ Vera（文案一致性）**。
  - 按 §3 收敛 ReportSheet/ChatScreen/RequestsScreen/flow/reportText/devCoreClient/types；消息菜单仅 Copy；保留会话菜单/请求卡 Report 与 `settlePeerBlocked`；提交固定 `{peer, category}`；按文案表落盘 i18n（含隐私/条款/社区准则/回执与生效日期 2026-12-25；`blockFailedNote` 去本页重试承诺），删除 `evidenceLabel`/`thisMessage`、保留 `report.report`。
  - 将 `packages/ui/test/termsAcceptance.test.ts:129` 的 `TERMS_VERSION` 断言由 1 改为 2，并补「已有 acceptedVersion=1 升级到 currentVersion=2 时 `termsGateVisible` 拦截、接受 v2 后放行」用例；`Onboarding.tsx` 的 `meta` 渲染无需改结构。
  - 同批改测试：`chatQuietDockStage2.test.ts` 去 `reportMessageQuote` 导入/`messageSummary`/`includePlaintext`/`thisMessage` 断言；`chatQuietDock.test.ts:360` 去 `allowEvidence` 断言；`settingsDocs.test.ts:68-69` meta 改 Dec 25、`:257` 隐私 legal fence 更新为新隐私短语（如 `automated thresholds` / `do not collect message content`；CSAM 零容忍保留在 terms/community 断言）；`requestsReportP1P2.test.ts` 核对 blockFailedNote 断言。
- **写域 B（iOS 桥）**：`client/ios/src/core.ts`、`client/ios/src-tauri/src/core.rs`（测试段 10127–10133 等）及测试 — 建议 Nova；评审 Rhea；`report_submit` 参数新形状、去旧字段引用。
- **写域 C（Android 桥）**：`client/android/src/core.ts`、`client/android/src-tauri/src/core.rs`（测试段 14884–14890 等）及测试 — 建议 Kian；评审 bob；同上。
- 依赖：阶段 1 契约类型先落；阶段 2 与阶段 3 无文件重叠，可并行；A/B/C 三写域文件不重叠（仅共享阶段 1 类型包）。若主 PM 要求全部由 Steven 子会话承接，可另开 iOS/Android 桥子会话按写域单写，但不得与 Nova/Kian 同时写同一文件。
- 完成标准：`node --test packages/ui/test/{reportUi,requestsFlow,requestsReportP1P2,chatQuietDock,chatQuietDockStage2,settingsDocs,termsAcceptance}.test.ts` 等定向、`npm run typecheck --workspace @keel/ui`、双端 typecheck 与桥接 Rust 定向测试（`client/ios/src-tauri`、`client/android/src-tauri`）、`git diff --check` 由主 PM 跑；bob/Rhea/Vera 评审 PASS。
- **注意**：Steven 会话自身不改代码、不跑构建；服务端/共享 UI 由上述执行子会话落盘，Steven 只出规格、文案、计划与协调。

### 阶段 4：文档 / 高保真 / 站点文案（单写，Steven）

- 执行：Steven 会话；评审：Vera PASS。
- 写域：§5 所列 `docs/design/**`、`docs/contract/{account-report-v1-draft,ipc-matrix}.md`、`docs/product/requirements.md`、`docs/tech/requirements.md`、`docs/design/report-simplification-hifi-20261225.*`、`block-unblock` 高保真 G1 文案；以及 `site-keel/{privacy,terms,support}/index.html`（总架构师已授权归入本阶段单写，静态 HTML 文案不含部署；写前先看 `git status` 确认无并发写者，最终汇报列出三文件）。同步更新条款/隐私生效日期为 2026-12-25，并在 contract/product/tech 注明 `TERMS_VERSION=2`。
- 时点：主 PM GO 后先落盘设计/高保真与文档草案；各阶段实现完成并评审 PASS 后回填实现状态与交付摘要，Vera 最终 PASS。

### 门禁与收口

- 每阶段完成 → 独立评审 PASS/意见回填（评审意见逐条处理或说明不采纳）→ 主 PM 放行下一阶段。
- 不 commit / 不 push / 不构建 / 不装设备；全部完成后主 PM 统一收口与定向测试/构建。
- 实现评审必须独立：服务端由 Cloudflare PM/david 只读评审，实现者不自评；契约/内核 Rhea；共享 UI/Android bob；文档/高保真 Vera。

---

## 8. 验收检查点（供阶段 3/4 与下批验收）

### 8.1 入口与表单

- [ ] 消息长按/右键菜单只有 Copy，不含 Report；空文本/媒体 Copy 禁用；无 Reply。
- [ ] 会话标题菜单含 Report conversation；请求卡普通态/过滤态均含 Report；设置 Report abuse 仍在。
- [ ] ReportSheet 仅显示 `Target: 昵称 · 短地址`（无昵称只短地址），无完整地址、无消息引文、无证据勾选、无明文选项。
- [ ] 4 分类按 2×2 完整显示，选择即提交；csam 与其他分类视觉/处置一致。
- [ ] Also block 勾选→发送后回执正常；拉黑失败回执保留并显示仅陈述失败的 `blockFailedNote`（「举报已提交，但拉黑失败。」），无本页重试控件；Done/Close 均可关闭回执。
- [ ] 提交中控件与 Close 锁定，返回/遮罩不关闭；失败可重选分类重试；限流倒计时禁用并恢复。
- [ ] 回执 `{reportId, receivedAt}` 正常；无证据/明文/消息字段进入请求或日志。
- [ ] `report.lede` / `receiptNote` / 错误文案与文案表一致；`evidenceLabel`、`thisMessage` 已删除且无残留消费者；`report.report` 保留。

### 8.2 服务端与客户端边界

- [ ] `POST /v1/report` 只接受 `{peer, category}`，旧键一律 HTTP 400 `invalid_request`（→ IPC `INVALID_INPUT`）；重复举报同人只计 1。
- [ ] 3 个不同举报人 → `muted_until=now+24h`；第 4 人不延长；第 5 人 → 永久 banned；禁言到期后下一次举报从 1 重新计；每日 cron 清过期 muted+reports，不清 banned。
- [ ] banned/muted 发送 `/v1/messages` 返回与普通限流同形 429（固定 1h），不泄露原因；登录/收信/拉黑/资料不受影响；`/v1/media` 不单独拦截。
- [ ] 客户端会话发送失败气泡/新聊 `newChat.failed` 与普通失败一致，无禁言/封禁专属 UI 或预禁 composer。
- [ ] fail-closed 场景统一返回通用 429（`rate_limited`，1h）并记日志、不泄露原因，不返回 5xx；Cloudflare 独立评审确认实现。
- [ ] 0020 不迁旧 reports 计数、旧未到期 enforcement 映射 muted、旧 R2 reports/ 由每日 cron 清理、`report_access_log` 删除、无 180 天清理。
- [ ] 隐私/条款/社区准则/帮助文案中英与站点三页同步；无 `evidence/plaintext/envelope/180 days/24-hour cooldown` 旧举报口径残留（昵称 envelope 等无关段落除外）；条款去 `suspend` 措辞、隐私写「禁言到期后清除」。

### 8.3 条款版本与生效日期

- [ ] `packages/contracts/src/terms.ts` 与 `crates/keel-contracts/src/terms.rs` 的 `TERMS_VERSION` 均为 2；`check-contracts.mjs` 通过；`contract_dump` 输出 `termsVersion: 2`；命令仍 66 / 事件 14 / 错误码 24。
- [ ] 已有安装（本地 `acceptedVersion=1`）升级到当前包后，解锁后显示既有 `TermsGate`（不接受则只能导出/删除，不能继续）；接受后 `acceptedVersion=2` 并可正常使用；缺失记录 grandfather 路径不变；无新增 UI/命令。
- [ ] 应用内条款与隐私 `meta`、站点 terms/privacy 生效日期均为 2026-12-25（如发布日变更，四处统一同步）。
- [ ] `packages/ui/test/termsAcceptance.test.ts` 断言更新并通过；contract/product/tech 文档已注明 `TERMS_VERSION=2`。
- [ ] 定向测试/typecheck 名单与文件同步：`reportUi.test.ts`、`requestsFlow.test.ts`、`requestsReportP1P2.test.ts`、`chatQuietDock.test.ts`、`chatQuietDockStage2.test.ts`（去 reportMessageQuote/thisMessage/messageSummary/includePlaintext 断言）、`settingsDocs.test.ts`（meta 改 Dec 25；隐私 legal fence 更新）通过；`npm run typecheck --workspace @keel/ui`；双端 Rust 桥测试改 `{ peer, category }` 后编译/测试通过。

---

## 9. 送审状态与剩余确认

**总架构师已通过（2026-12-25）**：设计结论/主 PM 修正一致；必须补充 `TERMS_VERSION 1→2` 已纳入 §1.1(7)、§5、§7 阶段 1/3/4 与 §8.3；文案小修已回填（条款去 `suspend`、隐私改 `cleared after the mute expires`）；高保真/原型路径已确认。

已解决：
1. **fail-closed 形状**：统一返回通用 `rate_limited` 429（`retryAfter` 1h，内部记日志），不返回 5xx/原因；以 Cloudflare 独立评审结论为准，如有调整由架构师统一协调。
2. **`docs/design/prototype/index.html` 已删除**：新 `docs/design/report-simplification-hifi-20261225.md/.html` 为举报界面依据，不恢复旧原型；设计结论已改。
3. **`site-keel/` 写域**：主 PM 已授权架构师协调，归入阶段 4 Steven 单写（静态 HTML 文案，不含部署）；写前查 `git status`，最终汇报列出三文件。
4. **隐私/CSAM 法务点**：按稿如实披露，列为对外发布前主 PM/法务确认项，不阻断本批；架构师写入主 PM 汇总。

**Vera 首轮复核（2026-12-25）**：FAIL（4 P1 / 5 P2 / 2 P3，无 P0），已全部修订为 v1.2：
- P1-1：`blockFailedNote` 改仅陈述失败（无本页重试控件），同步删 UX「本页重试」与 B4 文字；高保真 B4 补 `role="status"`。
- P1-2：阶段 1 写域补 `packages/contracts/src/version.ts`，明确 `version.ts:1` / `lib.rs:30,56` / `check-contracts.mjs:78` 14→15。
- P1-3：阶段 3 写域 A 补 `chatQuietDockStage2.test.ts`、`chatQuietDock.test.ts`、`settingsDocs.test.ts`（meta 日期与 privacy legal fence）；写域 B/C 补 `client/{ios,android}/src-tauri/src/core.rs` 测试段；§5/§7/§8.3 同步。
- P1-4：高保真 C1（Retry/composer Attach/textarea/Send）、C2（textarea/Send request）、B3/B4（Close）与 A1/A2/A3 可用控件不再 `disabled`；B1/B2 锁定态保持禁用。
- P2：文案表顶部 site-keel 归属改阶段 4 单写；社区准则改 `record only the category, not message content` /「仅记录分类信息（不含消息内容）」；A4 demo Close/Done 与 Also block 状态同步/重置。
- P3：标题/状态统一 v1.2；§4.1 fail-closed 统一 429/1h；C1 图注按文字/图片/语音分别既有文案。

仍需 Vera / 主 PM 确认：
1. **Vera 复核**：v1.2 修订稿（含 `TERMS_VERSION=2`、生效日期 2026-12-25、blockFailedNote、目标测试与高保真可用控件）；请按 P0/P1/P2 给 PASS 或修改点。
2. **条款/隐私文案**：法务确认留待对外发布前（含保留期与 CSAM 法定报告义务）。
3. **生效日期**：暂定 2026-12-25；若正式发布日不同，发布前统一更新应用内/站点四处。
4. **验收单**：本批验收点见 §8；是否纳入下一版验收单或另行下发由主 PM 确认。
