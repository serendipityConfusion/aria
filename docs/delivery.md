# Aria 验收记录与已知限制

截至 2026-12-24，基线 `1f33699`。目录清理基于 `71d471f`，桌面前端补测包含本次新对话目录暂存改动。本页记录开发阶段的功能边界与验证证据。使用方法见[文档导航](README.md)，待验证项见[路线图](roadmap.md)。

## 项目与交接专项验收

2026-12-24，在 macOS arm64、Node 24.4.1 和 Codex CLI 0.180.0 上使用临时数据验证。本轮覆盖子目录自动撤权和跨接收方命令暂停。复跑见[项目执行联调](development/testing.md#项目执行联调)与[跨引擎交接](development/testing.md#跨引擎交接与目录继承)。

| 验收层 | 本轮结果 | 证据与边界 |
| --- | --- | --- |
| 宿主与 CLI | 17/17 | [交接](../apps/desktop/src/codex/handoff.test.ts)、[直连](../apps/desktop/src/handoff/direct.test.ts)、[线程切换](../apps/desktop/src/handoff/codex.test.ts)和[设备工具](../apps/desktop/src/codex/device-tools.test.ts)。包含真实 CLI 与模拟 CLI，用本机模拟上游验证目录继承、首发接收方、断线和重启不重发 |
| 桌面前端 | 32/32 | [交接](../e2e/handoff.spec.ts) 23 项、[项目](../e2e/project.spec.ts) 9 项。在 Chrome 中验证任务模式、失败回执和窄屏恢复。直连会话移除失效目录后保留草稿和有效范围，Codex 会话在根目录仍有效时立即刷新失效子目录。浏览失效时返回最新列表。直连与 Codex 在首次发送前只暂存目录选择 |
| 原生项目执行 | 3/3 | [目录与离线沙箱](../apps/desktop/src-tauri/src/project.rs) 2 项、[独立宿主](../apps/desktop/src-tauri/src/assistant.rs) 1 项。在临时工程实际执行测试、修复、重测和撤销 |
| 目录清理单测 | 6/6 | [本机列表](../apps/desktop/src-tauri/src/client.rs)验证批量清理、目录仍存在时移除设备号失效的本机授权、持久化和重新授权。[路径检查](../apps/desktop/src-tauri/src/folder.rs)验证不同卷、同名重建、普通文件替换、失效子目录、符号链接和排除项 |
| 权限与任务恢复 | 2/2 | [授权竞争](../packages/assistant-core/src/modules/access/internal/prune.test.ts)验证旧结果不能覆盖新授权。[任务约束](../packages/assistant-core/src/composition/project-constraints.test.ts)模拟接收方变化，验证未知命令仍暂停且上下文隔离 |

独立宿主还验证了移走根目录、删除父目录后保留同根兄弟目录，以及重启后撤销最后一个失效子目录。该用例计入原生项目执行一次。测试读取实际挂载点，模拟设备号变化和外置卷挂载点缺失，未实测物理拔盘。

上述结果覆盖分层联调。未验证真实付费模型的任务完成率、完整 CLI 协议兼容性或打包应用中从交接到撤销的连续操作。CLI 版本矩阵仍按完整协议回归结果维护。

## 模型与会话

- **默认模型**　显式偏好优先，否则跟随助手默认直连。安装 CLI 只增加选项。默认入口失效时显示原因，用户核对接收方后重新绑定，保留输入框草稿。历史会话不会自动改投。
- **执行引擎**　普通 API 支持 Chat Completions、Responses、Anthropic Messages 和自定义地址。Codex 可选，入口为「Codex · 系统配置」和「Codex · Aria 配置」。未验证版本提示风险，按实际协议与审批能力决定可用操作。
- **调用链路**　对话中每轮显示一行摘要，展开查看步骤，独立链路页核对模型请求、工具、授权和错误。回归见[摘要](../e2e/turn-summary.spec.ts)与[链路](../e2e/trace-view.spec.ts)。

## 项目编辑与验证

- **会话目录写入**　明确要求写入后，Aria 在已授权会话目录中直接写入，不再逐次询问；说「写入前先确认」时仍展示预览，预览五分钟内有效，拒绝或发送新消息会取消。仅支持在已有目录中新建、替换全文或追加非空 UTF-8 文本，最终文件最多 64 KiB；修改或追加前须在本轮读取同一路径，原文变化时停止。结果未知时不自动重写。权限语义见[目录写入与项目沙箱决策](decisions/0002-directory-write-and-project-sandbox.md)。
- **项目模式**　单个会话目录下，直连模型可用 `project.plan` 维护计划、`files.patch` 替换唯一匹配的文本、`project.shell` 在离线临时副本运行常用编译和测试命令。已识别的命令沿用目录授权，其余命令仍需确认；副本限 1 GiB、6 万项，不含隐藏项、链接、排除项、target 和 coverage，执行限时 120 秒，构建产物不回写。只应授权可信项目，命令输出会交给当前模型。
- **差异与撤销**　单目录会话下方展示文件变更，多目录写入没有项目快照。任务结束后按同一文件从新到旧撤销，撤销新建会移除该文件；当前内容与写入时不同则停止。变更正文和命令记录在本机加密保存，每个会话保留最近 128 条，仅展示当前授权版本，删除会话时一并清除。回归见[项目单元测试](../packages/assistant-core/src/platform/project.test.ts)、[项目界面用例](../e2e/project.spec.ts)、[Rust 单元测试](../apps/desktop/src-tauri/src/project.rs)和[独立宿主联调](../apps/desktop/src-tauri/src/assistant.rs)。后者以模拟提供方驱动临时目录中的真实 `make test`，覆盖失败、再次修改、重测和撤销。普通 `cargo test` 会跳过这项联调，见[单独运行方式](development/testing.md#项目执行联调)。

## 切换与交接

| 操作 | 历史及权限 | 何时发送 |
| --- | --- | --- |
| 普通 API 跨提供方双击原地切换 | 保留历史和目录授权，历史及已读文件可能交给新提供方 | 切换本身不发送，后续请求使用新接收方 |
| 单击选择后确认摘要交接 | 同一逻辑对话显示提示，只带用户保留的摘要。当前会话目录范围自动沿用，审批和待执行操作留在来源 | 交接后首发复核接收方，首轮暂停自动记忆，连续交接不自动转发上一份摘要 |
| 符合条件的 Codex 首轮失败重试 | 无回复、无工具执行、无待核对操作时可切换模型，在原气泡编辑 | 重试替换原提问，保留未发送草稿 |

同机交接覆盖同一台 Mac、同一本机助手下的直连互换、Codex 转直连、直连转 Codex、两种 Codex 配置互换。前两种可在没有 CLI 时使用。交接后首次发送前可改选兼容接收方，保留已确认的摘要。目录范围随交接沿用，过期预览不能恢复旧授权，重启后保留；回归见[目录交接用例](../apps/desktop/src/handoff/directory.test.ts)与[交接用例](../e2e/handoff.spec.ts)。详见[操作与例外](user-guide/models.md#同机对话交接)。

## 桌面与 Web

`7981d27` 完成独立构建。共享界面和静态资源位于 [packages/ui](../packages/ui/)。[桌面入口](../apps/desktop/frontend/)使用 Tauri IPC，[Web 入口](../apps/web/src/)管理 HTTP、CSRF 和 Worker。

Mac 通过私有管道调用本机工具。登录远端工作区不会共享本机工具。跨端转移模型使用六字段 JSON，密钥、会话和授权不随文件迁移。

## 验证范围与缺口

以下是各阶段的本机记录，不能代替新版本回归。召回复测数据见[路线图](roadmap.md)，题集和统计口径见[评估说明](../apps/desktop/evaluation/README.md)。

- **同机交接与无 CLI 回归**　[交接用例](../e2e/handoff.spec.ts)使用临时加密历史，覆盖 360px 预览、删段、双击、丢响应重试、来源草稿、刷新和双向导航。[宿主用例](../apps/desktop/src/handoff/direct.test.ts)验证重启、配置变更、首轮附带与下一轮恢复。测试宿主传入空 CLI 配置，未卸载本机软件。[真实 CLI 用例](../apps/desktop/src/codex/handoff.test.ts)覆盖临时直连会话、本机和独立配置互换。桌面窗口验证原草稿、全新工作区、首发、链路去重和授权页零访问。
- **主链路与兼容性**　真实 Codex CLI 0.179.0 配合本机模拟上游，验证了文件读取、授权、写入确认和记忆召回。日历使用测试设备与 Swift 测试后端验证空档、确认、提醒参数、重复确认与回执。升级 CLI 时在[版本矩阵](../apps/desktop/src/codex/protocol.ts)登记通过验证的版本，补充对应的[协议样本](../apps/desktop/src/codex/fixtures/)，运行 `pnpm test:desktop:agent`。
- **容量**　`pnpm benchmark:memory` 使用合成文本与内存 PGlite。调整前以 2,000 条、9,496,891 字节测得解密含解析 62.3 ms、加载含解密 112 ms、首次搜索 14.5 ms、首次草稿建议 669.7 ms。提高上限后按 2,000 条、10,000,000 字节复测，解密含解析 75.9 ms、加载含解密 204.1 ms、首次搜索 27.3 ms、预热后搜索 12.4 ms、预热后建议 4.5 ms。首次建议计算 983.9 ms，100 条起交给 Web Worker 预热。以上为本机单次测量，不包含界面渲染。每条消息仍限制为 8 条、6,000 字。
- **导入和管理**　[冒烟用例](../e2e/memory.spec.ts)使用临时加密库，覆盖文件夹选择与取消、50 段预览与删改、重复项确认、来源回看、合并、批删、周回顾、模板草稿和统计。满额用例将加密库填到两项上限，校验界面配额、分批显示、关键词搜索、后台建议和超额拦截。CI 另覆盖目录授权、Biome 和词法基线。
- **分发**　已构建 arm64 本机 ad hoc 签名包，解压后复核 SHA-256、签名、权限和系统框架链接。随包运行时通过独立启动、满额库导入、重启后检索与助手隔离测试。提供[首次打开和源码构建路径](user-guide/desktop.md)。尚未确认 Developer ID 身份、进行公证、对外发布或在无开发环境的 Mac 上验收。

后续构建已支持固定本机签名和独立钥匙串组件。上面的临时签名结果仅代表早期包，不能证明已获公证。

更多实现细节见[架构决策](decisions/README.md)和[审计与回执示例](examples/)。
