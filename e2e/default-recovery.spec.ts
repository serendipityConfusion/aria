import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { draftFixture } from '../apps/desktop/src/draft-fixture.js'
import { localHost } from './local-host.js'

const key = 'aria.model-choice.' + JSON.stringify(['mac', 'owner', '', 'main'])
for (const scenario of ['绑定变化', '原入口消失', '缺少密钥', '强度失效']) {
  test('失效默认模型保留原名称并明确重新绑定 · ' + scenario, async ({ page }) => {
    const host = await localHost(page, ({ url }) =>
      url === 'agent/list' ? { available: false, items: [] } : undefined,
    )
    try {
      const model = 'gpt-6.3-astra'
      const draft = draftFixture({
        profile: {
          name: '示例提供方',
          model,
          format: 'openai',
          baseUrl: 'https://mock.example.test/v1',
          ...(scenario === '强度失效' && { reasoning: { provider: { levels: ['low', 'high'] } } }),
          apiKey: scenario === '缺少密钥' ? '' : 'fixture-only',
          contextWindow: 8192,
          maxOutputTokens: 1024,
        },
      })
      await host.request({ url: 'drafts', method: 'POST', assistant: 'main', body: draft })
      const choice = {
        providerId: 'local:' + (scenario === '原入口消失' ? randomUUID() : draft.localId),
        model,
        binding: 'local:' + (scenario === '强度失效' ? draft.next.binding : randomUUID()),
        effort: scenario === '强度失效' ? 'max' : 'high',
      }
      await page.setViewportSize({ width: 360, height: 580 })
      await page.goto('http://localhost/')
      await page.evaluate(({ key, choice }) => localStorage.setItem(key, JSON.stringify({ version: 1, choice })), {
        key,
        choice,
      })
      await page.reload()
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      await expect(button('选择会话模型')).toContainText('默认模型不可用')
      const field = page.getByLabel('发送消息', { exact: true })
      await field.fill('保留此草稿')
      await button('重新绑定默认模型').click()
      const issue = page.locator('.default-problem')
      await expect(issue).toContainText(model)
      await expect(issue).toContainText(
        scenario === '缺少密钥'
          ? '请先补充 API Key'
          : scenario === '原入口消失'
            ? '未找到原本机入口'
            : scenario === '强度失效'
              ? '原推理强度'
              : '连接配置已变更',
      )
      const read = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key)!).choice, key)
      expect(await read()).toEqual(choice)
      if (scenario === '缺少密钥' || scenario === '原入口消失') {
        await expect(button('重新绑定')).toHaveCount(0)
        if (scenario === '缺少密钥') {
          await button('清除默认模型').click()
          expect(await read()).toBeNull()
          await expect(field).toHaveValue('保留此草稿')
          return
        }
        await page.locator('.picker-list [data-model="gpt-6.3-astra"]').click()
      }
      await expect(issue).toContainText('https://mock.example.test/v1')
      await expect(button('重新绑定')).toBeInViewport()
      await button('重新绑定').click()
      await expect(button('选择会话模型')).toContainText(model)
      await expect(button('选择会话模型')).not.toContainText('不可用')
      await expect(field).toHaveValue('保留此草稿')
      expect(await read()).toEqual({
        providerId: 'local:' + draft.localId,
        model,
        binding: 'local:' + draft.next.binding,
        ...(scenario === '绑定变化' ? { effort: 'high' } : {}),
      })
      await page.reload()
      await expect(button('选择会话模型')).toContainText(model)
      await expect(button('选择会话模型')).not.toContainText('不可用')
      expect(
        host.calls.filter((c) => c.method === 'POST' && /messages$|agent\/(send|create)|^conversations$/.test(c.url)),
      ).toEqual([])
    } finally {
      await host.close()
    }
  })
}
