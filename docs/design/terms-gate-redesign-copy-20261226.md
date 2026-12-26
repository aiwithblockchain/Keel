# TermsGate 重设计双语文案表

- 日期：2026-12-26
- 范围：条款更新门禁页（`TermsGate`）重设计；只改展示与标签，不改条款正文、隐私政策、社区准则与同意状态机。
- 对应规格：`docs/design/terms-gate-redesign-20261226.md`（§10 文案实现建议）
- 对应高保真：`docs/design/terms-gate-redesign-20261226.html`

## 1. 门禁页文案

| Key | 中文（zh-Hans） | English（en） | 状态 | 用途 / 说明 |
| --- | --- | --- | --- | --- |
| `terms.title` | 条款已更新 | Updated terms | 保留 | 页面 H1，同时作为对话框可访问名称 |
| `terms.body` | 《服务条款》、《隐私政策》或《社区准则》有变更。接受当前版本后才能继续。 | The Terms of Service, Privacy Policy or Community Guidelines changed. Accept the current version to continue. | 保留 | 说明变更范围与继续条件；法律含义不变 |
| `terms.versionAccepted` | 已接受版本 | Accepted version | **新增** | 版本文档卡第一行标签；与数值 1 组成 `dt`/`dd` |
| `terms.versionCurrent` | 当前版本 | Current version | **新增** | 版本文档卡第二行标签；与数值 2 组成 `dt`/`dd`；数值用 `--accent-ink` 强调 |
| `terms.accept` | 接受并继续 | Accept and continue | **已批准采用**（原：接受 / Accept） | 主按钮；用户 2026-12-26 已批准改用新文案，中英文同步，布局与层级不变 |
| `terms.accepting` | 正在接受… | Accepting… | 保留 | 忙碌态主按钮文案，与旋转指示器并用；按钮仍禁用 |
| `terms.acceptFailed` | 无法记录你的接受，请重试。 | Couldn’t record your acceptance. Try again. | 保留 | 失败态错误条，`role="alert"`；英文使用弯引号 `’` |
| `terms.exportDelete` | 导出并删除身份 | Export and delete identity | 保留 | 次按钮；进入现有 `AccountDeletionPage`，不新增确认或分支 |

## 2. 旧版单行版本文案（保留兼容，不再渲染）

| Key | 中文（zh-Hans） | English（en） | 状态 | 说明 |
| --- | --- | --- | --- | --- |
| `terms.version(accepted, current)` | 已接受版本 {accepted} · 当前版本 {current} | Accepted version {accepted} · current version {current} | 保留函数，不再在门禁页显示 | 现有 `termsAcceptance.test.ts` 断言 `terms.version(1, 2)` 非空，`Strings.terms` 类型也保留该函数；门禁用两行 `dt`/`dd` 代替单行提示 |

示例（仅用于理解旧值，原型不显示）：

- zh-Hans：`已接受版本 1 · 当前版本 2`
- en：`Accepted version 1 · current version 2`

## 3. 读屏与视觉提示

| 位置 | 读屏/无障碍读法 | 视觉 |
| --- | --- | --- |
| 对话框 | 名称为 `terms.title`；`role="dialog"`、`aria-modal="true"` | 全屏阻断页，无关闭/返回/遮罩 |
| 图标块 | 不朗读（`aria-hidden="true"`） | 24px 文档轮廓图标，仅作视觉锚点 |
| 版本文档卡 | `<dl>` 顺序读出「已接受版本 1」「当前版本 2」 | 两行回执式记录；当前版本数值用 `--accent-ink`，不只靠颜色区分 |
| 主按钮 | `terms.accept`；忙碌时 `terms.accepting` + `aria-busy="true"` | Signal 主按钮；忙碌时 16px 指示器 + 文案 |
| 次按钮 | `terms.exportDelete` | 描边次按钮，不用红色，不与主按钮竞争 |
| 错误条 | `role="alert"`，立即播报 `terms.acceptFailed` | 告警图标 + 错误容器，位于按钮上方 |

## 4. 排版约束

- 中英文都不做省略号截断、不用写死高度。
- 中文标题 4 字；英文标题单行；正文与版本标签允许自然换行。
- 英文正文约 3 行（390px 宽），中文正文约 2 行；版本文档卡标签在 320px 与 200% 字号下允许折成两行。
- 按钮文案允许换行；主按钮「接受并继续」/「Accept and continue」建议保持单行，空间不足时自然换行，不缩小字号。
- 不使用 emoji、不添加未在表中列出的文案（例如「稍后再说」「关闭」「跳过」一律禁止：门禁没有这些出口）。

## 5. 不修改的关联文案

- 《服务条款》、《隐私政策》、《社区准则》的文档正文与版本日期：不改。
- `AccountDeletionPage` 的导出/删除流程文案：不改。
- 首启同意页、锁定页、登录页文案：不改。
- `TERMS_VERSION` 数值：不在本次设计/文案范围；按用户要求已于 2026-12-26 回退为 1（开发阶段不拦截老测试机；正式发布前再统一升 2 并要求重新接受），实现落地以 2026-12-26 回退口径为准。
