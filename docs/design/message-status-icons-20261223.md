# 消息气泡状态图标规范（2026-12-23）

> 面向共享 UI（iOS / Android）的消息发送状态图标设计终稿草案。
> 高保真稿：`docs/design/message-status-hifi-20261223.html`
> 状态：设计稿（未改产品代码）。

## 1. 背景与目标

当前出站气泡在 `.foot` 元信息行用文字显示状态：`发送中… / 已发送 / 已送达 / 未送达 / 已过期`（`packages/ui/src/ChatScreen.tsx` `statusLabel`、`OutboxBubble.tsx` `model.label`、`i18n.ts` `chat.*`）。用户希望参考 WhatsApp / Telegram 的勾号体系优化为状态图标，同时满足 Keel 的隐私口径：

- **不做已读回执**：`delivered` 双勾只表示“已送达”，绝不出现蓝/青色双勾、已读文案或已读暗示。
- **失败醒目**：`failed` 必须一眼可辨，保留现有 Retry 入口；`undelivered` 本地映射 `failed`。已提交/持久化气泡的 failed 只显示通用“未送达 / Not delivered”，不出现“对方拒绝”；outbox failed 保留分类型/错误码详细文案（见 §5.6）。
- **过期清晰**：`expired` 有独立且可识别的图标与文案。
- **不改变数据与协议**：状态枚举 `sending / sent / delivered / failed / expired` 不变，无新增 IPC/事件/字段。

## 2. 设计原则

1. **Quiet receipts（克制的送达状态）**：状态只回答“这条消息到哪一步了”，安静地待在气泡右下角元信息行，不与正文、时间争抢注意力。
2. **形状优先、颜色克制**：`sent` 与 `delivered` 同色，仅靠单勾/双勾区分；`delivered` 不使用品牌强调色、蓝或青，避免任何“已读”联想。
3. **失败三重冗余**：红色 + 感叹号形状 + 可见文字“未送达”，不依赖颜色 alone；失败是唯一带明显强调色的常态。
4. **动画只用于进行中**：仅 `sending` 旋转；`prefers-reduced-motion` 下静止；其余状态无动效。
5. **图标为主、文字为辅**：`sending / sent / delivered` 以图标为主；`failed / expired` 图标与短文字并存，避免低对比或歧义。

## 3. 状态语义与映射

| 状态 | 含义 | 视觉主形 | 是否可见文字 | 无障碍标签（复用现有 i18n 键；zh / en） | 备注 |
| --- | --- | --- | --- | --- | --- |
| `sending` | 本地已入队，正在发送 | 时钟（可旋转） | 否 | `t.chat.sending`：发送中… / Sending… | 乐观气泡与 outbox 同规 |
| `sent` | 已交给服务端 | 单勾 | 否 | `t.chat.sent`：已发送 / Sent | 同 muted 色 |
| `delivered` | 接收方设备已确认送达 | 双勾 | 否 | `t.chat.delivered`：已送达 / Delivered | **绝不显示“已读/Read”**，绝不蓝/青 |
| `failed` | 发送失败 / 本地映射 undelivered | 圆环感叹号 | 是：`t.chat.failed`（未送达 / Not delivered） | `t.chat.failed`：未送达 / Not delivered | 保留现有 Retry 按钮（重试文案由按钮自身承担） |
| `expired` | 未送达密文到期 | 计时器加斜杠 | 是：`t.chat.expired`（已过期 / Expired） | `t.chat.expired`：已过期 / Expired | 中性警示色，不抢失败态 |

约束：
- `undelivered → failed` 映射沿用既有本地逻辑；消息送达状态/自身气泡状态文案与无障碍标签不得出现“对方拒绝 / 已拒绝 / 已读 / Read / Rejected”。
- **范围限定**：上述“不得出现已读/Read”只约束消息送达状态图标与自身气泡状态文案，不影响产品现有的会话已读操作（如 `markRead` / `swipeReadShort` 是标记会话已读，不是消息已读回执，禁止误删）。
- **不新增 i18n 键**：可见文字与 `aria-label` 统一复用现有 `t.chat.sending/sent/delivered/failed/expired`（`sending` 的省略号在可见与 SR 两侧一致；`failed` 的“可重试”由紧邻的 Retry 按钮可访问名表达）。
- **适用范围**：上表五态语义与 `t.chat.failed` 标签适用于**已提交/持久化气泡**；outbox 乐观气泡的 8 种 `SendState`（含阶段文字与失败详细文案）按 §5.6 映射，其可见文字与 `aria-label` 等于 `model.label`（不套用上表的通用“未送达”短标签）。

## 4. 图标规范

### 4.1 基础规格

- **网格**：统一 `viewBox="0 0 16 16"`，CSS 渲染尺寸 `14px × 14px`（光学尺寸），位于 `.foot` 行内。
- **描边**：`stroke="currentColor"`，`stroke-width="1.75"`（14px 渲染约 1.53px 视觉线宽），`stroke-linecap="round"`，`stroke-linejoin="round"`，`fill="none"`。
- **圆角**：线端与折角均为圆头圆角；不使用锐角或方头。
- **单勾/双勾同形**：单勾与双勾中的每一勾使用**完全相同的窄勾字形**（宽 5.6 单位、短边 2.2/2.2、长边 3.4/-5.6，长边约 -58.8°），sent 为居中单勾（x 5.2–10.8），delivered 为横向并列双勾（第一勾 x 1.2–6.8，第二勾 x 9.0–14.6）。两勾互不相交（最近中心线距离 3.65 单位 > 线宽 1.75，描边后边缘净距约 1.90 单位）。圆头外沿最右约至 15.5（14.6 + 0.875），完整落在 16 viewBox 内（余量约 0.5，不裁剪）。与单勾同色同线宽，第二勾不加重、不半透明。
- **不随主题换形**：浅/深主题仅换颜色 token，形态、尺寸、线宽一致。
- **光学对齐**：图标在 `.foot` 内与时间文字基线居中对齐（flex `align-items: center`），不单独下沉或上浮。

### 4.2 各状态 SVG 路径

> 以下为内联 SVG 的规范路径；实现时直接复用（`MessageStatusIcon.tsx` 或等价组件）。

**sending — 时钟**（整圈旋转；reduced-motion 静止）

```svg
<svg viewBox="0 0 16 16" width="14" height="14" fill="none"
     stroke="currentColor" stroke-width="1.75"
     stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <circle cx="8" cy="8" r="5.6"/>
  <path d="M8 5.1V8.2l2 1.2"/>
</svg>
```

**sent — 单勾**（与双勾单个勾形完全一致，居中）

```svg
<svg viewBox="0 0 16 16" width="14" height="14" fill="none"
     stroke="currentColor" stroke-width="1.75"
     stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M5.2 9.2l2.2 2.2L10.8 5.8"/>
</svg>
```

**delivered — 双勾**（两条同色同线宽、互不相交的勾号；无双色、无蓝色）

```svg
<svg viewBox="0 0 16 16" width="14" height="14" fill="none"
     stroke="currentColor" stroke-width="1.75"
     stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M1.2 9.2l2.2 2.2L6.8 5.8"/>
  <path d="M9 9.2l2.2 2.2L14.6 5.8"/>
</svg>
```

几何校验（防止 14px 下糊成 X/结块）：
- 第一勾顶点 (1.2,9.2)-(3.4,11.4)-(6.8,5.8)，第二勾顶点 (9.0,9.2)-(11.2,11.4)-(14.6,5.8)。
- 两勾四条线段两两无交点；最近中心线距离 3.645 网格单位，减去描边宽 1.75 后边缘净距 1.895 单位（14px 渲染约 1.66px）。
- 14px 实尺寸验证见高保真稿「14px 实尺寸 / 4× 放大」区（单勾与双勾并排）。
- 实现测试必须锁住「无路径交叉」：对两条 polyline 的四组线段做相交判定为 false，且最小线段距离 > `stroke-width`（1.75）。

**failed — 圆环感叹号**

```svg
<svg viewBox="0 0 16 16" width="14" height="14" fill="none"
     stroke="currentColor" stroke-width="1.75"
     stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <circle cx="8" cy="8" r="5.7"/>
  <path d="M8 4.9v4.2"/>
  <path d="M8 11.4h.01"/>
</svg>
```

**expired — 计时器加斜杠（clock-slash）**

```svg
<svg viewBox="0 0 16 16" width="14" height="14" fill="none"
     stroke="currentColor" stroke-width="1.75"
     stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <circle cx="8" cy="8" r="5.3"/>
  <path d="M8 5.2v2.9l1.9 1.1"/>
  <path d="M2.7 2.7l10.6 10.6"/>
</svg>
```

### 4.3 禁止项

- 禁止蓝色、青色、品牌强调色 `#5eead4` 用于 `sent` / `delivered`。
- 禁止消息送达状态/自身气泡状态文案出现“已读 / Read / 已收到并阅读”等文案、蓝色双勾、双色勾（会话列表 `markRead` / `swipeReadShort` 已读操作不在此限）。
- 禁止 `failed` 仅用颜色区分，或出现“对方拒绝 / Rejected”。
- 禁止用 emoji（`✓`、`✔`、`⏳`、`❗`）替代 SVG 作为最终实现（字体回退、跨平台线宽不可控）；高保真稿中允许用字符做早期占位，但交付实现必须内联 SVG。
- 禁止给状态图标添加点击行为（Retry 仍是独立按钮）。

## 5. 布局、间距与场景

### 5.1 元信息行（`.foot`）

- 现有结构：`时间 + gap 6px + .msg-status`，右对齐，`margin-top: 4px`，字号 10.5px。
- 新结构：`.msg-status` 为 `inline-flex; align-items: center; gap: 3px; white-space: nowrap; flex: 0 0 auto;`；图标 14px，时间与状态间距终稿取 **4px**（`.msg .foot { gap: 4px; }`）。
- `sending / sent / delivered`：仅 14px 图标，作为 `role="img"` 容器的唯一内容，SR 读 `aria-label`。
- `failed / expired`：14px 图标 + 10.5px 文字，`gap: 3px`；文字颜色随状态 token。
- 图标与时间垂直居中；不改变气泡 padding（`10px 12px 8px`）与 foot 高度节奏（图标 14px 不高于原行高过多，必要时 foot `min-height: 16px`）。

### 5.2 不同气泡宽度 / 长文本 / 换行

- 气泡 `max-width: 78%`；长文本自动换行后，`.foot` 仍独立占末行并右对齐。
- 极窄气泡（如“好”“OK”）放不下时间+图标时：时间与状态允许整体留在同一行，不把状态单独折到下一行（`white-space: nowrap`）；若仍溢出，优先让正文气泡自然增宽，不缩小图标。
- 状态图标固定 14px，不随气泡宽度缩放。

### 5.3 连续多条消息

- `grouped`（`margin-top: -8px`）只收敛气泡间距；**每条出站气泡各自保留 `.foot` 状态**，不把状态合并到组尾，避免用户误以为整组同状态。
- 同一组中 `sending / sent / delivered` 可并存；图标在各自气泡右下角对齐。

### 5.4 媒体气泡与说明文字

- 图片/语音气泡沿用同一 `.foot`，图标尺寸、颜色、间距与文字气泡完全一致。
- 带 caption 的媒体气泡：caption 在媒体下方，`.foot` 仍在最底部右对齐；状态不叠在媒体画面上，避免可读性受图片内容影响。
- 媒体占位骨架/未完成发送沿用 `sending` 时钟 + 旋转（若实现中 outbox 已标 sending）。

### 5.5 失败与 Retry

- `failed` 气泡：`.foot` 显示红色感叹号图标 + 红色文字“未送达 / Not delivered”（`font-weight: 600`）。
- 现有 `Retry / 重试` 按钮保持在气泡下方右对齐，最小触控高度 44px，**补 `min-width: 44px`**（现状 `padding: 0 8px` + 中文“重试”内容宽约 40px < 44px），不因状态图标改动而缩小或移除；生产保留现有 `.msg-retry` 的 `font-size: 12px`、`padding: 0 8px`、`color: var(--accent-ink)`。
- 重试中按钮 `disabled` 并显示现有 `…`（**仅已提交气泡 ChatScreen 的 `retrying` 态**）；按钮**保留 `aria-label={t.retry}` 与 `aria-busy={retrying}`**（不可用时也不只朗读 `…`；实现可同时保留 `aria-disabled`）。状态 `aria-label` 与可见文字始终为“未送达 / Not delivered”，不包含“可重试”（“可重试”只由 Retry 按钮在可用时表达）；重试失败保持 `failed` 状态；不发“自动重发”。OutboxBubble 点击 Retry 后由队列驱动转为 sending/移除 Retry 按钮，不存在 `disabled + …` 的持久重试态，不需要为 Outbox 新增 `aria-busy` 状态。

### 5.6 Outbox 乐观气泡（覆盖全部 `SendState`）

`OutboxItem.state` 共 8 种：`waiting / sending / encrypting / uploading / sent / failed / expired / canceled`，**不等于**已提交气泡的五态枚举。设计定稿如下：

- **图标语言统一**：所有进行中阶段（`waiting / sending / encrypting / uploading / sent`）统一使用 `sending` 时钟图标（旋转；reduced-motion 静止），对应 `.msg-status.sending`，颜色复用 `--text-muted`。
- **保留阶段文字**：outbox 各阶段继续显示现有 `outboxBubbleModel` 的可见文案（排队中 / 加密中… / 上传中… / 同步中… / 已上传，等待确认），因为图标无法区分“排队、加密、上传、等待确认”；图标与文字并排，`gap: 3px`。
- **accepted-waiting 绝不显示单勾“已发送”**：`state === "sent"` 仅表示内核已接受、等待持久化行落屏（`OutboxBubble.tsx` 注释“waiting for confirmation, never sent”），必须保持 `sending` 时钟 + 现有 `outboxSyncing`（text）或 `mediaUploadedWaiting`（image/voice）文案，不得映射为 `sent` 单勾或 `t.chat.sent`。
- **failed 保留分类型/错误码的详细文案**：文本用 `sendFailed`；图片按 `mediaFailureCopy`（`MEDIA_TOO_LARGE` → `mediaTooLarge`，`MEDIA_FORMAT_UNSUPPORTED` → `mediaFormatUnsupported`，其余/null → `mediaSendFailed`）；语音用 `voiceSendFailed`。这些文案均为通用失败提示，不含“对方拒绝”；继续保留对应测试断言。图标统一 `failed` 红色感叹号，文字颜色 `--msg-status-failed-ink`，Retry（44×44）保持显示。
- **expired 独立为琥珀色过期态**：图标 `expired` 斜杠时钟，class 为 `.msg-status.expired`，颜色 `--msg-status-expired-ink`，可见文案 `t.chat.expired`（已过期 / Expired），**不使用红色 failed 类**；outbox 现有 `{ retryable: true }` 保留，OutboxBubble 继续显示 Retry。
- **持久化 expired vs outbox expired 的 Retry 差异（明确）**：已提交气泡 `ChatScreen.tsx` 只有 `failed` 渲染 Retry，持久化 `expired` **不显示 Retry**；outbox `expired` 沿用现有 `retryable: true` **显示 Retry**。两者状态图标/颜色/文案一致（琥珀斜杠时钟 + 已过期），Retry 有无按各自现有入口保留。
- **canceled**：`visibleOutboxItems` 已过滤，不渲染气泡、无状态节点。
- **模型映射**：`OutboxBubbleModel` 新增窄联合 `status: "sending" | "failed" | "expired" | null`（`canceled → null`，定义 `OutboxStatus = "sending" | "failed" | "expired"`），并**删除 `failed: boolean` 字段**（`failed` 不再作为状态/颜色来源，`expired` 也不会再被标为 true）；`OutboxBubble.tsx` 的 class 与 `<MessageStatusIcon status={model.status} />` 只由 `status` 决定，`label`（可见文字/aria）与 `retryable`（是否显示 Retry）保持不变；展开/类名规则如下表。

| `item.state` | kind / errorCode | 图标（status） | class | 可见文字（现有键） | aria-label | Retry |
| --- | --- | --- | --- | --- | --- | --- |
| `waiting` | 任意 | sending 时钟 | `msg-status sending` | `outboxQueued` 排队中 / Queued | 同可见文字 | 否 |
| `sending` | 任意 | sending 时钟 | `msg-status sending` | `sending` 发送中… / Sending… | 同可见文字 | 否 |
| `encrypting` | image/voice | sending 时钟 | `msg-status sending` | `mediaEncrypting` 加密中… / Encrypting… | 同可见文字 | 否 |
| `uploading` | image/voice | sending 时钟 | `msg-status sending` | `mediaUploading` 上传中… / Uploading… | 同可见文字 | 否 |
| `sent` | text | sending 时钟 | `msg-status sending` | `outboxSyncing` 同步中… / Syncing… | 同可见文字 | 否 |
| `sent` | image/voice | sending 时钟 | `msg-status sending wrap` | `mediaUploadedWaiting` 已上传，等待确认 / Uploaded, waiting for confirmation | 同可见文字 | 否 |
| `failed` | text（任意 errorCode） | failed 感叹号 | `msg-status failed wrap` | `sendFailed` 发送失败，请重试。/ Couldn’t send. Try again. | 同可见文字 | 是 |
| `failed` | image + `MEDIA_TOO_LARGE` | failed 感叹号 | `msg-status failed wrap` | `mediaTooLarge` 照片超过 10 MB 上限。/ This photo is over the 10 MB limit. | 同可见文字 | 是 |
| `failed` | image + `MEDIA_FORMAT_UNSUPPORTED` | failed 感叹号 | `msg-status failed wrap` | `mediaFormatUnsupported` 不支持此格式，请使用 JPEG、PNG 或 WebP。/ This format isn’t supported. Use JPEG, PNG or WebP. | 同可见文字 | 是 |
| `failed` | image + 其他/null | failed 感叹号 | `msg-status failed wrap` | `mediaSendFailed` 图片发送失败，请重试。/ Couldn’t send the photo. Try again. | 同可见文字 | 是 |
| `failed` | voice（任意 errorCode） | failed 感叹号 | `msg-status failed wrap` | `voiceSendFailed` 语音发送失败，请重试。/ Couldn’t send the voice message. Try again. | 同可见文字 | 是 |
| `expired` | 任意 | expired 斜杠时钟 | `msg-status expired` | `expired` 已过期 / Expired | 同可见文字 | 是（沿用现有 `retryable: true`） |
| `canceled` | 任意 | 无（不渲染） | — | — | — | 否 |

- 上表 class 列为完整类名：outbox `sent`（image/voice，`mediaUploadedWaiting`）与全部 outbox `failed` 行必须带 `wrap`（即 `.msg-status.wrap`），其余短状态不带；按表实现时不得遗漏 `wrap`。

- **折行 class 与完整 CSS（`.msg-status.wrap`）**：用于可能超出窄气泡的 outbox 文案——outbox `sent` 的 media 文案（`mediaUploadedWaiting`）以及**所有 outbox `failed` 详细文案**（`sendFailed / mediaTooLarge / mediaFormatUnsupported / mediaSendFailed / voiceSendFailed`）；已提交气泡的短 `failed / expired` 与其余短状态不使用 `wrap`。完整规则：
  ```css
  .msg-status.wrap {
    white-space: normal;
    align-items: flex-start;
    text-align: left;
    flex: 0 1 auto;
    min-width: 0;
    max-width: min(190px, calc(100% - 34px));
  }
  .msg-status.wrap .st { margin-top: 1px; }
  .msg-status.wrap .status-text { min-width: 0; overflow-wrap: anywhere; }
  ```
  图标固定对齐首行左侧，文字随气泡宽度自动换行；其余短状态保持 `white-space: nowrap`，状态不单独折行。高保真稿与生产使用同一规则。`calc(100% - 34px)` 预留时间（约 28px）+ 4px gap，确保 320px 窄屏下也不会横向溢出；实现测试需加窄气泡（320px / 78% 气泡宽）无横向溢出断言。
- 图标与文字同时存在时，状态容器 `role="img"` + `aria-label` 等于可见文字（避免重复朗读）；SVG `aria-hidden="true"`。`failed / expired` 与 `sending` 阶段的图标均不可点击；Retry 仍是独立按钮。

## 6. 色彩与对比度

### 6.1 Token 定稿（muted 复用现有变量；failed/expired 用两个状态专用变量）

| 用途 | Token | 深色主题 | 浅色主题 |
| --- | --- | --- | --- |
| sending / sent / delivered 图标（及 outbox sending 图标） | `--text-muted`（现有） | `rgba(233, 244, 242, 0.58)` | `#52616B` |
| failed 图标与可见文字（及 outbox failed） | `--msg-status-failed-ink`（新增） | `#ff8a8a` | `#B42318` |
| expired 图标与可见文字（及 outbox expired） | `--msg-status-expired-ink`（新增） | `#c79a55` | `#8A5A0B` |
| 对比度测算底：自家气泡 | `--accent-dim` 叠于 `--bg` | `rgba(94,234,212,0.14)` 叠于 `#0b1220` ≈ `#173039` | `#E3F3F0` |

- **定稿说明**：不新增 `--msg-status-ink`（muted 直接复用 `--text-muted`，避免并行漂移）；仅新增 `--msg-status-failed-ink` 与 `--msg-status-expired-ink` 两个状态专用 token，因为全局 `--danger-ink`（暗色 #f87171）对比度仅 5.0 且全局 `--warn-ink`（暗色 #e8b86d）对比度 7.6 高于失败态，直接复用会造成警示层级倒挂。新值锁住「失败最醒目 > 过期 > 常规」且不修改全局 danger/warn 语义。
- 实现：`.msg-status` 默认 `color: var(--text-muted)`；**级联冲突修正**：现有 `styles.css` 后部的 `.outbox-bubble .msg-status { white-space: nowrap; }`（约 4603 行）与 `.msg-status.wrap` 同特异性且更靠后，会覆盖 `white-space: normal` 导致 outbox 不折行；实现时改为 `.outbox-bubble .msg-status:not(.wrap) { white-space: nowrap; }`（或删除该规则，基类 `.msg-status` 已有 nowrap）。`.msg-status.failed { color: var(--msg-status-failed-ink); font-weight: 600; }`；`.msg-status.expired { color: var(--msg-status-expired-ink); }`（替换现有 `var(--text-muted)`）。

### 6.2 对比度（WCAG 2.1，按最终 token 精确计算）

| 状态 | 深色对比度 | 浅色对比度 | 达标 |
| --- | --- | --- | --- |
| sending / sent / delivered / outbox 进行中（`--text-muted`） | ≈ 5.2:1 | ≈ 5.6:1 | AA ≥ 4.5:1 |
| failed（`--msg-status-failed-ink`，加粗） | ≈ 6.1:1 | ≈ 5.7:1 | AA ≥ 4.5:1，余量更大且为最高警示层级 |
| expired（`--msg-status-expired-ink`） | ≈ 5.4:1 | ≈ 5.2:1 | AA ≥ 4.5:1 |

- 层级复核：深色 failed(6.1) > expired(5.4) > muted(5.2)；浅色 failed(5.7) > muted(5.6) > expired(5.2)；失败态在两套主题下都是最高对比 + 加粗 + 可见文案 + Retry，不再出现过期比失败更亮。
- 图标为细线（非大文本），均超过 3:1 非文本最低线；失败/过期带可见文字，按 4.5:1 要求，全部达标。

## 7. 动效

- `sending`：整个时钟图标 `transform: rotate(360deg)`，`animation: msg-status-spin 1.2s linear infinite`；只旋转图标，不旋转 `.msg-status` 容器或文字。
- `prefers-reduced-motion: reduce`：`animation: none`；静止的时钟图标仍表达“进行中/待处理”。
- `sent / delivered / failed / expired`：无入场、无脉冲、无闪烁；状态切换（如 sending→sent）只替换图标，不加弹跳。
- 不闪烁失败态（避免焦虑与光敏风险）；失败依靠颜色/形状/文字和 Retry 按钮提示。

## 8. 无障碍与国际化

- 每个状态容器：`role="img"` + `aria-label`；内部 SVG `aria-hidden="true"`，避免重复朗读。
- **键名定稿（复用现有扁平键，不新增）**：
  - `sending`：`t.chat.sending`（可见未显示，SR 读“发送中…” / “Sending…”；省略号与现有键一致）
  - `sent`：`t.chat.sent`（“已发送 / Sent”）
  - `delivered`：`t.chat.delivered`（“已送达 / Delivered”）
  - `failed`：`t.chat.failed`（可见文字与 SR 均为“未送达 / Not delivered”；可重试语义由紧邻的 Retry 按钮 `t.retry` 在可用时承担；重试中按钮禁用显示 `…` 时状态仍只读“未送达”）
  - `expired`：`t.chat.expired`（可见文字与 SR 均为“已过期 / Expired”）
  - outbox：各状态 `aria-label` 与可见 `model.label` 完全一致（见 §5.6 表）；继续使用现有 `outboxQueued / sending / mediaEncrypting / mediaUploading / outboxSyncing / mediaUploadedWaiting / sendFailed / mediaTooLarge / mediaFormatUnsupported / mediaSendFailed / voiceSendFailed / expired`。
- 统一省略号口径：`sending`（含 outbox `sending`）带省略号“…”（en “…”），其余状态无省略号；无障碍标签与可见文字使用同一键、同一标点。
- 失败状态不仅依赖颜色：`aria-label` 明示未送达；Retry 按钮有独立可访问名称（`t.retry`），重试中 `aria-busy="true"` + `aria-label={t.retry}` 保持可读，不因可见文案变为 `…` 而丢失名称。
- 长按/tooltip：可选增强（长按气泡菜单中显示“状态：已送达”），但不是主路径；移动端不依赖 hover；如需 tooltip 仅作为桌面预览/调试可选，不替代 SR 标签与可见文字。
- 状态容器不可聚焦（非交互元素）；图标不进入 Tab 顺序。

## 9. 高保真稿

- 路径：`docs/design/message-status-hifi-20261223.html`（自包含 HTML，无外部依赖）。
- 覆盖：
  - 工具栏：浅色/深色主题切换、中文/English、动效正常/减少切换。
  - 五态同屏对比：大号形态检视 + 14px 真实尺寸 + token/颜色说明（muted 复用 `--text-muted`；failed/expired 使用 `--msg-status-failed-ink / --msg-status-expired-ink`）。
  - 浅色/深色双主题并排对照卡。
  - 真实聊天气泡场景：单条、连续多条（可分组）、长文本、媒体/语音气泡、失败可重试、过期。
  - **14px 实尺寸验证区**：单勾/双勾在 14px 实尺寸并排 + 4× 放大核对双勾净距（无 X/结块）。
  - **outbox 场景（高保真场景 C/D）**：`waiting` 排队中、`sending` 发送中、`encrypting/uploading` 加密/上传中、`sent`（text 同步中 / media 已上传等待确认，均用 sending 时钟而非单勾）、`failed`（图片超限/格式/文本/语音等分类型文案 + Retry）、`expired` 琥珀色过期 + Retry；`canceled` 不渲染。
  - 间距标注：时间—状态 gap 4px、图标 14px、失败/过期 Retry 44px。
- 使用方式：浏览器打开；toolbar 可切换主题/语言/动效；页面含对比度与禁止项说明。

## 10. 实现映射建议（后续代码阶段）

- **图标组件与类名契约**：新增 `packages/ui/src/MessageStatusIcon.tsx`（内联 SVG 5 个 path，props：`status: MessageStatus`，输出根元素 `<svg class="st" ...>`；`sending` 时追加 `st-sending` 类；仅输出 `aria-hidden="true"` 的 SVG，不带 `role`/`aria-label`、不渲染文字）。调用方 `.msg-status` 容器承担 `role="img"` + `aria-label`，其内可见文字包在 `<span class="status-text">` 中（`.msg-status.wrap .st` 与 `.msg-status.wrap .status-text` 规则依赖这两个类名，不得改名）。`ChatScreen.tsx` 与 `OutboxBubble.tsx` 必须共用同一组件，避免形态漂移。
- **ChatScreen.tsx**：保留 `statusLabel` 映射供可见文字/`aria-label`；`.msg-status` 内渲染 `<MessageStatusIcon status={message.status} />`，`failed/expired` 追加可见文字 span（`t.chat.failed` / `t.chat.expired`）；保持 `msg-status failed|expired` 类与 Retry 按钮结构不变。
- **OutboxBubble.tsx + outbox.ts**：`OutboxBubbleModel` 定义窄联合 `type OutboxStatus = "sending" | "failed" | "expired"`，增加 `status: OutboxStatus | null`（映射见 §5.6 表），并删除 `failed: boolean` 字段；`OutboxBubble.tsx` 渲染 `<MessageStatusIcon status={model.status} />` + 现有 `model.label` 可见文字，class 仅由 `status` 决定（`failed`/`expired`/`sending` + 触发行 `wrap`）；`retryable` 与 Retry 按钮保持（expired 也显示 Retry）；`canceled` 无状态节点。
- **styles.css**：在 `/* CH-02 one-to-one chat */` 的 `.msg-status` 区域：`display:inline-flex; align-items:center; gap:3px; white-space:nowrap; flex:0 0 auto;`、`.foot` gap 调整至 4px；新增 `--msg-status-failed-ink`（暗 #ff8a8a / 浅 #B42318）与 `--msg-status-expired-ink`（暗 #c79a55 / 浅 #8A5A0B）两 token；**级联冲突修正**：现有 `styles.css` 后部的 `.outbox-bubble .msg-status { white-space: nowrap; }`（约 4603 行）与 `.msg-status.wrap` 同特异性且更靠后，会覆盖 `white-space: normal` 导致 outbox 不折行；实现时改为 `.outbox-bubble .msg-status:not(.wrap) { white-space: nowrap; }`（或删除该规则，基类 `.msg-status` 已有 nowrap）。`.msg-status.failed { color: var(--msg-status-failed-ink); font-weight: 600; }`、`.msg-status.expired { color: var(--msg-status-expired-ink); }`（替换旧 `var(--text-muted)`）；`.msg-status.wrap { white-space: normal; align-items: flex-start; text-align: left; flex: 0 1 auto; min-width: 0; max-width: min(190px, calc(100% - 34px)); }`（`.st { margin-top: 1px }`、`.status-text { min-width: 0; overflow-wrap: anywhere }`）；`.msg-retry` 补 `min-width: 44px`；**仅已提交气泡 ChatScreen** 重试中按钮保留 `aria-label={t.retry}` + `aria-busy`（OutboxBubble 点击即转 sending，无此态）（保持 `min-height: 44px; padding: 0 8px; font-size: 12px; color: var(--accent-ink)`）；`@keyframes msg-status-spin` 与 `@media (prefers-reduced-motion: reduce)` 关闭旋转；`.st` 为图标类、`.st-sending` 为旋转类、`.status-text` 为可见文字 span 类。muted 仍复用 `--text-muted`，不新增 `--msg-status-ink`。Outbox 的 `.msg-status.wrap` 触发条件见 §5.6；需断言 `.outbox-bubble .msg-status:not(.wrap)` 不会覆盖 `.wrap`，并在 320px 窄屏验证 outbox 长文案实际折行。
- **i18n.ts**：**无需新增键**；复用现有 `chat.sending/sent/delivered/failed/expired` 与 outbox 文案键（含省略号口径，见 §8）。
- **测试影响清单（实际需同步的文件）**：
  - `packages/ui/test/chatQuietDock.test.ts:134`（`msg-status` class 正则）与 `:149-154`（`.msg-status.failed` 颜色断言改为 `--msg-status-failed-ink` 且补 `font-weight: 600`；补 `.msg-status.expired` 改用 `--msg-status-expired-ink`；`.msg-retry` 断言补 `min-width: 44px`）。
  - `packages/ui/test/outbox.test.ts`：模型断言 `failed` 字段删除并改为窄联合 `status`（约 137–245 行中相关项：waiting/sending/encrypting/uploading/sent→`sending`、failed→`failed`、expired→`expired`、canceled→`null`）与 OutboxBubble 源码断言 `model.failed ? " failed" : ""` / `{model.label}`（293–310 行）；新增 `wrap` class、expired→`msg-status expired`、failed 详细文案 + Retry、canceled 不渲染断言；CSS 层断言 `.outbox-bubble .msg-status:not(.wrap)` 或旧 nowrap 规则不覆盖 `.msg-status.wrap`。
  - `packages/ui/test/chatSendStatus.test.ts` 无需改（不涉及 `.msg-status`）；`chats.test.ts` / `pushPrompt.test.ts` 不涉及状态类渲染，**不在修改清单**。
  - 新增 `MessageStatusIcon` 相关断言（5 态路径、双勾同色、无障碍标签体系、双勾几何无交叉且最小中心线距离 > 1.75、`.msg-status.expired` 用琥珀色 token 而非红色）；断言 `.msg-status.wrap` 完整 CSS 与 outbox 触发 class；断言 Retry 重试中保留 `aria-label={t.retry}` + `aria-busy`。
- **不改范围**：数据模型、IPC/契约、事件、服务端、壳层、平台适配均无改动；不引入新依赖/图标库；不动会话已读操作（`markRead/swipeReadShort`）。
- **高保真与生产样式差异说明**：高保真稿中 `.msg-retry` 的边框/圆角为原型示意，生产以现有 `.ghost.msg-retry` 为准（尺寸/字号/padding 在终稿已对齐：`min-height: 44px`、`min-width: 44px`、`padding: 0 8px`、`font-size: 12px`）；`.msg-status.failed` 的 `font-weight: 600` 为终稿要求（生产同步新增）；其余图标尺寸、线宽、gap、token 均与生产一致。
- **文件范围（实现阶段预估）**：`packages/ui/src/MessageStatusIcon.tsx`（新）、`packages/ui/src/ChatScreen.tsx`、`packages/ui/src/OutboxBubble.tsx`、`packages/ui/src/outbox.ts`、`packages/ui/src/styles.css`，以及 `packages/ui/test/chatQuietDock.test.ts`、`packages/ui/test/outbox.test.ts`。

## 11. 验收 / 评审清单

- [ ] 五态形态正确，图标 14px、stroke 1.75、圆头圆角，深浅主题与 zh/en 均正常。
- [ ] `sent` 单勾、`delivered` 双勾同 `--text-muted` 色；无蓝/青/品牌色，无“已读/Read”文案或暗示。
- [ ] `failed` 感叹号图标（`--msg-status-failed-ink` 暗 #ff8a8a / 浅 #B42318）+ 加粗可见“未送达/Not delivered”+ Retry（44×44 触控）保留；无“对方拒绝”；aria 始终“未送达”，重试中不出现“可重试”。
- [ ] `expired` 斜杠时钟 + `--msg-status-expired-ink` 琥珀色（暗 #c79a55 / 浅 #8A5A0B）+ 可见“已过期/Expired”，与 failed 明显区分；警示层级 failed > expired > muted。
- [ ] `sending` 旋转；减少动效模式下静止；其他状态无动效。
- [ ] Outbox 8 态按 §5.6 表映射：进行中全为 sending 时钟并保留阶段文字；`sent` 绝不显示单勾“已发送”；failed 保留分类型/错误码文案 + Retry；expired 用 `.msg-status.expired` 琥珀色 + Retry（持久化 expired 无 Retry，outbox expired 有 Retry）；canceled 不渲染。
- [ ] 单条/长文本/极窄/连续多条/媒体/outbox 场景布局不破，图标不折行。
- [ ] SR 标签复用现有 i18n 键、zh/en 与省略号口径一致；`role="img"` + `aria-label` 在 `.msg-status` 容器，`MessageStatusIcon` 只输出 `aria-hidden` SVG；状态不可聚焦。
- [ ] 对比度：muted ≈5.2:1（深）/≈5.6:1（浅）；failed ≈6.1:1 / ≈5.7:1；expired ≈5.4:1 / ≈5.2:1；失败态在两套主题下均为最高警示层级；无日志/内容泄露。
- [ ] 双勾几何：两勾线段无交叉、中心线净距 3.645 单位（> 1.75），圆头外沿 ≤15.5 在 16 网格内，14px 实尺寸不糊成 X/结块；单勾与双勾单个勾形完全一致（仅勾数不同）。
- [ ] `.msg-status.wrap` 使用完整 CSS（含 max-width:min(190px,calc(100% - 34px))、flex:0 1 auto、min-width:0），仅 outbox `mediaUploadedWaiting` 与所有 outbox `failed` 触发；长英文在 320px 窄屏也不溢出 78% 气泡。
- [ ] Retry 重试中保留可访问名 `t.retry` + `aria-busy`（仅已提交气泡 ChatScreen；OutboxBubble 无 `disabled + …` 态，不强造状态）。
- [ ] Outbox 模型窄联合 `status` 且删除 `failed` 字段；`MessageStatusIcon` 输出 `class="st"`（sending 加 `st-sending`），容器内文字 span 为 `class="status-text"`；`.outbox-bubble .msg-status:not(.wrap)` 不覆盖 wrap 折行。
- [ ] 已读禁令仅作用于消息送达状态/自身气泡文案；`markRead/swipeReadShort` 会话已读操作保留。
