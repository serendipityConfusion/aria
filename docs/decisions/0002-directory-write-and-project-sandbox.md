# ADR 0002 · 目录授权内的写入与项目沙箱

2026-12-23 · 已随提交 `1cabb53` 实施。产品边界见[产品定位](../product.md)，操作见[项目操作](../user-guide/projects.md)，交付记录见[交付与验收记录](../delivery.md)。

## 决策

**会话目录授权覆盖读取、写入和已识别的构建、测试入口，授权仍由用户按会话授予。** 这是对产品原则「权限可核对」的具体化，不改变原则本身：模型不能自行扩大目录范围，目录版本变化或撤权后旧记录失效；日历创建、未识别命令和显式预览请求仍逐次确认。

### 写入

- 用户明确要求写入，且会话已选择目录并启用检索、读取时，`files.write` 与 `files.patch` 沿用会话目录授权自动批准，审计记录 `permission.directory`。模型提议、工具结果和文件内容不能触发写入请求；用户说「写入前先确认」时走预览和确认。
- 只支持在已有目录中新建、替换全文或追加非空 UTF-8 文本，最终文件不超过 64 KiB；修改或追加前须在本轮读取同一路径，原文变化时停止。不能删除、移动文件或创建目录。写入结果未知时不自动重写。
- 写入保留回执。项目快照仅限单目录会话。变更正文和命令记录在本机加密保存，每个会话保留最近 128 条，只展示当前授权版本，删除会话时一并清除。

### 项目执行

- 会话只选单个目录时，直连模型可用 `project.plan` 维护计划、`files.patch` 替换唯一匹配的文本、`project.shell` 在离线临时副本运行命令；前两者不新增权限。
- `project.shell` 不回写构建产物，执行限时 120 秒；副本限 1 GiB、6 万项，跳过隐藏项、链接、排除项、target 和 coverage。已识别命令（如 `make test`、`pnpm run build`、`cargo test --locked`、`go test ./...`、`mvn test`、`pytest -q`）沿用目录授权，复合命令、重定向、未识别参数和其他自定义脚本仍需确认。命令输出交给当前模型，只应授权可信项目。
- 单目录任务结束后可按同一文件从新到旧撤销，撤销新建会移除该文件；当前内容与写入时不同则停止。

### 交接

- 原地切换模型保留会话目录授权；摘要交接自动沿用当前会话的读取范围，包括多个子目录和「不读取文件」状态。它不转移 Codex 项目工作区，原审批、待执行操作、附件和一次性记忆留在来源。
- 交接预览绑定目录版本；目录变化后旧预览失效，不能恢复旧授权。

## 实现位置

- [写入请求判定](../../packages/assistant-core/src/platform/file-write-request.ts)与[项目记录与工具](../../packages/assistant-core/src/platform/project.ts)
- [工具执行与回执](../../packages/assistant-core/src/modules/tools/internal/service.ts)与[权限继承](../../packages/assistant-core/src/modules/access/internal/policy.ts)
- [离线副本沙箱与撤销](../../apps/desktop/src-tauri/src/project.rs)
- [交接目录沿用](../../packages/assistant-core/src/composition/runtime.ts)

## 与既有规格的关系

[敏感操作](../superpowers/specs/2026-12-13-aria-sensitive-actions.md)和[设计](../superpowers/specs/2026-12-13-aria-design.md)中的逐次确认继续适用于日历写入、服务端或外部系统副作用、未识别命令和显式预览请求。本 ADR 只调整桌面端 Aria 会话目录内 `files.write`、`files.patch`、`project.shell` 的确认点。目录按会话和版本绑定、助手级权限开关、撤销和审计规则不变；Codex 原生命令、项目和扩展继续遵守各自的权限策略。

## 取舍

写入沿用目录授权减少日常编辑中的重复确认，代价是用户必须只授权可信目录和可信项目，模型仍可能在授权范围内改写非目标文件。通过用户明确请求触发、写入前读取校验、回执、差异预览、撤销、本机加密记录和审计降低风险；不开放未经确认的删除、移动、命令扩展或副本回写。
