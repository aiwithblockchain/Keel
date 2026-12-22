# 权限申请流程调研报告（草案）

> 日期：2026-12-22 · 状态：**只读调研草案，仅存档，已被主 PM 最终定稿 Q12 覆盖，不再作为设计依据** · 牵头：总架构师
> 后续：主 PM 最终定稿（Q12，2026-12-22）已确认删除统一检查自定义权限列表页，按 `probe1 → notify（直接系统通知授权弹窗 D31）→ probe2 → networkGuide → done` 实现；本报告中的推荐方案与 IM 观察仅供存档参考。另平台事实澄清：iOS 在部分地区/版本首次联网可能出现系统「无线数据」提示（不是可请求的运行时权限 API），§1.1「无联网权限弹窗」应结合该上下文理解；技术实现以 `docs/design/permission-redesign-20261222.md`（Q12）为准。
> 触发：主 PM 紧急停令（用户指示「别着急改，去调研一下」）。Q11 技术稿（`e9a2daac…`）、Steven 的 UI/高保真 Q11 在途修改与 union 既有实现均**保留现状冻结**，待主 PM/用户确认后再决定设计或实现。
> 调研范围：iOS/Android 平台规范与系统限制；主流 IM 首次安装/注册后的权限申请时机与顺序；结合 Keel 当前设计的推荐方案、取舍与风险。
> 限制：本次环境 WebSearch/WebFetch 不可用，平台事实通过 curl 获取 Apple 文档 JSON 与 Android 官方文档镜像（`developer.android.google.cn`）核对；主流 IM 行为为公开资料/常见版本经验观察，**未在真机逐项复核**，正式定稿前建议只读实机走查一次。

## 0. 结论摘要

1. **平台不存在「统一权限列表可批量申请」的机制**：iOS 通知权限终身只弹一次系统框，拒后只能去设置；Android 13+ 通知为运行时权限，反复拒绝后不再弹框；相机/麦克风应在使用时请求；相册用系统照片选择器无需相册权限；网络在双端都没有可请求的通用运行时权限。因此「登录后展示自定义权限列表页让用户逐项点开」不符合平台习惯。
2. **网络检查与通知授权应解耦**：`GET /v1/health` 探针只能作为连通性诊断，不能当作权限申请步骤；`probe1 失败 → 弹通知授权 → probe2` 会把「通知授权」和「网络故障」错误绑定——网络正常时永远不会请求通知权限，网络异常时又用不相关的通知弹窗打断用户，且 iOS 一旦拒绝不可逆。推荐把健康检查放到同步失败/网络错误兜底，通知权限在进入主界面后的合适时机独立请求。
3. **推荐主流程（详见 §4）**：引导期零权限提示 → 登录/创建成功默认进入聊天列表并正常同步 → **通知权限在首个正常会话入口独立请求**（可加一次性轻说明后再弹系统框；不阻塞使用）→ **网络仅在实际请求失败时**展示中性重试/「开启网络访问」引导（探针可选，最多一次自动重试，避免两次 5s 超时叠加）→ **相机/麦克风首次使用时逐个弹系统框**；相册始终用系统照片选择器，不申请相册权限 → 设置中的「应用权限」保留为管理入口（通知/网络/麦克风/相机/Face ID），网络行无状态、仅跳 App 设置页并给路径提示，不读取/不探测。
4. 需要用户拍板的关键点：通知权限的精确时机（登录后直接系统框 / 轻说明后系统框 / 首次发消息前）以及是否保留「设置 → 应用权限」二态展示（建议保留并继续二态，作为管理页）。

## 1. 平台规范与系统限制

### 1.1 iOS

| 项目 | 平台事实 | 对 Keel 的含义 |
|---|---|---|
| 通知权限 | `UNUserNotificationCenter.requestAuthorization` **首次调用才弹系统框**并记录结果，后续调用不再弹；苹果明确建议在用户能理解用途的上下文中请求，而不是首次启动就自动弹；可选的 provisional 授权不弹框但通知只静默进通知中心，用户之后才选择保留/关闭 | 通知请求时机只能有一次机会；应在登录后、用户明白「收新消息提醒」价值时请求；拒绝后只能经设置页或 `openAppSettings("notifications")` 引导，禁止重复弹框/死循环 |
| 相机/麦克风 | `AVCaptureDevice.requestAccess(for:)` 首次请求时系统弹框并保存选择；也可由首次使用 capture 对象自动触发；之后只能去设置改；需 `NSCameraUsageDescription` / `NSMicrophoneUsageDescription` | 必须使用时逐个弹系统框（拍照、扫码、录音/语音消息、音视频通话）；拒绝后在功能入口说明并跳 App 设置 |
| 相册 | `PHPickerViewController`（PhotosUI）系统渲染，提供「without library access」选择，无需照片库授权 | 选图/选视频不申请相册权限、不占权限中心行 |
| 本地网络隐私 | TN3179：仅当访问**本地网络**（广播型接口上的局域网地址、Bonjour、组播等）才弹「本地网络」授权；公网 HTTP(S) 请求不属于本地网络 | `GET {baseUrl}/v1/health` 是公网请求，**不会触发也不会需要本地网络权限**；iOS 没有「联网权限」弹窗 |
| 蜂窝/无线数据 | 系统设置「蜂窝网络/无线数据」里可按 App 关闭蜂窝数据；无授权请求 API。`CTCellularData` 只提供受限状态（`notRestricted`/`restricted`/`restrictedStateUnknown`，异步通知变化），无法区分无信号/仅 Wi-Fi/用户关闭蜂窝，也不能弹窗请求 | 网络行只能跳 App 设置页 + 文案路径引导；不能用 `CTCellularData` 判定「已开启/未开启」；真正连通性只能靠请求/探针结果 |
| Face ID | 首次 `evaluatePolicy` 触发系统认证；权限中心保留「管理」跳锁与密码即可，不纳入首登流程 | 首登流程不请求 Face ID |

### 1.2 Android

| 项目 | 平台事实 | 对 Keel 的含义 |
|---|---|---|
| 通知权限 | Android 13（API 33）+ 引入 `POST_NOTIFICATIONS` 运行时权限；target 33+ 时 App 完全控制弹框时机；target ≤32 时系统会在首次创建通知渠道后的首个 Activity 启动时自动弹（且点一次 Don't allow 后不再弹）；新装 Android 13+ 默认关闭通知；用户可选允许/不允许/划走（划走状态不变） | Keel `targetSdk=36`、manifest 已声明 `POST_NOTIFICATIONS`，可自主决定弹框时机；应登录后在上下文请求，不要在首启/引导期自动弹；拒绝后不要循环弹框，永久拒绝跳通知设置 |
| 运行时权限拒绝语义 | Android 官方运行时权限准则：**在用户开始使用需要该权限的功能时请求**；说明理由后再请求；拒绝后优雅降级；同一权限点在整个安装生命周期内被用户点 Deny 超过一次（或勾选不再询问）后系统不再弹框（`USER_FIXED` 永久拒绝），需跳设置；Android 11+ 相机/麦克风有一次性的「仅本次」选项 | 相机/麦克风只在首次使用时请求；通知被拒两次后 `canRequest=false`，点击未开启走 `openAppSettings("notifications")`；每次使用前都要检查实际授权 |
| 相册 | 系统 Photo Picker 仅向 App 授予用户所选项目的访问权，不需要 `READ_MEDIA_IMAGES`/`READ_EXTERNAL_STORAGE` 运行时权限；Android 11+ 支持，Google Play services 回溯到旧版本，低版本有 `ACTION_OPEN_DOCUMENT` 兜底 | 继续使用系统照片选择器，不申请媒体/存储权限 |
| 网络 | `android.permission.INTERNET` 是 **normal（安装时自动授予）**权限，无运行时弹窗；`ConnectivityManager.getRestrictBackgroundStatus()` 只反映后台计量网络限制（Data Saver 及其白名单），不等于「本 App 的移动数据开关」 | 同样没有可请求的「网络权限」；无状态网络行仅跳 `ACTION_APPLICATION_DETAILS_SETTINGS` 应用详情页并给路径提示；连通性靠实际请求/探针 |
| 权限中心行 | 通知/麦克风/相机/Face ID（仅 iOS）按实际授权状态映射；网络行无状态 | 设置页保留管理入口；二态展示（已开启/未开启）仍适用 |

### 1.3 双端对照速览

| 能力 | iOS | Android |
|---|---|---|
| 通知 | 系统框仅首次弹出；拒绝后只能去设置；可选 provisional（静默） | 13+ 运行时权限，App 控制时机；两次拒绝/不再询问后只能去设置；12L 及以下更严格 |
| 相机/麦克风 | 首次使用时系统框，之后仅设置修改 | 首次使用时系统框；Android 11+ 支持「仅本次」；两次拒绝后只能去设置 |
| 相册 | PHPicker 无需照片库授权 | Photo Picker 仅授予所选项目，无需存储/媒体权限 |
| 公网/网络 | 无联网权限弹窗；本地网络弹窗不适用于公网；蜂窝数据仅系统设置可关，无请求 API，`CTCellularData` 不可靠判定 | `INTERNET` 安装时授予；无运行时网络权限；后台计量限制 API 不等价于按 App 移动数据开关 |
| 首登统一批量授权 | 不存在 | 不存在 |

## 2. 主流 IM 首次安装/注册后的权限时机与顺序（经验观察，需真机复核当前版本）

共同模式：**不会在登录后展示自定义「权限列表页」让用户逐项点**；通知权限通常在完成注册/登录、进入主界面的首轮路径中请求（部分先有说明页再弹系统框）；相机/麦克风/相册在真正使用时才请求；通讯录只在联系人发现/添加好友等场景请求（Keel 无通讯录权限）；网络没有系统授权弹窗。

| App | 注册/登录后通知权限 | 相机/麦克风 | 相册 | 其他 | 与 Keel 相关点 |
|---|---|---|---|---|---|
| Telegram | 进入主界面前后请求系统通知权限（Android 13+ 由 App 在登录流程里请求）；不提醒则用户可稍后在设置开启 | 拍照、录语音、视频通话首次使用时逐个弹系统框；拒绝后使用入口内引导去设置 | iOS 新版用系统选择器为主（无需整库授权）；旧路径可能请求照片权限 | 通讯录在同步/添加联系人时请求 | 首登只处理通知；相机/麦克风不前置 |
| WhatsApp | 完成号码验证/首次进入时请求通知权限（Android 13+ 运行时框）；拒绝后不反复弹，设置页有通知入口 | 拍照/语音/通话首次使用时请求；拒绝后功能内提示并跳设置 | 选图用系统选择器或受限访问，不在首登请求 | 通讯录在注册引导/首次使用时请求 | 通知靠近注册完成；不展示集中权限清单 |
| Signal | 注册完成后请求通知权限（通常是系统框）；拒绝后设置内可重新引导 | 首次拍照/语音/通话时请求；拒绝后功能内引导设置 | 使用系统照片选择器，首登不请求 | 通讯录仅在启用联系人发现/查找好友时请求 | 通知时机在注册后、相机/麦克风严格后置 |
| WeChat（微信） | 首次启动/登录后请求通知权限（iOS 系统框；Android 13+ 运行时框）；未授权不影响聊天浏览 | 首次扫码/拍照/语音/视频通话时逐个请求；拒绝后功能内引导设置 | 发图时使用系统选择/受限照片权限；不在首登请求 | 通讯录在添加朋友/匹配联系人时请求；定位等另有场景 | 首登只涉及通知；其余全部场景化 |

说明：各 App 版本与系统设置差异会导致弹框时机略有不同（尤其 Android 12L 及以下通知框由系统在创建渠道后自动弹出）。表中「通知在登录后不久请求」置信度较高；具体是否先展示 App 自己的说明页因版本而异。若用户要求严格定稿，可派操作员在干净设备上走查 4 款 App 的首次弹窗顺序（仅记录，不改设备状态）。

## 3. 方案对比

| 方案 | 描述 | 优点 | 问题/风险 | 结论 |
|---|---|---|---|---|
| A. Q11 现行设计：统一检查页（权限列表） | 登录后 probe1 失败→通知授权→probe2→失败→networkGuide→「权限设置」列表页（通知/网络/麦克风/相机等，Q11 前还有三行系统术语） | 集中、可解释、实现已近完成 | 自定义列表页与主流 IM/双端习惯不符；把多个权限集中前置，用户未理解用途即决策；iOS 通知拒绝不可逆；系统术语/行多问题即来自此页 | **不推荐保留统一检查列表页** |
| B. 主 PM 最新口述：probe1 成功→结束；失败→直接系统通知弹窗→probe2→失败→networkGuide→done | 去掉列表页，只保留探针与系统通知框 | 无自定义列表页，接近平台逐个系统弹窗；改动比 A 小 | ①通知授权被绑在**探针失败**分支：网络正常用户永远不会在首登被请求通知（对 IM 是核心能力缺失，可能一直收不到提醒）；②网络故障用户先看到一个与断网无关的通知授权框，拒绝后 iOS 不可再弹；③失败时两次探针各 5s 超时叠加，最坏 10s+ 才出 networkGuide；④probe2 对通知授权无因果作用 | **不建议原样采纳**；保留「去列表页」方向，解码通知与探针的耦合 |
| C. 推荐：解耦方案（见 §4） | 登录后直接进入主界面正常同步；通知权限独立在首个正常会话入口请求；网络仅在同步失败/连接错误时给重试与 networkGuide；相机/麦克风使用时逐个弹系统框；相册用系统选择器；设置权限中心作管理页 | 最贴合 Apple/Android 指南与主流 IM；通知拒绝风险最低；网络引导在真正需要时出现；实现可复用现有 `NetworkUnreachableDialog`/`networkGuide`/D31/权限中心，删除统一检查列表页即可 | 需要明确通知请求的确切时机与是否加轻说明；网络预检查从登录流程改为失败兜底（若产品希望首登即发现蜂窝被关，可保留一次静默健康检查，但不得阻断/不得捆绑通知授权） | **推荐** |

## 4. 推荐流程（C 方案）

### 4.1 首次安装/创建/导入

1. 引导期保持现状：零权限提示、零权限检查；创建或导入成功默认进入空聊天列表。
2. 进入后立即发起正常同步/拉取会话；不弹任何自定义权限列表页，不请求麦克风、相机、相册、Face ID。

### 4.2 通知权限（独立于网络探针）

时机建议（三选一，需用户确认）：
- **C1（最简，接近主流 IM/主 PM 最新口述）**：首次以有效身份进入聊天列表且联网正常时，直接触发系统通知授权框（D31 `pushSetEnabled(true)`；能力缺失回退 `platform.requestPermission("notifications")`）。不额外加说明页。
- **C2（推荐折中）**：进入聊天列表后展示一次轻量 App 说明（仅一次、可跳过、非阻塞；如「开启通知，及时收到新消息」+「开启通知」/「暂不」），用户点开启后才弹系统通知框；拒绝/暂不后不再自动弹，设置权限中心行可再次引导。
- **C3（更保守）**：首次发送消息或进入首个会话时再请求；降低拒绝率，但用户可能错过早期回复，对 IM 不够及时。

共同规则：
- 通知授权与 `GET /v1/health` 结果**无关**；联网正常/异常都不改变何时请求通知权限（若进入时已确认网络不可用，可先走网络引导，网络恢复后再走通知请求，避免两个系统/自定义层叠弹层）。
- 用户拒绝后不循环弹窗：iOS 只能 `openAppSettings("notifications")`；Android 若仍可请求可后续由用户主动点设置页或通知入口再请求，永久拒绝/不可请求直接跳通知设置。
- 不在引导期（创建/导入）请求；不重复请求；权限状态变化回前台重读。

### 4.3 网络连通性（诊断与故障引导，不是权限申请）

1. 不再把「登录后统一网络检查」作为独立权限步骤；由正常同步/接口请求结果自然触发。若产品仍希望首登即可感知蜂窝被关，可保留**一次**静默 `GET /v1/health`（现有未鉴权、无副作用探针）作为诊断：成功不提示；失败再按 4.3.2 处理。不要连续自动跑两次 5s 探针后才给引导。
2. 同步/探针失败时：优先展示现有中性断网/重连提示；需要明确引导时展示「开启网络访问」界面（`networkGuide`）：说明检查网络/蜂窝数据 +「前往设置」`openAppSettings("network")`（双端与 `"app"` 同落到 App 设置/应用详情页）+「重试」。
3. 「重试」此时再执行一次探针/同步，成功关闭引导回到正常流程，仍失败留在引导；返回前台可静默复检一次（仅当从设置返回且此前为引导态），避免无限轮询。
4. 设置 → 应用权限中的「网络」行保留为无状态管理入口：图标+「网络 / Network」+ 双端路径副文案 +「前往设置 / Open Settings」+ chevron；点击 `openAppSettings("app")`，单飞、失败行内可重试；不读 `getPermission("network")`/`cellularData`、不探测、返回不刷新本行。

### 4.4 相机、麦克风、相册、Face ID

- 相机/麦克风：仅在用户实际触发功能时（发图拍照、扫码、录音/语音消息、音视频通话等）检查权限，未决定则调用系统授权框；已拒绝/受限/不可请求时在功能入口给出明确说明并提供 `openAppSettings("app")` 跳转；不提前在首登请求。
- 相册：继续使用 iOS PHPicker / Android Photo Picker，不申请相册权限、不占权限中心行。
- Face ID：不进入首登流程；设置权限中心保留 Face ID 行（建议沿用二态 +「管理」→ 锁与密码，不弹认证框）。
- 设置 → 应用权限（管理页）：保留，通知/网络/麦克风/相机/Face ID；建议维持二态「已开启/未开启」（不显示未询问/已拒绝/受限等术语），点击未开启按内部真实状态决定系统请求或跳设置；此页是管理入口而非首登阻塞页。

## 5. 取舍与风险

- **iOS 通知只有一次机会**：首登直接自动弹框若用户尚未理解用途，拒绝后将永久失去弹窗机会且只能去设置。C2 轻说明能降低拒绝率，但增加一步操作；C1 最简且与部分 IM 一致。需用户选 C1/C2/C3。
- **Android 通知拒绝语义**：target 36 可自主控制；两次拒绝/不再询问后请求无效，必须靠 `canRequest`/`shouldShowRequestPermissionRationale` 判断并引导设置；不要假设弹窗一定出现。
- **网络只能引导不能授权**：双端均无公网运行时权限，iOS 蜂窝/Android 应用流量开关无法程序化读取或请求；探针失败只能提示检查网络并提供设置跳转，不能判断是用户关闭还是无信号/服务端故障。路径文案「设置 → 蜂窝网络 → Keel → 无线数据」等仍需真机核对系统项名称（沿用此前待核对项）。
- **探针超时体验**：现有探针 5s 超时；若保留自动检查，建议单次失败即给重试/引导或仅由用户重试触发第二次，避免 10s 空白等待。
- **删除统一检查列表页**会影响已落盘的 `PermissionSetup.tsx`/`permissionSetup.ts` 及其测试与 Steven 的 Q11 文档（后者在 20:48 已有在途修改，按停令未回退）；若用户选 C 方案，设计稿与技术稿需重新收敛后再派实现，先不开始任何改动。
- **安全/权限边界不变**：不新增权限、不绕过系统设置、不改壳/契约；现有 iOS `Info.plist` 相机/麦克风说明、Android `POST_NOTIFICATIONS`、D31 接口可复用；失败关闭与隐私口径不变。

## 6. 待用户/主 PM 确认

1. 选 C 方案（解耦、无统一权限列表页）还是保留 A/B 的某些元素？
2. 通知权限时机选 C1（登录后直接系统框）/ C2（一次轻说明后系统框，推荐）/ C3（首次发消息/进会话时）？
3. 网络检查是否保留首登一次静默 `GET /v1/health`（失败仅引导，不阻塞），还是完全由首次同步失败触发？
4. 设置 → 应用权限管理页是否保持现状（含二态全部行 + 网络无状态行 + Face ID 管理）？

## 7. 来源

- Apple, *Asking permission to use notifications* — https://developer.apple.com/documentation/usernotifications/asking-permission-to-use-notifications （首请求弹窗、后续不弹、上下文请求、provisional）
- Apple, *PHPickerViewController* — https://developer.apple.com/documentation/photosui/phpickerviewcontroller （without library access）
- Apple, *AVCaptureDevice.requestAccess(for:completionHandler:)* — https://developer.apple.com/documentation/avfoundation/avcapturedevice/requestaccess(for:completionhandler:) （首次系统框、保存选择、设置修改）
- Apple, *TN3179: Understanding local network privacy* — https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy （本地网络定义不含蜂窝/公网）
- Apple, *CTCellularData* / *CTCellularDataRestrictedState* — https://developer.apple.com/documentation/coretelephony/ctcellulardata 、https://developer.apple.com/documentation/coretelephony/ctcellulardatarestrictedstate （仅受限状态，无请求 API）
- Android, *Notification runtime permission* — https://developer.android.com/develop/ui/views/notifications/notification-permission （Android 13+ POST_NOTIFICATIONS、target 33+ 控制时机、新装默认关闭、拒绝/划走语义）
- Android, *Request runtime permissions* — https://developer.android.com/training/permissions/requesting （上下文请求、理由、拒绝两次不再弹、一次性权限）
- Android, *About the photo picker* — https://developer.android.com/training/data-storage/shared/photopicker （仅授予所选项目、版本/回溯）
- Android, *Permissions overview* — https://developer.android.com/guide/topics/permissions/overview （install-time / runtime 权限）
- Android, *Manifest.permission#INTERNET* — https://developer.android.com/reference/android/Manifest.permission#INTERNET （normal，安装时授予）
- Android, *ConnectivityManager#getRestrictBackgroundStatus()* — https://developer.android.com/reference/android/net/ConnectivityManager#getRestrictBackgroundStatus() （仅后台计量限制）
- 本地构建配置只读核对：`client/android/src-tauri/gen/android/app/build.gradle.kts`（targetSdk 36）、`AndroidManifest.xml`（POST_NOTIFICATIONS）、iOS `Info.plist`/`project.yml`（相机/麦克风 usage description）。

> 注：平台官方文档为本报告事实依据；主流 IM 行为为经验观察而非官方规范，具体版本差异以真机走查为准。本报告不构成设计或实现变更授权。
