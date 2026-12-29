// Use only synthetic records and a one-time key. Never point either host at a live workspace.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { owner } from '@aria/assistant-core'
import { openHost } from './dist/host.js'
import { signingIdentity, verifyIdentity } from './signing.mjs'
import { digest } from './keychain-helper.mjs'

if (process.argv.length !== 3) throw Error('请指定可信的旧版 Aria.app')
const app = resolve(process.argv[2])
const identity = signingIdentity(process.env)
if (!identity) throw Error('请先固定可信的构建签名身份')
verifyIdentity(app, identity)
execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])
const version = execFileSync(
  '/usr/bin/plutil',
  ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', join(app, 'Contents/Info.plist')],
  { encoding: 'utf8' },
).trim()
const runtime = join(app, 'Contents/Resources/runtime')
const previous = join(runtime, 'dist/host.js')
const current = join(import.meta.dirname, 'dist/host.js')
console.log('旧版', version, '宿主 SHA-256', digest(previous), '当前宿主 SHA-256', digest(current))
const old = await import(pathToFileURL(previous).href)
const root = await mkdtemp(join(tmpdir(), 'aria-upgrade-'))
const workspace = join(root, 'assistant')
const backup = join(root, 'backup')
const rollback = join(root, 'rollback')
const key = randomBytes(32)
const draft = { localId: randomUUID(), version: randomUUID(), profile: { name: 'fixture', apiKey: 'fixture-only' } }
const run = (...args) =>
  execFileSync('python3', [join(import.meta.dirname, 'workspace_snapshot.py'), ...args], { stdio: 'inherit' })
let id
async function check(phase, open, dir, plugins) {
  const start = performance.now()
  const host = await open(dir, plugins, '1'.repeat(64), key, null)
  const request = (url, body) => host.request({ assistant: 'main', method: body ? 'POST' : 'GET', url, body })
  try {
    if (phase === '创建') {
      id = await host.runtime.commands.create(owner)
      await request('drafts', { localId: draft.localId, next: draft })
      await request('personal', { action: 'save', entry: { kind: 'profile', text: 'fixture-before', pinned: false } })
    }
    assert.deepEqual(await request('drafts'), [draft])
    assert.deepEqual(
      (await request('conversations')).map((c) => c.conversationId),
      [id],
    )
    assert.deepEqual(
      (await request('personal')).map((item) => item.text),
      ['fixture-before'],
    )
    if (phase === '升级') {
      await request('personal', { action: 'save', entry: { kind: 'profile', text: 'fixture-after', pinned: false } })
      assert.equal((await request('personal')).length, 2)
    }
    console.log(phase, '验证通过', Math.round(performance.now() - start), 'ms')
  } finally {
    await host.close()
  }
}
try {
  await mkdir(workspace, { mode: 0o700 })
  await check('创建', old.openHost, workspace, join(runtime, 'plugins'))
  await writeFile(join(workspace, 'runtime.lock'), '')
  run('backup', workspace, backup, '--version', version)
  await check('升级', openHost, workspace, resolve(import.meta.dirname, '../../plugins'))
  run('restore', backup, rollback)
  await check('回退', old.openHost, rollback, join(runtime, 'plugins'))
} finally {
  await rm(root, { recursive: true, force: true })
}
