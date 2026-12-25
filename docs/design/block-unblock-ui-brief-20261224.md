# 拉黑 / 解除拉黑高保真与文案修改清单（给 Steven，2026-12-24）

> 状态：设计阶段交付给高保真线；**v4 已吸收 Vera、bob、Rhea 评审与 david/bob/Rhea v3 delta 复核（含 PM B1 收窄），只做设计稿/原型与文案，不改 `packages/ui` 等实现代码**。
> 技术依据：`docs/tech/block-unblock-redesign-20261224.md`（同批送评审；文案与交互以本清单为准，若技术评审调整待确认项再同步修订；v4 仅同步未决清理标记的保护态说明，客户可见文案与画面结构不变）。
> 依据用户 2026-12-24 产品口径：取消全部 24 小时冷却；拉黑期间双向发送均拒绝，被拉黑方明确看到「你已经被拉黑，消息无法送达。」；新建会话在步骤 2 点「发送请求」时才做拉黑检查并就地提示；解除后立即恢复（已接受直接恢复，未接受按首次请求重新发起）；拒绝即拉黑。用户确认接受向被拉黑方暴露被拉黑。

## 1. 交付要求

1. **新建高保真原型**：`docs/design/block-unblock-hifi-20261224.html`
   - 单文件 HTML；对齐 `docs/design/message-status-hifi-20261223.html` 与 `packages/ui/src/styles.css` 的 Keel 语义 token（Navy `#0B1220`、Signal `#5EEAD4`、Ice `#E9F4F2`；含 `[data-theme="dark"|"light"]` 与 `[data-lang="zh"|"en"]` 切换，中英双语）。
   - 移动端 390×844 设备框；覆盖 §2 全部页面与状态；长句在气泡/错误区/提示条内可换行不截断，触控目标 ≥ 44×44，焦点/错误使用 `role` 与可读 `aria-label` 的说明。
   - 不新增品牌风格；沿用现有字体/间距/状态色（失败/危险色仅用于状态，不整屏报警）。
2. **新建高保真说明**：`docs/design/block-unblock-hifi-20261224.md`
   - 列出每个画面/状态对应下面的页面编号、文案 key（拟新增/修改）、中英文定稿、被替换的旧文案（尤其所有 24 小时文案）；记录原型中演示的交互路径（点击/重试/解除/切换语言主题）与未覆盖/待确认项；附两个交付文件的 `sha256`。
3. 不修改其他既有设计稿、不修改任何源代码/契约/文档（本清单与技术设计除外）；工作树有并行改动，只创建/写入上述两个文件。**设计基线同步说明（Vera P1-2）**：`docs/design/ui.md`（195/227/550-551/689/1075 行）与 `docs/design/prototype.md`（209/229/231/243/339/498 行）仍含旧 24h/冷却与旧拉黑文案，**不在本设计评审批修改**，已登记在技术稿 §8，随实现/文档批同步更新并以 `block-unblock-*` 新稿为准；实现不得只改代码/i18n 而遗留这两份基线。
4. 文案语言：`zh-Hans` 与 `en` 两套；英文用弯引号 `’` 与句号；中文全角标点。禁止再出现「24 小时 / 24 hours / 24h / cooldown / 冷却」等字样（原型说明中描述「旧文案删除」的引用除外，需标灰/引用态以免误读为现文案）。

## 2. 高保真页面与状态清单

原型需至少包含以下 8 组画面（可按页面分屏/标签组织；每组至少展示 `zh` 与 `en`，并展示 light/dark 至少一个关键状态的明暗对比）。

### A. CH-02 聊天：被拉黑方发送失败（核心，zh 必显产品原句）

场景：双方原本是已接受会话，对方拉黑了我；我这边会话与历史仍可见，composer 可用（不预判、不锁定）。我发送文字 / 图片 / 语音，或点旧失败消息的「重试」，服务端拒绝。

- 文字消息：发出后先乐观气泡，随后失败态；**气泡内只保留现有短状态「未送达 / Not delivered」+ 重试**，不要把完整 blocked 长句塞进狭窄的状态行。完整句显示在 composer 上方的 inline alert（会话流底部输入区上方，`role="alert"` + assertive）：
  - `chat.blockedSend` zh：`你已经被拉黑，消息无法送达。`
  - en：`You’ve been blocked. This message couldn’t be delivered.`
- 图片 / 语音消息：同样只保留一个失败气泡、短状态与「重试」，完整句进入同一条 inline alert（不再在每个媒体气泡内重复长句，也不只说「图片/语音发送失败」）。
- 重试按钮保留；重试仍被拉黑时刷新/保留同一条 alert。不要禁用 composer 或把会话标成永久「blocked」（对方解除后应立即恢复，无需刷新）。
- 被拉黑方**不显示**「解除拉黑」按钮，也不显示「你已拉黑对方」；不要出现对方是「对方已拉黑你」之外的猜测文案。
- 重载后旧 failed 行（内核 `failureKind='blocked'`）：加载/切换会话时从最新出站 blocked-failed 行派生同一条 alert，气泡仍为短「未送达」；不要退回通用「发送失败，请重试。」，也不要求用户先点一次重试才看到原因。
- alert 清除/重算：重试成功、新消息发送成功、失败行/outbox 被删除或丢弃、会话被删除、本机解除对该 peer 的 block 后清除；用户开始新的发送/重试动作时先清旧 transient，再按最新结果派生。旧 blocked 行的短状态可保留，但不能在新消息已成功后继续挂旧 alert。
- 最新动作错误优先：若随后发生附件/语音/媒体选择等非 blocked 错误，只显示该最新错误，暂停持久化派生的 blocked alert；同一时刻只保留一个 assertive 发送错误区，新错误消失后再按最新出站行/outbox 重算（Rhea 建议 2）。
- 说明：对方解除后，同一气泡点「重试」立即变已发送/已送达，alert 消失（原型可做交互演示）。

### B. CH-02 聊天：拉黑方阻塞提示与解锁入口

场景一（当前设备拉黑后）：会话从列表隐藏；若仍停留在会话页或他端进入，composer 锁定并显示提示。**Rhea I3 定案**：沿用现有内核可读性，effective blocked 时 `message_list` 只返回本人出站消息，对方入站历史、未读与摘要预览暂不可读；页面不得再展示对方的入站气泡。解除后基础 accepted 恢复，完整双向历史重新可见：

- `chat.blockedNotice` 修改为：
  - zh：`你已拉黑对方。解除拉黑后可立即恢复发送。`
  - en：`You blocked this person. Unblock to send messages again immediately.`
- `chat.blockedPlaceholder` 修改为：
  - zh：`已拉黑 · 无法发送`
  - en：`Blocked · Sending unavailable`
- 提供清晰「解除拉黑」入口（沿用现有聊天菜单/提示区入口位置），点击后服务端成功即立即回到正常 accepted 会话（完整双向历史恢复、composer 解锁、可发送），**不出现 24h/小时倒计时 Toast**；解除成功 Toast 见 D 组统一文案。正常无未决标记时一次解除即时生效；极少数旧版升级/未决清理标记（`block_cleanup_pending`）时失败关闭：先做完整关系同步，失败/取消/限流/前后快照不一致则保留保护性拉黑态与提示、保护项仍留在已拉黑列表供重试、不发「已解除」Toast；仅同步确认服务端无 accepted（none/rejected）且拉黑仍稳定生效时清理旧 pending；服务端无拉黑且为 accepted/requested 保留内容、清标记；解除后新请求（requested）保留不误删；active block 仍在且同步为 accepted 时只清标记、保留拉黑保护态；不新增画面文案。
- 场景二（拉黑方过期页面/他端尝试发送命中 blocked）：显示专用失败句（按本地已拉黑事实）：
  - `chat.blockedSendOwn` zh：`消息无法送达。你已拉黑对方，解除拉黑后可重新发送。`
  - en：`Not delivered. You blocked this person. Unblock them to send again.`
  - 保留失败气泡与重试；完整句同样进入 composer 上方 alert，并提供解除入口。`ownBlocked` 必须能从离线可读的 `block_list({localOnly:true})`/本地 `local_blocks` 得到；离线、锁后重开、他端刚拉黑尚未同步时，无本地事实或读取失败回退到 §A 的通用被拉黑句（不得误称「你已拉黑对方」，也不得因此阻止发送；服务端仍返回权威 BLOCKED）。
- 场景三（旧 `rejected` 中性未送达会话，解除后需能重新发起）：不锁 composer；顶部提示改为可重试语义：
  - `chat.notDeliveredNotice` zh：`消息未送达，可重新发送。`
  - en：`Not delivered. You can send it again.`
  - composer 可用；点击发送仍被拉黑时，按 §A 显示「你已经被拉黑，消息无法送达。」；解除后发送成功进入待接受。

### C. CH-03 新建聊天：步骤 2 被拉黑错误态

- **步骤 1（找到地址）保持不变**：输入地址 →「继续」只做地址校验；不存在/无效/网络错误沿用现有 `newChat.notFound` / `invalidAddress` / `networkError` / `checkFailed`；不出现任何拉黑提示。原型需展示步骤 1 原样以证明未提前提示。
- **步骤 2（发送消息）**：输入首条消息 → 点「发送请求」。被拉黑时，留在步骤 2，保留已输入地址与文本，发送按钮恢复可用；在原 `newChat.failed` 的位置（消息输入区下方/发送按钮上方的行内错误）显示专属错误：
  - `newChat.blocked` zh：**`你已经被拉黑，无法发送建立会话的请求。`**
  - en：`You’ve been blocked. You can’t send a request to start a conversation.`
- 若本地已知自己拉黑该地址（从设置/他会话拉黑过，又通过新建聊天尝试）：
  - `newChat.blockedOwn` zh：`消息无法送达：你已拉黑对方，无法发送建立会话的请求。解除拉黑后可重新发送。`
  - en：`Not delivered. You blocked this person, so you can’t send a request. Unblock them to send again.`
- `newChat.blockedOwn` 的方向判定同样使用 `block_list({localOnly:true})`/本地拉黑事实；新建会话页不得只依赖联网 block 列表。无本地事实或读取失败时用 `newChat.blocked`，并保留发送尝试由服务端判定。
- 不跳转、不打开会话、不出现通用「发送失败，请重试。」；`Err(BLOCKED)` 必须优先于现有 `messageList` persisted 行探测，不能因本地同 clientId 的 failed 行误开会话。只有非 blocked 的 failed/expired 业务响应保留旧 persisted 逻辑。原型可演示：失败后再次点「发送请求」仍显示同句；解除后（可做状态切换）再点发送成功进入待接受会话。
- **失败后返回会话列表（Rhea I2 方案 A）**：该出站 failed 行仍按现有「有出站消息的 peer」规则出现在列表，定位为**可重试的未送达请求会话**，不是 accepted 正常会话，不显示「待接受/请求已发送」；行内用现有短状态「未送达 / Not delivered」（`chat.failed`），不新增长句。从列表重进复用同一失败行重试，仍 blocked 显示 A 组 alert（自己同时拉黑时按 ownBlocked 用 own 句），解除后再重试成功进入 pending；用户可像普通会话一样本地删除。高保真须补该列表行/重进态或明确为 spec 说明，不得把「不跳转」误解为列表也不可见。
- 其他错误（未注册、非法输入、网络、会员、限流、首条过长）保持现有反馈，不套用被拉黑文案。

### D. SET 已拉黑账号（Settings → Blocked accounts）：解除文案与 Toast

- `blocked.note` 改为**列表底部单次展示**（现 `BlockedAccounts.tsx:321` 每张卡片内渲染的 `tiny` 说明移除，避免长句逐卡重复；**已锁定要求**，非可选）：
  - zh：`解除拉黑后立即生效：已接受的会话直接恢复通信；未接受的陌生人可以立即重新发送请求。`
  - en：`Unblocking takes effect immediately: accepted conversations resume, and people who weren’t accepted can send a request again right away.`
- **空态/加载态显示规则（已锁定）**：`ready`（有列表）与 `empty`（空列表）都显示底部单次 `blocked.note`；`loading` 与加载失败 `error` 状态不显示该说明。原型 D1 空态保留 note-card；D2 解除失败时手机画面只展示产品 UI，规范说明移出手机框。
- 点击「解除拉黑」后的成功 Toast（此处与 A/B 聊天内解除共用）：
  - `blocked.unblocked` zh：`已解除拉黑，立即生效。`
  - en：`Unblocked. Effective immediately.`
- **删除** `blocked.unblockedHours` 及一切按小时/分钟显示冷却的 Toast 形态（旧「对方可在 24 小时后重新发送请求」不得出现）。
- 空列表、加载中、加载失败、解除失败文案保持不变（`actionFailed` 仍为失败重试，不出现冷却）。
- 行内操作保持「解除拉黑 / Unblock」（进行中「正在解除… / Unblocking…」）；按钮 `aria-label` 含动作、昵称与短地址（无昵称时至少含短地址；如「解除拉黑，周屿 KL1QYP…A91C」/「正在解除，周屿 KL1QYP…A91C」），静态与动态状态一致；触控 ≥ 44×44。未决保护项在完整同步确认前仍显示在已拉黑列表，可重试解除，不误显示成功 Toast。

### E. Requests 消息请求：拒绝并拉黑确认

- 确认弹窗标题保持：`拒绝并拉黑？` / `Reject and block?`
- `requests.rejectBody` 替换为：
  - zh：`对方将无法再给你发消息。拒绝后会立即拉黑；你之后可以在设置中解除拉黑，解除后对方可以立即重新发送请求。`
  - en：`They won’t be able to message you. Rejecting blocks them immediately. You can unblock them later in Settings; after unblocking, they can send a request again right away.`
- 确认按钮 `拒绝并拉黑` / `Reject and block` 不变；取消 `取消` / `Cancel`；成功 Toast `已拒绝并拉黑` / `Rejected and blocked` 不变。
- 请求卡片上的「拉黑」入口（不先拒绝）沿用同一拉黑确认；确认后不出现 24h 说明。
- **弹窗焦点与无障碍契约（沿用 `docs/design/ui.md` 与共享 UI `useDialogFocus`，必做）**：初始焦点在 `Cancel`；Escape / 系统返回关闭并回焦触发按钮；打开期间 Tab trap；提交中确认按钮禁用且焦点留在 `Cancel`；失败在弹窗内就地 `role="alert"` 显示错误、不关闭弹窗；成功后按现逻辑移除卡片/关闭。高保真 E1 须演示初始焦点 Cancel、Esc 关闭回焦与基本 Tab trap；原型无法模拟的系统返回等明确标注「原型简化，实现必须复用 `useDialogFocus`」。

### F. 拉黑确认弹窗与 Toast（聊天/请求/举报页共用）

- 标题 `拉黑此人？` / `Block this person?` 不变。
- 说明四条保持原意并补上即时恢复口径：
  - `blocked.blockConfirmHide`：`会话将从你的列表中隐藏。` / `The chat is hidden from your list.`（不变）
  - `blocked.blockConfirmPush`：`不再接收对方的消息通知。` / `You won’t get notifications from them.`（不变）
  - `blocked.blockConfirmSend`：`拉黑期间，双方的消息都无法送达。` / `While blocked, neither of you can send messages to the other.`（由「对方无法再给你发消息」增强为双向，符合新口径）
  - `blocked.blockConfirmUndo`：`之后可在设置中解除拉黑；解除立即生效。` / `You can unblock later in Settings. Unblocking takes effect immediately.`
- 成功 Toast `blocked.blockedToast` **锁定**为：`已拉黑。双方的消息都无法送达。` / `Blocked. Neither of you can message the other.`（替换旧单向句，不再保留旧备选或「推荐」标注）。
- 举报页附带的「同时拉黑」沿用相同确认/Toast，不新增 24h 文案。
- **弹窗焦点与无障碍契约（必做）**：与 §E 相同——复用 `useDialogFocus`，初始焦点 `Cancel`，Escape/系统返回关闭并回焦触发按钮，Tab trap；提交中确认按钮禁用、焦点留 `Cancel`；失败弹窗内就地 `role="alert"`；视觉顺序保持 primary Block 在前、secondary Cancel 在后，但**默认焦点在 Cancel**，不得默认聚焦危险操作。高保真 F1 须在 caption/说明标注默认焦点 Cancel。

### G. 法律与社区条款：移除 24 小时冷却（共 4 处）

`packages/ui/src/i18n.ts` 现存 **4 处**旧段落，必须全部替换（Vera P1-1 修正：此前仅列 3 处会漏 Onboarding 中文）：

| 位置 | key | 行号（2026-12-25 阶段 3 落盘后实测） | 语言/页面 |
| --- | --- | --- | --- |
| 1 | `onboarding.docs.community.blocks[0]` | 1173 | en · Onboarding 社区准则 |
| 2 | `settings.docs.communityReporting.blocks[0]` | 1794 | en · Settings 社区准则与举报 |
| 3 | `onboarding.docs.community.blocks[0]` | 2229 | zh-Hans · Onboarding 社区准则 |
| 4 | `settings.docs.communityReporting.blocks[0]` | 2824 | zh-Hans · Settings 社区准则与举报 |

四处旧句均为「…Blocking hides the conversation and stops push; after unblocking, a new request is possible after 24 hours.」/「…拉黑后会话隐藏并停止推送；解除拉黑后需等待 24 小时，对方才能再次发起请求。」；统一改为：

- en：`No spam, harassment, CSAM or illegal content. End-to-end encryption limits server-side review; address-level reports and blocking are the primary tools. To report, open a chat and choose Report in the conversation menu, or use Report on a message request, then choose a category. Reports act on the sender's address and record only the category, not message content. Keel may automatically mute or permanently ban a reported address at the relay. Blocking hides the conversation from your list and stops notifications. While blocked, messages in either direction can’t be delivered. Unblocking takes effect immediately: accepted conversations resume, and people who weren’t accepted can send a new request right away.`
- zh-Hans：`禁止垃圾信息、骚扰、CSAM 或非法内容。端到端加密限制了服务端审核；地址级举报与拉黑是主要工具。举报时打开会话，在会话菜单中选择「举报」；消息请求卡片也提供「举报」。选择分类即提交。举报作用于发送方地址，仅记录分类信息（不含消息内容）。Keel 可能根据举报在中继侧自动禁言或永久封禁被举报地址。拉黑后会从你的会话列表中隐藏并停止通知；拉黑期间双方的消息都无法送达。解除拉黑后立即生效：已接受的会话直接恢复通信；未被接受的对方可以立即重新发送请求。`

原型需展示条款/社区准则页内该段的新排版（保持既有 Legal 文档块结构，不改变其他条款；法律措辞最终由 david/Vera 评审确认）。检查页面其他位置无残留 24 小时/冷却表述，并核对 4 处全部覆盖（en×2 + zh×2）；旧的「长按消息」「自愿附带明文」「限制或封禁」口径已移除。完整新段落见 `docs/design/report-simplification-copy-20261225.md` §2。

### H. 文案总表（i18n key 映射，实现时由 union 落 `packages/ui/src/i18n.ts`）

| key | 旧值（删除/替换） | 新 zh-Hans | 新 en |
| --- | --- | --- | --- |
| `chat.blockedSend`（新增，必需） | — | 你已经被拉黑，消息无法送达。 | You’ve been blocked. This message couldn’t be delivered. |
| `chat.blockedSendOwn`（新增，必需；仅 key 名可由 union 调整） | — | 消息无法送达。你已拉黑对方，解除拉黑后可重新发送。 | Not delivered. You blocked this person. Unblock them to send again. |
| `chat.blockedNotice`（改） | 此会话无法发送消息。/ You can’t send messages in this conversation. | 你已拉黑对方。解除拉黑后可立即恢复发送。 | You blocked this person. Unblock to send messages again immediately. |
| `chat.blockedPlaceholder`（改） | 无法发送 / Sending unavailable | 已拉黑 · 无法发送 | Blocked · Sending unavailable |
| `chat.notDeliveredNotice`（改，已锁定） | 消息未送达 / Not delivered | 消息未送达，可重新发送。 | Not delivered. You can send it again. |
| `newChat.blocked`（新增，必需） | — | 你已经被拉黑，无法发送建立会话的请求。 | You’ve been blocked. You can’t send a request to start a conversation. |
| `newChat.blockedOwn`（新增，必需；仅 key 名可由 union 调整） | — | 消息无法送达：你已拉黑对方，无法发送建立会话的请求。解除拉黑后可重新发送。 | Not delivered. You blocked this person, so you can’t send a request. Unblock them to send again. |
| `blocked.note`（改） | 解除后需等待 24 小时，对方才能重新发送请求。/ After unblocking, a new request is possible after 24 hours. | 解除拉黑后立即生效：已接受的会话直接恢复通信；未接受的陌生人可以立即重新发送请求。 | Unblocking takes effect immediately: accepted conversations resume, and people who weren’t accepted can send a request again right away. |
| `blocked.unblocked`（改） | 已解除拉黑。对方可在 24 小时后重新发送请求。/ Unblocked. They can send a new request after 24 hours. | 已解除拉黑，立即生效。 | Unblocked. Effective immediately. |
| `blocked.unblockedHours` | 动态小时冷却函数 | **删除**（不再有冷却） | **删除** |
| `blocked.blockConfirmSend`（改） | 对方无法再给你发消息。/ They can’t send you messages. | 拉黑期间，双方的消息都无法送达。 | While blocked, neither of you can send messages to the other. |
| `blocked.blockConfirmUndo`（改） | 之后可以在设置中解除拉黑。/ You can unblock later in Settings. | 之后可在设置中解除拉黑；解除立即生效。 | You can unblock later in Settings. Unblocking takes effect immediately. |
| `blocked.blockedToast`（改，已锁定） | 已拉黑。对方无法再联系你。/ Blocked. They can’t message you. | 已拉黑。双方的消息都无法送达。 | Blocked. Neither of you can message the other. |
| `requests.rejectBody`（改） | 对方将无法再给你发消息。你可以在设置中解除拉黑；24 小时后对方可以再次发送请求。/ They won’t be able to message you. You can unblock in Settings; a new request is possible after 24 hours. | 对方将无法再给你发消息。拒绝后会立即拉黑；你之后可以在设置中解除拉黑，解除后对方可以立即重新发送请求。 | They won’t be able to message you. Rejecting blocks them immediately. You can unblock them later in Settings; after unblocking, they can send a request again right away. |
| 法律/社区条款段落（改，**4 处**） | en×2（1173 Onboarding、1794 Settings）+ zh×2（2229 Onboarding、2824 Settings）旧句见 §G | 见 §G 中文句（两处均替换） | 见 §G 英文句（两处均替换） |

说明：blocked 气泡短状态复用现有 `chat.failed`（en `Not delivered` / zh `未送达`）；`chat.sendFailed`、`newChat.failed`、`mediaSendFailed`、`voiceSendFailed` 只保留给非拉黑失败，不用于 BLOCKED 的完整原因。`blocked.unblockedHours` 类型定义与调用一起删除。新增 key 的确切命名可由 union 实现时确定，但中英文文案按本表定稿，其中 `chat.blockedSendOwn` / `newChat.blockedOwn` **为必需**：凡本地事实确认 ownBlocked=true（`block_list({localOnly:true})`/`local_blocks`）必须使用专属句，不得用通用句替代；仅本地无事实或读取失败、无法确认方向时按 §A/§C 回退通用被拉黑句。`blocked.note` 列表底部单次显示且 ready/empty 均显示。

## 3. 视觉与交互注意

- **失败提示位置（已统一）**：气泡/outbox 状态区只显示短「未送达 / Not delivered」与重试，沿用现有危险色图标/状态文字；完整 blocked 句放在 composer 上方的页内 inline alert，不塞进窄状态行，也不仅用一闪而过的 Toast。NewChat 错误在步骤 2 表单内、靠近发送按钮的原错误位置。
- **可访问性**：错误/提示使用 `role="alert"` 或 `role="status"` 对应现有模式；发送失败句（A1–A3、B2、B3 等）必须 `role="alert"` + assertive 语义（A3 持久化失败行不得用 `aria-live="polite"`）；Toast 用 `role="status"` + `aria-live="polite"`；按钮有明确中英文 `aria-label`（D1/D2 行内解除/正在解除含昵称与短地址，无昵称至少短地址）；输入错误同时 `aria-invalid` 与 `aria-describedby` 关联错误文本（C2 的 `#cInput` 必须 `aria-describedby="cError"`，C3 同理）；弹窗焦点契约见 §E/§F；文字对比度满足 4.5:1；错误句不截断。
- **BLOCKED 链路（UI 侧必做）**：outbox/持久化失败气泡遇 `errorCode==='BLOCKED'` 或 `failureKind==='blocked'` 只显示短「未送达」，完整句由 `blockedSendNotice({messages,outboxItems,transientError,ownBlocked})` 派生到 alert，不得降级成 `SEND_FAILED`/通用发送失败；最新非 blocked 动作错误优先，同一时刻只有一个 assertive 错误区。`failureKind` 是内核随本地消息返回的可选字段（`network|terminal|blocked`），重试/新行清零。`retry`/`retryPersisted` 需返回 `RetryResult={ok,errorCode,waiting}` 而非 bool；`VAULT_LOCKED` 是 `waiting` + soft-lock，不显示失败，BLOCKED 必须把 errorCode 传到 ChatScreen。图片/语音上传完成后即使随后 `message_send` BLOCKED，适配器也须经 `onUploaded({uploadId,mediaId})` 或 typed error 把 mediaId 交回队列，用于关联内核失败行、避免双气泡和重复上传；解除后优先复用 rowId/mediaId。NewChat 收到 Err(BLOCKED) 直接显示专属错误，只有非 blocked 的 failed/expired 业务响应才走既有 persisted 探测；拉黑/拒绝确认弹窗保持 `useDialogFocus` 契约。
- **真实视口验收（高保真不能替代）**：实现按真实 390px 宽、明暗、长中英文、Android IME/安全区、48dp 触控、正确 ARIA 角色/关联与焦点管理验收；**读屏专项（含 TalkBack/VoiceOver 朗读）不作为本次验收项**（Rhea 建议 3，沿用现行不做专项口径，除非主 PM 另行批准）。不要以桌面设备框的 `@media(max-width:460px)` 缩小效果或 Chromium 证据作为已覆盖键盘/安全区/WKWebView/Android WebView 的证据。测试级别按技术稿 §7.4：文案选择、alert 派生/清除、retry 结果映射抽纯函数跑 node 测试，焦点/刷新/键盘/主题另做浏览器与设备验收。
- **不误导**：被拉黑方不出现「解除拉黑」；拉黑方不出现「对方拒绝」；任何地方不出现倒计时/冷却/小时数；不把未注册/网络错误显示成拉黑。
- **即时恢复演示**：原型可加入「对方解除拉黑」/「解除拉黑」的状态切换，让同一失败气泡点击重试变成功、会话解锁、历史保留；无需真实网络。
- **删除确认**：原型与说明文档中全页搜索 `24` / `小时` / `hours` / `cooldown`，除引用旧文案被删的对照表外不得命中。

## 4. 回报要求

完成后回报：两个交付文件的绝对/相对路径、`sha256`、覆盖的页面编号（A–H）、中英文案是否有你建议的微调（如有列明原因），以及是否改动了其他文件（应为无）。
