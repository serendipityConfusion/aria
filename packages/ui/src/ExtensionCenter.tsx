import { useEffect, useState } from 'react'
import type { ExtensionPanel, ExtensionConfig, ExtensionItem } from '@aria/contracts'
import { ArrowLeft, Plus, SlidersHorizontal } from 'lucide-react'
import { api } from './api'
import { SettingsDialog } from './SettingsDialog'
const kinds = {
  mcp: 'MCP · Streamable HTTP',
  stdio: 'MCP · stdio',
  cli: 'CLI 程序',
  script: 'JavaScript 脚本',
  get: 'HTTP GET',
  post: 'HTTP POST',
  skill: '自定义技能',
}
const blank: ExtensionConfig = {
  name: '',
  kind: 'mcp',
  target: '',
  args: [],
  keywords: [],
  instructions: '',
  schema: { type: 'object', properties: {} },
}
function config({ name, kind, target, args, keywords, instructions, schema }: ExtensionConfig) {
  return { name, kind, target, args, keywords, instructions, schema }
}
function imported(raw: string, advanced: boolean): ExtensionConfig[] {
  if (raw.length > 350000) throw Error()
  const data = JSON.parse(raw)
  if (data.format === 'aria.extensions.v1') {
    if (!advanced) throw Error()
    if (!Array.isArray(data.items) || !data.items.length || data.items.length > 32) throw Error()
    return data.items.map((entry: ExtensionConfig) => {
      if (
        !entry ||
        typeof entry.name !== 'string' ||
        !entry.name.trim() ||
        !Object.hasOwn(kinds, entry.kind) ||
        Object.keys(entry).some((k) => !Object.hasOwn(blank, k))
      )
        throw Error()
      return config({ ...blank, ...entry, name: entry.name.trim() })
    })
  }
  if (
    !data.mcpServers ||
    typeof data.mcpServers !== 'object' ||
    Array.isArray(data.mcpServers) ||
    !Object.keys(data.mcpServers).length ||
    Object.keys(data.mcpServers).length > 32
  )
    throw Error()
  return Object.entries(data.mcpServers).map(([name, entry]) => {
    const t = entry as {
      command?: string
      url?: string
      args?: string[]
      type?: string
    }
    if (
      !t ||
      !name.trim() ||
      (t.type !== undefined && (t.url ? !['http', 'streamable-http'].includes(t.type) : t.type !== 'stdio')) ||
      (t.url !== undefined && (typeof t.url !== 'string' || t.args !== undefined)) ||
      (t.command !== undefined && typeof t.command !== 'string') ||
      (t.args !== undefined && (!Array.isArray(t.args) || t.args.some((a) => typeof a !== 'string'))) ||
      Object.keys(t).some((k) => !['command', 'url', 'type', 'args'].includes(k)) ||
      !!t.url === !!t.command ||
      (t.type && !['stdio', 'http', 'streamable-http'].includes(t.type))
    )
      throw Error()
    return {
      ...blank,
      name: name.trim(),
      kind: t.url ? 'mcp' : 'stdio',
      target: t.url ?? t.command!,
      args: t.args ?? [],
    }
  })
}
function exportButtons(items: ExtensionConfig[], mcp = false) {
  const selected = mcp ? items.filter((c) => ['stdio', 'mcp'].includes(c.kind)) : items
  const pages = Math.ceil(selected.length / 32)
  return Array.from({ length: pages }, (_, i) => {
    const suffix = pages > 1 ? ' (' + (i + 1) + '/' + pages + ')' : ''
    return (
      <button
        key={i}
        onClick={() => download(selected.slice(i * 32, i * 32 + 32), mcp, pages > 1 ? '-' + (i + 1) : '')}
      >
        {(mcp ? '导出 MCP JSON' : '导出扩展包') + suffix}
      </button>
    )
  })
}
function download(items: ExtensionConfig[], mcp: boolean, suffix: string) {
  const data = mcp
    ? {
        mcpServers: Object.fromEntries(
          items.map((c) => [c.name, c.kind === 'mcp' ? { url: c.target } : { command: c.target, args: c.args }]),
        ),
      }
    : { format: 'aria.extensions.v1', items: items.map(config) }
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }))
  a.download = (mcp ? 'mcp' : 'aria-extensions') + suffix + '.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
const templates: ExtensionConfig[] = [
  { ...blank, name: 'GitHub', target: 'https://api.githubcopilot.com/mcp/' },
  { ...blank, name: 'GitLab', target: 'https://gitlab.com/api/v4/mcp' },
  { ...blank, name: 'Notion', target: 'https://mcp.notion.com/mcp' },
  { ...blank, name: 'PostgreSQL', kind: 'stdio', target: 'postgres-mcp' },
  { ...blank, name: 'MySQL', kind: 'stdio', target: 'mysql-mcp-server' },
  { ...blank, name: 'Playwright', kind: 'stdio', target: 'playwright-mcp' },
  { ...blank, name: '飞书', kind: 'stdio', target: 'lark-mcp', args: ['mcp'] },
  {
    ...blank,
    name: '整理待办',
    kind: 'skill',
    instructions: '将输入整理为待办事项，标出负责人、时间和待核对的信息。',
  },
  {
    ...blank,
    name: '统计字符',
    kind: 'script',
    schema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    target: 'function run({text}) { return { count: [...text].length } }',
  },
]
export function ExtensionCenter({ advanced, switchView }: { advanced: boolean; switchView: () => void }) {
  const [panel, set] = useState<ExtensionPanel>()
  const [busy, lock] = useState(false)
  const [error, warn] = useState('')
  const [status, note] = useState('')
  const [draft, edit] = useState<ExtensionConfig>()
  const [key, select] = useState('')
  const [schema, define] = useState('')
  const [secret, protect] = useState('')
  const [raw, paste] = useState('')
  const [batch, preview] = useState<ExtensionConfig[]>([])
  const [remove, ask] = useState('')
  const [clear, forget] = useState(false)
  const [filter, search] = useState('')
  const [replace, allowReplace] = useState(false)
  const hiddenConflict =
    !advanced &&
    batch.some((c) => panel?.items.some((item) => item.name === c.name && !['stdio', 'mcp'].includes(item.kind)))
  const conflict = batch.some((c) => panel?.items.some((item) => item.name === c.name))
  const [sample, setSample] = useState('{}')
  const [trusted, trust] = useState(false)
  useEffect(() => {
    let active = true
    api<ExtensionPanel>('extensions')
      .then((result) => {
        if (active) set(result)
      })
      .catch(() => {
        if (active) warn('读取服务失败，请重试。')
      })
    return () => {
      active = false
    }
  }, [])
  function start(c: ExtensionConfig, id = '') {
    paste('')
    preview([])
    allowReplace(false)
    setSample('{}')
    forget(false)
    ask('')
    edit(config(c))
    select(id)
    define(JSON.stringify(c.schema, null, 2))
    protect('')
    trust(false)
    warn('')
    note('')
  }
  function cancelEditor() {
    edit(undefined)
    protect('')
    trust(false)
    note('')
    warn('')
  }
  async function change(body?: object, success = '已更新') {
    if (busy) return
    lock(true)
    warn('')
    note('')
    try {
      const result = await api<ExtensionPanel>('extensions', body ? { revision: panel?.revision, ...body } : undefined)
      set(result)
      ask('')
      if (body && 'action' in body && body.action === 'trial') {
        const resultStatus = result.logs.find(
          (l) => l.operation === 'CLI 试运行' && l.name === draft?.name.trim(),
        )?.status
        if (resultStatus?.startsWith('运行成功')) note(resultStatus)
        else warn(resultStatus ?? '请核对本机运行结果。')
        return
      }
      if (body && 'action' in body && body.action === 'probe') {
        note(result.logs.find((l) => l.operation === '检查连接' && l.name === draft?.name.trim())?.status ?? '已检查')
        return
      }
      if (body) {
        search('')
        note(success)
        edit(undefined)
        protect('')
        preview([])
        allowReplace(false)
        paste('')
      }
    } catch {
      if (body && 'action' in body && body.action === 'trial') {
        warn('无法确认试运行结果。请检查程序权限、参数格式和本机状态，再决定是否重试。')
        return
      }
      if (body && 'action' in body && ['probe', 'save'].includes(String(body.action))) {
        const latest = await api<ExtensionPanel>('extensions').catch(() => null)
        if (
          latest &&
          latest.revision === panel?.revision &&
          latest.logs[0]?.time !== panel?.logs[0]?.time &&
          latest.logs[0]?.name === draft?.name.trim()
        ) {
          set(latest)
          warn(
            latest.logs[0]!.status +
              (advanced || local ? '。请核对程序路径、服务地址、凭据和参数定义。' : '。请核对服务地址和身份验证信息。'),
          )
          return
        }
      }
      warn(
        !advanced && draft?.kind === 'mcp'
          ? '连接失败，请核对服务名称和地址。地址不能包含账号、查询参数或片段。'
          : '操作失败。请核对名称、配置、工具定义和连接，或刷新后重试。',
      )
    } finally {
      lock(false)
    }
  }
  function save(c: ExtensionConfig, probe = false) {
    try {
      const data = secret.trim()
        ? ['stdio', 'cli'].includes(c.kind)
          ? JSON.parse(secret)
          : { token: secret.trim() }
        : undefined
      void change(
        {
          ...(probe && c.kind === 'cli' ? { params: JSON.parse(sample) } : {}),
          action: probe && c.kind === 'cli' ? 'trial' : probe ? 'probe' : 'save',
          key,
          config: { ...c, schema: JSON.parse(schema) },
          confirm: trusted,
          secrets: clear ? {} : data,
        },
        '已保存并停用，请核对工具后启用。',
      )
    } catch {
      warn('参数定义、测试输入和环境变量必须是 JSON 对象。')
    }
  }
  async function file(f?: File) {
    if (!f) return
    preview([])
    paste('')
    allowReplace(false)
    warn('')
    try {
      if (f.size > 350000) {
        warn('文件过大，请精简到 350,000 字节以内后重新导入。')
        return
      }
      const text = await f.text()
      if (advanced && f.name.toLowerCase().endsWith('.md')) {
        const name = text.match(/^name:\s*(.+)$/m)?.[1] ?? f.name.replace(/\.md$/i, '')
        start({ ...blank, kind: 'skill', name, instructions: text })
        return
      }
      const parsed = imported(text, advanced)
      paste(text)
      allowReplace(false)
      preview(parsed)
    } catch {
      warn(
        advanced
          ? '请使用不含密钥的 MCP JSON、Aria 扩展包或 Markdown 文件。'
          : '请使用不含 headers 和 env 的 mcpServers JSON 文件。',
      )
    }
  }
  const local = draft && ['stdio', 'cli'].includes(draft.kind)
  const mcp = draft && ['stdio', 'mcp'].includes(draft.kind)
  const items = panel?.items.filter((item) => advanced || item.kind === 'mcp' || item.kind === 'stdio') ?? []
  function row(item: ExtensionItem) {
    const { key, name, kind, enabled, tools, disabled } = item
    return (
      <details key={key}>
        <summary>
          {name} · {enabled ? '已启用' : '已停用'}
          {advanced && ' · v' + item.version}
        </summary>
        <p>
          {kinds[kind]} · {tools.length} 个工具 {item.secretKeys.length ? ' · 已配置凭据' : ''}
        </p>
        <pre>
          {kind === 'skill'
            ? item.instructions
            : kind === 'mcp'
              ? item.target
              : JSON.stringify([item.target, ...item.args])}
        </pre>
        {kind !== 'skill' && item.instructions && <p>技能说明 · {item.instructions}</p>}
        {!tools.length && kind !== 'skill' && <p>请先编辑并保存以检查配置。</p>}
        <div className="ext-actions">
          <button
            disabled={!tools.length && kind !== 'skill'}
            onClick={() => void change({ action: 'toggle', key, enabled: !enabled })}
          >
            {enabled ? '停用' : '启用'}
          </button>
          <button onClick={() => start(item, key)}>{advanced ? '编辑与检查' : '编辑连接'}</button>
          {advanced && item.previous && (
            <button onClick={() => void change({ action: 'rollback', key }, '已回退并停用，请重新配置凭据。')}>
              回退至 v{item.previous}（清除凭据）
            </button>
          )}
          <button
            onClick={() => {
              warn('')
              note('')
              ask(key)
            }}
          >
            删除
          </button>
          {remove === key && (
            <SettingsDialog
              title={advanced ? '删除扩展？' : '删除 MCP 服务？'}
              confirm
              busy={busy}
              close={() => ask('')}
            >
              <p>将删除「{name}」的本机配置，无法撤销。</p>
              {error && <p role="alert">{error}</p>}
              <footer>
                <button onClick={() => ask('')}>取消</button>
                <button className="danger" onClick={() => void change({ action: 'delete', key })}>
                  确认删除 {name}
                </button>
              </footer>
            </SettingsDialog>
          )}
        </div>
        {!!tools.length && (
          <details>
            <summary>工具与权限 · {tools.length}</summary>
            {tools.map((t) => (
              <details key={t.name}>
                <summary>
                  {t.name} · {disabled.includes(t.name) ? '已禁止' : kind === 'script' ? '可限时授权' : '逐次确认'}
                </summary>
                <p>{t.description}</p>
                {advanced && <pre>{JSON.stringify(t.schema, null, 2)}</pre>}
                <button
                  onClick={() =>
                    void change({
                      action: 'toggle',
                      key,
                      tool: t.name,
                      enabled: disabled.includes(t.name),
                    })
                  }
                >
                  {disabled.includes(t.name) ? '允许申请调用' : '禁止调用'}
                </button>
              </details>
            ))}
          </details>
        )}
      </details>
    )
  }
  return (
    <section className="local-install ext-center" aria-label={advanced ? '自定义扩展' : 'MCP 服务'}>
      <fieldset
        disabled={busy}
        onChangeCapture={() => {
          note('')
          warn('')
        }}
      >
        {panel && (
          <>
            <div className="ext-actions ext-heading">
              <h3>{advanced ? '高级管理' : 'MCP 服务'}</h3>
              <button onClick={switchView}>
                {advanced ? (
                  <>
                    <ArrowLeft />
                    返回 MCP
                  </>
                ) : (
                  <>
                    <SlidersHorizontal />
                    高级管理
                  </>
                )}
              </button>
            </div>
            {advanced ? (
              <>
                <p>管理本机 MCP、CLI、HTTP API、脚本和技能。隔离脚本可限时授权，其他工具逐次确认。</p>
                <div className="ext-actions">
                  <button onClick={() => start({ ...blank, kind: 'stdio' })}>添加本机 MCP</button>
                  <button onClick={() => start({ ...blank, kind: 'cli' })}>添加 CLI</button>
                  <button onClick={() => start(blank)}>添加扩展</button>
                  <button onClick={() => void change()}>刷新列表</button>
                </div>
                <details>
                  <summary>模板中心</summary>
                  <p>
                    模板只填入示例配置。请核对地址和命令名，自行安装程序。仅支持 Bearer 令牌或环境变量，不支持交互式
                    OAuth 登录。
                  </p>
                  <div className="ext-actions">
                    {templates.map((t) => (
                      <button key={t.name} onClick={() => start(t)}>
                        {t.name}
                      </button>
                    ))}
                  </div>
                </details>
              </>
            ) : (
              <>
                <p>
                  {items.length
                    ? '仅当前助手可用，每次调用前都需确认。'
                    : '还没有 MCP 服务。使用服务商提供的网址连接，保存后再选择启用。'}
                </p>
                <button className="primary" onClick={() => start(blank)}>
                  <Plus />
                  添加服务
                </button>
              </>
            )}
            <details>
              <summary>{advanced ? '导入与导出' : '粘贴或导入 MCP JSON'}</summary>
              <p>
                {advanced
                  ? '接受 mcpServers、Aria 扩展包和 SKILL.md。'
                  : '使用 mcpServers 格式。只导入为停用的服务，编辑后可测试连接。'}
                导入不会执行命令。请移除 headers 和 env，保存后单独配置。
              </p>
              <input
                aria-label="选择扩展文件"
                type="file"
                accept={advanced ? '.json,.md' : '.json'}
                onChange={(e) => {
                  void file(e.target.files?.[0])
                  e.target.value = ''
                }}
              />
              <textarea
                aria-label="扩展 JSON"
                rows={5}
                value={raw}
                onChange={(e) => {
                  paste(e.target.value)
                  preview([])
                  allowReplace(false)
                }}
              />
              <button
                onClick={() => {
                  try {
                    allowReplace(false)
                    preview(imported(raw, advanced))
                    warn('')
                  } catch {
                    warn('无法解析，请检查配置格式并移除 headers 和 env。')
                  }
                }}
              >
                预览配置
              </button>
              {!!batch.length && (
                <>
                  <pre>{JSON.stringify(batch, null, 2)}</pre>
                  {hiddenConflict && <p role="alert">存在同名的其他类型扩展。请修改名称或前往高级管理核对。</p>}
                  {conflict && !hiddenConflict && (
                    <label>
                      <input type="checkbox" checked={replace} onChange={(e) => allowReplace(e.target.checked)} />
                      更新同名扩展并清除原凭据，保留上一版配置供回退
                    </label>
                  )}
                  <button
                    disabled={hiddenConflict || (conflict && !replace)}
                    onClick={() =>
                      void change(
                        {
                          action: 'import',
                          replace: conflict && replace,
                          entries: batch.map((config) => ({ config })),
                        },
                        '已导入，所有扩展均处于停用状态。',
                      )
                    }
                  >
                    确认导入 {batch.length} 项
                  </button>
                </>
              )}
              {advanced && (
                <>
                  <p>导出不含凭据字段，包含命令参数和正文，请先核对。</p>
                  <div className="ext-actions">
                    {exportButtons(panel.items)}
                    {exportButtons(panel.items, true)}
                  </div>
                </>
              )}
            </details>
            {(advanced ? items.length > 0 : items.length > 5) && (
              <label>
                {advanced ? '搜索扩展或工具' : '搜索服务或工具'}
                <input type="search" value={filter} onChange={(e) => search(e.target.value)} />
              </label>
            )}
            {items
              .filter((x) =>
                [x.name, ...x.tools.map((t) => t.name)].some((n) =>
                  n.toLowerCase().includes(filter.trim().toLowerCase()),
                ),
              )
              .map(row)}
            {advanced && (
              <details>
                <summary>调用记录 · {panel.logs.length}</summary>
                {panel.logs.map((l, i) => (
                  <p key={l.time + '-' + i}>
                    {new Date(l.time).toLocaleString()} · {l.name} / {l.operation} · {l.status} · {l.ms} ms
                  </p>
                ))}
              </details>
            )}
          </>
        )}
        {!panel &&
          (error ? <button onClick={() => void change()}>重试</button> : !busy && <p role="status">正在读取服务…</p>)}
        {panel && draft && (
          <SettingsDialog
            title={advanced ? (key ? '编辑扩展' : '添加扩展') : key ? '编辑 MCP 服务' : '添加 MCP 服务'}
            busy={busy}
            close={cancelEditor}
          >
            {advanced && (
              <label>
                扩展类型
                <select
                  value={draft.kind}
                  onChange={(e) =>
                    start(
                      {
                        ...blank,
                        name: draft.name,
                        kind: e.target.value as ExtensionConfig['kind'],
                      },
                      key,
                    )
                  }
                >
                  {Object.entries(kinds).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              {advanced ? '扩展名称' : '服务名称'}
              <input value={draft.name} onChange={(e) => edit({ ...draft, name: e.target.value })} />
            </label>
            {draft.kind === 'script' ? (
              <label>
                脚本正文 · function run(params) 返回对象
                <textarea rows={6} value={draft.target} onChange={(e) => edit({ ...draft, target: e.target.value })} />
              </label>
            ) : (
              draft.kind !== 'skill' && (
                <label>
                  {local ? '程序路径或命令名' : '服务地址（HTTPS 或本机 HTTP）'}
                  <input
                    placeholder={draft.kind === 'mcp' ? 'https://example.com/mcp' : undefined}
                    value={draft.target}
                    onChange={(e) => {
                      edit({ ...draft, target: e.target.value })
                      protect('')
                      trust(false)
                    }}
                  />
                </label>
              )
            )}
            {local && (
              <label>
                固定参数，每行一个，勿填密钥
                <textarea
                  value={draft.args.join('\n')}
                  onChange={(e) => {
                    edit({
                      ...draft,
                      args: e.target.value ? e.target.value.split('\n') : [],
                    })
                    protect('')
                    trust(false)
                  }}
                />
              </label>
            )}
            {draft.kind === 'cli' && (
              <>
                <p>固定参数按行传入。程序从标准输入读取一行 JSON，结果写到标准输出。</p>
                <div className="ext-actions">
                  {['text', 'path'].map((field) => (
                    <button
                      key={field}
                      onClick={() => {
                        note('')
                        warn('')
                        define(JSON.stringify(
                          { type: 'object', properties: { [field]: { type: 'string' } }, required: [field] },
                          null,
                          2,
                        ))
                        setSample(JSON.stringify({ [field]: field === 'text' ? '示例' : 'example.txt' }))
                        trust(false)
                      }}
                    >
                      {field === 'text' ? '使用文本参数模板' : '使用路径参数模板'}
                    </button>
                  ))}
                </div>
                <p>模板会替换下方参数定义和测试输入。</p>
              </>
            )}
            {!mcp && draft.kind !== 'skill' && (
              <label>
                参数定义 · JSON Schema
                <textarea
                  rows={5}
                  value={schema}
                  onChange={(e) => {
                    define(e.target.value)
                    trust(false)
                  }}
                />
              </label>
            )}
            {!['script', 'skill'].includes(draft.kind) && (
              <details open={advanced || !!key || undefined}>
                <summary>{local ? '环境变量' : '身份验证'}（可选）</summary>
                <label>
                  {local ? '环境变量 JSON' : 'Bearer Token'} · 加密保存{key && '，留空仅同地址同参数保留原值'}
                  <input
                    disabled={clear}
                    type="password"
                    autoComplete="off"
                    value={secret}
                    onChange={(e) => {
                      protect(e.target.value)
                      trust(false)
                    }}
                  />
                </label>
                {draft.kind === 'mcp' && <p>仅支持 Bearer Token，不支持网页登录。</p>}
              </details>
            )}
            {advanced && (
              <>
                <label>
                  匹配关键词（逗号分隔）
                  <input
                    value={draft.keywords.join(',')}
                    onChange={(e) =>
                      edit({
                        ...draft,
                        keywords: e.target.value ? e.target.value.split(/[,，]/) : [],
                      })
                    }
                  />
                </label>
                <label>
                  技能说明 · 匹配后发给模型
                  <textarea
                    rows={4}
                    value={draft.instructions}
                    onChange={(e) => edit({ ...draft, instructions: e.target.value })}
                  />
                </label>
              </>
            )}
            {!!panel.items.find((i) => i.key === key)?.secretKeys.length && (
              <label>
                <input
                  type="checkbox"
                  checked={clear}
                  onChange={(e) => {
                    forget(e.target.checked)
                    trust(false)
                  }}
                />
                保存时移除原凭据
              </label>
            )}
            {key &&
              panel.items.some(
                (item) =>
                  item.key === key &&
                  item.secretKeys.length > 0 &&
                  (item.kind !== draft.kind ||
                    item.target !== draft.target ||
                    JSON.stringify(item.args) !== JSON.stringify(draft.args)),
              ) && <p>连接配置已更改，保存时不会沿用原凭据。如需验证，请重新填写。</p>}
            {local && <p>本机程序不在沙箱内，可访问本机文件和网络。仅使用可信程序。</p>}
            {draft.kind === 'cli' && (
              <details
                onToggle={(e) => {
                  if (!e.currentTarget.open) trust(false)
                }}
              >
                <summary>试运行 CLI</summary>
                <label>
                  测试输入 · JSON
                  <textarea
                    rows={3}
                    value={sample}
                    onChange={(e) => {
                      setSample(e.target.value)
                      trust(false)
                    }}
                  />
                </label>
                <pre>{JSON.stringify([draft.target, ...draft.args])}</pre>
                <p>
                  使用上方环境变量真实执行一次，可能修改文件或访问网络。最多等待 15
                  秒，只记录状态和输出大小，不保存配置。
                </p>
                <label>
                  <input type="checkbox" checked={trusted} onChange={(e) => trust(e.target.checked)} />
                  允许本次运行此程序
                </label>
                <button
                  disabled={!trusted || !draft.name.trim() || !draft.target.trim()}
                  onClick={() => {
                    trust(false)
                    save(draft, true)
                  }}
                >
                  运行测试
                </button>
              </details>
            )}
            {mcp && (
              <label>
                <input type="checkbox" checked={trusted} onChange={(e) => trust(e.target.checked)} />
                允许{local ? '立即启动程序' : '连接此服务'}并读取工具清单
              </label>
            )}
            <div className="ext-actions">
              {mcp && (
                <button
                  disabled={!draft.name.trim() || !draft.target.trim() || !trusted}
                  onClick={() => save(draft, true)}
                >
                  测试连接
                </button>
              )}
              <button
                className="primary"
                disabled={!draft.name.trim() || (!!mcp && (!trusted || !draft.target.trim()))}
                onClick={() => save(draft)}
              >
                {mcp ? '连接并保存' : '保存扩展'}
              </button>
              <button onClick={cancelEditor}>取消编辑</button>
            </div>
            {error && <p role="alert">{error}</p>}
            {(busy || status) && <p role="status">{busy ? '正在处理…' : status}</p>}
          </SettingsDialog>
        )}
      </fieldset>
      {!draft && !remove && error && <p role="alert">{error}</p>}
      {!draft && !remove && (busy || status) && <p role="status">{busy ? '正在处理…' : status}</p>}
    </section>
  )
}
