# Aria 退出 Codex 专用网关的实施计划

> 历史方案。最终行为与验收已合并到[交付记录](../../delivery.md)。下文的阶段提案与未勾选项不代表[当前排期](../../roadmap.md)。

> 已实施 G1–G4。范围包含旧版 App Server 直连。用户数据原样保留，按需重新选择接收方。

**目标**　让用户在 API 直连和 Codex CLI 两种执行方式之间选择，移除 Aria 把同一份直连配置再次包装成 Codex 网关的功能。

**架构**　普通对话由 Aria 负责模型请求、工具、记忆和交接。Codex 本机和独立配置按各自 CLI 的模型目录运行。旧记录保留原接收方标识，读取历史不依赖网关转发器。

**技术栈**　React、TypeScript、Node.js、Tauri、Rust、PGlite、Vitest、Playwright、WKWebView。

**设计依据**　[产品定位](../../product.md)、[会话专项 §5.1](../specs/2026-12-20-aria-model-provider-handoff-plan.md#51-codex-兼容策略)、[同机交接](2026-12-21-aria-handoff.md)。本计划取代此前关于保留专用网关转发和旧版直连的安排。

## 范围与取舍

| 路径 | 本计划处理 | 影响 |
| --- | --- | --- |
| API 直连 → 官方或自定义 Base URL | 保留 | CodeProxy 等地址可继续直接配置。Responses、Chat Completions、Anthropic Messages 及现有默认值不变 |
| Codex CLI → 本机或独立配置声明的服务 | 保留 | 本机 CLI 自身若使用 CodeProxy，仍会使用它。Aria 不修改 CLI 配置 |
| Codex 会话 → Aria 临时转发器 → 直连入口 | 已退出 | 失去无需配置 CLI 就能用 Aria 保存的密钥运行 Codex 原生工具的能力。普通直连无法等价恢复 Codex 项目和线程 |
| 普通 Aria 对话 → Codex App Server（Mac）→ Responses | 已退出 | 保留旧配置，用户可另建直连，重新填写密钥 |

G1 收起重复入口，G2 保留交接出口，G3 删除转发，G4 停用旧版直连。

## 全局约束

- 不自动改写模型格式、密钥、系统钥匙串、目录许可或 CLI 配置。不把旧网关映射为同名直连或原生模型。
- 未确认新接收方前不发消息，不自动重试。所有交接留在同一对话，预览可删减，用户发送时才附带已确认摘要。目录和项目访问需重新授权。
- 历史、链路、草稿、失败原话和模型偏好可恢复。没有 CLI 也能读历史并交给 API 直连。
- 测试使用临时数据、模拟模型和隔离的 CODEX_HOME。禁止自动打开 OAuth 网页，不访问真实账号或线上模型。

## G1　收起重复入口，阻止新增网关绑定

**文件**　`apps/web/src/model-options.ts`、`ModelPicker.tsx`、`CodexResources.tsx`、`model-preferences.ts`、`new-chat-model.ts`（后四项同目录），`apps/desktop/src/codex/host.ts`、`apps/desktop/src/handoff/codex.ts`。

**接口**　保留 `codexOptions(profile: CodexProfile, data: CodexModels): Option[]` 和 `directOptions(panel: ModelPanel, drafts: LocalDraft[]): Option[]`。Codex 新增选择只使用 CLI 原生目录。旧快照的 `settings.gateway` 仍用于识别原接收方。

- [x] 在 `e2e/model-preferences.spec.ts` 构造同名直连、原生和网关候选，先验证当前版本会列出多余条目。另测旧默认、收藏、最近使用、搜索和显示隐藏均不能复活该入口。

```ts
await expect(page.locator('.picker-row[data-provider^="gateway:"]')).toHaveCount(0)
await expect(page.locator('.picker-row[data-provider^="local:"]')).not.toHaveCount(0)
await expect(page.locator('.picker-row[data-provider="codex:local"]')).not.toHaveCount(0)
```

- [x] 移除生成网关候选的循环及新增入口的诊断操作。旧默认显示「原 Codex 网关已停用，请重新选择」，可清除或重选，保留草稿。当前绑定网关的旧线程独立显示来源，不误标成原生。
- [x] 宿主停止在 `agent/models` 附带网关目录，在创建、改选、恢复首轮、分支和交接入口拒绝新增网关绑定。旧线程只允许查看、核对和交出。不能只靠隐藏按钮。

```ts
// 仅用于校验新接收方，禁止用于过滤读入的历史数据。
if (choice.providerId.startsWith('gateway:')) throw Error('HANDOFF_RECIPIENT')
```

- [x] 更新 `apps/desktop/src/handoff/codex.test.ts`，验证直接提交旧标识也不会创建线程或发出请求。运行下方验证命令。

## G2　保留历史，在当前对话明确交接

**文件**　`apps/desktop/src/codex/host.ts`、`apps/desktop/src/codex/session.ts`、`apps/desktop/src/handoff/coordinator.ts`、`apps/web/src/CodexAgent.tsx`、`apps/web/src/handoff/HandoffBanner.tsx`、`apps/web/src/api.ts`。

**接口**　从持久化的 `settings.gateway` 判定旧线程，向客户端返回可识别的停用状态。旧标识可作为交接来源，不能作为目标。沿用原有交接预览、确认和首发校验。

- [x] 在 `e2e/handoff.spec.ts` 和 `apps/desktop/src/codex/session.test.ts` 使用升级前快照覆盖已完成、首轮失败、待首发、未确认写入、无 CLI 五种情况。运行时由宿主拦截旧绑定。

```ts
// 在宿主读取旧会话后、启动 CLI 或转发前执行。其他执行入口也须经过同一检查。
if (state.settings?.gateway && ['agent/send', 'agent/steer', 'agent/review', 'agent/compact', 'agent/fork'].includes(url))
  throw Error('CODEX_GATEWAY_RETIRED')
```

- [x] 旧会话内显示一行「原网关已停用 · 选择模型继续」。保留阅读、查看链路、停止、核对回执和删除。运行中任务可结束或停止，禁止追加指令，待审批或结果未知时先核对，禁止重放。
- [x] 有历史时允许交给普通直连或 CLI 原生配置，核对接收方与摘要。待首发时允许重新选接收方并复核原摘要。无有效历史时直接重选，失败原话可编辑后重试，不重复追加消息。
- [x] 验证取消交接可恢复原状态，确认后重启仍保留时间线，第一条消息只附带一次摘要。用不同地址的同名模型验证零误投。

```ts
await expect(page.locator('.composer textarea')).toHaveValue('保留的草稿')
expect(host.calls.filter(c => /agent\/(send|steer|review|compact|fork)$/.test(c.url))).toEqual([])
```

- [x] 复测 API ↔ API、API ↔ Codex、本机 ↔ 独立 Codex、无 CLI 的历史交出。确认没有新授权或重复发送。

## G3　移除专用转发，保留兼容读取

**文件**　`apps/desktop/src/host.ts`、`apps/desktop/src/codex/{gateway,host,rpc,resources,session,device-tools,turn-extension}.ts`、`apps/desktop/src/handoff/codex.ts`、`packages/contracts/{index.d.ts,providers.d.ts,reasoning.js,reasoning.d.ts}`。

**接口**　去掉运行时的 `Gateways` 注入、`agent/probeGateway`、目录字段 `gateways` 和新请求的 `gatewayOrigin`。历史快照继续识别 `CodexSettings.gateway`，保留旧错误码的可读说明。

- [x] 将 `apps/desktop/src/codex/gateway.test.ts` 中仍有价值的旧绑定和误投保护用例移入宿主或会话测试，先验证无网关模块时旧记录仍能载入。
- [x] 删除网关专属的回环转发、凭据注入、原生请求覆盖和推理档位拼接。保留 CLI 原生服务地址核验、API 直连授权、设备权限和 Rust 的普通 HTTP 通道。
- [x] 更新 `apps/desktop/test-codex-agent.mjs`、`apps/desktop/src-tauri/examples/chat_smoke.rs`，改用隔离 CLI 原生配置与旧历史样本，保留工具授权、交接、失败编辑和浏览器零访问断言。
- [x] 静态检查下列命令的每个命中。生产执行路径不再创建专用转发器，允许旧记录识别和拒绝测试。

```sh
rg -n 'new Gateways|probeGateway|gatewayOrigin|codexGatewayEfforts|gateway:' apps/desktop/src apps/web/src packages/contracts
```

- [x] 更新 `README.md`、`docs/roadmap.md` 与会话专项，在 `.changeset/retire-codex-gateway.md` 记录能力变化、旧会话继续方式和回退限制。

## G4　停用普通对话的 Codex App Server 格式

- [x] 移除 Rust 临时线程适配，CLI 探测归入本机助手。旧格式不能通过客户端、直连宿主、模板或模型预算校验重新启用。
- [x] 在本机模型列表标注已停用。用「另建直连」预填名称、原地址、模型列表和预算，协议默认选用 Responses。重新填写凭据并另存，不继承旧绑定、密钥或发布状态。
- [x] 使用模拟服务验证 Responses 和 Chat Completions 的列表、连接测试、流式对话、推理强度与工具调用。CLI 原生项目、权限与工具不会迁移给直连。
- [x] 独立版回归覆盖记住连接、拒绝和撤销。旧版直连不再产生授权请求。

## 验证与回退

每阶段先跑对应失败用例，修改后重跑。发布前按顺序执行下列检查。

```sh
pnpm lint && pnpm typecheck && pnpm build
pnpm --filter @aria/desktop exec vitest run src/codex/ src/handoff/
pnpm exec playwright test e2e/model-preferences.spec.ts e2e/handoff.spec.ts e2e/workspace.spec.ts
node apps/desktop/prepare-runtime.mjs
ARIA_TEST_STANDALONE=1 node apps/desktop/test-chat.mjs
ARIA_TEST_STANDALONE=1 ARIA_TEST_MODEL_FORMAT=openai-responses node apps/desktop/test-chat.mjs
ARIA_TEST_STANDALONE=1 ARIA_TEST_MODEL_APPROVAL=1 node apps/desktop/test-chat.mjs
node apps/desktop/test-codex-agent.mjs
git diff --check
```

预期全部通过，模拟 OAuth 授权页访问次数为零。分别对比升级前后旧历史条数、模型绑定、草稿、工具回执和记忆引用。没有模型请求时不应出现连接授权。

如出现静默改投、历史不可读、重复写入或原生权限校验缺失，停止发布。按 G4 → G3 → G2 → G1 逆序回退代码，保留用户已确认的新交接记录，不恢复已执行任务。升级验证只使用临时数据副本。
