import { projectTextBudget } from '../../../platform/file-budget.js'
import { isCalendarAccessError } from '../contract/index.js'
import { SYSTEM_CALENDAR_ID } from '../../access/contract/index.js'
import type { CalendarTransport, CalendarRequest, CalendarResult } from '../contract/index.js'
import { createHash, randomBytes, randomInt, randomUUID, verify } from 'node:crypto'
import type { DeviceWire } from '../contract/index.js'
const OPEN = 1
import type { DirectoryPage, DirectoryQuery, DeviceChange, DeviceStatus, Principal, RootInfo } from '@aria/contracts'
import type { Database } from '../../../platform/db.js'
import type { Migration } from '../../../platform/migrate.js'
import type { DeviceAccess } from '../../access/contract/index.js'
import type { SecurityAudit, ReceiptAudit } from '../../audit/contract/index.js'
import type { DeviceOperations, DeviceRead, DeviceTransport } from '../contract/index.js'

export const deviceMigrations: Migration[] = [
  {
    id: 'devices/001_pairing',
    statements: [
      'CREATE TABLE devices_paired(user_id text PRIMARY KEY,id text UNIQUE NOT NULL,name text NOT NULL,public_key text UNIQUE NOT NULL,root jsonb)',
    ],
  },
]
type Paired = { id: string; name: string; public_key: string; root: RootInfo | null }
type Peer = {
  completed?: Map<string, { callId: string; revision: number }>
  calendar?: boolean
  systemCalendar?: boolean
  selected?: RootInfo | null
  directories?: boolean
  conversationDirectories?: boolean
  multipleDirectories?: boolean
  fileCount?: boolean
  fileWrite?: boolean
  fileMetadata?: boolean
  boundIds?: string[]
  scopes?: Set<string>
  additional?: RootInfo[]
  files?: boolean
  search?: boolean
  ws: DeviceWire
  nonce: string
  expires: number
  alive: boolean
  device?: Paired
  syncId?: string
  revision?: number
  ready: boolean
}
type Outcome = Awaited<ReturnType<DeviceTransport['read']>>
type Flight = {
  chunks?: string[]
  bytes?: number
  input: DeviceRead
  finish: (out: Outcome) => void
  accepted: () => Promise<void>
  received: boolean
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const print = (key: string) => createHash('sha256').update(Buffer.from(key, 'hex')).digest('hex').slice(0, 32)
const label = (s: unknown): s is string =>
  typeof s === 'string' && !!s.trim() && Buffer.byteLength(s) <= 96 && !/[\\/:\p{Cc}\p{Cf}]/u.test(s)
function parseRoot(value: unknown): RootInfo | null {
  if (value === null) return null
  const r = value as RootInfo
  if (!r || typeof r.id !== 'string' || !/^[a-f0-9]{32}$/.test(r.id) || !label(r.alias)) throw Error('INVALID_INPUT')
  return { id: r.id, alias: r.alias }
}
const component = (s: unknown): s is string =>
  typeof s === 'string' &&
  !!s &&
  s.trim() === s &&
  s.isWellFormed() &&
  !s.startsWith('.') &&
  !/[\\/:\p{Cc}\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u.test(s) &&
  [...s].length <= 512
const keyOf = (callId: string, attempt: number) => callId + ':' + attempt
function send(peer: Peer, frame: object) {
  if (peer.ws.readyState === OPEN) peer.ws.send(JSON.stringify(frame))
}

// 单实例按顺序处理配对、换根和同步。只有已确认的连接持有派发资格。
export class Gateway implements DeviceOperations, DeviceTransport, CalendarTransport {
  private peers = new Set<Peer>()
  private active: Peer | undefined
  private pairing: { digest: string; expiresAt: number; errors: number; peer?: Peer } | undefined
  private picker?: { peer: Peer; revision: number; requestId: string; finish: (error?: string, id?: string) => void }
  private pages = new Map<
    string,
    { peer: Peer; revision: number; finish: (error?: string, page?: DirectoryPage) => void }
  >()
  private calendarRequests = new Map<
    string,
    { peer: Peer; request: CalendarRequest; finish: (result: CalendarResult) => void }
  >()
  private flights = new Map<string, Flight>()
  private sequence: Promise<unknown> = Promise.resolve()
  private timer?: NodeJS.Timeout
  private closed = false
  constructor(
    private db: Database,
    private user: string,
    private policy: DeviceAccess,
    private audit: SecurityAudit & ReceiptAudit,
    private changed: () => Promise<void>,
    private synced: () => Promise<void>,
    private localKey?: string,
    private pruneDirectories?: () => Promise<boolean>,
  ) {}
  private serial<T>(work: () => Promise<T>) {
    const result = this.sequence.then(work)
    this.sequence = result.catch(() => {})
    return result
  }
  private assertOwner(p: Principal) {
    if (p.userId !== this.user) throw Error('FORBIDDEN')
  }
  private async paired() {
    return (await this.db.sql().query<Paired>('SELECT * FROM devices_paired WHERE user_id=$1', [this.user])).rows[0]
  }
  private async log(event: 'device.code' | 'device.rejected') {
    await this.db.transaction(async () => this.audit.security(this.user, event, (await this.policy.sync()).revision))
  }
  async status(principal: Principal): Promise<DeviceStatus> {
    this.assertOwner(principal)
    if (this.pruneDirectories && this.active?.ready && (await this.pruneDirectories())) await this.syncDirectories()
    return this.db.transaction(async () => {
      const saved = await this.paired(),
        state = await this.policy.status(principal)
      const pairing = this.pairing
      const p = pairing?.peer?.device
      return {
        ...state,
        directoriesSupported: !!this.active?.directories,
        multipleDirectoriesSupported: !!this.active?.multipleDirectories,
        conversationDirectoriesSupported: !!this.active?.conversationDirectories,
        calendarSupported: !!this.active?.calendar,
        filesSupported: !!this.active?.files,
        searchSupported: !!this.active?.search,
        history: await this.audit.history(this.user),
        device: saved
          ? {
              id: saved.id,
              name: saved.name,
              root: saved.root,
              fingerprint: print(saved.public_key),
              online: this.ready(state.revision),
            }
          : null,
        pending:
          p && pairing && pairing.expiresAt > Date.now() && pairing.peer?.ws.readyState === OPEN
            ? { name: p.name, fingerprint: print(p.public_key), expiresAt: pairing.expiresAt }
            : null,
      }
    })
  }
  issue(principal: Principal) {
    this.assertOwner(principal)
    return this.serial(async () => {
      if (await this.paired()) throw Error('ALREADY_PAIRED')
      await this.log('device.code')
      this.pairing?.peer?.ws.terminate()
      const code = String(randomInt(100000000)).padStart(8, '0')
      const expiresAt = Date.now() + 300000
      this.pairing = { digest: hash(code), errors: 0, expiresAt }
      return { code, expiresAt }
    })
  }
  change(principal: Principal, action: DeviceChange) {
    this.assertOwner(principal)
    return this.serial(async () => {
      const previous = this.active
      let confirmed: Peer | undefined
      await this.db.transaction(async () => {
        const sql = this.db.sql()
        if (action.kind === 'confirm') {
          const pending = this.pairing,
            peer = pending?.peer,
            d = peer?.device
          if (
            !d ||
            !pending ||
            !peer ||
            pending.expiresAt <= Date.now() ||
            peer.ws.readyState !== OPEN ||
            print(d.public_key) !== action.fingerprint
          )
            throw Error('PAIR_EXPIRED')
          await sql.query('INSERT INTO devices_paired VALUES($1,$2,$3,$4,$5)', [
            this.user,
            d.id,
            d.name,
            d.public_key,
            d.root ? JSON.stringify(d.root) : null,
          ])
          await this.policy.setDevice(d.id, d.name, d.root, peer.selected, peer.systemCalendar, peer.additional)
          confirmed = peer
        } else if (action.kind === 'revoke') {
          if ((await this.policy.sync()).revision !== action.revision) throw Error('STALE_REVISION')
          const deleted = await sql.query('DELETE FROM devices_paired WHERE user_id=$1 AND id=$2', [
            this.user,
            action.deviceId,
          ])
          if (!deleted.affectedRows) throw Error('NOT_FOUND')
          await this.policy.setDevice(null, '', null)
        } else {
          if ((action.kind === 'bind' || action.kind === 'bindCalendar') && !this.ready(action.revision))
            throw Error('DEVICE_OFFLINE')
          await this.policy.change(action)
        }
      })
      if (confirmed) {
        this.active = confirmed
        this.pairing = undefined
      }
      if (action.kind === 'revoke') {
        this.active = undefined
        if (previous) {
          send(previous, { type: 'revoked' })
          previous.ws.close()
        }
      }
      await this.refresh()
    })
  }
  async resync() {
    await this.serial(() => this.refresh())
    const peer = this.active
    if (!peer || peer.ready) return
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timeout)
        peer.ws.off('synced', done)
        peer.ws.off('close', done)
        resolve()
      }
      const timeout = setTimeout(done, 2000)
      peer.ws.once('synced', done)
      peer.ws.once('close', done)
    })
  }
  // 同一连接上按帧顺序先替换授权摘要再读取。会话切换不改变设备策略版本或其它会话的审批。
  syncDirectories() {
    return this.serial(() => this.pushDirectories())
  }
  private async pushDirectories() {
    const peer = this.active
    if (!peer?.conversationDirectories || !peer.device) return
    const scopes = await this.db.transaction(() => this.policy.directoryScopes())
    peer.scopes = new Set(scopes)
    for (let start = 0; start === 0 || start < scopes.length; start += 1000)
      send(peer, {
        type: 'directoryScopes',
        deviceId: peer.device.id,
        revision: peer.revision,
        reset: start === 0,
        scopes: scopes.slice(start, start + 1000),
      })
  }
  private async refresh() {
    const p = await this.db.transaction(() => this.policy.sync())
    const peer = this.active
    for (const f of this.flights.values())
      if (f.input.revision !== p.revision)
        f.finish({ code: f.input.tool === 'files.write' ? 'WRITE_UNCERTAIN' : 'PERMISSION_DENIED' })
    if (peer && p.deviceId === peer.device?.id && peer.revision !== p.revision) {
      if (this.picker?.peer === peer) this.picker.finish('STALE_REVISION')
      peer.ready = false
      peer.boundIds = p.rootIds
      peer.syncId = randomUUID()
      peer.revision = p.revision
      peer.expires = Date.now() + 15000
      const {
        rootIds,
        selectableRootIds,
        search,
        fileSearch,
        fileRead,
        reportRead,
        calendarRead,
        calendarWrite,
        calendarId,
        grants,
        ...base
      } = p
      const fileTools = !!peer.conversationDirectories || !!rootIds.length
      send(peer, {
        type: 'policy',
        ...base,
        ...(peer.directories ? { rootIds } : {}),
        ...(peer.conversationDirectories ? { selectableRootIds } : {}),
        grants: grants.filter((g) => peer.calendar || !g.toolId.startsWith('calendar.')),
        ...(peer.calendar ? { calendarRead, calendarWrite, calendarId } : {}),
        ...(peer.files
          ? {
              fileSearch: fileTools && fileSearch,
              fileRead: fileTools && fileRead,
              reportRead: fileTools && reportRead,
            }
          : !reportRead
            ? { rootId: null }
            : {}),
        ...(peer.search ? { search: fileTools && search } : {}),
        syncId: peer.syncId,
      })
      await this.pushDirectories()
    }
    await this.changed()
  }
  private heartbeat() {
    if (this.timer) return
    this.timer = setInterval(() => {
      for (const peer of this.peers) {
        if (!peer.alive || (!peer.ready && peer.expires <= Date.now())) {
          peer.ws.terminate()
          continue
        }
        peer.alive = false
        peer.ws.ping()
      }
    }, 10000)
    this.timer.unref()
  }
  accept(ws: DeviceWire) {
    if (this.closed || this.peers.size >= 16) return ws.terminate()
    this.heartbeat()
    const peer: Peer = {
      ws,
      nonce: randomBytes(32).toString('hex'),
      alive: true,
      ready: false,
      expires: Date.now() + 15000,
    }
    this.peers.add(peer)
    send(peer, { type: 'challenge', nonce: peer.nonce })
    ws.on('pong', () => {
      peer.alive = true
    })
    ws.on('error', () => ws.terminate())
    ws.on('close', () => {
      this.peers.delete(peer)
      if (this.picker?.peer === peer) this.picker.finish('DEVICE_OFFLINE')
      for (const job of this.pages.values()) if (job.peer === peer) job.finish('DEVICE_OFFLINE')
      for (const job of this.calendarRequests.values()) if (job.peer === peer) job.finish({ code: 'UNKNOWN' })
      if (this.active === peer) this.active = undefined
    })
    ws.on('message', (raw, binary) => {
      if (binary || (!peer.ready && (!Buffer.isBuffer(raw) || raw.length > (peer.device ? 410000 : 8192)))) {
        ws.terminate()
        return
      }
      ws.pause()
      void this.serial(async () => {
        if (ws.readyState !== OPEN || this.closed) return
        const frame = JSON.parse(raw.toString())
        if (!peer.device) await this.hello(peer, frame)
        else if (peer === this.active) await this.message(peer, frame)
        else throw Error('FORBIDDEN')
      }).then(
        () => ws.resume(),
        () => ws.terminate(),
      )
    })
  }
  private async hello(peer: Peer, m: Record<string, unknown>) {
    const { publicKey: key, signature, name } = m
    if (
      Date.now() > peer.expires ||
      m.type !== 'hello' ||
      m.tool !== 'reports.read' ||
      m.version !== '1.0.0' ||
      !label(name) ||
      typeof key !== 'string' ||
      !/^[a-f0-9]{64}$/.test(key) ||
      typeof signature !== 'string' ||
      !/^[a-f0-9]{128}$/.test(signature) ||
      !verify(
        null,
        Buffer.from('aria-v1|' + peer.nonce),
        { key: Buffer.from('302a300506032b6570032100' + key, 'hex'), format: 'der', type: 'spki' },
        Buffer.from(signature, 'hex'),
      )
    )
      throw Error('AUTH_FAILED')
    const root = parseRoot(m.root)
    peer.directories = m.directoryVersion === '1.0.0'
    peer.conversationDirectories = peer.directories && m.conversationDirectoryVersion === '1.0.0'
    peer.fileWrite = peer.conversationDirectories && m.fileWriteVersion === '1.0.0'
    peer.fileMetadata = m.fileMetadataVersion === '1.0.0'
    peer.fileCount = m.fileCountVersion === '1.0.0'
    peer.multipleDirectories = peer.conversationDirectories && m.multipleDirectoryVersion === '1.0.0'
    if (peer.directories) {
      if (!Array.isArray(m.additional) || m.additional.length + (root ? 1 : 0) > 16) throw Error('INVALID_INPUT')
      const ids = new Set(root ? [root.id] : []),
        aliases = new Set(root ? [root.alias] : [])
      peer.additional = m.additional.map((value) => {
        const info = parseRoot(value)
        if (!info || ids.has(info.id) || aliases.has(info.alias)) throw Error('INVALID_INPUT')
        ids.add(info.id)
        aliases.add(info.alias)
        return info
      })
    }
    peer.calendar = m.calendarVersion === '1.0.0'
    peer.systemCalendar = peer.calendar && m.systemCalendar === true
    peer.selected = peer.calendar ? parseRoot(m.calendar ?? null) : null
    peer.files = m.filesVersion === '1.0.0'
    peer.search = m.searchVersion === '1.0.0'
    if (this.localKey && key !== this.localKey) throw Error('AUTH_FAILED')
    let saved = await this.paired()
    if (!saved && this.localKey) {
      // Only the native host can supply this startup identity. Never available on HTTP.
      const id = randomUUID()
      await this.db.transaction(async () => {
        await this.db
          .sql()
          .query('INSERT INTO devices_paired VALUES($1,$2,$3,$4,$5)', [
            this.user,
            id,
            name,
            key,
            root ? JSON.stringify(root) : null,
          ])
        await this.policy.setDevice(id, name, root, peer.selected, peer.systemCalendar, peer.additional)
      })
      saved = { id, name, root, public_key: key }
    }
    if (!saved) {
      const pending = this.pairing
      if (!pending || pending.peer || pending.expiresAt <= Date.now()) {
        send(peer, { type: 'unpaired' })
        peer.ws.close()
        return
      }
      if (typeof m.code !== 'string' || hash(m.code) !== pending.digest) {
        if (++pending.errors >= 5) this.pairing = undefined
        await this.log('device.rejected')
        send(peer, { type: 'unpaired' })
        peer.ws.close()
        return
      }
      peer.device = { public_key: key, id: randomUUID(), name, root }
      peer.expires = pending.expiresAt
      pending.peer = peer
      send(peer, { type: 'pending' })
      return
    }
    if (saved.public_key !== key) {
      send(peer, { type: 'unpaired' })
      peer.ws.close()
      return
    }
    await this.db.transaction(async () => {
      await this.db
        .sql()
        .query('UPDATE devices_paired SET root=$2 WHERE user_id=$1', [this.user, root ? JSON.stringify(root) : null])
      await this.policy.setDevice(saved.id, saved.name, root, peer.selected, peer.systemCalendar, peer.additional)
    })
    this.active?.ws.terminate()
    this.active = peer
    peer.device = { ...saved, root }
    await this.pruneDirectories?.()
    await this.refresh()
  }
  private async message(peer: Peer, m: Record<string, unknown>) {
    if (m.type === 'synced' && m.syncId === peer.syncId && m.revision === peer.revision && peer.expires > Date.now()) {
      peer.ready = true
      peer.ws.emit('synced')
      if (peer.calendar) await this.synced()
      return
    }
    if (m.type === 'directoryPicked') {
      const job = this.picker
      if (!job || job.peer !== peer || job.requestId !== m.requestId) return
      if (!peer.device || m.deviceId !== peer.device.id || job.revision !== m.revision || !this.ready(job.revision))
        return job.finish('STALE_REVISION')
      if (m.code === 'CANCELLED') return job.finish()
      if (m.code !== 'OK') return job.finish(m.code === 'DIRECTORY_LIMIT' ? m.code : 'DIRECTORY_PICK_FAILED')
      if (typeof m.rootId !== 'string' || !/^[a-f0-9]{32}$/.test(m.rootId)) return job.finish('DIRECTORY_PICK_FAILED')
      // 新目录经正常 hello 同步，回执不接受路径或别名，不能授予读权限。
      return job.finish(undefined, m.rootId)
    }
    if (m.type === 'directories' && typeof m.requestId === 'string') {
      const job = this.pages.get(m.requestId)
      if (!job) return
      if (
        job.peer !== peer ||
        m.deviceId !== peer.device?.id ||
        job.revision !== m.revision ||
        !this.ready(job.revision)
      )
        return job.finish('STALE_REVISION')
      const page = m.page as DirectoryPage
      if (
        m.code !== 'OK' ||
        !page ||
        typeof page.identity !== 'string' ||
        !/^[a-f0-9]{64}$/.test(page.identity) ||
        typeof page.more !== 'boolean' ||
        !Array.isArray(page.names) ||
        page.names.length > 128 ||
        (page.more && !page.names.length) ||
        !page.names.every(component)
      )
        return job.finish(m.code === 'ROOT_CHANGED' ? 'ROOT_CHANGED' : 'PERMISSION_DENIED')
      job.finish(undefined, { names: page.names, more: page.more, identity: page.identity })
      return
    }
    if (m.type === 'calendarResult' && typeof m.requestId === 'string') {
      const job = this.calendarRequests.get(m.requestId)
      if (!job) {
        const prior = peer.completed?.get(m.requestId)
        if (prior && prior.callId === m.callId && prior.revision === m.revision && m.deviceId === peer.device?.id) {
          peer.completed!.delete(m.requestId)
          await this.db.transaction(() => this.audit.duplicateReceipt(this.user, prior.callId))
        }
        return
      }
      if (
        peer !== job.peer ||
        m.deviceId !== job.request.deviceId ||
        m.revision !== job.request.revision ||
        m.callId !== job.request.callId
      )
        throw Error('FORBIDDEN')
      const code = m.code
      if (code === 'FREE' && typeof m.start === 'number') job.finish({ code, start: m.start })
      else if (code === 'OK' && typeof m.receiptId === 'string') job.finish({ code, receiptId: m.receiptId })
      else if (
        isCalendarAccessError(code) ||
        code === 'MISSING' ||
        code === 'NOT_EXECUTED' ||
        code === 'PRECONDITION_CHANGED' ||
        code === 'DEADLINE_PASSED' ||
        code === 'PERMISSION_DENIED' ||
        code === 'PARAMS_MISMATCH'
      )
        job.finish({ code })
      else job.finish({ code: 'UNKNOWN' })
      return
    }
    // 连续更新策略时，上一版 ACK 可能仍在路上。仅最新的 syncId 可开启派发。
    if (m.type === 'synced') return
    if (!peer.ready || typeof m.callId !== 'string' || typeof m.attempt !== 'number' || m.deviceId !== peer.device?.id)
      throw Error('FORBIDDEN')
    const f = this.flights.get(keyOf(m.callId, m.attempt))
    if (!f || m.revision !== peer.revision || m.revision !== f.input.revision) {
      send(peer, { type: 'discard', callId: m.callId, attempt: m.attempt })
      return
    }
    if (m.type === 'pendingReceipt') {
      if (!f.received) {
        delete f.chunks
        delete f.bytes
        send(peer, { type: 'resume', callId: m.callId, attempt: m.attempt })
      }
      return
    }
    if (m.type === 'accepted') {
      await f.accepted()
      return
    }
    if (f.received) return
    if (m.type === 'fileChunk' || (m.type === 'result' && (m.offset !== undefined || f.chunks))) {
      const text = m.text
      if (
        f.input.tool !== 'files.read' ||
        m.code !== 'OK' ||
        typeof text !== 'string' ||
        !text ||
        !text.isWellFormed() ||
        text.includes('\0') ||
        Buffer.byteLength(text) > 65536
      )
        return f.finish({ code: 'INVALID_OUTPUT' })
      if (m.offset === 0 && !f.chunks) {
        f.chunks = []
        f.bytes = 0
      }
      if (!f.chunks || m.offset !== f.bytes || f.bytes === undefined || f.chunks.length >= 2048)
        return f.finish({ code: 'INVALID_OUTPUT' })
      f.bytes += Buffer.byteLength(text)
      if (f.bytes > projectTextBudget) return f.finish({ code: 'INVALID_OUTPUT' })
      f.chunks.push(text)
      if (m.type === 'fileChunk') return
      m.text = f.chunks.join('')
    }
    if (m.type !== 'result') return
    f.received = true
    if (f.input.tool === 'files.write') {
      if (m.code !== 'OK') {
        const code =
          typeof m.code === 'string' &&
          [
            'PERMISSION_DENIED',
            'FILE_NOT_FOUND',
            'FILE_EXISTS',
            'FILE_CHANGED',
            'WRITE_FAILED',
            'AMBIGUOUS_PATH',
            'ROOT_CHANGED',
            'FILE_TOO_LARGE',
            'NOT_TEXT',
            'EXPIRED',
          ].includes(m.code)
            ? m.code
            : 'WRITE_UNCERTAIN'
        return f.finish({ code: code === 'EXPIRED' ? 'PERMISSION_EXPIRED' : code })
      }
      const text = f.input.write?.text
      if (text === undefined || m.bytes !== Buffer.byteLength(text) || m.digest !== hash(text))
        return f.finish({ code: 'WRITE_UNCERTAIN' })
      return f.finish({ code: 'OK', data: { bytes: m.bytes, digest: m.digest } })
    }
    if ((f.input.tool === 'reports.search' || f.input.tool === 'files.search') && m.code === 'OK') {
      if (!Array.isArray(m.files) || m.files.length > 64 || typeof m.truncated !== 'boolean' || m.text !== undefined)
        return f.finish({ code: 'INVALID_OUTPUT' })
      const filter = f.input.filter
      if (f.input.tool === 'files.search' && filter && 'mode' in filter && filter.mode === 'count') {
        if (m.files.length || !Number.isSafeInteger(m.count) || Number(m.count) < 0)
          return f.finish({ code: 'INVALID_OUTPUT' })
        return f.finish({
          code: 'OK',
          data: {
            files: [],
            truncated: m.truncated,
            count: m.count,
            ...(m.directories === undefined ? {} : { directories: m.directories }),
          },
        })
      }
      if (filter && 'mode' in filter && (filter.mode === 'list' || filter.mode === 'stat')) {
        const page = m.files as { path?: string; kind?: string }[]
        if (
          page.some((x) => !x || !['file', 'directory'].includes(String(x.kind))) ||
          (filter.mode === 'stat' && (page.length !== 1 || page[0]?.path !== filter.path || m.next !== undefined)) ||
          (filter.mode === 'list' &&
            (page.length > 32 ||
              (m.next !== undefined && (m.next !== page.at(-1)?.path || m.truncated || m.next === filter.after))))
        )
          return f.finish({ code: 'INVALID_OUTPUT' })
        return f.finish({
          code: 'OK',
          data: { files: page, truncated: m.truncated, ...(m.next === undefined ? {} : { next: m.next }) },
        })
      }
      return f.finish({ code: 'OK', data: { files: m.files, truncated: m.truncated } })
    }
    if (
      m.code === 'OK' &&
      typeof m.text === 'string' &&
      m.text.isWellFormed() &&
      !m.text.includes('\0') &&
      (f.input.tool === 'files.read' || Buffer.byteLength(m.text) <= 65536)
    ) {
      f.finish({ code: 'OK', data: { text: m.text } })
    } else {
      const code =
        typeof m.code === 'string' &&
        [
          'PERMISSION_DENIED',
          'FILE_NOT_FOUND',
          'AMBIGUOUS_PATH',
          'ROOT_CHANGED',
          'FILE_TOO_LARGE',
          'NOT_TEXT',
          'INVALID_OUTPUT',
          'EXPIRED',
          'INTERRUPTED',
        ].includes(m.code)
          ? m.code
          : 'INVALID_OUTPUT'
      f.finish({ code })
    }
  }
  async chooseDirectory(principal: Principal, revision: number) {
    this.assertOwner(principal)
    this.db.forbidTransaction('device.chooseDirectory')
    const peer = this.active
    if (!peer?.device || !this.ready(revision)) throw Error('DEVICE_OFFLINE')
    if (!peer.conversationDirectories) throw Error('DEVICE_UPDATE_REQUIRED')
    if (this.picker) throw Error('RATE_LIMITED')
    const requestId = randomUUID()
    await this.db.transaction(async () => {
      const p = await this.policy.sync()
      if (p.revision !== revision || p.deviceId !== peer.device?.id) throw Error('STALE_REVISION')
      if (!(p.fileRead || p.fileSearch || p.reportRead)) throw Error('PERMISSION_DENIED')
      await this.audit.security(this.user, 'directory.requested', revision, principal.assistantId, hash(requestId))
    })
    if (peer !== this.active || !this.ready(revision)) throw Error('DEVICE_OFFLINE')
    if (this.picker) throw Error('RATE_LIMITED')
    return new Promise<{ rootId: string | null }>((resolve, reject) => {
      const timer = setTimeout(() => finish('DIRECTORY_PICK_TIMEOUT'), 120000)
      const finish = (error?: string, id?: string) => {
        clearTimeout(timer)
        delete this.picker
        if (error) reject(Error(error))
        else resolve({ rootId: id ?? null })
      }
      this.picker = { peer, revision, requestId, finish }
      send(peer, { type: 'chooseDirectory', requestId, deviceId: peer.device!.id, revision })
    })
  }
  async browse(principal: Principal, query: DirectoryQuery, verify = false): Promise<DirectoryPage> {
    this.assertOwner(principal)
    this.db.forbidTransaction('device.browse')
    if (
      !query ||
      typeof query.path !== 'string' ||
      [...query.path].length > 512 ||
      (query.path !== '' && (query.path.split('/').length > 32 || !query.path.split('/').every(component))) ||
      (query.after !== undefined && !component(query.after)) ||
      !Number.isSafeInteger(query.revision) ||
      typeof query.rootId !== 'string'
    )
      throw Error('INVALID_MESSAGE')
    const { rootId, path, revision, after = '' } = query
    const peer = this.active
    const p = await this.db.transaction(() => this.policy.sync())
    if (p.revision !== revision) throw Error('STALE_REVISION')
    const forConversation = query.forConversation === true
    if (
      !p.rootIds.includes(rootId) &&
      !(forConversation && peer?.conversationDirectories && p.selectableRootIds.includes(rootId))
    )
      throw Error('PERMISSION_DENIED')
    if (!peer?.device || peer !== this.active || peer.device.id !== p.deviceId || !this.ready(revision))
      throw Error('DEVICE_OFFLINE')
    if (!peer.directories) throw Error('DEVICE_UPDATE_REQUIRED')
    if (this.pages.size >= 8) throw Error('RATE_LIMITED')
    const requestId = randomUUID()
    const page = await new Promise<DirectoryPage>((resolve, reject) => {
      const timer = setTimeout(() => finish('DEVICE_OFFLINE'), 8000)
      const finish = (error?: string, page?: DirectoryPage) => {
        clearTimeout(timer)
        this.pages.delete(requestId)
        if (error || !page) reject(Error(error))
        else resolve(page)
      }
      this.pages.set(requestId, { peer, revision, finish })
      send(peer, {
        type: 'directories',
        requestId,
        deviceId: p.deviceId,
        rootId,
        path,
        revision,
        after,
        verify,
        ...(forConversation && peer.conversationDirectories ? { forConversation: true } : {}),
      })
    })
    await this.db.transaction(async () => {
      if (peer !== this.active || (await this.policy.sync()).revision !== revision) throw Error('STALE_REVISION')
      if (!verify)
        await this.audit.security(this.user, 'directory.browsed', revision, principal.assistantId, page.identity)
    })
    return page
  }
  ready(revision: number) {
    return !!this.active?.ready && this.active.revision === revision && this.active.ws.readyState === OPEN
  }
  supportsFileWrite() {
    return !!this.active?.fileWrite && !!this.active.files
  }
  async read(i: DeviceRead, signal: AbortSignal, onAccepted: () => Promise<void>): Promise<Outcome> {
    this.db.forbidTransaction('device.read')
    const peer = this.active
    if (!peer?.device || !this.ready(i.revision) || i.userId !== this.user) return { code: 'DEVICE_OFFLINE' }
    if (
      i.filter &&
      'mode' in i.filter &&
      ['list', 'stat'].includes(i.filter.mode) &&
      (!peer.fileMetadata || !peer.conversationDirectories)
    )
      return { code: 'DEVICE_UPDATE_REQUIRED' }
    if (
      i.tool === 'files.write' &&
      (!i.write || !i.directory || !i.conversationId || !peer.fileWrite || i.attempt !== 1)
    )
      return { code: 'DEVICE_UPDATE_REQUIRED' }
    if (i.filter && 'mode' in i.filter && i.filter.mode === 'count' && !peer.fileCount)
      return { code: 'DEVICE_UPDATE_REQUIRED' }
    if (i.additional?.length && (!peer.multipleDirectories || !i.directory)) return { code: 'DEVICE_UPDATE_REQUIRED' }
    if (i.directory && !peer.directories) return { code: 'DEVICE_UPDATE_REQUIRED' }
    const scopeId = peer.conversationDirectories && i.directory && i.conversationId ? hash(i.conversationId) : undefined
    if (i.directory && peer.conversationDirectories) {
      const directories = [{ rootId: i.rootId, ...i.directory }, ...(i.additional ?? [])]
      if (
        !scopeId ||
        !directories.every((d) => peer.scopes?.has(hash([scopeId, i.assistantId, d.rootId, d.identity].join(':'))))
      )
        return { code: 'PERMISSION_DENIED' }
    } else if (!peer.boundIds?.includes(i.rootId)) return { code: 'PERMISSION_DENIED' }
    if (i.rootId !== peer.device.root?.id && !(i.directory && peer.additional?.some((r) => r.id === i.rootId)))
      return { code: 'PERMISSION_DENIED' }
    if (signal.aborted) return { code: 'CANCELLED' }
    if (i.tool.startsWith('files.') && !peer.files) return { code: 'DEVICE_UPDATE_REQUIRED' }
    if (i.tool === 'reports.search' && !peer.search) return { code: 'DEVICE_UPDATE_REQUIRED' }
    const dispatch = i.dispatchedAt + i.dispatchTimeoutMs - Date.now()
    if (dispatch <= 0) return { code: 'TIMEOUT', phase: 'dispatch' }
    const deviceId = peer.device.id
    return new Promise((resolve) => {
      const key = keyOf(i.callId, i.attempt)
      let phase: 'dispatch' | 'execution' = 'dispatch'
      const timeout = () => finish({ code: 'TIMEOUT', phase })
      const abort = () => finish({ code: 'CANCELLED' })
      let timer = setTimeout(timeout, dispatch)
      const finish = (out: Outcome) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.flights.delete(key)
        resolve(out)
      }
      const accepted = async () => {
        if (phase === 'execution') return
        phase = 'execution'
        clearTimeout(timer)
        timer = setTimeout(timeout, i.executionTimeoutMs)
        await onAccepted()
      }
      this.flights.set(key, { input: i, finish, accepted, received: false })
      signal.addEventListener('abort', abort, { once: true })
      send(peer, {
        type: i.tool === 'files.write' ? 'write' : 'read',
        ...(i.write ? { write: i.write } : {}),
        deviceId,
        revision: i.revision,
        assistantId: i.assistantId,
        taskId: i.taskId,
        callId: i.callId,
        attempt: i.attempt,
        rootId: i.rootId,
        ...(i.directory ? { directory: i.directory } : {}),
        ...(scopeId ? { scopeId } : {}),
        ...(i.additional?.length ? { additional: i.additional } : {}),
        relativePath: i.relativePath,
        ...(i.filter ? { filter: i.filter } : {}),
        tool: i.tool,
        version: '1.0.0',
        expiresAt: i.dispatchedAt + i.dispatchTimeoutMs,
      })
    })
  }
  async calendar(q: CalendarRequest, signal: AbortSignal): Promise<CalendarResult> {
    this.db.forbidTransaction('device.calendar')
    const peer = this.active
    if (!peer?.device || peer.device.id !== q.deviceId || !peer.ready || peer.ws.readyState !== OPEN || signal.aborted)
      return { code: 'DEVICE_OFFLINE' }
    if (!peer.calendar) return { code: 'DEVICE_UPDATE_REQUIRED' }
    const target = q.calendarId === SYSTEM_CALENDAR_ID ? peer.systemCalendar : peer.selected?.id === q.calendarId
    if (q.mode !== 'lookup' && (!target || !this.ready(q.revision))) return { code: 'PERMISSION_DENIED' }
    const timeout = q.mode === 'lookup' ? 5000 : q.deadline - Date.now()
    if (timeout <= 0) return { code: 'DEADLINE_PASSED' }
    const requestId = randomUUID()
    return new Promise((resolve) => {
      const close = () => finish({ code: 'UNKNOWN' })
      const timer = setTimeout(close, timeout)
      const finish = (result: CalendarResult) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', close)
        this.calendarRequests.delete(requestId)
        if (q.mode !== 'probe') {
          const completed = (peer.completed ??= new Map())
          if (completed.size >= 128) completed.delete(completed.keys().next().value!)
          completed.set(requestId, { callId: q.callId, revision: q.revision })
        }
        resolve(result)
      }
      this.calendarRequests.set(requestId, { peer, request: q, finish })
      signal.addEventListener('abort', close, { once: true })
      send(peer, { type: 'calendar', requestId, ...q })
    })
  }
  acknowledge(callId: string, attempt: number) {
    if (this.active?.ready) send(this.active, { type: 'ack', callId, attempt })
  }
  async close() {
    this.closed = true
    clearInterval(this.timer)
    for (const peer of this.peers) peer.ws.terminate()
    for (const f of this.flights.values()) f.finish({ code: 'CANCELLED' })
    await this.sequence
  }
}
