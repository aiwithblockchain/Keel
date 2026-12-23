# Android 无 GMS 支持面口径（既有拍板汇总）

> 状态：口径汇总文档（2026-12-17 整理；2026-12-18 补 D31 P1 构建守卫落地记录；2026-12-23 补 Stage C 方案 A 推送点击直达与 Android 私有 pending 存储现状）。本文只汇总既有已拍板口径并记录 P1 依赖守卫实现；如与上游文档冲突，以 `docs/product/requirements.md` 与 `docs/tech/requirements.md` 的 2026-12-16 最终口径为准并报主 PM 裁定。

## 结论

1. **支持范围**：只支持带 Google Play services（GMS）与 Google Play 商店的 Android 设备（Android 11+，minSdk 30）；无 GMS 设备（含 2019 年后无 GMS 授权的华为新机等）不在支持范围。
2. **推送**：Android 推送仅支持 GMS 设备，只走 FCM；不接 HMS / ADM / UnifiedPush。
3. **支付**：Android 应用内购买只走 Google Play Billing；支付与推送统一依赖 GMS；不接厂商支付。
4. **扫码**：Android 扫码用 ZXing 3.5.4 + CameraX，零 GMS 依赖，不使用 ML Kit / play-services；构建守卫强制审计。
5. **口径边界**：本口径下不为无 GMS 设备提供推送或支付替代路径；非 Play 渠道/无 GMS 设备若要纳入支持面，须由用户重新拍板。

## 来源与时间

| 口径 | 来源 |
|---|---|
| Android 支持范围（2026-12-16 最终口径）：只支持带 GMS 与 Google Play 商店的 Android 设备（Android 11+）；推送只走 FCM，应用内购买只走 Google Play Billing，支付与推送统一依赖 GMS；不接厂商推送/厂商支付；无 GMS 设备不在支持范围 | `docs/product/requirements.md:161` |
| Android 推送仅支持 GMS 设备、仅 FCM、不接 HMS / ADM / UnifiedPush（2026-12-07） | `docs/product/requirements.md:160`、`:242` |
| 技术需求 Android 支持范围（2026-12-16 最终口径） | `docs/tech/requirements.md:731`（推送节）、`:867`（客户端工程参数） |
| D11 Android 推送支持范围（仅 GMS 设备，仅 FCM） | `docs/tech/requirements.md:781` |
| Android README 支持面：Android 11（API 30）及以上、GMS 设备 | `client/android/README.md:72` |
| 验收文档口径与开口项已闭（2026-12-16 用户拍板） | `docs/acceptance/final-acceptance-plan.md:429`、`:452` |
| 扫码 ZXing 与 P-05 零 GMS 审计 | `docs/acceptance/final-acceptance-plan.md:22`、`:64`；`client/android/scripts/check-android.sh:1402`、`:1477`、`:1588` |
| E3 里程碑：Android 扫码用 ZXing，禁 ML Kit / GMS | `docs/tech/messaging-mvp-plan.md` E3 行 |

## D31 P1 构建守卫与 google-services.json（2026-12-18）

P1 仅落地 Android 壳侧 FCM 接线与依赖守卫；支付仍按既有 Google Play Billing 口径，不在本批。依赖解析以实际 `:app:dependencies` release runtime classpath 为准，结果如下：

- **直接声明**：仅允许新增 `com.google.firebase:firebase-messaging:26.0.3` 一条 Firebase 声明；仍禁止直接声明 ML Kit / `play-services` / `com.google.android.gms` / `journeyapps` / 其他 Firebase。
- **FCM POM 的 measurement 传递项**：`firebase-messaging:26.0.3` 的 POM 携带 `com.google.firebase:firebase-measurement-connector:19.0.0`；为满足「不得含 analytics/crashlytics/mlkit/measurement」口径，`build.gradle.kts` 对该声明排除 `firebase-measurement-connector`（FCM 代码对 AnalyticsConnector 的引用按 `NoClassDefFoundError` 容错）。解析结果中不得出现 measurement/analytics/crashlytics 坐标。
- **GMS 传递精确 allowlist**：`com.google.android.gms:play-services-base:18.9.0`、`play-services-basement:18.10.0`、`play-services-cloud-messaging:17.4.0`、`play-services-stats:17.0.2`、`play-services-tasks:18.4.1`；allowlist 外或在 allowlist 内但版本不符均失败。
- **Firebase 传递精确 allowlist**：`firebase-annotations:18.0.0`、`firebase-common:23.0.0`、`firebase-components:20.0.0`、`firebase-datatransport:21.0.0`、`firebase-encoders:18.0.0`、`firebase-encoders-json:19.0.0`、`firebase-encoders-proto:17.0.0`、`firebase-iid-interop:17.1.0`、`firebase-installations:20.0.0`、`firebase-installations-interop:18.0.0`、`firebase-messaging:26.0.3`（必需）。FCM 解析树另含非 Firebase 支撑依赖 `com.google.android.datatransport:transport-api/transport-backend-cct/transport-runtime:5.0.0` 与 `org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.10.2`；其 `play-services-tasks` 传递引用落回上述 GMS allowlist。
- **构建守卫**：`client/android/scripts/check-android.sh` 调用 `client/android/scripts/gms_guard.py` 执行两层检查：
  - Layer 1（纯文本，始终运行）：依赖声明只允许 pinned `firebase-messaging:26.0.3`（含上述排除），其余 forbidden 直接声明失败；同时校验 ZXing/CameraX pinned 版本。
  - Layer 2（`--gradle-audit`/默认，`:app:dependencies` release runtime classpath）：解析所有 release runtime 配置，要求存在 `firebase-messaging:26.0.3`，Firebase/GMS 坐标与版本必须在精确 allowlist 内，任何 `mlkit` / `journeyapps` / allowlist 外 GMS 或 Firebase 失败；supporting 传递也精确钉住：`com.google.android.datatransport:transport-api:5.0.0`、`transport-backend-cct:5.0.0`、`transport-runtime:5.0.0`、`org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.10.2`（datatransport 组多出坐标、版本不符或四项缺失均失败；其他非 Firebase/GMS 常规依赖仍按既有规则忽略）。
  - 纯文本变异自检（`gms_guard.py self-check`，随 Layer 1 每次运行）：注入 allowlist 外 GMS、错误版本、ML Kit、额外 Firebase、journeyapps、measurement connector、supporting 错误版本/多出/缺失、缺少 firebase-messaging 等 fixture 必须 FAIL，否则自检失败。
- **扫码边界不变**：扫码仍为 ZXing 3.5.4 + CameraX 1.7.0 零 GMS 代码路径；FCM 依赖仅为推送服务接入，扫码模块不引用 Firebase/GMS，JNI/守卫检查保持。
- **条件 `google-services`**：`client/android/src-tauri/gen/android/build.gradle.kts` 的 buildscript classpath 与 `app/build.gradle.kts` 的插件 apply 使用同一条件——仅当 `client/android/src-tauri/gen/android/app/google-services.json` 存在时才加载 `com.google.gms:google-services:4.6.0`；文件不存在时不加载、不报错、构建照常。该路径已被 `client/android/.gitignore` 的 `**/google-services.json` 忽略；仓库不新增真实或占位凭据值，真实 FCM 配置仅在构建机本地放置。

## D31 P1 推送运行时与无 GMS/无凭据行为（2026-12-18）

- **FCM 入口与回调**：`KeelPushService : FirebaseMessagingService()` 在 Manifest 声明为 `exported="false"` + `com.google.firebase.MESSAGING_EVENT`；`onNewToken` 仅把 token 写入应用私有缓存并通过无参 JNI `nativePushTokenRefreshed()` 通知 Rust，不经过 JS/IPC/事件/日志。`onMessageReceived` 前台直接抑制系统横幅且不构造本地通知；后台通知由 FCM 默认系统通知按契约通用文案展示，客户端不拼内容。
- **token 与状态**：`KeelPush.currentToken` 必须同时满足 GMS 与 Firebase 就绪（`isAvailable`）才返回缓存 token（即使应用开关关闭或通知权限丢失仍可读，供注销重试），GMS 在但 Firebase 未就绪/无 token/无 GMS/平台失败一律返回 null（fail-closed）；Rust `current_token()` 经 JNI 取回后封装 `PushToken`（Drop 清零），内核 `AndroidSessionEnv::push_registration` 再转为 `Zeroizing<String>`；`status().token_available` 由真实 token 推导。token 不入日志、事件或前端。
- **无 GMS / Play 服务不可用 / Firebase 未就绪**：`KeelPush.isAvailable` 以 `GoogleApiAvailabilityLight.isGooglePlayServicesAvailable` 与 `FirebaseApp.getInstance()` 双重判断并 fail-closed；不可用时 `set_enabled(true)` 返回 `Unsupported`，壳侧映射 `PUSH_UNAVAILABLE`，不提示、不注册、不崩溃；`set_enabled(false)` 仍可持久化关闭意图。无 `google-services.json` 时条件插件不加载、`FirebaseInitProvider` 初始化失败为 SDK 既有 fail-soft，构建与启动不受影响。通知权限查询/请求复用 `KeelPlatform.notificationPermission/requestNotificationPermission` 与 `PermissionRequestGate`，不新开提示路径。
- **点击唤醒（2026-12-23 Stage C 现状）**：`MainActivity` 冷启动（无论 `savedInstanceState` 是否为空）与 `onNewIntent` 都把 FCM 点击 intent 交给 `KeelPush.handleClickIntent`：从 extras 仅提取 `mid`（单键 `"mid"`，仅接受 22 字符 base64url 规范消息 ID `[A-Za-z0-9_-]{22}`），同时识别并清除 `google.message_id`/`gcm.message_id`/`google.sent_time` 与 `mid`，把已消费 marker 记入私有 prefs 比对，重放/重建已消费 intent 不二次唤醒；历史重放（`FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY`）清 marker 与 `mid`、记消费 marker、不唤醒且不写 pending。新 marker 经 JNI `nativePushWake(mid: String)` 通知 Rust（合法 `mid` 原样传入，无/非法 `mid` 传空串）；若 native 调用失败，将 `wake_pending=true`、仅合法 `wake_pending_mid`（22 字符）与 `wake_pending_at`（epoch ms）写入私有 prefs `keel.push.runtime`（沿用既有目录，无内容/peer/地址/token、不日志、异常 fail-soft）。`consumePendingWake` 一次读取并清除三键：无 pending 返回 null（不唤醒），过期（TTL 10 分钟）或非法/缺失 `mid` 返回空串（唤醒但只刷新），合法 `mid` 返回该值；`attach_push` 消费该 pending。Rust 内核事件 `push-wake` 载荷为可选 `{ messageId?: string }`（无 `mid`/旧通知为 `{}`），首次 `core_init` 前的冷启动唤醒缓冲最新一次、监听就绪后只发一次，之后实时点击立即发一次；`messageId` 仅作本地 `message_peer_get` 查找提示，不展示、不写日志。
- **静态守卫（2026-12-23 Stage C 现状）**：`check-android.sh` 通过 `gms_guard.py push-runtime` 校验 KeelPush 服务/Manifest `exported=false`/`MESSAGING_EVENT`、`POST_NOTIFICATIONS`、`nativePushWake(mid: String)` 仅接受单个 `mid`（禁止 token/内容/地址/peer/sender 参数）、`mid` 单键/22 字符规范校验/清除 markers 与 `mid`/历史重放清 `mid` 不唤醒、私有 prefs `keel.push.runtime` 三键 `wake_pending`/`wake_pending_mid`/`wake_pending_at`、`PENDING_WAKE_TTL_MS`（10 分钟）与 `consumePendingWake` 一次清除三键；Rust `push-wake` 仅允许 `PushWakePayload { message_id }` 可选字段，JNI `Java_com_huaxia_keel_KeelPush_nativePushWake` 仅接受 `mid: JString` 且经 `normalize_push_mid` 校验；继续禁止 token 日志、本地通知构建、权限提示与 token 参数。`push-self-check` 以含 `mid` 的正向 fixture 与变异自检验证缺失/越界改动必须 FAIL（覆盖 wake 回调带 token/缺 `mid` 参数、缺 `mid` 清理、缺 pending `mid` 清理、历史重放唤醒、用 marker 代替 `mid` 等）。

## 相关文档说明

- `docs/tech/android-store-channels.md`（2026-12-16）是 Google Play 之外安卓渠道的调研对比，不构成支持面口径；其中无 GMS 华为机、HMS 支付等讨论不改变上述第 1–5 条既有裁定。
- 本文件不改写 `docs/tech/requirements.md` 或 `docs/product/requirements.md`；上游口径更新时以 [文档索引](../README.md) 所列上游文档为准并同步本页引用行号。
