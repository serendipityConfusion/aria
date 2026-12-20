// Run after building @aria/desktop. Synthetic data only, no access to the user profile.
import { randomBytes, randomUUID } from 'node:crypto'
import { Database } from '@aria/assistant-core/platform/db'
import { createPgliteDriver } from '@aria/assistant-core/platform/pglite'
import { protect, unprotect } from '@aria/assistant-core/platform/sealed'
import {
  personalBytes,
  personalCapacity,
  personalSize,
  relatedPersonal,
  searchPersonal,
} from '@aria/contracts/personal'
import { PersonalLibrary } from './dist/plugins/memory/personal.js'

const db = new Database(await createPgliteDriver('memory://'))
const key = randomBytes(32)
const library = new PersonalLibrary(db, key)
const measure = async (name, fn) => {
  const start = performance.now()
  const value = await fn()
  console.log(name, (performance.now() - start).toFixed(1), 'ms')
  return value
}
try {
  await library.init()
  const items = Array.from({ length: personalCapacity }, (_, n) => ({
    id: randomUUID(),
    version: randomUUID(),
    kind: 'knowledge',
    pinned: false,
    done: false,
    updated: Date.now(),
    created: Date.now(),
    text:
      '项目 ' +
      n +
      (n % 10 === 0 ? ' 会议准备 ' : ' 文档索引 ') +
      '本周完成产品设计评审和开发联调，下一步跟进用户反馈。'.repeat(58),
  }))
  // Pad the synthetic library to both limits, counting serialized UTF-8 bytes.
  const gap = personalBytes - personalSize(items)
  for (const [index, item] of items.entries()) {
    item.text += 'x'.repeat(Math.floor(gap / items.length) + Number(index < gap % items.length))
  }
  if (personalSize(items) !== personalBytes) throw Error('invalid benchmark size')
  console.log(items.length, 'items,', Buffer.byteLength(JSON.stringify(items)), 'bytes')
  const rows = items.map((item) => [
    item.id,
    item.version,
    JSON.stringify(protect(key, 'main:' + item.id + ':' + item.version, JSON.stringify(item))),
  ])
  for (let i = 0; i < rows.length; i += 50) {
    const batch = rows.slice(i, i + 50)
    await db
      .sql()
      .query(
        'INSERT INTO desktop_personal VALUES ' +
          batch.map((_, j) => "('main',$" + (3 * j + 1) + ',$' + (3 * j + 2) + ',$' + (3 * j + 3) + ')').join(','),
        batch.flat(),
      )
  }
  await measure('decrypt + parse', () =>
    rows.map(([id, version, data]) => JSON.parse(unprotect(key, 'main:' + id + ':' + version, JSON.parse(data)))),
  )
  const loaded = await measure('database load incl. decryption', () => library.list('main'))
  for (const phase of ['cold', 'warm']) {
    await measure(phase + ' search', () => searchPersonal(loaded, '会议准备'))
    await measure(phase + ' suggestions', () => relatedPersonal(loaded, '明天的会议准备有哪些注意事项'))
  }
} finally {
  await db.close()
}
