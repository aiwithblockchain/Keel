# B1 生物识别内核设计（v3）

> 状态：设计定稿。已并入 david 评审（2 项阻断、11 项应修、建议项）。
> 实现与验收：内核（`keel-core` / `keel-session` / contracts）已完成；Android 壳已接线，2026-12-08 真机 R3CRB0JSJPZ 验收通过；iOS 壳已接线（74ae51b），编译门禁通过，2026-12-09 真机 00008150-001C59A12EA3C01C 验收通过（提交 9077d20）。
> 实现顺序：keel-core → keel-session → contracts/文档。每完成一个写入范围报项目经理。
> 契约不变：该切片未升版；唯一新增字段 `VaultStatus.biometricEnabled`。（2026-12-09 追加关闭自毁命令后为 25 条，与 B1 切片无关；S0a/S0b 后当时为 4、43 命令 / 11 事件 / 21 错误码；2026-12-12 增补 2 条缓存命令后为 45 命令 / 12 事件，再增举报/删除 2 条后为 47 命令）

## 0. 范围

B1 补齐三条已存在命令的内核实现：`vault_enable_biometric`、`vault_disable_biometric`、`vault_unlock_biometric`。平台层 `BiometricVault`（wrap/unwrap/delete/status）与 `SessionEnv::delete_biometric` 已有，签名不变；Android 壳的接线与错误映射归 Android PM，不在本文范围。

附加范围（david 要求，随 B1 内核实现）：

- 自愈与禁用路径的并发代次防护（`state_generation`）。
- duress 与生物识别互斥。
- **擦除跨重启 fail-closed**（wipe marker）。
- 契约字段 `VaultStatus.biometricEnabled`。

## 1. 数据形态

### 1.1 `BioWrap`（keystore v1 文件内）

```rust
struct BioWrap {
    alg: String,        // 固定 "os-keychain"
    blob_ref: String,   // 平台凭据标识：Android=KeyStore 别名，iOS=Keychain account
    #[serde(default)]
    blob: Vec<u8>,      // 平台凭据载荷；Android 为 OS 包裹的 MWK 密文 0x01||iv12||ct48 = 61B，iOS 为标记 b"kc1"（MWK 由 Keychain 条目本身保护）
}
```

平台语义：Android 把 MWK 用 KeyStore 密钥包裹后写入 `blob`；iOS 把 MWK 直接放入受 `biometryCurrentSet` 保护的 Keychain 条目（`blob_ref` 即 account），文件里的 `blob` 只是 `b"kc1"` 标记，用于识别该 wrap 的形态与校验。内核把它当作不透明字节，只校验非空与长度上限。

派发 `Zeroize, ZeroizeOnDrop`，一次覆盖 take / wipe / 替换三条路径；`Debug` 只输出长度。

校验（`validate_structure`）：

- `alg != "os-keychain"` → `Corrupt`。
- `blob_ref` 空、含控制字符、长度 > 128B → `Corrupt`。
- `blob` 长度 > 256B → `Corrupt`。
- `blob` 缺失或为空 → **不是 Corrupt**：加载时归一为 `None`（视为未启用），下次成功持久化时被清除。这是 v1 的第二种形态（见 1.3）。

常量具名并注明来源：`BIO_REF_MAX = 128`、`BIO_BLOB_MAX = 256`（Android 实测 61B，留出 iOS Keychain 余量）；不泄露长度差异，只泄露「已启用」这个本来就要展示的事实。

### 1.2 `BiometricTicket`

```rust
pub struct BiometricTicket {
    mwk: Zeroizing<Vec<u8>>,
    generation: u64,
}
```

非 `Clone`、`Debug` 只输出 `<redacted>`、按值消费，drop 即清零；不缓存进 `VaultSession`，不进 JS、日志、序列化。

### 1.3 v1 keystore 的形态

| 形态 | bio 段 | 加载结果 |
|---|---|---|
| 无 bio | 字段缺失 | `None` |
| 旧形态（无历史文件） | `{ alg, blob_ref }`，无 blob | 归一为 `None`，下次持久化清除 |
| 新形态 | `{ alg, blob_ref, blob }` | 启用 |

启用与关闭生物识别都会重写 `keystore.v1`（启用经 `apply_and_persist`；关闭走 §3.2 phase 3 的自定义移除 + `store.replace`）。实测同一库：bio 段存在时文件 546B，不存在时 495B（差 51B）；bio 段为 `{ alg: "os-keychain", blob_ref: "keel.mwk.v1", blob: "kc1" }`。解锁成功路径只读不写。

不升 `KEYSTORE_VERSION`；不写迁移代码，读取路径兼容两种旧形态即可。

### 1.4 `state_generation` 自增点（阻断 1）

独立的 `AtomicU64`（不挪用 `lock_generation`），自增位置（david 最终口径）：

1. `apply_and_persist`：`store.replace` 成功后，仍在调用方的 vault 临界区内。
2. `create` / `import`：在安装 `Loaded::Ready` 的 vault 临界区内自增，**不在 `persist` 写盘后锁外自增**。
3. `lock_with_transition`：即使本来就已锁定也自增。
4. duress 擦除：在把 slot 置 `Absent` 的 vault 临界区内自增；`consume_duress_wipe` 锁外不再自增。
5. `enable_biometric_finish` 成功（由 `apply_and_persist` 覆盖）。
6. `disable_biometric`：phase 1 验密后无条件自增（无 bio 也自增），phase 2 删除尝试后**无论成败**再自增一次。
7. 自愈 / discard / disable phase 3 的自定义移除：**移除时立即自增**（即使随后写盘失败也保留这次自增）；OS 删除尝试后再自增一次。

`begin` 在锁内读取，`finish` 在同一临界区比较、判定解锁状态。

## 2. keel-core API

### 2.1 启用两段式

```rust
pub fn export_mwk_for_biometric(&self, password: &str)
    -> Result<Zeroizing<Vec<u8>>, KeystoreError>;
```

- 要求已解锁、未销毁；只开 password 槽（duress 密码打不开）；`open_password_slot` 失败转 `WrongPassword`。
- 无状态变更、不落盘。返回的 MWK 由调用方以 `Zeroizing` 持有。

```rust
pub fn install_biometric_wrap(&mut self, blob_ref: &str, blob: &[u8])
    -> Result<Option<String>, KeystoreError>;
```

- 要求已解锁、未销毁；再次检查 `DuressEnabled`；校验 ref/blob；替换 bio，返回旧 ref（无则 `None`）。
- 不落盘；持久化与回滚由 session 的 `apply_and_persist` 负责。

### 2.2 关闭

```rust
pub fn verify_password(&self, password: &str) -> Result<(), KeystoreError>;
pub fn biometric_ref(&self) -> Option<&str>;
pub fn biometric_blob(&self) -> Option<&[u8]>;
pub fn has_biometric(&self) -> bool;
pub fn take_biometric_blob(&mut self) -> Option<String>;
```

- `verify_password` 失败转 `WrongPassword`，否则 `AUTH_FAILED` 用例不成立。
- `biometric_*` 均不需要解锁（读文件结构）。

### 2.3 解锁

```rust
pub enum BiometricUnlockOutcome { Unlocked, InvalidBiometric }

pub fn unlock_with_mwk(&mut self, mwk: &[u8]) -> Result<BiometricUnlockOutcome, KeystoreError>;
```

- 未销毁、存在 bio（否则 `BiometricNotEnabled`）；先清空 `unlocked`，失败必锁定。
- 用 MWK 以 `AAD_PAYLOAD` 解 payload：**仅 payload AEAD 失败**才算 `InvalidBiometric`；CBOR 解析、助记词、lsk 长度等结构错误返回 `Corrupt`/`Mnemonic`，由 session 映射 `INTERNAL`，**不触发自愈、不删 bio**。
- 解出的 payload 若 `duressEnabled == true` → `InvalidBiometric`（不允许生物识别绕过自毁路径），按失效 bio 自愈。
- 成功路径与密码解锁共用同一个「MWK → payload → 熵 → 助记词 → comm key → Unlocked」helper，避免两条路径分叉；不碰密码槽、不持久化。
- 原生 `UnlockOutcome` 不加变体；生物解锁用独立的 `BiometricUnlockOutcome`（阻断外的应修 9）。

### 2.4 错误

新增 `KeystoreError::{BiometricNotEnabled, DuressEnabled}`，映射：

| 内核 | 契约 |
|---|---|
| `DuressEnabled`（enable 时） | `INVALID_INPUT`（当前状态不允许；UI 在 duress 开启时隐藏开关） |
| `BiometricNotEnabled`（unlock 时） | `BIOMETRIC_UNAVAILABLE` |
| `InvalidBiometric` | `BIOMETRIC_KEY_INVALIDATED` |
| `WrongPassword`（export_mwk / verify_password / disable 验密 / enable_duress 验密） | `AUTH_FAILED` |
| OS 凭据删除失败（disable phase 2） | `INTERNAL`，文件与内存不动（bio 仍启用） |
| OS 凭据删除失败（change_password / enable_duress 清理） | 不映射；只 log |

平台错误（`CANCELLED` / `LOCKOUT`+`retryAfterMs` / `KEY_INVALIDATED` / `UNAVAILABLE`）由壳映射，内核不接触。

## 3. Session 编排

### 3.0 并发护栏 `bio_ops`

新增 session 级 `bio_ops: Mutex<()>`，锁序固定 **`bio_ops` → vault**。`disable_biometric`、`enable_biometric_finish`、`unlock_biometric` / `discard_biometric` 的自愈路径都先取它，确保 enable finish 不能插进 disable 的 phase 1/3 之间，自愈的移除与 OS 删除也不会被 finish 插入。

### 3.1 启用

- `enable_biometric_begin(password) -> Result<BiometricTicket, CommandError>`
  1. 锁外读 `SessionEnv::biometric()`：要求 `Available { strong: true }`，否则 `BIOMETRIC_UNAVAILABLE`（Android key 是 `AUTH_BIOMETRIC_STRONG`）。
  2. 锁内：已解锁、未初始化/销毁/duress 各自报错；`export_mwk_for_biometric`；记录代次。
- `enable_biometric_finish(ticket, blob_ref, blob) -> Result<VaultStatus, CommandError>`
  1. 先取 `bio_ops`，再进 vault 锁。
  2. 锁内：仍解锁、代次一致（锁着 `VAULT_LOCKED`，仍解锁 `INVALID_INPUT`）。
  3. `apply_and_persist` 安装（`install_biometric_wrap` 必须在闭包内）；写失败回滚、`INTERNAL`、vault 变为锁定：**首次启用** → 仍为未启用（`enabled=false`）；**重装**（已有旧 bio）→ 回滚恢复旧 bio（`enabled=true`）。
  4. 旧 ref ≠ 新 ref 才删旧 OS 凭据（持久化成功后）；相同则不删。

平台 wrap 契约（写入正文，Android 已同步）：

- 同 ref 的 wrap **不得轮换或使现有 blob 失效**，直到新 blob 持久化成功。
- `enabled == true` 时先 wrap，仅 `KEY_INVALIDATED` 或别名不存在才删 alias 后重试一次；其他失败保留旧 wrap 与旧 alias，绝不先删有效 key。
- `enabled == false` 时 wrap 前可无条件清孤儿 alias（此时没有需要保护的现有 wrap）。

### 3.2 关闭（delete-first + fence）

`disable_biometric(password) -> Result<VaultStatus, CommandError>`

前置：vault 必须 unlocked（锁定 → `VAULT_LOCKED`）；Absent → `VAULT_UNINITIALIZED`。先取 `bio_ops`。

1. **phase 1（vault 锁内）**：`verify_password`（失败 `AUTH_FAILED`）→ 克隆 ref → **无条件自增 `state_generation`**（无 bio 也自增）。
   - 无 bio：取 snapshot、释放 vault 锁与 `bio_ops`，返回幂等成功。
   - 有 bio：释放 vault 锁，**仍持 `bio_ops`**。
2. **phase 2（锁外）**：`SessionEnv::delete_biometric(ref)`。
   - `false` → 重锁 vault、**自增一次**（取消 phase 1 之后可能开始的在途 enable），释放 `bio_ops`；内存与文件不动（bio 仍启用），返回 `INTERNAL`。
   - `true` → 重锁 vault、**自增一次**，进入 phase 3。
3. **phase 3（重锁后）**：`ensure_loaded`；Absent → `VAULT_UNINITIALIZED`；已无 bio → 返回当前 status；仍有 bio → **自定义移除，不走 `apply_and_persist`**：
   - 内存 `take`，**立即自增 `state_generation`**（即使随后写盘失败也保留这次自增）；
   - `to_bytes + store.replace` best-effort：成功清盘；失败**不回滚内存**、status 仍 `enabled=false`、只 log，**返回成功**。
4. 返回 `VaultStatus(enabled=false)`；释放 `bio_ops`。

删除发生在持久化之前；phase 2 失败时文件与内存不变但代次已前进；phase 3 失败时 OS key 已删、文件仍带 bio，靠重启后的 unlock 自愈收敛。

### 3.3 解锁与自愈

`unlock_biometric(mwk: Zeroizing<Vec<u8>>) -> Result<VaultStatus, CommandError>`

1. 继承 `wipe_failed` 闩锁：闩锁期间 `unlock_biometric` 直接 `INTERNAL`；`biometric_blob` 返回 `None`，`biometric_enabled()` 返回 false，`VaultStatus.biometricEnabled` 同步为 false，壳的软锁 gate 自然关闭，UI 不提供生物入口。
2. 锁内 `unlock_with_mwk`：
   - `Unlocked` → status。
   - `InvalidBiometric` → 捕获 `(ref: String, generation: u64)`，带出。
   - 结构错误 → `INTERNAL`，不删 bio。
3. 自愈（自定义移除，不走 `apply_and_persist`）：
   - 先取 `bio_ops`；重锁、`ensure_loaded`，分支：
     1. Absent（并发 duress 擦除）→ 跳过。
     2. Ready 且 `state_generation != captured` → 跳过移除。
     3. Ready 且代次一致、`biometric_ref() == captured_ref` → 内存 `take`，**立即自增 `state_generation`**，记 `after_removal` 为自增后的值；`to_bytes + store.replace` best-effort：成功清盘；失败**不回滚内存**、status 仍 `enabled=false`、只 log。
     4. Ready 但无 bio 或 ref 已不同 → 跳过移除。
   - 锁外（仍持 `bio_ops`）：若发生移除且当前 `state_generation == after_removal` → best-effort `delete_biometric(ref)`，**删除尝试后无论成败再自增一次**；代次不一致则跳过删除。持久化失败也照此尝试删除（key 已失效）。
4. 主结果恒为 `BIOMETRIC_KEY_INVALIDATED`；自愈写盘失败不改错误码，也不改 status（enabled=false）。

`discard_biometric()`（平台 unwrap 报 `KEY_INVALIDATED` / `CRYPTO_ERROR` 时壳调用）：同一 helper 与同一语义，无密码；Absent 分支不 take；返回 status（不是错误；写失败仍 enabled=false）。

### 3.3.1 iOS 解锁读（单次 Keychain 读取）

读取用单次 `SecItemCopyMatching` 携带一个从未评估过的 `LAContext`（`kSecUseAuthenticationContext`）：系统在读取时弹出一次生物识别；应用不预先评估 context，因此也无法主动关闭弹窗，取消只由用户触发（`errSecUserCanceled`）。

原先的存在性探测（属性查询 + `kSecUseAuthenticationUIFail`）对 `biometryCurrentSet` 条目必然返回 `-25308`，已删除，读路径不再先探测。

读路径错误映射：

| OSStatus | 平台错误 | 契约 | 处理 |
|---|---|---|---|
| -128（UserCancel） | `UserCancel` | `BIOMETRIC_CANCELLED` | 不删除 |
| -25293（AuthFailed）/ -25300（ItemNotFound） | `KeyInvalidated` | `BIOMETRIC_KEY_INVALIDATED` | 触发自愈：删 wrap 与 Keychain 条目恰好一次 |
| -25308（InteractionNotAllowed） | `StrongUnavailable` | `BIOMETRIC_UNAVAILABLE` | 绝不删除 |
| 其他 | `Internal` | `INTERNAL` | 不删除 |

证据：`crates/keel-platform-ios/src/keychain.rs` 的 `copy_item`、`crates/keel-platform-ios/src/mapping.rs` 的 `read_error`，以及 `client/ios/src-tauri/src/core.rs` 的自愈分支；`map_keychain_status` / `map_keychain_failure` 仍服务于删除与新增路径，不参与解锁读。

连续错脸：命中 iOS 应用级重试上限（`LACMechanismUserInfoKeyMaxFailuresExceeded`）后，`coreauthd` 主动停用生物识别，应用回落密码页；不产生设备级 lockout，也不返回 `-8`。这与既有的「iOS 永不产生 `BIOMETRIC_LOCKOUT`」决策并列：`LAError.BiometryLockout`（-8）若出现按 `StrongUnavailable` 映射，不生成带 `retryAfterMs` 的锁定错误。

### 3.4 擦除跨重启 fail-closed（wipe marker）

`consume_duress_wipe`：

1. 擦除前 `create_new` + fsync 写 marker `<keystore>.wipe-pending`（0600、父目录 fsync；已存在视为已写；不含 secret）。
2. 执行 bio 删除与 `store.wipe`。
3. 全成功 → 删除 marker；任一失败 → 保留 marker，`wipe_failed = true`，返回 `INTERNAL`。

加载路径（`ensure_loaded` / `core_init`）：

- marker + keystore 同时存在 → **拒绝解锁 / 初始化返回 `INTERNAL`**（fail-closed，不读取文件）。
- 只有 marker、无 keystore → 视为已擦除，**清 marker**，按 uninitialized 处理，允许 create。

create / import：

- 无 keystore 时**先清 marker 再写新 keystore**（避免新库已写、marker 未清的崩溃窗口）。
- marker + keystore 存在 → create 因文件存在自然拒绝，**不自动重试 wipe**。

marker 只含固定字符串，放在 keystore 同目录。

### 3.5 软锁 gate

`biometric_enabled(&self) -> bool`：`wipe_failed` 期间返回 false；否则 `has_biometric()`。

壳侧 gate = `biometricEnabled && availability == Available && strong && !duressEnabled`；读取失败回落 false，硬锁不受影响。disable 成功后壳清 `soft_locked` 并抑制 `core_init` 重放。

### 3.6 已知限制（iOS）

- 180s watchdog 到期后命令以 `USER_CANCEL` 返回，但系统弹窗可能仍在显示；此时用户再次点击解锁会发起第二次系统认证（可能叠出两个系统弹窗），无数据损坏。
- enable 超时可能留下本次创建的 Keychain 条目；下次启用因 `replace_existing=false` 先删后建而自愈。
- 从 Keychain 返回的 `CFData` 明文副本无法擦除；只有中间 `Vec` 会被清零。

## 4. 交叉语义

| 场景 | 行为 |
|---|---|
| `change_password` 成功 | 移除 bio，返回 `Some(old_ref)`；`biometricEnabled` 必为 false；失败时 keystore 原样、bio 不动 |
| `enable_duress` 成功 | 同上 |
| `disable_duress` | 不动 bio |
| duress 开启时 enable | `DuressEnabled` → `INVALID_INPUT`；UI 隐藏开关 |
| duress 擦除 | 既有 fail-closed + marker |
| 自毁后 | uninitialized、enabled=false；enable 报 `VAULT_UNINITIALIZED` |
| import / create | 不顺带启用（产品定 Settings 内开启） |
| `unlock_with_mwk` 解出 `duressEnabled` | `InvalidBiometric` + 自愈 |

壳清理契约（`change_password` / `enable_duress`）：

- 返回 Non-None 时必须删对应 OS 凭据，且必须在命令返回前**同步完成**（不能排到异步队列）。
- 别名不存在/已作废算成功；真实删除失败只 log，不发事件、不回滚、不报主操作失败；UI 靠返回的 `enabled=false` 刷新。
- `bio-invalidated` 的唯一触发点：平台 `unwrap` 抛 `KEY_INVALIDATED`；平台的 `CRYPTO_ERROR` 同样按 `KEY_INVALIDATED` 处理（强制密码 + 清理）。

## 5. 契约

- `VaultStatus` / `VaultSnapshot` 增 `biometric_enabled: bool`；Rust `#[serde(default)]`，TS `biometricEnabled?: boolean`（缺失按 false）。
- 语义：**文件里有 bio wrap**，不是「当前可用」；可用性仍看 `biometric` / `strongBiometric`。
- 不挪用 `hasPattern`。不升 `CONTRACT_VERSION`；`contract_version_is_current` 与 24/6/20 计数断言不改，只改 `vault_status_uses_camel_case` / `core_init_response_uses_camel_case` 的精确 JSON。（2026-12-09 追加关闭自毁命令后命令数为 25，与 B1 切片无关）

## 6. 测试清单

core：

1. `BioWrap` CBOR 往返；`ZeroizeOnDrop` 长度归零（take/wipe/替换三条路径）。
2. 旧字节加载：缺 blob / 空 blob → 归一为未启用；未知 alg、超长 ref/blob → `Corrupt`。
3. bio 解锁与密码解锁得到同一地址；错误 MWK → `InvalidBiometric` 且保持锁定；无 bio → `NotEnabled`。
4. payload 损坏（AEAD 之外）→ `Corrupt`/`Mnemonic`，不返回 `InvalidBiometric`。
5. 启用后密码解锁仍可用；改密/duress 仍清 bio；duress 开启时 install 拒绝。
6. `unlock_with_mwk` 对 `duressEnabled` payload 返回 `InvalidBiometric`。

session：

7. enable 持久化、锁态/weak/密码错拒绝；begin 后 lock/change_password/disable → finish 拒绝，错误码随状态（`VAULT_LOCKED` / `INVALID_INPUT`），**且未发生 wrap 时无 OS 删除调用**。
8. `enable_finish` 写失败回滚：首次启用 → `enabled=false`；重装（已有旧 bio）→ 恢复旧 bio、`enabled=true`、vault locked、`INTERNAL`。
9. 同 ref 不删旧 key；ref 变化且删除失败 → 主操作仍成功、旧 key 保留惰性孤儿。
10. disable：无 bio 幂等成功且自增代次；OS 删除失败 → `INTERNAL`、内存与文件不动、bio 仍启用；phase 3 写失败 → **成功、`enabled=false`、内存不回滚**（只 log）；成功 → `enabled=false`。
11. 自愈：`wipe_failed` 闩锁下 unlock 拒绝且 enabled=false；错误 MWK → 移除 bio、`KEY_INVALIDATED`、`delete_biometric` 恰好一次、删除尝试后再次 bump；插入变更（测试缝只 bump 代次）→ 删除未调用；failing store → 内存 false、文件仍带 bio、无回滚、仍 `KEY_INVALIDATED`；删除护栏在 persist 失败路径仍尝试删除。
12. status 各态：Absent/Locked/Unlocked 的 `biometricEnabled`；`change_password`/`enable_duress` 成功返回 ref、失败 bio 不动、成功 enabled=false。
13. wipe marker：marker+keystore 同时存在 → 拒绝解锁（INTERNAL）且 marker 保留；marker-only → 清 marker 后按 uninitialized 处理、允许 create；create 前先清 marker；擦除成功清 marker、失败保留。
14. 契约：`biometricEnabled` camelCase、版本仍 3；`bio_ops` 锁序（finish 不能插入 disable 的 phase 1/3 之间）。
15. 平台 A6（归平台线）：`enabled=true` + `KEY_INVALIDATED` → 删 alias 后重试成功；`enabled=true` + 取消/锁定 → 旧 wrap 与旧 alias 保留。

## 7. 设备验收（Android / iOS 壳，B1 接线后）

- 真机：启用指纹 → 增删指纹 → 解锁 → `BIOMETRIC_KEY_INVALIDATED` + `bio-invalidated` + enabled 清除 + 回密码 + 可重新启用。
- 模拟器：`adb emu finger touch` 覆盖成功/取消；连续失败 → `BIOMETRIC_LOCKOUT` 带 `retryAfterMs`。
- 系统已作废 key 时关闭 → 删除别名算成功、命令成功、enabled=false。
- 启用状态下改密码 → 命令成功、别名被删、enabled=false。
- 别名已删时 unwrap → 必须映射 `KEY_INVALIDATED`，不是 `UNAVAILABLE`。

iOS 壳（2026-12-09，设备 00008150-001C59A12EA3C01C，提交 9077d20）：

- 通过：软锁下 Face ID 解锁；用户取消（-128）；重复错脸后回落密码；设置开关关闭/重开（先删后建、非同步）；重开后软锁解锁。
- 未覆盖：Face ID 重录后的自愈；设备锁屏态下的 -25308。

## 8. 建议项（david）

- 常量具名并注明来源（已并入 1.1）。
- ref 固定稳定、不含用户信息（Android 单别名、iOS 固定 account；跨设备/多地址不共享）。
- Poisoned 互斥锁：现有实现 `into_inner` 恢复；「重载或 `INTERNAL`」列为待办，B1 不改（poison 只在持锁 panic 后出现，进程已处于异常态）。
- `apply_and_persist` 写失败会把内存 vault 变为锁定；壳侧按已锁定处理（需通知 Android/iOS）。
- 启动时「文件无 bio → best-effort 删 OS key」列为后续（孤儿清理），B1 不做。
- `BiometricTicket` 按值消费、后台丢弃；JVM/Tauri 副本残余写入威胁模型文档。
- B1 验收包含 Android 壳命令接线与错误映射（归 Android PM）。

## 9. 实现顺序

1. `crates/keel-core/src/keystore.rs`（含测试）。
2. `crates/keel-session/src/lib.rs`（含测试、marker）。
3. `crates/keel-contracts/src/vault.rs`、`packages/contracts/src/vault.ts`、`packages/ui/src/devCoreClient.ts`（同窗口）。
4. 文档：`docs/contract/v3-draft.md`（新增 2.13）、`docs/contract/ipc-matrix.md`（8/10/11 行状态）。

`cargo test` 由用户运行；每个写入范围完成后报项目经理。
