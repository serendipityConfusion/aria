import type { Page } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkspaceRequest } from '../packages/contracts/index.js'

export async function localHost(
  page: Page,
  intercept?: (payload: WorkspaceRequest, forward: () => Promise<unknown>) => unknown,
) {
  const modulePath = '../apps/desktop/dist/host.js'
  const { openHost } = await import(modulePath)
  const dir = await mkdtemp(join(tmpdir(), 'aria-test-'))
  const seed = randomBytes(32)
  const open = () => openHost(dir, 'plugins', '2'.repeat(64), seed, null)
  let host = await open()
  const calls: WorkspaceRequest[] = []
  await page.exposeFunction('invokeLocal', async (_: string, { payload }: { payload: WorkspaceRequest }) => {
    if (!payload) return { error: 'INVALID_MESSAGE' }
    calls.push(payload)
    try {
      // null is a valid long-poll response. Only a missing interception falls through.
      const result = intercept?.(payload, () => host.request(payload))
      return { data: (await (result === undefined ? host.request(payload) : result)) ?? null }
    } catch (e) {
      return { error: (e as Error).message }
    }
  })
  await page.addInitScript(() => {
    Object.assign(window, {
      __ARIA_LOCAL_CORE__: true,
      __TAURI__: {
        core: {
          Channel: class {
            constructor(readonly send: (frame: unknown) => void) {}
          },
          async invoke(
            command: string,
            args: { output: { send(frame: unknown): void }; profile: unknown; body: unknown },
          ) {
            if (command === 'save_diagram') return Reflect.get(window, 'saveDiagramFixture')(args)
            if (command !== 'model_http') return Reflect.get(window, 'invokeLocal')(command, args)
            const model = Reflect.get(window, 'modelFixture')
            if (!model) throw Error('未设置原生模型测试响应')
            const reply = await model(args.profile, args.body)
            const bytes = new TextEncoder().encode(JSON.stringify(reply))
            args.output.send({ kind: 'response', status: 200, stream: false })
            args.output.send({ kind: 'data', bytes: btoa(String.fromCharCode(...bytes)) })
            args.output.send({ kind: 'end' })
          },
        },
      },
    })
  })
  await page.route('http://localhost/**', (route) => {
    const path = new URL(route.request().url()).pathname
    return route.fulfill({
      path: join('apps/desktop/frontend/dist', path === '/' ? 'index.html' : path.replace(/^\/assistant\//, '')),
    })
  })
  return {
    calls,
    request: (input: WorkspaceRequest) => host.request(input),
    async restart(seedHistory?: (dir: string, seed: Buffer) => Promise<void>) {
      await host.close()
      await seedHistory?.(dir, seed)
      host = await open()
    },
    async close() {
      await page.close()
      await host.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}
