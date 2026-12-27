# 删除账号页分步骤分页重设计双语文案表

- 日期：2026-12-27
- 范围：删除账号页（`AccountDeletionPage`）四页向导：步骤条、每页标题、密码页提示、后果确认页、最终确认页与按钮文案；**不改变**订阅提示 sheet、进度、错误、完成阶段既有文案与口径。
- 对应规格：`docs/design/account-deletion-steps-20261227.md`
- 对应高保真：`docs/design/account-deletion-steps-20261227.html`
- 取代：`docs/design/account-deletion-flow-copy-20261227.md`（0.3.71 单页 3 步文案）

## 1. 新增键（6 个）

| Key | 中文（zh-Hans） | English（en） | 状态 | 用途 / 说明 |
| --- | --- | --- | --- | --- |
| `stepReview` | 确认删除后果 | Review before deleting | **新增** | 步骤 3 页面标题（第 3 页 H2）：范围摘要 + 后果清单 + 勾选 |
| `stepProgress` | `步骤 ${current} / ${total}` | `Step ${current} of ${total}` | **新增** | 顶部步骤条左侧文本；签名 `(current: number, total: number) => string`；本流程固定 `total = 4`，显示「步骤 2 / 4」/「Step 2 of 4」 |
| `next` | 下一步 | Next | **新增** | 第 1–3 页主按钮 |
| `previous` | 上一步 | Back | **新增** | 第 2–4 页次按钮；英文用 Back 保持按钮短小，区别于顶栏返回箭头（无文字） |
| `consequenceServer` | 服务端账号、会员与订阅绑定将被删除。／本机密钥、钱包、聊天与本地数据也将被删除，且不可恢复。 | The server account, membership and subscription binding will be deleted.／Keys, wallet, chats and local data on this device will also be deleted and can’t be restored. | **新增**（`string[]`，2 条） | 第 3 页服务端范围的 2 条范围后果；第 3 条共用既有 `consequenceSubscription` |
| `confirmTitleLocal` | 确认删除本机数据？ | Delete local data? | **新增** | 第 4 页本机范围标题；服务端范围继续复用既有 `confirmTitle` |

## 2. 改值键（3 个）

| Key | 中文（zh-Hans） | English（en） | 原值（0.3.71） | 说明 |
| --- | --- | --- | --- | --- |
| `stepVerify` | **输入密码** | **Enter password** | 输入密码并确认 / Enter password and confirm | 第 2 页只做密码输入，标题去掉「并确认」 |
| `passwordHint` | **输入密码后可继续。** | **Enter your password to continue.** | 需要输入密码，下方的删除按钮才会启用。/ Enter your password to enable the delete button below. | 第 2 页密码为空时的短提示；不再描述「下方的删除按钮」，改为「继续」 |
| `needAgree` | **勾选「我明白」后可继续。** | **Check “I understand” to continue.** | 还需完成：勾选「我明白」。/ Still needed: check “I understand”. | 第 3 页未勾选时的短提示；不再用「还需完成：」前缀 |

> 键名 `stepVerify` 保留（仍是第 2 页/验证步骤），仅改值；如实现倾向改名为 `stepPassword` 需同步类型、en/zh 与测试，本表按保留键名给出。

## 3. 不再使用的键（6 个）

以下键仅 0.3.71 单页 3 步方案使用；新四页向导不再渲染。**实现时从类型与 en/zh 中删除**（测试同步），避免留下死文案：

| Key | 原值（zh / en） | 被取代原因 |
| --- | --- | --- |
| `stepDelete` | 最终确认并删除 / Confirm and delete | 单页步骤 3 标题；新第 3 页改用 `stepReview`，第 4 页直接用问句标题 `confirmTitle` / `confirmTitleLocal` |
| `flowLocal` | 点击下方按钮后会弹出最终确认；确认后立即删除本机数据，期间不可返回。/ Tapping the button below opens a final confirmation… | 单页流程长说明；分页后由第 4 页独立确认与 `confirmBody` 承担 |
| `flowServer` | 点击下方按钮后先提示是否管理订阅；选择「不去」后再弹出最终确认…/ Tapping the button below first offers subscription management… | 同上；订阅分支由第 3 页主按钮触发既有 sheet 表达，不再用长段文字预告 |
| `needBoth` | 还需完成：输入密码并勾选「我明白」。/ Still needed: enter your password and check “I understand”. | 密码与勾选分属第 2、3 页，不存在两页同时缺条件的单条提示 |
| `needPassword` | 还需完成：输入密码。/ Still needed: enter your password. | 由改值后的 `passwordHint` 承担第 2 页空密码提示 |
| `ready` | 条件已满足，点击下方按钮继续。/ Ready. Tap the button below to continue. | 每页最多一个条件，满足后提示直接隐藏，不再显示「已满足」条（更安静） |

> 历史遗留未渲染键（`subWarning*`、`subManage*`、`subStoreGuide`、`subAfterDelete`、`cancelSubPromptIos/Android/StillAvailable`、`confirmDeleteAnyway`、`confirm` 等）保持现状，不在本次清理范围；`confirmTitle` 仍用于服务端第 4 页标题，`confirmBody(server)` 仍用于第 4 页正文。

## 4. 保留原文的既有键

| Key | 中文（zh-Hans） | English（en） | 位置 |
| --- | --- | --- | --- |
| `deleteTitle` | 删除账号 | Delete account | `SettingsScreen` 顶栏 H1（不改） |
| `choiceLegend` | 删除范围 | What to delete | 第 1 页 fieldset `legend.sr-only`；第 3/4 页范围摘要卡标签（可见） |
| `choiceLocal` / `choiceLocalNote` | 仅删除本机数据 / 保留服务端账号与会员 | Delete from this device only / Keeps your server account and membership | 第 1 页范围卡片 1；第 3/4 页摘要值 `choiceLocal` |
| `choiceServer` / `choiceServerNote` | 同时删除服务端账号 / 含会员与订阅绑定；删除前会提示管理订阅 | Also delete my server account / Includes membership and subscription binding; prompts to manage subscription first | 第 1 页范围卡片 2；第 3/4 页摘要值 `choiceServer` |
| `offlineNote` | 当前离线，仅可删除本机数据。 | Offline — only local deletion is available. | 第 1 页离线提示（标题下、卡片前），`role="status"` |
| `offlineServerChoiceNote` | 当前离线，联网后才能删除服务端账号。 | Offline — reconnect to delete the server account. | 第 1 页离线且选服务端卡片下方，`role="status"`；主按钮禁用时 `aria-describedby` 指向 |
| `passwordLabel` | 密码 | Password | 第 2 页密码字段 label |
| `passwordPlaceholder` | 密码 | Password | 第 2 页密码输入框 placeholder（沿用） |
| `required` | 必填 | Required | 第 2 页密码标签旁徽标（不用红色） |
| `consequences` | 本机密钥、钱包、聊天与本地数据将被删除。／此操作不可恢复，只能通过助记词重新导入。 | Keys, wallet, chats and local data on this device will be deleted.／This can’t be undone. The only way back is importing your recovery phrase. | 第 3 页本机范围后果 2 条 |
| `consequenceSubscription` | 删除不会取消商店自动续订；如需取消，请到 App Store / Google Play 操作。 | Deleting won’t cancel store auto-renewal; cancel it in the App Store or Google Play. | 第 3 页后果第 3 条（本机/服务端共用） |
| `understandLocal` / `understandServer` | 我明白本机数据删除后不可恢复，且不会取消自动续订。/ 我明白服务端账号删除后不可恢复，且不会取消自动续订。 | I understand local data can’t be restored and auto-renewal isn’t cancelled. / I understand server account deletion can’t be undone and doesn’t cancel auto-renewal. | 第 3 页勾选卡片文案（随范围切换） |
| `deleteLocal` / `deleteEverywhere` | 删除本机数据 / 删除账号 | Delete local data / Delete account | 第 4 页危险按钮文案（随 `submittedServer` 快照切换） |
| `confirmTitle` | 确认删除账号？ | Delete this account? | 第 4 页服务端范围标题（复用；由原底部 sheet 标题升级为页面 H2） |
| `confirmBody(server)` | false：本机数据将立即删除且不可恢复；服务端账号与会员保留。／true：服务端账号、会员与订阅绑定将被删除，且无法恢复。确认后会立即开始删除，期间不可返回。 | false：Local data will be erased now and can’t be restored. The server account and membership stay.／true：The server account, membership and subscription binding will be permanently deleted. Deletion starts immediately and you can’t go back. | 第 4 页确认正文（随 `submittedServer` 快照切换）；原文不改 |
| `cancel` | 取消 | Cancel | 第 1 页次按钮（离开删除页）；订阅提示 sheet 的关闭语义不变 |
| `cancelSubPromptTitle` / `cancelSubPromptBody` / `cancelSubPromptNow` / `cancelSubPromptLater` / `cancelSubPromptOpening` / `cancelSubPromptOpenFailed` / `cancelSubPromptRetry` / `cancelSubPromptUnavailable` / `cancelSubPromptOffline` | 见现有 `i18n.ts`，不改 | 见现有 `i18n.ts`，不改 | 第 3 页主按钮（服务端）触发的订阅提示 sheet；原样保留 |
| `errorNetwork` / `errorInvalid` / `errorGeneric` / `retryHint` 等表单错误与 `wrongPassword` | 见现有 `i18n.ts`，不改 | 见现有 `i18n.ts`，不改 | 第 2 页错误条：`formError + " " + retryHint`，`role="alert"` |
| `progressServerTitle` / `progressServerBody` / `progressLocalTitle` / `progressLocalOnlyTitle` / `progressLocalOnlyBody` / `progressSubscriptionNote` / `progressNote` | 见现有 `i18n.ts`，不改 | 见现有 `i18n.ts`，不改 | 进度页（结构不变） |
| `deleteErrorTitle` / `deleteErrorBody` / `deleteErrorOffline` / `deleteErrorTimeout` / `deleteErrorRetry` / `deleteErrorRetrying` | 见现有 `i18n.ts`，不改 | 见现有 `i18n.ts`，不改 | 错误页（结构不变） |
| `subWarningTitle` / `doneLocal` | 见现有 `i18n.ts`，不改 | 见现有 `i18n.ts`，不改 | 进度/错误页订阅提醒、本机完成页（结构不变） |

## 5. 每页文案与条件映射

| 页 | 固定文案 | 条件文案 | 按钮 |
| --- | --- | --- | --- |
| 1 | `stepProgress(1, 4)`；`stepScope`；`choice*`；`choiceLegend`（sr-only legend） | 离线：`offlineNote`；离线且 `wantServer`：`offlineServerChoiceNote` | 主 `next`；次 `cancel`；离线且服务端时主按钮禁用 |
| 2 | `stepProgress(2, 4)`；`stepVerify`；`passwordLabel`；`required`；`passwordPlaceholder` | `password.trim()` 为空且无 `formError`：`passwordHint`；有 `formError`：`formError + " " + retryHint`（错误条替换提示，均条件渲染） | 主 `next`（空密码禁用）；次 `previous` |
| 3 | `stepProgress(3, 4)`；`stepReview`；`choiceLegend` + `wantServer ? choiceServer : choiceLocal`；范围后果：`wantServer ? consequenceServer : consequences` + `consequenceSubscription`；`wantServer ? understandServer : understandLocal` | `!understood`：`needAgree` | 主 `next`（未勾选禁用；服务端范围点击先弹既有订阅提示 sheet）；次 `previous` |
| 4 | `stepProgress(4, 4)`；`submittedServer ? confirmTitle : confirmTitleLocal`；`choiceLegend` + `submittedServer ? choiceServer : choiceLocal`；`confirmBody(submittedServer)` | 无（前置条件已满足；不显示要求提示/错误条） | 主危险按钮 `submittedServer ? deleteEverywhere : deleteLocal`（`retrying` 时禁用）；次 `previous` |

> 范围真正变化（`wantServer` 改变）时 `handleScopeChange` 同时 `setUnderstood(false)`：第 3 页勾选需按新范围的 `understandLocal` / `understandServer` 文案重新确认；不清空密码、不弹提示。第 2 页提示与错误条条件渲染（不满足条件时不渲染节点），第 2 页输入框与主按钮、第 3 页 checkbox 与主按钮的 `aria-describedby` 只指向当前渲染的提示/错误节点。

### 5.1 第 3 页后果清单映射

| 范围 | 第 1 条 | 第 2 条 | 第 3 条 |
| --- | --- | --- | --- |
| 本机 `wantServer === false` | `consequences[0]`：本机密钥、钱包、聊天与本地数据将被删除。 | `consequences[1]`：此操作不可恢复，只能通过助记词重新导入。 | `consequenceSubscription` |
| 服务端 `wantServer === true` | `consequenceServer[0]`：服务端账号、会员与订阅绑定将被删除。 | `consequenceServer[1]`：本机密钥、钱包、聊天与本地数据也将被删除，且不可恢复。 | `consequenceSubscription` |

> 第 4 页 `confirmBody(submittedServer)` 已有独立正文（服务端：永久删除 + 立即开始 + 不可返回；本机：立即删除不可恢复 + 服务端保留）。两页分工：第 3 页列「删什么」，第 4 页说「确认后立即开始且不可返回」。

## 6. 读屏与视觉提示

| 位置 | 读屏 / 无障碍读法 | 视觉 |
| --- | --- | --- |
| 步骤条 | 进度文本 `stepProgress`（`id="keel-account-delete-wizard-progress"`）可读；4 段进度条 `ol aria-hidden="true"` 纯装饰 | 13/600 `--text-muted` 文本 + 4 段 4px 条：已到达 `--accent-ink`，未到达 `--line-strong` |
| 页面标题 | 每页唯一 H2（`id="keel-account-delete-wizard-title"`，`tabIndex={-1}`，`aria-describedby` 指向进度文本），`section aria-labelledby` 指向；进入/切页后程序聚焦并播报「标题，步骤 X / 4」 | 26/700 `--text`，`text-wrap: balance` |
| 第 1 页范围组 | `fieldset` 组名 `choiceLegend`（`legend.sr-only`）；卡片内部原生 radio + 标题/说明 | 既有 68px 单选卡片，选中 `--accent` 边 + `--accent-dim` 底 |
| 第 1 页离线提示 | `role="status"`；离线且服务端时主按钮 `aria-describedby` 指向 `offlineServerChoiceNote` | 14px/1.5 `--text-muted` + 16px 信息图标 |
| 第 2 页密码字段 | `label`「密码」；`required` 徽标是可见文本；输入 `aria-required="true"`；输入框 `aria-describedby` 条件化（错误 → error / 空密码 → hint / 非空无错误省略）；禁用主按钮 `aria-describedby` 指向当前渲染的 `password-hint` 或 `password-error` | 标签 + 淡青 `required` 徽标；52px 输入框；眼睛按钮 44px |
| 第 2/3 页提示 | `role="status" aria-live="polite" aria-atomic="true"`；条件满足后节点不渲染（卸载），不播报「已满足」 | 14px `--text-muted` + 16px 信息图标；无底色卡片 |
| 第 2 页错误条 | `role="alert"`；`formError + " " + retryHint`（`formError` 取自 `deletionErrorText`，如 `wrongPassword` / `errorInvalid` / `errorNetwork`） | `--danger-border` 边 + `--danger-bg-soft` 底 + `--danger-ink` 字 + 16px 警示图标 |
| 第 3 页范围摘要 | 普通只读文本，读作「删除范围：同时删除服务端账号」 | 12/600 灰标签 + 15/600 正文；`--surface` 卡片，`--line-strong` 边框（浅色约 1.71:1） |
| 第 3 页勾选 | `<label>` 包裹原生 checkbox + 完整「我明白…」；`aria-required="true"`；未勾选时 checkbox `aria-describedby` 指向 `keel-account-delete-review-requirement`，勾选后移除 | 整行 48px 卡片；选中 accent 边 + `--accent-dim` 底 |
| 第 3 页主按钮（服务端） | 普通按钮，点击后打开 `role="dialog" aria-modal="true"` 订阅提示 sheet；焦点管理不变 | Signal 主按钮「下一步」；sheet 既有样式 |
| 第 4 页 | 非 dialog，全页 `section`；标题问句；摘要与正文只读；默认焦点在 H2，不落危险按钮；危险按钮仅危险色 | 危险按钮 `--danger` / `--on-danger`，全宽 52px；次按钮「上一步」 |
| 订阅提示 sheet | 既有：`role="dialog" aria-modal="true"`、标题关联、焦点陷阱、关闭后回第 3 页主按钮 | 既有底部 sheet 样式不变 |

## 7. 文案约束

- 短句优先：每页最多 1 句提示（第 2 页空密码或错误二选一；第 3 页未勾选 1 句）；条件满足即不渲染（节点移除），不保留「已满足」说明。
- 第 4 页标题是问句（「确认删除账号？」/「确认删除本机数据？」），与自己页面的危险按钮动作一致；第 3 页用祈使短标题「确认删除后果 / Review before deleting」。
- 第 4 页服务端继续用 `confirmTitle`「确认删除账号？/ Delete this account?」；本机用新增 `confirmTitleLocal`「确认删除本机数据？/ Delete local data?」，不把仅删本机数据说成删账号。
- `consequenceServer` 明确服务端与本地两侧后果（服务端账号/会员/订阅绑定 + 本机密钥/钱包/聊天/本地数据不可恢复）；`consequenceSubscription` 继续提醒商店自动续订不随删除取消。
- 英文沿用弯引号 `“I understand”` 与弯撇号 `can’t`；中文用全角标点；不使用 emoji；不新增「跳过」「稍后」「返回」等按钮文案（向导只有 `next`/`previous`/`cancel` 与第 4 页危险动作）。
- 文案不写死行数或截断；中文标题 6–8 字，英文标题 ≤ 26 字符（最长 `Review before deleting` 22、`Choose what to delete` 21、`Delete this account?` 20、`Enter your password to continue.` 36 仅正文短句）。
