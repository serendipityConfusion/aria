import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Check,
  Cpu,
  ExternalLink,
  Laptop,
  LoaderCircle,
  Plug,
  Puzzle,
  RefreshCw,
  Search,
  Server,
  SlidersHorizontal,
  UserRound,
  X,
} from 'lucide-react'
import type {
  AgentServerStatus,
  AgentSkill,
  CodexNative,
  CodexConsent,
  CodexResources,
  CodexSettings,
  CodexSnapshot,
} from '@aria/contracts'
import { CodexExtensions } from './CodexExtensions'
import { codexGatewayEfforts, codexRequestEffort } from '@aria/contracts/reasoning'
import { api, message } from './api'

const tabs = ['模型与账号', '技能', '原生能力', 'MCP'] as const
export type ResourceTab = (typeof tabs)[number]
const tabIcons = { 模型与账号: Cpu, 技能: Puzzle, 原生能力: SlidersHorizontal, MCP: Plug }
const status: Record<string, string> = {
  connected: '已连接',
  starting: '连接中',
  notStarted: '未启动',
  authenticationRequired: '需要授权',
  disabled: '已停用',
  failed: '连接失败',
  cancelled: '已取消',
}
const auth: Record<string, string> = { notLoggedIn: '未登录', oAuth: 'OAuth', bearerToken: '令牌认证' }
const scopes: Record<string, string> = { repo: '项目', user: '用户', system: '系统', admin: '管理员' }
const accounts: Record<string, string> = {
  signedOut: '未登录',
  chatgpt: 'ChatGPT',
  apiKey: 'API 密钥',
  provider: '由模型服务商管理',
  amazonBedrock: 'Amazon Bedrock',
  gcp: 'Google Cloud',
}
const empty: CodexSettings = { model: '', effort: '', disabled: [] }

export function effortHint(preset?: string, level?: string, previous = false) {
  const description =
    preset === 'ultra' ? 'Codex 可自动委派子任务。' : preset === 'persistent' ? 'Codex 会持续推进任务。' : ''
  if (level && level !== preset) return description + (previous ? '上次' : '') + `请求档位为 ${level}。`
  return description
}

function NativeInventory({ data }: { data: CodexNative }) {
  const labels: Record<string, string> = {
    apps: '应用',
    plugins: '插件',
    hooks: 'Hooks',
    multi_agent: '多代理',
    multi_agent_v2: '多代理 V2',
    code_mode_host: 'Code Mode Host',
    skill_mcp_dependency_install: '技能 MCP 依赖安装',
    image_generation: '生成图片',
    goals: '任务目标',
    memories: '记忆',
  }
  const trust: Record<string, string> = { managed: '托管', trusted: '已信任', untrusted: '未信任', modified: '已更改' }
  const highlighted = data.features.filter((f) => Object.hasOwn(labels, f.name))
  return (
    <div className="native-inventory">
      <p>
        下方显示当前 Codex 配置。实际可用的工具取决于账号、模型、项目信任和上方权限。只使用可信扩展，Hooks
        可自动运行命令，部分工具可在沙箱外访问文件和网络。
      </p>
      {!!data.warnings.length && <p role="alert">{data.warnings.join('，')}</p>}
      {highlighted.map((f) => (
        <div key={f.name}>
          <span>{labels[f.name]}</span>
          <small>{f.enabled ? '已启用' : '已停用'}</small>
        </div>
      ))}
      <details>
        <summary>已安装的插件 · {data.plugins.length}</summary>
        {data.plugins.map((x, i) => (
          <div key={i}>
            <span>{x.name}</span>
            <small>{x.enabled ? '已启用' : '已停用'}</small>
          </div>
        ))}
      </details>
      <details>
        <summary>已安装的应用 · {data.apps.length}</summary>
        {data.apps.map((x, i) => (
          <div key={i}>
            <span>{x.name}</span>
            <small>{!x.enabled ? '已停用' : x.callable ? '可调用' : '暂不可调用'}</small>
          </div>
        ))}
      </details>
      <details>
        <summary>Hooks · {data.hooks.length}</summary>
        {data.hooks.map((x, i) => (
          <div key={i}>
            <span>{[x.event, x.type, x.plugin].filter(Boolean).join(' · ')}</span>
            <small>{x.enabled ? (trust[x.trust] ?? x.trust) : '已停用'}</small>
          </div>
        ))}
      </details>
      <details>
        <summary>所有功能开关 · {data.features.length}</summary>
        {data.features.map((x) => (
          <div key={x.name}>
            <span>{x.name}</span>
            <small>{x.enabled ? '已启用' : '已停用'}</small>
          </div>
        ))}
      </details>
      <small>可在对应的 Codex 配置中管理扩展和功能开关，修改后刷新此处。</small>
    </div>
  )
}

export function ResourcePanel({
  snapshot,
  initial,
  selected,
  close,
  save,
}: {
  snapshot: CodexSnapshot
  initial: ResourceTab
  selected: AgentSkill[]
  close: () => void
  save: (s: CodexSnapshot, skills: AgentSkill[]) => void
}) {
  const { id, profile, revision } = snapshot
  const dialog = useRef<HTMLDialogElement>(null)
  const revealEffort = useRef(false)
  const [tab, setTab] = useState(initial)
  const [data, setData] = useState<CodexResources>()
  const [checks, setChecks] = useState<AgentServerStatus[]>()
  const [native, setNative] = useState<CodexNative>()
  const [copied, setCopied] = useState(false)
  const [settings, setSettings] = useState(snapshot.settings ?? empty)
  useLayoutEffect(() => {
    // Keep gateway warnings visible on model changes. Scroll only after a direct choice.
    if (!revealEffort.current) return
    revealEffort.current = false
    dialog.current?.querySelector('#codex-effort-hint')?.scrollIntoView({ block: 'nearest' })
  }, [settings.effort])
  const [skills, setSkills] = useState(selected)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState('resources')
  const [error, setError] = useState('')
  const [consent, setConsent] = useState<CodexConsent>()
  const [notice, setNotice] = useState('')
  const cancelling = useRef(false)
  const pendingConsent = useRef('')
  const mounted = useRef(false)
  const profileName = profile === 'aria' ? 'Aria 独立配置' : '本机 Codex'
  const [logout, setLogout] = useState(false)
  const [cancel, setCancel] = useState(false)
  const dirty = JSON.stringify(settings) !== JSON.stringify(snapshot.settings ?? empty)
  const gateway = settings.gateway
  const pinned = !!snapshot.canResume || !!snapshot.runId || snapshot.fileScope?.state === 'selected'
  const model = data?.models.find((m) => m.id === (settings.model || data.defaultModel))
  const efforts = gateway ? codexGatewayEfforts(model?.efforts) : (model?.efforts ?? [])
  const effortChoices = [...new Set(['', ...efforts, settings.effort])]
  const defaultEffort = gateway?.effort || data?.defaultEffort || model?.defaultEffort
  const preset = settings.effort || defaultEffort
  const predicted = codexRequestEffort(preset, model?.ultraEffort)
  const previous =
    gateway &&
    gateway.id === snapshot.settings?.gateway?.id &&
    settings.effort === snapshot.settings.effort &&
    snapshot.canResume
      ? snapshot.effectiveEffort
      : undefined
  const hint = effortHint(preset, predicted || previous, !predicted)
  const missing = gateway && data && !data.gateways?.some((g) => g.id === gateway.id)
  function selectModel(value: string) {
    setError('')
    setNotice('')
    const picked = data?.gateways?.find((g) => 'gateway:' + g.id === value)
    const { gateway: _, ...rest } = settings
    setSettings({ ...rest, model: picked?.model ?? value, effort: '', ...(picked && { gateway: picked }) })
  }
  const account = data?.account
  async function refresh() {
    const catalog = await api<CodexResources>('agent/resources', { id })
    setData(catalog)
    setChecks(undefined)
    setNative(tab === '原生能力' ? await api<CodexNative>('agent/native', { id }) : undefined)
    setSkills((old) => old.flatMap((s) => catalog.skills.find((x) => x.id === s.id) ?? []))
  }
  async function run(action: string, work?: () => Promise<void>) {
    setCopied(false)
    setBusy(action)
    setError('')
    setNotice('')
    setLogout(false)
    setCancel(false)
    try {
      if (work) await work()
      else if (action === 'apply') {
        const next = dirty ? await api<CodexSnapshot>('agent/configure', { id, revision, settings }) : snapshot
        save(next, skills)
      } else if (action === 'copyFork') {
        await api('agent/copyFork', { id, revision, confirm: true })
        setCopied(true)
      } else if (action === 'servers') {
        setChecks(await api<AgentServerStatus[]>('agent/servers', { id }))
      } else if (action === 'native') {
        setNative(await api<CodexNative>('agent/native', { id }))
      } else {
        if (action === 'login' || action === 'logout') await api('agent/' + action, { id, confirm: true })
        await refresh()
      }
    } catch (e) {
      setError(message(e))
    } finally {
      setCancel(false)
      setBusy('')
    }
  }
  function prepare(key: string) {
    void run('prepare', async () => {
      cancelling.current = false
      const next = await api<CodexConsent>('agent/prepareOAuth', { id, key })
      if (!mounted.current) {
        await api('agent/cancelOAuth', { id, key: next.key })
        return
      }
      pendingConsent.current = next.key
      setConsent(next)
    })
  }
  function authorize({ key, name }: CodexConsent) {
    void run('authorize', async () => {
      try {
        await api('agent/authorize', { id, key, confirm: true })
      } catch (e) {
        if (cancelling.current) return
        throw e
      } finally {
        pendingConsent.current = ''
        setConsent(undefined)
      }
      setChecks(undefined)
      setNotice(name + ' · 已收到授权回执，正在检测服务…')
      const next = await api<AgentServerStatus[]>('agent/servers', { id }).catch((e) => {
        setNotice(name + ' · 已收到授权回执，暂时无法检测连接。')
        throw e
      })
      setChecks(next)
      setNotice(
        name +
          (next.some((s) => s.name === name && s.status === 'connected')
            ? ' · 已连接'
            : ' · 已收到授权回执，尚未确认连接，请稍后重新检测。'),
      )
    })
  }
  async function cancelOAuth(key: string) {
    setCancel(true)
    cancelling.current = true
    try {
      await api('agent/cancelOAuth', { id, key })
    } catch (e) {
      setError(message(e))
    } finally {
      pendingConsent.current = ''
      setConsent(undefined)
      setCancel(false)
    }
  }
  useEffect(() => {
    if (!consent || busy) return
    const timer = setTimeout(() => {
      void cancelOAuth(consent.key)
      setError('授权请求已过期，请重新检测服务。')
    }, 105000)
    return () => clearTimeout(timer)
  }, [consent, busy])
  useEffect(() => {
    const el = dialog.current!
    mounted.current = true
    el.showModal()
    void run('resources')
    return () => {
      mounted.current = false
      if (pendingConsent.current) void api('agent/cancelOAuth', { id, key: pendingConsent.current }).catch(() => {})
      el.close()
    }
  }, [])
  const results =
    data?.skills.filter((s) =>
      [s.name, s.description, s.scope].join(' ').toLowerCase().includes(query.trim().toLowerCase()),
    ) ?? []
  const locked = !!busy || !!consent || cancel
  const restricted = settings.permissions === 'read-only' || snapshot.settings?.permissions === 'read-only'
  return (
    <dialog
      ref={dialog}
      aria-label="Codex 设置"
      className="agent-resources"
      onCancel={(e) => {
        e.preventDefault()
        if (!locked) close()
      }}
    >
      <div className="resource-top">
        <strong>Codex 设置</strong>
        <button aria-label="刷新配置" disabled={locked} onClick={() => void run('resources')}>
          <RefreshCw className={busy === 'resources' ? 'spin' : ''} />
        </button>
        <button aria-label="关闭设置" disabled={locked} onClick={close}>
          <X />
        </button>
      </div>
      <div className="resource-tabs" role="group" aria-label="设置分类">
        {tabs.map((name) => {
          const Icon = tabIcons[name]
          return (
            <button
              key={name}
              aria-pressed={tab === name}
              disabled={locked}
              onClick={() => {
                setError('')
                setNotice('')
                setTab(name)
                if (name === '原生能力' && !native) void run('native')
                setLogout(false)
              }}
            >
              <Icon />
              {name}
              {name === '技能' && skills.length ? ' · ' + skills.length : ''}
            </button>
          )
        })}
      </div>
      <div className="resource-body" key={tab}>
        {busy === 'resources' && (
          <p>
            <LoaderCircle className="spin" /> 正在读取项目配置…
          </p>
        )}
        {data?.warnings.length ? <p role="alert">{data.warnings.join('，')}。可刷新重试。</p> : null}
        {data && tab === '模型与账号' && (
          <>
            <label>
              模型
              <select
                aria-label="Codex 模型"
                disabled={locked || (pinned && !!gateway)}
                value={gateway ? 'gateway:' + gateway.id : settings.model}
                onChange={(e) => selectModel(e.target.value)}
              >
                <option value="">跟随配置{data.defaultModel ? ' · ' + data.defaultModel : ''}</option>
                {missing && (
                  <option value={'gateway:' + gateway.id}>
                    {gateway.name} · {gateway.model}（已失效）
                  </option>
                )}
                {!!data.gateways?.length && (!pinned || gateway) && (
                  <optgroup label="本机模型 · 通过 Codex 使用 Responses">
                    {data.gateways.map((g) => (
                      <option key={g.id} value={'gateway:' + g.id}>
                        {g.name} · {g.model}
                      </option>
                    ))}
                  </optgroup>
                )}
                {settings.model && !gateway && !model && (
                  <option value={settings.model}>{settings.model}（不在当前列表）</option>
                )}
                {data.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            {pinned && !!data.gateways?.length && <small>如需更换模型服务，请新建 Codex 对话。</small>}
            {gateway ? (
              <div className="resource-account gateway">
                <strong>
                  <Server />
                  Codex Agent · {gateway.name}
                </strong>
                <p>{gateway.baseUrl}/responses</p>
                {missing ? (
                  <p role="alert">本机模型已更改或移除。请重新选择模型或新建对话。</p>
                ) : (
                  <>
                    <small>
                      使用本机保存的凭据。对话、项目指令和工具结果将发送到此地址。授权目录期间或首次发送后，网关固定。
                    </small>
                    {gateway.format === 'openai' && (
                      <small>此入口原用 Chat Completions。请先检查同一地址是否支持 Responses。</small>
                    )}
                    {gateway.baseUrl.startsWith('http:') && (
                      <small className="gateway-warning">HTTP 会明文传输内容和 API Key，请仅在可信网络使用。</small>
                    )}
                    <button
                      disabled={locked}
                      onClick={() =>
                        void run('probe', async () => {
                          await api('agent/probeGateway', {
                            id,
                            gateway: gateway.id,
                            gatewayOrigin: new URL(gateway.baseUrl).origin,
                          })
                          setNotice('测试通过，网关支持 Responses 流式输出和工具调用。')
                        })
                      }
                    >
                      {busy === 'probe' ? '正在测试…' : '测试工具调用'}
                    </button>
                    {notice ? (
                      <p role="status">{notice}</p>
                    ) : (
                      <small>仅发送一次固定测试，不带项目和会话内容，可能产生费用。</small>
                    )}
                  </>
                )}
              </div>
            ) : (
              <div className="resource-account profile">
                <div className="profile-icon">{profile === 'aria' ? <UserRound /> : <Laptop />}</div>
                <div>
                  <strong>
                    {profileName} · {data.provider}
                  </strong>
                  <p>
                    {account
                      ? [accounts[account.type] ?? account.type, account.email, account.plan]
                          .filter(Boolean)
                          .join(' · ')
                      : '账号状态未知'}
                  </p>
                  {profile === 'aria' ? (
                    <>
                      <small>本机所有使用 Aria 独立配置的对话共用此账号。</small>
                      {busy === 'login' ? (
                        <>
                          <p>请在系统浏览器完成 ChatGPT 登录，然后回到 Aria。</p>
                          <button
                            disabled={cancel}
                            onClick={() => {
                              setCancel(true)
                              void api('agent/cancelLogin', { id }).catch((e) => {
                                setCancel(false)
                                setError(message(e))
                              })
                            }}
                          >
                            取消登录
                          </button>
                        </>
                      ) : account?.type === 'signedOut' ? (
                        <button disabled={locked} onClick={() => void run('login')}>
                          登录 ChatGPT <ExternalLink />
                        </button>
                      ) : (
                        account &&
                        account.type !== 'provider' &&
                        (logout ? (
                          <div>
                            <button onClick={() => setLogout(false)}>取消</button>
                            <button onClick={() => void run('logout')}>确认退出独立账号</button>
                          </div>
                        ) : (
                          <button disabled={locked} onClick={() => setLogout(true)}>
                            退出登录
                          </button>
                        ))
                      )}
                    </>
                  ) : (
                    <small>
                      如需登录，在终端运行 <code>codex login</code> 后刷新。
                    </small>
                  )}
                </div>
              </div>
            )}
            <fieldset
              className="effort-options"
              aria-label="Codex reasoning effort"
              aria-describedby="codex-effort-hint"
              disabled={locked || (!efforts.length && !settings.effort)}
            >
              <legend>Reasoning effort</legend>
              <div className="effort-grid">
                {effortChoices.map((value) => (
                  <label key={value}>
                    <input
                      type="radio"
                      name="codex-effort"
                      value={value}
                      checked={settings.effort === value}
                      onChange={() => {
                        revealEffort.current = true
                        setSettings({ ...settings, effort: value })
                      }}
                    />
                    {value || (defaultEffort ? 'Default · ' + defaultEffort : 'Default')}
                  </label>
                ))}
              </div>
            </fieldset>
            <small id="codex-effort-hint" aria-live="polite">
              {hint || '模型和推理强度仅用于当前对话。实际可用范围由账号和服务商决定。'}
            </small>
          </>
        )}
        {data && tab === '原生能力' && (
          <>
            <label>
              本对话的权限
              <select
                aria-label="本对话的权限"
                disabled={locked}
                value={settings.permissions ?? ''}
                onChange={(e) => {
                  const next = { ...settings }
                  if (e.target.value === 'read-only' || e.target.value === 'on-request')
                    next.permissions = e.target.value
                  else delete next.permissions
                  setSettings(next)
                }}
              >
                <option value="">工作区可写 · 谨慎审批（默认）</option>
                <option value="on-request">工作区可写 · 按需审批</option>
                <option value="read-only">只读沙箱 · 关闭外部扩展</option>
              </select>
            </label>
            <small>
              {settings.permissions === 'read-only'
                ? '命令在只读沙箱内运行，禁止提权，停用插件、应用、Hooks、MCP 和网络搜索。仍可读取项目外的文件。'
                : settings.permissions === 'on-request'
                  ? 'Codex 可以直接运行沙箱内的命令、修改文件，在需要额外权限时请求确认。'
                  : 'Codex 对非信任命令和文件修改请求确认。'}
            </small>
            {busy === 'native' && (
              <p>
                <LoaderCircle className="spin" /> 正在读取原生能力…
              </p>
            )}
            {restricted ? (
              <>
                <small>只读沙箱下无法安装插件或授权。更改权限后请先应用设置。</small>
                {native && <NativeInventory data={native} />}
              </>
            ) : (
              <CodexExtensions
                id={id}
                profile={profileName}
                busy={busy}
                run={run}
                refresh={refresh}
                mcp={() => setTab('MCP')}
              >
                {native && <NativeInventory data={native} />}
              </CodexExtensions>
            )}
            {snapshot.canResume && !snapshot.settings?.gateway && (
              <div className="resource-account">
                <strong>在 Codex CLI 中继续</strong>
                <small>
                  在终端粘贴并运行，创建独立的对话分支。共用项目文件，按 CLI 配置执行，Aria
                  的权限和服务开关不随分支复制。
                </small>
                <button disabled={locked} onClick={() => void run('copyFork')}>
                  {copied ? '已复制到剪贴板' : '复制分支命令'}
                </button>
              </div>
            )}
          </>
        )}
        {data && tab === '技能' && (
          <>
            <label className="resource-search">
              <Search />
              <input
                type="search"
                placeholder="搜索技能名称或说明"
                aria-label="搜索技能"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <p>最多选择 8 个技能。Aria 文本技能会将说明随下条消息发给模型，Codex 原生技能由本机加载。</p>
            {!results.length && <p>{query ? '没有匹配的技能' : '当前项目没有已启用的技能'}</p>}
            {results.map((s) => {
              const chosen = skills.some((x) => x.id === s.id)
              return (
                <button
                  className="resource-skill"
                  key={s.id}
                  aria-pressed={chosen}
                  disabled={locked || (!chosen && skills.length >= 8)}
                  onClick={() => setSkills(chosen ? skills.filter((x) => x.id !== s.id) : [...skills, s])}
                >
                  <span>
                    <b>${s.name}</b> <small>{scopes[s.scope] ?? s.scope}</small>
                    <small>{s.description}</small>
                  </span>
                  {chosen && <Check />}
                </button>
              )
            })}
          </>
        )}
        {data && tab === 'MCP' && (
          <>
            <p>
              Codex 可调用已启用的 MCP
              服务。取消勾选可在当前对话中停用服务。检测会按已保存的配置启动服务，可能连接网络。MCP
              服务的权限由服务自身决定。
            </p>
            {settings.permissions === 'read-only' && <small>只读沙箱下不启动 MCP 服务。</small>}
            <button
              className="resource-check"
              disabled={locked || dirty || settings.permissions === 'read-only'}
              onClick={() => void run('servers')}
            >
              {busy === 'servers' ? <LoaderCircle className="spin" /> : <RefreshCw />}检测服务与工具
            </button>
            {dirty && <small>请先应用更改，再检测新配置。</small>}
            {busy === 'prepare' && (
              <p role="status">
                <LoaderCircle className="spin" /> 正在核对服务和授权地址…
              </p>
            )}
            {notice && <p role="status">{notice}</p>}
            {!data.servers.length && !checks?.length && <p>没有单独配置的 MCP 服务。检测可查看插件提供的服务。</p>}
            {[
              ...new Set([
                ...data.servers.map((s) => s.name),
                ...settings.disabled,
                ...(checks ?? []).map((s) => s.name),
              ]),
            ].map((name) => {
              const server = data.servers.find((s) => s.name === name)
              const result = checks?.find((s) => s.name === name)
              const off = settings.disabled.includes(name)
              return (
                <div key={name} className="resource-server">
                  <label>
                    {server && (
                      <input
                        type="checkbox"
                        checked={server.enabled && !off}
                        disabled={locked || !server.enabled}
                        onChange={() =>
                          setSettings({
                            ...settings,
                            disabled: off ? settings.disabled.filter((n) => n !== name) : [...settings.disabled, name],
                          })
                        }
                      />
                    )}
                    <b>{name}</b>
                    <small>
                      {off
                        ? '本对话停用'
                        : server && !server.enabled
                          ? '配置已停用'
                          : !server
                            ? '插件或托管服务'
                            : null}
                    </small>
                  </label>
                  {result && !dirty && (
                    <small>
                      {[status[result.status] ?? '状态未知', auth[result.auth], result.tools.length + ' 个工具']
                        .filter(Boolean)
                        .join(' · ')}
                    </small>
                  )}
                  {!dirty && !off && result?.oauth && server?.enabled !== false && (
                    <>
                      <small>{result.oauth.origin}</small>
                      {consent?.name === name ? (
                        <div
                          className="resource-account"
                          ref={(el) => {
                            el?.scrollIntoView({ block: 'nearest' })
                          }}
                        >
                          <strong>
                            授权给 {name} · {profileName}
                          </strong>
                          <p>
                            授权页面 <b>{consent.origin}</b>
                          </p>
                          {busy === 'authorize' ? (
                            <p>请在浏览器中同意授权，然后回到 Aria。</p>
                          ) : (
                            <>
                              <p>
                                请核对域名和浏览器中的权限。凭据由 Codex 管理，使用此配置的其他对话也可能访问该服务。
                              </p>
                              <button onClick={() => authorize(consent)} disabled={cancel}>
                                在浏览器授权 <ExternalLink />
                              </button>
                            </>
                          )}
                          <button disabled={cancel} onClick={() => void cancelOAuth(consent.key)}>
                            取消授权请求
                          </button>
                        </div>
                      ) : (
                        <button className="resource-check" disabled={locked} onClick={() => prepare(result.oauth!.key)}>
                          授权服务
                        </button>
                      )}
                    </>
                  )}
                  {result?.tools.length && !dirty ? (
                    <details>
                      <summary>查看工具</summary>
                      {result.tools.join('、')}
                    </details>
                  ) : null}
                </div>
              )
            })}
          </>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="resource-footer">
        <button disabled={locked} onClick={close}>
          {dirty ? '放弃设置更改' : '关闭'}
        </button>
        <button
          className="primary"
          disabled={locked || !data || !!(missing && dirty)}
          onClick={() => void run('apply')}
        >
          应用
        </button>
      </div>
    </dialog>
  )
}
