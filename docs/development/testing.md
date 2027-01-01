# 验证与回归测试

[文档首页](../README.md) · [能力矩阵](../capabilities.md) · [权限与数据](../architecture/permissions.md)

先按[开发环境](setup.md)安装依赖。按变更范围选择下列命令，桌面端命令需要 macOS。质量指标与验收样例见[评测指南](../evaluation/README.md)。

## 验证

```sh
pnpm lint
pnpm typecheck
pnpm test
# 2,000 条、10 MB 合成数据，内存数据库，不读取个人资料
pnpm benchmark:memory
# 50 个手写中文问题和 20 个无关问题。macOS 需要系统中文句向量模型，可加 --lexical 只跑词法基线
node --test apps/desktop/evaluation/metrics.test.mjs
pnpm eval:memory --ranks
pnpm test:e2e
# 执行结果与交接审计，使用临时宿主和模拟回执
pnpm test:e2e e2e/execution-results.spec.ts e2e/trace-view.spec.ts
# 桌面冒烟测试另覆盖失败命令定位、日程核对与文件撤销后的结果展示
# 主题变量、文字对比度和个人记忆、交接预览的组件截图
pnpm test:theme
node --test docs/examples/*.test.mts
# macOS 另跑 Swift 日历测试、Rust 单元测试和跨语言调用测试
pnpm desktop:test
# CI 冒烟，使用临时加密库和本机回环设备，需先完成上一步
pnpm exec playwright install chromium
ARIA_TEST_BROWSER=chromium node apps/desktop/test-integration.mjs --smoke
# Rust + NestJS + 网页联调
pnpm test:desktop
# 在已登录的 macOS 图形会话中打开临时测试窗口
pnpm test:desktop:chat
# 需要本机 Codex CLI。使用临时配置、插件市场和本机模拟服务，验证本机与独立 CLI 隔离、按会话授权和确认写入、模拟日历预检与改口、接收方校验、插件安装、应用连接、MCP 授权与取消、模型请求次数、连续追问、工具审批和恢复。
# 安装测试插件时关闭 OAuth 发现，收到安装回执后再模拟授权或取消。测试会检查授权网页的访问次数为零，无需操作浏览器。
pnpm test:desktop:agent
# 独立运行、临时目录检索、重启、直连、账号登录与退出、工作区隔离
pnpm test:standalone
# 检查最终 .app 的 Swift 和 EventKit 链接、签名、日历权限和新旧系统的用途说明
pnpm desktop:build
```

- `pnpm test` 默认使用内存 PGlite。可单独为测试进程设置 `ARIA_TEST_DATABASE_URL`，追加真实 PostgreSQL 并发提交与回滚测试。该用例创建并在结束时删除独立随机 schema，需要测试库的创建权限。
- `pnpm test:e2e` 默认使用本机 Chrome，在临时目录和随机端口下测试本机免登录对话、已有配置下重启后恢复工作区及刷新 CSRF 令牌、失效登录恢复、刷新、历史回放、重启、工具审计、压缩、拒绝未绑定操作与移动端布局。[超时测试](../../packages/assistant-core/src/modules/models/internal/timeout.test.ts)用模拟时钟验证流式空闲计时、普通响应时限、停止、错误分类与单次重试。桌面测试还覆盖修改已有对话的超时后取消挂起请求并重试。模型测试覆盖本地加密草稿、发布前无上传、发布失败恢复、默认与覆盖、三种接口的连接测试、旧窗口保护和草稿保留。调用链路测试覆盖跨窗口更新、前进后退、侧栏切换、旧响应晚到、审计失败重试和删除后的清理；`e2e/trace-view.spec.ts` 另覆盖待处理定位（保留草稿、按序号处理多项请求）、Codex 等待与网络重试计时、本轮耗时拆分和 Codex 本轮恢复（running、failed、uncertain、history），`e2e/trace-projection.spec.ts` 覆盖事件投影、耗时区间合并与交接状态。工作区用例验证服务端启动模型、跨重启登录、改密后撤销旧登录，以及停用所有模型后保留历史并阻止发送。没有 Chrome 时可以先运行 `pnpm exec playwright install chromium`，再运行 `ARIA_TEST_BROWSER=chromium pnpm test:e2e`。
- `pnpm test:desktop` 先准备独立的联调环境，用 `openssl` 生成临时证书，验证 Rust 客户端与服务端的本机 WSS 连接，再用 Playwright 和仅测试构建提供的旧客户端验证本机 WS 服务端协议、会话内添加与授权、子目录隔离、全局绑定、按名称查找 PDF 和无后缀文件、按 CSV 正文定位行号、自动选读多份文件、独立审批、调用明细回放和助手隔离。还用模拟的桌面状态验证统一设置导航、连接详情、断线、活动筛选和目录管理。使用临时目录、临时密钥和随机端口，不修改系统信任，不使用真实用户的钥匙串和目录选择器。日历联调使用测试替身，覆盖直接申请权限、拒绝访问、取消、改口、刷新确认、写后断线与回执核对，不会操作系统日历。
- `pnpm test:desktop:chat` 在真实 WKWebView 中使用临时演示服务，验证直接聊天、调用链路、工具明细、插件开关、停止生成、Markdown、切换设置、草稿保留、离线提示、历史回放和删除确认。默认加载本机 HTTP 服务提供的 Web 页面，使用临时会话。设置 `ARIA_TEST_STANDALONE=1` 时加载应用内的桌面资源。WebKit 保存加密草稿时可能要求确认系统钥匙串访问。
- `pnpm test:standalone` 覆盖当前独立版 Mac 客户端。它使用临时账号和模拟模型，检查无模型首次启动、本机直连、JSON 与文件夹插件的预览安装、按助手启用与重启恢复、切换远端工作区、退出后恢复本机历史。
- `ARIA_TEST_STANDALONE=1 ARIA_TEST_MANAGEMENT_ONLY=1 pnpm test:desktop:chat` 在同一个 WKWebView 验证菜单栏和设置分类、窄窗切换、设备详情、版本与返回草稿。打开系统目录选择器后自动取消，随后用临时文件夹验证添加、绑定和解除绑定。移除目录与撤销连接使用真实系统确认面板。
- `ARIA_TEST_STANDALONE=1 ARIA_TEST_MODEL_APPROVAL=1 pnpm test:desktop:chat` 用临时本机配置和模拟网关验证原生直连弹窗，覆盖取消、允许并记住、复用和撤销后重新询问。
- 示例脚本单独验证敏感写入与写入回执核对，未接入对话服务。

## 主题回归

[主题检查](../../e2e/theme.spec.ts)扫描 UI 样式表中的变量定义与引用，并在四套主题下检查普通文字和常用背景的对比度（至少 4.5∶1）。组件测试使用临时本机数据，在 375px 宽度打开记忆编辑框、保存提示、撤销条和交接摘要，检查边界及摘要底色。

中文字体渲染随平台变化，像素比较只在 macOS 上运行。本地先执行 `pnpm exec playwright install chromium`。CI 在 macOS job 中先构建运行时，再执行 `ARIA_TEST_BROWSER=chromium pnpm exec playwright test e2e/theme.spec.ts --update-snapshots=none`，不更新基线；本地 `ARIA_TEST_BROWSER=chromium pnpm test:theme` 先构建桌面前端及依赖，再运行同一组用例，默认允许写入缺失的快照。要严格复现 CI，请在构建后使用上面的 CI 命令。确有设计变更时，核对差异后在 macOS 运行 `ARIA_TEST_BROWSER=chromium pnpm exec playwright test e2e/theme.spec.ts --update-snapshots=changed --output=test-results/theme`，逐张确认变更后再提交基线。不要用更新基线代替排查失败。

## 项目执行联调

运行 `node --test packages/assistant-core/evaluation/projects.test.mjs` 验证固定项目题集、模式约束和计分。CI 只跑离线自检。[真实项目验收](../evaluation/README.md#真实项目验收)另行执行。

在已配置开发环境的 Mac 上从仓库根目录运行。打包脚本会清理生成的运行时，请在打包前验证或重新准备。

```sh
pnpm desktop:prepare
pnpm --filter @aria/assistant-core exec vitest run src/modules/access/internal/prune.test.ts src/composition/project-constraints.test.ts
(cd apps/desktop/src-tauri && cargo test --locked)
(cd apps/desktop/src-tauri && cargo test --locked assistant::tests::standalone -- --ignored)
# 复验已有应用包中的运行时，测试使用独立临时数据，不启动发布窗口
(cd apps/desktop/src-tauri && ARIA_TEST_RUNTIME="/Applications/Aria.app/Contents/Resources/runtime" cargo test --locked assistant::tests::standalone -- --ignored)
pnpm exec playwright test e2e/project.spec.ts e2e/handoff.spec.ts
```

- 核心测试覆盖自动模式只读、任务授权与重启、过期提示和新任务权限重置，同时模拟检查期间重新授权、跨接收方未知命令与上下文隔离。
- [本机目录列表](../../apps/desktop/src-tauri/src/client.rs)和[目录路径](../../apps/desktop/src-tauri/src/folder.rs)单测覆盖批量移除、持久化、目录仍存在但设备号变化后的持久化撤权、挂载点判断、同名重建、普通文件替换、符号链接和排除项。单独运行默认跳过的[独立宿主](../../apps/desktop/src-tauri/src/assistant.rs)，核对同根兄弟目录保留、重启撤权、命令执行与撤销。
- [项目界面](../../e2e/project.spec.ts)覆盖任务模式授权、草稿保留、边界摘要、计划、差异、撤销冲突、未知回执、直连清理后保留草稿、Codex 子目录刷新和浏览中目录失效后返回列表。直连和 Codex 还验证新对话只选目录不创建会话，刷新、另开新对话会丢弃选择，首次发送才应用授权。仅跑清理用例可用 `pnpm exec playwright test e2e/project.spec.ts -g 授权目录清理`。完整专项还包括[交接用例](../../e2e/handoff.spec.ts)。

桌面 CI 运行 `python3 -B apps/desktop/test_workspace_snapshot.py`，并在冒烟测试中覆盖[首次使用与恢复](../../e2e/first-run.spec.ts)。首次使用测试在临时宿主中模拟模型传输，记录输入就绪、首个任务回复和恢复后回放耗时。备份恢复保留同一浏览器上下文和测试密钥，系统钥匙串与公证验收见[发布检查](release.md)。

桌面 CI 冒烟覆盖项目界面和部分交接用例，独立宿主联调需单独运行。Playwright 默认使用 Chrome，也可安装 Chromium 并设置 `ARIA_TEST_BROWSER=chromium`。

## 跨引擎交接与目录继承

准备桌面运行时后，在已安装 Codex CLI 的 Mac 上执行。先确认能找到 CLI，避免真实 CLI 用例被跳过。用例使用临时配置、模拟模型服务和模拟设备。

```sh
codex --version && ARIA_TEST_CODEX_BIN="$(command -v codex)" pnpm --filter @aria/desktop exec vitest run --maxWorkers=1 \
  src/codex/handoff.test.ts src/handoff/direct.test.ts src/handoff/codex.test.ts src/codex/device-tools.test.ts
```

## 文档检查

在仓库根目录运行，无需启动服务。CI 的 `test` 作业和 `make check` 都会执行前两项，也可用 `make docs-check` 单独运行。检查覆盖 Markdown 本地链接、标题锚点、废弃手册入口、记忆专项编号，以及四份文档的实现基线、依赖更新和桌面版本一致。其余命令分别验证独立示例、记忆计分和合成词法基线。

```sh
node docs/check-links.mjs
node docs/check-consistency.mjs
node --test docs/examples/*.test.mts
node --test apps/desktop/evaluation/metrics.test.mjs
pnpm eval:memory --lexical
```
