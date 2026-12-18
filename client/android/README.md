# Keel Android 壳

## 构建与校验

- 构建：`npm run tauri -- android build --debug`
- 安装：`adb install -r <apk>`
- 校验：`npm run check`（targetSdk、minSdk、release cleartext、备份开关、16 KB ELF 对齐、zipalign）
- 静态校验：`bash scripts/check-android.sh --static`（不依赖 APK，CI 使用；APK 对齐与 zipalign 会显式跳过）

## 构建 profile（messaging 基址）

生产与预发地址在编译期注入 Rust（`option_env!("KEEL_MESSAGING_BASE_URL")`）。Tauri 先编 Rust 再打包，gradle flavor 无法向 `option_env!` 提供值，因此由脚本设置环境变量后调用构建。默认口径：**debug 构建连 staging，release 构建连 prod**。

口径：**debug = 本机调试专用（可连预发，禁止外发）；release = 生产；对外分发的一切 APK（含内测、直发测试者、Play 轨道）只允许 release + 生产地址，无例外。**

| profile | 命令 | messaging 基址 | 用途 |
| --- | --- | --- | --- |
| debug | `bash scripts/build-android.sh --profile debug` | 默认 `https://keel-dev-api.dessage.org` | 本机调试构建，连预发 |
| staging-debug | `bash scripts/build-android.sh --profile staging-debug` | `https://keel-dev-api.dessage.org` | 预发联调，debug 构建 |
| release | `bash scripts/build-android.sh --profile release` | `https://keel-api.dessage.org` | 生产，release 构建（唯一可分发形态） |

- 其余参数原样透传给 `tauri android build`：`bash scripts/build-android.sh --profile release --target aarch64`。
- 演示包开关（4A）：构建时设 `KEEL_DEMO=1` → `__KEEL_DEMO__` 为 true、android adapter 的 `demoMode` 恒 true；未设或其他取值（含 `true`）一律 false。正式构建运行时 `demoMode` 恒 false，构建完成后无法开启。
- **分发包必须连生产**：`--profile release`（以及 Play 商店/测试轨道、直接发给测试者的 APK 等**一切**对外分发的包）最终地址必须是 `src-tauri/src/core.rs` 的 `PROD_MESSAGING_BASE_URL`，预发地址包不得分发；直接分发 APK 与 Play 包走同一条门禁。脚本对该 profile 硬门禁（默认值与 `KEEL_MESSAGING_BASE_URL` 覆盖两条路径都拦，无豁免开关），`src-tauri/build.rs` 再在编译期拦一次直接 `tauri build` 的绕过；生产地址不手写在脚本里，两端都从 core.rs 程序化提取。
- **debug 包不得外发**：只有本机调试的 debug 包可以连预发；预发包不得进入任何分发渠道，内测同样走生产发布节奏。原先的 release 形态预发包（`--profile staging`）已取消，避免制造可分发形态的预发 APK。
- 显式覆盖：构建前设置 `KEEL_MESSAGING_BASE_URL`，脚本会优先采用并打印 `explicit override`。调试构建允许本地回环 `KEEL_MESSAGING_BASE_URL=http://127.0.0.1:8787 bash scripts/build-android.sh --profile debug`（端口须为数字，空/非数字端口直接拒绝），真机需先 `adb reverse tcp:8787 tcp:8787`；release 只接受 `https://` 且必须是生产地址。
- release 只接受 `https://` 且必须等于生产地址；debug 允许显式 `http://127.0.0.1:<数字端口>` 覆盖（其他形态由脚本与 `src-tauri/build.rs` 拒绝）。
- 默认基址写在 `src-tauri/src/core.rs` 的 `PROD_MESSAGING_BASE_URL` / `STAGING_MESSAGING_BASE_URL`（`DEFAULT_MESSAGING_BASE_URL` 按 `cfg(debug_assertions)` 选择：debug = 预发、release = 生产），供直接 `cargo`/Tauri 构建在未注入环境变量时回退；脚本 profile 与 core.rs 的默认值须保持一致。

## 媒体基础（S6 1a）

壳侧只做系统选择/拍摄、录音与图片处理，**不接消息发送**；前端 adapter 在 `src/media.ts`，Rust adapter 在 `src-tauri/src/media/`，Kotlin 实现在 `KeelMedia.kt`。

| 命令 | 结果（扁平元组，TS adapter 重组对象） |
| --- | --- |
| `media_pick_image { source: "library" \| "camera" }` | `(path, previewPath, mime, width, height)`；`null` = 用户取消 |
| `media_image_to_jpeg { path }` | `(path, "image/jpeg", width, height, size)`；长边 ≤1600、质量 80、透明填白 |
| `media_record_start` | 无需参数；麦克风按需请求，被拒返回 `FORBIDDEN` |
| `media_record_stop` | `(path, "audio/mp4", durationMs, size)`；`<1s` 由 UI 判定取消 |
| `media_record_cancel` | 停止并删除未完成录音 |
| `media_cleanup_temp` | 删除全部未完成草稿（`shell/drafts/`），返回删除数量；`received/` 不动 |

- 临时目录：单一媒体根 `<dataDir>/media-tmp`（内核独占，0700/0600），其下分 `kernel/` 与 `shell/`。内核的清理只删根下**文件**，天然跳过 `shell/`；`shell/` 归壳并再分 `drafts/`（拍摄/选图副本/录音/转码草稿）与 `received/`（解密后的接收文件）。壳的 UI 清理（取消/dispose/发送后）只清 `drafts/`；`received/` 只随锁屏/登出/退出清理。相机只能写 FileProvider 映射目录，故占位文件先落 `filesDir/camera-staging/`，拍完立即移入 `shell/drafts/` 并删除占位。
- 选择结果保留原图 + 320 px 预览图；发送前用 `media_image_to_jpeg` 另存 JPEG，原图不动。
- 录音为 AAC/M4A，`setMaxDuration(60s)` 到限自动停，Stop 仍返回文件。
- 清理时机：硬锁/登出/退出清 `drafts/` + `received/`；UI 取消、离开会话、发送成功后只清 `drafts/`；下次冷启动扫描残留并清两者。冷启动另一次性清 `filesDir/media-tmp`（旧版遗留）与 `camera-staging` 占位。内核锁/登出只清 `media-tmp` 根下文件，不会碰 `shell/`。
- `check-android.sh` 的 FileProvider 白名单必须与 `file_paths.xml` 同步维护。

## 媒体上传/下载（S6 2a）

内核媒体四命令已接壳侧；参数与返回直接复用 `@keel/contracts` 的 `Media*` DTO。

| 命令 | 说明 |
| --- | --- |
| `media_upload { request }` | 加密并上传一个对象（`variant: media\|preview`）；`plaintext` 以 `handle` 指向壳的 `media-tmp/shell/` 子树内文件 |
| `media_download { request }` | 下载（或从内核已持久化的密文本地物化）、校验并解密到临时查看文件；壳随后把它移入 `media-tmp/shell/received/` 并改写 `payload.handle`（仅作查看缓存） |
| `media_ack { request }` | 「已持久保存」回执：成功后服务端删对象、内核保留密文供离线物化，只删临时查看文件 |
| `media_cancel { request }` | 按 taskId 取消在途上传/下载 |

- 事件：`media-upload-progress` / `media-download-progress`，载荷同 contracts；`src/media.ts` 的 `onUploadProgress`/`onDownloadProgress` 负责订阅。
- `src/media.ts` 的 `createAndroidMedia()` 实现共享 `MediaAdapter` 并在 `product.tsx` 注入 `MediaProvider`；`displayUrl` 用 `convertFileSrc`，asset 协议只放行单一 `$APPLOCALDATA/media-tmp/**`（覆盖 kernel/ 与 shell/ 两个子树）。
- `sendMediaMessage()`：先 `media_upload` 主对象，再以 `message_send` 的 media 变体引用 mediaId，返回 `{ uploadId, mediaId, response }`；重试时复用返回的 `uploadId` 与消息 clientId，内核会沿用已加密密文。本批不上传 preview（契约上传请求无 preview 字段），气泡用本地文件/首帧。
- 上传前壳侧按 Kotlin `getDataDir()/media-tmp/shell`（壳自己的子树，含 `drafts/` 与 `received/`）校验 handle（canonicalize + 组件级前缀比较），避免内核读取任意路径。
- 接收侧：每次展示都直接调 `media_download`（重进会话同样重新下载+adopt，壳侧不建持久索引）。内核检查到已持久化密文时本地物化、离线可用；否则 sign+GET，校验后先持久化再返回。图片进入会话即拉取 preview（并发上限 2，其余排队），点开全屏时再拉原图；语音点击后下载。`media_ack` 只在 download 成功返回后发送（内核保证未持久化不会成功，重复 ack 幂等）。壳把明文移入 `media-tmp/shell/received/` 仅作查看缓存；缓存被锁屏/登出/退出清掉后，再次查看会由内核本地密文重新物化，不丢数据。收到 `NOT_FOUND`/`MEDIA_EXPIRED` 时显示「已不可用」且不提供重试；网络类失败才给重试。
- 上传成功后壳清 `drafts/`（发送输入不再需要）；失败重试复用同一 converted 文件与 uploadId，不重复转码/加密。离开会话只清 `drafts/`，`received/` 随锁屏/登出/退出清理，随后由内核本地密文重新物化。
- 登出（含强制结束）会删除内核已持久化的接收媒体密文；重新登录后这些已查看过的媒体显示「已不可用」（消息与未下载的元数据行保留）。锁屏只清临时查看文件，不影响持久密文。
- 会员只由服务端判定（`MEDIA_MEMBERSHIP_ENFORCED`），客户端不放开关；服务端 403 由内核映射为 `MEMBERSHIP_REQUIRED` 透传给 UI，聊天页显示会员提示并停用附件入口。
- 未做（下批）：preview 对象上传——本批气泡缩略图直接拉原图，发送后本地气泡按发送结果展示；预览上传与缩略图区分留待后续批次，不在本批扩展范围。

## 推送依赖守卫与 google-services.json（D31 P1）

- 推送仅支持 GMS 设备、仅 FCM；直接依赖只允许 `com.google.firebase:firebase-messaging:26.0.3`（并排除 `firebase-measurement-connector`），GMS/Firebase 传递项由 `scripts/check-android.sh` 的 `scripts/gms_guard.py` Layer 1（文本声明）与 Layer 2（Gradle release runtime classpath）精确 allowlist 校验，附纯文本变异自检；扫码 ZXing/CameraX 路径保持零 GMS。
- 真实 FCM 配置文件约定路径：`client/android/src-tauri/gen/android/app/google-services.json`（已被 `.gitignore` 的 `**/google-services.json` 忽略，**不得入库**）。仅当该文件存在时，根 `build.gradle.kts` 才加载 `com.google.gms:google-services:4.6.0` classpath，`app/build.gradle.kts` 以同一条件 apply 插件；文件不存在时不加载、不报错，构建照常。
- 仓库内不提交真实或占位凭据值；拿到 FCM 凭据后在构建机本地放置该 JSON 再出包。
- 运行时：`KeelPush.kt` 的 `KeelPushService`（Manifest `exported=false`）接收 FCM 回调；前台消息抑制系统横幅且不建本地通知，后台使用 FCM 默认系统通知。token 仅存放于应用私有缓存并经无参 JNI 回调通知 Rust，经 `PushToken`/`Zeroizing` 进入内核，不入日志/事件/前端；`current_token` 必须 GMS 与 Firebase 同时就绪才返回缓存 token（fail-closed）；通知点击清标记并比对已消费 marker 后经 `nativePushWake()` 发出恒为 `{}` 的 `push-wake` 事件（冷启动无论保存态均处理未消费 marker，重建/历史重放不二次唤醒；首次 `core_init` 前缓冲一次）。无 GMS/Play 服务不可用或 Firebase 未初始化时 `push_set_enabled(true)` 返回 `PUSH_UNAVAILABLE`，不提示、不注册、不崩溃；无 `google-services.json` 时构建与启动仍正常。

## 外观设置开关与待翻转清单（D32 C2）

- 当前开关均关闭且须同步：`packages/ui/src/settingsSections.ts` 的 `APPEARANCE_SETTING_ENABLED=false`、`packages/ui/index.html` 与 `client/android/index.html` 首帧门控中的 `APPEARANCE_SETTING_ENABLED=false`，以及 Android `res/values/bools.xml` 的 `keel_appearance_enabled=false`。
- 关闭期间行为：
  - `client/android/index.html` 的 ES5 首帧门控同步写 `data-theme="dark"`、不写 `data-appearance`（不打开浅色媒体兜底），并在 head 内联 `html,body{background:#0B1220}` 深色基底（同时预留 `html[data-theme="light"]` 切到 `#F4F8F7`）；
  - `res/values/themes.xml` 与 `res/values-night/themes.xml` 固定 `Theme.Material3.Dark.NoActionBar` + `windowBackground=@color/keel_navy`（#0B1220）+ `windowLightStatusBar/windowLightNavigationBar=false`，系统浅色下启动窗口仍为深色；
  - `MainActivity` 在 `requestedDark == null` 时把 `keel_appearance_enabled` 传入 `effectiveSystemBarDark`，开关关闭固定初始 `dark=true`，不随 uiMode 翻浅；`requestedDark != null` 的运行时 `setSystemBars` 请求仍优先。颜色资源 `keel_background`/`keel_light_background`/`keel_navy` 与运行时 `setSystemBars`（dark=true → #0B1220，dark=false → #F4F8F7）保留。
- 待翻转清单（外观开关打开同批一次完成，缺一不可）：
  1. DayNight 主题切回：`res/values/themes.xml` 与 `res/values-night/themes.xml` 改为 `Theme.Material3.DayNight.NoActionBar`、`android:windowBackground=@color/keel_background`，并设置深浅 `windowLightStatusBar`/`windowLightNavigationBar`（values 为 `true`，values-night 为 `false`），恢复浅色启动窗口。
  2. `res/values/bools.xml` 的 `keel_appearance_enabled` 改为 `true`（或移除开关分支并恢复 MainActivity 按 uiMode 初始；`effectiveSystemBarDark` 的开关开启分支即随 uiMode）。
  3. C3 开启分支：同步把 `packages/ui/src/settingsSections.ts`、`packages/ui/index.html`、`client/android/index.html` 的 `APPEARANCE_SETTING_ENABLED` 改为 `true`；两处 `index.html` 首帧门控的 `data-appearance="on"` 预置（localStorage `keel.theme.v1` + matchMedia 解析 `data-theme`）均按 `packages/ui/index.html` 为准保持等价。
  4. 确认 `client/android/index.html` 内联底色随 `html[data-theme="light"]` 切到 `#F4F8F7`（深色保持 `#0B1220`），与 `packages/ui/index.html`/首帧门控同步；`packages/ui/index.html` 无此内联底色（其样式走 CSS token），不需改 `packages/ui`。再核对 `packages/ui/index.html` 与 `client/android/index.html` 两处首帧门控及 `bools.xml`/`settingsSections.ts` 常量一致，并复核 `KeelScanner` 固定深色/透明契约与运行时 `setSystemBars` 回归。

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
