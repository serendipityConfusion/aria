import { useState, useEffect, type ReactNode } from 'react'
import { Blocks, Download, RefreshCw, PackageCheck, Server, ArrowRight, FolderOpen, FileJson } from 'lucide-react'
import type {
  PluginDiagnostics,
  LocalPluginPreview,
  RegistryPanel,
  RegistryAction,
  RegistryResult,
  ModelTemplate,
} from '@aria/contracts'
import type { SpacePage } from './space'
import { CodexDetails, CodexImport, type Candidate } from './CodexSkills'
import { codexPackages } from './codex-import'
import { api, assistant, localCore, message, remote } from './api'
import { listDrafts, saveDraft } from './model-drafts'

async function importTemplate(t: ModelTemplate, origin: string) {
  const existing = await listDrafts()
  const label = t.name.slice(0, 54)
  let name = label
  for (let i = 2; existing.some((d) => d.profile.name === name); i++) name = label + ' (' + i + ')'
  const first = t.candidates[0]!
  await saveDraft(
    {
      name,
      format: t.format,
      model: first.name,
      baseUrl: t.baseUrl ?? '',
      proxy: '',
      apiKey: '',
      contextWindow: Math.min(...t.candidates.map((c) => c.contextWindow)),
      maxOutputTokens: Math.min(...t.candidates.map((c) => c.maxOutputTokens)),
      ...(t.format === 'anthropic' ? { anthropicVersion: '2023-06-01' } : {}),
    },
    0,
    undefined,
    {
      models: t.candidates.map((c) => c.name),
      source: { origin, id: t.id, version: t.version },
    },
  )
  return name
}

type Installed = RegistryPanel['installed'][number]

export function PluginResources({
  resources,
  navigate,
  children,
}: {
  resources: boolean
  navigate: (page: SpacePage) => void
  children: ReactNode
}) {
  const [panel, setPanel] = useState<RegistryPanel>()
  const [busy, setBusy] = useState(false)
  const [origin, setOrigin] = useState('')
  const [publicKey, setKey] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [reload, setReload] = useState(0)
  const [imported, setImported] = useState(false)
  const [previews, setPreviews] = useState<{ item: LocalPluginPreview; label: string }[]>([])
  const [chosen, setChosen] = useState<string[]>([])
  const [batch, setBatch] = useState<string>()
  const [enable, setEnable] = useState(false)
  const [skipped, setSkipped] = useState<string[]>([])
  const preview = previews[0]?.item
  const assistantName = assistant === 'main' ? '工作助手' : '生活助手'
  async function local(action: 'file' | 'folder' | 'cancel' | 'install' | Candidate[] | File[]) {
    if (remote || !panel || busy) return
    setBusy(true)
    setStatus('')
    setError('')
    setImported(false)
    try {
      if (action === 'install' || action === 'cancel') {
        if (!preview) return
        const updated = await api<RegistryPanel | undefined>(localCore ? 'library/confirm' : 'library/codex/confirm', {
          ...(batch ? { batch, digests: chosen } : { digest: preview.digest }),
          confirm: action === 'install',
          enable,
        })
        if (updated && action === 'install') {
          setPanel(updated)
          setStatus(
            '已安装' +
              (previews.length === 1 ? '「' + preview.name + '」' : chosen.length + ' 个技能') +
              (preview.diagnostics
                ? '。默认未启用，请先核对依赖和可用技能。'
                : enable
                  ? '，已为' + assistantName + '启用。'
                  : '。点击「启用此版」后，' + assistantName + '即可使用。'),
          )
        }
        setPreviews([])
        return
      }
      setEnable(false)
      setSkipped([])
      if (!Array.isArray(action)) {
        const item = await api<LocalPluginPreview | undefined>('library/preview', { kind: action })
        setBatch(undefined)
        if (item) {
          setPreviews([{ item, label: item.name }])
          setChosen([item.digest])
        }
        return
      }
      const entries = localCore
        ? (action as Candidate[]).map((candidate) => ({ candidate, label: candidate.source + '/' + candidate.folder }))
        : await codexPackages(action as File[])
      const token = entries.length > 1 ? crypto.randomUUID() : undefined
      const rows: typeof previews = []
      const errors: string[] = []
      const selected = new Map<string, string>()
      for (const entry of entries) {
        if (entries.length > 1) setStatus('正在预览 ' + (rows.length + errors.length + 1) + ' / ' + entries.length)
        if ('error' in entry) {
          errors.push(entry.label + ' · ' + entry.error)
          continue
        }
        try {
          const item =
            'candidate' in entry
              ? await api<LocalPluginPreview>('library/preview', { kind: 'codex', ...entry.candidate, batch: token })
              : await api<LocalPluginPreview>('library/codex/preview' + (token ? '?batch=' + token : ''), entry.pkg)
          if (rows.some((row) => row.item.digest === item.digest)) {
            errors.push(entry.label + ' · 已跳过重复包')
            continue
          }
          rows.push({ item, label: entry.label })
          if (!selected.has(item.id)) selected.set(item.id, item.digest)
        } catch (e) {
          errors.push(entry.label + ' · ' + message(e))
        }
      }
      setStatus('')
      setBatch(token)
      setPreviews(rows)
      setChosen([...selected.values()])
      setSkipped(errors)
    } catch (e) {
      setPreviews([])
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }

  // Read only the current runtime's cached catalog. Network access is explicit.
  useEffect(() => {
    let active = true
    setError('')
    api<RegistryPanel>('library')
      .then((p) => {
        if (active) setPanel(p)
      })
      .catch((e) => {
        if (active) setError(message(e))
      })
    return () => {
      active = false
    }
  }, [reload])

  async function change(action: RegistryAction) {
    if (!panel || busy) return
    setBusy(true)
    setError('')
    setStatus('')
    setImported(false)
    try {
      const { panel: updated, template } = await api<RegistryResult>('library', action)
      setPanel(updated)
      if (template) {
        const name = await importTemplate(template, updated.source!.origin)
        setImported(true)
        setStatus('已创建「' + name + '」。请在模型设置核对地址并补充密钥。')
      } else if (action.kind === 'download') setStatus('技能已安装。点击「启用此版」即可供当前助手使用。')
      else if (action.kind === 'disconnect') {
        setOrigin('')
        setKey('')
        setStatus('已断开。仍可在「已安装插件」管理下载的技能。')
      } else if (action.kind === 'enable' || action.kind === 'disable') setStatus('已更新当前助手的插件。')
      else setStatus('已验证签名并更新资源目录。')
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  function activation(item: Installed) {
    if (item.withdrawn) return <span>已下架</span>
    return (
      <button
        disabled={busy}
        onClick={() => void change({ kind: item.active ? 'disable' : 'enable', digest: item.digest })}
      >
        {item.active ? '停用' : '启用此版'}
      </button>
    )
  }
  return (
    <>
      <nav className="plugin-tabs" aria-label="插件分类">
        <button aria-current={!resources ? 'page' : undefined} onClick={() => navigate('plugins')}>
          <PackageCheck />
          已安装插件
        </button>
        <button aria-current={resources ? 'page' : undefined} onClick={() => navigate('resources')}>
          <Blocks />
          资源中心
        </button>
      </nav>
      <div className="library" aria-busy={busy}>
        {!resources && skipped.length > 0 && (
          <details open role="alert">
            <summary>已跳过 {skipped.length} 项</summary>
            {skipped.map((s, i) => (
              <p key={i}>{s}</p>
            ))}
          </details>
        )}
        {!resources && !remote && panel && !panel.damaged && !preview && (
          <CodexImport busy={busy} choose={(choice) => void local(choice)} />
        )}
        {!resources && !remote && (localCore || preview) && panel && !panel.damaged && (
          <section className="local-install" aria-label={preview?.codex ? '预览 Codex 技能' : '从本机安装'}>
            <h3>{preview?.codex ? '预览 Codex 技能' : '从本机安装'}</h3>
            {preview ? (
              <>
                {previews.length === 1 ? (
                  <PackageDetails preview={preview} />
                ) : (
                  <>
                    <p>
                      已选 {chosen.length} / {previews.length} 个技能。每个名称只能选择一个版本。
                    </p>
                    {previews.map(({ item, label }) => (
                      <article className="skill-choice" key={item.digest}>
                        <label>
                          <input
                            type="checkbox"
                            disabled={busy}
                            checked={chosen.includes(item.digest)}
                            onChange={(e) => {
                              const other = chosen.filter(
                                (d) => !previews.some((p) => p.item.digest === d && p.item.id === item.id),
                              )
                              setChosen(e.target.checked ? [...other, item.digest] : other)
                            }}
                          />
                          {'$' + item.codex!.name} · {label}
                        </label>
                        <details>
                          <summary>查看说明与脚本 · v{item.version}</summary>
                          <PackageDetails preview={item} />
                        </details>
                      </article>
                    ))}
                  </>
                )}
                {preview.codex && (
                  <label className="enable-skills">
                    <input
                      type="checkbox"
                      checked={enable}
                      disabled={busy}
                      onChange={(e) => setEnable(e.target.checked)}
                    />
                    同时为{assistantName}启用
                  </label>
                )}
                {enable &&
                  previews.some(
                    (p) =>
                      chosen.includes(p.item.digest) &&
                      panel.installed.some((old) => old.id === p.item.id && old.active),
                  ) && <p>启用后会替换当前助手正在使用的同名版本，旧版仍保留。</p>}
                <p>
                  {preview.codex
                    ? '请仅安装可信技能。启用自动匹配会将名称和描述提供给模型，命中后发送说明和按需选读的参考资料。安装不会运行脚本或新增目录权限。每次运行前请核对源码和参数。'
                    : '此插件来自本机，未经资源中心签名验证。请核对技能正文和工具来源。启用后，匹配的技能说明和工具结果会提供给模型。安装不会新增目录授权。'}
                </p>
                <div>
                  <button className="primary" disabled={busy || !chosen.length} onClick={() => void local('install')}>
                    确认安装
                  </button>
                  <button disabled={busy} onClick={() => void local('cancel')}>
                    取消
                  </button>
                </div>
              </>
            ) : (
              <>
                <p>
                  选择 JSON 插件包、SKILL.md 或包含 manifest.yaml 和 skills 或 tools 的文件夹。单独选 SKILL.md
                  不含参考资料和调用策略，建议选择完整技能文件夹。支持纯文本技能、内置工具、隔离脚本、本机 CLI 和 HTTPS
                  查询，最大 1 MiB。
                </p>
                <div>
                  <button disabled={busy} onClick={() => void local('file')}>
                    <FileJson />
                    选择插件包
                  </button>
                  <button disabled={busy} onClick={() => void local('folder')}>
                    <FolderOpen />
                    选择插件文件夹
                  </button>
                </div>
              </>
            )}
          </section>
        )}
        {!resources && localCore && !remote && panel?.cli && !preview && (
          <details className="local-install" aria-label="本机命令行">
            <summary>本机命令行 · {panel.cli.entries.filter((e) => e.available).length} 个可用</summary>
            <p>仅对当前助手生效。按程序逐次确认，输出将发给直连模型。</p>
            <p>
              配置文件 <code>~/.config/aria/cli.json</code> 必须归当前用户所有，权限设为
              600。保存后重新打开此页即可查看。
            </p>
            {panel.cli.status === 'invalid' && <p role="alert">配置不可用，请检查文件权限、JSON 格式和重复名称。</p>}
            {panel.cli.status === 'conflict' && <p role="alert">请先停用同名插件 trustedcli。</p>}
            {panel.cli.entries.map((e) => (
              <p key={e.id} style={{ overflowWrap: 'anywhere' }}>
                <strong>{e.available ? '/skill trustedcli.' + e.id : '未找到程序 · ' + e.id}</strong>
                <br />
                {e.program} ·{' '}
                {
                  {
                    isolated: '空目录，离线',
                    read: '只读目录副本，离线',
                    scratch: '可写临时副本，不写回，离线',
                    network: '空目录，允许联网',
                  }[e.mode]
                }{' '}
                · {e.timeoutMs} ms · {e.shared ? '允许技能引用' : '仅直接调用'}
                {e.available && (e.cliVersion ? ' · 程序版本 ' + e.cliVersion : ' · 版本未知，可单独请求 --version')}
              </p>
            ))}
            <details>
              <summary>查看配置示例</summary>
              <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                {JSON.stringify(
                  [{ assistant: 'main', id: 'count', program: 'wc', description: '统计行数', mode: 'read' }],
                  null,
                  2,
                )}
              </pre>
            </details>
          </details>
        )}
        {!panel && !error && resources && <p role="status">正在读取资源配置…</p>}
        {panel?.damaged && (
          <p role="alert">
            本地资源校验失败，已暂停扩展技能并保留原文件。内置插件仍可使用，请核对数据目录中的 library.json 后重启。
          </p>
        )}
        {resources && panel && !panel.damaged && (
          <section aria-label="资源来源">
            <h3>
              <Server />
              {panel.source ? '已连接资源中心' : '连接资源中心'}
            </h3>
            {panel.source ? (
              <>
                <strong>{panel.source.origin}</strong>
                <p>
                  目录版本 {panel.source.revision} · 上次检查 {new Date(panel.source.checkedAt).toLocaleString()}
                </p>
                <div>
                  <button disabled={busy} onClick={() => void change({ kind: 'refresh' })}>
                    <RefreshCw />
                    检查更新
                  </button>
                  <button disabled={busy} onClick={() => void change({ kind: 'disconnect' })}>
                    断开连接
                  </button>
                </div>
              </>
            ) : (
              <>
                <p>可选。连接后可安装技能、导入模型模板。不连接也能使用内置插件和已下载的技能。</p>
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    void change({ kind: 'connect', origin: origin.trim(), publicKey: publicKey.trim() })
                  }}
                >
                  <label>
                    资源中心地址
                    <input
                      type="url"
                      required
                      placeholder="http://127.0.0.1:3211"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={origin}
                      onChange={(e) => setOrigin(e.target.value)}
                    />
                  </label>
                  <label>
                    Ed25519 签名公钥
                    <input
                      required
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="由资源中心管理员提供"
                      value={publicKey}
                      onChange={(e) => setKey(e.target.value)}
                    />
                  </label>
                  <button className="primary" disabled={busy || !origin.trim() || !publicKey.trim()}>
                    验证并连接
                  </button>
                </form>
              </>
            )}
            <p>仅连接、检查更新或下载时访问资源中心。不会上传{localCore ? '这台 Mac 的' : ''}会话、文件或模型密钥。</p>
          </section>
        )}
        {error && (
          <p role="alert">
            {error} {!panel && <button onClick={() => setReload((n) => n + 1)}>重试</button>}
          </p>
        )}
        {status && (
          <p role="status">
            {status}
            {imported && (
              <button onClick={() => navigate('models')}>
                打开模型设置
                <ArrowRight />
              </button>
            )}
          </p>
        )}
        {!resources && !!panel?.installed.length && (
          <section aria-label="已安装扩展">
            <h3>已安装扩展</h3>
            <p>同一插件只能启用一个版本。切换版本仅影响{assistant === 'main' ? '工作助手' : '生活助手'}的新任务。</p>
            {panel.installed.map((item) => (
              <div className="release" key={item.digest}>
                <div>
                  <strong>
                    {item.name} · {item.version}
                  </strong>
                  <p>
                    {item.active ? '已启用' : '未启用'} · {item.origin}
                  </p>
                  {item.diagnostics && <Dependencies data={item.diagnostics} />}
                  {item.codex && (
                    <>
                      <p>{item.description}</p>
                      <CodexDetails info={item.codex} />
                    </>
                  )}
                  {!item.codex && !!item.tools?.length && <p>工具 · {item.tools.join('、')}</p>}
                </div>
                {activation(item)}
              </div>
            ))}
          </section>
        )}
        {resources && panel?.source && (
          <section aria-label="可用资源">
            <h3>可用资源</h3>
            {!panel.releases.length && <p>暂无可用资源。</p>}
            {panel.releases.map((entry) => {
              const installed = panel.installed.find((i) => i.digest === entry.digest)
              const localConflict = panel.installed.some((i) => i.local && entry.kind === 'plugin' && i.id === entry.id)
              return (
                <div className="release" key={entry.digest}>
                  <div>
                    <strong>
                      {entry.name} · {entry.version}
                    </strong>
                    <p>
                      {entry.kind === 'plugin' ? '纯文本技能' : '模型模板'}
                      {installed &&
                        !localConflict &&
                        !entry.withdrawn &&
                        (installed.active ? ' · 已启用' : ' · 已安装')}{' '}
                      · {entry.description}
                    </p>
                    <details>
                      <summary>版本信息</summary>
                      <p>
                        {entry.id} · {entry.bytes} 字节 · SHA-256 {entry.digest}
                      </p>
                    </details>
                  </div>
                  {entry.withdrawn ? (
                    <span>已下架</span>
                  ) : localConflict ? (
                    <span>本机已有同名插件</span>
                  ) : installed ? (
                    activation(installed)
                  ) : (
                    <button disabled={busy} onClick={() => void change({ kind: 'download', digest: entry.digest })}>
                      <Download />
                      {entry.kind === 'plugin' ? '安装技能' : '导入模板'}
                    </button>
                  )}
                </div>
              )
            })}
          </section>
        )}
      </div>
      {!resources && children}
    </>
  )
}

const dependencyLabels = {
  cliUnknown: '未核实程序版本，请先单独确认运行 --version',
  cliVersion: '程序版本不符合要求，请核对安装版本',
  missing: '缺少插件或工具，请核对完整工具名',
  disabled: '提供方未启用',
  version: '当前版本不符合要求',
  private: '工具未公开导出',
  cycle: '循环依赖',
  restricted: '已匹配，调用前逐次确认',
}

function Dependencies({ data }: { data: PluginDiagnostics }) {
  if (!data.exports.length && !data.references.length) return null
  const blocked = new Set(
    data.references.filter((ref) => !ref.optional && ref.status !== 'restricted').map((ref) => ref.skill),
  )
  return (
    <div className="dependency-report" role="group" aria-label="本机依赖诊断">
      {!!data.exports.length && <p>导出工具 · {data.exports.join('、')}（仅声明，不授予调用权限）</p>}
      {!!data.references.length && (
        <>
          <p>按当前助手已启用的版本核对。本机直连模型调用跨插件工具时需单独确认。</p>
          {data.references.map((ref) => (
            <p key={ref.skill + ':' + ref.tool}>
              <strong>{ref.skill}</strong> → {ref.tool} {ref.range}
              {ref.version && '（当前 ' + ref.version + '）'} · {dependencyLabels[ref.status]}
              {ref.tool.startsWith('trustedcli.') && (
                <>
                  {ref.cliRange && ' · 程序要求 ' + ref.cliRange}
                  {ref.cliVersion && ' · 已检测 ' + ref.cliVersion}
                  {ref.status === 'missing' && ' · 请从可信来源安装程序，并在 cli.json 中为当前助手配置对应 id'}
                  {ref.status === 'private' && ' · 如信任此技能，可为该程序配置 share: true'}
                </>
              )}
              {ref.cycle && ' · ' + ref.cycle.join(' → ')} ·{' '}
              {ref.status === 'restricted'
                ? ref.optional
                  ? '可选'
                  : '必需'
                : ref.optional
                  ? '可选，跳过此工具'
                  : '必需，此技能不可用'}
            </p>
          ))}
          {!!blocked.size && <p>受影响的技能不会参与匹配或执行。其他技能可独立使用。</p>}
        </>
      )}
    </div>
  )
}

function PackageDetails({ preview }: { preview: LocalPluginPreview }) {
  return (
    <>
      <strong>
        {preview.name} · v{preview.version}
      </strong>
      <p>
        {preview.id} · {preview.skills.length} 个技能 · {preview.bytes.toLocaleString()} 字节
      </p>
      {preview.diagnostics && <Dependencies data={preview.diagnostics} />}
      {preview.codex && <CodexDetails info={preview.codex} />}
      {preview.skills.map((skill) => (
        <details key={skill.id} open={preview.codex ? true : undefined}>
          <summary>{preview.codex ? '技能说明' : skill.name + ' · ' + skill.id}</summary>
          <p>{skill.description}</p>
          {!!skill.keywords.length && <p>关键词 · {skill.keywords.join('、')}</p>}
          {!preview.codex && !!skill.toolIds.length && <p>可调用工具 · {skill.toolIds.join('、')}</p>}
          <pre>{skill.instructions}</pre>
        </details>
      ))}
      {(preview.tools.length > 0 || preview.skills.some((s) => s.toolIds.length > 0)) && (
        <>
          <h4>工具与权限</h4>
          {[...new Set(preview.skills.flatMap((s) => s.toolIds))]
            .filter((id) => !preview.tools.some((t) => t.id === id))
            .map((id) => (
              <p key={id}>
                {id} ·{' '}
                {id === 'calendar.create'
                  ? '创建日程，写入前逐次确认'
                  : id.startsWith('calendar.')
                    ? '查询日历空档'
                    : id.endsWith('.read')
                      ? '可读取已授权文件正文'
                      : id.endsWith('.search')
                        ? '在授权目录中检索'
                        : '查询当地时间'}
              </p>
            ))}
          {preview.tools.map(({ id, description, implementation: impl }) => (
            <div className="package-tool" key={id}>
              <strong>
                {impl.kind === 'codex'
                  ? impl.path + ' · 隔离运行'
                  : id +
                    ' · ' +
                    (impl.kind === 'cli'
                      ? '本机 CLI · ' + impl.program
                      : impl.kind === 'script'
                        ? '本机隔离脚本'
                        : '外部 HTTPS 查询')}
              </strong>
              <p>{description}</p>
              {impl.kind === 'cli' ? (
                <p>
                  {impl.program === 'git' ? 'git diff --no-index · 比较两段文本' : 'jq -S . · 格式化 JSON'}
                  。逐次确认，仅处理提交的文本，不访问项目目录或网络。
                </p>
              ) : impl.kind === 'https' ? (
                <p>
                  每次请求都需确认发送的参数。
                  <br />
                  GET {impl.url}
                </p>
              ) : (
                <details>
                  <summary>查看脚本 · {impl.path}</summary>
                  <pre>{impl.source}</pre>
                </details>
              )}
            </div>
          ))}
        </>
      )}
      <details>
        <summary>校验摘要</summary>
        <code>SHA-256 {preview.digest}</code>
      </details>
    </>
  )
}
