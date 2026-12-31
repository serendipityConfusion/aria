import { PluginStudio } from './PluginStudio'
import { Versions, Sources, Review } from './PackageManagement'
import { ExtensionCenter } from './ExtensionCenter'
import { PluginPreferences } from './PluginPreferences'
import { useState, useEffect, useRef, type ReactNode } from 'react'
import { Plug, Blocks, Download, RefreshCw, PackageCheck, Server, ArrowRight, FolderOpen, FileJson } from 'lucide-react'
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
  page,
  navigate,
  children,
}: {
  page: SpacePage
  navigate: (page: SpacePage) => void
  children: ReactNode
}) {
  const resources = page === 'resources'
  const mcp = page === 'mcp' || page === 'extensions'
  const [review, setReview] = useState<import('@aria/contracts').PackageReview>()
  const [panel, setPanel] = useState<RegistryPanel>()
  const [busy, setBusy] = useState(false)
  const [origin, setOrigin] = useState('')
  const [publicKey, setKey] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [query, search] = useState('')
  const [group, setGroup] = useState('')
  const [category, filter] = useState('all')
  const [reload, setReload] = useState(0)
  const [imported, setImported] = useState(false)
  const [previews, setPreviews] = useState<{ item: LocalPluginPreview; label: string }[]>([])
  const [chosen, setChosen] = useState<string[]>([])
  const [batch, setBatch] = useState<string>()
  const [enable, setEnable] = useState(false)
  const [skipped, setSkipped] = useState<string[]>([])
  const preview = previews[0]?.item
  const installHeading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (preview) {
      installHeading.current?.focus({ preventScroll: true })
      installHeading.current?.scrollIntoView({ block: 'start' })
    }
  }, [preview])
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

  // Only an opted-in assistant with a due check may sync on entry.
  useEffect(() => {
    if (mcp) return
    let active = true
    setError('')
    setBusy(true)
    setReview(undefined)
    setStatus('')
    setImported(false)
    api<RegistryPanel>('library')
      .then(async (p) => {
        if (!active) return
        setPanel(p)
        if (!resources || !p.updates?.due) return
        setStatus('正在验证目录并检查兼容更新…')
        try {
          const result = await api<RegistryResult>('library', { kind: 'sync' })
          if (active) {
            setPanel(result.panel)
            setStatus(
              result.updated?.length ? '已自动更新 ' + result.updated.join('、') : '已检查，没有需要自动更新的技能。',
            )
          }
        } catch (e) {
          const latest = await api<RegistryPanel>('library').catch(() => null)
          if (active) {
            if (latest) setPanel(latest)
            setStatus('')
            setError(message(e))
          }
        }
      })
      .catch((e) => {
        if (active) setError(message(e))
      })
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [reload, resources, mcp])

  async function change(action: RegistryAction) {
    if (!panel || busy) return
    setBusy(true)
    setError('')
    const progress: Partial<Record<RegistryAction['kind'], string>> = {
      connect: '正在验证仓库…',
      refresh: '正在检查更新…',
      automatic: '正在保存更新设置…',
      update: '正在核对版本并升级…',
      review: '正在下载并核对仓库和作者签名…',
      accept: '正在复核版本并安装…',
      download: '正在下载并验证内容…',
      purge: '正在清理版本与设置…',
      uninstall: '正在卸载版本…',
    }
    setStatus(progress[action.kind] ?? '')
    setImported(false)
    try {
      const {
        panel: updated,
        template,
        updated: versions,
        review: pending,
      } = await api<RegistryResult>('library', action)
      setPanel(updated)
      setReview(pending)
      if (pending) {
        setStatus('仓库与作者签名已核对，请检查内容。')
        return
      }
      if (action.kind === 'connect') {
        search('')
        filter('all')
        setGroup('')
      }
      if (action.kind === 'cancelReview') setStatus('已取消安装。')
      else if (action.kind === 'accept') setStatus('已安装签名包，请手动启用。')
      else if (action.kind === 'uninstall' || action.kind === 'purge')
        setStatus(action.kind === 'purge' ? '已清理全部版本和技能设置。' : '已卸载所选版本。')
      else if (action.kind === 'skill') setStatus('已保存当前助手的技能设置。')
      else if (action.kind === 'forget') setStatus('已移除仓库地址。')
      else if (action.kind === 'revoke') setStatus('已撤销信任并停用相关版本。')
      else if (template) {
        const name = await importTemplate(template, updated.source!.origin)
        setImported(true)
        setStatus('已创建「' + name + '」。请在模型设置核对地址并补充密钥。')
      } else if (action.kind === 'automatic')
        setStatus(action.enabled ? '已开启，下次进入资源中心时检查兼容更新。' : '已关闭自动更新。')
      else if (action.kind === 'rollback') setStatus('已回退并暂停该技能的自动升级，手动升级后恢复。')
      else if (versions?.length) setStatus('已更新 ' + versions.join('、'))
      else if (action.kind === 'download') setStatus('技能已安装。点击「启用此版」即可供当前助手使用。')
      else if (action.kind === 'disconnect') {
        search('')
        filter('all')
        setOrigin('')
        setKey('')
        setStatus('已断开。仍可在「已安装插件」管理下载的技能。')
      } else if (action.kind === 'enable' || action.kind === 'disable') setStatus('已更新当前助手的插件。')
      else setStatus('已验证签名并更新资源目录。')
    } catch (e) {
      const latest = await api<RegistryPanel>('library').catch(() => null)
      if (latest) setPanel(latest)
      setReview(undefined)
      setStatus('')
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  const installedByDigest = new Map(panel?.installed.map((i) => [i.digest, i]))
  const upgrades = new Map(panel?.installed.flatMap((i) => (i.update ? [[i.update.digest, i] as const] : [])))
  const localIds = new Set(panel?.installed.filter((i) => i.local).map((i) => i.id))
  const foreignIds = new Set(panel?.installed.filter((i) => i.otherSource).map((i) => i.id))
  const groups = [...new Set(panel?.releases.flatMap((r) => (r.publisher ? [r.publisher.category] : [])))]
  const term = query.trim().toLowerCase()
  const catalog = (panel?.releases ?? [])
    .filter((entry) => {
      if (group && groups.includes(group) && entry.publisher?.category !== group) return false
      if (category === 'updates' && !upgrades.has(entry.digest)) return false
      if (
        category === 'available' &&
        (entry.withdrawn ||
          (entry.kind === 'desktop' && !panel?.desktop) ||
          installedByDigest.has(entry.digest) ||
          foreignIds.has(entry.id) ||
          localIds.has(entry.id) ||
          entry.kind === 'model-template' ||
          upgrades.has(entry.digest))
      )
        return false
      if (category === 'installed') {
        const item = installedByDigest.get(entry.digest)
        if (!item || item.local || item.otherSource) return false
      }
      if (!['all', 'updates', 'installed', 'available'].includes(category) && entry.kind !== category) return false
      return [
        entry.name,
        entry.id,
        entry.description,
        entry.version,
        entry.publisher?.name,
        entry.publisher?.category,
        ...(entry.publisher?.tags ?? []),
      ]
        .join(' ')
        .toLowerCase()
        .includes(term)
    })
    .sort((a, b) => a.id.localeCompare(b.id) || b.version.localeCompare(a.version, 'en', { numeric: true }))
  function activation(item: Installed) {
    if (item.withdrawn) return <span>已下架</span>
    if (item.publisher && !panel?.trusted?.includes(item.publisher.key))
      return <span>信任已撤销，请从原仓库重新核对</span>
    return (
      <>
        {!resources && item.update && !installedByDigest.has(item.update.digest) && (
          <button
            disabled={busy}
            onClick={() => void change({ kind: 'update', digest: item.digest, target: item.update!.digest })}
          >
            升级至 {item.update.version}
          </button>
        )}
        {item.rollback && (
          <button
            disabled={busy}
            onClick={() => void change({ kind: 'rollback', digest: item.digest, target: item.rollback!.digest })}
          >
            回退至 {item.rollback.version}
          </button>
        )}
        {item.pinned && <span>已暂停自动升级</span>}
        {!!item.dependents?.length ? (
          <details>
            <summary>停用</summary>
            <p>停用后以下技能缺少必需工具 · {item.dependents.join('、')}</p>
            <button
              disabled={busy}
              onClick={() => void change({ kind: 'disable', digest: item.digest, dependents: item.dependents })}
            >
              确认停用
            </button>
          </details>
        ) : (
          <button
            disabled={busy}
            onClick={() =>
              void change(
                item.active
                  ? { kind: 'disable', digest: item.digest, dependents: item.dependents }
                  : { kind: 'enable', digest: item.digest },
              )
            }
          >
            {item.active ? '停用' : '启用此版'}
          </button>
        )}
      </>
    )
  }
  const tabs = (
    <nav className="plugin-tabs" aria-label="插件分类">
      <button
        disabled={!mcp && busy}
        aria-current={!resources && !mcp ? 'page' : undefined}
        onClick={() => navigate('plugins')}
      >
        <PackageCheck />
        已安装插件
      </button>
      <button
        disabled={!mcp && busy}
        aria-current={resources ? 'page' : undefined}
        onClick={() => navigate('resources')}
      >
        <Blocks />
        资源中心
      </button>
      {localCore && !remote && (
        <button disabled={!mcp && busy} aria-current={mcp ? 'page' : undefined} onClick={() => navigate('mcp')}>
          <Plug />
          MCP
        </button>
      )}
    </nav>
  )
  if (mcp)
    return (
      <>
        {tabs}
        <div className="library">
          <ExtensionCenter
            key={assistant + page}
            advanced={page === 'extensions'}
            switchView={() => navigate(page === 'mcp' ? 'extensions' : 'mcp')}
          />
        </div>
      </>
    )
  return (
    <>
      {tabs}
      {!resources && (
        <div hidden={!!preview} className="installed-plugins">
          {children}
        </div>
      )}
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
            <h3 ref={installHeading} tabIndex={-1}>
              {preview?.codex ? '预览 Codex 技能' : '从本机安装'}
            </h3>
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
                  {!chosen.length && <p role="status">请至少选择一个要安装的技能。</p>}
                  {busy && <p role="status">正在处理安装选择…</p>}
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
                <details>
                  <summary>支持的格式与大小</summary>
                  <p>
                    选择 JSON 插件包、SKILL.md 或包含 manifest.yaml 和 skills 或 tools 的文件夹。单独选 SKILL.md
                    不含参考资料和调用策略，建议选择完整技能文件夹。支持纯文本技能、内置工具、隔离脚本、本机 Shell 和
                    HTTPS 查询，最大 1 MiB。
                  </p>
                </details>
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
        {!resources && localCore && !remote && panel?.desktop && !preview && <PluginStudio />}
        {!resources && localCore && !remote && panel && !preview && (
          <PluginPreferences key={'settings-' + assistant} available={panel.system ?? { shell: panel.shell }} />
        )}
        {!panel && !error && resources && <p role="status">正在读取资源配置…</p>}
        {!!panel?.incompatibleLocal && (
          <p role="status">
            有 {panel.incompatibleLocal} 个本机包不兼容，已停用并保留原文件。旧命令插件请改用 Shell 技能。
          </p>
        )}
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
            <Sources panel={panel} change={change} busy={busy} />
            {panel.source ? (
              <>
                <strong>{panel.source.origin}</strong>
                <details>
                  <summary>签名来源 · Ed25519 已验证</summary>
                  <p>{panel.source.publicKey}</p>
                </details>
                {panel.updates && (
                  <>
                    <label className="auto-update">
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={panel.updates.enabled}
                        onChange={(e) =>
                          void change({
                            kind: 'automatic',
                            enabled: e.target.checked,
                            origin: panel.source!.origin,
                            publicKey: panel.source!.publicKey,
                          })
                        }
                      />
                      {assistantName}自动更新已启用的纯文本技能
                    </label>
                    <p>
                      仅限当前签名来源。开启后每隔 24
                      小时首次进入资源中心，或点击「检查更新」时，自动下载并启用兼容新版。旧版保留，可离线回退。
                    </p>
                  </>
                )}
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
            <p>连接、更新和下载时访问资源中心。不会上传{localCore ? '这台 Mac 的' : ''}会话、文件或模型密钥。</p>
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
                    {item.update && ' · 可更新至 ' + item.update.version}
                  </p>
                  <Versions panel={panel} change={change} busy={busy} item={item} />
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
        {resources && panel && review && (
          <Review
            key={review.token}
            panel={panel}
            change={change}
            busy={busy}
            review={review}
            cancel={() => void change({ kind: 'cancelReview', token: review.token })}
          />
        )}
        {resources && panel?.source && !review && (
          <section aria-label="可用资源">
            <h3>插件市场 · {catalog.length} 个版本</h3>
            <div className="market-filter">
              <input
                type="search"
                aria-label="搜索资源"
                placeholder="搜索名称、作者、分类或标签"
                value={query}
                onChange={(e) => search(e.target.value)}
              />
              <select aria-label="资源筛选" value={category} onChange={(e) => filter(e.target.value)}>
                <option value="all">全部资源</option>
                <option value="plugin">纯文本技能</option>
                <option value="desktop">桌面插件</option>
                <option value="model-template">模型模板</option>
                <option value="available">可安装</option>
                <option value="installed">已安装</option>
                <option value="updates">兼容更新</option>
              </select>
              {!!groups.length && (
                <select aria-label="插件分类筛选" value={group} onChange={(e) => setGroup(e.target.value)}>
                  <option value="">全部分类</option>
                  {groups.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                </select>
              )}
            </div>
            {!catalog.length && <p>{panel.releases.length ? '没有符合条件的资源。' : '暂无可用资源。'}</p>}
            {catalog.map((entry) => {
              const installed = installedByDigest.get(entry.digest)
              const upgrade = upgrades.get(entry.digest)
              const sourceConflict = entry.kind !== 'model-template' && foreignIds.has(entry.id)
              const localConflict = entry.kind !== 'model-template' && localIds.has(entry.id)
              return (
                <div className="release" key={entry.digest}>
                  <div>
                    <strong>
                      {entry.name} · {entry.version}
                    </strong>
                    <p>
                      {entry.kind === 'plugin' ? '纯文本技能' : entry.kind === 'desktop' ? '桌面插件' : '模型模板'}
                      {entry.publisher &&
                        ' · ' + [entry.publisher.name, entry.publisher.category, ...entry.publisher.tags].join(' · ')}
                      {upgrade && ' · 可从 ' + upgrade.version + ' 升级'}
                      {installed &&
                        !sourceConflict &&
                        !localConflict &&
                        !entry.withdrawn &&
                        (installed.active ? ' · 已启用' : ' · 已安装')}{' '}
                      · {entry.description}
                    </p>
                    <details>
                      <summary>版本信息</summary>
                      <p>发布时间 · {new Date(entry.publishedAt).toLocaleString()}</p>
                      {entry.publisher && (
                        <>
                          <p>作者公钥 · {entry.publisher.key}</p>
                          <p>权限与导出 · {entry.permissions?.join('、') || '无'}</p>
                        </>
                      )}
                      <p>
                        {entry.id} · {entry.bytes} 字节 · SHA-256 {entry.digest}
                      </p>
                    </details>
                  </div>
                  {entry.withdrawn ? (
                    <span>已下架 · {entry.withdrawn}</span>
                  ) : sourceConflict ? (
                    <span>其他来源已安装同名插件</span>
                  ) : localConflict ? (
                    <span>本机已有同名插件</span>
                  ) : entry.kind === 'desktop' && (!installed || !panel.trusted?.includes(entry.publisher!.key)) ? (
                    panel.desktop ? (
                      <button disabled={busy} onClick={() => void change({ kind: 'review', digest: entry.digest })}>
                        验签并查看源码
                      </button>
                    ) : (
                      <span>请在 Mac 本机安装</span>
                    )
                  ) : upgrade ? (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void change(
                          installed
                            ? { kind: 'enable', digest: entry.digest }
                            : { kind: 'update', digest: upgrade.digest, target: entry.digest },
                        )
                      }
                    >
                      升级并启用
                    </button>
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
    </>
  )
}

const dependencyLabels = {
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
              {ref.tool.startsWith('shell.') && (
                <strong>
                  {' '}
                  · 本机 Shell ·{' '}
                  {(
                    {
                      'shell.isolated': '空目录，离线',
                      'shell.read': '只读目录副本，离线',
                      'shell.scratch': '临时写入副本，不写回，离线',
                      'shell.network': '允许联网，可能外发输入',
                    } as Record<string, string>
                  )[ref.tool] ?? '未知权限'}{' '}
                  · 逐次确认
                </strong>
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
                  : id + ' · ' + (impl.kind === 'script' ? '本机隔离脚本' : '外部 HTTPS 查询')}
              </strong>
              <p>{description}</p>
              {impl.kind === 'https' ? (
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
