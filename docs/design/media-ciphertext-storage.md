# 媒体密文落盘（阶段 2 设计，未实施）

状态：设计待审（2026-12-13）。阶段 1（spawn_blocking + 阶段事件）已另行实施。
背景：`media_objects` 把整段 ciphertext 存 SQLite BLOB，而 DB 是单个
`Mutex<Connection>`（`messaging/db.rs` `with_connection`）。上传的
`store_pending_media` 与下载的 `persist_downloaded_ciphertext` 在持锁期间写入
整段 BLOB，图片/语音期间 `message_send`、列表刷新与回执全部排队。目标：把密文
放到受保护文件，DB 只存路径/哈希/大小，让日志与发送互不阻塞。

## 1. 存储布局

- 根目录：`<data_dir>/secure/media-objects/`（持久，**不放** `media-tmp`，后者是
  可再生产物的清理域）。
  - `sent/<upload_id>.ct`：发送侧待重传/已接受对象（按 upload_id 索引，重试语义不变）。
  - `recv/<media_id>.ct`：接收侧已落库密文（离线可见）。
  - `tmp/`：写入中的临时文件（`.part` 后缀），与最终名同目录不同名，保证 rename 原子。
- 命名只用既有 id（`[A-Za-z0-9_-]`）加固定后缀，`sent/` 与 `recv/` 前缀避免两类 id
  撞名。目录 0700、文件 `set_private_file`（iOS：`FileProtectionComplete`；桌面/Android
  沿用同一 helper 的平台实现）。
- DB 变更：`media_objects` 增加
  - `ciphertext_path TEXT NULL`（相对路径，如 `recv/<id>.ct`）；
  - 保留 `ciphertext_sha256`、`ciphertext_size`。
  第一阶段**保留** `ciphertext BLOB` 列（迁移期双读、便于回滚），停止写入后择期删除列。

## 2. 迁移

- 触发：messaging 服务打开 DB 后、开始接命令前执行一次迁移（`PRAGMA user_version`
  标记 `2`）。每行一个事务：读 BLOB → 写 `tmp/*.part` → fsync 文件与目录 →
  rename 到最终路径 → `UPDATE media_objects SET ciphertext_path=? WHERE rowid=? AND
  ciphertext_path IS NULL`（不清空 BLOB，迁移期保留）。
- 批量：每次取 1 行、释放 DB 锁再写文件（`with_connection` 只包住读与更新），
  避免迁移本身长时间持锁；失败的行跳过并记日志，下次启动重试。
- 读取：`load_media_by_id/upload` 返回 `CiphertextSource::{Blob(Vec<u8>), File(PathBuf)}`，
  `ciphertext_path` 为空则回退读 BLOB（旧行/迁移失败行）。
- 回滚：迁移前把 DB 文件复制为 `messages.db.pre-media-files` 备份。回滚 = 停止写文件，
  `user_version` 降回 1，代码读路径回退 BLOB；因 BLOB 在迁移期仍保留，备份加双读可覆盖
  回滚窗口。**不承诺**回滚后保留迁移之后新增的媒体历史（开发阶段按“无真实用户、
  可清空重来”的口径处理，正式发布前一次性迁移即可）。

## 3. 崩溃一致性

写入顺序（发送与接收相同）：临时文件 → `fsync(file)` → `rename(part → final)` →
`fsync(dir)`（尽力）→ DB 事务写路径/哈希/大小。
- DB 绝不引用不存在的文件（文件先于 DB 持久）。
- 崩溃窗口只在“文件已落盘、DB 未记”产生孤儿文件：启动迁移后执行一次孤儿清扫：
  遍历 `sent/`、`recv/`，删除不在 DB `ciphertext_path` 集合中且 mtime 超过 10 分钟的
  文件（避免误删并发写入中的文件）。孤儿是密文，无明文泄露风险。
- DB 事务失败：删除刚落的文件，按现有“失败关闭”语义返回错误（与今天 BLOB 写失败
  的行为一致）。

## 4. 并发与发送队列

- 文件写入互不共享锁；DB 锁只覆盖元数据行（路径/哈希/大小）的 upsert，持锁时间从
  数 MB BLOB 写降为百微秒级，`message_send`/列表/回执不再排在其后。
- 多条上传并行：任务表已按 `task_id` 隔离，文件按 `upload_id` 命名，无冲突；
  内核不需要新增串行化。与 Android 线“一条消息不阻塞下一条”的发送队列设计对齐：
  UI 允许并行发送，内核按任务独立落盘。
- 重传路径（复用既有 ciphertext）从文件读回整段字节再上传；阶段 2 首版仍是整段读入
  内存（上传栈 `authorized_raw` 需要 `Vec`），后续可评估流式 body，属于单独的优化项。

## 5. 安全与清理

- 文件保护等级与 DB 一致（Complete；Android/桌面沿用现有 helper），目录 0700。
- **恢复态清理**（`cleanup_all/cleanup_received`，锁/登出/退出时触发）：只清可再生产物
  ——`received/` 解密展示副本与 `media-tmp/` 临时文件；`media-objects/` 下的密文与 DB
  密文一致持久（离线可见），不在此路径删除。
- **账号擦除/清库路径**：删除整个 `media-objects/` 目录连同对应 DB 行。**登出、锁库与
  4403/4409 一律保留本地数据**（2026-12-13 定案：登出=锁保险库，不清任何本地数据），
  与 `cleanup_all/cleanup_received` 的既有例外口径一致。单条媒体删除（当前版本没有
  单条删除入口）将来实现时，在同一事务里删除 DB 行并 unlink 对应文件；顺序先 DB 后
  文件，残留文件由孤儿清扫兜底。
- 哈希校验保持在读路径：从文件读出的字节仍校验 `ciphertext_sha256` 与 AEAD，
  任何失败按现有错误映射失败关闭。

## 6. 分阶段落地与测试

- 2a（无行为变化的基础设施）：加列 + `CiphertextSource` 双读 + 文件 store/load helper；
  写入仍走 BLOB；单测覆盖双读与路径校验。
- 2b（切换写入）：发送 `store_pending_media`、下载 `persist_downloaded_ciphertext`
  改为写文件 + 元数据事务；保留 BLOB 空置；测量 `db_store` 与 `message_send` 边界耗时验证收益。
- 2c（迁移与回收）：启动迁移 + 孤儿清扫 + `user_version`；迁移幂等与失败跳过测试。
- 2d（收尾，可选）：停止保留 BLOB 列（新库直接建无 BLOB 表），删除回滚备份逻辑。
- 测试计划：
  - 单元：store/load/迁移幂等/孤儿清扫/路径越界拒绝（只能落在根目录内）。
  - 并发：两个上传并行 + 同时 `message_send`，断言 `message_send` 不等待文件写入
    （用测试探针或 MockHttp 控制上传停顿）。
  - 崩溃：写入临时文件后中止（模拟），重启清扫不留孤儿、DB 无坏引用。
  - 安全：文件权限/保护等级断言（iOS 构建上测）；读路径哈希不符失败关闭。
- 验收依赖阶段 1 的 debug 探针（`media.prof`）：先证明 `db_store`/`http` 拖慢
  `message_send`，再排期实施 2b 起的代码。
- **UI 并发上限是阶段 2 之前的独立交付项，验收单列**，不并入本设计的实施范围。

## 7. 并发上传与全局锁（阶段 2 前后）

- 阶段 2 **前**：上传/下载的 HTTP 段与 spawn_blocking 段可并行（tokio worker≈核数、
  blocking 池 512），但 `store_pending_media` 与 `persist_downloaded_ciphertext` 仍在
  全局 DB 锁内写整段 BLOB。多条约并发时，HTTP/加密互不阻塞，**DB 写段仍然串行**，
  且会与 `message_send`、列表刷新、回执一起排队——这就是阶段 2 要解决的排队来源。
- 阶段 2 **后**：DB 事务只写元数据行（路径/哈希/大小，百微秒级），文件写入互不共享锁；
  并行上传之间、上传与 `message_send` 之间不再有长锁段。并发上限（例如 3）由 UI 发送
  队列控制，内核不强制串行；与 Android 线“一条消息不能阻塞下一条”的发送队列设计对齐。
- **阶段 2 未落地前的 UI 兼容口径**：UI 先降低媒体并发（同账号同时在途的媒体发送限制在
  1–2 条，或走串行发送队列），避免多条大 BLOB 连续抢锁把 `message_send` 拖住；入口仍是
  “允许排队”，不禁止用户连续发送。探针测量证明 `db_store` 不再是主要等待后，再放开并发。
  **UI 并发上限本身是阶段 2 之前的独立交付项，验收单列**（见 §6 末尾）。

