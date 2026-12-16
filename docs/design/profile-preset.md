# 资料功能设计（昵称 / 头像 / 本地备注）

> 2026-12-14，设计稿 **v3.1**：已并入 david 复核的两处施工歧义与措辞修正。依据 [profile-preset.md](../product/profile-preset.md)（已拍板）。只定设计，不含实现代码。

## 0. 结论速览

| 分歧点 | 结论 |
|---|---|
| 昵称位置 | 加密内层 payload（`{t:1\|2\|3, b?, n?, a?}`），不走外层头；解析 API 需扩展以保留未知键 |
| 头像选择 | 内层带 `a`（池 id）；接收端按 `sent_at` 序写 `peer_profiles` |
| 长度与校验 | 内核权威：trim 后 1–24 个 Unicode scalar；Cf 仅允许 ZWJ 与变体选择符 |
| 清除语义 | 缺省=不改，显式 `null`=清除；备注空串或 `null` 删行 |
| 素材进包 | 共享 UI `import.meta.glob`，两端各自构建时解析；id/名称一律以 `manifest.json` 为准 |
| 默认头像 | 内核派生，固定 `AVATAR_POOL_SIZE = 144`；DTO 暴露 `effectiveAvatarId` + `avatarSource`；缺图只在渲染层占位 |
| 本地备注 | 内核 SQLite `contact_notes`，v8 迁移，仅本机 |

## 1. 昵称进信封

**位置：加密内层。** 外层头 `ALLOWED_HEADER_KEYS`（`server/src/messages.ts:103-189`）拒绝未知字段；内层 `parse_inner`（`crates/keel-core/src/envelope.rs:531`）按 key 取字段、忽略未知键。新增内层 `n`（昵称）与 `a`（头像 id）：旧端安全忽略，服务端不解析内层、零改动，不升 suite/`CONTRACT_VERSION`。

**体积（按 bob 核实）：** `PAD_BLOCK = 256`（`envelope.rs:35`），不是 16。昵称+头像最坏约 100 字节，通常仍落在同一 256 块；跨块时密文直接 +256 字节。4 KiB 首条预算按此计入。

**解析 API 改动与零化（P1-b，v3.1）：** 采用 `parse_inner_with_meta()` 返回 `ParsedInner { payload: InnerPayload, profile: Option<ProfileFields> }`；text 帧从内层取 `n/a`，**media 帧同样把 `n/a` 抽取到 `ParsedInner.profile`，`MediaInner` 结构不变**；**10 处 `InnerPayload` match 全部不改**（`rows.rs:65/79`、`messages.rs:590/607`、`stage_tests.rs:411/522`、`envelope.rs:450/554/1008/1023`），只新增解析函数与入站调用点切换。**零化**：`ParsedInner` 与 `ProfileFields` 实现 `Zeroize`，错误路径与析构时清掉昵称内存，与现有「解密内容全零化」纪律一致（`envelope.rs:395-413`、`parse_inner` 的 `ZeroizedValue`）。

**携带与更新：**

- 用户主动发送的 text/media 带 `n`（已设置）与 `a`（已选择）；控制帧不带。
- 每条都带；昵称以**发送时刻**的 `profile` 值为准，入队不定稿；发送前对读出的 `n/a` 再做一次清洗（P2-10）。
- 接收端解密后抽取 `n/a`，在入站事务内 upsert `peer_profiles`，**仅当 `excluded.updated_at > peer_profiles.updated_at`** 时更新；`updated_at` 取消息 `sent_at`（P1-2），乱序/重放不覆盖新值。
- **入站为「快照」语义（2026-12-14 实施口径）**：每条 text/media 的 `n/a` 代表发送时刻的完整资料；缺省、非法昵称、`a ≥ AVATAR_POOL_SIZE` 都按「未设置」处理并清除已存值，头像回退派生。这与 `profile_set` 的「缺省=不改」wire 语义不同：资料清除靠对端后续消息自然传播。将来若需混版兼容旧客户端，须改为「键存在且合法才更新」并为清除引入显式 CBOR null。
- 不新增事件，沿用 `message-received` 刷新。`sent_at` 由发送端提供、属 best-effort；对端只用它排序 `peer_profiles.updated_at`，不据此做任何安全判定。

**校验（内核权威）：** trim 后 1–24 个 Unicode scalar；拒绝 C0/C1、换行/行分隔、双向控制符；**Cf 仅允许 U+200D（ZWJ）**，另允许变体选择符 U+FE00–FE0F、U+E0100–E01EF，其余 Cf 拒绝（P1-3）；至少一个非空白；不强制 NFC；UTF-8 原样存储。位置：`profile_set`、`message_send` 发送前、入站抽取时；UI 镜像；服务端不校验。

**首条请求 4 KiB（P1-1，v3.1）：** 服务端首条请求 ct 上限 4 KiB（`server/src/config.ts:74`）。**4 KiB 只作用于「关系非 accepted 且本机尚无 outbound」的首条请求**；accepted 会话仍 15 KiB。内核在发送前构造 inner 后直接判定，不写静态公式：

```
ceil256(2 + inner_len) + 16 ≤ 4096   ⇔   padded ≤ 3840   ⇔   inner ≤ 3838
```

超限返回 `INVALID_INPUT`，文案通过 `CommandError.message` 透传「消息过长，请缩短后重发（首条请求上限 4 KiB）」，不入队；边界测试钉在 inner=3838 放行、3839 拒绝。

## 2. 头像素材与派生

**进包（P1-c）：** 共享 UI 用 `import.meta.glob("../../assets/avatars/**/manifest.json", ...)` 与图片 URL 导入；两端客户端各自构建（client/ios、client/android 的 Vite）时解析，产出 `dist/assets/*-<hash>.webp`；`frontendDist` 仍为 `client/*/dist`，不用 `public/` 拷贝，离线可用、无运行时下载。桌面同一入口。**TS 类型**：`packages/ui/tsconfig.json` 与 `client/ios/tsconfig.json` 目前 `types:["node"]`，需补 `vite/client`（新增 `env.d.ts` 三斜线引用即可）；Android 同配置一并检查。

**id 与 manifest（P1-d，v3.1）：** id、名称、文件路径一律从 `manifest.json` 读。当前素材 96 表情 + 48 风景 = 144 个、约 1.6 MB（emoji ≈486 KB、scenery ≈1.1 MB），文件名 `emoji/001–096.webp`、`scenery/s001–s048.webp`（manifest 带 creator/source_url）。**整数映射钉死**：emoji manifest 按 id 升序取 `0–95`，scenery manifest 按 id 升序取 `96–143`，全局 0 基下标；`check-avatar-pool` 断言该映射（不允许跳号、不允许重排），manifest 不要求新增整数字段。门禁断言「前 144 条齐全且文件存在」。超过 144 的条目只能作为「可挑选扩展」：需另立 `AVATAR_SELECTABLE_SIZE` 常量并同步内核校验后才能启用；当前内核只校验 0..143，因此 144+ 的 `a` 忽略、回退派生（不覆盖 effective）。**不做「回退到 emoji 段首个可用项」**：派生 id 固定不变，只在渲染层缺图时显示中性占位；`effectiveAvatarId`/`avatarSource` 不受影响。收到 0–143 但本地缺图的 `a` 同样渲染占位、effective id 仍为该 `a`。

**默认头像（内核派生，v3 修正）：** 派生与校验统一用固定常量 **`AVATAR_POOL_SIZE = 144`**，作为单一真源在 `keel-contracts` 与 `packages/contracts` 同名同值；**manifest 只服务 UI 渲染与发布门禁**，内核不读 manifest，也不按条目数取模（素材从 103 增至 144 时不能引发全站跳变）。算法：canonical 小写 bech32m 字符串 UTF-8 → SHA-256 → 前 8 字节大端 `u64` → `% AVATAR_POOL_SIZE`。`profile_get`、`peer_profile_get`、`ConversationSummary` 都返回 `effectiveAvatarId`（生效值）与 `avatarSource: "set" | "derived"`；派生输入固定 canonical 小写地址。UI 只渲染，不做 `crypto.subtle`。内核单测固定地址→期望 id 向量；扩池只新增可选项、不参与默认派生。

**选择：** 选中 id 存 `profile.avatar_id`，随消息 `a` 传给对端；未带 `a` 用派生值。`reroll` 不进内核：UI 随机取不同 id 后调 `profile_set`；内核只校验 0..`AVATAR_POOL_SIZE - 1`。

## 3. 本地存储与迁移

新增三表（`SCHEMA_VERSION` 7→8）：

```sql
CREATE TABLE IF NOT EXISTS profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  nickname TEXT, avatar_id INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS peer_profiles (
  peer TEXT PRIMARY KEY NOT NULL,
  nickname TEXT, avatar_id INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS contact_notes (
  peer TEXT PRIMARY KEY NOT NULL, note TEXT NOT NULL, updated_at INTEGER NOT NULL
);
```

**迁移（P1-a，避免坏库）：**

1. 三张 `CREATE TABLE IF NOT EXISTS` 同时写进 `SCHEMA`（新装路径）。
2. `0–6` 每个迁移臂都调用新的 `ensure_profile_tables(&transaction)`（照 `ensure_failure_kind` 模式），`7 =>` 臂同样调用。
3. 每档历史版本升级后断言三表存在（测试覆盖 v1…v7 → v8）。
4. fresh-install 的 `SCHEMA_VERSION` 常量与迁移臂同批更新；`user_version` 置 8。

**语义：** 键统一 canonical 小写地址；备注按 Unicode scalar 计 0 或 1–64、**单行**（Cc 全拒，含换行/制表），空串/`null` 删行；备注明文存应用私有 DB（WAL/secure_delete、iOS FileProtection、Android 沙箱），隐私文案「本机私有数据库（系统加密存储）」。Debug 输出对三表昵称/备注一律 `<redacted>`（P2-6）。**DB 中存量 `avatar_id ≥ AVATAR_POOL_SIZE` 按非 set 处理**：回退派生（`avatarSource=derived`），渲染层显示占位，不视为已选。

**删库归属：** 三表随 messaging DB 文件删除，由**两端壳**在删账号/本地擦除时保证；内核 `erase_credentials` 不碰持久化（现有语义），设计按此登记。

## 4. 契约变更

命令（50 → 54）：

| 命令 | 请求 | 响应 |
|---|---|---|
| `profile_get` | `{}` | `{ nickname?, avatarId?, effectiveAvatarId, avatarSource, updatedAt? }` |
| `profile_set` | `{ nickname?: string \| null, avatarId?: number \| null }` | 同 `profile_get` |
| `peer_profile_get` | `{ peer }` | `{ nickname?, avatarId?, effectiveAvatarId, avatarSource, note? }` |
| `contact_note_set` | `{ peer, note?: string \| null }` | `{ peer, note?, updatedAt? }` |

- **wire 形状（david）**：Rust 侧用 `Option<Option<T>>` + 现成的 `deserialize_some`（`keel-contracts/src/settings.rs:62-77` 已有同模式）；TS 写 `nickname?: string | null`。语义：**键缺省=不改，显式 `null`=清除**；响应字段缺省=无值。`contact_note_set` 的 `note` 传 `null` 或空串都删行。`check-contracts` 只比对命令/事件/错误码清单与计数，`Option<Option>` 以现有 `SettingsPatch` 的同一 dump 表达通过，无需改脚本逻辑。
- **必填字段（P2-4）**：`effectiveAvatarId`、`avatarSource`、`peerAvatarId`、`peerAvatarSource` 为**必填**；`nickname`/`note` 可选。新增契约枚举 `AvatarSource = "set" | "derived"`（Rust enum + TS union），三处 DTO 共用。
- **peer 校验（P2-5）**：`peer_profile_get`/`contact_note_set` 的 `peer` 复用 `rows::peer_key` 规范化，非法地址返回 `INVALID_INPUT`，响应/落库写 canonical 形式。
- `profile_set` **只保留** `{ nickname?, avatarId? }`；「换一个」由 UI 自行重抽后调用。两字段都缺省 = 不改；都 `null` = 清除两者，但**仅确有变化才写库并更新 `updatedAt`**（两值本来就为空则 no-op）（P2-7；2026-12-14 实施口径，与契约 wire 测试一致）。
- 清除语义：昵称清空须发 `null`，空串 `INVALID_INPUT`；`avatarId` 必须在 0..`AVATAR_POOL_SIZE - 1`（固定 144）。
- **错误透传（P2-8）**：两端壳确认把 `CommandError.message` 原样交给 UI；首条超限与 `INVALID_INPUT` 文案依赖该通道。
- DTO 加性：`ConversationSummary` 加必填 `peerAvatarId`（生效值）、`peerAvatarSource`，以及可选 `peerNickname?`、`peerNote?`；`MessageRequest` 加 `peerNickname?`。无新事件；`CONTRACT_VERSION` 保持 4。
- **常量一致性校验**：`AVATAR_POOL_SIZE` 以**顶层键** `rust.avatarPoolSize` 出现在 `contract_dump` 输出里（与 `wsProtocolVersion` 同模式），`check-contracts.mjs` 的 checks 追加一条「Rust === TS」数字比较；另保留一条 Rust 单测断言 144。这样跨语言漂移在 CI 直接失败，不依赖人工同步。
- **计数与清单同步（P2-a）**：`packages/contracts/scripts/check-contracts.mjs:77` 的 50、`crates/keel-contracts/src/lib.rs:60` 断言、`ipc-matrix.md`（现存 47/48/50 混用）、`messaging-v1-draft.md:190`「43 条」、`docs/tech/requirements.md:769`「50 条」，全部统一到 54；四个命令在两端壳声明为必需成员。
- **Android 接线不是路径 A**：四条命令的 Tauri `commands.rs` 注册与 `client/android/src` 的 TS 方法必须同批落地，UI 才调得通；文件范围按「内核 + 契约 + 两端壳 + 共享 UI」登记，不能只写 UI。

## 5. UI 设计

- **设置 → 资料**：账号卡进入独立页；头像行、昵称行内编辑、说明「昵称随消息发送；未发送前对端只看到地址」。
- **头像选择器**：照 `ChatScreen` 的 sheet 模式（`role="dialog"` + `aria-modal` + `useDialogFocus`），**不要**照 `SettingsScreen` 现有 sheet。两个 tab（Emoji / Scenery），4 列网格，当前项描边；「换一个」本地随机不同 id 后 `profile_set`；「完成」。**提交时机（2026-12-14 定）**：点选只更新草稿，点「完成」才 `profile_set`；✕/系统返回关闭即丢弃草稿，未点「完成」不写库。
- **无障碍（v3.1 收紧）**：头像网格用**原生 `<input type="radio">`（视觉隐藏）+ `<label>`**；同组所有 input 共用同一个 `name`，方向键与 roving tabindex 交给浏览器，不手写 radiogroup 行为；**始终有一项 checked**，用 `effectiveAvatarId` 作为当前选中（从未设过头像时选中派生项，避免 Tab 落点偏移；用户选中「派生那一项」等于把 `avatarSource` 从 `derived` 变 `set`（同 id），产品接受）。每项 `aria-label` 取 `manifest.json` 名称；两个 tab 用选定 `aria-pressed` 按钮方案，不挂 `tablist` role；按钮已有 `aria-label` 时内部图片 `alt=""`；打开时焦点落当前项，Esc 关闭并把焦点归还触发器；图片 `loading="lazy"` + 固定宽高；保存失败提示节点常驻 DOM，用 `role="alert"` 只换文本（与现有 blockError 一致）。
- **昵称编辑**：已有昵称时清空并保存 = 发 `null` 清除；从未设置过时空输入禁用保存。`n/24` 计数；纯空白、超长、禁字符时禁用保存并给具体提示；提示文案区分「尚未设置」与「清除昵称」两种状态。本地即时生效，下一条消息起对端可见。
- **会话/聊天**：列表与聊天头显示昵称（有则）+ `effectiveAvatarId` 头像；无昵称显示短地址（前 12 字符 + `…` + 后 5 字符，与 `ui.md` §2.11/§2.13 一致）；完整地址只在联系页/账号页、Copy 与二维码中展示。联系页：大头像、昵称只读、地址可复制、备注行内编辑（空串删除）、拉黑/举报不变。
- **请求页**：地址 + preview；请求消息带昵称时显示昵称。
- **边界**：未设置回退地址与派生头像；缺图按 §2 兜底；离线可编辑；对端资料只随新消息更新。

## 6. 可见性判断层

内核在入站解密落库时按 `sent_at` 序写 `peer_profiles`；DTO 只暴露已存值与 `effectiveAvatarId`。UI 不做推断，只按字段回退，请求页/列表/聊天头共用同一规则。

## 7. 风险与待办

- **已完成**：48 张 CC0 风景照及来源清单已入库（`packages/ui/assets/avatars/scenery/`，manifest 含 creator/source_url），池 144 个齐全、约 1.6 MB。
- **待外部**：Fluent MIT 声明在 About→Licenses 的最终确认；「关于」页文案落地属实现项。
- 风险：解析侧是「新增 `parse_inner_with_meta` + 入站调用点切换」，**10 处 `InnerPayload` match 全部不改**；迁移须覆盖 v1–v7 全路径测试；昵称/头像体积由 256 填充块吸收，首条请求按 4 KiB 预算。
- 评审状态：v3.1 已获 bob 终审 PASS 与 david 复核 PASS，可进入实现排期。
