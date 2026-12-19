import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

type AccessSettings = { permissions?: { enabled?: boolean } }

function readEnabled(settings: AccessSettings): boolean | undefined {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
      Object.keys(settings).some(key => key !== 'permissions')) {
    throw new Error('INVALID_PERMISSIONS_CONFIG')
  }
  if (!Object.hasOwn(settings, 'permissions')) return undefined
  const { permissions } = settings
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions) ||
      Object.keys(permissions).some(key => key !== 'enabled')) {
    throw new Error('INVALID_PERMISSIONS_CONFIG')
  }
  if (!Object.hasOwn(permissions, 'enabled')) return undefined
  if (typeof permissions.enabled !== 'boolean') throw new Error('INVALID_PERMISSIONS_CONFIG')
  return permissions.enabled
}

// 示例库只绑定一个用户、助手、笔记本和工具。只有可信设置入口可传入新配置。
export function openExample(db: DatabaseSync, settings?: AccessSettings) {
  const enabled = settings === undefined ? undefined : readEnabled(settings)
  const schema = `
    CREATE TABLE IF NOT EXISTS policy (
      id INTEGER PRIMARY KEY CHECK(id=1), permissions_enabled INTEGER NOT NULL CHECK(permissions_enabled IN (0,1)),
      granted INTEGER NOT NULL CHECK(granted IN (0,1) AND granted <= permissions_enabled), revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS revocations (revision INTEGER PRIMARY KEY, at_utc TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS pending (
      call_id TEXT PRIMARY KEY, title TEXT NOT NULL, revision INTEGER, expires_at INTEGER,
      state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','rejected','done'))
    );
    CREATE TABLE IF NOT EXISTS notes (call_id TEXT PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY, at_utc TEXT DEFAULT CURRENT_TIMESTAMP,
      actor TEXT NOT NULL, event TEXT NOT NULL, call_id TEXT, reason TEXT NOT NULL,
      user_id TEXT DEFAULT 'user-1', assistant_id TEXT DEFAULT 'work',
      resource_id TEXT DEFAULT 'book-1', tool_id TEXT DEFAULT 'note.create',
      permissions_enabled INTEGER NOT NULL, policy_revision INTEGER NOT NULL
    );
  `
  function record(actor: string, event: string, reason: string, callId: string | null = null) {
    const row = db.prepare(`INSERT INTO audit(actor,event,reason,call_id,permissions_enabled,policy_revision)
                SELECT ?,?,?,?,permissions_enabled,revision FROM policy WHERE id=1`).run(actor, event, reason, callId)
    if (row.changes !== 1) throw new Error('AUDIT_UNAVAILABLE')
  }
  function transaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }
  function flushRevocations() {
    const expected = db.prepare('SELECT count(*) AS count FROM revocations').get()!.count
    if (!expected) return
    const logged = db.prepare(`INSERT INTO audit(actor,event,reason,permissions_enabled,policy_revision,at_utc)
      SELECT 'user','permission.revoked','USER_ACTION',1,revision,at_utc FROM revocations ORDER BY revision`).run()
    if (logged.changes !== expected) throw new Error('AUDIT_UNAVAILABLE')
    db.exec('DELETE FROM revocations')
  }
  // 新库默认关闭。重开时未提交新配置则沿用已保存值。切换后旧授权和旧确认均失效。
  transaction(() => {
    const fresh = !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get()
    db.exec(schema)
    if (fresh) db.exec('INSERT INTO policy VALUES (1, 0, 0, 0)')
    const current = db.prepare('SELECT permissions_enabled FROM policy WHERE id=1').get()
    if (!current) throw new Error('POLICY_UNAVAILABLE')
    flushRevocations()
    if (enabled === undefined) return
    const mode = Number(enabled)
    if (current.permissions_enabled === mode) return
    const updated = db.prepare('UPDATE policy SET permissions_enabled=?, granted=0, revision=revision+1 WHERE id=1').run(mode)
    if (updated.changes !== 1) throw new Error('SETTINGS_UPDATE_FAILED')
    // 开关属于用户，日志不能错误归属到某个助手或工具。
    const logged = db.prepare(`INSERT INTO audit(actor,event,reason,assistant_id,resource_id,tool_id,permissions_enabled,policy_revision)
      SELECT 'user','settings.changed',?,NULL,NULL,NULL,permissions_enabled,revision FROM policy WHERE id=1`)
      .run(enabled ? 'PERMISSIONS_ENABLED' : 'PERMISSIONS_DISABLED')
    if (logged.changes !== 1) throw new Error('AUDIT_UNAVAILABLE')
  })

  function updatePermission(granted: boolean) {
    if (db.prepare('SELECT permissions_enabled FROM policy WHERE id=1').get()?.permissions_enabled === 0) {
      record('user', 'permission.denied', 'PERMISSIONS_DISABLED')
      return null
    }
    const row = db.prepare('UPDATE policy SET granted=?, revision=revision+1 WHERE id=1 RETURNING revision').get(Number(granted))
    if (!row) throw new Error('GRANT_UPDATE_FAILED')
    return row.revision
  }
  function grant() {
    return transaction(() => {
      flushRevocations()
      if (updatePermission(true) === null) return 'PERMISSIONS_DISABLED'
      record('user', 'permission.granted', 'USER_ACTION')
      return 'GRANTED'
    })
  }
  function revoke() {
    // 撤权和待补日志先一起落库，审计故障不能恢复旧授权。
    const revoked = transaction(() => {
      const revision = updatePermission(false)
      if (revision === null) return false
      const saved = db.prepare('INSERT INTO revocations(revision) VALUES (?)').run(revision)
      if (!saved.changes) throw new Error('REVOCATION_FAILED')
      return true
    })
    if (!revoked) return 'PERMISSIONS_DISABLED'
    try {
      transaction(flushRevocations)
      return 'REVOKED'
    } catch {
      return 'AUDIT_PENDING'
    }
  }
  function propose(input: unknown) {
    return transaction(() => {
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).length !== 1 || !Object.hasOwn(input, 'title') ||
          !('title' in input) || typeof input.title !== 'string' ||
          !input.title.trim() || input.title.length > 160) {
        record('policy', 'write.denied', 'INVALID_PROPOSAL')
        return null
      }
      const callId = randomUUID()
      const title = input.title.trim()
      const inserted = db.prepare(`INSERT INTO pending(call_id,title,revision,expires_at)
        SELECT ?,?,revision,unixepoch()+300 FROM policy WHERE id=1 AND (permissions_enabled=0 OR granted=1)`).run(callId, title)
      if (!inserted.changes) {
        record('policy', 'write.denied', 'NO_GRANT', callId)
        return null
      }
      record('policy', 'write.prepared', 'AWAITING_USER', callId)
      return { callId, title }
    })
  }
  function decide(callId: string, approve: boolean) {
    try {
      return transaction(() => {
        const card = db.prepare(`SELECT state, expires_at <= unixepoch() AS expired,
            EXISTS(SELECT 1 FROM policy WHERE id=1 AND (permissions_enabled=0 OR granted=1)
                   AND revision=pending.revision) AS allowed
          FROM pending WHERE call_id=?`).get(callId)
        if (!card) {
          record('policy', 'write.denied', 'UNKNOWN_CALL')
          return 'UNKNOWN_CALL'
        }
        if (card.state === 'done') {
          record('policy', 'write.duplicate', 'ALREADY_DONE', callId)
          return 'ALREADY_DONE'
        }
        if (!approve || card.state === 'rejected' || card.expired || !card.allowed) {
          const reason = !approve || card.state === 'rejected' ? 'REJECTED' : card.expired ? 'EXPIRED' : 'STALE_GRANT'
          const updated = db.prepare("UPDATE pending SET state='rejected' WHERE call_id=?").run(callId)
          if (updated.changes !== 1) throw new Error('REJECTION_FAILED')
          record(approve ? 'policy' : 'user', 'write.denied', reason, callId)
          return reason
        }
        record('user', 'write.confirmed', 'USER_ACTION', callId)
        const created = db.prepare('INSERT INTO notes SELECT call_id,title FROM pending WHERE call_id=?').run(callId)
        const consumed = db.prepare("UPDATE pending SET state='done' WHERE call_id=? AND state='pending'").run(callId)
        if (created.changes !== 1 || consumed.changes !== 1) throw new Error('WRITE_FAILED')
        record('executor', 'write.succeeded', 'CREATED', callId)
        return 'CREATED'
      })
    } catch (error) {
      // 先回滚原事务，再独立记录失败。审计库整体不可用时只输出固定告警。
      try {
        const known = db.prepare('SELECT call_id FROM pending WHERE call_id=?').get(callId)
        record('executor', 'write.failed', 'TRANSACTION_FAILED', known ? callId : null)
      } catch {
        console.error('AUDIT_UNAVAILABLE')
      }
      throw error
    }
  }
  return {
    proposals: { propose },
    approvals: {
      grant, revoke,
      confirm: (id: string) => decide(id, true),
      reject: (id: string) => decide(id, false),
    },
  }
}

if (import.meta.main) {
  const db = new DatabaseSync(':memory:')
  const basic = openExample(db)
  const first = basic.proposals.propose({ title: '默认模式示例' })!
  basic.approvals.confirm(first.callId)
  const { proposals, approvals } = openExample(db, { permissions: { enabled: true } })
  proposals.propose({ title: '示例笔记' })
  approvals.grant()
  const card = proposals.propose({ title: '示例笔记' })!
  approvals.confirm(card.callId)
  approvals.confirm(card.callId)
  approvals.revoke()
  for (const row of db.prepare('SELECT * FROM audit ORDER BY id').all()) {
    console.log(JSON.stringify(row))
  }
  db.close()
}
