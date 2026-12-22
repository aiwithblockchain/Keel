# Keel · 订阅与删除数据的产品提示设计（2026-12-21）

> **状态**：产品/交互提示设计建议稿（2026-12-21 更新，2026-12-22 架构 Stage③ 三项合并裁决已落稿），**产品确认项（Q1–Q4）均已按用户口径定稿；服务端确认删除流程的技术依赖结论（deletion_jobs 异步 + status 轮询 + 本地状态机 + 服务端 pending 阻断）已由总架构师 + Cloudflare 给出并补入 §3.4.4/§8，套餐已确认 Workers Paid（R2 Paid / Observability Paid），无需升级**。**2026-12-22 架构 Stage③ 合并裁决**：①正常成功路径 `phase=done` 即全部完成——进度页只展示服务器删除阶段，壳在 `done` 内同步完成本地擦除与 marker 清理，UI 收到 `done` 直接完成/回引导，不单列可见本地擦除阶段；②所有 `INTERNAL` 统一走可重试通用恢复路径（中性文案），UI 不凭 `sawServerPhase` 区分本地擦除失败与服务端 500/TLS；`NETWORK`=offline、`RATE_LIMITED`=timeout 保留；③仅本机删除使用独立标题/正文，明确仅删除本机数据、不涉及/不会删除服务器数据，且不展示服务器步骤。配套评审高保真：`docs/design/subscription-cancel-prompt-hifi-20261221.html`（取消订阅提示 6 态）、`docs/design/subscription-delete-progress-hifi-20261221.html`（删除进度/错误恢复/仅本机/返回引导 5 态）。与总架构师 + Cloudflare PM 对服务端事实的核对结论对齐；本轮只出设计，**不改实现代码、不操作任何设备**（用户真机正在自测沙盒订阅，不触达真机/模拟器）。
>
> **起因**：用户提问「不取消订阅但销毁本地和服务器数据，订阅还能继续吗？」。服务端事实已由总架构师/Cloudflare PM 核对：Keel 无取消订阅服务端能力，删除账号/清除本机数据均不会取消 Apple/Google 的自动续订；Apple/Google 仍会继续扣费，而服务端删号后 Keel 会员权益、交易绑定与恢复购买能力会丢失。
>
> **用户已确认的可接受口径（2026-12-21）**：如果 Keel 本地与服务器账号都彻底删除后，用户仍可通过系统订阅管理取消，则可以接受。事实：iOS 订阅绑定 Apple 账户，删除 Keel 数据/账号或卸载 App 后仍可在「设置 → Apple 账户 → 订阅」（或 App Store → 头像 → 订阅）取消；Android 在 Google Play →「付款和订阅 → 订阅」取消；与 Keel 服务端是否保留无关。因此**无需为取消订阅保留服务端绑定或新增取消 API**，但必须在删除前把「删除不会取消续订」与「删除后仍可在系统订阅管理中取消」讲清楚。
>
> **用户明确的新流程（2026-12-21）**：当用户选择「同时删除服务器账号」时，**弹出专门的「是否现在取消订阅」提示界面**，说明可现在取消、也可稍后按系统路径取消，并完整展示 iOS/Android 取消路径。选择「现在取消」→ 跳转系统订阅管理（复用 `manageSubscriptions` / `openMembershipManagement`，不新增 API、不谎报已取消；不可用/失败给系统路径）；选择「稍后，继续删除」→ 关闭提示，继续原有密码、勾选与最终确认流程。从系统页返回时**不得自动删除**，保留表单状态让用户继续或取消。仅清除本机仍保留删除页提示与「管理订阅」入口，**不弹此二选一**。
>
> **删除流程（2026-12-21 简化；2026-12-22 架构 Stage③ 合并裁决更新）**：用户确认后**停留在删除进度界面**，进度页展示服务器删除阶段「服务器数据正在删除…」并等待服务端确认；壳在 `phase=done` 内同步完成本地擦除与 marker 清理，UI 收到 `done` 直接完成并回引导页，**不单列可见的本地擦除阶段**。所有 `INTERNAL` 统一走可重试通用恢复路径（中性文案「删除尚未完成，请重试/重新检查状态」），UI 不区分本地擦除失败与服务端 500/TLS；`NETWORK`=offline、`RATE_LIMITED`=timeout 保留，重试走 `account_delete_status` 复查。仅本机删除使用独立标题/正文，明确「仅删除本机数据，不涉及/不会删除服务器数据」，不展示服务器步骤。期间禁止返回、重新登录、恢复购买或再次订阅；服务端删除失败/超时/离线留在进度/错误页可重试，**不先擦本地**。**Q4 已取消（不做本地延迟提醒）**。Q3 文案同步已按推荐确认执行。

---

## 1. 结论摘要

1. **删除账号/清除数据不会取消订阅**：必须让用户在删除前明确知道「自动续订仍在商店侧继续扣费，需自行到 App Store / Google Play 取消」，且提供「管理订阅」入口或对应商店路径说明；Keel 无法代为取消，也不能把「打开商店页」说成「已取消」。同时明确告知**删除后仍可取消**：哪怕本机与服务器账号已彻底删除或卸载 App，仍可在系统订阅设置中取消 Keel 订阅（iOS：设置 → Apple 账户 → 订阅 / App Store → 头像 → 订阅；Android：Google Play → 付款和订阅 → 订阅），以此作为用户可接受口径。
2. **选择服务端删除时弹出专用「要现在取消订阅吗？」提示界面（用户明确要求）**：包含完整 iOS/Android 系统取消路径与「删除后仍可取消」说明；「现在取消」调用既有 `openMembershipManagement` / `manageSubscriptions` 跳系统订阅管理（不新增取消 API、不谎报取消；离线/不可用/失败在提示内说明并保留路径与重试/稍后）；「稍后，继续删除」关闭提示、保留服务端选项与表单状态，不提交删除；系统返回/遮罩/Esc 与「稍后」等价。从系统页返回 **绝不自动删除**，表单状态保留供用户继续或取消。
3. **不阻断删除（非强制拦截）且仅本机不弹此提示**：保留现有「密码 + 勾选 + 最终确认」安全流程；两档删除范围写清各自订阅后果、确认弹层做第二次明确确认（范围标签/订阅提醒/固定系统取消路径）。**仅清除此设备**不弹「现在/稍后」二选一界面，仅保留删除页订阅提示与「管理订阅」入口（高亮卡）。
4. **三种操作后果必须区分**：退出登录（保账号/会员/订阅，保留本机聊天）、仅清除此设备（保服务端账号/会员/订阅绑定，可同助记词恢复；订阅仍续费）、同时删除服务端账号（会员/交易/绑定随删不可恢复；未取消的订阅仍扣费；无法恢复购买/迁移旧订阅，需先取消当前订阅再重新订阅）。
5. **恢复购买与新地址口径写清（Q3 已确认按推荐执行）**：服务端删号后重建同地址/新地址都**不能**找回旧订阅；`MEMBERSHIP_CONFLICT`（409）不能再只写「用原账号登录或恢复购买」，需补充「若原账号已删除，请先在 App Store / Google Play 取消当前订阅后重新订阅」；`addressBindingNote`、`restoreNone`、条款/隐私中英文同步更新。
6. **服务端删除进度与完成（用户明确要求；2026-12-22 Stage③ 合并裁决）**：确认后停留在进度页，展示服务器删除阶段「服务器数据正在删除…」并等待服务端确认；壳在 `phase=done` 内同步完成本地擦除与 marker 清理，UI 收到 `done` 即全部完成、直接回引导/登录页，**不单列可见本地擦除阶段**。期间禁止返回、重新登录、恢复购买或再次订阅；失败/超时/离线留在进度/错误页可重试，**不先擦本地**。所有 `INTERNAL` 统一走可重试通用恢复（中性文案「删除尚未完成，请重试/重新检查状态」），UI 不凭 `sawServerPhase` 区分本地擦除失败与服务端 500/TLS；`NETWORK`=offline、`RATE_LIMITED`=timeout 保留，重试经正常 `account_delete_status` 复查。仅本机删除使用独立标题/正文，明确不涉及/不会删除服务器数据、不展示服务器步骤。**取消本地延迟提醒方案（Q4）**。
7. **技术实现（总架构师 + Cloudflare 结论已出，含 2026-12-22 Stage③ 合并裁决，不新增取消订阅 API）**：删除前取消订阅提示与跳转仍复用现有 `openMembershipManagement`，不新增取消订阅 API、不谎报已取消；服务端确认删除流程按 §3.4.4 实现——保留 `deletion_jobs` 异步（不做同步单请求）、新增 `POST /v1/account/delete/status` 轮询至 `done`、扩展 `secure/account-delete.json` 状态机与 `pending` 根门禁、新增 IPC `account_delete_status`（锁库可调用）、服务端 `pending` 期间阻断重登/恢复/购买/WS 并 WS 4409 踢出；`phase=done` 内壳同步完成本地擦除与 marker 清理后 UI 才收到 `done` 并回引导。需服务端/契约增量（套餐已确认 Workers Paid（R2 Paid / Observability Paid），无需升级）。未来若要做「删数据但保留/可恢复订阅」或需要区分本地擦除失败与服务端错误，需另立隐私/契约评审与新契约信号，不在本方案。

---

## 2. 事实口径与现状缺口

### 2.1 三种操作对照（面向用户与客服用语一致）

| 操作 | 本机数据 | 服务端账号 | 会员权益 / 恢复购买 | 商店自动续订 | 用户要知道的一句话 |
|---|---|---|---|---|---|
| **退出登录** | 保留（刷新令牌删除，聊天保留） | 保留 | 保留，不受影响 | 不受影响 | 退出登录不会删除账号或取消订阅 |
| **仅清除此设备上的数据** | 擦除 | 保留 | 保留；用同一助记词重新导入可恢复会员 | 仍在续订，需到商店取消 | 删本机不影响服务端账号/会员，也不会取消自动续订 |
| **同时删除服务端账号** | 服务器确认完成后由壳在 `phase=done` 内同步擦除并清理标记（UI 直接回引导） | 先删除并等待服务端确认完成（不可恢复） | 会员、交易记录、绑定随删，不可恢复；无法恢复购买或迁移旧订阅 | 仍在续订，需到商店取消 | 删账号不会取消订阅，仍会扣费；旧订阅找不回，再订阅前先取消当前订阅 |

补充事实（写清但不在 UI 展开长文）：
- 仅清本机且丢失助记词：无法再登录，会员剩余时长无法转移，但商店订阅仍继续扣费，仍可在商店取消。
- 服务端删号后取消失败/未取消：Apple/Google 按自己的规则保留并扣费；Keel 侧无权益，恢复购买会 `MEMBERSHIP_CONFLICT`；需先在 App Store / Google Play 取消当前订阅，再重新订阅。
- **现状与新流程差异（技术结论见 §3.4.4）**：服务端删号提交后 worker 后台完成，现有客户端 `core.accountDelete` 在提交后即擦本机；新流程要求改为先等待服务端确认删除完成，壳在 `phase=done` 内同步完成本地擦除与 marker 清理，UI 收到 `done` 直接回引导（不单列可见本地擦除阶段）。服务端当前无删除状态查询端点，`handleVerify` 也不检查 `deletion_jobs`；现已确定保留 `deletion_jobs` 异步、新增 `POST /v1/account/delete/status`、轮询至 `done` 才由壳完成本地擦除并清理标记，服务端 `pending`/`running` 期间拦截重登/恢复/购买/WS 并 WS 4409 踢出；详见 §3.4.4/§8。
- **删除后仍可取消（用户确认的可接受口径）**：订阅关系存在 Apple/Google 账户侧，不依赖 Keel 服务端留存；彻底删除 Keel 数据与账号、甚至卸载 App 后，用户仍可通过系统订阅管理取消，不会被 Keel 数据删除阻断。UI 必须同时说明「删除不会取消」与「删除后去哪里取消」。

### 2.2 现有提示为什么不够（只读核对）

- `packages/ui/src/AccountDeletionPage.tsx:149-281`：表单只有两条通用后果（本机擦除/不可恢复）+ 密码 + 一句勾选 + 现有确认弹层（只写「本地数据将立即擦除，且不可恢复」）；**完全没有订阅/自动续订提示，也没有管理订阅入口；选择「同时删除服务端账号」时没有任何取消订阅引导**。
- `packages/ui/src/i18n.ts:1481-1514 / 2393-2425`：`account.*` 现有 `choiceLocalNote` 只说「服务端账号与登录保留」；`choiceServerNote` 只说先签名提交再擦本机；`confirmBody` 对两档相同，**没区分本地/服务端后果，也没提恢复购买/新地址**。
- 退出登录确认 `i18n.ts:1684-1687 / 2590-2593` 只说删除刷新令牌、聊天保留，未提账号/会员/订阅不受影响；容易与「删除」混淆。
- 管理订阅仅会员页有入口：`membershipPurchase.ts:874-883` `openMembershipManagement`（`PurchaseAdapter.manageSubscriptions`），删除页/确认弹层不可达；会员状态为 active/checking/processing 时用户也是从设置进入删除页，没有提醒。
- 冲突文案 `membershipI18n.ts:298-299 / 449` `errorConflict`：「该订阅已绑定其他账号，请用原账号登录或恢复购买。」对「原账号已删除」用户是误导；`addressBindingNote`（`260-261 / 416-417`）只说换地址不可用，未说删服务端账号后恢复购买失效。
- 条款/隐私：`i18n.ts:993-994 / 1925-1926`（Account deletion）未提「删除不取消订阅」；`1046 / 1978`（支付记录）只说账本随服务端账号删除，未明确商店订阅仍由 Apple/Google 扣费、需另行取消。

---

## 3. 推荐方案：删除前讲清、删除时二次确认、删除进度与完成后提示

### 3.1 删除账号页信息层级（入口不变：设置 → 账号 → 危险操作 → 删除账号）

```text
┌─ 删除账号 ─────────────────────────────┐
│ 后果（3 条）                             │
│ • 此设备上的密钥、钱包、消息与本地数据库被擦除。│
│ • 此操作不可恢复，只能用助记词重新导入。    │
│ • 删除不会取消自动续订的商店订阅；如有订阅， │  ← 始终显示一行（覆盖未知/孤儿订阅）
│   仍需在 App Store / Google Play 取消。    │
│                                          │
│ ┌─ ⚠ 删除不会取消自动续订 ─────────────┐ │  ← 已有订阅/会员检查中/处理中时高亮卡
│ │ 你的 Keel Plus 由 App Store 自动续订。│ │
│ │ 删除账号或本机数据都不会停止扣费。     │ │
│ │ [ 管理订阅 ]  或  商店取消路径说明     │ │  ← 复用现有 manageSubscriptions；失败给路径
│ │ 需要在商店中确认取消；Keel 不会代为取消。│ │
│ │ 删除后仍可取消：设置 → Apple 账户 →    │ │  ← 用户可接受口径，始终写清
│ │ 订阅（或 App Store → 头像 → 订阅）。     │ │
│ └──────────────────────────────────────┘ │
│                                          │
│ 删除范围（说明已补充订阅后果）             │
│ ○ 仅清除此设备上的数据                    │
│   服务端账号、会员与订阅绑定保留……         │
│ ○ 同时删除服务端账号                      │
│   会员、交易记录与订阅绑定随账号删除……     │
│                                          │
│ 密码 [____________]                       │
│ ☑ 我明白……（随范围动态文案，含订阅提醒）    │
│ [ 仅删除本机数据 / 删除账号（含服务端） ]   │
│ [ 取消 ]                                  │
└──────────────────────────────────────────┘
```

规则：
- **入口位置**：保留当前入口，不新增设置一级菜单；删除页在「后果」下方插入订阅提示区（高亮卡在有订阅风险时显示）。**当用户把删除范围切到「同时删除服务端账号」时，立即打开 §3.2 专用「要现在取消订阅吗？」提示界面**（每次从另一档切到服务端档触发一次）；仅清除本机不弹该提示。
- **始终显示的一行**（后果第 3 条）：覆盖会员状态未知、FREE 但商店有未取消订阅、grace/retry 等情况，避免只靠本地会员状态判断而漏提示。
- **高亮卡显示条件**：当前会员状态为 active / processing / checking（未知）或已识别到购买渠道（App Store / Google Play）时显示；已知 FREE 且无渠道记录时只保留上面一行即可。
- **「管理订阅」按钮（删除页高亮卡，主要服务仅清除本机及静态提示）**：复用现有 `openMembershipManagement()` → 商店管理页；不新增服务端接口、不调用任何取消 API。按钮文案用「管理订阅 / Manage subscription」（与会员页一致）；不要写「取消订阅」承诺已取消。
  - 可用时（iOS 当前支持，Android 若 adapter 支持同理）：主按钮「管理订阅」。
  - 不可用（桌面只读/设备不支持/离线）：不显示可点按钮或禁用并附说明：「请在 iPhone 设置 → Apple 账户 → 订阅（或 App Store → 头像 → 订阅）或 Google Play → 付款和订阅 → 订阅 中取消」。
  - 打开失败：内联错误「无法打开商店订阅管理，请手动前往 App Store / Google Play 取消。」不谎报状态，不影响继续删除。
  - 返回页面后保留已选范围/勾选状态（不自动提交、不自动刷新会员状态为已取消）。
- **「删除后仍可取消」提示**：高亮卡、§3.2 专用提示与确认弹层固定附系统取消路径（iOS：iPhone「设置 → Apple 账户 → 订阅」（或 App Store → 头像 → 订阅）→ 选择 Keel → 取消订阅；Android：Google Play →「付款和订阅 → 订阅」→ 取消），说明「彻底删除 Keel 账号或本机数据、甚至卸载 App 后，仍可在系统订阅管理中取消 Keel 订阅」。不要求保留服务端绑定来支持取消；不要在删除页写「删除后无法取消」。
- **两档范围说明更新**：
  - 仅清除此设备：保留「服务端账号与登录保留」，补「会员与订阅绑定保留；用同一助记词重新导入可恢复会员；自动续订仍需在商店另行取消」。
  - 同时删除服务端账号：保留「先删除服务端账号、会员、交易记录与订阅绑定；服务器确认删除完成后再擦除此设备上的数据并返回引导页」，补「删除期间不可返回、重新登录、恢复购买或再次订阅；原订阅无法恢复购买或迁移到新地址；未取消的自动续订仍会扣费，再订阅前请先在商店取消当前订阅」。
- **勾选**：仍只需一个勾选（不增加第二勾选门槛）；文案随所选范围动态变化并包含订阅提醒（见 §4.1）。

### 3.2 专用「要现在取消订阅吗？」提示界面（仅选择「同时删除服务端账号」时弹出）

选择「同时删除服务器账号」后立即弹出（不清空/不替换表单；这是独立确认界面，不是静态提示）：

```text
┌─ 要现在取消订阅吗？ ────────────────────┐
│ 删除服务器账号不会取消自动续订。           │
│ 你可以现在前往系统订阅管理取消，也可以     │
│ 稍后自行取消；选择「稍后」不会阻止删除。    │
│                                          │
│ 稍后取消方式（删除后仍可用）               │
│ iPhone：设置 → Apple 账户 → 订阅（或      │
│ App Store → 头像 → 订阅）→ 选择 Keel →    │
│ 取消订阅                                  │
│ Android：Google Play → 付款和订阅 → 订阅   │
│ → 取消                                    │
│                                          │
│ 即使账号已彻底删除或卸载 Keel，仍可通过以上 │
│ 系统设置取消；Keel 不会代为取消，也不会自动 │
│ 得知取消结果。                            │
│                                          │
│ [          现在取消          ]  ← 主按钮   │
│ [        稍后，继续删除       ]  ← 次按钮  │
└──────────────────────────────────────────┘
```

规则：
- **触发时机**：仅当删除范围从其他选项切换到「同时删除服务器账号」时弹出一次；选择「仅清除此设备上的数据」不弹此界面（仍保留删除页静态提示/高亮卡）。提示打开时不提交删除、不改变服务端档选择；背景表单保留已填密码/勾选（不丢失）。
- **内容**：明确「删除服务器账号不会取消自动续订」、提供两项选择、完整展示 iOS 与 Android 取消路径（当前平台对应行可优先/高亮显示，另一平台仍完整可见）、说明「删除后仍可取消」与「Keel 不会代为取消，也不会自动得知取消结果」。路径文案按用户给定原样：
  - iOS：iPhone「设置 → Apple 账户 → 订阅」（或 App Store → 头像 → 订阅）→ 选择 Keel → 取消订阅；
  - Android：Google Play →「付款和订阅 → 订阅」→ 取消。
- **现在取消**：调用既有 `openMembershipManagement()`（底层 `PurchaseAdapter.manageSubscriptions`）跳系统订阅管理页；**不新增取消 API、不自行调用取消、不谎报已取消**。
  - 调用中按钮禁用并显示「正在打开…」；防重复点击。
  - 打开成功：关闭提示并进入系统订阅页；**不提交删除、不标记已取消**。从系统页返回 App 时只恢复原删除表单（服务端档已选、密码/勾选保持内存原状态；密码不落盘/不持久化），**不自动删除、不自动提交、不自动重开提示**；用户可继续填写并点删除进入最终确认，或点表单「取消」离开。
  - 打开失败（抛错/返回不可用）：提示保持打开，错误行 `cancelSubPromptOpenFailed`（role=alert），保留系统路径；主按钮变「重试打开」；用户仍可点「稍后，继续删除」。
  - 离线：显示 `cancelSubPromptOffline`，禁用「现在取消」；不尝试跳转/不谎报；「稍后，继续删除」可用（表单照既有 `effectiveDeleteServer` 只清本机并显示离线说明）。
  - 桌面/无购买管理入口（无 adapter / `manageSubscriptions` 不可用）：禁用「现在取消」并显示 `cancelSubPromptUnavailable`，完整展示 iOS/Android 系统路径；「稍后，继续删除」可用。不发起无效跳转。
  - 返回 App 若期间发生锁屏/杀进程/重装：绝不自动删除；密码输入不持久化，必要时回到删除页/账号页由用户重新开始（无残留定时器或延迟提交）。
- **稍后，继续删除**：关闭提示，服务端档保持选中；不提交删除、不跳过原流程；焦点返回触发单选/表单；用户仍需输入密码、勾选、点击删除并在最终确认弹层确认。可修改范围或点「取消」离开。
- **系统返回 / Esc / 遮罩 / 关闭**：与「稍后，继续删除」等价（关闭提示、保留表单、不删除、不自动提交）；Android 返回键先关提示不退出页面；iOS 无 edge-swipe 退提示。不额外增加「放弃删除」二次弹窗。
- **焦点与无障碍**：`role="dialog"` `aria-modal="true"` `aria-labelledby` 指向标题；打开时焦点移到弹窗标题/首个操作（沿用 `useDialogFocus`），焦点困在弹窗内，关闭后回到服务端单选；错误行 `role="alert"`；按钮触控热区 iOS ≥44pt、Android ≥48dp；键盘 Tab 顺序为 现在取消 → 稍后 →（错误时重试）；屏幕阅读器读出完整路径。
- **不阻断删除**：不要求用户在系统页完成取消后才能删除（商店不返回取消回执）；不自动帮用户取消/不轮询订阅状态；「稍后」可直接继续删除。
- **仅本机不弹**：选择「仅清除此设备上的数据」不出现此提示；删除页仍显示订阅提示行/高亮卡与「管理订阅」入口（见 §3.1）。

### 3.3 删除确认弹层（第二次确认，不阻断删除）

```text
┌─ 确认删除账号？ ─────────────────────────┐
│ [仅删除本机]  或  [删除账号（含服务端）]   │  ← 范围标签，防选错范围
│                                          │
│ 仅本机：本地数据将立即擦除，且不可恢复。    │  ← 按范围显示后果
│ 服务端账号、会员保留，可用助记词恢复；     │
│ 删除不会取消自动续订。                     │
│ 含服务端：先删除服务端账号、会员、交易记录  │
│ 与订阅绑定；服务器确认删除完成后，再擦除   │
│ 此设备上的数据并返回引导页。删除期间不可   │
│ 返回、重新登录、恢复购买或再次订阅；未取消 │
│ 的自动续订仍会继续扣费。                   │
│                                          │
│ ⚠ 删除不会取消订阅，如有订阅请到商店取消。  │  ← 有订阅风险时高亮一行
│   删除后仍可在系统订阅设置中取消（设置 →   │  ← 固定说明，消除“删了就不能取消”担忧
│   Apple 账户 → 订阅 / Google Play 订阅）。 │
│                                          │
│ [        仍要删除        ]  ← 破坏性主按钮 │
│ [        取消        ]                    │
└──────────────────────────────────────────┘
```

规则：
- 标题保留「确认删除账号？」；主按钮在存在订阅提示时用「仍要删除 / Delete anyway」，否则沿用「删除 / Delete」；`取消` 保留。
- 本弹层只做**删除前最终确认**：不再放「管理订阅」次按钮（取消订阅引导已由 §3.2 专用提示承担；仅本机场景由删除页高亮卡承担）；如需取消，用户可在 §3.2「现在取消」或删除后按系统路径取消。
- 不要求用户在商店完成取消后才能删除（商店无回执给 Keel，且不阻断删除是原则）；不自动帮用户勾选/取消任何东西。
- 确认后：含服务端进入 §3.4 删除进度（只展示服务器删除阶段等待确认；`phase=done` 内壳同步完成本地擦除与 marker 清理，UI 收到 `done` 直接回引导，不单列本地擦除阶段），**不立即擦本机**；仅本机档直接本地擦除并回引导/短暂完成态，使用独立本机标题/正文、不展示服务器步骤（见 §3.4.5）。进度页技术依赖（deletion_jobs 异步、status 轮询、本地状态机/根门禁、服务端 pending 阻断）见 §3.4.4。
- 弹层 `role="dialog"`、焦点管理沿用 `useDialogFocus`；破坏性主按钮样式与现有确认弹层一致，不新增误导性默认焦点。

### 3.4 删除进度、错误恢复与完成状态（服务端确认即完成；Stage③ 合并裁决）

> **2026-12-22 架构 Stage③ 三项合并裁决（定稿，覆盖旧「可见两阶段」界面描述）**：
> 1. **正常成功路径 `phase=done` = 全部完成**：进度页只展示服务器删除阶段；壳在 `phase=done` 内同步完成本地擦除与 marker 清理，UI 收到 `done` 直接完成/回引导，不单列可见的本地擦除阶段。仅本地擦除失败/重试不再承诺专用文案。
> 2. **所有 `INTERNAL` 统一走可重试通用恢复路径**：使用中性文案「删除尚未完成，请重试/重新检查状态」；UI 不凭 `sawServerPhase` 区分本地擦除失败与服务端 500/TLS；`NETWORK`=offline、`RATE_LIMITED`=timeout 保留；重试走正常 `account_delete_status` 复查；未来若要区分需新增契约信号并另立项。
> 3. **仅本机删除使用独立标题/正文**：明确「仅删除本机数据，不涉及/不会删除服务器数据」，不复用「服务器已确认删除完成」措辞，不展示服务器步骤。

#### 3.4.1 进度页线框（无返回、无关闭；单可见服务器阶段）

适用范围：**选择「同时删除服务器账号」**。仅清除本机不进入本页服务器流程，使用 §3.4.5 的独立本机进度。

```text
┌─ 删除账号 ─────────────────────────────┐
│  [●] 服务器数据正在删除…                 │  ← 唯一可见阶段：等待服务端确认
│                                          │
│  正在等待服务器确认删除完成。             │
│  请保持应用打开并停留在本页面。           │
│  删除期间不能返回、重新登录、恢复购买或   │
│  再次订阅。                              │
│                                          │
│ ┌─ ⚠ 删除不会取消自动续订 ─────────────┐ │
│ │ 未取消的自动续订仍会继续扣费；请到商店 │ │
│ │ 取消（删除后仍可取消）：               │ │
│ │ iOS：设置 → Apple 账户 → 订阅（或      │ │
│ │ App Store → 头像 → 订阅）→ Keel → 取消 │ │
│ │ Android：Google Play → 付款和订阅 →    │ │
│ │ 订阅 → 取消                            │ │
│ └──────────────────────────────────────┘ │
│  （无返回、无取消、无关闭按钮）            │
└──────────────────────────────────────────┘
→ 收到 phase=done（全部完成）：壳已同步完成本地擦除与 marker 清理；
  UI 直接回调 onDone() 回到引导/登录页（不显示单独本地擦除阶段、不滞留完成页）。
```

#### 3.4.2 状态与动画（单可见阶段）

- **唯一可见阶段「服务器数据正在删除…」**：用户最终确认后停留在进度页并立即进入本页；如需先提交删除请求，也属于本阶段等待态。文案「正在等待服务器确认删除完成」。服务端保留 `deletion_jobs` 异步，客户端通过 `POST /v1/account/delete/status` 轮询至 `done`（详见 §3.4.4）；**不得把提交成功/Accepted 当作删除完成，不得伪造百分比或倒计时**。不渲染第二阶段步骤或「本地数据正在擦除…」页面。
- **完成（`phase=done` = 全部完成）**：壳在 `phase=done` 内同步完成本地擦除与 marker 清理，全部成功后才向 UI 返回 `done`；UI 收到 `done` 不切任何本地擦除阶段、不滞留完成页，直接完成并回调 `onDone()` 回到引导/登录页。**服务端尚未确认或壳未完成本地擦除与标记清理时，UI 不视为完成、不自行先擦本机**。
- **动画（UI-first）**：进度页使用克制的环形/线性不确定进度动画；点击/确认后先立刻切到进度页并运行后台删除/查询逻辑。收到 `done` 后直接回引导/登录页，不新增第二阶段的转场动画。尊重 `prefers-reduced-motion`（改为静态状态与文字）。动画不得阻塞状态查询或擦除逻辑。
- **停留与禁止操作**：进度/错误期间无返回/关闭按钮；`backRef` 拦截 Android 返回键与系统返回（进度/错误态均拦截）；iOS 不提供侧滑/关闭；禁止跳转设置/会员/登录/恢复购买/再次订阅。App 切后台再回来仍停留在当前进度/错误态，前台恢复时重新对齐/查询状态，不自动返回表单。
- **页面订阅提醒**：进度态、错误态与仅本机进度均保留「未取消的自动续订仍会继续扣费」与系统取消路径（可复用固定说明/精简路径卡），说明删除后仍可取消、Keel 不代为取消也不自动得知结果。

#### 3.4.3 失败、超时、离线与重试（INTERNAL 统一通用恢复）

- **服务端阶段失败（离线/网络错误/超时/服务端错误/本地擦除失败）**：留在进度页的错误态（不回到表单、不跳主界面、不回退仅清本机），显示错误标题/说明 + 「重试」；订阅提醒与系统取消路径仍在。按错误码分三种文案：
  - `NETWORK`（offline）：「当前离线，服务器数据尚未确认删除，此设备上的数据尚未擦除。请联网后重试。」
  - `RATE_LIMITED`（timeout）：「等待服务器确认超时，服务器数据可能仍在删除中。请重试以继续查询；此设备上的数据尚未擦除。」
  - **所有 `INTERNAL`（含服务端 500/TLS、以及壳在 `done` 内本地擦除失败等）**：统一走可重试通用恢复路径，使用中性标题「删除尚未完成」与正文「请重试以重新检查删除状态。」；UI **不保留 `sawServerPhase` 分支**，不区分本地擦除失败与服务端 500/TLS，不展示 `localEraseErrorTitle`/`localEraseErrorBody`/`localEraseRetry` 或「重试擦除」专用文案/按钮。未来若需区分本地擦除失败，须新增契约信号并另立项。
- **重试（架构已定）**：进度/恢复错误态下「重试」一律走正常 `account_delete_status` / `POST /v1/account/delete/status` 复查/幂等轮询同一删除任务（新接口只读、幂等、限流，统一 404/401），不创建多个删除任务、不跳过确认、不把 POST 受理当完成、不触发本地擦除；重试期间回到进度等待态并禁用重试按钮（显示「正在重试…」）。页面停留时轮询，达到阈值转手动重试并保留已持久化状态；不无限自动重试；网络恢复后也必须重新拿到 status `done` 才完成回引导。提交前签字/校验失败尚未进入删除任务时，仍沿用 close-fail 回表单，不进入本错误流。
- **不得猜测完成**：任何错误/超时/离线、`pending`/`running`/`failed`、统一 404/401 等响应都**不视为完成、UI 不自行擦本地**，不把「查不到账号」自行当成完成；只有 `POST /v1/account/delete/status` 明确返回 `done` 且壳已完成 `done` 内本地擦除与 marker 清理，UI 才完成并回引导。离线/断网发起服务端删除返回 `NETWORK`，**不降级为仅清本机**。
- **仅本机**：不进入服务端等待阶段；确认后直接本地擦除并回引导，使用独立本机标题/正文（见 §3.4.5），失败沿用现有本地错误提示与重试。
- **不做本地延迟提醒（Q4 已取消）**：不新增本地时间戳、本地延迟提醒或引导页横幅；等待与重试全部由进度/错误页承载。
- **无障碍**：进度容器 `role="status"` `aria-live="polite"`，仅在进入进度或状态切换时播报一次；错误态 `role="alert"`；重试按钮 iOS ≥44pt / Android ≥48dp；错误出现时焦点移至错误标题/重试按钮；减弱动态下保留文字状态。

#### 3.4.4 进度页技术依赖（总架构师 + Cloudflare 结论 + Stage③ 合并裁决）

> 本节记录技术实现约束，不改产品交互/界面文案。

- **异步删除，不做同步单请求**：保留 `deletion_jobs` 异步模型；`POST /v1/account/delete` 写 `pending`，受理后 `ctx.waitUntil(runJob)` 立即推进，并由 cron `*/5` 兜底；失败持续退避重试，不再 7 天转 `failed`。
- **状态查询接口**：新增 `POST /v1/account/delete/status`，**不带 access token**，使用客户端提交前持久化的 `address+nonce` 凭据；返回 **`pending` | `running` | `done` | `failed`**；接口只读、幂等、限流，统一 404/401。`pending`/`running` 保持进度等待，`failed` 进入错误态可重试；**`done` 表示壳已在同一阶段内同步完成服务端确认后的本地擦除与 marker 清理**，UI 收到 `done` 直接完成回引导，不单列可见本地擦除阶段。
- **客户端本地状态机**：扩展持久化文件 `secure/account-delete.json`，明确区分 `intent/submitting`、`accepted/pending`、`confirmed/done`、`erase_failed`；`Accepted` 不等于完成。壳在 `phase=done` 内同步完成本地擦除与 marker 清理，成功后才返回 `done`；`erase_failed` 仅作壳内部恢复/重试状态，不向 UI 暴露为专用分型。离线/断网发起服务端删除返回 `NETWORK`，**不降级为仅清本机**。
- **根门禁与冷启动恢复**：`pending` 期间根门禁全屏进度页，不可返回/进入首启、登录、设置、聊天；新增 IPC `account_delete_status` 供轮询与冷启动恢复，锁库可调用；旧 `Accepted` marker 迁移不得提前擦除。
- **服务端 pending 阻断**：`pending`/`running` 期间拦截 `challenge`/`verify`/`refresh`/`access`/WS/会员提交/`ASSN`/`push`，并对 WS `4409` 踢出；`G3` 签名格式不变。
- **UI 错误分型（Stage③）**：`NETWORK`→offline、`RATE_LIMITED`→timeout；**所有其他失败（`INTERNAL`/generic 等）统一走可重试通用恢复**，中性文案见 §4.1；UI 不使用 `sawServerPhase` 区分本地擦除失败与服务端 500/TLS；重试统一走 `account_delete_status` 复查。未来若要区分本地擦除失败需新增契约信号并另立项。
- **服务端/契约增量**：需服务端与契约增量（套餐已确认 Workers Paid（R2 Paid / Observability Paid），无需升级）；本轮只出设计，不改代码。

#### 3.4.5 仅本机删除进度（独立标题/正文，不展示服务器步骤）

- **独立文案**：仅清除此设备使用独立标题 `account.progressLocalOnlyTitle`「正在删除本机数据…」与正文 `account.progressLocalOnlyBody`「仅删除本机数据，不涉及服务器数据，也不会删除服务器数据。请保持应用打开并停留在本页面。」；**不复用** `progressLocalTitle`/`progressLocalBody` 的「服务器已确认删除完成」措辞，也**不展示**服务器步骤列表（无「服务器数据已删除」/「本地数据正在擦除」两步）。
- **流程**：确认后直接本地擦除并回引导/短暂完成态，不进入服务端等待，不调用服务端删除；失败沿用现有本地错误提示与重试（不涉及服务器删除）。
- **订阅提醒**：本机进度同样保留订阅提醒与系统取消路径。

### 3.5 退出登录、恢复购买、新地址与 409 文案

- **退出登录**（区分后果，不吓人）：现有 `logoutConfirmBody` 补一句「账号、会员与订阅不受影响。」；删除页不动退出登录逻辑。
- **恢复购买**：
  - 会员页恢复区域保留现有 `restoreHint/restoreAuthNote`；在恢复无结果/冲突场景补足指引（见 `restoreNone` 与 `errorConflict`）。
  - `errorConflict` 更新为同时覆盖「原账号还在」与「原账号已删除」两种情况（见 §4 文案表）。
- **地址绑定**：`addressBindingNote` 加强为「订阅权益绑定当前地址；删除服务端账号或更换地址后，原订阅无法恢复购买或使用；再订阅前请先在商店取消当前订阅。」（若中文长度受会员卡布局限制，可拆两行或保留前半 + 冲突弹窗给完整说明；设计建议完整展示为两行 small note）。
- **条款/隐私补充**（英文/中文同步）：
  - 服务条款「账号删除」段末补：「删除账号不会取消 App Store 或 Google Play 的自动续订订阅；请另行在商店中取消。即使删除本机与服务端账号或卸载应用，你仍可在系统订阅设置中取消该订阅。删除服务端账号后，会员权益、交易记录与订阅绑定将一并删除且无法恢复；如需再次订阅，请先在商店取消当前订阅。选择同时删除服务端账号时，将先删除服务端数据，服务器确认删除完成后再擦除此设备上的数据；删除期间请保持应用打开，不能返回、重新登录、恢复购买或再次订阅。」
  - 隐私政策「支付记录」段补：「App Store 或 Google Play 的订阅与扣费由 Apple 或 Google 按其规则处理；删除本机数据或服务端账号不会取消商店订阅，请直接在商店订阅设置中取消（删除账号或卸载应用后仍可取消）。我们侧的交易账本随服务端账号删除。」
  - 修改 `packages/ui/src/i18n.ts` 中条款/隐私的 `terms` / `privacy` 文档段落（中英同批），不改服务端文档除非主 PM 要求同步 `server/DEPLOYMENT.md`。

---

## 4. 建议文案（zh-Hans / en，键名供实现批参考）

### 4.1 `account.*` 新增/修改（`i18n.ts`）

| 键（建议） | 简体中文 | English |
|---|---|---|
| `account.consequenceSubscription`（后果第 3 条，始终显示） | 删除不会取消自动续订的商店订阅；如已订阅，仍需在 App Store 或 Google Play 中取消，否则会继续扣费。 | Deleting won’t cancel an auto-renewing store subscription. If you’re subscribed, cancel it in the App Store or Google Play or you’ll keep being charged. |
| `account.subWarningTitle` | 删除不会取消自动续订 | Deleting won’t cancel auto-renewal |
| `account.subWarningBody` | 你的会员由 {{store}} 自动续订；删除账号或本机数据都不会停止扣费。 | Your membership renews through {{store}}; deleting your account or local data won’t stop the charges. |
| `account.subWarningNote` | 请在商店中确认取消；Keel 不会代为取消。 | Cancel it in the store to confirm; Keel can’t cancel it for you. |
| `account.subManage` | 管理订阅 | Manage subscription |
| `account.subManageFailed` | 无法打开商店订阅管理，请手动前往 App Store / Google Play 取消。 | Couldn’t open store subscription settings. Cancel manually in the App Store or Google Play. |
| `account.subStoreGuide` | 请在 iPhone 设置 → Apple 账户 → 订阅（或 App Store → 头像 → 订阅）或 Google Play → 付款和订阅 → 订阅 中取消。 | Cancel on iPhone in Settings → your Apple ID → Subscriptions (or App Store → account icon → Subscriptions) or in Google Play → Payments & subscriptions → Subscriptions. |
| `account.subAfterDelete`（固定显示） | 即使彻底删除账号或卸载应用，仍可在系统订阅管理中取消 Keel 订阅：iOS 打开「设置 → Apple 账户 → 订阅」（或 App Store → 头像 → 订阅）；Android 打开 Google Play →「付款和订阅 → 订阅」。 | Even after deleting your account or uninstalling the app, you can still cancel Keel in your store subscription settings: on iOS, Settings → your Apple ID → Subscriptions (or App Store → account icon → Subscriptions); on Android, Google Play → Payments & subscriptions → Subscriptions. |
| `account.cancelSubPromptTitle` | 要现在取消订阅吗？ | Cancel your subscription now? |
| `account.cancelSubPromptBody` | 删除服务器账号不会取消自动续订。你可以现在前往系统订阅管理取消，也可以稍后自行取消；选择「稍后」不会阻止删除。 | Deleting your server account won’t cancel auto-renewal. You can cancel now in your store subscription settings, or cancel later yourself; choosing Later won’t stop deletion. |
| `account.cancelSubPromptIos` | iOS：iPhone「设置 → Apple 账户 → 订阅」（或 App Store → 头像 → 订阅）→ 选择 Keel → 取消订阅 | iOS: on iPhone, Settings → your Apple ID → Subscriptions (or App Store → account icon → Subscriptions) → Keel → Cancel Subscription |
| `account.cancelSubPromptAndroid` | Android：Google Play →「付款和订阅 → 订阅」→ 取消 | Android: Google Play → Payments & subscriptions → Subscriptions → cancel |
| `account.cancelSubPromptStillAvailable` | 即使账号已彻底删除或卸载 Keel，仍可通过以上系统设置取消；Keel 不会代为取消，也不会自动得知取消结果。 | Even after your account is fully deleted or Keel is uninstalled, you can still cancel via the system settings above; Keel can’t cancel for you and isn’t told automatically when you cancel. |
| `account.cancelSubPromptNow` | 现在取消 | Cancel now |
| `account.cancelSubPromptLater` | 稍后，继续删除 | Later, continue deleting |
| `account.cancelSubPromptOpening` | 正在打开… | Opening… |
| `account.cancelSubPromptOpenFailed` | 无法打开系统订阅管理。请按上方路径手动取消，或点「稍后，继续删除」。 | Couldn’t open store subscription settings. Cancel manually using the paths above, or choose “Later, continue deleting”. |
| `account.cancelSubPromptRetry` | 重试打开 | Try opening again |
| `account.cancelSubPromptUnavailable` | 此设备无法打开系统订阅管理，请在 iPhone 或 Android 设备上按上方路径取消。 | Store subscription settings can’t be opened on this device. Cancel using the paths above on an iPhone or Android device. |
| `account.cancelSubPromptOffline` | 当前离线，无法打开系统订阅管理。请稍后在系统订阅设置中取消，或点「稍后，继续删除」。 | You’re offline and store subscription settings can’t be opened. Cancel later in your store subscription settings, or choose “Later, continue deleting”. |
| `account.choiceLocalNote`（改） | 服务端账号与登录状态保留；会员与订阅绑定保留，可用同一助记词恢复会员。自动续订仍需在商店另行取消。 | The server account and sign-in stay. Membership and its subscription binding stay, and the same recovery phrase restores membership. Auto-renewal still needs to be cancelled in the store. |
| `account.choiceServerNote`（改） | 先删除服务端账号、会员、交易记录与订阅绑定；服务器确认删除完成后再擦除此设备上的数据并返回引导页。删除期间不可返回、重新登录、恢复购买或再次订阅。会员、交易记录与订阅绑定随账号删除，不可恢复；未取消的自动续订仍会扣费，再订阅前请先在商店取消当前订阅。 | Keel first deletes the server account, membership, purchase records and subscription bindings; only after the server confirms deletion does it erase data on this device and return to onboarding. During deletion you can’t go back, sign in, restore purchases or subscribe again. Membership, purchase records and subscription bindings are deleted and can’t be restored. Any uncancelled auto-renewal keeps charging; cancel the current subscription in the store before subscribing again. |
| `account.offlineNote`（改） | 当前离线 — 只能删除此设备上的数据。服务端账号与会员保留，可用 12 个助记词恢复；自动续订仍需在商店取消。 | Offline — only this device can be deleted. The server account and membership stay and can be restored with your 12 words; auto-renewal still needs to be cancelled in the store. |
| `account.understandLocal`（改） | 我明白本机数据删除后不可恢复，且删除不会取消自动续订。 | I understand local deletion can’t be undone and doesn’t cancel auto-renewal. |
| `account.understandServer`（改） | 我明白服务端账号删除后不可恢复，且未取消的自动续订仍会扣费。 | I understand server deletion can’t be undone and any uncancelled auto-renewal keeps charging. |
| `account.confirmBody`（改，分范围） | 仅本机：本地数据将立即擦除，且不可恢复。服务端账号、会员保留，可用助记词恢复；删除不会取消自动续订。 / 含服务端：先删除服务端账号、会员、交易记录与订阅绑定；服务器确认删除完成后，再擦除此设备上的数据并返回引导页。请保持应用打开，删除期间不能返回、重新登录、恢复购买或再次订阅；未取消的自动续订仍会扣费。 | Local only: Local data will be erased now and can’t be undone. The server account and membership stay and can be restored with your phrase; auto-renewal isn’t cancelled. / With server: Keel first deletes the server account, membership, purchase records and subscription bindings. Only after the server confirms deletion does it erase data on this device and return to onboarding. Keep the app open; you can’t go back, sign in, restore purchases or subscribe again during deletion. Any uncancelled auto-renewal keeps charging. |
| `account.confirmDeleteAnyway` | 仍要删除 | Delete anyway |
| `account.progressNote`（改） | 请保持应用打开并停留在进度页。删除期间不能返回、重新登录、恢复购买或再次订阅。未取消的自动续订仍会扣费，请到商店取消。 | Keep the app open on this screen until deletion finishes. You can’t go back, sign in, restore purchases or subscribe again while deletion is in progress. Any uncancelled auto-renewal keeps charging; cancel it in the store. |
| `account.progressServerTitle`（新增） | 服务器数据正在删除… | Deleting server data… |
| `account.progressServerBody`（新增） | 正在等待服务器确认删除完成。请保持应用打开并停留在本页面；删除期间不能返回、重新登录、恢复购买或再次订阅。 | Waiting for the server to confirm deletion. Keep the app open on this screen; you can’t go back, sign in, restore purchases or subscribe again while deletion is in progress. |
| `account.progressLocalTitle` / `progressLocalBody`（退役） | 不再使用：正常成功路径不单列可见本地擦除阶段，旧「服务器已确认删除完成」措辞不得复用于仅本机。 | Retired: the normal success path has no separate visible local-erase stage; the old “server confirmed deletion” wording must not be reused for local-only deletion. |
| `account.progressLocalOnlyTitle`（新增，仅本机独立标题） | 正在删除本机数据… | Deleting local data… |
| `account.progressLocalOnlyBody`（新增，仅本机独立正文） | 仅删除本机数据，不涉及服务器数据，也不会删除服务器数据。请保持应用打开并停留在本页面。 | Only data on this device is being deleted; server data isn’t involved and won’t be deleted. Keep the app open on this screen. |
| `account.progressServerDoneStep`（退役） | 不再使用：正常成功路径不单列本地擦除阶段，不再渲染两步进度/第二阶段勾选。 | Retired: no separate visible local-erase stage or second-step checkmark. |
| `account.progressSubscriptionNote`（新增） | 未取消的自动续订仍会继续扣费；请到 App Store / Google Play 取消（删除后仍可取消）。 | Any uncancelled auto-renewal keeps charging; cancel it in the App Store or Google Play (still available after deletion). |
| `account.deleteErrorTitle`（改，INTERNAL 中性标题） | 删除尚未完成 | Deletion isn’t finished yet |
| `account.deleteErrorBody`（改，所有 INTERNAL/generic 统一中性文案） | 请重试以重新检查删除状态。 | Try again to recheck the deletion status. |
| `account.deleteErrorOffline`（新增） | 当前离线，服务器数据尚未确认删除，此设备上的数据尚未擦除。请联网后重试。 | You’re offline. Server deletion isn’t confirmed yet and this device hasn’t been erased. Reconnect and try again. |
| `account.deleteErrorTimeout`（新增） | 等待服务器确认超时，服务器数据可能仍在删除中。请重试以继续查询；此设备上的数据尚未擦除。 | Timed out waiting for server confirmation. Server deletion may still be in progress. Try again to check; this device hasn’t been erased. |
| `account.deleteErrorRetry`（新增） | 重试 | Try again |
| `account.deleteErrorRetrying`（新增） | 正在重试… | Retrying… |
| `account.localEraseErrorTitle` / `localEraseErrorBody` / `localEraseRetry`（移除） | 不再使用：所有 `INTERNAL`（含本地擦除失败）统一使用 `deleteErrorTitle` / `deleteErrorBody` 中性恢复文案与「重试」按钮；UI 不凭 `sawServerPhase` 分型。 | Removed: all `INTERNAL` failures (including local erase failure) use the neutral `deleteErrorTitle`/`deleteErrorBody` recovery copy and “Try again”; UI doesn’t branch on `sawServerPhase`. |
| `account.doneLocal`（保留/可选） | 本机数据已清除；服务端账号与会员保留。如未取消订阅，请前往商店取消。 | Local data erased; the server account and membership stay. If a subscription is still active, cancel it in the store. |
| `account.doneServer`（移除） | 不再使用：服务端确认删除后直接擦本机并回引导，不保留「后台完成」完成态，也不显示本地延迟提醒。 | Removed: after server confirmation, local data is erased and onboarding returns; no background-completion screen and no local deferred reminder. |

### 4.2 退出登录 / 会员 / 恢复购买 / 409

| 位置 | 简体中文 | English |
|---|---|---|
| `settings.logoutConfirmBody`（补一句） | 将从本机删除刷新令牌；本机聊天记录保留，之后可重新登录。账号、会员与订阅不受影响。 | Your refresh token is removed from this device. Chats stored here stay; you can sign in again later. Your account, membership and subscription aren’t affected. |
| `membership.addressBindingNote`（改，建议两行展示） | 订阅权益绑定当前地址；删除服务端账号或更换地址后，原订阅无法恢复或使用；再订阅前请先在商店取消当前订阅。 | Subscription benefits are bound to this address. After deleting your server account or changing addresses, the original subscription can’t be restored or used; cancel it in the store before subscribing again. |
| `membership.errorConflict`（改，409） | 该订阅已绑定另一个账号，无法迁移到当前账号。若原账号已删除，请先在 App Store 取消当前订阅，再重新订阅；否则请用原账号登录或恢复购买。 | This subscription is linked to another account and can’t be moved here. If the original account was deleted, cancel this subscription in the App Store first, then subscribe again. Otherwise, sign in with the original account or restore purchases. |
| `membership.restoreNone`（改，可选） | 没有可恢复的购买。若原账号已删除，请在商店取消当前订阅后重新订阅。 | No purchases to restore. If the original account was deleted, cancel the current subscription in the store and subscribe again. |
| 条款 `terms`「账号删除」段（补） | 见 §3.5 中文句（含「删除账号或卸载应用后仍可在系统订阅设置中取消」「服务器确认删除完成后再擦除此设备上的数据；删除期间不可返回/重登/恢复/订阅」）。 | Deleting your account doesn’t cancel an auto-renewing App Store or Google Play subscription; cancel it separately in the store. You can still cancel it in your store subscription settings after deleting your account or uninstalling the app. Deleting your server-side account also removes membership, purchase records and subscription bindings, which can’t be restored; cancel the current subscription in the store before subscribing again. When also deleting the server account, the server deletes first and this device is erased only after the server confirms deletion. Keep the app open during deletion; you can’t go back, sign in, restore purchases or subscribe again while deletion is in progress. |
| 隐私 `privacy`「支付记录」段（补） | 见 §3.5 中文句（含删除账号/卸载后仍可取消）。 | App Store and Google Play subscriptions and charges are handled by Apple or Google under their own rules. Deleting local data or your server-side account doesn’t cancel a store subscription; cancel it in your store subscription settings, even after deleting your account or uninstalling the app. Our purchase ledger is deleted with your server-side account. |

说明：
- 商店名按渠道显示：`App Store` / `Google Play`（当前会员购买主要 iOS，但文案模板可复用；桌面只读/无购买渠道时给通用「App Store 或 Google Play」说明）。
- **Q3 已确认（2026-12-21）**：`membership.errorConflict`(409)、`membership.addressBindingNote`、`membership.restoreNone` 与条款/隐私中英文全部按上表纳入实现（用户确认按推荐执行）；说明原账号已删需先在 App Store / Google Play 取消当前订阅再重新订阅，删除不取消自动续订、删号不可恢复/不可重绑、删除期间不可返回/重登/恢复/购买。
- 中文句长需要按移动端 375px 实际排版确认换行；删除页提示可用 12–13px hint / warn token，保持与现有 `account-consequences`、`account-radio` 视觉层级一致。

---

## 5. 交互分支与安全规则

| 场景 | 行为 |
|---|---|
| 进入删除页 | 始终显示后果第 3 条 + 订阅提示；会员 active/checking/processing 或识别到渠道时显示高亮卡与「管理订阅」；仅清除本机不弹二选一提示 |
| 选择「同时删除服务器账号」 | 立即弹出 §3.2 专用「要现在取消订阅吗？」提示：完整 iOS/Android 路径 + 删除后仍可取消说明 +「现在取消」/「稍后，继续删除」；不提交删除、不清空表单 |
| 选择「仅清除此设备上的数据」 | 不弹专用提示；保留删除页提示/高亮卡与「管理订阅」入口 |
| 提示内点「现在取消」 | 调既有 `openMembershipManagement`/`manageSubscriptions` 跳系统页；不提交删除、不标记已取消、不新增 API；打开中按钮禁用「正在打开…」 |
| 现在取消打开成功 | 关闭提示、进入系统订阅页；从系统页返回**不自动删除/不自动提交/不自动重开提示**，保留表单状态（服务端档已选、密码/勾选在内存保留；密码不落盘）供用户继续或取消 |
| 现在取消打开失败 | 留在提示内，`cancelSubPromptOpenFailed` role=alert + 重试打开；路径仍显示；「稍后，继续删除」可用；不谎报取消 |
| 离线 | 提示显示 `cancelSubPromptOffline` 并禁用「现在取消」；不尝试跳转；「稍后，继续删除」可用；关闭后表单沿用 `effectiveDeleteServer` 仅清本机并显示离线说明 |
| 桌面/无购买管理入口 | 禁用「现在取消」并显示 `cancelSubPromptUnavailable` + 完整系统路径；「稍后，继续删除」可用；不发起无效跳转 |
| 提示内点「稍后，继续删除」 | 关闭提示，服务端档保持选中、表单与勾选状态保留；不提交删除、不跳过密码/勾选；焦点回服务端单选/表单，用户继续最终确认或取消 |
| 提示内系统返回/Esc/遮罩 | 与「稍后，继续删除」等价：关闭提示、保留表单、不删除、不自动提交；Android 返回键先关提示 |
| 系统返回后应用锁屏/被杀 | 不自动删除；密码不持久化；回删除页/账号页由用户重新开始，无延迟提交/定时器 |
| 删除页高亮卡点「管理订阅」 | 只调用系统订阅管理跳转；不提交删除、不改变表单/勾选；返回后保持原状态；失败显示 `subManageFailed`，不谎报取消成功 |
| 勾选/密码 | 文案按所选范围动态切换；未勾选/空密码按钮禁用沿用现状；密码错误或提交前校验失败沿用回填表单逻辑，不擦除任何数据；进入删除任务后的失败不回到表单（见下） |
| 确认弹层取消/系统返回/Esc | 关闭弹层，无删除调用；确认后含服务端进入 §3.4 删除进度（仅本机档直接擦本机回引导，使用独立本机文案）；确认弹层无管理订阅次按钮 |
| 服务端删除请求签字/提交失败（尚未进入删除任务） | 沿用现有 close-fail：恢复表单、清空密码、显示错误；不擦任何数据；订阅不受影响 |
| 确认后（含服务端） | 立即进入进度页「服务器数据正在删除…」（唯一可见阶段）；无返回/关闭；**不立即擦本机**；显示订阅提醒与系统取消路径 |
| 进度等待中 | 停留进度页等待服务端确认；禁止返回、重新登录、恢复购买、再次订阅；App 切后台回来仍停留当前进度/错误态，前台恢复重新对齐/查询状态 |
| 服务端确认删除完成（`phase=done`=全部完成） | 壳在 `phase=done` 内同步完成本地擦除与 marker 清理；UI 收到 `done` 直接完成并回调 `onDone()` 回引导/登录页；**不显示单独本地擦除阶段或完成页** |
| 完成判据 | 只有 status 返回 `done` 且壳已完成 `done` 内本地擦除与 marker 清理，UI 才回引导；任何错误/超时/离线/失败/404/401 不视为完成 |
| 服务端删除失败/超时/离线 | `NETWORK`=offline、`RATE_LIMITED`=timeout 留在错误页可重试；所有其他 `INTERNAL` 走通用恢复；**UI 不自行擦本地**；显示对应错误说明、订阅提醒与路径；不谎报完成、不回到表单 |
| 重试服务器删除 | 回到进度等待态并禁用按钮显示「正在重试…」；经 `account_delete_status` / `POST /v1/account/delete/status` 正常复查/幂等轮询同一 deletion job（只读幂等限流统一 404/401），不新建任务、不把 POST 受理当完成、不跳表单/不触发本地擦除；仅 status `done`（壳已完成 `done` 内本地擦除与 marker 清理）才回引导 |
| 所有 `INTERNAL`（含本地擦除失败、服务端 500/TLS） | 统一走可重试通用恢复路径；中性标题「删除尚未完成」+ 正文「请重试以重新检查删除状态。」；UI 不凭 `sawServerPhase` 区分本地擦除失败与服务端错误、不展示「重试擦除」/`localErase*` 专用文案；重试经 `account_delete_status` 复查；未来区分需新契约信号另立项 |
| 进度/错误页系统返回/关闭 | 全部拦截（无返回/关闭按钮，Android 返回键无效，iOS 无侧滑）；用户不能离开，直至完成或重试成功 |
| App 在删除中被杀/重启 | 扩展 `secure/account-delete.json` 区分 `intent/submitting`、`accepted/pending`、`confirmed/done`、`erase_failed`；`pending` 根门禁全屏进度页，不可返回/进入首启、登录、设置、聊天；新增 IPC `account_delete_status` 冷启动恢复（锁库可调用）；`erase_failed` 仅壳内部恢复不向 UI 分型；旧 `Accepted` marker 迁移不早擦 |
| 仅清除本机确认后 | 使用独立标题/正文（明确仅删除本机数据，不涉及/不会删除服务器数据），不展示服务器步骤、不复用「服务器已确认删除完成」；确认后直接擦本机并回引导（短暂完成态可选），不进入服务端等待；失败沿用现有本地错误重试 |
| 删除后用户用旧订阅恢复购买 | `MEMBERSHIP_CONFLICT` 显示新版 `errorConflict`：解释原账号已删 → 先在 App Store / Google Play 取消当前订阅 → 再重新订阅 |
| 彻底删号/卸载后仍收到 Apple/Google 扣费 | 用户可自行在系统订阅管理取消（iOS：设置 → Apple 账户 → 订阅 / App Store → 头像 → 订阅；Android：Google Play → 付款和订阅 → 订阅）；删除页、§3.2 提示、确认弹层、进度/错误页、条款均写明，不依赖 Keel 服务端保留 |
| 仅清本机后重新导入同助记词 | 服务端账号/会员仍有效；会员页照常显示；订阅仍在商店侧，管理订阅入口可用 |
| 409 / 地址绑定 / 恢复无结果 / 条款隐私（Q3 已确认） | 按 §4.2 文案中英文同步更新：原账号已删需先取消当前订阅再重新订阅、原订阅不可恢复/重绑、删号后恢复购买不可用、删除不取消续订、删除期间不可返回/重登/恢复/购买 |

## 6. 影响范围与测试点（技术结论已补，待排期实现，本轮不改）

- **共享 UI**：`packages/ui/src/AccountDeletionPage.tsx`（§3.2 专用取消订阅提示状态机/弹窗、订阅提示卡、范围动态文案、确认弹层范围标签、§3.4 单可见服务器进度 `server-deleting`/`error`、`done` 直接回引导、所有 `INTERNAL` 统一通用恢复且重试走 `account_delete_status`、§3.4.5 仅本机独立标题/正文且不展示服务器步骤、移除 `local-erasing`/`localErase*` 与 `sawServerPhase` 分支、`role=status/alert`、`backRef` 在进度与错误态拦截、前台恢复状态对齐、不显示本地延迟提醒）；`AccountPage.tsx` / `SettingsScreen.tsx` 视需要传入会员状态/平台购买能力；`membershipI18n.ts`（`errorConflict` / `addressBindingNote` / `restoreNone`，Q3 已确认）；`i18n.ts`（`account.*` 含 `cancelSubPrompt*`、单可见服务器进度/中性通用恢复/仅本机独立标题正文文案、`settings.logoutConfirmBody`、terms/privacy 文案，Q3 已确认）；`membershipPurchase.ts` 复用 `openMembershipManagement`，不新增取消订阅调用。
- **原生壳/平台（架构已定，含 Stage③）**：扩展 `secure/account-delete.json` 持久化状态（`intent/submitting`、`accepted/pending`、`confirmed/done`、`erase_failed`），原子写入、不存密码/token/助记词；`Accepted` 不等于完成；**壳在 `phase=done` 内同步完成本地擦除与 marker 清理，成功后才返回 `done`**；`erase_failed` 仅壳内部恢复，不向 UI 暴露专用分型；离线/断网发起服务端删除返回 `NETWORK`，不降级仅清本机；`pending` 根门禁全屏进度页，不可返回/进入首启、登录、设置、聊天；新增 IPC `account_delete_status` 供轮询/冷启动恢复，锁库可调用；旧 `Accepted` marker 迁移不早擦；iOS/Android 共享同源。
- **服务端/契约（架构结论已出）**：取消订阅/购买能力不改、不新增取消 API；保留 `deletion_jobs` 异步（不做同步单请求：`POST` 写 `pending`，受理后 `ctx.waitUntil(runJob)` 立即推进 + cron `*/5` 兜底；失败持续退避重试，不再 7 天转 `failed`）；新增 `POST /v1/account/delete/status`（无 access token、提交前持久化 `address+nonce` 凭据、返回 `pending`/`running`/`done`/`failed`、只读幂等限流统一 404/401）；`pending`/`running` 期间拦截 `challenge`/`verify`/`refresh`/`access`/WS/会员提交/`ASSN`/`push` 并 WS `4409` 踢出；`G3` 签名格式不变；需服务端/契约增量（套餐已确认 Workers Paid（R2 Paid / Observability Paid），无需升级）。
- **测试点**：
  - 选择/切回「同时删除服务器账号」弹出专用提示；仅本机不弹；提示打开/关闭不丢失表单状态；提示不触发删除。
  - 「现在取消」调用既有 system manage（mock adapter），不触发删除/不标记已取消；打开中禁用；打开失败留在提示+重试+路径；离线禁用+文案；桌面/adapter 缺失禁用+路径说明。
  - 从系统订阅页返回（前后台切换/`AppState` activate）不自动删除、不自动提交、不重开提示、保留服务端选择/密码/勾选；若期间锁屏/杀进程不提交且密码不落盘。
  - 「稍后，继续删除」/系统返回/Esc/遮罩关闭提示、保留表单；随后密码+勾选+最终确认流程仍生效，取消最终确认不删除。
  - 焦点落弹窗标题/操作、焦点陷阱、关闭后回服务端单选；错误 `role=alert`；按钮热区 iOS 44pt/Android 48dp；中英文完整；屏幕阅读器能读路径。
  - 删除页提示在 active/checking/FREE/离线下显示正确；高亮卡管理订阅不触发删除、失败文案与状态保持；两档勾选与确认弹层文案动态切换；现有密码错误/网络失败/close-fail 不回归。
  - **服务器删除进度与完成（Stage③）**：含服务端最终确认后停留进度页，只显示服务器删除阶段「服务器数据正在删除…」与不确定动画；不渲染第二阶段步骤或「本地数据正在擦除…」页面；服务端未确认前 UI 不自行擦本地；壳在 `phase=done` 内同步完成本地擦除与 marker 清理后返回 `done`，UI 收到 `done` 直接回引导；仅本机档使用独立本机标题/正文、不展示服务器步骤，直接本地擦除回引导。
  - **失败/超时/离线（Stage③）**：留在错误态，UI 不自行擦本地、不回表单、不跳主界面；`NETWORK` 显示 offline 文案、`RATE_LIMITED` 显示 timeout 文案；**所有 `INTERNAL`（含服务端 500/TLS 与本地擦除失败）显示同一中性文案「删除尚未完成 / 请重试以重新检查删除状态。」**；UI 无 `sawServerPhase` 分支；「重试」回进度等待态并禁用显示「正在重试…」，一律经 `account_delete_status` 复查；重试幂等不重复建任务；网络恢复不自动确认完成，仍须明确 `done`。
  - **禁止返回/并发**：进度/错误期间返回键/侧滑/关闭全部拦截；不能进入设置/会员/登录/恢复购买/再次订阅；App 切后台回来停留当前进度/错误态并重新对齐状态；被杀/冷启动恢复按架构方案测试且不回表单/不允许重登。
  - **本地擦除失败不再单独分型（Stage③）**：不显示 `localEraseErrorTitle` / `localEraseErrorBody` / 「重试擦除」；与其他 `INTERNAL` 共用中性通用恢复文案；重试经 `account_delete_status` 复查，壳返回 `done`（已完成本地擦除与 marker 清理）后才回引导；不重复提交新删除任务。
  - **仅本机独立文案（Stage③）**：仅本机进度显示独立标题/正文，明确「仅删除本机数据，不涉及服务器数据，也不会删除服务器数据」；不展示服务器步骤；不复用「服务器已确认删除完成」；中英文一致；确认后直接本地擦除回引导。
  - **提示与动画**：进度/错误页保留订阅提醒与系统取消路径；无本地延迟提醒/引导页横幅/延迟提醒时间戳写入；`role=status` 切换只播报一次、错误 `role=alert`、焦点/热区/减弱动态/中英文完整。
  - **Q3 文案**：409 `errorConflict`、`addressBindingNote`、`restoreNone`、条款/隐私中英文渲染与语义正确（原账号已删先取消再订阅、恢复购买不可用、删除不取消续订、删除期间不可返回/重登/恢复/购买）。
  - **状态机与持久化（Stage③）**：`accepted/pending` 不擦本地；status=`done` 表示壳已在 `done` 内同步完成本地擦除与 marker 清理，UI 收到后直接完成回引导（无阶段二）；status=`failed`/`pending`/`running`/统一 404/401/离线不视为完成、UI 不自行擦本地；离线/断网发起服务端删除返回 `NETWORK` 不降级仅清本机；`intent/submitting`、`accepted/pending`、`confirmed/done`、`erase_failed` 落盘与冷启动恢复正确，`erase_failed` 仅壳内部恢复不向 UI 分型；旧 `Accepted` marker 迁移不早擦。
  - **根门禁与 IPC**：`pending` 期间全屏进度页为根门禁，不可返回或进入首启/登录/设置/聊天；锁库状态调用 `account_delete_status` 可恢复轮询；仅 status `done` 且壳在 `done` 内完成本地擦除与 marker 清理后才解除。
  - **服务端 pending 阻断与异步任务**：`challenge`/`verify`/`refresh`/`access`/WS/会员提交/`ASSN`/`push` 在 `pending`/`running` 期间被拦截，WS `4409` 踢出；`G3` 签名格式不变；`deletion_jobs` 受理后 `ctx.waitUntil(runJob)` 立即推进 + cron `*/5` 兜底，失败持续退避重试、不因 7 天转 `failed`（套餐已确认 Workers Paid，R2 Paid / Observability Paid，无需升级）。
- **依赖/交接要点**：Q1 提示力度、Q2 专用取消提示、Q3 文案同步均已确认，Q4 已取消（不做本地延迟提醒）；服务端完成信号/幂等重试/断点恢复/并发阻断已由总架构师 + Cloudflare 定稿，**2026-12-22 Stage③ 三项合并裁决已定稿并写入 §3.4/§4.1/§8**。实现批交接：取消订阅跳转复用 `openMembershipManagement`，不新增取消 API、不谎报已取消；拆除可见两阶段（`local-erasing`）、`sawServerPhase` 与 `localErase*` 专用文案，改为单可见服务器阶段 + `done` 直接回引导 + 所有 `INTERNAL` 通用恢复 + 仅本机独立文案；实现排期避开 0.3.47 冻结改动，且不得触达用户正在自测的真机。

---

## 7. 已确认口径与技术结论

- **已确认（2026-12-21）**：
  - 彻底删除 Keel 本地与服务器账号后，用户仍可通过系统订阅管理取消；无需为取消订阅保留服务端绑定。
  - **Q1 提示力度已确认**：删除页始终显示一行订阅提醒（覆盖未知/孤儿订阅）+ 有订阅风险时显示高亮卡 +「管理订阅」入口（复用既有系统订阅管理跳转，失败给系统路径）；仅清除本机不弹二选一提示。
  - **Q2 专用取消提示已定稿**：选择「同时删除服务器账号」时弹出专用「要现在取消订阅吗？」提示，展示 iOS/Android 取消路径；现在取消→系统订阅管理跳转（不新增 API、不谎报）；稍后→关闭并继续原密码/勾选/确认流程；从系统页返回不自动删除、保留表单状态；仅本机不弹此提示；确认弹层无管理订阅次按钮。
  - **删除流程与 Stage③ 合并裁决（用户明确要求；2026-12-22 架构定稿）**：确认后停留进度页，只展示服务器删除阶段「服务器数据正在删除…」等待服务端确认；壳在 `phase=done` 内同步完成本地擦除与 marker 清理，UI 收到 `done` 直接完成/回引导，不单列可见本地擦除阶段；期间禁止返回/重登/恢复购买/再次订阅；失败/超时/离线留在进度/错误页可重试，**不先擦本地**。所有 `INTERNAL`（含本地擦除失败与服务端 500/TLS）统一走可重试通用恢复（中性文案「删除尚未完成，请重试/重新检查状态」），UI 不凭 `sawServerPhase` 分型；`NETWORK`=offline、`RATE_LIMITED`=timeout 保留；重试走正常 `account_delete_status` 复查。仅本机删除使用独立标题/正文，明确不涉及/不会删除服务器数据且不展示服务器步骤。
  - **Q3 文案同步已确认**：`errorConflict`(409)、`addressBindingNote`、`restoreNone`、条款/隐私中英文全部按推荐更新。
  - **Q4 已取消**：不做本地延迟提醒，不在引导/登录页加横幅；等待与重试由删除进度/错误页承载。
- **技术结论已出（总架构师 + Cloudflare，2026-12-21；含 Stage③ 2026-12-22 合并裁决）**：保留 `deletion_jobs` 异步 + cron `*/5` 兜底，不做同步单请求；新增 `POST /v1/account/delete/status`（无 access token，`address+nonce` 凭据，返回 `pending`/`running`/`done`/`failed`，只读幂等限流统一 404/401）；客户端扩展 `secure/account-delete.json` 状态机（`intent/submitting`、`accepted/pending`、`confirmed/done`、`erase_failed`），`phase=done` 内壳同步完成本地擦除与 marker 清理后 UI 才收到 `done` 并直接回引导（不单列可见本地擦除阶段）；`erase_failed` 仅壳内部恢复，不向 UI 分型；所有 `INTERNAL` 统一走可重试通用恢复、UI 不凭 `sawServerPhase` 分型、重试走 `account_delete_status` 复查；仅本机删除使用独立标题/正文且不展示服务器步骤；`pending` 根门禁进度页、不可返回/进入首启登录设置聊天，新增 IPC `account_delete_status`（锁库可调用），旧 `Accepted` marker 迁移不早擦；服务端 `pending`/`running` 期间拦截 challenge/verify/refresh/access/WS/会员提交/ASSN/push 并 WS 4409 踢出，`G3` 签名格式不变。详见 §3.4.4/§8；套餐已确认 Workers Paid（R2 Paid / Observability Paid），无需升级。
- **产品确认状态**：Q1/Q2/Q3 已确认、Q4 已取消/定稿；2026-12-22 架构 Stage③ 三项合并裁决已定稿；无待确认产品项。

| 编号 | 问题 | 结论 | 备选 |
|---|---|---|---|
| **Q1 提示力度（已确认）** | 删除页是否「始终一行订阅提醒 + 有订阅时高亮卡 + 管理订阅入口」？ | **已确认·是**：始终提醒防漏（覆盖未知/孤儿订阅），有订阅风险时高亮卡 +「管理订阅」入口 + 商店路径；不阻断删除；仅本机不弹二选一提示 | — |
| **Q2 服务端删除取消提示（已定稿）** | 选择「同时删除服务器账号」时是否弹专用「要现在取消订阅吗？」提示？ | **已定稿·是**：提示含系统路径 +「现在取消」（跳系统订阅管理）与「稍后，继续删除」（关闭不提交）；返回不自动删除、保留表单；仅本机不弹；确认弹层无管理订阅次按钮，仅保留范围标签+提醒+仍要删除/取消 | 旧方案已被用户新流程取代 |
| **Q3 恢复购买/409 与条款（已确认）** | 是否同步更新 `errorConflict`、地址绑定、恢复无结果、条款/隐私的订阅与删号说明？ | **已确认·是（按推荐执行）**：中英同批，说明原账号已删需先取消当前订阅再重新订阅、删号后恢复购买不可用、删除不取消自动续订、删除期间不可返回/重登/恢复/购买 | — |
| **Q4 本地延迟提醒（已取消/定稿）** | 是否增加本地延迟提醒？ | **已取消**：用户认为想复杂了，改为先服务端删除确认完成再擦本地；进度/错误页承载等待与重试，不引入本地延迟提醒或引导页横幅 | — |

---

## 8. 实现交接清单（技术结论已补，待排期执行，本轮不改）

- **范围**：共享 UI `packages/ui`（`AccountDeletionPage.tsx` 含 §3.2 专用提示 + §3.4 删除进度/错误恢复/重试/返回拦截 + §3.4.5 仅本机独立文案、`AccountPage.tsx`/`SettingsScreen.tsx` 传参、`membershipI18n.ts`、`i18n.ts` 含 `cancelSubPrompt*`、进度/错误文案与 terms/privacy；复用 `membershipPurchase.ts` 的 `openMembershipManagement`）。删除进度/错误恢复/仅本机/返回引导高保真见 `docs/design/subscription-delete-progress-hifi-20261221.html`。原生持久化/根门禁/IPC 与服务端/契约增量按下方技术交接备注实现；iOS/Android 共享同源。
- **不做**：不新增取消订阅 API、不在客户端调用取消、不谎报已取消；不做本地延迟提醒/引导页横幅；不为了取消订阅保留服务端绑定；不阻断用户通过商店取消；不触达真机/模拟器（用户真机自测期间）。不做同步单请求删除；服务端/契约增量按架构结论实现（套餐已确认 Workers Paid（R2 Paid / Observability Paid），无需升级）。
- **必带文案/交互（含 Stage③ 三项合并裁决）**：删除页始终一行「删除不会取消自动续订」+ 有订阅风险时高亮卡与「管理订阅」+ 固定「删除后仍可在系统订阅管理取消」路径；**选择服务端删除弹出 §3.2「要现在取消订阅吗？」**（完整 iOS/Android 路径 +「现在取消」→ 既有系统订阅管理跳转 +「稍后，继续删除」→ 关闭保留表单继续密码/勾选/最终确认；返回不自动删除；仅本机不弹）；**最终确认后含服务端进入单可见服务器进度：只显示「服务器数据正在删除…」等待服务端完成确认；壳在 `phase=done` 内同步完成本地擦除与 marker 清理，UI 收到 `done` 直接完成回引导，不单列可见本地擦除阶段；期间无返回/关闭，禁止重登/恢复/订阅；失败/超时/离线留在错误页可重试且 UI 不自行擦本地；所有 `INTERNAL`（含本地擦除失败与服务端 500/TLS）统一走可重试通用恢复与中性文案，不显示「重试擦除」/`localErase*` 专用文案，重试走 `account_delete_status` 复查**；**仅本机删除使用独立标题/正文，明确「仅删除本机数据，不涉及服务器数据，也不会删除服务器数据」，不复用「服务器已确认删除完成」措辞，不展示服务器步骤**；两档范围后果（本机保留绑定/可同助记词恢复 vs 服务端删会员/交易/绑定不可恢复/不可重绑）；确认弹层范围标签 + 二次提醒 +「仍要删除」/「取消」（无管理订阅次按钮）；修改确认后不再显示「后台完成」；退出登录补「账号/会员/订阅不受影响」；**Q3 已确认文案**：`errorConflict`(409)、`addressBindingNote`、`restoreNone` 与条款/隐私中英文同步。
- **技术依赖/交接备注（总架构师 + Cloudflare 结论，2026-12-21；不改产品交互）**：
  1. **服务端删除保持异步**：不做同步单请求删除；保留 `deletion_jobs` 异步（`POST` 写 `pending`，受理后 `ctx.waitUntil(runJob)` 立即推进 + cron `*/5` 兜底；失败持续退避重试，不再 7 天转 `failed`）。
  2. **状态查询接口**：新增 `POST /v1/account/delete/status`，**无 access token**，使用客户端提交前持久化的 `address+nonce` 凭据；返回 `pending` | `running` | `done` | `failed`；只读、幂等、限流，统一 404/401。`pending`/`running` 保持等待，`failed` 错误可重试；**`done` 表示壳已在同一阶段内同步完成服务端确认后的本地擦除与 marker 清理**，UI 收到 `done` 直接完成回引导，不单列可见本地擦除阶段。
  3. **客户端本地持久化状态**：扩展 `secure/account-delete.json`，区分 `intent/submitting`、`accepted/pending`、`confirmed/done`、`erase_failed`；`Accepted` 不等于完成；**壳在 `phase=done` 内同步完成本地擦除与 marker 清理，成功后才返回 `done`**；`erase_failed` 仅壳内部恢复/重试，不向 UI 分型；离线/断网发起服务端删除返回 `NETWORK`，**不降级仅清本机**；`pending` 根门禁全屏进度页，不可返回/进入首启、登录、设置、聊天；旧 `Accepted` marker 迁移不早擦；新增 IPC `account_delete_status` 供轮询/冷启动恢复，**锁库可调用**。
  4. **服务端 pending 阻断**：`pending`/`running` 期间拦截 `challenge`/`verify`/`refresh`/`access`/WS/会员提交/`ASSN`/`push`，并对 WS `4409` 踢出；`G3` 签名格式不变。
  5. **增量范围**：需服务端/契约增量（套餐已确认 Workers Paid（R2 Paid / Observability Paid），无需升级）；本轮只设计，不改代码。
  6. **Stage③ 三项合并裁决（2026-12-22，架构定稿）**：①正常成功路径 `phase=done`=全部完成，进度页仅展示服务器删除阶段，壳在 `done` 内同步完成本地擦除与 marker 清理，UI 收到 `done` 直接完成/回引导，不单列可见本地擦除阶段；②所有 `INTERNAL` 统一走可重试通用恢复路径（中性标题「删除尚未完成」+ 正文「请重试以重新检查删除状态。」），UI 不凭 `sawServerPhase` 区分本地擦除失败与服务端 500/TLS；`NETWORK`=offline、`RATE_LIMITED`=timeout 保留；重试走正常 `account_delete_status` 复查；未来区分需新契约信号另立项；③仅本机删除使用独立标题/正文，明确「仅删除本机数据，不涉及服务器数据，也不会删除服务器数据」，不复用「服务器已确认删除完成」措辞，不展示服务器步骤。
- **产品状态/排期**：Q1/Q2/Q3 已确认、Q4 已取消/定稿，无待确认产品项；2026-12-22 Stage③ 三项合并裁决已定稿；技术依赖结论已出，待服务端/契约增量（套餐已确认 Workers Paid（R2 Paid / Observability Paid），无需升级）与排期；实现排期等 0.3.47 提交后避开脏文件。
