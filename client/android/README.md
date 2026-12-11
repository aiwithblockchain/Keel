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

## 媒体基础（S6 1a）

壳侧只做系统选择/拍摄、录音与图片处理，**不接消息发送**；前端 adapter 在 `src/media.ts`，Rust adapter 在 `src-tauri/src/media/`，Kotlin 实现在 `KeelMedia.kt`。

| 命令 | 结果（扁平元组，TS adapter 重组对象） |
| --- | --- |
| `media_pick_image { source: "library" \| "camera" }` | `(path, previewPath, mime, width, height)`；`null` = 用户取消 |
| `media_image_to_jpeg { path }` | `(path, "image/jpeg", width, height, size)`；长边 ≤1600、质量 80、透明填白 |
| `media_record_start` | 无需参数；麦克风按需请求，被拒返回 `FORBIDDEN` |
| `media_record_stop` | `(path, "audio/mp4", durationMs, size)`；`<1s` 由 UI 判定取消 |
| `media_record_cancel` | 停止并删除未完成录音 |
| `media_cleanup_temp` | 删除全部未完成临时文件，返回删除数量 |

- 临时目录：单一媒体根 `<dataDir>/media-tmp`（内核独占，0700/0600），其下分 `kernel/` 与 `shell/`。内核的清理只删根下**文件**，天然跳过 `shell/`；`shell/` 归壳（拍摄/选图副本/录音/转码草稿 + 壳的锁定/登出/退出/冷启动清理，只清该子树）。相机只能写 FileProvider 映射目录，故占位文件先落 `filesDir/camera-staging/`，拍完立即移入 `shell/` 并删除占位。
- 选择结果保留原图 + 320 px 预览图；发送前用 `media_image_to_jpeg` 另存 JPEG，原图不动。
- 录音为 AAC/M4A，`setMaxDuration(60s)` 到限自动停，Stop 仍返回文件。
- 清理时机：硬锁（全部 `app-locked` 路径）、登出成功、应用退出/真正销毁、下次冷启动扫描残留；壳清理只落在 `media-tmp/shell/`。冷启动另一次性清 `filesDir/media-tmp`（旧版遗留）与 `camera-staging` 占位。内核锁/登出只清 `media-tmp` 根下文件，不会碰 `shell/`。
- `check-android.sh` 的 FileProvider 白名单必须与 `file_paths.xml` 同步维护。

## 媒体上传/下载（S6 2a）

内核媒体四命令已接壳侧；参数与返回直接复用 `@keel/contracts` 的 `Media*` DTO。

| 命令 | 说明 |
| --- | --- |
| `media_upload { request }` | 加密并上传一个对象（`variant: media\|preview`）；`plaintext` 以 `handle` 指向壳的 `media-tmp/shell/` 子树内文件 |
| `media_download { request }` | 下载、校验并解密到 core 临时文件；返回 `payload.handle`（路径） |
| `media_ack { request }` | 回执并删除已收到的本地副本 |
| `media_cancel { request }` | 按 taskId 取消在途上传/下载 |

- 事件：`media-upload-progress` / `media-download-progress`，载荷同 contracts；`src/media.ts` 的 `onUploadProgress`/`onDownloadProgress` 负责订阅。
- `src/media.ts` 的 `createAndroidMedia()` 实现共享 `MediaAdapter` 并在 `product.tsx` 注入 `MediaProvider`；`displayUrl` 用 `convertFileSrc`，asset 协议只放行单一 `$APPLOCALDATA/media-tmp/**`（覆盖 kernel/ 与 shell/ 两个子树）。
- `sendMediaMessage()`：先 `media_upload` 主对象，再以 `message_send` 的 media 变体引用 mediaId，返回 `{ uploadId, mediaId, response }`；重试时复用返回的 `uploadId`，内核会沿用已加密密文。本批不上传 preview（契约上传请求无 preview 字段），气泡用本地文件/首帧。
- 上传前壳侧按 Kotlin `getDataDir()/media-tmp/shell`（壳自己的子树）校验 handle（canonicalize + 组件级前缀比较），避免内核读取任意路径；upload/download 返回后复查 vault，锁定则清 shell 草稿并回 `VAULT_LOCKED`。
- 会员只由服务端判定（`MEDIA_MEMBERSHIP_ENFORCED`），客户端不放开关；服务端 403 由内核映射为 `MEMBERSHIP_REQUIRED` 透传给 UI（2b 显示 Members only）。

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
- CSP 允许源：`'self'`（脚本、连接）、`'self' 'unsafe-inline'`（样式）、`data:`（图片/字体）、`asset:` 与 `http://asset.localhost`（仅 `img-src`/`media-src`，用于临时媒体文件）、`ipc:` 与 `http://ipc.localhost`（Tauri IPC）。
