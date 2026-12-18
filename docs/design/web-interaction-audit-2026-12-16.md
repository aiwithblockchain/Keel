# 全 App「非原生 App 体验的 Web 交互操作与属性」排查清单（2026-12-16）

（2026-12-17 对账：新增 §10，与旧《UI 差距审计（2026-12-12）》的合并说明与分叉差异清单；旧文已归档。）

范围：共享 UI（`packages/ui`）与原型（`prototype/index.html`）。壳层 `client/{ios,android}/index.html` 的 viewport 已核对（两侧均为 `maximum-scale=1.0, user-scalable=no`，Android 另有 `interactive-widget=resizes-content`，iOS `viewport-fit=cover`），本文件只列 shared UI / 原型改动；纯壳层观察项列在 §8。

口径：`现状` 为排查时（Nova 全局 reset 落盘前后）的真实代码状态；`Web 遗留` = 属于浏览器/WebView 默认行为、原生 App 不会出现；`修复` 写明文件与落点；`验证点` 为 0.3.7 真机/模拟器与自动化检查项。

## 0. 与 Nova 全局 reset 的合并关系

- Nova 已在 `packages/ui/src/styles.css` 顶部落地全局 reset（`user-select:none` / `-webkit-touch-callout:none` / `-webkit-tap-highlight-color:transparent` / `img,a{-webkit-user-drag:none}` / `input,textarea,[contenteditable]` 例外 / `button,a,[role=button]{touch-action:manipulation}`），未改壳层与 `index.html`。
- 本清单不重复、不覆盖该块，仅在其上补：
  1. 恢复可手工选择的例外（`.settings-address-value`、`.settings-url`、`.qr-address`、`.export-key`）；`.export-key` 曾在 Nova 上一快照被移出，主 PM 2026-12-16 裁定保留可选（Copy 优先、手选兜底，不回退测试/文案）；
  2. reset 之外的项：`text-size-adjust`、`overscroll-behavior`、输入 16px、`resize:none`、autofill、`:active` 反馈、`:focus-visible`、hover 媒体查询、输入属性、全局 `contextmenu`/`dragstart` 兜底。
- 原型 `prototype/index.html` 已同步同等 reset 与全部行为修复（原型选择例外落在 `.identity-addr, .addr, .export-key`，并同步列入 `.settings-address-value/.settings-url/.qr-address` 与 `callout:default`；contextmenu/dragstart 白名单放行输入区与全部选择例外）。

## 1. 选择类

| # | 现状 | 位置 | 是否 Web 遗留 | 修复 | 验证点 |
|---|---|---|---|---|---|
| S1 | 全局文本可选中，长按出选区与放大镜 | `styles.css` reset 前；`prototype` 无 reset | 是 | Nova 已加 `html,body` 与 `*,*::before,*::after` `user-select:none` + `-webkit-user-select:none`；原型同步 | 长按消息、标题、列表、按钮无选区/放大镜 |
| S2 | 输入框需要正常选区/光标/粘贴菜单 | `styles.css:63-66` | 否（原生输入应有） | Nova 已加 `input,textarea,[contenteditable="true"]{user-select:text;callout:default}`；保留系统编辑菜单 | 输入框内长按出 Paste/Select Select All 系统菜单、可拖光标；助记词导入 textarea 可选可粘 |
| S3 | reset 后地址/URL/导出 key 不可选中；原注释要求地址可手工核对，导出页有复制失败兜底文案 | 例外块 `styles.css:71-80`；使用处 `.settings-address-value`（`styles.css:380`，AccountPage/ContactPage 共用）、`.qr-address`（`styles.css:1299`）、`.export-key`（`styles.css:3452`） | 是（reset 副作用） | 例外：`.settings-address-value, .settings-url, .qr-address, .export-key { user-select:text; -webkit-user-select:text; -webkit-touch-callout:default }`；主 PM 2026-12-16 裁定 `.export-key` **保留可手选**，同时保留 `manualCopyHint`「请用 Copy，不要手动抄写」——口径为 **Copy 优先、手选兜底**（复制失败时提示用户手动选择），不回退测试/文档；原型 `.identity-addr,.addr,.export-key,.settings-address-value,.settings-url,.qr-address` 同并带 `callout:default`；助记词网格（`.export-words`）故意不设例外（Copy 按钮复制，避免长按放大镜/选区残留） | 账号页/联系页/二维码地址、导出 key 可长按选中复制；其它区域及助记词网格仍不可选 |
| S4 | 消息气泡文字可被双击选词 | 原 `.msg.them .body` 仅限制对方气泡；全局 reset 前己方/系统行仍可选中 | 是 | 全局 reset + 既有 `.msg.them .body`/`.msg.system` 规则；保持 Copy/Report 菜单长按路径 | 双击消息气泡不选词；长按气泡仍开 Copy/Report 菜单 |
| S5 | 双击词选择/放大镜（Android） | 全局 | 是 | `user-select:none` + `touch-action:manipulation`；原型同步 | Android 双击文本不放大、不选词 |

## 2. 长按 / 上下文

| # | 现状 | 位置 | 是否 Web 遗留 | 修复 | 验证点 |
|---|---|---|---|---|---|
| L1 | 长按图片/链接/文字弹 WebKit callout 菜单 | 全局；仅 `.msg.them .body`、`.composer-icon/.send/.voice-recording`、`.msg.system` 局部设置 | 是 | Nova 全局 `-webkit-touch-callout:none` + 既有局部；输入区 `callout:default` | 长按头像、气泡图片、按钮、文本无 Copy/Look Up/预览菜单 |
| L2 | `contextmenu` 只在消息（`ChatScreen.tsx:2178`）与麦克风（`:2597`）阻止；其它空白/图片/按钮长按仍可能触发 WebView 上下文菜单（Android） | `ChatScreen.tsx`、`KeelApp.tsx` | 是 | `KeelApp.tsx` 增加 document 级 `contextmenu` 与 `dragstart` 监听：`isSelectableText` 放行输入区与四类选择例外（`.settings-address-value/.settings-url/.qr-address/.export-key`，保留粘贴/长按复制菜单），其余 `preventDefault()`；不 `stopPropagation`，消息的 Copy/Report 菜单照旧；原型底部 JS 同步 `SELECTABLE_SELECTOR`（含原型 `.identity-addr/.addr` 与四类例外） | Android 长按图片/文字/按钮无系统菜单；消息仍开菜单；输入框/地址/URL/导出 key 长按仍出系统选择/粘贴菜单 |
| L3 | 图片可被拖拽/长按拖出预览 | 仅 `MediaViewer` 三张 `<img draggable={false}>`；气泡图/头像无 | 是 | 全局 `img,a{-webkit-user-drag:none}`（Nova）+ `dragstart` prevent（territory）；MediaViewer 原 `draggable=false` + `touch-action:none` | 长按拖动图片无 ghosts/预览；查看器内拖动只平移/缩放不拖图 |
| L4 | 链接长按预览/系统菜单 | 全 App 无 `<a href>`；条款/隐私/社区准则/支持/邮件均由按钮 `openDoc` 经壳层打开 | 否（无真实链接可长按） | 无需改；壳层 `allowsLinkPreview` 默认值列入 §8 观察项 | 长按「Terms of Service / Privacy Policy / 地址」不出现链接预览或浏览器菜单 |
| L5 | 电话/地址自动识别为链接（data detectors） | 地址为 `<p>/<div>` 文本，无 `tel:`/`mailto:` 链接；WKWebView `dataDetectorTypes` 默认 none | 否 | 无需改 | iOS 长按地址不出现电话/地图/邮件识别菜单 |
| L6 | `<audio>` 原生控件菜单 | `ChatScreen.tsx:3213` 音频元素 `display:none`，仅自绘播放按钮 | 否 | 无需改 | 语音气泡长按无系统音频菜单；长按麦克风仍为录音手势/取消 |

## 3. 点击反馈

| # | 现状 | 位置 | 是否 Web 遗留 | 修复 | 验证点 |
|---|---|---|---|---|---|
| T1 | 点击出现灰色 tap highlight | 原无全局设置 | 是 | Nova 已加 `-webkit-tap-highlight-color:transparent`；原型同步 | 点按钮/列表无灰闪 |
| T2 | 触屏点击后粘住桌面 `:hover` 态 | styles.css 3 处（`.icon-btn:hover`、`.storage-clear:hover`、`.tab:hover`）；membership.css 2 处（`.plan-card:hover`、`.plan-card.selected:hover`）；原型 14 处 | 是 | 全部包入 `@media (hover:hover) and (pointer:fine)`；原型同 | 触屏点计划卡/标签/图标按钮后不保持 hover 背景，移开不残留；桌面预览 hover 正常 |
| T3 | 去掉 tap highlight 后按钮无按压缩放/变暗反馈；原仅 `.choice:active`（styles.css）与 `.scan-screen button:active` | `styles.css`；原型已有白名单 `:active` | 是（reset 后） | 新增 `button:not(:disabled):active,[role="button"]:active,.avatar-cell:active{filter:brightness(.92)}`；原型全量 `button:not(:disabled):active` 同；iOS WKWebView `:active` 历史行为见 §8.8 | 按下主按钮/次按钮/图标/头像格/标签有即时变暗；禁用按钮按下无反馈 |
| T4 | 非交互元素误设 `cursor:pointer` | 全量 grep：`cursor:pointer` 仅在 `button`、`.avatar-cell`（label+radio 可点）、`.msg-voice-play`（可点）、`.media-bubble-image`（可点开查看器）、`.consent [data-action]`（原型可点） | 否 | 无需改 | 桌面预览指针形状仅出现在可点元素 |
| T5 | 键盘焦点环仅局部（`checkbox`、`.msg`、`.tab`、原型全局 `:focus-visible`）；普通按钮依赖 UA 默认蓝框 | `styles.css` | 是（不统一/触摸点击可能留框） | 新增 `button:focus-visible,a:focus-visible,[role="button"]:focus-visible{outline:2px solid var(--signal);outline-offset:2px}` 与 `:focus:not(:focus-visible){outline:none}`（只针对 button/a/role=button） | 触屏点击按钮无焦点框；外接键盘 Tab 有 signal 焦点环；既有 checkbox/.msg/.tab 规则保持 |

## 4. 缩放 / 滚动

| # | 现状 | 位置 | 是否 Web 遗留 | 修复 | 验证点 |
|---|---|---|---|---|---|
| Z1 | 双指缩放页面 | `packages/ui/index.html`、`client/ios/index.html`、`client/android/index.html` 已 `width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no`；**原型缺** | 原型是 | 原型 viewport 补 `maximum-scale=1, user-scalable=no`（保留 `viewport-fit=cover`）；壳层已合规，不改 | 真机双指页面不缩放；原型的手机预览同样锁缩放 |
| Z2 | 双击缩放延迟 | 原 `touch-action` 未设 | 是 | Nova 已加 `button,a,[role=button]{touch-action:manipulation}`；原型同步 | 连续快速点两个不同按钮各自触发一次，无放大 |
| Z3 | 页面上下过拉出现浏览器回弹/下拉刷新 | 仅 `.avatar-picker .avatar-grid` 有 `overscroll-behavior:contain`；html/body 无 | 是 | html/body 加 `overscroll-behavior:none`；`.content,.messages,.dialog,.sheet,.export-body,.composer-input,.avatar-grid` 加 `overscroll-behavior:contain`；原型同 | 会话列表/设置页/弹层滑到顶/底不过拉、不刷新整页、不把滚动传给外层；聊天下拉仍是应用自己的连接重试手势 |
| Z4 | 弹层/内层滚动链传给背景 | 无 `overscroll-behavior` | 是 | 同 Z3：弹层滚动容器 `contain` | 底部弹层、对话框、头像选择器滚到底后背景页面不动 |
| Z5 | 文本自动放大（iOS text size adjust） | 无 `text-size-adjust` | 是 | `html,body` 加 `-webkit-text-size-adjust:100%;text-size-adjust:100%`；原型同 | 横竖屏切换/系统缩放后文本不二次放大 |
| Z6 | 滚动条常驻/样式 | WebView 默认叠加式滚动条（滚动时出现，不占布局） | 否（与原生滚动指示接近） | 不改；原型桌面预览可显示细滚动条，仅设计稿预览 | 真机滚动时仅短暂指示条，不常驻、不挤压内容 |
| Z7 | 横向意外滚动 | `.keel-app/.page` `overflow:hidden`；`.composer-input` `overflow-x:hidden`；长地址/URL `word-break:break-all`/`overflow-wrap:anywhere`；`textarea` 无横向 | 否 | 不改；新增 `textarea resize:none` 后无拖拽出横向风险 | 最长地址/URL/昵称/长词消息不出现横向滚动或内容裁切 |
| Z8 | textarea 右下角 resize 手柄 | 全局 `textarea{resize:vertical}`；composer 已 `resize:none`，导入/便签/其它 textarea 仍有 | 是 | 全局改 `textarea{resize:none}`；原型同步 | 导入助记词及其它 textarea 右下角无拖拽手柄 |

## 5. 输入类

| # | 现状 | 位置 | 是否 Web 遗留 | 修复 | 验证点 |
|---|---|---|---|---|---|
| I1 | iOS 聚焦输入框页面自动放大（字号 <16px） | `input,textarea{font:inherit}` 继承正文 14px；`.profile-input` 15px；仅导入 textarea 内联 16px；**原型已是 16px** | 是 | 全局 `input:not([type=checkbox]):not([type=radio]),textarea,select{font-size:16px}`；`.profile-input` 15→16；Onboarding 导入去掉多余内联 `fontSize` | 真机 iOS 逐个点击首启昵称/密码/导入、登录密码、聊天输入、设置各密码框、账号昵称、联系人备注、删除账号确认：页面不放大、视觉不回弹 |
| I2 | 拼写检查红波浪线 / 自动纠错误改地址与代码类输入 | 密码、助记词、导入、新聊天地址、设置密码框已有 `autoCorrect/spellCheck/autoCapitalize/autoComplete`；**缺口**：聊天输入框、首条消息、首启昵称、账号昵称、联系人备注 | 是（缺口部分） | ChatScreen composer：`spellCheck={false}`+`autoCapitalize="sentences"`+`autoComplete="off"`+`enterKeyHint="send"`（保留 autoCorrect）；NewChat 首条消息：`spellCheck={false}`+`autoCapitalize="sentences"`+`autoComplete="off"`+`enterKeyHint="send"`，地址：补 `autoComplete="off"`+`inputMode="text"`；Onboarding 昵称、AccountPage 昵称：`autoCorrect="off"`+`autoCapitalize="words"`+`spellCheck={false}`；ContactPage 备注：`spellCheck={false}`+`autoCapitalize="sentences"`；原型对应字段同步属性 | 聊天/首条消息无红波浪线且系统键盘仍联想；昵称不大写/不纠错；地址键盘为文本键盘无纠错 |
| I3 | 自动填充黄底/建议条 | 密码与助记词输入已 `autoComplete="off"`；WebKit 仍可能给未覆盖字段上黄底；昵称保留 `autoComplete="nickname"` | 是（兜底） | 全局 `input:-webkit-autofill,...{-webkit-box-shadow:0 0 0 1000px var(--card) inset;-webkit-text-fill-color:var(--ice);caret-color:var(--ice);transition:background-color 99999s ease-out}`；原型同；昵称的 nickname autocomplete 保留（不触发密码黄底） | 真机 iOS 聚焦/自动填充任意输入框无黄底、文字仍为 ice 色 |
| I4 | 输入光标/键盘类型属性 | 密码框 `type=password` 已设；导入 `inputMode=text`；新聊天地址缺 `inputMode`/`autoComplete`；聊天/首条消息缺 `enterKeyHint` | 部分 | 同 I2：地址 `inputMode="text"`、`autoComplete="off"`；聊天与首条消息 `enterKeyHint="send"` | 地址/导入弹文本键盘；聊天与首条消息回车键标签为 Send（系统键盘）；密码框弹安全键盘 |
| I5 | Enter 换行/提交 | 聊天 `composerEnterAction`：Enter 发送、Shift+Enter 换行、IME 组合中不发送；首条消息同；密码/删除确认 Enter 提交，已有行为 | 否 | 不改 | 真机/模拟器 Enter 发送、Shift+Enter（外接键盘）换行、中文输入法组合中 Enter 不误发 |
| I6 | 程序化 focus 抢键盘 | `Onboarding` 选 import 后聚焦 textarea；账号编辑昵称、联系人编辑备注由点按触发；无挂载自动 focus 抢键盘 | 否 | 不改；仅确认无 `autoFocus` 残留 | 首启步骤切换不自动弹键盘（除用户点 Import 进入导入） |

## 6. 其它

| # | 现状 | 位置 | 是否 Web 遗留 | 修复 | 验证点 |
|---|---|---|---|---|---|
| O1 | 文本可拖拽复制到其它 App/浏览器拖放 | 全局 `user-select:none` 后无选区可拖；输入区保留 | 是 | 全局 reset + `dragstart` prevent（输入区放行）；原型同 | 长按拖动普通文本无拖拽 ghost；输入框选词仍可系统拖放/复制 |
| O2 | 图片 callout/长按拖拽 | 同 L1/L3 | 是 | `-webkit-touch-callout:none` + `-webkit-user-drag:none` + `dragstart` prevent；MediaViewer `draggable=false`；原型同 | 长按头像/气泡图片/相册查看器图片无菜单无拖拽 |
| O3 | textarea 拖拽手柄 | 同 Z8 | 是 | `resize:none`；原型同 | 见 Z8 |
| O4 | 桌面 hover/focus UI 出现在触屏 | 同 T2/T5 | 是 | hover 仅 `@media (hover:hover) and (pointer:fine)`；焦点环仅 `:focus-visible`；原型同 | 触屏操作后无 hover 残留、无焦点蓝框 |
| O5 | 桌面开发预览滚轮/滚动条 | `packages/ui/index.html` 桌面开发态保留浏览器滚动条与鼠标滚轮 | 否（仅开发预览，非移动壳） | 不改；移动壳走 `.keel-app` 固定壳与内部滚动 | 真机无桌面控件；桌面预览正常可用 |

## 7. 原型（`prototype/index.html`）改动

- viewport 补 `maximum-scale=1, user-scalable=no`。
- 顶部 CSS 增加与共享 UI 同口径的 reset（`text-size-adjust`、`overscroll-behavior:none`、`user-select:none`、`touch-callout:none`、`tap-highlight-color:transparent`、`img,a` 禁拖、`input,textarea` 例外、`.identity-addr/.addr/.export-key` 可选、`touch-action:manipulation`）。
- `textarea` 全局 `resize:none`；输入 16px 沿用原有规则；新增 autofill 兜底。
- `.content/.messages/.sheet/.dialog` 加 `overscroll-behavior:contain`；`.dialog` 补 `max-height` 可滚。
- 14 条 hover 规则收进 `@media (hover:hover) and (pointer:fine)`；`:active` 扩展到所有启用按钮与 `[role=button]`。
- 输入属性补齐：`pw1/pw2/del-pw/bio-pw` 关闭自动填充/纠错/大写/拼写；两个昵称框 `autocorrect=off`+`autocapitalize=words`+`spellcheck=false`；`new-address` 补 `autocomplete=off`+`inputmode=text`；composer textarea 补 `enterkeyhint=send` 等。
- 脚本增加全局 `contextmenu` / `dragstart` 阻止，白名单 `SELECTABLE_SELECTOR` 放行输入区与全部可选中例外（`.settings-address-value/.settings-url/.qr-address/.export-key` 及原型 `.identity-addr/.addr`）。

## 8. 壳层/平台观察项（不属于 shared UI 本轮改动，随 0.3.7 真机核对）

1. **WKWebView 链接预览**：iOS 壳本批 `tauri.conf.json` 已落 `allowLinkPreview: false`（hash be8c606，2026-12-16 核对）；App 内也无 `<a href>`（文档由按钮经壳层 `openDoc` 打开），真机只需核对长按文本/地址无预览；`dataDetectorTypes` 默认 none，如真机仍出现电话/地址识别再交壳层。
2. **Android WebView 系统字体缩放**：系统字号放大可能经 text autosizing 影响 WebView 文本；`text-size-adjust:100%` 覆盖多数情况，如真机仍出现再评估壳层 `setTextZoom(100)`。
3. **WKWebView 滚动回弹**：外层 `.keel-app` 固定高度 `overflow:hidden` + 内部 `overscroll-behavior:contain` 已阻止；真机核对会话列表顶部下拉仍只触发应用自己的重试手势、底部不过拉。
4. **系统键盘 accessory 条（iOS Done/箭头）**：`docs/design/ui.md` §2.14 已记录 iOS 壳层 `disableInputAccessoryView: true` 去掉该条，不属 Web 可见遗留；真机复验首启/聊天键盘无 accessory 条即可。
5. **Android 开发用 harness (`client/android/src/main.tsx` + `styles.css`)**：仅 dev `/harness.html`，不进 APK，不在本轮产品排查范围。
6. **WKWebView / Android WebView 捏合缩放**：三处 `index.html` 均已 `maximum-scale=1.0, user-scalable=no`，且 `html,body` 未设 `touch-action` 以免影响内部滚动；Android Chromium 遵循 viewport meta 禁缩放，iOS WKWebView 对 `user-scalable=no` 的遵循受 `allowsMagnification`/scrollView 影响。0.3.7 真机需实测双指捏合页面不缩放、查看器内双指仍能缩放图片（`.viewer` `touch-action:none` 自绘手势）；若页面仍可捏合，交 iOS/Android 壳层关闭 WebView 内置缩放（不属 shared UI）。
7. **Android WebView 震动/长按选择**：若真机长按仍触发系统文本选择或震动反馈，交 Android 壳层核查 WebView 长按选项；页面侧 reset/JS 兜底已最大化覆盖。
8. **iOS WKWebView `:active` 历史行为**：WKWebView 对 `:active` 的应用依赖页面存在 `touchstart` 监听；0.3.7 真机需实测按钮按压 `brightness(.92)` 是否生效。若无效，出包后由共享 UI 在根节点挂非 passive 空 `touchstart` 或改 pointerdown 态（本轮冻结不处理）。

## 9. 自动化与评审

- 全量单测：`npm test -w @keel/ui`（含新增 `packages/ui/test/nativeTouch.test.ts` 源断言）+ `npm run typecheck -w @keel/ui`。
- 评审：交 Rhea·OS 评审（共享 UI + 原型清单/改动逐项核对）。
- 真机/模拟器 0.3.7：按 §1–§6 验证点覆盖首启（导入 textarea、昵称）、会话（长按气泡、图片、语音、composer）、设置（账号地址选取、导出 key、昵称、备注、密码/自动锁/会员/通知/存储）、弹层（头像选择器、举报、退出确认）、锁屏、扫码页；iOS 真机 + Android 模拟器/真机各一轮。
- 本轮不构建安装包（用户指示等下一轮）。
- **Rhea 评审（2026-12-16）**：初评有条件通过；两项已闭环——① 白名单：`KeelApp.tsx` 已补 `isSelectableText`，原型 `SELECTABLE_SELECTOR` 与 `callout:default` 已同步（主 PM 授权仅改原型/docs，未碰 `packages/ui/**`）；② `.export-key` 主 PM 裁定保留可选、Copy 优先手选兜底，文档口径已注明。**复核通过（闭环，无必改）**：Rhea 确认 `packages/ui/**` 与冻结快照一致、原型例外/event 白名单正确、文档口径一致；**遗留小项已关闭（2026-12-18 D38 `233b959`）**：已补 `nativeTouch.test.ts` 的 `isSelectableText` 断言（contextmenu 放行可编辑与 `.settings-address-value/.settings-url/.qr-address/.export-key` 四类可选文本、dragstart 仅放行可编辑）并把 overscroll 断言改为逐容器 `contain` 单次声明断言（移除全局 7 处精确计数）。非阻断备忘：共享 UI `dragstart` 仅放行 `editable`、原型同表放行例外（§4.6 已精确表述）；旧副本 `_meta/ui-redesign-20261215/web-interaction-audit.md` 已于 2026-12-18 删除，本文件（`docs/design/web-interaction-audit-2026-12-16.md`）为唯一权威；残余 UI 测试断言项已随 2026-12-18 D38 `233b959` 关闭（见前）。

## 10. 与旧《UI 差距审计（2026-12-12）》的合并与分叉差异清单（2026-12-17）

- **唯一权威**：本文件是 Web 交互 / 非原生 Web 行为与原型同步口径的唯一准绳；`docs/design/ui-gap-audit-2026-12-12.md` 已归档为简短指向，其「现状 / 缺口 / 排期建议」不得作为当前事实引用。
- **对象不同**：旧文是 2026-12-12 的功能/页面 vs 设计文档差距审计；本文是 WebView 非原生 Web 交互与属性排查/修复清单。旧文的实现现状与缺口已被 2026-12-12 晚至 2026-12-17 的提交大面积替换，逐项分叉与处置如下：

| 项 | 旧文（2026-12-12）表述 | 现事实 / 本文对应 | 处置 |
|---|---|---|---|
| 导航 | §1.1 3-tab（Chats / New / Settings）缺失，列为批次 1 | 3-tab 已落地 `1f12346`（12-12），后改为 2-tab Chats/Settings + New chat 全屏子页 `2dc202b`（12-17） | 旧文归档；以当前 `docs/design/ui.md` / 原型为准 |
| 设置 IA | 无账号卡、无六个分组，大部分缺失 | 设置页 S1–S6 收口（`de48ee0`…`316a21b`，12-15）；本文 §3 T2、§5、§9 已按设置各页验证点编写 | 旧文归档 |
| 举报 / 长按消息菜单 | `ReportSheet` 未接线，ChatScreen 无长按消息菜单 | 举报面板与会话/请求入口 `0f19ee2`、设置页帮助与关于接线/拉黑闭环 `026fb58`；本文 §1 S4、§2 L2 对 Copy/Report 长按菜单的描述与现实现一致 | 旧文归档 |
| 删除账号 | 无删除页面（UI-B 进行中） | 账号页与删除流程 `ee8f658`；本文 §5 I1 已含删除账号确认框验证点 | 旧文归档 |
| 会员 | 无会员页、升级/恢复/管理 | 会员页与付费墙 `5e10757`、设置 S5 `11c8d05`、会员两档购买 `0c0d658`；本文 §3 T2 按 `membership.css` 编写 | 旧文归档 |
| 资料 / 头像 / 备注 | 无 profile 数据、无资料页、头像仅字母块 | 资料页/预置头像池/联系人备注 `62e95b9`、资料页接线 `5074245`；本文 §1 S3、§5 I1/I2 已含账号页/联系页/备注 | 旧文归档 |
| 扫码 | 添加联系人缺扫码，空态文案存在承诺落差 | 扫码 E3 已落地（`95d1d70` 等）；本文 §8、§9 已把扫码页纳入核对范围 | 旧文归档 |
| 条款 / 隐私页面 | 首启查看器正文占位，Settings→About 缺失 | 帮助与关于接线 `026fb58`、条款正式正文 `2dc202b`；本文 §2 L4 按 `openDoc` 打开正式文档口径编写 | 旧文归档 |
| 演示模式 | 缺失（仅 dev 适配器） | 审核演示模式 `e3474b6`（12-14）；旧文已过期 | 旧文归档 |
| 排期建议 / 风险要点 | 批次 0–8 与估时；共享文件单写者；地址格式 `kl1`；完成度不虚标 | 批次均已落地或被后续布局改版取代；三条通用约束仍有效 | 仅通用约束沿用，排期不再引用 |

- **仍沿用的通用约束**：共享 UI 的 `types.ts` / `i18n.ts` / `styles.css` 并行改动须单写者；地址格式统一 `kl1…`；未验证项不得写成已完成。
- 旧文提到的无障碍 / 读屏 / 200%·130% 膨胀 / RTL / 浅色主题 / 商店截图等长期项未在本文件核对，不作现状结论；如需跟踪另开专项，不得引用旧文「现状」栏。
