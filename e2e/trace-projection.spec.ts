import { expect, test } from '@playwright/test'
import type {
  AuditItem,
  ChatSnapshot,
  HandoffStatus,
  ModelAttempt,
  TimelineEvent,
  CodexSnapshot,
} from '../packages/contracts/index.js'
import { codexPending, directPending } from '../packages/ui/src/trace/pending.js'
import { parallelReads } from '../packages/ui/src/trace/parallel.js'
import { projectDirect, projectCodex, projectHandoff } from '../packages/ui/src/trace/project.js'
import { splitToolTime } from '../packages/ui/src/trace/tool-timing.js'

const time = (ms: number) => new Date(ms).toISOString()
const event = (seq: number, type: string, data: TimelineEvent['data'], ms = seq, stepId = 'first'): TimelineEvent => ({
  seq,
  type,
  taskId: 'task',
  stepId,
  time: time(ms),
  data,
})
const direct = (...events: TimelineEvent[]): ChatSnapshot => ({
  events,
  lastEventSeq: events.length,
  task: null,
  messages: (events.length ? [1, 3] : []).map((seq) => ({ role: 'user', content: '查看周报', seq, time: time(seq) })),
})
const call = { callId: 'read', toolId: 'files.read' }
const start = event(1, 'turn.started', { through: 1 }, 1, '')
const request: ModelAttempt = {
  startedAt: time(2),
  errorCode: null,
  stepId: 'first',
  profileId: 'demo',
  model: 'demo',
  purpose: 'decision',
  status: 'succeeded',
  attempt: 1,
  messageSeqs: [1],
  toolVersions: [],
  resultRefs: [],
  destination: 'local',
  action: 'call',
  durationMs: 0,
  inputTokens: 0,
  outputTokens: 0,
}
const audit: AuditItem = {
  ...call,
  taskId: 'task',
  time: time(12),
  version: '1',
  attempt: 1,
  policyRevision: 1,
  event: 'tool.dispatched',
  code: 'OK',
}

test('合并乱序回执、重试和审计，保留原调用与实际请求关联', () => {
  const result = event(7, 'tool.result', { ...call, status: 'succeeded', attempt: 2, code: 'OK' }, 1309)
  const snapshot = direct(
    start,
    event(2, 'step.started', { phase: 'decision' }),
    result,
    event(3, 'tool.call', call),
    event(4, 'tool.attempt', { ...call, attempt: 1 }, 10),
    event(5, 'tool.retry', { ...call, attempt: 1, code: 'TIMEOUT', delayMs: 1000 }, 251),
    event(6, 'tool.attempt', { ...call, attempt: 2 }, 1251),
    result,
    event(8, 'turn.started', { through: 3 }, 1510, ''),
    event(9, 'step.started', { phase: 'decision' }, 1511, 'second'),
  )
  const consumer = {
    ...request,
    action: 'finish',
    stepId: 'second',
    startedAt: time(1511),
    resultRefs: [{ callId: 'read', attempt: 2 }],
  }
  const records = projectDirect(snapshot, [request, consumer], [audit])
  const tools = records.filter((e) => e.isTool)
  expect(tools).toHaveLength(1)
  expect(tools[0]).toMatchObject({ turn: '1', duration: 1299, issue: true, retries: 1, state: 'succeeded' })
  expect(splitToolTime(tools[0]!)?.parts).toEqual([
    { phase: '执行尝试', ms: 241 },
    { phase: '重试等待', ms: 1000 },
    { phase: '执行尝试', ms: 58 },
  ])
  const models = records.filter((e) => e.kind === 'model')
  expect(models[0]).toMatchObject({ duration: 0, turn: '1' })
  expect(tools[0]?.refs).toContain(models[0]?.id)
  expect(models[1]).toMatchObject({ turn: '3' })
  expect(models[1]?.refs).toContain(tools[0]?.id)
})

test('拆分按同一调用的派发、设备接收与连续尝试计时，保留零毫秒和多次重试', () => {
  const attempt = (n: number) => ({ ...call, attempt: n })
  const trace = projectDirect(
    direct(
      start,
      event(2, 'tool.call', call, 5),
      event(3, 'permission.requested', call, 10),
      event(4, 'permission.decided', { ...call, choice: 'once' }, 60),
      event(5, 'tool.attempt', attempt(1), 100),
      event(6, 'tool.retry', { ...attempt(1), phase: 'dispatch', delayMs: 20 }, 120),
      event(7, 'tool.attempt', attempt(2), 200),
      event(8, 'device.accepted', { callId: 'other', attempt: 2 }, 210),
      event(9, 'device.accepted', attempt(2), 225),
      event(10, 'tool.retry', { ...attempt(2), phase: 'execution', delayMs: 1 }, 260),
      event(11, 'tool.attempt', attempt(3), 300),
      event(12, 'device.accepted', attempt(3), 300),
      event(13, 'tool.result', { ...attempt(3), status: 'succeeded' }, 330),
      event(14, 'device.accepted', attempt(3), 355),
    ),
  )
  const tool = trace.find((row) => row.callId === call.callId && row.isTool)!
  const split = splitToolTime(tool)!
  expect(trace.find((row) => row.kind === 'permission')?.duration).toBe(50)
  expect(split.parts).toContainEqual({ phase: '派发等待', ms: 0 })
  expect(Object.fromEntries(split.totals)).toEqual({ 派发等待: 45, 执行尝试: 65, 重试等待: 120 })
  expect(split.parts.reduce((sum, part) => sum + part.ms, 0)).toBe(tool.duration)
})

test('重试被取消、尝试缺失或时间倒序时不把计划延迟当等待时长', () => {
  const first = { ...call, attempt: 1 }
  const dispatch = event(3, 'tool.attempt', first, 100)
  const retry = event(4, 'tool.retry', { ...first, delayMs: 1000 }, 120)
  const split = (...rest: TimelineEvent[]) =>
    splitToolTime(
      projectDirect(direct(start, event(2, 'tool.call', call), dispatch, ...rest)).find((row) => row.isTool)!,
    )
  expect(split(retry)).toBeUndefined()
  expect(split(retry, event(5, 'tool.result', { ...first, status: 'cancelled' }, 180))?.parts).toEqual([
    { phase: '执行尝试', ms: 20 },
    { phase: '未分段', ms: 60 },
  ])
  const result = event(6, 'tool.result', { ...call, attempt: 3, status: 'succeeded' }, 220)
  expect(split(retry, event(5, 'tool.attempt', { ...call, attempt: 3 }, 190), result)?.totals.get('未分段')).toBe(70)
  expect(split(retry, event(5, 'tool.attempt', { ...call, attempt: 2 }, 110), result)).toBeUndefined()
  expect(split({ ...retry, time: 'invalid' }, result)).toBeUndefined()
  expect(split(event(4, 'tool.result', { ...call, status: 'succeeded' }, 120))?.totals.get('未分段')).toBe(20)
  const auditOnly = projectDirect(
    direct(
      start,
      event(2, 'tool.call', call),
      dispatch,
      event(4, 'tool.result', { ...first, status: 'cancelled' }, 220),
    ),
    [],
    [{ ...audit, event: 'tool.retry', attempt: 1 }],
  ).find((row) => row.isTool)!
  expect(splitToolTime(auditOnly)).toBeUndefined()
  expect(split(event(4, 'tool.result', { ...first, status: 'succeeded' }, 100))?.totals.get('执行尝试')).toBe(0)
})

test('两轮周报按 1 + 5 步统计，写入等待确认不算执行耗时', () => {
  const events: TimelineEvent[] = []
  const requests: ModelAttempt[] = []
  let ms = 0
  let stepId = ''
  function push(type: string, data: TimelineEvent['data'], after = 0) {
    ms += after
    events.push(event(events.length + 1, type, data, ms, stepId))
  }
  for (const [through, tools] of [
    [1, ['files.list']],
    [3, ['files.search', 'files.read', 'files.read', 'files.read', 'files.write']],
  ] as const) {
    push('turn.started', { through }, 100)
    let resultRefs: ModelAttempt['resultRefs'] = []
    for (const toolId of [...tools, null]) {
      stepId = 's' + requests.length
      const action = toolId ? 'call' : 'finish'
      push('step.started', { phase: 'decision' })
      requests.push({
        ...request,
        action,
        stepId,
        resultRefs,
        messageSeqs: [through],
        startedAt: time(ms),
        durationMs: 20,
      })
      ms += 20
      if (toolId) {
        const tool = { toolId, callId: 'c' + requests.length }
        push('tool.call', tool)
        if (toolId === 'files.write') {
          push('permission.requested', { ...tool, policyRevision: 2 })
          push('permission.decided', { callId: tool.callId, choice: 'once' }, 500)
        }
        const retry = tool.callId === 'c5'
        push('tool.attempt', { ...tool, attempt: 1 })
        if (retry) {
          push('tool.retry', { ...tool, attempt: 1, delayMs: 1000, code: 'TIMEOUT' }, 241)
          push('tool.attempt', { ...tool, attempt: 2 }, 1000)
        }
        const attempt = retry ? 2 : 1
        push('tool.result', { ...tool, attempt, status: 'succeeded', code: 'OK' }, 58)
        resultRefs = [{ callId: tool.callId, attempt }]
      }
      push('step.completed', { action })
      stepId = ''
    }
  }
  const trace = projectDirect(direct(...events), requests)
  const tools = trace.filter((e) => e.isTool)
  expect(tools.map((e) => e.turn)).toEqual(['1', '3', '3', '3', '3', '3'])
  expect(trace.filter((e) => e.kind === 'model')).toHaveLength(8)
  expect(trace.filter((e) => e.kind === 'step')).toHaveLength(8)
  const approvals = trace.filter((e) => e.kind === 'permission')
  expect(approvals).toHaveLength(1)
  expect(approvals[0]).toMatchObject({ duration: 500, status: '仅本次' })
  expect(tools.at(-1)?.duration).toBe(58)
  expect(tools.at(-1)?.refs).toContain(approvals[0]?.id)
  expect(tools.filter((e) => e.issue)).toMatchObject([{ duration: 1299, retries: 1, state: 'succeeded' }])
})

test('拒绝审计即使没有调用记录也可查，待核对写入或审批不能误报成功', () => {
  const record = { ...audit, event: 'tool.denied', attempt: 0, code: 'PERMISSION_DENIED' }
  const [refused] = projectDirect(direct(), [], [record])
  expect(refused).toMatchObject({ kind: 'tool', state: 'denied', issue: true })
  expect(refused?.status).toContain('未派发')
  expect(refused?.duration).toBeUndefined()
  const write = { callId: 'write', toolId: 'calendar.create' }
  const calendar = [start, event(2, 'tool.call', write), event(3, 'write.prepared', write)]
  const pending = projectDirect(direct(...calendar))
  expect(pending.find((e) => e.isTool)?.state).toBe('pending')
  const unknown = projectDirect(
    direct(...calendar, event(4, 'write.confirmed', write), event(5, 'write.reconciling', write)),
  )
  expect(unknown.find((e) => e.isTool)).toMatchObject({ state: 'unknown', issue: true })
  const file = { callId: 'file', toolId: 'files.write' }
  expect(
    projectDirect(
      direct(
        start,
        event(2, 'tool.call', file),
        event(3, 'tool.result', { ...file, code: 'WRITE_UNCERTAIN', status: 'failed' }),
      ),
    ).find((e) => e.isTool),
  ).toMatchObject({ state: 'unknown', issue: true })
})

test('同一任务补充后，迟到结果仍归原轮，未关联的请求和审批不猜测因果', () => {
  const trace = projectDirect(
    direct(
      start,
      event(2, 'step.started', { phase: 'decision' }),
      event(3, 'tool.call', call),
      event(4, 'turn.started', { through: 3 }, 4, ''),
      event(5, 'tool.result', { ...call, status: 'succeeded' }),
      event(6, 'permission.replayed', {}, 6, ''),
      event(7, 'compact.completed', { before: 2500, after: 1000 }, 7, ''),
    ),
    [{ ...request, stepId: null, messageSeqs: [] }],
  )
  expect(trace.filter((e) => e.kind === 'task')).toHaveLength(1)
  expect(trace.find((e) => e.kind === 'compact')?.status).toContain('压缩')
  expect(trace.find((e) => e.kind === 'permission')?.status).toContain('重复')
  expect(trace.find((e) => e.isTool)).toMatchObject({ turn: '1' })
  expect(trace.find((e) => e.isTool)?.refs ?? []).toEqual([])
  expect(trace.find((e) => e.kind === 'model')?.turn).toBe('')
})

test('回放历史时忽略自动跳过的压缩，保留手动提示、实际压缩和失败', () => {
  const skipped = { status: 'skipped', reason: 'NOTHING_TO_COMPACT' }
  const snap = direct(
    start,
    event(2, 'compact.started', {}, 2, ''),
    event(3, 'compact.completed', skipped, 3, ''),
    event(4, 'command.executed', { command: 'compact' }, 4, ''),
    { seq: 5, time: time(5), type: 'compact.started', data: {} },
    { seq: 6, time: time(6), type: 'compact.completed', data: skipped },
    event(7, 'compact.started', {}, 7, ''),
    event(8, 'compact.completed', { status: 'completed', before: 2400, after: 1600 }, 8, ''),
    event(9, 'compact.started', {}, 9, ''),
    event(10, 'compact.failed', { reason: 'UNAVAILABLE' }, 10, ''),
    event(11, 'compact.started', {}, 11, ''),
    event(12, 'compact.completed', skipped, 12, ''),
  )
  expect(projectDirect(snap).filter((e) => e.kind === 'compact')).toMatchObject([
    { id: 'compact:5', state: 'info', status: '暂无可压缩的历史' },
    { id: 'compact:7', state: 'succeeded', subject: '2400 → 1600 tokens' },
    { id: 'compact:9', state: 'failed', code: 'UNAVAILABLE' },
  ])
})

test('切换模型按事件时的入口展示，不读当前会话默认项', () => {
  const snapshot = direct(
    event(1, 'model.changed', { fromModel: 'old', toModel: 'new', fromProvider: '甲', toProvider: '乙' }, 10, ''),
  )
  const row = projectDirect(snapshot).find((e) => e.kind === 'switch')
  expect(row?.subject).toContain('甲')
  expect(row?.subject).toContain('new')
  expect(row?.isTool).toBe(false)
})

const codex: CodexSnapshot = {
  id: 'session',
  title: '检查文件',
  path: '',
  status: 'running',
  updated: 1,
  waiting: false,
  runId: 'u',
  model: 'demo',
  revision: 2,
  approvals: [],
  truncated: true,
  entries: [],
  usage: { input: 8, output: 2, cached: 0, reasoning: 0, total: 10 },
}
const user = { id: 'u', kind: 'user', title: '', text: '检查文件', turnId: 'native' } as const
const command = {
  id: 'native:x',
  kind: 'command',
  title: 'pnpm test',
  text: 'ok',
  status: '退出码 0',
  turnId: 'native',
  startedAtMs: 100,
  durationMs: 0,
} as const
test('Codex 旧记录与增量按条目 ID 合并，目标、进度、汇总差异和压缩不算工具', () => {
  const rows = projectCodex({
    ...codex,
    entries: [
      { id: 'old:file', kind: 'file', title: '修改文件', text: '+ line', status: 'completed' },
      user,
      { id: 'native:goal', kind: 'tool', title: '任务目标', text: '修复问题' },
      { ...command, status: 'inProgress' },
      command,
      { ...command, status: 'inProgress', text: 'late' },
      { id: 'native:diff', kind: 'diff', title: '本轮文件差异', text: '+ line' },
      { id: 'native:progress', kind: 'commentary', title: '进度说明', text: '正在运行' },
      { id: 'native:compact', kind: 'tool', title: '压缩上下文', text: '' },
      { id: 'another', kind: 'user', title: '', text: '阅读文件', turnId: 'n2' },
      { id: 'native:y', turnId: 'native', kind: 'tool', title: '网络搜索', text: '', status: 'failed' },
    ],
  })
  const tools = rows.filter((e) => e.isTool)
  expect(tools.map((e) => e.turn)).toEqual(['', 'u', 'u'])
  expect(tools[0]?.duration).toBeUndefined()
  expect(tools[1]).toMatchObject({ state: 'succeeded', duration: 0, start: 100, entry: { text: 'ok' } })
  expect(tools[2]?.issue).toBe(true)
  expect(rows.some((e) => e.kind === 'compact')).toBe(true)
  expect(rows.some((e) => e.model)).toBe(false)
})

test('Codex 设备派发前被阻止仍可查，不能计入工具步骤', () => {
  const rows = projectCodex({
    ...codex,
    entries: [user, { id: 'aria:blocked', kind: 'tool', title: '浏览目录', text: '插件已停用', status: 'blocked' }],
  })
  expect(rows).toMatchObject([{ kind: 'user' }, { kind: 'tool', issue: true, state: 'denied', isTool: false }])
  expect(rows[1]?.status).toContain('未派发')
})

test('日程确认与回执核对分开定位，派发中、等待设备和旧审批不产生入口', () => {
  const calendar = {
    callId: 'meeting',
    revision: 1,
    policyRevision: 1,
    expiresAt: 5000,
    manualAfter: 9000,
    start: 10000,
    end: 20000,
    title: '私密日程',
    calendar: '默认日历',
    device: 'Mac',
  }
  const task = {
    taskId: 'task',
    retryAvailable: false,
    status: 'waiting_confirmation',
    mode: 'general',
    skill: null,
  } as const
  const prepared = directPending({ ...task, write: { ...calendar, phase: 'prepared' } }, undefined)
  expect(prepared).toMatchObject([{ records: ['tool:meeting', 'confirmation:meeting'] }])
  const checking = directPending(
    { ...task, status: 'reconciling', write: { ...calendar, phase: 'reconciling' } },
    undefined,
  )
  expect(checking).toMatchObject([{ label: '核对日程回执', records: ['tool:meeting'] }])
  expect(checking[0]?.id).not.toBe(prepared[0]?.id)
  expect(codexPending({ ...codex, calendar: { ...calendar, phase: 'reconciling' } })).toMatchObject([
    { id: checking[0]?.id, records: ['codex:aria:meeting'] },
  ])
  for (const phase of ['confirmed', 'dispatching'] as const) {
    expect(directPending({ ...task, write: { ...calendar, phase } }, undefined)).toEqual([])
    expect(codexPending({ ...codex, waiting: true, calendar: { ...calendar, phase } })).toEqual([])
  }
  expect(codexPending({ ...codex, waiting: true })).toEqual([])
  expect(directPending({ ...task, status: 'waiting_device' }, undefined)).toEqual([])
})

test('Codex 审批同一键在完成时替换，敏感输出和未知工具的任意正文不进入展示记录', () => {
  const approval = {
    key: 'ask',
    title: '允许执行？',
    detail: 'private-key',
    turnId: 'native',
    toolEntryId: 'native:x',
    startedAtMs: 10,
  }
  const entries: CodexSnapshot['entries'] = [
    user,
    { ...command, title: 'curl -H "Authorization: Bearer private-key"', text: 'API_KEY=private-key' },
    { id: 'plugin', kind: 'tool', title: 'demo · query', text: '{"untrusted": "private-key"}' },
  ]
  const pending = projectCodex({ ...codex, waiting: true, approvals: [approval], entries })
  const permission = pending.find((e) => e.kind === 'permission')
  expect(permission?.state).toBe('pending')
  expect(JSON.stringify(pending)).not.toContain('private-key')
  const decided = projectCodex({
    ...codex,
    entries: [...entries, { ...approval, id: 'ask', kind: 'approval', text: '', status: '已允许', durationMs: 42 }],
  })
  const record = decided.find((e) => e.kind === 'permission')
  expect(record).toMatchObject({ id: permission?.id, duration: 42, state: 'succeeded' })
  expect(decided.find((e) => e.kind === 'command')?.refs).toContain(record?.id)
  expect(JSON.stringify(decided)).not.toContain('private-key')
})

test('请求标识区分同一毫秒的压缩请求，重放不追加且迟到的 sent 不回退终态', () => {
  const a = { ...request, purpose: 'compact', stepId: null, requestId: 'request-a' }
  const b = { ...a, requestId: 'request-b' }
  const replay = projectDirect(direct(), [a, b, { ...a, status: 'sent' }])
  expect(replay).toHaveLength(2)
  expect(replay.map((r) => r.state)).toEqual(['succeeded', 'succeeded'])
  expect(replay.map((r) => r.id)).toEqual(projectDirect(direct(), [a, b]).map((r) => r.id))
})

test('未派发的权限检查可在授权中查到，且不算实际调用', () => {
  const trace = projectDirect(
    direct(
      start,
      event(2, 'tool.denied', { ...call, code: 'PERMISSION_DENIED', reason: 'ROOT_NOT_BOUND', policyRevision: 5 }),
    ),
  )
  expect(trace.some((e) => e.isTool)).toBe(false)
  expect(trace.find((e) => e.kind === 'tool')).toMatchObject({ state: 'denied', code: 'ROOT_NOT_BOUND', issue: true })
  expect(trace.find((e) => e.kind === 'permission')).toMatchObject({ state: 'denied', issue: true })
})

test('未知工具与敏感字段不透传原始对象，已授权文件仅投影相对文件名', () => {
  const extra = { apiKey: 'sensitive-fixture', params: { body: 'sensitive-fixture' } }
  const tool = { toolId: 'demo.tool', callId: 'other' }
  const snapshot = direct(
    start,
    event(2, 'tool.call', { ...tool, ...extra }),
    event(3, 'tool.result', { ...tool, status: 'succeeded', summary: 'sensitive-fixture' }),
    event(4, 'tool.call', call),
    event(5, 'permission.requested', { ...call, policyRevision: 3 }),
  )
  snapshot.task = {
    taskId: 'task',
    retryAvailable: false,
    status: 'waiting_permission',
    mode: 'skill',
    skill: null,
    permission: {
      ...call,
      requestId: 'p',
      revision: 2,
      policyRevision: 3,
      expiresAt: 1,
      purpose: '文件读取',
      resource: 'sensitive-fixture',
      relativePath: '项目/研发周报.md',
      destination: 'local',
    },
  }
  const rows = projectDirect(snapshot)
  expect(JSON.stringify(rows)).not.toContain('sensitive-fixture')
  expect(rows.find((e) => e.isTool && e.callId === 'read')).toMatchObject({ subject: '研发周报.md', state: 'pending' })
})

test('内置工具的摘要和切换目标也要过滤敏感值', () => {
  const trace = projectDirect(
    direct(
      start,
      event(2, 'tool.call', call),
      event(3, 'tool.result', { ...call, status: 'succeeded', summary: 'Authorization: Bearer sensitive-fixture' }),
      event(4, 'model.changed', { fromModel: '原模型', toModel: 'api_key=sensitive-fixture' }),
    ),
  )
  expect(JSON.stringify(trace)).not.toContain('sensitive-fixture')
  expect(trace.find((r) => r.kind === 'switch')?.subject).toContain('原模型')
})

test('意图识别后重新分派任务时，当前步骤与后续步骤留在原轮', () => {
  const reassigned = (e: TimelineEvent) => ({ ...e, taskId: 'new' })
  const snapshot = direct(
    start,
    event(2, 'step.started', { phase: 'intent' }),
    reassigned(event(3, 'step.started', { phase: 'decision', skill: '世界时钟' })),
    reassigned(event(4, 'step.completed', { action: 'call' })),
    reassigned(event(5, 'step.started', { phase: 'intent' }, 5, 'followup')),
    reassigned(event(6, 'tool.call', call, 6, 'followup')),
    reassigned(event(7, 'device.waiting', {}, 7, 'followup')),
  )
  const rows = projectDirect(snapshot)
  expect(rows.find((e) => e.kind === 'step')?.subject).toBe('世界时钟')
  expect(rows.find((e) => e.isTool)).toMatchObject({ turn: '1', state: 'waiting', status: '等待电脑上线' })
})

test('Codex 等待审批时关联命令也显示为待处理，补充消息不分裂同一原生回合', () => {
  const rows = projectCodex({
    ...codex,
    entries: [user, { ...user, id: 'steer', title: '补充要求' }, { ...command, status: 'inProgress' }],
    approvals: [{ key: 'approval', title: '是否允许？', detail: '未展示', turnId: 'native', toolEntryId: 'native:x' }],
  })
  expect(rows.find((e) => e.isTool)).toMatchObject({ state: 'pending', turn: 'u' })
  expect(rows.filter((e) => e.kind === 'permission')).toHaveLength(1)
})

test('设备接受调用与稍晚到达的进度不能使原终态倒退，审批后核对成功保留两类决定', () => {
  const write = { callId: 'calendar', toolId: 'calendar.create' }
  const snapshot = direct(
    start,
    event(2, 'tool.call', write),
    event(3, 'permission.requested', write),
    event(4, 'permission.decided', { ...write, choice: 'once' }),
    event(5, 'write.prepared', write),
    event(6, 'write.confirmed', write),
    event(7, 'tool.attempt', write),
    event(8, 'device.accepted', { callId: 'calendar', attempt: 1 }),
    event(9, 'write.reconciling', write),
    event(10, 'write.reconciled', write),
    event(11, 'tool.result', { ...write, status: 'succeeded', code: 'OK' }),
    event(12, 'device.accepted', { callId: 'calendar', attempt: 1 }),
  )
  const trace = projectDirect(snapshot, [], [{ ...audit, ...write, event: 'write.unknown' }])
  expect(trace.filter((e) => e.kind === 'permission').map((e) => e.status)).toEqual(['仅本次', '用户已确认'])
  const tool = trace.find((e) => e.isTool)
  expect(tool).toMatchObject({ state: 'succeeded', status: '已核对结果' })
  expect(tool?.events?.some((e) => e.type === 'device.accepted')).toBe(true)
  expect(tool?.duration).toBeUndefined()
  expect(splitToolTime(tool!)).toBeUndefined()
})

test('日历查空档无重试，无计时信息时保留空缺', () => {
  const free = { callId: 'free', toolId: 'calendar.free_busy' }
  const trace = projectDirect(
    direct(
      start,
      event(2, 'tool.call', free),
      event(3, 'tool.result', { ...free, status: 'succeeded', code: 'OK', summary: '找到空档' }),
    ),
  )
  const tool = trace.find((e) => e.isTool)
  expect(tool).toMatchObject({ title: '查空档', summary: '找到空档', issue: false })
  expect(tool?.duration).toBeUndefined()
})

test('Codex 模型切换按历史名称提取，进入会话不误计为步骤', () => {
  const trace = projectCodex({
    ...codex,
    entries: [
      user,
      { id: 'switch', kind: 'notice', title: '模型切换', text: '模型已切换 · old → new', startedAtMs: 123 },
    ],
  })
  expect(trace).toMatchObject([{ kind: 'user' }, { kind: 'switch', start: 123, state: 'succeeded', isTool: false }])
  expect(trace[1]?.subject).toContain('old → new')
})

test('历史读取只用本次成功回执的文件名和字节数，不从任意工具参数推断', () => {
  const snapshot = direct(start, event(2, 'tool.call', call), event(3, 'tool.result', { ...call, status: 'succeeded' }))
  snapshot.fileReceipts = [{ callId: 'read', name: '工作记录.md', bytes: 0 }]
  expect(projectDirect(snapshot).find((r) => r.isTool)).toMatchObject({ subject: '工作记录.md', summary: '0 字节' })
  snapshot.fileReceipts = [{ callId: 'other', name: '不可见.md', bytes: 42 }]
  expect(JSON.stringify(projectDirect(snapshot))).not.toContain('不可见.md')
})

test('任务链路区分步数暂停和追问，继续后清除暂停状态，隐藏继续标识', () => {
  const snapshot = direct(start, event(2, 'task.waiting_input', { reason: 'STEP_LIMIT', used: 1, limit: 1 }, 2, ''))
  snapshot.task = {
    taskId: 'task',
    status: 'waiting_input',
    retryAvailable: false,
    mode: 'general',
    skill: null,
    stepBudget: { used: 1, limit: 1, continueId: 'private-id' },
  }
  const task = () => projectDirect(snapshot).find((e) => e.kind === 'task')
  expect(task()).toMatchObject({ state: 'waiting', status: '已达步数上限', subject: '1 / 1 步', issue: false })
  expect(JSON.stringify(task())).not.toContain('private-id')
  snapshot.task.status = 'running'
  snapshot.task.stepBudget = { used: 1, limit: 16 }
  expect(task()).toMatchObject({ state: 'running', subject: '1 / 16 步' })
  expect(task()?.code).toBeUndefined()
})

const handoff: HandoffStatus = {
  handoffId: 'h1',
  status: 'departed',
  strategy: 'summary',
  contextChars: 15,
  truncated: true,
  createdAt: 1,
  updatedAt: 2,
  from: { engine: 'direct', conversationId: 'source' },
  to: { engine: 'codex', conversationId: 'session' },
}

test('交接链路仅展示状态和摘要元数据，未知回执仍可按异常定位', () => {
  const record = Object.assign({}, handoff, {
    text: 'PRIVATE_HANDOFF',
    code: 'PRIVATE_HANDOFF',
    model: 'PRIVATE_HANDOFF',
  })
  const row = projectHandoff(record)
  expect(row).toMatchObject({ id: 'handoff:h1', kind: 'handoff', isTool: false, state: 'succeeded' })
  expect(JSON.stringify(row)).not.toContain('PRIVATE_HANDOFF')
  for (const [status, state] of [
    ['pending', 'pending'],
    ['departing', 'running'],
    ['failed', 'failed'],
    ['cancelled', 'cancelled'],
  ] as const)
    expect(projectHandoff({ ...handoff, status }).state).toBe(state)
  expect(projectHandoff({ ...handoff, status: 'departing', code: 'RESULT_UNKNOWN' })).toMatchObject({
    state: 'unknown',
    issue: true,
  })
})

test('同一交接按编号更新，直连和 Codex 中间会话区分接手和转出', () => {
  const old: HandoffStatus = { ...handoff, updatedAt: 1, status: 'pending' }
  const next: HandoffStatus = {
    ...handoff,
    handoffId: 'h2',
    from: { engine: 'codex', conversationId: 'session' },
    to: { engine: 'codex', conversationId: 'new' },
    createdAt: 3,
    updatedAt: 4,
  }
  const source = projectDirect({ ...direct(), handoffs: [handoff, old] })
  expect(source).toMatchObject([{ id: 'handoff:h1', state: 'succeeded' }])
  const middle = projectCodex({ ...codex, handoffs: [next, handoff, old] })
  expect(middle).toMatchObject([
    { id: 'handoff:h1', title: '接手对话', subject: '来自 Aria 直连', state: 'succeeded' },
    { id: 'handoff:h2', title: '交接对话', subject: '转交给 Codex', state: 'succeeded' },
  ])
  expect(middle[0]?.summary).toContain('15 字')
  expect(middle[0]?.summary).toContain('已截断')
  expect(projectCodex({ ...codex, id: 'new', handoffs: [next] })).toMatchObject([
    { id: 'handoff:h2', title: '接手对话', subject: '来自 Codex' },
  ])
})

test('不显示无权查看的关联会话，首发结果未知时提示核对', () => {
  const stale = { ...handoff, from: { engine: 'codex', conversationId: 'other' } as const }
  expect(projectCodex({ ...codex, id: 'unrelated', handoffs: [stale] })).toEqual([])
  expect(projectDirect({ ...direct(), handoffs: [handoff] }, [], [], 'another')).toEqual([])
  expect(projectHandoff({ ...handoff, targetRemoved: true }).subject).not.toContain('Codex')
  expect(projectHandoff({ ...handoff, delivery: 'unknown' }, true)).toMatchObject({ state: 'unknown', issue: true })
})

test('同一步的并发调用按各自编号显示进度，乱序结果不覆盖其它查询', () => {
  const events = [
    event(1, 'tool.call', { callId: 'a', toolId: 'files.list' }),
    event(2, 'tool.call', { callId: 'b', toolId: 'files.read' }),
    event(3, 'tool.attempt', { callId: 'a' }),
    event(4, 'tool.result', { callId: 'b', status: 'succeeded' }),
  ]
  expect(parallelReads(events)).toMatchObject({
    title: '并发查询 · 已完成 1/2 项',
    rows: [
      { id: 'a', status: '执行中' },
      { id: 'b', status: '读取成功' },
    ],
  })
  expect(
    parallelReads([...events, event(5, 'tool.result', { callId: 'a', status: 'failed', code: 'TIMEOUT' })])?.rows[0]
      ?.status,
  ).toBe('失败 · TIMEOUT')
})

test('直连消息按提交编号关联回复，同一步的重试和未采用的决定不认领用户收到的正文', () => {
  const response = { ...request, action: 'finish', requestId: 'accepted' }
  const other = { ...response, requestId: 'unused' }
  const make = (decision: Record<string, unknown>, attempts: ModelAttempt[]) => {
    const snapshot = direct(
      start,
      event(2, 'step.started', { phase: 'decision' }),
      event(3, 'step.completed', { action: 'finish', ...decision }),
      event(4, 'message.created', { role: 'assistant', messageSeq: 2 }, 4, ''),
    )
    snapshot.messages = [
      { seq: 1, time: time(1), role: 'user', content: '第一行\n实际输入' },
      { seq: 2, time: time(4), role: 'assistant', content: '实际送达' },
      { seq: 3, time: time(5), role: 'user', content: 'Authorization: Bearer trace-secret' },
    ]
    return projectDirect(snapshot, attempts)
  }
  const linked = make({ messageSeq: 2, requestId: 'accepted' }, [other, response])
  expect(linked.filter((e) => e.message)).toMatchObject([
    { kind: 'user', turn: '1', subject: '第一行', message: { text: '第一行\n实际输入' } },
    { kind: 'answer', turn: '1', refs: ['model:accepted'], message: { text: '实际送达', model: 'demo' } },
    { kind: 'user', turn: '3', message: { text: '已隐藏敏感内容' } },
  ])
  expect(JSON.stringify(linked)).not.toContain('trace-secret')
  const parents = (decision: Record<string, unknown>, attempts: ModelAttempt[]) =>
    make(decision, attempts).find((e) => e.kind === 'answer')?.refs
  expect(parents({}, [response])).toEqual(['model:accepted'])
  expect(parents({}, [response, other])).toBeUndefined()
  expect(parents({ messageSeq: 2 }, [response])).toBeUndefined()
  expect(parents({ messageSeq: 2, requestId: 'accepted' }, [{ ...response, status: 'failed' }])).toBeUndefined()
})

test('Codex 区分会话输入、补充、思考摘要与最终回复，历史模型不随当前设置改变', () => {
  const rows = projectCodex({
    ...codex,
    model: 'new',
    entries: [
      { ...user, turnModel: 'previous' },
      { ...user, id: 'supplement', text: '加一项核对' },
      { id: 'thought', turnId: 'native', kind: 'reasoning', title: '', text: '按时间核对', status: 'completed' },
      command,
      { id: 'done', turnId: 'native', kind: 'answer', title: '', text: '核对完成', status: 'completed' },
    ],
  })
  expect(rows.map((r) => r.turn)).toEqual(['u', 'u', 'u', 'u', 'u', 'u'])
  expect(rows.filter((r) => r.kind === 'native')).toMatchObject([{ subject: 'previous', isTool: false }])
  expect(rows.filter((r) => r.message)).toMatchObject([
    { kind: 'user', title: '用户输入' },
    { kind: 'user', title: '补充输入' },
    { kind: 'reasoning', message: { model: 'previous', text: '按时间核对' } },
    { kind: 'answer', message: { model: 'previous', text: '核对完成' } },
  ])
  expect(rows.filter((r) => r.isTool)).toHaveLength(1)
})

test('并行工具按采纳的模型请求关联，丢弃的提议和缺失的编号都不连线', () => {
  const snapshot = direct(
    start,
    event(2, 'step.started', { phase: 'decision' }),
    event(3, 'tool.call', { ...call, requestId: 'second' }),
    event(4, 'tool.call', { ...call, callId: 'other', requestId: 'second' }),
    event(5, 'tool.call', { ...call, callId: 'unknown', requestId: 'missing' }),
    event(6, 'tool.call', { ...call, callId: 'legacy' }),
  )
  const projected = projectDirect(snapshot, [
    { ...request, requestId: 'first' },
    { ...request, requestId: 'second' },
  ])
  expect(projected.filter((row) => row.isTool).map((r) => r.refs)).toEqual([['model:second'], ['model:second'], [], []])
})

test('计划只展示当时的完成数，未生效的替换和非零退出码不会误报成功', () => {
  const plan = event(2, 'step.completed', {
    action: 'call',
    toolId: 'project.plan',
    requestId: 'plan',
    count: 4,
    completed: 2,
    steps: ['private'],
  })
  const patch = event(3, 'step.completed', { action: 'call', toolId: 'files.patch', requestId: 'patch' }, 3, 'second')
  const tool = { toolId: 'shell.exec', callId: 'run' }
  const rows = projectDirect(
    direct(
      start,
      plan,
      patch,
      event(4, 'tool.call', tool, 4, 'third'),
      event(5, 'tool.result', { ...tool, status: 'succeeded', exitCode: 1 }, 5, 'third'),
    ),
    [
      { ...request, requestId: 'plan' },
      { ...request, requestId: 'patch', stepId: 'second' },
    ],
  )
  expect(rows.find((r) => r.toolId === 'project.plan')).toMatchObject({
    isTool: true,
    refs: ['model:plan'],
    summary: '已完成 2 / 4 步',
  })
  expect(rows.find((r) => r.toolId === 'files.patch')).toMatchObject({
    issue: true,
    state: 'failed',
    refs: ['model:patch'],
  })
  expect(rows.find((r) => r.toolId === 'shell.exec')).toMatchObject({
    issue: true,
    state: 'failed',
    status: '退出码 1',
  })
  expect(JSON.stringify(rows)).not.toContain('private')
})
