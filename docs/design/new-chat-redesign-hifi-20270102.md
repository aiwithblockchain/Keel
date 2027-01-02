# 新建聊天改造 · 高保真规格（2027-01-02）

> 设计线产出（Steven）。范围：Chats 页头 `+` 菜单（`.sheet-dock` 底部弹层）、「我的信息 / My info」页（演进 `ShareAddressScreen`）、「添加对方 / Add someone」页（演进 `NewChatScreen`）、扫码层沿用与关键状态示意。只写 `docs/design/`；不改代码、不改共享构建清单、不 commit/push。
> 配套文件：[new-chat-redesign-hifi-20270102.html](new-chat-redesign-hifi-20270102.html)（单文件高保真原型）、[new-chat-redesign-copy-20270102.md](new-chat-redesign-copy-20270102.md)（zh/en 最终文案表）。
> 基线：`main` HEAD `c726047`（0.3.80）。文中的生产类名、token、i18n 键均按当前源码核对；新增项以「建议」标注。
> 隐私：文中与原型中的地址均为占位示例（`KL1MYINFO…` / `KL1DEMO…` / `KL1PEER…`，64 字符伪地址），二维码为占位图形，不编码任何真实地址，不含任何真实用户数据。

---

## 0. 摘要

1. **入口收敛**：删除 Chats 页头左侧分享图标；Chats 页头右侧 `+` 成为唯一的新建入口，点击弹出双选项菜单（`+` 菜单）。Chats 空态改为 主按钮「添加对方」+ 次按钮「我的信息」。桌面侧栏 `New chat` 按钮弹出同一菜单。消息链接预填 / 深链仍直接进「添加对方」页，不弹菜单。
2. **`+` 菜单**：采用现有 Quiet Dock 底部弹层 `.sheet-wrap > .sheet.sheet-dock`（不用锚定 `+` 下方的下拉浮层，取舍见 §1.3）。两个选项：①「我的信息 / My info」②「添加对方 / Add someone」，各带一行说明、图标与 chevron，min-height 60px（实测单行约 67px、两行约 86px）。
3. **「我的信息 / My info」页**：全屏子页（返回 + 标题），隐藏底部 tab。居中身份卡 = 头像 56 + 昵称（无昵称回退短地址）+「我的 Keel 地址」标签 + 可选中完整地址（等宽、可折行，`displayAddress` 大写显示）+ 220×220 二维码 + 一行说明；卡下主按钮「复制地址」+ 次按钮「保存二维码」；`role="status"` 反馈；**移除扫码动作**；地址未就绪显示加载态；`profileGet` 失败不阻塞地址/二维码。
4. **「添加对方 / Add someone」页**：Step 1 保留现有地址输入区（多行自适应 textarea + 内嵌「下一步」+ 原生粘贴菜单 + Enter 前进 + 占位与提示）与扫码整行入口（仅扫码能力可用时显示）；**删除页内本人二维码/地址/复制卡**（`ShareAddressCard`）。**本人地址拦截**：规范化后等于自己的地址时不进入 Step 2，提示「这是你的 Keel 地址，请分享给朋友，让他们添加你。」+「查看我的信息」跳转到「我的信息」页。地址框 `aria-label` 改为目标导向的「对方的 Keel 地址 / Their Keel address」（原 `newChat.addressLabel`「我的 Keel 地址」语义与输入目标相反）。Step 2 标题改为「发送请求 / Send request」，其余结构、语义、错误与成功路径全部沿用。
5. **扫码层**：既有相机权限拒绝/受限/不可用/启动失败/读取失败、手动输入、本人地址/多码/非 Keel/校验失败状态与文案全部沿用；扫码成功回填地址并留在 Step 1，不自动前进。扫码入口只保留在「添加对方」Step 1。
6. **请求关系不变**：发送成功 → CH-02 待接受（Pending）；对方接受 → 正常会话；收到的请求仍从 Chats 请求条进 `RequestsScreen`，不并入 `+` 菜单。不改业务规则、不改内核/契约、不改共享构建清单。
7. **双端壳侧**：预计无 Swift/Kotlin 改动（iOS 原生导航按钮由 `nativeChrome.ts` 从 DOM `[data-native-action]` 自动派生；删除分享按钮后原生左侧按钮自动消失）。页面 kind 建议继续复用 `shareAddress` / `new`（见 §1.7）。

---

## 1. 信息架构与导航

### 1.1 入口与去向

| 入口 | 位置 | 动作 | 去向 |
|---|---|---|---|
| `+` | Chats 页头右侧（Lock now 之后，最右） | 打开 `+` 菜单 | `.sheet-dock` 底部弹层 |
| 空态主按钮「添加对方」 | Chats 空态 `.empty-actions` | 直接进入 | 「添加对方」页 Step 1（`new`） |
| 空态次按钮「我的信息」 | Chats 空态 `.empty-actions` | 直接进入 | 「我的信息」页（`shareAddress`） |
| 桌面侧栏 `New chat` 按钮 | `.tabbar-new`（≥900px） | 打开 `+` 菜单 | 同一底部弹层（桌面为居中底部卡片，见 §1.3） |
| 消息链接地址确认面板 `Send message`（未知地址） | `MessageLinkSheet` | 直接进入，预填地址 | 「添加对方」页 Step 1（不弹菜单） |
| 外部深链 / 地址链接路由 | `openNewChatPage(state, { prefillAddress })` | 直接进入，预填地址 | 「添加对方」页 Step 1（不弹菜单） |

- 删除：Chats 页头左侧分享图标（`.chats-share`、`data-native-action="share"`、`onShareAddress`）。`t.chats.shareAddress` 废弃。
- 收到的消息请求入口不变：Chats 请求条 → `RequestsScreen`；不并入 `+` 菜单。

### 1.2 Chats 页头

- 结构（web 页头，Android / 桌面 / 无原生导航时可见）：`h1`（绝对居中，不变）+ 右侧 `Lock now`（`.icon-btn.chats-lock`，`data-native-action="lock"`）+ `+`（`.header-cta`，`data-native-action="newChat"`）。左侧为空。
- `+` 视觉不变：32×32 盒、18px 填充气泡加号 `NewChatIcon`、无边框无底色、`::after` 扩至 44×44 热区。
- `+` 语义：`aria-label` 保持 `t.chats.newChat`（`New chat` /「新建聊天」）；新增 `aria-haspopup="dialog"`、`aria-controls="chats-new-menu"`、`aria-expanded`（开/关同步）。
- 打开态（web）：`.header-cta[aria-expanded="true"]` 加 `background: var(--surface-2); border-radius: 10px;`（iOS 原生栏无此态，可忽略）。
- iOS 原生导航：`nativeChrome.ts` 读取 `.chats-head [data-native-action]` 生成原生按钮；删除 `share` 按钮后原生左侧为空、右侧仍为 `lock` + `newChat`，点击 `newChat` 经 `window.__keelNativeChromeAction` 回放隐藏 web 按钮的 click → 打开菜单。**不需要改 Swift**（`NativeChromeBridge.mm` 对 `share` 的映射成为死分支，可留待后续清理）。

### 1.3 `+` 菜单（`.sheet-dock` 底部弹层）

**取舍（为什么不用锚定 `+` 下方的下拉浮层）**

| 维度 | 锚定 `+` 下方浮层 | `.sheet-dock` 底部弹层（采用） |
|---|---|---|
| iOS 原生导航 | `.chats-head` 在 `html.keel-native-nav-visible` 下 `display:none`；`+` 由 UIKit 导航栏绘制，WebView 拿不到它的实时矩形，浮层只能按固定偏移猜测，且需处理原生栏与 WebView 的层级 | 与头部位置无关；`nativeChrome.ts` 的 `OVERLAY_SELECTOR` 已包含 `.sheet-wrap`，弹层打开时原生栏自动让位 |
| Android / 桌面 | 需要另一套定位（web 页头 / 桌面侧栏按钮） | 同一结构三端一致；桌面用居中底部卡片（见下） |
| 200% / 320px | 窄屏或大字号下锚定浮层易贴边、溢出或被键盘挤压 | 底部弹层宽度自适应、内容可纵向增长、不依赖锚点 |
| 复用 | 新造浮层组件与焦点/关闭逻辑 | 复用现有 Quiet Dock 弹层（`.sheet-wrap` / `.sheet.sheet-dock` / `.dock-option`）与 `useDialogFocus` + `useMenuKeyboard`（`[role="menuitem"]`）及 `prefers-reduced-motion` 规则 |
| 代价 | 无 | 不是“从 `+` 生长出来”的视觉连续；弹层从底部出现，离 `+` 较远 |

> 若后续团队坚持锚定浮层，可只替换外壳（`.sheet-wrap` → 锚定层），两个选项行（§下）内容与交互原样复用。本期定稿为底部弹层。

**结构（自上而下）**

```
.sheet-wrap (fixed inset 0, z 30, align-items flex-end, background var(--scrim); role="dialog" aria-modal="true" aria-labelledby="chats-new-menu-title"; id="chats-new-menu"; onClick 仅当 event.target === event.currentTarget 时关闭——新增实现)
  └ .sheet.sheet-dock.new-chat-menu
      ├ .sheet-handle                     36×4、圆角 999、--line-strong、居中、margin 0 auto 10px
      ├ .sheet-head                       h2#chats-new-menu-title 「新建聊天 / New chat」20/600 + button.ghost[data-native-close][aria-label=t.report.close] 「关闭 / Close」
      ├ .dock-group.new-chat-menu-list (role="menu" aria-labelledby="chats-new-menu-title")
      │   ├ button.dock-option.new-chat-menu-option[role="menuitem"]  （我的信息 / My info；初始 tabindex=0）
      │   └ button.dock-option.new-chat-menu-option[role="menuitem"]  （添加对方 / Add someone；tabindex=-1，由 useMenuKeyboard roving）
      └ （无额外说明行）
```

- 语义与现有 Attach 弹层（`ChatScreen.tsx:5515-5585`）同一写法：`role="dialog"` / `aria-modal` / `aria-labelledby` 在 `.sheet-wrap` 上；列表容器 `role="menu"` + `aria-labelledby`；选项原生 `<button role="menuitem">`；关闭 ghost 带 `data-native-close`（`nativeChrome.ts:341/504` 查询 `.sheet-wrap [data-native-close]` 供 iOS 原生叠加关闭按钮使用，漏带则原生关闭按钮不出现）。

- 弹层本体：`background: var(--sheet-bg)`；`border-top: 1px solid var(--border-control)`；圆角 `20px 20px 0 0`；内边距 `10px 16px calc(22px + var(--keel-safe-bottom, 0px))`；`max-height: 82%`；`overflow-y: auto`（沿用 `.sheet`）。
- 桌面 ≥900px：同一 `.sheet-wrap` 内 `.new-chat-menu` 改为居中底部卡片：`max-width: 480px; width: calc(100% - 48px); margin: 0 auto 24px; border-radius: 16px; border: 1px solid var(--border-control);`（`align-items: flex-end` 不变）。
- 选项行：复用全局 `.dock-option`（`styles.css:7806`，无父级限定，现有 Attach 弹层同用；全局规则为 `display:flex; align-items:center; gap:12px; width:100%; min-height:60px; padding:10px 12px; border:1px solid var(--control-border); border-radius:14px; background:var(--surface)`，内含 `.dock-icon` 36×36 / 圆角 10 / `--surface-2` 底 / 图标 18px `--text`、`.grow`、`strong` 17/600/1.25、`.sub` 13/1.35 `--text-muted`、`.chev` 18 `--text-muted`）。**本次微调一律限定在 `.new-chat-menu` 作用域，不修改全局 `.dock-option` / `.dock-icon` 规则**，避免污染现有 Attach 弹层：
  - `.new-chat-menu .dock-option { padding: 12px; text-align: left; color: var(--text); }`；`.new-chat-menu-list { gap: 10px; }`（覆盖 `.dock-group` 的 8px）
  - `.new-chat-menu .dock-icon { color: var(--accent-ink); }`；`.new-chat-menu .dock-icon svg { width: 20px; height: 20px; }`；`.new-chat-menu .sub { line-height: 1.4; }`
  - 图标：
    - 我的信息：二维码图标（四角定位块 + 点阵，线性 1.8）
    - 添加对方：人物加号图标（线性 1.8）
  - `.grow`：`strong` 17/600 `--text`（「我的信息 / My info」/「添加对方 / Add someone」）+ `.sub` 13px/1.4 `--text-muted`（说明一行，可折两行）：
    - 我的信息：「出示二维码或复制地址，让别人添加你 / Show your QR code or copy your address so others can add you」
    - 添加对方：「输入地址或扫描对方的二维码 / Enter an address or scan their QR code」
  - `.chev`：`›` 18px `--text-muted`。
  - 行高：min-height 60px；实测普通字号单行约 67px（zh 两项 67.4px）、两行约 86px（en「My info」说明两行 85.6px）；200% 字号随内容增长，不截断、不固定高度。
- 顺序：我的信息 在上，添加对方 在下（按用户给定顺序；空态则以「添加对方」为主按钮）。

**交互与状态机**

| 事件 | 行为 |
|---|---|
| 点击 `+`（或桌面 `New chat`、iOS 原生 `newChat`） | 打开弹层；`aria-expanded="true"`；初始焦点落第一项「我的信息」；打开时记住触发元素 |
| 点击选项 | 先关闭弹层，再导航：我的信息 → `openShareAddressPage`（重置 Chats 栈，返回回 Chats 列表）；添加对方 → `openNewChatPage`（重置 Chats 栈，返回回 Chats 列表） |
| 点击遮罩 `.sheet-wrap` 空白 | 关闭弹层；焦点回 `+`（桌面回侧栏 `New chat` 按钮）。**新增实现**：在 `.sheet-wrap` 上加 `onClick`，仅当 `event.target === event.currentTarget` 时关闭（同 `ConversationActionSheet.tsx:143-147` 的写法）；现有 Attach `.sheet-dock`（`ChatScreen.tsx:5515-5585`）没有遮罩点击关闭 |
| 点击「关闭 / Close」 | 关闭；焦点回触发元素（关闭 ghost 带 `data-native-close`；iOS 原生叠加关闭按钮经 `nativeChrome.ts:504` 回放 pointerdown + click 到该按钮） |
| Escape | 关闭；焦点回触发元素 |
| Android 系统返回 / 页头返回 | 菜单打开时优先关闭菜单并回焦，不离开 Chats 页（沿用对话框返回优先级） |
| 菜单打开时 | `.sheet-wrap` 本身不会使底层 `inert`，须显式并入现有 `modalOpen` 机制：`ChatsScreen.tsx:2162` 的 `modalOpen` 加上菜单开合（`actionConversation !== null || confirmConversation !== null || newChatMenuOpen`）→ `.content.chats` 得到 `inert`（`ChatsScreen.tsx:2241`）；并经 `AppTabs` 的 `modalOpen` prop（`AppTabs.tsx:1210/1268`）使 `.tabbar` 与 `.tab-panels` inert（桌面侧栏 `New chat` 在 `ChatsScreen` 之外）。菜单状态若提升到 `AppTabs`（§12 风险 11），同样把 `newChatMenuOpen` 并入传给 `AppTabs` 的 `modalOpen`。不改变会话数据、不发起网络请求 |

- 状态：`closed`（默认）→ `open` → `closed`（取消）或 `navigating`（选中后立即关闭并导航）。
- 焦点与键盘：复用现有两个 hook，不另写方向键逻辑——
  - `useDialogFocus(open, dialogRef, close, '[role="menuitem"]:not([disabled])')`（`dialogFocus.ts`：Escape、初始焦点 = 首个 `menuitem`、Tab 陷阱；`dialogRef` 指向 `.sheet-wrap`）；
  - `useMenuKeyboard(open, listRef, close)`（`menuKeyboard.ts`：`MENU_ITEM_SELECTOR` 只认 `[role="menuitem"]` / `menuitemradio` / `menuitemcheckbox`，提供 roving tabindex、↑/↓ 循环、Home/End、跳过 disabled；`listRef` 指向 `.dock-group`）；
  - 与 `ChatScreen.tsx:1038-1043 / 1075` 的 Attach 弹层同一组合。初始焦点在首项「我的信息」；↑/↓ 在两项间循环；Enter / Space 由原生 `<button>` 激活；Tab 只在「关闭」与当前选项（roving tabindex=0）之间循环；关闭后回焦触发元素。

### 1.4 Chats 空态

```
.chats-empty
  ├ strong 「还没有会话 / No conversations yet」           （不变，17/600）
  ├ p.hint  「新聊天以消息请求开始。添加对方开始聊天，或分享你的地址让别人添加你。」
  └ .empty-actions (max-width 260, gap 10)
      ├ button.primary.empty-cta   「添加对方 / Add someone」   （主，全宽，44/48px）
      └ button.secondary.empty-cta 「我的信息 / My info」       （次，全宽，44/48px）
```

- 空态不展示完整地址或二维码；`添加对方` → `openNewChatPage()`；`我的信息` → `openShareAddressPage()`。
- 说明文案（`chats.emptyBody`）改为同时覆盖两个动作（见文案表）。

### 1.5 桌面侧栏（≥900px）

- `.tabbar-new`（`New chat` 主按钮）点击由「直接进入 New chat」改为「打开 `+` 菜单」（`onClick={() => setNewChatMenuOpen(true)}`）；图标与文案不变。
- 弹层为居中底部卡片（§1.3）；关闭后焦点回 `.tabbar-new`。
- 桌面其余不变：侧栏 220px、Chats / Settings 两目的地、底部地址块；内容区单列；「我的信息」「添加对方」仍是内容区全屏子页（带返回），桌面左侧栏不隐藏。

### 1.6 消息链接预填与深链

- 不变：`MessageLinkSheet` 的 `Send message`（未知地址）→ `openNewChatWithAddress(canonical)` → `openNewChatPage(state, { prefillAddress })`，直接压入 `{ kind: "new", prefillAddress, prefillToken }`，**不弹 `+` 菜单**。
- `NewChatScreen` 的一次性 `prefillToken` 消费、预填大写显示形式、不自动 lookup / 不自动前进、Step 1 返回 Chats 列表：全部沿用。
- 已存在/当前会话/本人地址的地址链接路由不变（沿用 `resolveAddressMessageRoute`）。

### 1.7 页面 kind 与返回路由（建议）

| 页面 | 建议 kind | 说明 |
|---|---|---|
| 我的信息 | 复用 `shareAddress`（内部名保留） | `pageHidesTabs` 与 `edgeSwipeRouteCovered` 已包含 `shareAddress`；`openShareAddressPage` 重置 Chats 栈、栈顶已是 `shareAddress` 时不重复压栈；iOS 原生导航标题由 `h1` 派生，无需改壳 |
| 添加对方 | 复用 `new` | 同上；`prefillAddress` / `prefillToken` 不变 |
| 从「添加对方」进入「我的信息」 | 新增 `pushShareAddressPage(state)`（建议） | 在 Chats 栈顶直接压入 `{ kind: "shareAddress" }`（不重置栈）；返回时 `pop` 回「添加对方」，地址输入与 Step 2 草稿保留（`new` 页仍挂载在栈下，`inert`）；栈顶已是 `shareAddress` 时不重复压栈 |

- 返回行为：
  - 「我的信息」（从菜单 / 空态进入）：返回 → Chats 列表；系统返回、iOS 左缘滑动返回（D36 已覆盖 `shareAddress`）同。
  - 「我的信息」（从「添加对方」本人地址提示进入）：返回 → 「添加对方」Step 1，保留已输入的地址与错误/提示状态。
  - 「添加对方」Step 2 返回 → Step 1，保留地址与首条消息草稿并清除错误（不变）；Step 1 返回 / 系统返回 → Chats，清空草稿（不变）；发送中返回直接离开、不重发（不变）。
- 两页均不显示底部 tab（沿用 `pageHidesTabs`）。

---

## 2. 「我的信息 / My info」页（演进 `ShareAddressScreen`）

### 2.1 页面结构

```
.page.my-info-page (background var(--share-address-bg))
  ├ .chats-head（返回 .icon-btn[data-native-action="back"] + h1「我的信息 / My info」）
  └ .content.my-info（纵向、居中、可滚动；padding 16px 16px 32px；gap 16）
      ├ （ownAddress 就绪）
      │   ├ .my-info-card (width 100%, max-width 340, padding 20px 16px, radius 16, bg var(--surface), border 1px var(--line), 居中, gap 8)
      │   │   ├ AvatarImage 56×56（圆，border 1px --line-strong；默认派生头像占位）
      │   │   ├ p.my-info-name          17/600 --text，可折行（overflow-wrap anywhere）
      │   │   ├ p.my-info-label         12px --text-muted，「我的 Keel 地址 / My Keel address」
      │   │   ├ p.my-info-address.mono  13px/1.55 --text，可选中（user-select:text），word-break:break-all，左对齐；内容为 displayAddress(ownAddress)（大写；旧页为原样小写）
      │   │   ├ div.qr-frame.my-info-qr 220×220，透明底，path fill var(--text)，aria-hidden
      │   │   └ p.my-info-lede          13px/1.55 --text-muted，居中，max-width 260px
      │   ├ .my-info-actions (width 100%, max-width 340, flex column, gap 10)
      │   │   ├ button.primary   「复制地址 / Copy address」（min-height 48）
      │   │   └ button.secondary 「保存二维码 / Save QR」（min-height 48）
      │   └ p.my-info-status.hint (role="status" aria-live="polite"，min-height 18px，居中，13px --text-body)
      └ （ownAddress 未就绪）
          └ p.hint.my-info-loading (role="status")「正在加载资料… / Loading profile…」；两个按钮禁用
```

- 页面背景沿用 `--share-address-bg`（浅色 `#F7F9F8`、深色 `#0b1220`），卡片 `--surface` + `1px --line` 描边，保证浅色下白卡与页面有区分。
- 地址块：`.my-info-address` 采用 `background: var(--input-bg); border-radius: 8px; padding: 8px 10px; width: 100%; text-align: left;`，作为可选中文本的明确区域；内容为 `displayAddress(ownAddress)`（大写显示），复制写入规范小写 `kl1…`（`copyAddressText(ownAddress)`，与现状一致）。
- 二维码：沿用 `AddressQr`（`qrMatrix`，ECC medium，quiet zone 4 模块），容器 220×220、透明底、`path { fill: var(--text) }`（浅色深模块 / 深色浅模块），`aria-hidden="true"`（地址文本已提供等价信息）。
- 昵称：`peerTitle(profile?.nickname, ownAddress)` —— 有昵称显示昵称；无昵称或 `profileGet` 失败回退短地址（`shortAddress`，前 12 + `…` + 后 5）。头像：`profile?.effectiveAvatarId ?? 0`，失败回退默认派生头像（id 0）。
- 移除：底部三枚圆形悬浮动作（`.share-address-actions`：扫一扫 / 复制 / 保存二维码），**不再有扫码动作**；移除 `onScanRequest` prop；`AppTabs` 中「从分享页扫码后转 New chat」的两段 effect 一并退役（扫码只从「添加对方」进入）。

### 2.2 动作与反馈

| 动作 | 触发 | 行为 | 反馈（`role="status"` 行，2400ms 后清空） |
|---|---|---|---|
| 复制地址（primary） | 点击 | `copyAddressText(ownAddress)` | 成功 `t.settings.address.copied`「已复制 / Copied」；失败 `t.settings.address.copyFailed`「复制失败，请手动选择文本。/ Couldn't copy. Select the text manually.」 |
| 保存二维码（secondary） | 点击 | `qrPngBase64(ownAddress)` → `platform.saveImageToGallery(png, qrImageFileName(ownAddress))`；进行中 `saving=true` 按钮禁用 | 成功 `t.shareAddress.saved`「已保存到相册 / Saved to Photos」；失败 `t.shareAddress.saveFailed`「二维码保存失败 / Couldn’t save the QR code.」 |
| 返回 | 页头返回 / 系统返回 / iOS 左缘滑动 | `onBack()` | — |

- 地址未就绪：两个按钮 `disabled`（`copy` 同时 `copyDisabled`）；保存进行中仅保存按钮禁用。
- 反馈行常驻占位（`min-height: 18px`），避免出现/消失时布局跳动。
- 不自动读取剪贴板、不自动保存、不弹系统权限以外的提示。

### 2.3 加载与失败

- `ownAddress === null`：只显示加载行 + 禁用按钮（不显示空卡）；地址就绪后替换为卡片。
- `profileGet` 失败：静默回退（默认头像 + 短地址作名称），地址、二维码、两个动作不受影响；不显示错误。
- 二维码编码失败（`qrMatrix` 抛错，理论不发生）：`AddressQr` 返回空，卡片仍保留地址文本与两个按钮。

### 2.4 可访问性

- 标题 `h1`；返回按钮 `aria-label=t.back`；卡片内头像 `aria-hidden`（装饰）；地址文本可选中；二维码容器 `aria-hidden="true"`。
- 复制 / 保存按钮为可见文字按钮（无需 `aria-label`）；状态行 `role="status" aria-live="polite"`。
- 焦点顺序：返回 → 复制地址 → 保存二维码；打开页面不自动聚焦按钮（避免弹出键盘/读屏抢焦点）。

---

## 3. 「添加对方 / Add someone」页（演进 `NewChatScreen`）

### 3.1 标题

| 步骤 | 标题（`h1` / 原生导航标题） | i18n |
|---|---|---|
| Step 1 | 添加对方 / Add someone | `newChat.title`（修改） |
| Step 2 | 发送请求 / Send request | 复用 `newChat.sendRequest` |

- 返回逻辑不变：Step 2 返回 → Step 1（保留地址与首条消息草稿、清错误、`resolvedAddress` 置空，再次 Next 重新校验）；Step 1 返回 / 系统返回 → Chats（清空草稿）；发送中返回直接离开、不重发。

### 3.2 Step 1 结构

```
.page (h1「添加对方 / Add someone」)
  └ .content.new-chat (gap 16)
      ├ .new-chat-group
      │   ├ .new-chat-address-field
      │   │   ├ textarea#keel-new-address（rows=1，自适应增高，去换行，Enter 前进且忽略 IME 组字，disabled = busy!==null）
      │   │   │   占位「「粘贴识别」或手动输入 Keel 地址 / “Paste to recognize” or enter address」
      │   │   │   aria-label = newChat.addressLabel「对方的 Keel 地址 / Their Keel address」，aria-required
      │   │   └ button.primary.new-chat-next（内嵌右侧，43px 高，14/600）
      │   │       空地址/查询中禁用；查询中显示「正在校验地址… / Checking address…」
      │   └ 槽位（三选一）：
      │       ├ p.hint.new-chat-address-hint   默认：「应用不会猜测或自动更正地址。」（id keel-new-address-hint）
      │       ├ p.hint.bad[role=alert]         无效 / 未找到 / 网络错误 / 校验失败（id keel-new-address-error，aria-invalid，aria-describedby 指向它）
      │       └ .new-chat-self[role=alert]     本人地址拦截（见 3.3；aria-describedby 指向它，不设 aria-invalid）
      ├ button.new-chat-scan（仅 scanEntryAvailable；busy 时禁用）
      │   图标 26px --accent-ink + 标题 16/600「扫描二维码 / Scan QR」+ 副标题 13「扫描对方的二维码名片 / Scan their QR code card」+ chevron 20px --accent-ink
      └ （无「分享你的地址」区块）
```

- **删除**：`.new-chat-share-block`（`sharePrompt` / `shareHint` / `ShareAddressCard`：220 QR + `My Keel address` 标题 + 完整地址 + 复制按钮 + 反馈）。`ShareAddressCard.tsx` 不再被任何页面使用，可删除（`src` 仅 `NewChatScreen.tsx:37/740` 引用；测试 `shareAddress.test.ts`、`layoutRedesign.test.ts` 仍引用旧组件/旧结构，须同批更新或删除，见 §9）。`newChat.sharePrompt`、`newChat.shareHint` 废弃。
- 扫码行点击前先 blur 地址框再打开扫码层（不变）；回填地址并留在 Step 1，不自动前进（不变）。
- 地址 helper 与错误共用字段下同一槽位（现状）；本人地址拦截复用同一槽位，显示 `.new-chat-self` 块。地址框 `aria-describedby` 随槽位在 `keel-new-address-hint` / `keel-new-address-error` / `keel-new-address-self` 间切换（与现有实现一致：`NewChatScreen.tsx:641-645`、`:696`、`:701`；`aria-invalid` 仅在错误槽位时为 `true`）；原型已同步补齐。

### 3.3 本人地址拦截

- 判定：`ownAddress` 可用且 `normalizePeerAddress(address.trim()) === normalizePeerAddress(ownAddress)`（大小写不敏感；与 `newChatFlow.ts` 现有规范化一致）。判定在 `goNext()` 里、`directoryLookup` 之前进行；命中时不发网络请求、不进入 Step 2、`busy` 保持 `null`。
- 呈现（`.new-chat-self`，`role="alert"`，id `keel-new-address-self`）：

```
.new-chat-self (padding 10px 12px; border-radius 12px; background var(--surface-2); border 1px var(--line); flex column; gap 2px; align-items flex-start)
  ├ p.new-chat-self-text   14px/1.55 --text-body：「这是你的 Keel 地址，请分享给朋友，让他们添加你。/ This is your own Keel address. Share it so others can add you.」
  └ button.new-chat-self-action (min-height 44; padding 0 2px; border 0; background none; color var(--accent-ink); font-size 15px; font-weight 600)
       「查看我的信息 / View my info」+ chevron ›
```

- 点击「查看我的信息」→ `pushShareAddressPage`（§1.7）打开「我的信息」页；返回回到本页，已输入地址与 `.new-chat-self` 提示仍在（`new` 页仍挂载）。
- 输入变化（`onChange`）即清除拦截状态（与现有 `setError("")` 同步），回到默认 helper。
- 语义：地址格式本身合法（不是 invalid），因此 `aria-invalid` 不置 `true`；`aria-describedby` 指向 `keel-new-address-self`。

### 3.4 校验与错误（沿用）

| 结果 | 触发 | 呈现（字段下槽位，`role="alert"`，`aria-invalid=true`） | 后续 |
|---|---|---|---|
| 空地址 | 输入 `trim()` 为空 | —（Next 禁用） | — |
| 查询中 | 点击 Next / Enter | Next 显示「正在校验地址… / Checking address…」并禁用；地址框禁用；扫码行禁用 | 成功 → Step 2；失败 → 下方错误 |
| 本人地址 | 规范化后等于 ownAddress | `.new-chat-self` 拦截块 | 不前进，不发请求 |
| 无效地址 | `directoryLookup` 抛 `INVALID_INPUT` | 「这不像一个有效的 Keel 地址。/ That doesn’t look like a Keel address.」 | 留在 Step 1；输入即清错 |
| 未找到 | `lookup.exists === false` | 「此地址没有 Keel 账号。/ No Keel account at this address.」 | 同上 |
| 网络错误 | 抛 `NETWORK` | 「网络错误，请重试。/ Network error. Try again.」 | 同上；页面离线仍可进入 |
| 校验失败 | 其他异常 | 「无法校验此地址，请重试。/ Couldn’t check this address. Try again.」 | 同上 |

- 校验通过后：`resolvedAddress = lookup.address`（canonical），进入 Step 2，聚焦首条消息框，内容区回滚顶部（不变）。

### 3.5 Step 2 结构（标题改为「发送请求 / Send request」，其余沿用）

```
.page (h1「发送请求 / Send request」)
  └ .content.new-chat
      ├ .new-chat-recipient（To 12px muted + shortAddress 15/600 单行省略 + Change 44px 热区 aria-label="Change address"）
      ├ .new-chat-group
      │   ├ .field：label「第一条消息 / First message」+ .new-chat-req「必填 / Required」+ input#keel-first-message（placeholder「打个招呼… / Say hello…」，enterKeyHint=send，aria-required，aria-invalid 于错误/超限时置 true，aria-describedby = keel-first-message-note + 可选 keel-first-message-limit + 可选 keel-first-message-error）
      │   ├ p.hint.new-chat-note#keel-first-message-note 「第一条消息将作为消息请求发送（仅文字）。对方接受后，你才能继续发送或添加图片和语音。/ Your first message is sent as a message request (text only). They need to accept before you can send more or add photos and voice.」
      │   └ p.composer-limit#keel-first-message-limit（仅 near / over 时出现；over 加 .over，role=status aria-live=polite）
      └ .new-chat-cta-group
          ├ p.hint.bad#keel-first-message-error[role=alert]（发送失败 / 被拉黑 / 自己拉黑，位于按钮上方）
          ├ button.primary.new-chat-send（空消息、超限、busy 时禁用；发送中「正在发送… / Sending…」；aria-describedby="keel-new-send-hint"）
          └ p.new-chat-cta-hint#keel-new-send-hint（空消息时「请先填写第一条消息，才能发送请求。/ Write a first message to enable Send request.」；有消息后隐藏但保留槽位）
```

| 状态 | 呈现 | 说明 |
|---|---|---|
| 空消息 | Send request 禁用；CTA 下提示可见 | — |
| 已输入 | Send request 启用；CTA 下提示隐藏保留槽位 | — |
| 接近上限 / 超限 | 字段下 `composer-limit` 提示（约 3.7 KiB 上限，`MAX_FIRST_REQUEST_TEXT_BYTES`）；超限时禁用发送、不自动截断 | 文案沿用 `t.chat.textNearLimit` / `t.chat.textTooLong` |
| 发送中 | 按钮「正在发送… / Sending…」禁用；返回直接离开、不重发 | 复用 `clientId` 防重复 |
| 发送失败（未落盘） | 按钮上方 `role="alert"`「发送失败，请重试。/ Couldn’t send. Try again.」，留在 Step 2，保留文本与 client id | — |
| 被拉黑 | 按钮上方 `role="alert"`「你已经被拉黑，无法发送建立会话的请求。/ You’ve been blocked. You can’t send a request to start a conversation.」 | 服务端 `BLOCKED` 或 `failureKind: "blocked"` |
| 自己拉黑 | 按钮上方 `role="alert"`「消息无法送达：你已拉黑对方，无法发送建立会话的请求。解除拉黑后可重新发送。/ Not delivered. You blocked this person, so you can’t send a request. Unblock them to send again.」 | `readOwnBlockedLocal` 为 `true` 时；读取失败/不可用回退通用 blocked 文案（fail-closed） |
| 已落盘 / expired | 按现有 `persisted` 探测 → 直接打开 CH-02 | 不变 |
| 发送成功 | 打开该会话 CH-02（`relation: "requested"`），页面显示「请求已发送，等待对方接受。…」，输入区禁用，不额外弹窗；Chats 列表该会话带「待接受 / Pending」徽标 | 沿用现有；原「添加对方」页卸载并清空草稿 |

### 3.6 扫码层（沿用）

- 入口：仅「添加对方」Step 1 的 `.new-chat-scan` 行（`scanEntryAvailable` 为真时）。「我的信息」页不再有扫码。
- 打开前 blur 地址框；`html.scanning` 时隐藏 `.app-tabs` / `.tabbar`，WebView 背景透明（相机预览由壳侧原生层承载）。
- 成功：`onScanned(canonical)` → 停止会话 → 回填地址到 Step 1 输入框、清错误/结果、留在 Step 1、不自动前进；调用方一次性消费。
- 手动输入：`onManual` → 停止会话 → 回到「添加对方」Step 1 并聚焦地址框（`addressFocusRequest` / `focusOnMount` 既有机制）。
- 关闭（✕）：停止会话 → 回到「添加对方」Step 1，保留已输入内容。
- 权限/失败卡片与提示（文案全部沿用 `t.scan.*`）：

| 状态 | 标题 | 正文 | 按钮 |
|---|---|---|---|
| 相机权限已关闭（denied） | 相机权限已关闭 / Camera access is off | Keel 需要相机来扫描二维码；画面只在本地识别，不保存、不上传。/ Keel needs the camera to scan QR codes. The picture is read on this device and never saved or uploaded. | 打开设置（primary）+ 手动输入地址（ghost） |
| 相机被系统限制（restricted / limited / 不可请求的 notDetermined） | 相机被系统限制 / Camera access is restricted | 如为设备限制，需在「设备管理」或家长控制中调整。/ If this is a device restriction, adjust it in device management or parental controls. | 打开设置 + 手动输入地址 |
| 相机不可用（unavailable） | 相机不可用 / Camera unavailable | 这台设备没有可用的相机，可以手动输入地址。/ This device has no usable camera. Enter the address instead. | 手动输入地址（ghost） |
| 相机启动失败（failed） | 相机启动失败 / Couldn’t start the camera | 相机可能正被其他应用占用，请重试。/ The camera may be in use by another app. Try again. | 重试（primary）+ 手动输入地址（ghost） |
| 无法读取相机权限（error） | 无法读取相机权限 / Couldn’t check camera access | 请重试，或手动输入地址。/ Try again, or enter the address instead. | 重试（primary）+ 手动输入地址（ghost） |

| 取景提示（`scan-notice`，3s，单条） | 文案 | role |
|---|---|---|
| 本人地址 | 这是你自己的地址 / That’s your own address | status |
| 多码 | 画面里有多个二维码，请只对准一个 / More than one code in view. Scan them one at a time. | status |
| 非 Keel | 这不是 Keel 地址 / That’s not a Keel address | alert |
| 校验失败 | 地址校验失败，请重新扫描 / That address didn’t verify. Scan it again. | alert |

- 布局：取景框边长 `min(240, available − 170)`、下限 160（`scanLayout`）；可用高度 ≥ 330 时显示提示「对准对方的地址二维码 / Point at the address QR code」；手电筒按钮 56px 圆形（仅 `torchCapable && previewing`）；底部「手动输入地址 / Enter the address manually」整行按钮；顶栏 ✕ 32px 圆形（热区 44）。扫码层固定深色（不随浅色主题变化）。

---

## 4. 视觉规范

### 4.1 Token（全部复用 `styles.css`，不新增主题 token）

| 用途 | 深色 | 浅色 |
|---|---|---|
| 页面/弹层底 | `--bg` #0b1220、`--sheet-bg` #0b1220 | `--bg` #FFFFFF、`--sheet-bg` #FFFFFF |
| 我的信息页底 | `--share-address-bg` #0b1220 | `--share-address-bg` #F7F9F8 |
| 卡片/选项行底 | `--surface` rgba(233,244,242,.055) | `--surface` #FFFFFF |
| 次级底（图标盒/拦截块/状态条） | `--surface-2` rgba(233,244,242,.095) | `--surface-2` #E9F1EF |
| 输入/地址块底 | `--input-bg` rgba(233,244,242,.055) | `--input-bg` #EDEEEF |
| 文字 | `--text` #e9f4f2、`--text-body` .84、`--text-muted` .58 | `--text` #0B1220、`--text-body` #1F2A33、`--text-muted` #52616B |
| 强调/链接/焦点 | `--accent-ink` #5eead4、`--accent` #5eead4、`--on-accent` #0b1220、`--focus-ring` #5eead4 | `--accent-ink` #0B6E66、`--accent` #5EEAD4、`--on-accent` #0B1220、`--focus-ring` #0B6E66 |
| 线/描边 | `--line` .13、`--line-strong` .24、`--control-border` = `--line` | `--line` .12、`--line-strong` .24、`--border-control` #7A8791、`--control-border` = `--border-control` |
| 遮罩 | `--scrim` rgba(11,18,32,.72) | `--scrim` rgba(11,18,32,.32) |
| 扫码（固定深色） | `--scan-fg` #e9f4f2、`--scan-fg-muted` .72、`--scan-border` .18、`--scan-mask` rgba(5,8,15,.55)、`--scan-card-bg` rgba(5,8,15,.82)、`--scan-notice-bg` rgba(5,8,15,.86)、`--scan-accent` #5eead4、`--scan-on-accent` #0b1220 | 同左（不随浅色覆盖） |

### 4.2 尺寸与间距

| 元素 | 规格 |
|---|---|
| 页头 | `.chats-head` min-height 56、padding 12 16、标题 20/600 绝对居中、图标按钮视觉 32×32（24px 线性图标 / 18px `NewChatIcon`）、热区 44×44（`::after`） |
| 底部弹层 | `.sheet.sheet-dock` padding 10 16 calc(22 + safe-bottom)；handle 36×4；head margin-bottom 12；选项行 gap 10；桌面卡片 max-width 480、margin-bottom 24、圆角 16 |
| 选项行 | min-height 60；实测普通字号单行约 67px（zh 两项 67.4px）、两行约 86px（en「My info」说明两行 85.6px）；padding 12；圆角 14；图标盒 36×36 圆角 10；图标 20px `--accent-ink`；标题 17/600/1.25；说明 13/1.4；chevron 18 |
| Chats 空态 | padding 48 20；strong 17/600；hint 17/1.5；`.empty-actions` max-width 260、gap 10；两按钮全宽 44（Android 48） |
| 我的信息卡 | 宽 100% / max 340；padding 20 16；圆角 16；gap 8；头像 56；名称 17/600；标签 12；地址 13/1.55 mono；QR 220×220；说明 13/1.55 |
| 我的信息动作 | 卡下 gap 16；两按钮全宽（max 340）48px、gap 10；状态行 min-height 18、13px |
| 添加对方 | 沿用：`.new-chat-address-field` 圆角 6、内嵌按钮 43px/14px；扫码行 min-height 80、圆角 14、padding 18 14 18 10；Step 2 收件人卡 min-height 56、圆角 12；输入框/按钮沿用 |
| 拦截块 | padding 10 12；圆角 12；文字 14/1.55；动作按钮 min-height 44、15/600 |
| 扫码层 | 顶栏 56；✕ 32（热区 44）；取景框 160–240、圆角 24、角标 22/2px `--scan-accent`；提示 17；手电筒 56 圆形；手动输入 min-height 44；卡片 max-width 280、padding 18、圆角 16 |

### 4.3 浅色 / 深色

- 两套主题全部走语义 token；`+` 菜单、我的信息页、添加对方页在浅色与深色下结构一致。
- 扫码层固定深色（token 在 `:root`，浅色不覆盖），与现有实现一致。
- 对比度（实测，WCAG 2.x）：
  - 浅色：`--text` on `--surface` 18.72:1；`--text` on `--surface-2` 16.31:1；`--text-body` on `--surface-2` 12.73:1；`--text-muted` on `--surface` 6.40:1 / on `--surface-2` 5.58:1 / on `--share-address-bg` #F7F9F8 6.05:1；`--accent-ink` on `--surface` 6.11:1 / on `--surface-2` 5.32:1；`--on-accent` on `--accent` 12.66:1；`--text-muted` on `--input-bg` #EDEEEF 5.51:1；`--text` on `--input-bg` 16.12:1；`--text-body` on `--input-bg` 12.58:1。
  - 深色（半透明按合成 #0b1220）：`--text` on `--surface`(#171e2c) 14.85:1 / on `--surface-2`(#202734) 13.34:1；`--text-muted` on `--surface` 5.47:1 / on `--surface-2` 4.91:1；`--text-body` on `--surface-2` 9.50:1；`--accent-ink` #5eead4 on `--surface` 11.28:1 / on `--surface-2` 10.13:1；`--on-accent` on `--accent` 12.66:1。
  - 扫码层（固定深色；卡片 `--scan-card-bg` rgba(5,8,15,.82)、提示 `--scan-notice-bg` .86 按最不利的纯白取景背景合成 #32343a / #282b31 计）：`--scan-fg` on 卡片 11.07:1、`--scan-fg-muted`(.72) on 卡片 6.57:1、`--scan-fg` on 提示条 12.63:1、`--scan-accent` on 卡片 8.41:1；深色预览背景下分别为 17.63 / 9.16 / 17.71 / 13.39。
  - 全部文字配对 ≥ 4.5:1。非文字：选项行浅色描边 `--border-control` #7A8791 on #FFFFFF 3.68:1；焦点环 `--focus-ring` 浅色 6.11:1 / 深色 12.66:1。

### 4.4 200% 字号与 320px

- 所有容器不写死高度；`strong`/说明/地址/按钮允许折行（`overflow-wrap: anywhere` / `white-space: normal`）。
- 选项行 200% 时图标盒与 chevron 不缩放，文字区增长；说明可折 3 行以上。
- 我的信息页：320px 下卡片 padding 16、QR 220 仍居中（卡片内宽 288 − 32 = 256 ≥ 220）；200% 时标签/说明/按钮文字折行，页面纵向滚动；地址块 `word-break: break-all` 折 4 行以上不横向溢出。
- 添加对方：320px 与 200% 下地址 textarea 自适应增高、内嵌 Next 不换行（`white-space: nowrap`）但可压缩；Step 2 收件人短地址单行省略；拦截块文字折行、动作按钮 44px。
- 扫码层：卡片 max-width 280，200% 时正文折行、按钮增高，卡片可纵向滚动（`.scan-card-wrap` 内容超出时允许滚动——建议补 `overflow-y: auto`）；取景框尺寸只随视口高度变化，不随字号变化。

### 4.5 桌面（≥900px）

- 侧栏 220px（品牌、`New chat` 主按钮、Chats/Settings、底部地址块）；`New chat` 弹菜单（居中底部卡片）。
- 「我的信息」「添加对方」为内容区全屏子页（内容区替换、页头返回）；我的信息卡居中（max 340），添加对方内容沿用单列。

---

## 5. 交互与状态机汇总

### 5.1 `+` 菜单

`closed → open`（`+` / 桌面按钮 / iOS 原生 newChat）→ `closed`（遮罩点击〔新增实现〕/ Close / Esc / 系统返回）或 `navigating`（选项 → 关闭 + 压栈）。
状态：`aria-expanded`、底层 `inert`（并入 `ChatsScreen` `modalOpen` → `.content.chats`；`AppTabs` `modalOpen` → `.tabbar` / `.tab-panels`，见 §1.3）、焦点在首项（`useDialogFocus` + `useMenuKeyboard`）；关闭回焦触发元素。

### 5.2 我的信息

`loading`（ownAddress null）→ `ready`；`ready` 内：`idle → copying → copied | copyFailed`（2.4s 回 idle）、`idle → saving → saved | saveFailed`（2.4s 回 idle；saving 期间保存按钮禁用）。`profileGet` 失败不影响 `ready` 的主内容（仅头像/昵称回退）。

### 5.3 添加对方

```
Step 1 (idle)
  ├ 输入 → idle（清错误/拦截）
  ├ Next/Enter（空）→ 不变（按钮禁用）
  ├ Next/Enter（本人地址）→ self（拦截块；不发请求；输入即清）
  ├ Next/Enter（其他）→ checking → 成功：Step 2（resolvedAddress=canonical，聚焦消息框，回滚顶部）
  │                              └ 失败：idle + error（invalid / notFound / network / checkFailed）
  └ 扫码 → ScanOverlay → accepted：回填地址、留 Step 1、清错误；manual：回 Step 1 聚焦地址框
Step 2 (idle)
  ├ 输入 → idle（清错误）；空消息禁用发送
  ├ Change / 返回 → Step 1（保留草稿，resolvedAddress 置空，清错误）
  ├ Send request / Enter → sending → ok/persisted：打开 CH-02（requested）并卸载本页
  │                                ├ blocked：error（blocked / blockedOwn），回 idle
  │                                └ 其他失败：error（failed），保留文本与 clientId，回 idle
  └ 超限：禁用发送 + composer-limit(over)
```

### 5.4 扫码

沿用 `ScanOverlay` 现有状态机（starting / requesting / previewing / blocked(denied|restricted) / unavailable / failed / error / suspended）与 3 秒单条提示；本次不改。

---

## 6. 无障碍 / 焦点 / 键盘

- `+`：`aria-label`、`aria-haspopup="dialog"`、`aria-controls`、`aria-expanded`；热区 44×44。
- 菜单：`.sheet-wrap[role="dialog"][aria-modal="true"][aria-labelledby="chats-new-menu-title"]`；标题 `h2#chats-new-menu-title`；列表 `.dock-group[role="menu"][aria-labelledby="chats-new-menu-title"]`；两个选项为原生 `<button role="menuitem">`（文本含标题 + 说明）；关闭 ghost 带 `data-native-close`（iOS 原生叠加关闭按钮依赖它，`nativeChrome.ts:341/504`）；初始焦点第一项；复用 `useDialogFocus(open, dialogRef, close, '[role="menuitem"]:not([disabled])')` + `useMenuKeyboard(open, listRef, close)`（roving tabindex、↑/↓ 循环、Home/End；Tab 只在 Close 与当前选项之间循环；Enter/Space 由原生 button 激活）；Esc / 遮罩点击（新增 `onClick`，`event.target === event.currentTarget`）/ 系统返回关闭并回焦触发元素；`prefers-reduced-motion` 下无动画（沿用 `.sheet` 规则）。
- 我的信息：`h1` 标题；返回 `aria-label=t.back`；二维码 `aria-hidden`；地址可选中；状态行 `role="status" aria-live="polite"`。
- 添加对方：地址框 `aria-label`、`aria-required`、`aria-invalid`、`aria-describedby` 指向 helper / error / self 槽位；错误与拦截块 `role="alert"`；Step 2 字段 `label` + `Required`、`aria-describedby` 指向说明/上限/错误；发送按钮 `aria-describedby` 指向 CTA 提示槽；扫码层 `role="dialog" aria-modal="true"`，卡片 `role="alert"`。
- 焦点：Step 2 进入聚焦首条消息框；Step 1 返回不强制聚焦地址框；扫码手动输入返回聚焦地址框；菜单关闭回焦 `+`。
- 触控：所有可点元素 ≥ 44×44（Android 48）；`+` 32 视觉 + `::after` 44；选项行 ≥ 60。

---

## 7. 双端壳侧影响

| 项 | iOS | Android | 说明 |
|---|---|---|---|
| 页头按钮 | 无 Swift 改动 | 无 Kotlin 改动 | `nativeChrome.ts` 从 `.chats-head [data-native-action]` 派生：删除 `share` 按钮后原生左按钮自动消失，右侧保持 lock + newChat；`newChat` 回放隐藏 web 按钮 click → 打开菜单 |
| 菜单弹层 | 无改动 | 无改动 | 纯 WebView 层；`OVERLAY_SELECTOR` 已含 `.sheet-wrap`，原生栏/标签栏在弹层打开时自动隐藏；关闭 ghost 带 `data-native-close`，iOS 原生叠加关闭按钮由 `nativeChrome.ts:341/504` 读取 `.sheet-wrap [data-native-close]` 派生，原生点击回放 pointerdown + click 到该按钮（不带则原生关闭按钮不出现） |
| 系统返回 | 无改动 | 无改动 | 菜单打开时先关菜单（复用现有对话框返回优先级）；页面返回沿用 `backRouter` |
| 左缘滑动返回 | 无改动 | — | D36 已覆盖 `new` 与 `shareAddress`；菜单打开时不触发页面返回 |
| 原生导航标题 | 自动 | 自动 | 标题取 `h1` 文本：我的信息 / 添加对方 / 发送请求 |
| 深色导航栏 | 无改动 | 无改动 | `nativeChrome.ts` 读取 `--bar-bg` 等 token，不变 |
| 扫码 | 无改动 | 无改动 | 沿用既有原生扫码桥 |
| 死代码（可留待清理） | `NativeChromeBridge.mm` 对 `share` 动作的映射；`NativeActionId` 的 `"share"` | — | 不影响功能 |

验收时在真机/模拟器覆盖：iOS 原生栏左按钮消失且 `+` 打开菜单、菜单打开时原生栏隐藏、返回关闭菜单；Android 系统返回关闭菜单、web 页头 `+` 打开菜单；左缘滑动返回在两页正常；深色导航栏与标题正确。

---

## 8. 文案键增删改（摘要；完整表见 copy 文档）

- 新增：`chats.myInfo`、`chats.myInfoDesc`、`chats.addSomeone`、`chats.addSomeoneDesc`、`shareAddress.addressLabel`、`shareAddress.copyAddress`、`shareAddress.lede`、`newChat.ownAddress`、`newChat.viewMyInfo`。
- 修改：`chats.emptyBody`、`shareAddress.title`（→ My info / 我的信息）、`newChat.title`（→ Add someone / 添加对方）、`newChat.addressLabel`（→ Their Keel address / 对方的 Keel 地址；原「我的 Keel 地址」语义与输入目标相反；`shareAddress.addressLabel` 仍为「我的 Keel 地址 / My Keel address」，仅用于「我的信息」页）。
- 复用为标题：`newChat.sendRequest`（Step 2 标题）。
- 废弃：`chats.shareAddress`、`shareAddress.copy`、`shareAddress.scan`、`newChat.sharePrompt`、`newChat.shareHint`。
- 保留不变：`chats.newChat`、`chats.emptyTitle`、`chats.title`、`chats.requests*`、`tabs.*`、`newChat.*` 其余全部、`shareAddress.save/saved/saveFailed`、`settings.address.copied/copyFailed`、`profile.loading`、`scan.*` 全部、`chat.pendingNotice` 等。

---

## 9. 与现有实现差异清单

| 文件 | 改动 |
|---|---|
| `packages/ui/src/ChatsScreen.tsx` | 删除 `.chats-share` 按钮与 `onShareAddress` prop；`+` 增加 `aria-haspopup`/`aria-controls`/`aria-expanded`，点击打开菜单（状态由页面或 AppTabs 持有）；新增 `+` 菜单弹层（`.sheet-wrap[role="dialog"] > .sheet.sheet-dock.new-chat-menu`，列表 `.dock-group[role="menu"]` + 两个 `button.dock-option[role="menuitem"]`，关闭 ghost 带 `data-native-close`，`useDialogFocus` + `useMenuKeyboard`）；`.sheet-wrap` 新增遮罩点击关闭 `onClick`（`event.target === event.currentTarget`，新增实现）；菜单开合并入 `modalOpen`（`ChatsScreen.tsx:2162`）使 `.content.chats` inert（`ChatsScreen.tsx:2241`）；空态 `.empty-actions` 改为主「添加对方」+ 次「我的信息」；桌面 `.tabbar-new`（在 AppTabs）改为打开菜单 |
| `packages/ui/src/AppTabs.tsx` | `openShareAddress` 保留（菜单 / 空态）；新增 `pushShareAddressPage` 供「添加对方」拦截块跳转；移除「分享页扫码 → 开 New chat」两段 effect（819/834 附近）与 `ShareAddressScreen` 的 `onScanRequest`；`.tabbar-new` 点击改为打开菜单（菜单状态可提升到 AppTabs 或留在 ChatsScreen；若留在 ChatsScreen，桌面按钮在 AppTabs 中需能触发同一状态 → 建议菜单状态放 AppTabs 或通过回调）；菜单打开时经 `modalOpen` prop 使 `.tabbar` 与 `.tab-panels` inert（`AppTabs.tsx:1210/1268`） |
| `packages/ui/src/backRouter.ts` | 新增 `pushShareAddressPage(state)`（不重置栈；栈顶已是 `shareAddress` 时原样返回）；`openShareAddressPage`、`openNewChatPage`、`pageHidesTabs` 不变 |
| `packages/ui/src/ShareAddressScreen.tsx` | 重写为「我的信息」：标题 `t.shareAddress.title`；居中卡（头像/名称/标签/地址块/QR/说明）；卡下 primary 复制地址 + secondary 保存二维码；状态行；加载态；移除 `onScanRequest` 与三枚圆形动作；**地址由原样小写 `{ownAddress}`（现 `ShareAddressScreen.tsx:160`）改为 `displayAddress(ownAddress)` 大写显示**（复制仍写入规范小写 `kl1…`，二维码仍编码 `ownAddress`） |
| `packages/ui/src/NewChatScreen.tsx` | 删除 `ShareAddressCard` 引用（`NewChatScreen.tsx:37/740`）与 `.new-chat-share-block`；标题按 step 取 `newChat.title` / `newChat.sendRequest`；`goNext()` 增加本人地址拦截；新增 `.new-chat-self` 渲染与 `onViewMyInfo` prop；其余不变 |
| `packages/ui/src/ShareAddressCard.tsx` | 删除（`src` 仅 `NewChatScreen.tsx` 引用；测试 `packages/ui/test/shareAddress.test.ts`、`packages/ui/test/layoutRedesign.test.ts` 仍引用旧组件/旧结构，须同批更新或删除） |
| `packages/ui/src/i18n.ts` | 按 §8 / copy 文档增删改（en + zh-Hans） |
| `packages/ui/src/styles.css` | 删除 `.chats-share`、`.new-chat-share-*`、`.share-address-actions/-action/-notice/-avatar`（按新结构保留 `.share-address-card/-name/-address/-qr/-loading` 或改为 `.my-info-*`）；新增 `.new-chat-menu*`（含桌面居中卡片 media）、`.my-info-*`、`.new-chat-self*`；**`.dock-option` / `.dock-icon` 的微调只写 `.new-chat-menu .dock-option`、`.new-chat-menu .dock-icon`、`.new-chat-menu-list` 等作用域规则，不改全局 `.dock-option` / `.dock-icon`（现有 Attach 弹层同用）**；`.chats-empty` 次按钮沿用 `.secondary.empty-cta` |
| 测试 | `nativeChrome.test.ts:60`、`appTabs.test.ts:584/595-596`、`shareAddress.test.ts`、`layoutRedesign.test.ts`、`contrast.test.ts:645`、`backRouter.test.ts`、`edgeSwipeBack.test.ts`（逐项见下） |

**测试更新点（行号按当前 `main` 核对）**

- `packages/ui/test/nativeChrome.test.ts:60`：断言 `chats-share` 含 `data-native-action="share"` → 改为断言 `.chats-head` 不含 `chats-share` / `data-native-action="share"`，`+` 仍为 `data-native-action="newChat"`。
- `packages/ui/test/appTabs.test.ts:584/595-596`：引用 `t.chats.shareAddress`、`t.newChat.sharePrompt`、`t.newChat.shareHint` → 随废弃键删除或替换。
- `packages/ui/test/shareAddress.test.ts`：`23` 读 `ShareAddressCard.tsx`；`60-64` 断言 `ShareAddressCard` / `new-chat-share-card` / `new-chat-share-title`（用 `t.newChat.addressLabel`）；`98` 断言 `qr-frame new-chat-share-qr share-address-qr`；`108-117`、`173-183` 断言 `.share-address-actions` / `.share-address-action` 三枚圆形按钮（含 `t.shareAddress.scan` / `copy` 与 `aria-label`）；`242` 断言 `ShareAddressScreen` 带 `onScanRequest={onScanRequest}`；`256` 断言 `NewChatScreen` 内 `<ShareAddressCard … address={ownAddress} … copyDisabled={busy !== null}`；`267/275` 断言 `AppTabs` 的「分享页扫码 → New chat」两段 effect（`kind !== "shareAddress"` 守卫）→ 全部按新结构重写/删除：我的信息卡片 + 复制地址 + 保存二维码 + 状态行、移除扫码与三枚圆形动作、`onScanRequest` 不再传入、`NewChatScreen` 不再含 `ShareAddressCard`、两段 effect 退役。
- `packages/ui/test/shareAddress.test.ts:93-94`（**大写地址变化**）：现断言 `className="share-address-address mono">{ownAddress}</p>` 且 `assert.ok(!shareScreen.includes("displayAddress"))` → 改为断言 `displayAddress(ownAddress)` 大写显示（复制、二维码仍用 `ownAddress`）；`layoutRedesign.test.ts:725` 的 `<AddressQr value={ownAddress} />` 断言保留。
- `packages/ui/test/layoutRedesign.test.ts`：`28` 读 `ShareAddressCard.tsx`；`122-126` 断言 `chats-head` 含 `chats-share` 及其顺序；`212` `.chats-share svg`；`322` 空态不含 `t.chats.shareAddress`；`341-355`、`438-461` 断言 `NewChatScreen` 内 `ShareAddressCard` / `new-chat-share-block` / `sharePrompt` / `shareHint`；`601-611` `.new-chat-share-*` 样式；`728/736` 旧分享页动作与卡片断言；`921` `t.chats.shareAddress.length > 0` → 同批更新为新结构（空态两按钮、`.new-chat-menu*` 作用域样式、我的信息页）。
- `packages/ui/test/contrast.test.ts:645`：`.new-chat-share-card` 在「选择器规则不得硬编码颜色」清单中 → 移除或替换为 `.my-info-*` / `.new-chat-menu*` 等新选择器（`.dock-option` 仍在清单，保持全局规则不动）。
- `packages/ui/test/backRouter.test.ts:337-354`：`shareAddress` 用例保留；新增 `pushShareAddressPage`（压栈 / 栈顶已是 `shareAddress` 不重复压栈 / 从「添加对方」返回保留草稿）。
- `packages/ui/test/edgeSwipeBack.test.ts:355-357`：不变（`shareAddress` 已覆盖）。
- 新增/更新：NewChat 本人地址拦截（规范化相等不调用 `directoryLookup`、不置 `aria-invalid`、`aria-describedby` 指向 `keel-new-address-self`、输入即清）与 `NewChatScreen` 无 `ShareAddressCard` / 无 `sharePrompt` / 无 `shareHint` 断言（以源码断言为主的现有测试风格）。

---

## 10. 文档同步建议（本轮不直接改共享文档）

1. **`docs/design/ui.md` §2.12**：把「2026-12-28 新建聊天页本人分享卡（覆盖上条…）」一条替换为：

   > **2027-01-02 新建聊天改造（入口收敛）**：完整地址展示面中「New chat 页内本人分享卡」改为 **「我的信息 / My info」页**（原 `ShareAddressScreen` 演进，Chats 栈内全屏子页，`shareAddress` kind）：居中身份卡（头像 56 + 昵称，无昵称回退短地址 + 「我的 Keel 地址」+ 可选中完整地址 `displayAddress` + 220×220 二维码 + 说明）+ 卡下「复制地址」主按钮与「保存二维码」次按钮 + `role="status"` 反馈；移除扫码动作。Chats 页头左侧分享图标删除，`+` 菜单（`.sheet-dock`：我的信息 / 添加对方）成为唯一新建入口；空态主按钮「添加对方」+ 次按钮「我的信息」。New chat（「添加对方」）页内不再展示本人二维码/地址/复制卡。其余表面（账号页、首启 Done、联系人页地址卡、消息链接相关表面）不变。

   并把严格地址口径那句中的「New chat 页内本人分享卡」替换为「我的信息页（本人二维码 + 本人完整地址，可复制）」。

2. **`docs/design/ui.md` §13.1 #9**：同上替换「New chat 页内本人分享卡（本人二维码 + 本人完整地址 + 复制，2026-12-28）」为「我的信息页（本人二维码 + 本人完整地址 + 复制地址 + 保存二维码，2027-01-02）」；「Chats 页头分享图标只跳转账号页现有 Copy / Show QR」改为「Chats 页头不再有分享图标；`+` 菜单『我的信息』进入我的信息页」。
3. **`docs/design/ui.md` §1.1 / §2.1 / §13.1 #3、#8**：页头左侧分享图标条目删除；入口表改为 `+` 菜单；#3 New chat 子页标题改为 Step 1「添加对方」/ Step 2「发送请求」，补「Step 1 本人地址拦截 + 查看我的信息」；#8 词表更新为 `Add someone` / `My info` / `View my info` / `Send request`（移除 `Share your address`）。
4. **`docs/design/ui-style-guide.md` 修订 38–42 拆分建议**：
   - 修订 38 中「分享区块 / `ShareAddressCard` / 页内本人二维码」部分被本次替换：拆出为「修订 43 · 新建聊天入口收敛与我的信息页」（`+` 菜单 `.sheet-dock`、我的信息页结构、添加对方页删除分享卡 + 本人地址拦截、`ShareAddressCard` 删除、`chats-share` 删除）。
   - 修订 38 其余（地址 textarea / 内嵌 Next / 扫码行）继续有效，保留。
   - 修订 39（粘贴菜单）、40、41、42 不受影响。
   - 建议在 §3.2 速查补：`.new-chat-self`（`--surface-2` + `--line`）、`.new-chat-menu-option`（复用 `.dock-option` 的 `--surface` / `--control-border`，微调限定在 `.new-chat-menu` 作用域）；§6.4 / §6.13 更新新建聊天页步骤标题与分享区块删除；§11 守卫测试补 `chats-share` 不存在、`ShareAddressCard.tsx` 已删除（`src` 无引用）、`pushShareAddressPage`、我的信息页地址为 `displayAddress` 大写。

---

## 11. 原型覆盖清单（HTML）

- **A 入口与菜单**：A1 Chats 根页（live 可交互：点 `+` 开菜单，菜单内可进入我的信息 / 添加对方并返回；菜单语义与键盘按 §1.3：`.sheet-wrap[role="dialog"]`、`.dock-group[role="menu"]`、`button[role="menuitem"]`、关闭 ghost `data-native-close`、roving tabindex）；A2 `+` 菜单打开态（首项焦点）；A3 Chats 空态（live：两按钮可点，返回回空态）；A4 桌面侧栏 `New chat` 弹菜单（居中底部卡片）。
- **B 我的信息**：B1 默认（昵称+头像；live：复制/保存状态行反馈）；B2 复制成功状态；B3 保存成功状态；B4 地址未就绪加载态；B5 `profileGet` 失败回退（短地址 + 默认头像）；B6 复制失败 / 保存失败状态（同一帧可切换说明）。
- **C 添加对方**：C1 Step 1 空（live）；C2 Step 1 已输入；C3 校验中；C4 未找到错误；C5 网络错误；C6 本人地址拦截（live 可点「查看我的信息」→ 我的信息页 → 返回回到 Step 1 并保留已输入地址与拦截提示）；C7 Step 1 无扫码能力；C8 Step 2 空消息；C9 Step 2 已输入；C10 发送中；C11 发送失败；C12 被拉黑；C13 自己拉黑；C14 超出上限；C15 成功态示意（CH-02 待接受）。
- **交互约定**：仅 `data-live="1"` 的帧（A1、A3、B1、C1）响应输入与页面导航；其余帧为固定状态快照，按钮不改变画面（静态帧的返回按钮标 `data-act="noop"`；A2/A4 的菜单可开关）。
- **D 扫码层**：D1 预览中（取景框 + 提示 + 手电筒 + 手动输入）；D2 相机权限关闭；D3 相机被系统限制；D4 相机不可用；D5 相机启动失败；D6 无法读取相机权限；D7 本人地址提示；D8 多码提示；D9 非 Keel 地址（alert）；D10 地址校验失败（alert）。
- **E 响应式**：E1 320px Chats + 菜单；E2 320px 我的信息；E3 320px 添加对方（本人地址拦截）；E4 200% 菜单；E5 200% 我的信息；E6 200% 添加对方 Step 2；E7 200% 扫码卡片。
- **F 规格摘要**：信息架构表、状态机、a11y、壳侧影响、文档同步、对比度表。

---

## 12. 实现风险

1. **iOS 原生导航与菜单触发**：`+` 在 iOS 原生栏，点击经 `__keelNativeChromeAction` 回放隐藏 web 按钮 click；菜单状态必须由 web 侧在该 click 后打开（与 `openNewChat` 同路径）。若原生栏与 WebView 弹层同时动画，需实测原生栏隐藏时机（`OVERLAY_SELECTOR` 已含 `.sheet-wrap`，打开后原生栏应隐藏）。
2. **`nativeChrome.test.ts:60` 断言** chats-share 存在（`data-native-action="share"`），删除按钮后该测试必改；`layoutRedesign.test.ts:122-126/212/322/921` 也断言 `chats-share` / `t.chats.shareAddress`；`appTabs.test.ts:584/595-596` 对 `t.chats.shareAddress` / `newChat.sharePrompt` / `shareHint` 的引用也需同步（完整清单见 §9）。
3. **`AppTabs.tsx:819/834` 两段 effect** 依赖分享页扫码 → New chat；我的信息页去掉扫码后为死代码，建议同批移除，避免 `onScanRequest` 残留（`shareAddress.test.ts:267/275` 有对应断言，需同批删）。
4. **本人地址拦截需 `ownAddress`**：`NewChatScreen` 已有 `ownAddress` prop（当前仅用于分享卡）；拦截逻辑需处理 `ownAddress` 为空/未就绪时不拦截（照常查询），以及大写/空格输入经 `normalizePeerAddress` 比较。
5. **从「添加对方」进入「我的信息」的返回栈**：`openShareAddressPage` 会重置栈，必须用新的 `pushShareAddressPage` 才能返回「添加对方」并保留草稿；`pageHidesTabs` / `edgeSwipeRouteCovered` 已覆盖 `shareAddress`，无需改壳。
6. **标题 step-aware**：`NewChatScreen` 的 `h1` 文本随 step 变化；iOS 原生导航标题由 DOM 派生，切换 step 后应随之更新（与现有 `h1` 同步机制一致）。
7. **我的信息页加载态**：`ownAddress` 为 null 时按钮禁用且无卡片；`profileGet` 失败必须静默回退，不可显示整页错误。
8. **200% / 320px**：选项行、拦截块、我的信息卡不写死高度；`.scan-card-wrap` 建议补纵向滚动以容纳 200% 卡片。
9. **`ShareAddressCard.tsx` 删除**：`src` 仅 `NewChatScreen.tsx` 引用（`:37/740`）；测试 `packages/ui/test/shareAddress.test.ts`、`packages/ui/test/layoutRedesign.test.ts` 仍引用旧组件/旧结构，`contrast.test.ts:645` 仍含 `.new-chat-share-card`，须同批更新或删除；对应样式 `.new-chat-share-*` 可一并删除。
10. **文案键删除**：`chats.shareAddress`、`shareAddress.copy`、`shareAddress.scan`、`newChat.sharePrompt`、`newChat.shareHint` 删除后需全仓 grep 清理引用——测试 `appTabs.test.ts:584/595-596`、`layoutRedesign.test.ts:322/354-355/921`、`shareAddress.test.ts:113-114/120-121`；历史验收脚本 `client/android/scripts/acceptance/final0311/26-0311-newchat-wizard.mjs` 与 `ui-helpers.mjs` 也引用 `.new-chat-share*` / `sharePrompt` / `shareHint`（一次性历史批次，不随本次更新，重跑需同步）。
11. **桌面菜单状态归属与 `inert`**：`.tabbar-new` 在 `AppTabs.tsx` 渲染，`+` 在 `ChatsScreen.tsx`；两处要打开同一菜单，建议把菜单状态与弹层提升到 `AppTabs`（与 `ChatsScreen` 通过 `menuOpen` / `onOpenMenu` 连接）或提供共享 context，避免两套弹层。无论状态放在哪，菜单开合都要并入 `modalOpen`（`ChatsScreen.tsx:2162` → `.content.chats` inert；`AppTabs.tsx:1210/1268` → `.tabbar` / `.tab-panels` inert）——`.sheet-wrap` 不会自动 inert；遮罩点击关闭需新增 `onClick`（§1.3）。
12. **原生动作 `share` 残留**：`NativeActionId` 与 `NativeChromeBridge.mm` 的 `share` 分支成为死代码，不影响功能，可留待后续清理。
13. **占位数据**：原型中地址与二维码均为占位示例，实现时不得写入任何真实地址或真实用户数据到文档/测试夹具。
14. **iOS 原生叠加关闭依赖 `data-native-close`**：关闭 ghost 必须带 `data-native-close`（`nativeChrome.ts:341/504` 查 `.sheet-wrap [data-native-close]`；原生点击回放 pointerdown + click 到该按钮）。漏带时 iOS 原生 sheet 关闭按钮不出现；现有 Attach / Report / Settings 等弹层均带此属性。
15. **`.dock-option` 全局类**：`styles.css:7806` 的 `.dock-option` / `.dock-icon` 无父级限定且被 Attach 弹层复用；新菜单的 padding / 图标色 / 图标尺寸 / 行距等微调必须写在 `.new-chat-menu` 作用域下，否则会连带改变 Attach 弹层。
