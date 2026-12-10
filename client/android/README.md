# Keel Android 壳

## 构建与校验

- 构建：`npm run tauri -- android build --debug`
- 安装：`adb install -r <apk>`
- 校验：`npm run check`（targetSdk、minSdk、release cleartext、备份开关、16 KB ELF 对齐、zipalign）
- 静态校验：`bash scripts/check-android.sh --static`（不依赖 APK，CI 使用；APK 对齐与 zipalign 会显式跳过）

## 构建 profile（messaging 基址）

生产与预发地址在编译期注入 Rust（`option_env!("KEEL_MESSAGING_BASE_URL")`）。Tauri 先编 Rust 再打包，gradle flavor 无法向 `option_env!` 提供值，因此由脚本设置环境变量后调用构建：

| profile | 命令 | messaging 基址 | 用途 |
| --- | --- | --- | --- |
| debug | `bash scripts/build-android.sh --profile debug` | 不注入；Rust 回退 `http://127.0.0.1:8787` | 本地联调，真机先 `adb reverse tcp:8787 tcp:8787` |
| staging | `bash scripts/build-android.sh --profile staging` | `https://keel-dev-api.dessage.org` | 预发，release 构建 |
| release | `bash scripts/build-android.sh --profile release` | `https://keel-api.dessage.org` | 生产，release 构建 |

- 其余参数原样透传给 `tauri android build`：`bash scripts/build-android.sh --profile release --target aarch64`。
- staging/release 只接受 `https://` 基址：脚本先拒绝 `http://`，`src-tauri/build.rs` 在 release profile 下再断言一次。
- 域名常量只在脚本里维护，Rust 不写死地址。

## 支持面

- Android 11（API 30）及以上、GMS 设备；minSdk 30。Android 8–10（API 26–29）不再支持，新包无法安装。
- 前端构建目标 es2021（需 Chrome/WebView 85+），viewport 的 `interactive-widget` 需 WebView 108+；`index.html` 的 ES5 启动守卫按 108 拦截，过旧 WebView 显示更新提示而非白屏。
- Android 8–10 的旧 IME inset/双收缩未验证项随支持面一并移除（minSdk 30 后不再适用）。

## 注意事项

- `src-tauri/gen/android` 由 Tauri 生成并纳入版本管理。执行 `tauri android init`、删除后重生成或升级 CLI 后，`targetSdk` 会回到模板默认值 37，必须改回 36 并重新运行 `npm run check`。
- `gen/android/.../KeelPlatform.kt`（BiometricPrompt / AndroidKeyStore / 启动期返回守卫）、`MainActivity` 中的 attach/detach、`OnBackPressedDispatcher` 回调注册与 `onBackPressed`/`onPause` 守卫接线、Manifest 的生物识别权限与 `configChanges` 列表、`proguard-rules.pro` 的 JNI keep 规则是手写代码，重新生成工程后需要恢复；`npm run check` 会校验其中关键的几项。
- Manifest `configChanges` 在 Tauri 模板基础上追加 `navigation|touchscreen|colorMode`；**不要加 `fontScale`**：WebView 在创建或容器 adopt 时读取 fontScale（`AwContents.adopt()` → `updateContext()`），`onConfigurationChanged` 不更新字号，故 font_scale 变化保留 Activity 重建。`density` 未经本轮验证，保守不加。重新生成后必须恢复上述值且不要加 `fontScale`/`density`。
- Rust 核心接线在 `src-tauri/src/core.rs`、`commands.rs`、`platform/`；前端 IPC 桥在 `src/core.ts`。
- 16 KB 页对齐由 `src-tauri/build.rs` 的 linker 参数保证；当前构建环境使用 NDK 27.0.12077973（NDK 28 已安装但未启用）。
- 已知未测：`configChanges` 中的 `colorMode`（深色/浅色切换不再重建 Activity）只在 API 34 真机上验证过切换不重建，尚未在 API 36 或独立场景下逐项确认。
- scenario 06 中 font_scale 变化触发 Activity 重建仍是预期行为，用 `KEEL_EXPECT_FONT_SCALE_RECREATE=1` 断言，不要用 `=0`；重建导致的返回监听丢失由 T9 修复。
- CSP 允许源：`'self'`（脚本、连接）、`'self' 'unsafe-inline'`（样式）、`data:`（图片/字体）、`ipc:` 与 `http://ipc.localhost`（Tauri IPC）。
