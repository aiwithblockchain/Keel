# 图片多选发送设计（问题 14）

状态：定稿候选 v2（2026-12-13，grace；评审对象 bob；按主 PM 裁定 B1/B2/B3、S1–S3 与 §2.5 终稿重写）
范围：iOS 壳选器与桥（本会话实现）；Android 壳选器（Lily 实现）；共享 UI 逐张入队与消息呈现（Lily 实现，本文件给出约束与验收口径）。
关联：问题 11（网络权限，同轮包、排其后）、Q1 发送队列、媒体契约（单附件形态）。

## 0. 背景与既有事实

- 内核与协议**已支持**一条消息多附件（`atts` 数组、每附件独立密钥、`mediaIds` 关联），但本需求**不启用**多附件形态：按用户口径「多选后每张一条消息」，不动契约、不改内层 payload。
- 每张图片独立走 `media_upload` 与独立内容密钥；消息侧各自 `message_send`，互不共享密钥、媒体对象或消息 id。
- 现有单张链路：`media_pick_image`（PHPicker / 相机）→ 草稿目录 → 发送取槽时 `media_image_to_jpeg` 转换（`sendQueue.ts` 在取得发送槽后调用 `imageToJpeg`）→ 加密上传 → 消息发送。
- iOS 现有 PHPicker 实现只允许单选（`setSelectionLimit: 1`），且 delegate 用**一次性通道只取 `results[0]`**（`media/phpicker.rs:61-91`），多选必须重构。
- Android 现有选器三路（`KeelMedia.kt:135-161`，minSdk=30）：API≥33 `MediaStore.ACTION_PICK_IMAGES` → `ACTION_PICK(EXTERNAL_CONTENT_URI)` → `ACTION_GET_CONTENT+CATEGORY_OPENABLE`；三路均**未带多选参数**，结果只读 `data.data` 单张。

## 1. 目标与非目标

目标：

- 用户一次从相册选择最多 **9 张**图片，按选择顺序逐张发送；每张有独立气泡、进度、失败与重试。
- 选中的顺序即入队顺序、即消息顺序；任何一张失败不影响其它张。
- 单张明文上限 **10 MiB**；超限只让该张失败。
- 部分读取失败、全部失败与用户取消三种结果分别可见，不静默吞掉 `failed` 计数。

非目标：

- 不改消息契约、不启用一条消息多附件（`atts` 多元素）形态。
- 不做批量压缩/批量裁剪；转换仍走现有 JPEG 转换流程。
- 不做相册权限弹窗改造（PHPicker 为系统出进程选择器，不需要相册授权）。

## 2. iOS 壳：多选选器与桥

### 2.1 选器（S1）

- 复用现有 `media/phpicker.rs` 的 Objective-C runtime 桥（`PHPickerViewController`）；改动点：
  - `setSelectionLimit:` 由 `1` 改为 **9**。
  - `PHPickerConfiguration` 设置 `selection = ordered`（iOS 15+，`PHPickerConfigurationSelectionOrdered`），保证返回结果按用户选择顺序；实现时按头文件常量取值，并在注释中写明「顺序由系统保证」。
  - `PHPickerFilter` 仍为 `imagesFilter`。
- **delegate 完成条件重构（S1）**：现实现是一次性 `mpsc` 通道、只取 `results[0]`；多选改为：
  - 以 `results.count()` 为目标计数，按索引汇入 `Vec<Option<…>>`；**所有回调完成或整窗超时后才 finish**，不得在首个回调返回。
  - `NSItemProvider` 的文件回调可能乱序完成；必须按**索引**落位后统一输出，不得按回调完成顺序返回。
  - **读文件移出主线程**：provider URL 只在回调期间有效，回调内只取 URL/租约，字节读取与落盘放到工作线程（逐张串行）。
- 相机路径保持单选（`media_pick_image { source: "camera" }` 不变）；多选只对 `source: "library"` 生效。
- PHPicker 不需要相册权限，不出现系统授权弹窗；与问题 11 的网络权限链路无关。
- 锁屏期间不得打开选器（沿用现有 `guard_unlocked`/遮罩行为）；`pickInFlight` 沿用现有单飞。

### 2.2 命令：`media_pick_images`

- 保留 `media_pick_image`（相机/单张）完全不变；新增 `media_pick_images` 用于图库多选。
- 入参：`{ source: "library" }`（`camera` 拒绝，返回 `INVALID_INPUT`）。
- 返回（camelCase）：
  ```ts
  interface MediaPickImagesResponse {
    picks: MediaPickedImage[]; // 顺序 = 用户选择顺序；每项只含成功项
    failed: number;            // 读取/落盘失败的张数（不阻塞其它张）
  }
  interface MediaPickedImage {
    path: string;        // 受保护草稿文件绝对路径
    previewPath: string; // 预览副本（与单选同口径）
    mime: string;
    width: number;
    height: number;
  }
  ```
- 实现要点：
  - 每个 provider 的 URL 只在回调期间有效，必须当场读取字节（与现实现一致）；读取/落盘失败的单张只计入 `failed`，并删除半成品文件。
  - 用户取消 → `picks: []`、`failed: 0`；**全部失败** → `picks: []`、`failed = 选择张数`，与取消可区分。
  - 逐张串行落盘（进入草稿目录并加文件保护），避免 9 张大图同时占内存；单张读取超时 30 s，**整张 sheet 超时 180 s**。
  - 数量上限由 `selectionLimit=9` 保证；若系统仍返回超限项，只取前 9 个，**未入选项不计 `failed`**。
- 兼容：`media_pick_image` 保留给相机与既有单张路径。

### 2.3 DTO、类型与交接点

- 新 DTO 只进两端壳与共享 UI 的适配层；**不改** `packages/contracts`/`keel-contracts` 的媒体契约（多选是 UI/壳能力，不是消息协议）。
- TS 类型放在 **`packages/ui`**（共享），作为 `MediaAdapter` 的**可选方法** `pickImages?(source)`；两端 `media.ts` 各加包装；测试 stub 不改（可选方法）。
- `client/ios/src/media.ts` 增加 `pickImages(source)` 包装与类型导出；Android 侧由 Lily 对齐。

### 2.4 部分失败与提示（S2）

- 壳只返回 `picks` 与 `failed`；**不得静默吞掉 `failed`**。
- 共享 UI 按三种结果分别提示（i18n）：
  - `failed > 0 && picks.length > 0`：`media.pick.partial`「所选 N 张中 M 张读取失败，其余已加入发送」；
  - `picks.length === 0 && failed > 0`：`media.pick.allFailed`「所选图片读取失败，请重试」；
  - `picks.length === 0 && failed === 0`：用户取消，不提示。
- 对应验收用例见 §5。

### 2.5 Android 壳选器（minSdk=30 能力矩阵）

实现归属：Android 壳由 Lily 实施；命令名、入参、返回 DTO 与 §2.2 完全一致；共享 UI 只走 `MediaAdapter.pickImages`，不感知平台差异。**复用现有 picker**（`KeelMedia.kt:135-161`），不重造选器。

按构建配置 `minSdk=30`（`build.gradle.kts:23`）的真实能力分支（`ACTION_OPEN_DOCUMENT` 仅用于 API 30–32）：

| API | Intent | 多选参数 | 上限 |
|---|---|---|---|
| ≥33 | `MediaStore.ACTION_PICK_IMAGES`（原生多选） | **不加** `EXTRA_ALLOW_MULTIPLE`；`EXTRA_PICK_IMAGES_MAX = 9` | 取不到该 extra 时壳侧截前 9 |
| 30–32 | `ACTION_OPEN_DOCUMENT` → 兜底 `ACTION_GET_CONTENT` | 两者均加 `EXTRA_ALLOW_MULTIPLE=true`；`CATEGORY_OPENABLE` | 壳侧按顺序截前 9 |
| 30–32 两者都不可用 | — | — | **明确失败提示，不做单张静默降级** |

- 三路统一：`type = "image/*"`，带读权限；`ACTION_OPEN_DOCUMENT` 复制进缓存、**不取 persistable URI 权限**。
- 结果读取：`data.clipData` 存在则按**索引顺序**逐项读；否则回退 `data.data` 单张。
- 取消：`picks: []`、`failed: 0`；单张失败计 `failed` 并删除半成品；按序截前 9，未入选**不计** `failed`。
- 相机/单张继续走 `media_pick_image`；新增 `media_pick_images` 与 iOS 同名同型。
- 锁态守卫与 `pickInFlight` 沿用现有。

## 3. 共享 UI：入口、逐张入队与消息呈现（Lily 实现）

### 3.1 入口与多选流程（B2 / I2）

- 入口位置：现有 `ChatScreen` 的 `attach → session.pick → takeImageDraft → enqueueImage` 链路（`ChatScreen.tsx:491-494` / `1654-1690`）；**attach 直接打开多选**。
- **picks = 1（I2=②）**：不重开选器、不改调 `pickImage`；把 `media_pick_images` 的结果项**直接迁移进现有单图预览**（同形），经 Send 确认后入队。
- **picks ≥ 2**：绕过单图预览，直接**同步按选择顺序逐张入队**；不加逐条取消入口。
- **picks = 0**：零条目。
- **适配器无 `pickImages`**（stub/旧壳，I3）：回退现有单张链路（`pickImage` + 单图预览），按单张行为处理。
- **失败提示分支（I2）**：
  - `picks = 1 && failed > 0`：先提示（部分失败），再预览该张；
  - `picks ≥ 2`：先入队，再提示；
  - `picks = 0 && failed > 0`：提示「全部读取失败」，零条目；
  - 用户取消：不提示、零条目。
- picking 期间**禁用附件入口**；锁态沿用 `ensure_unlocked`；循环中单张入队失败**只丢该张**（计入本地提示），其它张继续；选器整窗 180 s 超时由壳侧负责（§2.2）。
- 每张图片生成**独立**消息与独立 `clientId`；发送队列中的顺序即入队顺序。
- 一次最多 9 张；超出由选器限制或壳侧截断，不入队。
- 转换时机：**取得发送槽后**再调用 `imageToJpeg`（沿用 `sendQueue.ts` 现有路径），选择与入队阶段不做转换，避免一次占满内存。

### 3.2 配文（caption）一致性（B1）

- 多选时，composer 中的文本作为**第一张**图片的 caption；其余张不带文字。**picks=1 的预览发送路径同样带 caption**（与多选路径一致）。
- 队列改造点：`enqueueImage` 增加可选 `text` 入参并透传 `runMediaSend`（`sendQueue.ts:221-255`、`:651-663`；`MediaSendOptions` 本有 `text`，`media.ts:101-108`）。**顺带修掉当前单图发图丢文本的缺陷**。
- **composer 清空保护（两条路径相同）**：全部入队完成后立即清空 composer；但**仅第一张 enqueue 非 failed 才清空**。第一张立即 failed 时保留文本并提示；其余张失败不恢复文本。
- 出站气泡：`OutboxBubble` 图片分支与 `.foot` 之间插入 `div.body.msg-caption`，渲染第一张的 caption；与持久行渲染一致（`ChatScreen.tsx:1452-1456` / `1562-1564`、`styles.css:1923`），**不得出现让位跳变**。

### 3.3 上限提示（B3）

- 选器入口处**常驻提示**：「最多发送前 9 张」；不写「截断/保留前 9」，避免 iOS 正好选满 9 张时误报。
- Android 壳按序截前 9、未入选不计 `failed`；DTO 不加字段；UI 事后无法判断是否发生截断，因此只做入口前置提示。

### 3.4 独立进度、失败与重试

- 每张一个气泡，各自显示排队/转换/上传/失败状态；进度互不影响。
- 失败态沿用现有 outbox：`failed` 气泡带 Retry；重试只重发该张，不影响其它张。
- 单张转换后明文超过 **10 MiB**：只让该张进入 `failed`（现有超限错误），其它张照常发送（bob 硬约束②）。
- 媒体并发槽沿用现有默认（2）；9 张排队的发送顺序按槽位先后释放，但入队顺序固定。

### 3.5 i18n（S2）

| 键 | en | zh-Hans |
|---|---|---|
| `media.pick.partial` | {failed} of {total} images couldn't be read; the rest were added to the send queue | 所选 {total} 张中 {failed} 张读取失败，其余已加入发送 |
| `media.pick.allFailed` | None of the selected images could be read. Try again. | 所选图片读取失败，请重试 |
| `media.pick.max` | Up to 9 images per send | 最多发送前 9 张 |

（取消不提示；`failed` 计数不得静默丢弃。）

## 4. 顺序与一致性

- **顺序闸是「每会话图片串行」**（`sendQueue.ts:569-585` 的 `imageActive`），不是 `local_seq`；多选逐张入队后依次占用该闸。
- **选择顺序 = 入队顺序 = 气泡初始顺序**；网络完成顺序可能不同，但气泡不重排。
- 每张消息独立 id + 独立 clientId；重试复用该张的 clientId，不产生重复。
- 同一会话内图片串行发送；文本消息不受该闸影响（沿用现有规则）。

## 5. 验收要点

iOS 壳（本会话）：

1. 相册多选 2–9 张：返回路径数量与选择一致，顺序与手指选择顺序一致（含先选第 3 张后选第 1 张的场景）。
2. 取消选择：`picks: []`、`failed: 0`，无草稿残留。
3. 选中后某张在回调里读取失败（可注入）：其余张正常返回，`failed` 计数正确，半成品已删除。
4. 全部失败：`picks: []`、`failed` = 选择张数，与取消可区分。
5. 9 张上限：无法选择第 10 张（或返回截断为 9）。
6. 相机路径不受影响（单选可用）。
7. 锁屏状态下不允许打开选器。
8. 大图（单张接近 10 MiB）：读取/落盘正常，不在选器阶段做转换。
9. delegate 完成：所有回调完成或 180 s 超时才 finish；乱序回调按索引还原顺序。

Android 壳（Lily，分两组）：

10. **API 33+**：`ACTION_PICK_IMAGES` 多选 2–9 张，`EXTRA_PICK_IMAGES_MAX=9` 生效；顺序与选择一致；取消 `picks: []`/`failed: 0`。
11. **API 30–32**：`ACTION_OPEN_DOCUMENT` 与 `ACTION_GET_CONTENT` 两条回退链均能多选；`EXTRA_ALLOW_MULTIPLE` 生效；系统超过 9 张时按序取前 9、不计 `failed`；两者都不可用时明确提示，不静默降级单张。
12. `clipData` 优先、`data.data` 回退；单张失败计 `failed` 且删除半成品。

共享 UI（Lily，联合验收）：

13. 先选 A 后选 B：A、B 两个气泡按 A→B 入队，各自进度独立；per-conversation 图片串行。
14. 其中一张转换后超 10 MiB：该张失败可重试，其它张送达。
15. 9 张连续发送：媒体槽并发 2，队列顺序稳定；无消息重复或丢失。
16. 部分失败：显示「N 张读取失败」；全部失败与取消分别提示；`failed` 不被静默吞掉。
17. 入口常驻提示「最多发送前 9 张」；picking 期间附件入口禁用；取消零条目。
18. 配文：composer 文本只挂第一张；全部入队后立即清空；第一张立即失败时保留文本并提示；OutboxBubble 图片 caption 与持久行一致、无让位跳变。
19. 取消重选无草稿残留；锁屏时拒绝打开选器。
20. `picks=1`：直接进入现有单图预览（同形），带 caption，Send 后入队；不重开选器。
21. 适配器无 `pickImages`：回退现有单张链路，行为与旧版一致。
22. 失败提示顺序：`picks=1 && failed>0` 先提示再预览；`picks≥2` 先入队再提示；`picks=0 && failed>0` 提示全部失败且零条目；取消不提示。

## 6. 实现与时间

- 设计：本文件交付（2026-12-13）。
- iOS 壳实现预计 **0.5–1 天**：PHPicker ordered 多选与 delegate 重构（约 3–4 工时）、`media_pick_images` 命令与 DTO/类型（约 1–2 工时）、定向测试与模拟器冒烟（约 1 工时）。
- Android 壳由 Lily 实现；共享 UI 由 Lily 实现，与问题 11 同轮包、排问题 11 之后；本文 §3 为约束口径。

## 7. 风险与备注

- `PHPickerConfiguration.selection = ordered` 为 iOS 15+ API；部署目标 15.0，满足。实现时需按头文件常量取值并在注释标注。
- `NSItemProvider` 回调乱序是已知行为，必须用索引汇合；不要依赖回调顺序。
- 9 张 × 单张 10 MiB 的极端内存压力：逐张串行读取与落盘即可控；转换发生在发送取槽后，进一步摊平峰值。
- `ACTION_PICK_IMAGES` 的 `EXTRA_PICK_IMAGES_MAX` 在个别 OEM 上可能不生效，壳侧必须再截前 9。
- 单图 caption 修复会触碰 `sendQueue`/`OutboxBubble`，需与 Q1-3 的文件范围协调（均由 Lily 实施）。
