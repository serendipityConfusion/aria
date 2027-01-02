# Web 服务与远端工作区

[文档首页](../README.md) · [能力矩阵](../capabilities.md) · [权限与数据](../architecture/permissions.md)

## 启动

使用 Node.js 24 和 pnpm 12.30.1。在项目根目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

1. 等待终端出现 `ARIA_READY`，在同一台电脑上打开 [http://localhost:3210](http://localhost:3210)，直接进入对话。请使用 `localhost` 主机名。
2. 先在「设置 → 模型」添加并选择入口，或用 `ARIA_DEFAULT_MODEL=demo pnpm dev` 显式启动演示服务。以下示例按演示模式验收。发送“伦敦现在几点？”。在「调用链路 → 工具」中选择 **clock.now 调用明细**，查看城市参数、时间和时区。
3. 发送“帮我润色邮件”。看到追问后刷新页面，再发“明天把报表发给我。”，应在同一任务中得到润色结果。打开「调用链路 → 步骤」，查看技能、模型去向和引用消息。
4. 发送“为什么天空是蓝色的？”，查看未匹配技能时的通用回答。邮件润色和普通问答均不会执行工具。
5. 要接入自己的模型，在「设置 → 模型」中[新增入口并选择模型](../user-guide/models.md#管理模型)。

`pnpm dev` 构建并启动服务。后续可用 `pnpm start` 启动已有构建，修改代码后重新构建。按 Ctrl+C 停止。重启后保留历史会话、待答问题和事件序号。

**端口已被占用（EADDRINUSE）**　如果 Aria 已经在运行，可直接打开 [本机网页](http://localhost:3210)。如需重启，请先在原终端按 Ctrl+C。找不到原终端时，macOS 可用 `lsof -nP -iTCP:3210 -sTCP:LISTEN` 查看占用进程，确认是本项目的旧服务后再停止它。同一数据目录只运行一个实例，避免改用其他端口同时打开同一个数据库。

## 远端工作区

桌面端通过 `pnpm desktop:prepare` 构建本机运行环境，无需构建 Web。自托管部署可分别运行 `pnpm --filter @aria/web... build` 和 `pnpm --filter @aria/server... build`，再用 `pnpm start` 启动服务。两端共用 [React 界面](../../packages/ui/src/main.tsx)。

1. 在 Aria 服务所在机器的项目根目录运行 `pnpm user:set alice`。按提示输入至少 12 个字符的密码，终端不回显。用户名区分大小写，允许字母、数字和 `._-`。重复执行为该账号重设密码，工作区保留。默认写入 `.aria/users.json`，可用 `ARIA_USERS_FILE` 指定绝对路径。文件只含用户 ID、用户名、随机盐和 scrypt 摘要。移除该文件中的账号条目可禁用账号。变更后重启服务。
2. 服务管理员在 `.env` 配置支持的模型和密钥，例如 `ARIA_DEFAULT_MODEL=openai`、`ARIA_OPENAI_MODEL`、`ARIA_OPENAI_API_KEY`。新会话继承服务器启动默认，账号可在会话中改选服务端已配置的入口。Web 管理员在网页上保存的私人模型、默认覆盖和历史不会自动分享。没有配置时，登录后仍可看历史，发送前须选可用模型。
3. 服务默认只监听回环地址。在本机测试可填 `http://localhost:3210`。跨机器使用可信 HTTPS 反向代理，仅允许精确路径 `POST /api/workspace/v1/login`、`/api/workspace/v1/request` 和 `/api/workspace/v1/logout`，保留 Authorization 和 X-Aria-Client 请求头，长轮询超时设为至少 35 秒。不要公开本机免登录管理页和设备接口。禁止记录密码、请求正文和认证头。
4. 在 Mac 侧栏点「设置 → 账号与服务器」，填写网址、用户名和密码。登录后，页面切换到远端账号的对话、助手、插件与模型。远端任务在服务器执行，本机模型、目录、日历和审批不会共享。远端工作区目前支持写作、[生成插件草稿](../user-guide/plugins.md#在对话中创建插件)、时钟和管理员启用的天气能力。
5. 在侧栏点击「设置 → 账号与服务器」，选择「退出登录并返回本机」。切换时先保存草稿。远端断网不会改发本机，重开可重连或退出。离线退出时本机删除加密登录信息，远端无法收到撤销请求，原登录最迟 7 天过期。

本机工作区无需账号。未配置账号文件时远端登录入口不启用。远端会话数据在 `ARIA_DATA_DIR/workspaces/` 下按账号独立保存，即使 Web 管理库使用 PostgreSQL，账号工作区仍使用本地 PGlite。请同时备份数据目录和账号文件。

## 本机使用与服务器登录

Mac 应用和自托管 Web（默认 `http://localhost:3210`）分别进入各自的工作区，历史、凭据和授权独立保留。

**仅限可信本机使用。** 能访问本机网页的人可以读取历史、发送消息和修改设置。请勿向外网转发本机网页或管理接口。服务只监听回环地址，本机页面只接受 `localhost`，写请求还会校验来源和 CSRF 令牌。

只有使用[远端工作区](#远端工作区)时才需要在 Mac 的「设置 → 账号与服务器」填写服务器网址、用户名和密码。远端不可用时可选择「退出登录并返回本机」，不会自动把远端消息改发到本机模型。若上次登录信息损坏，点「清除失效登录并使用本机」即可恢复本机功能，保留原有会话和模型。

## 服务端启动配置

在根目录创建 `.env`，可参考[配置示例](../../.env.example)。修改环境变量后重启服务并刷新网页。配置了 API Key 的内置入口也可在设置页选择，修改这些只读入口需编辑环境变量。请限制配置文件的读取权限，不要提交到仓库。能使用本机服务的人也能修改模型设置。

| 配置 | 作用 |
| --- | --- |
| `ARIA_DEFAULT_MODEL` | 默认无模型，可显式启用 `demo` 或配置 `openai`、`openai-responses` 或 `anthropic` |
| `ARIA_OPENAI_*`、`ARIA_ANTHROPIC_*` | 各自配置 `BASE_URL`、`MODEL`、`API_KEY`、`PROXY`、`PROXY_AUTH`、`CONTEXT_WINDOW`、`MAX_OUTPUT_TOKENS`。Anthropic 另支持 `VERSION` |
| `ARIA_ALLOWED_MODEL_ORIGINS`、`ARIA_ALLOWED_PROXY_ORIGINS` | 设置页可用的额外模型和代理来源，用逗号分隔，只写协议、主机和端口。默认允许官方 OpenAI 和 Anthropic 地址，代理默认未放行 |
| `ARIA_ALLOWED_PRIVATE_ORIGINS` | 允许使用的本机或私网网关、代理来源，用逗号分隔。例 `http://127.0.0.1:7890` |
| `ARIA_DEFAULT_COMPACT_MODEL` | 默认与主入口相同，显式设置后使用对应入口的凭据、代理和预算压缩历史 |
| `ARIA_COMPACT_TRIGGER_RATIO`、`ARIA_COMPACT_KEEP_RECENT_TURNS`、`ARIA_COMPACT_MAX_SUMMARY_TOKENS` | 默认在输入预算的 80% 触发，优先保留最近 3 轮，摘要上限为 1200 与压缩入口输出预算的较小值 |
| `ARIA_PLUGINS` | 两位助手启用的插件，默认 `writing,plugin,clock,reports,files,calendar`。显式配置时加入 `plugin` 才能使用创建插件技能，空字符串全部禁用 |
| `ARIA_TOOL_BINDINGS` | 用户允许的工具，默认 `clock.now,reports.read,reports.search,files.search,files.read,calendar.free_busy,calendar.create`，空字符串全部禁用。启用插件和绑定工具分别校验 |
| `ARIA_TOOL_POLICY` | JSON 读取策略，按字段依次采用工具覆盖、助手默认、用户默认、系统默认 |
| `ARIA_DATA_DIR` | 数据目录，默认位于项目下的 `.aria`。保存模型配置密钥和设备回执密钥，使用外部 PostgreSQL 也需保留此目录 |
| `ARIA_DATABASE_URL` | 可选的独立 PostgreSQL 连接串。使用专用库与单实例，自动执行版本化迁移。不会自动搬迁 PGlite 数据 |
| `ARIA_PORT` | 本机端口，默认 3210，仅监听 127.0.0.1 |

## 连接模型

选择 `openai`、`openai-responses` 或 `anthropic` 后，分别设置 `ARIA_OPENAI_API_KEY`、`ARIA_OPENAI_RESPONSES_API_KEY` 或 `ARIA_ANTHROPIC_API_KEY`。按供应商可用模型修改示例模型名。兼容网关填写含版本前缀的根地址，服务分别追加 `/chat/completions`、`/responses` 或 `/messages`。对话需要支持单次强制工具决策，压缩使用不带工具的 JSON 文本。设置里的连接测试只发固定短消息，只验证连接和基础响应。

代理独立配置，支持 HTTP 或 HTTPS CONNECT，凭据用单独的 `PROXY_AUTH` 设置为 `用户名:密码`。地址禁止内嵌凭据、查询串和片段。模型默认要求 HTTPS。使用内网或回环地址时请显式放行对应的完整来源。服务端校验直接连接的解析地址，不跟随重定向，代理故障不回退直连。代理负责最终目标解析，请仅使用可信代理。

**凭据备份**　确认发布的入口及凭据由服务端使用 AES-256-GCM 加密后存入数据库。请单独备份 `ARIA_DATA_DIR/model-profiles.key`，仅服务进程账号可读写。丢失密钥、移除已引用的内置入口或收紧已保存地址需要的白名单，可能导致服务无法恢复配置。应先在设置中改选并删除不再使用的入口，再调整环境变量。

**数据范围**　使用远端入口可能产生费用。意图和决策会发送必要历史、任务、技能和已授权的工具结果。独立压缩入口接收待合并的早期对话及已有摘要。更改接收方后，正在自动恢复的工作会暂停。继续向旧会话发消息或主动压缩会将所需历史交给当前入口。如不希望传递历史，请新建对话。含本机文件数据的会话会阻止第三方工具外发。撤销所用目录的绑定、改变权限开关、撤权或更改全局模型接收范围后，受影响的对话仅供回看。原地切换模型时，已确认的读取范围继续有效。服务端用 `ARIA_DATA_DIR/device-receipt.key` 加密待汇总文件回执和日历调用记录。请将该密钥与数据库分开备份。文件回执密文在任务终结时清理，日历记录保留至删除对话。已经生成的聊天回复保留到用户删除对话。数据库保存原文、摘要和只读调用数据，依赖操作系统和数据库的访问控制。审计日志与模型请求记录分开存放，均不保存业务正文或凭据。

## 启用天气查询

如需联网查询，把以下两行写入 `.env`，重启后发送“北京天气怎么样？”。仅启用插件且未绑定工具时，服务端会拒绝读取并留下审计记录。

```dotenv
ARIA_PLUGINS=writing,plugin,clock,reports,files,calendar,weather
ARIA_TOOL_BINDINGS=clock.now,reports.read,reports.search,files.search,files.read,calendar.free_busy,calendar.create,weather.query
```

天气工具只向 [Open-Meteo](https://open-meteo.com/) 发送所选城市的固定坐标与查询选项，不发送用户原话。模型代理只用于模型请求。时间和天气工具支持北京、上海、广州、深圳、香港、东京、新加坡、伦敦、巴黎、纽约、洛杉矶、悉尼、柏林、多伦多和迪拜。可先发送“世界时钟”，等助手追问城市后再补充。

## 超时与恢复

通过环境变量配置的模型默认等待 180 秒。`ARIA_MODEL_TIMEOUT_SECONDS` 设置通用值，`ARIA_OPENAI_TIMEOUT_SECONDS`、`ARIA_OPENAI_RESPONSES_TIMEOUT_SECONDS`、`ARIA_ANTHROPIC_TIMEOUT_SECONDS` 分别覆盖相应协议，取 1–1800 的整数秒。重启服务后生效。手动发布的模型使用提供方表单中的设置。流式回复按空闲时间计时，代理和上游仍可能提前断开。

文件、城市时间和天气工具默认派发超时 5 秒，执行超时 30 秒。日历工具使用独立的 30 秒请求预算，核对回执每次 5 秒，写入不自动重发。仅在上次只读尝试结束后重试暂时性错误，默认额外 3 次，间隔 1、2、4 秒，遵守更长的限流等待。超时值取 1–3600000 的整数毫秒，`maxRetries` 取 0–10 的整数。以下配置只取消天气工具的自动重试。

```dotenv
ARIA_TOOL_POLICY='{"defaults":{"dispatchTimeoutMs":5000,"executionTimeoutMs":30000,"maxRetries":3},"assistants":{"main":{"tools":{"weather.query":{"maxRetries":0}}}}}'
```

每次尝试共享调用编号，次数和初始策略跨重启保留。重试前重新检查授权。工具已成功、模型汇总失败时，可点“重试当前步骤”复用原结果。工具未成功时手动重试会重新决策并校验。输入新条件则按新消息处理，旧结果不再用于新查询。
