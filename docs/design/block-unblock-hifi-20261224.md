# 拉黑 / 解除拉黑高保真原型说明

> 状态：设计交付（高保真原型 + 文案定稿），**v4 已同步技术稿与页面清单的未决清理标记异常保护说明；不修改任何实现代码 / 契约 / 其他文档**。
> 依据：同批技术方案与页面清单（`docs/tech/block-unblock-redesign-…`、`docs/design/block-unblock-ui-brief-…`，评审通过前以清单 §1–§4 为准；本说明逐条对应 A–H）。
> 范围：本交付新建 `docs/design/block-unblock-hifi-20261224.html` 与 `docs/design/block-unblock-hifi-20261224.md`；v4 按主 PM 指令同步本说明、HTML B1 异常保护态文案以及技术稿/页面清单的对应描述。
> 禁用词口径：除 §7 旧文案对照表（标灰引用）与文件名本身外，本说明与高保真原型均不出现旧时长等待文案中的禁用词；原型扫描结果见 §9。

## 1. 交付文件与校验

| 文件 | 角色 | sha256 |
| --- | --- | --- |
| `docs/design/block-unblock-hifi-20261224.html` | 高保真原型（单文件，无外部依赖） | `ca26cbb06cea3aa0794861bbbadb19d6c9cdfb71d31fa05e590fb60e31c144ae` |
| `docs/design/block-unblock-hifi-20261224.md` | 本说明文档 | 写入后计算，见回报消息与 `/tmp/keel-block-unblock-hifi-evidence/sha256.txt`（说明文件自身 sha 无法内嵌于自身） |

基线同步：`docs/design/ui.md` 与 `docs/design/prototype.md` 的旧时长等待与旧拉黑文案已随 2026-12-25 举报简化文档批同步（见 HTML G1 legacy-note）。

原型统计：
- 16 个 390 × 844 手机画面（手机外框 408 px，屏内视口 390 × 844，左右各 1 px 边框）：A1–A3、B1–B3、C1–C4、D1–D2、E1、F1–F2、G1。
- 5 个可交互手机演示：A1（被拉黑方发送 / 重试 / 对方解除后恢复）、B1（拉黑方仅本人出站 / 解锁后恢复完整双向历史与发送）、C2（新建聊天步骤 2 被拉黑错误 / 重试 / 解除后进入待接受）、D1（已拉黑账号解除 / Toast）、E1（拒绝并拉黑确认 / 卡片拉黑确认 / Toast / 焦点与 Esc）。
- 全局工具栏：主题 Dark / Light、语言 中文 / EN、动效 Normal / Reduced；另设「明暗对照」区同屏展示关键失败态与解锁态在深浅色下的对比。
- §H 两张文案对照表（旧值 → 新值、保持不变 / 保留 key）。

## 2. 产品口径落地

1. **双向拒发**：拉黑生效期间，文字、图片、语音、重试旧消息、新建会话请求均由服务端拒绝并返回 `BLOCKED`；客户端不写回执、不投递。
2. **被拉黑方明确可见**：会话与历史保留，composer 可用；失败气泡（含图片 / 语音与持久化旧行）只保留短「未送达 + 重试」，完整句在 composer 上方 inline alert 显示「你已经被拉黑，消息无法送达。」（`chat.blockedSend`）。加载 / 切换会话时从最新出站 `failureKind='blocked'` 持久化行或 `outbox.errorCode='BLOCKED'` 自动派生 alert；新发送 / 重试先清旧 transient，成功、删除 / 丢弃失败行、会话被删除、本机解除 block 后按最新出站结果清除。最新非 blocked 动作错误（如附件 / 语音 / 媒体选择错误或通用 `sendError`）优先：此时暂停持久化派生的 blocked alert，同一时刻只保留一个 assertive 发送错误区，该错误消失后再重算。不出现「解除拉黑」或「你已拉黑对方」。
3. **拉黑方提示与解锁**：本机拉黑后会话从列表隐藏；停留在会话页或他端进入时 composer 锁定并显示「你已拉黑对方。解除拉黑后可立即恢复发送。」（`chat.blockedNotice`）与占位「已拉黑 · 无法发送」（`chat.blockedPlaceholder`）。沿用内核 effective blocked 可读性：本人拉黑 / 过期 own-block 页面不显示任何对方入站气泡（只可能看到本人出站内容），未读与摘要暂不可读；解除并确认后立即恢复 accepted 会话、完整双向历史（含对方入站气泡与未读）与发送。过期页面 / 他端尝试发送命中 blocked 时使用 `chat.blockedSendOwn`；`ownBlocked` 只从离线可读的 `block_list({localOnly:true})` / `local_blocks` 等本地事实判定，无本地事实或读取失败回退通用被拉黑句，读取失败不清空已有状态、不阻止发送。
4. **新建会话步骤 2 才检查**：步骤 1 只做地址校验，不出现拉黑提示；步骤 2 点「发送请求」命中拉黑后本次发送不跳转、不打开会话，就地显示「你已经被拉黑，无法发送建立会话的请求。」（`newChat.blocked`），保留地址与文本、按钮恢复可用；本地已知自己拉黑该地址时显示 `newChat.blockedOwn`，其方向判定同样使用离线本地事实。`Err(BLOCKED)` 必须优先于 `messageList` persisted 探测，不得因本地同 clientId failed 行误开会话；只有非 blocked 的 failed / expired 业务响应保留旧探测。**返回会话列表后**（Rhea I2 方案 A），该失败出站行仍出现在列表，作为「可重试的未送达请求会话」保留：不是 accepted / pending，不显示「待接受 / 请求已发送」，行内仅短「未送达 / Not delivered」，不新增长句 key；点击进入会话失败态，短「未送达」气泡 + composer 上方 alert 由 §A 规则派生，重试复用同一 failed 行，解除后重试进入 pending；本人拉黑该 peer 时由 `local_blocks` 隐藏，删除会话走既有本地删除。「不跳转」只指发送当下留在步骤 2，不是列表不可见。
5. **解除后立即恢复**：已接受的会话直接恢复通信；未接受的陌生人按首次请求重新发起；请求卡片 / 设置页 / 聊天内解除共用「已解除拉黑，立即生效。」（`blocked.unblocked`）。
6. **拒绝即拉黑**：`requests.rejectBody` 更新为立即拉黑且解除后对方可立即重新发送请求；与其他取消等待期的旧句一致。

## 3. 画面 / 状态 ↔ 页面编号 / 文案 key

| 画面 | 页面编号 / 入口 | 状态 / 触发 | 使用文案 key | 演示方式 |
| --- | --- | --- | --- | --- |
| A1 | CH-02 聊天（被拉黑方） | 乐观发送 → 服务端拒绝 → 气泡仅短「未送达 + 重试」+ composer 上方完整句；重试重复失败；每次新动作先清旧 transient；对方解除后同一气泡重试或新发送成功 → 已送达、alert 按最新出站结果消失 | `chat.blockedSend`（新增）、`chat.failed`、全局 `retry` | 交互 |
| A2 | CH-02 聊天（被拉黑方） | 图片 / 语音各只保留一个失败气泡、短「未送达 + 重试」，完整句进入同一条 inline alert；blocked 不降级为媒体 / 语音通用失败 | `chat.blockedSend`、`chat.photo`、`chat.failed` | 静态 |
| A3 | CH-02 聊天（被拉黑方） | 重载 / 切换会话后，从最新出站 `failureKind='blocked'` 持久化行自动派生同一条 alert，无需先点重试；气泡仍只显示短「未送达」，不退回通用失败；inline alert 为 `aria-live="assertive"` | `chat.blockedSend`、`chat.failed` | 静态 |
| B1 | CH-02 聊天（拉黑方） | composer 锁定 + 提示区 + 解除拉黑；本人拉黑期间不显示任何对方入站气泡（只留本人出站）；解除后 Toast、提示消失、composer 解锁、完整双向历史（含对方入站气泡）恢复、可立即发送 | `chat.blockedNotice`（改）、`chat.blockedPlaceholder`（改）、`blocked.unblock`、`blocked.unblocked`（改） | 交互 |
| B2 | CH-02 聊天（拉黑方过期页面 / 他端） | 本人拉黑期间不显示对方入站气泡，只保留本人出站失败气泡；发送命中 blocked 时按离线 `block_list({localOnly:true})` / `local_blocks` 本地事实显示专用失败句 + 短气泡 + 重试 + 解除入口；无本地事实或读取失败回退 §A 通用句，且不清空已有状态、不阻止发送；解除后完整双向历史恢复 | `chat.blockedSendOwn`（新增，必需）、`blocked.unblock` | 静态 |
| B3 | CH-02 聊天（旧 `rejected` 中性未送达） | 顶部提示改为可重试语义；composer 可用；锁定条件仅 effective blocked + 未过期 requested，rejected 不再锁定；发送仍被拉黑时按 §A 显示 assertive alert，解除后成功进入待接受 | `chat.notDeliveredNotice`（改，定稿）、`chat.blockedSend` | 静态 |
| C1 | CH-03 新建聊天步骤 1 | 输入地址 →「继续」只做地址校验；不存在 / 无效 / 网络等沿用现有错误，无拉黑提示 | `newChat.title` / `lede` / `addressLabel` / `hint` / `continue` / `paste` / `scan` / `shareAddress`（不变） | 静态 |
| C2 | CH-03 新建聊天步骤 2 | 点「发送请求」先清旧错误 → 本次发送不跳转、不打开会话，原地错误，保留地址 / 文本、按钮恢复可用；再点仍同句；对方解除后成功进入待接受；`Err(BLOCKED)` 不进入 persisted 探测；输入框以 `aria-describedby` 关联错误句；返回列表后的可见性见 C4 | `newChat.blocked`（新增）、`newChat.sendRequest` / `sending` / `requestNote` / `changeAddress` / `required`（不变）、`chat.pendingNotice` / `pendingPlaceholder`（不变） | 交互 |
| C3 | CH-03 新建聊天步骤 2（本地已知自己拉黑） | 按离线本地 block 事实显示 `newChat.blockedOwn` 长句，输入保留、按钮可重试；无本地事实 / 读取失败回退 C2 通用句；解除后重新发送成功 | `newChat.blockedOwn`（新增，必需） | 静态 |
| C4 | 会话列表（NewChat 失败后返回列表） | 被拉黑方 NewChat 的 `BLOCKED` 失败出站行按方案 A 保留为「可重试的未送达请求会话」：行内只显示短「未送达 / Not delivered」，不显示 accepted / 待接受 / 请求已发送，不新增长句 key；点击进入会话失败态（短「未送达」气泡 + composer 上方 A 组 alert，可重试）；仍被拉黑时显示 A 组 alert（ownBlocked 时用 own 句），解除后重试成功进入 pending；本人拉黑该 peer 时由 `local_blocks` 隐藏；可本地删除 | `chat.failed`、`chat.blockedSend` / `chat.blockedSendOwn`（重试时按 §A 派生）、`tabs.chats` / `settings`（不变） | 静态（列表；点击行为以说明 + C2/§A 交互示意） |
| D1 | SET 已拉黑账号列表 | 行内「解除拉黑 / 正在解除…」→ 行移除 → Toast「已解除拉黑，立即生效。」；全部移除后原空列表文案，底部 `blocked.note` 仍保留；ready / empty 显示底部单次说明，loading / error 不显示 | `blocked.note`（改，位置定稿）、`blocked.unblock` / `unblocking`（不变）、`blocked.unblocked`（改）、`blocked.emptyTitle` / `emptyBody`（不变） | 交互 |
| D2 | SET 已拉黑账号（解除中 + 共用 Toast） | 解除中禁用态、共用 Toast、页底单次说明；解除失败与加载/空态保持原样并在手机外 spec card 说明；禁用按钮 aria-label 含动作 + 姓名 + 短地址 | `blocked.unblocking`、`blocked.unblocked`、`blocked.actionFailed`、`blocked.note` | 静态 |
| E1 | Requests 消息请求 | 拒绝并拉黑确认（新正文）→ 确认后 Toast；卡片折叠态「拉黑」入口打开 §F 同一拉黑确认 → Toast「已拉黑。双方的消息都无法送达。」；演示初始焦点 Cancel、Esc / Cancel 关闭回焦、Tab trap、提交中焦点留 Cancel | `requests.rejectTitle` / `rejectConfirm` / `cancel` / `rejectedToast`（不变）、`requests.rejectBody`（改）、`blocked.blockConfirmTitle` / `Hide` / `Push` / `Send` / `Undo`、`blocked.block` / `blocking`、`blocked.blockedToast`（改，必改） | 交互 |
| F1 | CH-02 聊天拉黑确认弹层 | 底部弹层：标题 + 四条说明 +「拉黑 / 取消」；视觉顺序 primary 在前、secondary 在后，默认焦点 Cancel；举报页「同时拉黑」复用同一确认 | `blocked.blockConfirmTitle` / `Hide` / `Push`（不变）、`blocked.blockConfirmSend` / `Undo`（改）、`blocked.block` / `blocking` / `cancel`（不变） | 静态视觉 + 共用焦点契约 |
| F2 | 会话列表（拉黑成功后） | 会话从列表隐藏、历史保留（effective blocked 期间不显示对方入站气泡；解除后完整双向历史恢复）；列表底部 Toast「已拉黑。双方的消息都无法送达。」 | `blocked.blockedToast`（改，必改）、`tabs.chats` / `settings`（不变） | 静态 |
| G1 | Settings → 社区准则与举报 / Onboarding 社区准则 | 英文两处与中文两处，共四处统一替换为举报简化新段落（地址级举报、仅记录分类、自动禁言/封禁、双向拒发 + 立即恢复）；高亮举报简化批替换的新句，其他条款不动 | `onboarding.docs.community.blocks[0]`（en×2 / zh×2 之一）、`settings.docs.communityReporting.blocks[0]`（另两处）（改，×4） | 静态 |
| H | 文案总表 | 旧值 → 新值；新增 / 修改 / 删除 / 不变分类；法律四处逐行列出 key 与行号 | 全部 key（见 §5–§7） | 表格 |

## 4. 视觉与无障碍规范

- **语义 token**：沿用 `packages/ui/src/styles.css`：Navy `#0b1220`、Signal `#5eead4`、Ice `#e9f4f2`、Light `#f4f8f7`；失败 / 危险色只用于状态（inline alert、失败气泡状态、已删除旧值标记），不整屏报警；无新增品牌风格。
- **位置**：
  - 聊天失败句在 composer 上方 inline alert（非 Toast、非系统弹窗），可重复触发、长句换行、不截断；失败气泡（文本 / 图片 / 语音 / 持久化行）自身只保留短「未送达」+ 失败图标 + 44px 重试，不把完整 blocked 句塞进窄状态行。
  - NewChat 错误在步骤 2 表单内、发送按钮上方原 `newChat.failed` 位置；输入框以 `aria-describedby` 关联错误句（C2 / C3 均需）。
  - 解除入口：聊天内在提示区（沿用现有位置），设置页在行内；Toast 共用居底部。
  - `blocked.note` 位置定稿：移除 `BlockedAccounts.tsx` 每卡 `tiny`，改为已拉黑账号列表底部单次展示；ready（有列表）与 empty（空态）都显示，loading / error 不显示。
  - **本人拉黑可见性定稿（Rhea I3）**：沿用内核 effective blocked 可读性，本人拉黑 / 过期 own-block 页面不显示任何对方入站气泡（`message_list` 只可能返回本人出站），未读与摘要预览暂不可读；B1/B2 等画面只留本人出站内容。解除并确认后基础 accepted 恢复，完整双向历史重新可见；不新增文案 key。
- **alert 派生与清除**：实现抽出 `blockedSendNotice({messages, outboxItems, transientError, ownBlocked})`。刚返回 `BLOCKED` 的 transient 优先；加载 / 切换 / 重载时比较 persisted outbound 与 outbox，以最新一条出站尝试为准，最新为 `failureKind='blocked'` 或 `outbox.errorCode='BLOCKED'` 即自动派生。清除条件：重试或新发送成功、失败行 / outbox 被删除或丢弃、会话被删除、本机解除并清除该 peer 的 block；用户开始新的发送 / 重试时先清旧 transient，再按新结果派生。仅编辑草稿不强制清除持久化派生；旧 blocked 行可保留短「未送达」，但最新出站成功后不得继续挂旧 alert。**最新非 blocked 动作错误优先**：附件 / 语音 / 媒体选择错误或通用 `sendError` 等更新错误存在时，暂停持久化派生的 blocked alert，同一时刻只显示一个 assertive 发送错误区；该错误消失后再按最新出站行 / outbox 重算。
- **重试与媒体关联**：`retry()` / `retryPersisted()` 返回 `RetryResult = { ok, errorCode, waiting }`；成功 `{ok:true,errorCode:null,waiting:false}`，`VAULT_LOCKED` 为 `waiting:true` + soft-lock 且不显示失败，`BLOCKED` / 其他失败为 `{ok:false,errorCode,waiting:false}`，BLOCKED 不得降级为 `SEND_FAILED`。图片 / 语音上传完成后，适配器经 `onUploaded({uploadId, mediaId})` 或携带同字段的 typed error 交回 mediaId，队列在 `message_send` 前保存并用于关联持久化失败行，避免双气泡 / 重复上传；解除后优先复用 `rowId` / `mediaId` 走 `message_retry`，无 rowId 时以同一 `uploadId` 命中内核缓存取同一 mediaId。
- **方向判定**：ChatScreen 与 NewChat 的 `ownBlocked` 使用离线可读的 `block_list({localOnly:true})` / `local_blocks` 或据此更新的缓存；联网列表只校准。无本地事实或读取失败回退通用句；读取失败保留已有状态、不清空为「未拉黑」，也不阻止发送。
- **触控**：手机内所有按钮 / 输入 / 可点目标 ≥ 44 × 44（原型实测最小 44）；Android 平台按现有 48dp 规则处理。行内解除按钮保留「解除拉黑 / 正在解除…」，aria-label 为「解除拉黑，周屿 KL1QYP…A91C」/「正在解除，周屿 KL1QYP…A91C」（en：“Unblock Zhou Yu, KL1QYP…A91C” / “Unblocking Zhou Yu, KL1QYP…A91C”）；D2 禁用态使用同一规则。
- **无障碍**：
  - 发送失败句 `role="alert"` + `aria-live="assertive"`（含 A3 持久化失败行）；阻塞 / 待接受提示 `role="status"`；Toast `role="status"` + `aria-live="polite"`。
  - 弹窗 `role="dialog"`、`aria-modal="true"`、`aria-labelledby`；复用 `useDialogFocus`：初始焦点在 `Cancel`（危险操作不默认聚焦确认）；Escape / 系统返回关闭并回焦触发按钮；Tab trap；提交中确认按钮禁用且焦点留在 `Cancel`；失败在弹窗内以 `role="alert"` 就地显示且不关闭。
  - 图标仅装饰 `aria-hidden="true"`；图标按钮均有中文 / 英文 `aria-label`；失败同时有图标 + 文字 + 颜色。
  - 长句（`blocked.blockConfirmUndo`、`newChat.blockedOwn`、`blocked.blockedToast`、条款段落）均允许 `overflow-wrap:anywhere` 换行；手机 16 个画面在中文与 EN 下实测内容宽度无横向溢出。
- **动效**：仅提示脉冲与 Toast 进入（0.2–0.48 s）；`Reduced` 模式与 `prefers-reduced-motion` 下关闭。

主题对比度（WCAG 相对亮度计算）：

| 组合 | 比值 |
| --- | --- |
| Dark · 失败墨色 `#ff8a8a` / `#0b1220` | 8.25 : 1 |
| Dark · 正文 `#e9f4f2` / `#0b1220` | 16.66 : 1 |
| Dark · Signal `#5eead4` / `#0b1220` | 12.66 : 1 |
| 主按钮 · `#0b1220` / `#5eead4` | 12.66 : 1 |
| Dark · Toast 文字 `#e9f4f2` / `#1b2535` | 13.71 : 1 |
| Light · 失败墨色 `#b42318` / `#ffffff` | 6.57 : 1 |
| Light · 失败墨色 `#b42318` / `#f4f8f7` | 6.14 : 1 |
| Light · 强调墨色 `#0b6e66` / `#e3f3f0` | 5.34 : 1 |
| Light · 次要文字 `#52616b` / `#ffffff` | 6.40 : 1 |

全部 ≥ 4.5 : 1。

## 5. 新增 / 修改后的定稿文案（现文案，不含旧句）

| key | zh-Hans | en | 画面 |
| --- | --- | --- | --- |
| `chat.blockedSend`（新增） | 你已经被拉黑，消息无法送达。 | You’ve been blocked. This message couldn’t be delivered. | A1–A3、B3 |
| `chat.blockedSendOwn`（新增，必需） | 消息无法送达。你已拉黑对方，解除拉黑后可重新发送。 | Not delivered. You blocked this person. Unblock them to send again. | B2 |
| `chat.blockedNotice`（改） | 你已拉黑对方。解除拉黑后可立即恢复发送。 | You blocked this person. Unblock to send messages again immediately. | B1 |
| `chat.blockedPlaceholder`（改） | 已拉黑 · 无法发送 | Blocked · Sending unavailable | B1 |
| `chat.notDeliveredNotice`（改，定稿） | 消息未送达，可重新发送。 | Not delivered. You can send it again. | B3 |
| `newChat.blocked`（新增） | 你已经被拉黑，无法发送建立会话的请求。 | You’ve been blocked. You can’t send a request to start a conversation. | C2 |
| `newChat.blockedOwn`（新增，必需） | 消息无法送达：你已拉黑对方，无法发送建立会话的请求。解除拉黑后可重新发送。 | Not delivered. You blocked this person, so you can’t send a request. Unblock them to send again. | C3 |
| `blocked.note`（改，位置定稿） | 解除拉黑后立即生效：已接受的会话直接恢复通信；未接受的陌生人可以立即重新发送请求。 | Unblocking takes effect immediately: accepted conversations resume, and people who weren’t accepted can send a request again right away. | D1、D2、空态 |
| `blocked.unblocked`（改） | 已解除拉黑，立即生效。 | Unblocked. Effective immediately. | B1、D1、D2 |
| `blocked.blockConfirmSend`（改） | 拉黑期间，双方的消息都无法送达。 | While blocked, neither of you can send messages to the other. | E1、F1 |
| `blocked.blockConfirmUndo`（改） | 之后可在设置中解除拉黑；解除立即生效。 | You can unblock later in Settings. Unblocking takes effect immediately. | E1、F1 |
| `blocked.blockedToast`（改，必改） | 已拉黑。双方的消息都无法送达。 | Blocked. Neither of you can message the other. | E1、F2 |
| `requests.rejectBody`（改） | 对方将无法再给你发消息。拒绝后会立即拉黑；你之后可以在设置中解除拉黑，解除后对方可以立即重新发送请求。 | They won’t be able to message you. Rejecting blocks them immediately. You can unblock them later in Settings; after unblocking, they can send a request again right away. | E1 |
| 社区条款段落（改，zh ×2；全批 ×4；2026-12-25 举报简化覆盖）· zh-Hans | 禁止垃圾信息、骚扰、CSAM 或非法内容。端到端加密限制了服务端审核；地址级举报与拉黑是主要工具。举报时打开会话，在会话菜单中选择「举报」；消息请求卡片也提供「举报」。选择分类即提交。举报作用于发送方地址，仅记录分类信息（不含消息内容）。Keel 可能根据举报在中继侧自动禁言或永久封禁被举报地址。拉黑后会从你的会话列表中隐藏并停止通知；拉黑期间双方的消息都无法送达。解除拉黑后立即生效：已接受的会话直接恢复通信；未被接受的对方可以立即重新发送请求。 | — | G1；onboarding 2229、settings 2824（`i18n.ts:2229/2824`） |
| 社区条款段落（改，en ×2；全批 ×4；2026-12-25 举报简化覆盖）· en | — | No spam, harassment, CSAM or illegal content. End-to-end encryption limits server-side review; address-level reports and blocking are the primary tools. To report, open a chat and choose Report in the conversation menu, or use Report on a message request, then choose a category. Reports act on the sender's address and record only the category, not message content. Keel may automatically mute or permanently ban a reported address at the relay. Blocking hides the conversation from your list and stops notifications. While blocked, messages in either direction can’t be delivered. Unblocking takes effect immediately: accepted conversations resume, and people who weren’t accepted can send a new request right away. | G1；onboarding 1173、settings 1794（`i18n.ts:1173/1794`） |

删除项：旧动态时长解除 Toast key 及其类型与调用（旧值见 §7）；不再有任何按时间递减的 Toast 形态。

## 6. 保持不变与保留的 key

| key | zh-Hans | en | 作用 |
| --- | --- | --- | --- |
| `blocked.blockConfirmTitle` | 拉黑此人？ | Block this person? | E1、F1 弹层标题 |
| `blocked.blockConfirmHide` | 会话将从你的列表中隐藏。 | The chat is hidden from your list. | F1 第一条 |
| `blocked.blockConfirmPush` | 不再接收对方的消息通知。 | You won’t get notifications from them. | F1 第二条 |
| `blocked.block` / `blocking` | 拉黑 / 正在拉黑… | Block / Blocking… | F1 主按钮 |
| `blocked.unblock` / `unblocking` | 解除拉黑 / 正在解除… | Unblock / Unblocking… | B1、B2、D1、D2 |
| `blocked.actionFailed` | 解除失败，请重试。 | Couldn’t unblock. Try again. | D2 解除失败 |
| `blocked.loading` / `emptyTitle` / `emptyBody` / `error*` | 沿用现有文案 | Existing copy | D1 空态 / D2 说明 |
| `requests.rejectTitle` | 拒绝并拉黑？ | Reject and block? | E1 弹窗标题 |
| `requests.rejectConfirm` | 拒绝并拉黑 | Reject and block | E1 主按钮 |
| `requests.cancel` | 取消 | Cancel | E1 次按钮 |
| `requests.rejectedToast` | 已拒绝并拉黑 | Rejected and blocked | E1 成功 Toast |
| `chat.sendFailed` | 发送失败，请重试。 | Couldn’t send. Try again. | 仅非拉黑失败（保留） |
| `newChat.failed` | 发送失败，请重试。 | Couldn’t send. Try again. | 仅非拉黑失败（保留） |
| `mediaSendFailed` | 图片发送失败，请重试。 | Couldn’t send the photo. Try again. | 仅非拉黑媒体失败（保留） |
| `voiceSendFailed` | 语音发送失败，请重试。 | Couldn’t send the voice message. Try again. | 仅非拉黑语音失败（保留） |
| `chat.pendingNotice` / `pendingPlaceholder` | 请求已发送，等待对方接受。… / 等待对方接受… | Request sent — waiting for acceptance.… / Waiting for acceptance… | C2 成功待接受 |
| `newChat.*`（pasted / scan / checking / notFound / invalidAddress / networkError / failed / hint / sendHint 等） | 沿用现有文案 | Existing copy | C1–C4 |

## 7. 旧 → 新文案对照（旧文案已删除 / 替换，仅对照）

> 本节「旧值」列全部为**已删除或已替换的旧文案**（浅灰引用态），仅用于对照、回滚索引与评审核对；不是现文案，不应出现在实现代码或新界面中。新文案以实现列与 §5 为准。

| key / 位置 | 旧值（已删除 / 替换） | 新值（zh-Hans / en） | 状态 |
| --- | --- | --- | --- |
| `chat.blockedSend` | — | 你已经被拉黑，消息无法送达。 / You’ve been blocked. This message couldn’t be delivered. | 新增 |
| `chat.blockedSendOwn` | — | 消息无法送达。你已拉黑对方，解除拉黑后可重新发送。 / Not delivered. You blocked this person. Unblock them to send again. | 新增（必需） |
| `chat.blockedNotice` | 此会话无法发送消息。 / You can’t send messages in this conversation. | 你已拉黑对方。解除拉黑后可立即恢复发送。 / You blocked this person. Unblock to send messages again immediately. | 修改 |
| `chat.blockedPlaceholder` | 无法发送 / Sending unavailable | 已拉黑 · 无法发送 / Blocked · Sending unavailable | 修改 |
| `chat.notDeliveredNotice` | 消息未送达 / Not delivered | 消息未送达，可重新发送。 / Not delivered. You can send it again. | 修改（定稿） |
| `newChat.blocked` | — | 你已经被拉黑，无法发送建立会话的请求。 / You’ve been blocked. You can’t send a request to start a conversation. | 新增 |
| `newChat.blockedOwn` | — | 消息无法送达：你已拉黑对方，无法发送建立会话的请求。解除拉黑后可重新发送。 / Not delivered. You blocked this person, so you can’t send a request. Unblock them to send again. | 新增（必需） |
| `blocked.note` | 解除后需等待 24 小时，对方才能重新发送请求。<br>After unblocking, a new request is possible after 24 hours. | 解除拉黑后立即生效：已接受的会话直接恢复通信；未接受的陌生人可以立即重新发送请求。 / Unblocking takes effect immediately: accepted conversations resume, and people who weren’t accepted can send a request again right away. | 修改 |
| `blocked.unblocked` | 已解除拉黑。对方可在 24 小时后重新发送请求。<br>Unblocked. They can send a new request after 24 hours. | 已解除拉黑，立即生效。 / Unblocked. Effective immediately. | 修改 |
| `blocked.unblockedHours` | 已解除拉黑。对方可在 ${hours} 小时后重新发送请求。<br>Unblocked. They can send a new request after ${hours} ${hours === 1 ? "hour" : "hours"}. | 删除（含类型定义与调用） | 删除 |
| `blocked.blockConfirmSend` | 对方无法再给你发消息。 / They can’t send you messages. | 拉黑期间，双方的消息都无法送达。 / While blocked, neither of you can send messages to the other. | 修改 |
| `blocked.blockConfirmUndo` | 之后可以在设置中解除拉黑。 / You can unblock later in Settings. | 之后可在设置中解除拉黑；解除立即生效。 / You can unblock later in Settings. Unblocking takes effect immediately. | 修改 |
| `blocked.blockedToast` | 已拉黑。对方无法再联系你。 / Blocked. They can’t message you. | 已拉黑。双方的消息都无法送达。 / Blocked. Neither of you can message the other. | 修改（必改） |
| `requests.rejectBody` | 对方将无法再给你发消息。你可以在设置中解除拉黑；24 小时后对方可以再次发送请求。<br>They won’t be able to message you. You can unblock in Settings; a new request is possible after 24 hours. | 对方将无法再给你发消息。拒绝后会立即拉黑；你之后可以在设置中解除拉黑，解除后对方可以立即重新发送请求。 / They won’t be able to message you. Rejecting blocks them immediately. You can unblock them later in Settings; after unblocking, they can send a request again right away. | 修改 |
| `onboarding.docs.community.blocks[0]` · en · `i18n.ts:1173`（en · Onboarding） | Blocking hides the conversation and stops push; after unblocking, a new request is possible after 24 hours. | 完整新段落见 §5 / §G 与 `docs/design/report-simplification-copy-20261225.md` §2；阶段 3 已落盘。 | 修改 |
| `settings.docs.communityReporting.blocks[0]` · en · `i18n.ts:1794`（en · Settings） | Blocking hides the conversation and stops push; after unblocking, a new request is possible after 24 hours. | 完整新段落见 §5 / §G 与 `docs/design/report-simplification-copy-20261225.md` §2；阶段 3 已落盘。 | 修改 |
| `onboarding.docs.community.blocks[0]` · zh-Hans · `i18n.ts:2229`（zh-Hans · Onboarding） | 拉黑后会话隐藏并停止推送；解除拉黑后需等待 24 小时，对方才能再次发起请求。 | 完整新段落见 §5 / §G 与 `docs/design/report-simplification-copy-20261225.md` §2；阶段 3 已落盘。 | 修改 |
| `settings.docs.communityReporting.blocks[0]` · zh-Hans · `i18n.ts:2824`（zh-Hans · Settings） | 拉黑后会话隐藏并停止推送；解除拉黑后需等待 24 小时，对方才能再次发起请求。 | 完整新段落见 §5 / §G 与 `docs/design/report-simplification-copy-20261225.md` §2；阶段 3 已落盘。 | 修改 |

`i18n.ts` 现行文案中的旧时长等待句均已列入上表：`blocked.note`、`blocked.unblocked`、`blocked.unblockedHours`、`requests.rejectBody`，以及社区准则 en ×2 / zh ×2（共四处）。`docs/design/ui.md` 与 `docs/design/prototype.md` 的旧句已随举报简化文档批同步。

## 8. 交互路径（原型实机演示）

工具栏（全局）：
- `Dark` / `Light`：整页主题切换，含「明暗对照」区同步检查两类主题下的失败 / 解锁 / 按钮对比。
- `中文` / `EN`：所有静态文案经 `.zh / .en` 切换；动态演示状态、Toast、占位符、预填草稿、aria-label、弹窗标题同步切换。
- `Normal` / `Reduced`：关闭 / 开启提示脉冲与 Toast 进入动画；系统 `prefers-reduced-motion` 同样生效。

A1（被拉黑方文字失败，交互）：
1. 初始：草稿预填「周六下午两点，老地方见。」；点「发送」→ 先清旧 transient，再出现乐观气泡「发送中…」。
2. 约 0.7 s 后服务端拒绝 → 气泡仅「未送达」+ 44 px「重试」，composer 上方 inline alert 出现「你已经被拉黑，消息无法送达。」（`role="alert"`、`aria-live="assertive"`），输入框保持可用，长句不进入气泡状态行。
3. 点「重试」→ 先隐藏旧 alert，短暂「发送中…」→ 仍被拉黑，重新「未送达」并再次触发提示脉冲；同一句重复出现。
4. 点演示面板「对方解除拉黑（演示）」→ 状态说明变为已解除；点同一气泡「重试」→「发送中…」→「已送达」，alert 隐藏，无需刷新。
5. 也可在解除后直接发送一条新消息：最新出站成功时，即使旧失败气泡仍保留短「未送达」，旧 alert 也不继续显示；「重置演示」恢复初始态。最新非 blocked 动作错误优先（出现时暂停旧 blocked alert，同一时刻只一个 assertive 发送错误区，错误消失后重算）；删除 / 丢弃失败行、会话被删除与本机解除 block 的清除分支未在静态原型演示，实现由 `blockedSendNotice` 覆盖。

B1（拉黑方解锁，交互）：
1. 初始：顶部提示 `chat.blockedNotice` +「解除拉黑」；composer 占位「已拉黑 · 无法发送」，textarea / 发送 / 附件禁用；消息区只显示本人出站气泡，不显示对方入站气泡（effective blocked 期间入站 / 未读 / 摘要暂不可读）。
2. 点提示区「解除拉黑」→ 正常无未决清理标记时提示消失，composer 解锁（占位「消息 / Message」），对方入站气泡随完整双向历史恢复，Toast「已解除拉黑，立即生效。」；若仍有未决的关联清理标记（`block_cleanup_pending`）则先做完整关系同步，失败/取消/限流/前后快照不一致时失败关闭：维持拉黑态与提示、保护项仍留已拉黑列表可重试、不发成功 Toast；仅同步确认服务端无 accepted（none/rejected）且拉黑稳定生效才清理旧 pending，解除后新 requested 保留不误删，active 仍在且同步 accepted 只清标记留保护态。
3. 输入并发送 → 气泡「发送中…」→「已送达」；「重置演示」恢复锁定态与仅本人出站画面。

C2（新建聊天步骤 2 错误态，交互）：
1. 初始：步骤 1 已完成（✓），步骤 2 激活；收件人 `KL1QYP…7F3A` +「修改」；第一条消息已填；发送按钮「发送请求」可用。
2. 点「发送请求」→ 先清除旧错误，再显示「正在发送…」（按钮禁用）→ 保持步骤 2，地址 / 文本保留，按钮恢复可用；原 `newChat.failed` 位置显示「你已经被拉黑，无法发送建立会话的请求。」（`role="alert"`、`aria-live="assertive"`），错误脉冲，输入框 `aria-invalid="true"` 且 `aria-describedby` 指向错误句。
3. 再次点「发送请求」→ 仍显示同句；本次发送不跳转、不打开会话、不出现通用失败文案。
4. 点「对方解除拉黑（演示）」→ 再点「发送请求」→ 进入成功视图：待接受提示 `chat.pendingNotice`、已发气泡「已发送」、composer 禁用占位「等待对方接受…」。
5. 「重置演示」恢复步骤 2 表单初始态。

C4（返回列表后的未送达请求会话，静态 + 说明）：
- 画面：会话列表含林夏行，行内只显示短「未送达 / Not delivered」（沿用 `chat.failed`），不显示 accepted / 待接受 / 请求已发送。
- 规则：NewChat 的 `BLOCKED` 失败出站行按方案 A 保留在 `conversation_list`，定位为可重试的未送达请求会话；`Err(BLOCKED)` 的「不跳转」只指发送当下留在步骤 2，不是列表不可见。
- 点击该行进入会话失败态：持久化失败气泡只显示短「未送达」+ 重试，完整句由 §A 的 `blockedSendNotice` 派生（ownBlocked 时用 own 句）；重试复用同一 failed 行与 clientId，解除后重试成功进入 pending。
- 本人拉黑该 peer 时由 `local_blocks` 过滤隐藏；删除会话走既有本地删除。原型只画静态列表，不模拟点击跳转。

D1（已拉黑账号解除，交互）：
1. 列表两行（周屿 `KL1QYP…A91C`、林夏 `KL1QYP…7F3A`），列表底部单次显示 `blocked.note` 新说明；行内按钮 aria-label 为「解除拉黑，周屿 KL1QYP…A91C」。
2. 点行内「解除拉黑」→ 按钮禁用并显示「正在解除…」，aria-label 同步为「正在解除，周屿 KL1QYP…A91C」→ 约 0.55 s 后该行移除，Toast「已解除拉黑，立即生效。」，aria-live 播报。
3. 两行均解除后显示空态「暂无已拉黑账号 / 拉黑的地址会出现在这里。」，底部 `blocked.note` 仍保留；「重置演示」恢复两行并隐藏 Toast。

E1（拒绝并拉黑 / 卡片拉黑，交互）：
1. 默认打开「拒绝并拉黑？」确认（`role="dialog"`），正文为新 `requests.rejectBody`；初始焦点在「取消」，不在危险确认按钮。
2. 点「取消」或按 Esc → 弹窗关闭并回焦触发按钮（演示面板打开按钮或卡片「拒绝」）；Tab 在弹窗按钮间循环，Shift+Tab 从首个按钮回到「取消」。
3. 点卡片「拒绝」→ 重开拒绝确认，焦点回到「取消」；确认 → 确认按钮禁用、文案变「正在拒绝并拉黑…」，焦点仍留在「取消」；此时 Cancel / Esc 不关闭。随后弹窗关闭、卡片移除、空态、Toast「已拒绝并拉黑」。
4. 演示面板「打开卡片「拉黑」确认（§F）」→ 打开同一拉黑确认（标题「拉黑此人？」+ 四条新说明），初始焦点「取消」、Esc 关闭回焦；确认后确认按钮禁用且焦点留「取消」，随后卡片移除、Toast「已拉黑。双方的消息都无法送达。」。
5. 「重置演示」恢复默认确认态并聚焦「取消」。原型简化：系统返回手势无法在静态原型完整模拟，实现必须复用 `useDialogFocus`；失败时弹窗内 `role="alert"` 就地显示且不关闭，原型未模拟网络失败分支。

F1（聊天拉黑确认，静态视觉 + 共用契约）：
- 视觉顺序保持 primary「拉黑」在前、secondary「取消」在后；默认焦点在「取消」，Esc / 系统返回关闭并回焦触发按钮，Tab trap，提交中确认禁用且焦点留「取消」，失败在弹窗内 `role="alert"` 就地显示不关闭。F1 为静态视觉演示，不模拟焦点 / Esc；实现必须复用 `useDialogFocus`。

## 9. 校验与证据

v4 变更说明：本次仅修订 B1 异常保护态说明文案（HTML 第 1030 行附近）并更新内嵌 HTML sha256；重新提取内联脚本执行 `node --check` 通过（退出码 0）。未重跑浏览器交互实测或设备验收；下方浏览器实测记录为结构/脚本相同基线的参考结果，不构成 v4 重新验收声明。

原型（HTML）静态检查：
- 内联 JS 提取后 `node --check`：退出码 0。
- 禁用词扫描：移除 §H 旧文案对照表 `<table data-legacy-table="true">`，并排除文件名与 sha256 十六进制串后扫描全文，命中 0。说明文档同类扫描：移除 §7 旧文案对照表、文件名与 sha256 串后命中 0；§7 保留完整旧句用于对照。
- 文案核对：§5 / §H 新值对照设计清单逐字一致；`you’re / won’t / weren’t` 使用弯引号 `’`，中文使用全角标点；新文案中无旧时长等待用词；法律四处行号与 `i18n.ts` 当前源码一致。

浏览器实测（本地静态服务 `http://localhost:4175/block-unblock-hifi-20261224.html`，Chromium 预览默认视口；Rhea 轮同步后对最终 HTML 复测 16 个画面布局、B1/B2 可见性、C4 列表、A1 / C2 / E1 交互与控制台）：
- 控制台错误：0。
- 16 个手机画面：中文与 EN 下内容宽度均无横向溢出（`scrollWidth == clientWidth`）；手机内及演示面板全部可见按钮 / 链接实测宽高 ≥ 44 px；`.field-input` CSS min-height 为 46 px。
- 交互脚本实测结果：
  - A1：发送后短「未送达」+ 重试 + assertive alert 可见；点重试的同步瞬间旧 alert 先隐藏，失败后重新显示；最新非 blocked 错误优先与清除重算已写入规则，未在原型模拟附件错误；重置恢复。
  - B1：锁定态只显示本人出站气泡，`bInbound`（对方入站）隐藏、可见入站气泡数为 0；解除 → 提示隐藏、入站气泡恢复可见、textarea / 发送 / 附件解锁、Toast 可见；输入后发送 → 已送达；重置恢复锁定与仅本人出站。B2 无任何对方入站气泡。
  - C2：首次发送 → 错误可见、`aria-invalid="true"`、文本保留、按钮恢复；再次发送开始时旧错误先隐藏且按钮进入 busy，随后同句返回；切换解除后发送 → 成功视图与待接受文本正确；`#cInput` 的 `aria-describedby="cError"` 存在。
  - C4：静态列表含林夏行（仅短「未送达 / Not delivered」）与普通会话行，中英文均正确渲染；不模拟点击跳转，重试/解除行为由 §A 与 C 区 spec card 说明。
  - D1 / D2：D1 两行按钮中文 aria-label 正确；忙碌态为「正在解除，周屿 KL1QYP…A91C」且两行按钮禁用；行移除与 Toast 正常；全部移除后空态与底部说明同时可见；EN 下为 “Unblock Zhou Yu, KL1QYP…A91C” / “Unblocking Zhou Yu, KL1QYP…A91C”；D2 禁用按钮中英文 aria-label 与 D1 同规则，且不受 D1 行选择器 / 重置影响。
  - E1：初始焦点 `eRejectCancel`；Esc 关闭后回焦 `eOpenReject`；Cancel 关闭路径相同；Tab 从 Cancel 循环到确认，Shift+Tab 从确认回到 Cancel；提交时确认禁用、Cancel 保持可用且焦点留在 Cancel，期间点击 Cancel / Esc 不关闭；拒绝与拉黑两条确认成功后均关闭、移除卡片并显示正确 Toast；重置恢复并聚焦 Cancel。
  - 工具栏：Dark / Light、中文 / EN、Normal / Reduced 均生效；EN 下 16 个画面、B3 / C3 预填文本、演示状态说明、占位符、D1 / D2 aria-label 均切换；无控制台错误。
- 对比度：见 §4 表，全部 ≥ 4.5 : 1。
- 证据目录：`/tmp/keel-block-unblock-hifi-evidence/`（`scan.log`、`js-check.log`、`browser-check.log`、`sha256.txt`）。

测试级别边界（按技术稿 §7.4）：
- 上述结果只覆盖**静态 HTML 原型**的视觉、演示脚本与文案，不是 `packages/ui` React 实现的测试报告，也不是真机验收。
- 实现阶段的 node 纯函数测试 / 源码扫描应覆盖文案选择、`blockedSendNotice` 派生与清除（含最新非 blocked 错误优先、会话被删除）、`outboxBubbleModel` 短状态、`RetryResult` 映射、NewChat BLOCKED 优先与 persisted 分支、列表保留规则、媒体 mediaId 关联；源码正则通过不等于交互验证。
- 加载 / 切换会话、刷新、真实键盘与焦点、图片 / 语音单气泡、正确 role / aria 关联与焦点管理需另做浏览器验收；真实 390 宽应用视口、Android / iOS IME、安全区、Android 48dp、正确 ARIA 角色/关联与真实 WebView 留实现后设备验收。**读屏专项（含 TalkBack / VoiceOver 朗读）不作为本批验收项**，沿用现行不做专项口径，除非主 PM 另行批准。桌面固定 390 手机框与 Chromium 证据不覆盖 IME、安全区或原生 WebView 行为，不得据此声称设备矩阵已通过。

## 10. 未覆盖项与实现锁定要求

未单独出手机画面（沿用现有实现与文案）：
- 已拉黑账号的加载中 / 加载失败（D1 仅演示全部解除后的空态）、解除失败（D2 仅手机外 spec card 说明）；空态保留底部说明已在 D1 演示。
- 请求卡片加载失败 / 网络错误 / 离线禁用态、过滤 / 折叠卡的完整布局（E1 卡片只画常规状态；折叠态「拉黑」入口以演示面板按钮触发同一确认）。
- 举报页（ReportSheet）的完整页面；其「同时拉黑」复用 §F 同一确认与 Toast。
- 语音 / 图片失败时的错误码细分（本稿只展示拉黑场景统一完整句；非拉黑失败仍由 `mediaSendFailed` / `voiceSendFailed` 承担，未改）。
- Settings 法律文档页的完整导航与所有其他条款（G1 只画目标段落及必要的文档块结构）。
- 系统键盘、表情输入法组合态、平板 / 横屏与超小屏；本稿只绘制 390 宽桌面手机框，不代表真实 390 应用视口、IME 或安全区已验收。

实现锁定与提示：
1. **必需定稿文案**：`chat.blockedSendOwn` 与 `newChat.blockedOwn` 为必需文案；本地存在 ownBlocked 事实时必须使用，不可省略或把该场景统一回退为通用失败句，仅 key 名可由 union 调整；无本地事实 / 读取失败时按第 6 条回退通用句。`chat.notDeliveredNotice` 锁定新句「消息未送达，可重新发送。 / Not delivered. You can send it again.」，不保留旧句备选。
2. **旧动态时长 key 清理**：删除解除 Toast 动态 key 的类型、调用与任何按时间递减的显示分支；确认没有其他调用方残留（技术方案同步删除相关字段）。
3. **`blocked.note` 位置锁定**：移除 `BlockedAccounts.tsx` 每卡 `tiny`，改为列表底部单次展示；ready（有列表）与 empty（空态）都显示底部 note-card，loading / error 不显示。不再保留每卡说明或其他位置备选。
4. **`blocked.blockedToast` 必改**：统一为「已拉黑。双方的消息都无法送达。 / Blocked. Neither of you can message the other.」；删除旧单向句与所有备选，旧备选由技术稿 / UI Brief 所有方同步删除。
5. **B3 旧 `rejected` 会话的 composer 状态**：`rejected` 仅表示上一请求未送达，必须从 composer 锁定条件移除；锁定条件仅为 effective `blocked`（本人拉黑）与未过期 `requested`，`requested` 过期判断保持现有口径。同步核对内核 `mark_request_if_new` 允许 `None|Rejected` 在首条成功后置 requested（技术方案 §6.5），避免 UI 解锁而内核仍拦截。
6. **B2 / C3 方向判定**：`ownBlocked` 必须来自离线可读的 `block_list({localOnly:true})` / `local_blocks` 或据此更新的缓存，NewChat 同样适用，不得只依赖联网 block 列表。无本地事实或读取失败时回退通用 `chat.blockedSend` / `newChat.blocked`；读取失败保留已有状态、不清空为「未拉黑」，也不阻止发送。确认本地 block 事实在解除 / 多端同步后及时校准。
7. **法律措辞与四处同步**：G 段新文案按清单落稿，最终由 david / Vera 评审确认；如评审修改，英文两处（onboarding 1173、settings 1794）与中文两处（onboarding 2229、settings 2824）共四处必须同步替换。
8. **A2 / A3 媒体与持久化关联**：媒体上传完成后，适配器通过 `onUploaded({uploadId, mediaId})` 或 typed error 把 mediaId 交回队列；即使随后 `message_send` 返回 BLOCKED，也必须保存 uploadId / mediaId 并关联内核失败行，只保留一个失败气泡与一条 alert，避免双气泡 / 重复上传。解除后优先复用 rowId / mediaId；无 rowId 时以同一 uploadId 命中内核缓存。服务端已入 R2 的孤儿对象由生命周期清理（技术方案 §9），UI 不提示内部细节。
9. **重试结果与 alert 纯函数**：`RetryResult = { ok, errorCode, waiting }` 不得退回 bool；`VAULT_LOCKED` 为 waiting + soft-lock，不显示失败；BLOCKED 必须原样透传，不得降级 `SEND_FAILED`。`blockedSendNotice` 需覆盖最新动作错误优先（新非 blocked 附件 / 通用错误暂停旧 blocked alert、同一时刻一个 assertive 区域、错误消失后重算）与会话被删除后的清除；`outboxBubbleModel`、NewChat 结果 helper 按技术稿 §7.4 抽纯函数做 node 行为测试；源码 / 文案扫描不能替代交互验证。
10. **NewChat BLOCKED 优先与列表保留（Rhea I2 方案 A）**：`catch (failure)` 先判 `code === 'BLOCKED'` 并显示专属错误、清 busy、停在本页，不得进入 `messageList` persisted 探测；只有非 blocked 的 failed / expired 业务响应保留旧探测；步骤 1 `describeLookup` 不加 BLOCKED 分支。「不跳转」只指发送当下留在步骤 2，不是列表不可见：`conversation_list` 按现有有出站消息 peer 候选规则保留该失败出站行为「可重试的未送达请求会话」，行内仅短 `chat.failed`「未送达 / Not delivered」，不显示 accepted / 待接受 / 请求已发送，不新增长句 key；重进后短「未送达」气泡 + A 组 `blockedSendNotice` alert，可重试复用同一 failed 行，解除后进入 pending；本人拉黑由 `local_blocks` 隐藏，删除走既有本地删除。详见 C4 与 HTML C 区 spec card。
11. **弹窗焦点契约锁定**：E1 已演示初始 Cancel、Esc / Cancel 回焦、基本 Tab trap 与提交中焦点留 Cancel；系统返回与失败弹窗内 `role="alert"` 分支未在静态原型完整模拟。实现必须复用 `useDialogFocus`，不得为每个弹窗另写一套焦点逻辑。
12. **实现落点与真实设备验收**：本稿只定义视觉 / 文案 / 交互；`packages/ui/src/i18n.ts`、`ChatScreen.tsx`、`NewChatScreen.tsx`、`BlockedAccounts.tsx`、`RequestsScreen.tsx`、`AppTabs.tsx` 等实现与测试由后续评审通过的实现任务处理，本稿未改任何源码。真实 390 宽应用视口、IME、安全区、Android 48dp、正确 role / aria 关联与焦点管理、刷新 / 切换会话与真实 WebView 焦点留实现后的浏览器与设备验收。**读屏专项（含 TalkBack / VoiceOver 朗读）不作为本批验收项**，沿用现行不做专项口径，除非主 PM 另行批准。
13. **基线同步（P1-2，已完成）**：`docs/design/ui.md` 与 `docs/design/prototype.md` 的旧时长等待 / 旧拉黑文案已随 2026-12-25 举报简化文档批同步；本稿写作时按写域未改这两个文件，现状见 HTML G1 legacy-note。
14. **本人拉黑可见性（Rhea I3）与未决保护项**：沿用内核 effective blocked 可读性：本人拉黑 / 过期 own-block 页面只可能看到本人出站内容，不渲染任何对方入站气泡，未读与摘要预览暂不可读；解除并确认后完整双向历史（含入站气泡与未读）恢复。B1/B2 已按此修订，未新增任何文案 key；`block_cleanup_pending` 未解决时失败关闭，保护项仍留在已拉黑列表并可重试，不提前恢复或宣称已解除。

## 11. 改动声明

- 本交付新建 `docs/design/block-unblock-hifi-20261224.html` 与 `docs/design/block-unblock-hifi-20261224.md`；v4 按主 PM 指令仅同步本说明、HTML B1 异常保护态说明，以及 `docs/tech/block-unblock-redesign-20261224.md`、`docs/design/block-unblock-ui-brief-20261224.md` 的对应未决清理标记描述。
- 未修改任何源码、契约、服务端、内核、其他设计稿；未 commit / push；未构建、未装设备。
- 原型无外部网络资源，所有 CSS / JS / SVG 内联；仅使用仓库既有占位短地址（`KL1QYP…`）与合成图形。
