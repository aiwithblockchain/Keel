# B1 生物识别内核设计（v3）

> 状态：设计定稿。已并入 david 评审（2 项阻断、11 项应修、建议项）。
> 实现顺序：keel-core → keel-session → contracts/文档。每完成一个写入范围报项目经理。
> 契约不变：命令 24 条、事件 6 个、错误码 20 个、`CONTRACT_VERSION` 保持 3；唯一新增字段 `VaultStatus.biometricEnabled`。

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
    blob: Vec<u8>,      // 平台包裹后的 MWK 密文；Android 为 0x01||iv12||ct48 = 61B
}
```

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

### 1.3 v1 keystore 的两种形态

| 形态 | bio 段 | 加载结果 |
|---|---|---|
| 无 bio | 字段缺失 | `None` |
| 旧形态（理论不存在，B1 前无生产文件） | `{ alg, blob_ref }`，无 blob | 归一为 `None`，下次持久化清除 |
| 新形态 | `{ alg, blob_ref, blob }` | 启用 |

不升 `KEYSTORE_VERSION`；不写迁移代码，读取路径兼容两种旧形态即可。

### 1.4 `state_generation` 自增点（阻断 1）

独立的 `AtomicU64`（不挪用 `lock_generation`），**所有自增都在持有 vault 锁的临界区内**：

1. `apply_and_persist`：`store.replace` 成功后、返回前。
2. `persist`：`store.create` 成功后（覆盖 create / import）。
3. `lock_with_transition`：即使本来就已锁定也自增。
4. `consume_duress_wipe`：进入擦除时（成败都让在途票据失效）。
5. `enable_biometric_finish` 成功。
6. `disable_biometric`：验密通过后、**在 early-return（无 bio）之前**自增，取消在途 enable。
7. 自愈移除路径（不走 `apply_and_persist`，见 4.4）：移除成功后显式自增。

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
| `WrongPassword`（export_mwk / verify_password / disable 验密） | `AUTH_FAILED` |
| OS 凭据删除失败（disable / 清理） | 不映射；只 log，不回滚、不报错 |

平台错误（`CANCELLED` / `LOCKOUT`+`retryAfterMs` / `KEY_INVALIDATED` / `UNAVAILABLE`）由壳映射，内核不接触。

## 3. Session 编排

### 3.1 启用

- `enable_biometric_begin(password) -> Result<BiometricTicket, CommandError>`
  1. 锁外读 `SessionEnv::biometric()`：要求 `Available { strong: true }`，否则 `BIOMETRIC_UNAVAILABLE`（Android key 是 `AUTH_BIOMETRIC_STRONG`）。
  2. 锁内：已解锁、未初始化/销毁/duress 各自报错；`export_mwk_for_biometric`；记录代次。
- `enable_biometric_finish(ticket, blob_ref, blob) -> Result<VaultStatus, CommandError>`
  1. 锁内：仍解锁、代次一致（锁着 `VAULT_LOCKED`，仍解锁 `INVALID_INPUT`）。
  2. `apply_and_persist` 安装；写失败回滚，`INTERNAL`，仍为未启用。
  3. 旧 ref ≠ 新 ref 才删旧 OS 凭据（持久化成功后）；相同则不删。

平台 wrap 契约（写入正文，Android 已同步）：

- 同 ref 的 wrap **不得轮换或使现有 blob 失效**，直到新 blob 持久化成功。
- `enabled == true` 时先 wrap，仅 `KEY_INVALIDATED` 或别名不存在才删 alias 后重试一次；其他失败保留旧 wrap 与旧 alias，绝不先删有效 key。
- `enabled == false` 时 wrap 前可无条件清孤儿 alias（此时没有需要保护的现有 wrap）。

### 3.2 关闭（单调用，持久化先行）

`disable_biometric(password) -> Result<VaultStatus, CommandError>`

1. **锁内**：`verify_password`（失败 `AUTH_FAILED`）；`biometric_ref().map(str::to_owned)`；**自增 `state_generation`**（无 bio 也自增）。
   - 有 bio：`take_biometric_blob` + `apply_and_persist` 移除并落盘；写失败回滚、vault 会变锁定、返回 `INTERNAL`，bio 保持。
   - 无 bio：取 snapshot 后幂等返回成功（与 `media_ack` / `media_cancel` 一致）。
   - 释放 guard。
2. **锁外**：best-effort `delete_biometric(&owned)`。失败只 log，**不回滚、不报错、不返回 `INTERNAL`**。
3. 没有第三步。删除发生在持久化成功之后，重启/断电最差只留惰性孤儿 key（文件已无 blob，无法解锁）。

disable 的 OS 清理与 `change_password` / `enable_duress` 同一口径：主操作成功即返回成功，别名不存在/已作废算删除成功。

### 3.3 解锁与自愈

`unlock_biometric(mwk: Zeroizing<Vec<u8>>) -> Result<VaultStatus, CommandError>`

1. 继承 `wipe_failed` 闩锁：闩锁期间 `unlock_biometric` 直接 `INTERNAL`；`biometric_blob` 返回 `None`，`biometric_enabled()` 返回 false，`VaultStatus.biometricEnabled` 同步为 false，壳的软锁 gate 自然关闭，UI 不提供生物入口。
2. 锁内 `unlock_with_mwk`：
   - `Unlocked` → status。
   - `InvalidBiometric` → 捕获 `(ref: String, generation: u64)`，带出。
   - 结构错误 → `INTERNAL`，不删 bio。
3. 自愈（**david 版**，不走 `apply_and_persist`）：
   - 重锁、`ensure_loaded`，分支：
     1. Absent（并发 duress 擦除）→ 直接返回 `BIOMETRIC_KEY_INVALIDATED`，不 take、不 panic、不 INTERNAL。
     2. Ready 且 `state_generation != captured` → 跳过移除，按当前状态返回 `BIOMETRIC_KEY_INVALIDATED`。
     3. Ready 且代次一致、`biometric_ref() == captured_ref` → 在临界区内直接把内存 bio 置 `None`，记 `after_removal = state_generation`（显式自增后读取），然后尝试 `to_bytes + store.replace`：
        - 成功：清盘完成。
        - 失败：**不回滚内存**（不得用 `apply_and_persist`，其失败会 `from_bytes` 恢复旧 bio 并锁库）；status 显示 false，仍返回 `BIOMETRIC_KEY_INVALIDATED`；后续任意成功持久化清盘。**窗口**：重启前旧文件仍带 bio，但对应 OS key 已被删/失效，`unlock_biometric` 会再次失败并自愈；密码解锁不受影响。
     4. Ready 但无 bio 或 ref 已不同 → 跳过移除。
   - 锁外：仅当移除成功且当前 `state_generation == after_removal` 时 best-effort `delete_biometric(ref)`；不一致跳过（宁可留惰性孤儿，不误删新 key）。删除失败不影响主结果。
4. 主结果恒为 `BIOMETRIC_KEY_INVALIDATED`；自愈失败不改错误码。

`discard_biometric()`（平台 unwrap 报 `KEY_INVALIDATED` 时壳调用）：同 3.3 的自愈移除，无密码；Absent 分支不 take；写失败语义相同。

### 3.4 擦除跨重启 fail-closed（wipe marker）

`consume_duress_wipe`：

1. 进入时自增 `state_generation`，并写 marker `<keystore>.wipe-pending`（`create_new` + fsync；已存在视为已写）。
2. 执行 bio 删除与 `store.wipe`。
3. 都成功 → 删除 marker；任一失败 → 保留 marker，`wipe_failed = true`，返回 `INTERNAL`。

加载路径：

- `ensure_loaded` 发现 marker → 视为 `Absent`（不读 keystore，解锁返回 `VAULT_UNINITIALIZED`），status 为 uninitialized。
- `create` / `import` 发现 marker：先重试 `store.wipe()`，成功则删 marker 后继续；失败则 `INVALID_INPUT`/`INTERNAL` 拒绝（fail-closed，不覆盖旧文件）。
- 成功 wipe 与成功 create 都清除 marker。

marker 只含空内容或固定字符串，不含秘密；放在 keystore 同目录。

### 3.5 软锁 gate

`biometric_enabled(&self) -> bool`：`wipe_failed` 期间返回 false；否则 `has_biometric()`。

壳侧 gate = `biometricEnabled && availability == Available && strong`；读取失败回落 false，硬锁不受影响。disable 成功后壳清 `soft_locked` 并抑制 `core_init` 重放。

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

- 返回 Non-None 时必须删对应 OS 凭据；别名不存在/已作废算成功。
- 真实删除失败：只 log，**不发事件、不回滚、不报主操作失败**；UI 靠返回的 `enabled=false` 刷新。
- `bio-invalidated` 的唯一触发点：平台 `unwrap` 抛 `KEY_INVALIDATED`。

## 5. 契约

- `VaultStatus` / `VaultSnapshot` 增 `biometric_enabled: bool`；Rust `#[serde(default)]`，TS `biometricEnabled?: boolean`（缺失按 false）。
- 语义：**文件里有 bio wrap**，不是「当前可用」；可用性仍看 `biometric` / `strongBiometric`。
- 不挪用 `hasPattern`。不升 `CONTRACT_VERSION`；`contract_version_is_current` 与 24/6/20 计数断言不改，只改 `vault_status_uses_camel_case` / `core_init_response_uses_camel_case` 的精确 JSON。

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
8. 同 ref 不删旧 key；ref 变化且删除失败 → 主操作仍成功、旧 key 保留惰性孤儿。
9. disable：无 bio 幂等成功且自增代次；OS 删除失败 → 命令成功、bio 已移除、仅 log 残留 alias；写盘失败 → `INTERNAL` 且 bio 保持（回滚）。
10. 自愈：`wipe_failed` 闩锁下 unlock 拒绝且 enabled=false；错误 MWK → 移除 bio、`KEY_INVALIDATED`；自愈移除成功后 `delete_biometric` 恰好调用一次（防 `G_after` 自挡）；插入变更（测试缝只 bump 代次）→ 删除未调用、结果仍 `KEY_INVALIDATED`；failing store → 内存 false、文件仍带 bio、无回滚。
11. status 各态：Absent/Locked/Unlocked 的 `biometricEnabled`；`change_password`/`enable_duress` 成功返回 ref、失败 bio 不动、成功 enabled=false。
12. wipe marker：擦除失败 → 重启后加载为 uninitialized、密码/生物均不可解锁；create/import 先重试擦除；擦除与 create 成功清 marker。
13. 契约：`biometricEnabled` camelCase、版本仍 3。

## 7. 设备验收（Android 壳，B1 接线后）

- 真机：启用指纹 → 增删指纹 → 解锁 → `BIOMETRIC_KEY_INVALIDATED` + `bio-invalidated` + enabled 清除 + 回密码 + 可重新启用。
- 模拟器：`adb emu finger touch` 覆盖成功/取消；连续失败 → `BIOMETRIC_LOCKOUT` 带 `retryAfterMs`。
- 系统已作废 key 时关闭 → 删除别名算成功、命令成功、enabled=false。
- 启用状态下改密码 → 命令成功、别名被删、enabled=false。
- 别名已删时 unwrap → 必须映射 `KEY_INVALIDATED`，不是 `UNAVAILABLE`。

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
