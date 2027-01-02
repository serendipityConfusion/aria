import { randomUUID } from 'node:crypto'
import type { CodexApproval, CodexEntry } from '@aria/contracts'
import { publicReasoning, traceTextLimit } from '@aria/contracts/trace-text'
import type { Frame, RpcId } from './rpc.js'

export type Transcript = { entries: CodexEntry[]; truncated: boolean }
type Params = Frame['params']
// Keep partial summaries out of snapshots. A final summary wins over deltas.
// The CLI's raw reasoning and encrypted content are never read.
type SummaryParts = Map<string, { index: number; text: string }>
const summaries = new WeakMap<Transcript, SummaryParts>()
const limit = 64000
export function clip(text: string) {
  return text.length > limit ? text.slice(0, 31000) + '\n… 已省略部分内容 …\n' + text.slice(-31000) : text
}
export function put(view: Transcript, entry: CodexEntry) {
  entry.text = clip(entry.text)
  entry.title = clip(entry.title)
  const old = view.entries.findIndex((e) => e.id === entry.id)
  if (old >= 0) view.entries[old] = entry
  else view.entries.push(entry)
  let total = view.entries.reduce((n, e) => n + e.title.length + e.text.length, 0)
  while (view.entries.length > 350 || total > 350000) {
    const removed = view.entries.shift()!
    total -= removed.title.length + removed.text.length
    view.truncated = true
  }
}
export function notice(view: Transcript, text: string) {
  put(view, { id: randomUUID(), kind: 'notice', title: '', text })
}
function changes(list: Params[]) {
  return list
    .map(
      (c) => [c.kind?.type, c.path, c.kind?.move_path ? '→ ' + c.kind.move_path : ''].join(' ').trim() + '\n' + c.diff,
    )
    .join('\n')
}
const operations: Record<string, string> = {
  spawnAgent: '启动子代理',
  sendInput: '补充要求',
  resumeAgent: '恢复子代理',
  wait: '等待子代理',
  closeAgent: '关闭子代理',
  sendMessage: '发送消息',
  followupTask: '追加任务',
  interruptAgent: '中断子代理',
  listAgents: '列出子代理',
  started: '启动子代理',
  interacted: '与子代理协作',
  interrupted: '中断子代理',
  completed: '子代理完成',
}
// Turn + item identities are stable across streamed deltas and the final authoritative item.
export function projectEvent(view: Transcript, method: string, p: Params, agent?: string): boolean {
  const item = p.item
  const id = p.turnId + ':' + (item?.id ?? p.itemId)
  const prev = view.entries.find((e) => e.id === id)
  function add(entry: CodexEntry) {
    if (entry.id === id && prev?.status && prev.status !== 'inProgress' && method !== 'item/completed') return
    if (typeof p.turnId === 'string') entry.turnId = p.turnId
    // CLI durations are execution time. Receiving item/started can precede an approval,
    // so never use the time between those notifications as execution time.
    const source = method.startsWith('hook/') ? p.run : item
    const previous = entry.id === id ? prev : view.entries.find((e) => e.id === entry.id)
    const duration = source?.durationMs ?? previous?.durationMs
    if (Number.isSafeInteger(duration) && duration >= 0) entry.durationMs = duration
    const start = source?.startedAtMs ?? previous?.startedAtMs
    if (Number.isSafeInteger(start) && start >= 0) entry.startedAtMs = start
    if (agent) entry.agent = agent
    put(view, entry)
  }
  if (method === 'item/reasoning/summaryTextDelta') {
    if (typeof p.delta !== 'string' || !p.delta || prev?.status === 'completed') return false
    const pending: SummaryParts = summaries.get(view) ?? new Map()
    if (!pending.has(id) && pending.size >= 32) pending.delete(pending.keys().next().value!)
    const part = pending.get(id)
    const index = Number.isSafeInteger(p.summaryIndex) ? p.summaryIndex : 0
    const prefix = part ? part.text + (part.index === index ? '' : '\n\n') : ''
    pending.set(id, { index, text: (prefix + p.delta).slice(0, traceTextLimit + 512) })
    summaries.set(view, pending)
    return false
  }
  if (method === 'hook/started' || method === 'hook/completed') {
    const run = p.run
    add({
      id: p.turnId + ':hook:' + run.id,
      kind: 'tool',
      title: 'Hook · ' + run.eventName,
      text: [run.handlerType, run.scope, run.durationMs != null && run.durationMs + ' ms'].filter(Boolean).join(' · '),
      status: run.status === 'running' ? 'inProgress' : run.status,
    })
  } else if (method === 'item/mcpToolCall/progress' && prev?.kind === 'tool') {
    add({ ...prev, text: p.message })
  } else if (method === 'thread/goal/updated') {
    add({ id: p.turnId + ':goal', kind: 'tool', title: '任务目标', text: p.goal.objective, status: p.goal.status })
  } else if (method === 'turn/diff/updated') {
    add({ id: p.turnId + ':diff', kind: 'diff', title: '本轮文件差异', text: p.diff })
  } else if (method === 'item/plan/delta') {
    add({ id, kind: 'plan', title: '建议方案', text: (prev?.text ?? '') + p.delta, status: 'inProgress' })
  } else if (method === 'turn/plan/updated') {
    add({
      id: p.turnId + ':plan',
      kind: 'plan',
      title: '执行计划',
      text: p.plan
        .map((s: Params) => (s.status === 'completed' ? '✓ ' : s.status === 'inProgress' ? '→ ' : '· ') + s.step)
        .join('\n'),
    })
  } else if (
    method === 'item/agentMessage/delta' ||
    method === 'item/commandExecution/outputDelta' ||
    method === 'item/fileChange/outputDelta'
  ) {
    const kind =
      method === 'item/agentMessage/delta'
        ? prev?.kind === 'commentary'
          ? 'commentary'
          : 'answer'
        : method === 'item/commandExecution/outputDelta'
          ? 'command'
          : 'file'
    add({ id, kind, title: prev?.title ?? '', text: (prev?.text ?? '') + p.delta, status: 'inProgress' })
  } else if (method === 'item/fileChange/patchUpdated') {
    add({ id, kind: 'file', title: '修改文件', text: changes(p.changes), status: 'inProgress' })
  } else if (method === 'item/started' || method === 'item/completed') {
    const status = item.status ?? (method === 'item/started' ? 'inProgress' : 'completed')
    switch (item.type) {
      case 'reasoning': {
        if (method !== 'item/completed') return false
        const parts = Array.isArray(item.summary) ? item.summary.filter((s: unknown) => typeof s === 'string') : []
        const pending = summaries.get(view)
        const summary = publicReasoning(parts.join('\n\n').trim() || pending?.get(id)?.text || '', 'summary')
        pending?.delete(id)
        if (!summary) return false
        const text = summary.text + (summary.truncated ? '\n… 已截断' : '')
        add({ id, kind: 'reasoning', title: '思考摘要', text, status })
        break
      }
      case 'plan':
        add({ id, kind: 'plan', title: '建议方案', text: item.text || prev?.text || '', status })
        break
      case 'agentMessage': {
        const progress = item.phase === 'commentary' || (item.phase == null && prev?.kind === 'commentary')
        add({
          id,
          kind: progress ? 'commentary' : 'answer',
          title: progress ? '进度说明' : 'Codex',
          text: item.text || prev?.text || '',
          status,
        })
        break
      }
      case 'commandExecution':
        add({
          id,
          kind: 'command',
          title: item.command,
          text: item.aggregatedOutput ?? prev?.text ?? '',
          status: item.exitCode == null ? status : '退出码 ' + item.exitCode,
        })
        break
      case 'fileChange':
        add({ id, kind: 'file', title: '修改文件', text: changes(item.changes) || prev?.text || '', status })
        break
      case 'dynamicToolCall':
        if (item.tool !== 'aria_extensions' || item.namespace != null) return false
        add({ id, kind: 'tool', title: 'Codex 插件与授权', text: '', status })
        break
      case 'mcpToolCall':
        add({
          id,
          kind: 'tool',
          title: [item.pluginId, item.server, item.tool].filter(Boolean).join(' · '),
          text: prev?.text ?? '',
          status,
        })
        break
      case 'collabAgentToolCall':
      case 'subAgentActivity': {
        const states = Object.values<Params>(item.agentsStates ?? {}).map((s) => s.status)
        add({
          id,
          kind: 'tool',
          title: operations[item.tool ?? item.kind] ?? '多代理协作',
          text: [item.agentPath, item.model, item.reasoningEffort, states.join('、')].filter(Boolean).join(' · '),
          status,
        })
        break
      }
      case 'webSearch':
        add({
          id,
          kind: 'tool',
          title: '网络搜索',
          text: [item.query || item.action?.queries?.join('、'), item.action?.url, item.action?.pattern]
            .filter(Boolean)
            .join('\n'),
          status,
        })
        break
      case 'imageView':
      case 'imageGeneration':
        add({
          id,
          kind: 'tool',
          title: item.type === 'imageView' ? '查看图片' : '生成图片',
          text: item.path ?? item.savedPath ?? '',
          status,
        })
        break
      case 'enteredReviewMode':
      case 'exitedReviewMode':
        add({
          id: p.turnId + ':review',
          kind: 'tool',
          title: '代码审查',
          text: item.type === 'enteredReviewMode' ? item.review : (prev?.text ?? ''),
          status: item.type === 'enteredReviewMode' ? 'inProgress' : status,
        })
        break
      case 'contextCompaction':
      case 'sleep':
        add({ id, kind: 'tool', title: item.type === 'sleep' ? '等待' : '压缩上下文', text: '', status })
        break
      default:
        return false
    }
  } else return false
  return true
}

export type Pending = { id: RpcId; view: CodexApproval; reply: (accept: boolean, answers: unknown) => object }
export function approval(frame: Frame, view: Transcript): Pending | undefined {
  const { id, method, params: p } = frame
  if (id === undefined) return
  const key = randomUUID()
  if (method === 'mcpServer/elicitation/request') return mcpForm(id, key, p)
  if (method === 'item/tool/requestUserInput') {
    const fields: Params[] = p.questions
    if (!fields.length || fields.some((q) => q.isSecret)) return
    const questions = fields.map((q) => ({ label: q.question, options: (q.options ?? []).map((o: Params) => o.label) }))
    return {
      id,
      view: { key, title: 'Codex 需要补充信息', detail: '', questions },
      reply: (ok, answers) => {
        if (!ok) return { answers: {} }
        if (
          !Array.isArray(answers) ||
          answers.length !== fields.length ||
          answers.some((a) => typeof a !== 'string' || !a.trim() || a.length > 4000)
        )
          throw Error('INVALID_MESSAGE')
        return { answers: Object.fromEntries(fields.map((q, i) => [q.id, { answers: [answers[i]] }])) }
      },
    }
  }
  if (method === 'item/permissions/requestApproval') {
    const detail = [p.cwd, p.reason, JSON.stringify(p.permissions, null, 2)].filter(Boolean).join('\n')
    if (detail.length > limit) return
    const permissions = Object.fromEntries(Object.entries(p.permissions).filter(([, v]) => v != null))
    return {
      id,
      view: { key, title: '本轮额外权限', detail },
      reply: (ok) => ({ permissions: ok ? permissions : {}, scope: 'turn' }),
    }
  }
  const command = method === 'item/commandExecution/requestApproval'
  if (!command && method !== 'item/fileChange/requestApproval') return
  const patch = view.entries.find((e) => e.kind === 'file' && e.id === p.turnId + ':' + p.itemId)?.text
  const target = command ? (p.command ?? (p.networkApprovalContext && JSON.stringify(p.networkApprovalContext))) : patch
  if (!target) return
  if (command && p.availableDecisions && !p.availableDecisions.includes('accept')) return
  const detail = [
    p.reason,
    p.cwd,
    p.grantRoot && '请求写入范围：' + p.grantRoot,
    target,
    p.command && p.networkApprovalContext && JSON.stringify(p.networkApprovalContext),
    p.additionalPermissions && JSON.stringify(p.additionalPermissions, null, 2),
  ]
    .filter(Boolean)
    .join('\n')
  if (detail.length > limit || detail.includes('… 已省略部分内容 …')) return
  return {
    id,
    view: {
      key,
      title: command
        ? p.kind === 'writeStdin'
          ? '允许向运行中的命令输入？'
          : '允许这次命令执行？'
        : '允许这次文件修改？',
      detail,
    },
    reply: (ok) => ({ decision: ok ? 'accept' : 'decline' }),
  }
}

// Accept only forms we can fully show and validate. Never open server-provided URLs.
function mcpForm(id: RpcId, key: string, p: Params): Pending | undefined {
  const schema = p.requestedSchema
  const sensitive =
    /password|passphrase|secret|token|credential|api[ _-]?key|private[ _-]?key|密码|口令|密钥|令牌|验证码/i
  if (
    p.mode !== 'form' ||
    schema?.type !== 'object' ||
    !schema.properties ||
    Array.isArray(schema.properties) ||
    typeof p.serverName !== 'string' ||
    typeof p.message !== 'string' ||
    !p.message.trim() ||
    JSON.stringify(p).length > limit ||
    sensitive.test(p.message) ||
    sensitive.test(JSON.stringify(schema))
  )
    return
  let detail = p.message
  const meta = p._meta
  if (meta?.codex_approval_kind) {
    if (
      meta.codex_approval_kind !== 'mcp_tool_call' ||
      !meta.tool_name ||
      !meta.tool_params ||
      sensitive.test(JSON.stringify(meta.tool_params))
    )
      return
    detail += '\n' + meta.tool_name + '\n' + JSON.stringify(meta.tool_params, null, 2)
    if (detail.length > limit) return
  }
  const fields = Object.entries<Params>(schema.properties)
  const required = schema.required ?? []
  if (fields.length > 12 || !Array.isArray(required) || required.some((k) => !Object.hasOwn(schema.properties, k)))
    return
  const questions: NonNullable<CodexApproval['questions']> = []
  for (const [name, f] of fields) {
    if (
      !name ||
      !f ||
      !['string', 'boolean', 'integer', 'number'].includes(f.type) ||
      f.format ||
      f.oneOf ||
      f.enumNames ||
      f.isSecret ||
      f.writeOnly ||
      (f.enum &&
        (f.type !== 'string' ||
          !Array.isArray(f.enum) ||
          !f.enum.length ||
          f.enum.some((x: unknown) => typeof x !== 'string' || !x.trim())))
    )
      return
    const options = f.type === 'boolean' ? ['true', 'false'] : (f.enum ?? [])
    const bounds =
      f.type === 'number' || f.type === 'integer'
        ? [
            f.type === 'integer' ? '整数' : '数字',
            f.minimum != null ? '≥ ' + f.minimum : '',
            f.maximum != null ? '≤ ' + f.maximum : '',
          ]
            .filter(Boolean)
            .join(' ')
        : [f.minLength ? '至少 ' + f.minLength + ' 字' : '', f.maxLength ? '最多 ' + f.maxLength + ' 字' : '']
            .filter(Boolean)
            .join(' ')
    questions.push({
      label: [name, f.title, f.description, bounds].filter(Boolean).join(' · '),
      options,
      choice: !!options.length,
      optional: !required.includes(name),
    })
  }
  return {
    id,
    view: { key, title: 'MCP · ' + p.serverName, detail, ...(questions.length && { questions }) },
    reply: (ok, answers) => {
      if (!ok) return { action: 'decline', content: null, _meta: null }
      if (!Array.isArray(answers) || answers.length !== fields.length) throw Error('INVALID_MESSAGE')
      const content: Record<string, unknown> = Object.create(null)
      fields.forEach(([name, f], i) => {
        const raw = answers[i],
          q = questions[i]!
        if (typeof raw !== 'string' || raw.length > 4000) throw Error('INVALID_MESSAGE')
        if (!raw.trim() && q.optional) return
        if (!raw.trim() || (q.choice && !q.options.includes(raw))) throw Error('INVALID_MESSAGE')
        if (f.type === 'string') {
          const length = Array.from(raw).length
          if (length < f.minLength || length > f.maxLength) throw Error('INVALID_MESSAGE')
          content[name] = raw
        } else if (f.type === 'boolean') content[name] = raw === 'true'
        else {
          const n = Number(raw)
          if (
            !Number.isFinite(n) ||
            (f.type === 'integer' && !Number.isSafeInteger(n)) ||
            n < f.minimum ||
            n > f.maximum
          )
            throw Error('INVALID_MESSAGE')
          content[name] = n
        }
      })
      return { action: 'accept', content, _meta: null }
    },
  }
}
