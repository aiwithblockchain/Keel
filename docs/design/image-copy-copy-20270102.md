# 图片消息复制（Copy image）· 中英文案表（2027-01-02）

- 日期：2027-01-02
- 状态：设计线定稿（Steven），随本项设计稿提交独立评审；评审通过前不编码。
- 口径来源：总架构师 2027-01-02 下发、主 PM 转达的用户拍板（独立菜单项 A1；仅图片且已就绪可点；保留 Copy 文字语义；不做保存相册/分享/粘贴发送/自动清剪贴板）。
- 高保真：`docs/design/image-copy-hifi-20270102.md` / `.html`
- 关联：`docs/design/message-longpress-menu-copy-20261231.md`（长按菜单既有文案）、`docs/design/quoted-image-thumbnail-copy-20270102.md`（同会话相邻批次）、`docs/design/ui.md` CH-05、`docs/design/ui-style-guide.md` §6.7 / 修订 60、`docs/product/requirements.md` §4.5、`_meta/acceptance-image-copy-0.3.84-20270102.md`。

## 1. 口径

- 新增 **3 个 `Strings.report` 键**：`copyImage` / `imageCopied` / `imageCopyFailed`；其余全部复用既有共享键，不改值、不重命名。
- 命名空间选 `report.*`：消息长按菜单的剪贴板文案（`report.copy` / `report.messageCopied` / `report.copyFailed`）已在该段；把「复制图片」的标签、成功、失败三键紧邻放在一起，避免同一菜单的复制文案拆到 `chat.*` 与 `report.*` 两处。不借本项迁移既有键。
- 英文统一使用弯撇号 `’`（U+2019）；英文短句句末带句点；中文使用全角句号；不使用 emoji；不使用「帐户 ID / 账号 ID」，统一「地址」。
- 与已上线 Copy 文案同构：
  - 标签：`Copy` / `Copy address` → `Copy image`（sentence case，无省略号）。
  - 成功：`Message copied.` → `Image copied.`（英文句点；中文「消息已复制。」→「图片已复制。」）。
  - 失败：`Couldn’t copy this message.` → `Couldn’t copy this image.`（弯撇号 `’` + 句点；中文「复制这条消息失败。」→「复制图片失败。」）。
- 与 opus 调研报告 §4 草稿用词的差异（有意）：调研草稿写 `Couldn't copy this image.`（直撇号）与「无法复制图片。」；本表按已落码的 `report.copyFailed`（`Couldn’t copy this message.` /「复制这条消息失败。」）统一为弯撇号与「…失败。」句式，避免同一菜单里两种失败语气与两种撇号。
- 不新增的文案：无二次确认弹窗、无权限说明、无禁用原因提示（禁用态只有灰态 + `aria-disabled="true"`，与 Copy 一致）、无隐私提示条（复制是用户显式动作，与文本 Copy 同口径）、无新 `aria-label`（菜单 `dialog` / `menu` 仍用 `report.messageMenuTitle`；图标 `aria-hidden="true"`；行可访问名来自可见标签）。
- 不把图片内容、文件路径、媒体 id、消息 id、地址拼入 Toast、错误文案或日志。
- 实现按当前 locale 只输出一种语言；原型为双语演示，切换中/英时可见文本一起切换。

## 2. 新增 key（`Strings.report`）

| key | en | zh-Hans | 使用位置 | 说明 |
|---|---|---|---|---|
| `copyImage` | `Copy image` | `复制图片` | 图片消息长按菜单第 3 项（Reply / Copy / **Copy image** / Info / Copy address）的可见标签 | 仅图片消息（含 outbox 图片）显示；文本/语音不显示该行。禁用时标签不变，仅灰态 + `aria-disabled="true"` |
| `imageCopied` | `Image copied.` | `图片已复制。` | 复制成功后的 Toast（既有 `.ob-toast`，`role="status"` `aria-live="polite"`） | 仅在壳侧命令成功返回后显示；同时关闭菜单并回焦原气泡 |
| `imageCopyFailed` | `Couldn’t copy this image.` | `复制图片失败。` | 失败时就地 `.msg-menu .report-error`（`role="alert"`），位于菜单列表下方、卡片内 | 菜单保持打开、焦点留在「Copy image」；不弹 Toast、不关闭菜单；文案不写原因/路径/媒体 id |

## 3. 复用既有 key（不改值、不改名）

| 既有 key | en | zh-Hans | 本项用途 |
|---|---|---|---|
| `report.copy` | `Copy` | `复制` | 菜单第 2 项（不变）：带 caption 的图片复制 caption 文字；纯图禁用；文本/outbox 文本同现状 |
| `report.messageCopied` | `Message copied.` | `消息已复制。` | 既有 Copy 成功 Toast（不变） |
| `report.copyFailed` | `Couldn’t copy this message.` | `复制这条消息失败。` | 既有 Copy 失败 alert（不变）；Copy image 失败**不复用**该键（避免把图片失败说成消息失败） |
| `report.messageMenuTitle` | `Message` | `消息` | 菜单 `dialog` / `menu` 的 `aria-label`（不变） |
| `chat.reply` | `Reply` | `回复` | 菜单第 1 项（不变） |
| `chat.info` | `Info` | `信息` | 菜单第 4 项（不变） |
| `profile.copyAddress` | `Copy address` | `复制地址` | 菜单第 5 项（仅入站已落库消息；不变） |
| `profile.addressCopied` | `Address copied.` | `地址已复制。` | 复制地址成功 Toast（不变） |
| `profile.copyFailed` | `Couldn’t copy the address.` | `无法复制地址。` | 复制地址失败 alert（不变） |

## 4. 状态 × 文案对照

| 状态 | 菜单项 | 可见文案 | 角色 / 行为 |
|---|---|---|---|
| 图片已就绪（入站/出站已落库、outbox 本地预览存在） | Copy image 可点 | `Copy image` /「复制图片」 | 点击 → 壳侧写剪贴板；成功关菜单 + `Image copied.` /「图片已复制。」 |
| 图片未就绪（未下载/下载中/失败/媒体已清除/过期不可用） | Copy image 禁用 | 同上，`opacity: 0.4` | `disabled` + `aria-disabled="true"`；不可聚焦、不触发；无原因文案 |
| 图片消息带 caption | Copy 与 Copy image 都可点 | `Copy` 复制 caption；`Copy image` 复制图片 | 两个动作互不影响；成功各用各的 Toast |
| 纯图片（无 caption） | Copy 禁用；Copy image 可用（就绪时） | 同现状 Copy 灰态 | 不改变既有「纯图 Copy 禁用」 |
| 复制成功 | 菜单关闭 | `Image copied.` /「图片已复制。」 | `.ob-toast` `role="status"`；焦点回原气泡 |
| 复制失败（壳命令返回 false / 异常 / 无可复制文件） | 菜单保持打开 | `Couldn’t copy this image.` /「复制图片失败。」 | `.msg-menu .report-error` `role="alert"`；无 Toast；可再次点击重试 |
| 自动解密关闭、信封未揭示 | 无菜单 | — | 信封态不渲染 `.msg` 气泡、不弹菜单、不显示 Copy image；不触发下载或 reveal |
| 文本 / 语音消息 | 无 Copy image 行 | 菜单项与现状一致 | 文本：4 / 3 项；语音：4 / 3 项；outbox 文本/语音：仅 Copy |

## 5. 实现落点

- `packages/ui/src/i18n.ts` 的 `report` 段：`Strings` 接口（约 l.677 附近）加 `copyImage: string; imageCopied: string; imageCopyFailed: string;`；en 段（约 l.1760–1764）与 zh 段（约 l.2887–2891）各加 3 行，紧邻 `copy` / `copyFailed` / `messageCopied`。
- 测试：i18n 键一致性测试自动覆盖两语言；新增/更新的 UI 测试断言三条文案与既有 Copy 文案同构（弯撇号 U+2019、句点/全角句号）。
