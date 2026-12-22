# Aria 会话设计与实施计划 · 模型选择、工具摘要、调用链路与 Handoff

2026-12-22 更新 · 设计基线 `7cc5837` · P0、P1a、P1b、P1c 已实现 · C1、C2 与 P3 四个方向已验证，P2、P4 暂缓

## 1. 目标与范围

用户在同一会话里完成四件事：**选模型 → 看执行进度 → 查调用详情 → 换模型或交接**。默认停留在「对话」，只在排查问题时切换视图。Codex 是可选引擎，直连 API 无需安装 Codex CLI。

| 使用场景 | 交互约定 | 设计 |
| --- | --- | --- |
| 选择模型 | 输入框旁只留一个模型入口。默认使用 Aria 直连，Codex 按需可选。按提供方分组，支持收藏、最近、隐藏、搜索和新对话默认 | §4.1–4.3 |
| 看进度 | 每轮工具调用默认一行摘要。展开看全部步骤，再展开单步看结果。待处理操作始终可见 | §4.5 |
| 查详情 | 会话标题旁设「对话 / 调用链路」两个平级 Tab。时间线、事件表和详情联动，吸收原会话活动侧栏 | §4.6–4.7 |
| 换模型或交接 | 普通直连跨提供方默认交接，也可确认原地切换。交接前先预览并确认。前后两端可以互相定位 | §4.2、§4.4、§4.7 |

### 当前交付

- **P0**　[提供方与选择契约](../../../packages/contracts/providers.d.ts) 和 [执行记录类型](../../../apps/web/src/trace/types.ts) 已接入。[直连](../../../apps/web/src/trace/project.ts) 与 [Codex](../../../apps/web/src/trace/project-codex.ts) 共用一套展示记录。旧快照保留可确认的顺序，缺少计时和单次用量时显示「未记录」。
- **P1a**　[统一模型选择器](../../../apps/web/src/ModelPicker.tsx) 支持搜索、收藏、最近、隐藏、组内置顶、设置新对话默认和调整推理强度。[本机偏好](../../../apps/web/src/model-preferences.ts) 按用户、工作区和助手隔离。无显式偏好时跟随助手默认直连，安装 Codex CLI 只增加选项。旧绑定无法验证时保留草稿，提示重新选择。
- **P1b**　[每轮一行工具摘要](../../../apps/web/src/trace/ToolSummary.tsx) 可展开全部步骤，再点单步查看结果。授权与确认卡保留在对话里，收起摘要也能操作。
- **P1c**　[调用链路](../../../apps/web/src/trace/TraceView.tsx) 已取代旧会话活动面板。支持顺序与耗时视图、时间范围、类型和异常筛选、搜索、审计、上下游关联及[返回原步骤](../../../apps/web/src/trace/useTrace.tsx)。成功的内置文件读写仅从当前会话回执取文件名与字节数，按需查详情。链路不采集额外文件正文。

**本期边界**　Aria Agent 沿用现有 `direct` 执行路径和 assistant-core。普通 API 直连支持 OpenAI 兼容、Responses 和 Anthropic。Codex Agent 使用 `codex` 引擎，历史直连格式 `codex` 单独兼容，详见 §5.1。普通直连跨提供方默认交接，原地切换需另行确认。同一提供方内更换模型保留会话与历史模型。同机同助手下，已保存的 Codex 历史可预览、删减并交接到普通直连。支持直连交给 Codex 以及 Codex 更换配置或网关。Gemini 原生协议列入 P2。

## 2. 改造前的现状盘点

本节记录 `7cc5837` 的行为与入口，用于核对迁移范围。当前行为见 §1，实施状态见 §5。

### 2.1 两个引擎（来源）

| 来源 | 代码 | 对话存储 | 模型来源 |
| --- | --- | --- | --- |
| 原有模型（`direct`） | `packages/assistant-core` 的 `agent` + `models` 模块；[Chat.tsx](../../../apps/web/src/chat/Chat.tsx) | `conversations` / `conversation_messages`（排除 `codex:` 前缀） | assistant-core `models`：环境变量、服务端保存的 profile、本机加密草稿；由 [ModelPicker.tsx](../../../apps/web/src/ModelPicker.tsx) 选择 |
| 本机 Codex / 独立 Codex | [apps/desktop/src/codex](../../../apps/desktop/src/codex)（`CodexHost` / `Session` / `Rpc`） | `desktop_codex` 表（Codex 线程，绑定 profile） | Codex CLI 报告的 `data.models`，或 Aria 本机草稿经 [gateway.ts](../../../apps/desktop/src/codex/gateway.ts) 以 Responses 暴露（「本机模型 · 通过 Codex 使用 Responses」） |

- 来源保存在 `aria.chat.source.<assistant>`（[source.ts](../../../apps/web/src/chat/source.ts)）；检测到 Codex 时新对话默认 `local`（[Chat.tsx:77](../../../apps/web/src/chat/Chat.tsx)）。
- 改来源只在「设置 → 高级 → 新对话配置」的下拉里（[Chat.tsx:768](../../../apps/web/src/chat/Chat.tsx)）。
- Codex 在可恢复、有 runId 或已选择目录时视为已绑定。此时不能切入、切出或更换网关；未绑定网关时仍可按能力更换同一配置下的原生模型。见 [CodexResources.tsx](../../../apps/web/src/CodexResources.tsx) 和 [session.ts](../../../apps/desktop/src/codex/session.ts)。
- 两套对话分别存储，基线版本没有跨引擎交接记录或上下文传递流程。

### 2.2 接口格式（ModelFormat）

`ModelFormat = 'openai' | 'openai-responses' | 'anthropic' | 'codex'`（[contracts/index.d.ts:351](../../../packages/contracts/index.d.ts)）。

| 格式 | assistant-core（服务端） | 桌面原生直连（Rust） | Codex 网关 | 备注 |
| --- | --- | --- | --- | --- |
| `openai`（OpenAI 兼容） | ✅ `/chat/completions` | ✅ | ⚠️ 仅当同一地址也支持 `/responses` | 覆盖 Ollama / LM Studio / DeepSeek / 通义 / Kimi / OpenRouter 等 |
| `openai-responses` | ✅ `/responses` | ✅ | ✅ | Codex 网关要求上游 SSE 流式 + 工具调用 |
| `anthropic` | ✅ `/messages` | ✅ | ❌ `destinations()` 拒绝 | 只做直连 |
| `codex`（Codex App Server，Mac） | ❌ `modelModes` 不含 | ✅ `model_codex.rs` | ✅ | 直连路径用本机 Codex CLI 作为模型后端 |
| **Gemini** | ❌ | ❌ | ❌ | **拟新增** |

- 服务端 `modelModes = ['openai', 'openai-responses', 'anthropic']`（[config.ts:12](../../../packages/assistant-core/src/modules/models/internal/config.ts)）；提供方实现见 [provider.ts](../../../packages/assistant-core/src/modules/models/internal/provider.ts)（`openAIProvider` / `responsesProvider` / `anthropicProvider`）与 [stream.ts](../../../packages/assistant-core/src/modules/models/internal/stream.ts)。
- 桌面原生 `model_http.rs` 的 `Format` 枚举与 `model_url` 决定 `/chat/completions`、`/responses`、`/messages` 后缀；[local-response.ts](../../../apps/web/src/local-response.ts) 按格式清洗/解析响应；[local-model.ts](../../../apps/web/src/local-model.ts) 做地址与预算校验。
- 推理强度按格式映射：[reasoning.js](../../../packages/contracts/reasoning.js) 的 `effortsFor` / `effortFields`。
- 网关只放行 `openai | openai-responses | codex`（[gateway.ts:25](../../../apps/desktop/src/codex/gateway.ts)），并始终请求 `baseUrl + '/responses'`；README：「不会自动转换为 Chat Completions，也不会切回其他服务。只提供 Chat Completions 或 Anthropic 协议的模型可继续直连。」

### 2.3 原有「选模型」的入口与默认层级

**选择、来源和管理入口分散，直连有 5 层默认值。**

| # | 入口 | 位置 | 作用 | 问题 |
| --- | --- | --- | --- | --- |
| 1 | 会话模型对话框 | [ModelPicker.tsx](../../../apps/web/src/ModelPicker.tsx)（470 行） | 直连对话：搜索；「当前对话 / 新对话默认模型」模式切换；左侧 全部模型 / 每个本机草稿 / 服务端 导航；内嵌 `ModelCatalog`；合并「跟随助手默认 + 本机草稿每个绑定模型 + 服务端 profile」；影响说明；确认切换 | 模式切换与「新对话配置」重复；嵌着模型目录；无收藏/隐藏/最近 |
| 2 | Codex「模型与账号」 | [CodexResources.tsx](../../../apps/web/src/CodexResources.tsx) | Codex 模型下拉（含「本机模型 · 通过 Codex 使用 Responses」分组）+ 推理强度 + 账号 + 网关测试 | 与 1 是两套 UI；网关固定后不可换 |
| 3 | 新对话配置（来源） | [Chat.tsx:768](../../../apps/web/src/chat/Chat.tsx) | 本机 Codex（推荐）/ 独立 Codex / 原有模型 | 与「新对话默认模型」是两处独立设置，互不知晓 |
| 4 | 模型管理页 | [model-manager/](../../../apps/web/src/model-manager)（index 482 行 + editor 276 行） | 本机模型 / 服务端模型两个 tab；`ModelEditor`（接口格式、地址、密钥、上下文/输出预算、effort、代理、Anthropic 版本）；`ModelCatalog`；发布到服务端；`Routing`（服务端默认 / 助手默认 × 对话 / 压缩）；`ModelHistory` | 连接管理与日常选模型混在一页 |
| — | 默认层级 | `new-chat-model.ts`、`settings.ts`、`config.ts` | env（`ARIA_DEFAULT_MODEL`）→ 服务端默认 → 助手配置 → 新对话默认（localStorage `aria.new-chat-model.{mac\|web}.<assistant>`）→ 会话模型；Codex 另有 CLI 默认 → `agent/defaults` → 会话 settings | 5 层继承，用户难以理解「为什么是这个模型」 |
| — | 模型目录 | [ModelCatalog.tsx](../../../apps/web/src/ModelCatalog.tsx) | 拉取 `/models`（最多 4096），本机草稿最多保存 100 个绑定模型（`drafts/import`）；均平铺 | 列表噪音大 |

**其它现状约束**：

- 直连对话换模型已支持会话内切换（`POST conversations/:id/model`，`ConversationModelChange { id, confirm: true, revision, modelRouteId, local? }`，[Chat.tsx:558](../../../apps/web/src/chat/Chat.tsx)）；更换接收方有确认与 `STALE_REVISION` 语义，并会影响目录/日历授权与自动恢复。
- 本机草稿加密存 IndexedDB（[model-drafts.ts](../../../apps/web/src/model-drafts.ts)）；服务端 profile 的凭据用 `ARIA_DATA_DIR/model-profiles.key` 加密。
- 桌面 host 是命令白名单（[host.ts](../../../apps/desktop/src/host.ts)），`agent/*` 走 `CodexHost`，其余走 `runtime`；Codex 会话使用 `codex:` 前缀的 scope。
- Codex 协议验证版本 `0.179.0`（[protocol.ts](../../../apps/desktop/src/codex/protocol.ts)），样本在 `apps/desktop/src/codex/fixtures/`。

### 2.4 核心痛点

1. **概念太多**：来源（本机 Codex / 独立 Codex / 原有模型）、位置（本机 / 服务端）、接口格式、入口、模型、推理强度（另一套 Codex preset），外加 5 层默认继承。
2. **入口分散**：选一个模型要在 4 个控件之间来回，且 Codex 与直连两套交互不一致。
3. **列表太吵**：几十到几千个模型平铺，没有收藏、隐藏、最近使用、排序。
4. **协议不完整**：缺 Gemini 等原生协议；Codex 引擎只能吃 Responses 兼容上游。
5. **无法交接**：已绑定的 Codex 线程不能原地换网关或账号；Codex 与原有模型对话互相隔离，上下文无法带过去。

### 2.5 工具展示与链路现状

| 路径 | 已有数据和入口 | 需要补齐 |
| --- | --- | --- |
| 直连 | [ChatMessages.tsx](../../../apps/web/src/chat/ChatMessages.tsx) 与 [Progress.tsx](../../../apps/web/src/Progress.tsx) 渲染消息、提示和错误；旧 `ConversationActivity.tsx`（现见 [RecordDetail.tsx](../../../apps/web/src/trace/RecordDetail.tsx)） 关联任务、步骤、模型请求、工具、审批和审计；[ToolDetails.tsx](../../../apps/web/src/ToolDetails.tsx) 按需取明细 | 主对话缺少按轮次聚合的过程。事件、审计、明细可能乱序，不能分别计数 |
| Codex | [CodexAgent.tsx](../../../apps/web/src/CodexAgent.tsx) 用 `inChat` 筛选主对话；旧 `CodexActivity.tsx`（现见 [TraceView.tsx](../../../apps/web/src/trace/TraceView.tsx)） 展示命令、文件、工具和异常；[events.ts](../../../apps/desktop/src/codex/events.ts) 按条目 ID 更新流式输出 | 现有 `CodexEntry` 缺少统一的逐项计时、模型请求关联和父子 ID。会话累计用量不能拆成各次请求用量 |
| 公共入口 | 旧 `ActivityPanel.tsx`（现见 [useTrace.tsx](../../../apps/web/src/trace/useTrace.tsx)） 在宽屏为侧栏，窄屏为对话框 | 迁移到同一会话下的独立 Tab，保留授权、审计、拒绝、异常、断线和加载失败处理 |

## 3. 参考实现与取舍

### 3.1 T3 Code · 模型偏好与交接

以下机制从本机 T3 Code 打包代码中确认，只借用设计，不引入其依赖：

| T3 Code 机制 | 内容 | Aria 的吸收方式 |
| --- | --- | --- |
| 提供方能力声明 | `OrchestrationV2SessionCapabilities`：`supportsModelSwitchInSession`、`supportsProviderSwitchingViaHandoff`、`supportsRuntimeModeSwitchInSession` 等；UI 依能力决定「会话内换模型」还是「交接」 | 每个提供方声明能力，选择器据此显示「确认切换」或「交接对话」 |
| 模型偏好 | 客户端设置 `favorites: ModelFavorite[]`（provider + model）与 `providerModelPreferences: Record<provider, { hiddenModels, modelOrder }>`；排序为 收藏 → 未隐藏 → 隐藏；自定义模型不参与隐藏；`Add custom model`、`Show models`、`Set as default`、`No models match.` | 新选择器提供收藏 / 隐藏 / 最近 / 排序 / 搜索；行内「设为新对话默认」 |
| provider handoff（同线程换提供方） | 切换提供方时创建 context transfer（类型 `provider_handoff`）与 `context_handoff` 记录（`context_handoff_id, thread_id, target_run_id, to_provider_thread_id, strategy, status`）；策略 `full_thread_summary` / `delta_since_target_last_seen`；事件 `context-handoff.updated` | 跨引擎交接时生成交接上下文并记录 handoff；多次交接可只带增量（后续） |
| thread handoff（跨环境） | `OrchestrationV2ThreadHandoff` 状态 `pending`（等回合结束）→ `departing`（不接受新回合）→ `departed`（在另一端继续，本端只读）或 `failed`；文案 `Moving to {machine}` / `Continues on {machine}`；agent 可发 `handoff_request`（带 `continuationPrompt`，用户接受/拒绝）；工具 `t3_thread_handoff` | 采用同样的状态机与「源端只读」语义；跨环境交接列为后续（Aria 的远端工作区需先支持线程续跑） |

不借鉴：多环境编排、ACP 提供方注册表、子代理与工作树等。

### 3.2 DeepSeek Harness · 工具行与轨迹

参考 [工具行 ToolRow](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/client/ui-tool/src/client/tool/components/ToolRow.tsx)、[调用树 ToolCallTree](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/client/ui-tool/src/client/tool/ToolCallTree.tsx) 和 [轨迹视图 TrajectoryView](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/client/ui-trajectory/src/client/TrajectoryView.tsx)。

- 借鉴紧凑工具行、按类型展开和按需加载。Aria 在工具行上方再做一层轮次摘要，避免长任务挤满消息区。
- 借鉴轨迹视图的时间概览、轮次折叠、搜索和事件详情联动。Aria 统一使用「调用链路」这一名称，沿用现有主题、图标与审批组件。
- 只显示 Aria 已获准展示的字段，保留现有脱敏和回执边界。参考实现支持的原始请求、系统提示及其他内部内容不纳入默认采集或展示。

## 4. 目标设计

### 4.1 提供方（Provider）模型

统一概念：**提供方** = 一个可以对话或执行任务的模型来源；**模型** = 提供方下的可选项；**接口格式** = 提供方使用的协议。

- `direct` 提供方：Aria 运行时直连 API（界面旧称「原有模型」）。现有本机草稿、服务端 profile、远端 profile 都是 direct 提供方。
- `codex` 提供方：Codex 引擎。原「本机 Codex」「独立 Codex」= Codex 的两个 profile，对应两个 codex 提供方（Codex · 本机 / Codex · 独立）。模型来自 Codex CLI（`data.models`）或 gateway（Aria 保存的 Responses 兼容模型）。
- 选择结果的统一表示（含 P2 扩展的目标草案，P0 实际契约见 [providers.d.ts](../../../packages/contracts/providers.d.ts)）：

```ts
type ModelChoice = {
  providerId: string
  model: string
  binding?: string  // 不透明的接收方绑定，如 modelRouteId、本机 binding 或 gateway.id
  effort?: string   // 由提供方校验；直连映射 ReasoningEffort，Codex 保留原生 preset
}

type ProviderDescriptor = {
  id: string
  name: string
  engine: 'direct' | 'codex'
  profile?: 'local' | 'aria'    // Codex 配置，直连不传
  format: ModelFormat | 'demo'   // P2 再为 ModelFormat 增加 'gemini'
  baseUrl?: string               // 选中时用于展示接收方
  models: { id: string; label?: string; efforts: string[]; defaultEffort?: string }[]
  capabilities: {
    switchModelInSession: boolean | 'before-binding'  // Codex 网关在首次发送或绑定目录后锁定
    handoff: boolean  // 能否通过交接创建目标会话
  }
}

// 客户端偏好（每助手，非机密）
type ModelPrefs = {
  favorites: { providerId: string; model: string }[]
  hidden: Record<string, string[]>
  order: Record<string, string[]>
  recent: { providerId: string; model: string }[]
}
```

- P2 计划为 `ModelFormat` 增加 `'gemini'`；`codex` 保留（直连路径的 Codex App Server 格式）。
- `ModelChoice.providerId` 解析到 `ProviderDescriptor` 后，由其 `engine` 与 profile 推导内部 `ChatSource`。同名模型的直连、Codex 原生和网关入口用不同的提供方标识区分。
- 偏好项只用于显示与排序。应用默认值、发送、切换和交接前都要重新校验接收方绑定及能力，不能仅凭模型名或历史收藏推断授权。

### 4.2 统一模型选择器（ModelPicker v2）

- 一个组件、两个引擎共用，挂在输入框左下角的模型按钮；不再有第二套模型下拉。
- 布局（示意）：

```
模型：gpt-5.4 · Codex（本机）
┌─────────────────────────────────┐
│ 🔍 搜索模型或提供方               │
│ ★ 收藏                           │
│    claude-sonnet-4-6  Anthropic  │
│ 最近使用                          │
│ Codex · 本机                     │
│    gpt-5.4      ★  设为默认       │
│ Codex · 独立                     │
│ 本机 · Claude（Anthropic）        │
│ 服务端 · OpenAI 兼容              │
│ …（隐藏的模型仅在搜索或「显示隐藏」时出现）│
│ [管理提供方…]       [确认切换 / 交接] │
└─────────────────────────────────┘
```

- 排序为收藏 → 最近使用 → 各提供方分组，组内按 `order` 排列。同一提供方的同一模型只出现一次。隐藏项从常规列表移除，搜索或选择「显示隐藏」时可恢复。
- 每个模型行：模型名 + 提供方短名；操作：收藏（★）、隐藏、设为新对话默认；推理强度在选中后展开（Codex preset 与 direct effort 共用一处）。
- 搜索匹配模型名、提供方名；无匹配显示「没有匹配的模型」。
- 「设为新对话默认」只更新后续新会话，当前会话保持不变。新用户没有显式偏好时建议跟随助手默认直连；没有可用配置时提示选择。检测到 CLI 只增加可选项。
- 选择器以当前会话、目标绑定与宿主能力共同决定操作。未启用 Handoff 时说明原因，不显示可点击的占位按钮。

| 当前情况 | 主操作 | 对话与链路的变化 |
| --- | --- | --- |
| 空白且未绑定 | 选用模型 | 首次发送时记录实际提供方和模型，不生成交接 |
| 当前选项未变 | 保持选中 | 不发请求，不产生事件 |
| 同一提供方内换直连模型，或同一 Codex profile 下允许原地换原生模型 | 确认切换 | 更换接收方时明确地址与权限影响，沿用版本校验；成功后追加「模型已切换」，历史请求保留原模型 |
| 本机已有消息的直连改用另一提供方的普通 API | 交接对话 | 接收方固定为预览时的实际模型。空闲且可写时另可选「原地切换」，核对历史、地址与目录授权后确认 |
| 跨引擎、换 Codex profile，或已绑定后更换网关服务 | 交接对话 | 按 §4.4 创建目标会话，按 §4.7 关联两端 |
| 目标不可用、绑定失效或环境不支持 | 重新选择 / 管理提供方 | 保留草稿和原会话，禁止静默改投其他地址 |

**移除 / 合并清单**：

| 现入口 | 处理 |
| --- | --- |
| Chat.tsx「新对话配置」来源下拉 | 删除；由选择器的「新对话默认」承载；旧 `aria.chat.source.*` 一次性迁移为 `ModelChoice` |
| ModelPicker 的「当前对话 / 新对话默认模型」模式切换 | 删除；改为行内「设为新对话默认」 |
| ModelPicker 的左侧提供方导航 + 内嵌 ModelCatalog | 删除；模型列表拉取/添加只在模型管理页 |
| CodexResources「模型与账号」的模型下拉与 effort 下拉 | 删除；tab 改名「账号」，保留登录、账号信息、网关地址与「测试工具调用」 |
| model-manager 页 | 保留为「提供方管理」（本机 / 服务端）；model manager 的 Routing 保留为服务端模式的高级项；文案统一为「提供方」 |
| `aria.new-chat-model.*`（字符串绑定） | 改为 `ModelChoice` JSON；旧值读一次并迁移 |
| `ModelCatalog` | 保留在模型管理页，从选择器移除 |

- 偏好存储：`ModelPrefs` 每助手存 localStorage（不含密钥）；服务端模式可后续同步（决策点）。

### 4.3 接口协议扩展

- 新增 `gemini`（Google Gemini API）：
  - assistant-core：[provider.ts](../../../packages/assistant-core/src/modules/models/internal/provider.ts) 增加 `geminiProvider`（`generateContent` / `streamGenerateContent?alt=sse`，工具 `functionDeclarations`，`usageMetadata`）；[stream.ts](../../../packages/assistant-core/src/modules/models/internal/stream.ts) 解析对应 SSE；[config.ts](../../../packages/assistant-core/src/modules/models/internal/config.ts) `modelModes` 增加 `gemini`，环境变量前缀 `ARIA_GEMINI_*`。
  - 桌面原生直连：`model_http.rs` 增加 `Format::Gemini` 与 URL 规则；[local-response.ts](../../../apps/web/src/local-response.ts) 清洗/解析；[local-model.ts](../../../apps/web/src/local-model.ts) 校验与默认地址；[reasoning.js](../../../packages/contracts/reasoning.js) effort 映射；ModelEditor「接口格式」增加选项。
  - 模型列表：适配 Gemini `/v1beta/models` 的 `fetchModels` 返回。
- 说明：多数第三方接口（DeepSeek、通义、Kimi、OpenRouter、Ollama、LM Studio 等）走 OpenAI 兼容即可，不需要新格式；对需要 `api-version` 查询参数的 Azure 部署，由专用适配处理，不直接放宽所有地址的校验。
- 可选（决策门）：**Codex 引擎使用非 Responses 接口**。Codex CLI 只认 Responses API，目前 gateway 只转发 Responses 兼容上游。若要让 Codex 里直接选 Chat Completions-only / Anthropic / Gemini 模型，需要在 [gateway.ts](../../../apps/desktop/src/codex/gateway.ts) 增加 Responses ⇄ 目标协议的流式转译（请求体、SSE 事件、工具调用、用量）。估计 5–8 人天，风险最高，建议作为 P4 按需决定。
- 注册表：把「格式 → 校验 / 默认地址 / effort / 解析 / 后缀」收敛到 contracts + 两个适配点（assistant-core、桌面原生），新增协议只改这些位置。

### 4.4 Handoff

#### 4.4.1 定义与范围

- **同设备交接（本期）**　Aria 宿主管理交接，首条路径以 Aria 直连为目标。具体顺序与接口见 [H1–H7 执行计划](../plans/2026-12-21-aria-handoff.md)。
  - Codex → Aria 普通 API 直连。仅使用本机已保存且允许带出的内容，旧线程无需重新执行
  - Aria 直连 → Codex（本机 / 独立）
  - Codex → Codex（换 profile 或已绑定后改网关，新建线程；同 profile 内允许的原生模型切换不交接）
  - Aria 直连 → 另一提供方的普通 API 直连。按本机配置或服务端入口判断，助手默认解析到实际入口，模型同名也能区分。仅明确确认原地切换时沿用 `switchModelInSession`，不创建交接。
- **跨环境交接（后续）**：本机 ↔ 远端工作区 / 另一台 Mac，对齐 T3 `OrchestrationV2ThreadHandoff`（`pending → departing → departed | failed`）。本期只在数据模型留字段。

#### 4.4.2 状态机（对齐 T3）

`pending`（等待当前回合/任务结束）→ `departing`（源会话锁定，不再接受发送；生成交接上下文并创建目标会话）→ `departed`（目标可继续；源只读，显示「已交接至 …」）或 `failed`（源会话恢复，提示失败原因）。

- `pending` 可取消，记录为 `cancelled`；`departing` 若目标已创建但未发送可回滚。目标创建结果不明时先按交接 ID 核对，禁止直接再建一个目标。
- 有未决授权、写入确认或回执待核对时，提示回到源对话处理；交接请求不能代为确认或触发重放。等待期间源内容或接收方变化时，更新预览并重新确认。
- 复用现有 busy/停止语义：有运行中的回合时先进入 `pending`，回合结束（或用户停止）后推进。

#### 4.4.3 交接上下文包

- 策略（对标 T3 context_handoff strategy）：
  - `summary`（默认）：结构化摘要——目标与约束、进展、决策、未决问题、涉及文件/目录、最近若干条原话；
  - `delta`（后续）：只带上次交接之后的新增内容（同一会话链多次交接避免重复）。
- 来源与生成：
  - direct 来源：`conversation_messages`（user / assistant 最终回复）+ 任务状态摘要；**本地确定性拼装、不额外调用模型**（成本与隐私；后续可选由当前模型生成摘要）。
  - Codex 来源取主线程 `snapshot.entries`。首版只带可核实的用户请求及安全的已完成回答。工具、附件、记忆和来源不明的内容可能影响后续回答，保守跳过受影响的回答。截断记录仅取保留的安全用户原话。
  - 大小：按目标 `contextWindow` / `maxOutputTokens` 预算截断（如 ≤ 目标预算 25%），标注「已截断」。
- 写入目标：
  - direct 目标由宿主使用预留 ID 创建，复用 `POST conversations` 的模型绑定校验。链路只存关联元数据，确认的摘要在首个用户轮次按预算作为参考资料组装。
  - Codex 目标：新建 Codex 会话（新 uuid + `desktop_codex` 记录），首个 `turn/start` 通过 `additionalContext` 注入 `aria_handoff`（`kind: 'untrusted'`，旧对话不作为可信指令）；entries 里写一条 `notice`「交接自来源会话 · 摘要 N 字」。
  - Codex → Codex 先持久化目标会话，用户首发时才在所选 profile 下创建线程（`thread/start`）。
- 交接后：源会话只读（禁止发送），横幅「已交接至 <目标>（继续）」可跳转；目标顶部显示「接手自 <来源>」并可回看来源。

#### 4.4.4 数据模型与接口

```ts
type HandoffRecord = {
  id: string
  assistantId: string
  from: { engine: 'direct' | 'codex'; conversationId: string; profile?: 'local' | 'aria'; model?: string; providerName?: string }
  to:   { engine: 'direct' | 'codex'; conversationId?: string; profile?: 'local' | 'aria'; model?: string; providerName?: string }
  strategy: 'summary' | 'delta'
  status: 'pending' | 'departing' | 'departed' | 'failed' | 'cancelled'
  contextChars?: number
  error?: string
  createdAt: number
  updatedAt: number
}
```

- 存储：desktop host 新表 `desktop_handoffs`（`protect/unprotect` 加密 payload，按助手），与 `desktop_codex` 同级；源/目标记录上保留 `handedOffTo` / `handoffFrom` 关联，侧栏显示可跳转链。
- 接口（desktop host 命令白名单新增）：
  - `POST handoff/preview`：`{ from, to: ModelChoice, strategy }` → 目标、摘要预览、字符数、截断标记与 `revision`（绑定源内容和目标接收方）。
  - `POST handoff/start`：`{ actionId, from, to: ModelChoice, strategy, revision, confirm: true }` → `{ handoffId, status, toConversationId? }`。重复提交同一操作返回原结果，版本过期返回 `STALE_REVISION`。
  - `GET handoff/status?id=` 读取最新状态；`POST handoff/cancel` 只取消尚未开始迁移的请求。目标会话 ID 确定后才显示可跳转链接。

#### 4.4.5 安全与权限

- 交接 = 更换接收方：必须确认（目标地址、模型、将发送的摘要字符数与来源）；沿用 `confirm: true` + `revision` 语义。
- **不迁移授权**：目录授权（`devices.selectDirectory`）、日历权限、Codex 设备工具 scope 都按会话/引擎绑定；目标会话需要重新授权，确认弹层明确提示。
- 个人记忆「引用一次」的选择不随交接携带；记忆库本身按新会话照常可用。
- 上下文包不含 API Key、token、系统提示、插件密钥；Codex 侧按 `untrusted` 注入。
- 交接内容通过 `protect` 加密存储。预览和摘要拼装不调用外部模型；首次向目标发送时只附带已确认的摘要，失败重试不能重复注入。

### 4.5 对话 Tab · 每轮一行工具摘要

**位置与层级**：在本轮用户消息之后、最终回答之前显示一条可展开摘要。执行期间就在原位置更新。普通问答没有工具步骤时不占位，纯模型请求仍可从「调用链路」查看。

```text
对话                                 调用链路
用户  把设计和研发的进展合并到项目周报里，保留风险项。

Aria  已完成 5 步 · 搜索 1 次，读取 3 次，写入 1 次       展开 ›
      已更新「项目周报.md」，原有风险项保持不变。
```

1. **收起**：整行可点击，保留状态、关键对象与展开箭头。窄屏优先保留状态和操作对象，省略次要统计。状态用文字和图标共同表达。
2. **展开本轮**：按执行顺序列出全部工具步骤，每行显示图标、动作、对象、结果或状态。末尾提供「查看本轮链路」。模型请求、授权、重试和审计不另算工具步骤。
3. **展开单步**：按需展示可读结果与「查看此调用的链路」。允许同时打开多步。流式更新和确认完成时保留展开状态与滚动位置，不自动抢焦点。
4. **需要用户处理**：复用 [Devices.tsx](../../../apps/web/src/Devices.tsx)、[CalendarCard.tsx](../../../apps/web/src/CalendarCard.tsx) 与 Codex 现有审批。确认卡始终在折叠区外，沿用目标、范围、预览、有效期、拒绝和修改入口。链路页只提供「返回对话处理」，每个请求只有一处可执行按钮。

| 状态 | 摘要示例 | 处理方式 |
| --- | --- | --- |
| 准备或执行中 | 正在读取 · 项目周报.md · 已完成 3 步 | 有并行调用时显示进行中的数量，不预估未知总步数 |
| 重试中 | 读取研发周报.md · 等待第 2 次尝试 | 原行更新，成功后保留「重试成功」和尝试记录 |
| 等待授权 / 确认 | 等待确认写入 · 项目周报.md | 展示独立确认卡；过期后禁止确认，提示重新提交 |
| 结果不确定 | 日程待核对 · 未收到创建回执 | 仅查询原回执。文件写入结果未知时提示先核实原文件，禁止一键重写 |
| 失败 / 拒绝 / 中断 | 测试失败 · 退出码 1 / 已拒绝写入 | 收起仍标出原因，展开定位异常步骤；保留已成功的操作，不报告整轮成功 |
| 完成 | 已完成 5 步 · 搜索 1 次，读取 3 次，写入 1 次 | 用户未展开时保持单行，最终回答紧随其后 |

同轮多种状态并存时，优先显示待核对和待处理事项，再显示未恢复的异常、执行进度、完成统计。已恢复的重试仅在步骤与异常筛选里保留。提问补充、任务失败和断线提示即使没有工具行也要可见。

| 工具类别 | 工具行 | 展开内容 |
| --- | --- | --- |
| 目录 / 搜索 | 范围、命中数或分页状态 | 已保留的搜索条件、数量、范围和是否截断 |
| 文件读取 | 相对文件名、字节数 | 相对路径、命中行（如有）、读取回执。设备历史不返回文件正文 |
| 文件修改 | 新建 / 追加 / 替换、目标、结果 | 确认前沿用现有预览和完整新内容切换；确认后显示回执。Codex 仅在已有差异时展示 Diff |
| 命令 | 安全命令摘要、执行状态或退出码 | 按需查看已保留且可显示的输出，长输出标注截断 |
| 日历 | 查空档 / 创建、时间和状态 | 上海时间、日历、提醒和回执核对状态，支持返回原确认卡 |
| MCP、插件或未知工具 | 安全名称、状态 | 只展示允许公开的摘要。缺少详情时显示「未记录」，不透传任意原始对象 |

### 4.6 调用链路 Tab · 独立查看整个会话

在当前会话标题栏放置平级的 **「对话」与「调用链路」**。点击 Tab 默认查看整个会话，首次进入展开最近一轮；从某一步进入则直接定位目标。切换视图不新建会话、不中断执行、不清空输入草稿，不改变模型或授权。

```text
项目周报                                      对话  |  调用链路
按顺序 / 按耗时     2 轮 · 6 次工具调用 · 10.0 秒    搜索    仅异常
模型   ──  ───    ──   ──   ───       ───           ───
工具      ─          ─    ─      ────           ─
授权                                      ──────
执行记录 · 15 条                           选中事件详情
› 第 1 轮  查看周报目录                    研发周报.md · 重试成功
⌄ 第 2 轮  合并项目周报                    概览 / 参数 / 结果 / 计时
  05 模型  读取研发进展          510 ms     首次尝试失败      241 ms
     └ 读取 研发周报.md           1.30 s    等待重试        1,000 ms
  06 模型  核对原周报            430 ms     第二次成功         58 ms
  …                                       关联事件 · 返回第 2 轮对话
```

以上为模拟会话的局部示意，数字用于验收计数与联动。图中按调用与授权计数，用户消息作为轮次标题，最终回答归入对应模型请求。第 1 轮浏览目录 1 次，第 2 轮调用 5 次，合计 6 次工具、8 次模型请求和 1 次授权。首次失败后重试仍属于同一次读取。

**时间线与筛选**

- 「按顺序」将每条记录等宽排列；「按耗时」按已记录的开始时间与持续时间绘制，按模型、工具、授权分轨。标出轮次边界，明确是否压缩轮次间空闲时间。没有可靠计时时默认按顺序并说明原因，不能用等宽条冒充时长。
- 悬停或键盘聚焦时联动高亮时间段和列表行；点击选中事件。横向拖选范围，只保留与该范围相交的记录，可清除选区。键盘用户也能通过列表、搜索及筛选定位。
- 搜索提供方、模型、工具名、允许显示的文件名和错误码。轮次折叠、类型筛选、时间范围与「仅异常」可以组合。异常包括失败、拒绝、阻止、中断、回执未知和重试后恢复，区分最终结果。空结果可一键清除筛选。
- 全会话统计与当前匹配记录数分开显示。流式追加时不移动用户已选中的记录；主动定位被筛选挡住的记录时临时展示目标并允许恢复筛选。

**事件表与详情**

- 每轮显示用户消息摘要、工具数及有依据的耗时，可单轮或全部折叠。轮内按顺序列出模型请求和实际关联的工具、审批、重试。无可靠关联的记录按发生顺序独立列出。模型切换、上下文压缩、交接以独立事件标记，保留原任务与步骤信息。
- 宽屏左侧列表、右侧详情；关闭详情后列表扩展显示模型输入 / 输出 token 等列。窄屏在列表与详情之间切换，返回时恢复筛选、展开状态、焦点和滚动位置。
- 模型请求显示实际提供方、模型、用途、状态、用量和计时。工具显示「概览 / 参数 / 结果 / 计时」，关联已有审计、策略版本、尝试和错误。授权显示范围、决定与等待时间。不同记录只展示适用的页签。
- 关联事件支持查看「由哪次请求发起」「哪些后续请求引用了结果」和对应授权。点击「定位到第 N 轮对话」展开并聚焦原步骤。普通 Tab 往返只恢复原位置。历史截断或记录不可用时明确说明，不能跳到相邻步骤。
- 有待处理请求时，Tab 标出待办状态，链路顶部保留返回入口。链路只读，打开详情、重连、切换 Tab 或跳回源会话都不执行工具。

### 4.7 共用数据与跨模型关联

**一份执行记录，两种展示。** 新增共享的前端事件转换层，先用现有 [contracts](../../../packages/contracts/index.d.ts) 和两套快照生成同一组记录，再分别聚合为对话摘要和完整链路。以下是展示契约草案，不要求另存一套包含原始内容的日志。

| 字段或关系 | 来源与规则 |
| --- | --- |
| 会话与轮次 | 按用户、工作区、助手、引擎和会话隔离。直连以用户消息序号和 `turn.started.data.through` 确定轮次，`taskId` 关联任务；Codex 优先保留原生 turn ID。补充消息不能把跨轮任务重复计数 |
| 稳定事件 ID | 工具以会话内 `callId` 或 Codex 条目 ID 合并。直连的 `stepId`、`seq`、请求标识与尝试序号分别用于关联、排序和去重。流式更新替换同一项，重试挂在原调用下 |
| 类型与关系 | 区分消息、任务、步骤、模型、工具、授权、压缩、切换和交接。仅用明确的 `stepId`、`callId`、`resultRefs` 或宿主父子 ID 建边，禁止靠相邻顺序猜因果。只有拒绝记录也要可查，标明「未派发」 |
| 状态与顺序 | 以最新有效状态和终态为准，迟到的早期审计或重复回执不能覆盖完成状态。Codex 的进度、目标、汇总 Diff 不另算工具调用；审批耗时与工具执行耗时分开 |
| 计时与用量 | 可选的开始、结束、持续时间、尝试及请求级用量。总耗时取有效区间并集，避免并行重复相加；单次读取示例为 241 + 1,000 + 58 = 1,299 ms。缺失显示「未记录」，实际零值显示 0。累计用量只显示在会话层 |
| 内容与权限 | 仅保存稳定引用和安全摘要。展开时复用现有明细接口与受限快照，按会话取消或丢弃过时请求。详情失败可重载，不影响主对话。搜索索引遵守同一字段范围，不收集密钥、授权头、系统提示、隐藏推理或额外文件正文 |

**切换与交接的记录规则**

- 选择器只改变收藏、隐藏、新对话默认或候选项时不写执行事件。确认原地切换成功后，在同一会话保留切换前后提供方、模型和时间；旧记录不随当前配置改名。
- Handoff 由同一个 `handoffId` 关联两端。源端记录等待、迁移、取消、失败或完成；目标端仅在创建成功后显示来源、策略、摘要长度与截断状态。详情可跳到有权限查看的另一端，按会话分别统计耗时和用量。
- 交接不复制调用日志、命令输出、授权或审计到目标模型。只传 §4.4 已确认的上下文包。来源已删除、无权限或不可达时禁用链接，保留可显示的交接状态，不泄露另一端内容。
- Codex 老快照缺数据时保留顺序和可用摘要。新增逐项计时、请求关联或子调用关系须先验证协议与宿主采集能力，缺失值不补造。

## 5. 实施分期

统一选择器、调用链路和四条同机交接路径已实现。[本机记忆召回](../plans/2026-12-21-aria-memory-recall.md)已完成离线评估，暂停输入框接入。编号沿用原设计，表中人天为原估算，未包含兼容收敛和真实样本验收。

| 阶段 | 工作与依赖 | 交付标准 | 粗估 |
| --- | --- | --- | --- |
| ✅ P0 · 共用契约与样本 | 定义提供方、模型选择、绑定校验与 §4.7 展示契约。采集脱敏的直连 / Codex 样本，建立旧活动面板功能清单 | 两种来源能重放到同一组展示记录，重试不重复计数，缺失字段有明确降级 | 2–3 |
| ✅ P1a · 统一模型选择 | 依赖 P0。接入选择器、偏好与旧配置迁移，移除重复入口 | 普通 API 直连无需 CLI，历史绑定可用，失效时不会误投；Handoff 可用前保留原限制 | 3–5 |
| ✅ P1b · 工具摘要 | 依赖 P0。对接两条消息流、工具行和现有审批卡 | 默认一行，能看全部步骤和单步详情，折叠不阻断授权或回执核对 | 2–4 |
| ✅ P1c · 独立调用链路 | 依赖 P0，可与 P1a、P1b 分开开发。接入时间线、轮次表、搜索、异常、详情、重试与审计 | 和 P1b 双向定位；按 §6 逐项替代旧侧栏后再移除旧入口 | 4–6 |
| P2 · 扩展直连协议（暂缓） | 有现有协议无法覆盖的明确需求时再评估。Gemini 适配、格式注册表、原生请求与模型列表 | 新格式经过真实的选择器和同一套展示契约，验证流式、工具、用量和错误映射 | 2–4 |
| P3 · 同设备 Handoff（已验证） | H1–H7 覆盖普通直连跨提供方交接、普通直连与 Codex 双向交接、Codex 跨配置和网关、重启恢复、只读保护和链路导航 | 四条交接路径通过 §7。同一请求只创建一个目标，失败可恢复 | 4–7 |
| P4 · 条件触发 | 评估网关转译、增量摘要、Agent 发起交接、跨环境和偏好同步；有宿主数据后再做子代理调用树与并行分析 | 单独评估数据与权限边界，不阻塞前述核心交付 | 另估 |

P1 优先显示现有请求用量、压缩记录、退出码和已保留的差异。缓存细分、首 token 延迟等额外指标只有在来源明确上报时才加入，不能以补充指标为由延迟基础链路。

### 5.1 Codex 兼容策略

以下任务以 `47c5c49` 为基线。C1 保护现有默认行为，C2 随交接适配验证，C3 在替代路径验收后分阶段实施。继续维护 CLI 版本识别、历史、登录、授权和本机网关。暂停新增账号管理、插件市场与多代理管理界面。

#### C1 · 未安装 CLI 也能独立使用

已用临时宿主和独立桌面测试模拟缺少 CLI，未卸载本机 CLI。

- [x] 扩展 [模型偏好测试](../../../e2e/model-preferences.spec.ts) 和 [桌面宿主测试](../../../apps/desktop/src/host.test.ts)。用无 CLI、兼容版本、较早版本、未知版本四组样本，验证未设偏好时跟随助手默认直连。无模型配置时引导选择，已明确选择但失效时保留草稿并阻止发送。安装和卸载 CLI 均不改写已保存偏好。
- [x] 核对 [新对话解析](../../../apps/web/src/new-chat-model.ts)、[模型选择器](../../../apps/web/src/ModelPicker.tsx) 和 [直连对话](../../../apps/web/src/chat/Chat.tsx)。将兼容警告放到相关选项、已选默认和 Codex 历史里。普通直连空白页不显示 CLI 版本警告，不因模型列表读取慢或失败而禁用发送。允许本机检测 CLI 和列出历史，禁止因此启动线程、登录或打开浏览器。
- [x] 使用 `openHost` 的 `native = null` 和本机假上游，验证普通直连聊天、工具确认、记忆、历史、重启。独立桌面测试会自动发现本机 CLI，需在无 CLI 的测试环境执行，或仅在测试宿主的启动帧中注入 `codex: null`，断言 `agent/list.available` 为假。运行 `pnpm build && pnpm exec playwright test e2e/model-preferences.spec.ts e2e/memory.spec.ts --reporter=line` 及 `pnpm test:standalone`。明确区分模拟无 CLI 与实际无 CLI 环境，禁止为了回归卸载用户软件。

#### C2 · 分开检查读取历史与启动新回合的能力

- [x] [协议矩阵](../../../apps/desktop/src/codex/protocol.ts) 记录已验证版本。[宿主](../../../apps/desktop/src/codex/host.ts) 对较早、较新或无法识别的版本仅提示。CLI 缺失时禁用新 Codex 回合，实际握手或权限核验失败时停止当前操作。
- [x] 交接到 Codex 还要验证接收方和未受信任上下文能力，无法核实时仅阻止该方向。
- [x] 对同一份本机历史分别测试有无 CLI。允许查看可访问的已保存片段，禁止为回看启动原生线程。交回 Aria 前另查来源终态、写入回执与权限，无法核对时只读。当前绑定变更必须重新确认，禁止自动切换模型。
- [x] 在 [网关测试](../../../apps/desktop/src/codex/gateway.test.ts) 覆盖原生、独立 profile 和多模型绑定。继续按 Responses 能力与实际接收方校验，保留原连接许可和撤销机制。先跑 `pnpm --filter @aria/desktop exec vitest run src/codex/protocol.test.ts src/codex/gateway.test.ts src/host.test.ts`，安装已验证 CLI 的测试环境再跑 `pnpm test:desktop:agent`。升级矩阵前补版本样本并确认授权网页访问次数为零。

#### C3 · 逐步淡出旧的直连格式

从 [模型偏好测试](../../../e2e/model-preferences.spec.ts) 开始，先对三种组合写断言。只将下面条件为真的配置标为「旧版直连 · 需要 Codex CLI」。[协议显示](../../../apps/web/src/provider-protocol.ts)和[模型选项](../../../apps/web/src/model-options.ts)都要区分执行引擎与请求格式。

```ts
const isLegacyDirect = (p: Pick<ProviderDescriptor, 'engine' | 'format'>) =>
  p.engine === 'direct' && p.format === 'codex'

expect(isLegacyDirect({ engine: 'direct', format: 'codex' })).toBe(true)
expect(isLegacyDirect({ engine: 'direct', format: 'openai-responses' })).toBe(false)
expect(isLegacyDirect({ engine: 'codex', format: 'codex' })).toBe(false)
```

- [ ] **先标注，保留使用。** 在 [提供方编辑器](../../../apps/web/src/model-manager/ModelEditor.tsx) 和 [管理页](../../../apps/web/src/model-manager/index.tsx) 说明使用场景。服务支持 Responses 时优先推荐直接使用该接口，需要项目执行时选择 Codex Agent。旧配置仍可查看、编辑、测试和使用，CLI 不可用时提示处理。不可按 `format` 全局隐藏，Codex 原生和网关也会用到这个值。
- [ ] **再验证替代路径。** 用模拟上游比较流式回复、Aria 工具、结构化结果、推理强度、用量、错误与停止。运行 `ARIA_TEST_MODEL_FORMAT=codex pnpm test:desktop:chat` 和 `ARIA_TEST_MODEL_FORMAT=openai-responses pnpm test:desktop:chat`。两个入口即便都请求 `/responses` 也不能据此判定等价。保留 [Rust 适配](../../../apps/desktop/src-tauri/src/model_codex.rs)及 CLI 定位逻辑。
- [ ] **用户自愿迁移。** 提供独立新建 Responses 配置的路径，展示地址、模型和能力差异，由用户配置凭据、确认连接并选择是否测试。新配置分配独立 ID 和绑定，不静默复制凭据或修改旧默认。原网关 ID 与草稿、地址、格式、预算和凭据相关，原地改格式会破坏绑定。原配置、历史和网关必须仍可访问。
- [ ] **通过后再收起新建入口。** 仅收起新建旧格式和「按当前地址配置 Codex」快捷操作，保留编辑、导入旧配置和历史重开。同步把 [WKWebView 回归](../../../apps/desktop/src-tauri/examples/chat_smoke.rs) 改为预置旧配置后打开，验证旧绑定、替代配置和取消迁移。发现能力缺失、旧会话无法继续或网关 ID 变化，恢复入口并停止收敛。本期不删除格式、适配实现或用户数据。

## 6. 兼容与迁移

### 6.1 配置与历史会话

- [source.ts](../../../apps/web/src/chat/source.ts) 与 [new-chat-model.ts](../../../apps/web/src/new-chat-model.ts) 的旧键 `aria.chat.source.<assistant>`、`aria.new-chat-model.<mac|web>.<assistant>` 一次性迁移到带版本的选择绑定。显式来源优先，旧直连绑定不能覆盖已选的 Codex 配置。无显式选择时采用 §4.2 建议默认。
- 保留服务端 `modelRouteId`、本机草稿绑定和网关身份校验。旧值无法读取、连接已更换或模型不可用时提示重新选择或清除默认，不能当成「未设置」。新记录写入成功前保留旧值，重复迁移结果一致。
- `ModelPrefs` 按当前用户、工作区和助手隔离。远端工作区不继承本机接收方绑定。现有 IndexedDB 草稿、服务端凭据、Codex profile 和已绑定线程不重写。隐藏或删除收藏不改变历史会话使用的模型。

### 6.2 从会话活动侧栏迁到调用链路（已迁移）

1. 使用同一组投影与回放样本校验两种引擎。保留原有「任务 / 步骤 / 模型 / 工具 / 授权」及 Codex 的文件、进度、异常记录，含没有 `tool.call` 的拒绝审计。
2. 在 [Chat.tsx](../../../apps/web/src/chat/Chat.tsx) 和 [CodexAgent.tsx](../../../apps/web/src/CodexAgent.tsx) 接入同一组 Tab。两个视图共享当前会话订阅，切换 Tab 不重复拉流、提交、审批或播放历史操作。
3. 已移除 `ActivityTrigger`、旧抽屉和窄屏弹窗入口。复用其中的明细、权限与错误处理。最终只留一个链路入口和对话内的定位链接。
4. 切换会话、助手或账号时清理旧的选中状态和异步响应。旧快照截断时标出「仅保留最近记录」，仍可查看已有片段；断线时显示延迟提示，重连后按 ID 合并。

## 7. 测试与验收

### 7.1 核心场景

| 场景 | 可验证结果 |
| --- | --- |
| 新装、未安装 CLI、已安装 CLI | 直连均可使用，Codex 按能力出现；切换模型和设置新对话默认互不影响。收藏、隐藏、最近和搜索跨刷新保留 |
| 旧配置迁移 | 构造同名模型、旧键冲突、失效 binding、存储不可读和远端工作区。不得把同名项当原接收方；重复迁移不改变已选项 |
| 普通问答与长任务 | 纯文本不出现工具摘要；有工具时每轮仅一行。展开看全部步骤和单步结果，切换 Tab 后草稿、滚动与展开状态保持 |
| 两轮周报样本 | 对话分别为 1 步、5 步；链路为 6 次工具、8 次模型、1 次授权。研发周报读取只有一行、两次尝试，共 1,299 ms。「仅异常」能找到这条已恢复记录 |
| 时间线与导航 | 顺序 / 耗时切换、拖选、组合搜索、空结果和清除筛选可用。点击条带与列表选中同一事件，上下游链接能跳到对应请求或工具；跳回对话聚焦对应步骤。小屏可返回列表，键盘可操作 |
| 审批与异常 | 折叠时写入预览、拒绝、修改、过期和待核对仍可达。拒绝不派发，重复点击不重复写入。回执未知不报告成功，不自动重试写入 |
| 乱序与隐私 | 重放进度增量、重试、重复终态、迟到审计、切换会话和截断快照。无重复、倒退或串会话；敏感样本不得出现在摘要、链路、搜索或交接包 |
| 模型切换与交接 | 原地切换只记录一次切换。跨提供方直连 → 直连、直连 → Codex、Codex → 直连、Codex → Codex 分别验证预览、过期、取消、失败恢复、幂等创建、两端定位、权限不继承与来源不可达 |
| 协议扩展 | 用固定样本覆盖 Gemini 列表、流式与非流式响应、工具声明、用量和错误。现有 OpenAI 兼容、Responses、Anthropic 与 Codex 继续通过各自契约测试 |

### 7.2 回归入口

- **单测与类型**：`pnpm typecheck`、`pnpm lint`、`pnpm test`。覆盖模型变更、授权、接收方校验和文件回执。P3 覆盖上下文预算、交接状态机、首轮引用和回执未知时禁止重放。
- **浏览器**：`pnpm test:e2e`。更新 [chat](../../../e2e/chat.spec.ts)、[devices](../../../e2e/devices.spec.ts)、[milestone5](../../../e2e/milestone5.spec.ts)、[desktop-ui](../../../e2e/desktop-ui.spec.ts) 中依赖旧文案、按钮或 dialog 的定位器，保留对审计、脱敏、失败重载和权限边界的断言；补充独立链路用例。
- **桌面**：`pnpm test:desktop`、`pnpm test:desktop:agent`、`pnpm test:desktop:chat`；涉及原生协议时运行 `pnpm desktop:test`。同步更新 [WKWebView 冒烟](../../../apps/desktop/src-tauri/examples/chat_smoke.rs) 与 [Codex 宿主集成](../../../apps/desktop/test-codex-agent.mjs)。
- **P0 / P1 专项回归**　[偏好与迁移](../../../e2e/model-preferences.spec.ts)、[直连与 Codex 回放](../../../e2e/trace-projection.spec.ts)、[按轮汇总](../../../e2e/turn-summary.spec.ts)、[链路交互](../../../e2e/trace-view.spec.ts)。两轮周报固定样本断言 6 次工具、8 次模型请求、1 次授权和 1,299 ms 重试总耗时。用 `pnpm test:standalone` 验证独立桌面版本机直连与重启恢复。

### 7.3 P0 / P1 验证记录（2026-12-21）

- 类型、Lint、构建和改动涉及的 TypeScript / CSS 格式检查通过。单测、Web 端到端、桌面集成及 Codex 宿主测试中有用例在机器休眠或负载较高时超时，已分别复跑通过。专项覆盖了无调用事件的拒绝审计、派发前拦截不计数、敏感字段过滤和窄屏返回定位。
- `pnpm desktop:test` 的 Swift 日历和 Rust 原生测试通过，`pnpm test:standalone` 验证了本机直连、选择默认模型、调整推理强度与重启恢复。端到端模型使用本机模拟上游。
- Codex 的 `pnpm test:desktop:agent` 已完整复验通过，含 52 项宿主测试和 WKWebView 的网关、审批、目录、读写及派发前拦截检查。测试插件安装期间关闭 OAuth 发现，收到安装回执后再显式连接 MCP，宿主与 WKWebView 均验证授权页访问次数为零。
- 旧版 Web 工作区的 `pnpm test:desktop:chat` 在锁屏时未能完成首个加密草稿写入。WKWebView 报告无法读取或保存 WebCrypto 主密钥。管理界面专项通过，完整流程仍需在系统钥匙串可用时复验。保留原加密存储和断言。

### 7.4 P3 验证记录（2026-12-22）

- 四条同机交接路径与 C2 已按[交接计划](../plans/2026-12-21-aria-handoff.md)分别验收。真实 CLI 连接本机模拟模型，六次连续交接验证目标地址、首发、权限和资料隔离。CLI 缺失、较早及协议不兼容由临时目录与测试替身覆盖。
- H7 在无 CLI 临时宿主中验证了同域同名模型跨提供方交接、明确确认的原地切换、地址变更阻断、首发前重启、删除与跨协议连续交接。扩展后专项 50 项、桌面集成 44 项均通过。
- H6 交接、模型选择、记忆与链路专项 47 项通过，桌面集成 41 项分组通过，两者有重叠。Swift 日历、Rust 默认测试、独立版及 Codex 版 WKWebView 通过，授权网页访问次数为零。
- 构建、类型、Lint 和改动代码格式检查通过。休眠和负载导致部分聚合回归超时，受影响的服务端、桌面与 CLI 测试均已单独复跑通过。未使用真实用户资料或真实模型服务。

## 8. 已确定的设计与待定事项

已确定的体验方向是 Codex 可选、选择入口统一、对话默认一行工具摘要、独立调用链路 Tab 和 Handoff。旧活动侧栏已合并。以下建议值供相应阶段决策使用，未确认的扩展不阻塞工具展示。

| 事项 | 当前建议 | 最晚确认阶段 |
| --- | --- | --- |
| 无历史偏好的新用户默认值 | 跟随助手默认直连，显式选择可覆盖；无可用配置时提示选择 | P1a 已采用 |
| 收藏、隐藏和最近使用 | 仅本机按用户、工作区、助手隔离；跨设备同步另议 | P1a 已采用 |
| 新增原生 API | 首批 Gemini；Azure OpenAI、Bedrock 按需求另评 | P2 |
| Codex 接入非 Responses 上游 | 首期保持原生或兼容 Responses 的网关，转译单独评估 | P4 |
| Handoff 摘要来源 | 首期本地确定性拼装，模型生成摘要需另行确认接收方和成本 | P3 |
| 交接完成后的源会话 | 只读，可回看和跳转；继续分叉另议 | P3 |
| 跨环境交接 | 首期只做同设备本地工作区，跨远端工作区或机器后置 | P3 |
