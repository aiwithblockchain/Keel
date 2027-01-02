# Keel UI 交互设计基线

> 2026-12-07 新增。品牌资产与颜色见 [品牌](brand.md)，产品需求见 [产品需求](../product/requirements.md)，工程架构见 [架构](../tech/architecture.md)，协议与 IPC 契约见 [技术要求](../tech/requirements.md)。
>
> 本文只定义**操作与信息架构**，并同步交互相关的 UI 口径；**视觉数值（颜色、字号、圆角、间距、组件外观）以 [UI 风格规范](ui-style-guide.md) 为准**；颜色与标识以 [品牌](brand.md) 为准（4 个主色 + 1 个受限辅助色：Brass 仅用于会员/付费状态的徽标与关键值，不进入日常界面，也不作整行底色）。
>
> 参考 [Session（getsession.org/download）](https://getsession.org/download) 的**操作方式**：tab 少、层级浅、常用动作直接暴露、无隐藏菜单、一屏一个主任务、能一步完成就不做两步。Keel 不复制其品牌色、图标、文案、版式文件或任何受版权保护的视觉资产。
>
> **状态口径**：本文是设计基线；实现状态以 [§13 交付状态](#13-交付状态) 为准。设置 S1–S6、账号页与预置头像、修改密码、存储与数据、关于页已按设计落地；会员页当前落码仍为旧的一次性展示态；本批高保真收尾仅把会员页 UI 文案/结构收敛到自动续订订阅口径（`canPurchase=false`，不接 StoreKit/Play Billing/真实商品价格，Manage subscription 占位，接线归 IAP 批），Paywall 文案同批按自动续订口径更新（原型不演示 Paywall，C-8 维持）；扫码、会话内举报、权限中心/通知设置 IA 收敛（2026-12-20）、导出等未实现项在 §13 单独标注，不按完成计。
>
> **2027-01-02 图片消息复制（Copy image）同步（0.3.84 设计稿；视觉数值以 [ui-style-guide.md](ui-style-guide.md) 修订 60 为准；只改设计文档与验收单草稿，不改代码、不 commit/push、不 bump；覆盖下方 2026-12-30 同步与 CH-05 中「单行 Copy / 仅保留 Copy」旧口径）**：
> - **菜单项**：图片消息（纯图、带 caption 图片、入站/出站已落库图片与乐观 outbox 图片）长按菜单新增独立项 `Copy image` /「复制图片」，位于既有 Copy 之后、Info 之前：`Reply / Copy / Copy image / Info / Copy address`（入站 5 项）；出站 4 项；outbox 图片 2 项；文本/语音菜单不变。
> - **显隐与可点**：仅 `attachments[0].kind === "image"`（outbox `kind === "image"`）显示；仅当气泡当前显示的图片已就绪可点（已落库：`viewWithLocalCopy(downloads[previewId], seed)?.phase === "ready"`，`previewId = previewMediaId ?? mediaId`，`seed` 受 `staleSeeds` 约束；outbox：`path = previewPath ?? source?.path` 与 `mime = previewPath ? "image/jpeg" : source?.mime` 同时非空）；未下载/下载中/失败/媒体已清除或过期不可用 → `disabled` + `aria-disabled="true"` + `opacity: 0.4`，仍占行位。既有 Copy 语义不变（带 caption 复制 caption 文字；纯图仍禁用）。
> - **反馈**：成功关闭菜单 + 既有 `.ob-toast[role=status]` `report.imageCopied`（`Image copied.` /「图片已复制。」）；失败菜单保持打开 + 就地 `.msg-menu .report-error[role=alert]` `report.imageCopyFailed`（`Couldn’t copy this image.` /「复制图片失败。」），焦点留在 Copy image、不弹 Toast、可重试。
> - **壳侧与隐私**：壳侧原生命令 `clipboard_write_image({ path, mime })` → 布尔；复制源 `{ path, mime }` 取自就绪状态（`MediaDownloadState.ready.path` / `LocalMediaSeed.path` 与对应 `mime`，`viewWithLocalCopy` 透传；outbox `path = previewPath ?? source?.path`，MIME `previewPath ? "image/jpeg" : source?.mime`——`previewPath` 为 JPEG 预览 → `image/jpeg`，仅回退 `source.path` 才取 `source.mime`——二者同时非空）；UI 适配器为位置参数 `writeImageToClipboard(path: string, mime: string): Promise<boolean>`，仅壳命令 `clipboard_write_image` 用 `{ path, mime }` 对象参数；壳侧只接受 `received/**` 与 `drafts/**` 白名单；iOS `UIPasteboard` `localOnly: true`（不随通用剪贴板同步）；Android `ClipData.newUri` + 既有 FileProvider + 独立 clipboard staging（不进相册/MediaStore、不依赖 `received/`，随锁屏/退出/擦除清理）；无新系统权限、不改服务端/契约/内核；只复制已揭示且已就绪的图片（信封态无菜单、不下载、不 reveal）；不写日志、失败关闭；不做保存相册/分享/粘贴进 Keel 输入框/自动清剪贴板/语音文件复制/多选图集复制。
> - **几何与文案键**：`.msg-menu`/`.msg-menu-item` 现有 CSS 不改；5 项估高 248px（DOM 实测 250px），失败 alert 约 +32px；`messageMenuItemCount` 按目标是否图片条件计入（入站图片 5 / 出站图片 4 / outbox 图片 2）；定位算法不变，320px、200%、小视口夹紧与内部滚动沿用既有规则。新图标 `CopyImageIcon`（20px 线性：复制方框 + 山与太阳）；新 i18n 键 `report.copyImage` / `report.imageCopied` / `report.imageCopyFailed`（同属 `report.*`，不迁移既有键）。完整规格见 [image-copy-hifi-20270102.md](image-copy-hifi-20270102.md) / [.html](image-copy-hifi-20270102.html) 与 [image-copy-copy-20270102.md](image-copy-copy-20270102.md)；验收单草稿 `_meta/acceptance-image-copy-0.3.84-20270102.md`。
>
> **2027-01-02 新建聊天改造同步（入口收敛 + 我的信息页；视觉数值与组件外观以 [ui-style-guide.md](ui-style-guide.md) 修订 58 为准；实现 `04e5c4d`，已过独立评审；覆盖下条 2026-12-30 同步中新建聊天页的旧口径——地址框 `aria-label` 为 `My Keel address`、页内本人分享卡）**：
> - **入口收敛**：Chats 页头左侧分享图标（`.chats-share` / `data-native-action="share"` / `Share your address`）删除；页头右侧 `+`（`data-native-action="newChat"`，`aria-label` 仍为 `New chat` /「新建聊天」，新增 `aria-haspopup="dialog"` / `aria-controls="chats-new-menu"` / `aria-expanded`）成为唯一新建入口，点击弹出 `+` 菜单：`.sheet-wrap[role="dialog"][aria-modal="true"][aria-labelledby="chats-new-menu-title"]#chats-new-menu` > `.sheet.sheet-dock.new-chat-menu`（handle 36×4 + 标题 `h2#chats-new-menu-title` `New chat` /「新建聊天」+ 关闭 ghost `data-native-close`）内 `.dock-group.new-chat-menu-list[role="menu"]` 两个 `button.dock-option.new-chat-menu-option[role="menuitem"]`——「我的信息 / My info」（上，二维码图标，说明 `Show your QR code or copy your address so others can add you` /「出示二维码或复制地址，让别人添加你」）与「添加对方 / Add someone」（下，人物加号图标，说明 `Enter an address or scan their QR code` /「输入地址或扫描对方的二维码」）。菜单状态在 `AppTabs`（`newChatMenuOpen`），桌面侧栏 `New chat` 主按钮弹同一菜单（桌面为居中底部卡片 `max-width: 480px`、圆角 16、四周描边、`margin-bottom: 24px`）；消息链接预填与深链仍直接进「添加对方」Step 1，不弹菜单。遮罩点击关闭为新增实现（`.sheet-wrap` `onClick` 仅 `event.target === event.currentTarget` 时关闭）；`Escape` / 系统返回先关菜单并回焦触发元素；`useDialogFocus` + `useMenuKeyboard`（`[role="menuitem"]`）提供初始焦点（首项我的信息）、Tab 陷阱、roving tabindex 与 ↑/↓/Home/End；菜单开合并入 `modalOpen` 使底层 `inert`（`.sheet-wrap` 本身不会 inert；`ChatsScreen` 传 `newChatMenuOpen`，`AppTabs` `modalOpen = rootModalOpen || newChatMenuOpen`）。`.new-chat-menu` 内对 `.dock-option` / `.dock-icon` 的微调（padding 12、文字左对齐、图标 `--accent-ink` 20px、`.sub` 行高 1.4、列表 gap 10）限定作用域，不改全局 `.dock-option` / `.dock-icon`（Attach 弹层共用）。
> - **Chats 空态**：主按钮 `Add someone` /「添加对方」（primary，直接进「添加对方」Step 1）+ 次按钮 `My info` /「我的信息」（secondary，直接进我的信息页）；说明 `chats.emptyBody` 改为「新聊天以消息请求开始。添加对方开始聊天，或分享你的地址让别人添加你。/ New chats start as a message request. Add someone to start one, or share your address so others can add you.」；空态仍不展示完整地址或二维码。
> - **「我的信息 / My info」页**（原 `ShareAddressScreen` 演进，Chats 栈内全屏子页，复用 `shareAddress` kind，隐藏底部 tab，支持系统返回与 iOS 左缘滑动返回）：页头返回 + 标题 `t.shareAddress.title`（`My info` /「我的信息」）；`.content.my-info` 居中纵向（gap 16、padding 16 16 32）：`.my-info-card`（宽 100% / max 340、`--surface` 底 + `--line` 边、16px 圆角、padding 20 16）内头像 56（`profileGet` 失败或 id 0 回退默认派生头像）+ 昵称（`peerTitle(profile?.nickname, ownAddress)`，无昵称回退短地址）+「我的 Keel 地址 / My Keel address」标签（`shareAddress.addressLabel`，12px）+ 可选中完整地址块 `.my-info-address.mono`（`--input-bg` 底、8px 圆角、`word-break: break-all`、`displayAddress(ownAddress)` **大写显示**，复制仍写规范小写 `kl1…`）+ 220×220 二维码（`.qr-frame.my-info-qr`，透明底、模块 `fill: var(--text)`、`aria-hidden`）+ 说明 `shareAddress.lede`（「让别人扫描二维码或复制你的地址，向你发送消息请求。/ Others can scan this QR code or copy your address to send you a message request.」）；卡下主按钮 `Copy address` /「复制地址」+ 次按钮 `Save QR` /「保存二维码」（48px 全宽、gap 10）+ `role="status" aria-live="polite"` 状态行（`min-height: 18px`；复制成功/失败复用 `settings.address.copied/copyFailed`，保存成功/失败 `shareAddress.saved/saveFailed`，2400ms 清空）；**移除扫码动作**（无 `onScanRequest`、无三枚圆形悬浮按钮）；`ownAddress` 未就绪显示 `profile.loading`「正在加载资料… / Loading profile…」加载行并禁用两按钮；`profileGet` 失败静默回退、不阻塞地址/二维码。完整地址展示面见 §2.12。
> - **「添加对方 / Add someone」页**（原 `NewChatScreen` 演进）：Step 1 标题 `Add someone` /「添加对方」（`newChat.title`），Step 2 标题 `Send request` /「发送请求」（复用 `newChat.sendRequest`）；Step 1 保留地址框（`aria-label` 改为目标导向的 `Their Keel address` /「对方的 Keel 地址」= `newChat.addressLabel`，原「我的 Keel 地址」语义与输入目标相反）与扫码整行入口；**删除页内本人分享卡**（`ShareAddressCard.tsx` 已删除、`.new-chat-share-*` 样式与 `newChat.sharePrompt/shareHint` 键删除）；**新增本人地址拦截**：`goNext()` 在 `directoryLookup` 之前以 `normalizePeerAddress` 比较（`ownAddress` 未就绪时不拦截），等于本人地址时不发请求、不进 Step 2，字段下槽位显示 `.new-chat-self[role="alert"]#keel-new-address-self`（`--surface-2` 底 + `--line` 边、12px 圆角、padding 10 12：提示 `newChat.ownAddress`「这是你的 Keel 地址，请分享给朋友，让他们添加你。/ This is your own Keel address. Share it so others can add you.」+ 文本按钮 `newChat.viewMyInfo`「查看我的信息 / View my info」›，`--accent-ink` 15/600、`min-height: 44px`），点击经 `pushShareAddressPage` 压栈「我的信息」页（不重置 Chats 栈），返回回到 Step 1 并保留已输入地址与拦截提示；拦截态不置 `aria-invalid`、`aria-describedby` 指向 `keel-new-address-self`，输入变化即清除并回默认 helper。其余校验、Step 2、请求语义与成功路径不变。
> - 新键：`chats.myInfo` / `chats.myInfoDesc` / `chats.addSomeone` / `chats.addSomeoneDesc` / `shareAddress.addressLabel` / `shareAddress.copyAddress` / `shareAddress.lede` / `newChat.ownAddress` / `newChat.viewMyInfo`；改值：`chats.emptyBody`、`shareAddress.title`、`newChat.title`、`newChat.addressLabel`；废弃：`chats.shareAddress`、`shareAddress.copy`、`shareAddress.scan`、`newChat.sharePrompt`、`newChat.shareHint`。完整规格、原型与文案见 [new-chat-redesign-hifi-20270102.md](new-chat-redesign-hifi-20270102.md) / [.html](new-chat-redesign-hifi-20270102.html) / [new-chat-redesign-copy-20270102.md](new-chat-redesign-copy-20270102.md)。
>
> **2027-01-02 会员页重设计同步（视觉与逐字规格以 [membership-page-redesign-20270102.md](membership-page-redesign-20270102.md) 与 [.html](membership-page-redesign-20270102.html) 为准；实现 `8a88665`；**0.3.83 修订**：变更方案切换按钮可点 affordance；覆盖本节下方 §6.3 中旧的 Brass 会员页口径）**：
> - **PLUS 生效态**：合并身份与当前订阅卡 `.membership-account-card`（`--accent-dim` 底 + `--accent-border-strong` 边；PLUS 徽章 + 「会员已生效」+ 自动续订三态 pill；方案行、本地化有效期、续订行；`管理订阅` 为唯一 `--accent` 实底主按钮）；`--warn-*` 只留自动续订已关闭 pill / 剩余时长警示 / 冲突 alert 描边；FREE 紧凑状态条（`--surface-2`）+ 升级区（方案卡三层 + radio + 左对齐大号价格 + 单一主按钮）；条款移到页脚短版 +「订阅说明 ▾」折叠完整原文；日期本地化 `formatMembershipDateLocal`；文案键增删见设计稿 §7.1 / §9.3。
> - **「变更方案」卡切换按钮（0.3.83）**：`<button class="secondary membership-switch-btn">`——中性 tonal 实底 `--surface-2` + `1px solid var(--text-muted)` 边界（深浅两主题对按钮底/卡底均 ≥3:1）+ 左侧 20px 双向切换图标（`aria-hidden`、`currentColor`）+ 17/600 `--text`；**无右侧 chevron**（与下方「变更规则 ▾」折叠开关区分）；hover（仅桌面细指针）边 `--text`；pressed 沿用全局 `brightness(0.92)`；focus-visible 沿用全局 2px `--focus-ring` offset 2px；disabled 覆盖为透明底 + `--line` 边 + `--text-muted` 字/图标（`opacity: 1`）；全宽 ≥48px，200% / 320px 可换行增高；每屏仍只有「管理订阅」一个 accent 实底主按钮；不改共享 `.secondary`、文案键 `switchToPlanWithPrice` 与业务逻辑；降级（年→季）与升级（季→年）同组件同图标。**0.3.84 修订（修订 61，用户 0.3.83 真机截图）**：单行文案在常见 iPhone 宽度下把价格与周期拆行（`$149.99 / 3` + 孤立「个月」）→ 标签改为**有意两行**：第一行 `.membership-switch-action` 17/600 `--text`「切换到季度订阅 / 切换到年度订阅」（`switchToQuarterly` / `switchToAnnual`，en 值首字母大写 `Switch to Quarterly` / `Switch to Annual`）；第二行 `.membership-switch-terms` 14/600 `--text-body`「$105.99 / 3 个月 / $359.99 / 年」（en「$105.99 / 3 months」/「$359.99 / year」，`planPrice` + `periodQuarterly`/`periodAnnual`）；`.membership-switch-label` 为列向 flex（`row-gap: 2px`、`overflow-wrap: normal`），`.membership-switch-period` `white-space: nowrap` 周期组整段不拆，`.membership-switch-price` 仅兜底 `overflow-wrap: anywhere`，禁用态第二行 `--text-muted`，两行间 `.sr-only` 逗号；删除死键 `switchToPlanWithPrice`；0.3.83 的 tonal 底 / 边界 / 图标 / hover·pressed·focus·disabled 口径不变，仍不抢「管理订阅」主按钮；详见设计稿 §6.1.2。用户可见验收要点见设计稿 §14（V1–V15）。
>
> **2026-12-30 UI 规范同步（视觉数值与组件外观以 [ui-style-guide.md](ui-style-guide.md) 修订 38–42 为准；覆盖旧的四步说明中已过时口径：新建聊天页步骤条/Paste 按钮/跳账号页分享、消息长按菜单底部 sheet、导入短语固定高度、修改密码页 Cancel 等）**：
> - **新建聊天页（CH-03，2026-12-28 改版落地）**：仍分 Step 1 地址 → Step 2 首条消息，但**无步骤条 / lede / 副标题 / Paste 按钮**。Step 1 地址框改为多行自适应 `textarea#keel-new-address`（`rows={1}`、高度随内容增长、粘贴自动剥除换行、Enter 前进并忽略 IME 组字；无可见 label/Required，仅 `aria-label` = `My Keel address` /「我的 Keel 地址」与占位 `“Paste to recognize” or enter address` /「「粘贴识别」或手动输入 Keel 地址」），外容器 `.new-chat-address-field`（`--input-bg`、6px 圆角）内嵌「下一步 / Next」主按钮（43px 高、14px、6px 圆角；空地址/查询中禁用，查询中显示 `Checking address…`）。点击地址框在 iOS/Android 弹出原生粘贴卡并锚定光标（见下条）。扫码入口在地址行下方独立整行（`.new-chat-scan`，≥80px 高列表行：26px 扫描图标 + 16px/600 标题 + 13px 副标题 + 20px chevron，仅在扫码能力可用时显示）。「分享你的地址」区块改为**页内直接展示**本人 220×220 二维码、可选中完整地址、全宽复制按钮与 `role="status"` 反馈（不再跳账号页，移除 `onShareAddress`）；§2.12 地址展示面相应放宽为新聊天页本人分享卡。Step 2 收件人摘要（短地址 + Change）、`First message`、`Send request` 与请求语义不变。
> - **原生粘贴菜单（共享 `usePasteMenu`）**：新建聊天地址框与首启导入短语框点击后由共享 hook 读取光标框并调用 `platform.presentPasteMenu`，在 iOS / Android 原生粘贴卡弹出（iOS 系统 `UIEditMenuInteraction` 紧挨光标下方；Android 自绘原生卡下方优先、空间不足翻上方）；粘贴目标按令牌校验，焦点转移/字段不可编辑/密码字段一律失败关闭；程序化聚焦不弹卡。无自定义 Paste 按钮，剪贴板只在用户点击粘贴项后读取。
> - **首启**：顶部一行导航为返回图标按钮（步骤 > 1，32×32 视觉 / 24px `BackIcon`，命中区 44/48）+ 右侧步骤号；下方为 1px 进度条，品牌标识在进度条下方；底部动作区不再放 Back 文字按钮且无顶部分隔线。导入短语框默认两行并随内容自动增高、无聚焦环，点击弹出同一原生粘贴卡。助记词卡片与抄写确认选项使用 `--confirm-option-bg` / 选中 `--confirm-option-selected-bg #54EFD1`。
> - **消息长按菜单（CH-05）**：由底部 sheet 改为贴近被按气泡的浮动毛玻璃卡片（锁定气泡上方优先、下方回退、12px 边距夹紧；多行菜单 `Reply / Copy / Copy image（仅图片）/ Info / Copy address（仅入站）`，无标题/Close/时间头；`--menu-glass-bg` / `--menu-glass-border`）；信封态仍不弹。纯图片自己气泡透明无内边距，图片气泡上限 150×200px。（2027-01-02 图片复制同步后口径，见文首条与 CH-05。）
> - **修改密码页**：动作区只保留全宽 `Save`，移除 `Cancel`（页头/系统返回等价取消并丢弃输入）。
> - 完整差异与守卫测试见 [ui-style-guide.md](ui-style-guide.md) §6.4、§6.7、§6.12–6.14、§9、§11、修订 38–42。
>
> **2026-12-25 举报简化同步（覆盖本文旧三入口 / 消息级举报 / 证据与明文 / 180 天保留 / 旧处置口径）**：举报只保留**地址级**两处应用内入口——会话标题 `⋯` 菜单 `Report conversation`（CH-08）与消息请求卡 `Report`（CH-01，普通卡/过滤卡）；消息长按菜单 CH-05 **仅保留 Copy**，不再有 Report；媒体查看器不提供举报动作；设置内 `Report abuse` 邮箱保留。ReportSheet 不再有消息引文、证据勾选、明文/信封上传、`messageId` 目标或 `INVALID_INPUT` 回退，提交固定 `{ peer, category }`；4 分类（`spam` / `harassment` / `csam` / `other`）选择即提交、仅作记录，`Also block this person` 保留；`report.lede` / `report.receiptNote` / `report.errorInvalid` / `report.blockFailedNote` 用新文案，删除 `report.evidenceLabel` 与 `report.thisMessage`（`report.report` 保留）。服务端按不同举报人去重累计：X=3 → 禁言 24h，禁言期内 Y=5 → 永久封禁不可逆；到期后下一次举报写入先惰性清零，再由单一每日 cron 兜底；禁言/封禁只挡外发（`/v1/messages`）且对外统一返回通用 `rate_limited` 429，不新增任何 UI/文案，不预禁 composer/发送按钮；拉黑 `BLOCKED` 路径独立不变。契约升 **v15**（`ReportSubmitRequest = { peer, category }`，`CONTRACT_VERSION=15`，命令 66/事件 14/错误码 24 不变），条款版本开发阶段暂维持 `TERMS_VERSION=1`（2026-12-26 回退；举报简化文案/生效日期 2026-12-25 已更新，发布前再统一升 2 并要求重新接受）；社区准则（应用内 4 处）、隐私收集/保留、条款、支持页同步，条款/隐私生效日期统一 **2026-12-25**。裁决与完整规格见 [report-simplification-hifi-20261225.md](report-simplification-hifi-20261225.md) / [.html](report-simplification-hifi-20261225.html) 与 [report-simplification-copy-20261225.md](report-simplification-copy-20261225.md)；实现状态见 §13.4。
>
> **2026-12-26 延迟解密同步（自动解密消息开关 + 延迟解密信封，契约 v16；覆盖旧“不设开关 / 明文常显”口径）**：设计以冻结稿 [delayed-decrypt-review-20261225.md](delayed-decrypt-review-20261225.md) 与 [.html](delayed-decrypt-hifi-20261225.html) 为准（sha256 `558dd0674f9f56ffd2a81c97e109e31c13acb2d7ce846e1e6e50e652c9a99668`）。`Settings`/`SettingsPatch` 以 `autoDecryptMessages`（默认 `true`）取代 `autoDecrypt`；设置 → Security 固定 4 行顺序 **Lock & password → Auto-decrypt messages → Disappearing messages → Blocked accounts**。关闭或设置读取失败时，会话内消息与请求卡引文以中性加密信封呈现，**点按 / Enter / Space 逐条经 `message_reveal` 揭示**；揭示明文仅进 JS 进程内存 LRU（上限 1,000 条），锁屏/登出/删号/过期/本地删除/拉黑/开关切换时清空，离开会话/切换 tab/短暂后台保留。请求卡折叠由内核 `request.filtered` 单源提供（关键词/域名表 25 条固定向量），`MessageRequest.previewMessageId` 驱动 Show 后紧凑信封。契约升 **v16**（`CONTRACT_VERSION=16`，命令 66→67 新增 `message_reveal`，事件 14 / 错误码 24 不变），条款版本开发阶段仍维持 `TERMS_VERSION=1`（2026-12-26 回退，发布前统一升 2 并要求重新接受）。完整交互见 §2.19，实现状态见 §13.6。
>
> **2026-12-25 消息正文特殊内容识别与点击（设计草案，新增；范围仅 Keel 完整地址与显式 http(s) 链接）**：消息正文与媒体 caption（收发双向）统一 `<MessageText>` 渲染；只识别完整 `kl1…` 64 字符地址候选（经 `core.addressValidate` 异步校验 canonical，失败/缺命令/异常 fail-closed 保持纯文本）与显式 `http://`/`https://` 网页链接（`new URL()` 校验，拒绝空白/控制字符/无 host/userinfo，剔除尾部标点；不识别裸域名/`www.`）。单击先开底部确认面板：地址显示完整地址 + `Send message` / `Copy address` + `Cancel`（本人地址只给 Copy 与本人提示；已存在/当前会话直接打开；未知地址进 New chat 预填地址，用户自行 Continue 校验并 Send request，不自动加联系人/lookup/发送；被拉黑沿用既有 blocked 文案）；链接显示完整 host + 完整 URL（IDN 用解析后 punycode）+ `Open` / `Copy link` + `Cancel`，Open 只走 `core.openExternal`，失败保留 Copy 兜底，禁止 `<a href>`/`window.open`/WebView 导航，不记录 URL 到日志或埋点。单击不直接打开；长按 450ms 仍只出 Copy 菜单并保持 `pressSuppressed` 单击抑制；消息气泡仍不可选。New chat 预填沿用 `backRouter`/`AppTabs` 的 `prefillAddress` + 一次性 `prefillToken`（不自动 lookup/send、返回 Chats 列表）。不改内核/契约/壳/IPC/站点文案；手机号、邮箱、邀请/深链、其他链地址/哈希、验证码、日期时间本期不做。完整规格见 [message-links-hifi-20261225.md](message-links-hifi-20261225.md) / [.html](message-links-hifi-20261225.html) 与 [message-links-copy-20261225.md](message-links-copy-20261225.md)；实现状态见 §13.5。
>
> **2026-12-25 最新 UI 规范同步（视觉口径以 [UI 风格规范](ui-style-guide.md) 为准）**：本日已落码的 UI 调整同步至 [ui-style-guide.md](ui-style-guide.md)（修订 15–18），本文补充交互与关键视觉口径：
> - **字号/字重**：全局对齐 iOS 文本样式——Body 17、Callout 16（输入控件）、Footnote 13、Subheadline 15、Caption1 12、Caption2 11、Title3 20/600、Title2 22/700、Title1 28/700、LargeTitle 34/700；不使用 650/800/900 等非规范字重。设置行主标签 **17px/500**，设置值 15px `#767A82`，行 gap 6px。
> - **控件**：全局 `input` / `textarea` / `.profile-input` **无边框、6px 圆角**、`--input-bg`（浅色 `#EDEEEF`）、聚焦内嵌 1px `--focus-ring`；`.primary` / `.secondary` 与桌面 `.tabbar-new` 统一 6px 圆角；锁定页输入框 48px 高、文字与占位居中、专用内嵌聚焦环，解锁按钮直接复用全局 `.primary`（6px）；聊天 composer 胶囊 `.composer-pill` **无边框**（24px 圆角、`--input-bg`、无聚焦边框）；麦克风图标 22px、加号图标 24px（各平台一致，`--text`）、发送图标 iOS 20px / Android 24px；加号 members-only 保持**实线边**、不降低不透明度（保留 Brass 会员点），麦克风 members-only 仅降不透明度（0.55）、无虚线轮廓；语音路由 `.voice-route` 无边框透明底、图标 22px，自己气泡内用 `--on-accent`、按下反色。
> - **聊天**：消息气泡**无边框**；them 底 `--msg-them-bg`（深色 `--surface-2` / 浅色 `#EDEEEF`），me 底 `--msg-me-bg` `#54EFD1`（双主题一致），自己气泡文字/时间/状态/语音控件用 `--on-accent`；`.msg-row` 外层承载气泡与 `.msg-meta`，时间/状态位于气泡外（11px、gap 4、对方左对齐/自己右对齐、`margin-top: 4px`）；出站状态五态 SVG 图标见 §4.4；会话列表/聊天页标题/菜单身份卡标题优先级为**本地备注 > 昵称 > 短地址**（`peerDisplayTitle`；会话列表副标题短地址仅在标题来自备注或昵称时显示，聊天页副标题始终显示短地址；ContactPage 身份头仍按昵称语义）；聊天页头头像 + 标题 + 短地址整块紧跟返回键左对齐（iOS 原生 `KeelNavTitleView` 同步）。
> - **联系人备注编辑**：动作行右对齐（`margin-top: 4px`、`gap: 10px`），左 `Cancel`（`.secondary` 透明底 + `--border-control` 描边、13px/600）右 `Save`（`.primary` `--accent` 实心 + `--on-accent`、13px/700）；两按钮 `width:auto; flex:none; min-width: 72px`、`min-height: 44px`（Android 48px）、圆角 11px、左右内边距 16/20px；非法草稿禁用 Save，保存中两按钮与输入框禁用且动作容器 `aria-busy="true"`，不显示 spinner、不改文案；Tab 顺序为输入框 → Cancel → Save（§2.15）。
> - **发送失败/重试**：Retry 进行中按钮 `disabled` + `aria-busy` + 文案 `…`（保留 `aria-label`）；重试返回 failed/expired 或异常时显示通用 `chat.sendFailed` 提示并保持 Retry 可点，不暴露拉黑/冷却细节；离线且有草稿时每 3s 在 App active 且会话前台时探测中继，恢复即解锁发送并恢复 outbox；iOS 组字态点发送直接发送当前组字值并保持焦点/键盘（§2.15 / §4.4）。
>
> **2026-12-24 拉黑/解除拉黑 v4 设计同步（产品口径变更，覆盖本文旧 24 小时冷却与旧拉黑文案）**：取消全部 24 小时冷却与 `cooldownUntil`/`unblockedHours`；拉黑期间双向发送均被服务端拒绝（`403 blocked` / `BLOCKED`），被拉黑方聊天内气泡只保留短「未送达 + 重试」，完整句在 composer 上方 `role="alert"` 显示「你已经被拉黑，消息无法送达。」（`chat.blockedSend`；本机同时拉黑对方用 `chat.blockedSendOwn`），新建会话步骤 2 点「发送请求」时就地显示 `newChat.blocked`（本机拉黑用 `newChat.blockedOwn`），不跳转；拉黑方提示改「你已拉黑对方。解除拉黑后可立即恢复发送。」/占位「已拉黑 · 无法发送」，沿用内核 effective blocked 可读性（本人拉黑期间不显示对方入站气泡，解除并确认后完整双向历史恢复）；解除立即生效（已接受直接恢复、未接受可立即重新发起），Toast `blocked.unblocked`「已解除拉黑，立即生效。」；确认框 `blocked.blockConfirmSend`/`Undo` 与成功 Toast `blocked.blockedToast` 改双向即时句；`blocked.note` 改为设置已拉黑列表底部单次展示（ready/empty 显示，loading/error 不显示）；请求拒绝确认 `requests.rejectBody` 改为立即拉黑且解除后立即重发；社区准则/举报文档 4 处去除 24 小时句。未决清理标记 `block_cleanup_pending` 存在时失败关闭（完整关系同步成功后 DELETE，失败保留保护锁与「已拉黑」列表项可重试，不提前恢复/不误报成功；保护项由 `block_list({localOnly:true})` 本地可见）。以 [block-unblock-ui-brief-20261224.md](block-unblock-ui-brief-20261224.md)、[block-unblock-hifi-20261224.md](block-unblock-hifi-20261224.md) / [.html](block-unblock-hifi-20261224.html) 与技术稿 [block-unblock-redesign-20261224.md](../tech/block-unblock-redesign-20261224.md) 为准；实现状态以 §13 为准（截至本同步尚未落码）。
>
> **历史留档（已废止，被下条覆盖）· 2026-12-22 iOS 引导期一次性网络探针例外（Bug 1，旧 2026-12-09 引导期零网络口径收窄）**：冷启动静默请求仍禁止；iOS 在用户接受条款后**第一次**选择创建/导入时，先展示一次性应用内说明（`network.onboarding.*`），点「继续」才调用既有 `core.networkProbe()`（固定 `GET /v1/health`，无 body/鉴权/敏感参数，不 await、不阻断本地流程，不开启 `network_enable`/不登录/不建 WS/push）以触发系统无线数据弹窗；「稍后」不调用并继续本地创建/导入；该说明卡**仅在接受条款后首次选择创建/导入且系统无线数据权限未作答（`cellularData=unknown`）时显示**；系统权限已作答（已授权/已拒绝）不显示自家提示，直接本地创建/导入。点「继续」仅调用一次既有探针拉起系统无线数据弹窗，**无论结果如何（允许/拒绝/未作答/不可达/超时）都不再显示「无法连接网络」中性失败层、不再重复提醒，直接继续本地创建/导入**；点「稍后」不探针直接本地流程；正式登录/聊天需要网络时由既有解锁后 `networkPermission` 中性层处理；Android 引导期仍零网络且不显示 iOS 文案；权限中心/Face ID/其余按需请求不变。实现边界（2026-12-22）：说明卡为本次引导流程内存态、不跨进程持久化（强杀重开可能再次出现）；探针结果静默不上屏，UI 不等待结果、无引导期失败层/重试/后台复检分支。详见 §6.4、§7.1 与 `network-permission-ux.md` §14；2026-12-09 旧「引导期零网络」原文保留在各节历史口径说明中。**2026-12-22 口述定稿覆盖（最终生效）**：该一次性说明卡与 `cellularData` 判定已废止，引导期零权限提示/零检查，统一检查在创建/导入成功首次进入空聊天列表后执行；详见 §6.4/§7.1 与 `permission-redesign-ui-20261222.md`。

> **2026-12-22 对话列表左滑操作（新需求，覆盖本文旧「会话列表不做滑动/长按」条款）**：会话列表行支持**左滑 4 个固定直达动作**（行侧→右侧：置顶/取消置顶、标为未读/标为已读、折叠/取消折叠、删除）与**长按/桌面右键/Shift+F10 打开同一底部动作面板**；左滑/全滑永不直接删除，删除必须点击删除动作后再在确认弹层确认（默认焦点取消）。分组：置顶组（弱组头「置顶 / Pinned」）→ 普通组（无标题）→ 底部已折叠组（默认收起，展开态仅本次运行内存）；置顶与折叠互斥。折叠替代免打扰但非拉黑；不提供关系级忽略/拉黑动作；Pending/Request expired 行 v1 不支持左滑/动作面板；仍不做行内常驻更多按钮、不做搜索、不做滑动拉黑/滑动忽略好友。删除清本机消息/媒体/接收副本/草稿/outbox 与该 peer 的 pin/fold/marked_unread，保留 accepted 关系与联系人资料，不通知对方不删服务端；**删除后本机不再显示该好友入口直到对方新消息或用其地址重新发起会话**（仅降噪请用折叠）；无 Undo。离线对已渲染列表可执行全部本地动作；真实未读/手动未读/折叠聚合未读与 Chats tab 计数口径、持久化与完整规格见 [chats-swipe-actions-ux-20261222.md](chats-swipe-actions-ux-20261222.md) 与 [chats-swipe-actions-hifi-20261222.html](chats-swipe-actions-hifi-20261222.html)。历史口径（2026-12-21 前）：会话列表只点击进入、不做滑动/长按。

> **2026-12-20 会员页 v3 高保真定稿；旧原型已按用户指示删除**：`prototype/index.html` 已删除，避免与最新高保真混淆误用。会员页与 Settings 会员状态口径以本条、§6.3 与 [membership-hifi-20261220.md](membership-hifi-20261220.md) / [membership-hifi-20261220.html](membership-hifi-20261220.html) 为准：FREE（年度 US$359.99 默认推荐 / 季度 US$105.99 两档 + 单一「Subscribe — {price}」+「Restore purchases」文字入口与小字，不再常驻「No purchases to restore.」）；PROCESSING 轻量同步态（购买确认中 / 恢复待确认 / 待批准；无方案卡与购买/恢复/管理按钮）；PLUS（当前订阅卡：具体到期 `YYYY-MM-DD HH:mm` 本地时区 + 时区标注、辅助剩余时长、autoRenew 开/关/未知——未知不显示 pill、管理订阅弹层；无订阅按钮/同档卡/同档切换/恢复购买；唯一定向异档切换入口：年度→「Switch to quarterly — US$105.99」、季度→「Switch to annual — US$359.99」+ Apple 订阅组规则；切换期间保留 PLUS 当前卡与管理订阅）；恢复购买全状态；CHECKING 失败重试、支付失败、校验失败、账号冲突、到期中性提示、离线、Web 仅状态；Settings 根页会员行 PLUS 显示 `Member until YYYY-MM-DD HH:mm`（完整不截断），FREE 层 PROCESSING 显示 `处理中…`，不再显示 `Ends in N days`。
>
> **2026-12-21 会员页 v4 FREE 态定稿（用户已确认方案 A）**：本条覆盖上条 v3 中 FREE / CHECKING / CHECK_FAILED / PROCESSING 的 hero 视觉与 FREE 文案口径，其余 v3 会员口径（PROCESSING 轻量同步、PLUS 当前订阅卡/到期/管理/唯一异档变更、恢复与异常状态、价格取 displayPrice、徽标英文大写）继续有效。规格以 [membership-hifi-20261220.md](membership-hifi-20261220.md)（v4，2026-12-21）与 [membership-free-hifi-20261221.html](membership-free-hifi-20261221.html) 为准，实现交接见 [membership-v4-handoff-20261221.md](membership-v4-handoff-20261221.md)。v4 要点：① hero 只表达当前权益状态——FREE 用中性「免费版 / Free plan」+ 徽标旁状态「尚未订阅 Plus / Not subscribed to Plus」+ 条件式说明「接收消息永远免费。订阅 Plus 后可发送图片和语音消息。」，不再使用金色「Plus 会员」标题，FREE 卡内不再写「会员跟随此地址」（由既有地址绑定说明承担）；② iOS FREE 方案列表上方新增升级区标题「升级到 Plus / Upgrade to Plus」（新键 `upgradeHeading`），Android / 桌面 / Web 无购买 UI 时不渲染；方案卡（年度默认推荐 / 季度）、价格、订阅按钮「订阅 — {price}」、恢复购买与地址绑定说明（先于方案）保持 v3；③ CHECKING / CHECK_FAILED / PROCESSING 使用中性标题「会员状态 / Membership status」、不显示 lede 与金色 Plus 身份，FREE 层操作进度由既有 sync card 承担；④ PLUS 与跨端只读保持金色「Plus 会员」活跃态 + 当前订阅卡 + 渠道说明，不出现免费版/升级标题/方案/订阅/恢复/管理/切换；⑤ 新键 `freeStatus` / `freeTitle` / `freeLede` / `statusTitle` / `upgradeHeading`（en + zh-Hans），Brass 仅用于已生效 PLUS、选中方案、价格与推荐标签。
>
> **2026-12-31 会员页 v5 首购优惠增量（用户确认，iOS 先行）**：现有季度自动续订会员（`keel.membership.quarterly`，$105.99 / 3 个月）首季 $0.99，首季后按正常价自动续订；不设全局活动窗口（界面不展示倒计时/限时话术；ASC 起止日期必选：开始=配置当天、结束取足够远期，默认建议 2030-12-31，创建后不可编辑只能删除重建）；年度价统一 **$359.99**（官网价格页与条款、requirements、brand 的 $352.99 随本批改为 $359.99）；Android 证书到位后做同等功能；各区商店等价换算。机制为 Apple 原生 Introductory Offer 挂现有季度商品（Pay Up Front、1 期、3 个月），不新建商品。展示仅在 iOS FREE 且单一 `introOfferVisible === true` 时：季度卡 Brass 标签「首季 {offerPrice}」+ 裸优惠价 + `introOfferSub`；选中季度按钮「订阅 — {offerPrice}」+ 13px `--text-body` 披露（按钮下、`aria-describedby`）并隐藏页脚 `autoRenewNote`；年度仍默认推荐、不加倒计时。无资格 / 优惠撤下 / 字段缺失 / 旧壳 / 刷新失败 / 离线 / 受限一律回原价 UI，无负面提示、不落盘；Paywall、Settings 根页、PLUS、Android、桌面不变。绝对表述（首次订阅 / 切换重订不适用）待沙盒实测 annual→quarterly 资格后定稿，当前按「每个 Apple ID 在同一订阅组仅可享受一次首购优惠，资格以 App Store 确认页为准」。规格以 [membership-hifi-20261220.md](membership-hifi-20261220.md)（v5，2026-12-31）§3.2.1 / §4 / §7 与高保真 [membership-hifi-20261220.html](membership-hifi-20261220.html) §1b、[membership-free-hifi-20261221.html](membership-free-hifi-20261221.html) §3 为准；Vera 设计评审报告 `vera-report-intro-promo-design-review-20261231.md`（P1 已回填，无剩余阻塞项）。

> **2026-12-20 权限中心与通知设置 IA 收敛（用户口径 + 总架构师平台事实，覆盖原独立 Notifications 页设计；2026-12-22 定稿已覆盖相册行/网络行/通知二态，以下为历史口径）**：应用内「App permissions / 应用权限」是唯一完整的权限中心入口，按系统设置普通列表呈现；2026-12-22 最终口径见 §6.4 与 [`permission-redesign-ui-20261222.md`](permission-redesign-ui-20261222.md)：删除相册行，新增无状态「网络 / Network」纯跳转行（新消息通知之后、录音与麦克风之前，`openAppSettings("app")`），通知行统一二态「已开启/未开启」，统一检查在创建/导入成功首次进入空聊天列表后执行。
>
> **2026-12-20 术语更正（用户口径）**：所有面向用户的自毁密码相关文案中文统一为「自毁密码」、英文定稿 **Self-destruct password**（句首小写 `self-destruct password`）；原有面向用户旧称谓停用。内部代码与契约保留 `duress` 命名不改。`packages/ui/src/i18n.ts` 的 `duress*` 键在 Task U 收口后的下一 UI 批次随实现修改并更新测试。
>
> **2026-12-21 D36 iOS 左缘滑动返回（最小范围，用户已批准）**：iOS 左缘滑动返回使用壳侧普通 `UIPanGestureRecognizer` 挂 `WKWebView.window`（delegate 仅放行左缘起点 ≤20pt、单指右向水平占优触摸；仅 D36 允许页 enabled，壳侧单一开关；0.3.45 替代 0.3.42 的 `UIScreenEdgePanGestureRecognizer` 方案，不依赖系统/WKWebView 内置边缘手势）满足既有阈值后经 guarded `window.__keelEdgeSwipeBack()` 触发共享 UI 现有 history guard + `backRouter`；仅覆盖**会话详情、新建会话、设置子页**，明确排除**媒体查看器和其他横向手势界面**（如扫码覆盖层等）；不改契约、不放宽范围，其余页面继续以页头返回与系统返回一致为准。详见 §1.3、§4.1 与 §13.1 第 7 项。
>
> **2026-12-21 联系人页 ContactPage 重设计定稿（用户已拍板方案 A：完整地址常驻展示、举报/屏蔽留会话菜单、居中开放身份头部、长昵称折行允许）**：用户反馈现行联系人页「地址」行只有标签与「复制地址」按钮、看不到地址本体，且头像/昵称/短地址混排在同一张卡。设计复审与高保真定稿见 [contact-hifi-20261221.md](contact-hifi-20261221.md) / [contact-hifi-20261221.html](contact-hifi-20261221.html)：定稿方案 A = 居中开放身份头部（头像 + 昵称，不放地址）+ 独立地址卡（完整地址可选中、可折行 + 标题行右侧带复制图标的次按钮 + 卡内内联 `role="status"` 状态反馈，统一取代原型 toast/实现 inline 不一致）+ 独立备注卡；删除 `2897bc4` 删值后遗留的孤立「地址」标签行；短地址不再放身份头部（仅无昵称时作名称回退）；长昵称折行允许、不截断；按钮不用原型整行 `dock-row`，保留整页结构；举报/屏蔽继续留在会话 `⋯` 菜单（不入页）；备选 B（默认短地址 + 按需展开）与备选 C（底部「安全」卡）未采用。§2.12 / §2.15 已同步为定稿正式基线；实现批按定稿文档修改 `ContactPage.tsx` / 样式 / 测试并交 bob 评审。

> **2026-12-16 整体 IA 改版（用户已确认高保真设计，主 PM review 通过，进入 0.3.10 实施，版本 bump 0.3.10；待 Nova 实现稿设计验收）**：整体重排与主 PM 审核意见已纳入本文与 [prototype.md](prototype.md)（旧原型文件 `prototype/index.html` 已于 2026-12-20 按用户指示删除；会员页 v3 以 [membership-hifi-20261220.md](membership-hifi-20261220.md) 为准）：
>
> - **根因写入规范**：New 本质是一次性动作（地址 + 首条消息后即进入会话），不应作为顶层 tab；导航收敛为 **2 个 top-level tab（Chats / Settings）**，New chat 改为 Chats 页头右上主操作并作为**全屏子页**（真实返回，返回/Android 系统返回均回 Chats），Chats 空态同时给主 CTA `New chat` 与次操作 `Share your address`；桌面侧栏同理（Chats / Settings + 顶部 New chat 主按钮）。**统一页头规范**：根页仅标题 + 必要操作、无返回；子页返回 + 标题 + 菜单/必要操作。验收清单加入「根页/子页返回一致性」（§13.1）。
> - **地址分享严格口径（2026-12-21 联系人页、2026-12-25 消息链接例外）**：全应用只有账号页、首启 Done（既有例外）、联系人页地址卡（对方地址）及消息链接相关表面（消息正文/媒体 caption 中的完整地址 token、地址确认面板、New chat 预填地址框）展示完整地址；Chats 空态与 New chat 的地址入口只跳转/唤起账号页现有 Copy / Show QR，不新增其他完整地址展示面、不在 New 页放新 Show QR 弹层。
> - **请求语义与词表**：New chat 页说明首条消息为 Message request（仅文字、对方接受后才能继续发送或添加媒体），按钮 `Send request`，待接受会话页给出等待说明；词表统一 `Chats` / `New chat` / `Send request` / `Message requests`。
> - **Settings（用户已确认）**：账号卡顶部不变；4 组 `Membership` / `General`（Appearance、Storage & data、App permissions）/ `Security`（Lock & password、Disappearing messages、Blocked accounts）/ `Help & legal`（Support、Report abuse、Community guidelines、Terms、Privacy、About Keel；版本 / Licenses / What Keel is 留 About）；会员行显示 `Free`、`Member until YYYY-MM-DD HH:mm`（PLUS，完整日期时分）或 `处理中…`（FREE 层 PROCESSING），不再显示价格（价格只在会员页；2026-12-20 v3）；**2026-12-20 起 General 不再有 Notifications 独立入口**，`App permissions` 为唯一权限中心入口；App permissions 页为单张卡片普通列表（图标 + 权限名 + 二态状态/动作文字；无相册行；含无状态网络行；所有权限行统一二态已开启/未开启），不设 legend/footnote/胶囊/自造标签、应用级通知开关或分区（§6.4 最终口径）；统一检查无自定义权限列表页。
> - **保留既有视觉体系与非目标**：无 FAB、搜索、群聊、已读；改版不塞新功能。
> - **落地约束**：设计文档与高保真原型已获用户确认、主 PM review 通过并进入 **0.3.10** 实施（版本 bump **0.3.10**）；共享 UI 由 **Nova 单写者**在语音路由共享 UI 之后**串行**实现，两平台 PM 同步壳侧边界；本批验收三项 = **语音路由、各类条款、最新布局设计**（法务正文本身 Android 0.3.9 已 PASS 不重验；条款入口可达性随新 Settings 分组同批复核）。实现完成后由 iOS/Android PM 发 Steven 做设计验收（按 §13.1 15 项清单与原型逐条核对，偏差列清单回报）。壳侧边界（Android 系统返回 / 隐藏 tab / 键盘贴底，iOS tab 与返回依赖）见 §13.2。当前共享 UI 仍为 3-tab + 五组基线（见 §13），实现稿待验收。
>
> **2026-12-17 Disappearing messages 入口迁移（用户裁定；原型 `prototype/index.html` 迁移时 hash `54804abc7c3e7e43f01a229330c66cbd61cb01fb6da2b2877da3596d58fe07e6`（高保真收尾后当前 hash `216d268a95be6324110519fbd8e35a739c12046d3dc27a54d254277012e0a410`），`shasum -a 256`）**：保持全局 `messageExpirySecs` 内核/契约不变，入口从 Conversation 菜单移到 **Settings 根页 Security 组** `Disappearing messages` 行（右侧当前值 `Off` / `24 hours` / `7 days`，读取失败或未知值留空；**2026-12-17 NL-3 已扩为 5 项 `Off / Next sign-in / 1 day / 3 days / 7 days` 与双说明，见顶部 NL-3 blockquote 与 §2.15，本行为迁移当时记录**）；点开同款 Quiet Dock `.sheet.sheet-dock` 面板（`role="menuitemradio"` + `aria-checked`、Close、选中即生效并关闭）。会话菜单不再有该项。面板说明文案更新为 `Applies to messages you send in all chats after you change this setting. Not per contact; already sent messages are not changed.` /「更改此设置后，你在所有聊天中新发送的消息都会按此处理；不按联系人分别设置，已发送的消息不受影响。」；读写仍经 `settingsGet` / `settingsUpdate`，未知/非法值不误高亮 Off 或任意项并显示失败提示；发布风险仍按 §2.15 / §13.4 release gate 挂起。详见 §2.15、§13.4。
>
> **2026-12-17 高保真收尾 4 项（用户要求先改原型再分配实现；Vera 只读评审后修订）**：原型 `prototype/index.html` 更新为 `216d268a95be6324110519fbd8e35a739c12046d3dc27a54d254277012e0a410`（`shasum -a 256`），涵盖：① **会员页 / Paywall（ST-06）**（**旧版描述，已被 2026-12-20 v3 取代**：FREE / PROCESSING / PLUS、US$359.99 年度与 US$105.99 季度、无订阅/同档按钮、季度↔年度双向切换与具体到期时间见文首 2026-12-20 条与 §6.3）；② **帮助与法律 / 关于 / Licenses（ST-07/08）**：文档页/弹层正文 14px / 行高 1.7 / 限宽 68ch、`h3` 15px/650 `--ice`、段距 12px；长文文档头部（返回/关闭）保持可见（实现 sheet 的 `.sheet-head` sticky top 0 + navy 底 + hairline）；Licenses 用组件/许可结构化清单（发布前替换为真实依赖许可清单）；移除原型「Prototype / 未开始」占位；About 保留 Version / Licenses / What Keel is。③ **Message requests（CH-01）**：`.req-actions` 三列等宽 `repeat(3, minmax(0,1fr))`，普通卡顺序 `Accept / Report / Reject`（合规排序，Report 在拒绝前），过滤卡 `Show / Report / Block`；过滤提示引文中性 `--muted`（Brass 仅会员）；引文 6 行截断；loading 用 176px 卡片骨架 + `Loading message requests…`、error 用 Settings 卡片语言 + Retry + 错误编号、empty `No message requests`；离线时写操作 Accept / Report / Reject / Block 禁用、`Show` 本地展开离线可用；Reject/Block 确认框复用 `useDialogFocus`（初始焦点、Escape、Tab trap、关闭回焦）。④ **Chats / Requests 边缘态**：离线统一全局连接横幅（`Can't connect. Pull to reconnect`，终态 `Can't connect`），保留已加载缓存列表与请求计数，写操作禁用，NETWORK Retry 走重连探测；基础 `.primary` / `.secondary` min-height 44（Android 48），空态 CTA 与错误 Retry 不再低于 44；`.skeleton` 与 `.refresh-strip .dot` 纳入 `prefers-reduced-motion: reduce`；Requests 子页底部按安全区让位；Chats 刷新失败保留已有缓存列表 + 错误/连接提示（仅无缓存冷启失败显示整卡错误）。实现返修随后按批分配。**实现边界与补充口径（Vera 评审回填）**：① 会员本批只改 `MembershipPage` / `MembershipPaywall` 文案与结构（自动续订口径、两档卡、CHECKING 态、Terms 链接 44、Manage subscription 占位；`canPurchase=false` 不接 StoreKit/Play Billing/真实商品价格；Paywall 同批按自动续订口径改，CHECKING/离线/禁用原因沿用实现既有状态口径）；Settings 根页账号卡/会员行在 checking/unknown 时不显示 FREE，改用中性 `CHECKING` 徽标 / 行值 `Checking…`；会员状态记录当前档位（`membership.plan`）：当前档卡标 `Current plan`，CTA 同档 `Renew {label} — {price}`、异档 `Switch to {label} — {price}`，Manage subscription 弹层只显示 `Keel Plus` 与已订阅档位，不跟随未购买的选中卡。② 文档本批只落结构与排版：`DocContent` 改为结构化 blocks + meta（`h3` / 段落 / 列表，`ul` padding-left 18、`li` margin-bottom 4、`doc-meta` 12px），正文逐段来自现有官网正式文本（`i18n.ts` 与官网为真源，**不得用原型示例替换或删减正式条款**），Licenses 现有 MIT 全文保留，原型 12 项清单仅为版式占位；真实依赖清单与完整许可全文列为发布前 release gate；zh-Hans 同步结构化。③ Requests 离线时写操作 Accept / Report / Reject / Block 禁用，`Show` 为本地展开、离线可用；在线 NETWORK 文案 `Network error. Nothing was changed.`（非 Chats 的 marked as read），离线 hint `Can't connect. Check your connection, then retry.`，Retry 走重连探测；引文 6 行截断后不提供整段展开（完整首条在会话内查看）。④ 离线横幅实现沿用现有全局 `.connection-banner` 样式规格（52px 单行、14.5/600、警示图标，直撇 `Can't connect. Pull to reconnect`），原型仅为近似；Chats 已有缓存刷新失败保留列表 + 错误/连接提示，仅无缓存冷启失败整卡错误。
> **2026-12-17 高保真收尾 4 项 · 阶段 1 实现状态（union；Vera 复评 P0/P1 通过、P2 清零；bob 复评 P0/P1 通过；Rhea iOS 无 P0/P1；待主 PM 提交）**：会员页 / Paywall 自动续订口径、两档卡（`role="radiogroup"` / `role="radio"` + `aria-checked` + roving tabindex/Arrow 键盘切换）、CHECKING 态（会员页与 Settings 根页 `CHECKING` / `Checking…`；无缓存且首次读取失败（含宿主缺少 `membershipStatus` 适配器）时会员页显示失败说明 + 重试，Paywall 预留 `checkingFailed`/`onRetry` props）、离线/`canPurchase=false` 禁用原因、Manage subscription 占位弹层（系统返回优先关闭 + 卸载/关闭 `isConnected` 焦点归还）、Paywall opener 焦点归还（`useLayoutEffect` 先于 `useDialogFocus` 捕获）、触控热区 44/48 已落码；文档 / 关于 / Licenses 已改为 `DocContent` 结构化 `blocks` + `meta`（`h3` / 段落 / 列表、`doc-meta` 12px/下边距 16px），正文逐字保留现有正式文本，Licenses 保留 MIT 全篇并标注真实依赖清单为发布前 release gate，文档 reader `rgba(233,244,242,.82)` / 14px / 1.7 / 68ch 居中、sticky `.sheet-head` 已在 Settings 与 Onboarding 同步。**已知实现边界（阶段 1）**：Settings 会员页已接通 `platform`、`onOpenDoc`、`backRef`，其 Terms/Privacy 链接、系统返回优先关闭 Manage、无缓存首次读取失败重试（组件内部 `runRefresh`）与 `canPurchase=false` 禁购说明在真实 App 已生效；`offline`、`products`、`onPurchase`、`onRestore` 仍为宿主 / IAP 接线预留（`SettingsScreen` 未透传），离线 / 购买错误 / Restore 分支待接线；`ChatScreen` 调用的 Paywall 尚未透传 `offline`、`onRestore`、`onUpgrade`、`onOpenDoc`、`checkingFailed`/`retrying`/`onRetry`，离线 / 错误 / Restore / 文档链接 / 首次读取失败重试在 Paywall 上待宿主接线生效；Paywall 本阶段不含 Manage subscription 与 Terms/Privacy（订阅管理收口在 Settings 会员页占位弹层），与 §6.3 设计稿差异按实现边界记录；Onboarding 文档 sheet 焦点陷阱为既有缺口，后续统一文档阅读器处理；radio 键盘模型已补齐（含方向键端点循环）。**后续测试/接线债**：焦点捕获顺序、Manage 返回键/卸载、radiogroup 事件接线目前以源码断言覆盖（仓库暂无 DOM 组件测试依赖，留待后续测试债）；Paywall 在触屏 WKWebView 下若 `document.activeElement` 为 body 则 opener 为空、关闭后不强行回焦，待宿主显式传入 opener ref 后补齐。**偏差说明**：`MembershipStatus` 现无 plan 字段且本批不改契约，前端无法可靠判断已订阅档位，故不渲染 `Current plan` / `Renew`，Plus 态 CTA 统一为中性 `Switch to {label} — {price}`；`endingSoon` 收敛为中性 `Your membership ends in N days. Manage your plan below.` /「会员将在 N 天后到期，请在下方管理方案。」；Manage 占位弹层只显示 `Keel Plus` 与已知到期日，不编造档位（待契约补 plan 后再接 Current plan / Renew）。阶段 2（Requests / Chats / `chats.ts`）未开始。
> **2026-12-17 高保真收尾 4 项 · 阶段 2 实现状态（union；Vera 复核 P0/P1 通过、P2 清零；bob 复核 P0/P1 通过、P2 清零；Rhea iOS 无 P0/P1；待主 PM 提交）**：Message requests（CH-01）与 Chats/Requests 边缘态已落码：`.req-actions` 三列等宽 `repeat(3,minmax(0,1fr))`，普通卡 `Accept / Report / Reject`、过滤卡 `Show / Report / Block`；过滤引文 `--muted`；`.req-quote` 6 行截断无展开、`white-space: pre-wrap`、`line-height: 1.45`；loading 176px `.skeleton.req-skeleton` + `Loading message requests…`，移除重复 `.chats-pad`，底部安全区；error 在线 `Network error. Nothing was changed.` / 离线 `Can't connect. Check your connection, then retry.`，NETWORK Retry 由 `retryNetworkPermission()` 返回的探测结论驱动（`networkPermission.ts` 最小增量：返回 `Promise<'ready'|'failed'|'unknown'|'unavailable'>`，旧调用方兼容；`failed` 保留错误卡/缓存错误、`ready` 本地刷新一次、`unknown`/`unavailable` 本地兜底一次；Requests `refresh` 加 in-flight drain/rerun 去重）；离线 Accept/Report/Reject/Block 禁用（含确认框 Reject 与函数内 `!online` 保护），`Show` 本地展开可用；Reject/Block 确认框 `useDialogFocus`（初始焦点、Escape、Tab trap、关闭回焦、系统返回优先关闭），提交中聚焦 Cancel/`aria-busy`，失败回确认按钮或错误/内联提示，成功后聚焦剩余首卡操作或返回按钮。边缘态：Requests/Chats 通过 `sessionStatus()` + `ws-status` 跟踪 online 并加 epoch 保护；Chats 不再因本地 `conversation_list` 成功置 online，`online` 由 `sessionStatus`/`ws-status`/探测 ready 驱动；沿用 KeelApp 现有全局 `.connection-banner`（52px/14.5/600/警示图标/直撇文案），不重复渲染页内离线条；Chats 错误区分在线/离线，已有缓存刷新失败保留列表与请求计数 + 内联 `.chats-error.refresh-error`（Retry/错误编号/冷却倒计时），仅无缓存冷启失败整页错误卡，demo 回退清 `refreshErrorCode`；基础 `.primary`/`.secondary` `min-height: 44px`（Android 48），`.skeleton` 与 `.refresh-strip .dot` 纳入 `prefers-reduced-motion: reduce`；en/zh 补 `errorOffline`、`retrying` 等文案。**边界与后续债**：New chat 离线保持可用（与原型一致，不禁用）；全局连接横幅沿用现有 KeelApp 实现；冷启 `online` 默认 `true`，首个 `ws-status`/`sessionStatus` 到达前可能短暂显示在线 NETWORK 文案；`chatsEdgeStates.test.ts` 以源码断言为主（仓库无 DOM 组件测试依赖），`networkPermission.test.ts` 有结论分类运行测试；`retryNetworkPermission()` 若复用进行中的静默探测失败可能返回 `failed` 而暂不弹对话框（窄竞态，再次 Retry 即走正常弹窗）；`chats.ts` 本阶段未改。
> **2026-12-17 NL-3 Disappearing 5 选项 UI 与 C-17 文件名展示实现状态（union；设计基线 `_meta/design-disappearing-messages-next-login.md` rev4 sha256 `2743fea652ef5a491bb30558be28df6b3da18e0cae22db8b034011f37bcf986a` + NL-0 契约 v9 `cc7cc95`；Vera 复核 P0/P1 通过、P2 清零；bob 复核 P0/P1 通过、无 P2；Rhea iOS 无 P0/P1；待主 PM 提交）**：设置页 Security 组 `Disappearing messages` 面板与摘要行改为 5 项固定顺序 **`Off`（`null`）/ `Next sign-in`（`0`）/ `1 day`（`86_400`）/ `3 days`（`259_200`）/ `7 days`（`604_800`）**（zh-Hans「关闭（不清理）/ 下次登录 / 1 天 / 3 天 / 7 天」）；`settingsSections.ts` `MESSAGE_EXPIRY_OPTIONS` 单源常量（新增 `MESSAGE_EXPIRY_NEXT_LOGIN_SECS = 0`、`MESSAGE_EXPIRY_3D_SECS = 259_200`，保留 `MESSAGE_EXPIRY_24H_SECS`/`MESSAGE_EXPIRY_7D_SECS`），`normalizeMessageExpirySetting` 显式 `===` 认 `null/0/86400/259200/604800`、其它归一 `"unknown"`，`0` 为合法设置不得真值判断/当作关闭或过期；`messageExpiryLabel` 86400 显示「1 天 / 1 day」；`selectMessageExpiry` 原样透传 `settingsUpdate({patch:{messageExpirySecs}})` 的 `null/0/86400/259200/604800`。面板保留 `role="menuitemradio"` + `aria-checked`、初始焦点、Tab trap、Escape/返回与 44/48 热区；说明为通用说明（关闭不清理、1/3/7 天到期自动清理、不按联系人、已发消息不变）+「下次登录」说明（每次打开 App 或重新登录并解锁后清除本机所有会话消息内容与媒体，保留会话列表；只清本机、不影响对方；本次登录期间新消息留到下次登录清除；EN/ZH 按设计稿 §1 定稿文案）。原型 `prototype/index.html` 已同步 5 项与双说明，hash `216d268a95be6324110519fbd8e35a739c12046d3dc27a54d254277012e0a410`（`shasum -a 256`）。**C-17 filename**：`ChatScreen.tsx` 调用 `MediaViewer` 时传 `fileName={owner?.attachments?.[0]?.filename}`；`MediaViewer` 既有 `fileName || t.chat.photo` 在有文件名时显示文件名、无则回退 `Photo`，不改布局；长文件名在 `.viewer-meta` 首 span 以 `min-width:0; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap` 截断，大小 span `flex:0 0 auto`；聊天气泡无其他 filename 展示点（未改）。**已知边界**：Outbox 中尚未落库的发送中图片（`PickedImage` 未携带 filename）打开查看器时回退 `Photo`，已落库消息显示 `MessageAttachment.filename`。**边界**：UI 不把 `0` 当 expiry 传给内核或显示为「已过期/立即」，仅作设置值；不新增/不改 `messageExpiry` 事件消费；`devCoreClient.ts` 既有旧风险注释未改（Nova 写域，后续统一处理）；Disappearing 内核消费（NL-1）仍在实现/待合并，发布门禁在 NL-1 落地并通过验收前保持挂起。
> **2026-12-17 `scan.ui_restart`（B3）实现状态（union；Vera 复核 P0/P1 通过、P2 清零；bob 复核 P0/P1 通过、无新 P2；Rhea iOS 无 P0/P1；待主 PM 提交）**：扫码覆盖层引入独立中性 `suspended` 阶段（`SCAN_SUSPENDED_PHASE`）：普通后台/控制中心/通知中心/系统弹窗（appstate 非 active / visibility hidden）时 live 阶段同步进入 `suspended` 并停会话，不渲染取景框/hint/torch/失败卡（仅保留顶栏与关闭）；`failed`/`blocked`/`error`/`unavailable` 保持原态；回前台按 `suspendedRef` 重检权限并自动重启预览一次（`restartDoneRef` 防循环），含 `active` 早于 `stopSession` settle 的 D30 窗口（等待 `pendingStopRef` 有界 4s 后继续，超时/拒绝不产生 unhandled rejection）。`scanFlowActive`/`stopFlow` 确保旧 flow 迟到失败/超时清理不会停掉新会话、不改 generation/订阅/torch；`scanError` 仍失败关闭到 `SCAN_FAILED_PHASE`。不新增日志/事件、不改事件词表/契约/壳层。**文档同步**：`docs/acceptance/final-acceptance-plan.md`（D-7、§10 两债标已闭 `e2162cf`、SCAN-I-04/05/06/10 观察点）与 `_meta/ui-redesign-20261215/scan-spec.md`、`scan-interaction.md` 已按独立 `suspended` 阶段与 D30 修复同步（2026-12-17，主 PM 授权）。**测试债**：`scan.test.ts` 有 `scanSuspendPlan`/`scanResumeDecision`/`scanFlowActive`/`waitForScanStop` 真实行为测试，生命周期集成仍以源码断言为主（无 DOM/fake-timer 组件测试）。
> **2026-12-17 Chat Quiet Dock 定稿（迁移前记录；原型 `prototype/index.html` hash `bf354827`；Vera 全聊天相关界面 P0/P1 清零，可进入实现评审）**：聊天页（消息气泡与分组/tail、composer、录音态）及二级/三级界面（Attach photo、选图 ≤9 / Preview、MediaViewer、Conversation 菜单、Disappearing messages、Message 菜单、ReportSheet / 回执、Contact / 备注、Block / Unblock）按 **§2.15** 执行；地址严格口径扩展到 ContactPage / ReportSheet / 会话与联系人身份卡（昵称 + 短地址，Copy 仍复制完整地址，统一规范小写 `kl1…`，见 §2.12）。实现约定（P1-2 / P1-5 / P2、状态保留清单、未决项）见 **§13.4**。原型为**英文单语**设计稿（`document.documentElement.lang="en"`），zh-Hans 以共享文案表（本地工作笔记 `_meta/ui-redesign-20261215/steven-chat-copy-and-secondary-review.md` §1，不入库）及 Chat 实现批 `i18n.ts`（en + zh-Hans）为准；原型不维护第二语言。分两阶段实施：阶段 1（`i18n.ts` / `ChatScreen.tsx` / `styles.css`）评审通过（Vera 2026-12-17），已由主 PM 提交为 `828a492`；阶段 2（`ContactPage.tsx` / `ReportSheet.tsx` / `MediaViewer.tsx`，含 P1-2 / P1-5 / P2-B 与阶段 1 遗留两项 P2）实现已落码并按 Vera 首轮评审返修，Vera 复核通过（2026-12-17），已提交 `2897bc4`（`ae2f9d4` Attach 去重、`45f7834` 触控 44 同批提交）。C 类未决项（C-4 回执 / C-5 提示句 / C-6 消息复制 toast / C-7 备注 toast / C-8 文档裁定 / C-9 Disappearing Quiet Dock 化 / C-12 原型字号 / C-14 录音到限 toast / C-19 Android 48dp 触控热区，及原型 Block toast 与 Copy address 大小写统一）已落码并 Vera 复核通过（2026-12-17），已提交 `cff9722`；原型当前 hash `3f22a7cdbcb0cc325b183fab124748b0a2539a3d0e6ccb2a861013bd5d7c9e6f`（C 类改动后，`shasum -a 256`）。Disappearing messages 采用 A+C（UI 接真实 settings、`devCoreClient.ts` 允许持久化 `messageExpirySecs` 供预览/测试；当时口径为不隐藏菜单项，入口位置后由本日 Disappearing 入口迁移裁定改为 Settings → Security，见上）；在内核批落地前该入口 **release gate 挂起**（§2.15、§13.4）。

---

## 0. 交互基线摘要

| 维度 | 基线 |
|---|---|
| 移动端导航 | 底部 2 个 tab：Chats / Settings（2026-12-16 用户确认）；Chats 页头右侧 `+`（New chat 主操作）打开 `+` 菜单（我的信息 / 添加对方，2027-01-02），两页均为全屏子页；不做第 3 个 tab、不做汉堡菜单、不做二级抽屉 |
| 桌面端导航 | 左侧栏 2 个目的地（Chats / Settings）+ 顶部 New chat 主操作（弹同一 `+` 菜单），内容区单列；不用底部 tab，不改变层级与操作方式 |
| 页头规则 | 根页（Chats / Settings）无返回箭头；子页（我的信息、添加对方、会话、消息请求、Settings 子页）统一返回 + 标题；原型与共享 UI 一致 |
| 层级深度 | 任意任务不超过 3 层：tab 根 → 列表 → 详情/子页 |
| 关键动作 | 举报地址 3 次点击（会话已打开：`⋯` → Report → 分类；从 Chats 打开会话共 4 次；请求卡从 Chats 4 次 / 已打开 2 次）；拉黑 4 次点击；删除账号 6 次点击 + 密码 |
| 行内操作 | 会话列表行支持左滑四动作（置顶/未读/折叠/删除）与长按/右键/键盘动作面板，删除必须确认弹层（2026-12-22）；其他列表行只点击进入/切换；消息长按出上下文菜单；不做滑动拉黑或忽略关系 |
| 弹层 | 短上下文用底部弹层；内容型/多步用整页；确认用对话框；禁止层层嵌套 |
| 设置 | 顶部账号卡（头像/昵称 + Plus/Free 小徽标）+ 4 个分组（2026-12-16 用户确认）：Membership、General、Security、Help & legal；会员行显示 Free / Member until YYYY-MM-DD HH:mm（PLUS，完整日期时分）/ 处理中…（FREE 层 PROCESSING），价格只在会员页；General 不再设 Notifications 独立入口，App permissions 为唯一权限中心入口（普通权限列表：图标 + 权限名 + 二态状态/动作；含无状态网络行、所有权限行二态已开启/未开启、无相册行；§2.17、§6.4）；Security 固定 4 行顺序：Lock & password → Auto-decrypt messages → Disappearing messages → Blocked accounts（§2.19，2026-12-26）；语言跟随系统，不设语言项 |
| 消息显示（2026-12-26，v16） | 自动解密消息默认开启；关闭或设置读取失败时消息显示中性加密信封，点按/Enter/Space 逐条揭示；揭示明文仅存 JS 进程内存 LRU 1,000 条（不落盘）；请求卡折叠由内核 `request.filtered` 单源判定，Show 后紧凑信封揭示；详见 §2.19 |
| 首启 | 4 步；条款与创建/导入合并为第 1 步；条款、助记词、密码不可跳过；Done 显示地址（KL 前缀）与必填昵称，头像不问；生物识别进 App 后在设置开启 |
| 非目标 | 不做隐藏手势、不做需要学习的手势、不做多层菜单、不做每屏多个主按钮 |

---

## 1. 导航模型

### 1.1 移动端：2 个 tab 的取舍（2026-12-16 用户确认）

**推荐：2 个 tab —— Chats / Settings；Chats 根页页头右上主操作 `+`（`New chat`）打开「我的信息 / 添加对方」双选项菜单（2027-01-02）。**

| tab | 职责 | 为什么必须在顶层 |
|---|---|---|
| Chats | 消息请求入口 + 已接受会话列表；页头提供 Lock now 与 `+`（New chat 主操作，打开 `+` 菜单） | 使用频率最高，必须是应用默认落点；新建会话是 Chats 的从属动作，不是独立目的地 |
| Settings | 账号卡、Membership、General、Security、Help & legal | 安全与合规入口必须稳定可达，不能藏在头像或菜单里 |

- **根因（写入规范，2026-12-16 用户确认）**：New 本质是一次性动作（输入地址与首条消息后即进入会话），不是可反复停留的顶层目的地；把它做成 tab 会让根页/子页返回语义打架（作为根页不应有返回，但新建流程又需要返回 Chats），也占用底部栏、在键盘弹出时与输入区冲突。这是共享 UI `NewChatScreen` 出现“假返回”的结构根因，本次从导航结构上消除，而不是只加隐藏条件。
- **改版结果**：改为 Chats 页头主操作后，New chat 是 Chats 栈内的**全屏子页**，页头有真实返回箭头，返回与 Android 系统返回都回 Chats；同时“新建会话”在 Chats 首屏仍 1 次点击可达。旧 3-tab 基线（Chats / New / Settings）仅作为当前共享 UI 已落地现状说明（见 §13），不再作为新实现口径；新导航随 0.3.10 布局改版由共享 UI 单写者 Nova 在语音路由共享 UI 之后串行实现。
- 底部 tab 是**根**，每个 tab 保留自己的导航栈；再次点击当前 tab 回到该 tab 根页（1 次点击）。
- **根页/子页页头与返回一致性（P0，2026-12-16 生效）**：
  - 根页（Chats、Settings）页头只有标题与必要操作，**不渲染返回箭头**。Chats 页头左侧为空（2027-01-02 起分享图标删除），右侧依次为 Lock now（图标按钮，次级）与 `+`（纯气泡加号图标按钮，无文字/边框/背景，主操作，44×44 热区，点击打开 `+` 菜单：我的信息 / 添加对方）；Settings 根页仅标题。
  - 子页统一为「返回箭头 + 标题（+ 需时的右侧操作）」：会话页 CH-02、消息请求 CH-01、「我的信息」（`shareAddress`）、「添加对方」（`new`，从 `+` 菜单 / 空态主按钮 / 消息链接预填 / 深链进入）、Settings 各子页都显示真实返回箭头；返回回上一级。
  - 「添加对方」不再声明为“根页”。当前共享 UI `NewChatScreen` 在旧 3-tab 下无条件渲染的 ← 属于假返回；0.3.10 布局改版落地后，作为 Chats 栈内子页保留同位置 ← 作为**真实返回**（指向 Chats），并同步隐藏底部 tab、支持 Android 系统返回；「我的信息」同（从「添加对方」拦截块进入时返回回 Step 1 并保留草稿，见 §1.3 / §2.1）。
  - 原型与共享 UI 必须使用同一套页头结构、图标位置与文案词表（Chats / My info / Add someone / Send request / Message requests）；验收清单见 §13.1。
- **会话页、「我的信息」/「添加对方」与 Settings 子页隐藏 tab（2026-12-22 更新；2027-01-02 入口收敛）**：移动端进入会话页 CH-02、我的信息 / 添加对方全屏子页或 Settings 子页后隐藏底部 2 个 tab，输入区/底部动作贴近键盘或屏幕底缘；Chats、Settings 根页仍显示 tab，返回根页时恢复选中 tab。桌面端左侧栏不隐藏。代价：会话页 → Settings 由「1 次点 tab」变为「1 次返回 + 1 次点 tab」= 2 次，仍在 3 层约束内。
- 不做汉堡菜单、不做侧滑抽屉、不做 “More” tab、不做第 3 个 tab、不做悬浮按钮。
- 未读在 Chats tab 与列表行上用点/数字表示；打开会话即清零该行未读。**2026-12-24 覆盖**：iOS 应用图标显示完整未读数字角标（按 Chats `totalUnread` 口径：待处理请求计入、折叠会话排除、手动标未读不计数字；前台/可见本地权威校准 + 后台 NSE 本地账本近似，原始整数不自行封顶；Android 不写角标，见 [push-v1-draft §3.1a](../contract/push-v1-draft.md)）。
- Chats tab 数字默认包含未读会话与待处理消息请求，不含发送方 Pending（**2026-12-08 已确认**，见 [原型文档](prototype.md) 7.1）；行内数字只表示该会话未读。
- 消息请求入口固定在会话列表上方，默认仅在待处理请求数 > 0 时显示（**2026-12-08 已确认**）；未接受请求不进入主列表。
- 会话列表行支持左滑四动作（置顶/未读/折叠/删除）与长按/右键/键盘动作面板（2026-12-22；删除必须确认弹层，左滑/全滑永不直接删除）；不做行内常驻更多按钮、不做搜索或悬浮按钮、不做滑动拉黑/忽略关系。不做下拉刷新；唯一例外是 2026-12-10 Q7：列表下拉只重拉头像/昵称资料缓存，不重拉消息、不改未读、不显示骨架。历史口径（2026-12-21 前）：会话列表只点击进入、不做滑动/长按。
- **Chats 空态（2026-12-16 用户确认；2027-01-02 入口收敛）**：显示 “No conversations yet” + 一句机制说明（新聊天以消息请求开始；添加对方开始聊天，或分享自己的地址让别人添加你）+ 主按钮 **添加对方 / Add someone**（primary，进入「添加对方」Step 1）+ 次按钮 **我的信息 / My info**（secondary，进入「我的信息」页）。Chats 页头左侧分享图标已删除；空态不展示完整地址或二维码，不新增地址展示面；完整地址展示面严格口径以 §2.12 / §13.1 #9 为准（账号页、首启 Done 既有例外、联系人页地址卡、消息链接相关表面及我的信息页；2026-12-21 / 2026-12-25 / 2027-01-02）；本人二维码/地址只在「我的信息」页展示，「添加对方」页内不再有分享卡（见 §2.12、§7）。

#### 1.1.1 底部 tab 与页头操作视觉规格（2026-12-13；2026-12-16 改 2 tab）

- **结构**：24px 内联图标在上、12px 标签在下，图标与文字间距 2–4dp；整项在 tab 栏内垂直居中，标签单行、不截断；底部只有 Chats 与 Settings 两项，均分宽度。
- **图标语义**：Chats = 对话气泡，Settings = 齿轮；同一线性风格、同一描边粗细（1.75–2px），不混用实心与线性图标。New chat 不再是 tab 图标，改为页头纯气泡加号图标按钮（用户提供的填充式气泡加号 SVG，无文案/边框/背景；桌面侧栏 New chat 同步使用该图标）。
- **颜色**：未选中为 muted；选中用 signal（深色底上的主要强调色）或 ice（需要更高对比时二选一，不叠加两种强调）；不新增第四种强调色。图标与标签同色。
- **底与边界**：非胶囊例外下 tab 栏透明或与页面同底，**不给每个 tab 加卡片底、圆角按钮框、边框或阴影**；若设计确需保留底，只允许整行 ≤8% 提亮的浅底，不加边框与阴影。**Android 窄屏（<900px，实际断点 `@media (max-width: 899.98px)`；桌面 ≥900px）悬浮胶囊例外（Rhea 评审 P3 回填，2026-12-23）**：Android 窄屏使用共享 UI 胶囊底栏（`html.keel-platform-android` + `@media (max-width: 899.98px)`）：`.tabbar` 去顶边（`border-top: 0`）、保持透明并居中，`.tablist` 为宽 `min(280px, 100%)`、圆角 `999px` 的居中悬浮胶囊（1px `--tabbar-glass-border`、`--tabbar-glass-bg`、`backdrop-filter: blur(20px) saturate(1.5)`、阴影），选中项为圆角胶囊浅底（`--tabbar-selected-bg`）；胶囊内 `.tab` 使用紧凑 padding/gap/圆角（`padding: 4px 8px`、`gap: 2px`、`border-radius: 999px`）与选中字重 600，未读徽标为紧凑 16px 高 + 2px `--tabbar-glass-bg` 玻璃 ring（`box-shadow`）；语义、命中区（≥48dp、整块命中）与 aria 规则不变。iOS 使用原生 `UITabBar`（iOS 26+ 为系统 Liquid Glass，iOS 15–25 沿用经典系统栏外观；`html.keel-native-tabs-visible` 隐藏 Web `.tabbar`，桥缺失时回退 Web tab 栏），桌面 ≥900px 保持 220px 左侧栏。**导航栏、tab 栏与页面背景（2026-12-23 更新，原生栏后再次确认）**：浅色主题下页面背景 `--bg` 与栏背景 `--bar-bg` 统一为纯白 `#FFFFFF`（`.chats-head` / `.settings-head` / `.chat-head` / `.export-head` 与 `.tabbar` 使用 `--bar-bg`；Android 窄屏胶囊例外：`.tabbar` 透明，胶囊使用 `--tabbar-glass-*` 玻璃 token，底部 Home Indicator 背景延伸仍用 `--bar-bg`）；iOS 原生栏、启动屏 `LaunchBackground`、窗口/WebView 背景与首帧内联底色同步为 `#FFFFFF`；深色主题 `--bg` / `--bar-bg` 仍为 `#0b1220`。
- **触控**：每项触控高度 ≥48dp、宽度均分；命中区域覆盖图标 + 标签整块，不局限于字形本身。
- **未读徽标**：数字徽标压 Chats 图标右上角，99+ 封顶；signal 底 + navy 字，最小 15dp 高；无未读时不渲染徽标。`aria-label` 本地化：en `Chats, N unread`；zh-Hans `聊天，N 条未读`。徽标容器 `aria-hidden`，数字只由 aria-label 读出，不重复播报。
- **Chats 页头主操作 `+`（New chat）**：位于页头右侧 Lock now 图标之后（最右）；32×32px 图标按钮（::after 扩至 44×44 热区），无文字、无边框、无背景，仅 18px 气泡加号图标（填充式 currentColor，与相邻 24px 线性导航图标视觉对齐）；`aria-label="New chat"`（zh-Hans「新建聊天」）、`aria-haspopup="dialog"`、`aria-controls="chats-new-menu"`、`aria-expanded`（菜单开/关同步）。**2027-01-02 起点击打开 `+` 菜单**（`.sheet-dock` 底部弹层，见下条与 §2.1），不再直接进入页面；空态主按钮「添加对方」与 `+` 菜单「添加对方」进入同一页面，不形成两个不同流程。
- **`+` 菜单（2027-01-02）**：`.sheet-wrap[role="dialog"][aria-modal="true"][aria-labelledby="chats-new-menu-title"]#chats-new-menu`（`--scrim` 遮罩、底对齐、点击遮罩空白处关闭〔新增 `onClick`，仅 `event.target === event.currentTarget`〕）> `.sheet.sheet-dock.new-chat-menu`（`--sheet-bg`、`border-top: 1px solid var(--border-control)`、`20px 20px 0 0` 圆角、`padding: 10px 16px calc(22px + var(--keel-safe-bottom, 0px))`、`max-height: 82%`、`overflow-y: auto`）：`.sheet-handle` 36×4 + `.sheet-head`（`h2` 20px/600 `New chat` /「新建聊天」+ `.ghost` 关闭按钮 `data-native-close`、`aria-label` 同文案、`min-height: 44px`）+ `.dock-group.new-chat-menu-list[role="menu"]`（`gap: 10px`）内两个 `button.dock-option.new-chat-menu-option[role="menuitem"]`（`min-height: 60px`、`padding: 12px`、`gap: 12px`、`1px solid var(--control-border)`、14px 圆角、`--surface` 底；`.dock-icon` 36×36 / 圆角 10 / `--surface-2` 底 / 20px 线性图标 `--accent-ink`；`.grow` 内 `strong` 17/600 `--text` + `.sub` 13px/1.4 `--text-muted`；`.chev` 18px `--text-muted`）。顺序：我的信息（上，二维码图标）/ 添加对方（下，人物加号图标）；实测行高 zh 约 67px（两项 67.4px）、en 首项两行说明约 86px（85.6px）。桌面 ≥900px 为居中底部卡片（`max-width: 480px`、`width: calc(100% - 48px)`、`margin: 0 auto 24px`、16px 圆角、四周 `1px solid var(--border-control)`）。**微调限定在 `.new-chat-menu` 作用域**（`.new-chat-menu .dock-option` / `.new-chat-menu .dock-icon` / `.new-chat-menu .dock-icon svg` / `.new-chat-menu .sub` / `.new-chat-menu-list`），不改全局 `.dock-option` / `.dock-icon`（Attach 弹层共用）。语义与键盘复用 `useDialogFocus` + `useMenuKeyboard`（`[role="menuitem"]`）：初始焦点首项、↑/↓/Home/End 循环（roving tabindex）、Tab 只在关闭与当前选项间循环、Enter/Space 激活、Esc / 系统返回关闭并回焦触发元素；菜单开合并入 `modalOpen` 使底层 `inert`。
- **图标按钮**：所有图标按钮（返回、Lock now、会话菜单等）视觉 32×32、热区 ≥44×44，带本地化 `aria-label`；根页不得出现返回图标。导航栏所有线性 SVG 图标统一为 24×24px、viewBox 24、stroke 1.8（返回、会话菜单三点、锁定；导出页返回同为 24×24px）；实心 New chat 气泡加号用 18px 盒以平衡视觉尺寸。**2027-01-02 起 Chats 页头左侧不再有分享图标**（原 `Share your address` 按钮、`chats-share` 样式与 `t.chats.shareAddress` 键删除）。
- **桌面 ≥900px**：左侧 220px 固定栏，图标 + 文字横排、行高 ≥44px；选中行用浅底（不描边、不加圆角卡片）；顶部品牌区与 `New chat` 主操作（点击弹同一 `+` 菜单）、底部地址块保留；图标保持 24px，不因宽度放大。
- **行为不变**：每个 tab 独立导航栈；再次点击当前 tab 回该 tab 根页；根页返回即退出（Android 再按一次退出提示，iOS 不拦截）；键盘方向键在 tab 间移动、Home/End 跳首尾、Enter/Space 激活。会话页与「我的信息」/「添加对方」隐藏底部 tab（见 §1.1），桌面左侧栏不受影响。

### 1.2 桌面端：左侧栏

- 左侧栏固定 2 个目的地：Chats / Settings；顶部品牌区，其下为 **New chat** 主操作按钮（2027-01-02 起点击弹出与 Chats 页头 `+` 相同的 `+` 菜单，桌面为居中底部卡片），底部当前地址。
- 内容区单列；打开「我的信息」/「添加对方」、会话、设置子页时内容区替换，不弹二级窗口、不做双栏详情；各子页在内容区页头显示真实返回箭头。
- 不因窗口变宽而增加新的导航层级；不做顶部菜单栏里的重复入口。
- 键盘：Tab 顺序跟随视觉顺序；Enter 激活；Esc 关闭弹层/对话框；不要求自定义快捷键。系统标准快捷键（如 Cmd+, 打开设置）可选，不作为唯一入口。

### 1.3 返回规则

| 场景 | 行为 |
|---|---|
| 打开会话 | 进入 Chats tab 的详情层并隐藏底部 tab；返回回到 Chats 列表并恢复 tab |
| 打开消息请求 | 进入 Chats tab 的请求列表；返回回到 Chats 列表 |
| 打开「添加对方」（原 New chat） | 从 `+` 菜单选「添加对方」、Chats 空态主按钮「添加对方」或消息链接预填 / 深链进入全屏子页（`new` kind）；页头返回 / Android 系统返回回到 Chats；离开后清空未发送的地址与首条消息；不显示底部 tab |
| 打开「我的信息」 | 从 `+` 菜单选「我的信息」或 Chats 空态次按钮「我的信息」进入全屏子页（`shareAddress` kind，`openShareAddressPage` 重置 Chats 栈，返回回 Chats 列表）；从「添加对方」Step 1 本人地址拦截块「查看我的信息」进入时经 `pushShareAddressPage` 压栈（不重置栈），返回回到「添加对方」Step 1 并保留已输入地址与拦截提示；不显示底部 tab |
| 从「添加对方」发送请求 | 点击 Send request 后发送首条消息并打开 CH-02（请求待接受，输入区禁用，提示等待接受）；返回回到 Chats 列表，该会话带 `Pending` 徽标；「添加对方」重置 |
| Chats 页头左侧分享图标 | **2027-01-02 删除**：页头左侧为空；本人二维码 / 地址 / 复制 / 保存二维码改在「我的信息」页（见 §2.1、§2.12）；`+` 菜单是唯一新建入口 |
| 接受消息请求 | 请求卡片消失，会话进入 Chats；接受后可直接进入会话 |
| 设置子页 | 返回上一级；设置最深为三级（根 → 账号 → 删除账号；根 → 锁定与密码 → 修改密码） |
| 弹层/对话框 | 返回/Esc 先关闭最上层弹层；关闭后才触发页面返回 |
| 根 tab | 移动端系统返回退出应用（Android）或交还系统（iOS）；不拦截根页返回；Chats / Settings 根页顶部均无返回箭头 |
| 子页统一 | 子页顶部统一显示返回箭头 + 标题（+ 需时的右侧操作），返回回上一级；「添加对方」/「我的信息」/ 会话页 CH-02 未接受请求等子页返回不留下部分状态（「我的信息」从「添加对方」拦截块进入时返回保留 Step 1 草稿） |
| 锁定页 | 返回无效；只能解锁；不自毁密码路径无提示 |
| 删除账号/不可逆操作 | 操作完成后进入 onboarding；中途返回不执行删除 |

- iOS 左缘滑动返回使用壳侧普通 `UIPanGestureRecognizer` 挂 `WKWebView.window`（delegate 仅放行左缘起点 ≤20pt、单指右向水平占优触摸；仅 D36 允许页 enabled，壳侧单一开关）满足现有阈值后经 guarded `window.__keelEdgeSwipeBack()` 触发共享 UI 现有 history guard + `backRouter`，按 D36 最小范围仅覆盖**会话详情、新建会话（添加对方）、我的信息（`shareAddress`）、设置子页**，明确排除**媒体查看器和其他横向手势界面**；其余子页以页头返回与系统返回一致为准，不与系统返回冲突。
- Android 硬件返回遵循同一顺序：弹层 → 页面 → 根 tab → 退出。
- 桌面端 Esc 只关闭弹层/对话框；页面返回用左上角返回按钮或浏览器式返回（若外壳提供）。
- 深度链接：已接受地址直接打开会话；未接受地址打开 New chat 并预填地址；不提供隐藏路由。

### 1.4 从任意页面回到主任务的步数

| 起点 | 目标 | 步数 |
|---|---|---|
| Settings 根页 | Chats | 1 次点击（tab） |
| 会话页 | Chats 列表 | 1 次返回 |
| 会话页 | Settings | 1 次返回 + 1 次点击（tab）= 2 |
| Settings 子页 | Chats | 1 次返回 + 1 次点击（tab）= 2 |
| 举报表单（弹层） | 原会话 | 1 次关闭 |
| 删除账号页 | Settings | 2 次返回 |
| Chats 根页 | 新建会话（添加对方） | 2 次点击（`+` → 菜单「添加对方」）；空态 1 次点击（主按钮「添加对方」） |
| Chats 根页 | 查看我的信息 | 2 次点击（`+` → 菜单「我的信息」）；空态 1 次点击（次按钮「我的信息」） |
| Settings 根页 / 子页 | 新建会话（添加对方） | 3 次（Chats tab → `+` → 「添加对方」） / 4 次（返回 → Chats tab → `+` → 「添加对方」） |
| Chats 空态 | 查看/分享自己的地址（我的信息） | 1 次点击（次按钮「我的信息」） |

**硬性约束：**任何任务的页面层级不超过 3 层（tab 根 → 列表 → 详情/子页）；不出现“设置 → 安全 → 黑名单 → 详情 → 操作”这类四级路径。弹层不计层，但不得嵌套。

---

## 2. 关键任务的最少操作序列

**计数口径：**

- “点击”= 一次 tap；“手势”= 长按、滑动、扫码等，单独计数；输入文字、系统权限弹窗不计入点击。
- 默认从**已解锁、停在 Chats** 开始；从其他页面开始会注明。
- 每条序列给“到达任务入口”和“完成任务”两个数字，避免把“打开表单”和“提交”混在一起。

### 2.1 添加联系人并发第一条消息（2026-12-17 两步向导；2026-12-28 新建聊天页改版；2027-01-02 入口收敛：`+` 菜单 + 我的信息页）

| 路径 | 操作序列 | 点击/手势 |
|---|---|---|
| 扫码 | Chats → `+`（1）→ 菜单「添加对方」（1）→ 扫描二维码行（1）→ 扫描二维码（手势）→ Next（1）→ 输入首条消息 → Send request（1） | 5 次点击 + 1 次手势 + 输入 |
| 粘贴 | Chats → `+`（1）→ 菜单「添加对方」（1）→ 点地址框（1，弹原生粘贴卡）→ Paste（1）→ Next（1）→ 输入首条消息 → Send request（1） | 6 次点击 + 输入 |
| 手动输入 | Chats → `+`（1）→ 菜单「添加对方」（1）→ 输入地址 → Next（1）→ 输入首条消息 → Send request（1） | 4 次点击 + 输入 |

> 从 Chats 空态主按钮「添加对方」直接进入 Step 1 时每条路径少 1 次点击（4 + 手势 / 5 / 3）；桌面侧栏 `New chat` 弹同一 `+` 菜单，点击次数同 `+`。

- 入口：Chats 页头 `+` 菜单选「添加对方」、Chats 空态主按钮「添加对方」，或消息链接预填 / 深链直接进入（不弹菜单）；进入全屏子页 **CH-03 添加对方（Add someone，`new` kind）**，不显示底部 tab。**两步：Step 1 地址 → Step 2 首条消息**，不增加第三页；**2026-12-28 改版起无步骤条、lede、副标题与地址框可见 label/Required**。页头返回箭头 + 标题 step-aware：Step 1 `Add someone` /「添加对方」（`newChat.title`）、Step 2 `Send request` /「发送请求」（复用 `newChat.sendRequest`，2027-01-02）。返回为 step-aware：Step 2 返回 → Step 1，保留地址与首条消息草稿并清除错误；Step 1 返回 → Chats，清空未发送内容；发送中返回直接离开页面，不自动重发。
- **Step 1 地址**：无可见 label（仅 `aria-label` = `Their Keel address` /「对方的 Keel 地址」=`newChat.addressLabel`，2027-01-02 由「我的 Keel 地址」改为目标导向；`aria-required="true"`）；占位 `“Paste to recognize” or enter address` /「「粘贴识别」或手动输入 Keel 地址」；输入框 id `keel-new-address` 为多行自适应 `textarea`（`rows={1}`、随内容增高、`enterKeyHint="next"`），外容器 `.new-chat-address-field` 用 `--input-bg` 填充、6px 圆角并**内嵌主按钮 `Next` /「下一步」**（位于字段右侧；地址 `trim()` 为空或 busy 时禁用，查询中显示 `Checking address…` 并禁用地址框，见 `ui-style-guide.md` §6.13）。地址 helper 与地址类错误共用字段下同一槽位（错误替换 helper，`role="alert"`，`aria-invalid` / `aria-describedby` 指向 `keel-new-address-error` / `keel-new-address-hint`，重新输入即清除错误）。**点击地址框在两端弹出原生粘贴卡并锚定光标**（iOS 系统编辑菜单紧挨光标下方；Android 原生卡片下方优先、空间不足翻上方；程序化聚焦不弹卡；见 `ui-style-guide.md` §6.4、§9）；没有独立的 Paste 按钮，也不自动读取剪贴板。粘贴内容中的换行符被剥除；Enter 等价点击 Next（忽略 IME 组字）。旧 CTA 下方提示槽已移除。
- **Step 1 扫码入口**：位于地址行下方独立整行列表行按钮 `.new-chat-scan`（`min-height: 80px`、14px 圆角、`--surface` 底 + `--line` 边：左侧 26px 扫描图标 `--accent-ink`、中间 16px/600 标题 + 13px `--text-muted` 副标题、右侧 20px `--accent-ink` chevron `›`）；仅 `scanEntryAvailable` 时渲染，查询中禁用；点击前先 blur 地址框再打开扫码层，回填地址并留在 Step 1，不自动前进。
- **Step 1 本人地址拦截（2027-01-02；替代原页内分享区块）**：`Next` / Enter 时在 `directoryLookup` 之前以 `normalizePeerAddress` 比较本人地址（`ownAddress` 未就绪时不拦截）；命中时不发请求、不进 Step 2，字段下槽位显示 `.new-chat-self[role="alert"]#keel-new-address-self`（`--surface-2` 底 + `--line` 边、12px 圆角、`padding: 10px 12px`：提示 `newChat.ownAddress`「这是你的 Keel 地址，请分享给朋友，让他们添加你。/ This is your own Keel address. Share it so others can add you.」+ 文本按钮 `newChat.viewMyInfo`「查看我的信息 / View my info」›，`--accent-ink` 15px/600、`min-height: 44px`）。点击「查看我的信息」经 `pushShareAddressPage` 压栈到「我的信息」页（不重置 Chats 栈），返回回到本页 Step 1 并保留已输入地址与拦截提示；拦截态不置 `aria-invalid`、`aria-describedby` 指向 `keel-new-address-self`，输入变化即清除并回默认 helper。**页内不再展示本人二维码 / 地址 / 复制卡**：原 `.new-chat-share-block`、`ShareAddressCard.tsx` 与 `newChat.sharePrompt/shareHint` 已删除；本人二维码、完整地址、复制地址与保存二维码改在「我的信息」页（见下条与 §2.12）。
- **「我的信息 / My info」页（2027-01-02）**：入口为 `+` 菜单「我的信息」、Chats 空态次按钮「我的信息」，或「添加对方」Step 1 拦截块「查看我的信息」（`pushShareAddressPage`）；全屏子页（原 `ShareAddressScreen` 演进，`shareAddress` kind，隐藏底部 tab，支持系统返回与 iOS 左缘滑动返回）。居中身份卡（头像 56 + 昵称，无昵称回退短地址 +「我的 Keel 地址」标签 + 可选中完整地址块 `displayAddress(ownAddress)` **大写显示** + 220×220 二维码 + 说明）+ 卡下主按钮 `Copy address` /「复制地址」+ 次按钮 `Save QR` /「保存二维码」+ `role="status"` 状态行；**无扫码动作**；复制写规范小写 `kl1…`（`copyAddressText`），保存二维码走 `qrPngBase64` + `platform.saveImageToGallery`。`ownAddress` 未就绪显示 `profile.loading` 并禁用两按钮；`profileGet` 失败静默回退。结构细节见 §2.12 与 `ui-style-guide.md` §6.13。
- **Step 2 Send message**：顶部收件人摘要卡仅显示 `shortAddress(resolvedAddress)`（`To` 12px muted + 地址 15px/600 单行省略）+ `Change`（44px 热区，`aria-label="Change address"`）；`shortAddress` 对 ≤22 字符地址返回原串是既有实现（`chats.ts:20-24`），同一函数同口径，不构成新增完整地址展示面。字段 `First message`（可见 label + `Required`），输入框 id `keel-first-message`、`enterKeyHint="send"`；说明写清请求语义：“Your first message is sent as a message request (text only). They need to accept before you can send more or add photos and voice.”（zh-Hans 同步）；主按钮 `Send request` 全宽 primary，消息 `trim()` 为空、超限或 busy 时禁用，发送中显示 `Sending…`；发送失败错误显示在 CTA 上方（`role="alert"`），留在 Step 2 可重试；CTA 下方保留 `min-height: 18px` 动态提示槽：空消息显示 “Write a first message to enable Send request.”，有消息后隐藏但保留槽位；超限时由消息组内 `composer-limit` 说明，不重复空消息提示。
- `Change` 与 Step 2 返回回 Step 1，保留地址与消息草稿、清除错误、`resolvedAddress` 置空，再次 `Next` 重新校验。扫码回填写入地址并留在 Step 1，不自动前进。Chats 空态主按钮「添加对方」只是进入同一「添加对方」子页（Step 1）的快捷方式，空态次按钮「我的信息」进入我的信息页，均不是第二套流程。
- 地址在 `Next` / 地址框 Enter 时做精确查询（`directoryLookup`），不做猜测或自动更正；`!exists` → notFound、`INVALID_INPUT` → invalidAddress、`NETWORK` → networkError、其余 → checkFailed，均留在 Step 1 就近提示。
- 首条消息只允许纯文字；首条请求受密文 4 KiB 上限约束（约 3.7 KiB UTF-8 明文，严于会话 15 KiB 上限），超限时在字段下提示并禁用发送、不自动截断；附件按钮在请求被接受前不可用。
- Send request 成功即发送首条消息并打开该会话 CH-02（请求待接受）：页面显示 “Request sent — waiting for acceptance. They need to accept before you can send more or add photos and voice.”，输入区禁用并说明原因，不额外弹窗；发送方会话在 Chats 列表显示 `Pending` 徽标，首条请求不提供取消（**2026-12-07 已确认**）。
- 对方接受后请求转为正常会话，输入区与附件/语音恢复；不要求发送方再确认。
- 键盘：Step 1 地址框与 Step 2 消息框键盘展开时 `Send request` 必须完整可见或可滚动到键盘上方；共享 UI 保留 `html.keel-keyboard-open .content.new-chat` 底部 24px 滚动余量；Step 1→2 切换后内容区回滚顶部并聚焦 `#keel-first-message`。

### 2.2 处理一条陌生消息请求（接受 / 拒绝 / 拉黑）

| 动作 | 操作序列 | 点击 |
|---|---|---|
| 进入请求列表 | Chats → Message requests | 1 |
| 接受并回复 | Message requests（1）→ Accept（1）→ 进入会话 → 输入 → Send（1） | 3 |
| 仅接受 | Message requests（1）→ Accept（1） | 2 |
| 拒绝（默认拉黑） | Message requests（1）→ Reject（1）→ 确认 “Reject and block”（1） | 3 |
| 举报请求 | Message requests（1）→ Report（1）→ 选择分类即提交（1） | 3 |

- 请求卡片直接显示 **Accept / Report / Reject** 三个动作（合规排序：Report 在拒绝前），不放进更多菜单；不做长按/滑动。
- 请求卡片正文展示首条消息内容（2026-12-11 用户拍板；2026-12-26 v16 延迟解密）：自动解密开启时 `MessageRequest.preview` 优先、缺失回退 “New message request / 新消息请求”；关闭或设置读取失败时，若 `previewMessageId` 非空则显示紧凑加密信封，“Show”/点按等点击揭示后展示首条内容（失败保持信封并提示），无 `previewMessageId` 时不显示可点击信封；过滤折叠仍显示 “Possible spam or harassment” 且不展示内容；会话列表仍不显示任何内容（见 §12）。
- 请求卡视觉与状态（2026-12-17 高保真收尾；2026-12-26 延迟解密补充）：动作区三列等宽 `repeat(3, minmax(0,1fr))`，普通卡 `Accept / Report / Reject`，过滤卡 `Show / Report / Block`；引文最多 6 行截断（`-webkit-line-clamp: 6`，截断后不提供整段展开；完整首条在会话内查看）；过滤提示引文中性 `--muted`，不使用 Brass；离线时写操作 Accept / Report / Reject / Block 禁用，`Show` 为本地展开、离线可用（Show 揭示信封需本地内核 `message_reveal`，不依赖网络）；loading 用 176px 卡片骨架 + `Loading message requests…`；error 用 Settings 卡片语言 + Retry + 错误编号，在线 `Network error. Nothing was changed.`，离线 `Can't connect. Check your connection, then retry.`；empty `No message requests`；Reject/Block 确认框复用 `useDialogFocus`（初始焦点、Escape、Tab trap、关闭回焦触发按钮）。
- Chats 顶部 Message requests 入口显示待处理数量；数量为 0 时隐藏（**2026-12-08 已确认**）；过滤折叠的请求仍计数（**2026-12-08 已确认**）。
- 未接受请求不进入主会话列表；接受后才出现在 Chats。
- Reject 与 Block 在请求阶段是同一个动作：产品已确认“拒绝即默认拉黑”，因此不再提供单独的 Block 按钮，避免同一结果出现两个入口。
- 确认对话框文案说明（v4 定稿）：“Reject and block? They won’t be able to message you. Rejecting blocks them immediately. You can unblock them later in Settings; after unblocking, they can send a request again right away.”（`requests.rejectBody`）/ 中文「拒绝并拉黑？对方将无法再给你发消息。拒绝后会立即拉黑；你之后可以在设置中解除拉黑，解除后对方可以立即重新发送请求。」按钮为 “Reject and block” / “Cancel”。
- 拒绝后卡片立即消失，显示一次 Toast “Rejected and blocked”；不提供 Undo（拉黑即时生效、无冷却，解除后立即生效，可在设置中解除；见 §2.4 与文首 2026-12-24 条）。
- 拒绝确认框细则（2026-12-23 已实现口径）：初始焦点在 `Cancel`（`useDialogFocus(..., "[data-confirm-cancel]")`），Escape/系统返回关闭确认框并回焦触发卡片；提交中确认按钮禁用且焦点留在 `Cancel`；成功移除卡片并显示共享 Toast `Rejected and blocked` /「已拒绝并拉黑」，失败就地 `role="alert"` 并刷新列表；刷新后若该 peer 已不在列表，确认框自动关闭并优先回焦行内 `role="alert"` 错误提示，无错误提示时再回焦下一条请求/返回按钮。
- 请求卡片命中内核返回的 `request.filtered` 时先折叠，显示 “Possible spam or harassment” 与 Show / Report / Block；仍保持 ≤3 次点击可达。过滤单源由 `keel-contracts` 维护（关键词 `gift card`/`casino`/`crypto giveaway`/`礼品卡`/`刷单`/`博彩`，域名 `bit.ly`，大小写不敏感；TS/Rust 共用 25 条固定向量），内核计算并回传 `filtered`，UI 不再自算；Show 仅本地展开，不做服务端扫描（2026-12-26 v16 单源化）。
- 接受后请求消息进入会话；发送方收到通用“已接受”状态；不要求发送方再做确认。

### 2.3 举报地址（会话 / 请求卡，2026-12-25 简化）

| 路径 | 操作序列 | 点击/手势 |
|---|---|---|
| 会话内举报地址（主路径） | 打开会话（1）→ 顶部 `⋯` 菜单（1）→ `Report conversation`（1）→ 选择分类即提交（1） | 从 Chats 4 次；会话已打开 3 次 |
| 请求卡片 | Message requests（1）→ `Report`（1）→ 选择分类即提交（1） | 从 Chats 4 次；已在 Requests 页 2 次 |
| 请求卡片过滤折叠态 | 同上（过滤卡 `Show / Report / Block`） | 同上 |
| 同时拉黑 | 先勾 `Also block this person`（+1 点击，不增加提交步骤），再选分类 | +1 点击 |

- 举报只针对**地址**（peer）：会话菜单目标为对端地址，请求卡目标为请求方地址；不再有消息级举报、消息引文、证据勾选或明文上传。
- 消息长按菜单 CH-05 **不含举报动作**（无 Report、无二级菜单；现行消息级动作为 Reply / Copy / Copy image（仅图片）/ Info / Copy address（仅入站），见 CH-05）。媒体查看器不提供举报动作。
- 设置内 `Report abuse` 邮箱保留（外部举报渠道）；举报入口共两处应用内路径（会话菜单 + 请求卡）+ 设置 Abuse 邮箱；Apple 1.2 的 UGC 举报入口不断档。
- 举报表单打开后，**选择分类即提交**，不再需要额外的 Submit；分类为 `spam` / `harassment` / `csam` / `other`，每个都是独立按钮、四类同等仅记录。
- 表单顶部说明：`Keel can’t read your messages. A report targets this address; the category is recorded with it.` /「Keel 读不到你的消息。举报只针对这个地址，分类信息仅作记录。」（`report.lede`）；不出现「证据 / 明文 / 消息 / 长按消息」，不出现 3/5/24h 阈值。
- 提交后显示回执（举报编号 + 受理时间 + `report.receiptNote`）；不承诺处理结果。选择分类即提交，不做二次确认（2026-12-07 已确认）。
- 服务端处置对外无专属 UI：禁言/封禁均表现为通用发送失败（`chat.sendFailed` / `chat.mediaSendFailed` / `chat.voiceSendFailed` / `newChat.failed`），不预禁用 composer、不显示原因或剩余时间；拉黑 `BLOCKED` 专属文案不变。
- 桌面端等价路径：会话顶部 `⋯` 菜单 → `Report conversation`；不提供右键消息举报。

### 2.4 拉黑与解除

| 动作 | 操作序列 | 点击 |
|---|---|---|
| 拉黑 | 打开会话（1）→ 顶部菜单（1）→ Block（1）→ 确认 “Block”（1） | 4 |
| 解除拉黑（会话内） | 打开会话（1）→ 顶部菜单（1）→ Unblock（1） | 3 |
| 解除拉黑（设置） | Settings（1）→ Blocked accounts（1）→ Unblock（1） | 3 |

- 拉黑入口只在会话顶部菜单；菜单项先打开确认框，确认后才提交，不放在会话行长按/左滑动作面板（动作面板仅置顶/未读/折叠/删除，2026-12-22）、不做滑动拉黑、不在三个地方重复。
- 确认框保留四点：会话从列表隐藏、停止推送、拉黑期间双方消息都无法送达、之后可在设置解除且解除立即生效（`blocked.blockConfirmHide / Push / Send / Undo`）；按钮为 “Block” / “Cancel”，默认焦点 Cancel。
- 拉黑成功后返回会话列表并刷新，被拉黑的会话立即不再出现在列表（不出现幽灵会话）；成功 Toast `blocked.blockedToast`「已拉黑。双方的消息都无法送达。」/ `Blocked. Neither of you can message the other.`。
- 会话内（提示区/会话菜单）与设置黑名单页都提供解除拉黑，解除不需要确认（可逆），成功 Toast `blocked.unblocked`「已解除拉黑，立即生效。」/ `Unblocked. Effective immediately.`；解除立即生效（已接受直接恢复通信，未接受可立即重新发起），**无 24 小时冷却、无 `cooldownUntil`/`blocked.unblockedHours`**。已拉黑账号列表以 `block_list({localOnly:true})` 本地有效 `local_blocks`（含未决保护项）先渲染，联网校准失败保留列表与可重试提示、不切 error、不清保护锁；存在未决清理标记 `block_cleanup_pending` 时先做完整关系同步，失败/取消/限流/前后快照不一致则失败关闭（保留拉黑态、保护项留在已拉黑列表可重试、不发成功 Toast），完整同步与 DELETE 成功才清保护锁/移除并 Toast。
- 被拉黑方发送时明确看到「你已经被拉黑，消息无法送达。」（`chat.blockedSend`，气泡内仅短「未送达」+ 重试，完整句在 composer 上方 `role="alert"`）；本机同时拉黑对方时用专属句 `chat.blockedSendOwn`；新建会话步骤 2 命中拉黑就地显示 `newChat.blocked` / `newChat.blockedOwn`，不跳转。

### 2.5 删除账号

| 阶段 | 操作序列 | 点击 |
|---|---|---|
| 到达页面 | Settings（1）→ 账号卡（1）→ Delete account（1） | 3 |
| 提交 | 输入密码 → 勾选 “I understand”（1）→ Delete from this device（1）→ 确认（1） | 3 次点击 + 密码 |
| 可选删服务端 | 在线时勾选 “Also delete my account from the server”（1）→ Delete account everywhere | +1 |

- 合计：从 Chats 起 **6 次点击 + 输入密码**；勾选删服务端再 +1。
- 默认只清本地：页面必须列出后果（密钥、钱包、消息与本地数据库不可恢复，只能用助记词重新导入）；联网时额外询问是否同时删服务端，默认关闭。
- 选择删服务端时，页面列出服务端范围（目录/会员/设备/消息/媒体），并说明签名提交先于本地擦除；确认后展示服务端任务进度。
- 离线只允许清本地：显示 “Offline — only this device can be deleted. Your server account stays and can be restored with your 12 words.”；不得让用户误以为服务端已删。
- 进度页按选择展示：仅本地为“密码验证 → 本地擦除完成”；含服务端为“密码验证 → 签名提交（task id）→ 本地擦除 → 服务端后台继续”。
- 自毁口令没有 UI 入口：只在解锁时输入自毁密码触发；两者不可混淆。

### 2.6 购买会员 / 恢复购买

| 动作 | 操作序列 | 点击 |
|---|---|---|
| 购买（iOS） | Settings（1）→ Membership（1）→ Buy 3 / 12 months（1）→ StoreKit | 3 |
| 购买（Android） | Settings（1）→ Membership（1）→ Buy 3 / 12 months（1）→ Play Billing | 3 |
| 购买（Web/桌面） | 不提供购买入口；会员页只显示状态（2026-12-16 收窄） | — |
| 管理订阅（App Store / Google Play 订阅态） | Settings（1）→ Membership（1）→ Manage subscription（1）→ 系统订阅管理页 | 3 |
| 恢复购买（App Store / Google Play） | Settings（1）→ Membership（1）→ Restore purchases（1） | 3 |

- 商品为**自动续订订阅（auto-renewable subscription）**：季度 90 天 US$105.99、年度 365 天 US$359.99（默认选中年度并标“推荐 / Recommended”）；到期按周期自动续订并扣款，可随时在商店订阅管理中取消。
- iOS 走 StoreKit 自动续订订阅；Android 按 Play 订阅商品（基础方案）走 Play Billing；Web/桌面不提供购买入口；Restore purchases 仅在 App Store / Google Play 可用；entitlement 以服务端为准。
- **管理订阅 / 取消方式**：会员页提供 Manage subscription，打开系统订阅管理页（iOS 跳 App Store 订阅管理页，Android 跳 Google Play 订阅中心）；商店侧取消路径——iOS：App Store / 系统“设置 → Apple ID → 订阅”；Android：Google Play“付款和订阅 → 订阅”。取消后当前已付费周期内权益保留至到期，下一周期不再扣款；不提供应用内自助退款。
- 所有平台都不显示站外或网页购买链接，不引导用户到 App 外购买数字内容。
- 购买中、购买失败、恢复中、恢复成功、无可恢复项、离线状态见 6.3；不得伪装成功。

### 2.7 语言（跟随系统）

- 语言由手机/桌面操作系统决定，**不提供单独语言设置**：没有 Settings → General → Language，也没有首启语言步骤。
- Shell 启动时读取 OS locale，通过 `core_init.locale` 传给 Rust core；UI 按该 locale 渲染。
- 首期支持 en + zh-Hans；en 是回退语言，OS 为中文时用 zh-Hans，其余用 en。
- OS 语言变化后，下次启动或应用重建时生效；不做应用内即时切换。
- zh-Hant、RTL 进 backlog；RTL 只预留逻辑方向，首期不实现。

### 2.8 查看条款 / 隐私 / 社区准则

| 场景 | 操作序列 | 点击 |
|---|---|---|
| 设置内 | Settings（1）→ Help & legal 组内 Terms of Service / Privacy Policy / Community guidelines & reporting（1） | 2 |
| 首启 | 页内直接点链接（1）→ 返回（1）→ 勾选接受（1）→ 点 Create/Import（1） | 3–4 |
| 会员页 | Settings（1）→ Membership（1）→ Terms / Privacy 链接（1） | 3 |

- 条款、隐私、社区准则都是整页内容（可滚动），不是弹层套弹层。
- 首启打开链接再返回时，接受勾选状态保留；未勾选点卡弹同意框，不进入下一步。

### 2.9 其他高频任务（补充）

| 动作 | 操作序列 | 点击 |
|---|---|---|
| 发送图片（会员） | 打开会话（1）→ 附件（1）→ 相册/拍照（1）→ 预览 Send（1） | 4 + 系统选择 |
| 发送语音（会员） | 打开会话（1）→ 按住麦克风（手势）→ 松手发送 | 1 次手势 |
| 非会员点附件/语音（iOS） | 打开会话（1）→ 附件/语音（1）→ 会员门槛说明弹窗（1）→ 查看会员方案 → 设置 Tab 会员页 | 3 + 跳转 |
| 非会员点附件/语音（Android/桌面） | 打开会话（1）→ 附件/语音（1）→ 会员门槛说明弹窗（同文案 + 平台说明 + 关闭） | 2 |
| 手动锁定 | Chats（1）→ 标题栏锁形图标（1） | 1 |
| 退出登录 | Settings（1）→ Log out（1）→ Log out（1） | 3 |
| 修改密码 | Settings（1）→ Lock & password（1）→ Change password（1）→ 输入当前密码 + 新密码 + 确认 → Save（1） | 4 + 输入 |
| 查看通知权限 | Settings（1）→ App permissions（1）→ Notifications 系统权限行（1）；Not asked 且可请求走 D31 门控（1），其余未允许整行直接跳系统通知设置页（1），返回自动重检 | 3；新建/导入身份后统一检查自动触发系统通知授权（§6.4）；无 pending 标记时的运行期强推荐最多 1 次（§2.17）；设置内无第二处通知入口 |
| 打开账号页 | Settings（1）→ 账号卡（1） | 2 |
| 修改昵称 | Settings（1）→ 账号卡（1）→ 昵称（1）→ Save（1） | 4 + 输入 |
| 修改头像 | Settings（1）→ 账号卡（1）→ 头像（1）→ 网格选择（1）→ Done（1） | 4 |
| 复制自己的地址 | Settings（1）→ 账号卡（1）→ Copy（1） | 3 |
| 展示自己的二维码 | Settings（1）→ 账号卡（1）→ Show QR（1） | 3 |

- 修改密码是三级整页（根 → 锁定与密码 → 修改密码）：当前密码 / 新密码 / 确认三字段，新密码下常驻 “At least 8 characters.”；动作区只保留全宽 `Save` 主按钮（**2026-12-28 起移除 `Cancel` 次按钮**，页头/系统返回等价取消并丢弃输入）；错误行位于动作区上方；成功回锁定与密码页并显示 “Password changed.”，离开页面清空输入（详见 §6.2）。

### 2.10 阶段一媒体：图片与语音

阶段一只做图片与语音条；视频、文件不做。媒体与消息同一 7 天 TTL，接收方 `media_ack` 后服务端立即删除。媒体契约 v3 已于 2026-12-07 冻结并已进契约（`media_upload` / `media_download` / `media_ack` / `media_cancel`，4 命令 + 2 事件）；core 与服务端已实现（S6，2026-12-12）。

**入口与会员门槛**

- 会话输入区提供两个入口：＋（图片）、麦克风（语音）。
- 请求被接受前两个入口不可用；输入区仍只允许一条纯文字。
- 会员检查前移到入口（2026-12-15 定）：点＋或麦克风时先判断 entitlement，未授权不进入系统相册/相机，也不开始录音。
  - **2026-12-21 媒体门禁方案 A（主 PM 审阅通过，用户全权委托；详见 [membership-paywall-review-20261221.md](membership-paywall-review-20261221.md)）**：iOS / Android / 桌面统一打开同一个「会员门槛说明弹窗」（`MembershipPaywall`），弹窗不再直接下单、恢复或加载商品。
    - iOS FREE（`canViewPlans` 真）：标题「需要 Plus 会员 / Plus membership required」+ 正文「接收消息和发送文字永远免费。发送图片或语音消息需要 Plus 会员。」+ 引导小字「可在会员页选择方案或恢复购买。」；主按钮「查看会员方案」→ 关闭弹窗 → 切设置 Tab 并打开会员页；次按钮「暂不」仅关闭留在会话。
    - Android / 桌面 / Web FREE：同一说明弹窗与标题/正文 + 既有 `androidNote` / `desktopNote` + 单一「关闭 / Close」；不显示购买 CTA、恢复、价格或跳会员页。旧「媒体功能仅限会员」inline notice（`membersOnlyTitle/Body`）退役；`chat.membersOnlyShort` 保留用于 composer 锁标记与短 toast。未来 Android 接入 Play Billing 后通过 `canViewPlans` 自动启用同一主 CTA。
    - CHECKING / CHECK_FAILED：只读状态（失败提供 `checkingRetry`）+「暂不」；PROCESSING / PLUS：只读提示 + 主「查看会员状态」→ 会员页 + 次「暂不」；仅打开时非 PLUS、期间权威状态变 PLUS 自动关闭，打开时已 PLUS 保持只读状态页。
    - 弹窗只做说明 + 导航（会员页负责年度/季度选择、地址绑定说明、恢复购买、管理、条款/隐私）；不打开系统选择器或录音。
  - 接收方不受限制；入口保持可见但禁用，不隐藏。
- 非会员入口带小锁标记并降低透明度（Brass 仅用于会员强调）；购买、恢复、管理统一只在 Settings → Membership（iOS StoreKit；Android 当前无 Play Billing 仅状态/平台说明），门槛弹窗只解释与导航。
- 发送/上传前保留一道会员兜底：入口检查放行后仍以服务端 `membership_required` 为最终权威。
- 拦截点与草稿处理（2026-12-15 定，两类本地拦截与服务端拒绝分开）：

| 拦截点 | 判定位置 | 草稿处理 |
|---|---|---|
| 本地入口拦截 | 点＋/麦克风时，本地 entitlement 判定未授权；未进入系统选择器、未开始录音 | **保留**图片预览与语音草稿；升级为会员后可直接继续发送 |
| 本地缓存判定拦截 | 发送前用本地缓存的 entitlement 判定未授权；未发出上传请求 | **保留**草稿，升级为会员后可继续发送 |
| 服务端拒绝 `membership_required` | 上传被服务端拒绝（服务端为最终权威） | **丢弃**图片与语音草稿，不保留 Retry（2026-12-11 口径） |
| 其它发送失败（网络等） | 与会员无关的失败 | 保留草稿 + Retry（既有口径） |
- 离线时入口可点，但只提示离线，不承诺排队发送。

**图片组件状态**

| 状态 | 触发 | 可见表现 | 可做 | 不可做 |
|---|---|---|---|---|
| 选择 | 点＋ | 相册 / 拍照两个选项 | 选择、关闭 | — |
| 预览 | 选图后 | 缩略图 + 文件名/大小 + Send / Cancel | 发送、取消 | 直接返回丢失未保存选择 |
| 发送中 | 点 Send | 气泡内进度 + Cancel | 取消 | 重复发送 |
| 发送失败 | 上传失败 | “Upload failed” + Retry | 重试、取消 | 伪装成功 |
| 已发送 | 上传完成 | 保持比例缩略图；点击全屏 | 查看 | — |
| 接收加载 | 对方图片到达 | 占位 + “Downloading…” | 等待 | 播放/查看 |
| 接收失败 | 下载失败 | “Couldn’t load image” + Retry | 重试 | 伪装成功 |

- 单张上限 10 MB（按明文计量）；超限与不支持格式给明确提示，不进入预览。
- 首期图片支持 JPEG / PNG / WebP 作为输入，语音 M4A / AAC（**2026-12-07 已确认**）；不做视频与文件。
- 发送前统一转 JPEG（透明通道填白）；压缩默认长边 ≤1600 px、预览长边 ≤320 px、质量 80，实现可按实测微调（**2026-12-11 已确认**，见 [`tech/s6-media-checkpoint.md`](../tech/s6-media-checkpoint.md)）。
- 发送端显示的是上传进度；不展示压缩/转码等技术步骤。
- 气泡保持原始比例，使用缩略图；点击全屏查看，支持捏合缩放。
- 接收策略：图片进入会话后**自动下载**预览与原图（移动数据提示随权限中心）；下载完成前显示加载占位，失败提供 Retry，不自动无限重试。语音为**点播**：到达时只显示时长与播放按钮，点按才下载并播放，不自动下载。

**语音组件状态**

| 状态 | 触发 | 可见表现 | 可做 | 不可做 |
|---|---|---|---|---|
| 录音 | 按住麦克风 | Signal 色圆点、时长、Release to send / Slide up to cancel | 松手发送、上滑取消 | 同时输入文字 |
| 到限 | 录满 1:00 | 自动停止并发送，Toast 说明 | 等待发送 | 继续录 |
| 发送中 | 松手后 | 气泡显示发送中 | 等待 | 重复发送 |
| 已发送 | 发送完成 | 时长、播放/暂停、进度；未播放点（仅接收语音） | 播放、暂停 | — |
| 接收加载 | 点按播放且尚未下载 | “Loading voice…” | 等待 | 重复点按 |
| 播放（默认听筒） | 手机无外设点按播放 | 听筒出声；气泡显示 ❚❚/进度/时长 + 扬声器切换按钮；收到未播放语音点清除 | 暂停、切扬声器、播完后重播 | 默认外放、锁屏/后台续播 |
| 播放（扬声器） | 用户在播放中点亮扬声器按钮 | 按钮 `aria-pressed=true`（Signal 色）、气泡状态行无额外提示；不打断进度 | 切回听筒、暂停 | 跨语音记忆外放、静音时假播放 |
| 贴耳/离开 | 听筒播放中接近传感器 near/far | near：熄屏屏蔽触摸、听筒继续；far：亮屏恢复控件，默认仍听筒（用户已选扬声器则恢复扬声器） | 继续播放 | 默认听筒时自动切扬声器 |
| 外部音频 | 连接有线/蓝牙/车载 | 系统路由播放；切换按钮隐藏，状态行 “Playing through headphones / Bluetooth” | 系统路由变化 | 抢路由/显示切换按钮 |
| 锁屏/后台/来电 | 锁 App、切后台、来电或音频焦点被占 | 锁屏/后台立即停止并复位（回聊天不自动续播）；来电暂停保留进度不自动恢复；无锁屏媒体控件 | 返回后手动播放 | 后台播放、锁屏控件、自动恢复 |
| 播放失败 | 下载/解码失败 | “Voice unavailable” + Retry | 重试 | 伪装可播放 |

- 录音交互采用**按住录音**：松手发送，上滑取消；与 Session 的简洁原则一致，也避免“开始/结束”两个状态按钮。（2026-12-07 已确认）
- 显示录音时长；最长 1:00，到限自动发送。短于 1 秒视为误触，取消并提示。
- 发送后气泡显示时长、播放/暂停与进度；同一时间只播放一条。
- 接收方不自动下载语音；点按播放时才显示加载，失败提供 Retry，不伪装成功（2026-12-11 点播口径）。
- **播放输出路由与隐私交互（2026-12-16 已放行，主 PM 转达；Steven 线已按主流 App 调研 + UX 技能自主决策）**：完整口径、竞品对照与决策依据见 [`voice-output-routing.md`](voice-output-routing.md)。排期待 0.3.7 验证收完、主 PM 另行通知解冻与开工；在此之前保持 docs/design 与 prototype 现状，不动 `packages/ui/**` 与构建文件。要点：手机无外设**默认听筒**；播放中气泡出现扬声器/听筒切换按钮（`aria-pressed`，单条有效，结束/切歌/后台复位）；贴耳熄屏屏蔽触摸继续听筒，离开耳朵保持听筒不自动外放（用户已选扬声器时贴耳临时听筒、离开恢复扬声器）；蓝牙/有线耳机由系统路由并隐藏切换按钮；锁屏/硬锁/后台立即停播释放音频焦点且无锁屏控件，来电暂停保留进度不自动续播；外放尊重系统静音/媒体音量 0 并尽力提示（iOS 检测边界见设计文档），听筒不受 iOS 静音开关影响；收到的未播放语音显示 Signal 色 9px 未播放点，首次点按清除，正式实现以**本地 played 标记持久化**（仅本地、不上传、不跨设备同步；原型只在会话内演示）。v1 妥协项：不做全局默认外放偏好、不做跨设备已播放同步、不做后台/锁屏续播与媒体控件。原型已同步演示（Media states 增加 Headphones / Near ear / Silent mode 模拟开关）。
- Chat Quiet Dock 的附件入口、Attach photo / 选图（≤9）/ Preview、录音态 rec-panel、图片与语音气泡、MediaViewer 以及系统权限弹窗演示的视觉与交互规格见 §2.15；行为与状态口径仍以本节为准。

**麦克风权限被拒**

- iOS：Settings → Keel → Microphone。
- Android：Settings → Apps → Keel → Permissions → Microphone。
- Web/桌面：浏览器站点设置 → Microphone。
- 麦克风未决定：第一次按住直接弹系统权限框；已拒绝/受限：在录音入口显示说明与 Open Settings，不进入录音态；返回前台重检为已允许后提示“按住录音”，不自动开始。弹层不循环请求系统权限，不伪造已允许。

**与消息 TTL 的关系**

- 媒体密文与消息同一 7 天 TTL；接收方 `media_ack` 后服务端立即删除。
- 发送方本地保留密文与密钥，7 天内可重发；界面不承诺“永久保存”。
- 聊天内只给一句说明，不展开密钥、R2、分块加密等技术细节。

### 2.11 会话列表（CH-00）

| 动作 | 操作序列 | 点击 |
|---|---|---|
| 打开会话 | Chats → 会话行 | 1 |
| 打开消息请求 | Chats → Message requests | 1 |
| 从空态新建 | Chats 空态 → 主按钮「添加对方」（进入「添加对方」子页；非空态走 `+` → 菜单「添加对方」共 2 次） | 1 |
| 从空态查看我的信息 | Chats 空态 → 次按钮「我的信息」（进入「我的信息」页；非空态走 `+` → 菜单「我的信息」共 2 次） | 1 |
| 重试加载 | Chats 错误态 → Retry | 1 |

**行与排序**

- 已接受会话与发送方待接受会话按最近活动倒序；收到或发出新消息后置顶。未接受的陌生请求不进入主列表。2026-12-22：显示顺序按分组——置顶组（活动倒序）→ 普通组（无标题，活动倒序）→ 底部已折叠组（默认收起，展开态仅本次运行内存）；置顶与折叠互斥，空组不占位（详见下方「左滑操作与动作面板」）。
- 行：头像（预置头像或地址派生默认头像，42px→40px）、昵称（13px/600，无昵称用短地址）、可选 `Pending` / `Request expired` 徽标、时间、未读数字。
- 不显示任何消息内容、片段或投递/已读状态；有未读时第二行固定为 “New message / 新消息”，无未读时只显示时间。列表只显示**请求状态**：`Pending`（待接受）或 `Request expired / 请求已过期`；消息投递状态只在聊天页显示。**2026-12-22 例外**：手动标为未读时第二行固定为「标为未读 / Marked as unread」（signal 圆点，非数字）；折叠组内真实未读固定为「新消息 / New message」弱化行（仅圆点，无消息内容）；折叠组头聚合未读只统计折叠组内真实未读，手动未读不计入。
- 待接受请求行显示 `Pending`，不提供取消；首条只允许文字，附件在会话内禁用。requested 且最后一条消息 expired 时，徽标改为 `Request expired`，样式与 `Pending` 同级、不新增图标。
- 未读：行内数字 + Chats tab 数字；打开会话清零；数字封顶 99+（**2026-12-08 已确认**）。**2026-12-24 覆盖**：iOS 应用图标显示完整未读数字角标（原始整数不自行封顶，系统可截断；前台权威 + 后台 NSE 本地账本，Android 不写角标，见 push-v1-draft §3.1a）。**2026-12-22 覆盖**：真实未读沿用上述规则；手动「标为未读」为 signal 圆点 + 固定副文案「标为未读 / Marked as unread」，不改排序、不计 Chats tab 数字；折叠组内真实未读计入折叠组头聚合（只统计折叠组内真实未读，手动未读不计入），不计 Chats tab 数字；Chats tab 数字仅统计非折叠真实未读 + 待处理请求。详见左滑节。
- 消息请求入口：仅当待处理请求数 > 0 时显示；数量含过滤折叠项（**2026-12-08 已确认**）；点击进入 CH-01。
- 会话行支持左滑四动作（置顶/取消置顶、未读/已读、折叠/取消折叠、删除）与长按/右键/键盘底部动作面板（2026-12-22）；左滑/全滑永不直接删除，删除必须点击动作后在确认弹层确认（默认焦点取消）。不做行内常驻更多按钮、不做搜索或悬浮按钮、不做滑动拉黑/忽略关系；下拉仅重拉资料缓存（2026-12-10 Q7 例外，见 2.12）。历史口径（2026-12-21 前）：列表只点击进入、不做滑动/长按。
- 桌面端同一列表单列；左侧栏导航；行为与移动端一致。

**左滑操作与动作面板（2026-12-22 新增）**

- 四动作固定顺序（行侧→右）：置顶/取消置顶 → 标为未读/标为已读 → 折叠/取消折叠 → 删除（危险色，最外侧）；动作格 `clamp(56px,16vw,64px)`、全行高 ≥56px；英文标签 Pin/Unpin、Unread/Read、Fold/Unfold、Delete；左滑/全滑不触发删除。
- 长按 500–600ms 不移动 / 桌面右键 / ContextMenu / Shift+F10 打开同一底部动作面板（4 动作 + 取消），行预览仅头像+昵称+短地址，不显示消息内容或完整地址；Pending / Request expired 行不支持任何左滑/动作面板。
- 分组：置顶组（活动倒序，弱组头「置顶 / Pinned」12px muted）→ 普通组（无标题，活动倒序）→ 底部已折叠组（默认收起，展开态仅本次运行内存）；置顶与折叠互斥；空组不占位；组间 7px + 1px 分隔线。
- 行状态：置顶弱图钉（非仅颜色）；真实未读沿用数字 badge；手动未读 signal 圆点 + 固定副文案「标为未读 / Marked as unread」，不改排序、不计 Chats tab 数字；折叠组内真实未读仅圆点 + 固定「新消息」弱化行，不显示消息内容；折叠组头聚合未读只统计折叠组内真实未读（kernel unread），手动未读不计入，展开后行内圆点+副文案体现；Chats tab 数字仅非折叠真实未读 + 待处理请求。
- 标为已读：真实未读调用既有本地 `conversation_mark_read`（本地 DB 事务，无网络/服务端调用），离线可用；乐观更新，仅本地命令失败回滚保留未读 + 通用错误 toast；不得写「同步/通知服务端已读」。
- 删除（本机会话）：清本机消息/媒体/接收副本/草稿/未完成 outbox + 该 peer 的 pin/fold/marked_unread；保留 accepted 关系与联系人资料；不通知对方、不删服务端；设置 hidden_at + 删除水位以防 sync 复活；新消息或本机重新发起后回普通组重现且无残留。**入口风险**：无通讯录/搜索，删除后本机不再显示该好友入口，直到对方新消息或用其地址重新发起会话；只想少打扰不丢入口请用折叠；不写「仍可在联系人页找到」。无 Undo，可 toast「已删除」。
- 删除确认文案：标题「删除本机会话？/ Delete this chat on this device?」；正文含本机聊天记录/媒体/草稿/未发送内容、不影响对方且不通知、已接受关系保留、删除后本机不再显示该好友入口直到对方新消息或用其地址重新发起、不可恢复；按钮「取消 / 删除本机会话（Delete chat on this device，danger）」，默认焦点取消。
- 离线不是禁止态：已渲染列表离线可左滑/长按执行全部本地动作；loading/error/empty 与 Pending/expired 行无左滑；既有连接横幅照常显示。
- 持久化：本机按账号；锁屏/重启/重新登录/NextLogin 保留 pin/fold；NextLogin 清 marked_unread；擦号/换号隔离；重装/清数据丢失；无服务端/HTTP/WS 改动，不上传偏好。完整状态机、无障碍与文案键表见 `chats-swipe-actions-ux-20261222.md`。

**状态**

| 状态 | 触发 | 可见表现 | 可做 | 不可做 |
|---|---|---|---|---|
| 加载 | 首次进入 / Retry | 4 行骨架 + “Loading conversations…”；不显示请求入口 | 切 tab、锁定 | 打开行、重复拉取 |
| 检查中 | push-wake 且已有缓存 | 保留列表 + “Checking for messages…” 一行 | 读缓存、打开会话 | 展示推送内容/发件人/类型/条数 |
| 空 | 无会话行且无请求 | “No conversations yet” + 机制说明 + 主按钮「添加对方」（primary）+ 次按钮「我的信息」（secondary）；页头左侧为空 | 添加对方（进 Step 1）、我的信息（进我的信息页）、切 tab | 显示假会话、在空态展示地址或二维码 |
| 空但有请求 | 无会话行、请求数 > 0 | 请求入口 + 同样空态（主按钮「添加对方」+ 次按钮「我的信息」） | Review、添加对方、我的信息、切 tab | 请求进入主列表、在空态展示地址或二维码 |
| 错误 | NETWORK / INTERNAL | 错误卡 + Retry + 错误编号；离线 NETWORK hint `Can't connect. Check your connection, then retry.`，Retry 仍可触发重连探测（顶部全局连接横幅同时提示 Pull to reconnect） | Retry、切 tab | 伪装成功、清零未读 |
| 离线 | 无网络 | 顶部全局连接横幅（`Can't connect. Pull to reconnect`；终态 `Can't connect`）；保留已加载缓存列表与请求计数；网络写操作禁用（发送/举报/删服务端）；已渲染列表仍可左滑/长按执行全部本地动作（离线不是禁止态，2026-12-22） | 读缓存、打开会话、本机列表动作（置顶/未读/折叠/删除本机）、New chat（本地子页）、设置、锁定 | 发送、举报、删服务端 |
| 请求已过期 | requested 且最后一条消息 expired | `Pending` 位置改为 “Request expired / 请求已过期”；同级样式、无新图标 | 打开会话、设置、锁定 | 显示投递状态、取消请求 |

**视觉规格（2026-12-25 同步，视觉细节以 [ui-style-guide.md](ui-style-guide.md) §4–§6 为准）**

- 轨道与间距：`.chats` 纵向 flex + gap 12；页头与内容统一 16px 横向轨道；会话行全宽、`padding: 14px 16px`、`gap: 12px`、行高约 76px；`.chats-list` 仅在作为 `.chats` 首个子元素时 `margin-top: -16px` 使首行紧贴页头/原生导航栏；上方有消息请求横幅、错误卡或检查条时不留负边距，避免列表盖住提示框底边；行分隔线 `.convo::after` 绝对定位 `left: 76px`（16px 内边距 + 48px 头像 + 12px gap）、`right: 0`、`height: 1px`、`--convo-separator`（浅色 `#F1F1F2`、深色 `--line`），起点与名称左缘对齐。
- 行：名称 17px/600 `--text`（未读行 700，单行省略）；预览 15px `--text-muted`（未读行 `--text`，单行省略；失败预览用 `--msg-status-failed-ink`）；时间 12px 等宽数字、右对齐、`--lock-subtitle`（深色 `var(--text-muted)`、浅色 `#767A82`）；头像 48px 圆形无描边；空态正文 17px（主标题 17px/600、说明 17px）。
- 徽标：基础 `.badge` 11px/600 / letter-spacing .06em / padding 2px 6px；请求入口数字 `.request-banner .badge` 固定 24×24（`min-width: 24px; height: 24px; padding: 0 6px`）、13px/600 无字距，为警告红 `--warning` 实底无边框、白色数字（单位数正圆、多位数变胶囊），位于横幅右侧；未读数字 18×18 / 11px/600；tab 徽标 700，tab 标签 12px。`Pending` 用 `--accent-ink` 字 + `--accent-dim` 底 + `--accent-border-strong` 边，区别于中性 `Request expired`（`--text-muted` / `--line-strong` / `--surface-2`）；Brass 仅会员相关，常规界面无 Brass。
- 卡片语言（与 Settings 一致）：请求入口 `.request-banner` 无边框、14px 圆角、`--request-banner-bg` 底（浅色 `#F7F9F8`、深色 `var(--surface)`）、`padding: 12px 14px`、`strong` 15px/600，内容包在 `.request-banner-inner` 内用 flex `align-items: center` 垂直居中（避免 WebKit 对 button 直接做 flex 容器不居中），右侧显示计数徽标与单独的「›」箭头（无「查看」文字）；错误态 `.chats-error` 用 `1px solid var(--line)`、14px 圆角、`--surface` 底、`padding: 16px`、`strong` 17px/600、`hint` 13px、错误引用 11px；检查条 `.refresh-strip` 用 `--surface` 底、12px 圆角、`padding: 8px 12px`；骨架行高约 76px、圆角 12。Settings 分组标题 13px/600 大写；设置行主标签 17px/500、右侧值 15px `#767A82`；行内距 16px、gap 6px、卡片间距 18px。

### 2.12 头像与昵称显示（独立事项）

完整规则见 [`docs/product/avatar-and-profile.md`](../product/avatar-and-profile.md)；账号卡与头像选择器口径以本文 6.1.1 为准。昵称与头像随消息携带（加密内层），默认头像由地址派生自 144 个预置素材；不做上传。

| 位置 | 头像 | 名称行 | 说明 |
|---|---|---|---|
| 会话列表行 / 会话页标题 / 菜单身份卡 | 预置头像（随消息携带）> 派生默认 | **本地备注（trim 非空）优先，其次昵称，最后短地址**（`peerDisplayTitle`） | 行高不因短地址变化；列表不显示消息内容（见 2.11）；列表副标题短地址仅在标题来自备注或昵称时显示（`peerTitleShowsAddress`），纯地址回退不重复；会话页副标题短地址始终显示 |
| 会话内消息气泡 | 不显示 | — | 一对一习惯；不采用微信群聊的逐条头像 |
| 消息请求卡 | 标题首字母 `.avatar`（沿用现有请求卡实现） | 有昵称显示昵称 + 短地址上下两行；无昵称仅短地址一行 | 不显示完整地址（与 Contact / Report 口径一致）；地址样昵称由 `peerDisplayName` 过滤，头像首字母与名称行同步 |
| 我的信息页（2027-01-02） | 自己的预置头像或派生默认（56px 圆，`profileGet` 失败回退 id 0） | 自己的昵称（`peerTitle(profile?.nickname, ownAddress)`；无昵称回退短地址） | 本人完整地址 `displayAddress(ownAddress)` 大写可选中 + 220×220 二维码 + 复制地址 / 保存二维码；移除扫码 |
| New chat 地址查询 / Step 2 收件人摘要 | 不显示 | Step 1 只显示地址校验状态；Step 2 收件人摘要仅显示短地址（`shortAddress` 既有口径），未建立关系不可读资料 | 不猜测地址、不批量拉取 |
| New chat 最近联系人 | 本地已存或派生默认 | 已存昵称或短地址 | 只用本地值，不批量拉取 |
| 黑名单行 | 本地已存或派生默认 | 已存昵称或短地址 | 只显示本地值，不联网 |
| Conversation 菜单身份卡 / ReportSheet 目标（2026-12-17 补充） | 预置头像或派生默认（菜单身份卡 32px；ReportSheet 目标行无头像） | 菜单身份卡：本地备注优先，其次昵称，最后短地址；ReportSheet：昵称 + 短地址上下两行（无昵称仅短地址一行） | **不显示完整地址**；`Copy address` 复制规范小写完整地址 `kl1…`（与账号页/会话菜单一致）；ContactPage 2026-12-21 定稿改为独立地址卡完整地址，见下条与 §2.15 |
| 账号卡 / 账号页 | 自己的预置头像或派生默认 | 自己的昵称；老数据为空时回退短地址（新用户首启必填，正常不会为空；不用「你 / You」） | 加载用骨架 |

- **严格地址口径（2026-12-17 Chat Quiet Dock 同步；2026-12-21 联系人页定稿方案 A 放宽一处；2026-12-25 消息链接再放宽一处；2026-12-28 新建聊天页再放宽一处；2027-01-02 改由我的信息页承担）**：全应用只有账号页、首启 Done（既有例外）、联系人页地址卡（对方地址）、消息链接相关表面（消息正文/媒体 caption 中的完整地址 token、地址确认面板、New chat 预填地址框）以及 **我的信息页（本人二维码 + 本人完整地址，可复制）** 展示完整地址；其余 ReportSheet / Conversation 菜单身份卡 / 消息请求卡一律显示昵称 + 短地址（无昵称仅短地址），不得出现 `displayAddress` 文本；ContactPage 身份头部不显示短地址（仅无昵称时以短地址作名称回退），完整地址只在地址卡展示；`Copy address` 复制规范小写完整地址 `kl1…`（`copyAddressText(address)`，与账号页/会话菜单一致），成功提示复用 `profile.addressCopied`（`Address copied.` /「地址已复制。」）。短地址用 `shortAddress`（前 12 + `…` + 后 5；≤22 字符返回原串，既有口径）。
- **2027-01-02 新建聊天改造（入口收敛；覆盖上条「2026-12-28 新建聊天页本人分享卡」旧口径）**：完整地址展示面中「New chat 页内本人分享卡」改为 **「我的信息 / My info」页**（原 `ShareAddressScreen` 演进，Chats 栈内全屏子页，`shareAddress` kind）：居中身份卡（头像 56 + 昵称，无昵称回退短地址 + 「我的 Keel 地址」标签 + 可选中完整地址块 `displayAddress(ownAddress)` 大写显示 + 220×220 二维码 + 说明 `shareAddress.lede`）+ 卡下主按钮「复制地址 / Copy address」（写规范小写 `kl1…`）+ 次按钮「保存二维码 / Save QR」（`qrPngBase64` + `platform.saveImageToGallery`）+ `role="status"` 反馈（`settings.address.copied/copyFailed`、`shareAddress.saved/saveFailed`，2400ms 清空）；移除扫码动作（无 `onScanRequest`）。Chats 页头左侧分享图标删除，`+` 菜单（`.sheet-dock`：我的信息 / 添加对方）成为唯一新建入口；空态主按钮「添加对方」+ 次按钮「我的信息」。New chat（「添加对方 / Add someone」）页内不再展示本人二维码 / 地址 / 复制卡（`ShareAddressCard.tsx` 已删除）。其余表面（账号页、首启 Done、联系人页地址卡、消息链接相关表面）不变。
- **2026-12-21 联系人页重设计定稿（用户已拍板方案 A）**：完整地址展示面由「账号页 + 首启 Done」放宽为「账号页 + 首启 Done + 联系人页地址卡（对方地址）」——地址卡完整展示 `displayAddress(address)`、可选中、可折行，复制仍写规范小写 `kl1…`；不采用默认短地址 + 点按展开（备选 B 未采用）。详见 [contact-hifi-20261221.md](contact-hifi-20261221.md) / [contact-hifi-20261221.html](contact-hifi-20261221.html)。
- 实现现状（P1-2，阶段 2 已落码，Vera 复核通过（2026-12-17））：`ContactPage.tsx` 改为昵称 + 短地址（无昵称仅短地址；复制用规范小写 `address`）并保留整页结构；`ReportSheet.tsx` 目标行改为昵称 · 短地址（无昵称仅短地址），不展示完整地址；2026-12-25 举报简化后不再有消息引文/媒体摘要；昵称与地址同名（trim 后与短/全地址大小写不敏感相等）视为无昵称，共享 helper `chats.ts peerDisplayName`，Contact 与 Report 复用。会话列表/标题、New chat Step 2、黑名单、会话头副标题已按本表执行；C-18 UI 部分已改（`RequestsScreen.tsx`）：请求卡用共享 `peerDisplayName` 过滤昵称，有昵称显示昵称 + 短地址上下两行、无昵称仅短地址一行，不再渲染 `displayAddress(request.peer)`；两处 Report 打开路径（折叠/普通）均同时保存 `request.peer` 与 `request.peerNickname`，ReportSheet 传入 `peerNickname`，关闭与焦点归还行为不变；`.req-actions button` 补 `min-height: 44px`，Android 平台类下 48px。见 §13.4 未决项 18。

- **2026-12-24 标题优先级（已落码 `af778d3`）**：会话列表行、聊天页头、Conversation 菜单身份卡统一用 `peerDisplayTitle(note, nickname, address)`——本地备注 trim 后非空即优先（即使内容形似地址也按用户手写备注处理），其次消息携带昵称（地址样昵称由 `peerDisplayName` 过滤），最后短地址；`peerTitleShowsAddress` 决定列表副标题短地址是否显示（备注或昵称来源显示，纯地址回退不重复）。ContactPage 身份头保持昵称语义（备注只在 Note 行编辑与展示），不把备注替换成联系人姓名。
- 默认头像由完整地址派生：canonical 小写地址 UTF-8 → SHA-256 → 前 8 字节取 u64 → `% 144` 得到预置头像 id（0–95 表情、96–143 风景）；所有查看者与重装后一致；改昵称不影响头像。
- 无昵称：名称行显示短地址；头像仍用派生头像，不用剪影或首字母色块。
- 资料随消息携带（加密内层 `n`/`a`），接收端按消息 `sent_at` 更新本地 `peer_profiles`，乱序不覆盖新值；不新增资料事件，沿用 message-received 刷新。离线只读本地值。
- 对端更新昵称/头像后，在其下一条消息到达时可见；不显示「头像已更新」提示。
- 头像来自随包内置的 144 个预置素材（emoji 0–95、scenery 96–143），不提供上传、相册、拍照；缺图只在渲染层显示中性占位，effective id 不变。不做外部图片 URL、头像商店或贴纸。

### 2.13 会话输入区：多行与长度上限（2026-12-13）

- **控件**：会话输入区使用 `textarea`，单行起步（≈44dp 高），随内容自动增高，最多约 5–6 行（≈120–140dp）；超过后输入区内部纵向滚动，**不出现横向滚动**；滚动条不常显，输入时不被遮挡。
- **键盘**：Enter 发送；输入法组字中（`isComposing` / 229）不发送，组字结束后的 Enter 才生效。Shift+Enter 换行（桌面硬件键盘）；移动端软键盘 Enter 沿用现有行为——作为发送键，组字中不发送。
- **长度上限**：单条消息的文字明文上限 **15 KiB（15,360 字节）**；输入达到 **13,824 字节（≈13.5 KiB，90%）** 起在输入区内显示轻提示或字符计数，不弹模态、不抖动布局；超过 15 KiB 时禁用发送并在输入区就地提示，不自动截断、不丢草稿。（口径说明：15 KiB 是明文上限，填充后密文 ≤16 KiB——16 KiB 是密文/传输口径；举报不再附带明文，旧「举报附明文 ≤16 KiB」口径已废止。）
- **不回归**：锁定/未解锁时输入禁用；请求待接受时沿用现有禁用与说明；附件/录音按钮的可用性与会员限制不变；草稿保留、发送失败 Retry、iOS 安全区与键盘弹出（输入区随键盘上移、不遮挡最后一条消息）均保持不变。

### 2.14 移动端视口与安全区（2026-12-13）

- **键盘判据**：仅移动端（`(pointer: coarse)` 且存在 `visualViewport`）判定键盘开合，判据为 `document.documentElement.clientHeight − visualViewport.height ≥ 120px`；**不得用 `innerHeight`**——iOS 软键盘会同时缩小 `innerHeight` 与 visual viewport，二者差值恒为 0，键盘会被误当成浏览器 chrome。桌面端不做该判定，保持 `100dvh` 回退（桌面 visual viewport 变化可能来自浏览器 chrome，不当作键盘）。
- **外壳跟随**：移动端外壳固定为 `position: fixed`，高度取 `visualViewport.height`（`--keel-vv-height`）、顶偏移取 `visualViewport.offsetTop`（`--keel-vv-top`），页面 pan 时整体跟随；无 `visualViewport` 或页面隐藏（尺寸为 0）时清除覆盖变量、回退 `100dvh`，不残留键盘样式。
- **safe-area 单点（D29 单轨，2026-12-18 `233b959`）**：`:root` 内 `--keel-env-bottom: env(safe-area-inset-bottom)` 与 Android 输入 `--keel-nav-safe-bottom` 组合派生唯一有效变量 `--keel-safe-bottom: max(var(--keel-env-bottom), var(--keel-nav-safe-bottom, 0px))`；CSS 消费方只读 `var(--keel-safe-bottom, 0px)`，`env(safe-area-inset-bottom)` 仅出现在 `:root`；iOS 壳可在 `documentElement` 内联覆写有效变量。常规页面布局的安全区内边距只由外壳 `.keel-app` 承担（上/右/下/左；底部 padding 读有效变量）；tab 栏（`min-height: 58px`、`padding: 5px 0`；Android 窄屏 <900px（实际 `@media (max-width: 899.98px)`）悬浮胶囊例外：`.tabbar` 为 `min-height: 0`、`padding: 8px 16px 10px`、去顶边、透明居中，`.tablist` 胶囊宽 `min(280px, 100%)`、圆角 999px、`--tabbar-glass-bg` 底 + `--tabbar-glass-border` 边 + `backdrop-filter: blur(20px) saturate(1.5)` + 阴影、选中项 `--tabbar-selected-bg`，仍遵守 D29 单轨不额外叠加底部 inset）与 `.composer`（`padding: 10px 12px`）不再叠加底部 inset；`.contact-page` 改 `padding-bottom: 16px`、`.content.requests` 改 `padding-bottom: 24px`（由外壳承担）；浮层/固定条（`.sheet`、`.sheet.sheet-dock`、`.network-dialog`、`.viewer`、`.viewer-notice`、`.ob-toast`、`.tab-exit-hint`、`.scan-manual` 等）只读 `--keel-safe-bottom`。原双轨/多处 `max(...)` 为历史口径。**安全区背景延伸（2026-12-23 更新）**：`.keel-app:has(.app-tabs)::before` 以 `--bar-bg` 填充顶部状态栏区域；`.keel-app:has(.tab-panels + .tabbar)::after` 在移动端 tab 栏可见时以 `--bar-bg` 填充底部 Home Indicator 区域（键盘打开时隐藏）；内容布局仍由 `.keel-app` 的安全区 padding 避让。iOS 使用原生 `UITabBar`（iOS 26+ 为 Liquid Glass，旧系统沿用经典外观；`NativeChromeBridge` 实测 `--keel-native-tab-h` 并隐藏 Web tab 栏），桌面 ≥900px 保持 220px 左侧栏；Android 窄屏悬浮胶囊位于安全区之上，不改变底部安全区背景延伸。
- **会话页、New chat 与 Settings 子页**：进入 CH-02、New chat 或 Settings 子页时隐藏底部 2 个 tab（见 §1.1），输入区/动作区直接贴键盘或屏幕底缘；Chats、Settings 根页仍显示 tab，桌面端左侧栏不隐藏。键盘打开时 New chat 的 Send request 按钮需能完整滚动到键盘之上，不被遮挡。
- **iOS 键盘辅助条**：iOS 外壳窗口配置 `disableInputAccessoryView: true`，去掉 WKWebView 自带的「上一项 / 下一项 / Done」条；收起键盘靠点按背景（消息区等非交互区域）触发失焦，点按钮/输入框不收起。该配置仅 iOS 生效，Android/桌面不受影响（Android 点背景收起同样是标准行为）；中文/日文输入法的候选条不受影响。
- **iOS 原生导航栏与标签栏（2026-12-23 更新，系统 Liquid Glass）**：**顶部导航与底部标签栏使用系统默认组件（`UINavigationBar` / `UITabBar` / `UIBarButtonItem` / `UITabBarItem`）及系统默认样式与交互，不自定义外观、不用网页 CSS 模拟**；iOS 26+ 自动采用 Liquid Glass，iOS 15–25 沿用系统栏外观。iOS 壳新增 `NativeChromeBridge.mm`（Rust `native_chrome::install()` 与主题桥同生命周期安装）：在窗口上层放置系统导航栏与标签栏；导航栏位于顶部安全区之下（`y = safe.top`，高 44），交互按钮与标题均避让状态栏/灵动岛，Web 端把 `env(safe-area-inset-top)` 与 `--keel-safe-bottom` 实测值随状态发送给原生作为安全区兜底（同时写入 `--keel-native-safe-top`）；iOS 26+ 标签栏高度取 `UITabBar.sizeThatFits` 的浮动玻璃栏总高（不再重复叠加底部安全区），旧系统为 `49 + safe.bottom`。Web 端 `nativeChrome.ts` 从现有页面 DOM 派生状态（`[data-native-action="back|share|lock|newChat|menu"]` 按钮、头部 `h1` 与 `.chat-title .sub` 副标题、活动 tab/未读徽标/本地化标签、明暗主题与 `--accent-ink` 强调色），经 `window.webkit.messageHandlers.keelNativeChrome` 发给原生；原生点击经 `window.__keelNativeChromeAction` 回放对应隐藏 Web 按钮或 tab 切换。原生应用状态后才切换 `html.keel-native-nav-visible` / `html.keel-native-tabs-visible` 并写入实测 `--keel-native-nav-h` / `--keel-native-tab-h`：隐藏 Web 页头与 `.tabbar`；`.keel-app` 保留顶部安全区 padding、底部改由滚动容器让位（`.content` 顶部 `16px + nav-h - safe-top`、底部 `24px + max(safe-bottom, tab-h)`；Chats/Settings 内容可滚到玻璃栏下方；`.chat:not(.content)` 整块下移 `nav-h - safe-top` 以保留消息上方提示条；`.composer` 补 `safe-bottom`）；键盘打开时隐藏原生 tab、取消底部叠加。首页不可达/断网提示条（`.network-notice` / `.connection-banner`）位于 `.keel-app` 内原生页头与页面主体之间：出现时 `.keel-app` 顶部 padding 改取完整 `nav-h`，使提示条从原生导航栏下沿开始、不再与导航栏重叠，同时其下方 `.content` / `.chat:not(.content)` 去掉重复的 nav 偏移（`padding-top: 16px` / `0`）。**聊天页原生标题视图（2026-12-24 落码 `b23576b`）**：`nativeChrome.ts` 在 `nav` 增加 `hasAvatar` / `avatar`（从 `.chat-avatar img` 经 canvas 转 64×64 PNG data URL，图片加载完成后重新上报）；`NativeChromeBridge.mm` 用 `KeelNavTitleView` 作为聊天页 `titleView`，渲染 32pt 圆形头像 + 17pt/600 标题（本地备注 > 昵称 > 短地址）+ 13pt 等宽短地址，左右各预留 60pt 车道使整块紧跟返回键左对齐（与 Android 页头一致）；其他页面清空 `titleView`，继续使用系统居中标题/副标题。锁屏/引导、扫码、媒体查看器、导出页及 `.sheet-wrap`/`.dialog-wrap` 弹层存在时不显示原生栏；桥缺失或 handler 不可达时 `attachNativeChrome()` 返回 `false` 原生重试，Web 维持现有页头/tab 栏（`--bar-bg` 规则保留给回退；Android 窄屏使用共享 UI 悬浮胶囊底栏，桌面 ≥900px 使用 220px 左侧栏）。

### 2.15 Chat Quiet Dock（2026-12-17 定稿，原型 `bf354827`；高保真收尾后原型 hash `216d268a`）

来源：共享文案表与评审笔记 `steven-chat-copy-and-secondary-review.md`（§1 文案、§3 实现约定、§5 复审）。原型为英文单语高保真设计稿（`lang="en"`）；下表英文为定稿文案，简体中文以文案表与 Chat 实现批 `i18n.ts` 落地为准（i18n 共涉及改值 2 键、新增 24 键：阶段 1 新增 10 键 + 阶段 2 新增 7 键 + C 类新增 7 键，见 §13.4）。**2026-12-17 实现现状**：阶段 1 评审通过（Vera 2026-12-17），已提交 `828a492`——`i18n.ts` en + zh-Hans 已按文案表改值（`chat.attach` → `Attach photo`、`chat.recordingSlideToCancel` → `Slide up to cancel · 1:00 max`）并新增 10 键；`ChatScreen.tsx` 已 Quiet Dock 化（气泡分组/tail、composer、`.composer.recording` + `.rec-panel` 录音态、Attach photo `.sheet.sheet-dock`、Conversation / Message `.sheet.sheet-dock` 菜单；旧 `.voice-recording` 与 `.report-menu` 已替换；Disappearing 面板 C 类已 Quiet Dock 化，原型与实现同步落码、Vera 复核通过（2026-12-17））。阶段 2（ContactPage / ReportSheet / MediaViewer、阶段 1 遗留两项 P2、P2-C、Vera 首轮评审返修 P1-1/P2-1/P2-2/P2-3 与测试/文档）实现已落码，Vera 复核通过（2026-12-17），已提交 `2897bc4`（`ae2f9d4` Attach 去重、`45f7834` 触控 44 同批提交）；全量 `packages/ui` `npm test` 与 `npm run typecheck` 通过。C 类未决项已落码并 Vera 复核通过（2026-12-17），已提交 `cff9722`：C-4 回执改两行标签+值（`report.receiptIdLabel` / `report.receiptTimeLabel`）+ 主按钮 `report.receiptDone`；C-5 加 `report.categoryHint` 提示句；C-7 备注保存成功 toast `profile.noteSaved`；C-12 原型备注输入 16px。Disappearing 面板 C 类已同步 Quiet Dock 化（原型已改、实现 territory 同步，Vera 复核通过（2026-12-17））。**2026-12-17 入口迁移**：用户裁定保持全局 `messageExpirySecs` 不变，将 Disappearing messages 入口从 Conversation 菜单移到 Settings 根页 Security 组，并移除 ChatScreen 内面板与旧 `chat.disappearing*` 文案键（迁移为 `settings.disappearing.*`），详见下文 Disappearing 节。本轮返修：查看器失败重试条 `.viewer-notice` 改为 `failureNotice` prop 传入 `MediaViewer` 并渲染在 `.viewer` dialog 根子树内（Retry 导航可达）；新增 `chats.ts peerDisplayName` 统一过滤同名地址昵称；新增独立 `chat.viewerPrivacyNote` 供查看器隐私说明。

**视觉与 token**

- 沿用 Navy 底、Ice 字、Signal 主操作/强调、`--danger` 危险/失败；Brass 仅用于会员标记（members-only 入口的会员点），不作为状态色或整行底色。
- 待接受 notice 用 Signal 边/底；超限提示、failed 状态、`report-error` 与拉黑失败提示用 `--danger` 或 muted，不误用 Brass。移除 mic active / voice-dot 的 Brass（录音态圆点用 Signal，取消态 `--danger`）。
- 圆角/间距：消息气泡 16（尾 6）、composer pill 24、`sheet-dock` 顶部 20、`dock-option` 14、`rec-panel` 16；`dock-row` 最小高 52、`dock-option` 最小高 60、主/次动作与紧凑控件命中区 iOS ≥44pt / Android ≥48dp。

**顶栏与消息气泡/分组**

- 顶栏：返回（`BackIcon` 24px 线性 SVG，`aria-label="Back"`）+ 32px 头像 + 标题（**本地备注优先，其次昵称，最后短地址**，`peerDisplayTitle`）+ 副标题短地址（mono，**始终显示**；标题已是短地址时也不省略）；右侧 `MoreIcon`（24px 三点 SVG，`aria-label="Conversation menu"`，`aria-haspopup="dialog"`，`aria-expanded`）。头像 + 标题 + 短地址整块紧跟返回键左对齐（`flex: 1; justify-content: flex-start`，`padding: 7px 16px`，行高 52px + 1px 底边）；iOS 原生导航栏经 `KeelNavTitleView` 同步该左对齐布局。
- `.msg-row` / `.msg`：外层 `.msg-row` `max-width: 78%`，them 左对齐、me 右对齐；气泡 `.msg` `padding: 10px 12px 8px`、`border-radius: 16px`、**无边框**、17px/1.45；them 底 `--msg-them-bg`（深色 `var(--surface-2)`、浅色 `#EDEEEF`），me 底 `--msg-me-bg` `#54EFD1`（双主题一致）、文字/时间/状态/语音控件用 `--on-accent`；正文 `white-space: pre-wrap`、`overflow-wrap: anywhere`。
- 分组：与前一条同侧则 `grouped`（`margin-top: -8px`）；同侧最后一条（下一条换侧或无下一条）加 `tail`：them 左下角 / me 右下角圆角 6。
- `.msg-meta`（气泡外时间/状态行）：11px、gap 4、`margin-top: 4px`、`--text-muted`；them 左对齐、me 右对齐（`justify-content: flex-end`）；媒体/语音气泡沿用同一行。`.foot` 仍保留在气泡内（系统行等场景），gap 4、11px muted。
- 出站状态 `.msg-status`：五态内联 SVG 图标（14px、viewBox 16、stroke 1.75、圆头；详见 §4.4）；`sending` 旋转时钟、`sent` 单勾、`delivered` 双勾（同色，**绝不显示已读/蓝青/双色**）；`failed` 圆环感叹号 + 红色文字「未送达 / Not delivered」（`--msg-status-failed-ink`、600）；`expired` 斜杠时钟 + 琥珀文字「已过期 / Expired」（`--msg-status-expired-ink`）。`sending/sent/delivered` 仅图标，`aria-label` 用现有 i18n 键；`failed/expired` 图标 + 文字并存，容器 `role="img"` + `aria-label` 等于可见文字。未送达消息附 `Retry`（`.msg-retry` `min-height: 44px`、`min-width: 44px`、`--accent-ink` 字、位于气泡元信息行下方右对齐）；重试中按钮 `disabled` + `aria-busy` + 文案 `…` 且保留 `aria-label`；重试返回 failed/expired 或异常时显示通用 `chat.sendFailed` 并保持 Retry 可点，不暴露拉黑/冷却细节。
- 系统/未知/不可解码消息行不参与分组；图片/语音气泡沿用 §2.10 状态与交互，气泡外层同样参与分组与 tail。

**Composer（Quiet Dock）**

- `.composer`：`flex-wrap`、gap 8、padding `10px 12px`（底部安全区由 `.keel-app` 单点承担，不再叠加；键盘打开规则只留 10px）、上边线 `--line`、页面底色；`.compose-hint` 占满首行（`order:-1`），近上限 muted、超限 `--danger`。
- `+`（`.composer-plus`）：视觉 38×38 圆形，位于输入 pill 左侧外（`::after inset:-4px` 命中 44；Android 平台类下 `-6px` 命中 48）；图标字形 **24px**（各平台一致）、颜色 `--text`；`aria-label`/`title` 为 `Attach photo` /「添加照片」；非会员保留 Brass 会员点，边框保持**实线**、不降低不透明度；pending / 请求未接受 / 离线 / 录音中 / 选择中禁用（`opacity: 0.4`）。
- 输入 `.composer-pill`：**无边框** 24px 圆角胶囊、`--input-bg` 底（浅色 `#EDEEEF`），无 `:focus-within` 边框/内嵌环；textarea min-height 44 / max-height **132**（裁定沿用实现 `styles.css` / `COMPOSER_MAX_HEIGHT_PX` 既定值，约 5–6 行；原型 140 为近似，不要求改原型）、16px、输入区内部纵向滚动且无横向滚动（多行与长度上限见 §2.13）；内嵌 `.composer-mic` 44×44 透明无边框（`aria-label="Hold to record a voice message"` /「按住录制语音」），图标 **22px**；members-only 仅降不透明度（0.55）、无虚线轮廓/边框，保留 Brass 会员点。
- `send`：44×44 圆形、`--accent` 底 + `--on-accent` 图标（iOS 20px / Android 24px）；空 / 纯空白 / 超 15 KiB / 离线 / 禁用时 `--surface-2` 底 + muted 字，并同时设置 `disabled` 与 `aria-disabled="true"`。
- 禁用/不可用输入态：blocked 会话 placeholder `Blocked · Sending unavailable` /「已拉黑 · 无法发送」（`chat.blockedPlaceholder`）；pending 会话 `Waiting for acceptance…` /「等待对方接受…」；离线时文本草稿仍可编辑、send 禁用；`+` 与麦克风禁用；所有媒体/语音入口与入队（`chooseSource` / `startVoice` / `sendHeldVoice` / `sendImageDraft` / `finishVoice`）早退、不产生 outbox；顶部离线仍用连接 banner，会话内离线文案按实现说明。旧 `rejected` 中性未送达会话不锁 composer（提示 `chat.notDeliveredNotice`「消息未送达，可重新发送。」），仅 effective blocked 与未过期 requested 锁定。
- 离线草稿探测与恢复（2026-12-25）：离线时文本草稿仍可编辑；当存在非空草稿且 App active、会话处于前台可见时，每 **3 秒**触发一次共享单飞中继探测（不叠加请求）；探测成功即解锁 send 并 `resumeOutbox("network")`，回到前台时离线也会立即探测。iOS 中文/日文组字态点击发送时不再 `blur()` 输入框（避免键盘收起后 `compositionend` 落在手势外），直接发送当前组字值并由 React 清空，保持焦点与键盘。

**录音态（rec-panel）**

- 按住麦克风进入 `.composer.recording`（`display:block`）：`.rec-panel`（min-height 52、padding 8 8 8 14、边 `--accent-border-strong`、radius 16、底 `--accent-dim`）内依次为 `.rec-dot`（9px `--accent-ink` 圆点，1s 脉冲，`prefers-reduced-motion` 关闭动画）、`.rec-time`（17px/600 等宽）、`.rec-copy`（主行 15px/600 + 次行 11px muted，`role="status"` + `aria-live="polite"`）、`Cancel` 按钮（`.rec-cancel` ≥44）；面板下方 `.rec-track` 2px 进度条（按秒数/60）。
- 文案：主行 `Release to send` /「松开发送」，次行 `Slide up to cancel · 1:00 max` /「上滑取消 · 最长 1:00」（`chat.recordingSlideToCancel` 改值，仅非取消态显示次行）。
- 手势与按钮：pointerdown 按住开始；pointermove 上移 ≥60px 进入取消态；pointerup 非取消态发送、取消态丢弃；pointercancel 取消；短于 1 秒按误触忽略并提示；60 秒到限自动发送并显示 `chat.recordingLimitReached` toast（`1:00 limit reached — sending` /「已达 1:00 上限，正在发送」；C-14 已落码，Vera 复核通过（2026-12-17））。取消态 `.cancel`：边框、主行、进度条用 `--danger`，圆点不闪，主行改 `Release to cancel` /「松开取消」（不显示次行）。`Cancel` 按钮为非手势替代入口，等价取消。
- 权限/会员：mic 未决定先弹系统框；已拒绝/受限弹权限引导（Open Settings / Not now），返回前台重检后提示「按住录音」不自动开始；非会员先拦截，打开统一会员门槛说明弹窗（iOS FREE 可「查看会员方案」→ 会员页；Android/桌面为同文案 + 平台说明 + 关闭；不进入录音），弹窗内无价格/订阅/恢复。
- 实现现状：阶段 1 已改为 `.composer.recording` + `.rec-panel`（含 `Cancel` 按钮与 `.rec-track`），旧 `.voice-recording` / `.voice-dot` 已替换；保留 heldVoice 非会员语音草稿（可播放/发送/删除）。

**权限弹窗与恢复（原型演示口径）**

- `system-permission` 对话框带 `System prompt · demo` 徽标，标题与按钮按平台（iOS `Allow` / `Don’t Allow`；Android `While using the app` / `Don’t allow`；Web `Allow`）；仅演示，真实弹窗由系统绘制，Keel 不能自绘、预答或修改。
- `permission-blocked` 对话框：标题 `Camera / Microphone access is off` 或 `… is restricted`（Android 受限时权限页状态与面板副标题为 "Don’t ask again"，引导正文说明 Android 不会再询问），正文一句说明 + 系统路径 `.sys-path`（iOS `Settings → Keel → <Leaf>`；Android `Settings → Apps → Keel → Permissions → <Leaf>`；Web 浏览器站点设置）+ `Open Settings` / `Not now`。
- `system-settings-demo` 面板：媒体权限无法深链单个开关 + 系统路径 + `Simulate return with access` / `Simulate return without access` / `Cancel`；返回后重检，已允许则继续原动作（相机 → Preview；语音 → 提示按住录音）；相册选择走系统照片选择器（PHPicker / Photo Picker），不进入权限弹窗/引导，不占权限中心行，仍拒绝回到权限引导。通知权限系统设置页在 iOS 16+ / Android 使用官方通知设置深链（§6.4）。
- 附件面板选项副标题：`Photo library` 始终 `JPEG, PNG or WebP`（直接打开系统照片选择器 PHPicker / Photo Picker，无相册权限、不弹系统权限、无 `permission-blocked`）；`Take a photo` 正常 `Camera`，相机 denied/restricted 时副标题替换为 `Denied — Open Settings` / `Restricted — Open Settings`（Android 受限 `Don’t ask again — Open Settings`；中文「已拒绝 — 打开设置」/「受限 — 打开设置」）。
- **2026-12-31 应用内相册选择器（用户截图口径，覆盖上述「相册始终系统照片选择器、不请求相册权限」的旧口径；权限中心仍无相册行）**：当平台 `MediaAdapter` 提供 `libraryAlbums/libraryPhotos/libraryPreview/libraryImport`（iOS/Android 原生已实现）时，附件面板点「相册」不再直接打开 PHPicker / Photo Picker，而是打开应用内 `PhotoPickerSheet`（底部弹层 `.sheet-wrap.photo-picker-wrap` + `.sheet.photo-picker-sheet`，高 `min(86%, 780px)`）：头部左侧关闭 X、居中标题「最近项目 / Recents」、右侧相册切换图标 + 全屏图标；点全屏图标把整个弹层展开为 100% 高（`.fullscreen`，隐藏全屏图标，仅保留相册切换），不是放大图片；4 列方形缩略图网格（gap 2px，分页 60 张，滚动加载）；**每格右上圆圈是唯一的选择/取消开关**（选中为 `--accent` 绿色圆 + 白勾，左上角显示选择序号 1/2…，超 9 张提示 `t.media.pick.max`）；**点击图片本体打开单张大图预览**（全屏黑底，可左右滑动浏览当前相册全部照片，底部左侧切换选中、原图、发送）；底栏「预览 (N) / ○ 原图 / 发送 (N)」（`.photo-picker-send` 主色 `--accent` / `--on-accent`，未选禁用 `--surface-2` / `--text-faint`）；「预览 (N)」定位第一张已选照片；相册切换视图列出「最近项目」与设备相册（名称 + 数量），切换保留已选；原图开关经 `OutboxItem.original` 透传到 `imageToJpeg(path, {original:true})`（iOS 原分辨率 q0.95，Android 不缩放 q95，仍受 10 MiB 上限约束）；首次打开按需请求相册读权限（iOS `PHPhotoLibrary` ReadWrite；Android `READ_MEDIA_IMAGES` / API 34 部分授权 `READ_MEDIA_VISUAL_USER_SELECTED` / API ≤32 `READ_EXTERNAL_STORAGE`），拒绝时选择器内显示「需要访问相册」+「打开设置」/「重试」（`FORBIDDEN`）；缩略图/预览缓存位于 `media-tmp/shell/library/{thumbs,previews}`，锁/登出/退出随 received 缓存清理；iOS `Info.plist` 增加 `NSPhotoLibraryUsageDescription`，Android Manifest 增加相册读权限；未提供 library 能力的适配器（桌面/Web dev 回退）仍走系统选择器。

**Attach photo sheet**

- 底部弹层 `.sheet.sheet-dock`：padding `10px 16px calc(22px + var(--keel-safe-bottom, 0px))`、radius 20 20 0 0、`sheet-handle` 36×4；标题 `Attach photo` + `Close`（ghost，min-height 44）。
- 两个 `.dock-option`（min-height 60、`--surface` 底、`--line` 边、radius 14、36×36 图标、右侧 `›`）：`Photo library` /「相册」（副标题见上）与 `Take a photo` /「拍照」。
- `.dock-note` 隐私说明：`Photos up to 10 MB, up to 9 per send. Server copies are deleted 7 days after sending, or sooner once the recipient confirms receipt.`（中文见 `chat.attachPrivacyNote`）。
- 入口：`+` 打开本面板；pending / 请求未接受 / 离线时 `+` 禁用；非会员 `+` 保留可见、实线边 + Brass 会员点（不降低不透明度）。2026-12-21 方案 A 定稿后点击统一打开会员门槛说明弹窗：iOS FREE 为说明 +「查看会员方案」（关闭弹窗 → 设置 Tab 会员页）/「暂不」；Android/桌面为同文案 + `androidNote`/`desktopNote` + 单一「关闭」，均不显示价格/订阅/恢复；服务端 `membership_required` 也走同一弹窗。旧 C-8 的「Android/桌面 Members only 提示 + membersOnlyTitle/Body inline notice」口径由本次方案 A 取代，`membersOnlyShort` 保留用于锁标记/短 toast；原型旧 toast 不再作为实现口径（§13.4）。

**Choose photos（多选 ≤9）与 Preview**

- `Choose photos`（`.sheet.sheet-dock`）：标题 + Close；说明 `Up to 9 images per send` /「最多发送前 9 张」；文件行 `.dock-option` 可多选（选中 `.selected` + ✓ + `aria-pressed="true"`），显示文件名、大小、格式。不合法文件（>10 MB 或非 JPEG / PNG / WebP）点击即就地 `.report-error` `role="alert"` 提示（如 `This photo is 12.4 MB. The limit is 10 MB.` / `This format isn’t supported. Use JPEG, PNG or WebP.`），不选中；超过 9 张同样就地提示 `Up to 9 images per send`。
- 底部主按钮：选中 1 张显示 `Preview photo`（进入 Preview）；选中 2–9 张显示 `Add N photos to send`（直接按序把 N 张加入发送队列、关闭面板并 toast `N photos added to send queue`，每张独立上传/进度/失败重试）；未选中任何文件禁用。
- `Preview`（单图）：选 1 张后弹出内容自适应高度的底部确认 sheet（`role="dialog"`、`aria-modal="true"`，`.sheet-wrap.media-draft-wrap` + `.sheet.media-draft-sheet`，`max-height: 100%` 贴底）：左上标题 `Send to current chat` /「发送到当前聊天」（`chat.sendToCurrentChat`，15px/700）、居中预览图（`max-height: 136px`、`object-fit: contain`）、底部居中并排「取消」（左，`chat.cancel`）与「发送」（右，`chat.send`，离线禁用，应用主色 `--accent` / `--on-accent`）`120×48px` 圆角 10px 大按钮；点图 / 取消 / 返回 / Escape 均取消草稿并清理临时文件；发送后关闭并生成图片气泡（sending `Sending N%` + 进度条 + Cancel；失败 `Upload failed` / `Couldn’t load image` + Retry；成功可点开 MediaViewer）。选图 `picking` 与失败 `failed` 仍用内联 `.media-draft` 卡片（含重试/关闭与错误提示）。
- 保留实现既有约束：单张 ≤10 MB（按明文）、JPEG / PNG / WebP、发送前统一转 JPEG 与压缩、outbox 队列/阶段标签、media-draft 与失败重试。

**MediaViewer（全屏图片查看器）**

- 布局 `.image-full`：全屏 Navy，安全区内边距；顶栏 `.appbar` 为关闭按钮 + 标题 `Photo` + 多图时计数徽标 `1 / N`（badge）。
- 关闭符号统一 `×`（`aria-label="Close"`，`viewer-close icon-btn`）；原型当前顶栏为 `←`，按 P2-B 由原型跟随统一（原型不在本批文档写入范围，列偏差）。
- `viewer-stage` 手势：捏合/滚轮缩放 1x–4x；双击 1x ↔ 2.5x；放大后单指平移；1x 单指横滑分页（跟手拖动，释放过阈值翻页）。**分页边界按 `viewerPaging.ts stepIndex` clamp 且两端禁用**（不循环；原型 `image-step` 当前取模循环，需跟随调整）。Escape、关闭按钮、遮罩/图片单击关闭（图片单击延迟等待双击判定）；关闭后短暂忽略底层点击避免误重开。
- 信息与导航：`viewer-meta` 显示文件名 + 大小；`viewer-actions` 在 N>1 时显示 `Previous photo` / `Next photo` 44×44 图标按钮（`aria-label`）与 `1 of N`；`viewer-hint` 多图 `Pinch to zoom · Swipe to browse`、单图 `Pinch to zoom`；`viewer-note` 查看器隐私说明（服务器副本句，独立键 `chat.viewerPrivacyNote`：`Server copies are deleted 7 days after sending, or sooner once the recipient confirms receipt.` /「服务器副本在发送 7 天后删除，或对方确认收到后提前删除。」，不复用含 `Photos up to 10 MB…` 的 Attach sheet `chat.attachPrivacyNote`）。
- 状态：不可用 `This media is no longer available.` + Close；加载失败 `Couldn’t load this photo.` + Retry；加载/发送中 `Downloading…`；失败重试条 `.viewer-notice`（`role="alert"` + Retry）置于底部并补安全区。
- 焦点（P1-5）：MediaViewer 接入 `useDialogFocus`（打开初始焦点进入查看器、Tab 陷阱、关闭归还焦点到触发缩略图），保留 Escape / 关闭按钮 / 缩放提示 / 失败重试。
- 实现现状（阶段 2 已落码并按 Vera 首轮评审返修，复核通过（2026-12-17））：`MediaViewer.tsx` 已接入 `useDialogFocus`（初始焦点、Tab 陷阱、Escape 关闭、关闭后 ChatScreen 归还焦点到缩略图/消息行）；顶栏 `×` + `Photo` + 多图 `1 / N`、`viewer-meta`（NL-3 起有 `MessageAttachment.filename` 时显示文件名、无则回退 `Photo` 标签，大小仍以 `plaintextSize` 格式化；见 §13.4 未决项 17）、Prev·Next 44px + `aria-label`、`1 of N`、缩放/横滑提示、隐私说明与分页 `stepIndex` clamp 两端禁用已补齐；`.viewer-notice` 底部安全区已补；保留手势/reduced motion/失败重试。不可用/加载态仍由聊天气泡与 `.viewer-notice` 路径呈现。

**Conversation menu（会话菜单）**

- `⋯` 打开 `.sheet.sheet-dock`，标题 `Conversation` + Close；顶部 `dock-identity`：头像 + 昵称 + 短地址（无昵称仅短地址；不显示完整地址）；整卡为「查看联系人」入口（右侧 `›` 按钮，`aria-label` 复用 `chat.viewContact`，点击进入 Contact）；短地址后紧跟 copy 图标按钮（`aria-label` 复用 `profile.copyAddress`）——复制**规范小写完整地址 `kl1…`**，成功 toast `Address copied.` /「地址已复制。」（复用 `profile.addressCopied`），复制后关闭菜单。2026-12-31 用户裁定：原「View contact / Copy address」两行与身份卡重复，已移除，并入 `dock-identity`。
- 会话菜单不提供 Disappearing messages（2026-12-17 入口迁移至 Settings → Security，见下）。
- 操作组 `dock-group-card`：
  - `Report conversation ›` / 举报会话（进入 ReportSheet，目标为会话对端）；
  - `Block`（危险色）/ 拉黑；已拉黑会话显示 `Unblock ›` / 解除拉黑。
- Block 流程：点 Block → 确认对话框（标题 `Block this person?` /「拉黑此人？」；正文沿用 `blocked.blockConfirmHide / Push / Send / Undo` 四句：`The chat is hidden from your list.` / `You won’t get notifications from them.` / `While blocked, neither of you can send messages to the other.` / `You can unblock later in Settings. Unblocking takes effect immediately.`；按钮 `Block` / `Cancel`，默认焦点 Cancel；提交中 `Blocking…` 禁用；失败 `role="alert"` 就地显示 `Couldn’t block. Try again.` 留在确认框）。确认成功：加入黑名单、从 Chats 列表移除会话并返回 Chats，toast `Blocked. Neither of you can message the other.` /「已拉黑。双方的消息都无法送达。」（`blocked.blockedToast`）。
- Unblock：已拉黑会话菜单与提示区点击 `Unblock`；正常无未决清理标记时一次服务端成功即立即恢复 accepted 会话（完整双向历史、composer 解锁、可立即发送），成功 toast `Unblocked. Effective immediately.` /「已解除拉黑，立即生效。」（`blocked.unblocked`），失败 `Couldn’t unblock. Try again.`（`blocked.actionFailed`）。存在未决清理标记 `block_cleanup_pending` 时先做完整关系同步，失败/取消/限流/前后快照不一致则失败关闭：维持拉黑态与提示、不发成功 Toast；完整同步与 DELETE 成功才清保护锁/移除并 toast；保护项仍留在 Settings → Blocked accounts 可重试。不出现按小时/分钟的冷却 Toast，`blocked.unblockedHours` 删除。
- Blocked chat 演示态：会话内 notice `You blocked this person. Unblock to send messages again immediately.` /「你已拉黑对方。解除拉黑后可立即恢复发送。」（`chat.blockedNotice`）；composer 禁用、placeholder `Blocked · Sending unavailable` /「已拉黑 · 无法发送」（`chat.blockedPlaceholder`）、发送按钮灰态；本人拉黑期间沿用内核 effective blocked 可读性，只显示本人出站内容、不显示对方入站气泡，解除并确认后完整双向历史恢复。被拉黑方对等态见文首 2026-12-24 条与 [block-unblock-hifi-20261224.md](block-unblock-hifi-20261224.md)：气泡只短「未送达 + 重试」，完整句 `chat.blockedSend`（本机同时拉黑用 `chat.blockedSendOwn`）在 composer 上方 inline alert。
- 保留全部现有入口与键盘行为：View contact、Report、Block/Unblock、备注、权限恢复等不得因重构丢失；菜单打开接入 `useDialogFocus` + `useMenuKeyboard` + `aria-labelledby`。

**Disappearing messages（2026-12-17 入口迁移：Settings 根页 → Security 组）**

- 入口：Settings 根页 **Security** 组（与 Lock & password、Auto-decrypt messages、Blocked accounts 同组，属隐私/消息生命周期语义；4 行顺序见 §2.19）新增 `Disappearing messages` 行，右侧显示当前值 `Off` / `Next sign-in` / `1 day` / `3 days` / `7 days`（中文「关闭（不清理）/ 下次登录 / 1 天 / 3 天 / 7 天」）、读取中 `Loading…` /「正在读取…」或未知/读失败留空 + `›`；读取在进入 Settings 根页（及 Lock & password 页）时经 `settingsGet()` 获取。Conversation 菜单与 ChatScreen 面板已移除该入口。
- 面板：Quiet Dock `.sheet.sheet-dock expiry-sheet`（`.sheet-handle` + `.sheet-head` + `.dock-group-card` 内 5 个 `.dock-row` + 双 `.dock-note` 说明，Close 与行高满足 44/48 与底部安全区；Android 平台类下 `.sheet-dock .sheet-head .ghost` 提升至 48dp）；标题 `Disappearing messages` /「消息自动删除」+ Close；5 个选项按固定顺序 **`Off`（`null`）/ `Next sign-in`（`0`）/ `1 day`（`86_400`）/ `3 days`（`259_200`）/ `7 days`（`604_800`）**，选项为 **`role="menuitemradio"` + `aria-checked`**（不只靠 ✓ 或颜色），当前值高亮 + Signal ✓；初始焦点优先当前选中项（无选中退首项/Close），Tab trap 与 roving tabindex 对齐（Tab 跳过 `tabindex="-1"` 项，Escape 由菜单与对话框共享 `defaultPrevented` 去重）；选择即生效并关闭，失败保留面板并就地 `role="alert"` 显示本地化错误（`settings.actionFailed`）；写入进行中 Escape/system back 被忽略且 Close 禁用，避免错误写向已关闭面板。
- 说明文案（NL-3 按设计稿 rev4 §1 定稿）：通用说明 EN `Off does not clear messages. 1, 3, or 7 days automatically clears messages when they expire. Applies to messages you send in all chats after you change this setting. Not per contact; already sent messages are not changed.` / ZH「关闭（不清理）时不会清理消息。选择 1 天、3 天或 7 天后，消息到期会自动清理。更改此设置后，你在所有聊天中新发送的消息都会按此处理；不按联系人分别设置，已发送的消息不受影响。」；下次登录说明 EN `Next sign-in: each time you open the app or sign in again and unlock, all message content on this device (including photos and voice messages) is cleared. Your conversation list stays. Only this device is cleared; the other person is not affected. Messages from this session are cleared at your next sign-in.` / ZH「下次登录：每次打开 App 或重新登录并解锁后，自动清除本机所有会话的消息内容（含图片与语音），会话列表保留。只清除本机，不影响对方。本次登录期间的新消息会在下一次登录时清除。」——明确关闭不清理、1/3/7 天到期自动清理、下次登录仅本机清理并保留会话列表、不删服务端/不影响对方。
- 读取与非法值：区分读取中（`undefined`）与未知/读失败（`"unknown"`）；读取中行值显示 `settings.disappearing.loading`、面板选项禁用并显示 `role="status"` 提示，落定后启用并把焦点移到选中项/首项。读失败或非法值（非 `null` 且非 `0`/`86400`/`259200`/`604800`）不得误高亮 Off 或任意选项，也不得显示错误当前值；行值留空，打开面板时显示 `settings.disappearing.readFailed` 提示（本地化），选项仍可按实际写回设置纠正；选中后以 `settingsUpdate` 返回的 `messageExpirySecs` 更新，并使在途 `settingsGet` 的旧结果失效，避免慢读取覆盖刚完成的写入。**`0`（下次登录）是合法设置值，不得用真值判断/当作关闭或过期**；`normalizeMessageExpirySetting` 显式 `===` 认 `null/0/86400/259200/604800`。
- **5 选项（NL-3，2026-12-17 设计稿 rev4 + 契约 v9 `cc7cc95`）**：选项固定为关闭（`null`）／下次登录（`0`）／1 天（`86400`）／3 天（`259200`）／7 天（`604800`）；选项数据与标签统一收敛在 `settingsSections.ts` 的 `MESSAGE_EXPIRY_OPTIONS` 常量与映射函数中；`messageExpiryLabel` 对 `86400` 显示「1 天 / 1 day」，`0` 显示「下次登录 / Next sign-in」。语义：关闭不清理；下次登录每次冷启动/重新登录解锁清除本机所有会话消息内容与媒体、保留会话列表/联系人、不写内层 exp/不传对方；1/3/7 天沿用 B1 定时清理规则（出站 sent_at 起、入站首读起）。
- 数据与口径（**2026-12-17 主 PM/用户裁定：保持全局 `messageExpirySecs` 内核/契约不变，入口迁移至 Settings；沿用 A+C 真实读写口径**）：UI 接真实 `settingsGet` / `settingsUpdate`；`devCoreClient.ts` 允许持久化 `messageExpirySecs` 供预览/测试。原 A+C 的“不隐藏菜单项”仅指内核消费落地前不隐藏入口；入口位置现由本裁定改为 Settings。
- **风险与发布门禁（重要，2026-12-17 裁定；NL-3 后口径）**：NL-0 契约 v9 已提交 `cc7cc95`（白名单 `None | 0 | 86400 | 259200 | 604800`、出站 exp 白名单仅 `86400 | 259200 | 604800`、`0` 永不进内层 exp）；NL-1 内核（crates 本地清理 + 启动/登录边界全量清理 + 视需要 server/R2 提前删除）仍在实现/待合并。在 NL-1 落地并通过验收前，该入口**不得随对外发布版本放行（release gate 挂起）**，也**不得作为已完成隐私功能验收**；NL-3 UI 仅按设计稿提交 5 项设置值与文案，不把 `0` 当 expiry 传给内核或显示为已过期/立即。服务器副本仍按 7 天 TTL 过期（§2.10）。

**消息长按菜单（Message）**

- 长按（或桌面右键 / 键盘 Context Menu）消息打开贴近被按气泡的**浮动毛玻璃卡片** `.msg-menu`（2026-12-29 改版前为 `.sheet.sheet-dock` 底部面板；现行规格见 [ui-style-guide.md](ui-style-guide.md) §6.7 与修订 60）：宽 `min(184px, vw − 24px)`（`width: max-content`，上限 `vw − 24px`）、22px 圆角、`--menu-glass-bg` / `--menu-glass-border` + `blur(28px) saturate(1.8)`，无标题、Close 与时间头；在气泡上方 `gap 4px` 居中优先，顶部空间不足则落到气泡下方，仍放不下夹紧在 12px 视口边距内并内部滚动（缺锚点居中），透明全屏层点击任意处关闭。延迟解密信封态不渲染 `.msg` 气泡，不响应长按/右键/Context Menu，揭示后恢复本菜单（2026-12-26）。
- **菜单项与顺序**（2026-12-31 长按菜单批次落码；2027-01-02 图片复制同步）：`Reply / 回复`（仅已落库消息，`Expired` 禁用）→ `Copy / 复制`（已落库文字、图片 caption、语音 caption 与 outbox 文本/caption；空文本或纯图/无 caption 媒体 `disabled`）→ **`Copy image / 复制图片`**（仅图片消息：纯图、带 caption 图片、入站/出站已落库图片与 outbox 图片；位于 Copy 之后、Info 之前）→ `Info / 信息`（仅已落库消息）→ `Copy address / 复制地址`（仅入站已落库消息）。无 Report、无删除、无二级菜单。项数：入站图片 5、出站图片 4、outbox 图片 2；入站文本/语音 4、出站文本/语音 3、outbox 文本/语音 1。
- 行规格：每行 20px 图标 + 16px/500 标签，整行 `min-height: 48px`、`padding: 0 16px`、`gap: 10px`；第 2 行起 `::before` 1px 分隔线；禁用项 `disabled` + `aria-disabled="true"` + `opacity: 0.4`，仍占行位、不可聚焦、不触发。打开菜单初始焦点落在首个可用项；↑/↓ 循环、Home/End、Esc 关闭、Tab 陷阱；关闭后焦点回原气泡（`preventScroll`）；长按 450ms、移动 >10px 取消、`pressSuppressed` 400ms 防误触。
- **Copy image 就绪与复制**：仅 `attachments[0].kind === "image"`（outbox `kind === "image"`）显示；仅当气泡当前显示的图片已就绪可点——已落库 `viewWithLocalCopy(downloads[previewId], seed)?.phase === "ready"`（`previewId = previewMediaId ?? mediaId`，`seed` 受 `staleSeeds` 约束），outbox `path = previewPath ?? source?.path` 与 `mime = previewPath ? "image/jpeg" : source?.mime` 同时非空；未下载/下载中/失败/媒体已清除或过期不可用禁用。点击经 UI 适配器 `writeImageToClipboard(path, mime)`（位置参数）→ 壳侧 `clipboard_write_image({ path, mime })`（对象参数）写入系统剪贴板（复制气泡显示的同一份就绪文件，不额外下载、不升级原图）；`path` 取自就绪状态 `ready.path`（`MediaDownloadState.ready` 与 `LocalMediaSeed` 需增加 `path`，`viewWithLocalCopy` 透传；outbox 取 `path = previewPath ?? source?.path`，MIME `previewPath ? "image/jpeg" : source?.mime`，二者同时非空），壳侧仅接受 `received/**`、`drafts/**` 白名单；iOS `UIPasteboard` `localOnly: true`；Android `ClipData.newUri` + 既有 FileProvider + 独立 clipboard staging（不进相册/MediaStore、不依赖 `received/`，随锁屏/退出/擦除清理）；在途忽略重复点按、无 spinner。带 caption 图片：Copy 仍复制 caption 文字，Copy image 复制图片本身；纯图 Copy 仍禁用。信封未揭示无菜单、不下载、不 reveal；不记录图片内容/路径/媒体 id/消息 id/地址到日志；失败关闭。
- 复制成功：关闭菜单并显示 `report.messageCopied` toast（`Message copied.` /「消息已复制。」）、`report.imageCopied` toast（`Image copied.` /「图片已复制。」）或 `profile.addressCopied`（`Address copied.` /「地址已复制。」）。失败：菜单保持打开，就地 `role="alert"` 显示 `report.copyFailed`（`Couldn’t copy this message.` /「复制这条消息失败。」）、`report.imageCopyFailed`（`Couldn’t copy this image.` /「复制图片失败。」）或 `profile.copyFailed`（`Couldn’t copy the address.` /「无法复制地址。」）；焦点留在触发项、可重试；不弹 toast、不写日志。

**ReportSheet 与回执**

- 面板 `.sheet-dock`，标题 `Report` + Close；目标行固定为 `昵称 · 短地址`（无昵称仅短地址；`reportPeerTargetLabel`），不显示完整地址；不再有消息引文或媒体摘要。
- 说明 `Keel can’t read your messages. A report targets this address; the category is recorded with it.` /「Keel 读不到你的消息。举报只针对这个地址，分类信息仅作记录。」（`report.lede`）。
- 分类 2×2 网格：`Spam` / `Harassment` / `Child sexual abuse material` / `Something else`（`report-category` ≥44）；选择分类即提交，不二次确认；分类下方 `Also block this person`（整行 `report-check`，`aria-pressed`）；提示 `Choosing a category submits immediately.` /「选择分类后立即提交。」（`report.categoryHint`）。不再有 `Attach this message as evidence` 勾选、明文/信封上传或 `messageSummary`。
- 提交中：`Sending report…`（`role="status"`），分类按钮、Also block 全部 `disabled`；Close 禁用，Escape/系统返回被锁定不关闭面板（RequestsScreen/ChatScreen 经 `onSubmittingChange` 阻止系统返回）。失败：就地 `.report-error` `role="alert"`（`--danger`），按错误码：`Network error. The report wasn’t sent.` / `That report couldn’t be sent.` / `The report didn’t go through.`，并附 `Choose a category to try again.`（`report.retryHint`），留在本面板可重选分类重试；不再有 `INVALID_INPUT` 消息→地址回退逻辑。
- 限流（`RATE_LIMITED`）：显示 `Too many reports. Wait before trying again.` /「举报次数过于频繁，请稍后再试。」（`report.errorRateLimited`）与 `You can try again in m:ss.` /「请在 m:ss 后重试。」（`report.rateLimitWait`，`m:ss` 倒计时每秒刷新）；倒计时期间分类、Also block 禁用且不附加 `Choose a category to try again.` 重试提示；倒计时结束清除限流状态并恢复可操作；无可用的 `retryAfterMs` 时不启动倒计时、不锁控件。
- 成功：同层替换为回执（不新开层）：标题 `Report received`；卡片两行 `dock-row` 使用 `report.receiptIdLabel`（Report ID）与 `report.receiptTimeLabel`（Received at）；说明 `Reports go to the relay’s automated checks and are handled without individual review. We don’t promise a personal outcome.` /「举报直接进入中继的自动检查并按规则处置，不设人工逐条查看；我们不承诺个别的处理结果。」（`report.receiptNote`）；若同时拉黑失败，回执不隐藏并显示 `role="status"`、`--danger` 的 `The report was submitted, but blocking failed.` /「举报已提交，但拉黑失败。」（`report.blockFailedNote`；仅陈述失败，不承诺本页重试，不指向会话菜单）；回执底部只有主按钮 `Done`（`report.receiptDone`，点击 `onClose`）；普通举报/请求页关闭回执回原页，Chat 内举报同时 Also block 成功或举报期间 peer 已拉黑时，关闭回执退出已隐藏的当前会话页（返回 Chats 列表或请求页）。
- 严格地址口径（P1-2）：ReportSheet 不展示完整地址；目标行固定 `reportPeerTargetLabel`（有昵称 `昵称 · 短地址`，无昵称短地址）。布局沿用阶段 2 已落码的 `.sheet.sheet-dock` + `.sheet-handle` + ghost `Close` + `aria-labelledby="report-sheet-title"`；目标行按 `report.targetLine` 展示，不展示完整地址；Also block 为整行 `report-check` 按钮（`aria-pressed`，≥44），分类 2×2 网格（≥44），submitting 禁用可改控件，错误 `.report-error` `--danger`，提交中/回执 `role="status"`，回执同层替换、卡片两行 `dock-row`、底部单主按钮 `report.receiptDone`，Also block 后显示 `.hint.report-hint` `report.categoryHint`。2026-12-25 举报简化后删除 `report.thisMessage`/`report.evidenceLabel`、证据勾选、消息引文/媒体摘要与 `INVALID_INPUT` 回退，保留 `report.report`（RequestsScreen 请求卡 Report 按钮复用）与 `report.targetLine`；`peerNickname` 仍为可选 prop，`RequestsScreen` 两处 Report 入口均传入。实现状态见 §13.4「2026-12-25 举报简化批次」。

**Contact 与备注**

> **2026-12-21 重设计定稿（用户已拍板方案 A，见 [contact-hifi-20261221.md](contact-hifi-20261221.md) / [contact-hifi-20261221.html](contact-hifi-20261221.html)）**：联系人页按定稿拆为三块——① 居中开放身份头部（头像 96 + 昵称 20/650，不放短地址，无昵称仍以短地址作名称回退；长昵称自然换行不截断）；② 独立地址卡（标签「地址」+ 右侧带复制图标的「复制地址」次按钮 + 完整地址等宽可折行可选中 + 条件渲染卡内内联 `role="status"` 反馈，约 2400ms 清空；复制写规范小写 `kl1…`；不提供二维码/分享）；③ 独立备注卡（显示/编辑、64 标量校验、保存失败回滚、成功 toast、焦点恢复、键盘避让均保持现状，说明保留在卡片外）。删除 `2897bc4` 遗留的孤立「地址」标签行；复制反馈统一为卡内内联，不再写浮动 toast；长地址/昵称允许 `overflow-wrap:anywhere` 与地址文本可选中；不使用原型整行 `dock-row` 按钮；保留整页结构。举报/屏蔽不入页，继续留在会话 `⋯` 菜单（备选 C 未采用）；地址是公开标识，本页不新增 `FLAG_SECURE`、备注仅本地存储；双端共享 UI 单实现。以下「改版前实现现状」保留作迁移对照，实现批完成后按本定稿替换。

- 入口：Conversation 菜单 `View contact`；原型为 `.sheet.sheet-dock` 面板（标题 `Contact` + Close），**裁定实现沿用现有替换聊天页的整页结构（页头返回 + `Contact` 标题），不改为底部 sheet**（2026-12-21 定稿继续沿用；按 Quiet Dock token / 触控 44 微调，底部规避安全区）。
- 改版前头部 `profile-contact-head`（待实现批按定稿替换）：大头像 + 昵称 + 短地址（无昵称仅短地址；不展示完整地址）；`Copy address` 行复制规范小写完整地址 `kl1…` 并 toast `Address copied.` /「地址已复制。」。定稿目标为居中开放身份头部 + 地址卡完整地址 + 内联 `role="status"` 反馈（见上引文与 §2.12）。
- 改版前实现现状（阶段 2 已落码并按 Vera 首轮评审返修，复核通过（2026-12-17）；待实现批按定稿替换）：`ContactPage.tsx` 不再渲染完整地址，改为昵称 + 短地址（无昵称仅短地址），复制用规范小写 `copyAddressText(address)`（不再用 `displayAddress`）；保留备注显示/编辑、64 标量校验、乐观更新失败回滚与焦点恢复，备注错误使用 `.report-error`（`--danger`）；`.contact-page` 底部按安全区让位，输入框保持可滚动可见。C 类 C-7：保存备注成功后显示 `profile.noteSaved`（`Note saved.` /「备注已保存。」）`ob-toast`（`role="status"` `aria-live="polite"`，约 2400ms 自动清空），不替换既有 `copyNotice` 内联提示，保存失败仍回滚并显示 `noteSaveError`（Vera 复核通过（2026-12-17））。
- 备注 Note：非编辑态显示 `Note` 行 + 当前备注（空显示 `No note` /「暂无备注」）+ `Edit`（≥44 热区）；编辑态 `Note` 标签 + 输入框（`maxLength=128` UTF-16 上限、`placeholder="Add a note"`、16px 输入字号）+ `Cancel` / `Save`；说明 `Up to 64 characters, only you can see it. Leave it empty to remove it.`（`profile.noteHint`）。
- 备注编辑态动作（2026-12-24 定稿已落码 `0571f2a`）：输入框下方动作行右对齐（`margin-top: 4px`、`gap: 10px`），**左 `Cancel`（`.secondary` 透明底 + 1px `--border-control`、13px/600）右 `Save`（`.primary` `--accent` 实心 + `--on-accent`、13px/700）**；两按钮 `width: auto; flex: none; min-width: 72px; min-height: 44px`（Android 48px）、圆角 11px、左右内边距 16/20px；非法草稿禁用 `Save`，保存中两按钮与输入框禁用且动作容器 `aria-busy="true"`，不显示 spinner、不改文案；Tab 顺序为输入框 → `Cancel` → `Save`。
- 校验与保存：trim 后 0 或 1–64 个 Unicode 标量（`note.ts` `NOTE_MAX_SCALARS = 64`、`validateNote`）；空删除备注；禁止控制符与不可见字符；非法时 `Save` 禁用并就地提示 `Use 64 characters or fewer.` / `Remove invisible characters.`（计数 `N/64`）；保存乐观更新，失败回滚并重开编辑提示 `Couldn’t save. Try again.`；成功关闭编辑并恢复焦点到 Edit；原型成功 toast `Note saved.`（实现当前无 toast，列未决）。备注仅存本地、不上传。
- 键盘：备注编辑时输入框须保持在键盘之上可见（安全区/键盘避让）。

**跨界面实现约定（P2，阶段 1/2 共用）**

- **弹层与焦点**：Quiet Dock 化二级弹层/菜单（`sheet-dock` / `dock-row` / `dock-option` / `rec-panel`）；阶段 1 已落码 Attach photo、Conversation、Message 等 `.sheet.sheet-dock` 面板（旧 `.report-menu` 已替换）；阶段 2 已落码 ReportSheet `.sheet.sheet-dock`（Contact 按裁定保留整页）；Disappearing messages C 类已由 `.sheet` + `.choice` 改为 Quiet Dock `.sheet.sheet-dock` / `.dock-row`（原型与实现 territory 同步落码，Vera 复核通过（2026-12-17）；2026-12-17 入口迁移后该面板由 `SettingsScreen.tsx` 承载，仍为 Quiet Dock 同款）。所有弹层接入 `useDialogFocus`（初始焦点、Tab 陷阱、Esc 关闭、关闭焦点回触发元素）+ `role="dialog"` + `aria-modal="true"` + `aria-labelledby`；菜单型面板接入 `useMenuKeyboard`（方向键 / Home / End；支持 `menuitem` / `menuitemradio` / `menuitemcheckbox`）；选中态用 `aria-checked`（Disappearing 选项以 `menuitemradio` + `aria-checked`）或 `aria-pressed`（证据、Also block、选图行、语音路由）；错误 `role="alert"`、回执/提交中/Toast `role="status"`。
- **触控热区 44 / 48**：紧凑控件补齐命中区——基础 `.primary` / `.secondary`（min-height 44，Android 48；含 `.empty-cta` 与 `.chats-error .secondary`）、`profile-row > .secondary`、`settings-address-head .secondary`、`profile-actions > button`、`.report-check` 整行（原 `.report-evidence` 已替换）、`.report-category`、`.new-messages`、`.load-earlier .secondary`、`.msg-retry`、`.ghost`、`.req-actions button`（44px，Android 48px）；会员页/Paywall 的 Terms/Privacy 链接 44；`.icon-btn` 视觉 32×32，默认 `::after inset:-7px` 命中 44×44，Android 平台类（`html.keel-platform-android`）下 `-9px` 命中 48×48；`.composer-plus` 视觉 38，默认 `::after inset:-4px` 命中 44，Android 平台类下 `-6px` 命中 48；`.composer-mic` 视觉 44×44，Android 平台类下 `::after inset:-2px` 命中 48×48；send 44。
- **安全区 / 键盘 / reduced motion**：`sheet-dock`、Attach / Choose / Preview sheet、`.viewer` / `.viewer-notice`、`.network-dialog`、`.scan-manual` 等只读 `var(--keel-safe-bottom, 0px)`；`composer`、Contact 备注页、Requests 子页 `.content.requests` 底部由外壳单点承担，不再各自叠加；原 `max(var(--keel-env-bottom), var(--keel-nav-safe-bottom, 0px))` 为历史口径；`rec-dot` 脉冲、spinner、`.skeleton`、`.refresh-strip .dot`、sheet 过渡在 `prefers-reduced-motion: reduce` 下关闭或即时完成；`.viewer-notice` 底部补安全区。
- **状态与入口保留清单**：pending / expired / blocked / notDelivered notice；媒体权限拒绝（mic / camera / photos）与**会员门槛说明弹窗**（iOS FREE 说明 +「查看会员方案」/「暂不」；Android/桌面同文案 + 平台说明 +「关闭」；CHECKING/PROCESSING/PLUS 只读）；loading / error / empty / load-earlier / new-messages；media-draft；attach / camera 权限流程；heldVoice 非会员语音草稿（可播放/发送/删除）；outbox 队列与加密/上传/下载/解密/写入阶段标签；IncomingImage / IncomingVoice 失败重试与不可用；voice-route 听筒/扬声器/耳机/静音提示；blockConfirm / blockError；ReportSheet submitting / error / receipt / blockFailed。重构不得丢失这些状态或入口。
- **Members-only 行为（2026-12-21 方案 A 已确认，取代旧 C-8 口径；2026-12-25 视觉口径更新）**：保持「入口可见、Brass 会员点、不进入选择器/录音」；`+` 保持**实线边**、不降低不透明度（图标 24px），麦克风仅降不透明度（0.55）、无虚线轮廓/边框（图标 22px）；点击统一打开说明型 `MembershipPaywall` 弹窗——iOS FREE「需要 Plus 会员」+ 新正文 +「查看会员方案」（关闭弹窗 → 设置 Tab 会员页）/「暂不」；Android/桌面 FREE 同标题/正文 + `androidNote`/`desktopNote` + 单一「关闭」，无购买 CTA/恢复/价格/跳会员页；服务端 `membership_required` 同样走该弹窗。弹窗不加载商品、不调用购买/恢复、不显示条款/隐私；旧 `chat.membersOnlyTitle/Body` 与 inline notice 退役，`chat.membersOnlyShort` 保留。详见 §6.3 与 [membership-paywall-review-20261221.md](membership-paywall-review-20261221.md)。

---

### 2.16 浅色主题与外观切换（2026-12-18 拍板，阶段 A + B1a + B1b + B2a + B2b + C4 已实现，外观入口已开启）

> 方案全文见 `docs/design/light-theme-proposal-20261218.md`（Vera 评审 PASS）。首期只做简体中文 + English 的浅色主题；繁体中文/其它语言、RTL 放二期。

- **默认策略（用户 2026-12-18 拍板）**：默认**跟随系统**（`System`）；设置 → 通用 → 外观（Appearance）提供三态单选：跟随系统 / 浅色 / 深色（`System / Light / Dark`），选择即时生效并持久化到设备本地 `localStorage` 键 `keel.theme.v1`；不写账号、不上服务端、不跨设备同步。登出/删除账号/清理缓存按阶段 A 口径回退 `System`（D39 清理 WebKit 数据会清 localStorage）。
- **生效方式**：`theme.ts` 解析偏好（`system` 时读 `matchMedia("(prefers-color-scheme: light)")` 并监听 change；手动 `light`/`dark` 忽略系统变化），把有效主题写到 `<html data-theme="light|dark">`；CSS `:root` 深色默认 + `:root[data-theme="light"]` 浅色覆盖 + `color-scheme: light`；另设门控媒体兜底 `@media (prefers-color-scheme: light) { :root[data-appearance="on"]:not([data-theme]) { … } }`：外观入口开启（`APPEARANCE_SETTING_ENABLED = true`、启动走 `initTheme()`）时由 `initTheme()` 写入根元素 `data-appearance="on"`。首帧策略（C4）：原生启动窗口/启动屏（Android DayNight 主题、iOS `LaunchBackground`）跟随系统——系统浅色首帧浅色、系统深色首帧深色；手动偏好与系统相反时冷启动短暂跟随系统，WebView 首帧后由启动 HTML 经典引导脚本与 `initTheme()` 切到已存手动偏好（三处启动 HTML 引导脚本在样式表绘制前读 `keel.theme.v1` 与 `prefers-color-scheme: light`，写 `data-appearance="on"` 与 `data-theme`；`packages/ui/index.html`、`client/android/index.html`、`client/ios/index.html` 同步）。兜底块不含 `color-scheme`，其余 token 含 `--line/--line-strong/--danger` 与浅色覆盖逐项一致。运行时开关 `packages/ui/src/settingsSections.ts`、三处 HTML 开关与 Android `values/bools.xml` 的 `keel_appearance_enabled` 同批为 `true`（`themeBootstrap.test.ts` 跨壳静态断言）；关闭分支（`forceDarkAppearance()` 清除 `data-appearance` 并钉 `data-theme="dark"`，不读存储/媒体查询）仅保留为防御与单测注入路径，不再是默认。首启、锁屏、登录前、导出等共用同一 `data-theme`。
- **token 分层**：`styles.css` 现有深色 token 取值不变；新增语义 token（`--bg/--surface/--surface-2/--text/--text-muted/--text-faint/--line/--line-strong/--border-control/--control-border/--accent/--accent-ink/--on-accent/--accent-dim/--accent-border/--accent-border-strong/--focus-ring/--warn/--warn-ink/--warn-dim/--warning/--warning-ink/--warning-dim/--warning-dim-armed/--warning-border/--danger/--danger-ink/--danger-soft/--danger-bg/--danger-bg-armed/--danger-bg-soft/--danger-border/--danger-border-strong/--track-bg/--scrim/--scrim-dialog/--scrim-strong/--sheet-bg/--dialog-bg/--input-bg/--notice-bg/--doc-text/--text-body/--shadow` 等）及浅色值。浅色主色：bg `#FFFFFF`（2026-12-23 由 `#F4F8F7` 调整为纯白，`--bar-bg` 同步 `#FFFFFF`）、surface `#FFFFFF`、text `#0B1220`、muted `#52616B`、faint `#5F6E78`、accent 填充 `#5EEAD4`、accent-ink `#0B6E66`、on-accent `#0B1220`、warn-ink `#8A5A0B`、danger `#B42318`、border-control `#7A8791`、focus-ring `#0B6E66`；对比度按 WCAG AA（文字 ≥4.5:1、UI ≥3:1，`contrast.test.ts` 断言）。`#5EEAD4`/`#E8B86D` 在浅色只作填充不作文字/描边。B1a 另新增核心页迁移所需的精确深色等价 token：`--control-border`（深色 `var(--line)`、浅色 `var(--border-control)`，兼顾输入/控件浅色 3:1 边界与深色零回归）、`--accent-border`/`--accent-border-strong`（气泡/录音/待处理边）、`--danger-bg-soft`/`--danger-border-strong`（录音取消态）、`--track-bg`（录音轨）、`--scrim-dialog`（对话框遮罩，深色 0.76 / 浅色 0.32）；B1b 另新增 `--danger-border-soft`（深色 `rgba(244,163,163,0.45)` / 浅色 `rgba(180,35,24,0.35)`，`.storage-clear` 软危险边框，按软边处理；红字 `--danger-soft` 满足 AA）、`--input-bg-strong`（深色 `rgba(233,244,242,0.095)` / 浅色 `#FFFFFF`，`.profile-input` 输入底）与 `--text-body`（深色 `rgba(233,244,242,0.84)` / 浅色 `#1F2A33`，`.membership-lede` 浅底正文）；`.lock-block` 浅色 `--scrim-strong` 55% 保留并说明为弱焦点遮罩；B2a 固定面收口：固定 token 仅定义在深色 `:root`，浅色与媒体兜底块不覆盖；在既有 `--qr-*`/`--viewer-*`/`--scan-*` 基础上新增 `--viewer-muted`/`--viewer-surface`/`--viewer-surface-hover`/`--viewer-border`/`--viewer-border-hover`/`--viewer-border-strong`/`--viewer-accent` 与 `--scan-fg-subtle`/`--scan-border-hover`/`--scan-surface-hover`，均为原深色值逐字等价。B2b 原型同步：`prototype/index.html` 深色 token 取值逐字不变，新增与 `styles.css` 同口径语义 token 及 `:root[data-theme="light"]` 浅色覆盖（`--bg #F4F8F7`、`--surface #FFFFFF`、`--surface-2 #E9F1EF`、`--text #0B1220`、`--text-muted #52616B`、`--text-faint #5F6E78`、`--line/--line-strong/--danger`、`--accent-ink #0B6E66`、`--warn-ink #8A5A0B`、`--danger #B42318`、`--border-control #7A8791`、`--focus-ring #0B6E66` 等；`--accent`/`--on-accent` 两主题同值），移除全部 legacy `--navy/--ice/--signal/--brass/--muted/--muted-2/--card/--card-2/--signal-dim/--brass-dim` 引用（CSS 与内联样式均清零），并补原型专用语义 token `--placeholder/--scrim-sidebar/--stage-glow/--device-shadow`；固定面 token 仅定义在深色 `:root`（含 `--qr-*`/`--viewer-*`/`--viewer-mask`/`--viewer-accent-dim`/`--scan-*`/`--shield-*`），浅色块不覆盖。旧 `--line/--line-strong/--danger` 的浅色覆盖为 `rgba(11,18,32,0.12)` / `rgba(11,18,32,0.24)` / `#B42318`。
- **固定深色面**：扫码叠层、全屏媒体查看器、地址二维码（固定深海军蓝模块 + 冰色静区）不随主题翻转；B2a 已将 `.viewer-*`/`.scan-*`/`.qr-frame` 全部切到固定 token（仅定义在深色 `:root`，浅色与媒体兜底块不覆盖）：`.qr-frame` bg `--qr-bg`、`AddressQr.tsx` `fill="var(--qr-fg)"`；viewer 使用 `--viewer-bg/--viewer-notice-bg/--viewer-fg/--viewer-muted/--viewer-surface/--viewer-surface-hover/--viewer-border/--viewer-border-hover/--viewer-border-strong/--viewer-accent`；scanner 使用 `--scan-fg/--scan-fg-muted/--scan-fg-subtle/--scan-border/--scan-border-hover/--scan-surface-hover/--scan-mask/--scan-card-bg/--scan-notice-bg/--scan-gradient/--scan-gradient-clear/--scan-corner-glow/--scan-accent/--scan-on-accent`；固定面 legacy 引用 0、硬编码色 0。`.qr-address` 是对话框内的地址文字而非二维码图形，不设独立颜色规则，按 `.dialog p` 级联使用 `--text-muted`（浅色白底 6.40:1 满足 AA；B1b 删除原被 `.dialog p` 遮蔽的 `color: var(--ice)` 声明，深色实际取值不变）。其余页面（含锁屏、首启、登录前、会员、导出）跟随主题。B2b 原型固定面：`prototype/index.html` 的 `.qr`/`.qr i.on` 使用 `--qr-bg`/`--qr-fg`，`.image-full` 与 `.viewer-*` 及 `.image-full .appbar/.badge/.icon-btn/.secondary/.hint/.photo-thumb/.media-overlay/.demo-photo` 使用 `--viewer-*` 固定 token，`.ear-shield` 使用 `--shield-bg/--shield-fg`，浅色下均不翻转；原型无扫码界面，`--scan-*` 固定 token 为同步保留。原型定稿 `shasum -a 256`：`2cafc29de7f80074c21b82045dd3929388d2b93f8f0b6e3871af54d827f43a5a`。`prototype/index.html` 支持 `?theme=light` / `?theme=dark`（亦接受 `#theme=`）与侧栏 Prototype controls 的 `Theme:` 切换控件，默认 dark、不跟随系统浅色自动切换；`document.documentElement.dataset.theme` 同步；新增 `packages/ui/test/prototypeTheme.test.ts` 静态门禁（7 项：深/浅 token、固定 token 不覆盖、固定面选择器无主题变量/硬编码、legacy/硬编码清零、主题脚本与切换控件）。
- **阶段 A + B1a + B1b + B2a + B2b + C4 状态**：语义 token + `theme.ts` + 首帧门控 + 外观子页 + i18n + 单测已落码；入口已开启（`APPEARANCE_SETTING_ENABLED = true`，`KeelApp` 启动走 `initTheme()`，`buildSettingsSections()` 默认在 General 首行展示 Appearance）；关闭分支仅防御/单测注入。三处 HTML 首帧开关（`packages/ui/index.html`、`client/android/index.html`、`client/ios/index.html`）与 `client/android/.../values/bools.xml` 的 `keel_appearance_enabled` 同步为 `true`；Android 壳（DayNight 启动主题、`values/values-night`、`KeelSystemBars`/`MainActivity` 系统栏同步）与 iOS 壳（`UIUserInterfaceStyle: Automatic`、`LaunchBackground.colorset` Any `#FFFFFF` / Dark `#0B1220`、`tauri.conf.json` 移除固定 `backgroundColor`、系统栏桥接）静态项同批收口。B1a 已迁移核心页规则到语义 token：全局 base/按钮/输入/焦点、`.network-notice`/`.connection-banner`、共享 `.chats-head`/`.header-cta`/`.icon-btn`/`.sheet-wrap`/`.sheet`/`.dialog-wrap`/`.dialog`/`.ob-toast`/`.lock-error`/`.link` 等、Chats 会话列表/徽标/空错态、Chat 气泡/composer/录音/媒体草稿/语音气泡/Quiet Dock/附件与消息菜单/报告面板/Block 确认、Requests、New Chat、AppTabs/tabbar。B1b 已完成除固定面外全部剩余页面与硬编码色收敛：设置各页（root/account/profile/avatar/storage/permissions/membership/security/lock & password/blocked/terms/privacy/community/support/report/about/appearance，含 `.settings-head`、卡片/行/开关/输入/错误/危险软色）、首启（条款/创建/导入/助记词/密码/Done）、锁屏/登录前、会员页/付费墙与会员卡（`membership.css`：`.membership-*`/`.plan-*`，brass→`--warn-ink`/`--warn-dim`、muted→`--text-muted`、ice→`--text`、signal→`--accent-ink`、lede→`--text-body`，含 `.plan-card.selected` 浅色选中层级）、对话框/抽屉/导出、资料与头像选择器（`.avatar-tab`/`.profile-input` 等浅底白字问题已收口）、Blocked accounts、`.storage-clear`/`.lock-block`/`.demo-notice`/`.export-screen`（含 `.export-screen.revealed` 整体迁到 `--bg`/`--danger-*`/`--scrim-dialog` 等，暗底暗字冲突已收口）；文档/提示此前已迁移。B2a 已完成固定面收口：`.qr-frame`/`.viewer-*`/`.scan-*` 全部切到固定 token（含新增 10 个固定 token，仅深色 `:root` 定义），`AddressQr.tsx` `fill="var(--qr-fg)"`，固定面 legacy 引用 0、硬编码色 0；B2b 已完成原型 `prototype/index.html` 深色等价迁移、浅色 token/固定面 token 同步与主题切换（`?theme=light|dark`、侧栏 `Theme:` 控件；默认 dark；定稿 sha256 `2cafc29d…`），`packages/ui/test/prototypeTheme.test.ts` 7 项通过；C0/C3 已落码：可选契约 `PlatformAdapter.setSystemBars?` 与共享 UI `SystemBarsProvider`/`systemBars` 控制器按有效主题与表面优先级同步系统栏（viewer/scan 固定深色、lock 跟随主题、缺失/异常静默，`systemBars.test.ts` 覆盖）；iOS/Android 壳侧状态栏/导航栏随有效主题及扫码/查看器切换；原型双主题截图已人工核对（8 张临时截图，未随库提交；viewer 未单独截图，由静态测试覆盖）；实现/真机双主题截图留阶段 C 验收待补；`packages/ui/src` 内硬编码色仅白名单 `devMediaAdapter.ts` 5 处（开发态示例 SVG），其余源码/CSS 0（不含 `prototype/index.html` 与原生壳）。计数口径（最终 CSS：`styles.css` + `membership.css`）：leaf rule，排除 `:root` 定义块，每处 `var()` 计一处，固定面=选择器含 `.viewer`/`.scan-`/`.qr-frame`。固定面 legacy 引用 0 条规则/0 处、硬编码色 0 条规则/0 处；非固定面不含 `--line/--line-strong/--danger` 的 legacy 引用 0 条规则/0 处；含 `--line/--line-strong/--danger` 仅 57 条非固定规则/57 处仅使用这三个已浅色覆盖 token（分隔线/边框/危险字，其中 `membership.css` 6 条规则/6 处），合计 57 条规则/57 处；非固定硬编码色 0 条规则/0 处（此前 5 条规则/6 处已收敛）。外观入口已在 C4 开启；实现/真机双主题截图留阶段 C 验收待补。
- **文案**：`settings.appearance.title/system/light/dark` = Appearance/System/Light/Dark、外观/跟随系统/浅色/深色。

---

### 2.17 D31 推送提示与通知设置（2026-12-18 落码；2026-12-20 权限中心 IA 收敛：通知入口并入 App permissions，设置根页不再有独立 Notifications 页）

> 契约依据 `docs/contract/push-v1-draft.md` §1.6 / §1.7。**2026-12-20 用户口径 + 总架构师平台事实**：设置根页不再另设 Notifications / 通知独立入口；App permissions 是唯一权限中心入口，只展示与系统一致的系统权限行与平台事实只读行，不设应用级通知开关或分区。D31 强/弱提示仅在 core 同时提供 `pushStatus()` 与 `pushSetEnabled(enabled)` 时启用；任一缺失按能力缺失处理，不弹强/弱提示、不伪造开关、不调用 `platform.requestNotificationPermission()`（例外：统一检查 `notify` 与 App permissions 通知行在推送能力缺失时按 §6.4 于本机未询问且可请求时回退 `platform.requestPermission("notifications")`；强/弱提示仍不弹）；**通知权限申请必须经现有 D31 门控（`push_set_enabled` / `pushPrompt.setEnabled(true)`），不得绕过门控直调系统弹窗**；未允许且不可请求时整行跳系统通知设置页并返回重检。iOS/Android 壳接线后自动启用。
> **2026-12-23 统一检查口径覆盖**：新建/导入身份后首次进入可交互 Chats 的统一检查 `notify` 在通知权限未询问且可请求时**直接自动触发系统通知权限框**（经 D31 门控），不先展示应用内强推荐层；强推荐层（下述）仅保留为无 `pending` 引导标记时的运行期/兜底提示（已有身份/升级用户等），统一检查 `notify` 已写 `keel.pushPrompt.v1` 后聊天列表不立即补弹强/弱提示；弱提示、Open Settings 与冷却/忽略规则不变。详见 [`permission-redesign-20261222.md`](permission-redesign-20261222.md) §2.3/§5.2 与契约 §1.6。

- **频控本地状态**：`packages/ui/src/pushPrompt.ts`，localStorage 键 `keel.pushPrompt.v1`，仅存非敏感频控字段：`strongShown`、`ignores`（累计忽略次数）、`cooldownUntil`（毫秒时间戳）、可选 `lastPromptAt`。读取/解析/写入异常或记录损坏一律**失败关闭**（返回安全默认、不弹强/弱提示）。`resetPushPromptState()` 仅在 `coreInit` / `vaultStatus` 明确为 `uninitialized` 时调用；锁屏/登出不重置。
- **强推荐（每安装最多 1 次）**：条件为 `push.enabled === true`、`push.permission === "undetermined"`、`!strongShown`，且 vault 已解锁、App active、网络门开、已离开 onboarding/条款/创建导入/锁屏/登录/支付/发送关键流程、位于 Chats 主 tab 根界面且无阻塞弹层/扫码/网络弹框（显式判断 `!networkPermissionView.dialogOpen`；条款状态须已读出且不显示条款门 `termsRecord !== null && !termsGateVisible(termsRecord)`，未读出时也顺延）。若强弹层已展示而随后锁屏/网络阻塞弹框/条款门出现，则无忽略关闭并顺延。主界面就绪还要求 ChatsScreen 已离开冷启动 `session` / `loading` / `error` / `ended`，仅 `surfaceActive && (phase === "ready" || phase === "empty")` 才向 AppTabs 报告 ready（卸载/非 active/加载/错误态一律 false），避免骨架屏或自动登录期间弹强推荐。条件不满足只顺延、不提前消费；真正展示时即写 `strongShown=true`。
  - 底部弹层（复用 `.sheet.sheet-dock` 视觉与语义 token，App 自绘、不模仿系统弹窗，无倒计时/勾选/遮罩陷阱）：zh 标题「开启通知，第一时间知道有新消息」、正文「Keel 只提示你收到新消息，不会显示消息内容或发送者；你可以随时在设置里关闭通知」、主按钮「开启通知」、次按钮「暂不开启」；en 对应已确认文案（见 `i18n.ts`）。
  - 主按钮调用 D31 门控 `pushPrompt.setEnabled(true)` → core `push_set_enabled`（未询问时由门控路径发起系统通知权限请求，不绕过门控直调 `requestNotificationPermission`）；`ok` 或 `denied` 后关闭弹层并重检 PushState/系统权限，获准后按 core 既有流程同步 token/更新 PushState；失败在弹层内显示错误（`enableFailed`），可重试或关闭，不误计忽略。
  - 次按钮、点击遮罩、Android 返回键只关闭：不调用 core/平台、不改 enabled；写 `strongShown=true`、`ignores += 1`、`cooldownUntil=max(now+7d)`。
- **弱提示**：条件为 `push.enabled === true`、`strongShown === true`、permission 为 `undetermined` 或 `denied`，且 `ignores < 2`、`now >= cooldownUntil`、本前台会话尚未展示过弱提示；环境门要求 vault 已解锁、App active/页面可见、网络门实际打开且无网络阻塞弹框（`claimWeakPrompt` 集中判断 `unlockedNow && !networkFailed && !networkPermissionView.dialogOpen && appActiveState && pageVisible`），锁屏、后台、门关或弹框期间不出弱提示。ChatScreen 在首次成功发送（outbox accepted）或收到新消息后、App permissions 页进入/恢复前台后显示非阻塞 inline 说明条（不阻断输入/滚动、不替代 composer）；二者共用同一忽略次数、冷却和会话额度。展示即占本会话额度（运行时标记，不持久化）并**立即启动冷却**：`recordWeakPromptShown` 写 `cooldownUntil=max(now+cooldown)`（7 天），**不增加 ignores**，因此未点忽略直接切走/退后台不会无限重现；关闭/忽略时 `ignores += 1`、`cooldownUntil=max(now+7d)`；点弱提示的「Open Settings / 前往设置」视为已处理：`cooldownUntil=max(now+7d)`、**不增加 ignores**（设置页常驻 Open Settings 不算弱提示，不启动冷却）；累计 2 次忽略后永久停止弱提示（仅留 Settings → App permissions 常驻入口）。每次 background→active（或 visibility hidden→visible）调用 `beginForegroundSession()` 重置会话额度并刷新 push 状态。
  - undetermined：短说明 + 主按钮「开启通知 / Turn on notifications」走 D31 门控 `pushPrompt.setEnabled(true)`（未询问时由门控路径发起系统权限请求，不绕过 D31），失败显示 `weakEnableFailed`；次按钮忽略关闭；不调 `pushSetEnabled` 模拟系统授权。
  - denied：iOS 主按钮「前往设置 / Open Settings」（打开系统通知设置页、不重复弹系统权限框、不绕过 D31 重试授权）；Android 冷却结束后主按钮「重试 / Try again」走 D31 门控、次按钮「前往设置 / Open Settings」，冷却期内只给「前往设置」。点击弱提示中的 Open Settings / 前往设置一律 acknowledge（7 天冷却、不增加 ignores）后打开系统设置。忽略入口文案清晰。
- **App permissions → Notifications 系统权限行（2026-12-20 收敛）**：Settings 根页不再有 Notifications 独立入口/页面；进入 App permissions 页只读系统状态，不触发系统框。
  - **App permissions → Notifications 系统权限行（2026-12-20 极简列表）**：Settings 根页不再有 Notifications 独立入口/页面；App permissions 页只有一张卡片普通权限列表：每行图标 + 权限名 + 右侧简短状态文字，可操作行带 chevron；无 legend/footnote/分组标题/胶囊/自造标签/副文案；2026-12-22 最终定稿：无相册行；新消息通知之后新增无状态「网络 / Network」纯跳转行；所有权限行统一二态「已开启/未开启」（含 Face ID 二态+管理）。Notifications 与录音/麦克风、相机、Face ID 同卡（Android 不渲染 Face ID）；状态以系统真实权限为准（`getPermission("notifications")` 与 `pushStatus.permission` 同一来源，不维护第二套状态）；行内不放 switch；Allowed 只读；notAsked 且 `canRequest=true` 且 core 提供推送能力时，点击整行经 D31 门控 `pushPrompt.setEnabled(true)` / `push_set_enabled` 申请（未询问时由门控路径发起系统通知权限请求并同步 `push.enabled`，**不得直接调 `platform.requestPermission("notifications")` 或 `requestNotificationPermission()` 绕过门控**）；推送能力缺失时回退 `platform.requestPermission("notifications")`（未询问可请求）或打开系统通知设置页（其余未允许/不可请求）；denied / restricted / unknown 或 `canRequest=false` 时点击整行直接打开系统通知设置页 `platform.openAppSettings("notifications")`，返回前台自动重检。本节强/弱提示沿用其既有流程；App permissions 页内系统权限行以 §6.4 点击口径为准。
  - 状态重读成功后按新 PushState 重判弱条，不再适用（如已授权或开关状态已变）即清除；弱提示 Open Settings 打开失败时保留弱条并显示错误。不再有根页 Notifications 行值或 Notifications 独立页；不显示任何应用级通知开关或分区。
- **通知权限说明**：App permissions 页只展示系统权限行；不提供应用级通知开关或提示文案，不把系统权限描述成可由应用内开关改变。隐私政策继续披露推送默认开启、通用提醒不含消息内容或发送者。
- **i18n 与隐私政策**：en / zh-Hans 同步 `pushPrompt.*` 与权限中心 `permission.*` 文案（含强/弱提示、错误与忽略文案）；隐私政策段落由“当前未启用推送/不收集推送令牌”改为与默认开启一致：说明推送默认开启；允许通知后推送令牌与平台会发送到自有中继，仅用于通过 Apple Push Notification service（iOS）或 Google Firebase Cloud Messaging（Android）投递通用提醒；通知不含消息内容或发送者；可随时在系统设置关闭。Onboarding 数据使用说明同步该披露口径（令牌与平台发自有中继、仅用于经 APNs/FCM 投递通用提醒）。
- **推送唤醒（`push-wake`）**：`ChatsScreen` 继续订阅并负责列表刷新：列表尚未就绪（`session` / `loading` / `error`）时记 pending，到达 `ready` 或 `empty` 后补一次刷新（不重跑首屏 bootstrap）；`empty`（含仅有待接受请求）与 `ready` 同等处理，收到唤醒即刷新列表，不等 phase 变化；logout / ended / AUTH_FAILED / 卸载清 pending。`KeelApp` 也订阅 `push-wake`，仅在内存持有单槽 pending target（可选 `messageId`；不展示、不落盘、不日志）并在解锁+门禁通过+Chats 列表就绪后经 `message_peer_get` 消费：窗口内结算 `accepted`/`blocked` 立即打开会话；严格空 plain-object `{}`（非数组、无自有键，null 原型空对象计入；畸形/异常 fail-closed 立即回退）本地未命中在总 8s 查询窗口内退避重试（`[250,500,1000,1500,2000,2000]`ms；单次查询超时 `min(5s, 窗口剩余)`），`message-received` 内存比对 pending `messageId` 匹配时立即重试（不延长窗口、不占退避槽）；到达时 `now >= deadline` 或窗口到期后到达的任何结果（含 `accepted`/`blocked`/miss）回退 Chats 根并刷新；其余非法/失败/超时立即回退；TTL 10 分钟不变，无新 IPC/事件/版本（详见 `docs/contract/push-v1-draft.md` §1.3/§7#12）。强/弱提示 UI（pushPrompt）不订阅 `push-wake`。
- **样式**：强提示底部弹层、弱提示 inline、App permissions 页权限行新控件使用语义 token（`--sheet-bg`/`--scrim`/`--surface`/`--text`/`--text-muted`/`--accent`/`--on-accent`/`--danger-ink`/`--border-control` 等），不新增硬编码颜色，阶段 B1a/B1b 已迁移（见 §2.16）。

### 2.18 消息正文地址与链接（2026-12-25 设计草案）

范围仅两类：**Keel 完整地址**（`kl1…` 64 字符）与**显式 `http://` / `https://` 网页链接**。本期不做手机号、邮箱、邀请/深链、其他链地址/哈希、验证码/纯数字、日期时间；这些内容保持纯文本（仅保留消息长按菜单的 Copy）。不改内核/契约/壳/IPC/构建清单/站点文案。

- **统一渲染**：`ChatScreen` 收发双向的文字正文与媒体 caption 统一走 `<MessageText>`；消息气泡仍不可选，长按 450ms 仍只打开 CH-05 消息菜单，菜单后 `pressSuppressed` 抑制单击；行内 token 是 `<button type="button" role="link">`，不是 `<a href>`。普通文字与未通过校验的候选保持纯文本，不改变消息内容或排版。完整地址不截断、不省略，换行断行；行内链接使用 `--accent-ink` + 下划线（`text-decoration-thickness:1px; text-underline-offset:2px`，沿用高保真），不只靠颜色区分（下划线 + role）。
- **地址识别与校验**：tokenizer 仅识别完整候选（词边界、bech32 字符集、长度预筛），不匹配截断地址、省略号、`keel://` 或 URL 中间片段；**结束边界**：候选后若紧跟 `[A-Za-z0-9_./:@?&=+~%\\-]`（含另一个 `.`）均拒绝，单个 `.` 仅当其后为文本结束、空白或普通句末分隔标点（如 `,` `。` `)` `）` 等非标识符延续字符）才允许（`A./path`、`A._`、`A..`、`A.@` 整段纯文本；`A.` 文末、`A. Ok`、`A.,`、`A.。` 候选 + 标点留文本；A = 64 位地址）；候选经 `core.addressValidate` 异步校验 `canonical`，仅 `valid:true` 且 canonical 非空有效时成为 token；校验失败、缺命令、超时、异常一律 fail-closed 保持纯文本（UI 不自行实现校验公式）。缓存只在内存、按原始候选去重；验证期间候选保持纯文本，验证通过后原位变为链接，不挪动布局或自动滚动。
- **链接识别与校验**：只识别显式 `http://` / `https://`；不识别裸域名与 `www.`。候选在第一个空白/控制字符或结束处终止；`<` `>` 反引号与 CJK/全角标点/全角引号作为正文安全分隔符中止候选；ASCII `'`/`"` 不作中间终止符，仅作尾部标点剔除，内部 `'`/`"` 保留并归一化进 URL（`https://example.com/search?q=don't` 完整识别；`https://example.com/a，b` 在 `，` 处结束，`，b` 留文本）。用 `new URL()` 解析并只接受 `http:`/`https:`；拒绝空白、控制字符、反斜杠、无 host、带 userinfo 的 URL；剔除尾部标点与未配对括号（成对括号内的内容保留）；非 http(s) 一律纯文本。面板展示解析后的 `host`（含非默认端口；IDN 用 punycode）与完整 `href`；不记录 URL 到日志/埋点，不预取、不渲染远程内容。
- **单击 → 确认面板**：单击行内 token 先弹底部确认面板，不直接跳转或发送；复用既有 `.sheet.sheet-dock` / `useDialogFocus`（遮罩不关闭、默认初始焦点 `Cancel`、Tab 陷阱、Esc/系统返回关闭、关闭后焦点回触发 token）。面板内完整值使用 `.message-link-value`（等宽、可换行、可手工选择与系统 contextmenu）。地址面板：标题 `Keel address`，完整地址原文（`displayAddress(canonical)` 大写展示）；他人地址给主操作 `Send message` + 次操作 `Copy address` + `Cancel`；本人地址只给 `Copy address` + `Cancel` 并显示 `This is your address.`（本人判定失败时 fail-safe 只给 Copy；复制写 canonical 小写 `kl1…`，成功关闭面板并显示 `profile.addressCopied` Toast（`role="status"`），失败保持面板打开并就地显示 `profile.copyFailed`（`Couldn’t copy the address.` /「无法复制地址。」，`role="alert"`））。链接面板：标题 `Open link?`，分别标注 `Host` 与 `URL`，主操作 `Open` + 次操作 `Copy link` + `Cancel`（Copy 写解析后的 `href`；成功关闭并显示 `messageLink.linkCopied`（`Link copied.` /「链接已复制。」）Toast，失败保持面板并就地显示 `messageLink.copyLinkFailed`（`role="alert"`）；Open 失败保持面板并显示 `messageLink.openFailed`（`role="alert"`）并保留 Copy 兜底）。
- **Send message 行为**：已存在会话或当前会话 → 关闭面板并经 `AppTabs.openConversationByAddress(address, relation?)`（内部 `openChat(address, { relation })`）直接打开该会话；本地只读数据源为 `core.conversationList()`（真实内核只返回可见会话，已过滤 `local_blocks` / `hidden_at` / 入站 pending；含 folded/出站/history）+ `core.blockList({localOnly:true})`（本地拉黑，不联网；命中则经 `openChat` 打开既有会话，由 ChatScreen 既有 `blockedNotice` 处理，面板不显示 blocked 文案）；未知地址（`conversationList()` 未见，含 `hidden_at` 本地隐藏会话与入站 pending）→ 关闭面板，进入 New chat 并预填完整规范地址，停留在 Step 1（用户自行 `Continue` 做 `directoryLookup` 校验，再写首条消息并 `Send request`；不自动加联系人、不自动 lookup、不自动发送）；入站 pending 仅存于联网命令 `requestList()`（本轮不调用），`hidden_at` 本地隐藏会话无本地只读列表接口（无内核/契约变更），二者按未知地址走 New chat 预填并列为已知遗留/后续项；被拉黑地址在 New chat Step 2 沿用既有 `newChat.blocked` / `newChat.blockedOwn` 文案与就地错误行为，不新增 blocked 文案。面板内不显示对方昵称/头像，不发起额外查询；`ChatScreen` 由 `AppTabs` 注入 `ownAddress`、`onOpenConversationByAddress`、`onNewChatWithAddress`。
- **Open 行为**：只调用已有 `core.openExternal(url)`；不新增 `<a href>`、`window.open` 或直接 WebView 导航；不自动复制、不自动重试；失败时面板保留打开并提供 Copy 兜底。
- **New chat 预填路由**：`backRouter` 的 `TabPage` `new` 变体含 `prefillAddress?: string` 与一次性 `prefillToken?: number`；`openNewChatPage(state)` 无参行为不变，`openNewChatPage(state, prefillAddress)`（字符串或 `{ prefillAddress }`）生成新 page 并替换已有 new 页草稿（新 token）；若已是 new 页且无 prefill 则保持原 draft；`consumeNewChatPrefill(state)` 清除 token、保留 `prefillAddress`。`AppTabs.openNewChatWithAddress(prefillAddress)` 调 `openNewChatPage(current, { prefillAddress })`，`consumePrefillToken()` 调 `consumeNewChatPrefill(current)`，并将 `prefillAddress`/`prefillToken`/`onPrefillConsumed` 传给 `NewChatScreen`；`NewChatScreen` 仅在 token 存在且值通过 lowercase + `isAddressCandidate` 时以 `displayAddress(value)` 大写写入初始地址，effect 按 `lastPrefillTokenRef` 一次性消费（写 address、清 text/error/busy/resolved、回 Step 1、调 `onPrefillConsumed`），不自动聚焦/不弹键盘、不清 focus、不调用 `goNext`/`directoryLookup`/`messageSend`；非法 prefill 清空按普通 New chat 处理；不自动 lookup 或发送，返回回 Chats 列表；从其他入口正常进入 New chat 时不带预填。草稿与 `Cancel` 清理规则沿用 §4.2。
- **文案与验收**：新增 `Strings.messageLink` 11 个键见 [message-links-copy-20261225.md](message-links-copy-20261225.md)（en / zh-Hans 同表）；复用既有 `close`、`report.cancel`、`profile.copyAddress`/`addressCopied`/`copyFailed`、长按 `report.copy`/`copyFailed`/`messageCopied`，不新增 blocked 或站点文案。130% 文案膨胀以完整地址/URL 可换行不截断、按钮位置与顺序不位移为准；行内触控热区以命中扩张 + 确认面板兜底（行内文字可折行，不保证严格 44×44；面板按钮满足 iOS ≥44pt / Android ≥48dp），真机校准列为后续验证项。

---

### 2.19 自动解密消息与延迟解密信封（2026-12-26 设计定稿，契约 v16）

> 冻结设计与高保真以 [delayed-decrypt-review-20261225.md](delayed-decrypt-review-20261225.md) / [delayed-decrypt-hifi-20261225.html](delayed-decrypt-hifi-20261225.html) 为准（sha256 `558dd0674f9f56ffd2a81c97e109e31c13acb2d7ce846e1e6e50e652c9a99668`）。本节覆盖旧“自动解密始终开启、无开关、无关闭态占位”口径；此前其余条款（消息菜单仅 Copy、消息内地址/链接、举报简化、请求卡基本结构）继续有效。

**设置入口与开关（Settings → Security）**

- Security 组固定 4 行顺序：**Lock & password → Auto-decrypt messages → Disappearing messages → Blocked accounts**。`Auto-decrypt messages` 为组内第 2 行；行说明与错误提示位于 Security 组卡片下方（`#autoDecryptHint`、`#autoDecryptError`），不新增二级页。
- 控件为整行 `<button role="switch">` + `aria-checked`，右侧 `.switch` 视觉（非独立 checkbox），不设 Save 按钮，切换即时保存；默认 **开启**。`Settings.autoDecryptMessages` 读取自 `settings_get`；旧键 `autoDecrypt` 忽略。
- 状态：`loaded=false`（读取中）或 `saving=true` 时 `disabled` + `aria-busy="true"`，忽略重复点击；`aria-describedby` 指向说明，出错时同时指向错误文本。
- 错误优先级：`saveFailed` 高于 `readFailed`。写入失败保留原值并显示 `settings.autoDecrypt.saveFailed`；读取失败（`settings_get` 返回 `INTERNAL`）按关闭处理并显示 `settings.autoDecrypt.readFailed`，消息保持信封；用户可再次切换显式保存以恢复设置文件。读取失败时不得显示“已开启”。
- 文案（en / zh-Hans）：`settings.autoDecrypt.label` = `Auto-decrypt messages` /「自动解密消息」；`desc` = `When off, messages stay sealed until you tap them. Opened messages stay visible until Keel locks or restarts.` /「关闭后，消息会保持加密信封，点按后才显示。已打开的消息在 Keel 锁定或重启前保持可见。」；`readFailed` = `Couldn’t read this setting. Messages stay sealed for now.` /「无法读取此设置。消息暂时保持加密信封。」；`saveFailed` = `Couldn’t save. Try again.` /「保存失败，请重试。」。
- 新增 i18n 键（en / zh-Hans）：`settings.autoDecrypt.{label,desc,readFailed,saveFailed}`、`chat.envelope.{title,hint,decrypting,errorTitle,errorHint,unavailable,ariaIncoming,ariaOutgoing,ariaBusy,shownLive,errorLive}`、`requests.envelope.aria`；不新增或改写站点文案。
- 开关状态变化：保存成功后清空全部明文内存缓存（无论开→关或关→开）；ChatScreen 关闭消息菜单/查看器/清焦点并重新加载消息；RequestsScreen 清空已展开集合、请求列表与明文缓存后重新拉取；避免旧明文残留或折叠状态错位。保存失败不切换、不清缓存。

**延迟解密信封（会话内）**

- 中性加密信封卡 `.msg-envelope`：单一按钮，无气泡尾巴、无嵌套可交互元素；虚线边框 `--envelope-border`、底色 `--envelope-bg`/按压 `--envelope-bg-pressed`、图标底 `--accent-dim`；整卡可点，命中区满足 44/48。**不显示任何消息内容、媒体/语音类型、附件名、caption 或发送方向图标**；信封元数据只含 id/方向/时间/状态/clientId。
- 状态与文案（`chat.envelope.*`，en / zh-Hans）：`idle` 标题 `Encrypted message` /「加密消息」+ 提示 `Tap to show` /「点按显示」；`busy` 标题不变、提示 `Decrypting…` /「正在解密…」，`aria-busy="true"`、`aria-disabled="true"`，点击不重复触发（显示层另有 pending 去重），spinner 延迟 **120ms** 出现避免闪烁；`error`（可重试）标题 `Couldn’t show this message` /「无法显示这条消息」+ 提示 `Tap to try again` /「点按重试」，警告色（`--warning-ink` 实线边与警告图标、`--warning-dim` 浅底）；`unavailable`（`NOT_FOUND`/`INVALID_INPUT`）为**静态非按钮**卡片，标题仍 `Encrypted message`、提示 `This message is no longer available.` /「这条消息已不可用。」，不可点击、不重试。
- 无障碍：可点击态按钮的 `aria-label` 按方向/忙碌/错误组合：`ariaIncoming` / `ariaOutgoing`（会话）或 `requests.envelope.aria`（请求卡紧凑态），忙碌 `ariaBusy`，错误拼入 `errorLive`；卡片内视觉文案 `aria-hidden="true"`。Gate 常驻 `.sr-only role="status" aria-live="polite"` live region 在揭示成功时播报 `shownLive`、可重试失败播报 `errorLive`、不可用播报 `unavailable`；busy 播报由按钮 `aria-busy` 承担。键盘 Tab 可达，Enter/Space 触发与点按相同；`prefers-reduced-motion: reduce` 下取消旋转动画与背景过渡。
- 紧凑态 `.msg-envelope-compact`（仅请求卡引文）：`min-width:0`、min-height 48、圆角 14、图标 26、标题 13、提示 12；视觉与状态机同完整信封，`aria-label` 使用 `Encrypted message preview. Tap to show.` /「加密消息预览。点按显示。」。
- 揭示交互：点击/Enter/Space 调本地 `message_reveal({ address, messageId })`。成功 → 明文写入内存缓存并原位置换成普通消息气泡（真实气泡色恢复，支持既有正文渲染/消息内地址链接）；同时将焦点移到该消息行 `.msg`（回退行）。可重试失败（网络/超时 15s/其他错误）→ 保持信封为 `error` 态，可再点重试；`VAULT_LOCKED` → 丢弃结果并回到 `idle`（不显示错误、不缓存）；`NOT_FOUND`/`INVALID_INPUT` → `unavailable` 静态态。缓存 epoch 变化时丢弃在途结果（不串写）。
- 揭示后内层 `kind` 若为本端未知类型：渲染既有系统提示 `.msg.system.msg-unknown` + `chat.unknownMessage`，不渲染空泡、不作为长按菜单或媒体目标；已知文本/媒体/语音走既有正文与媒体流程。`undecodable` 与系统行始终走既有系统提示，不套信封。
- **信封态交互隔离（ChatScreen）**：缓存未命中且信封显示时，该行**不渲染 `.msg` 气泡**，因此长按/右键/Context Menu 不弹消息菜单、不触发消息内地址/链接、不出现媒体/语音播放或预览控件、不可复制；仅信封按钮可交互。揭示成功变为 `.msg` 后恢复全部既有交互。出站乐观气泡不走信封；持久化回执按 `clientId` 复用缓存正文，避免短暂闪回信封。

**显示决策与生命周期**

- `MessageBodyGate` 是会话与请求卡正文的**唯一显示决策点**（`resolveMessageVisibility` 纯函数）：系统行/`undecodable` → 既有系统提示 > 开关开启（已加载、enabled、非 readFailed）→ 明文 > 内存缓存命中 → 明文 > 信封。开关未加载一律按关闭；缓存未命中不自动请求明文。揭示状态仅保存 phase 与 live 文案，明文只从缓存读取。
- 进程内存缓存：按 peer 分组、`clientId` 别名、generation epoch、LRU 上限 **1,000 条**；不落盘、不写日志、不计入存储与数据页缓存统计；媒体字节不缓存。缓存命中即 `touch` 更新 LRU。
- 清除时机：硬锁 `app-locked`、软锁 `soft-locked`、登出/会话失效 `session-updated(loggedIn:false)`、删号/自毁擦除、消息过期/`messages-expired`、本地删除会话、拉黑、开关保存成功、设置加载失败 → 全清或对应范围清空；关系/请求更新触发对账器重拉并严格校验，拉取失败/行畸形时失败关闭（不误清）。**保留**：离开会话、切换标签页、短暂后台（未触发锁）；回到会话仍显示已揭示明文或信封。
- 设置读取失败或会话锁定后，已清除缓存的消息回落为信封且不自动重提；重启进程缓存自然清空。

**请求卡（CH-01）**

- 过滤折叠由 `request.filtered`（内核基于 `latest_inbound_preview` 计算，单源表 + 25 向量）决定；Show 仍只在本地展开（离线可用），展开后不折叠，Report/Block 语义不变。`filtered` 与 `previewMessageId` 始终由内核填写，不依赖开关。
- 自动解密开启：引文照旧展示 `preview`（缺失回退 “New message request / 新消息请求”）；关闭/失败：当 `previewMessageId` 非空且未折叠时，引文位显示紧凑加密信封（非 `.msg` 气泡），点按揭示成功后替换为 6 行截断引文并将焦点移到引文容器（`tabIndex=-1`）；失败保持紧凑信封错误态；`NOT_FOUND` 等不可用显示静态态。过滤卡先点 Show → 再按上述显示紧凑信封并点按揭示（开启时 Show 直接展开 `preview`）。
- 无 `previewMessageId`（如无可用入站文本预览）或 `preview` 缺失且关闭：显示既有回退 “New message request / 新消息请求”，不渲染可点击信封。过滤折叠未 Show 时不展示信封或内容，只显示 “Possible spam or harassment”。
- 请求卡揭示失败/不可用不改变接受/拒绝/举报/拉黑动作状态；切换开关或刷新列表清空已展开状态与缓存重拉。

**实现边界（2026-12-26）**：阶段 1–3 已落码并分别通过 david/rhea 评审（PASS with notes）；阶段 4 为本文档同步；阶段 5 端到端 DOM/浏览器验证未做。已知非阻塞观察：未知内层类型揭示后的 `.msg.system.msg-unknown` 系统提示不可聚焦（R1）；`messages-expired` 在开关开启态的清缓存闭合需阶段 5 复核（R2）；阶段 5 浏览器/DOM 验证（R3）。

---

## 3. 列表与行内操作

| 对象 | 点击 | 长按 | 滑动 | 更多菜单 |
|---|---|---|---|---|
| 会话行 | 打开会话 | 打开底部动作面板（4 动作 + 取消；Pending/expired 行无；2026-12-22） | 左滑四动作：置顶 / 未读 / 折叠 / 删除（全滑不直接删除；Pending/expired 行无；2026-12-22） | 无 |
| 消息请求入口 | 进入 CH-01 | 无 | 无 | 无；数量与 Review 直接可见 |
| 消息 | 行内完整地址/显式 http(s) 链接 → 确认面板（地址给 Send message / Copy address，链接给 Open / Copy link）；附件 → 打开附件/查看器；普通文字无动作；延迟解密信封（idle/error）→ 点按/Enter/Space 揭示（2026-12-26） | Copy（仅此项；空文本/媒体/信封态无 Copy；2026-12-25 举报简化后无 Report；行内 token 长按仍归消息菜单，不触发跳转） | 无 | 无（长按即菜单；信封态不弹菜单） |
| 消息请求卡片 | 无（整卡不跳转）；紧凑信封点按揭示（关闭/读取失败时，2026-12-26） | 无 | 无 | 无；Accept / Report / Reject 直接可见（过滤卡 Show / Report / Block） |
| 设置行 | 进入子页 / 切换开关 | 无 | 无 | 无 |
| 黑名单行 | 无 | 无 | 无 | 无；Unblock 直接可见 |
| 会话顶部菜单 | — | — | — | View contact / 查看联系人、Copy address / 复制地址、Report conversation / 举报会话、Block / 拉黑（已拉黑态 Unblock / 解除拉黑）（2026-12-17 补全中文项；Disappearing messages 入口已迁至 Settings → Security，不在会话菜单） |

**规则：**

1. 会话行承担“进入” + 左滑四动作/长按动作面板（2026-12-22：置顶、未读、折叠、删除；删除必须确认弹层）；其他列表行只承担“进入”或“切换”，不在行上做长按/滑动菜单，不藏操作。
2. 消息的唯一上下文菜单是长按；菜单只包含消息级动作（`Reply / Copy / Copy image（仅图片）/ Info / Copy address（仅入站）`，按目标条件显隐；2026-12-25 举报简化后无 Report；无删除、无二级菜单；空文本/纯图无 caption 时 Copy 禁用），不再嵌套；延迟解密信封态不渲染 `.msg` 气泡，不弹消息菜单（2026-12-26）。
3. 请求卡片把 Accept / Report / Reject 直接暴露，避免“更多 → 操作”的二次层级。
4. 同一个动作只保留一个主入口：Block 只在会话顶部菜单，请求阶段 Reject/Block 同义；Report 保留会话顶部菜单与请求卡片两处应用内路径（均针对地址，共用同一表单），另有设置内 Abuse 邮箱，不是多个实现。
5. 会话列表支持左滑四动作与长按/右键/键盘动作面板（2026-12-22）；左滑/全滑永不直接删除，删除本机会话必须点击删除动作并在确认弹层确认；仍不做滑动拉黑、滑动忽略好友、滑动归档或行内常驻更多（历史口径 2026-12-21 前：不做任何列表滑动）。
6. 不做下拉刷新：消息是实时连接；离线时用顶部全局连接横幅（`Can't connect. Pull to reconnect`），下拉手势是重连探测而非刷新，不制造“刷新”语义。唯一例外（2026-12-10 Q7）：会话列表下拉只重拉头像/昵称资料缓存，不重拉消息、不改未读、不显示骨架。
7. 设置行不使用长按；导出、删除等操作进入页面，不在行上直接执行。
8. 会话行只显示信息与未读，不放常驻操作；操作经左滑四动作或长按/右键/键盘底部动作面板（2026-12-22）；待接受请求（Pending/Request expired）没有取消入口，也不支持左滑/动作面板。

---

## 4. 手势与反馈

### 4.1 固定语义

| 手势 | 语义 | 适用范围 |
|---|---|---|
| 点击 | 打开/激活/提交 | 全局 |
| 长按 | 上下文菜单 / 会话行动作面板 | 消息长按菜单 `.msg-menu` 浮动卡片（信封态不弹；2026-12-26；2026-12-29 改浮动卡片）；会话行 500–600ms 不移动打开底部动作面板（2026-12-22；桌面右键/Shift+F10 同一面板）；不做设置行长按 |
| 滑动 | iOS 左缘滑动返回（壳侧普通 `UIPanGestureRecognizer` 挂 `WKWebView.window`，delegate 左缘 ≤20pt/单指右向水平门控，仅 D36 允许页启用；覆盖会话详情、新建会话、设置子页，排除媒体查看器和其他横向手势界面）、关闭弹层/弹层下滑、会话列表行左滑四动作（2026-12-22：仅内容区横向拖动、不响应左缘起手；全滑不直接删除） | 左缘返回保持 D36 范围；会话列表行左滑四动作；其余列表不做滑动 |
| 下拉 | 仅重拉资料缓存（2026-12-10 Q7） | 仅会话列表；不重拉消息、不改未读、不显示骨架 |
| 双击 | 图片预览：切换 1x/2.5x 缩放 | 仅媒体查看器；不做双击点赞 |
| 捏合 | 图片查看器缩放 | 仅媒体查看器 |
| 三指/摇晃/力度按压 | 无 | 不实现 |

- **不做隐藏手势**：所有关键动作都有可见入口；长按是标准上下文菜单，同时提供桌面右键、键盘 Context Menu、屏幕阅读器自定义动作；会话行左滑四动作另有长按/右键/键盘动作面板等价入口（2026-12-22）。
- **不做需要学习的手势**：不引入三指手势、绘制手势；双击仅用于图片预览缩放（1x/2.5x），其余场景不引入双击手势。
- 返回手势使用壳侧左缘 pan 识别器，不与系统返回冲突；iOS 左缘返回由壳侧普通 `UIPanGestureRecognizer` 挂 `WKWebView.window` 实现（delegate 仅放行左缘起点 ≤20pt、单指右向水平占优，满足阈值后经 guarded trigger；仅 D36 允许页 enabled），按 D36 最小范围仅覆盖会话详情、新建会话、设置子页，明确排除媒体查看器和其他横向手势界面。
- 弹层支持下滑关闭；对话框点击遮罩取消；破坏性确认框只能通过明确的 Cancel/确认按钮关闭，点击遮罩等同取消。

### 4.2 危险操作：确认还是可撤销

| 操作 | 处理 | 理由 |
|---|---|---|
| 拉黑 | 确认对话框 | 关系性、会影响对方；不可用 Undo 绕过 |
| 拒绝请求（默认拉黑） | 确认对话框 | 同上；请求阶段没有单独 Block |
| 删除账号 | 密码 + 勾选 + 确认对话框 | 不可逆；默认仅本地，可选择同时删除服务端 |
| 解除拉黑 | 不确认，成功 Toast「已解除拉黑，立即生效。」；未决保护项失败关闭留在列表可重试 | 可逆；立即生效，无冷却 |
| 举报 | 不确认，选分类即提交，显示回执 | 两处地址级入口共用同一表单；满足 3 次点击（会话已打开）/ 2 次（请求页已打开）；误报可通过支持渠道撤回（待运营） |
| 复制地址 | Toast | 可逆、低风险 |
| 缩短消息自动删除时长 | 待产品确认 | 可能提前删除消息 |
| 删除本机会话 | 动作面板点删除 → 确认弹层（默认焦点取消；左滑/全滑不直接删除） | 2026-12-22：清本机消息/媒体/接收副本/草稿/outbox 与 pin/fold/marked_unread，保留 accepted 关系与联系人资料；不通知对方不删服务端；删除后本机不再显示该好友入口直到对方新消息或地址重新发起；无 Undo |

- 不使用“滑动即删除/拉黑”这类没有确认的危险手势（会话列表左滑仅打开动作，删除必须再点删除动作并在确认弹层确认；不做滑动拉黑，2026-12-22）。
- 不使用“可撤销 Toast”替代不可逆操作的确认；Undo 只用于真正可逆的动作（如复制、切换开关）。

### 4.3 各状态下用户还能做什么

| 状态 | 可做 | 不可做 |
|---|---|---|
| 加载 | 返回、取消、重试 | 重复提交 |
| 空 | 执行空状态提供的唯一主操作 | 其他隐藏入口 |
| 错误 | Retry、返回、复制错误编号（若有） | 伪装成功 |
| 离线 | 阅读已缓存/已解密内容、编辑草稿、进入设置、锁定应用、删除本设备 | 发送成功提示、自动排队承诺、删除服务端账号 |
| 软锁（生物识别） | 生物识别解锁、Use password 兜底 | 查看会话列表内容、切 tab |
| 硬锁（密码/生物识别） | 解锁、Use password | 查看消息、进入设置、返回内容 |
| 解锁中（解锁请求进行中） | 等待；主按钮显示 “Unlocking…” 且保持禁用，其余不变 | 重复提交、切换入口 |
| 会话列表（加载/空/错误/离线） | 切 tab、锁定；错误时可 Retry；离线可读缓存 | 打开行（加载中）、重复拉取、伪装成功、把请求塞进主列表 |
| 会话列表未读 | 打开会话清零、切 tab | 仅依赖应用图标角标替代行内/Chats tab 未读（iOS 2026-12-24 起图标角标与行内/tab 并存）、只用颜色表达未读 |
| 消息请求待处理 | 进入 CH-01 接受/拒绝/举报 | 在主列表直接打开未接受会话；取消发送方请求 |
| 请求待接受（发送方） | 查看已发送请求、进入设置、锁定 | 继续发送、发附件；不提供取消请求 |
| 会员过期 | 阅读、发送文字、续费 | 发送图片/语音/视频/文件 |
| 非会员 | 阅读、发送文字、接收媒体 | 发送媒体、进入系统选择器/录音；点附件/语音统一打开会员门槛说明弹窗（iOS FREE 可去会员页；Android/桌面平台说明 + 关闭），弹窗内无价格/订阅/恢复 |
| 举报提交中 | 等待（Close/Escape/系统返回均被锁定，不关闭面板、不重复提交；分类、Also block 禁用） | 重复点击提交、修改勾选、关闭/返回 |
| 未送达（发送方） | 查看状态、手动 Retry、进入设置 | 自动重发、伪装已送达 |
| 已过期（发送方） | 查看状态、进入设置、经 New chat 新发请求 | 手动 Retry 原消息、伪装已送达 |
| 账号删除进行中 | 查看进度 | 取消服务端删除（本地已擦除） |
| 延迟解密信封（idle/busy/error/unavailable） | idle/error：点按或 Enter/Space 揭示；busy：等待；unavailable：只读 | 信封态打开媒体/复制/长按菜单/触发消息内链接；busy 重复提交；unavailable 重试；伪装已显示 |
| 自动解密设置读取失败 | 消息/请求卡按关闭显示信封并揭示；在 Security 行显式切换保存以恢复 | 显示为已开启、因读失败阻塞登录/会话/消息列表 |

- Home 不做服务连通性探测：不因服务不可达新增全局失败条，失败只在具体动作与消息层呈现（会话列表错误态、未送达 + Retry）。`networkGate` 的失败条只用于闸门启用本身报错（如本地状态读取失败），不是网络探测。（2026-12-11 用户拍板）

---

### 4.4 出站消息状态（聊天页；2026-12-23 起改为 Quiet receipts 五态 SVG 图标）

| 状态 | 图标（14px 内联 SVG） | 可见文字（en / zh-Hans） | 无障碍标签（复用现有 i18n 键） | 操作 |
|---|---|---|---|---|
| 发送中 `sending` | 时钟（整圈旋转；`prefers-reduced-motion` 静止） | 无 | Sending… / 发送中… | 等待 |
| 已发送 `sent` | 单勾 | 无 | Sent / 已发送 | — |
| 已送达 `delivered` | 双勾（同色、互不相交；**绝不显示已读，绝不使用蓝/青/双色**） | 无 | Delivered / 已送达 | — |
| 未送达 `failed` | 圆环感叹号 | 红色加粗 `Not delivered` /「未送达」（`--msg-status-failed-ink`） | Not delivered / 未送达 | 手动 Retry；不可自动重发 |
| 已过期 `expired` | 计时器加斜杠（琥珀色 `--msg-status-expired-ink`） | `Expired` /「已过期」 | Expired / 已过期 | 已提交气泡无 Retry；不可重发原消息（可经 New chat 重新发起新请求） |

- **图标规格**：统一 `viewBox="0 0 16 16"`、渲染 `14px × 14px`、`stroke="currentColor"`、`stroke-width="1.75"`、圆头圆角、`fill="none"`；`sending/sent/delivered` 图标颜色 `--text-muted`，`failed/expired` 用各自状态 token；不随主题换形。图标不可点击，Retry 是独立按钮；禁止用 emoji 替代 SVG。
- **语义约束**：五态只出现在聊天页出站消息行；会话列表只显示请求状态（`Pending` / `Request expired`），不显示投递状态。送达状态与自身气泡文案不得出现「已读 / Read / 对方拒绝 / Rejected」；`undelivered` 本地映射 `failed`；失败态同时用红色 + 感叹号形状 + 可见文字三重表达，不只靠颜色。已过期不弹窗。
- **元信息行布局**：状态位于气泡外 `.msg-meta`（时间 + gap 4 + `.msg-status`），右对齐/对方左对齐；`.msg-status` `inline-flex; align-items: center; gap: 3px; white-space: nowrap; flex: 0 0 auto`；`sending/sent/delivered` 仅图标，`failed/expired` 图标 + 10.5–11px 文字并存；`.msg-status` 容器 `role="img"` + `aria-label` 等于可见文字（短状态用 i18n 键；outbox 详细文案用 `model.label`），SVG `aria-hidden="true"`。
- **Outbox 乐观气泡（8 种 `SendState`）**：`waiting / sending / encrypting / uploading / sent` 统一用 `sending` 旋转时钟 + 现有阶段文案（排队中 / 发送中… / 加密中… / 上传中… / 同步中… / 已上传，等待确认），**accepted-waiting 绝不显示单勾**；`failed` 用红色感叹号 + 分类型/错误码详细文案（`sendFailed` / `mediaTooLarge` / `mediaFormatUnsupported` / `mediaSendFailed` / `voiceSendFailed`，均不含「对方拒绝」）；`expired` 用琥珀斜杠时钟 + `Expired` 并保留现有 Retry（`retryable: true`）；`canceled` 不渲染。可能超窄气泡的长文案（outbox `sent` 媒体等待确认与全部 outbox `failed`）加 `.msg-status.wrap`：`white-space: normal; align-items: flex-start; text-align: left; flex: 0 1 auto; min-width: 0; max-width: min(190px, calc(100% - 34px))`，图标对齐首行左侧、文字自动换行，不横向溢出。
- **Retry 与失败反馈**：`.msg-retry` 位于气泡元信息行下方右对齐，`min-height: 44px; min-width: 44px`，`--accent-ink` 字；重试中按钮 `disabled` + `aria-busy` + 文案 `…` 且保留 `aria-label={t.retry}`；重试返回 failed/expired 或异常时显示通用 `chat.sendFailed` 提示并保持 Retry 可点，不暴露拉黑或冷却细节。

### 4.5 会话滚动与到达提示（2026-12-11 拍板）

- 用户处于底部附近（约距底 ≤120 px）时，入站新消息与媒体加载后的高度变化自动滚到底。
- 用户已上滑阅读历史时不抢滚动；出现可点击的「新消息 / New messages」提示，点击回到底部并清除提示。
- 发送方自己发送消息时始终滚到底；进入会话首屏定位到底部。
- 图片/语音下载完成导致气泡高度变化时，仅在原本贴底的情况下跟随滚到底。

### 4.6 原生触感基线：非 Web 交互（2026-12-16）

全 App 不得残留浏览器/WebView 默认交互；逐项清单与验证点见 `docs/design/web-interaction-audit-2026-12-16.md`，实现以共享 UI 顶部的原生 reset 为基线：

- **不可选/无 callout**：全局 `user-select:none`、`-webkit-touch-callout:none`、`-webkit-tap-highlight-color:transparent`、`img,a{-webkit-user-drag:none}`；`input/textarea/[contenteditable]` 例外保留系统选词、光标与粘贴菜单；地址（`.settings-address-value`、`.qr-address`）、链接兜底（`.settings-url`）与消息确认面板完整值（`.message-link-value`）保留可手工选中核对。共享 UI 的 `contextmenu` 白名单（`isSelectableText`）放行输入区与上述可选中例外，`dragstart` 仅放行输入区（`editable`）；原型 `contextmenu` 与 `dragstart` 共用同一张白名单表（放行输入区与例外）。消息气泡保持不可选，长按走 Copy 菜单（行内 token 是 `button role="link"`，不是 `a`）。
- **上下文与拖拽**：document 级 `contextmenu` / `dragstart` 在可编辑区外一律阻止（不拦截消息/录音自身 handler，面板完整值例外）；App 内不出现可长按的 `<a href>`，文档链接与消息内链接由按钮经确认面板及壳层 `core.openExternal` 打开。
- **点击反馈**：按压反馈用 `:active` 的 `brightness(.92)`（禁用态无反馈）替代 tap highlight；`:hover` 一律包在 `@media (hover:hover) and (pointer:fine)`，触屏不粘 hover；焦点环只给 `:focus-visible`（键盘/外接键盘）。
- **缩放与滚动**：viewport 禁用户缩放；控件 `touch-action:manipulation` 去双击缩放延迟；`html,body` `overscroll-behavior:none` + 内部滚动容器 `contain`，不出现整页回弹/下拉刷新/滚动链；`text-size-adjust:100%`；`textarea` 全局 `resize:none`；滚动条沿用 WebView 叠加式，不常驻。
- **输入**：可输入文本的控件字号统一 16px（防 iOS 聚焦放大）；密码/助记词/地址关闭自动纠错、自动大写、拼写检查与自动填充；自由文本（聊天、首条消息）保留系统联想但关闭拼写红波浪线，`enterKeyHint="send"` 与既有 Enter 发送逻辑一致；`-webkit-autofill` 兜底为卡片底色，不出现黄底。
- **原型同步**：`prototype/index.html` 维持同一基线（含 viewport 锁缩放、全局 reset、hover 媒体查询、输入属性、上下文/拖拽阻止），作为后续评审的视觉对照。

## 5. 弹层选择标准

| 形态 | 何时使用 | 例子 | 禁止 |
|---|---|---|---|
| 浮动菜单（移动端/桌面）/ 小对话框 | 短上下文、贴近触发对象、点外关闭 | 消息长按菜单（2026-12-29 改为 `.msg-menu` 浮动毛玻璃卡片；多行：Reply / Copy / Copy image（仅图片）/ Info / Copy address（仅入站））、消息内地址/链接确认面板（2026-12-25，仍为底部 `.sheet-dock`）、举报表单、头像选择器、二维码/分享、会员限制说明 | 不在弹层里再开弹层；不放多步表单 |
| 整页 | 内容型、多步、需要返回栈 | 首启、会话、New chat、设置子页、黑名单、**会员页（Settings → Membership）**、删除账号、修改密码、条款/隐私 | 不用整页做一次性确认 |
| 对话框 | 只做确认，不收集表单 | 拉黑、拒绝并拉黑、删除账号最终确认、未保存草稿丢弃 | 不在对话框里放输入框/分类选择 |

**规则：**

1. 同一时刻只存在一个弹层；弹层里需要更多内容时，关闭并替换为整页，不用“弹层套弹层”。
2. 弹层的第一层动作要么直接完成，要么进入整页；不再展开第二个菜单。
3. 返回/Esc/下滑优先关闭弹层；弹层关闭后不改变底层页面状态（除已提交的操作）。
4. 破坏性确认框默认焦点在 Cancel；确认按钮使用明确动词（Block / Reject and block / Delete），不用 “OK”。
5. 举报表单是弹层，但分类选择即提交；提交后弹层内容替换为回执，不新开一层。

---

## 6. 设置的信息架构

设置根页 = **顶部账号卡 + 4 个分组（2026-12-16 用户确认；2026-12-20 收敛）**：Membership、General（Appearance、Storage & data、App permissions）、Security（Lock & password、Blocked accounts）、Help & legal（Support、Report abuse、Community guidelines & reporting、Terms of Service、Privacy Policy、About Keel）。General 不再有 Notifications 独立行；App permissions 是唯一完整权限中心入口。账号卡不属于分组，固定在顶部，保证资料与锁定稳定可达；会员等级以昵称旁小徽标展示，会员操作统一从 Membership 行进入；地址、Copy/Show QR、恢复短语导出与删除只在账号二级页。

> **用户确认口径（2026-12-16）**：4 个分组、将 `System permissions` 改名为 `App permissions` 并归入 General、把 Terms of Service / Privacy Policy 从 About 移到 Help & legal、以及会员行非会员只显示 `Free`（不显示 `From $105.99`，价格只在会员页）已按用户拍板写为本版正式设计口径。共享 UI 当前仍为五组实现；高保真原型待主 PM 转用户确认后，由 Nova 单写者在语音路由共享 UI 之后串行实现并入 0.3.10。

### 6.1 顶部账号卡

账号卡整卡可点，进入账号二级页；会员等级只作为昵称旁的 Free / Plus 小徽标，不单独可点；设置根页只在 Membership 行显示会员状态（非会员 `Free`，会员 `Member until YYYY-MM-DD HH:mm`，FREE 层 PROCESSING `处理中…`），不显示价格；会员操作统一从该行进入；根页不展开地址、Copy/Show QR、恢复短语导出或删除。

| 区域 | 行为 | 默认/说明 |
|---|---|---|
| 账号卡 | 头像 + 昵称 + Plus/Free 小徽标；整卡点击 → 6.1.1 账号二级页 | 昵称；老数据为空时回退短地址（新用户首启必填）；头像为预置头像或地址派生的默认头像；不显示地址；徽标不单独可点、不显示到期日 |
| Lock now | 聊天列表标题栏右上角锁形图标，立即硬锁 | 1 次点击；不进入账号页；设置根页与账号页不再放锁定按钮 |

- Lock now 只在聊天列表标题栏（2026-12-15 用户改定）：右上角锁形图标，1 次点击立即硬锁；设置根页与账号页不提供 Lock now。
- 颜色：Plus 小徽标与 Membership 行到期日使用 Brass 暖色；Membership 行不加暖色底；Free 小徽标用中性色，不用暖色暗示付费状态。
- 根页不得出现“已同步给联系人”之类文案；昵称与头像随消息携带，联系人收到下一条消息时可见。
- 完整地址只用于 Copy/二维码与协议字段；Done 与账号页均展示 KL 前缀。

### 6.1.1 账号二级页

| 项 | 行为 | 状态/说明 |
|---|---|---|
| 头像 | 点击打开预置头像选择器（Emoji / Scenery 两栏、4 列网格、Shuffle、Done）；池为 96 个表情 + 48 张风景（id 0–143），**不提供相册、拍照、上传或恢复默认**；点选只改草稿，点 Done 才保存 | 当前项描边；缺图显示中性占位；未设置时使用地址派生的默认头像（见 2.12）；选中派生那一项等于把来源从 derived 变为 set（同 id） |
| 昵称 | 点名字或 Change nickname 行内编辑；trim 后 1–24 个字符，显示 n/24 计数；已有昵称时清空并保存等于清除，从未设置时禁用保存 | 允许为空（新用户首启必填，正常不会为空）；为空时显示短地址；本地即时生效，随下一条消息让联系人看到；纯空白/超长/禁字符时禁用保存并提示 |
| 地址 | 展示完整地址（canonical `kl1…`，界面大写、连续等宽不分组）；**Copy**；**Show QR** | Copy 与二维码使用同一 `kl1…` 地址；账号页为完整地址常驻展示面之一，完整地址展示面清单见 §2.12（首启 Done 既有例外、联系人页地址卡、消息链接相关表面） |
| 恢复短语导出（DANGER ZONE） | 导出恢复短语，需再次验证密码（完整规格见 [导出恢复短语 UX](export-recovery-phrase-ux-20261221.md)）；该行保持正常 `.settings-row`（非红），右侧显示 `Requires password` / `需要密码` + chevron | 位于 DANGER ZONE 分组首行，与退出登录、删除账号同组；`loggedIn=false` 时仍显示本行（`onExport` 存在时）。旧 EXPORT 分组及「导出钱包私钥」入口已彻底删除（2026-12-25 用户确认），不保留隐藏入口或死代码；`account.exportTitle`、`account.exportWalletKey`、`exportSecret.passwordWalletKey`、钱包分支专用 `exportSecret.manualCopyHint`/`noPasteHint` 与 `.export-key` 样式一并退役 |
| 危险操作（DANGER ZONE） | 组内顺序固定：导出恢复短语（上）→ 退出登录（中，确认框；成功后锁保险库并回锁屏，保持中性样式）→ 删除账号（最后，进入 2.5 删除流程，标签与箭头用 danger 红，保留 `.settings-row danger`） | Log out 只在账号页，且仅在 `loggedIn=true` 时渲染（未登录时不渲染退出登录行，DANGER ZONE 为 导出恢复短语 → 删除账号）；删除账号 6 次点击 + 密码；默认只清本地，联网可选删服务端 |

**预置头像选择器：**

- 弹层（底部 sheet）：标题、Emoji / Scenery 两栏标签、说明与底部 Shuffle / Done 固定，网格区可滚动；约 86% 屏高。
- 4 列网格，当前项描边；打开时自动把当前头像滚入可视区并落焦；Shuffle 在本地随机取一个不同 id 作为草稿。
- 网格项用原生 radio（视觉隐藏）+ label，同组共用 name；每项 aria-label 取 manifest 名称；Esc 关闭并把焦点归还头像行。
- 点选只更新草稿；Done 才 `profile_set`；✕ / 系统返回关闭即丢弃草稿，不写库；保存失败在弹层内常驻 `role="alert"` 提示，可重试。
- 不做头像商店、贴纸、外部图片 URL；「昵称与头像随消息发送；未发送前对方只看到地址」这句说明放在选择器内。

**点击预算：**

| 动作 | 操作序列 | 点击 |
|---|---|---|
| 打开账号页 | Settings（1）→ 账号卡（1） | 2 |
| 修改昵称 | Settings（1）→ 账号卡（1）→ 昵称（1）→ Save（1） | 4 + 输入 |
| 修改头像 | Settings（1）→ 账号卡（1）→ 头像（1）→ 网格选择（1）→ Done（1） | 4 |
| 换一个头像 | Settings（1）→ 账号卡（1）→ 头像（1）→ Shuffle（1）→ Done（1） | 4 |
| 复制地址 | Settings（1）→ 账号卡（1）→ Copy（1） | 3 |
| 展示二维码 | Settings（1）→ 账号卡（1）→ Show QR（1） | 3 |
| 删除账号 | Settings（1）→ 账号卡（1）→ Delete（1）→ 勾选（1）→ Delete（1）→ 确认（1） | 6 + 密码 |
| 导出恢复短语 | Settings（1）→ 账号卡（1）→ 导出恢复短语（1）→ 验证密码（1） | 4 + 输入 |

### 6.1.2 账号页状态

| 状态 | 触发 | 可见表现 | 可做 | 不可做 |
|---|---|---|---|---|
| 加载 | 打开账号页读取资料 | 头像/昵称骨架 | 返回 | 修改 |
| 默认头像 | 从未设置头像 | 显示地址派生的预置头像 | 换头像、改昵称 | — |
| 选择器打开 | 点头像 | 网格 + 两栏 + Shuffle / Done | 选择、换一个、完成、关闭 | 直接写入库（Done 才保存） |
| 保存中 | 点 Done | 弹层内进度、Done 禁用 | 等待 | 重复提交 |
| 保存失败 | IPC 失败 | 弹层内 `role="alert"` 错误 + 重试 | 重试、关闭 | 伪装成功 |
| 离线 | 无网络 | 昵称与头像选择均可编辑（本地写库）；随下一条消息同步给对方 | 修改、Copy、Show QR、导出恢复短语、删除账号 | — |
| 未登录（`loggedIn=false`） | 无有效会话 | DANGER ZONE 不渲染退出登录行，只显示 导出恢复短语（`onExport` 存在时）→ 删除账号；导出恢复短语仍为正常 `.settings-row` + `Requires password` / `需要密码` + chevron | 导出恢复短语、删除账号 | 显示退出登录 |

> 头像不提供上传、相册、拍照与恢复默认；未设置时始终显示派生默认，不存在“无头像”空态。

### 6.2 四个分组（2026-12-16 用户确认）

| 分组 | 条目 | 数量 | 默认值 / 说明 |
|---|---|---|---|
| Membership | Membership | 1 | 非会员行值显示 `Free`（中性色，不显示价格）；PLUS 显示 `Member until YYYY-MM-DD HH:mm`（完整日期时分、不截断，同一 helper，无时区标注）；FREE 层 PROCESSING 显示 `处理中…`；PLUS 切换/待批准期间保持 `Member until …` 不显示处理中；不出现 Manage / Upgrade 字样；会员操作统一从本行进入会员页；会员关键值可用 Brass，整行不加暖色底；购买与提前续买走本行进入会员页，按 App Store / Google Play 分流（Web/桌面不提供购买入口）；Restore 仅在 App Store / Google Play 可用；entitlement 以服务端为准 |
| General | Appearance、Storage & data、App permissions（外观首行入口已开启，见 §2.16） | 3 | 外观子页见 §2.16；存储与数据页页内为缓存合计与分类、用户数据、自动清理、清除缓存，说明收敛为一句「Only rebuildable files. Messages, media and keys stay.」。**App permissions 是唯一完整权限中心入口**（§6.4）：单张卡片普通权限列表（图标 + 权限名 + 简短状态文字；可操作行带 chevron；无 legend/footnote/胶囊/自造标签/副文案），iOS 通知/网络/录音与麦克风/相机/Face ID，Android 通知/网络/录音与麦克风/相机（不渲染 Face ID）；无相册行；所有权限行统一二态（已开启/未开启，含 Face ID 二态 + 管理），未开启点击按内部状态走 D31 门控/系统授权/系统设置；统一检查无自定义权限列表页（旧四行页已删除）；不新增相册权限声明；**不再设 Notifications 独立行/页**，行名与页面标题一致；不设应用级通知开关或分区；语言跟随系统，不在此组 |
| Security | Lock & password、Auto-decrypt messages、Disappearing messages、Blocked accounts | 4 | 四行顺序固定（2026-12-26）：Lock & password → Auto-decrypt messages → Disappearing messages → Blocked accounts；Auto-decrypt messages 为整行 switch（默认开启，加载/保存中 disabled + `aria-busy`，说明/错误在组卡片下方，错误优先级 saveFailed > readFailed，详见 §2.19）；其余三行各自二级页，不再有「隐私与安全」混合页。锁定与密码页只有一组，顺序为：生物识别开关（按平台命名 Face ID / 指纹 / Touch ID / Windows Hello，不支持时显示「此设备不可用」、未录入显示「未录入」）→ Auto-lock（硬锁时长，15 分钟 / 1 小时默认 / 4 小时，选择弹层，见下）→ Change password（三级整页，见下）→ Self-destruct password（确认弹层）；改密需当前密码 + 新密码 + 确认，新密码最少 8 个码点，不校验字符类型与大小写，且不得等于自毁密码。已拉黑账号为独立页，行值显示数量（为 0 显示 0；计数含未决保护项）；列表先按 `block_list({localOnly:true})` 本地有效 `local_blocks`（含保护项）渲染，联网校准失败保留列表与可重试提示、不切 error、不清保护锁，仅 localOnly 无数据才 error；`blocked.note` 列表底部单次展示（ready/empty 显示，loading/error 不显示），解除成功 Toast `blocked.unblocked`，未决保护项完整同步+DELETE 成功才移除并清保护锁 |
| Help & legal | Support、Report abuse、Community guidelines & reporting、Terms of Service、Privacy Policy、About Keel | 6 | 两个邮箱都直接展示；邮箱/URL 待运营配置；社区准则与举报合并为一篇文档弹层；Terms of Service / Privacy Policy 直接在本组打开（从 About 移出，会员页仍保留 Terms/Privacy 链接）；About Keel 行右侧显示版本号，关于页保留只读版本（版本 (build) 格式）、Licenses、What Keel is 三篇/项，不再放 Terms/Privacy；说明 E2E 与举报需主动附明文；演示模式不进入最终设计，设置内无 Demo 分组或行。**条款入口可达性作为 0.3.10 同批复核项**：Settings 重排后 Terms / Privacy / Community guidelines / About 入口必须与新分组一致（首启第 1 步仍可直达 Terms/Privacy/Community guidelines）；法务正文本身 Android 0.3.9 已 PASS，不重验 |

**硬性约束（2026-12-16 用户确认）：**

- 分组顺序固定为：Membership → General → Security → Help & legal；不新增第 5 组，不把语言放进设置。
- 根页每组不超过 6 项（Help & legal 恰为 6 项）；不做折叠面板、不做设置搜索；二级页（如 Lock & password）可用分组标题。
- 开关即时生效，不设 Save 按钮；需要确认的只有删除账号、拉黑等不可逆操作；需要密码的确认统一走弹层。
- 条件项（Restore/购买、Self-destruct、系统权限行内容）按平台/构建/状态显示或隐藏，但同一状态下不重复出现；未实现的能力不占位。
- 危险操作放在组末或账号卡末，不用独立“红区”；账号页 DANGER ZONE 为组末分组，组内仅删除账号保持 danger 红，导出恢复短语与退出登录保持中性。
- **设置行视觉（2026-12-28；2026-12-30 补列表图标）**：分组卡片 `1px solid var(--line)`、14px 圆角、`--surface` 底、`margin-bottom: 18px`；行 `padding: 16px`、`gap: 6px`，行间 `1px solid var(--line)` 分隔线由 `::after` 绘制并左缩进（普通行 16px，带图标行 54px 与文字左缘对齐）；主标签 **17px/500** `--text`，右侧值 15px `#767A82`（最长 150px 单行省略），可进入行右侧 `--accent-ink` chevron 20px；危险行标签与 chevron 用 `--danger`、值仍 muted；会员行 `.membership-row` 加高到 `min-height: 72px` 并在左侧显示 28×28px 无底色 VIP 图标槽（`--warn-ink` 22px 皇冠图标，不设透明度）；其余设置根页行与锁定与密码、外观、关于子页列表行在标签前统一显示 28×28px 无底色 `.settings-row-icon` 图标槽（`--settings-value #767A82` 22px 线性图标，不设透明度，与右侧灰色值文字同色，见 `SettingsIcons.tsx`）。完整视觉口径见 [ui-style-guide.md](ui-style-guide.md) §6.5。

**Change password 状态（三级整页 / `vault_change_password`）：**

| 状态 | 触发 | 可见表现 | 可做 | 不可做 |
|---|---|---|---|---|
| 不完整 | 三个字段任一为空 | Save 置灰 | 输入、返回 | 提交 |
| 新密码过短 | 提交时少于 8 个码点 | 错误行 “Use at least 8 characters.”（`role="alert"`），不移动焦点 | 修改、返回 | 保存 |
| 两次不一致 | 新密码 ≠ 确认 | 错误行 “The passwords don’t match.” | 修改、返回 | 保存 |
| 当前密码错误 | 内核返回 AUTH_FAILED | 错误行 “Incorrect password.”，保留全部输入 | 修改、返回 | 保存 |
| 新密码被拒 | 内核返回 INVALID_INPUT（如与自毁密码相同） | 错误行 “Choose a different password.”，保留输入 | 修改、返回 | 保存 |
| 提交中 | 点 Save | Save 置灰、字段只读 | 等待 | 重复提交 |
| 成功 | 内核返回 | 回锁定与密码页，显示 “Password changed.” | 返回 | — |
| 离线 | 无网络 | 与在线一致（本地操作），不显示离线提示 | 修改、返回 | — |

- 新密码字段下常驻 “At least 8 characters.” / 「至少 8 个字符。」；长度按 Unicode 码点计，与内核一致。
- 任一字段按 Enter 等价点击 Save；**2026-12-28 起动作区只有全宽 `Save`，不再有 `Cancel` 按钮**，页头返回与系统返回等价取消并丢弃输入回锁定与密码页；离开页面清空三个字段。删除账号页的动作区仍按自身规格。
- 输入框保持 `autocomplete="off"`，不提供显示密码按钮。

**Auto-lock 与软锁（锁定页）**

- `Lock` 组顺序（2026-12-16 真机 0.3.1 验收对齐）：生物识别开关 → **Auto-lock** → Change password → Self-destruct password；生物识别行在前，Auto-lock 紧随其后。Auto-lock 值显示当前档位（`15 minutes` / `1 hour` / `4 hours`），默认 `1 hour`；点开为选择弹层，三档各带一句说明，选中项打勾。不提供 “Never / 关闭”。
- 硬锁：退到后台满所选时长后回到前台，必须用密码解锁；后台计时口径是「退到后台到回到前台」，系统弹窗、控制中心、通知中心都算后台。改档从下次退到后台起生效。
- 软锁：固定 **2 分钟**，**不开放配置**；仅在三条同时成立时存在——①保险库启用生物识别；②设备生物识别为强（Android Class 2 不计）；③未启用自毁密码。软锁只是遮罩，用生物识别恢复，不要求密码。
- 软锁说明只出现在锁定页生物识别开关下方，且仅当生物识别已开启：正常时 “Face ID brings you back after 2 minutes in the background. After the auto-lock time, your password is required.”；自毁密码开启时改为 “Self-destruct password is on. Face ID quick return is off; your password is required after the auto-lock time.”；生物识别关闭或设备不支持时不显示。
- 生物识别开关弹层：开启时说明「2 分钟快速返回 + 到硬锁时长后必须密码」；关闭时说明「2 分钟快速返回随之关闭，只剩密码锁定」；两种都需输入密码。
- 自毁密码：开启确认弹层加一句「2 分钟快速返回会关闭，到硬锁时长后必须密码」；自毁密码开启且生物识别也开启时，`Lock` 组下方常驻该提示；关闭自毁密码后恢复 2 分钟软锁。
- 优先级：软锁状态下继续留在后台，满硬锁时长升级为硬锁，回到前台必须输密码；硬锁不做生物识别恢复。
- 触发观感：硬锁触发瞬间先保留后台遮罩、后显示锁定层，避免摘遮罩瞬间露出内容（以 2026-12-16 iOS 壳修复为准）。
- 边界：锁定时长是本地设置，不依赖网络；设置页只在保险库初始化后可达，没有未初始化或离线降级态。

**实现范围（2026-12-16 架构师补充）**

- 设置存储新增 `autoLockMinutes ∈ {15, 60, 240}`，默认 60；双端设置库各加字段，取值在下次退到后台时生效。
- 双端 `resume_action(elapsed, gate, unlocked, already_soft)` 的硬锁阈值改为入参（软锁仍固定 `120000`），不再依赖编译期常量 `DEFAULT_HARD_LOCK_MS`。
- 两端 `resume_action_matches_shared_policy` 测试表的 hard 边界改为按传入阈值计算。
- 共享 UI：设置行与 i18n 文案（英文主文案，中文随系统）。

### 6.3 会员页与状态（v5，2026-12-31；v4 2026-12-21 基础上增补首购优惠）

> 视觉与逐字文案以 [membership-hifi-20261220.md](membership-hifi-20261220.md)（v5，2026-12-31；v4 2026-12-21）与 [membership-free-hifi-20261221.html](membership-free-hifi-20261221.html) 为准；全量状态原型 [membership-hifi-20261220.html](membership-hifi-20261220.html)（文件名沿用 v3，已同步 v4 hero 与 v5 首购优惠 §1b；支持中英文与浅深色切换）；旧原型 `prototype/index.html` 已按用户指示删除（2026-12-20）。评审记录见 [membership-free-review-20261221.md](membership-free-review-20261221.md)，实现交接见 [membership-v4-handoff-20261221.md](membership-v4-handoff-20261221.md)；v5 首购优惠设计评审见 `vera-report-intro-promo-design-review-20261231.md`（共享 notes）。

- 会员入口：Settings → Membership 一行；账号卡只在昵称旁显示 `CHECKING / FREE / PLUS / PROCESSING` 小徽标，不显示到期日，不作为独立入口。
- **两层状态模型**：权益层 `CHECKING / FREE / PLUS`（源自服务端 `MembershipStatus`，权威）与操作叠加层（购买 `PURCHASING / AWAITING_APPROVAL / CONFIRMING`、恢复 `RESTORING / CONFIRMING`、切换 `CONFIRMING / AWAITING_APPROVAL`）分离；`FREE + 操作` 显示 `PROCESSING` 轻量同步态，`PLUS` 切换期间保留 PLUS 当前卡、到期与管理入口，只叠加同步中/待批准提示（不得降级为 FREE 或顶层 PROCESSING）；操作取消/失败回发起前权益状态。首屏等待 GET + pending 摘要后渲染（失败关闭，不闪 FREE 并允许重复下单）。
- **FREE 页（v4）**：hero 只表达当前权益状态——中性 `FREE` 徽标 + 状态文字「尚未订阅 Plus / Not subscribed to Plus」（`freeStatus`）+ 中性标题「免费版 / Free plan」（`freeTitle`，`--text` 不用 Brass，卡片不加 `.plus`）+ 条件式说明「接收消息永远免费。订阅 Plus 后可发送图片和语音消息。」/ `Receiving messages is always free. Subscribe to Plus to send photos and voice messages.`（`freeLede`）；不再写「会员跟随此地址」（由既有 `addressBindingNote` 承担）。iOS FREE 方案区上方显示升级区标题「升级到 Plus / Upgrade to Plus」（`upgradeHeading`，13/650 `--text`，仅 `top === "FREE"` 且 iOS 展示购买方案分支；Android / 桌面 / Web 无购买 UI 时不渲染该标题、方案、CTA 或恢复购买，只显示既有平台说明）。方案与操作保持 v3：两档方案——年度 `US$359.99 / year`（默认选中、标 `Recommended`、`12 months · Auto-renews yearly`）在上、季度 `US$105.99 / 3 months`（`3 months · Auto-renews every 3 months`）在下；切到季度后主按钮同步变为 `Subscribe — US$105.99`；单一主按钮 `Subscribe — {price}`；文字入口 `Restore purchases`（44px 可点区）+ 小字 `Verified by the App Store with your Apple ID`；地址绑定说明保留在方案卡之前；自动续订小字与 Terms/Privacy 链接。`No purchases to restore.` 仅在恢复结果为空时出现，**不再默认常驻**。离线禁用购买/恢复并说明；取消系统订阅页静默回 FREE；支付失败页内 `role="alert"`「Purchase didn’t complete. Please try again.」且主按钮可重试，不进入 PROCESSING。
- **首购优惠（iOS，v5，2026-12-31）**：仅 `introOfferVisible === true`（iOS、`canPurchase`、`top === "FREE"`、`!offline`、`!purchaseBlocked`、`!operation`、`!checkingRetry`、`productsFresh === true`、季度正常价非空、`introOffer` 非空且 `paymentMode === "upfront"`、`periodCount === 1`、周期 `3 month`、`eligible === true`）时显示。季度卡加 Brass `.plan-tag`「首季 {offerPrice} / First quarter {offerPrice}」、右侧**裸 `introOffer.displayPrice`**（不套 `/ 3 个月`）、副文案「3 个月 · 首季后 {price} / 3 个月自动续订 / 3 months · Then {price} every 3 months」；年度卡与顺序不变（年度仍默认推荐，不加倒计时）。选中季度时主按钮「订阅 — {offerPrice}」+ 按钮下方 13px/1.55 `--text-body` 披露（`aria-describedby` 关联，不折叠不截断）并隐藏页脚 `autoRenewNote` 去重；恢复购买在披露下。无资格 / 优惠已撤下 / 字段缺失 / 旧壳 / 刷新失败 / 离线 / 受限一律回原价 UI（与现版本逐字一致），不显示「优惠已结束 / 不符合资格」，不缓存资格、不落盘。文案键 `introOfferTag` / `introOfferSub` / `introOfferDisclosure`（en + zh-Hans）；绝对表述（首次订阅 / 切换重订不适用）待沙盒实测 annual→quarterly 资格后定稿，当前统一「每个 Apple ID 在同一订阅组仅可享受一次首购优惠，资格以 App Store 确认页为准 / Each Apple ID can use this offer once per subscription group; eligibility is shown on the App Store confirmation sheet」。320px/200%：`.plan-card` 允许换行，标签可独占一行，价格不截断（`white-space: nowrap`）必要时换行。Paywall、Settings 根页、账号徽标、PROCESSING、CHECKING、PLUS（含变更卡/管理弹层）、跨端只读、Android、桌面不改。实现批需扩展 `PurchaseProduct.introOffer`（独立周期形状 + `eligible`）、强制刷新/清理 `#products` 缓存、双源同步 Terms（`site-keel/terms` + `i18n.ts` `onboarding.docs.terms`，年价统一 $359.99、按正常价续订、24 小时取消口径、首购优惠段、生效日期；开发期 `TERMS_VERSION` 保持 1）。详见 [membership-hifi-20261220.md](membership-hifi-20261220.md) §3.2.1 与 HF-43～HF-49。
- **PROCESSING（仅 FREE 层，v4 hero）**：徽标 `PROCESSING` + 中性标题「会员状态 / Membership status」（`statusTitle`）+ 状态文字 `Processing…`，不显示 lede 与金色 Plus 身份（覆盖 PURCHASING / AWAITING_APPROVAL / CONFIRMING / RESTORING / 恢复待确认；购买中 sync card「Purchasing…」、恢复中 sync card「Restoring…」+ Apple 账户验证说明）；轻量同步卡；无方案卡、无订阅/恢复/管理按钮；购买确认中「Membership activated. Syncing your access…」+「Confirming automatically. No need to purchase again.」+ 步骤（App Store confirmed payment / Syncing membership access / Opens the active membership page automatically）；恢复待确认「Restore started. Confirmation will retry automatically.」+「Once confirmed, the active membership page opens automatically — no need to restore or purchase again.」；Ask to Buy「Purchase pending approval」+ `Dismiss`（提示关闭不会取消请求、等待期间请勿重复购买）。后台自动重试提交 + `GET /v1/membership` 轮询，服务端 active 即自动 PLUS 并显示一次性横幅「Welcome to Keel Plus」/「Membership restored.」。
- **PLUS 页（v4 hero）**：PLUS 是唯一使用 Brass hero 的权益状态——`PLUS` 徽标 + `Membership active` + 金色 `Plus membership` + 既有 `lede`；跨端只读（来源 App Store / Google Play / 未知或人工，当前宿主不可管理）保持同样的金色 PLUS 活跃 hero、当前订阅卡与渠道说明（`appStoreChannelNote` / `googlePlayChannelNote` / `managedChannelNote`），不出现免费版/升级标题/方案/订阅/恢复/管理/切换；当前订阅卡——`Current subscription`、当前方案（`Annual · 12 months` / `Quarterly · 3 months`）、具体到期 `YYYY-MM-DD HH:mm`（本地时区 + 时区标注；Settings 根页/账号块用同一 helper 输出 `Member until YYYY-MM-DD HH:mm`，省略时区但保留日期时分，不截断）+ 辅助剩余时长（天/小时/分钟，沙盒 1 小时显示「还剩 59 分钟」而非「1 天」）；自动续订状态：`autoRenew=true` → Signal 圆点「Auto-renewing」、`false` → 中性「Auto-renew off」、未知 → **不显示任何 pill** 且底部改用通用说明「Renewal and cancellation are managed by the App Store.」；`Manage subscription` 打开管理弹层（当前方案、具体到期含时区、说明、`Manage in App Store`、`Close`；`autoRenew=false` 用关闭变体「Auto-renew is off. Re-enable it in the App Store. …」；不提供站内取消/降级/重新开启）。PLUS 页**永不出现**订阅按钮、同档方案卡、同档切换、恢复到同档、恢复购买；仅一个异档变更入口：「Change plan」卡——年度 → `Switch to quarterly — US$105.99`，季度 → `Switch to annual — US$359.99`；规则说明：「Per Apple subscription group rules: upgrades take effect immediately with proration; downgrades apply at the end of the current period. Immediate vs. end-of-period timing follows the ASC subscription group levels and App Store confirmation.」；`tier` 未知时不显示变更卡，仅「Keel Plus」当前卡 + 管理订阅。
- **变更方案（季度 ↔ 年度双向）**：点击异档入口拉起系统订阅页；返回仍显示 PLUS 当前方案卡 + 同步卡「Switching to Annual. Syncing your access…」/「Switching to Quarterly. Syncing your access…」+「The App Store confirmed the plan change. Your membership updates automatically — no need to act again.」；管理订阅保留；取消/支付失败/最终失败回原方案 PLUS（不得变 FREE）。立即生效 → 当前卡更新为目标方案与新到期；延后生效（服务端只读 `pendingProductId` 唯一驱动，无本地 marker/TTL；旧本地键仅清理不读取）→ 保留旧方案当前卡，变更卡改为「Plan change requested · Pending」+ 具体生效时间模板，底部为纯提示行 `pendingPlanChangeHint`（「No further action needed — applies automatically when the current term ends.」/「无需再次操作，到期后自动生效。」；`.change-hint` 非按钮，不设 `disabled`/`type="button"`/`role="button"`/`aria-disabled`/`tabIndex`/`role="status"`/`aria-live`，无边框/底色/触控高度、不可聚焦、无图标，12px/1.5/500 `--text-muted`；2026-12-25 用户确认，取代原禁用按钮「Change pending」），到期续订后自动更新。
- **恢复购买**：仅 FREE 文字入口。认证中 `Restoring…` 禁用、方案卡禁用并显示 Apple 账户验证预期说明；取消系统认证静默回 FREE（无 toast/错误/状态变化）；成功 → PLUS +「Membership restored.」；服务端已 active 无新交易 → PLUS +「Membership active.」；无购买 → FREE +「No purchases to restore.」；503/超时/429 → PROCESSING「Restore started. Confirmation will retry automatically.」并自动转 PLUS +「Membership restored.」；网络失败/409 → FREE + 对应错误。
- **异常、失败、到期与边界**：CHECKING / CHECKING 失败使用中性标题「会员状态 / Membership status」，不显示金色 Plus 身份/lede（失败无缓存时显示 `CHECKING` +「Couldn’t check membership status. Check your connection and try again.」+ `Try again`，不显示 FREE/方案/订阅）；400 校验失败「Purchase validation failed. Subscribe again or restore purchases.」、409 账号冲突「This subscription is linked to another account. Sign in with that account or restore purchases.」停留原权益状态并停止重试该交易；到期/退款/撤销自动回 FREE（v4 中性「免费版」hero）+ 中性提示「Your membership has ended. You can subscribe again.」（不用红色、无推送，已收消息/媒体保留）；离线「Offline — purchases and Restore need a connection.」；Web/桌面只显示 FREE v4 hero + 平台说明，无升级标题/方案/购买/恢复/管理入口。
- **价格与颜色（v4）**：价格取商店 `displayPrice`（原型占位 `US$359.99` / `US$105.99`），客户端不写死或换算；D32 语义 token——`.membership-title` 默认 `--text`，仅 `.membership-card.plus .membership-title` 使用 `--warn-ink`；Brass（`--warn-*`）只用于已生效 PLUS 身份、当前方案、价格、选中态、推荐标签与首季优惠标签（v5）；FREE / CHECKING / CHECK_FAILED / PROCESSING 的 hero 与标题中性；唯一主操作/同步态/链接用 Signal（`--accent-*`），错误用 Danger（`--danger-*`），到期不用红色；徽标 `FREE / PLUS / PROCESSING / CHECKING` 不本地化。
- **会话内会员门槛弹窗（2026-12-21 方案 A 已确认，主 PM 审阅通过；详见 [membership-paywall-review-20261221.md](membership-paywall-review-20261221.md) 与高保真 [membership-paywall-hifi-20261221.html](membership-paywall-hifi-20261221.html)）**：弹窗仅解释门槛与导航，不承担下单/恢复/管理，不加载 StoreKit 商品、不显示价格或自动续订长条款、不显示条款/隐私链接。触发为本地媒体门槛或服务端 403 `membership_required`。
  - **iOS FREE（`canViewPlans=true`）**：标题 `paywallTitle`「需要 Plus 会员 / Plus membership required」+ 正文 `paywallBody`「接收消息和发送文字永远免费。发送图片或语音消息需要 Plus 会员。」+ 引导小字 `paywallRedirectNote`「可在会员页选择方案或恢复购买。」；主按钮 `paywallViewPlans`「查看会员方案」→ 关闭弹窗 → 切设置 Tab 并打开会员页；次按钮 `paywallNotNow`「暂不」。
  - **Android / 桌面 / Web FREE**：同一说明弹窗 + 同标题/正文 + 既有 `androidNote` / `desktopNote` + 单一「关闭 / Close」；不显示购买 CTA、恢复、价格或跳会员页；旧 `chat.membersOnlyTitle/Body` inline notice 退役，`chat.membersOnlyShort` 保留。未来 Play Billing 接入通过 `canViewPlans` 自动启用同一主 CTA。
  - **CHECKING / CHECK_FAILED**：保留只读状态（失败提供 `checkingRetry`）+「暂不」；**PROCESSING / PLUS**：只读提示 + 主 `paywallViewStatus`「查看会员状态」→ 会员页 + 次「暂不」；仅打开时非 PLUS、期间权威状态变为 PLUS 时自动关闭，打开时已是 PLUS 保持只读状态页不自动关闭。
  - **导航与返回**：`AppTabs` 以 `membershipEntry` token 桥接 `ChatScreen.onOpenMembership` → 切设置 Tab → `SettingsScreen` `setPage("membership")`（不 pop Chats 栈、不 bump `settingsKey`）；会员页返回箭头/系统返回回设置根页；切「聊天」Tab 回原会话保留草稿/滚动；同一会话可重复触发。CTA 路径跳过 opener 焦点恢复并把焦点移到会员页标题/返回/页面容器，仅「暂不」/遮罩/Esc/系统返回恢复原触发按钮；`openTab` 无条件清 `membershipEntry`（含重复点 Settings 重挂载）、`openShareAddress` 同步清、`SettingsScreen` 记录已消费 token 防重放、与 `accountEntry` 互斥；打开时捕获初始已 PLUS 标志（已 PLUS 不自动关、非 PLUS 后变 PLUS 才自动关）；FREE CTA 仅 `canViewPlans && onOpenMembership`，PROCESSING/PLUS「查看会员状态」只需 `onOpenMembership`（不被 `canViewPlans` 误挡）。
  - **文案与键**：改值 `paywallTitle` / `paywallBody`；新增 `paywallViewPlans` / `paywallViewStatus` / `paywallRedirectNote`；移除 `paywallRestore` 与 `chat.membersOnlyTitle/Body`；复用 `paywallNotNow` / `androidNote` / `desktopNote`；保留 `chat.membersOnlyShort`。会员页 v4 的购买、恢复、管理流程不变。
- **语言与主题**：v4 高保真（[membership-free-hifi-20261221.html](membership-free-hifi-20261221.html) 与 `membership-hifi-20261220.html`）支持英文 / 简体中文与深色 / 浅色；文案与高保真规格 §4 逐字一致（v4 新键 `freeStatus` / `freeTitle` / `freeLede` / `statusTitle` / `upgradeHeading` en + zh-Hans 同步）。

- **2027-01-02 重设计同步与 0.3.83 修订**：本节以上为 2026-12-31 v5 口径；会员页结构、色彩语义（accent 系表达选中/推荐/生效，`--warn-*` 仅警示）与文案以 [membership-page-redesign-20270102.md](membership-page-redesign-20270102.md)（实现 `8a88665`）为准。**0.3.83**：PLUS「变更方案」卡切换按钮改为 `.secondary.membership-switch-btn`（tonal 实底 `--surface-2` + `--text-muted` 1px 边界 + 左侧 20px 双向切换图标 + 17/600 `--text`，无右 chevron；pressed / focus-visible / disabled 态；不抢「管理订阅」主按钮；不改共享 `.secondary`、文案键 `switchToPlanWithPrice` 与业务逻辑），详见该稿 §6.1.1 与 §14 验收要点（V1–V11）。**0.3.84（修订 61）**：切换按钮标签改为有意两行——第一行 17/600 `--text` 操作（`switchToQuarterly`/`switchToAnnual`，en 首字母大写），第二行 14/600 `--text-body` 价格 + 周期（`planPrice` + `periodQuarterly`/`periodAnnual`），周期组 `white-space: nowrap` 整段不拆、无孤立「个月 / months」；删除 `switchToPlanWithPrice`；affordance 不变；详见该稿 §6.1.2 与 §14（V1/V6–V10/V12–V15）。

### 6.4 App permissions（应用权限中心：通知 / 网络 / 录音与麦克风 / 相机 / Face ID）

> **2026-12-22 权限重设计（主 PM 转用户最终定稿，设计定稿 v4；覆盖本节旧引导期网络提示、cellularData、相册说明行与旧 Q11 权限设置列表页口径）**：
> - 引导期（创建/导入身份）全程不弹任何权限提示、不做权限检查、不读权限（输入法触发的系统网络请求不处理）；创建/导入成功后默认进入空聊天列表。
> - 登录后统一检查**无任何自定义权限列表页**，只包含一次网络健康检查 + 必要时系统通知授权弹窗：第一次 `GET /v1/health` 成功 → 直接触发系统通知权限授权弹窗（D31；未询问弹系统框，已允许/已拒绝/受限/不可请求跳过）→ 结束；失败 → 直接触发系统通知权限授权弹窗 → 第二次 `GET /v1/health`（全新 5 s）；第二次成功 → 结束；仍失败 → 「开启网络访问」界面（前往设置/重试/稍后）→ 结束。旧「权限设置」四行页（`permissions` 阶段/继续按钮）整体删除。
> - 麦克风/相机/相册只在真正使用时弹系统授权（相册始终系统照片选择器，不占行、不请求整库权限）。
> - **权限中心保留管理入口**：通知/网络/录音与麦克风/相机/Face ID 行统一显示 `已开启 / On` 或 `未开启 / Off`（不显示已允许/未询问/已拒绝/受限/未知等系统术语；Face ID 二态 + 保留「管理」进入锁定与密码）；网络行无状态「前往设置」；相册不占行。旧 `OnboardingNetworkPrompt` 与 `cellularData` 判定**废止**。
> - 完整 UI/UX、状态机与文案见 [`permission-redesign-ui-20261222.md`](permission-redesign-ui-20261222.md)、[`permission-redesign-20261222.md`](permission-redesign-20261222.md) 与高保真 [`permissions-hifi-20261220.html`](permissions-hifi-20261220.html) / [`permissions-hifi-20261220.md`](permissions-hifi-20261220.md)。

入口：Settings → General → App permissions（唯一完整权限中心入口；行名与页面标题一致）。General 仅保留 Appearance、Storage & data、App permissions；设置内不再有第二处通知入口/Notifications 独立页。

**结构**

1. **单张权限卡片（普通列表；无顶部 legend、无底部 footnote、无分组标题/计数）**
   - 行顺序固定：
     * iOS：`Notifications`（新消息通知）→ `Network`（网络）→ `Recording & microphone`（录音与麦克风）→ `Camera`（相机）→ `Face ID`（仅支持设备，末行）。
     * Android：`Notifications`（新消息通知）→ `Network`（网络）→ `Recording & microphone`（录音与麦克风）→ `Camera`（相机）；不渲染 Face ID。
     * 双端均**无相册行**。
   - **通知/录音与麦克风/相机/Face ID 行统一二态（Q10）**：只显示 `已开启 / On`（内部已允许，只读，无 chevron）或 `未开启 / Off`（其余全部内部状态，可点击，带 chevron）；不显示「已允许/未询问/已拒绝/受限/未知」等系统术语。
     - 通知未开启点击：内部 `notDetermined && canRequest` → 有推送能力走 D31 门控 `pushPrompt.setEnabled(true)` / `push_set_enabled`（不裸调 `permission_request`），能力缺失回退 `platform.requestPermission("notifications")`；内部 `denied/restricted/unknown/canRequest=false` → `openAppSettings("notifications")`。
     - 相机/麦克风未开启点击：内部 `notDetermined && canRequest` → `platform.requestPermission(kind)` 弹系统授权；`denied/restricted/unknown/canRequest=false` → `openAppSettings("app")`。
     - Face ID（仅 iOS，二态显示 +「管理」）：内部 granted → 已开启，其余 → 未开启；「管理」进入 Settings → Security → Lock & password，不弹 Face ID 认证框、不调用认证、不提供请求。
   - **网络行（Q9，双端权限中心）**：左图标（内联 SVG 网络/地球）+ 名称「网络 / Network」；名称下 12px muted 路径副文案（iOS「在 设置 → 蜂窝网络 → Keel → 无线数据 中调整（待真机核对）」/ Android「在系统应用设置或流量使用中调整（因机型而异）」）；右侧主文案 `前往设置 / Open Settings`（accent-ink 动作文字，**不是状态**）+ chevron；**不渲染状态列，不得出现「未知/已允许/已拒绝」**。整行 `button`，点击 `openAppSettings("app")`（iOS 本应用系统设置页 / Android 应用详情页 `ACTION_APPLICATION_DETAILS_SETTINGS`）；单飞 `aria-busy`、false/抛错行内错误可重试、返回不读/不刷新本行状态；不新增契约/桥/权限读取。`networkGuide` 前往设置沿用 `openAppSettings("network")` 并落同一页面。
   - **统一检查不含权限设置列表页（最终定稿）**：旧 `permissions` 四行页、继续按钮、相关事件/文案/测试全部删除；统一检查流程、通知系统弹窗与 `networkGuide` 口径见 `permission-redesign-ui-20261222.md` §3–§8。麦克风/相机/相册不在登录后统一检查申请，只在真正使用时触发系统授权。
   - **i18n 二态键**：统一通用二态键（可复用/新增 On/Off），移除 UI 行对 `permission.status.*` 的渲染使用。
   - 只渲染当前平台支持且已实现原生桥的行；不适用项隐藏；不渲染占位/死按钮。
   - **行结构**：左 28×28 无底色无边框图标槽（22px 线性内联 SVG，`opacity: 0.56`，无 emoji）+ 权限名（14/650）；仅网络行有名称下 12px 副文案；右侧 13px 普通状态/动作文字（muted 状态或 accent-ink 动作/管理），不换行；可操作行尾部 chevron；行间分隔线由 `::after` 绘制并左起 51px（12px 行内边距 + 28px 图标槽 + 11px 间距，与权限名左缘对齐）；**普通权限行无用途/动作副文案**；无胶囊、图标状态、彩色强调、虚线框；行内无 switch。整行热区 iOS ≥44pt / Android ≥48dp，行高 ≥64，间距 ≥8。
   - **状态与动作映射**：所有权限行显示二态但动作仍按内部状态（见上）；网络行无状态；`limited` 仅契约兼容，不渲染（通知/麦克风/相机内部 limited 如出现按已开启显示，Face ID 仅 granted 为已开启）。
   - 进入页面只读（`getPermission("notifications" | "microphone" | "camera" | "faceId")` / `pushStatus()`；不查网络/相册），不自动弹系统框/D31 弹层；从系统设置返回或回前台自动重检刷新（网络行除外）；行就地刷新并短暂中性确认；功能入口跳设置返回且已允许后继续原待办（语音不自动开始录音）。
2. 页面只有 appbar + 一张权限卡片；无顶部说明、底部 footnote、分组标题/计数；无相册行及旧相册说明文案；无旧网络只读说明/旧相册说明文案/cellularData 文案。页面标题 `settings.permissions`；`permission.notifications` zh「新消息通知」；所有权限行二态与网络行新键见 UI 文档 §5。统一检查已处理系统通知授权后，聊天列表不再重复弹 D31 强/弱提示；D31 强/弱提示保留且通知请求不绕过门控。
- **平台事实与深链**：iOS 通知 → 系统通知设置（iOS 16+，旧版回退本应用设置）；相机/麦克风 → 本应用设置页；网络行/`networkGuide` → `openAppSettings("app" | "network")` 落 Keel App 设置页；Face ID → Lock & password；相册不占行、系统选择器无跳转；禁用私有 URL，不承诺单权限深链。Android 通知 → 系统通知设置；相机/麦克风 → 应用详情页；网络行/`networkGuide` → `app`/`network` 落应用详情页；无 Face ID；相册不占行。契约 `AppSettingsTarget = "app" | "notifications" | "network"` 不扩展；`PermissionKind.cellularData` 暂留但 UI/壳停用；不新增契约/桥。
- **统一检查额外规范、使用中权限、无障碍、文案与验收**：见 [`permission-redesign-ui-20261222.md`](permission-redesign-ui-20261222.md) §3–§8；D32 token、浅深色 ≥4.5:1、状态不只靠颜色、Dynamic Type、reduced-motion、内联 SVG、不仿绘系统弹窗/设置页保留。
- 术语：`packages/ui/src/i18n.ts` 的 `duress*` 键保留内部命名，面向用户中文统一「自毁密码」、英文 `Self-destruct password`；随实现批更新断言。

---

## 7. 首启流程

### 7.1 步骤与可跳过项

> **2026-12-22 权限重设计覆盖（用户口述定稿，设计定稿）**：本节旧 iOS 引导期一次性「开启网络访问」说明卡与 `cellularData` 判定**废止**。引导期（创建/导入）全程不弹任何权限提示、不做权限检查；输入法触发的系统网络请求不管；创建/导入成功后默认进入空聊天列表；首次进入聊天列表做一次统一权限检查（无自定义权限列表页；`GET /v1/health` 两遍 + 失败时直接系统通知弹窗 + 仍失败才「开启网络访问」界面；麦克风/相机/相册只用时弹系统框），详见 [`permission-redesign-ui-20261222.md`](permission-redesign-ui-20261222.md)、[`permission-redesign-20261222.md`](permission-redesign-20261222.md) 与高保真 [`permissions-hifi-20261220.html`](permissions-hifi-20261220.html) 第 0 节。下表与后续旧条款中的「iOS 首次另计一次性说明卡」等表述保留为历史。

| 步骤 | 内容 | 操作数 | 可否跳过 |
|---|---|---|---|
| 1 条款与创建/导入 | ToS、Privacy、Community Guidelines（行内链接）+ 数据使用说明；Create new identity / Import recovery phrase，二者均不预选。**2026-12-22 最终口径（覆盖旧 iOS 一次性说明卡）**：点选创建/导入直接进入本地流程，不展示任何网络说明卡、不做权限检查 | 勾选（1）+ 选择（1）；Android 点选即进入第 2 步，无 Continue；链接另计 | **不可跳过** |
| 2 助记词（创建） | 展示 12 词 →（可选 Copy）→ 抄写确认 → 校验 3 个位置 | “I wrote it down”（1）+ 3 次选择 + Continue（1）；Copy 可选、非阻断 | **不可跳过** |
| 2 助记词（导入） | 输入/粘贴 12/15/18/21/24 词 | 输入/粘贴 + Continue（1） | **不可跳过** |
| 3 本地密码 | 设置 + 确认；最少 8 位，不校验字符类型与大小写 | 输入 + 确认 + Continue（1） | **不可跳过** |
| 4 完成 | Done 页：地址（KL 前缀）+ 昵称输入（必填，1–24 字符，trim 后非空）；头像不问，默认由地址派生；不显示二维码、YOUR IDENTITY 徽标或语言/生物识别提示 | 输入昵称 + Start（1，昵称有效前不可用）；Back 回第 3 步（1，仅纠错） | 无 |

- 首启总计：创建约 9 次交互、导入约 5 次（不含输入文字与系统权限弹窗）；不插入功能介绍、tour、tooltip 轮播。
- 第 1 步不预选 Create 或 Import；点 Create 或 Import 直接进入第 2 步，没有 Continue。**2026-12-22 最终口径（双端一致）**：引导期全程不弹任何权限提示、不做权限检查、不调用探针；旧 iOS 一次性说明卡（`OnboardingNetworkPrompt`）与 `cellularData` 判定已废止。创建/导入成功后默认进入空聊天列表，首次进入触发统一权限检查（无权限列表页；详见 [`permission-redesign-ui-20261222.md`](permission-redesign-ui-20261222.md)）。
- 第 1 步把条款勾选与年龄说明放在底部，两张身份选项卡在上；未勾选时点卡弹同意框，确认后自动勾选并继续，取消则就地提示。
- Done 页显示地址（KL 前缀）与昵称输入；另有一行「头像可以之后在设置里更换」的极简说明，不做引导；不显示二维码、YOUR IDENTITY 徽标或其他身份操作。
- Done 页提供 Back 返回第 3 步本地密码页，保留已输入的两个密码字段（仅用于纠正输入错误；2026-12-16 用户确认）：若修正密码后 Continue，经 `vault_change_password` 以已提交密码为旧密码、新输入为新密码应用；失败留在第 3 步并提示，不静默丢弃。
- Done 页昵称必填（2026-12-16 用户拍板）：1–24 字符，前后空白裁掉，纯空白与控制符无效；昵称有效前 Start 不可用。提示分三处而不弹层：标签写 `Your name (required)`；字段下常驻 `Contacts will see this name.`；空态在 Start 按钮上方显示 `Enter a name to start.`。超长时字段下改为 `Use 24 characters or fewer.` 并用 signal 色；含控制/不可见字符时改为 `Remove invisible characters.`（zh「请去掉不可见字符。」）并用 signal 色与 `aria-invalid`。输入框带 `aria-required="true"`。Start 时经 `profile_set` 写入（本地 SQLite、不触网、best-effort，失败不阻断）。
- 头像不在首启询问：默认由地址从 144 个预置素材中确定性派生，用户可在 Settings 更换；不新增首启步骤。
- 老数据没有昵称时（正常新用户走不到），所有名称显示位置回退短地址（`shortAddr`：前 12 字符 + `…` + 后 5 字符）；不再使用「你 / You」或「匿名用户」。
- Done 页与账号页一致：地址以界面大写展示（canonical `kl1…`，连续等宽不分组）；二维码只在 Settings → 账号页查看；账号页 Copy、二维码与协议字段均为同一 `kl1…` 地址（canonical 小写，界面大写）；品牌前缀与协议前缀重合。
- Done 页不显示语言与生物识别提示；这些能力只在 Settings 内；不在首启收集生物识别。
- 首启第 1 步同时展示数据使用说明（2026-12-07 已确认）：放在条款勾选上方，用一句 12px 说明写清收集了什么（聊天地址、昵称、头像、消息元数据、推送令牌）、给谁（自有中继；允许通知后推送令牌与平台发自有中继，仅用于通过 Apple Push Notification service（iOS）或 Google Firebase Cloud Messaging（Android）投递通用提醒）、为什么（投递消息与通知）、保留期（7 天或送达即删）；确认前不发起与身份无关的外部请求。
- 通知权限不在首启引导过程中强制弹出，也不在首次进入 Settings 或 App permissions 时弹框（**2026-12-07 已确认**；**2026-12-23 统一检查口径**：新建/导入身份成功后首次进入 Chats 的统一检查 `notify` 按 §6.4 在未询问且可请求时直接自动触发系统通知授权弹窗，不属于引导期弹框；2026-12-20 收敛：未允许时按 §6.4 走 D31 门控请求或跳系统设置）；core/壳自动同步路径（含 `pushStatus` 读取、强/弱提示展示）不弹系统框；统一检查 `notify` 也是经 D31 门控 `pushPrompt.setEnabled(true)` 触发。core 提供推送命令时，按 §2.17：强推荐（无 pending 引导标记的运行期/兜底路径）底部弹层每安装最多 1 次、主按钮走 D31 门控 `pushPrompt.setEnabled(true)` → `push_set_enabled`（未询问时由门控路径发起系统权限请求，不绕过门控直调 `requestNotificationPermission`），失败显示 `enableFailed`；次按钮/遮罩/返回只关闭并计第 1 次忽略 + 7 天冷却。弱提示在首次成功发/收消息与 App permissions 页出现，非模态、可关闭、不拦路，共用冷却/忽略次数/会话额度；undetermined 主按钮走 D31 门控，denied iOS 只给 Open Settings，Android 冷却结束可重试（D31 门控）+ Open Settings。设置内唯一手动入口为 Settings → App permissions（仅 Notifications 等系统权限行；页面不设应用级通知开关或分区）；能力缺失时不弹强/弱提示、系统权限行只读/回退（例外：统一检查 `notify` 与 App permissions 通知行在推送能力缺失时按 §6.4 于本机未询问且可请求时回退 `platform.requestPermission("notifications")`）。
- 条款、隐私、社区准则文本随包内置；首启不发起与身份无关的外部请求。**2026-12-22 最终口径（覆盖旧 iOS 一次性说明卡/探针例外，历史条款已废止）**：引导期（创建/导入身份）双端全程零权限提示、零权限检查、不发起 `core.networkProbe()`；旧 `OnboardingNetworkPrompt` 说明卡与 `cellularData` 判定废止；创建/导入成功后默认进入空聊天列表，首次进入执行统一权限检查（无权限列表页；两次 `GET /v1/health` + 失败时直接系统通知弹窗 + 仍失败「开启网络访问」界面），详见 §6.4/§7.1 与 [`permission-redesign-ui-20261222.md`](permission-redesign-ui-20261222.md)。历史口径（2026-12-09）：引导期零网络、零权限申请。
- 年龄：分级 17+，首启不做年龄自述，只保留 “You must be 17 or older.”（2026-12-07 已确认）。

### 7.2 助记词抄写与校验

- 创建：12 个词一次性展示，按 3 列 × 4 行或 2 列排列，带序号；不做“点击逐个揭示”，避免把关键信息藏在手势后面。
- 复制（2026-12-08 用户确认）：词表下方、“I wrote it down”上方提供次按钮 **Copy**；点击把 12 词按顺序以单个空格拼成一行写入剪贴板，并弹非阻断 toast：「Copied. Don't paste it into chats, email, or notes — other apps can read the clipboard.」。不遮罩、不打断流程、不改变抄写确认；平台允许时 60 秒后尝试清空剪贴板（尽力而为，不作为验收阻断项；原型不做定时）。导入页保持粘贴。
- 抄写确认：一个 “I wrote it down” 按钮，不要求用户输入全部词；点击后进入校验。
- 校验：随机抽取 3 个位置，要求从 4 个选项中选出正确词（或输入）；错误时指出位置并允许重试，不显示正确答案；不设倒计时。
- 校验通过后不可返回修改助记词；允许返回重新查看（需再次确认），但不提供“跳过校验”。
- 导入：粘贴/输入自动按空白分词，兼容 12/15/18/21/24 词；不做 OCR 拍照导入；错误词通过错误行列出位置（如「有词不在恢复短语词表中（第 3、7 个词），请检查拼写。」），不自动纠错。
- 导入页（2026-12-16 定稿；2026-12-30 更新）：lede 只写 “Paste or type your recovery phrase.”，词数要求放在字段下常驻 helper：空为 “12, 15, 18, 21 or 24 words”；非法计数显示 “13 words · 12, 15, 18, 21 or 24”；合法显示 “12 words ✓” 并用 signal 色。**2026-12-30 起** textarea `#keel-import-words` 默认两行（`rows={2}`）并随输入自动增高（`height: auto` → `scrollHeight`、`overflow: hidden`、无聚焦内嵌环），不再固定 160px 高；点击字段在 iOS / Android 弹出与 New chat 地址框相同的原生粘贴卡并锚定光标（程序化聚焦不弹卡），粘贴仍走受控 `onChange`，不另设 Paste 按钮。空提交报 “Enter your recovery phrase.”，词数不符报 “You entered 13 words. Use 12, 15, 18, 21 or 24.”（1 词用单数），输入时清除旧错误。错误行 `role="alert"`，字段带 `aria-invalid`/`aria-describedby`，报错后焦点回字段（不触发粘贴卡）。
- 导入页隐私：字段下注明短语只保存在本机；离开导入分支（回第 1 步或改选创建）清空内存中的短语，经第 3 步 Back 回来仍保留已输入内容。
- 助记词、密码、私钥、token 不进入日志；预览期保留现有 FLAG_SECURE（不额外新增截图限制；复制已提供主动备份通道，系统截图会进入相册/云同步/最近任务缩略图；2026-12-08 用户确认）。iOS 等价保护在阶段 2/3 补齐。

### 7.3 审核演示模式的进入方式

- 演示包在构建时启用 demo 数据；首启完成后自动进入带示例数据的 Chats，顶部显示 **“Demo”** 标识。
- 演示模式的重启与重置只通过内部调试入口提供，设置根页与关于页**不设 Demo 分组或行**（2026-12-15 用户确认）。
- 演示模式不使用隐藏手势/隐藏入口；正式包不显示示例数据。
- 审核需要的页面全部可在演示包内 3 次点击内到达：首启、会话、举报、拉黑、设置、删除账号、会员。
- 演示数据不包含真实地址、真实消息或真实令牌。

---

## 8. 明确非目标

**交互非目标：**

- 不做隐藏手势（三指、摇晃、力度按压、绘制手势）；双击仅限图片预览 1x/2.5x 缩放，不做双击点赞。
- 不做需要学习的手势；长按用于消息上下文菜单与会话行底部动作面板（2026-12-22），均有桌面右键/键盘/屏幕阅读器等价入口。
- 不做多层菜单；任何菜单不再展开第二个菜单。
- 不做每屏多个主按钮；每屏最多一个 Primary 动作。
- 不做汉堡菜单、二级抽屉、More tab、悬浮按钮。
- 不做 Slide-to-delete/滑动拉黑/滑动忽略好友/滑动归档；会话列表仅左滑四动作且删除必须确认弹层（2026-12-22）；不做下拉刷新，下拉仅重拉资料缓存的例外见 2.12（2026-12-10 Q7）。
- 不做弹层套弹层。
- 不做同一个动作在三个地方重复（合规要求的举报入口除外）。
- 不做首启 tour、tooltip 轮播、功能引导页。
- 不做游戏化、签到、积分、成就。
- 不与系统手势冲突；iOS 左缘返回由壳侧普通 `UIPanGestureRecognizer` 挂 `WKWebView.window` 实现（delegate 仅放行左缘起点 ≤20pt、单指右向水平占优，满足阈值后经 guarded trigger；仅 D36 允许页 enabled），最小范围覆盖会话详情、新建会话、设置子页，明确排除媒体查看器和其他横向手势界面。

**产品非目标（首期）：**

- 公开资料页、个人简介（待产品确认）；头像取随包预置池 id（服务端按账号存所选 id），不引用外部图片 URL；昵称与头像联系人可见（2026-12-07 已确认）。
- 已读回执、在线状态、正在输入。
- 贴纸/GIF 商店、表情包市场。
- 主题皮肤、会话壁纸（浅色主题见 §2.16，2026-12-18 拍板首期实现）。
- 群聊、频道、实时音视频。
- 消息搜索、通讯录上传、手机号/邮箱匹配、用户名搜索。
- iOS 站外购买引导、网页购买入口、隐藏功能、远程下发 UI 或代码。

---

## 9. 合规入口的交互落点

所有入口必须可见、不可隐藏，审核版本可用；沿用同一套列表/按钮/弹层，不做“合规专区”。

| 合规项 | 路径 | 点击预算 | 状态 |
|---|---|---|---|
| 举报地址（会话菜单） | 会话 → `⋯` → Report conversation → 选分类 | 3（会话已打开）/ 4（从 Chats） | 阶段 3 已落盘（2026-12-25；测试通过；Rhea PASS） |
| 举报地址（消息请求卡） | Chats → Message requests → Report → 选分类 | 4（从 Chats）/ 2（已在 Requests） | 阶段 3 已落盘（2026-12-25；测试通过；Rhea PASS） |
| 举报分类 | spam / harassment / csam / other（四类同等，仅记录） | — | 阶段 3 已落盘（2026-12-25；测试通过；Rhea PASS） |
| 本地内容过滤 | 请求卡片命中内核 `request.filtered`（单源关键词/域名表，TS/Rust 共用 25 向量）后折叠，提示 “Possible spam or harassment”，提供 Show / Report / Block；过滤表随包内置、内核计算 | — | 已实现（v1 条目 2026-12-15 定稿；2026-12-26 v16 单源化并补 `previewMessageId`/延迟预览） |
| 举报处置 | 不同举报人去重累计：3 人禁言 24h、禁言期内 5 人永久封禁；到期惰性清零 + 每日 cron（`17 3 * * *` UTC 03:17）；对外通用限流，不暴露原因 | — | 阶段 2 服务端已落盘（2026-12-25；9 files/199 tests passed；Cloudflare PM 复审 PASS + david 评审 PASS with notes（N1/N2/N3 已闭合；非阻塞 notes 不阻断）） |
| 举报回执 | 显示编号与受理时间 + `report.receiptNote`；不承诺结果 | — | 阶段 3 已落盘（2026-12-25；测试通过；Rhea PASS） |
| 拉黑 | 会话顶部菜单 → Block → 确认 | 4 | 未开始 |
| 解除拉黑 | Settings → Blocked accounts → Unblock | 3 | 未开始 |
| 条款/隐私/社区准则 | Settings → Help & legal 组内条目；首启第 1 步 | 2 | 未开始 |
| 删除账号 | Settings → 账号卡 → 账号页 → Delete account → 密码/勾选/确认；默认只清本地，在线可选删服务端 | 6 + 密码（+1） | 未开始 |
| 恢复购买/续买 | Settings → Membership → Restore / Buy | 3 | 未开始 |
| Support / Abuse 邮箱 | Settings → Help & legal | 2 | 待运营 |
| CSAM 零容忍 | 社区准则正文 + 举报分类 + Help 页说明（首屏不展开）；四分类同等自动处置，不保留证据 | — | 未开始 |
| 审核演示模式 | 演示包顶部 “Demo” 标识；重启/重置走内部调试入口，不进设置 | — | 未开始 |
| 产品边界说明 | 首启条款 + Settings → Help & legal → About Keel → What Keel is | 3 | 未开始 |
| 年龄分级/年龄自述 | 17+；不做首启年龄自述 | — | 已确认 |

- 举报入口为两处应用内路径（会话菜单、请求卡）+ 设置内 Abuse 邮箱，共用同一表单与同一提交接口；消息菜单不含举报动作（无 Report），不再有消息级举报或证据入口。
- 拉黑只保留一个主入口（会话顶部菜单，请求阶段 Reject/Block 同义）；解除在会话菜单与设置黑名单页均可，立即生效、无冷却。
- 账号删除与自毁口令在交互上严格区分：前者显式、可展示进度、默认仅本地并可选择含服务端；后者静默、仅解锁时触发、仅本地。
- 举报失败必须明确提示“未提交”，不伪装成功；离线时可保留表单内容，恢复网络后由用户重新提交。禁言/封禁不新增页面或原因文案，外发失败沿用通用发送失败文案。

---

## 10. 无障碍与国际化（交互层）

- 每个手势动作都有非手势等价入口：消息菜单支持桌面右键、键盘 Context Menu、屏幕阅读器自定义动作；扫码之外始终可手动输入地址。
- 键盘：Tab 顺序跟随视觉顺序；Enter 激活；Esc 关闭弹层；不设键盘陷阱；焦点在弹层打开时进入弹层，关闭后回到触发元素。
- 屏幕阅读器：图标按钮有标签（返回、Lock now、会话菜单等）；Chats 页头的 `+` 主操作带 `aria-label="New chat"` /「新建聊天」、`aria-haspopup="dialog"`、`aria-controls="chats-new-menu"`、`aria-expanded`（2027-01-02 起打开 `+` 菜单）；`+` 菜单为 `.sheet-wrap[role="dialog"][aria-modal="true"][aria-labelledby="chats-new-menu-title"]` + `.dock-group[role="menu"]` + 两个 `button[role="menuitem"]`，关闭 ghost 带 `data-native-close`，`useDialogFocus` + `useMenuKeyboard`（`[role="menuitem"]`）提供初始焦点（首项我的信息）、Tab 陷阱、roving tabindex、↑/↓/Home/End 与 Esc 关闭回焦，遮罩点击关闭（新增 `onClick`，仅 `event.target === event.currentTarget`），菜单开合并入 `modalOpen` 使底层 `inert`；「添加对方」/「我的信息」页头返回箭头有 `aria-label="Back"`，本人地址拦截块 `.new-chat-self` 为 `role="alert"` 且不置 `aria-invalid`（`aria-describedby` 指向 `keel-new-address-self`）；消息朗读发送方/时间/状态/是否加密/附件类型；锁定页不朗读内容；举报表单的分类、Also block、回执可朗读。
- 动态字号放大到 200% 时，操作顺序与点击路径不变；不因文案变长增加步骤（设计目标；当前 iOS 系统字号 Dynamic Type/accessibility-large 实测像素不变，固定 px + `text-size-adjust:100%` 属既有实现，记为已知可访问性债务，见 §13.1.1 裁定）。
- 语言：跟随 OS locale，由 shell 通过 `core_init.locale` 传入；en 回退，zh-Hans 随系统；OS 变化下次启动/应用重建生效，不做应用内即时切换。
- 英文与简体中文按 130% 文案膨胀验证：**文案膨胀/布局 130% 以溢出不截断、操作位置不位移为准**；**系统字胀缩放（Dynamic Type/accessibility-large）未覆盖**——固定 px + `text-size-adjust:100%` 为既有实现，记为「iOS 已知可访问性债务，不在本批修」；按钮/标签/设置行不得因翻译改变操作位置。
- 不只靠颜色传达状态；错误、离线、锁定、未读都有文字或形状。
- **Chat Quiet Dock 弹层与菜单（2026-12-17）**：`sheet-dock` 弹层（阶段 1 已落码 Attach photo、Conversation、Message；阶段 2 已落码 Report / 回执，Contact 按裁定保留整页）与 Block 确认框接入 `useDialogFocus`（初始焦点、Tab 陷阱、Esc 关闭、关闭后焦点回触发元素），具 `role="dialog"`、`aria-modal="true"`、`aria-labelledby`；MediaViewer 已接入 `useDialogFocus` 与 `aria-labelledby="viewer-title"`；菜单型面板（Conversation、Message、Attach 等）接入 `useMenuKeyboard` 方向键导航，支持 `menuitem` / `menuitemradio` / `menuitemcheckbox`；Disappearing messages 面板（2026-12-17 入口迁移至 Settings → Security，原型与实现同步）接入 `useDialogFocus` + `useMenuKeyboard` + system back，选项用 `role="menuitemradio"` + `aria-checked`；其余选中态用 `aria-pressed`（Also block、选图行、语音路由），不只靠 ✓ / 颜色；提交中禁用可改输入的控件（ReportSheet 提交中同时禁用 Close，并锁定 Escape/系统返回，Escape/系统返回不关闭面板）；错误 `role="alert"`，回执 / 提交中 / Toast `role="status"`。
- **消息内地址/链接（2026-12-25 草案）**：行内 token 为 `<button type="button" role="link">`（不做 `<a href>`），可访问名使用消息中的完整原始候选；确认面板接入 `useDialogFocus`（默认初始焦点 `Cancel`、Tab 陷阱、Esc/系统返回关闭、关闭后焦点回触发 token、遮罩不关闭）；链接面板同时可朗读完整 host 与完整 URL（IDN punycode）；完整地址/URL 等宽可换行且 130% 不截断；面板内 `.message-link-value` 可手工选择/系统 contextmenu，消息气泡仍不可选；Copy 成功关闭面板并显示 `role="status"` Toast，Copy/Open 失败保持面板并就地 `role="alert"`、保留 Copy 兜底（不自动复制/不自动重试）。
- **延迟解密信封（2026-12-26，v16）**：信封是单一 `<button>` 或不可用时的静态 `<div>`，无嵌套交互；可访问名由 `aria-label` 给出方向（收到/发出或请求卡预览）+ 状态（忙碌/错误），内层视觉文案 `aria-hidden`；`aria-busy`/`aria-disabled` 覆盖 busy 防重复；错误/不可用以文字+图标/样式区分，不只靠颜色；`MessageBodyGate` 常驻 `role="status" aria-live="polite"` 播报已显示/可重试失败/不可用；键盘 Tab 可达，Enter/Space 与点按等价；揭示成功后焦点移到 `.msg` 气泡（回退行）；请求卡揭示后焦点移到引文容器（`tabIndex=-1`）；spinner 延迟 120ms 且 `prefers-reduced-motion: reduce` 下取消动画与过渡；信封不向无障碍树暴露正文、媒体类型、附件名或 caption。设置开关为 `role="switch"` + `aria-checked` + `aria-busy`，`aria-describedby` 关联说明与错误文本；读取失败/保存失败错误用 `role="status"` 文本播报。
- **触控热区与动效（Chat Quiet Dock，P2）**：iOS ≥44pt / Android ≥48dp；`.icon-btn` 视觉 32×32，默认 `::after inset:-7px` 命中 44×44，`html.keel-platform-android` 下 `-9px` 命中 48×48；`.composer-plus` 视觉 38，默认 `-4px` 命中 44，Android 平台类下 `-6px` 命中 48；`.composer-mic` 视觉 44×44，Android 平台类下 `html.keel-platform-android .composer-pill .composer-mic::after { inset: -2px }` 命中 48×48；Android 平台类由 `KeelApp.tsx` 依 `platform.kind` 注入，不再分平台豁免；send 44；紧凑控件（`profile-row > .secondary`、`settings-address-head .secondary`、`profile-actions > button`、`.report-check` 整行、`.report-category`、`.new-messages`、`.load-earlier .secondary`、`.msg-retry`、`.ghost`、`.req-actions button`（44px，Android 48px））补齐 44/48 命中区；`rec-dot` 脉冲、spinner、sheet 过渡在 `prefers-reduced-motion: reduce` 下关闭或即时完成；`rec-panel` / `composer` / `sheet-dock` / Attach 系 sheet 与 `.viewer-notice` 底部安全区让位（历史口径：2026-12-16 当时按 `max(var(--keel-env-bottom), var(--keel-nav-safe-bottom, 0px))`；2026-12-18 D29 `233b959` 已收敛为单轨 `var(--keel-safe-bottom, 0px)`，见 §2.14），Contact 备注编辑时输入框保持在键盘之上。
- RTL 预留：使用逻辑方向，手势与返回方向按系统镜像；首期不实现 RTL 语言。

---

## 11. 审核演示与商店截图（交互清单）

- 演示包覆盖的操作：首启四步（条款与创建/导入、助记词、密码、Done 昵称/地址）、资料页（头像/昵称）与账号卡 Plus/Free 小徽标、添加联系人、消息请求接受/拒绝/举报、会话菜单举报地址、拉黑/解除、删除账号、恢复购买/提前续买、图片与语音（含非会员会员门槛说明弹窗、发送失败重试）、系统权限四态与去设置返回、系统语言、条款/隐私。
- 商店截图页面：首启（条款/创建或导入/助记词/密码/Done 昵称/地址）、Chats（含页头 New chat、请求入口、未读与 Pending）、New chat（Step 1 Find address → Step 2 Send message，含 Step 1 底部分享替代块）、会话、图片预览/图片气泡/语音条、App permissions（各组状态行）、举报表单、拉黑确认、Settings（账号卡：头像/昵称/Plus 或 Free 小徽标 + 4 组正式口径）、Account（头像/昵称/地址/二维码）、Lock & password、Change password、Delete account、Membership、Settings（Help & legal 组）、About。
- 每张截图展示真实可操作的界面；演示数据带 “Demo” 标识；不含真实地址/消息/令牌。
- 审核备注说明：E2E、服务端不可读、举报为地址级且仅记录分类（不收集消息内容/ID/明文）、禁言或封禁表现为通用发送失败、拉黑即时生效且双向拒发、解除立即生效、演示数据仅本地。
- 状态：演示模式未开始；截图未开始。

---

## 12. 与产品、契约的一致性

- 锁状态只来自 `app-locked` / `soft-locked` 事件与 `VaultStatus`；UI 不自行合成锁定状态。
- 软锁：固定 2 分钟，不开放配置；仅在已启用生物识别、设备生物识别为强（Android Class 2 不计）且未启用自毁密码时存在。移动端后台满 2 分钟，返回时要求生物识别；未启用或设备不支持则直接进入；不清理内存密钥、只遮罩与清 UI 明文。
- 硬锁：默认 1 小时，设置内可改 15 分钟 / 1 小时 / 4 小时（`autoLockMinutes`，默认 60），不可关闭；锁屏、手动锁定、进程死亡、到期触发；软锁状态下继续后台满硬锁时长升级为硬锁。
- `bio-invalidated` 只触发“重新验证密码并重新登记生物识别”；`push-wake` 只触发拉取/本地查找提示（可选 `messageId`，不携带内容/发件人/地址/token，不展示不日志）。
- 自毁密码与正常密码同一解锁界面、同一加载时长；不提示销毁；触发后回到 onboarding。
- 语言：shell 读取 OS locale，经 `core_init.locale` 传入 Rust core；UI 不提供语言设置，也不在应用内即时切换。
- Done 与账号页均以界面大写展示完整地址（canonical `kl1…`，连续等宽不分组），复制、二维码与协议字段使用同一 `kl1…` 地址；品牌前缀与协议前缀重合。
- 昵称与头像随消息携带（加密内层 `n` / `a`），联系人可见；头像取随包内置的 144 个预置素材 id，由服务端按账号存储所选 id，不做上传、相册、拍照或外部图片 URL；隐私披露包含昵称和头像。
- 账号删除默认只清本地；联网可选删服务端，签名提交先于本地擦除；离线只清本地。
- 阶段一媒体（图片/语音）：客户端压缩/转码，服务端只存密文；媒体与消息同一 7 天 TTL，接收方 `media_ack` 后服务端删除。媒体契约 v3 已于 2026-12-07 冻结并已进契约（`media_upload` / `media_download` / `media_ack` / `media_cancel`），core/服务端已实现（S6，2026-12-12）；`CONTRACT_VERSION` 以 [ipc-matrix](../contract/ipc-matrix.md) 为准（2026-12-16 起为 5），原型只演示 UI 状态。
- 非会员发送媒体由服务端拒绝（`membership_required`）；客户端入口先做本地判定、可见但禁用，不进入选择器或录音；点击统一打开会员门槛说明弹窗（iOS FREE 显示说明 +「查看会员方案」→ 关闭弹窗 → 设置 Tab 会员页 /「暂不」；Android/桌面同文案 + `androidNote`/`desktopNote` + 单一「关闭」，无购买/恢复/价格/跳会员页），弹窗不加载商品、不发起购买/恢复；接收媒体不受限制。
- 权限由系统持有：相册两端用系统照片选择器（PHPicker / Android Photo Picker）无需相册权限，不占权限中心/统一检查页行、不请求整库权限；相机/麦克风为系统权限，通知经 D31 门控申请；App 只读真实状态、由用户手势触发请求，被拒/受限后按平台打开本应用设置页/应用详情页（iOS 通知 16+ / Android 通知可打开通知设置页）；不承诺直达相机/麦克风开关，不使用私有 URL，不程序化改开关；权限中心含无状态网络跳转行（Q9）且所有权限行统一二态已开启/未开启；统一检查无自定义权限列表页、不申请麦克风/相机/相册；返回前台重检并继续待办动作（2026-12-20 架构师口径 + 2026-12-22 最终定稿）。
- 推送通用：无内容、无发件人、无类型、无条数、无会话 id；UI 不展示推送内容预览（首期）。
- 会员绑定地址；商品为自动续订订阅：3 个月 US$105.99 / 12 个月 US$359.99，到期自动续订，可随时在商店订阅管理中取消，取消后当前周期内权益保留至到期。iOS 走 StoreKit、Android 走 Play Billing 订阅商品；Web/桌面不提供购买入口；Restore 与 Manage subscription 仅在 App Store / Google Play 可用；entitlement 以服务端为准；不在任何平台引导站外购买。
- 首期单设备；新设备导入助记词接管身份，旧设备被登出；不做历史同步。
- 导出只提供恢复短语（助记词），位于账号页 DANGER ZONE 首行；导出钱包私钥（主私钥）已彻底删除，不单独导出通信私钥；导出需再次验证密码，保持 `FLAG_SECURE`/预览保护、60 秒自动隐藏与显式/敏感退出及剪贴板 60 秒清理口径（详见 [导出恢复短语 UX](export-recovery-phrase-ux-20261221.md)）；禁截图/日志/崩溃报告/错误上报输出助记词、私钥、密码、token。
- 事件 payload 与错误文案不得包含密钥、助记词、token、完整地址。
- 未读出现在 Chats tab、行内数字与（2026-12-24 起）iOS 应用图标数字角标（Android 不写角标；iOS 前台权威 + 后台 NSE 本地账本，推送 payload 仍不含内容、发件人或会话 ID，仅通用唤醒 + 可选 `mid` 与条件 `aps.mutable-content`）。
- 未接受请求不进入主会话列表；只有接受后才出现在 Chats；首条请求不可取消。
- 会话列表不显示任何消息内容、片段或投递/已读状态（`Pending` 请求徽标保留）：有未读显示 “New message / 新消息”，无未读只显示时间。请求页在接受前展示首条消息内容（自动解密开启时 `preview` 优先、缺失回退 “New message request / 新消息请求”，2026-12-11；关闭或设置读取失败时改为紧凑加密信封，Show/点按揭示后展示；2026-12-26 v16），过滤折叠态不展示内容。未读计数与时间来自本地缓存，不写磁盘明文；锁定状态下不显示列表内容。
- **延迟解密一致性（2026-12-26，v16）**：`Settings.autoDecryptMessages` 默认开启；关闭或设置读取失败时 `message_list` 只给 `sealed: true`、无正文/附件，`conversation_list`/`conversation_summary` 省略 `lastPreview`，`request_list` 仅按开关返回或省略 `preview`；逐条揭示只能经 `message_reveal`，明文只存 JS 进程内存 LRU（1,000 条），不落盘、不写日志、不进缓存统计；`MessageBodyGate` 为唯一显示决策点；请求卡 `filtered`/`previewMessageId` 由内核填写（单源关键词/域名表 25 固定向量）；设置文件非法值失败关闭且不重写，仅显式保存 `autoDecryptMessages` 可恢复；信封态不渲染 `.msg`、无菜单/媒体/内容泄漏。
- **导航与词表一致性（2026-12-16 用户确认；2027-01-02 入口收敛）**：移动端 bottom tab 只有 Chats / Settings；Chats 页头 `+`（`aria-label` `New chat` /「新建聊天」）打开 `+` 菜单（`My info` /「我的信息」、`Add someone` /「添加对方」）；「我的信息」页标题 `My info` /「我的信息」，「添加对方」Step 1 标题 `Add someone` /「添加对方」、Step 2 标题 `Send request` /「发送请求」，地址框 `aria-label` 为 `Their Keel address` /「对方的 Keel 地址」，拦截块按钮 `View my info` /「查看我的信息」（不再使用 `Share your address` /「分享你的地址」、`New` / `New contact` / `Start chat` 词表）；首条消息按钮为 `Send request`，请求入口为 `Message requests`，等待态说明使用 “Request sent — waiting for acceptance.” 并说明对方接受后才能继续发送或添加媒体。
- **地址展示面约束（用户级严格口径；2026-12-21 联系人页定稿方案 A 放宽一处；2026-12-25 消息链接例外；2027-01-02 我的信息页）**：全应用只有账号页、首启 Done（既有例外）、联系人页地址卡（对方地址）、消息链接相关表面（消息正文/媒体 caption 中的完整地址 token、地址确认面板、New chat 预填地址框）及我的信息页（本人二维码 + 本人完整地址，可复制/保存二维码）展示完整地址；Chats 空态不展示完整地址或二维码；「添加对方」页内不再展示本人二维码/地址/复制卡；上述消息链接表面之外的 ReportSheet、Conversation 身份卡与消息请求卡同样不展示完整地址，统一昵称 + 短地址（无昵称仅短地址）；联系人页身份头部只显示头像 + 昵称（无昵称以短地址作名称回退），完整地址只在独立地址卡展示；`Copy address` 复制规范小写完整地址 `kl1…`（`copyAddressText(address)`，全应用统一）。
- **原型语言口径（2026-12-17 Chat Quiet Dock；原型文件已于 2026-12-20 删除，留档）**：`prototype/index.html` 当时为英文单语高保真设计稿（`lang="en"`）；zh-Hans 不在原型维护，以共享文案表（`steven-chat-copy-and-secondary-review.md` §1）及 Chat 实现批 `i18n.ts`（en + zh-Hans，无漏键）为准。
- **页头/返回一致性**：Chats、Settings 根页无返回箭头；New chat、CH-02 会话、CH-01 消息请求与所有 Settings 子页都有真实返回箭头；原型与共享 UI 使用同一套页头结构（详见 §1.1、§13.1）。
- **Settings 四组（2026-12-16 用户确认；2026-12-20 权限中心收敛）**：Membership / General / Security / Help & legal；账号卡顶部不变；会员行显示 `Free` 或 `Member until YYYY-MM-DD HH:mm`（PLUS）/ `处理中…`（FREE 层 PROCESSING），价格只在会员页展示；General 不再有 Notifications 独立行，唯一入口为 App permissions（系统权限行，§2.17、§6.4）；页面不设应用级通知开关或分区，不伪造开关；Terms/Privacy/Community guidelines/About Keel 入口与新分组一致，About 保留 Version/Licenses/What Keel is。
- 昵称与头像的显示位置、默认头像与携带口径见 [`product/avatar-and-profile.md`](../product/avatar-and-profile.md)；账号卡与头像选择器以本文 6.1.1 为准。

---

## 13. 交付状态

| 项目 | 状态 | 备注 |
|---|---|---|
| 本文档（交互基线） | 已完成（文档） | 仅基线，不代表实现 |
| 3-tab / 桌面左侧栏 / 返回规则 | 已实现（当前共享 UI 基线） | 当前共享 UI 为底部 3-tab（Chats / New / Settings）；新方案（2-tab + New chat 子页 + 返回规范）已获用户确认口径，**尚未实现**，由 Nova 单写者在语音路由共享 UI 之后串行实现并入 0.3.10；桌面端不在当前范围 |
| 整体 IA / 布局改版（2026-12-16 用户确认） | 设计/原型已确认，进入 0.3.10 实施 | 用户已确认高保真设计、主 PM review 通过并进入 0.3.10 实施（版本 bump 0.3.10）；由 Nova 单写者串行实现；实现完成后由 iOS/Android PM 发设计验收（按 §13.1 15 项清单 + 原型）；验收三项：语音路由、各类条款、最新布局设计 |
| 2-tab 导航与页头统一 | 实现中（Nova，0.3.10，待设计验收） | Chats / Settings 两 tab；New chat 页头主操作 + 全屏子页真实返回；页头规范与根页/子页返回一致性见 §13.1 / §13.2 |
| 新建聊天入口收敛与我的信息页（2027-01-02） | 已实现并过独立评审（`04e5c4d`，0.3.81） | Chats 页头分享图标（`chats-share` / `data-native-action="share"`）删除；`+` 打开 `.sheet-dock` `+` 菜单（`AppTabs` `newChatMenuOpen`，`role="dialog"` / `role="menu"` / `role="menuitem"`、关闭 ghost `data-native-close`、遮罩点击关闭、`useDialogFocus` + `useMenuKeyboard`、并入 `modalOpen` 使底层 `inert`、桌面侧栏 `New chat` 弹同一菜单）；空态主「添加对方」+ 次「我的信息」；「我的信息」页（原 `ShareAddressScreen`：`.my-info-*`、`displayAddress` 大写、复制地址 primary + 保存二维码 secondary、无扫码）；「添加对方」（原 `NewChatScreen`：Step 1 标题 `Add someone` / Step 2 `Send request`、`ShareAddressCard` 删除、`.new-chat-self` 本人地址拦截 + `pushShareAddressPage` 保留草稿）；`chats.shareAddress` / `shareAddress.copy` / `shareAddress.scan` / `newChat.sharePrompt` / `newChat.shareHint` 与 `ShareAddressCard.tsx` 删除；规格见 [new-chat-redesign-hifi-20270102.md](new-chat-redesign-hifi-20270102.md)，视觉见 `ui-style-guide.md` 修订 44 |
| 图片消息复制（Copy image，0.3.84） | 已实现（0.3.84，提交 98037bc / 33325a8 / 80471c0）；设计稿修订 60 r2（全局修订 62）实现对齐回填 | 图片消息长按菜单新增 `Copy image / 复制图片`（Copy 之后、Info 之前）：入站 5 / 出站 4 / outbox 图片 2 项；仅 `attachments[0].kind === "image"` 且气泡显示的就绪图片可点，未就绪/失败/过期禁用；Copy 语义不变；成功 `report.imageCopied` Toast，失败就地 `report.imageCopyFailed` alert；壳侧 `clipboard_write_image`（iOS `localOnly`；Android FileProvider + clipboard staging）；新图标 `CopyImageIcon`；规格见 [image-copy-hifi-20270102.md](image-copy-hifi-20270102.md) / [.html](image-copy-hifi-20270102.html)、[image-copy-copy-20270102.md](image-copy-copy-20270102.md)，视觉见 `ui-style-guide.md` 修订 60（修订 62 回填 MIME 口径与适配器签名），验收单草稿 `_meta/acceptance-image-copy-0.3.84-20270102.md` |
| 会员切换按钮两行排版（0.3.84 设计稿，修订 61） | 设计稿已出，待独立评审；未实现（不改代码/不 commit/push/不 bump） | 会员页 PLUS「变更方案」卡切换按钮（`.secondary.membership-switch-btn`）标签由单行改为有意两行：第一行 `.membership-switch-action` 17/600 `--text`「切换到季度订阅 / 切换到年度订阅」（`switchToQuarterly`/`switchToAnnual`，en 改首字母大写 `Switch to Quarterly`/`Switch to Annual`），第二行 `.membership-switch-terms` 14/600 `--text-body`「$105.99 / 3 个月」「$359.99 / 年」（en「$105.99 / 3 months」「$359.99 / year」，`planPrice` + `periodQuarterly`/`periodAnnual`）；`.membership-switch-label` 列向 flex（`row-gap: 2px`、`overflow-wrap: normal`）、`.membership-switch-period` `white-space: nowrap`、`.membership-switch-price` 兜底 `overflow-wrap: anywhere`、禁用态第二行 `--text-muted`、两行间 `.sr-only` 逗号；删除 `switchToPlanWithPrice`（`membershipI18n.ts`，`i18n.ts` 不改）；320/375/390/430 × 100%/200% × zh/en 实测；0.3.83 affordance 不变；规格见 [membership-page-redesign-20270102.md](membership-page-redesign-20270102.md) §6.1.2 / §14（V1/V6–V10/V12–V15）与 [.html](membership-page-redesign-20270102.html) F 组 f1–f10，视觉见 `ui-style-guide.md` 修订 61 |
| CH-00 会话列表 | 已实现（2026-12-17 视觉改版已完成，待设计验收；高保真收尾阶段 2 边缘态已落码，Vera/bob 复核通过，待主 PM 提交） | 2026-12-12 审计：已接 core；ready/empty/loading/checking/error 与 session/signedOut；请求入口、未读、Pending；不显示消息内容；offline 以 NETWORK 状态呈现；2026-12-17 视觉改版（行名 13/600、Pending 青绿、Settings 卡片语言、16px 同轨）待设计验收 |
| 添加联系人 + 首条消息 | 已实现（2026-12-28 新建聊天页改版；2027-01-02 入口收敛，`04e5c4d`） | 手动输入、原生粘贴卡（点击地址框弹出，iOS/Android）与扫码入口（E3）已实现；`Next` 内嵌于地址框；NewChatScreen 收集地址（Step 1）与 First message（Step 2）并发送首条请求；2026-12-16 用户确认更名 Send request、统一页头与请求说明；2026-12-17 两步向导；2026-12-28 去步骤条/粘贴按钮；**2027-01-02 起**：入口为 `+` 菜单「添加对方」/ 空态主按钮，Step 1 标题 `Add someone`、Step 2 标题 `Send request`，地址框 `aria-label` 改「对方的 Keel 地址」，删除页内分享卡，新增本人地址拦截（`.new-chat-self` +「查看我的信息」经 `pushShareAddressPage`） |
| 消息请求接受/拒绝/举报 | 已实现；2026-12-17 高保真收尾阶段 2 已落码（Vera/bob 复核通过，待主 PM 提交） | accept、reject-and-block 确认、本地过滤折叠、preview 与 Report 已接线；阶段 2 补齐三列动作布局、过滤卡、引文 6 行截断、loading/error/empty 与安全区、离线写操作禁用而 Show 可用、确认框焦点与系统返回、错误/离线文案与重连探测；详见顶部阶段 2 实现状态 |
| 举报地址（会话菜单 / 请求卡） | 简化规格已定稿（2026-12-25 阶段 0 Vera PASS）；阶段 3 已落盘（15 个 UI 测试文件 202 pass、typecheck 通过；Vera i18n 文案复核 PASS（2026-12-25，报告 sha256 `90fa5a41…`），Rhea PASS），阶段 2 服务端已落盘（9 files/199 tests passed；Cloudflare PM 复审 PASS + david 评审 PASS with notes，N1/N2/N3 已闭合；非阻塞 notes 不阻断） | 地址级两处入口（会话 `⋯` Report conversation、请求卡 Report）；消息菜单仅 Copy；ReportSheet 4 分类即提交、Also block、无证据/引文/明文与回退（2026-12-25 举报简化） |
| 消息正文地址与链接 | 设计/文案/高保真 Vera 复评 PASS；Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务）；全量共享 UI 测试 1684/1684 pass、typecheck 0、diff-check 0 | 仅 Keel 完整地址与显式 http(s) 链接；行内 token 单击开确认面板，长按仍只 Copy；地址 Send message 接已有本地会话/本地拉黑命中（`conversationList` + `blockList({localOnly:true})`）或 New chat 预填；链接 Open 走 `core.openExternal`；无内核/契约/壳/IPC/站点变更；详见 §2.18 与 §13.5 |
| 自动解密消息与延迟解密信封（v16） | 阶段 1–3 已落盘并评审 PASS with notes；阶段 4 文档同步完成；阶段 5 端到端/DOM 验证未做 | 设置 → Security 4 行顺序与整行 switch、会话信封/揭示/内存 LRU 1,000、请求卡紧凑信封与 `request.filtered` 单源；契约 v16（命令 67/事件 14/错误码 24，`TERMS_VERSION=1`）；详见 §2.19 与 §13.6 |
| 媒体入口与会员门槛 | 已实现旧版（直达付费墙/inline notice）；**2026-12-21 方案 A 已确认，待共享 UI 排期实施** | ＋/麦克风；非会员入口可见但禁用；新定稿：统一说明型门槛弹窗，iOS FREE「查看会员方案」→ 关闭弹窗 → 设置 Tab 会员页，Android/桌面同文案 + `androidNote`/`desktopNote` + 单一「关闭」（无购买/恢复/价格/跳会员页），旧 `membersOnlyTitle/Body` inline notice 退役、`membersOnlyShort` 保留；排期：与导出短语优化一起排在 union 4409 批完成评审后由单一共享 UI 实现者串行实施，保留 `membershipI18n.ts`/`membership.css`/相关 tests 的 0.3.47 未提交改动，改动后跑全量 UI 测试 + bob/Rhea 复核，不动 `MembershipPage.tsx`/`membershipPurchase.ts`/`membershipState.ts` 逻辑；接收方不受限 |
| App permissions 页（原 System permissions） | 已实现（0.3.32）；0.3.40 权限页移除网络行（底层联网门控保留） | 新口径（§6.4，2026-12-22 定稿）：唯一权限中心入口，单张卡片普通列表（图标 + 权限名 + 状态/动作文字；可操作行 chevron），iOS 通知/网络/录音与麦克风/相机/Face ID，Android 通知/网络/录音与麦克风/相机（不渲染 Face ID）；无相册行；所有权限行统一二态已开启/未开启（含 Face ID 二态 + 管理）；统一检查无自定义权限列表页（probe1 成功→系统通知弹窗(D31)→结束；失败→系统通知弹窗(D31)→probe2；成功→结束/失败→networkGuide→结束）；通知申请经 D31 门控，未开启行按内部状态触发系统授权或跳系统设置官方入口并返回自动重检；不设应用级通知开关/分区；移除 Settings 根页 Notifications 入口/页 |
| 通知系统权限 | 旧实现已落码；**2026-12-20 权限中心 IA 收敛设计已完成，待共享 UI 改造** | 新口径（§2.17、§6.4）：Notifications 作为 App permissions 系统权限行，与 OS 真实状态一致（`getPermission("notifications")` / `pushStatus.permission` 同源），Not asked 且可请求且提供推送能力时整行走 D31 门控 `pushPrompt.setEnabled(true)`/`push_set_enabled`（不直接绕过门控弹系统框），其余未允许/不可请求状态整行跳系统通知设置页并返回重检；不再有独立 Notifications 页/根页行；不设应用级通知开关或分区；能力缺失不弹强/弱提示、不伪造开关 |
| D31 推送提示 UI | 旧实现已落码；**2026-12-20 权限中心 IA 收敛设计已完成，待共享 UI 改造** | `pushPrompt.ts` 本地频控（`keel.pushPrompt.v1`）与能力探测保留；新口径（§2.17、高保真 §4）：强/弱提示为非设置页情境提示；强提示主按钮与弱提示 undetermined/Android 重试走现有 D31 门控 `push_set_enabled`/`pushPrompt.setEnabled(true)`（未询问时由门控路径发起系统权限请求，不绕过门控直调 `requestNotificationPermission`）；denied iOS 只给 Open Settings（打开系统通知设置页）；App permissions 页只保留系统权限行、无状态网络跳转行与 Face ID 行（无相册行/说明行；通知行二态已开启/未开启），不设应用级通知开关或分区；通知提示文案与隐私政策默认开启口径同步；能力缺失时不弹提示、系统权限行只读/回退 |
| 图片消息（阶段一） | 已实现 | ≤10 MB（按明文）；JPEG/PNG/WebP；预览、发送中/取消、失败重试、全屏查看；接收加载/失败重试 |
| 语音消息（阶段一） | 已实现 | M4A/AAC；按住录音、松手发送、上滑取消；自动发送上限、播放进度、麦克风拒绝引导 |
| 拉黑/解除/黑名单 | 旧实现已接线（旧 24h 冷却口径）；**v4 拉黑改造待实现（随 v13 / Stage U）** | 请求阶段拒绝即拉黑、BlockedAccounts 解除、会话头菜单 Block 入口已接线；v4 改造须按文首 2026-12-24 条与 `block-unblock-*` 稿更新文案/行为（双向 blocked 提示、`chat.blockedSend`/`chat.blockedSendOwn`、`newChat.blocked`/`blockedOwn`、无冷却、`block_list({localOnly:true})` 本地保护项、`blocked.note` 底部单次、删除 `blocked.unblockedHours` 等），截至本同步尚未落码 |
| Chat Quiet Dock 阶段 1（i18n / ChatScreen / styles.css） | 阶段 1 评审通过（Vera 2026-12-17），已提交 `828a492` | 消息气泡与分组/tail、composer（+ 左置、pill 输入、mic 内嵌、send 44）、`.composer.recording` + rec-panel 录音态（含 Cancel 按钮、`Release to send` / `Release to cancel`、`Slide up to cancel · 1:00 max`）、Attach photo sheet、Conversation 菜单、Disappearing messages（C 类已 Quiet Dock 化，Vera 复核通过（2026-12-17）；2026-12-17 入口迁至 Settings → Security，见 §2.15）、Message 菜单、i18n 改值/新增键已落码（旧 `.voice-recording` / `.report-menu` 已替换；§2.15、§13.4）；阶段 2 遗留两项 P2 已在阶段 2 落码（`memberLocked` 纳入 `membershipEnforced` + 订阅 membership store；未知 `messageExpirySecs` 不再误高亮 Off），Vera 阶段 2 复核通过（2026-12-17） |
| 2026-12-24/25 UI 细节规范（Quiet receipts / 气泡 / composer / 标题 / 备注编辑 / 重试） | 已实现（样式与交互落码；部分行为改动在工作区待提交） | 五态 SVG 状态图标（§4.4）、无边框气泡 + 气泡外 `.msg-meta` + `--msg-me-bg #54EFD1`、composer pill 无边框与图标尺寸、设置行 17px/500、本地备注优先标题（§2.12）、备注编辑按钮（§2.15）、失败重试反馈与 Outbox busy、离线草稿 3s 探测；视觉细节见 `ui-style-guide.md` 修订 10–18 |
| 会话菜单（Conversation）与 Disappearing messages | 菜单设计已定稿（Vera PASS，bf354827）；阶段 1 评审通过（Vera 2026-12-17）；**Disappearing 入口 2026-12-17 用户裁定迁至 Settings → Security** | 会话菜单项（en / zh-Hans）：View contact / 查看联系人、Copy address / 复制地址（复制规范小写完整地址 `kl1…`，toast `Address copied.` /「地址已复制。」）、Report conversation / 举报会话、Block / 拉黑（已拉黑态 Unblock / 解除拉黑）；**不再包含 Disappearing messages**。Disappearing 行与 Quiet Dock 面板现位于 Settings 根页 Security 组（`SettingsScreen.tsx`），NL-3 已改为 5 选项 `Off`（`null`）/ `Next sign-in`（`0`）/ `1 day`（`86400`）/ `3 days`（`259200`）/ `7 days`（`604800`）、`role="menuitemradio"` + `aria-checked` + 双说明，说明口径见 §2.15；读取/更新经 `settingsGet` / `settingsUpdate`（`devCoreClient.ts` 允许持久化 `messageExpirySecs` 供预览/测试）。**发布风险（2026-12-17 裁定；NL-3 后）**：NL-0 契约 v9 `cc7cc95` 已提交，NL-1 内核（crates 本地清理/冷启动全清 + 视需要 server/R2 提前删除）仍在实现/待合并；NL-1 落地并验收前，该入口不得随对外发布版本放行（release gate 挂起），不作为已完成隐私功能验收；详见 §2.15 / §13.4 |
| ContactPage / ReportSheet / MediaViewer（阶段 2） | 实现已落码并按 Vera 首轮评审返修（P1-1/P2-1/P2-2/P2-3），Vera 复核通过（2026-12-17），已提交 `2897bc4`（`ae2f9d4`、`45f7834` 同批） | **P1-2**：ContactPage 改昵称 + 短地址（无昵称仅短地址，保留整页结构裁定）、ReportSheet 目标行改昵称 · 短地址（无昵称仅短地址；2026-12-25 举报简化后删除消息目标/引文/媒体摘要与证据勾选，固定地址级），Copy 复制规范小写完整地址 `kl1…`（C 类统一）；**P1-5**：MediaViewer 接入 `useDialogFocus`（初始焦点/Tab 陷阱/关闭归还焦点到缩略图/消息行）、`.viewer-notice` 底部安全区、保留 Escape/关闭/缩放提示/失败重试；**P2-B**：MediaViewer 补齐顶栏/文件名大小（NL-3 起有 `MessageAttachment.filename` 时显示文件名，无则 `Photo` + `plaintextSize` 格式化大小）/计数 `1 / N`/隐私说明/Prev·Next 44 按钮与 `aria-label`，分页按 `viewerPaging.ts stepIndex` clamp 且两端禁用，关闭符号统一 `×`；**P2-C**：`.icon-btn::after inset:-7px` 命中 44；紧凑控件热区补齐（`.report-check` 等）；阶段 1 遗留 P2（`memberLocked`、未知 `messageExpirySecs`）已修；新增 i18n 键 7 个（`chat.zoomHintBrowse` / `previousPhoto` / `nextPhoto` / `viewerPosition` / `viewerPrivacyNote`、`report.targetLine` / `thisMessage`，en + zh-Hans；2026-12-25 删除 `report.thisMessage`，其余保留）；全量 `npm test` + `npm run typecheck` 通过；未决项见 §13.4；ContactPage 地址口径为改版前记录，2026-12-21 定稿方案 A 见 §2.15 |
| Chat Quiet Dock 文档同步（阶段 2 第一部分） | 已完成（2026-12-17；已按 Vera 阶段 1 评审意见同步修正） | 本文补 §2.15 Chat Quiet Dock 规格、§2.12 地址口径、§3 会话菜单与消息菜单项、§10 无障碍约定、§12 地址与原型语言口径、§13.4 实现约定与未决项；`docs/design/prototype.md` 按当前原型（bf354827）更新聊天及二级/三级界面描述；不改代码、不提交 |
| 删除账号流程 | 已实现 | `AccountDeletionPage` 已接线 `account_delete`（默认只清本地、可选删服务端、离线仅清本地） |
| 恢复购买 / 管理订阅 | 阶段 1 评审返修已落码（仅展示态） | 本批高保真收尾把会员页与 Paywall 文案/结构统一到自动续订订阅口径（两档卡 + radiogroup/roving tabindex/方向键、CHECKING 与首次读取失败重试、Manage subscription 占位 + 系统返回优先关闭、Terms/Privacy 44/48 热区；`canPurchase=false`，不接 StoreKit/Play Billing/真实商品价格）；`MembershipStatus` 无 plan 字段，Plus 态 CTA 统一 `Switch to …`，不显示 Current plan/Renew；宿主 props 接线（offline/products/onPurchase/onRestore/onOpenDoc 等）与 StoreKit / Play Billing 商品、扣款、恢复与管理订阅跳转待 IAP / 宿主工作流接 |
| 条款/隐私/社区准则页面 | 已实现（入口随 0.3.10 布局批次调整）；2026-12-25 举报简化文案已随阶段 3 落盘（开发阶段暂维持 `TERMS_VERSION=1`〔2026-12-26 回退；发布前统一升 2 并要求重新接受〕，测试通过、Rhea PASS） | 首启文档查看器与关于页四篇文档弹层；正文已替换为官网正式文本（2026-12-17 同步），Licenses 有正文；2026-12-16 用户确认把 Terms/Privacy 移到 Settings → Help & legal，About 保留 Version / Licenses / What Keel is；正文本身 Android 0.3.9 已 PASS 不重验，新分组下的条款入口可达性作为 0.3.10 同批复核项；Community guidelines & reporting 以官网正式文本为准，中/英单段可读即通过，记为 NOTE（2026-12-17 主 PM 裁定；§2.8「整页内容（可滚动）」与 §6.2「合并为一篇文档弹层」旧措辞不一致仅备注记录，不改正文或代码）；2026-12-25 举报简化批同步社区准则 4 处、隐私收集/保留、条款与生效日期 2026-12-25，开发阶段暂维持 `TERMS_VERSION=1`（2026-12-26 回退；发布前再统一升 2 并要求重新接受） |
| 设置五组 + 账号卡 | 已实现（S1–S4，当前共享 UI） | 当前共享 UI 为账号卡 + 五组：会员、通用（存储与数据）、安全三行（锁定与密码 / 已拉黑账号 / 系统权限）、帮助与举报、关于；通知行已由 D31 接入通用组（能力缺失时保持旧只读行，§2.17）。2026-12-16 用户确认的 4 组（Membership / General / Security / Help & legal）、会员行 `Free` / `Member until`（无价格）与 App permissions 更名尚未实现，随 0.3.10 布局批次落地 |
| Change password | 已实现 | 三级整页：当前密码 + 新密码 + 确认；常驻 8 码点提示、错误行 `role="alert"`；2026-12-28 起动作区仅 Save（移除 Cancel，页头/系统返回等价取消）；成功回锁定与密码页显示 Password changed.；离线可改 |
| 首启四步 | 已实现（2026-12-16 定稿） | 条款与创建/导入合并为第 1 步；助记词/密码/Done（地址 + 必填昵称，1–24 字符三态提示，Start 有效前不可用）；导入页系统键盘 textarea + 词数 helper/隐私说明/错误定位；无默认选中、无 Continue；生物识别在设置内开启；Done Back 保留字段并可经 `vault_change_password` 纠正密码；头像不问 |
| 资料页（头像/昵称） | 已实现 | 资料合并进账号页；昵称 1–24 字符；老数据空昵称按 2026-12-16 口径回退短地址（`peerTitle`），不再显示「你 / You」；预置头像选择器（96 表情 + 48 风景）；随消息携带 |
| 头像显示与默认头像 | 已实现 | 预置池 144 个；默认头像由地址派生；列表、会话、请求页共用同一回退规则 |
| Done（地址 + 昵称） | 已实现 | 昵称默认空、必填（trim 后 1–24 字符，控制/不可见字符无效），空态/超长/非法三态提示，Start 有效前不可用；`profile_set` best-effort 写入后进入 App；头像不问、默认派生；Back 回密码页保留字段，修正密码经 `vault_change_password` 生效 |
| 助记词抄写/校验 | 已实现 | 3 个随机位置校验；可复制并警告 |
| 锁定页（hard / soft） | 已实现 | 密码硬锁、生物识别软锁与失败回落已接线 |
| Auto-lock 时长设置 | 已落地并验证（双壳） | 设计已定（2026-12-16）：15 分钟 / 1 小时默认 / 4 小时，不可关闭；契约已改 `autoLockMinutes`（v6）、设置存储与共享设置页已完成；iOS 壳全量单测 152 passed、`--target aarch64-apple-ios` check exit 0 且 0 warning；Android 壳全量单测 134 passed、`--target aarch64-linux-android` check exit 0 且无 warning；共同不变量：擦除先写原子后清缓存、`apply_resume` 裸读不持 guard、init 打开失败保默认 60 分钟；软锁固定 2 分钟不开放 |
| Storage（存储与数据） | 已实现 | 设置 → 通用 → 存储与数据；缓存统计与清理已实现；页面标题与根页行名一致 |
| 签名登录入口 | 已实现 | CH-00 的 session/signedOut 态调用 `session_status` / `session_login`；UI 不接触 token 与签名 |
| 无障碍交互审计 | 未开始 | 键盘、屏幕阅读器、动态字号 |
| 原生触感基线（Web 交互 reset） | 已实现，待 0.3.7 真机验证 | 2026-12-16 全量排查见 `docs/design/web-interaction-audit-2026-12-16.md`，基线见 §4.6：全局禁选中/callout/tap highlight + 输入/地址例外；contextmenu/dragstart 兜底；hover 媒体查询 + `:active` 反馈 + `:focus-visible`；overscroll/text-size-adjust/resize none；输入 16px/自动纠错/拼写/自动填充/键盘属性；共享 UI 单测 780/780、typecheck exit 0；真机验证项（捏合缩放、聚焦不放大、长按菜单、过拉）随 0.3.7 |
| 英文/简体中文文案 | 部分 | en / zh-Hans 文案已齐全；130% 文案膨胀/布局验收以溢出不截断、操作位置不位移为准；系统字胀缩放（Dynamic Type/accessibility-large）未覆盖（固定 px + `text-size-adjust:100%` 为既有实现，记为 iOS 已知可访问性债务，不在本批修）；无障碍审计未做 |
| 审核演示模式 | 已实现（仅演示包） | `KEEL_DEMO=1` 演示包可见与可重置；正式包隐藏 |
| 商店截图 | 未开始 | 依赖 UI 完成 |
| RTL | 未开始（backlog） | 二期 |
| 浅色主题 | 阶段 A + B1a + B1b + B2a + B2b + C4 已实现（内核 + 全部非固定面与固定面 token 化；原型浅色预览已同步；外观入口已开启；iOS/Android 静态项同批收口；共享系统栏与壳侧同步已接线；实现/真机双主题截图验收待补，排期见 `docs/design/light-theme-proposal-20261218.md`） | 2026-12-18 拍板默认跟随系统；设置 → 通用 → 外观三态；B1a+B1b 已迁移核心页与设置/首启/锁屏/登录前/会员（`styles.css` + `membership.css`）/资料/头像/导出/文档全部非固定面到语义 token（含 `--danger-border-soft`/`--input-bg-strong`/`--text-body` 精确深色等价 helper），两文件非固定 legacy 与硬编码色清零，AvatarPicker/导出的浅底白字与暗底暗字冲突已收口；B2a 将二维码/全屏查看器/扫码叠层全部切到固定 token（新增 10 个精确等价 token，浅色与媒体兜底块不覆盖），`AddressQr.tsx` `fill="var(--qr-fg)"`、`.qr-frame` `--qr-bg`，固定面 legacy/硬编码清零，`packages/ui/src` 内硬编码色仅白名单 `devMediaAdapter.ts` 5 处（不含 `prototype/index.html` 与原生壳）；B2b 已同步 `prototype/index.html` 语义/浅色 token（含 `:root[data-theme="light"]`）、二维码/查看器等固定面固定 token 不翻转、`?theme=light|dark` 与侧栏 `Theme:` 控件，移除全部 legacy token 与硬编码色，新增 `prototypeTheme.test.ts` 7 项静态门禁通过，深色逐声明零回归；原型定稿 `shasum -a 256` `2cafc29de7f80074c21b82045dd3929388d2b93f8f0b6e3871af54d827f43a5a`；iOS/Android 壳静态项与共享 UI 系统栏已接线（C0/C1/C2/C3/C4）；原型双主题截图已人工核对（8 张临时截图，未随库提交；viewer 未单独截图，由静态测试覆盖）；实现/真机双主题截图留阶段 C 验收待补；外观入口已开启（§2.16） |

### 13.1 验收清单：页头与返回一致性（2026-12-16 新增，PM 要求）

共享 UI 批次与真机验收时逐条核对（原型与实现逐页对照）：

| # | 检查项 | 期望 |
|---|---|---|
| 1 | Chats 根页页头 | 标题 + Lock now + New chat 主操作；**无返回箭头** |
| 2 | Settings 根页页头 | 仅标题；**无返回箭头**；账号卡不是页头返回 |
| 3 | 「添加对方」/「我的信息」子页页头（原 New chat） | 「添加对方」（`new`）返回箭头 + 标题 step-aware：Step 1 `Add someone` /「添加对方」、Step 2 `Send request` /「发送请求」（2027-01-02）；Step 2 返回回 Step 1 并保留草稿，Step 1 返回与 Android 系统返回回 Chats 并清空草稿；Step 1 本人地址拦截显示 `.new-chat-self` + `View my info` /「查看我的信息」，进入「我的信息」页后返回回 Step 1 并保留已输入地址与拦截提示；发送中返回直接离开页面不重发；不显示底部 tab。「我的信息」（`shareAddress`）返回箭头 + 标题 `My info` /「我的信息」；从 `+` 菜单 / 空态进入返回 Chats，从拦截块进入返回「添加对方」Step 1 |
| 4 | 会话页 CH-02 页头 | 返回箭头 + 头像/昵称/短地址 + 会话菜单；返回回 Chats；不显示底部 tab |
| 5 | 消息请求 CH-01 页头 | 返回箭头 + `Message requests`；返回回 Chats |
| 6 | Settings 子页页头 | 返回箭头 + 与根页行名一致的标题；返回回上一级；Account 由 Chats 空态进入时返回 Chats 空态，由 New chat 进入时返回 New chat 并保留草稿 |
| 7 | 无假返回 / 无缺失返回 | 任意根页不得出现返回控件；任意子页不得缺少返回控件；iOS 左缘滑动返回（壳侧普通 `UIPanGestureRecognizer` 挂 `WKWebView.window`，delegate 仅放行左缘 ≤20pt/单指右向水平占优，满足阈值后经 guarded trigger + 共享 UI history guard 同步）按 D36 最小范围仅覆盖会话详情、新建会话（添加对方）、我的信息（`shareAddress`）、设置子页，明确排除媒体查看器和其他横向手势界面，且不与页头返回/系统返回冲突（其余页面以页头返回与系统返回一致为准） |
| 8 | 词表一致 | 底部 tab：`Chats` / `Settings`；入口：Chats 页头 `+`（`aria-label` `New chat` /「新建聊天」）+ `+` 菜单 `My info` /「我的信息」、`Add someone` /「添加对方」；「我的信息」页标题 `My info` /「我的信息」，按钮 `Copy address` /「复制地址」、`Save QR` /「保存二维码」，地址标签 `My Keel address` /「我的 Keel 地址」；「添加对方」（2027-01-02）：无步骤条，Step 1 标题 `Add someone` /「添加对方」、Step 2 标题 `Send request` /「发送请求」，地址框 `aria-label` `Their Keel address` /「对方的 Keel 地址」、内嵌按钮 `Next` /「下一步」、扫描行标题 `Scan QR` /「扫描二维码」、本人地址拦截按钮 `View my info` /「查看我的信息」；不再出现 `Share your address` /「分享你的地址」、`My Keel address` 作为地址框 aria-label、`New chat` 作为 Step 1 页标题，以及 `New` tab、`New contact`、`Start chat`、`Find address` / `Send message` 步骤条旧词表 |
| 9 | 地址展示面（口径） | 全应用只有账号页、首启 Done（既有例外）、联系人页地址卡（对方地址，2026-12-21 定稿）、消息链接相关表面（消息正文/媒体 caption 完整地址 token、地址确认面板、New chat 预填地址框，2026-12-25）及 **我的信息页（本人二维码 + 本人完整地址 + 复制地址 + 保存二维码，2027-01-02）** 展示完整地址；Chats 页头不再有分享图标，`+` 菜单「我的信息」进入我的信息页（空态次按钮「我的信息」同）；空态不展示完整地址或二维码；「添加对方」页内不再展示本人二维码/地址/复制卡（`ShareAddressCard` 已删除）；ReportSheet / Conversation 身份卡只显示昵称 + 短地址（无昵称仅短地址），联系人页身份头部只显示头像 + 昵称（无昵称以短地址作名称回退），`Copy address` 复制规范小写完整地址 `kl1…`（2026-12-17 Chat Quiet Dock 扩展；2026-12-21 联系人页定稿方案 A；2026-12-25 消息链接例外；2027-01-02 我的信息页） |
| 10 | 请求语义 | New chat 两步：Step 1 点 `Next` 前做地址精确查询，Step 2 收件人摘要仅短地址（`shortAddress` 既有口径），说明首条消息为 Message request 仅文字、对方接受后才能继续发送或添加媒体；待接受会话页显示等待说明且输入区禁用、附件不可用 |
| 11 | Settings 分组（用户已确认） | 账号卡在顶部；4 组顺序 Membership → General → Security → Help & legal；会员行仅 `Free` / `Member until YYYY-MM-DD HH:mm`（PLUS）/ `处理中…`（FREE 层 PROCESSING），不显示价格，价格只在会员页；Help & legal 含 Support/Report abuse/Community guidelines/Terms/Privacy/About Keel；About 保留 Version/Licenses/What Keel is |
| 12 | 条款入口可达性（0.3.10 同批复核项） | Settings → Help & legal 组内直接可达 Terms of Service / Privacy Policy / Community guidelines & reporting / About Keel；About 保留 Version / Licenses / What Keel is；首启第 1 步链接仍可达 Terms/Privacy/Community guidelines；法务正文 Android 0.3.9 已 PASS 不重验 |
| 13 | 权限中心 / Notifications 能力探测 | Settings → General → App permissions（唯一权限中心入口，无独立 Notifications 行/页）：单张卡片普通权限列表（图标 + 权限名 + 右侧简短状态文字；可操作行 chevron；无 legend/footnote/胶囊/自造标签/长说明/副文案）；iOS 行集合通知、网络（无状态纯跳转）、录音与麦克风、相机、Face ID（二态 + 管理）；Android 行集合通知、网络（无状态纯跳转）、录音与麦克风、相机（不渲染 Face ID）；所有权限行统一二态已开启/未开启；无相册行；通知未开启时按内部状态经 D31 受控路径 `pushSetEnabled(true)`/`push_set_enabled` 请求并同步 `push.enabled`（不绕过；能力缺失回退 `platform.requestPermission("notifications")`），相机/麦克风 Not asked 触发系统请求，其余未允许/不可请求整行跳系统设置官方入口并返回自动重检；不设应用级通知开关或分区；任何读取/提示不自动弹系统框（2026-12-20 收敛 + 架构师平台事实，待实现） |
| 14 | 既有非目标不变 | 无 FAB、无搜索、无群聊、无已读；改版不新增功能（无新展示面、无新弹层、无新 tab） |
| 15 | 根因覆盖 | New 不再作为 tab；New chat 为 Chats 栈内全屏子页，页头真实返回；根页/子页页头规则在原型与共享 UI 逐页一致（根因写入 §1.1 规范） |

### 13.2 0.3.10 布局改版实现与壳侧边界清单（2026-12-16）

**落地约束**

- **设计与实施状态**：本文为高保真设计交付（旧原型 `prototype/index.html` 已按用户指示删除；会员页 v3 见 [membership-hifi-20261220.md](membership-hifi-20261220.md)），已获用户确认、主 PM review 通过，并进入 **0.3.10** 实施（版本 bump 0.3.10）；实现完成后按 §13.1 15 项清单与原型做设计验收，偏差列清单回报。
- **单写者与排期**：共享 UI 由 **Nova 单写者**在语音路由共享 UI 之后**串行**实现，并入 **0.3.10**（避免与语音路由共享 UI 写者冲突）；不改共享构建清单、不改契约；两平台 PM 按主 PM 同步执行壳侧边界核对。
- **本批验收三项**：语音路由、各类条款、最新布局设计。其中法务正文本身 Android 0.3.9 已 PASS 不重验；条款入口可达性（Help & legal 新分组、About 保留 Version/Licenses/What Keel is、首启链接）随布局同批复核。

**共享 UI 实现清单（Nova）**

1. `AppTabs`：移动端 2 tab（Chats / Settings）；Chats 根页页头标题 + Lock now + New chat 主操作（44×44 热区）；根页无返回；Settings 根页仅标题。
2. New chat：作为 Chats 栈内全屏子页（隐藏底部 tab；页头返回箭头 + 标题 `New chat`；step-aware 返回：Step 2 返回回 Step 1 保留草稿，Step 1 返回与系统返回回 Chats）。**2026-12-28 改版落地**：无步骤条/lede/Paste 按钮；Step 1 多行自适应地址 textarea + 内嵌 `Next` + 独立整行 Scan 入口 + 页内本人二维码/可选中地址/复制分享卡（点击地址框弹原生粘贴卡）；Step 2 短地址收件人摘要 + Change + First message + Send request + 提示槽；请求说明与等待说明保留。
3. Chats 空态：`No conversations yet` + 机制说明 + `New chat`（主）；`Share your address` 为 Chats 页头左侧图标按钮（跳账号页既有入口，返回 Chats 根页）。
4. 词表（2026-12-28 改版后）：`Chats` / `Settings` / `New chat` / `Next` / `Scan QR` / `My Keel address` / `Send request` / `Message requests`（en 与 zh-Hans 同步；130% 文案膨胀/布局以溢出不截断、操作位置不位移为准；系统字胀缩放未覆盖，不改变操作位置）；旧 `Find address` / `Send message` 步骤条与 `Continue` 主按钮随步骤条移除。
5. Settings：账号卡 + 4 组（Membership / General / Security / Help & legal）；会员行 `Free` / `Member until YYYY-MM-DD HH:mm`（PLUS）/ `处理中…`（FREE 层 PROCESSING）（无价格）；General 不再有独立 Notifications 行，App permissions 为唯一权限中心入口（系统权限行，仅保留系统权限与只读说明行，2026-12-20 收敛）；About 保留 Version / Licenses / What Keel is；Terms/Privacy/Community guidelines 在 Help & legal 组内。
6. 会话页 CH-02 隐藏 tab；输入区贴底；错误/离线/待接受状态不回归。

**壳侧边界（需在平台实现清单逐项核对）**

- **Android**：系统返回按「弹层 → 子页 → 根 tab → 退出」；Settings / Chats 根 tab 再按一次退出提示；New chat / 会话页 / 消息请求 / Settings 子页系统返回走真实返回；New chat、CH-02 与 Settings 子页隐藏 tab 后返回恢复对应根 tab；键盘弹出时输入区/`Send request` 贴键盘上缘并可滚动到可见，不被遮挡；New chat 与 Account 跳转按返回栈回退（Account 返回 New chat 保留草稿）。
- **iOS**：底部 tab 与返回依赖现有 `platform.subscribeBackButton` / WebView 返回事件；根页不拦截返回，子页（含 New chat）以页头返回与系统返回一致为准；左缘滑动返回按 D36 最小范围仅覆盖会话详情、新建会话、设置子页，明确排除媒体查看器和其他横向手势界面（壳侧普通 `UIPanGestureRecognizer` 挂 `WKWebView.window`，delegate 仅放行左缘起点 ≤20pt、单指右向水平占优，满足阈值后经 guarded `window.__keelEdgeSwipeBack()` 触发共享 UI 现有 history guard + `backRouter`；仅在 D36 允许页 enabled，不改契约、不放宽范围）；New chat / CH-02 隐藏 tab 后，输入区与 `Send request` 的安全区依赖单轨 `--keel-safe-bottom` 与 `visualViewport`（历史口径：原 `max(var(--keel-env-bottom), var(--keel-nav-safe-bottom, 0px))`；2026-12-18 D29 `233b959` 已收敛，见 §2.14），键盘贴底不遮 CTA；需在 iOS 壳回归项逐条确认。
- **桌面**：左侧栏 2 目的地（Chats / Settings）+ 顶部 New chat 主按钮；内容区打开子页显示返回；不加新快捷键/新层级。
- **共享 UI 与壳均不改**：不新增 FAB、搜索、群聊、已读、地址展示面或推送假开关；App permissions 无 legend/footnote/胶囊/自造标签（D31 真实通知开关仅在 core 同时暴露 `pushStatus` / `pushSetEnabled` 时启用）；不改 IPC 契约与共享构建清单。

#### 13.1.1 iPhone Duo 验收备查：首启 Back 期望样式、最新 UI 修改点与旧包记录（2026-12-16）

**首启 Back 期望样式（2026-12-29 用户变更；覆盖 0.3.10 底部 ghost 基线）**

- **位置与形态**：首启顶部为一行导航（`.ob-top`）：左侧是返回图标按钮、右侧是步骤号（`2 / 4` 等）；进度条（`.ob-bar`，1px 高）位于导航行正下方；品牌标识（K 图标 + Keel，`.ob-brand`）在进度条下方。返回按钮为图标按钮：32×32 视觉、无边框透明底、24px `BackIcon` 箭头、`aria-label` = `Back` /「返回」，命中区 iOS/桌面 44px、Android 48dp。底部动作区（`.ob-actions`）不再放 Back 文字按钮，只保留主/次操作（`Continue` / `Start` / `Copy` / `I wrote it down`），且无顶部分隔线。
- **出现步骤**：步骤 1（条款 + Create/Import）**无返回按钮**（无上一步）；步骤 2（导入 / 助记词 / 确认）、步骤 3（本地密码）、步骤 4（Done）头部左侧均有返回图标按钮。助记词页 Copy 为次按钮、`I wrote it down` 为主按钮。
- **行为**：返回按钮与系统返回等价，逐级回退且保留该步骤应有内容；助记词校验通过后回到查看助记词需再次确认，不提供跳过；**Done 页返回本地密码页并保留两个密码字段**，若用户修正密码后再次 Continue，经 `vault_change_password` 以已提交密码为旧密码、新输入为新密码应用，失败留在密码页提示（2026-12-16 用户确认）。密码步骤离开时清空未提交输入。
- **文案与禁用**：无障碍标签英文 `Back`，简体中文「返回」；导入/提交进行中（busy/validating/finishing）返回按钮置灰禁用。

> 历史留档（0.3.10 验收基线，已被 2026-12-29 变更覆盖）：首启没有顶部 app bar，也不显示左上角返回箭头；Back 是动作区里主按钮下方的纯文字 ghost 按钮（无边框、无底色、居中、muted 小字 12px、触控高度 ≥44px），主按钮与 Back 之间留 8px 间距。

**0.3.10 最新 UI 修改点（iPhone Duo 复验对照）**

1. 导航：移动端 2 tab（Chats / Settings）；Chats 根页页头 = 标题 + Lock now + New chat 主操作，无返回；Settings 根页仅标题、无返回。
2. 会话页与 New chat：全屏子页隐藏底部 tab；New chat 页头返回 step-aware（Step 2 回 Step 1，Step 1 回 Chats）；**2026-12-28 改版**：Step 1 多行自适应地址框（内嵌 `Next`，点击弹原生粘贴卡）+ 独立整行 Scan 入口 + 页内本人二维码/地址/复制分享卡 → Step 2 首条消息（短地址收件人摘要 + `Send request` + 等待说明 + Chats `Pending` 行）；无步骤条/Paste 按钮。
3. 空态与地址入口：Chats 空态 `New chat`；`Share your address` 在 Chats 页头左侧图标按钮（只跳账号页既有 Copy / Show QR）；New chat Step 1 页内直接展示本人二维码/完整地址/复制（2026-12-28），空态本身不展示完整地址或二维码。
4. Settings 4 组（Membership / General / Security / Help & legal）、账号卡顶部、会员行仅 `Free` / `Member until YYYY-MM-DD HH:mm`（PLUS）/ `处理中…`（FREE 层 PROCESSING）（无价格，价格只在会员页）、General 移除独立 Notifications 行、App permissions 为唯一权限中心入口（单张卡片普通权限列表：图标 + 权限名 + 状态/动作文字，可操作行 chevron；无相册行；所有权限行统一二态已开启/未开启；含无状态网络行（仅权限中心）；统一检查无自定义权限列表页；无 legend/footnote/胶囊/自造标签；未开启点击按 §6.4 触发系统请求或跳系统设置并返回重检；不设应用级通知开关或分区，2026-12-20 收敛）、Terms/Privacy 在 Help & legal 而 About 保留 Version / Licenses / What Keel is。
5. 词表（2026-12-28 改版后）：`Chats` / `Settings` / `New chat` / `Next` / `Scan QR` / `My Keel address` / `Send request` / `Message requests`；既有非目标不变（无 FAB、搜索、群聊、已读、新功能）。
6. 首启：Done 必填昵称、导入页词数 helper/隐私说明、Done Back 等最新首启口径与上面的 Back 期望样式。

**iPhone Duo 旧包记录（2026-12-16）**

- 用户反馈：iPhone Duo 模拟器当前安装的是 0.3.7 / 0.3.8 时期旧包，首启页 Back 等界面不是最新修改。主 PM 已确认：最新布局改版（2 tab、New chat 全屏子页、Settings 四组）与首启最新修改属于 **0.3.10**，代码实施中，尚未出 0.3.10 构建；旧包与最新设计不一致属构建版本差异，不作为 0.3.10 UI 回归缺陷。
- **0.3.10 出包与验收顺序**：按用户「多改动积攒一批只出一次包」，在语音路由 + 布局改造 + iOS 壳全部评审冻结后，由 alice 出唯一一次 **0.3.10 iOS 模拟器 staging-debug 包**；iOS PM 派 Mira 在 **iPhone Duo（展开模式）**先核对安装的是 0.3.10 最新构建（版本号 0.3.10 与构建号），再按 §13.1 15 项与本条最新 UI 修改点统一验收。旧包在验收记录中注明版本，不与 0.3.10 结果混记。

**0.3.10 iOS 验收观察裁定（2026-12-17，主 PM 裁定，不改代码）**

- **左缘滑动返回未生效（历史记录；2026-12-21 D36 已更新）**：当时 iOS 壳 WebView SPA 无原生导航栈、`subscribeBackButton` 空实现属既有平台机制，页头返回与系统返回一致，不视为本轮拦截或回归，记为「iOS 既有交互限制（后续版本评估）」。**2026-12-21 用户已批准 D36 最小范围实现**：左缘滑动返回由壳侧普通 `UIPanGestureRecognizer` 挂 `WKWebView.window`（delegate 仅放行左缘起点 ≤20pt、单指右向水平占优，满足阈值后经 guarded `window.__keelEdgeSwipeBack()`；仅 D36 允许页 enabled）触发共享 UI 现有 history guard + `backRouter`，仅覆盖会话详情、新建会话、设置子页，明确排除媒体查看器和其他横向手势界面；0.3.42 修复内置 WKWebView 手势不稳定问题，0.3.45 改为普通 UIPan 左缘门控，不再按“后续版本评估”挂起。
- **130% 文案膨胀/布局与系统字胀缩放区分**：文案膨胀/布局 130% 以**溢出不截断、操作位置不位移**为准；系统字号 Dynamic Type/accessibility-large 实测像素不变（固定 px + `text-size-adjust:100%` 为既有实现），**系统字胀缩放未覆盖**，记为「iOS 已知可访问性债务，不在本批修」。
- **Community Guidelines 单段**：以官网正式文本为准，中/英单段可读即通过，记为 NOTE；文档形态旧措辞不一致（§2.8「整页内容（可滚动）」与 §6.2「合并为一篇文档弹层」）仅在备注记录，不改正文或代码。

### 13.3 Chats / New chat 改版裁定（2026-12-17，用户确认方案，Vera PASS）

来源方案：`steven-chats-newchat-plan.md`（2026-12-17 定稿）。本轮同步设计文档、原型说明与扫码规格描述；Stage 1 共享 UI 实现已完成，待设计验收（尚未验收）。

> **2026-12-25 说明**：下表为 2026-12-17 改版裁定的历史记录；其中视觉数值已被文首 2026-12-25 条与 [ui-style-guide.md](ui-style-guide.md) 取代（会话名称 17px/600、预览 15px、时间 12px、头像 48px、tab 标签 12px、Settings 行主标签 17px/500、Pending 徽标 `--accent-ink`/`--accent-dim` 等）；**New chat 结构条目已被 2026-12-28 新建聊天页改版覆盖（无步骤条/Paste 按钮并内嵌本人分享卡，见文首 2026-12-30 同步与 §2.1）**；三列请求动作等交互继续有效。

| 项 | 裁定 |
|---|---|
| Chats 行名称 | **13px/600** `--ice`（低于 Settings 行主字 16px/600）；未读行 700；预览 12px（未读 `--ice`）；时间 11px muted 右对齐；头像 40px；空态正文 14px muted |
| Pending 徽标 | **Signal 青绿状态色**（`--signal` 字 + `--signal-dim` 底 + `rgba(94,234,212,.42)` 边），非中性 muted、非 Brass；弱于实心青绿未读数字，与中性 `Request expired` 区分；Brass 仅会员相关 |
| 轨道与间距（P1-1 / P1-4） | `.chats` 纵向 flex + gap 12，清重复规则与 `.settings` 死 gap；页头/内容统一 16px 同轨；行全宽、内距 16、分隔线通栏、去首行顶线；`.field label` 全局 12px；`.tab-label` 统一 11px；`.settings-group-head` 12.5px/600；Settings 行主字 16px/600、`.settings-value` 14px、行 padding 16px、gap 14px、卡片间距 18px |
| 请求条 / 错误态（P1-5） | **方案 (b) Settings 卡片语言**：request-banner / chats-error / refresh-strip 统一 `--line` 描边、`--card` 底与 14/12 圆角；`Review ›` 提亮为 `--ice`；同步更新原型与文档 |
| New chat 结构 | **两步向导 Find address → Send message** + Step 1 底部 `Share your address` 并行替代块（divider → prompt → hint → 描边胶囊按钮）；**方案 B（原单页）不采纳**；不设第三页 |
| 步骤与禁用原因 | 顶部 2 步进度条、字段可见 `Required`、CTA 下方 18px 固定提示槽（空地址 / 空消息文案，满足后隐藏保留槽位）；错误就近同槽替换、`role="alert"`；Change / 返回 step-aware；Scan 回填留 Step 1 不自动前进 |
| 点击预算 | 扫码 4 次点击 + 1 手势 + 输入；粘贴 4 次点击 + 输入；手动输入 3 次点击 + 输入（各比单页 +1 次 Continue） |
| 短地址口径 | Step 2 收件人摘要仅显示 `shortAddress(resolvedAddress)`；`shortAddress` 对 ≤22 字符地址返回原串是既有行为（`chats.ts:20-24`），同一函数同口径，不算新增完整地址展示面；验收不得用短地址样本误判为完整地址泄漏 |
| 通用债登记 | `.ghost` 基类触控 <44px 记为通用债，不在本轮改；New chat `Share your address` 保持 min-height 44px |

> 状态口径（2026-12-12 审计，2026-12-16 按设置 S1–S6、资料与头像批次验收结果更新对应行）：**已实现** = 功能可用且已接 core；**部分** = 主路径可用但有明确缺口；**进行中** = 有在途批次。扫描、Report、会话菜单、导出等旧缺口不得按完成计；通知组以 D31 能力探测与旧只读降级分别标注（§2.17、§13）。

### 13.4 Chat Quiet Dock 定稿、实现约定与未决项（2026-12-17）

**设计与评审状态**

- 旧原型 `prototype/index.html` 已按用户指示删除（2026-12-20）；会员页 v3 设计以 [membership-hifi-20261220.md](membership-hifi-20261220.md) / [membership-hifi-20261220.html](membership-hifi-20261220.html) 为准，其余界面以本文为准。
- **当前状态（2026-12-17）**：阶段 1 评审通过（Vera 2026-12-17），主 PM 已提交 `828a492`；阶段 2 实现已落码并按 Vera 首轮评审返修（P1-1/P2-1/P2-2/P2-3），Vera 复核通过（2026-12-17），已提交 `2897bc4`（`ae2f9d4` Attach 去重、`45f7834` 触控 44 同批提交）；C 类未决项（C-4 / C-5 / C-6 / C-7 备注 toast / C-8 文档裁定 / C-9 / C-12 / C-14 / C-19，及 Copy address 大小写）已落码并 Vera 复核通过（2026-12-17），已提交 `cff9722`（不推送；全量 `packages/ui` `npm test` + `npm run typecheck` 通过）。**Disappearing 入口迁移（2026-12-17 用户裁定）**：保持全局 `messageExpirySecs` 内核/契约不变，入口由 Conversation 菜单迁至 Settings 根页 Security 组，同步更新原型/文案/文档与测试（见 §2.15，待 Vera 只读评审与主 PM 复核提交）。
- 实施分批（主树 main，按阶段评审，不先提交）：
  - **阶段 1（territory，先做）**：只写 `packages/ui/src/i18n.ts`、`ChatScreen.tsx`、`styles.css`、`packages/ui/test/*` 相关测试——Quiet Dock 聊天页、气泡分组/tail、composer、录音态 rec-panel、Attach photo sheet、Conversation 菜单、Disappearing messages、Message 菜单、i18n 改值/新增键、token / 触控 / 弹层 / 安全区 / reduced motion 与状态保留；交付代码 + 定向/全量 UI 测试 + typecheck，完成回 Steven 与 Vera 评审。
  - **阶段 2（union）**：已落码并按 Vera 首轮评审返修，复核通过（2026-12-17），已提交 `2897bc4`（`ae2f9d4`、`45f7834` 同批）；C 类返修已落码并 Vera 复核通过（2026-12-17），已提交 `cff9722`——`ContactPage.tsx`（P1-2、保留整页结构、Quiet Dock token/44 微调）、`ReportSheet.tsx`（P1-2、Quiet Dock、`peerNickname`/`messageSummary` 可选 prop）、`MediaViewer.tsx`（P1-5、P2-B）、C 类返修（`ReportSheet.tsx` C-4/C-5、`ContactPage.tsx` C-7、原型 C-9/C-12/Block toast 与文档）、`ChatScreen.tsx` 最小改动（传 `peerNickname`/消息摘要、`memberLocked` 纳入 `membershipEnforced` + 订阅 membership store、未知 `messageExpirySecs` 不误高亮 Off）、`i18n.ts` 阶段 2 新增 7 键、`styles.css`（P2-C `.icon-btn::after -7px`、紧凑控件热区、错误/回执/查看器样式）、测试与文档同步。`RequestsScreen.tsx` / `devCoreClient.ts` / `crates/` / `server/` 不改。
- 本批 i18n（阶段 1 已落码 + 阶段 2 新增）：阶段 1 改值 2 键——`chat.recordingSlideToCancel` → `Slide up to cancel · 1:00 max` /「上滑取消 · 最长 1:00」、`chat.attach` → `Attach photo` /「添加照片」；阶段 1 新增 10 键——`chat.attachLibraryHint`、`chat.attachCameraHint`、`chat.attachPrivacyNote`、`chat.membersOnlyShort`、`chat.disappearingMessages`、`chat.disappearingOff`、`chat.disappearing24h`、`chat.disappearing7d`、`chat.disappearingNote`、`chat.reportConversation`；**2026-12-17 入口迁移后旧 `chat.disappearing*` 5 键迁为 `settings.disappearing.*`（NL-3 后为 title/off/nextSignIn/day1/days3/days7/note/nextSignInNote/readFailed，en + zh-Hans；`hours24` 已移除）并从 `chat` 移除**。阶段 2 新增 7 键（en + zh-Hans）——`chat.zoomHintBrowse`（`Pinch to zoom · Swipe to browse` /「双指缩放 · 左右滑动浏览」）、`chat.previousPhoto`（`Previous photo` /「上一张图片」）、`chat.nextPhoto`（`Next photo` /「下一张图片」）、`chat.viewerPosition`（`N of M` /「第 N 张，共 M 张」）、`chat.viewerPrivacyNote`（`Server copies are deleted 7 days after sending, or sooner once the recipient confirms receipt.` /「服务器副本在发送 7 天后删除，或对方确认收到后提前删除。」）、`report.targetLine`（`Target: …` /「举报对象：…」）、`report.thisMessage`（`this message` /「这条消息」）。C 类新增键（Steven 预加，en + zh-Hans）——`report.receiptIdLabel`（`Report ID` /「举报编号」）、`report.receiptTimeLabel`（`Received at` /「受理时间」）、`report.receiptDone`（`Done` /「完成」）、`report.categoryHint`（`Choosing a category submits immediately.` /「选择分类后立即提交。」）、`report.messageCopied`（`Message copied.` /「消息已复制。」）、`profile.noteSaved`（`Note saved.` /「备注已保存。」）、`chat.recordingLimitReached`（`1:00 limit reached — sending` /「已达 1:00 上限，正在发送」）。二级/三级界面沿用既有 `report.*`、`profile.*`、`blocked.*`、`chat.*DeniedTitle/Body`、`chat.openSettings`、`media.pick.max`、`settings.permissionDenied / permissionRestricted / permissionOpenSettings` 等键。
- 实现批第一步必须关闭项（阶段 1/2 均已落码）：**P1-2** 严格地址口径（ContactPage / ReportSheet 改昵称 + 短地址，无昵称仅短地址；`Copy address` 复制规范小写完整地址 `kl1…`，`displayAddress` 仅用于界面展示）；**P1-5** MediaViewer 接入 `useDialogFocus`（初始焦点、Tab 陷阱、关闭归还焦点到缩略图）、`.viewer-notice` 底部安全区、保留 Escape / 关闭按钮 / 缩放提示 / 失败重试；**i18n 落地**（改值 + 新键 en/zh-Hans，评审检查 zh-Hans 无漏键）。
- P2 实现约定：Quiet Dock 化二级弹层与菜单（`sheet-dock` / `dock-row` / `dock-option` / `rec-panel`），所有弹层接入 `useDialogFocus` + `aria-labelledby` + `menuKeyboard`，Disappearing 选项用 `role="menuitemradio"` + `aria-checked` 而非仅 ✓（`menuKeyboard` 支持 `menuitem` / `menuitemradio` / `menuitemcheckbox`；Disappearing 面板 C 类已 Quiet Dock 化（原型与实现 territory 同步落码，Vera 复核通过（2026-12-17）；2026-12-17 迁至 SettingsScreen，保留 `menuitemradio` + `aria-checked`））；token 对齐（pending notice → Signal；over-limit、failed status、report block failed 用 `--danger` 或 muted，不误用 Brass；移除 mic active / voice-dot 的 Brass；send 44；`.composer-plus` 视觉 38 / `::after inset:-4px` 命中 44；members-only 虚线 + Brass 会员点（**2026-12-25 更新：加号改实线边且不降不透明度、麦克风去虚线轮廓仅降不透明度，composer pill 去边框，详见文首 2026-12-25 条与 §2.15**））；紧凑控件热区 44/48（`.icon-btn` 视觉 32 / 默认 `::after inset:-7px` 命中 44，Android 平台类下 `-9px` 命中 48；`.composer-plus` Android `-6px` 命中 48；`.composer-mic` Android 命中 48）；Members-only 行为对齐（C-8 裁定保留实现）；安全区 / 键盘 / reduced motion（历史口径：原 `max(var(--keel-env-bottom), var(--keel-nav-safe-bottom, 0px))`；2026-12-18 D29 `233b959` 已收敛为单轨 `var(--keel-safe-bottom, 0px)`，见 §2.14）；状态保留清单（§2.15 跨界面实现约定）。
- Vera 追加不阻塞项：
  - **P2-A**：原型 `ctrl-request-expired` 打开 bob 仍显示 pending；实现侧保留 expired / rejected notice 后可重发逻辑，不按原型回退；原型后续评审补状态。
  - **P2-B**：MediaViewer 补齐顶栏 / 文件名大小 / 计数 `1 / N` / 隐私说明 / Prev·Next 44 按钮与 `aria-label`；分页边界按实现 `viewerPaging.ts:55-63 stepIndex` clamp 且两端禁用（原型取模循环需跟随调整）；关闭符号统一 `×`。（阶段 2 已落码）
  - **P2-C**：`.icon-btn` 实际命中 42×42，阶段 2 已统一 `::after inset:-7px` 命中 44；Android 48 用 -9px，由 `html.keel-platform-android` 平台类启用（见未决表）。
  - **P3**：ReportSheet submitting 时 evidence / also-block 禁用（实现已有；2026-12-25 举报简化后 evidence 删除，仅分类/Also block/Close 禁用）；Contact note 64 标量校验沿用实现；§3 会话菜单行补全中文项（本次已补）。**2026-12-23 补充**：ReportSheet 提交中禁用 Close 且 Escape/系统返回不关闭；`RATE_LIMITED` 显示限流提示与 `m:ss` 倒计时，倒计时期间禁用分类/Also block 且不显示重试提示（evidence 已随 2026-12-25 简化删除）；`blockFailedNote` 入口无关；Reject 确认初始焦点 Cancel、成功 Toast；实现与测试已锁定，本节同步。

**2026-12-25 举报简化批次（阶段 0–4；阶段 2 复审 PASS、阶段 3 Rhea PASS）**

- 设计/文案/高保真（阶段 0）：[report-simplification-hifi-20261225.md](report-simplification-hifi-20261225.md) / [.html](report-simplification-hifi-20261225.html)、[report-simplification-copy-20261225.md](report-simplification-copy-20261225.md) 已落盘并经 Vera 复核 PASS（2026-12-25）。
- 契约/内核（阶段 1）：契约 v15（`ReportSubmitRequest = { peer, category }`，旧 `target`/`messageId`/`includePlaintext` 一律 HTTP 400 `invalid_request` → IPC `INVALID_INPUT`），`CONTRACT_VERSION=15`，命令 66 / 事件 14 / 错误码 24 不变；条款版本开发阶段暂维持 `TERMS_VERSION=1`（2026-12-26 回退；举报简化文案/生效日期 2026-12-25 已更新，发布前再统一升 2 并要求重新接受）；服务端 0020 重建最小 `reports` 与 `address_enforcement`（不迁旧举报计数、旧未到期 enforcement 映射 muted 沿用 until、丢弃 `report_access_log`），每日 cron 清过期 muted 的 reports+enforcement 与 legacy R2 `reports/`。
- 服务端（阶段 2，子会话单写，2026-12-25 已落盘）：`handleReport` 仅 `{peer, category}` + HMAC/举报限流 + 禁自我举报 + 惰性清零 + `INSERT OR IGNORE` + 计数 ≥3 mute 24h（不延长）/≥5 永久 ban + 四类同路径 + 不写 R2；`enforceOutboundPolicy` 对 muted 未到期/banned 返回通用 `rate_limited` 429（固定 retryAfter 1h），muted 到期只读放行，读取失败 fail-closed 且内部记日志；仅挡 `/v1/messages`；account-delete 保留最小 reports+enforcement。
- 共享 UI（阶段 3，子会话单写，2026-12-25 已落盘）：消息菜单 CH-05 仅 Copy（历史口径：已被 2026-12-31 长按菜单多项改版与 2027-01-02 图片复制同步取代，现行见 CH-05 与文首 2027-01-02 同步）；会话菜单 CH-08 与请求卡 Report 保留；ReportSheet 去引文/证据/明文/回退，新文案与 `blockFailedNote`，删 `evidenceLabel`/`thisMessage`、保留 `report.report`；`termsAcceptance.test.ts` 断言开发阶段 `TERMS_VERSION===1` 并保留未来 1→2 升级门禁通用测试；`settingsDocs` meta 生效日期 2026-12-25、隐私 legal fence 按 Vera 注记更新；社区准则 4 处落盘于 `packages/ui/src/i18n.ts:1173/1794/2229/2824`；双端桥由 iOS Nova / Android Kian 同步 `{ peer, category }`。验证：15 个 UI 测试文件 202 pass/0 fail、`npm run typecheck --workspace @keel/ui` 通过、`git diff --check -- packages/ui` 通过；Android 桥定向测试 1 pass；Vera i18n 文案复核 PASS（2026-12-25，报告 sha256 `90fa5a41…`），Rhea PASS。
- 评审：阶段 1 Rhea PASS；阶段 2 Cloudflare PM 复审 PASS + david 评审 PASS with notes（N1/N2/N3 已闭合；非阻塞 notes 不阻断）；阶段 3 Vera i18n 复核 PASS、Rhea PASS；阶段 4 文档/高保真/站点 Vera（复核意见已修，待复评）。测试由主 PM/架构师串行执行（同一时刻一个任务、≤4 核）；本批不 commit/push/bump/构建，待主 PM 统一收口。
- 实现状态：阶段 0 已落盘（Vera PASS）；阶段 1 契约 v15 + 内核已落盘并经 Rhea PASS；阶段 3 共享 UI 已落盘并通过测试（Vera i18n 文案复核 PASS（2026-12-25，报告 sha256 `90fa5a41…`），Rhea PASS）；阶段 2 服务端已落盘（2026-12-25；`server` 下 `npx vitest run` 9 个测试文件 199 tests passed、`npm run typecheck` 通过；Cloudflare PM 复审 PASS + david 评审 PASS with notes（N1/N2/N3 已闭合；非阻塞 notes 不阻断；david 报告 sha256 `5935a5a5…`）；新增 N1 banned 防降级守卫/并发回归〔upsert `WHERE state <> 'banned'`〕、N2 cron 隔离、N3 cron 负向/分页用例）；阶段 4 文档/站点已落盘并按 Vera 复核意见返修，待复评。

**裁定补充：Disappearing messages 采用 A+C、入口迁移与发布风险（2026-12-17 主 PM/用户裁定）**

- 方案：**A+C**——UI 接真实 `settingsGet` / `settingsUpdate`；`devCoreClient.ts` 允许持久化 `messageExpirySecs` 供预览/测试。**2026-12-17 用户裁定**：入口从 Conversation 菜单移到 Settings 根页 Security 组；NL-0 契约 v9 `cc7cc95` 已将白名单扩为 `None | 0 | 86400 | 259200 | 604800`（0=下次登录、259200=3 天）；NL-3 UI 已落码 5 选项与双说明（`Off`/`Next sign-in`/`1 day`/`3 days`/`7 days`），说明文案见 §2.15。
- 风险口径：NL-0 契约 v9 `cc7cc95` 已提交；**NL-1 内核**（crates 本地清理/冷启动与重登登录边界全量清理 + 视需要 server/R2 提前删除）仍在实现/待合并。NL-1 落地并验收前该入口**不得随对外发布版本放行（release gate 挂起）**，**不作为已完成隐私功能验收**；NL-3 UI 仅提交设置值/文案，不把 0 当 expiry。

**已知冲突、现状差异与未决项（本次文档同步发现，均未自行发明规范或改动代码）**

| # | 项 | 现状 / 冲突 | 处置 |
|---|---|---|---|
| 1 | i18n 改值 / 新增键 | 阶段 1 已落码（2026-12-17）并经 Vera 复核通过：`i18n.ts` 已改值 `chat.attach` → `Attach photo`、`chat.recordingSlideToCancel` → `Slide up to cancel · 1:00 max`，并新增 10 键（en + zh-Hans，无漏键）；阶段 1 评审通过，可收口 | 无需再补键 |
| 2 | ContactPage 地址与承载形态 | 阶段 2 已修：P1-2 改为昵称 + 短地址（无昵称仅短地址，复制规范小写完整地址 `kl1…`），保留整页结构并按 Quiet Dock token / 触控 44 / 安全区微调；原型为 `sheet-dock` 底部面板 | **裁定：沿用整页结构（不改为底部 sheet）**；本项已关闭（Vera 阶段 2 复核通过（2026-12-17））；地址展示口径 2026-12-21 由定稿方案 A 重新打开并取代（见 §2.15），整页结构裁定继续沿用 |
| 3 | ReportSheet 地址与样式 | 阶段 2 已修：`.sheet.sheet-dock` + `.sheet-handle` + ghost Close + `aria-labelledby`；目标行昵称 · 短地址（无昵称仅短地址）或消息截断引文/媒体摘要，不显示完整地址；`report-check` 按钮（`aria-pressed`、≥44）、2×2 分类（≥44）、submitting 禁用可改控件、错误 `.report-error`（`--danger`）、回执保留 blockFailedNote；`peerNickname`/`messageSummary` 为可选 prop | 2026-12-25 举报简化覆盖：消息引文/媒体摘要与 `messageSummary` 已删除，目标行固定 `reportPeerTargetLabel`；其余沿用。已落码并返修，Vera 复核通过（2026-12-17）；回执文案/按钮与提示句已按 C-4 / C-5 对齐 |
| 4 | 回执呈现与按钮 | C-4 已落码，Vera 复核通过（2026-12-17）：`Report received` 顶栏 ghost `Close` + 卡片两行 `dock-row`（`report.receiptIdLabel` 右 `.value.mono` `receipt.reportId`；`report.receiptTimeLabel` 右 `.value` 绝对时间）+ 主按钮 `report.receiptDone`（Done/完成，`onClose`）；移除旧 `.secondary` Close；旧 `t.report.receiptId/receiptTime` 不再使用 | 已落码，Vera 复核通过（2026-12-17），已提交 `cff9722` |
| 5 | Report 提示句 | C-5 已落码，Vera 复核通过（2026-12-17）：Also block 之后、提交中之前显示 `.hint.report-hint` `report.categoryHint`（`Choosing a category submits immediately.` /「选择分类后立即提交。」）；原型同位置 | 已落码，Vera 复核通过（2026-12-17），已提交 `cff9722` |
| 6 | 消息复制成功反馈 | C-6 已落码（territory 同步），Vera 复核通过（2026-12-17）：复制成功 toast `report.messageCopied`（`Message copied.` /「消息已复制。」）；键由 Steven 预加 | 已落码，Vera 复核通过（2026-12-17），已提交 `cff9722` |
| 7 | Block 成功 / 备注保存 toast | C-7 已落码，Vera 复核通过（2026-12-17）：Block 成功沿用 `AppTabs` 既有 `blocked.blockedToast`（`Blocked. They can’t message you.`），原型已改同文案；**2026-12-24 v4 起该 key 改为双向句 `Blocked. Neither of you can message the other.` /「已拉黑。双方的消息都无法送达。」，旧单向句作废（见文首 2026-12-24 条）**；备注保存成功显示 `profile.noteSaved` `ob-toast`（`role="status"` `aria-live="polite"`，约 2400ms 清空），失败仍回滚 + `noteSaveError` | 已落码，Vera 复核通过（2026-12-17），已提交 `cff9722` |
| 8 | Members-only 入口点击 | 旧实现（截至 0.3.46）：iOS 点击直达付费墙；Android / 桌面显示 `Members only` 短 toast；服务端 `membership_required` 使用既有 `membersOnlyTitle/Body` inline notice | **2026-12-21 新裁定（主 PM 审阅通过，用户全权委托）**：旧 C-8 口径由媒体门禁方案 A 取代——统一说明弹窗（iOS FREE「查看会员方案」→ 会员页；Android/桌面 `androidNote`/`desktopNote` +「关闭」；无价格/订阅/恢复/商品加载）；旧 inline notice 退役，`membersOnlyShort` 保留；待 union 4409 后共享 UI 实施（见 §6.3 / §13 媒体入口行）；本项重新打开并挂实现排期 |
| 9 | 侧栏/菜单关闭形态 | 阶段 1 已 Quiet Dock 化（Vera 2026-12-17 评审通过，已提交 `828a492`）：Message / Conversation / Attach 原为 `.sheet.sheet-dock` + Close；**2026-12-29 起 Message 改为 `.msg-menu` 浮动玻璃卡片（见 §2.15）**，Conversation / Attach 仍为 `.sheet.sheet-dock`；阶段 2 已落码 ReportSheet `.sheet.sheet-dock`；C-9 已落码：Disappearing 面板 Quiet Dock 化（`.sheet.sheet-dock` + `.sheet-handle` + `.sheet-head` + `.dock-group-card` 内 `dock-row` 三项 + `.dock-note`；原型已改、实现 territory 同步，保留 `menuitemradio` + `aria-checked`）；2026-12-17 入口迁移至 Settings 根页 Security 组，仍由 `SettingsScreen.tsx` 承载同款面板；Contact 按裁定保留整页 | 已统一，Vera 复核通过（2026-12-17），已提交 `cff9722`；Message 浮动卡片见 2026-12-30 同步 |
| 10 | MediaViewer 关闭符号 / 分页边界 | 阶段 2 已按 P2-B 落码：关闭 `×`、顶栏 `Photo` + `1 / N`、`viewer-meta`（NL-3 起有 `filename` 显示文件名，无则 `Photo` + plaintextSize 大小）、`viewer-actions` Prev/Next 与 `1 of N`、隐私说明、分页 `stepIndex` clamp 两端禁用；原型关闭栏 `←`、`image-step` 取模循环 | 实现口径为准；原型待后续跟随调整 |
| 11 | 原型 request-expired 演示 | `ctrl-request-expired` 后打开 bob 仍显示 pending（P2-A） | 仅原型演示缺口，不写入规范；实现保留 expired / rejected 可重发逻辑 |
| 12 | Contact 备注输入字号 | C-12 已关闭：原型备注输入内联 `font-size: 16px`（与实现 `.profile-input` 16px 基线一致） | 已关闭（原型已改，Vera 复核通过（2026-12-17）） |
| 13 | Disappearing messages 内核消费 | NL-0 契约 v9 `cc7cc95` 已提交（白名单含 0/259200，0 不进内层 exp）；NL-3 UI 已落码 5 选项与双说明（Off/Next sign-in/1 day/3 days/7 days）；NL-1 内核（crates 本地清理/冷启动与重登全清 + 视需要 server/R2 提前删除）仍在实现/待合并 | 入口保留在 Settings 但 **release gate 挂起**：NL-1 落地并验收前不得随对外发布版本放行，不作为已完成隐私功能验收 |
| 14 | 60 秒录音到限提示 | C-14 已落码（territory 同步），Vera 复核通过（2026-12-17）：到限自动发送并显示 `chat.recordingLimitReached`（`1:00 limit reached — sending` /「已达 1:00 上限，正在发送」），键由 Steven 预加 | 已落码，Vera 复核通过（2026-12-17），已提交 `cff9722` |
| 15 | memberLocked 边缘判定 | 阶段 2 已修：`ChatScreen.tsx` 的 `memberLocked` 纳入 `membershipEnforced(membership)` 且用 `useSyncExternalStore` 订阅 membership store（会员状态变化即时刷新入口锁定态） | 已关闭（Vera 阶段 2 复核通过（2026-12-17）） |
| 16 | 未知 `messageExpirySecs` 值 | 阶段 2 已修：`selectedExpiry` 对非 null 未知值取 `"unknown"` 哨兵，不高亮任何选项；`expiryLabel` 仅对 `null` 返回 `Off`，未知非 null 值返回空串。2026-12-17 入口迁移后由 `settingsSections.ts` 的 `normalizeMessageExpirySetting` / `messageExpiryLabel` 等价承接：未知/读失败行值留空、面板不高亮任何项并提示 `settings.disappearing.readFailed` | 已关闭（Vera 阶段 2 复核通过（2026-12-17））；迁移后由 Settings 测试锁定 |
| 17 | MediaViewer 文件名 | 已解决（NL-3，2026-12-17）：契约 v9 提供 `MessageAttachment.filename`（内层 `atts[].fn`），`ChatScreen` 传 `fileName`，有值显示文件名、无则回退 `Photo`；大小仍 `plaintextSize`；长文件名 ellipsis 防撑破 | 已关闭 |
| 18 | RequestsScreen 举报目标昵称 / 请求卡地址行 | **C-18 UI 部分已关（锁定 UI 表现）**：`RequestsScreen.tsx` 用 `peerDisplayName(request.peerNickname, request.peer)` 过滤昵称；请求卡有昵称显示昵称 + 短地址上下两行、无昵称仅短地址一行，不渲染完整地址；两处 Report 打开路径同时保存 `request.peer` 与 `request.peerNickname`，ReportSheet 传 `peerNickname`；`.req-actions button` 44px（iOS）+ Android 48px 热区；测试锁定 | UI 表现已关；完整 C-18 / B2 内核/契约部分仍挂 B2 |
| 19 | Android 48dp 图标热区 | C-19 已落码（territory 同步：`html.keel-platform-android` 平台类下 `.icon-btn::after inset:-9px` 命中 48×48、`.composer-plus::after inset:-6px` 命中 48、`.composer-mic::after inset:-2px` 命中 48；iOS 维持 44pt）；另修复 `.viewer-close` 恢复 `position: relative`，`::after` 命中区按 padding box 实际为 44×44 / Android 48×48 | 已落码，Vera 复核通过（2026-12-17），已提交 `cff9722` |
| 20 | Copy address 大小写 | Android 验收发现 Contact 页复制全大写 `displayAddress`，会话菜单/账号页复制规范小写 `kl1…`；裁定全应用复制一律规范小写、展示可大写/短地址。已改 `ContactPage.tsx` 用 `copyAddressText(address)` 并移除 `displayAddress` import；`chatQuietDockStage2.test.ts` 断言同步；文档 Copy 口径统一 | 已统一，Vera 复核通过（2026-12-17） |

### 13.5 消息正文地址与链接（2026-12-25 设计草案）

| 交付项 | 状态 | 备注 |
|---|---|---|
| UX 规格 / 双语文案 / 高保真 | Vera 复评 PASS（2026-12-25）；Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务） | [message-links-hifi-20261225.md](message-links-hifi-20261225.md) / [.html](message-links-hifi-20261225.html)、[message-links-copy-20261225.md](message-links-copy-20261225.md)；本文 §2.18、§3、§4.6、§5、§10 已同步 |
| `messageLinks.ts` 纯逻辑 | 已落盘；Rhea 返修（P2×2/P2×3）已修复，Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务） | tokenizer（完整地址候选 + 显式 http(s) URL）；地址结束边界与 URL 候选切分按 Rhea P2-2/P2-3 修复（测试列项见 hifi §8）；`new URL()` 校验/尾部标点处理、地址校验内存缓存与缓存竞态修复（P3-2）、异常 fail-closed |
| `ChatScreen` / `MessageText` / 确认面板 | 已落盘；Rhea 返修（P2×1 路由数据源/P3-1）已修复，Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务） | 新增 `messageLinks.ts`、`MessageText.tsx`、`MessageLinkSheet.tsx`；改动 `ChatScreen` / `OutboxBubble` / `NewChatScreen` / `AppTabs` / `backRouter` / `i18n` / `styles` 与 `KeelApp` 一行白名单；正文与媒体 caption（收发双向）统一渲染；本地会话判定用 `conversationList()` + `blockList({localOnly:true})` 真实内核语义（不再 mock blocked 行）；本人地址判定 `isUsableOwnAddress` fail-closed；`.sheet.sheet-dock` + `useDialogFocus`；长按 Copy 与 `pressSuppressed` 保持 |
| `NewChatScreen` / `AppTabs` / `backRouter` 预填 | 已落盘；Rhea 返修（P2×1 路由）已修复，Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务） | `openNewChatPage(state, string\|{prefillAddress})` 新重载、无参行为不变；top 已是 new 且带 prefill 替换为新 page（新 token），无 prefill 保持 draft；`consumeNewChatPrefill` 清 token 保留 `prefillAddress`；`AppTabs.openNewChatWithAddress`/`consumePrefillToken`；`NewChatScreen` 的 `prefillAddress`/`prefillToken`/`onPrefillConsumed` 与 `lastPrefillTokenRef` 一次性消费、`displayAddress` 大写、不自动聚焦/lookup/send；`openConversationByAddress` 沿用 `openChat`；`hidden_at`/入站 pending 已知遗留按未知地址预填 |
| i18n / styles / 定向测试 | 已落盘；Rhea 返修已修复，Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务） | `Strings.messageLink` 11 键（en/zh-Hans）；`.message-link`、`.message-link-value`；全量共享 UI 测试 1684 / 1684 pass / 0 fail、`npm run typecheck --workspace @keel/ui` 出口 0、`git diff --check -- packages/ui` 出口 0（返修前 1683 / 1683 pass 为基线） |
| 站点文案 | 无变更 | 本需求无隐私/数据/站点文案变化；`site-keel` 三页无消息内链接文案，不改 |
| 实现与评审顺序 | Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务） | Vera 复评 PASS；共享 UI/时序交 Rhea；Rhea 返修复评已 PASS；不 commit/push/bump/构建 |

### 13.6 自动解密消息与延迟解密信封（2026-12-26，契约 v16）

| 交付项 | 状态 | 备注 |
|---|---|---|
| 冻结设计 / 文案 / 高保真 | 设计冻结（Steven）；本批只同步文档，不改冻结文件 | [delayed-decrypt-review-20261225.md](delayed-decrypt-review-20261225.md)（sha256 `558dd0674f9f56ffd2a81c97e109e31c13acb2d7ce846e1e6e50e652c9a99668`）/ [delayed-decrypt-hifi-20261225.html](delayed-decrypt-hifi-20261225.html)；en/zh 文案见 i18n `settings.autoDecrypt.*` / `chat.envelope.*` / `requests.envelope.aria` |
| 阶段 1 契约 / 内核 | 已落盘；david 评审 PASS with notes（2026-12-26） | 契约 v16（命令 67 新增 `message_reveal`，事件 14/错误码 24 不变）；`Settings.autoDecryptMessages` 取代 `autoDecrypt`、默认 true、旧键忽略、显式 null/类型错误 `INVALID_INPUT`；设置文件失败关闭（不重写、有效 false、`settings_get` INTERNAL、仅显式保存自动解密可恢复）；`message_list` sealed、`lastPreview` 省略、`request_list` `filtered`/`previewMessageId`；`message_reveal` 权限/`NOT_FOUND`/只读/zeroize；spam 单源 + 25 共享向量（`check-contracts.mjs` / Rust 测试） |
| 阶段 2 双端壳桥 | 已落盘；rhea / rhea-ts 评审 PASS with notes（2026-12-26） | iOS/Android 壳 `settings_get_result`、`auto_decrypt_messages` 迁移、`message_reveal` core 方法/command/`invoke_handler` 与守卫；双端 TS core 适配器 `messageReveal` 转发及契约测试 |
| 阶段 3A 共享 UI 延迟解密模块 | 已落盘；rhea-r2 评审 PASS with notes（2026-12-26） | `packages/ui/src/delayedDecrypt/`：`plaintextCache`（进程内存、peer map、clientId 别名、epoch、LRU 1,000、不落盘/不日志）、`setting` 控制器（fail-closed、保存中阻塞加载、失败保留原值）、`visibility` 纯决策、`MessageBodyGate`/`MessageEnvelope`、`revealClient`（15s 超时、错误映射、epoch 丢弃）、`lifecycle`/对账器/签清、`outboxBody` |
| 阶段 3B 页面接线 | 已落盘；rhea-r2 评审 PASS with notes（2026-12-26） | `SettingsScreen` Security 4 行与 switch（`aria-busy`/disabled、错误优先级）、`settingsSections` 顺序、`ChatScreen` Gate/信封态隔离/揭示后聚焦/未知内层类型系统提示、`RequestsScreen` 过滤卡 Show→紧凑信封/揭示后聚焦引文、`KeelApp` 绑定/生命周期/对账、`ChatsScreen` 本地删除清理、`styles.css` token 与 reduced-motion |
| 阶段 4 文档同步 | 完成（2026-12-26） | 更新 `docs/contract/ipc-matrix.md`、`docs/contract/v3-draft.md`、`docs/product/requirements.md`、`docs/tech/requirements.md`、`docs/tech/cache-cleanup-design.md`、`docs/design/ui.md`、`docs/design/prototype.md`；不改代码/测试/契约常量；不 commit/push/bump/构建 |
| 阶段 5 端到端 / DOM 验证 | 未做 | 浏览器/DOM 组件行为验证与真机验收留后；不阻塞阶段 4 文档同步 |
| 已知非阻塞观察 | 记录 | R1：未知内层类型揭示后的 `.msg.system.msg-unknown` 系统提示不可聚焦；R2：`messages-expired` 在开关开启态的清缓存闭合需阶段 5 复核；R3：阶段 5 浏览器/DOM 验证未做 |
| site-keel 隐私/条款页评估 | 只读评估，无需改动 | 现有隐私/条款一致声明消息端到端加密、服务器仅中转/暂存密文、明文只存在设备；未声称强制自动显示或明文上传，无「自动解密开关」或「明文保留」冲突；不改站点文件（另见隐私页既有与延迟解密无关的 stale “Push notifications are not currently enabled” 句，属既有遗留，本批不处理） |

---

## 14. 建议落地顺序（仅排期参考）

1. 应用壳与导航（当前共享 UI 为 3 tab；0.3.10 布局批次改为 2 tab Chats / Settings + New chat 全屏子页 / 桌面左侧栏 / 根页与子页页头返回规则 / 锁定页）。
2. 首启四步（条款与创建/导入、助记词、密码、Done 昵称/地址）。
3. Chats、消息请求、会话页、消息长按菜单、输入与发送（文字、图片、语音，含会员门槛与权限拒绝）。
4. New chat（两步：Step 1 多行自适应地址框 + 内嵌 Next/原生粘贴卡/扫码行 + 页内本人分享卡，Step 2 首条消息 + Send request + 请求等待说明；无步骤条/Paste 按钮）与 Chats 页头 Share your address 地址跳转入口。
5. Settings（用户确认四组 + 账号卡；账号页与预置头像、改密码、锁档位、黑名单、App permissions、存储与数据、导出、删除账号、会员）。
6. 举报、拉黑、恢复购买/提前续买、Help & legal（条款入口可达性同 0.3.10 复核）。
7. 演示模式、截图、无障碍与中英文回归。

**当前排期口径（2026-12-16 用户确认高保真设计后更新）**：用户已确认高保真设计、主 PM review 通过并进入 **0.3.10** 实施（版本 bump 0.3.10）；共享 UI 由 **Nova 单写者**在语音路由共享 UI 之后**串行**实现，两平台 PM 同步壳侧边界；本批验收三项 = 语音路由、各类条款、最新布局设计（法务正文 Android 0.3.9 已 PASS 不重验，条款入口可达性随布局复核）。实现完成后由 iOS/Android PM 发设计验收，按 §13.1 15 项清单与原型逐条核对，偏差列清单回报。每一步完成后单独验收；在代码与真机验收前，本文所有条目保持“未开始/待实现/待验收”，不得提前写成已完成。
