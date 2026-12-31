# 消息 MVP 开发计划（一对一文字）

> 2026-12-09 制定，2026-12-09 按 alice 评审修订（草案 v2）。启动前提：Phase 4 双端一致性验收收口，且用户确认开工。
> 范围依据：[产品需求 2.x/3/5](../product/requirements.md)、[技术要求 2.3/2.4](../tech/requirements.md)、[协议底座评审](../tech/protocol-review.md)、[消息 MVP 契约（S0a + S0b 冻结）](../contract/messaging-v1-draft.md)、[交互基线](../design/ui.md)、[IPC 契约矩阵](../contract/ipc-matrix.md)、[v3 契约草案](../contract/v3-draft.md)。

## 目标

打通一对一文字消息的最小闭环：登录鉴权 → 地址目录 → 添加联系人（New）→ 消息请求 → 接受/拒绝 → 文字收发 → ack → 7 天 TTL，并在 Android 真机与 iOS 模拟器之间端到端验证。

## 范围

**本期做**

- 挑战-签名的服务端登录与 token 轮换；首次登录完成挑战-签名即注册并写目录。
- 地址精确查询（目录）与 New 屏（输入/粘贴地址、校验、发起首条消息）。
- 文字信封的端到端加密、投递、离线信箱、ack 与 7 天 TTL。
- 消息请求：首条陌生消息限制、接受/拒绝、拒绝即拉黑、解除拉黑 24 小时冷却。
- 客户端会话列表、聊天页、消息请求页、New 屏；重启后本地持久化、重连补拉与发送重试。
- 本地消息库：信封/本地密文落盘、`secure_delete`、锁定关库。
- 服务端本地开发环境（`wrangler dev`），契约测试与固定测试向量。

**本期不做**

- 图片、语音、视频、文件、贴纸、位置、名片、实时音视频（媒体单独第二拍）。
- 群聊（阶段二，MLS）。
- 会员、IAP、防骚扰的会员档位。
- 昵称头像（会话行暂以地址回退展示）、举报、账号删除的服务端实现。
- 推送真机联调（等运营主体注册；接口保留）。
- 多设备同时在线（首期单设备，新设备登录吊销旧 token）。

## 前置任务 P0：权限中心与首次联网（创建账号之后、开始聊天之前）

> 2026-12-09 用户拍板：引导期不联网，双端统一；权限集中管理、跳转系统设置、用户同意后返回自动重检，作为独立任务放在创建账号之后、开始聊天之前。
>
> **2026-12-22 覆盖（Bug 1 · 旧引导期零网络口径收窄）**：冷启动静默请求仍禁止；iOS 接受条款后第一次选择创建/导入时，仅当系统无线数据权限未作答（`cellularData=unknown`）时显示一次性应用内说明，点「继续」后允许仅调用一次既有 `core.networkProbe()`（固定 `GET /v1/health`，无 body/鉴权/敏感参数，不 await、不阻断本地创建，不开 `network_enable`、不登录、不建 WS/不注册 push）以触发系统无线数据弹窗；**无论探针结果如何都不再显示「无法连接网络」中性失败层、不重复提醒，直接继续本地创建/导入**；系统权限已作答（已授权/已拒绝）不显示说明卡直接本地流程；「稍后」不调用并直接本地流程；Android 引导期仍零网络、不显示 iOS 文案；正式登录/聊天需要网络时由既有解锁后 `networkPermission` 中性层处理；权限中心/Face ID/其余按需请求不变。历史「引导期零网络」口径保留为历史说明。

**产品规则**

- 引导期（创建/导入/解锁）不发起静默网络请求、不主动调用应用权限请求 API（iOS 引导期一次性探针触发的系统无线数据弹窗按例外）；首次联网业务请求在创建/导入完成、进入首页后初始化，先应用内说明再触发系统弹窗，避免打断输入。**2026-12-22 生效（仅 iOS）**：接受条款后首次选择创建/导入、且系统无线数据权限未作答（`cellularData=unknown`）时，先展示一次性应用内说明；系统权限已作答（已授权/已拒绝）不显示自家提示，直接进入本地创建/导入。点「继续」仅调用一次固定 `GET /v1/health` 探针（无 body/鉴权/敏感参数、不 await/不阻塞本地流程、不开 `network_enable`/不登录/不 WS/不 push）触发系统无线数据弹窗；**无论结果如何（允许/拒绝/未作答/不可达/超时）都不再显示「无法连接网络」中性失败层、不重复提醒，直接继续本地创建/导入**；「稍后」不调用并直接本地流程；正式登录/聊天需要网络时由既有解锁后 `networkPermission` 中性层处理；Android 引导期仍零网络、不显示 iOS 文案。实现边界（2026-12-22）：说明卡为本次引导流程内存态、不跨进程持久化（强杀重开可能再次出现）；探针结果静默不上屏，无引导期失败层/重试/后台复检分支。历史口径（2026-12-09）：引导期零网络、不请求任何权限。
- **一律按需请求，不预先获取**：任何页面（含权限中心）进入时不得自动弹系统权限框；只有用户明确动作或功能实际使用时才请求。
- **Face ID 不预取**：只在用户于「设置 → 安全与隐私」开启生物识别时由系统弹出认证提示；权限中心该行只展示状态 + Manage，不提供第二个请求入口。
- 基础聊天所需权限随功能接：语音在录音时请求麦克风；图片/拍照在选择或拍摄时请求相册/相机；文字不需要权限。
- 额外权限单独请求：通知在用户开启推送或首条消息时；无线数据无法请求，只能控制首次联网时机并引导到设置。
- 未实现的权限行不渲染；无线数据行状态恒为 Unknown、按钮只能打开应用设置页，不得画成应用内开关。
- **网络权限的 OS 例外**：iOS 系统键盘（中文拼音 QuickType/语言资产）在首次输入时可能触发「允许使用无线数据」弹窗，并被归因给前台应用；该请求在 App 进程之外，P0 无法也不应拦截。**2026-12-22 生效**：验收改为「冷启动/未明确动作零请求；iOS 引导期除用户点『继续』后的单次固定 `/v1/health` 探针外零网络；Android 引导期零网络；权限中心/Face ID 按需且不变」，系统键盘与 Face ID 认证提示仍为 OS 例外。历史口径（2026-12-09）：以应用进程零网络、零权限申请为准。

**范围与出口**

- 首批：网络门（`keel-session`）+ Home 首次联网触发 + 权限中心框架（通知、Face ID、无线数据的状态、跳转与管理）+ 返回前台重检；共享 UI 由 Android PM，平台壳由各端 PM。
- 随功能接入：相机/相册/麦克风随扫码、语音、图片功能（S6 媒体）；通知请求随推送落地。
- 出口：**2026-12-22 生效**：冷启动与未明确动作零网络；iOS 引导期仅允许用户点「继续」后的一次性固定 `/v1/health` 探针（无 body/鉴权/敏感参数、不开门/不登录/不 WS/不 push；失败中性层不阻断本地创建）；Android 引导期零网络；权限中心不预取、状态与跳转可用；首次联网业务请求与说明仍在 Home。历史口径（2026-12-09）：双端引导期应用进程零网络、零权限申请（系统键盘与 Face ID 为 OS 例外）。
- 排期：**Phase 4 收口后先做 P0，完成后再启动消息 MVP（S0a 起）**；P0 不与消息 MVP 并行。首批约 3–4 人天（契约 0.5、共享 UI 0.5–1、Android 壳 0.5、iOS 壳 1–1.5、验收 0.5）；S6 媒体桥另 2–3 人天。

## 里程碑

> 进度（2026-12-09）：S0a + S0b 契约已冻结（`CONTRACT_VERSION = 4`，43 命令 / 11 事件 / 21 错误码，新增 WS 帧类型与 `ws-frames.json`）；S1 服务端最小闭环已落地 `server/`（服务端测试 160/160、typecheck、`wrangler dev` 冒烟通过）。均仅本地提交，未推送。
> 进度（2026-12-10）：S1b 已完成（WS 帧、连接枢纽、发送方回执账本、`/v1/messages/status`；服务端测试 225/225、typecheck 通过；提交 `4194cef`），仅本地提交，未推送。
> 进度（2026-12-10）：S2 已完成（`keel-core`/`keel-session`；用户本机 `cargo test -p keel-core -p keel-session` 95 + 130 全过；提交 `b439cfb`），仅本地提交，未推送。
> 进度（2026-12-10）：S3 已完成并通过双身份验收——D1–D6 已提交（`4696d72`/`6a3b06e`/`7777d06`/`d03c060`/`ffdf0ad`/`e3d33c9`），基址校验收口与 `Message.localSeq` 游标（`b6a6ce5`/`adf194d`/`9722923`/`0800b69`）；验收用例 1–9 全过（真机 R3CRB0JSJPZ + 模拟器 keel-api36，构建 sha `ee56c071…`，HEAD `71b64c0`），证据 `/tmp/keel-s3-acceptance/`（final-summary.json + 各用例 JSON/PNG）。验收中修复：服务端 ack 不为未接受首条请求写 delivered（`9706f43`）、内核 `conversation_list` 只返回我方发起或已接受（`1c499d2`）、UI 兜底退役（`d18b24a`）。均仅本地提交，未推送。
> 进度（2026-12-10）：线上部署完成——生产与预发两条 Custom Domain 已绑定并验证（404+X-Request-Id、WS 101→4408、Let's Encrypt），workers.dev 已关；配置见 `31da9a6`、文档 `d7d7d39`、本地 dev 自动迁移 `26dbd59`，域名以 `server/DEPLOYMENT.md` 为准。S4：iOS 壳 D1–D5a 与 D6（`4fcb4c0`/`ef80380`/`71b64c0`）已提交，模拟器 8 项验收通过（软锁回放并入 S5）；新增两端退出登录与 iOS 剪贴板清除（`aa71ff1`/`aeab3d7`），快速验证两台全过。头像文档定稿（`5fc8ae2`，merge `64432be`）。
> 进度（2026-12-11）：S5 与「过期未送达」补齐完成——服务端过期回执推送（`d924e19`，测试 234/234）、内核回执轮询与 `lastMessageStatus`（`25dbbf4`/`9ae1f13`）、会话列表去内容摘要（`4a73618`）、请求终态提示（`b7a0735`）、入站门禁与首条请求终态（`4ae14e0`）；用户本机 `cargo test -p keel-contracts -p keel-session` 38 + 157 全绿。双端复验三项全过（iOS 模拟器 444E4F41 / iOS 27.0；Android 真机 R3CRB0JSJPZ / Android 15）：列表行不被入站请求改写、未接受会话无明文、拒收与过期终态收敛；证据 `/tmp/keel-s5-ios-4ae14e0/reverify-4ae14e0/`、`/tmp/keel-s5-acceptance/s5-20261210/reverify-20261211/`。均仅本地提交，未推送。观察项（已定 2026-12-11）：被拒请求的本地副本在关系转为 accepted 后继续可见，状态保持「未送达/已过期」，不自动重发；契约 §6 已补说明，不做隐藏、不改内核。补充（同日）：按用户拍板请求页在接受前显示首条消息 preview（缺失回退固定文案、过滤折叠不显示，会话列表仍无内容），共享 UI + 契约 `62fc191`，双端模拟器/真机验收通过（`/tmp/keel-s5-ios-62fc191/`、`/tmp/keel-s5-acceptance/s5-20261210/d9-20261211/`）。

> 进度（2026-12-11 晚）：**staging 已部署含 S6 的版本**（`keel-server-staging` 版本 `1bf18ac5`，Custom Domain `keel-dev-api.dessage.org`，独立 D1 `keel-staging` 与 R2 桶 `keel-media-staging`；迁移 `0009` 已应用；七类探针全绿，含 cron 实测删除过期 R2 对象）。生产 `keel-api` 未改动。文档记录 `16e2ed4`。iOS 真机/模拟器改走 staging 补验。仅本地提交，未推送。

> 进度（2026-12-12）：**批次 1（设置页地址展示与复制）** 已提交 `482b067`；iOS 模拟器三项 PASS（干净构建 `cb84ca6`）；**Android 真机验收 PASS（2026-12-12，R3CRB0JSJPZ / API 35，新包 sha256 `0ba50efd…`）**：地址完整 17 组、复制 99–129ms 出提示并粘贴一致、zh-Hans 跟随系统、无破版。**传输韧性批次收口**：A1 传输失败分类与诊断日志 `98b9cc6`、A2 分档超时与失败后重建连接池 `0c785ee`、B 传输失败先查回执再同 id 幂等重发一次 `ee4a5b9`、C 失败行按 `network`/`terminal` 分类并 7 天回执自愈 `9b18518`；本地库升 v4（`failure_kind`）；单测 224/224 全绿（用户运行，约 120s）。**R0 基线（VPN 关闭）**：11/11 送达、0 失败 0 重放（图 1 操作交叉重复一次），逐图 1842–2642B、送达 1.3–2.5s；Cloudflare 侧对账一致。**查看器修复** `38e069f`/`58feb35`：Android 真机五项 PASS、iOS 模拟器 PASS。均仅本地提交，未推送。

> 进度（2026-12-12）：**S7 本地缓存清理·阶段 1a（契约）**：新增 `cache_stats_get` / `cache_clear` 与缓存 DTO、`Settings.cacheCleanupInterval`（daily/weekly/monthly，默认 daily）；命令 43 → **45**，事件 12，`CONTRACT_VERSION` 保持 4。实现见 `docs/tech/cache-cleanup-design.md`。

> 进度（2026-12-12）：**S7 本地缓存清理已收口**。提交链：契约 `ee520f5`、内核 `ec5337e`（SettingsStore、cache_view_stats/clear、cache_database_bytes）、共享 UI `f0c7a2a`（设置→存储与缓存页）、iOS 壳 `3299840`/`3915c40`、Android 壳 `ef3f9d5`、验收观察 `420ace6`、四方法必选收尾 `6e55e7f`。验证：keel-contracts 53/53、keel-session 277/277、iOS 壳 77/77、Android 壳 67/67（均由用户运行）；`npm test -w @keel/ui` 175/175；三端 tsc 0。双端模拟器验收 PASS：iOS 444E4F41（5 PASS，skipped 并发与前台到期以单测为证）、Android emulator-5554 API36（6/6，含受控到期演示）；证据 `_meta/staging-20261211/s7-cache-20261212{-ios,}/`。观察：锁定态设置页不可达属预期；附件预览关闭丢草稿记 backlog。仅本地提交，未推送。

> 进度（2026-12-17）：版本 **0.3.10** 唯一最终双端包已出并验收三项（语音路由、各类条款、最新布局设计）：iOS 模拟器（iPhone Duo）PASS（3 条非阻塞观察已裁定）；Android 真机（R3CRB0JSJPZ）语音路由 PASS 8 / FAIL 1 / 不可测 4，条款 zh/en PASS，布局 PASS 9 / FAIL 2 / 不可测 1 / 备注 1。3 条 FAIL（F1 Android 壳侧 audibility 动态监听、F2 助记词确认页返回逐级回退、F3 拉黑账号页地址掩码）均已修复并经 bob 评审 PASS，纳入 **0.3.11**；0.3.11 另并入会话头「⋯」菜单键盘导航/aria-label 去重债与 About 页 build 号缺口，并计划含 iOS 真机包补验蓝牙耳机路由项。Steven UI 优化线（Chats/New chat 方案）完成后统一门禁出包验证。3 条 FAIL 与 0.3.11 改动已于 2026-12-17 上午提交（见下表「0.3.11 修复批」行）。本轮验收范围见 [`docs/acceptance/final-acceptance-plan.md`](../acceptance/final-acceptance-plan.md) §1.2 及「0.3.10 真机不可测 / 观察项处理」。

> 进度（2026-12-17，B1 / NL）：**Disappearing messages B1 已提交**：契约 v8 `de3a855`、内核 `b1780f2`、iOS 壳 `1d366c2`、Android 壳 `48e47b3`、UI 阶段 A `730f7e2` / 阶段 B `f38f780`、入口从会话菜单迁移至设置页 `227c13f`；服务端冷却门禁 `4b01ded`、媒体上传日限 300→100 `9e90822`；版本 0.3.19 `ac8d987` / `b50a10b`。**0.3.19 验收已停止并作废**（2026-12-17 用户裁定：入口在会话菜单但值为全局，保持全局 `messageExpirySecs` 内核/契约不变、入口移至设置页；记录 `_meta/acceptance-batch-20261217.md` §4.1），待 0.3.20 另开验收。另新增「下次登录」需求（每次 App 冷启动清空所有聊天内容、保留会话列表），设计见 `_meta/design-disappearing-messages-next-login.md` rev4。**NL 系列**：NL-0 契约 v9（Nova 线）进行中；NL-1 内核待命（依赖 NL-0 提交，`_meta/task-nl1-kernel.md`）；NL-2 两壳待命（依赖 NL-1，`_meta/task-nl2-shells.md`）；NL-3 UI 5 项（Steven 线）进行中。以上均未完成。

| 编号 | 状态 | 任务 | 负责人 | 写入范围 | 产出与出口 | 估 |
|---|---|---|---|---|---|---|
| S0a | 已完成 2026-12-09 | 契约冻结·第一批 | 总架构师（不改产品实现） | `docs/contract/`、`docs/tech/`、`packages/contracts/src`、`crates/keel-contracts/src`、`packages/contracts/scripts` | HTTP API 与错误体/状态码→错误码映射、信封固定向量文件（`docs/contract/vectors/`，TS 与 Rust 读同一份）、TTL/幂等口径、token 轮换与吊销触发点、账号首登语义；**冻结命令表**（含入参，见下文）；**契约落码**：TS 与 Rust 契约、`check-contracts.mjs`、目录断言同提交更新；同步 `ipc-matrix.md` 与 `v3-draft.md`；debug 日志字段与脱敏规范。经 alice 评审、用户与 Cloudflare PM 确认 | 1.5–2 天 |
| S0b | 已完成 2026-12-09 | 契约冻结·第二批（**S2/S3 前必须**） | 总架构师（不改产品实现） | 同上 | WS 帧协议（握手鉴权、帧类型、`serverSeq` 位置、心跳/关闭码、补发批次与完成标记、去重责任方）、IPC **事件**增量（6→11：新消息、请求更新、送达回执、关系/拉黑、会话状态）、分页与 `sync_pull` 口径；在 `CONTRACT_VERSION = 4` 内追加 | 0.5–1 天 |
| S1 | 已完成 2026-12-09 | 服务端最小闭环 | Cloudflare PM | `server/` | Worker + D1 + Mailbox DO；auth、directory、messages、WS、ack、requests/block；429/`Retry-After` 与通用错误体；开发环境短 TTL 配置；固定向量契约测试全绿；本地 `wrangler dev` 可跑 | 约 4 天 |
| S1b | 已完成 2026-12-10 | 服务端 WS 与回执账本 | Cloudflare PM | `server/` | WS 帧与连接登记、WS 限流、发送方回执账本（accept→delivered、reject/TTL→undelivered/expired，保留 ≥7 天）、`/v1/messages/status`、首帧 auth、`error` 帧与关闭码；3.5–4.5 天；S0b 冻结后开工 | 3.5–4.5 天 |
| S2 | 已完成 2026-12-10 | 内核信封与本地库 | iOS PM | `crates/`（**不含 `crates/keel-contracts`**，契约缺口回总架构师） | `keel-core` 信封加解密；`keel-session` 收发/ack 编排、HTTP/WS 客户端、IPC 事件消费、本地 SQLite 消息与关系表（内容密文落盘、锁定关库）、token 抽象、去重与重试；与 S0a 向量逐条对齐；**只发 5 个消息事件**（`message-received`/`request-updated`/`receipt-updated`/`relation-updated`/`session-updated`），其余 6 个事件由壳或 S6 发；david 评审 | 约 4 天 |
| S3 | 已完成 2026-12-10（双身份验收 9/9） | Android 文本聊天 | Android PM | `client/android`、`packages/ui` | 壳命令接线、New/会话列表/聊天页/请求页；地址校验走 `directory_lookup`；refresh 存 Android Keystore/EncryptedSharedPreferences，access 只留 core 内存；连本地服务端，**Android 真机（身份 A）↔ Android 模拟器（身份 B）**完成请求→接受→发送→ack；bob 评审 | 约 5 天 |
| S4 | 已完成 2026-12-11（共享 UI 已同步并在模拟器验收） | iOS 同步与双端联调 | iOS PM | `client/ios`、`packages/ui` | 共享 UI 同步到 iOS；补 iOS 调试时钟 IPC 命令；refresh token 进钥匙串、access 留 core 内存；两端连同一本地服务端互发 | 3 天 |
| S5 | 已完成 2026-12-11（双端复验三项全过） | 端到端验收 | Android PM + iOS PM，Merria/kavin 操作设备 | 无（证据） | Android 真机 ↔ iOS 模拟器（444E4F41）：请求→接受→发送→ack→重启持久化；拒绝/拉黑；TTL 用服务端开发短 TTL 验证 | 1–2 天 |
| S6 | 已完成 2026-12-12（双端验收通过；生产 R2 已上线；密文落盘阶段 2 于 2026-12-14 落地） | 媒体第二拍 | 总架构师（契约）+ Cloudflare PM（服务端 / R2）+ iOS PM（内核 / iOS 壳）+ Android PM（共享 UI / Android 壳） | `server/`、`crates/`、`packages/ui`、`client/`、`docs/tech` | 图片/语音压缩、加密、R2 上传、media_ack；先定会员缺失时的临时口径（`MEDIA_MEMBERSHIP_ENFORCED`）。完成后：跨端模拟器终版与生产端到端验收 PASS；媒体密文文件落盘（阶段 2/4/5）提交 `18a94db`、`c6fb5d5`、`546180e`、`2b0a4f1`、`4f74cb8`、`7e8c28c`，schema v7；见 `docs/tech/s6-media-checkpoint.md`、`docs/design/media-ciphertext-storage.md` | 4–5 天 |
| S6.5 | 已完成（2026-12-12），双端验收通过（Android 长按项为同结构合成节点验证） | 消息前向兼容·未知类型展示 | iOS PM（契约/内核）+ Android PM（共享 UI） | `crates/keel-contracts`、`crates/keel-session`、`packages/ui` | 旧客户端收到新内层类型时显示「请升级」而非空气泡；见下文「消息前向兼容」 | 0.5–1 天 |
| S6.6 | 已完成（2026-12-12），内核 256/256 | 毒丸帧健壮性·终态降级 | iOS PM（内核）+ Android PM（共享 UI） | `crates/keel-contracts`、`crates/keel-session`、`packages/ui`、`docs/tech` | 终态坏帧占位/隔离并推进游标，不再停流；见 `docs/tech/poison-frame-design.md` | 约 1 天 |
| S7 | 已完成 2026-12-12（双端模拟器验收 PASS） | 本地缓存清理 | 总架构师（契约）+ iOS PM（内核 / iOS 壳）+ Android PM（共享 UI / Android 壳） | `crates/keel-contracts`、`crates/keel-session`、`packages/ui`、`client/` | 缓存统计与清理（`cache_stats_get` / `cache_clear`）、设置周期字段 `cacheCleanupInterval`、设置→存储与数据页；提交链：契约 `ee520f5`、内核 `ec5337e`、共享 UI `f0c7a2a`、iOS 壳 `3299840` / `3915c40`、Android 壳 `ef3f9d5`、收口 `6e55e7f`、观察 `420ace6`；见 `docs/tech/cache-cleanup-design.md` | — |
| 设置页 S1–S6 | 已完成 2026-12-15（S1–S6 终审 PASS，全部提交收口） | 设置界面分阶段实现：五组 IA、账号页与头像、安全组三行、通知与存储、会员与关于、付费墙收尾 | 共享 UI 执行会话（设计 Steven，终审 david） | `packages/ui`、`client/`（壳侧版本 build 接线） | 提交：S1 `de48ee0` / `b1cdb5f`、S2 `270da28`、S3 `8912900`、S4 `69d5c20`、S5 `11c8d05`、S6 收尾 `316a21b`；壳侧 `appBuild` `875c5d2` / `d19cb37`；文档 `e2cb39e`，收口小修 `0af0af2`、`f2053ff`，改密页 `d31a1a7`；见 `_meta/ui-redesign-20261215/settings-implementation-stages.md` | — |
| E1 | 已落地 2026-12-16（验收待最终验收轮） | 账号页真实地址二维码 | 共享 UI | `packages/ui` | 账号页渲染地址二维码（内容为地址本身，180pt，空态不出空框）；提交 `296f528`；验收项 EXP-03 / EXP-05 见 `docs/acceptance/final-acceptance-plan.md` §3.7 | — |
| E2 | 已落地 2026-12-16（验收待最终验收轮） | 导出安全屏与剪贴板条件清空 | 总架构师（契约）+ 双端壳 + 共享 UI | `packages/contracts`、`crates/`、`packages/ui`、`client/` | 导出助记词/私钥安全屏（拆分安全屏原因、新增 `secret preview begin/end`）、剪贴板按标记条件清空；提交 `2994cea`、`93aa1ee`（早前命令接线 `ca4b3a9`、`86c7851`）；验收项 EXP-01 / EXP-04 / EXP-07 见 final-acceptance-plan §3.7 | — |
| E3 | 已落地 2026-12-16（代码与验收计划已提交，设备验收待最终验收轮） | 扫码（Scan） | 总架构师（契约 `address_validate`）+ 共享 UI + iOS PM + Android PM | `crates/keel-contracts`、`packages/contracts`、`packages/ui`、`client/`、`docs/acceptance` | 扫码入口/覆盖层/状态机与相机权限面、双端相机与识码（Android ZXing，禁 ML Kit / GMS）、`address_validate` 只读命令（契约 v7 / 60 命令）；提交 `95d1d70`、`00c40eb`、`7403850`、`d9f9113`、`458c676`、`7c1b2dc`、`521df5d`、`d4e07e9`、`90997e5`、`cea8813`；验收清单 `docs/acceptance/final-acceptance-plan.md` §4 | — |
| 存储就绪 P1 | 已完成 2026-12-15（六条验证全绿，G1 关闭） | 存储栅栏与代际（P1a 内核 / P1b 双壳 / 草稿写者） | 总架构师（设计）+ iOS PM（内核 / iOS 壳）+ Android PM（Android 壳） | `crates/keel-session`、`client/` | 存储栅栏 + 代际 + guarded 写入口、双端壳与草稿写入接入；提交 `a943a56`（P1a）、`0ff28be` / `1781963`（P1b-1）、`32d553c` / `bc7f456`（P1b-1b）、`d93bcf5`（P1b-2）；设计见 `docs/tech/storage-readiness-design.md` | — |
| 存储栅栏 P2 残差 | 已完成 2026-12-16（残余 ⑤⑥ 与 staging 同名冲突用例均关闭） | 存储栅栏 P2 残差与发送队列锁后自愈 | 共享内核 + 共享 UI + Android 壳 | `crates/keel-session`、`packages/ui`、`client/` | `dc2cbee`（补齐存储栅栏 P2 与选图占位）、`42a49b8`（epoch 失配统一回 `VAULT_LOCKED`，发送队列锁后自愈）、`4151d55`（guard 边界注记）、`620a696`（Android staging 同名冲突用例）；设计文档 §P2 余项为后续可选优化（非缺陷） | — |
| 登出缺陷批 | 已完成（2026-12-12 首批 / 2026-12-14 收口） | 登出保留本地数据与凭证竞态修复 | 共享内核 + 共享 UI + 双端壳 | `crates/keel-session`、`packages/ui`、`client/` | 登出只清 `received` 查看缓存、保留草稿与本地数据（`f589723`、`871f238`、`625e3d4`）；登出与凭证竞态、顶号事件次序（`b78bc91`、`b499b51`）；Sign in 卡片移除、登出改为锁定保险库（`8e2e601`、`6af3413`） | — |
| 传输韧性批 | 已完成 2026-12-12 | 传输失败分类、超时与幂等重发 | 共享内核 + 共享 UI | `crates/keel-session`、`packages/ui` | A1 传输失败分类与诊断日志 `98b9cc6`、A2 分档超时与重建连接池 `0c785ee`、B 回执查询与同 id 幂等重发 `ee4a5b9`、C `network` / `terminal` 分类与 7 天回执自愈 `9b18518`；本地库 v4 | — |
| 发送队列 | 已完成 2026-12-13 | 出站发送队列、出站气泡与媒体发送阶段事件 | 共享 UI + 共享内核 | `packages/ui`、`crates/keel-session` | 出站发送队列核心 `7e620ac`（Q1-1）、出站气泡与显示过滤 `622eac2`（Q1-2）、接入聊天页 `a1a0a6b`（Q1-3）、媒体发送阶段事件与不阻塞输入 `cd3c8fe` | — |
| 网络不可达引导 / 图片多选 | 已完成 2026-12-13 | 权限中心网络引导（问题 11）与图库有序多选（问题 14） | 共享内核 + 共享 UI + 双端壳 + 服务端 | `crates/keel-session`、`packages/ui`、`client/`、`server/` | `network_probe` 与 `/v1/health`（`7979815`、`ac9982e`）、网络不可达引导弹框与权限状态机（`7df48f2`、`632412d`、`0670d0e`）、图库有序多选（`ae61d78`、`296ffc7`、`7e6369a`） | — |
| 锁档位（autoLockMinutes） | 已完成 2026-12-16（双壳验证全绿） | 自动锁定时长改分钟制三档 15 / 60 / 240，默认 60 | 总架构师（契约 v6）+ iOS PM + Android PM | `crates/keel-contracts`、`packages/contracts`、`crates/keel-session`、`packages/ui`、`client/`、`docs/` | 契约 v6（`autoLockMinutes`）、设置存储与共享设置页、双端壳按档位判定硬锁；提交 `7becc5f`；iOS 壳 `cargo test` 152 passed、Android 壳 134 passed | — |
| 合规审核批 | 已完成 2026-12-14 | 条款接受记录与门禁、演示模式、拉黑闭环、构建门禁 | 共享 UI + 双端壳 + 共享内核 + 服务端 | `packages/ui`、`crates/`、`client/`、`server/`、`docs/` | 条款记录与门禁（`8067516`、`05c9256`、`bd9c43d`）、演示模式（`e3474b6`、`f055ae8`、`4114a84`）、拉黑闭环（`f11d082`、`026fb58`）、归档与 store 构建门禁（`99d79a3`、`db1aff8`、`8c28736`、`8765e7b`） | — |
| 资料与头像 | 已完成 2026-12-14（Android 真机 / iOS 模拟器验收 PASS） | 昵称与预置头像、联系人备注 | 总架构师（契约）+ 共享内核 + 双端壳 + 共享 UI + 服务端 | `packages/contracts`、`crates/keel-contracts`、`crates/keel-session`、`packages/ui`、`client/`、`server/` | 资料四命令（`423290e`）、内核三表与首条 4 KiB 预算（`f9a44df`、`6fdb70f`）、共享 UI 资料页与预置头像池（`62e95b9`）、双端桥接（`5074245`）、服务端举报 180 天保留与自动处置（`6e63115`）；见 `docs/product/avatar-and-profile.md` | — |
| 设备日志通道 | 已落地 2026-12-16（验收待最终验收轮） | 双端设备日志与事件词表 | 双端壳 + 共享内核 + 共享 UI | `client/`、`crates/`、`packages/ui`、`docs/tech` | 日志通道、事件词表与双端 console 转发；提交 `77cb9fa`、`7c1b2dc`、`d4e07e9`、`cd2cbee`；见 `docs/tech/device-log-events.md`；验收项 UI-05 / SEC-10 | — |
| 会员两档 UI | 已落地 2026-12-16（展示态；StoreKit / Play Billing 未接，归 IAP 工作流） | 会员自动续订订阅：季度 $105.99 / 年度 $359.99（2026-12-31 用户确认年度价统一为 $359.99，旧稿 $352.99 作废；2026-12-16 晚定稿自动续订；UI 文案随高保真/IAP 批次同步） | 共享 UI + docs | `packages/ui`、`docs/`、`site-keel/` | UI `0c0d658`；文档 `76a261f`、`32780ef`；官网法务页 `a00d11f`；真实购买 / 恢复见 `docs/product/requirements.md` §10.9 | — |
| 语音输出路由 | 已落地 0.3.10；F1 修入 0.3.11（已提交 `38ae418`） | 默认听筒/切扬声器、接近感应、外放/外部设备路由、锁屏后台释放 | 总架构师（契约）+ 双端壳 + 共享 UI | `packages/contracts`、`packages/ui`、`client/`、`docs/design` | 契约 `voiceRoute.ts` 与扁平可选成员；Android `KeelVoiceRoute.kt`/`voice_route.rs` + 轮询/ContentObserver audibility；iOS `voice_route.rs`/`voiceRoute.ts`；设计 `docs/design/voice-output-routing.md`；0.3.10 验收见上；F1 修复 `KeelVoiceRoute.kt` + `KeelVoiceRouteAudibilityTest.kt`（bob PASS） | — |
| 条款正式正文与布局改版 | 已落地 0.3.10；F2/F3 修入 0.3.11（已提交 `2dc202b`） | 8 处占位正文换官网正式中英文；2 tab Chats/Settings、New chat 全屏子页、Settings 四组、首启 Back 样式、词表 | 共享 UI + docs（Steven 设计） | `packages/ui`、`docs/design`、`prototype/` | `ui.md` §13.1 15 项验收清单；`i18n.ts`、`Onboarding.tsx`、`SettingsScreen.tsx`、`BlockedAccounts.tsx` 等；F2/F3 修复 `Onboarding.tsx`、`onboardingLifecycle.ts`、`BlockedAccounts.tsx`（bob PASS） | — |
| 0.3.11 修复批 | 已完成 2026-12-17（F1/F2/F3、菜单项、About build 号与 Steven UI 线均已提交） | 修 F1/F2/F3 + 会话头菜单两项债 + About build 号；Steven UI 线 Chats/New chat 方案落地 | Android PM + iOS PM + Steven UI 线 | `client/android`、`packages/ui`、`client/ios`、`docs/` | F1 `38ae418`、iOS/Android 0.3.11 bump `d0a93cb`/`38ae418`；F2/F3 `2dc202b`；菜单键盘导航/aria-label 去重与 About build 号 `f6aa29e`；Steven UI 线 Chats/New chat 两步向导与界面优化收口 `1157774`；后续版本 bump 至 0.3.12 `62c32d7` 起，直至 0.3.19 `ac8d987`/`b50a10b` | — |
| Disappearing messages（B1） | 已完成 2026-12-17（代码与提交链齐；0.3.19 验收已停止作废，待 0.3.20） | 本地定时清理（内层 `exp`、`messages-expired`、schema v9）、入口迁至设置页 | 总架构师（契约/设计）+ 内核 + 双端壳 + 共享 UI + 服务端 | `crates/`、`packages/contracts`、`packages/ui`、`client/`、`server/`、`docs/` | 契约 v8 `de3a855`、内核 `b1780f2`、iOS 壳 `1d366c2`、Android 壳 `48e47b3`、UI 阶段 A `730f7e2` / 阶段 B `f38f780`、入口迁移 `227c13f`；服务端冷却门禁 `4b01ded`、媒体上传日限 `9e90822`；版本 `ac8d987` / `b50a10b`（0.3.19）；0.3.19 验收停止作废见 `_meta/acceptance-batch-20261217.md` §4.1 | — |
| NL-0 | 进行中 | 契约 v9（B2 + C-17/C-18 + 下次登录） | Nova 线 | `crates/keel-contracts`、`packages/contracts`、`docs/contract/`、`docs/tech/requirements.md` | `CONTRACT_VERSION=9`（工作区未提交）；设计依据 `_meta/design-disappearing-messages-next-login.md` rev4 | — |
| NL-1 | 待命（依赖 NL-0 提交） | 内核「下次登录」清理 | 待主 PM 放行 | `crates/keel-session`、`crates/keel-core` | 任务单 `_meta/task-nl1-kernel.md` | — |
| NL-2 | 待命（依赖 NL-1 收口） | 双壳「下次登录」清理 | iOS PM + Android PM | `client/ios`、`client/android` | 任务单 `_meta/task-nl2-shells.md` | — |
| NL-3 | 进行中 | UI 5 项（下次登录） | Steven UI 线 | `packages/ui/**`、`docs/design/ui.md`、`docs/design/prototype.md`、`prototype/index.html` | 5 项进行中，未完成 | — |

**并行与顺序**：整体顺序为 **Phase 4 收口 → P0 权限中心 → S0a → S1（已完成）→ S0b（已完成）→ S2 → S3 → S4 → S5**；P0 不与消息 MVP 并行。S1 已按 S0a 落地（`server/`，WS 仅握手桩），S1b 已补全 WS 帧协议与回执账本（2026-12-10 完成）；S0b 已于 2026-12-09 冻结帧协议与 IPC 事件，S2 已完成（2026-12-10），进入 S3（S3 依赖 `keel-session` 与共享 UI，按顺序推进）。S0b 是 **S2/S3 的前置**。写入按目录互斥（2026-12-09 用户批准）：同一时刻一个会话只写同一批文件，四组泳道互不重叠——总架构师（`docs/contract/`、`docs/tech/`、`packages/contracts/src`、`crates/keel-contracts`）、Cloudflare PM（`server/`）、Android PM（`packages/ui`、`client/android`）、iOS PM（`client/ios`）；共享构建清单仍由主 PM 单点修改。

**契约命名**：以本计划下文的命令表为**起点**冻结（`v3-draft.md` 原有内容不是终稿，且与 `ipc-matrix.md` 不一致）；S0a 已在同一提交把 `ipc-matrix.md`、`v3-draft.md`、双端契约与检查脚本改成同一套；本计划不维护第三套命令名。

## 分工

- **总架构师**：S0a/S0b 契约、测试向量与跨端语义；可改 `docs/contract/` 与两端契约源文件（`packages/contracts/src`、`crates/keel-contracts/src`），契约清单变更走主 PM，不改产品实现代码。
- **Cloudflare 开发经理**（`local_2a3c71d7`）：S1、S6 服务端；只写 `server/`。`server/` 作为**独立包**（自带 `package.json` 与 lock），不加入根 workspaces；若后续要加入，由主 PM 单点改根清单。
- **iOS 开发经理**：S2 共享内核（含 HTTP/WS 客户端）、S4 iOS 同步；S2 期间不与 S1 抢共享清单。
- **Android 开发经理**：S3 共享 UI 与 Android 壳；共享 UI 先在此验收，再交 iOS 同步。
- **评审**：alice（方案与契约）、david（内核）、bob（Android/共享 UI）、iOS 评审（iOS）；只读，可并行。
- **设备**：Merria 负责 Android 真机与模拟器操作，kavin 负责 iOS；S3/S5 由两端 PM 编排。
- **主 PM**：拆解、派发、审 diff、提交、checkpoint；不写实现代码；共享清单（根 `Cargo.toml`、根 `package.json`/lock、共享 crate 与 `packages/ui` 清单/tsconfig）单点修改。
- `cargo test` 与相关测试命令仍由用户运行；验收类长命令由平台 PM 派子 agent 执行。

## 本地联调

- **网络层归属**：HTTP 与 WS 客户端都在 Rust（`keel-session`）；WebView CSP 只允许 self/ipc，不直连服务端，与「WebView 不直接访问 Cloudflare」一致。因此 iOS ATS 与 Android cleartext 策略不适用于应用流量；若将来动用平台栈或 WebView，才需要 dev-only 的 `NSAllowsLocalNetworking` / 明文例外。
- **base URL**：由构建期环境变量或 debug 配置提供，不在 UI 里硬编码；release 只允许 HTTPS，不得走明文。
- **iOS 模拟器**：`http://127.0.0.1:8787`（模拟器与 Mac 共享 loopback）。
- **Android 真机**：使用 Mac 局域网 IP，服务端以 `wrangler dev --ip 0.0.0.0` 启动（默认只绑 localhost）；手机与 Mac 同一网段，必要时放行 macOS 防火墙。
- **Android 模拟器**：`http://10.0.2.2:8787`（模拟器访问宿主 loopback 的标准别名）；用局域网 IP 也可，但要多走防火墙与网段条件。
- **iOS 真机**（如需）：局域网 IP；iOS 14+ 首次局域网访问会弹权限框，属预期（S5 用模拟器，不会触发）。
- **调试日志**：记录 base URL 的主机部分与连接状态，不记录 token 与请求正文。

## 测试与调试（贯穿各阶段，不单列里程碑）

**测试分层**

- **服务端（S1/S6）**：每个路由至少 1 条成功 + 1 条失败用例；固定向量契约测试；D1 覆盖去重/seq 分配/配额/TTL/关系与拒绝拉黑/refresh 轮换与复用吊销/解除拉黑冷却，Mailbox DO 覆盖推送与 WS 实时态；用 `wrangler dev` + vitest/miniflare 本地跑，由 Cloudflare PM 执行并归档证据。
- **内核（S2）**：`docs/contract/vectors/` 的同一份 JSON 由 Rust 与 TS 测试共同读取；状态机、错误码映射、zeroize、本地库密文落盘与锁定不可读各有用例；WS 重连与重复投递、ack 幂等、请求过期、发送重试各有用例；`cargo test` 由用户运行。
- **客户端（S3/S4）**：共享 UI 的状态与表单逻辑能单测的用 vitest；Android 走 acceptance 脚本、iOS 走 XCUITest。每个阶段新增的用例随阶段一起提交，不攒到 S5。
- **端到端（S5）**：双端矩阵；窄改动只跑相关场景，里程碑才跑矩阵，不做每次全量设备回归。

**Debug 日志（编译期 debug feature 开启；release 编入受控 logger 但不输出，并由静态检查断言）**

- 关键环节必须打点：登录挑战/验签/刷新、WS 连接与重连、发信/收信/去重、ack、请求接受/拒绝/拉黑、TTL 清理、本地库读写失败。
- 只记录：状态跃迁、错误码、消息 id、`serverSeq`、耗时、重试次数、连接状态、地址哈希（算法与盐在 S0a 定，只留哈希，不留前缀）。
- 禁止记录：助记词、密码、消息明文、密钥、token 原文（服务端用 jti）、完整聊天地址、密文内容。
- 服务端：记录请求 id、地址哈希、状态码、限流命中；不记录密文与正文。
- 客户端现有 `log_warn` 未按 debug 编译（Android/iOS 均始终编入），S2/S4 需替换为受控 logger，并加静态检查（参考 `check-android.sh` 的 strings 断言）；「显式 debug 开关」是编译期 feature，不是 release 里的运行期开关。
- **日志泄漏断言**：S2/S3 沿用 Android 15/17 的 logcat 明文扫描（助记词、token 原文、完整地址、消息明文不得出现）；S1 对日志字段做白名单断言。扫描作为阶段出口，不只靠人工评审。
- 日志字段与脱敏规则在 S0a 冻结，评审逐条核对；测试证据与日志按 run id 归档。

## 契约轮廓（S0a + S0b 已冻结）

**HTTP（S0a 已冻结，以 [消息 MVP 契约](../contract/messaging-v1-draft.md) 为准）**

- `POST /v1/auth/challenge`、`POST /v1/auth/verify`、`POST /v1/auth/refresh`
- `GET /v1/directory/{addr}`
- `POST /v1/messages`、`POST /v1/messages/status`、`GET /v1/ws`、`POST /v1/ack`
- `GET /v1/requests`、`POST /v1/requests/{peer}/accept`、`POST /v1/requests/{peer}/reject`
- `POST /v1/block/{peer}`、`DELETE /v1/block/{peer}`、`GET /v1/block`

错误体、状态码与 `ERROR_CODES` 的映射、被拉黑/不存在的不可区分错误、429 与 `Retry-After` 已在 S0a 冻结（见 [消息 MVP 契约](../contract/messaging-v1-draft.md)）。

**IPC 命令（S0a 已冻结，见 [消息 MVP 契约](../contract/messaging-v1-draft.md) 与 [IPC 矩阵](../contract/ipc-matrix.md)；下表为冻结时的起点表）**

| 命令 | 入参（草案） | 备注 |
|---|---|---|
| `session_status` / `session_login` / `session_logout` | `{}` / `{ challengeId, signature }` / `{}` | 登录态 |
| `conversation_list` | `{}` | 含未读、最后消息摘要、`pending`/`blocked` 状态 |
| `message_list` | `{ address, beforeSeq?, limit }` | 按地址分页；不采用 `conversationId` 方案 |
| `message_send` | `{ to, clientId, kind: "text", text }` | 首条请求同命令；重试复用 id |
| `message_retry` | `{ id }` | 不自动重发 |
| `message_ack` | `{ ids }` | 本地持久化后再 ack |
| `conversation_mark_read` | `{ address }` | 与 ack 区分 |
| `sync_pull` | `{ cursor, limit? }` | cursor 失效时全量刷新 |
| `request_list` / `request_accept` / `request_reject` | `{}` / `{ peer }` / `{ peer }` | 拒绝即拉黑 |
| `block_add` / `block_remove` / `block_list` | `{ address }` / `{ address }` / `{}` | 不采用合并的 `block_set` |
| `directory_lookup` | `{ address }` | 精确匹配，不返回相似地址 |

**IPC 事件（S0b 已冻结，TS 与 Rust 同时落地）**：新消息到达、请求状态更新、送达回执、关系/拉黑变化、会话状态变化、连接错误；事件只带 id、状态与计数，不带明文；共 12 个事件，见 [消息 MVP 契约](../contract/messaging-v1-draft.md) §11。

**WS 帧（S0b 已冻结）**：连接鉴权握手、帧类型（消息/ack/回执/请求控制/关系/错误）、`serverSeq` 位置、心跳与关闭码、补发批次与完成标记、重复投递的去重责任方；固定向量见 `docs/contract/vectors/ws-frames.json`。

**信封**：套件 1 = 双 ECDH（临时×静态 + 静态×静态）+ HKDF-SHA256 + XChaCha20-Poly1305，外层 CBOR、内层填充；不逐条签名。固定测试向量覆盖文字信封与 ack 控制帧；请求首条限制属于服务端契约测试，不进加密向量。文件放 `docs/contract/vectors/`。

## 验收

- **服务端**：本地 `wrangler dev` + 契约测试；固定向量与内核实现互验；DO 的去重、alarm、配额、关系双向同步各有用例。
- **内核**：`cargo test`（用户运行）；固定向量逐条通过；锁定时零化、本地库不落明文、锁定后库不可读。
- **客户端**：Android 真机（R3CRB0JSJPZ）与 iOS 模拟器（444E4F41）为两个身份；S5 覆盖请求→接受→发送→ack、重启持久化、拒绝与拉黑、TTL 过期。S3 阶段的双身份用 Android 真机 + Android 模拟器（两个安装）验证。
- **可观察量**：发送方从「发送中」变「已送达」；接收方重启后仍可见；ack 后服务端不再补发；TTL 后双方都看不到。
- **TTL**：不真实等待 7 天；选**服务端开发短 TTL 配置**（S1 提供，如 `DEV_MESSAGE_TTL_SECONDS`），客户端调试时钟只用于本地状态展示；请求 7 天过期用同一机制验证。
- **证据**：日志、截图、服务端与设备时间戳，按 run id 归档；报告按设备分开列。

## 风险与待决

- **会员缺失**：非会员只能发文字，媒体发送需会员；S6 前必须定临时口径（开发开关或先做会员），否则无法验收媒体发送。
- **推送**：本拍不联调；断线重连与前台补拉是主要替代路径，需在 S3/S4 覆盖。
- **WS 生命周期**：移动端后台断连、回前台重连与补拉；iOS/Android 生命周期差异在 S4 专项验证。
- **Cloudflare 账号**：本地开发不需要线上账号；部署到 staging/production 需要用户账号与授权，届时单独确认。
- **iOS 真机媒体验收依赖可达 HTTPS 后端（2026-12-11 已解除）**：原阻塞——预发 `keel-dev-api` 部署于 2026-12-10、早于 S6，`/v1/media` 实测 404，且账户 R2 未生效（10042）。**2026-12-11 20:49（UTC+8）用户开通 R2 并授权后，staging 已部署含 S6 的版本 `1bf18ac5`**：独立 D1 `keel-staging` + 独立 R2 桶 `keel-media-staging`（`m/` 前缀 3 天兜底删除），迁移 `0009` 已应用，七类探针全绿（401/签名 200/Range 206/ack/kind=2 去重/WS 101+4408/membership 403/过期 410/cron 实测删除 R2 对象）。生产 `keel-api` 保持 S6 之前状态（外部复核 404）。真机不能走 loopback、局域网明文被内核拒、隧道已否；本地 HTTPS + 手机安装自签 CA 的临时方案经用户评估**风险过大，不采用**（2026-12-11）。相机/后台中断/大 HEIC 等真机项与真机↔模拟器互发改为走 staging 补验，待平台冒烟与用户本人在真机会话发令后执行。
- **单设备**：新设备登录吊销旧 token 的行为需服务端用例覆盖，客户端只做最简处理。
- **契约漂移**：S1 与 S2 并行，固定测试向量是唯一对齐锚点；S0a 不接受口头约定，向量文件是唯一事实源。
- **排期**：S0a 1.5–2 天要完成命令表、双端契约落码、向量文件与文档同步，偏紧；S1 4 天、S3 5 天同样偏紧。按实际进度调整并登记风险。
- **昵称头像**：会话行在 MVP 回退为地址展示，后续接入时再改。
- **logout 与在途 refresh 的竞态（S4/S5 前必做）**：`session_logout` 未取 `refresh_guard`，与在途 refresh 并发时 `apply_credentials` 可能在登出成功后写回新 refresh token，内存会话先 `logged_out` 再 `logged_in`（david 2026-12-10 复核发现，非当批引入；iOS Keychain 落地后风险更真实）。修法二选一：logout 改异步并先取 `refresh_guard`，或 `apply_credentials` 加会话代际校验、丢弃登出后的写入。
- **已知限制（S5 收口登记 2026-12-11）**：
  - **游标加固（建议 S6 前处理）**：resume 时若服务端库重置/换库导致 `lastSeq` 小于本地游标，内核会把新消息误判为已消费而静默跳过；需在发现游标错位时重置入站游标并从 0 重新 resume、对未知帧按 id 去重。生产环境 server seq 不应重置，风险主要出现在环境迁移，但会造成静默丢消息。
  - **blocked 隐藏入站历史**：单 `relation` 字段无法区分「拒绝产生的 blocked」与「接受后再拉黑」，当前一律隐藏入站历史；如需保留后者历史，需新增关系来源字段，待产品决定。
  - **请求页超长预览**：未做 line-clamp，超长首条会撑高请求卡，行数上限待设计定。
  - **源码守卫盲点**：共享 UI 的「列表不渲染 preview」源码守卫是启发式，解构式读取不会被捕获；后续可改为字段级封装或删除列表侧字段访问。
  - **App 内看不到自己的地址（2026-12-11 staging 互验发现，产品缺口）**：创建完成页之后没有任何入口展示用户自己的地址，而地址是别人添加你的唯一方式。需在设置或个人页显示并可复制；排入后续 UI 批次。本次互验临时由 staging D1 只读查询补位（未触任何密钥列）。
  - **入站毒丸帧停流（2026-12-11 S6 验收发现，2026-12-12 已修复）**：内核按「绝不跳过未应用帧」的策略重试，达到上限后停止 supervisor（2026-12-13 起改为：8 次无进展后转 30s+jitter 低频无限重试，有进展即回 1/2/4/8/16/30 短退避；永久停止仅剩 4400/4403/4409 与 4401 二次失败，网络门关闭仍 fail-closed 退出）。S6 复验遇到一条服务端热更新中间态遗留的 kind=2 消息（envelope 317B、无 `media_objects` 行），apply 恒失败使 B 入站永久卡住。服务端侧已由 E 最终版杜绝产生。修复：终态坏帧降级占位（可归属）或隔离（不可归属）并推进游标，暂时性失败仍重试，WS 层不再 close 4400；原始日志确认 `reason=apply Internal`（seq=17）。提交：契约 `undecodable` 38762a6、内核 `42bd0b6`、游标持久化 `aef50de`、共享 UI `bf94b75`；设计见 `docs/tech/poison-frame-design.md`；用户实测内核 256/256。未做设备级真实毒丸帧验证（需要时按 1a 方式申请）。**另列对齐项**：代码对 4400 自动重连、契约 §9 写不自动重连，待总架构师与 iOS PM 对齐后再改（2026-12-13 已对齐：`close_policy` 对 4400 返回 Stop、不自动重连，与契约 §9 一致；用例 `a_4400_close_stops_without_ending_the_session` 断言 connects==1）。
  - **真机测试误选真实相册资产（2026-12-11 安全事件，已收口）**：iOS 真机媒体验收时从设备相册选择了真实照片，其中一张疑似证件照、一张疑似恢复短语截图，可能经 staging 投递给测试对端。处置：两侧本地证据与测试包全部删除；服务端只存密文且经 media ack 已删除，R2 全量扫描确认无任何图片对象与孤儿对象；用户确认该恢复短语属**无资产的测试钱包**，未造成实际资产损失；仍按规范更换身份，该助记词不再用于任何测试。流程修正：媒体测试只用合成图，禁止从相册选真实照片，助记词/密码界面禁止截图。本条仅记录事实，不含任何短语或图片内容。
  - **预发 WS 未认证关闭延迟（2026-12-11 观察项）**：未认证 WS 连接在预发实际约 15s 才收到 4408（本地 dev 约 5s，与 DO alarm 调度有关）。关闭码与语义正确，先记录不改；若真机联调出现可见异常再处理。
  - **后续 UI 批（2026-12-11 真机观察）**：① 图片全屏查看器点击背景不关闭，只能点右上角（实现缺口）；② 关闭查看器后疑似「点透」到底层图片立即重开（待最小复现，确认即按事件穿透 bug 处理，优先级高于 ①）；③ 设置/个人页看不到并可复制自己的地址（见上条）。
  - **Android HTTPS 全面失效（2026-12-11 staging 发现，阻断级，修复中）**：reqwest 0.13.5 的 rustls 走 `rustls-platform-verifier` 0.7.1，全仓从未初始化该验证器，Android 首次构造 HTTPS/WSS 客户端即 panic（`Expect rustls-platform-verifier to be initialized`），tokio 任务不 settle 导致请求永久挂起、Chats 卡加载。模拟器与真机均复现，production 的 HTTPS 同样受影响；此前未暴露是因为 Android 一直用 `http://127.0.0.1` + adb reverse，HTTPS 路径从未被跑过。修复：启动时用 JNI Context 初始化，失败关闭并给明确错误，禁止 panic；验收补一条 HTTPS 探针（request_list 10s 超时即 FAIL）。
  - **真机发图误判（2026-12-11 staging 真机发现，已定性）**：kate 真机相机发图，服务端已落库并送达对端，客户端却报「图片发送失败」（上传进度 100% 后）。取证：REST 统一 20s 总超时覆盖 DNS/建连/TLS/上传/响应（`transport.rs` 的整请求超时，reqwest 仅 HTTP/1.1）；staging 50 次复现 p95 2.2s、无 >5s 样本，故正常路径不会触发 20s。关闭 VPN 后所有请求立即到达并成功（服务端计数、media_objects、R2 对象、delivered ack 齐全），失败时 token 仍有效（401 排除），**未到达的请求发生在设备 VPN 链路上，服务端与配置无异常**；已确认的两条「失败」实际均已送达（1.66MB 图片、103KB 语音），属客户端状态误报。结论口径：**VPN 环境下传输失败，机制未定；至少存在「未离机」与「到达 Worker 但上传/落库未完成」两个故障点**。同时记录「媒体下载 100% 后约 2 分钟才渲染」的预发时延观察。（2026-12-12 更新：用户决定该 ~20 s/VPN 现象不再由 Keel 侧跟进，排查暂停；本条历史记录与证据保留，不改归属。）
  - **传输失败定向证据（2026-12-12 Cloudflare 侧核实）**：以下为服务端侧证据，只是**旁证**；A1 的客户端分类依据是 reqwest 标志（connect/timeout/body），不是服务端是否到达。两类失败分开记：
    - **未离机（零痕迹）**：13:12Z / 13:15Z 首试在服务端零痕迹，请求未到。
    - **到达 Worker 但上传/落库未完成**：媒体侧 `media_upload_sender_day=6` 次上传尝试，`media_objects` 仅 3 行；3 次请求到达 Worker 但在落库前失败（限流计数在读体前，证明请求已到 Worker）。
    - **最终送达与重试语义**：13:25:39.236Z / 13:30:37.759Z / 13:32:49.970Z 三次重试，均 acked；该身份当日 `msg_send_sender_day=7`、落库 7 行一一对应。现场每次重试都是**新 message id**（无同 id 重放），不是幂等重发，也不是去重命中。
    - `media_objects.created_at` 比消息落库早 0.5–3s（上传先于消息，正常）；R2 中 2,140,810B 无对应行的对象属 13:55Z 后事件，不处理。
  - **客户端 VPN 韧性与状态机（2026-12-11 待修批次）**：① 传输失败后不复用连接池、首次重试前主动丢弃死连接；② 分阶段超时与错误分类（dns/connect/tls/write/first-byte/server），「请求未发出」与「已发出无响应」分开上报；③ 20s 整请求超时对小带宽隧道过紧，改为「活跃超时 + 整单上限」；④ `/v1/messages` 超时后先做幂等状态查询再判失败，修复「成功报失败」。
    - 设计约束（2026-12-12）：④（B 阶段）＝超时后对**同一 id** 做 status 查询 + 一次同 id 幂等重发；「新 id 重试」是另一件事（现场故障的实际表现，见定向证据条目），两者分开表述、不得混同，状态查询也无法覆盖跨 id 重试。
    - 媒体失败归类：uploadId 幂等允许「到达 Worker 但未落库」后安全重传，此类失败归 `failure_kind=network`（可自愈）；4xx 与会员拒绝归 terminal，不重试。
    - 媒体上传超时后的幂等重发列为可选阶段 D；A2 只改超时参数，不扩范围。
  - **假「已发送」（2026-12-11 取证发现，已由 c557d5d 修复）**：草稿流重试时 `client_send` 返回 `failed`，但 `MediaSession` 不检查响应状态就显示「已发送」（`media.ts:604-614`），存在「界面显示已发送、实际未送达」的假象；修复后命中失败态不再显示为已发送，失败气泡的 Retry 不受影响。
  - **事件记录（2026-12-12）**：
    - **诊断脚本误读真机**：adb 未带 serial 导致误读 A 真机；已在 `cb84ca6` 修复，规范明确「多设备歧义必须报错，不猜设备」。
    - **kate 越界发请求**：已按流程处置，一条请求留痕，保留不清理。
    - **iOS onboarding 自动化**：真机因安全遮罩不可用，不正式化（仅人工验证）。

## 消息前向兼容：未知类型展示（S6.5，2026-12-11 立项）

**背景**：新增消息类型后，未升级的客户端会收到它。2026-12-11 用户要求把「未知类型的消息展示 + 请升级客户端」固化为设计并排期。

**现状**（核实于 2026-12-11）：
- 外层信封 `kind` 服务端只接受 1（文字）/2（媒体）；新增外层类型要求服务端先升级，否则 400。滚动升级约束：**外层 kind 只能先服务端后客户端**。
- 内层（加密）类型由 `keel-core envelope::parse_inner` 解析，未知内层 kind 落到 `InnerPayload::Unsupported(kind)`（不报错）；`keel-session` 会正常落库、ack 语义不变，但 DTO 只有 `Text`/`Media` 两值，UI 对未知类型渲染为**空文本气泡**，无任何提示。
- 无预留的 unknown 状态位、文案或 UI 分支。

**设计**：
1. 契约（`crates/keel-contracts` + TS）：`MessageKind` 增加 `Unknown` 变体（携带原始内层 kind 数值，仅客户端使用，不经服务端）；旧 DTO 字段不变，新增值为前向兼容。
2. 内核（`keel-session`）：`open_row_inner`/list 组装时把 `Unsupported(kind)` 映射为 `MessageKind::Unknown(kind)`；保留原始信封与行，不解析内容、不触发下载；ack/过期语义与文字一致；升级后同一行按新解析逻辑重新展示（无需重新下载）。
3. 共享 UI（`packages/ui`）：`Unknown` 渲染为一条灰色系统行，本地化文案：en `This message was sent by a newer version of Keel. Update the app to view it.` / zh-Hans `此消息来自更新版本的 Keel，请升级后查看。`；不可点、不显示发送状态以外的操作；会话列表 `lastPreview` 用同一文案的短形式（或沿用既有折叠规则）。
4. 服务端：不需要改动；未来外层新 kind 的兼容属于服务端先行升级的独立决策，不在本项。

**排期**：排在正在进行的 UI 批次（发送方回放 + WebView 关闭缩放 + networkGate 重试，批次 3）**之后**、媒体跨端互通轮之前；不打断当前 S6 媒体验收与消息可靠性修复。估 0.5–1 天（契约 + 内核映射 + UI + 测试）。

**进展（2026-12-12）**：
- 阶段 1 契约 `d904aff`：`MessageKind::Unknown{innerKind}`（u64，精确到 2^53−1），`message_send` 输入层拒绝；文档 §6.2.2 精度说明 `a2f8860`。
- 阶段 2 内核 `4055a61`：`Unsupported(n)` → `Unknown{inner_kind:n}`；`is_sendable` 入口守卫 + `non_exhaustive` 兜底失败关闭；未知行零内容、零下载，ack/过期语义同文字；请求卡与列表两条 preview 路径均为空（clark 两轮评审通过）。
- 阶段 3 共享 UI `9a2083a`：灰色系统行 + 中英文案，非交互，unknown 不触发缩略图预加载；会话列表 preview 为空时沿用既有兜底规则，不新增短文案。
- 单测（用户运行）：`keel-contracts` 46/46、`keel-session` 228/228（约 110s）、`@keel/ui` 161/161。
- 阶段 3 iOS 验收（2026-12-12，模拟器 iPhone 17 / iOS 27.0，UDID `444E4F41…`）：用临时 `dev-tools` 注入 `{t:99}` 走真实入站链路。首轮 4/5 PASS，长按露出 WebKit 原生选择菜单；`3d9fd2f` 补 `-webkit-user-select`/`-webkit-touch-callout` 后文字不可选中、复制粘回无内容，残留菜单经空白处对照证实为 iOS 27 WKWebView 通用行为，按「实质通过」收口。临时注入 5 处改动已全部还原，`git grep dev-tools/dev_inject` 无命中。
- Android 长按项（2026-12-12，emulator-5554 / API 36，新包）：CDP 注入同 class/结构合成节点（非真实入站），长按 1.6s 无选择/复制菜单、选区为空、点击无响应——PASS，结论仅对 CSS 交互有效。
**验收**：构造 `Unsupported(99)` 内层消息 → 双端显示升级文案（en/zh-Hans 各一）、不崩溃、不下载、不误报失败；按 id 幂等重放后不重复；升级解析后同一行可正常展示（以解析映射单测覆盖）。



> 本次只决策接入路径，尚未部署；具体部署方案由 Cloudflare PM 另出。

选定 **域名 NS 迁到 Cloudflare + Worker Custom Domain 单跳**，不经 Pages 转发。原因：Workers Custom Domain 要求域名的 zone 在 Cloudflare（官方明确 Workers 不支持 NS 不在 Cloudflare 的域名）；外部 DNS 只能把子域 CNAME 到 `*.pages.dev`、apex 必须迁 zone；Pages 转发虽然现行 Standard 价下 service binding 不二次计费，但多一跳、多一套项目，且 Pages Functions 能否处理 WebSocket 升级（101）官方文档没有承诺，聊天主链路依赖 WS，不能押未文档化行为。

回退条件：若将来必须保留外部 DNS，才回退「Pages 子域 CNAME → Functions（service binding）→ Worker」，且 WS 必须先做 PoC，或另开 Cloudflare zone 的子域直连 Worker。大陆合规另案：Cloudflare China Network 的官方支持清单未列 D1、Durable Objects 与 Pages（仅列 Workers、service bindings、WebSockets 等），现架构不能直接套用，需与 account team 确认后另立方案。

## 完成定义

P0 权限中心与引导期网络口径（2026-12-22 收窄：iOS 仅未作答时一次性说明卡 + `/v1/health` 探针例外、无引导期失败层、Android 零网络、其余按需请求不变）完成、S5 矩阵全绿、各阶段测试随阶段落地、S0a 的 debug 日志与脱敏规范经评审核对、S0b 的 WS/IPC 事件契约无阻断、alice/bob/david 与两端评审无阻断、用户 checkpoint 通过后，本计划文档归档；媒体与会员另立计划。Phase 4 的 `kernel-integration-plan.md` 作为内核接入记录保留（两端壳已依赖 `keel-session`），不再驱动排期，后续计划以本文件为准。
