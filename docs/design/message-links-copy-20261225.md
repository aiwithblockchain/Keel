# 消息正文特殊内容识别与点击 · 文案表（2026-12-25）

> 状态：**Vera 复评 PASS（2026-12-25）；Rhea 返修复评 PASS（2026-12-25；报告 sha256 bb59cdc0…；保留非阻塞遗留：入站 pending/hidden_at 按未知地址进 New chat 预填、组件运行时测试缺口后续任务）；全量共享 UI 测试 1684/1684 pass、typecheck 0、diff-check 0**。范围：Keel 完整地址（`kl1…` 64 字符）与显式 `http://` / `https://` 链接两类消息正文识别；仅共享 UI 改动，无内核/契约/壳/IPC/站点变更。配套规格见 [message-links-hifi-20261225.md](message-links-hifi-20261225.md) / [.html](message-links-hifi-20261225.html)。

## 1. 口径

- 仅新增 `messageLink` 文案组（en + zh-Hans）；其余复用既有共享 key，避免重复文案。
- 不新增 `aria-label` 专用文案：行内控件的可访问名即其可见文本（完整地址或完整 URL），弹层以可见标题 `aria-labelledby` 建立上下文。
- 不在任何文案、日志、Toast 或错误中拼接用户消息全文、URL 查询串或地址以外的消息内容。
- 错误文案不回显 URL，不提供"重试打开"承诺（`Open` 可再次点击，但文案不承诺成功）。
- 英文用弯引号 `’`；中文使用全角标点，与既有 `i18n.ts` 一致。

## 2. 新增 key（`Strings.messageLink`）

| key | en | zh-Hans | 使用位置 |
|---|---|---|---|
| `messageLink.addressTitle` | `Keel address` | `Keel 地址` | 地址确认面板标题（本人 / 他人共用） |
| `messageLink.ownAddressNote` | `This is your address.` | `这是你的地址。` | 本人地址面板的提示行；此时不显示 `Send message` |
| `messageLink.sendMessage` | `Send message` | `发消息` | 非本人地址面板主按钮 |
| `messageLink.linkTitle` | `Open link?` | `打开链接？` | 链接确认面板标题 |
| `messageLink.hostLabel` | `Host` | `主机` | 链接面板主机行标签；值用解析后的 `host`（IDN 为 punycode，保留非默认端口） |
| `messageLink.urlLabel` | `URL` | `链接` | 链接面板完整 URL 行标签；值用解析后的 `href`，不截断 |
| `messageLink.open` | `Open` | `打开` | 链接面板主按钮（仅经 `core.openExternal` 打开） |
| `messageLink.copyLink` | `Copy link` | `复制链接` | 链接面板次按钮；复制解析后的完整 `href` |
| `messageLink.linkCopied` | `Link copied.` | `链接已复制。` | 复制链接成功后的 Toast（`role="status"`，关闭面板后显示） |
| `messageLink.copyLinkFailed` | `Couldn’t copy this link.` | `无法复制此链接。` | 复制链接失败的就地错误（`role="alert"`，保持面板打开） |
| `messageLink.openFailed` | `Couldn’t open this link. Copy it instead.` | `无法打开此链接，请复制后使用。` | `openExternal` 缺失、拒绝或抛错时的就地错误（`role="alert"`，保持面板打开，`Copy link` 仍可用） |

## 3. 复用既有 key（不新增）

| 既有 key | en | zh-Hans | 使用位置 |
|---|---|---|---|
| `close`（顶层） | `Close` | `关闭` | 两个面板右上角关闭；等价于取消 |
| `report.cancel` | `Cancel` | `取消` | 两个面板底部取消按钮（初始焦点） |
| `profile.copyAddress` | `Copy address` | `复制地址` | 地址面板复制按钮（本人 / 他人共用） |
| `profile.addressCopied` | `Address copied.` | `地址已复制。` | 复制地址成功后的 Toast（`role="status"`，关闭面板后显示） |
| `profile.copyFailed` | `Couldn’t copy the address.` | `无法复制地址。` | 复制地址失败的就地错误（`role="alert"`，保持面板打开） |

> 实现备注：若团队后续抽出通用 `common.cancel`，可在不改变上述中英文值的前提下替换 `report.cancel` 引用；本批不新增第三个 Cancel key。

## 4. 既有长按 Copy（不变）

- 消息长按（450ms / 桌面右键 / Context Menu / 键盘）仍打开 CH-05，仅 `Copy`：
  - `report.copy` = `Copy` / `复制`
  - `report.copyFailed` = `Couldn’t copy this message.` / `复制这条消息失败。`
  - `report.messageCopied` = `Message copied.` / `消息已复制。`
- Copy 复制整条消息原始文本（不是单个链接/地址 token），不加 Markdown、不改写地址大小写、不包含 UI 装饰；空文本/媒体无 Copy 的既有口径不变。

## 5. 屏幕阅读器与可访问名（不新增文案）

| 控件 | 可访问名来源 | 说明 |
|---|---|---|
| 行内地址 `<button role="link">` | 按钮可见文本（消息中的原始完整地址） | 不添加图标文字；不把 64 字符截断为短地址 |
| 行内链接 `<button role="link">` | 按钮可见文本（消息中的原始完整候选，不改写） | 行内保留原始文本、完整可读；面板另展示解析后 `href` 与 `host` |
| 地址面板关闭 / 取消 | `Close` / `Cancel` | `role="dialog" aria-modal="true" aria-labelledby` 指向 `messageLink.addressTitle` |
| 地址面板值 | 可见完整地址（等宽、可换行、可选中） | 不加 `aria-label` 改写；屏幕阅读器按全文读取 |
| 链接面板关闭 / 取消 | `Close` / `Cancel` | `aria-labelledby` 指向 `messageLink.linkTitle` |
| 链接面板 Host / URL | 各自可见标签 + 完整解析值 | `Host` 与 `URL` 均为完整文本，不截断、不用省略号 |

## 6. 错误与 Toast 语义

| 场景 | 展示 | 角色 | 是否关闭面板 |
|---|---|---|---|
| Copy address 成功 | 关闭面板，显示 `profile.addressCopied` Toast | `role="status"` | 是 |
| Copy address 失败 | 面板内 `profile.copyFailed` | `role="alert"` | 否 |
| Copy link 成功 | 关闭面板，显示 `messageLink.linkCopied` Toast | `role="status"` | 是 |
| Copy link 失败 | 面板内 `messageLink.copyLinkFailed` | `role="alert"` | 否 |
| Open 成功 | 关闭面板，调用系统浏览器；不显示 App 内 Toast | — | 是 |
| Open 失败（缺命令/拒绝/异常） | 面板内 `messageLink.openFailed`；`Copy link` 仍可用 | `role="alert"` | 否 |
| 取消 / Close / Esc / 系统返回 | 关闭面板，不产生 Toast | — | 是 |

## 7. 不新增/不修改的文案

- 不新增手机号、邮箱、邀请/深链、其他链地址/哈希、验证码/纯数字、日期时间相关文案（本期不做）。
- 不新增 blocked 文案：被拉黑地址沿用既有 `chat.blockedNotice` / `chat.blockedSend` / `newChat.blocked` / `newChat.blockedOwn` 等，不在此面板重新解释拉黑状态。
- 不新增站点/隐私/条款文案：本批不新增数据收集、日志或埋点；`http(s)` 打开沿既有 `openExternal` allowlist 与系统浏览器。`site-keel` 三页不变。
- 不修改 `report.*` 既有 ReportSheet 文案；消息长按菜单仅沿用既有 `report.copy` / `report.copyFailed` / `report.messageCopied`。

## 8. 文案与布局验证

- 英文 / 简体中文 130% 文案膨胀下：面板标题单行不截断，按钮文字不换行溢出，长地址/URL 以 `overflow-wrap:anywhere` 在卡片内换行，不产生横向滚动。
- `Keel address` / `Keel 地址`、`Open link?` / `打开链接？` 均保持单行；面板按钮在 390px 视口内保持 ≥44pt（Android ≥48dp）触控高度；行内热区不保证严格 44×44，以命中扩张 + 确认面板兜底。
- 不得依赖颜色/下划线以外的形状表达可点击；行内链接始终带下划线（不只靠颜色）。
