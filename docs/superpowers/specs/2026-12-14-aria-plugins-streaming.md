# Aria 第五阶段 · 插件管理与流式对话

> 交互参考。旧设备相关条款仅适用于兼容路径。 [当前架构](../../architecture/overview.md) · [权限说明](../../architecture/permissions.md)

2026-12-14 · Web 与 Mac 共用对话页

## 1. 按助手管理插件

「个人空间 → 插件管理」显示当前助手可配置的插件、版本、技能用途、工具绑定、执行位置、读写类型、外发目标和超时策略。开关对这个助手的所有对话生效。会话内的模型、工具调用和审批仍在「会话活动」查看。

| 操作 | 生效范围 |
| --- | --- |
| 停用插件 | 技能不再命中或接受手动加载，所有子工具停止新派发。保留子开关偏好 |
| 停用工具 | 从可加载的工具集合移除。技能的所有声明工具均已停用时不再检索该技能。纯说明技能仍可单独启停 |
| 重新开启 | 只能恢复服务端已安装的插件和已绑定的工具。被撤销的助手授权不恢复 |
| 新增插件或绑定工具 | 管理员修改 `ARIA_PLUGINS`、`ARIA_TOOL_BINDINGS` 并重启服务。清单和注册实现继续按[插件规范](2026-12-13-aria-plugin-spec.md)校验 |

文件检索与读取可以单独控制。保留 `files.search` 时，grep 可在绑定范围中匹配文本。停用 `files.read` 后只返回候选和匹配行号，不通过此插件交给模型选读。周报使用独立的 `reports.*` 工具，其中 `reports.search` 依赖 `reports.read`。日历写入仍须明确确认，详见[日历协议](2026-12-14-aria-calendar.md)。

## 2. 契约和提交边界

- Channels 经 `PLUGIN_MANAGEMENT` 仅调用 `list` 和 `change`。GET 和 POST 共用 `/api/plugins?assistant=main` 或 `assistant=life`。本机网页使用固定的所有者身份。POST 必须校验同源和 CSRF。
- POST 仅接受 `{"id":"files.read","enabled":false,"revision":7}`。成功返回当前 [PluginPanel](../../../packages/contracts/index.d.ts)。重复提交当前状态不增版本。旧版本返回 409，客户端取回最新状态，用户重新决定。未安装插件、未绑定工具、父插件停用时修改子工具均被拒绝。
- Access 给现有策略新增 `disabled` 字段，按助手保存停用 ID，已有用户迁移时默认为空。策略行加锁后核对版本，在同一事务更新开关、撤销该助手受影响的授权、递增版本并追加审计。若审计失败，整笔回滚。审计事件为 `plugin.enabled`、`plugin.disabled`、`tool.enabled`、`tool.disabled`。先按用户和助手过滤，再取最近 50 条。日志不保存对话、文件、模型密钥或工具参数。
- Plugins 在搜索和加载时读取偏好。Access 在工具授权时再次拦截，助手级权限默认关闭也不能跳过。策略更新后同步设备并重新检查待处理的卡片。版本由两个助手共享，旧审批和未派发的写入确认可失效。已发出的请求无法撤回，已派发的写入仍按原调用核对回执。
- 偏好持久化不改变设备配对和用户目录绑定。过去读取的数据和历史答复继续按原会话规则保存。关闭工具不会清除已有上下文。

## 3. 正文预览和停止

1. Agent 只给非日历的决策请求提供 `onPreview`。Models 使用 OpenAI Chat Completions 或 Anthropic Messages 的 SSE。一次性 JSON 响应复用完整校验。意图、选读、压缩以及日历结果不参与预览。
2. Models 从 `aria_ask` 或 `aria_finish` 动作提取可完整解码的正文前缀。工具调用、思考块、自由文本和原始参数不会进入预览。结束时校验动作类型、数量、结束原因、JSON 和长度。解析失败时先清除草稿，按已有模型策略处理重试。预览不能批准、派发或证明操作成功。
3. Agent 按用户、助手、会话保留一个内存草稿。Channels 在已有 SSE 连接上发送具名事件 `answer.preview`，内容为 `{taskId, stepId, messageSeq, text}`，其中 `text` 是累计正文，`null` 表示清空。每 40 ms 合并更新，慢连接只保留最新值。无事件编号，不改变持久游标，不进入压缩、审计或消息表。
4. 页面只展示当前运行任务、步骤和最新消息序号均匹配的草稿。中途刷新可以收到仍在生成的最新内容。最终消息通过步骤租约和任务状态检查后一次提交。服务重启不回放内存草稿。
5. 点击「停止」沿用 `/stop`，取消本会话任务，中断上游请求，清除预览，忽略迟到片段。已经提交的正式消息保留。等待写入回执或核对期间仍禁止停止。
6. React Markdown 和 GFM 渲染助手回复。跳过原始 HTML，图片只展示替代文本，仅保留 HTTP(S) 链接。桌面端仍受原生导航限制。用户消息、调用参数和审计明细保留纯文本展示，复制回复使用 Markdown 原文。

## 4. 验收

- [服务端插件测试](../../../apps/server/src/composition/plugins.test.ts)覆盖助手隔离、重启、越权、版本冲突、审计隔离和回滚。[日历测试](../../../apps/server/src/composition/calendar.test.ts)覆盖关闭写入后旧确认失效。
- [模型协议](../../../packages/assistant-core/src/modules/models/internal/stream.test.ts)覆盖分片、转义、Unicode、工具参数隔离、截断和用量。[会话预览](../../../apps/server/src/composition/stream.test.ts)覆盖重订阅、重试、停止与迟到响应。
- [浏览器验证](../../../e2e/milestone5.spec.ts)覆盖窄屏设置、跨窗口更新、刷新、Markdown 安全、停止与上游断开。[设备联调](../../../e2e/devices.spec.ts)覆盖关闭读取后仍能检索。[原生验证](../../../apps/desktop/src-tauri/examples/chat_smoke.rs)使用独立的 WKWebView 和临时服务。
