# 设计规格与专项方案

[文档首页](../README.md) · [现行架构](../architecture/overview.md) · [决策](../decisions/README.md) · [交付记录](../delivery.md)

这里按用途索引日期文档，文件保留原路径。已替代部分仅供追溯。文中的版本号可能是文档修订号，不能据此推断客户端版本。

| 文档 | 状态与阅读范围 |
| --- | --- |
| [Aria 同机对话交接（Handoff）Implementation Plan](../superpowers/plans/2026-12-21-aria-handoff.md) | 历史交接方案。已交付 H1–H7。 |
| [Aria 个人记忆召回计划](../superpowers/plans/2026-12-21-aria-memory-recall.md) | 并行实验。区分草稿建议和发送后检索。 |
| [Aria 多 Agent 编排计划](../superpowers/plans/2026-12-22-aria-agent-orchestration.md) | 未排期提案。先评估只读分工收益。 |
| [Aria 退出 Codex 专用网关的实施计划](../superpowers/plans/2026-12-22-aria-codex-gateway-retirement.md) | 历史退出方案。已实施 G1–G4。 |
| [Aria Desktop 与 Web 解耦实施计划](../superpowers/plans/2026-12-22-aria-desktop-web-decoupling.md) | 历史解耦方案。以最终交付行为为准。 |
| [Aria 技能与工具注册、复用及检索计划](../superpowers/plans/2026-12-23-aria-tool-retrieval.md) | 分阶段规划。优先 T0、T1，后续能力有前置条件。 |
| [Aria 个人 AI 助手设计草案](../superpowers/specs/2026-12-13-aria-design.md) | 历史设计。统一调度和共享会话已被独立工作区替代。 |
| [Aria 内部模块设计与契约](../superpowers/specs/2026-12-13-aria-module-contracts.md) | 参考契约。模块职责仍可参考，类型签名以源码中的 contract 为准。 |
| [Aria 插件接入与运行规范](../superpowers/specs/2026-12-13-aria-plugin-spec.md) | v1 协议参考。新协议以 [ADR 0001](../decisions/0001-plugin-capabilities.md) 为方向，尚未开放。 |
| [Aria 敏感操作的代码执行与审计](../superpowers/specs/2026-12-13-aria-sensitive-actions.md) | 部分替代。日历和外部副作用仍需逐次确认。Mac 目录写入、补丁和已识别项目命令的例外见 ADR 0002。 |
| [Aria 首版技术选型与实现路径](../superpowers/specs/2026-12-13-aria-stack.md) | 历史选型。阶段顺序、目录布局和配对路径仅代表当时方案。 |
| [第四阶段 · 日历写入、回执核对和机器人契约](../superpowers/specs/2026-12-14-aria-calendar.md) | 日历流程参考。文中配对和远程设备描述仅适用于旧客户端。新版使用本机日历。 |
| [第三阶段 · 个人电脑与助手授权](../superpowers/specs/2026-12-14-aria-device.md) | 旧客户端兼容协议。新版 Mac 不提供 Web 配对。 |
| [Aria 第五阶段 · 插件管理与流式对话](../superpowers/specs/2026-12-14-aria-plugins-streaming.md) | 交互参考。旧设备相关条款仅适用于兼容路径。 |
| [Aria 本机运行、独立 Web 与技能和模型仓库设计](../superpowers/specs/2026-12-15-aria-desktop-runtime-design.md) | 历史运行时方案。仓库 API 可供参考，旧站点导入、配对与工具共享已退出新版 Mac。 |
| [Aria 对话插件契约与接入规范](../superpowers/specs/2026-12-19-aria-conversation-plugin.md) | 现行宿主对话插件契约。仅适用于受信任的内置插件。 |
| [Aria 会话设计与实施计划 · 模型选择、工具摘要、调用链路与 Handoff](../superpowers/specs/2026-12-20-aria-model-provider-handoff-plan.md) | 历史会话方案。最终行为见交付记录。 |
| [初版设计评审](2026-12-13-aria-design-review.md) | 已归档，仅保留当时风险与备选方案。 |

查看[审计和回执示例](../examples/)时请注意，这些是独立可运行的示例，不能替代生产链路验收。
