import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import type { FastifyInstance } from 'fastify'
import type { WorkspaceRequest } from '@aria/contracts'
import type { Database } from '@aria/assistant-core/platform/db'
import { fingerprint } from '@aria/assistant-core/platform/hash'
import { runWorkspace, workspaceCommand } from '@aria/assistant-core/workspace'
import type { Runtime } from '@aria/assistant-core'

const derive = promisify(scrypt)
const lifetime = 7 * 24 * 3600_000
type Account = { id: string; username: string; salt: string; hash: string }
export type WorkspaceHost = { runtime: Runtime; close: () => Promise<void> }
export type AccountOptions = {
  file: string
  open: (userId: string) => Promise<WorkspaceHost>
}

async function readAccounts(file: string) {
  const users = new Map<string, Account>()
  const ids = new Set<string>()
  const records: Account[] = JSON.parse(await readFile(file, 'utf8'))
  if (!Array.isArray(records)) throw Error('INVALID_USERS_FILE')
  for (const item of records) {
    if (
      !item ||
      typeof item.id !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(item.id) ||
      ids.has(item.id) ||
      typeof item.username !== 'string' ||
      !/^[a-zA-Z0-9._-]{1,64}$/.test(item.username) ||
      users.has(item.username) ||
      typeof item.salt !== 'string' ||
      !/^[a-f0-9]{32}$/.test(item.salt) ||
      typeof item.hash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(item.hash) ||
      Object.keys(item).length !== 4
    )
      throw Error('INVALID_USERS_FILE')
    ids.add(item.id)
    users.set(item.username, item)
  }
  return users
}

// A separate database per account isolates recovery workers, conversation logs,
// plugin preferences and audits as well as request-time reads and writes.
export async function accountApi(
  app: FastifyInstance,
  db: Database,
  options: AccountOptions,
  errors: Map<string, number>,
) {
  const users = await readAccounts(options.file)
  await db.exec(
    'CREATE TABLE IF NOT EXISTS workspace_sessions(digest text PRIMARY KEY, username text NOT NULL, credential text NOT NULL, expires bigint NOT NULL)',
  )
  type Room = { host: Promise<WorkspaceHost>; active: number; timer?: NodeJS.Timeout; closing?: Promise<void> }
  const rooms = new Map<string, Room>()
  const dummy = { salt: randomBytes(16).toString('hex'), hash: randomBytes(32).toString('hex') }
  let attempts = 0,
    reset = 0,
    checking = 0
  const failures = new Map<string, number>()
  function close(userId: string, room: Room) {
    clearTimeout(room.timer)
    room.closing ??= room.host.then((host) => host.close()).finally(() => rooms.delete(userId))
    return room.closing
  }
  // Keep one live database per active account. Never reopen a data directory
  // until shutdown of its preceding instance has finished.
  async function execute(userId: string, input: WorkspaceRequest): Promise<unknown> {
    let room = rooms.get(userId)
    if (room?.closing) {
      await room.closing
      return execute(userId, input)
    }
    if (!room) {
      room = {
        host: options.open(userId).catch((e) => {
          rooms.delete(userId)
          throw e
        }),
        active: 0,
      }
      rooms.set(userId, room)
    }
    clearTimeout(room.timer)
    room.active++
    try {
      const host = await room.host
      return await runWorkspace(host.runtime, userId, input, true)
    } finally {
      if (--room.active === 0 && rooms.get(userId) === room && !room.closing) {
        const idleRoom = room
        const timer = setTimeout(() => {
          void idleRoom.host
            .then((host) => host.runtime.idle())
            .then(() => {
              if (idleRoom.timer === timer && !idleRoom.active && rooms.get(userId) === idleRoom && !idleRoom.closing)
                return close(userId, idleRoom)
            })
            .catch(() => console.error('WORKSPACE_CLOSE_FAILED'))
        }, 300000).unref()
        room.timer = timer
      }
    }
  }
  app.addHook('onClose', async () => {
    await Promise.all([...rooms].map(([id, room]) => close(id, room)))
  })
  app.post<{ Params: { action: string } }>('/api/workspace/v1/:action', async (req, reply) => {
    const h = req.headers
    if ('origin' in h || 'cookie' in h || 'sec-fetch-site' in h || h['x-aria-client'] !== 'workspace-v1')
      return reply.code(403).send({ code: 'FORBIDDEN' })
    const denied = () => reply.code(401).send({ code: 'AUTH_FAILED' })
    const limited = () => reply.code(429).send({ code: 'RATE_LIMITED' })
    const { action } = req.params
    if (action === 'login') {
      const { username, password } = (req.body ?? {}) as Record<string, unknown>
      if (
        typeof username !== 'string' ||
        !/^[a-zA-Z0-9._-]{1,64}$/.test(username) ||
        typeof password !== 'string' ||
        !password.length ||
        password.length > 1024
      )
        return denied()
      if (Date.now() >= reset) {
        reset = Date.now() + 60000
        attempts = 0
        failures.clear()
      }
      if (++attempts > 60 || checking >= 4 || (failures.get(username) ?? 0) >= 6) return limited()
      checking++
      try {
        const account = users.get(username)
        const { salt, hash } = account ?? dummy
        const actual = (await derive(password, Buffer.from(salt, 'hex'), 32)) as Buffer
        if (!timingSafeEqual(actual, Buffer.from(hash, 'hex')) || !account) {
          failures.set(username, (failures.get(username) ?? 0) + 1)
          return denied()
        }
        failures.delete(username)
        const token = randomBytes(32).toString('hex')
        await db.transaction(async () => {
          await db
            .sql()
            .query('DELETE FROM workspace_sessions WHERE expires <= $1 OR (username=$2 AND credential<>$3)', [
              Date.now(),
              username,
              fingerprint(account),
            ])
          await db
            .sql()
            .query('INSERT INTO workspace_sessions VALUES($1,$2,$3,$4)', [
              fingerprint(token),
              username,
              fingerprint(account),
              Date.now() + lifetime,
            ])
        })
        return { protocol: 1, username, token }
      } finally {
        checking--
      }
    }
    const token = /^Bearer ([0-9a-f]{64})$/.exec(h.authorization ?? '')?.[1]
    if (!token) return denied()
    const digest = fingerprint(token)
    if (action === 'logout') {
      await db.sql().query('DELETE FROM workspace_sessions WHERE digest=$1', [digest])
      return { ok: true }
    }
    if (action !== 'request') return reply.code(404).send({ code: 'NOT_FOUND' })
    const authenticated = async () => {
      const row = (
        await db
          .sql()
          .query<{ username: string; credential: string }>(
            'SELECT username,credential FROM workspace_sessions WHERE digest=$1 AND expires>$2',
            [digest, Date.now()],
          )
      ).rows[0]
      const account = row && users.get(row.username)
      if (account && fingerprint(account) === row!.credential) return account
    }
    const account = await authenticated()
    if (!account) return denied()
    try {
      const input = req.body as WorkspaceRequest
      if (
        !input ||
        Object.keys(input).some(
          (k) => !['url', 'method', 'assistant', 'body', 'modelRouteId', 'fileVersion'].includes(k),
        )
      )
        throw Error('INVALID_MESSAGE')
      workspaceCommand(input)
      const userId = 'remote:' + account.id
      const data = await execute(userId, input)
      // Long polls may complete after revocation.
      if (input.url.endsWith('/poll') && !(await authenticated())) return denied()
      return { data: data ?? null }
    } catch (e) {
      const code = e instanceof Error ? e.message : ''
      if (errors.has(code)) return reply.code(errors.get(code)!).send({ code })
      return reply.code(500).send({ code: 'REQUEST_ERROR' })
    }
  })
}
