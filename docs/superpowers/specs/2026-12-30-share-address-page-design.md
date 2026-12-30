# 分享地址独立页设计（2026-12-30）

## 目的
首页（Chats）页头左侧分享按钮当前会切到 Settings 并打开账户页，二维码还需再点一次「显示二维码」。改为打开一个独立全屏页，直接展示本人账号地址与二维码，方便对方扫码/复制。

## 范围
- 新增 Chats 栈内全屏子页「分享你的地址」（`shareAddress`）：页头返回 + 标题 `Share your address` /「分享你的地址」，页内展示本人 220×220 二维码、「我的 Keel 地址」标题、可选中完整地址、全宽复制按钮与 `role="status"` 反馈（复用 New chat 分享卡）。
- 首页分享按钮改为打开该页，不再跳转 Settings 账户页；返回/系统返回/边缘滑动返回回到 Chats 根页。
- 抽出共享组件 `ShareAddressCard`，New chat 页与分享页共用。
- 删除仅为「分享跳账户页」存在的 `accountEntry` / `returnFromShare` / `onAccountShareBack` 死代码；Settings 账户页本身不变。
- 共享 UI 单实现，iOS / Android 自动生效（原生导航栏按 `.chats-head` + `data-native-action="back"` + `h1` 派生）。

## 非目标
- 不改系统分享面板、不新增复制之外的分享动作、不改账户页。
- 不改服务端/内核/契约。

## 方案取舍
- 方案 A（采用）：新增独立全屏页 + 复用分享卡组件。
- 方案 B（不采用）：复用账户页自动弹二维码——不是独立页面，且带入删除账号等无关内容。
- 方案 C（不采用）：弹层——用户明确要「页面」。

## 关键决策
- 页面标题复用现有 `t.chats.shareAddress`；卡片文案复用 `t.newChat.addressLabel`、`t.settings.address.copy/copied/copyFailed`，不新增 i18n 键。
- 复用现有 `.new-chat-share-*` / `.new-chat-copy` 样式类，避免视觉回归和样式文档大改；新增 `.share-address` 仅做页面容器布局。
- `openShareAddressPage(state)` 与 `openNewChatPage` 同规则：激活 Chats、清空旧栈后压入，已在栈顶则 no-op。
- 边缘滑动返回覆盖 `shareAddress`（与 chat / new 一致）。
- 设计文档 `docs/design/ui.md`、`ui-style-guide.md` 的地址展示面口径同步另行处理（当前有其他会话未提交改动，避免并发覆盖）。
