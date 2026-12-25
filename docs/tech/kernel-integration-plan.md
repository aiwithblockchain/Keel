# 共享内核接入计划

2026-12-08 制定；本文件为 Phase 1–3 内核接入记录，保留不删。现状以 [消息 MVP 计划](messaging-mvp-plan.md) 与 [技术要求](requirements.md) 为准；本文件不再驱动排期。

## 目标

让共享 UI 跑在真实内核上：Android 与 iOS 壳都通过 `keel-session` / `keel-core` 提供 vault 能力，替换 Android 壳的自建实现和 iOS 壳的开发适配器。

## 范围

- Android 壳从直接使用 `keel-core` 迁移到 `keel-session` 的 `VaultSession`，命令面与用户可见行为保持不变。
- iOS 壳接入 `keel-session`，并以 `keel-platform-ios` 实现生物识别与 Keychain。
- 生物识别：本阶段完成，使用用户自有真机验证。
- 推送：接口与代码路径保留并编译，但不做真机或服务端测试（等运营主体注册完成后再测），登记为已知风险。
- 非目标：新功能、UI 改版、发布签名与商店合规。

## 现状

- Android：`client/android/src-tauri/src/core.rs` 已通过 `keel-session` 的 `VaultSession` 提供 vault 命令；壳只保留锁定时序、事件与平台事实。共享 UI 经 `createAndroidCoreClient` 调用真实命令。
- iOS：`client/ios` 已通过 `keel-session` 的 `VaultSession` 接入；`crates/keel-platform-ios` 已实现 LocalAuthentication 与 Security.framework Keychain，不再使用开发适配器或 stub。
- 共享内核：`crates/keel-session` 提供 `VaultSession`、`SessionEnv`、`FileStore`，两端复用。

## 阶段

### Phase 1｜Android 换底座

按 fork 子会话拆分，一次一个任务、串行写主树：

| 编号 | 任务 | 执行 | 写入 | 验收 |
|---|---|---|---|---|
| P1.1 | 映射与缺口核对：`core.rs` 每条命令、状态与 `VaultSession` 一一对照，列出缺口与差异 | Android PM 的 fork（只读） | 无 | 映射表 + 缺口清单 |
| P1.2 | `keel-session` 缺口补齐（仅当 P1.1 有缺口） | iOS PM 的 fork | `crates/keel-session` | 缺口用例通过；clark 评审 |
| P1.3 | 命令层迁移：`core_init`、`vault_*` 落到 `VaultSession`，命令面不变 | Android PM 的 fork | `client/android/src-tauri` | 命令面不变、单测通过 |
| P1.4 | `SessionEnv` 与平台事实：生物识别快照、推送状态、`delete_biometric` | Android PM 的 fork | `client/android/src-tauri` | 编译、单测通过 |
| P1.5 | 等价验收：真机 + API 36 矩阵、APK 对比、门禁 | Android PM 的 fork | 脚本与证据 | 矩阵全绿 |
| P1.6 | 整体评审 | bob（只读） | 无 | 阻断/应修/建议结论 |

- 每个 fork 只做一个任务，做完即返回：改动文件、测试输出、未决问题；由 PM 审阅 diff 后提交。
- 同一时刻只允许一个写入的 fork；P1.2 若存在，先于 P1.3。
- P1.1 的映射表不单独出文档，随 P1.1 的报告给出，供 P1.3 使用。
- 估：P1.1 半天；P1.2 0–1 天；P1.3、P1.4 各半天到一天；P1.5 半天；P1.6 半天。合计 3–4 天。

#### 进度

- P1.1 完成（2026-12-08）：映射表与缺口清单见下。
- P1.2 完成并收口（2026-12-08）：0b6dd37 + d719535，评审两轮无阻断，18 项测试通过。
- P1.3 完成（2026-12-08）：2175644。取消分批，一次性迁移九个 vault 命令；P1.4 的 `SessionEnv` 与平台事实随本批一并完成；test-hooks 测试钩子默认关闭；bob 与 alice 双评审「可提交」，仅一处错误码映射差异在提交前修正。
- P1.5 完成（2026-12-08）：API 36 十二项矩阵全通过（含错误密码、冷启动、导入、预览取消），API 34 真机 SM-F711U1 创建/锁定/解锁/冷启动/重建/导入全通过；门禁 fmt/clippy（scoped）/测试（workspace 126、壳 13）全绿，check-android.sh、四 ABI p_align、zipalign 通过。
- P1.6 整体评审按用户 2026-12-08 决定跳过（bob 的 P1.3 评审与 P1.5 验收已覆盖），Phase 1 收口。
- 既有问题（已修）：`crates/keel-contracts/src/vault.rs:391` 的 `needless_borrows_for_generic_args` 由 iOS PM 在共享内核窗口修复，并补 `core_init_rejects_bad_arguments` 表驱动测试（204fa66，workspace clippy 全绿）。

#### P1.1 结论与处置（2026-12-08）

映射结果：12 条命令中完全等价 3、部分等价 7、缺失 2（`clipboard_clear`、`push_set_enabled`，保留在壳）。

- 内核缺口：a1 锁定不清预览、a2 `delete_biometric` 无法失败关闭、a3 预览不查库、a4 空文件与 `.tmp` 残留、a7 写入覆盖 → 由 P1.2 修复；a5 锁定时钟与生命周期、a6 锁定状态跃迁 → 留到 Phase 2 决定归属（a6 作为可选）。
- 壳侧适配：SessionEnv、FLAG_SECURE、事件发送、剪贴板、推送 → 留在壳，由 P1.3/P1.4 实现。
- 待产品确认（Phase 2 checkpoint 一起定）：软锁 2 分钟当前关闭；duress 现在直接返回认证失败，与文档中"显示正常解锁界面"不一致；错误码口径不统一；推送状态仅存内存；没有生物识别失败计数。

#### P1.2 评审建议（非阻断，进待办）

评审结论：无阻断，1 项应修（`delete_biometric` 默认实现已去掉，d719535）。以下建议在本阶段不夹带，集中清理时再处理：

- import 成功后不清预览。
- commit 在 persist 前清预览（壳在 AlreadyExists 时保留预览可重试，属既有差异）。
- `exists()` 吞掉非 NotFound 的 metadata 错误。
- cleanup/remove_temp 前缀匹配依赖「一进程一路径」，共享扩展前需收敛。
- duress 生物识别失败用例直调私有 `consume_duress_wipe`；Phase 3 补端到端。
- `create()` 的 claim fsync 忽略错误。

#### P1.3 独立评审发现（备忘）

- 阻断：新 `VaultSession` 与旧壳内 `vault` 两套状态，重复 `core_init` 会报过期状态 → 已由「取消分批、全量迁移」处理。
- 应修：`vault_validate_mnemonic` 不应依赖数据目录；`core_init` 错误码优先级（INVALID_INPUT vs INTERNAL）；超大 keystore 的 TooLarge 被映射成 INTERNAL；补 `init → import → init` 等回归用例。
- 待办（不夹带）：biometric 桥错误被当 `Unsupported`（既有问题）；cleanup 依赖目录枚举，枚举失败时不删已知 `.tmp`；`lock` 的 `was_unlocked` 读取与加锁分两次取锁，存在并发窗口（Phase 2 收敛时让 `session.lock` 返回 `(status, was_unlocked)`）；`set_biometric_blob_for_test` 加 `#[doc(hidden)]`；`wipe_failed` 闩锁会在新建 vault 成功后复位（接生物识别前复核）；duress 仅在存在生物识别 wrap 时删 key，未来需处理 alias 残留。
- 发布约束：发布/打包脚本禁止使用 `--all-features`，`test-hooks` 只允许测试依赖启用（CI 的 clippy 用 `--all-features` 仅做静态检查）。
- 留档：`DuressSameAsPassword` 在 session 映射 `INVALID_INPUT`，旧壳为 `INTERNAL`；只有 `enable_duress`/`change_password` 会产生它，Android 命令面不可达；将来暴露 duress 命令时与 iOS 一并对齐错误码。

#### Phase 1 checkpoint 决策（2026-12-08，用户拍板）

- 软锁：按需求启用，仅当用户开启生物识别时生效（退后台超过 2 分钟回前台要求重新解锁），Phase 2 实现。
- Duress：触发后擦除真实库并回到创建/导入界面，不提示「已销毁」（2026-12-09 用户确认以 requirements 2.6.4 为准，取代此前「显示正常的已解锁空壳界面」表述）；两端已按此实现并验收。
- Duress 现状对账（2026-12-23）：duress 与账号删除共用双壳全量本地擦除（Android `EraseReason::Duress`、iOS `"duress-erase"`）；内核 `.wipe-pending` marker（失败重试一次）/ `wipe_keeping_placeholder` 零长度 placeholder / `wipe_failed` fail-closed，生物识别仅在 keystore 已毁或 marker 持久化后删除；壳 `erase_failed` latch 不覆盖原 unlock 返回码，启动残留清理凭续擦证据（含 4409 gate 下）续擦，完整成功才解除 latch。历史待办以 requirements 2.6.4 与当前代码现状为准；本节 12-08/12-09 历史记录不改写。
- `DuressSameAsPassword` 错误码：留档不夹带，等 duress 命令暴露时与 iOS 一并对齐。
- 推送开关状态：暂不持久化，保持内存态并登记为已知风险，推送联调时补。
- 生物识别失败计数：暂不做，依赖系统 BiometricPrompt 自身的失败与锁定策略，Phase 3 真机联调时再评估。

### Phase 2｜Android 生命周期与事件

2026-12-08 启动并完成只读盘点。结论：vault 状态与持久化已在 session；壳内仍自维护锁定时钟、软/硬锁、FLAG_SECURE、事件与返回监听。软锁机制可在本轮落地，但「用户已启用生物识别」尚无可信来源（Android 尚无生物识别启用/解锁），gate 本轮恒 false，待 B1 后生效。

决策（2026-12-08）：

- 软锁本轮只交付机制、gate 恒 false；B1 生物识别启用/解锁在 Phase 2 收口后立即排期（用户确认）。
- 硬锁阈值固定 1h，暂不接 `Settings.lock_timeout_secs`；软锁状态暂不进契约。
- 息屏维持超时锁（用户确认）：息屏计入后台时间，亮屏按 elapsed 判定；不做息屏立即锁。
- 返回监听先 T7 真机止血，一天内决定是否追加 T9；manifest 变更提交并记入升级清单。
- 软/硬锁判定做成无时间依赖的纯函数，随 T2 进共享内核，避免 iOS 再写一份。

任务（串行，单一写者；先 T2 后 Android）：

| # | 目标 | 写入 | 估时 | 归属 |
|---|---|---|---|---|
| T2 | `VaultSession::lock()` 同临界区返回 `(status, was_unlocked)`；软/硬锁判定纯函数 | `crates/keel-session`、共享 crate | 0.75d | iOS PM |
| T1 | 可注入 Clock、apply_resume 纯函数化、EventSink 接缝、debug 时钟偏移 | 壳 | 1d | Android PM |
| T3 | 前台先判定再撤 FLAG_SECURE；用 T2 结果只发一次 app-locked；unlock 失败补发 | 壳 `core.rs` | 1d | Android PM |
| T4 | 手动锁收敛单一实现，删死分支 | 壳 | 0.5d | Android PM |
| T5 | 软锁机制 + `core_init` 重断言 + gate 预留 | 壳 | 1d | Android PM |
| T6 | 锁状态以 `coreInit`/`vaultStatus` 为权威，重载后收敛，去重现有补偿 | `packages/ui` | 1d | Android PM（先验收） |
| T7–T9 | manifest configChanges 止血、旧 API 键盘、返回监听分发器（独立债批） | 壳 | 2–2.5d | Android PM |

- T2 完成（2026-12-08）：946a421。新增 `VaultSession::lock_with_transition()`（保留 `lock()` 兼容壳）与 `keel-platform::evaluate_lock()` 纯函数；「iOS 评审」两轮无阻断无应修；用户跑 `cargo test --workspace` 全绿（contracts 23 / core 71 / platform 10 / platform-ios 3 / session 28）。
- T1 完成（2026-12-08）：0681e94。可注入 Clock、`apply_resume` 纯函数化、EventSink 接缝与 debug 时钟偏移；前台时间戳改回同步取，关闭 Fg/Bg 交错漏判硬锁的 fail-open；验收脚本入库 `client/android/scripts/acceptance/`。壳测试 23 passed（用户执行），bob 复评 0 阻断 / 0 应修。
- T1 设备验收（2026-12-08）：脚本修复 4fc71bd + d11960b（bob 两轮复审 0 阻断 / 0 应修）。真机 SM-F711U1（API 34）00/01/02/04/08/09 全绿（09 用户解锁后重跑通过），模拟器（API 36）01/02/04 补充全绿；同一 APK sha256 `8a28d402…cf2`。安全窗口截图在 Android 14 上整体失败，已改为 best-effort：不判失败、summary 记录 `screenshotError`。T1 收口。
- T3 完成（2026-12-08）：bc13b9d。前台先判定再撤 `FLAG_SECURE`；`lock_with_reason` 用 `lock_with_transition()` 的同临界区结果，`app-locked` 只在真跃迁时发一条；unlock 失败在壳内 `lock_ops` 临界区补发；硬锁/手动锁失败记 logcat。用户 `cargo test` 32 passed；bob 首轮 2 应修（FLAG_SECURE 竞态、session 既有窗口），修后 0 阻断 / 0 应修。
- T3 验收（2026-12-08）：构建 exit 0，APK sha256 `3e641bbe…711f2`，四 ABI p_align/zipalign 通过，Android-only `log_warn` 已编入 arm64 .so。真机 R3CRB0JSJPZ（API 34）：00/01/04/07 全绿（01/04 各恰好一条 `app-locked{timeout}`，07 自愈成立）；05 首轮误判因脚本正则不识别 Samsung 无 `0x` 前缀的 `fl=81812180`，修脚本（bd62ab7：按位解析 `flags/fl`；strict 增加解锁控制组，锁定态无 PNG 视为 OEM 源端拒绝）后 8/8 通过：恢复 464ms 置位、解锁后清除、控制组截图有效。T3 收口。
- 共享内核修复（2026-12-08，T2 遗留窗口）：bcc3d32。`lock_with_transition()` 持 bootstrap 串行化 commit/import；import 入口取锁代数快照，拿到 bootstrap 后先比对再检查/解析/写盘，锁在排队期间完成则拒绝且零写盘。新增 7 条并发/串行测试（session 35）。用户 `cargo test -p keel-session` 35 passed；clark 复评 0 阻断 / 0 应修。代价：创建期 Argon2 期间手动/后台锁会等 bootstrap，一次性创建流程，接受。
- T4 完成（2026-12-08）：9d33ed8。确认 `vault_lock`、硬锁 resume、时钟失败三条入口已共用 `lock_with_reason`；删除无生产者的 `LifecycleEvent::ManualLock` 分支；新增 4 条测试。用户 `cargo test` 36 passed；bob 0 阻断 / 0 应修。`vault_lock` 的 reason 仍由调用方传入（非安全边界），Phase 4 契约清理时收敛；`ManualLock` 变体已在 e1001ab 标注无生产者。
- T5 完成（2026-12-08）：dd212ce。`soft_lock_enabled` 收敛为 `soft_lock_gate()`（生产恒 false，B1 接平台事实，测试经 `#[cfg(test)]` override）；`core_init` 在 `lock_ops` 内重发一条 `soft-locked`；unlock 成功清软锁移入同一临界区（收掉 B1 前置债）。新增 6 条测试，用户 `cargo test` 42 passed；bob 0/0。gate 仍关，场景 03 继续 SKIP。
- T6 完成（2026-12-08）：6513681。新增 `vaultUiState` 单一 reducer（14 条单测）；`KeelApp` 改为单状态，事件订阅先于 `coreInit`，新增可选 `whenUiEventsReady`（Android 客户端聚合 `listen`，超时/失败告警）；前台恢复改为即时 + 1.5s 两次同一归约。用户 `npm test -w @keel/ui` 18 passed；bob 0/0。
- T6 验收（2026-12-08）：APK sha256 `5171e5cc…49ff`，check-android 0。真机 R3CRB0JSJPZ：00/01/04/07 全绿；04 `app-locked` 恰 1 条 reason=timeout；07 reload 后 0 事件但 UI 仍锁屏、`vault_status=locked`（coreInit 权威）；01 冷启动锁屏。健康路径无 bridge 告警可查（WebView console 不进 logcat，需 CDP 捕获，记待办）。截图受多显示限制，按 best-effort。
- T7 完成（2026-12-08）：22d1924。结论：不加 `fontScale`——WebView 仅在创建/adopt 时读字号，阻止重建会留下旧文本且 Tauri 层无 `onConfigurationChanged` 更新；manifest 保持不动，README/check-android/06 断言改为「font_scale 重建是预期」，返回监听丢失交 T9。静态检查 0；bob 0/0。T9 需覆盖的剩余重建场景：fontScale、density、fontWeightAdjustment、mcc/mnc、进程死亡/低内存、always_finish_activities、任务重置、应用更新。
- T9 完成（2026-12-08）：`MainActivity` 改为唯一一条常启用的 `OnBackPressedCallback`（`super.onCreate` 之后注册即最新启用者，重建后 Tauri 未重注册也不会落到系统默认 finish）；`handleOnBackPressed` → 启动守卫 `consumeBackWhileBooting` → 300ms 内 `evaluateJavascript(window.__keelBack)` → 未消费时 `canGoBack ? goBack() : finishAffinity()`，JS 无响应/异常/WebView 为空一律按未消费兜底，`backToken` 保证一次按键只结算一次。JS 接缝新增 `backRouter.tryDispatch()`（只跑订阅 handler、不跑 fallback），`client/android/src/platform.ts` 注册 `window.__keelBack`（try/catch）。删除旧空体 guard 回调与 `onBackPressed` override；`WryActivity.onWebViewCreate` 已核实可 override，用它跟踪当前 WebView。代价：预测性返回动画不参与（返回经 dispatcher，不在系统动画内）。静态检查 0；bob 两轮 0/0。
- T9 验收（2026-12-08）：APK sha256 `ed6971a5…9fedf`（Kotlin 编译通过，四 ABI/zipalign OK，check-android 0）。真机 R3CRB0JSJPZ（API 34）：06 font_scale 真重建（newTarget、ageAtAttach 186ms、新 pid）后锁屏 BACK stay（`exited=false`、`lock=true`、pid 存活）、Home BACK exit，重建窗口内连按 4 次无退出无 FATAL；06 always_finish 7/7 但本机 `always_finish_activities` 写入无效、`recreated=false`，该模式未真正重建（已知机型事实），重建路径由 font_scale 覆盖；01 冷启动锁屏、04 `app-locked{timeout}` 恰 1 条，均回归通过；四份 logcat FATAL/ANR 0。
- T9 剩余风险：① 04/01 截图 best-effort 未覆盖；② 600ms 内两次按键只结算第一次（设计如此）；③ `KeelPlatform.backGuardCallback`/`unbindBackCallback` 已删除；本批同时补了 `LifecycleBridge` Foregrounded 分支的单测。
- T9 API 36 补验（2026-12-08）：同一 APK 在 emulator-5554（API 36）font_scale 真重建（ageAtAttach 132ms、新 pid）后锁屏 stay / Home exit 通过，01 冷启动 8/8 通过，FATAL/ANR 0，未发现与真机不同的预测性返回/`OnBackInvokedDispatcher` 行为。`always_finish_activities` 在 API 36 与真机一致地不产生新的 CDP target（`recreated=false`），该模式只覆盖同 Activity 路径，重建证据以 `font_scale` 为准（已写入验收 README）。
- T8 未覆盖（2026-12-08 结论，用户决定不追）：API 26 官方镜像自带 WebView 58，无法解析 `es2021` 产物，页面语法错误白屏，00/01 前置即失败；APKMirror 侧载被 Cloudflare 拦截，用户不采用手动侧载。结论：Android 8–10 的 IME inset 投递与双收缩行为未实测；minSdk 已提升到 30（2026-12-08），Android 8–10 移出支持面，该项不再作为风险跟踪。后续若仍要验，有两条比侧载更轻的路：① 同一壳加载一个极简 ES5 页面（不依赖新版 WebView）在同一模拟器上测 inset；② 由用户提供 Google 签名 arm64 WebView APK。另注：真实门槛是 WebView 版本而非 API——`es2021` 需 85+，`interactive-widget` 需 108+，启动守卫按 108 把过旧 WebView 拦在门外。
- WebView 守卫与 minSdk 30 完成（2026-12-08）：`index.html` 加纯 ES5 启动守卫（阈值 108，先于模块脚本，过旧 WebView 显示更新提示而非白屏），`vite.config.ts` 注释与阈值互指，`check-android.sh` 增加守卫脚本体、阈值、行序、副本漂移与 `es2021` 同步的静态断言（A–T 变异全部 exit 1）；minSdk 26→30、四份文档同步。APK sha256 `ed0ff077…9f65`，check-android 0。验收（场景 10，CDP UA 两阶段）：emulator-5554（WebView 133）与真机 R3CRB0JSJPZ（WebView 158）均先把 UA 覆盖为 Chrome/58 → 守卫页出现、`#app` 为空、文案含更新提示；恢复 UA → 守卫消失、回到锁屏；覆盖失败即失败，不回退假绿。API 26 AVD 与镜像已删除，释放约 5 GiB。bob 终态 0 阻断 / 0 应修。
- T3 非阻断记录：unlock 失败 reason 复用 `Manual`（契约无认证失败语义）；`emit` 在 `_ops` 外，极端交错可能投递过期事件（UI 以 status 校正）。
- 验收脚本评审建议（待办，不阻塞）：① `connectApp` 旧进程回退事件只打 stdout，应写入证据；② `waitForPage` 的 60s 上限与 01/07 传入的 120s/90s 不一致，改为不传；③ 多台物理设备时静默回退模拟器，与「真机优先」冲突，应报错要求显式 serial；④ `writeError` 时打印 JSON 仍 `ok:true`；⑤ `emit` 单次 `writeSync` 的理论短写风险；⑥ `lastScreenshotError` 为单槽全局，需约定即取即用或改返回 `{path,error}`；⑦ 证据目录每轮不清空，旧 png 会残留（本轮出现过 347B 旧图误判）；⑧ 05 脚本已修（2026-12-08，bd62ab7）：按位解析 `fl`，strict 接受 OEM 源端拒绝；⑨ `-d 0` 在折叠屏上非法，需解析真实 display id；⑩ 01 冷启动的事件计数无直接断言，应补事件监听；⑪ 新增的 `console.warn` 需经 CDP `Runtime.consoleAPICalled` 捕获，logcat 看不到 WebView console。
- T1 可选建议（已处理）：`LifecycleBridge` 的 Foregrounded 分支已由 `lifecycle_bridge_foreground_without_interval_releases_secure_inline` 覆盖无区间早返回分支；带区间的 `spawn_blocking` 路径仍为 fire-and-forget、未单独断言，残余风险低。

- 验收：TestClock 表驱动（119,999 / 120,000 / 3,599,999 / 3,600,000 / >hard、gate 关、已软锁、未解锁）；`lock` 并发断言 `was_unlocked` 恰好一次；EventSink 每类跃迁恰好一条；真机 8 场景（冷启动锁、软锁 gate 开关、1h 硬锁、FLAG_SECURE 时序、重建后返回、事件丢失自愈、旧 API 键盘、息屏计时）；bob 评审。
- 估：核心 T1–T6 约 5–6 天（原估 2–3 天偏乐观），T7–T9 另计。

### Phase 3｜iOS 接入真实内核

2026-12-08 完成只读盘点（iOS PM 两路只读子 agent，未改文件）。结论：内核侧无 API 缺口，缺口集中在 iOS 平台层与壳。

现状：

- iOS 壳是空壳：`client/ios/src-tauri/src/lib.rs` 仅 6 行 `Builder::default().run()`，无 `invoke_handler`、无 keel 依赖；`client/ios/src/main.tsx` 直接挂 `@keel/ui/dev`。
- dev 实现位于 `packages/ui/src/devCoreClient.ts`（9 条 UI 命令 + 6 类事件模拟），与真实内核在 `commit`/`import`/`validate_mnemonic`/`unlock` 上行为差异大。
- `keel-platform-ios` 仍是 109 行 stub（`#![forbid(unsafe_code)]`）：`BiometricVault` 恒 Unsupported、`PushRegistrar` 恒 Undetermined、`SecureScreen` 空实现；`delete_biometric` 尚无 blob_ref 参数。
- 可复用：`VaultSession`、`FileStore`（纯 `std::fs`）、`keel-platform::evaluate_lock`。
- 需从 Android 平移的接缝：Clock、EventSink、`LifecycleBridge`、preview/locked 原因位；iOS 从第一天就用 `lock_with_transition`，不再走 `lock()`。

任务（串行单写者；每项一个写入范围、≤1 天）：

| # | 目标 | 写入 | 估时 |
|---|---|---|---|
| A1 | 壳接 `keel-session` + `keel-platform`，建 `CoreState`，注册 vault 命令与 `core_init`/`lock`；`SessionEnv` 先回固定值，keystore 落 app 数据目录；落 `NSFileProtectionComplete` entitlement 与目录属性兜底 | `client/ios/src-tauri` | 1–1.5d |
| A2 | `keel-platform-ios` 实现 `SessionEnv`：LocalAuthentication 生物识别、Keychain `delete_biometric`（`WhenUnlockedThisDeviceOnly` + `biometryCurrentSet`）、`push_state` 占位；FFI 依赖由主 PM 改共享清单 | `crates/keel-platform-ios` | 1d |
| A3 | iOS 锁定时序与事件：Clock、EventSink、`LifecycleBridge`、`evaluate_lock` + `lock_with_transition` 接线；可并入全 App 后台快照遮罩 | `client/ios/src-tauri` | 1–1.5d |
| A4 | 前端切真实 IPC：仿 `client/android/src/core.ts` 新建 `client/ios/src/core.ts` 并注入，构建门禁同步 | `client/ios/src` | 1d |
| B1 | 预览期录屏阻断（`keel-platform-ios`）＋全 App 后台/切换器快照遮罩（壳）；不做截图事后提示 | `crates/keel-platform-ios`、`client/ios/src-tauri` | 1d |
| B2 | 设置/备份命令：`change_password`、`enable_duress`、`export_mnemonic`（恢复短语导出；`export_wallet_key` 已于 2026-12-25 v14 彻底删除，不再接线） | `client/ios/src-tauri`、`client/ios/src` | 1d |
| B3 | 推送（APNs）与 `settings` 命令，视产品范围 | 同上 | 1d |
| B4 | 真机验收：锁定时序、生物识别、后台遮罩/录屏阻断、duress（长命令由用户执行） | 脚本与证据 | 1d |

- A2 依赖（2026-12-08 核对，均 crates.io）：`objc2 0.6.5`、`objc2-foundation 0.3.2`、`objc2-local-authentication 0.3.2`、`security-framework 3.7.0`、`block2 0.6.2`；全部放 `cfg(target_os = "ios")`，`core-foundation` 由 `security-framework` 传递引入；`objc2` 版本与 `client/ios/src-tauri/Cargo.lock` 一致。A2 开工时由主 PM 一次改齐共享清单，根 lock 随用户下次 `cargo` 运行刷新。
- 顺序：A1 → A2 ∥ A3（不同文件）→ A4；B1–B4 等 3a 闭环后按风险排序，B1 优先。
- Phase 3 checkpoint 决策（2026-12-08，用户拍板）：
  - 截屏口径：iOS 无法拦截硬件截屏；预览期检测到录屏则整页阻断助记词，全 App 后台/切换器快照盖遮罩；不做截图事后提示；不承诺「截屏保护」，验收口径为「后台遮罩＋录屏阻断」。
  - Data Protection：keystore 与未来本地数据用 `NSFileProtectionComplete`；entitlement 设默认 + 目录属性兜底；锁屏不可读，后台/推送按 fail-closed 设计；keystore 目录排除云备份。
  - FFI：`objc2` + `security-framework` 为基线，wrapper 覆盖不到处允许单模块放行 unsafe；依赖按 `cfg(target_os = "ios")` 放置，版本与 Tauri 的 objc2 对齐；共享清单由主 PM 改。
  - 文档：`requirements.md` 的「FLAG_SECURE 可选、默认关闭」旧文案一并修正。
- 验收：模拟器 XCUITest 全绿；真机 debug 包跑通创建、导入、解锁、锁定时序、生物识别；clark 一次整体评审。
- 风险：iOS 生命周期事件需经 Swift/objc2 接 `UIApplication` 通知，工作量与不确定性最高；模拟器无生物识别，验收必须真机；前端切真实 IPC 后会暴露 dev adapter 的宽松假设，需按 Android 前端对齐。
- 估：3a 约 4–4.5 天，3b 约 4 天。

### Phase 4｜双端一致性验收

- 同一套场景在两端跑：创建、导入、解锁、锁定、软/硬锁、错误码、duress、语言。
- 更新架构文档与发布清单。
- 验收：双端矩阵全绿；clark、bob 各自确认；向用户 checkpoint。
- 估：2–3 天。

## 工作方式

- 平台开发直接写 main，不开平台分支，不做合并与合并后重验。
- 同一时刻只允许一个实现会话写主树；评审只读，可并行。
- **任务粒度与 fork**：每个任务控制在一个写入范围、不超过一天；PM 为每个任务开 fork 子会话执行，fork 完成即结束。PM 审阅 diff、验证输出后提交，再开下一个。长任务不堆在单个会话里，避免上下文过长带来的漂移和错误。
- **PM 保持响应**：平台 PM 会话本身不长时间连续作业，耗时工作交给子 agent 执行，只做拆解、编排、审阅与上报；每完成一个子任务就短回复一次并检查新指令（2026-12-08 用户要求，避免跨会话消息被回合阻塞）。
- 共享构建清单只由项目经理修改。
- 每阶段一次整体评审；非阻断建议进待办，集中清理，不夹在功能里无限追。
- 每阶段结束向用户 checkpoint，用户只做范围与优先级决策。

## 风险

- `keel-session` 的缺口数量要到 Phase 1 才完全暴露，可能拉长 Phase 1。
- iOS 生物识别 FFI 受签名与设备限制；用户自有真机可配合验证。
- 推送不做测试，存在集成风险；等运营主体注册后补测。

## 完成定义

本文件作为 Phase 1–3 接入记录保留，不删除（与 `messaging-mvp-plan.md` 的保留口径一致）；最终形态在 `docs/tech/architecture.md` 与各端 README 中同步。
