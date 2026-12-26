# 条款更新门禁（TermsGate）重设计规格

- 状态：设计评审 PASS（Vera）；实现已落盘（2026-12-26，未提交）
- 日期：2026-12-26
- 作者：Steven（UI/UX 设计）
- 关联文件：
  - 高保真原型：`docs/design/terms-gate-redesign-20261226.html`
  - 双语文案表：`docs/design/terms-gate-redesign-copy-20261226.md`
- 评审：Vera（只读设计评审）
- 写入范围：设计稿仅新增 `docs/design/terms-gate-redesign-*` 三个文件；2026-12-26 经用户批准并由主 PM 放行后，实现落盘于 `packages/ui/src/TermsGate.tsx`、`packages/ui/src/styles.css`、`packages/ui/src/i18n.ts`、`packages/ui/test/termsAcceptance.test.ts`；未改延迟解密/契约/壳文件、`KeelApp.tsx`、`AccountDeletionPage`、`terms.ts`、`TERMS_VERSION`、`docs/design/ui.md` 与 `docs/design/prototype.md`。

## 0. 背景与版本口径

- 门禁在解锁后、进入应用前显示：`termsRecord !== null && termsGateVisible(termsRecord)`（`acceptedVersion < currentVersion` 才拦截；缺少已接受记录的旧安装继续 grandfather，不门禁）。
- **版本口径**：按用户要求，`TERMS_VERSION` 已于 2026-12-26 回退为 `1`（开发阶段不再用新版本号拦截老测试机；正式发布前再统一升 2 并要求重新接受）。本稿不改任何版本常量或验收逻辑；高保真中的「已接受 1 → 当前 2」仅作未来升版后的门禁示意，未来升版时再同步补齐契约与验收文档。
- 合规行为冻结，本次只改视觉与层级：
  - 说明《服务条款》、《隐私政策》或《社区准则》有变更，接受当前版本才能继续。
  - 只有两个出口：接受当前版本；导出并删除身份（进入现有 `AccountDeletionPage`）。
  - 不可关闭：Escape 被截留且无动作；无遮罩点击、无返回/关闭按钮、无「稍后再说」；不新增任何返回关闭、退出或跳转分支（系统返回由门禁内订阅吞掉，见 §7.2）。
  - 焦点：初始落在 Accept；Tab 在门禁内循环；接受失败后错误以 `role="alert"` 播报，焦点留在 Accept；若焦点因任何原因丢失则显式 refocus Accept。
  - 接受进行中两个按钮均禁用，防止重复提交；失败文案与重试路径不变。
- 本次不新增流程分支、不改 `TERMS_GATE_EXITS`、不改 `termsGateVisible`、不改 `KeelApp.tsx` 接线、不改 `AccountDeletionPage`、不改条款正文内容。

## 1. 现状问题

1. `styles.css` 中没有 `.terms-gate` 专用样式；门禁只是 `.content`（16px 边距）里依次叠放 `.ob-title`、`.ob-lede`、`.hint`、`.dialog-actions`。
2. 「已接受版本 1 · 当前版本 2」是 12px 低对比度单行提示，埋在说明与按钮之间，版本差这一关键决策信息没有层级。
3. 两个裸按钮直接接在说明下方：6px 圆角、没有品牌上下文、没有底部决策区、没有安全区处理；在长屏上内容贴顶，显得像半成品表单。
4. 深色/浅色只靠通用 token 勉强成立；`--surface` 等卡片语言、品牌标识、留白节奏完全没有被门禁用起来。
5. 忙碌态只有按钮文字变化，没有进度反馈；错误提示沿用 `.gate-hint` 的主题色，视觉上不像错误，且没有图标与告警容器。

## 2. 设计目标

- **先告知、再决定**：阅读顺序固定为 品牌 → 发生了什么（标题/说明）→ 版本差（版本文档卡）→ 接受并继续 → 导出并删除身份。
- **像一份待确认的更新通知，而不是一个报错弹窗**：用 Keel 的 Navy / Ice / Signal 与卡片语言建立安静、可信的文档感；只保留一个视觉锚点（左上文档图标块），不做渐变、插画、阴影堆叠或装饰动效。
- **主次一眼可辨**：Accept 是唯一高饱和 Signal 主按钮；导出并删除身份是清晰的描边次按钮，不弱化到不可发现，也不靠红色抢走主操作。
- **全端一致且可适配**：深浅色、中英双语、320px 窄屏、150%/200% 动态字号、reduced-motion、刘海/底部安全区都成立；内容可滚动而决策区始终可用。
- **零业务回归**：DOM 仍由现有 `TERMS_GATE_EXITS` 驱动，两个出口顺序不变；ARIA 角色、焦点陷阱、错误与忙碌逻辑不变。

## 3. 视觉概念：待签收的更新通知

以「一份简短的合规更新通知」为隐喻：品牌抬头、文档图标、明确的标题与说明、像回执一样的版本记录卡、底部固定决策区。整页只使用一个 Signal 强调点（图标块 + 主按钮 + 当前版本数值），其余靠字阶、留白、细分隔线建立秩序。

```
┌──────────────────────────────────────┐
│  [K] Keel                            │  ← 顶栏（仅品牌，无关闭/返回）
│                                      │
│                                      │
│  ┌────┐                              │  ← 48×48 图标块，accent-dim 底
│  │文档│                              │
│  └────┘                              │
│                                      │
│  条款已更新                           │  ← H1 26/700
│  《服务条款》、《隐私政策》或《社区  │  ← 正文 16/1.55 text-body
│  准则》有变更。接受当前版本后才能    │
│  继续。                               │
│                                      │
│  ┌────────────────────────────────┐  │
│  │ 已接受版本                  1  │  │  ← 版本文档卡：surface + 1px line
│  │ ────────────────────────────── │  │    行高 48；标签 13 muted
│  │ 当前版本                    2  │  │    当前值 18/700 accent-ink
│  └────────────────────────────────┘  │
│                                      │
│  （主内容区可滚动，自动垂直居中）    │
├──────────────────────────────────────┤  ← 1px --line 顶边
│  ⚠ 无法记录你的接受，请重试。        │  ← 仅失败时出现，role=alert
│  [      接受并继续      ]            │  ← 主按钮 52 高，Signal 底
│  [   导出并删除身份    ]            │  ← 次按钮 50 高，描边
└──────────────────────────────────────┘
```

### 3.1 线框与尺寸（390×844 基线）

| 区域 | 规格 |
| --- | --- |
| 顶栏 | 高约 38px（品牌行）；左右 20px；顶部 12px（安全区由宿主 `.keel-app` 提供） |
| 品牌 | 复用 `.brand-mark`：26×26、2px `--accent-ink` 边、圆角 8、居中 K；右侧品牌字复用现有 `t.brand`（`Keel`）17/600 `--text`，不硬编码、不新增 key |
| 主内容 | `flex: 1; min-height: 0; overflow-y: auto`；左右 20px、上下 20px；内栏最大宽 420px，水平居中；`margin: auto` 实现有空间时垂直居中、溢出时安全从顶部滚动 |
| 图标块 | 48×48；圆角 14；背景 `--accent-dim`；1px `--accent-border` 边；内联 SVG 24×24、1.7px 圆头描边 `--accent-ink` |
| 标题 | 与图标间距 20px；26px / 1.2 / 700；字距 -0.015em；`--text` |
| 说明 | 与标题间距 10px；16px / 1.55；`--text-body`；不截断、不限行 |
| 版本文档卡 | 与说明间距 24px；圆角 16；`--surface` 底；1px `--line` 边；内边距 `4px 16px`；两行 `dl`，行最小高 48px，分隔线 1px `--line` |
| 版本标签 | 13px / 500；`--text-muted` |
| 版本数值 | 18px / 700；`font-variant-numeric: tabular-nums`；已接受 `--text-muted`；当前 `--accent-ink` |
| 底部决策区 | `flex: 0 0 auto`；顶部 1px `--line`；背景 `--bg`；内边距 `12px 20px 20px`（安全区由宿主 `.keel-app` 提供）；纵向间距 12px |
| 错误条 | 失败时位于按钮上方；圆角 12；`--danger-bg-soft` 底；1px `--danger-border` 边；内边距 10px 12px；16px 告警图标 + 13.5px/500 `--danger-ink` 文案 |
| 主按钮 | 全宽；最小高 52px；圆角 14；`--accent` 底、`--on-accent` 字；16px/600；内边距 `13px 16px` |
| 次按钮 | 全宽；最小高 50px；圆角 14；透明底、1px `--text-faint` 描边、`--text` 字；15.5px/500；内边距 `12px 16px` |

> 安全区落地说明：应用外壳 `.keel-app` 已统一提供顶部 `env(safe-area-inset-top)` 与底部 `var(--keel-safe-bottom)` 内边距；实现时门禁内部不再重复叠加，仅保留 12px 顶栏上边距与 20px 决策区下边距，实际视觉与上表等效。

### 3.2 为什么图标用文档而不是盾牌/感叹号

门禁不是安全告警，也不是解锁失败，而是「条款文件更新，需要确认」。文档轮廓 + 三行文字是唯一必要的图形语义；盾牌或感叹号会把中性合规动作误读为风险事件。图标纯装饰，`aria-hidden="true"`，不进入读屏名称。

## 4. 颜色与对比度

只使用 Keel 语义 token，不新增/硬编码颜色；深色默认 Navy，浅色由既有 `data-theme="light"` 覆盖。下表的对比度按当前 token 实算（sRGB，未做半透明叠加处的说明除外）：

| 用途 | Token | 深色值 | 浅色值 | 对比度（深 / 浅） |
| --- | --- | --- | --- | --- |
| 页面底色 | `--bg` | `#0B1220` | `#FFFFFF` | — |
| 标题 | `--text` on `--bg` | `#E9F4F2` | `#0B1220` | 16.66:1 / 18.72:1 |
| 正文 | `--text-body` on `--bg` | 84% Ice | `#1F2A33` | 11.86:1 / 14.61:1 |
| 标签/已接受值 | `--text-muted` on `--bg` | 58% Ice | `#52616B` | 6.13:1 / 6.40:1 |
| 当前版本值 | `--accent-ink` on `--bg` | `#5EEAD4` | `#0B6E66` | 12.66:1 / 6.11:1 |
| 主按钮文字 | `--on-accent` on `--accent` | `#0B1220` on `#5EEAD4` | 同左 | 12.66:1 / 12.66:1 |
| 错误文字 | `--danger-ink` on `--danger-bg-soft` | `#F87171` on 10% 红底 | `#B42318` on `#FDECEA` | 5.99:1 / 5.75:1 |
| 次按钮边界 | `--text-faint` on `--bg` | 40% Ice | `#5F6E78` | 3.51:1 / 5.27:1 |
| 焦点环 | `--focus-ring` on `--bg` | `#5EEAD4` | `#0B6E66` | 12.66:1 / 6.11:1 |

- 次按钮没有沿用 `.secondary` 默认的 `--border-control`：该 token 在深色下是 24% Ice，边界对比度约 2:1，不满足非文本控件 3:1；门禁内改用 `--text-faint`（深 3.51:1 / 浅 5.27:1），既不抢主按钮，也能清楚识别可点击轮廓。
- 版本文档卡与图标块边界使用既有 `--line` / `--accent-border`；卡内信息同时由文字和位置表达。当前版本除了 `--accent-ink`，还有「当前版本」标签与行位置区分，不只依赖颜色。
- 错误条同时有图标、`role="alert"`、独立容器，颜色不是唯一信号；当前版本也不只靠颜色，另有标签与位置区分。

## 5. 字体与排版

- 字体沿用应用系统栈：`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans SC", sans-serif`；不引入网络字体。
- 不使用全大写 eyebrow、装饰性字重、渐变文字或 monospace 展示版本号；版本号用 `font-variant-numeric: tabular-nums` 对齐。
- 中文正文自然换行；英文正文 line length 不超过 420px；所有文本容器不使用固定高度与 `text-overflow: ellipsis`。
- 字阶：26（H1）→ 18（版本数值）→ 16（正文/主按钮）→ 15.5（次按钮）→ 13.5（错误）→ 13（版本标签）→ 17（品牌字）。

## 6. 响应式与动态字号

- 宽度：320px 起可用；390px 为基线；≥600px 时保持 420px 内栏居中，不拉成宽屏长行。
- 主内容区 `overflow-y: auto; overscroll-behavior: contain`；底部决策区不随内容滚走。内容短时在顶栏与决策区之间垂直居中（`margin: auto`），内容长或字号放大时从顶部自然滚动，且不会因居中裁掉顶部。
- 动态字号 150% / 200%：所有字号与最小高度随文本增长；版本文档卡行高由内容撑开、标签可换行；按钮用 `min-height` 而非固定高度，文案可换行且不截断；错误条同步换行。极端字号下主区域滚动，决策区保留原生 44/48 触控高度以上并占满宽度。
- 安全区：顶部读取 `env(safe-area-inset-top)`，底部读取 `--keel-safe-bottom`（与共享 UI 现有口径一致）；状态栏与 Home 指示条由宿主绘制，门禁自身不绘制假系统条。
- 横屏/极矮视口：决策区仍固定在底部；主内容区独立滚动，保证两个出口始终可达。

## 7. 交互、状态与无障碍

### 7.1 状态矩阵

| 状态 | 触发 | 视觉 | 行为/读屏 |
| --- | --- | --- | --- |
| 默认 | 门禁挂载 | 图标块、标题、正文、两行版本卡；主按钮「接受并继续」；次按钮「导出并删除身份」 | 初始焦点 Accept；`role="dialog"`、`aria-modal="true"`；可访问名称为标题文案；Tab 在两个按钮间循环；Escape 无动作；不新增返回/关闭入口 |
| 接受中 | 点击/激活 Accept，`onAccept()` 未结算 | 主按钮显示 16px 旋转指示器 +「正在接受…」；主/次按钮均 `disabled`；错误条隐藏（重试时清除） | `aria-busy="true"` 同时设在对话框与主按钮（与原型一致）；指示器 `aria-hidden="true"`；可访问名称由按钮文案「正在接受…」表达；禁止重复触发；Tab 不进入禁用按钮 |
| 接受失败 | `onAccept()` reject | 决策区按钮上方出现错误条：告警图标 + 既有 `terms.acceptFailed` 文案；按钮恢复可用，主按钮回到「接受并继续」 | 错误 `<p role="alert">` 立即播报；焦点保持 Accept，若因任何原因丢失则显式 refocus Accept（ref）；可重试或选择导出并删除身份；不新增第三条出口 |
| 接受成功 | `onAccept()` resolve 且 `setTermsRecord` 落地 | 门禁卸载，进入应用现状 | 不改现有成功路径 |
| 导出并删除身份 | 激活次按钮 | 进入现有 `AccountDeletionPage` | 不改该页；从该页返回时重新挂载门禁，焦点重新落到 Accept |

### 7.2 键盘与系统返回

- 保留 `useDialogFocus(true, dialogRef, () => undefined)`；Escape 被 `preventDefault()` 后执行空回调，不退出、不关闭。
- Tab / Shift+Tab 在门禁内循环；忙碌时禁用按钮被 `dialogFocus.ts` 的 `:not([disabled])` 过滤，不会产生不可见 Tab 停靠点。
- 系统返回：实现已在 `TermsGate.tsx` 内通过 `useEffect(() => platform.subscribeBackButton(() => true), [platform])` 订阅（`usePlatform()`，同 `LockScreen.tsx`；2026-12-26 落地），门禁挂载期间吞掉系统返回键；`KeelApp.tsx` 既有 `termsDeleteOpen` 返回门禁、启动/删除门禁吞返回逻辑与 `edgeSwipeGlobalBlocked` 均保留不变，不改 props/`KeelApp`/业务状态机，不新增返回关闭、退出或跳转分支。
- 焦点样式：`outline: 2px solid var(--focus-ring); outline-offset: 2px`，只在 `:focus-visible` 显示；触控不出现常驻焦点框。
- 错误出现时焦点保持 Accept；若焦点丢失则显式 refocus Accept，读屏通过 `role="alert"` 听到错误，再按 Tab 回到 Accept 重试。

### 7.3 读屏顺序与语义

1. 对话框名称：标题「条款已更新 / Updated terms」。
2. 品牌 `Keel`（装饰性品牌标识可读；图标块 `aria-hidden`）。
3. H1 标题。
4. 说明段落。
5. 版本 `<dl>`：`已接受版本 1`、`当前版本 2`（`dt`/`dd` 成对，不依赖视觉分隔线）。
6. 错误条（仅在失败时存在，`role="alert"`）。
7. 主按钮名称：「接受并继续」；忙碌时「正在接受…」，并带 `aria-busy`。
8. 次按钮名称：「导出并删除身份」。

### 7.4 触控目标

- 主按钮最小高 52px、次按钮最小高 50px，均超过 iOS 44pt 与 Android 48dp；两按钮间距 12px；次按钮到安全区底部保留 20px + safe-area。
- 门禁内没有其他可点击按钮，不存在相邻目标误触；主/次按钮间距 12px，符合既有流程按钮纵向堆叠规范。

## 8. 动效与 reduced-motion

- 页面进入不做入场动画、不做渐显位移：阻断式合规门禁不应让人等待动效。
- 反馈只有两处：按钮按压沿用全局 `filter: brightness(0.92)`（瞬时）；忙碌指示器为 16px / 2px 圆环、0.8s 线性旋转。无循环呼吸、无闪烁、无布局位移。
- `@media (prefers-reduced-motion: reduce)`：旋转动画设为 `none`（保留静态圆环与「正在接受…」文案），按钮过渡设为 `none`；状态与可达性不依赖动画。

## 9. 深浅色与双语

- 深色：Navy `#0B1220` 底、Ice 字、Signal 强调；图标块用 14% Signal 底 + 28% Signal 边，版本文档卡用 5.5% Ice 底 + 13% Ice 边，安静但层次清楚。
- 浅色：白底、Navy 字、`#0B6E66` accent-ink；图标块 `#E3F3F0` 底；版本文档卡白底 + 12% Navy 边；主按钮保持 Signal `#5EEAD4` + Navy 字；次按钮 `#5F6E78` 边。
- 双语：中文标题 4 字、正文 2 行；英文「Updated terms」单行、正文约 3 行；版本文档卡标签「已接受版本 / 当前版本」与「Accepted version / Current version」均允许换行。英文按钮「Accept and continue」「Export and delete identity」在 320px 宽度下可自然换行。完整文案见文案表。

## 10. 实现边界与落地说明（2026-12-26 已落盘，未提交）

- 涉及文件（已按主 PM 放行实施）：`packages/ui/src/TermsGate.tsx`、`packages/ui/src/styles.css`、`packages/ui/src/i18n.ts`、`packages/ui/test/termsAcceptance.test.ts`。
- **不改**：`packages/ui/src/terms.ts`、`KeelApp.tsx` 门禁接线与 `AccountDeletionPage`、`crates/keel-contracts/src/terms.rs` 及 `TERMS_VERSION`、任何契约/内核/客户端代码、`docs/design/ui.md` 与 `docs/design/prototype.md`（阶段 4 文档同步时再统一更新）。
- 结构建议：保留 `TermsGate` 的 props、状态与 `useDialogFocus(true, dialogRef, () => undefined)`；保留 `TERMS_GATE_EXITS.map` 与两个出口顺序；对话框可访问名称保持现有 `aria-label={t.terms.title}`（或等价 `aria-labelledby` 指向 H1）；品牌字复用现有 `t.brand`，不硬编码、不新增 key；将返回结构调整为 `.page.terms-gate-page > .terms-gate`（`dialogRef` 仍挂门禁根节点），内部为 brand header + 可滚动 main + footer actions。按钮使用门禁作用域类 `.terms-primary` / `.terms-secondary`（不挂全局 `.primary` / `.secondary`，避免全局 Android 48px 规则覆盖 52/50 高度），**不要改全局 `.primary` / `.secondary`**，避免影响其他页面。
- 版本显示：门禁可见时 `termsGateVisible` 保证 `acceptedVersion` 为已定义数字；实现可沿用现有 `acceptedVersion ?? 0` 防御写法（实际显示不会为 0），无需改守卫逻辑。
- 失败态焦点：正常路径焦点本就在 Accept；实现应保留 Accept 按钮 ref，在错误状态落地后发现焦点不在门禁内则显式 `refocus` Accept，作为防御性收口。
- 文案：新增 `terms.versionAccepted`、`terms.versionCurrent` 两个标签键（中英文同步）；`terms.accept` 按用户 2026-12-26 批准改为「接受并继续 / Accept and continue」（布局与层级不变）。**保留** `terms.version(accepted, current)` 函数与类型（现有测试仍断言它非空），仅门禁不再渲染该单行；`terms.title`、`terms.body`、`terms.accepting`、`terms.acceptFailed`、`terms.exportDelete` 文案不变。
- 建议补充的测试（已随实现落盘）：
  - `TermsGate` 仍渲染两个按钮且顺序为 Accept → Export/Delete；busy 时两者 `disabled`，主按钮显示 accepting 文案，对话框与主按钮均带 `aria-busy="true"`；错误为 `role="alert"` 且文案为 `acceptFailed`。
  - 仍存在 `useDialogFocus(true, dialogRef` 调用；Escape 不触发任何回调。
  - 中英文新增 `versionAccepted` / `versionCurrent` 非空；`terms.version(1, 2)` 仍可用。
  - 样式静态检查可断言 `.terms-gate` 作用域内存在 reduced-motion 规则与 focus-visible 规则（如团队已有样式测试惯例）。

## 11. 验收清单（2026-12-26：源码/CSS/定向测试核对通过；应用内视觉与触控走查因 TERMS_VERSION=1 门禁不出现而待补）

- [x] 390×844 与 320×568：无横向滚动；内容不裁切；底部两按钮始终可达（源码/CSS 响应式核对；应用内视觉走查待补）。
- [x] 深色 / 浅色、中文 / 英文：标题、正文、标签、版本数值、按钮、错误条对比度符合第 4 节。
- [x] 默认焦点在 Accept；Tab / Shift+Tab 只在两个按钮间循环；Escape 无动作；不新增返回/关闭入口；Android 系统返回不绕过门禁（实现已在 `TermsGate.tsx` 内用 `usePlatform().subscribeBackButton(() => true)` 订阅吞掉；不改 props/`KeelApp`）。
- [x] 品牌字复用 `t.brand`，未新增品牌 key 或硬编码；`terms.accept` 已按用户批准使用「接受并继续 / Accept and continue」（中英文同步）。
- [x] 忙碌态：主按钮「正在接受…」+ 指示器，两按钮禁用，对话框与主按钮 `aria-busy="true"`，重复点击不发第二次请求；reduced-motion 下不旋转且仍有文案反馈。
- [x] 失败态：错误条出现在按钮上方、`role="alert"`、焦点保持 Accept（丢失则显式 refocus）；重试清除错误；不出现第三条路径。
- [x] 动态字号 150% / 200%：版本文档卡、按钮、错误条换行正常，主内容滚动，按钮高度 ≥ 44/48（CSS 源码核对；应用内视觉走查待补）。
- [x] 320px、英文、动态字号三项叠加时仍无截断、无横向溢出（CSS 源码核对；应用内视觉走查待补）。
- [x] 不改门禁业务逻辑、不新增流程分支；`AccountDeletionPage` 返回后焦点回到 Accept。
