# D24 评估：WKWebView 折叠态重绘延迟（iPhone Duo 外屏）

状态：**评估完成，仅文档，未改运行时代码**（2026-12-18，0.3.22 纯工程项批）。
范围：`client/ios` 壳与 Tauri/wry 0.58.2 / Tauri 2.13.0 实际行为；只读核对共享 UI（`packages/ui`）与既有验收证据（`/tmp/keel-ios-accept/`、`_meta/ui-redesign-20261215/settings-implementation-stages.md`）。
结论摘要：现象属实，但只在 **iPhone Duo 模拟器折叠外屏（`--display=1`，466×678pt）** 复现；点击事件与 React 状态均已生效，新状态在滚动/下一次触摸后立即出现。代码盘点未发现应用、壳层、CSS 或 rAF 侧原因；判定为 **WKWebView 在折叠外屏的渲染提交时序问题，或 `simctl io screenshot --display=1` 的折叠外屏取帧延迟**（二者均在 iOS/模拟器侧，不在 `client/ios` 可控范围）。**不做壳层绕行**，验收按既有口径在折叠态截图前补一次无害触摸。

## 1. 现象与证据

来源：`_meta/ui-redesign-20261215/settings-implementation-stages.md`

- `:252`（2026-12-15）：折叠态点 `Change nickname` 链接，axe 报 `Tap at (242,130) completed successfully`，点击前后 `simctl` 截图逐字节相同（SHA-1 `b4d64059…`）；同会话点昵称文字本体可进编辑态。后续用户本人在折叠态真手指点按确认 `Change nickname` / `Change avatar` 均正常（`:252`），点 `Delete account` 行也成功进入删除页（`:254`）。
- `:256`（2026-12-15，Ivy 实证）：折叠态下点击已生效但画面停在旧帧，直到下一次触摸才重绘。证据链：4b 点链接后 1.5s 截图逐字节不变，滚动一下即出现编辑态；5 点 chevron 后两帧不变，下一次触摸才显示删除页。因此 4b/5 的「点不动」**不是 onClick 失效，而是渲染/出帧滞后**。
- `:295`（2026-12-15，S5 新包 `11c8d05`）：折叠态验收再次复现「点昵称需补触摸」，与已记录口径一致；7 项 PASS。
- `:258`：`axe describe-ui` 只见一个 scroll-view，**WKWebView 内容不进 AX 树**；折叠态只能按坐标点按，且受重绘滞后影响，截图判读需「补一次无害触摸」后才可信。
- `:246` / `:299`（展开态 `--display=3`，951×669pt，截图 2853×2007px）：设置各页与导航截图逐项 PASS，未见重绘滞后。
- `:359` 起（Android 真机 `R3CRB0JSJPZ`，折叠视口 360×832）：折叠态复验 PASS，未见同类现象。
- `:368` 起（2026-12-16，iPhone Duo 模拟器 `D5641516-094D-45F2-9ACB-DC762636EB5D`，iOS 27.2，外屏 466×678pt，`--display=1`）：新 arm64-sim 包复验删号页与昵称编辑态 PASS（`/tmp/keel-ios-accept/s5-folded/2-nick-edit.png`、`2-nick-after-cancel.png`）。

截图哈希（折叠态全部 1398×2034px = 466×678pt @3x；`/tmp/keel-ios-accept/`）：

| 截图 | 时间 | SHA-1 | SHA-256 前 16 位 | 内容 |
| --- | --- | --- | --- | --- |
| `g1-acc.png` | 2026-12-15 22:25:26 | `b4d64059…` | `fa508648f2e978bb` | Account 页（未编辑态） |
| `g2-4b.png` | 2026-12-15 22:25:38 | `b4d64059…` | `fa508648f2e978bb` | 与 g1 逐字节相同（点击后 12s 仍旧帧） |
| `folded-fixes/4b-fail.png` | 2026-12-15 22:25:50 | `b4d64059…` | `fa508648f2e978bb` | 与 g1/g2 逐字节相同 |
| `g3-scrolled.png` | 2026-12-15 22:26:06 | 不同 | `e65000e7642adc2a` | 滚动后：Account 页编辑态（输入框「测试B」、Save/Cancel、3/24） |
| `folded-fixes/4b-change-nickname.png` | 2026-12-15 22:30:59 | 不同 | `62c53b4e162bdac6` | 人工点按后的编辑态终态 |

观察事实归纳：

1. 点击事件已处理：下一次触摸/滚动立即看到点击后的新状态（编辑态表单回填昵称、删号页整页出现），且人工手指点按均能正常进入对应页面。
2. 受影响交互不止一个：行内链接切编辑态（`AccountPage.startEditing`）、设置页路由切换（`Delete account` → 删除页）、头像选择弹层；不存在单一组件或单一状态更新路径。
3. 仅在折叠外屏出现：展开态（同模拟器 `--display=3`）与 Android 折叠真机均正常；折叠态在 `11c8d05` 新包与 12-16 新 arm64-sim 包均能完成验收。

## 2. 代码路径盘点（只读）

### 2.1 UI 状态与事件层（`packages/ui`，只读核对）

- `AccountPage.tsx` 的 `startEditing` 只是 `setEditingNickname(true)`；`useEffect` 中 `requestAnimationFrame` 仅用于聚焦输入框。`Change avatar` 打开选择器、`Delete account` 设置页导航（`SettingsScreen.tsx` 的 `setPage`）均不依赖 rAF。
- `packages/ui/src/styles.css` 中 `.keel-app` 为 `position: fixed` + `top: var(--keel-vv-top)` + `height: var(--keel-vv-height, 100dvh)`；`will-change: transform` 仅用于 `MediaViewer` 轨道/帧/图片，无 `backdrop-filter`；`:active` 仅对按钮加 `filter: brightness(0.92)`。没有会吞掉绘制或把内容留在旧层的规则。
- `packages/ui/src/viewport.ts` 的 `useVisualViewportLayout` 只在 `visualViewport` 的 `resize`/`scroll`、`orientationchange`、`pageshow`、`visibilitychange`、`focusin/focusout` 和根节点 style 变更时重算 CSS 变量，不负责触发绘制，也不会在点击后把视口尺寸写回导致画面冻结。

### 2.2 iOS 壳层（`client/ios/src-tauri`，只读核对）

- 壳层直接使用 Tauri 2.13.0 + wry 0.58.2 的标准 `WKWebView`（`client/ios/src-tauri/Cargo.lock`），未自定义 layer、display link、渲染事务或 `setNeedsDisplay` 路径。
- `src/lib.rs`：
  - `safe_area::apply` 只在 `on_page_load(Finished)` 和 `WindowEvent::Resized | ScaleFactorChanged | Focused(true)` 时注入 `--keel-safe-bottom`；
  - `safe_area::start` 另有启动后 300/1000/2000/3000/5000ms 的 5 次定时注入，合计约 11.3s 后停止；
  - `screen_guard::install` 的黑色遮罩只在 shield/hold（退后台、助记词预览、硬锁保持）时挂载，正常设置页点按期间不存在遮罩；
  - `scanner/ios.rs` 仅在相机预览期间临时将 WKWebView 设为非 opaque，设置页流程不进入；
  - `lifecycle_watch.rs` 只转发系统 active 状态，不参与绘制调度。
- `tauri.conf.json` 窗口仅配置 `width/height`、`backgroundColor: "#0B1220"`、`disableInputAccessoryView: true`、`allowLinkPreview: false`；`Info.plist` 为 `UIRequiresFullScreen=true`、仅竖屏（`UISupportedInterfaceOrientations` 只有 Portrait），`UIUserInterfaceStyle=Dark`。
- 折叠外屏上应用内容宽度约 366pt、右侧约 100pt 为系统状态栏/停靠列（`_meta` `:95` 已单列「Duo 折叠态右侧约 280px 黑边待查问题」），这是独立布局观察，与「点击后旧帧」无因果关系；展开外屏 951×669pt 下布局正常。

### 2.3 差异与排除

| 排查项 | 结论 |
| --- | --- |
| click/onClick 失效或命中区错误 | 排除：点击后状态已变，下一次触摸/滚动显示新页；人工点按 PASS（`:252`、`:254`） |
| rAF / focus 时序（仅 4b 可能） | 排除：`Delete account` 路由切换不依赖 rAF，同样出现旧帧（`:256`） |
| 遮罩/黑幕/内核锁 | 排除：旧帧是上一页内容而非黑屏；`screen_guard` 只在 shield/hold 挂载，期间无锁屏事件 |
| safe-area 定时 eval 干扰 | 排除：定时器只在启动后 11.3s 内运行；复现截图在启动数分钟后，且 `Focused(true)` 注入只改 CSS 变量，不阻塞 WebKit 提交 |
| 壳层渲染自定义代码 | 无：使用 wry 默认 WKWebView，壳层没有 layer/事务控制 |
| 仅折叠外屏 | 是：展开态（`--display=3`）与 Android 真机折叠视口 PASS；折叠外屏反复复现（12-15 两个包、12-16 新包） |

## 3. 根因判断与边界

- **直接原因**：点击后的 DOM/React 更新已提交到页面，但折叠外屏上的新帧没有立即提交/刷新；下一次触摸（含滚动）触发一次新的渲染事务后即显示正确内容。问题位于 `WKWebView` 的渲染提交/出帧链路，而非应用事件或状态层。
- **边界**：现有证据全部来自 `simctl io screenshot --display=1` 单帧截图时序，且折叠态 WKWebView 内容不在 AX 树内（`:258`），无法用 AX/JS 在当次会话里独立读取 DOM 状态。因此当前证据无法进一步区分：
  1. 折叠外屏上 WKWebView 页面真的停留在旧帧（例如 iOS 27 折叠屏外屏的 display link / occlusion 状态导致 WebKit 渲染更新未及时 flush）；或
  2. `simctl` 对折叠外屏（`--display=1`）的取帧在无新触摸时复用了上一帧缓存。
  两者都属于 **iOS 模拟器/系统侧限制**，不是 `client/ios` 壳层或共享 UI 代码能控制的路径。
- **为何不做域内绕行**：WKWebView 的页面渲染在独立进程，Tauri/wry 没有公开 API 可强制其立即提交帧；在壳层或 UI 注入周期性 rAF/timer、强制改样式、模拟触摸或 `setNeedsDisplay` 等写法既无法证实能修根因，又会带来额外 CPU/耗电、可能掩盖问题并触碰共享 UI/契约，不符合「属上游/系统限制则记录证据与结论，不硬做绕行」的口径。
- **未决与后续验证建议**（本次没有设备操作授权，未新跑模拟器/真机实验）：
  1. 若需区分「真机显示延迟」与「simctl 取帧延迟」：在折叠外屏用系统屏幕录制（而非 `simctl` 单帧截图）观察点击后画面，或在折叠外屏放一个原生 UIKit 控件改标签做对照实验；原生控件同样停在旧帧则指向显示/取帧链路，仅 WKWebView 则指向 WebKit。
  2. 若在真机折叠屏复现且屏幕确实停留旧帧，应作为 WebKit/iOS 缺陷上报 Apple；升级 Xcode/iOS 模拟器 runtime 后复测。
  3. 在得到新证据前，验收自动化沿用 `:258` 口径：折叠态截图判读前补一次无害触摸/滚动，以触摸后帧为准；功能正确性以「触摸后画面 + 后续导航」判定，不把单帧旧画面判为点击失败。

## 4. 结论与改动范围

- 结论：**非应用/壳层缺陷，属 iOS 折叠外屏 WKWebView 渲染提交延迟或模拟器折叠屏取帧延迟；不修运行时代码，不加绕行**。D24 可记为「评估完成，上游/模拟器限制」。
- 本项改动：仅新增本评估文档 `client/ios/docs/wkwebview-folded-repaint-evaluation.md`；未修改 `client/ios/src-tauri/**`、`packages/ui/**`、`crates/**`、版本文件或构建清单。
- 门禁：纯文档改动，`git diff --check` 通过；未跑 Rust/前端测试（无运行时代码变更）。
