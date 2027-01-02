# 引用图片缩略图 + 点击预览 · 高保真规格（2027-01-02）

> 设计线产出（Steven）。范围：被引用消息为图片时，在**发送前回复条 `.composer-reply`**、**聊天页引用块 `QuoteBlock`**（入站 `.msg.them` / 出站 `.msg.me` / 乐观 outbox 气泡）、**消息详情页 `MessageDetails` 顶部引用块**显示 44×44 缩略图；缩略图就绪时点击复用现有 `MediaViewer` 在会话全部图片中定位并可翻页；未就绪/失败/不可用显示占位；聊天页可见时用既有队列（2 并发）预取，详情页不自动下载。
> 配套文件：[quoted-image-thumbnail-hifi-20270102.html](quoted-image-thumbnail-hifi-20270102.html)（单文件高保真原型，43 帧）、[quoted-image-thumbnail-copy-20270102.md](quoted-image-thumbnail-copy-20270102.md)（zh/en 文案表）。
> 基线：`main` HEAD `84f490a`（0.3.81）。文中的生产类名、token、i18n 键均按当前源码核对；新增项以「建议」标注。
> 口径来源：总架构师 2027-01-02 下发、主 PM 已批准的全部口径（设计线自行拍板，不推回用户）；并入 0.3.82。本期不改契约/内核/服务端，不新增明文落盘/日志。
> 隐私：文中与原型中的地址均为占位示例（`KL1QYP…7X9F2` 短地址示意），图片为合成占位图（内联 SVG 渐变示意），不含任何真实地址、真实照片或真实用户数据。

---

## 0. 摘要

1. **只给图片加缩略图**：仅当被引用目标消息是图片消息（`target.kind === "media"` 且第 1 个 attachment 的 `kind === "image"`）时，在引用块的摘要前加 44×44 缩略图（`object-fit: cover`）。多图消息只取第 1 个 attachment，不做九宫格、不做数量角标。文本引用、语音引用（仍为 `Voice / 语音 · 说明`，不做波形）保持现状不变。
2. **就绪才可点**：缩略图来源与现有图片气泡完全一致——`downloads[previewId]`（`previewMediaId ?? mediaId`）或自己消息的本地 seed（`viewWithLocalCopy`）；`phase === "ready"` 时渲染为可点击的 `<button class="msg-quote-thumb">`，点击复用 `MediaViewer` 打开该目标图片并可在会话全部图片中翻页；入站目标按 `ack` 模式取原图，出站目标 view-only。未就绪（未下载/下载中/加载失败/媒体已清除）渲染为不可点击的 44×44 占位 tile（图片图标），不显示破图、不可聚焦。
3. **不可用只有文本占位**：目标缺失/已删除/已过期/未知/未解密（sealed 未 reveal）时，引用块保持现有中性文本占位 `Quoted message unavailable / 引用的消息不可用`，不渲染缩略图也不渲染占位 tile。sealed 未 reveal 不显示缩略图、不触发下载、不自动 reveal；手动 reveal 后随 `messageMap` 更新。
4. **回复条同规则**：发送前回复条 `.composer-reply` 在被引用目标为图片时同样显示缩略图（就绪可点、未就绪占位、不可用无缩略图）；点击缩略图与引用块缩略图打开同一查看器（定位该图、可翻页）。`×` 取消、草稿保留、发送门禁均不变。
5. **详情页只读缓存**：`MessageDetails` 顶部引用块显示缩略图，但**不自动下载、不预取**：仅当缓存/seed 已就绪时显示可点击缩略图（点击打开查看器，覆盖在详情页之上），否则显示占位 tile；目标不可用显示文本占位。详情页自身图片的只读规则（不自动下载、不打开查看器）不变。
6. **查看器复用**：不新造查看器。从引用缩略图打开的 `MediaViewer` 与点击气泡图片打开的完全一致：页表 = 会话中所有「URL 已就绪」的图片消息（渲染顺序、每条消息只算第 1 个 attachment、`buildViewerEntries` 现有规则），初始页 = 被引用目标消息；可翻页；返回/Esc 先关查看器并把焦点还给打开它的缩略图按钮（若从详情页打开，详情页仍留在查看器下方，再按一次返回才关详情）。
7. **预取受控**：聊天页可见时，已渲染引用块的目标图片通过现有 `startDownload(…, auto=true)` 预取缩略图，受现有 2 并发队列、去重与过期过滤约束；详情页不预取。不新增请求类型、不改契约/内核/服务端。
8. **只加一个 i18n 键**：`chat.quotePhotoPreview`（en `Preview quoted photo` / zh「预览引用的图片」）作为缩略图按钮的 `aria-label`。其余文案全部复用既有键。

---

## 1. 范围与数据来源

### 1.1 纳入 / 不做

| 项 | 结论 |
|---|---|
| 回复条、聊天页引用块（入站/出站/outbox）、详情页顶部引用块的图片缩略图 | 纳入 |
| 缩略图就绪时点击 → 复用 `MediaViewer`（定位目标图 + 翻页 + 入站 ack / 出站 view-only） | 纳入 |
| 聊天页可见时既有队列预取（2 并发）；详情页不自动下载、只读缓存 | 纳入 |
| 未就绪/失败/已过期/已删除/未 reveal 占位（不可点击、无破图） | 纳入 |
| 新增 `chat.quotePhotoPreview`；缩略图/占位样式（语义 token） | 纳入 |
| 契约 / 内核 / 服务端 / 共享构建清单 | **不改** |
| 独立轻量 preview 对象（服务端生成小图、独立 mediaId） | **不做**，记技术债（见 §15） |
| 九宫格 / 多图缩略图 / 数量角标 | **不做**（只取第 1 个 attachment） |
| 文本引用、语音引用的缩略图或波形 | **不做**（保持现状） |
| 引用块文本区域点击跳转到原消息 | **不做**（引用块文本仍 inert） |
| 新查看器 / 新缩略图组件 / 新缓存层 | **不做**（复用 `MediaViewer`、`downloads`/`localMedia`、`viewWithLocalCopy`） |
| 新增明文落盘文件或日志 | **不做** |

### 1.2 缩略图状态来源（与图片气泡同一份数据）

| 输入 | 说明 |
|---|---|
| `target` | `messageMap.get(replyTo)`（`effectiveMessageForViewer` 合并 reveal 缓存后的行）；outbox 的 `item.replyTo` 同样查 `messageMap` |
| `revealed` | 现有 `quoteTargetRevealed(target)`：自动解密开 = true；关 = `plaintextCache.peek(address, target.id, target.clientId) !== undefined` |
| `available` | 现有 `quoteTargetAvailable(target, revealed) && quoteSummary(target, t).length > 0`（缺失/已删/已过期/未知/未解密 → false） |
| `attachment` | `target.attachments?.[0]`，仅当 `attachment.kind === "image"` |
| `previewId` | `attachment.previewMediaId ?? attachment.mediaId` |
| `seed` | 自己消息的本地副本：`localMedia.current.get(target.id)`，`staleSeeds.has(target.id)` 时不采用（与气泡一致）；详情页由 `ChatScreen` 计算后传入 |
| `view` | `viewWithLocalCopy(downloads[previewId], seed)`：`phase === "ready"` → 缩略图就绪；其余（`undefined` / `downloading` / `failed`）→ 占位 tile |

> 说明：outbox 气泡自身的图片预览沿用 `item.previewPath`（不变）；引用块缩略图的目标必为已落库消息，不读 outbox 的 `previewPath`。

### 1.3 缩略图显示矩阵（四类表面共用）

| 被引用目标 | 引用块/回复条显示 | 可点击 | 焦点/语义 |
|---|---|---|---|
| 文本消息 | 无缩略图；发送者 + 文本摘要（不变） | — | 现有 inert blockquote |
| 语音消息 | 无缩略图/无波形；`Voice / 语音 · caption` 或 `Voice`（不变） | — | 现有 inert blockquote |
| 图片消息 · `view.phase === "ready"` | 44×44 缩略图（cover）+ 发送者 + `Photo / 图片 · caption`（无 caption 只显示 `Photo`） | **是**：打开 `MediaViewer` | `<button type="button" aria-label={t.chat.quotePhotoPreview}>` + `<img alt="">` |
| 图片消息 · 未就绪（`undefined`/`downloading`/`failed`，含媒体已清除/过期） | 44×44 占位 tile（图片图标，`aria-hidden`）+ 发送者 + 摘要文本 | 否 | 非按钮、无 tabindex、不响应点击/回车/长按菜单外的任何手势 |
| 目标不可用（缺失/已删除/已过期/未知/未解密） | 仅中性文本 `Quoted message unavailable / 引用的消息不可用`；**无缩略图、无占位 tile、无发送者**（不变） | 否 | `aria-label` 同可见文本（不变） |
| 外层消息 sealed（自动解密关闭）且未 reveal | 不渲染引用块（随信封态，不变） | — | 手动 reveal 后按上表出现（缓存就绪 → 缩略图；未就绪 → 占位 tile） |
| 多图消息 | 只取第 1 个 attachment；无九宫格、无数量角标；摘要仍 `Photo · caption` / `Photo` | 同图片消息 | 同图片消息 |

---

## 2. 视觉规范

### 2.1 Token（全部复用 `styles.css`，不新增主题 token、不写硬编码色）

| 用途 | 值（语义 token） |
|---|---|
| 缩略图/占位 tile 边 | `1px solid var(--line)` |
| 缩略图/占位 tile 底（对方气泡 / 回复条 / 详情） | `var(--surface-2)` |
| 占位图标（对方气泡 / 详情 / 回复条） | `var(--text-muted)` |
| 出站气泡（`.msg.me`，亮青 `#54EFD1`）tile 底 | `color-mix(in srgb, var(--on-accent) 10%, transparent)` |
| 出站气泡 tile 边 | `color-mix(in srgb, var(--on-accent) 18%, transparent)` |
| 出站气泡占位图标 | `color-mix(in srgb, var(--on-accent) 72%, transparent)`（约 6.3:1，与现有不可用摘要同值） |
| 出站气泡焦点环 | `outline-color: var(--on-accent)`（在亮青底上约 13:1；不使用 `--focus-ring`） |
| 焦点环（其余表面） | `2px solid var(--focus-ring)`，`outline-offset: 2px` |
| 悬停边（桌面 `hover:hover`） | `var(--line-strong)`；出站气泡 `color-mix(in srgb, var(--on-accent) 30%, transparent)` |
| 按下态 | `opacity: 0.82`（无位移/无动画） |
| 回复条浅色主题 tile 底 | `var(--surface)`（浅色回复条底为 `--surface-2` `#E9F1EF`，tile 改白底 + `--line` 边，沿用现有浅色 `:root[data-theme="light"] .composer-reply` 与 `prefers-color-scheme: light` 两处覆盖模式） |

### 2.2 尺寸、圆角、间距

| 属性 | 值 |
|---|---|
| 缩略图 / 占位 tile | 44×44px（视觉 = 命中区 ≥44×44，恰好 44）；不随字号缩放（与图标字形同规则） |
| 圆角 | 8px（`overflow: hidden`） |
| 图片 | `display: block; width: 100%; height: 100%; object-fit: cover;`（方形裁切，不拉伸） |
| 占位图标 | 20×20px 描边图标（`stroke-width: 1.7`、圆头圆角；与详情页图片占位图标同一图形：矩形相框 + 圆点 + 山形折线） |
| 引用块内行 | `.msg-quote-body`：`display: flex; align-items: center; gap: 8px; min-width: 0;`；摘要 `.msg-quote-text` 占剩余宽度（`flex: 1 1 auto; min-width: 0`，仍 2 行 clamp） |
| 引用块外层 | 不变：`margin: 0 0 7px; padding-left: 9px; border-left: 3px solid …; gap: 1px;`；发送者在 `.msg-quote-body` 上方整行显示 |
| 回复条 | `.composer-reply` 不变：`gap: 10px; padding: 8px 8px 8px 12px; border-radius: 14px; min-height: 48px`；缩略图作为竖线后、文案前的直接子元素，`flex: none; align-self: center`；含缩略图时条高约 62px（44 + 8×2 + 1×2 边框） |
| 详情页引用块 | 与聊天页同一 `QuoteBlock`，无额外尺寸差异 |
| 动效 | 无新增动画；`prefers-reduced-motion` 下与现有一致（无变化） |

### 2.3 结构与建议类名（生产源码对齐）

引用块（图片目标，就绪）：

```html
<blockquote class="msg-quote" aria-label="Quoted message from Mia">
  <span class="msg-quote-sender">Mia</span>
  <span class="msg-quote-body">
    <button type="button" class="msg-quote-thumb" aria-label="Preview quoted photo">
      <img src="…" alt="" />
    </button>
    <span class="msg-quote-text">Photo · Sunset over the bay</span>
  </span>
</blockquote>
```

引用块（图片目标，未就绪占位）：

```html
<span class="msg-quote-body">
  <span class="msg-quote-thumb placeholder" aria-hidden="true"><svg … /></span>
  <span class="msg-quote-text">Photo · Sunset over the bay</span>
</span>
```

回复条（图片目标，就绪 / 占位）：

```html
<div class="composer-reply" role="group">
  <span class="composer-reply-bar" aria-hidden="true"></span>
  <button type="button" class="composer-reply-thumb" aria-label="Preview quoted photo"><img src="…" alt="" /></button>
  <!-- 或 <span class="composer-reply-thumb placeholder" aria-hidden="true"><svg … /></span> -->
  <div class="composer-reply-copy">
    <span class="composer-reply-sender">Mia</span>
    <span class="composer-reply-text">Photo · Sunset over the bay</span>
  </div>
  <button class="composer-reply-cancel" type="button" aria-label="Cancel reply">×</button>
</div>
```

- 文本/语音/不可用目标的 DOM 与现在**完全相同**（不插入 `.msg-quote-body` / `.composer-reply-thumb`）。
- `blockquote` 本身保持 inert：无 `tabindex`、无点击/键盘处理、无 `role=button`；**只有缩略图 `<button>` 可聚焦**。
- 摘要文本对图片目标不变（`Photo · caption` / `Photo`），缩略图不替代标签；语音引用仍无缩略图。

### 2.4 深浅色与对比度（按占位 tile 实际合成色实测，原型可切换验证）

| 组合 | 深色 | 浅色 | 结论 |
|---|---|---|---|
| 对方气泡底 | `--surface-2` 叠 `--bg` ≈ `#202834` | `#EDEEEF` | — |
| 占位图标 `--text-muted` 对占位 tile 底（`--surface-2` 叠气泡底） | 4.6:1 | 5.6:1 | ≥4.5:1 |
| 出站占位图标 `on-accent 72%` 对出站占位 tile（`on-accent 10%` 叠 `#54EFD1`） | 5.6:1 | 5.6:1 | ≥4.5:1 |
| 出站焦点环 `--on-accent` 对 `#54EFD1` | 13:1 | 13:1 | 焦点可见 |
| 回复条占位图标：深色 tile `--surface-2` 叠 `--surface` 条底；浅色 tile `--surface` 白底 | 5.0:1 | 6.4:1 | ≥4.5:1 |
| 缩略图本身 | 真实图片，不强制对比度；边框 `--line` 与气泡/回复条区分 | 同左 | — |

---

## 3. 发送前回复条 `.composer-reply`

### 3.1 结构

- 顺序（从左到右）：强调竖线 `.composer-reply-bar`（3px）→（仅图片目标）缩略图或占位 tile（44×44）→ 文案列 `.composer-reply-copy`（发送者 12px/600 + 摘要 13px/1.45 2 行）→ 取消 `×`（44×44）。
- 缩略图就绪：`<button class="composer-reply-thumb">` 可点 → 打开 `MediaViewer`（定位被引用目标图、可翻页）；点击时 `onClick={(e) => onPreviewThumb(e.currentTarget)}` 把按钮元素作为 trigger 显式传入，焦点关闭查看器后回到该按钮（`viewerReturnRef` 取显式 trigger，不依赖 `document.activeElement`）。
- 占位：`<span class="composer-reply-thumb placeholder" aria-hidden="true">`，不可点、不可聚焦；发送者与摘要照常显示。
- 不可用（`replyTargetAvailable === false`）：**无缩略图、无占位 tile**；不显示发送者，摘要位显示 `Quoted message unavailable / 引用的消息不可用`（不变），仍可 `×` 取消、仍可发送（内核可本地打开）。
- 文本/语音目标：无缩略图；文案不变（`Voice · caption` / `Voice`，无波形、无时长）。

### 3.2 交互

| 操作 | 行为 |
|---|---|
| 点缩略图（就绪） | `pressSuppressed()` 与 `viewerClosedAt` 守卫后打开 `MediaViewer`（同气泡图片 `openImage` 规则）；不取消回复态、不清草稿 |
| 长按/拖动缩略图 | 无额外手势；不阻止回复条其他区域正常使用 |
| `×` 取消 | 不变：清 `replyTargetId`、保留草稿、焦点回输入框（`draftRef`） |
| 发送文本/单图/首图/语音 | 不变；引用目标与 `replyTo` 传递不变 |
| 目标 reveal/缓存变化 | `messageMap` 派生更新：缩略图从占位变为就绪（或反之：缓存清除 → 回占位） |
| 键盘弹起 | 回复条在输入行上方、键盘上方；缩略图 44×44 不压缩，文案列可收缩；320px 下不横向溢出（文案列 ≥ 约 150px） |

### 3.3 焦点与键盘

- Tab 顺序：回复条缩略图按钮（若就绪）→ 取消按钮 → 输入框（DOM 顺序）；占位 tile 不在 Tab 序。
- 缩略图按钮 `Enter`/`Space` 原生触发 click；`aria-label = chat.quotePhotoPreview`；`<img alt="">`。
- 焦点环：`2px solid var(--focus-ring)`，`outline-offset: 2px`；`:active` `opacity: 0.82`。

---

## 4. 聊天页引用块 `QuoteBlock`

### 4.1 入站气泡 `.msg.them`

- 结构与 §2.3 一致：`blockquote.msg-quote`（左侧 3px `--accent-ink` 竖线）→ `.msg-quote-sender`（12px/600 `--accent-ink`，单行省略）→ `.msg-quote-body`（缩略图按钮或占位 tile + 摘要 2 行）。
- 缩略图按钮：`44×44`、8px 圆角、`--line` 边、`--surface-2` 底、`cursor: zoom-in`；`focus-visible` 2px `--focus-ring` offset 2px；`:active` `opacity: 0.82`。
- 占位 tile：同尺寸同圆角；`--surface-2` 底 + `--line` 边 + 20px 图片图标 `--text-muted`；`aria-hidden`；不可聚焦、不可点击。
- 缩略图不拦截气泡长按：在缩略图上长按（450ms）仍由气泡打开消息菜单（与长按气泡正文一致）；紧随菜单的点击由现有 `pressSuppressed()` 抑制，不误开查看器。
- 气泡内其他内容不变（正文/caption/时间/状态/菜单）。

### 4.2 出站气泡 `.msg.me`（亮青 `#54EFD1`）

- 引用块仍为亮青底上的 `--on-accent` 系颜色：竖线 `--on-accent`、发送者 `--on-accent` 700、摘要 `color-mix(on-accent 74%)`（不变）。
- 缩略图按钮：8px 圆角；底 `color-mix(on-accent 10%)`、边 `color-mix(on-accent 18%)`；图片 `object-fit: cover`。
- 占位 tile：同底同边；图标 `color-mix(on-accent 72%)`。
- 焦点环：`outline: 2px solid var(--on-accent); outline-offset: 2px`（覆盖全局 `--focus-ring`，避免浅青环在亮青底上不可见）。
- 带引用块的图片消息保留气泡底色/内边距：既有规则 `.msg.me:has(.msg-media):not(:has(> .msg-caption)):not(:has(> .msg-quote))` 的 `:has(> .msg-quote)` 改为非直接子选择器 `:not(:has(.msg-quote))`（引用块保持 `.msg.me` 直接子元素、不外包 `VisibleMedia`；放宽后未来任何包裹层都不会误伤底色/内边距）；`mediaBubble.test.ts:69` 与 `messageReply.test.ts:675` 的正则同批更新。
- 引用自己的图片消息时发送者为 `You / 您`，缩略图来自本人 seed（若有）或 `downloads`；点击按出站 view-only 打开查看器。

### 4.3 乐观 outbox 气泡（`OutboxBubble`）

- 状态：等待（`Queued / 排队中`）、发送中（`Sending… / 发送中…`，含加密中/上传中）、失败可重试（`Couldn't send the photo. Try again. / 图片发送失败，请重试。` + 气泡左侧 `Retry / 重试`）、已过期（`Expired / 已过期` + `Retry`）。
- 引用块（`item.replyTo`）与持久化气泡同一 `QuoteBlock`：目标为图片且就绪 → 缩略图按钮可点（目标必为已落库消息，查看器定位目标图、可翻页）；未就绪 → 占位 tile；目标不可用 → 文本占位。
- 重试保留引用与缩略图（`OutboxItem.replyTo` 不变）；气泡状态变化（等待→发送中→失败）不影响引用块缩略图。
- 长按 outbox 气泡仍只弹「复制」1 项菜单（既有口径）；长按缩略图同属气泡手势。
- 失败重试按钮、时间/状态行、caption 均不变。

### 4.4 主题/响应式

- 深/浅色：对方气泡与出站气泡均使用 §2.1 语义 token；浅色对方气泡底 `#EDEEEF`、出站气泡仍 `#54EFD1`（不变）。
- 320px：气泡最大宽 78%（约 250px）；缩略图 44 + gap 8 后摘要仍有约 160px，2 行省略；不横向溢出。
- 200% 字号：缩略图/占位 tile 仍 44×44（不随字号放大）；发送者/摘要随字号放大，行高随内容增长，摘要仍 2 行 clamp（读屏可读 DOM 全文）；不截断、不横向滚动。

---

## 5. 消息详情页 `MessageDetails`

### 5.1 顶部引用块缩略图

- `DetailsBubble` 复用同一 `QuoteBlock`；外层消息非 sealed 且有 effective `replyTo` 时在正文上方渲染；外层 sealed 时随信封态不显示，手动 reveal 后按 effective `replyTo` 显示（不变）。
- 缩略图数据：由 `ChatScreen` 用同一份 `downloads` + 目标消息的本地 seed 计算后传入（`MessageDetails` 新增可选 `quoteThumb` / `onQuotePreview` 建议 props，见 §12）。
- **只读缓存**：详情页不调用 `startDownload`、不预取、不自动 reveal 目标。目标图片缓存/seed 已就绪 → 可点击缩略图；未就绪 → 占位 tile；目标不可用 → 文本占位。
- 详情页自身消息的图片仍为只读（已 ready 显示，否则静态占位；不自动下载、不打开查看器）——引用块缩略图是唯一可从详情页打开的图片入口，且只对已就绪的目标生效。

### 5.2 点击缩略图 → 查看器叠加在详情页之上

- 点击就绪缩略图：打开 `MediaViewer`（`z-index: 60`，位于 `.detail-page` `z-index: 50` 之上），页表与聊天页同源（会话中 URL 已就绪的图片消息，渲染顺序；初始页 = 被引用目标消息），可翻页；入站目标 `ack` / 出站目标 view-only。
- 焦点：打开时焦点进入查看器（关闭按钮，`useDialogFocus(true, viewerRef, closeViewer)`）；详情页的 `useDialogFocus` 在查看器打开期间挂起（`detailsTarget !== null && viewer === null`），避免详情页的 Tab 陷阱/Esc 抢焦点。
- 返回/Esc 优先级：**查看器 → 详情页 → 会话**。第一次返回/Esc 只关查看器并把焦点还给引用缩略图按钮（详情页仍在）；第二次返回/Esc 关详情页并回焦打开详情的原气泡（既有行为）。
- 侧滑：查看器打开时 `edgeSwipeBlocked`（`viewer !== null`，既有）阻止边缘返回；查看器关闭后详情页仍按既有规则不阻断边缘滑动（`detailsTarget !== null` 不计入）。
- 清理：查看器/详情页在锁屏、切会话、`lockEpochRef` 变化、会话失效、目标过期/删除等既有清理路径中一并清空（既有 `setViewer(null)` / `closeDetails()` 路径）。
- 从详情页打开查看器后关闭：焦点回到详情页内打开它的缩略图按钮；若详情页已因目标消失被关闭，则退回既有 `restoreViewerFocus` 回退（会话气泡图片或输入框/页头按钮）。

---

## 6. 预览遮罩（复用 `MediaViewer`）

### 6.1 打开与页表

- 复用现有 `MediaViewer` 组件与样式（`.viewer` 全屏 `z-index: 60`、`--viewer-*` 固定深色面、顶部关闭 × + 标题 `Photo / 图片` + `N / M` 计数、底部 `Previous photo / Next photo` 按钮、页码 `viewerPosition`、缩放提示、隐私说明 `viewerPrivacyNote`、原图失败条）。
- 页表：`buildViewerEntries(messages.map(effectiveMessageForViewer), resolveUrl, item => item.direction === "in")`——与点击气泡图片打开时完全一致（每条消息只算第 1 个 attachment、只收 URL 已就绪的图片消息、渲染顺序旧→新）。
- 初始页：被引用目标消息 `target.id` 在页表中的下标；目标缩略图就绪即保证其 URL 可解析（`viewerEntryUrl` 命中 ready 原图或 preview/seed），必要时以缩略图 URL 作为该条回退。
- 翻页：左右滑动/按钮切换；新页若原图未就绪，按该条 `retryable`（入站 `ack` / 出站 `view`）请求原图；到达两端夹紧不循环（既有 `stepIndex`）。
- 原图获取：打开时若 `downloads[attachment.mediaId]` 未 ready，按目标方向 `startDownload(mediaId, target.direction === "in" ? "ack" : "view")`（点击触发，受 `pressSuppressed()` 抑制规则约束）；出站目标 view-only 失败不显示 Retry，入站失败显示既有 `mediaLoadFailed / 图片加载失败。` + `Retry`（既有 `failureNotice`）。
- 守卫：与气泡图片一致，`viewerClosedAt`（`VIEWER_CLOSE_OPEN_GUARD_MS`）与 `pressSuppressed()` 防误触；同一时刻只有一个 `MediaViewer`。

### 6.2 关闭与焦点归还

| 打开来源 | 关闭后焦点去向 |
|---|---|
| 聊天页引用块缩略图（入站/出站/outbox） | 打开它的引用缩略图按钮（`viewerReturnRef` 记录 `onPreviewThumb(e.currentTarget)` 显式传入的 trigger，不依赖 `document.activeElement`；即使翻页到别的图片也回到该缩略图） |
| 回复条缩略图 | 回复条缩略图按钮（回复态与草稿保持不变） |
| 详情页引用块缩略图 | 详情页内的引用缩略图按钮（详情页保持打开；第二次返回才关详情） |
| 聊天页气泡图片（既有） | 保持不变：当前页所属消息的气泡图片 / 原触发器（既有 `restoreViewerFocus`） |

- 关闭方式：关闭 ×、点击图片/遮罩（既有手势规则）、Esc、系统返回键——均先关查看器；焦点回归一律在下一帧 `focus({ preventScroll: true })`。
- 若触发器已断开（例如目标过期导致消息/引用块被移除）：回退到既有 `restoreViewerFocus(entry.key, { removed: true })` 逻辑（会话输入框/页头按钮）。

### 6.3 查看器画面（不变）

- 全屏 `--viewer-bg`、标题 `Photo / 图片`（或文件名）、`N / M` 计数、底部页码 + 缩放提示 + 隐私说明、原图失败条与 Retry 全部沿用现有组件；本项不改查看器视觉。

---

## 7. 预取、缓存与隐私门控

### 7.1 聊天页预取（既有队列，2 并发）

- 触发：聊天页可见时（`ChatScreen` 已挂载、`media` ready），已渲染引用块的目标图片若**可用且已 reveal**、为图片、且 `view` 未 ready → `startDownload(previewId, target.direction === "in" ? "ack" : "view", true)`（`auto = true`，不受菜单防误触抑制）。
- 可见性（`QuoteBlock` 自观察，不外包一层 div）：`QuoteBlock` 新增可选 `onThumbVisible?: () => void`；当 `thumb` 为 `{ state: "placeholder" }` 且 `onThumbVisible` 存在时，组件内部用 `IntersectionObserver` 观察引用块（`blockquote`）或缩略图占位容器节点，首次进入视口触发一次；`thumb` 从 `null`（未 reveal / 目标不可用）变为 `placeholder`（手动 reveal 后）或回调首次出现时重新挂观察，若节点已相交则立即触发；`IntersectionObserver` 不可用时直接触发。**不把 `QuoteBlock` 包进 `VisibleMedia`**：那会插入一层 `div`，使 `.msg.me:has(.msg-media):not(:has(> .msg-caption)):not(:has(> .msg-quote))` 的直接子选择器失效（出站图片气泡带引用会错误去掉底色/内边距），且 `VisibleMedia` 的 `fired` 只触发一次，sealed 首次可见就消耗、手动 reveal 后不再预取。`OutboxBubble` 的 `onQuoteVisible` 走同一观察语义（透传给 `QuoteBlock.onThumbVisible`，reveal 后重挂，不另写 observer）。
- 回调内容：仅当目标可用、已 reveal、为图片且 `thumb` 为 `placeholder` 时 `startDownload(previewId, target.direction === "in" ? "ack" : "view", true)`；`ChatScreen` 用 `quotePrefetchAttemptedRef`（`Set<string>`，按目标消息 id）保证同一目标只自动预取一次——下载失败后即使观察重挂也不再自动重试（入站可在查看器内手动 Retry）。
- 不一次性预取长会话里所有历史引用。
- 并发/去重/过期：沿用现有 `MAX_PARALLEL_DOWNLOADS = 2` 队列、`startedDownloads` 去重、`expiredMediaIdsRef` 过滤与 `downloadModes` 首模式保留；与气泡图片共用队列，先到先得。
- 模式：入站目标 `ack`（与气泡可见预取同一口径——引用块可见即视为该目标内容可见，下载成功即回报接收）；出站目标 `view`（view-only，失败不自动重试）。
- 详情页：不预取、不调用 `startDownload`（含引用目标）。

### 7.2 门控与失败关闭

| 条件 | 缩略图 | 下载 | reveal |
|---|---|---|---|
| 自动解密开 / 目标已 reveal | 就绪 → 可点；未就绪 → 占位 tile（聊天页可预取） | 聊天页可见时预取；详情页不预取 | — |
| 自动解密关 / 目标 sealed 未 reveal | 无缩略图（`Quoted message unavailable` 文本占位） | **不触发**（不预取、不下载） | **不自动 reveal**；用户手动 reveal 目标后随 `messageMap` 更新（就绪 → 缩略图；未就绪 → 占位 tile） |
| 目标已过期 / 已删除 / 缺失 / 未知 | 文本占位（无缩略图、无 tile） | 不触发 | — |
| preview 加载失败 / 媒体已清除（`isMediaGone`） | 占位 tile（不可点、无破图） | 聊天页不自动重试（与气泡一致；入站可在查看器内 Retry） | — |
| 缓存清理（downloads 重置） | 回退到占位 tile（或 seed 仍可用则保持就绪）；目标消息已不在列表 → 文本占位 | — | — |
| 锁定 / 退出 / wipe / 切会话 | 随会话卸载清空，不串会话 | 既有清理 | — |

- 不新增明文落盘文件、不新增日志、不记录 message id/媒体 id/正文/地址；缩略图复用既有 preview 缓存文件与既有日志口径。

---

## 8. 交互状态机汇总

| 表面 | 状态 | 视觉 | 可点击 | 焦点 |
|---|---|---|---|---|
| 引用块（入站/出站/outbox） | 图片就绪 | 44×44 cover 缩略图 + 发送者 + 摘要 | 是 → 查看器（定位目标图、可翻页） | 按钮可 Tab；focus-visible 环（出站用 `--on-accent`） |
| 引用块 | 图片未就绪/失败/已清除 | 44×44 占位 tile（图标）+ 发送者 + 摘要 | 否 | 不在 Tab 序 |
| 引用块 | 目标不可用/未 reveal | 文本占位（无 tile、无发送者） | 否 | 不在 Tab 序 |
| 引用块 | 文本/语音 | 现状（无缩略图） | 否 | 不在 Tab 序 |
| 回复条 | 图片就绪 | 竖线 + 缩略图 + 发送者 + 摘要 + × | 缩略图 → 查看器；× 取消 | 缩略图可 Tab |
| 回复条 | 图片未就绪/失败 | 竖线 + 占位 tile + 发送者 + 摘要 + × | 仅 × | 占位不在 Tab 序 |
| 回复条 | 目标不可用 | 竖线 + 文本占位 + ×（无 tile） | 仅 × | — |
| 详情页引用块 | 图片缓存就绪 | 缩略图 + 发送者 + 摘要 | 是 → 查看器叠加详情页 | 按钮可 Tab |
| 详情页引用块 | 图片未就绪（不下载） | 占位 tile + 发送者 + 摘要 | 否 | 不在 Tab 序 |
| 查看器 | 打开（来自缩略图） | 复用 `MediaViewer`（`N / M`） | 关闭/翻页/缩放 | 初始焦点关闭按钮；Tab 陷阱在查看器内 |
| 查看器 | 关闭 | — | — | 回焦打开它的缩略图按钮 |

---

## 9. 无障碍、焦点与键盘

- **引用块 inert 不变**：`<blockquote class="msg-quote" aria-label={t.chat.quoteFrom(sender)}>` 无 `tabindex`、无点击/键盘处理、无 `role=button`；文本/语音引用块完全不可点击。仅图片缩略图 `<button type="button">` 可聚焦、可 Enter/Space 触发。
- **可访问名**：缩略图按钮 `aria-label = t.chat.quotePhotoPreview`（en `Preview quoted photo` / zh「预览引用的图片」）；内部 `<img alt="">`；占位 tile `aria-hidden="true"`（装饰性；摘要文本已表达内容）。`blockquote` 的 `aria-label` 与不可用占位不变（`chat.quoteFrom(name)` / `chat.replyUnavailable`）。
- **Tab 顺序**：聊天气泡（`tabIndex=0`）→ 气泡内缩略图按钮（若就绪）→ 下一条消息；回复条缩略图 → 取消 → 输入框；详情页：返回 → 缩略图按钮 → 元数据/操作按钮。
- **菜单键不冲突**：气泡 `onKeyDown` 只响应 `ContextMenu` / `Shift+F10`（`isMessageMenuKey`）；缩略图按钮的 Enter/Space 不触发菜单。长按缩略图仍弹消息菜单（既有长按手势）；`pressSuppressed()` 防止菜单后的点击误开查看器。
- **查看器焦点**：打开时 `useDialogFocus(true, viewerRef, closeViewer)` 把焦点移入查看器（关闭按钮）；详情页 `useDialogFocus` 在查看器打开期间挂起；返回/Esc 先关查看器并回焦缩略图；查看器内 Esc/Tab 陷阱由既有组件负责。
- **系统返回优先级**（`ChatScreen` `subscribeBackButton`）：查看器 → 详情页 → 其他既有层级 → 会话返回；详情页叠加查看器时第一次返回只关查看器。
- **读屏**：缩略图按钮读作「预览引用的图片，按钮」；占位不朗读；摘要 2 行 clamp 但 DOM 全文可读；实现按当前 locale 单语输出，原型双语演示。
- **焦点可见**：`2px` 环、`outline-offset: 2px`；出站气泡内用 `--on-accent`；`html.keel-pointer-modality` 指针模式隐藏焦点环的既有规则同样适用。
- **减少动效**：无新增动画；查看器既有滑动手势遵循 `prefers-reduced-motion`。
- **触控**：缩略图/占位 44×44；回复条 `×` 44×44；查看器按钮既有 ≥44。

---

## 10. 响应式、200% 与中英

- **390×844**：引用块缩略图 44×44；回复条含缩略图约 62px 高；详情页引用块同聊天页。
- **320×568**：气泡 78% 内 44 + 8 gap 后摘要约 160px，2 行省略；回复条文案列约 150px；详情页气泡全宽内不溢出；均无横向滚动。
- **200% 字号**：缩略图/占位固定 44×44 不缩放；发送者 12→24px、摘要 13→26px（仍 2 行 clamp，行高随字号）；回复条随文案增高（最小 48，实际随内容）；详情页元数据/按钮既有规则不变；不截断、不重叠。
- **浅色 / 深色**：原型工具栏切换；全部使用 §2.1 语义 token；浅色回复条底 `--surface-2` + 白色 tile；出站气泡两主题一致亮青底。
- **中 / 英**：`Preview quoted photo` /「预览引用的图片」；摘要 `Photo` /「图片」、`Voice` /「语音」；`Quoted message unavailable` /「引用的消息不可用」；查看器既有双语键（`Photo`、`Previous photo`、`Next photo`、`N of M`、`Couldn’t load this photo.`、`Retry` 等）。英文使用弯撇号 `’`。

---

## 11. 文案键（摘要；完整表见 copy 文档）

| 键 | en | zh-Hans | 用途 |
|---|---|---|---|
| `chat.quotePhotoPreview`（新增，aria） | `Preview quoted photo` | `预览引用的图片` | 引用缩略图按钮 `aria-label`（回复条 / 引用块 / 详情页共用） |

- 复用既有键（不新增）：`chat.photo`、`chat.voice`、`chat.quoteFrom(name)`、`chat.replyUnavailable`、`chat.you`、`chat.cancelReply`、`chat.mediaLoadFailed`、`retry`、`chat.viewerPosition`、`chat.previousPhoto`、`chat.nextPhoto`、`chat.zoomHint*`、`chat.viewerPrivacyNote`、`close`、`back`、`outboxQueued`、`chat.sending`、`chat.mediaSendFailed`、`chat.expired`、`chat.failed` 等。
- 不新增占位 tile 文案（图标装饰 `aria-hidden`）；不新增 toast（点击缩略图直接打开查看器，无成功/失败提示）。

---

## 12. 与现有实现差异清单（供实现与评审）

| 文件 | 变更（建议） |
|---|---|
| `packages/ui/src/QuoteBlock.tsx` | 新增可选 props：`thumb?: { state: "ready"; url: string } \| { state: "placeholder" } \| null`、`onPreviewThumb?: (trigger: HTMLElement) => void`、`onThumbVisible?: () => void`（或等价结构）；图片目标且 `thumb` 非空时渲染 `.msg-quote-body`（`<button type="button" class="msg-quote-thumb" aria-label={t.chat.quotePhotoPreview} onClick={(e) => onPreviewThumb?.(e.currentTarget)}>` + `<img alt="">`，或 `<span class="msg-quote-thumb placeholder" aria-hidden="true">` + 20px 图片图标）+ 摘要；文本/语音/不可用分支 DOM 不变；`blockquote` 仍 inert。**自观察**：`thumb` 为 `placeholder` 且 `onThumbVisible` 存在时，用 `IntersectionObserver` 观察引用块（或占位容器）节点，首次相交触发一次；`thumb` 从 `null` → `placeholder`（手动 reveal）或回调出现时重新挂观察（已相交则立即触发）；`IntersectionObserver` 不可用直接触发。导出纯函数（建议 `quoteImageAttachment(target, revealed)` / `resolveQuoteThumb(...)`）便于测试。图标组件（建议 `QuotePhotoIcon`，与 `DetailsMediaIcon` 同形）。 |
| `packages/ui/src/ChatScreen.tsx` | ① 持久化气泡：计算目标 thumb（`downloads[previewId]` + 目标 seed，`staleSeeds` 生效），传给 `QuoteBlock`；**不外包 `VisibleMedia`**（会插入 `div` 破坏 `.msg.me` 的直接子选择器，且只触发一次）；传 `onThumbVisible`（仅当目标可用、已 reveal、为图片且 thumb 为 placeholder 时提供）→ 回调内用 `quotePrefetchAttemptedRef`（按目标 id）保证只自动尝试一次 → `startDownload(previewId, target.direction === "in" ? "ack" : "view", true)`。② 新增 `openQuoteImage(target, attachment, previewUrl, trigger: HTMLElement \| null)`：`pressSuppressed()`/`viewerClosedAt` 守卫 → `buildViewerEntries(messages.map(effectiveMessageForViewer), …, item => item.direction === "in")`，目标条 URL 回退 `previewUrl` → `openViewerEntries(entries, index, { preferTriggerReturn: true, trigger })`（trigger 来自缩略图按钮 `onClick={(e) => onPreviewThumb(e.currentTarget)}`；`openViewerEntries` 内部写 `viewerReturnRef.current = trigger ?? document.activeElement`，避免其现有 activeElement 赋值覆盖显式 trigger）→ 原图未 ready 时 `startDownload(attachment.mediaId, target.direction === "in" ? "ack" : "view")`。回复条缩略图按钮同样 `onClick={(e) => openQuoteImage(replyTarget, attachment, previewUrl, e.currentTarget)}`。③ `viewerReturnToTrigger` 标志 + `restoreViewerFocus(entryKey, { preferTrigger: true })`：优先回焦 `viewerReturnRef`（显式 trigger 的缩略图按钮），断开时退回既有回退；既有气泡图片打开路径不变。④ 返回键处理顺序：**`viewerRef.current` 分支移到 `detailsTargetRef.current` 之前**；从详情页打开的查看器关闭时回焦缩略图，详情页仍开。⑤ 详情页：`useDialogFocus(detailsTarget !== null && viewer === null, detailsDialogRef, closeDetails)`（查看器打开期间详情页焦点钩子挂起）；给 `MessageDetails` 传 `quoteThumb` 与 `onQuotePreview`（由 `ChatScreen` 用同一份 `downloads` + 目标 seed 计算；不预取）。⑥ 给 `OutboxBubble` 传 `quoteThumb`、`onQuotePreview`、`onQuoteVisible`（预取，同 ① 语义）。 |
| `packages/ui/src/OutboxBubble.tsx` | 新增可选 props：`quoteThumb`、`onQuotePreview`、`onQuoteVisible`；`onQuoteVisible` 直接透传给 `QuoteBlock.onThumbVisible`（由 `QuoteBlock` 自观察，reveal 后重挂，不另写 observer）；其余不变（菜单/重试/时间/caption）。 |
| `packages/ui/src/MessageDetails.tsx` | 新增可选 props：`quoteThumb`、`onQuotePreview`；透传给 `DetailsBubble` → `QuoteBlock`；不调用 `startDownload`；自身媒体只读规则不变。 |
| `packages/ui/src/styles.css` | 新增 `.msg-quote-body`、`.msg-quote-thumb`（含 `.placeholder`）、`.composer-reply-thumb`（含 `.placeholder`）及 `.msg.me` 覆盖、`:active`、`:focus-visible`、桌面 `:hover`、浅色回复条 tile 覆盖（`data-theme="light"` 与 `prefers-color-scheme` 两处）；全部语义 token。另：`.msg.me:has(.msg-media):not(:has(> .msg-caption)):not(:has(> .msg-quote))` 的 `:not(:has(> .msg-quote))` 改为 `:not(:has(.msg-quote))`（非直接子选择器），`mediaBubble.test.ts:69`、`messageReply.test.ts:675` 断言同批更新。 |
| `packages/ui/src/i18n.ts` | `Strings.chat` 增 `quotePhotoPreview: string`（en `Preview quoted photo` / zh「预览引用的图片」）。 |
| `packages/ui/src/MediaViewer.tsx` | **无需改动**（复用）；确认 `z-index: 60` 在 `.detail-page`（50）之上即可。 |
| 不改 | `packages/contracts`、Rust 内核/服务端、数据库 schema、共享命令/错误码、构建清单、壳侧 Swift/Kotlin（`nativeChrome.ts` 不感知引用块缩略图）。 |

---

## 13. 测试清单（共享 UI）

- **QuoteBlock 纯函数/SSR**（`messageReply.test.ts` 扩展 + 新 `quoteThumb.test.ts` 建议）：
  - 图片目标 + ready → `<blockquote class="msg-quote" aria-label="Quoted message from …">` 内出现 `button.msg-quote-thumb[type=button][aria-label="Preview quoted photo"]`、`<img alt="">`、`.msg-quote-body`；发送者/摘要仍 `Photo · caption` / `Photo`；`blockquote` 无 tabindex/click/role=button。
  - 图片目标 + placeholder → `span.msg-quote-thumb.placeholder[aria-hidden="true"]` + 图标，无 `<button>`、无 `<img>`。
  - 文本/语音目标 → 无 `.msg-quote-body`、无 `.msg-quote-thumb`（DOM 与现状一致）。
  - 不可用/未 reveal → 文本占位，无缩略图无 tile；`aria-label` 同可见文本。
  - 多图消息只取第 1 个 attachment；第 1 个非图片（如语音）→ 无缩略图。
  - 摘要/发送者/可用性 helper 行为不变（现有 `quoteSummary`/`quoteTargetAvailable`/`quoteSender` 回归）。
- **ChatScreen 接线**：持久化入站/出站气泡与 outbox 的 `QuoteBlock` 均传 `thumb`/`onPreviewThumb`/`onThumbVisible`；**不**用 `VisibleMedia` 包裹引用块（断言 DOM 中 `.msg.me > blockquote.msg-quote` 仍为直接子元素）；`QuoteBlock` 自观察：占位首次进入视口回调一次；sealed 未 reveal 时 `thumb === null` 不挂观察、回调不触发、不调用 `startDownload`；手动 reveal 后 `thumb` 变 placeholder 重挂观察并触发预取；已尝试过的目标（`quotePrefetchAttemptedRef`）不再重复自动预取（失败后不自动重试）；预取调用 `startDownload(previewId, "ack"|"view", true)` 且仅在可用/已 reveal/图片/占位时；详情页不预取（无 `startDownload`）；`openQuoteImage` 用 `buildViewerEntries` + 目标 id 下标 + `preferTriggerReturn` + 显式 `trigger`（来自 `e.currentTarget`，不读 `document.activeElement`）；返回键顺序断言 viewer 分支先于 details；`useDialogFocus` 详情页条件含 `viewer === null`；从引用打开查看器时原图下载模式按目标方向。
- **回复条**：就绪缩略图按钮、占位 tile、不可用无缩略图三态；点击缩略图把按钮自身作为 trigger 传入并打开查看器，且不取消回复态；`×`/发送/门禁/清理不变（现有 `messageReply.test.ts` 断言更新）。
- **详情页**：`quoteThumb` 透传；就绪可点/占位不可点/不可用文本占位；查看器叠加详情页时返回/Esc 先关查看器并回焦缩略图，第二次关详情（更新 `messageDetails.test.ts` 既有「backRouter prioritizes details」用例为 viewer 优先；同文件 `:114` 的 `useDialogFocus(detailsTarget !== null, …)` 正则会变红须改为 `useDialogFocus(detailsTarget !== null && viewer === null, …)`，`:198` 的返回序/返回路径断言须同批更新为 viewer 先于 details）。
- **查看器**：从引用缩略图打开的页表与气泡打开一致（只含 URL 已就绪图片消息、每消息一条、渲染顺序）；初始页 = 目标消息；翻页夹紧；入站条 `retryable=true` / 出站 `false`；关闭焦点回缩略图（翻页后仍回原缩略图）。
- **样式**：`.msg-quote-body`（flex/center/gap 8）、`.msg-quote-thumb`（44×44、radius 8、cover、`--line`、`--surface-2`、icon 20）、`.msg.me` 覆盖（on-accent 10%/18%/72%、focus 环 `--on-accent`）、`.composer-reply-thumb`（44×44、align-self center、浅色 `--surface` 覆盖）、`:active` opacity 0.82、`:focus-visible` 2px offset 2px；`contrast.test.ts` 语义 token 扫描覆盖（无硬编码色）。
- **i18n**：`chat.quotePhotoPreview` en/zh；英文弯撇号；不新增其它键。
- **回归**：`mediaBubble.test.ts:69`（`.msg.me` 纯图去底色规则：`mediaBubble.test.ts` 与 `messageReply.test.ts:675` 的 `:not(:has(> .msg-quote))` 断言更新为 `:not(:has(.msg-quote))`）、`viewerPaging.test.ts`、`viewerGestures.test.ts`、`messageMenu.test.ts`、`chatQuietDock.test.ts`、`delayedDecryptPages.test.ts`、`messageLinks.test.ts`、`reportUi.test.ts`；共享 UI 全量 + typecheck。

---

## 14. 原型覆盖清单（HTML，43 帧）

`quoted-image-thumbnail-hifi-20270102.html` 为自包含交互稿（工具栏：Dark/Light、中文/EN、100%/200%；390×844 与 320×568 窄屏；A1 可交互）。所有图片为内联 SVG 合成占位图；地址为占位短地址。

| 帧 | 表面 | 内容 | 重点 |
|---|---|---|---|
| A1 | 聊天 · 入站引用块（可交互） | 图片目标就绪（带 caption） | 44×44 cover 缩略图 + 发送者 + `Photo · caption`；点击打开查看器（定位 2/4），关闭回焦缩略图 |
| A2 | 聊天 · 入站引用块 | 图片目标就绪（无 caption） | 摘要仅 `Photo / 图片`；缩略图不替代标签 |
| A3 | 聊天 · 入站引用块 | 缩略图未就绪（下载中） | 44×44 占位 tile + 图标；不可点击、不可聚焦 |
| A4 | 聊天 · 入站引用块 | 加载失败 / 媒体已清除 | 占位 tile（无破图、无错误色、无 Retry） |
| A5 | 聊天 · 入站引用块 | 引用不可用（已过期/已删除/未 reveal） | 仅中性文本 `Quoted message unavailable`；无缩略图无 tile 无发送者 |
| A6 | 聊天 · 入站引用块 | 文本引用（对照） | 无缩略图；DOM/视觉与现状一致 |
| A7 | 聊天 · 入站引用块 | 语音引用（对照） | `Voice · caption`；无波形、无缩略图 |
| B1 | 聊天 · 出站气泡引用块 | 图片目标就绪（青底） | `--on-accent` 系；缩略图 44×44；摘要 74% |
| B2 | 聊天 · 出站气泡引用块 | 缩略图未就绪占位 | 青底占位 tile（on-accent 10%/18%）+ 72% 图标 |
| B3 | 聊天 · 出站气泡引用块 | 缩略图键盘焦点 | `:focus-visible` 2px `--on-accent` 环、offset 2px；Tab 顺序气泡→缩略图 |
| B4 | 聊天 · 出站气泡引用块 | 多图消息只取第 1 张 | 无九宫格、无数量角标；摘要 `Photo · caption` |
| B5 | 聊天 · 出站气泡引用块 | 引用不可用（青底） | 仅文本占位，无缩略图 |
| C1 | Outbox · 等待/发送中 | 图片引用缩略图就绪 | 状态 `Queued / Sending…`；引用块与持久化气泡一致 |
| C2 | Outbox · 失败可重试 | 图片引用缩略图就绪 | 左侧 `Retry`；引用与缩略图保留；状态 `Couldn't send the photo. Try again.` |
| C3 | Outbox · 发送中 | 缩略图占位 | 目标图片未就绪 → tile 占位，不可点 |
| C4 | Outbox · 失败可重试 | 引用不可用 | 仅文本占位，无 tile |
| D1 | 回复条 | 图片目标就绪 | 竖线 + 44×44 缩略图 + 发送者 + `Photo · caption` + ×；点击开查看器 |
| D2 | 回复条 | 图片目标占位（未下载/下载中） | 占位 tile 不可点；发送者 + 摘要照常 |
| D3 | 回复条 | 图片目标加载失败占位 | 同 D2 占位（无破图）；`×` 仍可取消 |
| D4 | 回复条 | 目标不可用 | `Quoted message unavailable`；无缩略图无 tile；`×` 保留 |
| D5 | 回复条 | 文本目标（对照） | 无缩略图（现状） |
| D6 | 回复条 | 语音目标（对照） | `Voice`（无波形无缩略图，现状） |
| D7 | 回复条 · 键盘弹起 | 图片目标就绪 + 键盘 | 回复条在输入行上方、键盘上方；缩略图 44×44 不压缩 |
| E1 | 详情页 · 入站消息 | 顶部引用块缩略图就绪（已缓存） | 可点击缩略图 + 发送者 + 摘要；元数据卡/操作卡不变 |
| E2 | 详情页 · 出站消息 | 顶部引用块缩略图就绪（青底） | 出站气泡青底上的缩略图/焦点环 |
| E3 | 详情页 · 引用图片未就绪 | 占位 tile（不自动下载） | 只读缓存：无加载中、无下载、不可点 |
| E4 | 详情页 · 外层 sealed 未 reveal | 信封态，无引用块 | 不自动 reveal；无缩略图无引用块 |
| E5 | 详情页 · 手动 reveal 后 | 顶部引用块出现（缩略图就绪） | reveal 后随 effective `replyTo` 显示；缩略图可点 |
| E6 | 详情页 · 引用不可用 | 文本占位 | 无缩略图无 tile |
| F1 | 查看器 · 来自入站引用缩略图 | 定位目标图（2 / 4），入站可重试 | 复用 `MediaViewer`；`2 / 4` 计数、上一张/下一张、隐私说明；关闭回焦缩略图 |
| F2 | 查看器 · 来自出站引用缩略图 | view-only（2 / 4） | 出站原图失败无 Retry；仅预览 |
| F3 | 查看器 · 来自回复条缩略图 | 覆盖聊天页（2 / 4） | 回复态与草稿保持不变；关闭回焦回复条缩略图 |
| F4 | 查看器 · 来自详情页引用缩略图 | 查看器（z 60）覆盖详情页（z 50） | 返回/Esc 先关查看器回焦缩略图；详情仍在 |
| F5 | 查看器 · 翻页到相邻图片 | 3 / 4 | 相邻页原图按该条方向获取；两端夹紧不循环 |
| F6 | 查看器 · 入站原图加载失败 | 失败条 + Retry | `Couldn’t load this photo.` + `Retry`；预览仍显示 |
| G1 | 320px · 入站气泡图片引用 | 就绪缩略图 | 气泡 78% 内不溢出；摘要 2 行省略 |
| G2 | 320px · 回复条 | 就绪缩略图 | 缩略图 44×44 与 × 不被压缩；文案列可折行 |
| G3 | 320px · 详情页引用块 | 就绪缩略图 | 气泡/元数据卡不横向溢出 |
| G4 | 200% 字号 · 引用块 | 就绪缩略图 | 缩略图仍 44×44；发送者/摘要放大；摘要 2 行 clamp |
| G5 | 200% 字号 · 回复条 | 就绪缩略图 | 回复条随文案增高；缩略图 44×44；不溢出 |
| G6 | 200% 字号 · 详情页 | 就绪缩略图 | 引用块/元数据/操作卡换行增高 |
| H1 | 焦点 · 入站引用块缩略图 | Tab 到缩略图 | `:focus-visible` 2px `--focus-ring`、offset 2px；文本/占位不可聚焦 |
| H2 | 焦点 · 详情页缩略图 | Tab 到缩略图 | 详情页焦点顺序返回 → 缩略图 → 元数据/操作；Enter 打开查看器 |

> 原型中的地址/图片均为合成占位（短地址 `KL1QYP…7X9F2` 为示意，非真实地址；图片为内联 SVG 合成图）；无真实种子/用户数据。所有英文使用弯撇号 `’`。

---

## 15. 实现风险与技术债

1. **无轻量 preview 对象（技术债）**：本期缩略图复用现有 preview 下载（与气泡图片同一份字节），弱网/大图时首次出现可能较慢；真正的服务端轻量缩略图（小尺寸独立 mediaId）记技术债，本期不做、不改契约/内核/服务端。
2. **共用 2 并发队列**：引用块预取与气泡图片下载共用队列，长会话中可能互相排队；`startedDownloads` 去重、`expiredMediaIdsRef` 过滤与首模式保留沿用现有逻辑，先到先得。若产品后续需要更高优先级，另立需求。
3. **入站预取 ack 口径**：入站引用目标在聊天页可见时以 `ack` 模式预取 preview，会按既有口径回报接收（与气泡图片可见预取一致）；sealed 未 reveal 不触发。若合规要求「仅打开原气泡才 ack」，需改为 `view` 模式并另评。
4. **查看器页表只含 URL 已就绪的图片消息**（既有 `buildViewerEntries` 规则）：相邻图片若尚未就绪不会出现在页表；从引用打开的初始页必在页表内（缩略图就绪即 URL 可解析）。
5. **返回/Esc 优先级改动**：`ChatScreen` 返回键分支需把 `viewerRef` 移到 `detailsTargetRef` 之前，详情页 `useDialogFocus` 在查看器打开期间挂起；既有 `messageDetails.test.ts` 的「details 优先」断言需同步更新为「viewer 优先，关闭后 details 仍开」。
6. **焦点归还**：`restoreViewerFocus` 需支持「优先回触发器」模式（`viewerReturnRef` 由缩略图按钮 `onClick={(e) => onPreviewThumb(e.currentTarget)}` 显式传入的 trigger，不依赖 `document.activeElement`），否则会错误聚焦到会话中目标气泡的图片（可能在视口外）而不是打开查看器的缩略图；触发器断开时退回既有回退。
7. **预取可见性（QuoteBlock 自观察）**：不用 `VisibleMedia` 包裹 `QuoteBlock`——外包一层 `div` 会使 `.msg.me:has(.msg-media):not(:has(> .msg-caption)):not(:has(> .msg-quote))` 的直接子选择器失效（出站图片气泡带引用被误去掉底色/内边距），且 `VisibleMedia` 只触发一次会在 sealed 首次可见时被消耗、reveal 后不再预取。改为 `QuoteBlock` 内部 `IntersectionObserver`：仅当目标可用、已 reveal、为图片且 `thumb` 为 placeholder 时挂观察并回调 `onThumbVisible`；`thumb` 从 `null` → `placeholder` 时重挂观察；`ChatScreen` 用 `quotePrefetchAttemptedRef` 保证同一目标只自动尝试一次。CSS 同步把 `:not(:has(> .msg-quote))` 放宽为 `:not(:has(.msg-quote))`，`mediaBubble.test.ts:69`、`messageReply.test.ts:675` 断言同批更新。outbox 气泡通常在会话底部可见，走同一观察语义。
8. **多图消息**：只取第 1 个 attachment 的既有口径不变；多图消息的其余图片不在缩略图/角标中体现（已知限制，产品已确认）。
9. **出站气泡对比度**：亮青底上不能使用 `--accent-ink`/`--focus-ring`；缩略图占位与焦点环必须用 `--on-accent` 系（与现有引用块规则一致），由 `contrast.test.ts` 扫描兜底。
10. **不新增明文落盘/日志**：缩略图仅复用既有 preview 缓存文件与既有内存状态；不新增日志语句、不记录 message id/media id/正文/地址。

---

## 16. 设计自检（对照已批准口径）

| 口径 | 设计落实 | 自检 |
|---|---|---|
| 仅图片目标显示缩略图；多图只取第 1 个 attachment；文本/语音不变 | §1.3、§4、§14（A6/A7/B4/D5/D6） | 一致；无九宫格/角标/波形 |
| 复用现有 download/preview 缓存与本地 seed；不改契约/内核/服务端；不做轻量 preview | §1.2、§12、§15 | 一致；技术债记录 |
| 就绪缩略图点击复用 `MediaViewer`，会话全部图片定位 + 翻页；入站 ack / 出站 view-only；占位不可点 | §6、§14（F1–F6） | 一致 |
| 聊天页可见时既有队列预取（2 并发）；详情页遵循 B1 不自动下载 | §5、§7、§14（E3） | 一致 |
| 回复条缩略图与引用块一样可点击预览 | §3、§14（D1/D7/F3） | 一致 |
| 未就绪/未 reveal/过期/删除/失败显示占位、不可点、无破图；sealed 不显示不下载不 reveal；手动 reveal 后更新 | §1.3、§7.2、§14（A3–A5/B2/C3/E3/E4/E5） | 一致 |
| aria-label 新增 `chat.quotePhotoPreview`（en/zh） | §9、§11 | 一致 |
| `QuoteBlock` blockquote 仍 inert，仅缩略图按钮可聚焦/Enter/Space；文本/语音不可点；不可用不可点 | §2.3、§9、§14（H1/H2） | 一致 |
| 详情页叠加查看器焦点/返回优先级 | §5.2、§6.2、§9 | 一致（查看器 → 详情 → 会话） |
| 方形 cover、热区 ≥44×44、语义 token、无 emoji | §2、§14 | 一致 |
| 200% / 320px / 中英 / 深浅色 | §10、§14（G1–G6 + 工具栏） | 一致 |
