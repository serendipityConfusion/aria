# Aria

**Aria 是一个本地优先、可自由选择模型的个人 AI 工作台。** 在 Mac 上用自己的模型整理文件、安排日程、记住偏好或修改项目。需要原生项目环境、代码审查或 MCP 时，可选用 Codex Agent。

[文档导航](docs/README.md) · [能力对照](docs/capabilities.md) · [权限与数据去向](docs/architecture/permissions.md) · [路线图](docs/roadmap.md)

Aria 正在开发中，尚未正式发布。Mac 端可从源码构建，Web 演示可在没有模型密钥的情况下运行。

## 从哪里开始

| 你的目标 | 第一步 |
| --- | --- |
| 在 Mac 使用 | 构建后按[桌面指南](docs/user-guide/desktop.md)配置。无需启动 Web 或安装 Codex |
| 从源码构建 Mac 应用 | 准备 Node.js 24、pnpm 12.30.1、Rust 1.88+ 和支持 Swift 6 的 Xcode 16+ 命令行工具，运行下方命令 |
| 在浏览器体验 | 按 [Web 启动指南](docs/development/web.md)使用自己的模型，或运行演示模式 |
| 参与开发 | 阅读[系统架构](docs/architecture/overview.md)、[开发环境](docs/development/setup.md)和[回归测试](docs/development/testing.md) |

### 在 Mac 桌面端聊天

在仓库根目录执行以下命令。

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

等待 `ARIA_READY`，打开 [localhost:3210](http://localhost:3210)，发送「伦敦现在几点？」。演示模式使用固定响应验证流程。请勿将本地 Web 服务直接暴露到公网。Web 与 Mac 独立保存会话，登录远端不会共享 Mac 文件和日历。

## 三个场景

- **整理文件**　[授权目录](docs/user-guide/files.md)后说「找出本周周报，按项目汇总风险并标出来源」。需要改文件时可要求「写入前先确认」。
- **安排复盘**　说「明天下午两点到五点找 30 分钟复盘」。核对目标日历和时间，点击确认后才会[创建日程](docs/user-guide/calendar.md)。
- **修复项目**　选择一个可信项目目录，要求「运行 make test，修复失败并重测」。[查看差异与撤销](docs/user-guide/projects.md)。常用构建测试继承授权，在离线副本执行，产物不回写。

**本地保存与发送给模型是两件事。** 所选目录名、文件内容、命令输出和引用的记忆可能随请求发送给当前模型服务。切换模型前请核对接收方。详见[权限说明](docs/architecture/permissions.md)。

## 常用入口

[模型与交接](docs/user-guide/models.md) · [聊天与停止任务](docs/user-guide/chat.md) · [任务中心与多步骤任务](docs/user-guide/workflows.md) · [个人记忆](docs/user-guide/memory.md) · [Codex](docs/user-guide/codex.md) · [技能与插件](docs/user-guide/plugins.md) · [常见问题](docs/user-guide/troubleshooting.md)
