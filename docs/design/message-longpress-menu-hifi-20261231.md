# 长按消息菜单 · 高保真与交互规格（阶段 0 设计定稿）

- 日期：2026-12-31
- 状态：**设计定稿（Vera 唯一写者，待 Steven 只读评审）**；评审通过前不编码、不 commit。
- 需求基线：`_meta/message-longpress-menu-requirements-20261231.md`（v3，216 行，sha256 `f00ddececb90942f078cbd744052fd6c676acd38d5350ee6194c26e3a48735d1`）
- 技术设计：`_meta/message-longpress-menu-tech-design-20261231.md`（**v6**，363 行，sha256 `8b4b05ff4307364df2f3fd982cba1884673ece013e60235392ecf9528793a7d8`）
- 配套：[高保真 HTML](message-longpress-menu-hifi-20261231.html) · [文案表](message-longpress-menu-copy-20261231.md)
- HTML 基线：以 Steven 19:45 草稿（`753c9d2b…`，254,958 B，1772 行）为底稿，由 Vera 按技设 v6 与总架构师裁决修改定稿（39 帧：A1–A10 / B1–B12 / C1–C10 / D1–D3 / E1–E4）。
- **2027-01-02 修订（引用图片缩略图 + 点击预览；0.3.82）**：被引用消息为图片时，发送前回复条、聊天页引用块（入站/出站/乐观 outbox）与详情页顶部引用块在摘要前显示 44×44 缩略图；就绪缩略图可点击 → 复用 `MediaViewer` 在会话全部图片中定位并可翻页（入站 ack / 出站 view-only）；未就绪/失败显示占位 tile（不可点击），目标不可用仍为文本占位 `Quoted message unavailable`；聊天页可见时既有队列（2 并发）预取，详情页遵循 B1 不自动下载；sealed 未 reveal 不显示不下载不自动 reveal；`blockquote` 仍 inert，仅缩略图按钮可聚焦；新增 i18n 键 `chat.quotePhotoPreview`。**完整规格与最新画面以 [quoted-image-thumbnail-hifi-20270102.md](quoted-image-thumbnail-hifi-20270102.md) / [.html](quoted-image-thumbnail-hifi-20270102.html) 与 [quoted-image-thumbnail-copy-20270102.md](quoted-image-thumbnail-copy-20270102.md) 为准**；本文件下方 2026-12-31 冻结文本中与「无缩略图 / 引用块只展示」相关的表述按该修订执行（§4.2、§5.1、§5.3、§6.1、§8.3、§9 已就地标注；§12 为修订摘要）。

## 1. 范围与设计原则

**本批纳入**：长按菜单竖排多行（回复 / 复制 / 信息 / 复制地址）、引用回复（输入区引用条 + 气泡引用块）、消息详情页、复制地址（仅对方）。已落库消息按方向给完整菜单（对方 4 / 自己 3）；乐观 outbox 气泡仅「复制」1 项；已过期但仍可见的持久化消息「回复」禁用。

**明确不做**：单条删除、表情回应、通话记录、引用块点击跳转、转发/编辑/撤回/已读回执/搜索、帐户 ID 术语；系统行（undecodable/unknown）和 TTL 已移除消息不提供菜单。

**原则**：
1. **沿用 Keel**：深海军蓝 + Signal Teal + Ice；菜单沿用 `--menu-glass-*` 玻璃令牌，不照搬参考应用绿色；深浅色使用同一套语义令牌。
2. **安静但可操作**：菜单项全部左对齐图标+文案，主操作清晰，不使用危险色（本批无删除）；引用块只展示，不伪装可点击。
3. **Fail-closed 诚实呈现**：引用目标不可用只显示中性占位；自动解密关闭不自动 reveal；详情页只展示本地已持久化字段，不伪造已读/入库时间/内部 id。
4. **可访问**：菜单行 ≥48px、详情操作按钮 48px、其余触控按钮 ≥44×44；焦点管理、键盘完整、语义角色、对比度、不只靠颜色、200% 文本不截断。

## 2. 设计令牌（与 `packages/ui/src/styles.css` 对齐）

| 用途 | 深色 | 浅色 |
|---|---|---|
| 背景 `--bg` | `#0b1220` | `#FFFFFF` |
| 对方气泡 `--msg-them-bg` | `rgba(233,244,242,0.095)`（`--surface-2`） | `#EDEEEF` |
| 自己气泡 `--msg-me-bg` | `#54EFD1`（文字 `--on-accent` `#0b1220`） | `#54EFD1`（文字 `#0B1220`） |
| 菜单玻璃 `--menu-glass-bg` | `rgba(24,34,48,0.86)` | `rgba(244,248,251,0.86)` |
| 菜单边 `--menu-glass-border` | `rgba(233,244,242,0.16)` | `rgba(11,18,32,0.08)` |
| 表面 `--surface` / 次级表面 `--surface-2` | `rgba(233,244,242,0.055)` / `rgba(233,244,242,0.095)` | `#FFFFFF` / `#E9F1EF` |
| 文字 `--text` / 次级 `--text-body` / 弱 `--text-muted` | `#e9f4f2` / `rgba(233,244,242,0.84)` / `rgba(233,244,242,0.58)` | `#0B1220` / `#1F2A33` / `#52616B` |
| 强调 `--accent` / `--on-accent` | `#5eead4` / `#0b1220` | `#5EEAD4` / `#0B1220` |
| 强调文字 `--accent-ink` | `#5eead4` | `#0B6E66` |
| 控件描边 `--border-control` | `var(--line-strong)`（`rgba(233,244,242,0.24)`） | `#7A8791` |
| 焦点环 `--focus-ring` | `#5eead4` | `#0B6E66` |
| 危险/错误 `--danger-ink` | `#f87171` | `#B42318` |

- 菜单使用 `backdrop-filter: blur(28px) saturate(1.8)`，阴影沿用 `0 14px 34px var(--shadow), 0 2px 8px var(--shadow)`。
- 自己气泡为亮青底 + 深色字（`--on-accent`）；引用块在自己气泡内必须使用 `--on-accent` 系颜色，禁止用 `--accent-ink`（对比度不足）。
- 引用条底色：深色 `var(--surface)`，浅色 `var(--surface-2)`（浅色 `--surface` 与 `--bg` 同为 `#FFFFFF`，需与输入区区分）。原型用 `--reply-bar-bg` 别名表达该映射；产品实现用既有令牌（浅色主题覆盖为 `--surface-2`），**不新增主题令牌**。
- 详情主按钮复用既有 `.primary`（`--accent` 底 + `--on-accent` 字，两主题一致；浅色 `#5EEAD4` 底 + `#0B1220` 字 ≈13:1）；禁用走 `.primary.disabled`（`--surface-2` 底 + `--text-muted`）。次按钮对齐既有 `.secondary`（`1px solid var(--border-control)`、透明底、`--text`）。

## 3. 菜单外壳与布局

### 3.1 尺寸冻结（技设 v6 §3.1）

| 属性 | 值 |
|---|---|
| 默认宽度 | `width: max-content; min-width: min(var(--msg-menu-width, 184px), calc(var(--msg-menu-vw, 100vw) - 24px)); max-width: calc(var(--msg-menu-vw, 100vw) - 24px)`：100% 字号恒为 **184px**；200% 随文案增长至上限视口 − 24px（不折词）；`--msg-menu-width: 184px` 可覆盖。原型由脚本把层宽/高实测值写入内联 `--msg-menu-vw`/`--msg-menu-vh`（仅正值；未写入时回退 `100%` = 层尺寸，等价产品的 `100vw`/`var(--keel-vv-height, 100dvh)`） |
| 卡片内边距 | `4px 0`（上下 4px，左右 0） |
| 行高 | 最小 `48px`；`min-height: 48px`，200% 文本时按内容增长 |
| 行内边距 | `0 16px`（左图标 20px + gap 10px + 文案） |
| 图标 | 20×20，`stroke-width: 1.7`，`currentColor`，装饰性 `aria-hidden="true"` |
| 文案 | `16px / 500 / line-height 1.3`，左对齐，`overflow-wrap: anywhere`，不截断 |
| 圆角 | 容器 22px（沿用现有 `.msg-menu`）；**行圆角 0** |
| 行分隔 | 第 2 行起每行 `::before` 1px 线（`left/right: 16px`，颜色 `--menu-glass-border`，不占行高，`pointer-events: none`；行需 `position: relative`）；装饰性，不进入无障碍树 |
| 按下/激活 | 行背景 `--surface-2`（`:active:not(:disabled)`） |
| 菜单最大高度 | `calc(var(--msg-menu-vh, var(--keel-vv-height, 100dvh)) - 24px)` + `overflow-y: auto`；宽/边界用 `var(--msg-menu-vw, 100vw)`；`--msg-menu-vw`/`--msg-menu-vh` 仅正值写入（`<= 0` 不写，走 CSS fallback）；内部滚动不改变锚点 |
| 锚点间隙 | `MESSAGE_MENU_GAP = 4px` |
| 视口安全边距 | `MESSAGE_MENU_MARGIN = 12px` |
| 坐标系 | 菜单层 `.msg-menu-layer { position: fixed; inset: 0 }` 覆盖布局视口，`.msg-menu` 为 `position: fixed`；锚点 `anchorTop/Bottom/Left` 先减 `viewport.top/left`，`topRel/leftRel` 再加回 `viewport.top/left`；键盘 pan/横屏/视觉缩放 `offsetTop/offsetLeft ≠ 0` 列入验收几何 |
| 复制失败行 | `.msg-menu .report-error`：`width: auto; max-width: 100%; margin: 0; padding: 6px 16px 8px; border: 0; border-top: 1px solid var(--menu-glass-border); border-radius: 0; background: transparent; color: var(--danger-ink); font-size: calc(12px * var(--fs)); line-height: 1.45; font-weight: 600; white-space: normal; overflow-wrap: anywhere`（限宽换行，不撑破 max-content 菜单） |

- **高度估算**：`estimateMessageMenuHeight(itemCount) = itemCount × 48 + 8`（4 项 200、3 项 152、2 项 104、1 项 56；不含 1px 边框/分隔线，仅用于首帧）。渲染后以 DOM `offsetWidth/offsetHeight` 实测重算：含 1px 上下描边时 4 项 202、3 项 154、1 项 58（2 项 106）；**实测值 > 0 才采用，为 0（隐藏/未布局）时保留估算**。
- **宽度适配**：100% 字号下 184px 可容纳 `Copy address`/`复制地址` 单行（内容宽 122px）；200% 时 `width: max-content` 随文案增长（原型实测中文 192px、英文 259px，四项各一行、高 202px），达到 `max-width` 后才在行内换行（`overflow-wrap: anywhere`），不截断、不横向溢出。
- 与技设 v6 对齐：`MESSAGE_MENU_WIDTH = 184`；`placeMessageMenu(rect, viewport, menu?)` 接收 `menu?: { width?, height?, itemCount? }`；`--msg-menu-vw`/`--msg-menu-vh` 由 raw visualViewport 正值写入；`ResizeObserver` 在 200% 字体/换行/旋转/复制错误行变化时重算。

### 3.2 菜单项集合、顺序与图标

| 顺序 | key | 文案（en / zh-Hans） | 图标 | 已落库·对方 | 已落库·自己 | 乐观 outbox |
|---|---|---|---|---|---|---|
| 1 | `chat.reply` | Reply / 回复 | 左弯箭头 | 有（`Expired` 时禁用） | 有（`Expired` 时禁用） | **无** |
| 2 | `report.copy` | Copy / 复制 | 双层方框 | 有（无可复制文本时禁用） | 有（同左） | 有（空则禁用） |
| 3 | `chat.info` | Info / 信息 | 圆圈 i | 有 | 有 | **无** |
| 4 | `profile.copyAddress` | Copy address / 复制地址 | `at-sign`（@） | 有 | **无** | **无** |

- **阶段 A/B/C 子集与估高（技设 v6 §3.1）**：

| 阶段 | 自己已落库 | 对方已落库 | 乐观 outbox | 估高（自己 / 对方；outbox） |
|---|---|---|---|---|
| A | 复制（1 项） | 复制 + 复制地址（2 项） | 复制（1 项） | 56 / 104；56 |
| B | 复制 + 信息（2 项） | 复制 + 信息 + 复制地址（3 项） | 复制（1 项） | 104 / 152；56 |
| C | 回复 + 复制 + 信息（3 项） | 回复 + 复制 + 信息 + 复制地址（4 项） | 复制（1 项） | 152 / 200；56 |

- 顺序与分隔线**按行序**适用于任意项数：第 2 行起每行一条（n 项菜单 n − 1 条；单项 outbox 无分隔线）；估高公式 `itemCount × 48 + 8`。
- 固定顺序：**回复 → 复制 → 信息 →（仅对方）复制地址**。
- 无删除、无表情回应条、无危险色；不使用参考应用的绿色。
- 禁用态：`disabled` + `aria-disabled="true"`，`opacity: 0.4`，仍保留行位（项数不变）；不可聚焦、不触发（原生 `disabled` 按钮跳过 Tab）。触发条件：无可复制文本的「复制」/ outbox「复制」；已过期但仍可见持久化消息的「回复」。
- **已过期但仍可见的持久化消息**：完整菜单（对方 4 / 自己 3），仅「回复」禁用（`Expired` 不可作为回复目标，内核同样拒绝）；「复制」「信息」「复制地址」可用；初始焦点落到首个可用项（「复制」）。TTL 已移除的消息无菜单；失败行仍可回复。
- **乐观 outbox 气泡**（`OutboxBubble` 渲染的 `OutboxItem`，尚无稳定持久化 id）：仅「复制」1 项（文本或 caption，空则禁用），不提供「回复」「信息」「复制地址」，**不能打开详情**（详情仅服务已落库消息）；其自身引用块（`item.replyTo`，阶段 C）照常展示，目标解析失败显示占位。与持久化气泡共用 `.msg-menu-layer/.msg-menu` 外壳、定位、键盘、400ms 防误触与焦点回焦；`messageMenuTarget: { kind: "message"; message } | { kind: "outbox"; item } | null` 统一 `messageMenuRef`、`useMenuKeyboard`、`edgeSwipeBlocked`、`subscribeBackButton` 与 `address`/`lockEpochRef`/卸载清理。被持久化行接管后自动切换为完整菜单。现有 Retry/图片查看行为不变。
- 复制失败行：菜单内 `role="alert"`，位于列表下方、卡片内；文案 `report.copyFailed`（消息）或 `profile.copyFailed`（地址）；卡片高度增长后重新测量位置，保持不溢出；不写空字符串。
- **复制地址失败**：不关闭菜单、不写日志、**不叠加地址 toast**；菜单内 `role="alert"` 显示 `profile.copyFailed`，焦点留在「复制地址」。成功则关闭菜单并显示既有 `profile.addressCopied` toast。

### 3.3 位置算法（技设 v6 §3.1）

1. **视口来源**：菜单覆盖层独立以 raw `window.visualViewport` 为权威（`width/height/offsetTop/offsetLeft`；无 `visualViewport` 时回退 `innerWidth/innerHeight/0/0`），**不读 shell 的 `--keel-vv-height/--keel-vv-top`**。`readMenuViewport()` 保护异常：`height`/`width` 非有限或 `<= 0` 时不采用——高度依次回退 `window.innerHeight`（若 `>0`）→ 上一次有效高度；宽度同理；仍无正值则不写对应 CSS 变量（交由 CSS fallback）并暂缓定位。
2. **打开前**：`openMessageMenu` 先记录锚点，再对当前 `document.activeElement`（若为可编辑元素/输入框）执行 `blur()` 收起输入法；不把焦点从菜单按钮 400ms 内移走。
3. **首帧**：以估算尺寸（`itemCount × 48 + 8`）渲染并生成首帧 `menuLayout`（估算高、`top`/`left`、`--msg-menu-vw`/`--msg-menu-vh`）；`.msg-menu` 自身 React 内联 `style` 同时写入 `top`/`left` 与自定义属性（仅 `vw > 0` 写 `--msg-menu-vw: "${vw}px"`，仅 `vh > 0` 写 `--msg-menu-vh: "${vh}px"`，否则省略回退 CSS 默认值；不用命令式 `style.setProperty`）。
4. **`placeMessageMenu(rect, viewport, menu?)`**：菜单层 `.msg-menu-layer { position: fixed; inset: 0 }` 覆盖布局视口，`.msg-menu` 为 `position: fixed`（与 `getBoundingClientRect` 同属布局视口坐标系）；`viewport: { width; height; top?; left? }`（`top/left` 为可视视口相对布局视口的偏移，默认 0）。
   - `maxWidth = max(0, viewport.width - 2×margin)`；`menuWidth = max(0, min(menu?.width ?? 184, maxWidth))`
   - `maxHeight = max(0, viewport.height - 2×margin)`；`menuHeight = max(0, min(menu?.height ?? estimateMessageMenuHeight(menu?.itemCount ?? 1), maxHeight))`
   - 锚点换算：`anchorTop = rect.top - (viewport.top ?? 0)`、`anchorBottom = rect.bottom - (viewport.top ?? 0)`、`anchorLeft = rect.left - (viewport.left ?? 0)`
   - `left = clamp(anchorLeft + rect.width/2 - menuWidth/2, 12, viewport.width - menuWidth - 12)`
   - `aboveRel = anchorTop - 4 - menuHeight`；`belowRel = anchorBottom + 4`；`aboveRel >= 12` → 上方；否则 `belowRel + menuHeight <= viewport.height - 12` → 下方；否则 `topRel = clamp(aboveRel, 12, max(12, viewport.height - menuHeight - 12))`（配合 `max-height` 内部滚动）
   - 返回 `{ top: (viewport.top ?? 0) + topRel, left: (viewport.left ?? 0) + left }`；无锚点：在可视视口内居中后加偏移。
5. **实测与重算**：`useLayoutEffect` 测量 `messageDialogRef.current.offsetWidth/offsetHeight` 后以**实测宽高**重算（`menu: { width, height }`）；**仅当实测值 > 0 才采用，为 0 保留估算**。`ResizeObserver` 监听菜单尺寸；监听 `visualViewport.resize/scroll`、`window.resize`、捕获阶段 `scroll`（含消息列表）；每次重算统一走 `readMenuViewport()` 与锚点 `getBoundingClientRect()`，在同一次 `setMenuLayout({ top, left, vw, vh })` 中同步更新位置与 `--msg-menu-vw`/`--msg-menu-vh`（仅正值写入；`<= 0` 不写走 CSS fallback）。
6. **锚点离开**：锚点断开或完全离开可视视口 → `closeMessageMenu({ restoreFocus: false })`（不把已滚走的锚点拉回）。
7. **回焦**：`closeMessageMenu(opts?: { restoreFocus?: boolean })` 默认 `restoreFocus: true`；回焦 `messageReturnRef.current?.focus({ preventScroll: true })`；因滚动/锚点离开关闭时 `restoreFocus: false`。
8. **初始聚焦（交互结果）**：打开前先 `blur()` 可编辑焦点收起输入法；初始聚焦延后到 `requestAnimationFrame`，聚焦**首个可用 menuitem**（`focus({ preventScroll: true })`）；rAF 前 Esc 与 400ms 防误触已生效；既有对话框与其他菜单保持同步聚焦不变。
9. 键盘弹出：菜单层高 = 可视区高度；菜单不得被键盘遮挡；上方/下方空间不足时夹紧并内部滚动。

**验收几何场景**：390×844 上/中/下、左右边缘；320px 宽；4 项/3 项/1 项（outbox）/含错误行；200% 文本中英；长英文；菜单高于可用空间（内部滚动）；键盘打开；横屏小高；`visualViewport` 偏移（`offsetTop/offsetLeft ≠ 0`）。

### 3.4 菜单交互与无障碍

- 触发：长按 450ms / 移动 >10px 取消；桌面右键、键盘菜单键/Shift+F10/Enter（既有 `isMessageMenuKey`）；打开后抑制紧随点击误触（既有 `pressSuppressed` 400ms）；outbox 气泡 `tabIndex=0`、`aria-haspopup="dialog"`、`aria-expanded`。
- 关闭：遮罩/外部点击、Esc、选择动作、锚点离开可视区；关闭后焦点回原气泡（`preventScroll: true`）。
- 键盘：`role="dialog"` 包裹 `role="menu"`；`role="menuitem"`；初始焦点延后 rAF 并落在首个可用项；↑/↓ 循环、Home/End、Esc 关闭；Tab 焦点陷阱；关闭后焦点回原气泡。
- 读屏：dialog `aria-label={t.report.messageMenuTitle}`（Message/消息）；menu 同 label；禁用项读作 disabled；分隔线为 `::before` 装饰线（不进入无障碍树）；复制/复制地址错误 `role="alert"`；成功 Toast `role="status"`。
- 触控：每行 ≥48px；详情操作按钮 48px；`×`、返回、icon-only 按钮 ≥44×44；卡片不遮挡被按气泡到不可操作（上方/下方留 4px gap，外部点击可关）。
- 动效：无额外弹入动画；尊重 `prefers-reduced-motion`；不使用长按振动（非本批要求）。

## 4. 引用回复态（输入区引用条）

### 4.1 进入/退出

- 菜单「回复」仅在 `canReply(message)`（`status !== "expired"`、非系统行/未知 inner）时可点 → `setReplyTargetId(message.id)`、`closeMessageMenu()`、`draftRef.current?.focus()`。
- 详情「回复」→ `closeDetails()` + `setReplyTargetId(id)` + `draftRef.current?.focus()`；`Expired`/系统行禁用。
- 输入框上方显示引用条；输入框保持可输入；草稿保留。
- `×`（`aria-label={t.chat.cancelReply}`，44×44）取消回复：清空 `replyTargetId`，**保留已输入草稿**，焦点回输入框。
- 发送时：清空引用态与已发送正文（沿用现有草稿规则）；失败重试/幂等重发保持原引用目标。
- 作用域清理：`address` 变化（切会话）、`vaultInteractive === false`（锁屏/退出/wipe）、`lockEpochRef` 变化/`isSessionInvalidated()`、卸载：清 `replyTargetId`、`detailsTarget`、`messageMenuTarget`、`copyError`、`sendError`，不得带入其他会话。
- **本地删除会话**：`draftClearKeyRef` 增补 `replyTargetId ?? ""` 与 `detailsTarget?.id ?? ""`；`draftClearNonEmptyRef` 增补 `replyTargetId !== null || detailsTarget !== null`；clearer 同时清 `replyTargetId`、`detailsTarget`、`messageMenuTarget`、`copyError`——即使空草稿但处于回复态/详情态，删除本地会话也会清除。

### 4.2 引用条视觉规格

- 位置：`.composer` 内、输入行上方（`flex-basis: 100%; order: -1`），全宽；与输入行间距 8px；键盘打开时仍在键盘上方。
- 容器：`border-radius: 14px`；背景深色 `var(--surface)`、浅色 `var(--surface-2)`（`#E9F1EF`）；边框 `1px solid var(--line)`；内边距 `8px 8px 8px 12px`；最小高度 48px（单行内容约 52–56px）；`role="group"`（**无 aria-label**，可访问名来自可见文本）。
- 左侧强调竖线：3px 宽、圆角 2px、颜色 `var(--accent-ink)`，高度拉伸至内容；不可用时 `var(--line-strong)`。
- 发送者标签：`12px / 600 / line-height 1.3`，颜色 `var(--accent-ink)`；自己显示「您/You」，对方显示备注/昵称/短地址；单行省略（`white-space: nowrap; overflow: hidden; text-overflow: ellipsis`）。
- 摘要：`13px / 400 / line-height 1.45`，颜色 `var(--text-muted)`；最多 2 行，`-webkit-line-clamp: 2` + `overflow: hidden`；先 `trim()`、换行折叠为空格；媒体显示 `图片/Photo · 说明` 或 `语音/Voice · 说明`，caption 为空时只显示媒体标签（不留「 · 」）。**2027-01-02 修订**：被引用目标为图片时，摘要前新增 44×44 缩略图（就绪为可点击按钮，未就绪为占位 tile），见 §12 与新设计稿；文本/语音目标仍无缩略图。
- 取消按钮：右侧 44×44，图标 18px，颜色 `var(--text-muted)`；`:active` 背景 `var(--surface-2)`；`:focus-visible` 2px focus ring。
- 目标不可用：不显示发送者标签；摘要位显示 `引用的消息不可用` / `Quoted message unavailable`（`var(--text-muted)`），仍保留 `×`。
- 目标存在但 sealed/未解密且无缓存：同样显示占位（不显示未解密内容）；允许发送（内核可本地打开）；不因渲染引用条自动 reveal；目标 reveal/缓存更新后随 `messageMap` 派生更新。
- 320px/200%：引用条宽度 100%，摘要 2 行截断；发送者单行省略；`×` 始终 44×44；不出现横向滚动。

### 4.3 发送与清理状态

- 发送按钮仍受现有门禁（网络、锁定、媒体权限、首条请求不可取消）；引用态不改变门禁。
- 文本：`submitTextToQueue(queue, address, text, { replyTo: replyTargetId ?? undefined })`；成功入队后清 `replyTargetId` 与草稿；入队失败保留草稿与回复态。
- 单图：`enqueueImage({ ..., ...(replyTargetId ? { replyTo: replyTargetId } : {}) })`；成功入队后清 `replyTargetId`；失败保留回复态与草稿。
- **多选图片**：捕获 `const replyTo = replyTargetId ?? undefined`；仅 `index === 0` 传 `replyTo`；首张成功入队后清 `replyTargetId`，首张失败则保留回复态供重试；其余图片不携带；caption 仍仅首张。
- 语音：`enqueueVoice({ ..., ...(replyTargetId ? { replyTo: replyTargetId } : {}) })`；成功入队后清 `replyTargetId`。
- `OutboxItem.replyTo` 随排队/重试保留；失败重试走同一 item（clientId/rowId）；刷新后由 `Message.replyTo` 恢复。
- 切换会话、登出、wipe、本地删除会话：清空 `replyTargetId`、`detailsTarget`、`messageMenuTarget`、`copyError`、`sendError`；迟到异步不串会话。

## 5. 气泡引用块

### 5.1 布局

- 位于气泡顶部、回复正文上方；`margin: 0 0 7px; padding-left: 9px; border-left: 3px`；仅在消息非 sealed/非 system 且有 `replyTo`（含 `effectiveMessageForViewer` 合并的 `replyTo`）时渲染。
- 结构：左侧 3px 竖线 + 右侧内容（发送者标签 + 摘要）；不显示时间、不显示图标。**2027-01-02 修订**：被引用目标为图片时，摘要前新增 44×44 缩略图或占位 tile（`.msg-quote-body`），见 §12。
- 发送者标签：`12px / 600 / line-height 1.3`，单行省略（`white-space: nowrap; overflow: hidden; text-overflow: ellipsis`）；摘要：`13px / 400 / line-height 1.45`，最多 2 行省略（`-webkit-line-clamp: 2`）。
- 摘要文本：文本正文；媒体 `图片/Photo · 说明` 或 `语音/Voice · 说明`（caption 先 trim，空则只显示标签）；换行折叠为空格。
- 目标查找：`messageMap.get(replyTo)`；目标 `undefined`（未加载/已删/过期/未知）或目标存在但 sealed/未解密且无缓存 → 仅显示中性占位 `chat.replyUnavailable`（不显示发送者）；找到且 `effectiveMessageForViewer(target)` 内容可用 → 显示竖线 + 发送者 + 摘要。
- **乐观 outbox 气泡**：`item.replyTo` 存在即渲染引用块，目标同上解析（目标必为已落库消息），找不到则占位；sealed 不适用于 outbox。
- **详情页顶部引用块（阶段 C）**：`DetailsBubble` 与聊天页共用同一 `QuoteBlock`；外层非 sealed 且 effective `replyTo` 存在时在正文上方渲染；外层 sealed 时随信封态不显示，用户手动 reveal 后按 effective `replyTo` 显示；目标不可用/未解密显示占位，不自动 reveal 目标。
- 只展示：`<blockquote aria-label={t.chat.quoteFrom(name)}>`（en `Quoted message from ${name}` / zh `引用 ${name} 的消息`；`name` 为 `您/You` 或对方显示名）；不可用时 aria-label 与可见文本均为 `t.chat.replyUnavailable`。无 `tabIndex`、无点击/键盘处理、无 `role=button`；不参与复制（Copy 仅复制回复正文/caption）。**2027-01-02 修订**：`blockquote` 本身仍 inert；仅当被引用目标为图片且缩略图就绪时，内部缩略图 `<button type="button" aria-label={t.chat.quotePhotoPreview}>` 可聚焦/点击/Enter/Space 打开 `MediaViewer`（定位目标图、可翻页）；文本/语音引用块、占位 tile 与不可用占位均不可点击（见 §12 与新设计稿）。
- 带引用块的图片消息保留气泡底色/内边距（自己气泡 `--msg-me-bg`）；仅无引用且无 caption 的纯图片消息才去底色。
- 引用块不拦截气泡长按/右键；长按气泡仍打开菜单。

### 5.2 主题适配

- 对方气泡（深色 `--surface-2` / 浅色 `#EDEEEF`）：竖线 `var(--accent-ink)`；发送者 `var(--accent-ink)`；摘要 `var(--text-muted)`；不可用竖线 `var(--line-strong)`、摘要 `var(--text-muted)`。
- 自己气泡（亮青 `#54EFD1`，文字 `--on-accent`）：竖线 `var(--on-accent)`；发送者 `var(--on-accent)`（`font-weight: 700`）；摘要 `rgba(11,18,32,.74)`（对 `#54EFD1` 约 6.8:1）；不可用摘要 `rgba(11,18,32,.72)`（约 6.3:1，≥72% 不透明）、不可用竖线 `rgba(11,18,32,.35)`；禁止使用 `var(--accent-ink)`（浅色青在亮青底上对比不足）。
- 深浅色均不新增硬编码颜色；使用语义 token。

### 5.3 长文本/媒体/不可用

- 长引用摘要：2 行省略（`-webkit-line-clamp: 2`）；气泡正文不截断。
- 引用图片/语音：仅标签+说明，无缩略图/波形；目标不可用时占位。**2027-01-02 修订**：引用图片在缩略图就绪时显示 44×44 缩略图、未就绪显示占位 tile（均见 §12）；语音引用仍无波形/缩略图。
- 引用块 + 长正文：引用块最多 2 行 + 正文自然增长；气泡最大宽度沿用 78%（长正文 86% 视现有规则）；320px 下气泡不溢出，`overflow-wrap:anywhere`。

## 6. 消息详情页

### 6.1 结构

1. **顶栏**：高 58px；左返回 44×44（`aria-label={t.back}`）；标题 `消息详情` / `Message details` 沿用既有 chat-head：`.chat-title h1` **17px/600、左对齐**，`.chat-head` padding `7px 16px`；无右侧操作。
2. **内容滚动区**：padding `14px 12px 24px`，块间距 14px；滚动容器用 `100dvh`/`--keel-vv-height`。顶部只读气泡（`DetailsBubble`）：
   - 先用 `MessageBodyGate` 包裹：sealed 时展示现有信封态「加密消息 / 点按显示」，**不自动 reveal**；用户点按后才解密（`onRevealed` 不改变状态）。
   - **顶部引用块（阶段 C）**：外层非 sealed 且 effective `replyTo` 存在时，正文上方渲染与聊天页同一 `QuoteBlock`（发送者 + 摘要/占位；目标不可用/未解密显示 `replyUnavailable`，不自动 reveal 目标）；外层 sealed 时随信封态不显示，手动 reveal 后按 effective `replyTo` 显示。**2027-01-02 修订**：被引用目标为图片时，顶部引用块按新设计稿显示 44×44 缩略图（仅缓存/seed 已就绪时显示可点击缩略图 → 打开 `MediaViewer` 覆盖详情页；未就绪显示占位 tile，**不自动下载、不预取**；目标不可用仍文本占位）；返回/Esc 先关查看器并回焦缩略图，第二次返回才关详情（见 §12）。
   - 文本：纯文本正文（不渲染链接按钮/不打开查看器）；图片：本地 `localMedia` seed 或 `downloads` 已 ready 才展示，否则静态占位（图标 + `t.chat.photo`），**不调用 `startDownload`、不打开查看器**（2027-01-02 修订：顶部引用块中已就绪的图片缩略图是唯一可从详情页打开的图片入口，见 §12）；语音：图标 + `formatVoiceDuration` + `t.chat.voiceMessage`，**不自动播放、不提供播放按钮、不下载**；caption 照常展示。
   - `undecodable`/未知 inner：系统行样式（`t.chat.unknownMessage` 等），不提供回复（详情无复制地址）。
   - 失败气泡只读、**不提供重试**（重试保留在会话气泡旁，引用目标不变）。
3. **元数据卡片**（`<dl>/<dt>/<dd>`）：`border-radius: 16px`；`background: var(--surface)`；`border: 1px solid var(--line)`；内边距 `2px 14px`；每行 `padding: 10px 0`；行间 1px `var(--line)`；label 11.5px/600 `var(--text-muted)`；value 14.5px/1.45；地址 12px 等宽、`overflow-wrap:anywhere`、**可选中（`user-select:text`）**，完整大写不截断。
   - `发送自 / From`：自己 → `您/You` + 本人完整地址；对方 → 显示名（备注/昵称/短地址）+ 对方完整地址（完整换行不截断）。
   - `发送时间 / Sent at`：`formatMessageDetailsTime(message.sentAt, locale)`（§7）；无效/`<=0` 不渲染空值。
   - `状态 / Status`：出站 = 现有状态图标 + `chat.sending/sent/delivered/failed/expired`；入站固定 `chat.received`（`已接收/Received`），**无图标、仅文字**，无勾/无已读暗示；出站状态文字 + 图标，不只靠颜色。
   - `服务端接收时间 / Received by server`：仅出站且状态为 `sent`/`delivered` 且 `receivedAt` 非空、有限、`> 0` 时渲染；`sending`/`failed`/`expired`/入站/无值/`<=0` 不渲染该行。
4. **操作卡片**：`border-radius: 16px`；`background: var(--surface)`；`border: 1px solid var(--line)`；内边距 10px；纵向两按钮（间距 8px），全宽、最小高 48px、圆角 6px：
   - 主按钮 `回复 / Reply`：复用既有 `.primary`（`background: var(--accent); color: var(--on-accent)`，两主题一致；浅色 `#5EEAD4` 底 + `#0B1220` 字 ≈13:1）；`canReply(message)` 时可用（`Expired`/系统行禁用），禁用走 `.primary.disabled`（`--surface-2` 底 + `--text-muted`）并带 `disabled` + `aria-disabled="true"`；点击 `closeDetails()` → `setReplyTargetId(id)` → `draftRef.current?.focus()`。
   - 次按钮 `复制消息 / Copy message`：对齐既有 `.secondary`（`1px solid var(--border-control)`、透明底、`color: var(--text)`）；禁用 45% 不透明 + `disabled` + `aria-disabled="true"`。与菜单复制同一实现（`messageCopyText(effectiveMessageForViewer(message))`）；**禁用条件仅按 `messageCopyText(...).trim()` 是否为空**，不因 `sealed` 单独禁用：sealed 未 reveal 时无缓存文本自然禁用；用户手动 reveal 后明文写入 `plaintextCache` 即可复制；缓存清除后再次禁用。
   - 复制成功：`report.messageCopied` toast（保持详情页）；复制失败：操作卡内 `role="alert"` 显示 `report.copyFailed`，不关闭详情；不写空字符串。
   - 无删除项、无「转发/编辑/撤回」。
5. **返回与边界**：详情计入 `edgeSwipeBlocked`（`ChatScreen` 增 `detailsTarget !== null`）；系统返回 / Esc / 返回按钮**先关详情**并回焦原气泡（`preventScroll: true`）或会话列表；打开期间消息过期/删除/不可用 → 自动 `closeDetails()` 回会话，不显示伪造内容；`address` 变化/`vaultInteractive === false`/`lockEpochRef` 变化/`isSessionInvalidated()`/卸载清空；不写日志/证据。

### 6.2 字段口径（强约束）

| 字段 | 出站 | 入站 |
|---|---|---|
| 发送自 | 您 + 本人地址 | 对方显示名 + 对方完整地址 |
| 发送时间 | `sentAt` | `sentAt` |
| 状态 | Sending/Sent/Delivered/Not delivered/Expired | Received（已接收） |
| 服务端接收时间 | 仅 Sent/Delivered 且 `receivedAt` 有值 | **不显示** |
| 本机入库时间/created_at | 不显示 | **不显示** |
| read_at / 对方已读 | 不显示（Keel 无已读回执） | **不显示** |
| 内部 message id | 不显示 | **不显示** |
| 删除 | 无 | 无 |
| 重试 | 不提供（留在会话气泡旁） | — |

## 7. 时间格式

- 发送时间/服务端接收时间使用同一 formatter，按当前 locale：`Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" })`（实现放 `chats.ts` 的 `formatMessageDetailsTime(atMs, locale)`，与 `formatReportTime` 风格一致；不新增第三方库）。
- zh-Hans 示例：`2026年12月31日 14:32`；en 示例：`Dec 31, 2026, 2:32 PM`（实际由系统 locale/时区决定）；不含星期。
- 聊天内气泡时间保持现有 `formatMessageTime`（`hour/minute`）；详情页才展示完整日期+时间。
- `sentAt` 无效/`<= 0` 时不渲染该行；`receivedAt` 缺失/状态不允许/`<= 0` 时不渲染服务端接收时间行。

## 8. 响应式、主题与无障碍

### 8.1 390×844 与 320px / 200% 文本

- 390×844：菜单 184×202（4 项，内容高 200）/ 184×154（3 项，152）/ 184×58（1 项 outbox，56）/ 含错误行约 234；引用条单行 ~52–56px；详情卡片单列；操作按钮全宽 48px。
- 320px：菜单 `min(184, 320 − 24) = 184`，夹紧范围 12–124；引用条/详情卡片左右 16px 内边距；地址/长文本 `overflow-wrap:anywhere`；按钮文字可换行；无横向滚动。
- 200% 文本：菜单默认 `min-width: 184px`，`width: max-content` 随文案增长至上限 `calc(var(--msg-menu-vw, 100vw) - 24px)`（原型实测中文 192px、英文 259px，均不折词；达到上限才 `overflow-wrap:anywhere` 换行）；行高按内容增长（`min-height: 48px` 不限制上限）；`max-height: calc(var(--msg-menu-vh, var(--keel-vv-height, 100dvh)) - 24px)` 内滚动；引用条/引用块摘要仍 2 行截断但字号放大；详情字段 label/value 可堆叠换行；操作按钮高度随文字增长（≥48px）。
- 键盘打开：菜单层高 = 可视区高度（raw visualViewport）；引用条在输入行上方、键盘上方；详情页内容可滚动，操作卡不被键盘遮挡（滚动可见）。
- 长英文：`Copy address` / `Received by server` / `Quoted message unavailable` 不截断；必要时换行。
- 长文本/媒体/失败气泡：菜单锚定不溢出；失败气泡重试按钮保持独立；媒体气泡无 caption 时 Copy 禁用；outbox 单项菜单同规则。

### 8.2 深/浅色

- 高保真工具栏可切换 Dark/Light 与 中文/EN；所有场景使用同一语义 token。
- 菜单玻璃在浅色下 `rgba(244,248,251,0.86)` + 深色文字；边线/阴影适配；禁用项 0.4 opacity（禁用控件不要求对比度，但仍可辨）。
- 引用条底色深色 `--surface` / 浅色 `--surface-2`（`#E9F1EF`）；详情主按钮两主题均 `--accent` 底 + `--on-accent` 字；次按钮描边 `--border-control`（浅色 `#7A8791`）。
- 自己气泡引用块使用 `--on-accent` + `rgba(11,18,32,.74)` / 不可用 `rgba(11,18,32,.72)`；对方气泡使用 `--accent-ink`/`--text-muted`；错误仅用 `--danger-ink`，不依赖颜色单独表达（错误有文本 + role=alert）。

### 8.3 无障碍清单

- 菜单：`role="dialog"` + `aria-modal="true"` + `aria-label={t.report.messageMenuTitle}`；`role="menu"` 同 label；`role="menuitem"`；初始焦点延后 rAF 并落在首个可用项；方向键/Home/End/Esc/Tab 循环；关闭焦点回原气泡（`preventScroll: true`）；禁用 `disabled` + `aria-disabled="true"`；分隔线为 `::before` 装饰线（不进入无障碍树、不聚焦）；复制/复制地址错误 `role="alert"`；成功 Toast `role="status"`。
- 引用条：容器 `role="group"`（无 aria-label，可访问名来自可见文本）；`×` 44×44 + `aria-label={t.chat.cancelReply}`；摘要 2 行 clamp 但读屏可读完整文本（DOM 保留全文）。
- 引用块：`<blockquote aria-label={t.chat.quoteFrom(name)}>`（en `Quoted message from {name}` / zh `引用 {name} 的消息`）；不可用 aria-label 同可见文本 `t.chat.replyUnavailable`；内部纯文本，无按钮、无 tabindex、不响应点击/回车/长按。**2027-01-02 修订**：被引用目标为图片时，缩略图 `<button type="button" aria-label={t.chat.quotePhotoPreview}>`（en `Preview quoted photo` / zh「预览引用的图片」）可聚焦/点击/Enter/Space 打开查看器；`blockquote` 本身仍 inert，占位 tile `aria-hidden` 不可聚焦；文本/语音引用块仍无按钮。
- 详情：标题 `h1` + `aria-labelledby`；返回 44×44 + `aria-label={t.back}`；元数据 `<dl>/<dt>/<dd>`；出站状态图标 `aria-hidden` + 可见文字（入站「已接收」仅文字，无图标）；操作按钮 48px；复制错误 `role="alert"`；返回先关详情并回焦原气泡。
- 图标：装饰性 SVG 均 `aria-hidden="true"`；仅图标的状态控件由 `aria-label` 表意（如 `Sending…`/`Delivered`/`Expired`/`Not delivered`）。
- 实现按当前 locale 只输出一种语言的 key（单语 aria）；原型为双语演示，切换中/英时可见文本与 aria-label 一起切换。
- 焦点可见：2px `--focus-ring`；菜单项 `outline-offset: -2px`（行圆角 0）；详情按钮/返回/× offset 2px。
- 减少动效：`prefers-reduced-motion` 下无额外动画；既有发送中旋转按现有规则静止。
- 不自动 reveal；不因引用/详情扩大明文暴露面；不把消息 id/正文/地址写入日志或证据（详情页地址仅 UI 展示）。

## 9. 高保真 HTML 场景索引（与最终 HTML 39 帧一一对应）

`message-longpress-menu-hifi-20261231.html` 为自包含交互稿（Dark/Light、中文/EN 切换；390×844、320×568 窄屏与 200% 字号）；所有菜单坐标由页内脚本按 §3.3 同一算法实时计算。

> **2027-01-02 修订**：本表 B/C/D/E 帧为 2026-12-31 冻结画面（引用图片尚无缩略图）；带缩略图的最新画面与状态（就绪/占位/不可用/焦点/查看器/320px/200%）见 `quoted-image-thumbnail-hifi-20270102.html`（A–H 共 43 帧）。本表涉及引用条/引用块/详情页的行按 §12 修订执行。

| 帧 | 内容 | 重点 |
|---|---|---|
| A1 | 对方消息菜单（4 项，气泡上方） | 顺序、图标、184×202、第 2 行起分隔线、玻璃卡 |
| A2 | 自己消息菜单（3 项） | 无复制地址、184×154 |
| A3 | 顶部气泡 → 回退下方 | 上方空间不足时落到下方 4px |
| A4 | 贴边夹紧（右缘自己短消息） | `left = 390 − 184 − 12 = 194` |
| A5 | 禁用态（无说明文字的图片消息） | Copy 40% + `disabled` + `aria-disabled` |
| A6 | 焦点态与按下态 | 初始焦点「回复」，焦点环内缩 2px；Info 按下 `--surface-2` |
| A7 | 复制失败行内提示 | 菜单保持打开，`report.copyFailed` alert，焦点留在 Copy |
| A8 | 乐观 outbox 气泡（仅「复制」1 项） | 184×58、无分隔线、空则禁用、自身引用块 |
| A9 | 已过期但仍可见的持久化消息（「回复」禁用） | 完整 4 项、Reply 禁用、初始焦点落「复制」 |
| A10 | 复制地址失败行内提示 | `profile.copyFailed` alert、不叠加地址 toast |
| B1 | 回复态（对方消息） | 引用条：显示名 + 摘要 + ×；草稿保留 |
| B2 | 键盘弹起态 | 引用条 + 输入行贴键盘上沿 |
| B3 | 回复态（自己消息） | 发送者「您 / You」 |
| B4 | 回复态（图片消息） | `图片/Photo` 标签 + caption（空则只留标签） |
| B5 | 回复态（语音消息） | 仅 `语音/Voice` 标签，无时长 |
| B6 | 气泡内引用块（自己回复对方，长摘要 2 行省略） | 亮青底 `--on-accent` + `rgba(11,18,32,.74)` |
| B7 | 气泡内引用块（对方回复自己） | `--accent-ink` 竖线/发送者 + `--text-muted` 摘要 |
| B8 | 引用不可用占位 | 中性占位、不显示发送者、不自动 reveal |
| B9 | 发送中 / 发送失败气泡保留引用 | 重试保留引用；详情无重试 |
| B10 | 图片 / 语音气泡带引用块 | 带引用图片保留底色/内边距 |
| B11 | 自动解密关闭（sealed） | 不显示引用块、不自动 reveal |
| B12 | reveal 之后 | 引用块随 effective `replyTo` 显示 |
| C1 | 自己消息详情（已送达） | 顶部气泡含引用块；From/Sent at/Status/Received by server |
| C2 | 出站 · 已发送 | 单勾 + 已发送；服务端接收时间照常 |
| C3 | 出站 · 发送中 | 时钟 + 发送中；无服务端接收时间行 |
| C4 | 出站 · 发送失败 | 红色感叹号 + 未送达；只读无重试 |
| C5 | 出站 · 已过期 | 琥珀计时器 + 已过期；主「回复」禁用，复制消息可用 |
| C6 | 对方消息详情（入站 · 已接收 · 长显示名） | From 长名换行；无服务端接收时间/入库时间/已读 |
| C7 | 自动解密关闭（sealed 详情） | 信封态不自动 reveal；复制消息禁用；回复可用 |
| C8 | 复制成功（toast + 焦点保持） | `report.messageCopied` toast，详情不关闭 |
| C9 | 复制失败（就地 `role="alert"`） | 操作卡内 `report.copyFailed`，焦点留「复制消息」 |
| C10 | sealed 详情 · 手动 reveal 之后 | 正文显示、顶部 QuoteBlock、复制消息可用 |
| D1 | 320 宽 · 对方菜单 | 184px 居中夹紧 12–124，长气泡多行 |
| D2 | 320 宽 · 引用块 + 回复条 | 气泡 78%、摘要 2 行省略、不横向滚动 |
| D3 | 320 宽 · 消息详情 | 元数据逐行堆叠，64 位地址换行不截断 |
| E1 | 200% 字号 · 菜单（390×844） | 中文 192px / 英文 259px，不折词、不溢出 |
| E2 | 200% 字号 · 矮视口（键盘弹起，320×568） | 可视区 266px、可用 242px 内完整显示（202px）；更矮视口内部滚动 |
| E3 | 200% 字号 · 消息详情（390×844） | 标签/值换行、地址折行、按钮增高 |
| E4 | 200% 字号 · 回复条与引用块 | 摘要仍 2 行省略；引用条随文字增高不溢出 |

> 原型中的地址为合成占位（`KL1QYP…` 补足 64 位），不是真实有效地址；无真实种子/用户数据。所有英文使用弯撇号 `’`。

## 10. 设计自检（对照需求重点 · 技设 v6）

| 需求重点 | 设计落实 | 自检 |
|---|---|---|
| 菜单 4/3 项及顺序；对方含复制地址、自己不含；outbox 仅复制；已过期 Reply 禁用 | §3.2；A1/A2/A5/A8/A9；文案 §4 | ✅ 回复→复制→信息→（仅对方）复制地址；无删除/表情条；阶段子集与分隔线按行序 |
| 多行竖排尺寸与 320px/200%/深浅色 | §3.1/§8；D1/E1/E2；工具栏 Dark/Light | ✅ 184px 默认/最小、48px 行、4px 0/0 16px/行圆角 0、第 2 行起分隔线、gap 4px、`--msg-menu-vw/vh` |
| 引用条「您/显示名/媒体标签」与 × 保留草稿 | §4；B1–B5；文案 §5 | ✅ 自己「您/You」；图片/语音标签（空 caption 不留「 · 」）；× 保留草稿 |
| 气泡引用块 2 行省略和不可用占位 | §5；B6–B8/B10–B12/C10 | ✅ line-clamp 2；`blockquote aria-label=chat.quoteFrom(name)`；不可用仅中性占位；不自动 reveal |
| 信息页字段口径（出站服务端接收时间；入站不显示入库/已读/内部 id） | §6；C1–C7 | ✅ 条件渲染表；无删除；无 read_at/created_at/id；失败只读无重试 |
| 无删除项 | §3.2/§6/文案 §4/§6 | ✅ 菜单/详情均无删除 |
| 中英文案及弯撇号 | 文案表全文；A–E 全部帧 | ✅ 英文弯撇号 `’`；中文全角；无「帐户 ID」 |
| a11y | §3.4/§4.2/§8.3 | ✅ roles/键盘/焦点/alert/status/48px 行与按钮、≥44px 其余触控/不只靠颜色/200% |
| 技术设计对齐（v6） | §2 令牌；§3.1/§3.3 视口与定位（`--msg-menu-vw`/`--msg-menu-vh`、fixed + offset）；§3.2 outbox/已过期/阶段 A/B/C；§5.1/§6.1 sealed、QuoteBlock、只读媒体、edgeSwipe | ✅ 已与技设 v6（`8b4b05ff…`）对齐 |

## 11. 评审回填与冻结状态（对照 Steven 复审 R1–R7 + P2/P3 + 总架构师裁决）

以下 1–11 已由总架构师确认并写入技术设计 v6（`8b4b05ff…`，363 行）；Steven 复审的 R1–R7、P2/P3 与总架构师裁决已全部回填（v6 增量已一并纳入），评审通过前不编码：

1. **R1 基线**：页首/§10/§11 引用技设 v6（363 行，`8b4b05ff4307364df2f3fd982cba1884673ece013e60235392ecf9528793a7d8`）；需求 v3 不变。✅
2. **R2 已过期回复禁用**：§3.2 禁用态与已过期条目、§6.1 详情 Reply（`Expired`/系统行禁用，`.primary.disabled`）；A9/C5。✅
3. **R3 乐观 outbox 仅复制**：§3.2 集合表与阶段 A/B/C 子集（对方 2/自己 1/outbox 1 → 3/2/1 → 4/3/1）；§5.1 outbox 引用块；A8。✅
4. **R4 视口/键盘 v6**：§3.1 宽 `min(var(--msg-menu-width, 184px), calc(var(--msg-menu-vw, 100vw) - 24px))` / `max-width: calc(var(--msg-menu-vw, 100vw) - 24px)`、`max-height: calc(var(--msg-menu-vh, var(--keel-vv-height, 100dvh)) - 24px)`；§3.3 `position: fixed` 布局视口坐标 + raw `visualViewport` 权威、`--msg-menu-vw`/`--msg-menu-vh` 仅正值写入、不读 `--keel-vv-*`、`readMenuViewport` 回退、blur、rAF 聚焦 `preventScroll`、实测 >0 才采用、ResizeObserver + 事件、`restoreFocus:false`、`anchorTop = rect.top - viewport.top`（offsetTop/offsetLeft 加回）。✅
5. **R5 详情主按钮**：§6.1 主「回复」复用 `.primary`（`--accent` 底 + `--on-accent` 字，浅色 #5EEAD4 底 + #0B1220 字 ≈13:1），禁用 `.primary.disabled`（`--surface-2` + `--text-muted`），圆角 6px；次「复制消息」对齐 `.secondary`（`--border-control`）；删除「？」与浅色错误描述。✅
6. **R6 sealed 详情复制口径**：§6.1 sealed 不自动 reveal；手动 reveal 后 Copy message 可用（禁用仅按 `messageCopyText(...).trim()` 为空；缓存清除后再禁用）；C7/C10。✅
7. **R7 详情顶部 QuoteBlock**：§5.1/§6.1 阶段 C 共用 `QuoteBlock`，外层 sealed 不显示、手动 reveal 后显示；目标不可用/未解密占位、不自动 reveal 目标；C10。✅
8. **P2**：复制地址失败不叠加地址 toast（§3.2/A10）；阶段 A/B 子集与分隔线按行序（§3.2）；本地删除会话清回复态/详情态、多选图片仅首张带引用、首张失败保留回复态（§4.1/§4.3）；详情计入 `edgeSwipeBlocked`、系统返回/Esc/返回先关详情回焦原气泡（§6.1）；浅色引用条底 `--surface-2` 拍板（§2/§4.2）；详情图片不自动下载/不开查看器、语音不自动播放/不下载（§6.1）；触摸目标统一：菜单行 ≥48px、详情按钮 48px、其余 ≥44×44（§1/§3.4）；复制失败行限宽（§3.1）。✅
9. **P3**：`--text-body` 深色 0.84（§2）；详情顶栏 17px/600 左对齐（§6.1）；行圆角 0、按下态 `--surface-2`、`::before` 需 `position:relative` + `pointer-events:none`（§3.1）；禁用态 `disabled` + `aria-disabled="true"` 与 `.secondary` 禁用令牌（§3.2/§6.1）；自己气泡不可用 `rgba(11,18,32,.72)` ≈6.3:1（§5.2）；引用条/引用块尺寸与 HTML 一致（sender 12/600/1.3、summary 13/1.45）；装饰性分隔线不进无障碍树、`blockquote` aria-label、不可用 aria-label 同可见文本、实现按 locale 单语（§8.3）；§9 场景索引与最终 HTML 一致。✅
10. **文案与交互冻结**：待 Steven 只读评审逐条确认后由 Vera 唯一修改定稿；评审通过前不编码、不 commit。⏳ 待评审
11. **技设 v6 增量**：`--msg-menu-vw`/`--msg-menu-vh` 由 raw visualViewport 正值写入（`<= 0` 不写走 fallback），设计 md/HTML 原型脚本同步；初始聚焦只写交互结果（blur → rAF 聚焦首个可用 menuitem，`preventScroll:true`，rAF 前 Esc/防误触生效）；`position: fixed` 布局视口坐标 + `offsetTop/offsetLeft` 加回，offset≠0 场景列入验收几何（§3.1/§3.3/§8.1）。✅

> 基线：需求 v3 `f00ddece…35d1`（216 行）、技术设计 v6 `8b4b05ff…a7d8`（363 行）。高保真 HTML 以 Steven 19:45 草稿（`753c9d2b…`）为底稿，由 Vera 按总架构师「设计合并裁定」修改定稿（184px、4px 0/0 16px/行圆角 0、第 2 行起分隔线、gap 4px、blockquote aria、A8–A10/C10、规格与哈希）。

---

## 12. 2027-01-02 修订（引用图片缩略图 + 点击预览）

> 完整规格、帧索引与实现差异见 `docs/design/quoted-image-thumbnail-hifi-20270102.md` / `.html` 与 `docs/design/quoted-image-thumbnail-copy-20270102.md`；需求同步见 `_meta/message-longpress-menu-requirements-20261231.md` §3.1.4（v4）；技设同步见 `_meta/message-longpress-menu-tech-design-20261231.md` v7。

1. **范围**：仅当被引用目标消息为图片（第 1 个 attachment `kind === "image"`；多图只取第 1 张，无九宫格/数量角标）时，在发送前回复条 `.composer-reply`、聊天页引用块（入站 `.msg.them` / 出站 `.msg.me` / 乐观 outbox 气泡）与详情页顶部引用块显示 44×44 缩略图。文本引用保持现状；语音引用保持 `Voice / 语音 · 说明`，无波形/缩略图。
2. **来源与状态**：缩略图来源与图片气泡一致——`downloads[previewId]`（`previewMediaId ?? mediaId`）或本人消息本地 seed（`viewWithLocalCopy`）。`phase === "ready"` → `<button class="msg-quote-thumb" type="button" aria-label={t.chat.quotePhotoPreview}>`（回复条为 `.composer-reply-thumb`）+ `<img alt="">`；未就绪（未下载/下载中/加载失败/媒体已清除）→ 44×44 占位 tile（图片图标、`aria-hidden`、不可点击、不可聚焦、无破图）；目标不可用（缺失/已删除/已过期/未知/未解密）→ 仍只有中性文本占位 `Quoted message unavailable / 引用的消息不可用`（无缩略图、无 tile、无发送者）。
3. **视觉**：缩略图/占位 44×44、圆角 8、`object-fit: cover`、`1px solid var(--line)`、`--surface-2` 底、图标 20px `--text-muted`；出站气泡（亮青 `#54EFD1`）内 tile 底 `color-mix(on-accent 10%)`、边 18%、图标 72%、焦点环 `--on-accent`（其余表面 2px `--focus-ring`、offset 2px）；`:active` `opacity: 0.82`；回复条含缩略图约 62px 高（浅色回复条 tile 底 `--surface`）。引用块内新增 `.msg-quote-body`（flex 行、center、gap 8），摘要仍 2 行 clamp。不新增主题 token、无硬编码色。
4. **点击预览**：就绪缩略图点击复用现有 `MediaViewer`：页表 = 会话中 URL 已就绪的图片消息（渲染顺序、每条消息只算第 1 个 attachment，`buildViewerEntries` 既有规则）；初始页 = 被引用目标消息；可翻页；入站目标 `ack` / 出站目标 `view`（出站失败无 Retry）；`pressSuppressed()` 与 `viewerClosedAt` 守卫。不新造查看器。
5. **回复条**：与引用块同一规则；点击缩略图不取消回复态、不清草稿；`×`、草稿保留、发送门禁、多选首张带引用等全部不变；`replyUnavailable` 无缩略图。
6. **详情页**：只读缓存——不调用 `startDownload`、不预取、不自动 reveal；就绪缩略图可点击（查看器 z 60 覆盖详情页 z 50），未就绪为占位 tile；外层 sealed 未 reveal 时无引用块，手动 reveal 后按 effective `replyTo` 显示；详情页自身图片仍只读。
7. **预取**：聊天页可见时用既有队列（`MAX_PARALLEL_DOWNLOADS = 2`、去重、过期过滤）预取已渲染引用块的目标图片缩略图：`startDownload(previewId, target.direction === "in" ? "ack" : "view", true)`；由 `QuoteBlock` 自身用 IntersectionObserver 观察（不外包 `VisibleMedia`，避免插入 div 破坏 `.msg.me` 直接子选择器，且 reveal 后需重挂观察；详见 `quoted-image-thumbnail-hifi-20270102.md` §7.1），outbox 气泡走同一观察语义；详情页不预取。
8. **焦点与返回**：从引用缩略图打开查看器后，返回/Esc 先关查看器并回焦打开它的缩略图按钮（翻页后仍回原缩略图）；从详情页打开时详情页保持在查看器下方（`useDialogFocus` 在查看器打开期间挂起），第二次返回才关详情；`ChatScreen` 返回键分支顺序调整为「查看器 → 详情页 → 既有层级」；侧滑在查看器打开时被 `viewer !== null` 阻止，查看器关闭后详情页仍按既有规则不阻断。
9. **无障碍**：新增 `chat.quotePhotoPreview`（en `Preview quoted photo` / zh「预览引用的图片」）；`blockquote` 仍 inert，仅缩略图按钮可聚焦/点击/Enter/Space；长按缩略图仍弹消息菜单；文本/语音引用块与不可用占位不可点击；占位 tile `aria-hidden`；实现按当前 locale 单语输出。
10. **隐私**：sealed 未 reveal 不显示缩略图、不触发下载、不自动 reveal；不新增明文落盘文件或日志；不改契约/内核/服务端/构建清单。
