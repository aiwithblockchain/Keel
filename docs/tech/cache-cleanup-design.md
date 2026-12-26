# 本地缓存清理与用量统计 · 设计稿

> 2026-12-12 设计，依据：用户口径（2026-12-12）、[技术要求 §2.6.8](requirements.md)、[S6 媒体 checkpoint](s6-media-checkpoint.md)。口径：显式登出/4403/4409/401 不清持久化数据，只清会话凭证、解锁态与解密查看缓存。只读设计，不改代码。

## 1. 范围与口径

### 1.1 用户口径（2026-12-12）

1. 本地存储的加密数据可定时清理，周期在设置中可配置（默认每日），启动时也清一次。
2. 设置中展示当前缓存总量与分类统计，并提供手动清理入口。
3. 缓存**仅**指可再生产物：临时解密查看副本、派生缩略图、日志、孤儿临时文件。
4. 已收媒体密文（本地唯一副本）、消息历史、草稿、附件密钥属**用户数据**，不计入缓存，不得被自动或手动缓存清理删除。草稿的用户数据地位仅限应用运行期：**草稿不跨重启**，进程死亡后遗留的草稿文件在启动时按孤儿临时文件清理（用户 2026-12-12 拍板，已写入 §2.6.8）。
5. 显式登出与 4403/4409/401 不清任何本地持久化数据，只清会话凭证、解锁态与解密查看缓存。
6. 用户原话“加密数据可定时清理”以 [§2.6.8](requirements.md) 的窄定义为准：只清可再生产物，已收媒体密文等用户数据一律不动。

### 1.2 非目标（本批不做）

- 不清理数据库（消息、媒体密文、同步游标、设置）。
- 不清理草稿（应用存活期间的未发送选图/录音/文本草稿；进程死亡后的遗留草稿按孤儿清理，见 §1.1 第 4 条）。
- 不做“按容量上限自动淘汰用户数据”。
- 不清理 WebView 的 localStorage/IndexedDB/Cache（属应用运行态，误清可能丢 UI 状态；且无稳定测量口径）。
- 不改变登出/强制结束的既有语义（只清凭证、解锁态、查看缓存）。

## 2. 现状盘点（代码事实）

| 产物 | 位置 | 归属 | 当前生命周期 | 分类 |
|---|---|---|---|---|
| 已收媒体解密查看副本 | DB 同根的 `media-tmp/kernel/*` | 内核 | 锁屏/登出/退出清理；替换时覆盖 | 缓存·查看缓存 |
| 壳接收显示副本 | 与 DB 同根/`secure` 下的 `media-tmp/shell/received/*` | 壳 | 锁屏/登出/退出清理 | 缓存·查看缓存 |
| 发送草稿（选图/转码/录音） | 同上的 `media-tmp/shell/drafts/*` | 壳 | 运行期由 UI 管理、确认发送后清理；进程死亡遗留的草稿在启动 sweep 时按孤儿清理 | 运行期=用户数据；进程死亡遗留=孤儿（启动清） |
| 相机暂存 | 壳数据目录 `camera-staging/*` | 壳 | 启动清理 | 缓存·孤儿 |
| 旧版遗留目录 | 壳旧数据根 `files/media-tmp/*` | 壳 | 启动清理 | 缓存·孤儿 |
| 派生缩略图 | 当前与草稿同目录（`previewPath`） | 壳 | 随草稿 | 用户数据（随草稿）；未单独持久化 |
| 日志文件 | 当前无应用落盘日志 | — | — | 缓存·日志（暂为 0） |
| WebView 缓存 | OS/WebView 管理 | 壳 | OS 策略 | 不计入、不清理 |
| SQLite 数据库（消息/媒体密文/游标） | 与 DB 同根/`secure` 目录 | 内核 | 用户数据 | 用户数据（只统计，不清理） |

结论：当前真正需要“定时/手动清理”的磁盘产物是内核查看副本、壳接收副本、孤儿草稿/暂存/遗留目录；日志与独立缩略图暂无落盘，分类保留占位。

## 3. 缓存分类与统计口径

### 3.1 分类（契约枚举 `CacheCategory`）

| id | 中文 | 内容 | 当前来源 | 清理 |
|---|---|---|---|---|
| `viewCache` | 查看缓存 | 临时解密查看副本 | 内核 `media-tmp/kernel` + 壳 `received/` | 可清 |
| `thumbnails` | 缩略图 | 派生预览图 | 当前随草稿，无独立持久化；首期恒 0，UI 灰显 | 预留，不承诺单独清理 |
| `logs` | 日志 | 应用落盘日志 | 当前无；预留 | 可清 |
| `orphanTemp` | 其他临时文件 | 进程死亡遗留草稿（启动即清）、相机暂存、旧版遗留目录 | 壳启动扫描 | 可清 |
| `other` | 其他 | 平台可测量且确认可再生的杂项 | 各壳按需 | 可清 |

不进入缓存的用户数据：`messages`/`media_objects`（含密文）、设置文件、草稿（应用存活期间）、附件密钥（在库中）。UI 以“用户数据（不会清理）”单列展示。

`other` 恒为 0 时 UI 不展示该行；各端其它分类为 0 时灰显但不省略。

`orphanTemp` 中的遗留草稿在启动时即清，手动清理通常看不到它们；手动清理只处理仍存在的可再生产物，文案不得声称“删除草稿”。

`orphanTemp` 的扫描时机：只在启动维护时扫描一次并把结果（可清理文件清单与字节数）缓存在内存/设置文件旁的清单中；设置页统计使用该缓存结果，不在打开页面时重复遍历；手动清理后清单清零，下次启动重扫。

### 3.2 统计口径

- **精确优先**：文件系统递归求 `metadata.len()` 之和；不跟随符号链接；权限失败记 0 并把 `precise=false`。
- 内核：`media-tmp/kernel` 递归字节数；数据库文件 `db + -wal + -shm` 大小作为“消息数据库”提示值（不拆分表）。媒体密文自 v7 起不在 DB 内（受保护文件单列于 `mediaObjectsBytes`），DB 计的是消息元数据与库开销。
- 壳：`received/`、启动扫描出的孤儿目录精确求和；草稿大小作为用户数据单列。
- `totalBytes` 只汇总缓存分类，不含用户数据。
- 统计在后台线程执行，设软超时（如 500 ms/端）；超时返回已测部分并 `precise=false`，不阻塞设置页。
- 统计**不读取文件内容**，不记录路径、文件名、媒体 id。

### 3.3 估算 vs 精确

| 场景 | 结果 |
|---|---|
| 常规目录 | 精确 |
| 目录不可读/符号链接被跳过 | 保守计 0，`precise=false`，UI 标注“约” |
| 数据库“消息数据库” | 文件大小精确，但含 WAL 与空闲页，UI 注明“含数据库开销” |
| 平台缓存（WebView 等） | 不统计 |

## 4. 契约与 API 增量

### 4.1 命令（IPC，加法）

| 命令 | 请求 | 响应 | 错误 |
|---|---|---|---|
| `cache_stats_get` | `{}` | `CacheStatsResponse` | `INTERNAL` |
| `cache_clear` | `CacheClearRequest` | `CacheClearResponse` | `INVALID_INPUT`、`INTERNAL` |

- 两者均**不要求解锁**：缓存是可再生产物，锁定态也可统计与清理；内核不触碰数据库内容之外的密钥。
- **命令归属**：`cache_stats_get` / `cache_clear` 进 `COMMANDS` 目录（与 `settings_get`/`settings_update` 同先例），由壳的 core 桥实现，不走 `PlatformAdapter`——后者只描述 OS 能力（前台/后台、返回键、深链、权限），契约明确禁止把应用逻辑塞进平台适配器。共享 UI 通过 `CoreClient` 调用；`devCoreClient` 补桩（返回固定分类数据、清理成功）。
- **命令计数影响面（43 → 45）**：`crates/keel-contracts/src/commands.rs`、`crates/keel-contracts/src/lib.rs` 的计数断言、`packages/contracts/src/commands.ts`、`packages/contracts/scripts/check-contracts.mjs` 的 `contract_dump`、`docs/tech/requirements.md` §2.10 的「43 条命令」、`docs/tech/messaging-mvp-plan.md` 里程碑数字、`docs/tech/protocol-review.md` 的 43 命令记录，以及 `npm run check:contracts -w @keel/contracts` 全量校验。
- 按既有“v3 内追加不升版”先例，`CONTRACT_VERSION` 保持 4（如主 PM 要求升版另议）。

DTO 草案：

```ts
type CacheCategory = "viewCache" | "thumbnails" | "logs" | "orphanTemp" | "other";

interface CacheCategoryStats {
  id: CacheCategory;
  bytes: number;
  fileCount?: number;
}

interface CacheStatsResponse {
  totalBytes: number;              // 仅缓存分类之和
  categories: CacheCategoryStats[];
  userData: {
    databaseBytes: number;         // 消息数据库文件（含 WAL）
    mediaObjectsBytes: number;     // 受保护媒体密文文件（含 tmp 分片）
    draftBytes: number;            // 草稿（壳测量，缺省 0）
  };
  precise: boolean;
  measuredAt: number;              // Unix ms
}

interface CacheClearRequest {
  scopes?: CacheCategory[];        // 缺省 = 全部缓存分类
}

interface CacheCategoryResult {
  id: CacheCategory;
  freedBytes: number;
  fileCount: number;
  ok: boolean;
}

interface CacheClearResponse {
  freedBytes: number;
  results: CacheCategoryResult[];
  skippedActive: number;           // 正在使用的查看副本（跳过的文件数）
}
```

### 4.2 内核 API（keel-session，非 IPC）

- `cache_view_stats(db_path: &Path) -> { bytes, files }`：由壳传入消息库路径，内核据此推导 `media-tmp/kernel` 与 `db/-wal/-shm`，不在壳侧重复目录规则。
- `cache_view_clear(db_path: &Path) -> { freed_bytes, files, skipped_active }`：删除查看副本；跳过在途 `media_tasks`（上传/下载中）对应的文件；**不调用 `clear_media_temp` 之外的任何“全清”入口**，尤其不得调用会删草稿的 `cleanup_all`/`mediaCleanupAll`。
- `cache_database_bytes(db_path: &Path) -> u64`：统一口径为 `db + -wal + -shm` 文件大小之和。
- 内核不提供跨目录的“启动维护”函数：壳侧实现唯一入口 `startup_maintenance(data_dir, db_path)`，内部调用内核 `cache_view_clear(db_path)` 清 kernel 子树，再扫描并清理壳自有目录（received/、遗留草稿、camera-staging、旧版目录）；每端只此一个启动清理函数，不出现第二套孤儿扫描。
- 所有路径先 `canonicalize` 并校验位于白名单根内；越界或符号链接一律拒绝（fail-closed），仅返回 `INTERNAL`，不带路径。

### 4.3 壳层职责

- 提供自有目录的测量/清理：`received/`、孤儿扫描（遗留草稿、camera-staging、旧版目录）。
- 组合内核数字与自有数字，返回统一 DTO。
- 后台清理入口使用内核纯函数清理 `kernel` 子树，不经 vault。

## 5. 设置项与持久化

### 5.1 设置字段

`Settings` 增加：

```ts
type CacheCleanupInterval = "daily" | "weekly" | "monthly";

interface Settings {           // 追加字段
  cacheCleanupInterval: CacheCleanupInterval;   // 默认 "daily"
}
interface SettingsPatch {
  cacheCleanupInterval?: CacheCleanupInterval;  // 缺省=不变；wire 宽收，内核校验
}
```

- **patch 宽收、内核校验**：请求侧 `SettingsPatch.cacheCleanupInterval` 按字符串接收（Rust `Option<String>`），内核用 `CacheCleanupInterval::parse` 做白名单校验，非法值返回 `INVALID_INPUT`；响应侧 `Settings.cacheCleanupInterval` 仍为严格枚举，TS 侧联合类型保留编译期约束。
- 不提供“关闭自动清理”（已决，见 §13）。

### 5.2 持久化位置

- 设置命令 `settings_get` / `settings_update` 目前只在契约目录中、尚未实现；本批一并落地最小实现。
- **落盘为独立 JSON 文件**，而不是 SQLite 表：硬锁钩子会关闭消息库，而启动清理发生在解锁之前，设置必须在不打开 DB、不持有 vault 会话时也可读。路径按端：
  - iOS：`<data>/secure/settings.json`（与消息库同目录）；
  - Android：`<data>/settings.json`（应用私有数据根）；
  - 桌面：`<app data>/settings.json`。
- 写入要求：同目录临时文件写完后 `fsync` + 原子 rename；临时文件与目标文件都设 `0600`/iOS `FileProtectionComplete`；install 失败或进程中断时删除临时文件，保留旧文件；不含地址/消息/密钥。
- iOS 实现注意：`secure/` 目录属性只对**新建文件**生效，`settings.json` 落盘时必须显式 `set_file_protection_complete`（含原子替换后的新文件），不能只依赖目录继承。
- 键名：
  - `cacheCleanupInterval`：`daily|weekly|monthly`
  - `cacheCleanupLastRunAt`：Unix ms（内部键，不暴露给 UI）
  - `cacheCleanupLastResult`：`ok|partial|failed`（内部，供诊断，不记路径）
- 现有 `Settings` 的 `autoDecryptMessages` / `autoLockMinutes` / `messageExpirySecs` 一并用该文件持久化（v16 起以 `autoDecryptMessages` 取代旧 `autoDecrypt`，旧键直接忽略、不迁移）；本批只接线缓存周期，其余字段按既有契约语义保留。
- **阶段 1 默认值写死（统一口径，避免各端各写）**：`autoDecryptMessages=true`（默认开启）、`autoLockMinutes` 取平台默认（当前双端 `60`；平台差异由壳在首次创建文件时注入，之后以文件为准）、`messageExpirySecs=null`、`cacheCleanupInterval="daily"`。文件缺失时按这套默认值创建落盘；文件已存在但损坏/非法时不按默认值重建，见下。
- **并发写：单写者**。设置文件的“读—改—写”统一由内核的一个 `SettingsStore` 串行化（进程内 Mutex；同一时刻只允许一个写事务），后台写 `cacheCleanupLastRunAt` 与用户改周期都经过它，禁止壳侧各自读改写，避免丢更新。
- 设置属用户数据，缓存清理不删该文件；删号流程按 §2.6.4 删除。
- **v16 失败关闭（2026-12-26，取代旧“损坏按默认值重写”）**：既有文件包含显式 `null`（不允许 null 的字段）、类型错误或非法值时，整个文件进入 `read_failed`：生效 `autoDecryptMessages=false`、清理账目清空、**不重写文件**；重启后仍失败关闭，直到用户显式保存 `autoDecryptMessages` 恢复。失败状态下 `settings_get` 返回 `INTERNAL`，`record_cleanup_run` 返回 `INTERNAL`（不得借清理写回损坏文件），周期清理不写账目；`message_list` / `request_list` 按关闭运行不报错。合法 `null` 仅限 `messageExpirySecs`（关闭）与 `cacheCleanupLastRunAt` / `cacheCleanupLastResult` 账目字段；旧 `autoDecrypt` 键忽略。缺省字段取默认值。详见 `docs/tech/requirements.md` §2.6.2。

## 6. 清理任务与调度

### 6.1 触发点

1. **启动**：壳启动后（无需解锁、不打开消息库）调用唯一入口 `startup_maintenance`，合并“孤儿扫描 + 查看缓存清理”；不阻塞首屏。周期与上次时间读设置文件。
2. **周期**：应用前台/恢复时检查 `now - last_run_at >= interval`，到期则后台执行；这是跨平台保证的主路径。
3. **后台（尽力）**：
   - Android：WorkManager 周期任务（最小 15 分钟；按周期重排），Doze 下由系统延迟；进程被杀后由系统拉起轻量任务。
   - iOS：**首期只做启动 + 前台/恢复检查，不注册 BGTask**（不做 Info.plist/AppDelegate 注册，避免 `NSFileProtectionComplete` 锁屏冲突）；BGAppRefreshTask 列为后续批。
   - 桌面：前台定时器 + 启动检查。
4. **锁屏/硬锁**：沿用既有“锁屏清查看缓存”；清理任务与锁钩子共用同一实现，幂等。

### 6.2 语义

- **幂等**：删除不存在的文件视为成功；重复执行无副作用。
- **清理范围与共用实现**：缓存清理只共用内核 `cache_view_clear`（内部即 `clear_temp_dir`，限 kernel 子树）与壳 `received/` 删除；**不得复用 `cleanup_all`/`mediaCleanupAll`**（它们会连运行期草稿一起删）。启动 sweep 保留现有行为（清遗留草稿），但并入唯一的 `startup_maintenance` 执行，不与周期清理混用。
- **并发**：清理时跳过在途任务——内核按 `media_tasks`/在途上传下载登记跳过对应文件；壳按正在录像/上传/下载的文件跳过。查看器不做显式登记：已物化 handle 被清后，下次打开按现有逻辑重新 `media_download`（可接受重下载）。手动清理遇到跳过项报告 `skippedActive`，不取消传输。
  现状（阶段 1b）：内核活跃登记只覆盖下载任务「写入 temp → 任务结束」的持有期；`media_download` 返回后交给 UI 的 kernel 查看 handle 不登记，`cache_view_clear` 会直接删除它，壳的 `received/` 副本可重建，下次打开按需重新下载。
- **失败重试**：部分失败不写 `last_run_at`（保持到期），下次触发重试；单个平台每进程最多重试 3 次，避免抖动；失败只记计数，不记路径。
- **Doze/进程死亡**：后台任务可能不执行；正确性由启动与前台检查兜底。`last_run_at` 持久化，进程重启后据此判断是否到期。
- **与登出关系**：显式登出/4403/4409/401 只清凭证、解锁态与查看缓存（既有行为），不触发缓存清理任务、不动 `last_run_at`。例外：登出时**正在进行、未保存的录音**会随 `record_cancel()` 中止并删除半成品；运行期已保存的草稿保留。

### 6.3 周期生效

- 用户修改周期后：壳重排后台任务——Android 用 `cancelUniqueWork` + `enqueueUniquePeriodicWork(REPLACE)`（`updateWork` 不改周期）；iOS 首期无后台任务、无需重排；并立即做一次“是否到期”检查；周期设置本身不触发立即清理。
- 时区/时钟回拨：`last_run_at` 用 Unix ms；若 `now < last_run_at` 视为到期一次并重写时间，避免永久不清理。

## 7. 共享 UI：设置 →「存储与缓存」

### 7.1 结构

在 `SettingsScreen` 根页新增一行「存储与缓存」，进入 `page = "storage"`（`SettingsPage` 扩展，`settingsBack.ts` 的 union 与 `applySettingsBack` 的 switch 同步补分支，Android 返回键走现有 settingsBack 栈）：

- 数据来源：`cache_stats_get` / `cache_clear` 与 `settings_update` 全部经 `CoreClient`（与其它 IPC 一致），**不新增 `PlatformAdapter` 方法**；`devCoreClient` 补固定桩数据。
- 缩略图分类当前恒为 0：UI 灰显并标注不可单独清理，不做清理承诺。

1. **缓存**
   - 总量（大号数字，`formatBytes`）。
   - 分类行：查看缓存 / 缩略图（恒 0，灰显）/ 日志（恒 0，灰显）/ 其他临时文件。
   - `precise=false` 时总量前加“约”。
2. **用户数据（不会清理）**
   - 消息数据库：`databaseBytes`（注明“含数据库开销”）。
   - 草稿：`draftBytes`（无则隐藏）；注明“草稿不跨重启，上次退出遗留的草稿会在下次启动时清理”。
3. **自动清理**
   - 三选一：每日 / 每周 / 每月（默认每日），写 `settings_update`。
4. **清理缓存**（危险动作样式）
   - 点击弹确认：标题「清理缓存？」；正文「将删除可再生的临时文件（解密查看副本、缩略图、日志、孤儿临时文件），不会删除消息或已收媒体。不会删除正在使用的草稿；上次退出遗留的草稿会在下次启动时清理。」；按钮「清理」/「取消」。
   - 执行中禁用入口并显示进度态；完成 toast「已释放 {size}」；`skippedActive>0` 时附「有 {n} 个文件正在使用，未清理」。
   - 失败显示通用「清理失败，请稍后重试」，不展示路径。

### 7.2 文案（en / zh-Hans）

| key | zh-Hans | en |
|---|---|---|
| settings.storage.title | 存储与缓存 | Storage & cache |
| settings.storage.cache | 缓存 | Cache |
| settings.storage.viewCache | 查看缓存 | View cache |
| settings.storage.thumbnails | 缩略图 | Thumbnails |
| settings.storage.logs | 日志 | Logs |
| settings.storage.orphanTemp | 其他临时文件 | Other temporary files |
| settings.storage.other | 其他 | Other |
| settings.storage.userData | 用户数据（不会清理） | Your data (never cleared) |
| settings.storage.database | 消息数据库 | Message database |
| settings.storage.databaseNote | 含数据库开销 | Includes database overhead |
| settings.storage.mediaStore | 媒体存储 | Media storage |
| settings.storage.mediaStoreNote | 收发过的加密媒体文件 | Encrypted media you sent and received |
| settings.storage.drafts | 草稿（不跨重启） | Drafts (don't survive restarts) |
| settings.storage.draftsNote | 上次退出遗留的草稿会在下次启动时清理 | Drafts left by a previous session are cleared at next launch |
| settings.storage.autoCleanup | 自动清理 | Automatic cleanup |
| settings.storage.daily | 每日 | Daily |
| settings.storage.weekly | 每周 | Weekly |
| settings.storage.monthly | 每月 | Monthly |
| settings.storage.clear | 清理缓存 | Clear cache |
| settings.storage.confirmTitle | 清理缓存？ | Clear cache? |
| settings.storage.confirmBody | 将删除可再生的临时文件（解密查看副本、缩略图、日志、孤儿临时文件），不会删除消息或已收媒体。不会删除正在使用的草稿；上次退出遗留的草稿会在下次启动时清理。 | This removes regenerable temporary files (decrypted view copies, thumbnails, logs, orphaned temp files); messages and received media are kept. Drafts in use are never removed; drafts left by a previous session are cleared at next launch. |
| settings.storage.freed | 已释放 {size} | Freed {size} |
| settings.storage.skipped | 有 {n} 个文件正在使用，未清理 | {n} files are in use and were kept |
| settings.storage.failed | 清理失败，请稍后重试 | Couldn't clear the cache. Try again. |
| settings.storage.partial | 已释放 {size}，部分缓存未能清理，请稍后重试。 | Freed {size}; some cache couldn't be cleared. Try again later. |
| settings.storage.clearing | 正在清理… | Clearing… |
| settings.storage.confirm | 清理 | Clear |
| settings.storage.approx | 约 {size} | about {size} |
| settings.storage.statsUnavailable | 无法读取 | Couldn't read cache stats. |
| settings.storage.note | 缓存仅包含可再生的临时文件 | Cache holds regenerable temporary files only |

### 7.3 交互与无障碍

- 清理按钮与设置项都要有 `aria-label`；确认弹窗焦点陷阱、Esc 取消。
- 页面打开时先显示骨架/上次值，统计完成再刷新；统计失败显示“无法读取”而非 0。
- 手动清理在锁定态也可用（缓存可再生产），不要求解锁。

## 8. 安全与隐私

- **范围白名单**：清理只接受已知根（内核 `media-tmp/kernel`、壳 `received/`、`camera-staging`、旧版遗留目录）；`canonicalize` 后必须仍在前缀内，符号链接与 `..` 拒绝；失败整类跳过并返回 `ok=false`，不部分误删。
- **不碰用户数据**：`cache_clear` 不 DELETE 任何表行、不删运行期草稿、不删 DB/WAL/shm；进程死亡遗留草稿只由启动维护按孤儿清理，不属于 `cache_clear`；祖先目录为数据库目录时二次校验。
- **不记录敏感信息**：日志只记分类字节数、文件数、耗时、成功/失败；不记路径、文件名、媒体 id、地址。崩溃报告同样 scrub。
- **fail-closed**：路径校验失败、根不存在且无法确认时，不做删除（统计可返回 0 + `precise=false`）。
- **锁定态**：清理不需要密钥；不得借此读取或导出文件内容。
- **主动删除明文**：查看副本是明文，删除后依赖 OS 全盘加密；不承诺物理擦除（与 §2.6.4 口径一致）。

## 9. 平台差异

| 平台 | 查看缓存 | 壳目录 | 调度 | 备注 |
|---|---|---|---|---|
| Android | 内核 `media-tmp/kernel` | `media-tmp/shell/received`、`drafts`、`camera-staging`、旧版 `files/media-tmp` | WorkManager（≥15 min，Doze 延迟）+ 启动/前台检查 | 后台 Worker 用内核纯函数清理 kernel 子树；不初始化 vault |
| iOS | 内核 `secure/media-tmp/kernel` | `secure/media-tmp/shell/{drafts,received}` | **首期只做启动 + 前台/恢复检查**；BGAppRefreshTask 列为后续批（不做 Info.plist/AppDelegate 注册，避免锁屏 `FileProtectionComplete` 冲突） | 后台时间片与锁屏限制留到后续批评估 |
| 桌面 | 内核 `media-tmp/kernel` | 壳临时目录 | 启动 + 前台定时器 | 无 OS 后台任务，前台保证即可 |

## 10. 测试计划

| 层 | 用例 | 运行方 |
|---|---|---|
| 契约 | DTO 序列化/反序列化、枚举白名单、SettingsPatch 缺省语义、命令目录计数 | 用户跑 `cargo test` |
| 内核 | 统计只含 kernel 子树；清理删查看副本、跳过活跃 handle、幂等；路径越界/符号链接 fail-closed；`databaseBytes` 含 WAL；设置文件读写、原子替换与非法周期拒绝；**设置并发写不丢更新（mutex 串行）**；`last_run_at` 更新与时钟回拨 | 用户跑 `cargo test` |
| 壳（Rust 单测） | 目录求和与清理、孤儿扫描、活跃文件跳过、启动 sweep 按定义清理遗留草稿（运行期草稿不动）；**周期变更触发后台任务重排（Android cancel+REPLACE；iOS 首期无后台任务）** | 用户跑壳 cargo |
| 共享 UI | `formatBytes`、确认流程、清理中禁用、失败/部分成功文案、周期选择写回、锁定态可用 | 秒级 `npm test -w @keel/ui` 自跑 |
| 端到端 | 发送/接收后查看缓存增长→清理后归零；下载中手动清理跳过活跃；锁屏后清理；进程重启后孤儿扫描；周期改每日→次日到期清理；Android 后台任务被 Doze 延迟时启动补清；登出后持久化数据仍在 | 双端模拟器/真机 |

负向：数据库目录不可删、根为符号链接、统计超时、后台任务未执行时下次启动兜底。

## 11. 分期与估时

| 阶段 | 内容 | 估时 |
|---|---|---|
| 1 内核 | contracts（两命令 + DTO + Settings 字段）、设置文件与 settings_get/update 最小实现、内核统计/清理 API、纯函数后台入口、单测 | 2 人天（留余量） |
| 2 共享 UI | 「存储与缓存」页、文案、确认与状态、单测；Android 先实现并验收，再同步 iOS | 1–1.5 人天 |
| 3 双壳 + 桌面 | 自有目录测量/清理、启动/前台调度、Android WorkManager、iOS 启动+前台（无 BGTask）、桌面定时器；双端验收 | Android 0.5–1；iOS 0.5；桌面 0.5 |
| 验收与评审 | bob（共享 UI/Android）、clark（iOS）评审 + 双端验收 | 0.5–1 |

合计约 5–6.5 人天，排在 S6 收口、4400 小批与登出缺陷批次之后。

## 12. 风险

1. **草稿语义（已拍板）**：运行期草稿属用户数据、不参与清理；草稿不跨重启，进程死亡遗留文件按孤儿在启动时清理；UI 不承诺草稿跨重启保留；如需草稿持久化另立需求。
2. **后台执行不确定性**：Android WorkManager 受 Doze 延迟；iOS 首期无后台任务，只靠启动/前台。UI 不应承诺“每天准点清理”。
3. **统计开销**：大目录递归可能拖慢设置页；限时 + 后台线程 + 部分结果。
4. **误删风险**：路径白名单与 canonicalize 必须单测覆盖；宁可少删不可越界。
5. **与锁钩子重复执行**：清理幂等，共用实现避免两套逻辑。
6. **用户认知**：缓存与用户数据必须分栏明确，确认文案写清“不删消息/媒体/正在使用的草稿；上次退出遗留的草稿下次启动清理”。
7. **锁定态 UI 可达性（验收观察，2026-12-12）**：整机锁定（冷启动/立即锁定）时 UI 全拦，设置→「存储与缓存」不可达属预期；§7.3「锁定态可清理」指命令层不要求解锁，由启动/前台维护覆盖。若产品要求锁屏直达该页，另立需求。
8. **附件预览关闭丢草稿（验收观察，2026-12-12）**：PHPicker 选图进入附件预览后点「关闭」会丢弃运行期草稿，iOS 验收中改以同格式文件模拟运行期草稿；非本批缺陷，记入 backlog 评估。

## 13. 开放问题与已决口径

**待用户拍板**

（无；草稿定义已由用户 2026-12-12 拍板，见 §1.1 第 4 条与风险 1。）

**已决（bob 评审建议，主 PM 2026-12-12 同意）**

1. **不提供“关闭自动清理”**：周期固定每日/每周/每月，不加 `never`。
2. **不引入应用落盘日志**：`logs` 分类保留 0；将来加文件日志时再启用。
3. **不清理 WebView 缓存**：不计入统计、不清理。
4. **用户数据不拆分**：只给数据库文件总大小（含 WAL），不分消息/媒体。
5. **活跃传输**：跳过并提示（`skippedActive`），不暂停、不取消传输。
6. **设置归阶段 1**：`settings_get/update` 与缓存周期一起落地。

**已决（clark 评审建议，主 PM 2026-12-12 拍板）**

7. iOS 首期不注册 BGTask、不改 `FileProtectionComplete`：只做启动 + 前台检查。后续补 BGTask 时必须：①加 `isProtectedDataAvailable` 门（不可用即空转，不读 secure/）；②补 Info.plist `BGTaskSchedulerPermittedIdentifiers` 与 `UIBackgroundModes`；③重评文件保护档位。

## 14. 延迟解密明文内存缓存（v16，2026-12-26）

> 对应设计 `docs/design/delayed-decrypt-review-20261225.md` 与实现 `packages/ui/src/delayedDecrypt/`。此缓存不属于本设计 §3 的磁盘缓存分类，不计入缓存用量、不参与自动/手动缓存清理，也不受 `cache_clear` 或 `cache_stats_get` 影响。

- **位置与形态**：逐条揭示得到的消息明文只保存在共享 UI 的 JS 进程内存缓存（`plaintextCache`）：按 peer 分组，支持 `clientId` 别名（供出站持久化回执保持展示连续）、generation epoch 防异步串写、LRU 上限 **1,000 条**。不落盘、不写日志、不进入统计或诊断；媒体字节不缓存。进程死亡/重启自然清空。
- **唯一来源与显示决策**：缓存是揭示后明文的唯一来源；`MessageBodyGate` 是唯一显示决策点（优先级：系统行/`undecodable` > 开关开启明文 > 缓存明文 > 信封）。开关未加载按关闭处理。
- **清除时机**：
  - 全清（`clearAll`）：硬锁（`app-locked`）、软锁（`soft-locked`）、登出/会话失效（`session-updated` 且 `loggedIn:false`）、删号/自毁擦除、`autoDecryptMessages` 开关保存成功（不论开→关或关→开）、设置加载失败（`readFailed`）。
  - 消息级清理：消息过期与 `messages-expired` 事件清空对应消息（或全量清空，按事件范围）。
  - 单 peer 清理：本地删除会话（`clearPeerOnLocalDelete`）、拉黑（`clearPeerOnBlock`）。
  - 关系/请求更新：对账器重新拉取会话与请求列表，严格校验行数据；拉取失败或行畸形时失败关闭（不误清），带 generation 防旧结果覆盖新状态。
- **保留场景**：离开会话、切换标签页、短暂进入后台（未触发软锁/硬锁）不清空；回到前台继续显示已揭示明文或信封。
- **失败关闭**：设置读取失败或 `settings_get` 返回 `INTERNAL` 时，设置控制器将生效开关置为 `false` 并清空缓存；任何缓存未命中/被清除的消息回落为信封，不自动重新请求明文。
- **与出站乐观气泡**：出站乐观气泡不走信封；持久化回执后按 `clientId` 把正文注入内存缓存以保持展示连续，不新增明文持久化。
- **测试与验证**：单测覆盖 LRU 1,000 淘汰、别名、epoch、各清除/保留触发、设置失败关闭与对账器失败关闭；端到端 DOM/浏览器验证属后续阶段（阶段 5）。
