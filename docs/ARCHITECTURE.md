# Keel 架构：Tauri + WebView + Rust 核心

2026-12-07 定案：后续产品统一用这套架构。参考实现是 `/Users/wesley/ai/veyl/client/iOS`（Tauri 2 + React + Rust + iOS 网络扩展），下面的每条结论都在那边验证过。

## 一句话

原生外壳（Tauri 2）+ WebView 里的 React/TypeScript 界面 + 随包编译的 Rust 核心。平台能力走各平台自己的 entitlement、Info.plist 和原生扩展。同一份前端与 Rust 核心复用到 macOS / Windows / Android / iOS。

## 分层

| 层 | 内容 | 位置 |
|---|---|---|
| UI | React + TypeScript，跑在 WebView 里；只通过 `invoke` 调后端 | `client/<平台>/src` |
| 核心 | Rust，编译成静态库链进 App，逻辑与数据都在本地 | `crates/` 或 `src-tauri` |
| 原生能力 | 各平台按需：iOS 扩展、entitlement、权限弹窗 | `client/<平台>/src-tauri/ios` 等 |
| 控制面 | 只下发**数据**：JSON、配置、文案、图片 | `workers/` 之类的服务端 |

## 三条红线（写死，评审逐条对）

1. **运行时只下发数据，绝不下发可执行代码**，也不做 Web UI 热更新包。远程 JSON 可以是配置，不能是逻辑。（App Store 2.5.2）
2. **远程内容不能构成功能本身**。审核版本里用户能看到、能用到的功能，必须都在包里；不能靠服务端开关放出隐藏功能。（2.3.1）
3. **每个原生能力按平台显式声明**：iOS 写 entitlement、Info.plist 用途字符串、隐私清单（PrivacyInfo），需要时加首屏数据声明。不声明就不要用。

商业模式：iOS 通过 StoreKit 内购；macOS / Windows / Android / Web 走网页购买，各端只做客户端（3.1.3(e)/(f)）。

## iOS 工程链路

Tauri 的 iOS 工程是生成的，**源文件只有两个**，其余都是产物：

```
client/iOS/
  scripts/build-libbox.sh        # 原生库构建（可选，按项目需要）
  scripts/regen-ios-project.sh   # 从模板重新生成 gen/apple
  src-tauri/
    tauri.conf.json              # version / identifier / developmentTeam
    ios/project.yml              # 唯一模板（含 handlebars 变量）
    ios/<App>.entitlements       # 主 App 能力
    ios/tunnel/                  # 扩展源码 + Info.plist + entitlements
    gen/apple/                   # 生成物：project.yml / .xcodeproj / Info.plist
```

要点：

- 改 `ios/project.yml`（模板）后必须 `bash scripts/regen-ios-project.sh`；只改 `gen/apple/project.yml` 会在下次重新生成时丢失。
- 重新生成后工程文件由 xcodegen 写出；手工改过 `gen/apple` 下的东西同样会被覆盖。
- **版本只有 `tauri.conf.json` 的 `"version"` 一个来源**，它同时喂给 `MARKETING_VERSION` 和 `CURRENT_PROJECT_VERSION`。
- 改版本号后必须重跑 `regen-ios-project.sh`：Tauri CLI 只同步构建号（`CURRENT_PROJECT_VERSION`），不会改两个 target 的 `MARKETING_VERSION`，扩展会因此和主 App 版本不一致而被 App Store 拒绝。
- 扩展的 Info.plist 里 `CFBundleShortVersionString` 必须写 `$(MARKETING_VERSION)`，不要写死。

## 必须在模板里做的几处设置

```yaml
# 主 App target
ENABLE_USER_SCRIPT_SANDBOXING: NO   # Xcode 27 默认开脚本沙箱，会拒绝 Rust 构建脚本读 gen/apple/.tauri
ITSAppUsesNonExemptEncryption: <按出口合规结论>  # 含 E2E 加密，不能默认 false；上传前完成出口合规自分类

# 扩展 target
OTHER_SWIFT_FLAGS: "$(inherited) -Xcc -Wno-nullability"  # 仅当核心是 gomobile 包装的 Go 库时需要
```

Rust 构建脚本那一相设 `basedOnDependencyAnalysis: false`，否则 Xcode 可能跳过重编，产出陈旧二进制。

## 构建与发布

```bash
cd client/iOS
npx tauri ios build --target aarch64 --ci --export-method app-store-connect
```

产物：`src-tauri/gen/apple/build/<name>.ipa`（Apple Distribution 签名）+ 同目录 `.xcarchive`。

上传：Transporter.app 拖入 IPA，或 `xcrun altool --upload-app -f <ipa> -t ios --apiKey <KEY> --apiIssuer <ISSUER>`。

顺序不能错：App Store Connect 先建 App 记录（选好 bundle ID）→ 上传 → 等处理 → 内测加人（无需审核）→ 外测填 Test Information（Beta App Review）。

## 已踩过的坑

| 现象 | 原因 | 处理 |
|---|---|---|
| `failed to read .tauri/cli-options-server.json` | 两个 `tauri ios` 构建同时跑，先退出的会删共享文件 | 全局串行，同一时刻只允许一个 iOS 构建 |
| `Sandbox: node deny file-read-data .tauri/...` | Xcode 27 脚本沙箱 | 模板加 `ENABLE_USER_SCRIPT_SANDBOXING: NO` |
| 扩展版本 `1.0.2` ≠ 主 App `1.0.3`，上传被拒 | 只改了 `tauri.conf.json`，没重新生成工程 | 改版本后跑 `regen-ios-project.sh` |
| 导出后 IPA 的构建号不是本地写的值 | `ExportOptions.plist` 里 `manageAppVersionAndBuildNumber: true`，Xcode 会重排 | 以 App Store Connect 显示为准 |
| 每个构建都要答出口合规 | Info.plist 缺键 | 加 `ITSAppUsesNonExemptEncryption` |
| gomobile 头文件成片 nullability 告警 | 生成的 `Libbox.objc.h` 与 NSObject 声明冲突 | 扩展 target 加 `-Xcc -Wno-nullability`，属于构建产物问题，不要改头文件 |

## App Store 合规清单

- [ ] 组织开发者账号（个人账号在 VPN 类目上走不通，其他类目也要看账号类型）
- [ ] 需要的 entitlement 提前在开发者后台开通并绑定到 App ID
- [ ] 公开可访问的隐私政策 URL
- [ ] 首次使用前展示数据使用说明（收集了什么、给谁、为什么），确认前不发任何外部请求
- [ ] 界面里不出现未声明的隐藏功能；审核版本功能全部可见
- [ ] 出口合规：E2E 加密不适用「仅标准 TLS」的 `false` 结论，按法务 / 自分类结论设置 `ITSAppUsesNonExemptEncryption`
- [ ] 外测时 Test Information 里给可用的演示凭据，否则 2.1 被拒

## 新项目落地顺序

1. `npm create tauri-app`，选 React + TypeScript，Rust 核心先做空壳。
2. 按上面「iOS 工程链路」建 `src-tauri/ios/`：entitlements、扩展（有原生能力才需要）、`project.yml` 模板。
3. 把「必须在模板里做的几处设置」抄进模板。
4. 本地 debug 包上真机跑通一次（`npx tauri ios build --debug`），确认签名、能力、首屏都正常。
5. 再走 release + App Store 导出，按合规清单逐项打勾。
