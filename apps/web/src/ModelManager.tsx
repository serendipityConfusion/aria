import { localCore } from './api'
import { useEffect, useRef, useState } from 'react'
import { Plus, Pencil, Trash2, Check, Laptop, Cloud, SlidersHorizontal } from 'lucide-react'
import type {
  ConversationModel,
  ModelDraft,
  ModelEntry,
  ModelRoute,
  ModelChange,
  ModelPanel,
  SessionInfo,
} from '@aria/contracts'
import { api, ApiError, assistant, message, session } from './api'
import { checkDraft, listDrafts, removeDraft, saveDraft, type LocalDraft } from './model-drafts'
import { httpWarning, isLocal, localId, localProblem, localSelection, testLocal } from './local-model'
import { defaultLabel } from './new-chat-model'
import type { ReasoningEffort } from '@aria/contracts'
import { ModelCatalog } from './ModelCatalog'
import { modelName } from './local-response'
import { nativeCodex } from './native-model'
import './models.css'

const assistantName = assistant === 'life' ? '生活助手' : '工作助手'
const labels: Record<string, string> = {
  'model.saved': '发布模型',
  'model.deleted': '删除模型',
  'model.default': '更新服务端默认',
  'model.assistant': '更新助手配置',
}
const defaults = {
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' },
  codex: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.4' },
  'openai-responses': { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' },
  anthropic: { baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-6' },
}
const formatLabel = (format: string) =>
  format === 'codex'
    ? 'Codex App Server'
    : format === 'openai-responses'
      ? 'OpenAI Responses'
      : format === 'openai'
        ? 'OpenAI 兼容'
        : format === 'demo'
          ? '离线'
          : 'Anthropic'
export const probeError = (code: string) =>
  (
    ({
      AUTH_FAILED: '密钥校验失败',
      PROXY_UNAVAILABLE: '代理不可达',
      TIMEOUT: '连接超时',
      RATE_LIMITED: '请求受限',
      INVALID_RESPONSE: '响应格式不兼容',
    }) as Record<string, string>
  )[code] ?? '暂时不可用'

function draftOf(p?: ModelEntry): ModelDraft {
  if (!p)
    return {
      name: '',
      format: 'openai',
      ...defaults.openai,
      contextWindow: 32768,
      maxOutputTokens: 4096,
      proxy: '',
      apiKey: '',
    }
  return {
    id: p.id,
    name: p.name,
    format: p.format === 'anthropic' || p.format === 'openai-responses' ? p.format : 'openai',
    baseUrl: p.baseUrl,
    model: p.model,
    ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
    apiKey: '',
    proxy: p.proxy,
    contextWindow: p.contextWindow,
    maxOutputTokens: p.maxOutputTokens,
    anthropicVersion: p.anthropicVersion ?? '2023-06-01',
  }
}
const label = (p: ModelEntry) => p.name + ' · ' + p.model
function usageText(entry: ModelEntry) {
  const usage = entry.usage
    ?.map(({ scope, main, compact }) => {
      const name = scope === 'default' ? '服务端默认' : scope === 'life' ? '生活助手' : '工作助手'
      return name + '（' + (main && compact ? '对话和压缩' : main ? '对话' : '压缩') + '）'
    })
    .join('、')
  return [usage, entry.conversationCount ? entry.conversationCount + ' 个会话' : ''].filter(Boolean).join('、')
}
function Routing({
  kind,
  config,
  busy,
  ask,
}: {
  kind: 'default' | 'assistant'
  config: ModelPanel
  busy: boolean
  ask: (a: Extract<ModelChange, { kind: 'default' | 'assistant' }>) => void
}) {
  const server = kind === 'default'
  const initial = server ? config.defaults : config.assistant
  const [value, setValue] = useState<ModelRoute>(initial)
  const title = server ? '服务端默认' : assistantName
  const options = config.profiles.map((p) => (
    <option key={p.id} value={p.id}>
      {label(p)}
    </option>
  ))
  const model = (id: string) => config.profiles.find((p) => p.id === id)?.model ?? '未配置'
  return (
    <fieldset disabled={busy} className="routing">
      <legend>{title}</legend>
      <label>
        对话模型
        <select
          aria-label={server ? '服务端默认模型' : title + '对话模型'}
          value={value.main ?? ''}
          onChange={(e) =>
            setValue({
              ...value,
              main: e.target.value || null,
              compact: value.compact === 'follow' ? null : value.compact,
            })
          }
        >
          {value.main === 'unconfigured' && (
            <option disabled value="unconfigured">
              原模型已停用，请重选
            </option>
          )}
          <option value="">{server ? '启动配置 · ' + model(config.environment.main) : '跟随服务端默认'}</option>
          {options}
        </select>
      </label>
      <label>
        压缩模型
        <select
          aria-label={title + '压缩模型'}
          value={value.compact ?? ''}
          onChange={(e) => setValue({ ...value, compact: e.target.value || null })}
        >
          <option value="">
            {value.main
              ? '自动 · 跟随对话模型'
              : server
                ? '启动配置 · ' + model(config.environment.compact)
                : '跟随服务端默认'}
          </option>
          {value.compact === 'unconfigured' && (
            <option disabled value="unconfigured">
              原模型已停用，请重选
            </option>
          )}
          {!value.main && <option value="follow">跟随当前对话模型</option>}
          {options}
        </select>
      </label>
      <div className="model-actions">
        <button
          type="button"
          disabled={
            value.main === 'unconfigured' ||
            value.compact === 'unconfigured' ||
            (initial.main === value.main && initial.compact === value.compact)
          }
          onClick={() => ask({ kind, revision: config.revision, ...value, confirm: true })}
        >
          {server ? '保存服务端默认' : '保存助手配置'}
        </button>
        {(initial.main || initial.compact) && (
          <button
            type="button"
            onClick={() => ask({ kind, main: null, compact: null, confirm: true, revision: config.revision })}
          >
            {server ? '恢复启动配置' : '恢复默认'}
          </button>
        )}
      </div>
    </fieldset>
  )
}

const sections = [
  { id: 'local', name: '本机模型', Icon: Laptop },
  { id: 'server', name: '服务端模型', Icon: Cloud },
  { id: 'defaults', name: '默认设置', Icon: SlidersHorizontal },
] as const
type Section = (typeof sections)[number]['id']
export function ModelManager({
  onSession,
  currentModel,
  defaultBinding,
  codex,
  chooseModel,
  localChanged,
  info,
  children,
}: {
  onSession: (s: SessionInfo) => void
  currentModel: ConversationModel | undefined
  defaultBinding: string | null
  codex: boolean
  chooseModel: (id?: string) => void
  localChanged: () => void
  info: SessionInfo
  children: React.ReactNode
}) {
  const [section, setSection] = useState<Section>('local')
  const switchTo = (next: Section) => {
    setSection(next)
    reset()
    scroll()
  }
  const [panel, setPanel] = useState<ModelPanel>()
  const [draft, setDraft] = useState<ModelDraft>()
  const [drafts, setDrafts] = useState<LocalDraft[]>([])
  const [editing, setEditing] = useState<LocalDraft>()
  const [efforts, setEfforts] = useState(new Map<string, ReasoningEffort>())
  const [models, setModels] = useState<string[]>([])
  const [pending, setPending] = useState<
    | Exclude<ModelChange, { kind: 'save' }>
    | { kind: 'publish'; item: LocalDraft }
    | { kind: 'discard'; item: LocalDraft }
  >()
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const top = useRef<HTMLDivElement>(null)
  const scroll = () => requestAnimationFrame(() => top.current?.scrollIntoView({ block: 'start' }))
  const reset = () => {
    setEditing(undefined)
    setEfforts(new Map())
    setModels([])
    setDraft(undefined)
    setPending(undefined)
    setStatus('')
    setError('')
  }
  async function load() {
    setBusy(true)
    reset()
    setPanel(undefined)
    setDrafts([])
    try {
      const next = await api<ModelPanel>('models')
      try {
        setDrafts(await listDrafts())
      } finally {
        setPanel(next)
      }
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    void load()
    const refresh = () =>
      void listDrafts()
        .then(setDrafts)
        .catch((e) => setError(message(e)))
    window.addEventListener('aria-drafts-changed', refresh)
    return () => window.removeEventListener('aria-drafts-changed', refresh)
  }, [])
  const current = panel?.profiles.find((p) => p.id === draft?.id)
  const original = editing?.profile
  const sameProxy = !!original && original.proxy === draft?.proxy
  const localKey =
    sameProxy && original.format === draft?.format && original.baseUrl === draft?.baseUrl ? original.apiKey : undefined
  const localAuth = sameProxy ? original.proxyAuth : undefined
  const savedOrigin = original && URL.parse(original.baseUrl)?.origin
  const canTryResponses =
    (original?.format === 'openai' || original?.format === 'openai-responses') &&
    (draft?.format === 'openai-responses' || (draft?.format === 'codex' && nativeCodex)) &&
    (original.format !== draft.format || original.baseUrl !== draft.baseUrl) &&
    !original.proxy &&
    !draft.proxy &&
    !!original.apiKey &&
    !!savedOrigin &&
    URL.parse(draft.baseUrl)?.origin === savedOrigin
  const canPrepareResponses =
    (original?.format === 'openai' || original?.format === 'openai-responses') &&
    draft?.format === original.format &&
    !!original.apiKey &&
    !original.proxy &&
    !draft.proxy &&
    original.baseUrl === draft.baseUrl &&
    !!savedOrigin
  function prepareResponses(format: 'openai-responses' | 'codex') {
    if (!canPrepareResponses || !draft) return
    const base = draft.baseUrl.replace(/\/+$/, '')
    patch({ format, baseUrl: base.endsWith('/v1') ? base : base + '/v1', apiKey: '' })
  }
  async function tryResponses() {
    const apiKey = draft?.apiKey || editing?.profile.apiKey
    if (!editing || !draft || !canTryResponses || !apiKey) return
    setBusy(true)
    setError('')
    setStatus('正在从本机测试 ' + formatLabel(draft.format) + '…')
    try {
      const { reasoningEffort: _, ...trial } = draft
      const reasoningEffort = efforts.get(draft.model.trim())
      await testLocal(editing, { ...trial, apiKey, ...(reasoningEffort ? { reasoningEffort } : {}) })
      setStatus(formatLabel(draft.format) + ' · 本机直连正常，编辑未保存')
    } catch (e) {
      setStatus('')
      setError(message(e))
    } finally {
      scroll()
      setBusy(false)
    }
  }
  const ask = (action: NonNullable<typeof pending>) => {
    setPending(action)
    setStatus('')
    setError('')
    scroll()
  }
  async function saveLocal(profile: ModelDraft, config: ModelPanel) {
    setBusy(true)
    setError('')
    try {
      const clean = {
        ...profile,
        apiKey: profile.apiKey || localKey || '',
        proxyAuth: profile.proxyAuth === null ? null : profile.proxyAuth || localAuth || '',
        name: profile.name.trim(),
        model: profile.model.trim(),
        baseUrl: profile.baseUrl.trim(),
        proxy: profile.proxy.trim(),
      }
      if (!clean.name || !modelName(clean.model)) throw Error('请填写有效的入口和模型名称。')
      for (const address of [clean.baseUrl, clean.proxy].filter(Boolean)) {
        if (!URL.canParse(address)) throw Error('请填写完整的 HTTP 或 HTTPS 地址。')
        const url = new URL(address)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
          throw Error('地址只支持 HTTP 或 HTTPS，请移除认证信息、查询参数和片段。')
      }
      if (drafts.some((d) => d.localId !== editing?.localId && d.profile.name === clean.name))
        throw Error('本机已有同名模型，请换一个名称。')
      const effort = efforts.get(clean.model)
      if (effort) clean.reasoningEffort = effort
      else delete clean.reasoningEffort
      const item = await saveDraft(clean, config.revision, editing, { models, efforts })
      setDrafts([item, ...drafts.filter((d) => d.localId !== item.localId)])
      reset()
      setSection('local')
      if (editing && localSelection(editing, currentModel?.id)) localChanged()
      setStatus(localProblem(clean) ? '已保存到本地。' + localProblem(clean) : '已保存到本地，可直接用于会话。')
      scroll()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  async function confirm(action: NonNullable<typeof pending>, config: ModelPanel) {
    setBusy(true)
    setError('')
    setStatus('')
    try {
      if (action.kind === 'discard') {
        await removeDraft(action.item)
        setDrafts(drafts.filter((d) => d.localId !== action.item.localId))
        reset()
        if (localSelection(action.item, currentModel?.id)) localChanged()
        setStatus('本机配置已删除。')
        return
      }
      let change: ModelChange
      if (action.kind === 'publish') {
        await checkDraft(action.item)
        change = { kind: 'save', profile: action.item.profile, revision: config.revision, confirm: true }
      } else change = action
      const saved = await api<ModelPanel>('models', change)
      setPanel(saved)
      reset()
      if (action.kind === 'publish') {
        const published = saved.profiles.find((p) => p.source === 'saved' && p.name === action.item.profile.name)
        setSection('server')
        setStatus('「' + action.item.profile.name + '」已发布。使用范围未改变，可用于当前会话，或前往默认设置。')
        try {
          if (!published) throw Error('NOT_FOUND')
          const copy = await saveDraft({ ...action.item.profile, id: published.id }, saved.revision, action.item, {
            published: true,
          })
          setDrafts(drafts.map((d) => (d.localId === copy.localId ? copy : d)))
        } catch {
          setError('发布成功，本机副本已变化或无法更新。请重新打开模型管理核对。')
        }
      } else setStatus(change.kind === 'delete' ? '模型已删除' : '配置已生效')
      try {
        onSession(await session())
      } catch {
        setError('服务端已保存，请刷新页面获取最新配置。')
      }
    } catch (e) {
      setPending(undefined)
      if (e instanceof ApiError && e.code === 'STALE_REVISION') await load()
      setError(message(e))
    } finally {
      scroll()
      setBusy(false)
    }
  }
  function patch(delta: Partial<ModelDraft>) {
    if (
      draft &&
      ((delta.baseUrl !== undefined && delta.baseUrl !== draft.baseUrl) ||
        (delta.format && (draft.format === 'anthropic') !== (delta.format === 'anthropic')))
    )
      setModels([])
    if (delta.format && delta.format !== draft?.format) setEfforts(new Map())
    if (draft) setDraft({ ...draft, ...delta })
    setStatus('')
    setError('')
  }
  async function probeLocal(item: LocalDraft) {
    setBusy(true)
    setError('')
    setStatus('正在从本机测试连接…')
    try {
      await testLocal(item)
      setStatus(item.profile.name + ' · 本机直连正常')
    } catch (e) {
      setStatus('')
      setError(message(e))
    } finally {
      scroll()
      setBusy(false)
    }
  }
  async function test(p: ModelEntry, revision: number) {
    setStatus('正在测试…')
    setError('')
    setBusy(true)
    try {
      const r = await api<{ ok: true } | { ok: false; code: string }>('models/probe', { id: p.id, revision })
      setStatus(p.name + ' · ' + (r.ok ? '连接正常' : probeError(r.code)))
    } catch (e) {
      setError(message(e))
    } finally {
      scroll()
      setBusy(false)
    }
  }
  function edit(p?: ModelEntry, local?: LocalDraft) {
    reset()
    setEditing(local)
    const saved = new Map<string, ReasoningEffort>()
    for (const m of local ? [local.profile, ...(local.models ?? [])] : p ? [p] : [])
      if (m.reasoningEffort) saved.set(m.model, m.reasoningEffort)
    setEfforts(saved)
    setModels(local?.models?.map((m) => m.model) ?? [])
    if (local?.profile.id && !panel?.profiles.some((p) => p.id === local.profile.id)) {
      const { id, ...copy } = local.profile
      setDraft({ ...copy, apiKey: '', proxyAuth: copy.proxyAuth === null ? null : '' })
      setStatus('原服务端入口已删除，保存后可作为新入口发布。')
    } else
      setDraft(
        local ? { ...local.profile, apiKey: '', proxyAuth: local.profile.proxyAuth === null ? null : '' } : draftOf(p),
      )
    scroll()
  }
  const summary = (id: string | null) => panel?.profiles.find((p) => p.id === id)
  const describe = (id: string | null) => {
    const p = summary(id)
    return p ? label(p) + ' · ' + p.baseUrl : id === 'unconfigured' ? '未配置' : '跟随默认'
  }
  const impact = (
    <p>
      后续请求可能发送历史对话、摘要和授权的文件内容。接收方改变会清除两位助手的工具授权并解除目录绑定，Mac 配对保留。
    </p>
  )
  function target(change: NonNullable<typeof pending>, config: ModelPanel) {
    if ('item' in change) {
      const { profile: p, serverRevision } = change.item
      const old = config.profiles.find((entry) => entry.id === p.id)
      if (change.kind === 'discard')
        return (
          <p>
            仅删除本机的「{p.name}」和其中的凭据。{!localCore && '服务端配置不变。'}
          </p>
        )
      return (
        <>
          <p>
            <strong>{p.name}</strong> · {p.model} · {formatLabel(p.format)}
          </p>
          <p>
            {p.baseUrl} · {p.proxy ? '代理 ' + p.proxy : '直连'}
          </p>
          {!config.allowedOrigins.includes(new URL(p.baseUrl).origin) && (
            <p role="alert">
              该地址未获服务端放行，公网模型需配置 ARIA_ALLOWED_MODEL_ORIGINS，内网或回环地址需配置
              ARIA_ALLOWED_PRIVATE_ORIGINS。
            </p>
          )}
          {p.proxy && !config.allowedProxies.includes(new URL(p.proxy).origin) && (
            <p role="alert">代理未获服务端放行，请检查 ARIA_ALLOWED_PROXY_ORIGINS 或 ARIA_ALLOWED_PRIVATE_ORIGINS。</p>
          )}
          <p>
            确认后将配置、填写的 API Key 和代理认证发送至 {location.origin}{' '}
            并加密保存。本机副本保留。发布不会切换当前会话、助手或服务端默认模型。
          </p>
          {old && (
            <p>
              将覆盖「{label(old)}」的服务端配置。
              {serverRevision !== config.revision ? '服务端版本已变化，请核对当前入口后再确认。' : ''}
            </p>
          )}
          {old?.inUse ? (
            <>
              <p>使用中的连接变更会先发送固定短消息测试，可能产生费用。失败时保留原配置。</p>
              {!!old.conversationCount && (
                <p>此变更也会影响指定该模型的 {old.conversationCount} 个会话，历史消息可能发送至新入口。</p>
              )}
              {old.usage.some((u) => u.scope !== 'default') && impact}
            </>
          ) : (
            <p>发布后可手动选择使用范围。</p>
          )}
        </>
      )
    }
    if (change.kind === 'delete') {
      const entry = summary(change.id)!
      return (
        <>
          <p>{describe(change.id)}</p>
          <p>
            将从 Aria 服务端移除此入口及其凭据，无法撤销。现有会话和本机配置会保留。此操作不会在供应商处撤销 API Key。
          </p>
          {entry.inUse && (
            <>
              <p>以下配置将一起切换到替代模型。{usageText(entry)}。</p>
              <label>
                替代模型
                <select
                  aria-label="替代模型"
                  disabled={busy}
                  value={change.replacementId ?? ''}
                  onChange={(e) => setPending({ ...change, replacementId: e.target.value })}
                >
                  <option value="">请选择替代模型</option>
                  {config.profiles
                    .filter((p) => p.id !== change.id)
                    .map((p) => (
                      <option value={p.id} key={p.id}>
                        {label(p)}
                      </option>
                    ))}
                </select>
              </label>
              {change.replacementId && <p>替换为 {describe(change.replacementId)}</p>}
              {entry.usage?.some((use) => use.scope !== 'default') && impact}
            </>
          )}
        </>
      )
    }
    const server = config.defaults
    const main = server.main ?? config.environment.main
    const compact =
      server.compact === 'follow' ? main : (server.compact ?? (server.main ? main : config.environment.compact))
    const parent = change.kind === 'default' ? config.environment : { main, compact }
    const next = change.main ?? parent.main
    const other = change.compact === 'follow' ? next : (change.compact ?? (change.main ? next : parent.compact))
    return (
      <>
        <p>对话 · {describe(next)}</p>
        <p>压缩 · {describe(other)}</p>
      </>
    )
  }
  const feedback = (
    <>
      {error && <p role="alert">{error}</p>}
      {status && <p role="status">{status}</p>}
    </>
  )
  return (
    <div className="model-manager" ref={top}>
      {!panel ? (
        <>
          {feedback}
          {busy ? <p>正在加载…</p> : <button onClick={() => void load()}>重新加载</button>}
        </>
      ) : pending ? (
        <div role="alertdialog" aria-label="确认模型变更" className="model-confirm">
          <strong>
            {pending.kind === 'delete'
              ? '删除此模型入口？'
              : pending.kind === 'assistant'
                ? '更新' + assistantName + '的模型？'
                : pending.kind === 'default'
                  ? '更新服务端默认模型？'
                  : pending.kind === 'publish'
                    ? '发布到服务端？'
                    : '删除本机模型？'}
          </strong>
          {target(pending, panel)}
          {pending.kind === 'discard' && localSelection(pending.item, currentModel?.id) && (
            <p>当前会话正在使用此配置。删除后需要重新选择模型。</p>
          )}
          {pending.kind !== 'delete' && !('item' in pending) && impact}
          <div className="model-actions">
            <button
              disabled={busy || (pending.kind === 'delete' && summary(pending.id)?.inUse && !pending.replacementId)}
              className={pending.kind === 'delete' || pending.kind === 'discard' ? 'model-save danger' : 'model-save'}
              onClick={() => void confirm(pending, panel)}
            >
              {pending.kind === 'delete'
                ? '确认删除模型'
                : pending.kind === 'publish'
                  ? '确认发布'
                  : pending.kind === 'discard'
                    ? '确认删除本机模型'
                    : '确认切换'}
            </button>
            <button disabled={busy} onClick={() => setPending(undefined)}>
              取消
            </button>
          </div>
        </div>
      ) : draft ? (
        <form
          className="model-editor"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault()
            void saveLocal(draft, panel)
          }}
        >
          <fieldset disabled={busy}>
            <legend>{editing ? '编辑本机模型' : current ? '编辑模型' : '新增模型'}</legend>
            <p>
              {localCore
                ? '配置与密钥加密保存在这台 Mac，保存后可在会话中选择。'
                : '本机保存后即可在会话中选择。只有手动发布时，才会将配置和密钥发送给 Aria 服务端。'}
            </p>
            <label>
              入口名称
              <input
                value={draft.name}
                maxLength={64}
                placeholder="例如 个人主模型"
                required
                onChange={(e) => patch({ name: e.target.value })}
              />
            </label>
            <label>
              接口格式
              <select
                aria-label="接口格式"
                value={draft.format}
                onChange={(e) => {
                  const format = e.target.value as ModelDraft['format']
                  if (format === draft.format) return
                  if (format !== 'anthropic' && draft.format !== 'anthropic') patch({ format })
                  else patch({ format, ...defaults[format], apiKey: '', anthropicVersion: '2023-06-01' })
                }}
              >
                <option value="openai">OpenAI 兼容</option>
                <option value="openai-responses">OpenAI Responses</option>
                {(nativeCodex || draft.format === 'codex') && <option value="codex">Codex App Server（Mac）</option>}
                <option value="anthropic">Anthropic</option>
              </select>
            </label>
            <label>
              API 根地址
              <input
                type="url"
                required
                value={draft.baseUrl}
                onChange={(e) => patch({ baseUrl: e.target.value, apiKey: '' })}
              />
            </label>
            <p>填写包含版本路径的 API 根地址，例如 /v1 或 /coding/v1。本机直连支持 HTTPS 和 HTTP。</p>
            {draft.format === 'openai-responses' && <p>用于 Responses 网关。Aria 自动追加 /responses。</p>}
            {draft.format === 'codex' && (
              <p>使用这台 Mac 上安装的 Codex CLI。填写 Responses 网关地址和供应商 API Key。该入口仅在本机使用。</p>
            )}
            {httpWarning(draft.baseUrl) && <p className="http-warning">{httpWarning(draft.baseUrl)}</p>}
            <label>
              模型名称
              <input required value={draft.model} maxLength={160} onChange={(e) => patch({ model: e.target.value })} />
            </label>
            {draft.format === 'anthropic' && (
              <label>
                Anthropic 版本
                <input
                  value={draft.anthropicVersion ?? '2023-06-01'}
                  required
                  onChange={(e) => patch({ anthropicVersion: e.target.value })}
                />
              </label>
            )}
            <label>
              API Key
              <input
                type="password"
                autoComplete="new-password"
                maxLength={8192}
                placeholder={localKey ? '本机已有密钥，留空保留' : current ? '已配置，留空保留' : '可稍后在本地补充'}
                value={draft.apiKey ?? ''}
                onChange={(e) => patch({ apiKey: e.target.value })}
              />
            </label>
            {(current || localKey) && <p>更换接口格式、根地址或代理后须重新输入 API Key。</p>}
            <ModelCatalog
              mode="editor"
              efforts={efforts}
              setEffort={(model, effort) => {
                const next = new Map(efforts)
                if (effort) next.set(model, effort)
                else next.delete(model)
                setEfforts(next)
              }}
              profile={{ ...draft, apiKey: draft.apiKey || localKey || '' }}
              saved={editing}
              models={models}
              disabled={busy}
              update={setModels}
              makeDefault={(model) => {
                const old = modelName(draft.model)
                setModels([...new Set([...models, old])].filter((m) => m && m !== model))
                patch({ model })
              }}
            />
            <details className="model-advanced" open={!!draft.proxy || undefined}>
              <summary>{localCore ? '高级设置 · 上下文和输出' : '高级设置 · 上下文、输出和服务端代理'}</summary>
              <div className="model-limits">
                <label>
                  上下文窗口
                  <input
                    type="number"
                    min={2}
                    required
                    value={draft.contextWindow || ''}
                    onChange={(e) => patch({ contextWindow: Number(e.target.value) })}
                  />
                </label>
                <label>
                  最大输出 tokens
                  <input
                    type="number"
                    min={1}
                    max={draft.contextWindow - 1}
                    required
                    value={draft.maxOutputTokens || ''}
                    onChange={(e) => patch({ maxOutputTokens: Number(e.target.value) })}
                  />
                </label>
              </div>
              {!localCore && (
                <>
                  <label>
                    代理地址
                    <input
                      type="url"
                      placeholder="留空直连"
                      value={draft.proxy}
                      onChange={(e) => patch({ proxy: e.target.value, proxyAuth: '', apiKey: '' })}
                    />
                  </label>
                  <p>
                    {panel.allowedProxies.length
                      ? '允许的代理来源为 ' + panel.allowedProxies.join('、')
                      : '当前未放行代理，可在服务端设置 ARIA_ALLOWED_PROXY_ORIGINS。'}
                  </p>
                  {draft.proxy && (
                    <>
                      <label>
                        代理认证
                        <input
                          type="password"
                          autoComplete="new-password"
                          value={draft.proxyAuth ?? ''}
                          placeholder={
                            localAuth || (current?.hasProxyAuth && current.proxy === draft.proxy)
                              ? '已配置，留空保留'
                              : '用户名:密码（可选）'
                          }
                          onChange={(e) => patch({ proxyAuth: e.target.value })}
                        />
                      </label>
                      {(localAuth || (current?.hasProxyAuth && current.proxy === draft.proxy)) && (
                        <button type="button" onClick={() => patch({ proxyAuth: null })}>
                          {draft.proxyAuth === null ? '发布后清除认证' : '清除代理认证'}
                        </button>
                      )}
                    </>
                  )}
                </>
              )}
            </details>
            {localCore ? (
              <p>由这台 Mac 直连模型服务，使用系统网络设置。</p>
            ) : (
              <p>本机直连使用系统网络，模型服务需允许来自 {location.origin} 的跨域请求。自定义代理在服务端生效。</p>
            )}
            {editing && localSelection(editing, currentModel?.id) && (
              <p>更改连接、密钥、预算或移除当前模型后，会话需重新确认模型。</p>
            )}
            {canPrepareResponses && draft.format === 'openai' && (
              <button type="button" onClick={() => prepareResponses('openai-responses')}>
                按当前地址配置 Responses
              </button>
            )}
            {canPrepareResponses && nativeCodex && (
              <button type="button" onClick={() => prepareResponses('codex')}>
                按当前地址配置 Codex
              </button>
            )}
            {canTryResponses && (
              <p>可使用此入口保存的密钥向当前同源地址发送一条固定测试消息。测试不会保存或发布修改。</p>
            )}
            {feedback}
            <div className="model-actions">
              {canTryResponses && (
                <button type="button" onClick={() => void tryResponses()}>
                  {draft.format === 'codex' ? '试用 Codex' : '试用 Responses'}
                </button>
              )}
              {draft.format === 'codex' && canTryResponses && !draft.apiKey && original?.apiKey ? (
                <button
                  className="model-save"
                  type="button"
                  onClick={() => void saveLocal({ ...draft, apiKey: original.apiKey ?? '' }, panel)}
                >
                  保存到本地并沿用密钥
                </button>
              ) : (
                <button className="model-save" type="submit">
                  保存到本地
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  reset()
                  scroll()
                }}
              >
                取消编辑
              </button>
            </div>
          </fieldset>
        </form>
      ) : (
        <>
          {codex ? (
            <p>
              当前使用 Codex。点输入框下方的模型名称可调整 Codex 模型。选择这里的模型会打开原有模型的新对话，Codex
              历史保留在原会话中。
            </p>
          ) : (
            <div className="model-overview">
              <div>
                <small>
                  当前会话 ·{' '}
                  {currentModel?.profile === 'unavailable'
                    ? '不可用'
                    : currentModel?.id
                      ? isLocal(currentModel.id)
                        ? '本机直连'
                        : localCore
                          ? '不可用'
                          : '指定服务端模型'
                      : info.model
                        ? '跟随助手'
                        : '未选择'}
                </small>
                <strong>{(currentModel?.model ?? info.model) || '未选择模型'}</strong>
              </div>
              {!localCore && (
                <div>
                  <small>
                    {assistantName} · {panel.assistant.main ? '独立配置' : '跟随服务端'}
                  </small>
                  <strong>{info.model || '未配置'}</strong>
                </div>
              )}
            </div>
          )}
          <button
            className="new-chat-setting"
            type="button"
            aria-label="设置新对话默认模型"
            disabled={busy}
            onClick={() => chooseModel()}
          >
            <SlidersHorizontal />
            新对话默认模型
            <span>{defaultLabel(panel, drafts, defaultBinding)}</span>
          </button>
          <nav className="model-tabs" aria-label="模型设置分类">
            {sections
              .filter((s) => !localCore || s.id === 'local')
              .map(({ id, name, Icon }) => (
                <button
                  key={id}
                  type="button"
                  disabled={busy}
                  aria-current={section === id ? 'page' : undefined}
                  onClick={() => switchTo(id)}
                >
                  <Icon />
                  {name}
                </button>
              ))}
            {localCore && (
              <button type="button" onClick={() => window.dispatchEvent(new Event('aria-open-workspace'))}>
                <Cloud />
                账号与服务器
              </button>
            )}
          </nav>
          {feedback}
          {section === 'local' && (
            <>
              <div className="model-list-heading">
                <strong>本机配置 · {drafts.length}</strong>
                <button disabled={busy} onClick={() => edit()}>
                  <Plus />
                  新增模型
                </button>
              </div>
              <p>配置在当前客户端加密保存。网页和 Mac 各自独立，使用前无需发布。测试连接会发送一条固定短消息。</p>
              {localCore && (
                <button
                  disabled={busy}
                  onClick={() => {
                    const bridge = (
                      window as unknown as Window & { __TAURI__: { core: { invoke: (cmd: string) => Promise<void> } } }
                    ).__TAURI__.core
                    void bridge.invoke('open_migration').catch((e) => setError(String(e)))
                  }}
                >
                  从旧版 Mac 导入模型…
                </button>
              )}
              {!panel.localModels && (
                <p role="alert">当前服务端尚不支持本机直连。请重启新版服务并刷新页面，已保存的配置仍可使用。</p>
              )}
              {!drafts.length && (
                <div className="model-empty">
                  <Laptop />
                  <strong>还没有本机模型</strong>
                  <p>新增 OpenAI 兼容、OpenAI Responses 或 Anthropic 入口，保存后即可选择。</p>
                </div>
              )}
              {drafts.map((item) => {
                const p = item.profile
                const selected = localSelection(item, currentModel?.id)
                const problem = localProblem(p)
                const base = panel.profiles.find((entry) => entry.id === p.id)
                const missing = p.id && !base
                const needsKey =
                  p.format !== 'codex' &&
                  !p.apiKey?.trim() &&
                  (!base || p.format !== base.format || p.baseUrl !== base.baseUrl || p.proxy !== base.proxy)
                return (
                  <div key={item.localId} className="model-item local-draft">
                    <div>
                      <strong>{p.name}</strong>
                      <span>{problem ? '仅草稿' : selected ? '当前会话' : '可直连'}</span>
                      {!!item.models?.length && <span>{item.models.length + 1} 个模型</span>}
                      {item.published && base && <span>{item.models?.length ? '默认已发布' : '已发布'}</span>}
                      <p>
                        {selected?.profile.model ?? p.model} · {p.baseUrl}
                        {p.format === 'codex' && ' · Codex App Server'}
                      </p>
                      {item.source && (
                        <p>
                          模板 · {item.source.id} {item.source.version} · {item.source.origin}
                        </p>
                      )}
                      {problem && <p>{problem}</p>}
                      {!problem && httpWarning(p.baseUrl) && <p className="http-warning">{httpWarning(p.baseUrl)}</p>}
                      {!localCore && needsKey && !problem && <p>发布到服务端需填写 API Key。</p>}
                      {missing && <p>原入口已删除，请编辑后另存。</p>}
                    </div>
                    <div>
                      {!problem && (
                        <>
                          <button
                            className="use-model"
                            disabled={busy || !panel.localModels || (!!selected && !item.models?.length)}
                            aria-label={'本机使用 ' + p.name}
                            onClick={() => chooseModel(localId(selected ?? item))}
                          >
                            {codex ? '用于新对话' : selected && item.models?.length ? '切换模型' : '用于当前会话'}
                          </button>
                          <button
                            disabled={busy}
                            aria-label={'本机测试 ' + p.name}
                            onClick={() => void probeLocal(selected ?? item)}
                          >
                            测试连接
                          </button>
                        </>
                      )}
                      {!localCore && p.format !== 'codex' && (!item.published || missing) && (
                        <button
                          className="publish-model"
                          disabled={busy || !!missing || needsKey}
                          aria-label={'发布 ' + p.name}
                          onClick={() => ask({ kind: 'publish', item })}
                        >
                          发布
                        </button>
                      )}
                      <button
                        disabled={busy}
                        aria-label={'编辑本机模型 ' + p.name}
                        onClick={() => edit(undefined, item)}
                      >
                        <Pencil />
                        编辑
                      </button>
                      <button
                        disabled={busy}
                        className="remove-model"
                        aria-label={'删除本机模型 ' + p.name}
                        onClick={() => ask({ kind: 'discard', item })}
                      >
                        <Trash2 />
                        删除
                      </button>
                    </div>
                  </div>
                )
              })}
            </>
          )}
          {!localCore && section === 'server' && (
            <>
              <div className="model-list-heading">
                <strong>已发布与内置 · {panel.profiles.length}</strong>
                <button disabled={busy} onClick={() => switchTo('defaults')}>
                  配置默认模型
                </button>
              </div>
              <p>发布新模型后，选择「用于当前会话」单独切换，或在默认设置中指定助手和服务端模型。</p>
              {panel.profiles.some((p) => p.source === 'saved' && !p.usage) ? (
                <p role="alert">当前服务端版本较旧，请重启新版服务并刷新页面后再测试或删除模型。</p>
              ) : (
                panel.profiles.some((p) => p.source === 'saved') && <p>测试仅发送固定短消息，可能产生少量费用。</p>
              )}
              {[...panel.profiles]
                .sort((a, b) => Number(b.source === 'saved') - Number(a.source === 'saved'))
                .map((p) => (
                  <div key={p.id} className="model-item">
                    <div>
                      <strong>{p.name}</strong>
                      {p.source === 'server' && <span>{p.format === 'demo' ? '内置 · 只读' : '启动配置 · 只读'}</span>}
                      {panel.effective.main === p.id && (
                        <span>
                          <Check />
                          助手对话
                        </span>
                      )}
                      {panel.effective.compact === p.id && <span>助手压缩</span>}
                      <p>
                        {p.model} · {formatLabel(p.format)}
                      </p>
                      {p.source === 'saved' && <p>{p.inUse ? usageText(p) || '使用中' : '未使用'}</p>}
                      {p.source === 'server' && !!p.conversationCount && <p>{p.conversationCount} 个会话指定此模型</p>}
                      {p.format !== 'demo' && (
                        <p>
                          {p.baseUrl} · {p.proxy ? '代理' : '直连'} · Key 已配置
                        </p>
                      )}
                    </div>
                    <div>
                      <button
                        className="use-model"
                        disabled={busy || currentModel?.id === p.id}
                        aria-label={'会话使用 ' + p.name}
                        onClick={() => chooseModel(p.id)}
                      >
                        {currentModel?.id === p.id ? '当前会话' : '用于当前会话'}
                      </button>
                      {p.source === 'saved' && (
                        <>
                          <button
                            disabled={busy || !p.usage}
                            aria-label={'测试连接 ' + p.name}
                            onClick={() => void test(p, panel.revision)}
                          >
                            测试连接
                          </button>
                          <button
                            disabled={busy}
                            aria-label={'编辑 ' + p.name}
                            onClick={() =>
                              edit(
                                p,
                                drafts.find((d) => d.profile.id === p.id),
                              )
                            }
                          >
                            <Pencil />
                            编辑
                          </button>
                          <button
                            className="remove-model"
                            disabled={busy || !p.usage}
                            title={p.inUse ? '替换引用并删除' : '删除服务端模型'}
                            aria-label={'删除 ' + p.name}
                            onClick={() => ask({ kind: 'delete', id: p.id, revision: panel.revision, confirm: true })}
                          >
                            <Trash2 />
                            删除
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
            </>
          )}
          {!localCore && section === 'defaults' && (
            <>
              <p className="defaults-tip">
                新对话优先使用此浏览器设置的默认模型。清除后，新对话会跟随助手配置和服务端默认。已有对话指定的模型保持不变。
              </p>
              {(['assistant', 'default'] as const).map((kind) => (
                <Routing key={kind + panel.revision} kind={kind} config={panel} busy={busy} ask={ask} />
              ))}
              <div className="model-list-heading">
                <strong>{assistantName}正在使用的服务端入口</strong>
              </div>
              {children}
            </>
          )}
          {!localCore && section === 'server' && (
            <details>
              <summary>模型变更记录</summary>
              {!panel.history.length && <p>暂无记录</p>}
              {panel.history.map((item) => (
                <p key={item.revision}>
                  {labels[item.event]} {item.assistantId ? (item.assistantId === 'life' ? '生活助手' : '工作助手') : ''}{' '}
                  · {new Date(item.time).toLocaleString()} · v{item.revision}
                </p>
              ))}
            </details>
          )}
        </>
      )}
    </div>
  )
}
