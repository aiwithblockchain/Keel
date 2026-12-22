# Phase 2 双机验收脚本（T1 准备稿）

T1 开工时从 `/tmp/keel-phase2/acceptance/` 拷入 `client/android/scripts/acceptance/`；证据默认落 `/tmp/keel-phase2/evidence`（不入库）。脚本用 adb + CDP 驱动真实 APK，不修改仓库。

## 前置

- Node >= 26（全局 `fetch` / `WebSocket`，无 npm 依赖）。
- `adb`、`python3`（仅用于 PNG 亮度分析，stdlib）。
- 已安装最新 staging-debug APK；设备已开 USB 调试 / 模拟器已启动。
- **账号与种子口径**：每台设备各有独立账号与种子，禁止跨设备复用；种子由 Android 线/设备操作员按设备安全保管，**不得写入仓库、脚本、日志、验收证据，也不得发主 PM**。脚本已移除默认固定助记词向量/共享 fallback，无任何默认种子。
- **默认模式（复用设备已有账号）**：不卸载、不清数据、不新建账号；设备已有 vault 时直接启动并复用。若设备已卸载/重装或 vault 未初始化，用该设备**自己已记录**的 12 词种子经 `KEEL_DEVICE_MNEMONIC` 由 APP 导入页恢复同一账号（无默认值）；无 vault 且未提供种子时经 APP 创建 UI 新建本设备账号（不共享其他设备种子）。`install` 为 `adb install -r` 保留现有数据；卸载仅显式 `./run.sh uninstall` 或 `KEEL_UNINSTALL=1 ./run.sh install`（或清单要求时 `fresh-install`）才执行。
- **全新账号模式（仅当主 PM 当次验收清单明确要求时）**：清单未明确要求时不得默认执行。明确要求「先卸载旧包 → 安装最新 staging-debug → APP 内新建账号」时，显式执行 `./run.sh fresh-install`（或 `KEEL_UNINSTALL=1 ./run.sh install` / `uninstall` + `install`），再以 `KEEL_CREATE_DEVICE_ACCOUNT=1 ./run.sh setup` 清库并经 APP「创建新账号」新建本设备独立账号（昵称按平台/设备类型+机型生成：真机如 `Android真机 SM-F711U1`，模拟器如 `Android模拟器 sdk_gphone64`（由 model `sdk_gphone64_arm64` 去掉 `_arm64` ABI 后缀，23 个 Unicode 标量）；App 昵称上限为 24 个 Unicode 标量，其他超长 emulator 机型由脚本生成 ≤24 标量清晰短名（不带省略号）并在 stdout 打印实际使用值；已有 vault 时该显式 flag 会清数据重建，禁止在默认复用场景设置）；脚本不落盘种子，可在创建预览页用 `KEEL_SEED_RECORD_WAIT_MS` 暂停，由操作员从设备屏幕记录本设备种子到受控台账。当前 Disappearing/C 类集中验收按主 PM 明确要求仍执行「先全部卸载→新装→APP 内新建」，例如：
  ```bash
  ./run.sh fresh-install
  KEEL_CREATE_DEVICE_ACCOUNT=1 KEEL_SEED_RECORD_WAIT_MS=60000 ./run.sh setup
  ```
- **口令**：`KEEL_TEST_PASSWORD`（以及 `KEEL_TEST_NEW_PASSWORD` / `KEEL_TEST_DURESS` / `KEEL_TEST_PASSWORD_ALT`）**没有默认值**，只由操作员经环境变量或 APP UI 注入，不落文件、不 echo/不进日志/证据/脚本字面量；助记词/口令不打印、不进日志/证据/仓库。`00-setup`/`ensureHome` 默认复用已有 vault；显式 `KEEL_CLEAR=1` 或 `KEEL_CREATE_DEVICE_ACCOUNT=1` 才清数据；无 vault 时按 `KEEL_DEVICE_MNEMONIC` 经导入 UI 恢复，否则经创建 UI 新建本设备账号。`14`/导入导出测试只用当次 APP 创建预览在内存中的短语或该设备 env 种子，不存在共享固定种子。

默认参数（均可用环境变量覆盖）：

| 变量 | 默认 |
|---|---|
| `KEEL_SERIAL` | `adb devices` 中**恰好一台在线设备**（真机或模拟器）时用它；**多于一台（含真机+模拟器同时在线）直接报错退出**，必须显式设置 `KEEL_SERIAL`，绝不默认选物理机；一台在线设备都没有时用 `emulator-5554`（随后 doctor 报未连接）。显式设置时最高优先级 |
| `KEEL_APK` | `client/android/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk` |
| `KEEL_PACKAGE` | `com.huaxia.keel` |
| `KEEL_DEBUG_CLOCK_CMD` | `debug_advance_clock` |
| `KEEL_CDP_PORT` | 串号以 `emulator-` 开头为 `9335`，其余（含自动选中的真机）为 `9336` |
| `KEEL_EVIDENCE_ROOT` | `/tmp/keel-phase2/evidence` |
| `KEEL_RUN_ID` | 每次 `run.sh` 调用生成一个时间戳（`YYYYMMDD-HHMMSS`）；证据写入其子目录，避免跨轮混文件 |
| `KEEL_TEST_PASSWORD` | **必填，无默认值**；由操作员经环境变量/APP UI 注入（口令不落文件，不 echo/不进日志/证据） |
| `KEEL_TEST_NEW_PASSWORD` / `KEEL_TEST_DURESS` / `KEEL_TEST_PASSWORD_ALT` | 场景 17/15/23 使用，**必填或可选派生项，均无默认固定字面量**，由操作员注入或内存随机生成 |
| `KEEL_DEVICE_MNEMONIC` | **无默认值**；仅恢复本设备已有账号时传入该设备已记录的 12 词种子（内存传入；禁止跨设备共享、不得进仓库/日志/证据）。已有可用 vault 时默认不读取、不清空 |
| `KEEL_CREATE_DEVICE_ACCOUNT=1` | **默认未设置**；仅当清单明确要求新账号时显式设置：`00-setup` 会清库（含已有 vault）并经 APP UI 新建本设备账号；14/15/23 走 UI 新建（无共享种子）。与 `KEEL_DEVICE_MNEMONIC` 互斥 |
| `KEEL_UNINSTALL=1` | 默认未设置；仅显式设置时 `run.sh install` 先卸载旧包再安装（`fresh-install`/`uninstall` 子命令另行显式） |
| `KEEL_SEED_RECORD_WAIT_MS` | `0`；可选，新建创建预览页暂停毫秒供操作员从设备屏幕记录种子（脚本不打印/不保存） |
| `KEEL_CLEAR=1` / `KEEL_ALLOW_CLEAR=1` | 未设置；显式清库（销毁 vault，仅可丢弃测试数据或清单允许时；独立场景 14/15/22/23 用 `KEEL_ALLOW_CLEAR`） |
| 助记词向量 | **无默认向量、无共享 fallback**；每设备经 env 恢复自己的种子或显式 UI 新建；导入页测试仅在内存中临时使用当次 APP 预览短语 |

真机优先，模拟器补充。**默认复用模式**（不卸载、不清数据、不新建账号；每台设备仍只使用自己的账号/种子）：

```bash
# 已有 vault：直接安装覆盖保留数据并运行
./run.sh install
./run.sh doctor
./run.sh all
# 已卸载/重装、vault 未初始化：由操作员注入该设备已记录种子，经 APP 导入页恢复同一账号
KEEL_DEVICE_MNEMONIC="<this device's recorded seed>" ./run.sh setup
```

**全新账号模式**（仅清单明确要求「卸载旧包→装最新 staging-debug→APP 内新建」时；例如本次 Disappearing/C 类集中验收要求全部卸载新建）：

```bash
# 每台设备独立执行：卸载旧包（销毁旧 vault/账号数据）→ 装最新 staging-debug
./run.sh fresh-install
./run.sh doctor
# 经 APP 创建 UI 新建本设备独立账号；操作员按需暂停并从设备屏幕记录新种子
KEEL_CREATE_DEVICE_ACCOUNT=1 KEEL_SEED_RECORD_WAIT_MS=60000 ./run.sh setup
./run.sh all
```

`./run.sh uninstall`、`KEEL_UNINSTALL=1 ./run.sh install` 与 `./run.sh fresh-install` 都是显式动作，不会在默认流程中执行。默认流程（未显式指定 serial 时，只接受恰好一台在线设备；多台同时在线会报错并要求显式 `KEEL_SERIAL`）：

```bash
./run.sh doctor
./run.sh install
./run.sh all
```

显式指定 API 34 真机：

```bash
export KEEL_SERIAL=R3CRB0JSJPZ
export KEEL_CDP_PORT=9336
./run.sh doctor
./run.sh install
./run.sh all
```

显式指定 API 36 模拟器：

```bash
export KEEL_SERIAL=emulator-5554
export KEEL_CDP_PORT=9335
./run.sh doctor
./run.sh install
./run.sh all
```

单场景：

```bash
./run.sh 01
./run.sh 04-hard-lock-1h
./run.sh setup
```

06 重建后返回（两种触发；锁屏 stay 恒执行，Home 默认断言 exit）：

```bash
# always_finish_activities 触发（默认）
KEEL_RECREATE_MODE=always_finish KEEL_EXPECT_BACK=exit ./run.sh 06
# font_scale 触发
KEEL_RECREATE_MODE=font_scale KEEL_EXPECT_BACK=exit ./run.sh 06
# 只记录 Home BACK，不判失败
KEEL_EXPECT_BACK=record ./run.sh 06
```

> 实测（2026-12-08）：`always_finish_activities` 在 SM-F711U1（API 34）与 emulator-5554（API 36）上都不产生新的 CDP target，`recreate.json.recreated=false`，该模式只覆盖同 Activity 的返回路径。重建后的返回证据以 `font_scale` 为准（两机均 `recreated=true`）。

09 旧 API 键盘（默认仅 API 34）：

```bash
KEEL_SERIAL=R3CRB0JSJPZ ./run.sh 09
# API 36 上强制运行
KEEL_IME_FORCE=1 ./run.sh 09
```

10 WebView 版本守卫（CDP UA 模拟，两阶段；阈值 108，与 `index.html`/`vite.config.ts` 同步）：

```bash
./run.sh 10
```

任何合格设备（WebView ≥108）都跑两阶段：先校验设备基线（`dumpsys webviewupdate` 版本或 UA Chrome 主版本必须 ≥108，低于阈值直接失败，不进入阶段 B）；阶段 A 用 CDP 把 `navigator.userAgent` 覆盖为 `Chrome/58` 后 reload，断言 `#keel-webview-guard-title` 出现、文案含 WebView + 更新/update、`#app` 为空；阶段 B 恢复原 UA 后 reload，断言 `navigator.userAgent` 不含 `Chrome/58`、守卫标题不存在，且 UI 回到锁屏/Home（单独跑时用 `ensureHome` 兜底）。`webview.json`/`summary.uaSimulation` 记录两阶段 UA before/after、覆盖方式（Network / Emulation / Page.addScriptToEvaluateOnNewDocument）与结果；设备实际 WebView 版本与原始 UA 仅作对照证据，不参与阶段分支判定。三种覆盖方式都不可用、或 CDP 返回协议错误时明确失败并报“UA override unavailable”，不回退正常分支、不产生假绿。

release 断言（T1 的 debug 命令不得进入 release）：

```bash
KEEL_RELEASE_APK=/path/app-universal-release.apk ./run.sh release-check
```

## 场景与目标

| # | 场景 | 主要断言 | 归属 |
|---|---|---|---|
| 00 | 准备 | vault unlocked、Home 可见、无软锁 | 全部 |
| 01 | 冷启动锁 | force-stop → 启动 → LockScreen、`vault_status=locked` | T1 回归 |
| 02 | 软锁 gate 关 | 后台 + `advance(130000)` → 前台仍 Home、unlocked、无事件 | T1/T5 |
| 03 | 软锁 gate 开 | 默认 **SKIP**；`KEEL_SOFT_GATE=1` 后断言 soft 屏、unlocked、一条 `soft-locked` | B1 后 |
| 04 | 1h 硬锁 | 后台 + `advance(3600001)` → LockScreen、locked、一条 `app-locked{timeout}` | T1 回归 |
| 05 | FLAG_SECURE 时序 | 恢复瞬间 `dumpsys window` 有 FLAG_SECURE；`KEEL_STRICT_SECURE=1` 时要求截图黑屏；解锁后清除 | **T3** |
| 06 | 重建后返回 | `always_finish_activities` 或 `font_scale` 重建后：① `vault_lock` 进 LockScreen → BACK **必须 stay**（硬断言）；② 解锁回 Home → BACK 按 `KEEL_EXPECT_BACK`（默认 exit）断言 | T7 / T9 |
| 07 | 事件丢失自愈 | 正常路径有事件；锁定 + reload 后无事件，UI 仍从 coreInit/status 显示锁屏 | **T6** |
| 08 | 息屏计时 | 息屏 130s → 亮屏 Home；息屏 >1h → 亮屏 LockScreen + `app-locked{timeout}` | T1 回归 |
| 09 | 旧 API 键盘 | API 34 聚焦锁屏输入框 → IME 显示、输入框不被遮挡、记录布局收缩值 | T9 |
| 10 | WebView 版本守卫 | CDP UA 模拟两阶段：Chrome/58 → 守卫页；恢复 UA → 正常 UI；覆盖失败即失败 | WebView 守卫 |
| 11 | 生物识别启用/解锁/取消 | 强生物识别已注册：enable → 锁 → 指纹解锁 → 再次锁定后取消 = `BIOMETRIC_CANCELLED`，取消后仍 locked | B1 |
| 12 | 生物识别软锁 | 已启用生物识别：后台 + `advance(130000)` → soft 屏含生物按钮，指纹解锁回 Home | B1 |
| 13 | 生物识别清理 | `change_password`/`disable` 后 `biometricEnabled=false` 且 `vault_unlock_biometric`=`BIOMETRIC_UNAVAILABLE`；`KEEL_BIOMETRIC_INVALIDATE=1` 额外验 `BIOMETRIC_KEY_INVALIDATED` + `bio-invalidated` | B1 |
| 14 | 引导跨后台 | 未初始化态：import 页持 FLAG_SECURE 且后台往返后明文仍在；create 预览复制后后台 ≥30s 返回，同一组词可继续完成创建（仅显式 `KEEL_CREATE_DEVICE_ACCOUNT=1` 且未设 `KEEL_DEVICE_MNEMONIC`，不覆盖已记录账号种子） | 引导跨后台 |
| 15 | duress 擦除 | 经 APP UI 恢复本设备记录种子（`KEEL_DEVICE_MNEMONIC`）或显式 `KEEL_CREATE_DEVICE_ACCOUNT=1` 新建当次设备专属 vault（无固定向量）并确认引导页 FLAG_SECURE；启用 duress 后锁定，duress 口令解锁按设计失败（`AUTH_FAILED`）、keystore 消失、`vault_status=uninitialized`、主密码失效、`biometricEnabled=false`；同进程回引导页后仍持 FLAG_SECURE；经 APP UI 用同一记录种子（或显式新建）重建后引导完成、FLAG_SECURE 释放、Home 可进；logcat 不含口令/助记词原文 | duress |
| 16 | 导出命令 | 无活跃 preview 时两导出命令 `FORBIDDEN`；`vault_secret_preview_begin` 成功且 `dumpsys window` Keel 窗口含 `SECURE`，`screencap` 为黑屏/被拒；后台/最近任务/回前台后 flag 保持；解锁态与锁定态、正确密码：mnemonic 返回 12 词且两次调用一致，wallet key 为 64 位小写 hex 且两次调用一致；锁定态导出成功且 vault 仍为 locked；错误密码两命令均 `AUTH_FAILED` 且错误体不含导出内容；显式 `vault_secret_preview_end` 无其他原因时清 flag，锁库清 preview 但 `locked_secure` 保持 flag，解锁后清 flag；logcat 不含口令、任一助记词、私钥原文；证据不落助记词/私钥及其哈希；结束保持 unlocked 并在 Home | 导出 |
| 18 | HTTPS 验证器探针 | 重启进程后 `network_enable` 10s 内 settle；`request_list` 必须返回成功或 `AUTH_FAILED`（NETWORK/挂起即失败）；https 走平台验证器（rustls-platform-verifier），logcat 无 `Expect rustls-platform-verifier to be initialized` 与 `rustls-platform-verifier-0.7.1/src/android.rs:90`；已登录时另验 WSS（tungstenite/webpki-roots，不经平台验证器）在 25s 内出现 `keel-messaging: auth_ok`；未登录（AUTH_FAILED）时 WS 步骤记为 skipped | TLS 初始化 / WSS |

18 号探针验收口径：

- Keel 主窗口持 `FLAG_SECURE`（WindowManager flags `fl=81812100`），`adb shell screencap` 拍到的应用区域必然黑屏；这是安全保护，不是渲染失败。
- 判断界面状态用 `adb shell uiautomator dump` 读界面树（或直接看设备屏幕），不要依赖截图。
- 确需保留截图时，在证据里注明「FLAG_SECURE 导致应用区域不可截」。
- 冷启动后 logcat 没有 TLS panic 属正常：panic 只在该进程首次构造 HTTPS/WSS 客户端（点登录、发请求）时触发；探针会主动发起请求覆盖该路径。

UI 选择器约定：Home 就绪统一按 `.chats, .home-placeholder` 判定（真实 Home 是 `.chats`，旧占位页仅作兼容）；Home 头部三个 ghost 按钮顺序为「新会话 / 立即锁定 / 设置」，脚本用 `.chats-head button:nth-of-type(2|3)` 定位锁定与设置。

B1 用例前置：设备已注册强生物识别。模拟器用 `adb emu finger touch 1` 驱动；真机需 `KEEL_BIOMETRIC_MANUAL=1`，按提示触摸指纹传感器（脚本等待 30s）。未注册、需人工触摸而无人操作或无法稳定触发 lockout 时如实 `skipped`，不伪造通过；B1 的 11/12/13 若 `skipped` 按失败计（`exit 1`），其他场景的 skip 仍不影响退出码。`KEEL_BIOMETRIC_INVALIDATE=1` 的增删指纹步骤需人工完成。

14 需要**未初始化**的 vault，因此不在 `run.sh all` 的既有序列里（`00-setup` 会先建库）。脚本会先经 APP 创建预览取一组本设备内存短语用于导入页检查，不创建 vault，随后走创建流程完成新账号；因会生成新种子，必须显式设置 `KEEL_CREATE_DEVICE_ACCOUNT=1` 且不得设置 `KEEL_DEVICE_MNEMONIC`（避免覆盖该设备已记录账号）。单独运行：

```bash
# 已有 vault 时先按清单确认是否允许清库（破坏性）
KEEL_CREATE_DEVICE_ACCOUNT=1 ./run.sh 14
# 若设备上已有 vault，可显式清库（会销毁测试库）：
KEEL_ALLOW_CLEAR=1 KEEL_CREATE_DEVICE_ACCOUNT=1 ./run.sh 14
```

脚本默认把系统息屏超时临时调到 10 分钟并在退出时恢复，保证 32s 后台期间屏幕不会熄灭；`KEEL_BACKGROUND_MS` 可覆盖后台时长；`KEEL_SEED_RECORD_WAIT_MS` 可在创建词页暂停供操作员记录设备屏幕种子（脚本不打印/不落盘）。

15 duress 擦除同样需要（或会销毁）测试库，因此也是 standalone，不进 `run.sh all`。只有 `KEEL_ALLOW_CLEAR=1` 时脚本才先 `pm clear com.huaxia.keel`；duress 口令必须由 `KEEL_TEST_DURESS` 注入（无默认值，≥8 位且必须不同于主密码）。默认复用模式用该设备已记录的种子恢复并重建同一账号；仅清单明确要求新建账号时才用 `KEEL_CREATE_DEVICE_ACCOUNT=1`：

```bash
# 复用：恢复本设备记录种子并重建同一账号
KEEL_SERIAL=R3CRB0JSJPZ KEEL_ALLOW_CLEAR=1 \
  KEEL_DEVICE_MNEMONIC="<this device's recorded seed>" ./run.sh 15
# 明确要求新建账号时：
KEEL_SERIAL=R3CRB0JSJPZ KEEL_ALLOW_CLEAR=1 KEEL_CREATE_DEVICE_ACCOUNT=1 ./run.sh 15
```

脚本通过 APP 引导页（`KEEL_DEVICE_MNEMONIC` 导入恢复，或显式 `KEEL_CREATE_DEVICE_ACCOUNT=1` 创建预览随机助记词→确认 3 词）并用注入的 `KEEL_TEST_PASSWORD` 与设备昵称建立本设备 vault；duress 暂无产品 UI，直接经 Tauri 命令 `vault_enable_duress` 开启。duress 解锁走真实锁屏输入，并通过 Tauri 回调记录断言 `AUTH_FAILED`。结尾再经 APP 引导页用同一记录种子（或显式新建）重建 vault、验证主密码可解锁并停 Home，设备保持可用；退出时恢复 `screen_off_timeout`。助记词只保留在内存中用于 logcat 泄漏检查，不落盘、不打印、不进证据。

16 导出命令同样是 standalone，不进 `run.sh all`。它要求设备上已有本设备独立 vault（`00-setup`/15/23 留下；卸载重装后用该设备 `KEEL_DEVICE_MNEMONIC` 经 `./run.sh setup` 恢复），**不建库、不改密、不清库**，结束时保持 unlocked 并停 Home。锁定态语义以共享内核代码为准：`export_mnemonic`/`export_wallet_key` 用调用方密码自行派生并校验，不读取会话 unlocked 状态，所以锁定态正确密码导出成功、vault 保持 locked。证据只落词数、格式、错误码与耗时，不落助记词/私钥原文，也不落其哈希；导出结果只在内存中比较两次一致。logcat 检查对全缓冲区断言口令、完整助记词与私钥；助记词的逐词检查限定在应用进程，因为系统日志会自然出现普通英文词：

```bash
KEEL_SERIAL=R3CRB0JSJPZ ./run.sh 16
```

每个场景写入（`<run-id>` 由 `KEEL_RUN_ID` 固定，本轮所有证据都在同一子目录；**脚本从不删除旧证据**，新轮次只会写新目录）：

```
<KEEL_EVIDENCE_ROOT>/<run-id>/<YYYYMMDD>-<serial>-<scenario>/
  summary.json        # 步骤、期望、实际、pass/fail、错误栈、console 摘要、截图清单
  logcat.txt          # 失败/成功都落盘
  console.json        # CDP 捕获的 WebView console 记录（有则写）
  notes.json          # connectApp/freshProcess 等回退提示（有则写）
  status.json / ui.json / events.json / *.png / dumpsys-*.txt
```

失败时 `summary.ok=false`，脚本退出码非 0，并打印第一个失败断言。证据写入失败时打印的 JSON 也是 `ok:false`（附带 `evidenceWriteError`），不会出现“写盘失败但显示 ok:true”。

## 关键实现说明

- CDP：`adb forward tcp:<port> localabstract:webview_devtools_remote_<pid>`，Node 全局 `WebSocket` 连接 `/json/list` 的 page target。
- 命令调用：`window.__TAURI_INTERNALS__.invoke(...)`。debug 时钟命令参数为 `{ ms }`。
- 事件捕获：用 `window.__TAURI_INTERNALS__.transformCallback` + `plugin:event|listen`（`core:default` 已包含 `core:event:default`）。若内部 API 变更，`listenEvents` 返回 `{ok:false}`，场景会直接失败并提示，不会静默跳过。
- console 捕获：每个 CDP 连接先 `Runtime.discardConsoleEntries` 再 `Runtime.enable`，把 `Runtime.consoleAPICalled` 的 `warning`/`error` 写入 `console.json` 并计入失败判定（logcat 看不到 WebView console）；先 discard 是为了不让 Chromium 重放旧轮/旧页的 console 记录造成误判。`log`/`info` 仅作证据。01 冷启动另加事件监听，断言不产生 `app-locked`/`soft-locked`（锁屏来自 coreInit/status，而非事件）。
- 截图：`adb exec-out screencap`。先解析真实 display id（`dumpsys SurfaceFlinger --display-id`，优先 `HWC display 0`）传给 `-d`；折叠屏上 `-d 0` 会返回 0 字节，解析失败或该 id 被拒时回退无 `-d` 的 `screencap -p` 并裁掉 PNG 签名前的警告。`png_luma.py` 用 Python stdlib 解码 PNG，输出 `meanLuma/blackRatio`。每次截图结果按 `{path,error}` 逐条记录在 `summary.screenshots`，不再用单槽全局串味。
- 超时：`waitForPage(timeoutMs)` 以调用方传入值为准，不再内部截断到 60s（01/07 的 120s/90s 因此生效）。
- 证据目录：`<KEEL_EVIDENCE_ROOT>/<KEEL_RUN_ID>/...`，每轮独立；旧证据不删。
- 时钟偏移：**后台采样之后、前台采样之前** 调 `debug_advance_clock`。两次采样都加同样偏移时 elapsed 不变。
- `freshProcess()` 每个场景先 force-stop，既保证冷启动语义，也清掉进程内 debug 偏移（不持久化）。
- 返回链路：Android 壳用**常启用**的 `OnBackPressedCallback`（`super.onCreate` 后注册，是最新启用者）统一调度；`handleOnBackPressed` 先看 `consumeBackWhileBooting`，再在 300ms 内调用 `window.__keelBack()`（`backRouter.tryDispatch()`）决定是否消费；未消费走 `canGoBack ? goBack : finishAffinity()`，JS 无响应也不会让 BACK 失效。Tauri `onBackButtonPress` 不再收到事件（保留监听仅作兼容）。

## API 34 / API 36 差异

- **09 旧键盘**：默认只在 API 34 运行；API 36 需 `KEEL_IME_FORCE=1`。API 34 真机 SM-F711U1 可能要求先解锁系统 keyguard；`settings put` 一般可用。
- **06 重建**：`settings put global always_finish_activities` 在部分真机/企业策略下不可写，脚本会记为 skipped 而非失败。`font_scale` 仍会触发 Activity 重建；用 `KEEL_EXPECT_FONT_SCALE_RECREATE=1`（默认）断言。
- **05 FLAG_SECURE**：不同 OEM 对 secure window 的 screencap 处理不同（黑屏/纯黑/系统占位）。默认只硬断言 `dumpsys` flag，黑屏用 `KEEL_STRICT_SECURE=1` 才硬断言。
- **08 息屏**：模拟器无安全 keyguard；真机亮屏后可能需要 `wm dismiss-keyguard` / 手动滑锁。脚本已尝试两者。

## 已知坑

1. `am kill --user 0` 只杀后台缓存进程，回到前台可能复用进程；测冷启动用 `am force-stop`（保留磁盘 vault，清进程状态）。
2. `am force-stop` 后任务可能被系统保留；脚本只断言进程消失，不依赖任务记录。
3. `input keyevent` 只有窗口获得焦点后才可靠；脚本在启动后等待 `topResumedActivity` 再发按键。09 用 CDP `Input.dispatchMouseEvent` 聚焦输入框。
4. `font_scale` 会触发 Activity 重建；重建期间旧 CDP target 失效，脚本等待新 target 并重新连接。
5. 后台 WebView 计时器会被节流，但 `Runtime.evaluate` / IPC 仍可用；若 `advanceClock` 在后台失败，脚本会明确报错。
6. `pm clear` 会销毁 vault；只有 `KEEL_CLEAR=1`（14/15/22/23 用 `KEEL_ALLOW_CLEAR=1`）才执行，默认复用模式不清理/不卸载/不新建账号。
7. 05 的 secure 截图可能全黑导致 `png_luma.py` 也全 0；这是预期，不要据此判断解码失败。
8. 03 需已启用生物识别且 `KEEL_SOFT_GATE=1`；B1 后 gate 按真实能力计算，12 覆盖软锁主路径。
9. 07 的“事件丢失”是锁定 + WebView reload 的模拟，不是真的丢弃 IPC；真正的补偿逻辑由 T6 验收。
10. 事件捕获依赖 Tauri 内部 API；若升级 Tauri 后 `transformCallback` 变化，需要更新 `listenEvents`，或退化为 UI 状态断言（当前脚本选择显式失败而不是静默退化）。
11. 证据目录每轮独立（`KEEL_RUN_ID` 子目录），不会再有旧 PNG 残留；但也不会清理历史，磁盘需要时由人工归档。
12. WebView `console.warn`/`error` 现在会使场景失败；若出现误报，先看 `console.json` 的 `url`/`line` 定位来源，不要直接关掉捕获。
13. **adb 设备绑定必须显式**：任何 ad-hoc 诊断命令（diag 脚本、手工 `adb shell`、抓会话状态等）都必须写 `adb -s <serial>` 或先确定 `KEEL_SERIAL` 再统一引用；`adb devices` 里多于一台在线设备时禁止默认取第一台，必须报错退出并要求显式指定 serial。一台设备都不能假设（2026-12-12：B 模拟器诊断未带 `-s emulator-5554`，读到了同时在线的 A 真机，误判为身份映射异常）。`lib.mjs` 的 `detectSerial()` 与 `run.sh` 的 `detect_serial()` 已按此规则实现：未显式指定 serial 且在线设备多于一台（含真机+模拟器混挂）即报错退出，不再默认选物理机。

## 缺口

- 未自动构建 APK；`run.sh install` 只安装现成产物。
- B1 已覆盖 11/12/13；lockout、永久 lockout 与指纹增删后的 KEY_INVALIDATED 需人工触摸/改指纹，未完成时 11/12/13 记为失败（skip 不再视为通过）。推送仍未覆盖；duress 由 standalone 的 15 覆盖。
- 06 的 Home BACK 默认断言 `exit`：SPA 无 `pushState`，Home 只有一条历史，原生 fallback 走 `canGoBack=false → finishAffinity`；锁屏 BACK 恒断言 `stay`。`KEEL_EXPECT_BACK=record` 可退化为只记录。
- 09 的“单次收缩”只在 `KEEL_IME_EXPECT_SINGLE_SHRINK=1` 时断言；具体阈值需在真机上按视觉基线校准。
