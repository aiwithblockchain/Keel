# Keel · 应用权限中心与统一权限检查高保真设计（2026-12-20 / 2026-12-22 重设计）

> **2026-12-22 重设计（用户口述定稿 + 主 PM 裁决 Q1–Q10 + 方案 B，设计定稿 v4；主 PM/用户最终定稿覆盖旧 Q11）**：新增「创建/导入身份成功进入空聊天列表后统一权限检查」流程与「开启网络访问」界面；引导期（创建/导入）零权限提示、零权限检查、不读权限；废止 `OnboardingNetworkPrompt` 说明卡与 `cellularData` 判定。**登录后统一检查无任何自定义权限列表页**：第一次 `/v1/health` 成功→直接触发系统通知权限授权弹窗（D31；未询问弹系统框，已拒绝/受限/已允许/不可请求跳过）→结束；失败→直接触发系统通知权限授权弹窗→第二次 `/v1/health`；成功→结束；仍失败→「开启网络访问」界面（前往设置/重试/稍后）→结束。麦克风/相机/相册只在真正使用时弹系统授权（相册走系统照片选择器）；旧「权限设置」列表页已删除。**设置 → 权限中心保留管理入口**：新消息通知/网络/录音与麦克风/相机/Face ID；所有权限行统一二态「已开启/未开启」，网络行无状态「前往设置」，Face ID 保留「管理」；相册不占行。完整 UI/UX 规范见 [`permission-redesign-ui-20261222.md`](permission-redesign-ui-20261222.md)，技术设计见 [`permission-redesign-20261222.md`](permission-redesign-20261222.md)（已同步 Q13 技术稿最终冻结 sha `705cf902320767d070c3593a7efdf48a0c11859db8c5029738b2573fea79d42d`；旧 v3 sha `e9a2daac…` 已作废）。
>
> **可交互文件**：[`permissions-hifi-20261220.html`](permissions-hifi-20261220.html)（自包含 HTML，无外部资源；`?theme=light&lang=en&platform=android&size=390` 可切换）。
> **规范基线**：`docs/design/ui.md` §2.17 / §6.4；设置 IA 见 §6.1 / §6.2。

---

## 0. 设计依据（ui-ux-pro-max 规则与 D32 token）

| 优先级类别 | 采用的规则 | 对本设计的落实 |
|---|---|---|
| 1 Accessibility | 对比 ≥4.5:1、焦点可见、整行语义、状态不只靠颜色、动态内容 `aria-live` | 状态用普通文字，不只靠颜色；可操作行整行 `<button>`；行内无 switch/嵌套交互；banner `role="status"`；焦点环 2px |
| 2 Touch & Interaction | 触控 ≥44×44px（iOS）/ ≥48dp（Android）、热区间距 ≥8px、按压反馈、加载态 | 整行热区高 ≥64；请求/跳转期间 `aria-busy` 防重复点击；按钮 ≥44/48 |
| 3 Performance / 稳定布局 | 状态切换不引起布局跳动 | 单行「图标 + 名称/副文案 + 右侧文字」稳定布局，右侧文本不换行；`prefers-reduced-motion` 降级动画 |
| 4 Style | 一致性、内联 SVG、不用 emoji、克制列表 | 全部图标为内联 SVG symbol（24 viewBox、stroke 1.75）；单张实线卡片；无胶囊、虚线框、标签 |
| 5 Layout & Responsive | 375/390 双档、安全区、无横向滚动、文本不截断 | 375×812 / 390×844 实测；网络行副文案最多两行；底部安全区留白 |
| 6 Typography & Color | 正文 ≥12、语义色 token、浅深色对比 | 标题 17/22、行名 14/650、右侧状态 13/400（muted）、副文案 12；不写死组件级 hex |
| 7 Animation | 有意义的短反馈、reduced-motion | 重检脉冲 1100ms 渐隐；`prefers-reduced-motion: reduce` 近 0ms；系统弹窗/设置页不仿绘 |
| 8 Forms & Feedback | 错误就近、加载反馈 | 打开系统设置失败在行内显示简短错误可重试；跳转中 `aria-busy`/「正在打开…」 |
| 9 Navigation | 可预期返回、平台官方深链、不造死按钮 | 返回固定回 Settings 根页；仅用系统官方入口（通知设置页 / 本应用设置页 / Android 应用详情页）；网络行按系统真实页面跳转 |
| 10 数据展示 | 不靠颜色单独传达 | 所有权限行统一二态「已开启 / 未开启」；Face ID 保留「管理」；网络行无状态 |

---

## 1. 用户口径与设计目标

- **引导期零打扰**：创建/导入身份全过程不弹任何系统权限、不显示自家说明卡、不做权限检查；输入法触发的系统网络请求不处理、不引导；创建/导入成功后默认进入空聊天列表。
- **首次进入空聊天列表后一次统一检查（方案 B，最终定稿）**：`keel.permissionGuide.v1` 单条 `{version:1,address,state:"pending"|"completed",updatedAt}`；仅创建/导入成功（`Onboarding.onComplete`）写/保留同地址 `pending`（已 `completed` 则保持不重复），仅同地址 `pending` 首次进入 Chats 触发；`probe1`（GET /v1/health，5 s）成功或失败都进入 `notify`（无 App 自绘界面，直接触发系统通知权限授权弹窗 D31；仅未询问且可请求时弹系统框，已允许/已拒绝/受限/不可请求静默跳过；30 s deadline 超时重读后继续）；之后 `probe1` 成功 → `done`（写 `completed`），`probe1` 失败 → `probe2`（全新 5 s）；`probe2` 成功 → `done`（写 `completed`），仍失败 → `networkGuide`（开启网络访问）：前往设置返回 true 后下次 active 静默复检一次（成功→`done`）、重试→全屏 `probe2`（成功→`done`/失败回本页）、稍后→`done` 写 `completed`。完成写 `completed` 同地址永不重复；已有身份无 pending 不触发；新身份中途锁屏/强杀保留 pending，下次同地址从 `probe1` 恢复（不持久化半途阶段）；擦号/删号/清应用数据删除该键；损坏/非法 JSON 视为无标记并覆盖修复，存储异常降级进程内。
- **系统弹窗出现时机（含唯一例外）**：统一检查 `notify` 步骤在通知未询问且可请求时直接触发系统通知权限授权弹窗（D31 门控；能力缺失回退平台通知请求）为唯一无用户动作例外；其余系统弹窗均在用户动作后按需出现：权限中心相机/麦克风仅点击对应行触发，不自动连弹系统框。
- **系统设置式极简列表**：权限中心为单卡普通列表；行 = 图标 + 权限名（网络行有路径副文案）+ 右侧二态状态或动作文字；可操作行带 chevron；无胶囊、分组标题、legend/footnote、应用级通知开关或伪开关。**统一检查无任何自定义权限列表页**（旧四行页已删除）。权限中心顺序 iOS 通知→网络→录音与麦克风→相机→Face ID，Android 无 Face ID。所有权限行只显示已开启/未开启。
- **平台诚实**：
  - **相册**：双端系统照片选择器（iOS PHPicker、Android Photo Picker）不进入统一检查页、不在权限中心占行，不显示相册说明行，不新增相册权限声明/请求、不读取权限状态；聊天选图始终走系统选择器。
  - **网络**：无法可靠读取系统无线数据权限状态；权限中心网络行只做系统设置跳转（无状态、不探测、不保存、不读状态）；运行期网络失败由既有中性提示与 `networkGuide` 处理。
  - **通知**：经 D31 门控；统一检查 `probe1` 结束后（无论成功或失败）未询问可请求时直接弹系统通知权限授权弹窗；权限中心通知行统一二态。
  - **Face ID**：仅在 Settings → Security → Lock & password 管理；权限中心仅 iOS 保留 Face ID 行（二态「已开启/未开启」+ 保留「管理」）。
- **使用中权限**：麦克风/相机在真正使用时再检查并弹系统授权框；相册始终使用系统照片选择器，不请求整库权限；会员门槛先于权限。

---

## 2. 信息架构

### 2.1 Settings 根页

```
Settings
├─ [Account card]
├─ Membership        Membership              Free ›
├─ General           Appearance              System ›
│                    Storage & data                  ›
│                    App permissions                 ›   ← 唯一权限中心入口
├─ Security          Lock & password                 ›   ← Face ID / 自毁密码仍在此管理
│                    Disappearing messages          On ›
│                    Blocked accounts               0  ›
└─ Help & legal      Support / Report abuse / Community guidelines / Terms / Privacy / About Keel
```

`General` 无独立 Notifications 入口；`Lock & password` 保留生物识别开关与自毁密码行（内部 `duress` 不变）。

### 2.2 权限中心 App permissions 页

```
‹  App permissions
┌──────────────────────────────────────────────────────┐
│ [bell]   新消息通知           已开启 / 未开启 › │  ← 二态文字，未开启可点
│ [net]    网络                                        │
│          在 设置 → 蜂窝网络 → Keel → 无线数据 中调整 │
│                                    前往设置        › │  ← 无状态；主文案即动作
│ [mic]    录音与麦克风                 已开启 / 未开启 › │
│ [camera] 相机                         已开启 / 未开启 › │
│ [face]   Face ID                已开启 / 未开启 管理 › │  ← 仅 iOS
└──────────────────────────────────────────────────────┘
```

- **iOS 行顺序**：Notifications → Network → Recording & microphone → Camera → Face ID。
- **Android 行顺序**：Notifications → Network → Recording & microphone → Camera（不显示 Face ID）。
- **双端均无相册行**（不显示相册说明行，不查询 `getPermission("photos")`）。
- 页面只有 appbar + 一张权限卡片 + 必要行内错误；无顶部 legend、无分组标题/项数、无底部 footnote。
- 所有权限行：左 36×36 图标块 + 权限名（14/650）；右侧二态文字（`已开启 / On` 或 `未开启 / Off`，13/400 muted）+ 可操作 chevron；**UI 不出现「已允许/未询问/已拒绝/受限/未知/Allowed/Not asked/Denied/Restricted/Unknown」等系统术语**。已开启只读无 chevron；未开启可点击。
- 通知/麦克风/相机行：内部按真实状态决定点击动作，但显示层统一二态。
- 网络行：图标 + 名称 + 名称下 12px muted 路径副文案；右侧主文案 `前往设置 / Open Settings`（accent-ink 动作文字，不是状态）+ chevron；**不渲染状态列**。
- Face ID 行（仅 iOS）：二态文字 + 右侧「管理 / Manage」+ chevron；管理进入 Lock & password。
- 整行最小高度 64，iOS ≥44pt、Android ≥48dp；整行是唯一热区；行内无 switch。

### 2.3 统一检查（无权限设置列表页）

```
登录后统一检查（无自定义权限列表页）
probe1（GET /v1/health · 5s）
  ├─ 成功 → 系统通知权限授权弹窗（D31；仅未询问且可请求时弹系统框；已允许/已拒绝/受限/不可请求跳过）→ done（写 completed）
  └─ 失败 → 系统通知权限授权弹窗（同上）
        └─ probe2（GET /v1/health · 全新 5s）
              ├─ 成功 → done（写 completed）
              └─ 仍失败 → 开启网络访问（前往设置 / 重试 / 稍后）
                    ├─ 前往设置返回 true → settingsReturnPending → 下次 active 静默复检（成功→done / 失败留本页）
                    ├─ 重试 → 全屏 probe2（成功→done / 失败→networkGuide）
                    └─ 稍后 → done（写 completed）
```

统一检查只包含一次网络健康检查 + 必要时系统通知授权弹窗，且不展示自定义权限列表页：通知（系统通知权限授权弹窗，OS 呈现不仿绘）与网络可达性探针。「权限设置」四行页（通知/网络/录音与麦克风/相机、`permissions` 阶段、`permissionsDone`、继续按钮）已按最终定稿整体删除；麦克风/相机/相册只在真正使用时申请或走系统照片选择器。

## 3. 平台权限清单与行顺序

| 顺序 | 行 | 图标 | iOS | Android | 右侧显示与动作 |
|---|---|---|---|---|---|
| 1 | `Notifications / 新消息通知` | bell | 显示二态：已开启 / 未开启 | 同左 | granted（含 limited 如出现）→ `已开启 / On` 只读；其余 → `未开启 / Off` 可点（内部未询问且可请求走 D31 门控 `pushSetEnabled(true)` / 能力缺失回退 `requestPermission("notifications")`；已拒绝/受限/未知/不可请求走 `openAppSettings("notifications")`） |
| 2 | `Network / 网络` | network | 无状态跳转行：名称 + 路径副文案；右侧 `前往设置 / Open Settings` + chevron | 同左（副文案因机型而异） | 点击 `openAppSettings("app")`（iOS Keel App 系统设置页；Android 应用详情页 `ACTION_APPLICATION_DETAILS_SETTINGS`）；不读/不显示状态；单飞、false/抛错行内错误可重试 |
| 3 | `Recording & microphone / 录音与麦克风` | mic | 显示二态：已开启 / 未开启 | 同左 | on → `已开启 / On` 只读；off → `未开启 / Off` 可点（内部 `notDetermined && canRequest` → `requestPermission("microphone")`；其余/不可请求 → `openAppSettings("app")`） |
| 4 | `Camera / 相机` | camera | 显示二态：已开启 / 未开启 | 同左 | 同麦克风（`requestPermission("camera")`） |
| 5 | `Face ID` | face | 仅支持设备显示：二态 `已开启 / 未开启` + 「管理」 | 不渲染 | 整行/管理进入 Settings → Security → Lock & password；不弹认证框、不提供请求 |

**渲染规则**：只渲染当前平台支持且已实现的系统权限行；不适用项隐藏；相册不占行；所有权限行只渲染二态（已开启/未开启）；网络行不读取 `getPermission`，不使用 `cellularData`。`limited` 仅契约兼容保留，不在本页渲染。

---

## 4. 状态文字与行样式

### 4.1 权限中心所有权限行统一二态（Q10）

| 内部状态（不显示） | 显示（zh / en） | 通知行点击行为 | 麦克风/相机行点击行为 |
|---|---|---|---|
| `granted`（含 limited 如出现） | 已开启 / On | 只读 | 只读 |
| `notDetermined` 且可请求 | 未开启 / Off | 有推送能力走 D31 门控 `pushSetEnabled(true)`；能力缺失回退 `platform.requestPermission("notifications")` | `platform.requestPermission(kind)` 弹系统授权 |
| `denied` / `restricted` / `unknown` / 不可请求 | 未开启 / Off | `platform.openAppSettings("notifications")` | `platform.openAppSettings("app")`（iOS 本应用设置页 / Android 应用详情页） |

显示层统一归一：`granted`（含 limited 如出现）→ 已开启；其余全部 → 未开启。动作判定仍按内部真实状态；不维护第二套持久状态。权限中心 Face ID 行亦二态 + 保留「管理」进入 Lock & password；内部动作判定不变。

### 4.2 状态文字与行结构

- 所有权限行右侧仅显示 `已开启 / On` 或 `未开启 / Off`；不出现 `已允许/未询问/已拒绝/受限/未知` 或英文对应系统术语。
- Face ID 行（仅权限中心 iOS）：二态文字 + 「管理 / Manage」+ chevron；不弹认证框，管理进入 Lock & password。

- 右侧状态为**普通文本**（muted 色、13px），不使用胶囊、图标状态、彩色强调或虚线框。
- 行结构：左 36×36 图标块（内联 SVG，无 emoji）+ 权限名（14/650）；仅网络行在名称下显示 12px 路径副文案；右侧状态/动作文字 +（Face ID）「管理」+（可操作行）chevron。
- 普通权限行不显示用途/动作副文案；不使用「点按授权」「尚未询问 · …」等拼接提示；可点性由 chevron 与整行点击表达。
- Face ID 行统一二态「已开启/未开启」+「管理」+ chevron；进入 Lock & password；内部状态仍保留用于动作判定。

---

## 5. 点击、跳转与返回重检

### 5.1 权限中心行为决策

```
点击权限行
├─ Notifications（未开启 / Off）
│    ├─ 内部 notDetermined && canRequest && 有 push 能力
│    │    └─ D31 门控 pushPrompt.setEnabled(true) / push_set_enabled
│    │         → 触发系统通知授权并同步 push.enabled
│    ├─ 内部 notDetermined && canRequest && 推送能力缺失
│    │    └─ platform.requestPermission("notifications")
│    ├─ 内部 denied / restricted / unknown / canRequest=false
│    │    └─ platform.openAppSettings("notifications") → 系统通知设置页
│    └─ granted（已开启）→ 只读
├─ Network（无状态；权限中心行，位于通知之后、录音与麦克风之前）
│    └─ platform.openAppSettings("app") → iOS Keel App 设置页 / Android 应用详情页
│         （单飞；false/抛错行内错误可重试；返回不读状态/不触发 probe）
├─ Camera / Microphone（显示层统一已开启/未开启）
│    ├─ 内部 notDetermined && canRequest → platform.requestPermission(kind) → OS 系统权限请求
│    ├─ 其余未开启/不可请求 → platform.openAppSettings("app")（iOS 本应用设置页 / Android 应用详情页）
│    └─ 已开启 → 只读
└─ Face ID（iOS，二态显示）→ Settings › Security › Lock & password
```

- 进入 App permissions 页只读，不自动弹系统权限框/D31 弹层；请求仅由用户点击触发。
- 打开系统设置失败行内显示简短错误，可重试或返回；不程序化改开关、不伪造已允许。
- 返回 App / 回前台重新读取系统权限与推送状态；行就地刷新为二态（网络行不读状态/不触发 probe；其它行刷新）。
- 从功能入口（拍照/录音/通知）返回且已允许后继续原待办；语音回到输入区提示「按住录音」，不自动开始。

### 5.2 官方深链边界（壳实现）

| 入口 | iOS | Android | 回退/限制 |
|---|---|---|---|
| Notifications | iOS 16+ 系统通知设置页（target `notifications`）；更早版本回退本应用设置页 | 系统通知设置页（target `notifications`） | 打开失败行内错误可重试 |
| Network（权限中心行） | `openAppSettings("app")` → Keel App 系统设置页（公开 API 无法直达无线数据子页；文案引导 设置 → 蜂窝网络 → Keel → 无线数据，系统项名待真机核对） | `openAppSettings("app")` → 现有 `ACTION_APPLICATION_DETAILS_SETTINGS` 应用详情页 | 不新增 target/bridge/权限读取；不承诺直达无线数据开关；无状态、不探测、不保存 |
| `networkGuide`「前往设置」 | `openAppSettings("network")`（当前与 `"app"` 落同一 App 设置页） | `openAppSettings("network")`（当前与 `"app"` 落同一应用详情页） | 与权限中心网络行文案/页面一致；返回 `true` 等待前台静默复检，`false`/抛错可重试 |
| Camera / Microphone | 仅本应用设置页（target `app`） | 仅应用详情页（target `app`） | 不承诺直达相机/麦克风开关；禁用私有 `App-Prefs` URL |
| Face ID | 不跳系统设置；转 Lock & password | 不渲染 | — |
| 相册 | 不占行；系统选择器直接使用，无跳转 | 同左 | 不申请相册权限 |

- 契约沿用 `AppSettingsTarget = "app" | "notifications" | "network"`；不扩展 per-permission target；壳按平台映射并返回 `boolean`。
- 防重复点击：`inFlight` 期间行 `aria-busy`，避免重复打开/重复请求；打开失败行内错误可重试。

### 5.3 返回重检与反馈

- 触发：`AppState` 回 active、页面可见、系统权限请求 promise resolve、D31 门控完成后。
- 重读：系统权限 `getPermission(kind)` + `pushStatus()`；通知行按二态归一展示。
- 反馈（行就地刷新 + 1100ms 脉冲，reduced-motion 关闭；banner `role="status"` `aria-live="polite"`）；网络行不显示状态/反馈状态。
- 使用中权限：扫码/拍照、录音入口真正使用时检查：`notDetermined && canRequest` → 弹系统授权弹窗；`denied/restricted` → 入口说明 + 前往设置；`allowed` → 继续；相册始终系统选择器，不请求整库权限。

---

## 6. 通知 D31 门控与统一检查 `notify`

- **读取**：优先 `core.pushStatus()`；能力缺失回退 `platform.getPermission("notifications")`。
- **请求**：有推送控件时必须走 `pushSetEnabled(true)` / `push_set_enabled`（经共享 `pushPrompt` 同步 `push.enabled` / token），禁止裸调 `permission_request("notifications")`；能力缺失回退 `platform.requestPermission("notifications")`。
- **统一检查 `notify` 步骤**：无 App 自绘界面；仅 `notDetermined && canRequest` 时由 D31 门控 `pushSetEnabled(true)` 直接触发系统通知权限授权弹窗（能力缺失回退 `platform.requestPermission("notifications")`）；无自绘说明步骤、无「暂不开启」按钮；30 s deadline 超时重读；迟到结果忽略。
- **已决定/不可请求**：已允许/已拒绝/受限/不可请求不弹系统框，静默写 D31 处理态并按先前 `probe1` 结果继续（成功 → `done` 写 `completed`；失败 → `probe2`）。
- **D31 防重复**：`notify` 处理完通知权限后按结果写既有 `keel.pushPrompt.v1` 状态（允许→强提示已处理；拒绝→`recordStrongPromptDenied`；超时/未开启→`dismissStrongPrompt`；静默通过也按状态写入相应处理态），确保聊天列表不再重复弹 D31 强/弱提示；不维护第二套通知状态。
- **权限中心通知行**：二态展示见 §4.1；内部动作仍走 D31/系统设置；不绕过门控。
- 页面不提供 Preview / Sound / Badge 等假开关。

---

## 7. 视觉规范（D32 语义 token）

- **配色**：深色 `--bg #0B1220`、`--surface rgba(233,244,242,.055)`、`--surface-2 rgba(233,244,242,.095)`、`--text #E9F4F2`、`--accent #5EEAD4`、`--accent-dim rgba(94,234,212,.14)`、`--accent-ink #0C6E66`（浅色）/`#5EEAD4`（深色）、`--text-muted #52616B`（浅色）。右侧状态用 muted 普通文字；网络行「前往设置」与 Face ID「管理」使用 accent-ink 文本强调。
- **字体**：系统字体栈 + PingFang SC / Hiragino Sans GB / Microsoft YaHei；标题 17/22、行名 14/650、副文案 12/400、右侧状态/动作 13/400；支持 Dynamic Type，不截断关键状态。
- **布局**：375×812 / 390×844；内容 padding 14–16；行高 ≥64；单张卡片 radius 15；无分组标题/底部说明；底部安全区。
- **触控与反馈**：所有行/按钮 ≥44×44（Android ≥48×48）；1px 分隔线；hover/active `--surface-2`，80–150ms，无位移；焦点环 2px `--focus-ring` + 2px offset。
- **动效**：重检脉冲 1100ms；`prefers-reduced-motion: reduce` 近 0ms；系统弹窗/设置页不仿绘。
- **图标**：内联 SVG（24 viewBox、stroke 1.75、currentColor），无 emoji/外部字体/图片；装饰图标 `aria-hidden`。
- **返回**：appbar 左返回 44×44 `aria-label="返回 / Back"`，返回 Settings 根页；Android 系统返回等价。

---

## 8. D31 强/弱通知提示变体（高保真同步）

> 依 `ui.md` §2.17：通知权限申请必须经现有 D31 门控（`push_set_enabled` / `pushPrompt.setEnabled(true)`），不得绕过门控直调系统弹窗。高保真稿第 4 节有完整样张（强提示底部弹层 + 3 张弱提示变体）。
> **2026-12-23 统一检查口径**：新建/导入身份后首次进入 Chats 的统一检查 `notify` 直接自动触发系统通知权限框（不先展示强提示层）；本节 8.1 强提示仅保留为无 `pending` 引导标记时的运行期/兜底提示（已有身份/升级用户等），弱提示/冷却规则不变。详见 `permission-redesign-20261222.md` §5.2 与契约 §1.6。

### 8.1 强提示（App 自绘底部弹层，每安装最多 1 次）

- 触发：§2.17 环境门满足、`push.enabled=true`、permission `undetermined`、`!strongShown`（Chats 主界面 ready，不在 onboarding/锁屏/条款/登录/支付/发送/扫码/网络弹框等）。
- 结构：复用 `.sheet.sheet-dock`；无倒计时/勾选/遮罩陷阱；不模仿系统弹窗。
- 文案（zh / en）：
  - 标题：`开启通知，第一时间知道有新消息` / `Get notified of new messages`
  - 正文：`Keel 只提示你收到新消息，不会显示消息内容或发送者；你可以随时在设置里关闭通知` / `Keel only alerts you when a new message arrives. It never shows the message content or who sent it. You can turn notifications off anytime in Settings.`
  - 主按钮：`开启通知` / `Turn on notifications` → 走 D31 门控 `pushSetEnabled(true)`；失败在弹层内显示 `无法开启通知，请重试。 / Couldn’t turn on notifications. Try again.`，可重试或关闭。
  - 次按钮：`暂不开启` / `Not now`、点击遮罩、Android 返回 → 只关闭，不调 core/平台、不改 enabled/权限；写 `strongShown=true`、`ignores+=1`、`cooldownUntil=max(now+7d)`。
- 展示即写 `strongShown=true`；被拒/关闭后按 §2.17 冷却，不重复弹系统框。

### 8.2 弱提示（非阻塞 inline，共享忽略/冷却/会话额度）

| 变体 | 触发 / 状态 | 标题与正文（zh / en） | 按钮与动作 |
|---|---|---|---|
| `undetermined` | `push.enabled=true`、permission undetermined、已展示过强提示、无冷却、会话额度未用（Chat 首次发送/收到新消息后，或 App permissions 页进入/恢复前台） | `开启通知，第一时间知道有新消息` / `Get notified of new messages`；`收到新消息时提醒你，不显示消息内容或发送者。` / `Get notified when a new message arrives. Message content and sender stay hidden.` | 主 `开启通知 / Turn on notifications` → D31 门控 `pushSetEnabled(true)`；次 `忽略 / Ignore` → 关闭并记忽略/冷却 |
| `denied · iOS` | permission denied、`push.enabled=true`、频控允许 | `通知未开启` / `Notifications are off`；`通知未开启，前往系统设置允许通知` / `Notifications are off. Go to system settings to allow notifications.` | 主 `前往设置 / Open Settings` → 打开系统通知设置页并 acknowledge（7 天冷却、不增加 ignores）；次 `忽略 / Ignore` |
| `denied · Android` | permission denied、`push.enabled=true`、频控允许 | 同上 | 冷却结束：主 `重试 / Try again` → D31 门控重试；次 `前往设置 / Open Settings` → 通知设置页并 acknowledge；`忽略 / Ignore`；冷却期内主为 `前往设置`、无重试 |

弱提示展示即占本会话额度并启动冷却（7 天），不阻断输入/滚动；点弱条 Open Settings 后标 acknowledge；忽略共存 `ignores<2` 上限。系统未允许时弱条只引导系统设置或走 D31 门控，不模拟系统授权。

---

## 9. 双语文案与 i18n 设计

| 设计键（建议） | en | zh-Hans |
|---|---|---|
| `settings.permissions` | App permissions | 应用权限 |
| `permission.notifications` | Notifications | 新消息通知 |
| `permission.notifications.on` / `.off`（所有权限行通用二态，或通用 `permission.state.on/off`） | On / Off | 已开启 / 未开启 |
| `permission.network` / `.openSettings` | Network / Open Settings | 网络 / 前往设置 |
| `permission.network.pathIos` | Adjust in Settings → Cellular → Keel → Wireless Data | 在 设置 → 蜂窝网络 → Keel → 无线数据 中调整 |
| `permission.network.pathAndroid` | Adjust in system app settings or data usage (varies by device) | 在系统应用设置或流量使用中调整（因机型而异） |
| `permission.microphone` | Recording & microphone | 录音与麦克风 |
| `permission.camera` | Camera | 相机 |
| `permission.faceId` | Face ID | Face ID |
| `permission.action.manage` | Manage | 管理 |
| `permission.banner.updated` | Permission updated: {name} is now on. | 权限已更新：{name}已开启。 |
| `permission.banner.returnedAllowed` | Returned from system settings and rechecked: {name} is now on. | 已从系统设置返回并重检：{name}已开启。 |
| `permission.banner.returnedStillOff` | Returned from system settings and rechecked: {name} is still off. | 已从系统设置返回并重检：{name}仍未开启。 |
| `permission.banner.notAllowed` | {name} is off. Tap again to open system settings. | 未开启{name}。可再次点按前往系统设置。 |
| `permission.banner.cancelled` | Cancelled; permission state did not change. | 已取消，权限状态未变化。 |
| `permission.banner.requesting` | Requesting system permission… | 正在请求系统权限… |
| `permission.banner.d31Requesting` | Requesting notification permission… | 正在请求通知权限… |
| `permission.banner.openingSettings` | Opening the matching system settings page… | 正在打开系统设置对应页面… |
| `permission.banner.openingNotificationSettings` | Opening system notification settings… | 正在打开系统通知设置页… |
| `permissionSetup.*` | 见 `permission-redesign-ui-20261222.md` §5 | 见同表 |

**移除 / 不再使用的旧键与旧文案**：`permission.photos` / `permission.photos.name` / `permission.photos.pickerNote` / 相册行旧说明 / `permission.status.*` 在多态用途下的 UI 使用（所有权限行只显示 On/Off 二态；如通用二态键可复用/新增，UI 行移除对 `permission.status.*` 的渲染）、旧 legend/footnote/分组标题键、`permission.context.*`、`permission.hint.*`、网络只读说明/旧网络展示键、`settings.appPermissions.*`、旧通知页/应用级通知开关键。实现批不得保留死键或旧概念。

**实现对齐注记**：权限中心页面标题使用 `settings.permissions`；行集合与状态展示按本文 §3–§4；所有权限行通用二态键与网络行键待实现批按 `i18n.ts` 结构命名；相册相关 UI/键/测试全部移除（底层不新增相册权限声明，PHPicker/Photo Picker 使用中不申请权限）。统一检查 `permissions` 页及其文案键/自绘通知步骤已删除，不再实现。

---

## 10. 可交互 HTML 使用说明

文件：[`permissions-hifi-20261220.html`](permissions-hifi-20261220.html)（自包含，无外部脚本/字体/图片；内联 SVG symbol；支持 `?theme=light&lang=en&platform=android&size=390`）。

- 顶部工具栏：Theme（Dark/Light）、Lang（中文/EN）、Demo OS（iOS/Android）、Size（375×812 / 390×844）。
- **第 0 节 2026-12-22 重设计**（可交互 `#setupDemo`）：
  - `probe1`（成功或失败）→ `notify`（系统通知权限授权弹窗；无 App 自绘界面；控制台模拟允许/拒绝/跳过/30s 超时）→ 成功：结束 / 失败：`probe2`（成功→结束 / 仍失败）→ `networkGuide`（前往设置/重试/稍后/返回复检；稍后→结束）→ 空 Chats。
  - 关键页面样张：`probe1`、`notify`（系统弹窗占位说明，不仿绘）、`networkGuide`，以及使用中权限说明；无权限设置列表页样张。
- **权限中心演示与静态样张（§1–§5）**：
  - iOS 初始：通知、网络无状态行（「前往设置」+ chevron）、录音、相机、Face ID；所有权限行统一二态「已开启/未开启」；无相册行。
  - Android 初始：通知、网络无状态行、录音、相机；不显示 Face ID；无相册行。
  - 点击未开启行按内部状态走 D31 门控/系统授权/系统设置；网络行点击仅跳转（不读状态/不触发 probe）；Face ID 二态 + 管理入口。
  - 静态样张：Settings 根页、iOS 权限中心、Android 权限中心、状态说明卡（统一二态 On/Off，内部状态仅动作判定）、Face ID 二态样张、跳转/重检步骤、D31 强提示 + 3 弱提示变体。
- **自检**：Chromium 验证暗/亮、zh/en、iOS/Android、375/390、统一检查控制项（`probe1` 成功→`notify`→结束；`probe1` 失败→`notify`→`probe2` 成功/失败 → `networkGuide` 前往设置/重试/稍后）、无权限设置列表页残留、权限中心所有权限行二态（含 Face ID 二态 + 管理）/网络行/无相册行、D31 门控、弹层焦点环/初始焦点/焦点陷阱/Esc=稍后/跳转 `aria-busy`；无 JS 报错；无旧相册说明行/旧网络禁用文案/界面行无旧系统状态术语（已允许/未询问/已拒绝/受限/未知）。说明：交互控制台覆盖 `notDetermined` 主路径（含超时模拟）；通知已允许/已拒绝/受限/不可请求静默通过、推送能力缺失回退 `platform.requestPermission("notifications")`、通知已开启行只读等分支由规范文案、状态机单测与静态样张覆盖。

---

## 11. 2026-12-22 重设计实现范围（仅设计说明，不写代码）

- 本设计批不写实现代码；实现范围、状态机、接口复用、壳侧差异与测试计划以总架构师 `permission-redesign-20261222.md` §2–§9 为准；UI/文案/验收以 `permission-redesign-ui-20261222.md` 为准。
- 共享 UI 主要涉及新统一检查控制器（删除 `permissions` 页及其组件/测试）、权限中心行集合（删除相册行、新增无状态网络行 target `app`、所有权限行二态展示含 Face ID 管理）、D31 提示协同、i18n；壳侧复用既有 `getPermission` / `requestPermission` / `openAppSettings` / `subscribeAppState` 与 `network_probe`，不改契约/桥。
- 旧引导期 `onboardingNetworkPrompt` 与 cellularData 判定清理按技术稿 §8 废止清单执行。

---

## 12. 评审关注点（供主 PM / Vera / bob / Rhea 快速评审）

1. **统一检查流程**：引导期零提示；创建/导入成功进入空聊天列表后仅首次触发一次；**无任何自定义权限列表页**；`probe1` 成功→系统通知权限授权弹窗(D31)→结束；失败→系统通知权限授权弹窗→`probe2`→成功结束/失败 `networkGuide`→结束；`networkGuide` 稍后结束并写 completed；完成标记按地址存储、擦号清除。
2. **权限中心全部权限行二态（Q10）**：权限中心通知/麦克风/相机/Face ID 一律仅显示「已开启 / 未开启」（On/Off），不出现已允许/未询问/已拒绝/受限/未知等系统术语；已开启只读无 chevron，未开启点击按内部状态走 D31 门控（能力缺失回退平台请求）、系统授权弹窗或系统设置；Face ID 二态 + 保留「管理」进入锁与密码；统一检查无权限列表页。
3. **通知 `notify` 回退**：无 App 自绘说明；仅 `notDetermined && canRequest` 时经 D31 `pushSetEnabled(true)` 直接触发系统通知权限授权弹窗；能力缺失回退 `platform.requestPermission("notifications")`；已允许/已拒绝/受限/不可请求静默通过并写 D31 处理态；通知检查后按先前 `probe1` 结果分叉（成功→`done`；失败→`probe2`）。
4. **相册不占行**：权限中心与统一检查页均无相册行/相册说明行；不查询 `getPermission("photos")`、不请求整库权限；仍使用系统照片选择器。
5. **网络行（Q9）**：权限中心保留无状态「网络 / Network」行，位于新消息通知之后、录音与麦克风之前；右侧主文案「前往设置 / Open Settings」+ chevron，无状态列；点击 `openAppSettings("app")`（iOS App 设置页/Android 应用详情页），单飞、失败行内错误可重试、返回不读状态/不触发 probe；`networkGuide` 沿用 `"network"` 并落同一页面，文案一致；统一检查无权限列表页/网络行。
6. **Face ID 与深链边界**：Face ID 仅 iOS，二态显示 + 管理进 Lock & password；仅官方入口，不承诺单权限深链；禁用私有 URL。
7. **清理与验收**：删除旧 `OnboardingNetworkPrompt`、旧 phase/cellularData 展示口径、旧相册行/旧相册无权限说明键/旧网络只读文案；无旧相册说明别名残留（相册行及其旧说明文案全部移除）；`cellularData` 契约暂留但 UI/壳停用。
8. **D31 文案**：沿用现有 `pushPrompt.*` 双语文案；弱提示仅覆盖未询问/已拒绝系统权限，不恢复应用级提醒开关；统一检查已处理通知后聊天列表不再重复弹强/弱提示。

---

## 13. 2026-12-22 重设计：统一权限检查与「开启网络访问」

> 完整状态机见技术设计 §2–§3；本稿与高保真原型一致。

- **触发（方案 B）**：`keel.permissionGuide.v1` 单条 `{version:1,address,state:"pending"|"completed",updatedAt}`；仅在创建/导入成功（`Onboarding.onComplete`）时写入/保留同地址 `pending`（同地址已 `completed` 则保持不重复）；仅同地址 `pending` 首次进入空聊天列表（无对话）触发；完成后改 `completed` 永不重复；已有身份无 pending（含冷启动/解锁/重登/切换另一已有身份）不触发；新身份中途锁屏/强杀/会话失效保留 `pending`，下次同地址进入重新从 `probe1` 开始（不持久化半途阶段）；擦号/删除账号/清除应用数据调用 `clearPermissionGuideState` 删除该键；JSON 损坏/字段非法视为无标记（不触发，下次写入覆盖修复）；存储异常静默降级进程内。
- **引导期**：创建/导入全程零权限提示、零权限检查；IME 触发系统网络请求不管；成功后默认进空 Chats。旧 `OnboardingNetworkPrompt`、`cellularData` 判定废止。
- **统一检查（最终定稿）**：无任何自定义权限列表页；`probe1`（GET /v1/health，5 s，未鉴权，任意 HTTP 算可达）成功或失败均进入 `notify`（无 App 自绘界面，仅通知 `notDetermined && canRequest` 经 D31 直接触发系统通知权限授权弹窗，能力缺失回退平台通知请求；30 s deadline 超时重读权限后按真实结果或 timeout→unknown/canRequest=false、按未开启写 D31 处理态；已允许/已拒绝/受限/不可请求静默通过；结果写 D31 处理态）；之后 `probe1` 成功 → `done`（写 completed），`probe1` 失败 → `probe2`（全新 5 s）：成功 → `done`；仍失败 → `networkGuide`。
- **「开启网络访问」**：中性弹层、无危险色；标题「开启网络访问 / Turn on network access」；主「前往设置」（`openAppSettings("network")`，返回 `true` 后置 `settingsReturnPending`，仅下一次 App active 静默复检一次（约 300 ms 去抖、单飞），成功进 `done` 写 `completed`、失败清除标志留在本界面；false/抛错不置位可重试；未点前往设置时切后台/控制中心/通知栏返回 active 不触发探针）、次「重试」（离开本界面进入 `probe2` 全屏「正在确认网络连接」全新 5 s，成功进 `done`/失败回本界面，非原地探针）、文字「稍后」（`done` 写 completed 回空 Chats）。引导 active 期间暂停既有 `networkPermission` 自动判定与 `autoPromptStore.spend()` 消耗，不改其持久状态；done/cancel 后恢复。
- **权限设置列表页已删除**：旧 `permissions` 四行页（通知/网络/录音与麦克风/相机+继续按钮）按最终定稿整体移除，不再有 `permissions` 阶段/`permissionsDone`/页面文案/测试；麦克风/相机/相册不在登录后统一检查申请，只在真正使用时触发系统授权（相册走系统照片选择器）。
- **权限中心**：行顺序 iOS `新消息通知 → 网络 → 录音与麦克风 → 相机 → Face ID`；Android `新消息通知 → 网络 → 录音与麦克风 → 相机`；所有权限行统一二态（Face ID 二态 + 保留「管理」）；网络行无状态纯跳转（新消息通知之后、录音与麦克风之前，文案/点击见 §2.2/§5.1）；无相册行。
- **已定稿口径**：主 PM/用户 2026-12-22 最终定稿（覆盖旧 Q11；详见 `permission-redesign-ui-20261222.md` §8 与更新后的技术设计）：引导期零权限；统一检查无权限列表页，probe1 成功→系统通知弹窗(D31)→结束 / 失败→系统通知弹窗(D31)→probe2→成功结束/失败 networkGuide→结束；麦克风/相机/相册只用时弹系统框；权限中心保留管理行全部二态+网络行+Face ID 管理。仅 iOS 设置路径系统项中文名待真机核对；技术稿 Q13 最终冻结 sha `705cf902320767d070c3593a7efdf48a0c11859db8c5029738b2573fea79d42d`。
