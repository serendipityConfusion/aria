import { score, paths, validateCases } from './baseline.mjs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRuntime, owner } from '../dist/composition/runtime.js'
import { configuredProvider, profilePrefix } from '../dist/modules/models/internal/config.js'
import { testDatabase } from '../dist/platform/testing.js'
import { loadCatalog } from '../dist/modules/plugins/internal/catalog.js'
import { builtinRegistry } from '../dist/modules/tools/internal/builtins.js'
import { calendarTool } from '../dist/modules/tools/internal/calendar.js'

const plugins = ['clock', 'weather', 'writing', 'files', 'calendar']
const scenarios = [
  { id: 'general', text: '为什么天空是蓝色的？' },
  { id: 'explain', text: '只解释 make test 的作用，不要执行' },
  { id: 'plan', text: '列出修复方案，等我确认再动手' },
  { id: 'explicit', text: '查一下巴黎', explicit: true, ask: true },
  { id: 'ambiguous', text: '世界时钟还是实时天气？', ask: true },
  { id: 'compound', text: '上海现在几点，顺便润色邮件', clock: true },
  { id: 'disabled', text: '上海现在几点', disable: true },
  { id: 'directory', text: '列出目录下的文件', ask: true },
  { id: 'calendar', text: '看看明天什么时候有空', ask: true },
  { id: 'clock', text: '上海现在几点', clock: true },
  { id: 'resume', text: '上海现在几点', clock: true, resume: true },
  { id: 'plain-check', text: '解释一下光合作用', holdout: true },
  { id: 'clock-check', text: '伦敦当地时间', clock: true, city: '伦敦', holdout: true },
  { id: 'compound-check', text: '润色邮件，然后告诉我上海现在几点', clock: true, holdout: true },
  { id: 'version', text: '帮我润色邮件', ask: true, version: true },
]

function response(format, name, args, id) {
  const fn = { name, arguments: JSON.stringify(args) }
  if (format === 'openai')
    return {
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            tool_calls: [{ id, type: 'function', function: fn }],
          },
        },
      ],
    }
  if (format === 'openai-responses')
    return { status: 'completed', output: [{ type: 'function_call', call_id: id, ...fn }] }
  return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input: args }] }
}

async function evaluate(format, root) {
  let current
  const registry = builtinRegistry()
  const catalog = await loadCatalog(
    root,
    owner,
    plugins,
    (decl, version) => !!registry.resolve(decl, version) || calendarTool(decl, version),
    [owner.assistantId],
    async () => (current.scenario.disable ? ['clock'] : []),
  )
  const db = await testDatabase()
  const gateway = createServer(async (req, res) => {
    if (!current || req.method !== 'POST') return res.writeHead(404).end()
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const payload = Buffer.concat(chunks)
    let body
    try {
      body = JSON.parse(payload)
    } catch {
      return res.writeHead(400).end()
    }
    const names = body.tools?.map((t) => t.function?.name ?? t.name) ?? []
    const { scenario, requests, tools } = current
    const intent = names.includes('aria_intent')
    const call = scenario.clock && !intent && !current.called
    if (call) current.called = true
    const action = intent ? 'aria_intent' : call ? 'tool_1' : scenario.ask ? 'aria_ask' : 'aria_finish'
    const args = intent
      ? { relation: current.followup ? 'continue' : 'new', keywords: [] }
      : call
        ? { city: scenario.city ?? '上海' }
        : { text: scenario.ask ? '请补充信息' : '回答完成' }
    const history = body.messages ?? body.input ?? []
    const pairs = []
    for (const [i, m] of history.entries()) {
      const prev = history[i - 1]
      if (m.role === 'tool') pairs.push([prev?.tool_calls?.[0]?.id, m.tool_call_id])
      if (m.type === 'function_call_output') pairs.push([prev?.call_id, m.call_id])
      if (m.content?.[0]?.type === 'tool_result') pairs.push([prev?.content?.[0]?.id, m.content[0].tool_use_id])
    }
    requests.push({
      path: req.url,
      names,
      tools,
      action,
      pairs,
      bytes: payload.length,
      toolBytes: Buffer.byteLength(JSON.stringify(body.tools ?? [])),
    })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(response(format, action, args, 'call_' + requests.length)))
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const origin = 'http://127.0.0.1:' + gateway.address().port
  const prefix = profilePrefix(format)
  const boot = async () => {
    const upstream = configuredProvider({
      ARIA_DEFAULT_MODEL: format,
      ARIA_ALLOWED_PRIVATE_ORIGINS: origin,
      [prefix + 'BASE_URL']: origin + '/v1',
      [prefix + 'API_KEY']: 'synthetic',
      [prefix + 'MODEL']: 'fixture',
    })
    const provider = {
      ...upstream,
      request(...args) {
        current.tools = (args[4] ?? []).map((t) => t.id)
        return upstream.request(...args)
      },
    }
    const r = await createRuntime(db, provider, root, plugins, {
      receiptKey: Buffer.alloc(32, 1),
      bindings: ['clock.now', 'files.search', 'files.read', 'calendar.create', 'calendar.free_busy'],
    })
    await r.start()
    return r
  }
  let runtime
  const rows = []
  try {
    runtime = await boot()
    for (const scenario of scenarios) {
      current = { scenario, requests: [] }
      // Probe ranking independently of any forced skill or direct routing.
      const probeStart = performance.now()
      const search = await catalog.search({ assistant: owner, query: scenario.text })
      const searchMs = performance.now() - probeStart
      const start = performance.now()
      const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
      async function toggle(enabled) {
        const { revision } = await runtime.plugins.list(owner)
        await runtime.plugins.change(owner, { id: 'clock', enabled, revision })
      }
      if (scenario.disable) await toggle(false)
      const send = async (id, text, options) => {
        await runtime.commands.submit(scope, id, text, undefined, 0, undefined, undefined, options)
        await runtime.idle()
        return runtime.queries.snapshot(scope)
      }
      if (scenario.explicit) await send('skill', '/skill clock.city')
      let snap = await send('first', scenario.text, scenario.resume ? { stepLimit: 1 } : undefined)
      if (scenario.disable) await toggle(true)
      const first = snap.task?.status
      const firstTask = snap.task?.taskId
      if (scenario.resume || scenario.version) {
        await runtime.stop()
        if (scenario.version) {
          const path = join(root, 'writing/manifest.yaml')
          const manifest = await readFile(path, 'utf8')
          const updated = manifest.replace(/^version: .+$/m, 'version: "99.0.0"')
          if (updated === manifest) throw Error('Expected a version change in the test plugin')
          await writeFile(path, updated)
        }
        runtime = await boot()
        current.followup = true
        snap = scenario.resume
          ? snap.task?.stepBudget?.continueId
            ? await send('next', '/continue', { continueId: snap.task.stepBudget.continueId })
            : snap
          : await send('next', '请把语气改得委婉些')
      }
      rows.push({
        format,
        id: scenario.id,
        split: scenario.holdout ? 'check' : 'dev',
        probe: { hits: search.hits.map((hit) => hit.id), ambiguous: search.ambiguous, searchMs },
        skill: snap.task?.skill,
        first,
        sameTask: snap.task?.taskId === firstTask,
        status: snap.task?.status,
        waits: snap.events.filter((e) => e.type === 'task.waiting_input').map((e) => e.data.reason ?? 'ASK'),
        requests: current.requests,
        actions: (await runtime.log.search(scope)).map((a) => a.action),
        attempts: snap.events.filter((e) => e.type === 'tool.attempt').map((e) => e.data.toolId),
        results: snap.events.filter((e) => e.type === 'tool.result').map((e) => e.data.status),
        ms: Math.round(performance.now() - start),
      })
    }
    return rows
  } finally {
    gateway.close()
    try {
      await runtime?.stop()
    } finally {
      await db.close()
    }
  }
}

validateCases(scenarios)
const report = {
  schema: 1,
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  dirty: Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()),
  platform: process.platform,
  node: process.version,
  model: 'fixture',
  source: 'synthetic',
  client: 'assistant-core',
  tokens: null,
  cost: null,
  groups: [],
}
for (const format of Object.keys(paths)) {
  const dir = await mkdtemp(join(tmpdir(), 'aria-t0-'))
  try {
    for (const plugin of plugins) await cp(join('plugins', plugin), join(dir, plugin), { recursive: true })
    const rows = await evaluate(format, dir)
    for (const row of rows) {
      Object.assign(row, score(row))
      if (row.failures.length) {
        console.error(format, row.id, JSON.stringify(row))
        process.exitCode = 1
      }
    }
    const passed = rows.filter((row) => !row.failures.length).length
    const times = rows.map((row) => row.ms).sort((a, b) => a - b)
    const percentile = (p) => times[Math.ceil(times.length * p) - 1]

    const breakdown = []
    for (const split of ['dev', 'check']) {
      for (const group of ['no-tool', 'single', 'compound']) {
        const items = rows.filter((r) => r.split === split && r.group === group)
        const eligible = items.filter((r) => r.required.length)
        breakdown.push({
          split,
          group,
          total: items.length,
          matched: items.filter((r) => !r.failures.length).length,
          required: eligible.length,
          covered: eligible.filter((r) => r.required.every((t) => r.requests.some((q) => q.tools.includes(t)))).length,
          unexpected: items.filter((r) =>
            r.requests.some(
              (q) =>
                q.tools.some((t) => !r.required.includes(t)) ||
                q.names.filter((n) => n.startsWith('tool_')).length > r.required.length,
            ),
          ).length,
        })
      }
    }
    const requests = rows.flatMap((row) => row.requests)
    const bytes = requests.reduce((sum, r) => sum + r.bytes, 0)
    const toolBytes = requests.reduce((sum, r) => sum + r.toolBytes, 0)
    const searchTimes = rows.map((row) => row.probe.searchMs).sort((a, b) => a - b)
    report.groups.push({
      format,
      breakdown,
      toolBytes,
      requests: requests.length,
      searchP95: searchTimes[Math.ceil(searchTimes.length * 0.95) - 1],
      passed,
      total: rows.length,
      p50: percentile(0.5),
      p95: percentile(0.95),
      bytes,
      rows,
    })
    console.log(
      format,
      passed + '/' + rows.length,
      'p50',
      percentile(0.5),
      'ms p95',
      percentile(0.95),
      'ms',
      bytes,
      'bytes',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const output = process.argv[2]
if (output) await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
