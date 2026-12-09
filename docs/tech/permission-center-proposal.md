# 权限中心与首次联网 · 设计提案（只读分析）

> 2026-12-09　依据：`docs/tech/messaging-mvp-plan.md` P0 节（:31-47，da234f6 用户拍板）、`docs/design/ui.md` §6.4（:534-554）、`docs/contract/v3-draft.md` 2.10（:221-250）、`docs/contract/ipc-matrix.md` 3.10/5.1（:245-271, :313）。本轮未改任何实现代码。

## 0. 结论摘要

- **推荐**：权限能力走 **PlatformAdapter**（TS 接口 + 各端壳命令），**不进 CoreClient、不改 `CONTRACT_VERSION`**。这与契约已有的「平台能力不塞进 CoreClient」一致（`ipc-matrix.md:313`），也复用了现有 `getNotificationPermission` 的承载位置。
- **首次联网**：在 `keel-session` 增加一个默认关闭的 **网络门**（`network_enable`），由共享 UI 在**首次进入 Home** 时打开；`core_init`、引导、锁定态一律不碰网络。push 注册同样受此门约束。
- **状态模型**：`notDetermined | granted | denied | restricted | limited | unknown` + `supported`/`canRequest` 两个布尔；iOS 无线数据恒为 `unknown`、`canRequest=false`。
- **iOS 两个诚实边界**：无线数据无状态 API、无开关深链，只能控制首次触发时机并在文案里给手动路径；Face ID 没有独立的「权限查询」，权限中心只展示状态并链到既有 Biometrics 流程，不重复弹认证。
- **Face ID 例外（2026-12-09 用户拍板）**：引导期生物识别解锁时出现的 Face ID 系统提示是允许的例外——它属于认证，不是权限申请；P0 的「零权限弹窗」出口按「零权限申请弹窗」计，不含该认证提示。
- **P0 的零网络出口**：当前 App 没有任何网络实现，P0 只能证明「门已就位 + 现有路径无网络」；真正的端到端零网络证据要等 S2 的网络层落地后复验。

---

## 1. 现状盘点

### 1.1 网络

当前仓库**没有任何应用网络代码**：`crates/` 与双端壳里没有 `URLSession` / `reqwest` / websocket / `http(s)://` 调用（`keel-session` 无 HTTP/WS 依赖，双端壳只注册 vault 命令）。因此今天不存在「引导期联网」的现成路径，也不存在触发 iOS 无线数据弹窗的调用。

- iOS 调试构建也**内嵌前端资源**：`client/ios/package.json:12` 的 `tauri:ios:debug` 是 `tauri ios build --debug`，`tauri.debug.conf.json` 只覆盖 `beforeBuildCommand`，没有 `devUrl`；生产/调试安装包都不会在启动时请求 dev server。`tauri.conf.json` 的 CSP 只允许 `self`/`ipc`（`client/ios/src-tauri/tauri.conf.json:22`）。
- push 是桩：iOS `PushRegistrar::status` 恒 `Undetermined`、`set_enabled` 恒 `NotConfigured`（`crates/keel-platform-ios/src/lib.rs:368-386`）；Android 同样是桩，且注释明确「OS notification permission is not queried yet」（`client/android/src-tauri/src/platform/android/mod.rs:103-129`）。`core_init` 只返回 push 状态（`client/ios/src-tauri/src/core.rs:562`、`session_env.rs:55`），不注册、不联网。
- 双端都没有 tauri-plugin-http / notification / updater 之类的插件（`Cargo.toml` 无匹配）。Tauri 内部只有嵌入资源加载。
- 结论：**无线数据弹窗目前不会被触发**；它将在消息 MVP 的第一次真实请求时出现。P0 要定义并落地的，是「这次请求必须在 Home 之后」的门。

### 1.2 现有权限入口

| 权限 | 现状 | 实现层 |
|---|---|---|
| 通知 | 只有 WebView 的 `Notification.permission` / `Notification.requestPermission()`（iOS `client/ios/src/platform.ts:8-60`、Android `client/android/src/platform.ts:22-121`，注释写明「system permission prompts are bridged by the core later」）；原生侧是桩 | PlatformAdapter（TS）→ 无原生桥 |
| Face ID | 已有：安全与隐私 → Biometrics 开启/解锁；`NSFaceIDUsageDescription` 已在 Info.plist（`client/ios/src-tauri/gen/apple/keel-ios_iOS/Info.plist:23`）；`BioStatus` 有 Unsupported/NotEnrolled/Available（`crates/keel-platform/src/biometric.rs:11-30`） | `keel-platform-ios` LocalAuthentication + 壳命令 |
| 相机 | 无代码、无 `NSCameraUsageDescription`、Android 无 `CAMERA` 权限 | 未实现 |
| 相册 | 无代码、无 `NSPhotoLibraryUsageDescription`、Android 无媒体权限 | 未实现 |
| 麦克风 | 无代码、无 `NSMicrophoneUsageDescription`、Android 无 `RECORD_AUDIO` | 未实现 |
| 无线数据 | 无任何入口；iOS 无查询/深链 API | — |

Android manifest 目前只有 `INTERNET`、`USE_BIOMETRIC`、`USE_FINGERPRINT`（`client/android/src-tauri/gen/android/app/src/main/AndroidManifest.xml:3-5`）。iOS 壳未注册 `push_status`/`push_set_enabled`（`client/ios/src-tauri/src/lib.rs:39-56` 只注册 vault 命令），Android 壳已注册。

### 1.3 盘点结论

- P0 不是「给已有权限加页面」，而是**第一次把相机/相册/麦克风/通知的真实原生能力接进来**；Face ID 是唯一已接的权限。
- 「引导期零网络」在今天是因为没有网络，而不是因为有门。P0 必须把门做成显式契约，否则 S2 一接网络就会重新引入问题。

---

## 2. 架构方案对比

### 方案 A（推荐）：PlatformAdapter 扩展 + 各端壳桥

- TS `PlatformAdapter` 增加：
  ```ts
  type PermissionKind = "camera" | "photos" | "microphone" | "notifications" | "faceId" | "cellularData";
  type PermissionStatus = "notDetermined" | "granted" | "denied" | "restricted" | "limited" | "unknown";
  interface PermissionState { kind; status; supported: boolean; canRequest: boolean; }
  getPermission(kind): Promise<PermissionState>;
  requestPermission(kind): Promise<PermissionState>;
  openAppSettings(target?: "app" | "notifications"): Promise<boolean>;
  ```
- 各端 `client/<platform>/src/platform.ts` 实现，内部调用**壳命令**（`permission_get` / `permission_request` / `open_app_settings`），壳命令再落到平台实现：
  - iOS：`keel-platform-ios` 新增 `PermissionCenter` trait 实现，用 AVFoundation（相机/麦克风）、Photos（相册）、UserNotifications（通知）、LocalAuthentication（Face ID，复用现有），`UIApplication.openSettingsURLString` 打开设置页。
  - Android：`client/android/src-tauri/src/platform/android/mod.rs` 实现同一 trait（`checkSelfPermission` / Activity Result / `Settings.ACTION_APPLICATION_DETAILS_SETTINGS` / `ACTION_APP_NOTIFICATION_SETTINGS`）。
- 共享 UI 只依赖 `PlatformAdapter`。
- 契约影响：只改 `packages/contracts/src/platform.ts` 与共享 UI；**不改 `keel-contracts` 的 `COMMANDS`、不加 CoreClient 命令、不升 `CONTRACT_VERSION`**——契约已明确平台能力不进 CoreClient（`ipc-matrix.md:313`），且 `open_app_settings` 的既有提案就是这样定位的（`v3-draft.md:221-250`）。
- 与现有分层一致：`PushRegistrar`/`BiometricVault` 就是「trait 在 `keel-platform`、iOS 实现在 crate、Android 实现在壳」；权限中心沿用同一模式。
- 缺点：iOS 需要新增 AVFoundation/Photos/UserNotifications 的 objc2 依赖；Android 需要把 Activity Result 接进现在的无头平台模块。

### 方案 B（备选）：CoreClient IPC 命令 `permission_status/request/open_settings`

- 优点：命令面统一，Rust/TS 契约、目录断言、`contract_dump` 都有现成流程。
- 缺点：与契约的「平台能力不进 CoreClient」直接冲突（`ipc-matrix.md:313`）；core 并不拥有 UI 权限，只是转手；新增 core 命令会牵动 `CONTRACT_VERSION` 与目录断言；未来桌面端也要跟着实现。
- 只在「团队决定把权限也纳入 core 契约」时选，且应先改契约原则。

### 方案 C（不推荐）：各端自己写、连 PlatformAdapter 都不扩

- 共享 UI 无法用统一接口消费，状态枚举会分叉；与「共享 UI 先 Android 验收再同步 iOS」相悖。

**推荐 A。** 通知权限已经有 `PlatformAdapter.getNotificationPermission` 的位置，只需把实现从 WebView 换成原生桥；相机/相册/麦克风/无线数据按同一接口补齐。`openAppSettings` 的既有提案也一并落地，解决 `v3-draft.md:227` 与 D9（:377）、`ipc-matrix.md:345`（I13）的「待架构确认」。

---

## 3. 首次联网拦截点

### 3.1 门放在 `keel-session`，由 UI 在 Home 打开

- 在 `keel-session` 增加一个显式的网络门（建议命令名 `network_enable`，返回 `{ enabled: boolean }` 或 `VaultStatus`），默认 **关闭**：
  - `core_init`、`status`、引导期所有命令都不启动任何 HTTP/WS/push 注册。
  - 所有网络出口（后续的 auth、directory、messages、WS 连接、sync_pull、push token 注册）在发请求前检查门；门关时返回 `NETWORK`（或专门的 not-enabled 错误），**不开 socket**。
  - `lock` / duress / 擦除时把门关掉并断开 WS；解锁回到 Home 再打开。
- 触发点：共享 UI 在**首次渲染 Home**（创建/导入完成点 Start 之后，或解锁后进入 Home）调用 `network_enable`。调用前先显示一次性的应用内说明（见 §6）。
- 为什么不在 `commit/import/unlock` 成功时自动开：创建完成到点 Start 之间仍停留在引导页（"You're set"/地址页），自动开会在输入/展示页触发系统弹窗；解锁成功到 Home 之间也有一个过渡。**「Home 已显示」只有 UI 知道**，所以由 UI 发信号最可靠。
- 为什么不在壳启动时开：冷启动可能直接落在锁屏或引导页。

### 3.2 push 也受同一道门

- 通知权限的**请求**（`UNUserNotificationCenter.requestAuthorization`）不联网，可以按需在权限中心/首条消息时触发；但 **token 注册**（`registerForRemoteNotifications`/FCM）是网络行为，必须等门开。
- 建议把「请求通知权限」与「开启推送并注册 token」拆开：权限中心的行只请求授权；推送开关（设计 6.3 的 Push notifications）才注册 token。现有 `PushRegistrar::set_enabled` 把两者耦合（`crates/keel-platform/src/push.rs:71-92`），P0 需要拆出 permission-only 的请求路径，避免在引导期或权限中心误注册。

### 3.3 失败/重试不把弹窗带回输入页

- 门只在 Home 打开，且打开后立刻发一次**首个真实请求**（auth challenge / sync），让 iOS 无线数据弹窗在 Home 出现；`network_enable` 的 UI 处理应 await 这次请求或至少触发它，再允许导航。
- 首次系统弹窗是一次性的；之后的重试不会再次弹窗。失败只在 Home 内联显示 Retry；不要因为失败把用户送回密码/引导页。
- 若用户拒了无线数据，后续请求以 `NETWORK` 失败，权限中心无线数据行仍是 `unknown`（无法检测），文案给手动路径。

---

## 4. 状态模型

统一枚举（建议）：

```
notDetermined | granted | denied | restricted | limited | unknown
```

外加 `supported: boolean`（该平台是否支持此权限）与 `canRequest: boolean`（是否允许应用内触发系统框）。`limited` 用于 iOS 相册的 `.limited` 与 Android 14 的部分照片访问；`unknown` 只用于「平台无法告知」（iOS 无线数据、查询失败）。

### 4.1 iOS 映射

| 权限 | 来源 | 映射 |
|---|---|---|
| 相机 | `AVCaptureDevice.authorizationStatus(for: .video)` | notDetermined/restricted/denied/authorized → 同名 4 态 |
| 相册 | `PHPhotoLibrary.authorizationStatus(for: .readWrite)` | `.limited` → limited；其余同名 |
| 麦克风 | `AVAudioApplication.recordPermission`（iOS 17+）/ `AVAudioSession.recordPermission` | undetermined/denied/granted |
| 通知 | `UNUserNotificationCenter.getNotificationSettings` | `.provisional`/`.ephemeral` → granted；其余同名 |
| Face ID | `LAContext.canEvaluatePolicy` + `biometryType`（复用 `BioStatus`） | Available → granted；NotEnrolled → notDetermined（系统未设置，不是应用被拒）；Unsupported/passcodeNotSet → restricted 或 unsupported；首次 `evaluatePolicy` 被拒 → denied（`LAError` 只能近似区分，需在实现里固定一张表） |
| 无线数据 | 无 API | 恒 `unknown`，`canRequest=false` |

Face ID 的 `request` 不建议做：iOS 的 Face ID 使用授权弹窗是在第一次真正认证时出现的，权限中心再弹一次等于重复认证。建议该行只展示状态 + 「Manage」跳到既有 Biometrics 流程。2026-12-09 用户确认：引导期（含解锁）生物识别认证时出现的 Face ID 系统提示是允许的例外，属于认证而非权限申请，不计入「零权限弹窗」验收；权限中心本身仍不提供第二个请求入口。

### 4.2 Android 映射

| 权限 | 来源 | 映射 |
|---|---|---|
| 相机/麦克风 | `checkSelfPermission` + `shouldShowRequestPermissionRationale` + 本地 `hasRequested` 标记 | granted；未请求过 → notDetermined；请求过且 rationale 可显示 → denied（可再问）；请求过且 rationale 不显示 → denied（视为永久，引导去设置；仍允许再试一次以兼容厂商差异） |
| 通知 | API 33+ `POST_NOTIFICATIONS`；更低版本 `NotificationManagerCompat.areNotificationsEnabled()` | granted/denied；未请求过 → notDetermined |
| 相册 | 建议用系统照片选择器（`PickVisualMedia`，无需权限）；若直接读媒体库再用 `READ_MEDIA_IMAGES` / `READ_MEDIA_VISUAL_USER_SELECTED` | 选择器方案：`supported=false`（或显示“Not required”）；直读方案：granted/limited/denied |
| Face ID / 无线数据 | 不适用 | `supported=false`，UI 不渲染 |

Android 没有 `restricted`；没有「无线数据」运行时权限（`INTERNET` 安装时授予，设计已明确不提供网络权限开关，`ui.md:551`）。

### 4.3 重检

- 共享 UI 在 `PlatformAdapter.subscribeAppState` 收到 `active` 时重查（该接口已存在，`packages/contracts/src/platform.ts:24-25`），继续原待办；这与设计 6.4「返回前台后自动重检」一致（`ui.md:550`）。
- `openAppSettings` 返回只表示页面拉起，**不得**据此更新授权态；必须重查（`v3-draft.md:246-250`）。

---

## 5. 契约增量

### 5.1 PlatformAdapter（推荐路径）

- 文件：`packages/contracts/src/platform.ts`。
- 新增 `PermissionKind`、`PermissionStatus`、`PermissionState`，以及 `getPermission` / `requestPermission` / `openAppSettings`。
- 现有 `getNotificationPermission` / `requestNotificationPermission` 保留为通知的便捷方法或改为内部委托，避免两套枚举长期并存（建议统一到 `PermissionState`）。
- **不新增 CoreClient 命令，不改 `keel-contracts`，不升 `CONTRACT_VERSION`**；壳命令（`permission_get` 等）是各端内部能力，不进入 `COMMANDS`/`contract_dump`（与 `open_app_settings` 的既有定位一致）。

### 5.2 网络门（需要 core 契约）

- 新增 `network_enable`（建议名）到 `keel-contracts` + TS 命令 + `contract_dump` + `check-contracts.mjs`；返回 `{ enabled: boolean }` 或 `VaultStatus`。
- `CONTRACT_VERSION`：v3 尚未发布，可沿用 `vault_validate_mnemonic` 的先例不升版（`v3-draft.md:290`）；但必须与 S0a 的版本决定**同一次**处理，避免 P0 与 S0a 各自改一次。若 S0a 决定升 4，P0 直接按 4 落地。
- 归属：契约 DTO/常量/检查脚本 = 总架构师；`keel-session` 的门与网络检查 = S2（iOS PM）；壳命令注册 = 各端 PM；共享 UI = Android PM。

### 5.3 明确不做的

- 不在 `CoreClient` 加 `permission_*`（方案 B）。
- 不为「无线数据」造一个假的开关或状态（只能 `unknown` + 手动路径）。
- 不把 Face ID 的授权请求做成第二个弹窗入口。

---

## 6. UI 与交互

### 6.1 与设计基线 6.4 的差异（`docs/design/ui.md:534-554`）

现有 6.4 覆盖相机/相册/麦克风/通知四态、只读状态 + Open Settings、返回重检，尚未包含：

1. **Face ID 行（iOS）**：显示 Available / Not enrolled / Restricted 等状态；动作是「Manage」进入安全与隐私 → Biometrics（复用现有开启流程），被拒/受限时给 Open Settings。不新增认证弹窗。
2. **无线数据行（iOS）**：状态恒为 `Unknown`，标注 “System-controlled”；说明写清 “If Keel can’t connect on cellular, open Settings → Cellular → Keel”；按钮是 Open Settings（只能到应用设置页，不能深链到 Cellular）。**不得**画成 App 内开关（`ui.md:551` 的既有原则）。
3. **新状态样式**：`Unknown`（中性）、`Limited`（中性/琥珀）胶囊；`supported=false` 的行不渲染。
4. **首次联网说明**：Home 首次出现时一张**非模态** inline 卡：说明联网用途（送达消息/同步），按钮 Continue；点后调用 `network_enable` 并发首个请求。只出现一次（本地持久化“已说明”标记），后续启动在 Home 直接静默 enable。它不是权限弹窗，不拦路。
5. **通知行**：复用设计 6.3/6.4 的 Not asked / System notifications off + Open Settings；原生状态替换现在的 WebView 状态。

### 6.2 Android-first 切分

- Android PM：共享权限页 + 首次联网说明卡 + 状态机/待办恢复 + vitest；Android 壳桥（运行时权限、Settings intent、通知状态）。
- iOS PM：iOS 壳桥（AVFoundation/Photos/UserNotifications/LocalAuthentication、`openSettingsURLString`）+ iOS 独有的无线数据/Face ID 行渲染；共享页先按 `supported` 渲染，不硬编码平台判断（`adapter.kind` 可作为兜底）。
- 共享 UI 在 Android 验收通过后再同步 iOS，沿用既有节奏（`ui.md:714-720` 的未开始状态）。

---

## 7. 测试与验收

### 7.1 「引导期零网络」

- **P0 可证明的部分**：门默认关；`core_init`/引导命令不调用 push 注册/网络；现有仓库无网络代码，调试构建内嵌前端（`tauri.debug.conf.json` 无 `devUrl`）。用单元/集成测试断言门关闭时网络层拒绝且不开 socket；服务端访问日志在引导期为空。
- **真正端到端**：等 S2 的网络层落地后复验——本地服务器访问日志从 Home 的 `network_enable` 之后才有第一条；此前为零。P0 的完成定义应写成「门与契约就位 + 现有路径零网络」，不要写成「已证明未来网络不会提前」。
- **iOS 真机无线数据弹窗**：必须真机 + **关 Wi-Fi 开蜂窝** + 全新安装（弹窗每安装一次）。证据：Home 上系统弹窗截图、Settings → Cellular → Keel 截图、服务端/APNs 首条请求时间戳。模拟器没有该弹窗，不能代替。
- **Android**：没有等价弹窗；用服务器访问日志 + `adb shell dumpsys netstats`（必要时）证明 Home 前无流量。

### 7.2 权限各状态

- **iOS 模拟器**：`xcrun simctl privacy booted grant|revoke|reset photos|microphone|camera com.huaxia.keel`。实测 `camera` 被接受（rc=0），`photos`/`microphone` 在帮助列表内；**通知、Face ID、无线数据不在 simctl 支持范围**，需真机/手动或 XCUITest 的系统弹窗处理（不稳定，建议手动证据）。
- **iOS 真机**：通知授权弹窗、Face ID 首次使用、无线数据弹窗各做一次手动验收；权限中心返回 App 后状态重查并继续待办。
- **Android**：`adb shell pm grant/revoke com.huaxia.keel android.permission.CAMERA|RECORD_AUDIO|POST_NOTIFICATIONS`，配合 `dumpsys package` / `appops` 验证页面状态；`pm revoke` 可能杀进程，脚本要按状态重启；Open Settings 用 `dumpsys activity` 断言目标 Activity。
- **共享 UI**：vitest 覆盖状态→文案/按钮映射、`supported=false` 不渲染、返回 `active` 重查并恢复待办。
- 验收按设备分开列（Android 真机/模拟器、iOS 模拟器/真机），与本项目既有口径一致。

---

## 8. 风险与工作量

### 风险

- **iOS 审核**：相册若用系统选择器则不需要权限，权限中心不应出现一个无实际效果的「相册权限」行；相机/麦克风的使用说明必须与实际入口一致。Face ID 行不要制造第二个授权入口。
- **无线数据不可检测**：只能 `unknown` + 手动路径；文案不能暗示 App 内可控。
- **系统版本差异**：iOS 17 麦克风 API、相册 `.limited`；Android 13 `POST_NOTIFICATIONS`、13/14 媒体权限与部分访问、厂商对 `shouldShowRequestPermissionRationale` 的差异。
- **权限被系统重置**：重装/设置内重置后，本地 `hasRequested` 标记与 OS 状态可能不一致；以 OS 查询为准，标记只用于区分 notDetermined/denied。
- **调试构建**：若用 `tauri dev` 跑真机，WebView 会走 dev server（局域网），会在启动时触发本地网络权限并破坏「引导期零网络」；验收必须用内嵌资源的 build（现有 `tauri:ios:debug` 即如此）。
- **FFI 依赖**：AVFoundation/Photos/UserNotifications 的 objc2 crate 需新增到共享清单（主 PM 单点改），并与 Tauri 的 objc2 版本对齐；Android 权限请求需要 Activity Result 桥，现有平台模块是无头的。
- **通知权限与 push token 耦合**：必须拆开，否则权限中心的一次请求可能顺带注册 token（网络），在引导期/锁屏时违反门。

### 粗估（人天）

| 项 | 估 |
|---|---|
| 契约（PlatformAdapter DTO + 网络门 DTO/命令 + 检查脚本） | 1 |
| 共享 UI（权限页、状态机、首次联网说明、待办恢复、vitest） | 2–3 |
| Android 壳（运行时权限/通知/Settings intent/Activity Result/命令） | 2–3 |
| iOS 壳（AVFoundation/Photos/UserNotifications/LocalAuthentication 映射 + plist + 命令） | 3–4 |
| 双端验收（模拟器/真机、无线数据弹窗、证据） | 1–2 |
| **合计** | **9–13 人天** |

排期建议：按 P0 在 S0a 之前、共享 UI 先 Android 后 iOS 的既有节奏，整体约 1.5–2 周；契约先落 1 天，Android 与 iOS 壳可并行，共享 UI 串行。P0 完成后再启动 S0a。
