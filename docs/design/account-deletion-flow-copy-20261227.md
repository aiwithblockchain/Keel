# 删除账号页流程重设计双语文案表

> **已被取代（2026-12-27）**：本稿对应 0.3.71「单页编号 3 步」方案，用户真机反馈后已改为四页分步向导；现行文案表见 `docs/design/account-deletion-steps-copy-20261227.md`，本稿仅作历史基线保留。

- 日期：2026-12-27
- 范围：删除账号页（`AccountDeletionPage`）表单的流程步骤、密码必填说明与禁用原因提示；**不改变**后果、删除范围、订阅提示、最终确认、进度、错误与完成阶段既有文案。
- 对应规格：`docs/design/account-deletion-flow-20261227.md`
- 对应高保真：`docs/design/account-deletion-flow-20261227.html`

## 1. 新增 `account.*` 键（11 个）

| Key | 中文（zh-Hans） | English（en） | 状态 | 用途 / 说明 |
| --- | --- | --- | --- | --- |
| `stepScope` | 选择删除范围 | Choose what to delete | **新增** | 步骤 1 标题。与 `sr-only` 的 fieldset `choiceLegend`（「删除范围」/「What to delete」）分工：可见标题带步骤编号，读屏组名保持短 |
| `stepVerify` | 输入密码并确认 | Enter password and confirm | **新增** | 步骤 2 标题，概括密码 + 勾选两个必要条件 |
| `stepDelete` | 最终确认并删除 | Confirm and delete | **新增** | 步骤 3 标题，对应主按钮之后的最终确认与不可返回 |
| `required` | 必填 | Required | **新增** | 密码标签右侧徽标；不是错误提示，不用红色 |
| `passwordHint` | 需要输入密码，下方的删除按钮才会启用。 | Enter your password to enable the delete button below. | **新增** | 密码输入框正下方说明，`aria-describedby` 关联；直接回答用户反馈的困惑 |
| `flowLocal` | 点击下方按钮后会弹出最终确认；确认后立即删除本机数据，期间不可返回。 | Tapping the button below opens a final confirmation. Confirming deletes local data immediately; you can’t go back. | **新增** | 步骤 3 动态说明（本机范围）。说明还会有一层确认 + 不可返回，不新增任何操作 |
| `flowServer` | 点击下方按钮后先提示是否管理订阅；选择「不去」后再弹出最终确认，确认后立即开始删除账号，期间不可返回。 | Tapping the button below first offers subscription management; choose “Not now” to continue to a final confirmation. Confirming starts deleting your account immediately; you can’t go back. | **新增** | 步骤 3 动态说明（服务端范围）。明确「管理订阅」分支不会继续删除，只有「不去」才进入最终确认；与既有 `choiceServerNote` 及确认弹层「立即开始删除」口径一致 |
| `needBoth` | 还需完成：输入密码并勾选「我明白」。 | Still needed: enter your password and check “I understand”. | **新增** | 要求状态条：密码与勾选均未满足 |
| `needPassword` | 还需完成：输入密码。 | Still needed: enter your password. | **新增** | 要求状态条：已勾选但密码为空（含提交失败后密码被清空） |
| `needAgree` | 还需完成：勾选「我明白」。 | Still needed: check “I understand”. | **新增** | 要求状态条：已输密码但未勾选 |
| `ready` | 条件已满足，点击下方按钮继续。 | Ready. Tap the button below to continue. | **新增** | 要求状态条：两项齐备、主按钮可用；不承诺「立即删除」，点击后仍进入既有订阅提示 / 最终确认 |

### 1.1 状态条文案与条件映射

| 条件（`hasPassword = password.trim().length > 0`） | Key | 主按钮 |
| --- | --- | --- |
| `!hasPassword && !understood` | `needBoth` | 禁用 |
| `!hasPassword && understood` | `needPassword` | 禁用 |
| `hasPassword && !understood` | `needAgree` | 禁用 |
| `hasPassword && understood` | `ready` | 可用 |

> 状态条不随 `wantServer` 变化；切换删除范围只更新步骤 3 的 `flowServer` / `flowLocal` 与主按钮标签（既有 `deleteEverywhere` / `deleteLocal`）。

## 2. 受影响但保持原文的既有键

| Key | 中文（zh-Hans） | English（en） | 状态 | 位置 |
| --- | --- | --- | --- | --- |
| `deleteTitle` | 删除账号 | Delete account | 保留 | 页面标题（`SettingsScreen`） |
| `consequences` | 本机密钥、钱包、聊天与本地数据将被删除。 / 此操作不可恢复，只能通过助记词重新导入。 | Keys, wallet, chats and local data on this device will be deleted. / This can’t be undone. The only way back is importing your recovery phrase. | 保留 | 顶部后果列表 |
| `consequenceSubscription` | 删除不会取消商店自动续订；如需取消，请到 App Store / Google Play 操作。 | Deleting won’t cancel store auto-renewal; cancel it in the App Store or Google Play. | 保留 | 顶部后果列表第 3 条 |
| `offlineNote` | 当前离线，仅可删除本机数据。 | Offline — only local deletion is available. | 保留 | 离线提示（列表与步骤 1 之间） |
| `choiceLegend` | 删除范围 | What to delete | 保留 | fieldset `legend.sr-only` 无障碍组名 |
| `choiceLocal` / `choiceLocalNote` | 仅删除本机数据 / 保留服务端账号与会员 | Delete from this device only / Keeps your server account and membership | 保留 | 范围卡片 1 |
| `choiceServer` / `choiceServerNote` | 同时删除服务端账号 / 含会员与订阅绑定；删除前会提示管理订阅 | Also delete my server account / Includes membership and subscription binding; prompts to manage subscription first | 保留 | 范围卡片 2 |
| `offlineServerChoiceNote` | 当前离线，联网后才能删除服务端账号。 | Offline — reconnect to delete the server account. | 保留 | 离线且选服务端 |
| `passwordLabel` | 密码 | Password | 保留 | 密码字段 label；右侧新增 `required` 徽标 |
| `passwordPlaceholder` | 密码 | Password | 保留 | 输入框占位符 |
| `understandLocal` | 我明白本机数据删除后不可恢复，且不会取消自动续订。 | I understand local data can’t be restored and auto-renewal isn’t cancelled. | 保留 | 勾选卡片（本机） |
| `understandServer` | 我明白服务端账号删除后不可恢复，且不会取消自动续订。 | I understand server account deletion can’t be undone and doesn’t cancel auto-renewal. | 保留 | 勾选卡片（服务端） |
| `deleteLocal` / `deleteEverywhere` | 删除本机数据 / 删除账号 | Delete local data / Delete account | 保留 | 主按钮（随范围切换，禁用逻辑不变） |
| `cancel` | 取消 | Cancel | 保留 | 次按钮；sheet 取消按钮 |
| `formError` 系列（`errorNetwork` / `errorInvalid` / `errorGeneric`）与 `retryHint` | 见现有 `i18n.ts`，不改 | 见现有 `i18n.ts`，不改 | 保留 | 步骤 3 既有 `role="alert"` 错误条 |
| `confirmTitle` / `confirmBody(server)` / `confirm` | 见现有 `i18n.ts`，不改 | 见现有 `i18n.ts`，不改 | 保留 | 最终确认 sheet（含危险色「删除」） |
| `cancelSubPromptTitle` / `cancelSubPromptBody` / `cancelSubPromptNow` / `cancelSubPromptLater` / `cancelSubPromptOpening` / `cancelSubPromptOpenFailed` / `cancelSubPromptRetry` / `cancelSubPromptUnavailable` / `cancelSubPromptOffline` | 见现有 `i18n.ts`，不改 | 见现有 `i18n.ts`，不改 | 保留 | 服务端范围点击主按钮后的订阅提示 sheet |
| `progressServerTitle` / `progressServerBody` / `progressLocalTitle` / `progressLocalOnlyTitle` / `progressLocalOnlyBody` / `progressSubscriptionNote` / `progressNote` | 见现有 `i18n.ts`，不改 | 见现有 `i18n.ts`，不改 | 保留 | 进度页 |
| `deleteErrorTitle` / `deleteErrorBody` / `deleteErrorOffline` / `deleteErrorTimeout` / `deleteErrorRetry` / `deleteErrorRetrying` | 见现有 `i18n.ts`，不改 | 见现有 `i18n.ts`，不改 | 保留 | 未完成页 |
| `subWarningTitle` / `doneLocal` | 见现有 `i18n.ts`，不改 | 见现有 `i18n.ts`，不改 | 保留 | 进度/未完成页订阅提醒、完成 |

## 3. 读屏与视觉提示

| 位置 | 读屏 / 无障碍读法 | 视觉 |
| --- | --- | --- |
| 步骤标题 | `h2` + `section aria-labelledby`，序号 1/2/3 与标题间有显式空格，读作「1 选择删除范围」等 | 24px 序号圆 + 16px/600 标题 |
| 步骤 1 范围组 | fieldset 组名 `choiceLegend`（删除范围 / What to delete） | 两张既有 68px 单选卡片 |
| 密码字段 | `label`「密码」；必填徽标「必填」是可见文本；输入框 `aria-required="true"`，`aria-describedby` 指向提示 | 标签 + 淡青必填徽标 + `passwordHint` 13px 灰字 |
| 勾选确认 | `<label>` 包裹原生 checkbox + 完整「我明白…」文案，`aria-required="true"` | 整行卡片；选中后原生勾选 + accent 描边 + `--accent-dim` 淡底 |
| 步骤 3 流程说明 | 普通段落，随范围切换文本 | 14px/1.55 灰字，位于标题与要求状态条之间 |
| 要求状态条 | `role="status" aria-live="polite" aria-atomic="true"`，文本变化时播报一次；未满足时主按钮 `aria-describedby` 指向它，满足后移除关联（避免聚焦按钮时自指「点击下方按钮继续」） | 未满足：中性信息图标 + 高对比正文；满足：对勾图标 + `--accent-ink` 字 + `--accent-dim` 底 |
| 主按钮 | 禁用时 `disabled`，文案为 `deleteLocal` / `deleteEverywhere` | 禁用态沿用既有 0.45 透明度；可用态 Signal 底；上方状态条解释原因 |
| 两张 sheet | 不变：`role="dialog" aria-modal="true"`、标题关联、默认焦点取消按钮、关闭后焦点回主按钮 | 不变 |

## 4. 文案约束

- 新增中文均为短句；英文使用弯引号 `“I understand”` 与弯撇号 `can’t`，与既有英文文案一致。
- 状态条文案不出现「错误」「失败」字样：未满足只是待完成条件，不是错误。
- 步骤 3 说明明确「管理订阅」分支不会继续删除、只有选择「不去」才会进入最终确认，并写明最终确认后开始删除与期间不可返回；不暗示点击主按钮就会立即删除。
- `ready` 不写「可以删除」或「删除将立即开始」，只写「条件已满足，点击下方按钮继续」。
- 不使用 emoji、不添加未列出的文案（如「跳过」「稍后」「返回上一步」一律不新增；流程仍是单页，不引入向导分支）。
- 不写死行数或截断；中文标题 6–7 字，英文标题不超过 29 字符（单词边界自然换行）。

## 5. 不修改的关联文案

- 删除范围卡片、后果列表、离线提示、确认 sheet、订阅提示 sheet、进度/错误/完成阶段文案：全部保持 2026-12-22 Bug 4 版本。
- `exportSecret`（导出恢复短语）、`settings` 其他分组、首启、锁定、登录页文案：不改。
- `AccountDeletionGate` 恢复密码字段的既有文案：不改。
- 旧键 `subWarningBody`、`subManage*`、`subAfterDelete`、`confirmDeleteAnyway`、`cancelSubPromptIos/Android/StillAvailable` 等保留定义且不渲染，沿用上次整改结论。
