# 存储就绪与三通道并发写 · 统一设计

> 2026-12-15 设计（总架构师）。先设计后实现，本文不含代码改动。
> 版本：v7.2（2026-12-15，P1b-1 clark PASS；擦除失败定 restart-only，壳草稿写者登记为 P1 残差）。
> 依据：主 PM 2026-12-15 任务；已验收路径
> [媒体密文阶段 2/4/5](../design/media-ciphertext-storage.md)、
> [缓存清理 S7](cache-cleanup-design.md)、
> [消息 MVP](messaging-mvp-plan.md)、代码现状（行号以 2026-12-15 `main` 为准）。
>
> **2026-12-22 覆盖说明（Bug 1 · 旧引导期零网络口径收窄）**：本文旧版「引导期保持零网络」在本文的存储就绪语义下仍成立——首启 `commit`/`import` 仍只建服务，**不开 `network_enable` 闸、不启 WS、不注册 push**；网络闸与 WS 仍留给 Home。变化仅在共享 UI 侧：iOS 接受条款后首次选择创建/导入、用户在一份一次性应用内说明点「继续」后，允许调用一次固定 `GET /v1/health` 探针（无 body/鉴权/敏感参数，不 await/不阻塞本地流程）触发系统无线数据弹窗；该探针不经网络闸/不开闸/不登录/不建 WS，Android 引导期仍零网络；详见 `docs/design/network-permission-ux.md` §14。历史口径（2026-12-09）：引导期一律零网络。

## 0. 结论摘要

- **推荐方案 C′：代际令牌 + 宽限 + 单一存储栅栏（RwLock）。** 不采用单写者队列；
  P1 不新增 UI 可见状态与错误码。
- **就绪收敛为内部前置条件**：三通道"就绪"在**进入 Unlocked 的时点**、在 **blocking 池**上建立，
  早于解锁响应返回；锁屏/擦除使其失效；失败按代际闩锁，下一次解锁重试。
  不在任意 IPC 命令路径上顺带打开/迁移数据库。
- **五条不变量**：
  1. 文件先于行：密文 `tmp/.part → fsync → rename → fsync(dir) → DB 事务`；DB 绝不引用不存在的文件。
  2. 破坏者排他：清扫、内核查看缓存清理、壳缓存清理、擦除的删除段，共用一把**存储栅栏写锁**；
     写者只在**单次文件操作**期间持读锁。
  3. 代际拒绝：栅栏写锁内递增代际；写者在读锁内校验代际，代际不符即放弃写入/提交并清理自己的文件。
  4. 宽限兜底：清扫只删"无行引用且 mtime 超过 10 分钟"的条目；引用集不可读、目录不可信时一律不删。
  5. 不确定即失败关闭：擦除/锁屏期间不产生任何新文件；任一通道失败不得报告成功。
- **本次要修的三个现存缺口**（详见 §3）：
  - **G1（安全）**：擦除/锁屏后，迟到完成的媒体任务仍可重建 `media-objects/` 或写入明文 temp，
    形成被删账号的残留。代际令牌是确定性修法。
  - **G2（一致性）**：Android 的接收显示副本没有在途登记（iOS 有），清理可与物化竞争。
  - **G3（就绪）**：服务构建（含 DB 打开与迁移）今天发生在命令路径上；Android 还在
    async worker 上执行，且锁屏态也可能触发打开/迁移。

## 1. 问题陈述

### 1.1 三条通道与归属

| # | 通道 | 路径（iOS / Android） | 归属 | 内容 | 丢失后果 | 谁可以销毁 |
|---|---|---|---|---|---|---|
| ① | 消息库 | `secure/messages.db` / `messages.db`（含 `-wal`/`-shm`） | 内核 | 消息元数据、信封、媒体行（v7 起不含密文 BLOB） | 用户数据，不可恢复 | 仅擦除 |
| ② | 密文存储 | `media-objects/{sent,recv,tmp}`，与 DB 同根 | 内核 | 发送待重传对象、接收离线副本（加密） | 用户数据；服务端副本可能已按 ack 删除 | 仅擦除；孤儿由清扫回收 |
| ③ | 可再生缓存 | `media-tmp/kernel`（内核明文查看副本）、`media-tmp/shell/{received,drafts}`（壳显示副本、草稿） | 内核 / 壳 | 解密后的明文、运行期草稿 | 可再生（草稿运行期内是用户数据，不跨重启） | 锁屏/登出/退出/缓存清理/启动维护 |

要点：①与②是**持久用户数据**，③中只有 `received` 与 kernel 查看副本可再生；`drafts` 在应用存活期
是用户数据，进程死亡后的遗留按孤儿清理（用户 2026-12-12 口径）。

### 1.2 生命周期事件

| 事件 | 入口 | 今天做什么 | 期望 |
|---|---|---|---|
| 就绪建立 | 解锁/生物解锁/首启 commit/导入 | 见 §2.5（iOS 在解锁时、Android 在 `network_enable` 时、其余在首个命令时） | 进入 Unlocked 时一次建立，早于响应返回 |
| 锁屏/硬锁 | 锁钩子 + 壳清理 | 关库、清内核 temp、清壳 drafts+received | 顺序固定，期间不产生新文件 |
| 登出 | `session_logout` | 只清 `received`，保留草稿、DB、密文 | 不变 |
| 擦除/胁迫擦除 | `erase_local_data` | 关闸 → 停 WS → 擦凭证/关库 → `erase_vault_credentials`（触发锁钩子）→ 删各通道（当前无栅栏/闩锁） | 与任何在途写不交叠；残留为零或整体失败 |
| 迁移 | `MessageDb::open` | 单事务 v→8（含 v7 BLOB 行作废） | 不暴露半迁移状态；不在 async worker 上跑 |

### 1.3 需要回答的问题

1. **readiness 的时点**：UI 何时可以认为三通道可用？
2. **清扫 vs 在途写**：孤儿清扫会不会删掉尚未落行的新文件？
3. **缓存清理 vs 活跃媒体**：清理查看副本时，正在物化/正在展示的文件怎么办？
4. **擦除/登出排序**：谁先谁后，如何保证擦除后不再出现该账号的字节？
5. **迁移 vs 写**：迁移期间的写从哪里被挡住？
6. **壳/内核边界**：壳拥有 `media-tmp/shell` 与擦除编排，内核拥有 DB 与 `media-objects`；
   排他锁与代际必须跨这条边界生效。

## 2. 现状盘点（代码事实）

### 2.1 消息库（通道①）

- 单个 `Mutex<Option<Connection>>`（`crates/keel-session/src/messaging/db.rs:342`）；`open` 内依次
  `configure`（WAL、secure_delete）→ `migrate`（单事务，`SCHEMA_VERSION = 8`）→ `ensure_quarantine`
  → `reconcile`（`db.rs:349`、`556`）。
- 锁钩子调用 `close()`（`db.rs:375`）；此后 `with_connection` 返回 `Closed`，命令失败关闭
  （`db.rs:416`）。没有"就绪/迁移中"状态，也没有代际。
- v7 迁移在事务内删 BLOB 内容行并 `DROP COLUMN`（`db.rs:736`），失败整体回滚、版本不变。
- 凭证侧已有代际：`session_epoch`（`messaging/mod.rs:139`）在会话遗忘时递增，凭证写者
  "先取代际、提交前比对"（`messaging/session.rs:162`、`169`）；vault 侧另有
  `state_generation`/`lock_generation` 与 ticket 模式（`crates/keel-session/src/lib.rs:842`、`873`）。
  **代际模式在本仓库已是既定写法，只是尚未覆盖存储三通道。**

### 2.2 密文存储（通道②）

- `MediaFiles::store`：`create_dir_all(parent)` → `tmp/<hex>.part` 0600 → `write_all` → `fsync`
  → `rename` → 目录 `fsync`（`media_files.rs:111`）。失败删除 `.part`，失败关闭。
- 发送持久化：先 `files.store`，再一个事务删同 attachment 的旧待传行并 upsert 新行
  （`messaging/media.rs:790`、`797`、`798`）；事务失败时，若 `media_path_referenced` 为真则保留文件
  （`media.rs:853`）。**注意**：该函数在 DB 关闭时返回 `true`（`media.rs:247` 的 `unwrap_or(true)`），
  即"库读不到就保留文件"。
- 接收持久化：先 `files.store(recv/<media_id>.ct)`，再 `UPDATE ... WHERE ciphertext_path IS NULL`
  （`media.rs:1306`、`1308`）；未更新到行则同样按 `media_path_referenced` 决定是否删文件
  （`media.rs:1322`）。
- 清扫：服务构建时若库可用，起后台线程 `keel-media-sweep`（`messaging/mod.rs:81`、`237`）；
  先读引用集，读不到则整轮取消（`mod.rs:91`）；只删无引用且 mtime 超过
  `ORPHAN_GRACE_MS = 10 分钟` 的条目（`media_files.rs:40`、`250`）；`tmp/*.part` 也按同一宽限清扫
  （`media_files.rs:229`）；任一目录不可信则一个都不删（`media_files.rs:179`）。

### 2.3 可再生缓存（通道③）

- 内核：`media-tmp/kernel`，`prepare_temp_dir` 在服务构建时创建并清空
  （`messaging/media.rs:295`）；锁钩子清空（`messaging/mod.rs:225`）；
  查看副本写入后登记活动集（`media.rs:1352`、`crates/keel-session/src/cache.rs:43`），
  清理跳过活动文件（`cache.rs:193`），`media_download` 返回后立即解除登记
  （`media.rs:343`，注释明确"清理可删、查看器重取"）。
- 壳接收副本：iOS 在物化期间登记活动文件并让清理跳过（`client/ios/src-tauri/src/media/cache.rs:69`、
  `280`）；**Android 的 `adopt_downloaded` 没有登记**（`client/android/src-tauri/src/core.rs:1066`），
  Kotlin 清理直接删除 `received/`（`KeelMedia.kt` `mediaCleanup*`）。
- 壳清理串行：Android 一把 `CLEANUP_OPS` 互斥覆盖启动、前台到期、IPC、WorkManager
  （`client/android/src-tauri/src/cache.rs:37`）；iOS 用 `cleanup_ops`（`core.rs:2188`）。
  **但这两把锁只串行壳自己的清理，不排除内核清扫、媒体写与擦除。**
- 草稿：运行期由 UI 管理；锁屏/退出清理，登出不清理；启动时只清"启动前已存在"的孤儿
  （`client/ios/src-tauri/src/media/cache.rs` 启动快照；Android `cleanupStale`）。

### 2.4 擦除与登出（现状顺序）

iOS（`client/ios/src-tauri/src/core.rs:2404`）：

1. 置 `erase_failed = true`；关网络闸；停 WS；
2. 取缓存服务：`erase_credentials()`、`db().close()`；
3. `erase_vault_credentials()`（内部 `fire_lock_hook(Wiped)`，`lib.rs:737`；锁钩子关库、清内核 temp、清凭证）；
4. 丢弃 `messaging`/`settings` 槽；清计时器与预览态；
5. `cache_view_clear`（内核查看副本）→ 壳 `cleanup_all`（drafts+received）→ 删 `media-objects/` 整目录
   → 删 DB 与 sidecar、settings、临时文件；
6. 清 refresh token、生物钥匙、WebView 存储；
7. 全部成功才解除 fail-closed（`erase_failed = false`）。

Android（`client/android/src-tauri/src/core.rs:2180`）同构，差异：查看副本由锁钩子清，
壳 `cleanup_all` 走 Kotlin；另删相机暂存与旧版 `files/media-tmp`（`2223`–`2238`）。

登出（两壳）：只 `cleanup_received`，保留草稿、DB、密文与 `last_run_at`（缓存设计 §6.2）。

### 2.5 就绪时点（2026-12-15 现状盘点，历史）

> **2026-12-22 标注**：本节为 2026-12-15 现状盘点，后续实现已变化（首启 commit/import 只建服务；iOS 一次性网络探针属共享 UI 引导控制器，不经过本服务路径、不开闸/不登录/不建 WS）；现行口径以顶部覆盖说明及 §5.2/§5.5/§8.1 为准。

- iOS：`unlock`/`unlock_biometric` 在 blocking 池执行，成功后在同一 blocking 任务内调用并等待
  `resume_messaging_after_unlock`（`client/ios/src-tauri/src/core.rs:1311`、`1451`、`2116`），
  它开网络闸并构建服务——这两条路径的就绪在响应返回前已建立（正确形态）。
- iOS 首启 `commit`/`import` 只在 blocking 池提交/导入，**不构建服务**（`core.rs:940`、`950`）；
  首次构建落在 Home 的 `network_enable` → `resume_messaging()`（`core.rs:884`、`892`），
  跑在 **async worker** 上。即 iOS 在首启路径上同样有 G3。
- Android：解锁/提交/导入只在 blocking 池做 vault 操作；服务统一在 `network_enable` 的
  **async worker** 上构建（`core.rs:775`、`784`、`1961`），即首页首帧之后跑打开与迁移。
- 两壳的 `session_status` 等命令也会直接调用 `messaging()`（`core.rs:804`、iOS `967`）；
  锁屏态调用同样会先 `MessageDb::open` + `migrate`，之后才检查 `chat_address` 并关库
  （`messaging/mod.rs:191`、`237`）。**即迁移可能被任意早期 IPC 触发，与是否解锁无关。**
- 构建失败时每次命令都会重试构建，没有按代际闩锁。

## 3. 冲突矩阵与现存缺口

### 3.1 矩阵（行=操作者，列=通道；括号内为今天的保护）

| 操作者 | ① DB | ② `media-objects` | ③ kernel temp | ③ shell received | ③ shell drafts |
|---|---|---|---|---|---|
| 上传/下载写 | 事务（DB 互斥） | 原子 rename（无锁） | 无锁、写后登记 | 无（壳移动文件） | 无（壳写） |
| 孤儿清扫 | 读引用集（DB 互斥） | 引用集+10 分钟宽限，不删年轻文件 | 只删 `.part` 且过宽限 | — | — |
| 内核查看缓存清理 | — | — | 活动集跳过 | — | — |
| 壳缓存清理/启动维护 | — | — | 调内核清理（活动集） | iOS 活动集；Android 无 | 不删运行期草稿 |
| 锁屏 | `close()`（钩子内） | 不动 | 清空（钩子内） | 壳清理 | 壳清理 |
| 擦除 | 先关后删 | 删整目录 | 钩子清空 | 壳清理 | 壳清理 |
| 迁移 | 打开时单事务 | `ensure` 目录 | `prepare_temp_dir` 清空 | — | — |

结论：同一通道内大体有序；**跨通道、跨生命周期没有统一排他**。

### 3.2 缺口（按风险排序）

**G1（安全，确定性缺陷，必须修）擦除/锁屏后的迟到写产生残留。**

- `MediaFiles::store` 会 `create_dir_all(parent)`（`media_files.rs:114`）。擦除删掉
  `media-objects/` 之后，一个在途的上传/下载任务若正好走到 `store`，会把目录重新建出来并写入密文；
  随后 DB 提交失败（连接已关），`media_path_referenced` 在库关闭时返回 `true`
  （`media.rs:255`），于是**文件被保留**。结果：已删账号的密文残留，且只能在"下一次服务构建的清扫
  且超过宽限"时被回收——若用户停在引导页，可能长期存在。
- 更严重的是明文：`write_temp_media` 直接 `fs::write` 到 `media-tmp/kernel`（`media.rs:1346`）。
  锁钩子只清空目录内容、**不删目录本身**（`cache.rs:209`–`218`），因此迟到的 `fs::write`
  仍能成功；一个已解密完成的下载可在锁屏/擦除后写入一份**明文查看副本**。`media_download`
  返回后壳 `guard_unlocked` 只清壳目录，不清内核 temp。该明文要等下一次服务构建
  （`prepare_temp_dir`）才被清掉；擦除后若不再进入已解锁态、锁屏后不解锁即强杀，则一直留在盘上
  （0600 + iOS 数据保护下，但仍是已删账号/已锁会话的内容）。
- 同型缺口还包括构建本身与壳写入：`MessageDb::open`/`prepare_temp_dir`/`ensure` 会创建库文件与
  目录（见 §5.2），`adopt_downloaded` 会在 `received/` 重建显示副本（见 §5.3④）——两者都可能在
  擦除删除段之后落盘。（Kotlin 相机/录制暂存的在途文件由壳写入两阶段规则覆盖，不属内核 G1 的
  文件路径。）
- 现有 `session_epoch` 只保护凭证提交，没有覆盖文件与媒体行。

**G2（一致性）Android 接收显示副本无在途登记。** iOS 在 `adopt_downloaded` 前后登记活动文件
（`core.rs:798`、`814`）；Android 没有（`core.rs:1066`）。清理与物化并发时，Android 可能在
WebView 加载前就把文件删掉。后果与 iOS 的"可接受重下载"一致，但窗口更大且不对称。

**G3（就绪）服务构建与迁移在命令路径上。** Android 在 async worker 上构建（§2.5）；iOS 的
首启 commit/import 不构建，首次构建也落在 Home 的 async worker 上。迁移可能数秒，占住运行时
worker；锁屏态 IPC 也可触发打开/迁移；失败无按代际闩锁，每次命令重试。

**G4（定义缺失）清扫/清理与擦除不互斥。** 今天擦除期间一个旧代际的清扫线程仍可能枚举
`media-objects/`，与 `remove_dir_all` 交叠。结果只是 `skipped` 计数或 ENOENT，不会丢用户数据，
但没有成文规则，评审无法判定对错。

**G5（定义缺失）`prepare_temp_dir` 与内核缓存清理并发删同一目录。** 两者都幂等，结果无害，
但同样没有规则。

**G6（已知边界，记录不修）慢写被清扫中止。** 单个 `.part` 写入若超过 10 分钟，清扫会删掉它，
rename 随即失败，上传失败关闭并可重试。按 10 MB 上限与真机实测，这属于理论边界；
本设计保留该行为并写入验收口径，不引入"活动 `.part` 登记"。

**G7（顺序耦合）擦除期间壳清理与内核清理各自持有不同的锁。** iOS `cleanup_ops` 与内核无锁；
Android `CLEANUP_OPS` 与内核无锁；擦除不取任何清理锁。于是"擦除删除段"与"缓存清理"可交叠。

## 4. 候选方案

### A. 统一就绪门（UI 可见）

内核维护 `Opening → Migrating → Ready → Closed → Failed` 状态机；命令在未就绪时返回新的
可重试错误码（如 `STORAGE_NOT_READY`），`session_status` 暴露存储状态，UI 显示"正在准备本地数据"。

- 优点：状态显式、可观测、可单测；迁移慢时用户有反馈。
- 缺点：新增契约错误码与 UI 分支；命令入口都要加闸；而"等待"本身用现有加载态即可表达。
  对当前用户规模（开发期无真实用户、DB 很小）收益低。

### B. 单写者队列

所有三通道的变更进入一个专用存储线程串行执行；读走 WAL 快照。

- 优点：跨通道竞争由构造消除，擦除排序最简单。
- 缺点：要把每个调用点改成消息传递（两壳 + 内核大面积重构）；10 MB 文件的 `fsync`+`rename`
  会与 `message_send`、回执、列表查询排在同一条队列，尾延迟变差；而现状的 DB 互斥已经是
  事实上的单写者，文件又已按对象原子落盘，**正确性增量主要只剩"清扫/清理/擦除"三者**，
  用一把栅栏写锁即可覆盖，不必串行化正常写。

### C. 代际令牌 + 宽限

把 `session_epoch` 的既定模式推广到存储：代际在破坏性事件上递增；写者提交前比对；
清扫按引用集+宽限；擦除持代际排他。

- 优点：与仓库现有 ticket/generation 模式一致；不改变已验收的写入顺序与路径；实现面小；
  能确定性关闭 G1。
- 缺点：只解决"破坏 vs 写"的排序，不解决"迁移在命令路径上"（G3）；代际检查点需要成文，
  否则新写者容易漏。

### 对比

| 维度 | A 统一就绪门 | B 单写者队列 | C 代际+宽限 |
|---|---|---|---|
| 关闭 G1（擦除残留） | 否 | 是 | **是** |
| 关闭 G2/G4/G5/G7 | 否 | 部分 | **是（配栅栏）** |
| 解决 G3（就绪时点） | 是 | 否 | 否（需另行处理） |
| 正常写延迟 | 不变 | 变差（串行） | 不变 |
| 改动面 | 契约+UI+每命令 | 内核+两壳大面积 | 内核集中 + 两壳小改 |
| 对 v7/阶段 2 风险 | 中（引入"未就绪"分支） | 高 | 低 |
| 可测试性 | 高 | 中 | 高（栅栏可注入） |

## 5. 推荐方案 C′：代际 + 宽限 + 单一存储栅栏 + 就绪时点前移

### 5.1 核心对象

在 `keel-session` 内新增一个按数据目录共享的存储栅栏（名称暂定 `StorageGate`）：

```
struct StorageGate {
    lock: RwLock<()>,      // 读=写者的一次文件/DB 操作；写=破坏性删除段
    epoch: AtomicU64,      // 只在写锁内递增
}
```

- **读锁**：写者在"创建/提交一个条目"的整个单次操作期间持有（一次文件写、一次 DB 事务）。
- **写锁**：清扫、内核查看缓存清理、壳缓存清理/启动维护、锁钩子、擦除删除段持有。
- **代际**：只在写锁内递增，因此读锁内读到的代际是稳定的；写锁等待期间，新写者要么在
  递增前完成（其产物随后被删除段清掉），要么在递增后进入并看到新代际而拒绝。
- 栅栏必须**跨服务代际存活**（旧服务代际的在途任务与新壳的擦除共用同一把锁）。
  已拍板（2026-12-15，见 §10）：由壳显式创建并按数据目录注入 `MessagingService`
  （可测、内核保持可移植、双端统一）；内核不提供进程级注册表。
- **锁序固定为：存储栅栏 → 消息库互斥 →（不得再取 vault 锁）**。擦除需要 vault 的操作
  （擦凭证、触发锁钩子）在取得栅栏写锁**之前**完成，避免"栅栏 → vault"与别处的
  "vault → 栅栏"成环。已核对（david）：现有路径不持 DB 锁取 vault（加密/签名在取库锁前，
  解密在闭包后）。
- **钩子并非全部在 vault 槽锁外触发**（clark 2026-12-15 指出，已核实）：`apply_and_persist`
  的两个失败分支（`lib.rs:1261`、`1268`）在调用方持有 `lock_vault()` 槽锁、借用 `&mut Vault`
  时直接触发；调用点为生物钥匙安装（`:903`）、改密码（`:1150`）、启用/禁用胁迫（`:1167`、`:1181`）。
  其余三处（`lock_with_transition`、胁迫解锁、`erase_vault_credentials`）确实在槽锁释放后触发。
  **P1 修法**：失败分支不直接 fire，把"需发 Locked 信号"作为返回值交给调用方，在槽锁析构后触发
  （与 `lock_with_transition` 同构），四处调用点一并调整。理由：`LockHook` 的"非阻塞"契约
  （`lib.rs:330` 注释）与栅栏写锁的阻塞性冲突；在 vault 锁内阻塞会拖住所有需要 vault 锁的命令。
- 壳层固定为 `erase_ops → maintenance_lease → cleanup_ops → 消息库`，禁止任何反向取值；
  守卫以租约 token 形式传递（`*_locked` 变体），不靠命名约定。

### 5.2 就绪定义与建立时点

**就绪判定（对代际 e）**：

1. `MessageDb` 连接已打开，`user_version == SCHEMA_VERSION`，`reconcile` 已完成；
2. `media-objects/{sent,recv,tmp}` 均为真实私有目录（`ensure` 通过）；
3. `media-tmp/kernel` 已创建并清空（`prepare_temp_dir`）；
4. 清扫已排入后台（**不要求完成**；清扫自身保证安全）。

壳目录（`received`、`drafts`）缺失即视为空，不参与就绪判定。

**建立时点**：每一次进入 `Unlocked` 的状态转换都在 **blocking 池**上构建服务
（打开+迁移+建目录+排清扫），并在响应返回前完成，但闸门与 WS 的归属不同：

- `vault_unlock`、`vault_unlock_biometric`：构建 →（**同一 blocking 任务内、`open_ready` 返回后**）
  `network_enable()` →（已登录）用已就绪的服务启动 WS → 返回响应。`open_ready` 本身**不开闸**，
  `origin` 只标注调用方下一步；开闸失败不使解锁失败（服务已就绪，记录日志，Home 会再次
  `network_enable`）。
- 首启 `commit`、`import`：**只构建，不开闸、不启 WS**——业务网络仍保持关闭（2026-12-22 生效：旧「引导期保持零网络」收窄为「引导期业务网络闸/WS/push 保持关闭」；iOS 用户明确点「继续」后的一次性固定 `GET /v1/health` 探针由共享 UI 引导控制器调用，不经过本服务就绪路径、不开闸/不登录/不建 WS）；网络闸仍由 Home 首帧的 `network_enable` 打开，WS 也在那里启动。历史口径（2026-12-09）：引导期保持零网络。

iOS 的解锁/生物解锁已是此形态；iOS 的 commit/import 与 Android 的全部路径需要补齐
（当前 commit/import 的首次构建落在 Home 的 async worker 上）。

**构建本身也是创建点。** `MessageDb::open`、`prepare_temp_dir`、`MediaFiles::ensure` 会创建库文件与
目录，必须与写者同一规则：先查擦除闩锁 → 持栅栏**写锁** → 取锁后复核 vault 仍为 `Unlocked` 且闩锁
未置位 → 打开/迁移/建目录 → 发布服务。所有惰性构建路径（`messaging()` 的兜底）都走同一入口，
否则擦除删除段之后仍可能被一次迟到构建重建（david 阻断项）。构建持写锁的时长=打开+迁移，
发生在 UI 可交互之前；此前代际的残留任务会被挡住，正是期望行为。

**锁屏态**：`session_status` 若槽内无服务且 vault 未解锁，直接返回锁屏形态
（`address: None`、`logged_in: false`），**不构建服务**。这与今天的可观测结果一致
（锁屏时凭证读取本就返回未登录）。

**失败语义**：构建失败按代际闩锁（**闩锁键=vault 解锁代际**，即 `lock_generation`/`state_generation`
的等价组合），记录日志；该代际内普通命令直接返回构建错误（沿用现有 `INTERNAL` 映射），不在每条
命令上反复建服务。允许 `network_enable` 与前台恢复各触发**一次显式重试**（bob 建议：避免一次瞬时
失败把本会话锁死）；重试仍失败则保持闩锁到下一次进入 `Unlocked`。`messaging_for_remediation`
（账号删除修复）不受"锁屏不构建"限制。

**为什么不做 UI 可见的就绪门**：进入 Unlocked 已有一个必须等待的加载态（解锁/首启），
就绪建立被吸收在其中；开发期 DB 规模小，迁移耗时可忽略。若真机抽测出现 > 1 s 的迁移，
再把 A 的可见状态作为 P3 追加，不改变本方案的其余规则。

### 5.3 写协议（三通道）

**① 消息库**：所有变更仍走单一连接、单一互斥；多语句用事务。`with_connection` 在读锁内执行，
并在闭包内提供"连接代际"；写者在提交前比对（等同今天的 `session_epoch` 写法）。
锁钩子/擦除在写锁内关库并递增代际，因此"关库"与"递增"对写者是一个原子边界。

**② 密文**：

1. 任务开始时捕获代际 `e`；
2. 在**读锁**内、校验代际仍为 `e` 后执行 `store`（`.part → fsync → rename → fsync(dir)`）；
3. 在同一或后继读锁内执行 DB 事务；事务闭包内再次校验代际仍为 `e` 才提交；
4. 代际不符或事务失败：删除刚落的文件（若删除段已把目录删掉，删除是 no-op），失败关闭；
5. `media_path_referenced`（`media.rs:255`）与接收持久化的 `Ok(_)` 未更新到行分支
   （`media.rs:1317`）统一为同一规则：**代际已变 → 直接删；未变 → 按引用保留**（别的写者先落了
   同一路径则保留）。"库关闭即保留"仅在代际未变时成立。

**③ 明文查看副本**：`write_temp_media` 在读锁内先校验代际再 `fs::write`；代际不符直接失败，
不创建文件。写入后的活动登记语义不变。

**④ 壳写入**：`received/` 物化与草稿采纳（选图、相机、录音、转码）都是创建点，采用两阶段：
先在 staging 生成，再在**读锁**内校验代际后 adopt；代际不符则丢弃并失败关闭（david 阻断项）。
活动集放在**壳 Rust**（对齐 iOS）：`adopt_downloaded` 在 rename 前 mark、`finally` unmark。
**只有 `cache_clear` 的 received 清理跳过活动名**；锁屏、登出、擦除、启动扫除一律不豁免
（Kotlin 入口保持全删，由 Rust 传空豁免集）。擦除/锁屏的壳清理取栅栏写锁（§5.4）。

实现注记：双端 staging 文件都位于 `drafts/` 顶层、前缀 `stage-`（Android 为
`drafts/stage-<唯一串>.part`），只由 adopt helper 创建与删除；产物目标仍是 drafts 下既有命名。

**边界注记（P2 残差 ⑥）**：栅栏 guard 对壳写入只覆盖到 adopt/rename——保护边界止于产物 rename 落定这一刻（`adopt_downloaded` 在 rename 前 mark、`finally` unmark）；staging 阶段的字节写入窗口不在 guard 内，擦除不必等待它。字节写窗口内被打断时，系统靠代际校验关闭：写者在 adopt 前的读锁内调用 `ReadGuard::check_epoch`（`crates/keel-session/src/storage.rs:184`），代际不符即丢弃产物、失败关闭，绝不 rename 进 `drafts/` 或 `received/`，因此不会出现“擦除后重建”的可见残留。这条边界可接受：窗口内落盘的是草稿与接收显示副本的明文暂存（`stage-*.part`，尚未被 DB 引用），不是已提交数据；失败分支由 adopt helper 立即删除，硬中断（强杀、掉电）留下的 `stage-` 文件由退出清理与启动残留擦除补偿删除（§5.4），运行期清扫不动草稿。

### 5.4 破坏性操作协议

| 操作 | 栅栏 | 代际 | 规则 |
|---|---|---|---|
| 孤儿清扫 | 写锁分批（先读引用集；按批取写锁删除，前后校验代际） | 不递增 | 引用集不可读→整轮取消；目录不可信→一个不删；年轻文件跳过 |
| 内核查看缓存清理 | 写锁 | 不递增 | 跳过活动文件；不可信根失败关闭 |
| 壳缓存清理/启动维护 | 写锁（通过内核导出的 `maintenance_lease` + `*_locked` 变体） | 不递增 | 与内核清理同一把锁，避免嵌套死锁；运行期草稿不删 |
| 锁钩子 | 写锁 | **递增** | 关库 → 清内核 temp →（胁迫擦除时清 token）→ 重置会话；期间写者被挡在锁外 |
| 启动残留擦除补偿 | 写锁 + `cleanup_ops` | 不递增 | `cleanup_residual_account_data`（启动期、core 就绪前）：删壳媒体、`media-objects/`、DB；栅栏句柄须在 `CoreState::new`/`init` 之前创建，否则与惰性构建共享不到同一句柄 |
| fail-closed 清理 | 写锁（有界等待） | 不递增 | 三个实际删除点：Android `CoreState::guard_unlocked`（`core.rs:984`）、Android `commands.rs:121`（pick/camera/record 用）、iOS `ensure_unlocked`（`core.rs:727`，`guard_unlocked` 只是包装）；均在租约内清壳 drafts+received |
| 退出清理 | 写锁，有界等待（约 1 s） | 不递增 | `RunEvent::Exit`：Android `platform/mod.rs:76`、iOS `lib.rs:268`；取到租约则清壳 drafts+received 与内核查看副本（`cache_view_clear_locked(&Lease)`；`platform/mod.rs` 只有 `AppHandle`，需 `app.state::<CoreState>()` 取句柄），超时则跳过——下次启动的 startup sweep 兜底，退出不阻塞在 10 MB 写入上 |
| 草稿清理命令 | 写锁 + `cleanup_ops` | 不递增 | `media_cleanup_temp`：只删 drafts；纳入租约以与两阶段采纳互斥。两壳入口在 `commands.rs`，改走 CoreState 方法（P1b 范围内） |
| settings/terms 写入 | **豁免（不取栅栏）** | — | 均不含账号内容；terms 为安装级且擦除本就不删；settings 仅偏好项。如后续要求目录级零残留，再把 `settings.rs::persist_state` 纳入 P1a |
| 擦除删除段 | 写锁覆盖读全部删除 | 已在钩子内递增 | 删 `media-objects/`、shell 树、DB/sidecar、settings、临时文件；失败置闩锁 |
| 登出 | 写锁 | 不递增 | 只删 `received`；保留其余 |

实现注意：

- 擦除的删除段若调用内核 `cache_view_clear`，必须使用 `*_locked` 变体，避免同一线程二次取写锁；
  租约以 token 参数传入（david 建议），不靠命名约定；或提供线程内可重入的租约（文档化）。
- 擦除**不得**在持有租约时调用任何 vault 操作（`erase_vault_credentials`、锁钩子）；钩子必须在
  vault 槽锁外触发——现状除 `apply_and_persist` 的失败分支外成立（见 §5.1），P1 把该分支改为
  返回信号、调用方在槽锁释放后触发；§8.1 增加"钩子执行时 vault 锁未被持有"的注入断言
  （探针内 `try_lock` 成功）。擦凭证与钩子还必须**先于置闩锁**完成：闩锁会拒绝钩子随后取租约，
  提前置位等于让钩子静默跳过递增、删除段也取不到租约（§5.5）。
- 壳的取锁顺序固定为 `erase_ops → maintenance_lease → cleanup_ops → 消息库`，禁止反向；缓存清理
  入口必须先取租约再取 `cleanup_ops`（现状是先取 `cleanup_ops`，需调整）。`lock_ops`/`erase_ops`
  今天互不排他，后台锁可与擦除并发；栅栏 + 擦除闩锁收口这一并发，文档明写。
- fail-closed 清理的重复实现：Android `commands.rs` 的私有 `guard_unlocked`（被 5 个 pick/camera/record
  命令使用）应直接改调 `CoreState::guard_unlocked`，删掉重复实现，避免两处口径分叉；iOS 的删除
  统一落在 `ensure_unlocked`。
- 必须改为"先取租约、再取 `cleanup_ops`"的四个入口（bob 点名）：`cache_clear`（`core.rs:930`）、
  `startup_maintenance`（`core.rs:1776`）、`cleanup_if_due`（`core.rs:1810`）、
  `nativeRunKernelCleanup`（`cache.rs:385`，WorkManager）。登出/锁屏入口已在各自行内；
  `MainActivity` 直调按上一条归一。
- `MainActivity.kt:46/107` 直接调用 `KeelMedia.cleanupStale`，绕过 Rust 锁与租约：P1 归一到一个
  Rust 入口；若保留直调，须以"core 尚未并发"为前提并写明。
- 清扫分批（david 建议）：先读引用集（不持写锁），再按批取写锁删除，取锁前后校验代际，变了即中止。
  宽限保证"引用集读取之后才被引用的文件"不会被误删。擦除与锁屏整段持有写锁可接受；锁钩子的
  阻塞上限=最长一次单文件写（一次 fsync）。
- 清理与擦除的等待是有界的：写锁只在删除段持有，网络、加密、解密都不在锁内。

### 5.5 生命周期时序（固定顺序）

**锁屏**：网络关闸 → 存储写锁（钩子内）：递增代际、关库、清内核 temp → 停 WS →
壳清 drafts+received（**另一段写锁**：`emit_app_locked` 在 `lock_ops` 段结束后才发出，壳清理
无法与钩子共用同一段）。两段之间由"代际已递增 + 壳写入两阶段（读锁内校验代际）"保证安全：
迟到的壳写入要么在清理段前完成（被清掉），要么在清理段之后看到新代际而拒绝。

**解锁/生物解锁**：解锁成功 → **blocking 池**：`open_ready` 建服务（打开+迁移+ensure+prepare+排清扫）
→ `open_ready` 返回后在**同一 blocking 任务内**由调用方 `network_enable()` →（已登录则）用已就绪
服务启动 WS → 返回响应。开闸不在 `open_ready` 内，也不得在栅栏写锁内执行（需取 vault 锁）。

**首启 commit/导入**：提交/导入成功 → **blocking 池**：只建服务（仅就绪；**不开闸、不启 WS**）
→ 返回响应；网络闸与 WS 留给 Home 的 `network_enable`。**2026-12-22 生效**：引导期业务网络闸/WS/push 仍关闭；iOS 共享 UI 的一次性 `GET /v1/health` 探针例外（用户明确「继续」后单次、无 body/鉴权/敏感参数、不 await、不经过本路径、不开闸/不登录/不 WS）见 `network-permission-ux.md` §14；Android 仍零网络。历史口径（2026-12-09）：引导期零网络。

**登出**：清凭证与内存会话 → 壳清 `received`（写锁）→ 保留 DB、密文、草稿、清扫标记。

**擦除**：关闸 → 停 WS → 取缓存服务：擦凭证、关库 → `erase_vault_credentials`
（内部触发锁钩子：钩子在自己的租约内递增代际、关库、清内核 temp）→ 丢槽 →
**取租约 → 置闩锁** → 写锁内删除段（内核查看副本、壳 trees、`media-objects/`、DB/sidecar、
settings、临时文件）+ 清 token/生物钥匙/WebView → **清闩锁 → 释租约**；上述步骤全部成功才解除
闩锁，任一失败保持闩锁并置 `erase_failed`。**闩锁不得提前置位**：闩锁拒绝一切新的读/租约获取，
提前置位会让钩子取租约得 `EraseLatched` 而静默跳过递增，壳体随后也取不到删除租约而自锁。
擦凭证与钩子在任何租约之外完成（故必须先于删除租约）；账号删除的 accepted 标记由调用方在
擦除前写入、擦除完成后清理，位于栅栏之外（先标后删），文档注明。

**迁移**：只在建服务时发生，单事务；对命令不可见（服务未发布）；迁移失败按就绪失败处理。

### 5.6 失败语义

- 不确定即不删：引用集读不到、目录不可信、条目无法检查 → 不删，计数上报。
- 写失败关闭：store/事务/rename 任一失败都返回错误；不得出现"返回成功但没有落盘"。
- 擦除完整性：任一步失败置 `erase_failed`，进程内不得新建保险库（现有行为保持）。
- **擦除失败即进程内 fail-closed**：闩锁保持置位，本进程不再接受擦除重试、服务构建或写入；
  重试只发生在重启后的启动残留补偿（`cleanup_residual_account_data`）。`account_delete_begin`
  在闩锁置位时按失败返回，不得绕闩锁取租约——闩锁没有进程内的合法清除路径，这是有意的。
- 不新增错误码：代际不符按 `VaultLocked`/`INTERNAL` 映射到现有语义；如后续需要精确诊断，
  再在 P3 讨论。

### 5.7 壳/内核边界与 API 契约

- **所有权**：壳按数据目录创建唯一 `StorageGate` 句柄并持有 `Arc`；**必须在 `CoreState::new`/`init`
  之前创建**（启动残留擦除补偿与后续惰性构建要共享同一把锁）；构建服务时 clone 注入；
  擦除在服务槽为空时也必须能取写锁（句柄不依赖服务存活）。内核不提供全局注册表（§10.1）。
- **租约**：`maintenance_lease()` 返回不可克隆的写守卫；另提供
  `maintenance_lease_timeout(Duration) -> Option<Lease>`，供退出与 fail-closed 路径有界等待
  （超时返回 `None`，调用方跳过清理）。`cache_view_clear_locked(&Lease, ..)` 等以 token 参数
  接收；禁止同线程二次取写锁（壳保证不嵌套；检出时返回错误而非死锁）。
- **构建**：壳调用内核的已就绪构建入口（内部持写锁、查闩锁、复核 Unlocked）；失败返回错误，
  由壳按 §5.2 的重试策略处理。
- **WorkManager/冷进程**：无 core 时不构建服务、不开库；只调用内核 `cache_view_clear`
  （内部自带租约），失败仅记录、不重试。
- **壳负责**：在 Unlocked 转换上调用构建；擦除与缓存清理取租约；`received/drafts` 删除；
  活动登记放在壳 Rust（对齐 iOS）；两平台保持同一顺序。
- **接线**：`erase_ops → maintenance_lease → cleanup_ops → 消息库` 单向，任何入口不得反向。
- 内核不得依赖任何平台 SDK；栅栏与代际都在 `keel-session` 内实现，桌面版同样受益。

## 6. 对已验收路径的风险与兼容

| 路径 | 影响 | 结论 |
|---|---|---|
| v7 迁移 | 迁移仍在打开时单事务完成，仍在服务发布前；只是改由 Unlocked 转换在 blocking 池触发 | 语义不变；需加"锁屏 IPC 不触发打开"的用例 |
| 阶段 2 密文落盘 | 写入顺序、路径、命名、错误语义全部不变；新增"代际校验"与"代际不符不保留文件" | 兼容；替换流程产生的孤儿仍由清扫按宽限回收 |
| 阶段 4 清扫 | 引用集/宽限/不可信中止不变；新增与擦除、清理的写锁互斥 | 行为更严格，结果不变 |
| 阶段 5 v7 后不可回退 | 无变化 | 不变 |
| 缓存 S7 统计/清理 | `cache_stats_get` 不变；`cache_clear` 内部多取一把内核栅栏，`skippedActive` 语义不变 | 兼容；Android WorkManager 路径也要取租约 |
| 发送队列（默认并发 2） | 锁屏时在途上传仍失败并可重试；擦除时不再产生残留 | 与今天 UX 一致，安全性提高 |
| 登出保留数据 | 不变（写锁只作用于 received 删除） | 不变 |
| iOS 数据保护 | 明文 temp 不再可能在擦除后残留 | 变好 |

## 7. 跨端职责

| 端 | 改动 |
|---|---|
| 内核 `keel-session` | 存储栅栏与代际；`with_connection` 的读锁与代际校验；`media_files`/`media` 的代际检查点；清扫与清理取得写锁；导出 `maintenance_lease` 与 `*_locked` 变体；测试夹具支持注入栅栏 |
| iOS 壳 | 解锁/生物解锁已满足；commit/import 补"只建服务、不开闸"的 blocking 构建；壳写入两阶段（staging→读锁代际校验）；擦除与缓存清理取租约并固定取锁顺序 |
| Android 壳 | 服务构建移到解锁/生物解锁/commit/import 的 blocking 任务；`network_enable` 只开闸并用已有服务起 WS；壳清理入口归一（`MainActivity` 的 `cleanupStale` 改走 Rust 或写明无并发前提）；`adopt_downloaded` 两阶段 + 活动登记；Kotlin 删除跳过活动名；擦除/清理/WorkManager 取租约并按固定锁序 |
| 共享 UI | P1 无改动；P3 可选"正在准备本地数据" |
| 契约 | P1 无新增命令、无新增错误码；`ipc-matrix` 不变 |

## 8. 测试与验收计划

### 8.1 单元（内核，定向）

- 代际：读锁内校验通过/失败；写锁内递增后，旧代际写者拒绝；`MediaFiles::store` 在代际不符时不创建目录。
- 擦除残留：用线程模拟"已解密、未落行"的写者，与擦除并发，断言 `media-objects/` 与
  `media-tmp/kernel` 在擦除后不存在任何文件；重复 N 次（时序注入）。
- 锁屏竞态：写者持有读锁期间发起锁钩子，断言钩子等待写者完成后清空；写者完成后的产物被清。
- 清扫：引用集不可读→0 删除；目录 symlink→0 删除；宽限边界（9:59 保留 / 10:01 删除）；
  `.part` 超过宽限被删。
- 迁移：v5/v6/v7 夹具迁移结果不变；锁屏态 `session_status` 不打开库（用文件句柄/观测目录断言）。
- 清理：内核清理跳过活动文件；壳 received 清理在两端的活动登记均生效；栅栏嵌套不死锁。
- 锁钩子：注入探针断言钩子在 vault 锁外触发（探针内 `try_lock` 成功），覆盖 `apply_and_persist`
  的两个失败分支与四处调用点。
- 首启：commit/import 完成后服务已就绪，但业务网络闸保持关闭、不启 WS/push（2026-12-22 生效：旧「引导期零网络」收窄为仅 iOS 用户明确「继续」后的一次性 `/v1/health` 探针例外，且该探针不经过本服务路径/不开闸/不登录/不 WS；Android 引导期仍零网络）。
- 构建 vs 擦除：构建在写锁外/内两种时序与擦除并发，断言擦除后无 DB 文件、`media-objects/`、
  `media-tmp/kernel` 被重建。
- 壳物化 vs 擦除：`adopt_downloaded` 在读锁内校验代际；代际已变时 `received/` 无残留。
- 接收持久化 0 行 + 代际已变：文件被删除，不走"按引用保留"。

### 8.2 集成（壳）

- 擦除顺序：构造各路径残留，断言顺序与最终"零残留"；失败注入（某一步失败）断言闩锁。
- 登出只清 received；锁屏清 drafts+received；启动维护保留运行期草稿。
- Android Unlocked 转换后，第一个 `conversation_list` 不再触发打开（用构建计数断言）。

### 8.3 真机验收（按设备分列，Android 真机优先，iOS 模拟器优先）

> Android 可执行性：`run-as` 仅对 debug 包；窗口用例用 debug 双门注入；计时用 logcat；
> 清扫宽限用例用 debug 覆写 `ORPHAN_GRACE_MS`，验收后还原。

1. **擦除残留**：发起一次图片上传，用 debug 双门延迟注入把"加密完成、尚未落行"窗口放大，
   触发删号；完成后检查 App 数据目录不存在 `media-objects/` 与 `media-tmp/kernel` 下的任何文件。
   Android：`adb -s <serial> shell run-as <pkg> find ...`（不落 /sdcard）；iOS 模拟器：
   `xcrun simctl get_app_container <udid> <bundle-id> data`，真机：`xcrun devicectl device copy from`
   或 Xcode Download Container。验收后还原注入。重复 3 次。
6. **锁屏后不解锁强杀**：上传/查看中锁屏 → 强杀进程 → 重启但停在锁屏；检查 `media-tmp/kernel`
   与 `received/` 无文件（内核 temp 目录本身可存在，内容必须为空）。
7. **擦除与启动清理并发**（Android）：启动清理（`cleanupStale`）与擦除同时触发，断言无崩溃、
   无残留、擦除仍报成功。
8. **壳草稿写者 vs 擦除**（P1 残差批验收）：iOS 对 `import_file`、`stage_file`、相机 capture、
   `image_to_jpeg`、语音录制逐个注入「写中触发擦除」，断言代际变更后文件不落 `drafts/`、
   接口返回失败、擦除后 `drafts/` 无残留；语音用「录中锁屏 → stop 提交」形态验证。
   Android 对选图/多选、相机、发图重编码、预览 JPEG、录音五处做同形验证，并断言
   `camera-staging`（或迁移后的 staging 目录）在锁屏、退出、fail-closed 与擦除后无残留。
2. **锁屏竞态**：上传中锁屏，再解锁；断言无明文残留、消息可重试并最终送达。
3. **缓存清理竞态**：查看图片的同时手动清理缓存；断言不崩溃，必要时重下载；`skippedActive`
   与 UI 文案一致。
4. **就绪时点**：冷启动解锁到首屏列表的时间；用 debug `media.prof` 或命令计时记录
   "解锁响应"与"首个列表响应"的间隔；Android 断言不存在首列表触发迁移的停顿。
5. **崩溃窗口**：上传中强杀进程；重启后超过宽限再启动，断言孤儿被清扫、无行引用文件为零。

### 8.4 门槛

- 上述 1、2、6 为**发布前必须通过**（安全相关，失败关闭）。
- 3、4、5、7 为回归项，任一失败不得合并。

## 9. 分期建议

**P1（正确性，优先；范围含 G1/G2 与三项阻断）**

- 存储栅栏 + 代际；写者检查点（明文 temp、密文 store、DB 事务）；
- 构建入口持写锁 + 擦除闩锁复核（david 阻断）；惰性构建路径统一入口；
- 壳写入两阶段（adopt 与草稿采纳：staging → 读锁代际校验）；
- 清扫/内核清理/壳清理/锁钩子/擦除删除段取写锁；壳清理入口归一与固定锁序；
  Kotlin 删除跳过活动名；
- 擦除时"代际已变不保留文件"（G1）；
- Android 接收副本活动登记（G2）。
- 验收按 §8.4 门槛，"擦除残留""锁屏竞态""锁屏后不解锁强杀"为发布前必须通过项。

**P2（就绪）**

- Android 服务构建移到 Unlocked 转换的 blocking 任务；`network_enable` 只开闸；
- 锁屏态 `session_status` 不构建；构建失败按代际闩锁。

**P3（可选）**

- 若真机迁移耗时 > 1 s：`session_status` 增加只读 `storageState` 字段 + UI 一行提示；
  或新增可重试错误码。两者都不改变 P1/P2 的规则。

## 10. 已拍板事项（2026-12-15，主 PM）

1. **栅栏归属：壳显式注入。** 宿主按数据目录创建唯一栅栏句柄并注入 `MessagingService`；
   内核不提供进程级注册表。理由：内核可移植、便于测试、双端统一。
2. **P1/P2 分开交付。** P1 = G1/G2 等确定性修复，先评审先落；P2 = 就绪时点前移与调度修正，
   后批评审；两批各自门禁。
3. **锁屏时在途上传维持"失败并可重试"**，不新增 UI 状态。
4. **清扫维持"服务构建即排"**；不得挪到可能永不执行的路径上。

评审由主 PM 派 bob/clark/david（只读，不改本文件），结论回填后实现排期再定。

## 11. 评审回执（滚动）

### clark（iOS/OS，2026-12-15）

| # | 意见 | 处置 |
|---|---|---|
| 1 | 首启 commit/import 不建服务（`core.rs:940`、`950`），首次构建落在 Home 的 async 路径（`core.rs:892`），"iOS 已是此形态"不准确；名单要补 commit/import，且只建服务不开闸 | **采纳（阻断项已修）**：§2.5、§5.2、§5.5 已改；commit/import 明确为"只构建、不开闸、不启 WS"，网络闸留给 Home |
| 2 | G1 成立：view_clear 只清内容不删目录，迟到 `fs::write` 能成功；store 的 `create_dir_all` 会重建；FileProtection 不改变结论；screen_guard 无交互 | 采纳，§3.2 G1 已按此表述 |
| 3 | 擦除若在写锁内调 `erase_vault_credentials` 会自锁；钩子由 vault 内触发会成环 | 采纳为不变量：§5.4 增加"擦除不得持租约调 vault 操作"与锁序。**复核修正（clark 第二轮）**：钩子并非全部在槽锁外——`apply_and_persist` 失败分支（`lib.rs:1261`、`1268`）在槽锁内触发，调用点为生物安装/改密码/启停胁迫四处；P1 改为返回信号、槽锁外触发（§5.1），§8.1 用 `try_lock` 探针覆盖 |
| 4 | iOS `cleanup_ops` 与擦除 `erase_ops` 不互斥（G7）；建议擦除兼取 `cleanup_ops`，锁序 `erase_ops→cleanup_ops→lease→DB` | 采纳，§5.4 已写入锁序 |
| 5 | 同意 P1/P2 分拆；P1 与阶段 2/4/5 同文件，需单写者排序先落 P1 | 接受，排期由主 PM 按单写者规则登记 |

### bob（Android/共享 UI，2026-12-15）

| # | 意见 | 处置 |
|---|---|---|
| 1 | G1 成立；`unwrap_or(true)` 在 `media.rs:255`（原稿 247 偏 8 行）；Kotlin 相机/录制暂存不属本缺口 | 采纳：§3.2 行号已改；壳暂存按 §5.3④ 另行覆盖 |
| 2 | **阻断·锁序**：擦除/锁/登出/`guard_unlocked` 调 Kotlin cleanup 均未取 `CLEANUP_OPS`；`cache_clear` 先取 `CLEANUP_OPS` 再进内核清理；`MainActivity.kt:46/107` 直调 `cleanupStale` 绕过 Rust 锁 | 采纳：§5.1/§5.4 固定 `erase_ops → maintenance_lease → cleanup_ops → DB`；缓存清理入口先取租约；MainActivity 归一或写明"core 未并发"前提（P1 范围） |
| 3 | §5.2 可行；`network_enable` 移除 `resume_messaging` 时须保留"槽内已有服务→起 WS"；构建失败闩锁到下次 Unlocked 过严，允许 `network_enable`/前台各重试一次；锁屏 `session_status` 短路可行 | 采纳：§5.2 加入一次显式重试；WS 启动保留在既有服务上 |
| 4 | `adopt_downloaded` 登记必要；Kotlin `removeFiles` 须跳过活动名；擦除/锁屏删除不受登记豁免 | 采纳：§5.3④、§5.4 |
| 5 | 同意 P1/P2 分拆；验收加"擦除与 `cleanupStale` 并发" | 采纳：§8.3 第 7 条 |

### david（内核，2026-12-15）

| # | 意见 | 处置 |
|---|---|---|
| 1 | 锁序无环确认（不持 DB 锁取 vault；钩子在 vault 槽锁释放后触发）；把"`with_connection` 内禁取 vault"写入文档 | 采纳：§5.1 已写入并加回归测试 |
| 2 | **阻断·构建入栅栏**：`open`/`prepare_temp_dir`/`ensure` 可在擦除删除段后重建库与目录 | 采纳：§5.2 新增"构建本身也是创建点"；构建持写锁、查闩锁、取锁后复核，惰性路径统一入口 |
| 3 | **阻断·壳写入栅栏**：`adopt` 物化在擦除后仍可重建 `received/` | 采纳：§5.3④ 两阶段（staging→读锁代际校验） |
| 4 | 检查点补漏：recv 0 行分支与 `media_path_referenced` 统一规则 | 采纳：§5.3② 第 5 条 |
| 5 | `*_locked` 以租约 token 作参数 | 采纳：§5.4 |
| 6 | 清扫整轮持写锁会堵首帧；建议读引用集后分批取写锁删除 | 采纳：§5.4 清扫分批 + 代际复核 |
| 7 | 就绪/迁移兼容；"锁屏不建服务"前提是移除惰性构建 | 采纳：§5.2 |
| 8 | 补测试：构建 vs 擦除、壳物化 vs 擦除、recv 0 行 + 代际已变 | 采纳：§8.1 |

### 主 PM 转 clark 第二轮（2026-12-15）

| # | 意见 | 处置 |
|---|---|---|
| 1 | §5.2 事实修正（commit/import 不建服务、不开闸） | 已回填（§2.5、§5.2、§5.5） |
| 2 | 钩子自锁/成环；accepted 标记不在栅栏内；`lock_ops`/`erase_ops` 不互斥 | 已写明：钩子在 vault 锁外触发（实测三处）；擦除先擦凭证后取租约；accepted 标记先标后删；栅栏+闩锁收口后台锁与擦除（§5.1、§5.4、§5.5） |
| 3 | G1 变体：`guard_unlocked` 只清壳目录；锁屏后不解锁强杀有残留；目录本身不删 | 已写入 §3.2；验收加"锁屏后不解锁强杀"（§8.3 第 6 条） |
| 4 | iOS 验收命令与延迟注入 | 已改 §8.3 第 1 条：simctl/devicectl/Xcode 容器导出 + debug 双门延迟注入，验收后还原 |

关于锁序方向：clark 第二轮建议 `cleanup_ops → lease`，bob 要求 `lease → cleanup_ops`；为保持
全局单向，采用 **lease 在前**（缓存清理入口先取租约再取 `cleanup_ops`），clark 的建议不采纳并
在此说明理由。

### bob 第二轮（经主 PM 转达，2026-12-15）

| # | 意见 | 处置 |
|---|---|---|
| 1 | Kotlin 删除入口绕过 Rust 锁；§7 补"所有 Kotlin 删除入口经 Rust 包装取 `cleanup_ops`（再取租约）"；启动/退出扫除写明例外或改走 JNI 包装；擦除兼取 `cleanup_ops` | 采纳：§5.4、§5.7、§7 已写明入口归一与锁序；`MainActivity` 直调列入 P1 |
| 2 | §5.7 仍写"句柄或 lease"二选一，与 §10.1 冲突；需补 API 契约 | 已改：§5.7 重写为所有权/租约/构建/WorkManager/接线六条 |
| 3 | G2 落点：活动集在壳 Rust；`adopt_downloaded` rename 前 mark、finally unmark；只有 `cache_clear` 豁免 | 采纳：§5.3④、§5.4 已写明 |
| 4 | §5.2 闩锁键未定义；建议=vault 解锁代际，允许 `network_enable`/前台各重试一次，`messaging_for_remediation` 例外 | 采纳：§5.2 |
| 5 | §8 Android 可执行性（run-as 仅 debug、双门注入、logcat 计时、宽限覆写） | 采纳：§8.3 注 |
| 6 | 勘误 `media.rs:247` 应为 `:255` | 已改 |

### 主 PM（2026-12-15，v2 确认）

- 设计层面接受 v2，可送实现排期；开工时间由用户定。
- P1/P2 分批判审；P1 内核交 iOS PM 组共享内核写者、Android 壳交 Android PM、iOS 壳交 iOS PM；
  评审 david/clark/bob；验收含 §8.4 的 1/2/6。
- P1 开工前提交文件级写入范围与拟派会话，登记并行批次后放行；设计定稿后不再自行动代码。

### david 补充（2026-12-15）

- 三通道的内核创建点已穷举，**无新增栅栏点**：`media_files::store`（含 `.part`）、
  `write_temp_media`、`prepare_temp_dir`/`ensure`、`MessageDb::open` 均已在 v2 规则内。
- 三通道之外：`settings.rs::persist_state`、`terms.rs::persist_record` 可在擦除删除段后重建文件；
  `store.rs::write_and_rename`（keystore）已由"擦凭证先于删除段 + `wipe_failed` 闩锁"覆盖。
  处置：settings/terms **明确豁免**（不含账号内容；terms 为安装级且擦除本就不删；settings 仅偏好项），
  若后续要求目录级零残留，再把 `settings.rs` 作为增量纳入 P1a。

### bob 第三轮（2026-12-15）

| # | 意见 | 处置 |
|---|---|---|
| 1 | 锁屏"同一写锁内"与调用栈不符：`emit_app_locked` 在 `lock_ops` 段结束后才发出，壳清理只能另取一段写锁 | 采纳方案 (b)：§5.5 改为两段写锁，中间窗口由"代际已递增 + 壳写入两阶段"保证；不引入 token 传给钩子 |
| 2 | `cleanup_residual_account_data` 未入表；栅栏须早于 `CoreState::new`/`init` 创建 | 采纳：§5.4 表新增行；§5.7、§12 写明创建时点 |
| 3 | `guard_unlocked` 属第四类删除入口 | 采纳：§5.4 表新增行 |
| 4 | `media_cleanup_temp` 删 drafts 未入表 | 采纳：纳入租约 + `cleanup_ops` |
| 5 | 点名四个"先租约后 `cleanup_ops`"的入口 | 采纳：§5.4 已列 `cache_clear`/`startup_maintenance`/`cleanup_if_due`/`nativeRunKernelCleanup` |
| 6 | 锁序方向 lease 在前 | 已定，无异议 |
| 7 | P1b-Android 文件清单缺 `commands.rs`（`media_cleanup_temp`）与 `lib.rs`（gate 创建早于 `init`/残留补偿）；iOS 同理缺 `commands.rs` | 采纳：§12 两壳各补 `commands.rs`，Android 另补 `lib.rs`；§5.4 表注明入口改走 CoreState 方法；主 PM 按此重新登记 |
| 8 | 消息口径"经 Rust 包装取 `cleanup_ops` 后再取租约"与文面相反 | 以文面为准：**先租约、后 `cleanup_ops`**；此前消息口径作废 |
| 9 | 退出清理未入表：Android `platform/mod.rs:76`、iOS `lib.rs:268` 的 `RunEvent::Exit → cleanup_all_best_effort` | 采纳：§5.4 新增行——写锁**有界等待约 1 s**，取到则清壳 drafts+received 与内核查看副本，超时跳过，下次启动 startup sweep 兜底；Android `platform/mod.rs` 进 §12 |
| 10 | `guard_unlocked` 的删除点未点准：Android 两份实现、iOS 真正删除在 `ensure_unlocked` | 采纳：§5.4 行点名三个实际删除点（Android `core.rs:984`、`commands.rs:121`、iOS `core.rs:727`） |
| 11 | `media_cleanup_temp` 租约落点未定 | 定为**命令入口**（CoreState 方法）取租约；两壳 `commands.rs` 纳入 P1b，`media/mod.rs` 只保留文件操作（§12 补充口径） |
| 12 | **PASS**；建议租约补超时变体、退出行点名内核入口与句柄取法 | 采纳（v7）：§5.7 增 `maintenance_lease_timeout(Duration) -> Option<Lease>`；§5.4 退出行点名 `cache_view_clear_locked(&Lease)` 与 `app.state::<CoreState>()`。评审可关闭 |

### 主 PM（2026-12-15，P1 登记）

- P1a / P1b-iOS / P1b-Android 三批登记，文件范围与 §12 一致；P1a 先落并过 david 评审后放 P1b；
  双端零重叠可并行；共享 UI/契约与根清单无改动；与阶段 2/4/5 的追加按单写者重新登记。
- 暂不放行开工，等用户开工令；设计冻结。

### david（2026-12-15，P1a 实现评审）

| # | 意见 | 处置 |
|---|---|---|
| 1 | **PASS**（P1a 实现）。一处设计阻断（P1b 前置）：§5.5 原写「置闩锁 → … → `erase_vault_credentials`（钩子）」，而闩锁拒绝一切新读/租约（`storage.rs:35–39`、`:208`、`:240`）；照此实现，钩子取租约得 `EraseLatched`、静默跳过代际递增，壳体随后也取不到删除租约——自锁 | 采纳：§5.5 改为「擦凭证+钩子（取租约→递增→关库→清 temp）→ 取租约 → 置闩锁 → 删除 → 清闩锁 → 释租约」；§1.2、§5.4 同步；`storage.rs` 模块 doc 整体改写（见回复） |
| 2 | 钩子的 `EraseLatched` 分支加 debug 日志，区分「擦除进行中」与「顺序用错」 | 已由主 PM 转写者加 |

### clark（2026-12-15，P1b-1 iOS 壳评审）

| # | 意见 | 处置 |
|---|---|---|
| 1 | **PASS**。一处语义待拍板（可用性非漏洞）：擦除失败后闩锁保留，进程内再调 `account_delete_begin` 取租约得 `EraseLatched`，与「修复不完整擦除的入口」文档不一致 | 拍板 **A restart-only**：闩锁无进程内合法清除路径；重试只走重启后的启动残留补偿；§5.6 已写明；`core.rs:2750` 注释与 README 改措辞 |
| 2 | `media/ios.rs:195 import_file`、`media/phpicker.rs:507 stage_file` 明文写 `drafts/` 在栅栏外（iOS 壳域） | 采纳为 **P1 残差批 + 发布门禁**；盘查后实为五处（另含相机 capture `ios.rs:340`、`image_to_jpeg` `ios.rs:407`、语音录制 `ios.rs:541`），修法见 §8.3 第 8 条；Android Kotlin 暂存交 bob 做同样盘查并写明豁免结论 |

## 12. P1 文件级写入范围（提案，待主 PM 登记）

| 批次 | 拟派 | 文件 | 说明 |
|---|---|---|---|
| P1a 内核 | iOS PM 组共享内核写者 | `crates/keel-session/src/storage.rs`（新增）、`messaging/mod.rs`、`messaging/db.rs`、`messaging/media.rs`、`messaging/media_files.rs`、`cache.rs`、`lib.rs` | 栅栏/代际/租约、构建入口与闩锁、写者检查点、清扫分批、钩子信号化；API 先行 |
| P1b-iOS 壳 | iOS PM 组 | `client/ios/src-tauri/src/core.rs`、`lib.rs`、`commands.rs`、`media/cache.rs`、`media/mod.rs` | 构建注入、擦除/清理锁序、adopt 两阶段、`media_cleanup_temp` 入口改走 CoreState 方法 |
| P1b-Android 壳 | Android PM 组 | `client/android/src-tauri/src/core.rs`、`lib.rs`、`commands.rs`、`cache.rs`、`platform/mod.rs`、`media/mod.rs`、`media/android.rs`、`gen/android/.../MainActivity.kt`、`KeelMedia.kt`、`KeelCache.kt` | 同上 + 删除入口归一 + 活动集跳过；`lib.rs` 负责 gate 创建早于 init/残留补偿；`platform/mod.rs` 为 `RunEvent::Exit` 清理入口 |
| 共享 UI / 契约 | 无 | — | P1 无契约与 UI 改动 |

补充口径：

- **本表为 v6 修订**：P1b 两壳各增 `commands.rs`，Android 另增 `lib.rs` 与 `platform/mod.rs`；
  主 PM 需按此重新登记，已登记的旧清单作废。
- `commands.rs` 纳入 P1b 的原因：`media_cleanup_temp` 的租约在**命令入口**（CoreState 方法）获取；
  `media/mod.rs` 只保留文件操作。命令层不动就无法保证"先租约、后 `cleanup_ops`"。
- `settings.rs`/`terms.rs` **不纳入 P1 写入范围**（§5.4 豁免）：两者不含账号内容；terms 为安装级
  且擦除本就不删；settings 仅偏好项。若后续要求目录级零残留，再作为增量登记。
- 壳的 `StorageGate` 句柄创建必须早于 `CoreState::new`/`init`，属于两壳 `core.rs`/`lib.rs` 的
  既有写入范围，不新增文件。

排序与并行：

- **P1a 先落**：P1b 依赖新 API（`StorageGate`/`Lease`/`*_locked`/构建入口）；P1a 评审通过后再放 P1b。
- P1b-iOS 与 P1b-Android 文件完全不重叠（同名 `core.rs`/`cache.rs` 位于不同目录），可并行。
- 无人改动根清单（`Cargo.toml`、`package.json`/lock、`packages/ui` 清单）。
- 测试通常与实现同文件（`#[cfg(test)] mod tests`），不另占写入范围。
- 评审线：P1a→david；P1b-iOS→clark；P1b-Android→bob。
- 潜在重叠面：`media.rs`/`mod.rs`/`core.rs`/`cache.rs` 在 P1 与后续阶段 2/4/5 补丁之间；
  已实现阶段不再改动，若需追加按单写者规则重新登记。
