import { test, expect } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Database } from '@aria/assistant-core/platform/db'
import { createPgliteDriver } from '@aria/assistant-core/platform/pglite'
import { PersonalLibrary } from './personal.js'

test('个人空间加密、隔离助手、校验版本，引用只跟随本轮与指定接收方', async () => {
  const db = new Database(await createPgliteDriver('memory://'))
  const key = randomBytes(32)
  const library = new PersonalLibrary(db, key)
  try {
    await library.init()
    const scope = { userId: 'owner', assistantId: 'main', conversationId: randomUUID() }
    const source = { engine: 'codex', conversation: scope.conversationId, message: 'reply-1', title: '周会原对话' }
    const entry = { kind: 'preference', text: '只用中文写总结', pinned: true }
    const save = (body: unknown) => library.change('main', body)
    const [item] = await save({ action: 'save', entry, source })
    expect(item).toMatchObject({ ...entry, source, done: false })
    expect(await library.list('life')).toEqual([])
    expect(await new PersonalLibrary(db, key).list('main')).toEqual([item])
    const encrypted = JSON.stringify((await db.sql().query('SELECT * FROM desktop_personal')).rows)
    expect(encrypted).not.toContain(entry.text)
    expect(encrypted).not.toContain(source.title)
    await expect(new PersonalLibrary(db, randomBytes(32)).list('main')).rejects.toThrow()
    const ref = { id: item!.id, version: item!.version }
    await expect(library.resolve('life', [ref])).rejects.toThrow('PERSONAL_CHANGED')
    await expect(library.resolve('main', [ref, ref])).rejects.toThrow('INVALID_MESSAGE')
    await expect(library.change('life', { action: 'delete', ...ref })).rejects.toThrow('PERSONAL_CHANGED')
    await db.transaction(() => library.bind(scope, 1, 'model-A', [ref]))
    expect(await library.context(scope, 1, 'model-A')).toContain(entry.text)
    expect(await library.context(scope, 1, 'model-A')).not.toContain(source.title)
    expect(await library.context(scope, 1, 'model-B')).toBeUndefined()
    expect(await library.context(scope, 2, 'model-A')).toBeUndefined()
    expect(await library.context({ ...scope, assistantId: 'life' }, 1, 'model-A')).toBeUndefined()
    expect((await library.history(scope)).get(1)).toEqual([ref])
    const mute = (muted: boolean) =>
      db.transaction(() => library.mute('main', { conversation: scope.conversationId, id: ref.id, muted }))
    await mute(true)
    await expect(library.prepare('main', [ref], scope.conversationId)).rejects.toThrow('PERSONAL_CHANGED')
    expect(await library.context(scope, 1, 'model-A')).toBeUndefined()
    expect((await library.prepare('main', [ref], randomUUID())).reference).toContain(entry.text)
    expect(await new PersonalLibrary(db, key).muted('main')).toEqual({ [scope.conversationId]: [ref.id] })
    await mute(false)
    expect(await library.context(scope, 1, 'model-A')).toContain(entry.text)
    const edit = { action: 'save', ...ref, entry: { kind: 'todo', text: '写周报', pinned: false } }
    const results = await Promise.allSettled([save(edit), save(edit)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    await expect(save({ action: 'delete', ...ref })).rejects.toThrow('PERSONAL_CHANGED')
    await expect(library.resolve('main', [ref])).rejects.toThrow('PERSONAL_CHANGED')
    expect(await library.context(scope, 1, 'model-A')).toBeUndefined()
    const [todo] = await library.list('main')
    expect(todo).toMatchObject({ ...edit.entry, source, savedText: entry.text, done: false })
    const toggle = (version: string) => save({ action: 'toggle', id: ref.id, version })
    const [done] = await toggle(todo!.version)
    expect(done?.done).toBe(true)
    const [open] = await toggle(done!.version)
    expect(open?.done).toBe(false)
    expect(await save({ action: 'delete', id: ref.id, version: open!.version })).toEqual([])
    await expect(library.resolve('main', [{ id: ref.id, version: open!.version }])).rejects.toThrow('PERSONAL_CHANGED')
    for (const value of [
      { ...entry, text: '  ' },
      { ...entry, text: 'a'.repeat(6001) },
      { ...entry, kind: 'todo' },
      { ...entry, kind: 'other' },
    ])
      await expect(save({ action: 'save', entry: value })).rejects.toThrow('INVALID_MESSAGE')
    await expect(save({ action: 'save', entry, source: { ...source, conversation: '../life' } })).rejects.toThrow(
      'INVALID_MESSAGE',
    )
    const [note] = await save({ action: 'save', entry: { kind: 'knowledge', text: '项目说明', pinned: false } })
    const [long] = await save({ action: 'save', entry: { kind: 'knowledge', text: 'x'.repeat(6000), pinned: false } })
    await expect(
      library.resolve(
        'main',
        [long, note].map((x) => ({ id: x!.id, version: x!.version })),
      ),
    ).rejects.toThrow('PERSONAL_LIMIT')
  } finally {
    await db.close()
  }
}, 30000)

test('本机评估分别核对跨助手、版本变化和删除后的嵌入输入', async () => {
  const db = new Database(await createPgliteDriver('memory://'))
  try {
    const library = new PersonalLibrary(db, randomBytes(32))
    await library.init()
    const save = (text: string, ref = {}) =>
      library.change('main', { action: 'save', ...ref, entry: { kind: 'knowledge', text, pinned: false } })
    const [first] = await save('开会使用耳机')
    const previous = { id: first!.id, version: first!.version }
    const input = (assistant: string, ref: typeof previous) =>
      library.embeddingInput(assistant, { external: false, items: [ref] })
    expect(await input('main', previous)).toEqual(['开会使用耳机'])
    await expect(input('other', previous)).rejects.toThrow('PERSONAL_CHANGED')
    const [updated] = await save('使用静音耳机', previous)
    await expect(input('main', previous)).rejects.toThrow('PERSONAL_CHANGED')
    const current = { id: updated!.id, version: updated!.version }
    expect(await input('main', current)).toEqual(['使用静音耳机'])
    await library.change('main', { action: 'delete', ...current })
    await expect(input('main', current)).rejects.toThrow('PERSONAL_CHANGED')
  } finally {
    await db.close()
  }
}, 30000)
