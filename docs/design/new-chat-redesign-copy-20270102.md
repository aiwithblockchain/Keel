# 新建聊天改造 · zh/en 最终文案表（2027-01-02）

> 配套：[new-chat-redesign-hifi-20270102.md](new-chat-redesign-hifi-20270102.md)（规格）、[new-chat-redesign-hifi-20270102.html](new-chat-redesign-hifi-20270102.html)（原型）。
> 来源：`packages/ui/src/i18n.ts`（`Strings` 接口 + `en` / `zh-Hans` 两套值，en 为回退）。键名建议沿用现有命名空间：`chats.*` / `shareAddress.*` / `newChat.*` / `scan.*`。
> 语言口径：跟随 OS 语言，非 zh-Hans 一律 en；zh-Hans 用中文标点，en 用英文标点与弯引号（与现有 `i18n.ts` 一致；`Couldn't copy…` 原值用直撇号，保持原样）。
> 文中所有地址均为占位示例（`KL1MYINFO…` 等 64 字符伪地址），无真实地址或用户数据。

---

## 1. 新增键

| 键（建议） | en | zh-Hans | 使用位置 | 说明 |
|---|---|---|---|---|
| `chats.myInfo` | My info | 我的信息 | Chats 空态次按钮；`+` 菜单选项 1 标题 | 词表：`My info` /「我的信息」 |
| `chats.myInfoDesc` | Show your QR code or copy your address so others can add you | 出示二维码或复制地址，让别人添加你 | `+` 菜单选项 1 说明（13px） | 说明行，不用于标题 |
| `chats.addSomeone` | Add someone | 添加对方 | Chats 空态主按钮；`+` 菜单选项 2 标题 | 词表：`Add someone` /「添加对方」 |
| `chats.addSomeoneDesc` | Enter an address or scan their QR code | 输入地址或扫描对方的二维码 | `+` 菜单选项 2 说明（13px） | — |
| `shareAddress.addressLabel` | My Keel address | 我的 Keel 地址 | 「我的信息」页地址块上方标签（12px） | 仅用于「我的信息」页（本人地址）；与 `newChat.addressLabel`（对方的 Keel 地址）区分，避免自己/别人混用 |
| `shareAddress.copyAddress` | Copy address | 复制地址 | 「我的信息」页主按钮 | 与 `settings.address.copy`（Copy / 复制）区分，按钮明确写“地址” |
| `shareAddress.lede` | Others can scan this QR code or copy your address to send you a message request. | 让别人扫描二维码或复制你的地址，向你发送消息请求。 | 「我的信息」页二维码下方说明（13px） | 明确“消息请求”语义 |
| `newChat.ownAddress` | This is your own Keel address. Share it so others can add you. | 这是你的 Keel 地址，请分享给朋友，让他们添加你。 | 「添加对方」Step 1 本人地址拦截块（`role="alert"`） | 不进入 Step 2；不出现“错误”措辞 |
| `newChat.viewMyInfo` | View my info | 查看我的信息 | 拦截块内动作按钮（44px 热区） | 跳转「我的信息」页 |

---

## 2. 修改键（旧 → 新）

| 键 | 旧 en | 新 en | 旧 zh-Hans | 新 zh-Hans | 原因 |
|---|---|---|---|---|---|
| `chats.emptyBody` | New chats start as a message request. Share your address so others can reach you. | New chats start as a message request. Add someone to start one, or share your address so others can add you. | 新聊天以消息请求开始。分享你的地址，让别人可以找到你。 | 新聊天以消息请求开始。添加对方开始聊天，或分享你的地址让别人添加你。 | 空态改为两个动作（添加对方 / 我的信息），说明同步 |
| `shareAddress.title` | My QR code | My info | 我的二维码 | 我的信息 | 页面从“二维码”演进为“我的信息”（含地址、二维码、复制/保存） |
| `newChat.title` | New chat | Add someone | 新建聊天 | 添加对方 | 入口从“新建聊天”收敛为“添加对方”；与 `+` 菜单选项同名 |
| `newChat.addressLabel` | My Keel address | Their Keel address | 我的 Keel 地址 | 对方的 Keel 地址 | 该框输入的是**对方**地址；原「我的 Keel 地址」语义与输入目标相反，读屏会误解；`shareAddress.addressLabel` 保留「我的 Keel 地址」用于「我的信息」页 |

---

## 3. 复用为标题 / 复用原值（不改值）

| 键 | 值（en / zh-Hans） | 新用途 |
|---|---|---|
| `newChat.sendRequest` | Send request / 发送请求 | 「添加对方」Step 2 页头标题（同时仍是发送按钮文案） |
| `chats.newChat` | New chat / 新建聊天 | `+` 按钮 `aria-label`；`+` 菜单标题 `h2`；桌面侧栏 `New chat` 按钮文案 |
| `close` | Close / 关闭 | `+` 菜单右上 ghost「关闭」按钮（`t.close`，扫码层已复用） |
| `settings.address.copied` | Copied / 已复制 | 「我的信息」复制成功状态（`role="status"`） |
| `settings.address.copyFailed` | Couldn't copy. Select the text manually. / 复制失败，请手动选择文本。 | 「我的信息」复制失败状态 |
| `shareAddress.save` | Save QR / 保存二维码 | 「我的信息」次按钮 |
| `shareAddress.saved` | Saved to Photos / 已保存到相册 | 「我的信息」保存成功状态 |
| `shareAddress.saveFailed` | Couldn’t save the QR code. / 二维码保存失败 | 「我的信息」保存失败状态 |
| `profile.loading` | Loading profile… / 正在加载资料… | 「我的信息」地址未就绪加载态 |
| `chats.emptyTitle` | No conversations yet / 还没有会话 | Chats 空态标题（不变） |
| `back` | Back / 返回 | 两页页头返回 `aria-label` |

---

## 4. 废弃 / 删除键

| 键 | 旧 en | 旧 zh-Hans | 原使用位置 | 替代 |
|---|---|---|---|---|
| `chats.shareAddress` | Share your address | 分享你的地址 | Chats 页头左侧分享图标 `aria-label` | 入口删除；改为 `+` 菜单 `chats.myInfo` / 空态次按钮 `chats.myInfo` |
| `shareAddress.copy` | Copy | 复制 | 旧分享页圆形「复制」按钮 `aria-label` | `shareAddress.copyAddress`（可见文字按钮） |
| `shareAddress.scan` | Scan | 扫一扫 | 旧分享页圆形「扫一扫」按钮 `aria-label` | 我的信息页不再有扫码；扫码只在「添加对方」Step 1（`newChat.scan`） |
| `newChat.sharePrompt` | Don’t have their address? | 没有对方的地址？ | New chat Step 1 页内分享区块提示 | 区块删除；引导改由 `+` 菜单「我的信息」说明承担 |
| `newChat.shareHint` | Share yours so others can send you a request. | 分享你的地址，让别人可以向你发送请求。 | New chat Step 1 页内分享区块说明 | 同上 |

> 删除后需全仓 grep：`ChatsScreen.tsx`（`:2183`）、`NewChatScreen.tsx`（`:735/737`）、`ShareAddressScreen.tsx`（`:186/195` 的 `t.shareAddress.scan` / `t.shareAddress.copy`）、`ShareAddressCard.tsx`（删除）；测试 `appTabs.test.ts:584/595-596`（`t.chats.shareAddress` / `t.newChat.sharePrompt` / `t.newChat.shareHint`）、`layoutRedesign.test.ts:322/354-355/921`、`shareAddress.test.ts:113-114/120-121`（`t.shareAddress.scan` / `t.shareAddress.copy`）；历史验收脚本 `client/android/scripts/acceptance/final0311/26-0311-newchat-wizard.mjs`、`ui-helpers.mjs` 仍引用 `.new-chat-share*` / `sharePrompt` / `shareHint`（一次性历史批次，不随本次更新，重跑需同步）。

---

## 5. 逐屏最终文案（zh / en）

### 5.1 Chats 根页（web 页头 / Android / 桌面）

| 位置 | zh-Hans | en |
|---|---|---|
| 页头标题 `h1` | 聊天 | Chats |
| `+` 按钮 `aria-label` | 新建聊天 | New chat |
| Lock now 按钮 `aria-label` | 立即锁定 | Lock now（既有 `t.settings.account.lockNow`，未改） |
| 底部 tab | 聊天 / 设置 | Chats / Settings |
| 桌面侧栏主按钮 | 新建聊天 | New chat |

### 5.2 `+` 菜单（`.sheet-dock` 底部弹层）

| 位置 | zh-Hans | en |
|---|---|---|
| 弹层标题 `h2` | 新建聊天 | New chat |
| 关闭按钮（ghost） | 关闭 | Close |
| 选项 1 标题 | 我的信息 | My info |
| 选项 1 说明 | 出示二维码或复制地址，让别人添加你 | Show your QR code or copy your address so others can add you |
| 选项 2 标题 | 添加对方 | Add someone |
| 选项 2 说明 | 输入地址或扫描对方的二维码 | Enter an address or scan their QR code |

### 5.3 Chats 空态

| 位置 | zh-Hans | en |
|---|---|---|
| 标题 | 还没有会话 | No conversations yet |
| 说明 | 新聊天以消息请求开始。添加对方开始聊天，或分享你的地址让别人添加你。 | New chats start as a message request. Add someone to start one, or share your address so others can add you. |
| 主按钮 | 添加对方 | Add someone |
| 次按钮 | 我的信息 | My info |

### 5.4 「我的信息 / My info」页

| 位置 | zh-Hans | en |
|---|---|---|
| 页头标题 | 我的信息 | My info |
| 返回 `aria-label` | 返回 | Back |
| 昵称（有昵称） | 用户昵称（示例：小满） | 用户昵称（示例：Mia） |
| 昵称回退（无昵称 / profile 失败） | 短地址（示例：KL1MYINFOEXA…NFOEXA） | 短地址（同左） |
| 地址标签 | 我的 Keel 地址 | My Keel address |
| 地址（可选中，显示大写） | `KL1MYINFOEXAMPLE…`（64 字符占位示例） | 同左 |
| 二维码 | 占位图形（`aria-hidden`） | 同左 |
| 说明 | 让别人扫描二维码或复制你的地址，向你发送消息请求。 | Others can scan this QR code or copy your address to send you a message request. |
| 主按钮 | 复制地址 | Copy address |
| 次按钮 | 保存二维码 | Save QR |
| 复制成功（`role="status"`） | 已复制 | Copied |
| 复制失败 | 复制失败，请手动选择文本。 | Couldn't copy. Select the text manually. |
| 保存成功 | 已保存到相册 | Saved to Photos |
| 保存失败 | 二维码保存失败 | Couldn’t save the QR code. |
| 加载中（地址未就绪） | 正在加载资料… | Loading profile… |

### 5.5 「添加对方 / Add someone」页 · Step 1

| 位置 | zh-Hans | en |
|---|---|---|
| 页头标题 | 添加对方 | Add someone |
| 返回 `aria-label` | 返回 | Back |
| 地址框占位 | 「粘贴识别」或手动输入 Keel 地址 | “Paste to recognize” or enter address |
| 地址框 `aria-label` | 对方的 Keel 地址 | Their Keel address |
| 下一步按钮 | 下一步 | Next |
| 下一步（校验中） | 正在校验地址… | Checking address… |
| 默认 helper | 应用不会猜测或自动更正地址。 | The app never guesses or auto-corrects an address. |
| 错误：无效地址 | 这不像一个有效的 Keel 地址。 | That doesn’t look like a Keel address. |
| 错误：未找到 | 此地址没有 Keel 账号。 | No Keel account at this address. |
| 错误：网络错误 | 网络错误，请重试。 | Network error. Try again. |
| 错误：校验失败 | 无法校验此地址，请重试。 | Couldn’t check this address. Try again. |
| 本人地址拦截（`role="alert"`） | 这是你的 Keel 地址，请分享给朋友，让他们添加你。 | This is your own Keel address. Share it so others can add you. |
| 拦截块动作 | 查看我的信息 › | View my info › |
| 扫码行标题 | 扫描二维码 | Scan QR |
| 扫码行副标题 | 扫描对方的二维码名片 | Scan their QR code card |

### 5.6 「发送请求 / Send request」页 · Step 2

| 位置 | zh-Hans | en |
|---|---|---|
| 页头标题 | 发送请求 | Send request |
| 收件人标签 | 发送给 | To |
| 收件人短地址 | 短地址（示例：KL1PEEREXAM…ER01） | 同左 |
| 修改按钮 | 修改 | Change |
| 修改按钮 `aria-label` | 修改地址 | Change address |
| 字段标签 | 第一条消息 | First message |
| 必填标记 | 必填 | Required |
| 输入占位 | 打个招呼… | Say hello… |
| 请求说明 | 第一条消息将作为消息请求发送（仅文字）。对方接受后，你才能继续发送或添加图片和语音。 | Your first message is sent as a message request (text only). They need to accept before you can send more or add photos and voice. |
| 接近上限（`composer-limit`） | 沿用 `t.chat.textNearLimit`（既有文案，未改） | 沿用 |
| 超限（`composer-limit.over`） | 沿用 `t.chat.textTooLong`（既有文案，未改；约 3.7 KiB 上限） | 沿用 |
| 发送按钮 | 发送请求 | Send request |
| 发送中 | 正在发送… | Sending… |
| 空消息提示（CTA 下） | 请先填写第一条消息，才能发送请求。 | Write a first message to enable Send request. |
| 发送失败（`role="alert"`） | 发送失败，请重试。 | Couldn’t send. Try again. |
| 被拉黑（`role="alert"`） | 你已经被拉黑，无法发送建立会话的请求。 | You’ve been blocked. You can’t send a request to start a conversation. |
| 自己拉黑（`role="alert"`） | 消息无法送达：你已拉黑对方，无法发送建立会话的请求。解除拉黑后可重新发送。 | Not delivered. You blocked this person, so you can’t send a request. Unblock them to send again. |

### 5.7 发送成功 → CH-02 待接受（沿用，未改）

| 位置 | zh-Hans | en |
|---|---|---|
| 会话内等待说明 | 请求已发送，等待对方接受。对方接受后，你才能继续发送或添加图片和语音。 | Request sent — waiting for acceptance. They need to accept before you can send more or add photos and voice. |
| 输入区占位 | 等待对方接受… | Waiting for acceptance… |
| Chats 列表徽标 | 待接受 | Pending |

### 5.8 扫码层（沿用，未改）

| 位置 | zh-Hans | en |
|---|---|---|
| 标题 | 扫描二维码 | Scan QR code |
| 取景提示 | 对准对方的地址二维码 | Point at the address QR code |
| 手电筒开/关 `aria-label` | 打开手电筒 / 关闭手电筒 | Turn on the flashlight / Turn off the flashlight |
| 手动输入按钮 | 手动输入地址 | Enter the address manually |
| 关闭 `aria-label` | 关闭 | Close |
| 权限关闭：标题 / 正文 | 相机权限已关闭 / Keel 需要相机来扫描二维码；画面只在本地识别，不保存、不上传。 | Camera access is off / Keel needs the camera to scan QR codes. The picture is read on this device and never saved or uploaded. |
| 权限受限：标题 / 正文 | 相机被系统限制 / 如为设备限制，需在「设备管理」或家长控制中调整。 | Camera access is restricted / If this is a device restriction, adjust it in device management or parental controls. |
| 相机不可用：标题 / 正文 | 相机不可用 / 这台设备没有可用的相机，可以手动输入地址。 | Camera unavailable / This device has no usable camera. Enter the address instead. |
| 启动失败：标题 / 正文 | 相机启动失败 / 相机可能正被其他应用占用，请重试。 | Couldn’t start the camera / The camera may be in use by another app. Try again. |
| 读取失败：标题 / 正文 | 无法读取相机权限 / 请重试，或手动输入地址。 | Couldn’t check camera access / Try again, or enter the address instead. |
| 卡片按钮 | 打开设置 / 重试 / 手动输入地址 | Open Settings / Try again / Enter the address manually |
| 提示：本人地址 | 这是你自己的地址 | That’s your own address |
| 提示：多码 | 画面里有多个二维码，请只对准一个 | More than one code in view. Scan them one at a time. |
| 提示：非 Keel（alert） | 这不是 Keel 地址 | That’s not a Keel address |
| 提示：校验失败（alert） | 地址校验失败，请重新扫描 | That address didn’t verify. Scan it again. |

---

## 6. 无障碍文案（aria / 语义）

| 元素 | 属性 | zh-Hans | en |
|---|---|---|---|
| Chats `+` 按钮 | `aria-label` / `aria-haspopup="dialog"` / `aria-controls="chats-new-menu"` / `aria-expanded` | 新建聊天 | New chat |
| `+` 菜单弹层 | `.sheet-wrap[role="dialog"]` `aria-modal="true"` `aria-labelledby="chats-new-menu-title"`；列表 `.dock-group[role="menu"]` `aria-labelledby` 同标题 | 标题=新建聊天 | 标题=New chat |
| 菜单关闭按钮 | 文本按钮，`data-native-close`，`aria-label` 同文本（iOS 原生叠加关闭依赖 `data-native-close`） | 关闭 | Close |
| 菜单选项 | 原生 `<button role="menuitem">`，可读文本 = 标题 + 说明 | 我的信息 出示二维码或复制地址，让别人添加你 / 添加对方 输入地址或扫描对方的二维码 | My info Show your QR code or copy your address so others can add you / Add someone Enter an address or scan their QR code |
| 菜单打开时底层列表 | `inert`（并入 `ChatsScreen` `modalOpen` → `.content.chats`；`AppTabs` `modalOpen` → `.tabbar` / `.tab-panels`；`.sheet-wrap` 不会自动 inert） | — | — |
| 我的信息返回 | `aria-label` | 返回 | Back |
| 我的信息二维码 | `aria-hidden="true"` | — | — |
| 我的信息状态行 | `role="status"` `aria-live="polite"` | 已复制 / 已保存到相册 / 失败文案 | Copied / Saved to Photos / 失败文案 |
| 添加对方地址框 | `aria-label` `aria-required="true"` `aria-invalid`（仅校验错误） `aria-describedby` → helper / error / self | 对方的 Keel 地址 | Their Keel address |
| 添加对方拦截块 | `role="alert"`，`aria-describedby` 指向它，不置 `aria-invalid` | 这是你的 Keel 地址，请分享给朋友，让他们添加你。 | This is your own Keel address. Share it so others can add you. |
| 拦截块动作按钮 | 文本按钮（含 `›` 装饰 `aria-hidden`） | 查看我的信息 | View my info |
| Step 2 发送按钮 | `aria-describedby="keel-new-send-hint"` | 发送请求 / 正在发送… | Send request / Sending… |
| 扫码层 | `role="dialog"` `aria-modal="true"` `aria-label` | 扫描二维码 | Scan QR code |
| 扫码卡片 | `role="alert"` | 见 5.8 | 见 5.8 |
| 扫码提示条 | `role="status"`（本人地址/多码）或 `role="alert"`（非 Keel/校验失败） | 见 5.8 | 见 5.8 |

---

## 7. 未改动但涉及的既有键（保留）

- `chats.*`：`title`、`loading`、`checking`、`retrying`、`emptyTitle`、`newChat`、`requests`、`requestsAria`、`pending`、`noMessages`、`newMessage`、`requestExpired`、`unreadAria`、`pin`、`unpin`、`markUnread` 等全部保留。
- `newChat.*`：`addressPlaceholder`、`messageLabel`、`messagePlaceholder`、`next`、`sendRequest`、`requestNote`、`checking`、`sending`、`invalidAddress`、`notFound`、`networkError`、`failed`、`blocked`、`blockedOwn`、`hint`、`scan`、`scanSubtitle`、`required`、`toLabel`、`changeAddress`、`changeAddressAria`、`sendHint`、`checkFailed` 全部保留；`addressLabel` 改值（见 §2：对方的 Keel 地址 / Their Keel address）。
- `scan.*`：全部保留（`title`、`hint`、`manual`、`torchOn`、`torchOff`、`deniedTitle/Body`、`restrictedTitle/Body`、`openSettings`、`unavailableTitle/Body`、`startFailedTitle/Body`、`readFailedTitle/Body`、`retry`、`notKeel`、`badChecksum`、`ownAddress`、`multiple`、`success`）。
- `shareAddress.*`：`save`、`saved`、`saveFailed` 保留；`title` 改值；`copy`、`scan` 删除。
- `settings.address.copied`、`settings.address.copyFailed`、`profile.loading`、`chat.pendingNotice`、`chat.pendingPlaceholder`、`tabs.*`、`back`、`close`：保留。
- `messageLink.*`（消息链接面板）：全部保留，不变。

---

## 8. i18n 键命名与实现建议

- 新增键按页面归属放入 `chats`、`shareAddress`、`newChat` 三个命名空间；`Strings` 接口同步增加 9 个字段（§1）。
- `shareAddress` 命名空间继续服务「我的信息」页（页面 kind 仍为 `shareAddress`），不新建命名空间，减少改动面。
- 删除 5 个废弃键（§4）后，运行 `tsc` 确认无残留引用；`en` 与 `zh-Hans` 两套对象必须同时增删。
- 文案校对要点：zh 用全角标点（「」、，。；）；en 句末不加多余空格；`Couldn’t` / `That’s` 等使用弯撇号（与现有 `i18n.ts` 一致），`Couldn't copy…` 保留原直撇号不动。
