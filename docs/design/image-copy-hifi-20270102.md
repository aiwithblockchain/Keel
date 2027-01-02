# 图片消息复制（Copy image）· 高保真规格（2027-01-02）

- 日期：2027-01-02
- 状态：设计线定稿（Steven），随本项设计稿提交独立评审；评审通过前不编码、不 commit/push、不 bump。**修订 60 r2（2027-01-02 实现对齐回填，Vera 快审）**：outbox MIME 口径改为「`previewPath` 存在时 MIME 为 `image/jpeg`（picker 预览 JPEG）；仅回退 `source.path` 时取 `source.mime`」、outbox 可点要求 `path` 与 `mime` 同时非空；适配器签名为位置参数 `writeImageToClipboard(path: string, mime: string): Promise<boolean>`，仅壳命令 `clipboard_write_image` 用 `{ path, mime }` 对象参数（见 §1.2、§2.3、§3.2、§7、§12）。
- 口径来源：总架构师 2027-01-02 下发、主 PM 转达的用户拍板（独立菜单项 A1；仅图片且已就绪可点；保留 Copy 文字语义；不做保存相册/分享/粘贴发送/自动清剪贴板）；技术调研见 `_meta/image-copy-research-20270102.md` §0/§4/§5（opus，只读）。
- 配套：[高保真 HTML](image-copy-hifi-20270102.html)（33 帧）· [文案表](image-copy-copy-20270102.md)
- 基线：长按消息菜单既有规格 [message-longpress-menu-hifi-20261231.md](message-longpress-menu-hifi-20261231.md)（4 项菜单）与 [quoted-image-thumbnail-hifi-20270102.md](quoted-image-thumbnail-hifi-20270102.md)（同会话相邻批次，不改其画面）。
- 实现事实基线（2027-01-02 只读核对）：`packages/ui/src/ChatScreen.tsx:219-224`（`messageMenuItemCount`）、`:6300-6385`（菜单 JSX）、`:2704-2758`（复制处理）、`:4859-4866`（`messageMenuCopyText`）、`:5266-5276`（`previewId` 与本地 seed）、`:5570-5600`（outbox 图片打开查看器取 `previewPath ?? source?.path`）；`packages/ui/src/messageMenu.ts:2-6/47-50`（184 / 48 / 8 / gap 4 / margin 12 与估高）；`packages/ui/src/styles.css:4076-4174`（`.msg-menu` 系列）、`:1544-1565`（`.ob-toast`）；`packages/ui/src/i18n.ts:1759-1764 / 2886-2891`（`report.*` 文案）。落码后对齐（2027-01-02 只读核对已提交实现）：`packages/ui/src/ChatScreen.tsx:2748-2777`（`messageMenuImageTarget`：outbox `path = previewPath ?? source?.path`、`mime = previewPath ? "image/jpeg" : source?.mime`，`path && mime` 才返回；已落库 `state.path` 与 `state.mime` 同时非空）、`:2785-2817`（`copyImageFromMenu`，`:2805` 以位置参数调用 `writeImage.call(adapter, source.path, source.mime)`）；`packages/ui/src/media.ts:126`（`writeImageToClipboard?(path: string, mime: string): Promise<boolean>`）；`client/ios/src/media.ts:249-262`（适配器内以 `{ path, mime }` 对象参数调 `clipboard_write_image`）。

## 0. 摘要

1. 图片消息（含带 caption 的图片与乐观 outbox 图片）的长按菜单新增独立项 **Copy image / 复制图片**，位于既有 **Copy 之后、Info 之前**：`Reply / Copy / Copy image / Info / Copy address`（入站 5 项）；出站 4 项（无 Copy address）；outbox 图片 2 项（Copy / Copy image）。文本、语音消息菜单不变。
2. **仅 `kind = image` 的附件显示该行**；可点条件 = **气泡当前显示的图片已就绪**（与气泡同一份就绪判定）；未下载 / 下载中 / 加载失败 / 媒体已清除或过期不可用 → 禁用灰态（`disabled` + `aria-disabled="true"` + `opacity: 0.4`，与 Copy 相同），仍占行位。
3. **既有 Copy 语义不变**：带 caption 的图片，Copy 复制 caption 文字，Copy image 复制图片本身；纯图 Copy 仍禁用。两个动作互不影响。
4. 点击 Copy image → 经壳侧原生命令 `clipboard_write_image({ path, mime })` 把**气泡当前显示的已就绪图片文件**写入系统剪贴板（不额外下载、不升级原图）；`path` 取自就绪状态的 `path`（`MediaDownloadState.ready.path` / `LocalMediaSeed.path`；outbox 取 `previewPath ?? source?.path`，MIME 取 `previewPath ? "image/jpeg" : source?.mime`，见 §1.2）。成功：关闭菜单 + Toast `Image copied.` /「图片已复制。」；失败：菜单保持打开、就地 `role="alert"` `Couldn’t copy this image.` /「复制图片失败。」，不弹 Toast、不写日志、失败关闭。
5. 不新增 CSS 规则、主题 token、系统权限、服务端/契约/内核改动；只新增 1 个 20px 线图标 `CopyImageIcon`、3 个 `report.*` 文案键，并更新 `messageMenuItemCount` 的按图片条件计数（5 项估高 248px，DOM 实测 250px）。
6. 菜单定位算法不变（气泡上方优先、下方回退、12px 边距夹紧、`max-height: vh − 24px` 内部滚动）；320px、200% 字号、小视口/键盘弹出下不横向溢出、不截断、可滚动到达全部 5 项。
7. 隐私与门控：只允许复制**已揭示且已就绪**的图片；自动解密关闭的信封态不渲染 `.msg` 气泡、不弹菜单、不显示 Copy image、不触发下载或自动 reveal；iOS 写 `UIPasteboard` 用 `localOnly: true`（不随通用剪贴板同步到其它 Apple 设备）；Android 用 `ClipData.newUri` + 既有 FileProvider 指向独立 clipboard staging（不进相册/MediaStore），随 Keel 既有明文清理口径在锁屏/退出/擦除时清除；不自动清剪贴板。

**明确不做**：保存到相册、系统分享/转发、图片粘贴进 Keel 输入框发送、剪贴板自动清理、语音/文件/文本复制新入口、多选/图集复制、二次确认弹窗、对未就绪图片的「先下载再复制」。

## 1. 范围与数据来源

### 1.1 纳入 / 不做

| 纳入 | 不做 |
|---|---|
| 图片消息长按菜单新增 Copy image（纯图、带 caption 图片、入站/出站已落库图片、乐观 outbox 图片） | 保存相册、系统分享/转发 |
| 就绪/未就绪/失败/过期禁用态；成功 Toast；失败就地 alert | 图片粘贴进 Keel 输入框发送（Keel 自身输入框不接受粘贴图片） |
| 中英文、深/浅色、100%/200%、320px、小视口滚动 | 剪贴板自动清理（与文本 Copy 一致，不做延迟清空） |
| 信封态无菜单、不下载、不 reveal（沿用既有门控） | 语音/文件复制、多选/图集复制、消息菜单新增其它项 |
| 壳侧原生命令、无新权限、无服务端/契约/内核改动 | 二次确认弹窗、禁用原因提示文案、复制前自动下载原图 |

### 1.2 就绪判定与数据来源（与气泡同一份）

| 目标 | 是否显示 Copy image | 可点（已就绪）判定 | 复制对象 |
|---|---|---|---|
| 已落库图片消息（入站/出站） | `messageBodyKind(effectiveMessage) === "attachment"` 且 `effectiveMessage.attachments?.[0]?.kind === "image"` | 气泡当前显示的图片状态为 `ready`：`viewWithLocalCopy(downloads[previewId], seed)?.phase === "ready"`，其中 `previewId = attachment.previewMediaId ?? attachment.mediaId`，`seed = staleSeeds.has(message.id) ? undefined : localMedia.current.get(message.id)`（与 `IncomingImage` 的 `state` 完全同源） | 该就绪状态的 `{ path, mime }`：`path` 为原始本地路径（`MediaDownloadState.ready.path` / `LocalMediaSeed.path`，与 `url: displayUrl(path)` 同源；见下方「复制源 path 的数据来源」），`mime` 为该就绪状态的 `mime` |
| 乐观 outbox 图片（`OutboxItem.kind === "image"`） | 恒显示（`kind === "image"`） | `path = item.previewPath ?? item.source?.path` 与 `mime = item.previewPath ? "image/jpeg" : item.source?.mime` **同时非空**（`path` 与 outbox 点击开查看器同一取值） | 该本地预览文件路径 `path` + `mime`：**`previewPath` 存在时 MIME 为 `image/jpeg`**（picker 生成的 JPEG 预览，与 `imageToJpeg` 产出一致）；**仅回退 `source?.path` 时取 `item.source?.mime`**（2027-01-02 实现对齐回填） |
| 文本 / 语音消息 | 不显示 | — | — |
| 系统行（undecodable / unknown / 已移除） | 无菜单 | — | — |
| 自动解密关闭、信封未揭示 | 无菜单（信封态不渲染 `.msg` 气泡） | — | — |
| 自动解密关闭、已手动 reveal | 按 reveal 后的有效消息（`effectiveMessageForViewer`）判断是否图片 | 同「已落库图片」；未就绪为禁用 | 同左 |

- **多附件**：与气泡/查看器/引用缩略图一致，只认 `attachments[0]`；第 1 个附件不是图片则不是图片消息（不显示 Copy image）。
- **复制源 path 的数据来源（2027-01-02 评审回填 P1-1）**：现状 `MediaDownloadState.ready` 只有 `url`（= `displayUrl(result.path)` = `convertFileSrc(path)`）与 `mime`、**没有本地路径**（`packages/ui/src/media.ts:206-214`；`ChatScreen.tsx:1928-1937` 在 `runDownload` 成功回调里生成 ready 时丢弃了 `result.path`）；`LocalMediaSeed` 也只有 `url`/`mime`（`media.ts:217-224`）；`MediaAdapter` 没有 url→path 方法。因此本项要求：
  1. `packages/ui/src/media.ts`：`MediaDownloadState.ready` 增加 `path: string`（原始本地路径，与 `url` 同源）；`LocalMediaSeed` 增加 `path: string`（发送方 seed 构造时存 `converted.path` / 本地原文件路径；当前 main 无 seed 写入点，但类型与文档需一致，未来 seed 可用）；`viewWithLocalCopy` 在 seed 生效时把 `path` 一并透传到返回的 ready 状态（下载已 ready 时保留其 `path`）。
  2. `packages/ui/src/ChatScreen.tsx`：`runDownload` 的 `.then` 里把 `result.path` 与 `url: media.displayUrl(result.path)` 一起存入 ready 状态（同一来源，不反解 `url`、不从 `url` 猜路径）。
  3. outbox 沿用 `previewPath ?? source?.path`（本地预览 JPEG 路径）：**`previewPath` 存在时 MIME 为 `image/jpeg`**（picker 生成的 JPEG 预览，与 `imageToJpeg` 产出一致）；**仅回退 `source?.path` 时 MIME 取 `item.source?.mime`**。`path` 与 `mime` 同时非空才视为可点（P3-2）。
  4. `messageMenuImageTarget` 只从「就绪状态」取 `{ path, mime }`（`viewWithLocalCopy(downloads[previewId], seed)` 的 ready 状态里 `path` + `mime`；outbox 取 `previewPath ?? source?.path` + `previewPath ? "image/jpeg" : source?.mime`，二者同时非空才返回）；未就绪返回 `null`。
  5. 测试夹具同步：构造 `MediaDownloadState` ready / `LocalMediaSeed` 的既有夹具（`messageReply.test.ts:314`、`media.test.ts:1209/1218/1229` 等）补 `path`；`media.test.ts` 断言 `viewWithLocalCopy` 透传/保留 `path`。
- **`effectiveMessage`**：`autoDecryptOn` 时即 `message`；关闭时取 `effectiveMessageForViewer(message)`（揭示缓存合并后的消息，`ChatScreen.tsx:2655` 起）。信封未揭示没有菜单，故不存在「从菜单复制未揭示内容」的路径。
- **不触发下载 / 不升级原图**：点按 Copy image 只读当前已就绪文件；未就绪时该行禁用，不因点按或长按而调用 `startDownload`、不打开查看器、不改变 `downloads` 状态。已就绪但原图尚未下载（若未来 `previewMediaId` 产出）时复制气泡显示的预览，不等待原图。
- **过期**：消息状态为 `Expired`（TTL 已过期但仍可见）时「Reply」禁用（既有）；Copy image 只看图片是否仍就绪——图片已就绪则可点，媒体已清除/不可用（`downloads[previewId]` 失败且 `isMediaGone`，或状态缺失）则禁用。消息已被 TTL 移除（不在列表）则无菜单。

### 1.3 显隐、可点与项数矩阵

| 目标 | Reply | Copy | **Copy image** | Info | Copy address | 项数 | 估高（实测） |
|---|---|---|---|---|---|---|---|
| 入站图片（就绪） | 可用 | caption 非空可用；纯图禁用 | **可用** | 可用 | 可用 | 5 | 248（250） |
| 入站图片（未就绪/失败/过期不可用） | 可用 | 同上 | **禁用** | 可用 | 可用 | 5 | 248（250） |
| 入站图片（消息 Expired、纯图、图片仍就绪） | 禁用 | 禁用 | **可用**（首个可用项） | 可用 | 可用 | 5 | 248（250） |
| 出站已落库图片 | 可用（Expired 禁用） | caption 非空可用；纯图禁用 | **就绪可用 / 未就绪禁用** | 可用 | — | 4 | 200（202） |
| 乐观 outbox 图片 | — | caption 非空可用；纯图禁用 | **本地预览 `path` 与 MIME 同时非空可用** | — | — | 2 | 104（106） |
| 入站文本 / 语音 | 可用（Expired 禁用） | 文本按正文；语音按 caption | 不显示 | 可用 | 可用 | 4 | 200（202） |
| 出站文本 / 语音 | 可用（Expired 禁用） | 同上 | 不显示 | 可用 | — | 3 | 152（154） |
| 乐观 outbox 文本 / 语音 | — | 有文本/caption 可用 | 不显示 | — | — | 1 | 56（58） |
| 信封未揭示 / 系统行 | 无菜单 | — | — | — | — | 0 | — |

- 估高公式不变：`estimateMessageMenuHeight(itemCount) = itemCount × 48 + 8`（不含 1px 上下描边与 `::before` 分隔线；首帧估算，渲染后 DOM 实测替换，实测值 > 0 才采用）。
- 失败 alert 行附加在列表下方，卡片增高约 32px（5 项含错误行实测约 282px；4 项约 234px），ResizeObserver 重算位置，保持不溢出。

## 2. 视觉规范

### 2.1 Token（全部复用 `styles.css`，不新增主题 token、不写硬编码色）

| 用途 | 既有 token / 规则 |
|---|---|
| 菜单玻璃底 / 边 | `--menu-glass-bg` / `--menu-glass-border` + `backdrop-filter: blur(28px) saturate(1.8)` + 双层阴影（既有 `.msg-menu`） |
| 行文字 | `--text`（16px / 500 / line-height 1.3） |
| 行图标 | `--text-muted`（20×20，`currentColor`） |
| 行按下 | `--surface-2`（`:active:not(:disabled)`） |
| 行分隔线 | `--menu-glass-border`（第 2 行起 `::before`，`left/right: 16px`） |
| 焦点环 | `--focus-ring`（2px、`outline-offset: -2px`） |
| 禁用 | `opacity: 0.4`（行整体，含图标与文字） |
| 失败 alert | `--danger-ink`（`.msg-menu .report-error`，12px / 1.45 / 600） |
| 成功 Toast | 既有 `.ob-toast`：`--surface-2` 底、`--line-strong` 边、`--text` 字 13px、10px 圆角、底部 `74px + safe-area` |

- Copy image 行与其余行完全同规格，不做强调色、不加「New」徽标、不与 Copy 合并成分组。

### 2.2 尺寸与图标

| 项 | 规格 |
|---|---|
| 菜单宽度 | 既有：`width: max-content; min-width: min(var(--msg-menu-width, 184px), calc(var(--msg-menu-vw, 100vw) - 24px)); max-width: calc(var(--msg-menu-vw, 100vw) - 24px)`。100% 字号下 184px（`Copy address` 为最长项）；`Copy image` 更短，不撑宽菜单 |
| 行 | `min-height: 48px`、`padding: 0 16px`、`gap: 10px`；200% 字号时 `line-height 1.3 × 32px ≈ 41.6px < 48px`，行高仍 48px（与既有 4 项菜单一致）；更窄视口触发 `overflow-wrap: anywhere` 时按内容增高 |
| 图标盒 | 20×20（`viewBox 0 0 24 24`），`stroke-width: 1.7`、圆头圆角、`fill: none`、`stroke: currentColor`、`aria-hidden="true"`、`focusable="false"` |
| 文案 | 16px / 500 / `line-height: 1.3`，左对齐，`overflow-wrap: anywhere`，不截断、不省略 |

**新增图标 `CopyImageIcon`（20px 线性「复制 + 图片」）**——沿用 CopyIcon 的双层方框轮廓，在前方方框内加太阳与山形，保证与 Copy 同族但一眼可辨：

```html
<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor"
     stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"
     aria-hidden="true" focusable="false">
  <rect x="9" y="9" width="11" height="11" rx="2" />
  <circle cx="12.4" cy="12.4" r="1.15" />
  <path d="m10.5 17.4 2.3-2.3 1.7 1.7 1-1 2 2" />
  <path d="M5 15V6a2 2 0 0 1 2-2h9" />
</svg>
```

- 后层轮廓 `M5 15V6a2 2 0 0 1 2-2h9` 与前方 `rect 9 9 11 11 rx 2` 与既有 `CopyIcon`（`ChatScreen.tsx:6670`）逐点一致；只在前方方框内加 1 个太阳点与 1 条山形折线（与既有 `PhotoIcon`/`QuotePhotoIcon` 的「太阳 + 山」母题一致）。
- 与既有图标并列时：Reply（左弯箭头）→ Copy（双层方框）→ **Copy image（方框内山与太阳）** → Info（圆圈 i）→ Copy address（@）。不新增图标库依赖，直接内联 SVG（与 `CopyIcon`/`InfoIcon`/`AddressIcon` 同一写法）。

### 2.3 结构与建议类名（与生产源码对齐）

- 菜单结构不变：`.msg-menu-layer` → `.msg-menu[role="dialog"][aria-modal="true"]` → `.msg-menu-list[role="menu"]` → `button.msg-menu-item[role="menuitem"]`（`<CopyImageIcon /><span className="label">{t.report.copyImage}</span>`）→ 失败时 `<p className="report-error" role="alert">{copyError}</p>`。
- 新增位置：在 Copy 按钮之后、Info 按钮之前插入条件渲染的 Copy image 按钮（仅图片目标）；出站/入站/outbox 共用同一按钮，禁用条件由就绪判定给出。
- **不新增 CSS 规则**：`.msg-menu` / `.msg-menu-item` / `.msg-menu .report-error` / `.ob-toast` 既有规则已覆盖第 5 项、禁用态、焦点环、换行、滚动与 Toast。
- 建议辅助函数（供实现与测试命名对齐，非强制）：
  - `messageMenuImageTarget(target, effectiveMessage)` → `{ path, mime } | null`（从就绪状态取：已落库取 `viewWithLocalCopy(downloads[previewId], seed)` 的 ready 状态 `path` + `mime`；outbox 取 `previewPath ?? source?.path` + `previewPath ? "image/jpeg" : source?.mime`，`path` 与 `mime` 同时非空才返回；未就绪返回 null，同时区分「是否图片消息」用于显隐）。
  - `copyImageFromMenu(target)`：防重入 guard → 经 `messageMenuImageTarget` 取 `{ path, mime }` → 以位置参数调壳侧适配器 `writeImageToClipboard(path, mime)`（适配器内再以对象参数调壳命令 `clipboard_write_image({ path, mime })`）→ 成功 `closeMessageMenu()` + `setMessageToast(t.report.imageCopied)`；失败 `setCopyError(t.report.imageCopyFailed)`。

### 2.4 颜色与对比度

- 不新增配色；Copy image 行的图标与文字对比度与既有菜单行完全相同（`--text` 对菜单玻璃、`--text-muted` 图标对菜单玻璃的既有实测值沿用长按菜单设计稿 §2/§8.2）。
- 禁用行 `opacity: 0.4`（禁用控件不要求对比度，但仍可辨，与 Copy 禁用一致）。
- 失败 alert 用 `--danger-ink`；成功 Toast 用既有 `.ob-toast` 配色；不靠颜色单独表意（失败有文本 + `role="alert"`，成功有文本 + `role="status"`）。
- 深/浅色两主题使用同一语义 token；原型工具栏可切换验证（A1/A2/E2 为四种主题 × 语言组合的基准帧）。

## 3. 菜单项与交互

### 3.1 顺序与显隐

- 固定顺序：**Reply → Copy → Copy image → Info →（仅入站已落库）Copy address**；第 2 行起每行 `::before` 分隔线（n 项 n − 1 条；outbox 单项无分隔线）。
- Copy image 只在目标为图片消息（含 outbox 图片）时出现；文本/语音消息菜单与 0.3.82 现状逐像素一致。
- 图片消息的项数：入站 5、出站已落库 4、outbox 图片 2；`messageMenuItemCount` 按目标是否图片条件计入（见 §4.1）。
- 无删除、无表情回应、无危险色、无二级菜单；Copy image 与 Copy 平级、不嵌套。

### 3.2 点击流程

1. 用户点按 Copy image（或键盘 Enter/Space）。
2. UI 校验：目标仍为图片、仍已就绪，且就绪状态带 `path` 与 `mime`（`MediaDownloadState.ready.path` / `LocalMediaSeed.path` 与对应 `mime`，二者同时非空；或 outbox `previewPath ?? source?.path` + `previewPath ? "image/jpeg" : source?.mime`，二者同时非空）；否则不调用壳命令（不应发生：禁用行不可聚焦不可触发；若竞态导致状态失效则按失败处理）。
3. 防重入：一次复制在途时忽略重复点按（内部 ref 守卫）；不显示 spinner、不改按钮文案、不置灰整行（操作通常瞬间完成，避免闪烁）。
4. 调壳侧适配器 `writeImageToClipboard(path, mime)`（位置参数；适配器内以对象参数 `{ path, mime }` 调原生命令 `clipboard_write_image`，返回布尔；壳侧校验 `path` 必须落在 §6 白名单目录 `received/**` 或 `drafts/**` 内，并校验图片 MIME 魔数与 10 MB 上限，失败关闭）。
5. **成功**：关闭菜单（既有 `closeMessageMenu()`，焦点回原气泡 `preventScroll: true`）→ 显示 Toast `t.report.imageCopied`（既有 `messageToast` / `.ob-toast` `role="status"` `aria-live="polite"`）。
6. **失败**（命令返回 `false`、抛错、超时、路径校验不通过）：菜单保持打开；`setCopyError(t.report.imageCopyFailed)`，在列表下方就地显示 `.msg-menu .report-error[role="alert"]`；焦点留在 Copy image 行；不弹 Toast、不关闭菜单；用户可再次点击重试或关闭菜单。卡片增高由既有 ResizeObserver 重测定位。

### 3.3 既有 Copy 语义不变

- 带 caption 的图片消息：Copy 复制 caption 文字（`messageCopyText` / `messageMenuCopyText` 不改），成功 `report.messageCopied`，失败 `report.copyFailed`；Copy image 复制图片本身，成功 `report.imageCopied`，失败 `report.imageCopyFailed`。两者互不清空对方的错误态以外的状态；打开/关闭菜单仍清空 `copyError`。
- 纯图片（无 caption）：Copy 仍禁用（`disabled` + `aria-disabled="true"`），Copy image 可用（就绪时）。
- 文本、语音、outbox 文本的 Copy 行为与文案不变。

### 3.4 不触发下载、揭示或日志

- 长按打开菜单、点击 Copy image（成功或失败）均不调用 `startDownload`、不打开查看器、不写 `plaintextCache`、不改变 `autoDecryptMessages` 或 reveal 状态。
- 不记录图片内容、文件路径、媒体 id、消息 id、地址到任何日志/崩溃上报/分析事件；Toast 与错误文案只含固定本地化句子。
- 信封态（自动解密关闭且未揭示）不渲染 `.msg` 气泡，长按/右键/Context Menu 无响应，天然不出现 Copy image；手动 reveal 后按 §1.2 判定。

## 4. 菜单几何：5 项菜单、320px、200% 与小视口

### 4.1 `messageMenuItemCount` 规格（含图片条件）

| 目标 | 计算 |
|---|---|
| 已落库消息 | `base = direction === "in" ? 4 : 3`（Reply / Copy / Info / +Copy address）；若为图片消息（§1.2 条件）则 `+ 1` → 入站图片 **5**、出站图片 **4**、入站非图片 4、出站非图片 3 |
| 乐观 outbox | `1 + (item.kind === "image" ? 1 : 0)` → outbox 图片 **2**、outbox 文本/语音 **1** |

- 实现提示：`messageMenuItemCount` 现签名为 `(target) => number`（`ChatScreen.tsx:219-224`）；新增图片条件时须与菜单渲染使用同一「有效消息」（揭示缓存合并后的消息）与同一 `isImageMessage` 判定，避免首帧估算与 DOM 项数不一致；若签名改为额外传入布尔/有效消息，同步 `messageMenu.test.ts`。
- 估高：`itemCount × 48 + 8` → 5 项 **248**、4 项 200、3 项 152、2 项 104、1 项 56；DOM 实测（含 1px 上下描边，分隔线 `::before` 不占位）：5 项 **250**、4 项 202、3 项 154、2 项 106、1 项 58；含失败 alert 行再加约 32px（5 项约 282）。首帧用估算，渲染后实测 > 0 才替换；`ResizeObserver` 监听尺寸变化（200% 换行、错误行出现/清除、旋转）。

### 4.2 定位

- 算法与常量不变：`MESSAGE_MENU_GAP = 4`、`MESSAGE_MENU_MARGIN = 12`、`MESSAGE_MENU_WIDTH = 184`；锚点 = 被按气泡（图片气泡）的 `getBoundingClientRect()`。
  1. 水平：`left = clamp(anchorLeft + rect.width/2 − menuWidth/2, 12, viewport.width − menuWidth − 12)`。
  2. 垂直：`above = anchorTop − 4 − menuHeight`；`above ≥ 12` → 上方；否则 `below = anchorBottom + 4`，`below + menuHeight ≤ viewport.height − 12` → 下方；否则 `top = clamp(above, 12, max(12, viewport.height − menuHeight − 12))`，配合 `max-height: calc(var(--msg-menu-vh) − 24px)` + `overflow-y: auto` 内部滚动。
  3. 无锚点：可视视口居中（`margin` 兜底）。
- 视口来源仍为 raw `visualViewport`（`width/height/offsetTop/offsetLeft`），`--msg-menu-vw` / `--msg-menu-vh` 仅正值写入，`<= 0` 不写走 CSS 回退；与 4 项菜单同一代码路径。
- 5 项菜单更高（估 248 / 实测 250）：气泡靠近顶部时上方放不下 → 自动落到下方；靠近底部时上方优先（通常成立）；上下都放不下（小视口/键盘/200%）→ 夹紧 12px 并内部滚动。菜单不遮挡被按气泡到不可操作（4px gap），点外部关闭。

### 4.3 320px、200% 与小视口

| 场景 | 宽度 | 高度 | 行为 |
|---|---|---|---|
| 390×844 / 100% | 184px（`max-content`，最长项 Copy address） | 250px（5 项） | 上方/下方按算法放置，12px 边距内 |
| 320×568 / 100% | `min(184, 320 − 24 = 296) = 184`；水平夹紧范围 12–124 | 250px | 放得下（可用高 544）；不横向溢出 |
| 390×844 / 200% | 中文约 192px、英文约 259px（`max-content` 随 32px 标签增长；上限 `vw − 24`） | 250px（行高仍 48px） | 5 项各一行、不折词、不截断；达到 `max-width` 才 `overflow-wrap: anywhere` 换行 |
| 320×568 / 200% | 中文约 192px、英文约 259px ≤ 296px | 250px | 不横向溢出；纵向放得下 |
| 320×568 / 键盘弹出（可视高约 308px） | 同上 | 250px ≤ 308 − 24 = 284 | 放得下；若键盘更高导致可用高 < 274px → 夹紧 + 内部滚动 |
| 小视口（可视高 240px） | 184px（或 200% 随文案） | `max-height = 216px`，内容 250px → 内部滚动 | 菜单 `top: 12px`、`overflow-y: auto`，可滚动到达 Copy address；不溢出屏幕 |

- 200% 文案宽度：与既有 4 项菜单实测同源（最长项仍为 `Copy address` /「复制地址」；`Copy image` 更短，不改变宽度）；行高因 `line-height 1.3 × 32px = 41.6px < 48px` 保持 48px，5 项高度与 100% 相同（250px）。
- 滚动条为系统默认细滚动条（原型 `.scroll-demo` 仅演示）；滚动不改变锚点；内部滚动与页面滚动互不传递（`overscroll-behavior` 沿用既有弹层）。

## 5. 无障碍、焦点与键盘

- 语义不变：`role="dialog"` + `aria-modal="true"` + `aria-label={t.report.messageMenuTitle}`（`Message` /「消息」）包裹 `role="menu"`；每项 `role="menuitem"`；Copy image 的可见标签即其可访问名（`Copy image` /「复制图片」）；图标 `aria-hidden="true"`。
- 禁用：原生 `disabled` + `aria-disabled="true"`，不可聚焦、不触发（与 Copy 禁用一致）；读屏读作 disabled，标签不变。
- 初始焦点：打开后延后到 `requestAnimationFrame`，落在**首个可用项**——入站就绪图片为 Reply；纯图且消息 Expired（Reply 禁用、Copy 禁用）时为 **Copy image**（A6/G2）；outbox 图片纯图为 Copy image（G4）。既有 `useMenuKeyboard` 的 ↑/↓ 循环、Home/End、Esc 关闭、Tab 陷阱、关闭回焦原气泡（`preventScroll: true`）全部不变；禁用项不进入循环焦点。
- 焦点环：`2px solid var(--focus-ring)`、`outline-offset: -2px`（行圆角 0），与既有行一致。
- 成功 Toast：`role="status"` `aria-live="polite"`（既有 `messageToast`）；失败 alert：`role="alert"`（即时播报），焦点不跳走。
- 触控：行高 ≥ 48px（整行可点）；长按 450ms 打开、移动 > 10px 取消、`pressSuppressed` 400ms 防误触——均沿用既有。
- 减少动效：不新增动画；Toast 沿用既有 0.18s 淡入（`prefers-reduced-motion` 既有规则）。

## 6. 隐私、安全与平台口径

- **可复制范围最小化**：只复制用户已能看见且已就绪的图片（已揭示、已下载/本地 seed）；未就绪、失败、过期不可用、信封未揭示均不可复制；不把媒体 id、消息 id、地址、文件路径写入剪贴板。
- **显式导出**：复制图片与复制文字同性质——用户主动点击后的显式带出；不做二次确认（与 Copy 及主流 App 一致）；不自动清剪贴板（Keel 定时清剪贴板只用于助记词/导出密钥等高敏秘密）。
- **iOS**：壳侧 `clipboard_write_image` 用 `UIPasteboard`，以 `localOnly: true`（`setItemProviders(_:localOnly:expirationDate:)`）写入，**阻止通用剪贴板同步到用户其它 Apple 设备**；其它 App 仍可在用户手势下粘贴读取。写剪贴板不触发权限或粘贴提示（提示只约束读方 App 的程序化读取）。UTI 表示按 `mime` 覆盖 `public.jpeg` / `public.png` / `public.image`。**允许的复制源目录（白名单）**：下载明文 `secure/media-tmp/shell/received/**`；发送 seed / 本地预览 / outbox 预览 `secure/media-tmp/shell/drafts/**`（两者均在 `$APPLOCALDATA`/`$APPDATA` 的 `secure/media-tmp/shell/` 下，与 assetProtocol scope 对应）。壳侧对 `path` 做 canonicalize 与逐级真实目录校验：canonicalize 后必须落在 `received/` 或 `drafts/` 内；拒绝符号链接逃逸、`..`、相对路径、其它目录（含 `media-tmp/kernel`）。
- **Android**：壳侧 `clipboard_write_image` 用 `ClipData.newUri(contentResolver, label, uri)`，`uri` 由既有 `androidx.core.content.FileProvider`（`${applicationId}.fileprovider`，`grantUriPermissions="true"`）生成，`file_paths.xml` 新增独立 clipboard staging 目录映射（`filesDir/clipboard-staging/`，provider 名 `clipboard_staging`）；图片先复制到该 staging 文件，**不进相册/MediaStore、不直接引用 `received/`**。**允许的复制源目录（白名单）**：下载明文 `media-tmp/shell/received/**`；发送 seed / 本地预览 / outbox 预览 `media-tmp/shell/drafts/**`（均在 app 私有 `media-tmp/shell/` 下；不引用 `media-tmp/kernel` 子树）。canonicalize 后必须落在 `media-tmp/shell/received/` 或 `media-tmp/shell/drafts/` 内，拒绝符号链接逃逸、`..`、相对路径与其它目录。staging 随 Keel 既有明文清理口径：下一次复制覆盖、启动清扫、锁屏/退出/擦除时删除——因此**复制后锁屏/退出再粘贴会失败，解锁后重新复制即可**（安全优先，有意行为）。Android 13+ 系统剪贴板预览显示缩略图（不设 `EXTRA_IS_SENSITIVE`，便于用户确认复制内容）；粘贴方读走的副本 Keel 无法控制。
- **无新权限**：不新增相册/存储/剪贴板权限，不改权限中心；无服务端、契约、内核改动；不新增明文目录/生命周期（Android clipboard staging 为既有明文生命周期内的新暂存文件，随锁屏/退出/擦除清理；iOS 仅系统 pasteboard）。
- **失败关闭**：`path` 必须落在 §6 所列白名单目录（iOS `secure/media-tmp/shell/received/**` 或 `drafts/**`；Android `media-tmp/shell/received/**` 或 `drafts/**`）内、MIME 仅允许图片类型（JPEG/PNG 等，按文件魔数校验）、大小受既有明文上限（10 MB）约束；任何校验失败/读写异常均返回失败 → UI 显示 alert，不写入占位图或部分内容；不记录含路径/内容的日志。
- **应用内粘贴发送**：Keel 输入框不接受粘贴图片发送（明确不做）；复制后的去向是系统备忘录、邮件、其它 App。

## 7. 与现有实现差异清单（供实现与评审，非本批改动）

| 位置 | 现状（2027-01-02） | 本项要求 |
|---|---|---|
| `packages/ui/src/ChatScreen.tsx:6300-6385` | 菜单项：Reply（消息）/ Copy / Info（消息）/ Copy address（入站） | Copy 之后插入条件 Copy image 行（图标 + `t.report.copyImage`）；`disabled` / `aria-disabled` 由就绪判定给出；点击调复制处理 |
| `packages/ui/src/ChatScreen.tsx:219-224` | `messageMenuItemCount`：outbox 1、入站 4、出站 3 | 按图片条件：outbox 图片 2；入站图片 5；出站图片 4；其余不变（与渲染同一有效消息/判定） |
| `packages/ui/src/ChatScreen.tsx:1928-1937`（`runDownload` 成功回调） | 生成 ready 状态时只存 `url: media.displayUrl(result.path)`，丢弃 `result.path` | 同一 ready 状态增加 `path: result.path`（原始本地路径，与 `url` 同源）；seed 构造处（未来接入时）存 `converted.path` / 本地原文件路径 |
| `packages/ui/src/media.ts` | `MediaDownloadState.ready` 只有 `url`/`mime`（无 path）；`LocalMediaSeed` 只有 `url`/`mime`；`viewWithLocalCopy` 不透传 path；`MediaAdapter` 无图片写剪贴板成员 | `MediaDownloadState.ready` 增加 `path: string`；`LocalMediaSeed` 增加 `path: string`；`viewWithLocalCopy` seed 生效时透传 `path`、下载已 ready 时保留其 `path`；`MediaAdapter` 新增可选成员 `writeImageToClipboard?(path: string, mime: string): Promise<boolean>`（位置参数） |
| `packages/ui/src/ChatScreen.tsx:2704-2758` 附近 | `copyMessage` / `copyOutboxMessage`（文本）；`copyAddressInMenu` | 新增 `copyImageFromMenu`（或等价）：从就绪状态取 `{ path, mime }` → 以位置参数调壳侧适配器 `writeImageToClipboard(path, mime)`；成功关菜单 + `setMessageToast(t.report.imageCopied)`；失败 `setCopyError(t.report.imageCopyFailed)`；防重入 guard |
| `packages/ui/src/ChatScreen.tsx:6670-6735` 附近 | `CopyIcon` / `InfoIcon` / `AddressIcon` | 新增 `CopyImageIcon`（§2.2 SVG，20×20、`aria-hidden`） |
| `packages/ui/src/i18n.ts` `report` 段 | `copy` / `copyFailed` / `messageCopied` | 新增 `copyImage` / `imageCopied` / `imageCopyFailed`（en/zh，见文案表） |
| 平台适配层（`packages/ui/src/media.ts` `MediaAdapter`） | 无图片写剪贴板成员 | 新增可选成员 `writeImageToClipboard?(path: string, mime: string): Promise<boolean>`（位置参数；`path` 来自 ready 状态 `path` 或 outbox `previewPath ?? source?.path`，`mime` 来自 ready 状态 `mime` 或 outbox `previewPath ? "image/jpeg" : source?.mime`）；壳侧命令 `clipboard_write_image({ path, mime })`（对象参数，iOS/Android 各一实现，见 §6） |
| `packages/ui/src/styles.css` | `.msg-menu` 184px 多项、`.msg-menu-item`、`.report-error`、`.ob-toast` | **不改**（现有规则直接容纳第 5 项、禁用、焦点、200% 换行与滚动） |
| 测试 | `packages/ui/test/messageMenu.test.ts`（项数/几何）；`ChatScreen` 复制相关测试；i18n 一致性测试 | 更新项数/估高断言（5 项 248/250）；新增 Copy image 显隐/就绪/成功/失败/outbox/信封门控测试；同步更新构造 `MediaDownloadState` ready / `LocalMediaSeed` 的既有夹具（`messageReply.test.ts:314`、`media.test.ts:1209/1218/1229` 等补 `path`）并断言 `viewWithLocalCopy` 透传/保留 `path`；壳侧单测（iOS UIPasteboard localOnly 调用与 `received/`/`drafts/` 白名单、符号链接/`..` 拒绝、MIME 魔数与 10 MB 上限；Android ClipData URI、FileProvider 白名单、staging 覆盖/清扫/锁擦除）；i18n 三键两语言断言 |

- 不改 `packages/ui`、`client/*`、共享构建清单、契约、服务端、内核（本批仅设计稿与文档；编码由主 PM 另派单一实现会话）。

## 8. 文案键（摘要）

| key | en | zh-Hans | 用途 |
|---|---|---|---|
| `report.copyImage` | `Copy image` | `复制图片` | 菜单项标签 |
| `report.imageCopied` | `Image copied.` | `图片已复制。` | 成功 Toast（`role="status"`） |
| `report.imageCopyFailed` | `Couldn’t copy this image.` | `复制图片失败。` | 失败 alert（`role="alert"`） |

完整口径、与既有键的对照、与 opus 调研草稿的用词差异见 [image-copy-copy-20270102.md](image-copy-copy-20270102.md)。

## 9. 原型覆盖清单（HTML，33 帧）

原型工具栏可切换 **Dark / Light**、**中文 / EN**、**100% / 200%**，全部帧随切换重绘；原型内菜单由脚本按 `placeMessageMenu` 同一算法（gap 4、margin 12、上方优先/下方回退/夹紧、`max-height: vh − 24` 内部滚动）相对被按气泡定位（原型以 `.screen` 为视口、`position: absolute` 等价生产 `fixed`）。图片均为内联 SVG 合成占位图，无真实照片、无真实地址。

| 段 | 帧 | 内容 |
|---|---|---|
| A · 入站图片 · 5 项 | A1 | 纯图 · 已就绪（**可交互**：点 Copy image → 关菜单 + Toast；点外部关菜单；初始焦点 Reply） |
| | A2 | 带 caption · 已就绪（Copy 可用 + Copy image 可用；**可交互**） |
| | A3 | 下载中（气泡骨架；Copy 禁用、Copy image 禁用） |
| | A4 | 加载失败（气泡 `Couldn’t load this photo.` + Retry；Copy 可用、Copy image 禁用） |
| | A5 | 媒体已不可用/过期清除（气泡 `This media is no longer available.`；纯图 Copy 禁用、Copy image 禁用） |
| | A6 | 消息 Expired、纯图、图片仍就绪（Reply 禁用、Copy 禁用、Copy image 可用；初始焦点落在 Copy image） |
| | A7 | 200% 字号 · 带 caption · 5 项（固定 `fs-200`） |
| | A8 | 320px 窄屏 · 带 caption · 5 项 |
| | A9 | 320px · 200% · 带 caption · 5 项 |
| | A10 | 小视口（可视高 240px）· 5 项 · 夹紧 12px + 内部滚动（可滚到 Copy address） |
| B · 出站图片 · 4 项 | B1 | 已落库出站图片 · 已就绪（纯图：Copy 禁用、Copy image 可用；**可交互**） |
| | B2 | 出站图片 · 未就绪（气泡不可用占位；Copy image 禁用） |
| | B3 | 出站图片带 caption · 已就绪（Copy 与 Copy image 都可用） |
| | B4 | 出站图片带 caption · 200% |
| C · Outbox 图片 · 2 项 | C1 | 发送中（Copy 禁用、Copy image 可用；初始焦点 Copy image） |
| | C2 | 发送失败待重试（左侧 Retry；Copy image 可用） |
| | C3 | 带 caption（Copy 可用、Copy image 可用） |
| | C4 | outbox 语音 · 仅 Copy 1 项（无 Copy image） |
| D · 非图片不变 | D1 | 入站文本 · 4 项（无 Copy image） |
| | D2 | 出站文本 · 3 项 |
| | D3 | 入站语音 · 4 项 |
| | D4 | 出站语音 · 3 项 |
| E · 反馈 | E1 | 复制成功：菜单已关 + Toast `Image copied.` /「图片已复制。」（`role="status"`） |
| | E2 | 复制失败：菜单保持打开 + 就地 alert `Couldn’t copy this image.` /「复制图片失败。」（`role="alert"`），焦点留在 Copy image |
| | E3 | 失败 alert · 200%（长文案换行、卡片增高） |
| | E4 | 失败 alert · 320px |
| F · 信封门控 | F1 | 自动解密关闭 · sealed 未揭示：信封气泡 `Encrypted message / Tap to show`，无菜单、无 Copy image、无下载 |
| | F2 | 手动 reveal 后图片已就绪：正常气泡 + 5 项菜单（Copy image 可用） |
| | F3 | 手动 reveal 后图片未就绪（下载中）：5 项菜单（Copy image 禁用） |
| G · 焦点与键盘 | G1 | 入站图片 5 项 · 初始焦点 Reply（`:focus-visible` 2px `--focus-ring` offset −2） |
| | G2 | 纯图 Expired · 初始焦点 Copy image（首个可用项） |
| | G3 | 出站图片 4 项 · ↓ 移到 Copy image |
| | G4 | outbox 图片 2 项 · 初始焦点 Copy image |

## 10. 测试清单（共享 UI 与壳侧，供实现批）

| 范围 | 断言 |
|---|---|
| `messageMenu.test.ts` | 项数：入站图片 5 / 出站图片 4 / outbox 图片 2 / 入站文本 4 / 出站文本 3 / outbox 文本 1；估高 248 / 200 / 104；`placeMessageMenu` 在 5 项高度（248/250）下上/下/夹紧/滚动几何不变；184px 宽、gap 4、margin 12 不变 |
| 菜单渲染测试 | Copy image 仅图片目标出现且位于 Copy 之后、Info 之前；就绪可用 / 未就绪 `disabled` + `aria-disabled="true"`；纯图 Copy 仍禁用；带 caption Copy 仍复制文字；outbox 图片 `previewPath ?? source?.path` 判定；文本/语音菜单无 Copy image |
| 复制处理测试 | 成功：调用适配器一次、关菜单、Toast `Image copied.`；失败：菜单不关、`role="alert"` `Couldn’t copy this image.`、无 Toast；在途防重入；未就绪不调用适配器；不调用 `startDownload`；信封态无菜单；传给适配器的位置参数 `(path, mime)` 来自就绪状态（入站/出站 `ready.path` + `ready.mime`；outbox `previewPath ?? source?.path` + `previewPath ? "image/jpeg" : source?.mime`；`path` 与 `mime` 任一为空不调用），不从 `url` 反解 |
| 媒体就绪状态测试（`media.test.ts` / `messageReply.test.ts` 等） | `MediaDownloadState.ready.path` 与 `LocalMediaSeed.path` 存在且与 `url` 同源；`viewWithLocalCopy` 在 seed 生效时透传 `path`、下载已 ready 时保留 `path`；构造 ready/seed 的既有夹具补 `path`（`messageReply.test.ts:314`、`media.test.ts:1209/1218/1229` 等） |
| i18n 测试 | `report.copyImage` / `report.imageCopied` / `report.imageCopyFailed` 两语言存在且与 `report.copy*` 句式一致（`’` U+2019、句点/全角句号） |
| 壳侧单测（实现批） | iOS：`clipboard_write_image` 白名单（`secure/media-tmp/shell/received/**`、`drafts/**`；拒绝符号链接/`..`/其它目录）、MIME 魔数校验、10 MB 上限、`localOnly: true` 调用、失败返回 false；Android：FileProvider 路径映射（`clipboard_staging`）、源白名单（`media-tmp/shell/received/**`、`drafts/**`；不引用 `kernel` 子树）、staging 覆盖/清扫/锁擦除、`ClipData.newUri`、失败返回 false |
| 回归 | 既有 Copy/Reply/Info/Copy address 行为与文案、长按取消阈值、点外关闭、焦点回气泡、200%/320 几何、信封态不弹菜单 |

## 11. 设计自检（对照已批准口径）

1. 独立菜单项、放在 Copy 之后：✅ §3.1（Reply / Copy / **Copy image** / Info / Copy address）。
2. 仅 `kind = image` 且图片已就绪可点；下载中/失败/未就绪/过期禁用（灰态 + `aria-disabled`）：✅ §1.2/§1.3/§3.1。
3. 保留 Copy 只复制文字/caption；带 caption 图片 Copy 复制 caption、Copy image 复制图片；纯图 Copy 仍禁用：✅ §3.3。
4. 成功关菜单 + Toast；失败就地 `role="alert"`：✅ §3.2、§8。
5. 壳侧 `clipboard_write_image`（iOS `localOnly`；Android `ClipData.newUri` + FileProvider + staging，不进 MediaStore、不依赖 `received/`）：✅ §6；复制源 `path`/`mime` 取自就绪状态 `MediaDownloadState.ready.path` / `.mime`、`LocalMediaSeed.path`（outbox `previewPath ?? source?.path`，MIME `previewPath ? "image/jpeg" : source?.mime`；二者同时非空），白名单目录 `received/**` 与 `drafts/**` 已列明（§1.2/§6/§7）。
6. 不新增系统权限、不改服务端/契约/内核：✅ §6/§7。
7. 不做保存相册、分享、粘贴进 Keel 输入框、剪贴板自动清理、语音/文件复制、多选/图集复制：✅ §0/§1.1。
8. 只复制已揭示且已就绪图片；信封无菜单、不下载、不 reveal；不记录内容/路径/地址/消息 id 到日志；失败关闭：✅ §1.2/§3.4/§6。
9. outbox 图片显示 Copy image（`previewPath ?? source?.path` 与 MIME `previewPath ? "image/jpeg" : source?.mime` 同时非空即可用）：✅ §1.2/§1.3。
10. 5 项菜单几何（估 248 / 实测 250）、320px、200%、小视口夹紧与滚动：✅ §4。
11. 新 i18n 键精确命名与 en/zh、图标规格、`messageMenuItemCount` 规格：✅ §2.2/§4.1/§8 与文案表。
12. 文档同步：`docs/design/ui.md`、`docs/design/ui-style-guide.md`（修订 60）、`docs/product/requirements.md`（§4.5 + 对账）、验收单草稿 `_meta/acceptance-image-copy-0.3.84-20270102.md`。

## 12. 评审回填记录

- **2027-01-02 Vera 评审：FAIL（仅 1 P1，其余全部通过）**——Vera 已核对通过：范围/顺序/显隐、Copy 语义、文案与原型、键盘焦点、图标、三键 i18n、requirements/ui.md/ui-style-guide 对账、验收单覆盖、原型 33 帧自检、哈希行数。
- **P1-1（已回填）**：复制源 `path` 在现有就绪状态中不存在（`MediaDownloadState.ready` 只有 `url`/`mime`；`LocalMediaSeed` 只有 `url`/`mime`；`ChatScreen.tsx:1928-1937` 丢弃 `result.path`）。按总架构师决定采用方案 (a)：`MediaDownloadState.ready.path` + `LocalMediaSeed.path` + `viewWithLocalCopy` 透传/保留；outbox 沿用 `previewPath ?? source?.path`；`messageMenuImageTarget` 只从就绪状态取 `{ path, mime }`；§6 列明 iOS `secure/media-tmp/shell/received/**`、`drafts/**` 与 Android `media-tmp/shell/received/**`、`drafts/**` 白名单（canonicalize + 拒绝符号链接/`..`/其它目录/`kernel` 子树）；§7 差异清单补 `media.ts`、`ChatScreen.tsx` ready 状态与测试夹具。落点：§0-4、§1.2 表与「复制源 path 的数据来源」、§2.3、§6、§7、§10、§11。
- **P3-1（已回填）**：§6「无新明文落盘文件」与 Android staging 新文件矛盾 → 改为「不新增明文目录/生命周期；Android clipboard staging 为既有明文生命周期内的新暂存文件（随锁屏/退出/擦除清理），iOS 仅系统 pasteboard」；验收单 I2 同步。
- **P3-2（已回填）**：`docs/design/ui.md` 2026-12-25 阶段 3 状态行（原 l.1409）补历史口径注。
- **P3-3（已回填）**：验收单 H5「轻点 <400ms」改为「按住 <450ms 松开不弹」。
- **2027-01-02 实现对齐回填（修订 60 r2）**：1) MIME 口径修正——原稿把 outbox 写作「MIME 取 `item.source?.mime`」；实际 outbox `previewPath` 是 picker 生成的 JPEG 预览（iOS `ios.rs` / Android `describeStaged`），壳按 MIME 校验魔数；正确口径为「`previewPath` 存在时 MIME 为 `image/jpeg`；仅回退 `source.path` 时取 `source.mime`」，且 outbox 可点要求 `path` 与 `mime` 同时非空（`messageMenuImageTarget` 返回 `path && mime ? { path, mime } : null`；已落库同为 `ready.path` 与 `ready.mime` 同时非空）。落点：文首状态与实现基线、§0-4、§1.2 表与条目 3/4、§1.3、§2.3、§3.2、§7、§10、§11、原型 C 段 lede 与规格卡。2) 签名澄清——原稿误把适配器写作对象参数；实际契约为位置参数 `writeImageToClipboard(path: string, mime: string): Promise<boolean>`，只有壳命令 `clipboard_write_image` 才是 `{ path, mime }` 对象参数。落点：文首状态、§2.3、§3.2、§7、§10、§11、原型规格卡。
- Vera 复核：见下方回填结论。
