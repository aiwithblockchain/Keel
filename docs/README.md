# Keel 文档索引

> 按模块划分目录；目录内文件用短名，模块归属看目录，不再靠文件名前缀区分。

## 模块

| 目录 | 负责内容 | 文档 |
|---|---|---|
| [`product/`](product/) | 产品定位、需求、边界、讨论纪要 | [需求](product/requirements.md)、[讨论纪要](product/discussion.md) |
| [`tech/`](tech/) | 工程架构、协议与实现要求 | [架构](tech/architecture.md)、[技术要求](tech/requirements.md)、[协议评审备忘](tech/protocol-review.md) |
| [`contract/`](contract/) | IPC 契约、命令与页面映射 | [IPC 矩阵](contract/ipc-matrix.md)、[契约 v3 草案](contract/v3-draft.md)、[媒体契约 v3（已冻结）](contract/media-v3-draft.md) |
| [`design/`](design/) | 交互基线、操作原型、品牌 | [交互设计](design/ui.md)、[操作原型](design/prototype.md)、[品牌](design/brand.md) |

可交互原型文件在 [`../prototype/`](../prototype/)，品牌资产在 [`../design/logo/`](../design/logo/)；APNs 可行性 POC 与说明在 [`../poc/apns-workers/`](../poc/apns-workers/)，仅作验证，不进入文档索引。

## 新增文档规则

- 放进对应模块目录；归属不清时先放 `product/` 或 `tech/`，评审后再调整。
- 文件名用小写 kebab-case、短名，不重复目录名（写 `design/ui.md`，不写 `design/design-ui.md`）。
- 跨文档链接一律用相对路径；移动文件时同步修正链接，并检查 `prototype/README.md` 等外部引用。
- `design/` 下的交互与原型结论以【总架构师】线的评审为准；`contract/` 下的提案在双端评审前不算冻结契约。
