# Keel · 应用权限中心高保真设计（2026-12-20）

> **状态**：设计稿终稿待 Vera 评审；实现待 Task U 收口后随 0.3.31 与订阅支付同批验证。  
> **可交互文件**：[`permissions-hifi-20261220.html`](permissions-hifi-20261220.html)（自包含 HTML，无外部资源）。  
> **规范基线**：[`ui.md`](ui.md) §2.17 / §6.4；设置 IA 见 §6.1 / §6.2。  
> **平台事实口径**：2026-12-20 总架构师补充（PHPicker/Photo Picker 无需相册权限、Android 网络无应用权限、iOS CoreTelephony 只读、通知经 D31 门控、官方深链边界）已并入本稿。

---

## 0. ui-ux-pro-max 设计依据与改进

本稿按用户要求调用并应用 `ui-ux-pro-max` 技能（加载技能说明、读取 `references/pro-rules.md`、检索 settings/permission 与 touch-target 等 UX 规则），以移动端规范逐项重审；品牌色仍用 Keel D32 语义 token（Navy / Ice / Signal / Brass），不采用工具生成的通用配色。

| 优先级类别 | 采用的规则 | 对本设计的改进 |
|---|---|---|
| 1 Accessibility | 对比 ≥4.5:1、焦点可见、图标按钮有标签、状态不只靠颜色、无嵌套交互元素、动态内容 `aria-live` | 状态胶囊改为**图标 + 文字**（唯一 Allowed 用 Signal）；整行 `<button>` 或 info `<div>` 语义清晰；开关 `role="switch"` + `aria-checked`；系统未允许时行为 button、开关为视觉 span，系统允许时行容器 + switch button，**不嵌套 button**；banner `role="status"`；焦点环 2px |
| 2 Touch & Interaction | 触控 ≥44×44px（iOS）/ ≥48dp（Android）、热区间距 ≥8px、按压反馈 80–150ms、加载态 | 整行热区高 ≥64，尾部箭头不再是小字链接；按压用 `--surface-2` 且不位移；请求/跳转期间 `aria-busy` 防重复点击；行内不使用 switch 伪装系统权限 |
| 3 Performance / 稳定布局 | 状态切换不引起布局跳动 | 行内容两行布局允许文本自然换行，胶囊与箭头 flex 固定，不因状态词长短位移；banner 预留区域/不遮行；`prefers-reduced-motion` 关闭脉冲动画 |
| 4 Style | 一致性、内联 SVG、不用 emoji | 全部图标为内联 SVG symbol（24 viewBox、stroke 1.75）；系统权限组实线卡片 vs 应用内偏好虚线卡片 + `仅应用内` 标签；Info 行用虚线胶囊区分「无需授权」 |
| 5 Layout & Responsive | 375/390 双档、安全区、无横向滚动、文本不截断关键信息 | 375×812 / 390×844 实测；两行副文案可换行不省略动作提示；appbar 返回 44×44；底部安全区留白 |
| 6 Typography & Color | 正文 ≥12、语义色 token、浅深色对比 | 标题 17/22、行名 14/650、副文案 12、胶囊 11.5/650；浅/深色均校验文字对比；不写死组件级 hex |
| 7 Animation | 有意义的短反馈、reduced-motion | 重检仅 1 次 1100ms 背景脉冲渐隐 + 开关 150ms；`prefers-reduced-motion: reduce` 降为近 0ms；系统弹窗/设置页不做仿绘动画 |
| 8 Forms & Feedback | 错误就近、加载反馈、helper 文案 | 打开系统设置失败在行内显示错误可重试；请求/跳转中显示「正在请求/正在打开…」banner；应用内偏好说明为什么禁用与下一步 |
| 9 Navigation | 可预期返回、平台官方深链、不造死按钮 | 返回固定回 Settings 根页；信息行（相册、Android 网络）明确不可点、无箭头；仅用系统官方入口（iOS 通知设置页；其他本应用设置页；Android 通知设置/应用详情） |
| 10 数据展示 | 不靠颜色单独传达 | 同 Accessibility：胶囊图标 + 文案；`Allowed / Not asked / Denied / Restricted / Unknown / System-managed（无需授权）` 全有文本 |

---

## 1. 用户口径与设计目标

用户 2026-12-20 反馈要点：

1. 应用权限页要和系统真实权限一致，集中列出通知、相册、录音/麦克风、相机、网络等；
2. 不要两处通知入口；需要跳系统设置时应自动跳到对应页面；
3. 面向用户术语统一为**自毁密码 / Self-destruct password**；
4. 必须用 `ui-ux-pro-max` 重做高保真并修改高保真图，与支付一起验证。

定稿原则：

- **唯一入口**：`App permissions / 应用权限` 是完整权限中心；Settings 根页 **General 仅 Appearance、Storage & data、App permissions**，移除独立 Notifications 行/行值/子页。
- **系统真实状态**：系统权限行只呈现 `PlatformAdapter` / D31 真实状态；行内不放 switch，不维护第二套权限状态，不造伪开关。
- **平台诚实**：
  - **相册**：iOS 用 PHPicker、Android 用系统 Photo Picker，**两端都不需要/不存在相册系统权限**，当前 Info.plist/Manifest 也没有相册权限声明；不画成可开关/可请求权限行，改为只读系统选择器说明行「相册 · 使用系统照片选择器选择照片」+ 派生状态 `System-managed / 无需授权`，保留用户预期入口但不伪造权限状态；无请求、无开关、无跳系统设置；P2/P3 不得新增 `NSPhotoLibraryUsageDescription` / `READ_MEDIA_*` 或任何相册权限请求。
  - **录音与麦克风**：两端已有能力与权限声明，但权限中心桥尚未接；本次实现补状态/请求（iOS/Android 按系统真实状态显示）。
  - **网络**：iOS 用 CoreTelephony 只读状态（无直达无线数据开关的深链，只能跳本应用设置页）；Android 无对应应用权限，以只读事实行「无应用权限，由系统管理」呈现或按平台不渲染，不伪造。
  - **其他**：不适用项隐藏；Face ID 仅 iOS，权限中心只读 + Manage 跳 Lock & password。
- **通知必须经 D31 门控**：Notifications 系统权限行显示系统真实状态；申请权限必须经现有 D31 门控（`push_set_enabled` / 未请求时开启 / `pushPrompt.setEnabled(true)`），**不得设计绕过门控的直接系统弹窗**（不得直接从权限中心调 `requestNotificationPermission` / `requestPermission("notifications")` 绕过 D31）。D31 强/弱提示变体见 §8。
- **整行可点**：
  - 相机、麦克风等 `Not asked` 且 `canRequest` → 点击整行触发 `platform.requestPermission(kind)` 系统权限请求（OS 弹窗，本 App 不仿绘）；
  - Notifications `Not asked` 且可请求 → 点击整行走 D31 门控请求；
  - 已拒绝/受限/部分允许/未知/不再询问/不可请求 → 点击整行自动跳系统设置对应页（仅官方深链）；
  - 返回 App / 回前台自动重检刷新。
- **应用偏好明确分区**：core 提供推送命令时，`New message alerts / 新消息提醒` 独立 `In-app preference / 应用内偏好` 分区，带 `In-app only / 仅应用内` 标签与说明；系统未允许时开关有效关闭/禁用，点击行只跳系统通知设置页。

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

- `General` 不再有 Notifications 行/行值/独立页；其他分组不变。
- `Lock & password` 保留生物识别开关与 `Self-destruct password / 自毁密码` 行（仅改用户文案，内部 duress 不变）。

### 2.2 App permissions 页

```
‹  App permissions
   [shield] 由系统管理；状态与系统设置实时一致

   SYSTEM PERMISSIONS                          6 items / 5 items
   ┌──────────────────────────────────────────────────────┐
   │ [bell]   通知              新消息提醒 · 尚未请求 · 点按授权  (Not asked) › │
   │ [photo]  相册              使用系统照片选择器选择照片         (System-managed / 无需授权) │  ← info 行，无箭头
   │ [mic]    录音与麦克风       录制语音消息 · 点按授权…        (Denied)     › │
   │ [camera] 相机              扫码与拍照 · 尚未请求 · 点按授权  (Not asked) › │
   │ [net]    网络              无线数据（只读状态）· 点按打开…   (Restricted) › │  ← iOS
   │ [face]   Face ID           用于解锁应用 · 已设置…          (Allowed) Manage › │
   └──────────────────────────────────────────────────────┘

   IN-APP PREFERENCE                           仅应用内
   ┌ - - - - - - - - - - - - - - - - - - - - - - - - - - ┐
   │ [bell] 新消息提醒  [仅应用内]                          (switch) │
   │        这是 Keel 应用内偏好，不是系统权限；系统通知需先…             │
   │ ──────────────────────────────────────────────────  │
   │ [lock] 系统通知权限未允许，请先允许系统通知。                         │
   └ - - - - - - - - - - - - - - - - - - - - - - - - - - ┘

   OS 权限弹窗与系统设置页由系统提供，本稿不仿绘。
```

- 页面不写顶部大段解释；系统权限组实线卡片，应用内偏好组虚线卡片 + `仅应用内` 标签。
- 系统权限行整行可点（除 Info 行/只读 Allowed）；不设静态「Open Settings」小字主入口。
- 底部一行小字说明 OS 弹窗/系统设置页由 OS 提供（不仿绘）。

---

## 3. 平台权限清单与顺序

| 顺序 | 行 | 图标 | iOS | Android | 本质与动作 |
|---|---|---|---|---|---|
| 1 | `Notifications / 通知` | bell | 系统权限真实状态 | 系统权限真实状态 | 状态同源 `getPermission("notifications")` / `pushStatus.permission`；未请求经 D31 门控请求；未允许跳系统通知设置页 |
| 2 | `Photos / 相册` | photo | **只读 Info 行**：PHPicker，无相册权限 | **只读 Info 行**：系统 Photo Picker，无相册权限 | 副文案「使用系统照片选择器选择照片 / Pick photos with the system photo picker」+ 派生状态 `System-managed / 无需授权`；无 switch、无请求、无跳转、无箭头；`getPermission("photos")` 保持 `supported:false`，不读取系统权限状态 |
| 3 | `Recording & microphone / 录音与麦克风` | mic | 系统权限状态（桥本次补齐） | 系统权限状态（桥本次补齐） | Not asked + canRequest 触发系统请求；其余未允许跳本应用设置/应用详情 |
| 4 | `Camera / 相机` | camera | 系统权限状态 | 系统权限状态 | 同上；iOS 只跳本应用设置页，Android 只跳应用详情页 |
| 5 | `Network / 网络` | network | 显示；副文案 `Cellular data / 无线数据`；**CoreTelephony 只读状态**（Allowed / Restricted / Unknown） | **只读 Info 行**：无对应应用权限；副文案「无应用权限，由系统管理」；派生状态 `System-managed / 无需授权`（按平台可选择不渲染） | iOS 无直达无线数据开关深链，整行只打开本应用设置页；Android 无可请求权限/开关/跳转 |
| 6 | `Face ID` | face | 仅支持设备显示；只读状态（`granted` / `notDetermined` / `restricted`）+ `Manage / 管理` 跳 Lock & password | 不渲染 | 进入页面读取只读状态，不调用认证、不弹 Face ID 框、不提供请求 |

**Face ID 裁定**：权限中心只读展示 Face ID 当前系统状态（`granted` 已设置 / `notDetermined` 未设置或未录入 / `restricted` 受限）；`Manage / 管理` 在所有状态下均显示，整行/Manage 进入 Settings → Security → Lock & password 管理；权限中心不调用认证、不弹 Face ID 框、不提供请求动作，但不省略 `getPermission("faceId")` 只读读取；Lock & password 仍是生物识别开关唯一管理处。

**渲染规则**：只渲染当前平台支持且已实现的系统权限行；不适用项隐藏；Info 行（Photos / Android Network）为可见事实说明，不伪造系统状态。`getPermission("photos")` 保持 `supported:false`，共享 UI 直接渲染 Info 行，不查询/不展示 Limited 等权限状态。`limited` 仅契约兼容保留，当前设计不渲染任何 Limited 行/状态卡片。

---

## 4. 统一状态词与行样式

| 契约状态 / 派生 | 中文 | English | 胶囊图标 | 色调 | 行副文案（中文 / English） |
|---|---|---|---|---|---|
| `notDetermined` + `canRequest` | 未请求 | Not asked | clock | 中性 | 尚未请求 · 点按授权 / Not asked · Tap to allow |
| `notDetermined` + `!canRequest` | 未请求 | Not asked | clock | 中性 | 点按前往系统设置 / Tap to open system settings |
| `granted` | 已允许 | Allowed | check | Signal | 系统权限已开启 / Allowed by system（iOS 无线数据：已允许 · 点按打开应用设置 / Allowed · Tap to open app settings） |
| `denied` | 已拒绝 | Denied | x | 中性 | 已拒绝 · 点按前往系统设置 / Denied · Tap for system settings（Android 不再询问：不再询问 · 点按前往系统设置 / Don't ask again · Tap for system settings） |
| `restricted` | 受限 | Restricted | lock | 中性 | 受系统限制 · 点按前往设置 / Restricted · Tap for settings（iOS 无线数据：受系统限制 · 点按打开应用设置 / Restricted · Tap to open app settings） |
| `unknown` | 未知 | Unknown | help | 中性 | 由系统管理 · 点按查看设置引导 / System-controlled · Tap for guidance（iOS 无线数据读取失败时：状态未知 · 点按打开应用设置 / Unknown · Tap to open app settings） |
| `systemManaged`（Info 行派生，不属于 `PermissionStatus`） | 无需授权 | System-managed | shield | 中性虚线边框 | Photos：使用系统照片选择器选择照片 / Pick photos with the system photo picker；Android Network：无应用权限，由系统管理 / No app permission needed · Managed by the system |
| Face ID `granted` | 已允许 | Allowed | check | Signal | 已设置 · 在锁定与密码中管理 / Set up · Manage in Lock & password + `Manage / 管理` |
| Face ID `notDetermined` | 未请求 | Not asked | clock | 中性 | 未设置 · 在锁定与密码中管理 / Not set up · Manage in Lock & password + `Manage / 管理` |
| Face ID `restricted` | 受限 | Restricted | lock | 中性 | 受系统限制 · 在锁定与密码中管理 / Restricted · Manage in Lock & password + `Manage / 管理` |

- 胶囊始终 **图标 + 文字**，不只靠颜色；仅 `Allowed` 用 Signal 强调色；Info 行胶囊用虚线边框；浅/深色文本对比 ≥4.5:1。
- 行结构：左 36×36 图标块（内联 SVG，无 emoji）、中间两行（名称 + 用途/动作提示）、右侧状态胶囊 + 箭头（Info 行与只读 Allowed 无箭头；Face ID 各状态均有 `Manage / 管理`）。整行最小高度 64，iOS ≥44pt、Android ≥48dp。

---

## 5. 点击、跳转与返回重检

### 5.1 行为决策

```
点击系统权限行
├─ Photos / Android Network（Info 行）
│    └─ 无动作（只读事实说明，`System-managed / 无需授权`，无箭头/无 switch/无请求；不伪造状态）
├─ Face ID（iOS）
│    └─ Manage / 管理 → 进入 Settings › Lock & password（不跳系统设置、不弹认证）
├─ Notifications
│    ├─ notDetermined && canRequest && core 提供 pushStatus/pushSetEnabled（D31 能力）
│    │    └─ 必须走现有 push 受控路径 `pushPrompt.setEnabled(true)` / core `push_set_enabled`
│    │         → 由 D31 门控触发系统通知权限请求并同步 push.enabled 意图
│    │         → 禁止权限页在具备 push 能力时裸调 `permission_request` / `requestNotificationPermission`（避免系统已允许但 push.enabled=false）
│    ├─ push 能力缺失（回退）
│    │    └─ notDetermined && canRequest → `platform.requestPermission("notifications")`；其余未允许/不可请求 → `openAppSettings("notifications")`
│    ├─ 未允许（denied/restricted/unknown/不可请求）
│    │    └─ platform.openAppSettings("notifications") → 系统通知设置页
│    └─ granted → 只读展示；应用内偏好可切换应用意图
├─ iOS Network（CoreTelephony）
│    └─ 整行 platform.openAppSettings("app") → 本应用设置页（无直达无线数据开关深链）
├─ Camera / Microphone
│    ├─ notDetermined && canRequest → platform.requestPermission(kind) → OS 系统权限请求
│    └─ 其他未允许/不可请求 → platform.openAppSettings("app")
│          → iOS 本应用设置页；Android 应用详情页
└─ Allowed → 只读展示
```

- 每次整行触发，不设静态「Open Settings / 前往设置」小字作为主操作；行内无 switch。
- 进入 App permissions 页只读，不自动弹系统权限框/D31 弹层；请求仅由用户点击触发；D31 强/弱提示遵守 §2.17 频控。
- 打开系统设置失败行内显示简短错误，可重试或返回；不程序化改开关、不伪造已允许。
- 返回 App / 回前台（`active` / `visibilitychange`）重新读取全部系统权限、iOS CoreTelephony 只读状态与推送状态；行就地刷新 + 短暂中性确认，不要求手动刷新。
- 从功能入口（拍照/选图/录音/通知）返回且已允许后继续原待办；语音回到输入区提示「按住录音」，不自动开始。

### 5.2 官方深链边界（壳实现）

| 权限 | iOS | Android | 回退/限制 |
|---|---|---|---|
| Notifications | iOS 16+ 系统通知设置页（target `notifications`）；更早版本回退本应用设置页 | 系统通知设置页（target `notifications`） | 打开失败行内错误可重试 |
| Camera / Microphone | 仅本应用设置页（target `app`） | 仅应用详情页（target `app`，如支持可定位权限页） | **不承诺直达相机/麦克风开关**；禁用私有 `App-Prefs` URL |
| Photos | 无权限行；Photo Picker 直接使用，无跳转 | 无权限行；Photo Picker 直接使用，无跳转 | 不申请相册权限、不画开关 |
| Cellular data | CoreTelephony 只读状态；仅本应用设置页（target `app`） | 无对应应用权限；只读 Info 行或无渲染 | iOS 无直达开关深链 |
| Network | — | 只读 Info 行；无跳转/无开关 | — |
| Face ID | 不跳系统设置；转 Lock & password | 不渲染 | — |

- 契约沿用 `AppSettingsTarget = "app" | "notifications" | "network"`；**不需要**扩展为 per-permission target；壳按平台映射并返回 `boolean`。禁用私有 URL，不承诺单权限开关深链。
- 防止重复点击：`inFlight` 期间行 `aria-busy`，避免重复打开/重复请求。

### 5.3 返回重检与反馈

- 触发：`AppState` 回 active、页面可见、系统权限请求 promise resolve、D31 门控完成后。
- 重读：所有系统权限 `getPermission(kind)`（含 iOS 无线数据 CoreTelephony 只读状态）+ `pushStatus()`（通知权限同源）+ 应用内偏好当前值。
- 反馈（行就地刷新 + 1100ms 脉冲，reduced-motion 关闭；banner `role="status"` `aria-live="polite"`）：
  - 请求允许：`权限已更新：{name}已允许。 / Permission updated: {name} is now allowed.`
  - 设置返回已允许：`已从系统设置返回并重检：{name}已允许。 / Returned from system settings and rechecked: {name} is now allowed.`
  - 设置返回仍未允许：`已从系统设置返回并重检：{name}仍未允许。 / Returned from system settings and rechecked: {name} is still off.`（iOS 无线数据为「仍受限 / Still restricted」）
  - 取消请求：`已取消，权限状态未变化。 / Cancelled; permission state did not change.`
- 通知由未允许 → 允许：应用内偏好恢复可操作并反映 `push.enabled` 真实值；系统通知由允许 → 关闭：偏好开关视觉置禁用/有效关闭（保留应用意图值，不伪造允许）。

---

## 6. 应用内通知偏好（独立分区）

**显示条件**：core 同时提供 `pushStatus()` 与 `pushSetEnabled(enabled)`；任一缺失整组隐藏，不伪造开关、不弹提示、不调平台请求。

**通知行与偏好实现约束**：当 `pushStatus/pushSetEnabled` 可用时，Notifications 行的 Not asked 请求/开启必须调用现有受控路径 `pushPrompt.setEnabled(true)` / core `push_set_enabled`（触发系统权限请求并同步 `push.enabled`）；iOS/Android 壳不得在权限页裸调 `permission_request`，避免系统已允许但 `push.enabled` 仍为 false。推送能力缺失时才回退 `platform.requestPermission("notifications")`（未请求可请求）或跳系统通知设置页（其余未允许/不可请求）。系统未允许时应用内偏好保持禁用/有效关闭，点击行只跳 `openAppSettings("notifications")`（不调 `pushSetEnabled` 模拟系统授权）。

- 位置：系统权限卡片之后，独立标题 `In-app preference / 应用内偏好` + 右侧 `In-app only / 仅应用内` 标签 + 虚线边框卡片。
- 标题 `New message alerts / 新消息提醒`；说明「这是 Keel 应用内偏好，不是系统权限；系统通知需先在上方允许，提醒才会送达。 / This is a Keel in-app preference, not a system permission. System notifications must be allowed above before alerts can arrive.」
- **系统通知 `granted`**：开关反映 `push.enabled` 应用意图；切换调用 `pushSetEnabled(true/false)`；不调用系统权限 API、不改系统权限。
  - 开启 helper：`仅控制应用内提醒偏好，不会改变系统权限。 / Controls in-app alert preference only. System permission stays on.`
  - 关闭 helper：`应用内提醒已关闭；系统通知权限仍保持开启。 / In-app alerts are off; system notification permission stays on.`
- **系统通知非 `granted`**：开关视觉禁用/有效关闭（`aria-checked=false`、`aria-disabled=true`），绝不显示可独立打开的 ON 开关；helper「系统通知权限未允许，请先允许系统通知。 / System notifications are not allowed. Allow them in system settings first.」；整行是按钮，点击只打开系统通知设置页（`openAppSettings("notifications")`，不调 `pushSetEnabled`、不绕过 D31），返回前台自动重检。
- 不能与系统权限状态混用：系统权限行权威；App 偏好只代表应用意图。不提供 Preview/Sound/Badge 假开关。

---

## 7. 视觉规范（D32 语义 token）

- **配色**：深色 `--bg #0B1220`、`--surface rgba(233,244,242,.055)`、`--surface-2 rgba(233,244,242,.095)`、`--text #E9F4F2`、`--accent #5EEAD4`、`--accent-dim rgba(94,234,212,.14)`、`--accent-border rgba(94,234,212,.28)`、`--warn-ink #E8B86D`、`--danger-ink #F87171`；浅色 `--bg #F4F8F7`、`--surface #FFFFFF`、`--surface-2 #E9F1EF`、`--text #0B1220`、`--text-body #1F2A33`、`--text-muted #52616B`、`--accent-ink #0B6E66`、`--accent-dim #E3F3F0`。Allowed 胶囊 `accent-dim` 底 + `accent-ink` 字 + `accent-border` 边；Info 胶囊透明底 + 虚线边框。
- **字体**：系统字体栈 + PingFang SC / Hiragino Sans GB / Microsoft YaHei；标题 17/22、行名 14/650、副文案 12、胶囊 11.5/650；行高自然换行支持 Dynamic Type，不截断动作提示。
- **布局**：375×812 / 390×844；内容 padding 14–16；行高 ≥64；分组标题 11/700 大写间距；卡片 radius 14–15；系统权限实线，应用内偏好虚线；Info 行无箭头；底部安全区。
- **触控与反馈**：所有行/按钮 ≥44×44（Android ≥48×48），行间隔 ≥8px 热区；hover/active `--surface-2`，80–150ms，无位移；焦点环 2px `--focus-ring` + 2px offset；禁用仅用于视觉开关，其所在行仍可点击去设置（语义为 button）。
- **动效**：重检脉冲 1100ms + 开关 150ms；`prefers-reduced-motion: reduce` 近 0ms；系统弹窗/设置页不仿绘。
- **图标**：内联 SVG（24 viewBox、stroke 1.75、currentColor），无 emoji/外部字体/图片；装饰图标 `aria-hidden`。
- **返回**：appbar 左返回 44×44 `aria-label="返回 / Back"`，返回 Settings 根页；Android 系统返回等价。

---

## 8. D31 强/弱通知提示变体（高保真同步）

> 依 `ui.md` §2.17：通知权限申请必须经现有 D31 门控（`push_set_enabled` / `pushPrompt.setEnabled(true)`），不得绕过门控直接调系统弹窗。高保真稿第 5 节有完整样张（强提示底部弹层 + 4 张弱提示变体）。

### 8.1 强提示（App 自绘底部弹层，每安装最多 1 次）

- 触发：§2.17 环境门满足、`push.enabled=true`、permission `undetermined`、`!strongShown`（Chats 主界面 ready，不在 onboarding/锁屏/条款/登录/支付/发送/扫码/网络弹框等）。
- 结构：复用 `.sheet.sheet-dock`；无倒计时/勾选/遮罩陷阱；不模仿系统弹窗。
- 文案（zh / en）：
  - 标题：`开启通知，第一时间知道有新消息` / `Get notified of new messages`
  - 正文：`Keel 只提示你收到新消息，不会显示消息内容或发送者；你可以随时在设置里关闭通知` / `Keel only alerts you when a new message arrives. It never shows the message content or who sent it. You can turn notifications off anytime in Settings.`
  - 主按钮：`开启通知` / `Turn on notifications` → 走 D31 门控 `pushSetEnabled(true)`（未请求时由门控路径发起系统权限请求，不绕过门控）；失败在弹层内显示 `无法开启通知，请重试。 / Couldn’t turn on notifications. Try again.`，可重试或关闭。
  - 次按钮：`暂不开启` / `Not now`、点击遮罩、Android 返回 → 只关闭，不调 core/平台、不改 enabled/权限；写 `strongShown=true`、`ignores+=1`、`cooldownUntil=max(now+7d)`。
- 展示即写 `strongShown=true`；被拒/关闭后按 §2.17 冷却，不重复弹系统框。

### 8.2 弱提示（非阻塞 inline，共享忽略/冷却/会话额度）

| 变体 | 触发 / 状态 | 标题与正文（zh / en） | 按钮与动作 |
|---|---|---|---|
| `undetermined` | `push.enabled=true`、permission undetermined、已展示过强提示、无冷却、会话额度未用（Chat 首次发送/收到新消息后，或 App permissions 页进入/恢复前台） | `开启通知，第一时间知道有新消息` / `Get notified of new messages`；`收到新消息时提醒你，不显示消息内容或发送者。` / `Get notified when a new message arrives. Message content and sender stay hidden.` | 主 `开启通知 / Turn on notifications` → D31 门控 `pushSetEnabled(true)`；次 `忽略 / Ignore` → 关闭并记忽略/冷却 |
| `denied · iOS` | permission denied、`push.enabled=true`、频控允许 | `通知未开启` / `Notifications are off`；`通知未开启，前往系统设置允许通知` / `Notifications are off. Go to system settings to allow notifications.` | 主 `前往设置 / Open Settings` → 打开系统通知设置页并 acknowledge（7 天冷却、不增加 ignores）；次 `忽略 / Ignore` |
| `denied · Android` | permission denied、`push.enabled=true`、频控允许 | 同上 | 冷却结束：主 `重试 / Try again` → D31 门控重试；次 `前往设置 / Open Settings` → 通知设置页并 acknowledge；`忽略 / Ignore`；冷却期内主为 `前往设置`、无重试 |
| `appOff` | `push.enabled=false`（系统通知 granted 时显示应用内偏好关闭提醒） | `通知已关闭` / `Notifications are off`；`你已关闭通知，可以随时在设置里重新开启。` / `You turned notifications off. You can turn them back on anytime in Settings.` | 主 `开启通知 / Turn on notifications` → 通过 D31 门控恢复应用内偏好 `pushSetEnabled(true)`，**不改系统权限**；次 `忽略 / Ignore`；系统权限非 granted 时由系统权限行治理，不以 appOff 混用 |

- 弱提示展示即占本会话额度并启动冷却（7 天；app-off ≥14 天），不阻断输入/滚动；点弱条 Open Settings 后标 acknowledge；忽略共存 `ignores<2` 上限。系统未允许时弱条只引导系统设置，不调 `pushSetEnabled` 模拟系统授权。

---

## 9. 双语文案与 i18n 设计

> 键名以设计稿为准；实现时与现有 `i18n.ts` 合并/迁移。面向用户中文统一「自毁密码」、英文 `Self-destruct password`；内部 `duress*` 键保留。

| 设计键 | en | zh-Hans |
|---|---|---|
| `settings.appPermissions` | App permissions | 应用权限 |
| `settings.appPermissions.systemControlled` | System-controlled; always matches system settings | 由系统管理；状态与系统设置实时一致 |
| `settings.appPermissions.systemSection` | System permissions | 系统权限 |
| `settings.appPermissions.inAppSection` | In-app preference | 应用内偏好 |
| `settings.appPermissions.inAppOnly` | In-app only | 仅应用内 |
| `permission.notifications` | Notifications | 通知 |
| `permission.photos` | Photos | 相册 |
| `permission.microphone` | Recording & microphone | 录音与麦克风 |
| `permission.camera` | Camera | 相机 |
| `permission.network` | Network | 网络 |
| `permission.cellularData` | Cellular data | 无线数据 |
| `permission.faceId` | Face ID | Face ID |
| `permission.context.notifications` | Alerts for new messages | 新消息提醒 |
| `permission.context.photos` | Pick photos with the system photo picker | 使用系统照片选择器选择照片 |
| `permission.context.microphone` | Record voice messages | 录制语音消息 |
| `permission.context.camera` | Scan QR and take photos | 扫码与拍照 |
| `permission.context.cellularData` | Cellular data (read-only) | 无线数据（只读状态） |
| `permission.context.androidNetwork` | No app permission needed · Managed by the system | 无应用权限，由系统管理 |
| `permission.context.faceId` | Used for app unlock | 用于应用解锁 |
| `permission.status.granted` | Allowed | 已允许 |
| `permission.status.notDetermined` | Not asked | 未请求 |
| `permission.status.denied` | Denied | 已拒绝 |
| `permission.status.restricted` | Restricted | 受限 |
| `permission.status.unknown` | Unknown | 未知 |
| `permission.status.systemManaged` | System-managed | 无需授权 |
| `permission.hint.notAskedRequest` | Not asked · Tap to allow | 尚未请求 · 点按授权 |
| `permission.hint.notAskedSettings` | Tap to open system settings | 点按前往系统设置 |
| `permission.hint.allowed` | Allowed by system | 系统权限已开启 |
| `permission.hint.denied` | Denied · Tap for system settings | 已拒绝 · 点按前往系统设置 |
| `permission.hint.dontAskAgain` | Don't ask again · Tap for system settings | 不再询问 · 点按前往系统设置 |
| `permission.hint.restricted` | Restricted · Tap for settings | 受系统限制 · 点按前往设置 |
| `permission.hint.cellularAllowed` | Allowed · Tap to open app settings | 已允许 · 点按打开应用设置 |
| `permission.hint.cellularRestricted` | Restricted · Tap to open app settings | 受系统限制 · 点按打开应用设置 |
| `permission.hint.cellularUnknown` | Unknown · Tap to open app settings | 状态未知 · 点按打开应用设置 |
| `permission.action.manage` | Manage | 管理 |
| `permission.hint.faceId` | Set up · Manage in Lock & password | 已设置 · 在锁定与密码中管理 |
| `permission.hint.faceIdNotSetUp` | Not set up · Manage in Lock & password | 未设置 · 在锁定与密码中管理 |
| `permission.hint.faceIdRestricted` | Restricted · Manage in Lock & password | 受系统限制 · 在锁定与密码中管理 |
| `permission.pref.title` | New message alerts | 新消息提醒 |
| `permission.pref.description` | This is a Keel in-app preference, not a system permission. System notifications must be allowed above before alerts can arrive. | 这是 Keel 应用内偏好，不是系统权限；系统通知需先在上方允许，提醒才会送达。 |
| `permission.pref.hint.on` | Controls in-app alert preference only. System permission stays on. | 仅控制应用内提醒偏好，不会改变系统权限。 |
| `permission.pref.hint.off` | In-app alerts are off; system notification permission stays on. | 应用内提醒已关闭；系统通知权限仍保持开启。 |
| `permission.pref.hint.systemOff` | System notifications are not allowed. Allow them in system settings first. | 系统通知权限未允许，请先允许系统通知。 |
| `permission.banner.updated` | Permission updated: {name} is now allowed. | 权限已更新：{name}已允许。 |
| `permission.banner.returnedAllowed` | Returned from system settings and rechecked: {name} is now allowed. | 已从系统设置返回并重检：{name}已允许。 |
| `permission.banner.returnedStillOff` | Returned from system settings and rechecked: {name} is still off. | 已从系统设置返回并重检：{name}仍未允许。 |
| `permission.banner.cancelled` | Cancelled; permission state did not change. | 已取消，权限状态未变化。 |
| `settings.lock.selfDestructPassword` | Self-destruct password | 自毁密码 |
| `settings.lock.selfDestructConfirmLabel` | Confirm self-destruct password | 确认自毁密码 |
| `settings.lock.selfDestructEnableNote` | Entering the self-destruct password on the unlock screen silently erases this device’s vault. It can’t be undone — you can only rebuild it from your recovery phrase. | 在解锁界面输入自毁密码会静默擦除本机保险库，不可恢复，只能用助记词重建。 |
| `settings.lock.selfDestructDisableNote` | Once disabled, the self-destruct password stops working. | 关闭后，自毁密码不再生效。 |
| `settings.lock.selfDestructConfirmOn` | Turn on self-destruct password? | 开启自毁密码？ |
| `settings.lock.selfDestructConfirmOff` | Turn off self-destruct password? | 关闭自毁密码？ |
| `settings.lock.selfDestructOnHint` | Self-destruct password is on. Face ID quick return is off; your password is required after the auto-lock time. | 已开启自毁密码。Face ID 快速返回已关闭；到达硬锁时长后需要输入密码。 |
| `settings.lock.selfDestructMustDiffer` | The self-destruct password must be different from your password. | 自毁密码必须与正常密码不同。 |

**术语迁移注记**：现有 `duress*` 键（`packages/ui/src/i18n.ts` 约 L1638–1664、L2548–2573）保留键名，zh 全部改为「自毁密码」相关、en 全部改为 `Self-destruct password`（含确认弹层、错误提示、测试断言）；不在此设计任务改代码，归下一 UI 批次。

**D31 文案**：沿用 `i18n.ts` `pushPrompt.*` 现有 en/zh 文案（见 §8 与高保真交互稿）；`weakOpenSettings` en `Open Settings` / zh `前往设置`；`weakDismiss` en `Ignore` / zh `忽略`；不新增第二套根页通知文案。

---

## 10. 可交互 HTML 使用说明

文件：[`permissions-hifi-20261220.html`](permissions-hifi-20261220.html)（自包含，无外部脚本/字体/图片；内联 SVG symbol；支持 `?theme=light&lang=en&platform=android&size=390`）。

- 顶部工具栏：Theme（Dark/Light）、Lang（中文/EN）、Demo OS（iOS/Android）、Size（375×812 / 390×844）。
- 交互演示（第 1 节）：
  1. Settings 根页（General 仅 3 行，无 Notifications）→ 点 `App permissions`；
  2. iOS 初始：通知 Not asked（走 D31 门控）、相册 Info `System-managed / 无需授权`（只读系统选择器说明）、录音 Denied、相机 Not asked、网络 Restricted（CoreTelephony 只读，点按仅打开本应用设置页）、Face ID Allowed + Manage；点通知/相机/录音/网络/偏好体验；右侧控制台模拟 D31 门控结果、系统请求/设置返回结果；
  3. Android 初始：通知 Denied、相册 Info（只读）、录音 Not asked、相机 Allowed、网络 Info `System-managed / 无需授权`；不显示 Face ID/无线数据；
  4. 应用内通知偏好：系统通知允许时切换开关；未允许时有效关闭/禁用，点行只打开系统通知设置；切换 OS/主题/语言/尺寸行与布局自动重绘。
- 静态样张（第 2/3/4/5/6 节）：Settings 根页、iOS 混合状态权限页、Android 权限页、状态卡片（Allowed / Not asked / Denied / Restricted / Unknown / System-managed（无需授权））、跳转/重检 3 步、偏好三态、**D31 强提示底部弹层 + 4 张弱提示变体**（undetermined、denied iOS、denied Android cooldown elapsed、appOff）、术语更正卡。Photos/相册无 Not asked 请求、无 Limited 状态演示。
- 自检：已在 Chromium 预览验证暗/亮、zh/en、iOS/Android、375/390、D31 样张、请求/拒绝/取消、系统设置返回、通知 D31 门控、偏好禁用跳转、Face ID Manage；无 JS 报错；无嵌套 button。

---

## 11. 实现任务拆分（写域，待 Vera 通过后随 0.3.31 与支付同批）

> 本设计任务不改任何实现代码。Task U 收口后启动；遵循同一时刻同一批文件仅一个实现会话写、共享清单只由主 PM 改。

### P0 契约确认（确认无需契约变更；不占 `packages/contracts` 写域）

- **确认无需契约改动**：沿用现有 `PermissionKind` / `AppSettingsTarget`（`app | notifications | network` 已够用——通知→`notifications`；iOS 相机/麦克风/无线数据及 Android 相机/麦克风→`app`；Android 网络只读不跳转），不改 `packages/contracts` 或 `ipc-matrix`；实现批仅运行 `check:contracts`；`CONTRACT_VERSION` 仍 9。
- Photos / Android Network 为共享 UI Info 行；`getPermission("photos")` 保持 `supported:false`；`PermissionStatus` 现有枚举兼容保留（`limited` 不在本页渲染、不做高保真状态）。
- 通知请求/开启在 push 能力可用时必须走 `pushSetEnabled(true)` / `push_set_enabled` 受控路径（触发系统请求并同步 `push.enabled`）；不得在权限页裸调 `permission_request`；仅推送能力缺失时由共享 UI 回退 `platform.requestPermission("notifications")`。

### P1 共享 UI（union 单写者，Task U 收口后）

- 写域：`packages/ui/src/SettingsScreen.tsx`、`settingsSections.ts`、`permissionCenter.ts`、`settingsBack.ts`（Face ID Manage 跳 Lock & password 的导航/返回逻辑如需调整）、`pushPrompt.ts`（如门控 helper 需要）、`i18n.ts`、`styles.css`、`types.ts`（必要处）、`packages/ui/test/permissionCenter.test.ts`（新增/调整）、相关 i18n/展示测试。
- 内容：
  1. 删除 Settings 根页 `Notifications` 行/行值/独立页分支；General 仅 3 行。
  2. 重写 `permissionCenter.ts`：行集合与动作（Photos/Android Network Info 行 `System-managed / 无需授权` 无动作；Face ID manage（如需导航接入 `settingsBack.ts`）；iOS cellularData settings；Notifications notDetermined+canRequest+push 能力 → `pushPrompt.setEnabled(true)` D31 门控动作；push 能力缺失才回退 request；Camera/Mic notDetermined+canRequest → request；其余 settings；Allowed 只读）。
  3. `SettingsScreen.tsx`：系统权限分区（按 `supported` 过滤 + Info 行 + 状态胶囊/副文案/箭头；Photos 不查询/不展示 Limited）、应用内偏好独立分区（`pushStatus`/`pushSetEnabled` 能力门、系统未允许时禁用视觉 + 行跳转）、点击通知走 `pushPrompt.setEnabled(true)` / `pushSetEnabled(true)`（**具备 push 能力时禁止裸调 `requestNotificationPermission`/`permission_request` 绕过 D31，避免系统允许但 `push.enabled` 仍为 false**）、相机/麦克风 `requestPermission`、打开设置/返回重检、CoreTelephony 映射后的 `cellularData` 状态显示、错误/防重复/inFlight、脉冲 + banner；Face ID Manage 进入 Lock & password 并保持返回栈正确。
  4. `i18n.ts`：新增 §9 文案、迁移/移除 `settings.notificationsPage.*` 旧页键；将 `duress*` 全部改为「自毁密码 / Self-destruct password」并更新断言，保留内部键名。
  5. 测试（vitest + Testing Library）：根页无 Notifications；行集合与 Info 行（Photos 无 `Not asked`/请求/Limited 演示）；每状态点击动作（D31 gate vs request vs openAppSettings target/fallback）；通知具备 push 能力时只走 `pushSetEnabled(true)` 且同步意图（断言不直调 permission_request / 不出现系统允许但 enabled=false）；推送能力缺失回退 `requestPermission("notifications")`；返回/前台重检；偏好三态；Face ID manage（含返回栈）；可访问性（role=switch/aria-checked、按钮/非嵌套、图标+文字状态）；术语断言（无旧中文称谓、用户文案统一「自毁密码 / Self-destruct password」）。
  6. 运行定向测试、全量 `npm test --workspace @keel/ui`、typecheck、`npm run check:contracts`。

### P2 iOS 平台权限桥（iOS PM 派实现，写域 `client/ios/**`）

- 写域：`client/ios/src/platform.ts`、`client/ios/src-tauri/src/commands.rs`、`lib.rs`、`permissions.rs`、必要 Swift 桥（CoreTelephony / AVCapture / AVAudio / PHPicker 不申请权限验证）、新增测试。**不新增任何 Info.plist usage description**（相机/麦克风已有；通知无需 usage description；相册不新增 `NSPhotoLibraryUsageDescription`）。
- 内容：
  - `getPermission`：notifications、microphone、camera 真实状态；faceId 仅在支持设备上 supported；cellularData 通过 CoreTelephony 只读状态映射 granted/restricted/unknown（无状态 API 时 unknown）；**photos 保持 `supported:false`（UI Info 行）**；
  - `requestPermission`：camera/microphone 供显式用户手势；notifications 在 push 能力可用时由共享 UI/core `push_set_enabled` 受控路径处理，权限桥不得在权限页被裸调；仅在推送能力缺失回退时提供 notifications 请求；不得新增绕过 D31 的直连入口；
  - `openAppSettings`：`notifications` → iOS 16+ 通知设置页，旧版回退本应用设置页；`app` → `UIApplication.openSettingsURLString`；**不实现 private App-Prefs URL**；无线数据/相机/麦克风只打开本应用设置页；失败返回 false；
  - 返回 active 重检保留；验证 PHPicker 不申请相册权限；**不得新增 `NSPhotoLibraryUsageDescription` 或任何相册权限声明/请求**；Face ID 进入页面只读 `getPermission("faceId")` 显示 granted / notDetermined / restricted，不调用认证、不弹 Face ID 框。
- 验收：编译、定向测试、模拟器/真机按平台 PM 清单。

### P3 Android 平台权限桥（Android PM 派实现，写域 `client/android/**`）

- 写域：`client/android/src/platform.ts`、`client/android/src/permissionStatus.ts`（若存在）、`client/android/src-tauri/src/commands.rs`、`lib.rs`、`platform/**`、`AndroidManifest.xml`（不新增权限；`RECORD_AUDIO` / `CAMERA` / `POST_NOTIFICATIONS` 已有）、新增测试。
- 内容：
  - `getPermission`：notifications、microphone、camera 真实状态；不再询问 → denied + canRequest=false；**photos/network 保持 `supported:false`（UI Info 行）**；
  - `requestPermission`：camera/microphone 供显式用户手势；notifications 在 push 能力可用时经 core `push_set_enabled` D31 门控（不绕过，权限桥不得被裸调）；仅推送能力缺失回退时提供 notifications 请求；
  - `openAppSettings`：`notifications` → 系统通知设置；`app` → 应用详情页；相机/麦克风不承诺直达单权限开关；失败返回 false；
  - 前台返回重检保留；验证系统 Photo Picker 不申请相册权限；**不得新增 `READ_MEDIA_*` / `READ_EXTERNAL_STORAGE` 等相册权限声明或请求**；Android 网络无权限行。
- 验收：编译、定向测试、真机按平台 PM 清单。

### 时序与验证

- 顺序：Task U 收口 → 确认无需契约改动（不写 `packages/contracts`）→ P1 共享 UI（union）与 P2/P3 并行（写域不重叠，P1 含 `settingsBack.ts`）→ 合入主树后按 0.3.31 与支付改动同批构建、定向测试与双端验证。
- 验收清单（Vera / 主 PM）：
  - [ ] Settings 根页无 Notifications 独立入口，General 仅 3 行；
  - [ ] App permissions 行按平台与 supported 渲染：通知→相册(Info)→录音与麦克风→相机→网络→Face ID（仅 iOS）；Android 不显示 Face ID/无线数据，网络为 Info；
  - [ ] 统一状态词与胶囊图标/文字，不只靠颜色：Allowed / Not asked / Denied / Restricted / Unknown + Info 派生 System-managed（无需授权）；不渲染 Limited；
  - [ ] 通知 Not asked 在 push 能力可用时经 D31 受控路径 `pushSetEnabled(true)` 请求并同步 `push.enabled`（不裸调 `permission_request`）；能力缺失才回退 `platform.requestPermission`；denied/restricted/不可请求整行跳通知设置页；返回重检；
  - [ ] 相机/麦克风 Not asked+canRequest 整行触发系统请求；其余未允许跳本应用设置/应用详情；无私有 URL；不承诺直达单权限开关；
  - [ ] 相册（PHPicker/Photo Picker）为只读系统选择器 Info 行「使用系统照片选择器选择照片」+ `System-managed / 无需授权`，无 Not asked/请求/开关/跳转/Limited；Android 网络为只读 Info 行；两端不新增相册权限声明/请求；
  - [ ] iOS 无线数据 CoreTelephony 只读状态、仅跳本应用设置页；返回重检；
  - [ ] 应用内偏好独立分区、系统未允许时有效关闭/禁用且点击行跳通知设置页；系统允许时切换只改 `pushSetEnabled`；
  - [ ] Face ID 只读状态（granted / notDetermined / restricted）+ Manage 始终显示并跳 Lock & password（返回栈正确）；不弹认证框；
  - [ ] D31 强/弱提示样张与文案一致，按钮走 D31 门控/系统设置，不绕过；
  - [ ] 所有用户文案「自毁密码 / Self-destruct password」；
  - [ ] 44/48 热区、浅深色对比、Dynamic Type、reduced-motion、无嵌套交互元素。

---

## 12. 评审关注点（供 Vera 快速评审）

1. **通知 D31 门控**：App permissions 页 Not asked+canRequest 点行触发请求；push 能力可用时通知必须走 `pushSetEnabled(true)` / `push_set_enabled` 受控路径（触发系统权限请求并同步 `push.enabled`，不裸调 `permission_request`）；仅推送能力缺失才回退 `platform.requestPermission("notifications")`。§2.17 强/弱提示保留各自原流程；D31 样张已随稿附上。
2. **相册 Info 行**：按平台事实两端 PHPicker / Android Photo Picker 无相册权限/无权限声明；改为只读系统选择器说明「使用系统照片选择器选择照片」+ 派生状态 `System-managed / 无需授权`；无请求/开关/跳转/Limited，`getPermission("photos")` 保持 unsupported；P2/P3 不新增任何相册权限声明/请求。
3. **无契约扩展**：确认无需 P0 契约改动（现有 `AppSettingsTarget` 三值够用）；不占 `packages/contracts` 写域，避免与 Task U 冲突；P1 写域含 `settingsBack.ts`。
4. **Face ID 归属**：权限中心只读状态（granted / notDetermined / restricted）+ Manage 始终显示并跳 Lock & password；不调用认证/不弹认证框；Lock & password 仍是唯一管理处；返回栈由 P1 `settingsBack.ts` 保证。
5. **深链边界**：仅官方入口；iOS 通知（16+）通知设置页，其他只打开本应用设置页；Android 通知设置，其他应用详情页；禁用私有 URL、不承诺直达单权限开关。
6. **旧 i18n `settings.notificationsPage.*`**：实现批迁移到 `permission.*`/`settings.appPermissions.*`，避免死键与新入口并存。
7. **D31 文案**：沿用现有 `pushPrompt.*` 双语文案，不新增第二套根页通知文案；弱提示 appOff 仅系统 granted 时生效，不混用系统权限。
