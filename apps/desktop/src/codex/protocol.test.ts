import { expect, test } from 'vitest'
import { readFile } from 'node:fs/promises'
import { approval, projectEvent, type Transcript } from './events.js'
import { verified, compatibility, decodeFrame, probeCodex } from './protocol.js'

test('只认可已验收的完整 CLI 版本，未知输出不回显', async () => {
  expect(compatibility('codex-cli 0.179.0\n').status).toBe('verified')
  expect(compatibility('codex-cli 0.99.10')).toMatchObject({
    status: 'old',
    warning: expect.stringContaining('版本过低'),
  })
  for (const text of ['codex-cli 0.179.0-beta.2', 'codex 1.0.0', 'private output']) {
    const result = compatibility(text)
    expect(result.status).toBe('unknown')
    expect(result.warning).not.toContain('private')
    expect(result.warning).toContain('重启')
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
