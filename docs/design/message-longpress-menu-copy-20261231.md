# 长按消息菜单 · 中英文案表（阶段 0 设计定稿）

- 日期：2026-12-31
- 状态：**设计定稿（Vera 唯一写者，待 Steven 只读评审）**；评审通过前不编码、不 commit。
- 需求基线：`_meta/message-longpress-menu-requirements-20261231.md`（v3，216 行，sha256 `f00ddececb90942f078cbd744052fd6c676acd38d5350ee6194c26e3a48735d1`）
- 技术设计：`_meta/message-longpress-menu-tech-design-20261231.md`（**v6**，363 行，sha256 `8b4b05ff4307364df2f3fd982cba1884673ece013e60235392ecf9528793a7d8`）
- 高保真：`docs/design/message-longpress-menu-hifi-20261231.html` / `.md`
- **2027-01-02 修订（引用图片缩略图 + 点击预览；0.3.82）**：新增 `chat.quotePhotoPreview`（en `Preview quoted photo` / zh「预览引用的图片」）作为引用缩略图按钮的 `aria-label`；§2、§5.2、§6、§8、§9 已就地标注。完整文案矩阵见 `docs/design/quoted-image-thumbnail-copy-20270102.md`。

## 1. 口径

- 仅新增下列 `Strings.chat` 文案；其余复用既有共享 key，避免重复造词。
- 英文统一使用弯撇号 `’`；中文使用全角标点；不使用 emoji、不使用「帐户 ID / 账号 ID」，统一「地址 / 复制地址」。
- 菜单无删除项、无表情回应条、无转发/编辑/撤回；详情页无删除、无已读回执、无内部 message id、无入站入库时间。
- 不把消息正文、完整地址、message id 拼入错误/日志/Toast；详情页地址是唯一按需求展示完整地址的位置（来自本地已持久化字段，不写日志/证据）。
- 引用只保存目标消息 id；引用条/引用块展示的发送者与摘要均来自本地当前已加载消息；目标不可用时只显示中性占位，不猜测内容。
- 实现按当前 locale 只输出一种语言（含 aria-label）；原型为双语演示，切换中/英时可见文本与 aria-label 一起切换。

## 2. 新增 key（`Strings.chat`）

| key | en | zh-Hans | 使用位置 | 说明 |
|---|---|---|---|---|
| `reply` | `Reply` | `回复` | 菜单、详情页操作卡 | 进入引用回复态；已过期持久化消息与 outbox 不显示/禁用 |
| `info` | `Info` | `信息` | 菜单 | 打开消息详情页（仅已落库消息） |
| `messageDetails` | `Message details` | `消息详情` | 详情页标题 | 独立全屏详情 |
| `from` | `From` | `发送自` | 详情页元数据 | 发送方 |
| `sentAt` | `Sent at` | `发送时间` | 详情页元数据 | 用 `Sent at` 避免与状态 `Sent` 混淆 |
| `status` | `Status` | `状态` | 详情页元数据 | 出站五态 / 入站已接收 |
| `receivedByServer` | `Received by server` | `服务端接收时间` | 详情页元数据（仅出站 sent/delivered 且有 `receivedAt`） | 发送中/失败/过期、入站均不渲染 |
| `received` | `Received` | `已接收` | 详情页状态（入站） | 不表示对方已读 |
| `copyMessage` | `Copy message` | `复制消息` | 详情页操作卡 | 与菜单 `report.copy` 同一实现与规则；禁用仅按 `messageCopyText(...).trim()` 是否为空（sealed 手动 reveal 后可复制） |
| `replyUnavailable` | `Quoted message unavailable` | `引用的消息不可用` | 引用条/引用块占位 | 目标不在已加载列表/已过期/已删除/未知/未解密时；无句号，短标签；同时用作不可用引用块的 aria-label |
| `you` | `You` | `您` | 引用条/引用块发送者标签（自己消息）；详情页发送自（自己） | 需求指定中文用「您」；不复用 `settings.account.you`（那是「你」） |
| `cancelReply` | `Cancel reply` | `取消回复` | 引用条 `×` 的 aria-label | 按钮本身仅图标 |
| `voice` | `Voice` | `语音` | 引用条/引用块媒体标签 | 新增短标签；既有 `chat.voiceMessage`（语音消息 / Voice message）保留给播放/无障碍场景 |
| `quoteFrom` | `Quoted message from ${name}` | `引用 ${name} 的消息` | 引用块 `blockquote` 的 aria-label | 函数型 key；`name` 为 `您/You` 或对方显示名；不可用时用 `replyUnavailable`；实现按 locale 取单语 |
| `quotePhotoPreview`（2027-01-02 新增） | `Preview quoted photo` | `预览引用的图片` | 引用缩略图按钮的 `aria-label`（回复条 `.composer-reply-thumb`、聊天页/详情页引用块 `.msg-quote-thumb` 共用） | 纯字符串键；仅被引用目标为图片且缩略图就绪时渲染该按钮；占位 tile 不是按钮、不设该 aria |

> 已确认新增 `chat.voice`（`Voice`/「语音」，见 §9 第 2 条）：技术设计 v6 已列该 key；既有 `chat.voiceMessage`（语音消息 / Voice message）保留给播放/无障碍场景，不用于引用标签。

## 3. 复用既有 key（不新增）

| 既有 key | en | zh-Hans | 使用位置 |
|---|---|---|---|
| `report.messageMenuTitle` | `Message` | `消息` | 菜单 dialog/menu 的 aria-label（沿用既有） |
| `report.copy` | `Copy` | `复制` | 菜单 Copy（含 outbox）；复制正文/媒体说明文字 |
| `report.copyFailed` | `Couldn’t copy this message.` | `复制这条消息失败。` | 菜单/详情页复制失败行内 `role="alert"` |
| `report.messageCopied` | `Message copied.` | `消息已复制。` | 菜单/详情页复制成功 Toast（`role="status"`） |
| `profile.copyAddress` | `Copy address` | `复制地址` | 仅对方已落库消息菜单（复用现有术语） |
| `profile.addressCopied` | `Address copied.` | `地址已复制。` | 复制地址成功 Toast（关闭菜单） |
| `profile.copyFailed` | `Couldn’t copy the address.` | `无法复制地址。` | 复制地址失败行内 `role="alert"`（菜单保持打开，不叠加地址 toast） |
| `chat.sending` | `Sending…` | `发送中…` | 出站状态：发送中 |
| `chat.sent` | `Sent` | `已发送` | 出站状态：已发送 |
| `chat.delivered` | `Delivered` | `已送达` | 出站状态：已送达 |
| `chat.failed` | `Not delivered` | `未送达` | 出站状态：失败（对应需求「发送失败」，与气泡现有状态文案一致） |
| `chat.expired` | `Expired` | `已过期` | 出站状态：已过期 |
| `chat.photo` | `Photo` | `图片` | 媒体引用标签（图片） |
| `back` | `Back` | `返回` | 详情页返回按钮 aria-label |
| `retry` | `Retry` | `重试` | 失败气泡旁独立重试按钮（不变；详情页不提供） |
| `chat.envelope.*` | 既有 | 既有 | 自动解密关闭时的 sealed 气泡；不因引用/详情自动 reveal |

## 4. 菜单文案与顺序

| 顺序 | 已落库·对方菜单 | 已落库·自己菜单 | 乐观 outbox 菜单 | 说明 |
|---|---|---|---|---|
| 1 | `chat.reply` Reply / 回复 | `chat.reply` Reply / 回复 | —（不显示） | 仅已落库文本/媒体气泡（含发送中、已发送、已送达、失败）；`Expired` 时禁用（`disabled` + `aria-disabled="true"`） |
| 2 | `report.copy` Copy / 复制 | `report.copy` Copy / 复制 | `report.copy` Copy / 复制 | 无可复制文本时禁用（`disabled` + `aria-disabled="true"`），仍保留行位 |
| 3 | `chat.info` Info / 信息 | `chat.info` Info / 信息 | —（不显示） | 打开消息详情（仅已落库消息） |
| 4 | `profile.copyAddress` Copy address / 复制地址 | —（不显示） | —（不显示） | 仅对方已落库消息；复制对方完整 Keel 地址 |

- 菜单固定顺序：**回复 → 复制 → 信息 →（仅对方）复制地址**；第 2 行起每行一条装饰性 1px 分隔线（按行序适用于任意项数；单项 outbox 无分隔线）。
- 阶段子集（技设 v6 §3.1）：阶段 A 仅「复制」（所有持久化气泡与 outbox；空则禁用）+（仅入站持久化气泡）「复制地址」→ 对方 2 / 自己 1 / outbox 1；阶段 B 加「信息」→ 3 / 2 / 1；阶段 C 加「回复」→ 最终 4 / 3 / 1。
- 不显示：删除、表情回应、转发、编辑、撤回、已读、通话记录。
- 系统行（`undecodable`/`unknown`）不打开本菜单；TTL 已移除消息不提供菜单；失败气泡旁「重试」保持独立按钮，不并入菜单。
- 已过期但仍可见的持久化消息：完整菜单（对方 4 / 自己 3），仅「回复」禁用；「复制」「信息」「复制地址」照常。
- 乐观 outbox 气泡（`OutboxBubble` 尚未被持久化行接管）：仅「复制」1 项（文本或 caption，空则禁用）；不提供「回复」「信息」「复制地址」；被持久化行接管后自动切换为完整菜单。
- 复制失败：菜单保持打开，在列表下方显示 `report.copyFailed` / `profile.copyFailed`（`role="alert"`）；不写空字符串；成功关闭菜单并显示既有 Toast。
- 复制地址失败：菜单保持打开，显示 `profile.copyFailed`（`role="alert"`）；**不叠加地址 toast**；不写日志/证据。

## 5. 引用条 / 引用块文案

### 5.1 发送者标签

| 被引用消息 | 发送者标签 | 说明 |
|---|---|---|
| 自己消息 | `chat.you` = `You` /「您」 | 需求指定「您」 |
| 对方消息（有本地备注） | `peerDisplayTitle(note, nickname, address)` 返回备注 | 与聊天页标题规则一致 |
| 对方消息（无备注、有昵称） | 昵称（`nickname.trim()` 非空且不是地址） | 沿用 `peerDisplayTitle` |
| 对方消息（无备注/昵称） | `shortAddress(address)`（大写截短，如 `KL1QYP…7X9F2`） | 不显示完整地址于引用条/引用块；完整地址在详情页/复制地址 |
| 目标不可用（未加载/过期/删除/未知/未解密） | 不显示发送者标签 | 只显示 `chat.replyUnavailable` |

### 5.2 摘要与媒体标签

| 目标类型 | 引用条/引用块显示 | 说明 |
|---|---|---|
| 文本 | 正文纯文本，最多 2 行，超出省略号 | 先 `trim()`、换行折叠为空格；不渲染行内链接按钮/HTML |
| 图片 | `chat.photo`（`Photo`/「图片」）；caption `trim()` 后非空才追加 ` · ${trimmed}` | caption 先 `trim()`；空白说明不追加（不留「 · 」）；2 行省略。**2027-01-02 修订**：摘要前显示 44×44 缩略图（就绪为可点击按钮，`aria-label=chat.quotePhotoPreview`；未就绪为占位 tile，无文案、`aria-hidden`）；多图只取第 1 个 attachment；摘要文本不变 |
| 语音 | `chat.voice`（`Voice`/「语音」）；caption `trim()` 后非空才追加 ` · ${trimmed}` | 同上 trim 规则；空白说明不追加；不含波形/时长缩略图；2 行省略 |
| 目标不可用 | `chat.replyUnavailable` = `Quoted message unavailable` /「引用的消息不可用」 | 中性占位；无发送者、无摘要、无错误色 |

- 引用块文本区域只展示，不响应点击/键盘跳转；不使用 `<button>`/`<a>`。**2027-01-02 修订**：仅当被引用目标为图片且缩略图就绪时，缩略图为 `<button type="button" aria-label={t.chat.quotePhotoPreview}>`，可点击/Enter/Space 打开 `MediaViewer`；`blockquote` 本身仍 inert；文本/语音引用块、占位 tile 与不可用占位均不可点击。
- 引用块不参与复制：复制消息只复制本次回复正文（或媒体 caption），不含引用块。
- 自动解密关闭/未 reveal：目标未解密时显示 `chat.replyUnavailable`；不因渲染引用块自动触发目标解密；目标 reveal 后按实际内容更新。
- 引用条 `×`：`aria-label={t.chat.cancelReply}`；取消后保留输入框草稿，焦点回输入框；引用条容器 `role="group"`（无 aria-label，可访问名来自可见文本）。
- 引用块 `blockquote` 的 aria-label：`chat.quoteFrom(name)`（en `Quoted message from ${name}` / zh `引用 ${name} 的消息`）；不可用时 aria-label 与可见文本均为 `chat.replyUnavailable`。
- 详情页顶部引用块（阶段 C）与聊天页共用同一 `QuoteBlock` 与同一组文案；外层 sealed 不显示，手动 reveal 后显示。

## 6. 消息详情页文案

| 区域 | 字段/操作 | en | zh-Hans | 规则 |
|---|---|---|---|---|
| 顶栏 | 标题 | `Message details` | `消息详情` | 左上返回（`back`），无右侧操作 |
| 元数据 | `from` | `From` | `发送自` | 自己：`You` + 本人完整地址；对方：显示名（备注/昵称/短地址）+ 对方完整地址；地址用完整大写等宽排版、允许换行，不截断，可选中 |
| 元数据 | `sentAt` | `Sent at` | `发送时间` | 消息 `sentAt`；格式见 §7；无效/`<= 0` 不渲染 |
| 元数据 | `status` | `Status` | `状态` | 出站：图标 + `chat.sending/sent/delivered/failed/expired`；入站：`chat.received`（`Received`/「已接收」），**无图标、仅文字**。不显示对方已读回执，不显示「已读」 |
| 元数据 | `receivedByServer` | `Received by server` | `服务端接收时间` | **仅出站**且状态为 `sent`/`delivered` 且 `receivedAt` 有值（`> 0`）时显示；`sending`/`failed`/`expired`、入站均不渲染该行 |
| 操作卡 | 主操作 | `Reply` | `回复` | 关闭详情、回到会话并进入该消息的回复态、聚焦输入框；`Expired`/系统行禁用（`disabled` + `aria-disabled="true"`） |
| 操作卡 | 次操作 | `Copy message` | `复制消息` | 与菜单 Copy 同一实现/规则；禁用仅按 `messageCopyText(...).trim()` 是否为空：无可复制文本或 sealed 未 reveal 时禁用；用户手动 reveal 后可复制；缓存清除后再次禁用（`disabled` + `aria-disabled="true"`） |
| 操作卡 | 复制成功 | `Message copied.` | `消息已复制。` | 既有 Toast（`role="status"`），保持详情页 |
| 操作卡 | 复制失败 | `Couldn’t copy this message.` | `复制这条消息失败。` | 详情页内 `role="alert"`，不关闭详情，不写空字符串 |
| 操作卡 | 无删除项 | — | — | 本批明确不做单条删除 |

- 入站详情：**不显示**本机入库时间/`created_at`、**不显示** `read_at`、**不显示**内部 message id；仅 From、Sent at、Status（Received）。
- 出站详情：From（您+本人地址）、Sent at、Status、Received by server（条件显示）；不显示内部 message id。
- 打开详情期间消息过期/被删除/不可用：安全返回会话，不展示伪造内容；不自动 reveal sealed 消息。
- 详情页顶部气泡复用聊天页当前展示（`MessageBodyGate`，只读，不响应长按菜单/媒体查看器手势）；自身图片不调用 `startDownload`、不打开查看器；语音不自动播放、不提供播放按钮、不下载；失败气泡只读、不提供重试。**2027-01-02 修订**：顶部引用块中的图片缩略图若缓存/seed 已就绪可点击打开查看器（覆盖详情页，`aria-label=chat.quotePhotoPreview`），未就绪显示占位 tile，**不自动下载、不预取**；返回/Esc 先关查看器并回焦缩略图，第二次返回才关详情。
- sealed 详情：保持既有信封文案（`chat.envelope.*`：`加密消息 / 点按显示`、`Encrypted message / Tap to show`）；用户手动 reveal 后正文显示、顶部引用块按 effective `replyTo` 显示、「复制消息」随之可用。
- 详情计入 `edgeSwipeBlocked`；系统返回/Esc/返回按钮先关详情并回焦原气泡。

## 7. 时间格式

- 发送时间/服务端接收时间使用同一 formatter，按当前 locale：`Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" })`（实现放 `chats.ts` 的 `formatMessageDetailsTime(atMs, locale)`，与既有 `formatReportTime` 风格一致；不新增第三方库）。
- 示例（仅为示意，实际随设备 locale/时区）：zh-Hans `2026年12月31日 14:32`；en `Dec 31, 2026, 2:32 PM`；不含星期。
- `sentAt` 无效/缺失/`<= 0` 时该行不渲染空标签；`receivedAt` 缺失、`<= 0` 或不在允许状态时不渲染服务端接收时间行。
- 聊天内气泡时间保持现有 `formatMessageTime`（`hour/minute`）；详情页才展示完整日期+时间。

## 8. 错误、Toast 与可访问名

| 场景 | 展示 | 角色 | 行为 |
|---|---|---|---|
| 菜单复制成功 | `report.messageCopied` | Toast `role="status"` | 关闭菜单 |
| 菜单复制失败 | `report.copyFailed` | 菜单内 `role="alert"` | 保持菜单打开，不写空字符串，焦点留触发项 |
| 菜单复制地址成功 | `profile.addressCopied` | Toast `role="status"` | 关闭菜单 |
| 菜单复制地址失败 | `profile.copyFailed` | 菜单内 `role="alert"` | 保持菜单打开；**不叠加地址 toast**；焦点留「复制地址」 |
| 详情复制成功 | `report.messageCopied` | Toast `role="status"` | 保持详情页 |
| 详情复制失败 | `report.copyFailed` | 详情操作卡内 `role="alert"` | 保持详情页，焦点留「复制消息」 |
| 复制不可用 | Copy / Copy message 禁用 | `disabled` + `aria-disabled="true"` | 不可触发、不写空字符串 |
| 引用目标不可用 | `chat.replyUnavailable` | 可见文本；引用块 `aria-label` 同文 | 不报错、不崩溃、不自动 reveal |

- 菜单：`role="dialog"`（`aria-modal="true"`，`aria-label={t.report.messageMenuTitle}`）包裹 `role="menu"`；菜单项 `role="menuitem"`，禁用项同时 `disabled` + `aria-disabled="true"`；初始焦点延后 rAF 并落到首个可用项（已过期持久化消息落到「复制」）；焦点循环、方向键/Home/End/Esc；关闭后焦点回原气泡（`preventScroll: true`）；复制错误 `role="alert"`；分隔线为 `::before` 装饰线（不进入无障碍树）。
- 引用条：容器 `role="group"`（无 aria-label）；`aria-label={t.chat.cancelReply}` 仅给取消按钮；`×` 按钮 44×44；摘要 2 行 clamp；引用块用 `<blockquote aria-label={t.chat.quoteFrom(name)}>`，不聚焦、不可点击；不可用时 aria-label 同可见文本 `chat.replyUnavailable`。**2027-01-02 修订**：被引用目标为图片且缩略图就绪时，缩略图按钮 `aria-label={t.chat.quotePhotoPreview}`（`Preview quoted photo` /「预览引用的图片」），`<img alt="">`；占位 tile `aria-hidden="true"` 不可聚焦；文本/语音引用块不变。
- 详情页：标题 heading（`aria-labelledby`）；返回按钮 44×44 + `aria-label={t.back}`；元数据用 `<dl>/<dt>/<dd>`；出站状态文字+图标、入站「已接收」仅文字（不只靠颜色）；操作按钮 48px（主「回复」复用 `.primary`，次「复制消息」对齐 `.secondary`；禁用令牌见高保真 §6.1）；复制错误 `role="alert"`。
- 不新增 aria 文案重复可见文本；菜单/详情/引用块不朗读 message id、地址以外的内部字段；地址在详情页按可见全文朗读；实现按当前 locale 只输出单语 aria。

## 9. 评审回填与冻结状态（对照 Steven 复审 R1–R7 + P2/P3 + 总架构师裁决）

以下 1–6 已由总架构师确认并写入技术设计 v6（`8b4b05ff…`，363 行）；Steven 复审的相关意见已全部回填（v6 增量已一并纳入），文案冻结待 Steven 只读评审后由 Vera 唯一修改定稿：

1. **基线**：页首/§9 引用技设 v6（`8b4b05ff4307364df2f3fd982cba1884673ece013e60235392ecf9528793a7d8`，363 行）；需求 v3 不变。✅
2. `chat.voice` 新增（`Voice`/「语音」）已确认；`chat.voiceMessage` 保留给播放/无障碍，不用于引用标签；`chat.quoteFrom(name)` 作为 aria 函数 key 已确认（实现按 locale 单语）。✅
3. `sentAt` 英文 `Sent at`（避免与状态 `Sent` 混淆）；中文「发送时间」。✅
4. `receivedByServer` 英文 `Received by server`（明确是服务端接收时间，不是对方已读）；中文「服务端接收时间」。✅
5. `chat.you` 中文「您」与既有 `settings.account.you`「你」并存：需求指定「您」，本表仅在引用条/引用块/详情页自己标签使用。✅
6. `chat.failed` 复用既有「未送达 / Not delivered」对应需求「发送失败」；不改既有状态文案。✅
7. **已过期回复禁用**（R2）：§4 表第 1 行与「已过期但仍可见的持久化消息」条目；§6 主「回复」对 `Expired`/系统行禁用。✅
8. **乐观 outbox 仅复制**（R3）：§4 表 outbox 列与条目（仅 `report.copy`，空则禁用；无 `chat.reply`/`chat.info`/`profile.copyAddress`）。✅
9. **阶段 A/B/C 子集**（P2）：§4 条目按行序说明 2/1/1 → 3/2/1 → 4/3/1。✅
10. **复制地址失败不叠加地址 toast**（P2）：§4 与 §8 表。✅
11. **详情 sealed 与手动 reveal 后可复制**（R6）：§6 次操作与 sealed 条目；**详情顶部 QuoteBlock**（R7）：§5.2 末条与 §6 条目；只读媒体不下载不播放（P2）：§6 条目。✅
12. **caption trim / 空不留「 · 」**（P3）：§5.2 表。✅
13. **role=group 措辞**（P3）：§5.2 与 §8 引用条条目（容器 `role="group"` 无 aria-label；取消按钮 44×44 + `aria-label={t.chat.cancelReply}`）。✅
14. **禁用态与触控**（P3/P2）：§8 条目（`disabled` + `aria-disabled="true"`；菜单行 ≥48px、详情按钮 48px、×/返回 ≥44×44；`.primary`/`.secondary` 禁用令牌见高保真 §6.1）。✅
15. **技设 v6 增量**：`--msg-menu-vw`/`--msg-menu-vh` 仅正值写入、`<= 0` 走 fallback（高保真 §3.1/§3.3）；初始聚焦只写交互结果（blur → rAF 首个可用 menuitem，`preventScroll:true`）；`position: fixed` 布局视口坐标 + `offsetTop/offsetLeft` 加回；文案表无变化（入站「已接收」仅文字、caption ` · ${trimmed}` 已按 §5.2/§6 写明）。✅
16. **2027-01-02 修订（引用图片缩略图 + 点击预览）**：新增 `chat.quotePhotoPreview`（§2）；图片引用摘要行与引用块「只展示」条目按修订更新（§5.2、§5）；详情页顶部引用块可点开查看器（§6）；aria 与占位 tile `aria-hidden` 规则（§8）；其余文案（`Photo`、`Voice`、`Quoted message unavailable`、查看器与 outbox 状态）全部复用既有键，不新增 Toast/错误文案。详见 `quoted-image-thumbnail-copy-20270102.md`。

> 基线：需求 v3 `f00ddece…35d1`（216 行）、技术设计 v6 `8b4b05ff…a7d8`（363 行）。乐观 outbox 气泡仅保留「复制」，不新增信息/回复文案；已过期持久化消息保留「复制/信息/复制地址」，「回复」禁用。
