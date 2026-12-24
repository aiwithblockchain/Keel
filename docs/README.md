# Keel 文档索引

> 按模块划分目录；目录内文件用短名，模块归属看目录，不再靠文件名前缀区分。

## 模块

| 目录 | 负责内容 | 文档 |
|---|---|---|
| [`product/`](product/) | 产品定位、需求、边界、讨论纪要 | [需求](product/requirements.md)、[讨论纪要](product/discussion.md)、[头像显示与默认头像（2026-12-10 已确认）](product/avatar-and-profile.md) |
| [`tech/`](tech/) | 工程架构、协议、实现计划与专题设计 | [架构](tech/architecture.md)、[技术要求](tech/requirements.md)、[协议评审备忘](tech/protocol-review.md)、[消息 MVP 计划](tech/messaging-mvp-plan.md)、[B1 生物识别内核](tech/b1-biometric-kernel.md)、[权限中心提案](tech/permission-center-proposal.md)、[Phase 4 验收矩阵](tech/phase4-matrix.md)、[Android GMS 支持面口径](tech/android-gms-scope.md)、[内核接入计划](tech/kernel-integration-plan.md)、[密钥存储方案](tech/key-storage-options.md) |
| [`contract/`](contract/) | IPC 契约、HTTP/消息契约与测试向量 | [消息 MVP 契约（S0a + S0b 冻结，2026-12-09）](contract/messaging-v1-draft.md)、[IPC 矩阵](contract/ipc-matrix.md)、[媒体契约 v3（已冻结）](contract/media-v3-draft.md)、[契约命令表（原 v3 草案，已随 S0a 对齐 v4，2026-12-09）](contract/v3-draft.md)、[测试向量](contract/vectors/) |
| [`design/`](design/) | 交互基线、操作原型、品牌、UI 风格 | [交互设计](design/ui.md)、[操作原型](design/prototype.md)、[品牌](design/brand.md)、[UI 风格规范](design/ui-style-guide.md) |
| [`acceptance/`](acceptance/) | 最终验收计划与执行范围 | [最终验收计划](acceptance/final-acceptance-plan.md) |

旧操作原型 `prototype/` 已按用户指示删除（2026-12-20）；会员页 v3 高保真见 [`design/membership-hifi-20261220.html`](design/membership-hifi-20261220.html)，交互基线见 [`design/ui.md`](design/ui.md)。品牌资产在 [`../design/logo/`](../design/logo/)；APNs 可行性 POC 与说明在 [`../poc/apns-workers/`](../poc/apns-workers/)，仅作验证，不进入文档索引。

## 新增文档规则

- 放进对应模块目录；归属不清时先放 `product/` 或 `tech/`，评审后再调整。
- 文件名用小写 kebab-case、短名，不重复目录名（写 `design/ui.md`，不写 `design/design-ui.md`）。
- 跨文档链接一律用相对路径；移动文件时同步修正链接，并检查 `prototype/README.md` 等外部引用。
- `design/` 下的交互与原型结论以【总架构师】线的评审为准；`contract/` 下的提案在双端评审前不算冻结契约。
