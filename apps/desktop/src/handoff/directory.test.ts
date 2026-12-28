import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { owner } from '@aria/assistant-core'
import type { HandoffPreview, HandoffStatus } from '@aria/contracts'
import { Mac, root, identity } from '../codex/mac-fixture.js'
import { draftFixture } from '../draft-fixture.js'
import { openHost } from '../host.js'

test.each(['多个子目录', '不读取文件'])(
  '直连交接自动沿用%s，过期预览不能恢复旧授权，重启保留范围',
  async (mode) => {
    const data = await mkdtemp(join(tmpdir(), 'aria-transfer-folders-'))
    const seed = randomBytes(32)
    const mac = new Mac()
    const open = () => openHost(data, '../../plugins', mac.publicKey, seed, null)
    let host = await open()
    try {
      const r = host.runtime
      r.acceptDevice(mac)
      await vi.waitFor(async () => expect((await r.devices.status(owner)).device?.online).toBe(true))
      const request = <T>(url: string, body: object) =>
        host.request({ assistant: 'main', method: 'POST', url, body }) as Promise<T>
      const local = { format: 'openai' as const, contextWindow: 8192, maxOutputTokens: 1024 }
      const draft = draftFixture({
        profile: { ...local, name: '接收方', model: 'sample', apiKey: 'test', baseUrl: 'https://mock.invalid/v1' },
      })
      await request('drafts', draft)
      const { conversationId } = await r.modelSettings.select(owner, {
        id: 'local:' + randomUUID(),
        local,
        confirm: true,
        revision: (await r.modelSettings.list(owner)).revision,
        modelRouteId: r.modelFor('main').modelRouteId,
      })
      const scope = { ...owner, conversationId }
      const end = r.localModels.subscribe(scope, (notice) => {
        if (notice.cancelled) return
        const job = r.localModels.claim(scope, notice.requestId, notice.routeId)!
        const fn = JSON.stringify(job.body.tools).includes('aria_intent')
          ? { name: 'aria_intent', arguments: '{"keywords":[],"relation":"new"}' }
          : { name: 'aria_finish', arguments: '{"text":"完成"}' }
        r.localModels.deliver(scope, notice.requestId, {
          ticket: job.ticket,
          seq: 0,
          status: 200,
          stream: false,
          done: true,
          data: JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: { tool_calls: [{ type: 'function', id: 'call', function: fn }] },
              },
            ],
          }),
        })
      })
      await r.commands.submit(scope, randomUUID(), '整理项目')
      await r.idle()
      end()
      const directory = (path: string) => ({ rootId: root.id, identity, path })
      const change = {
        revision: (await r.devices.status(owner)).revision,
        forConversation: true as const,
        confirm: true as const,
      }
      await r.devices.selectDirectory(owner, { ...change, version: 0, directory: directory('旧范围') }, conversationId)
      const proposal = {
        from: { engine: 'direct', conversationId },
        strategy: 'summary',
        inline: true,
        to: { providerId: 'local:' + draft.localId, binding: 'local:' + draft.next.binding, model: 'sample' },
      }
      const preview = () => request<HandoffPreview>('handoff/preview', proposal)
      const start = (revision: string) =>
        request<HandoffStatus>('handoff/start', { ...proposal, revision, confirm: true, actionId: randomUUID() })
      const old = await preview()
      await r.devices.selectDirectory(
        owner,
        mode === '不读取文件'
          ? { revision: change.revision, confirm: true, version: 1, directory: null }
          : { ...change, version: 1, directory: directory('源码'), additional: [directory('设计')] },
        conversationId,
      )
      await expect(start(old.revision)).rejects.toThrow('STALE_REVISION')
      const next = await preview()
      expect(next.text).not.toContain('源码')
      expect(JSON.stringify(next.scope)).not.toContain(identity)
      expect(next.scope).toEqual({
        target: 'direct',
        tools: mode === '多个子目录' ? ['files.read', 'files.search'] : [],
        state: mode === '多个子目录' ? 'selected' : 'disabled',
        directories: mode === '多个子目录' ? ['源码', '设计'].map((path) => ({ alias: root.alias, path })) : [],
      })
      const status = await start(next.revision)
      expect(status.status).toBe('departed')
      const target = { ...owner, conversationId: status.to!.conversationId }
      const original = (await r.queries.snapshot(scope)).fileScope!
      if (mode === '多个子目录') expect(original.directories?.map((d) => d.path)).toEqual(['源码', '设计'])
      else expect(original.state).toBe('disabled')
      const expected = { ...original, version: 1 }
      expect((await r.queries.snapshot(target)).fileScope).toEqual(expected)
      const other = draftFixture({
        profile: { ...draft.next.profile, name: '改选接收方', baseUrl: 'https://other.invalid/v1' },
      })
      await request('drafts', other)
      const replace = {
        from: status.to,
        retarget: status.handoffId,
        strategy: 'summary',
        to: { providerId: 'local:' + other.localId, binding: 'local:' + other.next.binding, model: 'sample' },
      }
      if (mode === '多个子目录') {
        const toggle = async (enabled: boolean) => {
          await r.plugins.change(owner, { id: 'files', enabled, revision: (await r.devices.status(owner)).revision })
          await vi.waitFor(async () => expect((await r.devices.status(owner)).device?.online).toBe(true))
        }
        await toggle(false)
        const disabled = await request<HandoffPreview>('handoff/preview', replace)
        expect(disabled.scope?.tools).toEqual([])
        await toggle(true)
        await expect(
          request('handoff/start', { ...replace, revision: disabled.revision, confirm: true, actionId: randomUUID() }),
        ).rejects.toThrow('STALE_REVISION')
      }
      const { revision, scope: replacementScope } = await request<HandoffPreview>('handoff/preview', replace)
      expect(replacementScope).toEqual(next.scope)
      await request('handoff/start', { ...replace, revision, confirm: true, actionId: randomUUID() })
      const updated = await r.queries.snapshot(target)
      expect(updated.conversationModel?.id).toBe(replace.to.binding)
      expect(updated.fileScope).toEqual(expected)
      expect(mac.requests).toHaveLength(0)
      await host.close()
      host = await open()
      expect((await host.runtime.queries.snapshot(target)).fileScope).toEqual(expected)
    } finally {
      await host.close()
      await rm(data, { recursive: true, force: true })
    }
  },
  30000,
)
