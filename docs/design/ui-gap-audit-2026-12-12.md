# UI 差距审计（2026-12-12）

- 范围：`packages/ui/src` 现有实现，对照 `docs/design/ui.md`（§1 导航、§2 关键任务、§6 设置 IA、§7 首启、§13 交付状态）与 `docs/design/prototype.md`。
- 方法：只读审计；包含工作区在途的 ReportSheet、account/report 契约与 server 改动，但不把在途代码计为已完成。
- 结论：导航壳与设置信息架构是主缺口；已实现的功能在 §13 中大量标为「未开始」，需要修正。

## 1. 现有屏幕与路由清单

`KeelApp.tsx:103` 用一个 `screen` 状态机：`home / settings / chat / requests / new`，没有底部 tab 栏。

| 层 | 实现 | 入口/出口 |
|---|---|---|
| 启动 | `Boot` loading → `LockScreen`（hard / soft / failed，`LockScreen.tsx:23`）→ `Onboarding`（step 1–4，`Onboarding.tsx:18`）→ home | 锁定事件、`vaultStatus` |
| home | `ChatsScreen` | 页头 Three ghost buttons：New（`ChatsScreen.tsx:296`）、Lock now（`:303`）、Settings（`:307`） |
| settings | `SettingsScreen` 自管 `page`：root / security / permissions / password / duress / blocked / storage（`settingsBack.ts:8`） | 子页返回 security/root，再回 home |
| requests | `RequestsScreen` | accept 进入 chat；reject+block 确认 |
| new | `NewChatScreen` | 手动输入 + Paste；进入 chat |
| chat | `ChatScreen` | 文字、图片、语音、会员门槛、失败 Retry、公告条 |

- Settings root 现有：我的地址块（Copy）、Security & Privacy、Storage、Log out；**没有账号卡，也没有六个分组**。
- `StoragePage`（S7 缓存）是设计文档未列出的新增页。
- 返回：`backRouter.ts` + 各屏 `subscribeBackButton`；没有 per-tab 栈；Android 返回在聊天/设置/请求内被消费，根页退出应用。
- 没有桌面左侧栏；桌面与移动共用同一套 UI。

## 2. 逐项差距

| 设计条目 | 现状 | 缺口 |
|---|---|---|
| §1.1 3-tab（Chats / New / Settings） | 缺失 | 无底部 tab、无每 tab 独立栈、无再点回根、tab 未读合计不存在；现为首页按钮跳转 |
| §1.2 桌面左侧栏 | 缺失 | 无桌面导航 |
| §1.3 / §1.4 返回规则 | 部分 | tab 级语义缺失；iOS 边缘手势未验；深链接未实现；页面层级 ≤2，符合 |
| §2.1 添加联系人 | 部分 | 手动 + Paste 已有（`NewChatScreen.tsx:59-73`）；扫码缺失；空态文案写 “Start with an address or a QR code.”（`i18n.ts:554`），存在承诺落差 |
| §2.2 消息请求 | 接近完成 | accept、reject-and-block 确认、过滤折叠、preview 均有；Report 未接线（`RequestsScreen.tsx:21-23` 自注等契约，契约已在工作区） |
| §2.3 会话内举报 ≤3 点击 | 进行中（UI-A） | `ReportSheet.tsx` 已存在但无任何引用；ChatScreen 无长按消息菜单，无 Reply / Copy / Report；只有底部附件菜单 |
| §2.4 拉黑 | 部分 | 请求阶段拒绝即拉黑、`BlockedAccounts` 解除已有；会话顶部菜单（CH-08）与 Block（CH-06）缺失 |
| §2.5 删除账号 | 进行中（UI-B） | `account_delete` / `account_delete_status` 契约已在；packages/ui 无删除页面与进度页 |
| §2.6 会员 | 缺失 | 无会员页、升级/恢复/管理；契约只有 `MEMBERSHIP_REQUIRED` 错误码，无 membership 状态与购买命令 |
| §2.7 语言 | 已实现 | i18n en/zh，跟随 OS，无应用内切换 |
| §2.8 条款 / 隐私 / 社区准则 | 部分 | 首启文档查看器已实现（正文占位）；Settings → About 三页缺失 |
| §2.9 杂项 | 部分 | Log out、Change password、地址 Copy 已实现；昵称编辑、头像、二维码、导出、推送开关缺失；Lock now 当前在 Chats，设计放在账号卡 |
| §2.10 媒体（图片/语音） | 已实现 | 含 10 MB、会员门槛、失败 Retry、全屏查看 |
| §2.11 CH-00 会话列表 | 已实现 | ready / empty / loading / checking / error + session / signedOut；请求入口、未读、Pending；不显示消息内容。offline 仅以 NETWORK 错误呈现，无独立 offline 态 |
| §2.12 头像 / 昵称 | 部分 | 列表用地址首字母色块（`ChatsScreen.tsx:438`）；无 profile 数据，`account_get` / `profile_get` 仍是 D12 提案 |
| §4.4 / §4.5 出站状态与滚动 | 已实现 | sending / sent / delivered / failed / expired；滚动与新消息提示 |
| §6 设置 IA | 大部分缺失 | 无账号卡、无 General（Appearance / Disappearing）、无 Notifications 组、无 Membership、无 Help & Report、无 About；Security 页缺 App lock 档位（settings 契约已有 `lockTimeoutSecs`，UI 未用） |
| §6.4 系统权限页 | 已实现 | 通知 / Face ID / 无线数据；只读状态 + Open Settings / 请求一次 + 回前台重检 |
| §7 首启四步 | 已实现 | 条款 + 创建/导入、助记词展示/复制/3 位校验、密码、Done 昵称 + 地址；不可跳过 |
| §7.3 演示模式 | 缺失 | 仅 dev 适配器；无 Demo 标识、无重启/重置页 |
| §10 / §11 无障碍与截图 | 部分 | i18n 字符串齐全；无障碍审计、130% 膨胀、RTL 未做；浅色明确 backlog（`styles.css:14` 仅 dark）；演示包与商店截图缺失 |

### 文档漂移

- `StoragePage` 不在 `ui.md` §6 与 prototype 页面清单中。
- Lock now 在 Chats 页头，设计在 Settings 账号卡。
- 设计文档地址示例仍写 `KL1…`，实际格式为 `kl1…`（界面大写）。
- 空态文案承诺扫码，实现没有扫码。

## 3. `ui.md` §13 与 `prototype.md` §9 修正建议

### 应为「已实现」

- CH-00 会话列表（已接 core）。
- 图片消息、语音消息。
- 系统权限页。
- 消息请求（除 Report）。
- 媒体入口与会员门槛。
- 拉黑 / 解除（除会话菜单入口）。
- Change password。
- 首启四步、Done（昵称/地址）、助记词抄写与校验。
- 英文 / 简中文案（文案完成，膨胀审计未做）。

### 应为「部分」

- 添加联系人 + 首条消息（缺扫码）。
- 设置六组 + 账号卡（仅有 Security / Storage / Log out / 地址块）。
- 通知系统权限（权限页有，通知组开关无）。
- 条款 / 隐私页面（首启有，About 无）。
- 头像显示（仅列表字母块，无资料页）。

### 应为「进行中」

- 会话内举报（UI-A）。
- 删除账号（UI-B）。

### 保持「未开始」

- 3-tab / 桌面左侧栏、恢复购买 / 管理订阅、资料页、无障碍交互审计、演示模式、商店截图、RTL / 浅色。

### `prototype.md` §9 过时项

- CH-00「未接 core」过期。
- 媒体「core / 服务端未实现」过期。
- 系统权限「原型 / 未开始」过期。
- 页面清单缺 Storage 与 S6.5 未知消息系统行。

### 建议新增行

- 锁定页（已实现）、Storage（已实现）、签名登录入口（已实现于 CH-00 的 session / signedOut 态）。

## 4. 排期建议

共享文件 `types.ts` / `i18n.ts` / `styles.css` 是并行冲突热点，按批次单写者。

| 批次 | 内容 | 写入范围 | 估时 | 依赖 / 风险 |
|---|---|---|---|---|
| 0 收口在途 | UI-A ReportSheet 接线、UI-B 删除流程 | ChatScreen、RequestsScreen、SettingsScreen、新 DeleteAccount.tsx | 已在途 | 未合入前不开共享文件批次 |
| 1 导航壳 | 3-tab、per-tab 栈、返回规则、tab 未读 | KeelApp.tsx、ChatsScreen.tsx、新 AppTabs.tsx、backRouter.ts、styles.css | 1.5–2d | Android 根返回语义与现有 handler 回归 |
| 2 设置 IA | 账号卡 + 六组骨架；拆分 SettingsScreen；AccountPage；并入 UI-B 删除入口 | SettingsScreen.tsx、新 AccountPage.tsx、i18n、styles、types | 2–2.5d | 昵称/头像需要 account_get/profile_get；可先地址 + 空资料 |
| 3 内容页 | About / Terms / Privacy / Community / Help & Report | 新 AboutPage/HelpPage；复用首启文档正文 | 0.5–1d | 法务文本待定 |
| 4 通知组 | Push / Preview / Sound 开关；未请求/被拒态 | SettingsScreen、types、i18n；iOS 壳 push 命令 | 0.5–1d + 0.5d 壳 | push 契约已有；iOS 壳未接 |
| 5 会员 | Membership 页、Upgrade/Manage/Restore 状态 | 新 MembershipPage + 壳 billing 适配 | 1.5–2.5d + 契约/商店 1–2d | 无 membership 契约；商店配置未定，建议独立立项 |
| 6 资料 / 二维码 / 扫码 | 账号页资料、QR 展示、扫码入口 | AccountPage、NewChatScreen、壳相机 | 1.5–2d | D12 契约未落地；相机权限流程 |
| 7 演示 + 截图 | Demo 标识/重置页、商店截图集 | 新 DemoPage、壳构建开关 | 1–1.5d | 依赖全部页面完成 |
| 8 无障碍 / 文案 | 键盘、读屏、200%、130% 膨胀、RTL | 全 UI | 1–2d | 浅色主题另列 backlog |

合计 UI 约 9–13 天（不含会员契约与商店配置）。

## 5. 风险要点

1. 3-tab 会改变根返回与 Lock now 位置；Lock now 最终落点（账号卡 vs Chats）需产品确认。
2. `SettingsScreen` 已 1026 行，加六组前必须拆分，否则冲突与上下文风险高。
3. 共享文件必须单写者；UI-A/UI-B 在途期间不要开 `i18n.ts` / `styles.css` / `types.ts` 的新批次。
4. §13 修正时不要把「部分」写成「完成」：扫码、Report、会话菜单、通知组、About 仍未落地。
5. 地址格式已改 `kl1`，设计文档示例需同步，避免新页面照抄旧格式。
6. 会员与资料页依赖未落地契约；排期上单列，避免阻塞导航与设置 IA。
