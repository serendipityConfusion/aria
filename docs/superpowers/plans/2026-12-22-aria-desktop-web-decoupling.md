# Aria Desktop 与 Web 解耦实施计划

> 历史方案。最终行为与验收已合并到[交付记录](../../delivery.md)。下文的阶段提案与未勾选项不代表[当前排期](../../roadmap.md)。

> 已按最终目标实施，基线为 `485cabc`。直接移除桌面端旧功能，跳过隐藏入口和临时迁移窗口。下方保留原分阶段提案用于追溯，实际交付以本节为准。

## 实施结果

- **本机入口**　Mac 使用内置助手。连接概览只管理本机，通过「高级 → 远端工作区」主动登录。保留已登录身份、离线退出和损坏登录清理。远端请求带工作区 ID，失效后停止，旧页面无法改发本机。
- **独立构建**　共享组件、样式和静态资源位于 `packages/ui`。桌面入口位于 `apps/desktop/frontend`，Vite 生成 `frontend/dist` 后由 `prepare-runtime.mjs` 放到 `ui/assistant`。Web 从 `apps/web/src` 构建。两个入口在挂载前安装各自的 `UiHost`，宿主类型与登录状态分开表示。浏览器拥有 HTTP、CSRF、事件流和模型 Worker，Mac 使用 Tauri 和原生模型请求。缺少桥接时停止启动。
- **旧能力退出**　生产版 Mac 不再启动 Web 设备连接、提供配对命令、访问旧设备库或加载旧站点。保留私有管道和本机审批、授权、写入回执。Web 页面只提供原设备管理与撤销，不再发码或确认配对。服务端保留旧客户端协议，包含发码与确认接口。Rust 的旧网络客户端仅用于测试。升级步骤见 [README](../../../README.md#连接个人电脑) 及首页的旧版升级提示。
- **模型**　Mac 只管理本机模型，Web 保留服务端发布和默认设置。撤销旧站点导入命令，改用六字段 JSON 手动导出、预览和保存。旧副本、凭据、会话和授权不自动迁移。
- **验证**　在临时副本中分别移除另一应用再离线安装构建。运行 `e2e/host-boundary.spec.ts`、`e2e/model-transfer.spec.ts` 和现有工作区、交接、工具、记忆测试。旧设备回归通过测试专用 Rust 客户端连接临时服务。本机 WKWebView 使用临时数据与模拟上游，Codex 授权页访问须为零。

## 原分阶段提案（历史记录）

**目标**　Mac 用户从安装到完成任务都无需理解服务器、配对或发布。Web 可以独立部署，已有用户仍能访问原有工作区。

**架构**　Desktop 和 Web 分别拥有入口、宿主适配和构建流程。复用 React 界面、assistant-core 与 contracts。本机助手通过 Tauri 和内置 Node 运行，浏览器通过 HTTP 访问自托管服务。

**技术栈**　pnpm workspace、TypeScript、React、Vite、Tauri、Rust、PGlite、Vitest、Playwright、WKWebView。

**设计依据**　[产品定位](../../product.md)、[路线图](../../roadmap.md)、[本机安装与远端工作区](../../../README.md)、[同机交接](2026-12-21-aria-handoff.md)。

## 一、范围与决策

| 能力 | P0 默认体验 | P1 实现边界 | P2 最终处理 |
| --- | --- | --- | --- |
| 本机聊天、记忆、工具、交接、链路 | 正常开放 | Desktop 本机宿主 | 持续迭代 |
| API 直连、本机与独立 Codex | 保留账号、强度与授权 | 按宿主能力展示 | 保留三种 API 协议与自定义地址 |
| 自托管 Web | 维持当前独立使用 | Web 独立入口和构建 | 暂缓新增功能，继续必要维护 |
| Desktop 登录远端工作区 | 新用户收至高级设置，已登录者保留显著身份和退出入口 | 隔离远端适配 | 保留可选入口，暂缓扩展 |
| Web 通过配对调用 Mac 工具 | 停止新增配对，旧连接可查看、暂停和断开 | 分离 Web 与本机工具传输 | 具备退出路径后停止 Web 工具共享 |
| 模型发布、旧站点导入 | Desktop 隐藏发布，旧版导入放入迁移工具 | 隔离迁移和管理页面 | 移除 Desktop 旧入口，保留 Web 自主管理模型 |
| 插件、技能和资源中心 | 保留离线安装与用户主动访问 | 独立于账号和设备配对 | 保留 |

**建议先交付 P0 再评估 P1。** 只有确需独立构建时才承担共用界面迁移成本。P2 按功能分别验收，不能因入口已隐藏就认定历史依赖消失。此次不拆分 providers 包，不做跨设备同步、云记忆或远程控制。

## 二、必须守住的边界

- 桌面端当前已可独立运行。构建时 `apps/desktop/prepare-runtime.mjs` 调用 `@aria/web` 生成内嵌资源。运行时 `apps/web/src/api.ts` 在 Tauri 调用和浏览器 HTTP 间分派。构建依赖与线上服务依赖分别验证。
- `apps/desktop/src/connection.ts` 负责远端账号。Rust 的 `client::run` 负责配对设备连接，`assistant.rs` 的 `client::run_private` 负责本机工具。三条路径独立验收。保留本机设备协议、审批、写入回执、连接授权与钥匙串签名。
- 不删除用户的数据库、历史、凭据、配对记录或授权目录。远端断线、授权过期、登录记录损坏时禁止回落本机发送。工作区切换不带走草稿、个人记忆、模型密钥和文件许可。
- 迁移与回归使用临时数据和模拟上游。禁止打开 OAuth 网页、读取真实用户资料、访问真实模型、替换正在运行的应用。测试服务器与 CLI 使用隔离目录。
- 每项先增加会失败的断言，记录现状，再修改、复跑并单独提交。每阶段更新 README、路线图与 changeset。下文路径均相对仓库根目录，新增接口为建议设计。

## P0　精简 Desktop 默认入口

### 任务 1　分开管理首页、远端账号和旧配对

**文件**　`apps/desktop/ui/{index.html,main.js}`、`apps/web/src/{Settings,WorkspaceSettings}.tsx`、`apps/desktop/src-tauri/src/main.rs`、`e2e/{desktop-ui,workspace}.spec.ts`。

- [ ] 用未配对、共享中、已暂停、远端已登录、登录损坏五组临时状态测试。保留原有「暂停只影响 Web」断言。先运行 `pnpm exec playwright test e2e/desktop-ui.spec.ts e2e/workspace.spec.ts --workers=1`。
- [ ] 本机管理首页展示本机模型、工具权限和连接授权。设置中的「高级 → 远端工作区」承接登录。保留本机 Codex 账号入口。已登录显示当前服务器、账号和退出操作，损坏状态允许清除本机登录。
- [ ] 已配对设备在首页显示共享状态与管理入口，列明共享目录和暂停、断开影响。未配对设备隐藏配对表单。原生 pair 命令拒绝新增，允许取消进行中的配对。旧链接定位到管理说明，不跳转到登录页。
- [ ] 用下列断言验证未配对首页。再验证旧配对暂停后本机目录不变，重启后不会擅自恢复共享。提交管理页与测试。

```ts
await expect(page.locator('#tool-mode')).not.toBeVisible()
await expect(page.getByLabel('配对码')).not.toBeVisible()
await expect(page.locator('#open-workspace')).not.toBeVisible()
```

### 任务 2　直连配置只面向当前工作区

**文件**　`apps/web/src/model-manager/{index,LocalModels,ModelConfirm}.tsx`、`apps/web/src/Migration.tsx`、`apps/desktop/src/host.ts`、`e2e/{model-preferences,milestone5}.spec.ts`。

- [ ] 基线已有部分 `!localCore` 保护。用本机和浏览器各保存一份同名配置，记录实际请求。已通过的行为直接保留，补测旧入口、旧链接和宿主拒绝。
- [ ] Desktop 保存只写本机草稿。旧站点导入仅在用户选择迁移后打开，保留来源核对与取消。浏览器保留发布、服务端默认和凭据管理。原配置的绑定、强度与 API 地址保持不变。
- [ ] 在已有 localHost 测试中验证保存和重新打开，再运行 `pnpm exec playwright test e2e/model-preferences.spec.ts e2e/milestone5.spec.ts --workers=1`。提交模型管理边界。

```ts
await expect(page.locator('.local-draft .publish-model')).toHaveCount(0)
expect(host.calls.filter(c => c.method === 'POST' && c.url === 'models')).toEqual([])
```

**P0 放行**　新安装不出现配对引导。已有远端用户能退出，已共享用户能看到并撤销授权。断网启动时可访问本机历史，连接模型只发生在用户明确操作后。

## P1　分离入口与构建

### 任务 3　先隔离宿主，再迁移组件

**新增**　`packages/ui/src/{host,index}.ts`、`apps/desktop/frontend/src/host.ts`、`apps/web/src/browser-host.ts`。**修改**　`apps/web/src/{api.ts,App.tsx,space.ts,chat/source.ts}`、`apps/desktop/src/{host,connection}.ts`。

- [ ] 在 `e2e/workspace.spec.ts` 增加远端断线、过期工作区 ID、退出后旧窗口发送测试。断言零本机消息、零模型调用。保留当前工作区、助手和用户的存储键。
- [ ] 从 api.ts 提取请求与能力接口。Desktop 适配器负责 Tauri、workspaceId 和工作区恢复，浏览器适配器负责 HTTP。能力按现有权限计算，前端只决定展示，宿主对每个请求重新校验。
- [ ] 首批迁移模型选择、对话和链路组件，随后迁移设置和插件。按依赖一起搬迁样式与资源。原生 API、账号切换和旧站点导入留在宿主。逐批运行 `pnpm typecheck` 和 `pnpm exec playwright test e2e/workspace.spec.ts e2e/handoff.spec.ts e2e/memory.spec.ts --workers=1`，分别提交。

```ts
import type { WorkspaceRequest } from '@aria/contracts'
export type UiHost = {
  kind: 'desktop-local' | 'desktop-remote' | 'browser'
  capabilities: Readonly<{ codex: boolean; memory: boolean; handoff: boolean; publishModel: boolean }>
  request<T>(input: WorkspaceRequest): Promise<T>
}
```

### 任务 4　让两端独立打包

**新增**　`packages/ui/package.json`、`packages/ui/tsconfig.json`、`apps/desktop/frontend/{index.html,src/main.tsx}`。**修改**　`apps/{desktop,web}/package.json`、`apps/web/src/main.tsx`、`apps/desktop/prepare-runtime.mjs`、根 `package.json`、`pnpm-lock.yaml`。

- [ ] 将公共 React 入口导出为 `@aria/ui`，两端显式传入 UiHost。桌面前端由现有 desktop 包构建，避免嵌套 workspace 漏装。浏览器保留自身开发入口。同步调整测试中的源码导入。
- [ ] 将 desktop:prepare 的 Web 类型检查改为桌面前端检查。在 desktop 包声明 Vite、React、React DOM 和 @aria/ui 开发依赖，避免运行时复制前端工具链，加入下列构建脚本，由 prepare-runtime 调用，维持原有资源地址。只清理生成目录，不清除桌面管理页。
- [ ] 在临时干净副本中分别排除 apps/web 和 apps/desktop，按各自依赖安装并构建。验证无反向源码导入，保留浏览器 e2e，再为桌面模拟宿主测试加载实际桌面构建产物。提交构建变更。

```json
{
  "scripts": {
    "build:frontend": "vite build frontend --base=/assistant/ --outDir=../ui/assistant --emptyOutDir"
  }
}
```

```sh
pnpm --filter @aria/web... build
pnpm desktop:prepare
rg -n '@aria/web|apps/web|\.\./web/' apps/desktop/prepare-runtime.mjs apps/desktop/frontend packages/ui
```

**P1 放行**　最后一条检索无跨应用依赖。无 Web 服务和 CLI 时，桌面直连、历史、记忆与 API 间交接可用。安装隔离 CLI 后补验同机双向交接。独立 Web 无 Tauri 也能使用原有自托管页面和模型聊天，浏览器不获得本机专属能力。

## P2　按退出条件移除旧链路

### 任务 5　先验证数据出口

**文件**　`apps/desktop/src-tauri/src/{migration,store}.rs`、`apps/web/src/Migration.tsx`、`apps/desktop/src/connection.ts`、`apps/desktop/src-tauri/examples/chat_smoke.rs`、`README.md`。

- [ ] 用升级前临时库记录会话、模型、目录、待核对写入和配对状态。验证旧站点可独立访问历史。为需要迁出的模型提供无密钥配置导出，导入后重新填写凭据，使用新绑定。导出只允许名称、模型、协议、无认证信息的根地址与预算。
- [ ] 验证取消、重复导入、同名冲突、旧站点离线和回退版本重开。导出中不含原 ID、授权头、密钥、令牌、目录与会话正文。未能验证历史读取或替代迁移时保留原工具。提交迁移测试与说明。

```ts
expect(Object.keys(exported).sort()).toEqual(
  ['baseUrl', 'contextWindow', 'format', 'maxOutputTokens', 'model', 'name'].sort()
)
```

### 任务 6　停止 Web 设备共享，保留本机工具

**文件**　`apps/desktop/src-tauri/src/{main,client,assistant,connection,protocol,store}.rs`、`apps/desktop/ui/{index.html,main.js}`、`apps/web/src/Devices.tsx`（按 P1 后位置）、`e2e/devices.spec.ts`、`apps/server/src/composition/desktop.test.ts`。

- [ ] 先把 Web 配对回归与本机工具回归分组。旧服务端仍支持的版本继续跑 WSS 兼容测试。用临时库复现断开时有写入待确认、回执未知、已暂停和完全离线四种情况。
- [ ] 先停止接收新 Web 工具任务，待确认操作允许拒绝，结果未知保留核对入口，禁止重放。提示旧用户在原 Web 端撤销设备。离线时明确区分本机停止共享与服务端撤销完成。
- [ ] 退出条件满足后，从桌面启动流程移除 Web 连接线程和新增配对命令。保留本机私有管道、文件授权、日历预检、审批和审计。只清除失效连接能力，保留加密历史读取。旧站点导入按任务 5 独立决定是否下线。服务端协议删除另行评估旧客户端支持范围。
- [ ] 用以下调用关系做静态检查，并在新包中验证无 Web 连接尝试、无新端口监听。本机工具完整跑通后提交。不能用删除设备测试代替验收。

```sh
rg -n 'client::run\(' apps/desktop/src-tauri/src/main.rs
rg -n 'client::run_private\(' apps/desktop/src-tauri/src/assistant.rs
```

第一条应无结果，第二条应保留。本机运行时继续支持应用内部通信。

## 发布验收与回退

按阶段串行执行，避免多份 PGlite 和桌面编译同时争用空间。以下用例使用临时数据，CLI 验证只访问模拟服务。

```sh
pnpm lint && pnpm typecheck && pnpm build
pnpm -r --workspace-concurrency=1 test
pnpm exec playwright test --workers=1
pnpm test:standalone
pnpm test:desktop:agent
git diff --check
```

P0、P1 另跑 `pnpm test:desktop`，覆盖真实 Rust 设备协议。P2 将这组验收拆为保留的服务端兼容测试和桌面独立工具测试。每次记录运行、跳过及失败数量，确认模拟授权页访问为零。

出现跨工作区误发、草稿丢失、重复写入、旧用户无法退出或本机工具依赖 Web 时停止发布。P0 恢复入口，P1 回退宿主及构建切换，P2 恢复旧记录读取或迁移工具。已撤销的共享和授权保持关闭，不自动重连或补发。各阶段均允许独立停留。
