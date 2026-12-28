# 构建与插件开发

[文档首页](../README.md) · [能力矩阵](../capabilities.md) · [权限与数据](../architecture/permissions.md)

所有命令在仓库根目录执行。[桌面依赖与签名](../user-guide/desktop.md) · [启动 Web](web.md) · [验证](testing.md)

## 使用 Make 编译

在项目根目录使用 Node.js 24、pnpm 12.30.1 和 GNU Make。首次运行 `make install` 安装依赖。运行 `make help` 查看完整命令。

| 命令 | 用途 |
| --- | --- |
| `make` 或 `make build` | 编译整个 pnpm 工作区，不生成原生应用 |
| `make web server` | 仅编译 Web 前端、服务端及其依赖 |
| `make registry` | 编译资源中心及其依赖 |
| `make dev` | 编译并启动 Web 服务 |
| `make desktop-debug` | 在 Mac 上编译调试版，不启动 |
| `make desktop` | 在 Mac 上编译并运行调试版 |
| `make desktop-build` | 打包并校验 macOS 应用，默认生成 `apps/desktop/src-tauri/target/release/bundle/macos/Aria.app` |
| `make docs-check` | 单独运行[文档检查](testing.md#文档检查) |
| `make check` | 依次执行文档检查、代码规范检查、类型检查和单元测试 |

桌面打包沿用项目的签名和旧包替换规则。需要保留项目里的旧包时，可指定项目构建目录之外的输出位置，例如 `make desktop-build CARGO_TARGET_DIR="$HOME/Downloads/Aria-build"`。

## 让宿主加载插件

[个人记忆](../../apps/desktop/src/plugins/memory/index.ts)是随 Mac 客户端编译的对话插件 `aria-memory`。它通过 [ConversationPlugin 契约](../../packages/assistant-core/src/modules/plugins/contract/index.ts)接入直连模型，通过 [Codex 回合扩展](../../apps/desktop/src/codex/turn-extension.ts)接入 Codex。[界面与状态](../../packages/ui/src/plugins/memory/index.ts)跟随当前助手的插件开关。只有本机宿主能注册这类插件，导入的技能包不能挂接回复、取得加密密钥或直接访问记忆库。停用插件时，Aria 在同一事务中更新开关、清除待处理回合的记忆引用并关闭自动记忆。

可从 [writing 清单](../../plugins/writing/manifest.yaml) 和[技能正文](../../plugins/writing/skills/polish.md)开始。将新的文本插件放在 `plugins/<插件 ID>/`，加入启用列表，重启后加载。正文修改时同步递增清单版本。带工具的插件可参考[时钟清单](../../plugins/clock/manifest.yaml)与[契约文件](../../plugins/clock/tools/clock.now.json)。仅允许与[服务端注册表](../../packages/assistant-core/src/modules/tools/internal/builtins.ts)中版本、权限、执行位置、外发目标和契约摘要匹配的受信任读取实现。[日历插件](../../plugins/calendar/manifest.yaml)由[固定日历执行器](../../packages/assistant-core/src/modules/tools/internal/calendar.ts)单独校验和执行。工具契约摘要由 `fingerprint(JSON.parse(文件内容))` 生成。开发机启用的插件配置错误会阻止启动，修正清单或从启用列表移除后再启动。

## 代码边界

[装配入口](../../packages/assistant-core/src/composition/runtime.ts)通过公开契约连接会话、任务、上下文、模型、插件和编排模块。HTTP 层由 [Nest 装配](../../apps/server/src/composition/http.ts)注入受限接口。Web 与服务端共用[传输类型](../../packages/contracts/index.d.ts)。测试检查模块导入与 Nest 令牌可见性。

本机工作区与 Web 管理页各自供单个用户使用。远端工作区按预设账号隔离，通过[工作区契约](../../packages/assistant-core/src/composition/workspace.ts)处理会话、模型选择和插件操作。助手级授权默认关闭，服务端校验用户、助手、数据归属、工具绑定和模型入口。Web 管理页使用 SSE，Mac 通过工作区长轮询获取可回放的步骤与临时回复预览。模型只提议动作，日历写入、逐次确认和回执核对由代码执行。[机器人适配器](../../apps/server/src/modules/channels/contract/index.ts)提供入站消息与事件订阅，审批返回网页，暂未连接具体平台。详见[现行系统架构](../architecture/overview.md)和[历史技术选型](../superpowers/specs/2026-12-13-aria-stack.md)。
