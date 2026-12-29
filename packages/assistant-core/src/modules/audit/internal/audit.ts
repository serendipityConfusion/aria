import type { AuditItem } from '@aria/contracts'
import type { Database } from '../../../platform/db.js'
import type { Migration } from '../../../platform/migrate.js'
import type { Scope } from '../../../platform/scope.js'
import type { AuditWriter, AuditReader, AuditInput, DeletionAudit } from '../contract/index.js'
export const auditMigrations: Migration[] = [
  {
    id: 'audit/001_read',
    statements: [
      `CREATE TABLE audit_events (
seq bigserial PRIMARY KEY, time timestamptz NOT NULL DEFAULT now(),user_id text NOT NULL, assistant_id text NOT NULL,conversation_id text NOT NULL,
task_id text NOT NULL,call_id text NOT NULL,tool_id text NOT NULL,version text NOT NULL,
attempt int NOT NULL,policy_revision int NOT NULL, event text NOT NULL CHECK(event IN ('tool.allowed','tool.denied','tool.dispatched','tool.retry','tool.succeeded','tool.failed','tool.cancelled')),code text NOT NULL)`,
      'CREATE INDEX audit_scope ON audit_events(user_id,assistant_id,conversation_id,seq)',
      'CREATE INDEX audit_call ON audit_events(call_id,seq)',
      `CREATE FUNCTION reject_audit_changes() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'APPEND_ONLY'; END $$`,
      'CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_audit_changes()',
    ],
  },
  {
    id: 'audit/002_deletions',
    statements: [
      `CREATE TABLE audit_deletions (
        conversation_id text PRIMARY KEY, user_id text NOT NULL, assistant_id text NOT NULL,
        deleted_at timestamptz NOT NULL DEFAULT now())`,
      'CREATE TRIGGER deletion_append_only BEFORE UPDATE OR DELETE ON audit_deletions FOR EACH ROW EXECUTE FUNCTION reject_audit_changes()',
    ],
  },
  {
    id: 'audit/003_security',
    statements: [
      `CREATE TABLE audit_security(seq bigserial PRIMARY KEY, time timestamptz NOT NULL DEFAULT now(),user_id text NOT NULL,assistant_id text,revision int NOT NULL,event text NOT NULL,reference text)`,
      'CREATE TRIGGER security_append_only BEFORE UPDATE OR DELETE ON audit_security FOR EACH ROW EXECUTE FUNCTION reject_audit_changes()',
    ],
  },
  {
    id: 'audit/004_writes',
    statements: [
      'ALTER TABLE audit_events DROP CONSTRAINT audit_events_event_check',
      "ALTER TABLE audit_events ADD CONSTRAINT audit_events_event_check CHECK(event IN ('tool.allowed','tool.denied','tool.dispatched','tool.retry','tool.succeeded','tool.failed','tool.cancelled','write.prepared','write.confirmed','write.denied','write.invalidated','write.dispatching','write.succeeded','write.failed','write.unknown','write.reconciled','write.duplicate','write.checked','write.lookup'))",
    ],
  },
  { id: 'audit/005_calendar_evidence', statements: ['ALTER TABLE audit_events ADD COLUMN evidence jsonb'] },
]
export class Audit implements AuditWriter, AuditReader, DeletionAudit {
  constructor(private db: Database) {}
  async security(
    userId: string,
    event: import('../contract/index.js').SecurityEvent,
    revision: number,
    assistantId?: string,
    reference?: string,
  ) {
    const sql = this.db.requireTransaction('audit.security')
    try {
      const result = await sql.query(
        'INSERT INTO audit_security(user_id,assistant_id,revision,event,reference) VALUES($1,$2,$3,$4,$5)',
        [userId, assistantId ?? null, revision, event, reference ?? null],
      )
      if (result.affectedRows !== 1) throw Error()
    } catch {
      throw Error('AUDIT_FAILED')
    }
  }
  async history(userId: string, pluginAssistant?: string) {
    return (
      await this.db.sql().query<import('@aria/contracts').SecurityEntry>(
        // 先分开设备和指定助手的插件配置记录，再各自取最近 50 条。
        `SELECT time,event,revision,assistant_id AS "assistantId",reference FROM audit_security
           WHERE user_id=$1 AND (
             ($2::text IS NULL AND event NOT LIKE 'model.%' AND event NOT LIKE 'plugin.%' AND event NOT LIKE 'tool.%'
               AND (event NOT LIKE 'permission.%' OR event LIKE 'permission.shell.%' OR event IN ('permission.revoked','permission.directory')))
             OR (assistant_id=$2 AND (event LIKE 'plugin.%' OR event LIKE 'tool.%'))
           ) ORDER BY seq DESC LIMIT 50`,
        [userId, pluginAssistant ?? null],
      )
    ).rows
  }
  // Before per-request bindings, model selections were recorded in the same transaction as route changes.
  async conversationRoutes(scope: Scope) {
    const { rows } = await this.db.sql().query<{ time: string; reference: string }>(
      `SELECT time,reference FROM audit_security
       WHERE user_id=$1 AND assistant_id=$2 AND event='model.conversation'
       AND position($3 in reference)>0 ORDER BY time,seq`,
      [scope.userId, scope.assistantId, scope.conversationId],
    )
    return rows.flatMap(({ time, reference }) => {
      try {
        const entry = JSON.parse(reference)
        if (entry.conversationId !== scope.conversationId) return []
        const binding = typeof entry.id === 'string' && entry.id.startsWith('local:') ? entry.id : null
        return [{ at: new Date(time).getTime(), binding }]
      } catch {
        return []
      }
    })
  }
  async modelHistory(userId: string) {
    return (
      await this.db.sql().query<import('@aria/contracts').SecurityEntry>(
        `SELECT time,event,revision,assistant_id AS "assistantId",reference FROM audit_security
       WHERE user_id=$1 AND event LIKE 'model.%' AND event <> 'model.conversation' ORDER BY seq DESC LIMIT 50`,
        [userId],
      )
    ).rows
  }
  async recordDeletion(scope: Scope) {
    const sql = this.db.requireTransaction('audit.recordDeletion')
    const saved = await sql.query(
      'INSERT INTO audit_deletions(conversation_id,user_id,assistant_id) VALUES($1,$2,$3)',
      [scope.conversationId, scope.userId, scope.assistantId],
    )
    if (saved.affectedRows !== 1) throw Error('AUDIT_FAILED')
  }
  async duplicateReceipt(userId: string, callId: string) {
    // 只引用已经登记过的写入，身份和参数均不从回执中提取。
    const sql = this.db.requireTransaction('audit.duplicateReceipt')
    const result = await sql.query(
      `INSERT INTO audit_events(user_id,assistant_id,conversation_id,task_id,call_id,tool_id,version,attempt,policy_revision,event,code,evidence)
 SELECT user_id,assistant_id,conversation_id,task_id,call_id,tool_id,version,attempt,policy_revision,'write.duplicate','LATE_OR_REPEATED',evidence
 FROM audit_events WHERE user_id=$1 AND call_id=$2 AND event='write.dispatching' LIMIT 1`,
      [userId, callId],
    )
    if (result.affectedRows !== 1) throw Error('AUDIT_FAILED')
  }
  async append(a: AuditInput) {
    const sql = this.db.requireTransaction('audit.append')
    try {
      const result = await sql.query(
        `INSERT INTO audit_events(user_id,assistant_id,conversation_id,task_id,call_id,tool_id,version,attempt,policy_revision,event,code,evidence)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          a.scope.userId,
          a.scope.assistantId,
          a.scope.conversationId,
          a.taskId,
          a.callId,
          a.toolId,
          a.version,
          a.attempt,
          a.policyRevision,
          a.event,
          a.code,
          a.evidence ? JSON.stringify(a.evidence) : null,
        ],
      )
      if (result.affectedRows !== 1) throw Error()
    } catch {
      throw Error('AUDIT_FAILED')
    }
  }
  async search(scope: Scope) {
    const rows = await this.db.sql().query<AuditItem>(
      `SELECT time,task_id AS "taskId",call_id AS "callId",tool_id AS "toolId",version,attempt,policy_revision AS "policyRevision",event,code,evidence
 FROM audit_events WHERE user_id=$1 AND assistant_id=$2 AND conversation_id=$3
 AND NOT EXISTS (SELECT 1 FROM audit_deletions WHERE conversation_id=$3) ORDER BY seq`,
      [scope.userId, scope.assistantId, scope.conversationId],
    )
    return rows.rows
  }
}
