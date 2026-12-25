# Keel · 「导出恢复短语」界面优化方案（2026-12-21）

> **状态**：主 PM 已代表用户拍板通过全部 5 个待确认点（2026-12-21）；总架构师只读复核 **PASS**，其钉死要求（含后续补充）已写入 §4.2/§4.3/§4.4/§6/§8。实现排期：等 union 的 4409 完成并评审后，由单一共享 UI 实现者落地本方案（不与 4409 并行写 `i18n.ts`/样式）。本轮只读核对现有共享 UI 实现，**不改代码、不改业务逻辑、不操作设备**；未读取、引用或传播任何真实助记词/真实截图，本方案与高保真中的全部单词均为按字母顺序排列的占位示例（非真实恢复短语）。
>
> **配套高保真**：`docs/design/export-recovery-phrase-hifi-20261221.html`（默认 12 词 / 倒计时 ≤10 秒 / 已复制提示 / 24 词 / 320px 窄屏 / 2026-12-25 新增 Account 页 DANGER ZONE 入口态；支持深色浅色、中英文）。

> **2026-12-25 覆盖说明（用户确认：彻底删除「导出钱包私钥」，入口移入 Account 页 DANGER ZONE）**：
> 1. **彻底删除导出钱包私钥**：Account 页入口、EXPORT 分组、`ExportSecretPage` 的钱包私钥分支、i18n `account.exportWalletKey` / `exportSecret.passwordWalletKey` / 钱包分支专用 `exportSecret.manualCopyHint` / `exportSecret.noPasteHint`、`.export-key` 样式；命令 `vault_export_wallet_key` 与 `VaultExportWalletKeyResponse`；内核 `export_wallet_key` 与仅导出使用的 `keys::wallet_key` / `WALLET_PATH`；双端壳与验收脚本。不保留隐藏入口或死代码；`comm_key` / 助记词派生 / 已有 vault 解锁不受影响。
> 2. **恢复短语导出入口**：移入 Account 页 `DANGER ZONE` 分组，顺序固定为导出恢复短语（上）→ 退出登录（中）→ 删除账号（最后，destructive 保留 `.settings-row danger`）；取消 EXPORT 分组与 `account.exportTitle`。导出恢复短语行保持正常 `.settings-row`（非红），右侧保留 `Requires password` / `需要密码` + chevron；未登录（`loggedIn=false`）时不渲染退出登录行，DANGER ZONE 显示导出恢复短语（`onExport` 存在时）→ 删除账号。
> 3. **流程与安全不变**：点击导出恢复短语仍进入现有密码验证 → `vault_secret_preview_begin/end` + `FLAG_SECURE` 预览 → 恢复短语倒计时页。再次验证密码、`FLAG_SECURE`/预览保护、60 秒自动隐藏、显式/敏感退出清理与剪贴板 60 秒口径、禁止截图/日志/崩溃报告/错误上报输出助记词/私钥/密码/token、不整句输出助记词、助记词导出功能完整等约束全部保留。下文原「私钥分支」正文、表格行与 `manualCopyHint`/`noPasteHint` 仅为历史记录并已退役，当前生效口径以本节与标注 2026-12-25 的正文为准；配套高保真已同步删除私钥分支文案并补 Account 页入口状态。

> **2026-12-22 覆盖说明（Bug 2 · 剪贴板保留 60 秒新口径）**：本文 2026-12-21 冻结稿中「离开/锁屏/切后台立即清剪贴板、剪贴板清理只是既有 best-effort」的口径已收窄为：**显式退出（返回 / 完成并清除 / Esc）立即 fire-and-forget 清理标记剪贴板；敏感退出（锁屏、App 非 active、页面 hidden、60 秒自动隐藏归零、unmount）立即清页面明文并结束预览，但不清剪贴板，由模块级 `exportClipboardCleanup` 保留可信标记与 60 秒 wall-clock deadline，在后台/隐藏期间 suspend，回到 active+visible 时 resume（已过期立即 flush，否则重武装剩余时间）**。事件触发条件、60 秒自动隐藏、`FLAG_SECURE`、复制只写单词、不承诺「剪贴板已自动清除」等不变量不变；仍只在剪贴板等于原标记时清理（`clipboardClearIfUnchanged`），不可信/缺失标记不调度清理，管理器只保存不透明标记与截止时间、绝不保存助记词明文。历史口径保留在各节「历史口径（2026-12-21，已被 2026-12-22 覆盖）」引用块中，当前生效规则以标注「2026-12-22 生效」的正文为准；配套高保真同步更新。

---

## 1. 只读核对：当前 0.3.46 实现（不改）

> 以下为 2026-12-21 设计启动时的只读快照；其中剪贴板「离开即清」描述已被 2026-12-22 Bug 2 新口径覆盖（见顶部覆盖说明与 §4.4 / §8）。

- **组件与结构**：`packages/ui/src/ExportSecretPage.tsx:257-322`（revealed 阶段）
  - 顶部 `.export-warning`（`role="alert"`）：警告图标 + 单行 `warningBar`（「不要截图，不要发给任何人。」）。
  - `.export-head`：返回箭头按钮（`aria-label={t.back}`）+ `<h1>` 标题「导出恢复短语 / Export recovery phrase」。
  - `.export-body`：`<ol class="export-words [wide]">`；每个 `li` 为 `.export-index`（1 起编号）+ `.export-word.mono`；>12 词时追加 `.wide`。下方 `hint` 为 `leaveNotice`（「此页 60 秒后自动隐藏；离开则立即清除。」）。
  - `.export-actions`：可选 toast（`role="status"`）+ `.secondary`「复制」+ `.ghost`「完成」。
- **样式**：`packages/ui/src/styles.css:4624-4766`
  - `.export-screen.revealed` 全屏不透明、`padding:0`、页面底色。
  - `.export-warning` 自身带 `env(safe-area-inset-top)`，即**警示红色背景延伸到状态栏后面**。
  - `.export-words` 固定 3 栏、`gap:8px`；`.export-words.wide` 固定 4 栏；`li` 内边距 8px、圆角 10px；编号 11px `text-faint`；单词 15px 等宽、`overflow-wrap:anywhere`。
  - `.export-actions` 底部内边距 16px，**未加 `env(safe-area-inset-bottom)`**。
- **既有行为（必须保持不变）**：
  - `exportSecret.ts:16` `EXPORT_AUTO_HIDE_MS = 60_000`；`:19` `EXPORT_CLIPBOARD_CLEAR_MS = 60_000`；`:22-24` `mnemonicClipboardText` 仅把单词用单空格连接，不含编号。
  - `ExportSecretPage.tsx:195-199`：revealed 后启动 60 秒 auto-hide 定时器，到点调用 `finish()`。
  - `ExportSecretPage.tsx:61-87`：`finish()` 清定时器、按标记清理剪贴板、清空 `secret/words/password`、调用 `vaultSecretPreviewEnd`，再 `onClose()`。
  - `ExportSecretPage.tsx:108-133`：`app-locked`、`platform.subscribeAppState` 非 active、`visibilitychange` hidden 时，只要不在 intro 就立即 `finish()`。
  - `ExportSecretPage.tsx:220-253`：复制后 toast 2.5 秒；若拿到可信剪贴板标记，约 60 秒后且页面可见时按标记清理；离开时若有标记立即清理。
  - 无障碍：`useDialogFocus(true, screenRef, finish, ...)`；`FLAG_SECURE`/截图限制与预览生命周期属于既有安全逻辑，不在本轮改动。
- **i18n**：`packages/ui/src/i18n.ts:1516-1536 / 2427-2447`（`exportSecret.*`）。

## 2. 现状问题（仅界面/可读性/适配层）

1. **安全警示层级偏平**：顶部只有一行红色警示，风险后果只写在进入前的 intro；揭示页上「任何人拿到这些内容能控制身份和钱包」的后果不可见。警示背景铺到状态栏后面，状态栏图标与红色叠在一起。
2. **60 秒倒计时与离开清除不可见**：只剩网格下方一行 11–12px 的静态说明；用户滚动或目光集中在单词上时容易忽略，且看不到剩余时间、接近归零无层级变化。
3. **单词网格可读性与防误读风险**：
   - 375/360/320px 下三栏每卡约 110/105/90px，扣掉内边距、编号、间距后，8 字母 BIP39 词（如 `abstract`/`acoustic`/`amazing`）放不下，会被 `overflow-wrap:anywhere` 拆行或贴近边缘。
   - >12 词直接套 `.wide` 变 4 栏；390px 下每卡约 80px，24 词在手机上明显过挤。
   - 编号仅 11px 淡色、未补零（`1` 与 `11` 视觉边界弱）；未启用等宽数字/斜线零等防误读特性。
4. **复制与完成主次不清**：复制是 `.secondary`，完成是 `.ghost`，两个都不是明确的实心主按钮；复制是推荐动作（避免手抄出错），但视觉权重没有体现。恢复短语分支也没有「仅复制单词，不含编号」的提示（历史：`manualCopyHint` 当时只在已删除的私钥分支出现；2026-12-25 起仅保留恢复短语分支的 `copyHintMnemonic`）。「完成」字面未体现离开即清除。
5. **离开清除提示位置弱**：与进度/倒计时信息混在网格下方小字里，且 toast 没有固定槽位，出现时可能顶动按钮。
6. **安全区适配缺口**：顶部红色铺到状态栏；底部操作区缺少 `env(safe-area-inset-bottom)`，在带 Home Indicator/手势条的设备上可能压到系统区域。

## 3. 设计原则与范围

- **界面层 + 剪贴板清理时序（2026-12-22 Bug 2 覆盖）**：改 `ExportSecretPage.tsx` 的 revealed 标记/结构、`styles.css` 的布局与 token、`i18n.ts` 文案；`exportSecret.ts` 仅新增模块级 `exportClipboardCleanup`（`createExportClipboardCleanupManager`）承载剪贴板 60 秒清理时序与标记状态，**不改超时常量值、不改剪贴板标记值/剪贴板写入内容、不改 `vaultSecretPreviewBegin/End` 调用、不改 60 秒自动隐藏与离开/锁屏立即关闭页面明文、不新增暂停/延长/二次确认弹窗**；`KeelApp.tsx` 负责 active+visible 时 `resume()`、否则 `suspend()`。
  > 历史口径（2026-12-21，已被 2026-12-22 覆盖）：「不改 `exportSecret.ts` 的超时常量/剪贴板逻辑，不改 `finish()` 清理路径」。
- **安全优先于装饰**：警示两行、倒计时常驻、单词高对比不拆行、复制主按钮和「完成并清除」次按钮；不加入会分散注意力的插画、动效或渐变。
- **沿用 Keel 语义 token**：`--bg`、`--surface`、`--text`、`--text-muted`、`--accent/--signal`、`--danger-bg/--danger-ink/--danger-border`、`--warn`；浅深色与中英文一致；触控热区 iOS ≥44pt / Android ≥48dp。

## 4. 推荐布局（从上到下）

```text
┌─ 状态栏安全区（页面底色 --bg，不铺红）────────────┐
│  [警告图标] 不要截图，不要发给任何人。            │  ← 红色警示条（两行）
│             任何人拿到这些内容，都能控制你的身份和钱包。│
├───────────────────────────────────────────────┤
│  (‹)  导出恢复短语                              │  ← 返回键 44×44，标签「返回并清除」
├───────────────────────────────────────────────┤
│  ◷ 52 秒后自动隐藏                             │  ← 倒计时条（固定，不随内容滚动）
│    返回、离开、锁屏或切到后台会立即清除本页内容   │
│    ▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓░░░░░  3px 进度条   │
├───────────────────────────────────────────────┤
│  ┌──────────┐ ┌──────────┐ ┌──────────┐       │  ← 中间网格可滚动
│  │01 abstract│ │02 acoustic│ │03 acquire │       │
│  └──────────┘ └──────────┘ └──────────┘       │
│  ……共 12 词（4 行） / 24 词（8 行）              │
├───────────────────────────────────────────────┤
│  [✓ 已复制。不要粘贴到聊天、邮件或笔记。]         │  ← 固定 28px toast 槽位（可空）
│  [          复制（实心主按钮，48dp）       ]     │
│  [          完成并清除（描边次按钮，46dp） ]     │
│  仅复制单词，不含编号；不要粘贴到聊天、邮件或笔记。│
│  （底部 env(safe-area-inset-bottom) 安全区）     │
└───────────────────────────────────────────────┘
```

### 4.1 顶部状态栏与安全警示

- `.export-screen.revealed` 使用 `padding-top: env(safe-area-inset-top)`（或顶部安全区占位）并保持 `--bg`；警示条从安全区下方开始，红底不再刷到状态栏图标后面。iOS 刘海/灵动岛与 Android 状态栏均按系统安全区自然留白。
- 警示条保持全宽 `--danger-bg` + `--danger-border` 下边线；左侧 28×28 警告图标，右侧两行：
  - 第一行：既有 `warningBar`，13.5px/700（「不要截图，不要发给任何人。」），文案不改；
  - 第二行：新增 `warningRisk`，11.5px（「任何人拿到这些内容，都能控制你的身份和钱包。」），用高对比正文色，不用淡灰。
- 保留 `role="alert"`，仅在揭示时播报一次；不新增重复警示弹窗或二次确认。
- 返回按钮保持 44×44 热区、视觉上无填充；`aria-label` 改为「返回并清除 / Back and clear」（行为仍为 `finishExplicit()` / `finish(true)`）。

### 4.2 60 秒倒计时与离开提示

- 倒计时条固定在标题下方、`.export-body` 滚动区之外（`flex:none`），任何滚动位置都可见。
- 第一行：时钟图标 + `autoHideIn` 模板「{{seconds}} 秒后自动隐藏」，13px/700，数字用 `font-variant-numeric: tabular-nums`；每 1 秒更新一次。
- 第二行：`autoHideImmediate`「返回、离开、锁屏或切到后台会立即清除本页内容」/「Going back, leaving, locking, or switching apps clears this page immediately」，11px（文案明确指页面明文，避免暗示离开瞬间剪贴板已清；2026-12-22 口径）；与既有触发条件一致（返回/Done/Esc、`app-locked`、App 非 active、页面 hidden、60 秒归零）。**2026-12-22 生效**：此处「立即清除」对显式退出（返回/Done/Esc）指页面明文同步清空 + 立即 fire-and-forget 清理标记剪贴板 + `vaultSecretPreviewEnd`；对敏感退出（锁屏/切后台/页面 hidden/60 秒归零/unmount）指页面明文立即清空 + `vaultSecretPreviewEnd`，**剪贴板不立即清理**，转由模块级 `exportClipboardCleanup` 按 60 秒 wall-clock deadline 在 active+visible 后 best-effort 清理（详见 §4.4 / §8）。
  > 历史口径（2026-12-21，已被 2026-12-22 覆盖）：所有退出路径均把剪贴板清理视为 `finish()` 内既有可信标记 best-effort，敏感退出亦立即尝试清剪贴板。
- 第三行：3px 细进度条，宽度 = 剩余时间 / 60，纯宽度变化，不做脉冲/闪烁/倒计时环动画；`prefers-reduced-motion` 下仍以文字为准。
- **≤10 秒**：整条切换 warn 边框/背景，数字、时钟图标、进度条统一使用 warn token；文案仍为「8 秒后自动隐藏」。**不新增暂停、延长、复制重置或确认弹窗**；复制不会重置/延长计时（保持现状）。
- **复制仅显式点击**：仅在用户点击「复制」主按钮时写入剪贴板；揭示时绝不自动复制。
- 归零：现有 `EXPORT_AUTO_HIDE_MS` 定时器走敏感退出 `finishSensitive()` → `finish(false)`，立即清空页面明文并 `vaultSecretPreviewEnd`，**不清理剪贴板**（由模块级 `exportClipboardCleanup` 保留可信标记/60 秒 deadline，待 active+visible 后 best-effort 清理）；不额外插入「已隐藏」页；若关闭前瞬间用户正在点按钮，由现有 `endedRef` 防护继续兜底。
- **倒计时显示定时器约束**：视觉秒数/进度条可基于 reveal 时间戳与现有 60 秒 deadline 计算 `remainingSeconds`，仅用显示用 interval 驱动；该 interval 必须存入 ref 并纳入既有 `finish()` 与 unmount 清理。自动关闭仍只由现有 `EXPORT_AUTO_HIDE_MS` setTimeout 驱动，**不新增第二个隐藏自动关闭定时器**，不重置/延长现有 timeout，不在 `finish()` 之外清预览 reason。
- 无障碍：视觉倒计时容器使用 `role="timer"`（隐式 `aria-live="off"`，不随每秒变化播报）；另设一个视觉隐藏的 `role="status" aria-live="polite" aria-atomic="true"` 节点，仅在两个时点更新文字：揭示开始时播报一次「60 秒后自动隐藏」，进入 ≤10 秒时再播报一次（如「10 秒后自动隐藏」）。**不得把逐秒变化的秒数放进 live 区域**，避免每秒打断读屏。
- 退役网格下方旧 `leaveNotice` 小字，避免同一信息重复且被滚动淹没；`leaveNotice` 键可由上述两行模板替代。

### 4.3 单词网格：响应式列数 + 防误读

| 词数 | 宽度 | 列数 | 行数 | 词字号 | 说明 |
|---|---|---|---|---|---|
| 12 | ≥390px | 3 | 4 | 15px | 390 下每卡约 115px，8 字母词不换行 |
| 12 | <390px（375/360/320） | 2 | 6 | 15px | 320 下每卡约 145px；页边距 12px |
| 24 | ≥390px | 3 | 8 | 14.5px | 390 下 8 行 + 固定底部操作约 751px < 812px；硬验收不拆词/不截断/不水平溢出 |
| 24 | 360–389px | 3 | 8 | 14.5px | 余量很窄（360 卡片约 108px）；允许内容区滚动，警示/倒计时/按钮固定；硬验收贴边/溢出时按预留降为两栏（见下） |
| 24 | <360px（320） | 2 | 12 | 15px | 内容区滚动，允许；硬验收不拆词/不截断/不水平溢出 |
| 24 | ≥600px（平板/桌面） | 4 | 6 | 15px | 仅大屏启用四栏 |

- **24 词窄屏硬验收与预留**：320 / 360 / 375 / 390 宽度下均必须**不拆词、不截断、不水平溢出**。360–389px 三栏 14.5px 的余量很窄（360 下每卡约 108px）；若实测出现贴边或溢出，按本预留把 24 词 `<375px` 改为两栏 12 行（允许中间网格滚动，保持 14.5px 等可读字号；**不得为塞进三栏把字号压到不可读**）。≥375px 保持三栏，≥600px 才四栏。
- **取消移动端 `.wide` 四栏**；只有 ≥600px 才允许四栏，避免 24 词在手机被压成 80px 卡片。
- 单词卡：默认字号下 `height: 42px`（等价 `min-height: 42px` + 固定行高）、圆角 12px、边框 1px `--line`、背景 `--surface`；内边距 `0 8px`、列间距 6px。非交互元素，无按压态/阴影/悬停态，避免被误认为按钮。极端字体缩放导致允许换行时卡片必须 `height: auto` / 随内容增高，不得被固定 42px 裁切内容。
- 编号：两位补零 `01–24`，10px 等宽、右对齐、次级色；编号与单词固定 5px 间距；不用 `list-style` 再叠加重复序号。读屏语义用 `li` 可访问名称「第 X 个词：word」并隐藏视觉编号，避免重复播报（实现时按现有列表结构补 `aria-label`/`aria-hidden`）。
- 单词：保持 BIP39 原文小写，**不做 `text-transform`、不自动更正、不拆词换行**；`ui-monospace` 等宽、`font-weight:600`、`letter-spacing:0.005em`、`font-variant-numeric: tabular-nums`、`font-feature-settings: "zero" 1`（支持斜线零的字体优先），高对比 `--text`。
- 极端缩放/长词兜底：仅当用户放大字体仍放不下时允许卡片内换行，但必须保持 `overflow-wrap:anywhere` 作为最后兜底并保证卡片自适应高度；默认字号下不得出现换行。
- 复制逻辑不变：`mnemonicClipboardText` 仍只输出空格分隔单词、不含编号；不在本轮新增长按选择/手抄模式。

### 4.4 复制、完成与反馈层级

- **复制 = 主按钮**：实心 `--signal`、`--signal-ink` 文字，48px 高、圆角 14px，左侧复制图标 + 既有 `copy` 文案「复制 / Copy」。推荐复制是为了避免手抄错词。
- **完成并清除 = 次按钮**：透明底 + `--line-strong` 描边、`--text` 文字，46px 高，置于复制下方；`exportSecret.done` 建议由「完成 / Done」改为「完成并清除 / Done & clear」，明确离开即清除（行为不变，仍调用 `finish()`）。
- **提示槽位**：按钮上方固定 28px 高的 `.toast-slot`，出现/消失不顶动按钮。成功：信号色浅底 + 勾选图标 + `copiedWarning`「已复制。不要粘贴到聊天、邮件或笔记。」，`role="status"`；失败：危险色 + `copyFailed`「复制失败，请再试一次。」，`role="alert"`。现有 2.5 秒 toast 时长不变。
- **辅助说明（紧邻按钮、始终可见，2026-12-25 生效）**：置于操作区按钮正下方（`.action-dock` 内，非滚动网格区，不依赖 toast、不只出现在复制成功后），10.5px/1.5 行高。仅保留恢复短语分支，显示 `copyHintMnemonic`「仅复制单词，不含编号；不要粘贴到聊天、邮件或笔记。」；私钥分支已彻底删除，`manualCopyHint` 与 `noPasteHint` 随之退役。
- **复制仅显式点击**：揭示页面时不自动复制，也不因复制成功而重置/延长 60 秒倒计时。
- **「立即清除」的准确含义与 `finish()` 顺序（2026-12-22 生效）**：
  - **显式退出**（返回 / 完成并清除 / Esc）：`finishExplicit` → `finish(true)`：同步 `setSecret(null)` / `setWords(null)` / `setPassword("")`，调用 `exportClipboardCleanup.clearNow(core)`（fire-and-forget 立即 best-effort 清理当前 pending 标记），调用 `core.vaultSecretPreviewEnd?.()`（不 await、失败只做脱敏 `console.warn`），再 `onClose()`。**不得 `await` 剪贴板清理后再 `vaultSecretPreviewEnd` / `onClose`**。
  - **敏感退出**（`app-locked`、App state 非 active、`visibilitychange hidden`、60 秒自动隐藏归零、unmount）：`finishSensitive` → `finish(false)`：同样同步清空页面 `secret` / `words` / `password`、清定时器、调用 `vaultSecretPreviewEnd?.()`、`onClose()`；**不清剪贴板**，由模块级 `exportClipboardCleanup` 保留 pending 标记与 60 秒 wall-clock deadline（`exportSecret.ts` `createExportClipboardCleanupManager`），即使导出页已 unmount 仍存活。管理器只保存 `{ client, mark, deadline }` 不透明标记与截止时间，**不保存助记词明文**；仅可信标记（非 null / 非空 / 非 `"0"`）才调度，清理时只调用 `clipboardClearIfUnchanged(mark)` / `clearMarkedClipboard`，剪贴板已被其他内容替换或被拒绝则不动剪贴板。
  - **后台/隐藏暂停与恢复**：`KeelApp.tsx` 在 `appActiveState && pageVisible` 时调用 `exportClipboardCleanup.resume()`，否则 `suspend()`。`suspend()` 取消计时器但保留 pending；`resume()` 若 `now() >= deadline` 立即 flush 清理，否则按剩余 `deadline - now()` 重武装；新复制成功会替换旧标记与 deadline（旧计时取消），不重置/延长 60 秒隐藏倒计时。
  - **复制与退出的竞态**：复制成功写剪贴板后读取标记；若此时页面已退出，显式退出立即 `clearMarkedClipboard(core, mark)`，敏感退出则 `noteCopied(core, mark, copiedAt)` 交给模块管理器按 60 秒 deadline 清理。
  - 切后台/锁屏触发的 `finish(false)` 是 UI 显式 end；内核不会因后台自动清 export preview bit，`FLAG_SECURE` 在预览期间保持。
  > 历史口径（2026-12-21，已被 2026-12-22 覆盖）：所有退出路径统一调用 `finish()` 并 fire-and-forget `clearMarkedClipboard`，即离开/锁屏/切后台立即尝试清剪贴板；剪贴板清理只称 best-effort。
- **不承诺未保证的清理**：因清理依赖可信标记且只在剪贴板仍等于该标记时执行，页面不写「剪贴板已自动清除」之类承诺；仅保留现有「不要粘贴到聊天、邮件或笔记。」。**敏感退出后剪贴板可能保留至 60 秒 deadline 或后台暂停期间**，文案不得暗示离开瞬间已清剪贴板。
- 底部操作区保持 `flex:none`、顶部 1px 分隔线；`padding-bottom: calc(12px + env(safe-area-inset-bottom))`，适配 Home Indicator / Android 手势条；短屏时仅 `.export-body` 滚动。

### 4.5 私钥分支（共页兼容；2026-12-25 已彻底删除，仅作历史）

- **2026-12-25 用户确认：导出钱包私钥功能与 `ExportSecretPage` 私钥分支整体删除**——入口、`.export-key`、`manualCopyHint`、`noPasteHint`、`account.exportWalletKey`、`exportSecret.passwordWalletKey`、命令 `vault_export_wallet_key` / `VaultExportWalletKeyResponse`、内核 `export_wallet_key` 与仅导出使用的 `wallet_key` / `WALLET_PATH`、双端壳与验收脚本均移除，不保留隐藏入口或死代码。
- 历史（2026-12-21～2026-12-24）：曾计划导出钱包私钥与恢复短语共用警示条、倒计时条、操作按钮层级与 toast 槽位，正文为可滚动等宽私钥块与 `manualCopyHint`；该口径已废止，不作为当前实现或验收依据。

## 5. 状态与交互规则（行为均沿用现有逻辑）

| 场景 | 界面表现 | 逻辑/安全不变量 |
|---|---|---|
| 刚揭示恢复短语 | 显示完整 60 秒倒计时条（如「60 秒后自动隐藏」）、警示条、网格、复制主按钮、完成并清除次按钮；toast 槽位留空；按钮下方紧邻显示辅助说明 | 既有 60 秒定时器立即启动；**不自动复制**；单独 polite live 节点仅在此时播报一次开始提示；`FLAG_SECURE`/预览 reason 保持 |
| 倒计时进行中 | 每秒更新秒数与 3px 进度条；`role="timer"` 视觉容器不逐秒播报；复制/返回/Done 均不重置计时 | 显示用 interval 可基于 reveal 时间戳与既有 deadline 计算并纳入 `finish()`/unmount 清理；自动关闭仍由现有 `setTimeout(EXPORT_AUTO_HIDE_MS)` 唯一驱动；不新增第二个隐藏自动关闭定时器；不新增暂停/延长 |
| 剩余 ≤10 秒 | 倒计时条切换 warn 颜色，文案精确剩余秒数 | 不闪烁、不弹窗、不自动滚动；进入 ≤10 秒时单独 polite live 节点再播报一次，之后不再逐秒播报 |
| 剩余归零（2026-12-22 生效） | 页面关闭回到账号页，无「已隐藏」页 | `finishSensitive` 同步清空页面明文 + `vaultSecretPreviewEnd` + `onClose()`；**不立即清剪贴板**，pending 标记由模块管理器按 60 秒 deadline 在恢复 active+visible 时清理（不可信标记不调度） |
| 点复制成功（2026-12-22 生效） | 仅在显式点击「复制」后：固定槽位显示勾选 + 已复制警示，2.5 秒后消失；按钮不位移 | 剪贴板只写空格分隔单词（无 01–12）；`noteCopied` 替换旧标记与 60 秒 deadline，`clipboardClearIfUnchanged` best-effort 清理；新复制不重置/延长倒计时；若页面已退出按显式/敏感路径处理竞态 |
| 复制失败 | 槽位显示危险色 `copyFailed`（`role="alert"`），不阻断继续查看/离开 | 不谎报已复制；剪贴板逻辑与 fallback 不变 |
| 点返回 / 完成并清除 / Esc（2026-12-22 生效） | 立即关闭并清除，无二次确认弹窗 | `finishExplicit` → `finish(true)`：同步清空页面明文 + `exportClipboardCleanup.clearNow(core)`（fire-and-forget 立即 best-effort 清标记剪贴板）+ `vaultSecretPreviewEnd` + `onClose()`；不 await 剪贴板 |
| App 锁屏 / 切后台 / 页面 hidden（2026-12-22 生效） | 立即关闭并清除页面明文；剪贴板按 60 秒口径后台暂停/前台恢复 | 沿用 `app-locked`/`subscribeAppState`/`visibilitychange` 监听走 `finishSensitive`，无隐藏倒计时暂停；剪贴板由模块管理器 `suspend`（保持 pending + deadline），`KeelApp` 在 active+visible 时 `resume`（过期立即清，否则剩余时间重武装）；内核不因后台自动清 export preview bit，`FLAG_SECURE` 保持 |
| 24 词 | 手机基线三栏 8 行（14.5px，≥375px），短屏中间网格可滚动；警示/标题/倒计时/按钮固定；实测贴边时 `<375px` 可降为两栏 | 硬验收 320/360/375/390 均不拆词、不截断、不水平溢出；不压字号；不出现四栏挤压 |
| 320 / 360 / 375 / 390 窄屏 | 12 词按断点两栏/三栏；24 词按硬验收与预留；倒计时副文案自然换行 | 所有宽度无拆词/截断/水平滚动；按钮热区 ≥44pt/48dp；底部安全区保留 |
| Account 页 DANGER ZONE 入口（2026-12-25 生效） | 分组顺序固定：导出恢复短语（上）→ 退出登录（中）→ 删除账号（最后，danger 红）；导出恢复短语为正常 `.settings-row`（非红），右侧 `Requires password` / `需要密码` + chevron；未登录（`loggedIn=false`）不渲染退出登录行，显示导出恢复短语（`onExport` 存在时）→ 删除账号 | 点击 → 现有密码验证 → `vault_secret_preview_begin/end` + `FLAG_SECURE` 预览 → 恢复短语倒计时页；EXPORT 分组、导出钱包私钥及其分支/样式/文案键/命令全部删除（不保留隐藏入口或死代码） |

## 6. 无障碍

- 警示条 `role="alert"` 只在揭示时播报一次；成功 toast `role="status"`、失败 toast `role="alert"`。
- 倒计时：视觉容器用 `role="timer"`（隐式 `aria-live="off"`，不随秒数变化播报）；另设视觉隐藏的 `role="status" aria-live="polite" aria-atomic="true"` 节点，仅在揭示开始播报一次（「60 秒后自动隐藏」）与进入 ≤10 秒时播报一次（如「10 秒后自动隐藏」），**不放逐秒数字**，避免逐秒打断读屏。
- 单词列表保持有序列表语义；每项可访问名称包含编号与单词；装饰性图标 `aria-hidden="true"`；返回按钮 `aria-label="返回并清除"`。
- 触控热区：返回 44×44、复制 48px 高、完成并清除 46px 高；按钮间距 ≥7px；不依赖颜色单独表达状态（倒计时同时有秒数文案，警示同时有图标+文字）。
- 焦点沿用 `useDialogFocus` 焦点陷阱；键盘顺序：返回 → 复制 → 完成并清除；Esc 仍走 `finishExplicit()` / `finish(true)`（显式退出）。
- 对比度：警示标题 `--danger-ink`、正文 `--text`；编号虽为次级色但仅辅助序号，单词正文使用 `--text` 高对比；浅深色均达标。
- `prefers-reduced-motion`：进度条仅宽度变化，不新增动画；无闪烁。

## 7. 建议文案键（zh-Hans / en）

| 键 | 类型 | 简体中文 | English |
|---|---|---|---|
| `exportSecret.warningBar` | 保留 | 不要截图，不要发给任何人。 | Don’t screenshot. Don’t send this to anyone. |
| `exportSecret.warningRisk` | 新增 | 任何人拿到这些内容，都能控制你的身份和钱包。 | Anyone with this can control your identity and wallet. |
| `exportSecret.autoHideIn` | 新增 | {{seconds}} 秒后自动隐藏 | Hides in {{seconds}}s |
| `exportSecret.autoHideImmediate` | 修改（2026-12-22 文案澄清） | 返回、离开、锁屏或切到后台会立即清除本页内容 | Going back, leaving, locking, or switching apps clears this page immediately |
| `exportSecret.copyHintMnemonic` | 新增 | 仅复制单词，不含编号；不要粘贴到聊天、邮件或笔记。 | Copies words only, without numbers. Don’t paste into chats, email, or notes. |
| `exportSecret.noPasteHint` | 退役（2026-12-25 删私钥分支） | — | — |
| `exportSecret.done` | 修改 | 完成并清除 | Done & clear |
| `exportSecret.backAndClear` | 新增（无障碍名） | 返回并清除 | Back and clear |
| `exportSecret.leaveNotice` | 替换/退役 | （由倒计时条两行替代） | (Replaced by the two timer-strip lines) |
| `exportSecret.copiedWarning` | 保留 | 已复制。不要粘贴到聊天、邮件或笔记。 | Copied. Don’t paste into chats, email, or notes. |
| `exportSecret.copyFailed` | 保留 | 复制失败，请再试一次。 | Couldn’t copy. Use Copy again. |

说明（2026-12-22）：`autoHideImmediate` 的澄清文案明确「本页内容」，不暗示锁屏/切后台时剪贴板已清；`i18n.ts` 两条值已同步为该澄清文案（2026-12-22 串行窗口落稿），`exportSecret.test.ts` 对应断言同步更新。

现有 `copy`「复制 / Copy」、`exportMnemonic`「导出恢复短语 / Export recovery phrase」、intro/password 阶段文案均保留不变；恢复短语按钮下方显示 `copyHintMnemonic` 全句。`manualCopyHint` 与 `noPasteHint` 随钱包私钥分支删除（2026-12-25 退役，不保留死键）；`account.exportTitle`、`account.exportWalletKey`、`exportSecret.passwordWalletKey` 同批删除。

## 8. 实现交接（总架构师只读复核 PASS；代码改动的唯一范围与钉死要求）

- **改动范围（仅共享 UI）**：`packages/ui/src/ExportSecretPage.tsx`（revealed 标记结构、倒计时显示状态、toast 槽位与 role、按钮顺序/图标、可访问名与列表语义、显式/敏感退出分流 `finishExplicit`/`finishSensitive`）、`packages/ui/src/exportSecret.ts`（新增模块级 `exportClipboardCleanup` / `createExportClipboardCleanupManager`，承载标记、60 秒 deadline、suspend/resume/clearNow；常量值与剪贴板写入内容不变）、`packages/ui/src/KeelApp.tsx`（`appActiveState && pageVisible` 时 `resume()`，否则 `suspend()`）、`packages/ui/src/styles.css`（安全区、警示条两行、倒计时条、响应式单词网格、操作区与 toast 槽、浅深色/减弱动态）、`packages/ui/src/i18n.ts`（§7 中英键，含新增 `autoHideImmediate` 澄清文案；`noPasteHint` 与 `manualCopyHint` 已于 2026-12-25 随私钥分支删除）。不新增 IPC/服务端/原生逻辑。
- **排期与单一实现者（2026-12-22 更新）**：上述共享 UI 文件（`ExportSecretPage.tsx`/`exportSecret.ts`/`KeelApp.tsx`/`styles.css`/`i18n.ts`）由单一共享 UI 实现者串行落地，不并行写 `i18n.ts`/`styles.css`；`i18n.ts` 中 `autoHideImmediate` 文案澄清待在主 PM 串行窗口更新。
- **总架构师复核钉死要求（实现与验收硬约束）**：
  1. **复制只走显式点击**：复制主按钮仅用户显式点击才写入剪贴板，揭示时不自动复制、不重置/延长计时。「仅复制单词，不含编号；不要粘贴到聊天、邮件或笔记。」（`copyHintMnemonic`）紧邻按钮且始终可见；`manualCopyHint` 与 `noPasteHint` 已随私钥分支删除（2026-12-25），当前仅保留此单分支提示。不得出现「剪贴板已自动清除」等未保证承诺。
  2. **「立即清除」口径与 `finish()` 顺序（2026-12-22 Bug 2 覆盖生效）**：显式退出（返回/完成并清除/Esc）走 `finish(true)` → 同步清空 `secret`/`words`/`password` + `exportClipboardCleanup.clearNow(core)`（fire-and-forget 立即 best-effort 清理 pending 标记）+ `vaultSecretPreviewEnd`（不阻塞，失败 sanitized warn）+ `onClose()`；敏感退出（锁屏/App 非 active/页面 hidden/60 秒归零/unmount）走 `finish(false)`，同样清页面明文并结束预览但**不立即清剪贴板**，由 `exportClipboardCleanup`（`createExportClipboardCleanupManager`）保留可信标记与 60 秒 wall-clock deadline，`suspend`/`resume` 在后台/隐藏暂停、回到 active+visible 立即 flush 或重武装剩余时间。管理器只保存不透明标记与 deadline，不存明文；只在剪贴板仍等于标记时清理（`clipboardClearIfUnchanged`），不可信/缺失标记不调度；新复制替换旧标记/deadline；不得 `await` 剪贴板清理阻塞 `vaultSecretPreviewEnd` / `onClose`。切后台/锁屏触发的 `finish(false)` 是 UI 显式 end；内核不因后台自动清 export preview bit，`FLAG_SECURE` 在预览期间保持。
  > 历史口径（2026-12-21，已被 2026-12-22 覆盖）：「立即清除」= 页面明文 + `vaultSecretPreviewEnd`，所有退出路径统一 fire-and-forget `clearMarkedClipboard(core, mark)`，离开/锁屏/切后台立即尝试清剪贴板且仅称 best-effort。
  3. **倒计时无障碍与定时器归属**：视觉容器 `role="timer"` 隐式 `aria-live="off"`；若只在开始与 ≤10 秒播报，必须另设单独的 `role="status" aria-live="polite" aria-atomic="true"` 节点，仅在这两个时点更新文字，禁止将逐秒秒数放入 live 区域。倒计时显示用 interval/timeout 必须纳入既有 `finish()` 与 unmount 清理，不新增第二个隐藏自动关闭定时器；自动关闭仍只由现有 `EXPORT_AUTO_HIDE_MS` setTimeout 驱动。
  4. **24 词窄屏硬验收**：320 / 360 / 375 / 390 宽度均必须不拆词、不截断、不水平溢出；360–389px 三栏 14.5px 余量很窄（360 卡片约 108px）。实测贴边/溢出时可按本预留将 24 词 `<375px` 微调为两栏（允许中间滚动），但不得把字号压到不可读。
  5. **极端字体缩放兜底高度自适应**：默认字号下卡片保持 42px；若极端字体缩放/长词放下时允许卡片内换行（`overflow-wrap:anywhere` 最后兜底），卡片高度必须自适应（`height:auto` / `min-height:42px`），不得固定 42px 裁切内容；默认字号下不得换行。
  6. **Android 导出 FLAG_SECURE 独立安全项**：Android 导出强制 preview-begin 前置与 `FLAG_SECURE` 强制检查（内核失败关闭 + 平台可确认结果）是独立安全项，已与 Android PM 对齐；必须保留并纳入同批/同版本排期，不得在本 UI 批中丢失或延后；本 UI 批不改 `exportSecret.ts` 的导出状态机/预览生命周期、IPC、原生 `FLAG_SECURE` 逻辑（Bug 2 仅新增 `exportClipboardCleanup` manager）。
- **倒计时显示实现约束**：基于 reveal 时间戳与现有 60 秒 deadline 计算 `remainingSeconds`（仅 UI 状态）；显示 interval 存入 ref，在 `finish()` 与 unmount cleanup 中即刻 `clearInterval`；不得重置/延长现有 auto-hide `setTimeout`，不得在 `finish()` 之外清预览 reason，不得新增第二个隐藏自动关闭定时器。
- **必测点**：
  - 12 词与 24 词在 **320 / 360 / 375 / 390** 全部宽度下无拆词、无截断、无水平溢出；24 词在 390/360/320 基线为 3/3/2 栏（或按实测预留 `<375px` 两栏）且不触发 4 栏挤压；卡片高度/字号/编号对齐正确，字号未被压到不可读。
  - 揭示时不自动复制；仅显式点击复制写入剪贴板且不重置/延长倒计时；复制成功只写空格分隔单词（无编号），toast 2.5 秒、固定槽位不顶动按钮；复制失败走 `copyFailed` alert；标记剪贴板清理保持 best-effort 行为。
  - 辅助提示紧邻按钮且始终可见：仅恢复短语单分支，显示 `copyHintMnemonic` 全句；`manualCopyHint`/`noPasteHint` 已随私钥分支删除（2026-12-25）；无「剪贴板已自动清除」承诺。
  - 退出与剪贴板清理回归（2026-12-22 口径）：显式退出（返回/Done/Esc）立即 fire-and-forget 清理 pending 标记；敏感退出（归零/锁屏/切后台/页面 hidden/unmount）立即清页面明文并结束预览但不清剪贴板，pending 标记在 60 秒 deadline 前恢复 active+visible 时清理、未到期按剩余时间重武装；后台 suspend 期间不触发清理；不可信/缺失标记不调度清理；剪贴板被其他内容替换时不误清（`clipboardClearIfUnchanged` 返回 false）；新复制替换旧标记/deadline；复制完成与退出竞态两条路径均不泄漏明文；用未 resolve 的清理验证不阻塞 `vaultSecretPreviewEnd` 与 `onClose`；管理器仅保存标记/deadline 不存明文；切后台是 UI 显式 end，内核不自动清 export preview bit，`FLAG_SECURE` 保持。
  - 倒计时从 60 正常递减、≤10 秒 warn 状态、0 秒自动关闭；复制/点击其他按钮不重置；显示 interval 在 `finish()` 与 unmount 都被清理（无泄漏、无卸载后 setState）；`role="timer"` 不逐秒播报，单独 polite live 节点只在开始与进入 ≤10 秒各更新一次。
  - 极端字体缩放兜底：触发卡片内换行时卡片随内容增高（`height:auto`/`min-height:42px`），无 42px 裁切；默认字号下不换行。
  - 状态栏安全区不被红底覆盖；底部按钮不与 Home Indicator/手势条重叠；长英文/中文换行不截断。
  - Android 导出 `FLAG_SECURE` 强制 preview-begin 前置与失败关闭检查作为独立安全项保留在同批/同版本排期并复验，不因本 UI 批遗漏或延后。
  - 浅深色与中英文完整；读屏顺序与播报次数符合 §6；减弱动态下无闪烁；恢复短语单分支布局无回归。
  - 测试夹具只使用合成占位词（如高保真中的字母序占位词）；不使用任何真实助记词/真实截图。
- **本轮不做（2026-12-25 更新）**：不改 `EXPORT_AUTO_HIDE_MS`/`EXPORT_CLIPBOARD_CLEAR_MS` 常量值/预览 reason/FLAG_SECURE；不新增暂停/延长/“我已知晓”勾选/二次确认；不新增长按选择或手抄模式；不改恢复短语内容展示逻辑；私钥分支及导出钱包私钥功能已彻底删除，不再作为当前范围；不操作设备。
  > 历史口径（2026-12-21）：曾计划不改剪贴板清理逻辑；2026-12-22 Bug 2 已按上列新口径实现显式退出立即清理/敏感退出保留 60 秒清理（模块级 manager + suspend/resume）。

## 9. 已确认决策（2026-12-21，主 PM 代表用户拍板）

1. **按钮文案**：「完成」→「完成并清除 / Done & clear」——**通过**。
2. **倒计时呈现**：始终显示精确秒数 + 3px 进度条，≤10 秒切 warn——**通过**。
3. **窄屏断点**：12 词 `<390px` 两栏、`≥390px` 三栏；24 词仅 `≥600px` 四栏；320/360/375/390 不拆词/不截断/不水平溢出为硬验收，实测贴边允许按预留把 24 词 `<375px` 降为两栏（不压字号）——**通过**。
4. **剪贴板说明**：不承诺剪贴板自动清除，文案严格按实际行为——**通过**。
5. **私钥分支**：保持既有等宽可滚动块不重排，共用顶部警示/倒计时/操作层级——**已被 2026-12-25 用户决定覆盖：彻底删除导出钱包私钥与私钥分支**。
6. **不变量**：既有 60 秒自动隐藏、离开/锁屏/切后台立即清除页面明文、复制仅空格分隔单词不含编号、预览生命周期与 `FLAG_SECURE` 保持不变；剪贴板清理按 2026-12-22 口径（显式退出立即清理；敏感退出保留标记至 60 秒 deadline，后台暂停/active+visible 续期清理）。

> 复核结果：总架构师只读复核 **PASS**（2026-12-21），钉死要求（含极端字体缩放高度自适应、Android `FLAG_SECURE` 安全检查同批排期）已写入 §4.2 / §4.3 / §4.4 / §6 / §8；下一步等 union 4409 释放 `i18n.ts` 后由单一共享 UI 实现者按 §8 落地。

---

## 10. 2026-12-22 更新记录（Bug 2 · 剪贴板保留 60 秒）

- 覆盖范围：仅剪贴板清理时序与敏感退出口径（§4.2 / §4.4 / §5 / §8）及配套高保真；倒计时、布局、按钮文案、复制提示、安全门禁、`FLAG_SECURE` 与预览生命周期保持不变。
- 新口径摘要：显式退出（返回 / 完成并清除 / Esc）立即 fire-and-forget best-effort 清理标记剪贴板；敏感退出（锁屏 / App 非 active / 页面 hidden / 60 秒归零 / unmount）立即清页面明文并结束预览、**不清剪贴板**，由 `exportClipboardCleanup` 保留可信标记与 60 秒 wall-clock deadline（`KeelApp` 在 active+visible 时 resume、否则 suspend）；仅剪贴板未变才清理，不存明文，不承诺「剪贴板已自动清除」。
- 历史口径：2026-12-21 版本要求离开/锁屏/切后台立即走 `clearMarkedClipboard` best-effort；该口径已被本节覆盖，历史原文以引用块保留在 §4.2 / §4.4 / §8。

---

## 11. 2026-12-25 更新记录（彻底删除「导出钱包私钥」、入口移入 Account 页 DANGER ZONE）

- 用户确认：彻底删除「导出钱包私钥」；「导出恢复短语」移入 Account 页 `DANGER ZONE` 分组，与退出登录、删除账号同组，顺序固定为导出恢复短语（上）→ 退出登录（中）→ 删除账号（最后，destructive 保留 `.settings-row danger`）。
- 删除范围（不保留隐藏入口或死代码）：Account 页入口、EXPORT 分组、`ExportSecretPage` 钱包私钥分支、i18n `account.exportWalletKey` / `exportSecret.passwordWalletKey` / 钱包分支专用 `exportSecret.manualCopyHint` / `exportSecret.noPasteHint`、`.export-key` 样式、`account.exportTitle`、命令 `vault_export_wallet_key` 与 `VaultExportWalletKeyResponse`、内核 `export_wallet_key` 与仅导出使用的 `keys::wallet_key` / `WALLET_PATH`、双端壳与验收脚本；`comm_key` / 助记词派生 / 已有 vault 解锁不受影响。
- 入口规格：导出恢复短语行为正常 `.settings-row`（非红），右侧保留 `Requires password` / `需要密码` + chevron；未登录（`loggedIn=false`）不渲染退出登录行，DANGER ZONE 显示导出恢复短语（`onExport` 存在时）→ 删除账号。
- 契约基线同步：`CONTRACT_VERSION` 13→14、`COMMANDS` 67→66、UI 事件 14 不变、错误码 24 不变、`VaultExportWalletKeyResponse` 删除；当前未发布，不保留旧命令兼容。
- 安全/流程不变：再次验证密码 → `vault_secret_preview_begin/end` + `FLAG_SECURE` 预览 → 恢复短语倒计时页；`FLAG_SECURE`/预览保护、60 秒自动隐藏、显式/敏感退出与剪贴板 60 秒口径、禁止截图/日志/崩溃报告/错误上报输出助记词/私钥/密码/token、不整句输出助记词、助记词导出功能完整均保留。
- 配套高保真：`export-recovery-phrase-hifi-20261221.html` 新增 Account 页 DANGER ZONE 入口态（已登录/未登录）并删除私钥分支相关活跃文案检索项；其余恢复短语页面状态保持不变。
