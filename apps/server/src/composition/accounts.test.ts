import { expect, test } from 'vitest'
import { testDatabase } from '@aria/assistant-core/platform/testing'
import { createRuntime, owner, type Runtime } from '@aria/assistant-core'
import { demoProvider, noModel } from '@aria/assistant-core/providers'
import { createHttpApp } from './http.js'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('预设账号、远端会话与模型隔离，退出和过期撤销，旧推理入口已移除', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-login-'))
  const file = join(dir, 'users.json')
  const password = 'temporary-password'
  for (const name of ['alice', 'bob'])
    execFileSync(process.execPath, ['user-set.mjs', name], { input: password + '\n', env: { ARIA_USERS_FILE: file } })
  const accounts = JSON.parse(await readFile(file, 'utf8'))
  const aliceId = accounts[0].id
  execFileSync(process.execPath, ['user-set.mjs', 'alice'], { input: password + '\n', env: { ARIA_USERS_FILE: file } })
  const updated = await readFile(file, 'utf8')
  expect(updated).not.toContain(password)
  expect(JSON.parse(updated)[1]).toMatchObject({ id: aliceId, username: 'alice' })
  expect(JSON.parse(updated)[1].hash).not.toBe(accounts[0].hash)
  const db = await testDatabase()
  const runtime = await createRuntime(db, noModel, '../../plugins')
  const rooms = new Map<string, Runtime>()
  const { app } = await createHttpApp({
    db,
    runtime,
    origin: 'http://localhost:3210',
    accounts: {
      file,
      async open(userId) {
        const store = await testDatabase()
        const rt = await createRuntime(store, demoProvider, '../../plugins', ['writing', 'clock'], { userId })
        await rt.start()
        rooms.set(userId, rt)
        return {
          runtime: rt,
          async close() {
            await rt.stop()
            await store.close()
          },
        }
      },
    },
  })
  await app.init()
  try {
    const post = (action: string, payload: object, token?: string, extra: Record<string, string> = {}) =>
      app.inject({
        method: 'POST',
        url: '/api/workspace/v1/' + action,
        payload,
        headers: {
          host: 'aria.example',
          'x-forwarded-host': 'aria.example',
          'x-aria-client': 'workspace-v1',
          ...(token ? { authorization: 'Bearer ' + token } : {}),
          ...extra,
        },
      })
    expect(
      (await app.inject({ method: 'POST', url: '/api/inference/v1/main', headers: { host: 'localhost' }, payload: {} }))
        .statusCode,
    ).toBe(404)
    expect(
      (await app.inject({ method: 'GET', url: '/api/session', headers: { host: 'aria.example' } })).statusCode,
    ).toBe(403)
    expect((await post('login', { username: 'alice', password: 'wrong' })).statusCode).toBe(401)
    expect((await post('login', { username: 'alice' })).statusCode).toBe(401)
    expect((await post('login', { password })).statusCode).toBe(401)
    expect(
      (await post('login', { username: 'alice', password }, undefined, { origin: 'https://aria.example' })).statusCode,
    ).toBe(403)
    expect((await post('request', {})).statusCode).toBe(401)
    const login = async (username: string) => (await post('login', { username, password })).json().token as string
    const a = await login('alice'),
      b = await login('bob')
    const command = (token: string, url: string, body?: object) =>
      post('request', { assistant: 'main', method: body ? 'POST' : 'GET', url, body, modelRouteId: 'demo' }, token)
    expect((await command(a, 'session')).json().data).toMatchObject({ profile: 'demo' })
    expect((await command(a, 'models')).json().data).toMatchObject({ localModels: false, profiles: [{ id: 'demo' }] })
    expect((await command(a, 'devices')).statusCode).toBe(400)
    expect((await command(a, 'conversations', { model: { id: 'local:test' } })).statusCode).toBe(403)
    expect(
      (await post('request', { url: 'conversations', method: 'GET', assistant: 'main', userId: 'remote:alice' }, b))
        .statusCode,
    ).toBe(400)
    const id = (await command(a, 'conversations', {})).json().data.conversationId
    const url = 'conversations/' + id
    expect(
      (await command(a, url + '/messages', { clientMessageId: 'test-one', text: '伦敦现在几点了' })).statusCode,
    ).toBe(200)
    await rooms.get('remote:' + aliceId)!.idle()
    expect((await command(a, url)).body).toContain('伦敦当地时间为')
    expect((await command(b, 'conversations')).json().data).toEqual([])
    expect((await command(b, url)).statusCode).toBe(404)
    const history = url + '/history'
    expect((await command(b, history, { archived: true })).statusCode).toBe(404)
    for (const bad of [
      { title: '  ' },
      { title: 'a'.repeat(81) },
      { title: 'a\nb' },
      { archived: 'yes' },
      { title: 'x', archived: true },
    ])
      expect((await command(a, history, bad)).statusCode).toBe(400)
    expect((await command(a, history, { archived: true })).statusCode).toBe(200)
    expect((await command(a, history, { title: ' 伦敦时间 ' })).statusCode).toBe(200)
    expect((await command(a, 'conversations')).json().data).toMatchObject([
      { conversationId: id, title: '伦敦时间', archived: true },
    ])
    expect((await command(a, history, { archived: false })).statusCode).toBe(200)
    expect((await command(a, 'conversations')).json().data).toMatchObject([{ title: '伦敦时间', archived: false }])
    expect(await runtime.queries.list(owner)).toEqual([])
    expect((await post('logout', {}, a)).statusCode).toBe(200)
    expect((await command(a, url)).statusCode).toBe(401)
    expect((await command(await login('alice'), url)).body).toContain('伦敦当地时间为')
    await db.sql().query('UPDATE workspace_sessions SET expires=0')
    expect((await command(b, 'session')).statusCode).toBe(401)
  } finally {
    await app.close()
    await runtime.stop()
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

test('从离线演示升级到空模型保留授权和历史，丢失的旧连接不可发送但可停止、重选和删除', async () => {
  const db = await testDatabase()
  let runtime = await createRuntime(db, demoProvider, '../../plugins')
  try {
    await runtime.start()
    const conversationId = await runtime.commands.create(owner)
    const scope = { ...owner, conversationId }
    await runtime.commands.submit(scope, 'first', '伦敦现在几点了', 'demo')
    await runtime.idle()
    const messages = (await runtime.queries.snapshot(scope)).messages
    await runtime.stop()
    await db.sql().query("UPDATE access_policies SET bound=true,enabled=true WHERE user_id='owner'")
    await db
      .sql()
      .query(
        "INSERT INTO access_directories(conversation_id,user_id,assistant_id,version,root_id) VALUES($1,'owner','main',3,'test-root')",
        [conversationId],
      )
    await db
      .sql()
      .query(
        "INSERT INTO model_conversation_routes(conversation_id,user_id,assistant_id,entry_id) VALUES($1,'owner','main','host:legacy')",
        [conversationId],
      )
    runtime = await createRuntime(db, noModel, '../../plugins')
    await runtime.start()
    expect((await db.sql().query('SELECT bound,enabled FROM access_policies')).rows).toEqual([
      { bound: true, enabled: true },
    ])
    expect((await db.sql().query('SELECT revoked,version FROM access_directories')).rows).toEqual([
      { revoked: false, version: 3 },
    ])
    const snap = await runtime.queries.snapshot(scope)
    expect(snap.messages).toEqual(messages)
    expect(snap.conversationModel!.profile).toBe('unavailable')
    await expect(runtime.commands.submit(scope, 'second', 'another')).rejects.toThrow('MODEL_UNAVAILABLE')
    await runtime.commands.submit(scope, 'third', '/stop')
    await runtime.idle()
    const selected = await runtime.modelSettings.select(
      owner,
      {
        revision: 0,
        confirm: true,
        id: 'local:12345678-0000-4000-8000-012345678901',
        local: { format: 'openai', contextWindow: 32768, maxOutputTokens: 4096 },
        modelRouteId: snap.conversationModel!.modelRouteId,
      },
      conversationId,
    )
    expect(selected.conversationModel.profile).toBe('openai')
    await runtime.commands.remove(scope)
    expect(await runtime.queries.list(owner)).toEqual([])
  } finally {
    await runtime.stop()
    await db.close()
  }
}, 30000)
