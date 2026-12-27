# 删除账号页分步骤分页重设计规格（AccountDeletionPage）

- 状态：设计评审 PASS（Vera 2026-12-27，P0 0 / P1 0 / P2 0；P3 7 项已全部回填/处理，定稿）
- 日期：2026-12-27
- 作者：Steven（UI/UX 设计）
- 关联文件：
  - 高保真原型：`docs/design/account-deletion-steps-20261227.html`
  - 双语文案表：`docs/design/account-deletion-steps-copy-20261227.md`
  - 被本稿取代：`docs/design/account-deletion-flow-20261227.*`（0.3.71「单页编号 3 步」）
- 写入范围：设计稿仅新增 `docs/design/account-deletion-steps-20261227*` 三个文件，并在旧稿顶部标注「已被取代」；**本稿未改任何实现代码**。后续实现需主 PM 放行共享 UI 写入窗口，且只改 `packages/ui/src/AccountDeletionPage.tsx`、`packages/ui/src/styles.css`、`packages/ui/src/i18n.ts`、`packages/ui/test/accountDeletion.test.ts`；不改 `accountDeletion.ts` 状态机、`KeelApp.tsx` 接线、契约或壳文件。

## 0. 背景与用户反馈

0.3.71 真机界面（`7d49adf`）把表单做成同一页内的编号 3 步，用户反馈原文：

> 「这个设计太乱了，你可以看看界面上的设计，所有信息罗列，一堆文字描述，我建议你先做成分步骤分页处理，这样显得郑重，操作也流畅简洁」

反馈指向三件事：

1. **信息罗列**：后果列表、离线提示、范围单选、密码、勾选、流程说明、要求提示、按钮全部同时出现在一屏，文字密度过高。
2. **缺少郑重感**：删除账号是高风险不可逆操作，单页平铺使「确认」失去分量。
3. **操作不简洁**：用户需要在一页里同时消化范围选择、密码、勾选与后续分支说明。

本稿**推翻**旧稿 §1.1「不改成多页向导」的取舍，改为**四页分步向导**：一页只做一件事，最终确认从底部 sheet 升级为独立第 4 页。

## 1. 设计目标与核心取舍

### 1.1 目标

1. **一页一件事**：每页只有一个标题、一个主任务、一个主按钮；正文控制在 1 个字段、1 段后果列表或 1 句确认说明以内。
2. **郑重**：四个独立页面 + 顶部「步骤 X / 4」进度 + 最终页独占危险色按钮，让「最终确认」成为全流程唯一的高危动作时刻。
3. **流畅简洁**：下一步/上一步固定成对出现；条件未满足时给出**一句**短提示，不再出现长流程预告与大段要求描述；满足后提示消失，页面保持安静。
4. **零门禁回归**：密码必填、确认勾选、最终确认、服务端范围删除前的订阅提示（管理订阅/不去）、范围确认后不可偷换、进度/错误/完成期间返回拦截、失败关闭全部保留且更清晰。

### 1.2 关键取舍（需 Vera 确认）

| # | 决策 | 理由 | 安全影响 |
|---|---|---|---|
| D1 | **四页向导**：① 范围 → ② 密码 → ③ 后果确认 → ④ 最终确认 | 每页只留一个任务；符合用户「分步骤分页」明确要求 | 不减少任何校验，只改变呈现顺序 |
| D2 | **最终确认改为独立第 4 页，移除原底部确认 sheet** | 底部 sheet 是「弹窗确认」，第 4 页是「郑重确认页」；页内直接写清范围快照、后果正文与危险按钮，避免 sheet 与单页信息叠加 | 仍是独立于表单的确认步骤；危险色仅出现在此页主按钮；默认焦点不落在危险按钮；系统返回/上一步不删除；删除范围在本页只读展示 `submittedServer` 快照（无范围控件），无法在确认后偷换 |
| D3 | **订阅提示 sheet 原样保留**，触发点在第 ③ 页主按钮 → 第 ④ 页之间 | 既有 Bug 4 评审通过的阻断式提示（管理订阅/不去），商店合规路径不变 | 服务端范围选择「不去」才进入第 ④ 页；`管理订阅` 成功只关闭提示并回到第 ③ 页，不删除 |
| D4 | **第 ③ 页「下一步」前先展示该范围对应的后果清单** | 本机与云端的删除后果不同；在第 ③ 页按 `wantServer` 分支展示 3 条短句（2 条范围后果 + 1 条订阅），第 ② 页不再放后果列表 | 后果在确认前完整可见，不隐藏订阅提醒 |
| D5 | **第 ④ 页标题按范围分支**：本机「确认删除本机数据？」/ 服务端「确认删除账号？」 | 与本机范围的后果一致，避免本机删除被说成删账号 | 文案不改 API 语义；`submittedServer` 快照决定标题、正文与按钮 |
| D6 | **离线且选择服务端时，第 ① 页「下一步」禁用** | 离线无法完成服务端删除，与其走完 4 页再失败，不如在范围页直接拦住并说明「当前离线，联网后才能删除服务端账号。」 | 更严格的失败关闭，不放宽任何门禁；本机范围离线仍可正常继续 |
| D7 | **不引入新业务状态**：仅新增纯视图状态 `formStep`（`"scope" \| "password" \| "review"`）；第 4 页复用既有 `confirming` 布尔值 | 满足「分页进度尽量由现有 phase/state 派生」 | 不改 `accountDeletion.ts`、不新增 phase、不改提交/轮询/失败关闭逻辑 |
| D8 | **第 ② 页回车只前进到第 ③ 页**，不再像 0.3.71 那样在密码框回车直接触发删除/订阅提示 | 删除动作只能从第 ③ 页「下一步」或第 ④ 页危险按钮发起，杜绝在输入密码时误触发 | 比现状更保守；第 ③ 页仍需勾选且服务端仍需经订阅提示 |
| D9 | **失败返回表单时固定落到第 ② 页（密码页）并清空密码** | 失败回填只与密码有关；用户重新输入后可再次走 ② → ③ → ④，范围与勾选保留 | 不改现有 `setPassword("")`/`setFormError`/`setPhase("form")` 逻辑，只补 `setFormStep("password")` |

## 2. 四页总览

| 页 | 进度 | 标题（中文 / English） | 页面只放 | 主按钮 | 次按钮 | 进入下一页条件 |
|---|---|---|---|---|---|---|
| 1 | 步骤 1 / 4 | 选择删除范围 / Choose what to delete | 两张范围单选卡片；离线时的短提示 | 下一步 / Next | 取消 / Cancel（离开删除页） | 在线，或离线时选择「仅删除本机数据」 |
| 2 | 步骤 2 / 4 | 输入密码 / Enter password | 密码标签（必填）+ 密码输入框；为空或出错时下方一条短提示/错误 | 下一步 / Next | 上一步 / Back | `password.trim()` 非空 |
| 3 | 步骤 3 / 4 | 确认删除后果 / Review before deleting | 范围摘要卡；3 条后果；勾选卡片；未勾选时一句短提示 | 下一步 / Next（服务端先弹订阅提示 sheet） | 上一步 / Back | `understood === true` |
| 4 | 步骤 4 / 4 | 确认删除本机数据？/ 确认删除账号？（按范围） | 只读范围摘要卡；一句最终确认正文 | 危险按钮：删除本机数据 / 删除账号 | 上一步 / Back | 点击危险按钮进入既有 `submit()` → 进度页 |

进入 `progress` / `error` / `done` 后**不显示向导步骤条**，沿用既有进度页、错误页、完成页结构与返回拦截；`AccountDeletionGate` 冷启动恢复不变。

## 3. 逐页设计

### 3.1 公共导览壳（步骤 1–4 共用）

```text
┌────────────────────────────────────────────┐
│ [<]            删除账号                    │  ← 既有 SettingsScreen 顶栏，不改
├────────────────────────────────────────────┤
│ 步骤 2 / 4   ▬▬  ▬▬  ──  ──              │  ← 13/600 文本 + 4 段 4px 进度条
│                                            │
│ 输入密码                                   │  ← 26/700 页面标题（H2，唯一主标题）
│                                            │
│ 密码  [必填]                                │
│ ┌────────────────────────────────────────┐ │
│ │ 请输入密码                        [眼] │ │  ← 既有 PasswordInput，加大圆角与高度
│ └────────────────────────────────────────┘ │
│ ⓘ 输入密码后可继续。                        │  ← 空密码时的一条短提示
│                                            │
│ ┌────────────────────────────────────────┐ │
│ │              下一步                    │ │  ← 主按钮 52px
│ └────────────────────────────────────────┘ │
│ ┌────────────────────────────────────────┐ │
│ │              上一步                    │ │  ← 次按钮 50px
│ └────────────────────────────────────────┘ │
└────────────────────────────────────────────┘
```

- **进度**：左侧文本 `id="keel-account-delete-wizard-progress"`，内容 `t.account.stepProgress(current, total)`（「步骤 2 / 4」/「Step 2 of 4」）；右侧 4 段等宽 4px 圆角进度条，已到达含当前步用 `--accent-ink`（浅色 #0B6E66 / 深色 #5EEAD4），未到达用 `--line-strong`。进度条 `ol aria-hidden="true"`（纯装饰），步数由文本读屏；文本与进度条同一行，`flex-wrap: wrap`，窄屏/大字号时进度条换行且 `min-width: 120px`。
- **页面标题**：`section.account-wizard-page` 内唯一 H2（26px/700/1.25、`letter-spacing: -0.01em`、`text-wrap: balance`、`tabIndex={-1}`），`section aria-labelledby` 指向它，H2 带 `aria-describedby="keel-account-delete-wizard-progress"`（进度文本在 section 外，仅靠聚焦 H2 不会读出步数，故显式关联）；页头 `SettingsScreen` 的 H1「删除账号」保留。进入页面（含首次挂载）与切换页面后滚动到页首并聚焦该 H2（见 §6.3），读屏播报「标题，步骤 X / 4」。
- **页面节奏**：`.account-wizard`（`display:flex; flex-direction:column; gap:18px; min-width:0`）包住步骤条 + 页面；`.account-wizard-page` 内 `gap:18px`，操作区距内容再留 24px（`margin-top:6px`）。整页由单一 `.account-wizard` 作为 `.account-page` 的块级子元素，避免与宿主 `gap:18px` 叠加（沿用 0.3.71 Rhea P2-1 修复经验）。
- **按钮区**：纵向排列、`gap:12px`、全宽；主按钮在上、次按钮在下。第 1 页次按钮是「取消」，第 2–4 页次按钮是「上一步」。第 3 页主按钮仍为强调色「下一步」，第 4 页主按钮才切换为危险色，**全流程红色只出现在第 4 页按钮与第 2 页错误条**。
- **无页面切换动画**：步骤切换即时替换（无滑入/淡入），只做滚动与焦点复位；按钮按压用 `filter: brightness(.92)` 120ms（`prefers-reduced-motion: reduce` 下取消过渡）。不使用 emoji，提示图标用内联 SVG（16×16，`aria-hidden="true"`、`focusable="false"`）。

### 3.2 第 1 页：选择删除范围

```text
步骤 1 / 4   ▬▬  ──  ──  ──

选择删除范围

┌────────────────────────────────────────┐
│ (●)  仅删除本机数据                     │
│      保留服务端账号与会员               │
└────────────────────────────────────────┘
┌────────────────────────────────────────┐
│ ( )  同时删除服务端账号                 │
│      含会员与订阅绑定；删除前会提示管理  │
│      订阅                               │
└────────────────────────────────────────┘
[离线时：ⓘ 当前离线，仅可删除本机数据。]
[离线且选服务端：ⓘ 当前离线，联网后才能删除服务端账号。]

┌────────────────────────────────────────┐
│              下一步                    │
└────────────────────────────────────────┘
┌────────────────────────────────────────┐
│              取消                      │
└────────────────────────────────────────┘
```

- **内容**：仅两张既有 `.account-radio` 卡片（68px 高、单选、整卡可点），`<fieldset className="account-choice">` + `sr-only` legend（`choiceLegend`），页面标题承担可见标题作用。默认选中「仅删除本机数据」（`wantServer=false`，保持现状）。
- **离线提示**：
  - 离线时在卡片上方显示既有 `offlineNote`（「当前离线，仅可删除本机数据。」）——沿用 0.3.71 在线/离线提示位置逻辑（原为列表下短句，本页置于卡片前更贴近决策点；见 §8 顺序说明）。
  - 离线且选中服务端时，在卡片下方显示 `offlineServerChoiceNote`（「当前离线，联网后才能删除服务端账号。」，`role="status"`），同时主按钮「下一步」`disabled` 且 `aria-describedby` 指向该提示；切回本机后按钮恢复可用、提示消失。
- **主按钮**：`next`「下一步」。在线时始终可用（范围已有默认值）；离线且服务端时禁用；`onClick` 处理器先做防御性守卫 `if (!online && wantServer) return;`（不仅依赖 `disabled`），通过后 `setFormStep("password")`。
- **次按钮**：`cancel`「取消」；`onClick={onBack}` 沿用既有回到账号页。第 1 页的系统返回/顶栏返回也交还父级离开删除页（`backRef` 返回 false）。
- **范围切换与勾选**：`handleScopeChange(server)` 在范围**真正变化**时 `setWantServer(server)` 并 `setUnderstood(false)`（同一范围重复不触发 change，不处理）。理由：勾选文案随范围切换（`understandLocal` / `understandServer`），若跨范围保留勾选，用户可能在本机文案上勾选后改选服务端，第 3 页却直接显示已勾选；清除后必须按新范围的文案重新勾选，确认完整性更强。不清空密码，不弹订阅提示（切换范围本身仍无副作用提示）。

### 3.3 第 2 页：输入密码

```text
步骤 2 / 4   ▬▬  ▬▬  ──  ──

输入密码

密码  [必填]
┌────────────────────────────────────────┐
│ 请输入密码                        [眼] │
└────────────────────────────────────────┘
ⓘ 输入密码后可继续。          ← 仅密码为空且无错误时

[有错误时替换为错误条：]
┌────────────────────────────────────────┐
│ ⚠ 密码错误。 重新输入密码后再试。         │  ← 示例；实际为 deletionErrorText + retryHint
└────────────────────────────────────────┘

┌────────────────────────────────────────┐
│              下一步                    │
└────────────────────────────────────────┘
┌────────────────────────────────────────┐
│              上一步                    │
└────────────────────────────────────────┘
```

- **内容**：仅密码字段。标签行沿用 `.account-field-label`（`label`「密码」+ `.account-required`「必填」徽标）；输入框沿用 `PasswordInput`（`id="keel-account-delete-password"`、显示/隐藏切换、`aria-required="true"`、`autoComplete="off"`、`autoCorrect="off"`、`autoCapitalize="none"`、`spellCheck={false}`），向导内样式提高触控高度至 52px、圆角 14、字号 17。
- **提示与错误**（互斥，放在输入框下方；**条件渲染**：不满足条件的节点不渲染，而非仅隐藏）：
  - `password.trim()` 为空且无 `formError`：渲染一条 14px 要求提示 `t.account.passwordHint`（「输入密码后可继续。」/「Enter your password to continue.」），左侧 16px 信息图标，`role="status" aria-live="polite" aria-atomic="true"`，id `keel-account-delete-password-hint`。
  - 有 `formError`：渲染错误条（`formError + " " + retryHint`，id `keel-account-delete-password-error`，`role="alert"`，危险色边框/浅底/文字 + 16px 警示图标），不再同时渲染通用提示。`formError` 来自既有 `deletionErrorText(failure, t)`（如 `wrongPassword` / `errorInvalid` / `errorNetwork` / `errorGeneric`），本稿不改错误分类与文案。
  - 密码非空且无错误：两者都不渲染，页面只剩标题、字段、按钮。
- **交互**：
  - 主按钮「下一步」`disabled={!password.trim() || retrying}`；禁用时 `aria-describedby` 指向当前渲染的提示或错误条 id；满足条件后移除该属性。输入框 `aria-describedby` 同样条件化：有 `formError` → 指向 `keel-account-delete-password-error`；空密码且无错误 → 指向 `keel-account-delete-password-hint`；非空且无错误 → 省略（避免悬空引用）。
  - 点击主按钮：若 `password.trim()` 非空 → `setFormStep("review")`（不删除、不弹提示、不调 API）。
  - 回车：沿用输入框 `onKeyDown`，但改为「密码非空且未在等待」时进入第 3 页（`setFormStep("review")`），**不再调用 `handleDeleteClick()`**；不要求此时已勾选（勾选在第 3 页）。
  - 用户编辑密码时清空旧 `formError`（`onChange` 中 `setFormError("")`），避免错误条残留；失败回填后首次输入即清除。
  - 次按钮「上一步」→ `setFormStep("scope")`；密码保留。
- **为什么勾选不放在这里**：一页只做一件事；且勾选文案随范围（本机/服务端）变化，放在第 3 页与后果清单、范围摘要一起出现，用户是在看过后果后勾选。

### 3.4 第 3 页：确认删除后果

```text
步骤 3 / 4   ▬▬  ▬▬  ▬▬  ──

确认删除后果

┌────────────────────────────────────────┐
│ 删除范围                                │
│ 同时删除服务端账号                       │  ← 只读摘要（或 仅删除本机数据）
└────────────────────────────────────────┘

• 服务端账号、会员与订阅绑定将被删除。      ← 按范围 2 条
• 本机密钥、钱包、聊天与本地数据也将被    │
  删除，且不可恢复。                     │
• 删除不会取消商店自动续订；如需取消，请   │  ← 既有 consequenceSubscription
  到 App Store / Google Play 操作。

┌────────────────────────────────────────┐
│ ☐ 我明白服务端账号删除后不可恢复，且不会  │  ← 既有勾选卡片（随范围换文案）
│   取消自动续订。                         │
└────────────────────────────────────────┘
ⓘ 勾选「我明白」后可继续。     ← 未勾选时

┌────────────────────────────────────────┐
│              下一步                    │
└────────────────────────────────────────┘
┌────────────────────────────────────────┐
│              上一步                    │
└────────────────────────────────────────┘
```

- **内容**：
  1. **范围摘要卡** `.account-wizard-scope`：只读，标签 `choiceLegend`（「删除范围」）+ 值 `wantServer ? choiceServer : choiceLocal`；12/600 muted 标签 + 15/600 正文，`--surface` 底、`1px solid var(--line-strong)`（浅色边界约 1.71:1，较 `--line` 的 1.29:1 更清晰）、圆角 12、内边距 10px 12px。让用户清楚「当前在确认哪一个范围」。
  2. **后果列表** `.account-wizard-consequences`（`ul`，`padding-left:20px`，16px/1.5 `--text-body`，`li::marker { color: var(--text-muted) }`）：
     - 本机范围：既有 `consequences` 两条 + `consequenceSubscription`（共 3 条）。
     - 服务端范围：新增 `consequenceServer` 两条 + `consequenceSubscription`（共 3 条）。
     - 每条尽量一行半以内；不再放第 0.3.71 版的 `flowLocal`/`flowServer` 流程长说明（分支已由分页本身与订阅提示 sheet 表达）。
  3. **勾选卡片**：复用 0.3.71 `.account-understand`（整行 48px 可点卡片，20×20 checkbox，未选 `--line-strong` 边，选中 `--accent` 边 + `--accent-dim` 底 + `checked` 类）；文案沿用 `wantServer ? understandServer : understandLocal`。`aria-required="true"`；未勾选时 checkbox 自身也带 `aria-describedby="keel-account-delete-review-requirement"`，勾选后移除。
  4. **未勾选提示**：`needAgree`（「勾选「我明白」后可继续。」/「Check “I understand” to continue.」），结构、图标、`role="status" aria-live="polite" aria-atomic="true"`、id `keel-account-delete-review-requirement` 同第 2 页提示；`!understood` 时条件渲染，勾选后卸载，不出现「已满足」提示（安静）。
- **主按钮「下一步」**：`disabled={!understood || retrying}`；未勾选时 `aria-describedby` 指向要求提示。点击逻辑（沿用 `handleDeleteClick` 的守卫与分支，可重命名 `handleReviewNext`）：
  - 守卫：`if (!password.trim() || !understood || phase !== "form") return;`（密码在第 2 页已校验，这里仍保留守卫，防止状态被绕过）。
  - 本机范围：直接 `openConfirm()` → 设置 `submittedServer=false`、`confirming=true` → 第 4 页。
  - 服务端范围：`setCancelPromptError(""); setCancelPromptOpen(true);` → 打开既有订阅提示 sheet（**不进入第 4 页**）。
- **订阅提示 sheet（第 3 → 4 页之间，原样保留）**：
  - 结构、文案、焦点管理、错误、禁用逻辑全部沿用 0.3.71 / Bug 4：标题 `cancelSubPromptTitle`、正文 `cancelSubPromptBody`、错误 `promptErrorText`、`管理订阅` 按钮（`disabled={cancelPromptOpening || !online || !platform.purchases}`，调用既有 `openCancelPromptManagement`）、`不去` 按钮（`continueAfterCancelPrompt`）。
  - 「管理订阅」成功 → 关闭提示、回到第 3 页（不删除）；失败/离线/无 purchases → 留在 sheet 显示既有错误；遮罩点击、Esc、系统返回 → 关闭提示回第 3 页并聚焦主按钮（`deleteButtonRef`）。
  - 「不去」→ 清空提示状态并 `openConfirm()`（`submittedServer=true`、`confirming=true`）→ 第 4 页。
  - 焦点：`useDialogFocus(cancelPromptOpen, promptDialogRef, () => closeCancelPrompt())` 保留；`promptDialogRef` 保留。
- **次按钮「上一步」**：`setFormStep("password")`；密码、勾选保留。
- **第 3 页不显示密码**：不提供修改密码入口，需要改密码点上一步；也不提供范围修改控件（改范围需经上一步返回第 1 页），避免在确认页中途改变范围。

### 3.5 第 4 页：最终确认

```text
步骤 4 / 4   ▬▬  ▬▬  ▬▬  ▬▬

确认删除账号？                 ← 服务端：confirmTitle；本机：confirmTitleLocal

┌────────────────────────────────────────┐
│ 删除范围                                │
│ 同时删除服务端账号                       │  ← 只读，来自 submittedServer 快照
└────────────────────────────────────────┘

服务端账号、会员与订阅绑定将被永久删除。    ← 既有 confirmBody(submittedServer)
确认后会立即开始删除，期间不可返回。

┌────────────────────────────────────────┐
│              删除账号                  │  ← 危险色（--danger / --on-danger）
│         （本机：删除本机数据）           │
└────────────────────────────────────────┘
┌────────────────────────────────────────┐
│              上一步                    │
└────────────────────────────────────────┘
```

- **呈现**：不再是 `role="dialog"` / 遮罩 / 底部 sheet；是向导第 4 页（`.account-wizard` 内 `section.account-wizard-page`），由既有 `confirming === true` 派生。原 `confirming ? (<div className="sheet-wrap ...">...)` 整块移除，`dialogRef` 与 `useDialogFocus(confirming, dialogRef, closeConfirm, ...)` 移除；订阅提示 sheet 仍保留在 `.account-wizard` 外（fixed，不参与宿主 flex gap）。
- **内容**：
  1. 页面标题：`submittedServer ? confirmTitle : confirmTitleLocal`（服务端「确认删除账号？」/「Delete this account?」；本机「确认删除本机数据？」/「Delete local data?」）。标题即问句，不再另加 lede。
  2. 只读范围摘要卡：与第 3 页同一 `.account-wizard-scope` 组件；值取自 **`submittedServer` 快照**（`submittedServer ? choiceServer : choiceLocal`），不读实时 `wantServer`，页内无任何范围/勾选/密码控件。
  3. 最终确认正文：既有 `confirmBody(submittedServer)`，16px/1.55 `--text`，无额外说明。
  4. 按钮区：
     - 主按钮：危险色 `.account-wizard-danger`（`background: var(--danger); color: var(--on-danger)`；浅色 `--danger #B42318` 白字，深色 `--danger #F87171` + `--on-danger #0B1220`），`min-height: 52px`、圆角 14、16/600；文案明确动作与范围：`submittedServer ? deleteEverywhere : deleteLocal`（「删除账号」/「删除本机数据」）；`disabled={retrying}`；`onClick={() => void submit()}`。**不再使用 `confirm`「删除」两字单字按钮**，也移除 `.account-confirm-danger` 旧样式。
     - 次按钮：`previous`「上一步」/「Back」，`onClick={closeConfirm}` → 返回第 3 页；步骤切换 effect 滚动到页首并聚焦第 3 页标题（见 §6.3）。
- **默认焦点**：进入第 4 页后由步骤切换 effect 聚焦页面 H2（不是危险按钮），Tab 顺序为先 H2（程序聚焦）、摘要、正文、危险按钮、上一步；**不**自动聚焦危险按钮。`deleteButtonRef` 在第 4 页不挂到危险按钮上。
- **不可返回期间**：点击危险按钮后 `submit()` 既有逻辑设 `setConfirming(false)`、`setPhase("progress")`，进入既有进度页；进度/错误/完成页的返回拦截不变。
- **删除范围不可偷换**：第 3 页点击下一步（本机直接、服务端经 sheet「不去」）时 `openConfirm()` 写入 `submittedServer = wantServer`；第 4 页所有展示（标题、摘要、正文、按钮文案）与 `submit()` 使用的范围均来自 `submittedServer`，页面内没有可变的范围控件。`submit()` 仍用 `const server = submittedServer`。
- **密码与勾选状态**：不重复要求；`submit()` 继续用既有 `password`，守卫 `if (phase !== "form" || !password.trim() || retrying) return;` 不变。若用户从第 4 页回退到第 2 页修改密码后，再次经第 3 页进入第 4 页，`openConfirm()` 会重新写入范围快照（仍要求密码非空与已勾选）。

### 3.6 进度 / 错误 / 完成页（不改结构）

- `DeletionProgressView`、`DeletionErrorView`、`AccountDeletionGate`、`doneLocal` 逻辑与样式全部保留；不叠加向导步骤条。
- 从第 4 页点击危险按钮后，进入既有进度页；服务端进度页仍显示两阶段 account-steps 与 `DeletionSubscriptionReminder`；错误页仍显示错误卡、重试与订阅提示；完成页 `doneLocal` 不变。
- 进度/错误/完成期间 `backRef` 仍返回 `true` 拦截返回；`AccountDeletionGate` 冷启动恢复不变。

## 4. 视觉规格（令牌与尺寸）

沿用 Keel 既有变量（浅色/深色由 `:root` / 主题自动切换），不新增品牌色。

| 元素 | 规格 | 令牌 / 备注 |
|---|---|---|
| 向导壳 `.account-wizard` | `display:flex; flex-direction:column; gap:18px; min-width:0` | 单一 in-flow 子块，隔离宿主 `.account-page` 的 flex gap |
| 进度行 `.account-wizard-progress` | `display:flex; align-items:center; flex-wrap:wrap; gap:8px 12px`；文本 13/600、`letter-spacing:.02em`、`font-variant-numeric: tabular-nums`；`white-space:nowrap` | 文本 `--text-muted`；`margin-top:2px` |
| 进度条 `.account-wizard-progress-bars` | `display:flex; flex:1; gap:6px; min-width:120px`；每段 `height:4px; border-radius:999px; flex:1` | 已到达（≤ 当前步）`--accent-ink`；未到达 `--line-strong`；`aria-hidden="true"` |
| 页面 `.account-wizard-page` | `display:flex; flex-direction:column; gap:18px; min-width:0` | |
| 标题 `.account-wizard-title` | 26px/700、行高 1.25、`letter-spacing:-0.01em`、`text-wrap:balance`、`margin:0`、`color:var(--text)` | `tabIndex={-1}`；无可见焦点框（程序聚焦） |
| 范围摘要 `.account-wizard-scope` | `display:flex; flex-direction:column; gap:3px; padding:10px 12px; border:1px solid var(--line-strong); border-radius:12px; background:var(--surface)`；标签 12/600 `--text-muted`；值 15/600 `--text` | 页 3/4 共用；只读文本，不承载交互；浅色边界约 1.71:1（较 `--line` 更清晰） |
| 范围卡片 `.account-choice` | 沿用既有：`margin:0; border:0; padding:0; display:flex; flex-direction:column; gap:10px`；`.account-radio` 68px、26px 单选、选中 `--accent` 边 + `--accent-dim` | 不改现有卡片视觉 |
| 离线/提示短句 | 14px/1.5、`--text-muted`，左侧 16px 信息图标，`display:flex; gap:8px; align-items:flex-start`；图标 `margin-top:2px; flex:none` | 14px 不用 13px；提示用 `--text-muted` |
| 密码标签行 `.account-field-label` | 沿用：label 15/600 `--text`；`.account-required` 12/600 徽标（`--accent-dim` 底、`--accent-border` 边、`--accent-ink` 字、`padding:1px 6px`、圆角 999） | 0.3.71 已有，保留 |
| 密码输入框（向导内） | `.account-wizard .password-input > input`：`min-height:52px; border-radius:14px; padding:14px 46px 14px 14px; font-size:17px`；眼睛按钮 44×44 居右 | 既有 `.password-input` 全局结构不改，向导内覆盖尺寸 |
| 错误条 `.account-wizard-error` | `display:flex; gap:8px; align-items:flex-start; padding:10px 12px; border:1px solid var(--danger-border); border-radius:12px; background:var(--danger-bg-soft); color:var(--danger-ink); font-size:13.5px; line-height:1.5; font-weight:500`；图标 16px `margin-top:2px` | 第 2 页 `formError + retryHint`，`role="alert"` |
| 后果列表 `.account-wizard-consequences` | `margin:0; padding-left:20px; display:flex; flex-direction:column; gap:8px; font-size:16px; line-height:1.5; color:var(--text-body)`；`li::marker{color:var(--text-muted)}` | 页 3 |
| 勾选卡片 `.account-understand` | 沿用 0.3.71：整行可点卡片，`padding:12px 14px; border:1.5px solid var(--line-strong); border-radius:14px; background:var(--surface); font-size:17px; line-height:1.45; color:var(--text)`；选中 `.checked` 用 `--accent` 边 + `--accent-dim` 底；checkbox 20×20 | 页 3；热区 ≥48px |
| 确认正文 `.account-wizard-confirm-body` | `margin:0; font-size:16px; line-height:1.55; color:var(--text)` | 页 4 `confirmBody` |
| 按钮区 `.account-wizard-actions` | `display:flex; flex-direction:column; gap:12px; margin-top:6px` | |
| 主按钮 `.account-wizard-primary` | 全宽、`min-height:52px; padding:13px 16px; border-radius:14px; background:var(--accent); color:var(--on-accent); font-size:16px; font-weight:600; line-height:1.3; text-align:center` | 对齐 TermsGate `.terms-primary`；`:active{filter:brightness(.92)}`；`:disabled{opacity:.78; cursor:default}`；`:focus-visible{outline:2px solid var(--focus-ring); outline-offset:2px}` |
| 危险按钮 `.account-wizard-danger` | 同主按钮尺寸/字重/圆角；`background:var(--danger); color:var(--on-danger)` | 仅第 4 页；`:disabled{opacity:.78; cursor:default}`；focus ring 同上 |
| 次按钮 `.account-wizard-secondary` | 全宽、`min-height:50px; padding:12px 16px; border-radius:14px; background:transparent; border:1px solid var(--text-faint); color:var(--text); font-size:15.5px; font-weight:500; line-height:1.3; text-align:center` | 对齐 TermsGate `.terms-secondary`；边框用 `--text-faint`（浅色 5.27:1）而非 `--line-strong`；focus ring 同上 |
| 过渡 | 仅按钮 `filter 120ms ease`；页面切换无动画；`prefers-reduced-motion: reduce` 下 `transition:none` | 不改既有全局 motion 规则 |

- **深色适配**：全部使用既有变量；`--danger` 深色为 `#F87171`、`--on-danger` 为 `#0B1220`、`--danger-bg-soft` 深色为 `rgba(248,113,113,.12)`，错误条与危险按钮对比度按既有 token；进度条当前段深色 `--accent-ink #5EEAD4`。
- **安全区**：`.keel-app` 已统一提供顶部 `env(safe-area-inset-top)` 与底部 `var(--keel-safe-bottom)`；`AccountDeletionPage` 不重复叠加。第 4 页按钮仍在页面流末尾，可随内容滚动，不被底部安全区遮挡（宿主 `.content` 已留 padding）。

## 5. 状态派生与数据流

### 5.1 新增的纯视图状态

```ts
type FormStep = "scope" | "password" | "review";
const [formStep, setFormStep] = useState<FormStep>("scope");
```

- 不新增 phase、不新增业务状态、不改 `accountDeletion.ts`、不改 `onBack`/`onDone` 契约。
- 当前向导页派生：

```ts
const wizardStep: 1 | 2 | 3 | 4 = confirming
  ? 4
  : formStep === "scope"
    ? 1
    : formStep === "password"
      ? 2
      : 3;
```

- `confirming` 的语义由「底部最终确认 sheet 打开」扩展为「位于向导第 4 页」；`submittedServer` 语义不变（最终确认/提交锁定范围）。其余 state/ref 全部保留：
  `phase`、`password`、`understood`、`wantServer`、`online`、`retrying`、`cancelPromptOpen`、`cancelPromptOpening`、`cancelPromptError`、`formError`、`submittedServer`、`pollReady`、`deleteError`、`promptDialogRef`、`deleteButtonRef`、`receiptAlreadyAcceptedRef`。
- 移除：`dialogRef`、`useDialogFocus(confirming, dialogRef, closeConfirm, ".account-confirm-cancel")`、`account-confirm-*` / `.sheet` 确认 JSX。保留：`useDialogFocus(cancelPromptOpen, promptDialogRef, () => closeCancelPrompt())`。

### 5.2 事件流

| 触发 | 处理 | 结果 |
|---|---|---|
| 第 1 页选范围 | `handleScopeChange(server)`：范围变化时 `setWantServer(server); setUnderstood(false)` | 清除已勾选，要求按新范围重新确认；不清密码、不弹提示 |
| 第 1 页「下一步」 | 守卫 `if (!online && wantServer) return;` 后 `setFormStep("password")` | 进入页 2；密码已有值则直接显示，按钮可用 |
| 第 1 页「取消」/背/顶栏返回/系统返回 | `onBack` / `backRef` 返回 false | 离开删除页（父级行为不变） |
| 第 2 页输入 | `setPassword(v); setFormError("")` | 清除旧错误条；空密码显示短提示 |
| 第 2 页「下一步」或回车 | 守卫 `password.trim()` 非空 → `setFormStep("review")` | 进入页 3；**不**调 API、不弹提示、不删除 |
| 第 2 页「上一步」/系统返回/顶栏返回 | `setFormStep("scope")` | 回页 1，密码保留 |
| 第 3 页勾选 | `setUnderstood(checked)` | 未勾选提示隐藏/出现 |
| 第 3 页「下一步」 | 守卫 → 本机 `openConfirm()`；服务端 `setCancelPromptOpen(true)`（清 `cancelPromptError`） | 本机进页 4；服务端弹订阅提示 sheet（仍留页 3） |
| 订阅提示「管理订阅」成功 | `openCancelPromptManagement` → `closeCancelPrompt()` | 留在页 3，焦点回 `deleteButtonRef`；不删除 |
| 订阅提示「管理订阅」失败/离线/无 purchases | 既有错误处理 | 留在 sheet，显示既有错误；不删除 |
| 订阅提示「不去」 | `continueAfterCancelPrompt()` → `openConfirm()` | `submittedServer=true`，进页 4 |
| 订阅提示遮罩/Esc/系统返回 | `closeCancelPrompt()` | 留在页 3，焦点回主按钮 |
| 第 3 页「上一步」/系统返回/顶栏返回 | `setFormStep("password")` | 回页 2，勾选保留 |
| 第 4 页危险按钮 | `submit()` | 既有提交；`setConfirming(false)`、`setPhase("progress")` → 进度页；成功/失败/轮询/错误/返回拦截逻辑不变 |
| 第 4 页「上一步」/系统返回/顶栏返回 | `closeConfirm()` | `setConfirming(false)` 回页 3；滚动到页首并聚焦第 3 页标题（步骤切换 effect，§6.3） |
| 提交失败（本机异常 / 服务端非 `NETWORK`、`RATE_LIMITED`、`INTERNAL` 的错误） | 既有 `setRetrying(false); setPhase("form"); setPassword(""); setFormError(...)` **+ `setFormStep("password")`**；`submit()` 与 `retrySubmit()` 两处都补 | 回到页 2，显示错误条，密码清空，范围与勾选保留；等待用户重新输入 |
| `retryFromError` 走 `retrySubmit` 失败 | 同上（`retrySubmit` 补 `setFormStep("password")`） | 回页 2 显示错误条 |
| 进度/错误/完成期间返回 | `backRef` 返回 true | 拦截（不变） |
| 冷启动 `AccountDeletionGate` | 不变 | 不变 |

- `openConfirm()` 保持既有守卫 `if (!password.trim() || !understood || phase !== "form") return;`，并写入 `submittedServer`；不再需要 `setFormStep("review")` 的额外兜底，因为只有第 3 页入口可达（若需要可加，不影响）。
- `handleScopeChange(server)` 改为：`if (server === wantServer) return; setWantServer(server); setUnderstood(false);`（范围真正变化才清勾选；原生 radio 重复点击已选项不触发 change，防御性 `===` 判断保留）。
- `handleDeleteClick` 改名建议 `handleReviewNext`（或保留原名但只挂第 3 页主按钮）；内部守卫与分支保持等价。第 4 页危险按钮直接 `submit()`，不再经 `handleDeleteClick`。
- 第 2 页回车守卫改为「密码非空且 `phase==="form"` 且 `formStep==="password"`」，不再检查 `understood`。

### 5.3 页内元素的 `id` 与 `aria`

| 元素 | id | 说明 |
|---|---|---|
| 进度文本 | `keel-account-delete-wizard-progress` | `t.account.stepProgress(wizardStep, 4)`；进度条 `ol` `aria-hidden="true"`；作为 H2 的 `aria-describedby` 目标 |
| 页面标题 | `keel-account-delete-wizard-title` | 每步唯一 H2；`tabIndex={-1}`；`aria-describedby="keel-account-delete-wizard-progress"`；`section aria-labelledby` 指向它 |
| 第 1 页离线提示 | `keel-account-delete-offline-note` | 仅离线渲染；`role="status"`（既有） |
| 第 1 页离线服务端提示 | `keel-account-delete-offline-server-note` | 仅离线且 `wantServer`；`role="status"`；主按钮禁用时 `aria-describedby` |
| 第 2 页密码标签行 | — | `label htmlFor="keel-account-delete-password"` + `.account-required` |
| 第 2 页密码输入 | `keel-account-delete-password` | 既有 id 不变，避免破坏 PasswordInput 测试；`aria-describedby` 条件化：`formError` → error；空密码且无错误 → hint；非空且无错误 → 省略 |
| 第 2 页要求提示 | `keel-account-delete-password-hint` | `role="status" aria-live="polite" aria-atomic="true"`；空密码且无 `formError` 时条件渲染（否则不渲染） |
| 第 2 页错误条 | `keel-account-delete-password-error` | `role="alert"`；有 `formError` 时条件渲染（否则不渲染） |
| 第 2 页主按钮 | — | `aria-describedby` 指向当前渲染的 hint 或 error；满足后移除 |
| 第 3 页勾选 checkbox | — | 未勾选时 `aria-describedby="keel-account-delete-review-requirement"`，勾选后移除 |
| 第 3 页要求提示 | `keel-account-delete-review-requirement` | 同上；`!understood` 时条件渲染 |
| 第 3 页主按钮 | — | 未勾选时 `aria-describedby="keel-account-delete-review-requirement"`；`ref={deleteButtonRef}` |
| 订阅提示 sheet | `keel-account-delete-cancel-sub-title`（既有） | 结构、焦点、按钮不变 |
| 第 4 页危险按钮 | — | 不使用 `ref={deleteButtonRef}`；`aria-describedby` 不指向任何要求（账号已满足前置条件） |

- 图标：提示信息图标、错误警示图标均由内联 SVG 绘制（`className="account-wizard-icon"`，16×16，`aria-hidden="true"`，`focusable="false"`）；信息图标圆 + `i` 竖线/点，警示图标三角 + 感叹号。可替换 0.3.71 `RequirementIcon`；如保留 `RequirementIcon` 只保留非 ready 的信息态（或删掉 ready 态与 `.account-requirement*` 样式）。
- 画面文案不再使用「步骤」「State」等额外 eyebrow；进度文本已是唯一进度语义。

## 6. 返回、取消、焦点与滚动

### 6.1 `backRef.current` 建议顺序

```ts
backRef.current = () => {
  if (cancelPromptOpen) {
    closeCancelPrompt();
    return true;
  }
  if (confirming) {
    closeConfirm();
    return true;
  }
  if (phase === "progress" || phase === "error" || phase === "done") {
    return true;
  }
  if (formStep === "review") {
    setFormStep("password");
    return true;
  }
  if (formStep === "password") {
    setFormStep("scope");
    return true;
  }
  return false; // 第 1 页交还父级离开删除页
};
```

依赖数组：`[backRef, confirming, cancelPromptOpen, phase, formStep]`；清理时仍 `backRef.current = null`。

### 6.2 返回/取消行为矩阵

| 当前位置 | 顶栏返回 / Android 系统返回 | 页面次按钮 | 结果 |
|---|---|---|---|
| 第 1 页 | 交还父级（离开删除页） | 「取消」`onBack` | 离开删除页，与既有 0.3.71 表单阶段一致 |
| 第 2 页 | 回第 1 页（`formStep="scope"`） | 「上一步」 | 留在删除页，密码保留 |
| 第 3 页 | 回第 2 页（`formStep="password"`） | 「上一步」 | 留在删除页，勾选保留 |
| 第 3 页 + 订阅提示 sheet | 关闭 sheet 回第 3 页 | sheet「不去」= 进第 4 页；「管理订阅」成功 = 回第 3 页；失败留在 sheet | 见 §3.4 |
| 第 4 页 | 回第 3 页（`confirming=false`） | 「上一步」`closeConfirm` | 留在删除页，**不删除** |
| 进度页 | 拦截（`return true`） | — | 不可返回（不变） |
| 错误页 | 拦截（`return true`） | 只保留既有「重试」；若要改回表单由重试流程决定 | 不可返回（不变） |
| 完成页 | 拦截（`return true`） | — | 由父级在 `onDone` 后处理（不变） |
| 冷启动 `AccountDeletionGate` | 拦截 | — | 不变 |

- Esc 键：订阅提示 sheet 由 `useDialogFocus` 负责关闭；其余页面 Esc 无特殊行为（与 App 浏览器/壳环境一致），不新增监听。
- 第 4 页取消只有「上一步」；不再有「取消」按钮（避免与上一步同义重复，也避免在最终确认页出现两个非危险出口）。

### 6.3 焦点与滚动

1. **进入页面与切换页面（含首次挂载、前进、上一步、第 4 页、订阅提示「不去」进第 4 页、失败回页 2）**：
   - **首次挂载也聚焦页 1 H2**：主宿主 `AccountPage.tsx:331` 在 `deleting=true` 时替换整块内容，触发按钮（`AccountPage.tsx:561-568`）被卸载，焦点落到 `body`，不存在可保留的「既有焦点」（Vera P3-2）。因此不做首屏跳过。
   - 将焦点移到当前页 H2（`titleRef.current.focus({ preventScroll: true })`）；标题 `tabIndex={-1}` 且带 `aria-describedby="keel-account-delete-wizard-progress"`，可同时读出标题与「步骤 X / 4」。
   - 将滚动容器回到页首：**不得假定一定存在 `.content`**（`KeelApp.tsx:2651-2657` 的 terms-stale 宿主直接挂在无滚动容器的 `.page-body` 下，见 §11 与 P3-6）。实现时从 H2 向上查找最近的可滚动祖先（`overflow-y` 为 `auto`/`scroll`），有则 `scrollTo({ top: 0 })`；找不到时退回 `titleRef.current?.scrollIntoView({ block: "start" })`（无滚动容器时聚焦仍提供上下文且不抛错）。
   - 用「上一次 `wizardStep`」比较替代首屏 skip-ref，天然兼容 StrictMode 开发模式双调用 effect（`client/ios/src/main.tsx:71`、`client/android/src/product.tsx:22`、`packages/ui/src/devMain.tsx:32`）：
     ```ts
     const previousStepRef = useRef<number | null>(null);
     useEffect(() => {
       if (phase !== "form") return;
       if (previousStepRef.current === wizardStep) return;
       previousStepRef.current = wizardStep;
       let scroller = titleRef.current?.parentElement ?? null;
       while (scroller) {
         if (/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) break;
         scroller = scroller.parentElement;
       }
       if (scroller) scroller.scrollTo({ top: 0 });
       else titleRef.current?.scrollIntoView({ block: "start" });
       titleRef.current?.focus({ preventScroll: true });
     }, [phase, wizardStep]);
     ```
   - StrictMode 二次执行 effect 时 `previousStepRef` 已是同一 `wizardStep`，直接 return，不会首屏重复聚焦；`phase` 从 `progress`/`error` 回到 `form` 时按 `wizardStep` 变化触发聚焦。
2. **关闭订阅提示 sheet**：沿用 `closeCancelPrompt()` 聚焦 `deleteButtonRef`（第 3 页主按钮「下一步」）；不触发步骤变化，因此不抢标题焦点。
3. **第 4 页返回第 3 页**：`closeConfirm()` 只 `setConfirming(false)`（在向导模式下不再调用 `deleteButtonRef.current?.focus()`）；`confirming` 变化触发上文步骤切换 effect，统一滚动到页首并聚焦第 3 页标题。这样不会把焦点留在已卸载的危险按钮上，也不会因聚焦屏幕下方按钮把视口拉走。订阅提示 `closeCancelPrompt()` 无步骤变化，仍按既有逻辑聚焦 `deleteButtonRef`（第 3 页主按钮）。
4. **危险按钮**：进入第 4 页不自动聚焦；Tab 才可达；避免误触。H2 聚焦后，Tab 顺序依次为标题（程序焦点）→ 摘要/正文（非交互）→ 危险按钮 → 上一步；这与旧 sheet 的「初始焦点在取消，再 Tab/回绕到确认」同等保守（Vera D2 专项意见）。
5. **失败回页 2**：`wizardStep` 变化触发滚动顶部 + 聚焦标题；错误条 `role="alert"` 自动播报；密码输入框为空，用户直接输入即可清除错误条。
6. **`retrying` 期间**：主按钮禁用；不额外移动焦点。进度页出现后由既有进度页逻辑接管。

## 7. 安全门禁核对（相对 0.3.71 / Bug 4）

| 门禁 | 0.3.71 现状 | 本稿 | 结论 |
|---|---|---|---|
| 密码必填 | `password.trim()` 非空才可点击删除；服务端提交必带密码 | 第 2 页主按钮禁用 + 第 3 页主按钮守卫 + 第 4 页 `submit()` 守卫保留；第 2 页不可跳过：第 1 页只能进第 2 页 | 不削弱 |
| 确认勾选 | `understood` 必须为 true 才启用删除按钮 | 第 3 页主按钮 `disabled={!understood \|\| retrying}`，同一页勾选；第 4 页不可绕过（进入第 4 页前需经第 3 页守卫）；第 1 页范围真正变化时 `setUnderstood(false)`，需按新范围文案重新勾选 | 不削弱，更直观 |
| 最终确认 | 独立底部 sheet：确认 / 取消；范围与正文来自 `submittedServer` | 独立第 4 页：危险按钮 / 上一步；默认焦点不在危险按钮；返回不删除 | 保留独立确认，更郑重 |
| 服务端范围订阅提示 | 点删除且 `wantServer` 时先弹 sheet：「管理订阅」/「不去」；管理成功不删除 | 第 3 页主按钮（服务端范围）触发同一 sheet；「不去」才进第 4 页；管理成功留在第 3 页；失败/离线/无 purchases 不降级 | 完整保留 |
| 范围确认后不可偷换 | sheet 打开时写 `submittedServer`，`submit()` 用快照 | `openConfirm()` 写快照；第 4 页只读展示快照，无范围控件；标题/正文/按钮/提交均取 `submittedServer` | 不削弱；页面隔离更清晰 |
| 进度/错误/完成不可返回 | `backRef` 对 progress/error/done 返回 true | 原样保留 | 不变 |
| 失败关闭 | 非瞬时错误回表单清空密码并显示错误；`NETWORK` / `RATE_LIMITED` / `INTERNAL` 走错误页；本机异常回表单；冷启动 Gate | 逻辑与文案原样保留：仅 `NETWORK` / `RATE_LIMITED` / `INTERNAL` 走错误页，其余（`AUTH_FAILED` / `INVALID_INPUT` / 未知 code）回表单并清空密码；回表单时固定落到第 2 页（`setFormStep("password")`），密码清空、错误条显示、范围与勾选保留；其余失败路径不变 | 不削弱 |
| 离线 | 离线显示提示；服务端选择离线时提交失败/管理订阅禁用 | 第 1 页离线且服务端禁用「下一步」并显示既有 `offlineServerChoiceNote`（更早拦截）；其余离线逻辑不变 | 更严格（失败关闭） |
| 助记词/`FLAG_SECURE` | 删除流程不涉及助记词预览 | 不涉及，不改壳 | 不变 |
| 订阅提醒 | 第 3 页后果清单含 `consequenceSubscription`；进度/错误页含 `DeletionSubscriptionReminder` | 第 3 页按范围列出 3 条后果（含订阅提醒）；第 4 页 `confirmBody` 与进度/错误页既有提醒不变 | 不削弱 |

## 8. DOM 与实现建议

### 8.1 `AccountDeletionPage.tsx`

- 引入 `FormStep`、`formStep`、`wizardStep`、`titleRef`；保留全部既有 state/ref（删除 `dialogRef`）。
- `phase === "form"` 分支不再渲染单页表单 Fragment；改为渲染 `.account-wizard`：
  - 公共进度（文本 `id="keel-account-delete-wizard-progress"`）+ `section.account-wizard-page`（`aria-labelledby="keel-account-delete-wizard-title"`）+ H2（`id="keel-account-delete-wizard-title"`、`aria-describedby="keel-account-delete-wizard-progress"`、`ref={titleRef}`、`tabIndex={-1}`）。
  - `wizardStep` 派生后驱动步骤切换 effect（`phase` + `wizardStep`，`previousStepRef` 比较，见 §6.3）；首次挂载也聚焦页 1 H2。
  - 根据 `wizardStep` 分支四页内容：
    - `1`：`fieldset.account-choice`（两张 `.account-radio`）+ 离线提示 + 操作区（主 `next`，`disabled={!online && wantServer}`，`aria-describedby` 条件指向 `offline-server-note`，点击守卫 `if (!online && wantServer) return;`；次 `cancel` `onBack`）。**注意离线提示位置**：0.3.71 将 `offlineNote` 放在后果列表下方、卡片上方；新页无后果列表，放在页面顶部（标题下、卡片前）即可，保留 `role="status"`。`offlineServerChoiceNote` 放卡片下方。`handleScopeChange` 范围真正变化时清 `setUnderstood(false)`。
    - `2`：`div.field.account-wizard-field`（标签行 `.account-field-label` + `PasswordInput` + 条件渲染的提示/错误条）+ 操作区（主 `next`，`disabled={!password.trim() || retrying}`，`onClick` 进第 3 页；次 `previous`）。回车进第 3 页。输入框与主按钮的 `aria-describedby` 均按 hint/error/省略条件化。
    - `3`：范围摘要 + `ul.account-wizard-consequences`（按 `wantServer` 取 `consequenceServer` 或既有 `consequences`，末尾 `consequenceSubscription`）+ 勾选卡片（未勾选时 checkbox 带 `aria-describedby` 指向要求提示）+ 条件渲染的提示 + 操作区（主 `next`/`handleReviewNext`，`disabled={!understood || retrying}`；次 `previous`）。
    - `4`（`confirming`）：标题 `submittedServer ? confirmTitle : confirmTitleLocal` + 范围摘要（快照）+ `p.account-wizard-confirm-body`（`confirmBody(submittedServer)`）+ 操作区（危险按钮 `submittedServer ? deleteEverywhere : deleteLocal`，`disabled={retrying}`，`onClick={() => void submit()}`；次 `previous` `onClick={closeConfirm}`）。
  - 操作区按钮类按 §4：`.account-wizard-primary` / `.account-wizard-danger` / `.account-wizard-secondary`；不再给表单按钮套 `.settings-actions.page-actions` / `.primary` / `.secondary`（sheet 内按钮不变）。
  - 订阅提示 sheet 保持在 `.account-wizard` 外、条件渲染；原确认 sheet 删除。
- 事件与守卫调整：
  - `closeConfirm()`：只 `setConfirming(false)`（不再调用 `deleteButtonRef.current?.focus()`）；由步骤切换 effect 负责滚动顶部 + 聚焦第 3 页标题。`closeCancelPrompt()` 保持聚焦 `deleteButtonRef`。
  - `handleScopeChange(server)` 加范围变化清勾选：`if (server === wantServer) return; setWantServer(server); setUnderstood(false);`。
  - 第 1 页主按钮 `onClick` 加防御性守卫 `if (!online && wantServer) return;` 后 `setFormStep("password")`（不依赖 `disabled`）。
  - `handleDeleteClick` 可保留函数名并仅挂第 3 页（内部逻辑不变）；或改名 `handleReviewNext`。
  - `submit()`、`retrySubmit()` 失败回 `form` 的 3 处都补 `setFormStep("password")`（见 §5.2 表）。
  - 密码 `onChange` 加 `if (formError) setFormError("");`。
  - `RequirementIcon` 若保留改为纯提示图标（或新增 `WizardIcon({ tone: "info" | "alert" })`）；不再需要 ready/四态文案。
  - 步骤切换 effect 用 `previousStepRef` + `[phase, wizardStep]`（见 §6.3），不依赖 `.content` 存在。
- 不改 `DeletionProgressView`、`DeletionErrorView`、`AccountDeletionGate`、`useAppForeground` 轮询逻辑。

### 8.2 `styles.css`

- **复用**：`.account-radio*`、`.account-understand*`、`.account-choice`、`.account-field-label`、`.account-required`、`.account-offline-note`（可按新间距调整/并入提示行）、`.password-input*` 基础结构、`.account-sub-card*`、进度/错误/sheet 样式。
- **新增**：`.account-wizard`、`.account-wizard-progress`、`.account-wizard-progress-bars`、`.account-wizard-page`、`.account-wizard-title`、`.account-wizard-scope`（含 label/value）、`.account-wizard-field`、`.account-wizard-error`、`.account-wizard-consequences`、`.account-wizard-confirm-body`、`.account-wizard-actions`、`.account-wizard-primary`、`.account-wizard-danger`、`.account-wizard-secondary`、`.account-wizard-icon`、`.account-wizard-requirement`（提示行可复用旧 `.account-requirement` 改造）。
- **清理/替换**：删除仅 0.3.71 单页使用的 `.account-flow`、`.account-flow-step`、`.account-flow-step .field`、`.account-step-heading`、`.account-step-num`、`.account-flow-note`、`.account-requirement.ready`、`.account-requirement-icon`（如改造为 `.account-wizard-icon`）、`.account-password-hint`（改用 `.account-wizard-requirement`）、`.account-confirm-scope`、`.account-confirm-warn`（`styles.css:2398`，已无引用）、`.primary.account-confirm-danger` 及 `.account-confirm-cancel` 相关旧规则（先 grep 确认无其他引用）。`.account-understand` 保留（0.3.71 样式）；`.account-field-label`/`.account-required` 保留。删除前用 grep 确认无其他组件/测试依赖；`.account-wizard-scope` 边框按 §4 用 `--line-strong`。
- 不修改 `.primary`、`.secondary`、`.settings-actions` 等全局规则；新按钮样式限定 `.account-wizard-*` 作用域，避免向其他页面泄漏。
- 媒体查询：`@media (prefers-reduced-motion: reduce) { .account-wizard-primary, .account-wizard-danger, .account-wizard-secondary { transition: none; } }`；不新增固定宽度/高度，`min-width:0` 防止 flex 子项溢出，文字允许换行。

### 8.3 `i18n.ts`

- `Strings.account` 类型与 en/zh 两处同步增删（详见文案表）。新增 `stepReview`、`stepProgress`、`next`、`previous`、`consequenceServer`、`confirmTitleLocal`；改值 `stepVerify`、`passwordHint`、`needAgree`；不再使用的单页键 `stepDelete`、`flowLocal`、`flowServer`、`needBoth`、`needPassword`、`ready` **从类型与 en/zh 中删除**（测试同步，避免死文案与键集合测试歧义）；`confirmTitle` 复用为服务端第 4 页标题，`confirmBody`、`consequences`、`consequenceSubscription`、`choice*`、`understand*`、`deleteLocal`/`deleteEverywhere`、`offline*`、`cancel`、`required`、`passwordLabel`/`passwordPlaceholder`、订阅提示与进度/错误全套既有键保留。
- `stepProgress` 类型 `(current: number, total: number) => string`；zh `步骤 ${current} / ${total}`；en `Step ${current} of ${total}`。
- 不在本页渲染的历史键（`subWarning*`、`subManage*`、`confirmDeleteAnyway`、`cancelSubPromptIos/Android/StillAvailable`、`confirm` 等）保持现状，不在本次清理范围。

### 8.4 `accountDeletion.test.ts`（实现阶段同步更新）

- 现有 36 个测试中，断言行号/文案/单页结构/确认 sheet 的用例需按本稿更新；新增向导用例建议至少锁：
  1. 四页分支：`formStep` / `confirming` 派生与每页唯一 H2、步骤文本 `progress(wizardStep, 4)`、4 段进度条 `aria-hidden`、进度文本 id 与 H2 `aria-describedby`；
  2. 第 1 页：默认本机、离线提示、离线+服务端主按钮禁用且 `aria-describedby` 指向提示、点击处理器有 `!online && wantServer` 守卫、在线可进第 2 页；范围真正变化时 `setUnderstood(false)`（切换后第 3 页需重新勾选；同范围不变）；
  3. 第 2 页：必填徽标、空密码主按钮禁用 + hint 条件渲染、非空启用且两者不渲染、回车只进第 3 页不调 `handleDeleteClick`、错误条 `role="alert"` + `retryHint`、编辑清除错误、输入框 `aria-describedby` 按 error/hint/省略条件化；
  4. 第 3 页：范围摘要、按范围后果数组（本机 `consequences` / 服务端 `consequenceServer` + `consequenceSubscription`）、未勾选禁用 + checkbox/主按钮 `aria-describedby` 指向提示、勾选后启用并移除描述；服务端点击仍先开订阅提示 sheet（`cancelPromptOpen`），`continueAfterCancelPrompt` → `openConfirm` 写 `submittedServer`；订阅提示 sheet 原有断言保留；
  5. 第 4 页：无确认 sheet DOM、无 `dialogRef`/`useDialogFocus(confirming...)`；默认不聚焦危险按钮；标题/摘要/正文/危险按钮均取 `submittedServer`；返回守卫 `confirming → closeConfirm`；危险按钮调 `submit`；
  6. `backRef`：订阅提示 → 关提示；第 4 页 → 回第 3 页；进度/错误/完成 → true；第 3 页 → 第 2 页；第 2 页 → 第 1 页；第 1 页 → false；依赖含 `formStep`；
  7. 失败回填：`submit` / `retrySubmit` 失败回 `form` 时都有 `setFormStep("password")` + `setPassword("")` + `setFormError`；`NETWORK`/`RATE_LIMITED`/`INTERNAL` 仍走错误页；
  8. 焦点/滚动：`previousStepRef` + `[phase, wizardStep]` effect 首次挂载与步骤变化均滚动页首 + 聚焦标题、StrictMode 二次调用不重复；滚动查找最近可滚动祖先、无 `.content` 时不抛错；`deleteButtonRef` 只挂第 3 页主按钮；订阅提示关闭聚焦 `deleteButtonRef`；
  9. 文案键一致性：en/zh 键集合一致，新增/改值/删除键按文案表（6 个旧键已从类型与 en/zh 删除）；CSS 断言新类与令牌（scope 边框 `--line-strong`）、删除旧类含 `.account-confirm-warn`。
- 不夸大测试形态：现有测试为 Node + 源文件/正则断言，无真实 DOM 渲染；真实 App 走查仍需在构建/设备验收时补（见 §11）。

## 9. 双语文案

完整逐键对照与变更状态见 `docs/design/account-deletion-steps-copy-20261227.md`。本稿新增/改值摘要：

| 键 | zh-Hans | en | 状态 |
|---|---|---|---|
| `stepScope` | 选择删除范围 | Choose what to delete | 复用 |
| `stepVerify` | **输入密码** | **Enter password** | 改值（原「输入密码并确认 / Enter password and confirm」） |
| `stepReview` | 确认删除后果 | Review before deleting | 新增 |
| `confirmTitle` | 确认删除账号？ | Delete this account? | 复用（服务端第 4 页标题） |
| `confirmTitleLocal` | 确认删除本机数据？ | Delete local data? | 新增 |
| `stepProgress(current, total)` | 步骤 {current} / {total} | Step {current} of {total} | 新增 |
| `next` | 下一步 | Next | 新增 |
| `previous` | 上一步 | Back | 新增 |
| `required` | 必填 | Required | 复用 |
| `passwordHint` | **输入密码后可继续。** | **Enter your password to continue.** | 改值（原长句） |
| `needAgree` | **勾选「我明白」后可继续。** | **Check “I understand” to continue.** | 改值（原「还需完成：…」） |
| `consequenceServer` | 服务端账号、会员与订阅绑定将被删除。／本机密钥、钱包、聊天与本地数据也将被删除，且不可恢复。 | The server account, membership and subscription binding will be deleted.／Keys, wallet, chats and local data on this device will also be deleted and can’t be restored. | 新增（2 条） |
| `deleteEverywhere` / `deleteLocal` | 删除账号 / 删除本机数据 | Delete account / Delete local data | 复用（危险按钮文案） |
| `confirmBody(server)` | 既有 | 既有 | 复用（第 4 页正文） |
| `consequences` / `consequenceSubscription` | 既有 | 既有 | 复用（第 3 页本机后果） |
| `understandLocal` / `understandServer` | 既有 | 既有 | 复用（第 3 页勾选） |
| `choiceLocal` / `choiceServer` / `choiceLocalNote` / `choiceServerNote` | 既有 | 既有 | 复用（第 1 页卡片 + 第 3/4 页摘要值） |
| `offlineNote` / `offlineServerChoiceNote` | 既有 | 既有 | 复用（第 1 页） |

- 第 3 页服务端后果为何新增 `consequenceServer` 而不复用 `consequences`：既有 `consequences` 写「本机密钥、钱包、聊天与本地数据将被删除 / 只能通过助记词重新导入」，未覆盖服务端账号、会员与订阅绑定；服务端范围需要在确认前完整说明云端口径。`consequenceSubscription` 两范围共用。
- 第 4 页服务端标题复用 `confirmTitle`（不变）；本机标题新增 `confirmTitleLocal`，避免把「仅删除本机数据」写成「删除账号」。
- 第 2 页错误仍沿用 `formError`（既有 `deletionErrorText`）+ 空格 + `retryHint`；不改错误分类与文案。

## 10. 状态矩阵与验收清单

高保真 `account-deletion-steps-20261227.html` 覆盖 14 个状态：

1. 步骤 1 · 在线（默认本机选中）
2. 步骤 1 · 离线选服务端（主按钮禁用 + 两条离线提示；切回本机恢复可用、提示消失）
3. 步骤 2 · 空密码（下一步禁用 + 短提示）
4. 步骤 2 · 已输入（下一步启用、提示消失）
5. 步骤 2 · 密码错误（错误条 `role=alert`，密码清空）
6. 步骤 3 · 本机（未勾选 → 下一步禁用 + 提示；本机 3 条后果）
7. 步骤 3 · 服务端（未勾选 → 下一步禁用 + 提示；服务端 3 条后果）
8. 订阅提示 sheet（服务端，管理订阅 / 不去）
9. 订阅提示 sheet · 打开失败（错误条，管理订阅仍可重试）
10. 订阅提示 sheet · 设备不支持（无 purchases，管理订阅禁用）
11. 步骤 4 · 最终确认（服务端：标题/摘要/正文/危险按钮「删除账号」）
12. 步骤 4 · 最终确认（本机：危险按钮「删除本机数据」）
13. 进度 · 服务端（既有进度页 + 订阅提醒）
14. 进度 · 本机（既有进度页）

浏览器验收（本地高保真）：

- 每个状态在深色/浅色、zh-Hans/en 下无未翻译键、无控制台报错。
- 390×844 与 320×568 宽度无横向溢出；200% 文字缩放下标题/按钮/进度条换行不截断。
- 交互全链路：第 1 页切换范围 → 下一步 → 第 2 页输入 → 下一步 → 第 3 页勾选 →（服务端）订阅提示 → 不去 → 第 4 页 → 上一步回第 3 页（不删除）；本机路径直接第 4 页；点击危险按钮进入进度页。另验：第 3 页本机勾选 → 返回第 1 页改选服务端 → 再回第 3 页勾选已清空、需重新勾选。
- 键盘焦点环可见，Tab 顺序符合 §6.3；无危险按钮自动聚焦。
- 订阅提示 sheet：Esc/遮罩关闭、焦点返回第 3 页主按钮；管理订阅失败/不支持/离线分支与 0.3.71 一致。

后续实现验收（交给主 PM / 评审）：

- `npm run typecheck --workspace @keel/ui` 通过；定向测试（`accountDeletion.test.ts` 及引用 AccountDeletion 的 UI 测试）通过；Rhea 代码评审 + Vera 设计一致性复核。
- 真实 App 内视觉走查（深浅色、zh/en、320px、200% 字号、离线、长文案、错误回填、订阅提示各分支、首屏与步骤切换焦点、Android 返回键与顶栏返回、iOS 安全区、KeelApp terms-stale 宿主）在 0.3.72 构建后补；高保真无法替代真实宿主走查。重点补验：无 `.content` 的 terms-stale 宿主（`KeelApp.tsx:2651-2657`）长内容滚动/聚焦；浅色下未选勾选卡片边框 `--line-strong`（约 1.71:1，本次已把摘要卡边框提升为 `--line-strong`）的可辨识度。

## 11. 非目标与已知风险

- **不改** `accountDeletion.ts` 状态机、删除范围默认值、提交/轮询/恢复协议、`KeelApp.tsx` 的 `deleting` 接线、`SettingsScreen` 顶栏、`onBack`/`onDone` 契约、壳/原生/安全设置。
- **不改** 进度页/错误页/完成页/冷启动 Gate 的信息架构与返回拦截。
- **不新增** 范围变更确认提示、密码强度提示、助记词备份入口、订阅管理内嵌页面。
- **保留** 既有 `subWarning*`/`subManage*` 等未渲染键与旧测试的清理边界；不在本稿顺手清理其他历史死键。
- **风险 1（需真实走查）**：第 4 页取代 sheet 后，Android 系统返回与顶栏返回都由 `backRef` 回第 3 页；需在真实壳确认滚动复位不越过顶部安全区，且键盘关闭后的焦点/滚动表现正常。
- **风险 2（宿主与滚动）**：`KeelApp.tsx:2651-2657` 的 terms-stale 删除宿主直接渲染在 `.page-body` 下，无 `.content` 滚动容器（`.page-body` 无 `overflow-y:auto`，`.keel-app` 为 `overflow:hidden`），`scrollIntoView`/长内容滚动在该宿主可能无效或被裁剪。本稿不授权改 `KeelApp.tsx`；§6.3 的 effect 已改为查找最近可滚动祖先、找不到再 `scrollIntoView`，不抛错且仍聚焦 H2；0.3.72 构建后在该宿主实走验证（若长内容确实被裁剪，由主 PM 决定是否另批补宿主样式）。
- **风险 3（已由 Vera 确认）**：第 4 页不再有 `useDialogFocus` 的焦点陷阱（非 modal）；用户 Tab 可移动到顶栏返回/页面其他区域，属全页向导预期行为，不视为门禁削弱；危险按钮仍需用户主动 Tab 到达或点击。Vera D2 专项评审已确认**不需要**保留 sheet 或焦点陷阱；H2 聚焦后第一次 Tab 到危险按钮，与旧 sheet 初始焦点在取消、一次 Tab 到确认同等保守。
- **风险 4（浅色边界）**：摘要卡边框已从 `--line`（约 1.29:1）提升为 `--line-strong`（约 1.71:1）；未选勾选卡片仍为 `--line-strong`。文字对比度全部达标；真实 App 浅色走查时留意分组可辨识度，必要时另批提升到 `--border-control`（同值）或更强 token，不阻塞本稿。

## 12. 评审记录

- V1（2026-12-27）：送 Vera 设计评审，报告 `/Users/wesley/Library/Application Support/Claude-3p/side-session-notes/local_974f671a-73d1-4917-9868-c528f456a7e5/vera-report-account-deletion-steps-review-20261227.md`（SHA-256 `5db2393641d76dc446683cc8ec26a62a6c70d986fb14413b60afe5dcae919b68`）。
  - 结论：**PASS**（P0 0 / P1 0 / P2 0；P3 7 项非阻塞）。D1–D9 全部同意；D2 专项确认无需保留底部 sheet 或焦点陷阱；门禁零削弱；三文件 SHA 与实报一致；高保真 14 状态、I18N、对比度核对通过。
  - P3 回填（7 项全部处理，其中 P3-7 部分采纳）：
    - P3-1 勾选跨范围保留 → 采纳：`handleScopeChange` 范围真正变化时 `setUnderstood(false)`；不清密码、不弹提示；高保真与验收清单同步。
    - P3-2 读屏/首屏焦点/StrictMode → 采纳：进度文本加 id `keel-account-delete-wizard-progress`，H2 加 `aria-describedby`；首次挂载也聚焦页 1 H2（触发按钮被卸载，焦点落 body）；effect 改用 `previousStepRef` + `[phase, wizardStep]`，兼容 StrictMode。
    - P3-3 页 1 Next 防御性守卫 → 采纳：处理器加 `if (!online && wantServer) return;`。
    - P3-4 第 2 页输入框 `aria-describedby` 条件化 → 采纳（error / hint / 省略）；并采纳可选建议：第 3 页未勾选时 checkbox 也 `aria-describedby` 指向要求提示。
    - P3-5 文档小不一致 → 采纳：§8.3 统一为删除 6 个旧键；§7 失败分类改为仅 `NETWORK`/`RATE_LIMITED`/`INTERNAL` 走错误页、其余回表单；ASCII 示例改为 `wrongPassword` + `retryHint` 并注明实际取 `deletionErrorText`；清理清单加 `.account-confirm-warn`。
    - P3-6 宿主与滚动 → 采纳：§6.3 effect 查找最近可滚动祖先，无 `.content` 时退回 `scrollIntoView`；§10/§11 增加 terms-stale 宿主走查项。
    - P3-7 浅色边界 → 部分采纳：`.account-wizard-scope` 边框提升为 `--line-strong`；未选勾选卡片保持 `--line-strong`，真实 App 浅色走查再评估。
  - 回填后三文件 SHA 更新，送 Vera 做窄复核。
- V1 窄复核（2026-12-27）：Vera 复核 P3 7 项回填，结论 **PASS**（P0/P1/P2 0），报告 `vera-report-account-deletion-steps-rereview-20261227.md`（SHA-256 `5c19ab3fac8b353d9c2fda51314d826791370e52565ca7b8bb5235fbf20b7e7d`）；备注「均采纳」措辞与 P3-7 部分采纳不一致，已统一为「7 项全部处理，其中 P3-7 部分采纳」。
- 实现评审（2026-12-27，0.3.72 工作区，未提交）：
  - 实现文件 SHA-256：`AccountDeletionPage.tsx` `f9627f54b504890889fd60466ced02e6eb0c534105b2c17404eb8ababe413a95`、`styles.css` `e2c407fb16bb7731d0aa8ab4871dfc22b6fc6f873589ee3ac0660c2fcf690ac8`、`i18n.ts` `8f01e5ec3f0774686c8bada33e975fd0e794b087644e3cd0c139dc1667a14737`、`accountDeletion.test.ts` `8018b4c449132a4bb454661c33480839dd8eb2d3b33240e6a16d3b206434684b`。
  - 单独授权同步：`packages/ui/test/settingsIa.test.ts` 旧断言要求删除页 Cancel 用 `className="secondary"`，与 §8.3 冲突；经主 PM 单独授权仅改该条断言（期望改为 `account-wizard-secondary`，属性分行用 `\s+` 匹配）与注释，文件其余未动，SHA-256 `92a104719b18b80eda7147750dc901d94dc58dd17bd53c113781febefc667d21`。
  - Vera 实现一致性复核：**PASS**（P0/P1/P2 0；P3 4 项非阻塞），报告 `vera-report-account-deletion-steps-impl-review-20261227.md`（SHA-256 `8ecd5c71d967c9facb564388069465482150734c3af5a82f7c0687869bf50037`）。
  - Rhea 代码评审：**PASS**（P0/P1/P2 0；P3 2 项非阻塞），报告 `/tmp/keel-account-deletion-steps-review-20261227/rhea.md`（SHA-256 `242514b75b9430c76984600b0cd437ce7f28815347f41d49a641cd0753fe9da3`）。
  - P3 处置说明：
    - 真实 App 走查与独立复跑（Vera P3-1 / Rhea P3-1）：留待 0.3.72 构建后真机验收执行（§10/§11 清单）。
    - 页 2 `handlePasswordNext` 守卫补 `!retrying`（Vera P3-2）：当前状态机下页 2 不可能在 `retrying=true` 渲染（重试中 `phase="error"` 或整页按钮 `disabled`），无行为差异；为保持已评审 SHA 不变不修改，后续如引入重试中可编辑表单再补。
    - 死规则清理（Vera P3-3 / Rhea P3-2）：`.account-wizard-field .field` 对现 DOM 永不命中；`.account-wizard-secondary:disabled` 为预留禁用态（测试仍断言该规则）。两者无行为影响，不阻塞本批，留待后续样式清理批次统一处理。
    - 文档记录（Vera P3-4）：`settingsIa.test.ts` 单条断言同步已在本节记录。
  - 验证结果：`npm run typecheck --workspace @keel/ui` exit 0；`settingsIa.test.ts + accountDeletion.test.ts` 61/61；`npm test --workspace @keel/ui` 全量 1737/1737 通过。
