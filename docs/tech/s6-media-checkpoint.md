# S6 媒体第二拍 · Checkpoint 材料

> 2026-12-11 主 PM 准备，供用户拍板后开工。依据：[媒体契约增量（已冻结）](../contract/media-v3-draft.md)、[产品需求 4.3](../product/requirements.md)、[技术要求 2.3.5](../tech/requirements.md)、[消息 MVP 计划](messaging-mvp-plan.md) S6 行。

## 0. 现状

- **契约已冻结**：`media_upload` / `media_download` / `media_ack` / `media_cancel` 四命令、`media-upload-progress` / `media-download-progress` 两事件已进 `CONTRACT_VERSION = 4`，DTO 在 `crates/keel-contracts` 与 `packages/contracts`。
- **实现为零**：core 未实现媒体命令；`server/` 没有 R2 绑定与媒体路由；共享 UI 无媒体界面；相机/相册/麦克风权限未接入（按 P0 口径随功能请求）。
- **会员仅有契约语义**：`kind=media` 非会员一律 403 `membership_required`；会员购买/权益本身未实现，S6 前必须定临时口径（见 1.1）。

## 1. 拍板结果（2026-12-11）

1. **会员临时口径**：debug/预发**开发开关**（编译期 feature 把测试账号视为会员，release 不编入并由静态检查断言）。正式会员另立计划。
2. **范围**：S6 = 图片 + 语音，一对一、已接受会话内；首条请求仍仅文字；视频/文件不做。
3. **语音时长上限**：60 s，到时长自动发送并截断。
4. **图片处理**：统一转 JPEG（质量 80，透明通道填白）；长边 ≤1600 px、预览长边 320 px（实现阶段可按实测微调）。
5. **下载策略**：图片进入会话自动下载预览/原图，语音点播；移动数据提示随权限中心。
6. **R2 部署**：bucket 名称/区域/生命周期由 Cloudflare PM 出方案，创建前向用户确认；`media_ack` 即删 + 消息 TTL 7 天清理；tombstone 保留按契约（expired 最长 14 天）。

## 2. 工作拆分（预计 4–5 人天）

| 块 | 负责人 | 内容 |
|---|---|---|
| 服务端 | Cloudflare PM | R2 绑定；上传/下载/ack/cancel 路由；密文上限与限流；`media_tombstones`；cron 清理；固定向量与 R2 集成测试（miniflare 本地 R2） |
| 内核 | 总架构师（david 评审） | media 四命令、内容密钥与加密（套件 1 扩展）、分片上传/下载与进度事件、受保护临时文件、取消、幂等重试（同 uploadId 同密文）、先传后发与消息关联 |
| 共享 UI | Android PM（bob 评审） | 图片选择/拍照、语音按住录音与取消、上传/下载进度、失败重试、图片预览与全屏、媒体气泡、按需权限请求；先 Android 验收再同步 iOS |
| 平台壳 | 两端 PM | iOS PHPicker/相机/麦克风/AVFoundation/受保护临时文件/后台上传策略；Android 权限、MediaStore、录音；锁屏与退出清理 |

内核第二步必须一并处理（2026-12-11 david 复查）：

- `message_list`（`messages.rs` 的 `kind = KIND_TEXT` 过滤）与 `conversation_list`（`conversations.rs` 同）改为 `TEXT | MEDIA`。
- 会话行最新一条是媒体时的口径：`preview` 为空或固定文案（不渲染内容）；`lastMessageStatus` 照旧取该消息状态。
- 补内核测试：media send 在第二步落地前 fail-closed 返回 `INVALID_INPUT`（当前实现），落地后删除该断言并换成正常媒体发送用例。

## 3. 验收矩阵（S6 出口）

- 双端互发：相册图片、拍照图片、语音（按住/上滑取消/到时长上限）。
- 边界：10 MB 明文上限（恰好与超出）、不支持的格式、首条请求禁止媒体、非会员按拍板口径表现。
- 网络：上传中断重试幂等（同 `(owner, uploadId)`、同密文）、取消后孤儿清理、下载失败重试。
- 生命周期：接收方 `media_ack` 后 R2 对象删除；7 天过期后不可下载；离线重开可重拉已缓存。
- 安全：锁定/登出后清临时文件；日志与截图无明文、密钥、内容；WebView 不直连服务端（handle 经 core）。
- 设备：Android 真机 + iOS 模拟器为主，证据按 run id 归档，报告按设备分列。

## 4. 风险

- **R2 用量**：10 MB/条 × 7 天窗口；免费额度 10 GB，群发场景需估算，超出需成本确认。
- **后台传输**：iOS 后台上传时长受限、Android 需前台服务；失败重试与进度在锁屏后的表现要专门验。
- **大文件不经 IPC**：handle 方案的落盘位置、清理时机、崩溃残留；解密后临时文件必须受保护并及时删除。
- **会员开关泄漏**：开发开关必须是编译期 feature，并由静态检查断言 release 不含该路径。
- **权限按需**：P0 口径不变——进入页面不预取权限，选图/录音时才弹。

## 5. 排期与出口

- 服务端 1.5–2 天、内核 1.5 天、共享 UI 1 天、双端壳 0.5–1 天、验收 0.5–1 天；共享 UI 先 Android 验收再交 iOS。
- 用户已对第 1 节拍板（2026-12-11）；R2 方案给出并经用户确认后即可开工。S6 收口后本计划归档，会员/IAP、推送联调、多设备另立计划。
