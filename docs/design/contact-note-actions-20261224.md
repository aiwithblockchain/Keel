# 联系人页 · 备注编辑态「取消 / 保存」按钮优化设计（2026-12-24）

> **状态**：设计定稿稿，待用户确认后交共享 UI 实现；本稿只做设计与原型，不改实现代码。
>
> **用户原话**：2026-12-24 经 iOS PM 转达：「是联系人页『备注』编辑态」「是联系人备注下面的两个按钮」需要优化。
>
> **关联文件**：实现 [`packages/ui/src/ContactPage.tsx`](../../packages/ui/src/ContactPage.tsx)（备注编辑态 :173–214）、[`styles.css`](../../packages/ui/src/styles.css)（`.profile-actions` :5143–5166、触控热区 :6479–6493）；交互基线 [`ui.md`](ui.md) §2.12 / §2.15；上一轮联系人页定稿 [`contact-hifi-20261221.md`](contact-hifi-20261221.md)；可交互高保真 [`contact-note-actions-hifi-20261224.html`](contact-note-actions-hifi-20261224.html)。

---

## 1. 范围

- **只优化**：联系人页（`ContactPage`）备注编辑态卡片底部的「取消 / 保存」两个按钮——主次层级、左右顺序、尺寸与触控、间距与对齐、禁用/保存中状态。
- **保持不变**：备注显示/编辑切换、输入框与 64 标量校验、`N/64` 计数、错误行文案、保存乐观关闭、失败回滚重开、成功 toast「备注已保存。」、焦点恢复、键盘避让、说明文案、全部 i18n 键。
- **不做**：清除入口、返回拦截/草稿确认、重排输入框或计数、常驻 `role="alert"` 错误行的条件渲染改造（既有实现，另列后续）、「修改昵称」编辑态（`AccountPage` 复用同一 `.profile-actions`，本批不改）。
- **范围依据**：用户三次确认聚焦联系人页备注编辑态的两个按钮；无其它备注功能要求。

---

## 2. 现状与问题

现状实现（只读核对）：

- `ContactPage.tsx:196–213`：动作容器 `<div className="profile-actions">`，DOM 顺序为 `保存`（`className="primary"`）在前、`取消`（`className="secondary"`）在后；保存 `disabled={!check.ok || saving}`，取消 `disabled={saving}`，输入框 `disabled={saving}`。
- `styles.css:5146–5166`：
  - `.profile-actions { display:flex; gap:8px; margin-top:8px; }` —— 默认左对齐（无 `justify-content`）。
  - `.profile-actions > button { width:auto; flex:none; min-width:44px; padding:9px 8px; border-radius:10px; font-size:12px; }`
  - `.profile-actions > .primary { border:1px solid var(--accent-ink); background:var(--accent-dim); color:var(--accent-ink); font-weight:400; }` —— 把基础 `.primary`（`--accent` 实心填充 + `--on-accent` 文字 + 700 字重 + 14px）覆盖成了暗底描边小按钮。
- 原始高保真 [`contact-hifi-20261221.html`](contact-hifi-20261221.html) `.form-actions` 的意图是：`justify-content:flex-end`、`取消` 在左、`保存` 在右、`保存` 为填充主按钮（13px / 700 / padding 8×15）、`取消` 为中性描边（13px / 600 / padding 8×13）、`min-height:44`（Android 48）。

| # | 级别 | 问题 | 根因 |
|---|---|---|---|
| 1 | **P1** | **主次倒置**：「保存」被覆盖为暗色描边 + 400 字重的小按钮，与「取消」几乎同级，用户一眼看不出哪个是主操作 | `.profile-actions > .primary` 的 legacy outline 覆盖 |
| 2 | **P1** | **顺序与对齐不符原型**：DOM 与视觉都是「保存」在左、「取消」在右，且整行左对齐；原型是「取消」左、「保存」右并右对齐 | 实现时沿用旧昵称编辑的 DOM 顺序，未按原型 `.form-actions` |
| 3 | **P2** | **尺寸偏小**：两个按钮均 12px 字号、`padding: 9px 8px`、`min-width: 44px`，仅刚好达到 44 触控下限，视觉上像次级标签而非动作按钮 | `.profile-actions > button` 共用的紧凑规则 |
| 4 | **P2** | **间距与节奏**：`margin-top: 8px` 叠在卡片纵向 `gap: 12px` 上，且按钮字号/高度无主次差异；禁用态仅依赖全局 `button:disabled { opacity:.45 }`，无明确规范、无 `aria-busy` 分组语义 | 无备注编辑态专属动作规范 |

> 说明：编辑态错误行 `<p className="report-error" role="alert">` 常驻挂载为本批范围外既有实现，保持不动；如后续做无障碍小批再单独处理。

---

## 3. 定稿规范

### 3.1 布局与顺序

- 编辑态卡片底部一行动作：**左「取消」次按钮、右「保存」主按钮**，整行右对齐。
- 顺序与原型一致：DOM 先 `取消` 后 `保存`（键盘 Tab 顺序：输入框 → 取消 → 保存）。
- 间距：两按钮 `gap: 10px`；动作行 `margin-top: 4px`（卡片纵向 `gap: 12px` 已提供上方节奏，避免再叠 8px 形成过大空白）。
- 排列：`display:flex; justify-content:flex-end; align-items:center; flex-wrap:nowrap;`。
- 窄屏（320 / 375 / 390）两按钮按内容宽 + `min-width:72px` 均能单行容纳；不换行、不拉伸整行。

```
┌──────────────────────────────────────┐
│ 备注                                 │   ← 现有编辑态（本批不改）
│ [ 张家备份联系人               ]     │
│                              8/64    │
│                                      │
│                   [ 取消 ] [ 保存 ]  │   ← 本批：右对齐，取消左 / 保存右
└──────────────────────────────────────┘
最多 64 个字符，仅你可见；留空即删除。   ← 卡片外说明（不改）
```

### 3.2 按钮规格

| 属性 | 取消（次） | 保存（主） |
|---|---|---|
| 类型 | `<button className="secondary">` | `<button className="primary">` |
| 顺序 | 左 | 右 |
| 最小高度 | iOS ≥44pt；Android ≥48dp（`html.keel-platform-android`） | 同左 |
| 最小宽度 | 72px | 72px |
| 左右内边距 | 16px（`padding: 10px 16px`） | 20px（`padding: 10px 20px`） |
| 圆角 | 11px | 11px |
| 字号 / 行高 | 13px / 1.2 | 13px / 1.2 |
| 字重 | 600 | 700 |
| 文字 | `var(--text)` | `var(--on-accent)` |
| 背景 | `transparent` | `var(--accent)`（实心） |
| 边框 | `1px solid var(--border-control)` | `1px solid var(--accent)`（同填充色） |
| 宽度 | `width:auto; flex:none` | `width:auto; flex:none` |
| 按下 | 沿用全局 `button:not(:disabled):active` | 同左 |
| 焦点 | 沿用全局 `:focus-visible` 2px `--focus-ring` + `outline-offset:2px` | 同左 |
| 禁用 | 全局 `button:disabled`：`opacity:.45; cursor:not-allowed` | 同左（保持实心填充 + 透明度变化） |

要点：

- **主次由填充色区分**：保存使用主题既有 `.primary` 语义（`--accent` / `--on-accent`），不再使用 `--accent-dim` 描边；取消保持透明底 + 中性描边。与全应用主按钮语言一致。
- **不再整体拉伸/等宽**：两个内容宽度按钮右对齐，卡片内保持轻量；Android 由平台类统一提升到 48dp，不改变视觉字号。
- **保留原 class 语义**：保存仍 `className="primary"`、取消仍 `className="secondary"`，动作容器补 `contact-note-actions` 以便限定作用域，不误伤 `AccountPage` 昵称编辑。

### 3.3 状态

| 状态 | 输入框 | 取消 | 保存 | 说明 |
|---|---|---|---|---|
| 合法草稿（含空串=删除备注） | 可编辑 | 可用 | 可用（实心 accent） | 空串保存仍按既有逻辑删除备注 |
| 非法草稿（超 64 标量 / 不可见字符） | 可编辑 | 可用 | 禁用（`disabled`，opacity .45） | 错误文案由现有 `noteSaveError \|\| hint` 呈现，不改 |
| 保存中 `saving=true` | 禁用 | 禁用 | 禁用，`aria-busy="true"` 挂在动作容器 | 文案仍为「取消 / 保存」，不显示「保存中…」；无 spinner（乐观关闭逻辑不变） |
| 保存失败回滚重开 | 可编辑 | 可用 | 可用（输入合法时） | 沿用现有 `noteSaveError` + 草稿保留 + 焦点行为 |

- 保存中/非法禁用均只使用全局 `button:disabled` 透明度，不改变填充色，保证「保存」永远是实心主按钮。
- 更高的可访问性补充（不改变逻辑）：动作容器加 `aria-busy={saving}`；不新增 i18n 键、不改按钮文案。

### 3.4 颜色与对比度（沿用现有 token，不新增）

| 项 | 深色 | 浅色 | 对比度 |
|---|---|---|---|
| 保存填充 / 文字 | `--accent` `#5EEAD4` / `--on-accent` `#0B1220` | 同左 | 12.66:1（文字/填充） |
| 取消文字 | `--text` `#E9F4F2`（卡片 `--surface` 叠 `--bg` ≈ `#171E2C`） | `--text` `#0B1220` on `#FFFFFF` | 深 14.85:1 / 浅 18.72:1 |
| 取消边框 | `--border-control` `rgba(233,244,242,.24)` | `--border-control` `#7A8791` | 沿用现有 control token |
| 焦点环 | `--focus-ring` `#5EEAD4` | `--focus-ring` `#0B6E66` | 沿用全局 focus-visible |

- 不新增 token、不硬编码颜色、不改全局 `--accent`/`--on-accent`；浅色主题保存按钮仍为 `#5EEAD4` 实心 + `#0B1220` 文字，与全局 `.primary` 一致。

### 3.5 动效与平台

- 无新增动画；`prefers-reduced-motion` 不受影响。
- iOS/Android 共享同一 DOM/CSS/文案；仅通过 `html.keel-platform-android` 将最小高度升到 48dp（与现有 `.primary,.secondary` 规则一致）。

---

## 4. 实现映射（确认后派共享 UI，实施本稿不改代码）

1. **`ContactPage.tsx`（:196–213）**
   - 动作容器：`<div className="profile-actions contact-note-actions" aria-busy={saving}>`。
   - DOM 顺序改为先 `取消`（secondary，`disabled={saving}`，`onClick={cancelEditing}`）后 `保存`（primary，`disabled={!check.ok || saving}`，`onClick={() => void saveNote()}`）。
   - 输入框、校验、`saveNote`/`cancelEditing`、toast、焦点恢复一行不改。
2. **`styles.css`（在 `.profile-actions` 块 :5143–5166 之后新增，限定作用域，不改旧 `.profile-actions` 规则本身）**

```css
/* Contact note editor actions: Cancel left (neutral), Save right (filled primary). */
.contact-page .contact-note-actions {
  justify-content: flex-end;
  align-items: center;
  gap: 10px;
  margin-top: 4px;
}

.contact-page .contact-note-actions > button {
  width: auto;
  flex: none;
  min-width: 72px;
  min-height: 44px;
  padding: 10px 16px;
  border-radius: 11px;
  font-size: 13px;
  line-height: 1.2;
}

.contact-page .contact-note-actions > .secondary {
  border: 1px solid var(--border-control);
  background: transparent;
  color: var(--text);
  font-weight: 600;
}

.contact-page .contact-note-actions > .primary {
  border: 1px solid var(--accent);
  background: var(--accent);
  color: var(--on-accent);
  font-weight: 700;
  padding-left: 20px;
  padding-right: 20px;
}

html.keel-platform-android .contact-page .contact-note-actions > button {
  min-height: 48px;
}
```

   - 旧 `.profile-actions` / `.profile-actions > .primary` 保留供 `AccountPage` 昵称编辑使用；本批不改昵称编辑视觉。若后续要统一昵称编辑，另开小批。
   - 全局 `button:disabled { opacity:.45 }` 继续生效；`.contact-note-actions` 的选择器特异性（`.contact-page .contact-note-actions > …`）高于旧 `.profile-actions` 规则，确保覆盖顺序与层级。
3. **测试（实现批）**
   - `packages/ui/test/contactPage.test.ts`：断言 `contact-note-actions` 存在；DOM 中 `取消` 在 `保存` 之前；`.contact-page .contact-note-actions > .primary` 含 `background: var(--accent)`、`color: var(--on-accent)`、`font-weight: 700`、`min-height: 44px`；`.secondary` 为透明底 + `--border-control`；容器 `justify-content: flex-end`、`gap: 10px`；Android 48px 规则存在。
   - `chatQuietDockStage2.test.ts` / `chatQuietDock.test.ts` 对旧 `.profile-actions > button` 的 44px 断言继续成立（旧规则未删）；如选择器变更同步更新。
   - `nativeTouch.test.ts` 备注输入属性断言不受影响。
   - 实施后跑 `node --test packages/ui/test/contactPage.test.ts packages/ui/test/chatQuietDockStage2.test.ts packages/ui/test/chatQuietDock.test.ts packages/ui/test/nativeTouch.test.ts`、`npm run typecheck -w @keel/ui`、`git diff --check`。

---

## 5. 验收清单

- [ ] 备注编辑态底部：取消在左、保存在右、整行右对齐，gap 10px。
- [ ] 保存为实心 `--accent` 主按钮 + `--on-accent` 700 字重 13px；取消为透明底中性描边 600 字重 13px；两者 ≥44 高（Android 48）、≥72 宽、圆角 11。
- [ ] 输入合法（含空串）保存可用；非法时保存禁用并保持实心填充 + opacity .45，错误文案不变。
- [ ] 保存中 `aria-busy`、输入框与两按钮禁用；文案仍为「取消 / 保存」。
- [ ] 深/浅色、中/英、375/390 宽度、iOS/Android 下按钮无换行/溢出，对比度达标。
- [ ] 备注保存成功 toast、失败回滚重开、取消恢复、焦点回到「编辑」、键盘避让均不回归。
- [ ] `AccountPage` 昵称编辑的两个按钮视觉不受本批影响；不改任何逻辑/契约/原生壳/版本/构建。
