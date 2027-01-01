import { draftFixture } from '../draft-fixture.js'
import { test, expect, vi } from 'vitest'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { Database } from '@aria/assistant-core/platform/db'
import { createPgliteDriver } from '@aria/assistant-core/platform/pglite'
import { protect } from '@aria/assistant-core/platform/sealed'
import type { ChatSnapshot, HandoffPreview, HandoffStatus } from '@aria/contracts'
import { openHost } from '../host.js'
import { Session } from '../codex/session.js'

test('无 CLI 从停用网关历史交接，确认不发送、重启首发、拒绝不确定回执和接收方变化', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-transfer-'))
  const seed = randomBytes(32)
  const open = () => openHost(dir, '../../plugins', '1'.repeat(64), seed, null)
  let host = await open()
  const request = (url: string, body?: unknown, assistant = 'main', modelRouteId?: string) =>
    host.request({ url, assistant, method: body ? 'POST' : 'GET', body, ...(modelRouteId && { modelRouteId }) })
  const id = randomUUID(),
    unknown = randomUUID()
  try {
    await request(
      'drafts',
      draftFixture({
        profile: {
          format: 'openai',
          model: 'sample',
          reasoning: { provider: { levels: ['high'] } },
          baseUrl: 'http://127.0.0.1:5103/v1',
          apiKey: 'private-placeholder',
          name: '工作',
          contextWindow: 8192,
          maxOutputTokens: 1024,
        },
      }),
    )
    const [draft] = (await request('drafts')) as {
      localId: string
      binding: string
      version: string
      profile: { baseUrl: string }
    }[]
    await host.close()
    const db = new Database(await createPgliteDriver(join(dir, 'postgres')))
    const key = createHmac('sha256', seed).update('codex-sessions').digest()
    for (const source of [id, unknown]) {
      const state = {
        id: source,
        title: '历史',
        path: dir,
        identity: 'mock',
        model: 'test',
        ...(source === id && {
          threadId: 'legacy',
          settings: {
            model: 'test',
            effort: '',
            disabled: [],
            gateway: {
              id: 'old',
              name: '原网关',
              baseUrl: 'https://retired.invalid',
              model: 'test',
              effort: '',
              format: 'openai',
            },
          },
        }),
        revision: 3,
        status: 'completed',
        updated: 42,
        waiting: source === unknown,
        truncated: false,
        entries: [
          { id: 'u', kind: 'user', text: '交接测试原话', title: '', turnId: 't' },
          { id: 'a', kind: 'answer', text: '完成整理', title: '', turnId: 't', status: 'completed' },
        ],
      }
      const seal = (suffix: string) => JSON.stringify(protect(key, 'main:' + source + suffix, JSON.stringify(state)))
      await db.sql().query("insert into desktop_codex values($1,'main',$2,$3)", [source, seal(':meta'), seal('')])
    }
    await db.close()
    host = await open()
    const proposal = {
      from: { engine: 'codex', conversationId: id },
      to: { providerId: 'local:' + draft!.localId, binding: 'local:' + draft!.binding, model: 'sample' },
      strategy: 'summary',
      inline: true,
    }
    await expect(request('handoff/preview', { ...proposal, text: 'forged' })).rejects.toThrow('INVALID_MESSAGE')
    await expect(
      request('handoff/preview', { ...proposal, from: { ...proposal.from, conversationId: unknown } }),
    ).rejects.toThrow('HANDOFF_BLOCKED')
    await expect(
      request('handoff/preview', { ...proposal, to: { ...proposal.to, providerId: 'codex:local' } }),
    ).rejects.toThrow('HANDOFF_RECIPIENT')
    await expect(request('handoff/preview', { ...proposal, to: { ...proposal.to, model: 'other' } })).rejects.toThrow(
      'HANDOFF_RECIPIENT',
    )
    await expect(request('handoff/status?id=' + id + '&id=' + id)).rejects.toThrow('INVALID_MESSAGE')
    await expect(request('handoff/preview', proposal, 'life')).rejects.toThrow('NOT_FOUND')
    const oldPreview = (await request('handoff/preview', proposal)) as HandoffPreview
    await request('agent/history', { id, change: { title: '更名后的来源' } })
    await expect(
      request('handoff/start', { ...proposal, actionId: randomUUID(), confirm: true, revision: oldPreview.revision }),
    ).rejects.toThrow('STALE_REVISION')
    const preview = (await request('handoff/preview', proposal)) as HandoffPreview
    expect(preview.text).toContain('交接测试原话')
    expect(JSON.stringify(preview)).not.toContain('private-placeholder')
    const input = { ...proposal, actionId: randomUUID(), revision: preview.revision, confirm: true }
    await expect(request('handoff/start', input, 'life')).rejects.toThrow('STALE_REVISION')
    const status = (await request('handoff/start', input)) as HandoffStatus
    expect(status.status).toBe('departed')
    expect(status.inline).toBe(true)
    await expect(request('agent/configure', { id })).rejects.toThrow('HANDOFF_LOCKED')
    // Server lists have Array.prototype.entries but are not conversation snapshots.
    const servers = vi.spyOn(Session.prototype, 'servers').mockResolvedValueOnce([])
    try {
      await expect(request('agent/servers', { id })).rejects.toThrow('CODEX_GATEWAY_RETIRED')
      expect(await request('agent/servers', { id: unknown })).toEqual([])
    } finally {
      servers.mockRestore()
    }
    const path = 'conversations/' + status.to!.conversationId
    await host.close()
    host = await open()
    expect(await request('handoff/start', input)).toEqual(status)
    expect(await request('conversations')).toMatchObject([{ title: '更名后的来源' }])
    const target = (await request(path)) as ChatSnapshot
    expect(target.messages).toEqual([])
    expect(target.handoffs?.[0]?.awaitingMessage).toBe(true)
    expect(target.conversationModel?.id).toBe(proposal.to.binding)
    const route = target.conversationModel!.modelRouteId
    await request(path + '/messages', { clientMessageId: randomUUID(), text: '/stop' }, 'main', route)
    expect(((await request(path)) as ChatSnapshot).handoffs?.[0]?.awaitingMessage).toBe(true)
    const send = () => request(path + '/messages', { clientMessageId: randomUUID(), text: '接着写' }, 'main', route)
    const edited = randomUUID()
    await request('drafts', {
      localId: draft!.localId,
      expected: draft!.version,
      next: { ...draft, version: edited, profile: { ...draft!.profile, baseUrl: 'http://127.0.0.1:5104/v1' } },
    })
    await expect(send()).rejects.toThrow('STALE_REVISION')
    expect(((await request(path)) as ChatSnapshot).messages).toEqual([])
    await request('drafts', { localId: draft!.localId, expected: edited, next: draft })
    await expect(request(path + '/model', {})).rejects.toThrow('HANDOFF_LOCKED')
    const replacement = {
      from: status.to,
      retarget: status.handoffId,
      to: { ...proposal.to, effort: 'high' },
      strategy: 'summary',
    }
    await expect(request('handoff/preview', { ...replacement, omit: ['quotes'] })).rejects.toThrow('INVALID_MESSAGE')
    await expect(request('handoff/preview', { ...replacement, from: proposal.from })).rejects.toThrow('HANDOFF_LOCKED')
    await expect(
      request('handoff/preview', { ...replacement, to: { ...replacement.to, effort: 'ultra' } }),
    ).rejects.toThrow('HANDOFF_RECIPIENT')
    await expect(
      request('handoff/preview', { ...replacement, to: { ...replacement.to, effort: 'low' } }),
    ).rejects.toThrow('HANDOFF_RECIPIENT')
    await expect(
      request('handoff/preview', { ...replacement, to: { providerId: 'codex:local', model: '' } }),
    ).rejects.toThrow('HANDOFF_RECIPIENT')
    const change = async () => ({
      ...replacement,
      confirm: true,
      actionId: randomUUID(),
      revision: ((await request('handoff/preview', replacement)) as HandoffPreview).revision,
    })
    const first = await change()
    const stale = await change()
    const updated = await request('handoff/start', first)
    expect(updated).toMatchObject({ effort: 'high', handoffId: status.handoffId, to: status.to })
    expect(await request('handoff/start', input)).toEqual(updated)
    await expect(request('handoff/start', stale)).rejects.toThrow('STALE_REVISION')
    await expect(request('handoff/start', { ...first, to: proposal.to })).rejects.toThrow('ID_REUSED')
    await host.close()
    host = await open()
    expect(await request('handoff/start', first)).toEqual(updated)
    const scope = { userId: 'owner', assistantId: 'main', conversationId: status.to!.conversationId }
    const broker = host.runtime.localModels
    const payloads: string[] = []
    const claims: (string | undefined)[] = []
    const mockModel = () =>
      broker.subscribe(scope, async (notice) => {
        if (notice.cancelled) return
        const jobPath = 'conversations/' + scope.conversationId + '/local/' + notice.requestId
        const job = (await request(jobPath + '/claim', { routeId: notice.routeId })) as {
          ticket: string
          body: Record<string, unknown>
          draftVersion?: string
        }
        claims.push(job.draftVersion)
        payloads.push(JSON.stringify(job.body))
        const intent = JSON.stringify(job.body.tools).includes('aria_intent')
        const fn = intent
          ? { name: 'aria_intent', arguments: JSON.stringify({ keywords: [], relation: 'new' }) }
          : { name: 'aria_finish', arguments: JSON.stringify({ text: '已收到' }) }
        const data = JSON.stringify({
          choices: [
            { message: { tool_calls: [{ type: 'function', id: 'call', function: fn }] }, finish_reason: 'tool_calls' },
          ],
        })
        await request(jobPath + '/result', {
          ticket: job.ticket,
          seq: 0,
          data,
          done: true,
          status: 200,
          stream: false,
        })
      })
    const unsubscribe = mockModel()
    const { policy } = (await request('personal/automatic', { enabled: true, version: null })) as {
      policy: { version: string }
    }
    const [ref] = (await request('personal', {
      action: 'save',
      entry: { kind: 'profile', text: '仅本次个人资料', pinned: false },
    })) as { id: string; version: string }[]
    const message = {
      clientMessageId: randomUUID(),
      text: '我习惯先看结论',
      personal: { automatic: policy.version, items: [{ id: ref!.id, version: ref!.version }] },
    }
    await expect(
      request(path + '/messages', { ...message, personal: [{ id: ref!.id, version: randomUUID() }] }, 'main', route),
    ).rejects.toThrow('PERSONAL_CHANGED')
    expect(((await request(path)) as ChatSnapshot).handoffs?.[0]?.awaitingMessage).toBe(true)
    await request(path + '/messages', message, 'main', route)
    await request(path + '/messages', message, 'main', route)
    const waitForAnswers = async (n: number) =>
      vi.waitFor(
        async () => {
          const snap = (await request(path)) as ChatSnapshot
          expect(snap.task?.status).toBe('completed')
          expect(snap.messages.filter((m) => m.role === 'assistant')).toHaveLength(n)
          expect(JSON.stringify(snap)).not.toContain('交接测试原话')
        },
        { timeout: 8000, interval: 100 },
      )
    await waitForAnswers(1)
    expect(
      ((await request(path)) as ChatSnapshot).handoffs?.[0]?.audit?.filter((e) => e.event === 'accepted'),
    ).toHaveLength(1)
    expect(payloads.length).toBeGreaterThanOrEqual(2)
    expect(claims.splice(0)).toEqual(payloads.map(() => draft!.version))
    for (const raw of payloads) {
      expect(JSON.parse(raw).reasoning_effort).toBe('high')
      expect(raw.split('交接测试原话')).toHaveLength(2)
      expect(raw).toContain('仅本次个人资料')
      expect(raw).not.toContain('<!--aria-')
    }
    expect(((await request(path)) as ChatSnapshot).handoffs?.[0]?.effort).toBeUndefined()
    await expect(request('handoff/preview', replacement)).rejects.toThrow('HANDOFF_LOCKED')
    payloads.length = 0
    await request(
      path + '/messages',
      { clientMessageId: randomUUID(), text: '我喜欢简短回复', personal: { automatic: policy.version, items: [] } },
      'main',
      route,
    )
    await waitForAnswers(2)
    expect(claims.splice(0)).toEqual(payloads.map(() => undefined))
    expect(payloads.join('')).not.toContain('reasoning_effort')
    expect(payloads.join('')).not.toContain('交接测试原话')
    expect(payloads.join('')).not.toContain('仅本次个人资料')
    expect(payloads.join('')).toContain('<!--aria-')
    unsubscribe()
    await host.request({ method: 'DELETE', assistant: 'main', url: path })
    expect(await request('handoff/status?id=' + status.handoffId)).toMatchObject({ targetRemoved: true })
    await expect(request('agent/send', { id })).rejects.toThrow('HANDOFF_LOCKED')
    const panel = (await request('plugins')) as { revision: number }
    await request('plugins', { id: 'aria-memory', enabled: false, revision: panel.revision })
    const next = (await request('handoff/preview', proposal)) as HandoffPreview
    const again = (await request('handoff/start', {
      ...input,
      revision: next.revision,
      actionId: randomUUID(),
    })) as HandoffStatus
    expect(again.to?.conversationId).not.toBe(status.to!.conversationId)
    scope.conversationId = again.to!.conversationId
    const path2 = 'conversations/' + scope.conversationId
    payloads.length = 0
    const stop = mockModel()
    const route2 = ((await request(path2)) as ChatSnapshot).conversationModel!.modelRouteId
    await request(path2 + '/messages', { clientMessageId: randomUUID(), text: '请接着写' }, 'main', route2)
    await vi.waitFor(async () => expect(((await request(path2)) as ChatSnapshot).task?.status).toBe('completed'), {
      timeout: 8000,
    })
    expect(payloads.join('')).toContain('交接测试原话')
    stop()
    const old = (await request('agent/poll', { id, revision: -1 })) as { revision: number }
    await request('agent/remove', { id, revision: old.revision, confirm: true })
    const orphan = (await request('handoff/status?id=' + again.handoffId)) as HandoffStatus
    expect(orphan.from).toBeUndefined()
    expect(orphan.to).toEqual(again.to)
  } finally {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 60000)
