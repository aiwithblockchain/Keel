# 删除账号页流程重设计规格（AccountDeletionPage）

> **已被取代（2026-12-27）**：0.3.71 真机反馈认为本稿「单页编号 3 步」信息罗列、文字过多，用户要求改为分步骤分页。本稿仅作历史基线保留；现行设计见 `docs/design/account-deletion-steps-20261227.md`（四页分步向导，最终确认独立第 4 页）。

- 状态：设计评审 PASS（Vera 2026-12-27，P0 0 / P1 0；P2-1 与 P3 已回填，待用户确认）
- 日期：2026-12-27
- 作者：Steven（UI/UX 设计）
- 关联文件：
  - 高保真原型：`docs/design/account-deletion-flow-20261227.html`
  - 双语文案表：`docs/design/account-deletion-flow-copy-20261227.md`
  - 上次整改稿：`docs/design/account-deletion-bug4-20261222.md`
- 写入范围：设计稿仅新增 `docs/design/account-deletion-flow-20261227*` 三个文件；**本稿未改任何实现代码**。后续实现需主 PM 放行共享 UI 写入窗口，且只改 `packages/ui/src/AccountDeletionPage.tsx`、`packages/ui/src/styles.css`、`packages/ui/src/i18n.ts`、`packages/ui/test/accountDeletion.test.ts`；不改 `accountDeletion.ts` 状态机、`KeelApp.tsx` 接线、契约或壳文件。

## 0. 背景与问题

用户 0.3.70 实测反馈：删除账号页有密码输入框，但不知道「必须输入密码，底部【删除账号】按钮才会变为可用」；整条删除流程（输入密码 → 勾选 → 点击 → 服务端范围先弹订阅提示 → 最终确认 → 进度 → 完成）没有在页面上说清。

现状（`packages/ui/src/AccountDeletionPage.tsx`）：

| 位置 | 现状 | 问题 |
|---|---|---|
| 第 743–763 行 | 密码字段只有 `passwordLabel`（「密码」）与占位符，无任何说明 | 看不出密码是启用删除按钮的必要条件 |
| 第 765–776 行 | 勾选「我明白…」只有裸 checkbox + 17px 文案，无卡片/必填提示 | 第二个必要条件不醒目，点击热区不足 44px |
| 第 786–796 行 | 主按钮 `disabled={!password.trim() \|\| !understood \|\| retrying}`，禁用时页面无任何提示 | 用户看到灰按钮，不知道还差什么 |
| 表单整体 | 后果列表 → 范围卡片 → 密码 → 勾选 → 按钮平铺 | 没有步骤感；点击之后会发生什么（订阅提示 / 最终确认 / 不可返回）只能靠猜 |
| 第 799–901 行 | 最终确认 sheet、服务端订阅提示 sheet 与后续阶段 | 交互完整，但入口前没有预告 |

## 1. 设计目标

1. **流程可见**：把表单改成编号的 3 步，让用户在同一页看懂「选范围 → 输密码并勾选 → 最终确认并删除」；第 3 步用一句动态说明预告点击后的分支（服务端范围先提示管理订阅）与不可返回。
2. **必要条件可见**：密码标签带「必填」，输入框下方紧贴一句「需要输入密码，下方的删除按钮才会启用。」；勾选确认项升级为与范围卡片同语言的整行可点卡片。
3. **禁用原因可见**：主按钮正上方新增 `role="status"` 的要求提示条，随输入实时变化，明确写出还差密码、还差勾选、两者都差，或「条件已满足」；禁用态本身、禁用表达式与所有校验逻辑原样保留。
4. **克制、不重复 Bug 4 的教训**：不新增长段后果、不恢复常驻订阅管理卡、不把流程说明做成大段文字；新增文案总量控制在 2 句流程说明 + 1 句密码提示 + 1 行动态要求提示，其余靠编号与视觉层级表达。
5. **零门禁回归**：密码必填、确认勾选、最终确认 sheet、服务端订阅提示、进度/错误/完成期间返回拦截、失败关闭与既有焦点管理全部不变。

### 1.1 取舍说明

- **不改成多页向导**：拆页会增加步骤与状态，也容易让人中途退出；在单页里用编号分区即可看见全程。
- **不把 `disabled` 换成 `aria-disabled` 假启用**：点击禁用按钮时再弹错的模式会改变门禁语义、触碰既有测试与无障碍预期；保留原生 `disabled`，用紧邻按钮的实时要求提示解释原因。
- **不把要求提示做成 toast 或弹窗**：一次性提示容易被错过；常驻在按钮上方的状态条在用户滚动到按钮时始终可见，并随输入即时更新。
- **不改两张安全 sheet 的结构**：订阅提示与最终确认已经过评审；本次只在其前增加流程预告，sheet 本身不动。

## 2. 设计概念：编号三步，条件即时可见

页面不再是一串平铺字段，而是从「阅读后果」自然进入三段流程。每段用 24px 序号圆 + 16px 标题开头，视觉锚点只有一个体系（序号圆 + 要求状态条），其余保持安静。

```text
┌────────────────────────────────────────────┐
│ [<]            删除账号                    │  ← 既有页面标题（SettingsScreen）
├────────────────────────────────────────────┤
│ • 本机密钥、钱包、聊天与本地数据将被删除。   │  ← 既有 consequences，不变
│ • 此操作不可恢复，只能通过助记词重新导入。   │
│ • 删除不会取消商店自动续订；如需取消，请到   │
│   App Store / Google Play 操作。           │
│                                            │
│ [离线提示（仅离线，既有）]                  │
│                                            │
│ ① 选择删除范围                              │  ← 16/600，序号圆 24
│ ┌────────────────────────────────────────┐ │
│ │ (●)  仅删除本机数据                     │ │  ← 既有范围卡片，不变
│ │      保留服务端账号与会员               │ │
│ └────────────────────────────────────────┘ │
│ ┌────────────────────────────────────────┐ │
│ │ ( )  同时删除服务端账号                 │ │
│ │      含会员与订阅绑定；删除前会提示管理  │ │
│ │      订阅                               │ │
│ └────────────────────────────────────────┘ │
│ [离线且选服务端：既有短句]                  │
│                                            │
│ ② 输入密码并确认                            │
│ 密码  [必填]                                │  ← 标签行 + 必填徽标
│ [ 密码输入框              ][眼]            │  ← 既有 PasswordInput
│ 需要输入密码，下方的删除按钮才会启用。       │  ← 新增密码提示，紧贴输入框
│ ┌────────────────────────────────────────┐ │
│ │ ☐ 我明白服务端账号删除后不可恢复，且不会  │ │  ← 勾选确认升级为卡片
│ │   取消自动续订。                         │ │
│ └────────────────────────────────────────┘ │
│                                            │
│ ③ 最终确认并删除                            │
│ 点击下方按钮后先提示是否管理订阅；选择    │  ← 动态 flowServer / flowLocal
│ 「不去」后再弹出最终确认，确认后立即开始  │
│ 删除账号，期间不可返回。                 │
│ [错误条（仅提交失败时，既有 lock-error）]     │
│ ℹ 还需完成：输入密码，并勾选「我明白」。       │  ← 要求状态条，实时更新
│ [          删除账号（禁用→可用）         ]  │  ← 既有按钮，禁用逻辑不变
│ [                 取消                 ]  │
└────────────────────────────────────────────┘
```

### 2.1 表单从上到下

1. **后果列表**：`ul.account-consequences` 与 `consequenceSubscription` 原样保留、原位置不变。
2. **离线提示**：原有 `role="status"` 短句保留在列表与步骤 1 之间；新增 `.account-offline-note` 仅补 `margin-top: 12px`，文案不变。
3. **步骤 1「选择删除范围」**：
   - 新增 `section.account-flow-step` + `h2.account-step-heading`（编号 1）。
   - 原 `fieldset.account-choice` 与两张 `.account-radio` 卡片完全保留（68px、26px 单选圈、选中描边淡底、原生 radio、`handleScopeChange` 只 `setWantServer` 不变）。
   - `choiceLegend` 保留为 `legend.sr-only` 作为 fieldset 的无障碍名称，避免与可见步骤标题重复朗读；可见标题使用新键 `stepScope`。
4. **步骤 2「输入密码并确认」**：
   - 新增 `h2`（编号 2）。
   - 密码字段外层保留 `.field`；标签行改为 `.account-field-label`：`label`（`passwordLabel`）+ `span.account-required`（新键 `required`「必填」）。
   - `PasswordInput` 保留同一 id `keel-account-delete-password`、占位符、`autoComplete="off"`、`onKeyDown` Enter 逻辑与眼睛按钮；新增 `aria-required="true"` 与 `aria-describedby="keel-account-delete-password-hint"`。
   - 输入框下方新增 `p#keel-account-delete-password-hint.hint.account-password-hint`，文案 `passwordHint`。
   - 勾选确认项原 `<label className="account-understand">` 升级为卡片：`className={`account-understand${understood ? " checked" : ""}`}`，仍由 label 包裹原生 checkbox，文案仍按范围切换 `understandServer` / `understandLocal`；新增 `aria-required="true"`。不新增自定义勾选图形。
5. **步骤 3「最终确认并删除」**：
   - 新增 `h2`（编号 3）。
   - 动态流程说明 `p.account-flow-note`：`wantServer ? t.account.flowServer : t.account.flowLocal`，随范围切换立即更新（不打开任何弹层）。
   - 既有 `formError`（`p.lock-error` `role="alert"` + `retryHint`）保留在此处、要求状态条之上；位置与行为不变。
   - 新增要求状态条 `p#keel-account-delete-status.account-requirement`（必要时 `.ready`），`role="status" aria-live="polite" aria-atomic="true"`，由 `hasPassword` 与 `understood` 推导四态文案（见 §3）。
   - 既有 `.settings-actions.page-actions`、主按钮（`ref={deleteButtonRef}`、`onClick={handleDeleteClick}`、标签 `wantServer ? deleteEverywhere : deleteLocal`、`disabled={!password.trim() || !understood || retrying}`）与「取消」按钮原样保留；主按钮仅在未满足条件时新增 `aria-describedby="keel-account-delete-status"`，满足后移除该关联（避免读屏聚焦按钮时自指「点击下方按钮继续」）。
6. **两张安全 sheet**：`confirming` 与 `cancelPromptOpen` 分支的 JSX、文案、焦点、遮罩/返回行为全部不变（见 §5）。

### 2.2 三个新增视觉元素

| 元素 | 外观 | 作用 |
|---|---|---|
| 步骤标题 `.account-step-heading` | 24px 圆序号（`--accent-dim` 底、`--accent-border` 边、`--accent-ink` 12/700 数字，`tabular-nums`）+ 16px/600 `--text` 标题，间距 10px | 把「选择范围 / 输密码并确认 / 最终确认并删除」变成可扫读的 3 步；序号保留在读屏顺序里（不加 `aria-hidden`），序号 span 与标题文本间加 `{" "}` 显式空格，读作「1 选择删除范围」 |
| 勾选确认卡片 `.account-understand` | 整行 label 卡片：`min-height: 48px`、`padding: 12px 14px`、`1.5px solid var(--line-strong)`、圆角 14、`--surface` 底、17px/1.45 `--text`；checkbox 20×20 固定不压缩；选中 `.checked` 用 `--accent` 描边 + `--accent-dim` 淡底（与范围卡片一致），同时保留原生勾选标记 | 第二个必要条件不再是一行裸文字；热区达到 iOS 44pt / Android 48dp，选中状态不只靠颜色 |
| 要求状态条 `.account-requirement` | 16px 图标 + 14px/500 文案，`padding: 10px 12px`，圆角 12，未满足：`--surface` 底 + 1px `--line` 边 + `--text` 字 + 中性信息图标；满足 `.ready`：`--accent-dim` 底 + 1px `--accent-border` 边 + `--accent-ink` 字与对勾图标 | 直接回答「为什么按钮是灰的 / 现在能不能点」；形状（信息 vs 对勾）与文案同时变化，不只靠颜色 |

## 3. 要求状态矩阵（由现有 state 派生，不新增业务状态）

```ts
const hasPassword = password.trim().length > 0;
const canDelete = hasPassword && understood;
```

按钮 `disabled` 布尔表达式保持原样：`!password.trim() || !understood || retrying`；状态条只读取同一组条件，不参与提交判断。

| 范围 | 密码（trim 后） | 已勾选「我明白」 | 状态条文案 key | 文案（zh / en） | 主按钮 |
|---|---|---|---|---|---|
| 本机 / 服务端 | 空 | 否 | `needBoth` | 还需完成：输入密码并勾选「我明白」。 / Still needed: enter your password and check “I understand”. | 禁用（`aria-describedby` 指向状态条） |
| 本机 / 服务端 | 空 | 是 | `needPassword` | 还需完成：输入密码。 / Still needed: enter your password. | 禁用（同上） |
| 本机 / 服务端 | 非空 | 否 | `needAgree` | 还需完成：勾选「我明白」。 / Still needed: check “I understand”. | 禁用（同上） |
| 本机 / 服务端 | 非空 | 是 | `ready` | 条件已满足，点击下方按钮继续。 / Ready. Tap the button below to continue. | 可用（移除 `aria-describedby`，进入既有 `handleDeleteClick`） |

补充说明：

- 状态条文案不依赖 `wantServer`；切换删除范围不会触发状态条重复播报。只有第一次输入非空密码、清空密码、勾选/取消勾选时才切换。
- 提交失败回到表单时沿用既有逻辑：`setPassword("")` 清空密码、`formError` 显示既有错误；状态条随密码清空回到 `needBoth`（若勾选仍在，则为 `needPassword`），与错误条一致地指向「重新输入密码」。
- `retrying` 期间按钮仍禁用（既有），该瞬间页面通常已切到进度阶段；状态条仍按 `canDelete` 显示，不新增「处理中」文案。
- 状态条切换只改同一行的图标与文字，无动画；不固定高度，允许 200% 字号自然换行。

## 4. 状态与完整流程

```text
删除账号页
  │
  ├─ 1 选择删除范围：仅本机（默认）⇄ 同时删除服务端账号
  │      · 只更新 wantServer；不弹任何提示
  │      · 第 3 步流程说明与主按钮文案同步切换
  │
  ├─ 2 输入密码 + 勾选「我明白」
  │      · 密码空 → 必填徽标 + 密码提示 + 状态条 needBoth / needPassword
  │      · 已输密码未勾选 → 状态条 needAgree
  │      · 两者齐备 → 状态条 ready（对勾 + Signal 淡底），主按钮变为可用
  │      · Enter 与点击主按钮仍共用 handleDeleteClick（校验 password.trim() && understood）
  │
  └─ 3 点击主按钮
         ├─ 本机范围 ─────────────────────► 最终确认 sheet（confirm-local）
         │                                    ├─ 取消 / 遮罩 / 返回 / Esc → 回表单，焦点回主按钮
         │                                    └─ 删除（危险色）→ 既有两阶段删除
         └─ 服务端范围 ─► 订阅提示 sheet
                           ├─ 管理订阅成功 → 关闭提示、停在表单、不删除
                           ├─ 打开失败/离线/不可用 → 提示内短错误，可重试/禁用
                           ├─ 不去 → 最终确认 sheet（confirm-server）
                           │            ├─ 取消 / 遮罩 / 返回 / Esc → 回表单
                           │            └─ 删除（危险色）→ 既有两阶段删除
                           └─ 遮罩 / 返回 / Esc → 关闭提示回表单，不删除
                                         │
                                         ▼
                         进度页（服务端：等待服务器确认 → 擦除本地；
                                 本机：正在仅删除本机数据…）
                           · 保持应用打开并停留；期间不能返回/重新登录/订阅
                           · 失败 → 未完成页，仅「重试」检查状态（服务端恢复可能要求密码）
                           · 完成 → 既有 onDone 清场离开
```

- 第 3 步流程说明负责在点击前预告上述分支：
  - 本机：`flowLocal` —「点击下方按钮后会弹出最终确认；确认后立即删除本机数据，期间不可返回。」
  - 服务端：`flowServer` —「点击下方按钮后先提示是否管理订阅；选择「不去」后再弹出最终确认，确认后立即开始删除账号，期间不可返回。」
- 进度页、未完成页、`AccountDeletionGate` 全部不改；两个 sheet 的标题、正文、按钮、错误与焦点逻辑全部不改。高保真中附带展示这些状态，仅用于说明完整链路。

## 5. 安全门禁核对（不削弱）

| 门禁 | 本方案行为 | 验证方式 |
|---|---|---|
| 密码必填 | 按钮 `disabled` 表达式原样保留；`handleDeleteClick` 与 Enter 守卫原样保留；仅新增 `aria-required` 与说明文案 | 源码断言 `disabled={!password.trim() \|\| !understood \|\| retrying}` 与 `handleDeleteClick` 守卫不变 |
| 确认勾选 | 原生 checkbox 仍受控于 `understood`；未勾选按钮禁用、越权点击在 `handleDeleteClick` / 打开确认时被拒绝；新增卡片样式不改受控逻辑 | `handleDeleteClick`、`openConfirm` 守卫断言不变 |
| 范围不可偷换 | `handleScopeChange(server)` 仍只有 `setWantServer(server)`；流程说明与按钮文案随范围变化但不改变范围或弹层；`submittedServer` 快照不变 | 源码断言 `handleScopeChange` 函数体不变 |
| 最终确认 sheet | 结构、文案 `confirmTitle` / `confirmBody(submittedServer)` / `confirm` / `cancel`、危险色仅确认按钮、默认焦点在取消、遮罩/返回/ Esc 关闭不删除全部不变 | 既有 confirm 区块断言全部保留 |
| 服务端订阅提示 | 仍在点击主按钮且服务端范围时先弹；「管理订阅」才可跳商店管理，失败/离线/不可用不降级；「不去」后才进最终确认；不新增取消订阅 API | 既有 prompt 区块断言全部保留 |
| 进度/错误/完成返回拦截 | `backRef` 拦截 `phase === "progress" \| "error" \| "done"` 原样保留；弹层打开时返回先关弹层原样保留 | 既有 back/return 断言保留 |
| 失败关闭 | 离线选服务端不偷偷改本机；提交失败清空密码并显示既有 `formError`；`retrying` 期间按钮禁用；不改两阶段状态机与恢复逻辑 | 既有 `accountDeletion.ts` 状态机测试与提交/重试断言不变 |
| 后台/锁屏/焦点 | `useAppForeground`、`useDialogFocus`、关闭 sheet 后 `deleteButtonRef.current?.focus()` 全部不变；新元素不抢焦点、`aria-live` 仅播报要求文案 | 既有焦点断言保留 |

> 新增元素不引入任何新接口调用；`AccountDeletionPage` 仍不得出现 `purchaseMembershipPlan` / `restoreMembershipPurchases` / `cancelSubscription` 等禁词。

## 6. 视觉规格

### 6.1 尺寸与间距（390×844 基线）

| 元素 | 规格 |
|---|---|
| 步骤分区 `.account-flow-step` | `display: flex; flex-direction: column; gap: 12px; margin-top: 20px`（与上方后果列表/离线提示留出呼吸） |
| 步骤标题 `.account-step-heading` | `margin: 0; display: flex; align-items: center; gap: 10px; font-size: 16px; font-weight: 600; line-height: 1.35; color: var(--text)` |
| 序号圆 `.account-step-num` | 24×24；圆角 999；`background: var(--accent-dim)`；`border: 1px solid var(--accent-border)`；`color: var(--accent-ink)`；12px/700；`line-height: 1`；`font-variant-numeric: tabular-nums`；`flex: none` |
| 范围字段组 `.account-choice` | 保留卡片 68px / 单选圈 26px / 间隙 10px / 圆角 14px；在步骤内 `margin: 0`；`legend.sr-only` 仅读屏 |
| 密码字段 `.field` | 步骤内 `margin: 0`；字段内 `gap: 6px`；标签行 `.account-field-label`：`display: flex; align-items: center; gap: 8px`；`label` 13px `--text-muted`（沿用 `.field label`） |
| 必填徽标 `.account-required` | 12px/600；`padding: 1px 6px`；圆角 999；`background: var(--accent-dim)`；`border: 1px solid var(--accent-border)`；`color: var(--accent-ink)`；行高 1.5 |
| 密码提示 `.account-password-hint` | 13px/1.45 `--text-muted`；位于输入框正下方，`margin: 0` |
| 勾选卡片 `.account-understand` | `margin: 0`；`min-height: 48px`；`padding: 12px 14px`；`gap: 10px`；`border: 1.5px solid var(--line-strong)`；圆角 14；`background: var(--surface)`；17px/1.45 `--text`；checkbox `20×20`、`flex: none`、`margin-top: 2px`；选中 `.checked`：`border-color: var(--accent)`、`background: var(--accent-dim)` |
| 流程说明 `.account-flow-note` | `margin: 0`；14px/1.55 `--text-muted`；自然换行 |
| 要求状态条 `.account-requirement` | `margin: 0`；`display: flex; align-items: flex-start; gap: 8px`；`padding: 10px 12px`；圆角 12；`border: 1px solid var(--line)`；`background: var(--surface)`；14px/1.45、字重 500、`--text`；图标 16×16、`flex: none`、`margin-top: 2px`、`--text-muted`；`.ready`：`border-color: var(--accent-border)`、`background: var(--accent-dim)`、`color: var(--accent-ink)`，图标随 `currentColor` |
| 主/次按钮 | 沿用 `.settings-actions.page-actions`：主按钮最小高 48px、Signal 底 `--on-accent` 字、17px/600、圆角 6；次按钮最小高 44px、`--border-control` 描边、`--text`、17px；Android 全局 48px；按钮文字允许换行、不截断 |
| 页面底部 | 沿用 `.content` 既有底部留白与宿主安全区；不新增 sticky 栏，不改变滚动容器 |

### 6.2 颜色与对比度

只使用既有语义 token，不新增/硬编码颜色；深浅色由 `data-theme` 自动切换。下表按当前 token 实算（深色 `--surface` 为 5.5% Ice 叠在 `#0B1220` 上，`--accent-dim` 为 14% Signal 叠加；浅色 `--surface` 与 `--bg` 均为 `#FFFFFF`，卡片靠 `--line` 边界与内容缩进区分）：

| 用途 | Token | 深色值 | 浅色值 | 对比度（深 / 浅） |
|---|---|---|---|---|
| 步骤标题 / 要求提示正文 | `--text` on `--bg` / `--surface` | `#E9F4F2` | `#0B1220` | 16.66 / 18.72（on bg）；14.80 / 18.72（on surface） |
| 序号圆 / 必填徽标 / 就绪状态条文字 | `--accent-ink` on `--accent-dim` | `#5EEAD4` on 14% Signal | `#0B6E66` on `#E3F3F0` | 9.33 / 5.34 |
| 流程说明 / 密码提示 / 字段标签 | `--text-muted` on `--bg` | 58% Ice | `#52616B` | 6.13 / 6.40 |
| 未就绪状态图标 | `--text-muted` on `--surface` | 58% Ice on 5.5% Ice | `#52616B` on `#FFFFFF` | 5.45 / 6.40 |
| 勾选卡片选中文字 | `--text` on `--accent-dim` | `#E9F4F2` | `#0B1220` | 12.28 / 16.36 |
| 主按钮文字 | `--on-accent` on `--accent` | `#0B1220` on `#5EEAD4` | `#0B1220` on `#5EEAD4` | 12.66 / 12.66 |
| 焦点环 | `--focus-ring` on `--bg` | `#5EEAD4` | `#0B6E66` | 12.66 / 6.11 |

- 序号圆、必填徽标、就绪状态条同时有数字/文字/图标形状，不只依赖颜色。
- 勾选卡片的 `--line-strong` 边界在浅色为 24% Navy、深色为 24% Ice；控件本身由原生 checkbox 勾选框 + 文字识别，选中后另有勾选标记与淡底，不单靠边框颜色。
- 不引入红色/黄色：未满足条件是「待完成」而非错误；失败仍用既有 `lock-error` / `danger` token，订阅风险仍用既有 `warn` token。

### 6.3 图标（内联 SVG，不用 emoji）

- 未就绪：16×16 圆环 + 竖线/点的「信息」图标，`stroke="currentColor"`、1.8px、圆头，`aria-hidden="true" focusable="false"`。
- 就绪：16×16 圆环 + 对勾图标，同上。
- 不使用盾牌、锁或警告三角：此处不是安全阻塞或错误，只是「还差什么 / 可以继续」。

### 6.4 动效

- 新增元素不使用动画与 transition；状态切换只更新图标、文字与颜色，避免无意义动效；reduced-motion 无需新增规则（既有 `.account-spinner` 降级保持）。
- 既有范围卡片 0.15s 边框/底色、单选点 0.12s 过渡保持。

## 7. 无障碍与响应式

- **结构**：每个步骤为 `<section aria-labelledby="…">` + `<h2>`（id 建议 `keel-account-delete-step-scope` / `-verify` / `-delete`）；步骤 1 的 fieldset 用 `legend.sr-only`（`choiceLegend`）作组名，避免与 h2 重复显示同文。
- **表单**：密码输入保持可见 `label`（非仅占位符），`aria-required="true"`，`aria-describedby` 指向 `keel-account-delete-password-hint`；勾选 `<label>` 包裹 input + 文案，原生 checked 状态，`aria-required="true"`。
- **禁用原因**：状态条 `role="status" aria-live="polite" aria-atomic="true"`；首次渲染即存在，文案随条件变化播报一次。按钮禁用时不可聚焦，但状态条在文档/读屏顺序中位于按钮之前；未满足时主按钮 `aria-describedby` 指向状态条，读屏浏览时可获知原因；满足后移除该关联，避免聚焦按钮时自指「点击下方按钮继续」。状态条文本不依赖范围，切换范围不会重复播报。
- **焦点**：不自动聚焦密码框、不抢夺输入焦点；按钮变为可用时不移动焦点。范围卡片、密码框、眼睛按钮、勾选框、可用状态主按钮、取消按钮的 Tab 顺序自然自上而下；所有可聚焦元素均走既有 `--focus-ring` focus-visible（勾选卡片内 checkbox 使用全局 `input[type=checkbox]:focus-visible`）。两张 sheet 的 `useDialogFocus`、初始焦点取消按钮、关闭后 `deleteButtonRef.current?.focus()` 不变。
- **动态字号 / 窄屏**：所有文本容器不设固定高度、不做 ellipsis、不强制单行；320px 与 150%/200% 字号下步骤标题可换行（序号圆不压缩）、勾选卡片自动增高、要求状态条自然换行、按钮文案换行不缩字号。`PasswordInput` 眼睛按钮不挤压输入框。
- **语言**：zh-Hans / en 全部使用新增 `account.*` 键（见文案表），无硬编码；英文引号使用 `“I understand”` 与弯撇号 `can’t`，与既有英文文案风格一致。
- **触控**：勾选卡片最小 48px 高（实测内容约 49.5px）；范围卡片 68px；主按钮 48px、次按钮 44px（Android 48px）均不低于既有基线。
- **读屏顺序**：后果 → 离线提示 → 步骤 1 及其两个范围 → 步骤 2 密码（标签+必填、输入框、眼睛按钮、提示）→ 勾选卡片 → 步骤 3 流程说明 → 错误（如有）→ 要求状态条 → 按钮。无多余空 heading 或重复说明。

## 8. 实现建议（待放行后）

### 8.1 改动文件

- `packages/ui/src/AccountDeletionPage.tsx`：仅改表单渲染与派生文案；
- `packages/ui/src/styles.css`：追加 `.account-flow-step`、`.account-step-heading`、`.account-step-num`、`.account-field-label`、`.account-required`、`.account-password-hint`、`.account-understand` 卡片样式补充、`.account-flow-note`、`.account-requirement`、`.account-requirement-icon`、`.account-offline-note`；调整 `.account-choice` / `.field` 在步骤内的外边距；
- `packages/ui/src/i18n.ts`：`Strings` 的 `account` 类型与 zh/en `account` 各新增 11 个键（见文案表）；不改既有键值；
- `packages/ui/test/accountDeletion.test.ts`：补充静态断言（见 §8.3）；
- 不改：`accountDeletion.ts`、`KeelApp.tsx`、`AccountPage.tsx`、`SettingsScreen.tsx`、`dialogFocus.ts`、`membershipPurchase.ts`、契约/壳/设计文档其他文件。

### 8.2 DOM 骨架（保留既有测试锚点）

> 以下骨架假定已按 §3 派生 `hasPassword` 与 `canDelete`；三个步骤标题的序号 span 后用 `{" "}` 显式补空格（flex 布局忽略纯空白文本节点，不影响 10px 视觉间距）。

```tsx
<>
  <ul className="account-consequences">
    {t.account.consequences.map((line) => <li key={line}>{line}</li>)}
    <li>{t.account.consequenceSubscription}</li>
  </ul>

  {!online ? (
    <p className="hint account-offline-note" role="status">
      {t.account.offlineNote}
    </p>
  ) : null}

  <section
    className="account-flow-step"
    aria-labelledby="keel-account-delete-step-scope"
  >
    <h2 id="keel-account-delete-step-scope" className="account-step-heading">
      <span className="account-step-num">1</span>{" "}
      {t.account.stepScope}
    </h2>
    <fieldset className="account-choice">
      <legend className="sr-only">{t.account.choiceLegend}</legend>
      {/* 两张 .account-radio 卡片与 handleScopeChange 原样 */}
    </fieldset>
    {!online && wantServer ? (
      <p className="hint" role="status">{t.account.offlineServerChoiceNote}</p>
    ) : null}
  </section>

  <section
    className="account-flow-step"
    aria-labelledby="keel-account-delete-step-verify"
  >
    <h2 id="keel-account-delete-step-verify" className="account-step-heading">
      <span className="account-step-num">2</span>{" "}
      {t.account.stepVerify}
    </h2>
    <div className="field">
      <div className="account-field-label">
        <label htmlFor="keel-account-delete-password">
          {t.account.passwordLabel}
        </label>
        <span className="account-required">{t.account.required}</span>
      </div>
      <PasswordInput
        t={t}
        id="keel-account-delete-password"
        aria-required="true"
        aria-describedby="keel-account-delete-password-hint"
        /* 其余属性与原 onKeyDown 不变 */
      />
      <p
        id="keel-account-delete-password-hint"
        className="hint account-password-hint"
      >
        {t.account.passwordHint}
      </p>
    </div>
    <label className={`account-understand${understood ? " checked" : ""}`}>
      <input
        type="checkbox"
        aria-required="true"
        checked={understood}
        onChange={(event) => setUnderstood(event.target.checked)}
      />
      <span>{wantServer ? t.account.understandServer : t.account.understandLocal}</span>
    </label>
  </section>

  <section
    className="account-flow-step"
    aria-labelledby="keel-account-delete-step-delete"
  >
    <h2 id="keel-account-delete-step-delete" className="account-step-heading">
      <span className="account-step-num">3</span>{" "}
      {t.account.stepDelete}
    </h2>
    <p className="account-flow-note">
      {wantServer ? t.account.flowServer : t.account.flowLocal}
    </p>
    {formError ? (
      <p className="lock-error" role="alert">
        {formError} {t.account.retryHint}
      </p>
    ) : null}
    <p
      id="keel-account-delete-status"
      className={`account-requirement${hasPassword && understood ? " ready" : ""}`}
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      {/* 16px 信息 / 对勾 inline SVG，随 ready 切换 */}
      <span>
        {hasPassword && understood
          ? t.account.ready
          : hasPassword
            ? t.account.needAgree
            : understood
              ? t.account.needPassword
              : t.account.needBoth}
      </span>
    </p>
    <div className="settings-actions page-actions">
      <button
        ref={deleteButtonRef}
        className="primary"
        type="button"
        disabled={!password.trim() || !understood || retrying}
        aria-describedby={canDelete ? undefined : "keel-account-delete-status"}
        onClick={handleDeleteClick}
      >
        {wantServer ? t.account.deleteEverywhere : t.account.deleteLocal}
      </button>
      <button className="secondary" type="button" onClick={onBack}>
        {t.account.cancel}
      </button>
    </div>
  </section>

  {confirming ? ( /* 原样 */ ) : null}
  {cancelPromptOpen ? ( /* 原样 */ ) : null}
</>
```

> 注意：现有测试以 `deletion.indexOf('      <ul className="account-consequences">')` 与 `deletion.indexOf("{confirming ? (")` 截取表单块，并以 `{confirming ? ( ... {cancelPromptOpen ? (` 截取确认 sheet。实现时保持这两个顶层锚点的缩进与字面不变，只替换两者之间的表单内容。

### 8.3 测试建议

1. 既有 `accountDeletion.test.ts` 全部断言保留通过（Vera 只读核对现行套件为 35 个 `test()` / 591 处 `assert.`；本稿未改代码、未运行测试）；重点确认 `handleDeleteClick`、`handleScopeChange`、Enter 守卫、`disabled`、confirm/prompt 区块、返回拦截、`useDialogFocus`、`deleteButtonRef.current?.focus()` 未变。
2. 新增断言：
   - 三个步骤标题分别使用 `stepScope` / `stepVerify` / `stepDelete`，序号 span 与标题文本间有显式空格 `{" "}`，且 `fieldset.account-choice` 的 legend 为 `sr-only` 的 `choiceLegend`；
   - 密码输入 `aria-required="true"`、`aria-describedby="keel-account-delete-password-hint"`，存在 `passwordHint`；
   - 勾选卡片类名随 `understood` 切换 `checked`，checkbox 仍为原生受控且保留 `understandServer` / `understandLocal`；
   - 状态条 `role="status"`、`aria-live="polite"`、`aria-atomic="true"`，四种文案分流 `needBoth` / `needPassword` / `needAgree` / `ready`，且不依赖 `wantServer`；
   - 主按钮未满足时 `aria-describedby` 指向状态条、满足后省略，`disabled` 表达式字面不变；
   - 流程说明按 `wantServer` 切换 `flowServer` / `flowLocal`；
   - 样式存在 `.account-understand` min-height 48、checked 态、`.account-requirement` ready 态、`.account-step-num` 24px、`.account-required` 12px；
   - `i18n` 新增键中英文对称非空，文案表一致。
   - 仍断言页面不渲染 `account-sub-card` / `account-manage` / `cancelPromptOpen` 于表单内，不调用购买/恢复/取消 API。

### 8.4 定向验证命令（放行后由主 PM/实现会话执行）

```bash
npm run typecheck --workspace @keel/ui
cd packages/ui && node --test test/accountDeletion.test.ts
```

## 9. 高保真与走查清单

高保真 `docs/design/account-deletion-flow-20261227.html` 覆盖：
- 表单预设/交互：服务端未填写（`needBoth`）、只缺勾选（`needAgree`）、只缺密码（`needPassword`）、可删除（`ready`）、本机可删除、离线、密码错误回到表单（密码已清空，状态条回到 `needBoth`/`needPassword`）；输入密码/切换勾选/切换范围会实时更新状态条、流程说明与按钮文案/启用态；
- 点击主按钮的真实分流：服务端 → 订阅提示（含打开失败、设备不支持 `!platform.purchases` 禁用管理按钮）→「不去」→ 最终确认；本机 → 最终确认；确认后 → 进度页（既有返回拦截，示意不提供离开动作）；
- 主题（深/浅）与语言（zh/en）切换；
- 390×844 手机框；说明面板列出设计要点、门禁对照与完整流程。

走查项（2026-12-27 已用本地预览 `http://localhost:4175/account-deletion-flow-20261227.html` 在浏览器完成；14 个状态 tab、实时输入/勾选/范围切换、订阅提示→不去→最终确认→进度、深/浅色、zh/en；console 无错误；320px 宽无横向溢出）：
- [x] 深/浅色下序号圆、必填徽标、勾选卡片、未就绪/就绪状态条与禁用/可用按钮层级清楚，无硬编码色；
- [x] zh/en 切换后所有新增文案、流程说明、状态条、按钮、sheet 文案同步更新，无截断/重叠；
- [x] 初始态状态条显示 `needBoth`，主按钮禁用；只输密码→`needAgree`；只勾选→`needPassword`；两者齐备→`ready` 且按钮启用；
- [x] 切换范围时 Step 3 说明与按钮标签变化，状态条不重复抖动，不弹出任何弹层；
- [x] 服务端点击主按钮先弹订阅提示；「不去」→ 最终确认；确认 → 进度页无返回动作；本机点击直接最终确认；
- [x] 高保真中展示的进度/错误/订阅提示视觉按既有实现 CSS/JSX 对照一致（仅作链路示意，不在本次重设计范围内）。

## 10. 评审结论与回填（Vera，2026-12-27）

- 结论：**PASS**（P0 0 / P1 0；P2 1 项须修；P3 5 项建议）。报告：`/Users/wesley/Library/Application Support/Claude-3p/side-session-notes/local_974f671a-73d1-4917-9868-c528f456a7e5/vera-report-account-deletion-flow-review-20261227.md`（SHA-256 `fe1a2e93642e99958788aa6635f1966d92b2d0f0e798984de86e55b35251d8be`）。
- §10 四问均已获认可：三步编号分区克制清晰；状态条位置与 `role="status"` 认可；勾选卡片与范围卡片一致；11 键文案在 P2-1 修正后可落稿。
- **P2-1（已修）** `flowServer` 漏写「管理订阅」分支且「立即删除账号」偏强 → 已改为「点击下方按钮后先提示是否管理订阅；选择「不去」后再弹出最终确认，确认后立即开始删除账号，期间不可返回。」/ "Tapping the button below first offers subscription management; choose “Not now” to continue to a final confirmation. Confirming starts deleting your account immediately; you can’t go back."，并同步本规格、文案表与高保真。
- **P3-1（已修）** 步骤标题序号与文本连读 → 序号 span 后加 `{" "}`；高保真三个 h2 同步加空格。
- **P3-2（已修）** `ready` 自指 → 保留视觉文案「条件已满足，点击下方按钮继续。」，改为仅在未满足时给主按钮设置 `aria-describedby` 指向状态条，满足后移除；§7 措辞改为「文档/读屏顺序」。
- **P3-3（已修）** 英文 `tick` → `check`；中文 `needAgree` 去掉「确认项」，统一为「还需完成：勾选「我明白」。」。
- **P3-4（已修）** §0 行号更新为密码 743–763、主按钮 786–796、sheet 799–901；既有测试计数改为 Vera 核对的 35 tests / 591 asserts；§9 走查项已勾选并注明浏览器验证证据。
- **P3-5（已回填）** 必填徽标字号 12px/600；高保真 `form-error` 标签改为「密码错误回到表单」；新增「订阅提示 · 设备不支持」状态示意 `!platform.purchases` 时管理按钮禁用并显示 `cancelSubPromptUnavailable`；`opening` 瞬态仅在实现中保留，不在原型单独设状态。
