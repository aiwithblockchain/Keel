# Android 无 GMS 支持面口径（既有拍板汇总）

> 状态：口径汇总文档（2026-12-17 整理；2026-12-18 补 D31 P1 构建守卫落地记录）。本文只汇总既有已拍板口径并记录 P1 依赖守卫实现；如与上游文档冲突，以 `docs/product/requirements.md` 与 `docs/tech/requirements.md` 的 2026-12-16 最终口径为准并报主 PM 裁定。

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
  - Layer 2（`--gradle-audit`/默认，`:app:dependencies` release runtime classpath）：解析所有 release runtime 配置，要求存在 `firebase-messaging:26.0.3`，Firebase/GMS 坐标与版本必须在精确 allowlist 内，任何 `mlkit` / `journeyapps` / allowlist 外 GMS 或 Firebase 失败。
  - 纯文本变异自检（`gms_guard.py self-check`，随 Layer 1 每次运行）：注入 allowlist 外 GMS、错误版本、ML Kit、额外 Firebase、journeyapps、measurement connector、缺少 firebase-messaging 等 fixture 必须 FAIL，否则自检失败。
- **扫码边界不变**：扫码仍为 ZXing 3.5.4 + CameraX 1.7.0 零 GMS 代码路径；FCM 依赖仅为推送服务接入，扫码模块不引用 Firebase/GMS，JNI/守卫检查保持。
- **条件 `google-services`**：`client/android/src-tauri/gen/android/build.gradle.kts` 的 buildscript classpath 与 `app/build.gradle.kts` 的插件 apply 使用同一条件——仅当 `client/android/src-tauri/gen/android/app/google-services.json` 存在时才加载 `com.google.gms:google-services:4.6.0`；文件不存在时不加载、不报错、构建照常。该路径已被 `client/android/.gitignore` 的 `**/google-services.json` 忽略；仓库不新增真实或占位凭据值，真实 FCM 配置仅在构建机本地放置。

## 相关文档说明

- `docs/tech/android-store-channels.md`（2026-12-16）是 Google Play 之外安卓渠道的调研对比，不构成支持面口径；其中无 GMS 华为机、HMS 支付等讨论不改变上述第 1–5 条既有裁定。
- 本文件不改写 `docs/tech/requirements.md` 或 `docs/product/requirements.md`；上游口径更新时以 [文档索引](../README.md) 所列上游文档为准并同步本页引用行号。
