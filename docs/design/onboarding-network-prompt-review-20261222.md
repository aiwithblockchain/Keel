# iOS 引导期单说明卡全面设计评审（2026-12-22）

> **被 2026-12-22 用户口述定稿取代**：新的权限与引导期网络重设计（[`_meta/permission-redesign-20261222.md`](../../_meta/permission-redesign-20261222.md)）废止本文件评审的引导期「开启网络访问」说明卡与 `cellularData` 判定方案；引导期全程不弹任何权限提示、不做权限检查，改为首次进入空聊天列表后的统一权限检查。新设计见 [`permission-redesign-ui-20261222.md`](permission-redesign-ui-20261222.md) / [`permission-redesign-20261222.md`](permission-redesign-20261222.md) 与高保真 [`permissions-hifi-20261220.html`](permissions-hifi-20261220.html) 第 0 节。本文件仅保留为历史记录，不再作为实现口径。

> 范围：全面重评 iOS 引导创建/导入阶段的网络提示方案；只做设计评审与文档同步，不改源码、不构建、不 commit/push。评审依据：2026-12-22 用户两条口径——①「在正式开始登录系统、开始聊天之前的创建和导入账号阶段，提示一次就行，没有必要重复提醒，毕竟这个阶段我们不需要网络，创建账号是不需要网络的」；②引导期仅保留一个说明卡：仅当系统无线数据权限尚未作答（`cellularData=unknown`）且接受条款后首次选择创建/导入时显示，已授权/已拒绝不显示自家提示，点「继续」仅触发一次探针拉起系统弹窗、无论结果如何不阻塞本地流程，点「稍后」不探针直接本地流程，引导期彻底移除「无法连接网络」中性失败层，由解锁后既有 `networkPermission` 中性层处理。
> 设计技能：`ui-ux-pro-max`（`--domain ux`：Confirmation Dialogs、Focus States、Heading Clarity、Error Messages；`--stack react`：Manage focus properly、semantic HTML）。只读核对：`OnboardingNetworkPrompt.tsx`、`onboardingNetworkPrompt.ts`、`NetworkUnreachableDialog.tsx`、`Onboarding.tsx`、`networkPermission.ts`、`i18n.ts`、`styles.css`、`crates/keel-session/src/messaging/probe.rs`、`client/ios/src-tauri/src/permissions.rs`。不读取/传播任何真实种子或截图内容。

## 0. 最终推荐方案（结论先行）

**推荐：引导期最多只出现一个「开启网络访问」说明卡（intro）；`probing` 与 `unreachable` 从引导期彻底移除，改由解锁后 `networkPermission` 中性层承接。**

- **提示次数**：一次。条件为「iOS + 探针命令可用 + 用户已接受条款 + 首次点创建/导入 + `cellularData=unknown`」；一旦 Continue 或 Later 均标记本次引导流程已消费，不再重复弹出。
- **已作答不打扰**：系统权限已授权（`granted`）或已拒绝/受限（`restricted`/`denied`）均不显示自家卡片、不调用探针、不显示失败层，直接进入本地创建/导入。读权限失败/超时/不支持也 fail-closed 跳过卡片直接本地。
- **「继续」**：关闭说明卡，在同一用户动作内 fire-and-forget 调用一次既有 `core.networkProbe()`（内核固定 `GET /v1/health`，无 body/鉴权/敏感参数，5 s 内核 deadline）以拉起系统无线数据弹窗；**不 await、不显示加载/探测中、不阻塞本地流程**。无论允许/拒绝/未作答/不可达/超时，结果都不上屏、不显示失败层、不重试、不重复提醒、不后台复检。
- **「稍后」/系统返回**：关闭说明卡，不调用探针，直接继续本地创建/导入；本引导流程不再询问。
- **创建/导入本身零网络依赖**：探针仅用于首次触发系统无线数据授权弹窗，不参与本地建库/导入/预览/密码流程。用户若已授权或拒绝，系统弹窗也不会再出现。
- **与后续衔接**：创建/导入完成后，正式登录、聊天等真正需要网络的动作仍由既有解锁后 `networkPermission` 状态机处理；失败时显示 `NetworkUnreachableDialog` 中性失败层（打开设置/重试/稍后），该层不属引导期。
- **Android**：全程零网络、零 iOS 文案、不渲染该卡片。

### 取舍理由

| 备选 | 结论 | 理由 |
|---|---|---|
| 彻底删除说明卡，首次创建/导入直接发探针 | 不采用 | 系统无线数据弹窗会在用户没有预期时凭空出现；无法在弹窗前说明为何需要联网、也不能提供「稍后」不联网选择，与「引导期提示一次」相悖。 |
| 保留说明卡 + 保留 unreachable 失败层 | 不采用 | 创建/导入不需要网络；点完 Continue 即弹失败层会打断本地流程并构成重复提醒，也与「这个阶段提示一次就行」冲突。 |
| 每次进入创建/导入都提示或每次返回都复检 | 不采用 | 重复打扰；已作答用户更不应再看到自家提示。 |
| **保留单张 intro 说明卡，Continue 静默单次探针，Later 跳过；结果永不上屏** | **推荐** | 兼顾首次系统授权正确触发、用户知情与随时跳过、本地流程零阻塞、已作答零打扰；实现改动最小且与全 App 中性弹层统一。 |

## 1. 状态机与整体流程

引导期状态收敛为 `idle`（无卡）→ `intro`（说明卡）→ `done`（已消费，无卡，不可再回 `intro`）。不保留 `probing` / `reachable` / `unreachable` 可见态。

| 阶段/条件 | 判定 | 界面 | 探针 | 本地流程 | 终态 |
|---|---|---|---|---|---|
| 非 iOS / `core.networkProbe` 不可用 | 控制器不可用 | 无任何卡 | 不调用 | 直接进入 | 本地完成 |
| 首次创建/导入入口，读权限为 `granted` | 已授权 | 不显示卡片 | 不调用 | 直接进入 | `done` |
| 首次创建/导入入口，读权限为 `restricted`/`denied` | 已拒绝/受限 | 不显示卡片、不显示失败层 | 不调用 | 直接进入 | `done` |
| 首次创建/导入入口，读权限失败/超时/不支持 | 无法确认，fail-closed | 不显示卡片 | 不调用 | 直接进入 | `done` |
| 首次创建/导入入口，读权限为 `unknown`/`notDetermined` | 尚未作答 | 显示 intro 说明卡（标题、正文、继续/稍后） | 尚未调用 | 等待用户选择 | `intro` |
| intro → 点「继续」 | 用户明确动作 | 关闭说明卡，不显示加载/探测中 | 立即调用一次 `core.networkProbe()`，不 await | 立即继续本地创建/导入 | `done` |
| intro → 点「稍后」/系统返回 | 用户明确跳过 | 关闭说明卡 | 不调用 | 立即继续本地创建/导入 | `done` |
| 探针返回任意结果（允许/拒绝/未作答/不可达/超时/命令错误） | 结果静默丢弃 | 无任何失败层/重试/前往设置 | 不再调用 | 不受影响 | 本地完成 |
| 引导完成后的正式登录/聊天需要网络且失败 | 解锁后状态机 | `NetworkUnreachableDialog`（不在引导期） | 既有状态机单次/重试 | 由既有网络门/会话流程接管 | 解锁后状态机 |

```text
接受条款 → 首次点创建/导入
  ├─ 非 iOS / 无探针 / granted / restricted / denied / 读取失败 → 直接本地创建/导入（无卡、无探针、无失败层）
  └─ iOS + 探针可用 + unknown（未作答）→ intro 说明卡
        ├─ 继续 → 关闭卡 + 单次后台探针（拉系统无线数据弹窗，不 await）→ 直接本地创建/导入
        │         └─ 探针结果任意（允许/拒绝/未作答/不可达/超时）→ 静默丢弃，无失败层、无复检、不重复提醒
        └─ 稍后/返回 → 关闭卡（不探针）→ 直接本地创建/导入；本次引导不再提示
引导完成后 → 正式登录/聊天首次联网失败 → 既有解锁后 networkPermission → NetworkUnreachableDialog（中性层）
```

### 关键时序与边界

1. **为什么是「首次点创建/导入」**：此时条款已接受、身份模式已选择，用户对下一步有明确预期；此时发一次探针可以触发系统首次无线数据弹窗；create 的本地助记词预览在 Continue/Later 之后才进行，不依赖网络，也不等待探针结果。
2. **Continue 必须同 tick 触发探针并继续导航**：先同步发起 `core.networkProbe()`（不 await，错误吞掉），同时关闭卡并执行原创建/导入动作；按钮立刻失能或由状态机防止二次触发，保证「仅一次」。系统弹窗覆盖在后续本地步骤上，用户作答后回到当前本地页。
3. **Later 不探针**：不发起任何请求；若系统权限仍未作答，之后正式登录/聊天首次实际联网时由系统自然触发授权弹窗，已有解锁后 `networkPermission` 的 `wirelessPromptPending` 静音保护避免与中性失败层同时出现；不在引导期再提醒。
4. **已拒绝/受限不重复提醒**：判定严格以 `cellularData` 状态为准，`restricted`/`denied` 不显示 intro，也不发布 `unreachable`（当前实现的缺陷点：`requestEntry()` 在 `restricted` 时进入 `unreachable`，需删除）。**真机验收阻塞项**：若实测发现用户拒绝系统弹窗后 `cellularData` 仍返回 `unknown`（如 b1-11 现象），必须先修正平台读取/判定或增加最小持久已提示标记，不能以重复弹卡接受上线。
5. **一次性持久边界**：最小实现以 `Onboarding` 挂载内存态保证本次引导流程只提示一次（Continue/Later/返回步骤 1 再选另一模式均不重复）；强杀后重开且系统权限仍为 `unknown` 属于已知边界（如 Wi-Fi-only 设备或从未作答）。系统已作答（允许/拒绝）后状态由 OS 持久化，重开会自然跳过。若产品要求跨强杀严格一次，再另行评估安装级持久标记（需新增存储/契约，非本轮最小改动）。
6. **无失败层、无重试、无复检**：引导期不渲染 `unreachable`、不显示「前往设置/重试/稍后」三按钮失败层、不订阅 `onAppState` 做 300 ms 后台复检；`probing` 可见态与 `checking` 文案在引导期不再使用。`network.unreachable.*` 仅留给解锁后 `NetworkUnreachableDialog`。

## 2. 文案清单（en / zh-Hans）

### 2.1 引导期 intro 说明卡（建议采用；待实现/i18n 排期，不改当前已落码值）

| 键 | en | zh-Hans |
|---|---|---|
| `network.onboarding.title` | Turn on network access | 开启网络访问 |
| `network.onboarding.body` | Keel needs network access to send messages and sync. After you tap Continue, the system may ask whether Keel can use wireless data — please allow it. You can change this later in Settings. | Keel 需要联网来收发消息和同步。点「继续」后，系统可能询问是否允许 Keel 使用无线数据，请选择允许；之后可在系统设置中调整。 |
| `network.onboarding.continue` | Continue | 继续 |
| `network.later` | Later | 稍后 |

文案原则：① 明确联网用途（收发消息与同步）；② 把可能出现的系统弹窗绑定到「继续」，让用户知道点哪个按钮触发；③ 保留「可能」，不承诺系统弹窗一定出现；④ 说明之后可在系统设置调整；⑤ 不出现「权限被拒/无权限」等归因字样，不提前描述失败层、不写设置路径；⑥ 不加「成功/失败」结果承诺。

### 2.2 解锁后 `NetworkUnreachableDialog`（不在引导期渲染；文案/样式口径保持既有）

- 标题 `network.unreachable.title`「无法连接网络 / Can't connect」保持中性，不归因权限。
- `network.unreachable.body`、`iosFirstUse`、`iosPath`、`androidPath`、`openSettings`、`retry`、`later` 仅供解锁后状态机使用；本次不从引导期展示、不改变其既有文案。
- **待真机核对项（不阻塞文档同步）**：zh-Hans iOS 实际系统项名可能是「无线局域网与蜂窝网络」，当前 i18n 与文档写「WLAN 与蜂窝网络」；需在对应 iOS 系统版本/语言环境下核对后统一（英文一并核对 `WLAN & Cellular Data` 是否随系统版本/区域显示不同），核对前不改 i18n。

## 3. 视觉、组件与无障碍

- **统一规范**：intro 继续使用 `.sheet-wrap.network-modal` + `.sheet.network-dialog.is-ios`（iOS 居中 320px、16px 圆角、1px `--border-control`、`sheet-head` 17px 标题、`divider`、`network-dialog-actions` 纵向按钮、iOS 最小 44pt、8px 间距、无 `--danger` 红、浅深色语义 token），与解锁后 `NetworkUnreachableDialog` 同一套 CSS 类。**不需要为引导期另造样式，也不存在「两种样式需要合并」的问题**：引导期只剩 intro 一张卡，视觉天然与全 App 中性弹层一致。
- **按钮主次**：主按钮「继续」（primary，默认焦点），次按钮「稍后」（secondary）；纵向全宽排列；iOS 返回=稍后；`role="dialog"`、`aria-modal="true"`、`aria-labelledby="onboarding-network-title"`、`useDialogFocus(ios, dialogRef, onLater)` 焦点陷阱保持不变。
- **正文排印（可选全局改进，不在本轮源码范围）**：当前 `.network-dialog` 主正文沿用 `.hint` 11px `--text-muted`，对信息型说明偏小且与辅助信息同权重。若提升为 13px `--text-body`、line-height 1.5，必须作为 `.network-dialog` 共享样式同时作用于解锁后 `NetworkUnreachableDialog`，不得只改引导期卡片造成分叉。
- **不使用**：不显示 `probing` 加载态/转圈、不显示失败层、不使用红色危险态、不加权限图标或胶囊、不仿系统弹窗、不新增图标。
- **Android**：不渲染该组件、不显示任何 iOS 文案；解锁后 Android 中性层仍用其既有 `androidPath`。

## 4. 对实现的最小改动要求（待主 PM/架构师排实现批，本会话不改源码）

1. **`packages/ui/src/onboardingNetworkPrompt.ts`**
   - 状态收敛为 `idle | intro | done`（或等价终态），去掉可见 `probing`/`reachable`/`unreachable`、`onAppState` 复检、`retry()` 与 UI 侧探针 deadline 逻辑。
   - `requestEntry()`：`pending` → `intro`；`granted`/`restricted`/`unavailable` → **直接返回 `proceed` 并进入终态，不发布 `unreachable`/`skipped` 可见卡**；读权限 1 s 超时/异常 fail-closed 直接本地。
   - `continueFromIntro()`：仅 `intro` 可触发；先同步调用一次 `deps.probe()`（不 await、错误吞掉、单飞/防重入），随后发布 `done`；不新增任何可见状态。
   - `later()`：仅 `intro` 可触发；不调用 `probe()`，发布 `done`。终态后 `requestEntry()` 始终返回 `proceed`，不再显示 intro。
2. **`packages/ui/src/OnboardingNetworkPrompt.tsx`**
   - 只渲染 `intro` 分支；删除 `probing` 与 `unreachable` 分支、删除 `onRetry` prop 与 `checking` 文案引用；保留 iOS 判断、焦点陷阱、返回=稍后、按钮结构与无障碍属性。
3. **`packages/ui/src/Onboarding.tsx`**
   - Continue：`continueFromIntro()` 后立即 `runPendingNetworkAction()`（不等待探针）；Later/返回：立即继续本地；移除 `retryNetworkPrompt`/`onRetry` 传递及 `onAppState` 对引导控制器的订阅；保留 `dispose()` 清理，确保卸载取消/忽略挂起读取。
4. **i18n 与测试**
   - 按 §2.1 更新 `network.onboarding.body`（en/zh-Hans）；`network.onboarding.checking` 已无引导期用途，可在确认全仓无引用后清理；`network.unreachable.*` 保留给解锁后。
   - 更新 `onboardingNetworkPrompt.test.ts`、`onboardingFinal.test.ts`、`networkPermission.test.ts`、`onboardingNetworkPrompt` 相关源码断言：去掉 probing/unreachable/retry/foreground recheck 期望；新增 granted/restricted/denied/unavailable 均直接 proceed 且无 UI 变化；Continue 只调用一次探针且不等待；Later 不调用；终态后不再显示 intro；copy 精确断言更新为新正文；Android 不渲染/不调用。
5. **不得改变**：内核 `network_probe` 规则（固定 `GET /v1/health`、无 body/鉴权/敏感参数、5 s deadline、不查 vault/不写库/不进门）、解锁后 `networkPermission` 状态机与 `NetworkUnreachableDialog`、不开启 `network_enable`/不登录/不建 WS/不注册 push、冷启动零静默请求。

## 5. 验收要点（下阶段/下版本执行，不改变本轮只评审边界）

1. **冷启动与条件**：未接受条款/未点创建导入零请求；Android 引导期网络请求为 0、无 iOS 文案；桌面不接入。
2. **iOS 首次未作答（unknown）**：接受条款后首次点创建/导入出现且仅出现一张 intro；文案/按钮/样式符合 §2.1/§3；页面无加载/探测中。点「继续」后系统无线数据弹窗被拉起，本地创建/导入立即继续不卡住；系统弹窗出现后无论选择允许/仅无线局域网/不允许，均不再出现失败层/重试/前往设置，不重复弹卡；本地流程可正常完成。后台探针至多一次固定 `/v1/health`。
3. **「稍后」**：不产生探针请求（服务器日志/抓包为 0），立即进入本地创建/导入；本引导流程内返回步骤 1 再点另一模式也不再弹 intro。
4. **已作答不打扰**：已授权（granted）直接本地、无 intro、无探针；已拒绝/受限（restricted/denied）直接本地、无 intro、无探针、无 unreachable 失败层；**复测 b1-11 场景并确认 `cellularData` 返回 restricted/granted 而非 unknown（否则作为阻塞项处理）**。
5. **探针失败静默**：拒绝系统弹窗、Wi-Fi-only、无 SIM、断网、超时、命令报错下均无任何引导期失败弹层/重试/复检，本地流程正常。
6. **引导后衔接**：完成创建/导入后，正式登录/聊天需要网络且失败时由既有 `networkPermission` 中性层处理：中性文案不归因权限、按钮主次与无障碍符合既有规范；引导期不弹该层。
7. **zh-Hans 路径待核对**：解锁后 iOS 设置路径文案核对「无线局域网与蜂窝网络」vs「WLAN 与蜂窝网络」，核对结果回填 i18n/文档后再冻结。
8. **无障碍/视觉**：`role="dialog"`、`aria-modal="true"`、`aria-labelledby`、默认聚焦「继续」、焦点陷阱、返回=稍后、按钮热区 ≥44pt、间距 ≥8px、浅深色对比与中英文无截断/溢出；不显示 danger 色。
9. **一次性边界记录**：强杀重开且 OS 仍 unknown 的已知边界在验收记录中注明；不影响已作答路径的不重复提醒验收。

## 6. 文档同步记录（本轮已按新口径更新，未提交）

1. `docs/design/network-permission-ux.md`：顶部覆盖说明、§4.1 引导期、§9 注记与 `zh-Hans` 路径待核对项、§10 引导期测试、§14.1 全段、§14.2 单说明卡视觉/文案评审、新增 §14.3 最终方案摘要与验收要点（与本文一致）。
2. `docs/design/ui.md`：顶部 Bug 1 说明、§6.4 引导期断言、§7.1 第 1 步例外（仅 unknown 说明卡、已作答直接本地、Continue 后无失败层/不提醒直接继续、无复检）。
3. `docs/tech/permission-center-proposal.md`：顶部覆盖说明、§6.1 第 6 项、§7.1 生效段与 iOS 真机正常路径（同步内核 5 s deadline / UI 不等待口径）。
4. `docs/tech/messaging-mvp-plan.md`：顶部覆盖段、产品规则、完成定义。
5. `docs/tech/storage-readiness-design.md`：无 unreachable 失败层表述，保持此前已同步版本。
6. 本文 `docs/design/onboarding-network-prompt-review-20261222.md`：本文件即全面评审记录。

> 本轮只做设计评审与文档更新；实现侧尚未按新口径修改，待主 PM/架构师排实现批。本会话不改源码、不构建、不 commit/push。
