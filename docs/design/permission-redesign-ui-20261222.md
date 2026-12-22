# 权限与引导期网络重设计 · UI/UX 与高保真规范（2026-12-22）

> **状态**：设计定稿 v4（Steven；按主 PM 转用户 2026-12-22 最终定稿更新，覆盖 v3/Q11 的「权限设置」列表页设计；主 PM 后续转达用户指正：`probe1` 成功也继续做消息推送权限检查——弹系统通知权限弹窗 D31，随后结束；`probe1` 失败则通知检查后做 `probe2`）。
> **用户口述定稿**：[`_meta/permission-redesign-20261222.md`](../../_meta/permission-redesign-20261222.md)。本设计替代 0.3.50 引导期「开启网络访问」说明卡（`OnboardingNetworkPrompt`）与 `CTCellularData` / `cellularData` 判定方案。
> **技术设计**：[`permission-redesign-20261222.md`](permission-redesign-20261222.md)（总架构师负责：状态机/时序/接口/持久化/双端差异/测试；本文状态名与其对齐；已同步 Q13 技术稿最终冻结 sha `705cf902320767d070c3593a7efdf48a0c11859db8c5029738b2573fea79d42d`（`probe1` 成功/失败均进入 `notify`，`notifySource: "probe1Ok"|"probe1Fail"` 决定 `notify` 后 `done`/`probe2`；旧 v3 sha `e9a2daac…` 含已作废的权限列表页）。
> **高保真原型**：[`permissions-hifi-20261220.html`](permissions-hifi-20261220.html)（已按最终定稿更新统一检查流程与权限中心；与 [`permissions-hifi-20261220.md`](permissions-hifi-20261220.md) 同步）。
> **不写实现代码**；本文与原型仅用于设计与评审。

---

## 1. 范围与总体变化

| 项 | 旧口径（2026-12-22 前） | 新口径（最终定稿） |
|---|---|---|
| 引导期（创建/导入） | iOS 在未作答时显示一次性 intro 说明卡、Continue 单次探针；引导期含 `cellularData=unknown` 判定 | **全程不弹任何权限提示**（系统弹窗、自家说明卡都不弹），不做权限检查、不读权限；输入法触发的系统网络请求不处理、不引导；创建/导入成功后默认进入聊天列表（空态） |
| 进入聊天列表后 | 解锁后 `networkPermission` 首笔联网前旁路探针，失败弹中性「无法连接网络」 | **登录后统一检查一次（无任何自定义权限列表页；一次网络健康检查 + 必要时系统通知授权弹窗）**：第一次 `/v1/health` 成功 → 直接触发系统通知权限授权弹窗（D31；未询问弹系统框，已拒绝/受限/已允许/不可请求跳过）→ 结束；第一次失败 → 直接触发系统通知权限授权弹窗 → 第二次 `/v1/health`；第二次成功 → 结束；仍失败 → 「开启网络访问」界面（前往设置/重试/稍后）→ 结束 |
| 统一检查权限设置列表页（v3/Q11） | 健康检查成功进入「权限设置」页，列出通知/网络/麦克风/相机 | **已删除（错误设计）**：统一检查不再展示任何自定义权限列表页，也不在登录后申请麦克风/相机/相册 |
| 麦克风 / 相机 / 相册 | 权限中心行 + 统一检查页集中引导 | **只在真正使用时弹系统授权框**：扫码/拍照/录音入口使用时按平台请求；相册始终使用系统照片选择器（PHPicker / Photo Picker），不占权限行、不请求整库权限 |
| 设置 → 权限中心 | 保留管理入口，通知行二态、有网络行、无相册行 | **保留管理入口**：新消息通知 → 网络（无状态「前往设置」）→ 录音与麦克风 → 相机 → [iOS] Face ID；所有权限行统一二态「已开启 / 未开启」；Face ID 二态 + 保留「管理」入口（→ 锁定与密码）；无相册行 |
| 废止 | `OnboardingNetworkPrompt` 说明卡、`cellularData` 判定 | **废止**；引导期零权限提示、零权限检查；不再有统一检查权限列表页 |

**核心原则**

1. **引导期零打扰**：创建/导入、助记词、密码、昵称输入过程不出现任何权限界面或系统权限弹窗（IME 引起的系统网络请求不管）。
2. **登录后统一检查只包含一次网络健康检查与必要时系统通知授权弹窗**：网络可达性探针（`GET /v1/health`）与系统通知权限弹窗（D31 门控）；不展示自定义权限列表页，不集中申请麦克风/相机/相册。
3. **系统弹窗逐个申请**：`probe1` 结束后（无论成功或失败）都检查消息推送权限——仅 `notDetermined && canRequest` 时直接触发系统通知权限授权弹窗；`probe1` 成功则通知检查后结束，`probe1` 失败则通知检查后做 `probe2`；麦克风/相机只在真正使用时弹系统授权框；相册走系统照片选择器。App 不仿绘系统弹窗。
4. **权限中心只作管理入口**：设置 → 应用权限保留完整行集合与逐项管理能力；状态只显示「已开启 / 未开启」二态；网络行为无状态「前往设置」。
5. **克制视觉**：复用既有 D32 语义 token、`.network-dialog` / `.perm-card` 视觉语言；状态只用普通文字；危险/警示色不滥用。

---

## 2. 触发与持久化（UI 口径）

- **持久标记**（主 PM 2026-12-22 最终定稿 / 方案 B，技术设计 §3.2/§10 Q1/Q8）：localStorage `keel.permissionGuide.v1` 单条 `{ version: 1, address, state: "pending" | "completed", updatedAt }`。**仅在新建/导入成功（`Onboarding.onComplete`）时写入/保留同地址 `pending`**（若同地址已有 `completed` 则保持 `completed`，不重复引导）。仅当前身份地址匹配且 `state === "pending"` 时，首次进入聊天列表触发一次统一检查；流程结束写入 `completed`，同地址永不重复。已有身份（无 pending，含升级老用户、冷启动/解锁、登录重登、切换到另一已有身份）不触发，与地址是否变化无关。新身份中途锁屏/强杀/会话失效保留 `pending`，下次同地址进入聊天列表重新从 `probe1` 开始（不做半途阶段持久化）。
- **完成（`done`）写入时机**：`probe1` 成功且通知检查结束（含若弹系统框后的结果）、`probe2` 成功、`networkGuide` 点「稍后」、`networkGuide` 前往设置返回成功或重试成功，均结束流程并写 `completed`。没有额外的权限列表页等待用户继续。
- **清除与异常**：擦号、删除账号、清除应用数据必须显式调用 `clearPermissionGuideState`（或等价实现）删除 `keel.permissionGuide.v1`（localStorage 不随 vault 擦除自动清空）；重新创建/导入新身份写入对应地址的 `pending`。JSON 损坏、缺字段、`address` 非字符串或版本不符视为无标记（不触发，下次写入覆盖修复）；存储读写异常静默降级为进程内状态，不阻断引导/聊天。
- **不触发**：已有身份无 pending（升级老用户/冷启动/解锁/登录重登/切换到另一已有身份）、账号删除流程、scratch/demo 壳（除非显式支持）。锁屏/强杀后仅同地址 `pending` 可恢复，不属于「已有身份不触发」例外。
- **退出/关闭按阶段**：`probe1` / `probe2` 为短暂检查，无退出按钮，系统返回/手势忽略（仅锁屏/会话失效/擦号等生命周期触发 `setupCancel`，保留同地址 `pending` 不丢）；`notify` 为系统通知权限弹窗（系统持有，无 App 自绘退出按钮；弹窗结果/超时或静默跳过后继续：`probe1` 成功则 `done` 写 `completed`，`probe1` 失败则 `probe2`）；`networkGuide` 系统返回/手势=「稍后」→ `done` 写 `completed`。完成后显示空聊天列表（既有 empty 状态）；不阻断聊天或本地使用。
- **与既有 `networkPermission` 互锁**：引导层 active 期间暂停既有解锁后 `NetworkUnreachableDialog` 自动判定与 `autoPromptStore.spend()` 频控消耗（不改动其持久状态），引导层 active 期间不叠加弹框、不触发 D31 强/弱提示；`done` / `setupCancel` 后恢复既有链路。
- **手动重查**：设置 → 应用权限 仍可逐项查看/操作；「开启网络访问」界面不单独常驻设置入口（网络访问能力在聊天内真实网络错误时仍按既有错误页/重试处理）。

---

## 3. 状态与流程

状态名与总架构师技术设计对齐（`permissions` 阶段已按最终定稿删除；`probe1Ok` 也进入 `notify`、`notify` 后按 `notifySource: "probe1Ok"|"probe1Fail"` 分叉 `done`/`probe2`；技术稿 Q13 最终冻结 sha `705cf902320767d070c3593a7efdf48a0c11859db8c5029738b2573fea79d42d`）。

```
permissionSetupIdle
        │ setupStart（新建/导入成功写入同地址 pending 后首次进入 Chats；同地址 pending 才触发）
        ▼
      probe1
        │ 成功或失败均进入 notify
        ▼
      notify（系统通知权限授权弹窗；未询问且可请求 → D31 触发系统弹窗；已允许/已拒绝/受限/不可请求静默跳过）
        │ notifyResolved（granted/denied/skipped/unavailable/timeout）
        ├── probe1 成功 ───────────────────────────────► done（写 completed）
        └── probe1 失败 → probe2
                            │ 成功 ───────────────────► done（写 completed）
                            │ 仍失败
                            ▼
                       networkGuide ── 稍后 ──────────► done（写 completed）
                            │  ├── 重试 → probe2（成功 → done；仍失败 → networkGuide）
                            │  └── 前往设置返回 true → settingsReturnPending → 下次 active 静默复检
                            │        ├─ 成功 → done（写 completed）
                            │        └─ 仍失败 → networkGuide
                            └── false/抛错或未点前往设置的 active 返回：不触发探针
```

**状态表**

| 状态 | 进入条件 | 界面 | 退出/事件 |
|---|---|---|---|
| `permissionSetupIdle` | 不在首次检查流程（无同地址 pending 或已完成） | 无覆盖层，显示空 Chats | `setupStart`（同地址 pending）→ `probe1` |
| `probe1` | 同地址 pending 首次进入 Chats（含中断恢复） | 全屏「正在检查网络连接」轻量进度页（见 §4.1） | `probe1Ok` → `notify`；`probe1Fail` → `notify`（记录本次结果供 `notify` 后分叉） |
| `notify` | `probe1` 结束（成功或失败） | **无 App 自绘界面**；由系统呈现通知权限授权弹窗（见 §4.2；未询问且可请求时经 D31 触发系统框；已允许/已拒绝/受限/不可请求静默跳过） | `notifyResolved`（`granted`/`denied`/`skipped`/`unavailable`/`timeout`）→ 之前 `probe1` 成功：`done`（写 `completed`）；之前 `probe1` 失败：`probe2` |
| `probe2` | `notify` 结束 / `networkGuide` 重试 | 全屏「正在确认网络连接」轻量进度页（全新 5 s 窗口） | `probe2Ok` → `done`（写 `completed`）；`probe2Fail` → `networkGuide` |
| `networkGuide` | 第二次健康检查仍失败 | 「开启网络访问」界面（见 §4.3）；可含 `rechecking` 静默复检子态 | `networkRetry` → `probe2`；`networkOpenSettings` 返回 `true` 置 `settingsReturnPending` → 下次 `appActiveRecheck`（成功→`done`，失败留本页）；`networkLater` → `done`（写 `completed`） |
| `done` | `probe1` 成功经通知检查完成、`probe2` 成功或 networkGuide 稍后结束 | 关闭覆盖层，显示空 Chats；`keel.permissionGuide.v1` 写同地址 `completed` | 同地址永不重复；擦号/删号清除标记 |

**事件（与总架构师技术设计同步）**：外部事件 `setupStart`、`probe1Ok`、`probe1Fail`、`notifyResolved`（`granted` / `denied` / `skipped` / `unavailable` / `timeout`）、`probe2Ok`、`probe2Fail`、`networkRetry`、`networkOpenSettings`、`networkLater`、`appActiveRecheck`；内部标志 `settingsReturnPending`（仅 `networkOpenSettings` 返回 true 后置位）；生命周期 `setupCancel`（锁屏/会话失效/擦号/卸载）。**不再有** `permissionsDone`、`setupSkip`、`permissionAction(kind)`、`permissionStateRefresh` 等统一检查权限页事件。

---

## 4. 界面规范

### 4.1 健康检查进度页（`probe1` / `probe2`）

- **布局**：全屏中性背景（`--bg`），内容垂直居中；无 appbar 返回；顶部保留状态栏安全区。
- **内容**：
  - 轻量 spinner（复用 `.spinner` / 既有加载动画；`prefers-reduced-motion` 降级为静态指示，仍保留文字状态）
  - 标题：`正在检查网络连接` / `Checking your network`
  - 辅助句：`如果系统询问，请选择允许。` / `If your system asks, choose Allow.`（仅 iOS 或双端通用皆可；不承诺一定弹窗）
  - `probe2` 可换为 `正在确认网络连接` / `Confirming your connection`，或复用同文案；不新增可见倒计时。
- **交互**：不可手动跳过（最长 5 s 内核 deadline 后自动进入下一状态）；无按钮。系统无线数据弹窗由 OS 覆盖呈现，本 App 不仿绘。
- **无障碍**：`role="status" aria-live="polite"`，标题为页面唯一 `h1`；spinner `aria-hidden`；避免只靠动画传达状态。

### 4.2 系统通知权限授权（`notify`）

- **触发**：`probe1` 结束后（无论成功或失败）都进入 `notify`；用于在需要时直接触发系统通知权限授权弹窗（D31），并给系统网络弹窗留出作答时间。
- **不再展示 App 自绘说明步骤/底部弹层/权限列表页**：通知权限申请由系统弹窗呈现（OS-owned，本稿不仿绘）；没有「开启通知 / 暂不开启」自绘界面，也没有统一检查权限设置列表页。
- **读取与分支**（与总架构师技术设计 §2.3、§5.2 一致）：
  1. 优先读取 D31 权威源 `core.pushStatus()`；推送能力缺失时回退 `platform.getPermission("notifications")`。
  2. **已允许 / 已拒绝 / 受限 / 不可请求**：不弹系统框、不展示任何 App 界面；检查/写入状态后静默通过并按先前 `probe1` 结果分叉（成功 → `done` 写 `completed`；失败 → `probe2`）。
  3. **`notDetermined && canRequest`**：直接触发系统通知权限授权弹窗：
     - 有推送控件：必须走 D31 门控 `pushSetEnabled(true)` / `push_set_enabled` 触发系统通知授权弹窗（不得裸调 `permission_request("notifications")`）；
     - 推送能力缺失：回退 `platform.requestPermission("notifications")` 触发系统通知请求。
     - **请求 deadline**：D31 `pushSetEnabled(true)` 与回退 `platform.requestPermission("notifications")` 均设 `NOTIFY_REQUEST_DEADLINE_MS = 30000`（30 s）。
     - **超时处理**：30 s 未返回后不再等待，重读 `pushStatus()` / `getPermission("notifications")`：已 granted/denied 按真实结果处理；否则 `notifyResolved("timeout")` 映射 unknown/canRequest=false，按「暂不开启」写 D31 处理态（dismiss 语义，不记 denied）并按先前 `probe1` 结果继续（成功 → `done`；失败 → `probe2`）。迟到结果/回调不驱动状态机、不再弹系统框。
     - 系统弹窗返回后无论允许/拒绝/取消/超时均按先前 `probe1` 结果继续：`probe1` 成功 → `done` 写 `completed`；`probe1` 失败 → `probe2`（不阻塞）。
  4. 完成后（含允许/拒绝/跳过/超时或静默通过）按结果写入既有 `keel.pushPrompt.v1` 强/弱提示处理态，避免聊天列表再次弹 D31 强/弱提示；不维护第二套通知状态。
- **无障碍/系统边界**：系统通知弹窗由 OS 提供并管理焦点/无障碍；App 不仿绘系统弹窗、不显示第二层说明；`notify` 期间 App 仍处于统一检查 overlay，退后台保留待恢复状态。

### 4.3 「开启网络访问」界面（`networkGuide`）

- **触发**：第二次健康检查仍失败（登录后统一检查的最终网络引导）。
- **形态**：复用现有中性弹层规范 `.sheet-wrap.network-modal` + `.sheet.network-dialog.is-ios`（iOS 居中 320px，Android 底部/居中按既有 `.sheet` 规则），覆盖在空 Chats 上；无危险色。
- **内容（zh / en）**：
  - 标题：`开启网络访问` / `Turn on network access`
  - 正文：`Keel 需要联网来收发消息和同步。请允许 Keel 使用无线数据，然后返回重试。` / `Keel needs network access to send messages and sync. Allow Keel to use wireless data, then come back and try again.`
  - 路径提示（iOS）：`设置 → 蜂窝网络 → Keel → 无线数据 → WLAN 与蜂窝网络` / `Settings → Cellular → Keel → Wireless Data → WLAN & Cellular Data`（**待真机核对系统项名称**，见 §8）
  - 路径提示（Android）：`设置 → 应用 → Keel → 流量使用（因机型而异）` / `Settings → Apps → Keel → Data usage (varies by device)`
  - 按钮（垂直主次或 Android 风格按既有约定）：
    - 主 `前往设置` / `Open Settings` → 调用既有 `openAppSettings("network")`；**跳转期间禁用/`aria-busy` 防重复**；返回 `true` 后置 `settingsReturnPending = true`，保持本界面等待下一次 App 回到 active 时静默复检一次（不伪造已授权/立即关闭）；返回 `false`/抛错不置位、保留本界面并可重试（可按技术设计显示中性错误提示）
    - 次 `重试` / `Retry` → **离开本界面进入 `probe2`**（全屏「正在确认网络连接」检查界面，全新 5 s 窗口），不是界面内原地探针；`probe2` 成功 → `done`（写 `completed`），仍失败 → 回到 `networkGuide`
    - 文字/次按钮 `稍后` / `Later` → 结束统一检查流程 → `done`（写 `completed`，回到空 Chats；不声称网络已可用，也不阻塞本地使用）
- **从设置返回**：仅当 `settingsReturnPending === true` 且下一次 App 回到 active 时触发一次静默复检（约 300 ms 去抖、单飞；`rechecking` 子态，不显示整页 spinner；按钮可短暂忙碌态）；成功 → 清除标志并进入 `done`（写 `completed`）；失败/命令错误 → 清除标志、留在本界面（静默刷新，不循环弹系统提示、不自动再弹）。未点「前往设置」时（false/抛错）或用户经控制中心/通知栏/后台切回 active 均不触发探针。
- **无障碍**：`role="dialog" aria-modal="true" aria-labelledby`，焦点陷阱、初始焦点在「稍后」或主按钮按既有 dialog 规范（沿用现有 `NetworkUnreachableDialog` 的 useDialogFocus 行为）、Esc/Android 返回 = 稍后、遮罩点击按既有规范不误触；按钮热区 ≥44pt/48dp。
- **网络恢复后**：不在此界面显示登录/同步等后台细节；由退出后既有登录/聊天逻辑继续。

### 4.4 统一检查「权限设置」列表页（已删除）

- **最终口径**：0.3.51 的「权限设置」列表页为错误设计，**整个页面删除**：不再有 `permissions` 阶段、不再展示新消息通知/网络/录音与麦克风/相机列表、不再提供「继续」按钮或 `permissionsDone` 事件；统一检查页相关 UI/测试与文案全部移除。
- 统一检查在 `probe1` 结束后（成功或失败）直接触发系统通知权限授权弹窗（§4.2），不集中申请麦克风/相机/相册；麦克风/相机只在真正使用时弹系统授权，相册走系统照片选择器。
- 权限管理统一收口到 设置 → 应用权限（§4.5），不在登录后流程重复展示权限列表。

### 4.5 权限中心（Settings → App permissions）

> **口径**：保留为设置内的管理入口（不随统一检查列表页删除）；相册行按用户口径删除；网络行无状态纯跳转；所有权限行统一二态，Face ID 二态 + 保留「管理」。

- **入口**：Settings → General → App permissions；
  - iOS 行顺序：`新消息通知 → 网络 → 录音与麦克风 → 相机 → Face ID`
  - Android 行顺序：`新消息通知 → 网络 → 录音与麦克风 → 相机`
  - **双端均不显示相册行/相册说明行**（删除「相册」行及对应旧说明行）；聊天选图仍使用系统照片选择器（PHPicker / Photo Picker），无运行时权限、不占行。
- **所有权限行统一二态（On / Off）**：
  - 新消息通知、录音与麦克风、相机（以及 iOS Face ID 行；Face ID 仍保留右侧「管理」入口）右侧只显示 `已开启 / On`（内部已允许，只读，无 chevron）或 `未开启 / Off`（其余全部内部状态，可点击，带 chevron）；UI 上不得出现「已允许/未询问/已拒绝/受限/未知/Allowed/Not asked/Denied/Restricted/Unknown」等系统术语。内部状态仍用于动作判定，只是不展示。
  - 二态映射：通知内部 granted/limited → 已开启；麦克风/相机内部 granted → 已开启；Face ID 内部 granted → 已开启；其余全部内部状态 → 未开启。
  - 点击通知「未开启」按内部真实状态走既有开启流程：未询问且可请求 → D31 门控 `pushSetEnabled(true)` / `push_set_enabled`（能力缺失回退 `requestPermission("notifications")`）；已拒绝/受限/未知/不可请求 → `openAppSettings("notifications")`。
  - 点击麦克风/相机「未开启」：内部未询问且可请求 → `platform.requestPermission(kind)` 弹系统授权；已拒绝/受限/未知/不可请求 → `openAppSettings("app")`；已开启只读。
  - Face ID 行（仅 iOS）：二态显示 + 「管理 / Manage」+ chevron；「管理」/整行进入 Settings → Security → Lock & password，不弹 Face ID 认证框、不调用认证、不提供请求。
- **「网络 / Network」纯跳转行（双端均显示）**：
  - **位置**：新消息通知之后、录音与麦克风之前（iOS / Android 相同）。
  - **行内容**：左图标（内联 SVG 网络/地球图标）+ 名称 `网络 / Network`；名称下 12px muted 副文案显示路径提示（iOS：`在 设置 → 蜂窝网络 → Keel → 无线数据 中调整` / `Adjust in Settings → Cellular → Keel → Wireless Data`；Android：`在系统应用设置或流量使用中调整（因机型而异）` / `Adjust in system app settings or data usage (varies by device)`）；右侧主文案 `前往设置 / Open Settings`（accent-ink 动作文字，**不是状态**）+ chevron；**不显示当前状态、不渲染状态列、不得出现「未知 / 已允许 / 已拒绝」**。整行 `button` 可点，热区 ≥64。
  - **点击行为**：iOS `openAppSettings("app")` → Keel 的 App 系统设置页（公开 API 不能直达无线数据子页；路径提示引导到 设置 → 蜂窝网络 → Keel → 无线数据，系统项中文名称待真机核对）；Android `openAppSettings("app")` → 现有 `ACTION_APPLICATION_DETAILS_SETTINGS` 应用详情页（不新增 target/bridge/权限读取）；点击单飞防重复（`aria-busy` / disabled），返回 `false`/抛错按权限中心既有行内错误可重试；返回前台无需读取/刷新本行状态。`networkGuide` 的「前往设置」沿用 `openAppSettings("network")`（双端与 `"app"` 落同一页面），文案口径保持一致。
  - **平台事实**：网络权限无法像系统权限一样可靠读取状态，因此该行只作为系统设置跳转入口，不伪造状态、不探测、不保存网络结果。
- **返回与反馈**：进入页面只读，不自动弹系统权限框/D31 弹层；从系统设置返回或回前台重读真实权限并就地刷新为二态（网络行不读状态）；请求/跳转期间 `aria-busy` 防重复；**不循环请求**。
- **文案清理**：删除任何引导期网络说明/`cellularData` 相关文案与概念；权限中心不出现「引导期」「首次说明卡」文案，也不出现相册行/相册说明行文案；通知权限仍走 D31 门控与 §2.17 频控（统一检查已处理过强提示时，聊天列表不再重复弹强/弱提示）。
- **使用中权限**：
  - 扫码/拍照、录音入口在真正使用时检查对应权限：`notDetermined` 且可请求 → 触发系统授权弹窗；`denied/restricted` → 入口说明 + 前往设置；`allowed` → 继续；相册始终使用系统照片选择器，不请求整库权限、不占权限中心行。
  - 会员门槛先于权限（既有口径保留）。
- **无障碍**：整行 `button`（信息行 `div`），不嵌套交互元素；焦点环 2px `--focus-ring`；Dynamic Type 不截断状态；`prefers-reduced-motion` 下无脉冲/动画。

---

## 5. 双语文案（zh-Hans / en）

| 用途 / 键（建议） | zh-Hans | English |
|---|---|---|
| 流程标题（probe1） `permissionSetup.checkingNetwork` | 正在检查网络连接 | Checking your network |
| 辅助句 `permissionSetup.checkingNetworkHint` | 如果系统询问，请选择允许。 | If your system asks, choose Allow. |
| 第二次检查标题 `permissionSetup.checkingNetworkAgain` | 正在确认网络连接 | Confirming your connection |
| 通知权限授权弹窗（系统 OS 提供，不仿绘、不新增 App 文案） | —（系统弹窗，由 OS 呈现） | — (OS-owned prompt) |
| 网络界面标题 `permissionSetup.networkTitle` | 开启网络访问 | Turn on network access |
| 网络界面正文 `permissionSetup.networkBody` | Keel 需要联网来收发消息和同步。请允许 Keel 使用无线数据，然后返回重试。 | Keel needs network access to send messages and sync. Allow Keel to use wireless data, then come back and try again. |
| 平台路径 iOS `permissionSetup.iosPath` | 设置 → 蜂窝网络 → Keel → 无线数据 → WLAN 与蜂窝网络 | Settings → Cellular → Keel → Wireless Data → WLAN & Cellular Data |
| 平台路径 Android `permissionSetup.androidPath` | 设置 → 应用 → Keel → 流量使用（因机型而异） | Settings → Apps → Keel → Data usage (varies by device) |
| 按钮 `permissionSetup.openSettings` | 前往设置 | Open Settings |
| 按钮 `permissionSetup.retry` | 重试 | Retry |
| 按钮 `permissionSetup.later` | 稍后 | Later |
| 权限中心权限名 | 新消息通知 / 网络 / 录音与麦克风 / 相机 / Face ID | Notifications / Network / Recording & microphone / Camera / Face ID |
| 权限行状态（所有权限行统一二态） `permission.on` / `.off`（可复用 notificationsOn/Off） | 已开启 / 未开启 | On / Off |
| 网络行名称/动作 `permission.network.title` / `.openSettings` | 网络 / 前往设置 | Network / Open Settings |
| 网络行副文案 iOS | 在 设置 → 蜂窝网络 → Keel → 无线数据 中调整 | Adjust in Settings → Cellular → Keel → Wireless Data |
| 网络行副文案 Android | 在系统应用设置或流量使用中调整（因机型而异） | Adjust in system app settings or data usage (varies by device) |
| Face ID 管理动作 `permission.action.manage` | 管理 | Manage |
| 复检仍失败提示（可选轻 toast） | 仍无法连接网络 | Still can’t connect |
| 设置返回成功提示（可选） | 网络已恢复 | Network is available again |

> 已删除文案键：权限设置页标题/说明/继续（`permissionSetup.title` / `.footer` / `.continue`）及自绘通知说明步骤/权限列表页相关键，随 `permissions` 页一起移除；不再实现。

> 文案核对待办：iOS 设置路径系统项中文名称（`无线局域网与蜂窝网络` vs `WLAN 与蜂窝网络`，英文 `WLAN & Cellular Data` 一并核对）待真机核对；核对前原型以现有路径展示并标注「系统项名称待真机核对」。

> 文案原则：系统网络权限相关句不出现「权限」（沿用既有中性口吻，避免被理解为系统已明确拒绝）；不承诺系统弹窗必然出现；不出现「引导期」「内部测试」等词；英文使用句式大小写（sentence case），中文使用「」。final i18n 键名由实现批按 `i18n.ts` 结构定，本表供对齐。

---

## 6. 双端差异与平台事实

- **iOS**：系统无线数据权限只能通过真实请求触发系统弹窗；本流程第一次 `GET /v1/health`（5 s，未鉴权，任意 HTTP 响应算可达）即第一次真实网络请求；随后无论第一遍成功或失败都进入通知权限步骤（需要时弹系统通知授权弹窗并等待作答）；第一遍失败才做第二遍 `/v1/health`，第二遍仍失败才显示「开启网络访问」。`cellularData` / `CTCellularData` 不再读取或判定；`getPermission("cellularData")` 不再用于 UI 展示/流程（由技术设计明确清理范围）。iOS 设置路径名称待真机核对。
- **Android**：无 `cellularData` 弹窗概念；`/v1/health` 第一遍成功→通知检查后结束、失败→通知检查后第二遍；仍失败则「开启网络访问」引导（路径因机型而异）；通知走 D31 门控，相机/麦克风权限弹窗按系统规范，只在真正使用时触发。
- **相册（双端）**：PHPicker / Photo Picker；权限中心不占行（不显示相册说明行），统一检查不涉及相册，不新增相册运行时权限声明/请求；聊天选图始终走系统选择器。
- **Face ID**：不进入统一检查；仍在 Settings → Security → Lock & password 管理，App permissions 保留 Face ID 行（仅 iOS 支持设备；二态显示 + 保留「管理」入口，点击进入锁与密码，不弹 Face ID 认证框）。

---

## 7. 无障碍、视觉与验收要点

- 全部按钮/行热区 iOS ≥44pt、Android ≥48dp；行高 ≥64；焦点环 2px；焦点陷阱与返回键语义正确；状态不只靠颜色（纯文字）；Dynamic Type 支持；浅/深色 D32 token 对比 ≥4.5:1；`prefers-reduced-motion` 降级动画；不仿绘系统权限弹窗/系统设置页。
- 不使用 emoji；内联 SVG 图标（24 viewBox、stroke 1.75）。

**验收要点（UI 层）**

1. 引导期（创建身份与导入身份）全程无任何权限说明卡/系统权限请求/自家网络提示、不读权限；创建/导入成功进入空聊天列表；旧 `OnboardingNetworkPrompt` 与 cellularData 判定彻底移除（含文案/测试/文档）。`Onboarding.onComplete` 写/保留同地址 `pending`；仅同地址 `pending` 首次进入 Chats 触发一次；已有身份（无 pending，含切到另一已有身份）不触发；中断后同地址再进从 `probe1` 重新开始；完成写 `completed` 永不重复；擦号/删号/清除应用数据删除 `keel.permissionGuide.v1`；损坏/非法 JSON 不触发且下次写入覆盖修复；存储异常降级进程内。
2. 首次进入 Chats（同地址 pending）：显示统一权限检查；**无任何自定义权限列表页**；`probe1` 成功或失败都进入 `notify`：通知 `notDetermined && canRequest` 时直接触发系统通知权限授权弹窗（D31 `pushSetEnabled(true)`，能力缺失回退 `requestPermission("notifications")`；30 s deadline；无 App 自绘说明弹层、无「开启通知/暂不开启」自绘界面），通知已允许/已拒绝/受限/不可请求时不弹系统框静默跳过；通知检查结束后 `probe1` 成功 → `done` 写 `completed` 回空 Chats，`probe1` 失败 → 进入 `probe2`。超时分支：30 s 未返回重读权限，已 granted/denied 按真实结果；否则 `timeout` 映射 unknown/canRequest=false、按暂不开启写 D31 处理态并按先前 `probe1` 结果继续；迟到结果忽略。
3. `probe1` 失败时通知检查后才进入 `probe2`：`probe2` 成功 → `done`（写 `completed` 回空 Chats）；仍失败显示「开启网络访问」界面（前往设置/重试/稍后）：仅点击前往设置且 `openAppSettings("network")` 返回 `true` 后置 `settingsReturnPending`，等下一次 App active 静默复检一次（300 ms 去抖、单飞），成功→`done` 写 `completed`、失败清除标志留在本界面；false/抛错或未点前往设置的任意切后台/控制中心/通知栏返回 active 不触发探针；重试重新 probe2（成功→`done` / 失败留本页）；稍后→`done` 写 `completed` 回空 Chats。不再进入任何权限列表页。
4. 统一检查不申请麦克风/相机/相册：不出现麦克风、相机、相册权限行；麦克风/相机只在真正使用入口触发系统授权弹窗（未询问可请求→系统框；已拒绝/受限→入口说明+前往设置）；相册始终系统照片选择器、不请求整库权限。
5. 权限中心 App permissions（设置入口保留）为极简列表，**不含相册行/相册说明行**；含无状态「网络 / Network」行（位于新消息通知之后、录音与麦克风之前；不显示状态列）；新消息通知、录音与麦克风、相机及 iOS Face ID 行统一只显示「已开启 / 未开启」二态（无「已允许/未询问/已拒绝/受限/未知」等术语；Face ID 保留「管理」进入锁定与密码）；点击未开启按内部状态走 D31 门控/系统授权/跳设置；网络行右侧主文案「前往设置 / Open Settings」+ chevron，iOS/Android 点行 `openAppSettings("app")`（单飞/失败可重试/返回不读状态）；无 cellularData 文案残留；无旧相册说明别名残留；通知 D31 门控不被绕过，统一检查已处理通知后聊天列表不再重复弹 D31 强/弱提示（口径见技术稿）。
6. 浅深色、zh/en、375×812 / 390×844、iOS/Android、reduced-motion、焦点/读屏检查通过；中英文案符合 §5（含 iOS 设置路径待真机核对标注）；无旧权限设置列表页残留（代码/文案/测试/原型）。

---

## 8. 已定稿口径（主 PM 转用户 2026-12-22 最终定稿）

以下均已定稿，UI/原型已按此更新；评审按此核对，不再逐项请用户确认：

1. **触发范围（Q1，方案 B）**：`keel.permissionGuide.v1` 单条 `{version:1, address, state:"pending"|"completed", updatedAt}`；仅在创建/导入成功（`Onboarding.onComplete`）时写/保留同地址 `pending`（同地址已 `completed` 则保持，不重复）；仅同地址 `pending` 首次进入聊天列表触发一次；流程结束改 `completed` 同地址永不重复；已有身份无 pending（升级老用户/切换另一已有身份）不触发；新身份中途锁屏/强杀/会话失效保留 pending，下次同地址进入重新从 `probe1` 开始（不持久化半途阶段）；擦号/删号/清除应用数据显式删除该键；损坏/非法 JSON 视为无标记并覆盖修复，存储异常静默降级进程内。
2. **相册（Q2）**：相册不占权限中心行、不进入统一检查；聊天选图仍使用系统照片选择器（PHPicker / Photo Picker），不申请整库权限；使用中按系统选择器实际行为，不新增整库权限请求。
3. **相机/麦克风（Q3，最终口径）**：不在登录后统一检查页集中申请/展示行；只在真正使用时检查并弹系统授权弹窗；已拒绝/受限时入口说明 + 前往设置；不自动连弹。
4. **`networkGuide`（Q4，最终口径）**：`networkGuide` 稍后 → `done` 写 `completed` 回空 Chats；重试 → 全屏 `probe2`（全新 5 s，成功→`done`，失败→`networkGuide`），非原地探针；「前往设置」返回 `true` 后置 `settingsReturnPending`，仅下一次 active 静默复检一次并清标志，成功→`done`，失败留本页；false/抛错/未点前往设置的 active 返回不触发探针。
5. **无线数据路径未解决时是否允许完成（Q5）**：允许，不阻塞本地功能；运行期联网失败仍由既有中性网络提示兜底。
6. **解锁后既有 `NetworkUnreachableDialog` 与 Bug 6（Q6）**：保留 probe 驱动的中性弹框、持久频控、`markNetworkReady`、前往设置返回语义；去掉 cellularData / wirelessPromptPending 依赖；新 `networkGuide` 仅在统一检查第二次失败出现。
7. **`PermissionKind` 中 `cellularData` 契约（Q7）**：暂保留契约枚举、UI/壳停止使用；后续统一清理批次再评估。
8. **完成标记归属（Q8）**：按账号地址持久化单条 `{version:1,address,state,updatedAt}`（localStorage `keel.permissionGuide.v1`）；擦号/删除账号/清除应用数据调用 `clearPermissionGuideState` 显式删除（localStorage 不随 vault 擦除自动清空）；JSON 损坏/字段非法/版本不符视为无标记（不触发，下次写入覆盖修复）；存储异常静默降级进程内。
9. **权限中心网络行（Q9，最终口径）**：双端 App permissions 保留纯跳转「网络 / Network」行，位于新消息通知之后、录音与麦克风之前；**不显示状态**，右侧主文案「前往设置 / Open Settings」+ chevron，副文案注明调整路径；点击 iOS 走 `openAppSettings("app")` → Keel App 系统设置页（路径提示 设置 → 蜂窝网络 → Keel → 无线数据，系统项名待真机核对），Android 走 `openAppSettings("app")` → 应用详情页（`ACTION_APPLICATION_DETAILS_SETTINGS`，文案注明在系统应用设置/流量使用中调整，因机型而异）；不新增契约/桥接/权限读取；单飞、false/抛错行内错误可重试，返回不读状态；`networkGuide` 的「前往设置」沿用 `openAppSettings("network")`，文案一致。统一检查页不含该行（权限列表页已删除）。
10. **权限中心所有权限行二态（Q10，最终口径）**：权限中心 App permissions 的「新消息通知」「录音与麦克风」「相机」（及 iOS Face ID）行统一只显示「已开启 / On」（已开启，只读）或「未开启 / Off」（其余全部内部状态），不显示「已允许/未询问/已拒绝/受限/未知」等系统术语；点击「未开启」按内部真实状态走既有开启流程（通知未询问可请求 → D31 门控 `pushSetEnabled(true)`，能力缺失回退 `requestPermission("notifications")`；已拒绝/受限/不可请求 → `openAppSettings("notifications")`；麦克风/相机未询问可请求 → `platform.requestPermission(kind)`，否则 `openAppSettings("app")`）；Face ID 二态显示 + 保留「管理」进入锁定与密码；动作判定/持久态不变；i18n 统一通用二态键，移除 UI 行对 `permission.status.*` 的渲染使用/死键。
11. **已作废：Q11 统一检查权限设置列表页**：旧 v3/Q11 的「权限设置」四行页（通知/网络/麦克风/相机）、`permissions` 状态、`permissionsDone`/`permissionAction`/`permissionStateRefresh`、以及相关权限页文案/测试全部作废并从实现移除；不再在任何健康检查成功后进入该页。
12. **最终统一检查流程（覆盖 Q11，主 PM/用户 2026-12-22 定稿 + 后续指正）**：引导期零权限提示/无说明卡/不读权限；成功后进空聊天列表。登录后统一检查无任何自定义权限列表页，只包含一次网络健康检查 + 必要时系统通知授权弹窗：第一次 `/v1/health` 成功 → 直接触发系统通知权限授权弹窗（D31；未询问弹系统框，已拒绝/受限/已允许/不可请求跳过；30 s deadline/超时重读/迟到忽略保留）→ 结束；第一次失败 → 系统通知权限授权弹窗 → 第二次 `/v1/health`；第二次成功 → 结束；仍失败 → 「开启网络访问」界面（前往设置/重试/稍后）→ 结束。即通知检查在 `probe1` 后无论成功失败都执行，`probe2` 仅第一遍失败时执行。麦克风/相机/相册只在真正使用时弹系统授权框（相册仍系统照片选择器，不占权限中心行）。设置 → 权限中心保留管理行：新消息通知 / 网络 / 录音与麦克风 / 相机 / Face ID；所有权限行二态「已开启 / 未开启」，网络行无状态「前往设置」，Face ID 保留「管理」。所有结束路径写 `completed`；中断保留 `pending` 下次从 `probe1` 恢复。
13. **仍需真机核对的文案细节**：iOS 设置路径中文名称 `无线局域网与蜂窝网络` vs `WLAN 与蜂窝网络`（英文 `WLAN & Cellular Data` 一并核对）；核对完成前不写死实现；原型按现有路径文案展示并标注待核对。
