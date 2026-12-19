import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ExternalLink, LoaderCircle, RefreshCw, Search } from 'lucide-react'
import type { CodexApp, CodexConnections, CodexInstall, CodexMarketplace, CodexPluginPreview } from '@aria/contracts'
import { api } from './api'

type Props = {
  id: string
  profile: string
  busy: string
  run: (action: string, work: () => Promise<void>) => Promise<void>
  refresh: () => Promise<void>
  mcp: () => void
  children: ReactNode
}
const states = {
  connected: '可调用',
  disabled: '已停用',
  unavailable: '暂不可用',
  unknown: '未提供授权链接',
  connect: '连接应用',
}
const matches = (text: string, q: string) => text.toLowerCase().includes(q.trim().toLowerCase())

export function CodexExtensions({ id, profile, busy, run, refresh, mcp, children }: Props) {
  const [market, setMarket] = useState<CodexMarketplace>()
  const [preview, setPreview] = useState<CodexPluginPreview>()
  const [installed, setInstalled] = useState<CodexInstall>()
  const [connections, setConnections] = useState<CodexConnections>()
  const [query, setQuery] = useState('')
  const [checking, setChecking] = useState<CodexApp>()
  const [opened, setOpened] = useState(false)
  const locked = !!busy
  const root = useRef<HTMLDivElement>(null)
  const top = () => root.current?.scrollIntoView({ block: 'start' })
  function browse(force = false) {
    void run('plugins', async () => {
      const next = await api<CodexMarketplace>('agent/plugins', { id, refresh: force })
      setMarket(next)
      setPreview(undefined)
      setInstalled(undefined)
      top()
    })
  }
  function show(key: string) {
    void run('preview', async () => {
      setPreview(await api<CodexPluginPreview>('agent/previewPlugin', { id, key }))
      top()
    })
  }
  function install(confirmation: string) {
    void run('install', async () => {
      const result = await api<CodexInstall>('agent/installPlugin', { id, confirmation, confirm: true }).catch((e) => {
        setPreview(undefined)
        throw e
      })
      setInstalled(result)
      top()
      await refresh()
    })
  }
  function apps() {
    setOpened(false)
    void run('apps', async () => {
      const next = await api<CodexConnections>('agent/apps', { id })
      if (!connections) setQuery('')
      setConnections(next)
      setPreview(undefined)
      setMarket(undefined)
      setInstalled(undefined)
      top()
      await refresh()
    })
  }
  function connect(app: CodexApp) {
    void run('connect', async () => {
      setChecking(app)
      setOpened(false)
      await api('agent/connectApp', { id, key: app.key, confirm: true })
      setOpened(true)
    })
  }
  useEffect(() => {
    if (!opened || locked) return
    const focus = () => apps()
    window.addEventListener('focus', focus)
    return () => window.removeEventListener('focus', focus)
  }, [opened, locked])
  function back() {
    setQuery('')
    setChecking(undefined)
    setOpened(false)
    if (installed) {
      browse(true)
      return
    }
    if (preview) setPreview(undefined)
    else {
      setMarket(undefined)
      setConnections(undefined)
    }
    top()
  }
  function row(app: CodexApp) {
    return (
      <div className="extension-row" key={app.key}>
        <span>
          <b>{app.name}</b>
          {app.origin && <small>{app.origin}</small>}
        </span>
        {app.state === 'connect' ? (
          <button className="resource-check" disabled={locked} onClick={() => connect(app)}>
            连接 <ExternalLink />
          </button>
        ) : (
          <small>{states[app.state]}</small>
        )}
      </div>
    )
  }
  const plugins = market?.plugins.filter((p) => matches([p.name, p.marketplace, p.summary].join(' '), query))
  const visible = connections?.apps.filter((a) => matches(a.name, query))
  const checked = connections?.apps.find((a) => a.key === checking?.key)
  const loading: Record<string, string> = {
    plugins: '正在读取插件目录…',
    preview: '正在读取插件详情…',
    install: '正在安装并刷新配置…',
    apps: '正在检查应用状态…',
    connect: '正在打开浏览器…',
  }
  return (
    <div ref={root} className="codex-extensions">
      {!market && !connections ? (
        <div className="extension-actions">
          <button className="resource-check" disabled={locked} onClick={() => browse()}>
            浏览插件
          </button>
          <button className="resource-check" disabled={locked} onClick={() => apps()}>
            连接应用
          </button>
        </div>
      ) : (
        <div className="extension-actions">
          <button disabled={locked} onClick={back}>
            <ArrowLeft />
            {preview ? '插件列表' : '返回'}
          </button>
          <strong>{connections ? '连接应用' : (preview?.plugin.name ?? '浏览插件')}</strong>
          {!preview && (
            <button aria-label="刷新列表" disabled={locked} onClick={() => (connections ? apps() : browse(true))}>
              <RefreshCw />
            </button>
          )}
        </div>
      )}
      {loading[busy] && (
        <p role="status">
          <LoaderCircle className="spin" /> {loading[busy]}
        </p>
      )}
      {checking && opened && (
        <div className="resource-account">
          <strong>请在浏览器中连接 {checking.name}</strong>
          <p>确认使用与 {profile} 相同的账号，完成后回到 Aria 查看状态。</p>
          <button disabled={locked} onClick={apps}>
            检查连接状态
          </button>
        </div>
      )}
      {connections && checking && !opened && !locked && (
        <p role="status">
          {checking.name} · {checked?.state === 'connected' ? 'Codex 已确认可调用' : '尚未确认可调用，可稍后刷新。'}
        </p>
      )}
      {!preview && (market || connections) && (
        <>
          <label className="resource-search">
            <Search />
            <input
              type="search"
              placeholder={market ? '搜索插件或来源' : '搜索应用'}
              aria-label={market ? '搜索插件' : '搜索应用'}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          {(market?.partial || connections?.partial) && <p role="alert">部分信息未能加载，请刷新重试。</p>}
        </>
      )}
      {connections && (
        <>
          <p>使用 {profile} 对应的账号，在系统浏览器完成授权。返回后会检查工具是否可用，也可手动刷新。</p>
          {!visible?.length && (
            <p>{query ? '没有匹配的应用' : '当前账号未提供应用，请检查 Codex 登录状态、功能开关或组织策略。'}</p>
          )}
          {visible?.map(row)}
        </>
      )}
      {market && !preview && (
        <>
          {!plugins?.length && (
            <p>{query ? '没有匹配的插件' : '当前 Codex 未提供插件，请检查账号、插件来源和组织策略。'}</p>
          )}
          {plugins?.map((p) => (
            <div key={p.key} className="extension-row">
              <span>
                <b>{p.name}</b>
                <small>{[p.marketplace, p.version].filter(Boolean).join(' · ')}</small>
                {p.summary && <small>{p.summary}</small>}
              </span>
              {p.available ? (
                <button className="resource-check" disabled={locked} onClick={() => show(p.key)}>
                  查看
                </button>
              ) : (
                <small>{p.installed ? (p.enabled ? '已安装' : '已停用') : '不可安装'}</small>
              )}
            </div>
          ))}
        </>
      )}
      {preview && (
        <>
          <p>{[preview.source, preview.plugin.version].filter(Boolean).join(' · ')}</p>
          {installed ? (
            <div className="resource-account" role="status">
              <strong>
                {installed.enabled === true
                  ? '已安装并启用'
                  : installed.enabled === false
                    ? '已安装，尚未启用'
                    : 'Codex 已完成安装请求，状态待核对'}
              </strong>
              <p>
                {installed.enabled === null
                  ? '请刷新插件列表核对安装状态。'
                  : '安装已写入' + profile + '。关闭设置不会撤销安装。'}
              </p>
              {!!installed.apps.length && (
                <>
                  <p>以下应用需要单独授权。请在浏览器中确认账号和权限。</p>
                  {installed.apps.map(row)}
                  <button disabled={locked} onClick={apps}>
                    检查应用状态
                  </button>
                </>
              )}
              {!!preview.servers.length && (
                <button disabled={locked} onClick={mcp}>
                  前往 MCP 检测服务
                </button>
              )}
            </div>
          ) : null}
          {preview.description && <p>{preview.description}</p>}
          {Object.entries({ 技能: preview.skills, 应用: preview.apps, MCP: preview.servers, Hooks: preview.hooks }).map(
            ([name, items]) =>
              items.length ? (
                <p key={name}>
                  <b>{name}</b> · {items.join('、')}
                </p>
              ) : null,
          )}
          {!!preview.tasks && <p>计划任务 · {preview.tasks}</p>}
          {!installed && (
            <div className="resource-account">
              <strong>安装到{profile}</strong>
              <p>
                影响使用此配置的所有对话。插件和 Hooks
                可能运行本机命令，访问文件或网络。请确认来源可信。确认后立即安装，关闭设置不会撤销。
              </p>
              <button disabled={locked} onClick={() => install(preview.confirmation)}>
                确认安装
              </button>
            </div>
          )}
        </>
      )}
      {!market && !connections && children}
    </div>
  )
}
