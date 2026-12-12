# rustls-platform-verifier Android AAR（内置副本）

Rust 侧的 `rustls-platform-verifier` crate 在 Android 上需要一个 JVM 运行组件；
上游把它发布为 Maven 归档，而不是 crates.io 包。本目录是该归档的**逐字节副本**，
供离线/受限网络构建使用。

## 坐标与版本

- `org.rustls:rustls-platform-verifier:0.2.0`
- 版本必须与 `../Cargo.lock` 中 `rustls-platform-verifier-android` 的版本一致；
  `build.gradle.kts` 的 `RustlsVerifierVersion` 会读取 lockfile 并注入到无版本依赖上。

## 来源

- 上游 README 指定的发布归档：
  `https://github.com/rustls/rustls-platform-verifier/raw/maven-archive/android-release-support/maven/org/rustls/rustls-platform-verifier/0.2.0/`
- 分支 `maven-archive` 提交：`1aa691352a5e0c215210dfc9a3c2f2078639dc91`（2026-09-18）
- 下载日期：2026-12-11
- 获取方式：本机访问 `raw.githubusercontent.com` 与 jsDelivr 均超时/重置，改用
  GitHub Contents API（`api.github.com/.../contents/...?ref=maven-archive`，
  `Accept: application/vnd.github.raw`）取回原始字节；未解压任何第三方压缩包。

## 校验和

| 文件 | sha256 | 上游发布 sha1 |
|---|---|---|
| `rustls-platform-verifier-0.2.0.aar` | `aa021794230fbc2f0be355999e2cf67398dd563de066a2e17001ffbd0b69101b` | `28b6b316c2749a7c94b4d19061f12c64759a0e27` |
| `rustls-platform-verifier-0.2.0.pom` | `78dcb69a1a20e91e72017de9a67104bba1874a7ecc8e6dcdfb2fe1a85de6b362` | `dddf73207ac799537f9a47153ef0b953141dd140` |

两个 `*.sha1` 文件是上游归档原样携带的校验文件（其自身 sha256 见仓库提交记录）。
本地文件与上表 sha1 已逐字核对一致。

## 许可证

上游仓库 `rustls/rustls-platform-verifier` 使用 **Apache-2.0**。AAR/POM 内部不含
license/notice 文件；再分发时请保留本说明。

## 升级步骤

1. 在 `../Cargo.lock` 中确认新的 `rustls-platform-verifier-android` 版本 V。
2. 从上游归档下载同版本 `rustls-platform-verifier-V.aar`、`.pom` 及两个 `.sha1`，
   放入 `org/rustls/rustls-platform-verifier/V/`。
3. 用上游 `.sha1` 校验 AAR 与 POM，并把新的 sha256 补进本表。
4. 把 `app/src/main/res/xml/network_security_config.xml` 同步为新 AAR 内
   `res/xml/network_security_config.xml` 的逐字节副本，并确认两者 sha256 相同
   （`check-android.sh --static` 会断言，不一致即失败）：

   ```sh
   unzip -p org/rustls/rustls-platform-verifier/V/rustls-platform-verifier-V.aar \
     res/xml/network_security_config.xml | shasum -a 256
   shasum -a 256 app/src/main/res/xml/network_security_config.xml
   ```

5. 更新本文件的版本、提交号与下载日期。
6. 旧版本目录可删除；Gradle 以 Cargo.lock 为准，不会引用未被锁定的版本。

> **注意**：升级 AAR 时必须同步重新拷贝 main 版 `network_security_config.xml`。
> 若因本地需求**有意**修改了 main 配置，必须显式更新 `check-android.sh` 中的 sha256
> 断言（或在本文件记录原因与差异），不要让下一个人把它当成误报而删掉断言。

## Gradle 解析顺序

`build.gradle.kts` 中本目录注册在 `google()`/`mavenCentral()` 之前，上游归档 URL
保留为后备（用于未内置的版本）。本目录只放这些文件，不要放其他产物。

## 重新生成 gen/android 之后

若有人重跑 `tauri android init` 覆盖了 `gen/android`，必须：

1. 重跑 `bash client/android/scripts/check-android.sh --static`，任何一条失败都说明
   注入点被模板覆盖；
2. 复查四处手工改动仍在：
   - `build.gradle.kts`：本地仓库 + `RustlsVerifierVersion` + 版本解析规则；
   - `app/build.gradle.kts`：无版本 `org.rustls:rustls-platform-verifier` 依赖；
   - `app/proguard-rules.pro`：`org.rustls.platformverifier.**` 的 keep 规则；
   - `app/src/main|debug/res/xml/network_security_config.xml`（含 main 与 AAR 同名
     资源 sha256 一致；debug 版 = main 原版 + 仅 loopback 的放行块）。

