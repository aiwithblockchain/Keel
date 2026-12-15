# Keel 原型（PROTOTYPE — 非生产）

自包含、可直接打开的操作原型。只验证页面流转、点击次数与状态分支，不是高保真视觉稿。

头像使用 `assets/avatars/` 下的完整预置池（96 Emoji + 48 风景，来源同 `packages/ui/assets/avatars/`，约 1.9 MB）；选择器为可滚动网格，其余功能不依赖外部资源。

## 运行

1. 直接用浏览器打开 [`index.html`](index.html)。
2. 不需要安装、构建、启动服务或联网。
3. 不读取真实剪贴板、不生成密钥、不发送请求；所有地址、消息、助记词均为假数据。

## 控制

- 桌面端：左侧栏是原型控制器。
- 移动端：点击顶部 **PROTO** 打开控制器。
- 可切换首启、Chats 的空/加载/错误、消息请求、举报、删除账号、会员、平台（iOS/Android/Web）、硬锁、软锁、离线。
- **Reset demo** 恢复初始数据并回到首启。
- **Restart onboarding** 只重置流程并回到第 1 步（条款）。

## 已覆盖

- 首启 5 步（条款、创建/导入、助记词、密码、完成）；完成页输入昵称并显示地址，二维码在 Settings → Account。
- 添加联系人并发出第一条消息（粘贴/扫码/手动输入，请求待接受）。
- 陌生请求接受/拒绝/举报；本地过滤折叠。
- 会话内举报（长按或右键消息，≤3 次点击 + 长按）、拉黑/解除。
- 设置 → 删除账号（密码、确认、服务端 task id、本地擦除进度、离线阻止）。
- 设置 → 生物识别/图案：进入 App 后再开启，不阻塞首启。
- 会员 → 恢复购买/管理订阅；非会员附件限制。
- 审核演示模式（DEMO 标识、重启/重置由左侧 PROTO 控制）。
- 状态：空、加载、错误、离线、硬锁、软锁；4 个 UI 事件的模拟按钮。

## 颜色

只使用 `docs/design/brand.md` 的 4 个主色（Navy / Ice / Signal Teal / Deep Teal）；Brass 只用于会员状态。没有其他十六进制颜色。

## 约束

- 不接 `packages/ui`，不接 core，不修改 contracts。
- 所有页面与状态均为 **原型 / 未开始**。
- 详细页面清单、点击预算与流程图见 [`../docs/design/prototype.md`](../docs/design/prototype.md)；IPC 缺口见 [`../docs/contract/ipc-matrix.md`](../docs/contract/ipc-matrix.md)。
