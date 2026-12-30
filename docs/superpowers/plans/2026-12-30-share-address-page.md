# 分享地址独立页 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 首页分享按钮打开新的全屏「分享你的地址」页，直接展示本人账号地址与二维码。

**Architecture:** 抽出 `ShareAddressCard` 共享组件（New chat 与分享页共用）；在 Chats 页面栈新增 `shareAddress` 页与 `ShareAddressScreen`；删除旧的「分享跳 Settings 账户页」入口管道。

**Tech Stack:** React 19 + TypeScript（`packages/ui` 共享 UI），`node --test` 源码断言测试。

**Spec:** `docs/superpowers/specs/2026-12-30-share-address-page-design.md`

## Global Constraints

- 共享 UI 单实现（`packages/ui`），iOS/Android 同步生效。
- 复用既有 i18n 键与 `.new-chat-share-*` / `.new-chat-copy` 样式类，不新增 i18n 键。
- 不改 `docs/design/*`（有其他会话未提交改动）。
- 平台开发直接写主树 `main`；不推送远端。
- 不提交 commit，由主 PM 统一核对后决定。

## Review Focus

- 首页分享按钮在 Chats 空态/有会话/有请求时都应打开新页（入口在页头，与列表状态无关）。
- 新页打开后底部 tab 隐藏、原生导航栏显示返回 + 标题，系统返回/边缘滑动返回均回 Chats 根页。
- `ownAddress` 为空（会话尚未就绪）时页面不崩溃、不渲染空二维码。
- 从分享页返回后 Chats 列表状态不丢失、不误触发 Settings 重挂载。
- New chat 页分享卡的复制禁用（地址查询/发送中）与复制反馈行为保持不变。

---

### Task 1: 抽出 ShareAddressCard 并接入 NewChatScreen

**Files:**
- Create: `packages/ui/src/ShareAddressCard.tsx`
- Modify: `packages/ui/src/NewChatScreen.tsx`
- Test: `packages/ui/test/layoutRedesign.test.ts`

**Interfaces:**
- Produces: `export function ShareAddressCard({ t, address, copyDisabled = false }: { t: Strings; address: string; copyDisabled?: boolean })`
- Consumes: `AddressQr`, `displayAddress`, `copyAddressText`, `Strings`

- [ ] **Step 1: 创建 `ShareAddressCard.tsx`**

把 `NewChatScreen.tsx:743-777` 的 `.new-chat-share-card` 区块原样迁入（含 `new-chat-share-qr`、`new-chat-share-title`、`new-chat-share-address mono`、`secondary new-chat-copy`、`hint new-chat-copy-notice` 的 `role="status" aria-live="polite"`），组件内维护 `copyNotice` state、2400ms 清除定时器（卸载清理）与 `copyAddressText(address)` 复制（成功 `t.settings.address.copied`，失败 `t.settings.address.copyFailed`）；复制按钮 `disabled={copyDisabled}`。

- [ ] **Step 2: 改 `NewChatScreen.tsx`**

- 引入 `ShareAddressCard`；把 `.new-chat-share-card` 区块替换为 `<ShareAddressCard t={t} address={ownAddress} copyDisabled={busy !== null} />`（保留外层 `.new-chat-share-block`、`sharePrompt`、`shareHint` 与 `ownAddress` 条件）。
- 删除 `copyNotice` state、对应定时 effect、`copyOwnAddress` 函数、不再使用的 `AddressQr` 与 `copyAddressText` 导入（`displayAddress` 仍被 prefill 使用，保留）。

- [ ] **Step 3: 更新 `layoutRedesign.test.ts`**

- 顶部增加 `const shareCard = source("../src/ShareAddressCard.tsx");`。
- 原先对 `newChat` 的 `.new-chat-share-card` / `qr-frame new-chat-share-qr` / `new-chat-share-title` / `new-chat-share-address mono` / `new-chat-copy` / `copyAddressText` / `copyNotice` / `displayAddress(ownAddress)` 断言改为针对 `shareCard`；`newChat` 侧改为断言包含 `<ShareAddressCard`、`address={ownAddress}`、`copyDisabled={busy !== null}`、`new-chat-share-block`、`t.newChat.sharePrompt`、`t.newChat.shareHint`。
- 注意 `newChat` 仍含 `displayAddress(value)`（预填）断言保留。

- [ ] **Step 4: 跑定向测试与类型检查**

Run: `cd packages/ui && node --test test/layoutRedesign.test.ts test/contrast.test.ts && npm run typecheck`
Expected: 全部 PASS。

---

### Task 2: 新增 shareAddress 页、路由与入口接线

**Files:**
- Create: `packages/ui/src/ShareAddressScreen.tsx`
- Modify: `packages/ui/src/backRouter.ts`、`packages/ui/src/edgeSwipeBack.ts`、`packages/ui/src/AppTabs.tsx`、`packages/ui/src/SettingsScreen.tsx`、`packages/ui/src/styles.css`
- Test: `packages/ui/test/shareAddress.test.ts`（新建），并更新 `appTabs.test.ts`、`backRouter.test.ts`、`edgeSwipeBack.test.ts`、`layoutRedesign.test.ts`、`accountDeletion.test.ts`、`pushPrompt.test.ts`、`chatsDeleteTransition.test.ts`

**Interfaces:**
- Produces: `TabPage` 新增 `{ kind: "shareAddress" }`；`openShareAddressPage(state: TabsState): TabsState`；`ShareAddressScreen({ t, ownAddress, onBack }: { t: Strings; ownAddress: string | null; onBack: () => void })`
- Consumes: `ShareAddressCard`（Task 1）

- [ ] **Step 1: `backRouter.ts`**

- `TabPage` 增加 `| { kind: "shareAddress" }`。
- 新增 `openShareAddressPage(state)`: `activateTab(state, "chats")`；栈顶已是 `shareAddress` 时原样返回；否则 `pushPage(resetStack(activated, "chats"), "chats", { kind: "shareAddress" })`。
- `pageHidesTabs` 的 `kind` 判断加入 `"shareAddress"`。

- [ ] **Step 2: `edgeSwipeBack.ts`**

`edgeSwipeRouteCovered` 的 Chats 分支加入 `page?.kind === "shareAddress"`。

- [ ] **Step 3: 创建 `ShareAddressScreen.tsx`**

- 结构：`.page` > `.chats-head`（返回按钮 `className="icon-btn"`、`aria-label={t.back}`、`data-native-action="back"`、`<BackIcon />`、`onClick={onBack}`；`<h1>{t.chats.shareAddress}</h1>`）> `.content.share-address`。
- 订阅 `platform.subscribeBackButton(() => { onBackRef.current(); return true; })`（`onBackRef` 每渲染更新，写法同 `NewChatScreen.tsx:268-279`）。
- `ownAddress` 存在时渲染 `<ShareAddressCard t={t} address={ownAddress} />`；为空时渲染 `<p className="hint" role="status">{t.profile.loading}</p>`。

- [ ] **Step 4: `AppTabs.tsx` 接线并删除旧管道**

- 引入 `ShareAddressScreen` 与 `openShareAddressPage`。
- `pageFor` 增加 `if (page.kind === "shareAddress") return <ShareAddressScreen t={t} ownAddress={address} onBack={() => pop(tab)} />;`
- `openShareAddress()` 改为 `setTabs((current) => openShareAddressPage(current))`。
- 删除 `accountEntry` state、`accountToken` ref、`returnFromShare()`、`chatsRootActive` 的 `accountEntry === null`、`openTab` 中 `accountEntry` 相关分支，以及传给 `SettingsScreen` 的 `accountEntry` / `onAccountShareBack`。

- [ ] **Step 5: `SettingsScreen.tsx` 删除旧管道**

- 删除 `accountEntry` / `onAccountShareBack` props 及类型、`accountFromShareRef`、监听 `accountEntry` 的 effect、`leaveAccount()` 与 `pageRef.current === "account" && accountFromShareRef.current` 分支；页头返回与系统返回 `action.page === "root"` 统一 `setPage("root")`。

- [ ] **Step 6: `styles.css`**

新增 `.share-address`：`display:flex; flex-direction:column; align-items:center; gap:16px;`（卡片沿用 `.new-chat-share-card` 宽度 100%）。

- [ ] **Step 7: 更新既有测试**

- `appTabs.test.ts`：`pageHidesTabs` 增加 `pushPage(initialTabsState(), "chats", { kind: "shareAddress" }) === true`；paywall 测试删除/改写对 `openShareAddress` 清 `accountEntry`、`openTab` 中 `accountEntry`、`accountEntry={accountEntry}` 的断言，改为断言 `onShareAddress={() => openShareAddress()}`、`openShareAddressPage`、`accountEntry` 已移除。
- `backRouter.test.ts`：新增 `openShareAddressPage` 用例（激活 Chats、清旧栈、重复打开 no-op、pop 后 tab 恢复）。
- `edgeSwipeBack.test.ts`：`shareAddress` 返回 true。
- `layoutRedesign.test.ts`：原「Share your address reaches the existing account page…」测试改为断言新页：`openShareAddressPage`、`pageFor` 渲染 `ShareAddressScreen`、页头 `data-native-action="back"` 与 `t.chats.shareAddress`、`ShareAddressCard`、`leaveAccount`/`accountFromShareRef`/`onAccountShareBack` 已移除。
- `accountDeletion.test.ts`：删除 `accountEntry` / `onAccountShareBack` / `if (!accountEntry)` 断言。
- `pushPrompt.test.ts`：`chatsRootActive` 正则去掉 `accountEntry === null`。
- `chatsDeleteTransition.test.ts`：`openTab` 断言更新为仅剩 re-tap 分支（`setSettingsKey` 1 次、`!accountDeleteFlowActive` 1 次，删除 `accountEntry` 断言）。
- 新建 `shareAddress.test.ts`：覆盖 `ShareAddressCard`（QR/标题/地址/复制按钮/`copyAddressText`/`role="status"`/`copyDisabled`）、`ShareAddressScreen`（返回订阅、`t.chats.shareAddress`、`ShareAddressCard`）、`AppTabs` 接线与 `SettingsScreen` 无 `accountEntry`。

- [ ] **Step 8: 跑定向测试与类型检查**

Run: `cd packages/ui && node --test test/shareAddress.test.ts test/appTabs.test.ts test/backRouter.test.ts test/edgeSwipeBack.test.ts test/layoutRedesign.test.ts test/accountDeletion.test.ts test/pushPrompt.test.ts test/chatsDeleteTransition.test.ts test/nativeChrome.test.ts && npm run typecheck`
Expected: 全部 PASS。
