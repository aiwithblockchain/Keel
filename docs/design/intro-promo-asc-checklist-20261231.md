# 首购优惠（iOS 先行）· 用户本人 App Store Connect 操作清单

> 2026-12-31。主 PM 转达用户指示：首购优惠先不写产品代码，待设计/思路整理清晰、用户完成 ASC 配置、确认可落地且开发计划经用户确认开始后再实现。本文只列**用户本人需在 App Store Connect / 沙盒侧完成的步骤**，按操作顺序排列；开发侧代码与本地 `Keel.storekit` 不在本文范围。
>
> 口径来源：用户 2026-12-31 确认（季度方案首季 $0.99、Apple 原生 Introductory Offer 挂现有 `keel.membership.quarterly`、Pay Up Front / 1 期 / 3 个月、年度价统一 $359.99、不设全局活动窗口、iOS 先行）；设计规格见 [membership-hifi-20261220.md](membership-hifi-20261220.md) §3.2.1。

## 0. 前置核对（不改商品结构，逐项确认）

1. **协议、税务和银行**：App Store Connect → 商务（Business）→ 协议、税务和银行，确认付费 App 协议处于生效状态（已有订阅在售，正常应已满足；若提示需更新，先处理再继续）。
2. **两商品同一订阅组**：App Store Connect → 我的 App → Keel → 订阅（Subscriptions）→ 订阅组，确认 `keel.membership.quarterly` 与 `keel.membership.annual` 在同一订阅组内（现状已同组）。
3. **订阅组等级核对（前置，必须）**：在同一订阅组页面确认等级顺序为 **Annual = Level 1（最高）→ Quarterly = Level 2**。2026-12-25 已修正并复验为该顺序（季度→年度 = 升级立即生效；年度→季度 = 降级下期生效）。本次只核对未被改回；若发现顺序相反，先改回再继续，否则切换方向与服务端/文案不一致。
   - 备注：本地 `client/ios/src-tauri/gen/apple/Keel.storekit` 目前仍是旧顺序（quarterly groupNumber 1 / annual 2），属开发侧后续同步项，**不是**用户 ASC 操作。
4. **年度价核对**：打开年度商品 `keel.membership.annual` 的定价（Pricing），确认基准价 / 美国区价格为 **$359.99**（与 App 内、StoreKit 配置、真机记录一致；官网价格页与条款、requirements、brand 已按 2026-12-31 用户确认统一为 $359.99）。不要改年度商品价。
5. **季度正常价核对**：打开 `keel.membership.quarterly` 定价，确认正常价为 **$105.99**（3 个月 / 1 个月均以现网为准，本次不改）。
6. **商品可售状态**：确认两个订阅商品状态为可售（Ready to Submit / Approved；如 ASC 实际字段为 Ready to Submit 即可，无需改动）。
7. **家庭共享关闭**：确认 `keel.membership.quarterly` 与 `keel.membership.annual` 的「家庭共享（Family Sharing）」均保持关闭（服务端会拒绝 `FAMILY_SHARED` 交易/通知，开启会与权益口径冲突）。

## 1. 配置首购优惠（Introductory Offer）

在 App Store Connect → 我的 App → Keel → 订阅 → 订阅组 → 选中 **`keel.membership.quarterly`** → 「Introductory Offer / 首购优惠」→ 新建（Set Up Introductory Offer）：

1. **优惠类型（Payment mode）**：**Pay Up Front / 预先支付**（一次性支付覆盖整个优惠期）。
2. **优惠时长（Duration）**：**3 months / 3 个月**（即 1 期、首季）。
3. **优惠价（Price）**：**$0.99**（美国区）；其他地区按 Apple 价位点自动等价换算（如界面要求逐区确认，保留自动换算或等价价位点即可）。
4. **起止日期**：不设活动窗口。若界面提供开始/结束日期字段，留空或不设结束日期，保持长期有效直至手动移除。
5. **资格**：Apple 按 Apple ID / 订阅组自动判定，ASC 侧无需（也不能）额外指定「仅首次订阅者」；确认没有勾选任何额外的限制性选项。
6. **保存**并记录保存后的状态（Active / 待生效）以及至少美国区的换算价抽查（应为 $0.99）。

注意：

- **不要**在年度商品 `keel.membership.annual` 上配置任何首购优惠（按当前设计仅季度有首季优惠）；**不要**改动年度商品价。
- 不新建 SKU；仍用现有 `keel.membership.quarterly`。
- **首购优惠创建后不可直接编辑**：如需改类型/时长/价格，须先删除再重建（删除后原优惠即撤下，见下条回滚说明）。
- **生效与传播时间**：保存后不是「即刻可测」；沙盒元数据传播可能约 1 小时（以实际为准，建议保存后等待并重新拉取商品再测）。正式商店生效时间以 ASC 状态为准（如 ASC 提示需随下一版本提交审核，随下一版提交即可）。
- **回滚**：在同一页面移除/关闭该 Introductory Offer；客户端在重新进入/回前台刷新后应回原价 UI（需注意 Apple 侧传播时间）。撤 offer **不影响已开始的用户首季**——已在 App Store 确认的交易仍按原优惠完成首季，之后按正常价续订。

## 2. 沙盒测试账号准备

需要至少 2 个沙盒 Apple 账号（非真实 Apple ID，邮箱未注册过 Apple 账号）：

1. **账号 A（有资格）**：从未订阅过本订阅组的新沙盒账号。App Store Connect → 用户和访问（Users and Access）→ 沙盒（Sandbox）→ 测试员（Testers）→ 新建；国家/地区建议选 **美国**（storefront 价格与美元口径一致，便于核对 $0.99 / $105.99 / $359.99；若选其他地区，按当地实际 `displayPrice` 记录）。
   - 现有 `keel_tester@qq.com` 已多次订阅过本订阅组，**不具资格**，不要用于有资格测试。
2. **账号 B（无资格）**：曾经订阅过本订阅组（可复用现有测试账号，或先用账号 B 完成一次正常订阅/取消重订），用于验「无资格回原价 UI」。
3. **账号 C（可选，annual→quarterly 资格实测）**：先用从未订阅过的账号（可复用账号 A）订阅年度原价 → 在沙盒账户管理里切换为季度或等待降级生效 → 观察季度是否再出现首季优惠。结果用于决定条款/界面是否可从当前准确口径（「每个 Apple ID 在同一订阅组仅可享受一次首购优惠，资格以 App Store 确认页为准」）改为「首次订阅 / 切换不适用」的绝对表述。
4. **设备端登录**：iOS 真机（沙盒订阅需真机；模拟器只用本地 StoreKit Testing，不走 ASC 沙盒）→ 设置 → 开发者（Developer）→ 沙盒 Apple 账户（Sandbox Apple Account）→ 登录对应账号；确认「媒体与购买项目」不是真实 Apple ID。
5. **切换账号前清理**：设置 → 开发者 → 沙盒 Apple 账户 → 管理（Manage）→ 退出/清除购买历史，避免资格串号。
6. **测试包口径**：staging debug 包连 staging（与既有测试口径一致）；不截 Apple 认证页、不记录完整交易 ID 或 Apple 凭据。

## 3. 验证与收尾（用户 / 主 PM）

1. 用账号 A 在真机沙盒打开会员页，确认：季度卡显示首季优惠标签与裸优惠价、选中季度按钮显示优惠价并展示披露；系统确认页显示首季 $0.99、之后 $105.99 / 3 个月；年度仍为 $359.99。
2. 用账号 B 确认无资格时回原价 UI（无「优惠已结束 / 不符合资格」提示）。
3. 记录 annual→quarterly 实测结果（是否仍具资格），回填文案定稿。
4. 测试完成后：优惠是否保留/关闭由用户决定；沙盒账号保留在测试员列表不影响正式商店。
