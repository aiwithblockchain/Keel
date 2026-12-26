# 自动解密消息开关 + 延迟解密信封 · 设计定稿与交互规格

> 日期：2026-12-25｜定稿：2026-12-26（用户 7 项拍板，全部按推荐定稿；待 Vera 复核；未改代码、未进入实现）
> 实施前置：0.3.68 构建/安装收尾由主 PM 通知后再启动；阶段拆分、写入范围与评审/测试计划与总架构师协调。
> 依据：当前主树设计规范 `docs/design/ui.md`、`packages/ui/src/{ChatScreen,SettingsScreen,ChatsScreen,RequestsScreen,OutboxBubble}.tsx`、`packages/ui/src/{styles.css,i18n.ts,settingsSections.ts}`、`crates/keel-session/src/messaging/{messages,rows,requests,conversations}.rs`。
> 交互原型：[delayed-decrypt-hifi-20261225.html](delayed-decrypt-hifi-20261225.html)。
> 工具：`ui-ux-pro-max`（design-system + UX + color 检索，已读 `references/pro-rules.md` 并按其 Pre-Delivery Checklist 核对）。

## 0. 结论摘要

**采用「每消息 · 内存缓存 · 全局开关」的统一模型，并在内核边界做真正的延迟解密（2026-12-26 用户拍板，不采用纯 UI 遮罩冒充安全边界）。**

| 项 | 拍板结论（2026-12-26 用户定稿） |
|---|---|
| 默认值 | **开启**（保持现状，升级用户零感知） |
| 设置位置 | **设置 → 安全**，位于 `锁定与密码` 与 `消失消息` 之间的内联开关行；无确认/教程；读取失败 fail-closed |
| 关闭后的显示规则 | `内存有该条明文 → 明文；否则 → 统一加密信封`；不写数据库、不持久化“已展开” |
| 切换开关 | 每次切换都清空内存缓存：开启 → 全部明文；关闭 → 全部回退信封；之后点按逐条进入内存 |
| 内存清空边界 | 任何锁定（`app-locked` / `soft-locked`）、退出登录/会话失效、删除账号或擦除、杀进程/重载、删会话/拉黑/消息过期删除；**离开会话、切 Tab、短暂切后台不清空**，超时复用现有 Auto-lock；**不新增独立超时**；**LRU 上限 1,000 条** |
| 信封外观 | 收发同一视觉：中性底色 + 虚线边框 + 封口图标 + `加密消息 / 点按显示`；不显示媒体类型、内容摘要、发送者；时间/状态/重试仍在气泡外 |
| 长按菜单 | 未展开信封**不弹菜单**（无 Copy、不暴露内容）；点按/Enter/Space 展开后恢复现有 450ms 长按菜单（仍仅 Copy） |
| 真正延迟解密 | **已拍板**：内核 `message_list` 关闭时返回 `sealed` 元数据、不下发 `text` / `attachments` / 预览；新增单条 `message_reveal`（命令 66→67，`CONTRACT_VERSION` 由 15 递增）；内核收到帧仍校验并只落盘密文；开关开启路径保持现状；设置 `autoDecryptMessages` 本机保存、默认 `true` |
| 两个入口 | 正文与媒体 caption 同批延迟；**消息请求卡同批纳入**：关闭时请求卡引用显示紧凑信封、点按揭示，内核保留 `filtered` 判定（不下发 preview，过滤卡先显示过滤提示） |
| 模块边界 | 新增独立 `delayedDecrypt/` 模块（缓存、策略、信封组件、单个 Gate、生命周期、设置）；`ChatScreen` 只留一个决策入口，媒体/语音/Outbox/列表/菜单不散落分支 |
| 无新增持久化 | `messages` 表零改动、无明文列、无“已展开”标记；只持久化一个本机布尔设置 `autoDecryptMessages` |

**范围与诚实声明**：这是显示与前端内存暴露控制，不是新的密码学保护。它降低「未点开的消息进入前端内存 / 被旁人扫到」的风险；不防已解锁设备上的恶意进程、屏幕录制或截图，不承诺内存清零。内核收到帧时仍按现状校验并只落盘密文。文案不对用户宣称“不可破解 / 绝对安全”。

---

## 1. 总体方案评审

### 1.1 统一模型

```
显示模式 = autoDecrypt
            ? 明文（现有内核/UI 流程，完全不变）
            : 内存缓存有该条明文/已揭示记录
                ? 明文
                : 统一加密信封
```

- **开关开启**：与今天逐字节一致，历史与新消息自动明文；不读取也不写入延迟解密缓存。
- **开关关闭**：新收到/历史/自己此前发送的消息都先显示信封；点按某条才解密该条并把「够渲染该条气泡的内容」放进内存缓存。
- **缓存内容**：文本正文或 caption、内层 kind、附件元数据（mediaId/dimensions/duration 等，**不含媒体字节**）；媒体字节继续走现有下载/查看流程。这样离开会话再回来，已揭示的图片/语音仍能显示气泡并继续现有下载交互。
- **不持久化**：无 DB 列、无 LocalStorage/IndexedDB、无“已展开”标记；锁/退出/重启自然回归信封。
- **自己发送**：关闭状态下发送的消息在内存中 → 明文；发送落盘后通过 `clientId` 关联继续命中缓存；锁定/重启后回到信封。Outbox 未落盘的乐观气泡仍按现状显示明文（见 §5）。
- **模式切换**：任何一次开关切换都视为隐私模式重置，**清空内存缓存**——首次从开启切到关闭时全部消息立即回退信封；开启时全部明文。避免“内存缓存跨切换残留”的规则例外。

### 1.2 与原四方案对比

| 方案 | 行为 | 优点 | 问题 | 结论 |
|---|---|---|---|---|
| A 按消息永久记住 | 打开过的消息写入持久化标记 | 一次展开长期有效 | 持久化“哪些消息被打开”本身就是元数据泄露；需迁移/清理/过期同步；换机、删会话、备份都复杂；规则不再收敛 | 不采用 |
| B 按会话记住 | 打开某会话即整段明文，或持久化会话开关 | 操作次数少 | 粒度太粗：点开一条或进入会话就暴露全部历史和新消息；敏感消息无法单独保留；状态与列表耦合 | 不采用 |
| C 按解锁会话记住 | 解锁后整个会话期自动明文 | 简单 | 等于“解锁后不设防”，关闭开关失去意义；锁前整段暴露 | 不采用 |
| D 永不记住 | 每条只在当前屏幕展开，离开即回信封 | 暴露面最小 | 每次滚动返回/切 Tab 都重点，体验差；没有“内存有就继续显示”的安全便利平衡 | 不采用（可作可选更严模式，非本次） |
| **本方案 E** | **逐条点按 + 内存缓存 + 锁/重启清空 + 全局开关** | 粒度细、无持久化、规则一条、进入会话连续、锁后自动归零；与现有自动锁定天然对齐 | 解锁后台期间内存仍有明文；不防截图/设备被控；真正延迟需内核契约改动 | **推荐** |

**体验 / 安全盲点**：
1. 仅 UI 遮挡时明文已在前端内存——已定稿采用内核层延迟（§6）；纯 UI 视觉版仅作方案对比（§6.3），不向用户暗示“消息未解密”。
2. 后台切走但未触发 Auto-lock 时，明文缓存仍在 JS 内存；此时保险库本身也仍解锁，延迟缓存不增加也不减少密码学边界。应用切换器快照依赖现有隐私遮罩，须保持。
3. 消息请求卡 preview、会话摘要 `last_preview` 当前在内核中已解密下发；只遮聊天页会留旁路（§5/§6）。
4. 通知/推送已不含明文，无需改；但点击通知进入会话不应自动展开信封。
5. 读屏器会朗读已揭示内容（这是其职责）；信封标签必须不含正文/媒体类型，展开后才把真实内容放进 AX 树。
6. 截图、录屏、系统辅助功能、已解锁设备上的调试/恶意进程不在防护范围；不承诺内存 zeroize。

---

## 2. 内存缓存生命周期规则

**已拍板（2026-12-26）：按本表规则执行。**

**一句话规则：延迟模式下的明文只活在“当前未锁定的进程会话”里；锁、退出、重启、删除即消失；离开会话与切 Tab 不清。**

| 事件 | 是否清空 | 说明 |
|---|---|---|
| 开关切换到开启 | **清空全部** | 开启即全部明文，不保留缓存；之后切回关闭从“全部信封”开始 |
| 开关切换到关闭 | **清空全部** | 当前所有消息立即回退信封；点按逐条进入缓存 |
| Lock now / 自动锁定 / `app-locked` | **清空全部** | 与保险库锁定同一边界；不等待 WebView 重载 |
| `soft-locked` | **清空全部** | 只要界面进入锁屏就清，避免软锁期间残留 |
| 退出登录 / 会话失效 / 删除账号 / 本机擦除 | **清空全部** | 账号与存储边界 |
| 删除本机会话 / 拉黑某人 | **清空该会话** | 避免已删除/隐藏会话的明文留在内存 |
| 消息过期或被删除（`messages-expired` / 删除事件） | **清空对应条目** | 列表已不显示，缓存也同步淘汰 |
| 离开聊天页、返回 Chats、切换 Tab | **不清空** | 满足“下次进入会话：内存有明文 → 显示明文” |
| 短暂切后台、未触发自动锁定 | **不清空** | 复用现有 Auto-lock（15 分钟 / 1 小时 / 4 小时）；不新增独立计时器 |
| 杀进程 / WebView 重载 / 崩溃 | **自然清空** | 无任何持久化 |
| 超时 | **无独立 TTL** | 现有 Auto-lock 即超时边界，避免第二套容易误解的规则 |
| 异步揭示进行中遇到锁定/切换 | **丢弃返回** | 用 generation epoch 校验；锁/切换后返回的结果不得写入缓存或 DOM |
| 容量保护 | **LRU 上限 1,000 条** | 实现护栏，非用户设置；超出时最久未访问条目回到信封，与“内存有明文→明文，否则→信封”一致 |

**实际事件/命令对应（与现有 UI 事件/命令对齐）**

| 触发（现有事件/命令） | 缓存动作 |
|---|---|
| `app-locked` / `soft-locked` | `clearAll()`；先清缓存再更新锁屏 UI，避免闪明文 |
| `session-updated` `{loggedIn:false}` / 退出登录 / 会话失效 | `clearAll()` |
| 删除账号 / 本机擦除门禁 | `clearAll()`（在擦除前/时） |
| 杀进程 / WebView 重载 / 崩溃 | 自然清空（无持久化） |
| `messages-expired` `{messageIds}` | `clearMessages(messageIds)`（payload 仅 id，不含 address/peer） |
| `conversation_local_delete` 成功 | `clearPeer(address)` |
| `block_add`（UI `core.blockAdd`）成功，如会话菜单/举报回执 | `clearPeer(address)` |
| `relation-updated` / `request-updated` | 不主动清空已揭示会话；重拉后对已不在会话/请求列表中的 peer 清理对应预览缓存；阻塞/删除成功由命令回调即时 `clearPeer` |
| 开关切换（`settings_update` 成功） | `clearAll()` + 丢弃旧明文并重拉（§4） |

**实现要点（供后续落地）**
- 缓存按 `peer → messageId → RevealedBody` 分层，另有 `clientId → messageId` 别名映射（处理乐观消息落盘换 id）。这样 `clearPeer` 可直接清一个会话。
- 模块级单例 + 订阅通知；不能放在 `ChatScreen` 组件 state 里，否则离开会话即丢失。
- 不缓存媒体字节；只缓存揭示后的正文/caption/kind/附件元数据。媒体文件仍由现有下载缓存管理，锁定时按现状处理。
- 日志/证据/错误上报不得包含正文、caption 或缓存内容。
- 设置读取失败：**失败关闭**——按关闭（信封）处理并提示；写入失败：不假装已生效，保留原状态并显示失败文案；揭示失败：保留信封并给重试态，不输出明文或内部错误原文。

---

## 3. 加密信封组件与交互规格

### 3.1 组件解剖

```
[them 左对齐]                                      [me 右对齐]
┌─────────────────────────────────────┐            ┌─────────────────────────────────────┐
│ [封口信封图标]  加密消息               │            │ [封口信封图标]  加密消息               │
│                 点按显示               │            │                 点按显示               │
└─────────────────────────────────────┘            └─────────────────────────────────────┘
14:02                                              14:03  ✓✓ 已发送
```

- **收发统一视觉**：两侧都使用同一中性「封口」卡片（不沿用发出消息的 Signal 实底，避免看起来像已读明文）；方向只由左右对齐表达。时间、发送状态、重试按钮仍在气泡外，沿用现有 `.msg-meta` / `.msg-retry` 位置。
- **不显示**：媒体类型（图片/语音）、caption 摘要、消息长度、正文任何字符、发送者名字（聊天页头部已有身份）。外层信封虽可能暴露粗粒度 kind，但 UI 与 AX 标签不呈现。
- **不改变**：消息分组间距（`.grouped`）、未读分隔、已读/未读状态、发送状态图标、失败重试按钮。信封统一 16px 圆角，**不带左右尾巴**；展开后恢复现有气泡尾巴与配色。
- **尺寸**：沿用 `.msg-row` 最大宽度 `78%`；卡片 `width: fit-content; min-width: 196px; max-width: 100%; min-height: 58px; padding: 10px 14px 10px 12px; border-radius: 16px; gap: 10px`；图标底座 `32×32` 圆角 10。整张卡片是单一触控目标，远大于 44pt/48dp；Dynamic Type 下允许换行与增高，不固定高度。
- **图标**：内联 SVG（不使用 emoji/外部图标库）：信封轮廓 + 中央封口/钥匙孔徽记（小尺寸下比“信封+右下锁”更清晰，不会误读为对勾），1.7–1.8 描边，与现有图标风格一致。
- **视觉 token**（基于 `styles.css` 语义 token）：

| 元素 | 深色 | 浅色 | 对比度 |
|---|---|---|---|
| 卡片底 | `rgba(233,244,242,0.08)`（约 `#1d2431`） | `#EAF4F1` | — |
| 按下底 | `rgba(233,244,242,0.13)` | `#E0EEEA` | — |
| 虚线边框 | `rgba(94,234,212,0.34)` | `rgba(11,110,102,0.36)` | 装饰性；状态不只靠边框 |
| 标题 | `var(--text)` `#E9F4F2` 14px/600 | `#0B1220` | 13.85:1 / 16.68:1 |
| 提示 | `var(--text-muted)` 12.5px | `#52616B` | 5.62:1 / 5.70:1（均 ≥4.5:1） |
| 图标底/色 | `var(--accent-dim)` / `#5EEAD4` | `#E3F3F0` / `#0B6E66` | 9.35:1 / 5.34:1 |

- 虚线边框传达“占位/封口”，因为底色与标题足够清晰，不会显得像损坏；错误态改用 `--warn-ink`（浅色 `#8A5A0B`，深色 `#E8B86D`）图标与实线/虚线提示。
- 布局稳定性：按下只变背景/边框，不做缩放位移；展开不做高度动画（避免列表跳动）；新气泡只做 160ms 淡入 + 2px 上移（`prefers-reduced-motion: reduce` 时直接切换、无位移、无 spinner 旋转）。现有 switch 在 reduced-motion 下的禁用动画继续生效。

### 3.2 状态矩阵

| 状态 | 视觉 | 交互 / AX |
|---|---|---|
| **未展开（默认）** | 中性封口卡片；标题「加密消息」；提示「点按显示」 | 整卡是一个按钮：`role=button` 语义来自 `<button>`；`aria-label` 按方向给出“收到的/发出的加密消息。点按显示。”；**不加载媒体、不读正文到 AX** |
| **按下** | 背景变亮 120ms（无位移） | 立即反馈，不等待解密 |
| **解密中** | 保留标题，提示换「正在解密…」，小 spinner；`aria-busy=true`；禁止重复触发 | 若内核通常 <120ms，可在超过 120ms 才显示 spinner，避免闪烁；原型用短延时展示 |
| **揭示成功** | 原地替换为现有正常气泡（文字/图片/caption/语音照旧）；无额外徽标 | 焦点留在同一消息行；live region 播报「已显示消息。」；之后恢复现有 450ms 长按 Copy 菜单 |
| **可重试失败** | 警示图标；标题「无法显示这条消息」；提示「点按重试」；仍是按钮 | 点击重新调用 reveal；live region 播报错误；不显示底层错误码/密文 |
| **不可用** | 静态灰卡；文案「这条消息已不可用。」；无按钮语义 | 消息已过期/删除等终态；不可点击 |
| **未知版本** | 揭示后进入现有 system notice「此消息来自更新版本的 Keel…」 | 未揭示前仍是普通信封；不泄露类型 |
| **undecodable 占位** | 维持现有系统提示（内核已标记 `undecodable`，无需揭示） | 不属于可解密内容，不套信封 |
| **消息请求引用（紧凑）** | 请求卡内同款微型信封：图标 26px、标题 13px、提示 12px、最小高度 48px | 点按只揭示该条 preview；过滤卡先显示过滤提示与 Show，不绕过过滤直接显示明文 |

### 3.3 手势、长按与复制

**已拍板（2026-12-26）：未展开信封禁长按菜单、不提示媒体类型、不显示摘要；展开后恢复现有长按 Copy。**

- **展开**：点击/轻触整张信封，或键盘 Enter / Space。无嵌套可点击元素。
- **未展开长按 / 右键 / ContextMenu / Shift+F10**：不打开菜单、不弹“仅 Copy 但禁用”的空 Sheet；避免死路与误触。`aria-haspopup` 在信封态省略。
- **展开后**：完全恢复现有消息行为：450ms 长按、右键、Shift+F10 打开现有 Sheet，菜单仍只有 Copy（地址级举报保留在会话 `⋯` 与请求卡）。
- **Copy 语义**：未展开没有 Copy；展开后复制当前消息正文/caption，与今天一致。空媒体 caption 仍按现有逻辑禁用 Copy。
- **失败重试按钮**：发送失败的重试按钮仍在信封下方（不属于内容）；重试逻辑不受影响。
- **媒体**：未展开时不挂载图片/语音组件、不触发 `startDownload` / 播放；展开成功后挂载现有组件，完全沿用现有“下载/预览/播放”步骤。Outbox 内的本机预览不是已发消息，不受信封门控。

### 3.4 无障碍与多语言

- 信封按钮 accessible name 必须包含**方向**与**动作**，不含正文/媒体类型：
  - 进入：`Encrypted incoming message. Tap to show.` / `收到的加密消息。点按显示。`
  - 发出：`Encrypted outgoing message. Tap to show.` / `发出的加密消息。点按显示。`
  - 解密中：按钮 `aria-busy="true"` 且 `aria-label` 固定用 `chat.envelope.ariaBusy`（`Decrypting message` / `正在解密消息`）；视觉提示用 `chat.envelope.decrypting`（`Decrypting…` / `正在解密…`）。
- 视觉子节点（图标、标题、提示）在按钮提供 `aria-label` 时 `aria-hidden="true"`，避免重复朗读；时间/状态仍在按钮外由读屏按顺序读出。
- 揭示成功后焦点保持在该消息行（同一 DOM 容器或显式聚焦新气泡，`tabindex="-1"` 可聚焦），通过 `role="status" aria-live="polite"` 播报「已显示消息。」；错误同理播报错误提示。不要靠移动焦点来“报成功”，否则打乱阅读顺序。
- 触控：整卡 ≥44pt（实际 58px 高）；Android 可用 48dp 最小高度同值满足。Spacing 与相邻消息沿用现有列表节奏。
- 对比度：标题/提示均 ≥4.5:1；图标 ≥3:1；焦点环沿用现有 `outline: 2px solid var(--focus-ring); outline-offset: 2px`。
- Dynamic Type / 系统字号放大：图标与文字顶对齐（`align-items: flex-start` 于大字号或 normal 都安全），标题/提示可换行；不截断 hint；不设固定高度。
- 中英长度：英文提示 `Tap to show` / `Couldn’t show this message` 比中文长，卡片允许生长至 100% 容器；`min-width` 只作下限。
- 动效：`prefers-reduced-motion: reduce` 时无淡入/位移/spinner 旋转；切换直接呈现最终态。原型工具栏可切换 Reduced 验证。

---

## 4. 设置项设计

**已拍板（2026-12-26）：设置 → 安全；默认开启；无确认/教程；读取失败 fail-closed；本机保存 `autoDecryptMessages`。**

- **入口**：`设置 → 安全` 内联开关行。位置在 `锁定与密码` 之下、`消失消息` 之上，顺序：`锁定与密码 → 自动解密消息 → 消失消息 → 黑名单`。与现有安全组“锁 → 查看 → 过期 → 拉黑”的心智一致；不新增一级分组。
- **形式**：沿用现有 `role="switch"` 行（`SettingsScreen.tsx:2228` 的生物识别开关样式）：整行可点、右侧 44×26 switch，Knob 18；行高沿用 16px 上下 padding（约 58px）。说明文案放在该分组卡片下方的独立 `.settings-hint`，通过 `aria-describedby` 关联。行本身不加“新”徽标；原型里的高亮仅供评审定位。
- **默认值**：`开启`（true）。升级/老用户无变化；无迁移。
- **保存**：本机设置（不跨设备同步）；由内核 `Settings/SettingsPatch` 保存为 `autoDecryptMessages: boolean`（替换旧 `autoDecrypt`；旧 JSON key 忽略、不迁移，见 §6.2），延迟模式的内核列表也读取同一值，避免 UI 与内核状态分叉。无密码、无确认弹窗、无首次引导教程；说明文案常驻即可。
- **切换行为**：立即生效；两端都清空内存缓存。
  - 开启：全部消息立刻明文（回到现有行为）。
  - 关闭：所有消息立刻回退信封（包括本次会话里刚看到的）；再次点开才进入缓存。
  - 说明文案已写明“已打开的消息在 Keel 锁定或重启前保持可见”，与行为一致。
- **切换与已加载明文（Vera P2-1 口径）**：
  - 开 → 关：立即清空内存缓存；已加载的 `ChatScreen` 消息对象 / 媒体 caption 与 `RequestsScreen` preview 等明文数据必须丢弃，重新拉取 `message_list` / `request_list`（返回 `sealed` / 无 preview 行）；Gate 不得继续渲染旧对象里的明文。
  - 关 → 开：清空缓存并重新拉取 `message_list` / `request_list` 明文；重拉完成前不沿用旧 `sealed` 对象显示明文。
  - **已揭示内容只以内存缓存为唯一来源**，不在组件 state / 闭包 / DOM 中复制第二份明文；重渲染/刷新后仍从缓存读取。
  - `setting.ts` 为单点广播订阅源：保存成功或失败态恢复后广播 `autoDecryptMessages`；`ChatScreen`、`RequestsScreen`、Gate 订阅后统一执行清缓存 + 重拉；不各自轮询或复制状态。
  - 阶段 3 测试：关闭切换后组件 state/请求结果无旧明文、列表重拉为 `sealed`；开启切换重拉明文；揭示结果刷新后仍只从缓存读取。
- **失败处理**：
  - 读失败：按关闭展示（全部信封），hint 显示 `Couldn’t read this setting. Messages stay sealed for now.`；用户可点开关重试保存开启。失败关闭，避免把未知状态当明文；损坏/读取失败边界见 §6.2。
  - 写失败：不切换生效状态；显示内联错误 `Couldn’t save. Try again.`；开关保持原值。
- **无障碍**：按钮 `role="switch" aria-checked`，accessible name 为行标题，`aria-describedby` 指向说明；Space/Enter 切换；失败提示 `role="status"`。
- **不引入**：自动解密超时选择器、按会话例外、按消息持久化标记、可信设备白名单——全部与统一模型冲突。

---

## 5. 与其他页面 / 既有口径

| 页面 / 能力 | 现状 | 关闭开关后的口径 |
|---|---|---|
| Chats 会话列表 | 不渲染任何消息内容；未读显示固定 `New message`，手动未读显示 `Marked as unread`（`chats.ts:189`、`ChatsScreen.tsx:1911`） | **不变**。列表本来就没有明文预览 |
| 未读 / 已读 | 进入会话按现状标记已读；未读计数/徽标由内核维护 | **不变**。信封不改变未读计数、已读时机、`Marked as unread`；不新增“信封数”徽标 |
| 推送 / 通知 | 当前推送不含明文，只含通用或 `mid`；锁屏不可解密 | **不变**。点击通知只打开会话，不自动展开信封 |
| 消息请求 | 请求卡引用 `request.preview`（本地解密的最新入站文本），并用于本地垃圾过滤 `spamFilter.ts` | **已拍板同批纳入**：关闭时改为紧凑信封引用，点按揭示该 preview（复用同一 `message_reveal`，不新增第二条命令）；内核保留 `filtered` 判定，过滤卡仍先显示过滤提示，`Show` 后显示信封而非直接明文 |
| 会话摘要 `last_preview` | 内核 `conversation_summary` 会解密并下发（`conversations.rs:465`），当前 UI 未渲染 | 关闭时内核直接省略，避免明文无谓进入前端 |
| 图片 / 语音 / 媒体 caption | 独立媒体下载/解密/播放流程；caption 属于消息内文 | 关闭时整条消息先显示信封，**不提示媒体类型、不自动下载/播放**；揭示成功后挂载现有媒体气泡与 caption，完全沿用现有下载/播放/查看器逻辑 |
| Outbox 待发送 | 内存中的乐观气泡；锁/退出时已有 abort 流程 | **不套信封**：尚未落盘、在内存中，按现状显示。发送落盘后若关闭状态，通过 `clientId` 命中缓存保持明文；锁/重启后回信封 |
| 系统消息 | `undecodable` / `unknown` 系统提示 | **不变**。占位/不可解码无用户明文；未知内层类型在揭示后才显示现有升级提示 |
| 搜索 / 引用 / 回复 | 当前无消息搜索、引用/回复 | 无影响；以后若增加搜索，关闭状态下不得为搜索自动解密全文 |
| 举报 / 拉黑 | 地址级举报；会话 `⋯` 与请求卡入口；消息长按仅 Copy | **不变**。信封未展开时不提供 Copy/举报菜单；展开后仍仅 Copy；拉黑入口在头部/请求卡，不依赖消息明文 |
| 消失消息 / 过期 | 按既有配置清理本地消息 | 既有清理不变；缓存随过期/删除事件同步清理 |
| 后台 / 应用切换 | 现有后台隐私遮罩与自动锁定 | 复用现有遮罩与 Auto-lock；不新增后台即清；不承诺防系统截图/录屏 |
| 删除账号 / 退出登录 | 已有本地擦除 / session invalidated 流程 | 同步清空全部缓存；不写任何日志 |

---

## 6. 视觉遮罩 vs 真正延迟解密（实现边界）

### 6.1 当前事实（按 2026-12-25 工作树）

1. `message_list`（`crates/keel-session/src/messaging/messages.rs:656`）把每条 `StoredMessage` 交给 `message_content`（`:782`），内部 `open_row_inner`（`:824`）解密出文本/媒体附件元数据，并把 `text` / `attachments` 放进 `Message` DTO（`crates/keel-contracts/src/messaging.rs:432`）。UI 在 `ChatScreen.tsx:4018` 直接取 `message.text ?? ""` 渲染。
2. `conversation_summary` 在 `conversations.rs:465` 解密 `last_preview`；`request_list` 在 `requests.rs:43` 调用 `latest_inbound_text` 填充 `request.preview`。
3. 因此，**如果只在前端用 CSS/条件把气泡替换成信封，明文已经通过 IPC 进入 JS 内存，媒体也可能已开始下载**。这能改善“旁人扫一眼”的观感，但不满足“点开前明文不进前端内存”。且只要有其他入口读取 `message.text` / `preview`，就需要在各处打补丁。

### 6.2 已定稿：内核更新 + 单条 `message_reveal`（命令 66→67，契约递增）

**用户 2026-12-26 拍板按真正内核延迟解密实现（不采用 §6.3 视觉遮罩作为发布形态）。** 不改变落盘格式与现有加密/发送流程，只在 IPC 呈现层增加“延迟明文”模式：

- **设置持久化（已与总架构师对齐）**：现有契约/内核/`devCoreClient` 中的 `autoDecrypt: false`（UI 从未使用）直接替换为 `autoDecryptMessages: boolean`（默认 `true`；本机保存，不随账号同步）。旧 JSON key 忽略、不迁移；缺少新 key 的旧文件不属于读取失败，按默认 `true` 处理。内核列表读取同一设置，避免 UI 与内核状态分叉。Phase 1 同步改 `settings.rs` / 契约 / 检查脚本与测试。
- **设置损坏/读取失败 fail-closed（已与总架构师对齐，可测试口径）**：
  - 设置文件不存在（首次启动）→ 采用产品默认 `autoDecryptMessages: true`，正常写默认文件，不算读取失败。
  - **触发 `autoDecryptReadFailed` 的精确条件（任一项）**：读取文件失败（非 `NotFound`）；JSON 解析失败；DTO 形状非法（如顶层类型/字段类型不符）；**任一已存在字段值非法**（含 `autoDecryptMessages` 为 `null`/非布尔、`autoLockMinutes` 非法、`messageExpirySecs` 非法、`cacheCleanupInterval` 未知、`lastResult` 未知）。采用“任一字段非法即整文件 fail-closed”的严格口径，理由：不为损坏/部分可信的设置文件混用默认值，确保不会因其它字段异常而 fail-open；文件缺失新 key 不属于非法，按默认 `true`。
  - 触发后：`SettingsStore::open` 不阻塞启动，保留内核内部标记 `autoDecryptReadFailed` 并将有效 `autoDecryptMessages` 强制为 `false`（信封）；`autoDecryptReadFailed` 不作为 `Settings` 返回字段。**损坏文件不得被自动重写为默认 `true`**（保留原文件，确保重启后仍 fail-closed，不会 fail-open）。
  - 失败态 `settings_get` 返回现有错误码 `INTERNAL`（不新增错误码）；UI `settingsGet().catch` 统一置 `autoDecrypt=false`，设置页开关展示关闭 + `settings.autoDecrypt.readFailed` 提示。
  - 失败态 `message_list` / `request_list` 内部读该值一律按 `false` 处理（返回 `sealed`/无 `preview`），但命令本身不得失败；登录、会话、其他页面保持可用（已核对 `StoragePage`、`SettingsScreen` 的 `settingsGet` 均有 catch 兜底）。
  - 失败态 `settings_update`：仅当 patch 含 `autoDecryptMessages`（用户重试保存）允许写入，成功后清除 `autoDecryptReadFailed`、写有效文件、恢复并按用户选择生效；写入失败保持原状态并提示，不假装已生效。**同一 patch 同时含 `autoDecryptMessages` 与其他字段**：按用户重试保存处理，其他字段校验失败时整包拒绝 `INVALID_INPUT`（保持失败态与原文件），全部合法时一次写入并清除标记恢复。对不含 `autoDecryptMessages` 的其他字段 patch 一律拒绝（返回现有 `INTERNAL`），不得重写损坏文件或清除失败标记。
  - 既有测试更新：`corrupt_file_falls_back_to_defaults_and_is_rewritten` 改为 `corrupt_file_fails_closed_without_rewriting_and_recovers_on_explicit_save`；`persisted_invalid_expiry_normalizes_to_off_and_rewrites` 改为 `persisted_invalid_fields_fail_closed_and_file_is_not_rewritten`（非法过期时间等也走 fail-closed，不再归一化后重写）；新增 `wrong_typed_or_null_auto_decrypt_field_fails_closed`、`unreadable_settings_enters_fail_closed_without_rewriting`。`apply_patch` 对 `settings_update` 的非法值仍返回 `INVALID_INPUT` 且不改状态/文件。
- **`message_list`**：开关开启时行为与返回**完全不变**。关闭时：
  - 仍返回排序、分页、`id` / `address` / `direction` / `status` / `sentAt` / `localSeq` / `clientId` / `undecodable` 等元数据；`sealed` 行可不返回或仅返回粗粒度 `kind`（UI 与 AX 均不呈现）。
  - 新增 `sealed: true` 标记；**省略 `text`、`attachments`、caption 及任何内层元数据**；不返回正文/附件/预览，不触发媒体下载所需信息。
  - 不再解密 `last_preview`（省略），`conversation_summary` 不产生明文。
  - `undecodable` / 占位行**不标 `sealed`**，继续按现有系统提示返回，不作为信封。
- **新增单条 IPC 命令 `message_reveal`（命令账本 66 → 67）**：
  - 请求 `{ address, messageId }`；校验保险库已解锁、消息属于该 peer、未删除、未过期、非占位行，然后按关系校验可揭示范围（**不把 accepted 规则套到请求卡**）：
    - `accepted`：与 `message_list` 同规则（`inbound_readable = effective_relation == Accepted`，允许入站 + 出站行）。
    - `requested`（未接受的入站请求）：**仅允许 preview 对应的入站文本行**——`messageId` 必须等于该 peer 当前 `latest_inbound_text` 行（`id === previewMessageId`），只解密并返回该条文本；其余行（媒体/更早行/出站等）一律 `NOT_FOUND`，不泄露存在性。
    - `blocked` / 其他关系：按现有口径返回 `NOT_FOUND`，不泄露是否存在、不返回内容。
  - 响应 `{ id, kind, text?, attachments? }`（与 `Message` 正文子集一致）；`kind` 保留现有 `message_content` 行为，包含 `Text` / `Media` / `Unknown { innerKind }`（揭示后由 UI 显示现有版本升级系统提示）；不新增错误码（沿用 `VAULT_LOCKED` / `NOT_FOUND` / `INVALID_INPUT` 等）；不写数据库、不改已读/未读/状态/时间戳、不记日志；明文在序列化后按现有方式 zeroize。占位/`undecodable` 行不参与 reveal，继续走现有系统提示。
  - **错误码 → UI 状态映射**：

    | `message_reveal` 结果 | UI 处理 |
    |---|---|
    | `NOT_FOUND`（不存在/已删/已过期/非授权行/请求非 preview 行） | 不可用静态态「这条消息已不可用。」（无按钮语义）；若列表同步已移除则直接移除该行 |
    | `VAULT_LOCKED`（或锁定事件） | 丢弃响应，不显示错误；由锁定流程清缓存/锁屏 |
    | `INVALID_INPUT` | 不可用/不重试（静态态；不显示内部错误） |
    | 其他错误/超时/网络失败 | 可重试失败态「无法显示这条消息 / 点按重试」 |
    | epoch 过期/切换后返回 | 丢弃，不写缓存或 DOM |

  - 锁屏/会话失效时按现有错误返回；前端遇到锁定事件丢弃响应。
- **请求卡预览与揭示目标（已与总架构师对齐）**：`MessageRequest.id` 是服务端返回的**触发请求那条消息 id**，而现有 `preview` 来自 `latest_inbound_text(peer)`（最新入站文本），二者可能不是同一条。内核在 `MessageRequest` 补 `previewMessageId?: string`（对应 `preview` 使用的行；**有预览行时开启/关闭都返回**；无预览行时省略）。**开启时**返回旧 `preview`（保持现状）并附 `previewMessageId` / `filtered`；**关闭时**省略 `preview`、保留 `previewMessageId` 与 `filtered`；请求卡紧凑信封点按复用 `message_reveal { address: request.peer, messageId: previewMessageId }`（`requested` 关系按上述仅 preview 文本行规则校验）；无预览行时 `previewMessageId` / `preview` 均省略，维持现有无 `preview` 布局，不显示可点信封。过滤卡在 `Show` 前不显示明文。
- **`filtered` 单源（已与总架构师对齐）**：关闭时内核在内存中解密 preview 行以计算 `filtered`，但**不返回/不外发明文、不写日志**；`SPAM_FILTER_TABLE` 与匹配规则作为 contracts 共享规格（Rust 常量 + TS 常量由 `check-contracts.mjs` 对比表与共用测试向量，保证内核/UI 一致）；内核计算 `filtered`，UI 直接使用 `request.filtered`（开启时也返回，保持旧 `preview` 不变）；`spamFilter.ts` 仅保留为共享匹配实现/dev 测试工具，不再作为生产事实来源。
- **契约影响**：`Message` 增可选 `sealed`；`Settings` / `SettingsPatch` 以 `autoDecryptMessages` 替换旧 `autoDecrypt`（`Settings` 不返回 `autoDecryptReadFailed`）；`MessageRequest` 增 `previewMessageId?: string` 与 `filtered: boolean`（`previewMessageId` 有预览行即返回；`filtered` 开/关均返回；均由内核本地计算填充，不来自服务端线上字段）；命令账本 66 → 67（仅新增 `message_reveal` 一条）；`CONTRACT_VERSION` 由 15 递增（下一版 v16）；同步 `crates/keel-contracts`、`packages/contracts`、`docs/contract/ipc-matrix.md`、双壳 `core.rs`/`commands.rs`。**`messages` 表、envelope/local_blob、加密算法、WS 帧、发送重试、媒体上传/下载均不改。**
- **内核收到帧的边界**：收到入站帧时仍按现状校验并只落盘密文，不因关闭开关而跳过校验。
- **开关开启路径零回归**：开启时 `message_list` 走原代码分支，返回字段与今天一致；新命令只在关闭时由前端 Gate 调用；无会话/列表/媒体逻辑改动，符合“不破坏现有流程”。

### 6.3 视觉遮罩（未采用，保留作方案对比）

用户 2026-12-26 已拍板不采用纯 UI 视觉遮罩作为最终/发布形态；以下仅作对比留档：
- 只改 `ChatScreen` 渲染与内存缓存，不改契约；实现快、风险低。
- 缺点：明文已进前端内存；未挂载媒体组件可避免下载，但 `text`/`attachments` 已到 JS；请求卡/摘要等旁路仍需单独遮掩；`Copy` 等入口要逐一防漏。
- **不可向用户宣称“未点开就不解密”**；若采用，设置文案需改为“隐藏消息内容直到点开”之类，并在产品口径里降级安全承诺。

### 6.4 边界提醒

- 内核收到入站帧时仍需解密校验、提取元数据（如过期时间/资料）并只落盘外层信封；这不是违规“自动解密”。延迟边界是**明文不再下发前端/不进入渲染层**。
- 解锁前请用现有 `FLAG_SECURE`/隐私遮罩；延迟解密不替代系统级保护。
- 内存缓存是 JS 字符串，不能保证物理清零；不对外承诺抗取证。

---

## 7. 模块化实现边界（高内聚低耦合）

新增独立目录（例如 `packages/ui/src/delayedDecrypt/`），避免把条件散进 `ChatScreen`：

| 模块 | 职责 | 依赖 / 约束 |
|---|---|---|
| `plaintextCache.ts` | 进程内缓存：按 peer 分层、`clientId` 别名、`get/remember/clearAll/clearPeer/clearMessages`、generation epoch、LRU 上限；纯 TS，无 React/DOM/存储/日志 | 只存 `RevealedBody`（text/caption/kind/attachments 元数据）与已揭示标记；单元测试覆盖生命周期、别名、竞态丢弃、容量 |
| `visibility.ts` | 纯决策：`resolveMessageVisibility({autoDecrypt, sealed, cached, undecodable, system})` → `plain / envelope / system`；优先级：`system` / `undecodable` > `autoDecrypt` 开启 → 明文 > `cached` 命中 → 明文 > `sealed` 或关闭未缓存 → 信封 > 明文；生成信封展示所需最小字段（id、direction、time、status、clientId） | 不读 crypto/网络；表驱动测试枚举开关×缓存×sealed×类型 |
| `MessageEnvelope.tsx` + CSS | 统一信封组件（含请求卡紧凑变体）：图标、标题、提示、按下/解密中/错误/不可用；可访问性按钮、busy（`aria-busy` + `chat.envelope.ariaBusy`）、焦点保留、live 区域约定 | 只接收显示 props 与 `onReveal`；无内核调用；快照/键盘/读屏测试；样式只用语义 token |
| `MessageBodyGate.tsx` | `ChatScreen` 内唯一决策点：查设置与缓存，需要时渲染 `MessageEnvelope`，揭示时调用 reveal client 管理 busy/error；揭示后渲染 `children`（现有气泡 body 原样）；揭示结果只以缓存为唯一来源，不复制明文到组件 state | `ChatScreen` 只在现有 body 外层包一次 Gate；媒体/语音/caption 组件零改；切换 setting 时丢弃旧明文并订阅更新 |
| `revealClient.ts` | 封装 `core.messageReveal`：校验 epoch、防重复请求、错误归一化（按 §6.2 映射到不可用/可重试/丢弃）、不记录明文；可注入 fake core 测试 | 不改读/写回执、不写缓存；锁/切换后返回直接丢弃 |
| `setting.ts` | `autoDecryptMessages` 读取/保存、失败关闭/失败提示、切换时调用 `clearAll` 并单点广播；`ChatScreen`/`RequestsScreen`/Gate 订阅后丢弃旧明文并重拉 | 复用现有 `settingsGet/settingsUpdate` 模式；不新增全局变量散落 |
| `lifecycle.ts` | 在 `KeelApp` 既有事件处集中接线：`app-locked`、`soft-locked`、`session-updated`（登出/失效）、删除/擦除门禁、`conversation_local_delete`、`block_add`、`messages-expired`、`relation-updated`/`request-updated` → 按 §2 对应表执行 `clearAll/clearPeer/clearMessages` | 单一订阅点；`ChatScreen` 不订阅锁事件；锁事件先清缓存再更新 UI，避免闪明文 |
| `RequestsScreen` 紧凑信封接入 | 请求卡引用显示紧凑信封、点按调用 `message_reveal` 揭示（`requested` 仅 preview 文本行）；过滤卡按内核保留的 `filtered` 先显示过滤提示，`Show` 后仍为信封；开关切换丢弃已加载 preview 并重拉 | 不改变 Accept/Report/Reject/Block 等动作与布局；不绕过过滤直接显示明文；揭示结果不复制到组件 state |
| Kernel `messaging` | 关闭时跳过 `message_content` 解密，输出 `sealed` 元数据（占位/undecodable 不标 sealed）；新增单条 `message_reveal`（accepted 入站+出站；requested 仅当前 `latest_inbound_text` 行；blocked/其他 NOT_FOUND）；请求预览省略明文并由内核保留 `filtered` 判定（内存计算、不外发、不记日志） | 与现有 `message_list` 共享权限/关系/过期过滤；开启分支零变化；Rust 测试锁定“sealed 不含明文/附件”、requested 仅 preview 行、错误不泄露存在性 |

**`ChatScreen` 预期改动面只包括**：① body 外层套 `MessageBodyGate`；② 信封态下长按/右键/ContextMenu 不打开菜单、键盘 Enter/Space 触发揭示；③ `aria-haspopup`/`aria-expanded` 在信封态省略；④ Copy 仅在已揭示时可用；⑤ 揭示成功后的焦点/播报。**OutboxBubble、媒体查看器、语音播放、会话列表、通知、发送队列、请求卡动作（Accept/Report/Reject）、举报/拉黑、消失消息不改；`RequestsScreen` 仅接入紧凑信封 + 点按揭示与既有 `filtered` 判定，不绕过过滤。**

**测试策略（定向）**
- 前端单测：缓存生命周期 / epoch 竞态 / 别名迁移；可见性矩阵（`system`/`undecodable` > 开启明文 > 缓存命中 > `sealed`/关闭信封 > 明文）；信封组件键盘/读屏标签/busy（`aria-busy` + `ariaBusy`）/error；设置读失败失败关闭（`settingsGet().catch` 置关闭并显示 `readFailed`）、重试保存成功恢复并按用户选择生效、其他页面无阻塞、写失败不切换；开关切换开→关丢弃已加载明文并重拉 sealed/无 preview、关→开重拉明文、揭示结果只以缓存为唯一来源（组件 state 不残留第二份明文）；`message_reveal` 错误码→UI 状态映射（`NOT_FOUND` 不可用、`VAULT_LOCKED`/锁定丢弃、`INVALID_INPUT` 不可用、其他/超时重试、epoch 过期丢弃）；生命周期事件对应表（锁/登出/擦除/`messages-expired`/`conversation_local_delete`/`block_add`/`relation-updated`/`request-updated`）。
- 内核设置 fail-closed：文件不存在默认 `true`；损坏/非法字段文件不自动写 `true`、重启仍 fail-closed；失败态 `settings_get` 返回 `INTERNAL`、`message_list`/`request_list` 按 `false` 返回但不失败、登录/会话/其他页面可用；不含 `autoDecryptMessages` 的其他字段 patch 被拒且仍 fail-closed；含 `autoDecryptMessages` 的 patch（含与其他字段同时）成功后清除标记并可重读、写失败保持原状态；`corrupt_file_fails_closed_without_rewriting_and_recovers_on_explicit_save`、`persisted_invalid_fields_fail_closed_and_file_is_not_rewritten`、`wrong_typed_or_null_auto_decrypt_field_fails_closed`、`unreadable_settings_enters_fail_closed_without_rewriting`。
- 内核测试：关闭时 `message_list` 不含 `text/attachments/preview`、开启时输出与旧版本一致；`sealed` 占位/undecodable 不标；`message_reveal`：accepted 入站+出站行可揭示；requested 仅当前 `latest_inbound_text` 行可揭示，媒体/更早行/出站/非 preview 行一律 `NOT_FOUND` 不泄露存在性；blocked/其他 `NOT_FOUND`；锁屏/过期/删除/占位校验；揭示响应 `kind` 保留 `Unknown { innerKind }`；请求卡过滤在不下发 preview 时仍返回正确 `filtered`（内存计算、不外发、不记日志），揭示后恢复预览。
- 浏览器原型走查：点按展开、离开再进仍明文、锁定/重启全回信封、切换开关、请求卡（含过滤卡 `Show` 后仍为信封）、深浅色、中英、reduced-motion、键盘 Enter/Space、触控尺寸与对比度。

---

## 8. 双语文案表（2026-12-26 定稿）

**用户拍板 7：以下双语表定稿；实施按原值落入 `i18n.ts`，不再改文案。**

| Key / 位置 | English | 简体中文 |
|---|---|---|
| `settings.autoDecrypt.label` 设置行 | Auto-decrypt messages | 自动解密消息 |
| `settings.autoDecrypt.desc` 设置说明 | When off, messages stay sealed until you tap them. Opened messages stay visible until Keel locks or restarts. | 关闭后，消息会保持加密信封，点按后才显示。已打开的消息在 Keel 锁定或重启前保持可见。 |
| `settings.autoDecrypt.readFailed` | Couldn’t read this setting. Messages stay sealed for now. | 无法读取此设置。消息暂时保持加密信封。 |
| `settings.autoDecrypt.saveFailed` | Couldn’t save. Try again. | 保存失败，请重试。 |
| `chat.envelope.title` 信封标题 | Encrypted message | 加密消息 |
| `chat.envelope.hint` 信封提示 | Tap to show | 点按显示 |
| `chat.envelope.decrypting` 解密中 | Decrypting… | 正在解密… |
| `chat.envelope.errorTitle` 可重试失败 | Couldn’t show this message | 无法显示这条消息 |
| `chat.envelope.errorHint` 可重试失败提示 | Tap to try again | 点按重试 |
| `chat.envelope.unavailable` 不可用 | This message is no longer available. | 这条消息已不可用。 |
| `chat.envelope.ariaIncoming` | Encrypted incoming message. Tap to show. | 收到的加密消息。点按显示。 |
| `chat.envelope.ariaOutgoing` | Encrypted outgoing message. Tap to show. | 发出的加密消息。点按显示。 |
| `chat.envelope.ariaBusy` | Decrypting message | 正在解密消息 |
| `chat.envelope.shownLive` live region | Message shown. | 已显示消息。 |
| `chat.envelope.errorLive` live region | Couldn’t show this message. Tap to try again. | 无法显示这条消息，点按重试。 |
| `requests.envelope.aria` 请求卡紧凑信封 | Encrypted message preview. Tap to show. | 加密消息预览。点按显示。 |

文案口径：
- 设置项用用户提出的“自动解密消息”；信封上用更日常的「加密消息」，不堆叠“E2EE/密文/信封”术语；说明里的“加密信封”负责把视觉隐喻讲清。
- `chat.envelope.decrypting` 为视觉提示（`Decrypting…` / `正在解密…`）；`chat.envelope.ariaBusy` 为按钮可访问名（配合 `aria-busy="true"` + `aria-label`）；两者分工固定。
- 不写“谁也无法破解 / 绝对安全 / 已读才解密”等无法证成或与实现不符的表达。
- 英文使用应用现有的弯引号 `Couldn’t` 与省略号 `…`；中文用全角标点。

---

## 9. 用户拍板结论（2026-12-26，7 项全部按推荐定稿）

1. **安全边界**：按推荐做真正内核延迟解密——`sealed` 元数据 + 新增单条 `message_reveal`（命令 66→67，`CONTRACT_VERSION` 递增）；关闭时不返回正文/附件/预览，内核收到帧仍校验并只落盘密文；开启路径不变；设置 `autoDecryptMessages` 本机保存、默认 `true`。
2. **开关切换行为**：每次切换清空全部内存缓存；关闭即全部回信封。
3. **生命周期**：按推荐——锁定/退出/删号擦除/杀进程重载/删会话拉黑/消息过期清空；离开会话、切 Tab、短暂切后台（未触发 Auto-lock）保留；不新增独立超时；LRU 1,000。
4. **信封细节**：未展开信封禁长按菜单、不提示媒体类型、不显示摘要；展开后恢复长按 Copy。
5. **请求卡范围**：消息请求卡同批纳入延迟揭示（紧凑信封 + 点按揭示）；内核保留 `filtered` 判定。
6. **设置位置与默认**：设置 → 安全（`锁定与密码` 与 `消失消息` 之间）；默认开启；无确认/教程；读取失败 fail-closed。
7. **文案定稿**：双语按 §8 定稿。

**执行前置**：0.3.68 构建/安装收尾后，由主 PM 通知再启动主树代码写入与编译测试；先不 commit/push/bump/构建。

---

## 10. 原型走查指引

打开 [delayed-decrypt-hifi-20261225.html](delayed-decrypt-hifi-20261225.html)（独立文件，无外部依赖）：
- 初始为**关闭**状态（为展示信封；产品默认开启）；第 4 条为本会话刚发送的消息，显示明文，其余为信封；第 5 条是失败消息，重试按钮仍在信封外。
- 点按任意信封：看到按下/「正在解密…」→ 显示正文/媒体；再点手机左上角返回 Chats 再进入会话：已显示的仍明文；点「锁定 / 重启（清空内存）」：全部回到信封。
- 在设置手机切换「自动解密消息」：开启 → 全部明文；关闭 → 清空缓存且全部回信封。
- 切换顶部 Theme（深/浅）、Lang（中/EN）、Motion（Normal/Reduced）检查对比度、长文案与动效降级；也可用 URL 参数快速打开状态：`?theme=light&lang=en&motion=reduced`、`?auto=1`（直接开启）。
- 请求卡手机展示关闭状态下的紧凑信封与点按揭示；过滤提示口径见 §5/§6。

---

## 11. 实施阶段与评审计划（与总架构师对齐，待主 PM 放行；最终以总架构师报 PM 为准）

| 阶段 | 范围 | 评审 |
|---|---|---|
| 阶段 0 | 设计定稿（本文件 7 项拍板 + 契约细节 + §8 文案；含 `delayed-decrypt-hifi-20261225.html`） | Vera 评（本稿） |
| 阶段 1 | 契约 + 内核：`packages/contracts`、`crates/keel-contracts`、`crates/keel-session` settings+messaging；定向 Rust/契约测试 | david 评安全/契约 |
| 阶段 2 | 双端壳桥：iOS/Android `core.rs` / `commands` 分发 `message_reveal` 与版本透传 | Rhea 评 |
| 阶段 3 | 共享 UI：`delayedDecrypt/` 模块 + `SettingsScreen` + `ChatScreen` 单 Gate + `RequestsScreen` 紧凑信封 + `KeelApp` 生命周期接线 + i18n/styles/devCoreClient；拆 3A 模块/单测、3B 集成；全量 UI 套件 | Rhea 评 |
| 阶段 4 | 文档同步：`ipc-matrix`、`v3-draft`、product/tech requirements、`cache-cleanup-design`、`ui.md`/`prototype.md`；站点隐私文案待评估 | Vera 终审 |

阶段 1–3 的代码写入与编译测试待主 PM 通知 0.3.68 构建/安装收尾后启动；设计文档由本会话（Steven）负责更新并送 Vera。
