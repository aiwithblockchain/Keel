# Android 无 GMS 支持面口径（既有拍板汇总）

> 状态：口径汇总文档（2026-12-17 整理）。本文只汇总既有已拍板口径并引用来源，不新增或修改产品/技术口径；如与上游文档冲突，以 `docs/product/requirements.md` 与 `docs/tech/requirements.md` 的 2026-12-16 最终口径为准并报主 PM 裁定。

## 结论

1. **支持范围**：只支持带 Google Play services（GMS）与 Google Play 商店的 Android 设备（Android 11+，minSdk 30）。Android 8–10（API 26–29）不再支持；无 GMS 设备（含 2019 年后无 GMS 授权的华为新机等）不在支持范围。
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

## 相关文档说明

- `docs/tech/android-store-channels.md`（2026-12-16）是 Google Play 之外安卓渠道的调研对比，不构成支持面口径；其中无 GMS 华为机、HMS 支付等讨论不改变上述第 1–5 条既有裁定。
- 本文件不改写 `docs/tech/requirements.md` 或 `docs/product/requirements.md`；上游口径更新时以 [文档索引](../README.md) 所列上游文档为准并同步本页引用行号。
