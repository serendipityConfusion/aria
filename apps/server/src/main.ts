import { createHmac } from 'node:crypto'
import { fingerprint } from '@aria/assistant-core/platform/hash'
import { existsSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:net'
import 'reflect-metadata'
import { fileURLToPath } from 'node:url'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { loadReceiptKey, loadModelKey } from '@aria/assistant-core/platform/sealed'
import { Database } from '@aria/assistant-core/platform/db'
import { createPgDriver } from '@aria/assistant-core/platform/postgres'
import { createPgliteDriver } from '@aria/assistant-core/platform/pglite'
import { configuredProvider } from '@aria/assistant-core/config'
import { endpoint, outbound } from '@aria/assistant-core/platform/outbound'
import { Library } from '@aria/assistant-core/distribution/client'
import { runCodexJS } from '@aria/assistant-core/platform/script'
import { createRuntime } from '@aria/assistant-core'
import { createHttpApp } from './composition/http.js'

const host = '127.0.0.1'
const port = Number(process.env.ARIA_PORT ?? 3210)

async function main() {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('INVALID_PORT')
  // 避免重复启动时先打开正在使用的 PGlite 数据目录。最终监听仍由 Fastify 校验。
  const probe = createServer((socket) => socket.destroy())
  probe.listen(port, host)
  await once(probe, 'listening')
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  const origin = 'http://localhost:' + port
  const authMode = process.env.ARIA_AUTH_MODE ?? 'local'
  if (authMode !== 'local' && authMode !== 'passkey') throw new Error('INVALID_AUTH_MODE')
  const provider = configuredProvider(process.env)
  const mode = provider.profileId
  const summaryMode = process.env.ARIA_DEFAULT_COMPACT_MODEL ?? process.env.ARIA_COMPACT_MODEL_MODE ?? mode
  const compactProvider = summaryMode === mode ? provider : configuredProvider(process.env, summaryMode)
  const context = {
    triggerRatio: Number(process.env.ARIA_COMPACT_TRIGGER_RATIO ?? 0.8),
    keepRecentTurns: Number(process.env.ARIA_COMPACT_KEEP_RECENT_TURNS ?? 3),
    maxSummaryTokens: Number(
      process.env.ARIA_COMPACT_MAX_SUMMARY_TOKENS ?? Math.min(1200, compactProvider.maxOutputTokens ?? 4096),
    ),
  }
  const bindings = (
    process.env.ARIA_TOOL_BINDINGS ??
    'clock.now,reports.read,reports.search,files.search,files.read,calendar.free_busy,calendar.create'
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (
    bindings.some(
      (id) =>
        ![
          'clock.now',
          'weather.query',
          'reports.read',
          'reports.search',
          'files.search',
          'files.read',
          'calendar.free_busy',
          'calendar.create',
        ].includes(id),
    )
  )
    throw Error('INVALID_TOOL_BINDINGS')
  let toolPolicy: unknown
  try {
    toolPolicy = JSON.parse(process.env.ARIA_TOOL_POLICY ?? '{}')
  } catch {
    throw Error('INVALID_TOOL_POLICY')
  }
  const weather = outbound(endpoint('https://api.open-meteo.com', []))
  const directory = resolve(process.env.ARIA_DATA_DIR ?? resolve(root, '.aria'))
  const databaseUrl = process.env.ARIA_DATABASE_URL
  if (!databaseUrl) await mkdir(directory, { recursive: true, mode: 0o700 })
  const db = new Database(
    databaseUrl ? createPgDriver(databaseUrl) : await createPgliteDriver(resolve(directory, 'postgres')),
  )
  try {
    const modelKey = await loadModelKey(directory)
    const library = new Library(
      directory,
      (process.env.ARIA_REGISTRY_ORIGINS ?? 'http://127.0.0.1:3211,http://localhost:3211')
        .split(',')
        .map((s) => s.trim()),
      createHmac('sha256', modelKey).update('aria:codex-skills').digest(),
    )
    await library.load()
    const enabled = (process.env.ARIA_PLUGINS ?? 'writing,clock,reports,files,calendar')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const runtime = await createRuntime(db, provider, resolve(root, 'plugins'), enabled, {
      // Imported skill references also have encrypted receipts without device bindings.
      receiptKey: await loadReceiptKey(directory),
      bindings,
      installedSkills: library.skills,
      runPluginTool: runCodexJS,
      context,
      compactProvider,
      modelConfig: { env: process.env, key: modelKey },
      toolPolicy,
      weatherTransport: weather.transport,
    })
    const usersFile = process.env.ARIA_USERS_FILE ?? resolve(directory, 'users.json')
    const { app, setupCode } = await createHttpApp({
      db,
      runtime,
      origin,
      authMode,
      library,
      ...(process.env.ARIA_USERS_FILE || existsSync(usersFile)
        ? {
            accounts: {
              file: usersFile,
              async open(userId: string) {
                const home = resolve(directory, 'workspaces', fingerprint(userId))
                await mkdir(home, { recursive: true, mode: 0o700 })
                const store = new Database(await createPgliteDriver(resolve(home, 'postgres')))
                try {
                  // Only deployment models are shared, never the Web owner's saved credentials or devices.
                  const primary = configuredProvider(process.env)
                  const summary = summaryMode === mode ? primary : configuredProvider(process.env, summaryMode)
                  const workspace = await createRuntime(
                    store,
                    primary,
                    resolve(root, 'plugins'),
                    enabled.filter((id) => ['writing', 'clock', 'weather'].includes(id)),
                    {
                      userId,
                      bindings: bindings.filter((id) => ['clock.now', 'weather.query'].includes(id)),
                      compactProvider: summary,
                      context,
                      toolPolicy,
                      weatherTransport: weather.transport,
                      modelConfig: { env: process.env, key: await loadModelKey(home) },
                    },
                  )
                  await workspace.start()
                  return {
                    runtime: workspace,
                    async close() {
                      await workspace.stop()
                      await store.close()
                    },
                  }
                } catch (e) {
                  await store.close()
                  throw e
                }
              },
            },
          }
        : {}),
      webRoot: resolve(root, 'apps/web/dist'),
    })
    await app.listen(port, host)
    await runtime.start()
    if (setupCode) console.log('ARIA_SETUP ' + setupCode)
    console.log(
      'ARIA_READY ' + origin + ' · ' + runtime.profile + ' · ' + (authMode === 'local' ? '本机免登录' : '通行密钥'),
    )
    let stopping = false
    async function stop() {
      if (stopping) return
      stopping = true
      // 升级后的设备连接不会被 HTTP close 主动清理。
      await Promise.all([app.close(), runtime.stop()])
      await weather.close()
      await db.close()
    }
    process.once('SIGINT', () => void stop())
    process.once('SIGTERM', () => void stop())
  } catch (error) {
    await weather.close()
    await provider.close?.()
    if (compactProvider !== provider) await compactProvider.close?.()
    await db.close()
    throw error
  }
}

main().catch((error) => {
  process.exitCode = 1
  if (error?.code === 'EADDRINUSE') {
    console.error(
      `ARIA_START_FAILED EADDRINUSE · 端口 ${port} 已被占用。\n` +
        `如果 Aria 已启动，可直接打开 http://localhost:${port}。如需重启，请在原终端按 Ctrl+C 停止旧服务后再运行 pnpm dev。\n` +
        `macOS 可用 lsof -nP -iTCP:${port} -sTCP:LISTEN 查看占用进程。`,
    )
    return
  }
  const reason = error instanceof Error ? error.message : ''
  console.error(/^[A-Z_]+$/.test(reason) ? reason : 'ARIA_START_FAILED', error?.code ?? '')
})
