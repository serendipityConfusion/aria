import { expect, test } from 'vitest'
import { readFile } from 'node:fs/promises'
import { approval, projectEvent, type Transcript } from './events.js'
import { verified, compatibility, decodeFrame, probeCodex } from './protocol.js'

test('只认可已验收的完整 CLI 版本，未知输出不回显', async () => {
  expect(compatibility('codex-cli 0.179.0\n').status).toBe('verified')
  expect(compatibility('codex-cli 0.99.10')).toMatchObject({
    status: 'old',
    warning: expect.stringContaining('尚未验证'),
  })
  for (const text of ['codex-cli 0.179.0-beta.2', 'codex 0.179.1', 'codex 1.0.0', 'private output']) {
    const result = compatibility(text)
    expect(result.status).toBe('unknown')
    expect(result.warning).not.toContain('private')
    expect(result.warning).not.toMatch(/请安装|已暂停|重启/)
  }
  expect((await probeCodex({ binary: '/missing', home: '/', codexHome: '/' })).status).toBe('unknown')
})
test('区分响应、通知、服务端请求和损坏的帧', () => {
  expect(decodeFrame('{"method":"initialized"}')).toEqual({ method: 'initialized', params: {} })
  expect(decodeFrame('{"id":"r","method":"ask","params":{"key":1}}')).toMatchObject({ id: 'r' })
  expect(decodeFrame('{"id":1,"result":null}')).toEqual({ id: 1, result: null })
  for (const line of ['null', '[]', '{"id":1}', '{"method":"bad","params":1}'])
    expect(() => decodeFrame(line)).toThrow()
})

test.each(verified)('Codex CLI %s 的回合、增量、审批与最终回复契约', async (version) => {
  const frames = (await readFile(new URL('./fixtures/' + version + '.jsonl', import.meta.url), 'utf8'))
    .trim()
    .split('\n')
    .map(decodeFrame)
  const transcript: Transcript = { entries: [], truncated: false }
  expect(frames[0]).toMatchObject({ id: 1, result: { userAgent: 'codex-cli/' + version } })
  expect(frames[1]).toMatchObject({ method: 'turn/started', params: { turn: { id: 'turn' } } })
  expect(frames.at(-1)).toMatchObject({
    method: 'turn/completed',
    params: { turn: { id: 'turn', status: 'completed' } },
  })
  let decisions = 0
  for (const frame of frames) {
    if (!('method' in frame)) continue
    if (frame.id !== undefined) {
      const pending = approval(frame, transcript)
      expect(pending?.view.detail).toContain('report.md')
      expect(pending?.reply(false, null)).toEqual({ decision: 'decline' })
      decisions++
    } else projectEvent(transcript, frame.method, frame.params)
  }
  expect(decisions).toBe(1)
  expect(transcript.entries.map((e) => [e.kind, e.text])).toEqual([
    ['commentary', '正在检查'],
    ['file', 'add report.md\n+ OK'],
    ['answer', '最终答复'],
  ])
})

test('执行条目保留原生回合和已上报的零耗时，迟到增量不能覆盖终态', () => {
  const view: Transcript = { entries: [], truncated: false }
  const params = { turnId: 't', item: { id: 'c', type: 'commandExecution', command: 'pwd' } }
  projectEvent(view, 'item/started', params)
  projectEvent(view, 'item/commandExecution/outputDelta', { turnId: 't', itemId: 'c', delta: 'progress' })
  projectEvent(view, 'item/completed', {
    ...params,
    item: { ...params.item, exitCode: 0, durationMs: 0, aggregatedOutput: 'done' },
  })
  projectEvent(view, 'item/commandExecution/outputDelta', { turnId: 't', itemId: 'c', delta: 'late' })
  expect(view.entries).toMatchObject([{ turnId: 't', text: 'done', durationMs: 0, status: '退出码 0' }])
  projectEvent(view, 'item/completed', { ...params, item: { ...params.item, id: 'legacy', exitCode: 1 } })
  expect(view.entries[1]?.durationMs).toBeUndefined()
})

test('仅有单项耗时的回执不补造开始时间，重复回执保留已知计时', () => {
  const view: Transcript = { entries: [], truncated: false }
  const item = { id: 'c', type: 'commandExecution', command: 'pwd', exitCode: 0 }
  projectEvent(view, 'item/completed', { turnId: 't', item: { ...item, durationMs: 123 } })
  expect(view.entries[0]?.startedAtMs).toBeUndefined()
  projectEvent(view, 'item/completed', { turnId: 't', item })
  expect(view.entries[0]?.durationMs).toBe(123)
})

test('轨迹只保存公开思考摘要，合并分片和最终回执，不读取原始内容、签名或加密块', () => {
  const view: Transcript = { entries: [], truncated: false }
  const delta = (itemId: string, delta: string, summaryIndex = 0) =>
    projectEvent(view, 'item/reasoning/summaryTextDelta', { turnId: 't', itemId, delta, summaryIndex })
  const finish = (id: string, summary: string[]) =>
    projectEvent(view, 'item/completed', {
      turnId: 't',
      item: {
        type: 'reasoning',
        id,
        summary,
        content: ['private'],
        rawContent: ['private'],
        encryptedContent: 'private',
      },
    })
  projectEvent(view, 'item/reasoning/textDelta', { turnId: 't', itemId: 'secret', delta: 'private' })
  finish('secret', [])
  delta('a', '未定稿')
  delta('b', '片')
  delta('b', '段')
  delta('b', '第二段', 1)
  expect(view.entries).toHaveLength(0)
  finish('a', ['公开摘要', '后半段'])
  finish('a', ['公开摘要', '后半段'])
  finish('b', [])
  delta('a', '晚到内容')
  delta('c', 'API_')
  delta('c', 'KEY=private')
  finish('c', [])
  expect(view.entries).toMatchObject([
    { kind: 'reasoning', text: '公开摘要\n\n后半段', turnId: 't' },
    { kind: 'reasoning', text: '片段\n\n第二段' },
    { kind: 'reasoning', text: '已隐藏敏感内容' },
  ])
  expect(JSON.stringify(view)).not.toContain('private')
})
