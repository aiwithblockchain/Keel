# S6 媒体第二拍 · Checkpoint 材料

> 2026-12-11 主 PM 准备，供用户拍板后开工。依据：[媒体契约增量（已冻结）](../contract/media-v3-draft.md)、[产品需求 4.3](../product/requirements.md)、[技术要求 2.3.5](../tech/requirements.md)、[消息 MVP 计划](messaging-mvp-plan.md) S6 行。

## 0. 现状（2026-12-12 更新）

- **契约已冻结**：`media_upload` / `media_download` / `media_ack` / `media_cancel` 四命令、`media-upload-progress` / `media-download-progress` 两事件已进 `CONTRACT_VERSION = 4`，DTO 在 `crates/keel-contracts` 与 `packages/contracts`。
- **实现已在 main 落地**：内核 media 四命令（分片上传/下载、进度事件、本地持久化）、共享 UI 媒体界面、iOS/Android 壳的媒体能力、服务端 R2 路由与 cron 清理均已进 main；预发已上线，生产待 S6 收口随本项上线。
- **会员**：服务端按 `MEDIA_MEMBERSHIP_ENFORCED` + `memberships` 表校验上传；会员购买/权益本身仍未实现，按 §1 临时口径。
- **预发验收环境（2026-12-12 核对）**：staging Worker `1bf18ac5` 已含媒体全套路由并通过探针；R2 `keel-media-staging` 已绑定、公共访问关闭；用户已批准预发 `m/` 生命周期 3→8 天（执行中，仅预发，不改生产口径）。联网验收用例可用，无需再等确认。
- **产品口径（2026-12-12 用户澄清）**：点对点加密聊天，服务端在接收方确认收到（ack）后清除媒体（tombstone `acked` 后下载 404），接收方必须自行保存。因此**不存在「缩略图 / 原图」两档**——收图即下载原件并本地保存是正确设计；缩略图只是客户端解密后本地生成的展示/存储派生物（可选实现，不经服务器、不是上传对象）。preview 变体不参与收发、不作为缺口，已从 backlog 移除。壳生成的 ≤320 px 预览只用于发送前本地展示，不上传、不作为独立对象。

## 1. 拍板结果（2026-12-11）

1. **会员临时口径**：服务端环境变量 `MEDIA_MEMBERSHIP_ENFORCED`——生产开、本地/预发关；不再用编译期 feature 开关。正式会员/IAP 另立计划。
2. **范围**：S6 = 图片 + 语音，一对一、已接受会话内；首条请求仍仅文字；视频/文件不做。
3. **语音时长上限**：60 s，到时长自动发送并截断。
4. **图片处理**：统一转 JPEG（质量 80，透明通道填白）；长边 ≤1600 px、预览长边 320 px（实现阶段可按实测微调）。
5. **下载策略**：图片进入会话自动下载预览/原图，语音点播；移动数据提示随权限中心。
6. **R2 部署**：bucket 名称/区域/生命周期由 Cloudflare PM 出方案，创建前向用户确认；`media_ack` 即删 + 消息 TTL 7 天清理；tombstone 保留按契约（expired 最长 14 天）。
7. **上传格式（R2）**：`media_upload` 请求体用**原始字节**（`application/octet-stream`），`uploadId`、`sha256` 放请求头，不用 base64 包一层。
8. **收件人绑定（R2）**：上传请求新增 `to` 字段；媒体对象记录 owner + recipient；sign / ack 只允许会话双方操作。
9. **上限口径（R2）**：10 MB 按明文计量；标准密文精确长度 `C(n) = 24 + n + 16 × max(1, ceil(n / 1,048,576))`（24 B header + 1 MiB 分块 XChaCha20-Poly1305、每块 16 B tag），10 MiB（10,485,760 B）→ 10,485,944 B（开销 184 B）；服务端密文上限 10 MiB + 128 KiB（10,616,832 B，宽松兜底：含 130,888 B 余量、只计原始密文 body 字节、不反推明文；2026-12-18 D11 核定）。
10. **R2 删除兜底**：R2 删除失败不阻断 ack/cancel 主流程，只靠 cron 兜底清理。

## 2. 工作拆分（预计 4–5 人天）

| 块 | 负责人 | 状态（2026-12-12） | 内容 |
|---|---|---|---|
| 契约 + 内核 | 总架构师（david 评审） | 已落地（main） | 契约补齐 `media_upload` 的 `to`、上传头部名与错误码（`CONTRACT_VERSION` 保持 4）；media 四命令、内容密钥与加密（套件 1 扩展）、分片上传/下载与进度事件、受保护临时文件、取消、幂等重试（同 uploadId 同密文）、先传后发与消息关联 |
| 服务端 / R2 | Cloudflare PM（elon 评审） | 已落地（main）；预发已上线，生产待 S6 收口 | R2 绑定；上传/下载/sign/ack/cancel 路由；owner+recipient 校验；密文上限 10 MiB + 128 KiB（10,616,832 B，宽松兜底，见 D11）与限流；`MEDIA_MEMBERSHIP_ENFORCED`；`media_tombstones`；cron 清理与删除兜底；固定向量与 R2 集成测试（miniflare 本地 R2） |
| 共享 UI + Android 壳 | Android PM，先实现并验收再交 iOS（bob 评审） | 已落地（main）；模拟器验收进行中（Marry：1/3/4/5） | 图片选择/拍照与统一转 JPEG、语音按住录音与取消、上传/下载进度、失败重试、图片预览与全屏、媒体气泡、按需权限请求；Android 权限、MediaStore、录音、前台服务、锁屏与退出清理 |
| iOS 壳 | iOS PM（clark 评审） | 已落地（main）；模拟器验收进行中（kavin：P1–P4/P6/P9） | PHPicker/相机/麦克风/AVFoundation/受保护临时文件/后台上传策略、锁屏与退出清理；同步共享 UI |
| 设备操作 | Merria / kavin | 模拟器批次进行中；真机/权限项待用户发令 | 真机与模拟器安装、系统权限弹窗应答、录屏/logcat 与证据归档 |
| 文档原型 | frank | 已落地（本次同步） | 本 checkpoint、`ui.md` §2.10 与原型媒体状态对齐 |
| 主 PM | keel项目经理 | 进行中（收口协调） | 协调、评审、提交与对外口径 |

状态口径：**已落地** = 代码在 main；**待验收/待执行** = 已落地但双端验收或生产上线未完成；**真缺口** = 未实现或与契约不符。已知非缺口：全屏查看已接 `media_download`（仅 `MediaViewer.tsx` 头注释过期，属注释修正）；「取消无服务端路由」属预期——cancel 为 UI→core，服务端靠 abort + TTL 兜底。截至本次核对无真缺口。

内核第二步（2026-12-11 david 复查）已落地：

- `message_list`（`messages.rs` 的 `kind = KIND_TEXT` 过滤）与 `conversation_list`（`conversations.rs` 同）已改为 `TEXT | MEDIA`。
- 会话行最新一条是媒体时的口径：`preview` 为空或固定文案（不渲染内容）；`lastMessageStatus` 照旧取该消息状态。
- 第二步落地前的 fail-closed 断言（media send 返回 `INVALID_INPUT`）已删除，换成正常媒体发送用例。

验收执行状态（2026-12-12）：

- 双端模拟器批次用户已放行：iOS 由 kavin 执行 P1–P4/P6/P9；Android 由 Marry 执行 1/3/4/5。依赖服务端/R2 的项先报可达性，不可达记 `BLOCKED`，不用本地 mock 冒充。
- 真机/权限项（相机、麦克风授权弹窗、`NSFileProtection`、后台/锁屏上传与中断、锁屏/录屏遮罩）等用户另行发令。
- 毒丸帧（第 12 项）本轮只走现有内核/UI 单测，不做 E2E 注入；如需设备级演示，按 1a 临时注入另行申请。
- 两处既有 UI 差异（大小/格式无专属文案；上传无取消入口、下载离页不取消）已定为后续小批 backlog，不进本批、不阻塞验收。（2026-12-18 D33 `233b959` 已修尺寸/格式专属文案与中文输入法首击；上传取消入口/离开会话取消下载与提示仍属产品口径待定，见 `_meta/tech-debt-backlog-20261217.md` D33）
- 转码核验证据局限：q80 无法从产物直接读取，只能以代码常量 + 体积/目视佐证，验收报告须标注。
- iOS F 项处置（2026-12-12 用户决定）：不新建测试关系、不补测；以 Android「请求态媒体入口隐藏」PASS + 共享 UI 同一组件 + 服务端首条请求媒体拒绝用例为依据，iOS 记 BLOCKED（需新对端关系）。
- 登出与已收媒体（2026-12-12 用户决定）：显式登出与 end_session（4403/4409/401）**均不清任何本地持久化数据**（消息、已收媒体、草稿均保留；未下载对象的元数据行保留），只清会话凭证、解锁态与解密查看缓存；本地数据以密文/受保护形态落盘，登出不删无风险。现有 `clear_media_persistence()` 删除入站媒体行属缺陷，独立小批修复（内核 `session.rs`，双端共享，排在 4400 之后；已修复：563f45b 后批次，2026-12-12）；本批 H 只验锁屏，不执行登出步骤。
- Android 模拟器验收：item 3（全屏查看）功能 PASS；preview 变体机制本批未实现、不适用；`.viewer-notice` 失败路径未覆盖（入站图均已本地化且设备受限），记为未覆盖。
- 用户已跑 Android 壳 `cargo test -j 4 --manifest-path client/android/src-tauri/Cargo.toml -- --test-threads=4`：57/57 通过（30.84 s，2026-12-12）；workspace 256/256 早前已由用户跑过。
- 用户已跑 `cd server && npm test`：29 个测试文件、299 用例全通过（12.37 s，2026-12-12）；stderr 中的 internal error 行均为故意注入失败的负向用例日志。
- 用户已跑 `cd server && npm run typecheck`：`tsc --noEmit` 无输出，通过。
- 共享 UI 秒级测试主 PM 自跑 `npm test -w @keel/ui`：162/162 通过（257 ms，2026-12-12）。
- 测试归属：`cargo test`（workspace 与 Android 壳）及 `cd server && npm test` 由用户运行；`npm test -w @keel/ui` 秒级自跑。
- **S6 收口（2026-12-12，跨端模拟器终版合并报告）**：iOS 444E4F41（iPhone 17 / iOS 27.0，身份 225d）A/D/G/J/H PASS；Android emulator-5554（API 36，身份 4p，staging-debug sha 0ba50efd）发送侧 seq3–8 全 delivered。C N/A（单档无 preview）；单条多附件 BLOCKED（共享 UI 单附件/条，J 以连发 3 条作并发证据）；F BLOCKED（不新建关系）；登出跳过（缺陷另批）；E 双口径（修复前 UI 可构造、修复后以内核用例为准）；B 收侧本轮无样本，记未覆盖。8v 首投为执行侧在旧测试会话误发，非客户端 bug；225d 重测 seq7/seq8 通过。代码基线 main @ 67f44c1（其后仅文档）。iOS 证据 `/tmp/keel-ios-s6-media-ev/`（已要求转存 `_meta/staging-20261211/cross-ios-20261212-ios/`），Android 证据 `_meta/staging-20261211/cross-ios-20261212/`。观察/缺陷：permission_get 与 OS 授权不一致（缺陷候选）、iOS 网络层无 os_log、delivered 回写依赖对端在线（非缺陷）。
- 收口结论：S6 媒体主体与跨端链路验收通过；生产 R2 按用户 2026-12-12 决定进入执行（§9.6）。
- **生产上线完成（2026-12-12）**：生产 Worker `8b99316a`（含迁移 0009、`keel-media` 桶、`m/` 15 天 lifecycle、签名 secret、`MEDIA_MEMBERSHIP_ENFORCED=true`）；回滚点 `3a7c8448`。探针：404/401/426 正常，WS 未 auth 约 17s 后 4408（既有口径）；完整媒体链路因生产无会员数据、上传会 403 属预期，留待会员口径补测。预发现为 `3de8d713`（含 b53dee0 与 observability）。详见 `server/DEPLOYMENT.md` 头部。**2026-12-12 用户决定**：会员/IAP 暂缓期间生产 `MEDIA_MEMBERSHIP_ENFORCED` 改为 `false`（媒体对所有用户开放，上传已有账号级限流 30/min、300/day），会员落地后改回 `true`；完整媒体链路探针因此可用普通测试账号补测。
- **生产端到端验收通过（2026-12-12，address v1（keel 前缀）口径）**：Android 真机 R3CRB0JSJPZ（SM-F711U1 / Android 15 / APK sha 0ae23bd8…6502f6 / 0.1.0-1000）与 iOS 模拟器 444E4F41（iPhone 17 / iOS 27.0 / 构建 949fe82）连生产 `https://keel-api.dessage.org`，全新生产账号（尾位 xst9z / 3lwcn）。a–e 全 PASS：首请求与接受；双向文字 delivered；双向图片（列表停留不预取→进会话 3.7s 自动下载→本地持久化；R2 两段核对：ack 前对象存在 25,865B 密文、ack 后删除、tombstone acked 与原 7 天 TTL）；锁定/强杀后由本地密文物化（Android 飞行模式复测无下载请求，logcat 无 media fetch）；双向语音点播（点按才下载、边下边播、ack 删对象）。证据 `_meta/staging-20261211/prod-acceptance-20261212-{ios,android}/`。观察：中文输入法组合态吞首次发送点击（脚本可达性，记 backlog）；iOS 快照竞态一次 FAILED 不影响结果；FLAG_SECURE 截图全黑、以 DOM/JSON/logcat 取证；Rust stderr 进 logcat（`I/RustStdoutStderr`，keel-net-diag 可见）。该轮账号为 keel 前缀最后一批，地址改 kl 后（提交 50e3df2…b697665）需重建账号做最小复验。
- **地址前缀切换生产执行与最小复验（2026-12-12）**：生产 Worker 切 `5bd536c2`（kl/klt，回滚点 `c0444a6a`），生产 D1 清 token 后按用户定调（开发阶段无真实用户、不留旧数据/备份）整库清空（16 表 133 行，`d1_migrations` 保留）。两端以新内核重建（iOS 产物 c7022cf4…78dd、Android release fac7f595…edf5，修复两处 release R8 keep 缺陷），清数据重装后全新建号（iOS 尾位 HQ2JA / Android 尾位 6CZEF，均 64 字符），界面显示大写 `KL1QYP…`。最小复验 PASS：iOS 首条文字 3s 内被 Android 请求页看到、接受后 delivered、回信双向显示；切换前旧环境下「新请求不显示」在干净环境未复现（判为旧 keel 数据/账号遗留所致）。媒体链路未重测（地址前缀不影响媒体，此前已完整 PASS）。证据 `_meta/staging-20261211/prod-acceptance-20261212-{ios,android}/kl-switch/`。
- 请求丢失排查（2026-12-12）：用户决定「先不管，当前测试没有问题即可」——排查暂停；staging 观测保留（3de8d713），内核分段计时诊断暂不排期。暂停前取证：基线/冷启动无 20 s 超时；飞行模式登录为快速 DNS 失败（<10 ms）、非 ~20 s 挂起；恢复网络登录 1.27 s 成功。证据保留在 `_meta/staging-20261211/login-timeout-diag/`。**来源核实（2026-12-12，Veyl PM 取证）**：该 ~20 s/VPN 现象不是用户原话；来源是 2026-12-11T13:49Z 另一个 keel 项目经理会话（local_cdc301cc）直接发给 Veyl 子会话 bob 的消息，称「在 iOS 真机上观察到 VPN 开着时媒体上传未离机、等满 20 s 失败」；Veyl PM 已撤回「用户最初报的」这一错误归因。用户决定先不跟进、排查暂停，Keel 侧不再追查。

## 3. 验收矩阵（S6 出口）

- 双端互发：相册图片、拍照图片、语音（按住/上滑取消/到时长上限）。
- 语音到限：录满 60 s 自动停止并发送，截断长度正确，气泡时长显示 1:00。
- 图片转码：透明 PNG 填白后保存为 JPEG，EXIF（含 GPS）被去除；长边 ≤1600 px、质量 80；≤320 px 预览只作发送前本地展示，不作为上传对象。
- 接收策略：图片进入会话即下载原件并本地保存（服务端在接收方 ack 后清除媒体，不能二次下载）；缩略图由客户端解密后本地生成（可选，纯本地派生）；语音点播——到达时不下载，点按才下载并播放。无缩略图/原图两档，见 §0 产品口径。
- 会员开关：`MEDIA_MEMBERSHIP_ENFORCED` 本地/预发关闭时放行，生产开启时非会员返回 403 `membership_required`；客户端不依赖本地开关，release 包无后门。
- 边界：10 MB 明文上限（恰好与超出）、不支持的格式、首条请求禁止媒体、非会员按拍板口径表现。
- 网络：上传中断重试幂等（同 `(owner, uploadId)`、同密文）、取消后孤儿清理、下载失败重试。
- 生命周期：接收方下载成功即本地持久化（密文 + LSK 封存密钥），`media_ack` 后 R2 对象删除；7 天过期后未持久化对象不可下载；离线/锁屏重开从本地持久副本物化；登出/强制结束保留已持久化副本（含已 ack 行）与未下载的元数据行（可重新登录后再下载），只清临时查看缓存，删号删除全部本地数据。
- 安全：锁定/登出后清临时文件；日志与截图无明文、密钥、内容；WebView 不直连服务端（handle 经 core）。
- 设备：Android 真机 + iOS 模拟器为主，证据按 run id 归档，报告按设备分列。

## 4. 风险

- **R2 用量**：10 MB/条 × 7 天窗口；免费额度 10 GB，群发场景需估算，超出需成本确认。
- **后台传输**：iOS 后台上传时长受限、Android 需前台服务；失败重试与进度在锁屏后的表现要专门验。
- **大文件不经 IPC**：handle 方案的落盘位置、清理时机、崩溃残留；解密后临时文件必须受保护并及时删除。
- **会员开关误配**：`MEDIA_MEMBERSHIP_ENFORCED` 是服务端环境变量，生产必须为 on；本地/预发关闭要在部署清单中标注，避免配置被带到生产；客户端不放任何开关。
- **权限按需**：P0 口径不变——进入页面不预取权限，选图/录音时才弹。
- **本地媒体持久化占用**：接收侧持久副本随消息历史保留到登出/删号，不按 7 天自动清理、无配额；长期使用会持续占用本地存储，列为已知限制，后续再评估按容量/时间清理。

## 5. 排期与出口

- 服务端 1.5–2 天、内核 1.5 天、共享 UI 1 天、双端壳 0.5–1 天、验收 0.5–1 天；共享 UI 先 Android 验收再交 iOS。
- **开工顺序**：契约补齐（`media_upload` 增 `to` 字段、上传头部名、错误码；`CONTRACT_VERSION` 保持 4）→ 服务端与内核并行 → 共享 UI（Android 先实现验收）→ iOS 同步 → 验收。
- 用户已对第 1 节拍板（2026-12-11）；R2 方案给出并经用户确认后即可开工。S6 收口后本计划归档，会员/IAP、推送联调、多设备另立计划。
- 生产桶参数已拍板（`keel-media`、默认区域、15 天过期、不开公共访问）；生产上线延后到 S6 收口执行（见 [`server/DEPLOYMENT.md` §9.6](../../server/DEPLOYMENT.md)）。2026-12-12 用户决定：收口且终版报告全绿后，由 Cloudflare PM 直接按 §9.6 执行生产部署与探针，不再单独等放行。
