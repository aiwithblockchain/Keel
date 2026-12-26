# Keel 操作原型与页面流转

> 状态：**原型进行中**（2026-12-20：原型文件已按用户指示删除，本文仅作历史留档）。首启、锁定/解锁与「解锁中」已在应用代码与原型中验收；CH-00 会话列表设计基线已确认（2026-12-08），其余页面继续迭代。本文只验证操作过程——页面流转、点击数、状态分支——不是高保真视觉稿，也不代表已实现。

> **2026-12-22 对话列表左滑操作（覆盖本文旧「行只点击进入、不做滑动/长按」条款）**：CH-00 会话行支持左滑四动作（置顶/取消置顶、未读/已读、折叠/取消折叠、删除）与长按/右键/Shift+F10 底部动作面板；左滑/全滑永不直接删除，删除必须点删除动作后在确认弹层确认（默认焦点取消）；Pending/Request expired 行不支持；分组为置顶组→普通组→底部已折叠组；折叠非拉黑，不提供关系级忽略；删除清本机消息/媒体/接收副本/草稿/outbox 与 pin/fold/marked_unread，保留 accepted 关系与联系人资料，不通知对方不删服务端，删除后本机不再显示该好友入口直到对方新消息或用其地址重新发起（仅降噪用折叠）；离线可执行本地动作。完整规格见 [chats-swipe-actions-ux-20261222.md](chats-swipe-actions-ux-20261222.md) 与 [chats-swipe-actions-hifi-20261222.html](chats-swipe-actions-hifi-20261222.html)。本文原型文件已删除，仅保留历史流转记录并同步交互口径。
>
> **2026-12-25 举报简化（覆盖本文旧三入口 / 消息级举报 / 证据与明文口径）**：举报仅保留地址级两处应用内入口——会话标题 `⋯` 菜单 `Report conversation`（CH-08）与消息请求卡 `Report`（CH-01，普通/过滤态）；消息长按菜单 CH-05 仅保留 `Copy`，不再有 `Report`、引文或 `Attach this message as evidence`；媒体查看器无举报动作。ReportSheet 目标行固定 `昵称 · 短地址` / 短地址，4 分类（`spam` / `harassment` / `csam` / `other`）选择即提交、`Also block this person` 保留，无证据/明文/消息目标/`INVALID_INPUT` 回退；新 `report.lede` / `report.receiptNote` / `report.errorInvalid` / `report.blockFailedNote`（不承诺本页重试）。服务端：不同举报人去重累计 3 人禁言 24h、禁言期内 5 人永久封禁，到期惰性清零 + 每日 cron；禁言/封禁对外统一通用限流，不新增 UI/文案，不预禁 composer；契约 v15（`{ peer, category }`）、开发阶段暂维持 `TERMS_VERSION=1`（2026-12-26 回退；发布前再统一升 2 并要求重新接受）、条款/隐私文案与生效日期 2026-12-25 已更新。完整规格见 [report-simplification-hifi-20261225.md](report-simplification-hifi-20261225.md) / [.html](report-simplification-hifi-20261225.html) 与 [report-simplification-copy-20261225.md](report-simplification-copy-20261225.md)；旧 `prototype/index.html` 已于 2026-12-20 删除，不重建。
>
> **2026-12-25 消息正文地址与链接（设计草案，新增；仅 Keel 完整地址与显式 http(s) 链接）**：消息正文与媒体 caption（收发双向）统一渲染行内 token：完整 `kl1…` 64 字符地址（`core.addressValidate` 异步校验，失败/缺命令/异常 fail-closed 纯文本；候选后紧跟 `[A-Za-z0-9_./:@?&=+~%\\-]` 或另一个 `.` 拒绝，单个 `.` 仅后接结束/空白/普通句末标点时允许）与显式 `http://`/`https://` 链接（`new URL()` 校验，拒绝空白/控制字符/无 host/userinfo，剔除尾部标点；候选在首个空白/控制字符/结束处终止，`<` `>` 反引号与 CJK/全角标点/全角引号中止候选，ASCII 单/双引号不作中间终止仅尾部剔除、内部保留并归一化；不识别裸域名/`www.`）。单击先弹底部确认面板：地址显示完整地址 + `Send message` / `Copy address` + `Cancel`（本人地址只给 Copy + 本人提示；本地只读源 `core.conversationList()` + `core.blockList({localOnly:true})`：当前/已有可见会话或本地拉黑命中直接打开既有会话，由既有 `blockedNotice` 处理；`hidden_at` 本地隐藏会话与入站 pending 无本地只读列表接口，按未知地址进 CH-03 预填并列为已知遗留/后续项；预填完整地址，用户自行 Continue 校验并 Send request，不自动 lookup/发送/加联系人；拉黑沿用 `newChat.blocked`/`blockedOwn`）；链接显示完整 host + 完整 URL（IDN punycode）+ `Open` / `Copy link` + `Cancel`，Open 只调用 `core.openExternal`，失败保留 Copy 兜底，禁止 `<a href>`/`window.open`/WebView 导航，不记日志/埋点。长按 450ms 仍只出 CH-05 Copy 菜单并保持 `pressSuppressed` 单击抑制；消息气泡仍不可选；不改内核/契约/壳/IPC/站点文案；手机号、邮箱、邀请/深链、其他链地址/哈希、验证码、日期时间本期不做。状态：Vera 复评 PASS；Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务）；全量共享 UI 测试 1684/1684 pass、typecheck 0、diff-check 0。完整规格见 [message-links-hifi-20261225.md](message-links-hifi-20261225.md) / [.html](message-links-hifi-20261225.html) 与 [message-links-copy-20261225.md](message-links-copy-20261225.md)。
>
> **2026-12-26 延迟解密同步（自动解密消息开关 + 延迟解密信封，契约 v16；覆盖旧“明文常显 / 不设开关”口径）**：设计以冻结稿 [delayed-decrypt-review-20261225.md](delayed-decrypt-review-20261225.md) / [.html](delayed-decrypt-hifi-20261225.html) 为准（sha256 `558dd0674f9f56ffd2a81c97e109e31c13acb2d7ce846e1e6e50e652c9a99668`）。Settings → Security 固定 4 行顺序 **Lock & password → Auto-decrypt messages → Disappearing messages → Blocked accounts**；`Auto-decrypt messages` 为整行 `role="switch"`，`Settings.autoDecryptMessages` 默认 `true`（旧 `autoDecrypt` 忽略），读取中/保存中禁用 + `aria-busy`，错误优先级 `saveFailed > readFailed`。关闭或设置读取失败时，CH-02 消息显示中性加密信封，点击/Enter/Space 经 `message_reveal` 逐条揭示；揭示明文仅存 JS 进程内存 LRU 1,000 条，锁屏/登出/删号/过期/本地删除/拉黑/开关切换清空，离开会话/切 tab/短暂后台保留。CH-01 请求卡按内核 `request.filtered` 折叠（Show 后仍是紧凑信封，不直接明文），`MessageRequest.previewMessageId` 非空时显示紧凑信封，点按揭示后展示 6 行截断引文并把焦点移到引文容器。信封态不渲染 `.msg` 气泡，无消息菜单/媒体/链接/复制泄漏。契约升 **v16**（`CONTRACT_VERSION=16`，命令 66→67 新增 `message_reveal`，事件 14 / 错误码 24 不变），条款版本开发阶段仍维持 `TERMS_VERSION=1`（2026-12-26 回退，发布前统一升 2）。完整流程见 §4.14，交互规格以 [ui.md](ui.md) §2.19 为准。
>
> **2026-12-24 拉黑/解除拉黑 v4 设计同步（覆盖本文旧 24 小时冷却与旧拉黑文案）**：取消全部 24 小时冷却/`cooldownUntil`/`unblockedHours`；拉黑即时生效、拉黑期间双向发送均被服务端拒绝（`403 blocked` / `BLOCKED`）；被拉黑方气泡只保留短「未送达 + 重试」，完整句 `chat.blockedSend`「你已经被拉黑，消息无法送达。」在 composer 上方 `role="alert"`（本机同时拉黑用 `chat.blockedSendOwn`）；新建会话步骤 2 点「发送请求」命中拉黑就地显示 `newChat.blocked` / `newChat.blockedOwn`，不跳转；拉黑方提示 `chat.blockedNotice`「你已拉黑对方。解除拉黑后可立即恢复发送。」+ 占位 `chat.blockedPlaceholder`「已拉黑 · 无法发送」，本人拉黑期间只显示本人出站内容、解除并确认后恢复完整双向历史；解除立即生效（已接受直接恢复、未接受可立即重新发起），Toast `blocked.unblocked`「已解除拉黑，立即生效。」；确认框 `blocked.blockConfirmSend`/`Undo` 与成功 Toast `blocked.blockedToast`「已拉黑。双方的消息都无法送达。」为双向即时句；`blocked.note` 在已拉黑账号列表底部单次展示（ready/empty 显示，loading/error 不显示）；拒绝确认 `requests.rejectBody` 改为拒绝即拉黑、解除后可立即重新发起请求；未决保护项在完整同步+DELETE 成功前保留在列表可重试、失败关闭。完整规格与画面以 [block-unblock-ui-brief-20261224.md](block-unblock-ui-brief-20261224.md)、[block-unblock-hifi-20261224.md](block-unblock-hifi-20261224.md) / [.html](block-unblock-hifi-20261224.html) 及 [ui.md](ui.md) 文首 2026-12-24 条为准。

> **2026-12-20 权限中心高保真与术语更新（2026-12-22 定稿覆盖）**：Settings 根页移除独立 `Notifications / 通知` 行与子页；`App permissions / 应用权限` 为唯一权限中心。**2026-12-22 最终口径**：删除相册行，新增无状态「网络 / Network」纯跳转行（位于新消息通知之后、录音与麦克风之前；右侧「前往设置 / Open Settings」+ chevron，点击 `openAppSettings("app")`）；所有权限行统一二态「已开启 / 未开启」（Face ID 二态 + 管理）；**统一检查无任何自定义权限列表页**（probe1 成功→系统通知权限弹窗(D31)→结束；失败→直接系统通知权限弹窗(D31)→probe2；成功→结束；仍失败→「开启网络访问」界面→结束；麦克风/相机/相册只在真正使用时弹系统授权）；统一检查流程在创建/导入成功首次进入空聊天列表后执行；详见 [`permission-redesign-ui-20261222.md`](permission-redesign-ui-20261222.md)、[`permission-redesign-20261222.md`](permission-redesign-20261222.md) 与 [`permissions-hifi-20261220.html`](permissions-hifi-20261220.html)。
>
> **2026-12-20 原型已按用户指示删除**：`prototype/`（旧 `prototype/index.html`、README、assets）已删除，避免与最新高保真混淆误用；本文保留为历史操作与流转记录，不再提供可交互原型文件。会员页 v4 设计以 [membership-hifi-20261220.md](membership-hifi-20261220.md)（v4，2026-12-21）、[membership-free-hifi-20261221.html](membership-free-hifi-20261221.html)、[membership-hifi-20261220.html](membership-hifi-20261220.html) 与 [ui.md](ui.md) §6.3 为准（实现交接 [membership-v4-handoff-20261221.md](membership-v4-handoff-20261221.md)）；权限中心以 [permissions-hifi-20261220.md](permissions-hifi-20261220.md) / [permissions-hifi-20261220.html](permissions-hifi-20261220.html) 与 `ui.md` §6.4 为准；其他界面以 [ui.md](ui.md) 为设计基线。
>
> **2026-12-16 整体 IA 改版（用户已确认高保真设计，主 PM review 通过，进入 0.3.10 实施，版本 bump 0.3.10；待 Nova 实现稿设计验收）**：原型与本文已更新为：移动端 2 个 tab（Chats / Settings）；New chat 作为 Chats 页头主操作并作为全屏子页（真实返回，返回/Android 系统返回均回 Chats）；Chats 空态给 `New chat`（主）与 `Share your address`（次，只跳账号页既有 Copy / Show QR）；New chat 页也提供 `Share your address` 跳账号页入口（不新增展示面、不放新 Show QR 弹层，返回保留草稿）；消息请求语义显性化（Address + First message + Send request + 等待说明）。**Settings 四组（Membership / General / Security / Help & legal）、会员行只显示 Free / Member until / Ends in N days（不显示价格，价格只在会员页）、Notifications 只展示系统权限状态不做假开关已按用户拍板写入。** 共享 UI 当前仍为 3-tab + 五组；高保真原型已获用户确认、主 PM review 通过并进入 0.3.10 实施（版本 bump 0.3.10），由 Nova 单写者在语音路由共享 UI 之后串行实现；实现完成后由 iOS/Android PM 发 Steven 做设计验收（按 ui.md §13.1 15 项清单与原型），验收三项：语音路由、各类条款、最新布局设计。
> **2026-12-17 Chats / New chat 方案确认（用户已确认，Vera 复核 PASS；设计文档已同步，实现已完成，待设计验收）**：Chats 行名称 **13px/600**（预览 12px、未读预览 `--ice`、头像 40px、时间 11px muted 右对齐）；`Pending` 徽标改 **Signal 青绿状态色**（非中性、非 Brass），`Request expired` 保持中性；请求条 / 错误卡 / 检查条统一 **Settings 卡片语言**（`--line` 描边、`--card` 底、radius 14/12；`Review ›` 为 `--ice`）；`.chats` gap 12，页头/内容 16px 同轨，分隔线通栏、首行无顶线。New chat 改为**两步向导（Step 1 Find address → Step 2 Send message）** + 顶部 2 步步骤条 + 字段 `Required` + CTA 下方 18px 动态提示槽 + Step 1 底部 `Share your address` 并行替代块（描边胶囊按钮，跳账号页 Copy/Show QR）；Step 2 收件人摘要仅短地址（`shortAddress` 既有口径）；原单页方案 B 不采纳。原型 `prototype/index.html` 已同步；`ui.md` §2.1 / §2.11 / §13.3 为准。
> **2026-12-17 Chat Quiet Dock 定稿（原型 `prototype/index.html` hash `bf354827…`；Vera 全聊天相关界面 P0/P1 清零，可进入实现评审）**：聊天页（消息气泡与分组/tail、composer、录音态 rec-panel）与二级/三级界面（Attach photo、Choose photos 多选 ≤9 / Preview、MediaViewer、Conversation 菜单、Disappearing messages、Message 菜单「Copy / Report」、ReportSheet / 回执、Contact / 备注、Block / Unblock、Blocked chat 演示态、系统权限弹窗演示）已按 Quiet Dock 视觉语言更新；完整规格与实现约定见 `ui.md` §2.15 与 §13.4。原型为**英文单语**高保真设计稿（`lang="en"`），zh-Hans 以共享文案表（`_meta/ui-redesign-20261215/steven-chat-copy-and-secondary-review.md` §1，不入库）及 Chat 实现批 `i18n.ts` 为准。实施分两阶段：阶段 1（`i18n.ts` / `ChatScreen.tsx` / `styles.css`）评审通过（Vera 2026-12-17），已提交 `828a492`；阶段 2（`ContactPage.tsx` / `ReportSheet.tsx` / `MediaViewer.tsx`，含 P1-2 / P1-5 / P2-B 与阶段 1 遗留两项 P2）实现已落码并按 Vera 首轮评审返修，Vera 复核通过（2026-12-17），已提交 `2897bc4`（`ae2f9d4`、`45f7834` 同批）；Contact 按裁定保留替换聊天页的整页结构（不改为原型底部 sheet）；本文档同步阶段 2 第一部分已完成并按 Vera 阶段 1 评审意见同步修正；C 类未决项（C-4 回执 / C-5 提示句 / C-6 消息复制 toast / C-7 备注与 Block toast / C-8 文档裁定 / C-9 Disappearing Quiet Dock 化 / C-12 备注输入 16px / C-14 录音到限 toast / C-19 Android 48dp 触控热区，及 Copy address 大小写统一）已落码并同步文档，Vera 复核通过（2026-12-17），已提交 `cff9722`。**2026-12-17 Disappearing messages 入口迁移（用户裁定）**：保持全局 `messageExpirySecs` 内核/契约不变，入口从 Conversation 菜单（CH-08）移到 Settings 根页 Security 组的 `Disappearing messages` 行并打开同名 Quiet Dock 面板（CH-13）；面板说明改为 `Applies to messages you send in all chats after you change this setting. Not per contact; already sent messages are not changed.`；发布风险仍 release gate 挂起。迁移时原型 hash `54804abc7c3e7e43f01a229330c66cbd61cb01fb6da2b2877da3596d58fe07e6`；2026-12-17 高保真收尾后当前 hash `216d268a95be6324110519fbd8e35a739c12046d3dc27a54d254277012e0a410`（`shasum -a 256`；C 类后为 `3f22a7cdbcb0cc325b183fab124748b0a2539a3d0e6ccb2a861013bd5d7c9e6f`）。
> **2026-12-17 高保真收尾 4 项（先改原型、后分配实现；Vera 只读评审后修订）**：原型当前 hash `216d268a95be6324110519fbd8e35a739c12046d3dc27a54d254277012e0a410`（`shasum -a 256`）。① 会员页（ST-06）自动续订订阅口径（**旧版描述，已被 2026-12-20 v3 取代**：最新价格为年度 `US$359.99` / 季度 `US$105.99`，FREE / PROCESSING / PLUS 与季度↔年度双向切换见文首 2026-12-20 条与 §4.6）；`CHECKING` 中性检查态（不显示 FREE、购买/恢复禁用）；购买确认弹层按平台显示自动续订订阅；Terms/Privacy 热区 44。② 文档页（ST-07/08）结构化长文：14px/1.7、限宽 68ch、`h3` 15/650、Licenses 组件/许可清单、移除原型占位。③ Message requests（CH-01）：三列等宽动作区，普通卡 `Accept / Report / Reject`（Report 在拒绝前），过滤卡 `Show / Report / Block`；过滤引文中性 `--muted`；引文 6 行截断；loading 176px 卡片骨架、error 卡片 + Retry + 错误编号、empty；离线动作禁用。④ 边缘态：离线统一全局连接横幅 `Can't connect. Pull to reconnect`（保留缓存列表与请求计数、写操作禁用、NETWORK Retry 走探测）；基础 `.primary` / `.secondary` min-height 44（Android 48）；skeleton / checking dot 支持 reduced-motion；Requests 子页底部安全区；Chats 刷新失败保留缓存列表 + 错误/连接提示（无缓存冷启失败才整卡错误）。原型控制台新增 Requests states（Ready / Empty / Loading / Error）与 Simulate: checking membership。**评审回填口径**：文档页正文/许可清单真源为 `i18n.ts` 与官网，原型 `docEntries` 仅版式样例（Licenses 12 项为样式占位，不替换现有 MIT 全文；真实依赖清单为发布前门禁）；会员页本批只收敛文案/结构（`canPurchase=false`，不接 StoreKit/Play Billing），当前档位记录在 `S.membership.plan`，当前档卡标 `Current plan`、同档 `Renew` / 异档 `Switch to`、Manage 弹层按已订阅档位；Settings 根页 checking 时账号卡 `CHECKING`、会员行 `Checking…`、不显示 FREE；Requests 离线仅写操作 Accept/Report/Reject/Block 禁用，`Show` 本地展开离线可用；Requests 在线错误文案 `Network error. Nothing was changed.`、离线 `Can't connect. Check your connection, then retry.`；引文 6 行截断不提供整段展开；离线横幅原型为近似，实现沿用现有全局 `.connection-banner` 规格（直撇）。
> **2026-12-17 NL-3 Disappearing 5 选项与 C-17 文件名展示（设计稿 rev4 `2743fea6…` + 契约 v9 `cc7cc95`）**：原型 `prototype/index.html` 更新为 `216d268a95be6324110519fbd8e35a739c12046d3dc27a54d254277012e0a410`（`shasum -a 256`）；Settings → Security → Disappearing messages 面板改为 5 项固定顺序 `Off` / `Next sign-in` / `1 day` / `3 days` / `7 days`，双说明（关闭不清理、1/3/7 天到期自动清理；下次登录每次冷启动/重登解锁清除本机消息内容与媒体、保留会话列表、不影响对方）；实现侧 `MESSAGE_EXPIRY_OPTIONS` 单源常量、`0` 为合法设置值不得真值判断、`86400` 显示 1 天；C-17 文件名在 `MediaViewer` 顶部显示 `MessageAttachment.filename`，无则回退 `Photo`。实现与评审状态见 `ui.md` 顶部 NL-3 blockquote 与 §13。
> 交互基线见 [交互设计](ui.md)，配色见 [品牌](brand.md)，产品需求见 [产品需求](../product/requirements.md)。
> 可交互文件：旧 `prototype/index.html` 已按用户指示删除（2026-12-20）；会员页 v4 可交互高保真见 [`membership-free-hifi-20261221.html`](membership-free-hifi-20261221.html)（状态 hero 专用）与 [`membership-hifi-20261220.html`](membership-hifi-20261220.html)（全量状态原型）；权限中心可交互高保真见 [`permissions-hifi-20261220.html`](permissions-hifi-20261220.html)。

## 1. 目的与范围

本文回答四个问题：

1. 用户从任意入口到完成关键任务，要经过哪些页面、几次点击。
2. 每个页面在空、加载、错误、离线、硬锁、软锁下分别是什么状态。
3. 哪些分支已经由产品确认，哪些仍待产品/法务/运营确认。
4. 原型暴露了哪些 IPC 命令缺口，供后续契约评审，不在本轮修改 contracts。

不在本文范围：视觉精修、动效、真实加密、网络请求、推送到达、真实商店计费、真实举报后台。

## 2. 页面清单

页面 ID 用于原型与 IPC 矩阵互相引用。首启、锁定/解锁与 CH-00 已出原型/设计基线（CH-00 于 2026-12-08 确认）；2026-12-17 Chat Quiet Dock 已更新 CH-02 与 CH-04–CH-14（消息菜单、举报/回执、Conversation 菜单、Disappearing、Attach/Choose/Preview、MediaViewer、Contact、权限演示）；其余页面状态见 §9。

| ID | 页面 | 目的 | 入口 | 出口 | 主要状态 |
|---|---|---|---|---|---|
| OB-01 | Terms & Create or import | 接受条款并选择创建或导入身份 | 首次启动；Restart demo | 勾选后 Create → OB-03；Import → OB-03b | 未勾选点卡弹同意框；链接可打开 |
| OB-03 | Mnemonic | 展示 12 词、允许复制并抄写确认 | OB-01 Create | 确认 3 个位置 → OB-04 | 不可跳过；可返回查看；Copy → 已复制 toast（非阻断） |
| OB-03b | Import | 输入/粘贴助记词 | OB-01 Import | 校验通过 → OB-04 | 词数/词表/校验和错误 |
| OB-04 | Password | 设置本地密码 | OB-03 / OB-03b | Continue → OB-05 | 少于 8 位、两次不一致 |
| OB-05 | Done | 地址 + 必填昵称 | OB-04 | Start → CH-00（Back → OB-04） | 昵称 1–24 字符、有效前 Start 不可用；头像不问；不显示二维码与语言/生物识别提示 |
| CH-00 | Chats | 已接受会话列表 + 消息请求入口；页头 Lock now + New chat 主操作 | 首启完成；底部 Chats tab；解锁后回到原页 | 会话 → CH-02；请求入口 → CH-01；页头 New chat / 空态 New chat → CH-03；空态 Share your address → ST-01 | ready / empty / loading / checking / error / offline；未读、发送方 Pending、请求待处理；空态含 Share your address |
| CH-01 | Message requests | 处理陌生请求；自动解密关闭/读取失败时引文为紧凑加密信封，点按揭示（2026-12-26） | CH-00 请求入口 | Accept → CH-02；Report → CH-04；Reject → 拉黑；紧凑信封点按 → 揭示引文 | 空 / 列表 / 过滤折叠 / 紧凑信封（idle/busy/error/unavailable）/ 已揭示 / 提交中 / 加载 / 错误 / 离线（动作禁用）；Reject 确认初始焦点 Cancel，成功显示 Toast `Rejected and blocked` |
| CH-02 | Chat | 一对一对话（Chat Quiet Dock）；正文与媒体 caption 中完整地址/显式 http(s) 链接为行内 token，单击开确认面板（§4.13）；自动解密关闭/读取失败时消息为延迟解密信封（§4.14） | CH-00 / CH-01 / CH-03 / CH-12 / CH-03 地址预填 | 返回 CH-00；`⋯` → CH-08（含 Report conversation）；长按消息 → CH-05（仅 Copy；信封态不弹）；行内地址/链接单击 → 确认面板（Send message / Copy address 或 Open / Copy link）；信封点按/Enter/Space → 揭示；附件 → CH-09 / CH-09a / CH-10；图片 → CH-11 | 正常 / 请求待接受 / 已拉黑（Blocked chat）/ 离线 / 未送达 / 会员限制 / 延迟解密信封（idle/busy/error/unavailable）/ 媒体发送中（`Sending N%` + Cancel）、失败重试 / 语音录音与取消态、加载、播放中/暂停/失败 / 权限拒绝与恢复 / 地址校验中或失败（纯文本） |
| CH-02a | Unknown message row | 入站未知内层类型时提示升级（行内状态，非独立页面）；揭示响应为未知内层类型时同样显示既有系统提示（2026-12-26） | CH-02 消息列表 | 无独立出口 | 未知内层类型（S6.5）；不可点、不可复制、不计未读；`undecodable` 走既有系统提示、不套信封 |
| CH-03 | New chat | 两步向导：Step 1 Find address（地址 + 并排 Paste / Scan QR + Continue + 分享替代块）→ Step 2 Send message（短地址收件人摘要 + Change + First message + Send request）；作为 Chats 全屏子页；可由消息内地址确认面板 `Send message` 预填完整地址进入（停在 Step 1，不自动 lookup/send） | CH-00 页头 New chat 主操作；CH-00 空态 New chat；CH-02 地址确认面板 `Send message` | 返回 → 上一级（Step 2 → Step 1；Step 1 → CH-00）；Continue → Step 2；Send request → CH-02（请求待接受）；Share your address → ST-01 | 空 / 校验中 / 地址校验错误 / 空地址 / 空消息 / 首条消息超限 / 发送中 / 预填地址（一次性）；隐藏底部 tab |
| CH-04 | Report sheet | Quiet Dock 底部面板：目标行固定 `昵称 · 短地址`（无昵称仅短地址）、`report.lede` 说明、分类 2×2 选择即提交、`Also block this person`；无证据勾选/消息引文/明文 | CH-01、CH-08 | 选择分类 → 同层替换 CH-07；关闭（非提交中）→ 原页 | 提交中（`Sending report…`，分类、Also block、Close 禁用，Escape/系统返回不关闭）/ 限流（`RATE_LIMITED` 提示 + `m:ss` 倒计时，期间禁用分类/Also block、不显示重试提示）/ 失败（`--danger` `role="alert"`，`report.errorInvalid` 为新短句，可重选分类重试） |
| CH-05 | Message menu | 消息级操作（Quiet Dock 底部面板，标题 `Message`） | 长按 / 右键 / 键盘消息（仅明文态；延迟解密信封态不触发，2026-12-26） | Copy → 关闭并复制；关闭 → CH-02 | 仅 `Copy`（空文本/媒体禁用）；**无 Report、无 Reply**（2026-12-25 举报简化移除消息级举报）；信封态无菜单 |
| CH-06 | Block confirm | 确认拉黑（标题 `Block this person?`，四句后果，`Block` / `Cancel`，默认焦点 Cancel） | CH-08 会话菜单 | Block → 拉黑并回 CH-00；Cancel → CH-02 | 确认 / 取消 / 提交中 `Blocking…` / 失败就地 `role="alert"` |
| CH-07 | Report receipt | 顶栏 `Report received` + ghost `Close`；卡片两行 `dock-row`：`Report ID` / `Received at`（标签左、值右）+ `report.receiptNote` 说明 + 主按钮 `Done`（C-4 实现与原型对齐，同层替换 Report 面板） | CH-04 提交成功 | `Done` / Close → 原页（Chat 内举报同时 Also block 成功或举报期间 peer 已拉黑时，关闭回执退出当前会话页（返回 Chats 列表或请求页）） | 成功；同时拉黑失败显示 `--danger` `role="status"` 提示（仅陈述失败，无本页重试控件）但保留回执 |
| CH-08 | Conversation menu | 会话级 Quiet Dock 菜单：身份卡（头像 + 昵称 + 短地址）、`View contact`、`Copy address`、`Report conversation`、`Block` / 已拉黑态 `Unblock`（2026-12-17 入口迁移后**不含** `Disappearing messages`） | CH-02 顶部 ⋯ | View contact → CH-12；Copy address → toast `Address copied.`；Report → CH-04；Block → CH-06；Unblock → toast 后留在/返回；关闭 → CH-02 | 正常 / 已拉黑（显示 Unblock）/ 操作失败 |
| CH-09 | Attach photo sheet | Quiet Dock 底部面板：`Photo library`（副标题 `JPEG, PNG or WebP`；系统照片选择器直接打开，无相册权限/不弹系统权限）与 `Take a photo`（副标题 `Camera`，使用中检查相机权限）；隐私与 10 MB / ≤9 / 7 天说明 | CH-02 ＋ | 相册（已允许）→ CH-09a；拍照（已允许）→ CH-10；权限流程 → CH-14；关闭 → CH-02 | 正常 / 权限拒绝或受限副标题 / 会员禁用态（虚线边 + Brass 点） |
| CH-09a | Choose photos | 多选图片（最多 9 张）；不合法文件（>10 MB / 非 JPEG·PNG·WebP）与超 9 张就地 `role="alert"` 报错、不选中 | CH-09 Photo library（系统照片选择器，无相册权限） | 选 1 张 → `Preview photo` → CH-10；选 2–9 张 → `Add N photos to send` 直接入队并回 CH-02（toast `N photos added to send queue`）；关闭 → CH-02 | 多选选中（✓ + `aria-pressed`）/ 不合法或超 9 提示 / 空选择禁用 |
| CH-10 | Preview | 单图 Quiet Dock 预览（宽预览 + 名称/大小行 + `Send photo` + `Cancel` + 同一隐私说明） | CH-09a 单选 / CH-09 拍照 | `Send photo` → CH-02 图片气泡发送中；Cancel / 关闭 → CH-02 | 预览 / 无选中草稿（`No photo selected.`）；发送失败在 CH-02 气泡 |
| CH-11 | Image viewer | 全屏 MediaViewer：顶栏 Close（`×`）+ `Photo` + 多图计数 `1 / N`；文件名/大小；Prev·Next 44 按钮 + `1 of N`；缩放/横滑提示；隐私说明 | CH-02 已发送/已加载图片气泡 | Close / Escape / 单击关闭 → CH-02 | 正常 / 多图分页（两端禁用，clamp）/ 加载或发送中 `Downloading…` / 加载失败 `Couldn’t load this photo.` + Retry / 不可用 `This media is no longer available.` |
| CH-12 | Contact sheet | Quiet Dock 联系人面板（原型）：头像 + 昵称 + 短地址、`Copy address`、备注显示/编辑（`Edit` / `Save` / `Cancel`，64 标量）；**2026-12-21 重设计定稿（用户已拍板方案 A）：居中开放身份头部（头像+昵称，无地址/短地址，长昵称折行允许）+ 独立地址卡（完整地址可折行可选中 + 标题行带图标次按钮 + 卡内内联 `role="status"` 状态反馈，约 2400ms 清空）+ 独立备注卡，删除孤立 Address 标签行；举报/屏蔽留会话菜单；见 [contact-hifi-20261221.md](contact-hifi-20261221.md) / [contact-hifi-20261221.html](contact-hifi-20261221.html)**；**实现裁定保留整页结构（页头返回 + Contact 标题），不改为底部 sheet**（阶段 2 已落码，已按 Vera 首轮评审返修，复核通过（2026-12-17）；2026-12-21 定稿待实现批替换） | CH-08 View contact | Copy → 卡内内联状态 `Address copied.`（定稿；改版前 toast）；保存 → toast `Note saved.`（实现 C-7 同）；关闭/返回 → CH-02 | 正常 / 备注编辑 / 备注非法 / 保存失败回滚 |
| CH-13 | Disappearing messages sheet | Quiet Dock 面板（2026-12-17 入口迁移至 Settings → Security；NL-3 扩为 5 项；2026-12-26 Security 4 行顺序 Lock & password → Auto-decrypt messages → Disappearing messages → Blocked accounts）：Settings 根页 Security 组 `Disappearing messages` 行（右侧当前值 `Off` / `Next sign-in` / `1 day` / `3 days` / `7 days` + `›`；读失败/未知值留空）点开 `.sheet.sheet-dock` + `.sheet-handle` + `.sheet-head` + `.dock-group-card` 内 5 个 `.dock-row`（固定顺序 `Off` / `Next sign-in` / `1 day` / `3 days` / `7 days`，选中项 `.label` 与右侧 ✓ 均为 Signal 色；实现保留 `role="menuitemradio"` + `aria-checked`）+ 双 `.dock-note` 说明（通用说明 `Off does not clear messages. 1, 3, or 7 days automatically clears messages when they expire. Applies to messages you send in all chats after you change this setting. Not per contact; already sent messages are not changed.` + 下次登录说明 `Next sign-in: each time you open the app or sign in again and unlock, all message content on this device (including photos and voice messages) is cleared. Your conversation list stays. Only this device is cleared; the other person is not affected. Messages from this session are cleared at your next sign-in.`）（接真实 `settingsGet/settingsUpdate`、`devCoreClient.ts` 可持久化 `messageExpirySecs` 供预览/测试；NL-0 契约 v9 `cc7cc95`，NL-1 内核落地并验收前 release gate 挂起，见 `ui.md` §2.15 / §13.4） | ST-00 Settings → Security 组 → `Disappearing messages` 行 | 选择 → 生效并关闭回 ST-00；关闭 → ST-00 | 当前值高亮 / 选择即生效 / 读失败或非法值不高亮且提示失败 |
| CH-14 | Permission dialogs (demo) | 系统权限演示：`system-permission`（System prompt · demo）、`permission-blocked`（标题 + 说明 + 系统路径 + `Open Settings` / `Not now`）、`system-settings-demo`（模拟返回允许 / 仍拒绝） | CH-09 Photo library / Take a photo、CH-02 麦克风、ST-10 | Allow → 继续原动作；Deny → permission-blocked；Open Settings → system-settings-demo → 返回重检 | 未决定 / 已允许 / 已拒绝 / 受限；不伪造系统弹窗、不深链单个开关 |
| ST-00 | Settings | 顶部账号卡 + 4 个分组（Membership / General / Security / Help & legal）；**General 仅 Appearance、Storage & data、App permissions（移除独立 Notifications 行与子页，通知只在 App permissions 内呈现）**；Security 固定 4 行顺序（2026-12-26）：Lock & password → Auto-decrypt messages → Disappearing messages → Blocked accounts；会员 checking 时账号卡 `CHECKING`、会员行 `Checking…`（不显示 FREE） | 底部 Settings tab | 各子页；Auto-decrypt messages 整行 switch（默认开启，§4.14）；Disappearing messages 行 → CH-13；App permissions 行 → ST-10 | 正常 / 离线 / 自动解密读取失败或保存失败 / 演示标识 |
| ST-01 | Account | 身份卡（头像 + 昵称）、地址块（`kl1…`、Copy、QR）、DANGER ZONE 分组（导出恢复短语 → 退出登录 → 删除账号；未登录态不渲染退出登录） | ST-00 账号卡；CH-00 空态 Share your address | Delete → ST-02；导出恢复短语 → 密码验证 → 导出恢复短语页；返回 → ST-00 或来处（空态进入则回 CH-00） | 地址界面大写（canonical 小写）；Copy/QR 用同一规范小写完整地址；全应用仅此处（与首启 Done）展示完整地址/二维码；导出恢复短语行保持正常 `.settings-row` + `Requires password` / `需要密码` + chevron；导出钱包私钥与 EXPORT 分组已彻底删除；删除账号保持 danger 红且在最后 |
| ST-02 | Delete account | 密码、后果确认、范围选择 | ST-01 | 确认 → 本地处理 → OB-01 | 默认只清本地；在线可选删服务端；离线只清本地；密码错误 |
| ST-03 | Delete progress（已移除） | — | ST-02 | — | 2026-12-12 拍板：受理后立即擦除并回 OB-01；`taskId` 不展示不轮询，进度页取消 |
| ST-04 | Lock & password | 生物识别、Auto-lock、改密码、自毁密码（Self-destruct password） | ST-00 Security 组 → Lock & password | 各子页/弹层 | 正常 / 生物识别失效 / 设备不支持生物识别 |
| ST-05 | Blocked accounts | 黑名单管理（含未决保护项，可重试解除） | ST-00 Security 组 → Blocked accounts | Unblock → 原页（立即生效；底部 `blocked.note`） | 空 / 列表 / 加载 / 失败 / 解除中 |
| ST-10 | App permissions | 唯一权限中心，普通列表：单张卡片、每行图标 + 权限名 + 状态/动作文字；可操作行带 chevron；无 legend/footnote/胶囊/自造标签/普通行副文案，不设应用级通知开关或分区。iOS：新消息通知 / 网络（无状态「前往设置」纯跳转，`openAppSettings("app")`）/ 录音与麦克风 / 相机 / Face ID（仅 iOS；二态 +「管理」，跳 Lock & password，不弹认证框）；Android：新消息通知 / 网络 / 录音与麦克风 / 相机（不渲染 Face ID）；所有权限行统一二态「已开启/未开启」；双端无相册行、无相册说明行；Face ID 管理见 ST-04 |
| ST-11 | Storage | 缓存统计与清理（S7） | ST-00 | 返回 → ST-00 | 正常 / 清理中 / 清理失败 |
| ST-06 | Membership | v4 两层状态（FREE / PROCESSING / PLUS）：FREE hero 为中性「免费版 / Free plan」+ 状态「尚未订阅 Plus / Not subscribed to Plus」+ 条件式说明（无金色「Plus 会员」、无「会员跟随此地址」）+ 升级区标题「升级到 Plus / Upgrade to Plus」（仅 iOS 购买分支）+ 两档方案（年度默认推荐 US$359.99、季度 US$105.99）+ 单一订阅 + 恢复购买文字入口；PLUS 金色「Plus 会员」hero + 当前订阅卡（具体到期日期时间 + 时区、自动续订状态、管理订阅、无订阅/同档按钮、唯一定向异档的切换入口），跨端只读保持 PLUS 活跃态 + 渠道说明；CHECKING / PROCESSING 中性标题「会员状态 / Membership status」（无 lede/金色 Plus 身份），PROCESSING 轻量同步态（购买中 / 购买确认中 / 恢复中 / 恢复待确认 / 待批准）；恢复购买全状态；异常与到期 | ST-00 | App Store / Google Play；Web/桌面无购买入口；返回 | Free / PROCESSING（购买确认中 / 恢复待确认 / 待批准）/ Plus（年度 / 季度 / autoRenew 开 / 关 / 未知 / 待生效 / 切换同步中）/ 检查中与失败 / 支付失败 / 校验失败 / 账号冲突 / 到期 / 离线 |
| ST-07 | Help & legal | Support/Abuse、社区准则、Terms of Service、Privacy Policy、举报说明；文档页结构化长文（14px/1.7、68ch、h3 标题） | ST-00 Help & legal 组；首启第 1 步 | 邮件/文档/链接 | 正常；邮箱待运营配置 |
| ST-08 | About | 版本、Licenses（组件/许可清单）、What Keel is（Terms/Privacy 已移到 Help & legal 组） | ST-00 Help & legal 组 → About Keel | 文档弹层/返回 | 正常 |
| ST-09 | Demo mode | 演示说明、重启、重置 | 内部调试入口（设置与关于页不设 Demo 行；不进设置） | Restart → OB-01；Reset → CH-00 | 仅演示包可见 |
| LK-01 | Hard lock | 密码/生物识别解锁 | 到期、锁屏、手动、进程死亡、`app-locked` | 解锁 → 原页 | 密码错误 / 退避 / 生物识别失效 / 解锁中 |
| LK-02 | Soft lock | 生物识别软锁 | 后台满 2 分钟、`soft-locked` | 生物识别 → 原页；Use password 回退硬锁 | 生物识别失败；未启用或不支持时直接进入 |

## 3. 状态矩阵

| 状态 | 触发 | 可见表现 | 可做 | 不可做 |
|---|---|---|---|---|
| loading | `core_init` / 列表拉取中 | 骨架屏 + “Loading…” | 返回、取消 | 重复提交、发送 |
| empty | 无会话 / 无请求 / 无黑名单 | 空态说明 + 唯一主操作 | 新建、返回 | 其他隐藏入口 |
| error | IPC 返回 `INTERNAL` / `NETWORK` | 错误条 + Retry + 错误编号 | Retry、返回 | 伪装成功 |
| offline | 网络断开 | 顶部全局连接横幅（`Can't connect. Pull to reconnect`；终态 `Can't connect`） | 阅读缓存、设置、锁定、删除本设备 | 发送、删除服务端账号、举报提交 |
| hard lock | 到期/锁屏/手动/进程死亡 | 全屏 LK-01 | 密码/生物识别解锁 | 查看消息、进入设置 |
| unlocking | 点 Unlock 且解锁请求进行中 | 主按钮文案切为 “Unlocking…”（zh-Hans “解锁中…”），按钮保持禁用；无遮罩、无转圈、不改布局 | 等待 | 重复提交、切换入口 |
| soft lock | 后台 ≥2 分钟且已启用生物识别 | 生物识别遮罩 LK-02 | 生物识别、Use password | 查看会话列表内容、切 tab |
| request pending | 首条消息（Message request）已发 | 输入区禁用 + “Request sent — waiting for acceptance. They need to accept before you can send more or add photos and voice.” | 查看、返回 Chats（行带 Pending）、设置、锁定 | 继续发送、发附件、取消请求 |
| membership expired | entitlement 过期 | 会员页提示 + 升级入口 | 读、发文字、续费 | 发媒体 |
| non-member | 无有效会员 | composer `+` 与内嵌麦克风可见、虚线边 + Brass 会员点；2026-12-21 媒体门禁方案 A（主 PM 审阅通过）定稿：点击统一打开说明型门槛弹窗——iOS FREE「需要 Plus 会员」+ 新正文 +「查看会员方案」（关闭弹窗 → 设置 Tab → 会员页）/「暂不」；Android/桌面同标题/正文 + `androidNote`/`desktopNote` + 单一「关闭」，无购买 CTA/恢复/价格/跳会员页；弹窗不加载商品、不下单；旧「Members Only」inline notice 退役，`membersOnlyShort` 保留。旧原型 toast 仅作历史演示，不再作为实现口径。 | 读、发文字、接收媒体；关闭弹窗 | 发媒体、打开选择器、开始录音；弹窗内购买/恢复 |
| media uploading | 已选图片并点 Send / 多图入队 | 图片气泡内进度 `Sending N%` + 进度条 + Cancel；多图逐张上传 | 取消 | 重复发送、伪装已发送 |
| media upload failed | 上传失败 | “Upload failed” + Retry | Retry、取消 | 伪装成功 |
| media downloading | 收到图片/语音，尚未下载 | 占位 + “Downloading…” / “Loading voice…” | 等待 | 查看/播放 |
| media download failed | 下载或解码失败 | “Couldn’t load image” / “Voice unavailable” + Retry | Retry | 伪装成功 |
| voice recording | 按住麦克风 | rec-panel：Signal 圆点脉冲 + 时长 + `Release to send` / `Slide up to cancel · 1:00 max` + Cancel 按钮 + 2px 进度条；最长 1:00 | 松手发送、上滑取消、点 Cancel 取消 | 同时输入文字 |
| voice recording cancel | 按住上移 ≥60px 进入取消态 | rec-panel 取消态：边框/主行/进度条 `--danger`，圆点不闪，主行 `Release to cancel`（无次行） | 松手丢弃、点 Cancel 丢弃 | 发送 |
| blocked chat | 会话已拉黑（演示态） | 本人拉黑：notice `You blocked this person. Unblock to send messages again immediately.` /「你已拉黑对方。解除拉黑后可立即恢复发送。」；composer 禁用、placeholder `Blocked · Sending unavailable` /「已拉黑 · 无法发送」、发送灰态；本人拉黑期间只显示本人出站内容、不显示对方入站气泡，解除并确认后完整双向历史恢复。被拉黑方：composer 可用、气泡短「未送达 + 重试」，完整句 `You’ve been blocked. This message couldn’t be delivered.`（本机同时拉黑用 `chat.blockedSendOwn`）在 composer 上方 alert；不显示解除拉黑 | 返回、`⋯` 菜单 Unblock、举报、被拉黑方发送 | 拉黑方发送文字/媒体、录音；被拉黑方不显示解除入口 |
| report submitting | 已选分类提交中 | `Sending report…`（`role="status"`）；分类按钮、Also block、Close 禁用；Escape/系统返回被锁定 | 等待（不关闭、不重复提交） | 重复提交、修改勾选、关闭/返回 |
| report rate limited | 举报被限流 `RATE_LIMITED` | 显示限流提示 `Too many reports. Wait before trying again.` 与 `You can try again in m:ss.`（zh 对应中文）倒计时；分类、Also block 禁用；不显示 `Choose a category to try again.` 重试提示 | 等待倒计时结束、关闭面板（限流态 Close 仍可用，仅提交中锁关闭） | 倒计时期间提交、修改勾选、显示重试提示 |
| report block failed | 举报成功但 Also block 失败 | 仍显示 Report received 回执 + `--danger` `role="status"` 提示 `The report was submitted, but blocking failed.` /「举报已提交，但拉黑失败。」（仅陈述失败，不承诺本页重试，不指向会话菜单） | 关闭回执（Done） | 把整份举报显示为失败、隐藏回执、承诺不存在的重试入口 |
| decrypt envelope | 自动解密关闭或设置读取失败（v16） | 中性加密信封卡：idle `Encrypted message` / `Tap to show`；busy `Decrypting…`（`aria-busy`/`aria-disabled`，120ms spinner，防重复）；error `Couldn’t show this message` / `Tap to try again`；unavailable `This message is no longer available.` 静态卡；不显示正文/媒体类型/附件名/caption | idle/error 点按或 Enter/Space 揭示；busy 等待；unavailable 只读 | 信封态长按菜单、复制、打开媒体、触发消息内链接；busy 重复提交；unavailable 重试 |
| auto-decrypt setting read failed | 设置文件损坏/字段非法 → `settings_get` 返回 `INTERNAL`（v16） | Security 行 `Auto-decrypt messages` 显示关闭 + `Couldn’t read this setting. Messages stay sealed for now.`；消息与请求卡按关闭显示信封；不阻塞登录/会话/消息列表 | 在 Security 行显式切换保存以恢复；继续读消息（显示信封） | 显示为已开启、因读失败阻塞启动或消息读取 |
| permission undetermined | 从未询问或可再次请求 | 首次操作直接弹系统权限框（原型带 `System prompt · demo` 徽标）；无 App 前置说明 | Allow / Don’t Allow | 自绘前置权限框、直接进入操作 |
| permission allowed | 系统已授权 | 权限页 “Allowed”；操作继续 | 使用相机/麦克风/通知（相册走系统选择器，不请求权限） | — |
| permission denied | 用户拒绝 | 权限页 “Denied”；操作入口说明 + 系统路径 + Open Settings | 去设置、关闭 | 重复弹框、进入操作、伪装已允许 |
| permission restricted | iOS Screen Time/设备策略；Android 不再询问 | “Restricted” / “Don’t ask again”；仅去设置 | 去设置 | 程序化改开关 |
| delete in progress | 已选择删除范围；含服务端时签名已受理，本地擦除中 | 进度页 + task id（仅服务端） | 查看进度、本地擦除完成后返回首启 | 取消服务端删除 |

> 原型覆盖可点击的主路径；提交中、失败重试、密码错误退避等为设计态，原型未逐一实现。

### 3.1 CH-00 会话列表状态矩阵

| 状态 | 触发 | 可见表现 | 可做 | 不可做 |
|---|---|---|---|---|
| ready | 已解锁，`conversations_list` 返回列表或缓存 | 页头 = 标题 Chats + Lock now + New chat 主操作（无返回）；显示顺序：置顶组（活动倒序）→ 普通组（无标题，活动倒序）→ 底部已折叠组（默认收起，展开态仅本次运行内存）；置顶与折叠互斥，空组不占位；行 = 头像（40px）+ 昵称（13/600）+ 时间（11px muted 右对齐）+ 未读数字（18×18，真实未读）；有真实未读时第二行为 “New message”，无未读只显示时间（不显示任何消息内容）；手动标为未读为 signal 圆点 + 固定「标为未读 / Marked as unread」；折叠组内真实未读为圆点 + 「新消息」弱化行（不显示消息内容）；待处理请求 > 0 时顶部显示 Message requests 入口（卡片语言） | 打开会话、打开请求入口、New chat、切 tab、锁定；左滑/长按会话行四动作（置顶/未读/折叠/删除）与确认弹层（Pending/Request expired 行不支持左滑/动作面板） | 取消发送方请求、列表内搜索、滑动拉黑/忽略关系 |
| loading | 首次进入或点 Retry 后拉取 `conversations_list` | 4 行骨架 + “Loading conversations…”；不显示请求入口 | 切 tab、锁定、New chat | 打开行、重复拉取、发送 |
| checking | `push-wake` 到达且已有列表缓存 | 保留当前列表，顶部一行 “Checking for messages…”；不显示内容、发件人、类型或条数 | 读缓存、打开会话、New chat | 把检查提示当成新消息、展示推送内容 |
| empty | 无会话行且无待处理请求 | “No conversations yet” + 机制说明 + 主操作 New chat + 次操作 Share your address；不展示地址或二维码 | 新建、分享地址（跳账号页既有 Copy/Show QR）、切 tab、锁定 | 显示假会话、在空态展示完整地址或二维码 |
| empty with requests | 无会话行，但请求入口计数 > 0 | 顶部请求入口 + 同样的空态（New chat + Share your address）；空态不重复请求操作 | Review、New chat、分享地址、切 tab | 把未接受请求塞进主列表、在空态展示地址或二维码 |
| error | `conversations_list` 返回 `NETWORK` / `INTERNAL` | 错误卡（Settings 卡片语言：`--line` 描边、`--card` 底、radius 14）+ Retry + 错误编号；不把旧数据当成最新；离线时 Retry 仍可触发重连探测 | Retry、切 tab、锁定 | 伪装成功、把未读清零、重复提交 |
| offline | 网络断开 | 顶部全局连接横幅（`Can't connect. Pull to reconnect`；终态 `Can't connect`）；保留已加载的缓存列表与请求计数；网络写操作禁用；已渲染列表离线可执行本地动作（离线不是禁止态，2026-12-22） | 读缓存、打开会话、本机列表动作（置顶/未读/折叠/删除本机）、设置、锁定 | 发送、举报提交、删除服务端账号 |
| unread | 已接受会话未读 > 0 | 行内数字徽标 + Chats tab 数字徽标；打开会话即清零；应用图标角标（2026-12-24 覆盖：iOS 显示完整未读数字，原始整数不自行封顶，前台权威 + 后台 NSE 本地账本；Android 不写角标）。2026-12-22 另：手动标为未读为 signal 圆点 + 固定「标为未读 / Marked as unread」（非数字、不计 Chats tab 数字）；折叠组内真实未读仅圆点 + 「新消息」弱化行，计入折叠组头聚合（只计真实未读，手动未读不计入），不计 Chats tab 数字 | 打开会话、切 tab；本地标为未读/已读（不调服务端） | 仅依赖应用图标角标替代行内/Chats tab 未读、只用颜色表达未读 |
| outgoing pending | 首条陌生消息已发出 | 会话留在 CH-00，行内显示 “Pending” 徽标（Signal 青绿状态色：`--signal` 字 + `--signal-dim` 底 + 42% 青绿边；弱于实心未读数字）；不显示已发文字或投递/已读状态（Pending 保留） | 打开查看、设置、锁定 | 继续发送、发附件、取消请求 |
| request expired | requested 且最后一条消息 expired | `Pending` 位置改为 “Request expired” 徽标（中性色：`--line-strong` 边 + `--card-2` 底 + muted 字）；同级样式、无新图标；仍不显示投递状态 | 打开查看、设置、锁定 | 显示投递状态、取消请求 |
| incoming request | 收到陌生首条消息 | 不进入主列表；只在顶部 Message requests 入口与 Chats tab 计数中出现 | 进入 CH-01 接受/拒绝/举报 | 在主列表直接打开未接受会话 |

> 原型中 Empty 控制展示纯空态（隐藏请求入口）；ready 下无会话行但有请求时，显示请求入口 + 空态。数字徽标封顶 99+ 与 tab 计数口径已确认（2026-12-08），见 7.1。

## 4. 关键流程

### 4.1 首启 4 步

```mermaid
flowchart TD
  A[OB-01 条款 + Create or Import] -->|勾选后 Create| C[OB-03 Mnemonic 12 词]
  A -->|勾选后 Import| I[OB-03b 输入/粘贴助记词]
  C --> D[随机 3 个位置校验]
  D -->|通过| E[OB-04 本地密码]
  I -->|校验通过| E
  E --> F[OB-05 Done]
  F -->|Start| CH[CH-00 Chats（空）]
  CH -->|同地址 pending 首次进入| PC[统一权限检查：probe1 成功/失败 → notify(系统通知弹窗) → 成功→结束 / 失败→probe2 → 成功结束 / networkGuide? → 结束 → 空 Chats]
```

> **2026-12-22 权限重设计（用户口述定稿 + 方案 B，设计定稿 v4 / Q13；覆盖旧 Q11 权限设置列表页）**：首启 4 步（创建/导入）全程不弹任何权限提示、不做权限检查（输入法触发的系统网络请求不处理）；完成后默认进入空 Chats。`keel.permissionGuide.v1` 单条 `{version:1,address,state:"pending"|"completed",updatedAt}`：仅创建/导入成功（`Onboarding.onComplete`）写/保留同地址 `pending`，仅同地址 `pending` 首次进 Chats 触发；完成后写 `completed` 永不重复；已有身份无 pending 不触发；中途锁屏/强杀/会话失效保留 pending，下次同地址从 `probe1` 恢复（不持久化半途阶段）；擦号/删号/清应用数据删除该键；损坏/非法 JSON 视为无标记并覆盖修复，存储异常降级进程内。无任何自定义权限列表页/自绘通知说明页；`probe1` 成功或失败均进入 `notify`（仅通知未询问且可请求经 D31 门控直接弹系统通知权限授权弹窗，能力缺失回退平台通知请求；其余静默跳过并写 D31 处理态；30 s deadline 超时重读、迟到结果忽略），`notifyResolved` 后按先前 `probe1` 结果分叉：`probe1Ok`→`done` 写 `completed`；`probe1Fail`→`probe2`（全新 5 s，成功→`done` 写 completed，仍失败→`networkGuide`）；`networkGuide` 仅前往设置返回 true 后置 `settingsReturnPending`，下次 active 静默复检一次（成功→`done`，失败留页；其他 active 返回不 probe）；重试→全屏 `probe2`；稍后/系统返回/关闭→`done` 写 `completed`。麦克风/相机/相册仅使用时弹系统授权（相册走系统照片选择器，不占权限中心行、不请求整库权限）。旧 iOS 引导期一次性说明卡与 `cellularData` 判定废止；流程详见 [`permission-redesign-ui-20261222.md`](permission-redesign-ui-20261222.md)、[`permission-redesign-20261222.md`](permission-redesign-20261222.md)（sha `705cf902320767d070c3593a7efdf48a0c11859db8c5029738b2573fea79d42d`）与高保真 [`permissions-hifi-20261220.html`](permissions-hifi-20261220.html) 第 0 节。

- 点击预算：创建分支约 9 次、导入分支约 5 次（不含输入文字与系统权限弹窗）。
- 第 1 步合并条款与创建/导入：两张选项卡在上，条款勾选与年龄说明贴底；无默认选中，点选 Create 或 Import 直接进入下一步；未勾选时点卡弹同意框（Agree and continue / Not now），确认后自动勾选并继续；选 Not now 则在卡片下方就地提示并高亮条款框。
- 页头统一为品牌行（K 标记 + Keel）与步骤计数同行，进度条在其下；标题区不再单独占一行。
- 条款句把三份文档做成行内链接，不单独占列表行；勾选框与说明文字都可切换接受状态，点链接只打开文档，返回后勾选状态保留。
- 年龄提示统一为 “You must be 17 or older.”；分级 17+、不做首启年龄自述（**2026-12-07 已确认**），CSAM 说明放在社区准则正文，不占首屏。
- Create / Import 两张选项卡用结果句作副标题（“You’ll write down 12 words, then set a password.” / “Restore an existing address with your 12–24 words.”）；不加箭头与额外提示文字。
- 第 1 步在条款勾选上方放一句数据使用说明：聊天地址、消息元数据与推送令牌发给自有中继以投递消息和通知，密文 7 天或送达即删，确认前不发起外部请求（**2026-12-07 已确认**）。
- 不可跳过：条款、助记词（创建分支）、密码。
- 密码规则：最少 8 位，不校验字符类型、大小写或强度评分（**2026-12-07 已确认**）；两次输入必须一致。
- 生物识别不进首启：用户先进入 App，需要时在 Settings → Security → Lock & password 开启；图案已移除（**2026-12-07 已确认**），设备不支持生物识别时只保留密码。
- 语言不设选择步骤：shell 读取 OS locale，经 `core_init.locale` 传入 core。
- Done 页只保留昵称与地址；不显示二维码。二维码在 Settings → Account 查看。
- 地址展示为完整 `kl1…`（canonical 小写，界面大写；品牌前缀与协议前缀均为 kl、连续等宽不分组），二维码与复制使用同一地址。
- 导入分支不展示助记词抄写，直接进入密码。

### 4.2 添加联系人并发第一条消息

```mermaid
flowchart TD
  CH[CH-00 Chats] -->|页头 New chat / 空态 New chat| N1[CH-03 Step 1 Find address]
  N1 -->|Paste / Scan QR / 手动输入 + Continue| L{地址精确查询}
  L -->|失败| ERR1[Step 1 就近错误：同槽替换 helper，不跳转]
  L -->|通过| N2[CH-03 Step 2 Send message]
  N2 -->|Change / 返回| N1
  N2 -->|Send request| REQ[CH-02 请求待接受：显示等待说明；输入区禁用]
  N2 -->|发送失败| ERR2[Step 2 CTA 上方错误，可重试]
  REQ -->|返回| CH2[CH-00：会话带 Pending 徽标]
  REQ -->|对方接受| OK[正常会话；输入区恢复]
  CH -->|空态 Share your address| AC[ST-01 Account：既有 Copy / Show QR 入口]
  AC -->|返回| CH
  N1 -->|Share your address| AC
  AC -->|返回| N1[CH-03 Step 1：保留地址与首条消息草稿]
```

- 点击预算（从 Chats 起）：扫码 4 次点击（New chat → Scan QR → Continue → Send request；原型用按钮模拟扫码，真实实现为相机手势）+ 输入；粘贴 4 次点击（New chat → Paste → Continue → Send request）+ 输入；手动输入 3 次点击（New chat → Continue → Send request）+ 输入。
- 两步向导：顶部 2 步进度条（Step 1 `Find address` → Step 2 `Send message`，当前步青绿实心序号 + `aria-current="step"`，已完成步青绿勾 + sr-only `(completed)`），不增加第三页。`Change` 与 Step 2 返回回 Step 1，保留地址与首条消息草稿、清除错误并重新校验；Step 1 返回与系统返回回 Chats 并清空草稿；发送中返回直接离开页面，不自动重发。
- Step 1：lede “Paste, type or scan a Keel address.”；字段 `Keel address`（可见 label + `Required`），`Paste` / `Scan QR` 为**并排等宽** secondary（flex 1 1 0、gap 8、min-height 44；仅一个可用时占满整行）；地址 helper 与错误同槽替换（`role="alert"`、`aria-invalid`、`aria-describedby`，输入即清除）；`Continue` 空地址禁用，校验中显示 `Checking address…`；CTA 下方固定提示槽：空地址显示 “Enter a Keel address to continue.”，有地址后隐藏但保留 18px 槽位。
- Step 1 底部 `Share your address` 替代块（并行替代路径，不是第三步）：divider → “Don’t have their address?”（13/600 ice）→ “Share yours so others can send you a request.”（11px muted）→ 居中次级描边胶囊按钮（`--card` 底 / `--line-strong` 边框 / `--ice` 13/500 / 16px `--signal` 分享图标 / min-height 44px / width auto）；只跳转账号页既有 Copy / Show QR；返回 New chat 保留草稿；New chat 页不展示完整地址或二维码。
- Step 2：收件人摘要卡仅显示 `shortAddress(resolvedAddress)`（`To` + 短地址 13/600 + `Change` 44px 热区；`shortAddress` 对 ≤22 字符地址返回原串是既有实现，不算新展示面）；`First message`（可见 label + `Required`）；说明 “Your first message is sent as a message request (text only). They need to accept before you can send more or add photos and voice.”；`Send request` 在消息为空 / `overLimit` / 发送中禁用（发送中显示 `Sending…`）；发送失败错误在 CTA 上方（`role="alert"`），留在 Step 2 可重试；CTA 下方固定提示槽：空消息显示 “Write a first message to enable Send request.”，有消息后隐藏但保留 18px 槽位；超限由消息组内 `composer-limit` 说明。
- 首条只允许纯文字，附件按钮在请求接受前禁用；首条请求受 4 KiB 密文上限约束（约 3.7 KiB UTF-8 明文），超限就地提示并禁用发送、不自动截断；地址不做猜测或自动更正。
- 地址在 `Continue` / 地址框 Enter 时做精确查询（`directoryLookup`）：`!exists` → notFound，`INVALID_INPUT` → invalidAddress，`NETWORK` → networkError，其余 → checkFailed；Scan 回填只填入地址并留在 Step 1，不自动前进；不接受“自动读取剪贴板”。
- Send request 成功后直接打开该会话 CH-02（请求待接受）：显示 “Request sent — waiting for acceptance. They need to accept before you can send more or add photos and voice.”；输入区禁用，不额外弹窗；返回 Chats 后该行带 `Pending` 徽标（Signal 青绿状态色），不提供取消请求（**2026-12-07 已确认**）。
- 对方接受后不要求发送方再确认；请求消息进入会话，输入区与媒体入口恢复。
- 地址分享严格口径（2026-12-25 消息链接例外）：全应用只有账号页、首启 Done（既有例外）、联系人页地址卡（对方地址）及消息链接相关表面（消息正文/媒体 caption 完整地址 token、地址确认面板、New chat 预填地址框）展示完整地址；Chats 空态与 New chat 的 `Share your address` 只跳转到账号页现有 Copy / Show QR 入口，不复制地址到空态/New，不新增其他完整地址展示面，不在 New 页放新 Show QR 弹层；从空态进入账号页返回 Chats 空态，从 New chat 进入返回 New chat（Step 1）并保留草稿。
- 键盘：Step 2 键盘展开时 `Send request` 必须完整可见或可滚动至键盘上方，不被遮挡。

### 4.3 陌生请求 → 接受 / 拒绝 / 举报

```mermaid
flowchart TD
  CH[CH-00 Chats] --> R[CH-01 Message requests]
  R -->|Accept| A[会话进入 Chats → CH-02]
  R -->|Reject| RC{Reject and block?}
  RC -->|确认| B[请求删除；加入黑名单]
  RC -->|取消| R
  R -->|Report| RS[CH-04 举报表单]
  RS -->|选择分类| RR[CH-07 回执]
  R -->|关闭/读取失败且 previewMessageId 非空| E[紧凑加密信封：点按揭示]
  E -->|揭示成功| R
  R -->|命中内核 request.filtered| F[折叠：Possible spam or harassment]
  F -->|Show（开启）| PREV[展开 preview 引文]
  F -->|Show（关闭/读取失败）| E
  F -->|Report| RS
  F -->|Block| RC
```

- 点击预算：接受 2（仅接受）/ 3（接受并回复）；拒绝 3；举报请求从 Chats 4 / 已在 Requests 页 2；过滤卡 `Show` 1 次本地展开，关闭/读取失败时再点紧凑信封 1 次揭示（不新增网络请求）。
- 请求卡正文展示首条消息内容（2026-12-11 用户拍板；2026-12-26 v16 延迟解密）：自动解密开启时 `preview` 优先、缺失回退 “New message request”；关闭或设置读取失败时，`previewMessageId` 非空则引文位显示紧凑加密信封，点按经 `message_reveal` 揭示后展示首条内容并把焦点移到引文容器；无 `previewMessageId` 时显示无 `preview` 的回退文本且不显示可点信封；过滤折叠态只显示 “Possible spam or harassment”，不展示内容（Show 后仍先显示紧凑信封，不绕过过滤直接明文）；会话列表仍不显示任何内容。
- 请求卡视觉与状态（2026-12-17 高保真收尾；2026-12-26 延迟解密补充）：动作区三列等宽 `repeat(3, minmax(0,1fr))`，普通卡 `Accept / Report / Reject`（合规排序，Report 在拒绝前），过滤卡 `Show / Report / Block`；引文最多 6 行截断（不提供整段展开）；过滤提示引文中性 `--muted`（Brass 仅会员）；离线时写操作 Accept / Report / Reject / Block 禁用，`Show` 为本地展开、离线可用（信封揭示为本地内核命令，不依赖网络）；紧凑信封 min-height 48、图标 26、标题 13、提示 12，失败/不可用状态见 §4.14；loading 176px 卡片骨架 + `Loading message requests…`；error 用 Settings 卡片语言 + Retry + 错误编号，在线 `Network error. Nothing was changed.`、离线 `Can't connect. Check your connection, then retry.`；empty `No message requests`；确认框复用 `useDialogFocus`（初始焦点、Escape、Tab trap、关闭回焦触发按钮）。
- 请求卡折叠由内核 `request.filtered` 单源决定（关键词 `gift card`/`casino`/`crypto giveaway`/`礼品卡`/`刷单`/`博彩`，域名 `bit.ly`，大小写不敏感；TS/Rust 共用 25 向量），`previewMessageId` 有预览行即返回、无则省略，均由内核本地计算，不来自服务端线上字段；开关切换或刷新列表时清空已展开集合、明文缓存并重拉（2026-12-26 v16）。
- Reject 确认（2026-12-23 已实现口径）：确认框初始焦点在 `Cancel`（`[data-confirm-cancel]`），Escape/系统返回关闭确认框；提交中确认按钮禁用且焦点留在 `Cancel`；成功移除卡片并显示共享 Toast `Rejected and blocked` /「已拒绝并拉黑」，不提供 Undo；失败就地 `role="alert"` 并刷新列表；刷新后若该 peer 已不在列表，确认框自动关闭并优先回焦行内 `role="alert"` 错误提示，无错误提示时再回焦下一条请求/返回按钮。
- 请求卡身份行原型简化：demo 请求均带昵称，固定渲染「昵称 + 短地址」两行；未模拟「无昵称仅短地址一行」与地址样昵称过滤（实现以 `docs/design/ui.md` §2.12 / C-18 为准）。
- 拒绝即默认拉黑，即时生效、无冷却；解除后立即生效：已接受会话直接恢复通信，未接受请求的对方可立即重新发起请求。被拉黑方发送明确看到「你已经被拉黑，消息无法送达。」（新建会话步骤 2 显示 `newChat.blocked`，不跳转）。
- 过滤只对消息请求生效；已接受会话依赖举报/拉黑（覆盖范围 **待法务/审核确认**）。

### 4.4 会话内举报地址、会话菜单与拉黑/解除

```mermaid
flowchart TD
  C[CH-02 Chat] -->|长按/右键/键盘消息| M[CH-05 Message menu：仅 Copy]
  M -->|Copy| C
  C -->|顶部 ⋯| H[CH-08 Conversation menu]
  H -->|View contact| CT[CH-12 Contact：居中身份头部 / 地址卡完整地址+Copy / Note]
  H -->|Copy address| CP[复制规范小写完整地址 kl1…；toast Address copied.]
  H -->|Report conversation| RS[CH-04 Report sheet：地址级]
  RS -->|可选：Also block this person| RS
  RS -->|选择分类即提交| RR[CH-07 回执：Report ID / Received at]
  RR -.->|blockFailed| BF[回执保留 + 拉黑失败提示（仅陈述失败）]
  H -->|Block| BC{CH-06 Block this person?}
  BC -->|Block| BL[加入黑名单；会话隐藏；回 CH-00；toast Blocked. Neither of you can message the other.]
  BC -->|Cancel| C
  H -->|Unblock（已拉黑会话）| UB[解除立即生效；toast Unblocked. Effective immediately.]
  S[ST-00 Settings → Security 组] --> BLK[ST-05 Blocked accounts]
  BLK -->|Unblock| UB2[移除；立即生效；Toast Unblocked. Effective immediately.]
  S -->|Disappearing messages（当前值 Off / Next sign-in / 1 day / 3 days / 7 days）| DM[CH-13 Quiet Dock 面板 Off / Next sign-in / 1 day / 3 days / 7 days]
  DM -->|选择即生效并关闭| S
```

- 举报：打开会话后 `⋯`（1）→ `Report conversation`（1）→ 选择分类即提交（1）= **3 次点击**（从 Chats 打开会话共 4 次）；勾选 Also block 不增加提交步骤。请求卡路径为 `Report`（2 次已打开 / 从 Chats 4 次）；不再有消息级举报入口。
- 消息长按菜单仅 `Copy`（空文本/媒体禁用）；**无 Report、无 Reply**（2026-12-25 举报简化）。长按移动超过阈值取消，避免滚动误触。延迟解密信封态不渲染 `.msg` 气泡，不响应长按/右键/Context Menu，揭示后恢复（2026-12-26）。
- ReportSheet 为 Quiet Dock `sheet-dock` 面板：目标行固定 `昵称 · 短地址`（无昵称仅短地址；**不显示完整地址**，严格地址口径见 `ui.md` §2.12），无消息引文/媒体摘要；说明 `Keel can’t read your messages. A report targets this address; the category is recorded with it.` /「Keel 读不到你的消息。举报只针对这个地址，分类信息仅作记录。」（`report.lede`）；`Also block this person`（`aria-pressed`）；分类 2×2：`Spam` / `Harassment` / `Child sexual abuse material` / `Something else`，**选择分类即提交**、不额外确认；提示 `Choosing a category submits immediately.`。无 `Attach this message as evidence`、无明文/信封上传。
- 提交中：`Sending report…`，分类按钮、Also block 禁用；Close 禁用，Escape/系统返回不关闭面板；失败就地 `--danger` `role="alert"`（按错误码 `Network error. The report wasn’t sent.` / `That report couldn’t be sent.` / `The report didn’t go through.` + `Choose a category to try again.`），留在面板可重选分类重试；无 `INVALID_INPUT` 回退逻辑。
- 限流（`RATE_LIMITED`）：显示 `Too many reports. Wait before trying again.` /「举报次数过于频繁，请稍后再试。」与 `You can try again in m:ss.` /「请在 m:ss 后重试。」倒计时；倒计时期间分类、Also block 禁用，且不附加 `Choose a category to try again.` 重试提示；倒计时结束清除限流状态并恢复可操作；无可用的 `retryAfterMs` 时不启动倒计时、不锁控件。
- 成功：同层替换为 `Report received` 回执（顶栏 ghost `Close` + 卡片 `Report ID` / `Received at` 两行标签+值 + `Reports go to the relay’s automated checks and are handled without individual review. We don’t promise a personal outcome.` 说明 + 主按钮 `Done`）；若勾选的 Also block 失败，回执不隐藏，附 `--danger` `role="status"` 提示 `The report was submitted, but blocking failed.` /「举报已提交，但拉黑失败。」（仅陈述失败，回执页无拉黑重试控件）。
- 拉黑：打开会话（1）→ 顶部 `⋯` 菜单（1）→ Block（1）→ 确认（1）= 4 次点击；确认框标题 `Block this person?`，四句后果（会话隐藏 / 无通知 / 拉黑期间双方的消息都无法送达 / 之后可在设置解除且解除立即生效），按钮 `Block` / `Cancel`，默认焦点 Cancel；成功后移除会话、加入黑名单、回 Chats 并 toast `Blocked. Neither of you can message the other.` /「已拉黑。双方的消息都无法送达。」；失败留在确认框就地 `role="alert"`。本人拉黑会话演示态（侧栏 Blocked chat）显示 `You blocked this person. Unblock to send messages again immediately.` /「你已拉黑对方。解除拉黑后可立即恢复发送。」，composer 禁用、placeholder `Blocked · Sending unavailable` /「已拉黑 · 无法发送」；只显示本人出站内容，解除并确认后恢复完整双向历史。
- 解除：Settings（1）→ Security 组 Blocked accounts（1）→ Unblock（1）= 3 次点击；已拉黑会话的 Conversation 菜单/提示区也提供 `Unblock`；解除不需要确认，立即生效（已接受直接恢复、未接受可立即重新发起），成功 toast `Unblocked. Effective immediately.` /「已解除拉黑，立即生效。」，失败 `Couldn’t unblock. Try again.`；未决保护项完整同步+DELETE 成功前保留在列表可重试、失败关闭，不出现冷却/小时 Toast。
- 审核演示开关 `Simulate: report block failure` 用于演示回执的 blockFailed 分支。

### 4.5 删除账号

```mermaid
flowchart TD
  S[ST-00 Settings] --> A[ST-01 Account]
  A --> D[ST-02 Delete account]
  D -->|输入密码 + 勾选理解| Q{联网?}
  Q -->|否| L[只清本地：密钥、钱包、消息]
  Q -->|是| R{同时删服务端?}
  R -->|否，默认| L
  R -->|是| SIG[通信钥匙签名并提交]
  SIG -->|失败| ERR[提示重试；不本地擦除]
  SIG -->|受理 + task id| P[本地擦除]
  L --> O[OB-01 onboarding]
  P --> SV[服务端异步删除；不阻塞返回]
  SV --> O
```

- 点击预算：Settings（1）→ Account（1）→ Delete account（1）→ 勾选理解（1）→ 删除（1）→ 确认（1）= **6 次点击 + 密码**；在线勾选“同时删服务端”再 +1。
- 默认只清本地：密钥、钱包、消息与本地数据库不可恢复，只能用助记词重新导入；页面必须写清这一点。
- 在线时额外询问是否同时删除服务端账号，默认关闭；选择后列出服务端范围（账号资料/头像、目录/会员/设备/消息/媒体）。
- 顺序：选择删服务端时，先验证密码 → 签名提交并返回 task id → 本地擦除 → 服务端异步删除。**不得先本地擦除**，否则签名钥匙已销毁，服务端无法验证。
- 离线只允许清本地：服务端账号保留，之后可用助记词找回；界面必须说明，不得让用户误以为服务端已删。
- 进度页按选择展示：仅本地为“密码验证 → 本地擦除”；含服务端为“密码验证 → 签名提交 → 本地擦除 → 服务端后台继续”。
- 与自毁口令严格区分：自毁静默、仅本地；账号删除显式，可选含服务端。

### 4.6 会员 → 购买 / 恢复购买（v4，2026-12-21；v3 2026-12-20 基础上修订）

```mermaid
flowchart TD
  S[ST-00 Settings] --> M[ST-06 Membership]
  M -->|FREE: Subscribe — price| P{平台购买页}
  P -->|iOS: StoreKit| R{购买结果}
  P -->|Android: Play Billing| R
  R -->|取消| FREE[静默回 FREE]
  R -->|支付失败| FAIL[FREE + 页内错误；可重试]
  R -->|成功 verified| PROC[PROCESSING 轻量同步态]
  PROC -->|自动重试 + GET 轮询确认| OK[PLUS + 一次性成功横幅]
  M -->|PLUS: 唯一切换入口（异档）| SW{系统订阅页}
  SW -->|立即生效| OK2[PLUS 新方案 + 新到期]
  SW -->|到期后生效| PEND[PLUS 旧方案 + Plan change requested · Pending]
  SW -->|取消/失败| PLUS[回原方案 PLUS]
  M -->|Restore purchases（仅 FREE）| R2{恢复结果}
  R2 -->|成功 / 已生效| OK3[PLUS + Membership restored.]
  R2 -->|取消认证| FREE
  R2 -->|无可恢复| NONE[FREE + 中性说明 No purchases to restore.]
  R2 -->|503/超时/429| RP[PROCESSING Restore started... 自动重试]
  RP -->|确认| OK3
  R2 -->|网络失败 / 409| ERR[FREE + 错误；可重试]
```

- 点击预算：Settings（1）→ Membership（1）→ Subscribe/Restore（1）= 3 次点击。
- **两层状态**：权益层 `CHECKING / FREE / PLUS`（服务端权威，`MembershipStatus`）+ 操作层（购买 `PURCHASING / AWAITING_APPROVAL / CONFIRMING`、恢复 `RESTORING / CONFIRMING`、切换 `CONFIRMING / AWAITING_APPROVAL`）。`FREE + 操作` 显示 `PROCESSING` 轻量同步态（无方案卡、无订阅/恢复/管理按钮）；`PLUS` 切换期间保留 PLUS 当前方案卡、到期与「Manage subscription」，只叠加同步中/待批准提示，不得降级为 FREE 或顶层 PROCESSING。
- **FREE 页（v4）**：hero 为中性「免费版 / Free plan」+ 状态「尚未订阅 Plus / Not subscribed to Plus」+ 条件式说明「接收消息永远免费。订阅 Plus 后可发送图片和语音消息。」/ `Receiving messages is always free. Subscribe to Plus to send photos and voice messages.`（`freeLede`；不写「会员跟随此地址」）；iOS 方案区上方「升级到 Plus / Upgrade to Plus」标题（`upgradeHeading`）；Android / 桌面 / Web 无购买 UI 不渲染升级标题/方案/CTA/恢复购买；两档方案——年度 `US$359.99 / year`（默认选中、标 `Recommended`、副文案 `12 months · Auto-renews yearly`）、季度 `US$105.99 / 3 months`（`3 months · Auto-renews every 3 months`）+ 单一主按钮 `Subscribe — {price}` + 文字入口 `Restore purchases` 与小字 `Verified by the App Store with your Apple ID` + 自动续订小字 + Terms/Privacy 链接。`No purchases to restore.` 仅在恢复结果为空时显示，**不默认常驻**。取消系统页静默回 FREE；支付失败页内 `role="alert"`「Purchase didn’t complete. Please try again.」且主按钮可重试；不进入 PROCESSING。
- **PROCESSING（v4 hero）**：徽标 `PROCESSING` + 中性标题「会员状态 / Membership status」+「处理中…」+ 轻量同步卡（无 lede、无金色 Plus 身份；覆盖 PURCHASING / AWAITING_APPROVAL / CONFIRMING / RESTORING / 恢复待确认）——购买确认中「Membership activated. Syncing your access…」+「Confirming automatically. No need to purchase again.」；恢复待确认「Restore started. Confirmation will retry automatically.」+「Once confirmed, the active membership page opens automatically — no need to restore or purchase again.」；Ask to Buy「Purchase pending approval」+ `Dismiss` 提示关闭不会取消请求。后台提交重试 + `GET /v1/membership` 轮询，服务端 active 即自动 PLUS 并显示一次性横幅「Welcome to Keel Plus」/「Membership restored.」。
- **PLUS 页（v4 hero）**：`PLUS` 徽标 +「会员已生效」+ 金色「Plus 会员 / Plus membership」+ 既有 `lede`（跨端只读同样保持金色 PLUS 活跃 hero + 当前订阅卡 + 渠道说明，不出现免费版/升级标题/方案/订阅/恢复/管理/切换）+ 当前订阅卡——当前方案（Annual · 12 months / Quarterly · 3 months）、具体到期时间 `YYYY-MM-DD HH:mm`（本地时区 + 时区标注，与 Settings 根页/账号块/管理弹层同一 helper；Settings/账号块省略时区但保留日期时分）+ 辅助剩余时长（天/小时/分钟）；自动续订状态：`autoRenew=true`「Auto-renewing」、`false`「Auto-renew off」、未知**不显示任何 pill** 且底部使用通用说明「Renewal and cancellation are managed by the App Store.」；`Manage subscription` 打开管理弹层（当前方案、具体到期、说明、`Manage in App Store`、`Close`；`autoRenew=false` 用关闭变体文案；不提供站内取消/降级/重新开启）。PLUS 页**永不出现**订阅按钮、同档方案卡/同档切换、恢复购买；仅一个异档变更入口：「Change plan」卡（年度→ `Switch to quarterly — US$105.99`；季度→ `Switch to annual — US$359.99`）+ Apple 订阅组规则说明。点击后系统订阅页→返回仍显示 PLUS 当前卡 + 同步卡「Switching to Annual. Syncing your access…」/「Switching to Quarterly. Syncing your access…」；取消/支付失败/最终失败回原方案 PLUS。降级延后生效（服务端只读 `pendingProductId` 驱动，无本地 marker）显示「Plan change requested · Pending」+ 具体生效时间 + 底部纯提示行（非按钮、无边框底色/触控高度；zh-Hans「无需再次操作，到期后自动生效。」/ en「No further action needed — applies automatically when the current term ends.」，12px/1.5/500 `--text-muted`，`pendingPlanChangeHint`；2026-12-25 取代原禁用按钮「Change pending」）。
- **恢复购买**：仅 FREE 文字入口。认证中显示 `Restoring…` 禁用、方案卡禁用与 Apple 账户验证预期小字；取消系统认证静默回 FREE（无提示/无报错）；成功 → PLUS +「Membership restored.」；服务端已 active 无新交易 → PLUS +「Membership active.」；无购买 → FREE +「No purchases to restore.」；503/超时/429 → PROCESSING「Restore started. Confirmation will retry automatically.」；网络失败/409 → FREE + 对应错误。
- **异常与边界**：CHECKING 失败（无缓存）显示 `CHECKING` +「Couldn’t check membership status. Check your connection and try again.」+ `Try again`，不显示 FREE/方案/订阅；400 校验失败与 409 账号冲突显示对应错误并停止重试该交易（409 恢复入口仍可用）；到期/退款/撤销自动回 FREE + 中性提示「Your membership has ended. You can subscribe again.」（不用红色）；离线禁用购买/恢复并说明；Web/桌面只显示状态与说明。
- **语言与主题**：原型会员页支持英文 / 简体中文（侧栏 `Language` 切换）与深色 / 浅色（`Theme` 切换），文案与 [membership-hifi-20261220.md](membership-hifi-20261220.md) §4 逐字一致；徽标 `FREE / PLUS / PROCESSING / CHECKING` 不本地化。价格取 `displayPrice`，原型占位 `US$359.99 / US$105.99`，不写死在文案逻辑中。
- **平台**：iOS 购买走 StoreKit 自动续订订阅 / 恢复走 `AppStore.sync()` / 管理打开系统订阅管理页；Android 走 Play Billing；Web/桌面不提供购买入口（2026-12-16 收窄），会员页只显示状态。Android 产品口径见产品需求 10.9（自动续订订阅，2026-12-16 定稿）。
- 非会员徽标使用中性色；Brass 仅用于 PLUS 身份、价格、选中态、当前方案与到期关键值；主操作与同步态用 Signal；错误用 Danger；到期不用红色。购买中、失败、恢复失败、无可恢复项、网络错误都不得伪装成功。

### 4.7 头像与昵称

> 2026-12-16 口径：预置头像池 144 个（96 表情 + 48 风景），默认头像由 canonical 地址派生；不做上传、相册、拍照或头像商店。完整规则见 [头像与昵称显示](../product/avatar-and-profile.md)。

```mermaid
flowchart TD
  S[ST-00 Settings] --> A[ST-01 Account]
  A -->|Tap name → Save| N[本地保存；随下一条消息携带]
  A -->|Tap avatar → 网格选择 → Done| P[本地保存预置头像；随下一条消息携带]
```

- Account 身份卡：头像 + 昵称并排；头像是预置头像或地址派生的默认头像，点按打开预置头像选择器（Emoji / Scenery 两栏、4 列网格、Shuffle、Done）；昵称点按进入编辑，Save 后本地即时生效，不常驻输入框。
- 地址独立成块：完整地址（canonical `kl1…`，界面大写）+ Copy / Show QR 小按钮；DANGER ZONE 分组内导出恢复短语在上、退出登录居中、删除账号最后（未登录时隐藏退出登录行）；不再设独立 EXPORT 分组或导出钱包私钥入口，危险区只保留一句后果说明。
- 默认头像 = `SHA-256(canonical 小写地址)` 前 8 字节大端 u64 `% 144`；所有查看者与重装后一致，改昵称不影响头像；不使用剪影或首字母色块。
- 昵称自由输入：trim 后 1–24 个 Unicode 标量，禁止控制符与行/段分隔符；无昵称（老数据）统一回退短地址（前 12 + `…` + 后 5），不使用「你 / You」。
- 昵称与头像随每条消息的加密信封携带，服务端不存储、无单独资料事件；双方互发消息后互相可见，联系人收到下一条消息时更新；离线可改，下次联网发送时携带。
- 预置头像非 UGC，零审核零举报；不做资料完成度提示或「头像已更新」通知。

### 4.8 审核演示模式

```mermaid
flowchart TD
  B[演示包启动] --> D[顶部显示 DEMO 标识]
  D --> CH[CH-00 示例会话]
  DBG[内部调试入口（不进 Settings / About）] --> DM[ST-09 Demo mode]
  DM -->|Restart demo| O[OB-01]
  DM -->|Reset demo data| CH
  DM -->|说明| NOTE[示例身份、仅本地、可重置]
```

- 演示标识必须可见；不设置只有审核员能触发的隐藏功能（App Store 2.3.1）。
- 审核笔记需解释 E2E、服务端不可读、举报为地址级且仅记录分类（不收集消息内容/ID/明文）、禁言或封禁表现为通用发送失败、拉黑即时生效且双向拒发、解除立即生效。
- 演示数据不含真实地址、消息、密钥或令牌。

### 4.9 媒体：图片与语音（阶段一，Chat Quiet Dock）

```mermaid
flowchart TD
  C[CH-02 Chat] -->|非会员点 + / 麦克风| G[会员门槛说明弹窗（iOS 可查看会员方案→会员页；Android/桌面平台说明+关闭）；不进入选择器/录音]
  C -->|会员点 +| A[CH-09 Attach photo sheet]
  A -->|Photo library| P[CH-09a Choose photos（系统照片选择器 PHPicker / Photo Picker，无相册权限、不占权限行、不弹系统权限）]
  P -->|选 1 张 Preview photo| V[CH-10 Preview]
  P -->|选 2–9 张 Add N photos to send| U[多张图片气泡入队：各自 Sending N% + Cancel]
  V -->|Send photo| U2[图片发送中：Sending N% + Cancel]
  U2 -->|成功| I[图片气泡 → CH-11 MediaViewer]
  U2 -->|失败| F[Upload failed + Retry]
  U2 -->|取消| C
  A -->|Take a photo| CAM{相机权限}
  CAM -->|已允许| V
  CAM -->|未决定/拒绝/受限| SYS2[系统弹窗 / permission-blocked] --> V
  C -->|会员按住麦克风| R[录音 rec-panel：时长 + Release to send / Slide up to cancel · 1:00 max + Cancel]
  R -->|松手| VS[语音发送中 → 语音气泡]
  R -->|上移 60px 后松手 / 点 Cancel| X[取消，不发送]
  C -->|收到图片/语音| D[加载占位]
  D -->|完成| OK[可查看 / 播放]
  D -->|失败| RF[加载失败 + Retry]
```

- 入口：composer 左侧 `+`（`Attach photo`）与输入 pill 内嵌麦克风；请求被接受前不可用；非会员可见但禁用（虚线边 + Brass 会员点），点击不打开相册/相机、不开始录音，统一打开说明型会员门槛弹窗（2026-12-21 方案 A 已确认）：iOS FREE 为「需要 Plus 会员 / Plus membership required」+「接收消息和发送文字永远免费。发送图片或语音消息需要 Plus 会员。」+「可在会员页选择方案或恢复购买。」+「查看会员方案」/「暂不」，主 CTA 关闭弹窗 → 切设置 Tab 并打开会员页；Android/桌面同标题/正文 + 既有 `androidNote`/`desktopNote` + 单一「关闭」，无购买 CTA/恢复/价格/跳会员页；弹窗不加载商品、不发起购买/恢复。旧 C-8「iOS 直达付费墙 / Android·桌面 Members only 提示 + `membersOnlyTitle/Body` inline notice」口径已由方案 A 取代，`membersOnlyShort` 保留用于 composer 锁标记/短 toast，详见 `ui.md` §6.3 与 `membership-paywall-review-20261221.md`。购买、恢复、管理统一在 Settings → Membership。接收方不受限制。
- **Attach photo sheet**：`.sheet-dock` 标题 `Attach photo` + Close；`Photo library`（副标题 `JPEG, PNG or WebP`）与 `Take a photo`（副标题 `Camera`）；底部隐私说明 `Photos up to 10 MB, up to 9 per send. Server copies are deleted 7 days after sending, or sooner once the recipient confirms receipt.`。`Photo library` 直接打开系统照片选择器（PHPicker / Photo Picker），不查询/请求相册权限、无 `permission-blocked` / `system-settings-demo` 流程、不占权限中心行；`Take a photo` 与录音在真正使用时检查相机/麦克风权限：未决定弹 `system-permission`，已拒绝/受限弹 `permission-blocked`（标题 + 说明 + 系统路径 + `Open Settings` / `Not now`），`Open Settings` 打开 `system-settings-demo`（模拟返回有权限 / 无权限），返回后重检并继续原动作。
- **Choose photos**：说明 `Up to 9 images per send`；文件行 `.dock-option` 多选（选中 `.selected` + ✓ + `aria-pressed="true"`）；不合法文件（>10 MB 或非 JPEG/PNG/WebP）与超过 9 张就地 `--danger` `role="alert"` 报错且不选中；未选禁用主按钮；1 张 → `Preview photo`；2–9 张 → `Add N photos to send`，按序加入发送队列并 toast `N photos added to send queue`。
- **Preview**：单图宽预览 + 名称/大小行 + `Send photo` + `Cancel` + 同一隐私说明；无选中草稿显示 `No photo selected.`；发送后生成图片气泡（`Sending N%` + 进度条 + Cancel；失败 `Upload failed` + Retry；接收侧失败 `Couldn’t load image` + Retry）。单张 ≤10 MB（按明文计量）；首期格式 JPEG / PNG / WebP（**2026-12-07 已确认**）；发送前统一转 JPEG 并压缩（口径见 `ui.md` §2.10）。
- **MediaViewer**（CH-11）：全屏 `.image-full`，顶栏关闭（文档口径统一 `×`，无障碍标签 Close；原型当前为 `←`）+ 标题 `Photo` + 多图计数 `1 / N`；`viewer-stage` 捏合/滚轮缩放、双击 1x↔2.5x、1x 横滑分页（按实现 `viewerPaging.ts stepIndex` clamp、两端禁用；原型当前取模循环列跟随调整）；`viewer-meta` 文件名/大小（NL-3 起有 `MessageAttachment.filename` 显示文件名，无则 `Photo` 标签 + `plaintextSize` 格式化大小展示）；多图时 `Previous photo` / `Next photo` 44 按钮 + `1 of N`；`viewer-hint`（多图 `Pinch to zoom · Swipe to browse`，单图 `Pinch to zoom`）与 `viewer-note` 查看器隐私说明（服务器副本句，独立键 `chat.viewerPrivacyNote`；不复用含 Photos 上限的 Attach 说明）；状态：加载/发送中 `Downloading…`、失败 `Couldn’t load this photo.` + Retry、不可用 `This media is no longer available.` + Close。阶段 2 已落码（`useDialogFocus`、焦点归还缩略图、`.viewer-notice` 底部安全区且渲染在 `.viewer` dialog 根内使 Retry 在焦点陷阱内、`viewer-note` 用 `chat.viewerPrivacyNote`），已按 Vera 首轮评审返修，Vera 复核通过（2026-12-17）。
- **录音**：采用**按住录音**，松手发送、上滑 ≥60px 取消，另有 `Cancel` 按钮非手势替代；rec-panel 显示脉冲圆点、时长、`Release to send` / `Slide up to cancel · 1:00 max`；取消态边框/主行/进度条转 `--danger`、主行 `Release to cancel`、无次行、圆点不闪；最长 1:00 到限自动发送并显示 toast `1:00 limit reached — sending` /「已达 1:00 上限，正在发送」（C-14 实现 territory 落码 `chat.recordingLimitReached`，Vera 复核通过（2026-12-17））；短于 1 秒按误触取消。首期编码 M4A / AAC（**2026-12-07 已确认**）。语音气泡显示时长、播放/暂停、进度；失败 `Voice unavailable` + Retry；发送中显示 `Sending…`。
- **语音输出通道**（2026-12-16 调研定稿，详见 [`voice-output-routing.md`](voice-output-routing.md) 与 `ui.md` §2.10）：手机默认听筒；播放中气泡尾部出现扬声器/听筒切换按钮（图标示当前生效通道，`aria-pressed`，命中区 ≥44）；离开耳朵保持听筒不自动外放（用户选扬声器后离开恢复扬声器）；未播放的收到语音右上角显示 Signal 色未播放点，首次点按清除（正式实现本地持久化，原型会话内演示）；侧栏 Media states 的 `Headphones`（外部耳机）、`Near ear`（贴耳遮罩/熄屏）、`Silent mode`（外放静音提示）三个模拟开关配合 Voice bubbles 演示 earpiece/speaker/headphones/静音/贴耳自动切回听筒与播完复位。
- **权限**：相机/麦克风在真正使用时检查并触发系统授权弹窗；被拒/受限给 `permission-blocked` 引导（平台系统路径 + `Open Settings` / `Not now`），未授权前不进入预览/录音；相册始终使用系统照片选择器（PHPicker / Photo Picker），不请求整库权限；返回前台重检后继续原动作（语音回到输入区提示「按住录音」，不自动开始）；会员门槛先于权限。
- 媒体与消息同一 7 天 TTL；接收方 `media_ack` 后服务端立即删除。聊天内只说明一句，不展示加密/转码细节（Attach/Choose/Preview/Viewer 的 `.dock-note` / `.viewer-note` 即该说明）。
- `media_upload` / `media_download` / `media_ack` / `media_cancel` 为契约 v3，已于 **2026-12-07 冻结并已进契约**（4 命令 + 2 事件）；core 与服务端已实现（S6，2026-12-12），原型只演示 UI 状态；`CONTRACT_VERSION` 现为 5（2026-12-16；S0a 冻结于 4）。
- 阶段一不做视频、文件、实时音视频；视频与文件归阶段二。

### 4.10 App permissions（通知 / 网络 / 录音与麦克风 / 相机 / Face ID；2026-12-22 重设计定稿）

> **2026-12-22 权限重设计（主 PM 转用户最终定稿，设计定稿 v4；覆盖旧 Q11 权限设置列表页）**：`keel.permissionGuide.v1` 单条 `{version:1,address,state:"pending"|"completed",updatedAt}`，仅创建/导入成功（`Onboarding.onComplete`）写/保留同地址 pending，仅同地址 pending 首次进入空聊天列表触发一次；完成写 completed 永不重复；已有身份无 pending 不触发；中途中断保留 pending，下次同地址从 probe1 恢复（不持久化半途阶段）；擦号/删号/清应用数据显式删除，损坏 JSON 视为无标记并覆盖修复；无任何自定义权限列表页/自绘通知说明页，probe1 成功或失败均进入 notify（仅通知未询问且可请求经 D31 门控直接弹系统通知权限授权弹窗，能力缺失回退平台通知请求；其余静默跳过并写 D31 处理态；30 s deadline 超时重读后按 notifySource 分叉：probe1Ok→done 写 completed，probe1Fail→probe2；迟到结果忽略）；`networkGuide` 仅前往设置返回 true 后置 `settingsReturnPending`，下次 active 复检一次（成功→done，失败留页）；引导期零权限提示/零检查；相册/麦克风/相机使用中再检查（相册走系统照片选择器，不占行、不请求整库权限）；废止 `OnboardingNetworkPrompt` 与 `cellularData` 判定。**Q9**：App permissions 双端新增无状态纯跳转「网络 / Network」行（位于新消息通知之后、录音与麦克风之前；右侧主文案「前往设置 / Open Settings」+ chevron，状态列不渲染；点击 `openAppSettings("app")`；单飞、失败可重试、返回不读状态）。**Q10**：所有权限行统一二态「已开启/未开启」（含 Face ID 二态 + 管理）。**最终流程**：删除统一检查权限设置列表页；probe1 成功/失败均→系统通知权限弹窗(D31；未询问可请求才弹，其余静默跳过)→成功：done 写 completed / 失败：probe2→成功：done 写 completed / 仍失败→「开启网络访问」界面（前往设置返回成功/重试成功/稍后/系统返回关闭→done 写 completed）；麦克风/相机/相册只用时弹系统授权。**相册行删除**：权限中心无相册行/相册说明行。完整规范见 [`permission-redesign-ui-20261222.md`](permission-redesign-ui-20261222.md)、[`permission-redesign-20261222.md`](permission-redesign-20261222.md) 与高保真 [`permissions-hifi-20261220.html`](permissions-hifi-20261220.html)。

```mermaid
flowchart TD
  S[ST-00 Settings → General → App permissions] --> P[ST-10 权限中心：所有权限行二态 / 网络无状态跳转 / Face ID 二态+管理]
  P --> T{点击行}
  T -->|Notifications 未开启| D31{内部状态}
  D31 -->|notDetermined 且可请求：有 push 能力| D31P[经 D31 门控 push_set_enabled → 系统通知权限请求并同步 push.enabled]
  D31 -->|notDetermined 且可请求：能力缺失| REQN[platform.requestPermission notifications]
  D31 -->|denied / restricted / unknown / 不可请求| OS[openAppSettings notifications → 系统通知设置]
  D31P --> RECHECK[重检并就地刷新]
  REQN --> RECHECK
  OS --> RECHECK
  T -->|Network（无状态）| NET[openAppSettings app → iOS App 设置页 / Android 应用详情页；不读状态]
  T -->|Camera / Mic Not asked + canRequest| REQ[platform.requestPermission → OS 系统权限请求]
  REQ -->|允许 / 拒绝 / 取消| RECHECK
  T -->|Camera / Mic Denied / Restricted / Unknown / 不可请求| OS2[openAppSettings app → iOS 本应用设置页 / Android 应用详情页]
  OS2 --> RECHECK
  T -->|Allowed| DONE[只读展示]
  T -->|Face ID Manage| LOCK[Settings › Lock & password]
```

- 入口：Settings（1）→ General → App permissions（1）= 2 次点击；General 仅余 Appearance、Storage & data、App permissions 三行；根页无 Notifications 行/行值/子页。页面标题与行名一致为 App permissions。
- 权限行固定顺序（普通列表：图标 + 权限名 + 状态/动作文字；可操作行带 chevron；无 legend/footnote/胶囊/自造标签/普通行副文案）：
  - iOS：Notifications（新消息通知，二态）→ Network（网络，无状态跳转）→ Recording & microphone（录音与麦克风）→ Camera（相机）→ Face ID（仅支持设备，只读状态 +「管理」并跳 Lock & password，不调用认证）。
  - Android：Notifications → Network → Recording & microphone → Camera；不渲染 Face ID。
  - 双端均**无相册行/相册说明行**；相册走系统照片选择器（PHPicker / Photo Picker），不查询 `getPermission("photos")`、不请求整库权限。
- 状态文字：
  - 所有权限行统一二态：`已开启 / On`（已允许，只读）或 `未开启 / Off`（其余全部内部状态，可点）；不显示「已允许/未询问/已拒绝/受限/未知」等系统术语。
  - 网络行：**无状态列**；右侧主文案 `前往设置 / Open Settings`（accent-ink 动作文字）+ chevron；名称下 12px muted 路径副文案（iOS：在 设置 → 蜂窝网络 → Keel → 无线数据 中调整，待真机核对；Android：在系统应用设置或流量使用中调整，因机型而异）。
  - 相机/麦克风/Face ID 同样只显示二态；Face ID 保留「管理」入口；状态只用普通文本，不使用胶囊/图标状态；行内无 switch；`limited` 仅契约兼容保留，不渲染。
- 整行点击：
  - Notifications 未开启按内部真实状态：`notDetermined && canRequest` 且 push 能力可用 → D31 门控 `pushPrompt.setEnabled(true)` / `push_set_enabled`（不绕过）；能力缺失 → `platform.requestPermission("notifications")`；`denied/restricted/unknown/不可请求` → `openAppSettings("notifications")`；已开启只读。
  - Network：`openAppSettings("app")`（iOS Keel App 设置页 / Android 应用详情页 `ACTION_APPLICATION_DETAILS_SETTINGS`）；单飞、false/抛错行内错误可重试、返回不读状态；不新增契约/桥/权限读取。`networkGuide`「前往设置」沿用 `openAppSettings("network")`，双端与 `"app"` 落同一页面、文案一致。
  - Camera/Microphone：`notDetermined && canRequest` → `platform.requestPermission(kind)` 系统权限请求（仅用户点行触发，不自动连弹）；其余未允许/不可请求 → `openAppSettings("app")`；已允许只读；不承诺直达单权限开关，禁用私有 URL。
  - Face ID：「管理」→ Lock & password；不弹认证。
- 返回前台自动重检相机/麦克风/通知状态并就地刷新（网络行不读状态）；功能入口返回且已允许时继续原待办（拍照/录音继续；语音回输入区提示「按住录音」，不自动开始）。
- App permissions 页不设应用级通知开关或分区；D31 强/弱提示变体（强提示底部弹层；弱提示 undetermined / denied iOS / denied Android 冷却后重试）见高保真 §4，所有申请走 D31 门控；统一检查已处理通知后聊天列表不再重复弹强/弱提示。**2026-12-23 口径**：新建/导入身份首次进入 Chats 的统一检查 `notify` 直接自动触发系统通知权限框，强提示仅保留为无 `pending` 引导标记时的运行期/兜底提示。
- 会员门槛先于权限：非会员点媒体入口打开统一会员门槛说明弹窗（iOS FREE 说明 +「查看会员方案」→ 关闭弹窗 → 设置 Tab 会员页 /「暂不」；Android/桌面同文案 + `androidNote`/`desktopNote` +「关闭」；无购买/恢复/价格/商品加载），不进入系统权限流程。旧「Members only」toast/inline notice 口径由 2026-12-21 方案 A 取代，`membersOnlyShort` 保留用于锁标记/短 toast。

### 4.11 会话列表（CH-00）

```mermaid
flowchart TD
  A[解锁 / 首启完成] --> B{Chats 列表}
  B -->|有会话行| R[ready：按最近活动倒序]
  B -->|无会话行且无请求| E[empty：New chat + Share your address]
  B -->|无会话行但有请求| ER[请求入口 + 空态（New chat + Share your address）]
  B -->|拉取中| L[loading：骨架]
  B -->|NETWORK / INTERNAL| X[error：Retry + 错误编号]
  R -->|点会话| C[CH-02]
  R -->|点 Message requests| Q[CH-01]
  R -->|页头 New chat| N[CH-03]
  E -->|New chat| N[CH-03]
  E -->|Share your address| AC[ST-01 Account 既有 Copy / Show QR]
  R -.->|push-wake| K[checking：保留列表 + 一行提示]
```

- 入口：首启完成后进入；解锁后回到锁定前的页面；底部 Chats tab；再次点击 Chats tab 回到本页。页头右侧为 Lock now 与 New chat 主操作，无返回箭头。
- 空态：`No conversations yet` + 机制说明 + 主操作 `New chat`（进入 CH-03 子页）+ 次操作 `Share your address`（进入账号页既有 Copy / Show QR 入口，返回 CH-00 空态）；空态不显示完整地址或二维码。
- 排序：已接受会话与发送方待接受会话按最近活动（最后消息或请求发送时间）倒序；收到或发出新消息后置顶。未接受的陌生请求不进入本列表。2026-12-22：置顶会话固定在最上（置顶组活动倒序），普通组无标题，已折叠会话默认收在底部折叠组（展开态仅本次运行内存）；置顶与折叠互斥；空组不占位。
- 行构成：头像（预置头像或地址派生默认头像，40px）、昵称（13px/600，无昵称用短地址；未读行 700）、时间（11px muted 右对齐）、未读数（18×18 / 10px/700）；昵称旁可带 `Pending` 或 `Request expired` 徽标。**不显示任何消息内容、片段或投递/已读状态**：有未读时第二行固定 “New message”（预览 12px，未读 `--ice`），无未读只显示时间（2026-12-10 确认）；空态正文 14px muted。列表只显示请求状态（`Pending` / `Request expired`），投递状态只在聊天页。**2026-12-22**：手动标为未读为例外——signal 圆点 + 固定副文案「标为未读 / Marked as unread」；折叠组内真实未读为圆点 + 「新消息」弱化行（不显示消息内容）。
- 视觉与卡片语言（2026-12-17 裁定）：`.chats` 纵向 flex + gap 12，页头/内容统一 16px 同轨，行全宽、内距 16px、分隔线通栏、首行无顶线；请求入口 `.request-banner`、错误卡 `.chats-error`、检查条 `.refresh-strip` 统一 Settings 卡片语言（`border: 1px solid --line`、`--card` 底、radius 14/12；`request-banner` strong 13/650、`Review ›` 为 `--ice`；错误卡 padding 16、strong 16/650、hint 11px、错误引用 10px `--muted`）；骨架高 64px、圆角 12。基础 `.badge` 9px/600 / letter-spacing .06em；`.tab-label` 统一 11px；`.settings-group-head` 保持 11/600 大写 Signal。
- 未读：真实未读出现在行内数字与 Chats tab 数字；打开会话清零；数字封顶 99+（**2026-12-08 已确认**）。**2026-12-24 覆盖**：iOS 应用图标显示完整未读数字角标（原始整数不自行封顶，系统可截断；前台权威 + 后台 NSE 本地账本，Android 不写角标，见 [push-v1-draft §3.1a](../contract/push-v1-draft.md)）。**2026-12-22**：手动标为未读为 signal 圆点 + 固定「标为未读 / Marked as unread」，不计 Chats tab 数字；折叠组内真实未读计入折叠组头聚合（只统计折叠组内真实未读，手动未读不计入），不计 Chats tab 数字；Chats tab 数字仅统计非折叠真实未读 + 待处理请求。
- 消息请求入口：固定在列表上方，仅当待处理请求数 > 0 时显示；显示数量并进入 CH-01；过滤折叠的请求仍计入入口数量（**2026-12-08 已确认**）。
- 待接受请求：发送方行显示 `Pending`（Signal 青绿状态色：`--signal` 字 + `--signal-dim` 底 + 42% 青绿边；非 Brass），不提供取消；requested 且最后一条消息 expired 时徽标改为 `Request expired`（中性色 `--line-strong` / `--card-2`，同级样式、无新图标）；首条只允许文字；附件入口在会话内禁用。Brass 仅会员相关，常规界面无 Brass。
- 交互：会话行支持左滑四动作（置顶/未读/折叠/删除；左滑/全滑不直接删除，删除必须确认弹层）与长按/右键/键盘底部动作面板（2026-12-22；Pending/expired 行不支持）；不做行内常驻更多菜单、搜索、悬浮按钮、滑动拉黑/忽略关系；不做下拉刷新（2026-12-10 Q7 例外：下拉仅重拉头像/昵称资料缓存，不重拉消息、不改未读、不显示骨架；本轮原型未实现该手势）；错误只提供 Retry。历史口径（2026-12-21 前）：行只点击进入，不做滑动、长按、行内更多菜单。
- 错误：`NETWORK` 可重试（离线时 Retry 仍走重连探测，顶部连接横幅同步提示）；`INTERNAL` 显示错误编号/引用；已有缓存列表刷新失败时保留列表 + 错误/连接提示，仅无缓存冷启失败显示整卡错误。原型以 `NETWORK` 展示错误卡，`INTERNAL` 共用同一布局并显示编号。
- 数据来源：`conversations_list` 提供未读数、最后活动时间与 pending 状态（列表不再需要内容摘要）；`requests_list` 提供请求计数（或由 `conversations_list` 一并返回，待契约确认）；`conversation_mark_read` 清零未读；`profile_get` 取昵称与头像。契约待决：`ConversationSummary` 的最后消息摘要字段与 `MessageRequest.preview` 是否保留，只记录、不改冻结契约。
- 7 天过期：未处理请求 7 天后由请求列表移除，入口计数减少；发送方会话行在最后一条消息 expired 时显示 `Request expired`（不再显示 `Pending`）；发送方可经 New chat 重新发起新请求（受全局限流，CH-01/协议负责，CH-00 不展示首条内容），不可 Retry 原消息。
- 桌面端：同一列表单列，左侧栏导航；不改变行操作与层级。

### 4.12 出站消息状态（聊天页）

| 状态 | 正式文案（en / zh-Hans） | 表现 | 操作 |
|---|---|---|---|
| 发送中 | Sending… / 发送中… | 常规状态文字 | 等待 |
| 已发送 | Sent / 已发送 | 常规 | — |
| 已送达 | Delivered / 已送达 | 常规 | — |
| 未送达 | Not delivered / 未送达 | 错误色状态文字 | Retry |
| 已过期 | Expired / 已过期 | 克制灰色，无图标、无强调 | 无 Retry；不可重发原消息（可经 New chat 新发请求） |

- 五态只出现在聊天页出站消息行；会话列表只显示请求状态（`Pending` / `Request expired`），不显示消息投递状态。
- 原型侧栏 “Message statuses” 会把五态注入 alice 会话。原型为英文稿，只呈现 en 文案；正式文案随系统语言 en / zh-Hans（见 i18n 词条，如 `chat.sending` / `chat.expired`）。

### 4.13 消息内地址与链接 → 确认面板 → 打开 / 预填（2026-12-25 草案）

```mermaid
flowchart TD
  M[CH-02 消息正文/媒体 caption] -->|行内完整地址单击| AP[地址确认面板：完整地址 + Send message / Copy address + Cancel]
  M -->|行内显式 http(s) 链接单击| LP[链接确认面板：完整 Host + 完整 URL + Open / Copy link + Cancel]
  M -->|长按 450ms / 右键| MM[CH-05 Message menu：仅 Copy]
  AP -->|本人地址| OWN[只显示 Copy address + Cancel + 本人地址提示]
  AP -->|Copy address| CP[复制 canonical 小写地址 + Toast]
  AP -->|Send message 已有可见会话/本地拉黑命中| OPEN[关闭面板并直接打开 CH-02]
  AP -->|Send message 未知地址（含 hidden_at/入站 pending 已知遗留）| NC[CH-03 Step 1 预填完整地址：用户 Continue 校验 → 写首条 → Send request]
  NC -->|Send request 命中拉黑| BLK[CH-03 Step 2 沿用 newChat.blocked / blockedOwn]
  LP -->|Open| EXT[core.openExternal；失败保留面板 + Copy 兜底]
  LP -->|Copy link| CL[复制解析后 href + Toast]
```

- **识别与校验**：仅两类——完整 `kl1…` 64 字符地址候选与显式 `http://`/`https://` 链接；截断、省略号、`keel://`、URL 内片段、裸域名、`www.` 与非 http(s) 保持纯文本。地址候选结束边界：候选后若紧跟 `[A-Za-z0-9_./:@?&=+~%\\-]`（含另一个 `.`）拒绝，单个 `.` 仅后接结束/空白/普通句末分隔标点才允许（`A./path`、`A._`、`A..`、`A.@` 整段纯文本；`A.` 文末、`A. Ok`、`A.,`、`A.。` 候选 + 标点留文本；A = 64 位地址）；经 `core.addressValidate` 异步校验 canonical，失败/缺命令/异常 fail-closed 纯文本。链接候选在第一个空白/控制字符/结束处终止；`<` `>` 反引号与 CJK/全角标点/全角引号作为正文安全分隔符中止候选；ASCII 单/双引号不作中间终止仅尾部剔除、内部保留并归一化（例：`https://example.com/search?q=don't` 完整识别；`https://example.com/a，b` 在 `，` 处结束）；`new URL()` 校验并剔尾标点、拒绝空白/控制字符/无 host/userinfo。
- **行内与手势**：收发双向正文与媒体 caption 统一 `<MessageText>`；行内 token 为 `button role="link"`；单击只开面板，不直接打开/发送/复制；长按 450ms 仍打开 CH-05 并抑制随后的单击。消息气泡保持不可选，确认面板内 `.message-link-value` 可选中。
- **面板**：Quiet Dock 底部面板，接入 `useDialogFocus`（默认焦点 Cancel、Tab 陷阱、Esc/系统返回关闭、关闭后焦点回 token、遮罩不关闭）；完整地址不截断可换行，链接必须显示完整 Host（IDN punycode）与完整 URL；地址/链接文案与 Toast 见 [message-links-copy-20261225.md](message-links-copy-20261225.md)。
- **地址去向**：当前会话/已有可见会话（`core.conversationList()`）或本地拉黑命中（`core.blockList({localOnly:true})`）直接经 `openChat` 打开既有会话（拉黑由既有 `blockedNotice` 处理，面板不显示 blocked 文案）；`hidden_at` 本地隐藏会话与入站 pending 无本地只读列表接口（`requestList()` 为联网命令，本轮不调用），按未知地址进 CH-03 Step 1 预填（列为已知遗留/后续项），不自动 lookup、不自动发送、不自动加联系人；被拉黑只在发送请求时就地沿用 `newChat.blocked` / `newChat.blockedOwn`。
- **链接去向**：Open 只调用 `core.openExternal`，禁止 `<a href>` / `window.open` / 直接导航；失败保留 Copy 兜底；不记录 URL 到日志/埋点。
- **点击预算**：消息内地址单击（1）→ `Send message`（1）→ 已有会话直接打开 / 未知地址到 CH-03 预填；链接单击（1）→ `Open`（1）或 `Copy link`（1）；长按 Copy 仍为 1 点击 + 长按。

### 4.14 自动解密消息与延迟解密信封（2026-12-26，契约 v16）

```mermaid
flowchart TD
  S[ST-00 Settings → Security] -->|Auto-decrypt messages 整行 switch，默认开启| SW{切换保存}
  SW -->|成功| CLR[清空全部明文内存缓存；ChatScreen 关菜单/查看器/清焦点并重载；Requests 清已展开集合并重拉]
  SW -->|失败| SFAIL[保留原值 + Couldn’t save. Try again.]
  C[CH-02 Chat] --> DEC{设置已加载且开启?}
  DEC -->|是| PLAIN[普通消息气泡：既有正文/长按 Copy/媒体/链接]
  DEC -->|否：关闭或读取失败| ENV[中性加密信封 idle：Encrypted message / Tap to show]
  ENV -->|点按 / Enter / Space| BUSY[busy：Decrypting…，aria-busy/aria-disabled，120ms spinner]
  BUSY -->|成功，写内存缓存| PLAIN2[原位显示气泡；焦点移到 .msg]
  BUSY -->|可重试失败/超时| ERR[error：Couldn’t show this message / Tap to try again]
  ERR -->|点按重试| BUSY
  BUSY -->|NOT_FOUND / INVALID_INPUT| UNAVAIL[unavailable 静态卡：This message is no longer available.]
  BUSY -->|VAULT_LOCKED/锁屏竞态| ENV
  PLAIN2 -->|硬锁/软锁/登出/删号/过期/本地删除/拉黑/开关切换| CLEAR[清空全部或对应 peer/消息缓存]
  PLAIN2 -->|离开会话/切 tab/短暂后台| KEEP[保留缓存明文]
  R[CH-01 请求卡] -->|关闭/读取失败且 previewMessageId 非空| RENV[紧凑加密信封]
  RENV -->|点按揭示成功，写内存缓存| QUOTE[6 行截断引文；焦点移到引文容器]
  F[过滤折叠 request.filtered] -->|Show| SHOW{自动解密开启?}
  SHOW -->|是| PREV[展开 preview 引文]
  SHOW -->|否| RENV
  L[app-locked / soft-locked / loggedIn:false / 擦除] --> CLEAR
```

- 设置入口与状态：Settings → **Security** 固定 4 行顺序 Lock & password → **Auto-decrypt messages** → Disappearing messages → Blocked accounts；Auto-decrypt messages 为整行 `role="switch"` + `aria-checked`，默认开启，不设 Save 按钮；读取中/保存中 `disabled` + `aria-busy`，行说明与错误显示在 Security 组卡片下方，错误优先级 `saveFailed > readFailed`；读取失败按关闭处理且可显式切换保存恢复；旧 `autoDecrypt` 忽略（旧文件缺新键默认 true）。（2026-12-26 v16）
- 会话信封（CH-02）：关闭或设置读取失败时，非占位/非 `undecodable` 消息渲染中性加密信封卡（`.msg-envelope`，单一按钮、无气泡尾巴、无嵌套交互、44/48 命中区）；标题/提示按 `chat.envelope.*`（idle `Encrypted message` / `Tap to show`，busy `Decrypting…`，error `Couldn’t show this message` / `Tap to try again`，unavailable `This message is no longer available.` 静态非按钮）；不显示正文、媒体类型、附件名或 caption。`aria-label` 按方向/忙碌/错误，live region 播报已显示/失败/不可用，spinner 延迟 120ms 且 reduced-motion 关闭动画。
- 揭示：点按/Enter/Space 调本地 `message_reveal({ address, messageId })`；成功写入 JS 进程内存缓存并原位替换为普通气泡，焦点移到 `.msg`（回退行）；`NOT_FOUND`/`INVALID_INPUT` → 静态不可用；可重试错误/15s 超时 → error 态可重试；`VAULT_LOCKED` → 丢弃回 idle；epoch 变化丢弃在途结果。接受的关系下入站/出站文本/媒体行可揭示；请求关系（requested）仅当前最新入站文本 preview 行且 `messageId==previewMessageId` 可揭示，其余一律 `NOT_FOUND`（不泄露存在性）；命令只读、不写 DB/状态/日志、不触发网络或媒体下载。
- 信封态隔离：不渲染 `.msg` 气泡，因此不响应长按/右键/Context Menu（无 CH-05 菜单）、无 Copy、无消息内地址/链接、无媒体/语音播放或预览控件；揭示成功后恢复全部既有交互。揭示后若内层类型未知，渲染既有 `.msg.system.msg-unknown` + `chat.unknownMessage` 系统提示（不退化为空泡/菜单目标）。
- 明文内存缓存与生命周期：逐条揭示的明文只存 JS 进程内存（按 peer 分组、`clientId` 别名、generation epoch、LRU 1,000 条），不落盘、不写日志、不进存储统计；媒体字节不缓存。硬锁/软锁/登出/删号/自毁擦除/`messages-expired` 或消息过期/本地删除会话/拉黑/开关保存成功/设置加载失败时清空对应范围或全部；离开会话、切换标签页、短暂后台（未触发锁）保留。关系/请求更新触发对账器，拉取失败或行畸形时失败关闭（不误清）。进程重启缓存自然清空。
- 设置失败关闭（v16）：设置文件任一字段显式 null（不允许 null 的字段）、类型错误或非法值使整文件 `read_failed`，生效 `autoDecryptMessages=false`，不重写文件；重启仍失败关闭，只有显式保存 `autoDecryptMessages` 可恢复；`settings_get` 返回 `INTERNAL`，`message_list`/`request_list` 按关闭运行不报错；`record_cleanup_run` 返回 `INTERNAL`；合法 `null` 仅 `messageExpirySecs` 与清理账目字段。
- 请求卡（CH-01）：过滤折叠由内核 `request.filtered` 决定；Show 仅本地展开；关闭/读取失败且 `previewMessageId` 非空时显示紧凑信封（min-height 48、图标 26、标题 13、提示 12、圆角 14，`requests.envelope.aria` 可访问名）；点按揭示成功后展示 6 行截断引文并把焦点移到引文容器（`tabIndex=-1`）；无 `previewMessageId` 时不显示可点信封。自动解密关闭/读取失败时，过滤卡 Show 后仍先显示信封（开启态按既有行为展开 preview），不绕过过滤直接显示明文。开关切换清空已展开集合并重拉。

## 5. 点击预算汇总

| 任务 | 起点 | 点击/手势 | 备注 |
|---|---|---|---|
| 首启完成（创建） | 冷启动 | 约 9 次交互 | 不含输入与系统弹窗 |
| 首启完成（导入） | 冷启动 | 约 5 次交互 | 不含输入与系统弹窗 |
| 打开会话 | Chats | 1 点击 | 行只承担进入 |
| 打开消息请求 | Chats | 1 点击 | 入口仅在有请求时显示 |
| 打开 New chat | Chats | 1 点击 | 页头 New chat 主操作或空态 New chat；进入全屏子页 |
| 从空态分享地址 | Chats 空态 | 1 点击 | Share your address → 账号页既有 Copy / Show QR；返回 Chats 空态 |
| 从 New chat 分享地址 | Chats → New chat | 2 点击 | New chat Step 1 底部 Share your address 替代块 → 账号页既有 Copy / Show QR；返回 Step 1 保留草稿 |
| 扫码添加并发首条 | Chats | 4 点击 + 1 手势 + 输入 | New chat → Scan QR → Continue → 输入首条消息 → Send request；原型用按钮模拟扫码 |
| 粘贴添加并发首条 | Chats | 4 点击 + 输入 | New chat → Paste → Continue → 输入首条消息 → Send request |
| 手动输入并发首条 | Chats | 3 点击 + 输入 | New chat → 输入地址 → Continue → 输入首条消息 → Send request |
| 接受请求 | Chats | 2–3 点击 | 仅接受 / 接受并回复 |
| 拒绝请求 | Chats | 3 点击 | 含确认 |
| 举报请求 | Chats | 4（从 Chats）/ 2（已在 Requests 页） | 分类即提交 |
| 举报会话（地址） | 会话 | 3（已打开）/ 4（从 Chats） | `⋯` → Report conversation → 选分类；无消息级举报入口；Also block +1 点击（不增加提交步骤） |
| 消息 Copy | 会话 | 1 点击 + 长按 | 长按 → Copy（空文本/媒体禁用）；无 Report、无 Reply |
| 消息内地址 → 发消息 | 会话 | 2 点击（已有/当前会话）/ 4 点击 + 输入（未知地址） | 单击地址 → 确认面板 → Send message；未知地址到 New chat 预填完整地址（不自动 lookup/发送/加联系人），用户 Continue 校验 → 输入首条 → Send request；本人地址只给 Copy |
| 消息内链接 → 打开 / 复制 | 会话 | 2 点击 | 单击链接 → 确认面板 → Open（仅 `core.openExternal`）或 Copy link；失败保留 Copy 兜底 |
| 查看联系人 / 备注 | 会话 | 2–4 点击 | `⋯` → View contact；编辑备注需 Edit → 输入 → Save |
| 复制会话地址 | 会话 | 2 点击 | `⋯` → Copy address（复制规范小写完整地址 `kl1…`；toast `Address copied.`） |
| 消息自动删除 | Settings | 3 点击 | Settings → Security 组 Disappearing messages → 选 Off / Next sign-in / 1 day / 3 days / 7 days（选择即生效并关闭；会话菜单不再提供入口） |
| 切换自动解密消息 | Settings | 2 点击 | Settings → Security 组 → Auto-decrypt messages 整行 switch（即时保存、无 Save；读取/保存中禁用，失败保留原值并提示；v16） |
| 揭示加密消息 / 请求卡预览 | 会话 / 请求卡 | 1 点击（或 Enter/Space） | 点按延迟解密信封 → `message_reveal`；成功后原位显示并聚焦；失败可重试；不可用静态；不触发网络/媒体下载；过滤卡先 Show 再点按（关闭/读取失败时） |
| 展开过滤请求 | Chats → Requests | 1 点击（关闭/读取失败时 +1 揭示） | 过滤卡点 Show 仅本地展开（离线可用）；自动解密开启直接展示 preview，关闭/读取失败显示紧凑信封 |
| 发送图片（单张） | 会话 | 4 点击 + 系统选择 | `+` → Photo library → 选 1 张（系统选择不计）→ `Preview photo` → `Send photo`；权限弹窗不计点击 |
| 发送图片（多张 2–9） | 会话 | 3 点击 + 系统选择 | `+` → Photo library → 多选 N 张（系统选择不计）→ `Add N photos to send`（直接入队并 toast） |
| 拍照发送 | 会话 | 3 点击 + 系统相机 | `+` → Take a photo →（系统相机）→ `Send photo`；权限弹窗不计点击 |
| 查看图片（查看器分页） | 会话 | 1 点击 / 每页 1 点击 | 点图片气泡打开；`Previous photo` / `Next photo` 或 1x 横滑；关闭 1 点击 |
| 发送语音 | 会话 | 1 次按住手势 | 按住麦克风、松手发送；上滑 ≥60px 或点 Cancel 取消 |
| 取消录音 | 会话 | 1 点击 / 1 手势 | rec-panel 的 `Cancel` 按钮，或上移 ≥60px 后松手 |
| 非会员点媒体入口 | 会话 | 1 点击 | 入口可见但禁用（虚线边 + Brass 会员点）；打开统一会员门槛说明弹窗（iOS FREE 可「查看会员方案」→ 会员页；Android/桌面平台说明 +「关闭」；弹窗内无价格/订阅/恢复），不进入选择器/录音 |
| 打开 App permissions | Settings | 2 点击 | Settings → General → App permissions（用户已确认）；去系统设置再 +1 |
| 拉黑 | 会话 | 4 点击 | `⋯` → Block → 确认 Block |
| 解除拉黑 | Chats | 3 点击 | 设置路径：Settings → Blocked accounts → Unblock（立即生效） |
| 解除拉黑（会话菜单） | 会话 | 2 点击 | 已拉黑会话 `⋯` → Unblock（立即生效，Toast `Unblocked. Effective immediately.`） |
| 删除账号 | Chats | 6 点击 + 密码 | 默认只清本地；在线可选删服务端（+1） |
| 更换头像 | Settings | 4 点击 | Settings → Account → 头像 → 网格选择 → Done |
| 升级会员 | Settings | 3 点击 | 购买中/失败；App Store / Play 分支，Web/桌面无入口 |
| 恢复购买 | Chats | 3 点击 | App Store / Google Play |

## 6. 原型运行说明

1. 旧 `prototype/index.html` 已按用户指示删除（2026-12-20）；会员页 v3 可交互高保真改用浏览器打开 [`membership-hifi-20261220.html`](membership-hifi-20261220.html)，其余页面以 `ui.md` 为准。
2. 页面不发起任何网络请求，不读取真实剪贴板，不生成真实密钥；所有地址、消息、助记词均为假数据。
3. 默认进入演示流程；顶部固定显示 **PROTOTYPE — 非生产**，并带 **DEMO** 标识。
4. 桌面端左侧栏是原型控制器；移动端点击顶部 **PROTO** 打开控制器。
5. 控制器可切换：首启、Chats（Ready / Empty / Loading / Error）、Requests states（Ready / Empty / Loading / Error）、Request expired、Message statuses（消息五态）、Blocked chat（已拉黑会话演示态）、消息请求、举报、删除账号、会员、平台（iOS/Android/Web）、硬锁、软锁、离线；并可模拟「请求已接受」「购买失败」「没有可恢复项」「checking membership」「退出登录失败」「report block failure（举报回执的拉黑失败分支）」与 Reset demo。媒体分组可切换：Picker（Attach photo → Choose photos / Preview / MediaViewer 入口）、Image sending、Image failed、Received image、Received fail、Voice recording（进入 rec-panel 录音演示）、Voice bubbles（语音播放/路由）、Mic denied（麦克风权限拒绝引导），以及语音输出模拟（Headphones / Near ear / Silent mode）。Permissions 分组可切换权限页与四态（All not asked / All allowed / All denied / All restricted）；Jump 可直达 Requests / Report / Delete acct / Membership。
6. **Reset demo** 恢复初始假数据并回到首启，用于重复验证。
7. 移动端手机框 390×844；桌面端同页显示左侧栏，不改变页面层级。
8. Chats 的顶部 Message requests 入口只在有待处理请求时出现；行内数字与 Chats tab 数字表示未读/待处理量，打开会话后该行清零；`push-wake` 在已有列表时显示 “Checking for messages…” 一行并保留缓存，不展示推送内容。
9. 底部 tab 与会话输入区：高保真原型按 2026-12-16 用户确认口径为 **2 个 tab（Chats / Settings）**，24px 图标 + 11–12px 标签、未读徽标 99+；会话页（CH-02）与 New chat 全屏子页隐藏底部 tab，返回恢复 tab；输入区为自动增高 textarea（1–6 行），Enter 发送、Shift+Enter 换行；文字明文上限 **15 KiB（15,360 字节）**，13,824 字节起显示计数，超过则禁用发送（填充后密文 ≤16 KiB）。

10. 2026-12-16 布局改版原型验证点（主 PM / 用户确认用）：Chats 根页页头无返回，含 Lock now + New chat 主操作；New chat 全屏子页有真实返回、隐藏 tab，2026-12-17 起为**两步向导**：Step 1 Find address（地址 + 并排 Paste/Scan QR + Continue + 动态提示槽 + Share your address 替代块）→ Step 2 Send message（短地址收件人摘要 + Change + First message + Send request + 动态提示槽），成功后进入请求待接受会话并显示等待说明，返回 Chats 见 Pending 行（Signal 青绿状态色）；Chats 行名称 13/600、请求条/错误卡/检查条为 Settings 卡片语言；Chats 空态 New chat + Share your address；空态与 New chat 的 Share your address 均只跳账号页既有 Copy / Show QR，各自返回对应来源页（New chat 返回保留草稿），空态/New 本身不展示完整地址或二维码；Settings 4 组（账号卡顶部；Membership / General / Security / Help & legal；会员行 Free 或 Member until / Ends in N days，无价格；Notifications 只显示系统权限状态、无 Push/Preview/Sound 假开关；About 仅 Version / Licenses / What Keel is；App permissions 行名与页面标题一致）。原型为高保真设计基准，用户已确认、主 PM review 通过并进入 0.3.10 实施；实现完成后按 ui.md §13.1 15 项清单做设计验收，偏差列清单回报。

11. 原型与共享 UI 采用同一套原生触感基线（[交互设计](ui.md) §4.6，清单见 `docs/design/web-interaction-audit-2026-12-16.md`）：viewport 禁缩放；全局禁选中/callout/tap highlight、输入区与地址例外；hover 仅桌面指针生效、`:active` 变暗反馈、`:focus-visible` 焦点环；`overscroll-behavior` 阻止整页回弹；文字输入 16px、textarea 无缩放柄、桌面 hover/focus 不在触屏残留；上下文菜单/拖拽在输入区外阻止。

12. 2026-12-17 Chat Quiet Dock 原型验证点（`prototype/index.html` hash `bf354827`，高保真收尾后当前 hash `216d268a`；规范见 `ui.md` §2.15）：会话页顶栏 + 消息气泡分组 `grouped` / 尾圆角 `tail`；composer（左侧 `+`、pill 输入 + 内嵌麦克风、右侧 44 send；空/纯空白/超 15 KiB/离线禁用；非会员虚线边 + Brass 会员点）；按住麦克风进入 rec-panel（`Release to send` + `Slide up to cancel · 1:00 max`，上移 60px 进取消态 `Release to cancel`，`Cancel` 按钮）；`+` 打开 Attach photo sheet（`Photo library` / `Take a photo`、权限拒绝/受限副标题、隐私说明）；Choose photos（多选 ≤9、不合法文件报错、1 张 `Preview photo` → Preview / 2–9 张 `Add N photos to send` 直接入队）；MediaViewer（顶栏 `Photo` + `1 / N`、文件名/大小、`Previous photo` / `Next photo`、缩放/横滑提示、隐私说明、失败/不可用态）；Conversation 菜单（View contact / Copy address / Report conversation / Block 或 Unblock，无 Disappearing；身份卡昵称 + 短地址）；Block 确认（`Block this person?`）与 Blocked chat 演示态；Disappearing 入口已迁至 Settings → Security 组 `Disappearing messages` 行（当前值 Off / 24 hours / 7 days），点开 Quiet Dock 面板（Off / 24 hours / 7 days，说明 `Applies to messages you send in all chats after you change this setting. Not per contact; already sent messages are not changed.`）；Message 菜单（Copy / Report，无 Reply）；ReportSheet（目标行、证据勾选、2×2 分类、Also block、提交中、错误）与回执（Report ID / Received at / blockFailed / Done）；Contact（昵称 + 短地址、Copy address、备注编辑 64 标量）；权限演示（System prompt · demo / permission-blocked / System settings demo / 返回重检）。原型为英文单语（`lang="en"`），zh-Hans 以文案表与 i18n 实现批为准。

13. 原型已知偏差（不进入规范；实现按 `ui.md` §2.15 / §13.4）：高保真收尾 4 项中原型未单独演示「Chats 已有缓存刷新失败保留列表 + 错误/连接提示」控制态，离线横幅尺寸为近似（实现沿用现有 `.connection-banner`）；`ctrl-request-expired` 后打开 bob 仍显示 pending（P2-A，实现保留 expired/rejected 可重发逻辑）；MediaViewer 原型关闭栏为 `←`、`image-step` 为取模循环（P2-B 实现已按 `×` + `stepIndex` clamp 两端禁用，原型待跟随）；`.icon-btn` 原型命中 42×42（实现阶段 2 已统一 `::after inset:-7px` 命中 44；C-19 已补 Android 48dp 平台口径，Vera 复核通过（2026-12-17））；C 类已对齐：回执两行+Done（C-4）、Report 提示句（C-5）、备注与 Block toast（C-7）、备注输入 16px（C-12）、Disappearing Quiet Dock（C-9）并迁至 Settings → Security（2026-12-17 用户裁定）；原型当前 hash `216d268a95be6324110519fbd8e35a739c12046d3dc27a54d254277012e0a410`（`shasum -a 256`），剩余差异列于 `ui.md` §13.4 未决项表。

## 7. 产品确认记录

2026-12-07 的产品决策仍有效；CH-00 的 5 项口径已于 2026-12-08 由产品拍板，全部采用原型默认。2026-12-16 整体 IA 改版方案经用户拍板：2-tab（Chats / Settings）+ New chat 页头主操作/全屏子页 + 根页/子页页头与返回规范；地址分享严格口径；Settings 四组（Membership / General / Security / Help & legal）、App permissions 更名归组、Terms/Privacy 移到 Help & legal、会员行只显示 Free / Member until / Ends in N days（不显示价格，价格只在会员页）；Notifications 按当前无推送能力如实只显示系统权限状态、不做假开关；保留既有视觉体系与非目标。高保真原型已获用户确认、主 PM review 通过并进入 0.3.10 实施（版本 bump 0.3.10）；实现完成后按 ui.md §13.1 15 项清单做设计验收。

| 编号 | 事项 | 结论 |
|---|---|---|
| P1 | 年龄分级与首启自述 | 17+，不自述 |
| P2 | 图案解锁 | 移除；只保留生物识别，设备不支持时用密码；软锁仅在启用生物识别时触发 |
| P3 | 举报二次确认 | 分类即提交；举报仅针对地址、4 分类仅记录（2026-12-25 简化，无证据/明文），处置以自动禁言/封禁为主 |
| P4 | 删除账号 | 默认只清本地；联网可选删服务端，签名先于本地擦除；离线只清本地 |
| P5 | 首条请求取消 | 不提供 |
| P8 | 昵称与头像 | 昵称自由输入随消息信封携带；144 个预置头像，默认由地址派生；服务端不存 profile、零审核；无昵称回退短地址（见 [avatar-and-profile](../product/avatar-and-profile.md)） |
| P9 | 演示模式 | 仅演示包 |
| P10 | 本地过滤范围 | 只过滤消息请求 |
| P13 | 媒体契约 | v3 已冻结并已进契约：4 命令 + 2 事件；core/服务端已于 S6（2026-12-12）落地，见 §4.9 / §9 |
| P14 | 自动解密消息与延迟解密信封（2026-12-26，v16） | 默认开启；设置 → Security（Lock & password → Auto-decrypt messages → Disappearing messages → Blocked accounts）；关闭/设置读取失败时消息与请求卡预览显示中性信封，点按/Enter/Space 逐条经 `message_reveal` 揭示；揭示明文仅存 JS 进程内存 LRU 1,000 条（不落盘），锁屏/登出/删号/过期/本地删除/拉黑/开关切换清空，离开会话/切 tab/短暂后台保留；请求卡过滤由内核 `request.filtered` 单源，Show 后仍先信封；设置文件非法值失败关闭且不重写，仅显式保存 `autoDecryptMessages` 恢复；契约 v16（命令 67/事件 14/错误码 24，`TERMS_VERSION=1`） |

### 7.1 CH-00 已确认（2026-12-08；C1 于 2026-12-10 改定）

| 编号 | 问题 | 结论（已确认） | 被否备选 / 说明 |
|---|---|---|---|
| C1 | 会话行是否显示最后一条消息的文本/媒体摘要？ | **不显示任何内容**：有未读固定 “New message”，无未读只显示时间（2026-12-10 改定） | 原「显示摘要」口径已废止：加密聊天不在列表暴露内容/片段 |
| C2 | Chats tab 数字是否包含待处理消息请求？ | 包含未读会话 + 待处理请求；不含发送方 Pending | 只显示未读会话（未采用：请求只在入口内计数，可能降低可发现性） |
| C3 | 待处理请求为 0 时是否仍显示 Message requests 入口？ | 隐藏 | 始终显示并给出空态（未采用：增加一个无内容入口） |
| C4 | 本地过滤折叠的请求是否计入入口与 tab 数字？ | 计入 | 只计未折叠请求（未采用：会低估待处理请求） |
| C5 | 未读数字封顶规则？ | 99+ | 点状未读或 9+（未采用：需与 iOS/Android 系统角标规范一致） |

- 以上 5 项已定稿（C1 于 2026-12-10 改为不显示任何消息内容），原型行为与默认一致；不改变“未接受请求不进入主列表”“首条请求不可取消”“打开会话即清零未读”等已确认约束。

**其他产品口径**

- **助记词允许复制（2026-12-08 用户确认）**：OB-03 词表下方新增次按钮 **Copy**，位于词表与“I wrote it down”之间；点击把 12 词按顺序以单个空格拼成一行写入剪贴板，并弹非阻断 toast：「Copied. Don't paste it into chats, email, or notes — other apps can read the clipboard.」。不遮罩、不打断流程、不改变抄写确认；导入页保持粘贴。平台允许时 60 秒后尝试清空剪贴板（尽力而为，不作为验收阻断项；原型不做定时）。理由：禁止复制无法真正阻止（桌面 Ctrl+A/C、移动端长按选中均可绕开），反而把用户推向截图（相册云同步、留存更久）；App 内存短暂持有私钥不被视为威胁模型重点，因此不额外新增截图限制；Android 预览期现有 FLAG_SECURE 保留（2026-12-08 补充确认）——复制已是主动备份通道，系统截图会进入相册、云同步与最近任务缩略图，风险更大。

契约侧两项已定（不影响原型）：图案命令 `vault_*_pattern` 随 v3 直接删除；昵称与头像走 `profile_get` / `profile_set` / `peer_profile_get`，本地存储并随消息信封携带（见 [avatar-and-profile](../product/avatar-and-profile.md)）。

- **Chat Quiet Dock（2026-12-17 文案与二级/三级界面评审定稿，Vera 按 hash `bf354827` PASS：全聊天相关界面 P0/P1 清零，可进入实现评审；2026-12-25 举报简化同步覆盖旧消息级举报/证据口径）**：消息菜单仅 `Copy`（空文本/媒体禁用；Reply 与 Report 均已移除）；Conversation 菜单含 View contact / Copy address / Report conversation / Block 或 Unblock（Disappearing messages 于 2026-12-17 用户裁定后从会话菜单移出，见下条）；Copy address 复制规范小写完整地址 `kl1…` 并统一 toast `Address copied.`（复用 `profile.addressCopied`）；拉黑确认统一 `blocked.blockConfirmTitle` 与四句 `blockConfirm*` 正文；Disappearing 面板 Off / Next sign-in / 1 day / 3 days / 7 days；Attach photo / Choose photos（多选 ≤9、多图直接入队、单图 Preview）/ MediaViewer；ReportSheet 对齐实现（地址级目标行 `昵称 · 短地址`、Also block、提交中、blockFailed 回执、分类全称、错误 `--danger`；无证据/明文/引文/回退）；文案定稿见 `docs/design/report-simplification-copy-20261225.md` 与 `steven-chat-copy-and-secondary-review.md` §1（改值 `chat.recordingSlideToCancel`、`chat.attach`，新增 10 键；原型英文单语，zh-Hans 随 i18n 实现批）。实现分批：阶段 1（`i18n.ts` / `ChatScreen.tsx` / `styles.css`）评审通过（Vera 2026-12-17），已提交 `828a492`；阶段 2（`ContactPage.tsx` / `ReportSheet.tsx` / `MediaViewer.tsx`，含 P1-2 / P1-5 / P2-B 与阶段 1 遗留两项 P2、阶段 2 新增 i18n 7 键含 `chat.viewerPrivacyNote`）实现已落码并按 Vera 首轮评审返修（P1-1/P2-1/P2-2/P2-3），Vera 复核通过（2026-12-17），已提交 `2897bc4`（`ae2f9d4`、`45f7834` 同批；Contact 按裁定保留整页）；设计规格与未决项见 `ui.md` §2.15 / §13.4；2026-12-25 举报简化批次见 `ui.md` §13.4 与 `report-simplification-hifi-20261225.md`。
- **Disappearing messages 入口迁移与 NL-3 五选项（2026-12-17 用户裁定 + 设计稿 rev4 `2743fea6…`）**：入口从 Conversation 菜单（CH-08）移到 Settings 根页 Security 组（2026-12-26 起固定 4 行顺序 Lock & password → Auto-decrypt messages → Disappearing messages → Blocked accounts，Disappearing 为第 3 行）`Disappearing messages` 行，右侧显示当前值 `Off` / `Next sign-in` / `1 day` / `3 days` / `7 days` 或留空；点开同款 Quiet Dock 面板（CH-13，`role="menuitemradio"` + `aria-checked`、Close、选中即生效并关闭），固定 5 项顺序 `Off`（`null`）/ `Next sign-in`（`0`）/ `1 day`（`86400`）/ `3 days`（`259200`）/ `7 days`（`604800`），双 `.dock-note` 说明（通用说明 + 下次登录说明，文案见 CH-13 行；zh-Hans 以 `i18n.ts` 为准）；读失败/未知值不高亮任何选项并提示失败。原型为英文单语，当前 hash `216d268a95be6324110519fbd8e35a739c12046d3dc27a54d254277012e0a410`（`shasum -a 256`）；原型仅演示 happy path（读取/非法值留空与 readFailed 未可视化，由实现与测试覆盖）；NL-0 契约 v9 `cc7cc95` 已提交，NL-1 内核落地并验收前按 `ui.md` §2.15 / §13.4 release gate 挂起。
- **自动解密消息与延迟解密信封（2026-12-26 产品确认，v16）**：`Settings.autoDecryptMessages` 默认开启；Settings → Security 固定 4 行 Lock & password → Auto-decrypt messages → Disappearing messages → Blocked accounts；关闭或设置读取失败时消息与请求卡预览显示中性信封，点按/Enter/Space 经 `message_reveal` 逐条揭示，揭示明文仅存 JS 进程内存 LRU 1,000 条；锁屏/登出/删号/过期/本地删除/拉黑/开关切换清空，离开会话/切 tab/短暂后台保留；请求卡过滤由内核 `request.filtered` 单源，Show 后仍先显示紧凑信封；设置文件非法值失败关闭不重写，仅显式保存 `autoDecryptMessages` 恢复；完整规格见 `ui.md` §2.19 与 §4.14。

## 8. 与现有文档的关系

- 操作原则、返回规则、点击口径以 [交互设计](ui.md) 为准；如有冲突，以交互设计为准并回改本文。
- 配色只使用 [品牌](brand.md) 的 4 个主色；Brass 只用于会员状态。
- 页面暴露的 IPC 缺口与建议见 [IPC 矩阵](../contract/ipc-matrix.md)；本文不修改 contracts。
- 合规状态、账号删除、举报与会员要求见 [产品需求](../product/requirements.md) 第 10 节与 [技术要求](../tech/requirements.md) 2.5。

## 9. 交付状态

| 产出 | 状态 | 说明 |
|---|---|---|
| 本文档（页面与流程） | 原型进行中 | 仅操作验证，不代表实现 |
| `prototype/index.html` | 已删除（2026-12-20，用户指示） | 历史高保真原型已移除，避免误导；会员页 v3 以 [membership-hifi-20261220.md](membership-hifi-20261220.md) / [membership-hifi-20261220.html](membership-hifi-20261220.html) 为准；权限中心以 [permissions-hifi-20261220.md](permissions-hifi-20261220.md) / [permissions-hifi-20261220.html](permissions-hifi-20261220.html) 为准；其余界面以 [ui.md](ui.md) 为准 |
| 页面清单与状态矩阵 | 原型进行中 | CH-00 已补 3.1 状态矩阵；待产品项见 7.1 |
| CH-00 会话列表 | 已实现 | 2026-12-12 审计：已接 core；ready / empty / loading / checking / error 与 session / signedOut；请求入口、未读、Pending；不显示消息内容；offline 以 NETWORK 状态呈现 |
| 点击预算 | 原型进行中 | 以交互设计口径计；2026-12-25 举报简化后举报地址：会话已打开 3 点击 / 从 Chats 4 点击；请求卡已在页 2 / 从 Chats 4；2026-12-25 消息内地址/链接增加确认面板（单击 token → 面板，再到操作 +1） |
| 消息正文地址与链接（2026-12-25） | 设计/文案/高保真 Vera 复评 PASS；Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务）；全量共享 UI 测试 1684/1684 pass、typecheck 0、diff-check 0 | 仅 Keel 完整地址与显式 http(s) 链接；行内 token 单击开确认面板，长按仍只 Copy；地址 Send message 接已有本地会话/本地拉黑命中（`conversationList` + `blockList({localOnly:true})`）或 New chat 预填（`hidden_at`/入站 pending 为已知遗留）；链接 Open 走 `core.openExternal`；无内核/契约/壳/IPC/站点变更；规格见 [message-links-hifi-20261225.md](message-links-hifi-20261225.md) / [message-links-copy-20261225.md](message-links-copy-20261225.md) 与 `ui.md` §2.18 / §13.5 |
| 自动解密消息与延迟解密信封（2026-12-26，v16） | 阶段 1–3 已落盘并评审 PASS with notes；阶段 4 文档同步完成；阶段 5 端到端/DOM 验证未做 | 设计冻结（Steven）；契约 v16（命令 67/事件 14/错误码 24，`TERMS_VERSION=1`）；Settings → Security 4 行与整行 switch（默认开启）、会话中性信封/揭示/内存 LRU 1,000、请求卡过滤 `request.filtered` 单源与紧凑信封；已知非阻塞观察 R1/R2/R3 与状态见 `ui.md` §2.19 / §13.6；本文新增 §4.14，更新页面清单、状态矩阵、点击预算与产品确认 |
| 媒体（图片/语音） | 已实现 | 图片选择/预览/发送/失败/接收；语音按住录音/播放/失败；会员门槛与权限拒绝；契约 v3 与 core/服务端均已落地（S6） |
| App permissions（ST-10） | 已实现（0.3.32）；2026-12-22 重设计定稿待实现批 | 最终口径：唯一权限中心（移除 General→Notifications）；单张卡片普通列表（图标 + 权限名 + 状态/动作文字；可操作行 chevron）；iOS 通知/网络（无状态纯跳转）/录音与麦克风/相机/Face ID（二态 + 管理）；Android 通知/网络/录音与麦克风/相机；所有权限行统一二态已开启/未开启；无相册行；未开启按内部状态走 D31 门控/系统授权/系统设置；统一检查无自定义权限列表页；无旧相册/旧网络/cellularData 文案 |
| IPC 缺口 | 待确认 | 见 IPC 矩阵；媒体 v3 已冻结，图案命令删除与昵称/头像 account 接口已定（D11/D12） |
| 布局改版高保真原型与文档 | 已确认（用户确认 + 主 PM review 通过） | 2-tab、New chat 全屏子页、空态/New 地址跳转入口、请求语义、页头规范、Settings 4 组、Notifications 如实处置、既有非目标不变；见 ui.md §1.1、§6、§13.1、§13.2 |
| Chats / New chat 改版（2026-12-17） | 设计已同步（用户确认 + Vera PASS）；实现已完成，待设计验收 | Chats：行名 13/600、Pending Signal 青绿状态色、Settings 卡片语言、16px 同轨与 gap 12；New chat：两步向导 + 步骤条 + Required + 动态提示槽 + Step 1 底部 Share your address 替代块，Step 2 收件人摘要仅短地址（`shortAddress` 既有口径）；方案 B（单页）不采纳；见 ui.md §2.1、§2.11、§13.3 |
| 0.3.10 布局改版实现（共享 UI + 壳侧边界） | 实施中（Nova；待设计验收） | 用户已确认高保真设计并进入 0.3.10 实施（版本 bump 0.3.10）；共享 UI 由 Nova 单写者在语音路由共享 UI 之后串行实现；验收三项 = 语音路由、各类条款、最新布局设计；实现完成后由 iOS/Android PM 发设计验收，按 ui.md §13.1 15 项清单与原型逐条核对；壳侧边界见 ui.md §13.2 |
| Chat Quiet Dock（2026-12-17） | 设计已定稿（Vera PASS，bf354827）；阶段 1 评审通过（Vera 2026-12-17），已提交 `828a492`；阶段 2 实现已落码并按 Vera 首轮评审返修，Vera 复核通过（2026-12-17），已提交 `2897bc4`（`ae2f9d4`、`45f7834` 同批）；C 类未决项已落码，Vera 复核通过（2026-12-17），已提交 `cff9722` | 会话页 Quiet Dock（气泡分组/tail、composer、rec-panel 录音态）+ 二级/三级界面（Attach photo、Choose photos ≤9 / Preview、MediaViewer、Conversation 菜单、Disappearing、Message 菜单、ReportSheet / 回执、Contact / 备注、Block / Unblock、Blocked chat、权限演示）；原型英文单语，zh-Hans 以共享文案表与 i18n 实现批为准；ui.md §2.15 / §13.4；Disappearing messages 采用 A+C，但 `messageExpirySecs` 尚无 core 消费逻辑（本地定时清理/提前删除服务器副本），在 Disappearing messages 内核批（排阶段 1 收口后）落地前 release gate 挂起、不作为已完成隐私功能验收；阶段 2 实现（`ContactPage.tsx` / `ReportSheet.tsx` / `MediaViewer.tsx`，含 P1-2 / P1-5 / P2-B、阶段 1 遗留两项 P2、P2-C `.icon-btn` 44、i18n 7 键）已落码并按 Vera 首轮评审返修，Vera 复核通过（2026-12-17）；Contact 按裁定保留整页；C 类未决项（C-4/C-5/C-6/C-7/C-8/C-9/C-12/C-14/C-19、原型 Block toast 与 Copy address 大小写统一）已落码并同步文档，Vera 复核通过（2026-12-17），已提交 `cff9722`；2026-12-17 Disappearing 入口迁移至 Settings → Security（内核/契约不变，会话菜单移除该项，面板说明改为全局「之后新发送消息」口径）；原型当前 hash `216d268a95be6324110519fbd8e35a739c12046d3dc27a54d254277012e0a410`；全量 `npm test` + typecheck 通过 |
