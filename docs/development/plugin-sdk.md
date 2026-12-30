# 开发、核对与发布插件

在 Aria 仓库根目录安装工作区依赖后运行 `pnpm plugin help`。CLI 使用与运行端相同的清单解析器、工具依赖解析器和包验证器。初始化、检查和打包均在本地完成，不读取个人插件库，不执行插件脚本。示例在当前工作目录创建新文件，已有目录和输出文件不会被覆盖。

## 创建可发布的技能

```sh
pnpm plugin init notes skill
pnpm plugin check notes registry
pnpm plugin pack notes notes.json registry
```

目录名用小写英文字母开头，只含小写英文字母、数字或下划线，最长 32 个字符。编辑 `notes/manifest.yaml` 中的名称、描述和关键词，修改 `notes/skills/run.md` 中的指令。每次发布新内容前递增版本号，使用新的输出文件名。

输入可以是源目录或 JSON。目录只读取清单和它引用的 UTF-8 文件，跳过无关文件，拒绝读取符号链接。JSON 中多余文件会使检查失败。单包不超过 1 MiB。默认目标 `registry` 只接受 v1 纯文本技能。包含脚本、外部查询或跨包工具的插件请选择 `desktop`，在 Mac 本机手动预览、安装和授权。

## 核对并锁定工具依赖

```sh
pnpm plugin init counter script
pnpm plugin init total consumer
pnpm plugin check total desktop counter
pnpm plugin lock total total.lock desktop counter
pnpm plugin pack total total.json desktop counter --locked total.lock
pnpm plugin pack counter counter.json desktop
pnpm plugin check apps/desktop/examples/shell-skill.json desktop
```

`counter` 导出隔离脚本工具 `counter.count`，`total` 依赖它的 `^1.0.0` 版本。将所有提供方按目录或 JSON 显式传入，包括间接依赖，每个插件只能选一个版本。检查模拟这些包均已启用，并使用桌面内置 Shell 声明。实际使用时还要在同一助手下启用并核对权限。检查通过不保证脚本逻辑正确或本机命令可用。

检查报告列出工具导出、引用状态、版本与包摘要。`restricted` 表示已匹配，调用时仍需权限。必需依赖缺失、版本不符、工具私有或成环时，检查返回非零退出码并阻止打包。可选引用会保留诊断。详见[依赖规则](../user-guide/plugins.md#核对本机插件的工具依赖)。

锁文件记录目标、使用方标识以及显式提供的依赖包标识、版本和 SHA-256。建议纳入版本控制，在持续集成的 `check` 或 `pack` 命令末尾追加 `--locked total.lock`。依赖增减、同版本内容变化都会导致失败。更新依赖时生成新锁文件，核对差异后替换。锁文件不随包分发，不会下载、安装或授权依赖。

## 使用 TypeScript SDK

工作区内依赖 `@aria/assistant-core` 的 Node 项目可在构建核心包后直接调用以下接口。

```ts
import { readPackage, checkPackage, verifyLock } from '@aria/assistant-core/distribution/sdk'

const report = await checkPackage(await readPackage('total'), 'desktop', [await readPackage('counter')])
await verifyLock('total.lock', report)
```

同一模块还导出 `starter`、`scaffold`、`writeLock`、`packPlugin` 和 `PluginPackage` 类型。SDK 随工作区提供。

## 发布到可信仓库

按[资源中心部署指南](registry.md)启动独立仓库。在发布终端配置可信的 `ARIA_REGISTRY_URL`、通过独立渠道核对的 `ARIA_REGISTRY_PUBLIC_KEY` 和私密的 `ARIA_REGISTRY_WRITE_TOKEN`。不要把写入令牌或私钥放入插件目录、锁文件或版本库。

```sh
pnpm plugin publish notes.json
```

发布端先验证包与 Ed25519 目录签名，再上传指定文件，最后核对返回摘要和签名目录中的版本、摘要与下架状态。若上传后无法核实目录，请先查阅仓库目录和审计日志。签名证明仓库对目录的确认，无法证明作者身份或技能内容安全。客户端仍需核对来源，再选择安装、启用和更新。
