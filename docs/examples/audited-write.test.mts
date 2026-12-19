import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openExample } from './audited-write.mts'

const enabled = { permissions: { enabled: true } }
const disabled = { permissions: { enabled: false } }

function fixture(config: Parameters<typeof openExample>[1] = enabled) {
  const db = new DatabaseSync(':memory:')
  const { proposals, approvals } = openExample(db, config)
  const notes = () => db.prepare('SELECT title FROM notes').all().map(row => row.title)
  const log = () => db.prepare('SELECT * FROM audit ORDER BY id').all()
  return { db, proposals, approvals, notes, log }
}

test('新库默认关闭助手级授权，每次写入仍需独立确认并审计', () => {
  const db = new DatabaseSync(':memory:')
  const { proposals, approvals } = openExample(db)
  const first = proposals.propose({ title: '私人草稿' })!
  const second = proposals.propose({ title: '另一份' })!
  assert.equal(db.prepare('SELECT count(*) AS n FROM notes').get()?.n, 0)
  assert.equal(approvals.confirm(first.callId), 'CREATED')
  assert.equal(approvals.confirm(first.callId), 'ALREADY_DONE')
  assert.equal(approvals.reject(second.callId), 'REJECTED')
  assert.equal(db.prepare('SELECT count(*) AS n FROM notes').get()?.n, 1)
  const audit = db.prepare('SELECT * FROM audit ORDER BY id').all()
  assert.deepEqual(audit.map(row => row.event), ['write.prepared', 'write.prepared',
    'write.confirmed', 'write.succeeded', 'write.duplicate', 'write.denied'])
  assert.ok(audit.every(row => row.permissions_enabled === 0))
  assert.ok(!JSON.stringify(audit).includes('私人草稿'))
})

test('显式关闭时不能授权或通过提案更换资源、工具和策略', () => {
  const { approvals, proposals, notes, log } = fixture(disabled)
  assert.equal(approvals.grant(), 'PERMISSIONS_DISABLED')
  assert.equal(approvals.revoke(), 'PERMISSIONS_DISABLED')
  assert.deepEqual(log().map(row => row.reason), ['PERMISSIONS_DISABLED', 'PERMISSIONS_DISABLED'])
  for (const extra of [{ resourceId: 'book-2' }, { toolId: 'file.write' }, enabled]) {
    assert.equal(proposals.propose({ title: '草稿', ...extra }), null)
  }
  assert.ok(proposals.propose({ title: '草稿' }))
  assert.deepEqual(notes(), [])
})

test('配置非法时拒绝加载，不能将已有策略降级为关闭', () => {
  const { db, proposals, log } = fixture()
  for (const permissions of [null, false, [], { enabled: 'false' }, { enabled: 1 }, { enabled: null }, { enable: true }]) {
    // 模拟配置文件解析后的非类型安全值。
    const input: unknown = { permissions }
    assert.throws(() => openExample(db, input as typeof enabled), /INVALID_PERMISSIONS_CONFIG/)
  }
  assert.equal(proposals.propose({ title: '未授权' }), null)
  assert.equal(log().at(-1)?.reason, 'NO_GRANT')
})

test('初始缺省为关闭，重启时读取已保存的开关，不会自动降级', () => {
  const { db, proposals, notes } = fixture({ permissions: {} })
  assert.ok(proposals.propose({ title: '待确认' }))
  openExample(db, enabled)
  const resumed = openExample(db)
  assert.equal(resumed.proposals.propose({ title: '未授权' }), null)
  openExample(db, {})
  openExample(db, { permissions: {} })
  assert.equal(proposals.propose({ title: '未提交新开关' }), null)
  assert.deepEqual(notes(), [])
})

test('配置必须为对象，不能通过错误类型或拼错字段改变开关', () => {
  const { db, proposals } = fixture()
  for (const input of [null, 0, [], { permission: { enabled: false } }]) {
    assert.throws(() => openExample(db, input as unknown as typeof enabled), /INVALID_PERMISSIONS_CONFIG/)
  }
  assert.equal(proposals.propose({ title: '未授权' }), null)
})

test('关闭助手级授权时审计失败仍阻止写入', () => {
  const { db, proposals, approvals, notes } = fixture(disabled)
  const card = proposals.propose({ title: '待确认' })!
  db.exec("CREATE TRIGGER skip_confirm BEFORE INSERT ON audit WHEN NEW.event='write.confirmed' BEGIN SELECT RAISE(IGNORE); END")
  assert.throws(() => approvals.confirm(card.callId), /AUDIT_UNAVAILABLE/)
  assert.deepEqual(notes(), [])
})

test('已有策略丢失时停止执行，重开不能套用新库默认值', () => {
  const { db, notes } = fixture()
  db.exec('DELETE FROM policy')
  assert.throws(() => openExample(db), /POLICY_UNAVAILABLE/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM policy').get()?.n, 0)
  assert.deepEqual(notes(), [])
})

test('切换策略使旧卡失效，旧实例也使用当前策略，重新开启不复用旧授权', () => {
  const { db, proposals, approvals, notes, log } = fixture(disabled)
  const first = proposals.propose({ title: '原草稿' })!
  const strict = openExample(db, enabled)
  assert.equal(proposals.propose({ title: '未授权' }), null)
  strict.approvals.grant()
  assert.equal(approvals.confirm(first.callId), 'STALE_GRANT')
  const second = proposals.propose({ title: '已授权' })!
  openExample(db, disabled)
  assert.equal(strict.approvals.confirm(second.callId), 'STALE_GRANT')
  openExample(db, enabled)
  assert.equal(proposals.propose({ title: '仍须授权' }), null)
  assert.deepEqual(notes(), [])
  const changes = log().filter(row => row.event === 'settings.changed')
  assert.deepEqual(changes.map(row => row.permissions_enabled), [1, 0, 1])
  assert.ok(changes.every(row => row.user_id === 'user-1' && row.assistant_id === null &&
    row.tool_id === null && row.resource_id === null && row.call_id === null))
})

test('加载相同配置保留有效卡，变更配置时审计失败则整个变更回滚', () => {
  const { db, proposals, approvals, log } = fixture()
  approvals.grant()
  const card = proposals.propose({ title: '草稿' })!
  openExample(db, enabled)
  db.exec("CREATE TRIGGER skip_change BEFORE INSERT ON audit WHEN NEW.event='settings.changed' BEGIN SELECT RAISE(IGNORE); END")
  assert.throws(() => openExample(db, disabled), /AUDIT_UNAVAILABLE/)
  assert.equal(approvals.confirm(card.callId), 'CREATED')
  assert.equal(log().at(-1)?.permissions_enabled, 1)
})

test('模型只有提议入口，不能提交授权或确认字段', () => {
  const { proposals, notes, log } = fixture()
  assert.deepEqual(Object.keys(proposals), ['propose'])
  assert.equal(proposals.propose({ title: '草稿', confirmed: true, grant: true }), null)
  assert.deepEqual(notes(), [])
  assert.equal(log().at(-1)?.reason, 'INVALID_PROPOSAL')
})

test('拒绝缺少授权的写入并记录原因，授权本身不会写入', () => {
  const { proposals, approvals, notes, log } = fixture()
  assert.equal(proposals.propose({ title: '草稿' }), null)
  assert.equal(log().at(-1)?.reason, 'NO_GRANT')
  approvals.grant()
  assert.ok(proposals.propose({ title: '草稿' }))
  assert.deepEqual(notes(), [])
})

test('撤销再授权不会复活旧确认卡', () => {
  const { proposals, approvals, notes, log } = fixture()
  approvals.grant()
  const card = proposals.propose({ title: '计划' })!
  approvals.revoke()
  approvals.grant()
  assert.equal(approvals.confirm(card.callId), 'STALE_GRANT')
  assert.deepEqual(notes(), [])
  assert.ok(log().some(row => row.event === 'permission.revoked'))
})

test('同一确认只写一次，重放和成功都可追溯，审计不含笔记标题', () => {
  const { proposals, approvals, notes, log } = fixture()
  approvals.grant()
  const card = proposals.propose({ title: '不要进入日志的私人内容' })!
  assert.equal(approvals.confirm(card.callId), 'CREATED')
  assert.equal(approvals.confirm(card.callId), 'ALREADY_DONE')
  assert.deepEqual(notes(), ['不要进入日志的私人内容'])
  assert.deepEqual(log().filter(row => row.call_id === card.callId).map(row => row.event),
    ['write.prepared', 'write.confirmed', 'write.succeeded', 'write.duplicate'])
  assert.ok(!JSON.stringify(log()).includes('私人内容'))
})

test('用户拒绝或确认过期后均不可写入', () => {
  const { db, proposals, approvals, notes } = fixture()
  approvals.grant()
  const first = proposals.propose({ title: '草稿' })!
  approvals.reject(first.callId)
  assert.equal(approvals.confirm(first.callId), 'REJECTED')
  const second = proposals.propose({ title: '新草稿' })!
  db.prepare('UPDATE pending SET expires_at = 0 WHERE call_id = ?').run(second.callId)
  assert.equal(approvals.confirm(second.callId), 'EXPIRED')
  assert.deepEqual(notes(), [])
})

test('记录成功日志失败时，笔记与确认消费一起回滚', () => {
  const { db, proposals, approvals, notes, log } = fixture()
  approvals.grant()
  const card = proposals.propose({ title: '草稿' })!
  db.exec(`CREATE TRIGGER audit_fault BEFORE INSERT ON audit WHEN NEW.event = 'write.succeeded'
           BEGIN SELECT RAISE(ABORT, 'audit down'); END`)
  assert.throws(() => approvals.confirm(card.callId), /audit down/)
  assert.deepEqual(notes(), [])
  assert.equal(db.prepare('SELECT state FROM pending').get()?.state, 'pending')
  assert.ok(!log().some(row => row.event === 'write.confirmed'))
  assert.equal(log().at(-1)?.event, 'write.failed')
})

test('审计插入被静默忽略时，授权不能生效', () => {
  const { db, proposals, approvals } = fixture()
  db.exec(`CREATE TRIGGER skip_grant BEFORE INSERT ON audit WHEN NEW.event = 'permission.granted'
           BEGIN SELECT RAISE(IGNORE); END`)
  assert.throws(() => approvals.grant(), /AUDIT_UNAVAILABLE/)
  assert.equal(proposals.propose({ title: '草稿' }), null)
})

test('提交时只能使用库中的已审批提案，未知调用标识不进入日志', () => {
  const { proposals, approvals, notes, log } = fixture()
  approvals.grant()
  const card = proposals.propose({ title: '原始草稿' })!
  card.title = '其他内容'
  assert.equal(approvals.confirm('invalid-private-input'), 'UNKNOWN_CALL')
  assert.ok(!JSON.stringify(log()).includes('invalid-private-input'))
  approvals.confirm(card.callId)
  assert.deepEqual(notes(), ['原始草稿'])
})

test('执行器没有写入业务数据时不能记录成功', () => {
  const { db, proposals, approvals, notes, log } = fixture()
  approvals.grant()
  const card = proposals.propose({ title: '草稿' })!
  db.exec('CREATE TRIGGER skip_note BEFORE INSERT ON notes BEGIN SELECT RAISE(IGNORE); END')
  assert.throws(() => approvals.confirm(card.callId), /WRITE_FAILED/)
  assert.deepEqual(notes(), [])
  assert.ok(!log().some(row => row.event === 'write.succeeded'))
})

test('审计不可用时仍能撤销权限，恢复后补记原撤销记录', () => {
  const { db, proposals, approvals, notes, log } = fixture()
  approvals.grant()
  const card = proposals.propose({ title: '草稿' })!
  db.exec("CREATE TRIGGER skip_revoke BEFORE INSERT ON audit WHEN NEW.event='permission.revoked' BEGIN SELECT RAISE(IGNORE); END")
  assert.equal(approvals.revoke(), 'AUDIT_PENDING')
  db.exec('DROP TRIGGER skip_revoke')
  const resumed = openExample(db, enabled)
  assert.equal(resumed.approvals.confirm(card.callId), 'STALE_GRANT')
  assert.deepEqual(notes(), [])
  assert.equal(log().filter(row => row.event === 'permission.revoked').length, 1)
})
