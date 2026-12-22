# 权限与引导期网络重设计（技术设计）

> 日期：2026-12-22
> 依据：用户口述定稿 `_meta/permission-redesign-20261222.md`
> 分工：本文为总架构师负责的技术侧设计（状态机/时序/接口与复用/双端差异/废止清单/测试验收）；UI 布局、高保真原型与 en/zh-Hans 文案由 Steven 负责，见 `docs/design/permission-redesign-ui-20261222.md` 及更新后的 `docs/design/permissions-hifi-20261220.html` / `.md`（互相引用）。
> 状态：设计定稿（主 PM 2026-12-22 裁决：Q1–Q10 全部定稿；Q9 用户新增「权限中心网络行」见 §5.5；用户后续补充：相册无需授权不占权限中心行（§5.3/Q2）、权限中心通知行二态文案「已开启/未开启」（§5.2/Q10）；Q3/Q4/Q9/Q10 及关键流程已按下方 Q13 最终定稿修正，以 Q13 为准）。**2026-12-22 最终定稿（Q13，主 PM 转用户指正后的唯一权威口径，覆盖 Q11/Q12 及此前全部中间口径）**：**取消统一检查自定义「权限设置」列表页及 `permissions` 阶段/事件/行动作**；登录后统一检查（逐项系统弹窗，无权限列表页）：
- ① `probe1`（`/v1/health`）成功 → **继续权限检查**：进入 `notify` 做消息推送权限检查（仅未询问且可请求时直接触发系统通知授权弹窗 D31，不再展示自绘说明步骤；已允许/已拒绝/受限/不可请求跳过）→ `done` 结束并写 `completed`；
- ② `probe1` 失败 → `notify`（同上直接系统通知授权弹窗）→ `probe2`；`probe2` 成功 → `done` 写 `completed`；仍失败 → `networkGuide`（「开启网络访问」：前往设置/重试/稍后）→结束并写 `completed`；
30s 通知 deadline、pending/completed 触发恢复、`settingsReturnPending` 静默复检保留；麦克风/相机/相册只在真正使用时弹系统授权框；设置→权限中心保留管理行（新消息通知/网络/录音与麦克风/相机/Face ID；权限行二态「已开启/未开启」；网络行无状态「前往设置」；Face ID 保留管理）。详见 §2/§3/§5.2/§5.3/§5.5/§10 Q13。Q11/Q12 中间口径（含 Q12 的「probe1 成功直接 done 不请求通知」）已被 Q13 覆盖作废；实现以当前工作树 union Q12 落盘状态为基线做 Q13 最小调整（probe1Ok 后走 notify，再按来源决定 done/probe2）。已与 Steven 对齐阶段名/事件名与主要交互；评审修订已纳入 Rhea P1/P2、bob P1/P2 与 Vera 意见（2026-12-22）：触发资格/中断恢复采用「创建/导入成功时持久化 pending、完成后 completed、擦号清除」口径（§3.2/Q1/Q8），通知请求增加 30s deadline 与超时后重读/降级（§5.2/§7），回前台复检仅限 `openAppSettings` 返回 true 后（§2.3/§7），明确各阶段返回/关闭与 `autoPromptStore` 互锁（§3.2/§8），删除覆盖文档残留生效旧口径（Steven 同步）。本文不包含实现代码。
> 替代关系：替代既有 `docs/design/network-permission-ux.md` §14（引导期单说明卡 `OnboardingNetworkPrompt`）与基于 `cellularData` / `CTCellularData` 的判定方案（含 0.3.50 相关缺陷修复方向）。§15（Bug 6 解锁后网络提示）中与 `cellularData` 相关的部分按 §8 处置，其余部分按 §8 评估保留。

---

## 1. 目标与非目标

### 1.1 目标

1. **引导期零权限打扰**：创建身份 / 导入身份全过程不检查权限、不弹任何系统或自家权限提示；输入法触发的系统网络权限请求不处理、不引导。创建或导入成功后默认进入聊天列表（空列表）。
2. **进入聊天列表后统一一次权限检查（无自定义权限列表页）**：
   - 先做网络健康检查（`GET /v1/health`）。
   - 第一次成功 → **继续权限检查**：系统通知权限授权步骤（`notify`：仅通知未询问且可请求时直接触发系统通知授权弹窗 D31；已允许/已拒绝/受限/不可请求则跳过；30s deadline）→ 结束（写完成标记）。
   - 第一次失败 → 同样进行系统通知权限授权步骤（`notify`，条件/弹窗/30s deadline 同上）→ 再做第二次网络健康检查（`probe2`）。
   - 第二次成功 → 结束（写完成标记）；第二次仍失败 → 展示「开启网络访问」界面（前往设置/重试/稍后）→ 结束（写完成标记）。
   - **不存在任何自定义权限列表页，也不在统一检查中申请麦克风/相机**；相册无需权限、仍使用系统照片选择器；麦克风/相机/相册只在真正使用时检查并弹系统授权框。
3. **使用中权限不变**：麦克风、相机在真正使用时再检查并弹系统授权界面；相册始终使用系统照片选择器（无需系统授权）；设置→权限中心保留管理入口。
4. **废止旧方案**：移除引导期 `OnboardingNetworkPrompt` 说明卡与 `cellularData` / `CTCellularData` 判定依赖。

### 1.2 非目标 / 不做

- 不把网络状态伪装成可在系统设置里直接开关的运行时权限；无线数据权限只能通过真实健康检查探测。
- 不修改运行期契约命令表（不复用/新增内核命令，不改变 `CONTRACT_VERSION`）。
- 不新增服务端接口（只用既有未鉴权 `GET /v1/health`）。
- 不引导/伪造系统弹窗；系统授权弹窗只能由真实 OS API 在明确用户动作或流程步骤中触发。
- 不在本设计里改变使用中媒体捕获的业务逻辑（只核对与补齐权限入口一致性）。

---

## 2. 总览流程

### 2.1 阶段定义（与 Steven UI 原型的阶段名一致）

| 阶段 | 状态名 | 说明 |
|---|---|---|
| 未进入/不展示 | `permissionSetupIdle` | 未触发，或已完成/已跳过（不渲染引导层） |
| 第一次网络健康检查 | `probe1` | 调 `network_probe`（`GET /v1/health`，≤5s）；UI 显示轻量进度 |
| 通知权限系统授权步骤 | `notify` | `probe1` 成功**或**失败后均自动检查消息推送权限：仅未询问且可请求时直接触发系统通知授权弹窗（D31；能力缺失回退平台请求），不展示自绘说明步骤/按钮；其他状态（已允许/已拒绝/受限/不可请求）静默跳过；30s deadline；结果后：来源 `probe1Ok`→`done` 写 `completed`，来源 `probe1Fail`→`probe2` |
| 第二次网络健康检查 | `probe2` | 仅 `probe1Fail` 且通知步骤完成后发起一次独立健康检查（≤5s，全新 deadline） |
| 开启网络访问界面 | `networkGuide` | 第二次仍失败时展示的引导界面（前往设置/重试/稍后）；含 `rechecking` 子态（返回前台静默复检中）；前往设置返回 true 后等待 active 复检，重试成功/复检成功/稍后或关闭 → `done` 写 `completed` |
| 完成 | `done` | `notify`（来源 `probe1Ok`）、`probe2Ok` 或 `networkGuide` 稍后/返回/设置复检成功/重试成功；写完成标记并关闭引导层 |

> 注：`permissionSetupIdle`/`done` 不渲染 UI；`probe1`/`probe2` 为短暂忙碌态（UI 轻量进度由 Steven 设计）；`notify` 阶段不渲染 App 自绘说明页/权限行/次级「暂不开启」按钮，只有系统通知授权弹窗（可由 Steven 提供轻量背景/进度，不得仿绘系统弹窗）；`networkGuide` 的 `rechecking` 为子态，不单独成为阶段。**无 `permissions` 阶段、无自定义权限列表页**（Q13）。

### 2.2 主流程

```
引导期结束（创建/导入成功 + 第 4 步昵称完成）——全程零权限提示/零检查
  └─ 进入聊天列表（空态）
       └─ 满足触发条件（首次、该身份未完成）→ setupStart
            │
            ▼
       probe1
            ├─(probe1Ok: 可达) → notify ──(notifyResolved)──▶ done（写 completed）
            │
            └─(probe1Fail: 失败/命令错误) → notify（仅未询问且可请求→直接触发系统通知授权弹窗 D31；否则跳过；30s deadline）
                                                 │ notifyResolved（任意结果）
                                                 ▼
                                            probe2 ──(probe2Ok: 可达)──▶ done（写 completed）
                                                 │ (probe2Fail: 仍失败)
                                                 ▼
                                            networkGuide（「开启网络访问」：前往设置 / 重试 / 稍后）
                                                 ├─ 重试 → probe2（检查界面，全新 5s）──(probe2Ok)──▶ done（写 completed）
                                                 │                                        └(probe2Fail)→ networkGuide
                                                 ├─ 前往设置返回 ──(appActiveRecheck 成功)──▶ done（写 completed）
                                                 │                  └(复检失败/命令错误)──▶ networkGuide（清除标志，不自动再探）
                                                 ├─ 稍后 / 系统返回 / 关闭 ──▶ done（写 completed，不声称网络已可用）
                                                 └─ 前往设置返回 false/错误 → 留在 networkGuide（提示可重试，不置位）
```

### 2.3 每个阶段的精确语义

1. **第一次网络健康检查（`probe1`）**
   - 调用既有 `core.networkProbe()`（内核 `network_probe` → `GET {baseUrl}/v1/health`，未鉴权、无 body、无业务副作用；任意 HTTP 响应视为可达；DNS/TLS/连接/超时（5s）视为不可达）。
   - 命令错误/Promise reject 也按 `probe1Fail` 处理。
   - `probe1Ok`（可达）：**继续权限检查**，进入 `notify`（记录来源 `probe1Ok`）；通知权限步骤结束后 → `done` 写 `completed`（跳过 `probe2`/`networkGuide`）。
   - `probe1Fail`：进入 `notify`（记录来源 `probe1Fail`）；通知步骤结束后进入 `probe2`。
2. **通知权限系统授权步骤（`notify`）**
   - **进入时机（Q13）**：`probe1Ok` 与 `probe1Fail` 两条路径都会进入 `notify`；状态机内部记录 `notifySource: "probe1Ok" | "probe1Fail"`（或等价 continuation 字段），仅用于 `notifyResolved` 后的去向，不做持久化。
   - 读取消息推送/通知权限（优先 D31 权威源 `core.pushStatus()`，能力缺失时回退 `platform.getPermission("notifications")`；可请求性按 `permissionCenter.ts` 的 `canRequestPermission("notifications", …)` 语义：`supported && canRequest && status === "notDetermined"`）。
   - **仅当权限为未询问（`undetermined`/`notDetermined`）且可请求时**：直接自动触发系统通知授权弹窗（不展示 App 自绘的说明页/「开启通知/暂不开启」步骤，不仿绘系统弹窗）：
     - 有推送控件时必须走 D31 路径 `core.pushSetEnabled(true)`（经共享 `pushPrompt` 门控状态同步 `push.enabled` / token）；能力缺失时才回退 `platform.requestPermission("notifications")`。不得在有推送控件时裸调 `permission_request("notifications")`。
     - 请求挂起统一 deadline `NOTIFY_REQUEST_DEADLINE_MS = 30000`；超时后操作 token 失效并重读状态：超时后重读时若已变为 granted/denied 则按真实结果，否则按 §7 映射为 `notifyResolved("timeout")`；随后按来源继续后续阶段（`probe1Ok`→`done`；`probe1Fail`→`probe2`），不再次弹系统框，迟到结果忽略。
   - 若已允许：不弹系统框，直接 `notifyResolved("granted")`；来源 `probe1Ok` → `done` 写 `completed`，来源 `probe1Fail` → `probe2`。
   - 若已拒绝/受限/不可请求/能力缺失：不弹系统框，直接 `notifyResolved("denied"|"unavailable")`；去向同上（`probe1Ok`→`done`；`probe1Fail`→`probe2`）。
   - 结果映射：系统返回 granted→`notifyResolved("granted")`；denied→`"denied"`；30s 超时且重读仍为未询问/不可读/平台 timedOut→`"timeout"`（内部 `unavailable`、`canRequest=false`，不记 denied）；系统关闭/划走/无结果按平台结果映射为 `"skipped"`/`"unavailable"`；**全部结果均完成 `notify` 并进入对应去向**（来源 `probe1Ok`→`done` 写 `completed`；来源 `probe1Fail`→`probe2`）。
   - 本步骤不被通知结果阻断：来源 `probe1Ok` 时无论允许/拒绝/超时/跳过/不可用均写 `completed` 结束；来源 `probe1Fail` 时均进入 `probe2`。系统框被关闭/滑走按 §7 映射，不循环请求。
   - 与 D31 防重复：本步骤处理完通知权限后，把既有 `keel.pushPrompt.v1` 状态按结果更新（允许 → 强提示视为已处理，如 `recordStrongPromptShown`；拒绝 → `recordStrongPromptDenied`（冷却 7 天）；超时/暂不开启/跳过/不可用 → 按 `dismissStrongPrompt` 语义（`strongShown=true`、ignores+1、冷却 7 天，不记 denied）；已允许/已拒绝/不可请求静默分支同样按当前状态写入相应处理态），确保随后聊天列表不会立即再弹 D31 强提示或弱提示；不得维护第二套通知状态。
   - 时序原因：iOS 首次真实网络请求可能触发系统无线数据提示（且用户阅读/作答可能超过单次 5s 探针 deadline），导致第一次健康检查失败；`probe2` 重新判断真实连通性。
3. **第二次网络健康检查（`probe2`）**
   - 必须新发起一次 `core.networkProbe()`（不复用第一次结果，5s deadline 独立计时）。
   - `probe2Ok`（可达）：说明第一次失败可能为系统弹窗尚未作答/网络暂时未就绪等，进入 `done` 并写 `completed`。
   - `probe2Fail`（仍失败）：进入 `networkGuide`。
4. **开启网络访问界面（`networkGuide`）**
   - 标题/文案/视觉为 Steven 设计的「开启网络访问」界面（中性、不声称「权限被拒绝」，同时覆盖无线数据未允许/系统流量限制与普通不可达）。
   - 动作语义（技术）：
     - **前往设置（`networkOpenSettings`）**：`await platform.openAppSettings("network")`；iOS 打开本 App 设置页（公开 API 限制，不能直达无线数据开关；路径说明按实际系统菜单文案，真机核对）；Android 打开应用详情页（当前双端壳 `"network"` 与 `"app"` 映射到同一系统页面，不新增深链）。返回 `true` 后保持流程在 `networkGuide` 等待回前台；`false`/抛错保留界面并允许重试。与权限中心「网络」行使用同一系统页面跳转语义（见 §5.5）。
     - **返回前台静默复检（`appActiveRecheck`）**：仅当用户点击「前往设置」且 `openAppSettings("network")` 返回 `true` 时置 `settingsReturnPending=true`；此后 App 回 `active` 才自动重新发起一次 `network_probe`（单飞、约 300ms 去抖；`rechecking=true`，期间忽略重复触发）。复检尝试后清除 `settingsReturnPending`；成功（`probe2Ok`）→ `done` 写 `completed`；失败/命令错误 → 留在 `networkGuide`（不循环弹系统提示、不自动再弹；需再次前往设置或点重试才重新复检）。未点「前往设置」或 `openAppSettings` 返回 `false`/抛错时，控制中心/通知栏/切后台等任意 active 恢复均**不**触发探针。
     - **重试（`networkRetry`）**：进入 `probe2`（显示「正在确认网络连接」检查界面，全新 5s 探针）；`probe2Ok` → `done` 写 `completed`；`probe2Fail` → 返回 `networkGuide` 并保留界面。单飞，期间忽略重复点击。
     - **稍后（`networkLater`）/系统返回/关闭**：按主 PM 2026-12-22 最终定稿：**直接结束统一检查** → `done` 写 `completed`（不声称网络已可用；不阻塞本地使用；运行期联网失败仍由既有中性提示/`NetworkUnreachableDialog` 兜底）。
   - 网络界面不是权限弹窗的替代品：不允许伪造系统弹窗或声称已开启权限。
5. **无「其余权限统一检查（`permissions`）」**
   - Q13 延续 Q12 删除统一检查自定义权限列表页、`permissions` 阶段、行快照与逐项引导动作（`permissionAction`/`permissionStateRefresh`/`permissionsDone`/`setupSkip`）；**麦克风、相机、相册不在统一检查中请求或展示**。
   - 麦克风/相机/相册只在真正使用时按 §4.4/§5.3 检查并弹系统授权框；设置→权限中心（`SettingsScreen.tsx`/`permissionCenter.ts`）保留管理入口（通知/网络/麦克风/相机/Face ID；权限行二态「已开启/未开启」+ 网络无状态「前往设置」+ Face ID 保留管理），见 §5.5。

---

## 3. 状态机（共享 UI 控制器）

### 3.1 状态数据（建议）

```ts
type PermissionSetupStage =
  | "permissionSetupIdle"
  | "probe1"
  | "notify"
  | "probe2"
  | "networkGuide"
  | "done";

type NotifyResolution = "granted" | "denied" | "skipped" | "unavailable" | "timeout";

interface PermissionSetupView {
  active: boolean;                 // 是否展示引导层（stage 非 idle/done）
  stage: PermissionSetupStage;
  busy: boolean;                   // 探针/通知请求/打开设置/复检进行中
  rechecking: boolean;             // networkGuide 的静默复检子态
  settingsReturnPending: boolean;  // 仅 networkOpenSettings 返回 true 后置位，等待下一次 active 复检一次
  notifySource: "probe1Ok" | "probe1Fail" | null; // notify 处理完后去向：probe1Ok→done；probe1Fail→probe2
  error: "probe" | "settings" | null; // 仅 UI 提示用，不阻断（notify 无自绘步骤，无 "notify" 错误态）
}
```

- 无 `permissions` 字段/权限行快照（Q12/Q13 删除统一检查列表页）；权限中心管理行仍复用 `permissionCenter.ts` 的显示/动作模型，不出现第二套权限语义。
- 不向 UI 暴露原始 `cellularData`。

### 3.2 事件与动作

- 外部事件：`setupStart`、`probe1Ok`、`probe1Fail`、`notifyResolved(granted|denied|skipped|unavailable|timeout)`、`probe2Ok`、`probe2Fail`、`networkRetry`、`networkOpenSettings`、`networkLater`、`appActiveRecheck`。
- 无行内权限动作/刷新事件（删除 `permissionAction(kind)`、`permissionStateRefresh`、`permissionsDone`、`setupSkip`）。
- 生命周期：`setupCancel`（锁屏/会话失效/擦号/卸载）。
- **各阶段返回/关闭**：`probe1`/`probe2` 为短暂检查界面（≤5s）无退出按钮，系统返回/手势忽略（仅生命周期 `setupCancel` 可中断并保留 `pending`）；`notify` 仅系统通知授权弹窗（无 App 自绘按钮/次级「暂不开启」），系统弹窗作答或超时后按来源去向：`notifySource=probe1Ok` → `done` 写 `completed`，`notifySource=probe1Fail` → `probe2`（Android 划走/关闭或平台无结果按 §7 映射）；`networkGuide` 系统返回/关闭 = 文字按钮「稍后」→ `networkLater` → `done` 写 `completed`。
- 触发资格（Guard）：仅用户完成「创建身份 / 导入身份」引导（`Onboarding.onComplete` → vault unlocked → `AppTabs` 进入默认 `chats` 标签、聊天列表为空态）时，先写入/保留 **pending** 标记；进入 `chats` 后仅当 `Phase=permissionSetupIdle`、当前会话身份地址与标记地址一致、标记状态为 `pending` 且该标记确由新建/导入成功产生时，才响应 `setupStart`。
- **不触发**：已有身份冷启动/解锁、登录/重登、从另一已有身份切换回来（无 pending）、账户删除流程、scratch/demo 壳（除非显式支持）。升级老用户无标记 → 不触发。若新身份引导未完成（锁屏/进程被杀/会话失效）后再次进入聊天列表：因 pending 标记已持久化，同一地址可恢复触发并从 `probe1` 重新开始；若期间切换到另一已有身份（地址不匹配/无 pending）不触发，切回该新身份时仍可恢复。
- **状态标记 `keel.permissionGuide.v1`**（主 PM 2026-12-22 Q1/Q8 定稿 + 评审 P1-1 修订）：localStorage 单条记录 `{ version: 1, address: string, state: "pending" | "completed", updatedAt: number }`。
  - 新建/导入成功（`Onboarding.onComplete`）时：若同地址已有 `completed` 标记则保持 `completed`（视为已有身份，不重复引导）；否则写入/覆盖 `{address, state:"pending", updatedAt}`；写失败时退化进程内 `pending`（本次会话仍可触发，强杀后不再恢复）。
  - 触发与去重：仅 `state === "pending"` 且地址匹配才触发；完成后把同条记录改为 `state: "completed"`（保留 `address`/`updatedAt`），之后同地址永不再次触发。不做半途阶段持久化（恢复总是从 `probe1` 开始）。
  - 完成写入时机（Q13 最终定稿）：`notify`（来源 `probe1Ok`，任意结果）→ `done`、`probe2Ok`、`networkGuide` 的稍后/系统返回/关闭、设置返回复检成功（`appActiveRecheck` 成功）、重试成功（`networkRetry`→`probe2Ok`）均进入 `done` 并写 `completed`；中途被锁/进程被杀/会话失效不写 `completed`，保留 `pending` 供下次恢复（§3.3 `setupCancel`）；擦号/删除账号/清除应用数据必须调用 `clearPermissionGuideState()` 删除该键（`localStorage` 不会随 vault 擦除自动移除，见 §8.1）。地址变化（重建/导入新身份）在 onboarding 完成时写入新地址 `pending`；切到其他已有身份无 pending 不触发。
  - 损坏/异常：JSON 解析失败、`version !== 1`、`address` 非空字符串校验失败、`state` 非法、`updatedAt` 非数字均视为无标记（不触发），下次写入覆盖修复；`localStorage` 读写/删除抛错静默退化进程内状态，不阻断引导。
- **引导层优先级**：`active` 期间：
  - 不自动打开既有解锁后 `NetworkUnreachableDialog`，不触发 D31 强通知提示或弱通知条（等待引导结束）；
  - **与既有 `networkPermission` 状态级互锁**：引导 `active` 期间暂停运行期 `networkPermission` 自动判定与 `autoPromptStore.spend()` 消耗（不递增 ignores/冷却、不改写其持久状态），避免提示被静默消耗；仅隐藏 UI 不足以保证恢复语义；
  - 若引导外已有 pending 的 `networkPermission` 判定/弹框，不得叠加覆盖引导层；
  - 引导结束（`done`，或 `setupCancel` 退出 active）后解除暂停，按既有运行期机制重新评估/恢复（保留原有持久频控状态；引导 `notify` 对 `keel.pushPrompt.v1` 的写入按 §5.2 独立生效）。

### 3.3 迁移（事件 → 状态）

| 当前阶段 | 事件/条件 | 下一阶段 | 说明 |
|---|---|---|---|
| `permissionSetupIdle` | `setupStart` 且标记为同地址 `pending` | `probe1`（`active=true, busy=true`） | 触发第一次探针；已有身份/无 pending/损坏标记不响应 |
| `probe1` | `probe1Ok` | `notify`（`notifySource="probe1Ok"`） | 可达也继续做消息推送权限检查；读取通知状态，未询问且可请求→直接弹系统通知授权框，否则静默跳过 |
| `probe1` | `probe1Fail` | `notify`（`notifySource="probe1Fail"`） | 读取通知状态；未询问且可请求→直接弹系统通知授权框，否则静默跳过 |
| `probe1` | `setupCancel` | `permissionSetupIdle`（不写完成） | 代际失效丢弃结果 |
| `notify` | `notifyResolved`（任意结果）且 `notifySource="probe1Ok"` | `done`（`active=false`，写 `completed`） | 按结果更新 D31 状态；结束统一检查（不进入 `probe2`/`networkGuide`） |
| `notify` | `notifyResolved`（任意结果）且 `notifySource="probe1Fail"` | `probe2`（`busy=true`） | 按结果更新 D31 状态；发起第二次探针 |
| `probe2` | `probe2Ok` | `done`（`active=false`，写 `completed`） | 结束统一检查 |
| `probe2` | `probe2Fail` | `networkGuide` | 显示开启网络访问界面（若由 `networkGuide` 重试进入，失败回 `networkGuide`） |
| `networkGuide` | `networkRetry` | `probe2`（`busy=true`） | 显示「正在确认网络连接」检查界面，全新 5s 探针；`probe2Ok`→`done` 写 `completed`，`probe2Fail`→`networkGuide` |
| `networkGuide` | `networkOpenSettings` 返回 `true` → `appActiveRecheck` 成功 | `done`（写 `completed`） | 复检单飞、短去抖；期间 `rechecking=true` |
| `networkGuide` | `networkOpenSettings` 返回 `true` → `appActiveRecheck` 失败/命令错误 | `networkGuide` | 静默刷新，不自动再弹系统 |
| `networkGuide` | `networkOpenSettings` 返回 `false`/抛错 | `networkGuide` | 保留界面、提示可重试 |
| `networkGuide` | `networkLater` / 系统返回/关闭 | `done`（`active=false`，写 `completed`） | 结束统一检查；不声称网络已可用 |
| 任意 active 态 | `setupCancel`（锁屏/会话失效/擦号/卸载） | `permissionSetupIdle`（不写 `completed`） | 取消 in-flight、代际 +1；锁屏/会话失效/进程被杀保留 `pending`（下次同地址进入重新从 `probe1`）；擦号/删除账号同步清除标记 |
| 任意 active 态 | 重复 `setupStart` / 重复 active / 重复点击 | 不变 | 单飞/幂等 |

### 3.4 并发、取消与代际

- 每次 `setupStart`/`probe`/`request` 带递增 generation；锁屏、会话失效、擦号、卸载时 generation++ 并取消订阅，旧 Promise 结果一律丢弃，禁止在失效后改状态或写完成标记。
- 探针/通知请求/权限请求/打开设置均单飞：`busy` 期间重复点击/重复 `active` 事件忽略；`openSettings` 额外用 ref 防重入并设 `disabled` + `aria-busy`（加 `mountedRef`/代际守卫避免旧 Promise 误关新界面）。
- 所有依赖（probe、getPermission、requestPermission、pushStatus/pushSetEnabled、openAppSettings、subscribeAppState、storage、timers）注入控制器，便于纯函数单测；React 仅做渲染与订阅。

---

## 4. 时序图（按场景）

### 4.1 第一次健康检查成功

```
Onboarding complete → AppTabs(chats) mounted
  guide.stage = probe1 → core.networkProbe()
    → probe1Ok → stage=notify (notifySource="probe1Ok")
      → 仅 undetermined && canRequest: 直接触发 D31 pushSetEnabled(true)
        （或能力缺失回退 requestPermission("notifications")）
        → 系统通知授权弹窗（无 App 自绘说明步骤/按钮；30s deadline）
        → 允许/拒绝/超时 → 更新 D31 强提示状态 → notifyResolved
      → 已允许/已拒绝/受限/不可请求: 不弹系统框 → notifyResolved
    → stage=done → persist completed → close overlay
```
- 不触发第二次探针、不显示网络界面；通知权限检查继续进行，不被通知结果阻断（已允许/已拒绝/受限/不可请求静默结束；未询问且可请求弹系统框后结束）。

### 4.2 第一次失败，通知系统弹窗，第二次成功

```
probe1 → probe1Fail
  → stage=notify (notifySource="probe1Fail")
    → read pushStatus()/getPermission("notifications")
      ├─ undetermined & canRequest: 直接触发 D31 pushSetEnabled(true)
      │     （或能力缺失回退 requestPermission("notifications")）
      │     → 系统通知授权弹窗（无 App 自绘说明步骤/按钮；30s deadline）
      │     → 允许/拒绝/超时 → 更新 D31 强提示状态 → notifyResolved
      ├─ 已允许: 不弹系统框 → notifyResolved("granted")
      └─ 已拒绝/受限/不可请求/能力缺失: 不弹系统框 → notifyResolved("denied"|"unavailable")
  → stage=probe2 → core.networkProbe() (fresh 5s)
    → probe2Ok → stage=done → persist completed → close overlay
```

### 4.3 两次均失败，进入网络访问界面

```
probe1 fail → notify resolved → probe2 fail
  → stage=networkGuide（开启网络访问）
    ├─ 重试 → stage=probe2（全屏「正在确认网络连接」，全新 5s 探针）
    │        → probe2Ok → done（写 completed）；probe2Fail → 留在 networkGuide
    ├─ 前往设置 → openAppSettings("network")
    │     返回 true → settingsReturnPending=true → 下次 App active →（去抖）appActiveRecheck 静默复检 rechecking
    │         成功 → done（写 completed）；失败/命令错误 → 清除标志留在 networkGuide
    │     返回 false/错误 → 不置位，留在 networkGuide
    └─ 稍后 / 系统返回 / 关闭 → done（写 completed，不声称网络已可用）
```

### 4.4 使用中权限（与引导流程独立；麦克风/相机/相册不进入统一检查）

```
扫码 / 拍照 / 选图 / 录音入口
  → 读 getPermission(kind)（必要时）
  → notDetermined/未授权：在实际使用动作上 requestPermission(kind) 弹系统授权
  → denied/restricted：引导 openAppSettings("app")
  → 相册：系统选择器（PHPicker / Photo Picker），无运行时权限
```
- 麦克风、相机、相册只在真正使用时检查并要求授权；已拒绝后的系统行为由 OS 决定（iOS 需去设置）。设置→权限中心保留管理入口（§5.5）。

---

## 5. 接口与复用边界

### 5.1 网络健康检查

- **沿用**：`core.networkProbe()`（`packages/ui/src/types.ts` / 各壳 `commands::network_probe`）→ `crates/keel-session/src/messaging/probe.rs::network_probe`。
- 请求：`GET {baseUrl}/v1/health`，未鉴权、无 body、无自定义头、不跟随重定向；任意 HTTP 响应（含 4xx/5xx）→ `reachable=true`；传输层错误/DNS/TLS/超时 → `reachable=false`；整请求 deadline 5s。
- 副作用：不碰 vault、消息库、network gate、事件或 outbox；无需登录/会话；可在锁态/未登录调用（既有约束不变）。
- 不新增内核命令、不改探针（本设计最多两次 5s 探测：probe1；仅 probe1Fail 时执行 probe2）。
- UI 侧：捕获命令错误/Promise reject 视为失败；不使用 `networkEnable`。

### 5.2 通知权限（D31 门控）

- 读取优先：`core.pushStatus()`（提供 `pushStatus`/`pushSetEnabled` 时权威）；`PushState.permission`：`undetermined` ↔ `notDetermined`、`granted`、`denied`。
- `notify` 阶段行为（Q13）：`probe1Ok` 与 `probe1Fail` 后均进入；仅 `notDetermined && canRequest` 时**自动直接触发**系统通知授权弹窗（无 App 自绘说明页/按钮/次级「暂不开启」）；请求优先 `core.pushSetEnabled(true)`（或共享 `pushPromptController.setEnabled(true)`），保证 `push.enabled`、push token 与 OS 权限同步；错误码 `NOTIFICATION_DENIED`/`PUSH_UNAVAILABLE` 沿用既有 `pushPrompt`/`resolveDeniedPushState` 处理。请求等待统一加 UI 侧 deadline `NOTIFY_REQUEST_DEADLINE_MS = 30000`；超时后重读状态：重读时若已变为 granted/denied 按真实结果，否则降级 `notifyResolved("timeout")`（不卡死、不重复弹框），详见 §7。已允许/已拒绝/受限/不可请求直接 `notifyResolved` 不弹系统框；`notifyResolved` 后去向按 `notifySource`：`probe1Ok`→`done` 写 `completed`，`probe1Fail`→`probe2`。
- 回退：无 push 控件时 `platform.getPermission("notifications")` / `requestPermission("notifications")` / `openAppSettings("notifications")`。
- **D31 防重复**：`notify` 步骤处理完通知权限后写入既有 `keel.pushPrompt.v1` 状态：
  - 允许 → 强提示视为已处理（`recordStrongPromptShown` 等）；
  - 拒绝 → `recordStrongPromptDenied`（冷却 7 天）；
  - 超时/跳过/不可用/暂不开启（无 App 按钮，来自系统关闭/滑走/平台无结果）→ 按 `dismissStrongPrompt` 语义（`strongShown=true`、ignores+1、冷却 7 天，不记 denied）；
  - 已允许/已拒绝/不可请求直接 `notifyResolved` 时，也应按当前状态写入相应 D31 处理态，避免随后聊天列表补弹强/弱提示。
  - 不得维护第二套通知状态；后续 Settings/弱提示仍按既有规则运行。
- 权限快照映射（仅设置→权限中心管理页）复用 `permissionCenter.ts` 的 `withPushNotificationStatus` / `permissionRowAction` / `permissionRowDecision` / `fallbackNotificationPermission` 语义。
- **所有权限行统一二态（2026-12-22 Q10/Q11，Q12/Q13 仅保留在设置→权限中心）**：设置→权限中心（`SettingsScreen.tsx`）的新消息通知、录音与麦克风、相机、Face ID 行**只显示「已开启 / On」或「未开启 / Off」两态**，不显示「未询问/已拒绝/受限/未知」等系统术语；显示层从内部 `PermissionStatus`/`PushState.permission` 归一：通知 `granted`（含 limited 如出现）→ 已开启，其余 → 未开启；麦克风/相机/Face ID `granted` → 已开启，其余 → 未开启。已开启只读（无 chevron/无请求）；未开启可点击，**动作判定仍用内部真实状态**（`permissionRowAction`/`permissionRowDecision` 不变）：通知未询问且可请求 → D31 请求（能力缺失回退平台请求），已拒绝/受限/不可请求 → `openAppSettings("notifications")`；麦克风/相机未询问且可请求 → `requestPermission(kind)`，已拒绝/受限/未知/不可请求 → `openAppSettings("app")`；Face ID 保持「管理」动作（→ 锁与密码设置，不弹认证框）。无第二套持久状态。文案键（en/zh-Hans）由 Steven 定；英文用 `On`/`Off`，保持二态简洁。统一检查无权限列表页，故不适用。

### 5.3 相机 / 麦克风 / 相册

- 使用中入口共用 `platform.getPermission(kind)` / `platform.requestPermission(kind)` / `platform.openAppSettings("app")`；`canRequest` 仅在 `notDetermined` 且平台支持时为真。
- **Q13 最终定稿：麦克风、相机、相册不在统一检查中请求或展示**（无 `permissions` 列表页/无逐项行）。仅在真正使用时检查：未决定且可请求时由实际使用动作触发 `requestPermission(kind)` 弹系统授权框；已拒绝/受限/不可请求时在功能入口说明并跳 `openAppSettings("app")`；不自动预弹、不连弹系统框。
- 使用中入口（实现阶段需逐项核对）：
  - 相机：扫码 `ScanOverlay` 已有 `requestPermission("camera")`；聊天拍照在 iOS 由壳 `camera_granted()` 在选图时请求、Android 由媒体选择桥请求（实现阶段核对补齐）。
  - 麦克风：语音录制入口在首次实际录音动作时检查/请求（实现阶段核对现有 recorder/平台桥行为，确保不提前请求）。
  - 相册：聊天选图走 PHPicker / Photo Picker，无权限弹窗；`getPermission("photos")` 保持 unsupported；相册不在权限中心占行（删除既有相册「无需授权」说明行），按用户 2026-12-22 补充口径（Q2）。
- 设置→权限中心 Face ID 行继续二态显示（已开启/未开启）并保留「管理」动作（→ 锁与密码设置，不弹认证框）。
- 使用中若已拒绝/受限：给入口说明 + 前往设置（不循环弹框）；返回后状态重读的既有模式保持一致。

### 5.4 系统设置跳转

- `platform.openAppSettings(target)` 返回 `Promise<boolean>`（`true` 表示页面已打开，不代表已授权）；回到前台必须重新读状态/重探针。
- target：`"network"`（网络访问界面）、`"notifications"`（通知权限引导）、`"app"`（相机/麦克风）。
- iOS 限制沿用既有结论：通知在 iOS 16+ 可直达通知设置；其余落本 App 设置页，不承诺直达单权限开关、禁用私有 URL；路径说明需真机核对（zh-Hans/英文系统菜单名）。
- Android：通知设置页 / 应用详情页映射沿用既有实现。

### 5.5 权限中心「网络」行（2026-12-22 用户新增需求 Q9，Q13 定稿）

- **行类型**：设置→权限中心（Settings › 应用权限）保留纯跳转网络行（UI-only `PermissionRowKind` `"network"`，非契约 `PermissionKind`，不调用 `getPermission("network")`/`cellularData`）；双端（iOS/Android）均显示，桌面/dev 壳按现有规则可不显示。权限中心行顺序固定：`Notifications → Network → Microphone → Camera → (iOS) Face ID`（统一检查已无列表页，无「权限设置」页网络行）。
- **行文案/显示**：网络行内容就是**「前往设置 / Open Settings」**（主文案；不显示当前网络/权限状态，状态列留空/不渲染；不得显示「未知/已允许/已拒绝」或伪造状态）；整行可点击（chevron），副文案引导系统路径（iOS「在 设置 → 蜂窝网络 → Keel → 无线数据 中调整」（系统项名称待真机核对）；Android「在系统应用设置或流量使用中调整（因机型而异）」）。
- **点击行为**：
  - iOS：`await platform.openAppSettings("app")` → `UIApplicationOpenSettingsURLString` 打开 Keel 的 App 设置页。公开 API 无直达「设置 → 蜂窝网络 → Keel → 无线数据」深链（`App-Prefs:` 私有 URL 禁用）；文案尽量引导到「设置 → 蜂窝网络 → Keel → 无线数据」（路径名按真机/系统语言核对，与既有网络不可用文案同源）。若真机核实 iOS 18+ App 设置页已含无线数据入口可在说明中注明；否则保留系统路径指引，真机行为留验收核对。
  - Android：**定为现有应用详情页**——`await platform.openAppSettings("app")` → Kotlin `openAppSettings(false)` → `Settings.ACTION_APPLICATION_DETAILS_SETTINGS`（`package:` 本应用）。理由：稳定可用、不新增契约/桥接/target；`ACTION_DATA_USAGE_SETTINGS` 等网络/流量页因厂商与版本差异大、部分机型无该 Activity，不作为主目标；文案注明在系统应用设置/流量使用中调整无线数据（因机型而异）。
  - 统一检查 `networkGuide`「前往设置」沿用 `openAppSettings("network")`（按主 PM 口径），当前双端壳 `"network"` 与 `"app"` 落同一页面（iOS App 设置页 / Android 应用详情页）；权限中心网络行使用 `openAppSettings("app")`（双端与 `"network"` 同页），不新增 target/契约/壳。
- **失败/防重**：打开失败（返回 false/抛错）按权限中心既有模式行内提示/可重试；点击单飞防重复（`inFlight`/`aria-busy`）；返回前台无需重读状态（本行无状态、不触发探针；页面其它权限行仍按既有返回重检）。
- **接入点**：`packages/ui/src/permissionCenter.ts`（`PermissionRowKind`、行列表、`permissionRowAction`/`permissionRowDecision` 映射到 `open-settings` target `app`、无状态行模型；同步删除权限中心相册行/photo 说明；全部权限行二态显示辅助）、`SettingsScreen.tsx`（渲染无状态「前往设置」网络行与点击跳转、所有行二态标签）、`i18n.ts` 文案键（Steven 给 en/zh-Hans）；统一检查侧不渲染权限列表/不接权限中心行逻辑；不改 contracts/壳/内核。
- **测试**：权限中心双端行列表包含网络行（显示「前往设置」、无状态列、顺序固定）且不查询 `getPermission("network")`/photos、不调用 cellularData；点击调用 `openAppSettings("app")` 一次（防重）；返回 false/抛错有行内错误且可重试；所有权限行只显示「已开启/未开启」，不渲染「未询问/已拒绝/受限/未知」；内部 action 分流正确（未询问可请求→D31/request；拒绝/受限/未知/不可请求→设置；已开启只读；Face ID 管理）；统一 `networkGuide` 前往设置行为保持。设备验收核对 iOS/Android 实际打开页面与路径文案（含 iOS 18+ App 设置页是否出现无线数据入口）。

### 5.6 新增/复用代码归属（仅设计，不实现）

- 新增共享 UI（建议命名）：
  - `packages/ui/src/permissionSetup.ts`（或 `permissionGuide.ts`）：纯状态机/控制器（阶段与事件按 §3，删除 `permissions`/`permissionAction`/`permissionStateRefresh`/`permissionsDone`/`setupSkip`；含 `notifySource` 去向字段；可注入依赖、generation/单飞/pending+completed 持久标记），配套 `permissionGuideStore` 负责 `keel.permissionGuide.v1` 校验/异常降级/清除。
  - `packages/ui/src/PermissionSetup.tsx`（或 `PermissionGuide.tsx`）：引导层 UI（按 Steven 原型；仅 probe1/notify 系统框/probe2/networkGuide 与进度/按钮/无障碍；无权限列表页/无权限行/无相册行/无麦克风/相机行）。
  - 新测试：`packages/ui/test/permissionSetup.test.ts`（状态机/时序/边界）等。
- `KeelApp.tsx`：承接触发入口（onboarding 完成 → 进入 chats 后启动）、依赖注入（probe/push controls/platform/storage）、引导层挂载与优先级（与 `NetworkUnreachableDialog`、D31 强/弱提示互斥）、移除 cellularData 相关接线。
- `Onboarding.tsx`：移除 `OnboardingNetworkPrompt` 相关控制器/渲染/入口拦截（详见 §8）。
- `i18n.ts`：新增 `permissionSetup.*`（或 Steven 定的 `permissionGuide.*`）文案键（en/zh-Hans，Steven 提供）；删除旧 `network.onboarding` 键；删除已废止统一检查权限列表/权限行/相册相关死键（保留权限中心所需二态/网络行/路径文案键）。
- `permissionCenter.ts` / `SettingsScreen.tsx`：新增权限中心无状态「网络」跳转行（§5.5），**删除权限中心相册「无需授权」说明行（双端）**，点击 `openAppSettings("app")`；**所有权限行（通知/麦克风/相机/Face ID）显示改二态「已开启/未开启」（§5.2/Q10/Q11），动作仍按内部真实状态**；复用现有判定模型，更新对应测试（行集合不再含 photos、全部行二态显示断言）。
- `PermissionSetup.tsx` / `permissionSetup.ts`：**删除 `permissions` 列表页及 `GuidePermissionSnapshot`/行模型/`permissionAction`/`permissionStateRefresh` 等**；仅保留 probe1/notify（直接系统通知弹窗，D31，30s deadline；`probe1Ok` 与 `probe1Fail` 均进入，按 `notifySource` 去 `done` 或 `probe2`）/probe2/networkGuide 与持久标记/互锁逻辑；测试删除权限列表四行/二态/网络行测试，改为覆盖 Q13 流程/超时/设置返回/互锁。
- `packages/contracts`：本设计不新增/不修改命令和类型（`cellularData` 枚举按 §10 Q7 暂保留、UI/壳停止使用）。
- **实现基线要求（Q13）**：以 union 当前已落盘的 Q12 共享 UI 实现（12 文件）为基线做 **Q13 最小增量**：`probe1Ok` 不再直接 `done`，而是进入 `notify`（`notifySource="probe1Ok"`），`notifyResolved` 后按来源去 `done` 或 `probe2`；其余 Q12 删除权限列表页/权限中心/标记/超时逻辑保留。不回退到更早冻结快照（除非主 PM 另行指示）；改后回报最终文件 shas/门禁（设计文档只读核对）。

---

## 6. 双端差异

| 项目 | iOS | Android |
|---|---|---|
| 无线数据权限 | 首次真实网络请求触发系统「无线数据」弹窗；拒绝后只能去系统设置；无 API 可直接读状态；本设计以两次 `GET /v1/health` 探测代替 `cellularData` | 无 per-app 无线数据运行时弹窗；首次探测失败通常为断网/运营商/系统限制 → 通知步骤 → 第二次探测 → 网络界面 |
| 第一次探测超时变量 | 用户阅读系统无线数据弹窗可能超过 5s 导致第一次失败（设计已预期：通知步骤后第二次重试） | 无系统弹窗延迟；超时按不可达 |
| 通知权限 | 经 D31 `push_set_enabled` 触发 `UNUserNotificationCenter` 授权；`pushStatus` 权威；设置可直达通知页（iOS 16+） | 经 D31 `push_set_enabled` 触发 `POST_NOTIFICATIONS`（Android 13+）；旧版本已授予；设置页映射沿用既有 |
| 相机 / 麦克风 | AVFoundation 系统弹窗；拒绝后去本 App 设置页 | 运行时权限弹窗；拒绝后应用详情页 |
| 相册 | PHPicker：无需照片库权限，不弹系统授权；统一检查不涉及相册、权限中心不占行（仍用系统选择器） | Photo Picker：无需存储/媒体权限（现代系统），不弹系统授权；统一检查不涉及相册、权限中心不占行（仍用系统选择器） |
| 设置路径文案 | 无线数据路径（如「设置 → 蜂窝网络 → Keel → 无线数据 → WLAN 与蜂窝网络」）需按真机/系统语言核对；本 App 设置页可列权限 | 应用详情页/系统应用设置或流量使用（因机型而异），沿用中性文案，不承诺具体层级 |
| Face ID | 不在统一检查流程；设置权限中心二态 +「管理」→ 锁与密码（不变） | 不适用 |
| 模拟器 / Wi-Fi-only | 无蜂窝路径时不会弹无线数据框，`GET /v1/health` 经 Wi-Fi 可达即成功；不依赖 cellularData | 不适用 |
| 桌面/dev 壳 | 统一引导可禁用或仅 demo 通知权限；不纳入移动端验收 | 同左 |

---

## 7. 失败、超时与边界

- **探针错误不等于权限拒绝**：`network_probe` 可达判据只证明路径通不通；失败时呈现中性的「开启网络访问」，不得声称系统已拒绝权限。
- **超时**：单次 probe 5s；用户看系统弹窗超时→第一次失败是预期分支；第二次 probe 是新开请求。若用户两次都慢慢作答仍失败→进入网络界面，提供重试/前往设置/稍后；允许后经回前台复检成功进入 `done`（写 completed）或用户重试成功进入 `done`；稍后/系统返回/关闭同样 `done` 写 completed。不得因为界面出现而擅自再发业务请求或登录。
- **通知弹窗未作答/被拒/超时（Q13 自动触发系统框）**：进入 `notify` 后在未询问且可请求时自动触发系统通知请求；请求挂起统一 deadline `NOTIFY_REQUEST_DEADLINE_MS = 30000`（UI 侧 Promise race，覆盖 D31 `pushSetEnabled(true)` 与回退 `platform.requestPermission("notifications")`）；超时后不再等待，置操作 token 失效（迟到的 resolve/reject 不驱动状态机），立即重读 `pushStatus()` / `getPermission("notifications")`：若已变为 granted/denied 则按真实结果记为 `notifyResolved("granted"|"denied")`；仍为未询问/不可读/请求报错/平台 `timedOut` 则发 `notifyResolved("timeout")`，映射为内部 `unavailable`（`canRequest=false`），按暂不开启处理写 D31 处理态（`dismissStrongPrompt` 语义，不记 denied），随后按 `notifySource` 去向（`probe1Ok`→`done` 写 `completed`；`probe1Fail`→继续第二次 probe）；不得卡死流程、不得再次弹系统框。迟到结果不改状态机，但后续 active/权限中心重读能看到真实状态。Android `timedOut` 同样映射为 unknown/canRequest=false。
- **权限请求期间锁屏/会话失效/擦号**：取消请求监听、generation 失效、关闭引导、不写 `completed`；锁屏/会话失效/进程被杀保留 `pending`，下次同地址进入聊天列表可重新从 `probe1` 开始；擦号/删除账号/清除应用数据必须删除 `keel.permissionGuide.v1` 且不得在擦号后写回标记。不得在锁屏/擦号后写本地标记。
- **网络界面打开设置返回**：仅 `openAppSettings` 返回 true 后才置 `settingsReturnPending` 并等待下一次 active 复检（单飞/去抖一次）；返回 false/抛错不置位、保留界面并允许重试；任意其他 active 不触发探针；`openingSettings` 防重入并用 mounted/代际守卫（修正既有 NetworkUnreachableDialog P2 经验）。
- **持久化异常**：localStorage 读写/删除异常静默退化进程内标记；标记 JSON 损坏/字段校验失败视为无标记（覆盖修复，不触发）；不因存储失败阻断引导或反复弹窗。
- **反复触发/并发**：单飞 + generation；重复 `setupStart`、重复 active、重复点击 retry 忽略。
- **重试/复检**：`networkRetry` 进入 `probe2` 检查界面，失败回 `networkGuide`；`appActiveRecheck` 为 `networkGuide` 内静默复检（仅 `openAppSettings` 返回 true 后一次），两者互不串态；成功均 `done` 写 `completed`。
- **已有身份**：无 pending 标记不因本设计触发引导；升级用户无感。
- **隐私/安全**：健康检查仅发固定未鉴权 `GET /v1/health`，不携带地址、昵称、消息或凭据；权限读取/请求不写日志明文；不伪造授权状态；不绕过失败关闭。

---

## 8. 废止项与现有实现影响清单

### 8.1 废止（删除/替换）

1. **引导期说明卡 `OnboardingNetworkPrompt`**
   - 删除 `packages/ui/src/onboardingNetworkPrompt.ts` 及其测试 `packages/ui/test/onboardingNetworkPrompt.test.ts`（控制器能力由新 `permissionSetup` 覆盖）；权限中心移除相册说明行/项（相册仍用系统照片选择器，不改 PHPicker/Photo Picker；相关权限中心相册文案/测试同步清理）。
   - `packages/ui/src/Onboarding.tsx`：移除 `networkPrompt` 控制器、`networkPromptState`、订阅/清理、`queueNetworkEntry`/`proceedToMode` 中的引导网关卡逻辑、`showNetworkPrompt` 渲染与 intro 组件；`choose`/gate 后续直接进入 `enterMode`；删除/替换旧文案键 `i18n.network.onboarding.*`（新文案由 Steven 定）。
   - 引导期创建/导入全流程不再触发网络探针或权限读取；`onComplete` 后照旧进入 AppTabs 默认 chats。
2. **删除统一检查自定义「权限设置」列表页（Q12/Q13 最终定稿）**
   - 删除 `permissionSetup.ts`/`PermissionSetup.tsx` 中 `permissions` 阶段、`permissionAction`、`permissionStateRefresh`、`permissionsDone`、`setupSkip`、行快照/行模型/权限行 UI（通知/网络/麦克风/相机/相册相关）；删除对应 `permissionSetup.test.ts` 权限列表/四行/二态/网络行测试；`i18n.ts` 删除仅由该列表页使用的死键。
   - 统一检查中不得出现麦克风/相机/相册行或请求；仅保留 probe1/notify 系统通知弹窗/probe2/networkGuide。
   - 实现基线（Q13）：以 union 当前 Q12 落盘实现为基线做「`probe1Ok` 后进入 `notify`、按 `notifySource` 去 `done`/`probe2`」最小调整；Q11 旧的 9 文件已由 Q12 覆盖，不再恢复更早冻结快照（除非主 PM 另行指示）；评审以本 Q13 技术稿为准。
3. **`cellularData` / `CTCellularData` 判定**
   - `packages/ui/src/KeelApp.tsx`：移除 `createNetworkPermission` 的 `readRestricted`（`getPermission("cellularData")`）与 `wirelessPromptPending`（iOS cellularData fail-closed）接线。
   - `packages/ui/src/networkPermission.ts`：移除/停用 `readRestricted`、`wirelessPromptPending` 依赖与 `prompting` 的 cellularData 等待语义；既有 probe 驱动的 `ready/blocked` 中性弹框、`autoPromptStore` 持久频控、`markNetworkReady`、`openAppSettings` 返回语义等**与 cellularData 无关的 Bug 6 成果建议保留**，并按无 `restricted` 信号简化（是否保留 `restricted` 状态由实现评审决定）。
   - `client/ios/src-tauri/src/permissions.rs`：停止/移除 `cellular_data_restricted_state()`（含单例+notifier 方案）与 `cellularData` 分支，`get_permission("cellularData")` 按不支持返回或清理 kind；相关单测同步调整（0.3.50 CTCellularData 修复取消，不再实现）。
   - `packages/contracts` 的 `PermissionKind` 中 `"cellularData"`：按 §10 Q7 定稿，本批暂保留枚举（避免契约/双端壳破坏性改动）、UI/壳停止使用；后续统一清理批次再评估。
   - 旧设计文档 `network-permission-ux.md` §13/§14/§15 中与本设计冲突部分由 Steven 同步标注被替代。
4. **既有运行期网络提示链路（保留 + 解耦）**
   - 新 `networkGuide` 仅出现在统一权限检查第二次仍失败时；聊天中发送失败、断网横幅、本地错误页、解锁后既有 `NetworkUnreachableDialog` 等运行期错误处理保留（probe 驱动，去掉 cellularData 判定）。
   - 引导 `active` 期间抑制 `NetworkUnreachableDialog` 与 D31 强/弱提示；`done` 后恢复既有运行期机制。若产品希望运行期自动弹框也完全移除，另行确认。
5. **引导期/通知 D31 交互**
   - 新引导的 `notify` 直接触发系统通知授权弹窗（未询问且可请求时走 D31；能力缺失回退平台请求；无 App 自绘说明页/按钮），并按 §5.2 写入强/弱提示处理态；旧 Bug 1 相关引导期文案/测试移除或改写为新流程测试（含 Q11 中间稿中 notify 自绘说明步骤的测试删除）。
6. **引导标记清理钩子（评审 P1-1/P2-3）**
   - 新增共享存储助手（如 `permissionGuideStore`）：`readPermissionGuideState` / `writePermissionGuidePending` / `writePermissionGuideCompleted` / `clearPermissionGuideState`，负责 `keel.permissionGuide.v1` 校验与异常降级；`Onboarding.onComplete` 在进入 AppTabs 前写/保留 pending。
   - 擦号/删除账号/清除应用数据入口（共享 UI 既有清理/擦除流程在清 vault/会话/本地数据时）必须调用 `clearPermissionGuideState()`；`localStorage` 不随 vault 擦除自动移除，需显式删除，且擦号后不得由迟到回调写回标记。

### 8.2 保留/复用

- `network_probe` 命令与 `probe.rs` 实现（不改）。
- `push_status` / `push_set_enabled` / `pushPrompt.ts` / `permissionCenter.ts`（新增网络跳转行，见 §5.5）；`NetworkUnreachableDialog`（运行期弹框保留；样式/按钮组件可按 Steven 新设计复用或抽共享）。
- `platform.getPermission` / `requestPermission` / `openAppSettings` / `subscribeAppState` 接口。
- 权限中心 Settings 页与 Face ID 管理路径（不变）。

---

## 9. 测试计划（实现阶段）

### 9.1 共享 UI 纯状态机单测（重点）

1. `probe1Ok` → `notify`（`notifySource="probe1Ok"`）→ `notifyResolved` → `done`（写 `completed`）；断言未询问且可请求时直接触发系统通知请求（同下 §6 D31 优先级），已允许/已拒绝/受限/不可请求静默跳过；不进入 `probe2`/`networkGuide`；无任何权限列表页/行请求。
2. `probe1Fail` → `notify`（`notifySource="probe1Fail"`）→（已允许 / 未询问且可请求自动触发 / 已拒绝 / 受限 / 不可请求 / 能力缺失 / 超时 / 系统关闭或划走 各路径）→ `notifyResolved` → 必然进入 `probe2`；断言 `notify` 不渲染 App 自绘说明步骤/次级「暂不开启」按钮：未询问且可请求时自动调用 D31（能力缺失回退 `requestPermission("notifications")`），已决定/不可请求时零系统请求直接 `probe2`；各路径均按 §5.2 写入 D31 处理态（允许→已处理、拒绝→denied、超时/跳过/不可用→dismiss 语义）。并断言 `probe1Ok` 同样走 `notify` 的全部通知分支（不是直接 `done`），结果后仅进入 `done` 写 `completed`。
3. `probe2Ok` → `done`（写 `completed`）；`probe2Fail` → `networkGuide`。
4. `networkGuide`：`networkRetry` → 进入 `probe2`（检查界面）；`probe2Ok`→`done` 写 `completed`、`probe2Fail`→`networkGuide`；`networkOpenSettings` 返回 true/false/抛错；仅返回 true 后下一次 `appActiveRecheck` 静默复检成功→`done` 写 `completed`、失败/命令错误→留在 `networkGuide` 并清除 `settingsReturnPending`（单飞/去抖一次；未点击前往设置的任意 active 不触发 probe；false/抛错后 active 也不触发；不自动重新弹系统）；`networkLater`/系统返回/关闭 → `done` 写 `completed`（不声称网络已可用）。
5. 探针命令 reject/超时与 transport 失败都按失败处理；`probe2` 不复用 `probe1` 结果。
6. 通知 D31 优先：有 push 控件时请求走 `pushSetEnabled(true)`，不裸调 `requestPermission("notifications")`；`PUSH_UNAVAILABLE` 回退、`NOTIFICATION_DENIED` 状态同步；无 push 控件回退路径；引导处理后 D31 强/弱提示不再立即弹（状态写入断言）；**通知请求挂起用例**：在 `probe1Ok` 与 `probe1Fail` 两种 `notifySource` 下 fake timers 推进 `NOTIFY_REQUEST_DEADLINE_MS=30000` 后进入超时分支（重读状态→若仍未知发 `notifyResolved("timeout")` 映射 unknown/canRequest=false、写 dismiss 语义；`probe1Ok` 来源→`done` 写 `completed`，`probe1Fail` 来源→`probe2`），迟到 resolve/reject 不驱动状态机/不重复进入后续阶段；平台 `timedOut` 映射 unknown/canRequest=false 不得反复请求。
7. 引导标记 `keel.permissionGuide.v1`（pending/completed）：新建/导入成功写同地址 `pending`→同地址进 chats 触发；`notify`（来源 `probe1Ok`，任意结果）→`done` 写 completed、`probe2Ok`、`networkGuide` 稍后或系统返回/设置复检成功/重试成功均写 `completed`，同地址完成后不再触发；同地址已有 `completed` 时 onboarding 不被 pending 覆盖；已有身份无标记/登录切换另一已有身份/另一地址 `completed` 均不触发；新身份中途 `setupCancel`（锁屏/会话失效/强杀模拟）保留 `pending`，下次同地址重新从 `probe1`；擦号/删除账号调用 `clearPermissionGuideState()` 后不触发且不被迟到回调写回；存储 JSON 损坏/字段非法视为无标记并可覆盖修复；`localStorage` get/set/remove 抛错退化进程内且不阻断。
8. 并发：重复 `setupStart`/retry/active 单飞；generation 失效后旧 probe/request 结果不改状态。
9. **无权限列表页断言（Q13 延续 Q12）**：`permissionSetup.ts`/`PermissionSetup.tsx` 不包含 `permissions` 阶段、`permissionAction`/`permissionStateRefresh`/`permissionsDone`/`setupSkip`、`GuidePermissionRow`/权限行快照/麦克风/相机/相册行/网络行渲染；统一检查流程不调用 `getPermission("microphone")`/`getPermission("camera")`/`getPermission("photos")`/`requestPermission("microphone")`/`requestPermission("camera")`/`getPermission("network")`；不在界面渲染「已开启/未开启/未询问/已拒绝/受限/未知」等权限行标签或相册行。
10. 设置→权限中心（`permissionCenter.test.ts`/`settingsIa.test.ts`）：全部行（通知/网络/麦克风/相机/Face ID）二态显示「已开启/未开启」不出现系统术语；通知/麦克风/相机未开启动作按内部真实状态分流（未询问可请求→D31/request；拒绝/受限/未知/不可请求→settings）；Face ID 保留管理动作（→锁与密码）；网络行无状态「前往设置」、点击 `openAppSettings("app")` 单飞/失败可重试、不读 `getPermission("network")`/不触发 probe、返回不改变行；无相册行。
11. 互斥与返回：引导 active 时不自动打开 `NetworkUnreachableDialog`、不弹 D31 强/弱提示，且不调用/不消耗 `autoPromptStore.spend()`（持久状态不变）；结束后既有机制恢复并可评估。各阶段系统返回/关闭：probe1/probe2 忽略；notify 系统框（无 App 关闭按钮，超时/关闭按 §7）；networkGuide=稍后/系统返回/关闭 → `done` 写 `completed`。
12. 源码/集成断言：`Onboarding.tsx` 不再引用 `onboardingNetworkPrompt`/`cellularData`；全 `packages/ui/src` 无 `getPermission("cellularData")`、无 `getPermission("photos")`、无 `permission.photos`/`permission.status.noPermission` 与旧相册说明文案残留；`permission_request("notifications")` 门控不变；权限中心双端含无状态「网络」行且点击 `openAppSettings("app")` 单飞、失败可重试、不调用 `getPermission("network")`（§5.5）；无统一检查权限列表页相关死代码/死键残留。

### 9.2 壳与构建门禁（实现后）

- 若删除 iOS cellularData 读取：iOS target `cargo check` + permissions 定向测试；Android 如无改动跑对应 check/定向测试；共享 UI typecheck + 定向测试 + 全量 UI 套件；`git diff --check`。
- 不构建安装包、不 bump、不提交，除非主 PM 另行下发。

### 9.3 设备验收要点（后续由主 PM 安排）

- 全新安装，iOS：创建/导入引导全程无系统权限弹窗、无自家说明卡、无权限读取；成功进入聊天列表（空态）才启动统一检查。
- **统一检查无权限列表页**：全程不出现自定义「权限设置」列表页、不出现麦克风/相机/相册行或授权弹窗（除 `notify` 系统通知弹窗与 `networkGuide`）。
- 网络/通知路径：①网络可达 → `probe1Ok` → **继续通知权限检查**（`notify`：未询问且可请求弹系统通知授权框；已允许/已拒绝/受限/不可请求静默跳过）→ 结束；不得无通知检查直接结束；②首次失败 → `notify` 直接弹系统通知授权框（未询问）→ `probe2`；允许/拒绝/关闭后均进入 `probe2`；`probe2Ok` → 结束；③两次失败 → `networkGuide`（前往设置/重试/稍后）→ 前往设置开启后返回→复检成功→结束；重试成功→结束；稍后/返回→结束并关闭引导；④断网/飞行模式 → 网络界面中性文案、不声称权限被拒；⑤已允许/已拒绝/受限通知权限时 `notify` 不弹系统框（可达路径直接结束、失败路径直接 `probe2`）。
- 通知：`notify` 系统框允许/拒绝/超时/划走；D31 强/弱提示不会在聊天列表立刻再次弹出；设置→权限中心状态一致。
- 相机/麦克风：统一检查全程不请求；仅在扫码/拍照/录音等实际使用时才弹系统框；拒绝/受限 → 功能入口引导去设置；返回可重试。
- 权限中心：设置→应用权限行含通知/网络/录音与麦克风/相机/Face ID；所有权限行只显示「已开启/未开启」二态，无「未询问/已拒绝/受限/未知」系统术语；网络行无状态「前往设置」点击跳 App 设置页/应用详情页；Face ID 二态 +「管理」；无相册行。
- 相册：双端选择器无权限弹窗；权限中心无相册行。
- 已有身份冷启动/多次重启不重复触发；新身份在引导中途锁屏/强杀后再次进入聊天列表从 `probe1` 恢复、完成后重启不再触发；擦号/清除数据/重建身份重新触发；暂停/切后台非「前往设置返回」不触发复检。
- Android 对应项 + 无 Face ID/无 GPS 权限行；iOS 设置路径文案按真实系统菜单核对。
- 拒绝/失败关闭、无障碍焦点/读屏标签、Reduced Motion、双主题、中英文（Steven 原型清单同步）。

---

## 10. 已定稿口径（主 PM 2026-12-22 裁决）

> 主 PM 2026-12-22 裁决：Q1–Q10 全部定稿，不再逐项请用户确认。评审（bob/Rhea）按以下口径核对。

| # | 口径 | 定稿结论 |
|---|---|---|
| Q1 | 统一权限检查触发范围/中断恢复（含评审 P1-1 修订 + Q13 完成时机） | 新建/导入身份成功时写 `keel.permissionGuide.v1 {version:1,address,state:"pending",updatedAt}`；仅同地址 `pending` 首次进聊天列表触发；`notify`（来源 `probe1Ok`，任意结果）→`done`、`probe2Ok`、`networkGuide` 稍后或系统返回/设置复检成功/重试成功均写 `completed`，同地址不再触发；已有身份（无 pending，含升级用户/登录切换另一已有身份）不触发；新身份中途锁屏/强杀/会话失效保留 `pending`，下次同地址进聊天列表从 `probe1` 重新开始（不做半途阶段持久化）；擦号/删除账号/清除数据删除标记（§3.2/§8.1） |
| Q2 | 相册权限与权限中心行（含用户 2026-12-22 补充 + Q12） | 双端系统选择器（PHPicker / Photo Picker）无需相册权限；统一检查无权限列表页、无相册项；权限中心删除相册「无需授权」说明行；不调用 `requestPermission("photos")`、不申请整库权限；相册仅真正使用时走系统选择器 |
| Q3 | 相机/麦克风交互（Q12 修正） | **不在统一检查中请求或展示**（无 `permissions` 页/无行）；仅在真正使用时（扫码/拍照/录音/通话等）检查：未询问且可请求时由实际使用动作触发系统授权弹窗；拒绝/受限在功能入口引导跳系统设置；不提前弹、不连弹 |
| Q4 | `networkGuide` 点「稍后」/系统返回后的流向（Q12 修正） | **直接结束统一检查** → `done` 写 `completed`（不声称网络已可用、不阻塞本地使用）；前往设置返回复检成功、重试成功同样 `done` 写 `completed`；回前台静默复检保持 |
| Q5 | 无线数据路径未解决时是否允许完成整个引导 | 允许，不阻塞本地功能；运行期联网失败仍由既有中性网络提示兜底 |
| Q6 | 解锁后既有 `NetworkUnreachableDialog` 与 Bug 6 非 cellular 成果 | 保留 probe 驱动的中性弹框、持久频控、`markNetworkReady`、前往设置返回语义；去掉 cellularData / wirelessPromptPending 依赖；新 `networkGuide` 仅在统一检查第二次失败出现 |
| Q7 | `PermissionKind` 中 `cellularData` 契约清理 | 暂保留契约枚举、UI/壳停止使用；后续统一清理批次再评估 |
| Q8 | 引导标记归属与清除 | 按账号地址持久化单条记录（localStorage `keel.permissionGuide.v1`，`pending`/`completed`）；擦号/删除账号/清除应用数据调用 `clearPermissionGuideState()` 删除（localStorage 不随 vault 擦除自动清空）；损坏/异常降级见 §3.2/§7 |
| Q9 | 权限中心「网络」行（2026-12-22 用户新增需求 + Q12 定稿） | **仅设置→权限中心**保留纯跳转网络行（统一检查无权限列表页、无权限设置页网络行），行内容即「前往设置 / Open Settings」，不显示状态、不读取 cellularData；点击 `openAppSettings("app")`（iOS Keel App 设置页并文案引导「设置 → 蜂窝网络 → Keel → 无线数据」；Android 应用详情页 `ACTION_APPLICATION_DETAILS_SETTINGS`，不新增契约/桥接）；`networkGuide` 的「前往设置」沿用 `openAppSettings("network")`（双端与 `"app"` 同页面）；真机验收核对，详见 §5.5 |
| Q10 | 权限行状态文案（2026-12-22 用户口径 + Q12 定稿为仅权限中心） | 设置→权限中心所有权限行只显示二态：「已开启」（granted/limited 如适用）或「未开启」（其余一切内部状态，不出现未询问/已拒绝/受限/未知等术语）；点击「未开启」按内部真实状态走既有开启流程（未询问可请求→D31 或系统授权弹窗；已拒绝/受限/不可请求→系统设置）；Face ID 保留管理动作；动作判定/持久态不变，详见 §5.2 |
| Q11 | 0.3.51 真机缺陷补充（已作废，被 Q13 替代） | 原「权限设置」四行/二态/网络行中间口径整体废止；保留其中仍适用于设置→权限中心的部分（权限中心所有行二态 + Face ID 管理 + 网络无状态行）；统一检查按 Q13 无列表页 |
| Q12 | 中间定稿（已作废，被 Q13 更正） | 已被 Q13 覆盖；其中「probe1 成功→直接 done 不请求通知」作废，其余（无权限列表页、通知系统弹窗条件/30s deadline、networkGuide 出口写 completed、权限中心管理行、麦克风/相机/相册仅使用时弹）继续适用 |
| Q13 | **最终定稿（主 PM 2026-12-22 转用户指正后的唯一权威口径，覆盖 Q11/Q12 及中间稿）** | ①引导期创建/导入零权限提示、无说明卡、不读权限，成功进空聊天列表；②登录后统一检查**无任何自定义权限列表页**：**`probe1` 成功 → 继续权限检查：`notify` 弹系统通知权限授权弹窗（D31；仅未询问且可请求弹，已允许/已拒绝/受限/不可请求跳过；30s deadline）→ `done` 写 `completed`**；`probe1` 失败 → `notify`（同上条件系统通知弹窗）→ `probe2` → 成功→`done` 写 `completed`；仍失败→`networkGuide`（前往设置→仅返回 true 后下次 active 静默复检一次，成功→`done`、失败留页；重试→全新 `probe2`，成功→`done`、失败回 `networkGuide`；稍后/系统返回/关闭→`done` 写 `completed`）；③麦克风/相机/相册只在真正使用时弹系统授权框（相册系统选择器无权限）；④设置→权限中心保留管理入口（新消息通知/网络/录音与麦克风/相机/Face ID；权限行二态「已开启/未开启」；网络行无状态「前往设置」；Face ID 管理）；删除 `permissions` 列表页及其测试。详见 §2/§3/§5.2/§5.3/§5.5 |

---

## 11. 与 Steven UI/原型对接

- 阶段/事件命名以 §2.1、§3.2、§3.3 为准（`permissionSetupIdle` / `probe1` / `notify` / `probe2` / `networkGuide` / `done`；`setupStart`、`probe1Ok`、`probe1Fail`、`notifyResolved`、`probe2Ok`、`probe2Fail`、`networkRetry`、`networkOpenSettings`、`networkLater`、`appActiveRecheck`、`setupCancel`；**无 `permissions`/`permissionAction`/`permissionStateRefresh`/`permissionsDone`/`setupSkip`**）。
- UI/UX 与文案文档：`docs/design/permission-redesign-ui-20261222.md`（Steven；Q13 定稿版，最终冻结 sha 以磁盘/评审包清单为准）。
- 高保真原型：`docs/design/permissions-hifi-20261220.html` / `permissions-hifi-20261220.md`（Q13 定稿版，页头标注 2026-12-22 重设计；最终冻结 sha 以磁盘/评审包清单为准）。
- 同步设计文档：`docs/design/prototype.md`、`docs/design/ui.md`、`docs/design/network-permission-ux.md`（Q13 定稿版；`network-permission-ux.md` 顶部覆盖说明已改 Q13）。
- 原型覆盖（Q13）：网络第一次成功→`notify` 直接系统通知授权弹窗（无自绘说明步骤/按钮/权限行）→结束；第一次失败→`notify` 同款系统通知弹窗→第二次成功→结束；两次失败→「开启网络访问」界面（前往设置→仅返回 true 后下次 active 静默复检一次，成功→`done`、失败留页；重试→全新 `probe2`，成功→`done`、失败回本页；稍后/系统返回/关闭→`done` 写 completed）；**无 permissions 权限列表页/麦克风/相机/相册行**；使用中系统弹窗说明（麦克风/相机首次使用、相册系统选择器）；权限中心管理入口（通知/网络/录音与麦克风/相机/Face ID；权限行二态「已开启/未开启」；网络无状态「前往设置」；Face ID 管理；无相册行）；双端路径差异、无障碍/焦点/返回行为。
- 旧文档同步：`docs/design/network-permission-ux.md` §14 与 cellularData 相关口径标注废止/替代；`docs/design/permissions-hifi-20261220.md` 同步；`docs/design/onboarding-network-prompt-review-20261222.md` 顶部标注被替代；Q11/Q12 旧中间稿由本 Q13 稿覆盖。
