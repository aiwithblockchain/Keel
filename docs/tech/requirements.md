# Keel 技术要求

> 本文档逐条记录 Keel 的技术要求，随讨论持续补充。产品功能需求见 [产品需求](../product/requirements.md)，产品与协议方向见 [讨论纪要](../product/discussion.md)，客户端工程架构见 [架构](architecture.md)。

## 1. 开发模式：一份核心内容，多客户端特性分别开发

Keel 的客户端采用「一份核心内容 + 各端客户端特性分别开发」的模式。核心内容只维护一套代码，平台特性按客户端分别实现和验收。

### 1.1 核心内容：一套代码，四端复用

- 消息协议、E2E 加密、身份与密钥派生、本地数据模型、网络与同步逻辑、界面主体，统一定义在 Rust 核心（`crates/` 或 `src-tauri`）与 React/TypeScript 前端（`client/<平台>/src`）中，通过 Tauri 2 复用到 macOS / Windows / Android / iOS。
- **核心行为不按平台分叉**。同一功能在各端的逻辑、协议和数据格式必须一致；不允许为了适配某一端在核心里写平台特判。
- 核心对平台能力的依赖通过统一接口（Tauri command / 插件）收敛，核心只依赖抽象，不直接调用平台 API。

### 1.2 客户端特性：按平台分别开发

凡依赖操作系统能力的特性，一律作为独立的平台特性在对应客户端实现，不假设一份代码自动可用。至少包括：

- 消息推送与后台唤醒（iOS APNs、Android FCM、桌面端后台运行策略）
- 安全存储与密钥保护（iOS/macOS Keychain、Android Keystore、Windows DPAPI）
- 系统通知、通知权限与通知样式
- 相机、麦克风、相册等媒体权限与系统选择器
- 生物识别解锁
- 分享、文件导出等系统集成
- 商店合规与计费（App Store 审核要求、StoreKit / Google Play Billing）
- 第二阶段实时音视频（RealtimeKit / LiveKit 等各端原生 SDK）

平台特性须显式声明：按 [架构](architecture.md) 红线 3，在对应平台写 entitlement、Info.plist 用途字符串、隐私清单（PrivacyInfo），需要时加首屏数据声明。不在包里声明的能力不得使用。

### 1.3 边界判定

- 该能力能否只写一次、不改动地跑在所有端？能 → 归入核心内容。
- 该能力是否依赖某一操作系统的 API、权限、商店或后台模型？是 → 归入平台特性，按端单独开发。
- 平台特性可以各端实现不同，但对外接口与用户可见行为必须一致；差异只允许出现在实现层。

### 1.4 验收要求

- 核心内容：四端做一致性回归，同一场景的结果相同。
- 平台特性：在各自平台单独验收，以真机、审核版本为准，不以桌面模拟或开发环境代替。

### 1.5 分端特性登记

新增平台特性时在本表补一行。本表状态取值：未开始 / 开发中 / 已完成 / 待审核；合规与审核条目不使用本表口径（见 2.9 与 PRD 第 10 节）。

| 特性 | iOS | Android | macOS | Windows | 备注 |
|---|---|---|---|---|---|
| 消息推送与后台唤醒 | 未开始 | 未开始 | 未开始 | 未开始 | APNs / FCM |
| 安全存储与密钥保护 | 未开始 | 未开始 | 未开始 | 未开始 | Keychain / Keystore / DPAPI |
| 系统通知 | 未开始 | 未开始 | 未开始 | 未开始 | |
| 媒体权限与系统选择器 | 未开始 | 未开始 | 未开始 | 未开始 | 相机、麦克风、相册 |
| 生物识别解锁 | 未开始 | 未开始 | 未开始 | 未开始 | |
| 商店合规与计费 | 未开始 | 未开始 | — | — | StoreKit / Play Billing |
| 实时音视频（第二阶段） | 未开始 | 未开始 | 未开始 | 未开始 | 方案待定 |

## 2. 协议底座

### 2.1 身份与密钥

#### 2.1.1 助记词

- 创建端只生成 **BIP-39 12 词英文**（128 位熵），不启用 BIP-39 passphrase（第 25 个词）。
- 导入端兼容 12/15/18/21/24 词；首期只支持英文词表；keystore 必须记录 `wordlist`，避免同一串词在不同词表下派生出不同身份。
- Rust 核心只保存 **BIP-39 熵**（12 词 = 16 字节；导入可为 16/20/24/28/32 字节），不保存助记词字符串或 64 字节 seed。seed 按 BIP-39 从**助记词句子**（UTF-8 NFKD、空 passphrase）经 PBKDF2-HMAC-SHA512 2048 轮派生；熵只用于生成/恢复助记词，不直接当 seed。
- 助记词只在 Rust 核心生成/解析，不进入 JS 日志；展示时由 Rust 通过 Tauri command 交给界面，界面禁止截屏（尽力而为）、默认不自动复制、二次确认随机 3 个位置。
- 导入校验：词数、词表、校验和、重复词、前后空白、全半角；拒绝混合词表；失败提示“助记词无效”，不提示“账户不存在”。
- 导入后展示派生出的聊天地址供用户确认；若目录中该地址的 `signing_pub` 与本地派生结果不一致，拒绝继续并提示“目录数据异常”，不做自动覆盖。

#### 2.1.2 派生路径

| 用途 | 路径 | 曲线 | 说明 |
|---|---|---|---|
| 钱包钥匙（主钥匙） | `m/44'/60'/0'/0/0` | secp256k1 | 与 MetaMask 账户 0 一致；首期不联网使用 |
| 通信身份钥匙 | `m/44'/1262830924'/0'/0/0` | secp256k1 | coin type = `0x4B45454C`（ASCII "KEEL"），硬化 |
| 预留：多设备子钥匙 | `m/44'/1262830924'/0'/1'/i'` | secp256k1 | 第二阶段；首期不实现 |
| 预留：Signal 档预密钥 | 随机生成，不派生 | secp256k1 | 由通信钥匙签名绑定，避免种子泄露时被重放 |

- 发布前核对 SLIP-0044，确认 coin type 未冲突并登记；冲突则改号并冻结。**路径常量一旦发布不可更改。**
- 两把钥匙从同一助记词派生；“种子泄露”同时摧毁两者。路径分离解决的是协议复用与工具链暴露，不是种子泄露时的隔离。产品文案必须准确：助记词泄露 = 全部丢失；钱包私钥泄露不影响聊天；通信私钥泄露不影响钱包资产。
- 域分离：`keel/auth/v1`、`keel/account/v1`、`keel/msg/v1`、`keel/address/v1`、`keel/local/v1`、`keel/keystore/v1`、`keel/media/v1`；禁止同一段字节在不同协议里直接复用。

#### 2.1.3 密钥边界

- 私钥、助记词、MWK、LSK、KEK 只存在于 Rust 核心；JS 只在用户明确导出恢复短语时拿到助记词文本，导出后立即从 JS 状态清除；钱包私钥/通信私钥不向 JS 暴露。
- **禁止向 JS 暴露通用签名接口**（如 `sign(bytes)`）；登录签名只能由内部命令按域分离前缀构造，防止 WebView XSS 把签名当预言机。
- 钱包钥匙默认不在解锁时派生；当前版本已彻底删除导出钱包私钥（`vault_export_wallet_key` / `export_wallet_key` 不保留），仅保留恢复短语（助记词）导出；未来如进入钱包并要求再次输入密码时才派生，使用后立即清除。
- 通信私钥只用于：登录挑战签名、MVP 的 ECDH、未来 X3DH；不用于任何链上操作。
- 所有密钥使用 `Zeroizing` 包装；生产日志、崩溃报告、错误上报不得包含密钥、助记词、令牌、完整地址。
- IPC 契约中凡携带密码、助记词等秘密的 DTO 必须手写脱敏 `Debug`（只报字段名/数量），并在 drop 时 `zeroize`；禁止对含秘密的 DTO 使用默认 `Debug`/`Clone`。日志、panic、错误上报一律不得打印这些结构体；禁止截图/日志/崩溃报告/错误上报输出助记词、私钥、密码、token，不整句输出助记词。

#### 2.1.4 密码加密的 keystore

**结构（CBOR，v1）：**

```text
Keystore v1 {
  v: 1,
  kdf: { alg: "argon2id", m: 65536, t: 3, p: 1, salt: bstr(16) },
  payload: { alg: "xchacha20poly1305", nonce: bstr(24), ct: bstr },
      // payload = MWK 加密的 CBOR { entropy: bstr(16..=32), lsk: bstr(32), duressEnabled: bool }
      // entropy 长度 16/20/24/28/32，对应 12/15/18/21/24 词
      // AAD = UTF-8("keel-keystore-v1") || 0x01 || UTF-8("payload")
  wraps: [                        // 固定 2 个槽位；无 id，数组顺序不表示角色
    { alg: "xchacha20poly1305", nonce: bstr(24), ct: bstr },   // 槽位 0
    { alg: "xchacha20poly1305", nonce: bstr(24), ct: bstr }    // 槽位 1
  ],
  bio: { alg: "os-keychain", blob_ref: tstr }?,   // 可选；MWK 由系统钥匙串包裹
  meta: { created_at: u64, kdf_version: 1, wordlist: "english", addr_hint: tstr? }
}
```

- **MWK**：32 字节随机数，加密 BIP-39 熵、**LSK**（本地存储密钥，32 字节）与 `duressEnabled`。MWK 不落盘明文。
- **恒定双槽位**：`wraps` 永远恰好 2 个，每个 `ct` 都是 48 字节（32 字节明文 + 16 字节 tag）。槽位不写 `id`，角色只由解密时使用的 AAD label 决定；每次写入可以交换两个槽位的顺序。
- **密码槽位**：`KEK = Argon2id(输入的密码, salt, keystore 中的 kdf 参数, 32B)`；能打开的那个槽位（AAD label 为 `password`）解出 MWK。
- **自毁与诱饵槽位**：开启自毁时，另一个槽位用自毁密码派生的 KEK 包裹随机哨兵（AAD label 为 `duress`）；未开启时，另一个槽位必须用**随机 32 字节密钥**包裹同样长度的随机哨兵（decoy），密钥不派生、不保存。两种情况下文件形态、槽位数量、密文长度完全一致，离线攻击者无法判断是否开启自毁或哪个槽位是自毁。
- **生物识别包裹**：MWK 由 iOS Keychain / Android Keystore / Windows DPAPI / macOS Keychain 中要求生物识别的密钥包裹；OS 使旧密钥失效时回退密码并重新登记。
- **Android MWK 边界（2026-12-07 已确认）**：首期接受 MWK 短暂经过本地 Kotlin 插件内存（同进程、不经 JS），用于 BiometricPrompt / Keystore 的包裹与解包；在威胁模型与实现文档记录该取舍。残余风险：应用进程被完全控制时可被观测；Kotlin 侧 `ByteArray` 只能尽力清零，无法像 Rust `Zeroizing` 那样保证。
- **解锁方式**：密码与系统生物识别；图案已移除（2026-12-07）。设备不支持生物识别时只保留密码。软锁仅在已启用生物识别时触发；未启用或设备不支持时后台直接进入，不弹密码。**技术文档按平台写明钥匙串可访问性等级；冷启动使用密码或系统生物识别。**
- **KDF 参数**：写进 keystore；各平台在安全下限之上校准到约 250–500 ms。**可接受范围（跨端必须能互读）**：`m` 32–256 MiB、`t` 3–10、`p` 1–4；默认 `m=64 MiB, t=3, p=1`。超出范围的 keystore 拒绝加载，不猜测、不静默降参；低端 Android 若 OOM/超时，给出提示。跨平台一致性以测试向量保证，不要求运行时参数完全相同。
- **密码策略**：最少 8 位，不校验字符类型、大小写或强度评分；服务器不保存密码。（2026-12-07 已确认）
- **解锁流程**：Argon2id 只跑一次 → 按固定顺序对两个槽位分别尝试 `password` 与 `duress` 两种 AAD label（共 4 次 AEAD，全部跑完再返回，不提前短路，避免时序差异）→ `password` 打开为正常解锁，`duress` 打开为自毁解锁，全部失败显示统一“密码错误”并指数退避。正常解锁后 KEK、熵立即 `zeroize`，内存只保留通信私钥与 LSK（`Zeroizing`）。
- **是否开启自毁**：只能从解密后的 `payload.duressEnabled` 得知，不能从文件结构推断；未解锁时界面不展示该状态。
- **改密码**：验证旧密码 → 解出 MWK → 新密码派生新 KEK → 重写两个槽位（新随机 nonce；自毁/诱饵槽位保持同形）。不改种子、LSK、数据库。**新正常密码必须 ≠ 自毁密码**：用新 KEK 对两个槽位尝试 `duress` label，任一打开则拒绝。设置自毁密码时同理。
- **开启/关闭自毁**：先用正常密码解出 MWK → 重写两个槽位（新随机密钥、新 nonce、同长度），再更新 `payload.duressEnabled`；不改变槽位数量与长度，防止前后快照差分。开启时同时删除生物识别包裹；关闭时用随机密钥 decoy 替换自毁槽位。
- **自毁解锁**：`duress` label 打开成功 → 立即执行第 2.6.4 节擦除流程，不弹确认、不提示“已销毁”，界面表现与正常解锁一致。
- **导入/恢复**：校验助记词 → 派生两把钥匙 → 展示地址确认 → 设置新密码 → 创建新 keystore 与新 LSK → 挑战签名登录 → 拉取 7 天内未过期、未 ack 的消息。
- **恢复边界（写入产品文案）**：助记词恢复身份、地址、会员绑定、联系人关系状态，以及服务器上尚未过期、尚未 ack 的消息；已 ack 删除的历史、旧设备本地历史、旧 LSK 加密的已发送消息不恢复。

#### 2.1.5 多设备

- **首期：一个身份一个活动设备。** 新设备用同一助记词登录时，提示“将接管此身份，旧设备会被登出”；服务端吊销旧 refresh family 并断开旧 WebSocket。旧 access token 在到期前（≤15 分钟）仍可能调通 HTTP，MVP 接受该窗口；将来用 epoch/版本号做即时吊销（S1b）。7 天 TTL、ack 删除、单令牌限流保持简单。
- 协议预留 `device_id` 与每设备队列；首期 `device_id` 只用于观测/日志，不做安全授权。第二阶段再做设备子钥匙、消息 fan-out、设备列表签名；首期不向用户暴露。
- 多设备已确认放到后续版本；未来若支持，必须在协议层引入每设备独立子钥匙与队列，不能靠同一把钥匙共用 ack。（2026-12-07 已确认）

### 2.2 聊天地址

**格式：**

```text
HRP:        kl（主网）；klt（测试网）
data:       version(1 byte) || compressed_pubkey(33 bytes)
            version = 0x01 表示 secp256k1 压缩公钥 v1
encoding:   8-bit → 5-bit（pad=true），bech32m 校验和
canonical:  小写（界面展示统一大写）
length:     主网 64 字符（2 + 1 + 55 + 6）；测试网 65 字符（3 + 1 + 55 + 6）
QR:         大写形式（字母数字模式），解析时大小写均可
```

- 2026-12-12 用户拍板：仅更换 HRP（主网/测试网各缩短 2 字符，当前值 `kl`/`klt`），bech32m、版本字节与公钥编码不变；内核与服务端严格只收 `kl`/`klt`，旧 4 字符前缀一律拒绝。
- 地址必须无损承载完整 33 字节压缩公钥（含 y 奇偶性），不得做 Keccak-256 截断。
- 版本预留：`0x02` Ed25519、`0x03` P-256、`0x04` 后量子混合；解码器遇到未知版本必须提示“请升级客户端”，不能猜测。
- 输入规则：去首尾空白；允许全大写；拒绝混合大小写；校验失败提示“地址校验和不匹配”，不提示“用户不存在”。错误定位报**重算校验和的第一个不一致字符位置**（0 起）；数据段被改时该位置落在校验和段，不指向被改字符，文案用“不一致位置”，不要声称能指出被改字符。
- 显示：完整地址可复制；连续等宽展示（不做 4 字符分组）便于目视核对；不提供“只显示前 8 位”的短地址作为唯一标识；不做自动纠错猜地址。
- 二维码纠错级别建议 M 或 Q；二维码内容只放地址本身，可另加深链接 `keel://<address>`，扫码后由客户端确认再进入添加流程。
- 分享：系统分享面板分享地址字符串；不生成第三方短链接。

**目录与安全：**

- 地址就是公钥，不是“名字 → 公钥”的映射；目录只能回答“这个地址是否存在”，无法把用户引导到另一个公钥。天然消除目录替换公钥的 MITM。
- 注册/首次登录必须完成挑战-签名，服务端把 `signing_pub` 设为地址中的公钥并校验一致；防止第三方假注册。
- 查询只做精确匹配；不做前缀搜索、不返回相似地址；返回值只含“存在/不存在 + 支持的 suite”，不返回注册时间、会员状态、最后在线。
- 查询按 IP + 设备令牌限流；不做通讯录上传匹配。

### 2.3 信封与 E2E 加密

#### 2.3.1 MVP 档（suite = 1）

每条消息：

1. 发送方 A 生成一次性临时密钥对 `(e, E)`（secp256k1）。
2. `S1 = ECDH(e, B_static)`：提供机密性。
3. `S2 = ECDH(A_static, B_static)`：提供发送方真实性；只有知道 A 或 B 私钥的一方能算出 S2。
4. `ikm = S1 || S2`；`key = HKDF-SHA256(ikm, salt = SHA256("keel-ecies-v1"), info = UTF8("keel/msg/v1") || 0x00 || v(u8) || suite(u8) || from(UTF-8) || 0x00 || to(UTF-8) || 0x00 || id(16) || ts(u64 BE) || E(33) || B_pub(33), 32 bytes)`。`0x00` 为分隔符；`id` 定长 16 字节，`ts` 大端 8 字节，公钥均为 33 字节压缩格式。
5. 用 XChaCha20-Poly1305 加密内层 payload；随机 24 字节 nonce。
6. AAD = 外层头部（去掉 `ct`/`sig`）的规范 CBOR 字节；头部与密文绑定。
7. 不逐条签名；`sig` 字段在 suite 1 中必须不存在，出现则拒绝，避免歧义。

**安全性质（必须写进威胁模型）：**

| 性质 | 是否成立 | 说明 |
|---|---|---|
| 机密性 | 是 | 对服务器、网络中间人、其他用户成立 |
| 发送方真实性 | 是（对接收方） | S2；服务器不能伪造可读消息 |
| 完整性 | 是 | AEAD + AAD |
| 可否认性 | 是 | 无逐条公钥签名 |
| 前向保密 | **否** | 任何一方静态私钥未来泄露，所有发给该方的历史密文可被解密 |
| 后向保密 | **否** | — |
| 抗量子 | **否** | 地址版本与 suite 为未来留位 |
| 第三方可验证作者 | **否** | 接收方无法向第三方证明作者 |

- 通信私钥 = 聊天地址，v1 不支持密钥轮换；泄露后只能新建身份。产品文案与支持文档必须写明。
- 服务器可丢弃、延迟、重排消息；可伪造“已送达”回执；不可读明文。威胁模型按此写。

#### 2.3.2 外层信封（服务器可读，仅用于路由与策略）

| 字段 | 类型 | 说明 |
|---|---|---|
| `v` | uint | 协议版本，首期 1 |
| `suite` | uint | 1 = 双 ECDH + XChaCha20-Poly1305；2 = X3DH/DR（预留） |
| `kind` | uint | 1 = text，2 = media，3 = control（预留）；服务端只信这一档做会员策略 |
| `from` | tstr | 发送方聊天地址 |
| `to` | tstr | 接收方聊天地址 |
| `id` | bstr(16) | 随机消息 id；去重、ack、回执 |
| `ts` | uint | 发送方时间戳（毫秒）；仅展示，服务器另记 `received_at` |
| `eph` | bstr(33) | 临时公钥（suite 1） |
| `nonce` | bstr(24) | XChaCha20 nonce |
| `ct` | bstr | 密文（含内层 payload + padding） |
| `sig` | bstr(64)? | 预留；suite 1 不出现 |

- 编码：CBOR，确定编码（RFC 8949 §4.2.1）；AAD = 头部字段（去掉 `ct`/`sig`）的规范 CBOR 字节。禁止用 JSON 做密码学输入。
- `kind` 参与 AAD：服务器不能把 media 改成 text 绕过会员策略；客户端也不能在加密后改 kind。
- 大小限制：文字密文 ≤ 16 KiB（明文约 15 KiB）；整个信封 ≤ 64 KiB；陌生请求首条密文 ≤ 4 KiB。
- 服务端校验：`from == 设备令牌绑定的地址`；`to == 目标收件箱地址`；未知 `v/suite/kind` 拒绝；文字密文 > 16 KiB 或整个信封 > 64 KiB → 413 `payload_too_large`；通过后首条陌生请求再判：`4 KiB < 文字密文 ≤ 16 KiB` → 通用 403，`kind=media` → 通用 403（完整顺序见 2.4.3）。

#### 2.3.3 内层 payload（仅接收方解密后可见）

```text
{
  "t": 1,                 // 1=text, 2=image, 3=voice, 4=video, 5=file, 6=control(预留)
  "b": "…",               // 文字内容；媒体消息可作 caption
  "re": bstr(16)?,        // 回复的消息 id
  "exp": uint?,           // 可选消失消息相对秒数；仅 t=1/2/3，缺省不写键
  "atts": [               // 媒体消息；每个附件一项，按发送顺序
    {
      "aid": tstr,        // attachmentId；同一附件的主媒体与预览图共享
      "v": 0 | 1,         // 0=主媒体，1=预览图
      "obj": tstr,        // R2 对象 key（256 位随机），与 IPC mediaId 相同
      "k": bstr(32),      // 该对象的独立内容密钥
      "hdr": bstr(24),    // secretstream header
      "sz": uint,         // 密文总大小
      "sha": bstr(32)?,   // 明文 SHA-256（解密后校验；IPC 层为小写 hex）
      "mime": tstr,
      "w": uint, "h": uint, // 图片/视频尺寸
      "dur": uint,          // 语音/视频时长毫秒
      "chunk": uint,        // 分块大小（字节）
      "chunks": uint,       // 分块数
      "fn": tstr?           // 可选显示文件名（C-17，仅主变体 v=0；≤255B basename，去控制符）
    }
  ]
}
```

- 附件密钥、header、对象 key、MIME、尺寸全部在内层；外层只看到 `kind=media` 和 R2 对象大小。
- `atts` 顺序与 UI 附件顺序一致；`obj` 即 IPC 的 `mediaId`，服务端不解析数组内容。
- **`exp` 协议（2026-12-17 B1-0 冻结，v9 扩出站白名单）**：仅 `t=1/2/3`（文本/图像/语音）可携带；`t=6` 控制帧与未知内层类型即使出现也忽略。编码用 canonical CBOR（RFC 8949 §4.2.1 键排序、最短整数），Off/旧消息缺省**不写该键**；出站只写白名单 `86400|259200|604800`（出站 helper `is_transmissible_message_expiry_secs`；`0` 永不写内层）。入站只接受 CBOR 无符号整数：`1..=604800` 保留，`>604800` 截断为 `604800`；`0`、负值、非整数、溢出/无法表示及坏值忽略该字段（按无 `exp` 处理，不拒绝整帧、不落占位）。`exp` 不进入 IPC DTO、事件或日志；AAD 只覆盖外层头部字段，不因 `exp` 变化；服务端不读取 `exp`，7 天 TTL 不变。固定向量见 `docs/contract/vectors/suite1-envelope.json`（旧 4 条逐字节不变；v9 新增 `suite1-media-filename`，内层 `atts[].fn`）。
- **媒体附件文件名 `atts[].fn`（C-17，2026-12-17 v9）**：内层 `atts[]` 每项可选 `fn`（UTF-8 字符串，仅主变体 `v=0`；预览对象不适用）。发送校验：取 basename（去路径分隔符/目录）、去控制字符、UTF-8 长度 ≤255B；非法/超长/空则省略键不写（不拒绝发送）。接收校验：类型非 text、超长、含控制符或非法 UTF-8 则忽略该键，不拒绝整帧、不落占位；旧 v8 解析器容忍未知键、忽略 `fn` 不拒帧。DTO `MessageAttachment.filename?` 可选（无则省略；`message_list` 从解密内层填回），不落 DB 新列、无 DB 迁移；Debug 输出脱敏；服务端/上传头/事件/日志零改动。
- 内层 `t` 才是 image/voice/video/file；服务端不需要知道。
- 内层 payload 先加 2 字节长度前缀，再填充到 256 字节的倍数；填充字节随机；最后整体加密。服务器只能看到粗粒度长度分桶。

#### 2.3.4 ID、重放、顺序、去重

- `id` 为 128 位随机数；客户端重试必须复用同一个 `id` 和同一份密文（或重新加密但保持 `id` 不变）。
- 客户端持久化已见 `id`，重复直接丢弃；被阅后即焚删除的消息保留 id 墓碑，防止重放重新显示。
- 服务端在 7 天存储期内按 `(from, id)` 去重；重复投递返回成功但不重复入队。
- 服务端在收件人邮箱内分配单调 `serverSeq`；客户端收到的消息按 `serverSeq` 排序，自己发的按本地发送顺序；跨方向合并用本地接收时间。`ts` 只用于展示，不做安全排序依据。
- `ack` 幂等；ack 丢失由服务端重发 + 客户端去重兜底。

#### 2.3.5 媒体加密

1. 发送方为每个附件独立生成随机 32 字节内容密钥；不得复用消息密钥或其他附件的密钥。
2. 使用 **XChaCha20-Poly1305 secretstream**（`crypto_secretstream_xchacha20poly1305`）：`init_push` 生成 24 字节 header，按 1 MiB 分块 `push`，每块带 `MESSAGE`/`FINAL` tag；接收端 `init_pull` 校验 header、顺序与 final tag。
3. 若自组实现：`nonce = 16 字节随机前缀 || 8 字节大端块计数器`，最后一块必须带 final 标志；不得把 24 字节文件 nonce 直接追加计数器。
4. 密文上传 R2；对象 key 为 256 位随机串，不含地址、时间、类型；key 只出现在内层 E2E payload。
5. 外层只看到 `kind=media` 和 R2 对象大小。
6. 接收方下载密文，先校验密文大小与密文 SHA-256（传输/幂等用），解密后再校验明文 SHA-256（内层 `sha`，若提供）；成功后发 `media_ack`，服务器删除对象或 7 天 TTL 兜底。两类 SHA-256 不混用：密文 SHA-256 用于传输完整性与 `uploadId` 幂等，明文 SHA-256 只用于解密后内容校验。
7. 发送方本地保留密文与密钥（用 LSK 加密记录），以便 7 天内重发；不依赖服务器长期保存。
8. 上传接口按 §2.4.7 平台策略只对会员开放；上传前校验大小/配额；对象 key 不得出现在日志/错误上报。未发送的孤儿对象按上传时间 + 7 天清理；消息受理后改按消息服务端接收时间 + 7 天（见 2.4.6）。
9. 客户端在加密前完成压缩、转码与缩略图生成（含图片预览图）；服务器只接收并存储密文，不做转码、缩略图、格式转换或内容分析，也不依赖 Cloudflare Stream / Images 等需要明文的服务。
10. 媒体密文保留期与消息一致：消息受理后从服务端接收时间起算，最长 7 天；未发送的孤儿对象从上传时间起算 7 天；接收方 `media_ack` 后服务端立即删除（见 2.4.6）。
11. 内容安全后果：服务器无法做病毒扫描或 CSAM 检测；处置依赖地址级举报（仅记录被举报地址、分类、时间与举报人哈希）、自动阈值与拉黑/本地过滤，不收集消息明文；见 2.5.3、2.5.5 与[产品需求](../product/requirements.md) 10.2（2026-12-25 举报简化）。
12. 下载 URL 的签名与缓存策略定稿见 2.11.4：`/m/{key}` 使用 `exp/kid/sig`，有效期 1 小时；响应头 `private, no-store` 等。

> 命令层：媒体契约已于 2026-12-07 冻结并已进契约（`media_upload` / `media_download` / `media_ack` / `media_cancel`，4 命令 + 2 事件）；D11 已使 `CONTRACT_VERSION` 升 3（当时；现为 16），媒体加入不再另升。core 与服务端待实现；字段表见 [媒体契约增量](../contract/media-v3-draft.md)。

#### 2.3.6 升级档（suite = 2）

- 预留 X3DH + Double Ratchet（Signal 档），第二阶段实现；上线前必须独立评审与外部审计。
- 身份钥匙仍是通信钥匙，地址不变；发布 Signed PreKey 与 One-Time PreKey，由身份钥匙签名。
- 曲线与库的决策单独评审：secp256k1 自研 vs `vodozemac`（Curve25519）vs `libsignal`（AGPL）；不要在 MVP 里混用。
- 版本协商：客户端声明支持的 suite；未知版本提示升级；不允许降级到 suite 1 重放旧消息。
- 从 suite 1 升级到 suite 2 时，旧消息仍按 suite 1 解密；新消息按 suite 2；客户端同时支持两档。

#### 2.3.7 群聊（第二阶段）

- 阶段一仅一对一，不提供群聊入口，也不预埋自定义群组协议。
- 阶段二采用 MLS（RFC 9420），Rust 侧使用 `openmls`；不自研群组密钥协议。
- 群成员上限待定，不写死具体数值；上限受消息扇出、密钥轮换、离线信箱与存储成本约束，排期时评估。
- 群聊消息仍走 E2E；服务端只做投递与密文暂存，不读取消息内容。群名、成员列表等路由所需最小元数据的可见范围，在群聊协议评审时定稿。
- MLS 与 suite 2（X3DH + Double Ratchet）是独立演进线；是否共享身份钥匙、如何混用，需单独评审，不在 MVP 混用。

### 2.4 投递、离线信箱与关系状态

#### 2.4.1 拓扑

```text
客户端 A ──HTTPS/WS──> Worker ──> D1（密文、消息、关系、seq_counters、rate_counters）
                          └──────> MailboxDO(B)（实时推送 / WS，不持久化消息）
                                     └─DO RPC─> MailboxDO(A)（送达回执通知）
R2：加密媒体
```

- 每个收件人一个 Mailbox DO，只负责实时推送与 WS；DO id 用地址字符串（`idFromName(address)`）；地址公开，不作为秘密。消息密文与元数据落 D1，DO 不持久化消息。
- 客户端只需连一条 WebSocket 到自己的邮箱 DO。
- 发件人消息密文写 D1，服务端不保存发件箱副本；发件人本地保存已发送消息。
- 回执：收件人 ack 写 D1；收件人 DO 通过 DO RPC 通知发件人 DO。发件人离线时，回执作为 D1 短期控制记录暂存，最长 7 天。

#### 2.4.2 存储分工

| 数据 | 位置 | 保留 |
|---|---|---|
| 未投递消息密文 | D1（`messages`） | ack 后清空密文/内容，保留 `(from_addr,id)`、`to`、`serverSeq`、`receivedAt`、`envelope_sha256` 等元数据至 7 天；仅 E2E 密文，服务端无解密能力 |
| 消息请求（首条陌生消息） | D1（`requests`） | 接受/拒绝/7 天过期 |
| 请求状态、拉黑关系 | D1（权威；DO 只读缓存，不持久化） | 长期（随账号删除） |
| 送达回执（短期控制记录） | D1 | 最长 7 天 |
| 限流计数 | D1 `rate_counters`（原子 UPSERT；DO `rate_windows` 仅热缓存） | 窗口重置覆盖 |
| 公钥目录 | D1 | 长期（随账号删除） |
| 会员状态 | D1 | 到期后保留必要支付记录 |
| 设备与推送令牌 | D1 | 吊销/过期；建议 ≤90 天，access token 更短 |
| 加密媒体 | R2 | media_ack 即删；最长 7 天 |
| 媒体 tombstone 元数据 | D1 | 不含内容；acked 至原 TTL，expired 最长 14 天；隐私政策披露 |
| 举报最小记录 | D1 `reports` | `report_id`/`category`/`reporter_hash`/`reported_address`/`created_at`，`UNIQUE(reported_address, reporter_hash)`；不写 R2、不存消息 ID/明文/证据；不按 180 天清理，未达阈值地址暂不清理；不随账号删除 |
| 举报处置 | D1 `address_enforcement` | `muted`（`muted_until`）到期由举报写入惰性清零 + 每日 cron 删除；`banned` 永久保留；不随账号删除 |
| legacy 举报 R2 对象 | R2 `reports/` | 不再写入；仅由每日 cron 分批清空 |

#### 2.4.3 发送流程

1. 客户端用通信钥匙加密，构造信封；`kind` 由内层类型映射（文字→text，媒体→media）。
2. `POST /v1/messages`，`Authorization: Bearer <access_token>`；服务端校验 token → 地址，要求 `envelope.from == token.address`。
3. **只读查重（先于关系/限流，v13 收窄保留）**：按全局唯一索引 `(from_addr, id)` 查已有行。命中且存量行 `to` 与 `envelope.to` 一致、原本可返回 `202`/既有终态时，**仅在返回前补一次双向 active block 检查**：active → `403 blocked`；无 block → 完全沿用原 `202`/`409`/终态响应与 `serverSeq`，不再重校验会员、媒体、限流、存在性、请求配额；命中且 `to` 不一致 → `409 conflict`，不新增 block 检查；未命中继续后续步骤。此步只读，并发正确性仍由插入批内唯一索引保证；早期重放不消耗发件人/请求/收件人配额。
4. 校验 `envelope.to == 目标收件箱地址`（本次投递的目标）；不等返回通用 403。
5. 尺寸、版本与 `kind`：未知 `v/suite/kind` 拒绝（`invalid_request`）；文字密文 > 16 KiB、整个信封 > 64 KiB → 413 `payload_too_large`。16/64 KiB 检查先于后续 4 KiB 策略判断。
6. 媒体消息：`requireMediaMembership`（命中平台策略且非会员 → 403 `membership_required`，先于目录/拉黑/关系）→ `parseMediaIdsField` → `validateMediaIds`；非媒体继续。
7. 发件人分钟/日限流（新 id；保留现有顺序；被拉黑者的探测/重试仍消耗发件人配额，防滥用）。
8. 收件人存在性：不存在/不可用 → `403 forbidden`（未注册地址不伪装 blocked，也不向被拉黑方暴露目录）。
9. **双向 active block 检查（新 id）**：查 `blocks WHERE unblocked_at IS NULL`；任一方向 active → `403 blocked`（`{"error":{"code":"blocked","message":"Blocked"}}`，不携带方向、地址、时间戳）。位于存在性之后、收件人入站限流与请求配额之前；正常命中在此直接返回，不进入第 10 步，不扣收件人桶。
10. **收件人入站限流 + 关系门禁**：先按现顺序执行 `msg_send_recipient` 收件人分钟限流（独立 batch 立即扣减、不可随插入回滚），再执行 `evaluateSendGate`：删除 `cooldown`/`hasCooldown`/`UNBLOCK_COOLDOWN_MS`；读取 `accepted/pendingOutbound/pendingInbound`（过期请求惰性清理保留）。正常 blocked 已在第 9 步返回；若 block 在检查通过后、插入前竞态提交，发送仍会进入本步并可能扣减收件桶（见第 12 步副作用）。
11. 请求路径：媒体需 accepted；已有 pending → `429 rate_limited`；首条请求密文 ≤ 4 KiB（否则 `forbidden`）；请求日/周配额；大小/期限校验。全部通过才写库。
12. D1 单批原子插入（`messageInsertStatement` + request 行/seq 计数器）：批内先查 `(from_addr, id)`——存在 → 按步骤 3 返回 202/409，不得因守卫判成 403；不存在 → 带 `NOT EXISTS` 守卫（active block/关系；未接受对另加「无待处理请求」）条件插入并分配 `next_seq`；`receivedAt` 与 `expire_at = received_at + 7d`。**副作用口径**：发件人限流（第 7 步）在 block 前已扣；竞态下请求日/周配额与收件人入站限流（第 10 步）也可能作为独立 batch 已扣，不可回滚，按实际检查顺序如实断言；除限流/配额计数外不落 messages/requests/receipts 行，不推进 seq。**正常 blocked 新 id 在第 9 步拦截，不进入请求配额扣减。**
13. 批结果：message 0 行时先重读 `(from_addr,id)`；存在 → 202/409；不存在再复查 active block → `blocked()`；否则按现逻辑返回 `forbidden`/`rate_limited` 等，且不得留下 request 行或已推进 seq。并发/重试同一 id 只有一侧 `changes()=1`。`message_retry` 重发自同一 `deliver` 路径。
14. 返回 `202` 与 `serverSeq`；DO 推送为尽力步骤，失败由重连补发/`sync_pull` 恢复。
- **block/reject 独立成批**：block/reject 是独立 D1 批；消息插入批内的 `NOT EXISTS` 守卫读取已提交的 block/关系状态。block 已提交且不存在同 id 行时插入 `changes()=0` → `403 blocked`、不得落库；先插入后 block 的已落库消息自然保留，不回删。
- **媒体上传门禁（v13）**：`POST /v1/media` 保留会员/头校验/发件人限流；其后、读 body 前执行双向 `assertPairNotBlocked`（含服务端幂等重放）→ `403 blocked`；`media_objects` 写守卫加 active block；孤儿对象按生命周期清理。
- **错误与探测边界**：未注册地址仍 `forbidden`；只有 active block 明确返回 `blocked`。新 id 发件人限流/存在性位于 block 前，保留防探测与既有错误面。

#### 2.4.4 关系状态必须双向一致（R1；v13 拉黑/解除设计 v4）

- **接受**：D1 事务写 `peers(A)=accepted`（双向视图读同一权威行），并通知双方 DO 推送给客户端。
- **直接回复 = 接受**：B 客户端先调用 accept，再发送回复。
- **拒绝**：D1 先查 accepted（即使本方已有 active block 也 → 409 `conflict`）；无 accepted 且已有 active block → 200 原 `blockedAt`；无 accepted 且有 inbound pending → 拉黑并删除本对 pending 请求，写中性 `undelivered` 回执；A 客户端收到通用「未送达」回执，不暴露拒绝原因。
- **拉黑/解除**：即时生效、无 24 小时冷却；服务端不删除 accepted 关系与历史，只清 pending；解除不删关系、不回复活旧请求；解除后被拉黑方可立即重新发起。拉黑期间双向发送均拒绝；被拉黑方收到 `403 blocked`（用户已确认暴露方向）；block/unblock 只向操作方设备推 `relation{change:"blocked"|"unblocked",blockedCount}`，**不向被拉黑方推 block/relation 事件**；批内实际删除的 pending 若插入中性 `undelivered`，按实际插入行向请求方推送（不含原因/方向），重复 active block 不重复清理/推送。
- `/v1/relations` 不再过滤 active block，按基础关系返回 accepted/requested/rejected（pending 已删）；`toRelation` 合并优先级为 `accepted > requestedIn > requestedOut > rejected`，历史 `rejected` 不遮盖现存 pending。
- 关系表权威在 D1；DO 只读缓存，不持久化关系状态；客户端本地 `local_blocks` 为拉黑叠加层/缓存，清理旧 pending 须有服务端权威证明（见拉黑设计 v4 §5.2：`request_reject` 成功，或 active block 前后同 `blockedAt` 且完整 relations 同步 none/rejected；本地 requested/rejected/部分页不作证据）。
- 验收用例：A 请求 → B 接受 → B 发文字/图片给 A → A 正常收到，不触发第二次请求限制；A 被拉黑期间重试旧消息/新消息均 `403 blocked`；解除后立即恢复/重新请求成功。

关系状态（服务端基础关系 + 客户端有效叠加层）：

| 状态 | 含义 |
|---|---|
| `none` | 无关系 |
| `requested` | 一方已发出首条请求，等待另一方处理 |
| `accepted` | 双方已接受，正常收发 |
| `rejected` | 首条请求未接受/未送达的历史基础状态；不删除 accepted 历史，不永久锁 composer |
| `blocked` | 客户端有效关系叠加层：任一方拉黑；服务端基础关系仍可为 accepted/requested/rejected，不写入 `relation='blocked'` |

转移：

1. `none` + A 发首条文字 → `requested`；消息进入 B 的请求队列，不进入主会话；A 最多只能发这 1 条。
2. B 接受（显式按钮或直接回复）→ `accepted`；请求消息移入主会话；D1 更新后双方 DO 只负责推送；A 收到“已接受”控制通知。
3. B 拒绝 → 拉黑 A 并删除 pending 请求；A 只收到中性「未送达」回执；A 之后发送返回 `403 blocked`，解除后可立即重新请求。
4. B 在 `accepted` 中拉黑 → 有效关系 blocked；保留 accepted 基础关系与历史；A 的消息/重试返回专属 `403 blocked`，不推送拉黑事件。
5. B 解除拉黑 → 立即生效、无冷却；accepted 基础关系恢复可直接通信；未接受者按首次请求流程可立即重新发起；不恢复已删除的旧 pending。
6. 请求 7 天未处理 → 自然过期，消息删除并写 `expired` 回执；A 可重试，但受全局限流。
7. 首条请求只允许 `text`，密文 ≤ 4 KiB；媒体请求直接拒绝。

- 拒绝语义（2026-12-24 拉黑设计 v4）：拒绝即默认拉黑，解除立即生效、无冷却；PRD 2.3、消息契约 v13 与本条同步。

#### 2.4.5 接收、ack 与回执

1. 客户端收到信封，先持久化密文，再批量 `POST /v1/ack` 或通过 WS 发 ack；存储满/写失败不 ack。
2. D1 清空该消息的密文/内容（置空），保留 `(from_addr,id)`、`to`、`serverSeq`、`receivedAt` 等元数据（步骤 3/10 的 `to` 比较依赖该字段）至 7 天；通知发件人 DO 发回执。
3. 客户端按 `id` 去重；重连时按 D1 中未 ack 的行补发（补发帧协议 S0b）。
4. 媒体单独 `media_ack`：收到信封 ≠ 下载完媒体；否则服务器会在接收方下载前删媒体。
5. 发送方状态：发送中 → 已送达（收到回执）→（未来可选）已读；7 天未 ack → 未送达（已过期）。
6. 回执由服务端断言，不是接收方签名；若产品要求强送达证明，再引入签名回执。

#### 2.4.6 TTL、重试、配额与限流

- **7 天**从服务器接收时间起算；客户端 `exp` 只影响本地提前丢弃，不改变服务端 7 天；服务端不信任客户端时间。
- 到期未 ack → D1 TTL 清理（Cron + 读时惰性）；客户端下次上线不再收到；发件人本地标记“未送达（已过期）”。
- 媒体与消息同一 7 天上限；消息受理后媒体 TTL 锚定消息服务端接收时间；关联由 `POST /v1/messages` 的不透明 `mediaIds` 建立（只暴露附件数量与分组，不暴露类型），未列出的孤儿媒体对象按上传时间 + 7 天清理。消息 ack 与媒体 media_ack 分离。不含内容的 tombstone 元数据最长 14 天（见 2.4.2）。
- 离线密文保留期固定 7 天（2026-12-07 确认不变）；不提供服务端密文备份或恢复。“恢复”仅指用助记词重新登录后拉取服务器上未过期、未 ack 的密文，不是服务端备份恢复。接收方 ack 后服务端立即清空该消息的密文/内容（媒体对象直接删除）；重装、换机或重新导入助记词后，超过 7 天的消息与媒体不可恢复。
- 重试：客户端重连时按 D1 未 ack 行补发（S0b 帧协议）；推送只作唤醒/本地查找提示（可选随机消息 ID `mid`，不含内容，见 2.7）；客户端拉取后 ack。
- **收件箱配额**：每收件箱待处理 ≤ 10,000 条或 256 MiB（按 D1 配额校准）；每发件人对单收件人待处理 ≤ 100 条；满则 429 `mailbox_full`。
- **限流（初始值，可调）**：

| 维度 | 限制 | 执行位置 |
|---|---|---|
| 单条文字密文 | ≤ 16 KiB | Worker |
| 单个信封 | ≤ 64 KiB | Worker |
| 已接受会话发送 | 60 条/分钟、2,000 条/天/发件人 | D1（全局发件人 + 收件人维度）；DO 热缓存 |
| 收件箱入站 | 300 条/分钟/收件人 | D1；DO 热缓存 |
| 新请求发起 | 5 条/天、20 条/周/发件人 | **D1（全局发件人）** |
| 单对未接受 | 1 条 | D1；DO 热缓存 |
| 单收件人待处理请求 | 20 条 | D1；DO 热缓存 |
| 媒体上传 | 100 个/天、1 GiB/天（会员；1 GiB/天 由 100 个/天 × 单条密文上限 10,616,832 B 自然封顶 = 1,061,683,200 B ≈1.061 GB；服务端密文上限 10 MiB + 128 KiB 为宽松兜底，标准密文 `C(n) = 24 + n + 16 × max(1, ceil(n / 1,048,576))`、10 MiB 明文→10,485,944 B（开销 184 B）、余量 130,888 B 且不反推明文；另按 30 次/分钟防刷） | Worker |
| 目录查询 | 60 次/小时/IP + 令牌 | Worker |
| 登录挑战 | 10 次/小时/IP + 地址 | Worker |
| 媒体下载签名 | 按地址限流（初始值随实现校准） | Worker |

- 全局发件人计数不能只放在收件人 DO（换收件人即可绕过）；权威计数在 D1 `rate_counters`（原子 UPSERT），DO 的窗口仅作热缓存。
- 429 返回 `Retry-After`；未注册/不可用/目录等非 block 面保持通用错误；active block 按 v13 返回专属 `blocked`（用户已确认暴露），不携带方向/地址/时间戳。

#### 2.4.7 API 轮廓

**客户端平台头**：共享内核在每个 HTTP 请求上带 `x-keel-platform`（按 `cfg!(target_os)` 统一设置；WebView 不直接访问服务端，不单独设置）。该头**不是鉴权因子，也不是安全边界**，只决定「该平台是否执行会员判定」，属 App Store 合规引导（审核看官方客户端行为）；伪造 `android` 可规避本平台判定，但不会获得任何鉴权或数据权限，残余风险是营收漏损，已记录在案。

- 取值与解析：只接受精确的 `ios` / `android` / `desktop`（大小写不敏感查找、去首尾空白）；多值、逗号合并（如 `ios, android`）、含自造代理头或长度 > 16 字符一律按 `unknown` 处理；缺失同样为 `unknown`。
- 开关与优先级：`enforced = (MEDIA_MEMBERSHIP_ENFORCED !== "false") && platformAllowed(platform)`。`MEDIA_MEMBERSHIP_ENFORCED` 是 kill switch（只有显式 `"false"` 关闭）；`MEDIA_MEMBERSHIP_PLATFORMS` 只决定平台集合，格式为小写逗号分隔枚举（`ios` / `ios,android` / `all`，允许空白）；**非法或空值按「不判定任何平台」处理并打告警日志**（宁可暂时不强制，也不能因拼写错误打死媒体发送）。未设置（undefined）与空串同义，均视为未配置。`all` 命中所有平台（含 `unknown`/缺失），即不受平台头影响、一律判定；`ios` 时缺头/未知放行。**部署硬检查**：翻 `MEDIA_MEMBERSHIP_ENFORCED` 前必须确认 `MEDIA_MEMBERSHIP_PLATFORMS` 已配置且校验通过（非法/未配置等于全平台不判定，属 fail-open）。
- 本批期望态：两环境 `MEDIA_MEMBERSHIP_ENFORCED=false` 维持现状；客户端就绪并验收后才翻。
- 失败关闭：命中平台策略时会话会员查询失败 → 5xx，不放行；未命中平台 → 跳过查询，不产生额外 D1 往返。
- 客户端 entitlement 推导（P3b UI）：客户端只按 `GET /v1/membership` 的 `until` 与本机时间严格比较（`until > now`，离线宽限 0 秒）判定 active/expired；从未取到过记录为 unknown（放行）。服务端 `active` 当前与 `until` 等价；若未来撤销/退款语义改为「`active=false` 而 `until` 未过」，客户端推导与契约须同批修改。时钟偏移：展示与预判用本机时钟，联网首刷与服务端判定纠偏，安全边界始终在服务端。
- 日志与隐私：平台值只进聚合日志/指标，**绝不作为限流键的组成部分**（否则伪造头可刷新配额）；错误响应与访问日志不得回显原始头值。
- 演进：App Store 提审前把「缺失/未知按 `ios` 处理」写进同一策略（一行改动）；桌面/网页购买已于 2026-12-16 收窄不做，`MEDIA_MEMBERSHIP_PLATFORMS` 本阶段维持 `ios`；Android 接入 Play Billing 时再按平台单独配置，不再按「网页购买上线」演进。
- WS 不消费该头：内核只在两个 HTTP 构造点加头，WS 路径零改动。

| 方法 | 路径 | 鉴权 | 用途 |
|---|---|---|---|
| POST | `/v1/auth/challenge` | 无 | 下发一次性挑战（32B，5 分钟，绑定 pk/地址；`purpose` 可选，默认 `login`，删除用 `delete`；响应含 `iat`，Unix 秒整数，由服务端下发） |
| POST | `/v1/auth/verify` | 挑战签名 | 换 access/refresh token；`sig` 为 base64url 无填充 |
| POST | `/v1/auth/refresh` | refresh token（不透明，原子轮换） | 轮换 access token（refresh 轮换） |
| POST | `/v1/devices/push` | access token | 登记/更新/注销推送 |
| GET | `/v1/ws` | access token（仅首帧 `auth`） | 收件人邮箱 WebSocket；禁止 query/头传 token |
| POST | `/v1/messages` | access token | 投递信封 |
| POST | `/v1/messages/status` | access token | 查询自己发出消息的送达状态（`delivered\|undelivered\|expired`，≤200 条） |
| POST | `/v1/ack` | access token | 批量确认消息 |
| POST | `/v1/media` | access token（按 §2.4.7 平台策略要求会员） | 上传加密媒体 |
| POST | `/v1/media/{key}/sign` | access token | 签发媒体下载 URL（G4） |
| GET | `/m/{key}?exp=&kid=&sig=` | 签名 URL | 下载加密媒体 |
| POST | `/v1/media/ack` | access token | 确认媒体已下载 |
| GET | `/v1/directory/{addr}` | access token | 精确查询地址是否存在 |
| GET | `/v1/membership` | access token | 读取自己的 entitlement：`{active, until, tier, source, enforced?}`；`enforced` 为按请求平台（`x-keel-platform`）实时计算的门禁状态（总闸 × 平台策略），缺省时客户端不得本地拦截；无行时 `{active:false, until:0, tier:"", source:""}`（有平台头时同样附 `enforced`）；`cache-control: no-store`；401 语义同其它端点；D1 失败 5xx 失败关闭，不得放行。`/v1/account` 落地后由它取代 |
| POST | `/v1/membership/appstore` | access token | 提交 `transactionId` 或 `originalTransactionId`（二选一、≤64；限流 10 次/分钟/地址）；服务端调 App Store Server API（生产 host 404 回退 sandbox）校验后落库，返回 `{active, until, tier, source}`；错误码 `invalid_transaction` 400、`membership_conflict` 409、`appstore_unavailable` 503（带 `Retry-After`） |
| POST | `/v1/membership/app-account-token` | access token | 幂等签发每地址一枚 `appAccountToken`：`{token}`；StoreKit 购买时回传；限流 10 次/分钟/地址 |
| POST | `/v1/webhooks/appstore` | 无（Apple 调用；按 IP 限流） | ASSN V2 通知：`{signedPayload}`（整包 ≤64 KiB、payload ≤48 KiB）；先验 x5c 链、Apple 叶/中间扩展与签名，再按 `notificationUUID` 幂等处理；非法 400 不落库、D1 失败 500 交 Apple 重试；事件矩阵与保留见 2.5.1 |
| GET | `/v1/requests` | access token | 拉取消息请求 |
| GET | `/v1/relations` | access token | 同步基础关系状态（accepted/requested/rejected，keyset 分页；**v13 移除 active block 过滤**；`toRelation` 优先级 `accepted > requestedIn > requestedOut > rejected`；见消息契约 §10.1） |
| POST | `/v1/requests/{peer}/accept` | access token | 接受请求（双向同步关系；批内 active block 守卫） |
| POST | `/v1/requests/{peer}/reject` | access token | 拒绝并拉黑：**先查 accepted → 409（即使已有 active block）**；无 accepted 且已有 active block → 200 原 `blockedAt`；否则同 block 路径 |
| POST | `/v1/block/{peer}` | access token | 拉黑：200 `{blockedAt}`；重复 active 返回原值；保留 accepted、只清 pending；不向被拉黑方推事件；推 `relation{change:"blocked",blockedCount}` 给拉黑方 |
| DELETE | `/v1/block/{peer}` | access token | 解除：200 `{unblockedAt?}`；不删任何关系、无 `cooldownUntil`；已解除返回原值/未拉黑返回 `{}`；推 `relation{change:"unblocked",blockedCount}` 给拉黑方 |
| GET | `/v1/block` | access token | 返回本方 active blocks `{blocks:[{address, blockedAt}]}`（无 cooldown；完整响应） |
| POST | `/v1/report` | access token | 地址级举报：body 仅 `{ peer, category }`；旧 `target`/`messageId`/`includePlaintext`/`plaintext`/`envelope` 等旧键或未知键一律 400 `invalid_request`（客户端映射 IPC `INVALID_INPUT`）；`peer` 非法/空/自举报 400 `invalid_request`；不写 R2、不写 `report_access_log`；限流 10 次/分钟、50 次/天（`csam` 仅免日限）；处理顺序：限流 → 惰性清零过期 muted → `INSERT OR IGNORE` → 计数 ≥5 banned / ≥3 且无 active mute → muted now+24h（不延长）；四分类同路径；每日 cron 清过期 muted 的 reports+enforcement 与 legacy R2 `reports/`（2026-12-25 v15） |
| POST | `/v1/account/delete` | access token + 挑战签名（`purpose=delete`） | 受理删除服务端账号数据（目录、会员、登录会话、设备与推送令牌、消息与关系、请求与拉黑、媒体等）；仅用户选择“同时删服务端”时调用；响应含 `taskId`、`acceptedAt`、`nonce`，命中既有 active 任务时 `alreadyAccepted=true` 且 `nonce` 为该任务 nonce；**受理 ≠ 完成**，需轮询状态端点 |
| POST | `/v1/account/delete/status` | 无（凭 `(address, nonce)`，`requiresAccess:false`） | 查询删除进度：请求 body 仅 `{address, nonce}`；200 `{status: pending\|running\|done\|failed, acceptedAt, updatedAt, completedAt?}`；未知/不匹配统一 404 `not_found`；畸形/非规范化 400 `invalid_request`；429 `rate_limited` + `Retry-After`（120 次/分钟/IP）；全部 `no-store`；不返回地址/taskId/attempts/last_error |

> G1–G4 的签名/令牌/删除/媒体 URL 定稿见 2.11。

#### 2.4.8 账号删除

- 客户端入口：设置 → 账号 → 删除账号/身份；必须验证本地密码并二次确认，与自毁口令的静默擦除区分。
- 默认动作：**只清本地**（密钥、钱包、消息与本地数据库）；删除前明确告知不可恢复，仅靠助记词可重新导入。
- 联网时额外询问“是否同时删除服务端账号”，默认关闭；用户确认后才构造并提交通信钥匙签名的删除请求。
- 执行顺序（选择删服务端时）：验证密码 → 生成并持久化删除会话（地址+nonce）→ 构造并提交通信钥匙签名的删除请求 → 服务端受理返回任务凭据 → 停在两阶段进度页轮询 `account_delete_status` → **仅服务端确认 `done` 后**执行本地擦除 → 回到首启。**不得先销毁签名钥匙**，否则服务端无法验证且会留下无法删除的残留数据。
- 两阶段进度（2026-12-21 用户定案）：阶段一“服务器数据正在删除…”等待服务端完成确认（期间禁止重登、恢复购买、购买与返回）；阶段二“本地数据正在擦除…”执行本地擦除；取消 7 天本地 pending 提醒。`phase` 为 `pending`/`running` 时停留阶段一；`done` 才擦本地；`failed`/`unconfirmed`/断网/超时留在进度/重试页且不擦本地（不提供返回/重登/进入主界面）；App 被杀或重启后先恢复删除会话并凭 nonce 免解锁继续查询。
- 离线（请求发出前）：显式 `deleteServer=false` 只允许本地擦除；`deleteServer=true` 返回 `NETWORK`，不擦本地、保留服务端账号，之后可用助记词找回；不得静默降级为只清本地。
- 删除恢复锁定解锁（2026-12-23 v12）：删除进度/恢复页在 `account_delete` 返回 `VAULT_LOCKED` 后，必须先调用专用 `account_delete_unlock`（`{ password }` → `VaultStatus`）；无 4409 gate 时解锁成功后由 UI 调用 `networkEnable` 打开网络门，再重试 `account_delete`（4409 gate 下走 Direct）；不得调用普通 `vault_unlock`，避免误输入自毁密码触发静默擦除。`account_delete_unlock` 仅在存在有效删除会话标记时可用（Missing → `FORBIDDEN`，Suspicious → `INTERNAL` 并置 shell `erase_failed` latch）；内核只走正常密码槽位/正常 payload（`unlock_normal`/`verify_password`），自毁密码或错误密码一律返回 `AUTH_FAILED`，不擦除、不锁定、不写 wipe/删除标记、不改 push/网络/生物识别/preview（已解锁状态下输入 duress/错密码同样不改变已解锁态）；不执行普通 unlock 后的 scanner/network/messaging/WS/通知清理副作用，与锁共享 `lock_ops` 并在锁内复核 marker；4409 gate 活跃时成功解锁仅记录 fresh-unlock proof（由 `session_login_preflight` 消费，`account_delete`/`begin` 不消费 proof）。本命令自身不打开 network gate：4409 gate 下 `account_delete` 走 Direct 不依赖网络门；无 4409 的冷启动在线删除恢复由 UI 在 `account_delete_unlock` 成功后调用 `networkEnable` 打开网络门，再重试 `account_delete`（否则 `account_delete` 在 `!invalidation_active && !network_enabled()` 返回 `NETWORK`）。删除会话 marker 有效（Valid 或 Suspicious）且无 4409 gate 时，`networkEnable` 只打开内核网络门并返回 `enabled:true`（4409 gate 下仍返回 `enabled:false`），不构建 messaging service、不启动 WS/前台 reconcile/push 同步或 iOS purchases replay；双壳普通 `messaging()` 在 `ensure_erase_settled` 后按 marker guard 返回 `FORBIDDEN`（复用现有错误码，不新增 IPC 命令/事件/错误码），iOS `replay_block_reason` 为 `"account_delete"` 且保留 pending entry；`account_delete` 在线提交与本地擦除使用的 `messaging_for_remediation()` 旁路保留；marker 清除后恢复正常。
- 签名证明（通信钥匙挑战签名）→ 删除 D1 `accounts` 行、目录/会员/设备/推送令牌、登录会话与挑战、D1 中该账号的消息与关系、R2 媒体与头像对象；DO 只清理实时连接；最小 `reports`（仅被举报地址、分类、时间、举报人哈希）与 `address_enforcement` 按合规保留、不随账号删除（`muted` 到期由惰性清零 + 每日 cron 清除，`banned` 永久保留）；`report_access_log` 已删除，legacy R2 `reports/` 由每日 cron 清空；本地擦除在服务端 `done` 后走擦除流程。（2026-12-25 举报简化更新）
- 服务端异步执行（`deletion_jobs`）：`pending→running` 租约抢占，cron 与受理后 `waitUntil` 立即推进并发安全；终态条件更新防 `done` 回退；失败退避重试 `min(attempts×5min, 60min)` 至成功（取消 7 天按龄转 `failed`）；R2 按批 ≤1000 keys 删除、确认成功后再删对应 D1 行，R2/头像失败不置 `done`；末尾全表补扫与残留校验；`done`/`failed` 回执保留 30 天（可配置），`pending`/`running` 永不清理。
- 受理成功即吊销 token 并关闭旧 WS（4409）；`pending`/`running` 期间拦截 `challenge`/`verify`/`refresh`（403 `forbidden`）、access 路由（401 `unauthorized`）、WS（新握手 4401/旧连接 4409）、membership submit 与 push（409 `conflict`）、ASSN 通知按 `orphaned` 处理不写数据；`done` 后不再拦截，同助记词可重新注册新账号。
- 签名与幂等定稿见 2.11.3：challenge `purpose=delete`，签名对象 `{act:"delete", pk, ch, nonce}`（向量不变）；响应含 `taskId`、`acceptedAt`、`nonce` 与 `alreadyAccepted`；幂等只命中 `status IN ('pending','running')` 的同址 active 任务，`done`/`failed` 不命中、重建账号后再删新建任务。
- 最小举报记录与 `address_enforcement` 不随账号删除（防删号绕过处置；极小行与非内容字段），隐私政策写明保留策略；不含任何消息内容/ID/明文/证据。
- 对应 App Store 5.1.1(v)：只要 App 内可以创建账号，就必须在 App 内提供删除入口；不能只让用户发邮件。
- 状态：契约已更新（2026-12-21 v10：`CONTRACT_VERSION` 10，命令 60→65〔旧记 61 为未同步快照〕，新增 `account_delete_status`、`AccountDeleteResponse.nonce`、`AccountDeletePhase`/`AccountDeleteStatusResponse`；2026-12-23 v11：`CONTRACT_VERSION` 11，命令 65→66，新增只读 `message_peer_get`；2026-12-23 v12：`CONTRACT_VERSION` 12，命令 66→67，新增删除恢复锁定解锁 `account_delete_unlock`；2026-12-24 v13 拉黑/解除设计 v4：`CONTRACT_VERSION` 12→13，新增服务端 `blocked`/客户端 `BLOCKED`（错误码 23→24），命令仍 67（`block_list` 可选 `{localOnly?}`）、事件仍 14，删除 `cooldownUntil`/冷却，block 检查位于存在性后、收件人限流与请求配额前；原 24 小时冷却设计废止；2026-12-25 v14 彻底删除导出钱包私钥：删除 `vault_export_wallet_key` 与 `VaultExportWalletKeyResponse`（`CONTRACT_VERSION` 13→14、命令 67→66），事件 14、错误码 24 不变，恢复短语导出 `vault_export_mnemonic` 保留且入口移入 Account 页 DANGER ZONE；2026-12-25 v15 举报简化：`ReportSubmitRequest={peer,category}`，命令仍 66、事件 14、错误码 24；条款版本开发阶段暂维持 `TERMS_VERSION=1`，举报简化文案/生效日期 2026-12-25 已更新，发布前再统一升 2 并要求重新接受）；服务端与客户端按阶段实现与验收。

#### 2.4.9 个人资料与账号（昵称 / 头像；2026-12-16 定稿）

> 取代 2026-12-07/2026-12-10 的「服务端 account 明文存储、头像上传 R2」口径。现行依据：[产品需求 avatar-and-profile.md](../product/avatar-and-profile.md)。

- **本地存储**：自己的昵称/头像存本地 vault SQLite `profile` 单行；`profile_get` 读取、`profile_set` 部分更新（缺省字段不动，显式 `null` 清除，校验由内核负责）。对方资料缓存存本地 `peer_profiles`（由收到的消息信封更新，`peer_profile_get` 读取）；联系人备注存 `contact_notes`，仅本机、不随消息携带。
- **随消息携带**：昵称（1–24 个 Unicode 标量，trim 后非空）与头像 id 写入消息加密内层（`n` / `a`），服务端不可见、不存储、不审核；对方收到消息后才可见。无单独的资料同步接口。
- **头像**：仅从 144 个预置素材（96 Fluent Emoji 3D + 48 CC0 风景）选择，不支持上传、相册/拍照、外部 URL、恢复默认以外的最小操作；默认头像由地址哈希确定性派生。预置素材非 UGC，零审核。
- **删除 / 离线**：离线可改资料（本地写库），下次联网发送时自然携带；删除账号或本地擦除时 `profile` 行与 peer 缓存随 vault 清除。服务端无资料行、无 R2 头像对象（`accounts` 若存在仅作旧版兼容；新数据不写入）。
- 客户端：WebView 不直接访问 Cloudflare；资料读写经 core IPC `profile_get` / `profile_set` / `peer_profile_get` / `contact_note_set`。
- 状态：已实现（资料与头像批 2026-12-14/16；共享 UI 账号页、预置头像选择器、随消息携带与本地缓存均已验收）。

### 2.5 会员与防骚扰

#### 2.5.1 会员执行

- 会员绑定聊天地址：D1 `memberships(address PRIMARY KEY, until, tier, source, updated_at)`，`source` 取值 `ios`（StoreKit）/ `play`（Play Billing）；历史 `web`（网页购买）已于 2026-12-16 收窄取消，不再产生新值。与 `accounts` 同地址关联。本期先由 `GET /v1/membership` 返回明文 entitlement `{active, until, tier, source}`（TLS 内、无签名）；同响应附可选 `enforced`：服务端按 `MEDIA_MEMBERSHIP_ENFORCED` 总闸与请求平台（`x-keel-platform`，解析规则见 2.4.7）计算，供客户端预判门禁、与实际执行保持一致（总闸关闭或未命中平台时为 `false`，客户端不得本地拦截）；`/v1/account` 聚合与 Ed25519 签名 entitlement 留后续批次，落地后复用同一选择器。
- `memberships` 自 0001 已存在，`source` 可空且仅为审计字段（记录购买渠道）；会员资格只看 `until > now`，读取 NULL 时返回 `source:""`，**不得据此判非会员**。P2 新增 0016 三张表（`app_store_transactions` / `app_store_notifications` / `app_account_tokens`），不改既有表。
- 归属与来源（2026-12-15 拍板）：交易必须带 `appAccountToken` 且等于本地址服务端已签发的 token（`POST /v1/membership/app-account-token`），缺失或不等 → 409 `membership_conflict`，不做「先到先得」认领；`inAppOwnershipType=FAMILY_SHARED` 直接拒绝（400 `invalid_transaction`）。Sandbox 与 Production 交易都入账**并授予会员**（TestFlight/审核内购是 Sandbox），`environment` 落库可审计；残余风险（沙盒 Apple ID 由开发者创建、上线后监控 Sandbox 来源会员数）记录在案。
- `until` 合并：只取未撤销交易的 `MAX(expires_date)`；既有 `source` 非 `ios`（`play`、历史 `web` 或 NULL 的人工发放）视为受保护来源，更高的 `until` 不被 iOS 提交下调。
- 通知（ASSN V2，P3）：`POST /v1/webhooks/appstore` 由 Apple 调用、无 access token，按 IP 宽松限流（429 不落库）。
  - 验签：`x5c` 只接受 2–3 张，逐级 ECDSA 验签并 pin Apple Root CA - G3；叶证书必须带非 critical 独立扩展 `1.2.840.113635.100.6.11.1`，中间证书必须带 `1.2.840.113635.100.6.2.1`，非根证书最多 2 张。校验 `bundleId`，Production 还要求 `appAppleId` 与配置一致；`signedDate` 只接受不晚于 now+5 分钟、不早于 now−7 天。
  - 幂等与重试：`notificationUUID` 为 PK；`processed`/`orphaned` 重放直接 200；`failed` 允许重试；验签或 claims 非法 → 400 且不写任何通知表；D1 异常 → 500 交 Apple 重试。
  - 事件矩阵：带交易且属权威事件（`SUBSCRIBED`、`DID_RENEW`、`OFFER_REDEEMED`、`ONE_TIME_CHARGE`、`REFUND`、`REVOKE`、`EXPIRED`、`RENEWAL_EXTENDED`、`REFUND_REVERSED`）落账本并重算 `until`；`DID_FAIL_TO_RENEW`、`GRACE_PERIOD_EXPIRED`、`DID_CHANGE_RENEWAL_STATUS` 等只记录、不提前降级，等 `EXPIRED` 才落。`FAMILY_SHARED` 交易合法但不在权益范围：记 `processed` 并忽略。任何通知都不得删除消息或回收已发内容。
  - 乱序与撤销：陈旧判定只以**同类权威事件**（`SUBSCRIBED/DID_RENEW/OFFER_REDEEMED/ONE_TIME_CHARGE/REFUND/REVOKE/EXPIRED/RENEWAL_EXTENDED/REFUND_REVERSED`）的 `signed_date` 为基准，且入站带 `transaction_id` 时按交易维度比较；只记录事件（如 `DID_CHANGE_RENEWAL_STATUS`）不参与排序，避免把较早的 REFUND 重试误判 stale。更旧快照记 `processed`+`error=stale` 并跳过账本；`received` 行也计入基准以收窄并发窗口。账本撤销位默认只增不减（普通事件不清 `revocation_date`），只有 `REFUND_REVERSED` 显式把该交易 `revocation_date` 置空以恢复权益。`failed` 行 `error` 只存粗粒度错误码，不存 D1 原文。
  - 归属与保留：交易 token 查不到地址或 `accounts` 已删除 → 记 `orphaned`，绝不重建会员；账号删除不取消 Apple 订阅，用户需自行在商店订阅管理中取消（取消方式见产品需求 10.9）。通知行不含地址，保留 180 天后由 cron 删除。
  - 取消与续订：ASSN V2 `DID_CHANGE_RENEWAL_STATUS` 只记录不提前降级（用户取消后当前周期内仍保持会员），到期 `EXPIRED` 才降级；`DID_RENEW` 正常续期顺延 `until`。Google Play 侧按订阅商品（基础方案季度/年度）处理：`purchases.subscriptionsv2.get` 校验，RTDN `SUBSCRIPTION_RENEWED`/`SUBSCRIPTION_CANCELED`/`SUBSCRIPTION_EXPIRED`/`SUBSCRIPTION_REVOKED` 幂等写入，取消（`SUBSCRIPTION_CANCELED`）不提前降级、到期 `SUBSCRIPTION_EXPIRED` 降级，退款/撤销按 `SUBSCRIPTION_REVOKED` 置 `until` 为过去。
- iOS StoreKit 与 Android Play Billing 统一写入 D1 `memberships`：StoreKit 用 App Store Server API / Server Notifications 校验收据与续订，Play 用 Google Play Developer API 与实时开发者通知校验并幂等写入 `until`。任一渠道退款/拒付都把 `until` 置为过去。（2026-12-07 已确认 StoreKit 部分；2026-12-16 收窄：网页购买不做，原「网页购买用 webhook 校验签名」条款不再适用；2026-12-16 定稿：两渠道均为自动续订订阅。）
- 服务端签发 entitlement：

```text
claims = { addr, until, tier: "annual", iat, jti, kid }
sig = Ed25519(server_key[kid], canonical(claims))
```

- 客户端内置服务端公钥（支持多个 `kid`）；离线时校验签名并按 `until + 24h` 宽限展示；联网发送以服务端实时检查为准。
- 会员权益随地址恢复：同一助记词重新导入，地址不变，`until` 自动恢复；换新助记词 = 新账户，权益不迁移；EULA 写明不可转让。

#### 2.5.2 按 `kind` 执行

| `kind` | 含义 | 会员要求 | 服务端动作 |
|---|---|---|---|
| 1 `text` | 纯文字 | 无 | 允许；密文 ≤ 16 KiB |
| 2 `media` | 已接受会话中的媒体 | 发件人必须是有效会员（按 2.4.7 平台策略；策略范围当前仅 iOS，开关未翻前不生效） | 命中平台策略且非会员 → 403 `membership_required`（先于目录/拉黑判断）；未命中平台（当前 `android` / `desktop` / 缺头）放行；会员的已接受会话允许，首条请求中 media → 通用 403（不能作为首条）；媒体上传接口同样按平台策略拒绝 |
| 3 `control` | 协议控制（预留） | 无 | 只允许已接受会话/已登录设备 |

- 内层 `t` 才是 image/voice/video/file；服务端不解析。
- 媒体上传双重执行：R2 上传接口按同一平台策略只对会员开放；文字密文 16 KiB 上限限制「把图塞进文字」。
- 客户端在非会员时隐藏图片/语音/视频/文件入口；服务端仍是最终权威。
- **残余风险**：改过的客户端可把小媒体塞进 text 信封；官方客户端按文字渲染，不会得到图片体验；接受该残余并写进文档。

#### 2.5.3 拉黑、举报与 UGC 合规（Apple 1.2）

状态（2026-12-25）：拉黑/解除 v4 随 v13 实现更新；举报简化阶段 0 设计与文案已落盘（Vera PASS），阶段 1 契约 v15 + 内核完成（Rhea PASS），阶段 3 共享 UI 已落盘（2026-12-25；15 个 UI 测试文件 202 pass、typecheck 通过；Vera i18n 文案复核 PASS（2026-12-25，报告 sha256 `90fa5a41…`），Rhea PASS），阶段 2 服务端已落盘（2026-12-25；9 个测试文件（`server` 下 vitest）199 tests passed、typecheck 通过；Cloudflare PM 复审 PASS + david 评审 PASS with notes（N1/N2/N3 已闭合；非阻塞 notes 不阻断））；不做人工审核、举报队列或运营 SLA。以下为审核前必须落地的要求。

**拉黑（v13 / 2026-12-24 设计 v4）**

- 会话内提供拉黑/解除；设置内提供黑名单管理页（本地优先渲染，保护项仍可见可重试；列表底部单次说明），可解除。
- 拉黑即时生效、无 24 小时冷却：拉黑后本地隐藏会话、停止推送、锁定发送；服务端在 D1 写 active block，拉黑期间双向发送/重试/新建请求均返回专属 `403 blocked`（不携带方向/地址/时间戳）；未注册地址仍 `forbidden`。
- 已接受会话保留 accepted 基础关系与完整历史，不因拉黑删除；被拉黑方收到专属 blocked 文案（用户已确认接受暴露；客户端按离线 `ownBlocked` 区分「你已拉黑对方」与「你已经被拉黑」）。
- 解除立即生效、无冷却，不删除任何关系；已接受会话直接恢复双向历史与发送，未接受者可立即重新发起；仅按权威证明清理非 accepted 旧 pending 与本地待发内容，完整同步未决期间保留保护态/保护锁，失败/取消/限流可重试且不发成功 Toast；不谎报恢复。
- 拉黑关系长期保留，随账号删除清理；客户端缓存只用于 UI，服务端以 D1 为权威；block/unblock 不向被拉黑方推事件，pending 清理写中性 `undelivered` 回执（自然过期 `expired` 保留）。

**举报入口与数据模型（2026-12-25 举报简化）**

- 仅两处应用内地址级入口：会话标题 `⋯` 菜单 `Report conversation`（CH-08）与消息请求卡片 `Report`（CH-01 普通/过滤态）；设置内 `Report abuse` 邮箱保留。消息长按菜单 CH-05 仅 `Copy`（无 Report、无 Reply），媒体查看器无举报动作。
- 点击预算：会话已打开 3（`⋯` → Report → 分类）/ 从 Chats 4；请求卡已在 Requests 页 2 / 从 Chats 4；`Also block this person` +1 点击（不增加提交步骤）。
- 契约 v15：`ReportSubmitRequest = { peer: string; category: ReportCategory }`，`ReportSubmitResponse = { reportId, receivedAt }` 不变；`category ∈ spam|harassment|csam|other`，四类同等仅记录；旧 `target`/`messageId`/`includePlaintext`/`plaintext`/`envelope`/`sentAt` 等旧键或未知键一律 HTTP 400 `invalid_request`（客户端映射 IPC `INVALID_INPUT`；fail-closed，不做旧客户端兼容）。
- 内核只校验 `peer` 合法与禁自我举报并提交 `{ peer, category }`；不读取本地消息/明文/信封，不做 `INVALID_INPUT` 消息→地址回退；`peer` 非法/空/自举报：内核 `INVALID_INPUT`，服务端 HTTP 400 `invalid_request`。
- 最小记录：`reports(report_id TEXT PRIMARY KEY, category TEXT CHECK IN ('spam','harassment','csam','other'), reporter_hash TEXT NOT NULL, reported_address TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(reported_address, reporter_hash))`；`reporter_hash = HMAC(REPORT_HASH_SECRET, auth.address)`（secret 缺失/非法 fail-closed），不落明文举报人地址。不写 R2、不写 `report_access_log`、不保存消息 ID/明文/证据/状态/处理人/SLA/处置结果。
- 举报限流保持 10 次/分钟、50 次/天（`csam` 仅免日限，不影响处置）。同一举报人对同一地址重复举报 `INSERT OR IGNORE` 去重：不推进计数、不改 `created_at`；响应回传既有 `reportId`，`receivedAt` 为本次 `now`（新建时 `created_at = now`）。
- 四分类（含 `csam`）走同一路径，不再有单独最高优先级队列、证据分支或人工升级分支。
- 不做基于内容的自动扫描或处罚；处置依据仅为地址级举报计数与自动阈值。

**自动处置与清理（无人工审核、无复杂定时器）**

- `address_enforcement(address TEXT PRIMARY KEY, state TEXT CHECK IN ('muted','banned'), muted_until INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, CHECK ((state='muted' AND muted_until IS NOT NULL) OR (state='banned' AND muted_until IS NULL)))`。
- `handleReport` 顺序：校验/限流 → **惰性清零**（若该地址存在 `state='muted' AND muted_until <= now`，先删该地址 `reports` 与 enforcement 行）→ `INSERT OR IGNORE` → 读取计数评估处置：已有 `banned` 不处理；`COUNT(*) ≥ 5` → upsert `banned`（`muted_until=NULL`，不可逆）；`≥ 3` 且当前无 active mute 行 → upsert `muted`（`muted_until = now + 24h`，禁言期内不延长）；计数评估失败仅内部记日志、不回滚举报（计数可由 `reports` 重建，下一条举报自愈）。
- 到期语义：禁言 24h 到期且未达 Y 时，下一次举报写入前先清该地址 `reports` 与 `address_enforcement` 再从 1 重新累计；禁止对已 `banned` 行清零。
- `enforceOutboundPolicy(env, address, now)`（仅 `/v1/messages`，覆盖新消息与首条新会话请求；`/v1/media` 不单独加门禁；登录、收信、资料、拉黑/解除不受限）：无行放行；`banned` 或 `muted && muted_until > now` → 返回与普通限流同形 `rateLimited(1h)`（HTTP 429 `rate_limited`，固定 retryAfter 1h），不区分原因、不暴露剩余时间；`muted && muted_until <= now` → 只读放行（发送路径不写库、不清零）；读取/判定异常 → **fail-closed** 拒绝外发、内部记日志、仍返回通用 429/1h（不返回 5xx、不放行）。
- 单一每日 cron `cleanupReportState(env, now)`（`17 3 * * *`，UTC 03:17；`wrangler.jsonc` production 与 staging triggers 均含；`scheduled` 仅 `event.cron` 匹配时调用）：分批查 `state='muted' AND muted_until <= now` 地址并删其 `reports` 与 enforcement 行（不清 `banned`、不清未达阈值地址的 `reports`）；legacy R2 清理 `MEDIA.list({ prefix: "reports/", limit: 100 })` 分批删除至空；不再写入任何举报 R2 对象；不做 180 天 reports 保留期删除。
- 迁移 `0020_report_rework.sql`：重建最小 `reports`（新表从空开始，**不迁移旧 reports 计数**）；重建 `address_enforcement`，仅保留迁移时 `until > now` 的旧未到期行并统一映射 `state='muted'`、`muted_until = 旧 until`，到期旧行丢弃、不追认永久 ban；`DROP TABLE report_access_log`；旧 R2 `reports/` 由每日 cron 清理。
- 账号删除：保留最小 `reports` 与 `address_enforcement`（防删号绕过处置，无内容字段；muted 到期由 cron 清除，banned 永久），`report_access_log` 已删除（见 2.4.8）。
- 保留：不做 180 天固定清理；未达阈值地址 `reports` 暂不清理；banned 与计数永久保留；隐私政策如实披露（法务发布前确认）。

**对外表现与回执**

- 零新 UI/文案：不新增禁言/封禁页面、弹窗、横幅、toast、倒计时、原因或剩余时间；不预禁 composer/发送按钮/新建会话入口。禁言/封禁外发失败沿用 `chat.sendFailed`、`chat.mediaSendFailed`、`chat.voiceSendFailed`、`newChat.failed` 通用文案；拉黑 `BLOCKED` 专属路径与文案独立不变。
- `POST /v1/report` 返回 `report_id` 与受理时间；客户端展示回执（`report.receiptNote`），不承诺处理结果；`report_status` 不做（I8 已关闭，2026-12-18 用户拍板）；举报邮件不承诺逐条回复。
- 举报页 `Also block this person` 保留；同时拉黑失败仅显示 `report.blockFailedNote`「The report was submitted, but blocking failed. / 举报已提交，但拉黑失败。」（回执页只有 Done，无拉黑重试控件）。

**公开联系方式**

- App 内“设置 → 帮助与举报”展示 Support 邮箱、Abuse 邮箱、支持 URL；商店 listing 填 App Store 支持 URL。
- 具体邮箱与域名待运营配置；上线前必须有响应人，不能是无人值守地址。

**本地内容过滤**

- 消息请求页提供本地关键词/域名过滤：命中后折叠并提示“可能为垃圾或骚扰”，提供隐藏、举报、拉黑；不自动删除、不自动拉黑。
- 过滤表随包内置；更新只作为数据下发，不构成远程可执行代码（红线 1）；过滤功能本身必须在审核版本内可见（红线 2）。
- 不做服务端关键词扫描；已接受会话不自动过滤，避免误伤与隐私争议，用户可手动举报或拉黑（2026-12-07 已确认）。
- 覆盖范围风险：Apple 1.2 可能要求对所有 UGC 入口提供过滤；当前只覆盖消息请求，已接受会话仅举报/拉黑。需法务与审核确认，必要时再评估扩展。

**验收**

- 举报入口可达性（会话菜单 + 请求卡两处；消息菜单仅 Copy）、四分类同等仅记录、`{peer, category}` 形状、旧键 400、禁自我举报、无证据/明文/消息目标/回退、回执展示。
- 自动处置：重复举报不推进；3 人禁言 24h 且禁言期内不延长；禁言期内 5 人永久封禁；到期惰性清零 + 每日 cron；四分类同路径；无 R2/access_log 写入；legacy R2 清理；外发通用 429/1h、muted 到期只读放行、读取失败 fail-closed、仅挡 `/v1/messages`；账号删除保留最小 reports+enforcement。
- 拉黑即时生效、无冷却；拉黑期间双向发送/重试/新建请求返回专属 blocked（被拉黑方可见）；已接受历史保留；解除后立即恢复/可重新请求，完整同步未决保护项可重试且不发成功 Toast。
- 无网络时举报失败要明确提示，不伪装成功；禁言/封禁不暴露原因、不新增 UI/文案、不预禁 composer。

#### 2.5.4 Sybil 与滥用

- 身份本地免费生成；请求限流按发件人全局计数 + IP + 可选设备证明（App Attest / Play Integrity）。
- 平台证明有隐私代价，作为“高风险时启用”的增强，不作为首期硬门槛。
- 目录查询、登录挑战、媒体上传分别限流；监控 429 与异常注册。

#### 2.5.5 举报数据模型与自动处置实现（2026-12-25 简化；不做人工审核）

- **表结构**：`reports(report_id TEXT PRIMARY KEY, category TEXT CHECK IN ('spam','harassment','csam','other'), reporter_hash TEXT NOT NULL, reported_address TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(reported_address, reporter_hash))`；`address_enforcement(address TEXT PRIMARY KEY, state TEXT CHECK IN ('muted','banned'), muted_until INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, CHECK ((state='muted' AND muted_until IS NOT NULL) OR (state='banned' AND muted_until IS NULL)))`。不做人工审核队列、处理人/SLA、证据访问审计或申诉后台；原 `report_access_log`、R2 证据与 180 天清理取消。
- **写入与计数**：`handleReport` 校验 `{peer, category}`（旧键/非法/自举报 400 `invalid_request` → IPC `INVALID_INPUT`）→ 举报限流（10/min、50/day；`csam` 仅免日限）→ 惰性清零该地址过期 muted（删其 reports+enforcement）→ `INSERT OR IGNORE` 去重（`changes=0` 返回既有 reportId、不推进计数/不改 created_at）→ 评估处置：已有 banned 跳过；计数 ≥5 → banned 永久；≥3 且无 active mute → muted now+24h（不延长）；阈值评估失败仅记日志、不回滚举报（计数可由 reports 重建，下一条自愈）。
- **幂等与到期**：同一举报人重复举报不推进；禁言到期且未达 5 时，下一次举报先惰性清零再从 1 累计；banned 永不清零；四分类同路径。
- **每日 cron**：单一 `cleanupReportState(env, now)`，调度 `17 3 * * *`（UTC 03:17；production/staging `wrangler.jsonc` triggers 均含；`scheduled` 仅 `event.cron` 匹配时调用，5 分钟任务不跑），清 `state='muted' AND muted_until <= now` 地址的 reports+enforcement（分批），并清空 legacy R2 `reports/`（`MEDIA.list({prefix:"reports/",limit:100})` 循环删至空）；不清 banned、不清未达阈值 reports、不做 180 天清理。
- **迁移 `0020_report_rework.sql`**：重建最小 `reports`（空表，不迁旧计数）；重建 `address_enforcement`（仅旧 `until > now` 映射 `muted` 沿用旧 until；到期丢弃；不追认 banned）；`DROP TABLE report_access_log`；旧 R2 交给 cron。
- **外发门禁**：`enforceOutboundPolicy(env, address, now)` 只在 `/v1/messages` 调用；无行/`muted` 到期只读放行；`banned`/未到期 `muted` 返回通用 429 `rate_limited`（固定 retryAfter 1h）；读取/判定异常 fail-closed 同样拒绝外发并记日志；不挡 `/v1/media`、登录、收信、资料、拉黑/解除。
- **账号删除**：worker 保留最小 `reports` 与 `address_enforcement`，不再处理 `report_access_log`；privacy 文案披露保留策略（未达阈值不按固定期限清理、banned 长期保留、不随账号删除）。
- **状态**：阶段 2 服务端已落盘（2026-12-25）。验证：`npx vitest run test/enforcement.test.ts test/reports.test.ts test/report-rework-migration.test.ts test/account-delete.test.ts test/account-delete-stage1.test.ts test/account-delete-inflight-writes.test.ts test/ws-receipts.test.ts test/messages.test.ts test/rate-cleanup.test.ts` （在 `server` 目录执行）→ 9 files / 199 tests passed；`npm run typecheck` 通过。Cloudflare PM 复审 PASS + david 评审 PASS with notes（N1/N2/N3 已闭合；非阻塞 notes 不阻断；david 报告 sha256 `5935a5a5…`）。新增用例：N1 banned 防降级守卫/并发回归（upsert 带 `WHERE state <> 'banned'`）、N2 cron 隔离、N3 cron 负向/分页。每日 cron `17 3 * * *`（UTC 03:17；production 与 staging triggers 均含），`scheduled` 仅在 `event.cron` 匹配时调用 `cleanupReportState`。

#### 2.5.6 CSAM 与执法请求（待法务复核）

- 零容忍 CSAM；`csam` 与 `spam`/`harassment`/`other` 四类同等走地址级自动阈值处置（3 人禁言 24h、禁言期内 5 人永久封禁），不单列最高优先级队列、不保留证据副本、不设人工证据分支。
- 按美国法律评估向 NCMEC 报告的义务、时限与格式；具体法定报告/保留义务需律师确认，不阻断本批实现/评审。
- 执法请求：只接受书面、可核验的请求，走法务审查；能披露的范围限于服务端实际持有的元数据与最小举报记录（被举报地址、分类、时间、举报人哈希），E2E 消息内容与证据不可读/未收集。
- 不做服务端主动扫描或客户端上传内容哈希；依赖地址级举报、拉黑与公开渠道。
- 透明度披露（请求数量/满足数量）待法务确认是否以及如何发布。

#### 2.5.7 首启条款接受（版本与升级）

- 创建身份前展示 Terms of Service、Privacy Policy、Community Guidelines；用户主动勾选后才能继续，不使用默认勾选或“继续即同意”。
- 本地记录条款版本、接受时间与摘要哈希；服务端可记录地址与版本（用于重大变更后的重新接受），不记录条款全文阅读行为。
- 条款重大变更（数据用途、举报流程、账号删除、付费规则）必须提升版本并要求重新接受；拒绝接受的用户只能导出/删除身份，不能继续使用。
- 条款文本随包内置，不依赖远程加载；更新作为新版本发布（红线 1、2）。
- **`TERMS_VERSION` 开发阶段暂维持 1（2026-12-26 回退；原 2026-12-25 举报简化曾升 2）**：TS/Rust 两侧常量均为 1，`contract_dump` 输出 `termsVersion: 1`；举报简化条款/隐私/社区准则文案与应用内 `terms.meta`/`privacy.meta` 生效日期 2026-12-25 已更新（完整文案见 [举报简化文案表](../design/report-simplification-copy-20261225.md)）；开发阶段无真实用户，维持 1 避免 0.3.68 测试设备被既有条款门禁拦截；发布前再统一升版到 2 并要求重新接受，届时沿用既有 `termsGateVisible`/`TermsGate` 逻辑（`acceptedVersion=1 < currentVersion=2` 时解锁后拦截并只提供接受或导出/删除，接受后写 `acceptedVersion=2`；缺失接受记录的 grandfather 路径不变；不新增 UI 结构）。
- 状态：条款接受门禁与页面已实现（阶段 3 提交）；2026-12-25 举报简化批更新条款/隐私/社区准则文案与生效日期 2026-12-25，2026-12-26 起 `TERMS_VERSION` 开发阶段暂维持 1（发布前统一升 2 并要求重新接受）；条款文本需法务复核。

#### 2.5.8 应用内订阅客户端要求（StoreKit / Play Billing，待实现）

- 商品：自动续订订阅两档——季度 90 天 $105.99、年度 365 天 $359.99（2026-12-31 用户确认年度价统一为 $359.99，旧稿 $352.99 作废；iOS 两个订阅商品同订阅组；Play 同一订阅两个基础方案）；产品 ID、订阅组、沙盒账号待配置。
- 付费墙展示：两档价格与周期、权益、**自动续订说明**（到期自动续订并按正常价格扣款，可随时在商店订阅管理中取消）、Terms 与 Privacy 链接；价格从商店商品信息读取，不写死。
- 提供“恢复购买”和“管理订阅”：管理订阅打开系统订阅管理页（iOS `AppStore.showManageSubscriptions` / 系统订阅页；Android Play 订阅中心），并明示商店侧取消路径——iOS：App Store / 系统“设置 → Apple ID → 订阅”；Android：Google Play“付款和订阅 → 订阅”。取消后当前周期内权益保留至到期，下一周期不再扣款；不提供应用内自助退款。
- 购买成功后以服务端 entitlement 为准，客户端不自行解锁；服务端按 ASSN V2 / RTDN 事件更新 `until`，客户端在解锁、回前台与会员页刷新时重读。
- 收据校验走 App Store Server API / Server Notifications 与 Google Play Developer API + RTDN，客户端只上传交易标识；不在客户端做信任判断。
- 退款/拒付由服务端通知处理，`until` 置为过去；客户端下次刷新 entitlement 时降级，不回收已发送内容。
- 不在任何平台引导用户到 App 外购买数字内容；会员只在 App Store 与 Google Play 购买，entitlement 与购买渠道无关（2026-12-16 收窄：网页购买不做）。
- 状态：未开始；商品 ID、订阅组、沙盒账号待配置。

### 2.6 本地存储与安全

#### 2.6.1 存储模型

- **收到的消息**：原样存 E2E 信封密文（`envelope BLOB`），需要时用通信私钥解密到内存。
- **自己发出的消息**：用 **LSK** 加密后存储（`local_blob`）；LSK 随 MWK 被密码/生物识别包裹，只在本机。
- **草稿、缩略图、附件密钥缓存**：同样用 LSK 加密后存储。
- **明文**：只存在于 Rust 内存（`Zeroizing`）与 WebView 渲染所需的短暂 JS 字符串；锁屏/过期即清除。
- **元数据**：地址、时间戳、关系状态、未读数为明文，由 OS 全盘加密与应用沙箱保护；产品文案写“消息内容不落盘明文”，不写“所有数据不落盘明文”。
- SQLite：`journal_mode=WAL`、`secure_delete=ON`；不启用 SQLCipher（首期）；数据库、媒体缓存、keystore 排除系统云备份（iOS `isExcludedFromBackup`，Android `allowBackup=false` 或备份规则）。
- 临时解密文件只允许用于系统播放器/图片解码，放应用沙箱临时目录，使用最强文件保护，锁屏/退出立即删除，不备份。

#### 2.6.2 自动解密消息与延迟解密信封（v16，2026-12-26 定稿）

- **设置字段与默认值**：`Settings` / `SettingsPatch` 使用布尔字段 `autoDecryptMessages`（`DEFAULT_AUTO_DECRYPT_MESSAGES = true`），取代旧字段 `autoDecrypt`；旧 JSON 键直接忽略、不做迁移。持久化文件缺少 `autoDecryptMessages` 时按缺省默认 `true` 加载；`SettingsPatch.autoDecryptMessages` 仅接受布尔值，显式 `null` 或非布尔类型在反序列化阶段拒绝并返回 `INVALID_INPUT`。默认开启，设置的界面位置与交互见设计文档与 UI 规范。
- **开启时**：内核按原链路解密并返回明文（`message_list` / 实时事件等既有行为不变）；媒体下载后按既有流程解密，磁盘仍只落密文，不产生消息明文持久化。
- **关闭或设置读取失败时**：内核 `message_list` 对非占位行只返回 `sealed: true`、省略 `text`/`attachments`/caption 与内层元数据，并保留粗粒度 `kind`（不泄漏正文、附件、媒体元数据或可测量的内容线索）；占位行与 `undecodable` 行不加 `sealed`。`conversation_summary` / `conversation_list` 省略 `lastPreview`；`request_list` 由内核基于 `latest_inbound_preview` 在内存计算 `filtered`（与用户本地过滤共用单源），并回报 `previewMessageId`（最新入站文本预览行 id）：开启时照常返回 `preview`，关闭/读取失败时不返回 `preview`，`filtered`/`previewMessageId` 在两种状态下都填写（不新增服务端线上字段）。
- **逐条揭示 `message_reveal`（v16 新增命令，替代已撤回的 `message_decrypt`）**：请求 `{ address, messageId }`，响应 `{ id, kind, text?, attachments? }`。要求已解锁（否则 `VAULT_LOCKED`）；校验地址与消息 id（否则 `INVALID_INPUT`）；先做关系校验再查行：`accepted` 关系下入站/出站的文本与媒体已存行可揭示；`requested` 关系下仅当目标为当前最新入站**文本**预览行且 id 等于 `previewMessageId` 时返回（该关系下媒体、更早行、出站、非预览行均 `NOT_FOUND`）；拉黑/拒绝/其他关系、已删除、已过期、占位、未知 id、对方不匹配一律 `NOT_FOUND`（不区分原因、不创建新状态）。命令只读：不写 DB、不改已读/状态/时间戳、不触发网络或媒体下载、不写日志。`MessageRevealResponse` 实现 `ZeroizeOnDrop` 且 Debug 脱敏；`kind` 保留未知内层类型为 `Unknown { innerKind }`，由 UI 揭示后渲染系统提示而非尝试解析内容。
- **明文内存缓存（JS 进程会话内）**：逐条揭示的明文只保存在共享 UI 的进程内存缓存（按 peer 分组、`clientId` 别名、generation epoch 防串写、LRU 上限 1,000 条），不落盘、不写日志、不进入缓存统计/清理；媒体字节不缓存。`MessageBodyGate` 为唯一显示决策点，优先级：系统行/`undecodable` > 开关开启明文 > 内存缓存明文 > 信封；开关未加载按关闭处理。清除时机见 2.6.8 与 `docs/tech/cache-cleanup-design.md`：锁定（硬锁/软锁）、登出、删号/清空、消息过期/`messages-expired`、本地删除、拉黑、开关切换成功、自毁擦除时清空对应范围或全部；离开会话、切换标签页、短暂后台保留。关系/请求更新触发对账器，行校验失败时失败关闭（不清缓存）；出站乐观气泡不走信封，持久化回执按 `clientId` 注入缓存。
- **设置文件失败关闭（v16 语义，取代旧“损坏按默认值重写”）**：设置文件为扁平 camelCase JSON；解码使用 presence-aware `Option<Option<T>>` 区分“缺省”与“显式 null”。字段缺省取默认值（`autoDecryptMessages=true`、`autoLockMinutes` 取平台默认、`messageExpirySecs=null`、`cacheCleanupInterval=daily`）；合法 `null` 仅限 `messageExpirySecs`（关闭）及清理账目字段 `cacheCleanupLastRunAt` / `cacheCleanupLastResult`。任一字段显式 `null`（不允许 null 的字段）、类型错误或非法值（如非法 `autoLockMinutes`、非白名单 `messageExpirySecs`、未知清理周期/结果串）都会使**整个文件**进入失败状态：`read_failed = true`、生效 `autoDecryptMessages = false`、清理账目清空，**不重写文件**；重启后仍失败关闭，直到用户显式保存 `autoDecryptMessages` 恢复。失败状态下：IPC `settings_get` 返回 `INTERNAL`（内核内部 `settings_get()` 返回生效设置，其中 `autoDecryptMessages=false`，不阻塞登录/会话/消息读取）；`message_list` / `request_list` 直接按关闭运行而不报错；`settings_update` 补丁不含 `autoDecryptMessages` 时返回 `INTERNAL`，含该字段时先校验全部字段（同批非法兄弟字段返回 `INVALID_INPUT`），成功后写入并清除 `read_failed`；`record_cleanup_run` 返回 `INTERNAL`（不得借清理改写损坏文件）。写入失败时内存状态保持不变（保留原设置或失败状态），不假装成功。
- **本地内容过滤单源**：关键词与域名表由契约层 `keel-contracts` 单一维护（关键词 `gift card`、`casino`、`crypto giveaway`、`礼品卡`、`刷单`、`博彩`；域名 `bit.ly`；关键词大小写不敏感子串匹配，URL 主机名精确或子域匹配，空/空白不匹配），共享 UI `spamFilter.ts` 提供同表匹配器供开发工具/演示，内核计算 `filtered` 为生产来源，UI 直接使用 `request.filtered`。TS 与 Rust 共用 25 条固定向量，由 `check-contracts.mjs` 与 Rust 测试双重校验一致。
- 锁屏通知一律通用“新消息”；解锁后可按设置显示发件人/摘要，摘要不落盘。

#### 2.6.3 锁定与内存清理

- 本地“登录过期”按应用锁实现；档位 15 分钟 / 1 小时 / 4 小时（`autoLockMinutes`），不可关闭；默认 1 小时，用户可改。（2026-12-07 已确认；2026-12-16 调整档位）
- **软锁（移动端生物识别，首期固定 2 分钟、不提供用户修改）**：应用进入后台满 2 分钟后，返回时若已启用生物识别则要求生物识别；未启用或设备不支持时直接进入。进程仍存活、密钥仍在内存，只清 UI 明文、显示遮罩，不 zeroize 密钥、不重载 Rust 状态；WebView 重载可选。设计为：核心在 `Foregrounded` 时按 `monotonic_ms` 差值判定，unlocked 且后台 ≥ 120000ms 时发出空 payload 的 `soft-locked` 事件（已实现）。（2026-12-07 已确认）
- **硬锁（密码/生物识别）**：到达登录过期档位、设备锁屏、桌面会话锁定、手动锁定、进程死亡或重启；执行下面的完整清理。
- 硬锁动作（Rust）：`zeroize` 通信私钥、MWK、LSK、KEK、明文缓冲；关闭 SQLite；删除临时解密文件与缩略图；前端切锁屏；**重载 WebView** 丢弃 JS 堆明文；清空应用自己写入的剪贴板（尽力）。
- 计时口径：软/硬锁判定以单调时钟差值（Android `elapsedRealtime`、iOS 等价 API）为准；后台定时器可能被 Doze/系统策略延迟，后台计时只作尽力提前触发，最迟在下次前台、锁屏或冷启动时判定并执行硬锁。
- WebView 残余：JS 字符串无法可靠清零；缓解是锁定重载 + 不长期持有明文 + release 关闭 devtools + 不写日志；文档不要承诺“内存绝对无残留”。
- 桌面可对密钥 `mlock`/`VirtualLock` 尽力避免换页；崩溃转储/交换分区是残余风险，写进威胁模型。

#### 2.6.4 自毁口令的擦除流程

**开启：**

1. 验证正常密码。
2. 设置自毁密码（必须与正常密码不同，长度策略同正常密码）。
3. 写入 `duress` 包裹（随机哨兵）。
4. 删除生物识别包裹、禁用生物识别入口；之后只能输入密码。

**解锁：**

1. Argon2id 只跑一次；先试 `password` 包裹，失败再试 `duress` 包裹。
2. 两个包裹结构相同、AEAD 尝试代价相同；界面显示同样的“正在解锁…”固定时长，不透露路径。
3. `duress` 包裹打开成功 → 立即擦除，不弹确认、不提示“已销毁”；内核关闭网络门、销毁内存密钥与 vault、清 push/预览后按共享凭证擦除协议擦除凭证，壳执行共享全量本地擦除，结束后回到创建/导入界面（unlock 返回 `AUTH_FAILED`）。

**duress 与账号删除共用凭证擦除与失败关闭协议：**

1. 内核先写 `.wipe-pending` 持久化 marker（失败重试一次）。marker 持久化后执行 `wipe`：先 truncate+fsync 再 unlink，任一步成功即视为 keystore 已毁（`Removed`/`Truncated`）；无法持久化 marker 时改用 `wipe_keeping_placeholder`：优先 truncate+fsync 保留零长度 placeholder，否则删除后重建零长度 placeholder；目标是不留下可加载的非空 keystore（极端存储失败见第 4 条残余风险）。
2. 生物识别包裹仅在 keystore 已毁或 wipe marker 已持久化后删除；keystore 仍可加载或生物识别删除失败时置 `wipe_failed` 失败关闭并返回 `INTERNAL`（当次进程内 unlock/unlock_for_delete/verify_delete_password/启用与解锁生物识别等操作继续失败关闭；仅内核 create/import 建立新 vault 成功时清除 `wipe_failed`，壳侧 commit/import 仍先受 `erase_failed` latch 约束，需完整擦除解除 latch 后才允许建库），全部凭证销毁后才清除 wipe marker；成功时 duress 解锁路径仍返回 `AUTH_FAILED`，账号删除的凭证擦除成功返回 `Ok(())`。
3. 双壳密码 `unlock` 路径以「keystore 原有且（`vault_wiped` 或 `wipe_failed`）」为门槛：收到 duress 成功或 `wipe_failed` 时走共享全量本地擦除，iOS 以 `"duress-erase"`、Android 以 `EraseReason::Duress` 调用与账号删除同一擦除实现（Android `unlock_biometric` 同口径；iOS `unlock_biometric` Err 分支暂仍仅以 `had_vault && vault_wiped()` 触发既有 duress 清理，尚未纳入 `wipe_failed` 门槛与共享全量擦除，记技术债、后续阶段 2 统一），覆盖锁 vault、清 preview/token、断网停 WS/关库、清 messaging 与凭证、清 refresh token store、清 SQLite（含 `-wal`/`-shm`/`-journal`）、媒体密文与媒体缓存/临时目录、草稿与 pending membership、push 状态（intent 回落 Unset、不发起注册/注销请求）、设置、WebView 浏览数据与已送达通知状态等。擦除一开始即置 shell 进程内 `erase_failed` latch；任一步失败保留 latch（fail-closed，不接受新 service/写/建库），日志记录但不覆盖原 unlock 返回码；完整成功才解除 latch 并清理失效 marker。Android 壳在销毁 keystore / 消费 `.wipe-pending` 之前落盘 `webview-clear-pending.v1` 持久待清标记（duress、本地账号删除、server-confirmed 三条路径共用）；WebView 清除（browsing data + localStorage/sessionStorage/IndexedDB/CacheStorage 并复查）纳入完成判定，失败时保留 `erase_failed`、待清标记与 4409 marker 并失败关闭；非 Confirmed 同进程保留 storage gate latch，Confirmed 允许 `account_delete_status` 进程内重试。唯一例外：当 `webview-clear-pending.v1` 待清标记与已毁 keystore 并存时，`Intent`/`Accepted`/`LegacyIntent`/`LegacyAccepted` 续擦在 WebView 清除验证成功后删除 account marker（keystore 已毁无法验密，保留会永久阻塞建库，与 suspicious+missing keystore 同类收口）；正常 duress 擦除保留既有 account marker；local-only 成功路径维持既有逻辑在完整擦除成功后删除 marker；本例外仅指残留续擦分支在 WebView 清除验证成功后删除 marker。
4. 若中途崩溃/重启：启动残留清理识别到 `.wipe-pending` 时重试内核凭证擦除并续擦账号数据；零长度 placeholder 视为已毁并清除残留本地数据；keystore 缺失按 onboarding/首启分支处理（4409 gate 活跃且无其他续擦证据时守卫跳过并保留 onboarding 数据）；非零损坏 keystore、symlink、目录或无法检查时拒绝清理（不静默删除，仍提示“本地密钥损坏，可用助记词恢复”）。续擦证据为进程内 `erase_failed` latch、`.wipe-pending`、Confirmed 删除 marker，以及 `webview-clear-pending.v1` 待清标记（含待清标记+keystore 已毁作为不可逆续擦证据）；存在时即使 4409 gate 活跃也允许执行残留清理。`erase_failed` 仅是进程内 latch（重启即失），只有完整成功才解除它并清理失效 marker；重启后的落盘续擦证据为 `.wipe-pending`、Confirmed 删除 marker 与 `webview-clear-pending.v1` 待清标记，存在则续擦并保持失败关闭；keystore 缺失或为零长度不属于 4409 gate 续擦证据（缺失按 onboarding/首启处理，零长度按已毁清残留）；无 `.wipe-pending`/Confirmed/待清标记证据且 keystore 非空时按普通 keystore 加载/损坏校验处理（残余风险：极端存储失败使 wipe marker 重试与 truncate/删除/重建都失败时，仅当次进程失败关闭，重启后该证据丢失）。
   - 启动残留清理仅在确认未完成擦除证据（`.wipe-pending`、keystore 缺失/零长度、Confirmed、suspicious 无 keystore、待清标记+keystore 已毁）后才写 `webview-clear-pending.v1`；正常已初始化 live vault 不写标记、不置 `erase_failed`，若发现陈旧待清标记则安全删除且不阻断正常业务（删除失败才失败关闭）。
   - 残留清理同样执行 WebView 清除与复查；WebView 未就绪/清除失败时保留 shell `erase_failed` latch、待清标记与 4409 marker，置 WebView-only hold，仅在其余清理完成时释放 kernel storage gate latch 以便后续续清（shell latch 仍阻断业务）。
   - WebView-ready 入口（页面加载完成 replay 与首启 `init`）执行续清：清除并复查 WebView 存储后，删除 4409/account marker（Confirmed/Suspicious/Intent/Accepted/LegacyIntent/LegacyAccepted；suspicious 仍保留 4409 不动）与待清标记，最后才解除 `erase_failed`/hold 并推进 generation；任一步失败继续失败关闭。Intent/Accepted/LegacyIntent/LegacyAccepted 在 keystore 完整时仍不触发擦除；若待清标记+keystore 已毁则作为续擦证据放行清理，account marker 保留到 WebView 清除成功后才删除，避免永久死锁。

**安全边界：**

- 闪存磨损均衡，覆盖写不保证物理擦除；真正的保证是密钥销毁（crypto-erasure）。
- 自毁时网络已断，不发起服务端注销/注册请求；本地 refresh token 已清除、push intent 回落 Unset；服务端 push 行只能等过期/同地址重新登录/删号或服务商失效清理；建议 access token 短期化。
- 服务器上的公钥目录、会员记录、7 天内未过期密文不会被本地删除；未过期密文因密钥销毁不可解。立即删除服务端副本走账号删除流程。

#### 2.6.5 阅后即焚 / 定时清理

- **设置与校验（D1，v9 扩档）**：`Settings.messageExpirySecs` 严格白名单 `null`（关闭，不清理）/ `0`（下次登录，仅本机 sentinel）/ `86400`（1 天）/ `259200`（3 天）/ `604800`（7 天）；`settings_update` 非法值返回 `INVALID_INPUT` 且不改文件/内存；v16 起持久化文件中的非法旧值（含非法 `messageExpirySecs`）按 2.6.2 失败关闭：不归一、不重写，整文件进入 `read_failed`（生效自动解密关闭），合法 `null` 保持 `null`；`is_valid_message_expiry_secs` 由 `keel-contracts` Rust/TS 共用。出站内层 `exp` 另用 `is_transmissible_message_expiry_secs`（仅 `86400|259200|604800`，`0` 永不写内层也不进行 `exp_secs`/`expire_at`）。UI 5 项顺序：关闭（不清理）/ 下次登录 / 1 天 / 3 天 / 7 天。
- **「下次登录」（0，v9 冻结）**：纯本机全局策略，不写内层 `exp`、不向对方传策略（发送时按 `is_transmissible_*` 过滤为无 `exp`）。触发点为每次 App 冷启动（及退出登录/会话失效后重新登录成功解锁）的首次解锁，在开放聊天/同步命令前清空本机**所有会话**的全部存活消息（文本/媒体/占位/发送中/失败/任意方向）及关联媒体；保留**会话列表**与联系人/昵称/备注/关系/拉黑/设置/请求关系等元数据；只清本机本地数据，不删服务端、不影响对方设备；冷启动解锁后本次登录期间新收/新发消息不在本次清理范围，留到下一次冷启动清理。同进程硬锁/软锁解锁、前后台切换不算登录边界。1 天（86400）/3 天（259200）/7 天（604800）沿用 B1 语义与出站/入站规则（入站范围仍 `1..=604800`，旧 v8 端收到 `exp=259200` 按 3 天处理）。
  - **触发实现口径（2026-12-26 修复）**：冷启动首次解锁由内核 `open_ready(LoginBoundary::NewLogin)` 在返回 service 前完成判定与清理，不依赖 `session_login`。在组装并复验 vault 后、B1 墙钟启动清理前读取一次快照：仅当 `settings_get_result()` 成功且 `messageExpirySecs == Some(0)` 且本地 `session_status()` 报告 `logged_in=true`（refresh credential 解码为当前版本、绑定地址与 vault 一致且 `refreshExpiresAt > now`；只看本地存储，不联网、不刷新 access token）时，释放外层存储写租约并完成 B1 批后，在返回 service 前执行既有 fail-closed NextLogin 全量清理（每批自取维护租约、提交后发既有 `messages-expired` 事件；B1 批事件先于 NextLogin 批）。`Resume`（同进程硬锁/软锁解锁、前后台切换）永不清理。
  - **设置读失败（`read_failed`）**：本次 `Skip`——不提前执行 NextLogin 全量清理（B1 墙钟到期清理照常）、不重写设置文件、不阻断解锁/聊天壳（有效过期策略按默认关闭处理）；仅瞬态读失败恢复为 `0` 时该次边界已被消费，最迟下一次冷启动边界清理。
  - **token store 读取失败**：`FailClosed`——关闭 DB、释放租约、记录专用清理失败日志 `startup_session_probe_failed`，`open_ready` 返回 `INTERNAL`；不清理任何行、不返回 Ok 消费登录边界，壳保留边界并在下次解锁/访问重试；不误报 `startup_a_failed`。
  - **无有效本地凭证**（无 token / Legacy / Unsupported / 地址不匹配 / 已过期）：`Skip` + 返回 Ok，不提前清理；`session_login` 成功后的 deferred 清理保留作为兜底。设置 `0` 快照本次生效，清理过程中并发改设置不影响本次，下一次边界使用新值。清理过程中 epoch/取消/session-epoch 变化在下一批边界 abort：fail-closed 形式关闭 DB 并返回错误、保留边界重试，已提交批次各行只发一次事件，未提交行保留到重试。
  - **4409/4401/4403 恢复登录先清旧 token**：门禁 active 时 `unlock`/`session_status` 不构建 service；恢复登录 `session_login` 在构建 service 前对旧 refresh token 做失败关闭的显式清除——清除失败则保留 marker/gate、重锁并返回 `INTERNAL`，不构建 service、不清理消息、不发起验证；清除成功后才构建 service（此时无有效凭证 → `Skip`），离线/验证失败保留消息，服务端验证成功后再由 deferred 清理。`session_login` 成功后 deferred 清理保留；本次登录新消息留到下一次登录边界，显式 `session_login` 成功时按既有 deferred 语义处理（不承诺“绝不删本次新消息”，如清理后经直接 API 新到的消息在下次显式登录成功时会被 deferred 一并清理）。
  - **WebView 范围**：WebView browsing data（localStorage/sessionStorage/IndexedDB/CacheStorage 等）不纳入本次内核消息清理；按 2026-12-21 WebView 清除设计（D39），仍仅在后续显式 `session_login` 成功后清。
- **v9 兼容矩阵**：新 v9 设置 `0`/`259200` 在本机生效；旧 v8 端加载 `0`/`259200` 归一 `null`（关闭）并 rewrite，`settings_update(0)` 旧端回 `INVALID_INPUT`；降级只会关闭清理、不会误清，丢设置需重设；旧 v8 客户端不能打开 v9 DB（B1 既有约束）。
- **发送快照（D3）**：`message_send` 在 `(peer, clientId)` 幂等去重后、组装内层前读取当时设置作为快照，经 `is_transmissible_message_expiry_secs` 过滤后写入内层 `exp` 与消息行 `exp_secs`/`expire_at`（设置 `0` 或 `null` 时二者为 NULL）；`message_retry` 沿用首次 `exp` 与 `sent_at` 不重读设置，设置 `0` 下 retry 保持无 `exp`；之后修改设置不影响已存在消息。发送方本地从 `sent_at` 起算；接收方仅按消息内 `exp` 计时且未读不计时。
- **锚点与数据**：schema v9 为 `messages` 增加 `exp_secs/read_at/expire_at/deleted_at/exp_checked INTEGER NOT NULL DEFAULT 0` 与 `expire_at` 索引。入站消息 `exp_checked=1`（无 `exp` 也置 1）、`read_at/expire_at=NULL`；发送方 `expire_at = sent_at + exp*1000`、`read_at=NULL`、`exp_checked=1`。接收方首次 `conversation_mark_read` 时锚定 `read_at=now`、`expire_at=now+exp_secs*1000`，重复 mark_read 不重锚。
- **惰性补解析**：升级前旧行 `exp_checked=0`，仅允许 `conversation_mark_read` 或启动 worker 显式补解析批处理；`message_list` 绝不写库/不补解析。每次尝试后一律置 `exp_checked=1`（无 `exp`/解密失败/解析失败同样置 1，不再重试；事务失败整体回滚保留 0）；升级前已读行升级后首次 mark_read 按现在锚定。
- **时钟规则（D9）**：统一注入 `Clock::now_ms()` 墙钟与饱和算术；不做回拨校正。钟面向前跳使 `now >= expire_at` 时读取过滤立即隐藏、下一次清理扫描立即墓碑删除；回拨则延后到钟面重新到达 `expire_at`；服务端 7 天 TTL 独立兜底。
- **墓碑与清理**：到期清理采用软删除墓碑——保留行以保住 `id`/`local_seq`/`server_seq`，清空 `envelope/local_blob/nonce`，删除关联 `media_objects`、密文文件、kernel temp/media_handles 与壳侧 received 文件；列表/摘要/同步/成员资格按“仅存活行影响摘要、历史成员资格不被删除改变”处理。重放、重复 `clientId`、回执/mark_*/关系操作命中墓碑或已到期未清理行幂等 no-op/`NOT_FOUND`，不复活、不重新显示；`message_retry` 对墓碑行返回 `NOT_FOUND`。
- **触发与并发**：启动/解锁（`open_ready` 获取写租约后阶段 A 墓碑、释放租约后阶段 B guarded 文件清理）、首次 mark_read 锚点、周期 worker（30 秒 tick，有界批次）与锁屏/登出/擦除清理；统一锁序 **StorageGate（外层 `gate.read()` 或写租约）→ `media_ops` → DB 连接互斥**，释放顺序先 `media_ops` 后外层 read guard；锁钩子 `media_ops.try_lock()` 意外争用 fail-closed 且不阻塞锁屏，仍需完成取消/epoch、关库与 best-effort 清理。事务失败/关闭/epoch 变化/取消不发事件、不删新代际文件。
- **清理事件（D5 方案 A，冻结）**：新增 IPC 事件 `messages-expired`，payload 仅 `{ messageIds: string[], mediaIds: string[] }`（camelCase；`messageIds` 去重、非空、不截断；`mediaIds` 去重、可为空；禁止地址/peer、服务端序号、明文、密钥、nonce、路径或时间戳）。仅清理批次事务提交成功且实际墓碑 ≥1 行后发；每个已提交批按其 tombstone 逻辑生成 1 个事件，若该批 `mediaIds` 超 600 上限则按 600 拆为多条事件（每条 payload 仍仅 `messageIds`/`mediaIds`，单条事件内 `messageIds` 不重复；无墓碑/未提交批不发）；发射在提交后、事务外且不持锁，通道不可用则丢弃不阻塞；启动同步批事件早于订阅时由启动刷新/壳启动全清兜底。UI 按 `messageIds` 移除气泡并按本地映射重拉列表、按 `mediaIds` 停播/关 viewer；不得当作新消息信号。
- **首读锁态门控**：内核无软锁概念，`conversation_mark_read` 仅校验 vault 已解锁（`chat_address()?` 锁定返回 `VaultLocked`）与存储栅栏；共享 UI 以 `vaultUi` 权威状态 + App active + 页面可见门控，`refreshMessages` await 前后各复查一次，锁态变化即丢弃在途 mark_read；iOS/Android 壳提供真实前台/inactive 信号。
- **首期范围**：双方不服务端同步删除；UI 只写“本机将在 X 后删除”，不承诺对方已销毁；服务端仍按 7 天 TTL 清理、不读取 `exp`，客户端 `exp` 只影响本地。

#### 2.6.6 备份、截图、日志、剪贴板

- **备份**：数据库/缓存/keystore 排除云备份；助记词是唯一恢复手段；换机导入助记词，历史消息不随备份迁移。
- **截图/多任务快照**：进入后台显示模糊遮罩；Android 在引导页（含导入输入页明文）、助记词预览期与锁定态启用 `FLAG_SECURE`（2026-12-08 决定：保留，不额外新增截图限制；2026-12-09 决定：覆盖未初始化引导页）；iOS 无法拦截硬件截屏，预览期检测到录屏时阻断助记词显示，并对后台/切换器快照遮罩（2026-12-08 决定）；两端均不做截图事后提示；桌面无法可靠阻止。预览位（助记词与导出）只由显式结束、锁库或删除账号擦除清除，不做计时自动撤销。
- **日志**：生产日志不记录消息内容、密钥、令牌、完整地址、媒体对象 key；崩溃报告开启 scrub；Rust panic 信息不得带用户数据。
- **剪贴板**：复制地址可以；复制消息文本会在系统剪贴板留下明文，应用可 60 秒后尝试清除，但无法保证其他应用未读取。

#### 2.6.7 威胁模型（摘要）

| 威胁 | 缓解 | 残余 |
|---|---|---|
| 设备丢失且锁屏 | OS 全盘加密 + 应用锁 + keystore | 设备已解锁/被胁迫 |
| 被胁迫解锁 | 自毁密码；生物识别禁用 | 用户忘记自毁密码 |
| 恶意服务器 | E2E；地址即公钥；服务端只见元数据 | 流量分析、删除/拒绝服务、伪造送达回执 |
| 网络中间人 | TLS + E2E；地址即公钥 | 无 |
| 恶意陌生人 | 请求限制、拉黑、限流 | 多身份 Sybil |
| 取证/备份残留 | 不落明文；排除备份；密钥销毁 | OS 级快照、交换分区、WebView 堆 |
| 后台计时被系统延迟 | 单调时钟差值判定；前台/锁屏/冷启动兜底 | Doze/ROM 延迟，最迟下次前台硬锁 |
| 恶意接收方 | 无法阻止对方截图/复制 | 产品层面无解 |
| 服务端令牌/refresh token 被盗 | access 10–15 分钟；refresh 256 位、服务端只存 hash、原子轮换；复用即吊销 family；登出/改密/自毁/删除/新设备登录均吊销 | 攻击者会话可持续到检测、吊销或用户重新登录 |
| 离线密文超过 7 天不可恢复 | 明确 7 天保留期；不提供服务端密文备份/恢复；客户端在重装、换机、重新导入助记词时提示历史消息风险 | 用户未及时上线导致消息丢失 |
| APNs 直接方案已验证 / 端到端未验证 | POC：生产 Worker `fetch()` 直连 APNs 可行（h2；假 JWT 返回 403 `InvalidProviderToken`，APNs 正常接收并解析 HTTP/2 请求）；本地 `wrangler dev` 出站为 HTTP/1.1，不能代表线上 | 真实 `.p8` + 沙箱 device token 未验证；凭据待提供，可能影响 iOS 推送排期 |
| 未来量子 | 版本/suite 留位 | 无 PQ 首期 |

#### 2.6.8 本地缓存清理与用量统计（2026-12-12 用户提出）

- **缓存定义**：仅指可再生产物——临时解密查看副本、派生缩略图、日志、孤儿临时文件。已收媒体密文（服务端 ack 后已清，本地唯一副本）、消息历史、草稿与附件密钥属**用户数据**，不计入缓存、不参与自动或手动缓存清理。
- **定时清理**：启动时 + 按可配置周期后台清理可再生产物（周期在设置中调整，默认每日）；已收媒体与消息历史不受影响。
- **设置项**：新增「存储与缓存」，展示当前缓存数据总量（及消息与媒体 / 其他分类统计）、清理周期设置与「清理缓存」入口；清理只删可再生产物，执行前提示范围。
- **显式登出 / 强制结束**：显式登出与 4403/4409/401 触发结束均不清任何本地持久化数据（消息、已收媒体、草稿均保留；未下载对象元数据行保留），只清会话凭证、解锁态与解密查看缓存；数据以密文/受保护形态落盘，登出不删无风险；查看缓存交由上述机制。
- **「下次登录」清理边界（2026-12-26 修复口径）**：`messageExpirySecs=0` 的本地消息清理由内核 `open_ready(LoginBoundary::NewLogin)` 在冷启动首次解锁且本地 refresh credential 有效时于返回 service 前完成（离线可用，不联网验证）；无有效凭证/未验证不提前清，重新验证 `session_login` 成功后的 deferred 清理负责（4409/4401/4403 恢复登录先失败关闭清除旧 token 再构建 service；清除失败则阻断登录并保留消息与 marker/gate）。同进程锁/解锁与前后台切换（`Resume`）不触发。WebView 浏览数据不纳入该内核消息清理范围（仍按 D39 仅显式 `session_login` 成功后清）；登出/强制结束本身仍不清消息（见上一条），消息清理只发生在登录边界。
- **草稿不跨重启（2026-12-12 用户决定）**：运行期草稿不参与缓存清理；进程死亡后遗留的草稿（含媒体草稿文件）在启动时按孤儿临时文件清理，UI 不承诺草稿跨重启保留；草稿持久化如要做另立需求。
- 统计口径、清理任务与 UI 属后续批次实现。
- **延迟解密明文内存缓存（v16）**：逐条揭示的明文仅存在于共享 UI 的 JS 进程内存（LRU 上限 1,000 条、按 peer 分组、媒体字节不缓存），不属于上述磁盘缓存、不计入缓存统计、不参与自动或手动缓存清理，也不落盘或写日志。锁定/登出/删号/过期/本地删除/拉黑/开关切换成功/自毁擦除时清空对应缓存；离开会话、切换标签页、短暂后台保留；设置读取失败按自动解密关闭处理。详见 2.6.2 与 `docs/tech/cache-cleanup-design.md`。
- **排期（主 PM，2026-12-12）**：列为 S7 小批，排在 S6 收口、4400 小批与登出缺陷批次之后。阶段：①内核统计/清理 API 与设置文件（iOS PM）；②共享 UI 设置页（Android PM 先行实现验收，通过后同步 iOS）；③双端壳缓存目录与调度 + 双端验收。设计稿 `docs/tech/cache-cleanup-design.md` 已经 bob（共享 UI/Android）与 clark（iOS）评审，估时 5–6.5 人天。

### 2.7 推送

- **直接方案（POC 已验证，端到端待凭据）**：生产 Worker `fetch()` 直连 APNs 可行（出站 h2；假 JWT 返回 403 `InvalidProviderToken`，APNs 正常接收并解析 HTTP/2 请求）；本地 `wrangler dev` 的 workerd 出站为 HTTP/1.1，会报 `invalid HTTP version parsed`，不能用于判断线上。JWT 用 WebCrypto `ES256` 现场签发；`.p8` 私钥通过 `wrangler secret put` 保存，不进代码/日志；JWT 复用 ≤1 小时。403/410 区分凭据错误与 device token 失效，429/503 退避重试。唯一未验证项：真实 `.p8` + 沙箱 device token 的端到端投递；凭据待用户提供。
- **凭据待办**：APNs Auth Key `.p8`、Key ID、Team ID、Bundle ID、沙箱 device token 均未提供；生产探针已执行并删除，但真实凭据的端到端投递未验证。凭据到位前 POC 只做协议与连通性验证。
- payload 完全通用：内容、发件人、类型、条数、会话 ID、peer 一律禁止；仅协议版本、通用唤醒/通用通知文案与可选随机消息 ID `mid`（22 字符 base64url，来自现有消息 `header.id`，校验不合法/缺失则省略）；APNs 另在带规范 `mid` 时条件性附 `aps.mutable-content: 1`（见下）。
- APNs：通用 `loc-key` 文案 + `content-available` + 可选顶层 `mid`；**2026-12-24 iOS 角标 NSE 口径（Nova 设计冻结）**：生产消息带规范 22 字符 `mid` 时 `aps` 允许且**必须** `mutable-content: 1`，无/非法 `mid` 保持旧 payload、**禁止 `mutable-content`**（不触发 NSE，NSE 对缺失/非法 `mid` fail-close）；仍禁止 `aps.badge`（服务端/payload 不携带条数，角标仅由设备本地 NSE 账本 + 前台权威计算）、`thread-id`、内容/peer/条数/会话 ID/按会话 collapse-id，顶层除 `mid` 外不得有其他自定义字段。FCM/Android 不变；无新增对外契约/IPC 命令、UI 事件、错误码、服务端端点或 D1 schema/迁移，不改 `CONTRACT_VERSION`（仍 13）；iOS 壳内部新增 App Group entitlement、NSE target、本地账本 schema、账本 FFI 与内部 WK 消息（非对外契约）。NSE/App Group 路线：App Group 共享容器本地账本 + 跨进程锁 + tombstone/共享 pending fail-close，NSE 在后台按规范 `mid` 幂等递增并写 `content.badge`（前台权威期间不递增，可幂等记 `seenMid`），保留 alert/sound/`userInfo.mid`，不读 vault/SQLite/内容、不联网/不日志；完整口径见 push-v1-draft §3.1a。
- FCM：`notification` + `data` 高优先级，`data` 仅 `v` 与可选 `mid`；不把内容放进 data；不设 `tag`/`collapse_key`/`channel_id`/badge/mutable-content；不改 data-only 消息。
- Android 支持范围：仅支持具备 Google Play services（GMS）与 Google Play 商店的 Android 设备（Android 11+，minSdk 30）；不接 HMS / ADM / UnifiedPush，无 GMS 设备不在支持范围。Android 推送只走 FCM，Android 应用内购买只走 Google Play Billing，支付与推送统一依赖 GMS。（2026-12-16 最终口径）
- APNs/FCM payload 不设 `aps.badge`/badge（条数泄露；服务端与 payload 不携带条数，iOS 本地角标由 NSE 账本 + 前台权威计算，见上）；不设按会话的 `apns-collapse-id`（会话标识泄露）；如要合并用固定通用值；不设 `thread-id`；FCM 不设 tag/collapse_key/channel_id。
- **点击直达（2026-12-23 v11 方案 A）**：壳→UI 复用既有事件 `push-wake { messageId?: string }`（无 `messageId` 或旧通知为 `{}`，不新增事件）。UI 在内存持有单槽 pending target（`{ messageId, nonce, queuedAt }`，latest-wins，TTL 10 分钟，不显示/不落盘/不日志）；可跨当前锁屏保留一次但锁屏/未解锁期间不消费，解锁且通过门禁、Chats 列表就绪后启动总 8s 查询窗口（自首次查询起算，不重置/不延长）并调用只读本地 IPC `message_peer_get`（需解锁/已登录、复用 `messaging()`/guard、只读本地 DB、不联网不解密、只返回有效本地行的 `address`+当前 `relation`，不返回内容/时间/类型；无行/账号不匹配返回 `{}`，非法 id `INVALID_INPUT`）：窗口内结算的 `accepted` 立即直达目标会话并定位，`blocked` 立即打开会话显示现有 blocked 提示；仅严格空 plain-object `{}`（非数组、无自有键，null 原型空对象计入；其余畸形对象/异常 fail-closed 立即回退；本地未命中）在窗口内按 `[250,500,1000,1500,2000,2000]`ms 退避重试（此后保持 2000ms、受窗口剩余裁剪），单次查询超时 `min(5s, 窗口剩余)`；订阅既有 `message-received` 仅在内存比对 `payload.messageId` 等于 pending `messageId` 时立即重试（不延长窗口、不占退避槽，不匹配/缺字段/非法忽略）；`requested`/`rejected`/`none`/未知 relation/非法地址/缺字段（非精确 `{}`）/reject/throw/timeout 立即回退；到达时 `now >= deadline`（窗口到期）的任何结果——包括 `accepted`/`blocked` 与 miss——均回退 Chats 根列表并刷新（每 target 仅一次）。TTL 10 分钟仍自入队计；无新 IPC/事件/版本（`message_peer_get` 为既有 v11 命令、`message-received` 为既有事件）。入队后再次锁屏/登出/AUTH_FAILED/会话失效（第三界面）/擦除/仅本地删/duress/账户删除开始或完成/删除门控/TermsGate/Onboarding/换账号/服务端地址变化立即清空；删除门控/TermsGate 打开时新点击丢弃 `messageId` 只保留普通刷新。前台收到推送由壳抑制系统横幅，仅发无 `messageId` 的 `push-wake`（前台点击不适用）。Android 冷启动 native 未加载时仅私有 prefs `keel.push.runtime` 暂存 `wake_pending`/`wake_pending_mid`（22 字符合法 mid）/`wake_pending_at`，10 分钟 TTL、一次消费即删、历史重放清 `mid` 不写 pending、无内容/peer/地址/token、不日志；不参与普通刷新路径。
- **已送达通知清除（2026-12-23）**：该机制不新增 IPC/事件/错误码、不改 payload/服务端、不引入 badge 字段/不改角标值（iOS 角标由 NSE 本地账本与前台权威负责）；仅当 App 前台且可交互、vault 已解锁且门禁通过（`ui_ready`、非软锁、网络门开启、非 invalidation、无删除门控、TermsGate 未过期；Android 需原生前台授权，iOS 主队列需 `UIApplicationStateActive`；terms 读取失败 fail-closed）的 ready false→true 上升沿清一次全部本 App 已送达通知（Android `NotificationManager.cancelAll()` / iOS `UNUserNotificationCenter.removeAllDeliveredNotifications()`）；ready 持续期间新到通知不被清；冷启动未解锁、锁屏、引导期、门关、TermsGate/删除门控、软锁不清；后台/锁定/软锁/invalidation/擦除/duress/成功登出后 rearm，下次 ready 上升沿再清（Android 成功登出 reset；iOS 成功登出在 `finish_successful_logout` 调 `scanner::lock_vault()`（扫描器锁）并在 marker 清理成功时 rearm，完整 UI 登出随后经 `vault_lock(manual)`→`lock_with_reason` 锁定 vault 并再次 rearm，ready 回落；登出清理失败保持 fail-closed）；删除门控重锁为 iOS 显式 rearm、Android 由 eligible 阻断并在后续评估/擦除时 reset；清通知与点击直达并存且不改 clicked pending target；完整口径见 [push-v1-draft.md](../contract/push-v1-draft.md) §1.3/§7#13。
- 用户关闭推送 → 客户端注销令牌；服务端只向 `push_enabled=1` 的设备推送。
- 平台层提供 `PushStatus { enabled, permission, token_available }`；core 映射为契约 `PushState`。用户拒绝通知权限时，`push_set_enabled(true)` 返回 `NOTIFICATION_DENIED`，推送保持 disabled。
- token 刷新：FCM `onNewToken` 由 shell 直接调用 Rust core API（如 `on_push_token_refreshed`），core 再读 `PushRegistrar::current_token`；token 不经过 JS，也不新增 IPC 命令。
- 请求消息的推送用同一条通用文案，不暴露“陌生人请求”。
- 第二阶段可做“服务端不可读的预览”：每设备通知公钥，信封内附带加密预览块，NSE 解密展示；本批 NSE 仅用于本地角标账本（不改文案/不解密/不读内容），预览首期不做。
- 契约与验收：v11 新增只读 `message_peer_get`、`push-wake` 可选 `messageId`，`CONTRACT_VERSION` 10→11、命令 65→66；v12 新增 `account_delete_unlock`（`CONTRACT_VERSION` 11→12、命令 66→67）；v13（2026-12-24 拉黑/解除设计 v4）`CONTRACT_VERSION` 12→13，新增 `blocked`/`BLOCKED`（错误码 23→24），命令仍 67、事件仍 14，`block_list` 可选 `{localOnly?}`、去 cooldown；2026-12-24 iOS 角标 NSE 口径无新增对外契约/IPC 命令、UI 事件、错误码、服务端端点或 D1 schema/迁移，不改 `CONTRACT_VERSION`（当时仍 13）；仅扩展 APNs payload 条件字段、服务端条件投递与 iOS 壳内部实现（App Group entitlement、NSE target、本地账本 schema/FFI、内部 WK 消息），非对外契约新增；v14（2026-12-25）删除 `vault_export_wallet_key` 与 `VaultExportWalletKeyResponse`（`CONTRACT_VERSION` 13→14、命令 67→66），事件 14、错误码 24 不变；完整字段/生命周期/日志脱敏见 [push-v1-draft.md](../contract/push-v1-draft.md) 与 [messaging-v1-draft.md](../contract/messaging-v1-draft.md)。

### 2.8 测试向量与验收

**固定测试向量（必须跨端一致）：**

1. 固定 BIP-39 熵/助记词 → 钱包地址、通信公钥、聊天地址。
2. 固定 `from/to/id/ts/eph` + 固定明文 → 内层 CBOR、AAD、密文（固定 nonce 仅测试用）。
3. 固定 keystore + 密码/自毁密码 → MWK、熵、LSK、`duressEnabled`、解包结果（当前已有 12 词与 24 词内联向量：`crates/keel-core/src/keystore.rs` 未开启自毁 `FIXED_KEYSTORE_HEX`/`FIXED_KEYSTORE_24_HEX` 与开启自毁 `FIXED_DURESS_KEYSTORE_HEX`/`FIXED_DURESS_KEYSTORE_24_HEX` 各两组，含同形同长断言；是否另建独立向量文件由内核线按现状约定决定）。两组文件必须同形同长：槽位数量固定 2、`ct` 均 48 字节、无 `id`，不能从文件判断自毁是否开启。
4. 固定媒体流 → secretstream header、分块 tag、截断/重排拒绝。
5. bech32m 地址 → 编码/解码/校验和错误位置。
6. 登录签名与账号删除签名：固定私钥/挑战/`iat`/`nonce` → 64B `r||s` low-S、base64url 无填充；ECDSA nonce 按 RFC 6979/HMAC-SHA256 派生；拒绝 high-S、DER、`r`/`s` 越界；两个域（`keel/auth/v1`、`keel/account/v1`）各一组。

**负向测试：**

- 篡改 AAD 任一字段、错误收件人、重放、重复 id、超大信封、未知版本、混合大小写地址、错误校验和、空的/错误的 `to`、`from != token.address`。
- 媒体：截断最后一块、交换块顺序、重复块、篡改 header、错误 final tag。
- keystore：错误密码、自毁密码、改密冲突、keystore 损坏、崩溃恢复；开启/未开启自毁的文件同形同长、槽位顺序交换后仍能正确解锁、两个槽位均不能提前短路。
- 关系状态：A 请求 → B 接受 → B 回复 A 正常；A 请求 → B 拒绝 → A 重试返回 `403 blocked`；解除立即生效、无冷却，A 可立即重新请求并成功；拉黑/解除保留 accepted 历史。

**平台矩阵：**

- 首期四端：macOS / Windows / iOS / Android；Linux 放后续路线图。（2026-12-07 已确认）
- 核心一致性回归：同一场景在四端结果相同；平台特性（推送、钥匙串、通知、权限）按端单独验收。

**负载与运维测试：**

- 单邮箱队列上限、D1 TTL 清理、WS 重连补发、批量 ack、429 比例、推送失败率。
- 依赖审计、许可证检查、可复现构建；自研密码学外部审计。

### 2.9 决策状态（汇总）

| 编号 | 决策 | 结论 | 状态 |
|---|---|---|---|
| D1 | 首期单设备还是多设备 | 单设备 | 已确认 |
| D2 | Q3 通信私钥是否导出 | 不导出 | 已确认 |
| D3 | 拒绝陌生请求是否默认拉黑 | 默认拉黑，可解除，解除立即生效、无冷却（2026-12-24 v4 更新） | 已确认 |
| D4 | 平台范围 | 四端：macOS / Windows / iOS / Android | 已确认 |
| D5 | 本地元数据明文是否接受 | 接受，文案写清 | 已确认 |
| D6 | 出口合规结论 | 按法务 / 自分类结论设置 plist | 待法务 |
| D7 | App Store 会员购买 | iOS StoreKit，其他端网页购买（2026-12-16 收窄：Web/桌面不做，仅 iOS/Android） | 已确认 |
| D8 | 会员退款/拒付边界 | 立即失效，不回收已发内容 | 已确认 |
| D9 | 举报处置与联系方式 | 不做人工审核/SLA，按自动阈值处置；举报邮件不逐条回复；申诉口径待产品/法务 | 已定（2026-12-25 举报简化） |
| D10 | 通信私钥泄露后的身份策略 | 新建身份；v1 不支持轮换 | 建议，待确认 |
| D11 | Android 推送支持范围 | 仅 GMS 设备，仅 FCM | 已确认 |
| D12 | 软锁 / 硬锁阈值 | 软锁 2 分钟（固定）；硬锁 15 分钟 / 1 小时 / 4 小时，默认 1 小时（2026-12-16 调整） | 已确认 |
| D13 | 产品边界 | 身份钱包；不做支付、托管、转账、代付 gas、发币、链上交易 | 已确认（文案与入口未开始） |
| D14 | UGC 举报 / 拉黑 / 内容过滤 | 举报仅地址级两处入口、4 分类仅记录、3 人禁言 24h/禁言期 5 人永久封禁、到期清零+cron、通用限流、无证据/明文（2026-12-25 简化）；本地过滤；拉黑即时生效无冷却、双向阻断、专属 blocked 提示（2026-12-24 v4） | 拉黑 v4 随 v13；举报简化阶段 1 Rhea PASS、阶段 3 已落盘（测试通过、Rhea PASS）、阶段 2 已落盘（9 files/199 tests passed、Cloudflare PM 复审 PASS + david 评审 PASS with notes，N1/N2/N3 已闭合） |
| D15 | 首启条款与年龄分级 | ToS/隐私/社区准则主动接受；17+，不做年龄自述；开发阶段暂维持 `TERMS_VERSION=1`（2026-12-26；举报简化文案/生效日期 2026-12-25 已更新，发布前再统一升 2 并要求重新接受） | 已实现（记录/门禁）；文案更新阶段 3 已落盘，待法务复核 |
| D16 | 账号删除 | App 内删除，密码确认；默认只清本地，联网可选删服务端 | 待实现 |
| D17 | 昵称 / 头像 | 本地 `profile` 单行 + 随消息加密信封携带；预置头像池 144 个、不上传；服务端不存储、不审核（2026-12-16 定稿） | 已实现 |
| D18 | CSAM / NCMEC / 执法请求 | 建立专项流程 | 待法务 + 待运营 |
| D19 | Google Play 合规 | UGC、Data safety、内容分级、账号删除 | 待实现 + 待运营 |
| D20 | 协议缺口 G1–G4（登录签名、refresh、账号删除、媒体下载 URL） | 按 2026-12-07 定稿写入 2.11 | 已确认 |
| D21 | 群聊协议 | 阶段二 MLS（RFC 9420 / `openmls`），不自研；成员上限待定 | 已确认方向（2026-12-07） |
| D22 | 离线密文保留与恢复 | 7 天不变；无服务端备份/恢复；ack/下载完成即删；>7 天不可恢复 | 已确认（2026-12-07） |
| D23 | 运营主体与司法辖区 | 美国实体；App Store 发布者与隐私政策数据控制者按该主体披露 | 已确认方向；落地待法务/运营 |
| D24 | APNs 推送链路 | 直接方案成立：生产 Worker `fetch()` 直连 APNs 可行（h2）；本地 dev 为 HTTP/1.1，不能代表线上；JWT 用 WebCrypto `ES256`、`.p8` 走 `wrangler secret`、复用 ≤1h；403/410/429 分别处理；真实凭据端到端待验证 | POC 已验证；生产启用待凭据（2026-12-07） |
| D25 | 审核演示地址 | 两个演示地址的助记词，审核员可互发消息；钱包类 App 2.1 拒审风险 | 已确认；待实现 |

### 2.10 客户端 IPC 契约基线

- 契约版本 `CONTRACT_VERSION = 16`（S0a + S0b 消息契约冻结；2026-12-16 自动锁定改 `autoLockMinutes` 分钟制，`Settings` 字段改名属破坏性变更故升 6；同日新增地址校验命令故升 7；2026-12-17 新增内层 `exp`、固定向量与 `messages-expired` 事件故升 8；2026-12-17 v9 并入 B2 `MessageRequest.peerAvatarId`、C-17 `atts[].fn`/`MessageAttachment.filename`、出站 `exp` 白名单扩 259200 与设置白名单 0/259200 故升 9；2026-12-21 v10 新增账号删除状态查询命令 `account_delete_status`、`AccountDeleteResponse.nonce` 与 `AccountDeletePhase`/`AccountDeleteStatusResponse` 故升 10；2026-12-23 v11 方案 A 新增只读 `message_peer_get` 并扩展 `push-wake` 可选 `messageId` 故升 11；2026-12-23 v12 新增 `account_delete_unlock`（删除恢复锁定态专用正常密码解锁，duress/错密码 `AUTH_FAILED` 不擦除）故升 12；2026-12-24 v13 拉黑/解除设计 v4 新增服务端 `blocked`/客户端 `BLOCKED` 错误码并升级 `toRelation`/关系语义，命令/事件数不变，故升 13；2026-12-25 v14 彻底删除导出钱包私钥 `vault_export_wallet_key` 与 `VaultExportWalletKeyResponse`（命令 67→66），事件/错误码数不变，恢复短语导出 `vault_export_mnemonic` 保留且入口移入 Account 页 DANGER ZONE，故升 14；2026-12-25 v15 举报简化：`ReportSubmitRequest={peer,category}`、删除 `ReportTarget`/`includePlaintext`/消息级举报，命令/事件/错误码数不变，故升 15；2026-12-26 v16 延迟解密：`Settings`/`SettingsPatch` 以 `autoDecryptMessages` 取代 `autoDecrypt`、新增 `message_reveal`（命令 66→67）、`Message.sealed`、`MessageRevealRequest`/`MessageRevealResponse`、`MessageRequest.previewMessageId`/`filtered`，设置文件非法值改为失败关闭且不重写（仅显式保存 `autoDecryptMessages` 可恢复），事件/错误码数不变，故升 16；条款版本开发阶段暂维持 `TERMS_VERSION=1`，举报简化文案/生效日期 2026-12-25 已更新，发布前再统一升 2 并要求重新接受）；67 条命令（2026-12-12 新增 `cache_stats_get` / `cache_clear`，以及 `report_submit` / `account_delete`；2026-12-14 新增 `relations_sync` / `terms_status` / `terms_accept` 与资料四命令 `profile_get` / `profile_set` / `peer_profile_get` / `contact_note_set`；2026-12-15 新增 `membership_status` / `membership_app_account_token` / `membership_submit_appstore` 三条；2026-12-16 新增安全预览 `vault_secret_preview_begin` / `vault_secret_preview_end` 两条；2026-12-16 新增地址校验 `address_validate` 一条；2026-12-21 新增 `account_delete_status` 一条〔v10 实际 65，旧记 61 为未同步快照〕；2026-12-23 新增 `message_peer_get` 一条；2026-12-23 新增 `account_delete_unlock` 一条〔v12〕；v13 无新增命令，`block_list` 请求可选 `{localOnly?: boolean}`；v14 删除 `vault_export_wallet_key` 一条，67→66，不保留旧命令兼容；v15 不增删命令，仍 66；v16 新增 `message_reveal` 一条，66→67）、14 个 UI 事件（2026-12-17 新增 `messages-expired`；2026-12-23 `push-wake` payload 可选 `messageId`，事件数不变；v13/v14/v15/v16 事件数不变）、24 个错误码（v13 新增 `BLOCKED`，序列化 `"BLOCKED"`；服务端错误码冻结表新增 `blocked` 对应 HTTP 403；WS error 6 不变；v14/v15/v16 仍 24）、3 个自动锁定档位（15 / 60 / 240 分钟，默认 60）由 `crates/keel-contracts`（Rust）与 `packages/contracts`（TypeScript）双端维护，`npm run check:contracts -w @keel/contracts` 校验一致。固定信封向量 `docs/contract/vectors/suite1-envelope.json` 共 5 条（`suite1-text-hello`/`suite1-control-ack`/`suite1-text-exp`/`suite1-media-exp` 保持原字节，`suite1-media-filename` 含 `atts[].fn`）。举报、删除与 `account_delete_unlock` 的 DTO 与语义见 [举报与账号删除契约增量](../contract/account-report-v1-draft.md)；推送点击直达与 `message_peer_get` 见 [push-v1-draft.md](../contract/push-v1-draft.md)；拉黑/解除 v13 设计见 [拉黑/解除设计](../tech/block-unblock-redesign-20261224.md)；v14 删除导出钱包私钥、入口移入 Account 页 DANGER ZONE 见 [ipc-matrix](../contract/ipc-matrix.md) 与 [messaging-v1-draft.md](../contract/messaging-v1-draft.md)；v15 举报简化见 [举报简化 UX/实现计划](../design/report-simplification-hifi-20261225.md) 与 [举报简化文案表](../design/report-simplification-copy-20261225.md)；v16 延迟解密见 [ipc-matrix](../contract/ipc-matrix.md)、[v3-draft](../contract/v3-draft.md) 与 2.6.2。
- 导入短语校验 `vault_validate_mnemonic` 已进契约（不升版本）；core 与 Android UI 已实现，iOS/桌面壳待接。
- 媒体增量已于 2026-12-07 冻结并已进契约：`media_upload` / `media_download` / `media_ack` / `media_cancel` 4 条命令、DTO 与 2 个进度事件；D11 已升 3（当时；现为 16），媒体加入不再另升。core 与服务端未实现。
- UI 事件：`push-wake`、`bio-invalidated`、`app-locked`、`soft-locked`、`media-upload-progress`、`media-download-progress`、`message-received`、`request-updated`、`receipt-updated`、`relation-updated`、`session-updated`、`connection-error`、`ws-status`、`messages-expired`。事件 payload 不得包含密钥、助记词、token 或完整地址；`push-wake` 的 `messageId` 可选（无字段为 `{}`），仅作本地 `message_peer_get` 查找提示，不展示、不写日志。
- `PlatformAdapter` 只描述 OS 能力（前台/后台状态、返回键、深链、安全区、通知权限）；`AppState` 仅为 `active | background`。vault 锁状态只来自 `VaultStatus` 与 `app-locked` / `soft-locked` 事件，不得由平台适配器合成。
- `CoreClient.subscribeUiEvent(name, handler)` 是 UI 接收 14 个事件的唯一入口；命令调用后续也由 `CoreClient` 承载。
- `appDataDir` 只能由 shell 通过 Tauri path API 注入 Rust core；JS 不得传入路径。
- 平台能力（生物识别、推送、安全屏幕、生命周期）必须在 `core_init` 前注册；缺失时 `core_init` 返回 `INTERNAL`，shell 直接失败，不得降级启动。
- 非法锁档位由 `settings_update` 返回 `INVALID_INPUT`；通知权限被拒返回 `NOTIFICATION_DENIED` 且推送保持 disabled。
- 错误码统一：同一条件在命令错误与 UI 事件中使用同一字符串；生物识别密钥失效为 `BIOMETRIC_KEY_INVALIDATED`，生物识别锁定为 `BIOMETRIC_LOCKOUT`（可带 `retryAfterMs`）。
- `CommandError.message` 必须是用户安全、可本地化的文本，不得包含平台错误详情、密钥、token 或完整地址。
- `vault_commit` / `vault_import` 返回 `VaultAddressResponse { address }`；不新增单独命令。
- Rust 枚举使用 `#[non_exhaustive]`，TS 联合类型不保证可穷举；消费方必须提供 default 分支，新增成员视为向后兼容。

### 2.11 协议定稿（G1–G4，2026-12-07）

> 本节记录 iris 复核后定稿的 G1–G4；与 [协议评审备忘](protocol-review.md) 对应。这些是协议/服务端要求，不是新增 IPC 命令；契约版本当时为 4（S0a 消息契约冻结）。

#### 2.11.1 G1 登录签名

- 签名字节固定为 `UTF-8("keel/auth/v1") || 0x00 || deterministic_cbor`；k256 ECDSA 内部哈希为 SHA-256；ECDSA nonce 按 RFC 6979 确定性派生（HMAC-SHA256），不得使用随机 nonce，固定测试向量按该派生方式生成。
- CBOR 按 RFC 8949 §4.2.1 确定编码：最短整数、长度优先键序。字段固定为 `act: tstr = "login"`、`pk: bstr(33)`、`ch: bstr(32)`、`iat: uint`（Unix 秒）。`iat` 由 `/v1/auth/challenge` 响应下发，客户端必须原样签入；服务端校验它等于挑战记录值且在 5 分钟有效期内，不接受客户端自选时间。
- `pk` 是 33 字节压缩通信公钥；服务端从 `pk` 推导地址，不直接接收 `addr`，避免大小写/HRP 差异。
- 线上签名固定 64 字节 `r || s` 大端，必须 low-S（`s ≤ n/2`）；验签拒绝 `r`/`s` 越界、high-S、DER，不接受其它编码。
- `/v1/auth/verify` 的签名字段用 base64url 无填充。
- challenge 首次 verify 即原子作废，无论成败；已消费后再次 verify 一律 401，不得幂等返回首次结果；发放限流同时按 IP 与地址（见 2.4.6）。
- 已消费 challenge 在 D1 保留 **24 小时（86,400 秒）**，从 `consumed_at` 起算，仅用于识别「已消费」与排障，**不是放行依据**；**已消费、未知或已过期 challenge 一律 401 `unauthorized`（幂等拒绝）**，不得返回成功或首次结果。
- 固定测试向量：固定私钥/挑战/`iat`，覆盖 64B low-S、base64url 无填充、high-S/DER/越界拒绝；与 G3 的两个签名域一起纳入 2.8。

#### 2.11.2 G2 refresh 令牌

- refresh 只校验不透明 token；`/v1/auth/refresh` 不引入额外签名步骤。
- refresh token 为 256 位随机、不透明；服务端只存 hash（建议 SHA-256），不存明文、不写日志。唯一例外是 10 分钟幂等窗内的后继 AES-GCM 密文（见 2.11.2）。
- 原子轮换：每次 refresh 消费旧 token 并签发新 token；超出固定 10 分钟幂等窗后旧 token 再次出现即视为重放，吊销整个 token family 并强制重新登录。
- 并发竞态：客户端 single-flight；服务端对上一 refresh token 保留固定 10 分钟幂等窗。D1 单批：`INSERT INTO refresh_rotations(old_hash, rotation_id, idem_until) VALUES(?, NULL, now+600) ON CONFLICT(old_hash) DO NOTHING` → 条件 UPDATE CAS（`rotation_id IS NULL` 且 family 未吊销）写入 `rotation_id`、`family_id`、`new_hash`、`new_token_ct`、`new_token_iv`、`rotated_at`、`idem_until = now+600` → 同批把旧 token hash 标记 `used_at` → 输家读胜者行返回同一后继。`new_token_ct` 为 AES-GCM 密文，`new_token_iv` 为 12B 随机 IV，AAD = `UTF8("keel/refresh/v1") || old_hash || family_id`，同 secret 下不得复用 IV。窗内重放解密返回同一后继；超窗或已吊销则吊销整个 family 并 401，吊销按 `family_id` 清理。`idem_until < now` 的记录由 Cron 与读时惰性删除。密文、IV 与明文均不入日志。长期 token 表仍只存 hash。
- 存储与寿命：refresh 存系统钥匙串（iOS/macOS Keychain、Android Keystore、Windows DPAPI），access 只存内存；access 10–15 分钟；refresh/family 30 天绝对过期，轮换不延长绝对到期。
- 过期 access token 的校验/吊销记录（hash 或 jti）在服务端保留 **24 小时（86,400 秒）**，从 `accessExpiresAt` 起算，仅供幂等拒绝与排障；**无论保留期是否已过、记录是否存在，过期或未知 access token 一律 401**，保留期不是安全依赖。
- 吊销触发：登出、改密码、自毁擦除、账号删除、新设备登录；生物识别失效不吊销。`device_id` 只用于观测/日志，不做安全授权（见 2.1.5）。
- WS 鉴权过期：30 秒宽限后关闭 4401；客户端 refresh 后重连并重新 `auth` + `resume`；过期连接不得继续收消息。
- 威胁模型残余风险：refresh token 被盗 = 攻击者会话可持续到检测/吊销或用户重新登录；短期 access 与轮换只缩短窗口，不消除风险。

#### 2.11.3 G3 账号删除签名与幂等

- 域标签 `keel/account/v1`（已加入 2.1.2）。
- 签名消息与 G1 同构：`UTF-8("keel/account/v1") || 0x00 || deterministic_cbor`；k256 ECDSA/SHA-256；64 字节 `r || s` 大端、low-S；base64url 无填充；验签拒绝越界/high-S/DER。
- 签名对象固定为 `{ act: tstr = "delete", pk: bstr(33), ch: bstr(32), nonce: bstr(16..=32) }`；`pk` 为通信公钥，服务端推导地址。
- 挑战复用 G1 机制：`/v1/auth/challenge` 的 `purpose` 为可选字段（默认 `login`，删除传 `delete`）；挑战与用途绑定，不能跨 login/delete 重放；首次 verify 原子作废。
- 重试语义：challenge 首次 verify 即作废；失败重试必须重新获取 challenge，但复用同一 nonce（客户端提交前生成并持久化 nonce）。服务端处理 `/v1/account/delete` 时先按地址查 `deletion_jobs` 中 **`status IN ('pending','running')`** 的 active 任务（同 nonce 优先）：命中则直接返回同一 `taskId`/`acceptedAt`/`nonce` 且 `alreadyAccepted=true`；幂等命中本身不校验、不消费当前 challenge，但受理即统一吊销现有挑战/会话（首次及 `alreadyAccepted` 均吊销该地址全部 challenge 含当前、access/refresh/refresh_rotations 并踢旧 WS 4409，测试断言行被删除）；`alreadyAccepted` 仅并发在途可达，非并发请求走状态端点；`done`/`failed` 一律不命中，按新删除意图走完整验签并新建任务（`done` 后同助记词重建账号再删为新任务、新 nonce）。
- `/v1/account/delete` 请求携带签名对象与签名；响应 `{ taskId, acceptedAt, nonce, alreadyAccepted? }`。`nonce` 为规范化 base64url（16..=32 字节），首次回显请求 nonce、`alreadyAccepted` 返回命中任务 nonce，server 2xx 必返；`taskId` 与 `nonce` 用于回执与状态查询。**受理 ≠ 完成**，客户端通过 `account_delete_status`（IPC 无参数；HTTP `POST /v1/account/delete/status`，body `{address, nonce}`）轮询 `pending|running|done|failed`，仅 `done` 后擦本地（两阶段进度，取消 7 天本地提醒）。
- 幂等记录放独立 `deletion_jobs` 表，不随账号数据清理；active 任务持续重试至成功（取消 7 天按龄转 `failed`）；`done`/`failed` 回执保留 30 天（可配置）**仅用于审计/回执清理，不参与幂等判定**（幂等只看同址 active）。
- 同一地址已有 active 任务时，不同 `nonce` 返回同一 `taskId`，`alreadyAccepted=true` 且 `nonce` 为该既有任务 nonce（同 nonce 优先）；客户端据此改写本地删除会话。
- `pending`/`running` 期间服务端拦截重登/刷新/鉴权/购买/推送并关闭旧 WS（4409），ASSN 按 orphaned；`done` 后解除拦截。状态端点 404 由内核映射为 `phase="unconfirmed"`；无新增 IPC 错误码。
- 固定测试向量：`docs/contract/vectors/account-delete-g3.json`（固定私钥/挑战/nonce、canonical CBOR、签名，以及 high-S/DER 70B/r=0/s=0/r≥n/s≥n 拒绝样例）；内核与服务端测试引用同一路径。与 G1 一起纳入 2.8。

#### 2.11.4 G4 媒体下载 URL 签名

- 新增受鉴权签发端点 `POST /v1/media/{key}/sign`（access token）；签发鉴权以媒体对象归属为准：仅 owner（上传者）或 recipient（`X-Keel-To`）可签，其他主体按对象不存在处理（2026-12-12 收敛，终稿见[媒体契约增量](../contract/media-v3-draft.md) §1.2.1）；按地址限流（见 2.4.6）。
- 日志只记录地址哈希或令牌 id、时间、key 标识/哈希；不记录完整地址、`sig`、完整 URL/query、请求体；保留期短（建议 ≤30 天，待运营/法务确认）。
- HMAC-SHA256，32 字节 Worker Secret；URL `?exp=&kid=&sig=`；`exp` 为 Unix 秒，有效期 1 小时；`sig` 覆盖 `key || exp`，不含地址；`sig` 用 base64url 无填充。
- 签名输入固定为 `UTF-8("keel/media/v1") || 0x00 || key_bytes || 0x00 || exp_ascii`；`key_bytes` 为 URL 路径中 key 的原始字节，`exp_ascii` 为十进制 Unix 秒。
- 密钥轮换：双密钥重叠 ≥1 小时 + 时钟偏差容忍；验签常量时间比较；未知/过期 `kid` 拒绝。
- `/m/{key}?exp=&kid=&sig=` 响应头：`Cache-Control: private, no-store`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、`Content-Type: application/octet-stream`；不开 CORS。
- `/m/*` 与 `POST /v1/media/{key}/sign` 的路径、query、请求体均从 Workers/zone 日志、分析、错误上报中排除，或只记录哈希；不得记录 key 明文、完整 URL、query 或 `sig`。
- **例外（2026-12-12，用户书面接受）**：Workers Logs 在 `observability.enabled=true` 时会记录含 `exp`/`kid`/`sig` 的完整 `/m/*` URL，Cloudflare 不支持字段级脱敏。经用户拍板接受该记录（`sig` 仅 1 小时有效、日志仅账号内可见、保留期短），不关闭 observability；出现签名滥用或日志外泄时重评。
- 过期/签名错误返回通用拒绝，不泄露 key 是否存在；1 小时后重新签名。

## 3. 客户端工程参数

- 工程工具链：`rust-toolchain.toml` 锁定 Rust 1.97.1（首次构建由 rustup 下载）；MSRV 统一为 1.97，根 workspace 与 Android 壳的 `rust-version` 都写 `"1.97"`；edition 根为 2024、Android 壳为 2021（Tauri 模板选择），两者不同不视为不一致；Node 26.13.0 / npm 11.20.0（按本机实际版本，不安装 Node 22）。（2026-12-07 已确认）
- Android：包名 `com.huaxia.keel`；minSdk 30；targetSdk 36（2026-12-08 已确认）；仅支持 GMS 设备；推送仅 FCM。
- Android 构建守卫（`client/android/scripts/check-android.sh`，当前手动执行，CI 与构建流程尚未接入）：校验 targetSdk 必须为 36、`allowBackup=false` 与 backup 规则声明、roundIcon 声明、FileProvider `<paths>` 条目的标签与 path 必须严格匹配白名单（不校验 `name` 属性；当前仅允许 `<external-files-path path="Pictures/">`，用于相机临时文件；禁止 `.`、绝对路径与 `..`），以及 native 库（含 Rust `.so`）的 ELF PT_LOAD `p_align` ≥ 0x4000 与 `zipalign -P 16`；未通过不得出包。（2026-12-07 已确认）
- iOS：bundle identifier 与 Android 统一为 `com.huaxia.keel`（2026-12-08 已确认）。
- 图案解锁：已移除（2026-12-07）；冷启动用密码或系统生物识别；软锁仅在启用生物识别时触发，后台满 2 分钟后要求生物识别（首期固定）。
- 登录过期（硬锁）：档位 15 分钟 / 1 小时 / 4 小时，不可关闭；默认 1 小时，用户可改，设置字段 `autoLockMinutes`（2026-12-07；2026-12-16 调整档位与字段）。
- Android 密钥边界：首期接受 MWK 短暂经过本地 Kotlin 插件内存（同进程、不经 JS）。（2026-12-07）

