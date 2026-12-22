# Keel · 被顶号后独立全屏阻断界面与重新登录设计评审（2026-12-21）

> **状态**：设计与架构**联合评审定稿**，**待用户确认**（2026-12-21）。已按总架构师最终拍板（拍板 A、专用锁库路径、壳/内核持久标记、最小 IPC 白名单、密码或已启用生物识别）与 Rhea 核对项定稿；本轮只新增评审稿与高保真，**不改实现代码、不操作设备、不触碰冻结工作区**（0.3.47 等未提交改动保持原样，实现须等 0.3.47 提交后与脏文件隔离）。
>
> **用户反馈**：iOS 模拟器被顶号（4409）后，界面停在聊天 tab：标题「已在其他设备登录」，正文「此设备已退出登录，重新解锁后即可继续使用。」，顶部只有锁图标和「+ 新建聊天」，底部仍有聊天/设置 tab，没有任何明确操作按钮；设置页大部分内容（CHECKING 账号卡、会员检查、存储/权限/安全等）也处于无有效语义的状态。用户希望参考微信：
> 1. 被顶号后应有明确按钮，让用户在本机重新登录并手动把其他设备替换下线；
> 2. 其他设备在线时本机也能点击登录，把当前在线设备剔除后再登录；其他设备已退出时也能直接恢复登录。
>
> **用户进一步明确**：被顶号/会话失效后整个 App 不可用，应切换到**独立全屏的第三个界面（不留在聊天或设置 tab）**，只保留阻断说明和重新登录/替换其他设备入口；本地缓存内容不可访问，重新登录成功后才恢复；界面名称使用「**已在其它地方登录**」。
>
> **高保真对比**：[session-ended-hifi-20261221.html](session-ended-hifi-20261221.html)（深/浅色、中/英文、现状 vs 第三界面、确认、验证身份、重登中、密码错误、无网络/限流、再次被顶号）。
>
> **术语**：文中「4409」指 WS `sessionReplaced` 终态关闭码；「第三界面」指独立全屏「已在其它地方登录」门禁；「保险库」指 vault；「会话失效标记」指客户端持久化 per-account non-sensitive `invalidated` 标记。

---

## 1. 联合结论摘要（设计 + 架构）

1. **需要明确按钮，且必须是全 App 的独立全屏第三界面**：当前只有聊天 tab 内两行空状态，头部锁图标/新建聊天与底部 tab 仍可点、设置页可进入但语义异常。4409 到达即由根门禁把整个 App 替换为全屏「已在其它地方登录」——不渲染 AppTabs、不保留聊天/设置 tab、不保留任何子页/弹层/缓存内容、无返回路径回 App。
2. **终态到达即锁库 + 置持久会话失效标记**（总架构师 P0）：4409/4403/401 强制结束时**保险库必须锁定**（现状壳层未锁为缺口）；锁库后壳所有本地命令经 `ensure_unlocked()` 返回 `VAULT_LOCKED`，地址/二维码/导出助记词/本地消息/profile/membership/删除账号等 IPC 与本地数据全部不可达。同时写入按账号绑定的非敏感持久 `invalidated` 标记，防锁屏/进程重启后静默自动登录反顶对方。
3. **第三界面直接显示，不先显示通用 LockScreen**：第三界面是无敏感数据的静态门禁，即使保险库同时已锁定也直接渲染，让用户先看懂「为什么退出、如何恢复」；锁库仍持续阻断全部本地数据/IPC。根门禁顺序：`locked→LockScreen` 仅用于普通锁屏场景；**会话失效态优先于普通 LockScreen**，直接展示 `SessionEndedScreen`。
4. **单按钮四步流程**：唯一主按钮「在本机重新登录」→ **确认弹窗**（告知会使其他设备下线，不输入密码）→ **复用既有解锁验证**（密码/生物识别）→ 解锁成功后**自动调用既有 `core.sessionLogin()` / verify**（不要求重输助记词/密码，无需再点一次登录）→ 成功才清除失效标记、恢复 `AppTabs` 到「聊天」根页。取消/解锁失败/网络错误/429 全部留在第三界面。
5. **不做设备列表**：本期是单地址单会话模型，`requirements.md §1.5` 已冻结首期单设备；重新登录本身复用现有 `verify` 的单会话替换：服务端吊销该地址旧 refresh family、清 push token、`issued_at` 严格递增、关闭旧 WS 并下发 4409（pending 连接 auth 时也 4409）。不需要设备注册表、设备标识、在线状态或逐个设备 kick 接口；界面不透露其他设备名称、时间、IP 或地址。
6. **设置页与全 App 整体隔离，无需逐页重写**：进入第三界面时 `AppTabs` 整个卸载（设置根页及其账号、会员、安全、存储、权限、外观、黑名单、关于等子页，以及 ChatScreen/Requests/扫描/媒体查看器/文档/弹层全部不存在）；同时关闭/不渲染根 overlay（扫描、网络弹窗、推送强提示等），深链 no-op stub。不展示本地消息、联系人、资料、地址、会员/账号状态。**不清除本地持久化数据**（消息、媒体、草稿保留；只清凭证/解锁态/解密临时缓存/outbox/voice/sync/expiry 等瞬时态）。
7. **安全与失败关闭**：重新登录前必须通过本机解锁（密码/生物识别，按既有条件）以证明设备主人身份，防已解锁设备被他人直接反踢；密码错误、生物识别失败/锁定、取消、无网络、429、其他失败均留在第三界面，不解除门禁、不显示 tabs；**不自动重试**，重复被顶只显示中性提示；未点按钮不得静默 auto-login。失效态跨锁屏/后台/冷启动持久保持。
8. **服务端/协议零改动，内核/壳需 P0 修复**：重新登录复用现有 `POST /v1/auth/challenge` + `POST /v1/auth/verify` 与 `sessionReplaced`，产品交互层无需新接口/协议字段/设备 ID。客户端侧 P0：内核 refresh 401 事件顺序 bug（须先 `publish_stopped(4401)` 再 `end_session` 且恰一次）、共享 UI 全局门禁/第三界面/卸载 AppTabs/移除 Chats 局部双源、iOS/Android 壳双端强制锁库、持久 `invalidated` 标记与解锁→`session_login`。服务端 P1：verify 吊销旧 access + `issued_at` 原子单调、端到端删号/410 与 4409 测试。

---

## 2. 现状核对与问题清单

### 2.1 截图与代码对照

- `packages/ui/src/ChatsScreen.tsx:936-940`：`phase === "ended"` 仅渲染 `.chats-empty`，含旧 `sessionEndedTitle` + `sessionEnded` 两行文案，没有任何按钮；`ChatsScreen.tsx:863-902` 顶部仍渲染「聊天」标题、锁图标、`+ 新建聊天`；`ChatsScreen.tsx:129-132 / 701-723` 的 `ended` 是组件内 ref，由 `ws-status.stopped (4409/4403/4401)` + `session-updated loggedIn:false` 触发，只抑制本组件自动登录。
- `packages/ui/src/i18n.ts:1153-1154 / 2079-2080`：`sessionEndedTitle = "Signed in on another device / 已在其他设备登录"`，`sessionEnded = "This device has been signed out. Unlock again to use it here. / 此设备已退出登录，重新解锁后即可继续使用。"`——文案引导「重新解锁」，没有提到替换其他设备。
- `packages/ui/src/sessionAutoLogin.ts:21`：`SESSION_ENDED_CLOSE_CODES = [4401, 4403, 4409]`；注释与 `ChatsScreen.tsx:468-490` 说明「解锁即登录」：锁屏后重新解锁会重挂载 `ChatsScreen` 并 `autoLoginIfNeeded` 静默 `session_login`（即静默反顶对方）；冷启动 `ended` 丢失后同理会静默重登。
- 设置页没有任何会话失效门禁：`SettingsScreen.tsx` 在 `session-updated loggedIn:false` 时仍按 `useSessionView` 的 `address`（可能为空）渲染根页/子页；账号卡、会员（CHECKING/FREE）、存储/权限/安全等照常出现，造成用户所说的「大部分内容异常」。`AccountPage` 地址/复制/二维码/导出助记词/昵称头像/删除账号在未锁库时仍可用，属安全缺口。`KeelApp.tsx:891-895` 仅在登出时中止出站/语音，`refreshSessionView` 重读状态，不切换全局路由。
- 请求页 `RequestsScreen.tsx:286-298` 在 `loggedIn:false` 时只 `onBack` 关闭自身；`ChatScreen` 等 overlay 仍挂在聊天栈上；如果被顶号时用户停在会话内或设置子页，并不会主动看到 ended 界面。
- 服务端/内核现状（只读核对）：
  - `server/src/auth.ts:260-320`：`handleVerify` 首登即登录；新登录在同一 D1 batch 中吊销该地址全部旧 refresh family、删除该地址全部 push token，并签发 `issued_at` 严格大于该地址既有 token 的 access token；随后 `hub.sessionReplaced(address, accessIssuedAt)` 关闭该地址所有已鉴权 WS（4409，best-effort）。
  - `server/src/mailbox.ts:229-252 / 468-520`：记录 `ws_replacements.replaced_before`，旧 token 的 pending 连接在 auth 时也收 4409；已有连接立即 4409 关闭。
  - `crates/keel-session/src/messaging/ws/supervisor.rs:877-889`：4403/4409 先发 `ws-status.stopped{closeCode}` 再 `end_session()`，不自动重连；`session.rs:358-370` 的 `end_session` 清凭证与解密临时媒体、quarantine、bump epoch，**不清本地消息/媒体/草稿**，但**不锁库**；iOS/Android 壳 `on_session_invalidated` 也不锁库，仅显式登出锁（架构修订要求补上）。
  - 登出是本地行为（`session.rs:277-278` 注释：无 logout 端点；服务端在下一次登录/改密码时吊销）；本机重新登录即可覆盖「其他设备已退出」场景。
- `server/src/config.ts:31`：登录 challenge 限流 10 次/小时（`auth_challenge`，按 IP+address）；客户端已有 `RATE_LIMITED` + `retryAfterMs` 处理语义（`packages/ui/src/sessionAutoLogin.ts` / `i18n.ts` `rateLimit*`）。

### 2.2 问题清单

| # | 级别 | 问题 | 影响 / 根因 |
|---|---|---|---|
| 1 | **P1** | **没有明确主动作** | 只有两行文案；用户只能猜「点右上锁图标再解锁」，且文案不提会让其他设备下线；被顶号后无法直接在本机重新登录/替换 |
| 2 | **P0** | **仅聊天 tab 局部处理，设置与全 App 未拦截** | 设置里 CHECKING 账号卡、会员检查、存储/权限/安全/地址/导出/删除账号等仍可达且语义异常；违反「整个 App 不可用，只保留阻断说明和重新登录入口」 |
| 3 | **P0** | **终态未锁库，本地数据/IPC 仍可访问** | 4409/4403/401 当前 `end_session` 与壳 `on_session_invalidated` 均不锁库；地址、二维码、助记词导出、本地消息、profile/membership、删除账号等 IPC 仍可用，违反 `requirements.md:719` 与失败关闭 |
| 4 | **P1** | **无效入口与残留层仍在** | `+ 新建聊天`、底部设置 tab 可点；会话/请求/弹层可能残留在聊天栈上；从设置子页或会话内被顶号看不到阻断界面 |
| 5 | **P1** | **无确认、无身份验证** | 现状只能通过「锁屏→重新解锁」触发静默自动登录；没有「会让其他设备下线」的明确提示；若改为直接按钮而无身份验证，拿到已解锁设备的人可无需密码反向顶号 |
| 6 | **P0** | **失效态只存在组件内、不持久** | `ended` ref 只活在 `ChatsScreen`；锁屏解锁/重挂载/杀进程冷启动会静默自动登录反顶对方，第三界面无法保持，不满足「重新登录成功后才恢复」 |
| 7 | **P1** | **内核 refresh 401 事件顺序 bug** | refresh 401 未先 `publish_stopped(4401)` 再 `end_session`（且可能多次），存在静默自动重登/状态不一致风险；属架构 P0 修复 |
| 8 | **P2** | **文案与产品口径不一致** | 「已在其他设备登录 / 重新解锁后即可继续使用」突出重新解锁而非替换；用户明确界面名称「已在其它地方登录」；未说明单地址单设备与其他设备已退出场景 |

### 2.3 安全、隐私与本地数据核对

- 失效态下第三界面不显示地址、昵称、头像、会话/消息摘要、会员状态、账号卡或任何其他设备信息；避免肩窥与泄露。
- 遵循既有缓存策略（`docs/tech/cache-cleanup-design.md`、`docs/design/media-ciphertext-storage.md`、`docs/tech/requirements.md:719`）：4403/4409/401 强制结束**不得删除任何本地持久化数据**——本地消息、已收媒体（含已持久密文与未下载元数据行）、草稿、未发送草稿附件均保留；同时按 719 清除解密查看缓存：**必须清除 `received/` 解密显示副本**（专用 received-only 清理）以及内核 temp media/解密查看缓存、quarantine，并清会话凭证与解锁态。强制失效锁库必须走**专用强制失效锁库路径**（Rhea 核对：普通锁库/清理路径会删 drafts + received，属缺陷）：保留 drafts/ 与已收媒体持久密文/元数据/消息，**跳过 drafts 清理，但不能跳过 received 显示副本清理**；锁库阻断读取，重新登录解锁后已持久内容照常可读、已收媒体可再生显示副本。
- 进入第三界面清理 outbox/voice/sync/expiry/扫描态/深链/push 弹层；不擦 vault/本地消息。
- 不在日志/事件中记录密码、助记词、私钥、token、地址全文；复用现有脱敏。
- 本机解锁验证只在本机进行；服务端登录继续用挑战签名 + 现有 `verify`，不新增明文密码传输。

---

## 3. 推荐方案 A：独立全屏「已在其它地方登录」+ 确认/验证 + 自动重新登录

### 3.1 第三界面（全屏，iOS / Android / 桌面同构）

```text
┌──────────────────────────────────────┐
│ K  Keel                              │  ← 品牌，沿用 LockScreen；无 tab/头图/返回
│                                      │
│ 已在其它地方登录                      │  ← 24px/650，--text
│                                      │
│ 同一地址同一时间只能在一台设备上登录。│  ← 14px，--text-body，1.6 行高
│ 此设备已退出登录，你可以在这里重新登录，│
│ 并使其他设备上的登录失效。            │
│                                      │
│ 如非本人操作，可重新登录使其下线。     │  ← 12px，--text-muted
│                                      │
│                                      │
│ [          在本机重新登录          ]  │  ← 唯一主按钮，底部安全区上方；iOS ≥44pt / Android ≥48dp
└──────────────────────────────────────┘
```

- 结构：全屏根门禁，不渲染 AppTabs、不渲染聊天/设置 tab、不渲染锁图标/新建聊天/设置/返回；无遮罩可关闭，无回退到 App 的路径。视觉沿用 LockScreen 的品牌 + 左对齐标题说明 + 底部主按钮体系，背景 `--bg`、主按钮 Signal；深/浅色与中英文一致。
- **直接显示于锁库态**：4409 到达即锁库并置持久失效标记；门禁为无敏感信息静态界面，根门禁直接渲染第三界面而非普通 LockScreen（总架构师 2026-12-21 补录确认），用户始终先看到原因与恢复入口；锁库继续阻断所有本地数据/IPC。
- 标题按用户指定：**「已在其它地方登录」/ "Signed in elsewhere"**（替换旧「已在其他设备登录」）。应用其他文案统一写「其他」；若需规范用字可统一为「其他」，语义不变。
- 不显示：其他设备名称/型号/时间/IP、地址、头像/昵称、会员/账号卡、任何本地会话/消息缓存。
- 页面不自动发起任何网络请求；只展示本地失效态。

### 3.2 确认弹窗与身份验证

点击「在本机重新登录」后先打开**仅确认**弹窗（不直接发登录请求、不在此输入密码）：

```text
┌──────────────────────────────────────┐
│ 重新登录并让其他设备下线？             │  ← 17px/650
│                                      │
│ 继续后，其他设备上的登录会立即失效，   │  ← 12px，--text-muted
│ 本机将恢复使用；其他设备已退出时，     │
│ 本机可直接恢复登录。                  │
│ 继续后需要验证你的密码或生物识别。     │  ← 12px，--text-muted
│                                      │
│ [               继续               ]  │  ← 主按钮，Signal；进入身份验证
│ [               取消               ]  │  ← 次按钮；回第三界面
└──────────────────────────────────────┘
```

点「继续」后进入**验证身份**弹窗，复用既有解锁能力（密码或已启用生物识别，普通解锁策略；生物识别按钮文案按平台为「使用生物识别 / Use Face ID / fingerprint」；仅当 `VaultStatus` 满足 `biometricEnabled && biometric==="available" && strongBiometric && !duressEnabled` 时显示，否则只保留密码）：

```text
┌──────────────────────────────────────┐
│ 验证身份                              │  ← 17px/650
│                                      │
│ 输入密码或使用生物识别，以重新登录并使  │  ← 12px，--text-muted
│ 其他设备下线。                        │
│                                      │
│ 密码                                  │  ← label 12/600
│ ┌──────────────────────────────────┐ │
│ │                                  │ │  ← password input，沿用 LockScreen 规范
│ └──────────────────────────────────┘ │
│ 密码不正确。                          │  ← 错误行（仅失败时，role="alert"）
│                                      │
│ [          解锁并重新登录          ]  │  ← 主按钮，Signal
│ [            使用生物识别          ]  │  ← 次按钮（可用时显示）
│ [              取消                ]  │  ← 次按钮；回第三界面
└──────────────────────────────────────┘
```

- **确认阶段**：标题/正文明确说明单地址单设备与替换后果（覆盖在线与已退出两种场景）；「继续」只进入身份验证，不触发登录；取消 / 遮罩 / 系统返回 / Esc（桌面）只关闭弹窗回到第三界面，不发请求，其他设备不受影响。
- **验证阶段**：仅本机校验保险库密码/生物识别，**不调用登录接口、不影响其他设备**；密码只在本机校验，错误显示「密码不正确。」并清空输入，空密码提交显示「请输入密码。」；生物识别失败/锁定/失效沿用既有错误码与倒计时并回退密码输入；**保留自毁密码走既有 `vault_unlock` 擦除语义**（输入自毁密码 → 擦除 → `uninitialized` 优先进入 Onboarding），不得绕过内核解锁路径；初始焦点在密码输入框，不展示明文密码，不自动纠错/首字母大写，切后台清空密码输入（沿用 `LockScreen.tsx`）；辅助技术有明确 dialog 语义、错误 `role="alert"`、焦点回到密码框。
- **解锁成功即自动登录**：不要求重输助记词/密码，也不再要求点第二次「登录」；第三界面显示「正在重新登录…」并禁用按钮，自动调用既有 `core.sessionLogin()`（challenge→本地签名→verify）。此阶段无取消，单飞锁保证只发一次。
- **成功**：清除持久失效标记、解锁后的回归由正常会话态驱动，以全新挂载恢复 `AppTabs` 到「聊天」根页；不恢复旧 tab/子页/弹窗/输入态；本地消息/媒体/草稿照常可读；本机按正常登录流程重新登记推送。

### 3.3 状态与分支

| 场景 / 事件 | 界面与文案 | 行为与安全规则 |
|---|---|---|
| **进入 4409（被替换）** | 直接全屏第三界面「已在其它地方登录」+ 说明 + 帮助 + 主按钮 | 同时强制锁库 + 置持久失效标记；卸载/替换整个 App 壳（AppTabs、栈、弹层、picker、扫描、网络门禁、文档 modal 等全部关闭/不渲染），只显示门禁；不自动登录、不自动重试 |
| **锁屏后解锁 / 切后台 / 冷启动** | 仍直接显示第三界面（不显示 LockScreen 为先、不挂载 App） | 持久失效标记抑制 `sessionAutoLogin`；解除门禁仅由显式重新登录成功触发；冷启动若离线且仅存旧凭证，门禁照常显示，恢复网络后收到 4409/401 仍进门禁；不显示聊天/设置缓存 |
| **点「在本机重新登录」** | 打开仅确认弹窗 | 焦点进弹窗；尚未发任何登录请求 |
| **确认「继续」** | 始终打开验证身份弹窗（密码/条件可用时生物识别） | **不允许因保险库未锁或锁库竞态直接调 session_login 绕过重验**；若极少数竞态下尚未锁库/锁库失败，壳须先补强制锁库再验证；不要求重输助记词；密码/生物识别按既有解锁策略 |
| **取消 / 遮罩 / 系统返回 / Esc** | 关闭确认或验证弹窗回到第三界面（锁库态） | 无请求；无二次确认；不改变其他设备；验证期间已输密码丢弃；仍保持锁库与 invalidated 标记 |
| **空密码提交** | 验证弹窗内错误「请输入密码。」 | 不解锁、不发请求 |
| **密码错误** | 清空密码；错误「密码不正确。」 | 仅本机解锁失败；不调用登录接口，其他设备不受影响；可重试、改用生物识别或取消；错误文案不泄露细节，不进日志 |
| **生物识别失败 / 锁定 / 失效** | 沿用现有失败/锁定倒计时/失效文案 | 回退密码输入，不绕过密码、不调用登录；沿用既有错误码与倒计时（复用 LockScreen 策略） |
| **验证通过，自动登录中** | 弹窗收起，第三界面主按钮禁用并显示「正在重新登录…」 | 单飞锁只发一次登录；走现有 challenge→本地签名→verify；无取消；切后台请求继续，回前台按最终结果处理；成功后若用户开启了「下次登录（message_expiry_secs=0）」，仅在登录成功后再按既有 NextLogin 清理执行（见 §4 Rhea 对账 F） |
| **成功** | 清除失效标记，挂载正常 App 到「聊天」根页 | 服务端吊销其他设备 refresh family、清 push token、向其他设备 WS 发 4409（若在线）；其他设备转到第三界面并锁库；默认/定时清理设置下本机本地消息/已收媒体/草稿保留；若用户显式开启「下次登录（0）」则仅在成功后执行其既有本机清理（草稿不清） |
| **无网络 / 请求不可达** | 第三界面错误「无法连接网络，请检查网络后重试。」+「重试」 | 不进入 App、不显示 tabs/缓存；其他设备保持原状；不自动重试。**失败后立即用专用强制失效锁库路径重新锁库**（保留数据、置 invalidated 仍在）；点「重试」重新做身份验证（无需再次确认），每次 session_login 前都必须新鲜验证，不能因保险库仍解锁直接登录 |
| **429 限流** | 第三界面「登录尝试过于频繁」+「请在 m:ss 后重试。」；主按钮禁用并显示「m:ss 后可重试」 | 登录失败后先立即重新锁库，倒计时在锁库态第三界面显示；严格使用服务端 `retryAfterMs`，不自行编造等待；倒计时内不自动重试；重开不重置等待；倒计时结束后点重试重新验证 |
| **其他登录失败** | 第三界面通用「重新登录失败，请重试。」 | 不暴露内部错误码；留在第三界面；不回到 App |
| **成功后再收 4409（重复/互踢）** | 回到第三界面，说明下方显示中性提示「刚刚重新登录后，又在其他地方登录。本机不会自动重试。」 | 不自动重试、不弹新模态；主按钮仍可手动再次登录；以服务端权威结果为准，不短暂闪现正常 App |
| **并发/重复点击** | 单飞锁；按钮禁用 | 只发一次登录；若 4409 与成功响应交错，最终状态必须停在第三界面（失败关闭），绝不闪现正常 App 后停留 |
| **其他终态失效（4401 / 4403 / 刷新 401）** | 同一全屏门禁的通用变体：标题「登录已失效 / Session expired」，正文「此设备已退出登录，请重新登录以继续使用。」 | 同样强制锁库 + 置失效标记 + 直接显示门禁；同一确认/验证/重新登录流程；不冒用「已在其它地方登录」标题；是否与 4409 文案统一待定（见 §7） |
| **本地显式登出** | 不触发第三界面 | 保持既有 `sessionLogout`→`lockVault` 流程；不置失效标记、不闪第三界面 |
| **从任意页面被顶号（会话内/设置子页/弹层/扫描）** | 立即切到第三界面 | 关闭/卸载所有 overlay 与 tab 内容；无旧页面残影或可交互残留 |
| **桌面端** | 同一全屏门禁 + 同一流程 | 无左侧栏/只读绕过；Esc 取消确认/验证，Tab 焦点顺序明确，Enter 提交；不参与单会话契约以外的例外 |

### 3.4 文案与 i18n 键

建议在 `i18n.ts` 新增/整理 `sessionEnded` 语义组；旧 `chats.sessionEndedTitle` / `chats.sessionEnded` 的展示被新门禁取代（可移除或保留为兼容别名，由实现批决定）。en 与 zh-Hans 同批：

| 键（建议） | 简体中文 | English |
|---|---|---|
| `sessionEnded.title` | 已在其它地方登录 | Signed in elsewhere |
| `sessionEnded.body` | 同一地址同一时间只能在一台设备上登录。此设备已退出登录，你可以在这里重新登录，并使其他设备上的登录失效。 | This address can stay signed in on one device at a time. This device has been signed out. Sign in again here to sign out the other device. |
| `sessionEnded.help` | 如非本人操作，可重新登录使其下线。 | If this wasn’t you, signing in again will sign them out. |
| `sessionEnded.relogin` | 在本机重新登录 | Sign in on this device |
| `sessionEnded.confirmTitle` | 重新登录并让其他设备下线？ | Sign in here and sign out the other device? |
| `sessionEnded.confirmBody` | 继续后，其他设备上的登录会立即失效，本机将恢复使用；其他设备已退出时，本机可直接恢复登录。 | If you continue, the other device will be signed out immediately and this device will resume. If the other device has already signed out, this device resumes directly. |
| `sessionEnded.confirmVerifyNote` | 继续后需要验证你的密码或生物识别。 | You’ll verify your password or biometrics to continue. |
| `sessionEnded.confirm` | 继续 | Continue |
| `sessionEnded.verifyTitle` | 验证身份 | Verify it’s you |
| `sessionEnded.verifyBody` | 输入密码或使用生物识别，以重新登录并使其他设备下线。 | Enter your password or use biometrics to sign in here and sign out the other device. |
| `sessionEnded.unlock` | 解锁并重新登录 | Unlock and sign in |
| `sessionEnded.useBiometrics` | 使用生物识别 | Use biometrics |
| `sessionEnded.busy` | 正在重新登录… | Signing in… |
| `sessionEnded.retry` | 重试 | Try again |
| `sessionEnded.offline` | 无法连接网络，请检查网络后重试。 | Couldn’t connect. Check your network and try again. |
| `sessionEnded.failed` | 重新登录失败，请重试。 | Couldn’t sign in. Try again. |
| `sessionEnded.again` | 刚刚重新登录后，又在其他地方登录。本机不会自动重试。 | Signed in elsewhere again right after you signed in here. This device won’t retry automatically. |
| `sessionEnded.expiredTitle` | 登录已失效 | Session expired |
| `sessionEnded.expiredBody` | 此设备已退出登录，请重新登录以继续使用。 | This device has been signed out. Sign in again to continue. |

- 复用现有 `lock.passwordLabel` / `lock.passwordPlaceholder`（密码 / Password）、`lock.emptyPassword`（请输入密码。 / Enter your password.）、`lock.wrongPassword`（密码不正确。 / Incorrect password.）、`lock.failed`（出了点问题，请重试。 / Something went wrong. Try again.）、现有生物识别失败/锁定文案、`common`/`t.cancel`（取消 / Cancel）、`chats.rateLimitTitle` / `rateLimitBody` / `rateLimitWait` / `rateLimitRetry`（登录尝试过于频繁 / 请在 m:ss 后重试 / m:ss 后可重试）；`sessionEnded.failed` 可视情况复用 `lock.failed`，由实现批统一。
- 不在文案中写「重新解锁后即可继续使用」；不再提及其他设备名称/位置/时间/IP。
- 生物识别可用性（总架构师最终拍板）：第三界面验证复用普通解锁策略——**密码，或已启用的生物识别**；仅当 `VaultStatus` 满足 `biometricEnabled && biometric==="available" && strongBiometric && !duressEnabled` 时显示「使用生物识别 / Use Face ID / fingerprint」入口，否则仅保留密码。它不属于 Auto-lock 硬锁 `mode`，由 `sessionInvalidated` 状态驱动解锁 UI；不发射 `app-locked`、不新增 `VaultLockReason`、不改契约。生物识别失败/锁定/失效回退密码并沿用既有错误码与倒计时；自毁密码开启时 `duressEnabled=true` 自然不显示生物识别入口；**保留 duress 密码走既有 `vault_unlock` 擦除语义（自毁密码解锁→擦除→`uninitialized` 优先）**，不得绕过内核解锁路径。
- 英文标题使用 "Signed in elsewhere" 与用户「已在其它地方登录」对齐（并覆盖手机/桌面等不同位置）。

### 3.5 设置页与全 App 隔离规则

- **全局路由门禁（总架构师拍板 A，2026-12-21 补录确认）**：根优先级唯一为 `vault=uninitialized→Onboarding`（无身份；擦除/重建会清失效标记） > **`sessionInvalidated→独立全屏 SessionEndedScreen`（含保险库已锁态，优先于普通 `locked`）** > `locked→LockScreen`（普通硬锁/主动登出后的锁屏） > `terms/TermsGate/AppTabs`。会话失效态下**直接渲染第三界面，绝不先显示 LockScreen、不挂载 AppTabs**；验证步骤只在第三界面内嵌触发，解锁成功后也不提前挂载 App。ChatScreen/ChatsScreen/Requests/NewChat/设置根页与所有子页（账号、会员、安全、存储、权限、外观、黑名单、关于、演示等）以及扫描/媒体查看器/文档/弹层全部不存在。共享 UI 以全局 `sessionInvalidated` 单源驱动，移除 `ChatsScreen` 局部 ended 双源。
- **触发**：`ws-status` stopped 4401/4403/4409 及非主动登出 `session-updated`；进入时清 outbox/voice/sync/expiry/扫描态/深链/push 弹层，**不擦 vault/本地消息**；深链目前 no-op stub，push-wake 仅 Chats 的路径未来须过门禁；扫码/网络弹窗/推送强提示等 overlay 在 invalidated 时关闭/不渲染。
- **不可访问的本地缓存与 IPC 门控**：聊天列表、消息、联系人、头像昵称、地址、会员/账号状态一律不渲染；不保留可被返回键/深链恢复的 tab 栈。隐藏不等于删除：**本地持久化数据保留**（消息、已收媒体、草稿）；强制失效锁库走专用路径：保留 drafts/ 与已收媒体持久密文/消息，跳过 drafts 清理，但必须执行 received-only 清理删除 `received/` 解密显示副本，并清 temp/view cache、quarantine；除白名单（§4 Rhea 对账 E）外的本地命令由壳/内核以 invalidated 门禁拒绝（不依赖 `ensure_unlocked()` 单点；`settings_get/update`、`cache_stats/clear` 锁库态本可读写，必须额外拒绝，membership store 不读/无 StoreKit 商品查询）；临时 UI 与内存/临时缓存按既有结束策略处理（`end_session` 清解密临时媒体；出站队列中止、语音播放停止沿用既有 session-updated 处理）。
- **恢复**：重新登录成功并清除失效标记后以全新挂载进入正常 App（落在「聊天」根页；设置回到根页），不恢复旧子页/弹窗/输入态；本地持久化数据照常可读（显式开启「下次登录」设置时仅在成功后按该设置清理本机消息/已收媒体，草稿保留）；推送登记按正常登录流程重新注册。
- **失败关闭**：任何解锁失败/取消/网络异常/限流/状态不明都不会解除门禁；只有本机解锁验证通过 + 服务端登录成功 + 会话态恢复为已登录 + 清除失效标记，才挂载 App。门禁状态不依赖服务端在线才能显示。

### 3.6 设备策略与跨端边界

- **不做设备列表**：`requirements.md §1.5` 已冻结首期单设备——一个身份只允许一个活动设备；登录即替换旧设备。现有服务端 `verify` 已实现吊销旧 refresh family + 清 push token + 4409 关旧 WS。无需新增设备 ID、在线状态查询、逐个踢出 API 或「当前在线设备」信息；也不向用户暴露设备信息（隐私与防胁迫）。
- **其他设备在线/已退出/离线**：本机流程完全一致，不检测对方是否在线；登录成功即签发严格更大 `issued_at` 的新 token、吊销全部旧 refresh family；旧设备下次刷新/建连收到 401/4409 并进入自身第三界面。
- **iOS / Android**：共享 UI 同一组件与状态机；主按钮/弹窗按钮热区 iOS ≥44pt、Android ≥48dp；系统返回键在第三界面不返回 App（可退出应用或保持页面，与 LockScreen 一致），在确认/验证弹窗内等价于取消；键盘弹出时验证弹窗可滚动不被遮挡；沿用 375×812 / 390×844；壳双端同步强制锁库与持久失效标记。
- **桌面端**：同一全屏门禁，无左侧栏/聊天/设置内容；键盘 Esc 关闭确认/验证弹窗，Tab 焦点顺序明确，Enter 提交；不提供只读绕过（如产品未来把桌面定为只读查看器，需另行评审其是否参与单会话登录，当前按同一平台契约处理）。
- **推送到其他设备**：登录成功时服务端同批清除该地址全部 `push_tokens`，被替换设备不再收到推送；本机按正常登录后流程重新登记。

---

## 4. 架构与安全联合结论（总架构师终稿，2026-12-21）

> 以下合并总架构师 4409 方案修订终稿与 UX 流程补录；设计稿据此出图，待用户确认排期。

1. **强制锁库（P0，最终口径）**：依据 `requirements.md:719`（`docs/tech/requirements.md:719`），4409/4403/401 强制结束只清会话凭证、解锁态、解密查看缓存与 received 显示副本，**不得删除任何本地持久化数据（消息、已收媒体、草稿、未下载对象元数据行均保留）**；同时**必须锁保险库**（现状未锁为缺口）。强制失效锁库为**专用路径**（Rhea 核对冲突 2）：保留 drafts/ 与已收媒体持久密文/元数据/消息，**跳过 drafts 清理**，但必须执行 **received-only 清理**删除 `received/` 解密显示副本，并由内核锁钩子清 temp media/解密查看缓存、quarantine；**不发射 `app-locked` 事件、不新增 `VaultLockReason` 契约**。锁库后壳所有本地命令除 §4.11 E 白名单外不可达（数据/设置/缓存一律门控拒绝，不单靠 `ensure_unlocked()`）。实现注意不能在 `TauriMessagingSink::emit` 内同步锁 messaging/碰 DB：终态 stopped 事件先同步记录 + 置立即 fail-closed 标志（禁止自动登录/挂载 App），emit 返回后异步投递锁库任务；仅带终态码 `loggedIn:false` 才强制锁库；iOS/Android 双端同步；与 0.3.47 脏文件 `core.rs` 冲突，须待 0.3.47 提交后落。
2. **第三界面（UX 定稿，拍板 A）**：独立全屏静态无敏感数据，**在锁库态直接显示，不先显示 LockScreen**（`sessionInvalidated` 优先于普通 `locked`）；标题「已在其它地方登录」+ 说明 + 唯一按钮「在本机重新登录」；点击后确认弹层（告知会退出其他设备）→ 复用既有解锁流程本地认证（密码或已启用生物识别，普通解锁策略，见 §4.11 G）→ 解锁成功后自动调用既有 `core.sessionLogin()`（不要求重输助记词/密码，无需再点一次）→ 成功才清状态恢复 `AppTabs`；取消/解锁失败/NETWORK/429/AUTH_FAILED 留第三界面锁库态可重试/倒计时；**任何情况下 session_login 前都必须完成本次身份验证**——确认后若保险库尚未锁（4409 竞态/锁库任务未完成）先强制完成锁库再走解锁（密码/生物识别），禁止因保险库仍解锁直接 `session_login`；解锁→`session_login` 失败后立即重新锁库，重试重新验证（429 可在锁库态显示倒计时）；未点按钮不得静默 auto-login，移除/绕开 `ChatsScreen` 自动登录。
3. **必须持久化 invalidated 标记（P0）**：客户端本地非敏感、按账号/地址哈希绑定，**必须落在壳/内核持久设置存储或等价原生存储，禁止只放 React 内存 / WebView localStorage**；在壳/内核终态事件点同步落盘，UI 启动/解锁时 hydration；冷启动锁库态也必须可读，以便挂 `AppTabs` 前检查并直接显示第三界面。置位=终态会话失效 4409/4403/401（仅终态码，区分手动登出/擦除/普通锁库）；清除=显式重新登录成功/主动退出/擦除重建或新建 vault；读取/写入失败必须失败关闭（保持锁库、禁止自动登录与挂载 App）；显式登出仍 `sessionLogout`→`lockVault`，不置标记、不闪第三界面；现有「ended 不持久化」测试更新。
4. **服务端/协议零改动**：复用现有单会话 verify，无需新增服务端接口/设备标识/会话列表/强制登出协议；重新登录本身再次走现有 `verify` 替换其他设备（吊销旧 refresh family、清 push token、关旧 WS 4409）。服务端 P1 加固：verify 吊销旧 access + `issued_at` 原子单调；端到端删号/410 与 4409 测试。
5. **根门禁与卸载（拍板 A 唯一口径）**：`KeelApp` 根门禁优先级唯一为 **`uninitialized→Onboarding` > `sessionInvalidated→独立全屏 SessionEndedScreen`（含锁库态，优先于普通 `locked`） > `locked→LockScreen`（普通硬锁/主动登出） > `terms/TermsGate/AppTabs`**；进入第三界面时 `AppTabs` 不挂载（设置等整体卸载，无需逐页重写）；共享 UI 全局 `sessionInvalidated` 单源/第三界面/卸载 `AppTabs`/清根部 overlay/移除 Chats 局部双源；扫码/网络弹窗/推送强提示等 overlay 在 invalidated 时关闭/不渲染；Android 同源。
6. **触发与内核顺序 bug**：`ws-status` stopped 4401/4403/4409 及非主动登出 `session-updated`；进入时清 outbox/voice/sync/expiry 运行态/扫描态/深链/push 弹层，**不擦 vault/本地消息/已收媒体/草稿**；必须修既有内核事件顺序 bug：refresh 401 先 `publish_stopped(4401)` 再 `end_session` 且恰一次（覆盖 `refresh_inner`、WS `access_token_for_ws`、HTTP authorized_json/raw 业务 401 同路径，supervisor 不重复 publish/end，`require_network` 失败不伪造 4401），防静默自动重登反顶对方。
7. **并发/重复顶号/竞态**：`session_login` 已有 `refresh_guard`/`session_epoch` 保护，旧刷新/旧登录不能覆盖强制结束；UI 侧单飞锁 + 最终以服务端权威结果为准；若第二次 4409 与本次登录成功交错，不得挂载正常 App（或挂载后立即被内核 4409 结束并回到门禁，绝不停留在半恢复状态）。重复被顶不自动重试。
8. **失败关闭与数据口径**：4409/4403/4401 结束事件必须先于任何 UI 渲染切换门禁；不删除本地持久化数据（消息、已收媒体、草稿保留），专用强制失效锁库保留 drafts/ 与已收媒体持久密文/消息、跳过 drafts 清理，但必须清 `received/` 解密显示副本、temp/view cache、quarantine 与会话凭证/解锁态/运行态；强制失效锁库不得触发 NextLogin(0) 清理（见 §4.11 F）；门禁状态不依赖服务端在线才能显示；未读到/写入持久标记时 fail closed。
9. **优先级与时机**：P0——内核 401 顺序修复 + 全局第三界面 + 壳双端强制锁库 + 持久化 invalidated 标记与解锁→`session_login`；P1——服务端加固 + 端到端删号/410 与 4409 测试。影响范围：`packages/ui`、`keel-session`、server auth、`docs`；不改契约/设置会员功能代码。**实现需等 0.3.47 提交后与脏文件隔离**（`core.rs`、`membershipState.ts` 等）。
10. **待确认点**：仅剩用户确认 Q1–Q3 与实现排期；是否统一 4401 文案（架构不建议改契约，4401/4403 保留通用「登录已失效」变体）；实现时机待 0.3.47 提交后。根优先级、锁库路径、持久标记、IPC 白名单、NextLogin(0)、验证与生物识别均已有最终口径（见 §4.11）。
11. **Rhea 核对最终口径（2026-12-21，总架构师已拍板定稿）**：
    - **A 根优先级（已拍板）**：总架构师补录与消息均定为 A —— 终态到达即锁库 + 置持久 invalidated，根门禁**直接渲染第三界面（含锁库态，不先 LockScreen）**；验证内嵌在第三界面；本稿 §3.5/§4.5 已删除旧 `locked→LockScreen > … > sessionInvalidated` 表述，全文统一为 `uninitialized > sessionInvalidated > locked > terms/AppTabs`。
    - **B 保留草稿/已收媒体**：按 `requirements.md:719` / `docs/tech/requirements.md:719`，强制结束只清会话凭证、解锁态、解密查看缓存与 received 显示副本；本地消息、已收媒体（密文持久副本 + 未下载元数据行）、草稿全部保留；强制锁库必须走**专用强制失效锁库路径**：保留 drafts/ 与已收媒体持久密文/元数据/消息，**跳过会删 drafts 的普通清理**；但必须执行 received-only 清理删除 `received/` 解密显示副本，并由内核锁钩子清 temp media/解密查看缓存、quarantine；**不发射 `app-locked`、不加 `VaultLockReason` 契约**；普通手动锁定/主动登出保持各自既有行为。
    - **C 异步锁库与终态判定**：不可在 `TauriMessagingSink::emit` 同步锁 messaging/碰 DB；终态 stopped 先同步记录 event/立即 fail-closed 标志（置 invalidated pending、阻止 autoLogin 与挂载 App），emit 返回后异步投递强制锁库；仅带终态码 `loggedIn:false`（4401/4403/4409）触发；非终态普通登出/主动登出不触发第三界面。
    - **D 持久化标记**：壳/内核原生持久存储（如 settings store / 独立非敏感 JSON，**非 localStorage/非仅 React 内存**），按账号或地址哈希绑定，写入原子且失败关闭；UI 冷启动/解锁 hydration，锁库态可读；置位/清除时机见 §4.3；持久化记录不得含地址明文/令牌/消息内容。
    - **E 锁库后 IPC 白名单/门控（最终口径）**：`ensure_unlocked()` 不足以保证全拒绝——`settings_get/update`、`cache_stats/clear` 在锁库态本可读写。按总架构师拍板，invalidated 期间除**解锁/登录/status/network_probe 等最小白名单**外本地命令一律失败关闭；在壳双端（及内核可及处）加**显式命令门控**：白名单仅 `vault_status`、`session_status`、`terms_status`、`network_probe`、读取持久 invalidated 标记、版本等最小非敏感状态，以及确认后的 `vault_unlock`/`vault_unlock_biometric`、解锁成功后的 `session_login`（singleFlight）；**拒绝**所有内容/数据/配置/缓存/导出/删号/购买命令（`settings_get/update`、`cache_stats/clear`、消息/媒体/联系人/profile/address/QR/export/account_delete/membership/purchase/restore/StoreKit 商品查询等），返回统一失败关闭错误（由实现批定错误码）；UI 不渲染设置/会员/缓存页、不出现任何此类入口，不调用这些命令；membership store 清 cache 并停止读取。零协议改动。
    - **F NextLogin(0) 解锁即清消息**：`message_expiry_secs==Some(0)` 是用户显式选择的「下次登录」本地保留设置（每次打开 App 或重新登录并解锁后清本机消息/图片/语音，会话列表保留，草稿不在清理范围；`run_login_boundary_cleanup` 只清 messages/media_objects）。**4409 到达、强制锁库、第三界面显示、解锁验证、冷启动重开均不得触发该清理**；仅当用户显式重新登录成功（`session_login` 成功）后，才按既有 NextLogin 逻辑执行一次；未成功/取消/失败保持数据原样以符合 719。测试需覆盖 4409→锁库→解锁验证→重登成功前数据仍在、成功后按 0 清理、取消/失败不清理；若架构最终选择 4409 重登不触发下次登录清理，则在实现前另行确认（当前建议延后到成功）。
    - **G 验证与生物识别（最终口径）**：按钮 → 确认 → 复用解锁验证（**密码或已启用生物识别，普通解锁策略**）→ 自动 `session_login`；验证必须每次在 `session_login` 前新鲜完成——确认后若保险库尚未锁（4409 竞态/锁库任务未完成）先强制完成锁库，再走解锁；禁止因保险库仍解锁直接 `session_login`。UI 按 `VaultStatus` 判定 `biometricEnabled && biometric==="available" && strongBiometric && !duressEnabled`，满足时显示「使用生物识别 / Use Face ID / fingerprint」入口，否则仅密码（复用现有 `vaultUnlockBiometric`/`vaultUnlock` API）；**不依赖 LockScreen hard mode、不新增 `VaultLockReason`、不发射 `app-locked`**，第三界面由 `sessionInvalidated` 状态驱动。生物识别失败/锁定/失效回退密码并沿用既有错误码与倒计时；**保留 duress 密码走既有 `vault_unlock` 擦除语义（自毁密码解锁→擦除→`uninitialized` 优先）**，不得绕过内核解锁路径；自毁密码开启时 `duressEnabled=true` 自然不显示生物识别。解锁取消/失败留第三界面锁库态；解锁→`session_login` 失败（NETWORK/RATE_LIMITED/AUTH_FAILED/INTERNAL）立即重新锁库、回第三界面，重试重新验证（429 可在锁库态显示倒计时）。

---

## 5. 影响范围与测试点

### 5.1 涉及文件（确认后落地，本轮不改）

- `packages/ui/src/KeelApp.tsx` / `AppTabs.tsx`：App 级会话失效门禁与路由替换；命中时只渲染第三界面，不挂载 AppTabs/子页，清理根部 overlay。
- 新增 `packages/ui/src/SessionEndedScreen.tsx`（命名待实现批）：第三界面 + 确认/身份验证弹窗 + 解锁后自动登录、验证/登录状态机与错误/限流展示。
- `packages/ui/src/ChatsScreen.tsx`：移除/收编本地 `phase === "ended"` 空状态与 `ended` ref（由全局门禁接管），保留非失效的 loading/error/rate-limit 逻辑。
- `packages/ui/src/sessionState.ts` / `sessionAutoLogin.ts`：全局 `sessionInvalidated` 状态、原因（replaced/expired）与自动登录抑制；解除门禁仅由显式重新登录成功触发。
- `packages/ui/src/LockScreen.tsx`：复用密码输入/错误文案/安全清空规范与既有解锁能力（密码/生物识别），按架构结论接入验证步骤。
- `packages/ui/src/i18n.ts`：新增 `sessionEnded.*` en/zh-Hans 文案（§3.4）；旧 `chats.sessionEndedTitle/Body` 清理或保留兼容。
- `packages/ui/src/styles.css`（或独立样式）：第三界面全屏布局、确认/验证弹窗、手指热区、焦点；深浅色 token。
- 内核/壳（架构 P0）：`crates/keel-session`（401 顺序修复、`invalidated` 持久化与状态暴露、解锁→`session_login` 衔接）、`client/ios` / `client/android` 双端强制锁库与持久标记（与 0.3.47 脏文件隔离，待提交后落）。
- 服务端 P1：`server/src/auth.ts` verify 吊销旧 access + `issued_at` 原子单调与相关测试；主交互不改 `/v1/auth/*`、WS 4409 契约、会员/支付/推送协议、设备列表（无）。

### 5.2 测试点（设计与验收）

- **第三界面全局拦截**：在聊天根页、会话页、请求页、新建聊天、设置根页/账号/会员/安全/存储/权限/外观/黑名单/关于子页、任何弹层/媒体查看器/扫描时收到 4409，立即只显示第三界面；无 tab/返回可回到原页面；无本地缓存内容泄露。
- **强制锁库**：4409/4403/401 后本地 IPC 全部 `VAULT_LOCKED`；地址/二维码/导出助记词/本地消息/profile/membership/删除账号不可读；本地持久化密文保留；普通锁屏/主动登出不受影响。
- **门禁文案/布局**：中英文、深/浅色、375/390；标题「已在其它地方登录」；主按钮热区 iOS 44 / Android 48；无地址/设备信息；标题字号/对比度/焦点顺序。
- **正常重新登录**：点主按钮→确认弹窗（无密码输入）→继续→密码/生物识别验证→解锁成功后自动登录（无需第二次点击）→成功恢复到聊天根页；原有本地消息/草稿可读；其他设备收到 4409 并进入自身第三界面并锁库（若在线）；服务端旧 refresh family 失效、push token 清除。
- **其他设备已退出/离线**：本机点击重新登录仍成功；旧设备不因在线状态不同而出现特殊分支或错误。
- **取消/空密码/密码错误/生物识别失败**：取消/遮罩/返回/Esc 仅关确认或验证弹窗留第三界面；空密码提示；密码错误清空输入、显示「密码不正确。」、不发登录请求、其他设备不受影响、可重试/取消；生物识别失败回退密码。
- **失败分支**：无网络→第三界面「无法连接网络，请检查网络后重试。」+重试；429→服务端等待倒计时、主按钮禁用且不自动重试；其他失败→通用失败文案；均不解除门禁、不显示 tabs。
- **重复被顶/并发**：成功重登后再次 4409 → 回到第三界面显示中性提示、不自动重试；连点/重复请求只发一次；4409 与成功交错最终停在第三界面（失败关闭），不闪现正常 App 后停留。
- **持久化/后台/冷启动**：失效态跨锁屏解锁、杀进程冷启动仍停在第三界面，不静默自动登录；后台切回保持门禁；冷启动在线时收到 4409/401 立即转门禁；离线时门禁正常展示、点重登录报网络错误；显式主动登出不置标记、不闪第三界面。
- **隔离与数据保留**：设置及缓存页面不可达；门禁期间本地消息、媒体、草稿保留；临时解密媒体/outbox/语音等按既有结束逻辑处理；恢复后正常。
- **锁库强制性与 IPC 门控**：4409/4403/401 后专用强制失效锁库保留草稿与已收媒体（含未下载元数据行）；`settings_get/update`、`cache_stats/clear`、消息/媒体/profile/address/导出/删号/会员/购买/StoreKit 查询等非白名单命令均被拒绝；白名单仅状态/网络探测/持久标记读取 + 确认后解锁 + 成功解锁后 `session_login`；未锁/竞态/未验证时不能调 `session_login`；锁库失败或标记读写失败 fail closed。
- **持久 invalidated 标记**：落壳/内核原生存储（非 localStorage），按账号/哈希绑定，冷启动锁库态可读；4409/4403/401 置位并跨杀进程/锁屏/后台保持；成功重登/主动退出/擦除清除；读取/写入失败不挂载 App、不自动登录。
- **NextLogin(0) 行为**：设置「下次登录」后，4409 到达/锁库/解锁验证/冷启动均不清消息与已收媒体；只有显式重登成功后才按该设置清理消息/图片/语音（草稿保留）；取消/验证失败/登录失败数据保持。
- **失败后重锁库与重试**：NETWORK/429/AUTH_FAILED/INTERNAL 后立即重新锁库、保留数据；重试前重新验证身份；429 倒计时期间禁用主按钮且不自动重试。
- **边界/回归**：本地显式登出不进入第三界面；4401/4403/刷新 401 使用通用会话失效变体；正常冷启动/解锁自动登录（未失效）不回归；推送/会员/权限/设置既有流程不回归；`sessionAutoLogin.test.ts`（更新以断言失效态不自动登录与持久标记）、`ChatsScreen` 相关测试（ended 空状态移除/迁移）、`connection.test.ts` 4409 终态、`chatsEdgeStates` / `contrast` 等按新门禁更新；内核 `a_4409_close_logs_out_and_never_reconnects`、401 顺序与新增持久失效态/显式重登测试；服务端 `ws-rules` 顶号 4409 / token 吊销测试保持。

### 5.3 Rhea 落地点交接备注（不改实现，供实现批核对）

- **生物识别严格条件**：仅 `biometricEnabled === true && biometric === "available" && strongBiometric === true && duressEnabled === false` 时显示「使用生物识别 / Use Face ID / fingerprint」入口，否则仅密码；与软锁条件一致，不经 LockScreen 硬锁 `mode`、不新增 `VaultLockReason`、不发射 `app-locked`、不改契约。生物识别失败/锁定/失效回退密码并沿用既有错误码与倒计时；自毁密码走既有 `vault_unlock` 擦除语义（→`uninitialized` 优先），不得绕过内核解锁路径；自毁密码开启时不显示生物识别。
- **持久 marker 路径与安全**：iOS `<data_dir>/secure/session-invalidated.v1.json`；Android `<data_dir>/session-invalidated.v1.json`。原子写（临时文件 + 同步 + rename 等原子替换）、最小权限；内容为非敏感、按账号/哈希绑定，不含地址明文/令牌/消息。读取/解析/写入失败 fail closed（保持锁库、禁止自动登录与挂载 App）；锁屏/重启不清，仅成功重登/主动登出/擦除/新 vault 清。
- **冷启动不改 IPC 的水合方式**：壳在 boot/解锁前读取 marker，若存在则由壳重放既有 `ws-status stopped` 终态事件驱动共享 UI 进入第三界面（不新增 IPC/契约），并保证在挂 `AppTabs` 前完成 hydration；Offline/冷启动也直接显示第三界面，不显示旧 App 缓存。
- **命令白名单补充基础设施**：除 `vault_status`/`session_status`/`terms_status`/`network_probe`、marker 读取、确认后 `vault_unlock`/`vault_unlock_biometric`、解锁成功后 `session_login` 外，白名单包含必要的基础设施命令 **`network_enable`、`app_state_replay`、onboarding 基础设施**（不开放内容/数据/配置/缓存/导出/删号/购买）；`settings_get/update`、`cache_stats/clear`、membership/purchase/restore/StoreKit 查询等仍一律拒绝，UI 不出现入口。
- **NextLogin(0) deferred cleanup**：仅当 `session_login` 成功后再调度既有 NextLogin 本机消息/图片/语音清理（草稿保留）；清理失败不得回滚登录结果、不得关闭 DB，按 deferred cleanup 重试/延后；iOS 的 next-login WebView 清理同口径——只在显式重登成功后执行，4409/锁库/解锁验证/冷启动均不触发。
- **refresh401 三链统一**：`refresh_inner` 401、WS `access_token_for_ws`、HTTP `authorized_json`/`raw` 业务 401 走同一路径——先 `publish_stopped(4401)` 且恰一次，再 `end_session`；`supervisor` 三处识别已发布终态，不重复 publish/end、不自动重连；保留本地持久化数据与草稿（按 received-only 清理显示副本），覆盖旧 epoch/事件顺序/无重连/数据保留测试；`require_network` 失败不得伪造 4401；legacy/地址不匹配/过期仅 clear token 返回 `AuthFailed` 口径实现批按既有契约确认。

---

## 6. 方案对比

### 方案 A（推荐，设计与架构已对齐）：独立全屏第三界面 + 确认 + 身份验证 + 解锁后自动登录

- 4409 驱动全 App 门禁并强制锁库 + 置持久失效标记；整个 App 不可用，只保留说明与「在本机重新登录」。
- 点击后确认弹窗说明替换后果 → 复用既有解锁验证（密码/生物识别）→ 解锁成功自动走既有 `session_login`/verify 替换其他设备。
- 优点：完全满足用户「独立第三界面、整个 App 不可用」；设置/缓存/IPC 彻底隔离；页面不误触；已解锁设备被他人持有时仍需身份验证；跨冷启动不反顶；端到端复用现有单会话服务端机制，协议零改动。
- 代价：内核/壳需要强制锁库、持久失效标记与 401 顺序修复；全局门禁与卸载 AppTabs；比微信一键登录多一步确认/解锁（安全必需）。

### 方案 B（最小改）：聊天 tab 内加按钮 + 隐藏设置

- 保留现有聊天 tab 内空状态，只补「在本机重新登录」按钮并隐藏/禁用新建聊天、锁图标与设置 tab。
- 缺点：与用户「独立第三个界面、不留在聊天或设置 tab」冲突；若用户正在会话/设置子页或弹层中，不保证覆盖；设置页整体隔离与锁库仍需额外处理；不推荐。

### 方案 C（最快）：确认后直接登录（不验身份）

- 主按钮只弹确认，确认后利用已解锁 vault 直接调用 `session_login`，省去身份验证。
- 优点：更接近微信的一键反踢体验；改动较小。
- 缺点：与架构强制锁库 + 复用既有解锁流程冲突；任何人拿到设备即可无需验证把账号反踢回来并恢复收发消息，安全上不推荐；仅在用户明确要求并接受风险、重新评审锁库策略时考虑。

### 方案 D：设备列表（名称/在线状态/逐个下线）

- 增加服务端设备注册表、设备标识、在线查询与逐个 kick 接口。
- 缺点：超出首期单设备模型，需服务端/协议改动与隐私评审；单会话下无必要；不推荐。

---

## 7. 待用户确认点（2026-12-21）

| 编号 | 问题 | 推荐 | 备选 |
|---|---|---|---|
| **Q1 结构** | 被顶号/会话失效后是否切到独立全屏第三界面、整个 App 不可用（同时强制锁库、卸载 tabs/设置/缓存）？ | 是：只保留阻断说明与「在本机重新登录」，隐藏所有 tab/子页/缓存；4409/其他终态失效共用门禁（4409 标题「已在其它地方登录」，其他用「登录已失效」） | 仅在聊天 tab 内加按钮（不推荐） |
| **Q2 身份验证** | 重新登录前是否按「确认 → 本机解锁验证（密码或已启用生物识别，普通解锁策略）→ 解锁成功自动重新登录」执行？ | **是**：确认弹窗说明会让其他设备下线（不输入密码）→ 验证身份（每次登录前必须新鲜验证，错误提示「密码不正确。」等）→ 解锁成功自动走既有登录，无需再点一次；失败后重新锁库，重试重新验证；生物识别按既有已启用条件显示 | 仅确认不做验证（需放弃强制锁库，更快但安全较弱） |
| **Q3 文案与范围** | 标题/正文/按钮/确认与验证弹窗文案及「不做设备列表」口径？ | 标题「已在其它地方登录」；按钮「在本机重新登录」；确认弹窗「重新登录并让其他设备下线？」+「继续/取消」；验证弹窗「验证身份」+「解锁并重新登录」/「使用生物识别」（可用时）/「取消」；不做设备列表、不显示对方设备信息，仅单会话顶号替换 | 调整文案或标题用「其他」规范字；若需设备列表另行立新项 |

> **待定项（不阻塞本轮设计）**：4401/4403 是否与 4409 统一标题文案（架构建议不改契约，保留「登录已失效」通用变体）；实现时机须等 0.3.47 提交后与脏文件隔离。确认并收到用户意见后：更新 `ui.md` / `prototype.md` 等设计基线并出具共享 UI/内核交接清单；本轮不改代码、不操作设备、不触碰冻结工作区。
