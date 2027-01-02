# 首次使用重要须知（四项特性告知）设计建议

- 状态：**设计线定稿 · 修订 3 r3**（在 alice 修订 2 版式基础上由 Steven 定稿 6 点口径与最终中英文文案；Vera PASS_WITH_NOTES 的 3 条 P2 + 6 条 P3 及增量复核 5 条 P3 已回填；**代码评审后口径更新**：200% 字号降级为已知限制 + 技术债、不设 `aria-busy`、第 4 步空昵称提示定稿；已实现）
- 日期：2027-01-02
- 作者：alice·UI设计（初稿与修订 2）；Steven·UI改进与设计（修订 3 定稿）
- 关联：高保真原型 `docs/design/pre-use-notices-20270102.html`
- 依据：用户 2027-01-02 需求；`ui-ux-pro-max` 技能检索；bob 评审报告 `/tmp/keel-preuse-review-20270102/bob.md`；只读核对 `packages/ui/src/Onboarding.tsx`、`KeelApp.tsx`、`PermissionSetup.tsx`、`i18n.ts`、`styles.css`、`docs/design/permission-redesign-20261222.md`、`terms-gate-redesign-20261226.md`、`server/src/ack.ts` 等
- 写入边界：只改本文件与高保真 HTML；不改代码、契约、壳、内核、服务器，不构建、不提交、不动设备。

---

## 修订记录（对 bob 评审逐项处理）

| 评审项 | 级别 | 处理 | 位置 |
| --- | --- | --- | --- |
| 390×844 首屏第 4 卡不可见、隐藏滚动条、未看到 ④ 也能勾选 | P1-1 | 压紧纵向版式：390×844 中文默认字号 4 卡全部入屏（卡 4 底 592 / 视口 698，余 106px）；不隐藏滚动条，超出时显示细滚动条 + 底部渐隐 + 「向下滚动查看全部 4 条」提示；「首屏见全 4 卡」写入验收硬性项 | §3.1、§6、§10、§11 |
| 底部权限预期行平台不准确 | P2-1 | 改为平台中性措辞：「接下来，Keel 会联网并请求通知权限，用于收发消息和提醒。」（en 同步）；说明理由 | §3.1、§5、§7.3 |
| ④「自毁模式/清空本机一切/wipes this device」歧义且缺触发语境与不可撤销 | P2-2 | 改用现有产品词「自毁密码」；写明触发时机（解锁界面输入）、范围（本机全部 Keel 数据，含本机账号）、不可撤销、之后需恢复短语重新导入；en 重写 | §5 |
| ②「服务器会立即删除它」与后端口径有差；③「销毁/删除」不一致 | P2-3 | ② 改「对方设备确认收到后，服务器会立即删除消息内容，不保存已收到的消息」；③ 标题与正文统一用「删除」 | §5 |
| 实现清单漏系统返回键与 `goBack()`，测试锁死字面量 | P2-4 | §7.1 点名 `Onboarding.tsx:343`（返回订阅，需加 `step === 5`，effect 依赖含 `step`）、`goBack()`（`:505-545`，需加 step 5 分支）与 `onboardingFinal.test.ts:241/517/31/74/255` 等断言 | §3.3、§4、§7.1 |
| §1 两处小误（第 4 步主按钮实际叫「开始」；`gate-hint` 由「暂不」触发） | P3-1 | 已改 §1、§4 | §1、§4 |
| ①「恢复短语（你的私钥）」等同措辞 | P3-2 | 改「恢复短语（相当于你的私钥）」；en 改 `Your recovery phrase is your key` | §5 |
| 英文四卡标题/句式润色 | P3-3 | ② 标题补「换设备不同步」；③ 改陈述式；① 改 `keep it safe, because if you lose it…`；④ 重写；② 末句改 `Switching devices or importing your account again won’t bring back your chat history.` | §5 |
| 原型 EN 下 `aria-label` 与 `<html lang>` 未切换；右栏待定稿未同步 | P3-4 | 原型切换 EN 时同步 `aria-label` 与 `document.documentElement.lang`；右栏改为「评审口径（bob PASS_WITH_NOTES 吸收）」并指向 §9 | HTML、§9 |
| 强杀边界与辅助触点 | P3-5 | 采纳选项 ①：接受并写入验收单；辅助触点保留不替代主告知 | §7.3、§10 |
| 确认机制（一次勾选 vs 逐项） | P3-6 | 维持单页 4 卡 + 底部一次勾选 + 无跳过；勾选不跨流程持久化 | §4 |
| 6 个待定稿点 | — | 按评审意见定稿，见 §9「定稿结论」 | §9 |
| 6 个待定稿点 + 精确中英文文案（设计线 Steven 定稿，修订 3） | — | 6 点口径全部定稿（§9 #1–#6）；最终中英文文案替换 §5：① 英文对齐「相当于私钥」（`effectively your private key — only you hold it`）；② 英文补 `immediately` / `keeps no copy of received messages`；④ 中文标题改为「自毁密码清空本机 Keel 数据」、英文 ④ 改显式触发 `If you turn on the self-destruct password` 与 `import your account again`；勾选英文 `I have read and understand these four points`；权限行英文 `notification permission`；术语口径：端到端加密 / 恢复短语（不用助记词）/ 自毁密码（不用自毁模式）；补齐 i18n 键名建议；§10 #10 与 §11 复测同步 | §5、§9、§10、§11、HTML |
| Vera 评审 PASS_WITH_NOTES（3 P2 + 6 P3，修订 3 r2 回填） | P2/P3 | P2-1 §6 明确第 5 步压紧值为「第 5 步作用域内覆盖值」并给现有值→目标值对照、§7.1 styles.css 改「作用域内覆盖 + 新增」并禁改第 1–4 步外观；P2-2 `onboarding.notice.scrollCue` 改为**实现必做** i18n 键；P2-3 §10 #7 勾选框边界口径改为「浅色 ≥ 3:1（3.68:1）、深色沿用既有 `.consent .box` 约 2.1:1」；P3-1 `duressNote` → `duressEnableNote`；P3-2「助记词」清单补 `:2352`/`:2389`、注明 `:2951`/`:3213-3214` 为普通 UI 文案建议实现批统一；P3-3 中文 ③「对方」→「接收方」；P3-4 第 4 步按钮新键 `onboarding.notice.next`（不用 `t.continue`）、`onboarding.done.title` 改「设置昵称」/ “Set your nickname”；P3-5 定稿「回第 4 步重置 `noticeAck=false`、再进第 5 步须重新勾选」；P3-6 原型右栏 10/12、线框 emoji 说明、`role="list"` 必加、`aria-disabled` 原型省略注、焦点环注、验收 #10 措辞、`#ack` 文案同步；**r2 增量（Vera 增量复核 PASS 后 5 条编辑性 P3，仅 md）**：a §10 #7 改为「低于 WCAG 1.4.11 的 3:1，属既有已接受例外」；b §10 #3 加「细滚动条以平台支持为准；iOS 以底部渐隐 + 文字提示为准」；c §6 作用域落点改为根 `.page` 加 `ob-notice`（`Onboarding.tsx` `.ob-top/.ob-bar/.ob-brand` 在 `.content` 内无条件渲染、`.ob-actions` 与 `.content` 同级，只包第 5 步条件块盖不到）；d §7.1 ⑥ 改 `setNoticeAck(false)`、⑩ 根 `.page` 条件加 `ob-notice`；e §6 对照表 `.ob-brand` 补 `.brand-mark` 现值（26×26/r8/15px）与 `gap 10→9` | §4、§5、§6、§7.1、§7.3、§9、§10、§11、HTML |
| 代码评审后口径更新（bob 代码评审 PASS_WITH_NOTES + 主 PM 裁定，修订 3 r3） | P2-1、P3-①②⑥ | **P2-1 裁定**：「200% 字号」与成品机制不匹配（全 App 文案为 px、`styles.css:328-329` 设 `-webkit-text-size-adjust: 100%`，无全局字体缩放）→ 本批不引入全局字体缩放，200% 从硬性验收降级为**已知限制 + 技术债**（系统字号缩放不作用于 App 内 CSS px，全 App 一致）；验可滚动可达以宿主 textZoom / 浏览器缩放模拟。落点：§4、§6 动态字号与滚动、§9 #7/#8、§10 #2/#11、§11 局限。**P3-②**：第 5 步勾选为同步状态切换、无异步，不设 `aria-busy`（§4、§5）。**P3-①**：第 4 步空昵称提示定稿 `onboarding.done.nameEmptyHint` =「输入名字后可继续。」/ “Enter a name to continue.”（原「输入名字后即可开始。」/ “Enter a name to start.”；§5 第 4 步联动文案、§7.1、§10 #10）。**P3-⑥**：`docs/tech/permission-center-proposal.md` 旧第 4 步标题/Start 表述同步为第 4 步「设置昵称」/第 5 步须知确认 | §4、§5、§6、§7.1、§9、§10、§11、HTML、`docs/tech/permission-center-proposal.md` |

---

## 0. 结论先行（推荐方案）

| 维度 | 建议 |
| --- | --- |
| **环节** | 首次安装 → 创建/导入账号 → **onboarding 最后一页（第 5 步 / 共 5 步）「开始前须知」** → 确认后进入空聊天列表 → 现有统一权限检查（`probe1` → 通知系统弹窗 → `networkGuide`） |
| **与权限的先后** | **先须知、后权限**。须知页位于权限检查之前，且不改变现有 `permissionSetup` 状态机 |
| **形式** | **单页 4 张卡片纵向排列**（不是 4 屏轮播，也不是逐卡点击），每卡：图标块 + 标题 + 1–2 句正文；压紧版式让 390×844 中文默认字号 4 卡完整入屏，超出时保留滚动提示 |
| **顺序** | 按用户列序：① 密钥自持 → ② 收到即删、换设备不同步 → ③ 7 天未接收即删除 → ④ 自毁密码清空本机 Keel 数据 |
| **确认机制** | 页面底部的**一次明确确认**：勾选「我已阅读并了解以上 4 点」+ 主按钮「我已了解，开始使用」；未勾选主按钮禁用；**无「跳过」**；可返回上一步；无遮罩关闭 |
| **四项文案** | 中文为主、每项标题 ≤ 12 字、正文 ≤ 3 句、不用术语（见 §5 定稿；en 同步定稿） |
| **辅助触点** | 保留现有语境提示（恢复短语步、自毁密码确认弹窗、条款/隐私政策、第 1 步 `data-note`），不替代主告知；长期可回看入口建议放「设置 → 关于/帮助」（后续可选，非本期） |
| **实现面** | 全部在共享 UI（`Onboarding.tsx` / `i18n.ts` / `styles.css`，跨 iOS/Android 同一份）；**零壳、零内核、零契约、零服务器、零新持久存储** |
| **不跳过性** | 未确认须知就调不到 `onComplete`，进不了聊天列表、也触发不了权限检查；已有账号/升级用户不进 onboarding，天然不打扰 |
| **已定稿口径** | 术语「端到端加密 / 恢复短语 / 自毁密码」；须知在昵称之后（第 5 步）；底部权限行保留并改平台中性措辞；强杀边界接受并记录（不做持久门禁）；未勾选主按钮禁用；精确中英文文案已由设计线定稿（修订 3，§5 / §9） |

---

## 1. 现状核对（只读事实）

1. **Onboarding 4 步**（`packages/ui/src/Onboarding.tsx`）：
   - 第 1 步「创建或导入」（`step === 1`，`:794`）：选择创建/导入；底部条款勾选框 `.consent`（`consent.acceptLabel`「接受条款」）与 `TermsGate` 弹窗（`:1168`）；`.data-note` 小字提示数据使用与「加密消息在 7 天后或送达时删除」；`gate-hint` 提示（`.gate-hint` 样式）由条款门对话框点「暂不」触发（`declineGate()` → `setNudge(true)`，`:499-503`），第 1 步主按钮不置灰。
   - 第 2 步恢复短语（`:888` 导入 / `:958` 创建预览 12 词 / `:973` 确认 3 词）。恢复短语页文案仅「写下这 12 个词，切勿分享」——**没有**说明「丢失后服务方无法找回」。
   - 第 3 步设置本地密码（`:1000`）：`submitPassword` 调 `core.vaultImport` / `core.vaultCommit`（`:694`/`:698`）——**账号在本机创建完成**，随后 `onVaultCreated`（`:713`）→ 进入第 4 步。
   - 第 4 步昵称 + 地址卡（`:1034`）：主按钮文案为 `copy.done.start`（中文「开始」，en `Start`；`:1135`）→ `finishOnboarding`（`:745`）：`profileSet` 后 `onComplete(address)`（`:758`）。
   - 步骤计数与进度条写死 4：`t.stepOf(step, 4)`（`:782`）、`step / 4`（`:786`）；`clearSecrets` 的 `if (step >= 4) return;`（`:164`）使后台/失焦不会把第 4 步重置回第 1 步（该早退同样覆盖未来的第 5 步）。
   - **系统返回键订阅**：`if (step === 2 || step === 3 || step === 4) { goBack(); return true; }`（`Onboarding.tsx:343`，effect 依赖数组含 `step`，`:350`）。**`goBack()`**（`Onboarding.tsx:505` 起，分支至约 `:545`）只有 step 2/3/4 分支，没有 step 5。
2. **进度与系统权限的真实顺序**（`packages/ui/src/KeelApp.tsx:2593`、`docs/design/permission-redesign-20261222.md` Q13）：
   - `onComplete` 里才写 `writePermissionGuidePending(address)`（`keel.permissionGuide.v1` 的 `pending`），dispatch `explicit-unlock`；
   - 进入默认 `chats`（空列表）后 `permissionSetup.setupStart()`：`probe1`（`GET /v1/health`，iOS 首次真实网络请求在蜂窝数据下会触发系统「无线数据」弹窗）→ `notify`（仅通知未询问且可请求时**直接弹系统通知授权框**，无 App 自绘前置说明页）→ `done` / `probe2` / `networkGuide`（App 自绘的去设置/重试/稍后对话框）。
   - 引导期（创建/导入全过程）**零权限检查、零网络**；麦克风/相机只在真正使用时弹；相册走系统选择器无权限。Android 无运行时网络权限弹窗。
3. **四项事实的现有依据**：
   - 已送达即删：收件方 ack 时 `UPDATE messages SET acked_at=?, envelope=x''`（`server/src/ack.ts:183`），**密文立即清空**；消息行（不含内容的元数据）由清理任务按 `expire_at <= now` 删除（`server/src/index.ts:443-455`）；媒体对象 ack 后删，无内容的最小记录最长 14 天（`i18n.ts:2404`）。条款原文为「已送达的密文与媒体在接收方设备确认后从服务器删除」。
   - 7 天 TTL：`MAX_MESSAGE_TTL_SECONDS = 7*24*60*60`（`server/src/config.ts:13`）。
   - 自毁：现有 UI 只叫「自毁密码」（`i18n.ts:3208-3233`），**没有「自毁模式」一词**；输入自毁密码时 `erase_local_data_with_reason(ERASE_REASON_DURESS)` 清除 Keel 在本机的 vault/消息库/媒体/设置/push/webview 数据等全部数据（iOS `client/ios/src-tauri/src/core.rs:4101`、Android 同源 `EraseReason::Duress`）；现有确认文案已写「不可恢复，只能用助记词重建」。
   - 条款/隐私政策（`i18n.ts:2344`/`2356`/`2402`/`2404`）已含四项实体内容；onboarding 与隐私政策用「恢复短语」，自毁弹窗用「助记词」；品牌/条款统一用「端到端加密」，全仓无「点对点」。
   - `.data-note`（13px muted 小字）只提「加密消息在 7 天后或送达时删除」；恢复短语页未提丢失不可找回；自毁密码确认弹窗有提示。
   - **结论**：没有任何一处让用户在「第一次使用前」成组、简明地读懂这 4 项并作出确认。本页面正是补这个缺口。

---

## 2. 时机：先须知，后权限（正面回答用户的顾虑）

**结论：站在「权限申请之前」。** 即：账号创建/导入完成 → 第 5 步须知卡（确认）→ 进入聊天列表 → 才发生 `probe1`（网络）与 `notify`（通知系统弹窗）。

理由：

1. **知情同意的顺序**：权限系统弹窗应在用户已知道「为什么需要、不给会失去什么」之后出现。把告知放在弹窗之前是平台通行原则（iOS 常见的 pre-permission priming；`ui-ux-pro-max` 检索库中该主题无直接条目，此条为通用平台规范，非库内命中，特此标明）。
2. **通知权限非常依赖前情**：用户要先知道「消息收到即删」「7 天未接收会删除」「换设备不同步」，才会明白**通知是「及时收到、不错过会被删除消息」的关键提醒**，而不是可有可无的打扰。否则系统弹窗出现得突然，用户随手拒绝，之后也不知道代价。注意文案只做陈述与建议（「开启通知，可提醒你及时接收」），不强制、不恐吓，也不承诺必须开启。
3. **网络**：iOS 在蜂窝数据下首次真实请求（`probe1`）会拉起系统「无线数据」弹窗。先须知再联网，符合「先告知，后发送/联网」；当前引导期全程零网络，须知页本身也能做到零网络、零存储，正好插在联网之前。
4. **「使用前告知」字面要求**：进入聊天列表即开始使用。放在权限之后，用户已经被系统弹窗打断过，且未读须知就已经在用了。
5. **不破坏 2026-12-22 Q13 定稿**：Q13 明确 `notify` 阶段不画 App 自绘的权限说明页/次级按钮，只直接弹系统框。把须知做成 onboarding 的最后一页（`onComplete` 之前），原 `permissionSetup`（`probe1`/`notify`/`probe2`/`networkGuide`、`keel.permissionGuide.v1`、互锁）**一行都不用改**。

### 备选时机对比

| 方案 | 做法 | 优点 | 问题 | 结论 |
| --- | --- | --- | --- | --- |
| **A（推荐）** | onboarding 最后一页（第 5 步），`onComplete` 之前 | 先告知后权限；零网络；不动权限状态机；天然只对新账号显示；未确认进不了应用 | onboarding 多一页；极端强杀边界见 §7.3 | **采用** |
| B | 权限之后（`probe1`/`notify` 完成或 `networkGuide` 结束后再弹） | 权限弹窗不被阅读打断 | 用户先被系统弹窗打断甚至已拒绝通知，才看到告知；需额外持久标记；违背「使用前」 | 不采用 |
| C | 放到引导最前或并入条款勾选处 | 更早 | 此时还没见恢复短语，④ 自毁也无对象；条款区信息已密，再好文案也会被淹没 | 不采用 |
| D | 只扩充条款 / 隐私政策 | 法务完备、零 UI | 长文档用户不读；无法做到「简短易懂 + 明确确认」 | 不采用（但保留文档内已有段落） |
| E | 拆到各场景（恢复短语页讲 ①、通知弹窗前讲 ③、自毁设置讲 ④） | 语境最佳 | 不成组，没有「一次确认」的节点，无法保证使用前全部读懂 | 作为**辅助触点**保留，不替代 A |

---

## 3. 呈现形式：单页 4 张卡片 + 一次确认

### 3.1 线框（屏内视口精确 390×844，深色；压紧版式，中文 4 卡首屏全见）

> 原型手机屏内容区为真实 390×844（外框 416×870 仅装饰）。纵向已按 P1 压紧：`ob-scroll` 顶部内边距 12、`ob-top` 28+4、`ob-bar` 10、`ob-brand` 24+10、H1 26/1.2 + 4、lede 15/1.4 + 10、卡片 `padding 10px 12px`、卡间距 8、图标块 34、卡正文 13.5/1.45、底部操作区 `padding 8px 16px 16px`、间距 6、勾选行 14.5/1.45、主按钮 16.5。

```
┌──────────────────────────────────────┐
│  ←                                 5 / 5 │  ← 顶栏：返回第 4 步 + 步骤计数（.ob-top）
│  ────────────────────────────────────  │  ← 进度条 100%（--accent-ink）
│  [K] Keel                            │  ← 品牌行
│                                      │
│  开始前，请了解这 4 件事              │  ← H1 26/700 --text（.ob-title，text-wrap: balance）
│  Keel 和常见的聊天软件不太一样。      │  ← lede 15 --text-muted（.ob-lede）
│  请花一点时间读完这 4 点。            │
│                                      │
│  ┌────────────────────────────────┐  │
│  │ [🔑]  密钥只在你手里            │  │  ← 卡片：surface + 1px --line，radius 14，
│  │       消息端到端加密；恢复短语  │  │    padding 10px 12px，卡间距 8
│  │       （相当于你的私钥）由你    │  │    左侧 34×34 图标块（accent-dim 底、
│  │       自己保管；丢失无法找回。  │  │    accent-border 边、accent-ink 描边 1.7）
│  └────────────────────────────────┘  │    卡标题 15.5/600 --text；正文 13.5/1.45
│  ┌────────────────────────────────┐  │    --text-body，text-wrap: pretty
│  │ [💬]  收到即删，换设备不同步    │  │
│  │       对方设备确认收到后，服务  │  │
│  │       器会立即删除消息内容，不  │  │
│  │       保存已收到的消息。换设备  │  │
│  │       或重新导入账号后，不会同  │  │
│  │       步历史聊天记录。          │  │
│  └────────────────────────────────┘  │
│  ┌────────────────────────────────┐  │
│  │ [⏳]  7 天未接收，消息会被删除  │  │
│  │       超过 7 天没有被接收的消  │  │
│  │       息，服务器会删除，接收方  │  │
│  │       再也收不到。开启通知，可  │  │
│  │       提醒你及时接收。          │  │
│  └────────────────────────────────┘  │
│  ┌────────────────────────────────┐  │
│  │ [🧹] 自毁密码清空本机 Keel 数据 │  │
│  │       设置自毁密码后，在解锁界  │  │
│  │       面输入它会静默清除本机全  │  │
│  │       部 Keel 数据，包括本机账  │  │
│  │       号，且无法撤销；之后需用  │  │
│  │       恢复短语重新导入账号。    │  │
│  └────────────────────────────────┘  │
│  ── 细滚动条（仅在超出时出现，4px）──  │
│  ── 底部渐隐 + 「向下滚动查看全部 4 条 ↓」│  ← 仅当可继续向下滚时显示；滚到底隐藏
├──────────────────────────────────────┤  ← 底部固定操作区（.ob-actions）
│  接下来，Keel 会联网并请求通知权限，  │  ← 权限预期管理行（平台中性；可选）
│  用于收发消息和提醒。                │
│  ┌────────────────────────────────┐  │
│  │ ☐  我已阅读并了解以上 4 点      │  │  ← 复用 .consent 勾选样式，整行热区 ≥44px
│  └────────────────────────────────┘  │
│  [        我已了解，开始使用        ] │  ← primary（未勾选时 .disabled）
└──────────────────────────────────────┘
```

**首屏可见性（硬性要求，实测见 §11）**：390×844 中文默认字号，4 张卡全部位于首屏滚动视口内（卡 1–4 的纵向位置 176–612，滚动视口高 698，余 86px），无滚动条、无提示。375/320/430 中文同样 4/4 首屏全见。英文 390 超出 166px（修订 3 定稿文案复测，§11）：卡 1–3 完整（#3 底 650）、卡 4 从 658 起仅顶部可见，同时出现可见细滚动条 + 底部渐隐 + 「向下滚动查看全部 4 条 ↓」提示；滚到底提示消失。线框里的 `[🔑][💬][⏳][🧹]` emoji 仅作图标示意；成品图标为 §6 与原型中的内联线描 SVG（钥匙 / 气泡减号 / 沙漏 / 橡皮擦）。

### 3.2 方案对比

| 方案 | 做法 | 优点 | 问题 | 结论 |
| --- | --- | --- | --- | --- |
| **A（推荐）** | 单页 4 卡纵向 + 底部一次确认 | 范围一目了然；一屏一次动作完成；4 卡同页可回看，无连点疲劳；实现/测试简单；读屏顺序自然 | 小屏/大字号/英文需滚动（底部 CTA 固定可接受；有滚动提示） | **采用** |
| B | 4 屏逐卡（每张一屏，「下一步」×4） | 每项聚焦、注意力高 | onboarding 变 8 步；4 次机械点击反而降低阅读；进度/返回/测试成本高；用户看不到全貌 | 不采用 |
| C | 横向轮播 / 故事页（圆点 + 左右滑） | 有产品引导感 | 滑动会隐藏后 3 项；易被划完；无障碍与 RTL/长文案风险 | 不采用 |
| D | 单页 4 卡 + 不设勾选，直接主按钮 | 摩擦最小 | 与第 1 步条款勾选的既有模式不一致；「确认」不够显式，易被当作普通「下一步」划过 | 不采用（保留 A 的勾选） |
| E | 必须滚动到底才启用按钮 | 强制翻完 | 属压迫式设计；用户仍可盲滚；测试麻烦 | 不采用（以「首屏全见 + 滚动提示」保证 4 条真实可见） |

### 3.3 放哪一步、按钮怎么改

- 新增第 5 步 `notice`（建议常量/状态命名，如 `step === 5`）：
  - 第 4 步（昵称）主按钮文案从「开始」改为「下一步」——**新增键 `onboarding.notice.next` =「下一步」/ “Next”**（不要用 `t.continue`，其值为「继续」/ “Continue”）；第 4 步屏标题 `onboarding.done.title` 从「大功告成」/ “You’re set” 改为「设置昵称」/ “Set your nickname”（后面还有必读的第 5 步）；点击只 `setStep(5)`，不再直接 `finishOnboarding`；
  - 第 5 步主按钮「我已了解，开始使用」→ 调 `finishOnboarding()`（沿用现有 `profileSet` + `onComplete` → `writePermissionGuidePending` 的路径）；
  - `stepOf(step, 5)`、进度条 `step / 5`；第 5 步顶部返回 → `goBack()` 回第 4 步（昵称保留）；
  - **必须同步改的两处逻辑**（bob P2-4）：系统返回键订阅 `Onboarding.tsx:343` 的 `step === 2 || step === 3 || step === 4` 要加 `step === 5`（否则 Android 第 5 步按系统返回会返回 false → 退出/切后台）；`goBack()`（`:505-545`）要加 `if (step === 5) { setStep(4); }`（否则顶部返回箭头无效）；
  - `clearSecrets` 的 `step >= 4` 早退已覆盖第 5 步；顶部返回按钮 `step > 1`（`:766`）也已覆盖第 5 步。
- 备选：把须知放第 4 步、昵称顺延第 5 步。**已定稿采用「昵称之后」**：账号在第 3 步已创建，放在昵称后作为进入应用前的最后一道闸口。

---

## 4. 确认机制与无障碍

- **一次整页确认，不逐项勾选**：4 张卡各自是一个清晰视觉单元；底部 1 个勾选 + 1 个主按钮就是用户的明确确认动作。逐项 4 次勾选/点击是机械动作，不增加理解（bob P3-6 同意）。
- **勾选控件沿用第 1 步 `.consent` 的既有语言**（18×18 圆角勾选框 `aria-pressed`，整行可点、换行自然）；未勾选时主按钮 `disabled` + `.disabled` 样式，不弹提示，与第 4 步昵称按钮禁用态一致。**不默认预勾选**；勾选状态不跨流程持久化（每次重走 onboarding 重新勾）。**同轮返回口径（定稿）**：`goBack()` 从第 5 步回第 4 步时重置 `noticeAck = false`，再次进入第 5 步须重新勾选（`onboardingFinal.test.ts` 补一条断言）。
  - 说明：第 1 步的 `gate-hint` 提示实际由条款门对话框点「暂不」触发（`declineGate()` → `setNudge(true)`，`Onboarding.tsx:499-503`），且第 1 步主按钮不置灰（点击后被 `canEnterFlow` 拦下弹 `TermsGate`）；本页不用这种模式，采用与第 4 步一致的「主按钮禁用」。
- **不设「跳过」**：这不是可选教程，是后果性告知与确认（`ui-ux-pro-max` 库内 Onboarding/User Freedom 条目要求教程可跳过、可返回；此条目面向「功能导览」，不适用于必须的知情确认——这里保留「可返回上一步」，四项全部同页可见，也不做多屏强制教学）。
- **不能点遮罩/返回键关闭**：它是 onboarding 的一步，不是弹窗；Android 系统返回 = 顶部返回箭头 = `goBack()` 回第 4 步（依赖 §3.3 两处逻辑改动）。
- **读屏 / 无障碍**：
  - 4 张卡用 `<ul class="notice-list" role="list">`/`<li>`（**必须加 `role="list"`**：`list-style: none` 在 iOS WebKit/VoiceOver 会去掉列表语义；原型已加），每卡标题 + 正文，图标 `aria-hidden="true"`；
  - 勾选按钮有可读名称（`aria-label` 由 i18n 生成，如「我已阅读并了解以上 4 点」/ `I have read and understand these four points`），`aria-pressed` 沿用第 1 步；**第 5 步勾选为同步状态切换、无异步，不设 `aria-busy`**（bob 代码评审 P3-2 裁定）；原型切换 EN 时同步切换 `aria-label` 与 `<html lang>`；
  - 主按钮禁用时 `disabled` + `aria-disabled="true"`（原型 `#cta` 仅设 `disabled`，成品沿用第 4 步 `Onboarding.tsx:1149-1150` 写法）；勾选后焦点留在按钮；焦点环沿用全局 `--focus-ring`（浅色 `#0B6E66` 6.11:1；原型 `button:focus-visible` 用 `--doc-accent` 仅预览，不进成品）；
  - 标题/正文不截断、不限高；320px 宽下卡片内容自然换行、整页可滚动，底部操作区始终可达（`flex: 0 0 auto`，沿用 `.ob-actions`）；宿主 textZoom / 浏览器缩放等文本放大下同样允许滚动、底栏固定可达（成品不随系统字号缩放，见 §6 动态字号、§9 #8）；
  - 无必须的动画；滚动提示与渐隐为即时状态（无过渡动画），reduced motion 安全；
  - 滚动提示元素 `aria-hidden="true"`（纯视觉辅助，读屏用户可直接顺次读到 4 张卡）。
- **触控目标**：勾选整行 ≥ 44px 高（原型 44px+）；主按钮全宽 ≥ 44px（实现沿用 `.primary` 既有尺寸）；返回箭头沿用 `.ob-top .icon-btn`（现有实现）。
- **与系统弹窗的衔接**：勾选并确认后立刻进入空聊天列表并按现状弹 `probe1`/`notify`；页面底部那行预期管理文案仅说明「接下来 Keel 会联网并请求通知权限」，不新增按钮或权限前置页，不违反 Q13。

---

## 5. 最终文案（修订 3 定稿，设计线 Steven；中文为主，en 同步）

原则：① 卡标题尽量 ≤ 12 个汉字、正文 ≤ 3 句；② 用 onboarding 已有词「恢复短语」（不单独引入「助记词」）；③ 不出现「中继/密文/密钥派生」等术语；④ 不写「永久」「绝对」；⑤ 不吓人、不红色；⑥ 每条只讲一件事和它的后果；⑦ 英文为陈述句式、与中文一一对应。

### 页面级

| 键（建议） | 中文 | English |
| --- | --- | --- |
| `onboarding.notice.title` | 开始前，请了解这 4 件事 | Four things to know before you start |
| `onboarding.notice.lede` | Keel 和常见的聊天软件不太一样。请花一点时间读完这 4 点。 | Keel works differently from most chat apps. Take a moment to read these four points. |
| `onboarding.notice.ack` | 我已阅读并了解以上 4 点 | I have read and understand these four points |
| `onboarding.notice.hint`（保留） | 接下来，Keel 会联网并请求通知权限，用于收发消息和提醒。 | Next, Keel will connect to the network to send messages and ask for notification permission to alert you. |
| `onboarding.notice.cta` | 我已了解，开始使用 | I understand — get started |
| `onboarding.notice.scrollCue`（**实现必做** i18n 键；文字样式可按实现评审微调） | 向下滚动查看全部 4 条 ↓ | Scroll to see all four ↓ |

**第 4 步联动文案（i18n 新增/改值）**：`onboarding.done.title` 改值「设置昵称」/ “Set your nickname”；`onboarding.notice.next`（新键）「下一步」/ “Next”；`onboarding.done.nameEmptyHint` 改值「**输入名字后可继续。**」/ “**Enter a name to continue.**”（原「输入名字后即可开始。」/ “Enter a name to start.”，与新按钮「下一步」语义对齐；`onboardingFinal.test.ts:545`/`:588` 断言同步）。

### 4 张卡片（修订 3 定稿）

| # | i18n 键（`onboarding.notice.items.*`） | 图标方向 | 中文标题 | 中文正文 | English title | English body |
| --- | --- | --- | --- | --- | --- | --- |
| ① | `key.title` / `key.body` | 钥匙（key，线描） | 密钥只在你手里 | Keel 的消息是端到端加密的。恢复短语（相当于你的私钥）由你自己保管；一旦丢失，我们也无法帮你找回。 | Your key stays with you | Messages are end-to-end encrypted. Your recovery phrase is effectively your private key — only you hold it. If you lose it, we can’t recover it for you. |
| ② | `receipt.title` / `receipt.body` | 消息气泡 + 减号（收到即删） | 收到即删，换设备不同步 | 对方设备确认收到后，服务器会立即删除消息内容，不保存已收到的消息。换设备或重新导入账号后，不会同步历史聊天记录。 | Deleted on receipt, no history on a new device | Once the recipient’s device confirms receipt, the server immediately deletes the message content and keeps no copy of received messages. Switching devices or importing your account again won’t bring back your chat history. |
| ③ | `expiry.title` / `expiry.body` | 沙漏（7 天） | 7 天未接收，消息会被删除 | 超过 7 天没有被接收的消息，服务器会删除，接收方再也收不到。开启通知，可提醒你及时接收。 | Unreceived after 7 days, deleted | If a message isn’t received within 7 days, the server deletes it and the recipient will never get it. Turn on notifications so you’re alerted in time. |
| ④ | `duress.title` / `duress.body` | 橡皮擦（清空本机 Keel 数据） | 自毁密码清空本机 Keel 数据 | 设置自毁密码后，在解锁界面输入它会静默清除本机全部 Keel 数据，包括本机账号，且无法撤销；之后需用恢复短语重新导入账号。 | Self-destruct password erases Keel data on this device | If you turn on the self-destruct password, entering it on the unlock screen silently erases all Keel data on this device, including your local account. It can’t be undone — you’ll need your recovery phrase to import your account again. |

**无障碍读屏文本（定稿）**：

- 勾选按钮可访问名 = 可见勾选文案，同一键 `onboarding.notice.ack`：`我已阅读并了解以上 4 点` / `I have read and understand these four points`；`aria-pressed` 表勾选状态；无异步，不设 `aria-busy`（bob 代码评审 P3-2）；切换语言同步 `aria-label` 与 `<html lang>`（原型已实现）。
- 主按钮可访问名 = 可见文案 `我已了解，开始使用` / `I understand — get started`；禁用时 `disabled` + `aria-disabled="true"`（原型省略 `aria-disabled`）。
- 页面 `<h1>` = `onboarding.notice.title`（`开始前，请了解这 4 件事` / `Four things to know before you start`）；4 张卡为 `<ul class="notice-list" role="list">` / `<li>`（`role="list"` 必加），卡标题 `<h2>`、正文 `<p>`，读屏按 ①→④ 顺次读出；图标、底部渐隐与滚动提示 `aria-hidden="true"`。
- 返回箭头沿用 onboarding 既有 `.ob-top` 返回按钮的可访问名（原型中为装饰性 `aria-hidden` 箭头）。

### 措辞与术语口径（修订 3 定稿）

1. **「端到端加密」/ “end-to-end encryption”——定稿**。核对：条款 zh `i18n.ts:2344`、隐私政策 zh `:2377`/`:2414`/`:2428` 与 en `:1189`/`:1222`/`:1259`/`:1273`、`docs/design/brand.md:105`、`docs/product/requirements.md:91` 全部使用该词；全仓产品文案无「点对点」（仅 `docs/product/discussion.md:7` 内部讨论出现）。Keel 的密文经自有中继转发，并非设备直连，「点对点（P2P）」字面易误解为直连。**用户口述的「点对点加密」与现有条款不一致时，以条款「端到端加密」为准**；「点对点」只作内部口径，不进任何用户可见文案（bob §三 #1 采纳）。
2. **「恢复短语」vs「助记词」——定稿：产品 UI 统一用「恢复短语」/ “recovery phrase”**。本页只用「恢复短语」，不出现「助记词」。核对：英文侧条款/隐私政策/自毁弹窗已全部用 recovery phrase（`i18n.ts:1189`/`1224`/`2093`/`1822`）；中文侧 onboarding 与隐私政策用「恢复短语」，但中文条款/隐私政策（`i18n.ts:2344`/`:2352`/`:2356`/`:2379`/`:2389`，共 5 处）与两处中文 UI（`:2951` 删除账号后果、`:3213-3214` `duressEnableNote` 自毁密码开启说明）仍写「助记词」（`grep -n 助记词 packages/ui/src/i18n.ts` 共 7 行）。**条款/隐私政策 5 处另开 i18n 清理批次**（改条款文本需同步 `TERMS_VERSION` 评审）；**两处 UI 文案（`:2951`、`:3213-3214`）不涉条款与版本，建议实现批顺手改为「恢复短语」**（否则开启自毁密码时弹窗仍写「助记词」、与本页 ④ 双词并存）；至少须写入验收单已知缺口。本页不混用。① 用「（相当于你的私钥）」而不是「（你的私钥）」，英文同步为 `effectively your private key`，因恢复短语是派生密钥的助记词，隐私政策也是分开说「私钥与助记词」（bob P3-2）。
3. **「自毁密码」vs「自毁模式」——定稿：只用「自毁密码」/ “self-destruct password”**。现有 UI 只有「自毁密码」（`i18n.ts:3208-3233`），全产品没有「自毁模式」，该词不进任何文案。④ 标题与正文写清：可选开启（设置自毁密码后）、在解锁界面输入时静默触发、范围（本机全部 **Keel** 数据，含本机账号；标题带 `Keel`、英文 `Keel data on this device`，避免误读为清空整台手机）、后果（不可撤销、之后需用恢复短语重新导入账号），与现有 `duressConfirmOn`/`duressEnableNote` 口径一致（bob P2-2）。
4. **② 的精确口径**：触发点是接收方设备确认收到（ack），立即清空的是**消息密文内容**（`server/src/ack.ts:183`），不含内容的元数据行由清理任务按 `expire_at`（≤ 7 天）删除，媒体最小记录最长 14 天；条款原文「已送达的密文与媒体在接收方设备确认后从服务器删除」。面向用户的措辞为「对方设备确认收到后，服务器会立即删除消息内容，不保存已收到的消息」，不写「服务器从不存消息」（未送达密文最多暂存 7 天，由 ③ 交代）（bob P2-3）。
5. **③ 统一用「删除」**：标题与正文都用「删除」，不再混用「销毁」；与 `.data-note`「加密消息在 7 天后或删除」和隐私政策「未送达的消息密文最长保留 7 天，到期删除」一致。
6. **底部权限预期行（bob P2-1，定稿：保留）**：原文「系统会询问网络与通知权限」在双端都不准确——Android 无运行时网络权限弹窗（只有通知权限；网络失败走 App 内 `networkGuide` 对话框）；iOS「无线数据」弹窗仅在蜂窝数据下首次真实请求时出现。定稿为平台中性措辞：「接下来，Keel 会联网并请求通知权限，用于收发消息和提醒。」/ “Next, Keel will connect to the network to send messages and ask for notification permission to alert you.”（只陈述将发生的事实：联网 + 请求通知权限；不分平台两套 key）。**保留该行**：给用户一点心理准备，减少系统弹窗的突兀感；不是权限前置页/按钮，不违反 Q13。

---

## 6. 视觉规格（沿用 Keel 语义 token，不新增颜色）

- **版式骨架与作用域（Vera P2-1 回填）**：结构沿用 onboarding 现有骨架：`.ob-top`（返回 + `5 / 5`）、`.ob-bar` `.progress`、`.ob-brand`、`.ob-title`、`.ob-lede`、`.content`（内部滚动）与同级底部 `.ob-actions`（`flex: 0 0 auto`，`background: var(--bg)`）。**下列压紧值为「第 5 步作用域内对既有类的覆盖值」**——实现把作用域类加在根 `.page` 上（如 `className={step === 5 ? "page ob-notice" : "page"}`）：现有 `Onboarding.tsx` 的 `.ob-top`/`.ob-bar`/`.ob-brand`（`:765`/`:784`/`:789`）在 `.content`（`:764`–`:1072`）内无条件渲染、`.ob-actions`（`:1075`）与 `.content` 同级，只包第 5 步条件块盖不到它们；**不得改动第 1–4 步外观**；既有 `styles.css` 的值与目标值不同（Vera 原样复用反事实实测：中文 320 溢出 135px、390 溢出 6px 且出现提示，§10 #1 会挂）。现有值 → 目标值对照：

| 类（`styles.css` 现状） | 现有值 | 第 5 步目标值（原型） |
| --- | --- | --- |
| `.content`（原型 `.ob-scroll`） | `:685` `padding: 16px 16px 24px` | `padding: 12px 16px 6px` |
| `.ob-top` | `:734` `min-height: 32px; margin-bottom: 10px` | `min-height: 28px; margin-bottom: 4px` |
| `.ob-bar` | `:767` `margin-bottom: 46px` | `margin-bottom: 10px` |
| `.ob-brand` | `:754` `gap: 10px; margin-bottom: 12px`；`strong 17px`；`.brand-mark`（`:720-732`）26×26 / radius 8 / 15px | `gap: 9px; margin-bottom: 10px`；`.brand-mark` 24×24 / radius 7 / 13px；`strong 16px` |
| `.ob-title` | `:820` `28px; margin-bottom: 8px` | `26px / 1.2 / 700；margin-bottom: 4px；text-wrap: balance` |
| `.ob-lede` | `:828` `17px; margin-bottom: 20px` | `15px / 1.4；margin-bottom: 10px` |
| `.ob-actions` | `:806` `padding: 10px 16px; gap: 8px` | `padding: 8px 16px 16px; gap: 6px` |
| `.consent` | `:1042` `padding: 14px; 15px/1.55`（无 `min-height`） | `padding: 10px 12px; 14.5px/1.45; min-height: 44px` |
| `.primary` | `:874` `padding: 13px 16px; border-radius: 6px; font-size: 17px` | `padding: 12px 16px; border-radius: 8px; font-size: 16.5px; min-height: 44px` |

第 5 步目标值明细（修订 2 压紧，P1 修复；均在上述作用域内）：
  - `.ob-scroll` 顶部内边距 12；`.ob-top` 最小高 28、`margin-bottom 4`；`.ob-bar` `margin-bottom 10`；`.ob-brand` 图标 24、`margin-bottom 10`；
  - `.ob-title` 26px / 1.2 / 700（`text-wrap: balance`）、`margin-bottom 4`；`.ob-lede` 15px / 1.4、`margin-bottom 10`；
  - `.notice-list` 纵向 flex，`gap 8px`；
  - `.notice-card`：`background: var(--surface)`、`1px solid var(--line)`、`border-radius: 14px`、`padding: 10px 12px`、图标与文字 `gap: 10px`；
  - `.notice-icon`：34×34、`border-radius: 10px`、`background: var(--accent-dim)`、`1px solid var(--accent-border)`；内联 SVG 20×20、`stroke-width 1.7`、圆头圆角、`stroke: var(--accent-ink)`、`aria-hidden="true"`。沿用 TermsGate 图标块构造，按卡片密度缩小；
  - 卡标题 15.5px / 1.3 / 600 / `--text`，`margin-bottom 2`；卡正文 13.5px / 1.45 / `--text-body`，`text-wrap: pretty`（避免单字/短词孤立成行，与会员按钮固定两行教训同源——原型中文提示行实测 390 宽 1 行、320/375 宽 2 行且无孤字）；
  - 卡内正文不使用 `--text-muted`（正文级信息需更高对比度）；不截断、不限高。
- **滚动与提示（P1 修复）**：
  - **不隐藏滚动条**：超出时显示 4px 细滚动条（`scrollbar-width: thin`；`::-webkit-scrollbar` 4px、thumb `--border-control`、track 透明）；未超出时浏览器不显示滚动条；
  - 内容超出且未滚到底时，滚动区底部叠加 26px 渐隐（透明 → `--bg`）+ 居中 pill「向下滚动查看全部 4 条 ↓」（11.5px、`--text-muted`、`--surface-2` 底、`1px --line` 边），`aria-hidden="true"`；滚到底立即隐藏（无过渡动画，reduced motion 安全）；
  - 中文 390/375/320/430 默认字号内容全部入屏 → 无滚动条、无渐隐、无提示；英文 390/320 → 提示出现且滚动可达（实测 §11）；原型 200% / 宿主 textZoom 等文本放大模拟下同样出现提示且可滚动；
  - **实现必做（Vera P2-2 回填）**：细滚动条（平台支持处）+ 底部渐隐 + 文字提示 pill（`onboarding.notice.scrollCue` 为必加 i18n 键）。原因：iOS WKWebView 不保证渲染自定义滚动条（系统浮层指示器仅滚动时短暂出现），若省略 pill，英文 390（卡 4 仅露 22px）在 iOS 上会失去持续可见的提示、回归 bob P1；仅 pill 的字号/间距等文字样式可在实现评审微调。
- **底部操作区**：
  - 预期管理行（定稿保留，§9 #3）：12.5px / 1.4 / `--text-muted`，`text-wrap: pretty`；
  - 勾选行：第 5 步作用域内覆盖 `.consent`（目标值见上表：`padding: 10px 12px`、`border-radius: 12px`、`1px solid var(--line)`、`background: var(--surface)`、14.5px/1.45 `--text`、最小高 44px；18×18 `.box`、`--border-control` 边；选中 `--accent` 底 + ✓ `--on-accent`）；整行可点、`aria-pressed`；
  - 主按钮：第 5 步作用域内覆盖 `.primary`（目标值见上表；`--accent` 底、`--on-accent` 字、16.5px/600、最小高 44px）；禁用沿用 `.primary.disabled`（`--surface-2` 底、`--text-muted` 字）。
- **对比度**（沿用 TermsGate 评审实算值）：`--text` on `--bg` 16.66:1 / 18.72:1；`--text-body` on `--bg` 11.86:1 / 14.61:1；`--text-muted` on `--bg` 6.13:1 / 6.40:1；卡片正文 `--text-body` on `--surface`（深色 84% Ice 叠 5.5% 卡底、浅色 `#1F2A33` on `#FFFFFF`）均 ≥ 4.5:1；勾选框边 `--border-control` 为非文本控件：深色 24% Ice 叠 `--surface` 约 2.1:1（沿用既有 `.consent .box` 体系值，深色不达 3:1，与第 1 步条款勾选一致、已接受，见 §10 #7）；浅色 `#7A8791` on `#FFFFFF` 3.68:1（≥ 3:1）；选中态由 ✓ + `--accent` 底双信号（不只靠颜色）。
- **不做的**：不做插画/照片/渐变卡/大数字装饰；不把 ④ 画成红色告警（它是功能说明，不是危险操作确认；红色留给真正的破坏性确认如删除账号）；不新增图标字体库或外部资源；不仿系统弹窗。
- **双主题**：全部走语义 token，`data-theme="light"` 自动翻转；浅色 `--surface` 为 `#FFFFFF`，卡片靠 `--line` 与 `--bg` 区分（与 `.choice` 一致）。
- **动态字号（口径更新：bob 代码评审 P2-1，主 PM 裁定）**：成品沿用全 App 现状——文案为 CSS px，`styles.css:328-329` 设 `-webkit-text-size-adjust: 100%; text-size-adjust: 100%`，无全局字体缩放机制；iOS WKWebView Dynamic Type 不缩放 CSS px，Android 取决于宿主 `textZoom`（App 内未设）。**本批不引入全局字体缩放**；「系统字号缩放不作用于 App 内 CSS px」记为**已知限制 + 技术债**（全 App 一致，非本页引入）。字号相关验证以 320 宽、英文长文案为主，文本放大下的可滚动可达以宿主 textZoom / 浏览器缩放模拟为准（原型 `--fs` 200% 仅作该模拟，不代表系统设置入口）。
- **宽度**：原型可切 320/375/390/430；实现按 320–430 检查换行、无截断、无横向滚动。英文行宽 ≤ 内容容器宽。

---

## 7. 可落地实现约束与影响面（建议，不实施）

### 7.1 涉及面（全部共享 UI，双端同一份）

| 文件 | 建议改动 | 说明 |
| --- | --- | --- |
| `packages/ui/src/Onboarding.tsx` | ① 新增第 5 步 `notice` 渲染与 `noticeAck` 状态；② 第 4 步按钮从 `finishOnboarding()` 改为 `setStep(5)`（文案改为「下一步」/ “Next”，新增键 `onboarding.notice.next`，不用 `t.continue`）；③ 第 5 步主按钮调 `finishOnboarding()`；④ `t.stepOf(step, 5)` 与进度条 `step / 5`；⑤ **系统返回键订阅 `:343` 的 `if (step === 2 \|\| step === 3 \|\| step === 4)` 必须加 `step === 5`**（effect 依赖数组 `:350` 含 `step`，已能重新订阅）；⑥ **`goBack()`（`:505` 起）必须加 `if (step === 5) { setStep(4); setNoticeAck(false); }`**（React 状态；回第 4 步重置勾选，§4）；⑦ `clearSecrets` 的 `step >= 4` 早退（`:164`）与顶部返回按钮 `step > 1`（`:766`）已覆盖第 5 步，无需改；⑧ 第 4 步标题 `onboarding.done.title` 改值「设置昵称」/ “Set your nickname”；⑨ 卡片列表用 `<ul class="notice-list" role="list">`；⑩ 根 `<div className="page">`（`:763`）在第 5 步加 `ob-notice`（`className={step === 5 ? "page ob-notice" : "page"}`，§6） | 不改 `finishOnboarding` 内部（仍是 `profileSet` → `onComplete`）；不改 `onComplete`/`writePermissionGuidePending` |
| `packages/ui/src/i18n.ts` | 新增 `onboarding.notice.*`（定稿键名见 §5：`title`、`lede`、`ack`、`hint`、`cta`、`scrollCue`（必做）、`items.key/receipt/expiry/duress` 各 `title`/`body`）与 `onboarding.notice.next`（「下一步」/ “Next”），en + zh-Hans；勾选 `aria-label` 由 `onboarding.notice.ack` 同一键生成；改值 `onboarding.done.title`（「设置昵称」/ “Set your nickname”）与 `onboarding.done.nameEmptyHint`（「输入名字后可继续。」/ “Enter a name to continue.”，`onboardingFinal.test.ts:545`/`:588` 断言同步） | 不改条款/隐私政策正文、不改 `TERMS_VERSION`；`onboarding.done.start` 保留；**建议同批把 `:2951`、`:3213-3214`（`duressEnableNote`）两处中文 UI 的「助记词」改为「恢复短语」**（普通 UI 文案、不涉条款版本；Vera P3-2） |
| `packages/ui/src/styles.css` | 新增根 `.page.ob-notice`（第 5 步作用域，§6）内对 `.content`/`.ob-top`/`.ob-bar`/`.ob-brand`/`.ob-title`/`.ob-lede`/`.ob-actions`/`.consent`/`.primary` 的覆盖值（§6 现有值→目标值对照表）+ 新增卡片/列表/图标块/渐隐/提示样式（`.notice-list`、`.notice-card`、`.notice-icon`、`.notice-hint`、`.scroll-cue`） | 只加语义 token，不新增颜色变量；**不得改动第 1–4 步外观**（改后重跑 onboardingFinal 全件）；保留滚动条（不 `display:none`） |
| `packages/ui/test/onboardingFinal.test.ts` | **字面量断言需同步**：`assert.match(onboarding, /if \(step === 2 \|\| step === 3 \|\| step === 4\) \{\s*goBack\(\);/)`（约 `:241`）与 `/if \(step === 2 \|\| step === 3 \|\| step === 4\) \{\s*goBack\(\);\s*return true;\s*\}/`（约 `:517`）在新增 `step === 5` 后需更新；`between(onboarding, "{step === 4 ? (", …)` 切源码块（`:31`、`:74`、`:255`、`:710`、`:715`）与 `between(onboarding, "function goBack() {", …)`（`:243`、`:297`、`:479`、`:531`）会受第 4 步渲染/按钮语义与 `goBack` 分支变更影响；并补：第 4 步按钮不再直接完成、第 5 步勾选前 `onComplete` 不调用、勾选后完成、回第 4 步后 `noticeAck` 重置（再进第 5 步须重新勾选）；`nameEmptyHint` 新文案断言（`:545`/`:588`）同步 | bob P2-4 点名的文件与断言 |
| `packages/ui/test/*`（其余 onboarding 测试） | 更新步骤计数为 5/5（`stepOf(step, 5)`、进度）、新增须知测试：4 卡文案与顺序、勾选前主按钮禁用、勾选后可完成、返回第 4 步昵称保留、中英文键齐全、系统返回在第 5 步回第 4 步（若测试可覆盖） | 沿用现有 `onboarding*.test.ts` 套件 |

### 7.2 明确不改（保持现有口径）

- `permissionSetup.ts` / `PermissionSetup.tsx` / `permissionGuideStore.ts` / `keel.permissionGuide.v1`：触发、阶段、互锁、30s deadline、`networkGuide` 全部不动。须知在 `onComplete` 之前，所以 `writePermissionGuidePending` 仍是原有唯一写入点。
- 契约、iOS/Android 壳、内核、服务器：零改动；无新增命令/事件/权限/存储键。
- 麦克风/相机/相册的按需弹窗、权限中心、通知 D31 状态：不动。
- 条款勾选与 `TermsGate`：不动（第 1 步的条款接受仍先于一切）。

### 7.3 边界与已知取舍

1. **已有账号/升级用户**：不进 onboarding，不会看到本页；符合「新用户使用前告知」的范围。擦号/删除账号后重新走引导会再次看到。
2. **断点边界（已定稿：接受并写入验收单，不做持久门禁）**：账号本机 vault 在第 3 步（密码）就已写入。若用户在**第 4 步昵称或第 5 步须知时强杀/锁屏/切后台被系统回收**，下次冷启动会直接到锁屏/聊天列表，**须知与（既有的）`permissionGuide.pending` 都会被跳过**。与既有「昵称步未完成」「权限引导 pending 未写入」同一边界，概率低；本期不做 `keel.preUseNotice.v1` 持久门禁（bob P3-5 同意）。
3. **零网络、零新存储（方案 A）**：须知页不发起任何请求、不写任何新存储；四点纯本地渲染。
4. **底部预期管理行**：定稿保留并改为平台中性措辞（§5 说明 6、§9 #3），不是单独的权限说明页/按钮，不改变 Q13 的 `notify` 直接系统弹窗；实现评审不再改去留。
5. **回看入口（后续可选）**：正式上线后可考虑在「设置 → 关于 Keel / 帮助」放同一份四条文字（纯阅读，不再确认）；本期不做，避免扩大范围。
6. **与现有辅助触点的一致性**：④ 与自毁密码确认弹窗（`duressConfirmOn`/`duressEnableNote`）口径一致；③ 与第 1 步 `dataNote`、隐私政策的 7 天条款一致；① 与隐私政策「需自行保管…一旦丢失无法恢复」一致。文案评审以 `i18n.ts` 现有条款为准核对，避免引入与法律文本冲突的措辞。**已知缺口（写入验收单）**：中文「恢复短语 / 助记词」双词并存——条款/隐私政策 5 处另批清理，两处中文 UI（`:2951`、`:3213-3214`）建议实现批顺手统一为「恢复短语」（§5 说明 2）。

---

## 8. 其它社交 / 相关 App 做法参考

| 产品 | 做法 | 对 Keel 的借鉴 |
| --- | --- | --- |
| 钱包类（MetaMask / Phantom / Trust Wallet） | 创建时强告知「助记词=资产，丢失无人能找回」，要求抄写 + 确认测验，确认框必须手动勾选 | ①「丢失无法找回」要在使用前明说；Keel 已有「确认 3 词」，须知页把它上升为账号级告知 |
| Signal / WhatsApp / Telegram | 不设逐项确认；WhatsApp 在聊天里放一条加密通知；Telegram 在「秘密聊天」入口讲加密 | 说明常规聊天 App 不逐项告知的原因是「服务器可同步历史」，而 Keel 的限制更后果性，需要显式确认 |
| SimpleX Chat / Session 等隐私通讯 | 初次进入用几张介绍页讲「我们没有你的数据/身份」；通常是可滑过的卖点页，不强制确认 | 证明「卡片式讲清特性」的形式成立；但它们的条目偏卖点，Keel 的 4 项是限制/后果，必须加确认动作（所以本设计不接受「可跳过」） |
| 微信 / QQ / iMessage | 仅在注册条款里同意，不单独说明消息保留策略 | 不满足用户「简明易懂 + 明确确认」的要求，不能照搬 |
| Snapchat 等「阅后即焚」 | 首次使用该功能时在功能语境里说明 | 支持 §2 的「辅助触点」：④ 在自毁密码设置处、③ 在通知相关处继续保留语境提示 |

> `ui-ux-pro-max` 检索说明：`--domain ux` 命中了 **Onboarding/User Freedom**（教程应可跳过、可返回；本例是必须的知情确认，因此只在「可返回上一步、四项同页、不做多屏强教学」上采纳，不采纳「跳过」）。「permission priming」「consent checkbox」类关键词在库内 **0 命中**，相应建议来自通用平台规范与设计经验，不是库内条目；`--stack react` 命中 **Manage focus properly**（对话框焦点管理，本页非模态弹窗，不新增焦点陷阱，沿用 onboarding 页面语义）。

---

## 9. 定稿结论（设计线 Steven 定稿，修订 3；6 点口径 + 首屏硬性项）

| # | 议题 | 定稿结论（修订 3） | 依据 |
| --- | --- | --- | --- |
| 1 | 加密术语 | **用「端到端加密」/ “end-to-end encryption”**。核对：条款 zh `i18n.ts:2344`、隐私政策 zh `:2377`/`:2414`/`:2428` 与 en `:1189`/`:1222`/`:1259`/`:1273`、`brand.md:105`、`requirements.md:91` 全部用该词；全仓产品文案无「点对点」（仅 `docs/product/discussion.md:7` 内部讨论出现）。Keel 密文经自有中继转发、非设备直连，「点对点（P2P）」字面易误解为直连。**用户口述「点对点加密」与条款不一致时以条款「端到端加密」为准**；「点对点」只作内部口径，不进任何用户可见文案。 | 条款/隐私政策/brand 核对；bob §三 #1 |
| 2 | 须知位置 | **第 5 步（昵称之后）**：onboarding 最后一页、`onComplete` 之前（先须知、后权限）。实现须同步：第 4 步主按钮改「下一步」、`stepOf(step, 5)` 与 `step / 5`、系统返回订阅 `Onboarding.tsx:343` 加 `step === 5`、`goBack()`（`:505-545`）加 step 5 分支、`onboardingFinal.test.ts:241/517/31/74/255` 等断言（§7.1）。 | bob §三 #2、P2-4 |
| 3 | 底部权限预期行 | **保留**，平台中性措辞定稿：zh「接下来，Keel 会联网并请求通知权限，用于收发消息和提醒。」/ en “Next, Keel will connect to the network to send messages and ask for notification permission to alert you.”。不分平台两套 key；不写「系统会询问网络权限」（Android 无运行时网络弹窗，iOS「无线数据」弹窗仅蜂窝数据首次真实请求时出现）。理由：给系统弹窗一点预期、减少突兀；只陈述将发生的事实（联网 + 请求通知权限）。 | bob §三 #3、P2-1 |
| 4 | 强杀边界 | **接受（选项 ①）**：账号 vault 在第 3 步密码时落盘；第 4 步昵称或第 5 步须知期间强杀/锁屏被回收，下次冷启动跳过须知与既有 `permissionGuide.pending`。**不做持久门禁**（不新增 `keel.preUseNotice.v1`），写入验收单「已知边界」（§10 #9），不视为缺陷。 | 主 PM 决定；bob §三 #4、P3-5 |
| 5 | 未勾选反馈 | **主按钮禁用**（`disabled` + `.disabled` 样式，与第 4 步昵称按钮一致），不弹提示、不做 nudge；勾选行整行热区 ≥ 44px；未勾选方框边界 `--border-control` 与第 1 步条款勾选一致（深色约 2.1:1 为既有体系值、浅色 3.68:1，见 §10 #7）；不默认预勾选；勾选状态不落盘，同轮回第 4 步重置 `noticeAck=false`、再进第 5 步须重新勾选（§4）。 | bob §三 #5、P3-6 |
| 6 | 精确文案与术语 | **已定稿（§5，修订 3）**：四卡标题+正文、页面标题、lede、勾选、主按钮、权限预期行、滚动提示、无障碍读屏文本的中英文最终稿；术语统一为「端到端加密 / 恢复短语 / 自毁密码」（en: end-to-end encryption / recovery phrase / self-destruct password）。**「恢复短语 vs 助记词」**：产品 UI 与新增文案统一用「恢复短语 / recovery phrase」；英文侧已全统一（`i18n.ts:1189`/`1224`/`2093`/`1822`），中文侧现有条款/隐私政策 5 处（`:2344`/`:2352`/`:2356`/`:2379`/`:2389`）仍写「助记词」，另开 i18n 清理批次（改条款需同步 `TERMS_VERSION` 评审）；两处中文 UI（`:2951` 删除账号后果、`:3213-3214` `duressEnableNote`）不涉条款版本，**建议实现批顺手统一为「恢复短语」**，至少写入验收单已知缺口；本页不混用。**「自毁密码 vs 自毁模式」**：产品词只有「自毁密码」（`i18n.ts:3208-3233`），「自毁模式」不进任何文案；④ 写清可选开启、解锁界面输入触发、范围（本机全部 Keel 数据含本机账号）、不可撤销、需恢复短语重新导入。 | 本稿 §5；bob §三 #6、P2-2、P2-3、P3-2、P3-3 |
| 7 | 首屏可见性（硬性项） | 390×844 中文默认字号 4 卡首屏全部入屏；375/320/430 中文同样 4/4；英文 390 卡 1–3 完整 + 可见细滚动条 + 底部渐隐 + 「向下滚动」提示（溢出 166px，修订 3 复测；**文字提示 pill 为必做 i18n 键 `onboarding.notice.scrollCue`**，见 §6）；320 英文与宿主 textZoom / 浏览器缩放模拟可滚且始终有提示（§11；成品不随系统字号缩放，见 #8）。 | bob P1-1 |
| 8 | 字号缩放（代码评审 P2-1，主 PM 裁定） | **本批不引入全局字体缩放**：成品为 CSS px 字号 + `text-size-adjust: 100%`（`styles.css:328-329`），系统字号缩放不作用于 App 内 CSS px（iOS Dynamic Type 不缩放 CSS px；Android 取决于宿主 `textZoom`，未设）；全 App 一致，记为**已知限制 + 技术债**。原「200% 字号」从硬性验收降级；如需验证文本放大下的可滚动可达，以宿主 textZoom / 浏览器缩放模拟（原型 `--fs` 200% 即此模拟）。 | bob 代码评审 P2-1；主 PM 裁定 |

---

## 10. 验收要点（设计侧，供后续验收单）

1. **【硬性】首屏 4 卡可见**：全新安装 → 创建/导入账号 → 第 5 步出现「开始前，请了解这 4 件事」，**390×844 中文默认字号下 4 张卡片全部位于首屏可见区（无需滚动即可读完 ①②③④），无截断、无孤立字**；375/320/430 中文同样 4/4 首屏可见（或至少滚动提示清晰可见且 4 卡可滚达）；验收按实现后的真机/WebView 复测 390/375/320/430，第 5 步压紧覆盖值须在作用域内生效（§6 对照表）。
2. **【硬性】滚动提示**：任何超出首屏的情况（英文 390/320、宿主 textZoom / 浏览器缩放等文本放大、未来更长文案）必须保留可见滚动条或等价的明确滚动暗示（底部渐隐 + 「向下滚动」提示），不得完全隐藏滚动条后仍让底部勾选/主按钮可用；滚到底提示消失。文字提示 pill（`onboarding.notice.scrollCue`）为必做 i18n 键，不可省略（iOS WKWebView 不保证渲染自定义滚动条，§6）。
3. 英文 390×844：卡 1–3 完整、卡 4 顶部可见（修订 3 定稿文案加长后溢出 166px，标题仅部分可见）且有可见细滚动条 + 底部渐隐 + 「向下滚动查看全部 4 条 ↓」提示（细滚动条以平台支持为准；iOS 以底部渐隐 + 文字提示为准），滚到底可读全 ④；320 宽英文可滚达 ③④。
4. 未勾选时主按钮不可用；勾选后「我已了解，开始使用」可点；返回第 4 步昵称不丢；返回第 4 步后 `noticeAck` 重置、再次进入第 5 步须重新勾选；返回可与系统返回键（Android）正常回第 4 步，不退出/不切后台。
5. 确认后进入空聊天列表，**随后**才出现 `probe1` 进度与系统通知授权弹窗（iOS 蜂窝首次还会出现系统无线数据弹窗）；系统弹窗出现时须知页已不在屏上。
6. 须知页全程零网络请求、无新增存储写入；已有账号/升级用户不出现本页。
7. 深/浅主题对比度：卡片正文 ≥ 4.5:1、主按钮/禁用态沿用既有实测值；勾选框边界：浅色 ≥ 3:1（`#7A8791` on `#FFFFFF` 3.68:1）；深色沿用既有 `.consent .box` `--border-control`（叠 `--surface` 约 2.1:1，低于 WCAG 1.4.11 的 3:1，属既有 `.consent .box` 体系已接受例外、与第 1 步条款勾选一致）；读屏：4 卡作为列表读出（`role="list"`）、勾选有可读名称与按压状态（EN 切换后 `aria-label` 与页面语言同步）、图标不播报。
8. 第 1 步条款勾选与 TermsGate、第 3 步密码、第 4 步昵称、`onComplete` 之后权限检查状态机（`probe1`/`notify`/`networkGuide`）行为与现状一致。
9. **已知边界（写入验收单）**：账号在第 3 步密码时落盘；在第 4 步昵称或第 5 步须知期间强杀/锁屏被回收，下次冷启动会跳过须知与既有 `permissionGuide.pending`；与既有昵称步、权限引导同一边界，不视为缺陷。
10. 文案核对（修订 3 定稿，§5）：①「端到端加密」「相当于你的私钥」「丢失无法找回」；②「对方设备确认收到后，服务器会立即删除消息内容，不保存已收到的消息」；③ 标题与正文统一用「删除」、正文写「接收方再也收不到」；④ 标题「自毁密码清空本机 Keel 数据」、正文写明设置后解锁界面输入触发 / 本机全部 Keel 数据 / 不可撤销 / 需恢复短语重新导入；底部权限行平台中性措辞；勾选「我已阅读并了解以上 4 点」/ “I have read and understand these four points”；主按钮「我已了解，开始使用」/ “I understand — get started”；第 4 步联动文案：标题「设置昵称」/ “Set your nickname”、主按钮「下一步」/ “Next”、空昵称提示「输入名字后可继续。」/ “Enter a name to continue.”；术语按 §9 #1/#6——手机屏文案（及成品 App 文案）不出现「点对点」「助记词」「自毁模式」（文档/原型说明栏可作口径解释出现）。
11. **已知限制（技术债，非本批缺陷）**：系统字号缩放不作用于 App 内 CSS px（全 App 一致，`styles.css:328-329`）；本页「200% 字号」**不再作为硬性验收项**——如验文本放大下的可滚动可达，以宿主 textZoom / 浏览器缩放模拟（§9 #8）。另：320 宽 Android（Noto Sans SC 等字体）行高若有差异触发滚动提示，按 #1 括号口径属允许兜底，真机验收在 320–360 宽 Android 上确认提示出现且 ④ 可滚达（bob 代码评审 P3-5）。

---

## 11. 浏览器实测记录（2027-01-02；修订 2 版式 + 修订 3 定稿文案复测）

- **环境**：Google Chrome 159.0.8154.113（headless new，`--headless=new`），macOS；本地 `file://` 打开；2× 设备像素比截图。
- **原型屏内视口**：390×844（外框 416×870，仅装饰）。原型工具栏可切换 主题（深/浅）、语言（中文/EN）、宽度（320/375/390/430）、字号（100%/200%），与实现相同的 CSS token 与 JS。
- **测量方法**：对交付 HTML 的副本注入只读测量脚本（不改交付文件），依次点击工具栏切换状态；读取 `#screen` 尺寸、`.ob-scroll` 的 `clientHeight/scrollHeight`、每张卡相对滚动视口的 top/bottom、滚动提示 class 与计算 opacity、`aria-label`、`document.documentElement.lang`、勾选前后 `cta.disabled`。截图用「隐藏文档头/工具栏/侧栏、保留同款手机屏」的 harness 副本（只做取景，CSS/JS 与交付文件一致），PNG 位于 `/tmp/keel-preuse-alice-20270102/`。
- **结果表**（默认字号除注明外）：

| 配置 | 屏内视口 | 滚动区 client/content | 4 卡首屏可见性（卡 top–bottom，视口高） | 滚动提示 | 备注 |
| --- | --- | --- | --- | --- | --- |
| 中文 · 深 · 390 | 390×844 | 698 / 698（溢出 0） | **4/4 完整**：#1 176–279、#2 287–390、#3 398–501、#4 509–612（≤698） | 不显示（无需滚动） | 卡 4 底距滚动区底余 86px；权限提示行 1 行 |
| 中文 · 深 · 375 | 375×844 | 680 / 680（溢出 0） | **4/4 完整**（#4 509–612） | 不显示 | 权限提示行 2 行 |
| 中文 · 深 · 320 | 320×844 | 680 / 680（溢出 0） | **4/4 完整**（#4 548–670） | 不显示 | 权限提示行 2 行 |
| 中文 · 深 · 430 | 430×844 | 698 / 698（溢出 0） | **4/4 完整**（#4 470–572） | 不显示 | — |
| 中文 · 浅 · 320 | 320×844 | 680 / 680（溢出 0） | **4/4 完整** | 不显示 | 浅色主题核对通过 |
| 英文 · 深 · 390 | 390×844 | 680 / 846（溢出 166） | #1–#3 完整（#3 底 650）；#4 658–840（仅顶部 22px 可见，标题被截） | **显示**（渐隐 + 提示 pill，opacity 1） | 滚到底 `scrollTop=165` 后提示隐藏（class 移除、opacity 0）；权限提示行 2 行 |
| 英文 · 浅 · 390 | 390×844 | 680 / 846（溢出 166） | 同英文深色 | **显示** | 浅色主题核对通过 |
| 英文 · 深 · 375 | 375×844 | 660 / 846（溢出 186） | #1–#3 完整（#3 底 650）；#4 658–840（顶部 2px） | **显示** | 权限提示行 2 行 |
| 英文 · 深 · 320 | 320×844 | 643 / 1024（溢出 381） | #1–#2 完整（#2 底 599）；#3 部分（607–643，36px）；#4 在下方 | **显示** | 可滚达 ③④；权限提示行 3 行 |
| 英文 · 深 · 430 | 430×844 | 680 / 767（溢出 87） | #1–#3 完整；#4 599–761（可见 81px：标题 + 正文开头） | **显示** | 权限提示行 2 行 |
| 中文 · 深 · 390 · 200%（原型 `--fs` 模拟） | 390×844 | 558 / 1655（溢出 1097） | 首屏仅卡 1 上部（#1 386–646） | **显示** | 滚到底：卡 4 完整（213–552，339px 高）、提示隐藏；底部勾选与主按钮全程固定可见 |

- **修订 3 定稿文案复测（Steven，2027-01-02，同一原型、同一测量脚本）**：替换 §5 最终文案后复测——
  - 中文 390/375/320/430 与 200% 各项与上表修订 2 完全一致（④ 标题「自毁密码清空本机 Keel 数据」在 320 宽仍为 1 行，卡 4 底 670 ≤ 680；390 卡 4 底 592 ≤ 698；随后 ③ 改「接收方」使 390 卡 3 增为 3 行、卡 4 底 612 ≤ 698，见下条）。
  - 英文因 ①/②/④ 正文与标题按定稿加长：390 溢出 107 → 166px（#4 由「标题完整可见」变为仅顶部 22px 可见）；375 溢出 186px、320 溢出 381px、430 溢出 87px；四档宽度均出现细滚动条 + 底部渐隐 + 「向下滚动查看全部 4 条 ↓」提示，滚到底提示隐藏（实测 en 390 `scrollTop=165` 后 cue opacity 0、class 移除）；英文权限提示行 390/375/430 为 2 行、320 为 3 行。
  - 交互复测：勾选前 `cta.disabled = true`、`aria-pressed="false"`；点勾选后 `aria-pressed="true"`、方框 ✓、`cta.disabled = false`；再点恢复禁用；切 EN `aria-label` = `I have read and understand these four points`、`<html lang>` = `en`，切回中文恢复；页面无横向滚动。
  - 截图沿用修订 2 目录 `/tmp/keel-preuse-alice-20270102/`（修订 3 仅改文案，未重拍）；实现验收以 §10 为准。
- **Vera 回填复测（修订 3 r2）**：中文 ③「对方」→「接收方」后重新实测：390 卡 3 由 2 行增为 3 行（398–501）、卡 4 509–612（底距滚动区底余 86px），仍 4/4 首屏、无提示，上表 390 行已按此更新；375（卡 4 509–612）、320（卡 3 437–540、卡 4 548–670）、430（卡 4 470–572）与 200%（558 / 1655）数字不变，均 4/4 或提示正常；英文文案未改（390 仍 680 / 846，溢出 166）；原型新增 `role="list"` 不影响版式与滚动提示。

- **交互结果**：
  - 初始：`cta.disabled = true`，勾选 `aria-pressed="false"`，无勾号。
  - 点击勾选行：`aria-pressed="true"`，方框显示 ✓，`cta.disabled = false`；再点恢复禁用（原型可逆，供预览）。
  - 切到 EN：`#ack` 的 `aria-label` 变为 `I have read and understand these four points`，`<html lang>` 变为 `en`；切回中文恢复「我已阅读并了解以上 4 点」/ `zh-CN`。
  - 滚动提示：初始在英文/200% 时 `can-scroll-down` 生效（cue/fade opacity 1）；滚动到底（dispatch scroll）后 class 移除、opacity 0。
  - 宽度切换：`.phone` 的 `--screen-w` 切换后 `#screen` 实测宽度分别为 320 / 375 / 390 / 430，高度恒为 844。
- **截图（PNG，2×，`/tmp/keel-preuse-alice-20270102/`）**：
  - `shot-zh-dark-390.png`（中文深色 390，全 4 卡首屏）
  - `shot-en-dark-390.png`（英文深色 390，可见滚动提示）
  - `shot-zh-dark-375.png`、`shot-zh-dark-320.png`、`shot-zh-dark-430.png`
  - `shot-zh-light-390.png`、`shot-en-light-390.png`
  - `shot-zh-dark-390-fs200.png`（200% 首屏，有提示）、`shot-zh-dark-390-fs200-end.png`（滚到底，卡 4 全见）
  - `shot-en-dark-320.png`
- **未覆盖 / 局限**：未在真实 iOS WKWebView / Android WebView 上验证（本阶段仅设计原型）；200% 用原型 `--fs` 乘数模拟文本放大下的可滚动可达，**成品不随系统字号缩放**（全 App 为 px 字号 + `text-size-adjust: 100%`，见 §6 动态字号、§9 #8）；`text-wrap: pretty/balance` 在旧 WebView 上会自然回退为普通换行；截图与测量均为 headless Chrome 结果，实际实现按 §10 验收。
