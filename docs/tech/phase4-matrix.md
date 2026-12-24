# Phase 4 双端一致性验收矩阵（盘点）

> 只读盘点，2026-12-09；2026-12-17 对账更新（仅更状态/链接/已过时描述，保留 12-09 时点记录）。范围：创建、导入、解锁、锁定、软锁/硬锁、错误码、duress、语言。
> Android 证据为 `client/android/scripts/acceptance/00–18`（脚本目录现有 00–18，含 `18-https-verifier.mjs`；12-09 盘点时 17 的真机验收进行中）；iOS 证据为 `client/ios/tests/ui/Tests/` 与 B1 真机验收记录；内核证据为 `crates/` 单测。
>
> **2026-12-09 用户拍板**：Face ID 属可选项且在系统设置内，不纳入 Phase 4 验收，不再安排专门的 Face ID 真机/模拟器测试；run10 已通过的 S1–S3（开启 Face ID→软锁→Face ID 解锁、改密后生物识别失效、duress 移除生物识别）保留为参考记录，不再补跑。依赖生物识别的 iOS 软锁 E2E 一并推迟。
>
> **2026-12-17 对账更新依据**：`debug_advance_clock` 已落地于 `client/ios/src-tauri/src/commands.rs:556`（注册 `client/ios/src-tauri/src/lib.rs:171`；`docs/tech/messaging-mvp-plan.md` S4 行已完成 2026-12-11）；硬锁档位调整为 15/60/240 分钟可配、默认 60（提交 `7becc5f`）；Android 验收脚本目录实有 00–18。
>
> **2026-12-23 对账更新**：duress 现与账号删除共用双壳全量本地擦除（Android `EraseReason::Duress`、iOS `"duress-erase"`）：内核走 `.wipe-pending` marker（重试一次）/ `wipe_keeping_placeholder` 零长度 placeholder / `wipe_failed` 失败关闭；壳 `erase_failed` latch 不覆盖原 unlock 错误码，启动残留清理凭续擦证据（含 4409 gate 下）续擦，完整成功才解除 latch；单测覆盖全量擦除与失败关闭。下表 12-09 的 duress E2E 证据仍为界面口径，iOS 无 status/keystore 直断的证据边界不变；历史记录不改写。
>
> **2026-12-24 拉黑/解除拉黑 v4（契约 v13）核对**：本文范围仅创建、导入、解锁、锁定、软锁/硬锁、错误码（仅锁/生物识别、duress、登录类错误码证据）、duress、语言；无契约版本、错误码总数或关系/拉黑矩阵行需同步，本批不改矩阵内容（拉黑/解除验收项见 [最终验收计划](../acceptance/final-acceptance-plan.md) 文末 BLK-01..BLK-11，待实现后执行）。

## 矩阵

| 条目 | Android 证据 | iOS 证据 | 缺口 |
|---|---|---|---|
| 创建 | 14（create 预览跨后台后继续完成创建）；00/15 经 `vault_import` 播种 | `KeelFlowTests.testCreateLockUnlock`（条款门→助记词→确认→落库→Home） | 无 |
| 导入 | 15 经 UI 导入向导建库；其余场景 `seedVault` 走 IPC | `KeelImportTests.testImportFlow`（校验和拒绝文案→合法向量导入→设密→Home→锁/解锁） | 无 |
| 解锁 | 01（冷启动密码）、11/12（生物识别）、15（duress 口令失败）、16/17（改密前后） | Flow 测试（密码锁定/解锁）、Settings 测试（改密后旧密码失败/新密码成功）；B1 文档记录真机 Face ID 解锁/取消/回落密码（2026-12-09 起不再补测） | Face ID 部分推迟验收；密码链路已覆盖 |
| 锁定（手动） | 06（`vault_lock`→LockScreen）、01 | Flow 测试 “Lock now” | 无 |
| 软锁 | 03（gate 开，默认 SKIP）、12（生物识别软锁→soft 屏→指纹回 Home） | B1 文档真机记录；run10 S1 软锁+Face ID 通过（参考） | 推迟：依赖 Face ID，不纳入本轮 |
| 硬锁 | 04（1h `app-locked{timeout}`，1h＝默认档；档位 15/60/240 分钟可配 `7becc5f`）、08（息屏 >1h） | `keel-platform/lock.rs` 表驱动单测（阈值/gate/已锁态） | iOS 无硬锁超时 E2E；调试时钟 `debug_advance_clock` 已随 S4 落地（`client/ios/src-tauri/src/commands.rs:556`、`lib.rs:171`），E2E 尚未承接 |
| 错误码 | 11 `BIOMETRIC_CANCELLED`、13 `BIOMETRIC_UNAVAILABLE`/`KEY_INVALIDATED`、15 `AUTH_FAILED`、16 `AUTH_FAILED`、17 错密码 | Settings 测试只断言文案；无错误码直接断言 | iOS 错误码粒度不足 |
| duress | 15（擦除 + keystore 消失 + uninitialized + bio 清理）、17（开关 + 改密） | `KeelDuressTests.testDuressWipe`（导入建库→设置开启 duress→锁屏输 duress→擦除回首启页、无提示→relaunch 仍首启）；Settings 测试（开关、relaunch 持久化） | 证据边界：iOS 无 status/keystore 直断，靠界面推断（2026-12-23 对账：已改共享全量本地擦除+失败关闭 latch，单测覆盖，见文首） |
| 语言 | 17 三向对照通过（2026-12-09，最终包 8025b5dc / R3CRB0JSJPZ / Android 15）：zh-Hans 基线 → en-US 断言英文 → 恢复中文并比对原值一致；zh-Hant 按约定回退英文。 | 模拟器 444E4F41（iPhone 17 / iOS 27.0，2026-12-09 21:13–21:23）三向对照 PASS：zh-Hans / en-US / zh-Hant→en，恢复 zh-Hans 与基线 diff IDENTICAL；截图 `/tmp/keel-acceptance/att2-{hans,en,hant}/`。 | 无（2026-12-09 双端完成） |

内核单测（session/core/platform）覆盖了所有条目的逻辑面，但不能替代上表的端到端缺口。

## duress 擦除后的界面口径（2026-12-09 已定）

- 结论：擦除后回到创建/导入页，不提示「已销毁」，以 `docs/tech/requirements.md` 2.6.4 为准。
- 2026-12-09 用户拍板维持两端现状；`docs/tech/kernel-integration-plan.md` Phase 1 里「显示正常的已解锁界面（空壳库）」的旧表述已修正。
- 因此 `KeelDuressTests.testDuressWipe` 可作为该口径的验收证据。
- 证据边界：iOS 侧没有 `vault_status`/keystore 文件的直断手段，擦除结果靠「同进程回首启页 + relaunch 仍首启」推断；Android 15 的 keystore 消失与 status=uninitialized 断言在 iOS 无等价替代（评审笔记 `ios-duress-e2e-review.md`）。

## 最小补齐清单（按依赖排序）

1. ~~**iOS 导入流程 UI 测试**~~ 已完成（42ef33e）——补「导入」。
2. ~~**iOS duress 擦除 E2E**~~ 已完成（c9e3efe）——补 duress 擦除；但见下方「duress 擦除后的界面口径」待决项。
3. ~~**iOS 软锁 E2E**~~ 推迟（2026-12-09 用户拍板：Face ID 为可选项，不纳入 Phase 4；run10 S1 已有参考记录）。
4. **iOS 硬锁 E2E**：S4 已落地 iOS `debug_advance_clock` IPC（`client/ios/src-tauri/src/commands.rs:556`、`client/ios/src-tauri/src/lib.rs:171`；`docs/tech/messaging-mvp-plan.md` S4 行已完成 2026-12-11），E2E 尚未承接（`client/ios/tests/ui/Tests/` 暂无调用调试时钟验证硬锁超时的用例）。
5. ~~**语言切换验收**~~ 已完成 2026-12-09（Android 真机 17 + iOS 模拟器 444E4F41，三向对照）。
6. **iOS 错误码断言加固**（并入 1 的用例：断言横幅对应具体错误码，而非仅文案）——提升错误码粒度。

依赖链：1 → 2；4 可独立执行；5、6 可随时插入。

## 已知问题 / 风险（2026-12-09）

### Android 按设计退出必现 SIGABRT

- **现象**：按设计退出（Home 返回）时必现 SIGABRT：`FORTIFY: pthread_mutex_lock called on a destroyed mutex` → `WebViewFunctorManager::destroyFunctor`（libhwui RenderThread），发生在 `finishAffinity()` 后约 0.8–1.1s。
- **设备**：R3CRB0JSJPZ / SM-F711U1 / Android 15（SDK 35）/ WebView 158.0.8127.92；累计复现 12/12，force-stop（SIGKILL）不触发。
- **表现**：无可见崩溃对话框、冷启动正常、数据无损；Play Console 会记 native crash。
- **已试方案 b1**：`finishAffinity` 前 removeView → stopLoading → destroy（try/catch），首次退出仍复现，已回退。
- **决策**：2026-12-09 用户拍板接受为已知风险；后续版本再评估 WebView 升级，不在 Phase 4 内处理。
- **关联**：设置返回订阅（`settingsBack.ts`）修复后「按设计退出」路径仍复现，确认与本条独立。
- **公开证据（2026-12-09 检索）**：同一代码路径已在多个公开记录中出现，指向 Android System WebView 在 RenderThread 拆除时的缺陷，宿主应用无法从应用层修复：
  - tutao/tutanota #7159（2024-07，Android 14 / GrapheneOS）：栈为 `WebViewFunctorManager::destroyFunctor` → `~WebViewFunctor` → `WebViewFunctor::destroyContext`，挂在 `RenderThread::threadLoop()`，发生在 WebView 上下文拆除时；未修复，以 not planned 关闭。<https://github.com/tutao/tutanota/issues/7159>
  - uazo/cromite #3069（2026-09）：System WebView 在多个无关宿主 App 中于 RenderThread 崩溃（`WebViewFunctor::~WebViewFunctor()` / `onDestroyed`），WebView 153.0.8010.37 回归，官方 stock WebView 亦可复现，issue 仍开放；唯一有效缓解为回退 WebView 版本。<https://github.com/uazo/cromite/issues/3069>
  - flutter/flutter #192047：同一 FORTIFY 文案，但未证实与 WebView 关联，仅作参考。<https://github.com/flutter/flutter/issues/192047>
  - 说明：本机表现为 FORTIFY destroyed mutex（WebView 158），cromite 为 DanglingPtr SIGTRAP（153），tutanota 为 MTE SIGSEGV（Android 14），同路径不同检测器；Chromium 官方 tracker 需登录，未取得官方 bug 编号。若上游修复，升级 WebView 即消失。
