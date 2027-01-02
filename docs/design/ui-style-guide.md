# Keel UI 风格规范

> 2026-12-24 初版。本文记录**当前已落地**的界面视觉风格：设计 token、排版、尺寸与触控、组件外观、双主题、双端差异，以及修改流程与守卫测试。
>
> 相关文档：[品牌与 Logo](brand.md)（标志资产与使用规则）、[交互设计基线](ui.md)（页面结构、操作流与信息架构）、[操作原型](prototype.md)（页面流转）、[浅色主题方案（历史提案）](light-theme-proposal-20261218.md)、[工程架构](../tech/architecture.md)。
>
> **口径优先级**：视觉数值（颜色、字号、圆角、间距、组件外观）以 `packages/ui/src/styles.css` 与本文为准；交互流程与页面 IA 以 `ui.md` 为准；品牌标志以 `brand.md` 为准。代码与本文不一致时，以代码为准修正本文，或按本文规范改代码并补测试。

---

## 0. 先记住这 8 条

1. **共享优先**：Android 与 iOS 的大部分 UI 都在 `packages/ui` 共用，改共享 UI 默认两端同时生效。确需平台差异时，只使用本文列出的平台入口（`html.keel-platform-android`、`html.keel-native-*-visible`、`platform.kind`），**不要把页面或组件复制成两套**。
2. **只改 token，不写死颜色**：所有主题相关颜色都引用语义 token。`contrast.test.ts` 会拦截 `styles.css` / `membership.css` 规则里的硬编码颜色与 legacy token。
3. **双主题同时成立**：新增或修改颜色必须同时更新三处且完全一致——`styles.css` 的 `:root`（深色）、`:root[data-theme="light"]`（浅色）、`@media (prefers-color-scheme: light)` 的首帧兜底块（`themeBootstrap.test.ts` / `contrast.test.ts` 校验）。
4. **填充与文字分开**：强调填充用 `--accent`（其上文字 `--on-accent` 固定海军蓝）；浅底上的强调文字/图标/描边用 `--accent-ink`。会员用 `--warn`（填充）/ `--warn-ink`（文字）/ `--warn-dim`（浅底，Brass 金色），警告用 `--warning`（填充）/ `--warning-ink`（文字）/ `--warning-dim`（浅底，`#F24554`），危险用 `--danger` / `--danger-ink`。浅色主题下不要把 `#5EEAD4` / `#E8B86D` 直接当文字或描边色。
5. **触控**：iOS / 桌面 ≥44px，Android ≥48dp。视觉尺寸可以更小，命中区用 `::after` 扩大。
6. **固定深色面不随主题翻转**：扫码层 `.scan-*`、查看器 `.viewer*`、地址二维码 `.qr-frame`；系统栏明暗也按 `systemBars.ts` 的 fixed-dark 规则处理（见 §8）。
7. **文案双语**：新增可见文案同时补 `packages/ui/src/i18n.ts` 的 `en` 与 `zh-Hans`，只走语义 key，不拼字符串。
8. **改完验证**：至少跑 `contrast.test.ts`、`lockScreenLayout.test.ts`、`layoutRedesign.test.ts`、`androidTabBar.test.ts`、`themeBootstrap.test.ts`，并在浅色/深色两种主题下目视检查（命令见 §12）。

---

## 1. 代码与资产地图

| 区域 | 路径 | 说明 |
|---|---|---|
| 全局样式 | `packages/ui/src/styles.css` | 全局设计 token 与所有共享页面/组件样式（约 7,100 行），由 `KeelApp.tsx` 引入 |
| 会员样式 | `packages/ui/src/membership.css` | 会员页与 Paywall；只含 `.membership-*` / `.plan-*` 作用域类，由 `MembershipPage.tsx`、`MembershipPaywall.tsx` 引入 |
| 结束页样式 | `packages/ui/src/sessionEnded.css` | 会话结束页 `.ended-*` 作用域类，由 `SessionEndedScreen.tsx` 引入 |
| 共享 UI 组件 | `packages/ui/src/*.tsx` | 页面与组件（`KeelApp.tsx`、`AppTabs.tsx`、`ChatsScreen.tsx`、`ChatScreen.tsx`、`SettingsScreen.tsx`、`LockScreen.tsx`、`Onboarding.tsx`、`MembershipPage.tsx` 等） |
| 图标组件 | `NavIcons.tsx`、`SettingsIcons.tsx`、`ConversationActionIcons.tsx`、`MessageStatusIcon.tsx`、`NewChatIcon.tsx`、各页内联 SVG | 统一内联 SVG，见 §7 |
| 交互辅助 | `packages/ui/src/pasteMenu.ts`、`messageMenu.ts`、`backRouter.ts`、`dialogFocus.ts` | 原生粘贴菜单触发与光标定位（`usePasteMenu` / `caretRectForField`，见 §6.4、§9）、消息长按菜单几何（`placeMessageMenu`，见 §6.7） |
| 主题逻辑 | `packages/ui/src/theme.ts` | `system` / `light` / `dark` 偏好解析，写 `<html data-theme>`，持久化键 `keel.theme.v1` |
| 系统栏同步 | `packages/ui/src/systemBars.ts` | 把当前有效主题与固定暗面层合成为 `{ dark }` 下发给原生壳 |
| 原生导航桥（Web 侧） | `packages/ui/src/nativeChrome.ts` | iOS 原生导航栏 / 原生 tab 的状态推导与动作回放 |
| iOS 壳 | `client/ios/src-tauri/gen/apple/Sources/keel-ios/NativeChromeBridge.mm`、`ThemeBridge.mm`、`Assets.xcassets/LaunchBackground.colorset`；`client/ios/src-tauri/src/theme.rs`、`native_chrome.rs` | 原生导航栏/tab 外观、系统栏、启动首帧背景 |
| Android 壳 | `client/android/src-tauri/gen/android/app/src/main/java/com/huaxia/keel/KeelSystemBars.kt`、`KeelPlatform.kt`、`MainActivity.kt`；`res/values/colors.xml`、`res/values-night/colors.xml`、`values/bools.xml` | 系统栏颜色与图标明暗、WebView 首帧背景、启动 Theme 跟随系统 |
| 品牌资产 | `design/logo/*.svg`（源）、`design/logo/export/`（产物）；iOS `client/ios/src-tauri/icons/ios/`；Android `client/android/src-tauri/gen/android/app/src/main/res/mipmap-*` 与 `client/android/src-tauri/icons/` | 改主标只改 SVG 再导出，规则见 [brand.md](brand.md) |
| 文档 | `docs/design/brand.md`、`ui.md`、`prototype.md`、本文 `ui-style-guide.md`；索引见 `docs/README.md` | 视觉规范单一入口是本文 |

---

## 2. 视觉基调

- **品牌气质**：克制、成熟、私密、可靠。Keel Navy 是稳定底色，Signal Teal 是唯一日常强调色，Brass 只属于会员/高级场景（见 [brand.md](brand.md)）。
- **结构倾向**：一屏一个主任务、层级浅；卡片与列表靠细边框和低对比表面分层，不堆阴影；不做装饰性渐变（锁定页环境光与 Android 玻璃胶囊是明确例外）。
- **信息密度**：正文 17px、行高 1.45（对齐 iOS Body）；辅助文字 12–15px（Caption1 / Footnote / Subheadline）；大标题 28–34px（Title1 / LargeTitle），只在锁定页、会员页、结束页出现。
- **状态表达**：选中/可操作/链接主要靠 `--accent-ink` 与描边；危险操作靠红色 token；禁用态统一降低不透明度并禁止指针事件。
- **双主题等价**：深色与浅色都是正式主题，新组件必须同时在两种主题下可读（WCAG AA）。
- **平台原生感**：iOS 使用原生导航栏与原生 tab（系统玻璃外观）；Android 使用 Web 页头 + 悬浮玻璃胶囊底栏；桌面 ≥900px 使用 220px 左侧栏。

---

## 3. 色彩系统

### 3.1 品牌基础色（与 `brand.md` 一致）

| 名称 | 值 | 用途 |
|---|---|---|
| Keel Navy | `#0B1220` | 主背景（深色）、主图标底色 |
| White | `#FFFFFF` | 主图标白色竖条；浅色主题页面与栏背景 |
| Ice | `#E9F4F2` | 深色背景上的正文/字标；浅色版图标底色 |
| Signal Teal | `#5EEAD4` | 深色背景上的强调色（chevron、主按钮填充） |
| Deep Teal | `#0D9488` | 浅色背景上的**品牌**强调（浅色版 Logo / favicon） |
| Brass | `#E8B86D` | 唯一受限辅助色；仅会员/高级场景，不进入日常界面 |
| Danger Red | `#F87171`（深色）/ `#B42318`（浅色） | 连接错误、危险操作、失败状态 |

> 浅色主题的 UI 强调文字/图标使用 `--accent-ink: #0B6E66`（为满足白底对比度而设，不是品牌 Deep Teal）；品牌浅色版 Logo 仍用 Deep Teal `#0D9488`，两者不要混用。

### 3.2 语义 token 速查（`styles.css` 顶部）

深色值定义在 `:root`（默认），浅色值定义在 `:root[data-theme="light"]`，并在 `@media (prefers-color-scheme: light) { :root[data-appearance="on"]:not([data-theme]) }` 块里逐项复制一份（首帧兜底，不含 `color-scheme`）。

**背景与表面**

| Token | 深色 | 浅色 | 用途 |
|---|---|---|---|
| `--bg` | `#0b1220` | `#FFFFFF` | 页面底色 |
| `--bar-bg` | `#0b1220` | `#FFFFFF` | 页头 / 底部 tab 栏 / 安全区延伸背景 |
| `--surface` | `rgba(233,244,242,0.055)` | `#FFFFFF` | 卡片、列表项、提示条底 |
| `--surface-2` | `rgba(233,244,242,0.095)` | `#E9F1EF` | 次级表面、按压/选中底、对方气泡底 |
| `--tabbar-glass-bg` | `rgba(19,29,44,0.86)` | `rgba(233,241,239,0.92)` | Android 悬浮胶囊底 |
| `--tabbar-glass-border` | `rgba(233,244,242,0.18)` | `rgba(11,18,32,0.12)` | 胶囊边框 |
| `--tabbar-selected-bg` | `rgba(233,244,242,0.16)` | `rgba(11,18,32,0.08)` | 胶囊选中项底 |
| `--input-bg` | `rgba(233,244,242,0.055)` | `#EDEEEF` | 表单输入框/文本域与 composer 胶囊底（无边框填充） |
| `--input-bg-strong` | `rgba(233,244,242,0.095)` | `#EDEEEF` | 昵称编辑等次级输入底 |
| `--notice-bg` | `rgba(127,127,127,0.14)` | `rgba(11,18,32,0.06)` | demo 提示条底 |
| `--confirm-option-bg` | `var(--surface)` | `#F5F5F6` | 首启助记词/确认选项底 |
| `--confirm-option-selected-bg` | `#54EFD1` | `#54EFD1` | 首启确认选项选中底（其上文字 `--on-accent`） |
| `--envelope-bg` | `rgba(233,244,242,0.08)` | `#EAF4F1` | 延迟解密信封卡底 |
| `--envelope-bg-pressed` | `rgba(233,244,242,0.13)` | `#E0EEEA` | 延迟解密信封按压底 |
| `--envelope-border` | `rgba(94,234,212,0.34)` | `rgba(11,110,102,0.36)` | 延迟解密信封虚线边 |

**文字**

| Token | 深色 | 浅色 | 用途 |
|---|---|---|---|
| `--text` | `#e9f4f2` | `#0B1220` | 正文、标题 |
| `--text-body` | `rgba(233,244,242,0.84)` | `#1F2A33` | 说明段落、较弱正文 |
| `--doc-text` | `rgba(233,244,242,0.82)` | `#1F2A33` | 条款/文档正文 |
| `--text-muted` | `rgba(233,244,242,0.58)` | `#52616B` | 次要文字、标签、说明；**会员页切换按钮 1px 边界**（`.secondary.membership-switch-btn`，有意用法：深浅对 `--surface-2` 底/卡底均 ≥3:1，见 §3.4、§6.10） |
| `--text-faint` | `rgba(233,244,242,0.4)` | `#5F6E78` | 三级文字、占位、系统行 |
| `--settings-value` | `#767A82` | `#767A82` | 设置页行右侧值文字（15px，双主题一致） |

**边框与分隔**

| Token | 深色 | 浅色 | 用途 |
|---|---|---|---|
| `--line` | `rgba(233,244,242,0.13)` | `rgba(11,18,32,0.12)` | 分隔线、装饰边框 |
| `--line-strong` | `rgba(233,244,242,0.24)` | `rgba(11,18,32,0.24)` | 强调分隔、卡片边 |
| `--convo-separator` | `var(--line)` | `#F1F1F2` | 会话列表行间分隔线 |
| `--control-border` | `var(--line)` | `var(--border-control)` | 控件边框（composer 胶囊等；表单输入框已无边框） |
| `--border-control` | `var(--line-strong)` | `#7A8791` | 浅色控件边界（对白底 3.68:1） |

**强调（Signal Teal）**

| Token | 深色 | 浅色 | 用途 |
|---|---|---|---|
| `--accent` | `#5eead4` | `#5EEAD4` | 主按钮底、选中指示、开关开启底 |
| `--accent-ink` | `#5eead4` | `#0B6E66` | 浅底上的强调文字/图标/选中描边 |
| `--on-accent` | `#0b1220` | `#0B1220` | 强调填充上的文字（固定海军蓝） |
| `--accent-dim` | `rgba(94,234,212,0.14)` | `#E3F3F0` | 选中行/标签浅底 |
| `--msg-them-bg` | `var(--surface-2)` | `#EDEEEF` | 聊天左侧（对方）气泡底 |
| `--msg-me-bg` | `#54EFD1` | `#54EFD1` | 聊天右侧（自己）气泡底 |
| `--accent-border` | `rgba(94,234,212,0.28)` | `rgba(11,110,102,0.35)` | 弱强调边（成功横幅等） |
| `--accent-border-strong` | `rgba(94,234,212,0.42)` | `rgba(11,110,102,0.5)` | 加强边（录音态等） |
| `--focus-ring` | `#5eead4` | `#0B6E66` | `:focus-visible` 轮廓、输入聚焦内嵌环 |
| `--caret` | `#54EFD1` | `#54EFD1` | 输入框聚焦光标（全局） |

**会员（Brass）**

| Token | 深色 | 浅色 | 用途 |
|---|---|---|---|
| `--warn` | `#e8b86d` | `#E8B86D` | 会员填充 |
| `--warn-ink` | `#e8b86d` | `#8A5A0B` | 浅底上的会员文字与图标 |
| `--warn-dim` | `rgba(232,184,109,0.14)` | `#F7EBD6` | 会员浅底 |

**警告（Warning）**

| Token | 深色 | 浅色 | 用途 |
|---|---|---|---|
| `--warning` | `#F24554` | `#F24554` | 警告填充/描边（`.account-sub-icon` 底、`.account-sub-card` 边） |
| `--warning-ink` | `#F24554` | `#F24554` | 警告文字/图标/描边（连接横幅、延迟解密信封错误态、导出倒计时 critical；浅色为有意对比度例外，见 §8.3） |
| `--warning-dim` | `rgba(242,69,84,0.14)` | `#FDE5E7` | 警告浅底（连接横幅底、terminal 态） |
| `--warning-dim-armed` | `rgba(242,69,84,0.18)` | `#FBD3D7` | 连接横幅 armed 加深底 |
| `--warning-border` | `rgba(242,69,84,0.35)` | `rgba(242,69,84,0.35)` | 警告边框（连接横幅下边） |
| `--on-warning` | `#FFFFFF` | `#FFFFFF` | 警告填充上的文字（消息请求计数徽标；浅色 3.65:1，有意例外见 §8.3） |

**危险与错误**

| Token | 深色 | 浅色 | 用途 |
|---|---|---|---|
| `--danger` | `#f87171` | `#B42318` | 危险按钮填充、危险行文字/图标 |
| `--danger-ink` | `#f87171` | `#B42318` | 危险文字/图标 |
| `--danger-soft` | `#f4a3a3` | `#B42318` | 软危险文字 |
| `--on-danger` | `#0b1220` | `#FFFFFF` | 危险填充上的文字 |
| `--danger-bg` | `rgba(248,113,113,0.12)` | `#FDECEA` | 连接横幅/错误底 |
| `--danger-bg-armed` | `rgba(248,113,113,0.18)` | `#F9DAD6` | 连接横幅加重底 |
| `--danger-bg-soft` | `rgba(248,113,113,0.1)` | `#FDECEA` | 软错误底 |
| `--danger-border` | `rgba(248,113,113,0.35)` | `rgba(180,35,24,0.35)` | 错误边框 |
| `--danger-border-strong` | `rgba(248,113,113,0.5)` | `rgba(180,35,24,0.5)` | 加强危险边 |
| `--danger-border-soft` | `rgba(244,163,163,0.45)` | `rgba(180,35,24,0.35)` | 软危险边框 |
| `--danger-alert-bg` | `rgba(235,46,72,0.1)` | `rgba(235,46,72,0.1)` | 错误提示框底色（登录已失效页无法连接网络等） |
| `--danger-alert-ink` | `#EB2E48` | `#EB2E48` | 错误提示框文字（有意对比度例外，见 §8.3） |
| `--msg-status-failed-ink` | `#ff8a8a` | `#B42318` | 消息发送失败状态 |
| `--msg-status-expired-ink` | `#c79a55` | `#8A5A0B` | 消息过期状态 |

**弹层、遮罩与阴影**

| Token | 深色 | 浅色 | 用途 |
|---|---|---|---|
| `--scrim` | `rgba(11,18,32,0.72)` | `rgba(11,18,32,0.32)` | 底部 sheet 遮罩 |
| `--scrim-dialog` | `rgba(11,18,32,0.76)` | `rgba(11,18,32,0.32)` | 居中对话框遮罩 |
| `--scrim-strong` | `rgba(11,18,32,0.94)` | `rgba(11,18,32,0.55)` | 全屏锁定/导出遮罩 |
| `--sheet-bg` | `#0b1220` | `#FFFFFF` | 底部 sheet 底 |
| `--dialog-bg` | `#0b1220` | `#FFFFFF` | 对话框底 |
| `--media-sheet-bg` | `#1C1C1E` | `#EDEDED` | 图片发送确认 sheet 底（2026-12-31 截图参考） |
| `--media-cancel-bg` | `#2C2C2E` | `#E1E1E1` | 图片发送确认 sheet「取消」按钮底 |
| `--shadow` | `rgba(0,0,0,0.35)` | `rgba(11,18,32,0.12)` | 浮层/胶囊阴影 |
| `--track-bg` | `rgba(233,244,242,0.12)` | `rgba(11,18,32,0.12)` | 进度/录音轨底 |
| `--menu-glass-bg` | `rgba(24,34,48,0.86)` | `rgba(244,248,251,0.86)` | 消息长按浮动菜单玻璃底（`blur(28px) saturate(1.8)`） |
| `--menu-glass-border` | `rgba(233,244,242,0.16)` | `rgba(11,18,32,0.08)` | 消息长按浮动菜单边框 |

**锁定页专用（背景与图标）**

| Token | 深色 | 浅色 | 用途 |
|---|---|---|---|
| `--lock-glow-1` | `rgba(94,234,212,0.16)` | `rgba(94,234,212,0.26)` | 环境光（左上） |
| `--lock-glow-2` | `rgba(59,130,246,0.14)` | `rgba(147,197,253,0.22)` | 环境光（右下） |
| `--lock-placeholder` | `rgba(233,244,242,0.4)` | `#B2B4BA` | 锁定页输入框占位文字 |
| `--lock-icon-filter` | `brightness(0) invert(1)` | `none` | 锁定图标着色 |
| `--lock-subtitle` | `var(--text-muted)` | `#767A82` | 副标题 |
| `--lock-focus-ring` | `#54EFD1` | `#54EFD1` | 锁定页输入框内嵌聚焦环 |

> 全局输入框已采用无边框、6px 圆角与 `--input-bg` 填充（浅色 `#EDEEEF`、深色 `rgba(233,244,242,0.055)`）。锁定页输入框复用这套全局基础样式，仅叠加 48px 高、居中、占位与聚焦环等差异；主按钮直接复用全局 `.primary`（6px 圆角），无锁定页专用覆盖（见 §6.4、§6.9）。

> 完整 token 列表（含 `--viewer-*`、`--scan-*`、`--qr-*` 等固定深色面）见 `packages/ui/src/styles.css` 顶部 `:root`。`--keel-safe-bottom` 等布局变量见 §5。

> **类 → token 速查（2027-01-02 新建聊天入口收敛，修订 58）**：`.new-chat-self`（本人地址拦截块）= `--surface-2` 底 + `1px solid var(--line)` 边 + 12px 圆角，文字 `.new-chat-self-text` 14px/1.55 `--text-body`，动作 `.new-chat-self-action` 15px/600 `--accent-ink`、`min-height: 44px`、无边框无底色；`.new-chat-menu-option`（`+` 菜单选项，复用 `.dock-option`）= `--surface` 底 + `1px solid var(--control-border)` 边 + 14px 圆角，图标盒 `.dock-icon` 36×36 10px 圆角 `--surface-2` 底、20px 描边 1.8 圆头 `--accent-ink` 图标，标题 17px/600 `--text`，说明 `.sub` 13px/1.4 `--text-muted`；微调（padding 12px、左对齐、图标颜色/尺寸、sub 行高）全部限定在 `.new-chat-menu` 作用域内，不影响 Attach dock 的全局 `.dock-option` / `.dock-icon`；`.my-info-*`（我的信息页）= 页面底 `--share-address-bg`（深色 `#0b1220` / 浅色 `#F7F9F8`，与延迟解密信封页共用）、卡片 `.my-info-card` `--surface` 底 + `1px solid var(--line)` 边、地址块 `.my-info-address` `--input-bg` 底 + `--text`、二维码 `.my-info-qr path` `fill: var(--text)`、说明 `.my-info-lede` `--text-muted`、状态行 `.my-info-status` `--text-body`。

### 3.3 固定深色面（不随主题翻转）

下列表面在浅色主题下也保持深色外观，只允许使用固定 token，不能引用语义 token 或 legacy token（`contrast.test.ts` 校验）：

- **地址二维码**：`.qr-frame` 底 `--qr-bg: #E9F4F2`，模块 `--qr-fg: #0B1220`（`AddressQr.tsx` 用 `fill="var(--qr-fg)"`）。浅色下也不反色，保证识别率。
- **全屏媒体查看器**：`.viewer*` —— `--viewer-bg`、`--viewer-notice-bg`、`--viewer-fg`、`--viewer-muted`、`--viewer-surface`、`--viewer-surface-hover`、`--viewer-border`、`--viewer-border-hover`、`--viewer-border-strong`、`--viewer-accent`。
- **扫码叠层**：`.scan-*` —— `--scan-fg`、`--scan-fg-muted`、`--scan-fg-subtle`、`--scan-border`、`--scan-border-hover`、`--scan-surface-hover`、`--scan-mask`、`--scan-card-bg`、`--scan-notice-bg`、`--scan-gradient`、`--scan-gradient-clear`、`--scan-corner-glow`、`--scan-accent`、`--scan-on-accent`。
- 固定 token 只定义在深色 `:root` 中，浅色覆盖块不覆盖它们；`contrast.test.ts` 还断言它们在深色底上的 AA 对比度。

### 3.4 色彩硬规则

- **禁止**在 `styles.css` / `membership.css` 的非固定规则里写 `#hex`、`rgb()`、`rgba()`；也禁止引用 legacy token（`--navy`、`--ice`、`--signal`、`--signal-dim`、`--muted`、`--muted-2`、`--card`、`--card-2`、`--brass`、`--brass-dim`、`--conn-*`）。这些只在 `:root` 里保留定义，当前规则使用数为 0。
- 组件 TSX 里同样不写死颜色：图形用 `currentColor` 或 `var(--token)`；目前唯一白名单是 `devMediaAdapter.ts` 的 5 处（仅浏览器 dev 占位图）。
- 浅色下 `--accent #5EEAD4` / `--warn #E8B86D` 只作**填充**；文字、图标、描边、focus ring 一律改用 `--accent-ink` / `--warn-ink` / `--focus-ring`。警告场景统一用 `--warning` / `--warning-ink` / `--warning-dim`（`#F24554`），不要与会员 Brass token 混用；`--warning-ink` 浅色沿用 `#F24554`（有意对比度例外，见 §8.3）。
- 只有两种强调来源：Signal Teal（日常）与 Brass（会员/高级）。不要新增第四个强调色；危险红不是强调色。
- 选中态不能只靠颜色区分时（浅色 tab 选中项）补 `font-weight: 600` 或描边等非颜色线索。
- **控件边界 token 例外（有意用法）**：`--border-control`（深色 = `--line-strong` 24%）与 `--line-strong` 在深色对 `--surface-2` 实底仅约 1.6:1、对卡约 2.1:1，不满足非文字 ≥3:1；会员页「变更方案」切换按钮（`.secondary.membership-switch-btn`，0.3.83）**有意用 `--text-muted` 作 1px 边界**（浅 5.58 对底 / 6.40 对卡；深 4.96–5.00 / 5.82），不改变全局 `--border-control` 与 `.secondary` 的用法。落码时 `contrast.test.ts` 断言该规则带 `.secondary` 前缀且 `border-color: var(--text-muted)`。

---

## 4. 字体与排版

### 4.1 字体栈（当前实现）

| 用途 | 字体栈 | 位置 |
|---|---|---|
| 界面与正文 | `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans SC", sans-serif` | `styles.css` 的 `body` |
| 代码、地址、密钥 | `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` | `.mono`，地址/密钥等使用 |

- 基准：`body` 17px / 行高 1.45（iOS Body），`-webkit-font-smoothing: antialiased`。
- 所有输入控件继承界面字体；`input:not([type="checkbox"]):not([type="radio"])`、`textarea`、`select` 固定 `font-size: 16px`（iOS Callout），避免 iOS 聚焦时放大页面；`.profile-input` 与 `.composer-input` 同样是 16px；锁定页输入框占位 16px。
- 标题 `h1–h3` 与 `p` 默认 `margin: 0`，间距由容器负责。
- 字重只用 iOS 规范档：400（正文）、500（Caption1 强调）、600（Headline / Title3 / 列表标签 / 正文强调）、700（LargeTitle / Title1 / Title2 粗体与徽标数字）。**不再使用 650**。

> **与品牌文档的已知差异**：[brand.md](brand.md) §3.1 规划拉丁界面使用自托管 Inter；当前 `packages/ui` 没有 Inter 字体资源或 `@font-face`，实际使用上面的系统字体栈。在字体集成变更落地前，以本文的系统栈为准。

### 4.2 字号阶梯（对齐 iOS 文本样式，2026-12-24 上调）

| iOS 样式 | 字号 | 规范字重 | 本应用典型用途 |
|---|---|---|---|
| LargeTitle | 34px | 400 / 700 | 存储总量数字（`.storage-total strong`，700） |
| Title1 | 28px | 400 / 700 | 引导页标题（`.ob-title`）、会话结束页 `h1`、会员卡标题（`.membership-title`），均 700 |
| Title2 | 22px | 400 / 700 | 锁定页 `h1`、联系人名（`.contact-name`）、权限引导 `h1`、方案价格（`.plan-price`）、当前方案名（`.membership-current-plan`），均 700 |
| Title3 | 20px | 400 / 600 | 页头 `h1`（`.chats-head h1` / `.settings-head h1`）、对话框 / sheet 标题、导出页头、扫码页头、账户名、普通页 `h2`，均 600 |
| Headline | 17px | 600 | 聊天气泡、列表项名（`.convo-name`）、聊天页标题、主按钮、权限名、空状态标题、dock 选项标题、我的信息页昵称（`.my-info-name`） |
| Body | 17px | 400 / 500 / 600 | 页面正文、`.msg` 气泡、会员 lede、锁定页副标题、次按钮（400）、文字按钮 `.ghost`（400）、设置行主标签（500）、表单正文、消息长按菜单项 `.msg-menu-item`（500） |
| Callout | 16px | 400 / 600 | 输入控件（`input` / `textarea` / `select` / `.profile-input` / `.composer-input`）、锁定页占位、新建聊天扫码行标题（`.new-chat-scan-title`，600） |
| Subheadline | 15px | 400 / 600 | 辅助说明（`.choice span`、会员方案说明、同步副标题、错误卡正文）、设置值（15px）、小号操作按钮 / 链接、桌面侧栏 tab、会话列表预览、导出单词（`.export-word`，窄屏 14.5px 保 3 列）、首启助记词 `.word` 与确认选项 `.confirm-row .word`（15px）、新建聊天本人地址拦截动作「查看我的信息」（`.new-chat-self-action`，15px/600） |
| Footnote | 13px | 400 / 600 | 字段标签、通用说明 / 提示条 / 对话框正文、地址与 URL 辅助、小标签、小组件副标题、设置分组标题（`13px 600` 大写）、我的信息页地址 `.my-info-address`（13px 等宽）与说明 `.my-info-lede`、我的信息页状态行 `.my-info-status`、`+` 菜单说明 `.new-chat-menu .sub`（13px） |
| Caption1 | 12px | 400 / 500 | 通用 `.tiny` / `.hint`、tab 标签、行内旁注、字符计数、会员辅助说明 |
| Caption2 | 11px | 400 / 600 | 徽标（`.badge` / `.tier-badge` / `.membership-badge`，大写、`letter-spacing: 0.06–0.08em`）、聊天气泡脚注（时间 / 状态）、导出提示与索引、最小号按钮文字 |

规则：

- 标题层级按 iOS 规范：Title1 / Title2 用 `font-weight: 700`；Title3 / Headline 用 `600`；不要用 650 / 800 / 900 等非规范字重。
- 图标字形（`.send svg` 26px、`.composer-plus svg` 24px（圆头描边 SVG 图标）、`.settings-chevron` / `.dock-* .chev` 18–20px、`.icon-btn` 16–22px、`.consent .box` / `.report-check .box` 等）保留原尺寸，不随文本阶梯放大。
- 导出助记词 `.export-word` 维持 15px（375/390px 三列时 14.5px），避免窄屏单列放不下 8 字母单词。
- 标题尽量单行省略（`white-space: nowrap; text-overflow: ellipsis`），但**联系人页长昵称允许折行、不截断**（`ui.md` 方案 A）。
- 中文与英文共用同一字号阶梯，不出现英文大中文小。
- 数字徽标圆角胶囊，99+ 封顶。

---

## 5. 间距、圆角、阴影与尺寸

### 5.1 间距

| 场景 | 值 |
|---|---|
| 页面内容容器 `.content` | `padding: 16px 16px 24px` |
| 页头 `.chats-head` / `.settings-head` | `padding: 12px 16px`，`min-height: 56px`，`gap: 10px` |
| 聊天页头 `.chat-head` | `padding: 7px 16px`，`gap: 10px` |
| 设置卡 `.settings-card` | 外边距 `margin-bottom: 18px`；卡内行 `padding: 16px 16px`，`gap: 6px` |
| 聊天气泡列表 | 容器 `padding: 14px 16px 8px`，消息间距 `gap: 16px` |
| composer | `padding: 10px 12px`，元素 `gap: 8px` |
| 锁定页 | 左右 `padding: 0 24px`；表单宽 `min(302px, 100%)`，纵向 `gap: 14px` |
| 会员页 `.membership-page` | `padding: 16px 16px 44px`，`gap: 14px` |
| 结束页 `.ended-screen` | `padding: 44px 24px calc(34px + var(--keel-safe-bottom))` |
| 首启 `.ob-top` / `.ob-bar` / `.ob-actions` | `.ob-top` `min-height: 32px`、`gap: 10px`、`margin-bottom: 10px`；`.ob-bar` `margin-bottom: 46px`（1px 进度条）；`.ob-actions` `padding: 10px 16px`、`gap: 8px`、无顶部分隔线 |
| 新建聊天 `.new-chat` | 纵向 `gap: 16px`；`.new-chat-group` `gap: 8px`；地址容器 `.new-chat-address-field` `gap: 8px`、`padding-right: 2px`；扫码行 `margin: 8px 0 32px`、`padding: 18px 14px 18px 10px`；本人地址拦截 `.new-chat-self` `padding: 10px 12px`、`gap: 2px` |
| `+` 菜单 `.new-chat-menu` | 选项列表 `.new-chat-menu-list` `gap: 10px`；选项 `.new-chat-menu .dock-option` `padding: 12px`、`gap: 12px`；桌面 `.sheet-wrap .new-chat-menu` 宽 `calc(100% - 48px)`、`max-width: 480px`、`margin: 0 auto 24px` |
| 我的信息页 `.content.my-info` | 纵向 `gap: 16px`、`padding: 16px 16px 32px`；卡片 `.my-info-card` `padding: 20px 16px`、`gap: 8px`；动作区 `.my-info-actions` `gap: 10px` |
| 消息长按菜单 `.msg-menu` | `width: max-content`、`min-width: min(184px, vw − 24px)`、`max-width: vw − 24px`（100% 字号 184px）；容器 `padding: 4px 0`、`max-height: vh − 24px` 内部滚动；距气泡 `gap 4px`、距视口边 `margin 12px`；行 `min-height: 48px`、`padding: 0 16px`、`gap: 10px` |

常用间距值：4 / 6 / 8 / 10 / 12 / 14 / 16 / 18 / 24px。新增页面优先复用这些值，不引入 13、17、19 等零散数。

### 5.2 圆角阶梯

| 圆角 | 用途 |
|---|---|
| 6px | 全局表单输入框（`input` / `textarea` / `.profile-input`）、主/次按钮（`.primary` / `.secondary`、桌面 `.tabbar-new`）、锁定页输入框与解锁按钮；气泡尾部角（`.msg.them.tail` 左下、`.msg.me.tail` 右下） |
| 10px | 图标按钮（`.icon-btn` / `.header-cta`）、提示条、桌面侧栏选中 tab、导出 toast |
| 11px | 举报类别等小选择按钮、首启确认选项 `.confirm-row .word` |
| 12px | 卡片、请求横幅、提示条、媒体气泡、骨架屏等非控件容器（`.new-chat-self`、`.report-check`、首启助记词 `.word` 等沿用） |
| 14px | 设置卡、会员卡、请求横幅、资料行、新建聊天扫码行、`+` 菜单选项 `.dock-option` |
| 15–16px | 自定义资料行；聊天气泡（16px）、对话框（16px）、我的信息页卡片 `.my-info-card` 与桌面 `+` 菜单 `.new-chat-menu`（16px）、录音面板 |
| 20px | 底部 sheet 顶部两角（`20px 20px 0 0`）、延迟解密信封卡 |
| 22px | 消息长按浮动菜单 `.msg-menu` 与 `.msg-menu-item` |
| 24px / 999px | composer 胶囊（24px）；tab 项、胶囊底栏、徽标、开关、发送圆钮（999px） |

新组件按语义就近选择：**表单输入框与标准按钮 6px、图标按钮 10px、卡片 14、气泡/对话框 16、底部抽屉 20、胶囊/圆形 999**。不要给普通卡片加全圆角。

### 5.3 阴影与描边

- 阴影只用于**浮在内容之上**的元素：底部 sheet 顶边（依赖描边与遮罩）、Android 悬浮胶囊（`0 8px 24px var(--shadow)`）、新消息提示（`0 4px 14px var(--shadow)`）、消息长按浮动菜单（`0 14px 34px var(--shadow), 0 2px 8px var(--shadow)` + `backdrop-filter: blur(28px) saturate(1.8)`）。普通卡片靠 `1px solid var(--line)` + `--surface`，不加阴影。
- 焦点轮廓统一 `outline: 2px solid var(--focus-ring); outline-offset: 2px`，且只在 `:focus-visible` 出现（鼠标/触摸点击不出现）；全局输入框无边框，聚焦时显示 `box-shadow: 0 0 0 1px var(--focus-ring) inset` 内嵌环；锁定页输入框聚焦时显示 `box-shadow: 0 0 0 1px var(--lock-focus-ring) inset` 内嵌环。
- 按钮按压反馈：`button:not(:disabled):active, [role="button"]:active { filter: brightness(0.92); }`；不使用灰色 tap highlight（全局 `-webkit-tap-highlight-color: transparent`）。

### 5.4 动效

- 常规过渡：`0.15s`（composer 边框）、`0.18s ease`（tab、开关、颜色）、`160ms ease`（下拉刷新位移）。不要超过 300ms。
- 持续动画：加载 spinner 0.9s linear、消息 "sending" 图标 1.2s linear、连接横幅 spinner 0.9s。
- 必须提供 `@media (prefers-reduced-motion: reduce)` 关闭动画的规则（现有 spinner、skeleton、点状脉冲、Android tab 过渡等均已处理）。新增动画时同步补。

### 5.5 触控与命中区

| 对象 | 视觉尺寸 | 命中区 / 最小高度 |
|---|---|---|
| 导航图标按钮 `.icon-btn` | 32×32（原生导航栏内为 24px 图标、无边框） | `::after { inset: -7px }` → 46×46；Android `inset: -9px` → 50×50 |
| 页头主操作 `.header-cta` | 32×32 | `::after { inset: -6px }` → 44×44 |
| 主/次按钮 `.primary` / `.secondary` | 宽度撑满容器 | `min-height: 44px`；Android `min-height: 48px` |
| 文字按钮 `.ghost` | 自适应 | `min-width/height: 44px`；Android 48px |
| 输入框 | 继承 font-size 16px；全局输入框 `padding: 12px 14px`；锁定页输入框 `48px` 高 | composer 输入 `min-height: 44px`、`max-height: 132px` |
| tab 项 `.tab` | 图标 24 + 标签 12 | `min-height: 48px`，宽度均分；整块可点 |
| 发送按钮 `.send` | 44×44 圆形 | 44×44 |
| 开关 `.switch` | 44×26 轨、18px 滑块 | 开关本体 + 所在整行可点 |
| 选择/确认行 | — | 多数 `min-height: 44px`，Android 48px；首启确认选项 `.confirm-row .word` 44px（Android 48px），助记词 `.word` 42px |
| 消息长按菜单项 `.msg-menu-item` | 整行 `184×48`（20px 图标 + 16px/500 标签；图标：Reply / Copy / Copy image / Info / Copy address） | `min-height: 48px`，整条可点；禁用项 `opacity: 0.4` 仍占行位、不可聚焦 |
| 新建聊天内嵌 Next `.new-chat-next` | 高 43px（嵌在 44px+ 的地址输入容器内） | 宽度按文案自适应（`padding: 0 12px`）；禁用时不可点 |

- 禁止通过缩小命中区来"省空间"：空间不够时用 `::after` 外扩，或调整布局。
- Android 48dp 规则通过 `html.keel-platform-android` 选择器统一加，不在组件里写平台分支。
- 页面 `html, body` 禁止文本选中/长按菜单（`user-select: none`、`-webkit-touch-callout: none`）；仅输入框、地址、URL、导出密钥等明确允许的例外放开。

### 5.6 安全区、键盘与断点

- **底部安全区单一变量**：`--keel-env-bottom: env(safe-area-inset-bottom)`；`--keel-safe-bottom: max(var(--keel-env-bottom), var(--keel-nav-safe-bottom, 0px))`。所有组件只读 `--keel-safe-bottom`，不要直接读 `env(safe-area-inset-bottom)`。
- `.keel-app` 用视觉视口变量 `--keel-vv-top` / `--keel-vv-height` 固定定位，并加 `env(safe-area-inset-*)` 内边距；`:has(.app-tabs)::before` 与 `:has(.tab-panels + .tabbar)::after` 用 `--bar-bg` 把栏背景延伸进状态栏/Home Indicator 区。
- 键盘打开时根节点加 `html.keel-keyboard-open`：隐藏 tab 栏、去掉底部安全区间距、composer 底距回到 10px、锁定页改为可滚动布局（头部不裁切）。所有依赖键盘避让的规则都挂这个 class，不要用 `:has(input:focus)`。
- **断点**：`@media (min-width: 900px)` 桌面侧栏（220px）；`@media (max-width: 899.98px)` 移动布局与 Android 悬浮胶囊。两个断点互补，不要另加 768/1024 断点。
- 视口缩放锁定在三个入口 HTML（`packages/ui/index.html`、`client/ios/index.html`、`client/android/index.html`）的 viewport meta 中统一维护；文本缩放靠 `text-size-adjust: 100%`，布局需承受 130% 系统字号而不溢出（`layoutRedesign.test.ts` 有守卫）。

---

## 6. 组件规范

### 6.1 页头（根页与子页）

| 项目 | 规格 |
|---|---|
| 结构 | `.chats-head` / `.settings-head`（根页）与各子页页头；`min-height: 56px`，`padding: 12px 16px`，`border-bottom: 1px solid var(--line)`，背景 `--bar-bg` |
| 标题 | 20px / 600 / 行高 1.2 / 居中于整条栏（`position: absolute; left: 50%`），`max-width: calc(100% - 112px)` 单行省略 |
| 操作区 | 32×32 视觉、44×44 命中；根页无返回箭头；Chats 根页右侧为 Lock now（锁）+ New chat（填充气泡加号）；子页左侧 Back、右侧按页面需要 |
| 聊天页头 `.chat-head` | `padding: 7px 16px`（行高 52px + 1px 底边）；返回键右侧为头像 + 昵称（17px 600）+ 短地址/副标题（13px muted），整块 `flex: 1` 左对齐（`justify-content: flex-start`），右侧为 `⋯` 菜单；页头以下滚动内容中的消息时间/状态保持原有层级 |
| 原生覆盖 | iOS 原生导航栏可见时（`html.keel-native-nav-visible`）Web 页头隐藏，内容顶部按 `--keel-native-nav-*` 让位；Android 始终使用 Web 页头。iOS 聊天页原生导航栏通过 `UINavigationItem.titleView` 渲染头像 + 昵称 + 短地址并整体左对齐（与 Android 一致），其他页面仍用系统居中标题/副标题；头像由 `nativeChrome.ts` 从 `.chat-avatar img` 生成 64×64 PNG data URL 传给原生。原生栏叠加在 WebView 上，UIKit 感知不到网页滚动；`nativeChrome.ts` 上报 `nav.scrolled`（活动 `.content` 的 `scrollTop > 0.5`），`nativeChrome.ts` 同时上报 `nav.barBackground`（`--bar-bg`）与 `nav.barLine`（`--line`）hex 颜色，`NativeChromeBridge.mm` 在导航栏下方绘制同色背景与 1pt 分隔线（`gKeelNavBackdrop` / `gKeelNavBackdropLine`），内容上滑到导航栏下方时显示，回顶后隐藏 |

### 6.2 底部 tab 与导航

- **移动端仅两个 tab**：Chats（对话气泡）与 Settings（齿轮），图标 24px 描边、标签 12px（Caption1），未选中 `--text-muted`、选中 `--accent-ink`。不给每个 tab 加卡片底或边框（Android 胶囊除外）。
- **iOS**：原生 `UITabBar`（iOS 26+ 为系统 Liquid Glass，系统着色由 `nativeChrome.ts` 传入的 `dark` 与 `accent` 驱动）；Web `.tabbar` 通过 `html.keel-native-tabs-visible` 隐藏，桥缺失时回退 Web tab 栏。
- **Android（窄屏 <900px）**：Web 自绘悬浮玻璃胶囊——`.tabbar` 透明、去顶边；`.tablist` 宽 `min(280px, 100%)`、`padding: 4px`、`gap: 2px`、`border-radius: 999px`、`backdrop-filter: blur(20px) saturate(1.5)`、`1px solid var(--tabbar-glass-border)`、背景 `--tabbar-glass-bg`、阴影 `0 8px 24px var(--shadow)`；`.tab` `min-height: 48px`、`padding: 4px 8px`、`gap: 2px`、选中为 `--tabbar-selected-bg` 胶囊 + `--accent-ink` + 600；徽标 16px 高并带 `2px var(--tabbar-glass-bg)` 玻璃环。
- **桌面（≥900px）**：220px 左侧栏，`padding: 18px 12px`，右分隔线；顶部品牌名（600）→ 全宽 New chat 主按钮（`--accent` 底、`--on-accent` 字 17px 600、44px 高、6px 圆角）→ 两个 tab（横向排列、44px 高、15px 标签、选中 `--surface-2` 底）→ 底部地址（12px muted，自动换行）。
- **未读徽标**：数字徽标压在 Chats 图标右上角，`--accent` 实底 + `--on-accent` 字，最小 16px 高，99+ 封顶；`aria-label` 本地化（`Chats, N unread` / `聊天，N 条未读`），徽标容器 `aria-hidden`。

### 6.3 按钮

| 类型 | 类 | 外观 |
|---|---|---|
| 主按钮 | `.primary` | 全宽 / `padding: 13px 16px` / 6px 圆角 / `--accent` 底 / `--on-accent` 字 / 17px 600 / `min-height: 44px`（Android 48px）；禁用时 `--surface-2` 底 + `--text-muted` 字 + `pointer-events: none` |
| 危险确认主按钮 | `.primary.account-confirm-danger` | `--danger` 底 + `--on-danger` 字 |
| 次按钮 | `.secondary` | 全宽 / `padding: 12px 16px` / 6px 圆角 / `1px solid var(--border-control)` / 透明底 / `--text` / 17px |
| 会员页切换按钮（0.3.83 affordance · 0.3.84 两行标签） | `.secondary.membership-switch-btn` | 仅 `membership.css` 作用域、不改共享 `.secondary`：全宽 ≥48px / 6px 圆角 / `--surface-2` 实底 / `1px solid var(--text-muted)` 边（深浅对底/对卡 ≥3:1）/ `gap: 8px` / 左侧 20px 双向切换图标（`currentColor`、`aria-hidden`），无右 chevron；hover（细指针）边 `--text`；pressed 全局 `brightness(0.92)`；focus-visible 全局 2px `--focus-ring` offset 2px；disabled 透明底 + `--line` 边 + `--text-muted` 两行字/图标、`opacity: 1`。**标签（0.3.84 修订 61）为有意两行**：`.membership-switch-label` `display: inline-flex; flex-direction: column; align-items: center; justify-content: center; row-gap: 2px; min-width: 0; overflow-wrap: normal`；第一行 `.membership-switch-action` 继承 17/600 `--text`；第二行 `.membership-switch-terms` 14px/1.35/600 `--text-body`（`.membership-switch-price` 兜底 `overflow-wrap: anywhere` + 空格 + `.membership-switch-period` `white-space: nowrap`）；两行间 `.sr-only` 逗号；disabled 时 `.membership-page .membership-switch-btn:disabled .membership-switch-terms { color: var(--text-muted); }`；100% 固定两行约 68px 高，200% / 320 按行组折行增高、周期组不拆 |
| 文本按钮 | `.ghost` | 行内、`--text-muted` 17px、最小 44×44；用于取消、关闭、文字入口 |
| 图标按钮 | `.icon-btn` / `.header-cta` | 透明底（`.icon-btn` 默认 `--surface` 底 + 细边；导航栏内无边框）、`--text` 图标；见 §5.5 命中区 |
| 圆钮 | `.send` | 44×44 圆、`--accent` 底、`--on-accent` 字、20px；禁用为 `--surface-2` + `--text-muted` |

- 一屏只放一个主按钮（通常放底部）；破坏性操作必须在对话框内二次确认，默认焦点在取消。
- 标准操作按钮统一 6px 圆角：`.primary`、`.secondary` 与桌面侧栏 `.tabbar-new`；图标按钮保持 10px，圆形按钮（`.send`、composer 加号/麦克风）保持 999px，卡片/列表容器不受影响。
- 锁定页解锁按钮（含生物识别主按钮）直接复用全局 `.primary`（6px 圆角、`--accent` 底、17px 600、最小 44px / Android 48px），无锁定页专用按钮覆盖。
- 按钮 disabled 统一：`opacity: 0.45`（或语义禁用色）+ `cursor: not-allowed` + 不可点；不要用 hover 区分。

### 6.4 输入

- 通用 `input` / `textarea`：**无边框**（`border: 0`）、**6px 圆角**、`--input-bg` 底（浅色 `#EDEEEF`、深色 `rgba(233,244,242,0.055)`）、`padding: 12px 14px`、16px 字；聚焦时显示 `box-shadow: 0 0 0 1px var(--focus-ring) inset`；`textarea` `min-height: 96px`、`resize: none`。
- `.profile-input`（昵称编辑）沿用同一规则：无边框、6px 圆角、`--input-bg-strong` 底（浅色同为 `#EDEEEF`）、聚焦内嵌 1px `--focus-ring`。
- 字段容器 `.field`：标签 13px `--text-muted`，纵向 `gap: 6px`，`margin-bottom: 12px`。
- 复选框/单选框保留原生尺寸与外观，`accent-color: var(--accent)`。
- 地址、密钥、URL 等允许选中与长按复制（四类选择例外）；其余界面禁止选中。
- 锁定页输入框复用全局无边框 / 6px / `--input-bg` 基础样式，仅叠加锁定页覆盖：`48px` 高、`padding: 0 16px`、文字与占位居中、占位 16px `--lock-placeholder`、聚焦内嵌 1px `--lock-focus-ring` 环。
- 例外：聊天 composer 外层 `.composer-pill` 为无边框 24px 圆角胶囊容器（`--input-bg`，浅色 `#EDEEEF`），内部 `.composer-input` 透明无边框。
- **多行自适应输入框**：首启导入短语 `#keel-import-words` 与新建聊天地址 `#keel-new-address` 均为可换行 `textarea`。默认高度由 `rows` 给出（导入 `rows={2}`；新建聊天 `rows={1}`），随输入以 `height: auto` → `height: scrollHeight px` 自适应增高、`overflow: hidden`、`resize: none`；聚焦时不显示全局内嵌 `box-shadow` 聚焦环（`box-shadow: none`）。导入短语保留 `min-height: 0`（不再固定 160px 高）；新建聊天地址容器 `.new-chat-address-field` 用 `--input-bg` 填充、6px 圆角、`display: flex; align-items: center; gap: 8px; padding-right: 2px`，内部 textarea 透明无底、`word-break: break-all`，粘贴内容会剥除换行符，按 Enter 等价点击内嵌 Next（忽略 IME 组字态）。
- **原生粘贴菜单（共享 `usePasteMenu`）**：新建聊天地址框与首启导入短语框点击后由 `pasteMenu.ts` 在下一帧读取光标框（隐藏镜像排版前缀 + 标记定位行/列）并调用 `platform.presentPasteMenu({ x, y, width, height, sourceX, sourceY })`，在光标旁弹出原生粘贴卡（iOS / Android 见 §9）；焦点与点击共用同一帧调度，程序化聚焦（无 tap 点，如报错后 `focusImportField()`）不弹卡；卸载时取消挂起帧。
- 新建聊天地址框无可见 label / Required 标记，仅 `aria-label` = `Their Keel address` /「对方的 Keel 地址」（`newChat.addressLabel`，2027-01-02 起；原 `My Keel address` 随本人分享区移除）；占位 `“Paste to recognize” or enter address` /「「粘贴识别」或手动输入 Keel 地址」。Step 1 命中本人地址时不走查询，字段下方渲染 `.new-chat-self`（`role="alert"`、`id="keel-new-address-self"`，`aria-describedby` 指向它；不置 `aria-invalid`，输入变更即清除；样式见 §6.13）。

### 6.5 卡片与列表行

- 设置分组 `.settings-card`：`1px solid var(--line)`、14px 圆角、`--surface` 底、`overflow: hidden`、`margin-bottom: 18px`；分组标题在卡外。
- 设置行 `.settings-row`：左右 `16px`、上下 `16px`、`gap: 6px`；行间分隔线由 `::after` 绘制（`1px`、`--line`），普通行左起 `16px`，带图标徽章的行左起 `54px`（与文字左缘对齐）；主标签 17px 500，右侧值 15px `#767A82`（最长 150px 单行省略），可进入行在右侧显示 `--accent-ink` 的 chevron（20px）。
- 设置行左侧图标 `.settings-row-icon`（2026-12-30，同日去底色放大；2026-12-31 起颜色与右侧值文字一致）：设置根页全部行与锁定与密码、外观、关于子页列表行统一在标签前放 28×28px 无底色图标槽（`--settings-value #767A82` 22px 线性图标，不设透明度，与右侧灰色值文字同色，来自 `SettingsIcons.tsx`，与标签间距 10px）；会员行用同尺寸 `.vip-icon` 图标槽（`--warn-ink` 皇冠，无底色，不设透明度）。
- 设置页会员行 `.settings-row.membership-row`：`min-height: 72px`（高于普通行），左侧 28×28px `.vip-icon` 图标槽（`--warn-ink` 皇冠图标，无底色，不设透明度，与标签间距 10px）。
- 危险行 `.settings-row.danger`：标签与 chevron 用 `--danger`，值仍保持 muted。
- 会员值/日期用 `--warn-ink`（600）；普通值不能染成强调色。
- 会话列表行 `.convo`：`padding: 14px 16px`、`gap: 12px`、行高约 76px，主区 `.convo-main` 间距 1px；头像 `.avatar` 48px 圆形无描边；右侧时间 `.convo-meta .tiny` 12px 等宽数字，颜色与锁定页副标题一致（`--lock-subtitle`：深色 `var(--text-muted)`、浅色 `#767A82`）；`.chats-list:first-child` 用 `margin-top: -16px` 抵消滚动区内边距，首行与后续行等高并紧贴页头/原生导航栏（上方有请求横幅/错误卡/检查条时不抵消，避免列表盖住提示框底边）；行分隔线用 `.convo::after` 绝对定位（`left: 76px` = 16px 内边距 + 48px 头像 + 12px gap，`right: 0`，`height: 1px`，`--convo-separator`；浅色 `#F1F1F2`，深色沿用 `--line`），起点与 `.convo-name-text` 左缘对齐；左滑动作面板与确认弹层遵循 `ui.md` §2.11 与 `chats-swipe-actions-*` 文档。
- 资料/联系人卡片使用 14–15px 圆角 + 细边 + `--surface`，与设置卡同语言。

### 6.6 弹层：sheet 与 dialog

| 类型 | 规格 |
|---|---|
| 底部 sheet `.sheet` | 挂 `.sheet-wrap`（`position: fixed; inset: 0; z-index: 30`，`--scrim` 遮罩，底对齐）；`border-radius: 20px 20px 0 0`、`--sheet-bg`、`border-top: 1px solid var(--border-control)`、`max-height: 82%`、`padding: 16px 16px calc(22px + var(--keel-safe-bottom))`；标题 20px / 600；带拖拽柄的行 `.sheet-handle` |
| 居中对话框 `.dialog` | 挂 `.dialog-wrap`（`position: fixed; inset: 0; z-index: 31`，`--scrim-dialog`，居中，`padding: 24px`）；`border: 1px solid var(--border-control)`、16px 圆角、`--dialog-bg`、`padding: 18px`、`gap: 12px`、`max-height: calc(100dvh - 48px)`；标题 20px / 600，正文 13px muted、行高 1.55；按钮纵向排列、`gap: 8px`，主/次按钮 `min-height: 48px`（iOS 44px）；确认类对话框 `max-width: 320px / 360px` |
| 动作面板 `.sheet.sheet-dock` | 复用底部 sheet 视觉；`.dock-group-card` 卡片 + `.dock-row` / `.dock-option` 行；危险项 `.dock-row.danger` 用危险色；带 `--keel-safe-bottom` 底部内边距。`+` 菜单 `.sheet.sheet-dock.new-chat-menu`（2027-01-02）：`.sheet-wrap[role="dialog"]` 遮罩点击（仅 `target === currentTarget`）关闭，`.sheet-head` 标题 `New chat` + 右侧关闭 `.ghost[data-native-close]`，选项列表 `.dock-group.new-chat-menu-list[role="menu"]` 两个 `button.dock-option.new-chat-menu-option[role="menuitem"]`（我的信息 / 添加对方，图标 20px 描边 `--accent-ink`，微调限定 `.new-chat-menu` 作用域）；桌面 ≥900px 居中卡片（`max-width: 480px`、16px 圆角、`--border-control` 描边、`margin: 0 auto 24px`） |

- 任何弹层必须挂到页面/视口的顶层，不能被 tab 栏覆盖仍可点；焦点管理用 `dialogFocus.ts`，返回/返回键顺序为「对话框 → 子页 → 根 tab → 退出」。
- 模态遮罩不可透点，点击遮罩关闭规则按交互文档执行；破坏性确认默认焦点在取消。

### 6.7 聊天页

- **消息行与气泡**：外层 `.msg-row`（`max-width: 78%`、`display: flex; flex-direction: column`）负责左右对齐与连续消息间距 `.msg-row.grouped { margin-top: -4px }`（实际间距 12px，普通组间 16px）；气泡 `.msg` 占满行宽上限、`padding: 10px 12px 8px`、16px 圆角、17px / 1.45、气泡内 `gap: 0`，尾部角 6px（自己的右下、对方左下）；文本/图片/语音与发件箱气泡共用。
  - 对方 `.msg.them`：`--msg-them-bg` 底（深色 `--surface-2`、浅色 `#EDEEEF`），无边框。
  - 自己 `.msg.me`：`--msg-me-bg` 底（深色与浅色均为 `#54EFD1`），文字与语音控件用 `--on-accent`（深色海军蓝），无边框。
  - **图片气泡**：`.msg-media` `max-width: 150px`、`max-height: 200px`（按原始宽高比收缩，小图保持原宽），发送中骨架/占位同宽 150px；自己发送的**纯图片**（无 caption）气泡透明无内边距（`.msg.me:has(.msg-media):not(:has(> .msg-caption)) { padding: 0; background: transparent; }`），带 caption 时保留气泡底。
  - 系统行 `.msg.system`：居中、13px、`--text-faint`、透明无边框、不可交互，时间留在行内 `.foot`。
- **消息长按菜单 `.msg-menu`**：贴近被按气泡的浮动玻璃卡片（不再是底部 sheet）。`.msg-menu-layer` 透明全屏层（`position: fixed; inset: 0; z-index: 30`）；`.msg-menu` `position: fixed`、`width: max-content`、`min-width: min(var(--msg-menu-width, 184px), calc(var(--msg-menu-vw, 100vw) - 24px))`、`max-width: calc(var(--msg-menu-vw, 100vw) - 24px)`、`max-height: calc(var(--msg-menu-vh, var(--keel-vv-height, 100dvh)) - 24px)`、`overflow-y: auto`、`padding: 4px 0`、`1px solid var(--menu-glass-border)`、`22px` 圆角、`--menu-glass-bg` 底、`backdrop-filter: blur(28px) saturate(1.8)`、`0 14px 34px var(--shadow), 0 2px 8px var(--shadow)`；无标题/Close/时间头。菜单项多行 `Reply / Copy / Copy image（仅图片消息）/ Info / Copy address（仅入站已落库）`（outbox 仅 `Copy`，图片时加 `Copy image`）：`.msg-menu-item` `min-height: 48px`、`padding: 0 16px`、`gap: 10px`、左对齐、`16px/500` `--text`、20px `--text-muted` 图标（`stroke-width: 1.7`、圆头、`aria-hidden`）、`border-radius: 0`；第 2 行起 `::before` 1px `--menu-glass-border` 分隔线（`left/right: 16px`，`pointer-events: none`）；`:active:not(:disabled)` `--surface-2`、`:disabled` `opacity: 0.4` + `aria-disabled="true"`（仍占行位、不可聚焦）、`:focus-visible` `2px solid var(--focus-ring)`、`outline-offset: -2px`；标签 `overflow-wrap: anywhere` 不截断。失败提示行 `.msg-menu .report-error`（`role="alert"`，`--danger-ink` 12px/1.45/600，顶部 1px `--menu-glass-border`，限宽换行）。定位由 `placeMessageMenu` 计算：气泡水平居中、上方优先（`gap 4px`）、上方放不下放下方、仍放不下夹紧 `12px` 视口边距并内部滚动；缺锚点（零尺寸）时居中；估高 `itemCount × 48 + 8`（入站图片 5 项 248 / 实测 250；出站图片 4 项 200 / 202；outbox 图片 2 项 104 / 106；outbox 单项 56 / 58），渲染后以实测尺寸替换。**Copy image（2027-01-02，修订 60；修订 62 回填 MIME 与签名）**：仅 `attachments[0].kind === "image"`（outbox `kind === "image"`）显示，位于 Copy 之后、Info 之前；仅气泡当前显示的图片已就绪可点（已落库 `viewWithLocalCopy(downloads[previewId], seed)?.phase === "ready"`，`previewId = previewMediaId ?? mediaId`，seed 受 `staleSeeds` 约束；outbox `path = previewPath ?? source?.path` 与 `mime = previewPath ? "image/jpeg" : source?.mime` 同时非空），复制源取就绪状态 `ready.path` + `mime`（`MediaDownloadState.ready.path` / `LocalMediaSeed.path`，`viewWithLocalCopy` 透传；outbox `path = previewPath ?? source?.path`，MIME `previewPath ? "image/jpeg" : source?.mime`——`previewPath` 为 JPEG 预览 → `image/jpeg`，仅回退 `source.path` 才取 `source.mime`——二者同时非空；UI 适配器位置参数 `writeImageToClipboard(path: string, mime: string): Promise<boolean>`，壳命令 `clipboard_write_image({ path, mime })` 对象参数；壳侧白名单 `received/**`、`drafts/**`），未就绪/下载中/失败/过期不可用禁用；图标为 `CopyImageIcon`（20px 线性：复制双层方框 + 方框内山与太阳）；成功关菜单 + `.ob-toast[role=status]` `report.imageCopied`（`Image copied.` /「图片已复制。」），失败就地 alert `report.imageCopyFailed`（`Couldn’t copy this image.` /「复制图片失败。」）。既有 Copy 语义不变（带 caption 图片复制 caption 文字，纯图禁用）。长按 450ms 触发，信封态不渲染气泡也不弹菜单；200% 字号行高仍 48px、菜单随文案变宽至 `vw − 24px` 后换行，不截断、不横向溢出。
- **气泡外时间 `.msg-meta`**：在气泡下方、气泡外部显示时间（自己的气泡后附带 `.msg-status` 送达/失败状态），11px、`--text-muted`、`gap: 4px`、`margin-top: 4px`、时间 `.msg-time` 不换行；仅连续同发件人一组的最后一条（`tail`）显示时间，前面的连续消息不显示时间（自己的状态图标仍逐条保留），无内容的 `.msg-meta` 不渲染；发件箱连续气泡同样仅在最后一条显示时间；对方行 `.msg-row.them .msg-meta` 左对齐（气泡左下角），自己行右对齐（气泡右下角）。失败消息的 Retry 按钮位于气泡左侧、与该气泡垂直居中（`.msg-line` 横向 flex、`align-items: center`、`gap: 8px`；重试按钮 44×44 命中区）。
- **消息状态 `.msg-status`**：14×14 图标固定在最右侧位置（`MessageStatusIcon`，16 viewBox，stroke 1.75）；发送阶段（`sending`）仅显示环形 loading（淡色轨道 + 弧线）旋转、不显示状态文字，`sent` 单勾、`delivered` 双勾、`failed` 为红色实心圆底（`fill="currentColor"`）+ 白色感叹号 `!` 并用 `--msg-status-failed-ink`（600）、`expired` 用 `--msg-status-expired-ink`；失败/过期时状态文字放在图标之前；`wrap` 版最大宽度 `min(190px, calc(100% - 34px))`。
- **系统提示条 `.notice`**：`margin: 8px 16px 0`、`padding: 8px 10px`、10px 圆角、`--surface` 底、13px muted；`.pending` 用 `--accent-dim` 底 + `--accent-ink`。
- **连接横幅 `.connection-banner`**：固定警告色一行，`min-height: 52px`、`padding: 10px 16px`、`--warning-dim` 底、`--warning-border` 下边、`--warning-ink` 字 17px 600；armed 态用 `--warning-dim-armed`；无按钮/倒计时/动画（spinner 除外）。仅在聊天列表（Chats 根页）顶部显示；进入会话详情、消息请求、New chat、Settings 等页面时隐藏（`bannerVisible` 受 `AppTabs` 上报的 `chatsRootActive` 限定）。
  - **位置**：iOS 原生导航栏可见时位于原生页头下方（`.keel-app` 预留 `--keel-native-nav-h`）；Android、桌面与 iOS 回退等 Web 页头平台由 `html:not(.keel-native-nav-visible)` 规则把横幅绝对定位在页头正下方——`.chats-head` / `.settings-head` 下 57px（56px + 1px 边），`.chat-head` 下 53px（52px + 1px 边），`.content > .chats-head` 下 73px（内容区内 16px 缩进），`z-index: 6` 高于 `.tab-overlay`（5）避免聊天/新建等覆盖层挡住横幅。页头同时增加横幅高度（52px）的底部内边距让位（`.chat-head` 为 `calc(7px + 52px)`），内容从横幅下方开始，不遮挡。
- **composer**：`padding: 10px 12px`、上分隔线；输入胶囊 `border-radius: 24px`、`--input-bg`（浅色 `#EDEEEF`）、**无边框**；输入区 16px、`min-height: 44px`、`max-height: 132px`，且 `.composer-input:focus` 不带内嵌 `box-shadow`/`outline`；加号/麦克风 36px（胶囊内麦克风 44px，麦克风图标 22px），加号按钮边框 2px 且边框色与图标同用 `--text`、用 24px 圆头描边 SVG（`stroke-linecap: round`）、`--text`（浅色即主题黑 `#0B1220`）且 members-only 不再降低不透明度、边框保持实线，发送 42px 圆 `--accent`（`::after` 命中区 44px）、内部 26px 圆头描边 SVG（长竖线 + 窄箭头）；麦克风 members-only 不再画虚线边框/轮廓；录音态 `.rec-panel` 16px 圆角、`--accent-dim` 底、`--accent-border-strong` 边；语音路由按钮 `.voice-route` 无边框无底色、图标 22px（触控仍 ≥44px）。
- **新消息提示 `.new-messages`**：胶囊、`min-height: 44px`、`--surface-2` 底、`--accent-ink` 字 13px、`0 4px 14px var(--shadow)`。
- **图片发送预览确认 sheet `.media-draft-sheet`**：单图选定后弹出内容自适应高度的底部 sheet（2026-12-31 用户反馈近全高太高，改为按内容高度贴底）——`.sheet-wrap.media-draft-wrap` 用 `--scrim` 遮罩并留顶部 `calc(env(safe-area-inset-top, 0px) + 8px)` 作为最大高度约束；`.sheet.media-draft-sheet` `display: flex; flex-direction: column; max-height: 100%`（无 `min-height`，高度随内容）、20px 顶圆角、无顶边、`--media-sheet-bg`、`padding: 22px 24px calc(24px + var(--keel-safe-bottom, 0px))`。左上标题「发送到当前聊天 / Send to current chat」15px/700 `--text`；`.media-draft-preview` 居中、`margin-top: 24px`，图片 `max-height: 136px`、`max-width: 100%`、`object-fit: contain`；`.media-draft-actions` 居中、`gap: 16px`、`margin-top: 24px`，左「取消」右「发送」，两按钮 `120×48px`、10px 圆角、17px/600（取消 `--media-cancel-bg` + `--text`，发送用应用主色 `--accent` + `--on-accent`，离线禁用）。`picking` / `failed` 仍用内联 `.media-draft` 卡片与重试/关闭；返回键、Escape、点图与取消均取消草稿并清理临时文件。
- **Quiet Dock / 附件菜单 / 消息操作**：沿用底部 sheet 与 `.dock-*` 组件；具体交互见 `ui.md` §2.15 与 `prototype.md` §4.9。

### 6.8 空状态、提示与徽标

- 空状态：居中，主标题 17px 600、说明 17px、操作区 `.empty-actions` 宽 `max-width: 260px`、纵向 `gap: 10px`；按钮 `.empty-cta` 用 `.primary`/`.secondary`。Chats 空态主按钮「添加对方」+ 次按钮「我的信息」（2027-01-02 起），不放地址/二维码。
- 顶部通知条 `.network-notice`：`--surface-2` 底、`--line-strong` 下边、13px muted；与连接横幅同样位于 Web 页头下方，页头预留 61px 底部内边距（44px 按钮 + 16px 内边距 + 1px 边）。
- Toast / inline 反馈：导出页 `.export-toast` 用 `--accent-dim` 底 + `--accent-border`（失败用危险 token）；错误文案 `--danger-ink`，成功/进行文案 `--accent-ink`。
- 徽标 `.badge`：胶囊、11px 600 大写、`--line-strong` 边 + `--surface-2` 或透明底；`.badge.signal` 用 `--accent-ink` 描边文字；请求入口 `.request-banner .badge` 固定 `min-width: 24px; height: 24px; padding: 0 6px`、13px/600、`letter-spacing: 0`，`--warning` 实底无边框 + 白色数字（浅色对比度 3.65:1，属有意例外，见 §8.3），单位数保持正圆、多位数自然变胶囊，位于横幅右侧，其后保留独立的 `›` 箭头 `.request-chevron`（20px、`--text-muted`、无「查看」文字）；`.badge.pending` 用 `--accent-dim`；`.badge.expired` 用 muted。
- 开关 `.switch`：44×26 轨、18px 滑块、`--surface-2` 底；开启时 `--accent` 填充 + `--accent-ink` 边、滑块 `--on-accent` 且平移 18px；过渡 180ms。
- 分段/选项 `.choice`、`.auto-lock-option`、`.appearance-option`：选中时 `--accent-ink` 描边/文字 + `--accent-dim` 底（或加粗），未选中 `--text-muted`。

### 6.9 锁定页（LockScreen）

- 布局：`.lock-screen` 满高网格三行（上弹性 / 表单 / 下弹性），左右 `24px`，居中；背景 `--bg` + `::before` 两层径向渐变环境光（`--lock-glow-1` / `--lock-glow-2`，`filter: blur(56px)`）。
- 图标：`locked-icon@2x/@3x.png`，视觉 `55×92px`，`margin-bottom: 26px`，`filter: var(--lock-icon-filter)`（深色反白、浅色原色）。
- 文案：标题 22px / 700 / `letter-spacing: -0.01em`（zh-Hans：`Keel已被锁定`）；副标题 17px、`--lock-subtitle`（`输入密码以继续`）；输入框占位 `请输入密码`。
- 表单：宽 `min(302px, 100%)`、`gap: 14px`；**输入框复用全局无边框 / 6px 圆角 / `--input-bg` 填充样式**（浅色 `#EDEEEF`、深色 `rgba(233,244,242,0.055)`），仅叠加锁定页覆盖：48px 高、`padding: 0 16px`、16px 字、文字与占位居中（占位 16px `--lock-placeholder`）、聚焦内嵌 1px `--lock-focus-ring` 环；**解锁按钮直接复用全局 `.primary`**（6px 圆角、`--accent` 底、`--on-accent` 字、17px 600、`min-height: 44px`，Android 48px），无 `.lock-main .primary` 专用覆盖。
- 键盘打开：`.lock-screen` 改为 `grid-template-rows: auto auto minmax(0, 1fr)` 且 `overflow-y: auto`，头部靠上不被裁切。
- 锁定页是**跟随主题**的表面（`systemBars.ts` 中 `lock` 为 `theme` 层，防御层 120），不是固定暗面；`FLAG_SECURE` 保护与视觉无关。
- 守卫测试：`lockScreenLayout.test.ts` 锁定图标 55×92、标题 22px、表单宽 302px、输入框复用全局无边框 6px 填充样式并叠加锁定页覆盖、解锁按钮为全局 `.primary`（6px 圆角）、键盘布局与中文文案。

### 6.10 会员页（Brass 范围）

> **2027-01-02 重设计覆盖（`membership-page-redesign-20270102.md`，实现 `8a88665`）**：会员页已改用品牌 accent 系表达选中/推荐/生效，`--warn-*` 仅留自动续订已关闭 pill / 剩余时长警示 / 冲突 alert 描边；下列 Brass 口径仅保留作历史记录，以重设计稿 §3 为准。**0.3.83 修订**：PLUS「变更方案」卡切换按钮为 `.secondary.membership-switch-btn`（`--surface-2` 实底 + `--text-muted` 1px 边（有意用法，见 §3.4）+ 左侧 20px 切换图标 + 17/600 `--text`，无右 chevron；默认/hover/pressed/focus-visible/disabled；不改共享 `.secondary`；详重设计稿 §6.1.1、§10 对比度、§14 验收要点）。**0.3.84 修订（修订 61）**：切换按钮标签改为有意两行——第一行 17/600 `--text` 操作（`switchToQuarterly`/`switchToAnnual`，en 首字母大写），第二行 14/600 `--text-body` 价格 + 周期（`planPrice` + `periodQuarterly`/`periodAnnual`），周期组 `white-space: nowrap` 整段不拆、无孤立「个月 / months」；删除死键 `switchToPlanWithPrice`；affordance 与对比度口径不变；详重设计稿 §6.1.2 与 §14（V1/V6–V10/V12–V15）。

- 仅会员/付费场景使用 Brass token：`--warn`、`--warn-ink`、`--warn-dim`。
- `.membership-card`：14px 圆角、`--line` 边、`--surface` 底、`padding: 15px`；`.plus` 用 `--warn-ink` 边 + `--warn-dim` 底；`.membership-title` 28px 700；`.membership-badge` 11px 600 大写、胶囊、`letter-spacing: 0.06–0.08em`；`.membership-badge.plus` 用 `--warn-ink` + `--warn-dim`。
- 方案卡 `.plan-card`、价格与推荐标签同样使用 warn token；其他页面不得借用 Brass 做装饰。
- 具体状态与文案口径见 `ui.md` §6.3、`membership-v4-handoff-20261221.md` 与各高保真文档；页面结构由 `MembershipPage.tsx` / `MembershipPaywall.tsx` 承载。

### 6.11 会话结束页（SessionEndedScreen）

- `.ended-screen`：`padding: 44px 24px calc(34px + var(--keel-safe-bottom))`、`--bg` 底；品牌行 `.ended-brand`（17px 600）；`h1` 28px / 700 / 行高 1.25 / `letter-spacing: -0.01em`；正文 17px / 1.6、`--text-body`、`max-width: 34em`；进度卡/错误卡 12px 圆角、`--surface` 底、`--line` 边；主操作固定在底部纵向排列。
- `.ended-error`：底色 `--danger-alert-bg`、文字与框内 `strong` 用 `--danger-alert-ink`（对比度例外见 §8.3）。

### 6.12 首启与助记词（Onboarding）

- **顶部导航**：`.ob-top`（`display: flex; align-items: center; gap: 10px; min-height: 32px; margin-bottom: 10px`）左侧为返回图标按钮（步骤 > 1 时显示 `.icon-btn.ob-back`：无边框透明底、24px `BackIcon`、`aria-label` = `Back` /「返回」，视觉 32×32、命中区 iOS/桌面 44px / Android 48dp；步骤 1 无返回），右侧为步骤号 `.ob-step`（12px `--text-muted`，`margin-left: auto`，如 `2 / 4`）。
- **进度条与品牌**：`.ob-bar` 在导航行下方（`margin-bottom: 46px`），`.progress` 高 1px、`--line` 轨、`--accent-ink` 填充；`.ob-brand` 在进度条下方（K 图标 `.brand-mark` 26×26、2px `--accent-ink` 边、8px 圆角 + 17px/600 品牌名，`gap: 10px`、`margin-bottom: 12px`）。
- **底部动作区 `.ob-actions`**：`padding: 10px 16px`、`background: var(--bg)`、纵向 `gap: 8px`、**无顶部分隔线**；只放主/次操作（`Continue` / `Start` / `Copy` / `I wrote it down`），不再有底部 Back 文字按钮。
- **助记词展示 `.word-grid`**：3 列等宽 `grid-template-columns: repeat(3, 1fr)`、`gap: 8px`、`margin: 12px 0`；`.word` 卡片 `min-height: 42px`、`border: 0`、12px 圆角、15px、`--confirm-option-bg` 底、`overflow-wrap: anywhere`，序号 `b` 11px/600 `--text-faint`；≤359px 宽时字号 14.5px 保 3 列。
- **抄写确认 `.confirm-block` / `.confirm-row`**：区块 `margin-bottom: 12px`、提示 `.tiny` `margin-bottom: 8px`；`.confirm-row` 2 列等宽 `gap: 12px`、`margin: 8px 0 16px`；选项 `.word` `min-height: 44px`（Android `48px`）、`border: 0`、11px 圆角、15px、`--confirm-option-bg` 底；选中 `.selected` 用 `--confirm-option-selected-bg`（`#54EFD1`）+ `--on-accent` 字。
- **导入短语**：lede “Paste or type your recovery phrase.”；`#keel-import-words` 默认 `rows={2}`（两行）、随内容自适应增高、无聚焦环（见 §6.4）；点击字段弹出原生粘贴卡（见 §6.4、§9），粘贴仍走受控 textarea 的 `onChange`；不设自定义 Paste 按钮；词数 helper 三态（空 / 非法计数 / 合法 `12 words ✓`）与 `role="alert"` 错误行保持原逻辑。

### 6.13 新建聊天页（添加对方 / Add someone）与我的信息页（My info）

- **整体（2027-01-02 入口收敛）**：全屏子页（页头返回 + 标题随步骤变化：Step 1 `Add someone` /「添加对方」、Step 2 `Send request` /「发送请求」，隐藏底部 tab），`.new-chat` 纵向 `gap: 16px`。两步字段（地址 → 首条消息），但**无步骤条 / lede / 副标题 / Paste 按钮**；Step 1 地址框无可见 label 与 Required，仅 `aria-label` 与占位文案（见 §6.4）。入口：Chats 页头 `+` 菜单选「添加对方」、Chats 空态主按钮「添加对方」、消息链接预填；Chats 页头原左侧分享图标已删除（`chats-share` 不存在）。
- **Step 1 地址输入容器 `.new-chat-address-field`**：`--input-bg` 底、6px 圆角、`display: flex; align-items: center; gap: 8px; padding-right: 2px`；左侧多行自适应 `textarea#keel-new-address`（`rows={1}`、`enterKeyHint="next"`、透明无底、无聚焦环、`word-break: break-all`、剥除粘贴换行；见 §6.4），右侧内嵌主按钮 `.primary.new-chat-next`（`width: auto; height/min-height: 43px; padding: 0 12px; border-radius: 6px; font-size: 14px; white-space: nowrap`，空地址或查询中禁用；查询中显示 `Checking address…` /「正在检查地址…」，否则 `Next` /「下一步」）。地址 helper 与错误共用字段下同一槽位（错误 `role="alert"`、`aria-invalid` / `aria-describedby`）。Enter 等价点击 Next（忽略 IME 组字）；点击字段在 iOS / Android 弹出原生粘贴卡（见 §9）。
- **扫码入口 `.new-chat-scan`**：位于地址行下方独立整行的列表行按钮——`min-height: 80px`、`margin: 8px 0 32px`、`padding: 18px 14px 18px 10px`、`1px solid var(--line)`、14px 圆角、`--surface` 底、`:active` `--surface-2`、禁用 `opacity: 0.55`；左侧 `.new-chat-scan-icon` 28×28 盒内 26px `ScanFrameIcon`（`--accent-ink`、描边 1.8 圆头），中间 `.new-chat-scan-title` 16px/600 `--text` + `.new-chat-scan-sub` 13px `--text-muted`（`gap: 2px`），右侧 `.new-chat-scan-chevron` `›` 20px `--accent-ink`；仅 `scanEntryAvailable` 时渲染，查询中禁用。
- **Step 1 本人地址拦截 `.new-chat-self`（2027-01-02；替代原页内分享区 `.new-chat-share-block`）**：输入为本人地址时 Next 不查询、不前进；字段下方渲染 `div.new-chat-self[role="alert"]#keel-new-address-self`——纵向 `align-items: flex-start`、`gap: 2px`、`padding: 10px 12px`、`1px solid var(--line)`、12px 圆角、`--surface-2` 底；说明 `.new-chat-self-text` 14px/1.55 `--text-body`（`newChat.ownAddress`：`This is your own Keel address. Share it so others can add you.` /「这是你的 Keel 地址，请分享给朋友，让他们添加你。」）；动作按钮 `.new-chat-self-action`（15px/600 `--accent-ink`、无边框无底色、`min-height: 44px`、`padding: 0 2px`、文案 `View my info` /「查看我的信息」）调用 `onViewMyInfo` → `pushShareAddressPage`（压栈，返回后保留草稿）。输入变更即清除拦截态；不置 `aria-invalid`。原 `.new-chat-share-*` 样式、`ShareAddressCard.tsx` 与 `newChat.sharePrompt` / `newChat.shareHint` 文案键已删除。
- **我的信息页 `.page.my-info-page`（2027-01-02；`ShareAddressScreen.tsx` 演进，原 Share your address 子页）**：全屏子页（`.chats-head` 返回箭头 + 标题 `My info` /「我的信息」）；页面底 `--share-address-bg`（深色 `#0b1220` / 浅色 `#F7F9F8`；`.keel-app:has(.my-info-page)` 同步）。内容 `.content.my-info` 纵向居中 `gap: 16px`、`padding: 16px 16px 32px`；卡片 `.my-info-card`（`width: 100%`、`max-width: 340px`、`padding: 20px 16px`、`gap: 8px`、`1px solid var(--line)`、16px 圆角、`--surface` 底）内含：56px 圆头像 `.my-info-avatar`（`1px solid var(--line-strong)`）、昵称 `.my-info-name` 17px/600（`peerTitle(profile?.nickname, ownAddress)`）、标签 `.my-info-label` 12px `--text-muted`（`My Keel address` /「我的 Keel 地址」）、完整地址 `.my-info-address.mono`（`--input-bg` 底、8px 圆角、`padding: 8px 10px`、13px/1.55、`word-break: break-all`、`user-select: text`，**以 `displayAddress(ownAddress)` 大写显示**，复制仍用规范小写 `ownAddress`）、220×220 二维码 `.qr-frame.my-info-qr`（透明底、`aria-hidden`、模块 `fill: var(--text)`、`<AddressQr value={ownAddress} />`）、说明 `.my-info-lede`（13px/1.55 `--text-muted`、`max-width: 260px`，`shareAddress.lede`）。动作区 `.my-info-actions` 纵向 `gap: 10px`、`max-width: 340px`：主按钮 `button.primary`「复制地址 / Copy address」+ 次按钮 `button.secondary`「保存二维码 / Save QR」，`min-height: 48px`、允许折行（`white-space: normal; overflow-wrap: anywhere`）；状态行 `.my-info-status[role="status"][aria-live="polite"]`（`min-height: 18px`、13px/1.5 `--text-body`、居中）。加载态 `.hint.my-info-loading[role="status"]`（`profile.loading`）。**无扫码入口、无三枚圆形按钮、无分享图标**。
- **Step 2 收件人摘要 `.new-chat-recipient`**：`min-height: 56px`、`padding: 10px 12px 10px 14px`、`1px solid var(--line)`、12px 圆角、`--surface` 底、`gap: 12px`；左列 `.new-chat-recipient-text`：`To` 12px `--text-muted` + `shortAddress(resolvedAddress)` 15px/600 单行省略；右侧 `.new-chat-edit` 文本按钮 15px/600 `--accent-ink`、`min-height: 44px`。`First message` 字段保留可见 label + Required、请求语义说明 `.new-chat-note`、`Send request` 主按钮与 `min-height: 18px` 提示槽（空态显示 `sendHint`，有内容时隐藏但保留占位）；首条消息超限提示走 `.composer-limit`。

### 6.14 修改密码页（Change password）

- 三级整页：当前密码 / 新密码 / 确认三字段 + 字段提示；动作区仅保留全宽主按钮 `Save`（`primary`），**不再有 `Cancel` 次按钮**；返回页头或系统返回等价取消并丢弃输入。错误行位于动作区上方（`role="alert"`），提交中字段只读、Save 禁用。

---

## 7. 图标与品牌资产

### 7.1 界面图标

- 一律内联 SVG，不引入图标字体或外部图标库。
- 默认规格：`viewBox="0 0 24 24"`、`fill="none"`、`stroke="currentColor"`、`stroke-width="1.8"`、`stroke-linecap="round"`、`stroke-linejoin="round"`；颜色由父级 `color` 控制（强调色用 `--accent-ink`，普通用 `--text` / `--text-muted`，危险用 `--danger`）。
- `aria-hidden="true"`、`focusable="false"`；图标按钮必须由外层按钮提供本地化 `aria-label`。
- tab 图标 24px、描边 1.8；消息状态图标 `MessageStatusIcon.tsx` 为 16 viewBox、显示 14×14、描边 1.75；New chat 图标 `NewChatIcon.tsx` 是品牌填充式气泡加号，使用 `fill="currentColor"`，不要改回线性图标。
- 图标语义保持线性风格统一，不混用实心与线性（品牌填充图标 New chat 是唯一约定例外）。

### 7.2 品牌 Logo 与启动图标

- 规则、尺寸、禁止项、几何参数与导出清单见 [brand.md](brand.md) §2–§6。要点：
  - 唯一源文件是 `design/logo/*.svg`；改主标只改 SVG，再用既有导出流程重导出 PNG/ICO/ICNS，不要直接改 PNG。
  - 主标**不加**渐变、阴影、描边或其它颜色；青色只用于 chevron；字标是自定义路径，不用界面字体重排。
  - 最小尺寸 24px（16px 仅 favicon）；四周留白至少一个竖条宽度（1024 母版约 143px）。
  - Android：传统 `ic_launcher` / `ic_launcher_round` 覆盖 mdpi 48 / hdpi 72 / xhdpi 96 / xxhdpi 144 / xxxhdpi 192；自适应前景/背景/单色层源图 1080，按密度导出 108 / 162 / 216 / 324 / 432；前景 glyph 在 66dp 安全圆内，缩放 0.7663；单色层供 Android 13+ 主题图标。
  - iOS：1024×1024 满幅不预切圆角；macOS：1024 圆角方、四周 80px 留白；Windows：ICO 16–256。
- 守卫测试：`packages/ui/test/androidLauncherIcons.test.ts`（Android 各密度图标与自适应层）、`packages/ui/test/avatar*.test.ts`（头像资源）等。
- 启动页背景色跟随系统：iOS `LaunchBackground.colorset`（Any `#FFFFFF` / Dark `#0B1220`）；Android `values/colors.xml` 与 `values-night/colors.xml`；图标底色固定 `#0B1220`。

---

## 8. 主题与原生系统栏

### 8.1 主题偏好与生效

- 三态：`system`（默认）/ `light` / `dark`；设置入口「设置 → 通用 → 外观」，文案 `System / Light / Dark`、`跟随系统 / 浅色 / 深色`。
- 存储：`localStorage` 键 `keel.theme.v1`（本地设备，不同步账号/服务端；登出、删除账号、清理缓存后回退 `system`）。
- 解析与写入：`theme.ts` 把有效主题写到 `<html data-theme="light|dark">`；`system` 时监听 `matchMedia("(prefers-color-scheme: light)")`，手动选择后解绑系统监听。
- CSS 结构：
  1. `:root` 定义深色（默认），带 `color-scheme: dark`；
  2. `:root[data-theme="light"]` 覆盖浅色 token，带 `color-scheme: light`；
  3. `@media (prefers-color-scheme: light) { :root[data-appearance="on"]:not([data-theme]) { … } }` 首帧兜底；`data-appearance="on"` 由 `initTheme()` 写入（正常路径），兜底块 token 与浅色块逐项一致（不含 `color-scheme`）。
- 首帧防闪烁：`packages/ui/index.html`、`client/ios/index.html`、`client/android/index.html` 头部各有一段同步内联脚本，在样式绘制前读 `keel.theme.v1` 与 `prefers-color-scheme: light`，写入 `data-appearance` 与 `data-theme`。三处脚本必须与 `settingsSections.ts` 的 `APPEARANCE_SETTING_ENABLED`、Android `values/bools.xml` 的 `keel_appearance_enabled` 同步（`themeBootstrap.test.ts` 跨壳断言）。
- 关闭分支 `forceDarkAppearance()` 只作防御与单测注入，不是正常路径。
- 原生启动首帧跟随系统（Android DayNight、iOS `LaunchBackground`），随后 Web 首帧按存储偏好切换。

### 8.2 系统栏与固定暗面同步

- `packages/ui/src/systemBars.ts` 汇总当前主题与已注册表面，取最高层决定系统栏 `{ dark }`：
  - `viewer`：`fixed-dark`，层 60；
  - `scan`：`fixed-dark`，层 32；
  - `lock`：`theme`，层 120（仅防御，锁定页本身跟随主题）。
- 下发通道：共享 UI → `platform.setSystemBars({ dark })`。
  - Android：`KeelSystemBars.kt` 根据 `dark` 画 `#0B1220`（浅色图标）或 `#FFFFFF`（深色图标）系统栏与窗口背景；`MainActivity.kt` 读取 `R.color.keel_navy` / `R.color.keel_light_background`；`values/colors.xml` 与 `values-night/colors.xml` 控制启动首帧。
  - iOS：`ThemeBridge.mm` / `theme.rs` 经 WKWebView script message `keelSystemBars` 更新状态栏与窗口底色；`NativeChromeBridge.mm` 用 `dark` 切换原生导航栏/tab 的 `overrideUserInterfaceStyle`，用 `accent` 设置 `tintColor`，Scanner 预览期间保留扫描层自管。
- 新增“固定暗面”页面时必须：在 `systemBars.ts` 注册一个 `fixed-dark` 表面并给层级；CSS 规则以固定 token 命名（`.viewer*` / `.scan-*` 等）；在 `contrast.test.ts` 的固定面清单中同步。

### 8.3 对比度要求

- 文字对背景 ≥ 4.5:1（WCAG AA）；UI 控件/边界 ≥ 3:1。
- 浅色主题关键值：`--text #0B1220`、`--text-muted #52616B`、`--text-faint #5F6E78`、`--accent-ink #0B6E66`、`--warn-ink #8A5A0B`、`--danger #B42318`、`--border-control #7A8791`（对白底 3.68:1）、`--focus-ring #0B6E66`。
- 固定深色面各自在其暗底上满足对比度（`contrast.test.ts` 单独断言）。
- 有意例外（2026-12-28 用户确认）：`--danger-alert-ink #EB2E48` 在 `--danger-alert-bg`（`rgba(235,46,72,0.1)`）叠于 `--bg` 上时，深色 4.19:1、浅色 3.62:1，低于 4.5:1；因用户明确指定该配色，保留原值并记录为例外，`contrast.test.ts` 钉住该组实测比值，不加入 `aaPairs`。
- 有意例外（2026-12-31 用户确认）：`--warning-ink #F24554` 深色对 `--bg` 5.13:1、对 `--warning-dim` 5.16:1、对 `--warning-dim-armed` 4.93:1 达标；浅色对白底 3.65:1、对 `--warning-dim #FDE5E7` 3.05:1、对 `--warning-dim-armed #FBD3D7` 2.68:1，低于 4.5:1；因用户明确指定警告色 `#F24554`，保留原值并记录为例外，`contrast.test.ts` 钉住该组实测比值，不加入 `aaPairs`。消息请求计数徽标 `--on-warning #FFFFFF` 叠在 `--warning #F24554` 上为 3.65:1（13px/600 小字），同样因用户指定红底白字记录为有意例外。
- `contrast.test.ts` 强制：深色 legacy token 定义不变、浅色 token 与批准值一致、兜底块与浅色块一致、非固定面规则无硬编码色/legacy token、`packages/ui/src` 硬编码色白名单只允许 `devMediaAdapter.ts`。

---

## 9. 平台差异清单

| 项目 | iOS | Android | 桌面（≥900px） |
|---|---|---|---|
| 标记类 | `keel-native-nav-visible`、`keel-native-tabs-visible`（由 `NativeChromeBridge.mm` 写入） | `keel-platform-android`（`KeelApp.tsx` 按 `platform.kind` 写入） | — |
| 顶部导航 | 原生 `UINavigationBar`（标题/副标题/左右按钮由 `nativeChrome.ts` 发送；聊天页用自定义 `titleView` 显示头像 + 昵称 + 短地址并左对齐，其余页居中）；原生可见时隐藏 Web 页头 | Web 页头（`.chats-head` / `.settings-head` / `.chat-head`） | Web 页头 |
| 底部导航 | 原生 `UITabBar`（iOS 26+ Liquid Glass；`tintColor` 取 `accent`）；桥缺失回退 Web tab 栏 | Web 悬浮玻璃胶囊（280px 居中，`backdrop-filter: blur(20px) saturate(1.5)`） | 220px 左侧栏 + New chat 主按钮 + 底部地址 |
| 触控最小高度 | ≥44px（全局按钮、输入框、锁定页按钮）；锁定页输入框 48px；整页主操作、导出复制与 tab 为 48px | ≥48dp（`html.keel-platform-android` 规则统一加） | ≥44px |
| 系统栏 / 窗口底 | `ThemeBridge.mm`：状态栏图标明暗 + 窗口底色（`#FFFFFF` / `#0B1220`） | `KeelSystemBars.kt`：系统栏底色 + 图标明暗 + WebView 首帧底 | 跟随页面主题 |
| 启动首帧背景 | `LaunchBackground.colorset` Any `#FFFFFF` / Dark `#0B1220` | `values/colors.xml` 与 `values-night/colors.xml` + DayNight 主题 | — |
| 返回手势 | 左缘右滑返回（D36，仅限会话详情/新建会话/设置子页；壳侧 `UIPanGestureRecognizer` 触发共享 `backRouter`） | 系统返回键/手势走共享 `backRouter` | 点击返回 / 键盘返回 |
| 安全区 | Web 读 `env(safe-area-inset-*)` + 壳注入的 `--keel-native-*` 内边距 | `--keel-safe-bottom` 含 `--keel-nav-safe-bottom`（三键导航） | 无 |
| 键盘 | 壳调整 WebView/视觉视口，Web 加 `html.keel-keyboard-open` | `interactive-widget=resizes-content` + `html.keel-keyboard-open` | — |
| 原生桥缺失 | 回退到完整 Web 页头 + Web tab 栏（不出现空白或双栏） | 不适用 | — |
| 原生粘贴菜单（`platform.presentPasteMenu`） | iOS 16+：`UIEditMenuInteraction` 系统编辑菜单，仅一个「Paste」项（`doc.on.clipboard` 图标 + 本地化标题），`preferredArrowDirection = Up` 使卡片紧挨光标**下方**；iOS 15：无 `UIEditMenuInteraction`，改由壳绘制受控原生按钮浮层（遮罩点击关闭）。弹出前在活跃可编辑字段上打唯一令牌，粘贴时校验令牌与字段仍活跃且非 disabled/readOnly/password/`.password-input`，失败关闭（不读剪贴板）；焦点转移 / 页面隐藏 / 页面卸载时自动收起。 | Android：`KeelPasteMenu.kt` 自绘原生 Popup 卡片（圆角表面：浅色 `#FFFFFF`、深色 `#1B2638` 对应语义表面/文字/描边，Paste 图标 + 文案），**光标下方优先**、空间不足翻到上方、夹紧在可见安全区内；点击才读剪贴板并 `insertText`，同样要求绑定目标仍是活跃且非敏感的可编辑字段；`focusout`/`focusin`/外部 `pointerdown`/`visibilitychange`/`pagehide`/`popstate`/`hashchange` 自动关闭。 | 无原生粘贴桥：保留 Web 输入框的系统粘贴菜单 |

约束：

- 平台差异只允许出现在：`styles.css` 中以 `html.keel-platform-android` / `html.keel-native-*` 开头的规则、组件里的 `platform.kind` 能力判断、以及各端壳自身代码。**不要把整个页面复制成 iOS/Android 两份**。
- 新增任何依赖平台的样式，先判断能否用语义 token / 共享布局解决；确有平台差异时，Android 的 48dp 规则写在 `html.keel-platform-android` 下，iOS 原生导航让位写在 `html.keel-native-nav-visible` 下，并补对应守卫测试（`androidTabBar.test.ts`、`nativeChrome.test.ts`、`layoutRedesign.test.ts` 等）。

---

## 10. 修改指南（改哪里、怎么改）

### 10.1 改颜色 / 新增 token

1. 在 `styles.css` 的 `:root` 加深色值；在 `:root[data-theme="light"]` 加浅色值；在 `@media (prefers-color-scheme: light)` 的 `:root[data-appearance="on"]:not([data-theme])` 块里加完全相同的一行浅色值。
2. 如果 token 属于固定暗面（`--qr-*` / `--viewer-*` / `--scan-*`），只加在 `:root`。
3. 在 `contrast.test.ts` 中同步期望值表（深色 `LEGACY_DARK_TOKENS` 之外的 `LIGHT_SEMANTIC_TOKENS`、`FIXED_TOKENS` 等）与 AA 断言。
4. 用语义 token 替换调用点，不要用 legacy token（`--navy` / `--signal` / `--brass` 等）。`focus-ring` 与文字色在浅色下逐项核对对比度。
5. 跑 `node --test test/contrast.test.ts test/themeBootstrap.test.ts test/theme.test.ts`。

### 10.2 改某个页面的样式

1. 先确认它是共享 UI 还是平台专用：`packages/ui/src` 默认两端共享；只有 `client/ios/.../Sources`、`client/android/.../java` 与相关资源是平台专属。
2. 在 `styles.css`（或 `membership.css` / `sessionEnded.css`）里改对应规则；优先用已有语义 token、圆角阶梯、间距档位。
3. 同步检查浅色/深色：新增的 `:root[data-theme="light"] ...` 特例只在需要非颜色线索时使用（如 tab 选中加粗、自己气泡加强边框），不要写死色值。
4. 同步 i18n：`packages/ui/src/i18n.ts` 的 `en` 与 `zh-Hans` 都要有对应 key。
5. 补/改守卫测试：布局类改 `layoutRedesign.test.ts`、锁定页改 `lockScreenLayout.test.ts`、Android tab 改 `androidTabBar.test.ts`、图标改对应测试。
6. 若改动涉及 iOS 原生导航栏/原生 tab（标题、按钮、颜色、显隐），同步 `nativeChrome.ts` 与 `NativeChromeBridge.mm`；若涉及系统栏颜色/明暗，同步 `systemBars.ts`、Android `KeelSystemBars.kt` 与 iOS `ThemeBridge.mm`。
7. 目视验收：浅色 + 深色各一遍；涉及 Android 时装到模拟器/真机看实际渲染（注意锁定页/首启未初始化状态有 `FLAG_SECURE`，`adb screencap` 会是全黑，需用 CDP `Page.captureScreenshot` 或界面内截图验证）。

### 10.3 新增页面 / 组件检查清单

- [ ] 颜色全部用语义 token，浅/深色都通过对比度要求
- [ ] 字体走界面字体栈；输入控件 16px；标题层级使用 4.2 阶梯
- [ ] 可点目标 iOS/桌面 ≥44px、Android ≥48dp（用 `::after` 扩命中区）
- [ ] 有焦点样式（`:focus-visible` 2px `--focus-ring`）与禁用态
- [ ] 尊重 `prefers-reduced-motion`
- [ ] 适配 `--keel-safe-bottom` 与 `html.keel-keyboard-open`
- [ ] 文案同时补 `en` / `zh-Hans`
- [ ] 图标为内联 SVG，`currentColor`，带 `aria-hidden` / 按钮 `aria-label`
- [ ] 固定暗面（扫码/查看器/二维码）复用固定 token，不改语义 token
- [ ] 需要平台差异时只走 §9 的两个入口，不复制页面
- [ ] 新增测试或更新对应守卫测试；跑完 §12 的命令

### 10.4 改品牌图标 / 启动图标

1. 改 `design/logo/*.svg`（母版见 `brand.md` §2、§4），按 `design/logo/export/` 现有目录结构重导出各平台产物。
2. iOS：更新 `client/ios/src-tauri/icons/ios/` 全套尺寸；Android：更新 5 密度传统图标 + 5 密度 foreground/background/monochrome，保持 `mipmap-anydpi-v26` XML 引用不变；Web favicon、macOS `.icns`、Windows `.ico` 同步导出。
3. 跑 `node --test test/androidLauncherIcons.test.ts` 与 `brand.md` 里的几何/比例核对项；更新 `brand.md` 中记录的母版版本或日期。

---

## 11. 守卫测试清单

| 测试 | 守护内容 |
|---|---|
| `packages/ui/test/contrast.test.ts` | 深色 legacy token 不变；浅色 token 与批准值一致；首帧兜底块与浅色块一致；非固定规则只用语义 token 且无硬编码色（含 `.new-chat-self` / `.my-info-card` 等 2027-01-02 新增规则）；固定暗面 token 不翻转且满足 AA；`packages/ui/src` 硬编码色白名单 |
| `packages/ui/test/theme.test.ts` | `system/light/dark` 偏好解析、`data-theme` 写入、存储异常回退 |
| `packages/ui/test/themeBootstrap.test.ts` | 三处 HTML 首帧脚本一致；`APPEARANCE_SETTING_ENABLED` / `keel_appearance_enabled` / iOS 静态项同步；关闭分支钉深色 |
| `packages/ui/test/systemBars.test.ts` | 主题与固定暗面层合成系统栏 `{ dark }` 的优先级 |
| `packages/ui/test/lockScreenLayout.test.ts` | 锁定页图标 55×92、标题 22px、表单 302px、输入框复用全局无边框 6px 填充样式并叠加锁定页覆盖、解锁按钮为全局 `.primary`（6px 圆角）、键盘布局、中文文案 |
| `packages/ui/test/globalControlsStyle.test.ts` | 全局输入框/文本域无边框、6px 圆角、浅色 `#EDEEEF` 底与聚焦内嵌环；`.profile-input` 同规则；`.primary` / `.secondary` / 桌面 `.tabbar-new` 6px 圆角 |
| `packages/ui/test/layoutRedesign.test.ts` | 2 tab 布局、页头无返回/标题居中、44px 命中区与 130% 字号、浅色栏背景纯白、桌面侧栏 220px、设置分组与字号/行高、返回顺序；新建聊天页最终稿（无步骤条/Paste/label、多行自适应地址框 + 内嵌 Next、扫码行、Step 2 收件人摘要）；2027-01-02 入口收敛（Chats 页头无 `chats-share` 且无 `.chats-share` 样式、空态主「添加对方」+ 次「我的信息」、无 `ShareAddressCard`、`.new-chat-self` 拦截块、`.new-chat-menu` 作用域微调、`+` 菜单 `aria-controls="chats-new-menu"`、`pushShareAddressPage`）；首启顶栏返回/步骤号/进度条/品牌顺序、助记词 `.word-grid` 与 `.confirm-row .word` 选中态 token |
| `packages/ui/test/shareAddress.test.ts` | 我的信息页（`.page.my-info-page` / `.content.my-info` / `.my-info-card` / `.my-info-address.mono` 以 `displayAddress(ownAddress)` 大写显示、220 `.my-info-qr`、复制地址 primary + 保存二维码 secondary、`.my-info-status`、无扫码）；`+` 菜单（`.sheet-wrap[role="dialog"]` + `role="menu"` / `button[role="menuitem"]`、关闭 `.ghost[data-native-close]`、`modalOpen = rootModalOpen || newChatMenuOpen`、遮罩点击关闭）；添加对方页本人地址拦截（`.new-chat-self[role="alert"]` + `onViewMyInfo` → `pushShareAddressPage`）；`ShareAddressCard` 已从新建聊天页移除、旧分享/扫码/焦点挂载 plumbing 已退役 |
| `packages/ui/test/backRouter.test.ts` | `pushShareAddressPage` 将 `shareAddress` 压栈且不重置下层（Add someone / Settings 上叠加、栈顶已是 `shareAddress` 时幂等返回原引用） |
| `packages/ui/test/appTabs.test.ts`、`nativeChrome.test.ts` | `+` 菜单接线与 `displayAddress` 用法；Chats 页头无 `className="icon-btn chats-share"`、`.sheet-wrap [data-native-close]` 原生关闭协议覆盖 `+` 菜单 |
| `packages/ui/test/messageMenu.test.ts` | 消息长按浮动菜单几何（宽 184 / gap 4 / margin 12、优先气泡上方、顶部放下方、越界夹紧、缺锚点居中；项数/估高：入站图片 5=248、出站图片 4=200、outbox 图片 2=104、入站文本/语音 4、出站文本/语音 3、outbox 文本/语音 1）与样式（玻璃卡片 22px 圆角、48px 行、无标题/时间头、多项顺序与禁用态；2027-01-02 修订 60 起含 Copy image） |
| `packages/ui/test/mediaBubble.test.ts` | 图片气泡 `.msg-media` 150×200 上限、纯图自己气泡透明无内边距、发送中 150px 骨架 |
| `packages/ui/test/iosPasteMenu.test.ts`、`client/android/src/platform.test.ts`、`client/android/src-tauri/gen/android/app/src/test/java/com/huaxia/keel/KeelPasteMenuTest.kt` | 共享 `usePasteMenu`（新建聊天地址 + 首启导入短语接线、程序化聚焦静默、光标框镜像定位）、iOS `UIEditMenuInteraction`/iOS 15 受控回退与目标令牌校验、Android 原生粘贴卡定位与目标校验 |
| `packages/ui/test/onboardingFinal.test.ts` | 首启流程与顶栏/返回禁用、导入短语 textarea `rows={2}` 两行自适应与无聚焦环、词数 helper 三态、粘贴卡事件接线 |
| `packages/ui/test/androidTabBar.test.ts` | Android 悬浮胶囊的隔离、毛玻璃 token、48dp、徽标、对比度、安全区与键盘隐藏、窄屏/横屏适配 |
| `packages/ui/test/androidLauncherIcons.test.ts` | Android 各密度 launcher / 自适应 / 单色图标 |
| `packages/ui/test/messageStatusIcon.test.ts` | 消息状态图标形状、颜色与无障碍属性 |
| `packages/ui/test/nativeChrome.test.ts`、`nativeTouch.test.ts`、`safeAreaBottom.test.ts`、`viewport.test.ts` | 原生导航状态推导、触摸/长按策略、底部安全区单一变量与视口处理 |
| `packages/ui/test/settingsIa.test.ts`、`settingsDocs.test.ts`、`settingsDisappearing.test.ts` 等 | 设置页信息架构与外观入口 |
| `packages/ui/test/contactPage.test.ts`、`chatsEdgeStates.test.ts`、`chatsSwipeActions.test.ts`、`chatQuietDock*.test.ts`、`membershipPresentation.test.ts` 等 | 各页面布局/文案/状态与样式语义 |

> 新增 `packages/ui/src` 中的 CSS 文件或样式规则时，请确认它是否被 `contrast.test.ts` 扫描范围覆盖（当前扫描 `styles.css` 与 `membership.css`）；未覆盖的文件也仍受硬编码色白名单统计。

---

## 12. 常用验证命令

在仓库根或 `packages/ui` 下执行（测试由主 PM 统一跑，平台验收用对应脚本）：

```bash
cd packages/ui && npm run typecheck
```

```bash
cd packages/ui && npm test
```

定向跑样式守卫（改动较小时先用这套）：

```bash
cd packages/ui && node --test test/contrast.test.ts test/globalControlsStyle.test.ts test/themeBootstrap.test.ts test/lockScreenLayout.test.ts test/layoutRedesign.test.ts test/androidTabBar.test.ts test/systemBars.test.ts test/nativeChrome.test.ts test/safeAreaBottom.test.ts
```

Android 实机/模拟器验收（设备 serial 写入 `KEEL_SERIAL`，脚本入口在 `client/android/scripts/acceptance/`）：

```bash
cd client/android/scripts/acceptance && KEEL_SERIAL=emulator-5554 ./run.sh 01
```

---

## 13. 已知偏差与待决事项

1. **Inter 字体**：[brand.md](brand.md) §3.1 规划自托管 Inter WOFF2；当前 `packages/ui` 没有字体文件或 `@font-face`，实现仍为系统字体栈（§4.1）。后续如引入 Inter，需同时更新 `styles.css`、打包配置、CSP/资源校验与本文章节。
2. **浅色背景值**：`light-theme-proposal-20261218.md` 的原始提案 `--bg: #F4F8F7` 已被 2026-12-23 的纯白方案取代（`--bg` / `--bar-bg` = `#FFFFFF`，`ui.md` §2.16 已同步）；以本文与 `styles.css` 为准。
3. **Legacy token**：`--navy`、`--ice`、`--signal`、`--signal-dim`、`--muted`、`--muted-2`、`--card`、`--card-2`、`--brass`、`--brass-dim`、`--conn-*` 仍保留在 `:root` 供历史测试/对照，但当前样式规则 0 引用，新代码禁止使用。
4. **品牌 Deep Teal 与 UI `--accent-ink`**：品牌浅色版 Logo 用 `#0D9488`；浅色 UI 文字强调用 `#0B6E66`（AA 对比度需要），不要合并成一个值。
5. **启动页/加载态/空状态的辅助图形**仍在 `brand.md` §7 待定；定稿后在本文章节与对应组件补规格。
6. **文档分工**：`ui.md` 顶部有大量按日期叠加的口径覆盖块，容易与视觉细节混淆；视觉问题一律先看本文与代码，交互流程看 `ui.md` 最新生效段。

---

## 14. 变更记录

| 日期 | 版本 | 变更 | 涉及文件 |
|---|---|---|---|
| 2026-12-24 | 初版 | 基于当前 `main` 代码整理：语义 token 速查（含浅色纯白与固定暗面）、字体/字号、间距/圆角/触控、组件规范、锁定页、平台差异、主题与系统栏同步、修改流程与守卫测试清单 | 本文；`docs/README.md` 索引 |
| 2026-12-24 | 修订 | 锁定页专用输入框与按钮样式改为复用全局 `input` / `.primary`：移除 `.lock-main input` / `.lock-main .primary` 覆盖与 `--lock-field-bg`、`--lock-placeholder`、`--lock-focus-ring` 三个 token；更新 `lockScreenLayout.test.ts` 与本文 §3.2、§4.2、§5.2、§5.3、§5.5、§6.3、§6.4、§6.9、§11 | `packages/ui/src/styles.css`、`packages/ui/test/lockScreenLayout.test.ts`、本文 |
| 2026-12-24 | 修订 2 | 按用户纠正：锁定页输入框恢复专用样式（无边框、浅色底 `#EDEEEF`、48px 高、6px 圆角、居中、内嵌聚焦环，恢复三个 `--lock-*` 控件 token）；解锁按钮保持复用全局 `.primary`；同步测试与本文 §3.2、§5.2、§5.3、§5.5、§6.4、§6.9、§9、§11 | `packages/ui/src/styles.css`、`packages/ui/test/lockScreenLayout.test.ts`、本文 |
| 2026-12-24 | 修订 3 | 锁定页解锁按钮圆角改为 6px（新增 `.lock-main .primary { border-radius: 6px; }`，其余沿用全局 `.primary`）；同步测试与本文 §3.2、§5.2、§6.3、§6.9、§11 | `packages/ui/src/styles.css`、`packages/ui/test/lockScreenLayout.test.ts`、本文 |
| 2026-12-24 | 修订 4 | 将锁定页输入框风格提升为全局样式：全局 `input`/`textarea` 与 `.profile-input` 改为无边框、6px 圆角、浅色 `--input-bg`/`--input-bg-strong` = `#EDEEEF`、聚焦内嵌 1px `--focus-ring`；`.primary`、`.secondary`、桌面 `.tabbar-new` 统一 6px 圆角；锁定页输入框复用全局基础样式并保留居中/48px/占位/聚焦覆盖，移除 `.lock-main .primary` 与 `--lock-field-bg`；新增 `globalControlsStyle.test.ts` | `packages/ui/src/styles.css`、`packages/ui/test/contrast.test.ts`、`packages/ui/test/lockScreenLayout.test.ts`、`packages/ui/test/globalControlsStyle.test.ts`、本文 |
| 2026-12-24 | 修订 5 | 按 iOS 设计规范（系统文本样式）整体上调字号与字重：Body 14→17、Caption1/2 11/10.5→12/11、Footnote 12/12.5→13、Subheadline 13→15、Callout 16（输入控件保留）、Title3 17/18→20/600、Title2 20→22/700、Title1 22/24→28/700、LargeTitle 28→34/700；非规范 `650` 字重全部改为 `600`/`700`；图标字形与导出助记词保持原尺寸；同步更新守卫测试与本文 §2、§4、§5.5、§6、§11 | `packages/ui/src/styles.css`、`packages/ui/src/membership.css`、`packages/ui/src/sessionEnded.css`、`packages/ui/test/*`、本文 |
| 2026-12-24 | 修订 6 | Web 页头平台（Android / 桌面 / iOS 回退）将连接横幅与 `network-notice` 移到页头下方：横幅绝对定位在 `.chats-head`/`.settings-head`（57px）、`.chat-head`（53px）、`.content > .chats-head`（73px）之下，页头增加底部内边距让位；iOS 原生导航栏路径保持不变；`connection.test.ts` 新增位置守卫 | `packages/ui/src/styles.css`、`packages/ui/test/connection.test.ts`、本文 |
| 2026-12-24 | 修订 7 | 会话列表：`.chats-list` 增加 `margin-top: -16px`，首行与后续行等高并紧贴页头/原生导航栏；行分隔线由 `.convo` 的 `border-bottom` 改为 `.convo::after` 绝对定位，左起点 68px 与用户名左缘对齐、右侧到行尾；同步更新 `layoutRedesign.test.ts` 与本文 §6.5 | `packages/ui/src/styles.css`、`packages/ui/test/layoutRedesign.test.ts`、本文 |
| 2026-12-24 | 修订 8 | 会话列表行加高与头像调整：`.convo` 内边距 12px→14px（行高约 76px）；`.avatar` 40px→48px 并移除 1px 描边；分隔线新增 `--convo-separator` token（浅色 `#F1F1F2`，深色沿用 `--line`），左起点随头像改为 76px；骨架屏行高同步 76px；同步 `layoutRedesign.test.ts`、`contrast.test.ts` 与本文 §3.2、§6.5 | `packages/ui/src/styles.css`、`packages/ui/src/ChatsScreen.tsx`、`packages/ui/test/layoutRedesign.test.ts`、`packages/ui/test/contrast.test.ts`、本文 |
| 2026-12-24 | 修订 9 | 会话列表右侧时间颜色改为与锁定页副标题一致（`.convo-meta .tiny` 使用 `--lock-subtitle`：深色 `var(--text-muted)`、浅色 `#767A82`）；同步 `layoutRedesign.test.ts` 与本文 §6.5 | `packages/ui/src/styles.css`、`packages/ui/test/layoutRedesign.test.ts`、本文 |
| 2026-12-24 | 修订 10 | 聊天详情页：composer 输入聚焦不再叠加全局内嵌 `box-shadow` 框；移除自己/对方气泡边框（及浅色自己气泡加强边框规则）；新增 `.msg-row` 外层与气泡外 `.msg-meta` 时间行（对方左下、自己右下），同步 `OutboxBubble`、`ChatScreen`、测试与本文 §6.7 | `packages/ui/src/styles.css`、`packages/ui/src/ChatScreen.tsx`、`packages/ui/src/OutboxBubble.tsx`、`packages/ui/test/chatQuietDock.test.ts`、`packages/ui/test/contrast.test.ts`、`packages/ui/test/globalControlsStyle.test.ts`、`packages/ui/test/messageStatusIcon.test.ts`、`packages/ui/test/outbox.test.ts`、本文 |
| 2026-12-24 | 修订 11 | 聊天气泡背景色改用独立 token：浅色左侧（对方）`--msg-them-bg: #EDEEEF`、右侧（自己）`--msg-me-bg: #54EFD1`；深色保持 `--surface-2` / `--accent-dim`；同步 `contrast.test.ts`、`chatQuietDock.test.ts` 与本文 §3.2、§6.7 | `packages/ui/src/styles.css`、`packages/ui/test/contrast.test.ts`、`packages/ui/test/chatQuietDock.test.ts`、本文 |
| 2026-12-24 | 修订 12 | 聊天页头：头像+昵称+短地址整块改为紧跟返回键左对齐（取消绝对定位居中，`padding: 7px 16px` 保持 52px+1px 行高）；修复 Android 离线时页头变高：`.connection-banner`/`.network-notice` `z-index` 4→6 高于 `.tab-overlay`（5）使其可见，`chat-head` 底部留白改为 `calc(7px + 52px)` / `calc(7px + 61px)` 与 53px 头高对齐；同步 `layoutRedesign.test.ts`、`connection.test.ts` 与本文 §5、§6.7、§6.6 | `packages/ui/src/styles.css`、`packages/ui/test/layoutRedesign.test.ts`、`packages/ui/test/connection.test.ts`、本文 |
| 2026-12-24 | 修订 13 | iOS 原生导航栏同步聊天页头像与左对齐：`nativeChrome.ts` 在 `nav` 增加 `hasAvatar`/`avatar`（`.chat-avatar img` 经 canvas 转 64×64 PNG data URL，加载完成后重新上报）；`NativeChromeBridge.mm` 新增 `KeelNavTitleView`（32pt 圆头像 + 17pt 600 昵称 + 13pt 等宽短地址）并作为聊天页 `titleView`，左右各预留 60pt 车道实现紧跟返回键左对齐，其他页面清空 `titleView` 保持系统居中；同步 `nativeChrome.test.ts` 与本文 §6.7、§9 | `packages/ui/src/nativeChrome.ts`、`client/ios/src-tauri/gen/apple/Sources/keel-ios/NativeChromeBridge.mm`、`packages/ui/test/nativeChrome.test.ts`、本文 |
| 2026-12-24 | 修订 14 | 暗色模式右侧（自己）气泡底统一为浅色同款 `--msg-me-bg: #54EFD1`，`.msg.me` 文字与语音播放/进度/时间改用 `--on-accent` 保证对比度；同步 `contrast.test.ts`（深色 `--on-accent`/`--msg-me-bg` = 13.06）与本文 §3.2、§6.7 | `packages/ui/src/styles.css`、`packages/ui/test/contrast.test.ts`、本文 |
| 2026-12-25 | 修订 15 | 设置页行主标签字重 600→500（17px 不变），降低左侧标题视觉重量；同步 `layoutRedesign.test.ts` 与本文 §4.2、§6.5 | `packages/ui/src/styles.css`、`packages/ui/test/layoutRedesign.test.ts`、本文 |
| 2026-12-25 | 修订 16 | composer 输入胶囊 `.composer-pill` 去掉边框与聚焦边框；麦克风图标 16px→22px；语音路由按钮 `.voice-route` 去掉外边框与底色、图标 18px→22px（自己气泡内改用 `--on-accent`）；同步 `globalControlsStyle.test.ts`、`voiceUi.test.ts` 与本文 §6.4、§6.7 | `packages/ui/src/styles.css`、`packages/ui/test/globalControlsStyle.test.ts`、`packages/ui/test/voiceUi.test.ts`、本文 |
| 2026-12-25 | 修订 17 | 麦克风 members-only 去掉虚线边框/轮廓；左侧加号 members-only 不再降低不透明度（`--text`，浅色即主题黑 `#0B1220`）；Android 发送与加号图标 24px；同步 `chatQuietDock.test.ts`、`globalControlsStyle.test.ts` 与本文 §4.2、§6.7 | `packages/ui/src/styles.css`、`packages/ui/test/chatQuietDock.test.ts`、`packages/ui/test/globalControlsStyle.test.ts`、本文 |
| 2026-12-25 | 修订 18 | 加号图标 21px→24px（iOS 同步放大，各平台统一）；加号 members-only 边框由虚线改为实线；同步 `chatQuietDock.test.ts`、`globalControlsStyle.test.ts` 与本文 §4.2、§6.7 | `packages/ui/src/styles.css`、`packages/ui/test/chatQuietDock.test.ts`、`packages/ui/test/globalControlsStyle.test.ts`、本文 |
| 2026-12-25 | 修订 19 | 加号改为 26px 圆头描边 SVG（`PlusIcon`，`stroke-linecap: round`），放大其相对 38px 按钮的比例；移除字符 `+` 与 Android 加号字号覆盖；同步 `chatQuietDock.test.ts`、`globalControlsStyle.test.ts` 与本文 §4.2、§6.7 | `packages/ui/src/ChatScreen.tsx`、`packages/ui/src/styles.css`、`packages/ui/test/chatQuietDock.test.ts`、`packages/ui/test/globalControlsStyle.test.ts`、本文 |
| 2026-12-25 | 修订 20 | 发送按钮 `↑` 字符改为 30px 圆头描边 SVG（`SendIcon`，`stroke-linecap/linejoin: round`），与 38px 加号按钮内 26px SVG 保持相同占圆比例（均约 68%）；移除 `.send` 字号与 Android 字号覆盖；同步 `chatQuietDock.test.ts`、`globalControlsStyle.test.ts` 与本文 §4.2、§6.7 | `packages/ui/src/ChatScreen.tsx`、`packages/ui/src/styles.css`、`packages/ui/test/chatQuietDock.test.ts`、`packages/ui/test/globalControlsStyle.test.ts`、本文 |
| 2026-12-25 | 修订 21 | 发送图标 30px→26px（与加号统一 26px 圆头描边 SVG 尺寸），修正发送图标在 44px 圆内过大的问题；同步 `globalControlsStyle.test.ts` 与本文 §4.2、§6.7 | `packages/ui/src/ChatScreen.tsx`、`packages/ui/src/styles.css`、`packages/ui/test/globalControlsStyle.test.ts`、本文 |
| 2026-12-25 | 修订 22 | 加号按钮 38→36px、发送圆钮 44→42px（各缩 2px，发送用 `.send::after` 保持 44px 命中区，加号命中区 44/48px 不变）；同步 `chatQuietDock.test.ts` 与本文 §6.7 | `packages/ui/src/styles.css`、`packages/ui/test/chatQuietDock.test.ts`、本文 |
| 2026-12-25 | 修订 23 | 加号按钮边框加粗到 2px；发送箭头改为更长竖线 + 更窄箭头（`M12 20V4M6.5 9.5 12 4l5.5 5.5`，竖线 16 单位）；同步 `chatQuietDock.test.ts` 与本文 §6.7 | `packages/ui/src/ChatScreen.tsx`、`packages/ui/src/styles.css`、`packages/ui/test/chatQuietDock.test.ts`、本文 |
| 2026-12-25 | 修订 24 | 加号 SVG 图标 26→24px（在现有基础上 -2px），发送图标保持 26px；同步 `globalControlsStyle.test.ts` 与本文 §4.2、§6.7 | `packages/ui/src/ChatScreen.tsx`、`packages/ui/src/styles.css`、`packages/ui/test/globalControlsStyle.test.ts`、本文 |
| 2026-12-25 | 修订 25 | 连续同发件人消息仅最后一条（`tail`）显示时间，前面连续消息隐藏时间并省略空 `.msg-meta`；发件箱连续气泡同样仅最后一条显示时间；同步 `chatQuietDock.test.ts`、`outbox.test.ts` 与本文 §6.7 | `packages/ui/src/ChatScreen.tsx`、`packages/ui/src/OutboxBubble.tsx`、`packages/ui/test/chatQuietDock.test.ts`、`packages/ui/test/outbox.test.ts`、本文 |
| 2026-12-25 | 修订 26 | 重试按钮移至气泡左侧并垂直居中：新增 `.msg-line` 横向 flex 容器包裹重试按钮与气泡（`align-items: center`、`gap: 8px`），`.msg-retry` 改为 `align-self: center; margin: 0`；同步 `chatQuietDock.test.ts`、`outbox.test.ts` 与本文 §6.7 | `packages/ui/src/ChatScreen.tsx`、`packages/ui/src/OutboxBubble.tsx`、`packages/ui/src/styles.css`、`packages/ui/test/chatQuietDock.test.ts`、`packages/ui/test/outbox.test.ts`、本文 |
| 2026-12-25 | 修订 27 | 加大泡泡间距：`.messages` `gap: 12px→16px`，连续同发件人 `.msg-row.grouped` `margin-top: -8px→-4px`（连续气泡实际间距 4→12px，组间 12→16px）；同步 `chatQuietDock.test.ts` 与本文 §5、§6.7 | `packages/ui/src/styles.css`、`packages/ui/test/chatQuietDock.test.ts`、本文 |
| 2026-12-25 | 修订 28 | 消息状态图标统一固定在最右侧：`sending` 改为环形 loading（淡轨道 + 弧线旋转），`failed` 改为感叹号 `!`（去圆圈），状态文字移到图标前；同步 `messageStatusIcon.test.ts`、`chatQuietDock.test.ts`、`outbox.test.ts` 与本文 §6.7 | `packages/ui/src/MessageStatusIcon.tsx`、`packages/ui/src/ChatScreen.tsx`、`packages/ui/src/OutboxBubble.tsx`、`packages/ui/test/messageStatusIcon.test.ts`、`packages/ui/test/chatQuietDock.test.ts`、`packages/ui/test/outbox.test.ts`、本文 |
| 2026-12-25 | 修订 29 | 发件箱发送阶段（`model.status === "sending"`）隐藏状态文字，仅保留环形 loading 图标；失败/过期仍显示状态文字；同步 `outbox.test.ts`、`messageStatusIcon.test.ts` 与本文 §6.7 | `packages/ui/src/OutboxBubble.tsx`、`packages/ui/test/outbox.test.ts`、`packages/ui/test/messageStatusIcon.test.ts`、本文 |
| 2026-12-25 | 修订 30 | 发送失败图标改为红色实心圆底（`fill="currentColor"`）+ 白色感叹号（`stroke="#fff"`）；同步 `messageStatusIcon.test.ts` 与本文 §6.7 | `packages/ui/src/MessageStatusIcon.tsx`、`packages/ui/test/messageStatusIcon.test.ts`、本文 |
| 2026-12-28 | 修订 31 | 全局输入框聚焦光标颜色改为 `#54EFD1`：新增 `--caret` token（深色/浅色/媒体回退三处一致），`input`/`textarea`/`[contenteditable="true"]` 与自动填充规则统一使用 `caret-color: var(--caret)`；同步 `nativeTouch.test.ts` 与本文 §3.2 | `packages/ui/src/styles.css`、`packages/ui/test/nativeTouch.test.ts`、本文 |
| 2026-12-28 | 修订 32 | 「登录已失效」页错误提示框（`.ended-error`）改为 `#EB2E48` 10% 透明底色 + `#EB2E48` 文字：新增 `--danger-alert-bg` / `--danger-alert-ink` token（深色/浅色/媒体回退三处一致，`--danger-alert-ink` 同步用于框内 `strong`）；同步 `sessionEnded.test.ts`、`contrast.test.ts` 与本文 §3.2 | `packages/ui/src/styles.css`、`packages/ui/src/sessionEnded.css`、`packages/ui/test/sessionEnded.test.ts`、`packages/ui/test/contrast.test.ts`、本文 |
| 2026-12-28 | 修订 33 | 「新建聊天」页：去掉「找到地址 / 发送消息」步骤条与副标题；粘贴按钮文案改为「点击此处粘贴Keel地址」；扫描二维码入口移到「继续」下方独立整行，改为列表行样式（左侧 26px 扫描图标 `--accent-ink`、中间 16px 标题 + 13px `--text-muted` 副标题、右侧 20px `--accent-ink` chevron，14px 圆角 `--line` 描边 `--surface` 底，最小高 64px）；「分享你的地址」区块内嵌本人二维码、可选中地址与复制按钮（失败提示复用 `copyAddressText`）；移除 `newChat.lede` / `step*` / 旧 `shareAddress` 文案键；同步 `layoutRedesign.test.ts`、`scan.test.ts`、`appTabs.test.ts`、`contrast.test.ts` | `packages/ui/src/NewChatScreen.tsx`、`packages/ui/src/NavIcons.tsx`、`packages/ui/src/AppTabs.tsx`、`packages/ui/src/i18n.ts`、`packages/ui/src/styles.css`、`packages/ui/test/layoutRedesign.test.ts`、`packages/ui/test/scan.test.ts`、`packages/ui/test/appTabs.test.ts`、`packages/ui/test/contrast.test.ts`、本文 |
| 2026-12-28 | 修订 34 | 记录「登录已失效」错误提示框对比度例外：`--danger-alert-ink #EB2E48` 在 `--danger-alert-bg` 叠于 `--bg` 上深色 4.19:1 / 浅色 3.62:1（低于 AA 4.5:1），2026-12-28 用户确认保留原配色；`contrast.test.ts` 钉住该组实测比值并明确不纳入 `aaPairs`，同步本文 §3.2 与 §8.3 | `docs/design/ui-style-guide.md`、`packages/ui/test/contrast.test.ts`、本文 |
| 2026-12-28 | 修订 35 | 设置页右侧值字号 17px→15px（-2px）、颜色改为 `#767A82`；设置行 `gap` 14px→6px（左标签与 chevron 间距 -8px）；同步 `layoutRedesign.test.ts` 与本文 §4.2、§5.1、§6.5 | `packages/ui/src/styles.css`、`packages/ui/test/layoutRedesign.test.ts`、本文 |
| 2026-12-29 | 修订 36 | 设置页会员行加高（`min-height: 72px`）并在左侧新增 VIP 徽章图标（`.vip-icon`，`--warn-dim` 底 + `--warn-ink` 皇冠 SVG，`NavIcons.tsx` 新增 `VipIcon`）；同步 `layoutRedesign.test.ts` 与本文 §6.5 | `packages/ui/src/styles.css`、`packages/ui/src/SettingsScreen.tsx`、`packages/ui/src/NavIcons.tsx`、`packages/ui/test/layoutRedesign.test.ts`、本文 |
| 2026-12-29 | 修订 37 | 加号按钮边框颜色改为与 `+` 图标一致（`border-color: var(--text)`）；关闭相册弹框时指针点击不再回焦触发按钮，避免 iOS 关闭后 `+` 无法点击；同步 `chatQuietDock.test.ts` 与本文 §6.7 | `packages/ui/src/styles.css`、`packages/ui/src/ChatScreen.tsx`、`packages/ui/test/chatQuietDock.test.ts`、本文 |
| 2026-12-30 | 修订 38 | **新建聊天页最终稿（更正修订 33）**：去掉步骤条、lede/副标题、Paste 按钮与地址框可见 label/Required（仅 `aria-label` + 占位 `“Paste to recognize” or enter address` /「「粘贴识别」或手动输入 Keel 地址」）；地址字段改为多行自适应 `textarea#keel-new-address`（`rows={1}`、随 `scrollHeight` 增高、去换行、Enter 前进且忽略 IME 组字），外容器 `.new-chat-address-field` 用 `--input-bg` / 6px 圆角并内嵌 43px 高 `.new-chat-next` 主按钮（14px/600、6px 圆角，查询中 `Checking address…`）；扫码行 `.new-chat-scan` 改为 `min-height: 80px`、`margin: 8px 0 32px`、`padding: 18px 14px 18px 10px`、14px 圆角列表行（26px 扫描图标、16px/600 标题、13px 副标题、20px chevron）；「分享你的地址」区块改为内嵌本人 220px 二维码（透明底、模块 `--text`）+ 15px/600 标题 + 可选中地址 + 全宽 44px 复制按钮 + `role="status"` 反馈，不再跳账号页；更新 §4.2、§5.1、§5.5、§6.4、§6.13、§11 | `packages/ui/src/NewChatScreen.tsx`、`packages/ui/src/i18n.ts`、`packages/ui/src/styles.css`、`packages/ui/test/layoutRedesign.test.ts`、本文 |
| 2026-12-30 | 修订 39 | **共享原生粘贴菜单**：抽出 `packages/ui/src/pasteMenu.ts`（`usePasteMenu` + `caretRectForField`），新建聊天地址框与首启导入短语框共用；点击后下一帧用隐藏镜像定位光标并用 `platform.presentPasteMenu` 在光标旁弹出原生粘贴卡；程序化聚焦不弹、卸载取消挂起帧。iOS：`UIEditMenuInteraction` 单 Paste 项、箭头向上紧挨光标下方，iOS 15 改受控原生按钮浮层；`eb16bf3` 起弹出即令牌绑定目标字段，粘贴时重校验（disabled/readOnly/password/`.password-input` 与焦点转移一律失败关闭），焦点转移/隐藏/卸载自动收起。Android：`KeelPasteMenu.kt` 原生 Popup 卡片，光标下方优先、空间不足翻上方、夹紧安全区，点击才读剪贴板并同规则校验目标。更新 §1、§6.4、§9、§11 | `packages/ui/src/pasteMenu.ts`、`packages/ui/src/NewChatScreen.tsx`、`packages/ui/src/Onboarding.tsx`、`client/ios/src-tauri/gen/apple/Sources/keel-ios/NativeChromeBridge.mm`、`client/android/src-tauri/gen/android/app/src/main/java/com/huaxia/keel/KeelPasteMenu.kt`、`packages/ui/test/iosPasteMenu.test.ts`、`client/android/src/platform.test.ts`、`client/android/src-tauri/gen/android/app/src/test/java/com/huaxia/keel/KeelPasteMenuTest.kt`、本文 |
| 2026-12-30 | 修订 40 | **首启布局与导入短语**：`.ob-top` 改为返回图标按钮（步骤 > 1，32×32 视觉 / 24px `BackIcon` / 透明无边框）+ 右侧步骤号，`.ob-bar` 1px 进度条置于其下（`margin-bottom: 46px`），`.ob-brand` 移至进度条下方，`.ob-actions` 无顶部分隔线且移除底部 Back 文字按钮；助记词 `.word-grid .word`（3 列、42px 高、12px 圆角、15px）与确认选项 `.confirm-row .word`（2 列、44px / Android 48px、11px 圆角、15px）统一 `--confirm-option-bg`，选中用 `--confirm-option-selected-bg #54EFD1` + `--on-accent`；导入短语 `#keel-import-words` 改为 `rows={2}` 两行自适应增高、`min-height: 0`、`overflow: hidden`、聚焦无 `box-shadow` 环，并接入原生粘贴卡。更新 §3.2、§4.2、§5.1、§5.2、§5.5、§6.4、§6.12、§11 | `packages/ui/src/Onboarding.tsx`、`packages/ui/src/styles.css`、`packages/ui/src/i18n.ts`、`packages/ui/test/layoutRedesign.test.ts`、`packages/ui/test/onboardingFinal.test.ts`、`packages/ui/test/iosPasteMenu.test.ts`、本文 |
| 2026-12-30 | 修订 41 | **消息长按菜单与图片气泡**：消息长按菜单由底部 sheet 改为贴近气泡的浮动毛玻璃卡片 `.msg-menu`（透明全屏层 `.msg-menu-layer`、宽 104px、22px 圆角、`--menu-glass-bg` / `--menu-glass-border`、`blur(28px) saturate(1.8)`、双层阴影；单行 48px Copy 项 17px/500 + 20px 图标；`placeMessageMenu` 在气泡上方优先、下方回退、12px 边距夹紧、缺锚点居中），移除标题/Close/时间头；纯图片自己气泡改为透明无内边距，图片气泡上限 150×200px；新增 token `--menu-glass-bg`、`--menu-glass-border`。更新 §3.2、§5.1、§5.2、§5.3、§5.5、§6.7、§11（历史口径：本条「104px 单行 Copy」已被 2026-12-31 长按菜单多项改版与 2027-01-02 修订 60 图片复制取代，现行见 §6.7 与修订 60） | `packages/ui/src/ChatScreen.tsx`、`packages/ui/src/messageMenu.ts`、`packages/ui/src/styles.css`、`packages/ui/test/messageMenu.test.ts`、`packages/ui/test/mediaBubble.test.ts`、本文 |
| 2026-12-30 | 修订 42 | 修改密码页移除动作区 `Cancel` 次按钮，仅保留全宽 `Save`（页头/系统返回等价取消并丢弃输入）；§3.2 补齐 `--envelope-bg` / `--envelope-bg-pressed` / `--envelope-border`（延迟解密信封，见 `ui.md` §2.19）、`--settings-value #767A82` 与 `--confirm-option-*` 速查；§6.11 记录 `.ended-error` 的 `--danger-alert-*` 配色。更新 §3.2、§6.11、§6.14、§11 | `packages/ui/src/SettingsScreen.tsx`、`packages/ui/test/settingsIa.test.ts`、`packages/ui/src/sessionEnded.css`、本文 |
| 2026-12-31 | 修订 43 | 警告色改为 `#F24554` 并与会员 Brass 拆分：新增 `--warning` / `--warning-ink` / `--warning-dim` token（深色/浅色/媒体回退三处一致；浅色 `--warning-ink` 为有意对比度例外，见 §8.3），延迟解密信封错误态（`.msg-envelope-error`）、导出倒计时 critical（`.export-timer.critical`）、删除账号订阅提醒（`.account-sub-card` / `.account-sub-icon`）从 `--warn*` 切到 `--warning*`；会员 VIP 皇冠、会员卡、价格与 `.member-dot` 继续使用 `--warn*`（Brass 金色）。更新 §1、§3.2、§3.4、§8.3、§11 | `packages/ui/src/styles.css`、`packages/ui/test/contrast.test.ts`、`packages/ui/test/exportSecret.test.ts`、`packages/ui/test/delayedDecryptUi.test.ts`、`packages/ui/test/accountDeletion.test.ts`、本文 |
| 2026-12-31 | 修订 44 | iOS 原生导航栏滚动背景：`nativeChrome.ts` 新增 `nav.scrolled`（活动 `.content` 的 `scrollTop > 0.5`）及 `nav.barBackground` / `nav.barLine`（`--bar-bg` / `--line` hex）；`NativeChromeBridge.mm` 在导航栏下方绘制同色背景与 1pt 分隔线（`gKeelNavBackdrop` / `gKeelNavBackdropLine`），滚动后显示、回顶隐藏，解决内容上滑到透明导航栏下方无背景的问题；同步 `nativeChrome.test.ts` 与本文 §6.1 | `packages/ui/src/nativeChrome.ts`、`client/ios/src-tauri/gen/apple/Sources/keel-ios/NativeChromeBridge.mm`、`packages/ui/test/nativeChrome.test.ts`、本文 |
| 2026-12-31 | 修订 45 | 修复聊天页「消息请求」提示框底部被裁切：`.chats-list` 的 `margin-top: -16px` 收窄为 `.chats-list:first-child`，仅在列表为 `.chats` 首个子元素时抵消滚动区顶内边距，上方有请求横幅/错误卡/检查条时不再以负边距压住提示框底边；同步 `layoutRedesign.test.ts` 与 `ui.md` | `packages/ui/src/styles.css`、`packages/ui/test/layoutRedesign.test.ts`、`docs/design/ui.md`、本文 |
| 2026-12-31 | 修订 46 | 连接横幅 `.connection-banner` 从危险色切到警告色 `#F24554`：新增 `--warning-dim-armed`（深色 `rgba(242,69,84,0.18)` / 浅色 `#FBD3D7`）与 `--warning-border`（`rgba(242,69,84,0.35)`）token（三处一致），横幅底/下边/字与 armed、terminal 态分别改用 `--warning-dim` / `--warning-border` / `--warning-ink` / `--warning-dim-armed`；浅色 armed 对比度 2.68:1 并入 §8.3 有意例外。更新 §3.2、§6.7、§8.3、§11 | `packages/ui/src/styles.css`、`packages/ui/test/connection.test.ts`、`packages/ui/test/contrast.test.ts`、本文 |
| 2026-12-31 | 修订 47 | 修复消息请求横幅计数徽标变形：新增 `.request-banner .badge { min-width: 22px; height: 22px; padding: 0 6px; }`，单位数保持 22×22 正圆、多位数横向自然变胶囊，不再因文字行高被拉成竖椭圆；同步 `layoutRedesign.test.ts`、`ui.md` 与 §6.8 | `packages/ui/src/styles.css`、`packages/ui/test/layoutRedesign.test.ts`、`docs/design/ui.md`、本文 |
| 2026-12-31 | 修订 48 | 消息请求横幅改版：`.request-banner` 去掉边框并改用 `--request-banner-bg` 背景（浅色 `#F7F9F8`、深色 `var(--surface)`）；计数徽标移至横幅右侧（原「查看 ›」位置）并改为 `--warning` 红底无边框 + `--on-warning` 白色数字；移除「查看 ›」文案与 `.request-banner .tiny` 样式、i18n `chats.review` 键；新增 `--on-warning` token；同步 `layoutRedesign.test.ts`、`ui.md` 与 §3.2、§6.8、§8.3 | `packages/ui/src/styles.css`、`packages/ui/src/ChatsScreen.tsx`、`packages/ui/src/i18n.ts`、`packages/ui/test/layoutRedesign.test.ts`、`docs/design/ui.md`、本文 |
| 2026-12-31 | 修订 49 | 消息请求计数徽标字号放大：`.request-banner .badge` 由 11px/22×22 调整为 13px/600、`min-width: 24px; height: 24px`、`letter-spacing: 0`（用户反馈数字偏小）；同步 `layoutRedesign.test.ts`、`ui.md` 与 §6.8、§8.3 | `packages/ui/src/styles.css`、`packages/ui/test/layoutRedesign.test.ts`、`docs/design/ui.md`、本文 |
| 2026-12-31 | 修订 50 | 消息请求横幅保留箭头：移除「查看」文字后新增独立 `.request-chevron`（`›`，20px、`--text-muted`）置于计数徽标右侧；同步 `ChatsScreen.tsx`、`layoutRedesign.test.ts`、`ui.md` 与 §6.8 | `packages/ui/src/ChatsScreen.tsx`、`packages/ui/src/styles.css`、`packages/ui/test/layoutRedesign.test.ts`、`docs/design/ui.md`、本文 |
| 2026-12-31 | 修订 51 | 消息请求横幅内容垂直居中：`.request-banner` 改为 `display: block`（`text-align: left`），新增内层 `.request-banner-inner`（`display: flex; align-items: center; gap: 10px; min-height: 24px`）承载标题/徽标/箭头，避免 WebKit 在 button 直接作 flex 容器时不应用 `align-items` 导致内容偏顶；同步 `ChatsScreen.tsx`、`layoutRedesign.test.ts` 与 `ui.md` | `packages/ui/src/ChatsScreen.tsx`、`packages/ui/src/styles.css`、`packages/ui/test/layoutRedesign.test.ts`、`docs/design/ui.md`、本文 |
| 2026-12-31 | 修订 52 | 设置行左侧图标颜色改为与右侧灰色值文字一致：`.settings-row-icon` 由 `color: var(--text-body)` + `opacity: 0.56` 改为 `color: var(--settings-value)`（`#767A82`）、去透明度；同步 `settingsIcons.test.ts` 与本文 §6.5、`ui.md` | `packages/ui/src/styles.css`、`packages/ui/test/settingsIcons.test.ts`、`docs/design/ui.md`、本文 |
| 2026-12-31 | 修订 53 | 连接横幅仅在聊天列表（Chats 根页）顶部显示：`AppTabs` 新增 `onChatsRootActiveChange` 上报 `chatsRootActive`（`tabs.active === "chats" && atTabRoot(tabs)`），`KeelApp` 的 `bannerVisible` 增加 `chatsRootActive` 条件，进入会话详情、消息请求、New chat、Settings 等页面时隐藏横幅；同步 `connection.test.ts` 与本文 §6.7、§11 | `packages/ui/src/AppTabs.tsx`、`packages/ui/src/KeelApp.tsx`、`packages/ui/test/connection.test.ts`、本文 |
| 2026-12-31 | 修订 54 | **发送图片预览改为确认 sheet**（按用户截图）：单图 `preview` 阶段由内联 `.media-draft` 卡片改为底部 sheet（`.sheet-wrap.media-draft-wrap` + `.sheet.media-draft-sheet`，顶部留 `safe-area-top + 8px`、20px 顶圆角、`--media-sheet-bg`），左上标题「发送到当前聊天 / Send to current chat」15px/700，预览居中 `max-height: 136px`，底部居中并排「取消」（左）与「发送」（右）`120×48` 圆角 10px 按钮；新增 token `--media-sheet-bg` / `--media-cancel-bg` / `--media-send-bg` / `--media-send-ink`（三处一致；白字绿底 2.34:1 记为 §8.3 有意例外）；新增 i18n `chat.sendToCurrentChat` / `chat.cancel`；接入 `useDialogFocus`（Escape 取消）与返回键取消；`picking` / `failed` 保留内联卡片；新增 `mediaDraftSheet.test.ts` 并同步 `contrast.test.ts`、`ui.md` §2.15 与本文 §3.2、§3.4、§6.7、§8.3、§11 | `packages/ui/src/ChatScreen.tsx`、`packages/ui/src/styles.css`、`packages/ui/src/i18n.ts`、`packages/ui/test/mediaDraftSheet.test.ts`、`packages/ui/test/contrast.test.ts`、`docs/design/ui.md`、本文 |
| 2026-12-31 | 修订 55 | 发送图片确认 sheet 高度改为内容自适应（真机反馈近全高太遮挡）：`.sheet.media-draft-sheet` 去掉 `min-height: 100%` / `max-height: none`，改为 `max-height: 100%`，高度随标题/预览/按钮内容贴底；同步 `mediaDraftSheet.test.ts`、`ui.md` §2.15 与本文 §6.7 | `packages/ui/src/styles.css`、`packages/ui/test/mediaDraftSheet.test.ts`、`docs/design/ui.md`、本文 |
| 2026-12-31 | 修订 56 | 发送图片确认 sheet「发送」按钮改用应用主色：`.media-draft-send` 背景 `var(--accent)`、文字 `var(--on-accent)`（与 `.primary` 一致），移除专用绿色 token `--media-send-bg` / `--media-send-ink` 与 §8.3 对比度例外；同步 `mediaDraftSheet.test.ts`、`contrast.test.ts`、`ui.md` §2.15 与本文 §3.2、§3.4、§6.7、§8.3 | `packages/ui/src/styles.css`、`packages/ui/test/mediaDraftSheet.test.ts`、`packages/ui/test/contrast.test.ts`、`docs/design/ui.md`、本文 |
| 2026-12-31 | 修订 57 | **应用内相册选择器（参考微信「最近项目」截图）**：新增 `PhotoPickerSheet`（`packages/ui/src/PhotoPickerSheet.tsx`、`photoPicker.ts`）：底部弹层 `.sheet-wrap.photo-picker-wrap` + `.sheet.photo-picker-sheet`（高 `min(86%, 780px)`、radius 20 20 0 0）；头部 3 列网格（关闭 X / 居中标题 / 相册切换 + 全屏图标），全屏 `.fullscreen` 展开整个弹层为 100% 高并隐藏全屏图标；4 列方形缩略图网格（gap 2px、分页 60、滚动加载）；右上圆圈 `.photo-picker-check-btn` 为唯一选择开关（选中 `--accent` 圆 + 白勾 + 左上序号），点击图片本体打开单张大图预览 `.photo-picker-preview`（全屏黑底、左右滑动浏览当前相册全部照片、底部切换选中/原图/发送）；底栏 `.photo-picker-foot` 1fr auto 1fr：`预览 (N)` / 原图单选 / `.photo-picker-send`（`--accent` 底 `--on-accent` 字，未选禁用 `--surface-2` / `--text-faint`）；相册列表 `.photo-picker-albums`（最近项目 + 设备相册名称/数量）；权限拒绝态 `.photo-picker-status` + 打开设置/重试；全部语义 token、无硬编码颜色。`MediaAdapter` 新增可选 `libraryAlbums/libraryPhotos/libraryPreview/libraryImport`，`imageToJpeg(path, {original})` 与 `OutboxItem.original` 透传原图；`ChatScreen` 在 `supportsLibraryPicker` 时「相册」入口改开本选择器，否则回退系统选择器；`devMediaAdapter` 提供合成相册供 dev 预览；同步 `photoPicker.test.ts` 与 `docs/design/ui.md` Attach photo 节 | `packages/ui/src/PhotoPickerSheet.tsx`、`packages/ui/src/photoPicker.ts`、`packages/ui/src/media.ts`、`packages/ui/src/ChatScreen.tsx`、`packages/ui/src/sendQueue.ts`、`packages/ui/src/i18n.ts`、`packages/ui/src/styles.css`、`packages/ui/src/devMediaAdapter.ts`、`packages/ui/test/photoPicker.test.ts`、本文 |
| 2027-01-02 | 修订 58 | **新建聊天入口收敛与我的信息页**（拆分/替换修订 38 的页内分享区块部分；编号 58，因修订 43 已用于警告色拆分且 44–57 已占用）：Chats 页头分享图标删除（`chats-share` 样式与 `data-native-action="share"` 移除）；`+` 菜单 `.sheet.sheet-dock.new-chat-menu`（`.sheet-wrap[role="dialog"][aria-modal="true"]` + `.sheet-head` 标题 `New chat` + 关闭 `.ghost[data-native-close]` + `.dock-group.new-chat-menu-list[role="menu"]` 两个 `button.dock-option.new-chat-menu-option[role="menuitem"]`：我的信息 / 添加对方；遮罩点击关闭；桌面居中卡片 `max-width: 480px`；微调限定 `.new-chat-menu` 作用域，不污染 Attach dock）；Chats 空态主「添加对方」+ 次「我的信息」；「添加对方」页标题 step-aware（Step 1 `Add someone` / Step 2 `Send request`）、地址框 `aria-label` 改为 `Their Keel address` /「对方的 Keel 地址」、删除页内 `.new-chat-share-block` 与 `ShareAddressCard.tsx`、新增本人地址拦截 `.new-chat-self`（`role="alert"`、动作「查看我的信息」→ `pushShareAddressPage` 保留草稿）；「我的信息」页 `.page.my-info-page` / `.content.my-info` / `.my-info-card`（56 头像、17px/600 昵称、`displayAddress` 大写地址、220 QR、说明）、动作区「复制地址」primary +「保存二维码」secondary（48px）、`.my-info-status`、无扫码；i18n 新增 `chats.myInfo` / `chats.myInfoDesc` / `chats.addSomeone` / `chats.addSomeoneDesc` / `shareAddress.addressLabel` / `shareAddress.copyAddress` / `shareAddress.lede` / `newChat.ownAddress` / `newChat.viewMyInfo`，改值 `chats.emptyBody` / `shareAddress.title` / `newChat.title` / `newChat.addressLabel`，删除 `chats.shareAddress` / `shareAddress.copy` / `shareAddress.scan` / `newChat.sharePrompt` / `newChat.shareHint`。更新 §3.2、§4.2、§5.1、§5.2、§6.4、§6.6、§6.13、§11 | `packages/ui/src/AppTabs.tsx`、`packages/ui/src/ChatsScreen.tsx`、`packages/ui/src/NewChatScreen.tsx`、`packages/ui/src/ShareAddressScreen.tsx`、`packages/ui/src/ShareAddressCard.tsx`（删除）、`packages/ui/src/backRouter.ts`、`packages/ui/src/i18n.ts`、`packages/ui/src/styles.css`、`packages/ui/test/shareAddress.test.ts`、`packages/ui/test/layoutRedesign.test.ts`、`packages/ui/test/appTabs.test.ts`、`packages/ui/test/nativeChrome.test.ts`、`packages/ui/test/contrast.test.ts`、`packages/ui/test/backRouter.test.ts`、`docs/design/ui.md`、本文 |
| 2027-01-02 | 修订 59 | **会员页 PLUS「变更方案」卡切换按钮可点 affordance（0.3.83，用户真机反馈按钮像文字/输入框）**：新增 `.secondary.membership-switch-btn`（`membership.css` 作用域，不改共享 `.secondary`；**基础规则必须带 `.secondary` 前缀 0,2,0**，避免被后加载的 `styles.css .secondary` 覆盖 `border-color`）——中性 tonal 实底 `--surface-2` + `1px solid var(--text-muted)` 边界（浅 5.58/6.40、深 5.00/5.82 按 8-bit 合成；浮点合成 4.96/5.82，均 ≥3:1；不用 `--border-control`，其深色=line-strong 24% 仅 1.60/2.08:1）+ 左侧 20px 双向切换图标（`currentColor`、`aria-hidden`）+ 17/600 `--text`；无右 chevron（避免与下方「变更规则 ▾」折叠开关混淆）；hover（细指针）边 `--text`、pressed 全局 `brightness(0.92)`（文字 浅 13.8 / 深 10.1）、focus-visible 全局 2px `--focus-ring` offset 2px、disabled `.membership-page .membership-switch-btn:disabled` 透明底 + `--line` 边 + `--text-muted` 字/图标（`opacity: 1`）；不抢「管理订阅」唯一 accent 主按钮；降级/升级同组件同图标；文案键 `switchToPlanWithPrice` 与业务逻辑不变；`--text-muted` 作边界记为有意用法（§3.2/§3.4），落码 `contrast.test.ts` 补 border-color 断言；同步本文 §6.3 按钮表、§6.10、`ui.md` 顶部 2027-01-02 会员页同步与 §6.3、`membership-page-redesign-20270102.md`（§6.1.1、§10、§14 验收要点）与 `.html`（F 组 f1–f7） | `packages/ui/src/membership.css`、`packages/ui/src/MembershipPage.tsx`（实现侧）、`packages/ui/test/contrast.test.ts`（实现侧）、`docs/design/membership-page-redesign-20270102.md/.html`、`docs/design/ui.md`、本文 |
| 2027-01-02 | 修订 60 | **图片消息复制（Copy image，0.3.84 设计稿）与长按菜单规格对账**：消息长按菜单新增独立项 `Copy image` /「复制图片」（位于 Copy 之后、Info 之前）：入站图片 5 项 `Reply / Copy / Copy image / Info / Copy address`、出站图片 4 项、outbox 图片 2 项；仅 `attachments[0].kind === "image"`（outbox `kind === "image"`）显示，仅气泡当前显示的图片已就绪可点（已落库 `viewWithLocalCopy(downloads[previewId], seed)?.phase === "ready"`，`previewId = previewMediaId ?? mediaId`，seed 受 `staleSeeds` 约束；outbox `previewPath ?? source?.path` 非空），未就绪/下载中/失败/过期不可用 `disabled` + `aria-disabled="true"` + `opacity: 0.4`；新增 20px 线性图标 `CopyImageIcon`（复制双层方框 + 方框内山与太阳，`stroke-width: 1.7`、`aria-hidden`）；新 i18n 键 `report.copyImage`（`Copy image` /「复制图片」）、`report.imageCopied`（`Image copied.` /「图片已复制。」）、`report.imageCopyFailed`（`Couldn’t copy this image.` /「复制图片失败。」），同属 `report.*`、不迁移既有键；成功关菜单 + `.ob-toast[role=status]`，失败菜单保持打开 + `.msg-menu .report-error[role=alert]`，焦点留在 Copy image；既有 Copy 语义不变（带 caption 复制 caption、纯图仍禁用）；`messageMenuItemCount` 按图片条件计入（入站图片 5 / 出站图片 4 / outbox 图片 2），估高 5 项 248（实测 250）、失败 alert 约 +32；`.msg-menu`/`.msg-menu-item` 现有 CSS 不改，定位与 320px/200%/小视口夹紧+内部滚动沿用既有规则（100% 宽 184、200% 约 192/259px、行高仍 48px）；壳侧 `clipboard_write_image({ path, mime })`（iOS `UIPasteboard` `localOnly: true`；Android `ClipData.newUri` + 既有 FileProvider + 独立 clipboard staging，不进相册/MediaStore，随锁屏/退出/擦除清理），无新权限、不改服务端/契约/内核、不写日志、失败关闭；不做保存相册/分享/粘贴发送/自动清剪贴板/语音文件复制/多选图集复制；信封未揭示无菜单、不下载、不 reveal；对账修正 §5.1、§5.5、§6.7、§11 与修订 41 中「104px 单行 Copy / 仅含 Copy 一项」旧口径；同步 `docs/design/ui.md`（文首 2027-01-02 图片复制同步、CH-05、§5 弹层表、§2.18、§13）、`docs/product/requirements.md`（§4.5 与举报/决策记录对账）、`docs/design/image-copy-hifi-20270102.md/.html`（33 帧）、`docs/design/image-copy-copy-20270102.md`、`_meta/acceptance-image-copy-0.3.84-20270102.md`（设计批只改文档与验收单草稿，不改代码/不 commit/push/不 bump）；**修订 62 回填**：outbox MIME 口径（`previewPath` 存在 → `image/jpeg`；仅回退 `source.path` 才取 `source.mime`）、outbox 可点需 `path` 与 `mime` 同时非空、适配器 `writeImageToClipboard(path, mime)` 为位置参数（仅壳命令 `clipboard_write_image({ path, mime })` 为对象参数） | `docs/design/image-copy-hifi-20270102.md/.html`、`docs/design/image-copy-copy-20270102.md`、`docs/design/ui.md`、`docs/design/ui-style-guide.md`、`docs/product/requirements.md`、`_meta/acceptance-image-copy-0.3.84-20270102.md`（落码实现侧预计：`packages/ui/src/ChatScreen.tsx`、`packages/ui/src/messageMenu.ts`、`packages/ui/src/i18n.ts`、`packages/ui/test/messageMenu.test.ts`、壳侧 `clipboard_write_image`） |
| 2027-01-02 | 修订 61 | **会员页「变更方案」切换按钮两行标签（0.3.84，用户 0.3.83 真机截图：单行文案把价格与周期拆行成「$149.99 / 3」+ 孤立「个月」）**：`.membership-switch-label` 改为列向 flex（`row-gap: 2px`、`overflow-wrap: normal`、保留 `min-width: 0`）——第一行 `.membership-switch-action` 17/600 `--text`（`switchToQuarterly`/`switchToAnnual`；en 值首字母大写 `Switch to Quarterly`/`Switch to Annual`）；第二行 `.membership-switch-terms` 14px/1.35/600 `--text-body`（`.membership-switch-price` `overflow-wrap: anywhere` 仅兜底 + 空格 + `.membership-switch-period` `white-space: nowrap`，周期组 `/ 3 个月`、`/ 3 months`、`/ 年`、`/ year` 整段不拆）；两行间 `.sr-only` 逗号；禁用态补 `.membership-page .membership-switch-btn:disabled .membership-switch-terms { color: var(--text-muted); }`；100% 固定两行约 68px 高，200% / 320 按行组折行（zh 390 约 108px；320 + 200% 最坏约 189px）；0.3.83 affordance（tonal 底 / `--text-muted` 边 / 20px 图标 / hover·pressed·focus·disabled）不变，仍不抢「管理订阅」主按钮；对比度：第二行 `--text-body` 浅 12.73 / 深 8.60、按下 11.09 / 7.66、禁用随按钮 `--text-muted` 6.40 / 5.82；删除 `switchToPlanWithPrice`（`membershipI18n.ts`，`i18n.ts` 不改）；同步 §6.3 按钮表、§6.10、`ui.md` 顶部 2027-01-02 会员页同步与 §6.3、重设计稿 §6.1.2 / §10 / §14 与 `.html` F 组 f1–f10；Vera PASS_WITH_NOTES 回填（P3-1 测试同步清单补 `membershipPresentation.test.ts:239` `planName` 断言；P3-2 `:251-261` CSS 断言保留验证、CSS 侧仅 `contrast.test.ts:1077-1078` 需改） | `packages/ui/src/membership.css`、`packages/ui/src/MembershipPage.tsx`、`packages/ui/src/membershipI18n.ts`、`packages/ui/test/membershipPresentation.test.ts`、`packages/ui/test/contrast.test.ts`、`packages/ui/test/membershipState.test.ts`（实现侧）、`docs/design/membership-page-redesign-20270102.md/.html`、`docs/design/ui.md`、本文 |
| 2027-01-02 | 修订 62 | **图片复制设计稿实现对齐回填（修订 60 r2，0.3.84）**：outbox `previewPath` 是 picker 生成的 JPEG 预览，MIME 口径更正为「`previewPath` 存在时 `image/jpeg`；仅回退 `source.path` 时取 `source.mime`」，outbox 可点要求 `path` 与 `mime` 同时非空（已落库同为 `ready.path` 与 `ready.mime` 同时非空）；签名澄清：UI 适配器 `MediaAdapter.writeImageToClipboard?(path: string, mime: string): Promise<boolean>` 为位置参数，仅壳命令 `clipboard_write_image` 为 `{ path, mime }` 对象参数。同步 `docs/design/image-copy-hifi-20270102.md/.html`（修订 60 r2）、`docs/design/ui.md` 文首 2027-01-02 图片复制同步与 CH-05；只改文档，不改代码/不 commit/push/不 bump | `docs/design/image-copy-hifi-20270102.md/.html`、`docs/design/ui.md`、本文 |
