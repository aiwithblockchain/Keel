# D39 评估：下次登录清理后 WebKit 系统缓存残留（WKWebView）

状态：**评估完成，仅文档，未改运行时代码**（2026-12-18，0.3.22 纯工程项批）。
范围：`client/ios` 壳 + Tauri/wry 0.58.2 / Tauri 2.13.0 实际行为（`client/ios/src-tauri/Cargo.lock`）。
结论摘要：残留属实，**建议清理，非阻断**；首选复用 Tauri 现有 `WebviewWindow::clear_all_browsing_data()`，在「下次登录冷启动清理成功 / 登出成功 / 用户清理缓存」三处 best-effort 触发，实施前须在模拟器实测确认该 API 是否覆盖 `tmp/CachedMedia-*` 与 `diskcacherepository.plist`。

## 1. 现象与证据

来源：0.3.20 验收 N-2 ③（iOS 模拟器 `DAF492F4-741F-4430-BB69-127414CB2256`，iOS 27.3 24C64），证据：

- `/tmp/keel-final-acceptance/20261218-114200/ios/DAF492F4-741F-4430-BB69-127414CB2256/N2-step3-coldstart-cleanup-summary.json`
- 同目录 `N2-step4-round4-summary.json`

观察事实：

- 设置「消息保留」为「下次登录」，播放语音后强杀，冷启动重新解锁触发 NextLogin 清理：会话 UI 显示「还没有消息」，内核 live message rows 0、`media_objects` 0、secure media / temp / outbox 文件为空、会话列表保留。
- App 容器 `tmp/` 下仍留 `CachedMedia-Zk3YCm`（8192B）、`CachedMedia-C4rxbe`（8192B）、`diskcacherepository.plist`（1382B），mtime 来自强杀前语音播放（12:40）；第二次冷启动（round4）后同样 3 个文件仍在。
- 验收记录将其归为 WebKit MediaCache 残留，定性为非内核安全目录的非阻断观察项。仓库代码（`client/ios/src-tauri/src`、`crates/**`、`packages/ui/src`）不包含对这两个文件名的写入；生产代码也不使用 `std::env::temp_dir()`（仅测试代码）。
- 未在源码级确认这两个文件名分别由 WebKit 的媒体缓存还是 NetworkCache 模块写出（iOS 模拟器运行时二进制取自系统 cryptex，无法直接 `strings` 核对）；但二者均位于 `NSTemporaryDirectory()`（App 沙盒 `tmp/`），不受 Keel 内核/壳侧清理路径管理，这一点由代码盘点确认（见 §2）。

## 2. 现状盘点（代码级）

### 2.1 WKWebView 数据存储配置

- 依赖版本：`tauri 2.13.0`、`tauri-runtime-wry 2.13.0`、`wry 0.58.2`（`client/ios/src-tauri/Cargo.lock`）。
- `client/ios/src-tauri/tauri.conf.json:13-22` 的 `app.windows[0]` 未设置 `incognito` / `dataStoreIdentifier`；wry 在 iOS 上由此落到 `WKWebsiteDataStore::defaultDataStore`（`wry-0.58.2/src/wkwebview/mod.rs:301-309`），即**持久化数据存储**，WebKit 的磁盘/媒体缓存会写到 App 沙盒。
- 媒体展示链路：`packages/ui/src/ChatScreen.tsx:940-946` 用 `new Audio()` + `media.displayUrl(path)` 播放语音；`client/ios/src/media.ts:364` 的 `displayUrl` 是 `convertFileSrc(path)`，即经 Tauri `asset://` 自定义协议由 WKWebView 读取 `secure/media-tmp/shell/**` 下的文件（`tauri.conf.json` 的 `assetProtocol.scope` 与 CSP `media-src 'self' asset: http://asset.localhost`）。WebKit 播放媒体时会在 App 沙盒 `tmp/` 生成自己的媒体/磁盘缓存副本。

### 2.2 现有 WebView 数据清理点只有一处

- `client/ios/src-tauri/src/core.rs:3497` `Inner::clear_webview_data()`：取 `app.get_webview_window("main")`，调用 Tauri 公共 API `WebviewWindow::clear_all_browsing_data()`；无 app handle（host 测试）或无窗口时仅日志，失败也是 best-effort 日志不致命。
- 唯一调用点：`core.rs:3473`，在 `erase_local_data()`（`core.rs:3353`，账号删除/本地擦除）的删除段内。含义：**只有账号擦除会清 WebKit 数据**。
- Tauri/wry 实际语义：
  - `tauri-2.13.0/src/webview/mod.rs:2540-2558`：注释明确「删除是异步的，函数返回时不保证数据已删除」；调用经 runtime 发送 `WebviewMessage::ClearAllBrowsingData` 到事件循环主线程（`tauri-runtime-wry-2.13.0/src/lib.rs:1839-1844, 3976-3981`）。
  - `wry-0.58.2/src/wkwebview/mod.rs:932-940`：取 webview 的 `configuration().websiteDataStore()`，调 `removeDataOfTypes:modifiedSince:completionHandler:`，类型为 `WKWebsiteDataStore.allWebsiteDataTypes()`、时间为 1970-01-01，completion handler 为空块——**没有完成回调/错误回传，Rust 侧无法等待或确认结果**。

### 2.3 各清理路径是否触碰 WebKit 数据

| 路径 | 入口 | 现状 | 是否清 WebView/WebKit 数据 |
| --- | --- | --- | --- |
| 账号擦除（本地擦除/删除账号） | `core.rs:3353 erase_local_data` → `core.rs:3473 clear_webview_data` | 清内核、壳侧 media、Keychain、WebView browsing data | 是（仅此一处，异步） |
| 登出成功 | `core.rs:1420 session_logout`（`finish_successful_logout` `core.rs:2922`） | 保留设备数据；只清 regenerable received 视图缓存（`cleanup_received_best_effort`） | 否 |
| 下次登录冷启动清理（NextLogin） | 内核 `MessagingService::open_ready` 在 `core.rs:2835-2890` 带 `LoginBoundary::NewLogin` 执行；壳随后按 `messages-expired` 清 received 拷贝 | 清内核消息行/secure media/临时/outbox 与 received | 否 |
| 用户「清理缓存」 | `core.rs:3111 cache_clear` → `cache_clear_response`（`core.rs:307`） | 清内核 view cache、received、drafts/orphan temp 与 DB 统计项 | 否 |
| 启动维护/定期缓存清理 | `core.rs:3693 startup_maintenance` / `core.rs:3715 cleanup_if_due` / `core.rs:3742 run_maintenance` | 清 view cache、received、drafts/orphans | 否 |
| 锁屏/退后台、退出清理 | `core.rs:2628`（`emit_app_locked`）、`core.rs:2700 exit_cleanup`、`core.rs:2667 cleanup_shell_media_fail_closed` | 清壳侧 media 文件 | 否 |
| 残留补偿 | `core.rs:3517 cleanup_residual_account_data` | 仅中断擦除补偿（无 keystore 时的白名单目录） | 否（不涉及 tmp） |

结论：N-2 走的是 NextLogin 路径，按设计只清内核/壳侧自己的目录；WebKit 写入 `tmp/` 的缓存完全不在任何现有清理路径内，因此跨冷启动保留；只有账号擦除会（异步）清一次。

## 3. 风险与口径判断

- **内容面**：`CachedMedia-*` 来自强杀前对语音消息的 `<audio>` 播放，可能是已解密媒体字节的 WebKit 缓存片段（单文件 8KB 级，并非整条消息的完整副本；`diskcacherepository.plist` 只是缓存索引）。在「下次登录」承诺本机消息内容已清之后，这些片段仍留在沙盒里，属于承诺与磁盘状态之间的口径缺口。
- **安全面**：位于 App 沙盒 `tmp/`（`NSTemporaryDirectory()`），不是内核 `secure/` 目录；App 的 `com.apple.developer.default-data-protection = NSFileProtectionComplete` 是否覆盖 WebKit 子进程创建的 tmp 文件未经实测，保守按弱于 secure 目录处理。不含密钥、恢复词、消息库、联系人等敏感结构。iOS 会在存储压力等不保证的时机回收 tmp，但强杀/正常清理都不会立即回收。
- **触发面**：只在本机曾用 WKWebView 播放/展示媒体、且之后未走账号擦除时出现；普通文本消息不产生这两个文件。
- **定性**：真实残留，值得清；不构成阻断（字节量小、沙盒内、非安全关键路径、未泄漏到沙盒外），可排入后续小版本或与相邻壳侧清理批次一起做。

## 4. 可选清理方案对比

### A. 复用 Tauri 公共 API `WebviewWindow::clear_all_browsing_data()`（推荐先做）

- 做法：把 `core.rs:3497 clear_webview_data()` 从「仅擦除调用」推广为可复用 best-effort 钩子，在以下时机追加调用：
  1. **NextLogin 冷启动清理成功后**（`core.rs:2835-2890` 的 `open_ready` 成功且 `boundary_gen != 0` 的 CAS 之后）——对齐「下次登录」承诺，最高优先。
  2. **登出成功后**（`core.rs:1420-1444`，与已有 `cleanup_received_best_effort` 同一清理段之后）——登出策略已把「可再生的 received 视图缓存」清掉，WebKit 缓存同属可再生展示副本，一起清口径一致；不删除内核消息数据。
  3. **用户「清理缓存」**（`cache_clear_response`，当 scopes 为全量或包含 ViewCache）——用户显式清缓存，语义自然；清后 UI 通过 asset 协议按需重新读取，无网络依赖。
- 优点：零新增原生依赖/FFI；主线程分发由 tauri-runtime-wry 的 `send_user_message` 完成，可在阻塞线程调用；现有擦除路径已在用，风险面小；测试可用现有 `messaging_events.app` 缺失分支（host 测试不崩）覆盖。
- 限制与待验证：
  - 异步 fire-and-forget，Tauri/wry 不暴露完成回调；清理后立刻播放新媒体可能与此前的异步删除交错（按「本次登录新产生的媒体留到下次清理」口径可接受）。
  - `WKWebsiteDataStore.allWebsiteDataTypes()` 是否覆盖 `tmp/CachedMedia-*` / `diskcacherepository.plist` **必须实测**（这两个文件可能是 WebKit 媒体缓存的临时目录内容，未必在 `WKWebsiteDataType` 公开集合内；若实测无效则转 B 或 D）。
  - `allWebsiteDataTypes` 会同时清 cookie / localStorage / IndexedDB / service worker 等；Keel UI 目前是打包前端，状态走 Tauri IPC/内核，未发现依赖 WebView 持久存储，但实施时需回归确认（登录态、UI 状态、asset 媒体播放不受影响）。

### B. 壳侧直接调 `WKWebsiteDataStore`（带 completion）

- 用 `objc2` + `block2`（壳已依赖）在主线程调用 `WKWebsiteDataStore.defaultDataStore.removeDataOfTypes:modifiedSince:completionHandler:`，捕获 completion 回调并记日志（不记任何媒体内容），必要时等待有限时间；比 A 可观测，但引入平台代码、主线程/异步等待与锁序复杂度（不能在内核维护租约/`cleanup_ops` 内长时间等待）。
- 定位：仅当 A 实测无效或需要可靠完成语义时采用；若 A 的 `allWebsiteDataTypes` 本就覆盖目标文件，B 的额外收益有限。

### C. 启动时直接删除 `tmp/CachedMedia-*` / `diskcacherepository.plist`

- 不推荐：文件名与生命周期是 WebKit 私有实现；WebView/WebKit 子进程存活时删除可能破坏媒体缓存或播放；只能按名字枚举，易漏或误删其它系统临时文件；冷启动时 Tauri 在 setup 早期就创建 WebView，很难保证在 WebKit 写盘前执行。

### D. 从根上不落盘：`incognito: true`（wry `nonPersistentDataStore`）或 `dataStoreIdentifier`（iOS 17+ 自有 store）

- Tauri 配置 `app.windows[].incognito` 会让 wry 在 iOS 使用 `WKWebsiteDataStore.nonPersistentDataStore`（`wry-0.58.2/src/wkwebview/mod.rs:301`），理论上不保留持久磁盘缓存；`dataStoreIdentifier` 使用独立持久 store（`wry/mod.rs:307-309`），可按 store 清理。
- 优点：若 non-persistent store 连媒体缓存也不落盘，可一次性消除同类残留。
- 风险/成本：改动共享窗口配置（`tauri.conf.json`，需按写域与评审单独立项）；需验证对 asset 协议媒体播放、CSP、WebView 行为、性能与前端任何存储假设无回归；`nonPersistentDataStore` 是否仍写 `tmp/CachedMedia-*` 同样未实测。定位为长期方向/备选，不与清理钩子同批改动。

### E. 维持现状，仅作已知残留记录

- 成本为零；但「下次登录」清理后语音明文片段仍驻留，直到系统回收或下次账号擦除，口径不干净。不建议作为长期结论。

## 5. 结论与后续建议（本项只评估，不改运行时代码）

1. **结论**：需要清，非阻断。推荐后续单独立项按 **A（`clear_all_browsing_data`）+ 实测** 落地；触发点按优先级：NextLogin 冷启动清理成功 → 登出成功 → 用户「清理缓存」；账号擦除已有保持不变；锁屏/退出不新增（`NSFileProtectionComplete` 下锁屏后不可读，且锁屏路径要快）。A 实测无效再评估 B，D 作为长期备选。
2. **实施前模拟器验证清单**（模拟器，持锁由当次派单指定）：
   - 复现 N-2 ③：播放语音 → 强杀 → 冷启动 NextLogin 清理 → 确认 `tmp/CachedMedia-*`、`diskcacherepository.plist` 的生成与保留；
   - 在 NextLogin/logout/cache_clear 触发 `clear_all_browsing_data()` 后检查这两个文件是否被删除；若未删，先试 B（带 completion 的具体类型/全部类型），仍不行再评估 D；
   - 回归语音/图片播放、asset 协议、登录态、UI 状态、前端存储假设；日志只记结果/计数，不记媒体内容；
   - 验证强杀后首次冷启动（清理发生在登录后）与正常退出两种路径。
3. **改动预估**：A 路线壳侧小改 `client/ios/src-tauri/src/core.rs`（提取调用点 + NewLogin/logout/cache_clear 三处 best-effort 钩子 + host 单测覆盖无 app handle 分支），约半天实现 + 半天模拟器验证；B 路线另加半天左右平台代码。
4. **未决/风险**：
   - `allWebsiteDataTypes` 是否覆盖 `tmp/` 下 WebKit 媒体缓存未实测（本评估最大的不确定项）；
   - 两个残留文件的内部模块归因（WebKit MediaCache 与 NetworkCache 之间）未在源码级确认；
   - Tauri/wry 不提供完成回调，清理为 best-effort 异步；实现时需明确日志与重试口径（例如下次冷启动/logout 再次触发）。
