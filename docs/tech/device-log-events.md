# 设备日志事件词表（Android/iOS 共用）

本文件是设备日志事件词表的**唯一出处**。Android 壳（`client/android/src-tauri`）已按本表实现，iOS 壳（`client/ios/src-tauri`）对照同一词表产生同名事件、同名字段；八类事件名、字段取值与产生者层级是两端共同约定。本端采集方式：`adb logcat -s keel`；iOS 对应 `log stream --process Keel`。

扫码语义的原始出处是 `_meta/ui-redesign-20261215/scan-interaction.md` §八（过程目录）。该节的硬约束已在本文件完整复述；**如过程目录迁移或删除，以本文件为准**。

## 通道与层级

| 端 | 入口 | 采集 |
|---|---|---|
| Android | `scanner::log_event` → `android.util.Log`，tag `keel` | `adb logcat -s keel` |
| iOS | `log::log_line` → `NSLog`（固定 `%@` 格式串） | `log stream --process Keel` |

- 两端宿主构建都回落到 stderr，字段格式不变。
- **一个事件名只有一个产生者层级：平台壳层。** 共享 UI（WebView）与共享内核 crate 不写这些行；端内由具名函数产生，见下表「产生者」列。
- 事件行只允许枚举值、数字与 `gen`。完整地址、昵称、助记词、密码、消息内容一律不得出现。
- **帧静默**：解码结果帧、丢帧、token 代次不符的丢弃都不写日志（拆除期每秒数十帧）。

## 事件词表

**以下八个事件名是固定词表，不得增删或改名。门禁按「事件名 + 空格」断言至少一个产生点（剥注释），不断言字段取值。**

| 事件 | 字段 | 产生者 |
|---|---|---|
| `scan.start` | `result=ok\|busy\|already_running\|denied\|no_camera\|failed gen=<n>`（`already_running` 仅 iOS） | Android `AndroidPlatform::scan_start`；iOS `scanner/ios.rs::log_start` |
| `scan.stop` | `source=ui\|lock\|background\|timeout`（`background` 仅 iOS；Android 只产 `ui\|lock\|timeout`）`result=ok\|gate_timeout\|camera_error`（`gate_timeout`/`camera_error` 仅 Android，iOS 只产 `ok`）`gen=<n>` | Android `scan_stop`（ui）、`TauriEventSink::emit_app_locked`（lock/timeout）；iOS `StopSource` 的停止路径（ui/lock/background/timeout） |
| `scan.no_frames` | `after_ms=5000 gen=<n>` | Android `nativeScanError`（kind=`no_frames`）；iOS 无帧看门狗 |
| `scan.error` | `kind=no_frames\|start_failed gen=<n>` | Android `nativeScanError`（JNI 入口）；iOS `scanner/ios.rs` 无帧路径 |
| `scan.stop_retry` | `result=settled\|abandoned attempts=N gen=<n>` | 仅 Android `schedule_retry` 的 worker（iOS 无 stop 重试） |
| `app.lifecycle` | `state=foreground\|background`；iOS 附加 `source=willResignActive\|willEnterForeground\|didBecomeActive`，Android 无 | Android `handle_run_event`；iOS `lib.rs`、`lifecycle_watch.rs` |
| `vault.lock` | `source=manual\|timeout\|duress\|background\|soft`（`duress` 仅 Android） | 两端 `TauriEventSink` 锁路径（`lock_with_reason`、`emit_soft_locked`） |
| `permission.change` | `status=granted\|denied\|notDetermined\|unknown`（Android 四值白名单，其余折 `unknown`）/ iOS 契约六值 `granted\|denied\|notDetermined\|restricted\|limited\|unknown` 原值直出；分端标注，两端取值集**不保证相同** | Android `AndroidPlatform::request_permission`（仅请求路径）；iOS `permissions.rs::log_change`（读、请求路径都记） |

## scan 语义硬约束（复述自 scan-interaction §八）

1. **`scanStop` 成功 resolve ⇒ 此后不再产生 `scan-result` / `scan-error`。** iOS：`scanStop` resolve 前已同步 halt，resolve 后不可能再有这两个事件，没有「在飞晚到」窗口。Android：正常路径同样在 resolve 前关闭屏障；若停止超时，屏障已关闭但可能有一条已在投递中的事件晚到，UI 按「已停」处理并重试停止。资源拆除两端都是 best-effort，可能在 resolve 之后才完成，UI 不得假设指示灯已灭。壳内设备日志对应：停止成功写 `scan.stop result=ok`，Android 超时写 `result=gate_timeout`，相机停止本身失败写 `result=camera_error`。
2. **两端事件集合不对称。** iOS 只发 `scan.error kind=no_frames`——启动失败走 `scanStart=false` + `scanSupported=false` 的「无相机」卡，不发 `start_failed`；Android 在未知错误时仍可回落 `scan.error kind=start_failed`。消费方（UI）必须按 kind 集合失败关闭，**不得假设某端会发某个 kind**。
3. **失败关闭语义。** 未知 / 未识别的 kind 一律按 `start_failed` 处理；某端不发某 kind 时，依赖该事件的 UI 路径（如「黑屏 >5s → 启动失败卡」）在该端不可达，不得靠推断补齐。
4. `no_frames` 的语义是「相机没有吐出分析帧」（frame callback 一直没到），不是「没解到二维码」；5 秒计时在 native 完成，UI 不靠心跳判断。

## 字段与平台差异

### `gen`（尝试代次）

`gen` 取壳内 `current_epoch()`：最近一次开始尝试的代次，**不保证对应活跃会话**——因已锁或门忙被拒的开始尝试也会自增进位。两端都有 `u64` 会话代号，四条 scan 事件（`scan.start` / `scan.stop` / `scan.no_frames` / `scan.error`）都带 `gen`。Android 锁路径在 `lock_vault()` 之后、`end()` 之前采样，存在窄口：锁前若刚好有一次被拒的尝试，`scan.stop` 的 `gen` 会是那次尝试而非实际会话的代次。已知并接受；彻底修正需新增「活跃会话代次」原子（阶段台账）。

### `scan.start`

- `result` 分端：Android 用 `busy`（拒绝启动、返回 `false`：上一次 stop 超时未结算，或开始尝试被拒——门被在飞投递占着 / 保险库已锁）；iOS 用 `already_running`（已有会话在运行、按成功返回 `true`）。两个值不能互相解读，消费方按端别处理。
- `result=denied|no_camera` 两端都产（权限未授予 / 设备无可用相机）。`failed` 分端：iOS 为构建、安装或启动超时失败；Android 为 bridge/JNI 失败。
- 词表不为 Android 侧 busy 的两来源加枚举值；iOS 的在运行状态使用独立取值 `already_running`。

### `scan.stop`

- `source` 取值并集如上表：`background` 仅 iOS 产生（后台停扫）；Android 目前只产 `ui|lock|timeout`——这是「壳分不清 UI 意图」的端差，不是冲突。
- `result` 并集：`gate_timeout` / `camera_error` 仅 Android 产生，iOS 只产 `ok`（iOS 停止没有超时结果，相机停止失败以上层错误表达）。
- `source=timeout` 在 **Android** 只与 `result=gate_timeout` 配对（壳内 settle 超时）。**iOS** 的 `StopSource::Timeout` 是无帧看门狗停扫，`result=ok`（`client/ios/src-tauri/src/scanner.rs:312-318`、`:475`、`:499`）。Android 上相机停止失败优先：`source` 仍是 `ui`/`lock`，`result=camera_error`。
- 写行规则分端：**Android** 锁路径仅当停止前扫描活动或待结算时写行（`is_active || stop_pending`），空锁不刷行；ui 路径每次 `scanStop` 调用都写一行，包括 UI cleanup 或启动失败后的兜底 stop——**写行不代表当时有会话**（未启动会话也会有一条），不加代码守卫。**iOS** 只有一个停止判定（`client/ios/src-tauri/src/scanner.rs:460` 的 `stop_with`，`:531` 的 `stop_silently`、`:487` 的 `stop_if_current` 共用同一判定；真正写行的是 `:475` 与 `:499` 两处，同一条件）：只有当真有会话被摘下时才写行，没有会话就静默（只抬 halt 屏障）；iOS 没有 `stop_pending` 状态，因此 iOS 的 `scan.stop` 写行即代表当时有会话。
- Android 的 `source=timeout` **仅 release 包可见**：debug 构建下 settle 超时会按设计 panic，调用点来不及写行。

### `scan.no_frames` / `scan.error`

- 5 秒无分析帧时，`scan.error kind=no_frames` 与 `scan.no_frames after_ms=5000` 成对出现。`start_failed` 当前两端都**无直接产生点**；Android 收到未知 kind 时按失败关闭回落成该值（Kotlin 只有 `no_frames` 一个调用点，门禁钉死）。
- iOS 不产生 `start_failed`（见上「两端事件集合不对称」）。

### `scan.stop_retry`

- 壳内停止超时后的有界延迟重试：`settled` 表示重试后停止成功，`abandoned` 表示重试次数用尽仍失败；`attempts` 是实际用掉的次数。**不是「一次会话最多一条」**：同一 epoch 在重试放弃后再次 `end()` 超时可再排一次；`scan.stop` 也可能 `ui` + `lock` 各一条，消费方按 `gen` 归并不按条数推断。
- 当前仅 Android 壳产生；iOS 壳没有这条重试路径，因此不出该行。

### `app.lifecycle`

- `state` 只记真正拿到深睡时钟、并已向平台 dispatch 的观测。无可用时钟时不记录 lifecycle 观测（Android 侧改为强制锁，证据由 `vault.lock source=background` 提供）。
- iOS 的 `source=` 是系统回调名（`willResignActive` / `willEnterForeground` / `didBecomeActive`），标为「iOS 附加字段」；Android 无此字段。

### `vault.lock`

- `manual`：手动锁，以及「解锁失败自锁」（仅当此前处于已解锁、失败后锁上时记录；对已锁保险库输错不记录）。
- `timeout`：后台停留超过硬锁阈值。`background`：深睡时钟不可用时的兜底强制锁；`ScreenLock` 原因归 `background`（iOS 如此映射，Android 同），两端都没有独立的 screen_lock 来源。
- `duress`：仅当该次尝试触发了擦除时记录，不依赖「此前是否解锁」——先被后台/硬锁锁上、再用 duress 短语尝试，同样会擦除并记录。窄口（台账）：解锁前保险库已是 `Uninitialized`（例如刚被擦除）时，普通错误密码也会命中擦除判定而被记为 duress。当前仅 Android 壳产生该取值。
- `soft`：软锁（仅启用生物识别时触发），不改变保险库锁定状态。

### `permission.change`

- 语义是 **changed or confirmed**：每次记录一次读回结果。系统弹窗可能未实际出现——已授权、已被拒（iOS 拒绝后不再弹）或系统版本低于 33（通知无运行时权限，`KeelPlatform.kt:921-923` 提前返回）时仍记录该次读回，这不是漏记。
- 产生路径分端：**Android** 仅在 `requestPermission` 入口记录，只读查询不记；**iOS** 当前 `get_permission` 与 `request_permission` 都记录（只读命令 `permission_get` 也走 `get_permission`，进设置页会各落一条）——**端差，待收敛**。
- `kind` 只记 `camera` 与 `notifications`。
- `status` 分端标注，不写「两端一致」：Android 四值白名单 `granted|denied|notDetermined|unknown`，其余一律折 `unknown`；iOS 不加映射层，契约六值原值直出（`granted|denied|notDetermined|restricted|limited|unknown`）。只影响日志字段，返回给 UI 的 `PermissionInfo.status` 两端都保持原值。
- **消费方规则**：读日志的工具不得假设「一条 `permission.change` 代表弹过窗」，也不得假设两端 `status` 取值集合相同；遇到白名单外的值一律折 `unknown`，并按失败关闭处理。端差不是缺陷，但消费方不得因此崩溃或写错。

## 诊断行（不是事件）

各端的实现诊断行不冒用事件名、不以八个事件名开头，不参与词表。Android 现有：`publish worker unavailable: …`、`scan error dropped: gate busy`、`biometric prompt timed out …`、`resume hard lock failed …`。

## 门禁

`client/android/scripts/check-android.sh` 的扫码静态块按「事件名 + 空格」断言上表八个事件名在 Android 壳源码（`scanner.rs`、`core.rs`、`platform/`）各至少有一个产生点：先剥注释，`scan.stop` 因此不会被 `scan.stop_retry` 顶替，注释里的讨论也不能冒充产生点。门禁**不断言字段取值**；删除、改名任一事件会让门禁变红。
