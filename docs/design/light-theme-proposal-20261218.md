# 浅色主题设计方案（Draft，2026-12-18）

> 状态：待评审（Steven 设计线 → Vera 设计评审 → 主 PM / 用户确认后进入开发排期）。
> 范围：浅色主题首期（简体中文 + English）。繁体中文/其它语言、RTL 放二期。
> 本稿只做方案，不改代码；`docs/design/ui.md` 待方案获准后按流程同步。

## 1. 背景与现状

- 共享 UI 仅深色：`packages/ui/src/styles.css` `:root` 定义 17 个 token（`--navy/--ice/--signal/--brass/--line/--line-strong/--muted/--muted-2/--card/--card-2/--signal-dim/--brass-dim/--conn-* /--danger`），`color-scheme: dark`。
- 除 token 外，`styles.css` 仍有约 33 行硬编码颜色（遮罩/弹层/扫码/查看器/文档/危险软色等，含 39 个唯一值）；`devMediaAdapter.ts` 另有 5 个仅开发态颜色。组件内联样式基本走 token，仅 `AddressQr.tsx:45` 固定 `fill="var(--navy)"`。
- 语义 token 存在一色多用：`--navy` 既作页面背景又作主按钮文字（25 处），`--ice` 既作正文又作局部背景（47 处），`--signal` 既作填充又作文本/图标/边框（83 处）；另有 `styles.css:3010` 引用了未定义的 `var(--text)`。
- 原生壳固定深色：iOS `project.yml:62` / `Info.plist:42` `UIUserInterfaceStyle: Dark`、`tauri.conf.json:18` `backgroundColor: "#0B1220"`、`LaunchScreen.storyboard:18` navy；Android `values/colors.xml` `keel_navy #0b1220`、`values/themes.xml` 与 `values-night/themes.xml` 均为 `Theme.Material3.Dark.NoActionBar`、`MainActivity.kt:52-53` `SystemBarStyle.dark(Color.TRANSPARENT)`；图标底色 `icons/icon-manifest.json` `#0B1220`（图标保持品牌深色，不随主题）。
- 特殊面：扫码叠层（透明 WebView + 相机预览 + 暗遮罩）、全屏媒体查看器（暗底）、地址二维码（`.qr-frame` 冰色底 + 深色模块）。这三类必须显式固定，不能简单跟随 token 翻转。
- 原型 `prototype/index.html` 自带一份 `:root` 深色 token；`docs/design/ui.md:944/1080` 记录浅色主题未开始。

## 2. 设计目标与原则

1. **品牌延续**：Navy `#0B1220`、Ice `#E9F4F2`、Signal `#5EEAD4`、Brass `#E8B86D` 仍是品牌四色；浅色不是"反色"，而是冰色纸面 + 深海军蓝文字 + Signal 填充 + 深青文字强调。
2. **语义分层**：先建语义 token（背景/表面/文字/边框/强调/警示/危险/遮罩/浮层/输入/文档），再让深色和浅色各自赋值；不把 `--navy` 这类物理色名直接当语义用。
3. **深色零回归**：深色主题的取值、层级、视觉逐像素不变；浅色上线前深色截图对比应为零差异。
4. **可读性优先**：正文/次要文字/可交互文字 ≥ WCAG AA 4.5:1；大号文字与 UI 组件边界 ≥ 3:1；焦点环在浅色底上必须清晰可见。
5. **特殊面固定深色**：扫码（相机预览上）、全屏查看器、二维码保持固定配色；锁屏/首启/登录前/导出等普通页面跟随主题。
6. **设备本地偏好**：主题是设备显示偏好，不进账号/服务端/同步；默认策略见 §4。

## 3. 配色 token 体系

### 3.1 语义 token 与双主题映射

`:root` 保留深色值（默认），`:root[data-theme="light"]` 覆盖浅色值。下表左侧为建议新增的语义 token；深色列严格等于现有取值（或现有 token 的等价映射），浅色列为新值。

| 语义 token | 深色（现状等价） | 浅色（建议） | 用途 |
|---|---|---|---|
| `--bg` | `#0b1220` | `#F4F8F7` | 页面底色（冰色纸面） |
| `--surface` | `rgba(233,244,242,0.055)` | `#FFFFFF` | 卡片/列表项/输入底 |
| `--surface-2` | `rgba(233,244,242,0.095)` | `#E9F1EF` | 次级表面/按压/选中底 |
| `--text` | `#e9f4f2` | `#0B1220` | 正文/标题（同时修复未定义引用） |
| `--text-muted` | `rgba(233,244,242,0.58)` | `#52616B` | 次要文字 |
| `--text-faint` | `rgba(233,244,242,0.4)` | `#5F6E78` | 三级文字/占位/提示 |
| `--line` | `rgba(233,244,242,0.13)` | `rgba(11,18,32,0.12)` | 分隔线/装饰边框 |
| `--line-strong` | `rgba(233,244,242,0.24)` | `rgba(11,18,32,0.24)` | 强调分隔/卡片边 |
| `--border-control` | `var(--line-strong)` | `#7A8791` | 输入框/控件边界（对白底 3.68:1） |
| `--accent` | `#5eead4` | `#5EEAD4` | 品牌填充（主按钮底、选中指示、图标底） |
| `--accent-ink` | `#5eead4` | `#0B6E66` | 浅底上的强调文字/图标/选中描边 |
| `--on-accent` | `#0b1220` | `#0B1220` | 强调填充上的文字（固定海军蓝） |
| `--accent-dim` | `rgba(94,234,212,0.14)` | `#E3F3F0` | 选中行/标签浅底 |
| `--focus-ring` | `#5eead4` | `#0B6E66` | `:focus-visible` 轮廓 |
| `--warn` | `#e8b86d` | `#E8B86D` | 会员/警示填充 |
| `--warn-ink` | `#e8b86d` | `#8A5A0B` | 浅底上的会员/警示文字与图标 |
| `--warn-dim` | `rgba(232,184,109,0.14)` | `#F7EBD6` | 会员/警示浅底 |
| `--danger` / `--danger-ink` | `#f87171` | `#B42318` | 危险文字/图标/错误 |
| `--danger-soft` | `#f4a3a3` | `#B42318` | 危险软文字/弱边框（storage-clear） |
| `--danger-bg` | `rgba(248,113,113,0.12)` | `#FDECEA` | 连接横幅/错误底 |
| `--danger-bg-armed` | `rgba(248,113,113,0.18)` | `#F9DAD6` | 连接横幅加重底 |
| `--danger-border` | `rgba(248,113,113,0.35)` | `rgba(180,35,24,0.35)` | 连接横幅/危险边框 |
| `--scrim` | `rgba(11,18,32,0.72)` | `rgba(11,18,32,0.32)` | 弹层/抽屉遮罩 |
| `--scrim-strong` | `rgba(11,18,32,0.94)` | `rgba(11,18,32,0.55)` | 全屏锁定/导出遮罩 |
| `--sheet-bg` | `#0b1220` | `#FFFFFF` | 底部抽屉/面板底 |
| `--dialog-bg` | `#0b1220` | `#FFFFFF` | 居中对话框/卡片底 |
| `--input-bg` | `rgba(233,244,242,0.055)` | `#FFFFFF` | 输入框底 |
| `--notice-bg` | `rgba(127,127,127,0.14)` | `rgba(11,18,32,0.06)` | demo/提示条底 |
| `--doc-text` | `rgba(233,244,242,0.82)` | `#1F2A33` | 条款/文档正文 |
| `--shadow` | `rgba(0,0,0,0.35)` | `rgba(11,18,32,0.12)` | 浮层阴影 |
| `--qr-fg` | `#0B1220` | `#0B1220`（固定） | 二维码模块 |
| `--qr-bg` | `#E9F4F2` | `#E9F4F2`（固定） | 二维码静区底 |
| `--scan-*`（暗遮罩/冰文字/控件底） | 现状深色 | 同深色（固定） | 扫码叠层，不随主题 |
| `--viewer-bg` / `--viewer-fg` | `rgba(4,10,14,0.94)` / `#e9f4f2` | 同深色（固定） | 全屏媒体查看器，不随主题 |

说明：

- 迁移策略（按阶段，避免误伤深色）：
  - **阶段 A**：只新增语义 token 及浅色覆盖块，**不改**现有 17 个 token 的定义与既有规则；深色渲染逐像素不变，浅色不对外可见。
  - **阶段 B**：逐处把既有规则迁移到语义 token，并拆分一色多用：`--signal`（83 处）+ `--signal-dim`（14 处）→ `--accent`（填充）/ `--accent-ink`（文字、图标、描边）；`--navy`（25 处）→ `--bg`（背景）/ `--on-accent`（强调填充上的文字，固定 `#0B1220`）；`--ice`（47 处）→ `--text`（文字）/ 浅色下局部背景改用 `--surface`/`--surface-2`；`--brass` → `--warn`/`--warn-ink`；`--conn-*` 统一到 `--danger-*`。
  - **禁止在拆分前把 `--navy` 直接别名到 `--bg`**（主按钮等 `color: var(--navy)` 会变成浅色文字，白/浅底不可读）；也不做 `--line: var(--line)` 这类自引用别名。旧 token 只有在全部用法迁移完成且深色截图零回归后，才删除或按安全方向别名（如 `--card: var(--surface)`、`--muted: var(--text-muted)`）。
- 扫码/查看器/二维码在深色下也保持固定 token（不再复用 `--navy`/`--ice`/`--signal`），避免浅色主题把相机叠层文字翻成深色、把二维码翻成浅色。
- 浅色下 `.qr-frame` 保持冰色底、模块固定深海军蓝（不反转二维码，保证扫码识别率）；二维码弹窗表面用 `--dialog-bg`。
- 深色 `--muted-2` 约 3.5:1、`--line` 较低，属现状层级；浅色不沿用低对比做法：`--text-faint` 取 `#5F6E78`（对白底 5.27:1），`--border-control` 取 `#7A8791`（对白底 3.68:1）。
- 图标/启动图底色保持 `#0B1220`（品牌图标，不随主题）。

### 3.2 对比度核对（WCAG 2.x AA）

| 前景 | 背景 | 对比度 | 判定 |
|---|---|---|---|
| `--text #0B1220` | `--bg #F4F8F7` / `--surface #FFFFFF` | 17.49 / 18.72 | AA |
| `--text-muted #52616B` | `--bg` / `--surface` | 5.98 / 6.40 | AA |
| `--text-faint #5F6E78` | `--bg` / `--surface` | 4.92 / 5.27 | AA |
| `--accent-ink #0B6E66` | `--bg` / `--surface` / `--accent-dim #E3F3F0` | 5.71 / 6.11 / 5.34 | AA |
| `--on-accent #0B1220` | `--accent #5EEAD4` / `--warn #E8B86D` | 12.66 / 10.26 | AAA/AA |
| `--warn-ink #8A5A0B` | `--bg` / `--surface` / `--warn-dim #F7EBD6` | 5.53 / 5.92 / 5.02 | AA |
| `--danger #B42318` | `--bg` / `--surface` / `--danger-bg #FDECEA` / `--danger-bg-armed #F9DAD6` | 6.14 / 6.57 / 5.75 / 5.02 | AA |
| `--text-faint #5F6E78` | `--surface-2 #E9F1EF` | 4.59 | AA |
| `--doc-text #1F2A33` | `--bg` | ≥ 12 | AA |
| `--border-control #7A8791` | `--surface` | 3.68 | UI 3:1 |
| `--focus-ring #0B6E66` | `--surface` | 6.11 | UI 3:1 |

深色主题对比度保持现状不变（正文 16.66:1、muted 6.13:1）。`--signal #5EEAD4` 在浅色下只用于填充/品牌图形，不直接作白底文字或焦点环（对白底约 1.4:1），文字/描边统一用 `--accent-ink`。`--warn #E8B86D` 对白底仅 1.82:1，同样只作填充（其上是 `--on-accent` 深海军蓝文字）；会员点、描边、图标、文字等 UI 指示在浅色下必须用 `--warn-ink`。

### 3.3 硬编码色收敛清单

`styles.css` 约 33 行硬编码收敛为 token（阶段 B）：

- 遮罩/弹层：`dialog-wrap`、`sheet-wrap`、`lock-block`、`export-screen`、`network` 等 `rgba(11,18,32,0.72/0.76/0.94)` → `--scrim`/`--scrim-strong`；`.sheet`/`.dialog` 的 `var(--navy)` 底 → `--sheet-bg`/`--dialog-bg`。
- 扫码：`.scan-*` 内 `rgba(5,8,15,…)`、`rgba(233,244,242,0.18/0.72)`、`rgba(94,234,212,0.42)` 等 → 固定 `--scan-*` token（深色值不变）。
- 查看器：`.viewer`/`.viewer-notice` 的 `rgba(4,10,14,0.94)`、`rgba(10,22,30,0.94)` → 固定 `--viewer-bg`/`--viewer-notice-bg`，文字固定 `--viewer-fg`（顺带修复 `var(--text)` 未定义）。
- 危险软色：`.storage-clear` `#f4a3a3`/`rgba(244,163,163,0.45)` → `--danger-soft`/`--danger-border`。
- 文档/提示：`.doc-body` `rgba(233,244,242,0.82)` → `--doc-text`；`.demo-notice` `rgba(127,127,127,0.14)` → `--notice-bg`。
- 其他零散：`rgba(233,244,242,0.12)`、`rgba(0,0,0,0.35)`、`rgba(94,234,212,0.28/0.42)`、`rgba(248,113,113,0.5/0.1)` 等分别归入 `--surface-2`/`--shadow`/`--accent-ink` 描边/`--danger-border`/`--danger-bg`。
- `AddressQr.tsx` `fill="var(--navy)"` → `fill="var(--qr-fg)"`；`.qr-frame` 背景 → `var(--qr-bg)`。
- `devMediaAdapter.ts` 仅开发态示例图，可保留或后续收敛，不进用户界面。

## 4. 主题切换与默认策略

### 4.1 推荐：跟随系统 + 设置内覆盖

- 偏好三态：`System`（默认）/ `Light` / `Dark`，持久化在设备本地 `localStorage` 键 `keel.theme.v1`（值 `"system" | "light" | "dark"`）；不写账号、不上服务端、不跨设备同步。
- 生效方式：JS 解析偏好——`system` 时读 `matchMedia("(prefers-color-scheme: light)")`，把最终有效主题写到 `<html data-theme="light|dark">`（CSS 只需 `:root` 深色默认 + `:root[data-theme="light"]` 浅色覆盖），同时 CSS `color-scheme` 跟随有效主题（`light`/`dark`），使输入控件、滚动条、原生键盘/菜单外观一致。`system` 模式下监听 `matchMedia` `change`，系统切换即时更新；手动 `light`/`dark` 时忽略系统变化。
- 入口：**设置 → 通用 → 外观**（新子页，三选一单选列表：跟随系统 / 浅色 / 深色），与现有设置子页模式一致；文案 en/zh 同步（Appearance / System / Light / Dark；外观 / 跟随系统 / 浅色 / 深色）。切换即时生效、无需重启。
- 首屏防闪烁：除启动时同步写 `data-theme`（CSP `script-src 'self'` 不允许内联脚本，可用自托管极小启动脚本或入口模块在 React 挂载前执行）外，CSS 本身提供兜底：`@media (prefers-color-scheme: light) { :root:not([data-theme]) { …浅色 token 覆盖 + color-scheme: light… } }`，这样即使脚本尚未执行，浅色系统用户也不会先闪一帧深色；`theme.test.ts` 断言该媒体块与 `:root[data-theme="light"]` 的浅色值一致。
- 锁屏、首启、登录前界面、导出页等共享同一 `data-theme`，不单独分叉；只有扫码叠层与全屏媒体查看器固定深色（§3.1）。

### 4.2 默认策略的影响与备选

- 推荐默认 `System`：与"语言跟随系统"一致、浅色/深色用户都得到匹配、无需配置。**影响**：现网强制深色的用户在系统为浅色时升级后会首次看到浅色界面（品牌观感变化）；需要产品明确接受。
- 备选默认 `Dark`：升级观感完全不变，用户需手动到设置开启浅色；缺点是新用户大多停留在深色，浅色主题价值发挥有限。
- 请在 §7 拍板；若选 `System`，建议在发版说明写明"外观跟随系统，可在设置 → 通用 → 外观更改"。

### 4.3 持久化与清理

- 主题为设备本地偏好，**登出 / 删除账号 / 清理缓存不重置**为佳；但现有 D39 在 NextLogin/登出/清理缓存/账号擦除时清理 WebKit 数据（`036de67`），会清掉 `localStorage`。
  - 阶段 A（纯 UI）：接受清理后回到默认（`System`）；在方案与验收口径写明。
  - 若产品要求跨登出/清缓存保留：阶段 C 在原生壳增加本地偏好镜像（如 `PlatformAdapter.setThemePreference?` / 原生读取），但涉及契约与双端壳，默认不做，待拍板。

### 4.4 原生壳与启动

- **iOS**：`project.yml:62` / `Info.plist:42` 的 `UIUserInterfaceStyle: Dark` 改为不强制（Automatic），`tauri.conf.json:18` `backgroundColor` 与 `LaunchScreen.storyboard:18` 改为动态颜色（Any 浅 `#F4F8F7` / Dark 深 `#0B1220`）或运行时按有效主题更新窗口背景。**仅改 Automatic 不够**：状态栏/导航栏图标与窗口背景必须随**有效主题**同步——浅色主题下应为深色状态栏图标；进入固定深色的扫码叠层/全屏查看器时须切回浅色图标（否则深图标在暗底不可见），退出后恢复。扫码期间 `scanner/ios.rs` 透明/恢复逻辑不变，但需与状态栏样式切换协调。
- **Android**：`values/colors.xml` 的 `keel_navy` 拆为 `keel_background`（light `#F4F8F7` / night `#0B1220`）与品牌常量；`values/themes.xml` 与 `values-night/themes.xml` 从固定 `Theme.Material3.Dark.NoActionBar` 改为 DayNight（或按主题选择）；`MainActivity.kt:52-53` `SystemBarStyle.dark(Color.TRANSPARENT)` 需按**有效主题**切换 `SystemBarStyle.light/dark`，并在进入/退出固定深色扫码叠层与查看器时同步状态栏/导航栏图标与窗口背景（仅改 DayNight 会让浅色下扫码出现深色图标）。`KeelScanner.kt` 扫码背景固定深色/透明不变。
- **运行时同步**：阶段 C 需新增最小的平台通道（例如 `PlatformAdapter.setSystemBars?({ dark: boolean })` 或 `setTheme?`）供 UI 在主题切换、进入/退出扫码与查看器时通知壳；涉及 `packages/contracts/src/platform.ts` 扩展，单列评审与双端实现，不与阶段 A/B 混写。若评估后可由壳直接读取偏好/监听根属性，也需在 C 阶段明确并测试。
- **手动覆盖与冷启动**：系统外观与手动偏好不一致时，启动屏/首帧可能短暂显示系统外观；阶段 C 需决定是否把偏好镜像到原生层（推荐：先接受冷启动短暂跟随系统，WebView 首帧后切换；若验收要求零闪烁再评估原生镜像）。
- 图标/启动图品牌底色 `#0B1220` 保持；状态栏/导航栏仅图标与背景随主题。

## 5. 范围与落点

### 5.1 共享 UI（`packages/ui`）

- `src/styles.css`：`:root` 语义 token + `:root[data-theme="light"]` 覆盖；收敛 33 处硬编码；拆分 `--signal`/`--navy`/`--ice` 一色多用；修复 `var(--text)`；扫码/查看器/二维码固定 token；`color-scheme` 双主题。
- `src/theme.ts`（新）：`ThemePreference`、`resolveTheme`、存储读写、`applyTheme`、`systemTheme` 监听；`src/main.tsx`（或启动脚本）初始化。
- `src/settingsSections.ts` / `SettingsScreen.tsx` / 设置外观子页：新增"外观"入口与三态单选、i18n（`src/i18n.ts`）。
- `src/AddressQr.tsx`：`fill="var(--qr-fg)"`。
- 测试：`test/theme.test.ts`（解析/持久化/系统监听/无效值回退/清理回退）、`test/contrast.test.ts`（解析 token 计算对比度）、`test/settingsIa.test.ts`（外观入口/三态）、`test/scan.test.ts`（扫码固定 token 不随浅色翻转）、`test/outbox` 等既有断言不回归；`layoutRedesign` 等静态样式断言同步。
- 原型 `prototype/index.html`：同步浅色 token 与一个预览切换（如 `?theme=light` 或 `data-theme`），仅供设计对照，不进应用包。

### 5.2 原生壳

- iOS（territory / iOS 线）：`client/ios/src-tauri/tauri.conf.json`、`gen/apple/project.yml`、`Info.plist`、`LaunchScreen.storyboard`、状态栏/窗口背景。
- Android（Android 线）：`client/android/src-tauri/gen/android/app/src/main/res/values/colors.xml`、`values/themes.xml`、`values-night/themes.xml`、`MainActivity.kt` 系统栏样式；`KeelScanner.kt` 不改（固定深色）。
- 若需运行时通知原生切换，涉及 `packages/contracts/src/platform.ts` 扩展（阶段 C 另报，不与阶段 A/B 混写）。

### 5.3 文档

- 方案获准后同步 `docs/design/ui.md`（颜色 token、主题策略、浅色范围、验收口径；更新 944/1080 的 backlog 状态）；原型与设计评审记录。

### 5.4 写域与并行避让

- 阶段 A/B 写域仅 `packages/ui/**`（`styles.css` 是共享热点，同一时刻只允许一个写入者；避免与正在进行的其它 UI 批同时改 `styles.css`）。原型 `prototype/index.html` 单独文件。
- 阶段 C 双端壳由各平台 PM 各自写域（iOS 壳/Android 壳互不重叠）；`packages/contracts` 如确需扩展单列评审。
- 不涉及：服务端、账号、加密、协议、RTL、繁体/其它语言、会话壁纸。

## 6. 分期建议与估时

按 CLAUDE.md 任务粒度（一个任务一个写入范围、不超过一天）拆分：

| 阶段 | 内容 | 写域 | 估时 | 评审/门禁 |
|---|---|---|---|---|
| A：主题内核 | 语义 token 层 + 浅色值（含 `@media (prefers-color-scheme: light)` 兜底块）+ `theme.ts` 解析/持久化/系统监听 + 设置外观入口（先隐藏或灰度到阶段 B 通过）+ i18n + 对比度/主题单测；深色零变化 | `packages/ui`（styles.css、theme.ts、settings、i18n、测试） | 1 人日（0.5–1.5） | `npm test -w @keel/ui`、typecheck、diff check；Vera（设计/交互）+ bob（代码）；深色截图零回归 |
| B1a：核心页迁移（一） | 拆分 `--signal`/`--navy`/`--ice` 一色多用；聊天气泡/会话列表/输入区/附件面板/菜单/网络提示等核心页浅色 | `packages/ui`（styles.css 及组件、测试） | 1–1.5 人日 | 同上 + 两主题截图对比 |
| B1b：核心页迁移（二） | 设置各页/首启/锁屏/登录前/会员/对话框/抽屉/导出等剩余核心页；硬编码色收敛 | `packages/ui`（styles.css 及组件、测试） | 1–1.5 人日 | 同上 + 视觉截图对比 |
| B2a：特殊面 | 扫码固定深色 token、全屏查看器、二维码 `--qr-fg/bg`、文档、demo notice、危险软色、`var(--text)` 修复；静态检查（token 外无硬编码色 allowlist） | `packages/ui` | 1–1.5 人日 | Vera + bob + Rhea（扫码/查看器 iOS 风险）；两主题截图 |
| B2b：原型与视觉收尾 | 同步 `prototype/index.html` 浅色 token/预览；两主题关键页截图对比、对比度与深色回归收尾 | `prototype/index.html` + 测试 | 0.5–1 人日 | Vera 复核；深色零回归 |
| C1：iOS 壳 | `UIUserInterfaceStyle`、启动屏/窗口背景动态色、状态栏图标随有效主题及扫码/查看器切换、运行时同步通道 | `client/ios/**`（+ 契约若需） | 1–2 人日 | iOS PM / Rhea + 模拟器/真机截图 |
| C2：Android 壳 | `values`/`values-night` 主题、`keel_background`、`SystemBarStyle` 随有效主题及扫码/查看器切换、启动窗口、扫码不变 | `client/android/**`（+ 契约若需） | 1–2 人日 | Android PM / bob + 模拟器/真机截图 |
| D：验收 | 两主题对比度、系统切换即时生效、重启持久化、锁屏/首启/登录前/扫码/查看器/二维码、登出/清缓存回退口径、深色回归 | 验收清单 | 0.5–1 人日 | 平台 PM 自动执行；主 PM 汇总 |

总计约 8–12 人日开发（含阶段间评审/返修余量可对齐 backlog 的 10–16 人日）；B1a/B1b/B2a 依 `styles.css` 写域顺序串行，C1/C2 与 B2 文件不重叠可并行。若估时仍偏紧，优先把 B1b 再拆两小批。

**验收口径（建议）**：
- 浅色：`--text`/`--text-muted`/`--text-faint`/`--accent-ink`/`--warn-ink`/`--danger`/`--doc-text` 在对应底色 ≥ 4.5:1；`--border-control`/`--focus-ring` ≥ 3:1（自动化 `contrast.test.ts` 断言）。
- 深色：`styles.css` 深色截图（关键 10 页）对比零差异；既有 1025+ 测试全绿。
- 切换：系统/浅色/深色三态即时生效；重启保留；系统外观变化在 `System` 下即时跟随；无效存储值回退 `System`；登出/清缓存后按拍板口径（默认回退 `System`）。
- 特殊面：浅色下扫码叠层仍为深色遮罩+冰色文字、查看器仍暗底、二维码仍深模块+冰底且可扫；锁屏/首启/登录前/导出跟随主题。

## 7. 需用户 / 主 PM 拍板的产品点（附推荐）

1. **默认策略**：推荐 **跟随系统（System）+ 设置内可改浅色/深色**；备选默认深色（升级观感不变）。请拍板（影响现网浅色系统用户升级后首屏）。
2. **设置入口**：推荐 **设置 → 通用 → 外观**（三态单选子页）；是否需要更显眼入口（如设置首页直接一行切换）？
3. **固定深色面**：推荐 **扫码叠层 + 全屏媒体查看器保持深色**，二维码固定深海军蓝+冰底；其余页面跟随主题。是否同意？
4. **主题跨登出/清缓存**：推荐阶段 A 接受 D39 清理后回到默认（`System`）；若要求保留，阶段 C 做原生镜像（增契约/双端改动）。请确认。
5. **冷启动/手动覆盖**：推荐先接受冷启动短暂跟随系统、WebView 首帧后应用手动偏好（零闪烁若为硬指标再评估原生镜像）。
6. **品牌强调色**：浅色下 `#5EEAD4` 仅作填充/品牌图形，文字/图标/焦点环用深青 `#0B6E66`（保证 AA）；是否接受该品牌派生色？
7. **发版方式**：推荐阶段 A+B+C 全通过后一次对外可见（不在 A 阶段半开放浅色）；是否同意？
8. **原型同步**：推荐阶段 B2b 同步 `prototype/index.html` 浅色 token 预览（仅设计对照）。
9. **原生状态栏/导航栏同步**：推荐允许阶段 C 做最小 `PlatformAdapter` 扩展（如 `setSystemBars?({ dark })`），让浅色主题及进入/退出扫码、全屏查看器（固定深色面）时状态栏/导航栏图标与窗口背景始终可读；单列评审，不混入 A/B 写域。

## 8. 风险与边界

- `styles.css` 近 5000 行、token 一色多用多（`--signal` 83 处等），阶段 B 必须逐处审计，避免把填充误改文字色或反之；深色截图回归是硬门禁。
- 扫码叠层与原生相机背景固定深色，浅色主题不得影响 `html.scanning` 透明契约与 iOS/Android 扫码恢复逻辑。
- D39 WebKit 清理会清 `localStorage`，主题持久化口径需按 §7.4 明确。
- 手动覆盖与系统外观不一致时原生启动屏可能短暂不一致（§7.5）。
- 本方案不含：繁体/其它语言、RTL、会话壁纸、主题跟随账号同步、自定义强调色。
