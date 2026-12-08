# Keel iOS 壳

## 当前阶段

阶段 1：只用 `@keel/ui/dev` 的 dev adapter 跑通共享 UI 的首启与锁定/解锁，尚未接入 `keel-session`，也没有原生平台适配。阶段 2 接内核，阶段 3 做系统返回、键盘视口、防截屏、后台遮罩与语言跟随。

## 依赖

- macOS + Xcode 27（含 iOS 模拟器）
- Rust 1.97.1（由仓库根 `rust-toolchain.toml` 固定）
- `xcodegen`、CocoaPods（Tauri iOS 工程生成与构建需要）
- Node 26.13 / npm 11.20（仓库根 `package.json` 约束）
- 首次执行 `npx tauri ios init` 时，Tauri 会安装 `aarch64-apple-ios` 与 `aarch64-apple-ios-sim` Rust target

## 构建与运行

```bash
# 前端构建（Vite 产物到 dist/）；非 development 模式会因仍内置 dev adapter 被拒绝
npm run build

# 显式构建开发版前端（development 模式）
npm run build:dev

# 模拟器 debug 构建（无需签名；经 tauri.debug.conf.json 走 development 前端构建）
npm run tauri:ios:debug

# 安装并启动到已开机的模拟器
xcrun simctl install booted src-tauri/gen/apple/build/arm64-sim/Keel.app
xcrun simctl launch booted com.keel.app
```

也可以在 `client/ios` 下运行 `npm run tauri -- ios run "iPhone 18 Pro"` 让 Tauri 构建并启动模拟器。

### 发布构建门禁

阶段 1 的壳只接入 `@keel/ui/dev`，生产包会带上假 core 与测试钩子，因此：

- 只有 development 模式放行：`npm run build`、`npx vite build --mode staging` 等一律报错退出；`npm run dev`、`npm run build:dev` 与 `npm run tauri:ios:debug` 走放行路径。
- `tauri ios build --debug` 本身不再等于开发构建：不带参数时 `beforeBuildCommand` 走生产路径并被拒绝。必须用 `npm run tauri:ios:debug`，它通过 `--config src-tauri/tauri.debug.conf.json` 把 `beforeBuildCommand` 覆盖为 `node scripts/build-frontend.mjs --development`。
- `scripts/build-frontend.mjs` 构建前先清空 `dist/`，闸门失败时不会把上一次的 dev 产物留给直连 xcodebuild 的场景。
- 确需产出带 dev adapter 的包时，显式执行 `VITE_KEEL_DEV_ADAPTER=1 npm run build`；入口会在控制台警告这是开发包。
- 运行期还有一道兜底：生产模式且未显式开启时，入口渲染错误说明并抛出，不会静默进入 dev 体验。
- 接入 `keel-session` 后删除 dev adapter 与门禁。

## 阶段 1 验证

在 iPhone 18 Pro（iOS 27.2）模拟器上，用无头 XCUITest 驱动真实点击并截图，覆盖：首启根页 → 条款确认 → 助记词 → 三词确认 → 密码 → Done → 临时首页 → 锁定 → 空密码错误 → 解锁。截图在本机 `screenshots/phase1/`（已忽略，不入库）。

测试工程源码在 `tests/ui/`（`project.yml` + `Tests/KeelFlowTests.swift`），由脚本生成工程、构建并运行：

```bash
client/ios/scripts/ios-ui-test.sh
```

脚本用 `npm run tauri:ios:debug` 构建 debug App、启动并安装到默认的 iPhone 18 Pro 模拟器（可用 `KEEL_SIM_DEVICE` 覆盖），运行 XCUITest 后将命名截图导出到 `screenshots/phase1/`。等价的完整命令：

```bash
xcrun simctl boot "iPhone 18 Pro"
xcrun simctl install booted src-tauri/gen/apple/build/arm64-sim/Keel.app
(cd tests/ui && xcodegen generate)
xcodebuild test -project tests/ui/KeelUITests.xcodeproj \
  -scheme KeelUITests \
  -destination 'platform=iOS Simulator,name=iPhone 18 Pro'
```

启动页、Info.plist（强制 Dark）与 WebView 首帧背景统一为 `#0B1220`；改色时同步 `LaunchScreen.storyboard`、`tauri.conf.json` 的 `backgroundColor` 与 `index.html` 的兜底背景。

## 产物与版本

- `src-tauri/gen/apple` 由 `tauri ios init` 生成，纳入版本管理；`gen/apple/build`、`Externals` 与 `.tauri` 是构建产物，已忽略。
- 版本只认 `src-tauri/tauri.conf.json` 的 `version`；改动后需重新生成 iOS 工程，避免 App 与扩展版本不一致。
- App 图标由 `design/logo/export/ios/AppIcon-1024.png` 经 `npm run tauri -- icon ../../design/logo/export/ios/AppIcon-1024.png -o src-tauri/icons` 生成，来源记录在 `src-tauri/icons/icon-manifest.json`。
- 改图标后，`tauri ios init` 不会覆盖已存在的图标集；需要把 `src-tauri/icons/ios/*.png` 同步到 `src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/`，否则 App 仍显示旧图标。

## 已知坑

- iOS 输入框聚焦时，WKWebView 会因输入字体小于 16px 自动放大页面，且放大状态会带到后续页面。当前壳在 `index.html` 的 viewport 里禁用缩放（`maximum-scale=1, user-scalable=no`），不改共享 UI 外观；代价是禁用双指缩放，阶段 3 评估改为 16px 输入字号或其他方案。
- Xcode 27 默认开启脚本沙箱，可能拒绝 Rust 构建脚本读取 `gen/apple/.tauri`；出现时在模板/工程设置里置 `ENABLE_USER_SCRIPT_SANDBOXING: NO`。
- 同一时刻只允许一个 `tauri ios` 构建，否则会争抢共享的 `.tauri/cli-options-server.json`。
- 当前 `gen/apple` 直接由 CLI 生成；引入 entitlement、Info.plist 或原生源码后，改为维护 `src-tauri/ios/` 模板并用脚本重新生成，不要把手工修改留在 `gen/apple`。
