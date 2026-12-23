# ADR 0001 · 插件、技能与工具的职责和复用

2026-12-23 · 已采纳为设计方向，尚未实施新协议。当前安装包继续遵循 [v1 规范](../superpowers/specs/2026-12-13-aria-plugin-spec.md)与[运行时校验器](../../packages/assistant-core/src/modules/plugins/internal/manifest.ts)。实施顺序见 [T0–T7](../superpowers/plans/2026-12-23-aria-tool-retrieval.md)。

## 决策

**工具由提供方定义一次，技能按需引用，宿主按当前任务授权。** 增加一种任务做法，只需新增技能。增加一种执行能力，由工具提供方声明实现、输入约束、读写效果和数据去向。多个技能引用同一工具时，共享实现，各自保留调用来源与权限边界。

| 层 | 负责 | 边界 |
| --- | --- | --- |
| Plugin | 安装、分发、启用、版本、依赖和导出 | 安装或启用不会授予目录、账号或写入权限 |
| Tool | 一项可执行能力的契约与实现绑定 | 仅宿主能选择执行器和凭据。调用者不能改写工具的副作用声明 |
| Skill | 完成一类任务的说明、示例、必要和可选工具引用 | 不复制工具实现，不隐式调用其他技能 |
| Workflow | 有序步骤、依赖、结果引用、失败与恢复策略 | 初期仅支持串行只读步骤。以后按需扩展为无环图 |
| Agent | 根据用户目标提出技能和工具选择 | 只能在宿主提供的候选中选择，不能扩大授权 |
| Memory | 在助手范围内检索、提出引用或变更 | 复用检索思路，保留独立的引用确认与资料隔离 |

## 现有能力与限制

- [v1 清单](../../packages/assistant-core/src/modules/plugins/internal/manifest.schema.json)要求至少一个技能。同包多个技能已能引用同一工具，也允许纯文本技能。内置插件声明从本包解析工具。
- 本地安装的技能还能引用[白名单](../../packages/assistant-core/src/modules/plugins/internal/local-tools.ts)中的七项内置工具。当前要求日历工具单独使用，文件搜索和报告搜索不能混用，报告搜索必须搭配报告读取。
- [技能目录](../../packages/assistant-core/src/modules/plugins/internal/catalog.ts)从已加载技能反推内置工具集合。已安装技能优先解析自有实现，再查内置引用。缺少引用时跳过技能。可用性还受助手禁用项影响。当前未支持任意第三方之间的工具依赖。
- [执行服务](../../packages/assistant-core/src/modules/tools/internal/service.ts)已有技能和工具分版本校验。会话文件能力及日历回执有专用处理，重构必须保留这些约束。

## 目标契约

建议下一版清单支持纯技能包、纯工具包和混合包。至少提供一项技能或工具。下例是拟议字段节选，不能直接安装到 v1。

```yaml
# 提供方 files 的清单节选
id: files
version: "1.2.0"
tools:
  - id: files.read
    visibility: public
    effect: read
  - id: files.inspect_internal
    visibility: private
    effect: read
---
# 消费方 weekly 的清单节选
id: weekly
version: "1.0.0"
dependencies:
  files: "^1.2.0"
  clock: "^1.0.0"
skills:
  - id: weekly.summary
    tools: [files.read]
    optionalTools: [clock.now]
  - id: weekly.review
    tools: [files.read]
```

两个技能共用 files.read，不复制实现。clock.now 缺失时，summary 可请用户提供日期。files.read 缺失时，两者都应显示对应原因。private 默认仅包内可见，public 只允许其他包声明依赖。即使声明 public，宿主仍可限制脚本、外部网络或特定设备能力的导出。

### 独立接口

下面是职责草图。注册写入只开放给宿主装配过程，模型和插件代码只能看到经过裁剪的描述。通过运行时构造参数注入实现，避免全局可变目录。

```ts
interface ToolRegistry {
  resolve(ref: ToolRef): ToolDefinition | undefined
  list(scope: Scope): readonly ToolSummary[]
}
interface SkillRegistry {
  resolve(ref: SkillRef): SkillDefinition | undefined
  list(scope: Scope): readonly SkillSummary[]
}
interface DependencyResolver {
  resolve(skill: SkillRef, snapshot: CatalogSnapshot): Resolution
}
interface ToolExecutor {
  execute(call: AuthorizedCall, signal: AbortSignal): Promise<ToolReceipt>
}
```

- **注册**　宿主先验证包来源、命名空间和声明，再构造工具、技能两张表。工具可独立存在，无需虚构占位技能。相同身份的不同实现拒绝覆盖。完整校验后原子发布目录快照。
- **依赖解析**　只查当前工作区和助手已启用的版本。范围声明用于兼容检查，运行时锁定提供方、精确版本、工具 ID、包摘要和契约摘要。首版不自动下载、升级、换源或并装冲突版本。必需依赖缺失、禁用、未导出、版本冲突或循环依赖时阻止受影响技能启动，返回依赖路径与处理建议。可选依赖丢失时移除对应工具并提示降级。
- **权限与检索**　先按用户、助手、会话、接收方和策略生成可见集合，再交给 Retriever 排序。检索只返回引用和分数。需要授权的候选可以触发宿主既有审批流程。禁止项不向模型披露。不得把查询候选变成实际调用。
- **去重**　同一步、同一工具绑定、相同有效资源范围与审批约束才合并模型声明，并保留所有引用来源。范围不同则分阶段处理，不做权限并集。两个技能分别要求读取不同文件时仍需独立验证每次调用。声明去重不能用于复用写入结果。
- **执行**　宿主按本轮实际提供的映射校验工具名、参数、当前版本和授权。审批绑定到具体动作与目标。插件升级、撤权、切换助手或接收方后使旧映射失效。重新解析前不沿用旧批准，未知写入结果先核对回执。
- **审计**　记录任务、阶段、消费技能、提供插件、工具、精确版本、授权决策与回执引用。常规链路避免存储密钥、正文、完整参数与本机路径。

## 组合与迁移

以“整理周报并找一个复盘时间”为例。工作流先执行 weekly.summary，再执行 calendar.schedule 的查询阶段。第二步只接收必要时间条件，不传报告原文。创建日程须另行确认。首期不允许技能通过提示词递归调用其他技能，也不将多个技能的所有工具合并交给模型。

1. 为 v1 建适配器，保持现有白名单、版本、禁用和特殊组合规则。不能将旧工具批量改为公开导出。现有安装包和历史记录不重写。
2. 新协议单独校验并显式启用。安装预览展示依赖来源、版本、缺失项和权限变化。禁用或卸载前列出受影响技能。允许撤权立即生效，不让反向依赖阻止禁用。
3. 在同一批模拟任务上比对目录、模型请求和回执。回退时恢复 v1 解析器，暂停依赖新协议的任务并保留记录。不得把缺失依赖自动映射为同名工具。

## 取舍

独立注册可避免每个技能重复维护工具参数和权限声明，也能让纯工具包独立演进。代价是需要维护依赖诊断、版本快照和迁移测试。先支持显式引用与单活动阶段，暂缓自动安装依赖、自由递归、并行写入和跨用户共享。等存在明确的跨包需求并通过权限回归后再扩大开放。
