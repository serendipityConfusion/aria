import { expect, test } from '@playwright/test'
import { createHmac, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { localHost } from './local-host.js'

for (const loseReply of [false, true])
  test(
    '无 CLI 的历史可删减后交给直连，确认只建空会话并保留来源草稿 · ' + (loseReply ? '丢失响应后重试' : '双击'),
    async ({ page }) => {
      let lost = false
      const host = await localHost(page, ({ url }, forward) => {
        if (loseReply && !lost && url === 'handoff/start') {
          lost = true
          return forward().then(() => {
            throw Error('LOCAL_CORE_UNAVAILABLE')
          })
        }
      })
      const id = randomUUID()
      try {
        await host.request({
          assistant: 'main',
          method: 'POST',
          url: 'drafts/import',
          body: {
            profile: {
              name: '团队入口',
              model: 'mock-chat',
              format: 'openai',
              baseUrl: 'http://127.0.0.1:5103/v1',
              apiKey: 'never-copy-this',
              contextWindow: 8192,
              maxOutputTokens: 1024,
            },
          },
        })
        if (loseReply) {
          await host.request({
            assistant: 'main',
            method: 'POST',
            url: 'personal/automatic',
            body: { enabled: true, version: null },
          })
          await host.request({
            assistant: 'main',
            method: 'POST',
            url: 'personal',
            body: { action: 'save', entry: { kind: 'preference', text: '保留固定引用', pinned: true } },
          })
        }
        await host.restart(async (dir, seed) => {
          const platform = '../packages/assistant-core/dist/platform/'
          const { createPgliteDriver } = await import(platform + 'pglite.js')
          const { protect } = await import(platform + 'sealed.js')
          const db = await createPgliteDriver(join(dir, 'postgres'))
          const history = {
            id,
            title: '已保存的工作',
            path: dir,
            identity: 'test',
            model: 'mock',
            threadId: 'native',
            lastMessageId: randomUUID(),
            revision: 2,
            status: 'completed',
            updated: 42,
            waiting: false,
            truncated: false,
            entries: [
              { id: '1', kind: 'user', text: '整理本周计划', title: '', turnId: 't' },
              { id: '2', kind: 'answer', text: '草稿已就绪', title: 'Codex', turnId: 't', status: 'completed' },
              { id: '3', kind: 'user', text: '只写中文', title: '', turnId: 'v' },
            ],
          }
          const key = createHmac('sha256', seed).update('codex-sessions').digest()
          const seal = (suffix: string) => JSON.stringify(protect(key, 'main:' + id + suffix, JSON.stringify(history)))
          await db.base.query("insert into desktop_codex values($1,'main',$2,$3)", [id, seal(':meta'), seal('')])
          await db.close()
        })
        await page.setViewportSize({ width: 360, height: 620 })
        await page.goto('http://localhost/?agent=' + id)
        const field = page.locator('.composer textarea')
        await expect(page.getByText('整理本周计划', { exact: true })).toBeVisible()
        await field.fill('留在原会话')
        await field.press('Enter')
        const open = async () => {
          await page.getByRole('button', { name: '选择会话模型' }).click()
          await page.locator('[data-model="mock-chat"]').click()
          await page.getByRole('button', { name: '交接对话', exact: true }).click()
        }
        await open()
        const dialog = page.getByRole('dialog', { name: '交接预览' })
        await expect(dialog).toContainText('现在不会发送')
        await page.keyboard.press('Escape')
        await expect(dialog).toHaveCount(0)
        await open()
        await expect(dialog).toContainText('草稿已就绪')
        await dialog.getByRole('checkbox', { name: '近期原话' }).uncheck()
        await expect(dialog).not.toContainText('草稿已就绪')
        await expect(dialog).toContainText('只写中文')
        expect(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true)
        const confirm = dialog.getByRole('button', { name: '确认交接并打开新对话' })
        await expect(confirm).toBeInViewport()
        if (loseReply) {
          await confirm.click()
          await expect(dialog.getByRole('alert')).toBeVisible()
          await confirm.click()
        } else await confirm.dblclick()
        const back = page.getByRole('button', { name: '查看原对话' })
        await expect(back).toBeVisible()
        await expect(field).toHaveValue('')
        await expect(page.getByText(/首轮暂停自动记忆/)).toBeVisible()
        if (loseReply) {
          await page.getByRole('button', { name: '本次不记', exact: true }).click()
          const details = page.getByRole('dialog', { name: '本次个人记忆' })
          await expect(details).toContainText('保留固定引用')
          const allow = details.getByRole('checkbox', { name: '允许从本条消息自动记忆' })
          await expect(allow).not.toBeChecked()
          await expect(allow).toBeDisabled()
          await details.getByRole('button', { name: '本次移除' }).click()
          await expect(details).toHaveCount(0)
          await expect(page.getByRole('button', { name: '本次不记', exact: true })).toBeVisible()
        }
        await back.click()
        await expect(field).toHaveValue('留在原会话')
        await expect(page.getByRole('button', { name: '发送给 Codex' })).toBeDisabled()
        await page.getByRole('button', { name: '打开新对话' }).click()
        await expect(back).toBeVisible()
        await page.reload()
        await expect(back).toBeVisible()
        const paths = host.calls.map((c) => c.url)
        const starts = host.calls.filter((c) => c.url === 'handoff/start')
        expect(starts).toHaveLength(loseReply ? 2 : 1)
        if (loseReply) expect(starts[1]?.body).toEqual(starts[0]?.body)
        expect(await host.request({ url: 'conversations', assistant: 'main', method: 'GET' })).toHaveLength(1)
        expect(
          paths.filter(
            (p) =>
              ['agent/create', 'agent/send', 'agent/models', 'agent/defaults', 'agent/login'].includes(p) ||
              /\/messages$/.test(p),
          ),
        ).toEqual([])
        expect(JSON.stringify(host.calls.filter((c) => c.url.startsWith('handoff/')))).not.toContain('never-copy-this')
      } finally {
        await host.close()
      }
    },
  )
