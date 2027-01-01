# Aria 文档导航

先选择你正在使用的工作区。Mac 本机、浏览器和远端账号有独立的会话与配置。需要判断某个功能能否使用时，先查[能力矩阵](capabilities.md)。

## 使用 Aria

| 我想做什么 | 操作指南 |
| --- | --- |
| 首次运行 | [Mac 构建与首次使用](user-guide/desktop.md) · [Web 与远端账号](development/web.md) |
| 选择模型和继续任务 | [配置提供方](user-guide/models.md#管理模型) · [同机交接](user-guide/models.md#同机对话交接) · [对话、调用链路和命令](user-guide/chat.md) · [任务中心与人工验收](user-guide/workflows.md) |
| 使用本机资料 | [目录与检索](user-guide/files.md) · [个人记忆](user-guide/memory.md) · [系统日历](user-guide/calendar.md) |
| 修改项目 | [直连修改、验证与撤销](user-guide/projects.md) · [Codex 原生能力](user-guide/codex.md) |
| 扩展能力 | [技能导入与插件安装](user-guide/plugins.md) · [资源中心](development/registry.md) |
| 排查失败 | [常见问题](user-guide/troubleshooting.md) · [权限与数据流向](architecture/permissions.md) |

## 理解和开发 Aria

| 问题 | 维护位置 |
| --- | --- |
| 为谁做、有哪些边界 | [产品定位](product.md) |
| 目前能用什么、下一步做什么 | [能力矩阵](capabilities.md) · [路线图](roadmap.md) |
| 当前实现如何工作 | [系统架构](architecture/overview.md) · [任务执行](architecture/agent-runtime.md) · [权限与数据](architecture/permissions.md) |
| 为什么这样设计 | [架构决策](decisions/README.md) |
| 如何开发和验证 | [构建与插件开发](development/setup.md) · [回归测试](development/testing.md) · [效果评测](evaluation/README.md) |
| 如何准备首次发布 | [发布流程](development/release.md) · [验收记录](delivery.md) |

## 文档维护约定

- 用户可见行为变更时，更新对应指南和能力矩阵。涉及数据或权限时，同步更新权限说明、相关决策和回归用例。
- 当前行为以对应版本的代码和可复现验证为准。架构页解释实现，决策记录解释取舍。发现差异时明确标为限制或未验证，不能从设计提案推断功能已上线。
- 路线图统一维护优先级、依赖和退出条件。专项只描述具体方案。实测结果进入验收记录，注明基线、运行环境和未覆盖部分。
- `roadmap.md`、`capabilities.md`、`architecture/overview.md` 和 `delivery.md` 写明同一实现基线。合并到 main、更新依赖或提交新的实测后同步这四处，并核对依赖版本在 CI 与文档中一致（由 docs/check-consistency.mjs 校验）。
- 新设计写明日期、适用端、状态及替代关系。状态依次可用「提案」「已采纳」「已实施」「已替代」「归档」。部分实施时逐项标注。
- 不将构建产物写成仓库下载链接。示例使用合成数据，链接采用相对路径。提交前运行[文档检查](development/testing.md#文档检查)。
