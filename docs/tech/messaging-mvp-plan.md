# 消息 MVP 开发计划（一对一文字）

> 2026-12-09 制定，状态：草案。启动前提：Phase 4 双端一致性验收收口，且用户确认开工。
> 范围依据：[产品需求 2.x/3/5](../product/requirements.md)、[技术要求 2.3/2.4](../tech/requirements.md)、[协议底座评审](../tech/protocol-review.md)。

## 目标

打通一对一文字消息的最小闭环：登录鉴权 → 地址目录 → 消息请求 → 接受/拒绝 → 文字收发 → ack → 7 天 TTL，并在 Android 真机与 iOS 模拟器之间端到端验证。

## 范围

**本期做**

- 挑战-签名的服务端登录与 token 轮换。
- 地址精确查询（目录）。
- 文字信封的端到端加密、投递、离线信箱、ack 与 7 天 TTL。
- 消息请求：首条陌生消息限制、接受/拒绝、拒绝即拉黑、解除拉黑 24 小时冷却。
- 客户端会话列表、聊天页、消息请求页；重启后本地持久化与重连补发。
- 服务端本地开发环境（`wrangler dev`），契约测试与固定测试向量。

**本期不做**

- 图片、语音、视频、文件、贴纸、位置、名片、实时音视频（媒体单独第二拍）。
- 群聊（阶段二，MLS）。
- 会员、IAP、防骚扰的会员档位。
- 昵称头像、举报、账号删除的服务端实现。
- 推送真机联调（等运营主体注册；接口保留）。
- 多设备同时在线（首期单设备，新设备登录吊销旧 token）。

## 里程碑

| 编号 | 任务 | 负责人 | 写入范围 | 产出与出口 | 估 |
|---|---|---|---|---|---|
| S0 | 契约冻结 | 总架构师（只读） | `docs/contract/`、`docs/tech/` | MVP 的 HTTP API、IPC 命令增量、错误码、信封固定测试向量、TTL/幂等口径、**debug 日志字段与脱敏规范**；经 alice 评审、用户与 Cloudflare PM 确认 | 0.5–1 天 |
| S1 | 服务端最小闭环 | Cloudflare PM | `server/` | Worker + D1 + Mailbox DO；auth、directory、messages、WS、ack、requests/block；固定向量契约测试全绿；本地 `wrangler dev` 可跑 | 约 3 天 |
| S2 | 内核信封与本地库 | iOS PM | `crates/` | `keel-core` 信封加解密；`keel-session` 收发/ack 编排、本地 SQLite 消息与关系表、token 抽象；与 S0 向量逐条对齐；david 评审 | 约 3 天 |
| S3 | Android 文本聊天 | Android PM | `client/android`、`packages/ui` | 壳命令接线、会话列表/聊天页/请求页；连本地服务端，单端双身份可收发；bob 评审 | 约 4 天 |
| S4 | iOS 同步与双端联调 | iOS PM | `client/ios`、`packages/ui` | 共享 UI 同步到 iOS；两端连同一本地服务端互发 | 2–3 天 |
| S5 | 端到端验收 | Android PM + iOS PM，Merria/kavin 操作设备 | 无（证据） | Android 真机 ↔ iOS 模拟器：请求→接受→发送→ack→重启持久化；拒绝/拉黑；TTL 用调试时钟或短 TTL 配置 | 1–2 天 |
| S6 | 媒体第二拍 | 待定（单独 checkpoint） | `server/`、`crates/`、`packages/ui` | 图片/语音压缩、加密、R2 上传、media_ack；先定会员缺失时的临时口径 | 4–5 天 |

**并行**：S1 与 S2 在 S0 冻结后并行（`server/` 与 `crates/` 不重叠）；其余写入串行，同一时刻只有一个实现会话写主树；共享构建清单由主 PM 单点修改。

## 分工

- **总架构师**：S0 契约与测试向量，跨端语义；不写产品代码。
- **Cloudflare 开发经理**（`local_2a3c71d7`）：S1、S6 服务端；只写 `server/`。
- **iOS 开发经理**：S2 共享内核、S4 iOS 同步；S2 期间不与 S1 抢共享清单。
- **Android 开发经理**：S3 共享 UI 与 Android 壳；共享 UI 先在此验收，再交 iOS 同步。
- **评审**：alice（方案与契约）、david（内核）、bob（Android/共享 UI）、iOS 评审（iOS）；只读，可并行。
- **设备**：Merria 负责 Android 真机与模拟器操作，kavin 负责 iOS；S5 由两端 PM 编排。
- **主 PM**：拆解、派发、审 diff、提交、checkpoint；不写实现代码。
- `cargo test` 与相关测试命令仍由用户运行；验收类长命令由平台 PM 派子 agent 执行。

## 测试与调试（贯穿各阶段，不单列里程碑）

**测试分层**

- **服务端（S1/S6）**：每个路由至少 1 条成功 + 1 条失败用例；固定向量契约测试；Mailbox DO 单元测试覆盖去重、alarm、配额、关系双向同步、拒绝/拉黑语义；用 `wrangler dev` + vitest/miniflare 本地跑，由 Cloudflare PM 执行并归档证据。
- **内核（S2）**：固定向量逐条对齐；状态机、错误码映射、zeroize 与「不落盘明文」约束各有用例；`cargo test` 由用户运行。
- **客户端（S3/S4）**：共享 UI 的状态与表单逻辑能单测的用 vitest；Android 走 acceptance 脚本、iOS 走 XCUITest。每个阶段新增的用例随阶段一起提交，不攒到 S5。
- **端到端（S5）**：双端矩阵；按既定口径，窄改动只跑相关场景，里程碑才跑矩阵，不做每次全量设备回归。

**Debug 日志（产品代码里常驻，仅 debug 构建或显式 debug 开关输出；release 关闭并 strip）**

- 关键环节必须打点：登录挑战/验签/刷新、WS 连接与重连、发信/收信/去重、ack、请求接受/拒绝/拉黑、TTL 清理、本地库读写失败。
- 只记录：状态跃迁、错误码、消息 id、`server_seq`、耗时、重试次数、连接状态、地址哈希或前缀。
- 禁止记录：助记词、密码、消息明文、密钥、token 原文、完整聊天地址、密文内容。
- 服务端：记录请求 id、地址哈希、状态码、限流命中；不记录密文与正文。
- 日志字段与脱敏规则在 S0 冻结，评审逐条核对；测试证据与日志按 run id 归档。

## 契约轮廓（S0 冻结前的草稿）

**HTTP（草案，取自技术要求 2.4.7 的子集）**

- `POST /v1/auth/challenge`、`POST /v1/auth/verify`、`POST /v1/auth/refresh`
- `GET /v1/directory/{addr}`
- `POST /v1/messages`、`GET /v1/ws`、`POST /v1/ack`
- `GET /v1/requests`、`POST /v1/requests/{peer}/accept`、`POST /v1/requests/{peer}/reject`
- `POST /v1/block/{peer}`

**IPC 命令（草案，最终以 S0 为准）**

- 登录态：`session_status`、`session_login`、`session_logout`
- 消息：`message_send_text`、`message_list`、`conversation_list`、`message_ack`
- 请求与关系：`request_list`、`request_accept`、`request_reject`、`peer_block`、`peer_unblock`

**信封**：套件 1 = 双 ECDH（临时×静态 + 静态×静态）+ HKDF-SHA256 + XChaCha20-Poly1305，外层 CBOR、内层填充；不逐条签名。固定测试向量覆盖文字信封、ack 控制帧与请求首条限制。

## 验收

- **服务端**：本地 `wrangler dev` + 契约测试；固定向量与内核实现互验；DO 的去重、alarm、配额、关系双向同步各有用例。
- **内核**：`cargo test`（用户运行）；固定向量逐条通过；锁定时零化与本地库不落明文沿用现有约束。
- **客户端**：Android 真机（R3CRB0JSJPZ）与 iOS 模拟器（444E4F41）为两个身份；S5 覆盖请求→接受→发送→ack、重启持久化、拒绝与拉黑、TTL 过期。
- **TTL**：不真实等待 7 天；用 Android 既有调试时钟与 iOS 调试时钟（S5 前补齐）或开发环境短 TTL 配置验证过期与清理。
- **证据**：日志、截图、服务端与设备时间戳，按 run id 归档；报告按设备分开列。

## 风险与待决

- **会员缺失**：非会员只能发文字，媒体发送需会员；S6 前必须定临时口径（开发开关或先做会员），否则无法验收媒体发送。
- **推送**：本拍不联调；断线重连与前台补拉是主要替代路径，需在 S3/S4 覆盖。
- **WS 生命周期**：移动端后台断连、回前台重连与补拉；iOS/Android 生命周期差异在 S4 专项验证。
- **Cloudflare 账号**：本地开发不需要线上账号；部署到 staging/production 需要用户账号与授权，届时单独确认。
- **单设备**：新设备登录吊销旧 token 的行为需服务端用例覆盖，客户端只做最简处理。
- **契约漂移**：S1 与 S2 并行，固定测试向量是唯一对齐锚点；S0 不接受口头约定。

## 完成定义

S5 矩阵全绿、各阶段测试随阶段落地、S0 的 debug 日志与脱敏规范经评审核对、alice/bob/david 与两端评审无阻断、用户 checkpoint 通过后，本计划文档归档；媒体与会员另立计划。Phase 4 的 `kernel-integration-plan.md` 在 Phase 4 收口后删除，本文件承接后续开发计划。
