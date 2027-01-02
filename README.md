# Aria

**Aria 是一款本地优先、可自由选择模型的个人 AI 任务工作台。** 在 Mac 上，你可以让一个模型修复项目，换另一个模型复核，自行查看文件差异和测试结果，再把有效的做法保存为模板或项目记忆。

[快速开始](#从哪里开始) · [文档导航](docs/README.md) · [能力对照](docs/capabilities.md) · [权限与数据去向](docs/architecture/permissions.md) · [路线图](docs/roadmap.md)

Aria 适合同时维护多个项目、在不同模型之间切换，或经常重复整理同类资料的人。桌面端可以独立运行，支持 OpenAI 兼容接口、Responses 和 Anthropic Messages。需要原生项目环境、代码审查或 MCP 时，可选用 Codex Agent。

## 用 Aria 跟进一次项目修复

在 Mac 本机直连对话中，选择支持工具调用的模型，授权一个能离线运行 `make test` 的可信项目目录，然后发送下面的请求。

> 运行 make test，定位失败原因。修改前先让我预览差异，修复后重跑同一条命令，列出修改的文件和仍未解决的问题。

1. **限定操作范围**　Mac 直连默认只读。只想复现问题时选「只测试」，需要修复时选「允许修改」。常用测试在离线临时副本中运行，构建产物不会自动写回。[查看任务模式](docs/user-guide/projects.md#限定本轮操作)
2. **核对修复结果**　查看文件差异、测试命令和退出码。如果 Aria 在测试后又写入了文件，会标记「待验证」。单目录任务还可在满足条件时撤销修改。[查看项目执行结果](docs/user-guide/projects.md#查看项目执行结果)
3. **换模型继续**　点击输入框左下角的模型名，选择接收方，点「交接对话」并核对摘要。交给另一个直连模型时，会话目录的读取授权继续有效，写入和测试需重新许可。[了解交接范围](docs/user-guide/models.md#同机对话交接)
4. **复用项目经验**　本轮结束后，在直连对话中点「保存为模板或项目记忆」。可以记下项目特有的测试命令，也可以把常用检查清单保存成带参数的模板。模板不会复制目录授权。[从对话保存经验](docs/user-guide/workflows.md#从对话保存模板或项目记忆)

## 从哪里开始

Aria 正在开发中，尚未正式发布。以下命令都在仓库根目录执行，需要 Node.js 24 和 pnpm 12.30.1。

| 你的目标 | 第一步 |
| --- | --- |
| 在 Mac 使用 | 从源码[构建桌面应用](#在-mac-上运行)，无需启动 Web 或安装 Codex |
| 在浏览器体验 | [启动 Web 演示](#启动-web-演示)，无需模型密钥。也可以按 [Web 启动指南](docs/development/web.md)连接自己的模型 |
| 参与开发 | 阅读[系统架构](docs/architecture/overview.md)、[开发环境](docs/development/setup.md)和[回归测试](docs/development/testing.md) |

### 在 Mac 上运行

还需安装 GNU Make、Rust 1.88+ 和支持 Swift 6 的 Xcode 16+ 命令行工具。

```sh
make install
make desktop-build
open apps/desktop/src-tauri/target/release/bundle/macos/Aria.app
```

构建会替换项目内的同名应用。本机包未公证，首次打开见[桌面指南](docs/user-guide/desktop.md)。在「设置 → 模型」添加模型入口，选择实际模型，新建对话。先发送一条普通问题，确认能收到回复，再按需授权目录。

### 启动 Web 演示

```sh
pnpm install --frozen-lockfile
ARIA_DEFAULT_MODEL=demo pnpm dev
```

等待终端出现 `ARIA_READY`，打开 [localhost:3210](http://localhost:3210)，发送「帮我创建一个插件」。选择「JSON 插件包」并发送，应能复制包含 `manifest.yaml` 和 `skills/extract.md` 的完整 JSON。选择「分文件源码」可分别查看这两个文件。演示模式使用固定的会议决议示例，按需求生成请先连接自己的模型。

请勿将本地 Web 服务直接暴露到公网。Web 与 Mac 独立保存会话，登录远端不会共享 Mac 文件和日历。

## 把重复工作做成插件

直连对话默认启用「创建插件」。可以直接描述需求，也可以先单独发送 `/skill plugin.create`，再说明输入和期望的输出。

> 创建一个提取会议决议的插件。输入会议记录，分别列出已确认的决议和待定事项，保留负责人和日期。保存为 notes.json。

看到「等待选择」时，点选只会填入草稿。你可以编辑或自填答案，再手动发送。

要保存文件，发送请求前先[选择会话目录](docs/user-guide/files.md)。Mac 本机直连在自动模式下需先点「允许修改并继续」，Web 端需配对支持写入的 Mac。每次写入前都要核对目录、文件名和内容，再点「确认写入」。没有写入权限时仍可复制 JSON。

生成的插件包不会继承会话写入权限。你可以在 Mac 的「插件开发 · 创建与调试」中检查，再决定是否安装和启用。[创建与试用插件](docs/user-guide/plugins.md#在对话中创建插件) · [插件 SDK](docs/development/plugin-sdk.md)

## 更多场景

- **整理文件**　[授权目录](docs/user-guide/files.md)后说「找出本周周报，按项目汇总风险并标出来源」。需要改文件时可要求「写入前先确认」。
- **安排复盘**　说「明天下午两点到五点找 30 分钟复盘」。核对目标日历和时间，点击确认后才会[创建日程](docs/user-guide/calendar.md)。
- **准备交付**　在 Mac 本机创建[多步骤任务](docs/user-guide/workflows.md)，让规划、执行和评审阶段分别引用需要的结果。在关键阶段开启人工验收，核对后再继续。

**本地保存与发送给模型是两件事。** 所选目录名、文件内容、命令输出和引用的记忆可能随请求发送给当前模型服务。切换模型前请核对接收方。详见[权限说明](docs/architecture/permissions.md)。

## 常用入口

[模型与交接](docs/user-guide/models.md) · [聊天与停止任务](docs/user-guide/chat.md) · [任务中心与多步骤任务](docs/user-guide/workflows.md) · [个人记忆](docs/user-guide/memory.md) · [Codex](docs/user-guide/codex.md) · [技能与插件](docs/user-guide/plugins.md) · [常见问题](docs/user-guide/troubleshooting.md)
