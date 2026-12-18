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
# 前端构建（经构建脚本，先清 dist）；非 development 模式会被闸门拒绝
npm run build

# 显式构建开发版前端（development 模式）
npm run build:dev

# 临时产出带 dev adapter 的 release 前端（仅本地验证，不得分发）
npm run build:release-dev

# 模拟器验收包（release 配置 + 生产前端 + 生产地址；注入 yyMMddHHmm 构建号、
# 校验产物 CFBundleShortVersionString / CFBundleVersion 与 usage 描述后还原 plist）
# 产物：src-tauri/gen/apple/build/arm64-sim/Keel.app
CARGO_BUILD_JOBS=4 bash scripts/ios-sim-package.sh

# 模拟器 debug 构建（无需签名；经 tauri.debug.conf.json 走 development 前端构建）；
# 与上面的 release 验收包共用 build/arm64-sim/Keel.app，后构建的覆盖先构建的
npm run tauri:ios:debug

# 真机 debug 构建（默认 aarch64 target，需签名；经同一配置走 development 前端构建）
npm run tauri:ios:debug:device

# 安装并启动到已开机的模拟器
xcrun simctl install booted src-tauri/gen/apple/build/arm64-sim/Keel.app
xcrun simctl launch booted com.huaxia.keel

# 真机安装 release 归档产物（Apple Development 签名，内嵌开发 profile 含已注册测试设备）
xcrun devicectl device install app --device <UDID> src-tauri/gen/apple/build/keel-ios_iOS.xcarchive/Products/Applications/Keel.app

# 或先导出开发签名 IPA 再安装（与发布归档同一 release + 生产配置，仅导出方式不同；
# 连生产地址、开发签名仅限本机测试设备，不得外传）
bash scripts/ios-archive.sh --export-method debugging   # → src-tauri/gen/apple/build/arm64/Keel.ipa
```

也可以在已开机的模拟器上运行 `npm run tauri:ios:run`，构建、安装并启动 App；目标设备与 UI 测试共用同一套 UDID 解析（`KEEL_SIM_UDID` 优先，否则 `KEEL_SIM_DEVICE`，默认 `iPhone 18 Pro`），目标设备未开机时直接报错退出。`tauri ios run` 会按真机 SDK 构建并要求签名，本机不可用，脚本因此直接用 simctl 安装启动。

debug 构建默认连预发（staging）服务（`Debug.xcconfig` → `https://keel-dev-api.dessage.org`）；连生产或本地回环都属于显式覆盖，见下文。

### 预发验收构建（staging）

debug 构建默认已连预发服务。只有需要显式覆盖基址时，才在 debug 构建上再叠加一份 staging 配置：

```bash
cd client/ios
CARGO_BUILD_JOBS=4 npm run tauri:ios:debug -- --config src-tauri/tauri.staging.conf.json
```

- `tauri:ios:debug` 本身已带 `--config src-tauri/tauri.debug.conf.json`（development 前端 + 构建闸门放行）；Tauri CLI 允许重复传 `--config`，按给出顺序合并，后给的 `tauri.staging.conf.json` 只把 `bundle.iOS.infoPlist` 覆盖为 `Info.staging.plist`，其余仍取 debug 配置。
- `Info.staging.plist` 把 `KeelMessagingBaseURL` 固化为预发基址（当前为 `https://keel-dev-api.dessage.org`，以 `server/DEPLOYMENT.md` §9 为准，不要凭记忆手改或手打域名）；该变体仅用于显式覆盖，默认 debug 已是同一基址。
- Staging 配置与预发/生产 Info.plist 覆盖只用于本地/内部调试：**debug/staging 只能本机调试（禁外发），不得归档、不得上传 TestFlight/App Store**；TestFlight 与正式版一律 release 配置 + 生产地址，归档门禁见下文「发布构建门禁」。
- 构建会把具体 URL 展开写入生成工程 `src-tauri/gen/apple/keel-ios_iOS/Info.plist`，因此构建后必须还原并在证据里说明：

```bash
git checkout -- client/ios/src-tauri/gen/apple
git status --short
```

- 只传 `--config src-tauri/tauri.staging.conf.json` 而不经 `tauri:ios:debug`，会丢掉 debug 的 `beforeBuildCommand` 覆盖，生产前端会被构建闸门拒绝；不要这样跑。

### 本地回环联调

默认不连 loopback（`Debug.xcconfig` 指向 staging）。需要本机服务联调时显式覆盖：

- 临时改 `src-tauri/ios-config/Debug.xcconfig` 的 `KEEL_MESSAGING_BASE_URL`（注意 `//` 在 xcconfig 里是注释，需写成 `http:/$()/127.0.0.1:8787`）；或
- 在 Xcode 的 target Build Settings → User-Defined 增加 `KEEL_MESSAGING_BASE_URL = http://127.0.0.1:8787`；或直接给 xcodebuild 追加构建设置：

```bash
cd client/ios/src-tauri/gen/apple
xcodebuild -project keel-ios.xcodeproj -scheme keel-ios_iOS -configuration debug \
  -destination 'generic/platform=iOS Simulator' \
  KEEL_MESSAGING_BASE_URL=http://127.0.0.1:8787 build
```

生成工程的 Xcode 配置名是小写（`debug` / `staging` / `release`，取自 `project.yml` 的 `configs:`）；写成大写会落到默认配置，构建设置按错误的 xcconfig 解析。

不要用环境变量前缀把它传给 `npm run tauri:ios:debug`——环境变量不会进入 Xcode build settings，不会生效。直连 xcodebuild 也不会执行前端构建，需先跑 `npm run build:dev` 产出 development 前端。

pre-build 规则（`Assert Messaging Base URL`）只允许 `http://127.0.0.1:*` 与 `http://localhost:*`，且仅在 `CONFIGURATION=Debug` 时放行；远程明文 http 与其它非 https 地址一律构建失败。联调结束后把 `Debug.xcconfig` 改回 staging。

### 生产验收构建（production）

需要让客户端连生产服务做验收时，在 debug 构建上叠加生产配置（**会写入生产数据，只允许在授权的验收中用测试账号操作**）：

```bash
cd client/ios
CARGO_BUILD_JOBS=4 npm run tauri:ios:debug -- --config src-tauri/tauri.production.conf.json
```

- 与 staging 相同的合并规则：npm 脚本已带 `--config src-tauri/tauri.debug.conf.json`，Tauri CLI 按顺序合并后给的 `tauri.production.conf.json`，只把 `bundle.iOS.infoPlist` 覆盖为 `Info.production.plist`，其余仍取 debug 配置。
- `Info.production.plist` 把 `KeelMessagingBaseURL` 固化为生产基址（以 `server/DEPLOYMENT.md` 为准，不要凭记忆手改或手打域名）。
- 构建会把具体 URL 展开写入生成工程 `src-tauri/gen/apple/keel-ios_iOS/Info.plist`，构建后必须还原并在证据里说明：

```bash
git checkout -- client/ios/src-tauri/gen/apple
git status --short
```

- 不要绕过 `tauri:ios:debug` 只传生产配置（会丢 `beforeBuildCommand` 覆盖、被构建闸门拒绝）；也不要与 staging 配置同时传。

### 发布构建门禁

- **商店包必须连生产（2026-12-14 硬约束，无豁免开关）**：生产基址只在 `src-tauri/ios-config/Base.xcconfig` 定义（`KEEL_MESSAGING_PROD_URL`），`Release.xcconfig` 由它派生 `KEEL_MESSAGING_BASE_URL`；`Debug`/`Staging` 也 include 该文件供门禁比较，脚本不含任何域名字面量，其它 xcconfig 不含**生产**域名字面量（改生产地址只改 `Base.xcconfig`，取值以 `server/DEPLOYMENT.md` 为准）。build phase `Assert Messaging Base URL` 执行三道检查：①归档判定：`ACTION` 为 `install`/`archive` 或其它非 build/clean/test/analyze/build-for-testing/test-without-building 的值，或 `BUILD_DIR` 含 `ArchiveIntermediates`、`ARCHIVE_PATH` 非空，即按归档处理；设备归档（SDK 非 Simulator）只允许 release 或**仅限 debug 配置**的开发签名（`EXPANDED_CODE_SIGN_IDENTITY` 与 `CODE_SIGN_IDENTITY` **任一**含 Development/Developer；EXPANDED 常为 SHA-1 哈希、以 `CODE_SIGN_IDENTITY` 的 `iPhone Developer` 名称判定；staging 开发签名也拒，分发签名与缺签名仍拒）；开发签名归档仅限 debug 配置本机调试，任何归档都不得用于分发重签。模拟器归档为本地调试豁免该条，但仍受地址与 plist 校验；`SDK_NAME`/`PLATFORM_NAME` 缺失按设备归档 fail closed，staging/debug 的**分发签名**设备归档一律失败（即使其基址被改成生产地址也不行），文案「归档只允许 release 配置 + 生产地址或开发签名；分发签名的 staging/debug 设备归档不得归档、不得上传」；②release 配置的任何构建都要求 `KEEL_MESSAGING_BASE_URL` 等于 `KEEL_MESSAGING_PROD_URL`；③归档与 release 构建还会读取生成的 `keel-ios_iOS/Info.plist` 里的 `KeelMessagingBaseURL` 实值，与 xcconfig 不一致（例如叠加 staging Info.plist 覆盖）即失败，取不到该键也失败。**TestFlight 与正式版一律 release 配置 + 生产地址；debug/staging 只能本机调试（禁外发）。**
- **构建号（CFBundleVersion）门禁**：发布包必须经 `bash scripts/ios-archive.sh` 归档。脚本按 UTC 时间生成 `yyMMddHHmm` 构建号（10 位、不依赖 git），注入受跟踪的 `gen/apple/keel-ios_iOS/Info.plist`，执行 `tauri ios build --target aarch64 --ci --export-method app-store-connect --config '{"bundle":{"iOS":{"bundleVersion":"<时间戳>"}}}'`（release + 生产地址由上面的工程内闸门再验；`--config` 必须带：`tauri ios build` 归档前会按 `bundle.iOS.bundleVersion`（未设时回退 `version`）执行 `xcrun agvtool new-version -all` 重写 Info.plist，不带就会把注入的时间戳改回 `tauri.conf.json` 里的 `1`；`--export-method` 还可用 `debugging` 导出开发签名 IPA，见上文；该导出同样是 release 配置 + 生产地址、连生产服务，**仅限本机测试设备，不得外传**），归档后从导出 IPA 的 `Payload/Keel.app/Info.plist` 回读 CFBundleVersion（解包到临时文件后 `plutil -extract`；IPA 缺失时回退 xcarchive 产物），与注入值比对，不一致即失败；无论成功与否，退出时都会把 Info.plist 整文件还原（字节级回到注入前字节，正常流程下即提交值，`git status` 干净，而非仅回写值）。**缺这一步的后果**：`CFBundleVersion` 仍是仓库提交值 `1`，与历史构建同号，App Store Connect 会直接拒收。手工分两步跑时（`ios-build-number.sh --apply` → `tauri ios build …`），构建后必须执行 `bash scripts/ios-build-number.sh --restore`，且不得提交时间戳值。同一分钟内重建会再次撞号：等下一分钟重出，或手工 +1（+1 后不要再跑 `--apply`，否则会被更小的时间戳覆盖）。
- **出包并发与产物新鲜度**：`ios-archive.sh` 与 `ios-sim-package.sh` 启动即取机器级共享构建锁 `${TMPDIR:-/tmp}/keel-ios-build.lock`（macOS 无 `flock(1)`，用 python3 `fcntl.flock` 对继承 FD 非阻塞加锁；进程退出或被杀由内核自动释放），并发第二个直接报错退出，不再互删 `$TMPDIR/keel-ios-cfbundleversion.<hash>.orig` 备份；备份本身以临时文件 + rename 原子写入。`ios-sim-package.sh` 另校验产物 `Info.plist` 的 mtime ≥ 本次构建开始时间，防止同一分钟内重跑读到上一次的旧产物（时间戳相同）而伪成功。

阶段 1 的壳只接入 `@keel/ui/dev`，生产包会带上假 core 与测试钩子，因此：

- 只有 development 模式放行：`npm run build`、`npx vite build --mode staging` 等一律报错退出；`npm run dev`、`npm run build:dev`、`npm run tauri:ios:debug` 与 `npm run tauri:ios:run` 走放行路径。`vite preview` 不打包，不受闸门影响。
- `tauri ios build --debug` 本身不再等于开发构建：不带参数时 `beforeBuildCommand` 走生产路径并被拒绝。必须用 `npm run tauri:ios:debug`（真机用 `npm run tauri:ios:debug:device`）或 `npm run tauri:ios:run`，它们通过 `--config src-tauri/tauri.debug.conf.json` 把 `beforeBuildCommand` 覆盖为 `node scripts/build-frontend.mjs --development`。
- `tauri ios build --config src-tauri/tauri.debug.conf.json`（不带 `--debug`）是 release 配置 + development 前端，属误用，不要这样跑。
- `scripts/build-frontend.mjs` 构建前先清空 `dist/`，闸门失败时不会把上一次的 dev 产物留给直连 xcodebuild 的场景；`npm run build` 与 Tauri 构建都走这个脚本。脚本在非 development 构建中会剥掉 `VITE_KEEL_DEV_ADAPTER`，避免 shell export 漏进 release。
- 确需产出带 dev adapter 的前端做临时验证时，用 `npm run build:release-dev`；它只用于本地验证，产物不得分发，构建后会在 `dist/DEV_BUILD` 留标记以便与正常包区分。该口子不能通过 `VITE_KEEL_DEV_ADAPTER=1 npm run build` 复现。
- 运行期还有一道兜底：生产模式且未显式开启时，入口渲染错误说明并抛出，不会静默进入 dev 体验。
- 接入 `keel-session` 后删除 dev adapter 与门禁。

## 阶段 1 验证

在 iPhone 18 Pro（iOS 27.2）模拟器上，用无头 XCUITest 驱动真实点击并截图，覆盖：首启根页 → 条款确认 → 助记词 → 三词确认 → 密码 → Done → 临时首页 → 锁定 → 空密码错误 → 解锁。截图在本机 `screenshots/phase1/`（已忽略，不入库）。

测试工程源码在 `tests/ui/`（`project.yml` + `Tests/KeelFlowTests.swift`），由脚本生成工程、构建并运行：

```bash
client/ios/scripts/ios-ui-test.sh
```

UI 测试口令没有默认值，运行前必须由操作员经环境注入三项：`KEEL_TEST_PASSWORD`（主口令）、`KEEL_TEST_NEW_PASSWORD`（改密用，需不同于主口令）、`KEEL_TEST_DURESS`（胁迫口令，需不同于主口令）。脚本缺任一项直接退出，并把值以 `TEST_RUNNER_` 前缀转交测试进程；口令只存在于本次命令环境，不写入文件、不进入截图或日志。直接调用 `xcodebuild test` 时同样需要导出 `TEST_RUNNER_KEEL_TEST_PASSWORD` 等三项。

脚本用 `npm run tauri:ios:debug` 构建 debug App、启动并安装到模拟器，运行 XCUITest 后将命名截图导出到 `screenshots/phase1/`。目标模拟器先解析成唯一 UDID 再操作：优先 `KEEL_SIM_UDID`，否则按 `KEEL_SIM_DEVICE`（默认 `iPhone 18 Pro`）在可用设备里取最新 iOS runtime 的同名设备；解析不唯一或找不到会直接报错。脚本启动的模拟器在测试结束后自动关闭，原本已开机的保持不动。脚本与 `tauri:ios:run` 共用 `tests/ui/.ui-test.lock` 加锁，同一工作区同一时刻只跑一个，并行调用会直接报错退出；锁是 per-worktree 的，跨 worktree 不互斥，系统级同一台模拟器同一时刻也只应跑一个脚本。等价的完整命令（`SIM_UDID` 按上述规则解析）：

```bash
SIM_UDID=...  # 解析出的目标设备 UDID
npm run tauri:ios:debug
xcrun simctl boot "$SIM_UDID"   # 已开机则跳过
xcrun simctl bootstatus "$SIM_UDID" -b
xcrun simctl install "$SIM_UDID" src-tauri/gen/apple/build/arm64-sim/Keel.app
(cd tests/ui && xcodegen generate)
xcodebuild test -project tests/ui/KeelUITests.xcodeproj \
  -scheme KeelUITests \
  -destination "id=$SIM_UDID"
```

外观入口已开启，C1 静态待翻转项已全部落盘：启动页使用 `LaunchBackground` 命名色（`Assets.xcassets/LaunchBackground.colorset` 的 Any 浅色 `#F4F8F7` / Dark 深色 `#0B1220`，storyboard namedColor 经资产目录按 trait 取色），`Info.plist` 的 `UIUserInterfaceStyle` 为 `Automatic`；`tauri.conf.json` 不设静态 `backgroundColor`（Tauri v2 不支持动态 Any/Dark，wry 回退系统背景，首帧后由运行时 `setSystemBars({ dark })` 设置精确品牌色 `#F4F8F7`/`#0B1220`）。`index.html` 在 head 先执行 ES5 首帧门控（`APPEARANCE_SETTING_ENABLED = true`）：读取 `keel.theme.v1`（仅 `system`/`light`/`dark` 有效）与 `prefers-color-scheme: light` 计算 effective 写入 `data-theme` 并置 `data-appearance="on"`，内联背景按 `html[data-theme="light"]`/`html[data-theme="light"] body` 切 `#F4F8F7`（深色 `#0B1220`），其余 token 由共享 `styles.css` 处理。有效主题与固定深色面由 `setSystemBars({ dark })` 经 `ThemeBridge` 的 WKWebView 消息处理器 `keelSystemBars` 同步状态栏图标与窗口/WebView 背景（不新增 Tauri 命令/事件）；桥在 `setup`、页面加载、窗口聚焦与前台激活时幂等安装处理器并持续重试，`platform.ts` 缓存最后样式并在 app active 时补发；C3 UI 已在 `await scanStop()` 后发送恢复样式。改色时同步 colorset、`ThemeBridge.mm` 与 `index.html`。

## 产物与版本

- `src-tauri/gen/apple` 由 `tauri ios init` 生成，纳入版本管理；`gen/apple/build`、`Externals` 与 `.tauri` 是构建产物，已忽略。
- 版本只认 `src-tauri/tauri.conf.json` 的 `version`；改动后需重新生成 iOS 工程，避免 App 与扩展版本不一致。
- App 图标由 `design/logo/export/ios/AppIcon-1024.png` 经 `npm run tauri -- icon ../../design/logo/export/ios/AppIcon-1024.png -o src-tauri/icons` 生成，来源记录在 `src-tauri/icons/icon-manifest.json`。
- 改图标后，`tauri ios init` 不会覆盖已存在的图标集；需要把 `src-tauri/icons/ios/*.png` 同步到 `src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/`，否则 App 仍显示旧图标。

## 本地存储与账号擦除（P1b-1）

- 壳在 `lib.rs` 启动时、`CoreState::new` 之前按数据目录创建唯一存储栅栏（`keel_session::StorageGate`），并注入每一次服务构建（`MessagingService::open_ready`）。擦除、锁屏、登出、缓存清理、启动维护、fail-closed 清理与退出清理都先取写租约再删除；锁序固定 `erase_ops → 维护租约 → cleanup_ops → 消息库`，删除段内只用 `*_locked` 内核入口。
- **擦除失败即进程内 fail-closed**：闩锁保持置位，本进程不再接受擦除重试、服务构建或写入；重试只发生在重启后的启动残留补偿（`cleanup_residual_account_data`）。`account_delete_begin` 在闩锁置位时按失败返回，不得绕闩锁取租约。
- 本批只覆盖壳侧：内核媒体写链仍在 legacy 无 gate 路径，待 P1b-2 接入（G1 未关闭）。

## 已知坑

- iOS 输入框聚焦时，WKWebView 会因输入字体小于 16px 自动放大页面，且放大状态会带到后续页面。当前壳在 `index.html` 的 viewport 里禁用缩放（`maximum-scale=1, user-scalable=no`），不改共享 UI 外观；代价是禁用双指缩放，阶段 3 评估改为 16px 输入字号或其他方案。
- Xcode 27 默认开启脚本沙箱，可能拒绝 Rust 构建脚本读取 `gen/apple/.tauri`；出现时在模板/工程设置里置 `ENABLE_USER_SCRIPT_SANDBOXING: NO`。
- `tests/ui/.ui-test.lock` 用 pid 判断存活；PID 复用可能让崩溃留下的锁被误判为存活，必要时手动删除 `tests/ui/.ui-test.lock` 与 `tests/ui/.ui-test.lock.reclaim`。
- 同一时刻只允许一个 `tauri ios` 构建，否则会争抢共享的 `.tauri/cli-options-server.json`。`ios-archive.sh` 与 `ios-sim-package.sh` 已通过 `${TMPDIR:-/tmp}/keel-ios-build.lock` 互斥（并发调用第二个直接失败，锁在持锁进程退出时由内核释放）；其它直接跑 `tauri ios build` 的路径（`ios-ui-test.sh`、`ios-run.sh`、手工命令）仍须自行避让。
- 当前 `gen/apple` 直接由 CLI 生成；引入 entitlement、Info.plist 或原生源码后，改为维护 `src-tauri/ios/` 模板并用脚本重新生成，不要把手工修改留在 `gen/apple`。
- **不要重跑 `npx tauri ios init`**：会覆盖 `src-tauri/gen/apple` 下的手工修改，包括 `keel-ios_iOS/keel-ios_iOS.entitlements` 中的 `com.apple.developer.default-data-protection = NSFileProtectionComplete`。Tauri 2 的 iOS 配置段（`bundle.iOS`）没有 entitlements 入口，无法写进 `tauri.conf.json`；改工程配置时直接改 `gen/apple` 并提交，或先迁移到 `src-tauri/ios/` 模板再生成。
