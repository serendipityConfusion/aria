# 本机系统插件

[使用说明](../user-guide/plugins.md) · [用户自定义扩展](../user-guide/extensions.md)

系统插件随 Aria 一起构建。它们使用宿主提供的数据库、设备服务或项目桥接能力。用户导入的 MCP、CLI、脚本、HTTP API 和技能只能通过自定义扩展接口运行，不能注册宿主路由、加载原生代码或修改授权流程。

## 注册入口

| 位置 | 负责内容 |
| --- | --- |
| [共享清单](../../packages/contracts/system-plugins.js) | 桌面默认插件、打包目录、绑定、工作区入口和表单元数据 |
| [桌面注册表](../../apps/desktop/src/plugins/registry.ts) | 合并当前助手的已安装技能与内置能力，按实现类型选择执行器，拒绝重复路由 |
| [Shell](../../apps/desktop/src/plugins/shell.ts) 和[自定义扩展](../../apps/desktop/src/plugins/extensions.ts) | 初始化各自的加密存储，声明管理接口和执行器 |
| [插件包管理](../../apps/desktop/src/plugins/packages.ts) | 注册本机预览、安装、市场和调试接口，切换工作区时清除待确认预览 |
| [个人记忆](../../apps/desktop/src/plugins/memory/index.ts) | 会话绑定、回复处理、历史引用、禁用和清理，沿用原有按助手隔离的存储 |
| [设备插件](../../packages/assistant-core/src/composition/device-plugins.ts) | 根据加载清单生成设备工具定义，日历写入使用独立回执并禁止自动重试 |
| [文件执行器](../../packages/assistant-core/src/modules/tools/internal/file-provider.ts) | 核对文件和报告的工具契约、版本、路径与返回结果 |
| [工作区注册表](../../packages/assistant-core/src/platform/workspace/index.ts) | 分派文件、检查点、Git、工具链操作并执行公共前置检查 |

本机包可引用的内置工具由共享清单中的 `reuseOrder` 显式指定，未声明的插件不会自动开放绑定。脚本、固定地址查询、Codex 技能、本机 Shell 和自定义扩展按实现类型注册执行器。重复注册或没有已注册执行器时拒绝调用。

工作区入口按可信清单生成。操作名只能匹配已注册的处理函数。宿主在队列事务内锁定会话并核对目录版本。检查点限定当前任务，写回撤销、提交和推送还需要确认、匹配变更摘要且没有未完成任务。推送必须匹配提交回执的分支和提交号。Git 查询和实际推送在队列事务结束后执行，原生层继续核对目录及仓库状态。

工具链插件只把已校验的项目设置交给原生运行端。项目说明的授权与接收方绑定。构建、验证命令仍由宿主检查任务模式、重复命令、授权目录和回执。修改插件清单不能跳过这些检查。

## 添加系统设置

在共享清单中声明 settings 和 fields，在桌面插件的 routes 中注册对应的本机接口。表单仅在宿主报告该接口可用时展示。GET 返回当前助手的配置，POST 校验、持久化并返回生效值。保密信息应使用单独的凭据存储，不得放入普通表单的读取结果。

[表单组件](../../packages/ui/src/PluginPreferences.tsx)处理读取、保存和反馈，[字段组件](../../packages/ui/src/PluginFields.tsx)支持文本、数字、下拉框、复选框、变量列表和本机工具链清单。运行环境字段由助手和项目复用，projectOnly 限制仅项目可见的选项。涉及文件写入、目录授权、日历确认、个人资料和 Git 提交的交互仍使用各自的专用界面。

新增工作区操作时在 [WorkspacePlugin](../../packages/assistant-core/src/platform/workspace/contract.ts) 中选择对应检查类型，并添加注册、拒绝和成功路径测试。新增系统插件需要重新构建桌面包。普通业务接入优先使用[自定义扩展包](../user-guide/extensions.md)。
