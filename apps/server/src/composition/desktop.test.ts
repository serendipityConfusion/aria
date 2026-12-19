import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { demoProvider } from '@aria/assistant-core/providers'
import { createRuntime, owner } from '@aria/assistant-core'
import { createHttpApp } from './http.js'

const client = process.env.ARIA_TEST_DESKTOP_BINARY
// 只在临时客户端进程内信任测试证书，不修改系统信任或钥匙串。
function loopbackTLS(directory: string) {
  const config = join(directory, 'tls.cnf')
  const cert = join(directory, 'tls.pem')
  const key = join(directory, 'tls.key')
  writeFileSync(
    config,
    `[req]
prompt = no
distinguished_name = dn
x509_extensions = ext
[dn]
CN = localhost
[ext]
subjectAltName = IP:127.0.0.1
basicConstraints = critical,CA:FALSE
extendedKeyUsage = serverAuth
`,
  )
  execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      config,
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  )
  return { cert, server: createServer({ cert: readFileSync(cert), key: readFileSync(key) }) }
}
test.skipIf(!client)(
  'Rust 设备通过 WSS 配对、重连、按正文检索、分别授权后读取临时周报、清理已确认的本地回执',
  async ({ onTestFinished }) => {
    const directory = mkdtempSync(join(tmpdir(), 'aria-loopback-'))
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
    const { cert, server } = loopbackTLS(directory)
    onTestFinished(() => {
      server.close()
    })
    const db = await testDatabase()
    const r = await createRuntime(db, demoProvider, '../../plugins', ['reports'], {
      bindings: ['reports.read', 'reports.search'],
    })
    const { app } = await createHttpApp({ db, runtime: r, origin: 'http://localhost:3210' })
    await app.listen(0, '127.0.0.1')
    server.on('upgrade', (req, socket, head) => app.getHttpServer().emit('upgrade', req, socket, head))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('NO_PORT')
    await r.start()
    const status = () => r.devices.status(owner)
    const { code } = await r.devices.issue(owner)
    const child = spawn(client!, ['--ignored', '--exact', 'client::tests::loopback_device'], {
      env: {
        ...process.env,
        SSL_CERT_FILE: cert,
        SSL_CERT_DIR: '',
        ARIA_TEST_WS: 'wss://127.0.0.1:' + address.port + '/api/device',
        ARIA_TEST_CODE: code,
        ARIA_TEST_SEARCH: '1',
      },
      stdio: 'inherit',
    })
    const exit = once(child, 'exit')
    try {
      await expect.poll(async () => (await status()).pending?.name, { timeout: 5000 }).toBe('Rust 测试电脑')
      await r.devices.change(owner, { kind: 'confirm', fingerprint: (await status()).pending!.fingerprint })
      await expect
        .poll(
          async () => {
            const d = (await status()).device
            return d?.online && d.root?.alias
          },
          { timeout: 5000 },
        )
        .toBe('测试周报')
      const s = await status()
      await r.devices.change(owner, { kind: 'bind', revision: s.revision, rootId: s.device!.root!.id })
      await r.devices.change(owner, { kind: 'permissions', enabled: true, revision: (await status()).revision })
      const scope = { ...owner, conversationId: await r.commands.create(owner) }
      await r.commands.submit(scope, randomUUID(), '总结包含「桌面端已联通」的周报')
      await r.idle()
      const search = (await r.queries.snapshot(scope)).task!.permission!
      expect(search.toolId).toBe('reports.search')
      expect(search.resource).toContain('桌面端已联通')
      await r.commands.decide(scope, {
        actionId: randomUUID(),
        requestId: search.requestId,
        revision: search.revision,
        choice: 'once',
      })
      await r.idle()
      const { requestId, revision, relativePath } = (await r.queries.snapshot(scope)).task!.permission!
      expect(relativePath).toBe('第 50 周.md')
      await r.commands.decide(scope, { actionId: randomUUID(), requestId, revision, choice: 'once' })
      await r.idle()
      const snap = await r.queries.snapshot(scope)
      expect(snap.messages.at(-1)?.content).toContain('桌面端已联通')
      expect((await exit)[0]).toBe(0)
    } finally {
      if (child.exitCode === null) child.kill()
      await r.stop()
      await app.close()
      await db.close()
    }
  },
  25000,
)
