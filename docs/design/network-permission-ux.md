# 网络不可用与联网引导 UX 设计（问题 11 / fix4）

状态：定稿候选（2026-12-13 v4，grace；评审对象 bob；实现口径经主 PM 与 clark 确认）
范围：共享 UI（`packages/ui`，Lily 实施）+ iOS 壳（权限快照与命令转发，本会话实施）；内核只读探针（本会话实施，clark 审）。
关联：问题 12（账号页地址解耦、保留 NETWORK 码）、问题 13（token↔vault 身份校验）、Q1 发送队列。

> **2026-12-22 权限重设计覆盖（用户口述定稿，最终生效口径 · Q13）**：本文中 iOS 引导期一次性说明卡（`OnboardingNetworkPrompt` / `network.onboarding.*`）与基于 `cellularData` / `CTCellularData` 的判定方案**已废止**。最终口径：引导期（创建/导入身份）全程不弹任何权限提示、不做权限检查、不读权限，输入法触发的系统网络请求不处理；成功后默认进入空聊天列表；首次进入聊天列表做一次统一检查（**无任何自定义权限列表页、无自绘通知说明页**）：第一次 `GET /v1/health` 成功或失败均直接进入 `notify`（仅通知未询问且可请求时经 D31 门控直接弹系统通知权限授权弹窗，能力缺失回退平台通知请求；已允许/已拒绝/受限/不可请求静默跳过并写 D31 处理态；30 s deadline/超时重读/迟到忽略）→ `notifyResolved` 后按先前 `probe1` 结果分叉：成功 → 结束（写 `completed`）；失败 → 第二次 `GET /v1/health`（全新 5 s）→ 成功 → 结束（写 `completed`）；仍失败 → 「开启网络访问」界面（前往设置/重试/稍后；前往设置返回 true 后下次 active 静默复检一次成功结束/失败留页；重试→全屏 probe2；稍后→结束写 `completed`）。麦克风/相机/相册只在真正使用时弹系统授权或使用系统照片选择器（相册不占权限中心行、不请求整库权限）。**权限中心最终口径**：删除相册行；iOS 新消息通知 → 网络（无状态「前往设置 / Open Settings」纯跳转 `openAppSettings("app")`）→ 录音与麦克风 → 相机 → Face ID，Android 无 Face ID；所有权限行统一二态「已开启 / 未开启」（Face ID 二态 + 保留「管理」）；点击未开启按内部状态走 D31 门控/回退、系统授权或系统设置。详见 [`permission-redesign-ui-20261222.md`](permission-redesign-ui-20261222.md)、[`permission-redesign-20261222.md`](permission-redesign-20261222.md)（sha `705cf902320767d070c3593a7efdf48a0c11859db8c5029738b2573fea79d42d`）与高保真 [`permissions-hifi-20261220.html`](permissions-hifi-20261220.html) 第 0 节。本文 §14 与 §15 中与引导期说明卡/cellularData 相关的条款保留为历史留档；最终实现与评审以新设计为准。

> **2026-12-24 运行期修复（iOS 真机频繁弹「无法连接网络」）**：① 内核 `network_probe` 整请求 deadline 5 s → 10 s（共享 UI `PROBE_DEADLINE_MS` 同步 10 s），避免蜂窝冷握手 3–5 s 时误判不可达；② 自动弹框持久频控改为每安装最多一次：探针可达与 `markNetworkReady()` 均不再清除 `keel.networkAutoPrompt.v1`，用户显式「重试」仍可再弹；③ iOS 回前台在发出 `keel:app-active` 前重置缓存消息服务的空闲 HTTP 连接池（`HttpTransport::reset_connections`），避免复用后台期间失效连接导致首批请求 15 s 读超时。其余条款不变。

> **历史口径（已废止）· 2026-12-22 覆盖说明（Bug 1 · 旧 2026-12-09「引导期零网络」口径收窄；已被上一条重设计取代）**：本文 2026-12-13 版中「引导期一律不触发探针/零网络」的绝对口径已被收窄：**禁止冷启动静默请求不变**；iOS 允许在引导流程中经用户明确动作后先展示一次性应用内说明，再仅发固定 `GET /v1/health` 探针以触发系统无线数据弹窗（无 body/无鉴权/无敏感参数、不开启 `network_enable`、不登录、不建 WS、不注册 push；复用既有 `networkProbe`/`network_probe`，无壳/内核改动）；仅当接受条款后**首次**选择创建/导入且系统无线数据权限尚未作答（`cellularData=unknown`）时显示一次性「开启网络访问」说明卡；系统权限已作答（已授权/已拒绝）不显示自家提示，直接进入本地创建/导入。点「继续」仅调用一次既有探针以拉起系统无线数据弹窗，**无论结果如何（允许/拒绝/未作答/不可达/超时）都不再显示「无法连接网络」中性失败层、不再重复提醒，直接继续本地创建/导入**；点「稍后」不探针直接本地流程；正式登录/聊天需要网络时由既有解锁后 `networkPermission` 中性层处理；Android 引导期仍零网络、不显示 iOS 文案；权限中心/Face ID/其余按需请求口径不变。详见 §14（含 14.2 单说明卡设计评审）。各旧条款保留原文并标注为历史口径；已被 2026-12-22 权限重设计取代，当前以新重设计文档为准；本节与 §14 仅作历史留档。

## 0. 背景与结论

- A1 真机事件：iOS 上 `com.huaxia.keel` 的 per-app「无线数据」被系统拦截，请求在 DNS 阶段失败（`NEPathEvent Wi-Fi Blocked … by PID` + `Query suppressed (blocked by policy)`）。表现是自动登录失败、地址空白、发送报 “Couldn't send”。
- iOS **无法可靠区分**「per-app 无线数据被拒」与「无网络」：两者在请求层都表现为 connect/DNS 失败，均映射 `NETWORK`。文案与流程都不得声称能区分。
- 方案分两层：
  1. **判定**：iOS 用公共 API `CTCellularData.restrictedState` 作为「权限受限」的内部信号（只用于提示形态与复检时机，不进入「权限」文案）；其余情况 fail-closed 按普通断网处理。
  2. **呈现**：双端使用**同一自有弹框组件的中性形态**——标题/正文「无法连接网络」，覆盖两种可能，不断言原因，底部引导到系统设置。

## 1. 目标与非目标

目标：

- 用户能看懂「为什么连不上」，并一步到达正确的系统设置页。
- 首次联网由真实请求触发 iOS 系统授权弹窗；App 不伪造、不重复触发系统弹窗。
- 网络恢复后自动继续登录与发送，排队消息按原序续发，不丢、不重复。
- 探针只做旁路诊断，**不阻断、不推迟、不以 false 结果否决** bootstrap 的登录。

非目标：

- 不在 iOS 上二次触发系统授权弹窗（系统不允许）。
- 不声称能区分「权限被拒」与「无网络」；用户可见文案不出现「权限」字样。
- 不新增错误码、不改内核业务错误语义（`NETWORK`、`AUTH_FAILED`、服务端错误码保持现状）。
- 本链路（解锁后网络权限状态机/中性弹框）在引导期不触发。**历史口径（已被 2026-12-22 权限重设计取代）**：旧「2026-12-22 生效」的 iOS 引导期一次性 `GET /v1/health` 探针例外已废止；现行口径为引导期（创建/导入）双端全程零权限提示、零权限检查、零网络探针，统一检查在创建/导入成功首次进入空聊天列表后执行（见顶部覆盖说明）。更早历史口径（2026-12-09）：引导期一律零网络、零权限。

## 2. 判定信号（内部使用，不进入文案）

### 2.1 请求层信号

`keel-session` 传输层把 connect/DNS/超时等失败统一映射为 `ErrorCode::NETWORK`；请求层不区分权限与断网。

### 2.2 iOS 信号（读快照）

- 复用 iOS 壳既有 `permissions.rs` 的 `get_permission("cellularData")`：返回 `CoreTelephony.CTCellularData.restrictedState` 的真实值（`restricted` / `notRestricted` / `unknown`）。Settings 权限行顺带显示真实值。
- **不新增专用命令、不订阅变化、不推送事件**：状态机只在三个时刻读快照——① vault 解锁后、首笔联网需求前；② 用户点「重试」前；③ 从系统设置回前台时。
- 局限（写进代码注释）：该 API 只对蜂窝数据路径有意义；Wi-Fi-only / 无 SIM 设备参考价值低，可能恒为 `unknown`。
- `restricted` 只作为内部提示形态与复检门的依据；**不产生任何用户可见的「权限」文案**。

### 2.3 Android 信号

- 无正向信号（`ConnectivityManager` 只能判「有无默认网络」；厂商 per-app 数据/后台网络限制不可可靠查询）。
- Android 与 iOS 使用**同一自有弹框组件与同一中性文案**；无「权限」字样，无额外错误码，不新增权限状态命令。

### 2.4 判定与呈现矩阵

| 平台 | 有默认网络 | 正向信号 | 请求结果 | 判定 | 呈现 |
|---|---|---|---|---|---|
| iOS | 有 | `restricted` | 失败 | 受限（内部） | 中性弹框 |
| iOS | 有 | `notRestricted`/`unknown` | 失败 | 普通断网 | 中性弹框 |
| iOS | 无 | 任意 | 失败 | 无网络 | 中性弹框 |
| iOS | Wi-Fi-only/无 SIM | `unknown` | 失败 | 普通断网 | 中性弹框 |
| Android | 有 | — | 失败 | 普通断网 | 中性弹框 |
| Android | 无 | — | 失败 | 无网络 | 中性弹框 |

原则（写死）：

- **双端只出「无法连接网络」中性弹框**（同一组件）；按钮主「前往设置」、次「重试」、弱「稍后」。
- **无「权限」字样；不新增权限专用错误码（不进任何契约）；不新增权限相关的队列暂停原因**。
- **三个触发点（定死）**：
  1. vault 解锁后、首笔需要网络的操作前（登录/bootstrap）——唯一自动弹出提示的触发点；
  2. 用户在自有弹框或本地错误提示上主动点「重试」；
  3. 从系统设置回前台时，仅当上次状态为 `restricted`/`blocked` 才复检一次（静默，不主动弹框）。
- 引导期不触发本链路；聊天内每次发送失败不自动弹。**历史口径（已被 2026-12-22 权限重设计取代）**：旧 iOS 引导期一次性 `GET /v1/health` 探针例外（§14）已废止；现行引导期全程零权限提示/零检查/零网络探针，统一检查在创建/导入成功首次进入空聊天列表后执行。更早历史口径（2026-12-09）：引导期一律零网络、不触发探针。
- 不确定一律 fail-closed；文案提示「若无线数据被关闭，请在设置中开启」，不断言。
- 真实拒绝不得被折叠成 `AUTH_FAILED`（问题 12 同时修 ChatsScreen 的错误码保留）。

## 3. 状态机（共享 UI）

### 3.1 状态

不新增错误码；状态机仅在共享 UI 内部使用：

```ts
type NetworkBannerState =
  | "unknown"     // 尚未探测（冷启动初值）
  | "ready"       // 网络可用（探针成功，或经过服务端往返的业务成功）
  | "prompting"   // 中性弹框展示中（用户尚未操作）
  | "probing"     // 探针/重试请求进行中
  | "restricted"  // 内部：快照受限或确认后探针失败且快照受限
  | "blocked";    // 不确定的普通断网（fail-closed）
```

`restricted` 与 `blocked` 的**用户可见呈现相同**（中性弹框）；区别只在内部：`restricted` 时提示形态为「前往设置」，且允许设置返回后的自动复检。

### 3.2 迁移

| 事件 | 迁移 | 备注 |
|---|---|---|
| 解锁完成、首笔联网需求前（读快照①） | `unknown → probing` | 旁路启动；**不展示弹框**（§4.1） |
| 探针成功 | `→ ready` | 打开内核网络门并触发 bootstrap 登录 |
| 探针失败 + 快照 `restricted` | `→ restricted` | 提示形态为设置引导 |
| 探针失败 + 快照非 `restricted` | `→ blocked` | 普通网络错误提示 |
| 失败态后展示提示 | `restricted|blocked → prompting` | **显式边**；禁止「解锁即展示弹框」 |
| 用户点「重试」（读快照②） | `prompting|restricted|blocked → probing` | 主动发真实请求（§6） |
| 用户点「稍后」 | `prompting → restricted|blocked`（保持上次判定） | 关闭弹框，回到可用界面 |
| 从设置回前台（app-active，读快照③） | `restricted|blocked → probing`（仅一次、去抖） | 仅上次失败态复检；静默（§4.5） |
| 锁库 | 状态回 `unknown` | 「已弹过」generation 保留（§7.1） |

约束：

- **单飞**在状态机：`prompting`/`probing` 期间不重入；内核探针无状态、允许并发，不做去重。
- **同一冷启动内不重复弹**：进程内 generation 记录「已弹过」；只有用户点「重试」且再次失败才允许再弹。
- 只有**确认经过服务端往返**的业务成功才 → `ready`；本地会话事件与登录结果不是证据，`markReady` 不触发 `onReady`；权限信号只在三个时刻读快照。
- **探针结果只进状态机**：不写库、不打诊断 payload、不进同步、不触发 outbox resume、不恢复发送；发送恢复只由既有 `resumeOutbox` 路径驱动。

### 3.3 与 outbox 的关系

- 权限弹框只是**提示层**：不新增队列状态、不直接 `pauseOutbox`/`resumeOutbox`。
- 暂停只由真实 `NETWORK` 错误的既有路径自然触发（`sendQueue.ts:818`）；恢复只走既有网络门/探针后的 `resumeOutbox("network")`（`ChatsScreen` / `sendQueue.ts:433-439`）。
- 探针结果只进权限状态机：不写库、不打诊断 payload、不进同步、不触发队列恢复、不恢复发送。

### 3.4 依赖边界

- 权限状态机模块**不得 import sessionState（共享会话 store）**；二者编排统一放在 `KeelApp`。
- 依赖边保持为空：状态机只依赖 `platform` 与内核命令，不依赖账号/会话状态，避免与问题 12 的共享 store 耦合。

## 4. 流程与时序

### 4.1 触发时机与「不阻断」规则

- **触发点①**：vault 解锁后、首笔需要网络的操作（登录/bootstrap）之前，旁路启动一次探针。
- 「bootstrap 前探测」= **时间上先起、执行上旁路**，不是登录前置门。下列四条写死：
  1. **探针是旁路诊断**：解锁后启动探针**同时**照常发起 bootstrap/登录，二者不串行、不 `await`；探针结果不得延迟或否决登录。
  2. **探针结果只决定提示形态，不决定是否登录**：`restricted` → 自有弹框（前往设置）；普通不可达 → 本地网络错误提示；可达但登录失败 → 按登录失败提示。探针结论不得覆盖登录的真实错误码。
  3. **登录请求照常发出**：系统权限弹窗出现时由 OS 接管，App 不得为此取消 bootstrap；返回后可按触发点③复检，不视为用户主动「重试」。
  4. **探针失败/超时静默降级为「无结论」**：UI 一律按普通网络错误处理，fail-closed，不升格为权限弹窗。
- **优先级**：业务真实结果优先于探针结论。已有登录/首笔操作失败码时按真实码提示；探针只决定「还没有业务结果时」的提示形态。
- **本地会话事件不是业务结果**：`session-updated`/`loggedIn` 与本地登录结果只反映本地会话状态，不得作为网络可用证据；只有经过服务端往返的成功才可标记 `ready`，且不触发 bootstrap。**2026-12-22 生效（Bug 6）**：`markNetworkReady()` 由 `ChatsScreen` 的 `core.requestList()` 成功回调（`metaCurrent` 守卫后）与 `RequestsScreen` 的 `await core.requestList()` 成功（mounted 守卫后）各确认调用一处；`conversation_list`/`sync_pull`/登录/`session` 事件不调用。`markNetworkReady()` 会清自动弹框持久标记并关闭弹框，不触发 `onReady`。
- **触发点②**：用户在自有弹框或本地错误提示（如会话内网络错误页）上点「重试」。
- **触发点③**：从系统设置回前台，仅当上次状态为 `restricted`/`blocked` 时复检一次；复检静默，不主动再弹框。
- 判定顺序（旁路）：
  1. iOS 读权限快照（快照①）；Android 无快照。
  2. 同时发起 bootstrap/登录（不等待探针）与探针。
  3. 探针成功 → `ready`；登录照常继续。
  4. 探针失败：快照 `restricted` → `restricted`；否则 `blocked`。若登录也已失败，按真实错误码提示；探针只影响提示形态。
- 锁屏、boot 与引导期不触发**本链路**：沿用 `networkGate.ts` 的 `isNetworkGateUnlocked` 判据（bootReady + unlocked + !locked）。**历史口径（已被 2026-12-22 权限重设计取代）**：旧 iOS 引导期一次性 `networkProbe` 例外（§14 / `onboardingNetworkPrompt`）已废止；现行引导期零权限提示/零检查/零网络探针，统一检查在创建/导入成功首次进入空聊天列表后执行。更早历史口径（2026-12-09）：引导期一律零网络、不调用探针。

### 4.2 首次联网（真实请求触发系统弹窗）

1. 解锁后照常发出 bootstrap/登录请求；iOS 首次真实网络请求由系统弹出「允许 Keel 使用无线数据？」。
2. 用户允许 → 登录请求成功发出并返回；探针/服务端往返确认可达后 → `ready` → 队列按原序续发。
3. 用户拒绝 → 登录失败（`NETWORK`）；旁路探针同时失败（快照 `restricted`）→ 进入 `restricted`，提示形态为「前往设置」。
4. 非中国区 / Wi-Fi-only 无系统弹窗场景 → 登录照常；失败按快照走 `restricted` 或 `blocked`。
5. 探针超时/失败不取消、不推迟登录；登录结果与探针结论冲突时以登录真实结果为准（仅用于错误码呈现；登录成功不构成网络证据，见 §4.1）。

### 4.3 系统拒绝后（不再弹）

- iOS 一旦拒绝，系统不会再次弹窗；只能引导「设置 → 蜂窝网络 → Keel → 无线数据 → WLAN 与蜂窝网络」。
- 弹框主按钮为「前往设置」，不伪造二次授权。

### 4.4 不重复弹与单飞

- 冷启动内第一次联网需求最多弹一次（无论用户选择）。**2026-12-22 生效（Bug 6）**：自动弹框改为跨进程持久频控——实际打开 auto 弹框时同时置进程内 `autoPrompted` 并写入 `NetworkAutoPromptStore`（localStorage 键 `keel.networkAutoPrompt.v1`）；仅探针可达或 `markNetworkReady()`（真实服务端往返成功）会清除该标记，使下一次需要时可再次自动提示；`reset()`/锁屏不丢标记；用户「重试」始终可再弹。自动触发且 `wirelessPromptPending` 为真时保持静默，不消耗标记。
- `prompting` / `probing` 单飞；重复触发共用同一 in-flight。
- 用户点「重试」且再次失败 → 允许再弹（用户主动行为）。

### 4.5 从设置返回的检测

- **不新增第三个 `visibilitychange` 监听**：复用 `KeelApp.tsx:330` 现有 `platform.subscribeAppState` 的 `active` 分支，调用 `networkProbe.onAppActive()`。
- `onAppActive()` 内部：**只订阅「回到 active」** + 300 ms 去抖 + 单飞 + **仅当上次状态为 `restricted` 或 `blocked`** 时读快照③并复检一次（`probing`）。
- 复检成功 → `ready`，触发一次 bootstrap；失败 → 保持原状态，只更新提示，**不自动再弹框**。
- **复检只调探针**：结果只进权限状态机，不触发 outbox resume、不写库、不打诊断 payload、不进同步。
- 探测期间（`probing`）忽略业务请求失败，避免误判。
- **2026-12-22 生效（Bug 6）**：弹框「前往设置」改为 `await platform.openAppSettings("network")`；返回 `true` 才以 `onLater` 语义 dismiss（随后由既有 `onAppActive` 对 `restricted`/`blocked` 做 300 ms 静默复检），返回 `false`/抛错保留弹框；按钮带 `openingSettingsRef` + disabled/aria-busy 防重复点击。`onAppActive` 范围不变，仍只对 `restricted`/`blocked` 复检，不对 `prompting` 复检。

### 4.6 iOS 限制（如实）

- 系统授权弹窗只在**首次**真实网络请求时出现一次；被拒后无法从 App 内再次触发。
- 「重试」在 `restricted` 状态下等价于「重新探测一次并更新提示」；真正生效的路径是「前往设置」。
- 不承诺「自动恢复」以外的能力。

### 4.7 Android

- 无系统级 per-app 授权弹窗，也不存在「先解释再触发系统弹窗」的流程。
- 呈现：与 iOS 同一组件的**中性不可达弹框**（标题/正文「无法连接网络」，不称权限问题）。
- 触发点：仅「解锁后首笔联网需求」或「用户点重试」；聊天内发送失败不自动弹。
- 按钮主「前往设置」（应用详情/流量使用页）、次「重试」、弱「稍后」。
- fail-closed：失败期间不发送；重试由「重试」按钮触发。

## 5. 弹框与受限界面

### 5.1 弹框（同一组件、单一中性形态，双端一致）

- 组件：`packages/ui/src/NetworkUnreachableDialog.tsx`（共享 UI，Lily 实施）；由状态机驱动，App 级挂载（`KeelApp`）。
- **形态**：
  - iOS：居中模态，`max-width: 320px`、圆角 16px；正文超长时随 `.sheet` 现有 `max-height`/`overflow-y` 滚动。
  - Android：底部 sheet（沿用 `.sheet-wrap` 底对齐）。
  - 两平台内容与按钮顺序一致；点击目标 iOS ≥44 CSS px、Android ≥48 CSS px（CSS px = pt = dp）。
  - 返回键 = 「稍后」（用户主动关闭，非系统自动关）；遮罩点击不关闭。
- 标题 `network.unreachable.title`：en「Can't connect」/ zh「无法连接网络」
- 正文 `network.unreachable.body`：「请检查网络后重试。若 Keel 的无线数据被关闭，请在设置中开启。」（en 对应；覆盖两种可能，不断言）
- iOS 专属首用提示 `network.unreachable.iosFirstUse`（仅 iOS 显示，Android 不显示该句/不取该键）：「首次使用时请在系统弹窗中允许 Keel 使用无线数据。」
- 平台引导路径（正文内）：
  - iOS `network.unreachable.iosPath`：「设置 → 蜂窝网络 → Keel → 无线数据 → WLAN 与蜂窝网络」
  - Android `network.unreachable.androidPath`：「设置 → 应用 → Keel → 流量使用（因机型而异）」
- 按钮（内容/顺序一致，写死）：
  - 主 `network.openSettings`「前往设置」→ `platform.openAppSettings("network")`（`AppSettingsTarget` additive 新增 `network`；iOS 忽略 target 打开本 App 设置页；Android 非 notifications 的 target 打开 App 详情页，均无需新分支）
  - 次 `network.retry`「重试」→ 重新发一次真实请求（触发点②）
  - 弱 `network.later`「稍后」→ 关闭弹框
- 触发点：仅 §4.1 / §4.5 / 用户点「重试」；聊天内发送失败不弹。
- 可访问性：焦点陷阱与返回键按既有 dialog 规范（`dialogFocus.ts`）；不使用系统 alert。

### 5.2 「稍后」之后

- 关闭弹框，回到可用界面：三个 tab 与设置完全可用；可浏览本地已存消息。
- 发送照常尝试，失败以既有气泡/失败态呈现；**不自动再弹框**（等用户点「重试」或下次冷启动的首次联网需求）。
- 不新增提示条、不新增队列暂停原因（§3.3）；如需提示条，文案必须中性（不得出现「权限」字样）。

## 6. 探针（内核 `network_probe`，定稿 B）

### 6.1 命令与 DTO

- 内核新增 `network_probe() -> NetworkProbeResponse`：
  ```rs
  struct NetworkProbeResponse {
      reachable: bool,
      latency_ms: Option<u64>,
  }
  ```
- DTO 以 additive 方式进 `keel-contracts` 与 `packages/contracts`（clark 审）；**不含状态码/响应头/响应体**。
- 两端壳各注册一条同名命令，只转发内核实现；**壳内无 HTTP 实现、无新增 HTTP 依赖**；命令名与 DTO 两端同名同型。
- 响应与延迟**不上屏、不外露**；`latency_ms` 只进 debug 诊断日志（仅 `reachable`/`latency`），不得落 URL 明文。release 构建 `latency_ms` 恒为 `None`（字段 additive，`skip_serializing_if` 省略）；仅 debug 返回 `Some`。

### 6.2 行为（写死）

- 直接 `ReqwestTransport::new()`；**单点绕门**：不经 session/网络门、不查 `network_enabled()`、不依赖 vault、不读库；构造无副作用（不注册 push、不 emit 事件）。
- 仅 `GET {base}/v1/health`；`RequestClass::Json`；无 body、无 bearer、无鉴权头；5 s deadline 覆盖**连接 + 首响应**。
- **单次尝试**：无业务重试、无退避。
- **任意 HTTP 状态码 = `reachable: true`**（含 3xx/4xx/5xx）；**显式 `redirect(Policy::none())`，不跟随 3xx**，只打当前 API 域，不跨主机。
- **可达判定只看 status，不解析 body/payload**（传输层仍会在 5s deadline 内读完响应字节）。
- transport 错误 / 超时 / DNS 失败 / TLS 证书错误 → `reachable: false` + `latency_ms`；错误路径**不得经事件 sink 发 message/session 类事件**。
- base URL/环境用 `messaging_base_url()` 与业务 session **同一配置入口**（壳不另取）；代理/TLS/user-agent 行为与业务一致；debug 日志可带配置来源标识，但不打 URL。
- 内核探针**无状态、允许并发、不做去重**；单飞由共享 UI 状态机负责（§3.2）。

### 6.3 可调用边界（锁态口径，写死）

「内核 `network_probe` 不检查、不依赖 vault（锁定态调用也不报错、不读库）；共享 UI 在该命令的调用上遵守：①首笔联网需求前；②从系统设置回前台且上次为 restricted/blocked 的 onAppActive 复检；③用户点「重试」。**历史口径（已被 2026-12-22 权限重设计取代）**：锁定态仍一律不调；旧 iOS 引导期 `onboardingNetworkPrompt` 一次性探针例外已废止，现行引导期双端零权限提示/零检查/零网络探针，统一检查在创建/导入成功首次进入空聊天列表后执行（见顶部覆盖说明）。§14 仅作历史留档。内核无门 ≠ UI 可任意调。」

实现侧硬约束：命令不读库 ≠ 可被任意后台调用；锁态仍一律不调，引导期仅按 §14 的 iOS 一次性例外调用；其余路径沿用三触发点。历史口径（2026-12-09）：引导期一律零网络、不调探针。

### 6.4 部署口径

- 探针打**当前构建配置的 API 域名**（debug → staging，release → prod；base URL 由 `messaging_base_url()` 统一决定，与业务请求一致），不做域内硬编码切换。
- 发布前 prod 的 `/v1/health` 必须已上线（当前随下批服务端变更加入）；验收时对 staging 与 prod 两个域名各确认一次（GET/HEAD 200、`{"ok":true}`、no-store；POST 405 + `Allow`）。
- `/v1/health` 已在 staging 上线并验证（server `ac9982e`，部署版本 `1a726d4e-0521-4187-9777-3cd8c0cc2cd8`），prod 随下批。

### 6.5 测试

- 核心 helper 接 `&dyn Transport` 注入；Rust 单测用 fake transport 覆盖：
  - 4xx/5xx（及 3xx）= 可达；
  - 超时 / 连接失败 / DNS / TLS = 不可达；
  - 只读 status、不解析 body；不跟随重定向；错误路径无事件副作用。

## 7. 与现有错误页 / 网络门的关系与复用

- `KeelApp` 解锁时调用 `network_enable`（`KeelApp.tsx:120-125,261`）；本设计不改其语义，只在其前后插入状态机判定与提示。
- `networkGate.ts`（Home 门）：保留 `enterHome/retry` 与退避（2s/5s/10s）；探针与权限状态机不接管队列恢复。
- `ChatsScreen` 的 `openGate()` 与 `bootstrap()`：探针与登录**并发旁路**（§4.1）；`bootstrapPending` 语义复用，不因探针取消。
- 错误页（`ChatsScreen.tsx:373` 的 `NETWORK` 分支）：保留用于会话内普通请求失败；提示形态由探针结论只在「无业务结果」时决定。
- base URL 未配置时壳返回命令错误；UI 必须把**命令 error 映射为 `unknown`**，不得判为 `blocked`/不可达（clark P3）。
- 问题 12：登录/引导失败**保留原始错误码**，`NETWORK` 不得折成 `AUTH_FAILED`（`ChatsScreen.tsx:211-213`）。
- 壳命令面：
  - **新增 `network_probe`**：两端壳各注册一条转发命令；DTO additive 进两套契约；无 HTTP 依赖。
  - `open_app_settings` 已存在，直接复用：
    - iOS `commands.rs:391` → `permissions::open_settings`（`UIApplication.openSettingsURLString`；`target` 被忽略，打开本应用设置页）。
    - Android `bridge.rs:352` / `commands.rs:96` → `ACTION_APPLICATION_DETAILS_SETTINGS`。
    - UI 侧 `platform.openAppSettings(target)` 已在用（`SettingsScreen.tsx:447`、`ChatScreen.tsx:1330`）；传 `target: "network"`（契约 additive 新增值），两端壳无需新分支。

### 7.1 边界用例

1. `ready` 之后再失败：只有 bootstrap 级失败（解锁后的会话读取/登录）会重新判定——快照 `restricted` → `restricted`，否则 `blocked`；普通业务请求失败不翻转 `ready`。
2. `blocked` 出口：用户「重试」→ `probing`；设置返回自动复检对 `restricted` 与 `blocked` 都生效，但只复检一次且不主动弹框。
3. 锁库：状态回 `unknown`；「已弹过」的冷启动 generation 保留——再次解锁不重复弹，仅用户「重试」才再弹。
4. `prompting` 期间锁库：立即关闭弹框、状态回 `unknown`；解锁后按 generation 决定是否再弹。
5. `probing` 5 s 超时：按当时快照分裂——`restricted` → `restricted`；否则 → `blocked`；探针超时本身不升格为权限弹窗。

## 8. 归属判据（问题 12 与内核的切分）

网络恢复且登录成功后，取一次 `session_status` 原值；若分支上不能免构建拿到原值，用 kate 侧行为判据：

1. 能成功发一条文字 ⇒ 已登录。
2. 已登录，但 Account 页「My address」与 Copy 均为空 ⇒ `status.address` 为空 ⇒ **内核归属（本会话修）**。
3. Account 页有值 ⇒ UI 消费问题 ⇒ **问题 12（Lily）**。

## 9. i18n 键清单（en / zh-Hans）

> **历史口径（已废止，2026-12-22 权限重设计取代）**：下表 `network.onboarding.*` 旧键属已废止的引导期一次性说明卡，不再实施（保留原文仅作历史留档）；`network.unreachable.*` 与 `network.openSettings` / `network.retry` / `network.later` 仍由既有解锁后中性弹框及新 `networkGuide` 复用。

| 键 | en | zh-Hans |
|---|---|---|
| `network.unreachable.title` | Can't connect | 无法连接网络 |
| `network.unreachable.body` | Check your connection and try again. If wireless data is turned off for Keel, allow it in Settings. | 请检查网络后重试。若 Keel 的无线数据被关闭，请在设置中开启。 |
| `network.unreachable.iosFirstUse` | On first use, allow Keel to use wireless data in the system prompt. | 首次使用时请在系统弹窗中允许 Keel 使用无线数据。 |
| `network.unreachable.iosPath` | Settings → Cellular → Keel → Wireless Data → WLAN & Cellular Data | 设置 → 蜂窝网络 → Keel → 无线数据 → WLAN 与蜂窝网络 |
| `network.unreachable.androidPath` | Settings → Apps → Keel → Data usage (varies by device) | 设置 → 应用 → Keel → 流量使用（因机型而异） |
| `network.openSettings` | Open Settings | 前往设置 |
| `network.retry` | Retry | 重试 |
| `network.later` | Later | 稍后 |
| `network.onboarding.title` | Turn on network access | 开启网络访问 |
| `network.onboarding.body` | Keel needs network access to send messages and sync. Next, the system may ask whether Keel can use wireless data — please allow it. You can change this later in Settings. | Keel 需要联网来收发消息和同步。接下来系统可能会询问是否允许 Keel 使用无线数据，请选择允许；你也可以稍后在系统设置中调整。 |
| `network.onboarding.continue` | Continue | 继续 |
| `network.onboarding.checking` | Checking network… | 正在检查网络… |

（若产品要保留「稍后」后的提示条，文案必须中性，不得出现「权限」字样。`network.onboarding.*` 仅 iOS 引导期一次性说明卡使用，Android 不展示；`network.unreachable.*` 仅供解锁后 `networkPermission` 中性层使用，引导期不渲染。`network.onboarding.body` 与 `network.unreachable.iosPath` 的拟定/待核对文案见 §14.2 与 §14.3；核对完成前不改 i18n。**待真机核对**：zh-Hans iOS 实际设置项名可能为「无线局域网与蜂窝网络」，当前为「WLAN 与蜂窝网络」，需按系统版本核对后统一；英文 `WLAN & Cellular Data` 一并核对。）

## 10. 测试计划

- 单元（共享 UI）：
  - 状态机矩阵：快照（restricted / notRestricted / unknown）× 有网/无网 × 探针成功/失败 → 目标状态；`restricted` 与 `blocked` 呈现同一中性弹框。
  - 单飞与冷启动一次：并发触发只弹一次；用户「重试」才允许再次进入 `prompting`。
  - 触发点：仅 ①首笔联网需求 ②设置返回且上次失败态 ③用户「重试」；聊天内失败不弹；本解锁后状态机在引导期不弹（引导期独立一次性探针/失败层见 §14，独立测试见下一条）。
  - **不阻断**：探针慢/失败/超时不延迟、不否决 bootstrap 登录；真实登录错误码不被探针覆盖。
  - 队列：探针结果不改 outbox 状态、不新增暂停原因、不恢复发送、不写库、不进同步。
- 单元（内核探针）：fake transport 覆盖 **4xx/5xx（含 3xx）= 可达**、**超时/连接失败/DNS/TLS = 不可达**；只看 status、不解析 body；不跟随 3xx；无事件副作用；请求只打 `/v1/health` 一次。
- 组件/源码断言：弹框挂载于 `KeelApp`；按钮调用 `platform.openAppSettings("network")`；i18n en/zh 键齐全；`ChatsScreen` 不再把 `NETWORK` 折成 `AUTH_FAILED`。
- 引导期一次性探针（2026-12-22 新口径，Bug 1）：仅 iOS 且 `core.networkProbe` 可用时，条款接受后首次选择创建/导入且 `cellularData=unknown`（系统无线数据权限未作答）触发 intro；系统权限已作答（已授权/已拒绝）不显示说明卡、直接进入本地流程；「继续」只调用一次 `core.networkProbe()`（不 await、不阻塞本地创建/导入）、不调 `network_enable`/登录/WS/push，**无论探针结果如何都不渲染「无法连接网络」失败层/重试/前往设置/后台复检，直接继续本地创建/导入**；「稍后」不调用且直接继续本地流程；Android 不显示该说明/不发探针、保持零网络；冷启动不调用；旧触发点测试仍保留但移除「引导期零网络」绝对断言。
- 真机验收（问题 11 落地后）：
  - **iOS（真机）**：
    1. `CTCellularData` 取值：`restricted` / `notRestricted` / `unknown` 各采样一次（无线数据开、关、Wi-Fi-only/无 SIM）。
    2. 首次联网：bootstrap 照常发出 → 系统弹窗 → 允许 → 自动登录；探针不延迟登录。
    3. 系统弹窗拒绝 → 登录失败按真实错误码提示，弹框主按钮「前往设置」，无二次系统弹窗。
    4. 从设置开启后返回 → app-active 单次复检 → 自动登录、地址显示、队列续发；复检不主动弹框。
    5. Wi-Fi-only `unknown`：有网成功不弹；断网时中性弹框。
    6. 飞行模式：触发点内中性弹框；探针超时按普通网络错误。
  - **Android**：只验组件触发点——解锁后首笔联网需求显示中性弹框、用户点「重试」再次弹出；聊天内发送失败只显示气泡，不自动弹。

## 11. bob 最终复核对照（七点）

1. **同组件通用文案**：§2.4/§4.7/§5.1——双端只出「无法连接网络」中性弹框，按钮 前往设置/重试/稍后；无「权限」字样、无权限专用错误码、无权限相关队列暂停原因。
2. **触发点（定死）**：①解锁后首笔联网需求前（唯一自动弹提示）；②用户在本弹框或本地错误提示点「重试」；③设置回前台、上次为 `restricted`/`blocked` 时静默复检一次。本解锁后状态机在引导期与聊天内不自动弹（§4.1/§4.5；引导期独立例外见 §14）。
3. **§11 与正文同步**：本表即对照。
4. **§6 唯一方案 B**：仅 GET 当前构建 API 域 `/v1/health`、5 s、任意 HTTP 状态码（含 3xx）可达、显式不跟 3xx、host 用 `messaging_base_url()` 与业务同源、不写库/不触发同步/不诊断 payload、仅探针绕网络门、构造无副作用、只看 status、错误路径无事件。
5. **锁态**：§6.3 写死口径——命令不依赖 vault；UI 只在三个触发点调用；既有锁屏/已建库锁定态仍不调，引导期仅按 §14 的 iOS 一次性例外调用；内核无门 ≠ UI 可任意调。
6. **DTO**：`reachable: bool` + `latency_ms: Option<u64>`；进 keel-contracts 与 packages/contracts；壳只转发。
7. **单飞与恢复**：状态机单飞（probing 不重入）；探针结果只进状态机，不进 outbox、不恢复发送（恢复只由 `resumeOutbox`）。
8. **依赖边界**：权限状态机模块不得 import sessionState；编排统一放 `KeelApp`，依赖边保持为空（§3.4）。

## 12. clark 预审并入项

- 探针显式 `redirect(Policy::none())`，不跟随 3xx；任意状态码（含 3xx）按可达；只打当前 API 域，不跨主机。
- 探测 host 与业务用同一份内核配置（`messaging_base_url()`，staging/prod 一致）；debug 日志可带配置来源标识，不落 URL 明文。
- 锁库/未解锁时命令本身可调用（与 vault 无关），仅答「网络是否通」，不答「能否登录/收发」；TLS 证书错误、DNS 失败、超时都归不可达；DTO 只给布尔+延迟，不改既有 `CommandError` 语义。
- 直接 `ReqwestTransport::new()`：base URL/环境与业务 session 同源；构造无代理/TLS/user-agent 差异、无副作用（不注册 push、不 emit 事件）。
- 「任意 HTTP 状态码=可达」只看 status，不解析 body；错误路径不经事件 sink 发 message/session 类事件；debug 日志只记 reachable/latency（release 不返回 latency）。
- 单次尝试：无业务重试/退避；5 s deadline 覆盖连接+首响应。

## 13. 开放问题

> **历史口径（已废止，不再实施，2026-12-22 权限重设计取代）**：以下 `CTCellularData` 真机验证等问题属旧方案，当前以新权限重设计文档为准。

- **CTCellularData 硬性真机验证**：蜂窝开 → 期望 granted（NotRestricted）；设置中关闭 Keel 蜂窝 → 期望 restricted；Wi-Fi-only/模拟器 → unknown；全程不崩不卡。若前两项恒为 unknown（可能依赖先设 notifier），改为一次性 notifier 兜底（设 block → 短超时 ≤1 s 等首回调或读 restrictedState → 置 nil），再按真机结果校准注释。
- 问题 13（token↔vault 身份校验）与本链路无耦合，单独排期。

---

## 14. 2026-12-22 覆盖：iOS 引导期一次性网络探针例外（Bug 1）

> 本节覆盖本文旧版「引导期零网络 / 零权限一律不调探针」的绝对口径；保留历史原文于各节引用/说明中。实现见 `packages/ui/src/OnboardingNetworkPrompt.tsx`、`packages/ui/src/onboardingNetworkPrompt.ts`、`packages/ui/src/Onboarding.tsx`、`packages/ui/src/i18n.ts`（`network.onboarding.*`）。

### 14.1 收窄后的口径

- **仍禁止**：冷启动/未用户明确动作时静默发起网络请求；引导期调用 `network_enable`、登录、建立 WS、注册 push、上传敏感数据；Android 引导期任何网络请求与 iOS 文案。
- **iOS 唯一例外与唯一提示（2026-12-22 用户新口径）**：仅 iOS 且 `core.networkProbe` 可用时，用户在引导流程接受条款后**第一次**选择「创建新身份 / 导入恢复短语」，且系统无线数据权限尚未作答（`cellularData === "unknown"`）时：
  1. 先展示一次性应用内说明卡（`network.onboarding.title/body`；继续 / 稍后）；系统权限已作答（已授权/已拒绝）时**不显示**自家说明卡，直接进入本地创建/导入；
  2. 用户点「继续」→ 关闭说明并调用既有 `core.networkProbe()`（复用 `network_probe`，固定 `GET /v1/health` 探针；**无 body、无鉴权、无敏感参数**；单飞、5 s 超时；不 await、不阻塞后续本地创建/导入）以触发系统「允许使用无线数据」弹窗；**无论探针结果如何（允许/拒绝/未作答/不可达/超时）都不再显示「无法连接网络」中性失败层、不再重复提醒**，直接继续本地创建/导入；
  3. 点「稍后」→ 关闭说明、不调用探针，直接继续本地创建/导入。UI 只渲染 `idle`（无卡）与 `intro`（说明卡）；探针在后台静默运行，结果不上屏、不触发重试/前往设置/后台复检 UI。
- **已移除的引导期失败层**：2026-12-22 新口径下引导期不再渲染 `unreachable` 中性失败层、不再有「前往设置/重试/稍后」失败层按钮、不再有 `probing` 可见态或 `onAppActive` 300 ms 复检；正式登录/聊天需要网络时，由既有解锁后 §4/§5 `networkPermission` 状态机的中性弹层处理（`NetworkUnreachableDialog`，不在引导期触发）。历史口径（2026-12-22 早先评审版，已被本条覆盖）：探测中/拒绝/未作答/不可达/超时给中性失败层（前往设置/重试/稍后）且不回前台复检；Wi-Fi-only / 无 SIM 不卡住流程（新口径下同样不卡）。
- **Android**：`OnboardingNetworkPrompt` 不渲染，控制器不可用；Android 引导期仍零网络、不显示 iOS 文案。
- **其他不变**：权限中心、Face ID、通知/相机/麦克风按需请求、§2–§8 解锁后网络权限状态机（中性弹框/三个触发点/锁态不调）保持不变；既有锁屏/已建库锁定态仍不调 `network_probe`，引导期仅按本节 iOS 一次性例外调用。
- **实现边界（2026-12-22 全面评审版）**：①「一次性/第一次」是 `Onboarding` 挂载内的内存态，不跨进程持久化（引导途中强杀重开且 OS 仍为 `unknown` 时可能再次出现；若产品要求每安装仅一次需另加持久化标记）；②探针由内核 `network_probe` 在 5 s deadline 内完成；UI fire-and-forget 不等待结果、不上屏、无 UI 可见计时/状态，结果直接丢弃（最多一次无害 `GET /v1/health`）；③引导期无 `probing`/`unreachable` 可见态、无重试、无后台回前台复检分支（已随失败层移除）；④已作答（已授权/已拒绝）直接本地，不显示自家提示；若真机实测拒绝后 `cellularData` 仍返回 `unknown`，须先修平台读取/判定或加最小已提示标记，不能以重复弹卡上线。
- **文档同步**：本口径同步至 `docs/design/ui.md` §6.4/§7.1、`docs/tech/permission-center-proposal.md`、`docs/tech/messaging-mvp-plan.md`、`docs/tech/storage-readiness-design.md`，各文件保留 2026-12-09 历史口径并追加 2026-12-22 日期覆盖说明。

### 14.2 单说明卡视觉/文案设计评审（2026-12-22，用户新口径后）

- **范围**：引导期仅保留一个说明卡（intro）；`unreachable` 中性失败层不再属于引导期（仍属解锁后 `networkPermission` 状态机与 `NetworkUnreachableDialog`，本轮不变）。
- **视觉结论**：intro 已复用全 App 中性弹层规范 `.sheet-wrap.network-modal` + `.sheet.network-dialog.is-ios`（iOS 居中 320px、16px 圆角、1px `--border-control`、17px 标题、44pt 按钮、8px 间距、`divider`、焦点陷阱、返回=稍后、无 danger 红、浅深色语义 token），与解锁后中性弹层为同一组件/同一 CSS 类；**不需要另造样式或合并两状态**。若后续提升弹层正文字号（当前正文沿用 `.hint` 11px muted，建议评估改为 13px `--text-body`），须作为 `.network-dialog` 共享样式同时作用于解锁后弹层，避免只改一张卡产生分叉。
- **文案建议（待实现/i18n 排期，不改现行已落码文案）**：保持标题「开启网络访问 / Turn on network access」、继续/稍后；把正文绑定到「继续」动作：「Keel 需要联网来收发消息和同步。点「继续」后，系统可能询问是否允许 Keel 使用无线数据，请选择允许；之后可在系统设置中调整。」/ "Keel needs network access to send messages and sync. After you tap Continue, the system may ask whether Keel can use wireless data — please allow it. You can change this later in Settings."；保留「可能」不承诺系统弹窗一定出现；不出现「权限」即可，不添加失败层/重试/设置路径说明。
- 完整评审记录见 `docs/design/onboarding-network-prompt-review-20261222.md`。

### 14.3 最终推荐方案与验收要点（2026-12-22 全面重评）

- **推荐流程（单卡状态收敛）**：引导期仅 `idle → intro → done` 三个状态。接受条款后首次选择创建/导入：非 iOS/无探针、`granted`、`restricted`/`denied`、读取失败（1 s 超时/异常，fail-closed）均直接本地、无卡、无探针、无失败层；仅 iOS + 探针可用 + `cellularData=unknown`（未作答）显示 intro 说明卡。Continue 立即关闭卡并同步 fire-and-forget 调用一次 `core.networkProbe()`（不 await、无加载/探测中）后继续本地创建/导入；Later/系统返回不探针直接本地。两者均进入 `done`，本次引导不再提示；探针任意结果（允许/拒绝/未作答/不可达/超时/命令错误）静默丢弃，无失败层/重试/后台复检。引导完成后的登录/聊天联网失败由解锁后 `networkPermission` → `NetworkUnreachableDialog` 中性层处理。
- **最小实现要求**：`onboardingNetworkPrompt.ts` 删除 `probing`/`unreachable`/`retry`/`onAppState` 复检与 UI 侧探针 deadline，`requestEntry()` 在 restricted 时返回 proceed（不得进入 unreachable），`continueFromIntro()` 单次调探针并进入终态，`later()` 不调探针进入终态；`OnboardingNetworkPrompt.tsx` 只渲染 intro（删 probing/unreachable 分支与 `onRetry`）；`Onboarding.tsx` Continue/Later 均立即继续本地，移除 retry 传递与后台复检订阅；i18n 按 §14.2 更新正文并移除引导期 `checking` 引用；定向单测同步更新。内核 `network_probe` 与解锁后 `networkPermission`/`NetworkUnreachableDialog` 均不改。
- **验收要点**：① iOS 首次 unknown：仅一张 intro、无加载，Continue 拉起系统弹窗且本地不卡、任意结果无失败层/不再提醒，探针至多一次 `/v1/health`；② Later：零探针、直接本地、返回重选另一模式也不再弹；③ granted/restricted/denied：无卡无探针无失败层直接本地，**复测拒绝后 `cellularData` 必须为 restricted/granted 而非 unknown（b1-11 回归，否则阻塞）**；④ Android：引导期零请求、零 iOS 文案；⑤ 完成后登录/聊天失败才出现既有中性层；⑥ 文案/按钮/无障碍/浅深色/中英文符合 §14.2；⑦ zh-Hans iOS 设置路径「无线局域网与蜂窝网络」vs「WLAN 与蜂窝网络」待真机核对后回填（英文 `WLAN & Cellular Data` 一并核对）；⑧ 强杀重开且 OS 仍 unknown 的已知边界在验收记录注明；已作答路径不重复提醒不受影响。

## 15. 2026-12-22 Bug 6：解锁后网络提示共享 UI 最小修复（双评审 PASS 闭环）

- **范围与边界**：仅共享 UI 的 `packages/ui/src/networkPermission.ts`、`NetworkUnreachableDialog.tsx`、`KeelApp.tsx`、`ChatsScreen.tsx`、`RequestsScreen.tsx` 与 `test/networkPermission.test.ts`；不改内核/壳/`contracts`/i18n 文案/事件。不含「`restricted` 不自动弹」与「`prompting` 时 `onAppActive` 复检」两项，`onAppActive` 仍只对 `restricted`/`blocked` 做 300 ms 静默复检。
- **① 自动弹框跨进程持久频控**：`networkPermission.ts` 新增可注入 `NetworkAutoPromptStore`（`spent()/spend()/clear()`）；`auto` 触发仅当 `!autoPrompted && !store.spent()` 才允许打开弹框，实际打开 auto 弹框时同时置 `autoPrompted` 并 `spend()`；探针可达与 `markNetworkReady()` 均 `clear()`；`reset()`/锁屏不丢标记；`retry()` 始终可再开；`auto && promptPending` 静默分支不消耗标记；store 读写异常静默退化并回退进程内守卫。`KeelApp.tsx` 注入 localStorage store（键 `keel.networkAutoPrompt.v1`），读取/写入/删除均 try/catch（含 `localStorage` 访问本身失败）。
- **② 业务成功收回弹框**：`markNetworkReady()` 仅由 `ChatsScreen` 的 `core.requestList()` 成功 `.then`（`metaCurrent()` 守卫后）与 `RequestsScreen` 的 `await core.requestList()` 成功（mounted 守卫后）各确认调用一处；`conversation_list`/`sync_pull`/登录/`session` 事件不调用；`markNetworkReady()` 提高代际、取消 in-flight 探针、清自动弹框持久标记并关闭弹框，不触发 `onReady`。
- **③ 前往设置返回**：`NetworkUnreachableDialog.tsx` 改 `await platform.openAppSettings("network")`；返回 `true` 才调用 `onLater` 语义（dismiss → `judgment` 的 `restricted`/`blocked`，随后由既有 `onAppActive` 静默复检），返回 `false`/抛错保留弹框；`openingSettingsRef` + disabled/`aria-busy` 防重复点击；`onAppActive` 未扩展到 `prompting`。
- **④ 首用窗口 fail-closed**：`KeelApp.tsx` 的 iOS `wirelessPromptPending` 在 `supported !== true` 时返回 `true`；仅 `granted`/`restricted`/`denied` 返回 `false`，其余（`unknown`/`notDetermined` 等）返回 `true`；抛错返回 `true`；Android 仍 `false`。`networkPermission.ts` 的 `readWirelessPromptPending` 无 provider 返回 `false`、provider 抛错返回 `true`。
- **验证与评审记录**：`networkPermission.test.ts` 38/38、定向 8 文件 168/168、全量 UI 1399/1399 pass、`tsc --noEmit` exit 0、`git diff --check -- packages/ui` exit 0。落盘 sha256：`networkPermission.ts` `48bdbeb4…`、`NetworkUnreachableDialog.tsx` `b7349478…`、`KeelApp.tsx` `a0711872…`、`ChatsScreen.tsx` `6a48d661…`（B 冻结 v2 基线 `8a5c8006…` 上仅 +2/-0）、`RequestsScreen.tsx` `00615f84…`、`test/networkPermission.test.ts` `f8b67fc5…`。bob 评审 PASS、Rhea 评审 PASS（均无 P0/P1 阻塞）。
- **非阻塞 P2（留后续/最终验收）**：① `NetworkUnreachableDialog.tsx` `await openAppSettings` 返回 `true` 后缺 `mountedRef.current`/代际守卫（若等待期间旧弹框已 Later/Retry 关闭并重开，旧 Promise 可能误关新弹框；窗口很窄）；② localStorage 读异常时 `spent()` 返回 `false` 为规范静默退化，长期不可用时跨冷启动可能各自动弹一次（同进程 `autoPrompted` 仍兜底）；`KeelApp` localStorage store 与 Dialog await 路径目前为源码/静态断言，Storage 抛错/卸载后 resolve 竞态留后续纯函数测试/最终设备验收；③ 引导期文案 zh-Hans iOS 设置路径名称仍待真机核对（见 §14.3）。
