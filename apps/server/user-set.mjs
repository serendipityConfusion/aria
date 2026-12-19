// Run on the server. A password never appears in process arguments or output.
import { randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const username = process.argv[2]
if (process.argv.length !== 3 || !/^[A-Za-z0-9._-]{1,64}$/.test(username)) throw Error('用法：pnpm user:set <用户名>')
const root = fileURLToPath(new URL('../../', import.meta.url))
const base = resolve(root, 'apps/server')
const file = resolve(
  base,
  process.env.ARIA_USERS_FILE ?? resolve(base, process.env.ARIA_DATA_DIR ?? resolve(root, '.aria'), 'users.json'),
)
const read = createInterface({
  input: process.stdin,
  output: new Writable({
    write(_c, _e, done) {
      done()
    },
  }),
  terminal: !!process.stdin.isTTY,
})
let password
try {
  if (process.stdin.isTTY) process.stderr.write('设置密码（至少 12 个字符，不回显） ')
  password = await read.question('')
} finally {
  read.close()
}
if (!password || password.trim().length < 12 || password.length > 1024) throw Error('密码须为 12–1024 个字符')
const salt = randomBytes(16)
const hash = scryptSync(password, salt, 32)
const accounts = JSON.parse(
  await readFile(file, 'utf8').catch((e) => {
    if (e.code === 'ENOENT') return '[]'
    throw e
  }),
)
const id = accounts.find((a) => a.username === username)?.id ?? randomUUID()
const next = accounts.filter((a) => a.username !== username)
next.push({ id, username, salt: salt.toString('hex'), hash: hash.toString('hex') })
await mkdir(dirname(file), { recursive: true, mode: 0o700 })
const temp = file + '.' + randomBytes(8).toString('hex')
try {
  await writeFile(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true })
  await rename(temp, file)
} finally {
  await rm(temp, { force: true })
}
console.log('账号已保存，请重启 Aria 服务以生效。')
