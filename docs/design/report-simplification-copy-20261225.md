# 举报简化 · 文案表（草案 v1.2 · 2026-12-25）

> **2026-12-26 更新（条款版本口径）**：开发阶段暂维持 `TERMS_VERSION=1`（TS/Rust 两侧），本批举报简化条款/隐私/社区准则文案与生效日期 2026-12-25 已更新；开发阶段无真实用户，维持 1 以避免既有 0.3.68 测试设备被条款门禁拦截；发布前再统一升版到 2 并按本文 §8 通用门禁逻辑要求重新接受。下文 §8 中「1→2 / `TERMS_VERSION=2` / 升级后重新接受 v2」为发布前升版落盘时的历史规格，当前常量与文档以 2026-12-26 口径为准。
>
> 状态：阶段 0 送审稿 v1.2（尚未落盘主树）。已按总架构师复核补充 `TERMS_VERSION 1→2`（§8）与两处文案小修，并按 Vera 首轮复核修订：`blockFailedNote` 去未兑现的本页重试承诺、社区准则补「不含消息内容」；待 Vera 复核。依据 [举报改造设计结论](/tmp/keel-report-rework-design-20261225.md) 与主 PM 2026-12-25 确认口径。
>
> 适用写者：应用内 `i18n.ts` 文案由阶段 3 共享 UI 实现子会话统一落盘；公开站点 `site-keel/` 三页已由总架构师确认、主 PM 授权归入阶段 4 Steven 单写（静态 HTML 文案，不含部署；写前查 `git status`，最终汇报列出三文件）；设计文档/高保真由 Steven 阶段 4 落盘。

## 1. 应用内 `report` 块（`packages/ui/src/i18n.ts`，en / zh-Hans 同步）

| 键 | 当前 en | 新 en | 当前 zh-Hans | 新 zh-Hans | 处理 |
|---|---|---|---|---|---|
| `report.lede` | Keel can’t read your messages. A report targets this address; attaching a message only gives the team evidence. | Keel can’t read your messages. A report targets this address; the category is recorded with it. | Keel 读不到你的消息。举报作用于这个地址；附上消息只是为处理团队提供证据。 | Keel 读不到你的消息。举报只针对这个地址，分类信息仅作记录。 | 改；去证据/明文口径 |
| `report.evidenceLabel` | Attach this message as evidence | —（删除） | 附上这条消息作为证据 | —（删除） | 删键（同步删除 `Strings` 类型声明） |
| `report.thisMessage` | this message | —（删除） | 这条消息 | —（删除） | 删键（同步删除 `Strings` 类型声明） |
| `report.receiptNote` | Reports go straight to the relay’s automated filters and are acted on without individual review. We don’t promise a personal outcome. | Reports go to the relay’s automated checks and are handled without individual review. We don’t promise a personal outcome. | 举报直接进入中继的自动过滤并按规则处置，不设人工逐条查看；我们不承诺个别的处理结果。 | 举报直接进入中继的自动检查并按规则处置，不设人工逐条查看；我们不承诺个别的处理结果。 | 改；由「过滤」改为「自动检查」，与仅记录分类、按阈值处置一致 |
| `report.errorInvalid` | That report couldn’t be sent as requested. | That report couldn’t be sent. | 该举报无法按所选方式提交。 | 该举报无法提交。 | 改；不再有「可选附带明文」这种提交方式 |
| `report.errorNetwork` | Network error. The report wasn’t sent. | 不变 | 网络错误，举报未发出。 | 不变 | 保持 |
| `report.errorRateLimited` | Too many reports. Wait before trying again. | 不变 | 举报次数过于频繁，请稍后再试。 | 不变 | 保持 |
| `report.rateLimitWait` | You can try again in `${clock}`. | 不变 | 请在 `${clock}` 后重试。 | 不变 | 保持 |
| `report.errorGeneric` | The report didn’t go through. | 不变 | 举报提交失败。 | 不变 | 保持 |
| `report.retryHint` | Choose a category to try again. | 不变 | 重新选择分类即可重试。 | 不变 | 保持 |
| `report.submitting` | Sending report… | 不变 | 正在提交举报… | 不变 | 保持 |
| `report.categoryHint` | Choosing a category submits immediately. | 不变 | 选择分类后立即提交。 | 不变 | 保持 |
| `report.alsoBlock` | Also block this person | 不变 | 同时拉黑此人 | 不变 | 保持 |
| `report.blockFailedNote` | The report was submitted, but blocking failed. You can try blocking again from this screen. | The report was submitted, but blocking failed. | 举报已提交，但拉黑失败，可在此页重新拉黑。 | 举报已提交，但拉黑失败。 | 改；回执页无重试拉黑控件（当前只有 Done），移除无法兑现的「本页重新拉黑」承诺；仅陈述失败，不指向会话菜单 |
| `report.title` / `close` / `cancel` | Report / Close / Cancel | 不变 | 举报 / 关闭 / 取消 | 不变 | 保持 |
| `report.categories.*` | Spam / Harassment / Child sexual abuse material / Something else | 不变 | 垃圾信息 / 骚扰 / 儿童性虐待内容 / 其他问题 | 不变 | 保持（4 分类同等，含 csam，不新增处置说明） |
| `report.receiptTitle` / `receiptIdLabel` / `receiptTimeLabel` / `receiptDone` | Report received / Report ID / Received at / Done | 不变 | 举报已收到 / 举报编号 / 受理时间 / 完成 | 不变 | 保持 |
| `report.targetLine` | Target: `${label}` | 不变 | 举报对象：`${label}` | 不变 | 保持（label 只用地 `reportPeerTargetLabel`：`昵称 · 短地址` 或短地址） |
| `report.messageMenuTitle` | Message | 不变 | 消息 | 不变 | 保持（消息菜单标题仍用；菜单项仅 Copy） |
| `report.headerMenuTitle` | Conversation | 不变 | 会话 | 不变 | 保持 |
| `report.copy` / `copyFailed` / `messageCopied` | Copy / Couldn’t copy this message. / Message copied. | 不变 | 复制 / 复制这条消息失败。 / 消息已复制。 | 不变 | 保持 |
| `report.report` | Report | 不变 | 举报 | 不变 | 保持 **不可删**：`RequestsScreen.tsx` 请求卡 Report 按钮仍复用 |
| `chat.reportConversation` | Report conversation | 不变 | 举报会话 | 不变 | 保持 |

约束：
- 不新增 `report.muted` / `report.banned` / `report.blocked` 等处置原因文案；禁言/封禁对外统一走既有通用发送失败文案（`chat.sendFailed`、`chat.mediaSendFailed`、`newChat.failed`），不暴露原因、不做预禁用。
- `blocked.blockedToast`、`chat.blockedSend`、`newChat.blocked` 等拉黑专属文案完全不动；拉黑（`BLOCKED`）与举报处置（429 `rate_limited`）是两条独立路径。
- `report.lede` 不再出现「证据 / 明文 / 消息 / 长按消息」；文案中不出现阈值 3 / 5、24 小时、永久封禁等处置细节。

## 2. 社区准则与举报（4 处应用内 + 1 处站点高保真）

适用键（en 与 zh-Hans 各自 2 处，统一替换为同一段）：
- `onboarding.docs.community.blocks[0]`（en 1175 / zh 2233）
- `settings.docs.communityReporting.blocks[0]`（en 1798 / zh 2830）
- 设计高保真 `docs/design/block-unblock-hifi-20261224.html` G1「社区准则与举报」示例段（2026-12-24 稿内引用的 4 处 i18n 行号需同步）

**新 en：**

> No spam, harassment, CSAM or illegal content. End-to-end encryption limits server-side review; address-level reports and blocking are the primary tools. To report, open a chat and choose Report in the conversation menu, or use Report on a message request, then choose a category. Reports act on the sender's address and record only the category, not message content. Keel may automatically mute or permanently ban a reported address at the relay. Blocking hides the conversation from your list and stops notifications. While blocked, messages in either direction can’t be delivered. Unblocking takes effect immediately: accepted conversations resume, and people who weren’t accepted can send a new request right away.

**新 zh-Hans：**

> 禁止垃圾信息、骚扰、CSAM 或非法内容。端到端加密限制了服务端审核；地址级举报与拉黑是主要工具。举报时打开会话，在会话菜单中选择「举报」；消息请求卡片也提供「举报」。选择分类即提交。举报作用于发送方地址，仅记录分类信息（不含消息内容）。Keel 可能根据举报在中继侧自动禁言或永久封禁被举报地址。拉黑后会从你的会话列表中隐藏并停止通知；拉黑期间双方的消息都无法送达。解除拉黑后立即生效：已接受的会话直接恢复通信；未被接受的对方可以立即重新发送请求。

说明：不再写「长按消息」「自愿附带的明文会被读取」「限流或封禁」等旧口径；不写 3/5/24h 具体阈值；保留拉黑 v4 即时口径不动。

## 3. 隐私政策（应用内 `onboarding.docs.privacy` 与公开站点 `site-keel/privacy/index.html` 同步）

### 3.1 收集项：Reports

**新 en：**

> Reports: the reported address, the category you choose, the report time, and your own address stored only as a keyed one-way hash. We do not collect message content, message IDs, or plaintext with a report. Reports are assessed against automated thresholds that may temporarily mute or permanently ban the reported address, and we do not promise a reply to individual reports.

**新 zh-Hans：**

> 举报：被举报地址、你选择的举报分类、举报时间，以及只以带密钥的单向哈希形式存储的举报人地址。举报不会收集消息内容、消息 ID 或明文。举报按自动阈值评估，可能对被举报地址临时禁言或永久封禁，我们不承诺逐条回复。

对应位置：应用内 en 1139 / zh 2197；站点 `site-keel/privacy/index.html:69`。

### 3.2 保留期：Report records

**新 en：**

> Report records (reported address, category, report time, and the reporter's address stored only as a keyed one-way hash) are kept to apply these thresholds and keep permanent bans in effect. Records for a temporarily muted address are cleared after the mute expires unless the address is permanently banned. Records for an address that has not reached a threshold are not deleted on a fixed schedule. A permanent ban record is kept indefinitely. Reports are not removed when you delete your account.

**新 zh-Hans：**

> 举报记录（被举报地址、分类、举报时间，以及只以带密钥的单向哈希存储的举报人地址）用于执行上述阈值并维持永久封禁。被临时禁言地址的记录在禁言到期后清除，但已永久封禁的地址除外；未达到阈值的地址，其举报记录不按固定期限删除；永久封禁记录长期保留。举报记录不随账号删除而删除。

对应位置：应用内 en 1154 / zh 2212；站点 `site-keel/privacy/index.html:93`。

法务提示（不阻断 UX 评审）：`未达阈值地址 reports 暂不清理` 与 GDPR/CCPA 存储限制原则存在张力；上述文案如实披露，建议主 PM/法务在对外发布前确认保留策略与隐私政策。CSAM 不再单列「长期保留并单独处置」证据分支，零容忍表述与法定报告义务由法务复核。

## 4. 服务条款（应用内 `onboarding.docs.terms` 与 `site-keel/terms/index.html`）

### 4.1 禁止行为与处置

**新 en：**

> You are responsible for activity under your address. Do not use Keel unlawfully, interfere with its operation, attempt unauthorized access, or abuse other users or systems. Do not send or share child sexual abuse material. We may mute or permanently ban addresses for violations, including based on reports from other users.

**新 zh-Hans：**

> 你对自己地址下的活动负责。不得违法使用 Keel、干扰其运行、尝试未经授权的访问，或滥用其他用户与系统。不得发送或传播儿童性虐待材料。对违规行为，我们可禁言或永久封禁地址，包括依据其他用户的举报。

对应位置：应用内 en 1095 / zh 2153；站点 `site-keel/terms/index.html:67-68`。

说明：删除「we report and remove it / 我们会举报并移除相关内容」，因为 E2E 下服务端无法读取或移除消息内容，实际是地址级自动处置；零容忍表述保留，具体法定报告义务待法务。措辞仅写 `mute or permanently ban`（无 suspend 状态，已按架构师小修）。

### 4.2 消息请求 / 举报说明

**新 en：**

> A first message from an unknown sender waits in Requests until you accept or reject it. You can block addresses and report abuse from the app; reports are address-level and may lead to automatic restrictions on the reported address.

**新 zh-Hans：**

> 陌生人发来的第一条消息会进入请求，等待你接受或拒绝。你可以在应用内拉黑地址并举报滥用；举报按地址处理，可能触发对被举报地址的自动限制。

对应位置：应用内 en 1096 / zh 2154；站点 `site-keel/terms/index.html:71-72`。

## 5. 公开站点支持页 / 举报说明（`site-keel/support/index.html:58-61`）

同时修正该页仍残留的旧 24 小时拉黑冷却描述（拉黑 v4 已取消冷却）。

**新 en：**

> You can report an address from a chat's conversation menu or from a message request. Reports are address-level: choose a category (spam, harassment, child sexual abuse material, or other), and choosing a category submits the report immediately. We do not collect message content or attachments with a report; because messages are end-to-end encrypted, we cannot read them. The app shows a report reference and receipt time; we do not promise a specific outcome. Reports from different people are counted automatically against thresholds that may temporarily mute or permanently ban the reported address. Report emails do not receive individual replies; other messages sent to the support address are answered. You can also block the address. Blocking hides the conversation and stops messages in either direction; unblocking takes effect immediately.

**新 zh-Hans：**

> 你可以在会话菜单或消息请求卡片中举报地址。举报按地址处理：选择分类（垃圾信息、骚扰、儿童性虐待内容或其他）即提交。举报不会附带消息内容或附件；由于消息是端到端加密的，我们无法读取内容。应用会显示举报编号与受理时间；我们不承诺举报的具体处理结果。来自不同用户的举报会按阈值自动累计，可能对被举报地址临时禁言或永久封禁。举报邮件不承诺逐条回复；发送到支持邮箱的其他邮件会得到答复。你也可以拉黑该地址。拉黑后会隐藏会话，双方的消息都无法送达；解除拉黑后立即生效。

## 6. 不变与不改的文案

- 设置 → 帮助与法律：`Support` / `Report abuse`（mailto Abuse report）/ `Community guidelines & reporting` / `Terms of Service` / `Privacy Policy` 行标题不变；`Report abuse` 邮件入口保留，仍为外部举报渠道。
- 举报页标题、4 分类、`Also block this person`、`Choosing a category submits immediately.`、`Report received`、`Report ID`、`Received at`、`Done`、限流与错误重试文案除上表外保持；`blockFailedNote` 改为仅陈述失败，不承诺本页重试，不新增控件。
- 拉黑/解除、请求卡 Reject、Blocked chat、`BLOCKED` 专属提示、新聊 `newChat.blocked` 全部保持 v4 文案不动。
- 文字/图片/语音发送失败通用文案保持：`chat.sendFailed`「Couldn’t send. Try again. / 发送失败，请重试。」、`chat.mediaSendFailed`「Couldn’t send the photo. Try again. / 图片发送失败，请重试。」、`chat.voiceSendFailed`「Couldn’t send the voice message. Try again. / 语音发送失败，请重试。」、`newChat.failed`、outbox `Not delivered / 未送达`；禁言/封禁不新增专属文案。
- 社区准则中「No spam, harassment, CSAM or illegal content」等零容忍措辞保留；不暴露 3/5/24h 阈值。

## 7. 落地核对

- [ ] `i18n.ts` 删除 `evidenceLabel`、`thisMessage`（值 + `Strings` 类型），无残留消费者（`rg 'evidenceLabel|thisMessage' packages/ui/src` 为空）。
- [ ] `report.report` 保留且 `RequestsScreen.tsx` 可正常渲染。
- [ ] 应用内 4 处社区准则与 2 处隐私/条款文案中英一致；`rg 'evidence|证据|明文|plaintext|envelope|180 days|180 天|long-press a message|长按消息' packages/ui/src/i18n.ts` 不再命中举报/法律相关段落（昵称 envelope 与通用私密文案除外）。
- [ ] `site-keel` 三页中英段落同步；support 页无 24-hour cooldown 残留；生效日期与 §8 一致。
- [ ] `block-unblock-hifi` G1 示例段同步新社区准则文案（含 `not message content` /「不含消息内容」）。
- [ ] §8 条款版本 `TERMS_VERSION=2` 两侧同步、terms 门禁验收通过、生效日期四处中英一致。
- [ ] 测试同步：`settingsDocs.test.ts:68-69` meta 改 2026-12-25；隐私 legal fence `child sexual abuse material` 改为新隐私条款（如 `automated thresholds` / `do not collect message content`）；`chatQuietDockStage2.test.ts`、`chatQuietDock.test.ts` 删旧 evidence/quote/thisMessage 断言；双端 Rust 桥测试改新 `ReportSubmitRequest { peer, category }`。

## 8. 条款版本与生效日期（2026-12-25 架构师必须补充项）

### 8.1 `TERMS_VERSION` 1 → 2

依据 `docs/tech/requirements.md` 2.5.7「条款重大变更（数据用途、举报流程、账号删除、付费规则）必须提升版本并要求重新接受」：本批调整举报流程、隐私与条款文案，必须同步升条款版本。

- 契约写域（阶段 1，Nova 单写）：`packages/contracts/src/terms.ts` 与 `crates/keel-contracts/src/terms.rs` 的 `TERMS_VERSION` 均由 `1` 改为 `2`；`contract_dump` 输出 `termsVersion: 2`；`check-contracts.mjs` 现有两侧一致性校验自动通过，无需额外改逻辑；命令 66 / 事件 14 / 错误码 24 与 v15 不受影响。
- 测试同步：`packages/ui/test/termsAcceptance.test.ts:129` 的 `assert.equal(TERMS_VERSION, 1)` 由阶段 3 共享 UI 写者改为 `2`（写域 `packages/ui/test/*`）；新增/保留升级后未接受 v2 时门禁拦截并重新接受的用例（按现有 terms 测试补齐）；阶段 1 的 `cargo test -p keel-contracts` 与 `check-contracts` 验证两侧为 2。
- 升级行为（不新增 UI）：已有安装的 `acceptedVersion=1` 与包内 `currentVersion=2` 比较为旧版本，`termsGateVisible` 返回 true，既有 `TermsGate` 在解锁后拦截并只提供「接受」或「导出/删除」两个出口；未带接受记录的 grandfather 路径不变；接受后写入 `acceptedVersion=2`，正常进入应用。
- 文档：`docs/contract/account-report-v1-draft.md` 顶部版本行/条款节、`docs/product/requirements.md` 10.6、`docs/tech/requirements.md` 2.5.7 注明 `TERMS_VERSION=2` 与本批升级重新接受行为。

### 8.2 生效日期

应用内 `onboarding.docs.terms.meta` / `onboarding.docs.privacy.meta` 与公开站点 `site-keel/terms/index.html:46`、`site-keel/privacy/index.html:46` 当前均为 2026-12-16。本批条款/隐私有实质变更，统一更新为：

| 位置 | 新值 |
|---|---|
| 应用内 `onboarding.docs.terms.meta`（en / zh） | `Effective date: December 25, 2026` / `生效日期：2026 年 12 月 25 日` |
| 应用内 `onboarding.docs.privacy.meta`（en / zh） | `Effective date: December 25, 2026` / `生效日期：2026 年 12 月 25 日` |
| `site-keel/terms/index.html:46`、`site-keel/privacy/index.html:46` | 同值，en + zh 两行同步 |

说明：`Onboarding.tsx:1205-1206` 已渲染 `copy.docs[doc].meta`，只改字符串，不改文案结构/组件。若正式发布日不是 2026-12-25，发布前由主 PM/法务统一改此四处日期（与 `TERMS_VERSION=2` 一起发布）。
