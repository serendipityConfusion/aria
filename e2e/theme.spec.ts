import { randomUUID } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { expect, test, type Locator } from '@playwright/test'
import { localHost } from './local-host.js'

const themes = ['glacier', 'teal', 'violet', 'night'] as const

test('主题变量引用有定义，迁移后的组件不再写死字号、圆角和颜色', () => {
  const definitions = new Set<string>()
  const references = new Map<string, string>()
  for (const path of globSync('packages/ui/**/*.css', { exclude: ['**/node_modules/**'] })) {
    const css = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, (s) => s.replace(/[^\n]/g, ' '))
    for (const match of css.matchAll(/(--[\w-]+)\s*:/g)) definitions.add(match[1]!)
    for (const match of css.matchAll(/var\(\s*(--[\w-]+)/g)) {
      const name = match[1]!
      if (!references.has(name)) references.set(name, path + ':' + css.slice(0, match.index).split('\n').length)
    }
    if (path.endsWith('/memory/personal.css') || path.endsWith('/handoff/handoff.css')) {
      expect
        .soft(css.match(/(?:font-size|border-radius):\s*[\d.]+px|font-weight:\s*550|#[\da-f]{3,8}\b/gi) ?? [], path)
        .toEqual([])
    }
  }
  expect(definitions.has('--canvas')).toBe(true)
  expect([...references].filter(([name]) => !definitions.has(name))).toEqual([])
  expect([...definitions].filter((name) => !references.has(name))).toEqual([])
})

function luminance(rgb: string) {
  const channels = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(rgb)
  if (!channels) throw Error('对比度检查需要不透明的 sRGB 颜色，收到 ' + rgb)
  const linear = (n: number) => {
    const x = n / 255
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return (
    0.2126 * linear(Number(channels[1])) + 0.7152 * linear(Number(channels[2])) + 0.0722 * linear(Number(channels[3]))
  )
}

test('四套主题普通文字达到 WCAG AA 对比度', async ({ page }) => {
  await page.addStyleTag({ path: 'packages/ui/theme.css' })
  const pairs = [
    ...['canvas', 'surface', 'sidebar', 'soft', 'hover', 'tint', 'code-surface'].flatMap((bg) =>
      ['ink', 'text', 'muted'].map((fg) => [fg, bg] as const),
    ),
    ['accent', 'surface'],
    ['accent', 'tint'],
    ['accent', 'hover'],
    ['on-accent', 'accent'],
    ['on-accent', 'accent-hover'],
  ] as const
  for (const theme of themes) {
    const colors = await page.evaluate(
      ({ theme, names }) => {
        const root = document.documentElement
        root.dataset.theme = theme
        const style = getComputedStyle(root)
        const sample = document.createElement('span')
        document.body.append(sample)
        const result: Record<string, string> = {}
        for (const name of names) {
          const value = style.getPropertyValue('--' + name)
          if (!CSS.supports('color', value)) throw Error(theme + ' 缺少有效颜色 --' + name)
          sample.style.color = value
          result[name] = getComputedStyle(sample).color
        }
        sample.remove()
        return result
      },
      { theme, names: [...new Set(pairs.flat())] },
    )
    for (const [fg, bg] of pairs) {
      const a = luminance(colors[fg]!)
      const b = luminance(colors[bg]!)
      const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
      expect.soft(contrast, theme + ' · ' + fg + ' / ' + bg).toBeGreaterThanOrEqual(4.5)
    }
  }
})

test.describe('主题视觉回归', () => {
  test.use({ viewport: { width: 375, height: 812 }, reducedMotion: 'reduce', locale: 'zh-CN' })
  for (const theme of themes)
    test(theme + ' 个人记忆、撤销和交接摘要', async ({ page }) => {
      await page.addInitScript((value) => localStorage.setItem('aria.theme', value), theme)
      const id = randomUUID()
      const text = '每周五下午整理周报，先列结论，再列待确认事项。'
      let learned = false
      const host = await localHost(page, ({ url }) => {
        if (url === 'personal/stamp' && learned) return { stamp: 'changed' }
        if (url === 'personal/state' && learned)
          return {
            stamp: 'changed',
            policy: { enabled: true, version: '1' },
            items: [{ id: 'new', kind: 'preference', version: '1', updated: 1, automatic: true, pinned: true, text }],
          }
        if (url === 'conversations') return [{ conversationId: id, title: '周报整理' }]
        if (url === 'conversations/' + id)
          return { messages: [{ role: 'user', seq: 1, content: text }], events: [], lastEventSeq: 0, task: null }
        if (url === 'conversations/' + id + '/requests') return []
        if (url === 'agent/list') return { available: true, items: [] }
        if (url === 'agent/models') return { provider: 'mock', models: [] }
        if (url === 'handoff/preview')
          return {
            revision: '1',
            recipient: '本机 Codex',
            model: 'mock',
            text,
            sections: [{ id: 'first', label: '最初请求' }],
            contextChars: text.length,
            truncated: false,
            running: false,
          }
      })
      const snapshot = async (node: Locator, name: string) => {
        await expect(node).toBeVisible()
        expect(
          await node.evaluate(
            (el) =>
              el.scrollWidth <= el.clientWidth &&
              el.getBoundingClientRect().right <= innerWidth &&
              el.getBoundingClientRect().left >= 0,
          ),
        ).toBe(true)
        // Chinese font metrics vary between operating systems. CI captures the macOS desktop client.
        if (process.platform === 'darwin')
          await expect(node).toHaveScreenshot(theme + '-' + name + '.png', { maxDiffPixelRatio: 0.005 })
      }
      try {
        await page.goto('http://localhost/?page=personal')
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
        const search = page.locator('.memory-tools label input').first()
        await search.focus()
        await page.keyboard.press('Tab')
        await page.keyboard.press('Shift+Tab')
        await expect(search).toBeFocused()
        await expect(page.locator('.memory-tools label:focus-within')).toHaveCSS('box-shadow', /2px/)
        await page.getByRole('button', { name: '新增', exact: true }).click()
        await page.getByLabel('记忆内容').fill(text)
        await snapshot(page.locator('.memory-sheet'), 'editor')
        await page.getByRole('button', { name: '保存', exact: true }).click()
        await snapshot(page.locator('.memory-saved:not(.memory-undo)'), 'saved')
        learned = true
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        await snapshot(page.locator('.memory-undo'), 'undo')
        await page.getByRole('button', { name: '收起提示' }).click()
        learned = false
        await page.goto('http://localhost/?chat=' + id)
        await page.getByRole('button', { name: '选择会话模型' }).click()
        await page.locator('[data-provider="codex:local"] button[data-model=""]').click()
        await page.getByRole('button', { name: '交接对话', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: '交接预览' })
        await dialog.locator('summary').click()
        await expect(dialog.locator('pre')).toHaveText(text)
        const soft = await page.evaluate(() => {
          const sample = document.createElement('div')
          sample.style.background = 'var(--soft)'
          document.body.append(sample)
          const color = getComputedStyle(sample).backgroundColor
          sample.remove()
          return color
        })
        await expect(dialog.locator('pre')).toHaveCSS('background-color', soft)
        await expect(dialog.getByRole('button', { name: '确认交接' })).toBeInViewport({ ratio: 1 })
        await snapshot(dialog, 'handoff')
        await page.setViewportSize({ width: 320, height: 568 })
        await expect(dialog.getByRole('button', { name: '确认交接' })).toBeInViewport({ ratio: 1 })
        expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      } finally {
        await host.close()
      }
    })
})
