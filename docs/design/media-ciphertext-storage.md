# 媒体密文落盘（阶段 2）

状态：设计经评审，存储层已实施（2026-12-14）。实施口径以主 PM 对 Q1–Q8 的
拍板为准：**开发期作废旧 BLOB 内容行，不做迁移、不做双读**。阶段 1
（spawn_blocking + 阶段事件）已另行实施。
背景：`media_objects` 把整段 ciphertext 存 SQLite BLOB，而 DB 是单个
`Mutex<Connection>`（`messaging/db.rs` `with_connection`）。上传的
`store_pending_media` 与下载的 `persist_downloaded_ciphertext` 在持锁期间写入
整段 BLOB，图片/语音期间 `message_send`、列表刷新与回执全部排队。目标：把密文
放到受保护文件，DB 只存路径/哈希/大小，让日志与发送互不阻塞。

## 1. 存储布局

- 根目录：`<db 所在目录>/media-objects/`（与内核 `media-tmp` 同一推导方式；
  iOS 的 DB 在 `<data>/secure/` 下，因此根目录自动落在受保护目录里；Android
  在数据根下）。**不放** `media-tmp`，后者是可再生产物的清理域。
  - `sent/<upload_id>.ct`：发送侧待重传/已接受对象（按 upload_id 索引，重试语义不变）。
  - `recv/<media_id>.ct`：接收侧已落库密文（离线可见）。
  - `tmp/`：写入中的临时文件（`.part` 后缀），与最终目标同一文件系统，保证 rename 原子。
- 命名只用既有 id（`[A-Za-z0-9_-]{1,128}`，越界即拒绝——入站 `media_id` 来自
  对端信封，必须在核内校验，不能依赖壳清洗）加固定后缀。目录 0700、文件 0600
  （unix 创建时即 0600）。
- 符号链接：`ensure()` 用 `symlink_metadata` 校验 root/sent/recv/tmp 必须是真实
  目录，是链接即失败关闭；`load/exists` 对对象文件同样拒绝 symlink；`store` 的
  rename 替换链接而不跟随。
- 保护等级：内核不引用任何平台 SDK；iOS 的 `FileProtectionComplete` 由
  `<data>/secure/` 目录属性继承（DB 与存储同在校内），真机按数据保护验收。
- DB 变更（schema v6）：`media_objects` 增加
  - `ciphertext_path TEXT NULL`（相对路径，如 `recv/<id>.ct`）；
  - 保留 `ciphertext_sha256`、`ciphertext_size`；
  - 保留 `ciphertext BLOB` 列声明但**不再写入**（v6 起恒 NULL），删列留待收尾。

## 2. 旧数据处置（Q1=B）

- 不做 BLOB→文件迁移、不做双读。v6 打开后由后台线程一次性删除仍带密文的旧行
  （**整行删除**：`DELETE FROM media_objects WHERE rowid = ?`，不是只清 BLOB 留行）：
  每批 ≤64 行、批间释放 DB 锁；单行最多重试 3 次后跳过并计数。被跳过的行在标记
  写入后不再重试（既定口径，非缺陷）。锁库（`DbError::Closed`）时线程直接结束、
  不写标记，下次解锁/构造时重起续跑。
- 完成标记：`sync_state` 的 `media_files_v1` 行（**不复用** `user_version`，
  后者即 schema 版本）。标记存在即不再扫；首次安装零行，谓词不命中，立即写标记。
- 只删 `ciphertext IS NOT NULL` 的行；从未下载、纯元数据的旧行（`ciphertext IS
  NULL`）保留——它们不含内容字节，且与升级后新建的未下载行在库内不可区分。开发期
  口径：旧媒体内容作废可接受（重试/回看旧对象会失败），测试设备重新收发合成图。
  旧媒体行被删后，历史消息的附件走既有失败态（与媒体行缺失同路径），开发期接受。
- 语义副作用（已知且接受）：purge 窗口内用户重新下载某条旧行时，下载持久化会写入
  `ciphertext_path` 并把 `ciphertext` 置 NULL，该行因此成为保留行、不再被扫掉——
  旧内容是否作废取决于用户是否在窗口内看过它（作废是默认，重取是用户主动），
  与 Q1=B 不冲突，不是缺陷。
- 替换旧待传行（同一 attachment 重新上传）**不即时删旧文件**：旧 `sent/<id>.ct`
  以无行引用的孤儿形式留存，由阶段 4 按 mtime 清扫。**阶段 4 的清扫必须在发布前
  落地。**
- 崩溃窗口：文件已落盘、DB 未记 → 孤儿文件，由阶段 4 的孤儿清扫删除（密文，
  无明文泄露）。DB 事务失败：删刚落的文件，按失败关闭返回。

## 3. 崩溃一致性

写入顺序（发送与接收相同）：临时文件 → `fsync(file)` → `rename(part → final)` →
`fsync(dir)`（尽力）→ DB 事务写路径/哈希/大小。
- DB 绝不引用不存在的文件（文件先于 DB 持久）。
- 崩溃窗口只在“文件已落盘、DB 未记”产生孤儿文件：阶段 4 的孤儿清扫
  （启动后遍历 `sent/`、`recv/`，删除不在 DB `ciphertext_path` 集合中且 mtime 超过
  10 分钟的文件）删除它们。孤儿是密文，无明文泄露风险。替换旧待传行同样产生
  无行引用的孤儿，走同一清扫（按 mtime），因此阶段 4 是发布前必做项。
- DB 事务失败：删除刚落的文件，按现有“失败关闭”语义返回错误（与今天 BLOB 写失败
  的行为一致）。

## 4. 并发与发送队列

- 文件写入互不共享锁；DB 锁只覆盖元数据行（路径/哈希/大小）的 upsert，持锁时间从
  数 MB BLOB 写降为百微秒级，`message_send`/列表/回执不再排在其后。
- `store_pending_media` 与下载持久化整体移入 `spawn_blocking`，async worker 不再
  在文件 IO 上阻塞。
- 多条上传并行：任务表已按 `task_id` 隔离，文件按 `upload_id` 命名，无冲突；
  内核不需要新增串行化。与 Android 线“一条消息不阻塞下一条”的发送队列设计对齐：
  UI 允许并行发送，内核按任务独立落盘。
- 重传路径（复用既有 ciphertext）从文件读回整段字节再上传；阶段 2 首版仍是整段读入
  内存（上传栈 `authorized_raw` 需要 `Vec`），后续可评估流式 body，属于单独的优化项。

## 5. 安全与清理

- 文件保护等级与 DB 一致：目录 0700、文件 0600；iOS 的 Complete 由 `secure/`
  目录属性继承（内核不调平台 API，保持可移植）。
- **恢复态清理**（`cleanup_all/cleanup_received`，锁/登出/退出时触发）：只清可再生产物
  ——`received/` 解密展示副本与 `media-tmp/` 临时文件；`media-objects/` 下的密文与 DB
  密文一致持久（离线可见），不在此路径删除。
- **账号擦除/清库路径**：删除整个 `media-objects/` 目录连同对应 DB 行（iOS 壳
  `erase_local_data` 与启动残留清理均已接入；Android 擦除路径随阶段 4）。**登出、锁库与
  4403/4409 一律保留本地数据**（2026-12-13 定案：登出=锁保险库，不清任何本地数据），
  与 `cleanup_all/cleanup_received` 的既有例外口径一致。单条媒体删除（当前版本没有
  单条删除入口）将来实现时，在同一事务里删除 DB 行并 unlink 对应文件；顺序先 DB 后
  文件，残留文件由孤儿清扫兜底。
- 哈希校验保持在读路径：从文件读出的字节仍校验 `ciphertext_sha256` 与 AEAD，
  任何失败按现有错误映射失败关闭。

## 6. 分阶段落地与测试

- 阶段 2（存储层，**已实施**）：schema v6 加列 + `media_files` 文件模块 + 读写一次切换
  （Q1=B，无双读、无全量迁移）+ 旧内容行后台作废 + 入站 id 字符集校验；BLOB 列保留、
  恒 NULL。
- 阶段 4（空间与清理）：孤儿清扫、存储统计 additive `mediaObjectsBytes`（`userData`
  字段，内核遍历求和、含 `tmp/`）、Android 擦除路径。**孤儿清扫是发布前必做项**（替换
  待传行与崩溃窗口都会留下无行引用文件）。实现时机：解锁后独立线程
  `keel-media-sweep`，与 purge 并发、各自小批持锁；sweep 可能先于 purge 删掉已替换/
  作废行对应的文件——读路径 `load_if_present` 返回 None 走重取，属可接受语义，相关行
  下一轮 purge 删除。
- 阶段 5（收尾，可选）：删 BLOB 列（新库直接建无 BLOB 表）；契约文档 §2.4 措辞与设计稿
  同批由主 PM 提交口径。
- 测试计划：
  - 单元：store/load 往返、路径越界与 symlink 拒绝、字符集拒绝、权限 0600/0700、
    作废幂等与失败跳过。
  - 集成：上传/下载落文件、重试复用文件、ack 需要文件、锁后离线物化、传输失败不删。
  - 并发：不做注入式单测（难以稳定断言「message_send 不等待文件写」），口径为
    代码路径评审 + 一次 debug 真机 `media.prof` 抽测（Q7）。结构理由：文件 IO 在
    DB 锁外；DB 事务只覆盖元数据行（路径/哈希/大小）；purge 批间释放 DB 锁。评审
    按这三条核代码路径，硬证据以 `media.prof` 抽测数据记录。
  - 安全：iOS 数据保护下文件可读性（设备验收）；读路径哈希不符失败关闭。
- 证据口径（Q7）：以代码路径评审 + `media.prof` 抽测为主；开发期不做 VACUUM，DB
  旧页只清零不缩容。
- **UI 并发上限已由发送队列交付（默认 2）**，验收单列。

## 7. 并发上传与全局锁（阶段 2 前后）

- 阶段 2 **前**：上传/下载的 HTTP 段与 spawn_blocking 段可并行（tokio worker≈核数、
  blocking 池 512），但 `store_pending_media` 与 `persist_downloaded_ciphertext` 仍在
  全局 DB 锁内写整段 BLOB。多条约并发时，HTTP/加密互不阻塞，**DB 写段仍然串行**，
  且会与 `message_send`、列表刷新、回执一起排队——这就是阶段 2 要解决的排队来源。
- 阶段 2 **后**：DB 事务只写元数据行（路径/哈希/大小，百微秒级），文件写入互不共享锁；
  并行上传之间、上传与 `message_send` 之间不再有长锁段。并发上限（例如 3）由 UI 发送
  队列控制，内核不强制串行；与 Android 线“一条消息不能阻塞下一条”的发送队列设计对齐。
- **UI 并发口径**：发送队列已交付（默认 2）；阶段 2 落地后 `db_store` 不再是主要
  等待，后续如需放开并发由发送队列单独评审。

