# Google Play 之外的安卓商店：落地对比

> 状态：历史调研文档（不构成当前支持面口径）。当前 Android 支持范围以 [Android GMS 支持面口径](android-gms-scope.md) 为准：只支持带 GMS 与 Google Play 商店的设备、仅 FCM/Play Billing；本文的其它渠道与商店方案未采纳。
>
> 调研日期 2026-12-16。标注约定：**【事实】**=官方文档原文可得；**【推测】**=按公开信息推断、未在官方页确认；**【待核】**=需向渠道商务/后台确认。
> 覆盖两部分：①渠道准入与分发覆盖（§1–§6）；②支付与收费（§7，独立结论线）。不涉及产品功能。

## 结论先行

1. **首批两家**：Huawei AppGallery（全球版）+ Samsung Galaxy Store。前者直接解决"无 GMS 华为机"的装机问题且审核最快（常规 24 小时）；后者无账号费、分成 80/85，是三星存量机的主入口。
2. **直发 APK 必须做，但不能再当"免审核捷径"**：Google 的开发者验证从 **2026-09-30** 起在巴西/印尼/新加坡/泰国生效、**2027 全球铺开**，未验证开发者的包在认证设备上会被拦。Keel 需要尽早完成验证登记，并把自更新通道做成独立于 Play 的正式流程。
3. **Amazon Appstore 排第二批**：账号免费，但**强制 Amazon IAP**、且 Amazon 会**剥离我们的签名并用自己的重签**——等于第三条签名链路，与跨店更新冲突，收益主要是 Fire 平板覆盖。
4. **APKPure / Uptodown 是"分发"不是"商店"**：可直接上传、几乎无审核材料，适合作为官网下载的镜像；不代收支付。
5. **Aptoide 可作补充**：Connect 支持直接发布，内购需接它的 Billing SDK（流程仿 Play Billing），平台代收代缴、宣称最高留 93%；不接 SDK 则不涉及支付。
6. **F-Droid 不可入**：必须是 FLOSS、从其公开源码用 100% FLOSS 工具链重建，闭源应用一票否决。
7. **支付结论单列第 7 节**：只有 Amazon 与 Google Play 强制自家支付（Amazon 明文禁止引导站外；Play 明文要求数字内容走 Play Billing）；Samsung/Huawei 官方口径为"推荐自家 IAP、第三方支付仍支持"；华为与 Amazon 的抽成比例官方页面未公开。

## 一页速查

| 渠道 | 账号/费用 | 审核 | 支付 | GMS/HMS | 大陆团队 | 高发拒审 |
|---|---|---|---|---|---|---|
| Huawei AppGallery | 免费账号，需实名验证 | 24 小时（可加急） | 推荐 Huawei IAP，非强制 | 不要求 HMS；无 GMS 正常 | 大陆上架需软著+ICP 备案 | 隐私政策不一致、权限超范围、资质缺失 |
| Samsung Galaxy Store | 免费，需商业卖家资质 | 官方未公示天数【待核】 | 推荐 Samsung IAP；第三方支付仍支持 | 不要求 GMS | 需 D-U-N-S 与境外银行核验 | 卖家资质、AAB 签名托管配置 |
| Amazon Appstore | 免费账号 | 官方未公示天数【待核】 | **强制 Amazon IAP** | 不要求 GMS | 需可收款账户与税表【推测】 | 数字内容走站外支付、未 zip-align |
| Aptoide | 免费 | 弱，官方无明确 SLA【待核】 | 可选自家 Billing SDK | 无 | 无特别限制【推测】 | 政策类下架（盗版/仿冒） |
| APKPure | 免费，需认领（用 Play 同邮箱） | 以认领/机器审核为主【推测】 | 不代收 | 无 | 无 | 冒名上传、包名冲突 |
| Uptodown | 免费 | 人工抽查为主【推测】 | 不代收 | 无 | 无 | 同上 |
| 直发 APK | 无 | 无 | 自建 | 无 | 下载站备案【待核】 | 无（靠自身分发） |
| F-Droid | 免费 | 严格源码审查 | 不收 | 禁 Play Services | 无 | 闭源/含专有 SDK |

## 1. Huawei AppGallery（全球版）

- **账号与费用**【事实】：注册 HUAWEI ID 并通过实名验证，在 AppGallery Connect 创建应用、上传包体、填基本信息与隐私政策 URL 后提交；全球页面未列任何上架费用，唯一收费项是按下载计费的推广（CPD）。<https://developer.huawei.com/consumer/en/appgallery/>
- **Android 包**【事实】：AGC 支持选择 **APK（Android app）** 类型发布，包名 4–64 字符且须与工程一致。<https://developer.huawei.com/consumer/en/doc/doccenter-distribution/agc-help-createapk-0000001912873100.md>
- **审核周期**【事实】：审核指南写"常规应用审核时效通常为 24 小时"，复杂应用与节假日顺延；FAQ 写"通常 1–3 个工作日"，可申请加急。<https://developer.huawei.com/consumer/cn/doc/doccenter-submission/50104>、<https://developer.huawei.com/consumer/cn/doc/doccenter-submission/50106>
- **材料清单**【事实】：应用名/图标/截图/分类/内容分级/开发者信息；隐私政策须为开发者自有链接、开发者名称与应用名须与提交信息一致、应用内展示内容须与提交链接一致；涉及账号体系须提供注销入口且 ≤15 个工作日处理。<https://developer.huawei.com/consumer/cn/doc/doccenter-submission/50104>
- **支付**【事实】：审核指南 6.4「应用如提供应用内付费，**推荐**选择华为应用内支付」——是推荐而非强制。分成比例未在抓取页给出【待核】。<https://developer.huawei.com/consumer/cn/doc/doccenter-submission/50104>
- **HMS/GMS**【推测】：审核指南未要求集成 HMS；Keel 不用 GMS，HMS 也非必需（推送等系统能力才需）。【待核】无 GMS 设备上的推送通道。
- **中国大陆额外限制**【事实】：大陆区上架需提交《计算机软件著作权证书》《ICP 备案 / 增值电信业务经营许可证》等资质，按类目另加许可证。<https://developer.huawei.com/consumer/cn/doc/doccenter-submission/50111-02>、<https://developer.huawei.com/consumer/cn/doc/doccenter-submission/50111-03>
- **拒审高发**【事实+推测】：隐私政策与实际处理不一致、第三方 SDK 未逐一披露（需与信通院 SDK 平台一致）、权限申请超范围、会员/自动续费未明示、资质缺失。

## 2. Samsung Galaxy Store

- **账号与费用**【事实】：Samsung 账号 → Seller Portal 注册 → **申请商业卖家资质**（无论免费还是付费应用都需要），需 D-U-N-S 与银行账户核验，分别最长 10 个工作日。<https://developer.samsung.com/galaxy-store/prepare.html>
- **无注册费/年费**【事实】；分成：付费应用与消耗/非消耗内购 **80/20**，订阅 **85/15**（走 Samsung Checkout 的交易）。<https://developer.samsung.com/galaxy-store/faq.html>
- **支付政策**【事实】：FAQ 明确"Samsung 一直支持第三方支付系统并将继续支持"，同时"推荐集成 Samsung IAP"。即**不强制**自家 IAP。<https://developer.samsung.com/galaxy-store/faq.html>
- **签名**【事实】：上传 AAB 时必须由 Galaxy Store 托管签名密钥（可上传自有密钥或使用其密钥）。<https://developer.samsung.com/galaxy-store/launch.html>
- **跨店安装冲突**【事实】：Samsung 建议 Galaxy Store 与 Play 使用不同包名（如 `com.myapp.samsung`），防止跨店更新互踩。<https://developer.samsung.com/galaxy-store/faq.html>
- **审核周期**：官方页面未给出明确天数【待核】；卖家资质那一段（数天）不等于应用审核。
- **大陆**【推测】：Galaxy Store 中国大陆不提供服务，等于只需面向海外。

## 3. Amazon Appstore

- **账号与费用**【事实】：开发者账号**免费**，用 Amazon.com 账号登录开发者控制台即可。 <https://developer.amazon.com/docs/app-submission/submitting-apps-to-amazon-appstore>
- **技术准入**【事实】：versionName <50 字符、versionCode 递增；64 位必需且保留 armeabi-v7a；APK 必须 zip-align；不支持 .obb；上传上限 2.5 GB。<https://developer.amazon.com/docs/app-submission/understanding-submission.html>
- **签名**【事实】：**Amazon 会剥离我们的签名并用其账号专属签名重签**。意味着同一包无法与其它渠道共享签名/更新链路。<https://developer.amazon.com/docs/app-submission/understanding-submission.html>
- **支付**【事实】：官方原文——数字内容只能通过 Amazon IAP 售卖，且**不得引导用户用其它方式付款**；用了站外支付还不能开账号注册。<https://developer.amazon.com/docs/policy-center/monetization>
- **GMS/HMS**：Fire OS 无 GMS，要求应用不依赖 Play Services【推测，与官方"Fire OS 基于 Android 可用同套工具"一致】。
- **审核周期**：官方文档未给 SLA【待核】。
- **大陆**：Amazon Appstore 不覆盖中国大陆市场【推测】。

## 4. 第三方商店（Aptoide / APKPure / Uptodown）

- **Aptoide Connect**【事实】：面向开发者的发布与计费平台，一次集成覆盖 Aptoide 自营店 + 10 余合作店 + 直连用户；**无内购的应用不需要接 SDK，直接提交即可**；有内购则接其 Billing SDK（明确"follows Google Play Billing's flow"，10–30 分钟可接入），平台代收代缴税费与风控，宣称开发者最高留 **93%**。<https://connect.aptoide.com/>
- **APKPure**【事实】：开发者控制台可认领应用（需用与 Play 相同的开发者邮箱接收验证邮件）、管理更新，要求上传前**递增 versionCode**；主打分发与评论管理，不涉及代收支付。<https://developer.apkpure.com/>
- **Uptodown**【事实】：开发者区"**free**"发布到其目录，提供下载统计与付费推广服务；<https://www.uptodown.dev/>
- **审核强度**【推测】：三者均无公开审核 SLA；Aptoide/Uptodown 以社区举报 + 事后下架为主，APKPure 以认领归属为主。对隐私通讯类，风险是"冒名包"与"被第三方重新打包"。

## 5. 直接分发 APK + 自更新

- **安装门槛**【事实】：Android 14 起，`targetSdkVersion < 23` 的应用**无法安装**（`INSTALL_FAILED_DEPRECATED_SDK_VERSION`）。<https://developer.android.com/about/versions/14/behavior-changes-all>
- **未知来源**【事实】：需要 `REQUEST_INSTALL_PACKAGES` 权限，且用户在系统里对"安装未知应用"逐应用授权，应用不能自行绕过。<https://developer.android.com/reference/android/Manifest.permission#REQUEST_INSTALL_PACKAGES>
- **自更新可行性**【事实+推测】：OS 层面允许非商店应用用 `REQUEST_INSTALL_PACKAGES` + FileProvider 拉起安装器完成自更新；但**凡是经 Google Play 分发的包，Play 政策禁止任何非 Play 的自更新，也禁止下载 dex/JAR/.so 可执行代码**（WebView/JS 解释执行不在此列）。因此"Play 包"与"直发包"必须是两条通道、两个签名策略。<https://support.google.com/googleplay/android-developer/answer/9888379>
- **2026–2027 新变数**【事实】：Google 开发者验证 —— 2026-09-30 起在巴西/印尼/新加坡/泰国对"参与商店"安装未验证开发者的应用启动保护，2027 年**全球铺开**到认证设备上的所有应用；官方同时预告了给高级用户的侧载流程。<https://developer.android.com/developer-verification>
- **建议做法**【推测】：官网下载页 + 包内版本检查 → 下载 APK → `REQUEST_INSTALL_PACKAGES` 引导安装；版本清单与签名固定，更新包与商店包同签名（Amazon 除外）。

## 6. F-Droid

- **准入条件**【事实】：仓库内所有应用必须是 FLOSS（GPL/Apache 等）；**从公开源码重建**，工具链须 100% FLOSS；禁止专有跟踪/广告库（Google Play Services、Firebase、Crashlytics 等严格禁止）；不得在未获用户明确同意时下载可执行文件（即禁止自更新）；需独立 Application ID，派生应用需改名改图标；不符合者可自建仓库分发。<https://f-droid.org/docs/Inclusion_Policy/>
- **对 Keel 的判定**：闭源 → **当前不可入**，无需投入评估。

## 7. 支付与收费（独立结论线）

**一句话**：数字内容收费只有两条路是"被强制"的——Google Play 与 Amazon；Samsung/Huawei 允许自有支付，Aptoide 可选其 Billing；华为、Amazon 的抽成比例官方未公开，不能拿宣传口径当结论。

| 渠道 | 是否强制自家支付 | 抽成（官方口径） | 接入物 |
|---|---|---|---|
| Google Play | **强制**：数字内容必须走 Play Billing；禁止引导到其它支付 | 2026 新结构（澳/欧/日/英/美，2026-06-30 与 09-30 分批）：订阅 10%+5% 计费费；其他交易按新装/存量装分档，约 10%–25%+5%；外部网页链接 20%/15%。其余市场暂为 15%（首 $1M）/30%，订阅 15% | Play Billing Library（Kotlin/Java） |
| Amazon | **强制**：数字内容须用 Amazon IAP，且不得引导站外支付；用站外支付还禁止应用内开账号 | **官方未公开** | Amazon Appstore SDK（AAR） |
| Samsung | 不强制：FAQ 称继续支持第三方支付，"推荐"集成 Samsung IAP | 走 Samsung Checkout：付费应用与消耗/非消耗内购 80/20，订阅 85/15；第三方支付无公开费率 | Samsung IAP SDK |
| Huawei | 不强制：审核指南 6.4 为"推荐"华为应用内支付 | **官方未公开**（结算走《华为开发者商户服务协议》，公开页只写月度结算单与 3% 对账门槛） | HMS 系 IAP Kit【推测会引入 HMS 依赖，待核】 |
| Aptoide | 不强制：无内购可免集成；接了才由其代收 | 宣传页称"最高留 93%"，**属宣传口径，无条款佐证**【事实=页面原文，结论=不采信】 | Aptoide Billing SDK（流程仿 Play Billing） |
| APKPure / Uptodown | 不涉及 | 不代收 | 无 |
| F-Droid | 不涉及（且禁止自更新） | 无 | 无 |
| 直发 APK | 自建 | 仅支付通道成本 | 自有支付 + 服务端验单 |

**事实要点**（可引用）：
- Play：应用内数字内容"必须使用 Play Billing"，且"不得引导用户使用其它支付方式"；仅在已加入替代计费计划的国家/地区可例外。分成按"新装/存量装"区分，是 2026 年才生效的新结构。<https://support.google.com/googleplay/android-developer/answer/9858738>、<https://support.google.com/googleplay/android-developer/answer/112622>
- Amazon：数字内容只能通过 Amazon IAP，且不得引导站外支付；若提供站外购买，连应用内账号创建都不允许。<https://developer.amazon.com/docs/policy-center/monetization>
- Samsung：80/20 与 85/15 为官方 FAQ 原文，条件是"走 Samsung Checkout"；FAQ 同时写明"Samsung 一直支持第三方支付系统，并将继续支持"。<https://developer.samsung.com/galaxy-store/faq.html>
- Huawei：审核指南 6.4 原文为"推荐选择华为应用内支付"，非强制。<https://developer.huawei.com/consumer/cn/doc/doccenter-submission/50104>

**对 Keel 收费方案的影响**【推测，供决策】：
1. 若做应用内订阅，Google Play 与 Amazon 两条线必须各自接 SDK 并做服务端验单，等于在现有 iOS StoreKit 之外再加两套凭据与对账；Samsung/Huawei 则可先只上免费版、把收费留给自有支付或后续接入。
2. 各店 SDK 都是 Kotlin/Java AAR，Tauri 侧需要各自一层桥（与现有平台桥同构），属于"每店一次性工程"，不是"写一次到处用"。
3. Huawei IAP 走 HMS 体系，接入前要先确认它是否把 HMS Core 带进无 GMS 设备的依赖面（这正是本项目选 ZXing 时避免的问题）。
4. Aptoide 的 93% 不应写进商业测算；如要评估，只能按其合同净额另算。



1. **Huawei AppGallery（全球）**——唯一能覆盖无 GMS 华为机的主流渠道；审核最快、无上架费、支付不强制，最契合"隐私通讯 + 收费方案未定"的阶段。
2. **Samsung Galaxy Store**——三星存量机量大、无账号成本、分成优于 Play 的 70/30；先做免费版即可，商业卖家资质可并行申请。
3. **直发 APK（官网）+ APKPure/Uptodown 镜像**——不依赖审核，是"任何机型都能装"的兜底；须在 2026-09 前完成 Google 开发者验证，否则 2027 起认证设备会被拦。
4. **Amazon Appstore**——Fire 设备覆盖面有价值，但**强制 Amazon IAP + 重签名**，与现有支付与签名方案冲突，等收费模型定了再上。
5. **Aptoide**——作为补充分发；只有决定走它的 Billing 才涉及支付抽成（最高留 93%）。
6. **F-Droid**——闭源不可入，不排期。

**收费方案相关的强制支付**：Amazon Appstore 与 Google Play（详见 §7）。Samsung 与 Huawei 的官方口径均为"推荐自家 IAP、第三方支付可继续使用"，不收分成的前提是不走其 Checkout。
