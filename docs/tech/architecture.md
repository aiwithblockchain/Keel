# Keel 架构：Tauri + WebView + Rust 核心

2026-12-07 定案：后续产品统一用这套架构。参考实现是另一项目的 iOS 客户端（Tauri 2 + React + Rust + iOS 网络扩展），下面的每条结论都在那边验证过。

## 一句话

原生外壳（Tauri 2）+ WebView 里的 React/TypeScript 界面 + 随包编译的 Rust 核心。平台能力走各平台自己的 entitlement、Info.plist 和原生扩展。同一份前端与 Rust 核心复用到 macOS / Windows / Android / iOS。

## 分层

| 层 | 内容 | 位置 |
|---|---|---|
| UI | React + TypeScript，跑在 WebView 里；只通过 Tauri `invoke` 调核心、`listen` 收 UI 事件 | `client/<平台>/src` |
| 核心 | Rust，编译成静态库链进 App，逻辑与数据都在本地 | `crates/` 或 `src-tauri` |
| 原生能力 | 各平台按需：iOS 扩展、entitlement、权限弹窗 | `client/<平台>/src-tauri/ios` 等 |
| 控制面 | 只下发**数据**：JSON、配置、文案、图片 | `workers/` 之类的服务端 |

界面交互、信息架构、组件状态与合规入口的基线见 [交互设计](../design/ui.md)；当前 `packages/ui` 仍是占位实现，不得作为已实现证据。

内核复用范围覆盖 iOS、Android、macOS、Windows 四个壳；桌面接入不需要重写内核。

## 四条红线（写死，评审逐条对）

1. **运行时只下发数据，绝不下发可执行代码**，也不做 Web UI 热更新包。远程 JSON 可以是配置，不能是逻辑。（App Store 2.5.2）
2. **远程内容不能构成功能本身**。审核版本里用户能看到、能用到的功能，必须都在包里；不能靠服务端开关放出隐藏功能。（App Store 2.3.1）
3. **每个原生能力按平台显式声明**：iOS 写 entitlement、Info.plist 用途字符串、隐私清单（PrivacyInfo），需要时加首屏数据声明。不声明就不要用。
4. **共享内核必须同样适用于桌面版**：iOS 线开发的 `keel-core`、`keel-session`、`keel-contracts` 与共享 UI `packages/ui` 不得直接依赖 Tauri、任何平台 SDK（Android JNI、iOS/Objective-C、Windows/macOS 专用库）或移动端专属假设。密钥库、生物识别、防截屏、生命周期、锁定时钟等平台能力必须由壳通过注入的 trait/接口提供，内核不得直接调用平台 API；注入接口放在哪个 crate、用什么形状不限定。桌面版（macOS/Windows）接入时直接复用内核与契约，只新增桌面壳与桌面平台适配。

商业模式：iOS 通过 StoreKit 内购、Android 通过 Google Play Billing；桌面/Web 不提供购买入口（2026-12-16 收窄），各端只做客户端（3.1.3(e)/(f)）。Android 通过 Google Play 分发数字内容按 Play Billing 政策执行，见 [产品需求](../product/requirements.md) 10.9。

## 产品边界（未开始）

Keel 是**身份钱包**：只在本地生成、保管用户自己的身份与通信密钥，不保管、不托管、不代管任何资产。明确不做加密资产支付、收款、转账、代付 gas、发币、兑换、法币出入金、借贷、质押、托管钱包、代签名或任何链上交易入口；会员订阅计费不属于加密资产支付。钱包钥匙路径只作未来兼容预留，钱包模块当前不联网、不查余额、不发起交易（消息与会员等必要联网功能除外）。

这句话必须同时出现在入门文案、设置页“关于”、ToS、隐私政策和商店审核说明里；当前均未落地。

## 运营主体与司法辖区（待法务/运营）

- 运营主体与数据控制者：**美国实体**；主体名称、注册地址、联系方式与税务/合规登记待法务与运营确定。（2026-12-07 已确认方向）
- App Store 发布者名称、隐私政策的数据控制者声明、数据处理协议与商店后台主体信息必须一致，均按该美国实体披露。
- 在主体注册与合规登记完成前，不得对外宣称已具备美国主体资质；跨境传输、税务与银行开户随主体落地。

## 服务端可见范围与审核说明

- 服务端只看到路由与策略所需的元数据（地址、时间、类型档位、密文大小）和密文，不持有解密密钥，也不提供 E2E 内容扫描。
- 举报是内容可见的唯一渠道：举报为地址级；用户主动勾选附带本地解密明文时，服务端才看到该条内容；默认不附带。
- 审核备注必须解释这一点，避免审核员误以为 App 缺少内容审核能力。
- 审核演示模式（demo 身份、示例会话、举报/拉黑路径）必须在审核版本中可见；不设置只有审核员能触发的隐藏功能（App Store 2.3.1）。演示模式仅进入审核演示包，不进入正式包（2026-12-07 已确认）。
- 离线密文保留 7 天且不提供服务端备份/恢复；群聊阶段二采用 MLS（RFC 9420 / `openmls`）；详见 [技术要求](requirements.md) 2.3.7/2.4.6 与 [产品需求](../product/requirements.md) 4.4/6。

## `@keel/ui` 的消费方式

- 各外壳可按需直接消费 `packages/ui/src/index.ts`（`exports` 指向源码），开发时无需先构建；当前尚未接线。
- `npm run build -w @keel/ui` 使用 Vite 库模式产出 `packages/ui/dist/keel-ui.js`，仅作构建校验产物，当前不接入包导出。
- 真正发布独立库时再改为 `dist` + 条件 exports，并同时提供类型声明。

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
ITSAppUsesNonExemptEncryption: <按出口合规结论>  # 含 E2E 加密，是否适用豁免待法务判定；不得默认 false，上传前完成出口合规自分类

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

## App Store 合规清单（审核前逐项确认）

状态口径：未开始 / 待实现 / 待运营 / 待法务 / 待产品确认。未写“已完成”的条目一律视为未完成；本清单不构成法律意见。

### 账号与基础

- [ ] 组织开发者账号（个人账号在 VPN 类目上走不通，其他类目也要看账号类型）— 待运营
- [ ] 需要的 entitlement 提前在开发者后台开通并绑定到 App ID — 待运营
- [ ] 公开可访问的隐私政策 URL，写明美国运营主体为数据控制者 — 待法务 / 待运营
- [ ] App Store 支持 URL、Support 邮箱、Abuse 邮箱 — 待运营
- [ ] 首次使用前展示数据使用说明（收集了什么、给谁、为什么），确认前不发任何外部请求 — 待实现
- [ ] 界面里不出现未声明的隐藏功能；审核版本功能全部可见 — 待实现（审核演示模式）
- [ ] 出口合规：E2E 加密是否适用“仅标准 TLS”的 `false` 结论待法务判定，不得默认 false；按结论设置 `ITSAppUsesNonExemptEncryption`，完成年度自分类报告 — 待法务
- [ ] 外测时 Test Information 里给可用的演示凭据，否则 2.1 被拒 — 待实现
- [ ] 提供两个演示地址的助记词，审核员可登录并互发消息；钱包类 App 常见的 2.1 拒审点 — 待实现

### UGC 与内容安全（1.2）

- [ ] 举报入口：消息、会话、消息请求三处可达 — 待实现
- [ ] 分类：spam / harassment / CSAM / other；CSAM 最高优先级 — 待实现
- [ ] 举报默认不附明文；用户主动勾选才附带本地解密内容 — 待实现
- [ ] 提交回执与举报编号 — 待实现
- [ ] 拉黑、解除、黑名单管理；解除后 24 小时冷却 — 待实现
- [ ] 消息请求的本地关键词/域名过滤 — 待实现
- [ ] 运营后台：队列、SLA、证据访问审计、封禁、CSAM 升级 — 待运营
- [ ] 零容忍 CSAM 说明与 NCMEC 报告流程 — 待法务 / 待运营

### 账号删除（5.1.1(v)）

- [ ] App 内删除账号/身份入口，验证密码，二次确认 — 待实现
- [ ] 默认只清本地；联网时可选删服务端；离线只清本地 — 待实现
- [ ] 选择删服务端时：先签名提交（目录、会员、设备、消息、媒体）→ 再本地擦除 — 待实现
- [ ] 删除说明与保留例外（举报证据、法务保留）— 待实现 / 待法务
- [ ] 与自毁口令区分：前者显式且可选含服务端，后者静默且仅本地 — 待实现

### 订阅（3.1.3）

- [ ] StoreKit / Play Billing 付费墙：自动续订订阅，季度 $105.99（90 天）/ 年度 $359.99（365 天；2026-12-31 用户确认统一），展示周期与权益、自动续订说明 — 待实现
- [ ] 恢复购买与管理订阅（打开系统订阅管理页；取消方式：App Store / 系统设置 → Apple ID → 订阅，Google Play → 付款和订阅 → 订阅）— 待实现
- [ ] Terms 与 Privacy 链接 — 待实现
- [ ] 不引导用户到 App 外购买 iOS 数字内容 — 待实现
- [ ] 退款/拒付把 entitlement `until` 置为过去 — 待实现

### 年龄与资料

- [x] 年龄分级 17+ — 已确认（2026-12-07）
- [x] 不做首启年龄自述 — 已确认（2026-12-07）
- [x] 昵称与头像：本地 `profile` 单行 + 随消息加密信封携带给对端；预置头像池 144 个、不支持上传；服务端不存储、不审核（2026-12-16 定稿，见产品需求 `avatar-and-profile.md` 与技术要求 2.4.9）— 已实现

### Google Play

- [ ] UGC 政策：举报、拉黑、过滤、公开联系方式 — 待实现 / 待运营
- [ ] Data safety 表单与实际数据行为一致 — 待运营
- [ ] 内容分级（IARC）— 待运营
- [ ] 账号删除入口与网页删除说明 — 待实现
- [ ] target API level 与 16 KB 页 — 待实现（构建守卫已覆盖，release 未验证）

## 新项目落地顺序

1. `npm create tauri-app`，选 React + TypeScript，Rust 核心先做空壳。
2. 按上面「iOS 工程链路」建 `src-tauri/ios/`：entitlements、扩展（有原生能力才需要）、`project.yml` 模板。
3. 把「必须在模板里做的几处设置」抄进模板。
4. 本地 debug 包上真机跑通一次（在 `client/ios` 下运行 `npm run tauri:ios:debug:device`），确认签名、能力、首屏都正常。
5. 再走 release + App Store 导出，按合规清单逐项打勾。
