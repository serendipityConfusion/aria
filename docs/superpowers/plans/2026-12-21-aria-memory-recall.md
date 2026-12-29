# Aria 个人记忆召回计划

> 个人记忆召回作为并行实验继续。M1 与 M2 本机实验已完成，尚无候选满足质量要求。当前以[多路检索与模型扩展](#多路检索与模型扩展)为准，原 M3–M4 语义接入暂缓，M5 尚未验收。详见[路线图](../../roadmap.md)。

**目标**　用户换一种说法提问时也能在输入框找到有用的记忆，无关时保持安静，用户决定是否引用。

**方案**　先用固定题集和留出样本评估排序，再给现有草稿建议增加可选的 macOS 本机语义信号。沿用加密资料库、版本校验与引用流程，只在进程内缓存条目向量。Aria 管理召回与引用，先验证完全没有 CLI 的直连输入框，再让可选的 Codex Agent 复用相同结果。召回独立于 [Handoff](2026-12-21-aria-handoff.md) 发布。

**技术栈**　Node.js ≥24、pnpm（版本见根目录 package.json）、JavaScript / TypeScript、React、Web Worker、Tauri、Rust、Swift 6、NaturalLanguage、Vitest、Playwright。

**相关文档**　[记忆召回的独立门槛](../../roadmap.md#记忆召回的独立门槛) · [个人记忆插件契约 §4–5](../specs/2026-12-19-aria-conversation-plugin.md) · [产品隐私边界](../../product.md)

## 多路检索与模型扩展

2026-12-29 [独立标注实验](../../../apps/desktop/evaluation/README.md#独立标注与分场景对照)最高命中 38/50，改写 13/25。发送后检索仅有原问本机回放基线，未实现模型辅助检索。[跨主题迁移测试](../../../apps/desktop/evaluation/README.md#跨主题合成迁移测试)中，新增别名提高了命中，但没有消除与默认词法重合的 9 道误展示。维持 M3–M4 暂缓。

2026-12-22 更新。本文 M3 专指本机语义计算，M4 专指输入框接入。服务接口和发送后检索分别跟踪，不占用阶段编号。发送后模型辅助检索单独评估，不能用它的成绩替代输入框验收。

| 阶段 | 本轮状态 | 交付或下一步 |
| --- | --- | --- |
| M2.1 分词与 BM25 | 离线实现 | 使用中文分词、词频、逆文档频率和长度归一化，至少两个词命中才推荐 |
| M2.2 结构化资料 | 部分实现 | 可读取标签并按 ID 和版本注入别名与实体。下一步在保存时支持用户审阅、编辑和撤销。未经确认不自动补写 |
| M2.3 多路排序 | 离线实现，未达标 | 各模型先拒答，再按名次融合。下一轮在不查看评测问题的条件下准备独立标注资料，比较覆盖和误展示 |
| 服务接口（独立条目） | 检索接口已接入 | 现有草稿与手动检索共用接口。后续分离 search、read 和变更提案权限。变更需单独确认 |
| 发送后检索（独立条目） | 待设计与验收 | 仅处理用户已发送的问题。模型提出检索意图，本机检索，向用户展示来源、接收方与待引用片段。确认后只附带本次选中版本，拒绝后不补发 |
| M5 验收 | 未完成 | 输入框与发送后工具分别记录命中、误展示、延迟和引用。链路仅记录必要摘要，核对助手隔离、交接、撤销和真实留出集 |
| M6–M7 | 暂缓 | 可选独立向量提供方与多 Agent 权限隔离。本轮不下载权重，不开放自动远端检索 |

### 如何接入独立模型

[接口](../../../packages/contracts/retrieval.d.ts)和[运行实现](../../../packages/contracts/retrieval.js)通过 `@aria/contracts/retrieval` 提供。实现 `RetrievalModel`，在组合处传入实例。新增算法无需改动聊天模型配置、调用链路或已有模型。模型可同步或异步返回候选，只允许引用传入资料的 ID 与版本。分数越高越靠前，低置信度返回空数组。

```ts
import { createMemorySearch, lexicalModel, type RetrievalModel } from '@aria/contracts/retrieval'

const exactTag: RetrievalModel = {
  id: 'exact-tag-v1',
  access: 'local',
  search({ query, items }) {
    return items.filter(item => item.tags?.includes(query.trim()))
      .map(({ id, version }) => ({ id, version, score: 1 }))
  },
}
const experiment = createMemorySearch('draft', [lexicalModel, exactTag])
```

- 按工作区、助手和用途组合实例。有状态模型自行按模型版本、维度、预处理、条目版本隔离，在切换作用域时释放。异步实现响应 AbortSignal。词法和 BM25 的弱引用缓存依赖不可变条目快照。
- 草稿只装配受信任的本地实现。声明 local 不是网络沙箱，接入前仍要审查代码。不得向模型提供目录权限、外部凭据、其他助手资料或原始聊天历史。不要通过自动发现加载第三方代码。
- 手动相似度适配器只把查询和版本化引用交给现有宿主接口，沿用用户选定的单一接收方和逐次确认。禁止同一请求并行调用多个手动提供方。
- 先运行[模型契约测试](../../../apps/desktop/src/plugins/memory/retrieval-model.test.ts)和[离线对照](../../../apps/desktop/evaluation/README.md#多路检索对照)。通过质量、隐私和延迟验收后才调整生产组合。主线程和 Worker 必须使用相同组合。

## 实施边界

> 以下保留原输入框方案及其验收记录。下文 M3、M4 指原语义计算和输入框集成，服务接口接入不代表这两项已通过验收。

- 原始基线 `47c5c49`。M2 达标后再投入 M3–M4。
- 遵循[当前引擎边界](../../delivery.md#模型与会话)。记忆库与排序逻辑不依赖 Codex 的安装、账号、profile、网关、线程或当前直连模型。引擎只在用户发送时按已确认接收方使用允许附带的资料。
- 记忆按当前 Mac、本机工作区和助手隔离。每助手 2,000 条 / 10,000,000 字节，每次附带 8 条 / 6,000 字，沿用 `withinPersonalBudget`。
- M3–M4 获准接入后，草稿语义建议按助手独立选择，默认关闭。关闭时保持既有词法行为。开启后只使用系统已安装的中文句向量模型，不自动下载，不传给外部服务。
- 保留手动混合检索。外部兼容端点每次确认，最多 32 条，每条正文前 512 字。导入、合并资料限本机，草稿、标签和来源不外发给嵌入服务。
- 仅建议，用户点击才引用一次。已有固定附带、跳过、对话停用、自动记忆和逐次授权语义不变。停用插件后停止查询、清缓存，重新启用不恢复语义开关。
- 本期不做自动采集真实聊天、跨助手检索、向量上云、新增长期记忆类型或自动合并冲突。测试只用合成或明确获准的脱敏数据，不打开系统浏览器或授权网页。

---

## 2026-12-21 实施记录

M1、M2 已交付[评估工具与复测说明](../../../apps/desktop/evaluation/README.md)。在同一台 Mac 上用 50 道正例、20 道无关题扫描 21 档阈值。仅 1.0 满足误推荐上限，直接 25/25、改写 5/25、总计 30/50、误推荐 1/20、排除项泄漏 0/5。未达到总计 40/50 和改写 15/25 的要求。

按停止条件，`recallPersonal` 仅用于离线实验，未批准运行时阈值。保留既有输入框词法建议与记忆页手动检索。M3–M4 暂缓，M5 尚未验收。留出集读入仅用合成数据验证，未采集用户资料。

**历史回归 · 网关退出前的词法建议**　[输入框测试](../../../e2e/memory.spec.ts)使用临时加密库和合成资料，先验证无 CLI 的直连，再重启宿主，模拟 Codex 本机、独立配置和网关会话。打开含匹配词的历史消息时没有建议。输入相同草稿后，工作助手在四种入口展示相同的两条建议，顺序一致，静音项均未展示。切换生活助手后只展示该助手的一条资料。

每个场景分别检查未点击直接发送、点击后发送、再发一条，只有第二次请求包含所选条目的 ID 和版本。曝光与点击计数符合预期，草稿只进入发送请求，历史原文和记忆正文未出现在请求中。未触发登录、嵌入调用或外部网络请求。

先构建桌面宿主和 Web，再运行 `pnpm exec playwright test e2e/memory.spec.ts --reporter=line`。测试在本机桥拦截发送，只覆盖现有词法建议和引用请求。语义质量门槛、真实样本、原生延迟和真实使用反馈仍按下文单独验收。

[宿主首发测试](../../../apps/desktop/src/handoff/codex.test.ts)另行核对过期引用不会消费摘要、首轮跳过自动记忆、次轮按原策略恢复。[真实 CLI 测试](../../../apps/desktop/src/codex/handoff.test.ts)在临时库中经过六次交接，模拟上游只收到本轮主动选择的资料，来源的一次性引用未沿链转发。这些测试使用合成资料，不计入 M5 的真实留出集。

## 交付顺序

1. **M1–M2 先解决召回质量。** 在不启动聊天引擎的情况下评估。用同一问题、同一助手资料和同一排除集做对照，结果只由这些输入和本机排序策略决定。
2. **M3–M4 先在 Aria 直连验证。** 用户无需安装 CLI、登录 Codex 或选择聊天模型就能管理和检索已有资料。语义建议仅依赖可用的本机系统模型和助手开关。
3. **M4–M5 验证可选接入。** Codex Agent 复用输入框组件、预算与引用校验。只有显式发送时才转换为各引擎的参考资料。Codex 适配未通过时，对该入口保留原词法建议，独立验收普通直连。

## 成功标准与停止条件

**2026-12-21 复测**　`pnpm eval:memory`，同一台 Mac，25 条虚构资料，每条一个直接问法和一个改写问法。命中指期望条目出现在前三位。三种入口行为不同，手动混合检索的成绩不能计作输入框表现。

| 已有入口 | 直接问法 | 改写问法 | 合计 |
| --- | --- | --- | --- |
| 记忆页关键词 `searchPersonal` | 13/25 | 0/25 | 13/50 |
| 草稿建议 `relatedPersonal` | 22/25 | 1/25 | 23/50 |
| 手动 macOS 混合检索 `hybridPersonal` | 25/25 | 6/25 | 31/50 |

**改写题诊断**　同次评审用仓库 `Score.swift` 对 25 个改写问法另算排名。混合检索前 3 名命中 6 题，第 4–10 名另有 9 题，剩余 10 题排在第 10 名之后。纯句向量前 3 名命中 5 题，前 10 名命中 14 题。若只重排混合检索前 10 名，即使每次重排都正确，也只能达到 15/25。M2 先对全库评估，分别解决候选覆盖和排序问题，界面仍最多展示 3 条。

**验收线**　使用同一台 Mac、相同系统模型版本记录实测。原有 50 题用来开发和回归。

| 项目 | 判定方式 |
| --- | --- |
| 开启后的输入框建议 | 原题 Top-3 至少 40/50，其中改写至少 15/25，直接至少 22/25。只计算通过过滤与置信门槛、实际会展示的结果 |
| 无关问题 | 增加至少 20 条无匹配负例，错误展示不超过 2/20。已静音、已跳过、已选、待办、已完成及其他助手资料出现次数为 0 |
| 新样本 | 另取 40–60 条自愿脱敏真实问法，按目标和近义组隔离，冻结后一次性验收。至少 20 条改写、10 条无匹配，正例 Top-3 ≥80%，改写 ≥60%，无匹配误推荐率 ≤10%，同时报告分子分母 |
| 交互 | 满额库预热后 100 次查询，词法结果 p95 ≤50 ms，本机语义增量 p95 ≤250 ms，均从实际派发到可展示计时，另报防抖和冷启动。缺模型、超时、关闭均不阻塞输入和发送 |
| 使用反馈 | 本机按相同曝光口径记录建议展示和点击引用。若点击率下降或误推荐增加，优先修排序与文案，暂停扩大开放。样本不足仅报告观察值 |

拿不到明确授权的真实样本时，可继续合成集上的研发与本机试验，真实问法验收保持待验证。达不到正例或误推荐门槛，保留原输入框，单独交付评估工具和已验证的优化。禁止靠增加展示条数、强制返回前三名或删除难题过线。

## 文件与职责

| 任务 | 新建 | 修改或复用 |
| --- | --- | --- |
| M1 评估 | `apps/desktop/evaluation/{metrics.mjs,metrics.test.mjs,negatives.mjs}` | `apps/desktop/evaluation/{run.mjs,recall.mjs,Score.swift}`，`.github/workflows/ci.yml` |
| M2 排序 | 在现有 personal 子路径导出新函数 | `packages/contracts/{personal.js,personal.d.ts}`，`apps/desktop/src/plugins/memory/retrieval.test.ts`，`apps/desktop/evaluation/run.mjs` |
| M3 本机计算 | `apps/desktop/src-tauri/native/macos/Tests/MemoryTests.swift` | `apps/desktop/src-tauri/{native/macos/Memory.swift,src/embedding.rs,src/assistant.rs}`，`apps/desktop/src/plugins/memory/{index,personal,plugin.test}.ts`，`apps/desktop/test-native.mjs`，`apps/desktop/benchmark-memory.mjs` |
| M4 输入框 | `packages/ui/src/plugins/memory/useLocalRecall.ts` | `packages/ui/src/plugins/memory/{useMemoryPlugin.ts,useSuggestions.ts,suggestions.worker.ts,Personal.tsx,personal.css}`，`packages/ui/src/{api.ts,chat/ChatComposer.tsx,CodexAgent.tsx}`，`e2e/memory.spec.ts` |
| M5 验收 | 扩展现有回归样本 | `e2e/memory.spec.ts`，`apps/desktop/src/plugins/memory/{personal.test,plugin.test}.ts`，`apps/desktop/src/usage.ts`，`apps/desktop/src-tauri/examples/chat_smoke.rs`，`apps/desktop/test-chat.mjs`，`README.md`，`docs/roadmap.md` |

## M1 · 把改写命中和误推荐分开测

**接口**　`measure(cases, rank)` 接收 `{ text: string, expected: string[], group: 'literal' | 'paraphrase' | 'none' }[]`，`rank(text, index)` 只返回实际展示的有序 ID。空 `expected` 表示应该保持安静。返回正例数、前三命中数、负例数、错误展示数和分组结果。

- [x] 在 `metrics.test.mjs` 使用 `node:test` 与 `node:assert/strict` 固定一个命中、一个误推荐和一个第四名未命中的例子。

```js
const cases = [
  { text: '周报交给谁', expected: ['a', 'b'], group: 'literal' },
  { text: '火星天气如何', expected: [], group: 'none' },
  { text: '工作小结发给哪位', expected: ['b'], group: 'paraphrase' },
]
const out = measure(cases, () => ['a', 'c', 'd', 'b'])
assert.deepEqual([out.positives, out.hits, out.negatives, out.falseShows], [2, 1, 1, 1])
```

- [x] 运行 `node --test apps/desktop/evaluation/metrics.test.mjs`，确认缺少 `metrics.mjs` 时失败。
- [x] 给 `run.mjs` 增加 `--ranks` 选项，仅对开发集报告过滤前 Top-1/3/5/10 和过滤后实际 Top-3。比较纯句向量与混合检索，分别记录期望答案在第 4–10 名、第 10 名以后及被过滤的数量。留出集不输出单题内容。

```js
const rank = ranked.findIndex(hit => row.expected.includes(hit.item.id)) + 1
for (const k of [1, 3, 5, 10]) {
  if (rank > 0 && rank <= k) byRank[k] = (byRank[k] ?? 0) + 1
}
```

- [x] 保留原题、顺序、答案和原始三个入口。新增至少 20 条虚构负例，覆盖不相关日常问题、同词不同意图、近似编号、泛化请求。另测静音、删除、版本变化和助手隔离，权限错误独立计数。用相同候选池按组计数，不把零分母记为通过。

```js
const top = [...new Set(rank(row.text, index).slice(0, 3))]
if (row.expected.length === 0) {
  stats.negatives++
  stats.falseShows += Number(top.length > 0)
} else {
  stats.positives++
  stats.hits += Number(top.some(id => row.expected.includes(id)))
}
```

- [x] 增加可选 `--holdout <文件路径>` 读取经许可、库外本地 JSON，包含脱敏 `items` 与 `cases`。校验目标 ID 存在、分组和重复问题，禁止与开发集同题或同一目标改写泄漏。留出集禁用 `--misses` 正文输出，禁止提交未经许可的资料。默认仍只加载仓库虚构数据。记录系统和模型 revision，保持 Linux 纯词法路径。
- [x] 在 CI 现有纯词法评估前加入 `node --test apps/desktop/evaluation/metrics.test.mjs`，不依赖 macOS 语言包。重跑单测、`pnpm eval:memory --lexical` 和 `pnpm eval:memory`。验证 50 题原成绩可复现，新增负例独立报告。建议提交 `test(memory): measure paraphrases and irrelevant suggestions`。

## M2 · 只对有把握的候选给出建议

**接口**　新增 `recallPersonal(items: readonly PersonalItem[], query: string, scores: readonly number[], options?: { exclude?: readonly string[] }): PersonalHit[]`。语义分与原始条目顺序对应。手动搜索保留 `searchPersonal` 和 `hybridPersonal`，语义关闭仍调用 `relatedPersonal`。

- [x] 在 `retrieval.test.ts` 用已有 `item` 工厂编写下列测试。再加入词内子串、标签精确匹配、重复条目、标识符和过期版本用例。

```ts
const pool = [
  item({ id: 'p', text: '生产环境每周二发布' }),
  item({ id: 't', kind: 'todo', text: '确认生产环境' }),
  item({ id: 's', text: '本周线上版本计划' }),
]
const q = '线上版本星期几更新'
expect(recallPersonal(pool, q, [0.91, 1, 0.97], { exclude: ['s'] }).map(h => h.item.id)).toEqual(['p'])
expect(recallPersonal(pool, '如何修理自行车', [0.04, 0.1, 0.03])).toEqual([])
expect(() => recallPersonal(pool, q, [NaN])).toThrow('INVALID_EMBEDDING')
```

- [x] 运行 `pnpm --filter @aria/desktop exec vitest run src/plugins/memory/retrieval.test.ts`，确认新函数缺失。
- [x] 先检查长度、有限值与余弦范围。将分数与条目绑定后过滤，避免排序或删除导致分数错位。使用当前正文词法、标签、标识符及语义分，不让更新时间单独造成命中。只在同分时按更新时间和 ID 稳定排序。

```js
const skip = new Set(options.exclude ?? [])
const blocked = new Set(items.filter(i => skip.has(i.id)).map(i => normalize(i.text).trim()))
const rows = items.map((item, i) => ({ item, cosine: scores[i] }))
  .filter(({ item }) => !blocked.has(normalize(item.text).trim()) && !item.done && item.kind !== 'todo')
const pool = rows.map(r => r.item)
const ranked = hybridPersonal(pool, query, rows.map(r => r.cosine), { limit: pool.length })
const lexical = new Set(relatedPersonal(pool, query, { limit: pool.length }).map(h => h.item.id))
```

- [x] 以现有混合排序作对照。第一轮只比较词法命中、混合排序、混合排序加拒绝阈值三个方案，候选需满足词法命中或原始相似度达标。用开发集扫描阈值，先满足负例限制，再最大化改写命中。按规范化正文去重，避免包括已跳过内容的重复副本，最多返回 3 条，允许 0 条。禁止按题目写同义词映射。
- [x] 若改写仍未达标，先用 `pnpm eval:memory --ranks` 检查排名分布。对排在第 4–10 名的题，用正文词法名次、句向量名次做倒数排名融合，与现有固定权重比较。对第 10 名以后的题，比较原文、现有中文分词和去通用问句前后缀后的查询向量，保留否定词、数字与实体，不改原草稿。每次只改一个变量，分别报告直接问法下降和误推荐。标签与长文分段另用带标签和长文本的合成样本验证，旧 25 条短资料无法检验这两项。若所有方案都失败，保留原建议并记录失败分组，不直接引入外部模型。

```js
const reciprocal = rank => rank === undefined ? 0 : 1 / (60 + rank)
const fusion = (lexicalRank, semanticRank) =>
  reciprocal(lexicalRank) + reciprocal(semanticRank)
```

- [x] 将阈值作为评估函数的入参 `threshold: number`，从 0 到 1 按 0.05 间隔离线评估，仅在验收通过时冻结运行时阈值。合并候选后使用以下过滤步骤，原始分数来自上面与 ID 绑定的 `rows`。

```js
const cosine = new Map(rows.map(r => [r.item.id, r.cosine]))
const seen = new Set()
return ranked.filter(({ item }) => {
  const key = normalize(item.text).trim()
  if (seen.has(key) || (!lexical.has(item.id) && cosine.get(item.id) < threshold)) return false
  seen.add(key)
  return true
}).slice(0, 3)
```

- [x] 复跑单测和 M1 全套。比较实际输入框候选与手动检索，输出各组命中和误推荐。分数无效或不可用降级原词法，题集不达标继续离线调优，暂停引入输入框语义功能。建议提交 `feat(memory): rank local suggestions with a relevance threshold`。

## M2 补充 · 独立评估记忆向量模型（2026-12-22，本机范围已完成）

系统模型已完成三轮[对照评估](../../../apps/desktop/evaluation/README.md#2026-12-22-m2-向量模型对照)，未过线。本轮仅使用本机已有模型。未发现 BGE 和 Qwen3 权重，两项跳过，未调用外部 API。离线索引隔离原型已通过测试，运行时接入仍属于 M3。

现有开发集使用 25 条虚构资料、50 道正例和 20 道无关题。当前输入框前三条命中 23/50，改写命中 1/25。限制误推荐后，离线候选命中 30/50，改写命中 5/25，误推荐 1/20。手动混合检索的改写题中，9 题排在第 4–10 位，10 题排在第 10 位以后。下一轮分别检查候选覆盖和排序，保留[评测基线](../../../apps/desktop/evaluation/README.md)。

| 候选 | 评估重点 | 数据边界 |
| --- | --- | --- |
| macOS NLEmbedding | 复用系统中文模型作为基准 | 本机运行，缺失时记录不可用 |
| BAAI/bge-small-zh-v1.5 | 中文短句、改写召回和轻量运行成本 | 单独准备本机模型，记录版本与量化方式 |
| Qwen/Qwen3-Embedding-0.6B | 同义问法、否定与实体区分，比较内存和延迟 | 同上，遵循模型的查询指令与编码规范 |
| OpenAI 兼容 Embeddings API | 可选对照，记录实际模型、费用和延迟 | 仅经明确许可发送合成评测资料，保留手动检索逐次确认，聊天草稿不外发 |

- [x] 固定题集和排除项，分别报告纯向量排名、混合检索和最终展示的前三条命中。记录冷启动、预热查询 p95、峰值内存和模型占用。模型缺失不自动下载，缺失项目标记为跳过。
- [x] 离线原型验证索引与聊天路由解耦。只切换直连提供方、Codex 配置或交接会话时，复用同一助手的索引。切换助手、工作区、向量模型版本、维度或预处理策略时隔离缓存，修改或删除条目时让旧版本失效。
- [x] 已核对门槛，本轮不进入 M3。直接命中至少 22/25、改写至少 15/25、总计至少 40/50、误推荐最多 2/20、排除项泄漏为零，才选定本机候选并进入 M3。若选用额外本机模型，先评审许可、安装方式和离线降级，再调整原有仅使用系统模型的限制。
- [ ] M4、M5 继续按上方标准验证满额库延迟、隐私、两种对话入口及 40–60 道获准脱敏的独立问法。选型期间保留输入框词法建议，不改变发布配置。

## M3 · 在本机增量计算，修改一条只重算一条

**接口**　新增独立策略 `recall: { enabled: boolean, version: string | null }` 到 `GET personal/state`。`POST personal/recall-policy` 接受同结构并返回最新状态。Tauri 拦截 `POST personal/recall`，只接受 `{ query: string, items: PersonalRef[], version: string }`，按原顺序返回 `number[]`。策略与现有自动记忆策略分开存放。

- [ ] 在 `plugin.test.ts` 使用已有 `request<T>` 和 `toggle` 测试默认关闭、版本并发、切换助手、停用再启用。新增独立 Swift 测试入口，注入计数用假向量函数，验证冷查询计算 N 条，重复查询计算 0 条，修改一条只计算 1 条。查询向量另计。

```ts
type State = { recall: MemoryPolicy, policy: MemoryPolicy }
const before = await request<State>('personal/state')
expect(before.recall).toEqual({ enabled: false, version: null })
const enabled = await request<State>('personal/recall-policy', { enabled: true, version: null })
expect(enabled.recall.enabled).toBe(true)
expect(enabled.policy).toEqual(before.policy)
expect((await request<State>('personal/state', undefined, 'life')).recall.enabled).toBe(false)
```

- [ ] 运行 `pnpm --filter @aria/desktop exec vitest run src/plugins/memory/plugin.test.ts`。预期当前状态缺少 `recall`。在 `test-native.mjs` 分别编译 `Memory.swift + Tests/MemoryTests.swift` 与已有日历套件，运行 `node apps/desktop/test-native.mjs` 确认缓存测试先失败。
- [ ] 参照 `desktop_memory_policy` 新建 `desktop_recall_policy`，使用独立的 `recall:<assistant>` 加密域，事务内比较旧版本、写新 UUID、更新 `stamp`。旧库无记录视为关闭。停用插件在同一事务中关闭并轮换版本。保存原自动记忆设置时不得开启语义建议。
- [ ] 原生新增专用请求结构，拒绝任意额外字段，禁止复用外部端点配置。沿用 `assistant_request` 的本地窗口与工作区检查。空查询、超过 512 码点、重复 ID、无效版本、禁用插件和跨助手请求停止。Rust 仅把引用及策略版本送给宿主复核，草稿只留在本机语义计算路径。

```rust
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RecallRequest {
    query: String,
    items: Vec<Value>,
    version: String,
}
```

- [ ] 新增宿主内部 `POST personal/recall-input`。在 `MemoryPlugin.active` 内校验策略版本以及所请求 `id/version`，返回库标记与版本清单。缓存缺失时才按批次复用 `lib.embeddingInput(assistant, { external: false, items })` 取每条前 512 码点。热查询只查版本，避免每次全库解密。返回前复核插件、策略和库标记，变化时丢弃本次结果。
- [ ] 在 `Memory.swift` 抽取分词和归一化向量计算，手动检索和评估仍可使用 `memoryScores`。采用单一串行执行队列，缓存只持有条目向量，键含本地工作区实例、助手、模型 revision、预处理版本、条目 ID 和版本，最多当前助手 2,000 个。禁用、删除、合并、主机重启或切换工作区时清除失效项，切换助手清空上一助手缓存，旧任务不得重新写入。不要持久化草稿、条目向量或查询向量。

```swift
struct RecallKey: Hashable {
    let workspace: String
    let assistant: String
    let modelRevision: Int
    let preprocessing: Int
    let id: String
    let version: String
}
```

- [ ] 冷库分批构建，批间检查取消，仅保留最新待处理查询。就绪前显示词法建议。模型缺失时返回 `EMBEDDING_UNAVAILABLE`，本次会话停止反复探测，允许主动重试。缓存命中与无缓存同序同分，误差不超过 `1e-6`。
- [ ] 重跑 M3 单测与 `pnpm desktop:test`。扩展 `pnpm benchmark:memory` 使用合成满额数据，分别报冷启动、热查询、峰值内存和增删耗时，原生与页面端到端数据分开。建议提交 `feat(memory): cache versioned on-device embeddings in memory`。

## M4 · 接入两种对话，共用原有「相关记忆」

**接口**　`useLocalRecall(items, text, excluded, scope)` 返回 `PersonalItem[] | undefined`，其中 `scope` 包含助手、会话、库标记、策略版本与启用状态。`undefined` 表示无可用语义结果，`[]` 表示已完成且无关。`useSuggestions` 保持词法结果可立即展示。

- [ ] 扩展 `e2e/memory.spec.ts` 的 `withLibrary`。C1 已改用无 CLI 的临时宿主，在此基础上增加直连输入框语义样本。测试在无 CLI 时完成保存、编辑、召回、引用一次、发送、静音和重启，确认未调用 `agent/models`、`agent/create` 或 `agent/send`。单独记录正常的本机历史读取。
- [ ] 默认断言新增 `personal/recall` 零次。另建显式开启样本，模拟延迟返回的旧查询、新查询及缺模型，拦截外部网络。先验证开关与自动记忆互不影响。

```ts
const toggle = page.getByRole('switch', { name: '本机语义建议' })
await expect(toggle).not.toBeChecked()
await toggle.click()
await expect(toggle).toBeChecked()
await expect(page.getByRole('switch', { name: '自动记忆' })).not.toBeChecked()
```

- [ ] 执行 `pnpm build && pnpm exec playwright test e2e/memory.spec.ts --reporter=line`，预期当前缺少开关。
- [ ] 在个人记忆设置加入「本机语义建议」，说明「只在这台 Mac 上理解草稿，不发送给嵌入服务。点击建议后才会引用」。开启只改变此助手。记忆页的「本次使用混合检索」仍为单独操作，不在聊天框新增常驻选择器。
- [ ] 沿用去空白后少于 4 字跳过、100 条起 Worker 预热的规则。语义路径在输入停止 300 ms 后触发，中文输入法组词期间暂停。超过 512 码点保留词法。请求只带候选引用和草稿，不带摘要、聊天历史、密钥、外部服务地址或标签。禁用、远端、未加载、空库或策略版本无效时零请求。

```ts
const refs = items.map(({ id, version }) => ({ id, version }))
const scores = await api<number[]>('personal/recall', { query: text, items: refs, version })
const exclude = excluded ? excluded.split(',') : []
const hits = recallPersonal(items, text, scores, { exclude }).map(hit => hit.item)
```

- [ ] 先在 `ChatComposer.tsx` 监听输入法组合开始与结束，传给 `MemoryBadge`。通过无 CLI 样本后在 `CodexAgent.tsx` 接入同一组件。禁止在 Codex 适配层复制排序逻辑或另建向量库。词法和语义异步请求用独立序号，旧词法结果不能覆盖已就绪的语义结果。
- [ ] 小库直接排序。大库将分数与相同顺序的预热条目交给 Worker，初始化额外携带版本和排序所需的标签等最小字段，保持普通词法路径不变。请求序号、助手、会话、查询、排除集、条目版本、库标记和策略版本全部匹配才显示。超时建议先设 500 ms，清理计时器并废弃迟到结果，不等待它再允许发送。
- [ ] 显示 `semanticHits ?? lexicalHits`，语义返回空数组时保持空结果。避免光标下目标跳动，键盘聚焦候选后延至下一次编辑刷新。每条最多一行，详情可看正文和来源。点击复用 `personal.attach`、移除、静音和预算检查。任何过期引用均刷新并提示，禁止自动换成新版正文发送。
- [ ] 重跑 M4 测试，增加 360px、切换对话同草稿、跨助手乱序、停用、缺模型、满额、点击前后 `personal` 字段和发送不等待向量的断言。建议提交 `feat(memory): offer optional local semantic draft suggestions`。

## M5 · 验证真实使用、隐私和交接边界

**接口**　继续使用 `shown`、`attached`、`undo` 本机数字，不存问题、候选文本或逐条点击日志。`undo` 表示撤销自动记忆，不能用它代替建议移除率。

- [ ] 在 `e2e/memory.spec.ts` 记录本机桥的命令名与本次测试专用标记。分别给直连、Codex 预置可命中的资料，只有用户输入新草稿才触发建议，点击前不附带推荐项。下列断言使用独立的 `calls: WorkspaceRequest[]`，测试结束前销毁，不输出草稿正文。交接能力可用后在 `e2e/handoff.spec.ts` 追加组合回归，不阻塞前面独立验收。

```ts
expect(calls.filter(c => c.url === 'personal/similarity')).toHaveLength(0)
expect(calls.filter(c => c.url === 'personal/recall')
  .every(c => !JSON.stringify(c.body).includes('PRIVATE_HANDOFF'))).toBe(true)
expect(calls.some(c => c.url === 'personal/recall')).toBe(true)
```

- [ ] 用同一草稿在普通直连、「Codex · 系统配置」和「Codex · Aria 配置」中比较结果，固定资料、模型 revision 和排除集时预期 ID 与顺序一致。切换引擎或从旧网关历史交接不复制资料、不改变助手策略。发送时重新核对接收方与条目版本，旧请求不得向新目标补发。没有 CLI 时只运行完整的 Aria 路径，单列可选适配的验收状态。
- [ ] 运行 M4 测试，先用人为混入摘要的测试替身验证保护断言会失败。再还原替身，确认预览、取消、查看链路和切换对话不产生记忆写入。交接后清空原会话的一次性引用，既有固定附带规则照常展示，目标按新草稿重新召回。按交接计划 H3、H5 在携带摘要的第一轮暂停自动提取，后续恢复原设置，禁止从交接包抽取偏好。
- [ ] 检查 `MemoryBadge` 的可见曝光和成功点击计数。按助手在固定观察窗口比较 `Δattached / Δshown`，同一草稿同条目版本仅记一次，分母为零报告「样本不足」。现有总数混合词法与语义时只能比较开关保持不变的独立时段，不推断因果。保留用量页面现有展示范围。
- [ ] 在 `chat_smoke.rs` 和 `test-chat.mjs` 增加临时满额库原生测量路径，记录从两端输入框发起到结果可见的时间。无系统模型时明确报告降级，性能验收保持未完成。依次执行下表，记录实际成绩、耗时、未通过用例和留出集授权状态。建议提交 `test(memory): verify recall quality and privacy boundaries`。

| 命令 | 预期 |
| --- | --- |
| `node --test apps/desktop/evaluation/metrics.test.mjs && pnpm eval:memory --lexical` | Linux 不需要系统模型，原词法基线通过，负例指标独立报告 |
| `pnpm eval:memory --ranks && pnpm benchmark:memory` | Mac 分开报告原三条路径和实际建议，冷暖耗时、增删开销及无匹配误报可查 |
| `pnpm typecheck && pnpm lint && pnpm test && pnpm desktop:test` | 插件事务、助手隔离、版本失效、原生计算、关闭语义及手动外部端点原有逐次确认均通过 |
| `pnpm build && pnpm exec playwright test e2e/memory.spec.ts --reporter=line` | 两种输入框、乱序、缺模型、无外部请求、引用预算、渲染和点击统计通过 |
| `pnpm test:standalone` | 原生模拟上游验证本机直连和重启。新增满额语义计时用例须实际经过 IPC，不能用模拟分数替代性能结果 |
| `pnpm test:desktop:agent` | 仅在兼容 CLI 环境验收 Codex 引用传递，不能替代无 CLI 样本 |

**停止与回退**　发生任何草稿外发、越权、误附带、已删除内容重现或明显输入卡顿，关闭新增草稿语义路径并清缓存，保留既有词法和手动检索。未通过真实样本验证时，文档明确标为实验状态。只有实际建议质量、隐私、性能及真实样本均通过后才更新路线图完成标记。
