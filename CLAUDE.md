# Keel 项目协作规则

## 会话协作模式（强制）

本项目由多个 Claude 会话协作。**平台项目经理会话（`iOS 开发经理`、`Android 开发经理`）不得直接执行耗时工作。**

- 代码通读、检索、实现、构建、测试、门禁、diff 核对，一律交给 Agent 子 agent 执行；子 agent 不再往下开子 agent。
- PM 只做：拆解任务、给子 agent 下指令、审阅子 agent 结果、向主项目经理短回复上报。
- 每完成一个子任务立即结束回合、检查新消息；不要连续长作业，否则跨会话消息会被阻塞。
- 子 agent 的写入算 PM 的写入。同一时刻只允许一个实现会话写**同一批文件**；可并行的前提是文件范围完全不重叠，并由平台 PM 登记并行批次；子 agent 的结果由 PM 核过再上报。
- 只读评审会话可并行；同一工作项的评审发回原评审会话，不重复新建。
- **每个平台至少保持两个开发执行子会话（fork，命名体现角色）**：任务拆成小阶段，一个阶段一个写入范围（约半天到一天），不要把整批工作压给单个子会话，避免上下文过大引发幻觉（2026-12-11 用户要求）。
- **阶段化交付与评审门禁**：每个小阶段完成即交评审（Android/共享 UI 交 bob，iOS 交 clark），评审通过后才进入下一阶段；评审意见逐条回填或说明不采纳理由。

## 开发约定

- 平台开发直接写主树 `main`：不开平台分支、不做分支合并与合并后重验。
- 同一时刻只有一个实现会话写同一批文件；不同文件范围的并行须由平台 PM 事先登记；共享构建清单（根 `Cargo.toml`、根 `package.json`/lock、共享 crate 与 `packages/ui` 的清单/tsconfig）只由主项目经理会话修改。
- 先不推送远端；未经用户明确指示不执行 `git push`。
- 安全相关失败必须失败关闭；助记词预览期间保留 `FLAG_SECURE`。
- **编译与测试由主 PM 执行（2026-12-12 用户授权）**：`cargo test`、`npm test`、typecheck、构建等命令由主 PM 直接运行，不再把命令转用户等待；测试范围按改动收敛（定向测试），全面回归留到上线前统一做。
- **iOS 构建禁止用 `skip-rust-build` 绕过 Rust 编译（2026-12-25）**：不得把 `project.pbxproj` 的 `Build Rust Code` 临时改成 `echo skip-rust-build` 后直接 `xcodebuild`，否则 Xcode 会直接链接 `client/ios/src-tauri/gen/apple/Externals/arm64/<configuration>/libapp.a`，容易混装旧 Rust 内核（新版本号/Swift 壳 + 旧内核）。曾因旧内核不认已被迁移到 schema v11 的 `messages.db`，真机报 `UnsupportedSchema(11)` → `INTERNAL`，聊天页显示「会话加载失败 · 错误编号 INTERNAL」。真机构建必须走正常 `tauri ios build`（`npm run tauri:ios:debug:device` / `ios-archive.sh`），由 `Build Rust Code` 完成 Rust 编译；如确需绕过，必须先手动 cargo 构建并覆盖对应的 `libapp.a`，再校验新库已生效（如 `strings .../libapp.a | grep local_blocks` 与构建产物时间/哈希一致）。
- **验收由平台 PM 自动执行**：APK/iOS 构建、模拟器/真机安装启动、XCUITest、设备与容器检查等验收类命令，由平台 PM 派子 agent 直接运行并回报（跨会话消息被阻塞时先结束回合）。报告写明设备 serial 或 UDID、系统版本与结果，按设备分开列。
- **验证命令由主 PM 下发**：用户 2026-12-12 已授权——主 PM 直接下发验证/放行命令，平台会话按主 PM 的放行执行，不必再等用户本人逐项确认。
- **设备口径**：iOS 优先模拟器，Android 优先真机；派发时写明设备 serial，报告按设备分开列。
- 任务粒度：一个任务一个写入范围、不超过一天；完成即报告（改动文件、测试输出、未决问题）。
