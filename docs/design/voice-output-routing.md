# 语音消息播放输出通道与交互设计（2026-12-16）

状态：**已放行（主 PM 转达，2026-12-16）**——5 项自主决策全部按案通过（默认听筒、离开耳朵不自动外放；未播放点本地 `voicePlayed` 持久化 v1 必做；静音处理与提示；气泡内 32px 视觉/44×44 热区图标按钮；v1 妥协项按所定）。**排期（2026-12-16 更新）**：0.3.9 先只验法务文本，语音输出通道路由同步开工；iOS PM 负责共享 UI 增量 + iOS 壳，Android PM 负责 Android 壳，按 §12 接口对齐；Steven 线承担实现阶段设计验收（按 §6–§11 核对文案/按钮/未播放点/遮罩/状态行；实现状态定义见 §11.1）。原状态：产品设计由 Steven 线按「主流 App 调研 + UX 技能 + 自主决策」于 2026-12-16 收敛定稿；原型与设计文档先行。

参考：用户口径「参考微信设计」（微信语音默认听筒贴耳播放、扬声器模式切换、语音条点击播放、未播放红点、上滑取消等成熟交互）＋用户反馈「语音消息播放声音默认外放也是问题」。Keel 在此基础上按「默认私密、外放必须由用户明确选择、不替用户改系统音量/路由」收敛。

## 1. 结论摘要

1. **默认通道**：手机形态且有听筒、未连接有线/蓝牙/车载音频时，点按播放**默认走听筒**（不外放）；已连接外部音频设备时由系统路由到耳机/蓝牙/车载（不抢路由）；平板/iPad/桌面/Web 无听筒设备默认外放。
2. **扬声器切换按钮**：有听筒的手机在播放中，正在播放的语音气泡尾部显示**扬声器/听筒切换按钮**（44×44 触控热区、`aria-pressed`、图标随当前生效通道切换）；外部音频连接时隐藏按钮并显示「通过耳机/蓝牙播放」状态；无听筒设备不显示。
3. **单条语音的路由记忆**：每条语音开始播放时重置为默认「听筒」；用户对该条点过扬声器后，暂停再继续保持其选择；切换另一条语音、播完（ended）、播放失败、锁屏/进后台、来电打断后均恢复默认「听筒」，不跨消息记忆「外放」。
4. **距离感应**：
   - 手机、无外部音频、处于 `starting`/`playing` 时启用接近传感器（不限于生效通道为听筒：用户选了扬声器时也需感知贴耳）。
   - 贴近耳朵：听筒继续播放，系统**熄屏并屏蔽触摸**（防脸颊误触）；离开耳朵：点亮屏幕、恢复控件，**保持听筒，不自动切扬声器**（避免在公共场合放下手机就突然外放）。
   - 用户已明确选择扬声器时，贴耳会自动切到听筒并熄屏（保护听力/隐私）；离开耳朵后恢复到用户选择的扬声器。
   - 默认听筒状态下永不因距离感应自动进入扬声器；听筒是安全默认态。
5. **隐私场景**：
   - 锁屏、Keel 硬锁/软锁、切后台/回桌面：立即停止播放并释放音频焦点与路由，不后台续播、不出现锁屏媒体控件/通知栏播放器、不在锁屏展示语音内容；回到聊天不自动续播。
   - 来电、Siri/语音助手、其它 App 抢占音频焦点：暂停并保留进度，不自动恢复，用户点按继续时回到默认听筒。
   - 静音/勿扰/媒体音量 0：不因静音自动切扬声器、不替用户改系统音量；听筒/耳机为私密路由（iOS 静音开关不拦听筒，与原生电话一致）；外放尊重系统静音/媒体音量为 0，不进入假播放动画，能可靠检测到静音时给出轻提示「已静音，关闭静音后可外放」。
   - 蓝牙/有线耳机：系统路由优先，扬声器切换按钮隐藏并提示当前外部设备；播放中断开外部设备，手机回落默认听筒（不落外放），无听筒设备回落外放（Android 方案 A `supported=false` 一律回落 `speaker`，见 §4/§12）。
6. **未播放红点**：收到的语音条未播放时在气泡右上角显示 Signal 色 7px 小圆点（外加 2px navy 描边，外径约 11px；沿用 Keel 未读语义，不用危险红）；首次开始播放即清除；自己发送的语音不显示。**v1 采用本地持久化**（仅本地、不上传），重启后保持已播放状态。
7. **既有成熟交互保留**：点击语音条/播放键播放；录音按住录制、松手上滑取消、到限 1:00 自动发送、短于 1 秒取消；同一时间只播一条；加载/缓冲 spinner、播放进度条、结束 ↻、失败提示均保留，路由切换不打断播放进度、不重置动画。

## 2. 主流 App 调研与证据说明

### 2.1 方法与证据等级

- **UX 技能**：已调用本会话设计技能 `ui-ux-pro-max`。语音路由专项查询（`voice message playback audio route speaker earpiece proximity privacy`）在技能库返回 **0 条匹配**；按技能规则改用其通用 UX 规则与 `references/pro-rules.md`（触控目标、反馈、图标/无障碍、按压缩放、减少动效等）作为 UI 校验，不把 0 结果伪装为匹配结论。
- **公开资料检索限制**：本次环境 WebSearch 返回 403，搜索引擎/代码检索多次被限流或验证码拦截，未能取得闭源 App 的官方实现文档。闭源 App 行为按长期公开体验观察记录并标为「观察级」，不下代码级断言；可核验部分以 GitHub 公开源码逐文件阅读为准。
- **证据等级**：
  - **A（源码核验）**：Signal Android（`signalapp/Signal-Android` main）、Signal iOS（`signalapp/Signal-iOS` main）、Telegram Android（`DrKLO/Telegram` master）的实际源码。
  - **B（观察级）**：微信、WhatsApp、Instagram DM、iMessage、LINE 的公开使用体验；随版本/平台可能变化，未取得官方文档逐条核验。

### 2.2 对照矩阵

| App | 手机默认通道 | 扬声器切换 | 贴耳/距离感应 | 锁屏/后台/静音/耳机 | 未播放标记与持久化 | 证据 |
|---|---|---|---|---|---|---|
| **微信** | 听筒优先（默认听筒模式；设置中可改默认） | 有，可切扬声器（入口随版本，如语音菜单/播放中切换） | 贴耳听筒+熄屏；离开保持听筒，不自动外放 | 离聊天/锁屏即停；听筒不受静音开关拦；耳机由系统路由 | 未播放红点，播放后清除；跨重启保留 | **B** |
| **Telegram（Android）** | **外放默认**（`useFrontSpeaker=false` → `setSpeakerphoneOn(true)`） | 无独立扬声器按钮（以抬起贴耳手势为主） | 接近传感器+加速度计判定「举起贴耳」→ 切听筒（`setUseFrontSpeaker(true)` 且 `setSpeakerphoneOn(false)`）+ 接近熄屏锁；离开 → 回外放（`useFrontSpeaker=false; startAudioAgain(true)`） | 传感器/锁仅在聊天前台与语音播放中生效；耳机/通话/看图等场景禁止抬起听耳；其余静音/后台细节未逐项核验 | 有未读/`mediaUnread` 语义，播放后清除；具体跨端同步机制未逐行核验 | **A（路由/贴耳）/ B（其余）** |
| **Signal（iOS）** | **外放默认**：音频消息播放用 `.playback` | 系统输出路由为主 | 播放中监听接近传感器：`proximityState == true` → 切 `.playAndRecord` 并 `overrideOutputAudioPort(.none)`（听筒）；离开 → 回 `.playback`（外放） | 音频消息**支持后台播放**并在锁屏/控制中心显示 Now Playing；音频会话被打断/停用后释放；耳机走系统路由 | 以 viewed receipt 同步已播放状态（`sendViewedReceiptForCurrentWindowIndex`） | **A** |
| **Signal（Android）** | **外放默认**（音频属性非通话用途 → `STREAM_MUSIC`） | 无独立按钮；贴耳即切 | 播放且前台、且**未连接耳机**时注册 `TYPE_PROXIMITY`：贴近 → `STREAM_VOICE_CALL` + `PROXIMITY_SCREEN_OFF_WAKE_LOCK` 熄屏；离开 → `STREAM_MUSIC`（外放）；`onPause`/停止播放即注销传感器并释放锁；开头 500ms 忽略传感器变化；锁 30 分钟超时 | 离开前台（`onPause`/`onStop`）释放控制器/传感器/锁，不后台续播；耳机连接时跳过接近感应 | 同上（viewed receipt / 已查看状态） | **A** |
| **WhatsApp** | 听筒默认（私密优先） | 有，播放中可切扬声器 | 有贴耳/离开的听筒-外放联动（具体恢复策略随版本，未核验） | 离聊天/锁屏停播；耳机系统路由；静音行为随系统 | 未读标记播放后清除；跨设备由消息已读状态同步（观察级） | **B** |
| **Instagram DM** | 外放为主（媒体式播放） | 以系统音量/扬声器为主，无「听筒私密」强语义 | 未取得可靠贴耳切换证据 | 离聊天/后台停播（观察级） | 有未读/已读语义，非语音专属持久化细节未核验 | **B（低置信）** |
| **iMessage（Apple Messages）** | 外放为主；抬起贴耳走听筒（类似语音信箱/通话） | 无独立应用内切换；靠系统路由/贴耳 | 抬起贴耳听筒+熄屏（观察级） | 离聊天停播；锁屏/后台不续播（观察级） | 已播放状态随信息已读状态；跨设备 iCloud 同步（观察级） | **B（低置信）** |
| **LINE** | 听筒默认（私密优先） | 有扬声器切换 | 贴耳听筒/熄屏，离开保持为主（观察级） | 离聊天/锁屏停播；耳机系统路由 | 未播放标记播放后清除；跨重启保留（观察级） | **B** |

### 2.3 调研结论（对 Keel 有用的三条）

1. **主流分成两派**：微信/WhatsApp/LINE 等「默认听筒派」把私密作为默认；Telegram/Signal 的公开源码是「外放默认 + 贴耳切听筒 + 离开恢复外放派」。后者的体验成立前提是用户接受语音默认外放，而这正是本次用户明确指出的问题；并且「离开恢复外放」在公共场合存在突然外放风险。
2. **贴耳熄屏是共识**：Signal（iOS/Android）与 Telegram 都做了接近感应 + 熄屏/接近锁，防止脸颊误触；且两者在连接耳机时都跳过接近感应、交给系统路由。
3. **未播放标记应当持久**：Signal 通过 viewed receipt、微信/WhatsApp 通过未读状态让已播放状态跨会话/重启保留；「只在内存记一下、重启重现红点」不符合用户预期。

## 3. 决策与理由（原 §11 五项已自主拍板）

### 决策 1：默认听筒 + 离开耳朵不自动外放（保留）

- **决定**：手机无外设时默认听筒；贴耳熄屏且保持听筒；离开保持听筒，不自动切扬声器；仅当用户明确点过扬声器后，贴耳临时听筒、离开恢复扬声器。
- **理由**：
  - 用户明确反馈「默认外放是问题」并要求参考微信；微信/WhatsApp/LINE 的默认听筒符合公共场合隐私预期，Keel 主打的隐私定位也应把听筒作为安全默认态。
  - Signal/Telegram 的「离开恢复外放」建立在默认外放的前提上；Keel 若默认听筒又离开自动外放，用户放下手机就会突然公放，恰是本次要消除的隐私问题。
  - 用户主动选扬声器后的「贴耳临时听筒、离开恢复扬声器」与 Signal/Telegram 恢复用户先前选择的语义一致，不额外增加心智。
- **权衡**：与外放默认派相比，单手握持想外放需要多点一次按钮；用清晰扬声器图标与 `aria-pressed` 降低发现成本。

### 决策 2：未播放点本地持久化，v1 必做

- **决定**：收到的语音消息维护本地 `voicePlayed` 标记（本地消息记录字段或本地键值集合，按消息 id 记录），跨重启保留；仅本地、不上传、不新增协议/回执；会话删除/账号登出清理；多设备之间不同步（每台设备按自己的播放历史显示）。
- **理由**：调研显示 Signal 用 viewed receipt、微信等用未读状态持久化已播放状态；重启后未播放红点重现会让用户误以为没有听过。v1 不做服务端回执，避免新增隐私元数据与协议改动；本地持久化成本低，不应作为妥协项砍掉。
- **v1 妥协**：不做跨设备已播放同步；不做对端可见的「已听」回执；原型仍只在会话内存演示（不落存储）。

### 决策 3：静音策略（保留 + 明确 v1 检测边界）

- **决定**：听筒/耳机不因系统静音被拦（iOS 静音开关不拦听筒，与原生电话一致）；外放尊重系统静音/媒体音量 0，不替用户改音量、不自动切回听筒；能可靠检测到静音时提示 `Silent mode is on — turn off mute to listen.` 且不假装在播放。
- **理由**：静音是用户对「当前环境」的明确意图，不应被应用绕过；但也不能把静音当成私自切通道的理由。
- **v1 妥协**：iOS 公开 API 不能读取物理 Ring/Silent 开关，外放检测以输出音量/音频会话状态为准；检测不到时交由系统自然静音（仍播放进度，不强制拦截）；Android 以媒体流实际不可发声为准（`STREAM_MUSIC` 音量为 0 或 `isStreamMute`），不用铃声静音/普通 DND 误判。

### 决策 4：按钮形态保持气泡内图标按钮

- **决定**：44×44 触控热区 + 约 32px 视觉圆钮，图标显示当前生效通道（听筒/扬声器矢量图标），`aria-pressed` 表达是否扬声器，`aria-label`/`title` 说明将执行的动作（当前听筒→「通过扬声器播放」；当前扬声器→「通过听筒播放」）。
- **理由**：与微信等语音条内联切换的成熟形态一致；`ui-ux-pro-max` 的 `pro-rules` 与通用 UX 规则要求触控目标 ≥44pt、图标按钮必须有可访问名称与按下状态、图标用矢量不用 emoji、按下态不引发布局位移；390 宽度气泡内放文字按钮会挤压时长/波形，故 v1 用图标 + 无障碍文案。
- **v1 妥协**：不提供长按菜单里的「扬声器播放/听筒播放」重复入口；不提供全局「默认外放」设置（后续有需求再加）。

### 决策 5：排期与 v1 妥协清单

- **决定**：本设计作为双端实现口径定稿；0.3.7 出包冻结解除后分三块推进：① 共享 UI 增量（状态机、按钮、状态行、未播放点、本地持久化挂钩）；② iOS 壳侧 AVAudioSession / 接近感应 / 中断 / 释放；③ Android 壳侧按 2026-12-23 方案 A `supported=false`（AudioManager 不切路由/不启接近、`audibility` 监测与设备回调、音频焦点；旧 AudioManager/TYPE_PROXIMITY 口径已被 §12 覆盖）。
- **v1 明确可妥协**：
  1. 不做全局默认外放偏好设置（每条语音重置听筒）。
  2. 不做跨设备已播放同步与「已听」回执。
  3. 不做后台/锁屏续播与锁屏媒体控件（**有意偏离 Signal iOS 的音频消息后台播放**，换取 Keel 锁屏不泄露语音内容与锁屏交互面收敛）。
  4. 无接近传感器设备或传感器不可用时跳过自动贴耳，仅保留手动切换。
  5. iOS 静音检测按决策 3 尽力而为。
  6. 音频被打断后只保留进度、不自动恢复；不自动回复原扬声器选择。
- **v1 不可妥协**：默认听筒（外放必须用户点击）；播放中不因贴耳/离开自动进入外放；锁屏/后台立即停播并释放；路由切换不打断进度；未播放点首次播放即清除且本地持久化。

## 4. 路由模型与优先级

设备/环境输入：`formFactor`（`handset` 有听筒 / `tablet` 无听筒 / `desktop-web`）、`externalRoute`（无 / 有线耳机 / 蓝牙 / 车载）、`manualRoute`（用户对本条语音的选择：`default` / `speaker`，仅手机有意义）、`nearEar`（接近传感器）、`state`（idle/loading/buffering/playing/paused/ended/failed）、`audibility`（系统静音/媒体音量 0）。

优先级从高到低：

1. **未在前台 / 已锁屏 / 非播放态**：不持有音频会话、不占传感器；无路由。
2. **外部音频已连接**：`externalRoute` 生效；忽略扬声器/听筒切换；接近传感器关闭。
3. **无听筒设备（tablet / desktop / web）**：`speaker`；不显示切换按钮，不启用接近传感器。
4. **手机（handset）且无外部音频**：
   - `manualRoute = default` → 生效 `earpiece`（无论接近传感器状态）。
   - `manualRoute = speaker`：
     - `nearEar = true` → 临时生效 `earpiece` + 熄屏屏蔽；
     - `nearEar = false` → 生效 `speaker`。
   - 外部设备中途断开：`manualRoute` 重置 `default`；手机回落 `earpiece`。
5. 开始播放（idle/ended/failed → starting/playing）时 `manualRoute` 重置 `default`；暂停保留 `manualRoute` 与进度；继续播放沿用；结束/失败/后台/锁屏/来电打断后清除。

说明：原型与共享 UI 只描述状态与按钮；真正切通道由壳层执行（见 §12）。Web/桌面无接近传感器、无听筒，只走外放分支。**Android 方案 A（2026-12-23，Kian 口径）**：Android 壳固定 `supported=false`（无听筒/外放路由控制、无接近感应），共享 UI 按 speaker-only 处理——有外部音频时生效路由 `external`，否则 `speaker`（不出现 `earpiece`）；隐藏切换按钮、不启用接近、不调用 `setRoute`；外设断开回落 `speaker`。

## 5. 默认输出与设备矩阵

| 设备/外设 | 默认起点 | 扬声器切换按钮 | 距离感应 | 备注 |
|---|---|---|---|---|
| 手机，无外设 | 听筒 `earpiece` | 播放中出现 | 启用 | 外放必须由用户点按，单条有效 |
| 手机 + 有线耳机 | 系统耳机路由 | 隐藏；显示「通过耳机播放」 | 关闭 | 断开耳机→回落听筒（Android 方案 A 回落 `speaker`） |
| 手机 + 蓝牙/车载 | 系统蓝牙/车载路由 | 隐藏；显示「通过蓝牙播放」 | 关闭 | 断开→回落听筒（Android 方案 A 回落 `speaker`） |
| 平板/iPad，无外设 | 外放 `speaker` | 不显示（无听筒） | 关闭 | 不显示听筒选项 |
| 桌面/Web | 外放 `speaker` | 不显示 | 关闭 | 原型桌面预览同样不出现切换按钮 |
| 手机，静音开关/静音模式 | 听筒仍可播；外放受静音约束 | 播放中按手动作答，若被静音拦下给提示 | 播放中启用（同手机） | 不替用户改系统设置、不自动切外放 |

> **Android 方案 A（`supported=false`，2026-12-23）**：Android 所有设备按 speaker-only——默认外放 `speaker`（有外设时 `external`），不显示切换按钮、不启用接近；外设断开回落 `speaker`（不回落听筒）；有外设的 active 阶段显示外部路由状态行；`audibility` 事件驱动静音提示，不调用 `setRoute`。上表「手机」行与 iOS 有听筒设备口径不适用于 Android 方案 A。

## 6. 扬声器切换按钮

- **位置**：正在播放/缓冲的语音气泡行尾部（播放键 + 波形/进度 + 时长 + 切换按钮）；仅 `state ∈ {starting, playing}` 且设备为手机、无外部音频时显示。`idle/paused/ended/failed` 与下载/加载占位态不显示。
- **形态**：44×44 触控热区（视觉圆钮约 30–32px，沿用气泡内图标按钮气质）；图标表示**当前生效通道**：听筒态显示听筒图标（`aria-pressed=false`），扬声器态显示扬声器图标（`aria-pressed=true`）；`aria-label` 说明动作（当前听筒时「通过扬声器播放」，当前扬声器时「通过听筒播放」），`title` 同步。颜色：扬声器选中用 Signal，听筒用 muted；点击切换不暂停、不重置进度、不改变时间与波形。
- **状态反馈**：切换立即更新 `aria-pressed` 与图标；若壳层切换失败，保持原通道并把按钮还原，给一句轻提示 `Couldn’t switch audio output.` / `无法切换播放通道。`（不停止当前播放）。
- **记忆**：同 §1.3；暂停保留，继续沿用；其它情况重置为默认听筒。
- **外部设备**：不显示按钮，气泡下方状态行显示 `Playing through headphones` / `Playing through Bluetooth`（中：`通过耳机播放` / `通过蓝牙播放`）；外部设备变化时状态行实时更新。
- **`supported=false` 设备（含无听筒设备与 Android 方案 A 全部设备）**：不显示切换按钮与听筒状态行；但 active + 有外部音频（headphones/Bluetooth/car）时仍显示外部路由状态行（`通过耳机播放` / `通过蓝牙播放`），作为静音/路由的 UI 唯一反馈（Rhea 2026-12-23 评审确认保留；Android 方案 A 固定 `supported=false`，按钮仍隐藏、不启用接近、不调用 `setRoute`）。

## 7. 距离感应与熄屏

- **启用条件**：手机 + 无外部音频 + `state ∈ {starting, playing}`（无论生效通道是听筒还是扬声器：默认听筒用于贴耳熄屏；用户选了扬声器时也必须感知贴耳以自动切回听筒，见 §1 第 4 条）。
- **贴耳（near）**：切/保持听筒；壳层熄屏并屏蔽页面触摸（防止脸颊误触消息/滚动/按钮），音频与进度继续；系统保持音频焦点。原型以设备屏黑色遮罩「Near ear · screen off · Earpiece」示意。
- **离开（far）**：亮屏并恢复触摸；若用户此前 `manualRoute = speaker` 则恢复扬声器；若用户未选扬声器（默认听筒或手动切回听筒）则保持听筒，不自动外放。
- **手动选择与感应**：
  - 默认听筒播放时：near→听筒+遮屏；far→听筒+亮屏（不自动变扬声器）。
  - 用户在播放中点扬声器：`manualRoute = speaker`；若当前贴耳，生效听筒+遮屏并保留「用户希望外放」；离开耳朵恢复扬声器。
  - 用户在扬声器播放中点回听筒：`manualRoute = default`，立即生效听筒；之后 near/far 都不再自动回扬声器。
- **释放**：暂停、播完、失败、锁屏/进后台、切另一条语音、离开聊天页时立即关闭传感器监听并亮屏恢复；不残留熄屏遮罩。
- **去抖**：壳层上报 near/far 变化去抖（约 100–150ms），避免手移动瞬间反复切换；切换路由不重启音频、不重置进度。
- **无传感器/权限**：无接近传感器设备不启用；用户始终可用扬声器按钮手动切换。

## 8. 隐私与系统打断

| 场景 | 行为 | 不做什么 |
|---|---|---|
| 锁屏 / Keel 硬锁或软锁 / App 切后台或回桌面 | 立即停止播放、释放音频焦点与路由、关接近传感器；回到聊天时语音回到 `idle`（完整时长、▶、无进度残留），不自动续播；不显示锁屏媒体控件、通知栏播放器、Now Playing 元数据 | 不后台播放、不锁屏控制、不回前台自动续播 |
| 来电 / Siri / 其它 App 音频焦点 | 暂停，保留已播进度（气泡显示 ▶ 与已播时间/进度）；不自动恢复；用户再次点按按默认听筒重新应用路由 | 不抢音频焦点、不自动续播、不自动切外放 |
| 用户点暂停 | 立即暂停、释放音频会话/传感器，保留进度；再点继续沿用本条 `manualRoute`；不自动外放 | 不把暂停当结束、不清空进度 |
| 系统静音/勿扰/媒体音量 0 | 听筒/耳机：iOS 静音开关不拦听筒（同原生电话），继续播放；外放：尊重静音开关与媒体音量（为 0 不出声），不进入假播放动画，能可靠检测到时提示 `Silent mode is on — turn off mute to listen.` / `已静音，关闭静音后可外放。`；检测边界见决策 3；不自动切回听筒 | 不改系统音量、不无视静音强行外放、不把静音当切通道理由 |
| 蓝牙/有线耳机 | 系统路由优先；按钮隐藏并显示外部路由状态；断开时手机回落默认听筒，无听筒设备回落外放；若此前在扬声器也回落听筒；**Android 方案 A `supported=false` 一律回落 `speaker`（不出现听筒）** | 不覆盖系统路由、不把外设状态当听筒按钮 |
| 按住录音 | 开始录音前若在播语音：先停止播放并释放音频路由/传感器；录音期间不播放语音 | 不边录边播、不残留在播放态 |
| 另一条语音开始 | 先停止当前语音并重置其状态与路由；新语音从默认听筒开始；同一时间只播一条 | 不叠播、不继承上一条的外放选择 |
| 离开聊天页/会话卸载 | 停止播放、释放路由与传感器，不保留后台播放 | 不后台继续 |

## 9. 与现有播放动画、结束态的衔接

现有 `VoicePlayer` 状态：`idle`（▶ + 总时长）→ `starting`（spinner + Buffering…）→ `playing`（❚❚ + 进度条 + 已播/总时长）→ `ended`（↻ + 进度归零 + 总时长）→ `failed`（内联失败提示）。路由设计不改变这些动画与计时，只做增量：

| 状态 | 原表现（保留） | 新增路由表现 |
|---|---|---|
| 下载/加载（未拿到音频） | 占位/进度/加载文案，按钮禁用 | 不申请音频会话，不显示切换按钮；首次点按开始下载/播放即清除未播放点（见 §10）；若下载失败 Retry，点保持已清除 |
| 缓冲 `starting` | spinner + Buffering…；点按不重复触发（防连跳） | 同步准备默认听筒路由（手机）；显示切换按钮（可按当前选择切换）；按 `starting` 纳入接近熄屏，防提前贴耳 |
| 播放 `playing` | ❚❚ 按钮、波形/进度条推进、已播时间 | 显示切换按钮；外部设备时显示外部路由状态行；耳机/听筒/扬声器切换不打断进度；贴耳时熄屏遮罩 |
| 暂停（现表现为 `idle` 但保留已播进度与时间） | ▶ 图标、进度停在原位、时间显示已播 | 释放会话/传感器；切换按钮隐藏；继续播放沿用本条手动选择；不显示未播放点 |
| 结束 `ended` | ↻ 图标、进度归零、时间回总时长 | 立即释放路由/传感器/手动选择；切换按钮隐藏；再次点按从 0 开始且默认听筒；未播放点保持已清除 |
| 失败 `failed` | 内联「Couldn’t play this voice message.」；再次点按可重试（现有逻辑） | 释放路由/传感器、隐藏切换按钮；重试按默认听筒开始；若失败原因是路由切换失败则保持原通道提示不进入 failed（见 §6） |
| 切换另一条语音/锁屏/后台 | 现有单条播放约束 | 前一条立即停止并复位（进度归零或卸载）；不自动恢复；回前台为 idle |

- 缓冲/播放期间的播放键仍遵守「动画先行 + 防连跳」：点按立刻切 spinner/播放态并禁重复点击，路由准备在后台完成；路由失败不闪回假播放。
- 播放进度、波形与时间只由音频元素驱动；路由切换不得重置 `currentTime` 或触发 `ended`。

## 10. 未播放标记点（WeChat 参考）

- **范围**：收到的（`from = them`）语音消息，状态 ready 且本设备未播放过，显示气泡右上角 7px 圆点（Signal 色；外圈 2px `--navy` 描边保证在 me/them 气泡上都可辨；位置与原型 `.voice-unread` 一致：绝对定位 top 5px / right 6px；不用危险红，避免与连接/错误语义混淆）。
- **清除时机**：用户首次点按开始下载/播放（进入 loading 或 starting）即清除；暂停后再播保持已清除；播完/失败重试不重新出现。
- **不显示**：自己发送的语音（含 outbox）；系统行；加载失败且 unavailable 的语音（但首次点过已清除）；demo 里的 fail 消息不显示未播放点（只有 ready 的收到的语音显示）。
- **无障碍**：未播放点本身 `aria-hidden="true"`，不单独播报；未播放且 idle/ended 的播放键 `aria-label` 为 `Play, unplayed voice message` / `播放，未播放的语音消息`（与原型一致）；首次点按清除后恢复既有 `Play` / `播放`，playing→`Pause`/`暂停`、starting→`Buffering…`/`缓冲中…` 不变；气泡容器不另加重复的未播放 aria-label。
- **持久化（决策 2）**：正式实现以本地 `voicePlayed` 标记持久化（按消息 id，本地消息字段或本地 KV），仅本地、不上传、不新增回执；清理随会话删除/登出；不做跨设备同步。原型只在会话内存维护，用于演示显示/清除时机。

## 11. 文案清单（en / zh-Hans）

| key 语义 | en | zh-Hans |
|---|---|---|
| 切到扬声器（aria-label/title，当前听筒） | Play through speaker | 通过扬声器播放 |
| 切到听筒（当前扬声器） | Play through earpiece | 通过听筒播放 |
| 通过耳机播放 | Playing through headphones | 通过耳机播放 |
| 通过蓝牙播放 | Playing through Bluetooth | 通过蓝牙播放 |
| 静音外放提示 | Silent mode is on — turn off mute to listen. | 已静音，关闭静音后可外放。 |
| 路由切换失败 | Couldn’t switch audio output. | 无法切换播放通道。 |
| 未播放语音（播放键 aria-label，未播放且 idle/ended） | Play, unplayed voice message | 播放，未播放的语音消息 |
| 未播放点（独立元素） | aria-hidden，不单独播报 | aria-hidden，不单独播报 |
| 既有复用 | Play / Pause / Buffering… / Voice message / Loading voice… / Couldn’t play this voice message. | 播放 / 暂停 / 缓冲中… / 语音消息 / 正在加载语音… / 语音播放失败。 |

## 11.1 实现状态定义（开发直接照此落码，2026-12-16）

### 11.1.1 未播放点（`voice-unread`）

| 消息状态 | 显示未播放点 | 播放键 aria-label（idle/ended） | 说明 |
|---|---|---|---|
| 收到的 ready/sent，本地 `voicePlayed=false` | 是（7px + 2px navy 描边，top 5/right 6） | `Play, unplayed voice message` / `播放，未播放的语音消息` | 首次点按（进入下载/缓冲/播放）即把 `voicePlayed` 置 true 并持久化 |
| 收到的 ready/sent，本地 `voicePlayed=true`（含暂停、播完、重试） | 否 | 既有 `Play` / `播放` | 清除后失败/重试不恢复 |
| 收到的 loading/downloading | 否（点按即已清除） | `Loading voice…` 既有按钮文案 | 下载失败 Retry 后也不恢复点 |
| 收到的 failed/unavailable/expired | 否 | 既有不可用/Retry 文案 | 重试成功后不恢复点 |
| 自己发送的语音（sending/sent/failed/expired） | 否 | 既有 `Play`/`Pause`/`Buffering…` | 不显示未播放点 |
| 播放中 playing / 缓冲 starting / 暂停后 idle | 否 | `Pause` / `Buffering…` / `Play`（zh 对应） | `voicePlayed` 已为 true |

- 点元素本身 `aria-hidden="true"`；气泡容器不加未播放 `aria-label`，避免与播放键重复播报。
- 原型只演示会话内清除；正式实现清除时立即写本地 `voicePlayed=true`。

### 11.1.2 扬声器切换按钮（`voice-route`）

显示条件（全部满足）：`voiceDevice=handset`（有听筒）+ 无外部音频 + 消息状态 ready/sent + `VoicePlayer status ∈ {starting, playing}` + 当前 non-locked/foreground。不满足时隐藏（loading/downloading、paused/idle、ended、failed、external headphones/Bluetooth/car、tablet/desktop）。

| 状态 | 图标 | `aria-pressed` | `aria-label` / `title` | 点击行为 |
|---|---|---|---|---|
| 生效通道 = 听筒（默认听筒，或用户手动切回听筒，或 `manualRoute=speaker` 且贴耳临时听筒） | 听筒（`earpieceIcon`） | `false` | `Play through speaker` / `通过扬声器播放` | 切 `manualRoute=speaker`（贴耳时保持听筒+遮罩，离开恢复扬声器） |
| 生效通道 = 扬声器（`manualRoute=speaker` 且未贴耳） | 扬声器（`speakerIcon`） | `true` | `Play through earpiece` / `通过听筒播放` | 切回 `manualRoute=default`（听筒） |
| 切换失败（壳层回报 routeApplied=false） | 保持切换前图标 | 回到切换前值 | 保持切换前动作文案 | 显示 toast `Couldn’t switch audio output.` / `无法切换播放通道。`，不停止/不重置进度 |
| 外部音频（headphones/Bluetooth/car） | 不显示按钮 | — | 气泡状态行：`Playing through headphones` / `Playing through Bluetooth`（zh 对应） | — |
| 平板/桌面/无听筒 | 不显示 | — | — | — |

> **例外（Android 方案 A，2026-12-23）**：`supported=false`（Android 固定 speaker-only）且 active + 外部音频（wired/Bluetooth/car）时显示外部路由状态行（`通过耳机播放` / `通过蓝牙播放`），该状态行作为静音/路由的唯一 UI 反馈保留；切换按钮仍隐藏、不启用接近、不调用 `setRoute`。

- 视觉：32×32 圆钮（1px `--line-strong` 边、`--card` 底），`aria-pressed=true` 时 Signal 文字/边/`--signal-dim` 底；`::after` 外扩 6px 得 44×44 热区；矢量图标，非 emoji；切换不改变播放进度、波形与时间。
- 状态行优先级（最多一行，依次取最高）：`failed`（Voice unavailable）→ `loading`（Loading voice…）→ `sending`（Sending…）→ 外部耳机/蓝牙状态 → 静音且生效通道为扬声器提示 → 无。
- 贴耳遮罩（`.ear-shield`）覆盖全屏且 `pointer-events:none`，贴耳期间按钮不可点；离开后亮屏恢复。原型简化未单列 `starting`，正式实现按此表在 buffering 时也显示按钮。

### 11.1.3 静音提示（`silentMode` / 壳层 `audible=false`）

| 当前/目标通道 | 静音状态 | 行为与提示 |
|---|---|---|
| 听筒、耳机/外部音频 | 静音/媒体音量 0 | 照常播放，不显示静音提示、不改路由（iOS 静音开关不拦听筒）；耳机仍显示外部路由状态行 |
| 目标扬声器，用户点切换按钮时静音 | 壳层回报不可发声 | **阻止切换**：`manualRoute` 与按钮 `aria-pressed`/图标保持不变，继续原通道播放；toast `Silent mode is on — turn off mute to listen.` / `已静音，关闭静音后可外放。` |
| 扬声器正在播放期间静音被打开（媒体音量降到 0/流静音） | 壳层回报 `audible=false` | 不自动切回听筒；保留播放进度并按音频元素计时（不重置、不伪推进），气泡状态行显示静音提示；用户点回听筒后提示消失；静音关闭后提示自动消失 |
| 冷启动即目标扬声器（平板/桌面）且检测到静音 | 壳层回报不可发声 | 不进入 `playing`/进度推进（不显示假播放动画），保持 idle 并显示静音提示；静音解除后由用户点按开始播放，提示消失 |
| 静音检测不可靠（iOS 物理开关无法读取） | 壳层未上报 `audible=false` | 不拦截切换、不显示假提示；由系统静音自然约束；听筒不受影响 |

- 静音提示位置与状态行共用（气泡内 `.voice-status`），不是模态；不修改系统音量、不自动切换通道、不因静音改变 `manualRoute` 记忆规则。
- 状态行文案优先级见 §11.1.2；静音提示仅在生效通道为扬声器时显示；贴耳自动切到听筒期间不显示静音提示，离开恢复扬声器时若静音仍在则提示重现。

## 12. 壳层实现边界（供双端排期，不在本轮实现）

共享 UI 负责：路由状态机、默认听筒、按钮/状态行/未播放点/遮罩视觉、状态衔接；把 `setRoute(earpiece|speaker|external)`、`proximityEnable(bool)`、`releaseAudio()` 等意图经平台适配器交给壳层；壳层回报：formFactor 是否有听筒、外部路由类型与变化、接近 near/far、音频焦点中断开始/结束、静音/媒体音量状态、路由切换成功/失败。Web/桌面适配器恒为 speaker、不支持接近感应、切换按钮隐藏。

**iOS 壳侧（产品要求）**
- 使用 `AVAudioSession`：听筒播放用 `.playAndRecord` + `overrideOutputAudioPort(.none)`（不录制、不激活麦克风采集；沿用 Signal iOS 做法），外放用 `.playback`（系统自动路由到扬声器/耳机/蓝牙/AirPlay）；`options` 不启用蓝牙 HFP 抢占除非系统已在用；正确响应 route change / interruption / old device unavailable。
- 听筒/外放切换通过音频会话类别/输出端口覆盖，不重建 `<audio>`/不重置进度；路由切失败回报 UI。
- 接近感应：`UIDevice.current.isProximityMonitoringEnabled`，监听 `proximityStateDidChange` 回报 near/far，并在 near 时熄屏/遮罩；关闭时恢复 `isProximityMonitoringEnabled = false` 与亮度/遮罩。
- 锁屏/后台：停止音频、释放音频会话（`setActive(false, options:.notifyOthersOnDeactivation)`）、关闭接近感应；不配置后台音频能力、不注册 `MPNowPlayingInfoCenter`/远程控制命令。
- 静音开关与音量：听筒（`.playAndRecord`）不受 Ring/Silent 开关静音；外放若检测到静音/输出音量为 0，按 §8 尽力提示（公开 API 不能读物理静音开关，见决策 3）。

**Android 壳侧（产品要求 · 方案 A 2026-12-23 覆盖）**
- **方案 A 口径**：Android 固定 `supported=false`（无听筒/外放路由控制、无接近感应）；`voice_route_capabilities` 在 `supported=false` 时仍返回真实 `formFactor`（handset/tablet）、`hasEarpiece`、`hasProximity`、`external`（none/wired/bluetooth/car）、`audible`（当前 `STREAM_MUSIC` 可发声：音量 0 或流静音→false；读取失败→true），仅格式错误/传输失败回退 `unsupported_capabilities`（tablet/no earpiece/no proximity/none/audible true）。
- **路由**：共享 UI 按 speaker-only——有外部设备生效 `external`，否则 `speaker`（不出现 `earpiece`）；壳不强制听筒、不调用模式切换；`setRoute` 若仍被调用保持现有返回（OK|speaker|none 或 OK|external|kind），但共享 UI 不需要调用。
- **外设事件**：连接 `externalRoute{external:kind}` → `routeApplied{route:"external", external:kind}`；断开 `externalRoute{external:"none"}` → `routeApplied{route:"speaker", external:"none"}`（不再回报 earpiece）。
- **接近感应**：不启用（`supported=false`，共享 UI 隐藏切换按钮、不调用接近/`setRoute`）。
- **静音/可听性**：初始 `capabilities.audible` 为当前真实值；壳在前台期间持续监测 `STREAM_MUSIC` 音量/流静音变化并发送 `audibility{audible:true|false}`（不依赖 `setRoute`，后台停止），支持 `supported=false` 冷启动/播放中显示与清除静音提示。
- **音频焦点**：`AudioFocusRequest`（语音播放），失焦/来电暂停并保留进度，不自动恢复；锁屏/后台/离开会话释放焦点；不启用后台播放、不建 MediaSession/通知栏播放器。
- **录音前**由共享 UI 先发 `releaseAudio`，壳层切回录音焦点（录音路由另行既有机制）。
- *历史口径（已被方案 A 覆盖，2026-12-23）*：旧文「`MODE_IN_COMMUNICATION`、`setSpeakerphoneOn(false/true)`、`TYPE_PROXIMITY` 接近监听、外设断开回落听筒」仅作历史留档，不再要求。

**接口建议（具体命名由双端定）**：`platform.voiceRoute` capability + `setVoiceRoute({route})` + `subscribeVoiceRoute(events)`（near/far、external route、interruption、audible、routeApplied/failed）；所有调用失败关闭：壳层切路由失败必须回报失败而不是 UI 假装切换。

## 13. 验证矩阵（设计验收用）

- 手机无外设点按语音：听筒出声、外放无声；播放中只出现扬声器切换按钮；点按钮切外放，进度/动画/时间不跳变；再点切回听筒。
- 默认听筒贴耳：熄屏、触摸无效、音频继续；离开耳朵：亮屏、仍听筒、按钮显示听筒态；不自动外放。
- 用户点扬声器后贴耳：自动听筒+熄屏；离开恢复扬声器；点回听筒后离开不再自动外放。
- 播完显示 ↻、进度 0、总时长；重播从听筒开始；切另一条语音、暂停继续、失败重试各按 §9。
- 锁屏/Keel 锁/后台/回桌面立即停播，无锁屏媒体控件；回聊天不自动续播、无进度残留。
- 来电/其它音频打断暂停保留进度，不自动恢复；恢复后点按默认听筒。
- 连接/断开蓝牙或有线耳机：播放中路由跟随/回落听筒（iOS/有听筒口径）；Android 方案 A `supported=false` 外设断开回落 `speaker`（不出现听筒）；按钮隐藏且状态行更新。
- 系统静音/勿扰/媒体音量 0：听筒可播；外放被拦提示且不显示假播放（检测边界按决策 3）；不自动改系统音量、不切通道。
- 按住麦克风录音前停止正在播放的语音；录音中无播放。
- 未播放点：收到语音显示；首次点按清除；自己发送/失败不显示；本地持久化后重进/重启仍保持已播放（原型只演示会话内清除）。
- iPad/平板/桌面：默认外放，无切换按钮、无接近感应；原型桌面设备框架同样不显示切换按钮。
- Android 方案 A（`supported=false`）：隐藏切换按钮、不启用接近、不调用 `setRoute`；默认 `speaker`，有外设 `external` 并显示外部路由状态行，外设断开回落 `speaker`；`audibility=false` 时显示静音提示，恢复/可发声后自动清除（冷启动与播放中均生效）。
- 按钮无障碍：44×44 热区、`aria-pressed` 随通道变化、`aria-label` 为动作文案；矢量图标非 emoji；旋屏/窄宽不挤压布局。

## 14. 来源与核验记录（2026-12-16）

**源码核验（证据 A）**
- Signal Android（`signalapp/Signal-Android`, main）：
  - `app/src/main/java/org/thoughtcrime/securesms/components/voice/VoiceNoteProximityWakeLockManager.kt`：接近传感器仅在播放/前台/未接耳机时注册；near（`< 5f` 且非最大量程）→ `STREAM_VOICE_CALL` + `PROXIMITY_SCREEN_OFF_WAKE_LOCK`；far → `STREAM_MUSIC`；`onPause`/停止播放清理并释放锁；初始 500ms 忽略传感器；接近锁 30 分钟超时。
  - `app/src/main/java/org/thoughtcrime/securesms/components/voice/VoiceNotePlaybackService.java`：音频属性非 `USAGE_VOICE_COMMUNICATION` 时用 `STREAM_MUSIC`；切换/完成时 `sendViewedReceiptForCurrentWindowIndex()`。
  - `app/src/main/java/org/thoughtcrime/securesms/components/voice/VoiceNoteMediaController.kt`：`onStop` 释放控制器。
- Signal iOS（`signalapp/Signal-iOS`, main）：
  - `SignalUI/AV/AudioSession.swift`：音频消息播放无接近时 `.playback`，`device.proximityState == true` 时 `.playAndRecord` + `overrideOutputAudioPort(.none)`；`AudioActivity.supportsBackgroundPlayback` 对 `.audioMessagePlayback`/`.call` 为 true，并设置后台播放名称。
  - `SignalServiceKit/Util/ProximityMonitoringManager.swift`：`UIDevice.current.isProximityMonitoringEnabled` 管理接近监听。
- Telegram Android（`DrKLO/Telegram`, master）：
  - `TMessagesProj/src/main/java/org/telegram/messenger/MediaController.java`：`useFrontSpeaker` 默认 false；`setUseFrontSpeaker(true)` → `setSpeakerphoneOn(false)`（听筒），false → `setSpeakerphoneOn(true)`（外放）；抬起贴耳（加速度计+接近）时 `setUseFrontSpeaker(true)` + `startAudioAgain` + 接近 wake lock；离开（`!proximityTouched`）时 `useFrontSpeaker=false; startAudioAgain(true)` 回外放；音频焦点按 `STREAM_VOICE_CALL`/`STREAM_MUSIC` 请求；录音/通话/看图等禁用抬起听耳。

**观察级（证据 B，未获公开源码/官方文档逐条核验）**
- 微信、WhatsApp、Instagram DM、iMessage、LINE 的默认通道、切换入口、贴耳联动、锁屏/静音/耳机、未播放标记与持久化：基于长期公开使用体验整理；达到代码级验证需后续真机对照测试（列入双端实现前的竞品复核，不阻塞本轮设计定稿）。

**检索限制**
- 本次 WebSearch 返回 403，公共搜索/代码搜索多次被限流或验证码拦截；未取得闭源 App 官方帮助页的引用，故闭源 App 全部按观察级使用，不用作唯一决策依据；核心决策依据为公开源码 + 用户明确口径 + Keel 隐私定位 + 本地 UX 技能通用规则。
