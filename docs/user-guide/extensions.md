# 本机自定义扩展

[插件与技能](plugins.md) · [示例扩展包](../../apps/desktop/examples/extensions/writing.json)

Mac 本机工作区的直连模型可以使用自定义扩展。工作助手和生活助手分别管理。Web、远端账号工作区和 Codex 原生会话没有这个入口。

## 第一次使用

1. 打开「设置 → 插件 → 自定义扩展 → 导入与导出」，选择上面的示例 JSON，核对预览并确认导入。导入时不会连接服务或启动程序。
2. 展开「整理会议决议」，点「启用」。在新对话中输入「整理会议决议，周三前由小林提交预算」。技能说明会交给模型，无需启动工具。
3. 展开「统计文本行数」，点「编辑与检查」，核对脚本、参数定义并保存，再启用。在对话中点名「统计文本行数」并提供两行文本。核对授权卡片中的文本，允许后应得到两行。
4. 在「调用记录」里刷新查看结果。若没有匹配，检查当前助手、扩展开关和工具开关，尝试同时写出扩展名与工具名。计划、解释、验证模式会过滤自定义工具。

也可以从「添加扩展」新建，或用「模板中心」填写示例配置。模板不会安装程序或完成登录。GitHub、GitLab、Notion、飞书及数据库等模板需要自行核对服务地址、启动参数和认证方式。需要交互式 OAuth 的服务不能直接通过这里登录。

## 接入方式与权限

| 类型 | 用户配置 | 执行方式 |
| --- | --- | --- |
| MCP stdio | 本机命令名或绝对路径，每行一个固定参数 | 勾选同意后，测试和保存都会启动程序并读取工具列表 |
| MCP Streamable HTTP | HTTPS 地址，或回环地址上的 HTTP 服务 | 使用可选 Bearer 令牌，支持 JSON 和事件流响应 |
| CLI | 程序和固定参数 | 保存时检查可执行文件。调用时标准输入为一行参数 JSON，返回 stdout 文本 |
| HTTP GET / POST | 固定地址，不含账号、查询串和片段 | GET 将参数编码到查询串，POST 发送 JSON 对象。响应须为 JSON，不跟随跳转 |
| JavaScript | 定义同步函数 `function run(params) { return { ... } }` | 在隔离环境执行，返回可序列化的对象 |
| 技能 | 名称、匹配关键词和技能说明 | 可从 Markdown 文件读取正文和 name 字段，编辑后保存。不会加载同目录的其他文件 |

**只使用可信来源。** stdio 和 CLI 以当前用户权限运行，没有文件或网络沙箱，工作目录为根目录。命令搜索路径为 `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`。本机程序即使只做工具发现也能访问文件和网络。外部调用可能修改数据，参数会传给扩展，结果会交给对话模型。超时或中断后先核对实际结果，再决定是否重新发起。

- 保存、导入和回退后默认停用。展开工具可查看说明与参数定义，并单独禁止调用。外部工具逐次确认，隔离脚本可按授权卡片在任务内复用最多 1 小时，或在所选项目内复用 24 小时。配置、参数或接收方变化后需重新核对。
- 本机程序用「环境变量 JSON」，HTTP 用「Bearer Token」。凭据随本机配置加密保存，界面和导出包不返回凭据值。仅类型、目标和固定参数均不变时，编辑留空会沿用凭据。可显式移除。不要把密钥写进命令参数、脚本、URL、关键词或技能正文，这些字段会被导出。工具自身也可能在结果中返回敏感信息。
- MCP 每次调用重新连接并核对所选工具定义，不保留跨调用会话。不适合依赖持久浏览器标签页等进程状态的工作流。定义变化时重新编辑并连接保存。连接检查预算为 15 秒，调用预算为 25 秒，隔离脚本另有 3 秒限制。工具发现最多 16 页、128 个工具。CLI 输出和普通 HTTP 响应最多 60000 字节，最终结果最多 65536 字节。
- 最近 80 条记录显示时间、扩展、操作、耗时和状态。连接失败时检查程序路径、执行权限、服务地址和认证方式。工具定义不受支持时检查下方的参数约束。遇到并发更新，刷新后核对当前版本再编辑。

## 配置迁移和打包

「导出 MCP JSON」只包含 MCP 服务。「导出扩展包」包含全部类型的配置。两者都不携带启用状态、工具目录、授权、历史版本或凭据。导入 MCP JSON 前先移除 env 和 headers，之后在编辑页单独填写凭据。

```json
{
  "mcpServers": {
    "本机演示": { "command": "mcp-server-everything", "args": [] },
    "本地 HTTP": { "url": "http://127.0.0.1:3000/mcp" }
  }
}
```

每批最多 32 项，名称须唯一。同名更新需明确勾选，会清除旧凭据并停用。保留一版配置供回退。回退同样清除凭据。删除没有回退入口。非纯技能在导入后需编辑并保存，MCP 会重新发现工具。

Aria JSON 的顶层为 `{"format":"aria.extensions.v1","items":[...]}`。每项必填 name 和 kind。kind 可选 stdio、mcp、cli、get、post、script、skill。target 为命令、地址或脚本，args 为固定参数字符串数组，keywords 为匹配词数组，instructions 为技能说明，schema 为参数定义。纯技能必填 instructions。详见[可导入示例](../../apps/desktop/examples/extensions/writing.json)。

参数定义根节点为 object。请明确列出 properties 和 required，未列出的参数会被拒绝。支持基本标量、数组及其 items、对象、嵌套 anyOf、枚举和常用长度或数值上下限。嵌套最多 6 层，每个对象最多 64 个属性。不支持引用、oneOf 或 allOf。请在扩展程序内再次校验参数，其他约束如正则表达式可能被忽略。

在仓库根目录运行以下命令可校验和合并一个或多个 JSON 包。打包只检查配置，不执行程序、脚本或连接目标。输出文件应与输入分开。

```sh
pnpm --filter @aria/desktop... build
node apps/desktop/pack-extensions.mjs apps/desktop/examples/extensions/writing.json > /tmp/aria-writing.json
```

## 本地兼容性验收

在独立目录预先安装可信的 Everything、Filesystem 和 Playwright MCP 可执行程序，并准备 Playwright 可用的浏览器。将命令中的目录替换为这些程序所在目录。验收脚本创建临时文件并在结束后清理，不需要第三方账号。

```sh
node apps/desktop/prepare-runtime.mjs
apps/desktop/src-tauri/runtime/node apps/desktop/evaluation/extensions.mjs /path/to/node_modules/.bin --runtime
```

[验收脚本](../../apps/desktop/evaluation/extensions.mjs)检查 echo 回显、读取指定临时文件、列出隔离浏览器的空白标签页。Streamable HTTP 的协商、Bearer 和事件流由[本地协议测试](../../apps/desktop/src/extensions.test.ts)覆盖。上述测试不代表已验证第三方账号或数据库连接。
