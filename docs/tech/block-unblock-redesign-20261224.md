# 拉黑 / 解除拉黑重设计技术方案（2026-12-24）

> 状态：**设计草案 v4，待 david / bob delta 复核（Vera / Rhea v3 PASS，受影响行待确认）**。
> 修订：2026-12-24 在 v3 基础上修复 david B2-1/B2-2/重要 1–2、bob 重要 1–2/建议 1–3 与 Rhea 非阻塞建议 ①②③；逐条回填见 §11.5；前轮意见见 §11.1–§11.4。
> 依据：用户 2026-12-24 拍板的新「拉黑 / 解除拉黑」产品口径（见 §1）。
> 约束：本文只定义设计与契约，不包含实现；评审通过前不得修改契约、服务端、内核、双端壳或 UI 代码。
> 关联交付：Steven 高保真与文案清单见 `docs/design/block-unblock-ui-brief-20261224.md`。

## 1. 范围与产品口径（唯一依据）

拉黑生效期间（**任一方向**存在 active block）：

1. **取消 24 小时冷却**：删除全部 cooldown 字段、配置、SQL、文案与法律条款表述；解除拉黑无等待期。
2. **一律拒发**：文字、图片、语音、重试旧消息、新建会话请求，全部在服务端被拒绝。服务端不写 `messages` / `requests` / 回执，不投递，不推送新消息。
   - 被拉黑方（blocked）无论发哪种消息或重试旧消息，都明确看到：`你已经被拉黑，消息无法送达。`
   - 拉黑方（blocker）在过期页面或他端尝试发送时，同样按「无法送达」口径提示；文案依据本地已知的「我拉黑了对方」选用对应句（见 §6.4），服务端不返回方向。
3. **新建会话**：`directory_lookup`（步骤 1「继续」）不改，不加拉黑提示；步骤 2 点「发送请求」时走与普通发送统一的 `message_send` 服务端拉黑检查，返回专属错误后页面直接提示：`你已经被拉黑，无法发送建立会话的请求。`（不跳转、不打开会话、不显示通用失败）。
4. **解除后立即恢复**：
   - 拉黑前已 `accepted`：保留关系行与历史；解除后双方立即恢复双向发送，会话立即恢复显示，无需重新接受，不重置历史。
   - 拉黑前只有未接受的陌生人请求（pending）：block/reject 删除该 pending 请求及其消息，不恢复；解除后按首次请求流程重新发起，无冷却，双方均可立即发。
   - 拒绝某人（`request_reject`）与拉黑走同一路径。
5. **其他错误面不变**：未注册地址、非法输入、网络错误、会员限制、限流等维持原错误（`forbidden` / `invalid_request` / `membership_required` / `rate_limited` / 网络等），只有 active block 返回专属错误 `403 blocked` → 客户端 `BLOCKED`。
6. **废止的旧实现**（实现阶段必须替换并清理）：
   - `block` 删除双向关系（含 accepted）；`unblock` 删除关系并写 24h `cooldownUntil`；
   - 发送门禁 `evaluateSendGate` 的 cooldown 与非对称限制；
   - 通用 `403 forbidden` 混用拉黑与未知地址；
   - `BlockedAddress.cooldownUntil` / `BlockRemoveResponse.cooldownUntil`；
   - 本地以 `relations.relation='blocked'` 覆盖唯一关系字段（丢失 accepted / 纯入站 accepted 无法恢复）；
   - UI 对被拉黑发送/重试、新建会话被拉黑无专属文案；`rejected` 会话永久锁 composer；
   - 后台/定时任务中所有 24h 冷却读取。

不在本次范围：举报模型、目录接口、限流配额数值、媒体会员能力、推送协议、账号删除流程主体（仅验证清理覆盖）。

## 2. 核心模型：基础关系 × 拉黑叠加层

### 2.1 服务端（D1 为唯一权威）

权威状态拆成两层，互不覆盖：

| 层 | 存储 | 取值 | 说明 |
| --- | --- | --- | --- |
| 基础关系 | `requests` | `requested`（未接受，带 TTL）、`accepted` | accepted 在 block 期间**保留** |
| 拉黑叠加层 | `blocks(blocker, blocked, blocked_at, unblocked_at, cooldown_until)` | 每个有序对一行；`unblocked_at IS NULL` = 该方向 active | active block 为双向有效：`A→B` 或 `B→A` 任一 active，即整对 blocked |

`cooldown_until`：**废弃字段**。新代码不再读取，写入时恒置 `NULL`；历史值不影响任何逻辑（见 §4.2）。
`requests` 中 pending（`requested`）在任一方 block/reject 时删除；`accepted` 永不因 block/unblock 删除。
`blocks` 允许对未注册地址写入（保持现语义：block 不做存在性校验、200）；后续该地址不存在时发送仍在存在性检查处返回 `forbidden`，不会误报 `blocked`。

### 2.2 客户端（本地 SQLite 为缓存 + 本机操作叠加层）

| 表 | 变化 |
| --- | --- |
| `relations` | 只存**基础关系**：`requested` / `accepted` / `rejected`（`rejected` 仅作历史/上次请求未送达的本地状态，见 §6.5）。**禁止再写入 `relation='blocked'`** |
| `local_blocks(peer PRIMARY KEY, blocked_at NOT NULL, updated_at NOT NULL)` | 新增：**我拉黑对方的 active 集合**（本人权威、服务端 `/v1/block` 校准） |
| `block_cleanup_pending(peer PRIMARY KEY, marker_id NOT NULL)` | 新增：清理证据未确认时的延迟清理标记（非 active block）；`marker_id` 为本机生成的不可变不透明 token（非敏感、不联网、不日志），用于完整同步快照排除同步中新建/重建的 marker；**无 `since`/时钟比较**。解除后仍保留，仅 §5.2 权威清理证明满足后删除（Rhea I1；david B2-2；bob 重要 2） |
| `messages.failure_kind` | 复用现列，新增取值 `'blocked'`；本地 failed 行保留，供解除后重试 |

- 被拉黑方本地**不持久化**远程 `BLOCKED` 为 `local_blocks` 或 `relation='blocked'`：只把该次失败消息标 `failure_kind='blocked'`，关系仍是 `accepted`/`rejected`/`none`。因此对方解除拉黑后，下一次重试无需同步即可成功。
- 拉黑方本地 `local_blocks` 有记录即视为「我拉黑了对方」：隐藏会话、锁 composer、显示拉黑提示；清除记录后基础 `accepted` 关系立即恢复会话显示与历史（纯入站 accepted 同样成立）。
- `blocked_count` = `SELECT COUNT(*) FROM local_blocks`；`relation_of(peer)`（面向 UI/消息读的**有效关系**）计算为：存在 `local_blocks` → `Relation::Blocked`，否则返回基础关系。内部状态/发送门禁使用独立 `base_relation_of(peer)`（只读 `relations`）；调用点审计见 §6.2。
- **ownBlocked 的离线本地事实源（bob 重要 1）**：`block_list` 请求增加可选 `{ localOnly?: boolean }`（command 数不变）：`localOnly=true` 只读本地 SQLite `local_blocks` 返回 `BlockListResponse`，不访问网络；缺省/false 保持联网 `GET /v1/block` + 本地事务校准。ChatScreen 刷新本地拉黑状态与 NewChat 判定 ownBlocked 必须先/同时读 `block_list({localOnly:true})`；网络 `block_list()` 成功后再更新本地与 UI。**联网 `block_list()` 与 `localOnly` 都返回本地有效 `local_blocks` 集合（含保护锁项）**，保护项在完整同步确认前仍留在已拉黑列表，供用户重试解除（Rhea 建议 ③）。离线、锁后重开、跨设备尚未同步导致本地无该 peer 事实时，`ownBlocked=false` 回退通用被拉黑文案（不阻塞发送；服务端仍判 blocked）；`localOnly` 读取失败不得当作「未拉黑」清状态，仅回退通用文案。

### 2.3 配对状态表（基础关系 + 我的/对方 block 标记）

| 初始状态 | 事件 | 基础关系 | 我的 block | 对方 block | 结果 |
| --- | --- | --- | --- | --- | --- |
| 无 | 首次文本发送成功 | `requested` | 0 | 0 | pending 请求，等待接受 |
| pending | 接受 | `accepted` | 0 | 0 | 正常会话 |
| pending | 拒绝（=拉黑） | 删除 pending 消息与请求；无基础关系 | 1（拒绝方） | 0 | 请求方收到中性 `undelivered` 回执；双方发送均 blocked |
| pending | 直接 block | 同上 | 1（拉黑方） | 0 | 同上 |
| accepted | block | **`accepted` 保留** | 1 | 0 | 历史保留；拉黑方隐藏会话；被拉黑方仍可见历史，发送报 blocked |
| accepted | reject | `accepted` 不改 | — | — | `409 conflict`（拒绝仅用于 pending） |
| 任意 | 对方也 block | 不变 | 1 | 1 | 仍 blocked；各自可独立解除 |
| 我的 block=1 | unblock | 不变（accepted 保留；pending 已删） | 0 | 原值 | 若对方仍 block 则仍 blocked；否则立即恢复；无冷却 |
| accepted，双方 block=0 | 任意一方发送 | `accepted` | 0 | 0 | 立即成功，正常投递/推送 |
| 无/pending/rejected，双方 block=0 | 任意一方发送 | 新 pending | 0 | 0 | 按首次请求流程立即发起（配额/限流仍适用） |
| 任一 block=1 | 任意发送/重试/上传 | 不变 | 不变 | 不变 | `403 blocked`，不落库/不投递/不推送 |
| 已解除且 accepted 保留 | 对端或本人发 | `accepted` | 0 | 0 | 立即成功 |

### 2.4 幂等、重拉黑、竞态

- **重复 block（该方向 active）**：`200 {blockedAt: 原 blocked_at}`，不更新 `blocked_at`，不重发回执/重复清理（批内 0 副作用）。
- **解除后重新 block**：写入新的 `blocked_at = now`，`unblocked_at = NULL`；再次清理这段时间新产生的 pending 请求。
- **重复 unblock**：
  - active → 置 `unblocked_at = now`，返回 `{unblockedAt: now}`；
  - 已解除 → 返回原 `{unblockedAt: 原值}`，不改时间、不动任何关系；
  - 从未拉黑 → `200 {}`（省略 `unblockedAt`）。
- **block 永远不删 accepted**；batch 中断言/保护 accepted。
- **block vs send 线性化**：发送批中的 `messageInsertStatement` 保留 active block 的 `NOT EXISTS` 守卫；若门禁读后 block 先提交，插入 0 行，处理方必须复查 active block 并抛 `blocked()`。反向（send 先提交、block 后提交）：该消息按提交前已发送处理；若为 pending 请求，随后被 block 批清理并写中性 `undelivered` 回执。
- **block vs accept**：accept 批必须带 `NOT EXISTS active block` 守卫；block 先提交→pending 已删，accept 返回 `404 not_found`（不创建 accepted）；accept 先提交→block 看到 accepted 并保留之。
- **block vs reject**：两者同路径；并发时幂等返回同一 blockedAt；accepted 存在时 reject 仍 409。
- **block vs media upload**：上传写守卫增加 active block 条件；block 先提交则上传拒绝并返回 `blocked`（不落 `media_objects`/R2；若已写 R2 则删除对象）。极端竞态下上传成功但随后 message_send 被 block 拒绝：R2 孤儿由生命周期清理兜底（§9）。
- **删除任务**：`ACTOR_WRITE_GUARD` / `PEER_BLOCK_GUARD` 继续阻止对删除中账号写入；账号删除 worker 照旧删除双向 blocks/requests/messages，见 §4.4。

## 3. 关键时序

### 3.1 accepted 会话：拉黑 → 被拉黑方发送 → 解除 → 立即恢复

1. A、B 已 accepted（`requests` 一行 accepted）。
2. A `POST /v1/block/B`：batch [记录/更新 blocks active, 删除本对 pending 请求及消息（若有）, 写 `undelivered` 回执（若有 pending）]；accepted 行不动；向 A 的设备推 `relation{change:"blocked",blockedCount}`；不通知 B。
3. A 本机（或其他设备收到事件/同步 `/v1/block`）写入/确认 `local_blocks[B]`，`relation_of(B)=blocked` → 会话从列表隐藏、composer 锁定、显示拉黑提示；历史不删。
4. B 仍看到 accepted 会话与历史；B 发送任意消息：
   - 服务端按顺序校验，active block 检查命中 → `403 {"error":{"code":"blocked"}}`，不写 messages/requests/回执，无推送；
   - 内核本地插行后 `deliver` 失败，写 `status='failed', failure_kind='blocked'`（本地保留，服务端无行）；
   - UI 显示 `你已经被拉黑，消息无法送达。`；B 可重试，重复命中 blocked。
5. A 解除：
   - 拉黑方直接发消息不受影响（若仍 active 则 blocked）；A 调 `block_remove` → batch [置 `unblocked_at=now`, `cooldown_until=NULL`]；不删/不改 `requests`；向 A 设备推 `relation{change:"unblocked",blockedCount}`；不通知 B；返回 `{unblockedAt}`。
   - A 本机删 `local_blocks[B]`；其他设备收到事件或 `/v1/block` 同步后清除 → 基础 accepted 立即可见、composer 解锁、历史仍在。
6. B 重试刚才的 failed 行（`message_retry` 或同 clientId 重发）：服务端无 active block、关系 accepted → 成功；本地行变 sent；不要求重新接受、不出现 24h 等待。

### 3.2 未接受陌生人：block/reject → 重试 blocked → 解除 → 重新发起

1. 陌生人 S 首次文本请求 → `requests` pending + `messages` 行。
2. R 在 Requests 页点「拒绝并拉黑」或「拉黑」：同一路径——写中性 `undelivered` 回执（覆盖 pending 消息）、upsert/carry blocks active、删 pending 消息与 `requested` 行；R 本地写 `local_blocks[S]` 并清掉非 accepted 的关系；不通知 S「被拉黑」，只推通用 `undelivered` 回执（S 侧状态可刷新且可重试）。
3. S 本地收据：消息终态 + 基础关系 `rejected`（中性「消息未送达」）。**`rejected` 不再永久锁 composer**（§6.5）；S 可点重试/发送。
4. S 在仍被拉黑时重试 → 服务端 `403 blocked`；S 见 `你已经被拉黑，消息无法送达。`（若此时是 NewChat，则见 `你已经被拉黑，无法发送建立会话的请求。`）。
5. R 解除：只置 `unblocked_at`，无冷却，无关系删除；bootstrap `/v1/block` 清 `local_blocks`。
6. S 立即重试/重新发送 → 无 active block、无 pending、无 accepted → 服务端按首次请求路径创建新 pending（配额/限流照常）；R 收到新请求；双方均可立即发（R 也可先发）。旧 pending 不会复活。

### 3.3 新建会话（New Chat）被拉黑

1. 步骤 1 输入地址 →「继续」：只调 `directory_lookup`；不存在/非法/网络错误文案不变；**不检查也不提示拉黑**。
2. 步骤 2 输入首条消息 →「发送请求」：`message_send`（与普通发送同一命令、同一服务端拉黑检查；新 id 在收件人存在性之后检查，已有 id 的早期去重命中在返回 202/终态前补查，见 §4.2）。
3. 服务端 `403 blocked` → 内核返回 `CommandError{code:"BLOCKED"}`；**不探本地持久化行、不打开会话**；页面停留步骤 2，原地址/文本保留，在发送按钮上方/字段下方显示专属错误：
   - 被拉黑方：`你已经被拉黑，无法发送建立会话的请求。`
   - 本地已知自己拉黑该地址时：`消息无法送达：你已拉黑对方，无法发送建立会话的请求。解除拉黑后可重新发送。`（必需；见 §6.4）
4. 同一地址+文本重试复用同一 `clientId`。内核 `message_send` 对本地映射到 failed 行的同 `clientId` 走「复用 failed 行重新投递」（§6.2），所以：仍被拉黑 → 再报 blocked；解除后重按发送 → 立即成功并正常进入 requested 会话。不产生多条本地行。
5. 其他错误（不存在/非法/网络/会员/限流/过长）保持现有文案与分支；只有 `BLOCKED` 走专属错误态。

### 3.4 多端同步（拉黑方多设备 / 被拉黑方）

- **产品前提与多设备时序**：当前产品单设备、新设备导入助记词接管身份（`docs/design/ui.md:1096`）；以下多设备事件/校准用于防御性协同与未来扩展，**不得假定另一设备没有接受过请求**，因此任何本地清理必须满足 §5.2 的服务端权威证明。
- 拉黑方设备 A `block_add` → 服务端推 `relation{change:"blocked",blockedCount}` 给拉黑方地址的设备；设备 B 收到后调用/触发 `block_list`（权威校准）+ 会话刷新 → 本地 `local_blocks` 写入；非 accepted/未知关系只写 `block_cleanup_pending`，不凭本地 requested/rejected 直接删除；待 §5.2 完整权威证明后再清理。会话隐藏/锁定立即生效。
- 拉黑方设备 A `block_remove` → 推 `relation{change:"unblocked",blockedCount}`；设备 B 收到后 `block_list` 校准（服务端不再返回该 peer；无 marker 清 `local_blocks`，有未决 marker 则保持保护性 `local_blocks`，先做完整 relations 同步；accepted/requested 保留内容，仅 active block 仍生效且完整同步 none/rejected 才清理；失败保留保护锁）→ 会话刷新。正常无 marker 的 accepted 会话立即恢复显示、历史保留。
- 冷启动/前台/`relation-updated`：`block_list` 拉 `/v1/block` 并在一个本地事务内校准 `local_blocks`（新增/保留保护项，不提前删除 marker 项）；**新发现 active block** 的 peer：本地基础关系为 accepted 只写 local_blocks 保留历史；其余先写 `local_blocks` + `block_cleanup_pending`，保留全部内容，随后按 §5.2 完整权威同步判定。**本地 requested/rejected 不是权威非 accepted 证明**；失败保持本地，不半途清空。
- `relations_sync` 合并页：不再因 blocked 跳过 accepted；基础 `accepted`/`requested` 可合并，`local_blocks` 与 marker 不动；普通 UI 分页（`relationsSync.ts` 默认最多 5 页）不触发 marker 清理；只有内核完整同步 helper 翻到 `next` 为空才做 §5.2 判定。`/v1/relations` 服务端不再过滤 active block（§5.3），`toRelation` 优先级 accepted > requestedIn > requestedOut > rejected。
- 被拉黑方：服务端不向其推任何 block/unblock 事件；其设备不写 `local_blocks`；仅发送尝试的 `BLOCKED` 失败或本地 receipt 改变状态。解除后无需同步即可立即重试成功。

### 3.5 媒体 / 语音发送

1. UI 队列 `sendQueue` 先走 `media_upload`（加密上传），内核收到 `403 blocked` 即返回 `BLOCKED`；outbox 项 `state=failed, errorCode='BLOCKED'`，显示拉黑/无法送达文案，保留重试。内核 `media_upload` 在本机 `local_blocks` 已知拉黑该 peer 时**先于缓存/幂等重放**直接返回 `Err(BLOCKED)`；若本机未知对方已拉黑且该 uploadId 已缓存完成，内核可返回旧成功结果（不访问网络），随后 `message_send` 必走服务端拉黑检查返回 `BLOCKED`，UI 仍按 blocked 展示、服务端不落消息（S16 分两条断言）。
2. 上传门禁：保留会员检查、头校验与发件人限流；其后、读 body 前检查 active block（含服务端幂等上传重放也先被拦），命中 `403 blocked`；最终 `media_objects` 写入守卫加 active block 条件。
3. 媒体对象归属与清理：服务端上传对象按 owner/uploadId 归属；写入前检查/批守卫失败或并发竞态输掉时，删除刚写入的 R2 对象（现有 `handleMediaUpload` 孤儿清理路径），并断言无 `media_objects` 行；若上传在 block 前完成、随后 `message_send` 才被 block：消息不入库；内核本地出站媒体行标 `failed/blocked` 并保存附件 `mediaId`；适配器通过 `onUploaded`/typed error 把 `mediaId` 交回 sendQueue（§6.3），成功后去重为单条持久化失败气泡；已上传对象如无本地失败行引用则成为 R2 孤儿由生命周期清理；解除重试经 rowId→`message_retry` 或同 `uploadId` 内核本地缓存复用同一 `mediaId` 发送成功，不假定适配器自行缓存。
4. 上传期间发生 block 的并发窗口：以服务端写守卫与响应为准；确保不产生 `messages`/`requests` 行、不推送。

## 4. 服务端接口、检查顺序与数据

### 4.1 错误码与响应

- 新增服务端稳定码 `blocked`（加入 `FROZEN_ERROR_CODES` / `ServerErrorCode`），HTTP **403**：
  `{"error":{"code":"blocked","message":"Blocked"}}`（`message` 不面向用户；不携带方向、地址或时间戳）。
- 保留 `forbidden` 用于未注册地址、请求路径不允许、无法归类的关系拒绝等旧面。
- `403` 默认映射仍为 `forbidden`；只有显式调用新 `blocked()`（`new ApiError({status:403, code:"blocked"})`）才返回 `blocked`，避免把其他 403 误标为拉黑。
- 错误体与日志不得包含 peer 地址、内容或密钥；仅 `requestId`/状态码。
- `errors.ts` 顶部「拒绝/被拉黑/对方不存在一律 403 forbidden 不区分」的旧注释与规则同步废止（v13）。

### 4.2 服务端检查顺序（文字 / 请求 / 重试共用）

目标：只有 active block 返回 `blocked`；**其他错误面与既有幂等语义不变**；重试旧消息在 active block 期间也必须提示 blocked；block 先于消息入库。

`POST /v1/messages` v13 顺序（Rhea B1 + 主 PM 2026-12-24 收窄定案）：

1. 认证、信封/头形状、输入合法性（`401` / `400 invalid_request`）。
2. **保留现有早期 `(from,id)` 去重快路径**：查已有 `(from,id)`。
   - 命中且 `recipient` 不一致：完全沿用原逻辑返回 `409`，不新增 block/会员/媒体/限流检查。
   - 命中且 `recipient` 一致、原本可返回 `202`/既有终态：在该返回**之前**只增加一次双向 active block 检查；active → `403 blocked`，无 block → **完全沿用原 202/409/终态响应与 serverSeq**，不再做会员、媒体、限流、存在性或配额重校验。
   - 未命中：继续第 3 步。早期重放命中不消耗发件人限流或请求配额，保持旧行为。
3. 举报自动处置 `enforceOutboundPolicy`（现有，仅外发，读取失败 fail-open 保留）。
4. 媒体消息：`requireMediaMembership` → `parseMediaIdsField` → `validateMediaIds`（新 id 保留现有优先级；非会员仍 `membership_required`）。
5. 发件人分钟/日限流（新 id；保留现有顺序，被拉黑者的探测/重试仍消耗发件人配额，防滥用）。
6. 收件人存在性：不存在 → `403 forbidden`（未注册不伪装 blocked）。
7. **active block 检查（新 id）**：`assertPairNotBlocked(env, a, b)` 查双向 `blocks WHERE unblocked_at IS NULL`；任一方向 active → `403 blocked`。位于存在性之后、收件人限流与请求配额之前；会员/媒体与发件人限流仍先于 block。**正常命中在此直接返回，不进入第 8 步，不消耗收件人桶**；若 block 在第 7 步后、插入前竞态提交，发送仍会进入第 8 步并可能扣收件桶（见第 10 步副作用）。
8. **收件人入站限流 + 关系门禁**：先按现顺序执行 `msg_send_recipient` 收件人分钟限流（独立 batch 立即扣减、不可随插入回滚；维持现有非 block 语义），再执行 `evaluateSendGate`：移除 `cooldown`、`hasCooldown`、`UNBLOCK_COOLDOWN_MS`；读取 `accepted/pendingOutbound/pendingInbound`（过期请求惰性清理保留）。
9. 请求路径：媒体需 accepted；已有 pending → `429 rate_limited`；首条请求密文 ≤ 4 KiB（否则 `forbidden`）；请求日/周配额；大小/期限校验。**正常 blocked 新 id 在第 7 步已拦截，不进入请求配额扣减。**
10. 插入批（`messageInsertStatement` + request 行/seq 计数器写入）：SQL 守卫保留：
    - 账号存在、无删除任务、`NOT EXISTS active block`（双向）；
    - 请求路径 `NOT EXISTS pending`、`NOT EXISTS accepted`；
    - **删除** cooldown 守卫；
    - request 行与 seq/消息落库写入以 message 成功插入为条件（同批 SQL 守卫 / 受影响行数校验），保证 block 竞态下不落 messages/requests/receipts。
    - **限流/配额副作用口径（david B1/B2-重要1 + Rhea B1 补充）**：现有 `enforceRateLimit` 为独立 D1 batch 立即扣减，不能随 message insert 回滚。新 id 的发件人分钟/日限流（第 5 步）在 block 检查之前已消耗；若 block 在门禁后、请求日/周配额扣减与插入之间提交，请求配额也可能已消耗；**收件人入站限流（第 8 步）在 block 检查后、插入前，正常命中 blocked 不进入第 8 步故不扣收件桶，但竞态下 block 检查通过后提交，发送仍会扣减收件桶**。上述均为已知副作用，按实际检查顺序与独立 batch 如实断言（S14），不重写限流/配额架构，不得写「竞态下收件人限流绝不消耗」。早期去重重放不进入这些计数器。除已发生的限流/配额计数外，不产生 messages/requests/receipts 行。
11. 批结果：message 0 行时复查 active block → `blocked()`；否则按现逻辑（accepted/pending/guard 等）返回 `forbidden`/`rate_limited` 等。message 0 行时不得留下 request 行或已推进的 seq；限流/配额计数按上述已知副作用保留。
12. `message_retry` 重发走同一 `deliver` → 同一 `/v1/messages` 路径与顺序；本地行状态 `delivered`/`expired` 的 no-op 逻辑保留（不发网络请求，不改变终态；见 §10）。
13. 新建会话步骤 1 的 `directory_lookup` 不变；步骤 2 即 `POST /v1/messages`，新 id 继承第 7 步，已有 id 继承第 2 步。

**幂等回归口径（Rhea B1 / 主 PM 收窄，取代 david I4 的扩大回归）**：不得把会员/媒体/发件人限流/存在性整体移到早期 dedup 前。必须保留 `server/test/messages.test.ts:495-512`：分钟配额耗尽后重放首个已接受 id，无 active block 时仍 `202 + serverSeq`；保留 `server/test/messages-media.test.ts:354-388`：媒体信封重放不重新校验，即使携带不存在/失效 mediaId，无 active block 时仍首次 `202`。同样保留未 blocked 重放的过期/配额耗尽/终态响应。唯一新增的 dedup 内分支是 recipient 一致时的 active block → `403 blocked`；recipient 不一致仍 `409`。新 id 的错误优先级除 block 插入点外不变，因此不再接受「旧 id 发往已注销/未注册/失效会员会从 202 变 forbidden/membership_required」的扩大变化：这些已有 id 仍走第 2 步原响应（除非 active block）。S4/S11/S17/S21 与既有测试按此更新。

### 4.3 接口清单与契约变更（建议 v13）

`CONTRACT_VERSION`: **12 → 13**（已知未发布，可不兼容旧协议；禁止 v12/v13 混跑，见 §9）。
保持：`COMMANDS = 67`、UI 事件 14、WS 关闭码 10、`WS_SERVER_ERROR_CODES` 6 个不变（blocked 不走 WS error 帧）。
客户端错误码：`ALL_ERROR_CODES` **23 → 24**，新增 `ErrorCode::Blocked`，序列化 `"BLOCKED"`。

| 接口 / DTO | 新行为（v13） |
| --- | --- |
| `POST /v1/block/{peer}` | 200 `{blockedAt}`；重复 active 返回原值；重拉黑取新值；**保留 accepted**、只清 pending；**不向被拉黑方推 block/relation 事件**；批内实际删除的 pending（含双向）若插入中性 `undelivered` 回执，按实际插入行向请求方推送（不暴露拉黑原因）；重复 active 不重复清理/不重复推送；推 `relation{change:"blocked",blockedCount}` 给拉黑方 |
| `DELETE /v1/block/{peer}` | 200 `{unblockedAt?}`；active → now；已解除 → 原值；未拉黑 → `{}`；**不删任何关系**；不再写/返回 `cooldownUntil`；推 `relation{change:"unblocked",blockedCount}` 给拉黑方。客户端 `block_remove` 存在未决 marker 时先按 §5.2 完成全量同步再调用本接口，失败则保留保护锁并返回错误、不调用 DELETE |
| `GET /v1/block` | `{blocks:[{address, blockedAt}]}`，仅 `unblocked_at IS NULL` 的本方拉黑；**移除 `cooldownUntil`**。客户端 `block_list` 新增可选请求 `{localOnly?: boolean}`：true 仅读本地 `local_blocks` 返回同结构（离线可用、不访问网络）；缺省/false 联网拉取并校准本地，**返回本地有效 `local_blocks`（含保护锁项）** |
| `BlockedAddress` | `{address, blockedAt}`（删 `cooldownUntil`） |
| `BlockRemoveResponse` | `{unblockedAt?}`（删 `cooldownUntil`） |
| `POST /v1/requests/{peer}/reject` | 顺序：**先查 `acceptedRelationshipExists` → `409 conflict`（即使本方已有 active block）**；无 accepted 且本方已有 active block → `200 {blockedAt}` 原值；无 accepted 且存在 inbound pending → 同 block 路径 `{blockedAt}`；无 accepted、无 pending 且无 active block → `404 not_found` |
| `POST /v1/requests/{peer}/accept` | 批内 `UPDATE ... WHERE state='requested' AND NOT EXISTS active block` 加守卫（现实现仅前置检查，需补批内条件）；block 先则 pending 已删/更新 0 行稳定映射 `404 not_found`，不创建 accepted；accept 先则 accepted 保留 |
| `GET /v1/relations` | **移除 active block 过滤**，按 `requests` 基础关系返回（accepted 在 block 期间仍出现）；pending 已被删故不出现；无 pending 过期惰性删除变化。**`toRelation` 合并优先级改为 `accepted > requestedIn > requestedOut > rejected`**：历史 `rejected` 不得遮盖现存 pending，完整同步据此把返回 `rejected` 视为当前无 accepted/requested |
| `GET /v1/requests` | 逻辑不变（block 已删 pending，不再需要按 block 过滤兜底） |
| `POST /v1/messages` | §4.2 顺序；active block → `403 blocked`；无 cooldown 分支 |
| `POST /v1/media/upload` | 保留会员/头校验/发件人限流；其后、读 body 前 `assertPairNotBlocked`（含服务端幂等重放）→ `403 blocked`；`media_objects` 写守卫加 active block；孤儿对象删除。内核 `media_upload` 本地补丁见 §6.2（本地 own block 先于缓存返回 BLOCKED；远程未同步的已缓存上传可返回旧结果，但 message_send 必 BLOCKED） |
| `Message` DTO | 新增可选本地字段 `failureKind?: "network" \| "terminal" \| "blocked"`（`packages/contracts/src/messaging.ts` + `keel-contracts`；仅失败行有；内核从本地 `failure_kind` 映射填充，非网络下发的服务端字段，服务端不产生/不序列化；省略表示旧行/非失败；重试或新行重置/清零）。用于重载后 UI 仍能派生 blocked 短状态与 alert |
| `Relation` | 值域不变（`none/requested/accepted/rejected/blocked`）；`blocked` 仅表示「本人本地拉黑的有效关系」，被拉黑方不会得到 `blocked`。被拉黑方失败后基础关系保持 `accepted` / `rejected` |

实现注意：`server/src/relationships.ts` 的 `handleBlock`/`handleUnblock`/`handleRejectRequest`/`evaluateSendGate`/`handleListRelations`/`toRelation`/`handleListBlocks`、`messages.ts`（检查顺序与批结果复查）、`media.ts`（上传门禁）、`config.ts`（删 `UNBLOCK_COOLDOWN_MS`）、`errors.ts`、`push.ts`（注释与事件不变）、`account-delete-worker.ts`（验证）是主要修改点。**pending 回执三个实际入口必须统一改**：`expiredPendingPairReceiptsStatement`（block 路径使用，现写 expired 且不推送）、`rejectExpiredPendingPairReceiptsStatement`（reject 路径约 889 使用）与 `receipts.ts:192-228` 的 block/pending 清理语句；block/reject 清理统一幂等 `undelivered`，**仅对实际插入的 undelivered 行向请求方推送**（含双向 pending 被删，不覆盖 delivered/terminal、不暴露拉黑原因），重复 active 不重复清理/推送。`expireRequest` 的**自然过期 `expired` 保留**，不得全局替换成 undelivered（Rhea 建议 1）。`handleRejectRequest` 必须把 accepted 检查放在本方 active block 幂等返回**之前**（bob 建议 2）；`toRelation` 优先级按上表调整（bob 重要 2/david B2-2）。

### 4.4 D1 迁移策略

- **服务端无新表**：`blocks` 主键 `(blocker, blocked)` 已足够；`requests` 不动。
- **`blocks.cooldown_until` 废弃**：新代码不读不写非 NULL；不删除列（避免重建表/索引风险与 D1 迁移回滚复杂度），在 schema 注释标明 deprecated。历史非 NULL 值因代码不再读取而无行为影响。后续如做 schema 清理可单独评估。
- 在 block/reject/unblock 的所有 upsert/update 中显式写 `cooldown_until = NULL`，防止新值残留。
- 账号删除 worker：`deleteAuxTables` 继续删双方 `requests`、`blocks`；`assertNoResidual` 继续要求插锁/关系/block 归零。无新增表，无需改删除 SQL（评审时核对 accepted 保留不会影响删除）。
- 旧数据：已发布过的旧 block 行（`unblocked_at` 非空、`cooldown_until` 未来）在新代码下等同已解除、无等待；旧 block 已删除 accepted 的历史无法恢复（未发布环境无真实用户数据，验收环境可重建）。

## 5. 客户端本地存储与迁移

### 5.1 `keel-session` schema 10 → 11

迁移在单事务内执行、完成后再写 `user_version/schema_version=11`；`db.rs` 的迁移 `match` 须**显式加入 10→11 分支**（不可依赖通配分支跳过新表，bob 建议 7），新装 schema 直接含 `local_blocks` 与 `block_cleanup_pending`；保留旧 `relations.blocked_at`/`cooldown_until` 列不读不写：

1. `CREATE TABLE IF NOT EXISTS local_blocks (peer TEXT PRIMARY KEY NOT NULL, blocked_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`；同时 `CREATE TABLE IF NOT EXISTS block_cleanup_pending (peer TEXT PRIMARY KEY NOT NULL, marker_id TEXT NOT NULL);`（Rhea I1：清理证据未确认时的延迟清理标记，独立于 active block，解除后仍保留至 §5.2 权威证明解决；`marker_id` 为本机生成的不可变不透明 token，仅用于同步快照识别同一 marker，不联网、不日志、不含地址/内容；**取消 `since`，判定不依赖任何本地或服务端时钟比较**）。
2. 将 `relations` 中 `relation='blocked'` 的行迁入 `local_blocks`：
   `INSERT OR REPLACE INTO local_blocks(peer, blocked_at, updated_at) SELECT peer, COALESCE(blocked_at, updated_at), updated_at FROM relations WHERE relation = 'blocked';`
   随后删除这些 `relations` 行（旧模型下 blocked 已覆盖基础关系），并为这些 peer 写入 `block_cleanup_pending(peer, marker_id)`：迁移无法证明本地无 accepted 历史，必须等 §5.2 完整权威证明后才能清理任何 pending。完整同步返回 accepted/requested 则保留历史与内容并清 marker；返回 none/rejected 仅在 active block 仍稳定生效的证明下清理；无 active 证明或同步失败/部分页时保留内容不清理。
3. 旧 `relations.blocked_at`/`cooldown_until` 列保留但不读不写（置 NULL）；所有写入路径（`blocks.rs`/`requests.rs`/`rows.rs`）改用 `local_blocks` 与基础 `relations`，不得再写 `relation='blocked'`。
4. `messages.failure_kind` 无需改表；新增 `'blocked'` 取值。
5. **回退**：已知未发布，v11 库不做降级兼容；旧二进制打开高版本应拒绝/失败关闭。补迁移测试（空库、v10 含 blocked 行、重复迁移幂等、事务失败回滚，K8）。
6. **旧版本已删关系的恢复边界（已知限制）**：v13 只能保证升级后新发生的 block/reject/unblock 保留 accepted 基础关系与历史。升级前旧逻辑已经删除服务端 `requests` 行、本地 relations 行或会话数据的 pair，无法凭 `blocks` 表反推原 accepted 状态；这些 pair 解除后按 `none`/陌生人处理，可重新发起请求，不承诺恢复旧会话可见性。不得在迁移中猜测或伪造 accepted。K8 覆盖「旧 blocked 行且无 accepted 来源」迁移为 local_blocks + cleanup marker，解除后不伪造 accepted，完整证明前不删除内容；§9 同步记录。

### 5.2 本地命令语义

**清理证明与 `purge_unaccepted_pending`（v4 修复 david B2-1/B2-2、bob 重要 1/2；取代 v3 的本地 requested/rejected 证据）**

本地 `relations` 是推断缓存，`requested/rejected` 可能落后于服务端 `accepted`；**本地 `requested`/`rejected`、请求卡上下文、本地无 relations 行、部分页缺席、UI 普通分页结果一律不得作为非 accepted 清理证据**。只有以下两类服务端权威证明可调用 `purge_unaccepted_pending(peer)`：

1. **`request_reject` 成功**：服务端先查 accepted（accepted → `409 conflict`，即使已有 active block），且批内带 `NO_ACCEPTED` 守卫；成功证明该对不存在 accepted、存在可拒绝 pending。事务内 upsert `local_blocks`、清理该 peer 旧 pending 并清除 marker。
2. **active block 稳定证明 + 完整 relations 快照为 none/rejected**：在一次完整同步前后分别取服务端 `/v1/block` 快照，**两次都显示该 peer active 且 `blockedAt` 相同**；同时完整 relations 快照（翻到 `next` 为空）中该 peer 未出现（none）或返回 `rejected`（v13 `toRelation` 优先级确保无 accepted/requested 被遮盖）。active block 期间服务端已删除 pending 且发送/接受守卫阻止新建 accepted，故 none/rejected 是权威非 accepted 证明；返回 `accepted` 或 `requested` 时绝不清理。

`purge_unaccepted_pending(peer)` 仅在同一事务内执行：删除该 peer 的 `relations` 行；删除待处理/失败本地 `messages` 与对应待发送本地媒体对象；删除 `client_id_map WHERE peer = ?`；删除/清理 `conversation_prefs`；保留/确认 `local_blocks`，清除 `block_cleanup_pending`。accepted 历史不在可清理范围，任何情况下绝不删除。

**完整同步完成协议（`relations_full_sync_resolve_markers`，内核内部 helper，不新增 IPC）**

- **入口约束**：只有 `block_remove` 的 marker 解析与 `block_list` 的校准（以及 `block_add` 成功后的后台解析）可调用；**`relations_sync` 普通命令/UI `runRelationPages` 默认最多 5 页**只合并基础关系，不修改 `local_blocks`/marker，不把任何缺席当 none，不触发清理（bob 重要 2）。
- **marker 快照**：helper 开始时记录待解析 marker 集合 `(peer, marker_id)`（同一时刻单飞串行）。同步期间新建或重建的 marker（`marker_id` 不同/不在快照）一律留到下一轮，不得在本轮末页按「未出现 = none」清掉（bob 重要 2）。
- **翻页完整性**：从空 cursor 调用 `GET /v1/relations`，每页沿用现有单页事务合并基础关系，**串行翻页直到响应无 `next`**；不得受 UI 5 页上限影响。只有完整遍历未出现才记为 none；任何页失败、网络错误、429、超时、用户取消、锁屏/失锁、storage epoch 变化、非法 cursor/循环、页数预算耗尽均立即中止：**不清理内容、不清 marker、不解保护锁**，保留明确可重试错误（429 待限流窗口后重试，不是永久锁死）；已合并页只更新基础关系、不产生删除。服务端默认 500/页、`RELATIONS_RATE_LIMIT=120/h`，实务最多约 6 万关系/轮；超出/429 按失败关闭处理。
- **前后 active 快照**：调用方在完整翻页**前**取一次 `/v1/block` 快照（`block_add` 可用其成功响应/后续 fresh 快照；`block_remove`/`block_list` 明确 fresh GET），翻页**后**再取一次 fresh `/v1/block`。对快照内每个 marker 比较前后 active 状态：必须「两次都不 active」或「两次都 active 且 `blockedAt` 相同」；若任一目标 peer 状态变化、post 拉取失败或返回不一致 → **整轮 marker 解析中止**，保留全部 marker/保护锁并返回可重试错误，不部分清理。
- **本地解析事务**：只处理快照内且当前 `marker_id` 仍相同的 marker，且只更新基础 `relations`/必要的 pending 清理/清除该 marker：
  - `accepted`：保留全部内容与 accepted 基础关系，清 marker；active 时保留 `local_blocks`，服务端已 inactive 时按调用方成功路径解除保护锁；永不删除。
  - `requested`（in/out）：视为当前/新 pending（**解除后新产生的请求也走此支**）；合并/保留 `requested` 基础关系与全部本地 messages/client_id_map/prefs/媒体，**不清理**，清 marker；active 时保留 `local_blocks`，inactive 时解除保护锁（david B2-2、bob 重要 2）。
  - `rejected`/`none` 且前后 active 稳定且 `blockedAt` 相同：调用 `purge_unaccepted_pending(peer)` 清理旧 pending、清 marker；active 时保留 `local_blocks`。
  - `rejected`/`none` 且前后均 inactive：**不清理任何内容**；仅更新基础关系（none 清除陈旧 requested 不保留锁定；rejected 落历史 rejected，`composerLocked` 已不锁 rejected），保留 messages/maps/prefs/媒体；清 marker，移除保护性 `local_blocks`（服务端已解除）。
- **无时钟判定**：不使用 `since`、本地时间或 `updatedAt` 排序；只用 marker 身份快照与前后服务端 `blockedAt` 相等性。`blockedAt` 缺失/更新不一致按失败关闭处理。

其余命令语义：

- `block_add(address)`：网络 `POST /v1/block` 成功后，本地事务 upsert `local_blocks(peer, blocked_at, now)`；本地基础关系为 accepted 时保留全部历史、不新建 marker（已有 marker 留待同步解析）；其他情况**不删除任何内容**，写入/保留 `block_cleanup_pending(peer, marker_id)`，提交后触发内核完整同步解析（后台/异步；失败只保留 marker，不回滚已成功的 block_add）。立即隐藏/锁定会话并发本地关系更新事件。**若远端成功但本地事务失败**：返回错误（不宣称成功），重试 `block_add` 幂等或下次 `block_list` 校准（david S3）。
- `block_remove(address)`：
  - **无 marker（正常路径）**：`DELETE /v1/block` 成功后本地清 `local_blocks(peer)`，返回 `{unblockedAt?}`（无 cooldown）并发事件，立即恢复 accepted；保持一次网络请求的即时性。
  - **有 marker（极少旧版升级/未决路径）**：**先不调用 DELETE**。取 fresh `/v1/block` 前快照 → 执行完整 relations 翻页 → 取 post `/v1/block` 快照并解析（协议同上）。任何页失败/429/超时/取消/失锁/前后快照不一致：保留 marker + `local_blocks` 保护锁，**不调用 DELETE**，返回可重试错误，不发成功 Toast、不宣称已解除。解析成功：accepted/requested 保留内容并清 marker（active 稳定且 none/rejected 才清旧 pending）；active 稳定时保留 `local_blocks` 到 DELETE 成功后再清；两次均 inactive 时不清理内容并清 marker/保护锁。随后调用 `DELETE /v1/block` 成功，事务内清 `local_blocks(peer)`、发关系更新、返回 `{unblockedAt?}`，会话恢复/解锁。DELETE 失败则保留 `local_blocks` 返回错误，重试幂等；本地事务失败同样返回错误可重试/由 `block_list` 校准。
- `block_list()` / `block_list({localOnly:true})`：`localOnly=true` 仅从 SQLite `local_blocks` 读取并返回 `{blocks}`（含保护锁项，离线可用、不访问网络、不清理）；缺省/false 联网拉 `GET /v1/block`：先本地事务校准——新发现 active peer upsert `local_blocks`，本地基础非 accepted/未知则写 marker（accepted 不写）；服务端已 inactive 且仍有 marker 的 peer **保留保护性 `local_blocks`**；无 marker 的已解除项删除；其余保留。若存在 marker，随后用同一前/后快照 + 完整翻页协议解析；失败保留保护锁+marker 并返回可重试错误。成功时返回**本地有效 `local_blocks`（含任何未决保护项/同步中新出现的 marker 项）**；无 marker 时不触发完整同步。作为多端/冷启动权威同步点；UI 离线判断 ownBlocked 用 localOnly；保护锁期间保持拉黑态/隐藏/仍出现在已拉黑列表，由重试或后续同步收敛（Rhea 建议 ③）。
- `request_reject(peer)`：服务端先判 accepted → 409（即使已 active block）；成功本身提供权威非 accepted 证明；事务内 upsert `local_blocks`、执行 `purge_unaccepted_pending`、清 marker、发事件。
- `request_accept(peer)`：成功后 `set_relation(accepted)` 并清除该 peer 的 marker（accepted 为权威保留证据，不删内容）；若本地仍有 `local_blocks(peer)` 不应出现（被拉黑时 pending 已删，accept 会 404）；并发保护下若已有本地 block 则拒绝本地接受（保持 blocked 叠加）。
- `request_list(peer)`：pending 请求来自服务端；block 后服务端不再返回；本地确认清理后立即消失，marker 未决期间不得伪造请求状态。
- `relations_sync`：单页命令只合并基础关系，不修改 `local_blocks`、不解析/清除 marker；合并返回的 accepted/requested 为后续完整证明准备基础行（accepted 不再被跳过）；部分页/失败/UI 5 页截断不改变任何 marker。完整解析只由内部 helper 翻到 `next` 为空后进行（见上）。
- `conversation_list`：**保留现有候选机制**——任何有出站 text/media 消息的 peer UNION accepted relations（`conversations.rs:47-66`），再过滤 `NOT EXISTS local_blocks` 与 `hidden_at`；不是「只从 relations 生成」，也不再按 `relation='blocked'` 过滤。被拉黑方 NewChat 的 BLOCKED failed 出站行按 **方案 A：可重试的未送达请求会话**保留在列表：不视为 accepted/pending，不显示请求已发送/待接受，只显示失败短状态/中性未送达提示；打开后可复用同一 failed 行重试，alert 由 `blockedSendNotice` 派生，删除会话仍走既有本地删除。本人拉黑时该 peer 被 `local_blocks` 过滤；无出站消息且非 accepted 的 peer 仍不进入主列表。
- `message_list` / `message_peer_get`：`effective_relation_of` 对本人拉黑返回 `blocked`（锁 composer/提示）。**沿用现有内核可读性**：`message_list` 仅在 effective accepted 时返回入站消息，因此本人拉黑期间即使从陈旧入口进入，也只可能看到自己的出站内容，入站历史、未读与摘要预览暂不可读；解除后基础 accepted 恢复，完整双向历史重新可见。被拉黑方无 `local_blocks`，仍按基础 accepted/rejected 阅读与发送。
- `blocked_count`：从 `local_blocks` 计数（保护锁项计入，与服务端已校准列表/保护项展示一致）。
- `message_send` 内部门禁（媒体权限/首条请求）与 `message_retry` 必须使用**基础关系**而非 `relation_of`（david I2）；本地 `local_blocks` 不合成 `INVALID_INPUT`/`first_request_too_long`，让服务端返回 `BLOCKED`（已在 accepted 会话中且本地拉黑时）。

### 5.3 数据保留与清账

- **B2 数据规则**：accepted 历史在任何 block/unblock 下绝不删除；非 accepted pending 消息/映射**只有**在 `request_reject` 成功或「active block 前后稳定且完整同步 none/rejected」的权威证明下清理（§5.2），被拉黑方本地不清（仍保留 failed 行供解除后重试）。本地 requested/rejected/无 relations 行均不是清理证据；多端/离线设备通过 `block_list` 发现新 active block 时先写 `local_blocks` + `block_cleanup_pending`，保留全部内容，完整同步确认后才清理；仅收到 `relation-updated` 后先刷新 `block_list` 再改本地，避免错误清理。
- **清理路径清单（david I5 + bob 重要 6 修正，实现必须逐条核对）**：显式登出、4403/4409 等会话失效**不清本地持久化数据**（既有口径：同一账号再登录保留消息/媒体/草稿）；`local_blocks` 随 `messages.db` 在显式登出时**保留**，同账号再登录后继续使用并由 `/v1/block` 校准；只有整库擦除路径清除：`erase_local_data`（清本地数据、删账号本地清除、server delete done 后本机擦除）、胁迫 wipe、卸载重装（新库无表）及导入/恢复时既有库拒绝逻辑（`lib.rs` 导入拒绝已存在库已保证不跨账号导入）。实现须把 `local_blocks`、`block_cleanup_pending` 与 `relations` 纳入上述擦除路径及所有 `messages`/`media_objects` 清理函数（现有清库集中在 `messages/media` 相关代码），不得在显式登出时误删 `local_blocks`。K13 按上述路径断言（不再含 logout 清空）。
- 本地 failed 行及 `local_blocks` 在正常拉黑/解除中不清除（仅上述确认非 accepted pending 清理及未决 cleanup marker 的保护锁例外）；只有删除会话/清理缓存/删号按既有规则处理。
- `conversations` 的隐藏/删除、缓存清理与本地媒体目录清理不因本设计改变（验收核对）。

## 6. 内核、双端壳与 UI 错误传递

### 6.1 错误码链路

1. 服务端 `403 {"error":{"code":"blocked"}}`。
2. `keel-session` HTTP 错误映射：`code_error("blocked") => ErrorCode::Blocked`（`error.rs`，避免落入 Internal）；`http.rs` 的 `logged_error_code` 增加 `Some("blocked") => "BLOCKED"`（否则日志记 INTERNAL，bob 建议 8）；`status_error(403)` 仍 `Forbidden`（服务端总会发送 code；无 code 的 403 不猜 blocked）。`error.rs` 表驱动测试同步更新。
3. Tauri command 返回 `CommandError{code:"BLOCKED"}`；Android `core.ts` 直接 `invoke` 透传、无错误码白名单，iOS/Android 壳只做透传（bob 建议 9：删除「壳侧错误码集合/快照」的错误表述）。实际错误码清单在 `crates/keel-contracts/src/error.rs`（`ALL_ERROR_CODES` 23→24、`ErrorCode::Blocked`）、`crates/keel-contracts/src/lib.rs` 断言（23→24）与 `packages/contracts/src/errors.ts`；核对 Android serde 透传无需白名单。
4. 共享 UI `@keel/contracts` 类型加 `"BLOCKED"`；`packages/ui` 的 `CommandError` 处理只在明确分支识别 `BLOCKED`，其余走既有错误面（失败关闭：未知码仍按通用错误，不误判为 blocked）。服务端错误 `message` 不转发给 UI（Android `From<TransportError>` 仅透传 code），避免泄露 detail。

### 6.2 内核 `message_send` / `message_retry` 与 `failure_kind`

- `FailureKind`：`Network` / `Terminal` / **`Blocked`**（`error.code == ErrorCode::Blocked`）。`blocked` 不属于 `Network`，不进入回执轮询（`pending_receipt_ids` 的 `failure_kind='network'` 条件不变）。
- `message_send` 失败：本地出站行保留并 `mark_failed(..., Blocked)` → `status='failed', failure_kind='blocked'`；返回 `Err(BLOCKED)`。服务端无消息行；本地行是客户端状态，不算「消息入库」。
- **同 clientId 重发 failed 行**：现 `client_send` 对任意已映射行都直接返回存储状态（含 `failed`），导致 NewChat/outbox 同 clientId 重试永远返回 failed 而不重试服务端。v13 改为：
  - 映射行状态为 `sent/sending/delivered/expired/...`（非 failed）→ 保持现短路返回；
  - 映射行 `status='failed'`（含 blocked/network/terminal）→ 不短路，按 `message_retry` 同一路径重置 failure_kind 并重新 `deliver` 同一行（成功更新状态并返回 sent；失败重新 mark_failed 并返回 Err）。
  - 该改动同时服务 NewChat、sendQueue 与解除后立即成功，避免产生重复本地行；服务端 `(from,id)` 幂等仍兜底。
- `message_retry`：对 `failed` 行重置 `failure_kind=NULL` 后重发；解除后立即成功，仍 blocked 则再次 `mark_failed(..., Blocked)` 并返回 Err(BLOCKED)。`Delivered`/`Expired` 的 no-op 保留。
- `Message` 输出 DTO 的 `failureKind` 由本地 `failure_kind` 映射：`network→"network"`、`terminal→"terminal"`、`blocked→"blocked"`、NULL 省略；非失败行不输出。
- 服务端确证的 `BLOCKED` 不改 `relations`：被拉黑方基础关系保持 `accepted`/`rejected`/空；绝不写 `local_blocks` 或 `relation='blocked'`。
- **关系读取双入口与调用点审计（david I2 + bob 重要 5）**：拆成 `base_relation_of(peer)`（只读 `relations` 基础行）与 `effective_relation_of(peer)`（`local_blocks` 存在时返回 `Blocked`，否则基础关系），禁止内部路径混用：
  - **必须用基础关系**：`messages.rs` 媒体 accepted 校验（约 377）、首条请求 4 KiB 判断（约 405）、`mark_request_if_new`（约 548）、`promote_request_accepted`（约 1257）、`settle_request_undelivered`（约 1295）、`relations_sync` 合并、所有发送/重试/媒体上传门禁与状态迁移；不因本地 `local_blocks` 合成 `INVALID_INPUT`/`first_request_too_long`，统一让服务端返回 `BLOCKED`。`promote_request_accepted`/`settle_request_undelivered` 若存在本地 block 则跳过写回，避免陈旧迁移。
  - **用展示/有效关系**：`message_peer_get`（约 696）、`conversation_summary`（约 415）、`message_list` 入站可读性（约 593，effective==Accepted 才读入站；本机拉黑时入站历史/未读/摘要预览隐藏，只返回本人出站，解除后基础 accepted 恢复双向历史）、ChatScreen 锁定/提示/ownBlocked 辅助；被拉黑方无 `local_blocks`，仍见基础 accepted/rejected。
  - **不经过 `relation_of`**：`conversation_list` 直接用 SQL 过滤 `local_blocks`（§5.2）；`message_send` 不因本地 block 在发送前拒绝（改由服务端返回 BLOCKED）。
  - K10/K11 覆盖本机拉黑后发送、请求接受/拒绝、会话摘要、消息列表与关系同步，逐点断言使用基础或有效关系符合上表。
- **媒体上传本地缓存重放（david I2 + bob 重要 4）**：`media_upload_inner` 对已完成 `uploadId` 直接返回缓存 Ok 不访问网络。v13 规定：若本地 `local_blocks` 已知本人拉黑该 peer，`media_upload` 在缓存检查**之前**返回 `Err(BLOCKED)`；若本机未知（被拉黑方）且缓存已完成，可返回旧成功结果，但随后 `message_send` 必走服务端返回 `BLOCKED`（不落库、不投递、不推送）；UI 仍按 blocked 展示。适配器与队列的媒体失败关联见 §6.3。

### 6.3 UI 重试、outbox 与失败提示呈现（bob 重要 2/3/4）

**呈现定案：气泡短状态 + 页内完整句 alert（与 Brief A / 高保真 A1–A3 一致）**

- 气泡：`OutboxBubble` 与持久化消息行均沿用现有窄状态区，只显示短状态 `未送达` / `Not delivered`（`t.chat.failed`）+ 失败图标 + 重试；**不把完整拉黑句塞进 `.status-text`**。`outboxBubbleModel` 对 `errorCode==='BLOCKED'`（文本/图片/语音一致）返回 `{label: copy.failed, status:"failed", retryable:true}`；持久化行 `statusLabel` 对 `failureKind==='blocked'` 同样返回 `copy.failed`，其他 failed 维持现有短文案/媒体失败短文案（不再让 blocked 落入 `mediaSendFailed`/`voiceSendFailed`）。
- 完整提示句（`chat.blockedSend` 或 ownBlocked 时 `chat.blockedSendOwn`）显示在会话流底部、composer 上方的 inline alert（`role="alert"` + assertive；`aria-live` 不得用 polite），可换行不截断、可重复触发；NewChat 在步骤 2 表单内原错误位置显示专属句。
- **alert 派生与清除纯函数（可测试）**：抽出 `blockedSendNotice({messages, outboxItems, transientError, ownBlocked})` 返回 `null` 或 `{kind:"blockedSend"|"blockedSendOwn", source:"row"|"outbox"|"transient"}`。规则：
  1. 发送/重试动作刚返回 `BLOCKED`（transientError）→ 立即显示对应句；
  2. 加载/切换/重载会话时，若**最新一条出站尝试**为 `failureKind==='blocked'` 的失败行或 `outbox.errorCode==='BLOCKED'` → 自动派生 alert（A3 刷新/重载场景不再沉默）；
  3. **“最新”比较键与 tie-break（bob 建议 3）**：先用现有匹配规则（messageId / rowId / 非空 clientId / mediaId）把同一发送的持久化行与 outbox item 合并为一个 attempt，取其两侧较新来源状态；不同 attempt 统一排序键 `(timestamp, sourceRank, order, id)` 降序取最大：persisted 行 `timestamp=sentAt`、`sourceRank=0`、`order=localSeq ?? -1`、`id=row.id`；outbox item `timestamp=createdAt`（重试会把 createdAt 重置到尾）、`sourceRank=1`、`order=seq`、`id=item.id`。`timestamp` 大者新；同 timestamp 时 outbox > persisted（重试/新发送动作更晚）；同源再比 `localSeq`/`seq` 大者新；仍相同按 `id` 字典序大者新。**不得跨计数器直接比较 persisted 的 `localSeq` 与 outbox 的 `seq`**；排序纯函数需覆盖同毫秒、重试后 createdAt 更新、同一 attempt 合并、无 localSeq 旧行。
  4. 清除：该失败被重试成功/状态变为 sent/delivered（最新出站尝试不再是 blocked-failed）、失败行/outbox 被丢弃或会话删除、本机解除/清除对该 peer 的 `local_blocks`、或用户发起新的发送/重试动作（先清旧 transient，再按新结果派生）；旧的 blocked failed 行仍保留气泡短状态「未送达」，但不继续显示顶部 alert（避免新消息已成功仍挂旧错误）；用户仅编辑草稿不强制清除持久化行派生，下一次发送动作清除；
  5. `ownBlocked` 来自离线本地事实（§6.4）；无本地事实时回退 `blockedSend`；
  6. **最新动作错误优先（Rhea 建议 2）**：若存在更新的非 blocked 动作错误（附件/语音/媒体选择或通用 `sendError`），暂停显示持久化派生的 blocked alert，同一时刻只保留一个 assertive 发送错误区域，避免双 alert 或旧 blocked 覆盖新错误；新动作开始先清旧 transient，该动作错误消失后再按最新出站行/outbox 重新派生。纯函数需覆盖「旧 blocked 行 + 新附件错误」「新 BLOCKED 覆盖旧通用错误」「transient 清除后重算」。
- 测试：`blockedSendNotice`、`outboxBubbleModel` 行为可用 `node --test` 纯函数断言；持久化失败行在加载/切换时派生 alert、重试成功清除、最新出站切换清除为 U2/A3 必测（bob 建议 12）。

**BLOCKED 链路与重试结果写死（david I3 + bob 重要 3）**

- 内核发送阶段：`message_send`（含同 clientId failed 重投）与 `message_retry`、`media_upload`、`sendMedia` 返回 blocked 时统一返回 `Err(CommandError{code:"BLOCKED"})`，**不得**降级为 `Ok(MessageSendResponse{status:"failed"})` 或通用错误。
- `sendQueue` 错误传递：
  - `mediaErrorCode(failure)` 原样透传 `BLOCKED`（不得改写 `SEND_FAILED`/`INTERNAL`）；`handleSendError` 对 `BLOCKED` 不走 `MEMBERSHIP_REQUIRED`/`VAULT_LOCKED`/`NETWORK` 特殊分支，保留 `state=failed, errorCode='BLOCKED'`，可重试，不暂停队列。
  - **`retry()` 返回类型改为 `Promise<RetryResult>`**：`RetryResult = { ok: boolean; errorCode: ErrorCode | null; waiting: boolean }`。结果表（bob 建议 3，覆盖现有 no-op/离线探测/会员移除分支）：

    | 分支 | 返回 | 行为 |
    | --- | --- | --- |
    | item 不存在，或 state 非 `failed`/`expired` | `{ok:true,errorCode:null,waiting:false}` | 保持现有 no-op，不请求、不显示失败 |
    | 网络暂停且 `probeNetwork` 失败/离线 | `{ok:false,errorCode:"NETWORK",waiting:false}` | 保持原 failed/expired 气泡与重试，不 requeue；UI 通用错误面（不显示 blocked） |
    | 无匹配持久化行且无 `clientId` | `{ok:false,errorCode:"INTERNAL",waiting:false}` | 不重发、不新建行，保留原气泡；通用错误，不误报 blocked |
    | 成功接受或重新入队 | `{ok:true,errorCode:null,waiting:false}` | 清错误，按新状态刷新 |
    | `VAULT_LOCKED` | `{ok:true,errorCode:null,waiting:true}` | `handleSendError` 置回 `waiting` + soft-lock，不显示失败 |
    | `MEMBERSHIP_REQUIRED` | `{ok:true,errorCode:null,waiting:false}` | 按现 `handleSendError` 移除 item 并触发 `onMembershipRequired`（paywall）；不重发、不二次显示通用失败 |
    | `BLOCKED` | `{ok:false,errorCode:"BLOCKED",waiting:false}` | 保留 failed/BLOCKED 气泡；ChatScreen 按 ownBlocked 显示 alert |
    | 其他失败或 `retryPersisted` 业务 `failed`/`expired` | `{ok:false,errorCode:<原码 \| "SEND_FAILED" \| "INTERNAL">,waiting:false}` | 保持 failed/expired；UI 走通用错误，不显示 blocked alert |
    | await 期间 item 被移除（登出/删除/会员分支已处理） | `{ok:true,errorCode:null,waiting:false}` | 晚到结果 no-op，不复活 item、不写错误 |

    `retryPersisted` 捕获错误后经 `handleSendError` 并返回上表结果，不再吞错误码或退回 bool/降级 `SEND_FAILED`。
  - `ChatScreen.retryOutbox` 用返回的 `errorCode` 映射：`BLOCKED` → 按 `ownBlocked` 设置 blocked alert 文案（`chat.blockedSendOwn`/`chat.blockedSend`）；`waiting` 或 `ok:true`（含 no-op/会员分支已由 paywall 处理）→ 清自身通用错误不提示；其他失败（含离线 `NETWORK`/`INTERNAL`/`SEND_FAILED`）→ `t.chat.sendFailed`。`ChatScreen.retry(id)`（持久化行）catch 读取 `CommandError.code`，`BLOCKED` 设同一 blocked alert，其他保持通用。
  - `handleResponse` 仅对非 blocked 的真正 `failed`/`expired` 业务状态写 `SEND_FAILED`/`expired`。
- `NewChatScreen` 两条路径（david I3）：
  - `catch (failure)`：先判断 `(failure as CommandError)?.code === "BLOCKED"` → 设置 `newChat.blocked*` 专属错误、清 busy、停在本页；**不得**再走 `messageList` persisted 探测打开会话；用离线 `block_list({localOnly:true})` 判断 ownBlocked（失败/无事实用通用句）；
  - 若 `messageSend` 正常返回 `response.status === "failed" || response.status === "expired"`（非 blocked 旧路径/其他失败）：保留现有 catch → persisted 探测逻辑，不得把 blocked 送入该分支；内核保证 blocked 走 Err(BLOCKED)；
  - 其他错误保留现逻辑。步骤 1 `describeLookup` 不加 BLOCKED 分支。

**媒体/语音上传成功后 message_send 被 blocked 的关联（bob 重要 4）**

- 适配器 `sendMedia` 在**上传完成即**通过新增 `onUploaded({uploadId, mediaId})` 回调（或携带 `{uploadId, mediaId}` 的 typed error）把已创建的 `mediaId` 交给 `sendQueue`；队列在调用 `message_send` 前写入 `item.uploadId`/`item.mediaId`，即使随后 `message_send` 返回 `BLOCKED` 也保留。
- 内核本地出站媒体失败行（若落盘）必须保存该附件 `mediaId`；`findFailedRow` 媒体匹配按 `mediaId`（或 `rowId`）命中，`syncMessages` 随即移除 outbox 气泡，只保留一条持久化失败气泡 + 页内 alert，不出现双气泡；未及同步时 outbox 自身已有 `mediaId`，重试/同步可正确关联。
- 解除后重试：优先通过 `rowId` → `message_retry` 复用本地失败行与已附带 `mediaId`，不重复上传；若尚无 rowId，同 `uploadId` 调用 `media_upload` 命中内核本地缓存返回同一 `mediaId` 再发 `message_send`，成功即 sent；**不再假设**「仅适配器已缓存 mediaId 才能复用」——由上述回调/error 元数据与内核缓存共同保证。
- 测试 U1/U2 增加图片与语音：上传成功→message_send BLOCKED→仅一条失败气泡（短状态）+ inline alert→解除后重试成功、无重复气泡/重复上传；K15 覆盖 adapter 回调/错误携带 mediaId。

**其他 UI 约定**

- 首次失败后 `syncMessages` 匹配到本地 failed 行会移除 outbox 气泡，由持久化行渲染；因此 `Message.failureKind` 必须暴露，持久化行同样由 `blockedSendNotice` 派生 alert。
- 重试成功/解除后清空错误；现 `ChatScreen` 两处 catch 统一 `t.chat.sendFailed` 且注释「never expose block or cooldown」须替换：删除该禁用注释，仅对 `BLOCKED` 显示专属文案，其他错误保持通用文案。
- `ownBlocked` 由 ChatScreen 传入（`block_list({localOnly:true})` / 本地 effective relation），不依赖服务端方向。

### 6.4 文案判定（方向，必需）

服务端 `blocked` 恒定不带方向。客户端**必须**按本地事实选择：已确认 `ownBlocked=true` 时两套 own 文案均为必需（仅 key 标识名可由 union 在实现时最终确定）；只有无本地事实/读取失败的未知状态才回退通用被拉黑句，不得把已知 own block 误降级为通用句。

- `ownBlocked = true`（本地存在 `local_blocks[peer]` 或 `relation_of(peer)===Blocked`）：
  - 聊天发送失败：`消息无法送达。你已拉黑对方，解除拉黑后可重新发送。`（`chat.blockedSendOwn`，必需）
  - 新建会话：`消息无法送达：你已拉黑对方，无法发送建立会话的请求。解除拉黑后可重新发送。`（`newChat.blockedOwn`，必需）
- `ownBlocked = false`（含被拉黑方、或本地尚未同步到我方 block 的其他设备）：
  - 聊天发送/重试失败：**`你已经被拉黑，消息无法送达。`**（产品指定原句，`chat.blockedSend`）
  - 新建会话：**`你已经被拉黑，无法发送建立会话的请求。`**（产品指定原句，`newChat.blocked`）

被拉黑方本地无 ownBlock 状态，稳定命中第二组；除非其本人也同时拉黑了对方（此时 ownBlocked=true，仍 blocked，展示「你已拉黑对方」也成立）。英文定稿见 UI Brief §H，与中文同等必需。

**ownBlocked 判定来源（bob 重要 1）**：ChatScreen 与 NewChat 必须用离线可读的 `block_list({localOnly:true})`（或已据此更新的本地缓存）判定 ownBlocked；对话内也可结合 `message_peer_get`/`conversation_list` 的 effective relation（本机拉黑为 `blocked`）。禁止仅依赖联网 `core.blockList()`：离线、锁后重开、另一设备刚拉黑未同步时无本地事实 → `ownBlocked=false`，回退通用被拉黑句 `chat.blockedSend` / `newChat.blocked`；不得因此阻止发送（仍由服务端权威返回 BLOCKED）。`block_list({localOnly:true})` 失败时保持已有状态，不当作「未拉黑」清空，并回退通用句。NewChat 在步骤 2 发送前后均可取本地事实，若本地无该地址 block 记录用通用句；有则用必需的 `newChat.blockedOwn`。查询前必须使用与内核一致的规范化 peer 地址（小写/域名解析后的 canonical address），不能直接拿用户输入的大小写或域名原文匹配（Rhea §10.3）。

### 6.5 `rejected` 关系的新含义（关键修复）

旧模型下 `request_reject` 对 sender 的本地状态经 `undelivered` 回执落为 `relation='rejected'`，且 `composerLocked` 将其永久锁死。新口径下拒绝即拉黑、无冷却、解除后陌生人可立即重新发起；如果 sender 本地仍永久锁 composer，则解除后无法从原会话重试，违背「立即」恢复。

因此：

- `relations.relation='rejected'` 仅表示「上一个请求未送达」，**不表示永久禁发**。
- `composerLocked`（`packages/ui/src/chats.ts` 约 287–310）：仅 effective `blocked`（本人拉黑）与未过期 `requested` 锁定；`rejected` 必须从锁定条件移除并解锁，允许重新发送（走同一 `message_send`，block 时服务端返回 BLOCKED，解除后按首次请求路径新建 pending）。`requested` 的过期判断保持现有服务端/同步口径，不新增任何冷却。
- `chatNoticeState` 可保留 `rejected` 中性提示；`chat.notDeliveredNotice` **锁定**改为「消息未送达，可重新发送。」/`Not delivered. You can send it again.`（与 UI Brief/高保真 B3 一致），不显示「对方拒绝」。
- 内核 `mark_request_if_new`（`messages.rs` 约 541–557）已允许 `None|Rejected` 在首条成功后置 `requested`，无需新增状态；实现需补关系/notice 核对，防止 UI 解锁而内核仍按 rejected 拦截。
- 解除后仍被拉黑时，sender 发送收到 BLOCKED 专属文案；不再静默、不再卡死。

### 6.6 弹窗焦点与可访问性契约

拉黑确认（聊天/请求卡/举报页「同时拉黑」）与 Requests 拒绝并拉黑确认沿用 `docs/design/ui.md` 既有契约与共享 UI 实现（`ChatScreen.tsx` / `RequestsScreen.tsx` 的 `useDialogFocus`）：

- 初始焦点在 `Cancel`（危险操作不默认聚焦确认按钮）；视觉顺序保持 primary 危险按钮在前、secondary Cancel 在后；
- Escape / 系统返回关闭弹窗并回焦触发按钮；打开期间 Tab trap；关闭后焦点回到触发控件；
- 提交中确认按钮禁用/忙碌文案，焦点留在 `Cancel`（或保持弹窗内不逃逸）；
- 失败在弹窗内就地 `role="alert"` 显示对应错误文案，弹窗不关闭；
- 发送失败/阻塞提示 `role="alert"` + assertive 语义（不叠加 `aria-live="polite"`）；Toast `role="status"` + `aria-live="polite"`；错误输入通过 `aria-invalid` + `aria-describedby` 关联错误文本。

## 7. 测试矩阵（实现阶段按此补齐；评审确认后执行）

### 7.1 服务端（Workers / D1 / 单元 + 集成）

| # | 场景 | 预期 |
| --- | --- | --- |
| S1 | A block B（accepted 已存在） | 200 blockedAt；accepted 行保留；无 pending 变化；A 收 relation blocked 事件；B 无推送；`/v1/relations` A/B 仍含 accepted；`/v1/block` A 含 B、无 cooldownUntil |
| S2 | B→A 文本（active block） | 403 `blocked`；`messages`/`requests`/`receipts` 无新行；无 push；seq 未推进 |
| S3 | A→B 文本（拉黑方自己发，过期客户端） | 403 `blocked`；无新行 |
| S4 | block 后逐条：图片/语音、同步/异步重试**新 id**、已有 pending 的旧 id 去重、block 前已接受 id 的重发 | 全部 403 `blocked`，不返回 202；不写 messages/requests/receipts；新 id 的发件人限流按 §4.2 第 5 步已扣（§4.2 第 10 步已知副作用）；已有 id 走早期 dedup 的 block 分支，不重校验会员/媒体/限流、不新增计数 |
| S5 | 解除后 B 重试旧失败消息 / 新消息 | 立即成功；accepted 无需重新接受；历史完整 |
| S6 | block 时 pending 请求存在（陌生） | pending `requests` 删、pending 消息删、写中性 `undelivered` 回执；不写 `expired`；不回已 delivered；推 undelivered 给请求方、无「被拉黑」原因；block/reject 结果一致 |
| S7 | reject 路径与顺序 | **accepted + 已有 active block → 409 conflict**（accepted 检查先于 active block 幂等返回）；无 accepted + inbound pending → 200 blockedAt；已 accepted（无 active）→ 409；无 accepted 且重复 active → 原 blockedAt；无 accepted、无 pending 且无 active → 404；与 block 同一清理/回执/事件 |
| S8 | 解除后原 pending 不复活；任一方立即发首条 | 创建新 pending（配额/限流照常）；无冷却 |
| S9 | block/unblock 幂等与重拉黑 | 重复 block 同 blockedAt；解除后重 block 新 blockedAt；重复 unblock 原 unblockedAt；未拉黑 unblock `{}`；全程不删 accepted |
| S10 | 双向互拉黑，仅 A unblock | 仍 blocked（B 方向 active）；A 发→403 blocked；B 也 unblock 后立即成功 |
| S11 | block 不存在/非法地址；新 id 发往未注册/已注销地址 | block 任意地址 200（不探测）；非法/自己 400；**新 message id** 发送到未注册 → `forbidden`（不是 blocked）；已有 id 的早期去重行为按 S21，不因本次改动扩大为 forbidden/invalid |
| S12 | 非会员使用**新 id** 发媒体且被拉黑 | 保持会员错误 `membership_required`（顺序按 §4.2；评审确认）；已有 id 的早期重放按 S21，不重校验会员 |
| S13 | **新 id** 发送时处于限流中且被拉黑 | 发件人限流先于 block：429；不因 block 绕过限流；已有 id 的早期重放按 S21 不重新限流 |
| S14 | 并发 block vs send（门禁后、插入前） | 插入 0 行并返回 blocked；不写 messages/requests/receipts 行，不推进 seq；发件人限流已扣（§4.2 第 5 步），竞态下请求日/周配额可能已扣，**收件人入站限流（第 8 步）在竞态下也可能已扣**（正常第 7 步命中 blocked 时不进入第 8 步、不扣收件桶；按实际独立 batch 如实断言，不得写「收件人限流不消耗/无配额副作用」）；反向 send 先提交则消息存在、pending 随后清理并 undelivered |
| S15 | 并发 block vs accept 与 reject 顺序 | 批内 active block 守卫生效，不产生 accepted 与 active block 共存；双时序稳定映射：block 先→pending 已删/UPDATE 0 行→`404 not_found`；accept 先→accepted 保留；**accepted 已存在且任一方 active block 时 reject 仍 409**（accepted 检查先于 active 幂等 200） |
| S16 | 媒体上传 active block | 服务端：`403 blocked`，不读 body、不写 `media_objects`/R2；服务端幂等重放同拦；写守卫失败/并发输掉删除刚写对象并断言无行；上传后消息被 block 的竞态无消息行，R2 孤儿清理。内核：本地 own-block 缓存重放前返回 BLOCKED；远程未同步且缓存已完成时可返回旧成功结果，随后 `message_send` 必 BLOCKED、服务端无消息/推送 |
| S17 | 未知错误面 | 新 id：未注册 `forbidden`、非法 `invalid_request`、会员 `membership_required`、不存在 `not_found`、网络保持，无任何伪装 blocked；已有 id 的重放按 S21 保持原响应，只有 active block 才在 dedup 命中分支改为 blocked |
| S18 | 账号删除（任一方 blocked） | worker 删双方 blocks/requests/messages 等；`assertNoResidual` 归零；不因 accepted 保留遗留 |
| S19 | 日志与响应 | 响应体仅 code/message/requestId；日志无地址/内容/密钥；无方向泄露 |
| S20 | WS | block/unblock 仅推操作方设备 `{change,blockedCount}`；被拉黑方无事件；blockedCount 与本地 active 数一致 |
| S21 | 早期 dedup 与非 block 重放回归（Rhea B1 / PM 收窄） | 已接受同 id：无 block 时即使分钟配额耗尽、媒体 mediaId 失效/不存在、会员/存在性等状态变化，仍按原逻辑 202/终态且不重校验、不扣新配额；recipient 不一致仍 409；同一 id + recipient 在 active block 时返回 403 blocked，不返回 202；解除后重放恢复原 202/终态。保留 `messages.test.ts:495-512` 与 `messages-media.test.ts:354-388` 原断言，不得弱化 |
| S22 | pending 回执三个 SQL 入口与自然过期 | `expiredPendingPairReceiptsStatement`（block）、`rejectExpiredPendingPairReceiptsStatement`（reject）与 `receipts.ts` block/pending 清理路径均写幂等 undelivered，**仅按实际插入行向请求方推送**（含反向 pending），不覆盖 delivered/terminal，重复 active 不重复清理/推送；`expireRequest` 自然过期仍写 expired，不被误改 |
| S23 | 关系列表 v13 与清理权威证据 | `GET /v1/relations` 移除 active block 过滤：active block 保留 accepted 仍返回、pending 已删不返回；`toRelation` 优先级 accepted > requestedIn > requestedOut > rejected（历史 rejected 不遮盖现存 pending）；active block 下完整分页快照对无关系 peer 为 none、对 accepted 为 accepted、不会出现新 requested；`GET /v1/block` 返回 `blockedAt` 与 paging 稳定供前后快照比较 |

### 7.2 内核 / 契约

| # | 场景 | 预期 |
| --- | --- | --- |
| K1 | 契约常量 | `CONTRACT_VERSION=13`、COMMANDS=67、ALL_ERROR_CODES=24、UI 事件 14、WS 关闭码 10、WS error 6；`BlockedAddress`/`BlockRemoveResponse` JSON 不含 cooldownUntil；`ErrorCode::Blocked` JSON `"BLOCKED"` |
| K2 | HTTP 映射 | `403 {code:"blocked"}` → BLOCKED；`403 {code:"forbidden"}` → FORBIDDEN；无 code 403 → FORBIDDEN；未知码 → INTERNAL |
| K3 | `message_send` BLOCKED | 返回 Err(BLOCKED)，本地仅一条 failed 行 `failure_kind='blocked'`，不产生重复行、不改关系、不写 local_blocks |
| K4 | 同 clientId 再次 `message_send` | 复用 failed 行重新投递：仍 blocked → 再 Err(BLOCKED)；解除后 → 成功，行状态 sent，不为多行 |
| K5 | `message_retry` failed/blocked | 解除后立即成功；仍 blocked 返回 BLOCKED 且行仍 failed/blocked；`delivered`/`expired` no-op 保留 |
| K6 | failure_kind 不轮询 | blocked 行不在 `pending_receipt_ids`；network 行为不变 |
| K7 | Message DTO 与读取链（Rhea I5） | 不只改 DTO：`db.rs:644` `MESSAGE_COLUMNS` 加入 `failure_kind`，`StoredMessage`（648–670）与 `StoredMessage::read`（695–729）读取该列，`messages.rs:637-653` DTO 构造映射；Rust `skip_serializing_if=None`、TS 可选字段。覆盖 network/terminal/blocked/NULL 四种映射，非失败行/旧行省略；重试开始清零、终态不回退；服务端不产出该字段 |
| K8 | 迁移 10→11 | 旧 `relations.relation='blocked'` 行→`local_blocks`（时间回退规则）并写 `block_cleanup_pending(peer, marker_id)`（非空不透明本地 token），relations 删除 blocked 行；若另有 accepted 基础行则保留/供同步补回，不伪造 accepted；新库含两表且**无 `since`**；`db.rs:1825` 等 SCHEMA_VERSION 断言改 11，新增/改写 v10→11 测试；重复迁移幂等、事务失败回滚；marker 只能由 §5.2 权威证明解决，解除本身不删除 marker |
| K9 | 本地 block 命令、权威清理证据与保护锁（david B2-1、bob 重要 1、Rhea ①③） | accepted 只 upsert local_blocks、历史不动；**本地 requested/rejected、请求卡上下文、无 relations 行、部分页均不是清理证据**：A 本地 requested 而服务端已 accepted 时，A `block_add` 或 `block_list` 发现 active block → 只 upsert local_blocks + marker，不删 messages/client_id_map/prefs/媒体；完整同步 accepted → 保留历史并清 marker。`request_reject` 成功（accepted+active 仍 409，不清理）才可立即 purge；active block 前后同 blockedAt + 完整同步 none/rejected 才 purge。`block_remove` 无 marker 正常一次 DELETE 恢复；有 marker 先全量同步，成功前不 DELETE，失败保留保护锁+marker 返回可重试错误、可重试；server active 仍存且同步 accepted 时只清 marker、留 local_blocks（Rhea ①）。`block_list()`/`localOnly` 返回本地有效 local_blocks 含保护项（Rhea ③），保护期间仍出现在已拉黑列表并可重试解除；`blocked_count` 含保护项；block_add 本地事务失败可重试/校准；K11 覆盖完整同步协议 |
| K10 | `conversation_list` / `relation_of` / `message_list`（Rhea I2/I3） | SQL 仍为「有出站消息的 peer UNION accepted relations」，仅把 blocked 过滤改为 local_blocks；被拉黑方无 accepted/pending 的 blocked-failed 出站行保留为可重试未送达请求会话，重进/返回列表/解除后重试均可用，不显示 accepted/pending；本人拉黑隐藏列表，`message_list` effective blocked 时入站不可读、出站可返回，解除后 accepted 双向历史与纯入站会话恢复；不出现已清理 pending 幽灵 |
| K11 | 完整 relations 同步协议与 cleanup marker（david B2-2、bob 重要 2、Rhea ①） | 普通 `relations_sync` 及 UI `runRelationPages` 5 页截断只合并基础关系，**不清 marker/不改 local_blocks/不把缺席当 none**；内核 helper 从空 cursor 串行翻到 `next` 为空才判 none；部分页/任意页失败/429/超时/取消/锁屏失锁/storage epoch 变化/cursor 非法或循环 → 中止，保留 marker+保护锁与内容，返回可重试错误；前后 `/v1/block` 快照不一致/post 失败 → 整轮中止不部分清理；同步中新建或重建 marker（`marker_id` 不在快照/已变化）不被末页误清；`block_remove` 全量失败保留保护锁+marker 且不调用 DELETE；完整成功且 active 前后同 blockedAt：accepted/requested 保留内容并清 marker（active 保留 local_blocks；Rhea ①），none/rejected 才 purge+清 marker；前后均 inactive：accepted/requested 保留合并、none/rejected **不 purge** 仅更新基础关系、清 marker 与保护锁；解除后新 requested 保留不误删；无 `since`/时钟比较 |
| K12 | `request_reject` / undelivered receipt | 服务端 accepted 先于 active 幂等返回（accepted+active→409）；成功（无 accepted 且存在 inbound pending）→ 本地 upsert local_blocks、purge 非 accepted pending、清 marker；sender 收到 undelivered：无本地 block 且行尚在 → relation rejected（可重新发送），不写 local_blocks；本地 block 存在或行已清理 → 不写 requested、不复活旧内容 |
| K13 | 账号清理（清理路径清单） | **显式 logout、4403/4409 会话失效保留 `messages.db`，因此保留 `local_blocks`、`block_cleanup_pending` 与 `relations`**，同账号再登录可继续使用并由 `/v1/block`/relations 校准；`erase_local_data`（清本地/删账号本地清除/server delete done）、duress wipe、整库删除/清库重建才清空这些表（含旧 pending 残留）；卸载重装为新库，导入/恢复仍拒绝覆盖已存在库；核对现有 messages/media 清理函数集中位置并补表 |
| K14 | 契约 parity 与双端壳（Rhea I4） | `check-contracts.mjs:78/82` 改 13/24、`keel-contracts/src/lib.rs:56/69` 断言同步、`server/test/smoke.test.ts:71-88` 冻结错误码加 blocked；`block_list` 可选 request 在 Rust DTO、iOS `commands.rs:644-648`/Android `commands.rs:731-735` 与两端 core、`packages/ui/src/types.ts:226`、devCoreClient/demo 全链透传；省略 request/`{}`/`{localOnly:false}` 走网络，true 只读本地；Android/iOS serde 透传 BLOCKED 不丢码，**无平台错误码白名单/快照需要维护** |
| K15 | 基础关系门禁与本地媒体缓存 | `message_send` 媒体 accepted 检查与首条 4 KiB 判定读基础关系；本地 own block 时 `media_upload` 先于缓存返回 BLOCKED；远程 block 未同步且缓存命中时后续 `message_send` 返回 BLOCKED；sendQueue/retryPersisted 不把 BLOCKED 降级 SEND_FAILED |
| K16 | `RetryResult` 与 `blockedSendNotice` 纯函数（bob 建议 3） | RetryResult 表逐分支断言（missing/非 failed no-op、离线 probe NETWORK、无 clientId INTERNAL、MEMBERSHIP_REQUIRED 移除+回调且不二次失败、VAULT_LOCKED waiting、BLOCKED、其他码、await 中移除 no-op）；最新出站比较先按 messageId/rowId/clientId/mediaId 合并同一 attempt，再按 `(timestamp, sourceRank, order, id)` 降序及固定 tie-break，不跨 `localSeq`/`seq`；覆盖同毫秒、重试重置 createdAt、无 localSeq 旧行、最新非 blocked 错误优先与清除 |

### 7.3 UI / 交互（共享 UI，双端 WebView）

| # | 场景 | 预期 |
| --- | --- | --- |
| U1 | 被拉黑方 accepted 会话：文本/图片/语音发送（含本地上传缓存命中路径） | 气泡只显示短状态「未送达 / Not delivered」+重试；完整 `你已经被拉黑，消息无法送达。` 显示在 composer 上方 inline alert（`role="alert"` + assertive）；不显示通用「发送失败」；BLOCKED 不降级为 SEND_FAILED；composer 仍可用（不永久锁死）；可再次发送/重试；图片/语音同样只一个失败气泡，不出现 outbox 与持久化行并存 |
| U2 | 被拉黑方重试旧 failed 行（含重载后） | 加载/切换会话时 `blockedSendNotice` 从最新出站 `failureKind='blocked'` 行派生 alert；每次仍 blocked 刷新/保留 blocked alert；解除后再次重试立即成功、清除 alert、消息入会话；重试成功/新发送成功/丢弃失败行/解除本地 block 后按 §6.3 清除或重算；`RetryResult.errorCode` 不丢码，VAULT_LOCKED 只等待不显示失败 |
| U3 | 拉黑方当前页/他端过期页发送 | 优先用 `block_list({localOnly:true})` 的本地事实显示「你已拉黑对方…」专属句；离线/锁后重开/他端刚拉黑未同步时不得误称「你已经被拉黑」；无本地事实或读取失败回退通用被拉黑句且不阻止发送，服务端仍权威判 BLOCKED |
| U4 | 新建会话步骤 1 | 地址查找/继续行为与错误文案不变，不出现拉黑提示 |
| U5 | 新建会话步骤 2 blocked（两条路径） | Err(BLOCKED) → 就地显示 `你已经被拉黑，无法发送建立会话的请求。`（ownBlocked 用必需专属句）；不跳转、不开会话、不读 persisted 行；若内部返回 `status=failed/expired`（非 blocked）才走既有 persisted 逻辑且不用于 blocked；保留地址/文本/clientId；解除后重按发送成功并进入 requested。**返回列表后**按 §5.2 方案 A 保留该出站 failed 行为「可重试的未送达请求会话」：无 accepted/pending 状态、显示短未送达，重进可重试，不视为已发送请求；本人拉黑时由 local_blocks 隐藏 |
| U6 | NewChat 其他错误 | 不存在/非法/网络/会员/限流/过长保持现有文案与跳转逻辑 |
| U7 | Requests 拒绝并拉黑 | 确认文案无 24h；确认后 toast 不变；请求消失；不出现冷却；弹窗沿用 `useDialogFocus`（初始焦点 Cancel、Escape/系统返回关闭并回焦、Tab trap、提交中焦点留 Cancel、失败就地 `role="alert"`） |
| U8 | Blocked Accounts 解除 | 无 24h note/小时 toast；解除即时 toast；页面列表移除；无 `unblockedHours` 调用；`blocked.note` 仅在列表底部单次展示（移除每卡 tiny），ready 与 empty 显示、loading/error 不显示；**存在未决 marker/保护锁时该项仍显示在列表（block_list 返回保护项），可重试解除；此项解除不显示成功 Toast，直至完整同步通过** |
| U9 | Chat 拉黑提示/解除（Rhea I3） | 拉黑后会话从主列表隐藏、composer 锁定；若仍停留或从陈旧入口进入，沿用内核 effective relation：入站消息/未读/摘要预览暂不可读，只可能显示本人出站内容，**hifi B1/B2 不得再画对方入站气泡**；解除后立即恢复 accepted 双向历史与发送、纯入站 accepted 同样恢复，无 24h toast；**未决 marker 全量同步失败/取消/限流时保持拉黑态与提示、不发成功 Toast；active block 仍在且同步确认 accepted 时仅清 marker、保留保护锁（Rhea ①）** |
| U10 | 法律/社区条款（4 处） | 24h 表述全部替换为即时恢复/双向无法送达：`packages/ui/src/i18n.ts` `onboarding.docs.community.blocks[0]` en 1177 / zh 2236（Onboarding 社区准则）、`settings.docs.communityReporting.blocks[0]` en 1801 / zh 2834（Settings 社区准则与举报），en×2 + zh×2 共四处均改，无残留 |
| U11 | rejected 旧会话（请求未送达） | 不永久锁 composer；顶部提示锁定「消息未送达，可重新发送。」；点击发送在仍被拉黑时收到 blocked 文案，解除后成功创建新请求；本地拉黑生效后待处理旧会话/消息清理，不复活 |
| U12 | demo / devCoreClient | demo 解除不再造 cooldown；demo 可演示 blocked 文案与 NewChat 错误态 |
| U13 | 弹窗与失败提示可访问性 | 拉黑/拒绝确认默认焦点 Cancel、Escape 关闭回焦、Tab trap、提交中焦点留 Cancel、失败弹窗内 `role="alert"`；A1–A3/B2/B3 失败句 `role="alert"` + assertive（A3 不得用 polite）；C2 输入 `aria-invalid` + `aria-describedby` 指向错误；D1/D2 行内解除/正在解除按钮 aria-label 含昵称与短地址（无昵称时至少含短地址） |
| U14 | 真实视口、键盘与平台触控（bob 建议 11 + Rhea 建议 3） | 不以桌面设备框的 `@media(max-width:460px)` 缩小效果代替真机验收：真实 390px 宽、明暗主题、长中英文、输入法弹起、安全区/键盘避让、Android 48dp 触控通过；具备正确 role/aria 关联与焦点管理。**读屏专项（含 TalkBack/VoiceOver 朗读）不作为本次验收项**，沿用现行「不做 VoiceOver 专项」口径；如主 PM 另行批准再单独安排。复用 `styles.css`/`ChatScreen.tsx`/`KeelApp.tsx` 现有键盘与安全区规则及 `useDialogFocus`；无横向滚动、发送按钮/错误 alert 不被键盘永久遮挡 |

### 7.4 UI 测试级别（bob 建议 12）

`packages/ui` 当前测试能力以 `node --test test/*.test.ts` 的纯函数和源码/文案扫描为主，没有 jsdom/testing-library；不得把源码正则通过表述为交互已验证。实现时按下列级别补测试：

| 范围 | 自动化级别 | 必须另做的浏览器/设备验收 |
| --- | --- | --- |
| U1/U2/U3/U11 | 将 blocked 文案选择、`blockedSendNotice` 派生/清除、`outboxBubbleModel` 短状态、`RetryResult` 映射抽成纯函数并做 node 行为测试；覆盖重载后持久化 blocked 行、最新出站切换、重试成功、VAULT_LOCKED、媒体 mediaId 关联 | 加载/切换会话、刷新、重试、图片/语音单气泡、alert role/assertive 语义 |
| U4/U5/U6 | 抽出 NewChat 发送结果 helper（`BLOCKED` 优先、非 blocked failed/expired 才 persisted 探测、错误文案选择）做 node 测试；可补源码断言防止 catch 吞没错误；若引入轻量 DOM 夹具须由主 PM 批准共享测试依赖，不在本批擅自加 | 两路径、就地错误、不跳转、保留输入、其他错误回归 |
| U7/U8/U10/U12 | i18n/源码扫描、demo store 纯逻辑测试；核对四处法律 key、无 `unblockedHours`/cooldown 调用、note 仅底部且 ready/empty 显示 | 弹窗焦点/Esc/Tab trap/提交中状态、列表 loading/empty/error、Toast |
| U9/U13/U14 | 关系/notice 纯函数与内核 K10/K11 覆盖状态；UI 部分不虚构 DOM 单测 | 浏览器键盘/焦点/主题/窄屏 + 双端真实 WebView；按 U14 的 390/IME/安全区/48dp/ARIA 语义验收；读屏专项不在本批范围 |

### 7.5 旧测试改写与保留清单（Rhea I5）

原则：只改被新产品口径明确改变的预期；**不得为通过测试弱化「只发一次/无重复行/并发幂等/终态 no-op/network 仍轮询/媒体复用」等原有断言**。实现时先跑定向旧测试，逐项记录“改预期”或“保留并新增”。

| 现有测试/位置 | 处理 |
| --- | --- |
| `server/test/messages.test.ts:495-512`、`messages-media.test.ts:354-388` | **原样保留并新增 S21**：配额耗尽/媒体 id 失效的无 block 重放仍 202；不得反转或删除。只新增 active block 时同 id、同 recipient → blocked 与 recipient 不一致 409 |
| `crates/keel-session/src/messaging/db.rs:1825-1832` 及 v10 升级测试 | **改版本预期到 11**，新增 10→11 两表/旧 blocked 行 + cleanup marker/幂等/回滚；不降低迁移完整性断言 |
| `stage_tests.rs:3171-3270`（reject/block/unblock/cooldown） | **改预期**：无 cooldown、unblock 不删 accepted、block/reject 中性 undelivered；保留幂等、权限与非法输入断言并补 S6–S9 |
| `stage_tests.rs:3324` 起、`:3843-4048`（blocked/rejected 入站隐藏、纯入站会话） | **大部分保留并按 I3 澄清**：本人 block 时入站不可读/列表隐藏，unblock 后 accepted 与纯入站历史恢复；rejected 不再永久锁 composer 的部分改预期 |
| `stage_tests.rs:6380-6441`（relations sync 以 blocked 优先） | **改预期**：accepted 可合并进基础 relations，block 只在 local_blocks；新增未知关系/部分页不得清理（K9/K11） |
| `stage_tests.rs:10124-10144`（NextLogin 保留 blocked relation） | **改存储预期**：断言重新登录后 local_blocks/cleanup marker 保留，而非 `relations.relation='blocked'`；登出保留、整库擦除清空按 K13 新增 |
| `packages/ui/test/chats.test.ts:157-168` | **改预期**：rejected 解锁并使用新 `notDeliveredNotice`；blocked/未过期 requested 仍锁定；新增 none + blocked-failed 出站行的可重试会话 |
| `packages/ui/test/outboxWiring.test.ts:137-160` 及所有 `retry()` boolean mock | **改接口/mock 到 RetryResult**：BLOCKED 不写通用 `sendFailed`、不匹配旧降级分支；VAULT_LOCKED 只 waiting；保留非 blocked 错误、只发一次、重试成功与终态 no-op 断言 |
| `packages/ui/test/blockedRowLayout.test.ts:45,96-99` | **改新设计预期**：触控高度 44（替代 36px）、aria-label 含昵称+短地址、note 仅列表底部且 ready/empty 显示；不是放宽可访问性要求 |
| 消息读取/契约测试 | **新增而非替换**：MESSAGE_COLUMNS/StoredMessage/read 映射、failureKind 四态、TS/Rust 缺省兼容、`block_list` request 省略/true/false 序列化与双端透传 |
| `server/src/relationships.ts`（`expiredPendingPairReceiptsStatement`、`rejectExpiredPendingPairReceiptsStatement`、`handleRejectRequest`、`toRelation`） | **改+补**：pending 清理统一 undelivered 并按实际插入行推送（S6/S22）；reject 先 accepted 再 active 幂等（S7/S15）；relations 优先级 accepted > requestedIn > requestedOut > rejected（S23/K11）；保留幂等/权限/非法输入断言 |
| 内核 relations 分页与 block 清理测试（`relationsSync.ts`/stage tests） | **新增**：UI `runRelationPages` 5 页截断不清 marker、不把缺席当 none；内核 full-sync 页失败/429/取消/失锁/新 marker/前后快照变化/成功清 marker（K9/K11）；不弱化既有部分页/幂等断言 |

## 8. 文档与文案改动清单（实现/评审后统一更新）

| 文件 | 需改内容 |
| --- | --- |
| `docs/product/requirements.md` | §2.3（约 74/78 行）：拒绝即拉黑、解除后立即恢复、无 24h；Q8（229/236）：重新请求规则；§10.3（303-308）：拉黑保留 accepted 历史、隐藏/通知、专属 blocked 提示、即时解除；335 行审核备注去掉 24h；状态记录更新 |
| `docs/product/profile-preset.md` | 59 行「拉黑（24h 冷却）」→ 即时生效无冷却（保持与举报/拉黑范围一致） |
| `docs/tech/requirements.md` | §2.4.3 发送步骤（**早期 dedup 仅对同 recipient 命中补 block 检查；新 id 在存在性后、收件人限流/请求配额前检查**、专属错误、媒体上传检查）、§2.5.3 拉黑/解除、错误表/取消冷却相关处（348/368/372/528/572/762/780/791 等 D3/D14 条目）按新设计改写 |
| `docs/contract/messaging-v1-draft.md` | v13 变更记录；§2 错误表/映射（403 blocked / 客户端 BLOCKED，23→24）；移除 cooldown；§6.1 发送/重试顺序与幂等（Rhea B1 收窄：保留早期 dedup 与未 blocked 原响应，只在同 recipient 命中返回前补 block）；§10 关系/block/unblock/relations 语义（`toRelation` accepted > requestedIn > requestedOut > rejected；reject 先 accepted 再 active 幂等；block 不推 relation 事件但中性 undelivered 仅按插入行推送；`block_list` 本地响应含保护项）、DTO 去 cooldownUntil、`block_list({localOnly?})`、媒体上传拉黑 |
| 契约 parity / smoke（Rhea I4） | `packages/contracts/scripts/check-contracts.mjs:78/82` 固定 v12/23 → 13/24；`server/test/smoke.test.ts:71-88` 服务端冻结错误码加 `blocked`；`crates/keel-contracts/src/lib.rs:56/69` 版本/数量断言同步；`packages/contracts/src/errors.ts`、`crates/keel-contracts/src/error.rs` 与 TS `messaging.ts`/Rust DTO 同步 |
| 双端命令 / demo（Rhea I4） | `client/ios/src-tauri/src/commands.rs:644-648`、`client/android/src-tauri/src/commands.rs:731-735` 的无参 `block_list()` 改为可选 request；两端 `core.rs`/`core.ts` 同步；`packages/ui/src/types.ts:226` `blockList(request?)`、`devCoreClient.ts`、demo store 支持 `{localOnly:true}`（demo 直接读本地 blocked 状态、不触网）；无平台错误码白名单 |
| `docs/contract/ipc-matrix.md` | block 相关命令/错误码行（约 204/268 行）、错误码枚举、CONTRACT_VERSION/契约摘要同步 v13 |
| `docs/contract/v3-draft.md` | 147/217/391 等旧 block/cooldown/forbidden 描述同步或标注由 messaging v13 取代 |
| `docs/tech/phase4-matrix.md` | 契约版本/错误码数量/关系矩阵相关行（若有）同步 v13/24 |
| `docs/design/ui.md` | **设计基线同步（P1-2）**：随实现/文档批更新（本设计批不改此文件）。须清除旧口径行：`:195`「拉黑可在设置解除，但有 24 小时冷却」；`:227` 旧 Unblocked 24h/冷却由服务端执行；`:550` 旧 Block 确认正文与旧 Toast；`:551` 旧 Unblock Toast/`blocked.unblockedHours`；`:689`「不确认，Toast 说明 24 小时冷却」；`:1075` 审核备注「拉黑 24 小时冷却」。改为即时解除、无冷却、双向无法送达、专属 blocked 文案，并以 `block-unblock-*` 新稿为准 |
| `docs/design/prototype.md` | **设计基线同步（P1-2）**：随实现/文档批更新（本设计批不改此文件）。须清除旧口径行：`:209` 拒绝即默认拉黑后 24h 冷却；`:229`/`:231` 流程图 toast 24h 冷却；`:243` 旧 Unblocked 24h/冷却说明；`:339` 审核笔记拉黑 24h 冷却；`:498` 会话菜单解除 24h 冷却 toast。改为即时解除、无冷却、双向无法送达、专属 blocked 文案，并以 `block-unblock-*` 新稿为准 |
| `packages/ui/src/i18n.ts`（文案实现清单） | 法律/社区条款共 **4 处**：`onboarding.docs.community.blocks[0]` en 约 1177 / zh 约 2236；`settings.docs.communityReporting.blocks[0]` en 约 1801 / zh 约 2834。全部替换为 UI Brief §G 新句；另按 Brief §H 改/删 block 文案 key（`blocked.unblockedHours` 类型与调用一并删除；新增 blocked 发送/新建会话文案为必需） |
| `docs/acceptance/final-acceptance-plan.md` | 评审通过、实现完成后追加本次拉黑/解除验收项（本设计阶段不改验收单） |
| `docs/design/block-unblock-ui-brief-20261224.md` | Steven 文案/页面修改清单（本设计修订版产出；含 4 处法律位置、基线同步说明、空态 note 定案） |
| 代码内契约注释 | `server/src/errors.ts` 顶部「一律 forbidden 不区分」、`relationships.ts` 顶部 24h 注释、`config.ts` 常量、`packages/ui/src/i18n.ts` 注释、`db.rs` relations 旧列注释等实现时同步清理 |

## 9. 隐私、反探测与风险边界

- **用户已确认的暴露**：向被拉黑方返回专属 `BLOCKED`，允许其通过发送得知被拉黑。新增泄露面仅限「该地址已拉黑我」这一关系；未注册地址仍 `forbidden`、目录接口不变、block/unblock 不推送给被拉黑方、pending 清理回执保持中性 `undelivered`（不含拉黑原因）。其他错误绝不伪装成 blocked。
- **反探测**：新 id 的发件人限流在 block 检查前执行，被拉黑者无法靠无限新 id blocked 响应探测；收件人存在性在 block 前检查，未注册地址不返回 blocked；已有 id 的早期 dedup 仅对相同 `(from,id,recipient)` 补 block，且原查询本就存在，不提供按任意地址探测的新入口。block 对任意地址 200 保持原行为。错误体不携带 blocker/blocked 方向、时间戳、blockedAt。
- **隐私日志**：服务端只记录 requestId/状态码；不记录 peer 地址、内容、密钥、blocked 方向；客户端日志只含错误码，不打印地址/文本。Android/iOS 的 `TransportError`/桥接层只透传错误码，不把服务端 `message`、地址、密钥或消息 ID 展示给 UI 或写入日志；UI 使用本地定稿通用/方向化文案（bob 建议 15）。测试/评审扫日志输出。
- **协议不兼容**：v12 客户端不识别 `blocked` 会按未知码 → INTERNAL；v12 服务端不返回 blocked。已知未发布，两端必须同版本升级，不做双版本兼容/灰度混跑；若需灰度须先确认无旧客户端。
- **去重内新增 block 检查的影响**：active block 时重发一个 block 前已被服务端接受且 recipient 一致的 id，在早期 dedup 返回前变为 `blocked` 而非 `202`；这是「生效期间一律拒绝/重试明确提示」的直接结果。无 active block 的重放仍保持原 202/409/终态、媒体不重校验与配额行为；recipient 不一致仍 409。被拉黑方不会从 blocked 响应得知该旧消息是否已到达。S21 与既有两条幂等测试显式覆盖。
- **本地失败行与会话列表（Rhea I2）**：发送被 blocked 时本地保留 failed 行（服务端无行）。NewChat 失败后停留步骤 2，不因本地行跳转；若用户返回列表，按 §5.2 方案 A，该出站 failed 行使 peer 作为「可重试的未送达请求会话」保留（现有 SQL 本来即包含出站 peer），不是 accepted 正常会话，也不显示 pending；从列表重进可复用同一行重试，删除会话按既有本地删除。本人拉黑时 local_blocks 隐藏该会话。
- **媒体孤儿**：上传与 block 的极小竞态可能留下 R2 `media_objects`/对象；由既有生命周期/定时清理兜底；不产生消息行/推送。
- **pending 清理回执推送**：block/reject 清理既有 pending 请求时**不向被拉黑方推 block/relation 事件**；仅对实际插入的幂等中性 `undelivered` 回执向请求方推送（含双向 pending，不暴露拉黑原因，不覆盖 delivered/terminal），重复 active block/reject 不重复清理或推送。三个 SQL 入口统一（`expiredPendingPairReceiptsStatement`/`rejectExpiredPendingPairReceiptsStatement`/`receipts.ts`），自然过期 `expired` 保持。
- **本地清理证据与保护锁（v4 新增）**：本地 relations 缓存 `requested`/`rejected` 或 UI 请求卡不能证明服务端未 accepted；仅 `request_reject` 成功或 active block 前后稳定且完整 relations 快照为 none/rejected 才清理旧 pending。未决 marker 期间 `local_blocks` 作为保护锁保留、block_list/localOnly 返回保护项，仍显示在已拉黑列表；完整同步失败/429/取消/失锁/前后快照不一致不删除内容、不清 marker、不解除、不发成功 Toast。不依赖时钟/`since`；解除后新 requested 永不被当旧 pending 清理。
- **历史与隐藏**：拉黑方 hidden 仅由 `local_blocks` 控制，不删 accepted/历史/媒体；解除后完整恢复。被拉黑方始终可见历史；其消息失败只影响当条发送。该保证适用于 v13 新逻辑仍持有 accepted 基础关系的 pair；升级前已被旧逻辑删除关系/本地会话的 pair 按 §5.1 第 6 条作为历史数据限制处理，不伪造恢复。
- **`cooldown_until` 惰性列**：保留字段属技术债；已在读写路径禁用并置 NULL。后续清理需单独评估 D1 迁移窗口。
- **`rejected` 语义变化**：旧版本可能把 rejected 当永久拒绝；v13 中仅表示上次首条请求未送达、可重发。已只读核对：`RequestsScreen` 的卡片来自待处理入站请求，拒绝/拉黑成功后即移除该 peer，不把 `rejected` 作为另一类请求卡；`rejected` 的主要展示是 `chats.ts` 的 `chatNoticeState` 与 composer 锁定。实现仍需回归会话列表/消息列表对 rejected 的过滤，且不得恢复永久锁。
- **跨设备/离线**：被拉黑方离线期间对方拉黑又解除，其重试直接成功，无感知；拉黑方设备离线时本地 block 仍生效，联网后 `block_list` 校准；离线由对方解除后，拉黑方本地仍隐藏/锁定，直到联网同步 `/v1/block`（可接受：离线无法获取权威状态）。解除 action 需服务端成功且（若有 cleanup marker）关系同步确认后才清本地保护锁；正常无 marker 路径仍是一次在线请求后立即恢复。

## 10. 评审确认项与当前定案（Vera + david + bob + Rhea / 主 PM）

1. **契约版本（已锁定）**：升 v13、错误码 24（服务端 `blocked` / 客户端 `Blocked` 序列化 `"BLOCKED"`）；命令 67/事件 14/WS 关闭码 10/WS error 6 不变。服务端、契约、内核、UI 全同步；禁止 v12/v13 混跑；v12 客户端收到未知码按失败关闭 `INTERNAL`，不猜测为 blocked。
2. **DTO 增补（已锁定）**：`Message.failureKind?: "network"|"terminal"|"blocked"` 为本地 DTO 字段（`packages/contracts/src/messaging.ts` + `crates/keel-contracts`），**服务端不产生、不序列化**；旧行/非失败行省略；打通内核 `MESSAGE_COLUMNS`/`StoredMessage`/`read`/DTO 构造；TS `@keel/contracts` 与 Rust `keel-contracts` 双向解析测试兼容（缺省不影响旧行）。
3. **文案方向（已锁定）**：客户端按本地 `ownBlocked` **必须**区分：`true` 用「你已拉黑对方…」专属句（`chat.blockedSendOwn` / `newChat.blockedOwn` 必需，仅 key 名可调整）；`false`（被拉黑方/未同步）保留用户原句「你已经被拉黑…」；本地 ownBlocked 过期时回退 blocked 失败展示，服务端永不返回方向。
4. **去重内补 block 检查，而非整体提前（Rhea B1 + 主 PM 收窄，取代此前「block 先于 dedup」）**：保留早期 `(from,id)` 快路径及顺序。recipient 不一致仍原 409；recipient 一致且原本可 202/终态时，仅在返回前查双向 active block：blocked → `403 blocked`，无 block → 原 202/终态，不重校验会员/媒体/限流/存在性、不新增配额消耗。新 id 保持现有会员/媒体/发件人限流/存在性顺序，block 位于存在性后、收件人限流与请求配额前。active block 时 block 前已接受的同 id 重发仍 blocked；未 blocked 的过期/配额耗尽/媒体 id 失效重放保持原响应。既有两条幂等测试不得弱化（S21）。
5. **pending 清理回执（已锁定）**：block/reject 统一写中性 `undelivered`（不再 `expired`），不覆盖已 delivered/terminal 回执，不含原因/方向；block 与 reject 同路径都推送；重复 active block/reject 幂等不重复清理/推送；覆盖 blocker 自己也是 requester 的方向。
6. **同 clientId 重发 failed 行（已锁定）**：仅 `failed` 行复用重投，其他状态继续短路；重投前重置 `failure_kind`，复用同一 row/id 与 `client_id_map`，不新增行；并发同 clientId 由本地状态/事务与服务端 `(from,id)` 去重保证不产生重复消息。成功返回 sent，blocked/失败返回 Err(BLOCKED) 等；解除后立即成功；sendQueue/retryPersisted/NewChat 不把 BLOCKED 降级 `SEND_FAILED`，不出现 `Ok(failed)` 的 blocked 响应；NewChat 不重复建行（bob 建议 14）。
7. **`rejected` 解锁 composer（已锁定）**：仅 effective blocked 与未过期 requested 锁定；`rejected` 可重发，中性提示锁定「消息未送达，可重新发送。/ Not delivered. You can send it again.」；block 生效时清理非 accepted pending，不复活旧请求；U11 覆盖。
8. **`cooldown_until` 列（已锁定）**：保留惰性列，读写禁用并写 NULL；schema 注释标明 deprecated；检查无遗留读写/返回 `cooldownUntil`。
9. **accept/block 竞态（已锁定）**：block 先提交时 accept 返回 `404 not_found`（不泄露方向、不创建 accepted）；accept 批内必须加 active block 守卫，双时序测试 S15。
10. **检查优先级与限流副作用（v4 修正）**：新 id 的会员/媒体检查、发件人限流在 block 前，收件人存在性在 block 前；收件人入站限流在 block 之后、关系门禁/请求配额前；被拉黑方重试**新 id** 消耗发件人限流。正常 blocked 新 id 在第 7 步返回、不进入第 8 步，因此不扣收件桶、在请求配额前拦截；block 竞态下不落 messages/requests/receipts，发件人限流、请求日/周配额与**第 8 步收件人入站限流**均可能作为独立 batch 已扣，按实际如实断言（S14，方案 a）。早期 dedup 命中保持原行为，不重新消耗发件人/请求/收件配额（Rhea B1）。
11. **本地清理证据与完整同步（v4 新增锁定）**：仅 `request_reject` 成功，或 active block 前后同 `blockedAt` 且完整 relations 快照（`next` 为空）为 none/rejected，才允许 `purge_unaccepted_pending`。本地 requested/rejected/无 relations 行/部分页/UI 5 页截断均不作证据。完整同步快照按 `(peer, marker_id)` 冻结，新/重建 marker 留到下一轮；任意页失败/429/取消/失锁/前后快照变化整轮中止、保留保护锁+marker 并返回可重试错误；`block_remove` 有 marker 先同步后 DELETE，失败不 DELETE。accepted/requested 永不清理；active block 仍在且同步 accepted 只清 marker 留 local_blocks；解除后新 requested 保留。`block_list`/`localOnly` 返回保护项；不再使用 `since`。
12. **`RetryResult` 与告警“最新”排序（v4 新增锁定）**：`retry`/`retryPersisted` 返回 `{ok,errorCode,waiting}`，no-op/离线 probe/无 clientId/`VAULT_LOCKED`/`MEMBERSHIP_REQUIRED`/`BLOCKED`/其他失败按 §6.3 表；`MEMBERSHIP_REQUIRED` 由既有 paywall 处理且不二次显示失败。`blockedSendNotice` 先按 clientId/rowId/messageId/mediaId 合并同一 attempt，再按 `(timestamp,sourceRank,order,id)` 选最新，不能跨 `localSeq` 与 `seq` 直接比较；最新非 blocked 动作错误优先。

## 11. 评审意见回填（2026-12-24）

### 11.1 Vera 只读设计评审（FAIL → 修订）

| 编号 | 意见摘要 | 处置 | 修订位置与理由 |
| --- | --- | --- | --- |
| P1-1 | 法律/社区条款中文实为两处（2236/2834），共 en×2+zh×2=4 处，非三处 | **采纳** | 技术稿 §7.3 U10 显式列四个 key/行号、§8 增加 `i18n.ts` 行；UI Brief §G/§H 改为四处并列 key+行号；高保真 md/HTML 全部同步（Steven 修订）。理由：避免漏改 Onboarding 中文 2236 的旧 24h 句 |
| P1-2 | 设计基线 `docs/design/ui.md`（195/227/550-551/689/1075）与 `docs/design/prototype.md`（209/229/231/243/339/498）仍留旧 24h/文案，§8 未列 | **采纳（登记同步）** | 技术稿 §8 新增两行逐行号同步项，明确随实现/文档批更新且以 `block-unblock-*` 新稿为准；UI Brief 与高保真 md 注明两基线待同步；本设计评审批不改既有基线文件，避免扩大评审范围。实现/文档批必须按 §8 清理，禁止留下旧设计稿 |
| P2-1 | `blocked.note` 底部单次展示未锁定；不可能与每卡 tiny 并存；空态未定 | **采纳（锁定）** | Brief §D：移除每卡 tiny，改列表底部单次展示；定案 ready 与 empty 都显示 note-card，loading/error 不显示；技术稿 U8、hifi md/HTML 同步。理由：长句逐卡重复且占高，空态保留说明不影响理解 |
| P2-2 | `blocked.blockedToast` 留旧单向备选未锁定 | **采纳（锁定）** | 锁定「已拉黑。双方的消息都无法送达。/ Blocked. Neither of you can message the other.」，删旧备选与「推荐」标签；Brief §F/§H、hifi md/HTML 同步。理由：与双向拒发模型一致，旧句单向矛盾 |
| P2-3 | `chat.blockedSendOwn` / `newChat.blockedOwn` 标推荐与 §6.4 强制方向判定矛盾；`notDeliveredNotice` 口径不唯一 | **采纳（锁定）** | 两个 own 文案改必需（仅 key 名可由 union 调整）；`notDeliveredNotice` 锁定新句「消息未送达，可重新发送。」；技术稿 §6.4/§6.5/§3.3、Brief §H、hifi md/HTML 删除推荐/建议标签。理由：否则拉黑方会误见「你已经被拉黑」 |
| P2-4 | 弹窗默认焦点/ Esc/ Tab trap/回焦/提交中焦点/失败 alert 契约未写清，HTML 未演示 | **采纳** | 技术稿新增 §6.6 与 U7/U13；Brief §E/§F 写明复用 `useDialogFocus` 全套契约；高保真 md §4/§8 与 HTML E1 补最小 focus/Esc/回焦/Tab trap 演示、无法模拟处标注简化并由实现复用 `useDialogFocus`，F1 caption 注明默认焦点 Cancel。理由：与既有 ui.md 及共享 UI 一致，危险操作不可默认聚焦确认 |
| P2-5 | A3 持久化失败行 `aria-live="polite"` 与规范冲突 | **采纳** | 高保真 HTML A3 改 `aria-live="assertive"`（与 A1/A2/B2 一致）；技术稿 U13 写明失败句 assertive、不得用 polite。理由：`role=alert` 语义不能被 polite 覆盖 |
| P3-1 | D2 手机框内嵌设计说明卡；D2 禁用按钮缺含短地址 aria-label | **采纳** | 高保真 D2 将「解除失败（保持不变）」移出手机框为 spec card；静态/动态「正在解除…」补含短地址 aria-label（Steven 修订） |
| P3-2 | C2 `#cInput` 缺 `aria-describedby="cError"` | **采纳** | 高保真 C2 补 `aria-describedby="cError"`，与 C3 对齐（Steven 修订） |
| P3-3 | D1 空态 note-card 去留未定 | **采纳** | 与 P2-1 一并定案：空态保留 note-card；Brief/高保真 md/HTML 写明（Steven 修订） |
| P3-4 | F1 默认焦点 Cancel 未注明 | **采纳** | F1 caption 与 hifi md §4 补「默认焦点 Cancel，视觉顺序 primary Block 在前、secondary Cancel 在后」（Steven 修订） |
| P3-5 | hifi md §9 自检/实测表述在修正前不成立 | **采纳** | 高保真 md §9 按四处修正重写，修订后由 Steven 重新实测浏览器/触控/溢出/JS 语法/禁用词并更新证据（Steven 修订） |

### 11.2 david 技术设计评审（FAIL → 修订）

| 编号 | 意见摘要 | 处置 | 修订位置与理由 |
| --- | --- | --- | --- |
| B1 | §4.2 第 10 步/S14/§10.10 限流/配额副作用自相矛盾；`enforceRateLimit` 独立批不可回滚 | **采纳（方案 a 写死）** | §4.2 第 10/11 步、S4/S14、§10.10 统一：不写 messages/requests/receipts、不推进 seq；新 id 发件人限流（第 5 步）必扣，竞态下请求日/周配额可能已扣，作为已知副作用接受；收件人限流在 block 后不消耗对方桶；早期 dedup 命中不重新扣计数。不采用把限流批并入插入批（改动面大且 D1 batch 语义风险高） |
| B2 | 本地 pending 消息/映射清理缺失；block_add/request_reject/block_list 未清 messages/client_id_map/关系，解除后可能复活旧请求内容 | **采纳** | §5.2 新增本地事务规则 `purge_unaccepted_pending`：明确 non-accepted 清理 relations/messages/client_id_map/conversation_prefs/待发本地媒体并 upsert local_blocks；**「无 relations 行」后经 Rhea I1 改为未知，不得直接清理，须写 cleanup marker 等权威同步**；accepted 历史绝不动；block_add/request_reject/block_list/多端发现新 block 都按 proof 执行；undelivered 回执晚到不重写 requested；K9/K10/K12/K13 补测。理由：防止旧 pending 内容复现与陈旧 requested 锁 composer |
| I1 | pending 清理回执实际用 expired 且 block 不推送；需幂等中性 undelivered 并覆盖 double direction | **采纳** | §4.3/§5.2/S6/S7/S9/§10.5 明确：替换为幂等中性 `undelivered`（不覆盖 delivered/terminal），block 与 reject 同路径都 push，重复 active 不重复清理/推送；覆盖 blocker 自己也是 requester 的方向 |
| I2 | 内核必须全程用基础关系判门禁；媒体缓存/幂等重放是捷径 | **采纳** | §2.2/§5.2/§6.2 明确 `message_send` 媒体 accepted 与首条 4 KiB 两处（约 377/405 行）改读基础关系；`media_upload` 本地 own block 先于缓存返回 BLOCKED；远程 block 未同步且缓存完成可返回旧结果但 `message_send` 必 BLOCKED；S16/K15/U1 更新 |
| I3 | 同 clientId failed 重发与 UI BLOCKED 链路未写死；sendQueue/retryPersisted 降级 SEND_FAILED、NewChat catch persisted 探测 | **采纳** | §6.2 明确同 clientId failed 复用重投及返回状态/Err(BLOCKED)；新增 BLOCKED 链路写死于 §6.3：内核发送/重试/上传返回 Err(BLOCKED)、mediaErrorCode 原样透传、retryPersisted/handleResponse 不降级、NewChat 两条路径（Err(BLOCKED) 专属错误；非 blocked failed/expired 才 persisted 探测）；K15/U1/U5 覆盖 |
| I4 | accept 批缺 block 守卫；去重顺序变更回归未覆盖（旧 id 发往已注销等从 202 变 forbidden/invalid） | **采纳；去重部分经 Rhea B1/PM 二次收窄** | accept 批内 `NOT EXISTS active block` + 0 行稳定 404 维持不变。去重首次稿曾把 block/存在性/会员整体提前，Rhea B1 证明会改变未 block 重放的 202；最终改为保留早期 dedup，仅同 recipient 命中返回前补 block，未 block 的旧 id 原响应不变。见 §4.2、S21、§10.4 与 §11.4 B1 |
| I5 | 契约/错误码/清理/冷却残留清单落实现与测试；服务端不得下发 failureKind、v12 混跑、清理路径显式补齐 | **采纳** | §6.1/§6.2/§7.2 K1/K7/K13/K15、§8 i18n 行、§10.1/10.2/10.8、§12 实现检查表集中列出；明确 v12 收到未知码 INTERNAL 失败关闭；清理路径需把 local_blocks/relations 加入现有 messages/media 清理函数 |
| S1 | 多设备 local_blocks 校准补陈旧 requested/rejected 清理 | **采纳；未知关系按 Rhea I1 保护** | §3.4/§5.2 block_list/relations_sync 规则：新 active block 时，明确 requested/rejected 或完整权威 none 才清理陈旧 pending 关系/消息；无 relations 行先写 cleanup marker、不删历史；服务端无 pending（完整同步确认）时不保留锁定；K9/K11 覆盖 |
| S2 | 媒体上传竞态明确 R2 key 归属、失败删除路径与 S16 断言 | **采纳** | §3.5 第 3 条明确 owner/uploadId 归属、守卫失败删刚写对象、断言无 media_objects 行；S16 分服务端/内核缓存断言 |
| S3 | block_add 网络成功本地事务失败定义返回/校准 | **采纳** | §5.2 block_add/block_remove：本地失败返回错误不宣称成功，可重试幂等或由下次 block_list 校准；K9 记测试 |

**david §10 十项意见逐条**：1 采纳（v13/24 全同步、不同混跑、未知码 INTERNAL）；2 采纳（Message.failureKind 本地 DTO、服务端不产生/不序列化、旧行省略、TS/Rust 双向兼容）；3 采纳（ownBlocked 必需专属句，被拉黑方原句，本地过期回退 blocked、不暴露方向）；4 首次采纳「block 先于去重」，**已按 Rhea B1/PM 收窄为早期 dedup 命中分支内补 block**（见 §11.4）；5 采纳（中性 undelivered 推送、不覆盖 delivered/terminal、不含原因方向）；6 采纳（同 clientId failed 复用重投、不新增行、`client_id_map` 复用、不降级 SEND_FAILED）；7 采纳（rejected 解锁、仅锁 effective blocked 与未过期 requested、中性提示、U11）；8 采纳（保留惰性列禁用读写置 NULL、schema 注释与检查）；9 采纳（accept 维持 404、批内守卫、双时序）；10 采纳（会员/发件人限流在 block 前，按 B1 方案 a 统一副作用，收件人限流在 block 后）。

### 11.3 bob Android / 共享 UI / 平台桥评审（FAIL → 修订）

| 编号 | 意见摘要 | 处置 | 修订位置与理由 |
| --- | --- | --- | --- |
| 重要 1 | `ownBlocked` 缺离线/本地事实源；`conversation_list` 隐藏拉黑会话、联网 `block_list` 离线失败，NewChat 无本地状态，可能误用方向文案 | **采纳** | §5.2/§6.4 新增 `block_list({localOnly:true})`：只读 `local_blocks`、离线可用、command 数不变；ChatScreen/NewChat 必须先/同时使用，联网成功再校准；无本地事实或读取失败回退通用被拉黑句且不清空已有状态、不阻止发送；U3/K9 覆盖。理由：方向文案只能来自本人本地 block 事实，不能由服务端 BLOCKED 反推 |
| 重要 2 | §6.3 的「完整句进气泡 label/statusLabel」与 Brief/hifi「短气泡 + composer 上方 alert」冲突；刷新后持久化失败行不派生 alert | **采纳（统一呈现）** | §6.3 重写为气泡仅「未送达」+重试，完整 blocked 句进 inline alert；新增纯函数 `blockedSendNotice` 及加载/切换、最新出站、清除/重算规则；`failureKind` 持久化来源、assertive；U1/U2/U13 同步。理由：状态行宽度窄，完整句需要稳定可读的页内位置，且重载后必须恢复 |
| 重要 3 | `retry()`/`retryPersisted()` 只回 bool，ChatScreen catch 丢错误码，BLOCKED 会退化为通用 sendFailed；VAULT_LOCKED 语义未定 | **采纳** | §6.3/U2 定 `RetryResult={ok,errorCode,waiting}`；成功、BLOCKED/其他失败、VAULT_LOCKED→waiting+soft-lock 三态分别处理；retryPersisted 不吞码、不写 SEND_FAILED；K15/U2 覆盖。理由：UI 必须凭 errorCode 选择 blocked 文案，等待解锁不应显示失败 |
| 重要 4 | 媒体上传成功后 message_send BLOCKED 时适配器不回 mediaId，outbox 无法关联内核 failed 行，可能双气泡/重复上传；§3.5 高估缓存复用 | **采纳** | §3.5/§6.3 新增 `onUploaded({uploadId,mediaId})` 或 typed error 携带 mediaId；队列保存 uploadId/mediaId，供 findFailedRow/syncMessages 去重；解除后 rowId→`message_retry` 或同 uploadId 内核缓存复用；S16/K15/U1/U2 补图片/语音断言。不要求额外改动服务端错误体 |
| 重要 5 | `relation_of` 同时叠加 local_blocks 后，messages/conversations 多个内部调用点可能被误锁或改变请求迁移，未审全 | **采纳** | §6.2 拆 `base_relation_of` 与 `effective_relation_of`，逐一列出 messages.rs 377/405/548/593/696/1257/1295 与 conversations.rs 415 的归属；发送/媒体/首条上限/状态迁移用基础关系，消息可读性/peer 摘要用有效关系，会话列表直接 SQL 过滤；K10/K11/K15 覆盖 |
| 重要 6 | §5.3/K13「logout 清 local_blocks」与现有显式登出/4403/4409 保留 messages.db 的策略冲突 | **采纳（修正）** | §5.3/K13/§12 统一：显式登出与会话失效保留 `local_blocks`/`relations`；只有 `erase_local_data`、删账号本地擦除、server delete done、胁迫 wipe、整库删除/清库重建清除；卸载重装为新库、导入拒绝覆盖已存在库。理由：不改变既有登出数据保留承诺，避免同账号再登录丢失拉黑事实 |
| 建议 7 | schema 10→11 不能依赖现有通配迁移；需显式事务迁移并改 rows/blocks/requests 写入 | **采纳** | §5.1/§12 明确 `SCHEMA_VERSION=11`、显式 10→11、创建表、迁移旧 blocked 行后删旧关系、保留旧列并置 NULL、新装含表；K8 覆盖重复迁移/回滚；实现检查表列 rows.rs/blocks.rs/requests.rs |
| 建议 8 | `code_error("blocked")` 与 `http.rs logged_error_code` 白名单缺失会落 INTERNAL；`status_error(403)` 不得猜 blocked | **采纳** | §6.1/§12 明确两处映射及 `status_error(403)=>Forbidden`；K2/K14 覆盖。理由：既保证错误码到达 UI，也避免把无 code 的 403 误报为拉黑 |
| 建议 9 | Android `core.ts` 直接 invoke/serde 透传、无错误码白名单；§6.1「双端壳错误码集合」不准确 | **采纳（修正表述）** | §6.1/§7.1 K1/K14/§12 改为契约枚举 `keel-contracts/src/error.rs`、`packages/contracts/src/errors.ts` 等实际清单；Android 核对 serde 透传即可，不新增平台白名单 |
| 建议 10 | 旧 24h/cooldown 清理还涉及 i18n 四法律位置、ChatScreen/BlockedAccounts、devCoreClient、每卡 note | **采纳** | §7.3 U7–U12、§8、§12 逐项登记：en 1177/1801、zh 2236/2834；ChatScreen 1777–1781、BlockedAccounts 199–215/321、devCoreClient 1510–1521、`unblockedHours` 类型/调用；note 移列表底部且 ready/empty 显示 |
| 建议 11 | 390×844 桌面设备框不是真实 390 应用布局，未覆盖 Android IME/安全区；实现须按真实视口验收 | **采纳；读屏范围按 Rhea 建议 3 收窄** | 新增 U14 与 §7.4：真实 390 宽、明暗、长文案、IME、安全区、Android 48dp、正确 role/aria 与焦点；读屏专项（TalkBack/VoiceOver 朗读）依现行产品口径不作为本批验收。复用 styles.css/ChatScreen/KeelApp 现有键盘规则与 useDialogFocus；高保真只作视觉/交互稿，不替代设备验收 |
| 建议 12 | `packages/ui` 无 jsdom/testing-library；需明确每条 U 的测试级别，避免把源码扫描当交互验证 | **采纳** | 新增 §7.4，逐组规定 node 纯函数/源码扫描/demo store 与必须另行进行的浏览器/设备验收；NewChat helper、alert 派生、RetryResult、文案选择抽纯函数；aria/busy/刷新/键盘/主题/真实 IME 不虚构单测覆盖 |
| 建议 13 | `chats.ts` 现对 blocked 与 rejected 都锁 composer；需仅 blocked+未过期 requested，核对 `mark_request_if_new` | **采纳** | §6.5 标明 `chats.ts` 约 287–310 与 `messages.rs` 约 541–557：rejected 解锁、中性提示，None/Rejected 可在首条成功后置 requested；U11/K10/K11 覆盖 |
| 建议 14 | §10 #2 需写 `packages/contracts/src/messaging.ts` 路径、仅本地 DTO、重试/新行清零；#3 依赖本地事实；#6 仅 failed 重投、重置 failure_kind、并发幂等；#7 放开 rejected | **采纳** | §4.3/§6.2/§10.2/§10.3/§10.6/§10.7 已补：TS/Rust DTO 路径、服务端不下发、旧行省略、重试/新行清零；localOnly 事实源；仅 failed 重投与并发去重；rejected 解锁；K4/K5/U2 覆盖 |
| 建议 15 | Android TransportError 只透传错误码、不展示服务端 message；继续保持日志只记 code | **采纳（保持并加验收）** | §9 补充 iOS/Android 同样只透传 code，不把服务端 message/地址/密钥/消息 ID 给 UI 或日志；S19/K14 继续检查。无新增产品行为 |

### 11.4 Rhea 设计评审 + 主 PM B1 收窄决定（FAIL → v3 修订）

| 编号 | 意见/决定摘要 | 处置 | 修订位置与理由 |
| --- | --- | --- | --- |
| B1 | 「所有前置检查先于 dedup」会让未 block 的配额耗尽/媒体失效重放改变 202，超出「其他错误面不变」；主 PM 拍板收窄 | **采纳收窄（覆盖 david I4 首次口径）** | §4.2/§9/§10.4/S11/S14/S17/S21/§12：保留早期 `(from,id)` 快路径；recipient 不一致仍 409；同 recipient 命中且原可 202/终态时仅补双向 block，无 block 完全沿用原响应、不重校验/不新增配额；新 id 保持原会员/媒体/限流/存在性顺序，block 在存在性后、收件人限流与请求配额前。既有 `messages.test.ts:495-512`、`messages-media.test.ts:354-388` 不弱化。david I4 回填已注明被二次收窄 |
| I1 | 本地无 relations 行不等于权威 none；后台 block_list 可能误删仍有 accepted 历史的消息 | **采纳（失败关闭）** | §5.1 新增 `block_cleanup_pending`；§5.2 改三态 proof：accepted 保留、明确 requested/rejected/权威 none 才清理、未知只 upsert local_blocks + marker，不删任何内容；完整分页/权威查询覆盖后才确认 none；block_remove/多端校准遇到未决 marker 先同步，失败保留保护性 local_blocks+marker 并返回错误、不宣称已恢复；K8/K9/K11/K13、§5.3、§12 覆盖。request_reject 成功作为权威非 accepted 例外 |
| I2 | `conversation_list` 实际为出站 peer UNION accepted relations，不是从 relations 生成；NewChat blocked-failed 返回列表行为未定 | **采纳；选方案 A（保留重试入口）** | §5.2/§9/U5/K10/§12 按现有 SQL 改写：blocked-failed 出站行保留为「可重试的未送达请求会话」，非 accepted/pending、显示短未送达，重进复用同一行重试；本人拉黑由 local_blocks 隐藏；删除「不应生成正常会话/以 relations 为准」的旧描述。Brief/hifi 同步补该返回列表状态 |
| I3 | 本人拉黑期间 inbound 历史可读性与 hifi B1/B2 双向历史矛盾 | **采纳；保持现有内核行为（方案 1）** | §5.2/§6.2/U9/K10/§12 明确：列表隐藏，陈旧入口中 effective blocked 使入站消息/未读/摘要预览不可读，只可能有本人出站；解除后基础 accepted 恢复完整双向历史。要求 hifi B1/B2 删除对方入站气泡，Brief B 组同步，不改为 accepted 期间可读 |
| I4 | 漏掉 check-contracts、smoke 冻结表、Rust 断言；localOnly 需双端命令/core/types/demo 全链；K14 表述仍写错误码快照 | **采纳** | K14/§6.1/§8/§12 点名 `check-contracts.mjs:78/82`、`smoke.test.ts:71-88`、`keel-contracts/lib.rs:56/69`、iOS/Android commands+core、`types.ts:226`、devCoreClient/demo；K1/K14 增省略/{} /false/true 序列化测试；明确无平台错误码白名单/快照 |
| I5 | K7 未覆盖 MESSAGE_COLUMNS/StoredMessage/read；SCHEMA_VERSION 断言与旧测试改写清单缺失 | **采纳** | K7 写明 `db.rs:644/648-670/695-729` 与 `messages.rs:637-653` 全链及四态映射；K8 写 `db.rs:1825` 版本断言；新增 §7.5 旧测试“改预期/保留并新增”清单，含 stage_tests、chats、outboxWiring、blockedRowLayout；强调不弱化只发一次/无重复行/终态 no-op/network 轮询 |
| 建议 1 | pending 回执还有 `rejectExpiredPendingPairReceiptsStatement` 与 `receipts.ts` 两个入口；自然过期 expired 要保留 | **采纳** | §4.3/S22/§12 明列 `relationships.ts:524-565`（reject 约 889）与 `receipts.ts:192-228`；block/reject 都写幂等 undelivered 并推送，不覆盖 delivered/terminal；`expireRequest` 自然过期仍 expired |
| 建议 2 | blocked alert 与附件/语音等通用 sendError 可能同时出现或旧覆盖新 | **采纳** | §6.3 增第 5 条：最新动作错误优先，非 blocked 新错误存在时暂停派生 blocked alert，同一时刻一个 assertive 区域；transient 清除后重算，并补三类纯函数用例 |
| 建议 3 | U14 的 TalkBack“朗读均通过”超出 2026-12-13 不做读屏专项的现行口径 | **采纳（收窄验收）** | U14/§7.4/§12 改为正确 role/aria、焦点与真实 WebView/IME/安全区/48dp；读屏专项不作为本批验收，除非主 PM 另行批准；Brief/hifi 同步 |
| 建议 4 | Chromium 静态/交互证据不能替代 WKWebView/真机 | **采纳** | U14/§7.4 明确高保真与 Chromium 只证明原型可行，真实 390/IME/安全区/键盘/WKWebView/Android WebView 留实现后设备验收；本会话未构建/未跑设备 |
| 建议 5 | 评审期间文件漂移、hifi MD 内嵌 HTML hash 不一致；需冻结一组最终 hash | **采纳** | 本轮回填后停止非必要文案改动；Steven 只按 Rhea I2/I3/建议 3 做必要 hifi 同步并更新 MD 内 HTML hash；最终由主 PM 记录四个 sha256，复核以该组为准，后续修改发增量 diff |

**Rhea §10 十项逐项**：1 采纳并补 I4 parity/序列化；2 采纳并按 I5 打通读取链；3 采纳，接受未同步时暂时回退通用句，NewChat 用规范化 peer 查询；4 按 B1/PM 收窄；5 采纳并补建议 1 两个 SQL 入口；6 采纳，复用 `message_retry` 的 deleted/expired/not-found/no-op、解密、mediaIds 与重置逻辑，仅 failed 重投，NewChat BLOCKED 跳过 persisted 探测；7 采纳并更新 chats 旧测试；8 采纳，所有 upsert/update 显式 NULL 并清 demo/styles/夹具；9 采纳，0 行稳定 404；10 采纳，正常 blocked 新 id 在请求配额前拦截，竞态副作用按实际断言，早期 dedup 不消耗配额。

### 11.5 david / bob / Rhea v3 delta 复核（v4 修订）

背景：Vera PASS、Rhea PASS（静态）；david FAIL（B2-1/B2-2 阻塞 + 2 重要）；bob FAIL（2 重要 + 3 建议）；Rhea 4 条非阻塞建议（②按必须修复处理）。编号未重排：既有 S1–S22、K1–K15、U1–U14 不变，新增 **S23/K16**。

| 来源/编号 | 意见摘要 | 处置 | 修订位置与理由 |
| --- | --- | --- | --- |
| david B2-1 / bob 重要 1 / Rhea ② | 本地 `relations.requested/rejected` 是滞后缓存，可能服务端已 accepted；A block_add/block_list 按本地 requested 清理会误删已接受历史/媒体/client_id_map/prefs | **采纳（阻塞修复）** | §2.2/§3.4/§5.2 重写清理证明：本地 requested/rejected、请求卡上下文、无 relations 行、部分页均不得清理；仅 `request_reject` 成功（accepted 先 409；批内 NO_ACCEPTED）或 active block 前后同 `blockedAt` + 完整同步 none/rejected 才 purge；其余只 upsert local_blocks + marker 保留全部内容。accepted/requested 保留并清 marker。K9 增「本地 requested + 服务端 accepted，block_add 后历史完整」；Brief/hifi 说明同步 |
| david B2-2 | marker 解析把解除后新 requested 误当旧 pending；`since` 完全未定义/未使用；需要时间/语义规则或仅 active block 判定 | **采纳（阻塞修复）** | 选择不依赖时钟：**移除 `since`**，表改 `(peer, marker_id)`（本机不透明 token）；只有 active block 前后同 `blockedAt` 快照下的 none/rejected 才 purge，`requested` 无论何时都视为当前/新 pending 保留合并+清 marker；服务端 inactive（两次均不 active）时 none/rejected **不 purge**，只更新基础关系/清 marker+保护锁；前后 active 状态变化整轮中止保留保护锁+marker。§4.3 增 `toRelation` accepted > requestedIn > requestedOut > rejected，防历史 rejected 遮盖新 pending；K8/K9/K11/S23 覆盖；无时钟/时区依赖 |
| david 重要 1 | S14「收件人限流不消耗」在 block 检查后、插入前竞态不成立；现 msg_send_recipient 在存在性后、gate 前独立扣减 | **采纳（改为如实口径，不移动限流顺序）** | §4.2 第 7/8/10 步、S14、§10.10：明列第 8 步先收件人入站限流再关系门禁；正常第 7 步命中 blocked 直接返回、不进入第 8 步故不扣收件桶；竞态 block 检查通过后提交时收件桶可能已独立扣减（同发件人限流/请求配额，不可回滚）。不移动限流以免改变非 block 错误面/计数语义。K/S 不写绝对不消耗 |
| david 重要 2 / bob 重要 2 | 完整 relations 同步缺完成条件：单页/UI 5 页截断误解 none；同步中新建 marker 在已翻过页后误清；block_remove 未写全量机制/失败保留 | **采纳（写死可实现协议）** | §5.2 新增 `relations_full_sync_resolve_markers` 内部 helper（不改 IPC/命令数）：从空 cursor 串行翻页直到 `next` 为空；开始时冻结 `(peer, marker_id)` 快照，同步中新建/重建 marker 留到下一轮；任意页失败/429/超时/取消/失锁/epoch 变化/非法 cursor 整轮中止，保留 marker+保护锁并返回可重试错误；前后 `/v1/block` 快照必须一致（均不 active 或 active 同 `blockedAt`），否则整轮中止；最后事务只解析快照内同 `marker_id` 项。`block_remove` 有 marker 先同步后 DELETE，失败不 DELETE、保持拉黑态。普通 `relations_sync`/UI 5 页只合并基础关系、不触 marker。K9/K11 补 5 页截断、同步中新建 marker、block_remove 全量失败保留保护锁、成功清 marker |
| bob 建议 1 | block 接口写「不通知被拉黑方」与中性 undelivered 回执冲突；现实 handleBlock 用 expiredPendingPairReceiptsStatement 无 push | **采纳（修正表述+补入口）** | §3.1/§3.4/§4.3/§9：明确**不推 block/relation 事件给被拉黑方**；批内实际删除的 pending（含反向）插入中性 undelivered 才按实际插入行向请求方推送；重复 active 不重复。实现注意三个入口：`expiredPendingPairReceiptsStatement`（block）、`rejectExpiredPendingPairReceiptsStatement`（reject）、`receipts.ts`；自然过期 expired 保留。S6/S22/§12 同步 |
| bob 建议 2 | request_reject 已 accepted 且已有 active block 时应 409，但现实现先查本方 active 返回 200 | **采纳** | §2.4/§4.3 reject 行与实现注意：**先查 `acceptedRelationshipExists` → 409（即使已有 active block）**；无 accepted 且 active → 200 原 blockedAt；无 accepted 且有 inbound pending → 同 block 清理。S7 增 accepted+active→409，S15/K12 覆盖 |
| bob 建议 3 | RetryResult 未覆盖 no-op/离线 probe/无 clientId/MEMBERSHIP_REQUIRED；blockedSendNotice「最新」比较键/ tie-break 未定义 | **采纳** | §6.3 新增完整 RetryResult 结果表（no-op→ok:true；离线 probe→NETWORK ok:false；无 clientId→INTERNAL ok:false；VAULT_LOCKED→ok:true,waiting:true；MEMBERSHIP_REQUIRED→移除+paywall 回调且 ok:true 不二次失败；BLOCKED/其他键明码；await 中移除 no-op）及 ChatScreen 映射；`blockedSendNotice` 先按 messageId/rowId/clientId/mediaId 合并 attempt，再按 `(timestamp,sourceRank,order,id)` 降序 tie-break，不跨 localSeq/seq 比较；K16 覆盖。§10.12 |
| Rhea ① | 「清除两者」/block_remove 同步表述可能误读：active block 仍存且同步确认 accepted 时不能清 local_blocks | **采纳** | §5.2 `block_add`/`block_remove`/`block_list`/helper 与 K9/K11/U9：仅清 marker；active block 仍在时保留 `local_blocks` 至 DELETE 成功；服务端已 inactive（前后均不 active）才清保护锁；active stable + none/rejected 才 purge。消除「一起清除」歧义 |
| Rhea ③ | 保护锁期间 block_list 响应应明确包含保护项，并补断言 | **采纳** | §2.2/§4.3/§5.2：联网与 localOnly `block_list` 均返回本地有效 `local_blocks`（含保护项）；保护项仍留已拉黑列表、可重试解除；`blocked_count` 含保护项；U8/K9/K11 覆盖 |
| Rhea ④ | hifi B1 正常路径即时解除为合理简化；异常同步失败按 Brief/技术稿 | **采纳** | 不改 B1 正常交互，仅同步 Brief §B/高保真 B1 说明：有未决 marker 时先完整同步，失败/取消/限流保持保护性拉黑态与列表项、不发成功 Toast；无新增文案/画面。Vera 3 条 P3 继续按实现注意记录，不夹入本批文案 |

说明：Vera v3 PASS 的 3 条 P3（E1 关闭焦点、§H 法律行占位、`chat.failed`/408 外框注）仍按实现注意记录，不在 v4 重开；Brief/hifi 仅更新 `block_cleanup_pending` 异常态描述，客户可见文案与 16 画面结构不变。

## 12. 实现检查表（评审通过后分发用）

1. **契约/错误码/parity**：`CONTRACT_VERSION=13`、`ALL_ERROR_CODES=24`、`ErrorCode::Blocked`→`"BLOCKED"`；同步 `packages/contracts/scripts/check-contracts.mjs:78/82`、`crates/keel-contracts/src/lib.rs:56/69`、`server/test/smoke.test.ts:71-88` 冻结表；`FROZEN_ERROR_CODES` 加 `blocked`；`server/src/errors.ts` 新 `blocked()` 403；`STATUS_TO_ERROR_CODE[403]` 仍 forbid；`keel-session` `code_error("blocked")=>Blocked`、`http.rs logged_error_code` 加 BLOCKED；`status_error(403)` 不猜 blocked；`block_list` 可选 request 贯通 Rust DTO/iOS/Android commands+core/TS types/devCoreClient/demo；TS/Rust DTO `failureKind` 本地字段服务端不下发、旧行省略；无 v12/v13 混跑支持。
2. **服务端残留清理**：删除 `UNBLOCK_COOLDOWN_MS`、`hasCooldown`、`evaluateSendGate.cooldown`、`messageInsertStatement` cooldown 守卫、`BlockedAddress`/`BlockRemoveResponse.cooldownUntil`、`GET /v1/block` 的 cooldown 字段、`handleUnblock` 的 cooldown 写入/关系删除、`handleBlock` 的 accepted 关系删除与 expired 回执；所有 block/reject/unblock upsert 写 `cooldown_until=NULL`；`blocks` 列注释 deprecated。`handleBlock`/`handleRejectRequest`/`receipts.ts` 三个 pending 清理入口统一为幂等 `undelivered`，仅按实际插入行向请求方推送（不向被拉黑方推 block/relation 事件）；自然过期 `expired` 保留。`handleRejectRequest` 先查 accepted（即使已有 active block → 409）再处理 active 幂等；`toRelation` 优先级 accepted > requestedIn > requestedOut > rejected。
3. **服务端顺序/守卫**：保留早期 `(from,id)` dedup；同 recipient 命中的 202/终态返回前补双向 block，recipient 不一致仍 409；新 id 的 `assertPairNotBlocked` 在存在性后、**收件人入站限流/关系门禁/请求配额前**，会员/媒体/发件人限流顺序不变；**正常第 7 步 blocked 不进入第 8 步故不扣收件桶，竞态下第 8 步收件限流可能作为独立 batch 已扣**（§4.2 第 8/10 步、S14 如实断言）；媒体上传门禁在读 body 前含幂等重放；`messageInsertStatement` active block 守卫；批结果 0 行复查 block；accept 批内 active block 守卫；`/v1/relations` 去 block 过滤且 `toRelation` 优先级正确；`block_list` 去 cooldownUntil 并返回本地保护项；S21 两条既有重放断言不弱化。
4. **内核本地**：显式 schema 10→11 迁移 `local_blocks` + `block_cleanup_pending(peer, marker_id)`（无 `since`，旧 blocked 行写不透明 marker_id）；`purge_unaccepted_pending(peer)` 仅在 `request_reject` 成功或 active block 前后同 `blockedAt` + 完整 relations 同步 none/rejected 时调用；本地 requested/rejected/无 relations 行/部分页/UI 5 页截断不得清理；accepted/requested 保留内容并清 marker。实现内部 `relations_full_sync_resolve_markers`（不改 IPC）：空 cursor 串行翻页至 `next` 为空；开始时冻结 `(peer, marker_id)` 快照，同步中新建/重建 marker 留待下一轮；任意页失败/429/超时/取消/失锁/epoch 变化/非法 cursor 整轮中止，保留 marker+保护锁与全部内容并返回可重试错误；前后 `/v1/block` 快照不一致/post 失败整轮中止；成功且 active 稳定时 active 保留 `local_blocks`（仅清 marker；Rhea ①）、none/rejected 才 purge；两次均 inactive 时 accepted/requested 保留合并、none/rejected 不 purge 仅更新基础关系并清 marker/保护锁；`block_remove` 无 marker 保持一次 DELETE 即时恢复，有 marker 先完整同步成功后 DELETE，失败不 DELETE、保留保护锁+marker 返回错误；`block_list()`/`localOnly` 返回本地有效 local_blocks 含保护项，联网校准不提前删保护项；`relations_sync` 单页/UI 分页只合并基础关系不触 local_blocks/marker；`base_relation_of`/`effective_relation_of` 按 §6.2 审计替换全部调用点；conversation_list 保留出站 peer UNION accepted 的现有候选 SQL、仅改 local_blocks 过滤；`message_list` 维持 effective accepted 才读入站；`message_send` 内部状态/首条/媒体门禁使用基础关系；同 clientId 仅 failed 行复用重投、重投前清 failure_kind；`MESSAGE_COLUMNS`/`StoredMessage`/`read`/DTO 打通 failureKind；`media_upload` 本地 own-block 先于缓存拒绝；`message_retry` 重置重投；显式 logout/4403/4409 **保留** local_blocks、marker 与 relations，只有 erase_local_data/删账号/胁迫/整库擦除路径清理。
5. **UI 退化与队列**：`ChatScreen.tsx` 两处 cooldown 分支/`BlockedAccounts.tsx` `unblockedHours`/`devCoreClient.ts` 假 cooldown/`i18n.ts` `unblockedHours`/`chats.ts` rejected 锁 composer 全部清除；用 `block_list({localOnly:true})` 判定 ownBlocked；实现 `blockedSendNotice` 纯函数并从持久化 `failureKind`/outbox/transient 派生与清除 alert，合并同一 attempt 后按 `(timestamp,sourceRank,order,id)` 取最新（不跨 localSeq/seq），最新非 blocked 动作错误优先且只显示一个 assertive 发送错误；`retry`/`retryPersisted` 按 §6.3 结果表返回 `RetryResult`（missing/非 failed no-op、离线 probe NETWORK、无 clientId INTERNAL、VAULT_LOCKED waiting、MEMBERSHIP_REQUIRED 移除+paywall 且不二次失败、BLOCKED 透传、其他码）；`BlockedAccounts` 未决保护项仍显示且 `unblocking` 期间可重试、不误显示成功；`sendQueue`/`mediaErrorCode`/`handleResponse` 保留 BLOCKED；媒体适配器 `onUploaded`/typed error 回传 uploadId/mediaId 并关联失败行；`NewChatScreen` Err(BLOCKED) 先于 persisted 探测，返回列表按方案 A 显示可重试未送达请求会话；本人拉黑时不渲染入站历史/预览；气泡仅短「未送达」，完整 blocked 句进 assertive inline alert；`BlockedAccounts` 页底单次 note（ready/empty 显示）、44px 行内按钮与昵称+短地址 aria-label，移除每卡 tiny；弹窗 `useDialogFocus` 契约保留；按 §7.4/§7.5 补纯函数与旧测试预期更新（K16），安排 U14 真实视口/IME/安全区/ARIA 验收（读屏专项不在本批）。
6. **文案/法律**：`packages/ui/src/i18n.ts` 四处法律段落（en 1177/1801、zh 2236/2834）同批替换；block 文案按 UI Brief §H 必改项（own 文案必需、blockedToast 双向、notDeliveredNotice 新句、删除 unblockedHours）；`docs/design/ui.md` 与 `docs/design/prototype.md` 按 §8 同步，无旧 24h/冷却/旧拉黑文案残留。
