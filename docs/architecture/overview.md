# 系统架构

[文档首页](../README.md) · [任务执行](agent-runtime.md) · [权限与数据](permissions.md) · [设计决策](../decisions/README.md)

实现基线 `2a9ad6c`（含依赖更新 `1c3767d`）。本页描述当前部署和调用关系。

## 运行边界

```text
共享 UI（packages/ui）
├─ Mac 桌面入口 → Tauri IPC → Rust 宿主 → 私有管道 → Node 本机宿主
│                                                  ├─ 直连会话 → assistant-core
│                                                  └─ Codex 会话 → CLI app-server
├─ Mac 登录远端 → 远端工作区 API → 账号独立运行时
└─ Web 入口 → HTTP / SSE → NestJS + Fastify → assistant-core

资源中心 → 提供文本技能、模型模板和作者签名桌面插件，桌面插件仅限 Mac 本机手动安装
```

| 组件 | 职责与数据归属 | 实现 |
| --- | --- | --- |
| 共享界面 | 展示任务、模型和权限，按运行端选择传输方式 | [UI](../../packages/ui/src/) · [桌面入口](../../apps/desktop/frontend/) · [Web 入口](../../apps/web/src/) |
| Mac 宿主 | 本机模型网络、目录句柄、系统日历、离线执行。私有帧与界面请求分开 | [Rust](../../apps/desktop/src-tauri/src/assistant.rs) · [Node](../../apps/desktop/src/host.ts) |
| 助手核心 | 组合对话、任务、模型、插件、访问策略、工具、上下文和审计，按作用域访问数据库 | [装配入口](../../packages/assistant-core/src/composition/runtime.ts) · [模块](../../packages/assistant-core/src/modules/) |
| 自托管服务 | 管理 Web 入口和账号。管理库支持 PGlite 或 PostgreSQL，远端账号工作区分别使用 PGlite | [HTTP](../../apps/server/src/composition/http.ts) · [工作区契约](../../packages/assistant-core/src/composition/workspace.ts) |
| Codex | 管理原生线程、项目和 CLI 能力。Aria 负责对话入口、受控工具及同机交接 | [Codex 宿主](../../apps/desktop/src/codex/host.ts) · [交接协调](../../apps/desktop/src/handoff/coordinator.ts) |

Mac 对话和设置共用应用内的同一个 WebView。设备设置由 [Rust 宿主](../../apps/desktop/src-tauri/src/device_settings.rs)核对当前工作区和设置分类后处理，目录路径由系统选择器提供。移除目录和撤销模型连接授权需要系统确认。

Mac 不依赖本机 Web 端口。登录远端切换整个工作区，不能让服务器接管 Mac 工具。浏览器本机模型由浏览器请求，Mac 本机模型经原生网络请求，服务端入口由服务端请求。用户选择的模型服务可能位于外部网络。

## 上下文与连续性

| 信息 | 作用域与生命周期 |
| --- | --- |
| 会话消息与摘要 | 按工作区、助手和会话保存。压缩减少模型输入，不能撤回已发送的数据 |
| 任务状态与回执 | 目标、步骤、待答问题、调用与结果用于续接。遇到未知副作用先核对 |
| 项目记录 | 会话内按目录授权版本保存计划、命令与变更。[暂停判断和模型上下文](agent-runtime.md#命令暂停与恢复)分别核对任务与接收方。没有独立的跨会话项目知识库 |
| 个人记忆 | Mac 按助手隔离，独立于原对话。来源可追踪，自动保存单独开关 |
| 交接资料 | 用户核对摘要，首轮附带。保留原生线程边界，目录范围沿用，待审批操作不转交 |

## 扩展边界

- **模型**提出动作，**Agent** 负责推进任务，**工具**完成具体操作，**技能**给出任务做法。**插件**组织并提供这些能力。安装技能不会同时批准执行。
- 可安装包遵循 [v1 规范](../superpowers/specs/2026-12-13-aria-plugin-spec.md)和[运行时 Schema](../../packages/assistant-core/src/modules/plugins/internal/manifest.schema.json)。本机插件和资源中心允许的内容不同，见[安装指南](../user-guide/plugins.md)。
- 个人记忆是随宿主编译的[可信对话插件](../superpowers/specs/2026-12-19-aria-conversation-plugin.md)。导入包不能借此取得宿主密钥或回复钩子。
- MCP 和原生多代理取决于 Codex 的配置和能力。内置快捷模板填充可编辑草稿。Mac 本机直连技能可逐次确认调用 v2 插件显式导出的只读工具。[多步骤任务](../user-guide/workflows.md)由 Mac 本机调度，阶段按顺序运行。要求人工验收的结果保存在待验收区，通过后才写入可引用结果。直连子 Agent 仍属[规划](../roadmap.md)。

## 演进约束

先在现有执行器上建立行为基线，再拆分技能与工具目录。未来统一调度需保留文件摘要校验、日历一次确认、项目沙箱、Codex 原生策略和各自的恢复语义。新增提供方不能通过同名工具扩大权限。
