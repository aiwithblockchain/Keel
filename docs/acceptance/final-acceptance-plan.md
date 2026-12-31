# Keel 最终验收计划与分工

> 状态：**本轮（§1.2 本版本 15 类改动）已由用户确认并放行执行（2026-12-16）**——用户原话：「先运行门禁，再让 Android 上真机」「Android 真机和 iOS 模拟器可以同时进行，现在可以让 iOS PM 和 Android PM 分别安装模拟器和真机构建包，然后把你的验收计划说清楚，让他们开始执行验收」。设备停令已由用户本人解除；§11 其余开口项不影响本轮按 §1.2 范围执行。
> 起草：2026-12-16｜版本 v1（草稿）
> 权威来源：`docs/product/requirements.md`、`docs/tech/requirements.md`、`docs/design/ui.md`、`_meta/ui-redesign-20261215/scan-spec.md`、`scan-interaction.md`、`docs/contract/*`（契约 v13／命令 67／事件 14／错误码 24／WS 关闭码 10；文件历史草稿仍保留 v12 快照）。
> 与代码或规格冲突时以规格为准；本文只写"验什么、怎么验、谁验、怎么算过、留什么证据"，不写实现方案、不排日历。

---

## 1. 目的、范围与不做的部分

### 1.1 目的

在进入对外发布前，用一轮统一的验收确认：iOS 与 Android 两端、共享 UI 与内核、Cloudflare 服务端在**真实设备与真实网络上**的行为符合已定稿的规格；已知差异有明确记录、有归属、有是否影响放行的结论。

### 1.2 本轮范围

**只验本版本改动**：自上轮设备验收（2026-12-15 结项）以来发生的所有用户可见改动。基线提交见下表；不在表内的老功能本轮不重验。

| 功能 | 提交 | 本轮验的条目 | 设备口径 |
|---|---|---|---|
| 扫码 E3 Android：相机、ZXing 识码、权限三态、连续扫/超时/手电筒 | `458c676` `7c1b2dc` `521df5d` | SCAN-A-02..16、A-20、A-24、A-28 | 真机 `R3CRB0JSJPZ` |
| 扫码 E3 iOS：相机、覆盖层、看门狗、取景框几何 | `7403850` `d4e07e9` | SCAN-I-01..10 + SCAN-A 基线 | 模拟器 + 真机 |
| 扫码结果与 `address_validate` 收敛 | `95d1d70` | SCAN-A-08/09/10/11、EXP-05、EXP-06 | 真机（真实二维码） |
| 设备日志通道与事件词表 | `7c1b2dc` `d4e07e9` `cd2cbee` `77cb9fa` | UI-05、UI-06、SEC-10 | 真机 |
| 导出安全屏 + 剪贴板条件清空 | `2994cea` `93aa1ee` | EXP-01、EXP-04、EXP-07 | 真机 |
| 账号页真实地址二维码 | `296f528` | EXP-03、EXP-05 | 真机（另一台扫） |
| 锁档位分钟制三档 | `7becc5f` | SEC-04 | 真机 |
| 硬锁 epoch 失配 → `VAULT_LOCKED`、队列自愈 | `42a49b8` | MSG-09 | 真机（发送中锁屏） |
| 设置页五组 IA、改密页整页化 | `e2cb39e` `4f7f45a` `d31a1a7` | SET-01、SET-06 | 模拟器/真机 |
| 关于页 appBuild 显示 | `d19cb37` `875c5d2` | SET-05 | 真机 |
| iOS 回前台遮罩 | `88ff367` | SEC-09 | 真机 |
| 录音状态机修复 F1/R1/F3 | `307b9e3` | MED-04 | 真机（麦克风） |
| 会员两档订阅 UI | `0c0d658` | MEM-01..03 | 模拟器 |
| FaceID / 指纹 | — | SEC-05 | 真机，从未验证 |
| 推送权限、iOS 无线数据 | — | NET-03、NET-05、NET-07 | 真机 |

支撑性检查（不占设备、只跑命令）：P-01~P-15 门禁、UI-01~03、契约检查。服务端仅在部署有变更时做 SRV-04/05 烟测。

### 1.3 明确不在本轮

| 项目 | 原因 |
|---|---|
| 桌面端客户端 | 仓库内无 `client/desktop`；共享 UI 可编译到桌面，但本轮无交付物 |
| 会员 / IAP 购买流程 | 代码未实现（`requirements.md` §10.9、§10.15 第 9 行），归独立工作流 |
| 群聊（MLS，阶段二） | 未开始 |
| 运营后台、SLA、客服响应 | 属运营，非客户端功能 |
| 隐私政策、Data safety、IARC、网页删除入口 | 属法务/运营材料，走商店提审清单 |
| 相册选图识别二维码、从图片解码 | 扫码规格 §八 明确不做 |
| 桌面端扫码、全局深链处理 | 扫码规格 §八 明确不做 |
| 代码实现方案与重构 | 本文不是实现计划；验收中发现的问题按第 7 节分级后另行派工 |
| 首启昵称必填 / 空名回退短地址 | 2026-12-16 设计定稿并由 Steven 线落码（自 0.3.2 起进包），本轮 0.3.1 验收按原「昵称可空」行为，ONB-01/ONB-06 不判该项；该批验收归下一轮 |

---

## 2. 前置门禁（全部通过才允许开始第 3 节）

| 编号 | 门禁 | 判定标准 | 责任人 |
|---|---|---|---|
| P-01 | 产物新鲜度 | 安装包 mtime 晚于该平台最后一次代码改动；`strings`/解包抽查至少一项本次改动特征 | 平台 PM |
| P-02 | Android 版本号 | `aapt dump badging` 的 `versionName`/`versionCode` 与 Tauri 派生一致（minor×1000，如 0.2.x → 2xxx） | Android PM |
| P-03 | iOS 构建号 | `CFBundleVersion` = `yyMMddHHmm`（UTC），与 `ios-build-number.sh` 一致 | iOS PM |
| P-04 | 包来源与环境 | 外发/商店包必须是 `release` 且连生产地址；`debug` 只连预发，禁止外发。**设备验收包按历次做法用 debug APK**（验收脚本经 CDP + `KEEL_TEST_PASSWORD` 注入建库/解锁，release 关闭 WebView 调试无法自动化）；仅 release 专属现象（如 `scan.stop result=gate_timeout` 日志）另行用 release 包取证，并在报告注明包身份（debug/release、versionName/versionCode、sha256） | 平台 PM |
| P-05 | 零 GMS 审计（两层） | `bash scripts/check-android.sh` 通过，且 Gradle 依赖审计（`releaseRuntimeClasspath`）解析结果无 `gms`/`play-services`/`mlkit`；审计默认开启，release 路径强制 | Android PM |
| P-06 | iOS 用途说明 | `ios-plist-usage-check.sh` 对归档产物通过（相机、麦克风两条非空）；归档仅 release | iOS PM |
| P-07 | 契约一致性 | `npm run check:contracts -w @keel/contracts` 输出 `version 13, 67 commands`，事件 14、错误码 24、WS 关闭码 10（v13 拉黑改造实现前当前构建仍为 version 12／错误码 23；以实际实现版本为准，验收时须与包内契约一致） | 主 PM |
| P-08 | 构建期测试 | 两端 typecheck、单测、宿主 `cargo test`、目标侧 check 全绿（见 6.1）；由各平台 PM 自行执行 | 平台 PM |
| P-09 | 设备矩阵与归属 | 每台设备写明 serial/UDID、系统版本、执行者；同一设备同一时刻只有一个执行者（`flock`） | 平台 PM |
| P-10 | 账号与数据口径 | 开发期数据可直接清空重来；破坏性操作仍需用户本人确认 | 主 PM |
| P-11 | 口令卫生 | 口令只经 UI 或 env 注入；禁 `adb input`、禁 logcat、禁写证据文件与脚本；外泄立即停手 | 全体 |
| P-12 | 地址与域名 | 地址从设备/数据库程序化读取并附 bech32m 校验，禁手抄；域名与派生主机名从 Cloudflare zone 程序化读取，禁手打 | 全体 |
| P-13 | 资源上限 | 编译/测试命令最多 4 核（`cargo -j 4`、`--test-threads=4`、`gradle --max-workers=4`、`xcodebuild -jobs 4`），串行执行不并发 | 平台 PM |
| P-14 | 最终验证包构建 | Android APK/AAB 与 iOS 归档包的最终验证版构建，须经主 PM 批准后由 `alice · 命令` 执行，平台 PM 不得自建；报告需附构建提交 hash、产物路径、大小与 `sha256`。**构建前必须 clean**（Gradle `:app:clean` / `xcodebuild clean`），避免 `jniLibs` 或旧产物残留混入多 ABI；产物需用 `unzip -l` 核 ABI 清单。**每次出安装包前修订号 +1**（0.3.0 → 0.3.1 → …），major/minor 只由用户指定 | 主 PM → alice |

---

## 3. 验收项表（按功能域）

> 判定列在验收时填写：PASS / FAIL / 不可测（附原因）。
> 「执行人」用第 5 节的角色简称；同一轮具体人选由平台 PM 派定。

### 3.1 引导与账号

| 编号 | 检查项 | 前置 | 步骤要点 | 期望结果 | 证据 | 执行人 |
|---|---|---|---|---|---|---|
| ONB-01 | 首启四步 | 全新安装 | 条款 → 创建/导入 → 设置本地密码 → 进入 | 步骤可回退、无空白页；17+ 提示不自述年龄 | 截图 ×4（无口令画面） | iOS 真机 / Android 真机 |
| ONB-02 | 条款记录 | ONB-01 完成 | 查本地条款接受记录 | 有记录且版本号正确 | 数据库查询输出 | 平台 PM |
| ONB-03 | 导入助记词 | 全新安装 | 粘贴固定测试向量助记词 → 设密码 → 进入 | 地址与测试向量一致（程序化比对） | 地址 + bech32m 校验输出 | 平台 PM |
| ONB-04 | 引导期零网络 | 全新安装、飞行模式 | 走完引导 | 不请求网络、不弹权限 | 抓包/网络日志为空 | 平台 PM |
| ONB-05 | 账号页地址展示 | 已登录 | 打开账号页 | 地址完整、大写 `KL1` 前缀、可复制 | 界面截图 + 程序化读取值 | iOS / Android |
| ONB-06 | 昵称与预置头像 | 已登录 | 改昵称、选预置头像 → 发送消息 | 昵称随消息携带；头像立即生效；无需审核 | 双端截图 + 对端可见性 | iOS + Android |

### 3.2 锁与安全

| 编号 | 检查项 | 前置 | 步骤要点 | 期望结果 | 证据 | 执行人 |
|---|---|---|---|---|---|---|
| SEC-01 | 冷启动锁 | 已设密码，杀进程 | 冷启动 | 先锁屏、密码正确后直达 Chats（无 Sign in 卡） | 录屏/截图 | iOS 模拟器 / Android 真机 |
| SEC-02 | 息屏超时锁 | 已设密码 | 息屏超时后回前台 | 触发锁屏；计时从息屏起算 | 计时对照表 | 平台 PM |
| SEC-03 | 软锁（仅生物识别开时） | 开启生物识别 | 触发软锁 → 解锁 | 软锁出现、解锁后停在原页面 | 录屏 | 真机 |
| SEC-04 | 硬锁三档 | 分别设 15m/1h/4h | 触发硬锁 → 解锁 | 硬锁后 tab 栈重置回 Chats；三档时长与设置一致 | 计时对照 + 截图 | 真机 |
| SEC-05 | 生物识别 | 真机、已录入指纹/Face ID | 开启 → 解锁 → 关闭 | 开启后可解锁；关闭后只用密码；失败可回退密码 | 录屏 | iOS 真机 / Android 真机 |
| SEC-06 | 助记词预览截图阻断 | 进入助记词预览 | 尝试截图/录屏 | 截图为空/黑（iOS 录屏阻断、Android `FLAG_SECURE`）；预览期全程保持 | 截图产物 | 真机 |
| SEC-07 | 密码页截图阻断 | 锁屏页 | 尝试截图 | 同上 | 截图产物 | 真机 |
| SEC-08 | 扫码页截图 | 进入扫码页 | 尝试截图 | **允许正常画面**（已裁定：只有助记词/密码页要求黑屏） | 截图产物 | 真机 |
| SEC-09 | 后台遮罩（iOS） | iOS 真机 | 切后台 → 应用切换器 | 显示遮罩、内容不可见；录屏同样被阻断 | 录屏 | iOS 真机 |
| SEC-10 | 敏感内容不落日志 | 全程 | 抓 logcat / oslog | 无明文助记词、密码、地址、扫码内容 | 日志片段（脱敏） | 平台 PM |

### 3.3 会话与消息

| 编号 | 检查项 | 前置 | 步骤要点 | 期望结果 | 证据 | 执行人 |
|---|---|---|---|---|---|---|
| MSG-01 | 一对一文字收发 | 双端在线 | A 发文字 → B 收 | B 显示与 A 一致；无重复、无乱序 | 双端截图 | iOS + Android |
| MSG-02 | 乐观气泡与异步发送 | 弱网 | 连发 5 条 | 立即出现发送中；不阻塞下一条；网络恢复后全部送达 | 录屏 | 双端 |
| MSG-03 | 发送失败与重发 | 断网 | 发送 → 恢复网络 → 重发 | 失败有本地提示；重发只产生一条消息 | 双端截图 + 消息计数 | 双端 |
| MSG-04 | 断网重连 | 在线 | 断网 30s → 恢复 | 单位数秒内自动重连；期间发送进队列；恢复后队列自动发送 | 日志时间戳 | 平台 PM |
| MSG-05 | 消息去重 | 在线 | 断网重连后检查 | 无重复消息 | 消息列表 | 平台 PM |
| MSG-06 | 限流提示 | 受控触发 429 | 连续请求 | 出现横幅与倒计时；无自动重试风暴 | 截图 + 服务端 count | iOS / Android |
| MSG-07 | 黑名单/举报拦截 | 已拉黑对方 | 对方发来消息请求/会话内发送 | 拉黑期间双向发送均被拒（`403 blocked`），不出现会话、不推送；被拉黑方明确看到 blocked 提示（详见文末 BLK-01/BLK-03）；被举报地址仍按 REL-06 | 双端检查 | 双端 |
| MSG-08 | 已读/回执（若已实现） | — | — | 以规格为准；未实现则记「不在范围」 | — | 平台 PM |
| MSG-09 | 锁打断在途发送 | 硬锁 | 发送中硬锁 | 文本留失败气泡可重试；媒体语义按第 10 节已知差异记录 | 录屏 + 消息状态 | 双端 |
| MSG-10 | 登出不清数据 | 已登录 | 登出 → 再解锁 | 本地数据保留、会话可见 | 截图 | 双端 |

### 3.4 媒体

| 编号 | 检查项 | 前置 | 步骤要点 | 期望结果 | 证据 | 执行人 |
|---|---|---|---|---|---|---|
| MED-01 | 图片发送 | 相册有合成测试图 | 选 1 张发送 | 归一化到 1600×1600 后发送；对端可看 | 双端截图 + 原图尺寸记录 | 双端 |
| MED-02 | 多图选择 | 相册有 ≥5 张 | 多选发送 | 并发上传 ≤2；全部成功 | 上传日志 | 双端 |
| MED-03 | 格式与上限 | 准备 JPEG/PNG/WebP 与超 10MB 图 | 逐张发送 | 允许格式发送；超限按归一化后口径处理（允许发送） | 结果表 | 双端 |
| MED-04 | 语音录制与发送 | 麦克风权限 | 录 5s 发送 | M4A/AAC；对端可播放 | 双端录屏 | 双端 |
| MED-05 | 媒体失败重试 | 断网 | 发送图片 → 断网 | 进等待/失败态，可手动重试；不丢文件 | 双端截图 | 双端 |
| MED-06 | 媒体遇锁 | 锁屏 | 下载中锁屏 | 进 `failed` + 手动 Retry（已知差异，见 §10） | 截图 | 双端 |
| MED-07 | 加密落盘 | 已收媒体 | 查本地文件 | 密文存储，无明文可读 | `file`/`strings` 抽查 | 平台 PM |
| MED-08 | 助记词/密码界面不截图 | 同 SEC-06/07 | — | 合成测试图以外的界面不做截图证据 | 流程检查 | 全体 |

### 3.5 通讯录、举报与拉黑

| 编号 | 检查项 | 前置 | 步骤要点 | 期望结果 | 证据 | 执行人 |
|---|---|---|---|---|---|---|
| REL-01 | 添加好友 | 双方在线 | 搜索地址 → 发请求 → 对方接受 | 请求送达；接受后进入会话 | 双端截图 | 双端 |
| REL-02 | 请求不可取消（首条） | 已发请求 | 尝试取消 | 无取消入口（已定：首条请求不可取消） | 截图 | 双端 |
| REL-03 | 备注仅本地 | 有联系人 | 设备注 | 仅本机生效、不同步 | 双端对照 | 双端 |
| REL-04 | 举报：分类即提交 | 有会话 | 选分类 → 提交 | 提交成功并显示回执；分类可以是唯一必填 | 截图 + 服务端记录 | 双端 |
| REL-05 | 举报：自愿附明文 | 有会话 | 不附明文提交 | 服务端无明文（`0015` 已删列） | DB 查询 | Cloudflare PM |
| REL-06 | 地址级封禁 | 受控 | 举报达到阈值 | 中继侧拦截该地址消息请求 | 服务端日志 | Cloudflare PM |
| REL-07 | 拉黑与解除（v4 待实现） | 有联系人 | 拉黑 → 被拉黑方发送 → 解除 → 再发送/重新发起 | 旧冷却口径已废止；按 v4 执行，步骤与期望见文末「拉黑/解除拉黑 v4 验收项」（BLK-01..BLK-11，待实现后执行） | 双端截图/录屏 | 双端 |
| REL-08 | 内容过滤（v1 最小集） | 受控 | 发含过滤词与 `bit.ly` 的消息 | 消息请求被拦；已存在会话不受影响 | 服务端日志 | Cloudflare PM |

### 3.6 设置页

| 编号 | 检查项 | 前置 | 步骤要点 | 期望结果 | 证据 | 执行人 |
|---|---|---|---|---|---|---|
| SET-01 | 五组结构 | 已登录 | 逐组进入 | 组、行、跳转与 `docs/design/ui.md` 一致；无死按钮 | 截图 ×5 | 双端 |
| SET-02 | 权限中心 | 已登录 | 进入相机/麦克风/通知等行 | 跳系统设置；返回后状态刷新 | 录屏 | 双端 |
| SET-03 | 存储与缓存清理 | 有缓存 | 清理 → 复查 | 只清可再生产物；已收媒体与消息保留 | 清理前后对比 | 双端 |
| SET-04 | 账号删除 | 测试账号 | 删除 → 选本地/联网 | 本地擦除；联网路径可选；签名先于擦除 | 录屏 + 服务端记录 | 双端 + Cloudflare |
| SET-05 | 关于与条款入口 | 已登录 | 打开关于 | 产品边界、支持链接、举报邮箱正确（`keel.dessage.org/support/`、`omniwin@dessage.org`） | 截图 | 双端 |
| SET-06 | 修改密码整页 | 已登录 | 进入修改密码 → 两次不一致 → 取消/返回 | 整页展示（非弹层）；错误行按设计位于动作区上方；Cancel 与系统返回等价、丢弃输入；离开页面清空三个字段（ui.md §6.2） | 录屏 | 双端 |
| SET-07 | 删号恢复防自毁误擦（2026-12-23 v12） | 测试账号已发起删号并停在恢复/锁定页（分别覆盖 4409 gate 与无 4409 gate 冷启动锁定） | 在删除恢复锁定页依次输入自毁密码、错误密码（无 gate 锁定由 `account_delete` 验密；4409 锁定经 `account_delete_unlock` 验密；已解锁态无论有无 4409 均由 `account_delete` 内 `verify_delete_password` 直接验密），再输入正常密码：无 gate 经 `VAULT_LOCKED → account_delete_unlock → networkEnable` 打开网络门后重试删除；4409 gate 经 `account_delete_unlock` 后 Direct 提交 | 自毁/错密码均 `AUTH_FAILED`，不擦除、不锁定、不写 wipe/删除 marker、keystore/删除会话仍在；正常密码解锁后 `account_delete` 可继续并完成（无 gate 网络门在解锁后由 UI 显式打开，4409 不依赖网络门）；无自毁擦除/onboarding 误跳 | 录屏 + 状态/文件记录 | 双端 |

### 3.7 导入导出

| 编号 | 检查项 | 前置 | 步骤要点 | 期望结果 | 证据 | 执行人 |
|---|---|---|---|---|---|---|
| EXP-01 | 助记词导出 | 已登录 | Account → DANGER ZONE → 导出恢复短语 → 密码验证 → 预览 | 密码再次验证后展示整页预览（顶部警示条、词网格、60s 自动隐藏、Copy 可选非阻断不改变抄写确认流程、Done 离开清空剪贴板）；预览期截图阻断保持（iOS 录屏/投屏时罩黑；硬件/宿主截图 iOS 无法拦截，模拟器截图不判 FAIL）；不落盘 | 录屏 | 真机 |
| EXP-02 | 助记词导入回环 | 新库 | 用 EXP-01 导出的助记词导入 | 地址与导出方一致（程序化比对） | 地址 + 校验 | 平台 PM |
| EXP-03 | 账号页二维码 | 已登录 | 打开二维码 | 180pt 显示、内容为地址本身；校验可解 | 截图 + 解码结果 | 双端 |
| EXP-04 | 导出安全屏 | 已登录 | Account → DANGER ZONE → 导出恢复短语 → 密码验证 → 预览 | 安全提示文案正确；按钮不落进 home indicator 手势带（iOS） | 截图 | iOS + Android |
| EXP-05 | 二维码与扫码联调 | E3 完成 | 扫 E1 同一个码 | 识别成功、地址大写回填 | 双端录屏 | iOS + Android |
| EXP-06 | 地址校验 | 任意 | 粘贴缺位/改位地址 | 提示无效；不进入添加流程 | 截图 | 双端 |
| EXP-07 | 导出后剪贴板清空 | 已登录 | 复制助记词后离开预览、后台再回前 | 剪贴板仍是本次复制内容时被清空；用户已复制别的内容则不动 | 录屏 + 剪贴板实测 | 真机 |

### 3.8 网络与错误提示

| 编号 | 检查项 | 前置 | 步骤要点 | 期望结果 | 证据 | 执行人 |
|---|---|---|---|---|---|---|
| NET-01 | 断网状态提示 | 在线 | 断网 | 单一红色提示条；不弹多张卡 | 截图 | 双端 |
| NET-02 | 下拉重连 | 断网 | 下拉 | 出现「正在重连…」；成功后恢复 | 录屏 | 双端 |
| NET-03 | 网络权限未开（iOS 无线数据） | iOS 真机 | 关闭无线数据 | 明确提示；开启后恢复 | 截图 | iOS 真机 |
| NET-04 | 错误码落地 | 受控 | 触发 400 类错误 | 21+ 错误码按契约映射，UI 有可读文案 | 错误码对照表 | 平台 PM |
| NET-05 | 推送到达（FCM/APNs） | 后台 | 收消息 | 收到通知（通用文案）；点击后解锁且列表就绪开始 8s 查询窗口：窗口内结算且本地有效 accepted → 立即直达发送者会话并定位，blocked → 立即打开会话显示 blocked 提示；严格空 plain-object `{}` 本地未命中（含本地尚未同步的竞态）窗口内退避重试（`[250,500,1000,1500,2000,2000]`ms，单次查询超时 `min(5s, 窗口剩余)`），`message-received` 匹配 pending `messageId` 立即重试；requested/rejected/none/非法地址/缺字段（非精确 `{}`）/未知 relation/异常/超时立即回退；到达时 `now >= deadline` 或窗口到期后到达的任何结果（含 accepted/blocked/miss）回退 Chats 根并刷新；TTL 10 分钟不变，无新 IPC/事件/版本 | 录屏 | 真机 |
| NET-06 | 推送不含明文 | 后台 | 抓通知内容 | 不含消息正文 | 截图 | 平台 PM |
| NET-07 | 通知权限首授权 | 首次安装 | 完整走完创建/导入引导，进入空聊天列表触发统一检查；Android 13+（SDK 33）与 iOS 分别覆盖允许与拒绝路径 | 引导期零权限框；进入 Chats 后统一检查 `probe1`（成功或失败）→ `notify`：仅通知权限未询问且可请求时直接自动弹系统通知权限框（D31 门控），不先展示应用内强推荐层/自绘说明页/权限列表页；已允许/已拒绝/受限/不可请求静默跳过；Android < 33 无运行时权限、不弹窗；拒绝后不阻塞使用，Settings → App permissions 通知行显示未开启并可去系统设置（Open Settings），冷却/弱提示按 §1.6；统一检查完成后聊天列表不立即补弹强/弱提示 | 录屏 | 真机 |
| NET-08 | 已送达通知清除（2026-12-23） | 后台产生多条本 App 通知 | 多条通知到达后进入 App 并解锁+门禁通过；分别覆盖冷启动未解锁/锁屏/引导期/门关、ready 持续期间新到通知、后台/锁定/软锁/invalidation/擦除/duress/登出后重新 ready（双端成功登出均 reset/rearm）、点击通知进入与点开会话 | ready 的 false→true 上升沿清全部本 App 已送达通知（Android `NotificationManager.cancelAll()` / iOS `removeAllDeliveredNotifications()`）；冷启动未解锁、锁屏、引导期、门关、TermsGate/删除门控、软锁均不清；ready 持续期间新到通知不被清；前述 reset 后重新布防，下次 ready 上升沿再清（Android 成功登出 reset；iOS 成功登出在 `finish_successful_logout` 调 `scanner::lock_vault()`（扫描器锁）并在 marker 清理成功时 rearm，完整 UI 登出随后经 `vault_lock(manual)`→`lock_with_reason` 锁定 vault 并再次 rearm，ready 回落，下次 ready 上升沿清；登出清理失败保持 fail-closed）；点通知进入导致 ready 上升沿时清全部本 App 通知，但该点击的 `messageId` 仍按 NET-05 消费；单纯点开会话/读消息不额外清通知；不触碰其它 App、无 badge/角标、无新 IPC/事件/错误码、不崩溃 | 录屏（通知栏前后对比）+ 日志脱敏检查 | 真机 |

### 3.9 共享 UI、契约与回归

| 编号 | 检查项 | 前置 | 步骤要点 | 期望结果 | 证据 | 执行人 |
|---|---|---|---|---|---|---|
| UI-01 | 全量单测 | — | `npm test -w @keel/ui` | 全绿（当前约 743 例） | 命令输出 | 主 PM |
| UI-02 | typecheck | — | `npm run typecheck -w @keel/ui` | 0 错误 | 命令输出 | 主 PM |
| UI-03 | 契约检查 | — | `npm run check:contracts -w @keel/contracts` | `version 12, 67 commands` | 命令输出 | 主 PM |
| UI-04 | 双端文案一致性 | 双端已装 | 抽 10 处关键文案 | 中英一致、随系统语言切换 | 对照表 | 双端 |
| UI-05 | 设备日志可观测 | 双端已装 | 触发扫码超时/重试、网络断开等关键路径 | 关键事件在 Android `logcat`（tag `keel`）与 iOS `oslog` 中可见；仅 `eprintln`/`console.warn` 不可见 | 日志片段（脱敏） | 平台 PM |
| UI-06 | 事件词表逐条对齐 | 双端已装 | 按 `docs/tech/device-log-events.md` 逐事件触发：`scan.start` 五种 result、`scan.stop` 四种 source、`scan.no_frames`、`scan.stop_retry`、`app.lifecycle`、`vault.lock`、`permission.change` | 事件名与字段名逐字一致；`gen` 单调且与本次会话对应；后台停帧不产生 `scan.no_frames`；旧代次结果不写行；两端端差（D0–D4）按文档记录而非判 FAIL | 内生日志片段（脱敏，地址前 6+后 6） | 平台 PM |

### 3.10 服务端与部署

| 编号 | 检查项 | 前置 | 步骤要点 | 期望结果 | 证据 | 执行人 |
|---|---|---|---|---|---|---|
| SRV-01 | 单元测试 | — | `npm test -w @keel/server` | 全绿 | 命令输出 | 主 PM |
| SRV-02 | 类型检查 | — | `npm run typecheck -w @keel/server` | 0 错误 | 命令输出 | 主 PM |
| SRV-03 | D1 迁移状态 | staging 与生产 | `wrangler d1 migrations list` | 0016 已应用（staging 未建表则为阻断项，见 §10） | 命令输出 | Cloudflare PM |
| SRV-04 | 健康端点 | 两环境 | `GET /health` | 200，版本与构建一致 | 响应体 | Cloudflare PM |
| SRV-05 | WS 握手 | 两环境 | 按契约 v1 握手 | 握手成功；关闭码符合 10 条定义 | 日志 | Cloudflare PM |
| SRV-06 | 鉴权失败路径 | 受控 | 错误签名/过期 token | 4xx 且不泄内部信息 | 响应体 | Cloudflare PM |
| SRV-07 | 媒体上传/下载 | 两环境 | 上传 1 张合成图 → 下载 | 往返一致、签名有效过期 | 校验和 | Cloudflare PM |
| SRV-08 | 观测可用 | 两环境 | 查 GraphQL Analytics | 有请求量；错误率在阈值内 | 查询输出 | Cloudflare PM |

### 3.11 会员 / IAP

交易链路不在本轮（IAP 未实现，归独立工作流）。商品口径为自动续订订阅（季度 $105.99 / 年度 $359.99；2026-12-31 用户确认年度价统一为 $359.99，旧稿 $352.99 作废；到期自动续订，可在商店订阅管理中取消）；服务端仅 App Store 骨架、Play 为零。本版本会员页展示态仍为旧的一次性文案，待 IAP 批次按自动续订口径改版后按新口径验收。本轮只验 UI 与未接通时的表现：

| 编号 | 检查项 | 前置 | 步骤要点 | 期望结果 | 证据 | 执行人 |
|---|---|---|---|---|---|---|
| MEM-01 | 会员页两档展示 | 已登录 | 进入会员页 | 本版本实际展示态为旧一次性文案：两档（3/12 months）+ Best value + 默认 12 个月 + one-time，价格不写死；关闭/Cancel 行为正确。自动续订口径（订阅说明 + 管理订阅）待 IAP 批次改版后按新口径验收 | 截图 | 双端 |
| MEM-02 | 未接通 IAP 的表现 | 已登录 | 点购买 | 展示态 Buy 置灰禁用、点击无反应、不卡死、不产生「已购买」错觉；若按钮可点则须给出可读的失败/未知态 | 截图 | 双端 |
| MEM-03 | 恢复购买入口 | 已登录 | 查看会员页 | 入口与实现一致：未接通时显示但禁用并附说明，或明确隐藏；不留可点却无反应的死按钮 | 截图 | 双端 |

IAP 交易、收据校验、跨设备权益同步待 IAP 工作流落地后另立验收轮。

---

## 4. 扫码（E3）详细清单

依据：`_meta/ui-redesign-20261215/scan-spec.md` §八（验收口径）、`scan-interaction.md` §八（接口）、以及 2026-12-16 已裁定口径。

### 4.1 已裁定口径（不得在验收中重开）

| 编号 | 口径 | 来源 |
|---|---|---|
| D-1 | 锁事件（软/硬锁）到达 → 停相机 + 关闭扫码覆盖层；解锁后覆盖层不存在、**不自动开扫**，用户重新点 Scan（这就是「可重试入口」） | scan-spec §八 + 2026-12-16 裁定 |
| D-2 | 普通后台 → 停预览、覆盖层保留；回前台自动重启一次，5 秒计时重置 | scan-spec §八 |
| D-3 | `FLAG_SECURE`/录屏阻断**只对助记词与密码页**成立；扫码页**不要求**黑屏 | 2026-12-16 裁定 |
| D-4 | 扫码覆盖层内**没有**「我的二维码」入口；如有则属新增需求。本项标「待核对」，不判 FAIL | 2026-12-16 裁定 |
| D-5 | 设备无 SIM，来电不可造；用通知栏下拉/其他应用抢占替代 | 2026-12-16 裁定 |
| D-6 | 验收证据截图由执行者自己取（`exec-out`，不落 `/sdcard`）；面向产品的设计截图归 Rain，两者分开 | 2026-12-16 裁定 |
| D-7 | iOS 上控制中心/通知中心/系统弹窗会触发 resign，壳按**普通后台**处理：停预览、覆盖层保留；普通后台挂起时 UI 进入独立中性 `suspended` 阶段（仅保留顶栏/关闭，不渲染取景框或失败卡），回前台重检权限后自动重启预览一次（计时重给满）。**回前台后不得出现「相机启动失败」卡，预览必须自动恢复**；失败卡出现或预览未恢复即 FAIL（B3 `e2162cf` 已消除短暂闪卡与 D30 时序空洞） | scan-spec §八 + 2026-12-16 复核 + B3 `e2162cf`（2026-12-17） |
| D-8 | `no_frames` 的语义是「相机未吐出分析帧」（硬件/流失败），不是「没解到二维码」；5 秒计时在 native | scan-interaction §八 |

### 4.2 Android 条目（真机 `R3CRB0JSJPZ` 为主，模拟器补充）

| 编号 | 检查项 | 前置 | 步骤要点 | 期望结果 | 证据 |
|---|---|---|---|---|---|
| SCAN-A-01 | 入口可见性 | 已登录 | New 页查看 | `Paste` 与 `Scan QR` 两条全宽 secondary 上下堆叠（gap 8、min-height 44） | 截图 |
| SCAN-A-02 | 首次授权 | 全新安装、未预授 | 点 Scan | 出现系统相机弹窗；允许后立即出预览 | 录屏 |
| SCAN-A-03 | 拒绝一次 | `pm revoke` 复位 | 弹窗选拒绝 | 出现可重试卡，不崩、不白屏 | 截图 |
| SCAN-A-04 | 永久拒绝 | 再拒一次 | 再进扫码 | 卡片给出「Open Settings」，跳转本应用设置 | 录屏 |
| SCAN-A-05 | 设置返回重检 | SCAN-A-04 | 在系统设置里开启相机 → 返回 | 权限态刷新，可继续扫码 | 录屏 |
| SCAN-A-06 | 拒绝态连点 | SCAN-A-03 | 连点 Scan 5 次 | 不反复弹窗（门闩生效） | 录屏 |
| SCAN-A-07 | 预览透出 | 已授权 | 进入扫码 | 相机画面真实可见（非黑屏/白底），上下安全区不遮操作区 | 截图 |
| SCAN-A-08 | 扫自身地址码 | E1 二维码 | 扫描 | 走 own 分支：提示「这是你自己的地址」，不回填、不关扫码页（防自聊语义）；「回填成功」以非本机地址（07-peer-address）对照 | 截图 |
| SCAN-A-09 | 扫 `keel://` 码 | 自制测试码 | 扫描 | 同样回填成功 | 截图 |
| SCAN-A-10 | 非 Keel 码 | 普通 https 二维码 | 扫描 | 提示「这不是 Keel 地址」，不回填、不崩 | 截图 |
| SCAN-A-11 | 坏校验码 | 改一位的 `kl1` 码 | 扫描 | 提示校验失败（与 SCAN-A-10 文案区分） | 截图 |
| SCAN-A-12 | 商品条码 | 任一 EAN-13 | 扫描 | 不触发提示（解码器只启二维码格式） | 录屏 |
| SCAN-A-13 | 一屏多码 | 同屏两个不同码 | 扫描 | 只处理一次；不重复回填 | 录屏 |
| SCAN-A-14 | 同码停留 | 同一码对准 5s | 停留 | 只提示一次；离开 ≥1.5s 再入可再次提示 | 录屏 |
| SCAN-A-15 | 手电筒 | 弱光 | 开关手电筒 | 可开可关；无闪光灯设备不显示按钮 | 录屏 |
| SCAN-A-16 | 关闭后熄灯 | 手电筒开 | 关闭扫码页 | torch 熄灭，摄像头指示灯灭 | 截图 |
| SCAN-A-17 | 普通后台恢复 | 扫码中 | Home → 回前台；另做一次后台停留 ≥10s | 覆盖层保留、预览自动重启一次。**观察点**：不得出现 `no_frames` 失败卡（后台停帧不是相机故障） | 录屏 |
| SCAN-A-18 | 锁事件停扫 | 扫码中 | 触发软锁/硬锁 | 停相机并关闭覆盖层；解锁后不在扫码页、不自动开扫 | 录屏 |
| SCAN-A-19 | 通知栏下拉（Android） | 扫码中 | 下拉通知栏 → 返回 | **不适用**：Android 通知栏不影响 Activity 生命周期，壳不触发 Backgrounded；该场景由 iOS SCAN-I-05 覆盖 | 结论记录 |
| SCAN-A-20 | no_frames | 受控方式让相机不出帧（iOS 原生壳：遮镜头仍出黑帧不触发，需帧流真断——相机被其他 App 占用/会话中断；Android 另论） | 停留 >5s | 出「相机启动失败」卡（非「相机不可用」卡），可 Try again；与启动失败同卡 | 录屏 |
| SCAN-A-21 | 无相机设备 | 模拟器/受控 | 进入扫码 | 不渲染扫码按钮；或出「相机不可用」卡且无 Try again（`supported=false`） | 截图 |
| SCAN-A-22 | 返回路径 | 扫码中 | ✕ / 系统返回键 / 手动输入 | 三条路径都停预览并回 New | 录屏 |
| SCAN-A-23 | 手动输入 | 扫码失败卡 | 点手动输入 | 进入输入框，输入合法地址可继续 | 录屏 |
| SCAN-A-24 | 连续开关资源 | 已授权 | 开关扫码页 5 次 | 无崩溃、无黑屏、无相机占用残留 | 录屏 + 进程检查 |
| SCAN-A-25 | 横屏布局 | 真机横屏 | 旋转到横屏 | 取景框按 `min(240, 可用高−170)` 缩放、手电筒进顶栏、提示单行、无滚动；按实际 viewport 记录 | 截图 |
| SCAN-A-26 | 最大字号 | 系统字号最大 | 进入扫码 | 提示、卡片、按钮不截断 | 截图 |
| SCAN-A-27 | 我的二维码 | — | 查找覆盖层内入口 | 预期不存在；若存在，核对与 E1 一致 | 截图（标「待核对」） |
| SCAN-A-28 | 配置变更重建 | 扫码中 | 旋转屏幕或改系统字号触发 Activity 重建，再进扫码 | 重进能正常开扫；无残留黑屏/卡死覆盖层（重建走静默清理、不 emit，属已记债的接受行为） | 录屏 |

### 4.3 iOS 差异项（在 4.2 基础上另加）

| 编号 | 检查项 | 步骤要点 | 期望结果 | 证据 |
|---|---|---|---|---|
| SCAN-I-01 | 预览层透明 | 进入扫码页 | `AVCaptureVideoPreviewLayer` 透出，WKWebView `isOpaque=false` 生效；无灰底/白底 | 截图 |
| SCAN-I-02 | 图层复位 | 退出扫码页再进 | 预览层正确 detach/attach，无残留小窗、无重影 | 录屏 |
| SCAN-I-03 | 权限五卡 | 分别构造 已拒绝/受限/读取失败/无相机/启动失败 | 五卡文案与按钮各自正确；只有「启动失败」有 Try again | 截图 ×5 |
| SCAN-I-04 | 控制中心 | 扫码中下拉控制中心再返回 | 停预览、覆盖层保留；挂起为中性 `suspended`（无取景框/失败卡）；回前台重检权限并自动重启预览一次，**不得出现失败卡、预览必须恢复**（失败卡出现或未恢复即 FAIL） | 录屏 |
| SCAN-I-05 | 通知中心 | 同上 | 同上（挂起中性 `suspended`、回前台自动重启一次、不得出现失败卡） | 录屏 |
| SCAN-I-06 | 系统弹窗 | 扫码中触发系统弹窗（如低电量）后返回 | 同上（挂起中性 `suspended`、回前台自动重启一次、不得出现失败卡） | 录屏 |
| SCAN-I-07 | 录屏期间 | 扫码中开始录屏 | 按录屏阻断策略表现；不得崩溃 | 录屏 |
| SCAN-I-08 | 取景框几何 | 667×375 / 844×390 / 800×360 | 期望框 ≈184 / 199 / 169；提示均显示；safe-area 取值来自壳注入而非常量 0 | 截图 + 实测值 |
| SCAN-I-09 | 模拟器无相机 | 模拟器进入扫码 | 不渲染扫码按钮或出无相机卡 | 截图 |
| SCAN-I-10 | 后台遮罩 + 扫码 | 扫码中切后台 | 遮罩出现、相机停、UI 进入中性 `suspended`；回前台按 D-2 重检权限并自动重启一次，不得出现失败卡。**观察点**：回前台预览未恢复即 FAIL（D30 时序空洞已由 B3 `e2162cf` 修复，见 §10） | 录屏 |

### 4.4 可验环境划分

| 环境 | 可验项 | 不可验项 |
|---|---|---|
| Android 模拟器 `emulator-5554` | SCAN-A-01/07(静态)/10/11/12/13(注入帧不可行则改为单测)/21/22/23/25/26 | 真实解码、手电筒、首次授权、锁屏/后台真实行为 |
| Android 真机 `R3CRB0JSJPZ` | 全部 | — |
| iOS 模拟器 | SCAN-A-01/07(静态)/10/11/21/22/23/25/26、SCAN-I-01(部分)/09 | 真实解码、手电筒、首次授权、真实后台/resign |
| iOS 真机 | 全部 | — |

> 模拟器上「多码去重」「自身地址提示」等依赖真实解码帧的项，若无注入帧能力，改由 `packages/ui` 单测覆盖（已有 `scan.test.ts` 21 条），并在报告中注明「设备未覆盖、单测覆盖」。

---

## 5. 分工表

| 角色 | 会话/负责人 | 负责范围 | 判定权 |
|---|---|---|---|
| 用户本人 | — | 产品判定；需在场时点系统弹窗、输入口令、生物识别录入；最终签收 | **最终签收** |
| 主 PM | keel项目经理 | 排期与协调、构建期测试下发、提交、放行命令、汇总报告 | 放行验收 |
| iOS PM | iOS 开发经理 | iOS 全部验收项的执行组织与一级判定 | iOS PASS/FAIL |
| Android PM | Android 开发经理 | Android 全部验收项的执行组织与一级判定 | Android PASS/FAIL |
| Cloudflare PM | Cloudflare 开发经理 | 服务端验收（SRV-01..08）、D1 迁移、部署顺序 | 服务端 PASS/FAIL |
| 评审 | david（内核/原生/设计终审）、Rhea（UI/OS）、Evan（Android） | 代码与设计口径复核；验收中发现的规格歧义由其裁定 | 阻断项定义 |
| 设计终审 | Steven | 视觉与交互口径；截图与文案 | 设计 PASS/FAIL |
| iOS 模拟器操作 | kavin | iOS 模拟器全部设备动作 | 执行 |
| iOS 真机操作 | kate | iOS 真机全部设备动作 | 执行 |
| Android 真机操作 | Theo | Android 真机全部设备动作 | 执行 |
| Android 模拟器操作 | Marry | Android 模拟器设备动作 | 执行 |
| 设计截图 | Rain | 面向产品的界面截图（非验收证据） | 执行 |
| 命令执行 | alice · 命令 | 全部编译、测试、构建命令串行执行（≤4 核） | 执行 |

**硬规则**：同一设备同一时刻只有一个执行者（`/tmp/keel-device-locks/<serial或UDID>.lock`，`flock` 非阻塞）；安装 → 启动 → 用例一气呵成，中间释放锁视为本轮作废。

---

## 6. 执行顺序与分批

### 6.1 批次 0：构建期验证（无设备，可立即做）

| 命令 | 判定 |
|---|---|
| `npm run typecheck -w @keel/ui` / `npm test -w @keel/ui` | 0 错 / 全绿 |
| `npm run check:contracts -w @keel/contracts` | `version 12, 67 commands` |
| `npm test -w @keel/server` / `npm run typecheck -w @keel/server` | 全绿 / 0 错 |
| `npm run typecheck -w @keel/ios` / `npm test -w @keel/ios` | 0 错 / 全绿 |
| `cargo check --manifest-path client/ios/src-tauri/Cargo.toml --target aarch64-apple-ios` | 0 error / 0 warning |
| `cargo test --manifest-path client/ios/src-tauri/Cargo.toml -- --test-threads=4` | 全绿 |
| `npm test -w @keel/android` | 全绿 |
| `npx --no-install tsc --noEmit -p client/android` | 0 错（`@keel/android` 尚无 `typecheck` 脚本，本轮用 tsc 直跑；补脚本另记） |
| `bash client/android/scripts/check-android.sh` | 通过（含 Gradle 审计） |
| `cargo check --manifest-path client/android/src-tauri/Cargo.toml --target aarch64-linux-android` | 0 warning |
| `cargo test --manifest-path client/android/src-tauri/Cargo.toml -- --test-threads=4` | 全绿 |

### 6.2 批次 1：服务端（不占设备）

SRV-01..08，先 staging 后生产；`d1 migrations apply` 必须在 `wrangler deploy` 之前。

### 6.3 批次 2：Android 真机

完成 P-01..P-05 门禁后，按 §3 各域 + §4.2 顺序执行；`client/android/scripts/acceptance/run.sh doctor|install|all` 覆盖已有场景（01–18），扫码项手工执行。

### 6.4 批次 3：iOS 模拟器

复用已 booted 的模拟器；`bash client/ios/scripts/ios-run.sh` 安装启动；§3 中「可验」项 + §4.4 模拟器可验项。**不新建/不额外 boot 模拟器**。

### 6.5 批次 4：iOS 真机

`tauri ios build --debug --config src-tauri/tauri.debug.conf.json` 或 release 归档（按验收包口径决定）；执行真机必验项。

### 6.6 批次 5：需用户在场轮

- 卸载重装与全新引导（ONB-01..04）
- 相机权限三态（SCAN-A-02..06）
- 生物识别（SEC-05）
- 口令输入与助记词核对
- 破坏性操作确认（清库、删账号）

### 6.7 批次 6：最终自动化回归

XCUITest 套件与端到端自动化统一在此轮维护并执行；开发期不重复搭建。

---

## 7. 缺陷分级与判定规则

| 级别 | 定义 | 处理 |
|---|---|---|
| **阻断（Blocker）** | 崩溃、数据丢失、安全语义失效（失败开放、锁/截图阻断失效）、契约违约（命令/事件/错误码不符）、核心功能不可用 | 必须修复并复验；未清不得放行 |
| **非阻断（Major/Minor）** | 体验缺陷、文案错误、布局问题、非核心路径异常 | 记入台账，可由用户决定带债放行 |
| **不可测** | 环境不具备（无 SIM、无闪光灯、模拟器无相机）或依赖未实现功能 | 必须写明原因 + 替代验证方式（单测/脚本/受控注入），不得留空 |
| **已知差异** | 已拍板不修的行为（§10） | 验收时按「已知差异」记录，不判 FAIL |

**判定原则**：失败关闭类问题（该失败时却成功、该停相机却继续出事件、未知错误码当成功处理）一律按阻断处理，不因"概率低"降级。

---

## 8. 证据与记录规范

### 8.1 目录结构

```
/tmp/keel-final-acceptance/<RUN_ID>/
  <platform>/<device>/<AREA>/
    <AREA>-<NN>-<描述>/
      summary.json      # 步骤、期望、实际、判定
      *.png             # 截图（exec-out 直取，不落 /sdcard）
      *.mp4             # 录屏
      logs/             # 摘录的脱敏日志
```

`<RUN_ID>` 取 `YYYYMMDD-HHMMSS`；每次整轮新建，不复用。

### 8.2 命名与脱敏

- 文件名只用 ASCII 与连字符；判定结果写在 `summary.json`，不靠文件名表达。
- 日志只摘必要片段；**禁止**出现：助记词、任何口令、完整地址（保留前后各 6 字符 + 校验位，或直接写"已程序化校验通过"）、明文消息内容。
- 证据根目录不入库。

### 8.3 不得落盘

助记词明文、口令、`.p8` 私钥、App Store API key、完整 `kl1` 地址转写。地址一律"程序化读取 + bech32m 校验输出"。

---

## 9. 完成标准（退出条件）

1. 批次 0 全部命令绿，且构建产物通过 P-01..P-08 门禁。
2. 第 3 节所有阻断级条目 PASS；非阻断项要么 PASS，要么以「已知缺陷 + 归属 + 用户签字」放行。
3. 不可测项全部有原因与替代验证记录，无空项。
4. 第 10 节「挡提审」清单中不影响客户端功能的条目已转交对应负责人并登记。
5. 用户本人对整体结果签收；未签收不得进入发布流程。

---

## 10. 已知遗留与技术债（来自 `_meta/task-ledger.md`，标注是否影响放行）

| 条目 | 状态 | 影响放行 | 说明 |
|---|---|---|---|
| StoreKit IAP 合规（付费墙/恢复购买/条款链接） | 未闭 | **阻断上架**（非本轮代码范围） | 归 IAP 工作流 |
| App Store Connect 材料（D-U-N-S 未下） | 未闭 | **阻断上架** | 外部依赖 |
| 隐私政策 / Data safety / IARC / 网页删除入口 | 未闭 | **阻断上架** | 运营/法务 |
| staging 会员路由未部署（0016 三表未建） | 未闭 | 不影响客户端功能，影响会员端到端 | 先迁移后 deploy |
| Android 无 GMS 支持面文档口径 | 已闭（2026-12-16 用户拍板） | 否 | 口径定为**只支持 GMS 设备**：`docs/product/requirements.md`、`docs/tech/requirements.md`、`client/android/README.md` 已一致（Android 11+、GMS 设备；推送仅 FCM、支付仅 Google Play Billing；无 GMS 设备不在支持范围） |
| 横屏三键导航右侧 inset 未处理 | 未闭 | 否 | Android，入册不修 |
| Android 分屏/多窗口焦点不产生 Backgrounded | 未闭 | 否 | 入册不修 |
| 安全区变量单轨（`--keel-safe-bottom` 唯一有效变量；原双轨/多处 max() 已收敛） | 已闭（0.3.22 D29 `233b959`） | 否 | `:root` 组合 `--keel-env-bottom` 与 Android `--keel-nav-safe-bottom` 派生 `--keel-safe-bottom`；`.keel-app`/浮层/固定条只读该变量，tab 栏/composer/contact/requests 不再叠加；0.3.22 出包验证 iOS/Android 无双重安全区 |
| 硬锁打断在途发送：文本留失败气泡、媒体气泡被丢弃 | 未闭 | 否（产品语义待定） | 验收按现状记录 |
| 媒体下载/回执遇锁不自动续传 | 未闭 | 否 | `failed` + 手动 Retry |
| 离线引导卡片「无线数据」文案（D28） | 已闭（0.3.22 `233b959`，待出包验证） | 否 | body 去掉通用无线数据句；iOS 单独渲染 `network.unreachable.iosFirstUse` 段（首次使用/系统弹窗），Android/桌面不渲染该段；中英文案与 platform 路径由 `networkPermission.test.ts` 断言 |
| iOS 控制中心/通知中心/系统弹窗触发 resign | 既定行为 | 否 | 按普通后台处理：停预览、覆盖层保留、回前台自动重启一次；报告中写明，避免被当缺陷 |
| 扫码页无 FLAG_SECURE | 既定行为 | 否 | 已裁定 |
| 扫码自动恢复（锁后）未实现 | 记债 | 否 | 本阶段不做 |
| 回前台闪失败卡（UI 用失败态当重启触发器） | 已闭（B3 `e2162cf`，2026-12-17） | 否 | 引入独立 `suspended` 阶段：普通后台挂起为中性态（仅顶栏/关闭，不渲染失败卡），回前台自动重启一次；验收按 SCAN-I-04/05/06/10 不得出现失败卡 |
| `active` 早于 `stop` settle 到达时不会自动重启 | 已闭（B3 `e2162cf`，2026-12-17） | 否 | `suspendedRef` 驱动回前台重启；`pendingStopRef` 有界等待（4s）后重检权限；旧 flow 失败/超时清理不触碰新会话；验收观察点：回前台预览未恢复即 FAIL |

---

## 11. 需要用户拍板的开口项

| # | 开口项 | 选项/建议 |
|---|---|---|
| 1 | **本轮范围确认**：桌面端不做、IAP 不做、运营/法务材料不并入 | 建议按本文 §1.2 / §1.3 执行 |
| 2 | **允许带债放行的清单** | 建议：§10 中「否」类全部允许带债；「阻断上架」类必须清零后才提审 |
| 3 | **需用户在场的时段** | 建议单独安排一轮（批次 5），集中处理权限弹窗、生物识别、口令与破坏性操作 |
| 4 | **设备矩阵** | Android 真机 `R3CRB0JSJPZ` 是否足够（建议再补一台小屏）；iOS 真机型号与数量 |
| 5 | ~~**无 GMS 支持面口径**~~ | 已拍板（2026-12-16）：只支持带 GMS 的 Android 设备，推送只走 FCM、支付只走 Google Play Billing；无 GMS 设备不在支持范围 |
| 6 | **商店包是否在本轮** | App Store / Play 外发包与客户端验收是同一轮还是分两轮 |
| 7 | **退出条件签字方式** | 逐项签收还是总体签收 |

---

## 附：本文未覆盖但需要单独出计划的部分

- 商店提审材料清单（截图、隐私文案、演示账号与两个审核演示地址）
- 三平台开发者账号邮箱统一（`omniwin@官网域名`）
- 生产发布与回滚演练

---

## 0.3.10 真机不可测 / 观察项处理（2026-12-17 用户确认按此处理）

| 类别 | 项 | 处理 |
|---|---|---|
| 可补测（0.3.11 真机验收补做） | 未读语音红点 `voicePlayed` 持久化（Android 数据集缺对方发来的未读语音样本）；按住录音（授予 `RECORD_AUDIO` 后）；导入页 Back 样式；Done Back 改密重提 | 0.3.11 验收时补数据/授权/执行 |
| 硬件不可测（保留待真机专项） | 接近感应、蓝牙/有线耳机路由、来电/音频打断 | 不阻塞本版；记入待真机验证清单，后续真机专项验收 |
| 观察项（不阻塞） | Samsung `Settings.System volume_music` 旧值残留、release 后 dumpsys 残留 earpiece、结束瞬态 `started` | F1 修复（audibility 监听）后在 0.3.11 真机复测一并复核 |

---

## 0.3.11 待验范围（2026-12-17 排定）

- **0.3.10 真机 3 条 FAIL 修复**（已修复、bob 评审 PASS）：F1 Android 壳侧 audibility 动态监听（会话期 500ms 轮询 + ContentObserver，补 8 例单测）；F2 共享 UI 助记词确认页返回逐级回退到查看助记词并保留内容；F3 共享 UI 拉黑账号页地址改短地址掩码。
- **并入的小收尾**：会话头「⋯」菜单键盘导航与 aria-label 去重债（含 Mira 设备 AX 复核）；About 页 build 号缺口。
- **Steven UI 优化线**：Chats / New chat 按 Steven 方案落地后一起出包；出包前统一门禁，一次出 0.3.11 唯一最终双端包（含 iOS 真机 staging-debug arm64 包，供 Otis 在用户 iPhone + 蓝牙耳机上补验蓝牙路由项）。
- **验收补充**：Android 真机复测 F1 + 上表可补测项与观察项复核；iOS 模拟器回归三项 + 新增改动；iOS 真机蓝牙项按 iOS 组方案执行（真实来电需用户配合，无硬件项记 NOT COVERED）。

---

## 0.3.11 全面验收（2026-12-17 用户指示）

用户 2026-12-17 指示：用最新 0.3.11 最终包做**全面验收**，不再只验 0.3.11 改动。

- **范围**：按本文 §3 各功能域 + §4 扫码清单 + §6 批次执行；并入已排定的 0.3.11 待验范围（F1–F3、菜单债、About build 号、Steven UI 线、蓝牙补验、0.3.10 可补测项与观察项复核）。服务端本轮无部署变更时不单派全量 SRV，仅 staging 必要烟测；若验收中发现服务端问题再派 Cloudflare PM。
- **设备与包**（均为 main `1157774` 构建的 0.3.11 staging-debug）：
  - Android 真机 `R3CRB0JSJPZ`：`app-universal-debug.apk`，sha256 `cdca6b7adf0b45c0a937e92cc231e28dd644e1b41c2533c70973b31c440af3ef`，0.3.11/3011。
  - iOS 模拟器 iPhone Duo `DAF492F4-741F-4430-BB69-127414CB2256`：`Keel.app` 主二进制 sha256 `e68484c4067f3e0fd404d39eae39ed0341cd761367a0e21aef2e174f35c3ac68`，0.3.11/1。
  - iOS 真机 `00008150-001C59A12EA3C01C`：`Keel.ipa` sha256 `85dea10af75a69c6fe75df9a50821ac6d66ab2f7be3a79fb3aaa752aeee0089e`，0.3.11(1)。
- **执行规则**：同一设备同一时刻一个执行者（flock 锁）；现有定向验收与全面验收合并为同一轮、同设备串行覆盖，不重复装包可接续；批次 5 需用户在场项（卸载重装全新引导、相机权限三态、生物识别、口令与助记词、破坏性操作确认）由平台 PM 提前列明步骤并等用户配合；完整自动化（Android 验收套件全量 + iOS XCUITest 全量）在设备验收中执行。
- **判定**：按 §7 缺陷分级与 §8 证据规范；双端均按域汇总 PASS/FAIL；临时验收脚本不提交、禁止 git push。
- **开口项**：§11 的 7 个开口项不在本轮自动纳入签收，仍待用户后续逐一裁定；不影响本轮全面验收执行。

---

## 0.3.12 待验范围与分工（2026-12-17 排定；验收暂缓，待门禁与 0.3.12 三包就绪）

用户 2026-12-17 指示：整理 0.3.12 需要验收的内容（含之前遗留的验收内容）并分工下发到 iOS PM / Android PM；**先不开始验收，只等出包前门禁通过且最新 0.3.12 安装包准备好后再开始工作**。0.3.11 已构建的三包（Android sha `cdca6b7a…af3ef`、iOS 模拟器 e68484c4…、iOS 真机 85dea10a…）作废不再验收，统一以 0.3.12 三包为准。

### A. 0.3.12 新修复（阻断缺陷回归，最高优先）

| 编号 | 内容 | 判定要点 | 设备/负责 |
|---|---|---|---|
| IOS-AUDIO-01 | iOS 壳层 `AVAudioSession` 与 WKWebView `com.apple.WebKit.GPU` MediaPlayback 会话互抢导致语音播放 0.5–1s 自动暂停（Nova 修，Rhea/bob 评审） | 真机点播语音完整播放不自动暂停；UI 播放态/进度保留；扬声器/听筒/蓝牙路由按钮与状态行正确；失败关闭不乱切路由 | iOS 真机 Otis（iPhone 17 Pro `00008150-001C59A12EA3C01C`），iOS 模拟器 Mira 回归既有语音路由 |
| IOS-BT-01 | iOS 真机蓝牙耳机补验（原 0.3.11 被阻断未完成） | A2DP 耳机识别、切路由、断连回退、通话/媒体切换、接近感应并存、锁屏/后台停止、无蓝牙回归；真实来电可由用户另一台手机拨测（不满足记 NOT COVERED） | iOS 真机 Otis；用户真机已连 Beats Solo Buds，用户在场点弹窗/确认听感 |
| VER-0312 | 0.3.12 包身份 | Android 0.3.12/3012、APK sha256；iOS 模拟器/真机 0.3.12(build)、sha256；About 页显示 `0.3.12 (build)`；均 staging-debug、仅 arm64（Android arm64-v8a） | Android Theo / iOS Mira + Otis |

### B. 0.3.11 已排定但未执行的定向验收（全部顺延到 0.3.12 包）

| 平台 | 内容 | 负责人 |
|---|---|---|
| Android 真机 | F1 复测（扬声器播放中媒体音量动态调 0 → audibility 事件）；F2 助记词确认页 Back 保留已选词/导入页 Back 样式；F3 拉黑账号页短地址掩码；观察项复核（Samsung `volume_music` 旧值、release 后 dumpsys earpiece 残留、瞬态 started） | Theo（`R3CRB0JSJPZ`） |
| Android 真机 | 0.3.10 可补测项：未读语音红点 `voicePlayed` 持久化（用清晰有声长语音素材，最好有对方发来的未读语音样本）、按住录音（授予 `RECORD_AUDIO`）、导入页 Back 样式、Done Back 改密重提 | Theo |
| iOS 模拟器 | 菜单债：会话头「⋯」菜单触发器 Button、菜单项 MenuItem、aria-label 去重、↑/↓/Home/End 键盘导航、打开焦点落首个启用项 View contact；About `0.3.12 (build)`；F2/F3 回归 | Mira（iPhone Duo `DAF492F4-741F-4430-BB69-127414CB2256`） |
| 双端 | Steven UI 线回归：Chats 列表（纵向 flex+12px 间距、16px 轨道、去首行顶线、名称 13/600、预览 12、未读 ice、空态 14、badge 9/600、未读 18/10/700、tab 标签 11px、头像 40px、Settings 卡片语言、请求条计数全青绿描边、Pending 青绿、Brass 仅会员）；New chat 两步向导（Step 1 Find address → Step 2 Send message、底部 Share your address 块、Continue 前移 lookup、Step 2 canonical 地址、Change/返回 step-aware 保留草稿、Share 校验中禁用、Step 2 仅短地址、错误在 Send request 上方、无障碍/动态禁用提示槽）；i18n en/zh-Hans 新增 13 个 newChat key | Android Theo / iOS Mira（模拟器用带 lastMessageAt/未读样本数据） |

### C. 0.3.11 全面验收（原 bcf7093 排定，未完成部分顺延到 0.3.12 包）

- 按本文 §3 各功能域（引导与账号、锁与安全、会话与消息、媒体、通讯录/举报/拉黑、设置页、导入导出、网络与错误提示、共享 UI/契约回归）+ §4 扫码清单 + §6 批次执行；§1.3 明确不做的项不重验。
- Android 真机：`run.sh doctor|install|all` 全量（01–18 及新增场景）、扫码项 SCAN-A-02..16/A-20/A-24/A-28（真实二维码、EXP-05/06）、§3 各域。
- iOS 模拟器：§3 模拟器可验域 + §4.4 模拟器扫码项 + XCUITest 全量套件（批次 6 本轮执行）。
- iOS 真机：§3 真机必验项 + §4.2/§4.3 扫码真机项 + 0.3.10 可补测项。
- 批次 5 需用户在场项（用户已表示愿意配合；具体窗口由主 PM 协调）：
  - 卸载重装 + 全新引导 ONB-01..04（含飞行模式确认引导期零网络）；执行前备份测试数据，完成后按用户确认恢复/保留。
  - 相机权限三态 SCAN-A-02..06（允许/拒绝重试卡/拒绝且不再询问 → Open Settings 返回刷新；拒绝态连点 Scan 5 次验证门闩）。
  - 生物识别 SEC-05（iOS FaceID/TouchID；Android 指纹）：开启、软锁/锁屏生物识别解锁、关闭后仅密码、失败回退密码。
  - 口令输入与助记词核对（首启/解锁/改密；口令只经 UI 或 `KEEL_TEST_PASSWORD` env 注入，不落盘不进日志/证据；助记词不落盘、先复制再粘贴；助记词/密码界面禁截图，`FLAG_SECURE` 保留）。
  - 破坏性操作确认（清库/重置、卸载重装、删除账号本地/在线）：用户确认后执行，执行前备份。

### D. 0.3.10 / 0.3.11 遗留项

| 类别 | 项 | 处理 |
|---|---|---|
| 可补测（Android 真机，0.3.12 补做） | 未读语音红点 `voicePlayed` 持久化；按住录音（`RECORD_AUDIO`）；导入页 Back 样式；Done Back 改密重提 | 清单同上 B 节；长语音素材可用未跟踪 `client/android/scripts/acceptance/final0311/fixtures/long-voice-sample-zh.m4a`（53.57s）并另测清晰短语音 |
| 可补测（iOS 真机） | 0.3.10 真机可补测项与语音路由回归 | Otis 并入 C 节真机项 |
| 跨端语音素材 | 用户要求 Android 发一条长时间清晰有声语音给 iOS 组测试（此前因账号 4409 互踢与停止令未发） | 0.3.12 验收开始后：先程序化登记各端测试身份并确认不重复（Android 身份 `kl1qyp…kg3qd0`，此前被某 iOS 端同账号登录顶掉 4409；不得手抄完整地址、只记 masked+bech32m 校验）；Android 用原身份重登后向 iOS 真机既有会话（`KL1QYP…HTLQ6Z`，Otis 已确认无需请求；若本地列表无该会话则按主 PM 批准的临时文件程序化传地址）发送 ≥30–60s 合成清晰语音；iOS 真机重开接收并验证播放/未读红点/长语音稳定性 |
| 观察项（不阻塞） | Samsung `Settings.System volume_music` 旧值残留、release 后 dumpsys 残留 earpiece、结束瞬态 `started` | 随 Android F1 复测一并复核 |
| 非阻塞观察（照旧记录） | iOS 左缘滑动返回无原生导航栈、Dynamic Type 130% 字胀、Community 单段 NOTE | 不阻塞本版放行，记录复核 |
| 硬件不可测（Android 真机） | 接近感应、蓝牙/有线耳机、来电/音频打断（Android 侧） | 保留待真机硬件专项；本轮如条件具备可顺带复核，不满足记 NOT COVERED，不阻塞 |

### E. 验收准备与防互踢（开始验收前先做）

- 统一登记各端测试身份（Android 真机、iPhone Duo 模拟器、iOS 真机）的 masked 前后缀 + bech32m 校验结果，确认互不相同；若模拟器/真机使用公共测试助记词导致同地址，验收前改用独立测试助记词或错峰登录，避免 4409 互踢。
- 测试素材：清晰有声短语音 + ≥30–60s 长语音（合成/TTS；媒体素材只用合成内容、不放真实敏感信息），长语音同时供 iOS 阻塞回归与 Android→iOS 跨端验证。
- 历史证据保留供对照：Android 0.3.10 证据 `/tmp/keel-final-acceptance/20261216-224605/R3CRB0JSJPZ-0310/summary.json`；iOS 真机缺陷证据 `/tmp/keel-final-acceptance/20261216-1833/ios/00008150-001C59A12EA3C01C/`；iOS 模拟器 0.3.11 部分证据 `/tmp/keel-final-acceptance/20261217-1030/ios/DAF492F4-741F-4430-BB69-127414CB2256`。

### F. 分工与启动门禁

| 角色 | 分工 |
|---|---|
| 主 PM | Nova 修复评审后 bump 0.3.12（7 个版本文件）；统一下发门禁；核验三包身份/sha；发验收启动指令；汇总最终结论；提交（不 push） |
| 命令执行 | 统一门禁与 Android 0.3.12 staging-debug APK 构建（alice）；门禁全绿后才允许出包 |
| iOS PM | 0.3.12 iOS 模拟器 staging-debug + iOS 真机 arm64 staging-debug 构建与 sha/version 核验；组织 Mira（模拟器）与 Otis（真机）按 B/C/D 执行；汇总 iOS 报告 |
| Android PM | 0.3.12 Android staging-debug APK 构建与 sha/version 核验；组织 Theo（R3CRB0JSJPZ）按 B/C/D 执行；汇总 Android 报告 |
| Cloudflare PM | 本轮无服务端部署变更时不单派全量 SRV；验收中发现服务端问题再派 staging 烟测/修复 |
| 评审 | Nova 修复由 Rhea（OS 音频）+ bob 评审；验收中规格歧义由相应评审裁定 |

**启动门禁（全部满足后平台 PM 才可开始验收工作）**：
1. Nova 的 iOS 音频会话修复已提交 main 且 Rhea/bob 评审 PASS（或带结论的允许项）。
2. 主 PM 已将版本 bump 到 0.3.12 并完成提交。
3. 统一门禁（UI 测试/typecheck、iOS/Android npm test 与 typecheck、Rust host 测试、target check、Gradle compile+unit、check-android、契约检查）全部通过。
4. 0.3.12 三包均已构建并核验 versionName/sha256/ABI/staging 基址：Android staging-debug APK、iOS 模拟器 `Keel.app`、iOS 真机 arm64 `Keel.ipa`；平台 PM 已把包路径/sha/version 回报主 PM。
5. 主 PM 发出「验收启动」指令。

在此之前：iOS PM / Android PM 及全部验收子会话只阅读本清单、保持空闲，**不得开始验收、不得取设备锁、不得安装/启动/操作设备、不得出中间包、不得 push**。

### G. 不在 0.3.12 验收范围

- §1.3 明确不做项（桌面客户端、会员/IAP 购买流程、群聊、运营后台、隐私/法务提审材料、相册选图/图片解码扫码、桌面扫码/全局深链等）。
- §11 的 7 个开口项（范围/带债放行/到场轮次/设备矩阵/无 GMS 文档/商店包/签收）不自动纳入，仍待用户后续裁定。
- 推送 FCM/APNs、StoreKit/IAP、商店提审与发布演练等另行排期。

---

## 最终包验收面收敛（2026-12-17 用户反馈：只验与当前修改相关项）

用户 2026-12-17 指出部分验收内容与当前修改无关。本轮（0.3.14 及之后最终包）**只验本轮改动及被直接触及的回归**，此前 B/C/D 中与本轮改动无关的全面验收项停止执行（已有证据保留，不重复派）。

**本轮改动（验收对象）**：
- iOS 壳 `voice_route.rs`：音频会话与 WebKit 共存（MixWithOthers、真实 interruption 全转发）、`HeadphonesBT/HeadsetBT` 外接分类、finding-002 播放中切扬声器/听筒改用 overrideOutputAudioPort、外接断连回退策略（返工中）。
- Android 壳语音路由：F1 audibility 动态监听（500ms 轮询+ContentObserver）；Android 音频焦点冲突修复（Chromium 唯一焦点持有者 + 共享 UI 外部打断处理，方向 1，spike 验证中）。
- 共享 UI（0.3.11 批）：F2 助记词确认页 Back 保留、F3 拉黑账号页短地址掩码、会话头「⋯」菜单键盘导航/aria 去重、About build 号、Steven UI 线（Chats 列表、New chat 两步向导、Pending/徽标配色、Settings 卡片语言、i18n newChat 文案）。
- 版本号/About 显示；XCUITest 测试脚本修复（testAboutVersion、testSendTextMessage）。

**保留的验收项（只这些）**：
1. **iOS 真机 Otis**：语音播放完整不自动暂停（>5s 长语音/短语音、入站/出站）；默认听筒、扬声器切换（override，不再卡死）、蓝牙 A2DP 识别/状态行「通过蓝牙播放」/切路由/断连回退不漏音/接近感应/锁屏后台停止/来电或闹钟打断；About `最终版本 (build)`；F2/F3 轻量回归。
2. **iOS 模拟器 Mira**：About 显示；会话头菜单 AX/键盘/首焦 View contact/aria 去重；Chats 列表与 New chat 两步向导/Share 校验禁用/短地址/错误位置/Settings 卡片语言/i18n；F2/F3 回归；语音路由模拟器回归；仅跑与改动相关的 XCUITest 用例（testAboutVersion、testSendTextMessage），不跑全量 XCUITest 各类。
3. **Android 真机 Theo**：语音播放 >5s/短语音不再自动暂停（焦点修复后）；F1 audibility 复测与观察项复核；F2/F3 复测；Steven UI 回归（Chats/New chat 两步/徽标配色/请求条计数/Settings 卡片语言/i18n）；按下文 spike/修复方案验证方向 1（外部打断时序/proximity/audibility/锁屏后台）；About 版本；仅必要冒烟（解锁、发收消息）。
4. **版本/包身份**：最终包（Android/ iOS 模拟器/ iOS 真机）versionName/CFBundleVersion、sha256、ABI、staging 基址核验。

**停止/不再执行（与本轮改动无关）**：
- Android `run.sh` 全量 01–18、扫码 SCAN-A 全部项、导入导出/胁迫清除/设置全页/完整引导 ONB-01..04（已完成的保留结果）、批次 5 相机权限/指纹/口令助记词/破坏性操作全轮。
- iOS 全量 XCUITest 其余类（Flow/Settings/Import/Duress/FaceID/删除账号等）、§3 全量域、§4 扫码全量、批次 5 全流程。
- 服务端全量 SRV、商店/IAP/推送等。
- **消息发送/跨端收发测试（2026-12-17 用户明确取消）**：消息发送、跨端长/短语音收发、请求夹具、未读/队列核对与本次修改无关，全部移出本轮验收范围（不是留到 0.3.14）；不得派发，临时地址文件删除。
- 0.3.10 遗留可补测中与本轮无关的手工项若尚未完成，不再阻塞本轮（记录遗留，后续专项）。

**执行中要求**：平台 PM 立即通知 Mira/Otis/Theo 停止上述无关项，只做保留清单；已完成证据保留；设备锁按现有节奏释放或转入保留项；不 push、不提交临时脚本。

---

## 拉黑/解除拉黑 v4 验收项（2026-12-24 设计已评审通过；**待实现后执行**）

> 状态：**尚未实现、未执行**。本节仅按已冻结的 v4 设计（[技术稿](../tech/block-unblock-redesign-20261224.md)、[UI 清单](../design/block-unblock-ui-brief-20261224.md)、[高保真说明](../design/block-unblock-hifi-20261224.md) / [.html](../design/block-unblock-hifi-20261224.html)）准备验收单；实现、构建与执行统一等主 PM/用户放行（当前不构建任何版本）。验收前须以实际构建包/服务端版本复核，读屏专项仍不做。
>
> 通用前置：两端装同一环境（staging debug）包；A、B 为两个可互相发信/已接受的测试身份；合成图片/语音素材；服务端可查 `undelivered` 回执与清理日志/DB（Cloudflare PM 配合）；出现 `block_cleanup_pending` 的异常保护态用例可用测试夹具/旧版本升级路径构造。执行人：双端= iOS + Android 平台 PM；服务端= Cloudflare PM；证据按 §8 规范。

| 编号 | 检查项 | 前置 | 步骤要点 | 期望结果 | 证据 | 执行人 |
|---|---|---|---|---|---|---|
| BLK-01 | 拉黑即时生效、双向拒发、无冷却 | A、B 已成 accepted 会话；双端在线 | A 打开会话 → `⋯` → Block → 确认 Block → 回 Chats；B 不刷新，在会话内依次发送文字、图片、语音，并重试一条旧失败消息，观察 A/B 两端 UI 与 toast | A：确认框四句为新双向/即时句（`blocked.blockConfirmHide/Push/Send/Undo`），默认焦点 Cancel；成功后会话立即从 Chats 隐藏，toast「已拉黑。双方的消息都无法送达。」/ `Blocked. Neither of you can message the other.`（`blocked.blockedToast`）。B：会话与历史保留、composer 可用；每次发送/重试先乐观气泡后失败，气泡内只短「未送达 + 重试」，composer 上方 `role="alert"` 显示「你已经被拉黑，消息无法送达。」/ `You’ve been blocked. This message couldn’t be delivered.`（`chat.blockedSend`），图片/语音不降级为通用媒体失败；B 不显示解除拉黑入口、不显示自己拉黑对方；双端无任何冷却/小时倒计时文案或字段 | 双端截图/录屏 + 服务端 403 blocked 日志 | 双端 |
| BLK-02 | ownBlocked 专属句与离线本地判定 | A 已拉黑 B 后有含本地 `local_blocks` 的 A 设备 | 1）A 通过过期会话页/他端/新建会话步骤 2 发送；2）飞行模式/离线重开（锁后/冷启）后 A 再发送并在恢复网络后重试；3）模拟 `block_list({localOnly:true})` 读取失败/无本地事实 | `403 blocked` 命中后：本地存在 ownBlocked 事实时必须显示专属句 `chat.blockedSendOwn`（会话）「消息无法送达。你已拉黑对方，解除拉黑后可重新发送。」/ `Not delivered. You blocked this person. Unblock them to send again.` 或 `newChat.blockedOwn`（新建会话步骤 2）；离线/锁后重开仍能判定 ownBlocked；无本地事实或读取失败回退通用被拉黑句，不误称「你已拉黑对方」、不清空已有状态、不阻止发送（由服务端权威返回 BLOCKED）；`block_list` 联网只校准，不覆盖本地方向判定 | 双端录屏/截图 + 本地状态记录 | 双端 |
| BLK-03 | 新建会话步骤 2 被拉黑（含列表保留与重试） | B 被 A 拉黑；B 在 New chat；另备 A 端（A 自己拉黑 B） | B 在步骤 1 输入 A 地址点继续；步骤 2 输入首条消息点「发送请求」→ 观察错误位置/跳转/文本；再点一次；返回 Chats 查看列表行并重进；A 解除后 B 在失败会话重试。另用 A 端在 New chat 步骤 2 向 B 发送，验证 ownBlocked 专属句 | 步骤 1 只做地址校验、无任何拉黑提示；步骤 2 命中 blocked 时留在步骤 2、保留地址与文本、按钮恢复可用，发送按钮上方原错误位置显示「你已经被拉黑，无法发送建立会话的请求。」/ `You’ve been blocked. You can’t send a request to start a conversation.`（`newChat.blocked`；ownBlocked 用 `newChat.blockedOwn`「消息无法送达：你已拉黑对方，无法发送建立会话的请求。解除拉黑后可重新发送。」/ 对应英文），不跳转/不打开会话/不出现通用「发送失败，请重试。」，重复点击仍同句；`Err(BLOCKED)` 优先于 `messageList` persisted 探测；返回 Chats 后该失败出站行按「可重试的未送达请求会话」显示，行内只短「未送达 / Not delivered」，不显示 accepted/待接受/请求已发送；重进复用同一 failed 行重试，解除后重试成功进入 pending；本人拉黑该 peer 由 `local_blocks` 隐藏，可本地删除 | 双端录屏/截图 + 消息计数 | 双端 |
| BLK-04 | 解除立即生效（已接受）与无冷却 | 延续 BLK-01，A 已拉黑 B；B 留有 blocked 失败气泡 | A 在会话提示区/Conversation 菜单或 Settings → Blocked accounts 点 Unblock → 观察 A 双端 UI、toast、Blocked accounts 列表与 `blocked.note`；B 不刷新，点同一失败气泡重试并再发一条新消息；检查本地/服务端响应字段与 i18n | 无未决清理标记时一次服务端成功即立即恢复 accepted：A 完整双向历史（含对方入站气泡/未读）恢复、composer 解锁占位回正常、可立即发送，toast「已解除拉黑，立即生效。」/ `Unblocked. Effective immediately.`（`blocked.unblocked`）；B 重试立即成功/新消息成功进入已送达，alert 消失；Blocked accounts 行移除，底部单次 `blocked.note`（ready/empty 显示，loading/error 不显示；每卡无重复 tiny）；`blocked.unblockedHours` 与 block DTO/响应/i18n 中的 `cooldownUntil` 已不存在（pushPrompt 通知频控的同名 `cooldownUntil` 与本项无关），无按小时/分钟倒数 toast；失败显示 `blocked.actionFailed`「解除失败，请重试。」/ `Couldn’t unblock. Try again.` | 双端录屏 + 契约/DTO 字段检查 | 双端 |
| BLK-05 | 拒绝即拉黑、请求流与旧 rejected 会话 | A 收到 B 的 pending 请求；另有历史 rejected 中性未送达会话 | 1）Requests 卡片点 Reject → 观察确认框正文/焦点/Esc/回焦/Tab trap → 确认；2）B 在被拒后从新建会话/旧 rejected 会话发送；3）A 解除拉黑后 B 立即重新发起；4）`request_reject` 对已有 accepted 关系（含同时存在 active block）的返回；重复 reject/active block 的幂等响应；5）旧 rejected 会话 UI | 确认框标题「拒绝并拉黑？」/ `Reject and block?`，正文「对方将无法再给你发消息。拒绝后会立即拉黑；你之后可以在设置中解除拉黑，解除后对方可以立即重新发送请求。」/ 对应英文 `requests.rejectBody`（新句），初始焦点 Cancel、Escape/系统返回回焦、Tab trap、提交中焦点留 Cancel；成功移除卡片 Toast「已拒绝并拉黑」/ `Rejected and blocked`，成功后焦点移至剩余首卡操作或返回按钮（不留在已移除的 Cancel）；B 被拉黑期间发送显示 `chat.blockedSend`/`newChat.blocked`；A 解除后 B 可立即发起请求（进入 pending），不再等冷却；服务端 `request_reject` 先查 accepted → 409（即使已有 active block）；无 accepted 且已有 active block → 200 原 `blockedAt`；无 accepted 且有 inbound pending → 同 block 路径；否则 404；旧 rejected 会话顶部提示 `chat.notDeliveredNotice`「消息未送达，可重新发送。」，composer 不锁，发送仍被拉黑时按 §A 显示 alert，解除后发送成功进入待接受 | 双端录屏/截图 + 服务端响应记录 | 双端 + Cloudflare PM |
| BLK-06 | 阻塞态提示、历史可见性与文档文案 | 延续 BLK-01；两端可打开 Chat（A 拉黑方，B 被拉黑方）、Settings 文档页与 Onboarding 社区准则 | 1）A 打开被拉黑会话观察提示与消息区；2）B 重载/切换/冷启后观察持久化 blocked 失败行与 alert；3）检查 `blocked.blockConfirmSend/Undo`、`blocked.blockedToast`、`blocked.note`、`requests.rejectBody`、法律/社区条款（en×2、zh×2 共 4 处）新文案；4）全局搜索确保界面/文案无冷却/小时倒计时残留 | A：notice「你已拉黑对方。解除拉黑后可立即恢复发送。」/ `You blocked this person. Unblock to send messages again immediately.`（`chat.blockedNotice`），placeholder「已拉黑 · 无法发送」/ `Blocked · Sending unavailable`（`chat.blockedPlaceholder`），composer 禁用；effective blocked 期间只显示本人出站内容、不显示对方入站气泡/未读/摘要；解除并确认后完整双向历史恢复；B：加载/切换/重载即从最新出站 `failureKind='blocked'` 持久化行或 `outbox.errorCode='BLOCKED'` 自动派生同一条 assertive alert，无需先点重试，气泡仍只短「未送达」，不退回通用失败；最新非 blocked 动作错误优先，同一时刻只一个 assertive 错误区，错误消失后重算；新发送/重试先清旧 transient，成功后旧 alert 不继续挂；4 处条款新段落逐字正确，其余条款未变；全局 UI 无冷却/倒计时/旧单向 toast 残留 | 双端截图/录屏 + 搜索记录 | 双端 |
| BLK-07 | 已拉黑列表本地优先、保护项可见与失败关闭 | 可构造 `block_cleanup_pending`（保护项）的设备/夹具；A 有本地有效 `local_blocks` 与未决保护项 | 1）断网/读取失败打开 Settings → Blocked accounts 与 Settings 根页行值；2）恢复网络点解除，分别模拟：成功、取消、任意页 429/网络失败/超时、锁屏失锁、epoch 变化、非法 cursor/循环、前后 `/v1/block` 不一致、DELETE 失败；3）按服务端关系与 active 状态分别覆盖：active+accepted、active+requested、active+none/rejected（前后 active 且 `blockedAt` 相同）、inactive+accepted、inactive+requested、inactive+none/rejected（前后均 inactive）；4）验证保护项计数与列表 | BlockedAccounts 先按 `block_list({localOnly:true})` 本地有效 `local_blocks`（含保护项）渲染；联网/解析失败且本地有数据时保留列表/计数与可重试提示（行内或顶部），不切 error 页、不清保护锁；`blocked_count` 与行值含保护项；仅 localOnly 无数据才 error。同步/解除任一失败路径（取消、任意页 429/网络/超时/锁屏失锁/epoch 变化/非法 cursor/循环、前后 `/v1/block` 不一致、DELETE 失败）均失败关闭：保留保护项与「已拉黑」态/提示、不发成功 Toast、不执行 DELETE（DELETE 自身失败时 marker 已清但保留 `local_blocks` 保护锁，重试走正常 DELETE）。完整同步（空 cursor 串行翻页直到 `next` 为空）成功且 `block_remove` 路径 DELETE 成功后才清 `local_blocks`/保护锁、移除行并 toast（`block_list` 校准无 DELETE，同步成功即可清已 inactive 保护项）。分支：accepted（active 或 inactive）保留全部内容与 accepted 基础关系、清 marker；active 时保留 `local_blocks` 至 DELETE 成功后清锁/恢复/Toast，inactive 经 `block_list` 校准成功清 marker 并解除保护态/清保护锁。requested（active 或 inactive）保留 requested 内容（含解除后新产生请求）、只清 marker；active 时保留 `local_blocks` 至 DELETE 成功后清锁且不误报 accepted 恢复，inactive 时清 marker 与保护锁。none/rejected 且前后均 active 稳定且 `blockedAt` 相同：完整同步后才 purge 冻结旧 pending、清 marker，active 时保留 `local_blocks` 至 DELETE 成功后清锁；同步期间/之后新增或重建 pending 不清理。none/rejected 且前后均 inactive：**不清理任何内容**，仅更新基础关系（none 清陈旧 requested 基础行、rejected 落历史 rejected，均不保留 composer 锁定）、保留 messages/client_id_map/prefs/媒体，清 marker 并移除保护性 `local_blocks`；同步期间/之后新增不受影响。普通 `relations_sync` 5 页不触 marker/local_blocks；`GET /v1/block` 为完整响应（无分页），前后快照一致用于解析 | 双端录屏/截图 + 服务端/DB 状态 | 双端 + Cloudflare PM |
| BLK-08 | 服务端 pending 清理回执与推送（含双向 pending、重复 active/重复 reject） | 服务端测试夹具：A/B 互有双向 pending；另有已 delivered/terminal 行与自然过期行 | A 执行 block 或 reject；重复执行 active block / 重复 reject；等待自然过期；检查 `message_receipts` 与 B 端 WS 推送/会话显示 | block/reject 批内对未决 pending 插入 `undelivered` 中性回执（不覆盖已 delivered/terminal），仅按实际插入行向请求发送方推送（双向 pending 两侧均收到各自行）；重复 active/重复 reject 不重复清理/不重复推送；自然过期仍写 `expired`；B 端旧 pending 显示中性未送达，不泄露拉黑原因；`expireRequest` 保留 `expired`；推送数与插入行数一致 | 服务端 DB/log + B 端截图 | Cloudflare PM + 双端 |
| BLK-09 | 媒体/新建请求门禁与顺序、竞态断言 | 受控服务端配置（可观测限流桶/配额/日志）；会员与非会员各一测试身份 | 1）A、B 互相拉黑期间，B 走图片/语音上传 `POST /v1/media`（含幂等重放）与 `message_send`；2）检查 `/v1/messages` 新 id 顺序（block 先于收件人入站限流/evaluateSendGate/请求配额）与同 recipient dedup 命中补 block 检查；3）制造并发竞态（block 与收件人限流/请求配额同时发生）并记录副作用；4）解除后重试失败媒体 | 拉黑期间媒体上传在会员/头/发件人限流后、读 body 前返回 403 blocked（含幂等重放），不产生未清理孤儿/不误报媒体/会员错误；`/v1/messages` 保留早期 `(from,id)` dedup，仅同 recipient 命中且原本可 202/终态时在返回前补双向 active block 检查（active → 403 `blocked`，无 block → 沿用原响应，不再校验会员/媒体/限流/存在性/配额；recipient 不同仍 409）；正常 blocked 第 9 步返回不扣收件人桶；竞态下限流/配额可能已扣，按实际结果如实断言不可回滚；新 id 顺序为 token/地址→to→尺寸/版本/kind→media 会员→mediaIds→发件人限流→收件人存在性（403 forbidden）→双向 active block（403 blocked）→收件人入站限流→`evaluateSendGate`（无 cooldown）→请求路径（每对 1 条/首条 ≤4KiB/请求配额）→单批插入守卫；错误体 `{error:"blocked",message:"Blocked"}` 不含方向/地址/时间戳；解除后失败媒体重试复用 mediaId/rowId、无双气泡/重复上传 | 服务端日志/DB + 双端截图 | Cloudflare PM + 双端 |
| BLK-10 | 契约 v13 与关系合并/可见性 | 服务端与内核测试构建 | 1）`CONTRACT_VERSION`、命令/事件/错误码计数与 `check-contracts`；2）`GET /v1/relations`、`GET /v1/block`、block/unblock 事件与可见性；3）客户端 `merge_relations_page`：本地 none + 服务端 requested/陈旧 rejected；本地 accepted + 服务端 requested/rejected/blocked；完整同步 inactive none 清陈旧 requested；普通 sync 与完整 sync 共用合并；4）错误码 `BLOCKED` 序列化与客户端映射；5）`block_add` 本地 `local_blocks.blocked_at` 取服务端 `blockedAt`、`updated_at` 本地时间 | `CONTRACT_VERSION=13`，命令 67、事件 14、错误码 24（新增 `BLOCKED`，服务端 `blocked` 403→客户端 `BLOCKED`）；WS error 6 与关闭码不变；`GET /v1/relations` 无 active block 过滤、`toRelation` 优先级 `accepted > requestedIn > requestedOut > rejected`；`GET /v1/block` 为完整响应（无分页），前后两次快照稳定（active 与 `blockedAt` 一致）供 marker 解析；block/unblock 不向被拉黑方推 block/relation 事件，向操作方推 `relation{change,blockedCount}`；requested 覆盖本地 none/陈旧 rejected（accepted 防御性不降级），rejected 覆盖 none/requested（不降级 accepted）；完整同步 inactive none 清陈旧 requested 基础行不删历史；普通 `relations_sync` 与完整同步 helper 合并结果一致；旧 v12 未知错误码失败关闭；`block_add` 重复 active 无冷却/重拉黑取新 `blockedAt`，本地 `blocked_at` 取服务端 `blockedAt` | 单测/契约检查输出 + 服务端日志 | Cloudflare PM + 双端 |
| BLK-11 | 多端/同步时序与清理隔离 | A 有两个设备（或模拟同步时序）；存在待清理标记与同步中新请求 | 1）同步开始后冻结 `(peer, marker_id)`，同步期间新建/重建 pending；2）普通 `relations_sync` 5 页翻页中断；3）完整同步中任意页失败/429/失锁/epoch 变化；4）解除后重新拉黑（新 marker）与旧 marker 不混用 | 同步开始冻结的 `(peer, marker_id)` 只清理该轮旧 pending；同步期间/之后新增或重建的 pending 保留到下一轮；普通 `relations_sync`/UI 5 页截断只合基础关系、不触 marker/local_blocks；完整同步任一异常整轮中止、保留 marker+保护锁并返回可重试错误；`marker_id` 本机不可变不透明 token；无 `since`/时钟依赖；新的拉黑生成新 marker，不被旧 marker 清理误伤；`block_add` 重复 active 不新增 marker/不重复清理 | 双端录屏 + 单测/DB 记录 | 双端 + Cloudflare PM |
