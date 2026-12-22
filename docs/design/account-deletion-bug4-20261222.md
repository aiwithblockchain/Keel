# Keel · 删除账号页交互整改（Bug 4，2026-12-22）

> **状态**：共享 UI 已按本方案实现（`packages/ui/src/AccountDeletionPage.tsx`、`packages/ui/src/styles.css`、`packages/ui/src/i18n.ts`、`packages/ui/test/accountDeletion.test.ts`）；`account.*` 精简文案已落稿。定向测试 `node --test test/accountDeletion.test.ts` **27/27 通过**，`npm run typecheck -w @keel/ui` 通过；已按 Vera 设计评审回填 P2-1（确认弹层点击遮罩关闭，不执行删除）与 P2-2（确认删除按钮危险色 `--danger`/`--on-danger`，仅用于最终确认删除按钮），测试断言已补；bob/Rhea 代码评审已 PASS，待 Vera 复核回执。本轮仅设计/文档/共享 UI 修改/定向单测/评审，**不构建安装包、不装设备、不做设备验收**。配套旧交互基线见 `docs/design/subscription-delete-data-ux-20261221.md` 与 `docs/design/subscription-delete-progress-hifi-20261221.html`；本文件只覆盖删除账号表单与订阅提示交互，不改变 Stage③ 进度/错误/完成裁决。

---

## 1. 背景与用户反馈

用户对现有删除账号页提出 4 点强反馈：

1. **文案冗长**：页面堆叠大段后果、订阅说明、双平台商店路径、二次确认警告等，关键信息被淹没。
2. **删除范围选项过小**：原「仅本机 / 含服务端」两个选项视觉层级弱，用户称像看不清的「switch」。
3. **管理订阅提示位置错误**：选择「同时删除服务端账号」后，页面常驻订阅管理卡/切换即弹提示，打断选择流程；用户要求**只在点击底部真正删除按钮时**弹简单提示。
4. **流程控制**：点击删除按钮弹出提示后，用户选「管理订阅」应**停止安全删除流程**并跳转系统订阅管理；选「不去」则回到原删除流程（继续最终确认与安全门禁）。安全门禁（密码、确认勾选、最终确认、进度/错误期间返回拦截）不得削弱。

设计目标：把表单收敛为「少量关键说明 + 两个一眼可辨的大号单选卡片 + 密码 + 确认勾选 + 删除/取消」，把订阅提醒变为删除前最后一次轻量分流，且不新增取消订阅 API、不改变既有删除状态机与失败关闭语义。

---

## 2. 整改前后对照

| 区域 | 整改前（2026-12-21 基线） | 整改后（2026-12-22 Bug 4） |
|---|---|---|
| 顶部说明 | 多段后果 + 常驻订阅说明卡片（`account-sub-card`）+ 双平台长路径 | `consequences` 三条短句（本机删除内容 / 不可恢复 / 不取消自动续订）；无独立订阅卡片、无商店路径 |
| 删除范围 | 小尺寸原生 radio 行，说明字多、对比弱 | 两张整行可点卡片（min-height 68px、圆角 14px、15px/600 标题 + 12px 副说明），26px 自定义单选圈，选中态 accent 描边 + 淡底 |
| 切换范围 | 切到「同时删除服务端账号」即弹订阅提示/显示管理卡 | **仅 `setWantServer(server)`**，绝不打开任何提示 |
| 删除按钮点击 | 仅打开最终确认，管理订阅入口在页面常驻 | 本地范围 → 直接最终确认；服务端范围 → **先弹简单订阅提示**，再按用户选择分流 |
| 订阅提示弹窗 | 长文案含 iOS/Android 路径与「删除后仍可取消」长说明 | 标题 + 一句说明 + 可选错误行 + 两个按钮（管理订阅 / 不去） |
| 最终确认 sheet | 含独立警告卡、`confirmDeleteAnyway`、`subAfterDelete` 与长路径 | 标题 + 范围标签 + 一句 `confirmBody(server)` + 删除/取消；不再重复订阅管理或长路径 |
| 进度/错误提醒 | 大段订阅提醒（含商店名/路径） | 仅 `subWarningTitle` + `progressSubscriptionNote`（删除未取消自动续订的简短提示） |

---

## 3. 页面结构与视觉规格

### 3.1 表单（从上到下）

```text
┌────────────────────────────────────────────┐
│ 删除账号（页面标题，既有）                  │
│                                            │
│ • 本机密钥、钱包、聊天与本地数据将被删除。   │
│ • 此操作不可恢复，只能通过助记词重新导入。   │
│ • 删除不会取消商店自动续订；如需取消，请到   │
│   App Store / Google Play 操作。           │
│                                            │
│ [离线提示（仅离线）]                        │
│                                            │
│ 删除范围                                    │
│ ┌────────────────────────────────────────┐ │
│ │ (●)  仅删除本机数据                     │ │
│ │      保留服务端账号与会员               │ │
│ └────────────────────────────────────────┘ │
│ ┌────────────────────────────────────────┐ │
│ │ ( )  同时删除服务端账号                 │ │
│ │      含会员与订阅绑定；删除前会提示管理  │ │
│ │      订阅                               │ │
│ └────────────────────────────────────────┘ │
│ [离线且选服务端：当前离线，联网后才能删除服务端账号。] │
│                                            │
│ 密码                                       │
│ [ 密码输入框                              ] │
│                                            │
│ ☐ 我明白……（随删除范围切换文案）           │
│                                            │
│ [ 删除本机数据 / 删除账号（主按钮） ]       │
│ [ 取消（次按钮） ]                          │
└────────────────────────────────────────────┘
```

- 顶部说明区为无卡片列表，14px、行距与既有 `.account-consequences` 一致；只保留三条关键信息，不在表单常驻商店路径或管理订阅按钮。
- 删除范围 `fieldset.account-choice`：无外框，legend 12px/600 muted；两个选项为纵向排列的整行卡片。
- 选项卡片 `.account-radio`：
  - `min-height: 68px`（iOS ≥44pt、Android ≥48dp 要求之上）；`padding: 14px 16px`；`gap: 12px`；`border: 1.5px solid var(--line)`；`border-radius: 14px`；`background: var(--surface)`；整张卡片可点击（label 包裹原生 radio）。
  - 单选圈：26×26px 自定义圆圈，2px `--line-strong` 描边，checked 时 `--accent` 描边 + 内部 14px 圆点；`:focus-visible` 显示 2px `--focus-ring` 外环；`padding: 0` 覆盖全局 input 规则。
  - 选中态 `.account-radio.selected`：`border-color: var(--accent)`、`background: var(--accent-dim)`，与单选圈双重指示（不只靠颜色）。
  - 标题 15px/600、`--text`；副说明 `.hint` 12px/1.4、`--text-muted`；不设 `ellipsis`，允许自然换行。
- 离线提示为 `role="status"` 的短句：离线统一提示仅可删本机；离线且选服务端时追加短句，不自动切换用户选择、不阻断点击（提交路径仍失败关闭）。
- 密码、确认勾选、删除/取消按钮保持原有顺序与禁用逻辑；确认勾选文案随删除范围变化。
- 底部操作区沿用 `settings-actions page-actions`；删除按钮在密码非空且勾选前 `disabled`，取消按钮始终可用。

### 3.2 最终确认 sheet（既有安全门禁保留、文案精简）

- `role="dialog" aria-modal="true"`，标题 `confirmTitle`。
- 范围标签：`submittedServer ? deleteEverywhere : deleteLocal`，明确本次确认针对点击删除按钮时的范围快照。
- 正文：`confirmBody(submittedServer)` 单句；不含旧警告卡、`confirmDeleteAnyway`、`subAfterDelete`、商店路径或管理订阅入口。
- 按钮：主按钮 `confirm`（删除，危险色）；次按钮 `cancel`（取消）关闭并回到表单，焦点还给删除按钮。**默认焦点落在取消按钮**（`useDialogFocus(..., ".account-confirm-cancel")`），避免危险操作默认获焦。
- 点击遮罩/系统返回/Esc 关闭确认 sheet；**不执行删除**。

### 3.3 订阅提示 sheet（仅点击服务端范围删除按钮时）

- 标题：`cancelSubPromptTitle`；正文：`cancelSubPromptBody`；可选错误行 `role="alert"`。
- 按钮：
  - 主按钮「管理订阅」`cancelSubPromptNow`：打开中显示 `cancelSubPromptOpening`（disabled）；失败显示 `cancelSubPromptOpenFailed` 且主按钮变为 `cancelSubPromptRetry`（可重试）；离线/无平台能力时显示对应短错误并禁用主按钮（`!online || !platform.purchases`）。
  - 次按钮「不去」`cancelSubPromptLater`：打开中 disabled；点击后关闭提示并进入既有最终确认 sheet（**不直接删除**）。
- 弹层可点击遮罩关闭、Esc/系统返回关闭，均等价于回到表单（不删除、不打开确认、不回退范围）；关闭后焦点归还删除按钮。
- 弹窗内**不展示** iOS/Android 商店操作路径，也不显示「删除后仍可取消」长段说明；`cancelSubPromptIos/Android/StillAvailable` 等旧键保留在 i18n 中但不再渲染，避免与既有键表冲突。

---

## 4. 交互状态机（点击删除按钮才有订阅提示）

```text
表单（选择范围 ⇄ 不弹任何提示）
        │ 密码非空 且 已勾选「我明白」
        ▼
点击底部删除按钮
   ├─ 本地范围 ─────────────────────────────► 最终确认 sheet
   │                                            ├─ 取消/遮罩/返回 → 表单
   │                                            └─ 确认 → 既有两阶段删除流程
   └─ 服务端范围 ─► 订阅提示 sheet
                    ├─ 管理订阅（成功）→ 关闭提示，停在表单；不打开确认、不删除
                    ├─ 管理订阅（失败/离线/不可用）→ 留在提示并显示短错误/可重试
                    ├─ 不去 → 关闭提示 → 最终确认 sheet
                    │                         ├─ 取消/遮罩/返回 → 表单
                    │                         └─ 确认 → 既有两阶段删除流程
                    └─ 遮罩/返回/Esc → 关闭提示回表单，不删除
```

关键约束：

1. `handleScopeChange(server)` 只做 `setWantServer(server)`；**切换范围绝不打开订阅提示**，页面无常驻管理订阅入口。
2. 订阅提示唯一入口是 `handleDeleteClick()` 中 `wantServer === true` 分支；密码输入框 Enter 与删除按钮点击共用该处理。
3. 「管理订阅」复用既有桥 `openMembershipManagement({ purchases: platform.purchases })`（内部走 `purchases.manageSubscriptions()`）；**不新增取消订阅/购买/恢复 API**。成功解析后关闭提示并停止删除流程；失败保持提示。
4. 「不去」调用 `continueAfterCancelPrompt()` → 关闭提示并 `openConfirm()` → 最终确认；确认前不提交删除。
5. 既有门禁不变：密码非空、确认勾选、删除按钮 disabled、最终确认 sheet、范围快照 `submittedServer`、`retrySubmit` / 关闭失败路径、进度/错误页拦截系统返回与遮罩关闭、`FLAG_SECURE`/后台/锁屏处理均保留。

---

## 5. 安全门禁核对（不削弱）

| 门禁 | 整改后行为 |
|---|---|
| 密码必填 | 空密码时删除按钮 disabled；`handleDeleteClick` 再次校验 `password.trim()` |
| 确认勾选 | 未勾选时删除按钮 disabled；`openConfirm`/`handleDeleteClick` 校验 `understood` |
| 最终确认 | 任何范围都经过确认 sheet；服务端范围需先过订阅提示「不去」后才到确认；确认 sheet 展示范围快照 |
| 范围不可偷换 | `submittedServer` 在点击删除按钮时锁定，确认期间切换不可达；本地 `openConfirm` 直接取当前 `wantServer` |
| 删除中不可返回 | 沿用既有 `phase === "progress" \| "error" \| "done"` 返回拦截 |
| 失败关闭 | 离线/无 purchases/打开失败不降级删除；离线选服务端仍显示提示与失败，不偷偷改本地删除 |
| 后台/锁屏/重试/恢复 | 沿用既有两阶段、状态轮询、`retrySubmit`、完成/失败恢复逻辑，未改 `accountDeletion.ts` 状态机 |
| 不新增隐式取消 | 不调用购买/恢复/取消 API；「管理订阅」仅跳转系统订阅管理界面 |

---

## 6. 文案精简（zh-Hans / en，已落稿）

> 仅修改 `packages/ui/src/i18n.ts` 中下列 `account.*` 现有键值；不新增键、不改其他区域/页面键。完整键表保持现有 `account.*` key 集合不变。已落稿并通过定向测试/typecheck。

| 键 | 中文（拟稿） | English（拟稿） |
|---|---|---|
| `consequences` | `本机密钥、钱包、聊天与本地数据将被删除。` / `此操作不可恢复，只能通过助记词重新导入。` | Keys, wallet, chats and local data on this device will be deleted. / This can’t be undone. The only way back is importing your recovery phrase. |
| `consequenceSubscription` | 删除不会取消商店自动续订；如需取消，请到 App Store / Google Play 操作。 | Deleting won’t cancel store auto-renewal; cancel it in the App Store or Google Play. |
| `choiceLocal` | 仅删除本机数据 | Delete from this device only |
| `choiceLocalNote` | 保留服务端账号与会员 | Keeps your server account and membership |
| `choiceServer` | 同时删除服务端账号 | Also delete my server account |
| `choiceServerNote` | 含会员与订阅绑定；删除前会提示管理订阅 | Includes membership and subscription binding; prompts to manage subscription first |
| `offlineNote` | 当前离线，仅可删除本机数据。 | Offline — only local deletion is available. |
| `offlineServerChoiceNote` | 当前离线，联网后才能删除服务端账号。 | Offline — reconnect to delete the server account. |
| `understandLocal` | 我明白本机数据删除后不可恢复，且不会取消自动续订。 | I understand local data can’t be restored and auto-renewal isn’t cancelled. |
| `understandServer` | 我明白服务端账号删除后不可恢复，且不会取消自动续订。 | I understand server account deletion can’t be undone and doesn’t cancel auto-renewal. |
| `deleteLocal` | 删除本机数据 | Delete local data |
| `deleteEverywhere` | 删除账号 | Delete account |
| `confirmBody(false)` | 本机数据将立即删除且不可恢复；服务端账号与会员保留。 | Local data will be erased now and can’t be restored. The server account and membership stay. |
| `confirmBody(true)` | 服务端账号、会员与订阅绑定将被删除，且无法恢复。确认后会立即开始删除，期间不可返回。 | The server account, membership and subscription binding will be permanently deleted. Deletion starts immediately and you can’t go back. |
| `cancelSubPromptTitle` | 要管理订阅吗？ | Manage your subscription first? |
| `cancelSubPromptBody` | 删除账号不会取消自动续订。你可以先前往系统订阅管理取消。 | Deleting your account won’t cancel auto-renewal. You can manage or cancel it in the system subscription settings first. |
| `cancelSubPromptNow` | 管理订阅 | Manage subscription |
| `cancelSubPromptLater` | 不去 | Not now |
| `cancelSubPromptOpening` | 正在打开… | Opening… |
| `cancelSubPromptOpenFailed` | 无法打开订阅管理，请在系统设置中取消。 | Couldn’t open subscription settings. Cancel in your system settings. |
| `cancelSubPromptRetry` | 重试 | Try again |
| `cancelSubPromptUnavailable` | 此设备无法打开订阅管理，请在系统设置中取消。 | Subscription settings can’t be opened on this device. Cancel in your system settings. |
| `cancelSubPromptOffline` | 当前离线，无法打开订阅管理。 | You’re offline and subscription settings can’t be opened. |
| `progressSubscriptionNote` | 未取消的自动续订仍会继续扣费，请在商店中取消。 | Any uncancelled auto-renewal keeps charging; cancel it in the store. |

旧键 `subWarningBody`、`subManage`/`subManageFailed`/`subStoreGuide`、`subAfterDelete`、`confirmDeleteAnyway`、`cancelSubPromptIos/Android/StillAvailable` 等保留定义但不渲染，避免与现有测试键集合/其他流程冲突；后续统一清理另列技术债。

---

## 7. 无障碍与响应式

- 删除范围为 `fieldset` + `legend` + 原生 radio（同一 `name`），label 整卡可点；Tab 可在两个选项、密码、勾选、按钮间顺序移动；`focus-visible` 使用 `--focus-ring`。最终确认弹层默认聚焦「取消」（`.account-confirm-cancel`），不默认聚焦危险删除按钮。
- 订阅提示与最终确认均为 `role="dialog" aria-modal="true"` + `aria-labelledby`，`useDialogFocus` 管理初始焦点/焦点陷阱/Esc；关闭后焦点回到删除按钮。
- 主/次按钮热区满足 iOS ≥44pt、Android ≥48dp；删除按钮禁用态仍可被读屏识别（`disabled`）。
- 动效仅 0.15s 边框/底色与 0.12s 单选点过渡；`prefers-reduced-motion` 下沿用既有全局降级。
- 浅深色全部使用语义 token（`--surface`、`--accent`、`--accent-dim`、`--line`、`--text`、`--text-muted`），无硬编码色值。
- 中英文完整；副说明允许换行，360px 窄屏不溢出；自定义单选圈 26px 固定不随文字缩放压缩。

---

## 8. 测试与验收（定向单测/typecheck）

已更新 `packages/ui/test/accountDeletion.test.ts` 覆盖：

1. 表单无 `account-sub-card`/`account-manage`/`subManage`/`subWarningBody`/`subAfterDelete` 渲染；无实时风险订阅卡。
2. `handleScopeChange` 仅 `setWantServer`；切换范围不打开提示。
3. 点击底部删除按钮才触发服务端订阅提示；本地范围直接 `openConfirm()`；Enter 与按钮共用 `handleDeleteClick`。
4. 订阅提示「管理订阅」调用 `openMembershipManagement({ purchases: platform.purchases })`，成功关闭回表单且不开最终确认；失败显示 `openFailed` 与重试；离线/不可用对应短错误并禁用主按钮。
5. 「不去」调用 `continueAfterCancelPrompt` → `openConfirm()`，确认后 `submittedServer` 锁定。
6. 最终确认 sheet 无 `confirmDeleteAnyway`/`subAfterDelete`/订阅管理入口；安全门禁（密码/勾选/disabled/返回拦截/useDialogFocus）断言保留；新增默认焦点在取消按钮（`.account-confirm-cancel`）断言。
7. 新文案短句、中英文对称、无长商店路径；两个单选卡片 68px/26px/选中态/焦点环 CSS 断言。
8. 旧测试中仅保留既有状态机、两阶段轮询、错误分类、Stage③ 行为断言；修改 `accountDeletion.ts` 以外逻辑未改。
9. 已验证：`node --test test/accountDeletion.test.ts` 27/27 通过；`npm run typecheck -w @keel/ui` 通过；不跑构建/安装/设备验收。

---

## 9. 改动文件与边界

- 共享 UI：`packages/ui/src/AccountDeletionPage.tsx`、`packages/ui/src/styles.css`。
- 测试：`packages/ui/test/accountDeletion.test.ts`。
- `packages/ui/src/i18n.ts`（仅 `account.*` 现有键值已落稿；未改其他区域/键）。
- 不改：`accountDeletion.ts`、`membershipPurchase.ts`、购买/恢复/订阅 API、其他页面与设计文档、安装包/设备配置。
- 评审：设计评审由 Vera；代码评审由主 PM 协调 bob/Rhea。评审后停手待命，不构建安装包、不操作设备。
