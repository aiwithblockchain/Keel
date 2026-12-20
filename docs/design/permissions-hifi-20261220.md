# Keel · 应用权限中心高保真设计（2026-12-20）

> **状态**：按用户最新口径收敛为系统设置式极简权限列表；已通过 Vera / 主 PM 复核（PASS）。实现随 0.3.32 与订阅支付同批验证。
> **可交互文件**：[`permissions-hifi-20261220.html`](permissions-hifi-20261220.html)（自包含 HTML，无外部资源）。
> **规范基线**：[`ui.md`](ui.md) §2.17 / §6.4；设置 IA 见 §6.1 / §6.2。
> **平台事实口径**：2026-12-20 总架构师补充（PHPicker/Photo Picker 无需相册权限、Android 网络无应用权限、iOS CoreTelephony 只读、通知经 D31 门控、官方深链边界）已并入本稿。
> **2026-12-20 用户口径收紧**：App permissions 页参照 iOS 系统设置 App 详情页 / Android 设置-应用-权限的普通列表：单页一张卡，每行只有图标 + 权限名 + 右侧简短状态文字（已允许 / 未询问 / 已拒绝 / 受限 / 未知；英文 Allowed / Not asked / Denied / Restricted / Unknown），可操作行带 chevron；无顶部 legend、无底部 footnote、无彩色胶囊/图标状态、无每行多段副文案、无自造标签或长说明；不设任何应用级通知开关/分区/提醒文案。相册只显示「使用系统照片选择器选择照片」+「无需授权」；Android 网络为只读说明行「无应用权限」；iOS 网络与 Face ID 按平台真实情况用普通行呈现。

---

## 0. ui-ux-pro-max 设计依据与改进

本稿按用户要求调用并应用 `ui-ux-pro-max` 技能（加载技能说明、读取 `references/pro-rules.md`、检索 settings/permission 与 touch-target 等 UX 规则），以移动端规范逐项重审；品牌色仍用 Keel D32 语义 token（Navy / Ice / Signal / Brass），不采用工具生成的通用配色。

| 优先级类别 | 采用的规则 | 对本设计的改进 |
|---|---|---|
| 1 Accessibility | 对比 ≥4.5:1、焦点可见、整行语义、状态不只靠颜色、动态内容 `aria-live` | 状态改为**普通文字**，不只靠颜色；可操作行整行 `<button>`、说明行 `<div>`；行内无 switch/嵌套交互；banner `role="status"`；焦点环 2px |
| 2 Touch & Interaction | 触控 ≥44×44px（iOS）/ ≥48dp（Android）、热区间距 ≥8px、按压反馈 80–150ms、加载态 | 整行热区高 ≥64，尾部 chevron 仅为可操作提示；按压用 `--surface-2` 且不位移；请求/跳转期间 `aria-busy` 防重复点击 |
| 3 Performance / 稳定布局 | 状态切换不引起布局跳动 | 单行「图标 + 权限名 + 右侧状态文字」稳定布局，右侧文本不换行；banner 不遮行；`prefers-reduced-motion` 关闭脉冲动画 |
| 4 Style | 一致性、内联 SVG、不用 emoji、系统设置式克制 | 全部图标为内联 SVG symbol（24 viewBox、stroke 1.75）；单张实线卡片；状态为普通文字，不使用胶囊、虚线框、标签 |
| 5 Layout & Responsive | 375/390 双档、安全区、无横向滚动、文本不截断关键信息 | 375×812 / 390×844 实测；相册一句说明最多两行；appbar 返回 44×44；底部安全区留白 |
| 6 Typography & Color | 正文 ≥12、语义色 token、浅深色对比 | 标题 17/22、行名 14/650、右侧状态 13/400（muted）、相册说明 12；浅/深色均校验文字对比；不写死组件级 hex |
| 7 Animation | 有意义的短反馈、reduced-motion | 重检仅 1 次 1100ms 背景脉冲渐隐；`prefers-reduced-motion: reduce` 降为近 0ms；系统弹窗/设置页不做仿绘动画 |
| 8 Forms & Feedback | 错误就近、加载反馈 | 打开系统设置失败在行内显示简短错误可重试；跳转中显示「正在打开…」banner |
| 9 Navigation | 可预期返回、平台官方深链、不造死按钮 | 返回固定回 Settings 根页；相册说明行不可点、无箭头；仅用系统官方入口（通知设置页 / 本应用设置页 / Android 应用详情页） |
| 10 数据展示 | 不靠颜色单独传达 | 状态全部用文字：`Allowed / Not asked / Denied / Restricted / Unknown`；相册说明行文字「无需授权 / No permission needed」 |

---

## 1. 用户口径与设计目标

定稿原则：

- **唯一入口**：`App permissions / 应用权限` 是完整权限中心；Settings 根页 **General 仅 Appearance、Storage & data、App permissions**，移除独立 Notifications 行/行值/子页。
- **系统设置式极简列表**：单页一张卡片，每行 = 图标 + 权限名称 + 右侧简短状态文字；可操作的整行有 chevron。页面不放顶部说明条、不放底部说明句、不设分组标题/计数标签、不使用彩色胶囊或图标状态、不为普通权限行添加用途/动作副文案。
- **只呈现系统真实状态**：权限状态来自 `PlatformAdapter` / D31 真实状态；行内不放 switch，不维护第二套权限状态，不造伪开关。
- **平台诚实**：
  - **相册**：iOS PHPicker、Android 系统 Photo Picker，两端都**不需要/不存在相册系统权限**，当前 Info.plist/Manifest 也没有相册权限声明；只显示普通说明行：名称「相册」、下方一句「使用系统照片选择器选择照片 / Pick photos with the system photo picker」、右侧状态「无需授权 / No permission needed」；无 chevron、无点击动作、无请求、无开关、不跳系统设置、不读取权限状态；P2/P3 不得新增 `NSPhotoLibraryUsageDescription` / `READ_MEDIA_*` 或任何相册权限请求。
  - **录音与麦克风**：两端已有能力与权限声明，权限中心桥本次补齐状态/请求。
  - **网络**：iOS 用 CoreTelephony 只读状态（`granted`/`restricted`/`unknown`），普通行「网络」右侧显示对应简短状态，整行点击只打开本应用设置页；Android 无对应应用权限，以只读说明行显示名称「网络」+ 右侧「无应用权限 / No app permission」，无 chevron/动作/请求，不伪造状态。
  - **Face ID**：仅 iOS 支持设备渲染普通行，右侧显示状态（已允许 / 未询问 / 受限）+「管理 / Manage」，整行/管理进入 Settings → Security → Lock & password；不调用认证、不弹 Face ID 框、不提供请求。
  - **其他**：不适用项隐藏；Android 不显示 Face ID / 无线数据；Android 网络以只读说明行「网络 / 无应用权限」呈现（无动作/请求，不伪造状态）。
- **点击规则**：
  - `Camera` / `Microphone`：`notDetermined && canRequest` → 整行 `platform.requestPermission(kind)` 触发系统权限请求（OS 弹窗，本 App 不仿绘）；其余未允许/不可请求 → 整行跳 `openAppSettings("app")`（iOS 本应用设置页；Android 应用详情页）；`Allowed` 只读。
  - `Notifications`：`notDetermined && canRequest` 且 core 具备 push 能力 → 整行经现有 D31 门控 `pushPrompt.setEnabled(true)` / `push_set_enabled` 请求并同步 `push.enabled`，不得裸调 `permission_request` / `requestPermission("notifications")` 绕过门控；push 能力缺失时回退 `platform.requestPermission("notifications")`；其余未允许/不可请求 → 整行 `openAppSettings("notifications")`；`Allowed` 只读。D31 强/弱提示变体见 §8。
  - `iOS Network`：整行只 `openAppSettings("app")`，即使当前 `Allowed` 也保留 chevron 可点；无请求、无应用内开关、无私有 URL。
  - `Photos` / `Android Network`：无动作（Android 网络为只读说明行「网络 / 无应用权限」，无 chevron/请求，不伪造状态）；Face ID 转 Lock & password。
  - 任意未允许/已拒绝/受限行返回 App 或回前台自动重检刷新。
- **无应用级通知概念**：App permissions 页只保留系统权限行与相册说明行；不设应用级通知开关、提醒分区、标签、虚线卡或说明文案；D31 弱提示仅保留未询问 / 已拒绝系统权限变体。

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
┌──────────────────────────────────────────────────────┐
│ [bell]   新消息通知                        未询问 › │
│ [photo]  相册                                         │
│          使用系统照片选择器选择照片        无需授权  │  ← 说明行，无箭头
│ [mic]    录音与麦克风                      已拒绝 › │
│ [camera] 相机                              未询问 › │
│ [net]    网络                                受限 › │  ← 仅 iOS，整行进本应用设置页
│ [face]   Face ID                    已允许  管理 › │  ← 仅 iOS
└──────────────────────────────────────────────────────┘
```

- 页面只有 appbar + 一张权限卡片；无顶部 legend、无分组标题/项数标签、无底部 footnote。
- 每行只有图标 + 权限名；仅相册行在名称下显示一句「使用系统照片选择器选择照片」；普通权限行没有副文案。
- 右侧只显示简短状态文字；Face ID 行右侧显示状态 +「管理」；可操作行带 chevron，相册说明行无箭头。
- Android 卡片为：通知、相册（说明行）、录音与麦克风、相机、网络（只读说明行「无应用权限」）；不显示 Face ID / 无线数据。

---

## 3. 平台权限清单与顺序

| 顺序 | 行 | 图标 | iOS | Android | 右侧状态与动作 |
|---|---|---|---|---|---|
| 1 | `Notifications / 新消息通知` | bell | 系统权限真实状态 | 系统权限真实状态 | 状态同源 `getPermission("notifications")` / `pushStatus.permission`；未询问可请求经 D31 门控请求（见 §5/§6）；其余未允许/不可请求跳系统通知设置页；Allowed 只读 |
| 2 | `Photos / 相册` | photo | 普通说明行：系统照片选择器，无相册权限 | 普通说明行：系统 Photo Picker，无相册权限 | 名称下副文案「使用系统照片选择器选择照片 / Pick photos with the system photo picker」；右侧「无需授权 / No permission needed」；无 chevron、无动作、无 switch、无请求；`getPermission("photos")` 保持 `supported:false`，不读取/不展示权限状态 |
| 3 | `Recording & microphone / 录音与麦克风` | mic | 系统权限状态（桥本次补齐） | 系统权限状态（桥本次补齐） | `Not asked && canRequest` → 整行系统请求；其余未允许/不可请求 → 整行 `openAppSettings("app")`（iOS 本应用设置页 / Android 应用详情页）；Allowed 只读 |
| 4 | `Camera / 相机` | camera | 系统权限状态 | 系统权限状态 | 同上 |
| 5 | `Network / 网络` | network | 普通行；CoreTelephony 只读状态（`Allowed` / `Restricted` / `Unknown`） | 普通说明行：名称「网络」+ 右侧「无应用权限 / No app permission」（无对应应用权限） | iOS：右侧简短状态 + chevron，整行只打开本应用设置页 `openAppSettings("app")`（无直达无线数据开关深链）；无分流/请求。Android：右侧「无应用权限」，无 chevron/动作/请求，不伪造状态 |
| 6 | `Face ID` | face | 仅支持设备显示；`granted` / `notDetermined` / `restricted` + 右侧「管理」 | 不渲染 | 整行/管理进入 Settings → Security → Lock & password；不弹认证框、不提供请求 |

**渲染规则**：只渲染当前平台支持且已实现的系统权限行；不适用项隐藏；Android 网络为只读说明行「无应用权限」，无动作/请求、不伪造状态；相册说明行不是权限状态行，不伪造系统权限状态。`limited` 仅契约兼容保留，不在本页渲染。

---

## 4. 状态文字与行样式

| 状态 / 说明行 | 右侧文字（zh / en） | 行内动作 |
|---|---|---|
| `granted` | 已允许 / Allowed | 只读（iOS 网络整行仍可进本应用设置页） |
| `notDetermined` | 未询问 / Not asked | 可请求时点击行触发请求（通知走 D31 门控，相机/麦克风走系统请求）；不可请求时点击行跳系统设置 |
| `denied` | 已拒绝 / Denied | 点击整行跳对应系统设置页（Android 不再询问时仍显示已拒绝/Denied，点击跳应用详情页） |
| `restricted` | 受限 / Restricted | 点击整行跳对应系统设置页（iOS 网络跳本应用设置页） |
| `unknown` | 未知 / Unknown | 点击整行跳本应用设置页（iOS 网络读取失败） |
| 相册说明行（非 `PermissionStatus`） | 无需授权 / No permission needed | 无动作；名称下仅一句「使用系统照片选择器选择照片」 |

- 右侧状态为**普通文本**（muted 色，13px），不使用胶囊、图标状态、彩色强调或虚线框；状态文字不只靠颜色区分。Android 网络与相册一样是普通说明行：名称「网络」+ 右侧「无应用权限 / No app permission」，无 chevron、无动作、无请求、不伪造状态。
- 行结构：左 36×36 图标块（内联 SVG，无 emoji）+ 权限名（14/650）；相册说明行额外一行 12px 副文案；右侧状态文字 +（Face ID）「管理」+（可操作行）chevron。整行最小高度 64，iOS ≥44pt、Android ≥48dp。
- 普通权限行不显示用途/动作副文案；不使用「点按授权」「尚未询问 · …」等拼接提示；可点性由 chevron 与整行点击表达。
- Face ID 三种状态（`granted` 已允许 / `notDetermined` 未询问 / `restricted` 受限）均显示状态文字 +「管理」+ chevron；`Manage / 管理` 进入 Lock & password。
- iOS 网络行状态映射：`granted` 已允许 / `restricted` 受限 / 读取失败 `unknown` 未知；整行始终可点进入本应用设置页。

---

## 5. 点击、跳转与返回重检

### 5.1 行为决策

```
点击权限行
├─ Photos（说明行）
│    └─ 无动作（无 chevron、无 switch、无请求、无跳转）
├─ Face ID（iOS，支持设备）
│    └─ 整行/「管理」→ Settings › Security › Lock & password（不弹认证、不跳系统设置）
├─ Notifications
│    ├─ notDetermined && canRequest && core 提供 pushStatus/pushSetEnabled
│    │    └─ 经现有受控路径 pushPrompt.setEnabled(true) / push_set_enabled
│    │         → D31 门控触发系统通知权限请求并同步 push.enabled
│    │         → 禁止权限页裸调 permission_request / requestNotificationPermission()
│    ├─ push 能力缺失（回退）
│    │    └─ notDetermined && canRequest → platform.requestPermission("notifications")
│    ├─ 其余未允许/不可请求（denied/restricted/unknown/canRequest=false）
│    │    └─ platform.openAppSettings("notifications") → 系统通知设置页
│    └─ granted → 只读
├─ iOS Network（CoreTelephony）
│    └─ 整行 platform.openAppSettings("app") → 本应用设置页（总是可点，无直达无线数据深链）
├─ Camera / Microphone
│    ├─ notDetermined && canRequest → platform.requestPermission(kind) → OS 系统权限请求
│    ├─ 其余未允许/不可请求 → platform.openAppSettings("app")（iOS 本应用设置页 / Android 应用详情页）
│    └─ granted → 只读
└─ 其他 Allowed → 只读
```

- 整行是唯一热区；不设静态「Open Settings / 前往设置」小字作为主操作；行内无 switch。
- 进入 App permissions 页只读，不自动弹系统权限框/D31 弹层；请求仅由用户点击触发。
- 打开系统设置失败行内显示简短错误，可重试或返回；不程序化改开关、不伪造已允许。
- 返回 App / 回前台（`active` / `visibilitychange`）重新读取全部系统权限、iOS CoreTelephony 只读状态与推送状态；行就地刷新 + 短暂中性确认，不要求手动刷新。
- 从功能入口（拍照/选图/录音/通知）返回且已允许后继续原待办；语音回到输入区提示「按住录音」，不自动开始。

### 5.2 官方深链边界（壳实现）

| 权限 | iOS | Android | 回退/限制 |
|---|---|---|---|
| Notifications | iOS 16+ 系统通知设置页（target `notifications`）；更早版本回退本应用设置页 | 系统通知设置页（target `notifications`） | 打开失败行内错误可重试 |
| Camera / Microphone | 仅本应用设置页（target `app`） | 仅应用详情页（target `app`，如支持可定位权限页） | **不承诺直达相机/麦克风开关**；禁用私有 `App-Prefs` URL |
| Photos | 无权限行；Photo Picker 直接使用，无跳转 | 无权限行；Photo Picker 直接使用，无跳转 | 不申请相册权限、不画开关 |
| Cellular data | CoreTelephony 只读状态；仅本应用设置页（target `app`） | 只读说明行「网络 / 无应用权限」，无跳转 | iOS 无直达开关深链 |
| Face ID | 不跳系统设置；转 Lock & password | 不渲染 | — |

- 契约沿用 `AppSettingsTarget = "app" | "notifications" | "network"`；**不需要**扩展为 per-permission target；壳按平台映射并返回 `boolean`。禁用私有 URL，不承诺单权限开关深链。
- 防止重复点击：`inFlight` 期间行 `aria-busy`，避免重复打开/重复请求。

### 5.3 返回重检与反馈

- 触发：`AppState` 回 active、页面可见、系统权限请求 promise resolve、D31 门控完成后。
- 重读：所有系统权限 `getPermission(kind)`（含 iOS 无线数据 CoreTelephony 只读状态）+ `pushStatus()`（通知权限同源）。
- 反馈（行就地刷新 + 1100ms 脉冲，reduced-motion 关闭；banner `role="status"` `aria-live="polite"`）：
  - 请求允许：`权限已更新：{name}已允许。 / Permission updated: {name} is now allowed.`
  - 设置返回已允许：`已从系统设置返回并重检：{name}已允许。 / Returned from system settings and rechecked: {name} is now allowed.`
  - 设置返回仍未允许：`已从系统设置返回并重检：{name}仍未允许。 / Returned from system settings and rechecked: {name} is still off.`（iOS 无线数据为「仍受限 / Still restricted」）
  - 取消请求：`已取消，权限状态未变化。 / Cancelled; permission state did not change.`

---

## 6. 通知 D31 门控与系统权限行约束

**能力条件**：core 同时提供 `pushStatus()` 与 `pushSetEnabled(enabled)` 时，Notifications 行的 `notDetermined && canRequest` 请求走现有受控路径 `pushPrompt.setEnabled(true)` / core `push_set_enabled`（触发系统权限请求并同步 `push.enabled`）；iOS/Android 壳不得在权限页裸调 `permission_request`，避免系统已允许但 `push.enabled` 仍为 false。推送能力缺失时回退 `platform.requestPermission("notifications")`（未询问可请求）或跳系统通知设置页（其余未允许/不可请求）。

- App permissions 页只有普通权限行 + 相册说明行；无顶部说明、底部说明、分组标题/计数、状态胶囊、应用级通知开关或提醒分区。
- 通知 `granted` 只读展示；`notDetermined && canRequest` 按上述 D31 门控或能力缺失回退处理；其余未允许/不可请求整行跳 `openAppSettings("notifications")`。
- 页面不提供 Preview / Sound / Badge 等假开关，也不维护第二套权限状态。

---

## 7. 视觉规范（D32 语义 token）

- **配色**：深色 `--bg #0B1220`、`--surface rgba(233,244,242,.055)`、`--surface-2 rgba(233,244,242,.095)`、`--text #E9F4F2`、`--accent #5EEAD4`、`--accent-dim rgba(94,234,212,.14)`、`--accent-ink #0C6E66`（浅色）/`#5EEAD4`（深色）、`--text-muted #52616B`（浅色）。行右侧状态使用 muted 普通文字；仅 Face ID 的「管理」使用 accent-ink 文本强调，不使用胶囊或图标状态。
- **字体**：系统字体栈 + PingFang SC / Hiragino Sans GB / Microsoft YaHei；标题 17/22、行名 14/650、相册说明 12/400、右侧状态 13/400；支持 Dynamic Type，不截断关键状态。
- **布局**：375×812 / 390×844；内容 padding 14–16；行高 ≥64；单张卡片 radius 15；无分组标题/底部说明；底部安全区。
- **触控与反馈**：所有行/按钮 ≥44×44（Android ≥48×48），相邻行 1px 分隔线且热区 ≥48 高；hover/active `--surface-2`，80–150ms，无位移；焦点环 2px `--focus-ring` + 2px offset。
- **动效**：重检脉冲 1100ms；`prefers-reduced-motion: reduce` 近 0ms；系统弹窗/设置页不仿绘。
- **图标**：内联 SVG（24 viewBox、stroke 1.75、currentColor），无 emoji/外部字体/图片；装饰图标 `aria-hidden`。
- **返回**：appbar 左返回 44×44 `aria-label="返回 / Back"`，返回 Settings 根页；Android 系统返回等价。

---

## 8. D31 强/弱通知提示变体（高保真同步）

> 依 `ui.md` §2.17：通知权限申请必须经现有 D31 门控（`push_set_enabled` / `pushPrompt.setEnabled(true)`），不得绕过门控直调系统弹窗。高保真稿第 4 节有完整样张（强提示底部弹层 + 3 张弱提示变体）。

### 8.1 强提示（App 自绘底部弹层，每安装最多 1 次）

- 触发：§2.17 环境门满足、`push.enabled=true`、permission `undetermined`、`!strongShown`（Chats 主界面 ready，不在 onboarding/锁屏/条款/登录/支付/发送/扫码/网络弹框等）。
- 结构：复用 `.sheet.sheet-dock`；无倒计时/勾选/遮罩陷阱；不模仿系统弹窗。
- 文案（zh / en）：
  - 标题：`开启通知，第一时间知道有新消息` / `Get notified of new messages`
  - 正文：`Keel 只提示你收到新消息，不会显示消息内容或发送者；你可以随时在设置里关闭通知` / `Keel only alerts you when a new message arrives. It never shows the message content or who sent it. You can turn notifications off anytime in Settings.`
  - 主按钮：`开启通知` / `Turn on notifications` → 走 D31 门控 `pushSetEnabled(true)`（未询问时由门控路径发起系统权限请求，不绕过门控）；失败在弹层内显示 `无法开启通知，请重试。 / Couldn’t turn on notifications. Try again.`，可重试或关闭。
  - 次按钮：`暂不开启` / `Not now`、点击遮罩、Android 返回 → 只关闭，不调 core/平台、不改 enabled/权限；写 `strongShown=true`、`ignores+=1`、`cooldownUntil=max(now+7d)`。
- 展示即写 `strongShown=true`；被拒/关闭后按 §2.17 冷却，不重复弹系统框。

### 8.2 弱提示（非阻塞 inline，共享忽略/冷却/会话额度）

| 变体 | 触发 / 状态 | 标题与正文（zh / en） | 按钮与动作 |
|---|---|---|---|
| `undetermined` | `push.enabled=true`、permission undetermined、已展示过强提示、无冷却、会话额度未用（Chat 首次发送/收到新消息后，或 App permissions 页进入/恢复前台） | `开启通知，第一时间知道有新消息` / `Get notified of new messages`；`收到新消息时提醒你，不显示消息内容或发送者。` / `Get notified when a new message arrives. Message content and sender stay hidden.` | 主 `开启通知 / Turn on notifications` → D31 门控 `pushSetEnabled(true)`；次 `忽略 / Ignore` → 关闭并记忽略/冷却 |
| `denied · iOS` | permission denied、`push.enabled=true`、频控允许 | `通知未开启` / `Notifications are off`；`通知未开启，前往系统设置允许通知` / `Notifications are off. Go to system settings to allow notifications.` | 主 `前往设置 / Open Settings` → 打开系统通知设置页并 acknowledge（7 天冷却、不增加 ignores）；次 `忽略 / Ignore` |
| `denied · Android` | permission denied、`push.enabled=true`、频控允许 | 同上 | 冷却结束：主 `重试 / Try again` → D31 门控重试；次 `前往设置 / Open Settings` → 通知设置页并 acknowledge；`忽略 / Ignore`；冷却期内主为 `前往设置`、无重试 |

- 弱提示展示即占本会话额度并启动冷却（7 天），不阻断输入/滚动；点弱条 Open Settings 后标 acknowledge；忽略共存 `ignores<2` 上限。系统未允许时弱条只引导系统设置或走 D31 门控，不模拟系统授权。

---

## 9. 双语文案与 i18n 设计

> 键名与 union 最新 `i18n.ts` 实现一致。面向用户中文统一「自毁密码」、英文 `Self-destruct password`；内部 `duress*` 键保留。权限页不再需要顶部 legend、底部 footnote、分组标题/计数、行内动作提示或应用级通知开关文案键。

| 设计键 | en | zh-Hans |
|---|---|---|
| `settings.permissions` | App permissions | 应用权限 |
| `permission.notifications` | Notifications | 新消息通知 |
| `permission.photos` | `{ name, pickerNote }` | 嵌套对象（相册行名称 + 说明） |
| `permission.photos.name` | Photos | 相册 |
| `permission.photos.pickerNote` | Pick photos with the system photo picker | 使用系统照片选择器选择照片 |
| `permission.microphone` | Recording & microphone | 录音与麦克风 |
| `permission.camera` | Camera | 相机 |
| `permission.network` | Network | 网络 |
| `permission.faceId` | Face ID | Face ID |
| `permission.status.granted` | Allowed | 已允许 |
| `permission.status.notDetermined` | Not asked | 未询问 |
| `permission.status.denied` | Denied | 已拒绝 |
| `permission.status.restricted` | Restricted | 受限 |
| `permission.status.unknown` | Unknown | 未知 |
| `permission.status.noPermission` | No permission needed | 无需授权 |
| `permission.info.androidNetwork` | No app permission | 无应用权限 |
| `permission.action.manage` | Manage | 管理 |
| `permission.banner.updated` | Permission updated: {name} is now allowed. | 权限已更新：{name}已允许。 |
| `permission.banner.returnedAllowed` | Returned from system settings and rechecked: {name} is now allowed. | 已从系统设置返回并重检：{name}已允许。 |
| `permission.banner.returnedStillOff` | Returned from system settings and rechecked: {name} is still off. | 已从系统设置返回并重检：{name}仍未允许。 |
| `permission.banner.returnedStillRestricted` | Returned from system settings and rechecked: {name} is still restricted. | 已从系统设置返回并重检：{name}仍受限。 |
| `permission.banner.notAllowed` | {name} is off. Tap again to open system settings. | 未允许{name}。可再次点按前往系统设置。 |
| `permission.banner.cancelled` | Cancelled; permission state did not change. | 已取消，权限状态未变化。 |
| `permission.banner.requesting` | Requesting system permission… | 正在请求系统权限… |
| `permission.banner.d31Requesting` | Requesting notification permission… | 正在请求通知权限… |
| `permission.banner.openingSettings` | Opening the matching system settings page… | 正在打开系统设置对应页面… |
| `permission.banner.openingAppSettings` | Opening this app’s settings page… | 正在打开本应用设置页… |
| `permission.banner.openingNotificationSettings` | Opening system notification settings… | 正在打开系统通知设置页… |
| `settings.lock.selfDestructPassword` | Self-destruct password | 自毁密码 |
| `settings.lock.selfDestructConfirmLabel` | Confirm self-destruct password | 确认自毁密码 |
| `settings.lock.selfDestructEnableNote` | Entering the self-destruct password on the unlock screen silently erases this device’s vault. It can’t be undone — you can only rebuild it from your recovery phrase. | 在解锁界面输入自毁密码会静默擦除本机保险库，不可恢复，只能用助记词重建。 |
| `settings.lock.selfDestructDisableNote` | Once disabled, the self-destruct password stops working. | 关闭后，自毁密码不再生效。 |
| `settings.lock.selfDestructConfirmOn` | Turn on self-destruct password? | 开启自毁密码？ |
| `settings.lock.selfDestructConfirmOff` | Turn off self-destruct password? | 关闭自毁密码？ |
| `settings.lock.selfDestructOnHint` | Self-destruct password is on. Face ID quick return is off; your password is required after the auto-lock time. | 已开启自毁密码。Face ID 快速返回已关闭；到达硬锁时长后需要输入密码。 |
| `settings.lock.selfDestructMustDiffer` | The self-destruct password must be different from your password. | 自毁密码必须与正常密码不同。 |

**实现对齐注记（union 最新代码）**：页面标题使用 `settings.permissions`；`permission.photos` 为嵌套 `{ name, pickerNote }`（行名称 `.perm-name` 取 `name`，`.perm-sub` 取 `pickerNote`，右侧 `.perm-status` 取 `permission.status.noPermission`）；Android 网络只读说明行显示状态枚举 `noAppPermission`，右侧 `.perm-status` 取 `permission.info.androidNetwork`（en "No app permission" / zh "无应用权限"）；旧 i18n 状态键已移除；显示状态枚举保留 `noAppPermission`，文案取 `permission.info.androidNetwork`；`noPermission` 仍为相册无需授权文案；`cellularData` 等死键、`.perm-section-head` 分组标题与 `settings.appPermissions.*` 已删除；页面不再有分组标题/legend/footnote/胶囊/应用级开关。

**移除 / 不再新增的旧键**：旧 legend/footnote/分组标题键、`permission.context.*`、`permission.hint.*`、旧无需授权状态键、`cellularData` 等死键、`settings.appPermissions.*`，以及旧通知页/应用级通知开关相关键；实现批不得残留旧概念或死键。

**术语迁移注记**：现有 `duress*` 键保留键名，zh 全部改为「自毁密码」相关、en 全部改为 `Self-destruct password`（含确认弹层、错误提示、测试断言）；不在此设计任务改代码，归下一 UI 批次。

**D31 文案**：沿用 `i18n.ts` `pushPrompt.*` 现有 en/zh 文案（见 §8 与高保真交互稿）；`weakOpenSettings` en `Open Settings` / zh `前往设置`；`weakDismiss` en `Ignore` / zh `忽略`。

---

## 10. 可交互 HTML 使用说明

文件：[`permissions-hifi-20261220.html`](permissions-hifi-20261220.html)（自包含，无外部脚本/字体/图片；内联 SVG symbol；支持 `?theme=light&lang=en&platform=android&size=390`）。

- 顶部工具栏：Theme（Dark/Light）、Lang（中文/EN）、Demo OS（iOS/Android）、Size（375×812 / 390×844）。
- 交互演示（第 1 节）：
  1. Settings 根页（General 仅 3 行，无 Notifications）→ 点 `App permissions`；
  2. iOS 初始：通知 未询问（走 D31 门控）、相册 说明句 + 无需授权、录音 已拒绝、相机 未询问、网络 受限（CoreTelephony 只读，点按仅打开本应用设置页）、Face ID 已允许 + 管理；点通知/相机/录音/网络/Face ID 体验；右侧控制台模拟 D31 门控结果、系统请求/设置返回结果；
  3. Android 初始：通知 已拒绝、相册 说明句 + 无需授权、录音 未询问、相机 已允许、网络 只读说明行「无应用权限」；不显示 Face ID/无线数据。
- 静态样张（第 2/3/4/5 节）：Settings 根页、iOS 极简权限列表、Android 极简权限列表、状态说明卡（Allowed / Not asked / Denied / Restricted / Unknown）、Face ID 样张、跳转/重检 3 步、**D31 强提示底部弹层 + 3 张弱提示变体**、术语更正卡。
- 自检：Chromium 预览验证暗/亮、zh/en、iOS/Android、375/390、D31 样张、请求/拒绝/取消、系统设置返回、通知 D31 门控、Face ID 管理；无 JS 报错；页面无 legend/footnote/胶囊/应用级开关。

---

## 11. 实现任务拆分（写域，已通过 Vera / 主 PM 复核（PASS），随 0.3.32 与支付同批）

> 本设计任务不改任何实现代码。遵循同一时刻同一批文件仅一个实现会话写、共享清单只由主 PM 改。

### P0 契约确认（确认无需契约变更；不占 `packages/contracts` 写域）

- **确认无需契约改动**：沿用现有 `PermissionKind` / `AppSettingsTarget`（`app | notifications | network` 已够用——通知→`notifications`；iOS 相机/麦克风/无线数据及 Android 相机/麦克风→`app`；Android 网络为只读说明行、无 target），不改 `packages/contracts` 或 `ipc-matrix`；实现批仅运行 `check:contracts`；`CONTRACT_VERSION` 仍 9。
- Photos 为共享 UI 普通说明行；`getPermission("photos")` 保持 `supported:false`；`PermissionStatus` 现有枚举兼容保留（`limited` 不在本页渲染；不定义/不使用额外自造状态或标签）。
- 通知请求/开启在 push 能力可用时必须走 `pushSetEnabled(true)` / `push_set_enabled` 受控路径（触发系统请求并同步 `push.enabled`）；不得在权限页裸调 `permission_request`；仅推送能力缺失时由共享 UI 回退 `platform.requestPermission("notifications")`。

### P1 共享 UI（union 单写者）

- 写域：`packages/ui/src/SettingsScreen.tsx`、`settingsSections.ts`、`permissionCenter.ts`、`settingsBack.ts`、`pushPrompt.ts`、`i18n.ts`、`styles.css`、`types.ts`（必要处）、`packages/ui/test/permissionCenter.test.ts`（新增/调整）、相关 i18n/展示/推送测试。
- 内容：
  1. 删除 Settings 根页 `Notifications` 行/行值/独立页分支；General 仅 3 行。
  2. 重写 `permissionCenter.ts`：iOS 行集合 `Notifications → Photos（说明行）→ Recording & microphone → Camera → Network → Face ID`；Android 行集合 `Notifications → Photos（说明行）→ Recording & microphone → Camera → Network（只读说明行「无应用权限」）`（不渲染 Face ID/无线数据）。**删除**权限页顶部 legend、底部 footnote、分组标题/计数、状态胶囊/图标状态与每行动作提示副文案；普通行只输出图标 + 权限名 + 右侧状态文字；可操作行提供 chevron。`permission.photos` 为嵌套 `{ name, pickerNote }`：相册行只输出 `.perm-name = permission.photos.name` + `.perm-sub = permission.photos.pickerNote` + `.perm-status = permission.status.noPermission`，无动作；Android 网络只读说明行 `.perm-status = permission.info.androidNetwork`（显示状态 `noAppPermission`），无动作；动作规则：Face ID `manage`；iOS cellularData `settings`（always）；Notifications `notDetermined && canRequest` 且具备 push 能力 → `pushPrompt.setEnabled(true)` D31 门控，能力缺失才回退 `request`；其余未允许/不可请求 → `settings`（Notifications target `notifications`；Camera/Mic target `app`）；Camera/Mic `notDetermined && canRequest` → `request`；Allowed 只读。
  3. `SettingsScreen.tsx`：极简单张卡片权限列表；普通行不渲染副文案；仅相册一行副文案；右侧仅普通状态文字（Face ID 加「管理」）；可操作行箭头；移除所有应用级通知开关/分区/标签/虚线卡/说明文案及旧样式（`.perm-legend`、`.perm-section-head`、`.perm-section-title`、`.perm-pill`/`.status-pill`、`.phone-footnote`、旧虚线胶囊等）、旧 key（`cellularData`/`info` 死键、`settings.appPermissions.*`、旧状态键等）与旧测试；通知具备 push 能力时走 `pushPrompt.setEnabled(true)` / `pushSetEnabled(true)`（禁止裸调 `permission_request`），相机/麦克风 `requestPermission`，其余 `openAppSettings`、返回重检、CoreTelephony 映射后的 `cellularData` 状态显示、错误/防重复/inFlight、脉冲 + banner；Face ID 管理进入 Lock & password 并保持返回栈正确。
  4. `pushPrompt.ts`：删除任何应用级关闭态变体/分支与对应测试，只保留 §8 强提示 + 3 个系统权限弱变体（undetermined / denied iOS / denied Android 冷却结束）。
  5. `i18n.ts`：按 §9 对齐 union 最新结构（`permission.photos` 嵌套 `{ name, pickerNote }`、`settings.permissions` 页面标题、`noPermission` 状态与 `permission.info.androidNetwork`（Android 网络显示状态枚举 `noAppPermission` 取此文案）、`permission.notifications = 新消息通知`、`permission.status.notDetermined = 未询问`），移除旧 legend/footnote/分组标题/context/hint/旧状态键/`cellularData` 等死键/`settings.appPermissions.*` 与应用级通知开关相关键；将 `duress*` 全部改为「自毁密码 / Self-destruct password」并更新断言，保留内部键名。
  6. 测试（沿用仓库 Node 原生 test + 纯函数/静态断言）：根页无 Notifications；iOS/Android 行集合（Android 含 Network 只读说明行，无 Face ID）；Photos 行仅名称 + 一句说明 + 无需授权，无动作/箭头/请求/Limited；普通行无副文案；无 legend/footnote/胶囊/自造标签/应用级开关/分区；每状态点击动作（D31 gate vs request vs openAppSettings target/fallback）；通知具备 push 能力时只走 `pushSetEnabled(true)` 且不直调 `permission_request`；推送能力缺失回退 `requestPermission("notifications")`；返回/前台重检；Face ID 管理（含返回栈）；可访问性（整行按钮、非嵌套、普通文本状态）；术语断言。
  7. 运行定向测试、全量 `npm test --workspace @keel/ui`、typecheck、`npm run check:contracts`。

### P2 iOS 平台权限桥（iOS PM 派实现，写域 `client/ios/**`）

- 写域：`client/ios/src/platform.ts`、`client/ios/src-tauri/src/commands.rs`、`lib.rs`、`permissions.rs`、必要 Swift 桥（CoreTelephony / AVCapture / AVAudio / PHPicker 不申请权限验证）、新增测试。**不新增任何 Info.plist usage description**（相机/麦克风已有；通知无需 usage description；相册不新增 `NSPhotoLibraryUsageDescription`）。
- 内容：
  - `getPermission`：notifications、microphone、camera 真实状态；faceId 仅在支持设备上 supported；cellularData 通过 CoreTelephony 只读状态映射 granted/restricted/unknown（无状态 API 时 unknown）；**photos 保持 `supported:false`（UI 说明行）**；
  - `requestPermission`：camera/microphone 供显式用户手势；notifications 在 push 能力可用时由共享 UI/core `push_set_enabled` 受控路径处理，权限桥不得在权限页被裸调；仅在推送能力缺失回退时提供 notifications 请求；不得新增绕过 D31 的直连入口；
  - `openAppSettings`：`notifications` → iOS 16+ 通知设置页，旧版回退本应用设置页；`app` → `UIApplication.openSettingsURLString`；**不实现 private App-Prefs URL**；无线数据/相机/麦克风只打开本应用设置页；失败返回 false；
  - 返回 active 重检保留；验证 PHPicker 不申请相册权限；**不得新增 `NSPhotoLibraryUsageDescription` 或任何相册权限声明/请求**；Face ID 进入页面只读 `getPermission("faceId")` 显示 granted / notDetermined / restricted，不调用认证、不弹 Face ID 框。
- 验收：编译、定向测试、模拟器/真机按平台 PM 清单。

### P3 Android 平台权限桥（Android PM 派实现，写域 `client/android/**`）

- 写域：`client/android/src/platform.ts`、`client/android/src/permissionStatus.ts`（若存在）、`client/android/src-tauri/src/commands.rs`、`lib.rs`、`platform/**`、`AndroidManifest.xml`（不新增权限；`RECORD_AUDIO` / `CAMERA` / `POST_NOTIFICATIONS` 已有）、新增测试。
- 内容：
  - `getPermission`：notifications、microphone、camera 真实状态；不再询问 → denied + canRequest=false；**photos 保持 `supported:false`（UI 说明行）**；
  - `requestPermission`：camera/microphone 供显式用户手势；notifications 在 push 能力可用时经 core `push_set_enabled` D31 门控（不绕过，权限桥不得被裸调）；仅推送能力缺失回退时提供 notifications 请求；
  - `openAppSettings`：`notifications` → 系统通知设置；`app` → 应用详情页；相机/麦克风不承诺直达单权限开关；失败返回 false；
  - 前台返回重检保留；验证系统 Photo Picker 不申请相册权限；**不得新增 `READ_MEDIA_*` / `READ_EXTERNAL_STORAGE` 等相册权限声明或请求**；Android 网络为只读说明行「无应用权限」，无动作/请求。
- 验收：编译、定向测试、真机按平台 PM 清单。

### 时序与验证

- 顺序：确认无需契约改动（不写 `packages/contracts`）→ P1 共享 UI（union）与 P2/P3 并行（写域不重叠，P1 含 `settingsBack.ts`）→ 合入主树后按 0.3.32 与支付改动同批构建、定向测试与双端验证。
- 验收清单（Vera / 主 PM）：
  - [ ] Settings 根页无 Notifications 独立入口，General 仅 3 行；
  - [ ] App permissions 单张卡片普通列表：无顶部 legend、无底部 footnote、无分组标题/计数、无彩色胶囊/图标状态、无每行多段副文案、无自造标签/长说明、无应用级通知开关/分区；
  - [ ] 每行 = 图标 + 权限名 + 右侧简短状态文字（已允许/未询问/已拒绝/受限/未知；英文 Allowed/Not asked/Denied/Restricted/Unknown），可操作行带 chevron；Face ID 右侧状态 +「管理」；
  - [ ] 行集合：iOS 通知→相册→录音与麦克风→相机→网络→Face ID；Android 通知→相册→录音与麦克风→相机→网络[无应用权限]（不显示 Face ID/无线数据）；
  - [ ] 相册行：名称 + 一句「使用系统照片选择器选择照片」+「无需授权」，无箭头/动作/请求/开关/Limited；两端不新增相册权限声明/请求；
  - [ ] 点击规则：相机/麦克风 Not asked+canRequest 弹系统请求；通知具备 push 能力时经 D31 门控 `pushSetEnabled(true)`（不裸调 `permission_request`），能力缺失才回退 `requestPermission("notifications")`；已拒绝/受限/未知/不可请求整行跳系统设置对应页；返回重检；
  - [ ] iOS 网络：普通行显示 CoreTelephony 只读状态（已允许/受限/未知），整行只打开本应用设置页；
  - [ ] Face ID：普通行状态（已允许/未询问/受限）+「管理」，整行/管理进入 Lock & password（返回栈正确），不弹认证框；
  - [ ] D31 强/弱提示样张与文案一致（强提示 + 3 弱变体），按钮走 D31 门控/系统设置，不绕过；
  - [ ] 所有用户文案「自毁密码 / Self-destruct password」；
  - [ ] 44/48 热区、浅深色对比、Dynamic Type、reduced-motion、无嵌套交互元素。

---

## 12. 评审关注点（供主 PM / Vera 快速评审）

1. **极简列表**：每行只有图标 + 权限名 + 右侧简短状态文字；仅相册有副文案；无可视胶囊、无 legend/footnote、无自造标签或长说明；可操作行带 chevron；Face ID 状态 +「管理」。
2. **通知 D31 门控**：Notifications `Not asked && canRequest` 点行走 D31 门控 `pushPrompt.setEnabled(true)` / `push_set_enabled`（不裸调 `permission_request`）；仅推送能力缺失才回退 `platform.requestPermission("notifications")`；其余未允许/不可请求跳通知设置页。§2.17 强/弱提示保留（强 + 3 弱变体）。
3. **相册说明行**：只显示「使用系统照片选择器选择照片」+「无需授权」，无状态查询/无请求/无开关/无跳转/Limited；`getPermission("photos")` 保持 unsupported；P2/P3 不新增相册权限声明/请求。
4. **网络/Face ID**：iOS 网络按 CoreTelephony 真实状态显示、整行打开本应用设置页；Android 网络为只读说明行「无应用权限」（无动作/请求、不伪造状态）；Face ID 仅 iOS，只读状态 + 管理进 Lock & password，不弹认证框。
5. **无契约扩展**：确认无需 P0 契约改动（现有 `AppSettingsTarget` 三值够用）；不占 `packages/contracts` 写域。
6. **深链边界**：仅官方入口；iOS 通知（16+）通知设置页，其他只打开本应用设置页；Android 通知设置，其他应用详情页；禁用私有 URL、不承诺直达单权限开关。
7. **旧键与旧测试**：实现批移除旧通知页、legend/footnote/胶囊/context/hint 与旧无需授权状态键及应用级通知开关相关键与测试，避免死键或旧概念残留。
8. **D31 文案**：沿用现有 `pushPrompt.*` 双语文案；弱提示仅覆盖未询问 / 已拒绝系统权限，不恢复应用级提醒开关。
