# 入站毒丸帧降级设计（2026-12-12）

依据：`docs/tech/messaging-mvp-plan.md`「风险与待决·入站毒丸帧停流」；2026-12-11 S6 验收在 seq=17 遇到 kind=2 畸形信封（317B、无 `media_objects` 行），原始日志为 `reason=apply Internal`，apply 恒失败导致 supervisor 达 `MAX_FAILED_SESSIONS`（当时 8 次无进展即停机；2026-12-13 起改为转 30s+jitter 低频无限重试，永久停止仅剩 4400/4403/4409 与 4401 二次失败）。设计由 iris（核查检索）出稿，主 PM 审批定案。

## 原则

只有「由帧字节决定、重放必复现、且不涉锁/DB/IO」的失败判**终态**；其余一律**暂时性**（宁可停流等待，不丢真消息）。终态处理＝同一事务落占位/隔离 + 推进游标 + ack + 保持连接继续，不 close、不按失败重试。未知但合法的帧（inner kind 未知）永远不是坏帧。

## 1. 错误分类

暂时性（不写行、不推进、不 ack）：

- `VaultLocked` / `VaultUninitialized`
- `DbError::Closed`、SQLite Busy/Locked、IO 抖动
- 网络 gate 关闭（Stop）
- ack 发送失败（Retry，重放去重）

终态（占位/隔离 + 推进 + ack）：

- base64 / `envelope::decode` 失败
- frame id ≠ envelope id（`ws/supervisor.rs:600-620` 现有校验）
- from 地址非法（peer_key → InvalidInput）
- to ≠ own
- AEAD / 填充 / 头不匹配
- 外层 kind=1/2 但 `parse_inner` 结构性失败
- 媒体元数据非法（外层 kind=2 且内层解析为 Media、但附件/字段校验失败）；注意内层 `Unsupported(k)` 不属此类
- 特例：DB `UnsupportedSchema` / `Sqlite(Corrupt)` → Stop（写不了行，不占位）

实现：`apply_inbound`（`messaging/messages.rs:534-673`）返回内部 `InboundFailure{Transient|Terminal(reason)}`；保留 `CommandError` 包装给现有测试；supervisor（`ws/supervisor.rs:596-654`）只认内部枚举。

注意：现有 `Internal` 错误码同时覆盖加密失败与 DB 失败，不能拿它直接判终态——必须在源头分类（`DbError::is_transient`），否则 SQLite Busy 之类会被误判成终态占位。

另：decode / id 不一致的终态判定发生在 WS 层（`ws/supervisor.rs:602-620` 现直接 close 4400 或 Retry），根本没到 `apply_inbound`；实现须在该层走与 apply 相同的终态路径（隔离 + 推进 + 继续），不再 close。

## 2. 占位模型

可归属（from 合法）：

- `messages` 升 v5，加列 `inbound_placeholder TEXT`（`malformed` / `undecryptable` / `invalid_media`）
- `status` 仍为 delivered；envelope 存原始字节；`unread = 0`
- 不建/不改 relation（未认证元数据不得触发请求语义）

不可归属（decode / id 失败、from 非法）：

- 新表 `inbound_quarantine(id, server_seq, frame BLOB, reason, created_at)`
- 不建会话行、不进 UI；日志记录 reason；不参与游标与 `sync_pull`
- 保留 7 天，登出时清空；设置页计数列为后续可选

DTO：

- `Message` 加可选 `undecodable?: boolean`（仅客户端 IPC、随包发布，不改 `CONTRACT_VERSION`；旧客户端忽略）
- 不新增 kind 枚举值（旧客户端反序列化会失败）

UI：

- 渲染为系统行，不可点、不可复制、无重试、不计 unread
- 文案 en `A message could not be displayed.` / zh-Hans「有一条消息无法显示。」（中性，不暗示版本问题）

检查点：conversation `lastPreview`、请求页 `preview`、未读数必须跳过占位行。

## 3. ack 与游标

- 占位/隔离写入与 `sync_state = MAX(cursor, server_seq)` 同事务，提交成功后才 ack；写失败按暂时性重试，绝不先 ack
- ack 只在能确定 message id 时发送：可归属占位行按该 id ack；不可归属帧（decode 失败、id 与 envelope 不一致）可能拿不到可信 id——此时只「隔离 + 推进游标 + 继续」，不能凭空构造 ack；发送方可能看到 undelivered 直至 TTL，接受这一代价（不因停流而丢后续真消息）
- 重放按 id 幂等（changed=0 不重复事件、仍 ack）；隔离按 `(id, server_seq)` 去重
- 重复帧（INSERT OR IGNORE changed=0）与占位帧重放同样是「已消费帧」：同一事务把 `sync_state` 无条件推到 `MAX(cursor, server_seq)`，外部回滚游标后重放可回填
- 控制帧消费后在同一事务持久化 `sync_state = MAX(cursor, server_seq)`，不写消息行、不 ack；重启不再 replay
- 控制帧可信度模型（既有语义）：不做 `to == own` 校验、不解密，envelope 可解码即消费。可接受的原因：控制帧来自已认证的服务端 WS 连接、只携带服务器侧 ack 元数据、不含用户内容；最坏后果只是游标前移（伪造帧最多让客户端跳过自己的历史，与恶意服务端直接丢弃消息同级的信任假设），且 supervisor 仍校验 frame id 与信封 id 一致
- 终态不 close，避免把坏帧变成无进展重连（2026-12-13 前 8 次无进展即停机，现为 30s+jitter 低频无限重试）
- `reset_inbound_cursor`（`messaging/sync.rs:37-59`）只动 messages，隔离表不参与游标；占位行 server_seq 同普通历史被清空
- 7 天回执自愈只涉出站，无交互
- 隔离清理时机：服务构造打开库时 best-effort 删除 7 天前条目；登出与强制结束清空整表
- 隔离表以 `(id, server_seq)` 为主键已足够，暂不加二级索引（量级 ≤ 帧数、保留 7 天；留档以备后续按需加）
- ~~既有缺口：`apply_inbound` 仅在 INSERT 成功时推进 `sync_state`，重复帧/控制帧消费后游标不落库，重启会重复 replay；另阶段修复~~（阶段 2 已修，2026-12-12：重复帧、占位重放、控制帧消费均持久化游标）

## 4. 测试矩阵

暂时性：

- SQLite Busy → Retry，无行、游标不变、无 ack，随后成功正常应用
- VaultLocked → Stop/Retry，不落占位

终态：

- decode 失败 → 隔离 + 推进 + ack + 重启无重复
- AEAD 失败 → 占位、unread=0、relation 不变
- outer=2 内层坏 → 占位
- from 非法 → 隔离
- id 不一致 → 隔离

其它：

- Unknown `t=99` 合法帧 → 正常 Unknown 行，非占位
- 同一终态帧重放两次 → 1 行、每帧 ack、至多 1 事件
- 游标重置后重放 → 不重复
- 控制帧消费 → 持久游标推进、重启不重放、不 ack
- 重复帧/占位帧在游标回退后重放 → 游标回填到已消费位置、不新增行
- 隔离写失败（SQLite Busy）→ Retry、无 ack、游标不动；DB 致命错误 → close(1000) + Stop
- 既有 249 条基线（阶段 1 后）无回归；阶段 2 新增 7 条、扩展 1 条，全量约 256 条

## 5. 范围与估时

- keel-session（`supervisor.rs`、`messages.rs`、`db.rs` v5 + `DbError::is_transient`、`sync.rs` 视需要）1.5–2 天
- contracts（可选 `undecodable` + TS）0.25 天
- UI（系统行 + 文案 + 测试，先 Android 验收再同步 iOS）0.5 天
- 阶段 2（重复/控制帧/占位重放游标持久化，独立 commit）约 0.5 天（已交付，2026-12-12）
- 合计约 2.75–3.25 天含评审

## 6. 主 PM 定案（2026-12-12）

1. 不可归属帧只进隔离表 + 日志，UI 不可见；保留 7 天、登出清空。
2. 占位文案取中性版本（见上）。
3. 「重复/控制帧推进游标」同批做，独立阶段、独立 commit、独立测试（阶段 2 已交付：控制帧/重复帧/占位重放均持久化游标）。
4. 原始日志已确认 `reason=apply Internal`（seq=17），apply 分支；两条分支均覆盖。
5. 代码对 4400 自动重连、契约 §9 写不自动重连，单列对齐项（总架构师 + iOS PM），不进本批。2026-12-12 用户决定：按契约改代码——4400 不自动重连、上报错误、不登出、保留本地数据；由 iOS PM（内核）排小批实现。
6. 2026-12-12 用户决定：不做设备级真实毒丸帧演示，以 256 条内核用例为准，留档为可选后续。
7. 2026-12-12 阶段 A 备注（仅记录，不在本批处理）：`connection-error` 在 4400 停连时上报；认证成功后 `SessionStatus.connectionError` 静默清除、不广播事件。若 UI 在错误提示期间回前台并重连成功，提示需靠前台刷新 `session_status` 更新；后续可评估补一个清除/状态事件。
