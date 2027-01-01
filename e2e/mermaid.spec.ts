import { expect, test, type Page } from '@playwright/test'
import { localHost } from './local-host.js'

const path = 'conversations/diagram'
const flow = 'flowchart LR\n A[规划] --> B{人工验收}\n B -->|通过| C[发布]\n B -->|退回| A'
const sequence = 'sequenceDiagram\n 用户->>助手: 提交任务\n 助手-->>用户: 请验收'
const block = (src: string, language = 'mermaid') => '```' + language + '\n' + src + '\n```'
function messages(text: string) {
  const messages = ['请画图', text].map((content, i) => ({
    content,
    seq: i + 1,
    role: i ? 'assistant' : 'user',
    time: new Date(i).toISOString(),
  }))
  return {
    messages,
    events: messages.map((m) => ({
      seq: m.seq,
      type: 'message.created',
      time: m.time,
      data: { role: m.role, messageSeq: m.seq },
    })),
    lastEventSeq: 2,
    task: null,
  }
}
async function open(page: Page, text: string) {
  const host = await localHost(page, async ({ url }, forward) => {
    if (url === path) return messages(text)
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === path + '/poll') {
      await new Promise((resolve) => setTimeout(resolve, 350))
      return { page: [], notices: [], preview: null, mark: 'idle' }
    }
    return forward()
  })
  await page.route('http://localhost/?chat=diagram', (route) =>
    route.fulfill({
      path: 'apps/desktop/frontend/dist/index.html',
      headers: {
        'Content-Security-Policy':
          "default-src 'self'; img-src 'self' data:; style-src 'self'; frame-src 'none'; object-src 'none'",
      },
    }),
  )
  await page.goto('http://localhost/?chat=diagram')
  return host
}

test('Mermaid · 本机严格 CSP 下离线渲染、查看源码、复制、缩放与导出', async ({ page }) => {
  const exports: { format: string; data: string }[] = []
  const external: string[] = []
  page.on('request', (request) => {
    if (/^https?:/.test(request.url()) && !request.url().startsWith('http://localhost/')) external.push(request.url())
  })
  await page.exposeFunction('saveDiagramFixture', (file: { format: string; data: string }) => {
    exports.push(file)
    return true
  })
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: (s: string) => Reflect.set(window, 'copied', s) },
    }),
  )
  const host = await open(page, [block(flow, 'Mermaid'), block(sequence), block('const x = 1', 'ts')].join('\n\n'))
  try {
    const diagrams = page.locator('.diagram')
    const first = diagrams.first()
    const button = (name: string) => first.getByRole('button', { name, exact: true })
    await expect(page.locator('.diagram-preview img')).toHaveCount(2, { timeout: 10000 })
    await expect(page.locator('.code-block code')).toHaveText('const x = 1')
    await expect(page.locator('.diagram-measure')).toHaveCount(0)
    await first.screenshot({ path: test.info().outputPath('mermaid-flow.png') })
    await diagrams.nth(1).screenshot({ path: test.info().outputPath('mermaid-sequence.png') })
    await button('复制图表源码').click()
    expect(await page.evaluate(() => Reflect.get(window, 'copied'))).toBe(flow)
    await button('源码').click()
    await expect(first.locator('code')).toHaveText(flow)
    await button('图表').click()
    await button('导出 SVG').click()
    await expect.poll(() => exports.length).toBe(1)
    expect(exports[0]!.format).toBe('svg')
    const svg = Buffer.from(exports[0]!.data, 'base64').toString()
    expect(svg).toContain('人工验收')
    expect(svg).toContain('marker-end')
    expect(svg).not.toMatch(/<(?:script|style|foreignObject|iframe|image|a)\b|\shref=|\son\w+=/i)
    await test.info().attach('diagram.svg', { body: svg, contentType: 'image/svg+xml' })
    await button('导出 PNG').click()
    await expect.poll(() => exports.length).toBe(2)
    const png = Buffer.from(exports[1]!.data, 'base64')
    expect(png.subarray(1, 4).toString()).toBe('PNG')
    expect(png.readUInt32BE(16)).toBeGreaterThan(100)
    await test.info().attach('diagram.png', { body: png, contentType: 'image/png' })
    await button('查看大图').click()
    const dialog = page.getByRole('dialog', { name: 'Mermaid 图表预览' })
    const width = () => dialog.locator('img').evaluate((el) => el.clientWidth)
    const original = await width()
    await dialog.getByRole('button', { name: '放大', exact: true }).click()
    await expect.poll(width).toBeGreaterThan(original)
    for (let step = 0; step < 3; step++) await dialog.getByRole('button', { name: '放大', exact: true }).click()
    const pane = dialog.locator('.diagram-pane')
    const rect = (await pane.boundingBox())!
    const x = rect.x + rect.width / 2,
      y = rect.y + rect.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x - 80, y)
    await page.mouse.up()
    await expect.poll(() => pane.evaluate((el) => el.scrollLeft)).toBeGreaterThan(50)
    await dialog.getByText('适应窗口').click()
    await expect.poll(width).toBe(original)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await page.getByRole('button', { name: '外观', exact: true }).click()
    await page.getByText('深海夜色').click()
    await page.getByRole('button', { name: '完成', exact: true }).click()
    await expect
      .poll(async () =>
        Buffer.from((await first.locator('img').getAttribute('src'))!.split(',')[1]!, 'base64').toString(),
      )
      .toContain('#131f31')
    await page.setViewportSize({ width: 360, height: 700 })
    await first.screenshot({ path: test.info().outputPath('mermaid-night.png') })
    expect(await first.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(external).toEqual([])
  } finally {
    await host.close()
  }
})

test('Mermaid · 错误和不可信内容保留原文，不加载外部资源', async ({ page }) => {
  const bad = [
    'flowchart LR\n A[',
    '%%{init: {"securityLevel":"loose"}}%%\ngraph TD\nA-->B',
    'graph LR\n A-->B\n click A "https://blocked.invalid/"',
    'graph TD\n A["<img src=//blocked.invalid/image>"]',
    '---\nconfig:\n  theme: dark\n---\nflowchart TD\nA-->B',
    'graph TD\n A-->B\n style A fill:url(//blocked.invalid/a)',
  ]
  const requests: string[] = []
  await page.route('**/blocked.invalid/**', (route) => {
    requests.push(route.request().url())
    return route.abort()
  })
  const host = await open(page, [...bad, flow].map((s) => block(s)).join('\n\n'))
  try {
    await expect(page.locator('.diagram-preview')).toHaveCount(1)
    await expect(page.locator('.diagram pre code')).toHaveText(bad)
    await expect(page.locator('.diagram-measure')).toHaveCount(0)
    expect(requests).toEqual([])
  } finally {
    await host.close()
  }
})

test('Mermaid · 流式草稿保持纯代码，完成后再加载渲染器', async ({ page }) => {
  const loaded: string[] = []
  page.on('request', (r) => {
    if (/assets\/(?:render-|mermaid-)/.test(r.url())) loaded.push(r.url())
  })
  const full = messages(block(flow))
  const resume = Promise.withResolvers<void>()
  let finished = false,
    polls = 0
  const host = await localHost(page, async ({ url }, forward) => {
    if (url === path)
      return finished
        ? full
        : {
            ...full,
            messages: full.messages.slice(0, 1),
            events: full.events.slice(0, 1),
            lastEventSeq: 1,
            task: { taskId: 't', stepId: 's', status: 'running', retryAvailable: false, mode: 'general', skill: null },
          }
    if (url === path + '/requests' || url === path + '/audit') return []
    if (url === path + '/poll') {
      if (!polls++)
        return {
          page: [],
          notices: [],
          preview: { taskId: 't', stepId: 's', messageSeq: 1, text: block(flow) },
          mark: 'draft',
        }
      if (!finished) {
        await resume.promise
        finished = true
        return { page: full.events.slice(1), notices: [], preview: null, mark: 'done' }
      }
      await new Promise((resolve) => setTimeout(resolve, 350))
      return { page: [], notices: [], preview: null, mark: 'done' }
    }
    return forward()
  })
  try {
    await page.goto('http://localhost/?chat=diagram')
    await expect(page.locator('.answer.streaming pre')).toContainText('人工验收')
    await expect(page.locator('.diagram')).toHaveCount(0)
    expect(loaded).toEqual([])
    resume.resolve()
    await expect(page.locator('.diagram-preview img')).toBeVisible()
    expect(loaded.length).toBeGreaterThan(0)
  } finally {
    resume.resolve()
    await host.close()
  }
})

test('Mermaid · 常见静态图保留标签', async ({ page }) => {
  const charts = [
    ['stateDiagram-v2\n [*] --> 等待\n 等待 --> 结束\n 结束 --> [*]', '等待'],
    ['classDiagram\n Animal <|-- Duck\n Animal : +String name', 'Animal'],
    ['erDiagram\n CUSTOMER ||--o{ ORDER : places', 'CUSTOMER'],
    ['pie title 总数\n "已完成" : 4\n "进行中" : 2', '已完成'],
    ['gantt\n title 交付\n dateFormat YYYY-MM-DD\n section 方案\n 起草 :a1, 2026-01-01, 2d', '起草'],
    ['mindmap\n  root((发布))\n    准备\n    执行', '准备'],
  ] as const
  const host = await open(page, charts.map(([src]) => block(src)).join('\n\n'))
  try {
    await expect(page.getByText('正在绘制图表…')).toHaveCount(0, { timeout: 12000 })
    await expect(page.locator('.diagram')).toHaveCount(charts.length)
    for (const [index, [, label]] of charts.entries()) {
      const diagram = page.locator('.diagram').nth(index)
      await expect(diagram.getByText('正在绘制图表…')).toHaveCount(0, { timeout: 12000 })
      await diagram.screenshot({ path: test.info().outputPath('chart-' + index + '.png') })
      const data = await diagram.locator('img').evaluateAll((images) => images[0]?.getAttribute('src'))
      const svg = Buffer.from(data?.split(',')[1] ?? '', 'base64').toString()
      expect.soft(svg).toContain(label)
      if (label === '已完成') {
        const colors = await diagram.locator('img').evaluate((image: HTMLImageElement) => {
          const doc = new DOMParser().parseFromString(atob(image.src.split(',')[1]!), 'image/svg+xml')
          return Array.from(doc.querySelectorAll('.legend rect'), (node) => node.getAttribute('fill'))
        })
        expect(new Set(colors).size).toBe(2)
      }
    }
  } finally {
    await host.close()
  }
})

test('Mermaid · 大图双指捏合以指针为中心，双指滑动平移，关闭后释放手势', async ({ page }) => {
  await page.setViewportSize({ width: 680, height: 460 })
  const host = await open(page, block(flow))
  try {
    const preview = page.getByRole('button', { name: '查看大图' })
    await preview.click()
    const viewer = page.getByRole('dialog', { name: 'Mermaid 图表预览' })
    const pane = viewer.locator('.diagram-pane')
    const scale = viewer.locator('.diagram-scale')
    const box = (await pane.boundingBox())!
    const point = { clientX: Math.floor(box.x + box.width * 0.6), clientY: Math.floor(box.y + box.height * 0.55) }
    const wheel = (deltaY: number, ctrlKey = true) =>
      pane.evaluate(
        (el, opts) => !el.dispatchEvent(new WheelEvent('wheel', { ...opts, bubbles: true, cancelable: true })),
        { deltaY, ctrlKey, ...point },
      )
    const gesture = (name: string, scale = 1) =>
      pane.evaluate(
        (el, { name, ...opts }) =>
          !el.dispatchEvent(Object.assign(new Event(name, { bubbles: true, cancelable: true }), opts)),
        { name, scale, ...point },
      )
    const atPointer = () =>
      viewer.locator('img').evaluate((el, p) => {
        const { x, y, width, height } = el.getBoundingClientRect()
        return [(p.clientX - x) / width, (p.clientY - y) / height] as const
      }, point)
    await expect(scale).toHaveText('100%')
    expect(await gesture('gesturestart')).toBe(true)
    expect(await gesture('gesturechange', 2)).toBe(true)
    await expect(scale).toHaveText('200%')
    expect(await wheel(-10)).toBe(true)
    await expect(scale).toHaveText('200%')
    expect(await gesture('gesturechange', 6)).toBe(true)
    expect(await gesture('gestureend')).toBe(true)
    await expect(scale).toHaveText('600%')
    const before = await atPointer()
    expect(await wheel(-40)).toBe(true)
    await expect(scale).toHaveText('895%')
    const after = await atPointer()
    expect(after[0]).toBeCloseTo(before[0], 2)
    expect(after[1]).toBeCloseTo(before[1], 2)
    expect(await wheel(40)).toBe(true)
    await expect(scale).toHaveText('600%')
    expect(await wheel(120, false)).toBe(false)
    await page.mouse.move(point.clientX, point.clientY)
    const offset = await pane.evaluate((el) => el.scrollLeft)
    await page.mouse.wheel(70, 20)
    await expect.poll(() => pane.evaluate((el) => el.scrollLeft)).toBeGreaterThan(offset + 30)
    await expect(scale).toHaveText('600%')
    await wheel(-1000)
    await expect(scale).toHaveText('1600%')
    await expect(viewer.getByRole('button', { name: '放大', exact: true })).toBeDisabled()
    await wheel(1000)
    await expect(scale).toHaveText('50%')
    await viewer.getByText('适应窗口').click()
    await expect(scale).toHaveText('100%')
    await expect.poll(() => pane.evaluate((el) => el.scrollLeft + el.scrollTop)).toBe(0)
    await page.setViewportSize({ width: 360, height: 620 })
    expect(await viewer.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await viewer.getByRole('button', { name: '关闭图表' }).click()
    await expect(viewer).toHaveCount(0)
    expect(
      await preview.evaluate((el) =>
        el.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -5, cancelable: true, bubbles: true })),
      ),
    ).toBe(true)
  } finally {
    await host.close()
  }
})
