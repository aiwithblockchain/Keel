# 引用图片缩略图 + 点击预览 · 中英文案表（2027-01-02）

- 日期：2027-01-02
- 状态：设计线定稿（Steven），随本项设计稿提交独立评审；评审通过前不编码。
- 口径来源：总架构师 2027-01-02 下发、主 PM 已批准的全部口径。
- 高保真：`docs/design/quoted-image-thumbnail-hifi-20270102.md` / `.html`
- 关联修订：`docs/design/message-longpress-menu-copy-20261231.md`（引用条/引用块/详情页/查看器既有文案）、`_meta/message-longpress-menu-requirements-20261231.md`、`_meta/message-longpress-menu-tech-design-20261231.md`、`_meta/acceptance-longpress-menu-0.3.80-20261231.md`（同日修订）。

## 1. 口径

- 仅新增 1 个 `Strings.chat` 键：`quotePhotoPreview`；其余全部复用既有共享键，不重复造词。
- 英文统一使用弯撇号 `’`；中文使用全角标点；不使用 emoji；不使用「帐户 ID / 账号 ID」，统一「地址」。
- 不把消息正文、完整地址、message id、媒体 id 拼入错误/日志/Toast；本项不新增 Toast（点击缩略图直接打开查看器，无成功/失败提示）。
- 缩略图占位 tile 为装饰性（`aria-hidden`），不新增可见/朗读文案；内容由既有摘要文本（`Photo / 图片`、`Photo · caption`）表达。
- 实现按当前 locale 只输出一种语言（含 aria-label）；原型为双语演示，切换中/英时可见文本与 aria-label 一起切换。

## 2. 新增 key（`Strings.chat`）

| key | en | zh-Hans | 使用位置 | 说明 |
|---|---|---|---|---|
| `quotePhotoPreview` | `Preview quoted photo` | `预览引用的图片` | 引用缩略图按钮的 `aria-label`（回复条 `.composer-reply-thumb`、聊天页引用块 `.msg-quote-thumb`、详情页引用块 `.msg-quote-thumb` 共用） | 纯字符串键；按钮仅含缩略图（`<img alt="">`），可访问名完全来自该 `aria-label`；占位 tile 不是按钮、不设该 aria |

## 3. 复用既有 key（不新增）

| 既有 key | en | zh-Hans | 使用位置（本项） |
|---|---|---|---|
| `chat.photo` | `Photo` | `图片` | 图片引用摘要标签（`Photo · caption` / `Photo`）；查看器标题默认 `Photo / 图片` |
| `chat.voice` | `Voice` | `语音` | 语音引用摘要标签（不变，无缩略图/波形） |
| `chat.quoteFrom` | `Quoted message from ${name}` | `引用 ${name} 的消息` | 引用块 `blockquote` 的 `aria-label`（不变） |
| `chat.replyUnavailable` | `Quoted message unavailable` | `引用的消息不可用` | 目标不可用占位（无缩略图无 tile）；不可用引用块 `aria-label` 同文（不变） |
| `chat.you` | `You` | `您` | 引用自己消息时的发送者标签（不变） |
| `chat.cancelReply` | `Cancel reply` | `取消回复` | 回复条 `×` 的 `aria-label`（不变） |
| `chat.mediaLoadFailed` | `Couldn’t load this photo.` | `图片加载失败。` | 查看器内入站原图加载失败条（既有） |
| `retry` | `Retry` | `重试` | 查看器失败条 Retry、outbox 气泡 Retry（既有） |
| `chat.viewerPosition` | `${current} of ${total}` | `第 ${current} 张，共 ${total} 张` | 查看器页码（既有） |
| `chat.previousPhoto` / `chat.nextPhoto` | `Previous photo` / `Next photo` | `上一张图片` / `下一张图片` | 查看器翻页按钮 aria（既有） |
| `chat.zoomHint` / `chat.zoomHintBrowse` | `Pinch to zoom` / `Pinch to zoom · Swipe to browse` | `双指缩放` / `双指缩放 · 左右滑动浏览` | 查看器提示（既有） |
| `chat.viewerPrivacyNote` | 既有 | 既有 | 查看器底部隐私说明（既有） |
| `close` / `back` | `Close` / `Back` | `关闭` / `返回` | 查看器关闭按钮、详情页返回按钮（既有） |
| `outboxQueued` / `chat.sending` / `chat.mediaEncrypting` / `chat.mediaUploading` / `chat.mediaUploadedWaiting` | `Queued` / `Sending…` / `Encrypting…` / `Uploading…` / `Uploaded, waiting for confirmation` | `排队中` / `发送中…` / `加密中…` / `上传中…` / `已上传，等待确认` | outbox 气泡状态行（既有） |
| `chat.mediaSendFailed` / `chat.failed` / `chat.expired` | `Couldn’t send the photo. Try again.` / `Not delivered` / `Expired` | `图片发送失败，请重试。` / `未送达` / `已过期` | outbox 失败/过期状态（既有） |

## 4. 各表面文案矩阵（与高保真 §1.3 一致）

| 被引用目标 | 回复条 `.composer-reply` | 引用块 `QuoteBlock`（入站/出站/outbox） | 详情页顶部引用块 |
|---|---|---|---|
| 文本 | 发送者 + 文本摘要（不变） | 发送者 + 文本摘要（不变） | 同左（不变） |
| 语音 | 发送者 + `Voice · caption` / `Voice`（不变） | 同左（不变） | 同左（不变） |
| 图片 · 就绪 | 发送者 + `Photo · caption` / `Photo` + 缩略图按钮（`aria-label=quotePhotoPreview`） | 同左 | 同左（缓存/seed 就绪才出现缩略图） |
| 图片 · 未就绪（未下载/下载中/失败/已清除） | 发送者 + `Photo · caption` / `Photo` + 占位 tile（无文案） | 同左 | 同左（不自动下载） |
| 目标不可用（缺失/已删除/已过期/未知/未解密） | `Quoted message unavailable`（无发送者、无缩略图、无 tile） | 同左 | 同左 |
| 外层 sealed 未 reveal | —（会话内） | 不渲染引用块（随信封态） | 不渲染引用块（随信封态）；手动 reveal 后按上表 |
| 多图消息 | 只取第 1 个 attachment；摘要仍 `Photo · caption` / `Photo`；无数量角标 | 同左 | 同左 |

- 摘要拼接规则不变：`Photo` / `图片`；caption `trim()` 后非空才追加 ` · ${trimmed}`；空 caption 不留「 · 」；文本换行折叠为空格；2 行省略（DOM 保留全文）。
- 引用块文本区域与占位 tile 均不可点击、不可聚焦；仅就绪缩略图按钮可聚焦/点击/Enter/Space。
- 不新增占位文案、不新增错误文案、不新增 Toast；复制消息仍只复制回复正文/caption，不含引用块与缩略图。

## 5. 查看器文案（复用，不改）

| 区域 | 文案 | 说明 |
|---|---|---|
| 标题 | `Photo` /「图片」（或文件名） | 既有 `alt` / `fileName` |
| 计数 | `2 / 4`（`current / count`，仅 `count > 1`） | 既有 |
| 关闭 | `Close` /「关闭」 | 既有 `aria-label` |
| 翻页 | `Previous photo` /「上一张图片」、`Next photo` /「下一张图片」 | 既有 `aria-label` |
| 页码 | `2 of 4` /「第 2 张，共 4 张」 | 既有 `viewerPosition` |
| 提示 | `Pinch to zoom · Swipe to browse` /「双指缩放 · 左右滑动浏览」 | 既有 |
| 隐私说明 | `chat.viewerPrivacyNote` | 既有 |
| 失败条 | `Couldn’t load this photo.` + `Retry`（仅入站可重试） | 既有；出站 view-only 不显示 Retry |

## 6. 可访问名与角色

| 元素 | 角色/属性 | 可访问名 |
|---|---|---|
| 引用块 `blockquote.msg-quote` | 无语义交互（inert，无 tabindex） | `chat.quoteFrom(name)`；不可用时 `chat.replyUnavailable` |
| 缩略图按钮 `button.msg-quote-thumb` / `button.composer-reply-thumb` | `button`（原生 Enter/Space） | `chat.quotePhotoPreview`（`Preview quoted photo` /「预览引用的图片」） |
| 缩略图 `<img>` | `alt=""`（装饰；名称由按钮提供） | — |
| 占位 tile `span.msg-quote-thumb.placeholder` / `span.composer-reply-thumb.placeholder` | `aria-hidden="true"` | — |
| 回复条 `div.composer-reply` | `role="group"`（无 aria-label，名称来自可见文本） | 可见发送者 + 摘要 |
| 查看器 `.viewer` | `role="dialog" aria-modal="true" aria-labelledby="viewer-title"` | 标题 `Photo / 图片` |

- 不新增 aria 文案重复可见文本；实现按当前 locale 只输出单语 aria。

## 7. 评审回填

Vera 独立只读评审（2027-01-02）：**PASS_WITH_NOTES**，无 P0/P1、不阻断。回填：

| 意见 | 级别 | 回填 |
|---|---|---|
| VisibleMedia 包裹 QuoteBlock 插入 div 破坏 `.msg.me` 直接子选择器，且只触发一次（sealed 首次可见消耗、reveal 后不预取） | P2① | 改为 `QuoteBlock` 自观察（`onThumbVisible` + IntersectionObserver，`thumb` null→placeholder 重挂；`quotePrefetchAttemptedRef` 防重复）；CSS `:not(:has(> .msg-quote))` → `:not(:has(.msg-quote))`；`mediaBubble.test.ts:69`/`messageReply.test.ts:675` 同批更新（hifi md §2.3/§7.1/§12/§13/§15、tech §3.2/§7.2/§8/§9/§10） |
| 回焦缩略图依赖 activeElement | P2② | 缩略图按钮 `onClick={(e) => onPreviewThumb(e.currentTarget)}` 显式传 trigger，`openQuoteImage(…, trigger)` 经 `openViewerEntries(entries, index, { preferTriggerReturn: true, trigger })` 写入 `viewerReturnRef.current = trigger ?? document.activeElement`（避免被现有 activeElement 赋值覆盖）（hifi md §3.1/§6.2/§12、tech §3.2）；复评小注 a：trigger 传入 `openViewerEntries` 选项 |
| 对比度表按气泡底估算，对 tile 实测略低但均 ≥4.5:1 | P2③ | 按 tile 实际合成色实测更正：深色占位 4.6:1、浅色 5.6:1、出站 tile 5.6:1、回复条深 5.0:1 / 浅 6.4:1、出站焦点环 13:1（hifi md §2.4、原型对比度表与 B 段注记） |
| 验收单头部旧哈希 / 0.3.80 字样未随 0.3.82 修订更新 | P3④ | 头部更新为需求 v4 sha256 `fee3be06…`、技设 v7 sha256 `6953289b…`；P1 明确 0.3.80 包只执行修订前条目、修订条目与 C15/C16 自 0.3.82 起按修订后验收 |
| 原型 zh aria「引用 You 的消息」应为「引用 您 的消息」 | P3⑤ | 原型 `quoteBlock()` 自己发送者时 zh 输出「引用 您 的消息」（en 保持 `Quoted message from You`）；复评小注 b：对方发送者 zh 用 `S.peerName()`「引用 小满 的消息」（en 保持 `Quoted message from Mia`） |
| 原型 Esc 取首个 `.viewer`，A1/D1 交互后二次 Esc 误关 F1 | P3⑥ | Esc 只关当前打开的实时查看器（`.viewer-close[data-act='close-viewer']`，优先当前焦点所在 `.screen`），静态 F 帧查看器不受影响 |
| §13 未列 `messageDetails.test.ts:114/198` 正则 | P3⑦ | §13 补：`:114` `useDialogFocus(detailsTarget !== null, …)` → `… && viewer === null`；`:198` 返回序断言同批更新（tech §7.2/§8 同步） |
