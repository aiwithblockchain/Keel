# 分享地址页底部三按钮与二维码居中 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 分享地址页（`ShareAddressScreen`）二维码垂直居中屏幕中心，底部原 tab 栏位置放「扫一扫 / 复制 / 保存二维码」三个按钮；扫一扫识别后进入新建聊天并预填地址；保存二维码把 PNG 写入系统相册。

**Architecture:** 共享 UI（`packages/ui`）负责页面布局、二维码 PNG 生成与交互；`PlatformAdapter` 新增可选 `saveImageToGallery(pngBase64, fileName)`；Android 用 MediaStore（minSdk 30 免权限），iOS 用 Photos/UIKit 写入相册，dev 适配器用浏览器下载。

**Tech Stack:** React 19 + TypeScript，`node --test`，Tauri 2（Rust + Kotlin / Rust + objc2）。

**Spec:** `docs/superpowers/specs/2026-12-30-share-address-page-design.md`

## Global Constraints

- 共享 UI 单实现，iOS / Android 同步生效。
- 不新增第三方依赖到根清单；`base64` 已在锁文件中（0.23.1），客户端 Cargo.toml 如已无直接依赖可添加该版本。
- 保存图片失败必须失败关闭（不写半截文件、不显示成功）。
- 不改 `docs/design/*`（其他会话未提交改动）。
- 不 commit、不 push。
- 中文文案「扫一扫 / 复制 / 保存二维码」，英文 "Scan / Copy / Save QR"。

## Review Focus

- 未登录/地址未就绪（`ownAddress` 为空）时按钮禁用、不崩溃。
- 扫码从分享页发起后识别到地址应打开新建聊天页并预填地址（大写显示形式）；取消扫码回到分享页。
- 扫码覆盖层里手动输入地址应打开新建聊天页并聚焦地址框。
- 保存二维码生成白底深色模块 PNG（含静区），保存成功/失败有 `role="status"` 反馈；重复保存不崩溃。
- 底部按钮栏位于原 tab 栏位置（底部安全区之上），不遮挡内容；二维码中心位于屏幕垂直中心附近。

---

### Task A: 共享 UI（contracts + packages/ui）

**Files:**
- Modify: `packages/contracts/src/platform.ts`（新增可选 `saveImageToGallery?(pngBase64: string, fileName: string): Promise<boolean>`，缺失即不支持）
- Modify: `packages/ui/src/devAdapter.ts`（实现 `saveImageToGallery`：生成 Blob 下载，失败返回 false）
- Modify: `packages/ui/src/NavIcons.tsx`（新增 `CopyIcon`、`SaveImageIcon`，24×24 线性 1.8）
- Modify: `packages/ui/src/i18n.ts`（新增 `shareAddress: { scan, copy, save, saved, saveFailed }` 中英文）
- Create: `packages/ui/src/qrImage.ts`（`qrPngBase64(value: string): string | null`：用 `qrMatrix` 画 canvas，白底 `#FFFFFF`、模块 `#0B1220`，整数倍模块像素，输出 PNG base64）
- Modify: `packages/ui/src/ShareAddressScreen.tsx`（重做布局与三按钮；props 增加 `core`、`onScanRequest?`）
- Modify: `packages/ui/src/AppTabs.tsx`（传 `core`/`onScanRequest`；`scannedAddress` 在 `shareAddress` 页时打开 New chat；`addressFocusRequest` 变化时打开 New chat 并 `focusOnMount`）
- Modify: `packages/ui/src/NewChatScreen.tsx`（新增 `focusOnMount?` / `onFocusOnMountConsumed?`）
- Modify: `packages/ui/src/styles.css`（`.share-address` 网格居中、`.share-address-qr`、`.share-address-meta`、`.share-address-notice`、`.share-address-actions`、`.share-address-action`）
- Tests: `packages/ui/test/shareAddress.test.ts`、`layoutRedesign.test.ts`、`appTabs.test.ts`、`nativeChrome.test.ts`（如需）及新增 qrImage 用例

**Interfaces:**
- `PlatformAdapter.saveImageToGallery?(pngBase64: string, fileName: string): Promise<boolean>`
- `ShareAddressScreen({ t, core, ownAddress, onBack, onScanRequest })`
- 底部按钮 DOM：`.share-address-actions` > `button.share-address-action` ×3（扫一扫仅在 `scanEntryAvailable` 为真时渲染，与 New chat 一致）

### Task B: Android 原生保存

**Files:**
- Create: `client/android/src-tauri/gen/android/app/src/main/java/com/huaxia/keel/KeelImageSave.kt`（`@JvmStatic fun savePng(context: Context, base64: String, fileName: String): Boolean`，MediaStore Images 写入 `Pictures/Keel`，失败删除占位）
- Modify: `client/android/src-tauri/src/platform/android/bridge.rs`、`mod.rs`、`stub.rs`
- Modify: `client/android/src-tauri/src/commands.rs`、`lib.rs`（新增 `save_image(png_base64: String, file_name: String) -> Result<bool, CommandError>`，debug 与 release 列表都注册）
- Modify: `client/android/src/platform.ts`（`saveImageToGallery` 调 `invoke<boolean>("save_image", { pngBase64, fileName })`，异常返回 false）
- Tests: `client/android/src/platform.test.ts` 与 Rust 侧单元测试（文件名/输入校验）

### Task C: iOS 原生保存

**Files:**
- Modify: `client/ios/src-tauri/src/commands.rs`、`lib.rs`（新增 `save_image` 命令，debug/release 列表都注册）
- Create: `client/ios/src-tauri/src/image_save.rs`（base64 解码 PNG → `UIImage` → 写入相册；权限拒绝/失败返回 false；主线程执行）
- Modify: `client/ios/src/platform.ts`（`saveImageToGallery` 调 `invoke<boolean>("save_image", ...)`，异常返回 false）
- Modify: `client/ios/src-tauri/Info.ios.plist`、`Info.staging.plist`、`Info.production.plist`、`client/ios/src-tauri/gen/apple/keel-ios_iOS/Info.plist`（新增 `NSPhotoLibraryAddUsageDescription`）
- Tests: `client/ios/src/platform*.test.ts`（按现有模式）

**验证：**
- `cd packages/ui && node --test test/shareAddress.test.ts test/layoutRedesign.test.ts test/appTabs.test.ts test/backRouter.test.ts test/edgeSwipeBack.test.ts test/contrast.test.ts test/nativeChrome.test.ts && npm run typecheck`
- `cd client/android/src-tauri && cargo test`（定向平台测试）
- `cd client/ios/src-tauri && cargo check --target aarch64-apple-ios`
- Android debug APK 构建并安装 `emulator-5554` 验收：二维码居中、底部三按钮、复制反馈、保存二维码出现在系统相册、扫一扫入口。
