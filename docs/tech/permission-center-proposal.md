# 权限中心与首次联网 · 设计提案（只读分析）

> 2026-12-09　依据：`docs/tech/messaging-mvp-plan.md` P0 节（:31-47，da234f6 用户拍板）、`docs/design/ui.md` §6.4、`docs/contract/v3-draft.md` 2.10（:221-250）、`docs/contract/ipc-matrix.md` 3.10/5.1（:245-271, :313）。**2026-12-09 按用户补充口径修订：一律按需请求、Face ID 不预取、首批只做文字/语音/图片相关权限的框架、范围收窄。** 同日用户拍板：接受 iOS 系统键盘弹窗为 OS 例外，首批约 3–4 人天。本轮未改任何实现代码。
>
> **2026-12-20 口径更新**：权限中心设计与系统真实权限对齐以 [`docs/design/ui.md`](../design/ui.md) §2.17 / §6.4 及 [`docs/design/permissions-hifi-20261220.md`](../design/permissions-hifi-20261220.md) 为准；设置根页移除独立 Notifications 入口，`App permissions` 为单张卡片普通权限列表（图标 + 权限名 + 右侧简短状态文字；可操作行可点；无 legend/footnote/彩色胶囊/自造标签/长说明/副文案）：iOS 行 Notifications、Photos 说明行、Recording & microphone、Camera、Network（CoreTelephony 只读）、Face ID（只读 + 管理）；Android 行 Notifications、Photos 说明行、Recording & microphone、Camera、Network 只读说明行「无应用权限」；相册仅说明「使用系统照片选择器选择照片」+「无需授权」；相机/麦克风未询问可请求触发系统请求，通知经 D31 门控，其余未允许/不可请求整行跳系统设置对应页并返回重检；不设应用级通知开关、分区或说明文案。本文早期关于“权限页未允许只跳设置/不触发请求”“不能深链单个开关”等描述已被上述最新设计覆盖；面向用户术语改为「自毁密码 / Self-destruct password」（内部 duress 不改）。
>
> **2026-12-21 0.3.40 更新**：权限页移除网络行——iOS 行 Notifications、Photos 说明行、Recording & microphone、Camera、Face ID（只读 + 管理）；Android 行 Notifications、Photos 说明行、Recording & microphone、Camera（不渲染 Face ID/网络）；底层 `cellularData` 权限读取、契约与联网门控保留；本文正文历史提案内容不变。
> **2026-12-22 口径收窄（Bug 1 · iOS 引导期一次性网络探针例外）**：旧 2026-12-09「引导期零网络/零权限」绝对口径已收窄——冷启动静默请求仍禁止；iOS 接受条款后第一次选择创建/导入时，先展示一次性应用内说明，点「继续」仅调用一次既有 `core.networkProbe()`（固定 `GET /v1/health`，无 body/鉴权/敏感参数，不 await、不阻断本地创建，不开 `network_enable`、不登录、不建 WS、不注册 push）以触发系统无线数据弹窗；「稍后」不调用并继续本地流程；该说明卡仅在系统无线数据权限未作答（`cellularData=unknown`）且用户接受条款后首次选择创建/导入时显示；系统权限已作答（已授权/已拒绝）不显示自家提示直接进入本地流程；点「继续」仅调用一次探针拉起系统无线数据弹窗，**无论结果如何都不再显示「无法连接网络」中性失败层、不再重复提醒，直接继续本地创建/导入**；点「稍后」不探针直接本地流程；正式登录/聊天需要网络时由既有解锁后 `networkPermission` 中性层处理；Android 引导期仍零网络、不显示 iOS 文案；权限中心/Face ID/其余按需请求不变。本文顶部及 §0/§3.1/§6/§7.1 已补覆盖说明，历史原文保留并标注为历史口径。详见 `docs/design/network-permission-ux.md` §14。

## 0. 结论摘要

- **推荐**：权限能力走 **PlatformAdapter**（TS 接口 + 各端壳命令），**不进 CoreClient、不改 `CONTRACT_VERSION`**。这与契约已有的「平台能力不塞进 CoreClient」一致（`ipc-matrix.md:313`），也复用了现有 `getNotificationPermission` 的承载位置。
- **一律按需请求（2026-12-09 用户补充）**：任何页面（包括权限中心）进入时都**不得自动弹系统权限框**；只有用户明确动作（点 Not asked 行、点发送/录音/选图）或功能实际使用时才请求。权限中心的状态查询不算请求，不弹框。
- **Face ID 不预取（2026-12-09 用户补充）**：权限中心不调用任何会触发认证的 API；仅当用户**在设置中开启生物识别**时，系统才弹出 Face ID 认证提示（用户动作触发的认证，不是预取，也不是权限申请）。权限中心该行只展示状态 + Manage，不提供第二个请求入口。
- **首批范围（2026-12-09 用户拍板）**：网络门（`keel-session`）+ 共享 UI 在 Home 首次联网触发 + 权限页骨架（通知、Face ID、无线数据的展示/跳转/管理，**未实现的行不渲染**）+ 返回前台重检。相机/相册/麦克风的原生桥不在 P0 首批，随 S6 媒体功能落地。
- **首次联网**：在 `keel-session` 增加一个默认关闭的 **网络门**（`network_enable`），由共享 UI 在**首次进入 Home** 时打开；`core_init`、锁定态不碰网络。**2026-12-22 生效**：引导期默认仍不开门/不联网，唯 iOS 用户明确动作后的一次性 `GET /v1/health` 探针例外（§7.1 / `network-permission-ux.md` §14）不经过门、不开门、不登录/不建 WS/不注册 push。push 注册仍受此门约束。历史口径（2026-12-09）：引导期零网络、不碰网络。
- **状态模型**：`notDetermined | granted | denied | restricted | limited | unknown` + `supported`/`canRequest`；`supported=false` 表示该端/该批次不提供此行（未实现或平台不适用），UI 不渲染。iOS 无线数据恒为 `unknown`、`canRequest=false`。
- **iOS 两个诚实边界**：无线数据无状态 API、无开关深链，只能控制首次触发时机并在文案里给手动路径；Face ID 没有独立的「权限查询」，权限中心只展示状态并链到既有 Biometrics 流程。
- **OS 例外（2026-12-09 用户拍板）**：iOS 中文系统键盘在首次输入时触发的无线数据弹窗**不拦截**；验收口径原为「应用进程零网络、零权限申请」，系统键盘与 Face ID 认证提示列为 OS 例外。**2026-12-22 生效**：iOS 引导期经用户明确点的「继续」发起的一次性 `/v1/health` 探针是**应用进程请求**，不再计入「引导期零请求」；验收改为「冷启动/未明确动作无请求、引导期除该一次性探针外零网络、Android 引导期零网络」。历史根因见 §7.3。
- **P0 的零网络出口**：当前 App 已具备网络层与探针；**2026-12-22 生效**：P0 出口口径收窄为「门默认关 + 冷启动静默零请求 + 引导期除 iOS 一次性 `/v1/health` 探针外零网络 + 权限中心/Face ID 按需且不变」；历史口径（2026-12-09）：引导期零网络、零权限申请，S2 前无应用网络代码。
- **首批工作量**：约 **3–4 人天**（见 §8）。

---

## 1. 现状盘点

### 1.1 网络

> **历史盘点（2026-12-09）**：以下「仓库没有任何应用网络代码」为当时现状盘点；2026-12-22 起已具备网络层与探针，且 iOS 允许用户明确动作后引导期一次性 `/v1/health` 例外（§7.1）；现行口径以 §7.1 为准。

当前仓库**没有任何应用网络代码**：`crates/` 与双端壳里没有 `URLSession` / `reqwest` / WebSocket / `http(s)://` 调用（`keel-session` 无 HTTP/WS 依赖，双端壳只注册 vault 命令）。因此今天不存在「引导期应用联网」的现成路径。

- iOS 调试构建也**内嵌前端资源**：`client/ios/package.json:12` 的 `tauri:ios:debug` 是 `tauri ios build --debug`，`tauri.debug.conf.json` 只覆盖 `beforeBuildCommand`，没有 `devUrl`；设备包（Xcode archive/export）二进制内嵌 `/assets/index-*.js`，`syslog` 中 `localhost:1420` 出现 0 次。`tauri.conf.json` 的 CSP 只允许 `self`/`ipc`（`client/ios/src-tauri/tauri.conf.json:22`），IPC 走 `ipc://localhost` 自定义 scheme（`tauri-2.12.7/src/ipc/protocol.rs:611`）。
- push 是桩：iOS `PushRegistrar::status` 恒 `Undetermined`、`set_enabled` 恒 `NotConfigured`（`crates/keel-platform-ios/src/lib.rs:368-386`）；Android 同样是桩，且注释明确「OS notification permission is not queried yet」（`client/android/src-tauri/src/platform/android/mod.rs:103-129`）。`core_init` 只返回 push 状态（`client/ios/src-tauri/src/core.rs:562`、`session_env.rs:55`），不注册、不联网。
- 双端都没有 tauri-plugin-http / notification / updater 之类的插件（`Cargo.toml` 无匹配）。Tauri 内部只有嵌入资源加载。
- 结论：仓库没有应用网络；今天观察到的 iOS 无线数据弹窗**不是应用请求**，而是系统键盘 `kbd` 的 QuickType/语言资产请求（§7.3），同一时刻 `Keel(CFNetwork)` 为零。应用自身的首次网络仍将在消息 MVP 第一次真实请求时出现；P0 要落地的是「应用请求必须在 Home 之后」的门，并接受系统键盘弹窗为 OS 例外。**2026-12-22 收窄（历史口径 2026-12-09）**：iOS 接受条款后第一次选择创建/导入、用户点「继续」后的单次固定 `/v1/health` 探针不受「Home 之后」限制（§7.1）。

### 1.2 现有权限入口

| 权限 | 现状 | 实现层 | 首批 |
|---|---|---|---|
| 通知 | 只有 WebView 的 `Notification.permission` / `Notification.requestPermission()`（iOS `client/ios/src/platform.ts:8-60`、Android `client/android/src/platform.ts:22-121`，注释写明「system permission prompts are bridged by the core later」）；原生侧是桩 | PlatformAdapter（TS）→ 无原生桥 | **做**（状态 + 用户动作时请求） |
| Face ID | 已有：安全与隐私 → Biometrics 开启/解锁；`NSFaceIDUsageDescription` 已在 Info.plist（`client/ios/src-tauri/gen/apple/keel-ios_iOS/Info.plist:23`）；`BioStatus` 有 Unsupported/NotEnrolled/Available（`crates/keel-platform/src/biometric.rs:11-30`） | `keel-platform-ios` LocalAuthentication + 壳命令 | **做**（只读状态 + Manage） |
| 无线数据 | 无任何入口；iOS 无查询/深链 API | — | **做**（展示 + 跳转，恒 unknown） |
| 相机 | 无代码、无 `NSCameraUsageDescription`、Android 无 `CAMERA` 权限 | 未实现 | 不做，随 S6 |
| 相册 | 无代码、无 `NSPhotoLibraryUsageDescription`、Android 无媒体权限 | 未实现 | 不做，随 S6 |
| 麦克风 | 无代码、无 `NSMicrophoneUsageDescription`、Android 无 `RECORD_AUDIO` | 未实现 | 不做，随 S6 |

Android manifest 目前只有 `INTERNET`、`USE_BIOMETRIC`、`USE_FINGERPRINT`（`client/android/src-tauri/gen/android/app/src/main/AndroidManifest.xml:3-5`）。iOS 壳未注册 `push_status`/`push_set_enabled`（`client/ios/src-tauri/src/lib.rs:39-56` 只注册 vault 命令），Android 壳已注册。

### 1.3 盘点结论

- 首批不是「给已有权限加页面」：通知需要从 WebView 假状态换成原生状态并支持用户动作请求；Face ID 复用现有；无线数据只做展示/跳转。**相机/相册/麦克风不在首批**，避免为未落地的媒体功能提前接原生桥。
- 「引导期零网络」在今天是因为没有应用网络，而不是因为有门。P0 必须把门做成显式契约，否则 S2 一接网络就会重新引入问题。**2026-12-22 备注**：上方为 2026-12-09 历史盘点；现行口径为门默认关 + 冷启动零静默请求 + iOS 引导期仅用户明确「继续」后的一次性 `/v1/health` 探针例外（Android 仍零网络，§7.1）。
- 基础聊天（文字/语音/图片）所需权限：文字无需权限；语音在录音时请求麦克风；图片在选择/拍摄时请求相册/相机——这些按需请求与原生桥随 S6 媒体功能落地，首批只留接口与行位。

---

## 2. 架构方案对比

### 方案 A（推荐）：PlatformAdapter 扩展 + 各端壳桥

- TS `PlatformAdapter` 增加：
  ```ts
  type PermissionKind = "camera" | "photos" | "microphone" | "notifications" | "faceId" | "cellularData";
  type PermissionStatus = "notDetermined" | "granted" | "denied" | "restricted" | "limited" | "unknown";
  interface PermissionState { kind; status; supported: boolean; canRequest: boolean; }
  getPermission(kind): Promise<PermissionState>;
  requestPermission(kind): Promise<PermissionState>; // 只由用户动作或功能实际使用调用
  openAppSettings(target?: "app" | "notifications"): Promise<boolean>;
  ```
  `supported=false` 表示该端/该批次不提供此行（未实现或平台不适用），UI 不渲染；首批只有 `notifications`、`faceId`、`cellularData` 返回 `supported=true`（平台适用时）。
- 各端 `client/<platform>/src/platform.ts` 实现，内部调用**壳命令**（`permission_get` / `permission_request` / `open_app_settings`），壳命令再落到平台实现：
  - iOS 首批：UserNotifications（通知状态/请求）、LocalAuthentication（Face ID 状态，复用现有）、`UIApplication.openSettingsURLString`（设置页）；无线数据恒 `unknown`。**不接 AVFoundation/Photos**。
  - Android 首批：通知状态/请求（API 33+ `POST_NOTIFICATIONS` 需 Activity Result；低版本用 `areNotificationsEnabled`）、`Settings.ACTION_APPLICATION_DETAILS_SETTINGS` / `ACTION_APP_NOTIFICATION_SETTINGS`；无线数据/Face ID 不适用。**不接相机/麦克风/相册**。
- 共享 UI 只依赖 `PlatformAdapter`；页面进入只调用 `getPermission`（不弹框），`requestPermission` 只在用户动作/功能使用时调用。
- 契约影响：只改 `packages/contracts/src/platform.ts` 与共享 UI；**不改 `keel-contracts` 的 `COMMANDS`、不加 CoreClient 命令、不升 `CONTRACT_VERSION`**——契约已明确平台能力不进 CoreClient（`ipc-matrix.md:313`），且 `open_app_settings` 的既有提案就是这样定位的（`v3-draft.md:221-250`）。
- 与现有分层一致：`PushRegistrar`/`BiometricVault` 就是「trait 在 `keel-platform`、iOS 实现在 crate、Android 实现在壳」；权限中心沿用同一模式。
- 缺点：iOS 需要 UserNotifications 的 objc2 依赖（媒体相关依赖推迟到 S6）；Android 通知请求需要把 Activity Result 接进现在的无头平台模块。

### 方案 B（备选）：CoreClient IPC 命令 `permission_status/request/open_settings`

- 优点：命令面统一，Rust/TS 契约、目录断言、`contract_dump` 都有现成流程。
- 缺点：与契约的「平台能力不进 CoreClient」直接冲突（`ipc-matrix.md:313`）；core 并不拥有 UI 权限，只是转手；新增 core 命令会牵动 `CONTRACT_VERSION` 与目录断言；未来桌面端也要跟着实现。
- 只在「团队决定把权限也纳入 core 契约」时选，且应先改契约原则。

### 方案 C（不推荐）：各端自己写、连 PlatformAdapter 都不扩

- 共享 UI 无法用统一接口消费，状态枚举会分叉；与「共享 UI 先 Android 验收再同步 iOS」相悖。

**推荐 A。** 通知权限已经有 `PlatformAdapter.getNotificationPermission` 的位置，只需把实现从 WebView 换成原生桥；Face ID 复用现有；无线数据只做展示/跳转。`openAppSettings` 的既有提案也一并落地，解决 `v3-draft.md:227` 与 D9（:377）、`ipc-matrix.md:345`（I13）的「待架构确认」。相机/相册/麦克风接口先定义、实现随 S6。

---

## 3. 首次联网拦截点

### 3.1 门放在 `keel-session`，由 UI 在 Home 打开

- 在 `keel-session` 增加一个显式的网络门（建议命令名 `network_enable`，返回 `{ enabled: boolean }` 或 `VaultStatus`），默认 **关闭**：
  - `core_init`、`status` 不启动任何 HTTP/WS/push 注册；引导期默认零网络（**2026-12-22 生效**：iOS 引导说明卡「继续」仅调用一次 `core.networkProbe()` 固定 `GET /v1/health` 探针，不经过也不打开本网络门、不登录/不建 WS/不注册 push；Android 引导期仍零网络；历史口径（2026-12-09）：引导期所有命令都不联网）。
  - 所有网络出口（后续的 auth、directory、messages、WS 连接、sync_pull、push token 注册）在发请求前检查门；门关时返回 `NETWORK`（或专门的 not-enabled 错误），**不开 socket**。
  - `lock` / duress / 擦除时把门关掉并断开 WS；解锁回到 Home 再打开。
- 触发点：共享 UI 在**首次渲染 Home**（创建/导入完成、第 5 步须知确认「我已了解，开始使用」之后，或解锁后进入 Home）调用 `network_enable`。调用前先显示一次性的应用内说明（见 §6）。**2026-12-22 生效**：iOS 引导期另有一次独立的一次性网络说明卡（接受条款后首次选择创建/导入；详见 §6.1 第 6 项与 `network-permission-ux.md` §14），其「继续」只触发 `/v1/health` 系统无线数据探针，不调用 `network_enable`；Home 仍按原逻辑开闸。
- 为什么不在 `commit/import/unlock` 成功时自动开：创建完成到第 5 步须知确认（「我已了解，开始使用」）之间仍停留在引导页（第 4 步「设置昵称」/ “Set your nickname”、第 5 步「开始前，请了解这 4 件事」；旧称「大功告成 / You're set」），自动开会在输入/展示页触发系统弹窗；解锁成功到 Home 之间也有一个过渡。**「Home 已显示」只有 UI 知道**，所以由 UI 发信号最可靠。
- 为什么不在壳启动时开：冷启动可能直接落在锁屏或引导页。
- 门只约束**应用自身**的网络；iOS 系统键盘的蜂窝请求发生在 App 进程之外，不受此门影响（§7.3）。2026-12-09 用户拍板：接受该弹窗为 OS 例外，**不拦截**；网络门不声称能消除它。

### 3.2 push 也受同一道门

- 通知权限的**请求**（`UNUserNotificationCenter.requestAuthorization`）不联网，且按「一律按需请求」只能在用户明确动作时触发（权限中心点 Not asked 行、或设计 6.3 的推送入口）；**不得在页面进入时自动请求**。token 注册（`registerForRemoteNotifications`/FCM）是网络行为，必须等门开。
- 建议把「请求通知权限」与「开启推送并注册 token」拆开：权限中心的行只请求授权；推送开关（设计 6.3 的 Push notifications）才注册 token。现有 `PushRegistrar::set_enabled` 把两者耦合（`crates/keel-platform/src/push.rs:71-92`），P0 需要拆出 permission-only 的请求路径，避免在引导期或权限中心误注册。

### 3.3 失败/重试不把弹窗带回输入页

- 门只在 Home 打开，且打开后立刻发一次**首个真实请求**（auth challenge / sync），让 iOS 无线数据弹窗在 Home 出现；`network_enable` 的 UI 处理应 await 这次请求或至少触发它，再允许导航。
- 首次应用触发的系统弹窗是一次性的；之后的重试不会再次弹窗。失败只在 Home 内联显示 Retry；不要因为失败把用户送回密码/引导页。
- 若用户拒了无线数据，后续请求以 `NETWORK` 失败，权限中心无线数据行仍是 `unknown`（无法检测），文案给手动路径。

---

## 4. 状态模型

统一枚举（建议）：

```
notDetermined | granted | denied | restricted | limited | unknown
```

外加 `supported: boolean`（该端/该批次是否提供此行）与 `canRequest: boolean`（是否允许应用内触发系统框）。`limited` 用于 iOS 相册的 `.limited` 与 Android 14 的部分照片访问（S6）；`unknown` 只用于「平台无法告知」（iOS 无线数据、查询失败）。**首批只有通知、Face ID、无线数据三行；`supported=false` 的相机/相册/麦克风行不渲染。**

### 4.1 iOS 映射

| 权限 | 来源 | 映射 | 首批 |
|---|---|---|---|
| 通知 | `UNUserNotificationCenter.getNotificationSettings` | `.provisional`/`.ephemeral` → granted；其余同名 | 是（状态 + 用户动作请求） |
| Face ID | `LAContext.canEvaluatePolicy` + `biometryType`（复用 `BioStatus`） | Available → granted；NotEnrolled → notDetermined（系统未设置，不是应用被拒）；Unsupported/passcodeNotSet → restricted 或 unsupported；首次 `evaluatePolicy` 被拒 → denied（`LAError` 只能近似区分，需在实现里固定一张表） | 是（只读状态 + Manage） |
| 无线数据 | 无 API | 恒 `unknown`，`canRequest=false` | 是（展示 + Open Settings） |
| 相机 | `AVCaptureDevice.authorizationStatus(for: .video)` | notDetermined/restricted/denied/authorized → 同名 4 态 | 否，S6 |
| 相册 | `PHPhotoLibrary.authorizationStatus(for: .readWrite)` | `.limited` → limited；其余同名 | 否，S6 |
| 麦克风 | `AVAudioApplication.recordPermission`（iOS 17+）/ `AVAudioSession.recordPermission` | undetermined/denied/granted | 否，S6 |

- **Face ID 不预取**：`canEvaluatePolicy` 只读状态、不弹认证；**不调用 `evaluatePolicy`**，不提供 `requestPermission("faceId")`。仅当用户在「设置 → 安全与隐私 → Biometrics」开启生物识别时，由既有流程触发系统认证提示；这是用户动作触发的认证，不是预取，也不是权限申请，不计入「零权限申请弹窗」。权限中心该行只展示状态 + Manage。
- 通知的 `requestAuthorization` 只在用户点 Not asked 行（或设计 6.3 的推送入口）时调用；权限中心页面进入、Home 渲染、引导流程都不得调用。

### 4.2 Android 映射

| 权限 | 来源 | 映射 | 首批 |
|---|---|---|---|
| 通知 | API 33+ `POST_NOTIFICATIONS`；更低版本 `NotificationManagerCompat.areNotificationsEnabled()` | granted/denied；未询问过 → notDetermined | 是（状态 + 用户动作请求） |
| Face ID / 无线数据 | 不适用 | `supported=false`，UI 不渲染 | — |
| 相机/麦克风 | `checkSelfPermission` + `shouldShowRequestPermissionRationale` + 本地 `hasRequested` 标记 | granted；未询问过 → notDetermined；请求过且 rationale 可显示 → denied（可再问）；请求过且 rationale 不显示 → denied（视为永久，引导去设置；仍允许再试一次以兼容厂商差异） | 否，S6 |
| 相册 | 建议用系统照片选择器（`PickVisualMedia`，无需权限）；若直接读媒体库再用 `READ_MEDIA_IMAGES` / `READ_MEDIA_VISUAL_USER_SELECTED` | 选择器方案：`supported=false`（或显示“Not required”）；直读方案：granted/limited/denied | 否，S6 |

Android 没有 `restricted`；没有「无线数据」运行时权限（`INTERNET` 安装时授予，设计已明确不提供网络权限开关，`ui.md:551`）。

### 4.2.1 UI 口径（P0）

- 通知：Not asked / Allowed / Denied / Restricted；首批唯一允许 `requestPermission` 的行。
- Face ID：只显示状态 + Manage（`openAppSettings("app")`）；不放请求按钮，不调用 `evaluatePolicy`。
- 无线数据（仅 iOS）：恒 `unknown` + Open Settings；Android 不渲染该行。
- 所有 Open Settings 走 `openAppSettings`；返回前台按 `AppState.active` 重查，不把 `true` 当作授权。

### 4.3 重检

- 共享 UI 在 `PlatformAdapter.subscribeAppState` 收到 `active` 时重查（该接口已存在，`packages/contracts/src/platform.ts:24-25`），继续原待办；这与设计 6.4「返回前台后自动重检」一致（`ui.md:550`）。
- `openAppSettings` 返回只表示页面拉起，**不得**据此更新授权态；必须重查（`v3-draft.md:246-250`）。

---

## 5. 契约增量

### 5.1 PlatformAdapter（推荐路径，已落地 2026-12-09）

- 文件：`packages/contracts/src/permissions.ts`（类型）与 `packages/contracts/src/platform.ts`（方法）。
- 已新增 `PermissionKind`、`PermissionStatus`、`PermissionState`、`AppSettingsTarget`，以及 `getPermission` / `requestPermission` / `openAppSettings`。
- **首批语义**：`getPermission` 对通知、Face ID、无线数据返回状态；`requestPermission` 首批只对 `notifications` 有效（其他 kind 返回 `supported=false` 或 no-op）；`faceId` 不提供 request；相机/相册/麦克风的 kind 先定义，S6 再实现，届时 UI 才渲染对应行。
- 现有 `getNotificationPermission` / `requestNotificationPermission` 保留为通知的便捷方法或改为内部委托，避免两套枚举长期并存（建议统一到 `PermissionState`）。
- **不新增 CoreClient 命令，不改 `keel-contracts`，不升 `CONTRACT_VERSION`**；壳命令（`permission_get` 等）是各端内部能力，不进入 `COMMANDS`/`contract_dump`（与 `open_app_settings` 的既有定位一致）。

### 5.2 网络门（需要 core 契约）

- 新增 `network_enable`（建议名）到 `keel-contracts` + TS 命令 + `contract_dump` + `check-contracts.mjs`；返回 `{ enabled: boolean }` 或 `VaultStatus`。
- `CONTRACT_VERSION`：v3 尚未发布，可沿用 `vault_validate_mnemonic` 的先例不升版（`v3-draft.md:290`）；但必须与 S0a 的版本决定**同一次**处理，避免 P0 与 S0a 各自改一次。若 S0a 决定升 4，P0 直接按 4 落地。
- 归属：契约 DTO/常量/检查脚本 = 总架构师；`keel-session` 的门与网络检查 = S2（iOS PM）；壳命令注册 = 各端 PM；共享 UI = Android PM。

### 5.3 明确不做的

- 不在 `CoreClient` 加 `permission_*`（方案 B）。
- 不为「无线数据」造一个假的开关或状态（只能 `unknown` + 手动路径）。
- 不把 Face ID 的授权请求做成第二个弹窗入口；不预取、不调用 `evaluatePolicy`。
- 不在任何页面进入时自动请求通知权限；不在 P0 首批接相机/相册/麦克风的原生桥。

---

## 6. UI 与交互

### 6.1 与设计基线 6.4 的差异（`docs/design/ui.md` §6.4）

现有 6.4 覆盖相机/相册/麦克风/通知四态、只读状态 + Open Settings、返回重检。首批按以下口径落地：

1. **只渲染已实现的行**：通知、Face ID（iOS）、无线数据（iOS）。相机/相册/麦克风行在 S6 之前不渲染（`supported=false`），避免出现点了没有实际效果的入口。
2. **Face ID 行（iOS）**：显示 Available / Not enrolled / Restricted 等状态；动作是「Manage」进入安全与隐私 → Biometrics（复用现有开启流程），被拒/受限时给 Open Settings。**进入权限中心不弹认证，行内也没有 Request**；系统认证提示只在用户开启生物识别时出现。
3. **无线数据行（iOS）**：普通行「网络」右侧显示 CoreTelephony 只读状态（已允许/受限/未知）；整行点击打开本应用设置页（只能到应用设置页，不能深链到 Cellular），无 spoof 开关、无长说明。**不得**画成应用内开关。
4. **通知行**：Not asked 时显示一行，**点按是用户明确动作**才弹系统框；被拒/受限时显示 System notifications off + Open Settings；进入页面本身不弹框。原生状态替换现在的 WebView 状态。
5. **首次联网说明**：Home 首次出现时一张**非模态** inline 卡：说明联网用途（送达消息/同步），按钮 Continue；点后调用 `network_enable` 并发首个请求。只出现一次（本地持久化“已说明”标记），后续启动在 Home 直接静默 enable。它不是权限弹窗，不拦路。
6. **引导期一次性网络探针（2026-12-22，Bug 1，仅 iOS）**：用户接受条款后**第一次**选择创建/导入时，先展示一次性应用内说明卡（`network.onboarding.title/body`；继续 / 稍后）；点「继续」关闭说明并调用既有 `core.networkProbe()`（固定 `GET /v1/health`，无 body/鉴权/敏感参数，单飞/5 s 超时，不 await、不阻塞本地创建/导入）以触发系统无线数据弹窗；该说明卡仅在系统无线数据权限尚未作答（`cellularData=unknown`）时显示，已作答（已授权/已拒绝）直接进入本地创建/导入、不显示说明卡；点「继续」关闭说明并调用探针拉起系统无线数据弹窗，**无论结果如何都不再显示「无法连接网络」中性失败层、不再重复提醒，直接继续本地创建/导入**；点「稍后」不调用探针并直接继续本地创建/导入；Wi-Fi-only/无 SIM 不卡；Android 不显示该说明/不发探针、保持零网络。不开启 `network_enable`/不登录/不建 WS/不注册 push。历史口径（2026-12-09）：引导期零网络、不调用探针。实现边界（2026-12-22 全面评审版）：一次性为 `Onboarding` 挂载内存态、不跨进程持久化（强杀重开且 OS 仍 unknown 可能再次出现）；内核探针 5 s deadline，UI fire-and-forget 不等待结果/不上屏，旧结果直接丢弃；无引导期失败层/重试/后台复检分支；已作答直接本地，拒绝后若 OS 仍返回 unknown 须先修平台判定或加最小已提示标记（b1-11 回归阻塞项）。
7. **按需请求**：录音/选图/拍照的权限请求随 S6 在对应操作入口触发；首批不提前请求，也不在权限页做「预授权」。

### 6.2 Android-first 切分

- Android PM：共享权限页框架（三行 + 未实现行不渲染）+ 首次联网说明卡 + 按需请求状态机/待办恢复 + vitest；Android 壳桥（通知状态/请求、Settings intent、Activity Result、网络门接线）。
- iOS PM：iOS 壳桥（UserNotifications、LocalAuthentication 状态复用、`openSettingsURLString`、网络门接线）+ iOS 独有的无线数据/Face ID 行渲染；共享页先按 `supported` 渲染，不硬编码平台判断（`adapter.kind` 可作为兜底）。
- 共享 UI 在 Android 验收通过后再同步 iOS，沿用既有节奏（`ui.md:714-720` 的未开始状态）。相机/相册/麦克风桥与按需请求随 S6。

---

## 7. 测试与验收

### 7.1 引导期网络口径（2026-12-22 收窄：iOS 一次性探针例外；原「引导期零网络」）

> 历史口径（2026-12-09，已被 2026-12-22 收窄）：以「应用进程零网络、零权限申请」为准，引导期所有命令不联网；系统键盘无线数据弹窗与 Face ID 认证提示列为 OS 例外。
>
> **2026-12-22 生效（Bug 1）**：冷启动/无用户明确动作的静默请求仍为零；**iOS 唯一例外**——接受条款后第一次选择创建/导入 → 一次性应用内说明卡 → 用户点「继续」→ 仅调用一次 `core.networkProbe()`（固定 `GET /v1/health`，无 body/鉴权/敏感参数，单飞/5 s 超时，不 await、不阻塞本地创建/导入，不开 `network_enable`、不登录、不建 WS、不注册 push）以触发系统无线数据弹窗；「稍后」不调用并直接继续本地流程；说明卡仅在 `cellularData=unknown`（未作答）且接受条款后首次选择创建/导入时显示，已作答（已授权/已拒绝）不显示自家提示直接进入本地流程；点「继续」后无论探针结果如何都不显示「无法连接网络」中性失败层、不重复提醒，直接继续本地创建/导入；正式登录/聊天需要网络时由既有解锁后 `networkPermission` 中性层处理。验收改为：冷启动与未点「继续」时应用进程请求为 0；iOS 引导期仅该一次性 `/v1/health` 探针且无可见失败层；Android 引导期请求为 0；系统键盘/Face ID 仍为 OS 例外。

- **验收口径（2026-12-22 生效）**：冷启动/未明确动作零请求；iOS 引导期只允许用户点「继续」后的一次性固定 `/v1/health` 探针（无 body/鉴权/敏感参数、不开门/不登录/不 WS/push）；Android 引导期零网络；权限中心/Face ID/其余按需请求不变。历史口径（2026-12-09）：应用进程零网络、零权限申请（系统键盘与 Face ID 为 OS 例外）。
- **可验证部分**：门默认关；`core_init`/`status` 不注册 push、不发起业务网络；引导期除 iOS 一次性探针外无 HTTP/WS/push；设备包内嵌前端（`tauri.debug.conf.json` 无 `devUrl`，二进制含 `/assets/index-*.js`，syslog 无 `localhost:1420`）；单测覆盖冷启动不调用、Android 不渲染/不调用、iOS「稍后」不调用、iOS「继续」只调用一次且不 await；本地服务器日志中业务首条请求仍从 Home 的 `network_enable` 之后开始。
- **iOS 真机正常路径**：接受条款后首次选择创建/导入出现一次性说明卡；点「继续」触发系统无线数据弹窗（探针不阻塞本地创建/导入）；说明卡仅在 `cellularData=unknown` 时显示，已授权/已拒绝直接本地流程；点「继续」后系统无线数据弹窗出现，无论结果如何都不再显示中性失败层/不重复提醒，直接继续本地创建/导入；「稍后」直接进入本地流程且无探针请求。Home 首次联网仍按原逻辑 `network_enable`。
- **Android**：不显示 iOS 说明卡，引导期网络请求为 0；用服务器访问日志 + `adb shell dumpsys netstats`（必要时）验证。

### 7.2 权限各状态（首批）

- **iOS 模拟器**：通知与 Face ID 不在 `simctl privacy` 支持范围（`simctl` 只支持 photos/microphone/camera 等）；首批用真机手动验收。`xcrun simctl privacy` 的相机/相册/麦克风留给 S6。
- **iOS 真机**：通知授权弹窗（用户点 Not asked 行时出现一次）、Face ID 状态显示与 Manage 跳转、无线数据行的 Unknown + Open Settings、返回 App 后状态重查并继续待办。**不得**在进入权限中心/Home 时看到任何权限弹窗。
- **Android**：`adb shell pm grant/revoke com.huaxia.keel android.permission.POST_NOTIFICATIONS`（API 33+）配合 `dumpsys package` / `appops` 验证页面状态；Open Settings 用 `dumpsys activity` 断言目标 Activity；确认进入权限页不弹框。
- **共享 UI**：vitest 覆盖状态→文案/按钮映射、`supported=false` 不渲染、进入页面不调用 `requestPermission`、返回 `active` 重查并恢复待办、按需请求只在用户动作后发生。
- 验收按设备分开列（Android 真机/模拟器、iOS 真机），与本项目既有口径一致。

### 7.3 iOS「允许 Keel 使用无线数据？」弹窗的实际触发源（run1/2/8/9）

**结论：不是应用网络，也不是 dev server；是 iOS 系统键盘进程 `kbd`（中文拼音）在输入框聚焦/开始输入时发起的 QuickType/语言资产请求，iOS 把系统键盘的蜂窝数据归因给前台应用 Keel。** 2026-12-09 用户拍板：接受为 OS 例外，不拦截；验收按「应用进程零网络、零权限申请」计。（**历史口径 2026-12-09 键盘归因分析**；现行验收按 §7.1：冷启动与未点「继续」时应用进程请求为 0、iOS 引导期仅该一次性 `/v1/health`、Android 0。）

- **构建方式排除 dev**：设备包由 Xcode archive + export 生成（`client/ios/src-tauri/gen/apple/build/Packaging.log:1-20`，`ExportOptions.plist` 的 `method=debugging`）；IPA 二进制内嵌 `/assets/index-*.js`；`tauri.debug.conf.json` 只有 `beforeBuildCommand`，无 `devUrl`；syslog 全文件 `localhost:1420` 出现 **0** 次；IPC 走 `ipc://localhost`（`tauri-2.12.7/src/ipc/protocol.rs:611`）；前端 bundle 无外部 URL。
- **触发时刻（run9，弹窗 16:11:29.295）**：16:11:29.215 `kbd(TextInputCore)` 复用 `zh_Hans-Pinyin`；29.242 `kbd(CFNetwork)` 启动 URLSession；29.261 `kbd(InputContext)` 报 `ProactiveQuickType`；29.269–29.293 `kbd(DataDeliveryServices)` 查询 `com.apple.MobileAsset.LinguisticData`；29.291 CommCenter `NEPathEvent Wi-Fi Blocked for com.huaxia.keel`；29.295 `Showing alert for bundle id: com.huaxia.keel`；SpringBoard 呈现该弹窗。更早 run8 的 16:10:18 同型。
- **应用进程无请求**：同一时段 16:11:26–31，`Keel(CFNetwork)` **零条**；整个 syslog 的 `Keel(CFNetwork)` 只出现在启动时 WebKit 初始化。
- **为什么之前没发现**：弹窗每次安装/重装后只出现一次（蜂窝权限状态重置）；出现在输入框聚焦/开始输入时，不是启动或页面加载时；设备当时走蜂窝（`Wi-Fi Blocked for com.huaxia.keel`）。
- **对 P0 的含义**：`keel-session` 的门管的是应用自身 HTTP/WS/push，覆盖不到系统键盘；壳层 devUrl/ATS/Info.plist 也无法消除；恢复短语 textarea 已设 `autoComplete="off"`、`autoCapitalize="none"`、`spellCheck={false}`（`packages/ui/src/Onboarding.tsx:649-655`），本次仍触发，不能依赖属性关闭。用户拍板接受为 OS 例外、不拦截；验收证据用「应用进程请求为 0」，稳定跑测可临时连 Wi-Fi 或先允许蜂窝（不是判据）。（**历史口径 2026-12-09**；现行验收见 §7.1，iOS 引导期用户点「继续」后的单次固定 `/v1/health` 探针除外。）

### 7.4 S6 媒体权限（预留）

- 相机/相册/麦克风的原生桥、plist/manifest 权限、按需请求（录音、选图/拍摄）随 S6；本提案只保留 `PermissionKind` 与行的预留，不在 P0 验收。

---

## 8. 风险与工作量

### 风险

- **系统键盘的无线数据提示**：见 §7.3；不属应用网络，已接受为 OS 例外（2026-12-09 用户拍板），验收不拦截、不据此判失败；稳定跑测可临时连 Wi-Fi 或先允许蜂窝，但不是判据。
- **iOS 审核**：首批不渲染相机/相册/麦克风行，避免出现无实际效果的权限入口；Face ID 行不要制造第二个授权入口；通知文案与实际入口一致。
- **无线数据不可检测**：只能 `unknown` + 手动路径；文案不能暗示 App 内可控。
- **系统版本差异**：Android 13 `POST_NOTIFICATIONS`；通知设置在低版本用 `areNotificationsEnabled`；厂商对通知权限的差异。
- **权限被系统重置**：重装/设置内重置后，本地标记与 OS 状态可能不一致；以 OS 查询为准。
- **调试构建**：若用 `tauri dev` 跑真机，WebView 会走 dev server（局域网），会在启动时触发本地网络权限并破坏引导期零静默网络；验收必须用内嵌资源的 build（现有 `tauri:ios:debug` 即如此）。2026-12-22 口径下，iOS 引导期仅允许用户明确「继续」后的一次性 `/v1/health` 探针，其他隐式请求仍禁止；Android 仍零网络。
- **通知权限与 push token 耦合**：必须拆开，否则权限中心的一次请求可能顺带注册 token（网络），在引导期/锁屏时违反门。
- **首批范围**：先不接媒体桥，避免为 S6 提前引入 AVFoundation/Photos 依赖；S6 再接时补 plist/manifest 与按需入口。

### 粗估（首批 3–4 人天）

| 项 | 估 |
|---|---|
| 契约（PlatformAdapter DTO + 网络门 DTO/命令 + 检查脚本） | 0.5 |
| 共享 UI（权限页骨架 + 通知/Face ID/无线数据三行 + 按需请求 + 返回重检 + 首次联网说明 + vitest） | 0.5–1 |
| Android 壳（通知状态/请求 + Settings intent + 网络门接线） | 0.5 |
| iOS 壳（通知状态/请求 + Face ID 状态复用 + 无线数据行 + `openSettingsURLString` + 网络门接线） | 1–1.5 |
| 双端验收（真机/模拟器、证据） | 0.5 |
| **合计** | **3–4 人天** |

排期建议：契约 0.5 天先落，Android 与 iOS 壳并行，共享 UI 串行；整体约 0.5–1 周。P0 完成后再启动 S0a。相机/相册/麦克风桥与媒体按需请求计入 S6（另加约 2–3 人天）。
