import { createHash, randomUUID } from 'node:crypto'
import type { Principal, RootInfo, PermissionCard, DirectoryTarget } from '@aria/contracts'
import type { Scope } from '../../../platform/scope.js'
import type { Database } from '../../../platform/db.js'
import type { Migration } from '../../../platform/migrate.js'
import { fingerprint } from '../../../platform/hash.js'
import type { SecurityAudit, SecurityEvent } from '../../audit/contract/index.js'
import { SYSTEM_CALENDAR_ID } from '../contract/index.js'
import type {
  FileScopePolicy,
  DeviceAccess,
  ReadAccess,
  PermissionLifecycle,
  Resource,
  Grant,
  PluginPolicy,
  ModelPolicy,
} from '../contract/index.js'

export const accessMigrations: Migration[] = [
  {
    id: 'access/002_local_policy',
    statements: ['CREATE TABLE access_policies(user_id text PRIMARY KEY,revision int NOT NULL,digest text NOT NULL)'],
  },
  {
    id: 'access/003_permissions',
    statements: [
      `ALTER TABLE access_policies ADD COLUMN enabled boolean NOT NULL DEFAULT false,
    ADD COLUMN generation int NOT NULL DEFAULT 1,ADD COLUMN device_id text,ADD COLUMN name text,ADD COLUMN root jsonb,ADD COLUMN bound boolean NOT NULL DEFAULT false`,
      `CREATE TABLE access_grants(grant_id text PRIMARY KEY,user_id text NOT NULL,assistant_id text NOT NULL,
     tool_id text NOT NULL,resource text NOT NULL,resource_hash text NOT NULL,path_hash text NOT NULL,
     choice text NOT NULL CHECK(choice IN ('once','task','always')),conversation_id text NOT NULL,task_id text NOT NULL,call_id text NOT NULL)`,
      'CREATE INDEX access_grant_lookup ON access_grants(user_id,assistant_id,tool_id,resource_hash)',
      'CREATE TABLE access_sensitive(conversation_id text PRIMARY KEY,user_id text NOT NULL,assistant_id text NOT NULL,generation int NOT NULL)',
    ],
  },
  {
    id: 'access/004_calendar',
    statements: [
      'ALTER TABLE access_policies ADD COLUMN calendar jsonb,ADD COLUMN calendar_bound boolean NOT NULL DEFAULT false',
    ],
  },
  {
    id: 'access/005_plugin_preferences',
    statements: [`ALTER TABLE access_policies ADD COLUMN disabled jsonb NOT NULL DEFAULT '{}'::jsonb`],
  },
  {
    id: 'access/006_conversation_directories',
    statements: [
      "ALTER TABLE access_policies ADD COLUMN additional jsonb NOT NULL DEFAULT '[]'",
      "ALTER TABLE access_sensitive ADD COLUMN files_only boolean NOT NULL DEFAULT false, ADD COLUMN roots jsonb NOT NULL DEFAULT '[]'",
      `CREATE TABLE access_directories(conversation_id text PRIMARY KEY,user_id text NOT NULL,assistant_id text NOT NULL,
        version int NOT NULL,device_id text,root_id text,directory jsonb,revoked boolean NOT NULL DEFAULT false)`,
    ],
  },
  {
    id: 'access/007_multiple_directories',
    statements: ["ALTER TABLE access_directories ADD COLUMN additional jsonb NOT NULL DEFAULT '[]'"],
  },
  {
    id: 'access/008_pruned_scope',
    statements: ['ALTER TABLE access_directories ADD COLUMN pruned boolean NOT NULL DEFAULT false'],
  },
  {
    id: 'access/009_shell_expiry',
    statements: [
      'ALTER TABLE access_grants ADD COLUMN expires_at timestamptz, ADD COLUMN uses integer NOT NULL DEFAULT 0, ADD COLUMN last_used_at timestamptz',
    ],
  },
]
// Only fixed read-only commands with no shell syntax, user input or external dependencies.
function reusable(r: Resource) {
  return (
    r.skillId === 'shell.run' &&
    r.localTool === 'shell' &&
    r.shellMode === 'read' &&
    !r.managedShell &&
    !!r.binding &&
    r.params.stdin === '' &&
    typeof r.params.command === 'string' &&
    /^(?:pwd|ls(?: -[lah]{1,3})?|(?:cat|wc -l|head|tail) [a-zA-Z0-9_][a-zA-Z0-9_.-]{0,119})$/.test(r.params.command)
  )
}
type Selection = {
  pruned: boolean
  additional: DirectoryTarget[]
  version: number
  device_id: string | null
  root_id: string | null
  directory: import('@aria/contracts').DirectoryRef | null
  revoked: boolean
}
type Policy = {
  additional: (RootInfo & { bound: boolean })[]
  disabled: Record<string, string[]>
  revision: number
  generation: number
  enabled: boolean
  device_id: string | null
  name: string | null
  root: RootInfo | null
  calendar: RootInfo | null
  calendar_bound: boolean
  bound: boolean
}
type PolicyService = {
  pruneSubdirectories(check: (targets: DirectoryTarget[]) => Promise<Set<string>>): Promise<boolean>
} & FileScopePolicy &
  DeviceAccess &
  ReadAccess &
  PermissionLifecycle &
  PluginPolicy &
  ModelPolicy
export async function localPolicy(
  db: Database,
  owner: Principal,
  profileFor: (scope: Scope) => {
    deviceAllowed: boolean
    profileId: string
    compactProfile: string
    destination: string
  },
  routing: () => { recipient: string; destination: string; previousDemo?: boolean },
  bindings: string[],
  enabled: string[],
  audit: SecurityAudit,
  assistants: string[],
  installedTools: string[],
  // Conversation plugins have no device bindings. Registering one must not
  // invalidate existing directory or calendar grants on the next upgrade.
  conversationPluginId?: string,
): Promise<PolicyService> {
  const user = owner.userId
  const bound = new Set(bindings)
  const available = (id: string) => bound.has(id) && enabled.includes(id.split('.')[0]!)
  const calendarEnabled = available('calendar.create') || available('calendar.free_busy')
  const canBind = available('reports.read') || available('files.search') || available('files.read')
  const selectsFiles =
    (available('files.search') && available('files.read')) || (available('reports.search') && available('reports.read'))
  const config = {
    owner,
    recipient: routing().recipient,
    ...(selectsFiles ? { fileSelection: 1 } : {}),
    bindings: [...bound].sort(),
    enabled: [...enabled].sort(),
  }
  const digest = fingerprint(config)
  await db.transaction(async () => {
    const sql = db.sql()
    // 仅从离线演示迁到无模型，工具、用户和目录边界均未变。其他变更仍走原撤销流程。
    if (routing().previousDemo) {
      await sql.query('UPDATE access_policies SET digest=$2 WHERE user_id=$1 AND digest=$3', [
        user,
        digest,
        fingerprint({ ...config, recipient: 'demo' }),
      ])
    }
    // 旧部署只新增独立日历能力时，文件授权边界没有变化。日历访问由 Mac 在使用时请求。
    if (calendarEnabled) {
      const previous = fingerprint({
        ...config,
        bindings: config.bindings.filter((id) => !id.startsWith('calendar.')),
        enabled: config.enabled.filter((id) => id !== 'calendar'),
      })
      const upgrade = await sql.query<{ revision: number }>(
        'UPDATE access_policies SET digest=$2,revision=revision+1 WHERE user_id=$1 AND digest=$3 AND calendar_bound=false RETURNING revision',
        [user, digest, previous],
      )
      if (upgrade.rows[0]) await audit.security(user, 'settings.changed', upgrade.rows[0].revision)
    }
    const result = await sql.query<{ revision: number }>(
      `INSERT INTO access_policies(user_id,revision,digest) VALUES($1,1,$2)
    ON CONFLICT(user_id) DO UPDATE SET digest=$2,revision=access_policies.revision+1,
    generation=access_policies.generation+1,bound=false,additional='[]',calendar_bound=false WHERE access_policies.digest<>$2 RETURNING revision`,
      [user, digest],
    )
    const rev = result.rows[0]?.revision
    if (rev && rev > 1) {
      await sql.query('DELETE FROM access_grants WHERE user_id=$1', [user])
      await sql.query(
        'UPDATE access_directories SET revoked=true,pruned=false,version=version+1 WHERE user_id=$1 AND root_id IS NOT NULL AND NOT revoked',
        [user],
      )
      await audit.security(user, 'settings.changed', rev)
    }
  })
  async function current(lock = false) {
    const row = (
      await db
        .sql()
        .query<Policy>('SELECT * FROM access_policies WHERE user_id=$1 AND digest=$2' + (lock ? ' FOR UPDATE' : ''), [
          user,
          fingerprint({ ...config, recipient: routing().recipient }),
        ])
    ).rows[0]
    if (!row) throw Error('PERMISSION_DENIED')
    return row
  }
  function roots(p: Policy) {
    return [...(p.root ? [{ ...p.root, bound: p.bound }] : []), ...p.additional]
  }
  async function selected(scope: Scope) {
    return (
      await db
        .sql()
        .query<Selection>(
          'SELECT * FROM access_directories WHERE conversation_id=$1 AND user_id=$2 AND assistant_id=$3',
          [scope.conversationId, scope.userId, scope.assistantId],
        )
    ).rows[0]
  }
  function targets(s: Selection): DirectoryTarget[] {
    return s.directory && s.root_id ? [{ rootId: s.root_id, ...s.directory }, ...s.additional] : []
  }
  function directories(p: Policy, s: Selection) {
    const all = roots(p)
    return targets(s).map((d) => ({ ...d, alias: all.find((r) => r.id === d.rootId)!.alias }))
  }
  function directoryName({ alias, path }: { alias: string; path: string }) {
    return [alias, path].filter(Boolean).join('/')
  }
  function sources(p: Policy, s: Selection) {
    return directories(p, s).map((directory) => ({
      rootId: directory.rootId,
      prefix: directoryName(directory) + '/',
    }))
  }
  function resolveRoot(p: Policy, s?: Selection) {
    if (!s) return p.bound ? p.root : null
    if (s.revoked || s.device_id !== p.device_id || !s.directory) return null
    const all = roots(p)
    if (s.additional.some((d) => !all.some((root) => root.id === d.rootId))) return null
    return all.find((root) => root.id === s.root_id) ?? null
  }
  function resourceHash(p: Policy, tool: string, r: Resource, s?: Selection) {
    if (r.localTool === 'extension' && r.isolatedExtension && r.binding)
      return fingerprint([
        tool,
        r.binding,
        r.recipient,
        r.params,
        s?.device_id ?? null,
        s?.root_id ?? null,
        s?.directory ?? null,
        s?.additional ?? [],
      ])
    if (tool === 'shell.read' && reusable(r) && s?.directory)
      return fingerprint([tool, r.binding, r.recipient, r.params, r.shellLabel, s.device_id, s.root_id, s.directory])
    if (r.binding)
      return fingerprint([
        tool,
        r.binding,
        r.recipient,
        r.callId,
        r.params,
        ...(r.shellMode ? [r.shellMode, r.shellScope ?? null, r.shellLabel] : []),
      ])
    if (r.localTool === 'codex') return fingerprint([tool, r.version, r.callId, r.params])
    if (r.localTool) return fingerprint([tool, r.localTool, r.endpoint ?? null, r.callId, r.params])
    if (s?.directory && /^(files|reports)\./.test(tool))
      return fingerprint([
        tool,
        ...(r.sessionFile ? [r.sessionFile.id, r.recipient] : []),
        p.device_id,
        s.additional.length ? targets(s).map((d) => [d.rootId, d.identity]) : s.directory.identity,
        r.params,
      ])
    if (tool.startsWith('calendar.'))
      return fingerprint([tool, p.device_id, p.calendar?.id, ...(r.recipient ? [r.recipient] : [])])
    return fingerprint([
      tool,
      tool === 'reports.read' || tool === 'reports.search' || tool === 'files.search' || tool === 'files.read'
        ? p.device_id
        : null,
      r.params,
    ])
  }
  function label(p: Policy, tool: string, r: Resource, s?: Selection) {
    if (r.localTool === 'codex') {
      const single = Array.isArray(r.params.files) && r.params.files.length && s?.directory && !s.additional.length
      return single
        ? ['Codex 技能 · 隔离脚本', p.name, resolveRoot(p, s)?.alias, s.directory?.path].filter(Boolean).join(' / ')
        : 'Codex 技能 · 隔离脚本'
    }
    if (r.shellMode) {
      const where =
        r.shellScope !== undefined
          ? [resolveRoot(p, s)?.alias, s?.directory?.path].filter(Boolean).join('/')
          : '空临时目录'
      const mode = {
        read: '只读副本 · 禁止联网',
        scratch: '可写临时副本 · 同任务可复用 5 分钟 · 不自动写回原目录 · 禁止联网',
        isolated: '禁止联网',
        network: '允许对外联网，可能发送输入，禁止访问项目',
      }[r.shellMode]
      return [r.skillId + '@' + r.version + ' → ' + tool, r.shellLabel, where, mode].join(' · ')
    }
    if (r.localTool) {
      const target =
        r.localTool === 'extension' ? (r.endpoint ?? tool) : r.endpoint ? 'GET ' + r.endpoint : '本机隔离脚本 · ' + tool
      return r.binding ? r.skillId + '@' + r.version + ' → ' + tool + '@' + r.toolVersion + ' · ' + target : target
    }
    const folder = s?.additional.length
      ? sources(p, s)
          .map((d) => d.prefix.slice(0, -1))
          .join('、')
      : [resolveRoot(p, s)?.alias, s?.directory?.path].filter(Boolean).join(' / ')
    if (tool.startsWith('calendar.'))
      return [p.name, p.calendar?.alias, tool === 'calendar.create' ? '预检空档并申请创建日程' : '查询空档'].join(' / ')
    if (tool === 'files.search') {
      const { extension, keyword, mode, path, after } = r.params.filter as import('@aria/contracts').FileFilter
      if (mode === 'stat' || mode === 'list')
        return [
          p.name,
          folder,
          mode === 'stat' ? '查询属性' : '浏览目录',
          path || '顶层',
          after && '从「' + after + '」之后继续',
        ]
          .filter(Boolean)
          .join(' / ')
      return [
        p.name,
        folder,
        mode === 'count'
          ? r.sessionFile
            ? '统计文件与子目录数量'
            : '只统计文件数量'
          : mode === 'name'
            ? '仅检索路径'
            : '检索路径与文本内容',
        extension ? '*.' + extension : '全部文件类型',
        keyword ? '「' + keyword + '」' : '',
      ]
        .filter(Boolean)
        .join(' / ')
    }
    if (tool === 'reports.search') {
      const { keyword, week, year, allowUndated } = r.params.filter as import('@aria/contracts').ReportFilter
      const criteria = [
        year ? year + '年' + (allowUndated ? '（含未注明年份的文件）' : '') : '',
        week ? '第 ' + week + ' 周' : '',
        keyword ? '「' + keyword + '」' : '',
      ].filter(Boolean)
      return [
        p.name,
        folder,
        criteria.length ? '检索文件名和正文 · ' + criteria.join(' ') : '列出文件名与修改时间',
      ].join(' / ')
    }
    if (tool === 'files.write')
      return [p.name, s?.additional.length ? '' : folder, r.params.relativePath].filter(Boolean).join(' / ')
    return tool === 'reports.read' || tool === 'files.read'
      ? [p.name, folder, r.params.relativePath].join(' / ')
      : String(r.params.city)
  }
  type GrantRow = Selection & { conversation_id: string; assistant_id: string }
  async function shrink(row: GrantRow, remaining: DirectoryTarget[], pruneRevision?: number) {
    const [first, ...others] = remaining
    const result = await db
      .requireTransaction('access.shrink')
      .query(
        'UPDATE access_directories SET revoked=$2,version=version+1,root_id=$3,directory=$4,additional=$5,pruned=$9 WHERE conversation_id=$1 AND version=$6 AND NOT revoked AND device_id=$7 AND user_id=$8',
        [
          row.conversation_id,
          !first,
          first?.rootId ?? row.root_id,
          first ? JSON.stringify({ path: first.path, identity: first.identity }) : null,
          JSON.stringify(others),
          row.version,
          row.device_id,
          user,
          pruneRevision !== undefined,
        ],
      )
    if (!result.affectedRows) return false
    if (pruneRevision === undefined) return true
    await audit.security(
      user,
      'directory.pruned',
      pruneRevision,
      row.assistant_id,
      fingerprint([row.conversation_id, row.version + 1]),
    )
    return true
  }
  async function bump(p: Policy, event: SecurityEvent, reset: boolean, reference?: string, revokeAll = false) {
    const folderChange = ['device.root', 'device.bound', 'device.unbound'].includes(event)
    const sql = db.requireTransaction('access.change')
    if (reset) await sql.query('DELETE FROM access_grants WHERE user_id=$1', [user])
    // 会话确认独立于全局绑定，移除目录、明确解绑或更换接收方仍需撤销。
    const ids = revokeAll
      ? []
      : roots(p)
          .filter((root) => event !== 'device.unbound' || root.id !== reference)
          .map((root) => root.id)
    if (folderChange || revokeAll) {
      const live = await sql.query<GrantRow>(
        'SELECT * FROM access_directories WHERE user_id=$1 AND NOT revoked AND root_id IS NOT NULL FOR UPDATE',
        [user],
      )
      for (const row of live.rows) {
        const before = targets(row)
        const remaining = before.filter((d) => ids.includes(d.rootId))
        if (before.length === remaining.length) continue
        // Explicit unbinding and policy resets have their own audit and require
        // the normal cross-window review. Only inventory loss is auto-applied.
        await shrink(row, remaining, event === 'device.root' && !revokeAll ? p.revision + 1 : undefined)
      }
    }
    if (folderChange) {
      // 移除根目录只冻结包含该目录内容的会话，旧记录无来源，保守处理。
      await sql.query(
        "UPDATE access_sensitive SET generation=-1 WHERE user_id=$1 AND (EXISTS(SELECT 1 FROM jsonb_array_elements_text(roots) AS r(id) WHERE NOT (id=ANY($2::text[]))) OR (roots='[]'::jsonb AND $3))",
        [user, ids, !p.bound],
      )
    }
    const result = await sql.query(
      `UPDATE access_policies SET revision=revision+1,generation=generation+$11,
    enabled=$2,device_id=$3,name=$4,root=$5,bound=$6,calendar=$8,calendar_bound=$9,additional=$10 WHERE user_id=$1 AND revision=$7`,
      [
        user,
        p.enabled,
        p.device_id,
        p.name,
        p.root ? JSON.stringify(p.root) : null,
        p.bound,
        p.revision,
        p.calendar ? JSON.stringify(p.calendar) : null,
        p.calendar_bound,
        JSON.stringify(p.additional),
        folderChange ? 0 : 1,
      ],
    )
    if (result.affectedRows !== 1) throw Error('STALE_REVISION')
    await audit.security(user, event, p.revision + 1, undefined, reference)
  }
  const preferences = (p: Policy, principal: Principal) => {
    if (principal.userId !== user || !assistants.includes(principal.assistantId)) throw Error('PERMISSION_DENIED')
    return p.disabled[principal.assistantId] ?? []
  }
  const policy: PolicyService = {
    async pruneSubdirectories(check) {
      // Release the transaction during native I/O. A newer selection must win.
      const rows = await db.transaction(async () => {
        const p = await current()
        if (!p.device_id) return []
        return (
          await db
            .sql()
            .query<GrantRow>(
              "SELECT * FROM access_directories WHERE user_id=$1 AND device_id=$2 AND NOT revoked AND directory IS NOT NULL AND (directory->>'path' <> '' OR additional <> '[]'::jsonb)",
              [user, p.device_id],
            )
        ).rows
      })
      const unique = new Map<string, DirectoryTarget>()
      for (const row of rows) for (const d of targets(row)) if (d.path) unique.set(d.identity, d)
      if (!unique.size) return false
      const missing = await check([...unique.values()])
      if (!missing.size) return false
      return db.transaction(async () => {
        const p = await current(true)
        let changed = false
        for (const row of rows) {
          if (row.device_id !== p.device_id) continue
          const before = targets(row)
          const remaining = before.filter((d) => !d.path || !missing.has(d.identity))
          if (remaining.length !== before.length && (await shrink(row, remaining, p.revision))) changed = true
        }
        return changed
      })
    },
    async fileScope(scope) {
      const s = await selected(scope)
      if (!s) return undefined
      const p = await current()
      const root = resolveRoot(p, s)
      const pruned = s.pruned ? { pruned: true } : {}
      if (!root || !s.directory) return { ...pruned, version: s.version, state: s.root_id ? 'revoked' : 'disabled' }
      return {
        ...pruned,
        directories: directories(p, s),
        version: s.version,
        state: 'selected',
        root: { id: root.id, alias: root.alias },
        path: s.directory.path,
      }
    },
    async selectDirectory(scope, change) {
      const sql = db.requireTransaction('access.selectDirectory')
      const p = await current(true)
      preferences(p, scope)
      const old = await selected(scope)
      const d = change.directory
      if ((old?.version ?? 0) !== change.version) throw Error('DIRECTORY_CHANGED')
      if (p.revision !== change.revision) throw Error('STALE_REVISION')
      if (
        change.confirm !== true ||
        (d &&
          (!canBind ||
            !p.device_id ||
            ![d, ...(change.additional ?? [])].every((target) =>
              roots(p).some((r) => r.id === target.rootId && (r.bound || change.forConversation === true)),
            )))
      )
        throw Error('PERMISSION_DENIED')
      await sql.query(
        `INSERT INTO access_directories(conversation_id,user_id,assistant_id,version,device_id,root_id,directory,additional)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT(conversation_id) DO UPDATE SET version=$4,device_id=$5,root_id=$6,directory=$7,additional=$8,revoked=false,pruned=false`,
        [
          scope.conversationId,
          user,
          scope.assistantId,
          change.version + 1,
          d ? p.device_id : null,
          d?.rootId ?? null,
          d ? JSON.stringify({ path: d.path, identity: d.identity }) : null,
          JSON.stringify(change.additional ?? []),
        ],
      )
      await audit.security(
        user,
        d ? 'directory.selected' : 'directory.disabled',
        p.revision,
        scope.assistantId,
        fingerprint([
          scope.conversationId,
          change.version + 1,
          d?.identity,
          ...(change.additional?.map((x) => x.identity) ?? []),
        ]),
      )
    },
    async blocksModelChange(scope) {
      const result = await db
        .sql()
        .query<{ files_only: boolean; generation: number }>(
          'SELECT files_only,generation FROM access_sensitive WHERE conversation_id=$1 AND user_id=$2 AND assistant_id=$3',
          [scope.conversationId, scope.userId, scope.assistantId],
        )
      const row = result.rows[0]
      if (!row) return false
      return (
        !row.files_only ||
        row.generation !== (await current()).generation ||
        (await policy.fileScope(scope))?.state !== 'selected'
      )
    },
    async changeRecipient(next) {
      const p = await current(true)
      const sql = db.requireTransaction('access.model')
      await bump(
        {
          ...p,
          bound: false,
          additional: p.additional.map((root) => ({ ...root, bound: false })),
          calendar_bound: p.calendar_bound && p.calendar?.id === SYSTEM_CALENDAR_ID,
        },
        'settings.changed',
        true,
        undefined,
        true,
      )
      await sql.query('UPDATE access_policies SET digest=$2 WHERE user_id=$1', [
        user,
        fingerprint({ ...config, recipient: next }),
      ])
    },
    async preferences(principal) {
      const p = await current()
      return { revision: p.revision, disabled: preferences(p, principal) }
    },
    async setPreference(principal, { id, revision, enabled: on }) {
      const sql = db.requireTransaction('access.plugin')
      const p = await current(true)
      const off = new Set(preferences(p, principal))
      const tool = id.includes('.')
      if (
        tool ? !installedTools.includes(id) || !available(id) : !(enabled.includes(id) || id === conversationPluginId)
      )
        throw Error('PERMISSION_DENIED')
      if (revision !== p.revision) throw Error('STALE_REVISION')
      if (tool && off.has(id.split('.')[0]!)) throw Error('PERMISSION_DENIED')
      if (off.has(id) === !on) return false
      if (on) off.delete(id)
      else {
        off.add(id)
        // Disabling a capability must not resurrect an old grant when enabled again.
        await sql.query(
          "DELETE FROM access_grants WHERE user_id=$1 AND assistant_id=$2 AND (tool_id=$3 OR split_part(tool_id,'.',1)=$3)",
          [user, principal.assistantId, id],
        )
      }
      const update = await sql.query(
        'UPDATE access_policies SET revision=revision+1,disabled=$3 WHERE user_id=$1 AND revision=$2',
        [user, revision, JSON.stringify({ ...p.disabled, [principal.assistantId]: [...off].sort() })],
      )
      if (update.affectedRows !== 1) throw Error('STALE_REVISION')
      await audit.security(
        user,
        tool ? (on ? 'tool.enabled' : 'tool.disabled') : on ? 'plugin.enabled' : 'plugin.disabled',
        revision + 1,
        principal.assistantId,
        id,
      )
      return true
    },
    async revision() {
      const { revision, enabled } = await current()
      return { revision, enabled }
    },
    async status(principal) {
      const p = await current()
      const grants = (
        await db
          .sql()
          .query<Awaited<ReturnType<DeviceAccess['status']>>['grants'][number]>(
            `SELECT grant_id AS "grantId",assistant_id AS "assistantId",tool_id AS "toolId",resource,choice,expires_at::text AS expires,uses,last_used_at::text AS "lastUsed" FROM access_grants WHERE user_id=$1 AND (expires_at IS NULL OR expires_at>now()) ORDER BY assistant_id,tool_id,resource`,
            [user],
          )
      ).rows
      return {
        revision: p.revision,
        enabled: p.enabled,
        bound: p.bound,
        roots: roots(p),
        calendar: p.calendar,
        calendarEnabled,
        calendarBound: p.calendar_bound,
        available: canBind,
        filePluginDisabled: preferences(p, principal).includes('files'),
        fileSearchEnabled: available('files.search'),
        fileReadEnabled: available('files.read'),
        reportReadEnabled: available('reports.read'),
        searchEnabled: available('reports.search') && available('reports.read'),
        grants,
        destination: routing().destination,
      }
    },
    async directoryScopes() {
      if (!canBind) return []
      const p = await current()
      const rows = await db
        .sql()
        .query<Selection & { conversation_id: string; assistant_id: string }>(
          'SELECT * FROM access_directories WHERE user_id=$1 AND device_id=$2 AND NOT revoked AND directory IS NOT NULL',
          [user, p.device_id],
        )
      const hash = (value: string) => createHash('sha256').update(value).digest('hex')
      return rows.rows.flatMap((r) =>
        targets(r).map((d) => hash([hash(r.conversation_id), r.assistant_id, d.rootId, d.identity].join(':'))),
      )
    },
    async sync() {
      const p = await current()
      const rootIds = canBind
        ? roots(p)
            .filter((r) => r.bound)
            .map((r) => r.id)
        : []
      const grants = (
        await db
          .sql()
          .query<Grant>(
            `SELECT assistant_id AS "assistantId",tool_id AS "toolId",choice,task_id AS "taskId",call_id AS "callId",path_hash AS "pathHash" FROM access_grants WHERE user_id=$1 AND tool_id IN ('reports.read','reports.search','files.read','files.search','files.write','calendar.create','calendar.free_busy')`,
            [user],
          )
      ).rows
      return {
        revision: p.revision,
        enabled: p.enabled,
        calendarId: p.calendar_bound && calendarEnabled ? (p.calendar?.id ?? null) : null,
        calendarRead: p.calendar_bound && available('calendar.free_busy'),
        calendarWrite: p.calendar_bound && available('calendar.create'),
        rootIds,
        selectableRootIds: canBind ? roots(p).map((r) => r.id) : [],
        reportRead: available('reports.read'),
        fileSearch: available('files.search'),
        fileRead: available('files.read'),
        rootId: p.bound && canBind ? (p.root?.id ?? null) : null,
        search: available('reports.read') && available('reports.search'),
        deviceId: p.device_id,
        grants,
      }
    },
    async setDevice(deviceId, name, root, calendar = null, systemCalendar = false, extra = []) {
      const p = await current(true)
      // Preserve an explicitly bound target on upgrade. Never grant a pending
      // legacy picker selection. The system target still requires macOS consent.
      const legacy =
        calendar && p.device_id === deviceId && p.calendar_bound && fingerprint(calendar) === fingerprint(p.calendar)
      const automatic = !!deviceId && systemCalendar && !legacy
      if (automatic) calendar = { id: SYSTEM_CALENDAR_ID, alias: '系统默认日历' }
      const keepCalendar = p.device_id === deviceId && fingerprint(p.calendar) === fingerprint(calendar)
      const keepRoot = p.device_id === deviceId && fingerprint(p.root) === fingerprint(root)
      const additional = extra.map((r) => ({
        ...r,
        bound:
          p.device_id === deviceId && p.additional.some((old) => old.id === r.id && old.alias === r.alias && old.bound),
      }))
      const sameRoots = keepRoot && fingerprint(additional) === fingerprint(p.additional)
      if (sameRoots && keepCalendar && (!automatic || p.calendar_bound)) return
      const event = !deviceId
        ? 'device.revoked'
        : p.device_id !== deviceId
          ? 'device.paired'
          : sameRoots
            ? 'device.calendar'
            : 'device.root'
      const nextRoots = [...(root ? [root] : []), ...extra]
      const onlyAdded =
        event === 'device.root' &&
        keepCalendar &&
        (!p.root || keepRoot) &&
        p.additional.every((old) => additional.some((r) => r.id === old.id && r.alias === old.alias))
      const replaced = roots(p).some((old) => nextRoots.some((r) => r.id === old.id && r.alias !== old.alias))
      await bump(
        {
          ...p,
          device_id: deviceId,
          name,
          root,
          additional,
          bound: keepRoot && p.bound,
          calendar,
          calendar_bound: automatic || (keepCalendar && p.calendar_bound),
        },
        event,
        !onlyAdded,
        deviceId ?? p.device_id ?? undefined,
        replaced || p.device_id !== deviceId,
      )
    },
    async change(action) {
      const p = await current(true)
      if (action.revision !== p.revision) throw Error('STALE_REVISION')
      if (action.kind === 'permissions') {
        if (typeof action.enabled !== 'boolean') throw Error('INVALID_MESSAGE')
        if (action.enabled !== p.enabled) await bump({ ...p, enabled: action.enabled }, 'settings.changed', true)
      } else if (action.kind === 'revokeGrant') {
        const deleted = await db
          .requireTransaction('access.revoke')
          .query('DELETE FROM access_grants WHERE user_id=$1 AND grant_id=$2', [user, action.grantId])
        if (!deleted.affectedRows) throw Error('NOT_FOUND')
        await bump(p, 'permission.revoked', false, action.grantId)
      } else if ('calendarId' in action) {
        const bind = action.kind === 'bindCalendar'
        if (
          !p.device_id ||
          !p.calendar ||
          p.calendar.id === SYSTEM_CALENDAR_ID ||
          p.calendar.id !== action.calendarId ||
          (bind && !calendarEnabled)
        )
          throw Error('PERMISSION_DENIED')
        if (bind !== p.calendar_bound)
          await bump({ ...p, calendar_bound: bind }, bind ? 'calendar.bound' : 'calendar.unbound', true, p.calendar.id)
      } else {
        const bind = action.kind === 'bind'
        const target = roots(p).find((r) => r.id === action.rootId)
        if (!p.device_id || !target || (bind && !canBind)) throw Error('PERMISSION_DENIED')
        if (target.bound !== bind) {
          if (target.id === p.root?.id) p.bound = bind
          else target.bound = bind
          await bump(p, bind ? 'device.bound' : 'device.unbound', true, target.id)
        }
      }
    },
    async check(input) {
      const { scope } = input
      const p = await current(db.inTransaction)
      const deny = { decision: 'deny', reason: 'PERMISSION_DENIED', policyRevision: p.revision } as const
      const allow = { decision: 'allow', reason: 'OWNER', policyRevision: p.revision } as const
      if (scope.userId !== user || !assistants.includes(scope.assistantId)) return deny
      const { profileId, compactProfile, deviceAllowed } = profileFor(scope)
      if (input.profileId !== (input.operation === 'compact_input' ? compactProfile : profileId)) return deny
      const sensitive = (
        await db
          .sql()
          .query<{ generation: number; files_only: boolean }>(
            'SELECT generation,files_only FROM access_sensitive WHERE conversation_id=$1 AND user_id=$2 AND assistant_id=$3',
            [scope.conversationId, user, scope.assistantId],
          )
      ).rows[0]
      const s = await selected(scope)
      const root = resolveRoot(p, s)
      // 目录确认仅允许本会话的模型处理文件。日历、旧版未知来源和已撤销数据仍受原策略保护。
      if (
        sensitive &&
        (sensitive.generation !== p.generation || (!deviceAllowed && !(sensitive.files_only && s && !s.revoked)))
      )
        return deny
      const off = preferences(p, scope)
      const disabled = (id: string) => off.includes(id) || off.includes(id.split('.')[0]!)
      if (input.operation !== 'tool_read' && input.operation !== 'tool_write') {
        // A device binding alone is not a conversation grant. Never expose the device reference or identity.
        if (
          input.operation !== 'model_input' ||
          !s?.directory ||
          !root ||
          !['files.read', 'files.search', 'reports.read'].some((id) => available(id) && !disabled(id))
        )
          return allow
        return { ...allow, modelDirectories: directories(p, s).map(directoryName) }
      }
      const { toolId, permission, target, resource } = input
      if (disabled(toolId) || (toolId === 'reports.search' && off.includes('reports.read'))) return deny
      const search = toolId === 'reports.search' || toolId === 'files.search'
      const fileWrite = toolId === 'files.write'
      const device = fileWrite || toolId === 'reports.read' || toolId === 'files.read' || search
      const calendar = toolId === 'calendar.create' || toolId === 'calendar.free_busy'
      const write = fileWrite || toolId === 'calendar.create'
      if ((input.operation === 'tool_write') !== write) return deny
      if (target === 'device' && !deviceAllowed && !device) return deny
      if (calendar) {
        if (
          target !== 'device' ||
          permission !== (write ? 'calendar.write' : 'calendar.read_free_busy') ||
          !available(toolId)
        )
          return deny
        if (!p.device_id) return { ...deny, setupReason: 'DEVICE_NOT_PAIRED' }
        if (!p.calendar_bound || !p.calendar) return { ...deny, setupReason: 'CALENDAR_UNBOUND' }
        if (resource && resource.params.calendarId !== p.calendar.id) return deny
      } else if (device) {
        if (target !== 'device' || permission !== (fileWrite ? 'file.write' : search ? 'file.search' : 'file.read'))
          return deny
        if (
          fileWrite &&
          (!s?.directory ||
            !available('files.search') ||
            !available('files.read') ||
            off.includes('files.search') ||
            off.includes('files.read') ||
            (resource && resource.sessionFile?.id !== 'files.write'))
        )
          return deny
        if (!fileWrite && toolId.startsWith('files.') && !available(toolId))
          return { ...deny, setupReason: 'FILES_UNBOUND' }
        if (toolId.startsWith('reports.') && !available('reports.read'))
          return { ...deny, setupReason: 'DEVICE_TOOL_UNBOUND' }
        if (search && !available(toolId)) return { ...deny, setupReason: 'SEARCH_UNBOUND' }
        if (!p.device_id) return { ...deny, setupReason: 'DEVICE_NOT_PAIRED' }
        if ((s && !root) || (!s && (!deviceAllowed || (!p.bound && p.additional.some((r) => r.bound)))))
          return { ...deny, setupReason: 'DIRECTORY_REQUIRED' }
        if (!p.root && !root) return { ...deny, setupReason: 'ROOT_NOT_SELECTED' }
        if (!root) return { ...deny, setupReason: 'ROOT_NOT_BOUND' }
        if (resource?.sessionFile && !s?.directory) return deny
        if (resource && resource.params.rootId !== root.id) return deny
      } else if (toolId === 'skill.reference' && !input.localTool) {
        // Only the selected skill's immutable in-memory texts. No file or network capability.
        return target === 'server' && permission === toolId ? allow : deny
      } else if (input.localTool) {
        if (input.shellMode === 'network' && (sensitive || s?.directory)) return deny
        if (input.shellMode === 'read' || input.shellMode === 'scratch') {
          if (
            !root ||
            !s?.directory ||
            s.additional.length ||
            !available('files.read') ||
            disabled('files.read') ||
            (resource && resource.shellScope !== s.version)
          )
            return deny
        }
        if (
          permission !== toolId ||
          (input.localTool === 'shell' && resource && (!resource.binding || !resource.shellMode)) ||
          target !== 'server' ||
          (input.localTool === 'extension' && resource && !resource.binding) ||
          (['https', 'extension'].includes(input.localTool) && sensitive) ||
          (resource && resource.localTool !== input.localTool)
        )
          return deny
      } else if (
        !available(toolId) ||
        target !== 'server' ||
        permission !== toolId ||
        (sensitive && toolId === 'weather.query')
      )
        return deny
      const permitted = calendar
        ? {
            ...allow,
            calendar: { permissionsEnabled: p.enabled, deviceId: p.device_id!, device: p.name!, ...p.calendar! },
          }
        : device
          ? {
              ...allow,
              rootId: root!.id,
              ...(s?.directory
                ? {
                    directory: s.directory,
                    ...(s.additional.length ? { additional: s.additional, sources: sources(p, s) } : {}),
                  }
                : {}),
            }
          : allow
      if (
        !resource ||
        (!p.enabled && !resource.binding && input.localTool !== 'https' && input.localTool !== 'codex' && !fileWrite)
      )
        return permitted
      const granted = await db.sql().query<{ grant_id: string }>(
        `SELECT grant_id FROM access_grants WHERE user_id=$1 AND assistant_id=$2 AND tool_id=$3 AND resource_hash=$4
    AND (expires_at IS NULL OR expires_at>now()) AND (tool_id<>'files.write' OR (choice='once' AND call_id=$7)) AND (choice='always' OR (conversation_id=$5 AND task_id=$6 AND (choice='task' OR call_id=$7))) LIMIT 1`,
        [
          user,
          scope.assistantId,
          toolId,
          resourceHash(p, toolId, resource, s),
          scope.conversationId,
          resource.taskId,
          resource.callId,
        ],
      )
      return granted.rows[0]
        ? { ...permitted, grantId: granted.rows[0].grant_id }
        : { decision: 'request', reason: 'PERMISSION_REQUIRED', policyRevision: p.revision }
    },
    async request(scope, toolId, r, revision, policyRevision, purpose) {
      const p = await current(true)
      if (
        (!p.enabled && !r.binding && r.localTool !== 'https' && r.localTool !== 'codex' && toolId !== 'files.write') ||
        p.revision !== policyRevision
      )
        throw Error('STALE_REVISION')
      const destination = profileFor(scope).destination
      const isolated = p.enabled && r.localTool === 'extension' && r.isolatedExtension && r.binding
      const project = isolated && (await selected(scope))?.directory
      const card: PermissionCard = {
        ...(isolated ? { reusableExtension: project ? ('project' as const) : ('task' as const) } : {}),
        requestId: randomUUID(),
        revision,
        policyRevision,
        callId: r.callId,
        toolId,
        expiresAt: r.writePlan?.expiresAt ?? Date.now() + 300000,
        purpose,
        resource: label(p, toolId, r, await selected(scope)),
        ...(r.sessionFile ? { operationId: r.sessionFile.id } : {}),
        ...(r.shellMode ? { shellRequest: true as const } : {}),
        ...(p.enabled && toolId === 'shell.read' && reusable(r) ? { reusableShell: true as const } : {}),
        ...(r.localTool ? { onceOnly: true, arguments: JSON.stringify(r.params, null, 2) } : {}),
        ...(r.localTool === 'codex'
          ? {
              scriptRequest: true,
              ...(Array.isArray(r.params.files) && r.params.files.length
                ? { scriptFiles: r.params.files as string[] }
                : {}),
              writeDigest: fingerprint([r.callId, toolId, r.version, r.params]),
            }
          : {}),
        ...(toolId === 'files.write'
          ? {
              onceOnly: true,
              relativePath: String(r.params.relativePath),
              writeDigest: fingerprint([
                r.callId,
                r.params.relativePath,
                r.params.mode,
                r.params.expected,
                r.params.digest,
              ]),
            }
          : {}),
        destination:
          toolId === 'files.write'
            ? '仅向所示设备写入预览内容，回执会提供给当前对话模型。'
            : r.sessionFile
              ? (r.sessionFile.id === 'files.count'
                  ? '仅将统计结果提供给对话模型。'
                  : toolId === 'files.read'
                    ? '将文件正文提供给对话模型。'
                    : '将相对路径、类型、大小等元数据提供给对话模型。') + destination
              : r.localTool === 'codex'
                ? '仅在隔离环境中运行一次，输出会提供给当前对话模型。'
                : r.localTool === 'shell'
                  ? (p.enabled && reusable(r)
                      ? '限时授权期间，相同命令可重复运行。'
                      : '整段 Shell 命令（含管道和子命令）将运行一次。') +
                    '标准输出和错误输出会提供给当前对话模型。' +
                    destination
                  : r.localTool === 'extension'
                    ? r.isolatedExtension
                      ? '仅在隔离环境运行脚本，结果会提供给当前模型。'
                      : '扩展会收到以上参数，可能读写文件、联网或修改外部数据。仅运行一次，结果会发给当前模型。'
                    : r.localTool === 'https'
                      ? '以上参数会发送至所示网址，响应会提供给当前对话模型。'
                      : r.localTool === 'script'
                        ? '本机隔离脚本，结果会提供给当前对话模型。'
                        : toolId === 'files.search' &&
                            (r.params.filter as import('@aria/contracts').FileFilter)?.mode === 'count'
                          ? '仅返回统计数字，不读取正文，不传输文件名'
                          : toolId.startsWith('calendar.')
                            ? '配对 Mac 的系统日历，首次使用时请求系统权限，创建前需单独确认'
                            : toolId === 'reports.search' || toolId === 'files.search'
                              ? toolId === 'files.search' &&
                                (!available('files.read') || preferences(p, scope).includes('files.read'))
                                ? 'Aria 服务端与当前对话页面，仅检索，不交给模型'
                                : '检索后可将可读候选的相对路径等元数据交给对话模型自动选择，读取正文另行授权。' +
                                  destination
                              : toolId === 'weather.query'
                                ? 'Open-Meteo · ' + destination
                                : destination,
        ...(toolId === 'reports.read' || toolId === 'files.read'
          ? { relativePath: String(r.params.relativePath) }
          : {}),
      }
      await audit.security(user, 'permission.requested', p.revision, scope.assistantId, r.callId)
      return card
    },
    async review(scope, card, r, choice, inherited = false) {
      if (inherited && (card.toolId !== 'files.write' || r.sessionFile?.id !== 'files.write' || choice !== 'once'))
        throw Error('INVALID_MESSAGE')
      const p = await current(true)
      if (
        !p.enabled &&
        !r.binding &&
        r.localTool !== 'https' &&
        r.localTool !== 'codex' &&
        card.toolId !== 'files.write'
      )
        throw Error('PERMISSIONS_DISABLED')
      const trustedShell = p.enabled && card.reusableShell && reusable(r) && card.toolId === 'shell.read'
      const trustedScript =
        p.enabled && card.reusableExtension && r.localTool === 'extension' && r.isolatedExtension && r.binding
      const trusted = trustedShell || trustedScript
      if (
        trustedScript &&
        choice === 'always' &&
        (card.reusableExtension !== 'project' || !(await selected(scope))?.directory)
      )
        throw Error('INVALID_MESSAGE')
      if (
        (r.localTool || card.toolId === 'files.write') &&
        (!card.onceOnly || (!trusted && !['deny', 'once'].includes(choice)))
      )
        throw Error('INVALID_MESSAGE')
      const s = await selected(scope)
      if (
        p.revision !== card.policyRevision ||
        Date.now() >= card.expiresAt ||
        r.callId !== card.callId ||
        card.resource !== label(p, card.toolId, r, s)
      )
        throw Error('STALE_REVISION')
      const sql = db.requireTransaction('access.review')
      if (choice === 'deny') {
        await audit.security(user, 'permission.denied', p.revision, scope.assistantId, r.callId)
        if (r.shellMode)
          await audit.security(user, 'permission.shell.denied', p.revision, scope.assistantId, card.requestId)
        return p.revision
      }
      if (!['once', 'task', 'always'].includes(choice)) throw Error('INVALID_MESSAGE')
      const hash = (text: string) => createHash('sha256').update(text).digest('hex')
      const pathHash =
        card.toolId === 'files.write'
          ? fingerprint([r.params.relativePath, r.params.mode, r.params.expected, r.params.digest])
          : r.localTool
            ? resourceHash(p, card.toolId, r, s)
            : card.toolId.startsWith('calendar.')
              ? hash(p.calendar!.id)
              : card.toolId.endsWith('.search')
                ? fingerprint(r.params.filter)
                : hash(card.relativePath ?? '')
      await sql.query('INSERT INTO access_grants VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)', [
        card.requestId,
        user,
        scope.assistantId,
        card.toolId,
        trustedShell && choice !== 'once' ? card.resource + ' · ' + r.params.command : card.resource,
        resourceHash(p, card.toolId, r, s),
        s?.directory && /^(files|reports)\./.test(card.toolId)
          ? hash([...targets(s).flatMap((d) => [d.rootId, d.identity]), pathHash].join(':'))
          : pathHash,
        choice,
        scope.conversationId,
        r.taskId,
        r.callId,
        trusted && choice !== 'once'
          ? new Date(Date.now() + (choice === 'always' ? 86400000 : 3600000)).toISOString()
          : null,
      ])
      const updated = await sql.query(
        'UPDATE access_policies SET revision=revision+1 WHERE user_id=$1 AND revision=$2',
        [user, p.revision],
      )
      if (updated.affectedRows !== 1) throw Error('STALE_REVISION')
      await audit.security(
        user,
        inherited ? 'permission.directory' : `permission.${choice}`,
        p.revision + 1,
        scope.assistantId,
        r.callId,
      )
      if (r.shellMode)
        await audit.security(user, `permission.shell.${choice}`, p.revision + 1, scope.assistantId, card.requestId)
      return p.revision + 1
    },
    async recordSkipped(scope, reason, id) {
      await audit.security(
        user,
        `permission.${reason}`,
        (await current()).revision,
        scope.assistantId,
        reason === 'cancelled' ? id : fingerprint(id),
      )
    },
    async localData(scope, revision, fileRoots) {
      const p = await current(true)
      if (p.revision !== revision) throw Error('PERMISSION_DENIED')
      await db.requireTransaction('access.localData').query(
        `INSERT INTO access_sensitive VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(conversation_id) DO UPDATE SET files_only=access_sensitive.files_only AND excluded.files_only,
        roots=CASE WHEN access_sensitive.roots @> excluded.roots THEN access_sensitive.roots ELSE access_sensitive.roots || excluded.roots END`,
        [
          scope.conversationId,
          user,
          scope.assistantId,
          p.generation,
          !!fileRoots?.length,
          JSON.stringify(fileRoots ?? []),
        ],
      )
    },
    async usedGrant(id, assistant, revision) {
      await db
        .requireTransaction('access.usedGrant')
        .query(
          'UPDATE access_grants SET uses=uses+1,last_used_at=now() WHERE user_id=$1 AND grant_id=$2 AND expires_at IS NOT NULL',
          [user, id],
        )
      await audit.security(user, 'permission.shell.used', revision, assistant, id)
    },
    async clear(scope, taskId) {
      const sql = db.requireTransaction('access.clear')
      const args = [scope.conversationId, user, scope.assistantId]
      await sql.query(
        // Codex grants are tied to this private conversation, even when persistent.
        'DELETE FROM access_grants WHERE conversation_id=$1 AND user_id=$2 AND assistant_id=$3' +
          (taskId || !scope.conversationId.startsWith('codex:') ? " AND choice<>'always'" : '') +
          (taskId ? ' AND task_id=$4' : ''),
        taskId ? [...args, taskId] : args,
      )
      if (!taskId)
        await sql.query(
          'DELETE FROM access_directories WHERE conversation_id=$1 AND user_id=$2 AND assistant_id=$3',
          args,
        )
      if (!taskId)
        await sql.query(
          'DELETE FROM access_sensitive WHERE conversation_id=$1 AND user_id=$2 AND assistant_id=$3',
          args,
        )
    },
  }
  return policy
}
