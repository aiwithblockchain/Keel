# 消息正文特殊内容识别与点击 · UX / 高保真规格（2026-12-25）

> 状态：**设计规格草案，Vera 复评 PASS；Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务）；全量共享 UI 测试 1684/1684 pass、typecheck 0、diff-check 0**。范围仅共享 UI；无内核/契约/壳/IPC 变更，无站点/隐私文案变更。配套：[文案表](message-links-copy-20261225.md)、[高保真](message-links-hifi-20261225.html)。实现顺序与评审分工见 §9。

## 1. 范围与非目标

**本期只做两类（用户 2026-12-25 拍板）**

1. **Keel 完整地址**：正文中出现完整 `kl1…` 主网地址（64 字符）；仅识别完整候选，经内核 `addressValidate` 异步校验；单击打开地址确认面板。
2. **显式 `http://` / `https://` 网页链接**：仅识别带显式协议的前缀；`new URL()` 校验；单击打开链接确认面板，经 `core.openExternal` 打开。

**本期不做**

- 手机号、邮箱、邀请/深链、其他链地址/哈希、验证码/纯数字、日期时间；这些一律纯文本。
- 裸域名、`www.` 开头、非 `http(s)` 协议（含 `mailto:`、`keel://`、`javascript:`、`file:` 等）。
- 消息正文以外区域的识别：请求卡引文、会话列表预览、通知、文档/条款、媒体查看器标题、联系人页等保持纯文本。
- 富文本/HTML 渲染、Markdown、自动预览卡片、favicon/站点信任标识、链接安全评级或内容扫描。
- 内核/契约/壳/IPC 命令变更；URL/地址日志、埋点或持久化缓存。
- 消息文字可选、消息长按 Copy 菜单、`pressSuppressed` 抑制语义。三者保持不变。

## 2. 识别与校验（`messageLinks.ts` 纯逻辑）

### 2.1 输出模型

tokenizer 对消息文本做**无损**切分，输出有序片段，不重排、不改写原文：

| 片段 | 含义 | 渲染 |
|---|---|---|
| `text` | 普通文本（含未通过校验的候选、尾部标点） | 原文文字 |
| `url` | 已通过 `new URL()` 的显式 http(s) 链接 | `<button type="button" role="link">`；行内显示原文 token；附带解析后的 `href`、`host` |
| `addressCandidate` | 通过预筛、等待内核校验的 64 字符候选 | 校验完成前按普通文本渲染；`valid:true` 后提升为按钮；否则仍为普通文本 |

flatten 所有片段的原文必须与输入字符串逐字符相等（含空白、标点、大小写、emoji），不得 trim 消息、合并空格或改写地址大小写。

### 2.2 Keel 地址候选预筛

只接受**完整主网地址**候选：

- 总长度恰好 **64 字符**：`kl1` + 61 个 bech32 数据字符（字符集 `qpzry9x8gf2tvdw0s3jn54khce6mua7l`，大小写均可，由内核判定合法性；混写由内核返回 `valid:false`）。
- **起始边界**：候选必须位于文本开头、空白或安全分隔标点之后；不得紧跟在 `[A-Za-z0-9_./:@?&=+~%\\-]` 之后。因此 `keel://kl1…`、`https://example.com/kl1…`、`user@kl1…`、`foo.kl1…` 等 URL/标识符片段中的地址**不识别**。
- **结束边界**：候选后若紧跟 `[A-Za-z0-9_./:@?&=+~%\\-]`（含另一个 `.`）均拒绝；单个 `.` 仅当其后为文本结束、空白或普通句末分隔标点（如 `,` `。` `)` `）` 等非标识符延续字符）才允许，此时 `.` 留在 `text`、不进入候选；也不得紧跟 `…` 或 `...`（省略号截断）。例：`A./path`、`A._`、`A..`、`A.@` 整段纯文本；`A.` 文末、`A. Ok`、`A.,`、`A.。`（A = 64 位地址）为候选 + 标点留文本。
- 不识别：短于 64 位的截断（如 `KL1QYP…`、40 位占位）、`klt1…` 测试网地址（65 位）、旧 `keel1…`、任意省略号包裹的片段。
- 预筛只使用本地字符集/长度/边界规则；**不做本地校验和/解码**，最终合法性只来自内核 `addressValidate`。

示例（均保留原文）：

| 输入 | 结果 |
|---|---|
| `Send to KL1…64字符… thanks` | 64 位地址为候选，其余为普通文本 |
| `(KL1…64字符…)` | 候选，括号留在 `text` |
| `A./path`、`A._`、`A..`、`A.@`（A = 64 位地址） | 整段普通文本（候选后紧跟标识符延续字符/另一个 `.`） |
| `A.` 文末、`A. Ok`、`A.,`、`A.。`（A = 64 位地址） | 地址候选；单个 `.` 与后续标点留作文本 |
| `用于联系：KL1…64字符…。` | 候选（中文标点作为安全分隔符），句号留在 `text` |
| `kl1…63字符` / `kl1…65字符` | 普通文本 |
| `KL1QYP…` / `KL1…64字符…` | 普通文本（截断/省略号） |
| `keel://KL1…64字符…` | 整段普通文本（无地址按钮） |
| `https://example.com/KL1…64字符…` | 整段为 URL（`url` segment），不再识别其中的地址 |
| `klt1…65字符…` | 普通文本 |

### 2.3 地址异步校验与缓存（fail-closed）

- 唯一校验入口：`core.addressValidate({ address: rawToken })`；仅当 `typeof core.addressValidate === "function"` 时调用。
- 仅接受 `answer.valid === true` 且 `answer.canonical` 为非空字符串的结果；页面可显示/导航必须使用该 `canonical`（小写 bech32m），不得使用未校验的原始 token 作为目标地址。
- **fail-closed**：以下任一情况保持普通文本，不出现链接样式、不可点击、不显示任何错误或占位：
  - 命令缺失（非函数）；
  - 调用 reject/抛错、返回形状异常、`valid !== true` 或 `canonical` 为空；
  - 内核尚未返回（校验期间按普通文本展示）。
- 初始渲染不得把候选先渲染成按钮再降级为文本：未确认前始终是普通文本；确认后原位替换为行内按钮，文本内容与宽度不变（不产生重排/闪动）。
- **验证缓存**：在 ChatScreen 会话生命周期内按「原始候选字符串」缓存结果（含有效 `canonical` 与无效/失败结果）并合并在途 Promise；同一条消息重渲染、同一地址在多条消息重复出现不重复调用内核。缓存只在内存，不写持久化存储、不带入日志；锁定/退出登录/卸载会话后丢弃。缺失命令时直接跳过校验，不缓存伪造结果。
- 地址校验是本地只读命令，不触发目录查询、不联网、不自动加联系人。

### 2.4 显式 `http://` / `https://` 链接解析

**候选切分**

- 仅识别显式带 `://` 的 `http://` 或 `https://`（scheme 大小写不敏感）；必须在文本开头、空白或安全分隔符之后（起始边界不得紧跟 `[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]`，允许 `(`、`（`、`《`、引号、空白等），避免把 `keel://https://…`、其他协议或更长 URL 中间片段识别成链接。
- 候选在第一个空白/控制字符或结束处终止；`<`、`>`、反引号（`` ` ``）与 CJK/全角标点/全角引号作为正文安全分隔符中止候选（避免吞并相邻中文正文）；ASCII 单/双引号 `'` `"` 不再作为中间终止符，仅作尾部标点剔除；内部 `'`/`"` 保留并归一化进 URL（例：`https://example.com/search?q=don't` 完整识别；`https://example.com/a，b` 在 `，` 处结束，`，b` 留文本）。
- **尾部标点**从候选尾部迭代剔除，不进入 URL（标点留在 `text`）：
  - ASCII：`.` `,` `;` `:` `!` `?`、成对但**未配对**的 `)` `]` `}`、尾部引号 `"` `'`；
  - 中文全角：`。` `，` `、` `；` `：` `！` `？` `）` `】` `》` `」` `』` `”` `’`（全角标点同时为候选中止符，不进入候选）；
  - 配对括号属于 URL 路径的一部分时保留（如 `https://example.com/a_(b)` 保留内部 `(b)`，只剔除最外层多余的 `)`）。
- 剔除标点后再执行 URL 校验；校验失败时整个原始候选（含标点）为普通文本。

**校验规则（全部满足才成为 `url`）**

1. 原始候选以显式 `http://` 或 `https://` 开头（大小写不敏感），且 `new URL(candidate)` 成功；
2. `protocol` 仅 `http:` 或 `https:`；
3. 无空白/控制字符（`\s`、`\u0000-\u001f`、`\u007f`）且无原始反斜杠 `\`；
4. `hostname` 非空、无 userinfo（`username` 与 `password` 均为空，原始 authority 中也不得出现 `@`）；
5. 无裸域名/`www.`/其他协议：未通过以上任一规则一律普通文本。

**规范化显示与打开**

- 用解析后的 `url.href` 作为完整 URL（`openExternal` 入参、Copy link 内容、面板 URL 显示值）；用 `url.host` 作为 Host 显示值（包含非默认端口；IDN 主机显示为解析后的 punycode，如 `xn--fsqu00a.xn--0zwm56d`）。
- **必须展示完整 host 与完整 URL**：不截断、不省略号、不加协议美化/图标/“安全”标识；不显示原始 Unicode 域名的可混淆形式。
- 完整的 `href` 与 `host` 均为解析后规范化文本；不得用原始候选绕过 `new URL()` 直接传给 `openExternal`。

**示例**

| 输入 | 结果 |
|---|---|
| `See https://example.com/docs?q=1.` | 链接 `https://example.com/docs?q=1`；句号留在文本 |
| `https://example.com/search?q=don't` | 链接完整识别（内部 `'` 保留并归一化） |
| `https://example.com/a，b` | 链接 `https://example.com/a`；`，b` 留在文本 |
| `(http://localhost:3000/a_(b))` | 链接 `http://localhost:3000/a_(b)`；外层 `(` / `)` 留在文本；host `localhost:3000` |
| `https://例子.测试/路径` | 链接，host `xn--fsqu00a.xn--0zwm56d`，href 使用解析后的 punycode/percent-encoded 形式 |
| `example.com` / `www.example.com` | 普通文本 |
| `ftp://example.com`、`mailto:a@example.com`、`keel://x`、`javascript:alert(1)` | 普通文本 |
| `https://`、`https://user:pass@example.com`、`https://@example.com`、`https://exa mple.com` | 普通文本（无 host / userinfo / 空白） |

### 2.5 优先级与重叠

- 先切分并校验 URL，再在剩余 `text` 中预筛地址候选；URL 片段内部不再找地址。
- 同一消息可含多个地址/链接/标点；每个 token 独立工作，弹出面板只针对被点的那个。
- 任何 token 的原文、顺序、大小写均不得被修改；不生成 HTML 字符串、不使用 `dangerouslySetInnerHTML`。

## 3. 行内渲染与交互

### 3.1 `<MessageText>` 覆盖范围

- ChatScreen 中所有消息**正文**与**媒体 caption**统一经 `<MessageText>` 渲染：
  - 收到（`them`）与发出（`me`）的已落库文字气泡；
  - 失败/过期可重试行气泡中显示的文字；
  - 媒体（图片/语音）附带的 caption；
  - 乐观 outbox 文字气泡（若现有组件复用同一正文渲染，则一并接入，保证发送瞬间与落库后观感一致）。
- 不接入：系统消息、`unknown`/`undecodable` 占位、媒体查看器标题/提示、请求卡引文、会话列表预览、通知内容、设置/条款文档、联系人页。长按 Copy 复制原始整条消息文本不变。

### 3.2 行内视觉

- 两类 token 使用同一行内控件 `.message-link`：`<button type="button" role="link">`；语义为“打开动作面板”，不是浏览器原生 `<a>`。
- 行内**保留消息原文**（大小写/百分号/Unicode 原样）；仅在确认后添加样式，不替换文本。
- 样式：
  - 颜色 `var(--accent-ink)`；始终带下划线（`text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 2px`），不只靠颜色表达可点击；
  - `font: inherit; line-height: inherit; padding: 0; margin: 0; border: 0; background: transparent; display: inline; text-align: inherit; overflow-wrap: anywhere; cursor: pointer;`
  - `:active` 可用 `var(--accent-dim)` 轻底（圆角 4px）；`:focus-visible` 使用 `2px solid var(--focus-ring)`、`outline-offset: 2px`（键盘/外接键盘）；hover 仅在 `@media (hover:hover) and (pointer:fine)` 下微调下划线；
  - 深/浅主题沿用现有语义 token，不新增硬编码颜色；在 `me` 气泡的 `--accent-dim` 与 `them` 气泡上均满足 AA 对比度（沿用 `--accent-ink` 现有对比度测试）。
- 行内 token 在气泡内自然换行；长地址/URL 不撑破气泡、不出现横向滚动。无图标、favicon、外部链接符号或“安全”徽标。
- **命中扩张**：按钮以 `::after` 向外扩张命中区（建议 `inset: -10px -3px;`、`content:""; position:absolute;`，按钮 `position: relative`），在不增大行高的前提下提升可点性；不得遮挡相邻控件/媒体查看器点击。由于行内文字可折行、热区不能保证 44×44，本轮以“命中扩张 + 确认面板兜底”接受，真机触控校准列为后续真机验证项（不阻塞本批实现评审）。

### 3.3 单点、长按、键盘与 `pressSuppressed`

- **单击**行内 token：打开对应确认面板；不直接发送、不直接打开浏览器、不直接跳转。
- **长按 450ms**（或桌面右键 / Context Menu / 键盘消息菜单键）：仍由消息气泡既有逻辑打开 CH-05 消息菜单，仅 `Copy`；长按行内 token 与长按气泡文字效果相同（复制整条原文），不得同时触发确认面板。
- 行内按钮不阻断气泡的 pointer 处理：`pointerdown/move/up/cancel/leave` 继续冒泡给 `.msg` 的消息手势；点击行内按钮前必须检查既有 `pressSuppressed()`（长按菜单关闭后短时间内抑制单击），被抑制时不打开面板。手指移动超过既有阈值取消长按并让页面正常滚动。
- 键盘：消息聚焦后 Tab 可到行内按钮；Enter/Space 打开面板；面板内 Tab 陷阱、Esc 关闭、关闭后焦点回到触发的行内按钮（见 §4.4）。
- 普通文字单击无动作；长按仍 Copy。媒体查看器、语音播放等既有手势不变；caption 的 token 单击打开面板，不触发图片查看器（caption 与媒体区域是独立节点）。

## 4. 确认面板

两个面板均复用 `.sheet.sheet-dock` 底部面板样式（桌面端同现有 sheet 规则），并接入 `useDialogFocus` + 系统返回。

### 4.1 地址确认面板（他人 / 本人共用）

**布局（自上而下）**

1. `.sheet-handle`；
2. `.sheet-head`：标题 `Keel address`（`messageLink.addressTitle`）+ 右上角 ghost `Close`；
3. 地址卡片：完整地址，**不截断**，等宽字体、`overflow-wrap:anywhere`、可换行；显示值使用 `displayAddress(canonical)`（大写 `KL1…` 全 64 字符）；类 `.message-link-value`（允许手工选择与 contextmenu 复制，见 §4.4）；
4. 本人时：提示行 `This is your address.`（`messageLink.ownAddressNote`）；
5. 操作区（纵向全宽，间距 8px）：
   - 非本人：主按钮 `Send message`（`messageLink.sendMessage`）；次按钮 `Copy address`（`profile.copyAddress`）；ghost `Cancel`（`report.cancel`）；
   - 本人：主按钮 `Copy address`；ghost `Cancel`；**不渲染 `Send message`**。

**`Send message` 行为**

| 条件 | 行为 |
|---|---|
| `canonical === 当前会话 peer` | 仅关闭面板；不导航、不新建页面；焦点回到行内地址按钮 |
| 已有本地会话（`core.conversationList()`；真实内核只返回可见会话，已过滤 `local_blocks` / `hidden_at` / 入站 pending；含 folded/出站/history；不联网）或本地拉黑命中（`core.blockList({localOnly:true})`，不联网） | 关闭面板；经 `AppTabs.openConversationByAddress` / `openChat` 在 Chats 栈打开该 peer 既有会话（本地拉黑命中同样打开既有会话）；不调用 `directoryLookup`；既有返回栈语义不变；本地拉黑由 ChatScreen 既有 `blockedNotice` 处理，面板不显示 blocked 文案 |
| 未知地址（本地 `conversationList()` 未见，含 `hidden_at` 本地隐藏会话与入站 pending；或读取失败） | 关闭面板；经 AppTabs/backRouter 打开 **New chat 预填地址**（见 §5）；不调用 `directoryLookup`、不自动 Continue、不自动加联系人、不自动发送；`hidden_at` 与入站 pending 列为已知遗留/后续项（见 §4.1.2） |
| 本人地址 | `Send message` 不存在 |
| 拉黑 | 面板不自行判断或显示 blocked 文案；`blockList({localOnly:true})` 本地拉黑命中按“已有本地会话”路径打开既有会话，由 ChatScreen 既有 `blockedNotice` 处理；New chat Step 2 命中时沿用 `newChat.blockedOwn` / `newChat.blocked`（见 §4.1.2） |

**4.1.2 拉黑沿用规则与已知遗留**

- 数据源（2026-12-25 Rhea P2-1 裁定）：本地只读数据源为 `core.conversationList()`（真实内核只返回可见会话，已过滤 `local_blocks` / `hidden_at` / 入站 pending；含 folded/出站/history）+ `core.blockList({localOnly:true})`（本地拉黑，不联网）；命中本地拉黑则经 `openChat` 打开既有会话，由 ChatScreen 既有 `blockedNotice` 处理，面板不显示 blocked 文案。
- 入站 pending 仅存于联网命令 `requestList()`（本轮不调用）；`hidden_at` 本地隐藏会话无本地只读列表接口（无内核/契约变更）；二者按未知地址走 New chat 预填，列为已知遗留/后续项。
- 本地无会话、进入 New chat 后：Step 2 发送请求时若本人拉黑，显示既有 `newChat.blockedOwn`；若对方拉黑，服务端返回 `BLOCKED` 后显示既有 `newChat.blocked`。面板本身不预判、不提前泄露对方拉黑状态。
- 面板不提供 Unblock / Report 动作；不修改拉黑关系。

**`Copy address` 行为**

- 复制**规范小写 canonical**（`copyAddressText(canonical)`，与既有地址复制口径一致），不是当前显示的大写形态，也不是原始 token 的大小写。
- 成功：关闭面板，显示既有 Toast `Address copied.` /「地址已复制。」（`role="status"`），焦点回触发按钮。
- 失败：保持面板打开，就地 `role="alert"` 显示 `profile.copyFailed`（「无法复制地址。」/ `Couldn’t copy the address.`）；按钮下次可重试；面板内地址可手工选择复制（§4.4）。

**本人判定**

- 候选 `canonical`（小写）与已解锁会话的本人地址（canonical 小写）精确相等 → 本人面板。
- 本人地址读取失败或为空时按**无法确认本人** fail-closed 处理：不显示 `Send message`、不显示 `ownAddressNote`，仅保留 `Copy address` + `Cancel`，避免向自己发起请求；不改动候选有效性判断。

### 4.2 链接确认面板

**布局（自上而下）**

1. `.sheet-handle`；
2. `.sheet-head`：标题 `Open link?`（`messageLink.linkTitle`）+ 右上角 ghost `Close`；
3. `.dock-group-card` 两行信息（或等价的堆叠卡片；标签左/上，值等宽可换行）：
   - `Host`（`messageLink.hostLabel`）：完整 `url.host`（含非默认端口；IDN 显示解析后的 punycode）；**不截断**；
   - `URL`（`messageLink.urlLabel`）：完整 `url.href`；**不截断**，等宽、`overflow-wrap:anywhere`、可选中（`.message-link-value`）；
4. 操作区（纵向全宽）：
   - 主按钮 `Open`（`messageLink.open`）；
   - 次按钮 `Copy link`（`messageLink.copyLink`）；
   - ghost `Cancel`（`report.cancel`）；
5. 就地错误区（如有）：`role="alert"`，固定位于操作区上方，不挤动主按钮顺序；不包含 URL 原文。

**`Open` 行为**

- 唯一打开路径：`core.openExternal.call(core, url.href)`（现有命令，allowlist 不变）；**禁止** `<a href>`、`window.open`、`location.assign`、`iframe`、WebView 直接导航或 `window.webkit` 直调。
- 调用期间置按钮 `aria-busy="true"` 并暂时禁用重复点击；成功后关闭面板（无 App 内 Toast），系统浏览器/外部应用接管；焦点不强制回原页（页面切换由系统处理）。
- 失败/异常/命令缺失：保持面板打开，在面板内显示 `messageLink.openFailed`（`Couldn’t open this link. Copy it instead.` /「无法打开此链接，请复制后使用。」），`Copy link` 仍可用；不回退到 WebView 导航，不自动写剪贴板。
- 不把 URL 写入日志、埋点、错误上报或报错文案。

**`Copy link` 行为**

- 复制解析后的完整 `url.href`（含 punycode host；与面板 URL 显示值一致）；用既有剪贴板工具（`copyAddressText` 或等价 `writeText` + legacy fallback）。
- 成功：关闭面板，显示新 Toast `Link copied.` /「链接已复制。」（`role="status"`）；焦点回触发按钮。
- 失败：保持面板打开，就地 `role="alert"` 显示 `messageLink.copyLinkFailed`（`Couldn’t copy this link.` /「无法复制此链接。」）；面板 URL 可手工选择复制（§4.4）。
- 不记录 URL。

### 4.3 面板状态矩阵

| 场景 | 面板 | 结果 |
|---|---|---|
| 点有效地址（非本人、非当前会话、无本地会话） | 地址 | Send message → New chat 预填（Step 1） |
| 点有效地址（当前会话 peer） | 地址 | Send message → 仅关闭面板 |
| 点有效地址（本地已有会话） | 地址 | Send message → 打开已有会话 |
| 点本人地址 | 地址 | 仅 Copy address + own 提示；无 Send message |
| 点地址后取消/关闭/Esc/返回 | 地址 | 关闭，无副作用，焦点回行内按钮 |
| 点有效链接 | 链接 | Open → `openExternal(href)`；Copy link → `href` |
| `openExternal` 缺失/拒绝/抛错 | 链接 | 面板保持，`openFailed`，Copy link 可用 |
| Copy 失败 | 地址/链接 | 面板保持，对应 `copyFailed`；值区域可手工选中 |
| 点普通文字/未通过预筛或内核校验的候选 | — | 无面板；长按仍 Copy |
| 长按行内 token | — | 打开 CH-05（仅 Copy 整条消息），不打开确认面板 |
| 锁屏/退后台 | — | 面板随会话卸载关闭（不保留敏感状态/URL） |

### 4.4 焦点、返回、关闭与无障碍

- 两个面板：`role="dialog"`、`aria-modal="true"`、`aria-labelledby` 指向标题 id；沿用 `useDialogFocus` 的 Tab 陷阱、Esc 关闭与初始焦点；初始焦点固定在底部 `Cancel`（安全默认，避免误触 Send/Open）；关闭后焦点返回触发的行内按钮（若已导航到 Chat/New chat 则由目标页面接管）。
- 关闭入口：`Cancel`、右上角 `Close`、Esc、系统返回（Android back / 边缘返回）；**遮罩点击不关闭**（与现有 sheet 一致，避免误触）。关闭清空就地错误与 busy 状态。
- 调用 `openExternal` / 复制时允许关闭；关闭后忽略晚到的 Promise 结果，不再弹 Toast/错误。
- 值区域 `.message-link-value`（地址、Host、URL）：加入可选中文字白名单（与 `.settings-address-value`、`.qr-address`、`.settings-url` 同类，`user-select:text` 且 `contextmenu` 白名单放行）；其余面板文字仍遵守全局不可选基线。消息气泡本身保持不可选。
- 面板按钮满足既有触控高度（iOS ≥44pt / Android ≥48dp）；行内按钮以命中扩张 + 确认面板兜底，行内文字可折行，不保证严格 44×44；长文本按 130% 文案膨胀换行不截断；无障碍朗读：行内按钮读原文，面板标题与字段/按钮可读，错误 `role="alert"`，Toast `role="status"`；不只靠颜色传达可点击。

## 5. 路由与 New chat 预填

- `backRouter`：`TabPage` `new` 变体含 `prefillAddress?: string` 与一次性 `prefillToken?: number`；`openNewChatPage(state)` 无参行为不变，`openNewChatPage(state, string)` 与 `openNewChatPage(state, { prefillAddress })` 生成新 page 并替换已有 new 页草稿（新 token）；已是 new 页且无 prefill 时保持原 draft；`consumeNewChatPrefill(state)` 清除 token、保留 `prefillAddress`。
- `AppTabs`：`openNewChatWithAddress(prefillAddress)` 调 `openNewChatPage(current, { prefillAddress })`，`consumePrefillToken()` 调 `consumeNewChatPrefill(current)`，并传 `prefillAddress`/`prefillToken`/`onPrefillConsumed` 给 `NewChatScreen`；`NewChatScreen` 仅在 token 存在且值通过 lowercase + `isAddressCandidate` 时以 `displayAddress(value)` 大写写入初始地址，effect 按 `lastPrefillTokenRef` 一次性消费（写 address、清 text/error/busy/resolved、回 Step 1、调 `onPrefillConsumed`）；不自动聚焦/弹键盘、不清 focus、不调用 `goNext`/`directoryLookup`/`messageSend`；非法 prefill 清空按普通 New chat 处理。
- 预填后停在 Step 1；用户可编辑地址或直接点 `Continue`（既有精确 `directoryLookup` 校验）；未成功校验前不进入 Step 2、不显示发送按钮。输入框沿用现有 `address` input 属性（16px、无自动纠错）；预填不自动聚焦弹键盘。
- `Send message` 从 Chat A 触发后若进入 New chat，按既有 `openNewChatPage` 语义重置 Chats 栈：返回键回到 Chats 列表（不回 Chat A）；发送成功后沿用现有 `onOpenConversation` 以 `resetChatsStack: true` 打开新会话，返回回列表。若已有 `new` 页草稿，预填打开视为新一次 New chat，旧草稿不保留。
- “已有会话”判断只使用本地只读数据源 `core.conversationList()`（真实内核只返回可见会话，已过滤 `local_blocks` / `hidden_at` / 入站 pending；含 folded/出站/history）+ `core.blockList({localOnly:true})`（本地拉黑，不联网；命中则经 `openChat` 打开既有会话，由 ChatScreen 既有 `blockedNotice` 处理）；读取失败或不明确时一律按未知地址进入 New chat 预填，不联网预查；入站 pending（仅 `requestList()` 联网命令，本轮不调用）与 `hidden_at` 本地隐藏会话（无本地只读列表接口，无内核/契约变更）按未知地址走 New chat 预填，列为已知遗留/后续项。
- 若 `prefillAddress` 不是合法 canonical（理论上不会出现，防御性处理）：不写入、按普通 New chat 打开，不回显/不导航。

## 6. 视觉规范与 token

- 复用 `packages/ui/src/styles.css` 语义 token，不新增硬编码颜色：`--accent-ink`（行内链接/下划线）、`--accent-dim`（按压态）、`--focus-ring`、`--surface`/`--surface-2`、`--line`/`--line-strong`、`--sheet-bg`、`--text`/`--text-muted`/`--text-body`、`--danger-ink`/`--danger-bg`/`--danger-border`、`--on-accent`/`--accent`。
- 面板复用 `.sheet.sheet-dock`、`.sheet-handle`、`.sheet-head`、`.dock-group-card`、`.dock-row`（或同类堆叠行）、`.dock-note`、`.report-error` 的现有尺寸/圆角/间距；新样式建议独立类 `.message-link`（行内按钮）、`.message-link-value`（等宽可换行值）、`.message-link-error`（就地错误）避免与 ReportSheet 耦合。
- 390×844 基准：面板左右 16px 内边距，值卡片 `overflow-wrap:anywhere`，长地址/URL 不撑破；底部安全区按 `--keel-safe-bottom`（D29 单轨）让位；桌面端沿用现有 sheet 呈现。
- 深色/浅色主题与 130% 文案膨胀均通过；面板标题/按钮单行，错误文案可换行；行内 token 的焦点环不被气泡裁切。

## 7. 实现约定（共享 UI 单写）

> 仅共享 UI；不触碰 `crates/*`、`packages/contracts/*`、`client/*`、`server/*`，不新增 IPC/契约/壳命令。

| 文件/模块 | 职责 |
|---|---|
| `packages/ui/src/messageLinks.ts`（新） | 纯逻辑：tokenizer（URL 优先 + 地址预筛 + 边界/标点规则）、`new URL()` 校验/规范化（host/href）、`addressValidate` 包装与内存缓存（去重、fail-closed）、`displayAddress` 复用；不依赖 React/DOM，可单测 |
| `packages/ui/src/MessageText.tsx`（新或等价组件） | 接收原文 + `core.addressValidate`（或已缓存校验器）+ `onOpenToken`、`pressSuppressed` 等；渲染 `text` / 行内 `<button role="link">`；异步校验完成后原位提升；卸载/关闭忽略晚到结果 |
| `packages/ui/src/ChatScreen.tsx` | 所有正文与 caption 改用 `<MessageText>`；新增地址/链接确认面板（复用 `useDialogFocus`/系统返回/Toast）；`Send message` 路由回调（当前会话/已有会话/New chat 预填/本人/拉黑沿用） |
| `packages/ui/src/NewChatScreen.tsx` | 消费一次性预填地址（写字段、回 Step 1、清状态、不自动 Continue/lookup/send） |
| `packages/ui/src/AppTabs.tsx`、`backRouter.ts` | `new` 页面预填状态与 token 传递/消费；`Send message` 的已有会话/当前会话/New chat 路由接线；不改变既有 `openNewChat` 默认行为 |
| `packages/ui/src/i18n.ts` | 新增 `messageLink` 组（§文案表）；复用既有 `report.cancel`、`profile.copyAddress`/`addressCopied`/`copyFailed`、`close` |
| `packages/ui/src/styles.css` | `.message-link` / `.message-link-value` / `.message-link-error` 与面板样式；命中扩张；无硬编码颜色 |
| `packages/ui/src/settingsAddress.ts` 或既有白名单 | `.message-link-value` 加入可选中/contextmenu 白名单（若实现保留集中白名单 `isSelectableText`） |
| `packages/ui/test/*` | 新增/扩展单测（见 §8）；不改动未提交的其他会话 WIP |

实现注意：`pressSuppressed` 必须在行内点击处理里生效；不得使用 `dangerouslySetInnerHTML`、`<a href>`、`window.open`、`location` 或直接导航；不得记录/上报地址、URL 或消息内容；`addressValidate` / `openExternal` 缺失时分别 fail-closed 为普通文本 / 保留 Copy 兜底。

## 8. 测试与验收（定向）

**纯逻辑单测（`messageLinks`）**

- 地址预筛：64 位 `kl1` 有效候选；63/65 位、截断/省略号/短地址、`klt`、旧 `keel1`、混合大小写（交内核）、URL 中间/query、`keel://`、`user@`、`foo.` 前后缀、中文标点与括号相邻；**地址结束边界**：紧跟 `[A-Za-z0-9_./:@?&=+~%\\-]`（含另一个 `.`）拒绝（`A./path`、`A._`、`A..`、`A.@` 整段纯文本），单个 `.` 后为文本结束/空白/普通句末标点允许（`A.` 文末、`A. Ok`、`A.,`、`A.。` 候选 + 标点留文本）；多 token 无损 flatten（含 emoji、换行、标点）。
- 地址校验：`valid:true + canonical` → 按钮；`valid:false`/`canonical:null`/异常/缺失命令/畸形响应 → 普通文本；校验期间普通文本；重复候选命中缓存不重复调用；在途去重；卸载/取消后忽略晚到结果；缓存不持久化。
- URL：`http`/`https`、端口、路径/query/fragment、IDN → punycode、尾部标点（ASCII/中文/配对括号）、裸域名/`www.`/`ftp`/`mailto`/`javascript`/`keel://`、无 host/userinfo/空白/控制字符/反斜杠、畸形 URL → 普通文本；`href`/`host` 规范化断言；**候选切分**：空白/控制字符/结束、`<` `>` 反引号与 CJK/全角标点/全角引号中止；ASCII `'`/`"` 不作中间终止、仅尾部剔除、内部保留并归一化（`https://example.com/search?q=don't` 完整识别）；`https://example.com/a，b` 在 `，` 处结束并保留 `，b` 文本。
- 重叠/优先级：URL 内地址不二次识别；消息中地址 + URL 并行；token 间标点保留。

**组件/交互单测（共享 UI）**

- 行内渲染：unverified 候选为文本、verified 为 `<button role="link">`；长按仍触发消息 Copy 菜单且不打开面板；`pressSuppressed` 抑制点击；Enter/Space 打开面板；caption 与文字气泡均生效，普通请求卡/通知/媒体查看器不接入。
- 地址面板状态：非本人 / 本人（无 Send、own note）/ 本人不可用（仅 Copy）/ 当前会话关闭 / 既有会话打开（`conversationList()` 真实内核语义：仅可见会话，含 folded/出站/history；不再 mock `conversationList` 返回 blocked 行）/ `blockList({localOnly:true})` 命中经 `openChat` 打开既有会话并由 ChatScreen 既有 `blockedNotice` 承接 / 未知地址（含入站 pending 与 `hidden_at`）New chat 预填 / 错误文案 / Copy 成功 Toast 与失败告警 / 取消返回焦点。
- 链接面板状态：Host 与完整 URL 显示（含 punycode）；Open 只调用注入的 `openExternal`（断言入参 `href`、无 `window.open` / 导航）；失败显示 `openFailed` 且 Copy 仍可用；Copy 成功 Toast / 失败告警；不记录日志。
- 路由：`openNewChatPage` 预填 token 写入一次、不 auto lookup/send、Step 1；返回回 Chats 列表；已有会话/当前会话/折叠/本地拉黑命中；`hidden_at` 与入站 pending 走未知地址预填（已知遗留/后续项）；无重复推送页面；加载/错误/无会话 fail-safe。
- 焦点/a11y：两个面板的 dialog role/aria-labelledby、初始焦点 Cancel、Tab 陷阱、Esc/系统返回、关闭后焦点回触发按钮、取消/遮罩规则；`.message-link-value` 可选中白名单。
- 主题/尺寸：暗/浅主题、390px 宽、长地址/URL、中文/英文 130% 文案。

**真机/浏览器验收（设计通过后，按主 PM 节奏）**

- iOS 模拟器、Android 真机检查行内命中扩张与长按 450ms 不互斥、滚动手势不和面板冲突、键盘/Tab 焦点、系统返回、外部浏览器打开与失败兜底；无真实链接/地址外泄到日志。设备清单由主 PM 另行下发，本稿不启动设备验收。

## 9. 实施顺序与评审

- **实现状态**：共享 UI 已落盘（单一共享 UI 写者，仅 `packages/ui`）：新增 `messageLinks.ts`、`MessageText.tsx`、`MessageLinkSheet.tsx`；改动 `ChatScreen` / `OutboxBubble` / `NewChatScreen` / `AppTabs` / `backRouter` / `i18n` / `styles` 与 `KeelApp` 一行白名单；Vera 复评 PASS。**Rhea 首轮共享 UI 评审结论需返修（P2×3 / P3×2，无 P0/P1）已修复：P2-1 路由补 `blockList({localOnly:true})`、P2-2 URL 中间引号保留仅尾部剔除、P2-3 地址点边界收紧；P3-1 本人地址判定 `isUsableOwnAddress` fail-closed、P3-2 缓存竞态修复；Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务）**。修复后全量共享 UI 测试 **1684 / 1684 pass / 0 fail**、`npm run typecheck --workspace @keel/ui` 出口 0、`git diff --check -- packages/ui` 出口 0（返修前 1683 pass 仅作基线）。
- 评审分工（总架构师协调）：共享 UI/时序交 **Rhea**；设计/文案/高保真与文档由 **Vera** 评审（本稿即送审物）。测试定向执行、同一时刻一个编译/测试任务、≤4 核；先不 commit/push/bump/构建，待主 PM 复核收口。
- 站点文案：本批不新增收集/日志/埋点，`site-keel` 三页无变更；如法务/主 PM 要求披露外链打开行为，另立小批，不在本稿改动。

## 10. 待确认与裁定（供评审）

1. 遮罩点击不关闭确认面板（与现有 sheet 一致）；仅 Cancel/Close/Esc/系统返回关闭。
2. 本人地址读取失败时按无法确认本人处理，只保留 Copy（fail-safe）。
3. 行内保留原文大小写，面板规范化显示（大写地址 / punycode URL），Copy 写 canonical 小写地址 / 解析 `href`。
4. New chat 预填沿用既有 Chats 栈重置语义，返回回 Chats 列表；若需返回原会话请评审另行裁定（改动会扩大路由范围）。
5. 行内热区以命中扩张 + 确认面板兜底，44/48dp 严格命中不作为本轮阻塞项，真机校准留后续验收。
6. 面板值区域允许手工选择/contextmenu 复制（`.message-link-value` 加入可选中白名单），消息气泡仍不可选。

## 11. 交付状态

| 产出 | 状态 |
|---|---|
| 本规格 + 文案表 + 高保真 HTML | Vera 复评 PASS（2026-12-25）；Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务） |
| `ui.md` / `prototype.md` 口径同步 | 已同步要点并补地址展示面例外与 Rhea P2-1/P2-2/P2-3 口径（见 §13.5 / 原型注记） |
| 共享 UI 实现 | 已落盘；Rhea 返修（P2×3/P3×2）已修复，Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务）；全量共享 UI 测试 1684 / 1684 pass、typecheck 0、diff-check 0 |
| 定向测试/真机验收 | 全量共享 UI 1684 / 1684 pass（返修前 1683 为基线）；typecheck 出口 0、`git diff --check -- packages/ui` 出口 0；真机验收待评审后按主 PM 节奏 |
