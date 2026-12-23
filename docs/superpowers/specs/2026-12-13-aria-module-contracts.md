# Aria 内部模块设计与契约

> 参考契约。模块职责仍可参考，类型签名以源码中的 contract 为准。 [当前架构](../../architecture/overview.md) · [权限说明](../../architecture/permissions.md)

2026-12-13 · v0.5 · 配套[总体设计](2026-12-13-aria-design.md)和[技术选型](2026-12-13-aria-stack.md)

## 1. 助手内部如何分工

**每项业务事实只有一个模块负责修改。** 其他模块经公开契约取得只读结果或提出请求。四个核心模块运行在同一个 NestJS 进程内，Web、机器人和设备协议留在外围。

| 核心模块 | 它回答的问题 | 独占的数据与规则 | 明确不负责的事 |
| --- | --- | --- | --- |
| Conversations 会话管理 | 用户和助手说过什么？ | 会话归属、原始消息、顺序、消息去重、可回放的步骤事件 | 不判断任务完成，不改写原文做压缩 |
| Tasks 任务管理 | 用户要做什么，做到哪一步？ | 目标、已知条件及来源、待答问题、技能版本、任务状态、修订号、确认、调用与尝试、恢复和重试规则 | 不拼提示词，不调用模型或工具 |
| Context 上下文管理 | 这次模型调用应该看见什么？ | 历史选择、权限过滤、输入预算、Compact 策略、摘要及覆盖位置 | 不修改任务事实，不代替用户授权，不执行工具 |
| Agent 流程编排 | 收到消息或回执后，该请谁处理？ | 协调用例、调用顺序、事务范围、结果路由 | 不保留第二份任务状态，不实现压缩、检索或重试规则 |

**划分依据**　同一个会话可以先后处理多个任务。同一个任务可能因为追问、工具返回而多次请求模型。每次模型看到的上下文都可以不同。丢掉一次组装好的上下文后，仍能从原始消息、有效摘要和任务快照重新构建，任何已完成的写入都不会因此重做。

### 1.1 用“明天下午写周报”看四个模块

| 时刻 | Conversations | Tasks | Context | Agent |
| --- | --- | --- | --- | --- |
| 用户说“明天下午帮我留一段时间写周报” | 保存用户原话和时间 | 记录目标、具体日期和缺少的时长 | 为意图识别准备最近对话，为决策补入日历技能 | 请求识别意图、检索技能，再请求模型决策 |
| 助手问“留多久？” | 保存提问原文并发布等待事件 | 进入 `waiting_input`，记录待答字段 | 无需再请求模型 | 结束本次处理，等待下一条输入 |
| 用户刷新后回复“一小时” | 按消息 ID 去重并保存原话 | 沿用任务，补充 60 分钟，保留日期和标题 | 让模型看到上次的问题和本次回答，长历史按预算压缩 | 恢复原任务，复用有效技能并安排查询 |
| 用户改为“三点开始” | 保留两次表达 | 更新开始时间，作废旧查询和确认，保留时长 | 使用最新事实，旧摘要不能覆盖这次修正 | 按新条件重新查询，展示新的确认卡 |
| 写入已成功，随后模型汇总超时 | 保留成功步骤和汇总错误 | 保存真实回执，下一步仅允许重新汇总 | 从回执提取可展示字段 | 只重试汇总，不重复创建日程 |

### 1.2 四个模块的内部边界

**Conversations**　消息记录区分用户原话、助手回复和工具交互。消息使用 `messageSeq` 排序，时间线使用独立的 `seq`。同一次模型调用可以产生多条进度事件。界面回放进度不会把这些事件当作新的对话输入。删除或订正历史时记录来源版本变化，供 Context 判断摘要能否继续使用。

**Tasks**　内部按任务状态转移、条件合并、执行记录与恢复策略分工。对外接收明确的业务动作，如补充条件、等待回答、记录调用结果、确认或取消。拒绝通用的 `setStatus` 和任意字段覆盖。每次变更检查前置状态、修订号和幂等键，返回新快照与需要展示的事实。等待用户期间只保存状态，进程重启后仍能继续。

| 输入动作 | Tasks 检查什么 | 返回给 Agent 的处理结果 |
| --- | --- | --- |
| 补充条件 | 是否对应当前问题、值和单位是否合法、消息是否处理过 | 更新有效事实，信息足够时继续，缺少条件时保留问题 |
| 修改条件 | 哪些查询、待执行调用和确认依赖旧值 | 只失效相关结果，已生效的写入保留回执 |
| 确认写入 | 是否在等待确认、卡片是否过期、目标和参数是否一致 | 保存一条待派发调用，重复确认返回原记录 |
| 工具超时 | 调用类型、尝试次数、前次是否停止、写入结果是否确定 | 返回下次可尝试时间、待核对状态或终止原因 |
| 请求完成 | 必需的执行依据是否齐全，是否还有结果未知的写入 | 允许完成，或返回需要核对的调用 ID |

**Context**　内部拆为历史选择、预算计算、摘要维护和输入组装。每次调用根据目的选材，先核对用户、助手、数据授权及模型接收范围，再计算预算。压缩阈值、保留轮次和失败行为沿用[Compact 规范](2026-12-13-aria-plugin-spec.md)。生成摘要使用独立的无工具模型契约，避免压缩再次触发上下文组装。

| 调用目的 | 必须提供 | 排除内容 |
| --- | --- | --- |
| 意图识别 | 最新输入、待答问题、必要的在途任务事实和近期历史 | 未选中的技能全文、执行凭据 |
| 下一步决策 | 当前目标、有效事实、选中技能、允许使用的工具定义、必要的结果 | 已失效条件、其他助手的数据和过期结果 |
| Compact | 旧摘要、尚未覆盖的完整历史轮次、必要的事实和来源编号 | 当前未完成的工具往返、执行权限、无关文件原文 |

**Agent**　内部区分处理用户消息、执行斜杠命令、处理审批、吸收工具回执和恢复中断任务五个入口。它根据 Tasks 返回的允许动作调用其他模块。一次执行到达追问、等待权限、等待确认或结束时即返回。任何等待都不能只存在于内存调用栈中。

## 2. 契约与依赖方向

下表是允许的业务依赖。箭头从契约使用方指向提供方。返回值和回执订阅沿原有契约传递，不新增反向依赖。模块内部实现只允许由所属模块使用。

| 模块 | 公开契约与代表操作 | 允许依赖 |
| --- | --- | --- |
| Agent | `AgentCommands.submit / remove`、`AgentQueries.snapshot / events / toolCall`、`UserActions.act` | Conversations、Tasks、Context、Access、Models、Plugins、Tools、Audit 的删除记录接口 |
| Conversations | `ConversationLog.append / record / broadcast / snapshot / events`、`HistoryReader.read` | 无 |
| Tasks | `TaskManager.current / apply / due`、`WritePreparations.freeze`、`WriteDecisions.confirm / reject`、`ExecutionPermits.claim`、`ExecutionReceipts.record`、`TaskSettings` | Audit |
| Context | `ContextManager.prepare / compact / invalidate / progress`、`ContextSettings` | Conversations、Access、Models |
| Access | `Identity.authenticate`、`AccessPolicy.check`、`PermissionRequests.request`、`PermissionDecisions.decide`、`AccessSettings` | Audit |
| Models | `ModelPort.profile / interpret / decide`、`SummaryModel.summarize`、`ModelRequestLog.search`、`ModelSettings.list / change / probe / select`、`LocalModels.subscribe / claim / deliver` | Audit 的模型配置审计接口 |
| Plugins | `SkillCatalog.search / load`、`ToolCatalog.resolve`、`PluginSettings` | 无 |
| Tools | `ToolPreparation.prepare`、`ToolExecution.dispatch / cancel / status / receipts / ack` | Access、Plugins、Devices、Tasks、Audit |
| Devices | [第三阶段](2026-12-14-aria-device.md)提供 `DeviceTransport.ready / read / acknowledge`、`DeviceManagement.status / issue / change` | Access、Audit |
| Audit | `AuditWriter.append / appendDetached`、`AuditReader.search`、`DeletionAudit.recordDeletion` | 无 |
| Channels | HTTP、SSE、预留机器人入口，不导出内部业务服务 | Agent、Access、Tasks、Context、Models、Plugins、Devices、Audit |

**按用途授权。** 同一模块的设置、决策和执行接口分别绑定不同令牌及实现。以下是允许注入的契约。仅用 TypeScript 缩小对象类型无法限制运行时方法。

| 消费方 | 允许注入的业务契约 |
| --- | --- |
| Channels 对话入口 | `Identity`、`AgentCommands`、`AgentQueries` |
| Channels 已认证用户操作 | `Identity`、`UserActions`、`AuditReader`、`ModelRequestLog` |
| Channels 设置入口 | `Identity`、`TaskSettings`、`ContextSettings`、`AccessSettings`、`ModelSettings`、`PluginSettings`、`DeviceSettings`、`AuditWriter` |
| Agent 对话编排 | `ConversationLog`、`TaskManager`、`ContextManager`、`AccessPolicy`、`PermissionRequests`、`ModelPort`、`SkillCatalog`、`ToolPreparation` |
| Agent 用户审批处理器 | `ConversationLog`、`TaskManager`、`AccessPolicy`、`PermissionDecisions`、`WriteDecisions` |
| Agent 派发与回执处理器 | `ConversationLog`、`TaskManager`、`ToolExecution`、`ExecutionReceipts` |
| Agent 删除会话 | `ConversationLog.remove`、`TaskManager.removeConversation`、`ContextManager.removeConversation`、`ModelPort.removeConversation`、`ToolExecution.next` 的取消分支、`DeletionAudit.recordDeletion` |
| Context 上下文组装 | `HistoryReader`、`AccessPolicy`、`SummaryModel` |
| Tasks 状态变更 | `AuditWriter` |
| Access 权限判断及变更 | `AuditWriter` |
| Tools 执行器 | `AccessPolicy`、`ToolCatalog`、`DeviceTransport`、`WritePreparations`、`ExecutionPermits`、`AuditWriter` |

**Access 内部切换策略。** `permissions.enabled` 按用户保存，默认 `false`。Nest 始终注入同一个 `AccessPolicy` 契约。只有 Access 读取开关，Agent、Context 和 Tools 均调用 `AccessPolicy.check`，不得自行跳过检查。输出包括判定、原因码和 `policyRevision`。

- 默认先校验身份、归属、工具、用户绑定、设备与数据接收范围，只返回 `allow` 或 `deny`。开启后再核对助手授权，基础范围内确实可申请时才返回 `request`。无法取得有效策略时拒绝。
- Agent 只在收到 `request` 时调用 `PermissionRequests.request`。关闭时该契约和 `PermissionDecisions.decide` 均在 Access 内拒绝调用，返回 `PERMISSIONS_DISABLED` 并审计。写入的 `WriteDecisions` 与 `ExecutionPermits` 始终生效。
- 设置处理器通过 `AccessSettings` 获取和修改本人开关。Access 校验版本并提交变更及审计。Agent 恢复等待任务时经 `AccessPolicy` 核对策略版本，用 `TaskManager` 作废旧卡并提示重新确认。Tools 派发前独立复核，Context 复用摘要前再次检查。详见[切换规则](2026-12-13-aria-plugin-spec.md)。

**敏感操作由代码独立处理。** 对话编排只能保存提案和按策略发起权限申请。用户审批处理器只接受已认证的独立动作，不能注入模型或上下文接口。任务通用接口 `TaskManager.apply` 不接受批准、标记已确认或直接设置写入成功的动作。派发处理器只传调用引用，Tools 按 `ExecutionPermits.claim` 领取符合条件的冻结参数。只有派发与回执处理器持有 `ExecutionReceipts.record`，它校验执行端回执后才能记录实际结果。详见[敏感操作与审计](2026-12-13-aria-sensitive-actions.md)。

Audit 独占审计记录，`AuditWriter` 只接受本模块允许的事件种类，事件来源由宿主绑定。查询接口按当前用户隔离。所有敏感设置变更通过受信任的设置处理器在同一事务内调用对应设置契约与审计契约。模型、插件、上下文和普通对话均不能读写审计表。

Agent 把任务快照映射成 Context 需要的最小事实集合。**Context 与 Tasks 之间没有直接依赖。** Context 只能通过 HistoryReader 读取会话历史，不能追加聊天消息。Tasks 可以在完全没有模型、Web 和设备的环境里独立测试。

Models 持有服务端模型入口、代理、密钥引用及会话的模型选择。本机直连只保留随机引用、协议和预算，Channels 通过 `LocalModels` 转发同一会话内的调用通知、请求和响应。客户端持有本机地址和凭据。Models 按用户、助手和会话解析对话与压缩入口。会话选择通过 `ModelSettings.select` 进入，组合层协调 Agent 的会话锁、Access 的敏感历史检查和 Context 的摘要失效操作。Plugins 持有技能索引、启用关系和工具定义。Tools 持有受信任的服务端执行器，派发前再次校验权限。Access 管理用户、助手、授权及申请。Devices 负责配对、设备能力、WSS 和未确认回执。Channels 只转换外部请求与事件。

## 3. 任务管理与上下文管理如何协作

### 3.1 契约传什么

以下为一次“补充时长后继续决策”的契约片段。省略其他动作和字段。任务快照归 Tasks 所有，Context 使用自己的输入结构，二者通过 Agent 显式映射。

```ts
// modules/tasks/contract/index.ts
export const TASK_MANAGER = Symbol('tasks.manager')

export type TaskSnapshot = Readonly<{
  taskId: string
  revision: number
  goal: string
  facts: Readonly<Record<string, string>>
  pendingQuestion?: string
}>

export type SupplyFact = Readonly<{
  kind: 'supply_fact'
  userId: string
  assistantId: string
  conversationId: string
  taskId: string
  expectedRevision: number
  messageId: string
  field: string
  value: string
}>

export interface TaskManager {
  apply(input: SupplyFact): Promise<
    | { ok: true; snapshot: TaskSnapshot }
    | { ok: false; code: 'STALE_REVISION' | 'INVALID_TRANSITION' }
  >
}
```

```ts
// modules/context/contract/index.ts
export const CONTEXT_MANAGER = Symbol('context.manager')

export type PrepareContext = Readonly<{
  userId: string
  assistantId: string
  conversationId: string
  throughMessageSeq: number
  purpose: 'intent' | 'decision'
  profileId: string
  profileRevision: number
  contextWindow: number
  maxOutputTokens: number
  goal?: string
  taskRevision?: number
  facts: Readonly<Record<string, string>>
  pendingQuestion?: string
  skillInstructions?: string
  tools: readonly Readonly<{ id: string; description: string; inputSchema: object }>[]
  results: readonly Readonly<{ callId: string; content: string }>[]
}>

export type ContextManifest = Readonly<{
  purpose: 'intent' | 'decision' | 'compact'
  templateVersion: string
  throughMessageSeq: number
  messageSeqs: readonly number[]
  summaryRevision?: number
  taskRevision?: number
  factsHash: string
  skill?: Readonly<{ id: string; version: string }>
  toolVersions: readonly string[]
  resultRefs: readonly Readonly<{ callId: string; attempt: number }>[]
  runtime: Readonly<Record<string, string>>
  contentHash: string
}>

export interface ContextManager {
  prepare(input: PrepareContext): Promise<
    | { ok: true; messages: readonly Readonly<{ role: string; content: string }>[]
        inputTokens: number; summaryRevision: number; policyRevision: number; manifest: ContextManifest }
    | { ok: false; code: 'BUDGET_EXCEEDED' | 'ACCESS_CHANGED' | 'STALE_HISTORY' }
  >
}
```

字段值以时长为例。正式契约按技能定义校验事实类型、单位和来源。所有操作使用经校验的用户与助手作用域，不能仅凭任务 ID 授权。Agent 经 `ModelPort.profile` 获取入口的非敏感预算参数，传给 Context。工具定义和结果片段计入同一次预算。禁止传入仓储对象、未过滤的调用参数、完整的权限记录或模型密钥。

### 3.2 追问后恢复

```mermaid
sequenceDiagram
    participant A as Agent 编排
    participant C as Conversations 会话
    participant T as Tasks 任务
    participant X as Context 上下文
    participant M as Models 模型
    A->>C: append 保存“一小时”，取得消息序号
    A->>T: current 读取待补充的任务
    A->>X: prepare 意图识别，传待答问题和消息上限
    X->>C: read 读取授权范围内的历史
    opt 达到预算阈值且有可压缩历史
        X->>M: summarize 仅压缩早期轮次
        M-->>X: 带来源的候选摘要
        X->>X: 校验并保存有效摘要
    end
    X-->>A: 本轮可用输入
    A->>M: interpret 判断为补充时长
    A->>T: apply 按预期修订号补充 60 分钟
    T-->>A: 新快照，保留原日期和标题
    A->>X: prepare 决策，传新事实和技能说明
    X-->>A: 重新计算预算后的输入
    A->>M: decide 请求下一步动作
    M-->>A: 建议查询空闲时段
```

**三个独立的版本。** 消息序号确定本轮输入的上限，任务修订号防止旧决策覆盖用户改口，摘要修订号避免并发压缩互相覆盖。时间线事件序号只服务展示。Agent 在调用模型前核对权限和入口版本，采纳结果前再检查任务、会话和授权是否仍有效。版本不符时丢弃失效建议，按最新状态重建输入。

**冲突与失败。** 用户最新的明确修正先经 Tasks 校验入账，随后按任务事实组装上下文。与已生效事实冲突的摘要不得送入决策。Compact 失败且原输入仍可容纳时继续使用原文，否则保留任务并提示缩小输入。重试压缩不会递增工具尝试次数，也不会消费写入确认。删除消息、撤回权限或更换模型接收方后，Context 在复用摘要前重新验证来源及授权，失效时重建。

### 3.3 模型请求记录

**模型看到的内容都有记录。** 每次意图识别、决策和 Compact 请求，都必须能用已保存的数据完整重建实际发送的输入。Context 在 `prepare` 时返回输入清单 `ContextManifest`，列出本次用到的消息序号、摘要修订号、任务修订号与事实哈希、技能及工具版本、工具结果引用（调用 ID 和尝试序号）、提示模板版本、运行时值（如当前时间和时区）以及整体内容哈希。Context 不能放入清单无法引用的内容。新增一类模型输入时，要先定义它的清单字段和存储来源。

Models 独占模型请求记录。`ModelPort` 和 `SummaryModel` 随请求接收清单，每次尝试写一条记录，成功、失败、重试和取消的尝试都要记。

| 字段 | 内容 |
| --- | --- |
| 关联 | 用户、助手、会话、任务、轮次、步骤、用途、尝试序号 |
| 去向 | 模型入口 ID 及修订号、协议格式、实际请求的主机名、模型名 |
| 输入 | 完整清单和内容哈希，不保存拼装后的正文 |
| 结果 | 状态与错误码、输入输出 token 数、耗时、被采纳的动作类型 |

- **先记再发。** 发送前用独立连接写入一条 `sent` 记录，返回或取消后更新结果。进程崩溃留下的未结记录，在恢复扫描时标记为 `interrupted`。这样即使请求中途失败，也能查到数据已经发往哪个入口。
- **只有采纳的输出进入历史。** 失败、重试、被取消或因修订号变化被丢弃的尝试只留记录，不进入后续模型输入。
- **来源保留到会话删除。** Tasks 按修订号只追加事实变更，Context 保留被替换的旧摘要，Plugins 保留已安装版本的技能正文和工具定义。重建时按清单读取来源、重新拼装并比对内容哈希。删除会话时记录随之清理。
- **用户可以核对去向。** Web 的步骤详情经 `ModelRequestLog.search` 查询本人记录，展示这次发往哪个入口、引用了哪些消息和工具结果，便于核对本机数据实际发给了谁。页面只显示来源列表和元数据，不展示系统提示或拼装后的正文。
- 模型请求记录不能代替审计，也不写入 Audit。权限、确认和写入仍按[敏感操作与审计](2026-12-13-aria-sensitive-actions.md)记录。

## 4. 数据一致性与外围接入

**一个表只有一个读写方。** 其他模块经契约提交命令或查询，只接收 DTO。禁止跨模块 SQL、联查其他模块的表或复用仓储。Agent 负责划定用例事务，业务数据写入由各自模块完成。

**删除对话。** 当前单实例服务先核对会话归属，暂停该会话的新派发，通知正在执行的读取或模型请求中止并等待退出。等待期间不持有事务。随后锁定会话调度记录，取消待执行读取，写入只包含用户、助手、会话编号和时间的删除审计。各模块在同一事务内清理任务及回执、摘要、模型请求记录、提交去重记录、调度队列、消息和时间线。任一步失败则回滚并恢复调度。成功后通知订阅方关闭事件流。原有脱敏审计保留，已删除会话的网页接口不再返回这些记录。

**查看工具调用。** `AgentQueries.toolCall` 校验作用域后通过 `ToolExecution.detail` 和 `ReadLedger.detail` 读取调用与有序尝试。Tools 只返回对应工具版本允许展示的字段。原始派发记录、模型调用标识、凭据和未通过校验的参数不进入网页。查看旧回执不调用模型、工具或外部服务。

| 用例 | 同一短事务内 | 事务提交后 |
| --- | --- | --- |
| 接收消息 | Conversations 校验归属、去重并追加消息，Tasks 记录待处理输入及所属任务 | Agent 按待处理记录启动或恢复流程 |
| 等待用户 | Tasks 保存待答问题和等待状态，Conversations 保存助手提问及步骤事件 | Channels 订阅已提交的事件，进程无需挂起等待 |
| 切换权限开关 | Access 经 `AccessSettings` 校验用户及预期策略版本，保存开关、作废旧授权和申请、追加变更审计。相同值不重复提交 | 设备同步新版本。Agent 在恢复扫描和打开任务时核对等待记录，失效的审批与确认转为等待用户继续，禁止自动派发 |
| 授权审批（仅开启时） | Access 记录审批和审计，Tasks 校验修订号并更新等待状态，Conversations 追加事件。任一步失败全部回滚 | 同步设备授权，继续前再次校验 |
| 写入确认 | Tasks 核验并消费本次确认、保存待派发调用并写审计，Conversations 记录步骤 | Agent 提交调用引用，Tools 领取、复核权限与版本、保存派发审计后执行 |
| 收到工具回执 | Tasks 按调用、尝试及修订号记录结果和审计，Conversations 保存授权允许的摘要和事件 | Agent 确认回执，必要时再次准备模型输入 |
| 保存最终答复 | Tasks 核对结果依据并完成任务，Conversations 保存回复和完成事件 | Web 或机器人收到同一份可展示结果 |

基础设施可用 Node.js `AsyncLocalStorage` 在短事务内复用同一个 `pg` 客户端，参与模块不能自行提前提交。契约不传 SQL 或事务对象。

**每个契约方法都标明事务类别**，写在 `contract/index.ts` 的注释和契约样例中。

| 类别 | 含义 | 示例 |
| --- | --- | --- |
| 参与事务 | 必须在 Agent 开启的事务内调用，随外层一起提交或回滚。在事务外调用直接报错 | `TaskManager.apply`、`WritePreparations.freeze`、`WriteDecisions.confirm`、`ConversationLog.append`、`AuditWriter.append` |
| 独立提交 | 使用独立连接立即提交，不受外层回滚影响 | `AuditWriter.appendDetached`，用于拒绝、重复、过期和失败事件 |
| 禁止在事务内 | 入口检查当前没有活动事务，有则报错 | `ModelPort.*`、`SummaryModel.summarize`、`ToolPreparation.prepare`、`ToolExecution.dispatch`、`DeviceTransport.send` |
| 只读 | 可在事务内外调用，在事务内时读取同一快照 | `TaskManager.current`、`HistoryReader.read`、`AccessPolicy.check` |

`AuditWriter.append` 写入同一事务，用于授权、确认、派发等必须与业务一起生效的事件，插入行数不为 1 时抛错，使整个事务回滚。`appendDetached` 用于“操作没有发生”这类事实，即使外层事务随后回滚也必须留下记录。独立连接也写入失败时，只输出不含业务数据的固定运行告警，不阻塞拒绝本身。`ToolPreparation.prepare` 会调用设备或外部只读接口，因此放在事务外，返回后再由 Tools 开启短事务调用 `WritePreparations.freeze`。摘要生成、模型请求、工具执行、WSS 和 SSE 均在事务外。Context 单独原子更新摘要及其覆盖位置，不与任务推进绑定。压缩进度由 Agent 通过 ContextManager 的进度通知接收并写入时间线，Context 无需反向调用 Agent。

- **技能检索**　Agent 调用 `SkillCatalog.search / load`。空命中进入通用模型模式。索引错误显示失败，禁用或版本变化使旧选择与确认失效，禁止以通用模式绕过授权。
- **设备回执**　Devices 持久化回执，Tools 经 `DeviceTransport.receipts` 获取并校验，Agent 经 `ToolExecution.receipts` 消费并在事务提交后调用 `ack`。重复投递只确认已处理记录。已派发写入结果未知时由 Tasks 进入待核对状态。
- **回放与恢复**　Agent 经 `ConversationLog.snapshot` 和 `TaskManager.current` 在一致的读取快照下组合页面数据。订阅从 `ConversationLog.events` 续读。重启后 Agent 通过 `TaskManager.due` 获取可继续的工作，等待用户的任务仅在收到有效操作时继续。

## 5. 工程边界与验收

```text
apps/server/src/
  composition/                   Nest 模块声明、令牌与实现绑定
  modules/
    agent/internal/              用户输入、审批、回执、恢复四类用例
    conversations/internal/      消息、历史读取、时间线
    tasks/internal/              状态机、条件合并、确认、执行记录与恢复
    context/internal/            历史选择、预算、Compact、组装
    audit/internal/              审计事件白名单、追加存储与按用户查询
    ...                          其他能力模块沿用相同结构
  platform/                      事务上下文、时钟和日志
```

每个模块只公开自身的 `contract/index.ts`。Nest 的装配文件仅绑定本模块实现，导入允许依赖的 Nest 模块。接口使用 TypeScript 类型，运行时注入使用提供方发布的唯一 Symbol。下面以 Context 为例，省略其依赖的其他 Nest 模块声明。

```ts
// composition/context.module.ts
import { Module } from '@nestjs/common'
import { CONTEXT_MANAGER } from '../modules/context/contract'
import { ContextService } from '../modules/context/internal/context.service'
import { ConversationsModule } from './conversations.module'
import { AccessModule } from './access.module'
import { ModelsModule } from './models.module'

@Module({
  imports: [ConversationsModule, AccessModule, ModelsModule],
  providers: [{ provide: CONTEXT_MANAGER, useClass: ContextService }],
  exports: [CONTEXT_MANAGER],
})
export class ContextModule {}
```

Agent 注入 `@Inject(CONTEXT_MANAGER)`，无需导入 ContextService。设置接口使用独立令牌。Nest 的模块可见性不能限制普通源码导入或 SQL，因此还需检查实际依赖。外部传输协议单独存放于 `packages/contracts`，不能作为内部实现的共享出口。

| 验收点 | 验证方式 | 应有结果 |
| --- | --- | --- |
| 权限开关 | 不变更 Nest 依赖，分别运行两种策略，再提交旧审批和旧确认 | 默认无申请，开关切换后旧操作失效，两种模式都检查基础范围和写入确认 |
| 敏感操作隔离 | 禁用全部模型入口，模拟授权、确认、派发与回执 | 已冻结的请求可独立审批执行，模型会话无法调用审批、执行和审计接口 |
| 独立任务测试 | 不启动模型和设备，依次提交追问、补充、修正、旧确认 | 任务保持同一 ID，旧确认失效 |
| 独立上下文测试 | 固定历史和输入预算，替换摘要模型，模拟额度不足、撤权和并发追加 | 原文不丢失，越权内容不外发，任务和工具记录不变 |
| 替换策略 | 更换 Compact 阈值、摘要模型或历史筛选策略 | 无需修改 Tasks 和工具执行器 |
| 中断恢复 | 保存追问后重启，回复“一小时”，随后模拟重复回执 | 恢复原任务，补充只入账一次，已完成操作不重跑 |
| 事务回滚 | 在审批后写时间线时模拟数据库错误 | 授权、任务和事件同时回滚 |
| 模型请求复现 | 任取一个步骤的模型请求记录，按清单读取来源重新拼装，再模拟一次重试、一次取消和一次进程崩溃 | 内容哈希一致，各次尝试都有记录，崩溃留下 `interrupted`，只有被采纳的输出进入历史，记录中没有拼装正文 |
| 依赖边界 | CI 检查真实导入路径、类型导入、转导出、注入令牌、Nest exports 和表归属 | 拒绝跨模块内部引用、循环依赖、全局服务查找、越权注入和跨模块 SQL |

接口变更时先让新旧实现通过同一组契约样例。破坏性变更先并行发布新版本，再迁移调用方。以上是设计验收条件，待工程落地后执行。
