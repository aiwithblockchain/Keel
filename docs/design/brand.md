# Keel 品牌与 Logo

> 2026-12-07 定稿方向 C（K 字母标）。资产文件在 [`design/logo/`](../../design/logo/)。

## 1. 品牌概念

Keel（龙骨）是船体最不显眼、却决定稳定与方向的结构。品牌要传达的是：**不张扬的稳定、默认的私密、可靠的方向感**。

K 标的构成：

- 竖笔 = 龙骨，向下扎根。
- 两臂 = 船体与横梁，形成结构。
- 青色上臂 = 加密信号，是主标与日常界面的强调色；Brass 仅用于会员/高级场景。

语气：克制、成熟、私密、可靠。不卖萌，不炫技，不用盾牌/锁/聊天气泡这类通用符号。

## 2. 标志组成

| 资产 | 文件 | 用途 |
|---|---|---|
| 主图标 | [`keel-icon.svg`](../../design/logo/keel-icon.svg) | iOS / Windows / 通用 1024 主文件，满幅海军蓝 |
| 浅色图标 | [`keel-icon-light.svg`](../../design/logo/keel-icon-light.svg) | 浅色表面、浅色 favicon、浅色主题 |
| 单色标 | [`keel-icon-monochrome.svg`](../../design/logo/keel-icon-monochrome.svg) | Android 主题图标、通知、单色印刷 |
| Android 前景 | [`keel-android-foreground.svg`](../../design/logo/keel-android-foreground.svg) | 自适应图标前景层，透明底 |
| Android 背景 | [`keel-android-background.svg`](../../design/logo/keel-android-background.svg) | 自适应图标背景层，纯海军蓝 |
| macOS 图标 | [`keel-icon-macos.svg`](../../design/logo/keel-icon-macos.svg) | 1024 圆角方，四周留 80px |
| 横版组合（深底） | [`keel-lockup.svg`](../../design/logo/keel-lockup.svg) | 深色背景、启动页、官网 |
| 横版组合（浅底） | [`keel-lockup-light.svg`](../../design/logo/keel-lockup-light.svg) | 浅色背景、文档、邮件签名 |

字标为自定义描边路径，不是普通字体排版；不要用其它字体重新打字替代。

## 3. 颜色

配色口径：主配色为 **4 个**——Keel Navy、Ice、Signal Teal、Deep Teal；**Brass 是唯一的受限辅助色**，只用于会员/高级场景，不进入主标与日常界面。Deep Teal 用于浅色背景上的强调（浅色版 Logo / favicon）。

| 名称 | 值 | 用途 |
|---|---|---|
| Keel Navy | `#0B1220` | 主背景、主图标底色 |
| Ice | `#E9F4F2` | 深色背景上的主图形与字标 |
| Signal Teal | `#5EEAD4` | 深色背景上的强调色（K 的上臂） |
| Deep Teal | `#0D9488` | 浅色背景上的强调色（浅色版 Logo / favicon） |
| Brass | `#E8B86D` | 唯一的受限辅助色；仅会员/高级场景，不进入主标与日常界面 |

不要给主标加渐变、阴影、描边或其它颜色。青色只保留在 K 的上臂。

## 3.1 字体（2026-12-11 定稿，用户拍板）

| 用途 | 字体 | 说明 |
|---|---|---|
| 拉丁界面与正文 | Inter | 与品牌 sheet 一致；结构克制，适合长文 |
| 中文界面与正文 | 系统无衬线栈 | PingFang SC / Noto Sans SC / Microsoft YaHei，不额外带中文字体 |
| 代码、聊天地址、密钥等 | 系统等宽栈 | `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` |

- 授权：Inter 为 SIL Open Font License 1.1，可随客户端与官网发布；**自托管 WOFF2，不引用外部 CDN**。
- 回退栈：`"Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`；中文交给系统字体，无需裁剪子集。
- 字标仍是自定义矢量路径，**不随界面字体化**，也不要用界面字体重新排字标。

## 4. 图标规格

| 平台 | 规格 |
|---|---|
| iOS | 1024×1024 满幅 PNG，系统自动切圆角；不要预切圆角 |
| Android | 自适应图标：1080×1080 前景（透明，K 在 66% 安全区内）+ 背景纯色 `#0B1220`；另出单色层用于 Android 13+ 主题图标 |
| macOS | 1024×1024，圆角方 864×864，四周 80px 透明留白，圆角半径 200 |
| Windows | 1024×1024 主文件导出 256/128/64/48/32/16 的 ICO |
| Web favicon | 32×32 与 16×16；16px 只用 K，不带字标 |

**比例（2026-12-15 调整）**：主图标 K 字形在 1024 画布上**高 64%、宽 48.4%**（原 40%×53%，桌面偏小；曾试 76% 等比放大，笔画被撑到 86px 显得笨重，弃用）。放大的方式为**光学尺寸**：只放大字形外框，笔画保持品牌原始 **60px**（组内 `scale(1.24033)` + `stroke-width=48.37`），左右留白约 264px、上下 185px，仍高于 §5 的 60px 下限。参考同屏第三方图标实测字形高 56–66%（Session ≈66%、X ≈66%、支付宝 ≈60%），64% 落在该舒适带内。macOS 圆角方（864）内 K 高 **70%**（605px），笔画同为 60px。Android 自适应前景以 72dp 可见区为基准，K 高 **64%（46.1dp）**、笔画 6%（43px@1080），对角线 ≈578px < 66dp 安全圆（660px@1080）；传统 mipmap、圆角图标、单色层与 iOS 同步。以后改主标只调 `design/logo/*.svg` 再重导出，不要单独改 PNG。

导出清单：1024、512、180、120、64、32、16 PNG；iOS Asset Catalog、Android mipmap/adaptive、macOS `.icns`、Windows `.ico` 由各端构建步骤生成。

## 5. 使用规则

- **最小尺寸**：图标不小于 24px；16px 只用于 favicon；横版组合不小于 120px 宽。
- **留白**：图标四周至少保留 1 个竖笔宽度（1024 主文件中为 60px）；横版组合四周至少保留 1 个字标笔画宽度（30px）。
- **深/浅背景**：深底用 `keel-lockup.svg`，浅底用 `keel-lockup-light.svg`；不要把 Ice 字标直接放在白底上。
- **禁止**：旋转、倾斜、拉伸、改变 K 的比例、把青色上臂改成其它颜色、给图形加外框或阴影、用文字重新排字标。
- **单色场景**：用 `keel-icon-monochrome.svg`，由系统或印刷方统一着色。

## 6. 导出产物

`design/logo/export/` 已生成（2026-12-07）：

- `ios/AppIcon-*.png`：1024 / 180 / 167 / 152 / 120 / 87 / 80 / 76 / 60 / 58 / 40 / 29 / 20；1024 无 alpha。
- `android/mipmap-*/ic_launcher.png`：48 / 72 / 96 / 144 / 192 传统图标。
- `adaptive/mipmap-*/ic_launcher_foreground.png` 与 `ic_launcher_background.png`：源图 1080，按 density 导出 108 / 162 / 216 / 324 / 432；前景保留 alpha。
- `monochrome/mipmap-*/ic_launcher_monochrome.png`：108 / 162 / 216 / 324 / 432；保留 alpha。
- `macos/keel.icns` 与 `macos/keel.iconset/`；保留 alpha。
- `windows/keel.ico`：256 / 128 / 64 / 48 / 32 / 16。
- `web/favicon-32.png`、`favicon-16.png`。
- `lockup-dark.png`、`lockup-light.png`（1240×360）与 620×180 版本。

源文件是 `design/logo/*.svg`，导出物只是产物；改主标后重新导出，不要直接改 PNG。

## 7. 待定

- Brass 已确定为会员/付费场景的受限辅助色；不进入主标与日常界面。
- 启动页、加载态、空状态是否复用方向 A 的龙骨线条作为辅助图形。

## 8. 对外表述边界（官网、商店与宣传文案）

**可以写**

- 端到端加密；服务器只中转与暂存密文，不持有可读消息内容。
- 身份由本地生成的密钥与聊天地址构成，不需要手机号或邮箱；助记词是唯一恢复方式。
- 服务器仅见元数据（公钥、收发时间、密文大小、IP）；**E2E ≠ 匿名**，此句建议明确写出。
- 未送达密文最长 7 天过期，接收方确认后服务端删除；不提供服务端备份。
- **无广告、无第三方追踪**（2026-12-11 主 PM 确认可对外）。
- **产品状态按「已上线」表述**（2026-12-11 用户拍板）：iOS / Android / macOS / Windows 四端按已提供介绍；下载链接可留空或标注「即将补充」，不得虚构链接。
- **定价结构可公开**（2026-12-11 用户拍板）：免费版可发送文字消息；图片与语音等媒体消息为会员能力；会员为自动续订订阅，季度 $105.99（90 天）/ 年度 $352.99（365 天），到期自动续订、可随时在商店订阅管理中取消，仅限 App Store / Google Play 应用内购买。

**禁止写**

- 匿名、无法追踪、零知识、「服务器看不到任何数据」（元数据与 IP 仍可见）。
- 前向保密、已通过安全审计或渗透测试、无法被破解、军事级加密。
- 群聊、实时音视频、推送等尚未进入对外承诺的功能不得写成已具备。
- 虚构的下载链接、商店评分、用户量或媒体报道。

> 说明：对外「已上线」是基于用户 2026-12-11 的明确决定（当前仅做网站建设、尚未推广）；实际交付进度以各端 PM 报告为准。该对外口径由用户承担。

**必须出现的边界句**（与 `docs/product/requirements.md` 1.6 一致，官网页脚、关于页、条款与商店说明同步）：

> Keel 是身份钱包：在本地生成、保管用户自己的身份与通信密钥，不保管、不托管、不代管任何资产。

